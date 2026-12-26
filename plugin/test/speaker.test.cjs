const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSpeaker } = require('../lib/speaker.cjs');

// 跨进程单扬声器协议：状态文件 + mkdir 锁 + 单调 stop + activity 首写者

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yk-speaker-'));
}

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
  const dir = opts.dir || tmpDir();
  let clock = opts.clock === undefined ? 1000 : opts.clock;
  const now = () => clock;
  const base = {
    dir, prefix: 'unit', instance: 'A', pid: 111, now,
    staleMs: 2000, lockWaitMs: 100, lockStaleMs: 10000,
  };
  const mk = (o) => createSpeaker(Object.assign({}, base, o));
  return {
    dir, now,
    get clock() { return clock; },
    set clock(v) { clock = v; },
    mk,
    A: mk({ instance: 'A', pid: 111 }),
    B: mk({ instance: 'B', pid: 222 }),
  };
}

test('状态文件与锁都在配置目录下，文件名带前缀', () => {
  const env = makeEnv();
  try {
    const p = env.A.paths();
    assert.strictEqual(path.dirname(p.speaker), env.dir);
    assert.ok(p.speaker.endsWith('unit.speaker.json'), p.speaker);
    assert.ok(p.stop.endsWith('unit.stop.json'), p.stop);
    assert.ok(p.activity.endsWith('unit.activity.json'), p.activity);
    assert.ok(p.lock.endsWith('unit.lock'), p.lock);
  } finally { removeDir(env.dir); }
});

test('无主时 claim 成功；release 只删自己的', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.A.claim({ sessionId: 's', turn: 1 }), true);
    let st = env.A.read();
    assert.ok(st.owner);
    assert.strictEqual(st.mine, true);
    assert.strictEqual(st.playing, true);
    assert.strictEqual(st.fresh, true);
    assert.strictEqual(st.owner.sessionId, 's');
    assert.strictEqual(st.owner.turn, 1);

    assert.strictEqual(env.B.release(), false, 'B 不是 owner，release 应无效');
    assert.strictEqual(env.A.release(), true);
    st = env.A.read();
    assert.strictEqual(st.owner, null);
    assert.strictEqual(st.mine, false);
    assert.strictEqual(st.playing, false);
  } finally { removeDir(env.dir); }
});

test('新鲜的其他进程 owner 会挡住 claim；takeover 可抢', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.A.claim({ sessionId: 's', turn: 1 }), true);
    assert.strictEqual(env.B.claim({ sessionId: 's', turn: 2 }), false);
    assert.strictEqual(env.B.read().owner.instance, 'A', '失败的 claim 不能改 owner');

    assert.strictEqual(env.B.takeover({ sessionId: 's', turn: 2 }), true);
    assert.strictEqual(env.B.read().mine, true);
    assert.strictEqual(env.A.read().mine, false);
    assert.strictEqual(env.A.release(), false, '被抢后旧 owner 不能删新 owner 的文件');
    assert.strictEqual(env.B.release(), true);
  } finally { removeDir(env.dir); }
});

test('同一 pid 的另一个实例（热重载）可以 claim', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.A.claim({}), true);
    const C = env.mk({ instance: 'C', pid: 111 });
    assert.strictEqual(C.claim({}), true, '同 pid 不是存活的另一个进程');
    assert.strictEqual(C.read().mine, true);
    assert.strictEqual(env.A.read().mine, false);
  } finally { removeDir(env.dir); }
});

test('心跳只刷新自己的记录', () => {
  const env = makeEnv();
  try {
    assert.strictEqual(env.A.claim({}), true);
    env.clock = 1900;
    assert.strictEqual(env.B.heartbeat(), false, '不是 owner 不能 heartbeat');
    assert.strictEqual(env.A.heartbeat(), true);
    assert.strictEqual(env.A.read().owner.at, 1900);

    env.clock = 7901;
    let st = env.A.read();
    assert.strictEqual(st.fresh, false, '超过 staleMs 不算新鲜');
    assert.strictEqual(st.playing, false);
    assert.strictEqual(env.B.claim({}), true, '陈旧 owner 可被接管');
  } finally { removeDir(env.dir); }
});

test('损坏的状态文件按无状态处理，不抛错', () => {
  const env = makeEnv();
  try {
    fs.writeFileSync(env.A.paths().speaker, '{bad json', 'utf8');
    fs.writeFileSync(env.A.paths().stop, 'not-json', 'utf8');
    fs.writeFileSync(env.A.paths().activity, '{"x":1}', 'utf8');
    const st = env.A.read();
    assert.strictEqual(st.owner, null);
    assert.strictEqual(st.fresh, false);
    assert.strictEqual(st.playing, false);
    assert.strictEqual(st.stopAt, 0);
    assert.strictEqual(st.activity, null);

    assert.strictEqual(env.A.claim({}), true);
    assert.strictEqual(env.A.stopRequested(), 0);
    assert.ok(env.A.requestStop() >= 1000);
    const act = env.A.noteActivity({ sessionId: 's', seq: 1, turn: 1 });
    assert.strictEqual(act.origin, true);
    assert.strictEqual(act.activity.key, 's:1');
  } finally { removeDir(env.dir); }
});

test('stop 时间戳单调递增（同一毫秒也不会撞 key）', () => {
  const env = makeEnv({ clock: 5000 });
  try {
    assert.strictEqual(env.A.requestStop(), 5000);
    assert.strictEqual(env.A.stopRequested(), 5000);
    assert.strictEqual(env.A.requestStop(), 5001, '同一毫秒必须比上次大');
    env.clock = 4000;
    assert.strictEqual(env.A.requestStop(), 5002, '时钟倒退也不能变小');
    env.clock = 9000;
    assert.strictEqual(env.A.requestStop(), 9000);
    assert.strictEqual(env.A.stopRequested(), 9000);
  } finally { removeDir(env.dir); }
});

test('noteActivity 只有首写者 origin，且同时写单调 stop', () => {
  const env = makeEnv({ clock: 1000 });
  try {
    const a1 = env.A.noteActivity({ sessionId: 's', seq: 5, turn: 1 });
    assert.strictEqual(a1.origin, true);
    assert.strictEqual(a1.activity.key, 's:5');
    assert.strictEqual(a1.activity.turn, 1);
    assert.strictEqual(a1.activity.instance, 'A');
    assert.strictEqual(a1.stopAt, 1000);

    const b1 = env.B.noteActivity({ sessionId: 's', seq: 5, turn: 1 });
    assert.strictEqual(b1.origin, false, '同一个用户事件只有第一个窗口拿到 origin');
    assert.strictEqual(b1.activity.instance, 'A', 'activity 内容仍是首写者的');
    assert.strictEqual(b1.stopAt, 1001, '第二次也写 stop，且必须更大');
    assert.strictEqual(env.B.read().activity.instance, 'A');

    const b2 = env.B.noteActivity({ sessionId: 's', seq: 6, turn: 1 });
    assert.strictEqual(b2.origin, true, '新的用户事件应由新首写者拿到 origin');
    assert.strictEqual(b2.activity.key, 's:6');
    assert.strictEqual(b2.activity.instance, 'B');
    assert.strictEqual(b2.stopAt, 1002);

    const b3 = env.B.noteActivity({ sessionId: 's', turn: 7 });
    assert.strictEqual(b3.origin, true, '没有 seq 时用 turn 组成 key');
    assert.strictEqual(b3.activity.key, 's:t:7');
  } finally { removeDir(env.dir); }
});

test('锁被占时保守失败，陈旧锁可回收', () => {
  const env = makeEnv();
  const speaker = env.mk({ lockWaitMs: 20, lockStaleMs: 10000 });
  try {
    const lock = speaker.paths().lock;
    fs.mkdirSync(lock);
    assert.strictEqual(speaker.claim({}), false, '拿不到锁时宁可不播');
    const old = new Date(Date.now() - 30000);
    fs.utimesSync(lock, old, old);
    assert.strictEqual(speaker.claim({}), true, '陈旧锁应被回收后重试成功');
  } finally { removeDir(env.dir); }
});

test('状态里不包含对话文本（只说谁在播）', () => {
  const env = makeEnv();
  try {
    env.A.claim({ sessionId: 's', turn: 1, text: '私密内容' });
    const raw = fs.readFileSync(env.A.paths().speaker, 'utf8');
    assert.ok(!raw.includes('私密内容'), '状态文件不该写文本: ' + raw);
  } finally { removeDir(env.dir); }
});
