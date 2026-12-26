const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSpeaker } = require('../lib/speaker.cjs');
const { createPresence } = require('../lib/presence.cjs');

// 本进程协调器：与真实 speaker（临时目录）和假 player 配合，不启动 mpv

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

function makeEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yk-presence-'));
  let clock = 10000;
  const now = () => clock;
  const base = { dir, prefix: 'unit', instance: 'me', pid: 111, now, staleMs: 2000, lockWaitMs: 50 };
  const me = createSpeaker(base);
  const other = createSpeaker(Object.assign({}, base, { instance: 'other', pid: 222 }));
  if (opts.initialStop) other.requestStop();
  const player = {
    playing: false,
    stops: 0,
    isPlaying() { return this.playing; },
    stop() { this.playing = false; this.stops += 1; },
  };
  const views = [];
  let skipped = 0;
  let viewHook = opts.onView || null;
  const presence = createPresence({
    speaker: me,
    player,
    pollMs: opts.pollMs === undefined ? 100000 : opts.pollMs,
    now,
    pendingTtlMs: 500,
    onView: (v) => { views.push(v); if (viewHook) viewHook(v); },
    onSkipped: () => { skipped += 1; },
    log: () => {},
  });
  return {
    dir, me, other, player, presence, views,
    get clock() { return clock; },
    set clock(v) { clock = v; },
    get skipped() { return skipped; },
    setViewHook(fn) { viewHook = fn; },
  };
}

function cleanup(env) {
  try { env.presence.dispose(); } catch {}
  removeDir(env.dir);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('claim 成功后开始播放，tick 报告本窗口在播', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.presence.claimForPlayback({ sessionId: 's', turn: 1 }), true);
    env.player.playing = true;
    const v = env.presence.tick();
    assert.strictEqual(v.playing, true);
    assert.strictEqual(v.local, true);
    assert.strictEqual(v.mine, true);
    assert.strictEqual(env.me.read().mine, true);
    assert.strictEqual(env.me.read().owner.sessionId, 's');
  } finally { cleanup(env); }
});

test('别人在播时 claim 失败并计数 skipped，takeover 成功不计数', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.other.claim({}), true);
    assert.strictEqual(env.presence.claimForPlayback(), false);
    assert.strictEqual(env.skipped, 1);
    assert.strictEqual(env.presence.claimForPlayback({ countSkip: false }), false);
    assert.strictEqual(env.skipped, 1, 'countSkip=false 不累加');
    assert.strictEqual(env.presence.claimForPlayback({ takeover: true }), true);
    assert.strictEqual(env.skipped, 1, 'takeover 成功不增加 skipped');
    assert.strictEqual(env.me.read().mine, true);
  } finally { cleanup(env); }
});

test('播放中 tick 会刷新心跳', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    env.clock = 11000;
    env.presence.tick();
    assert.strictEqual(env.me.read().owner.at, 11000);
  } finally { cleanup(env); }
});

test('所有权被抢后立刻停本地，绝不再出声', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    assert.strictEqual(env.other.takeover({}), true);
    const v = env.presence.tick();
    assert.strictEqual(env.player.playing, false, '失去锁必须停');
    assert.strictEqual(env.player.stops, 1);
    assert.strictEqual(v.local, false);
    assert.strictEqual(v.playing, true, '视图应显示别人在播');
    assert.strictEqual(v.mine, false);
  } finally { cleanup(env); }
});

test('持锁但本地没在播（播完/mute）时立刻释放', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    assert.strictEqual(env.player.playing, false);
    env.presence.tick();
    assert.strictEqual(env.me.read().owner, null, '空闲就应让出扬声器');
    assert.strictEqual(env.me.read().mine, false);
  } finally { cleanup(env); }
});

test('新的 stop 请求会停本地并释放；已见过的旧 stop 不再重复生效', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    const stopAt = env.other.requestStop();
    const v = env.presence.tick();
    assert.strictEqual(env.player.playing, false);
    assert.strictEqual(env.player.stops, 1);
    assert.strictEqual(env.me.read().owner, null);
    assert.strictEqual(v.playing, false);
    assert.ok(stopAt > 0);

    // 重新拿回扬声器；旧停止请求（已见过）不该再把新播放掐掉
    assert.strictEqual(env.presence.claimForPlayback({ takeover: true }), true);
    env.player.playing = true;
    env.clock += 10;
    const v2 = env.presence.tick();
    assert.strictEqual(env.player.playing, true, '旧 stop 不应重复生效');
    assert.strictEqual(v2.local, true);
    assert.strictEqual(env.player.stops, 1);
  } finally { cleanup(env); }
});

test('启动前就存在的旧 stop 不影响之后的播放', () => {
  const env = makeEnv({ initialStop: true });
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    const v = env.presence.tick();
    assert.strictEqual(env.player.playing, true);
    assert.strictEqual(v.local, true);
  } finally { cleanup(env); }
});

test('noteActivity 首写者拿到 pending，consumePending 一次即清', () => {
  const env = makeEnv();
  try {
    const r = env.presence.noteActivity({ sessionId: 's', turn: 1, seq: 7 });
    assert.strictEqual(r.origin, true);
    assert.strictEqual(env.presence.consumePending('s', 1), true);
    assert.strictEqual(env.presence.consumePending('s', 1), false, '资格只能用一次');
  } finally { cleanup(env); }
});

test('非 origin 的 noteActivity 不获得 takeover 资格', () => {
  const env = makeEnv();
  try {
    env.other.noteActivity({ sessionId: 's', turn: 1, seq: 5 });
    const r = env.presence.noteActivity({ sessionId: 's', turn: 1, seq: 5 });
    assert.strictEqual(r.origin, false);
    assert.strictEqual(env.presence.consumePending('s', 1), false);
  } finally { cleanup(env); }
});

test('更新的用户活动会清掉旧 pending；pending 会过期', () => {
  const env = makeEnv();
  try {
    env.presence.noteActivity({ sessionId: 's', turn: 1, seq: 1 });
    env.other.noteActivity({ sessionId: 's', turn: 2, seq: 2 });
    env.presence.tick();
    assert.strictEqual(env.presence.consumePending('s', 1), false, '别的窗口有更新活动，旧资格作废');

    const r = env.presence.noteActivity({ sessionId: 's', turn: 3, seq: 3 });
    assert.strictEqual(r.origin, true);
    env.clock += 1000;
    assert.strictEqual(env.presence.consumePending('s', 3), false, '过期资格不能用');
  } finally { cleanup(env); }
});

test('turnEnded 清掉匹配但未消费的 pending，不误清别的轮次', () => {
  const env = makeEnv();
  try {
    env.presence.noteActivity({ sessionId: 's', turn: 1, seq: 1 });
    env.presence.turnEnded('other', 1);
    assert.strictEqual(env.presence.consumePending('s', 1), true, '别的会话结束不该清');

    env.presence.noteActivity({ sessionId: 's', turn: 2, seq: 2 });
    env.presence.turnEnded('s', 1);
    assert.strictEqual(env.presence.consumePending('s', 2), true, '别的轮次结束不该清');

    env.presence.noteActivity({ sessionId: 's', turn: 3, seq: 3 });
    env.presence.turnEnded('s', 3);
    assert.strictEqual(env.presence.consumePending('s', 3), false, '匹配轮次结束应清掉');
  } finally { cleanup(env); }
});

test('stopAll 停本地、释放锁、写全局 stop；不清 pending', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    const r = env.presence.stopAll();
    assert.strictEqual(r.localStopped, true);
    assert.strictEqual(env.player.playing, false);
    assert.strictEqual(env.me.read().owner, null);
    assert.ok(r.stopAt > 0);
    assert.ok(env.me.stopRequested() >= r.stopAt);
    assert.strictEqual(r.view.playing, false);
    assert.strictEqual(r.view.local, false);

    env.presence.noteActivity({ sessionId: 's', turn: 5, seq: 9 });
    env.presence.stopAll();
    assert.strictEqual(env.presence.consumePending('s', 5), true, '停止声音不等于取消生成');
  } finally { cleanup(env); }
});

test('tick 重入时不会递归调用 onView', () => {
  const env = makeEnv();
  let calls = 0;
  try {
    env.setViewHook(() => {
      calls += 1;
      env.presence.tick();
    });
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    env.presence.tick();
    assert.strictEqual(calls, 1);
  } finally { cleanup(env); }
});

test('dispose 停本地、释放锁、停定时器', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    env.presence.dispose();
    assert.strictEqual(env.player.playing, false);
    assert.strictEqual(env.player.stops, 1);
    assert.strictEqual(env.me.read().owner, null);
    assert.strictEqual(env.presence.claimForPlayback(), false);
    assert.ok(env.presence.tick());
  } finally { removeDir(env.dir); }
});

test('定时监控会自己刷新心跳', async () => {
  const env = makeEnv({ pollMs: 15 });
  try {
    assert.strictEqual(env.presence.claimForPlayback(), true);
    env.player.playing = true;
    env.clock = 12000;
    await sleep(80);
    assert.strictEqual(env.me.read().owner.at, 12000, '监控 tick 应刷新 at');
  } finally { cleanup(env); }
});
