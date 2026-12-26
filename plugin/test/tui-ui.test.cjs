const test = require('node:test');
const assert = require('node:assert');
const {
  createTuiUi, normalizeTuiKey, comboLabel,
  FIELD_KEY, FIELD_TEXT, FIELD_PLAY_TEXT, DEFAULT_TUI_KEY,
} = require('../lib/tui-ui.cjs');

// TUI 停止交互的纯逻辑：footer 字段、快捷键、toast（服务全部用假实现）

function makeStatus() {
  const calls = [];
  const live = new Map();
  let seq = 0;
  return {
    calls, live,
    setField(key, text, opts) {
      seq += 1;
      const token = { id: seq, key, text, opts, disposed: false };
      calls.push(token);
      live.set(seq, token);
      return () => { token.disposed = true; live.delete(seq); };
    },
  };
}

function makeShortcuts(opts = {}) {
  const calls = [];
  const map = new Map();
  const reject = new Set(opts.reject || []);
  return {
    calls, map,
    register(combo, o) {
      calls.push({ combo, description: o.description });
      if (reject.has(combo) || map.has(combo)) return () => {};
      const token = { combo, description: o.description, handler: o.handler, disposed: false };
      map.set(combo, token);
      return () => { token.disposed = true; if (map.get(combo) === token) map.delete(combo); };
    },
    list() {
      if (opts.listUnavailable) throw new Error('list unavailable');
      return Array.from(map.values()).map((t) => ({ combo: t.combo, description: t.description }));
    },
    trigger(combo) { const t = map.get(combo); if (t) t.handler(); },
  };
}

function makeToast() {
  const calls = [];
  return {
    calls,
    show(text, opts) { calls.push({ text, opts }); return true; },
  };
}

function makeUi(extra = {}) {
  let stops = 0;
  const clicks = [];
  const ui = createTuiUi({
    key: extra.key || DEFAULT_TUI_KEY,
    onStop: () => { stops += 1; },
    onToggle: extra.onToggle ? (view) => { clicks.push(view); extra.onToggle(view); } : undefined,
    log: () => {},
  });
  return { ui, clicks, get stops() { return stops; } };
}

test('normalizeTuiKey：接受别名/修饰键顺序，拒绝危险或残缺组合', () => {
  const ok = [
    ['Alt+C', 'alt+c', 'Alt+C'],
    ['control+option+shift+up', 'ctrl+alt+shift+up', 'Ctrl+Alt+Shift+Up'],
    ['alt+space', 'alt+space', 'Alt+Space'],
    ['ctrl+alt+1', 'ctrl+alt+1', 'Ctrl+Alt+1'],
    ['  ALT + Enter ', 'alt+enter', 'Alt+Enter'],
  ];
  for (const [raw, key, label] of ok) {
    const r = normalizeTuiKey(raw);
    assert.strictEqual(r.ok, true, raw + ' → ' + JSON.stringify(r));
    assert.strictEqual(r.key, key, raw);
    assert.strictEqual(r.label, label, raw);
  }
  const bad = ['', '   ', 'y', 'ctrl', 'shift+y', 'ctrl+escape', 'ctrl+alt+foo', 'ctrl+alt', 'ctrl+ctrl+y', 'alt+c+z', 'ctrl++y', 'alt+;'];
  for (const raw of bad) {
    const r = normalizeTuiKey(raw);
    assert.strictEqual(r.ok, false, raw + ' 应为非法: ' + JSON.stringify(r));
    assert.ok(r.error && r.error.length > 0, raw + ' 应给错误原因');
  }
});

test('comboLabel 输出人类可读的名称', () => {
  assert.strictEqual(comboLabel('alt+c'), 'Alt+C');
  assert.strictEqual(comboLabel('ctrl+alt+pageup'), 'Ctrl+Alt+PageUp');
  assert.strictEqual(comboLabel('alt+space'), 'Alt+Space');
});

test('footer 字段常驻（含空闲），只在展示状态变化时写入，更新前先 dispose 旧字段', () => {
  const { ui } = makeUi();
  const status = makeStatus();
  ui.setStatus(status);
  assert.strictEqual(status.calls.length, 1, '空闲时也应常驻写出字段');
  assert.strictEqual(status.calls[0].text, FIELD_PLAY_TEXT);
  assert.ok(status.calls[0].opts.detail.includes('重播'), status.calls[0].opts.detail);

  ui.refresh({ playing: false, local: false });
  assert.strictEqual(status.calls.length, 1, '空闲重复刷新不重写');

  ui.refresh({ playing: true, local: true });
  assert.strictEqual(status.calls.length, 2);
  assert.strictEqual(status.calls[0].disposed, true, '切到播放态时旧字段先 dispose');
  const f1 = status.calls[1];
  assert.strictEqual(f1.key, FIELD_KEY);
  assert.strictEqual(f1.text, FIELD_TEXT);
  assert.strictEqual(f1.opts.slot, 'right-tail');
  assert.strictEqual(f1.opts.tone, 'accent');
  assert.strictEqual(f1.opts.maxCells, 16);
  assert.ok(f1.opts.detail.includes('点击暂停'), f1.opts.detail);
  assert.ok(f1.opts.detail.includes('本窗口'), f1.opts.detail);
  assert.ok(f1.opts.detail.includes('Alt+C'), f1.opts.detail);
  assert.strictEqual(typeof f1.opts.onClick, 'function');

  ui.refresh({ playing: true, local: true, mine: true });
  assert.strictEqual(status.calls.length, 2, '状态没变不该重写字段');

  // 本窗口暂停：切 ▶ 油库里，detail 提示继续
  ui.refresh({ playing: true, local: true, paused: true });
  assert.strictEqual(status.calls.length, 3);
  assert.strictEqual(f1.disposed, true);
  const f2 = status.calls[2];
  assert.strictEqual(f2.text, FIELD_PLAY_TEXT);
  assert.ok(f2.opts.detail.includes('已暂停') && f2.opts.detail.includes('继续朗读'), f2.opts.detail);
  ui.refresh({ playing: true, local: true, paused: true });
  assert.strictEqual(status.calls.length, 3);

  // 另一个窗口在播
  ui.refresh({ playing: true, local: false, mine: false });
  assert.strictEqual(status.calls.length, 4);
  assert.strictEqual(f2.disposed, true);
  const f3 = status.calls[3];
  assert.strictEqual(f3.text, FIELD_TEXT);
  assert.ok(f3.opts.detail.includes('另一个 TUI 窗口'), f3.opts.detail);
  assert.ok(!f3.opts.detail.includes('本窗口'), f3.opts.detail);
  assert.strictEqual(status.live.size, 1);

  // 回到空闲：字段不消失，文案切回 ▶ 油库里
  ui.refresh({ playing: false, local: false });
  assert.strictEqual(status.calls.length, 5);
  assert.strictEqual(f3.disposed, true);
  assert.strictEqual(status.calls[4].text, FIELD_PLAY_TEXT);
  assert.strictEqual(status.live.size, 1, '空闲时字段常驻不消失');
  ui.refresh({ playing: false, local: false });
  assert.strictEqual(status.calls.length, 5);
});

test('mine 为真（本实例持锁）按本窗口文案', () => {
  const { ui } = makeUi();
  const status = makeStatus();
  ui.setStatus(status);
  ui.refresh({ playing: true, local: false, mine: true });
  const last = status.calls[status.calls.length - 1];
  assert.ok(last.opts.detail.includes('本窗口'), last.opts.detail);
});

test('点击 footer 字段：未传 onToggle 时回落 onStop；传了 onToggle 时走 onToggle', () => {
  const h1 = makeUi();
  const s1 = makeStatus();
  h1.ui.setStatus(s1);
  s1.calls[0].opts.onClick();
  assert.strictEqual(h1.stops, 1, '未传 onToggle 时兼容旧行为');

  const calls = [];
  const h2 = makeUi({ onToggle: (v) => calls.push(v) });
  const s2 = makeStatus();
  h2.ui.setStatus(s2);
  h2.ui.refresh({ playing: true, local: true });
  s2.calls[s2.calls.length - 1].opts.onClick();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(h2.stops, 0, '传了 onToggle 就不再直接调 onStop');
  assert.strictEqual(calls[0].playing, true, 'onToggle 收到当前视图');
});

test('快捷键注册、校验、触发与描述', () => {
  const h = makeUi();
  const shortcuts = makeShortcuts();
  h.ui.setShortcuts(shortcuts);
  assert.strictEqual(shortcuts.calls.length, 1);
  assert.strictEqual(shortcuts.calls[0].combo, 'alt+c');
  assert.ok(shortcuts.calls[0].description.includes('停止油库里朗读'), shortcuts.calls[0].description);
  const d = h.ui.describe();
  assert.strictEqual(d.shortcuts, true);
  assert.strictEqual(d.registered, true);
  assert.strictEqual(d.key, 'alt+c');
  assert.strictEqual(d.label, 'Alt+C');
  shortcuts.trigger('alt+c');
  assert.strictEqual(h.stops, 1);
});

test('list() 明确没有该组合时 registered=false', () => {
  const { ui } = makeUi();
  const shortcuts = makeShortcuts({ reject: ['alt+c'] });
  ui.setShortcuts(shortcuts);
  assert.strictEqual(ui.describe().registered, false);
});

test('list() 不可用时乐观当作已注册（不误报）', () => {
  const { ui } = makeUi();
  const shortcuts = makeShortcuts({ listUnavailable: true });
  ui.setShortcuts(shortcuts);
  assert.strictEqual(ui.describe().registered, true);
});

test('toast 只在有服务时生效，异常不抛', () => {
  const { ui } = makeUi();
  assert.strictEqual(ui.toast('已停止'), false);
  const toast = makeToast();
  ui.setToast(toast);
  assert.strictEqual(ui.toast('已停止油库里朗读'), true);
  assert.strictEqual(toast.calls.length, 1);
  assert.strictEqual(toast.calls[0].text, '已停止油库里朗读');
  assert.strictEqual(toast.calls[0].opts.color, 'success');
  assert.strictEqual(toast.calls[0].opts.timeoutMs, 1500);
  ui.setToast({ show() { throw new Error('boom'); } });
  assert.strictEqual(ui.toast('x'), false);
});

test('setKey 在线换绑：旧快捷键注销、新键生效、footer 文案跟上', () => {
  const h = makeUi();
  const status = makeStatus();
  const shortcuts = makeShortcuts();
  h.ui.setStatus(status);
  h.ui.setShortcuts(shortcuts);
  h.ui.refresh({ playing: true, local: true });
  assert.strictEqual(status.calls.length, 2);

  const r = h.ui.setKey('alt+y');
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.key, 'alt+y');
  assert.strictEqual(r.label, 'Alt+Y');
  assert.strictEqual(shortcuts.map.has('alt+c'), false, '旧键应被注销');
  assert.strictEqual(shortcuts.map.has('alt+y'), true, '新键应注册');
  assert.strictEqual(shortcuts.calls[0].combo, 'alt+c');
  assert.strictEqual(shortcuts.calls[shortcuts.calls.length - 1].combo, 'alt+y');
  assert.strictEqual(h.ui.describe().key, 'alt+y');
  assert.strictEqual(h.ui.describe().registered, true);

  // footer 字段重写，detail 用新键名
  assert.strictEqual(status.calls.length, 3, '字段应重写以更新 detail');
  assert.ok(status.calls[2].opts.detail.includes('Alt+Y'), status.calls[2].opts.detail);
  assert.strictEqual(status.calls[1].disposed, true);

  shortcuts.trigger('alt+y');
  assert.strictEqual(h.stops, 1);
});

test('setKey 非法输入直接拒绝，不改变当前键', () => {
  const h = makeUi();
  const shortcuts = makeShortcuts();
  h.ui.setShortcuts(shortcuts);
  const r = h.ui.setKey('y');
  assert.strictEqual(r.ok, false);
  assert.ok(r.error);
  assert.strictEqual(h.ui.describe().key, 'alt+c');
  assert.strictEqual(shortcuts.map.has('alt+c'), true);
  assert.strictEqual(shortcuts.map.has('y'), false);
});

test('setKey 被占用时回滚到旧键', () => {
  const h = makeUi();
  const shortcuts = makeShortcuts({ reject: ['alt+y'] });
  h.ui.setShortcuts(shortcuts);
  assert.strictEqual(shortcuts.map.has('alt+c'), true);
  const r = h.ui.setKey('alt+y');
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.ok(r.error.includes('占用') || r.error.includes('不可用'), r.error);
  assert.strictEqual(h.ui.describe().key, 'alt+c', '失败必须回滚');
  assert.strictEqual(h.ui.describe().registered, true);
  assert.strictEqual(shortcuts.map.has('alt+c'), true);
  assert.strictEqual(shortcuts.map.has('alt+y'), false);
});

test('没有快捷键服务时 setKey 只记下键值，服务接上后注册', () => {
  const { ui } = makeUi();
  const r = ui.setKey('alt+y');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(ui.describe().key, 'alt+y');
  assert.strictEqual(ui.describe().shortcuts, false);
  assert.strictEqual(ui.describe().registered, null);
  const shortcuts = makeShortcuts();
  ui.setShortcuts(shortcuts);
  assert.strictEqual(shortcuts.map.has('alt+y'), true);
  assert.strictEqual(ui.describe().registered, true);
});

test('状态服务后接上时会补写当前字段', () => {
  const { ui } = makeUi();
  ui.refresh({ playing: true, local: true });
  const status = makeStatus();
  ui.setStatus(status);
  assert.strictEqual(status.calls.length, 1);
  assert.ok(status.calls[0].opts.detail.includes('本窗口'));
});

test('dispose 会清字段、注销快捷键并停用后续操作', () => {
  const h = makeUi();
  const status = makeStatus();
  const shortcuts = makeShortcuts();
  const toast = makeToast();
  h.ui.setStatus(status);
  h.ui.setShortcuts(shortcuts);
  h.ui.setToast(toast);
  h.ui.refresh({ playing: true, local: true });
  assert.strictEqual(status.calls.length, 2);

  h.ui.dispose();
  assert.strictEqual(status.calls[0].disposed, true);
  assert.strictEqual(status.live.size, 0);
  assert.strictEqual(shortcuts.map.size, 0, '快捷键应被注销');
  const d = h.ui.describe();
  assert.strictEqual(d.status, false);
  assert.strictEqual(d.shortcuts, false);
  assert.strictEqual(d.toast, false);
  assert.strictEqual(d.field, false);
  assert.strictEqual(d.registered, null);
  h.ui.dispose();
  assert.strictEqual(h.ui.setKey('alt+y').ok, false);
  assert.strictEqual(h.ui.toast('x'), false);
});
