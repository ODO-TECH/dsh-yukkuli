const test = require('node:test');
const assert = require('node:assert');
// 这个文件要验证真实的队列与落盘行为，必须把静音关掉。
// （外面整体跑测试时可能设了 YUKKURI_MUTE=1 防止突然出声，别让它泄漏进来。）
delete process.env.YUKKURI_MUTE;

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createTuiPlayer, DEFAULT_MPV } = require('../lib/player-tui.cjs');

// TUI 播放器：用假的 spawn 验证队列、清理、停止

function fakeSpawn() {
  const spawned = [];
  const fn = (cmd, args) => {
    const child = new EventEmitter();
    child.cmd = cmd;
    child.args = args;
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit('exit', 0); };
    spawned.push(child);
    return child;
  };
  return { fn, spawned };
}

function asyncFakeSpawn() {
  const spawned = [];
  const fn = (cmd, args) => {
    const child = new EventEmitter();
    child.cmd = cmd;
    child.args = args;
    child.killed = false;
    // 真实 mpv 被 kill 后 exit 是异步到达的；这里不自动 emit，交给测试控制时序。
    child.kill = () => { child.killed = true; };
    spawned.push(child);
    return child;
  };
  return { fn, spawned };
}

const WAV = Buffer.alloc(44 + 100);

test('Windows 默认命令是 mpv.exe，不命中 mpv.com 控制台包装器', () => {
  assert.strictEqual(DEFAULT_MPV, process.platform === 'win32' ? 'mpv.exe' : 'mpv');
});

test('Windows 上显式给 mpv.com 时改用同目录的 mpv.exe', () => {
  if (process.platform !== 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yukkuri-mpv-test-'));
  const com = path.join(dir, 'mpv.com');
  const exe = path.join(dir, 'mpv.exe');
  fs.writeFileSync(com, '');
  fs.writeFileSync(exe, '');
  try {
    const { fn, spawned } = fakeSpawn();
    const p = createTuiPlayer({ spawnFn: fn, mpvPath: com });
    p.play(WAV);
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(spawned[0].cmd, exe, '应跳过控制台包装器，直接启动 mpv.exe');
    p.dispose();
  } finally {
    try { fs.unlinkSync(com); } catch {}
    try { fs.unlinkSync(exe); } catch {}
    try { fs.rmdirSync(dir); } catch {}
  }
});

test('play 会写临时文件并 spawn mpv', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV, { text: 'hi' });
  assert.strictEqual(spawned.length, 1, '应启动一次 mpv');
  assert.strictEqual(spawned[0].cmd, 'mpv.exe');
  assert.ok(spawned[0].args.includes('--no-video'), '应带 --no-video');

  const file = spawned[0].args[spawned[0].args.length - 1];
  assert.ok(fs.existsSync(file), '临时文件应存在: ' + file);
  assert.ok(file.endsWith('.wav'));

  p.dispose();
});

test('播完自动删临时文件并播下一条', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  p.play(WAV);
  assert.strictEqual(spawned.length, 1, '空闲前只启动一个');

  const firstFile = spawned[0].args[spawned[0].args.length - 1];
  spawned[0].emit('exit', 0);

  assert.ok(!fs.existsSync(firstFile), '第一条应被删掉: ' + firstFile);
  assert.strictEqual(spawned.length, 2, '应接着播第二条');

  p.dispose();
});

test('播完把临时目录也删掉（进程被强杀时不留空目录）', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  const file = spawned[0].args[spawned[0].args.length - 1];
  const dir = path.dirname(file);
  assert.ok(fs.existsSync(dir), '应建了临时目录: ' + dir);

  spawned[0].emit('exit', 0);
  assert.ok(!fs.existsSync(file), '文件应被删掉');
  assert.ok(!fs.existsSync(dir), '空目录也应被删掉: ' + dir);

  p.dispose();
});

test('队列里还有待播的段时，不能把目录删掉', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  p.play(WAV);
  const dir = path.dirname(spawned[0].args[spawned[0].args.length - 1]);

  spawned[0].emit('exit', 0);
  assert.ok(fs.existsSync(dir), '第二条还在目录里，目录不能删: ' + dir);

  p.dispose();
});

test('stop 会杀掉进程并清空队列', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  p.play(WAV);
  p.play(WAV);
  assert.ok(p.isPlaying());

  p.stop();
  assert.strictEqual(spawned[0].killed, true, '应被杀掉');
  assert.strictEqual(p.isPlaying(), false);
  assert.strictEqual(p.depth(), 0, '队列应清空');
  assert.strictEqual(spawned.length, 1, '停止后不该再启动新的');

  p.dispose();
});

test('stop 之后还能再 play', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  p.stop();
  p.play(WAV);
  assert.strictEqual(spawned.length, 2, '停止后应能重新开始');

  p.dispose();
});

test('旧进程异步 exit 不会提前消费新一轮队列或额外 spawn', () => {
  const { fn, spawned } = asyncFakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  p.stop();
  p.play(WAV);
  p.play(WAV);
  assert.strictEqual(spawned.length, 2, '停止后新一轮应有 1 个 mpv 在播、1 个排队');
  assert.strictEqual(p.depth(), 2);

  // 旧进程（spawned[0]）的 exit 晚到：不能把 spawned[1] 的播放或队列弄乱。
  spawned[0].emit('exit', 0);
  assert.strictEqual(spawned.length, 2, '旧 exit 不应提前启动排队的下一段');
  assert.strictEqual(p.isPlaying(), true, '新一轮仍在播放');
  assert.strictEqual(p.depth(), 2, '队列深度不应被旧 exit 改变');

  // 当前进程正常结束后，才应接着播队列里的下一段。
  spawned[1].emit('exit', 0);
  assert.strictEqual(spawned.length, 3, '当前段结束后应启动排队段');
  assert.strictEqual(p.depth(), 1);

  p.dispose();
});

test('空音频不播', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn });
  p.play(Buffer.alloc(0));
  p.play(null);
  assert.strictEqual(spawned.length, 0);
});

test('spawn 抛错时继续处理队列', () => {
  const errs = [];
  let n = 0;
  const fn = () => {
    n += 1;
    throw new Error('mpv 不存在');
  };
  const p = createTuiPlayer({ spawnFn: fn, onError: (e) => errs.push(e) });

  p.play(WAV);
  p.play(WAV);
  assert.ok(errs.length >= 1, '应报错');

  p.dispose();
});

test('depth 反映队列深度', () => {
  const { fn } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn });
  assert.strictEqual(p.depth(), 0);
  p.play(WAV);
  assert.strictEqual(p.depth(), 1);
  p.play(WAV);
  assert.strictEqual(p.depth(), 2);
  p.dispose();
});

test('onState 报告 playing/depth 的变化顺序', () => {
  const { fn, spawned } = fakeSpawn();
  const states = [];
  const p = createTuiPlayer({ spawnFn: fn, onState: (s) => states.push({ ...s }) });

  p.play(WAV);
  p.play(WAV);
  spawned[0].emit('exit', 0);
  spawned[1].emit('exit', 0);

  assert.deepStrictEqual(states, [
    { playing: true, depth: 1 },
    { playing: true, depth: 2 },
    { playing: true, depth: 1 },
    { playing: false, depth: 0 },
  ]);
  p.dispose();
});

test('stop 会清掉队列里所有待播的临时 WAV，目录也一起删', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  p.play(WAV);
  p.play(WAV);
  const dir = path.dirname(spawned[0].args[spawned[0].args.length - 1]);
  assert.strictEqual(fs.readdirSync(dir).length, 3, '应有 3 个待播/播放中的文件');

  p.stop();
  assert.strictEqual(p.isPlaying(), false);
  assert.strictEqual(p.depth(), 0);
  assert.strictEqual(spawned.length, 1, '停止后不该再启动');
  assert.ok(!fs.existsSync(dir), '队列里的临时 WAV 和目录都应被清掉: ' + dir);

  p.dispose();
});

test('dispose 会停播并逐文件删除临时目录', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, mpvPath: 'mpv.exe' });

  p.play(WAV);
  p.play(WAV);
  const dir = path.dirname(spawned[0].args[spawned[0].args.length - 1]);
  assert.ok(fs.existsSync(dir));

  p.dispose();
  assert.strictEqual(p.isPlaying(), false);
  assert.ok(!fs.existsSync(dir), 'dispose 后临时目录应不存在: ' + dir);
});

test('mute 时只记账不 spawn，也不报告 playing', () => {
  const { fn, spawned } = fakeSpawn();
  const states = [];
  const p = createTuiPlayer({ spawnFn: fn, mute: true, onState: (s) => states.push(s) });

  const item = p.play(WAV, { text: 'hi' });
  assert.deepStrictEqual(item, { file: null, meta: { text: 'hi' } });
  assert.strictEqual(spawned.length, 0, 'mute 不该 spawn');
  assert.strictEqual(p.playedCount(), 1, 'mute 仍然记账');
  assert.strictEqual(p.isPlaying(), false);
  assert.strictEqual(states.length, 0, 'mute 不该报告 playing');

  p.dispose();
});

test('pause/resume 通过 mpv IPC 管道发 set_property pause，进程和队列保持不动', async () => {
  const { fn, spawned } = fakeSpawn();
  const sent = [];
  const p = createTuiPlayer({
    spawnFn: fn,
    mpvPath: 'mpv.exe',
    ipcSendFn: (pipe, cmd) => { sent.push({ pipe, cmd }); return Promise.resolve(true); },
  });

  p.play(WAV);
  p.play(WAV);
  const file = spawned[0].args[spawned[0].args.length - 1];
  const pipeArg = spawned[0].args.find((a) => a.startsWith('--input-ipc-server='));
  assert.ok(pipeArg && pipeArg.length > '--input-ipc-server='.length, '应带 --input-ipc-server 参数');
  assert.ok(spawned[0].args.indexOf(pipeArg) < spawned[0].args.length - 1, 'pipe 参数必须在 WAV 路径之前');

  assert.strictEqual(p.pause(), true);
  assert.strictEqual(p.isPaused(), true);
  assert.strictEqual(p.isPlaying(), true, '暂停时进程仍在（保持锁与心跳）');
  assert.strictEqual(p.depth(), 2, '暂停不清队列');
  assert.strictEqual(fs.existsSync(file), true, '暂停时临时 WAV 保留');
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(sent[0], { pipe: pipeArg.slice('--input-ipc-server='.length), cmd: ['set_property', 'pause', true] });

  assert.strictEqual(p.pause(), false, '重复暂停是空操作');
  assert.strictEqual(p.resume(), true);
  assert.strictEqual(p.isPaused(), false);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(sent[1], { pipe: pipeArg.slice('--input-ipc-server='.length), cmd: ['set_property', 'pause', false] });
  assert.strictEqual(p.resume(), false);

  // 自然播完当前段自动进入下一段，paused 复位
  p.pause();
  spawned[0].emit('exit', 0);
  assert.strictEqual(p.isPaused(), false);
  assert.strictEqual(spawned.length, 2);
  p.dispose();
});

test('pause/resume 触发 onState 变化但 onState 参数仍只有 playing 和 depth', () => {
  const { fn } = fakeSpawn();
  const states = [];
  const p = createTuiPlayer({ spawnFn: fn, ipcSendFn: () => Promise.resolve(true), onState: (s) => states.push(s) });
  p.play(WAV);
  p.pause();
  p.pause();
  p.resume();
  p.stop();
  assert.deepStrictEqual(states, [
    { playing: true, depth: 1 },
    { playing: true, depth: 1 },
    { playing: true, depth: 1 },
    { playing: false, depth: 0 },
  ]);
});

test('暂停时 stop 会终止进程、清队列并复位 paused', () => {
  const { fn, spawned } = fakeSpawn();
  const p = createTuiPlayer({ spawnFn: fn, ipcSendFn: () => Promise.resolve(true) });
  p.play(WAV);
  p.play(WAV);
  assert.strictEqual(p.pause(), true);
  p.stop();
  assert.strictEqual(p.isPaused(), false);
  assert.strictEqual(p.isPlaying(), false);
  assert.strictEqual(spawned[0].killed, true);
  assert.strictEqual(spawned.length, 1);
  p.dispose();
});

test('暂停中来新 play 会自动解除 mpv 暂停，避免新段卡在暂停进程后面', async () => {
  const { fn } = fakeSpawn();
  const sent = [];
  const p = createTuiPlayer({
    spawnFn: fn,
    ipcSendFn: (pipe, cmd) => { sent.push(cmd); return Promise.resolve(true); },
  });
  p.play(WAV);
  p.pause();
  p.play(WAV);
  assert.strictEqual(p.isPaused(), false);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(sent[sent.length - 1], ['set_property', 'pause', false]);
  p.dispose();
});
