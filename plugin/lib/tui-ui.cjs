'use strict';

/**
 * TUI 端的播放控制交互（只做展示/输入，不直接碰跨进程状态）。
 *
 * 使用 TUI 0.21.3 公开的插件服务：
 *   - ctx.tuiStatus.setField(...)  prompt 上方 footer 的可点击字段（fullscreen 可点）；
 *   - ctx.tuiShortcuts.register(...) 全局快捷键（chat 输入态生效）；
 *   - ctx.tuiToast.show(...)  瞬态提示。
 *
 * 服务都是可选的：缺失/旧版 TUI/被策略拒绝时降级，不影响朗读主流程。
 * footer 字段常驻（含空闲态，空闲点击可重播上一批，本窗口在播点击暂停/继续）；
 * 只在展示状态变化时写入，且每次更新先 dispose 旧字段，避免给 activation 累积 effect。
 * 快捷键始终是全局硬停（onStop），与鼠标点击的暂停/继续/重播互不替代。
 */

const FIELD_KEY = 'yukkuri-tts';
const FIELD_TEXT = '⏸ 油库里';
// ⏵（U+23F5）与 ⏸（U+23F8）同属 Unicode 媒体控制符号家族，同为单色线条字形，画风一致
const FIELD_PLAY_TEXT = '⏵ 油库里';
const FIELD_IDLE_TEXT = FIELD_PLAY_TEXT;
const DEFAULT_TUI_KEY = 'alt+c';

const MOD_ALIASES = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  meta: 'alt',
  option: 'alt',
  shift: 'shift',
};

// 与 TUI 0.21.3 parseCombo 对齐：这些命名键可用；escape 不可用（TUI 直接拒绝）。
const NAMED_KEYS = new Set([
  'enter', 'return', 'tab', 'backspace', 'delete',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'space',
]);

function normalizeTuiKey(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: '快捷键不能为空' };
  }
  const parts = raw.trim().toLowerCase().split('+').map((p) => p.trim());
  if (parts.some((p) => p === '')) return { ok: false, error: '快捷键格式不对（例如 alt+c）' };
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = '';
  for (const part of parts) {
    const mod = MOD_ALIASES[part];
    if (mod === 'ctrl') {
      if (ctrl) return { ok: false, error: 'ctrl 重复了' };
      ctrl = true;
    } else if (mod === 'alt') {
      if (alt) return { ok: false, error: 'alt 重复了' };
      alt = true;
    } else if (mod === 'shift') {
      if (shift) return { ok: false, error: 'shift 重复了' };
      shift = true;
    } else {
      if (key) return { ok: false, error: '只能有一个主键' };
      if (part === 'escape' || part === 'esc') return { ok: false, error: 'escape 不能注册为快捷键' };
      if (!NAMED_KEYS.has(part) && !/^[a-z0-9]$/.test(part)) {
        return { ok: false, error: '不认识的键: ' + part };
      }
      key = part;
    }
  }
  if (!key) return { ok: false, error: '缺少主键（例如 y）' };
  if (!ctrl && !alt) return { ok: false, error: '必须带 ctrl 或 alt（例如 alt+c）' };
  const mods = [];
  if (ctrl) mods.push('ctrl');
  if (alt) mods.push('alt');
  if (shift) mods.push('shift');
  const keyStr = mods.concat([key]).join('+');
  return { ok: true, key: keyStr, label: comboLabel(keyStr) };
}

function comboLabel(key) {
  const parts = String(key || '').toLowerCase().split('+').map((p) => p.trim()).filter(Boolean);
  const labels = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', space: 'Space', pageup: 'PageUp', pagedown: 'PageDown' };
  return parts.map((part) => {
    if (labels[part]) return labels[part];
    if (part.length === 1) return part.toUpperCase();
    return part[0].toUpperCase() + part.slice(1);
  }).join('+');
}

function createTuiUi(opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const onStop = typeof opts.onStop === 'function' ? opts.onStop : () => {};
  const onToggle = typeof opts.onToggle === 'function' ? opts.onToggle : onStop;

  let currentKey = DEFAULT_TUI_KEY;
  const initial = normalizeTuiKey(opts.key || DEFAULT_TUI_KEY);
  if (initial.ok) currentKey = initial.key;

  let statusSvc = null;
  let shortcutSvc = null;
  let toastSvc = null;
  let shortcutDispose = null;
  let fieldDispose = null;
  let registered = false;
  let lastView = { playing: false, local: false };
  let lastSig = '';
  let disposed = false;

  function safeDispose(fn) {
    if (typeof fn !== 'function') return;
    try { fn(); } catch (err) { log('TUI 清理回调失败: ' + (err && err.message)); }
  }

  function fieldOptions(view) {
    const label = comboLabel(currentKey);
    const local = !!(view && (view.local || view.mine));
    const paused = !!(local && view && view.paused);
    const playing = !!(view && view.playing);
    let detail = '空闲：点击重播上一批朗读（' + label + ' 全局停止）';
    if (local && paused) detail = '已暂停：点击继续朗读（' + label + ' 全局停止）';
    else if (local) detail = '本窗口正在朗读，点击暂停（' + label + ' 全局停止）';
    else if (playing) detail = '另一个 TUI 窗口正在朗读，点这里停止（' + label + ' 同效）';
    return {
      slot: 'right-tail',
      tone: 'accent',
      maxCells: 16,
      detail,
      onClick: () => {
        try { onToggle(lastView); } catch (err) { log('点击回调失败: ' + (err && err.message)); }
      },
    };
  }

  function viewState(view) {
    const playing = !!(view && view.playing);
    const local = !!(view && (view.local || view.mine));
    const paused = !!(local && view && view.paused);
    const kind = local ? (paused ? 'paused' : 'playing:local') : (playing ? 'playing:other' : 'idle');
    const text = (local && !paused) || (playing && !local) ? FIELD_TEXT : FIELD_PLAY_TEXT;
    return { kind, text };
  }

  /** 只在展示状态变化时写入字段；每次更新先清旧字段，避免 effect 累积。 */
  function refresh(view) {
    if (!view) view = lastView;
    lastView = view || { playing: false, local: false };
    if (disposed) return;
    if (!statusSvc) return;

    const st = viewState(lastView);
    const sig = st.kind + ':' + currentKey;
    if (sig === lastSig && fieldDispose) return;
    lastSig = sig;

    // 先清旧字段（同时清掉旧 effect），再按新状态写；清除/更新失败都不抛。
    const old = fieldDispose;
    fieldDispose = null;
    safeDispose(old);

    try {
      const d = statusSvc.setField(FIELD_KEY, st.text, fieldOptions(lastView));
      fieldDispose = typeof d === 'function' ? d : null;
    } catch (err) {
      log('写 footer 字段失败: ' + (err && err.message));
      fieldDispose = null;
    }
  }

  function verifyShortcut(combo) {
    if (!shortcutSvc || typeof shortcutSvc.list !== 'function') return null;
    try {
      const list = shortcutSvc.list();
      if (!Array.isArray(list)) return null;
      const want = normalizeTuiKey(combo);
      if (!want.ok) return false;
      for (const item of list) {
        if (!item || typeof item.combo !== 'string') continue;
        const got = normalizeTuiKey(item.combo);
        if (got.ok && got.key === want.key) return true;
      }
      return false;
    } catch {
      return null;
    }
  }

  function registerShortcut(combo) {
    if (!shortcutSvc || disposed) return { registered: false, verified: null };
    let d = null;
    try {
      d = shortcutSvc.register(combo, {
        description: '停止油库里朗读（所有 TUI 窗口）',
        handler: () => {
          try { onStop(); } catch (err) { log('快捷键停止失败: ' + (err && err.message)); }
        },
      });
    } catch (err) {
      log('注册 TUI 快捷键失败: ' + (err && err.message));
      d = null;
    }
    shortcutDispose = typeof d === 'function' ? d : null;
    const verified = verifyShortcut(combo);
    registered = verified === false ? false : true;
    if (verified === false) {
      log('TUI 快捷键 ' + combo + ' 未生效（可能被内置或其它插件占用）');
    }
    return { registered, verified, dispose: shortcutDispose };
  }

  function setStatus(service) {
    if (disposed) return;
    const next = service || null;
    if (next !== statusSvc) {
      safeDispose(fieldDispose);
      fieldDispose = null;
      lastSig = '';
    }
    statusSvc = next;
    if (statusSvc) refresh(lastView);
  }

  function setShortcuts(service) {
    if (disposed) return;
    shortcutSvc = service || null;
    if (!shortcutSvc) return;
    safeDispose(shortcutDispose);
    shortcutDispose = null;
    registerShortcut(currentKey);
  }

  function setToast(service) {
    if (disposed) return;
    toastSvc = service || null;
  }

  function toast(text) {
    if (disposed || !toastSvc || typeof toastSvc.show !== 'function') return false;
    try {
      return toastSvc.show(String(text), { color: 'success', timeoutMs: 1500 }) !== false;
    } catch (err) {
      log('TUI toast 失败: ' + (err && err.message));
      return false;
    }
  }

  /**
   * 切换停止快捷键。先校验，再换绑；若 list() 明确说没注册上，回滚到旧键并返回失败。
   * 没有 tuiShortcuts 服务时只更新默认值（等 TUI 服务接上/下次启动生效）。
   */
  function setKey(next) {
    const norm = normalizeTuiKey(next);
    if (!norm.ok) return { ok: false, error: norm.error };
    if (disposed) return { ok: false, error: 'TUI UI 已关闭' };
    const oldKey = currentKey;
    if (norm.key === oldKey && !shortcutSvc) {
      return { ok: true, key: currentKey, registered: false, label: comboLabel(currentKey) };
    }
    if (shortcutSvc) {
      safeDispose(shortcutDispose);
      shortcutDispose = null;
      registered = false;
      currentKey = norm.key;
      const res = registerShortcut(norm.key);
      if (res.verified === false) {
        // 回滚
        safeDispose(shortcutDispose);
        shortcutDispose = null;
        currentKey = oldKey;
        registerShortcut(oldKey);
        return { ok: false, error: '快捷键不可用（被内置或其它插件占用）: ' + norm.key };
      }
    } else {
      currentKey = norm.key;
    }
    // 让已显示的字段 detail 跟上新键名（若在播，会重新写一次字段）
    lastSig = '';
    refresh(lastView);
    return { ok: true, key: currentKey, registered, label: comboLabel(currentKey) };
  }

  function describe() {
    return {
      status: !!statusSvc,
      shortcuts: !!shortcutSvc,
      toast: !!toastSvc,
      key: currentKey,
      label: comboLabel(currentKey),
      registered: shortcutSvc ? !!registered : null,
      field: !!fieldDispose,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    safeDispose(fieldDispose);
    fieldDispose = null;
    safeDispose(shortcutDispose);
    shortcutDispose = null;
    statusSvc = null;
    shortcutSvc = null;
    toastSvc = null;
    lastSig = '';
  }

  return {
    setStatus,
    setShortcuts,
    setToast,
    refresh,
    setKey,
    toast,
    describe,
    dispose,
    getKey: () => currentKey,
  };
}

module.exports = {
  createTuiUi,
  normalizeTuiKey,
  comboLabel,
  FIELD_KEY,
  FIELD_TEXT,
  FIELD_PLAY_TEXT,
  FIELD_IDLE_TEXT,
  DEFAULT_TUI_KEY,
};
