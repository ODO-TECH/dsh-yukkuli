const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createSpeaker } = require('../lib/speaker.cjs');

// 插件级集成：真实 index.js + 假 ctx（TUI 服务、无 webServer）+ 真 core（mute）
// 验证：跨窗口跳过/抢占、footer 字段、快捷键停止、命令与配置。

function removeDir(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      let st = null;
      try { st = fs.lstatSync(p); } catch {}
      if (st && st.isDirectory()) removeDir(p);
      else { try { fs.unlinkSync(p); } catch {} }
    }
    fs.rmdirSync(dir);
  } catch {}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 4000, stepMs = 40) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

function makeSession(id) {
  const events = [];
  let seq = 0;
  const push = (type, data) => { events.push({ seq: ++seq, type, data }); };
  return {
    id,
    get seq() { return seq; },
    snapshotEvents: (from) => events.filter((e) => e.seq > from),
    turnStart(turn) { push('turn/start', { turn }); },
    user(text = '用户消息') {
      push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] });
    },
    say(text, turn) {
      push('assistant/message', { turn, message: { content: [{ type: 'text', text }] } });
    },
    end(turn, kind = 'completed') {
      push('turn/end', { turn, reason: { kind } });
    },
  };
}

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

function makeShortcuts() {
  const calls = [];
  const map = new Map();
  return {
    calls, map,
    register(combo, opts) {
      calls.push({ combo, description: opts.description });
      if (map.has(combo)) return () => {};
      const token = { combo, description: opts.description, handler: opts.handler };
      map.set(combo, token);
      return () => { if (map.get(combo) === token) map.delete(combo); };
    },
    list() {
      return Array.from(map.values()).map((t) => ({ combo: t.combo, description: t.description }));
    },
    trigger(combo) { const t = map.get(combo); if (t) t.handler(); },
  };
}

function makeToast() {
  const calls = [];
  return { calls, show(text, opts) { calls.push({ text, opts }); return true; } };
}

async function mount(opts = {}) {
  delete globalThis.__yukkuriSeenTurns;
  delete globalThis.__yukkuriStore;
  delete globalThis.__yukkuriStats;
  delete globalThis.__yukkuriHost;
  delete globalThis.__yukkuriPlayed;

  const sessions = opts.sessions || [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-int-'));
  const cfgPath = path.join(dir, 'yk-int.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    watch: opts.watch || [],
    voice: 'reimu',
    emotion: 'neutral',
    maxKana: 100,
    intervalMs: 40,
    keepSegments: 40,
    mode: 'auto',
    ...(opts.cfg || {}),
  }));
  process.env.YUKKURI_CFG_PATH = cfgPath;
  process.env.YUKKURI_INTERVAL_MS = '40';
  process.env.YUKKURI_PRESENCE_POLL_MS = String(opts.presencePollMs || 25);
  process.env.YUKKURI_MUTE = '1';
  delete process.env.YUKKURI_KEEP_INSTANCES;

  const status = makeStatus();
  const scopeStatus = opts.splitTuiProxy ? makeStatus() : status;
  const shortcuts = makeShortcuts();
  const toast = makeToast();
  const commands = [];
  const effects = [];
  const routes = new Map();
  let injectDepth = 0;
  let intervalsCreatedInInject = 0;
  const als = opts.simulateTuiActivation ? new AsyncLocalStorage() : null;
  const outerToken = { fiber: { id: 'outer' } };
  const childToken = { fiber: { id: 'child' } };
  const staleCalls = [];
  const deferredTuiInjects = [];
  const isOuterToken = () => !als || als.getStore() === outerToken;
  // 模拟真实 TUI：服务代理绑定外层 ctx（this fiber），若调用时 AsyncLocalStorage 里是
  // ctx.inject 子 fiber 的 token，则按 stale activation 拒收（setField/register 返回 noop，list 抛错）。
  const guardedStatus = opts.simulateTuiActivation ? {
    setField(key, text, o) {
      if (!isOuterToken()) { staleCalls.push('setField'); return () => {}; }
      return status.setField(key, text, o);
    },
  } : status;
  const guardedShortcuts = opts.simulateTuiActivation ? {
    register(combo, o) {
      if (!isOuterToken()) { staleCalls.push('register'); return () => {}; }
      return shortcuts.register(combo, o);
    },
    list() {
      if (!isOuterToken()) { staleCalls.push('list'); throw new Error('stale activation'); }
      return shortcuts.list();
    },
  } : shortcuts;
  const guardedToast = opts.simulateTuiActivation ? {
    show(text, o) {
      if (!isOuterToken()) { staleCalls.push('toast'); return false; }
      return toast.show(text, o);
    },
  } : toast;

  const ctx = {
    sessions: { list: () => sessions, get: (id) => sessions.find((s) => s.id === id) },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') effects.push(d);
      return () => {};
    },
    inject(deps, fn) {
      // 真实 TUI 没有 webServer：回调根本不会被调用；fake 也跳过，避免假报错
      if (deps.includes('webServer')) return;
      const scope = {};
      if (deps.includes('commands')) scope.commands = { register: (c) => { commands.push(c); return () => {}; } };
      if (deps.includes('tuiStatus')) scope.tuiStatus = opts.splitTuiProxy ? (opts.simulateTuiActivation ? { scopeTag: true } : scopeStatus) : guardedStatus;
      if (deps.includes('tuiShortcuts')) scope.tuiShortcuts = shortcuts;
      if (deps.includes('tuiToast')) scope.tuiToast = toast;
      const runInChild = () => {
        const run = () => {
        injectDepth += 1;
        try { fn(scope); } finally { injectDepth -= 1; }
        };
        if (als) als.run(childToken, run); else run();
      };
      if (opts.deferTuiInject && deps.length === 1 && ['tuiStatus', 'tuiShortcuts', 'tuiToast'].includes(deps[0])) {
        deferredTuiInjects.push(runInChild);
        return;
      }
      runInChild();
    },
  };
  if (opts.splitTuiProxy) {
    // 模拟 TUI：ctx.get 返回绑定本插件外层 ctx 的代理；ctx.inject 的 scope 属于子 fiber
    ctx.get = (name) => {
      if (name === 'tuiStatus') return guardedStatus;
      if (name === 'tuiShortcuts') return guardedShortcuts;
      if (name === 'tuiToast') return guardedToast;
      return undefined;
    };
  }

  const url = 'file://' + path.resolve(__dirname, '../lib/index.js').replace(/\\/g, '/');
  process.env.NODE_NO_WARNINGS = '1';
  const mod = await import(url + '?v=' + Math.random());
  const origSetInterval = global.setInterval;
  global.setInterval = (...args) => {
    if (injectDepth > 0) intervalsCreatedInInject += 1;
    return origSetInterval(...args);
  };
  try {
    if (als) als.run(outerToken, () => mod.apply(ctx));
    else mod.apply(ctx);
  } finally { global.setInterval = origSetInterval; }

  const other = createSpeaker({
    dir, prefix: 'yk-int', instance: 'other', pid: process.pid + 100000,
  });

  return {
    dir, cfgPath, status, scopeStatus, shortcuts, toast, commands, effects, routes, other, mod, ctx,
    get intervalsCreatedInInject() { return intervalsCreatedInInject; },
    staleCalls,
    runDeferredTui() { const list = deferredTuiInjects.splice(0); for (const f of list) f(); },
    dispose() {
      for (const d of effects.reverse()) { try { d(); } catch {} }
      removeDir(dir);
    },
  };
}

function speakerFile(env) {
  return path.join(env.dir, 'yk-int.speaker.json');
}

test('另一窗口在播时，自动轮次被跳过（不叠音）并计入 skipped', async () => {
  const s = makeSession('s1');
  const env = await mount({ sessions: [s], watch: ['s1'] });
  try {
    await sleep(250); // 让轮询建立基线、TUI 服务接上
    assert.strictEqual(env.other.claim({ sessionId: 'old', turn: 99 }), true);
    s.say('这一句不该叠着播。', 1);
    s.end(1);

    const ok = await waitFor(() => (globalThis.__yukkuriStats?.skipped || 0) >= 1, 5000);
    const st = globalThis.__yukkuriStats || {};
    assert.ok(ok, '应走到 claim 并被挡住，实际 triggers=' + st.triggers + ' skipped=' + st.skipped);
    assert.strictEqual(st.plays, 0, '被挡住时绝不能播放，实际 plays=' + st.plays);
    assert.ok(st.skipped >= 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(speakerFile(env), 'utf8')).instance, 'other', '失败方不能改状态文件');
  } finally { env.dispose(); }
});

test('用户发消息的 origin 轮次可以抢占正在播的另一个窗口并播放', async () => {
  const s = makeSession('s2');
  const env = await mount({ sessions: [s], watch: ['s2'] });
  try {
    await sleep(250);
    assert.strictEqual(env.other.claim({ sessionId: 'old', turn: 1 }), true);
    s.turnStart(2);
    s.user('现在说话');
    s.say('这是新回复。', 2);
    s.end(2);

    const ok = await waitFor(() => (globalThis.__yukkuriStats?.plays || 0) >= 1, 5000);
    const st = globalThis.__yukkuriStats || {};
    assert.ok(ok, 'origin 轮次应可 takeover 播放，实际 triggers=' + st.triggers + ' plays=' + st.plays + ' skipped=' + st.skipped);
    assert.strictEqual(st.skipped, 0, '可抢占的轮次不该计 skipped，实际 ' + st.skipped);
  } finally { env.dispose(); }
});

function lastLiveField(env) {
  const list = Array.from(env.status.live.values());
  return list.length ? list[list.length - 1] : null;
}

test('别的窗口在播时 footer 显示 ⏸；快捷键停止写 stop 并 toast；对方释放后字段变常驻 ▶ 空闲态', async () => {
  const env = await mount({ sessions: [], watch: [] });
  try {
    await sleep(150);
    assert.strictEqual(env.shortcuts.map.has('alt+c'), true, '启动时应注册默认快捷键');
    const idleField = lastLiveField(env);
    assert.ok(idleField && idleField.text === '⏵ 油库里', '空闲时 footer 应常驻显示 ⏵ 油库里');

    assert.strictEqual(env.other.claim({ sessionId: 'x', turn: 1 }), true);

    const shown = await waitFor(() => {
      const f = lastLiveField(env);
      return !!(f && f.text === '⏸ 油库里' && f.opts.detail.includes('另一个 TUI 窗口'));
    }, 2000);
    assert.ok(shown, 'presence 监控应发现另一窗口并把 footer 切到 ⏸');

    env.shortcuts.trigger('alt+c');
    assert.strictEqual(env.toast.calls.length, 1, '应弹 toast');
    assert.ok(env.toast.calls[0].text.includes('已停止'), env.toast.calls[0].text);
    const stop = JSON.parse(fs.readFileSync(path.join(env.dir, 'yk-int.stop.json'), 'utf8'));
    assert.ok(stop.at > 0, '应写全局 stop');

    // 模拟对方窗口收到 stop 后释放
    assert.strictEqual(env.other.release(), true);
    const backIdle = await waitFor(() => {
      const f = lastLiveField(env);
      return !!(env.status.live.size === 1 && f && f.text === '⏵ 油库里');
    }, 2000);
    assert.ok(backIdle, '对方停后 footer 应保持常驻并切回 ▶ 油库里');

    const res = await env.commands[0].handler('stop');
    assert.strictEqual(res.kind, 'success', JSON.stringify(res));
    assert.ok(res.text.includes('没有 TUI 窗口在朗读'), res.text);
  } finally { env.dispose(); }
});

test('footer 常驻可点击：无历史时提示，播过一轮后空闲点击可重播上一批', async () => {
  const s = makeSession('s-replay');
  const env = await mount({ sessions: [s], watch: ['s-replay'] });
  try {
    await sleep(150);
    const field = lastLiveField(env);
    assert.ok(field && typeof field.opts.onClick === 'function');
    field.opts.onClick();
    assert.ok(env.toast.calls.some((c) => c.text.includes('还没有可重播')), '没播过时不该硬合成，只提示');

    s.turnStart(1);
    s.user('给我讲句话');
    s.say('这是可以重播的一句台词。', 1);
    s.end(1);
    assert.strictEqual(await waitFor(() => (globalThis.__yukkuriStats?.plays || 0) >= 1, 5000), true, '应先正常播过一轮');
    await sleep(120); // 让 presence 释放状态回到稳态空闲

    const before = env.toast.calls.length;
    lastLiveField(env).opts.onClick();
    const ok = await waitFor(() => env.toast.calls.slice(before).some((c) => c.text.includes('重播上一批朗读')), 2000);
    assert.ok(ok, '空闲点击 footer 应触发上一批重播，toast=' + JSON.stringify(env.toast.calls.slice(before)));
    assert.strictEqual(env.shortcuts.map.has('alt+c'), true, 'Alt+C 快捷键仍然保留注册');
  } finally { env.dispose(); }
});

test('/yukkuri status 与 key 反映 TUI 交互状态，改键会持久化并换绑', async () => {
  const env = await mount({ sessions: [], watch: [] });
  try {
    await sleep(100);
    const st = await env.commands[0].handler('status');
    assert.strictEqual(st.kind, 'success', JSON.stringify(st));
    assert.ok(st.text.includes('TUI 停止键: Alt+C'), st.text);
    assert.ok(st.text.includes('状态栏 ✓'), st.text);
    assert.ok(st.text.includes('快捷键 ✓'), st.text);
    assert.ok(st.text.includes('提示 ✓'), st.text);
    assert.ok(st.text.includes('当前朗读: 无'), st.text);

    const k0 = await env.commands[0].handler('key');
    assert.strictEqual(k0.kind, 'success', JSON.stringify(k0));
    assert.ok(k0.text.includes('Alt+C'), k0.text);
    assert.ok(k0.text.includes('已注册'), k0.text);

    const bad = await env.commands[0].handler('key y');
    assert.strictEqual(bad.kind, 'error', JSON.stringify(bad));
    assert.ok(bad.text.includes('快捷键'), bad.text);
    assert.strictEqual(env.shortcuts.map.has('alt+c'), true, '非法输入不能改掉旧键');

    const good = await env.commands[0].handler('key alt+y');
    assert.strictEqual(good.kind, 'success', JSON.stringify(good));
    assert.ok(good.text.includes('Alt+Y'), good.text);
    assert.strictEqual(env.shortcuts.map.has('alt+y'), true);
    assert.strictEqual(env.shortcuts.map.has('alt+c'), false);
    const cfg = JSON.parse(fs.readFileSync(env.cfgPath, 'utf8'));
    assert.strictEqual(cfg.tuiKey, 'alt+y', '配置应持久化: ' + JSON.stringify(cfg));

    const k1 = await env.commands[0].handler('key');
    assert.ok(k1.text.includes('Alt+Y'), k1.text);
    const st2 = await env.commands[0].handler('status');
    assert.ok(st2.text.includes('TUI 停止键: Alt+Y'), st2.text);
  } finally { env.dispose(); }
});

test('/yukkuri say 在另一窗口在播时也能抢占（takeover）', async () => {
  const env = await mount({ sessions: [], watch: [], presencePollMs: 5000 });
  try {
    await sleep(80);
    assert.strictEqual(env.other.claim({ sessionId: 'x', turn: 1 }), true);
    const res = await env.commands[0].handler('say 测试');
    assert.strictEqual(res.kind, 'success', JSON.stringify(res));
    assert.ok(res.text.includes('正在念'), res.text);
    const st = env.other.read();
    assert.ok(st.owner, '手动播放应已抢占扬声器');
    assert.strictEqual(st.owner.pid, process.pid, 'owner 应换成当前进程');
    assert.strictEqual(st.owner.instance === 'other', false);
  } finally { env.dispose(); }
});

test('同进程热重载：旧 footer 字段与快捷键先释放，新实例重新注册不留重复', async () => {
  const env = await mount({ sessions: [], watch: [] });
  try {
    await sleep(100);
    assert.strictEqual(env.other.claim({ sessionId: 'x', turn: 1 }), true);
    assert.ok(await waitFor(() => env.status.live.size === 1, 2000), '旧实例应显示 footer 字段');
    assert.strictEqual(env.shortcuts.map.size, 1);

    // 同一份 ctx / 服务上再 apply 一次（模拟插件热重载）
    env.mod.apply(env.ctx);

    assert.ok(await waitFor(() => env.status.live.size === 1, 2000), '重载后应仍只有一个字段');
    assert.strictEqual(env.shortcuts.map.size, 1, '重载后应仍只有一个快捷键: ' + Array.from(env.shortcuts.map.keys()).join(','));
    assert.strictEqual(env.shortcuts.map.has('alt+c'), true);
    const st = await env.commands[env.commands.length - 1].handler('status');
    assert.strictEqual(st.kind, 'success', JSON.stringify(st));
    assert.ok(st.text.includes('状态栏 ✓'), st.text);
  } finally { env.dispose(); }
});

test('footer 服务绑定外层 ctx（ctx.get）且监控定时器不在 ctx.inject 子 fiber 里创建', async () => {
  // TUI 的 setField 比对服务 ctx 与 AsyncLocalStorage activation token 的 fiber：
  // 若拿 ctx.inject 子 fiber 的 scope.tuiStatus 去配外层 apply 创建的监控定时器，
  // 会被 TUI 判为 stale activation 静默拒写（本回归锁住真实根因）。
  const env = await mount({ sessions: [], watch: [], splitTuiProxy: true });
  try {
    await sleep(80);
    assert.strictEqual(env.intervalsCreatedInInject, 0, 'presence 监控定时器不应在 ctx.inject 回调里首次创建');
    assert.strictEqual(env.other.claim({ sessionId: 'x', turn: 1 }), true);
    assert.ok(await waitFor(() => env.status.live.size === 1, 2000), 'footer 字段应写到 ctx.get 返回的外层服务代理');
    assert.strictEqual(env.scopeStatus.calls.length, 0, '不应把字段写到 ctx.inject 子 fiber 的 scope.tuiStatus');
  } finally { env.dispose(); }
});

test('空闲时 footer 常驻与快捷键注册在外层 token 完成，ctx.inject 子 token 零拒收', async () => {
  const env = await mount({ sessions: [], watch: [], splitTuiProxy: true, simulateTuiActivation: true });
  try {
    assert.ok(await waitFor(() => env.status.live.size === 1 && env.shortcuts.map.size === 1, 2000),
      '空闲状态下也应接上常驻 footer 和快捷键，实际 live=' + env.status.live.size + ' keys=' + env.shortcuts.map.size);
    const texts = Array.from(env.status.live.values()).map((t) => t.text);
    assert.ok(texts.some((t) => /油库里/.test(t)), 'footer 应含油库里字样: ' + texts.join(','));
    await sleep(120);
    assert.deepStrictEqual(env.staleCalls, [], '不应有服务调用发生在 ctx.inject 子 fiber token 里');
    const st = await env.commands[env.commands.length - 1].handler('status');
    assert.strictEqual(st.kind, 'success');
    assert.ok(st.text.includes('状态栏 ✓'), st.text);
    assert.ok(st.text.includes('快捷键 ✓'), st.text);
  } finally { env.dispose(); }
});

test('TUI 服务晚于 0ms 才挂载时也能在外层 token 接上，且不经子 fiber token', async () => {
  const env = await mount({
    sessions: [], watch: [], splitTuiProxy: true, simulateTuiActivation: true, deferTuiInject: true,
  });
  try {
    await sleep(60);
    assert.strictEqual(env.status.live.size, 0, '延迟注入前不应有字段');
    env.runDeferredTui();
    assert.ok(await waitFor(() => env.status.live.size === 1 && env.shortcuts.map.size === 1, 2500),
      '延迟挂载的 TUI 服务应在后续外层 tick 中接上');
    assert.deepStrictEqual(env.staleCalls, [], '延迟挂载也不应在子 token 里调用服务');
  } finally { env.dispose(); }
});
