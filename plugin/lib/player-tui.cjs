'use strict';

/**
 * TUI 播放器：用外部 mpv 播 WAV。
 *
 * 为什么 TUI 需要单独一套：TUI 端没有 webServer，
 * 服务端那条 /audio?id= 的链接在那边根本没有意义。
 * 所以直接落临时文件 → spawn mpv → 播完删掉。
 *
 * 临时文件用完即删：语音内容不该在硬盘上留痕。
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// mpv 从 PATH 找 —— 装好 mpv 后把它的目录加进 PATH 就行。
// 想指定某一个具体的那份：设 YUKKURI_MPV，或者调用时传 mpvPath。
// （以前这里写死过一个本机绝对路径，别人装上去必然 spawn ENOENT。）
//
// Windows 的 mpv 发行包同时带 mpv.com（控制台包装器）和 mpv.exe。
// spawn('mpv') 会先命中 mpv.com；stop 时 child.kill() 只杀掉包装器，
// 真正发声的 mpv.exe 会变孤儿继续播到结尾（界面显示停了、声音不停）。
// 所以 Windows 默认直接找 mpv.exe；显式给 .com 时也换成同目录的 .exe（若存在）。
function preferMpvExeOnWindows(p) {
  if (process.platform !== 'win32' || typeof p !== 'string') return p;
  if (/^mpv$/i.test(p)) return 'mpv.exe';
  if (/\.com$/i.test(p)) {
    const exe = p.slice(0, -4) + '.exe';
    try {
      if (fs.existsSync(exe)) return exe;
    } catch {}
  }
  return p;
}
const DEFAULT_MPV = process.platform === 'win32' ? 'mpv.exe' : 'mpv';

/**
 * 通过 mpv 的 --input-ipc-server 命名管道/Unix socket 发一条 JSON IPC 指令。
 * 只发单条、拿到成功响应或出错/超时即断开，绝不 reject（失败 resolve false）。
 */
function defaultIpcSend(pipePath, command) {
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { if (sock) sock.destroy(); } catch {}
      resolve(!!ok);
    };
    try {
      sock = net.createConnection(pipePath);
      sock.setTimeout(600);
      sock.on('connect', () => {
        try { sock.write(JSON.stringify({ command }) + '\n'); } catch { finish(false); }
      });
      sock.on('data', (buf) => {
        finish(String(buf).includes('"error":"success"'));
      });
      sock.on('timeout', () => finish(false));
      sock.on('error', () => finish(false));
      sock.on('close', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

/**
 * @param {{mpvPath?: string, spawnFn?: Function, onError?: Function, mute?: boolean, ipcSendFn?: Function, pipePrefix?: string}} [opts]
 *
 * mute：只记账、不落盘、不 spawn。测试用 —— 跑测试时用户正坐在同一台机器前，
 * 让单测把扬声器叫起来既吓人又没法判断「到底是不是插件在念」。
 */
function createTuiPlayer(opts = {}) {
  const mpvPath = preferMpvExeOnWindows(opts.mpvPath || process.env.YUKKURI_MPV || DEFAULT_MPV);
  const spawnFn = opts.spawnFn || spawn;
  const onError = opts.onError || (() => {});
  const onState = opts.onState || (() => {});
  const ipcSendFn = typeof opts.ipcSendFn === 'function' ? opts.ipcSendFn : defaultIpcSend;
  const pipePrefix = typeof opts.pipePrefix === 'string' && opts.pipePrefix
    ? opts.pipePrefix
    : (process.platform === 'win32'
      ? '\\\\.\\pipe\\yukkuri-tts-'
      : path.join(os.tmpdir(), 'yukkuri-tts-'));
  const mute = opts.mute === true || process.env.YUKKURI_MUTE === '1';

  let dir = null;
  let seq = 0;
  let pipeSeq = 0;
  let proc = null;
  let procPipe = null;
  let paused = false;
  let current = null;
  const queue = [];
  let stopped = false;
  let plays = 0;
  let lastStateKey = '';

  // 播放状态变化通知（index.js 用它驱动 presence 的心跳/释放）。
  // 只在 playing/depth/paused 真的变化时发，避免重复回调。
  // 回调参数仍只含 { playing, depth }（保持外部契约），paused 用 isPaused() 读。
  function currentDepth() {
    return queue.length + (proc ? 1 : 0);
  }

  function emitState() {
    const playing = proc !== null;
    const depth = currentDepth();
    const key = (playing ? '1' : '0') + ':' + depth + ':' + (paused ? '1' : '0');
    if (key === lastStateKey) return;
    lastStateKey = key;
    try {
      onState({ playing, depth });
    } catch (err) {
      try { onError(err); } catch {}
    }
  }

  function ensureDir() {
    if (!dir) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yukkuri-'));
    }
    return dir;
  }

  function cleanup(file) {
    if (!file) return;
    try { fs.unlinkSync(file); } catch {}
    // 目录空了就顺手删掉，别等 dispose()。
    // dispose() 只在正常退出时执行；TUI 直接关窗口（或进程被强杀）时它不会跑，
    // 于是每起一次进程就在 %TEMP% 里留一个空目录 —— 实测攒了两百多个。
    // 队列里还有待播文件时目录非空，rmdir 会失败，正好保留。
    if (dir) {
      try {
        fs.rmdirSync(dir);
        dir = null;
      } catch {}
    }
  }

  function next() {
    if (stopped) return;
    const item = queue.shift();
    if (!item) {
      current = null;
      emitState();
      return;
    }
    current = item;

    const pipePath = pipePrefix + process.pid + '-' + (++pipeSeq);
    let child;
    try {
      child = spawnFn(mpvPath, ['--no-video', '--really-quiet', '--no-terminal', '--input-ipc-server=' + pipePath, item.file], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      onError(err, item);
      cleanup(item.file);
      next();
      return;
    }

    proc = child;
    procPipe = pipePath;

    const done = () => {
      cleanup(item.file);
      // 旧进程的 exit 可能晚于 stop()/下一轮 play() 到达；只允许当前进程推进队列。
      // 否则旧 exit 会消费新一轮的队列并额外 spawn 一个 mpv（代际竞态）。
      if (proc !== child) return;
      proc = null;
      procPipe = null;
      paused = false;
      if (stopped) return;
      next();
    };

    child.on('exit', done);
    child.on('error', (err) => {
      onError(err, item);
      done();
    });
    emitState();
  }

  function stopPlayback() {
    stopped = true;
    paused = false;
    procPipe = null;
    const pendingItems = queue.splice(0);
    const cur = current;
    current = null;
    if (proc) {
      const child = proc;
      proc = null;
      try { child.kill(); } catch {}
    }
    // 队列里还没播的临时 WAV 也要删，不能只删当前这段（否则 stop/dispose 后
    // 会在临时目录里留下一串没人管的文件，目录也因此删不掉）。
    for (const item of pendingItems) cleanup(item.file);
    if (cur) cleanup(cur.file);
    emitState();
  }

  return {
    /** 排进队列；空闲就立刻播 */
    play(wav, meta) {
      if (!wav || !wav.length) return null;
      stopped = false;
      const wasPaused = paused && proc !== null;
      paused = false;
      plays += 1;

      if (mute) return { file: null, meta: meta || null };

      const file = path.join(ensureDir(), 'seg-' + ++seq + '.wav');
      fs.writeFileSync(file, wav);

      const item = { file, meta: meta || null };
      queue.push(item);
      if (!proc) next();
      else if (wasPaused && procPipe) {
        Promise.resolve().then(() => ipcSendFn(procPipe, ['set_property', 'pause', false])).catch(() => {});
      }
      emitState();
      return item;
    },

    stop() {
      stopPlayback();
    },

    isPlaying() {
      return proc !== null;
    },

    isPaused() {
      return !!(proc && paused);
    },

    /** 暂停当前 mpv：保留进程、队列和临时 WAV，resume 可从原处继续；返回是否执行了暂停。 */
    pause() {
      if (!proc || paused) return false;
      const target = procPipe;
      paused = true;
      if (target) {
        Promise.resolve()
          .then(() => ipcSendFn(target, ['set_property', 'pause', true]))
          .catch((err) => { try { onError(err); } catch {} });
      }
      emitState();
      return true;
    },

    /** 继续已暂停的 mpv；返回是否执行了继续。 */
    resume() {
      if (!proc || !paused) return false;
      const target = procPipe;
      paused = false;
      if (target) {
        Promise.resolve()
          .then(() => ipcSendFn(target, ['set_property', 'pause', false]))
          .catch((err) => { try { onError(err); } catch {} });
      }
      emitState();
      return true;
    },

    /** 累计被要求播放的段数（mute 时也记账） */
    playedCount() {
      return plays;
    },

    /** 队列长度（含正在播的那条） */
    depth() {
      return currentDepth();
    },

    /** 退出时把临时目录一起清掉 */
    dispose() {
      stopPlayback();
      if (dir) {
        // 逐文件删除再 rmdir：个别环境下递归 rmSync 会静默不删。
        try {
          for (const name of fs.readdirSync(dir)) {
            try { fs.unlinkSync(path.join(dir, name)); } catch {}
          }
        } catch {}
        try { fs.rmdirSync(dir); } catch {}
        dir = null;
      }
    },
  };
}

module.exports = { createTuiPlayer, DEFAULT_MPV };
