/**
 * sound.js —— Web Audio 合成提示音
 *
 * iOS 要求音频必须在用户手势中创建/恢复，因此在「开始」按钮里调用 unlockAudio()。
 * 计时结束时连响三声（间隔 900ms），无需任何外部音频文件。
 */

let audioCtx = null;
let liveNodes = [];

function getContext() {
  try {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch (err) {
    console.warn('[sound] AudioContext 不可用', err && err.name);
    return null;
  }
}

/** 在用户手势中调用，解锁后续播放 */
export function unlockAudio() {
  const ctx = getContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
}

function scheduleTone(ctx, freq, startAt, duration, peak) {
  try {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, startAt);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(peak, startAt + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(startAt);
    osc.stop(startAt + duration + 0.03);
    liveNodes.push(osc);
    osc.onended = () => {
      liveNodes = liveNodes.filter((node) => node !== osc);
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        /* 忽略 */
      }
    };
  } catch (err) {
    console.warn('[sound] 调度失败', err && err.name);
  }
}

/**
 * 结束提示音：三声，每声两个音（上行）形成清脆的双音铃。
 * @param {number} times 重复次数
 * @param {number} gapMs 每声间隔
 */
export function playChime(times = 3, gapMs = 900) {
  const ctx = getContext();
  if (!ctx) return false;
  const start = ctx.currentTime + 0.03;

  for (let i = 0; i < times; i += 1) {
    const t0 = start + (i * gapMs) / 1000;
    scheduleTone(ctx, 880, t0, 0.16, 0.16);
    scheduleTone(ctx, 1244.5, t0 + 0.15, 0.24, 0.12);
  }
  return true;
}

/** 立即停止所有正在播放的音 */
export function stopChime() {
  for (const node of liveNodes) {
    try {
      node.stop();
    } catch {
      /* 忽略 */
    }
  }
  liveNodes = [];
}
