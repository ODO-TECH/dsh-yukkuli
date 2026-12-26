'use strict';

/**
 * 每个插件实例的 TUI 播放协调器。
 *
 * 把跨进程状态（speaker.cjs）与本进程的 mpv 播放器接起来：
 *   - 播放前 claim / takeover；拿不到就不播（宁漏不叠）；
 *   - 播放中定时心跳；自己空闲就释放；失去所有权或收到 stop 就停本地；
 *   - 用户发消息（noteActivity）时写 stop，并记住自己是否是 origin；
 *   - origin 在对应轮次结束时拿到一次 takeover 资格（consumePending）。
 *
 * 只做同步小操作；不直接碰 TUI 服务（通过 onView 回调交给 tui-ui.cjs）。
 */

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function createPresence(opts = {}) {
  const speaker = opts.speaker;
  const player = opts.player;
  const pollMs = finiteNumber(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : 1000;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const onView = typeof opts.onView === 'function' ? opts.onView : () => {};
  const onSkipped = typeof opts.onSkipped === 'function' ? opts.onSkipped : () => {};
  const pendingTtlMs = finiteNumber(opts.pendingTtlMs) ? opts.pendingTtlMs : 120000;

  if (!speaker) throw new Error('createPresence 需要 speaker');

  let lastSeenStopAt = safeStopRequested();
  let pending = null;
  let timer = null;
  let ticking = false;
  let disposed = false;

  function safeStopRequested() {
    try {
      return typeof speaker.stopRequested === 'function' ? Number(speaker.stopRequested()) || 0 : 0;
    } catch {
      return 0;
    }
  }

  function isLocalPlaying() {
    try {
      return !!(player && typeof player.isPlaying === 'function' && player.isPlaying());
    } catch {
      return false;
    }
  }

  function stopLocal() {
    try {
      if (player && typeof player.stop === 'function') player.stop();
    } catch (err) {
      log('停止本地播放失败: ' + (err && err.message));
    }
  }

  function computeView(st, local) {
    const owner = st && st.owner ? st.owner : null;
    const ownerPlaying = !!(owner && st.fresh && owner.playing);
    const playing = !!(local || ownerPlaying);
    return {
      playing,
      local: !!local,
      mine: !!(local || (st && st.mine)),
      paused: !!(local && typeof player.isPaused === 'function' && player.isPaused()),
      key: pending ? pending.key : null,
      owner: owner
        ? { instance: owner.instance, pid: owner.pid, playing: ownerPlaying, fresh: !!st.fresh }
        : null,
      stopAt: st ? st.stopAt : 0,
      pending: pending ? { key: pending.key, sessionId: pending.sessionId, turn: pending.turn } : null,
    };
  }

  function tick() {
    if (disposed || ticking) return view();
    ticking = true;
    try {
      let st = speaker.read();
      let local = isLocalPlaying();

      // 1. 新的停止请求：先更新游标，再停本地；如果自己是 owner 顺便释放
      if (st.stopAt > lastSeenStopAt) {
        lastSeenStopAt = st.stopAt;
        if (local) {
          stopLocal();
          local = false;
        }
      }

      // 2. 所有权与心跳
      if (local) {
        if (st.mine) speaker.heartbeat();
        else {
          // 锁已经不属于自己（被抢占 / 状态被清 / 文件损坏）→ 绝不再出声
          stopLocal();
          local = false;
        }
      } else if (st.mine) {
        // 自己持有锁但本地没在播（播完 / 启动失败 / mute）→ 立刻让出
        speaker.release();
      }

      // 3. pending 过期 / 别的窗口有了更新活动
      if (pending) {
        if (now() - pending.at > pendingTtlMs) {
          pending = null;
        } else if (st.activity && st.activity.key !== pending.key) {
          pending = null;
        }
      }

      // 4. 用最新状态刷新视图
      st = speaker.read();
      local = isLocalPlaying();
      const v = computeView(st, local);
      try { onView(v); } catch (err) { log('onView 失败: ' + (err && err.message)); }
      return v;
    } catch (err) {
      log('协调 tick 失败: ' + (err && err.message));
      return null;
    } finally {
      ticking = false;
    }
  }

  function startMonitor() {
    if (disposed || timer) return;
    timer = setInterval(() => { tick(); }, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stopMonitor() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  /**
   * 抢扬声器。takeover=true 用于手动播放和活动 origin 的轮次；
   * 其余自动轮次用 claim。成功才允许调用 player.play。
   * 注意：这里不调用 tick()——调用方马上要 play，若此刻 tick 会看到本地未在播
   * 而把刚写下的锁释放掉。播放状态由 player 的 onState 或下一次定时 tick 接力。
   */
  function claimForPlayback(options = {}) {
    if (disposed) return false;
    const takeover = options.takeover === true;
    const countSkip = options.countSkip !== false;
    lastSeenStopAt = Math.max(lastSeenStopAt, safeStopRequested());
    const meta = {
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(finiteNumber(options.turn) ? { turn: options.turn } : {}),
    };
    let ok = false;
    try {
      ok = takeover ? speaker.takeover(meta) : speaker.claim(meta);
    } catch (err) {
      log((takeover ? 'takeover' : 'claim') + ' 失败: ' + (err && err.message));
      ok = false;
    }
    if (ok) {
      startMonitor();
    } else if (countSkip) {
      try { onSkipped(); } catch {}
    }
    return ok;
  }

  /**
   * 记一次真实用户活动：speaker 负责写 activity + stop；
   * 只有 origin（同一 user 事件的首个进程）获得一次 takeover 资格。
   */
  function noteActivity(meta = {}) {
    if (disposed) return { origin: false, stopAt: 0, activity: null };
    let r = null;
    try {
      r = speaker.noteActivity(meta);
    } catch (err) {
      log('noteActivity 失败: ' + (err && err.message));
    }
    if (!r) {
      try { speaker.requestStop(); } catch {}
      r = { origin: false, stopAt: safeStopRequested(), activity: null };
    }
    if (r.origin) {
      const key = r.activity && r.activity.key ? r.activity.key : null;
      pending = {
        key,
        sessionId: meta.sessionId === undefined || meta.sessionId === null ? null : String(meta.sessionId),
        turn: finiteNumber(meta.turn) ? meta.turn : null,
        at: now(),
      };
    }
    startMonitor();
    tick();
    return r;
  }

  /**
   * 在 onTurn 开头调用一次：这一轮是否有活动 origin 的 takeover 资格。
   * 匹配 session 且（pending.turn 为空或与 turn 相同）；消费后立即清除，避免下一轮复用。
   */
  function consumePending(sessionId, turn) {
    if (!pending) return false;
    const sid = sessionId === undefined || sessionId === null ? null : String(sessionId);
    if (pending.sessionId !== null && pending.sessionId !== sid) return false;
    if (pending.turn !== null && finiteNumber(turn) && pending.turn !== turn) return false;
    if (now() - pending.at > pendingTtlMs) {
      pending = null;
      return false;
    }
    pending = null;
    return true;
  }

  /** 轮次结束（含失败/取消）时清理未消费的 pending，避免陈旧资格留给下一轮。 */
  function turnEnded(sessionId, turn) {
    if (!pending) return;
    const sid = sessionId === undefined || sessionId === null ? null : String(sessionId);
    if (pending.sessionId !== null && pending.sessionId !== sid) return;
    if (pending.turn !== null && finiteNumber(turn) && pending.turn !== turn) return;
    pending = null;
  }

  /**
   * 显式停止（快捷键 / footer 点击 / /yukkuri stop）：
   * 停本地、释放自己的锁（若持有）、写全局 stop，并让各窗口在下一 tick 停下。
   * 不关自动朗读，不清 pending（停止当前声音 ≠ 取消正在生成的回复）。
   */
  function stopAll() {
    const localStopped = isLocalPlaying();
    if (localStopped) stopLocal();
    let st = null;
    try { st = speaker.read(); } catch {}
    if (st && st.mine) {
      try { speaker.release(); } catch {}
    }
    let stopAt = 0;
    try {
      stopAt = speaker.requestStop();
    } catch (err) {
      log('请求停止失败: ' + (err && err.message));
    }
    lastSeenStopAt = Math.max(lastSeenStopAt, stopAt, safeStopRequested());
    startMonitor();
    const v = tick();
    return { localStopped, stopAt, view: v };
  }

  function view() {
    try {
      return computeView(speaker.read(), isLocalPlaying());
    } catch {
      return computeView({ owner: null, fresh: false, mine: false, playing: false, stopAt: 0, activity: null }, isLocalPlaying());
    }
  }

  function dispose() {
    disposed = true;
    stopMonitor();
    if (isLocalPlaying()) stopLocal();
    try {
      const st = speaker.read();
      if (st && st.mine) speaker.release();
    } catch {}
    pending = null;
  }

  return {
    tick,
    startMonitor,
    stopMonitor,
    claimForPlayback,
    noteActivity,
    consumePending,
    turnEnded,
    stopAll,
    view,
    dispose,
  };
}

module.exports = { createPresence };
