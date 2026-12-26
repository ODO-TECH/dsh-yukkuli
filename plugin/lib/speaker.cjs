'use strict';

/**
 * 跨进程「谁在朗读」的共享状态与互斥锁。
 *
 * 设计目标（宁漏不叠）：
 *   - 同一时刻只允许一个 TUI 进程真正持有 mpv 朗读；
 *   - 每个状态修改都在跨进程锁里做，避免「两个进程同时读到无主、同时 claim」；
 *   - 只有心跳新鲜（staleMs 内）的 owner 才算活着，进程崩溃/强杀后别人可以接管；
 *   - 不写对话文本，不写 WAV；只写 id / 时间戳；
 *   - 文件损坏、缺失、半写一律容错，读不到就当无状态。
 *
 * 状态文件与配置文件同目录，文件名前缀取配置文件 basename（index.js 传入），
 * 这样 YUKKURI_CFG_PATH 指向不同测试文件时天然隔离：
 *   <prefix>.speaker.json   当前持有者
 *   <prefix>.stop.json      全局停止请求（at 单调递增）
 *   <prefix>.activity.json  最近一次真实用户活动（谁先写谁 origin）
 *   <prefix>.lock/          mkdir 原子锁（空目录）
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_STALE_MS = 6000;
const DEFAULT_LOCK_STALE_MS = 2000;
const DEFAULT_LOCK_WAIT_MS = 500;

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function stopAtOf(raw) {
  return raw && finiteNumber(raw.at) ? raw.at : 0;
}

function sanitizeOwner(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const instance = typeof raw.instance === 'string' ? raw.instance : '';
  if (!instance) return null;
  const pid = finiteNumber(raw.pid) ? raw.pid : 0;
  const at = finiteNumber(raw.at) ? raw.at : 0;
  const startedAt = finiteNumber(raw.startedAt) ? raw.startedAt : at;
  return {
    v: 1,
    instance,
    pid,
    playing: raw.playing !== false,
    startedAt,
    at,
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    ...(finiteNumber(raw.turn) ? { turn: raw.turn } : {}),
  };
}

function sanitizeActivity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const key = typeof raw.key === 'string' ? raw.key : '';
  if (!key) return null;
  return {
    v: 1,
    key,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    seq: finiteNumber(raw.seq) ? raw.seq : null,
    ...(finiteNumber(raw.turn) ? { turn: raw.turn } : {}),
    instance: typeof raw.instance === 'string' ? raw.instance : '',
    at: finiteNumber(raw.at) ? raw.at : 0,
  };
}

function createSpeaker(opts = {}) {
  const dir = opts.dir || '.';
  const prefix = opts.prefix || 'yukkuri-tts';
  const instance = String(opts.instance || '');
  const pid = finiteNumber(opts.pid) ? opts.pid : process.pid;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const staleMs = finiteNumber(opts.staleMs) ? opts.staleMs : DEFAULT_STALE_MS;
  const lockStaleMs = finiteNumber(opts.lockStaleMs) ? opts.lockStaleMs : DEFAULT_LOCK_STALE_MS;
  const lockWaitMs = finiteNumber(opts.lockWaitMs) ? opts.lockWaitMs : DEFAULT_LOCK_WAIT_MS;
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  const speakerPath = path.join(dir, prefix + '.speaker.json');
  const stopPath = path.join(dir, prefix + '.stop.json');
  const activityPath = path.join(dir, prefix + '.activity.json');
  const lockDir = path.join(dir, prefix + '.lock');

  const sleepBuffer = typeof SharedArrayBuffer === 'function' ? new SharedArrayBuffer(4) : null;

  function sleepSync(ms) {
    if (!(ms > 0)) return;
    if (sleepBuffer) {
      try {
        Atomics.wait(new Int32Array(sleepBuffer), 0, 0, ms);
        return;
      } catch {}
    }
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }

  function acquireLock() {
    const start = Date.now();
    let dirTried = false;
    for (;;) {
      try {
        fs.mkdirSync(lockDir);
        return true;
      } catch (err) {
        if (err && err.code === 'ENOENT' && !dirTried) {
          dirTried = true;
          try { fs.mkdirSync(dir, { recursive: true }); } catch {}
          continue;
        }
        if (!err || err.code !== 'EEXIST') return false;
        // 锁目录存在：检查是否陈旧（持有者崩溃留下）
        try {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > lockStaleMs) {
            try { fs.rmdirSync(lockDir); } catch {}
            continue;
          }
        } catch {
          // 锁刚被释放，立刻重试
          continue;
        }
        if (Date.now() - start >= lockWaitMs) return false;
        sleepSync(5);
      }
    }
  }

  function releaseLock() {
    try { fs.rmdirSync(lockDir); } catch {}
  }

  /** 在跨进程锁内执行；拿不到锁返回 { ok:false }（不抛）。 */
  function withLock(fn) {
    if (!acquireLock()) return { ok: false };
    try {
      return { ok: true, value: fn() };
    } catch (err) {
      log('状态锁内操作失败: ' + (err && err.message));
      return { ok: false };
    } finally {
      releaseLock();
    }
  }

  function readJson(file) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const v = JSON.parse(raw);
      if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
      return v;
    } catch {
      return null;
    }
  }

  /**
   * 原子写：先写临时文件再 rename；rename 失败（个别文件系统）回退直接写。
   * 临时文件带 pid/instance，锁失败并发写时也尽量不互相覆盖临时文件名。
   */
  function writeJson(file, obj) {
    let text;
    try {
      text = JSON.stringify(obj);
    } catch {
      return false;
    }
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const tmp = file + '.tmp-' + process.pid + '-' + instance.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) + '-' + Math.random().toString(36).slice(2, 8);
    try {
      fs.writeFileSync(tmp, text, 'utf8');
      try {
        fs.renameSync(tmp, file);
        return true;
      } catch {
        try { fs.unlinkSync(tmp); } catch {}
      }
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      log('写状态文件失败（改直接写）: ' + (err && err.message));
    }
    try {
      fs.writeFileSync(file, text, 'utf8');
      return true;
    } catch (err) {
      log('直接写状态文件也失败: ' + (err && err.message));
      return false;
    }
  }

  function writeStopLocked() {
    const prev = readJson(stopPath);
    const prevAt = stopAtOf(prev);
    const at = Math.max(now(), prevAt + 1);
    writeJson(stopPath, { v: 1, at, by: { instance, pid } });
    return at;
  }

  function writeOwnerLocked(meta, stamp) {
    const owner = {
      v: 1,
      instance,
      pid,
      playing: true,
      startedAt: stamp,
      at: stamp,
      ...(meta && meta.sessionId !== undefined && meta.sessionId !== null
        ? { sessionId: String(meta.sessionId) }
        : {}),
      ...(meta && finiteNumber(meta.turn) ? { turn: meta.turn } : {}),
    };
    writeJson(speakerPath, owner);
    return owner;
  }

  function read() {
    const owner = sanitizeOwner(readJson(speakerPath));
    const stamp = now();
    const fresh = !!owner && (stamp - owner.at) <= staleMs;
    const mine = !!owner && owner.instance === instance;
    const playing = !!owner && fresh && owner.playing === true;
    const stopAt = stopAtOf(readJson(stopPath));
    return {
      owner,
      fresh,
      mine,
      playing,
      stopAt,
      activity: sanitizeActivity(readJson(activityPath)),
    };
  }

  /**
   * 争抢扬声器：无主 / 不新鲜 / 同 pid（热重载、同进程测试）/ 同一实例 /
   * 旧 owner 已不在播 → 成功；活着的其他进程在播 → 失败。
   */
  function claim(meta) {
    const res = withLock(() => {
      const raw = sanitizeOwner(readJson(speakerPath));
      const stamp = now();
      const fresh = !!raw && (stamp - raw.at) <= staleMs;
      if (raw && fresh && raw.playing !== false && raw.pid !== pid && raw.instance !== instance) {
        return false;
      }
      writeOwnerLocked(meta, stamp);
      return true;
    });
    return res.ok ? res.value === true : false;
  }

  /** 强制抢占（手动 /say、/speak、用户活动的 origin 轮次）。 */
  function takeover(meta) {
    const res = withLock(() => {
      writeOwnerLocked(meta, now());
      return true;
    });
    return res.ok ? res.value === true : false;
  }

  /** 仅当 owner 还是自己时刷新心跳。 */
  function heartbeat() {
    const res = withLock(() => {
      const raw = sanitizeOwner(readJson(speakerPath));
      if (!raw || raw.instance !== instance) return false;
      raw.at = now();
      raw.playing = true;
      writeJson(speakerPath, raw);
      return true;
    });
    return res.ok ? res.value === true : false;
  }

  /** 仅当 owner 还是自己时删除 speaker 文件。 */
  function release() {
    const res = withLock(() => {
      const raw = sanitizeOwner(readJson(speakerPath));
      if (!raw || raw.instance !== instance) return false;
      try {
        fs.unlinkSync(speakerPath);
      } catch (err) {
        if (err && err.code !== 'ENOENT') return false;
      }
      return true;
    });
    return res.ok ? res.value === true : false;
  }

  function requestStop() {
    const res = withLock(() => writeStopLocked());
    if (res.ok) return res.value;
    // 锁拿不到也尽力写 stop（停止比播放重要）
    return writeStopLocked();
  }

  function stopRequested() {
    return stopAtOf(readJson(stopPath));
  }

  /**
   * 记录一次真实用户活动：同一 key（sessionId:seq）只有第一个写 activity 的进程
   * 拿到 origin=true；同时写全局 stop（单调），让所有窗口停掉旧朗读。
   */
  function noteActivity(meta = {}) {
    const sessionId = meta.sessionId === undefined || meta.sessionId === null ? '' : String(meta.sessionId);
    const seq = finiteNumber(meta.seq) ? meta.seq : null;
    const turn = finiteNumber(meta.turn) ? meta.turn : null;
    const key = sessionId + ':' + (seq === null ? ('t:' + (turn === null ? String(now()) : String(turn))) : String(seq));

    const execute = () => {
      const prev = sanitizeActivity(readJson(activityPath));
      let origin = false;
      let activity = prev;
      if (!prev || prev.key !== key) {
        const stamp = now();
        activity = {
          v: 1,
          key,
          sessionId,
          seq,
          ...(turn === null ? {} : { turn }),
          instance,
          at: stamp,
        };
        writeJson(activityPath, activity);
        origin = true;
      }
      const stopAt = writeStopLocked();
      return { origin, stopAt, activity };
    };

    const res = withLock(execute);
    return res.ok ? res.value : execute();
  }

  function dispose() {
    // 目前没有常驻资源；保留接口，方便 index.js 统一 teardown。
  }

  return {
    read,
    claim,
    takeover,
    heartbeat,
    release,
    requestStop,
    stopRequested,
    noteActivity,
    dispose,
    paths() {
      return { speaker: speakerPath, stop: stopPath, activity: activityPath, lock: lockDir };
    },
  };
}

module.exports = { createSpeaker };
