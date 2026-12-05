/**
 * pip.js —— 悬浮窗（画中画）能力层
 *
 * 平台事实（如实实现，不做虚假承诺）：
 *  - iPhone Safari 没有 HTMLVideoElement.requestPictureInPicture，
 *    也没有 documentPictureInPicture，因此 iPhone 上无法实现真悬浮窗，
 *    由 app.js 走降级：屏幕常亮 + 切回前台 Toast + 标题栏显示剩余时间。
 *  - 静音/近静音循环音频也无法阻止 iOS 挂起页面，这里只作为「尽力而为」的
 *    保活尝试，失败一律静默忽略。
 *
 * 分级路径：
 *  1) Chromium Document PiP（可自定义内容，最接近 QQ 音乐的独立小窗）
 *  2) canvas.captureStream() + video.requestPictureInPicture()
 *  3) iPadOS：video.webkitSetPresentationMode('picture-in-picture')
 *
 * 所有 PiP 调用都包在 try/catch 内，失败只返回 false / 回调通知，绝不抛出到全局。
 */

const LOG = '[pip]';

const W = 320;
const H = 180;

const PALETTE = {
  running: { accent: '#0A84FF', accent2: '#3D9BFF', label: '专注中' },
  paused: { accent: '#FF9F0A', accent2: '#FFB340', label: '已暂停' },
  done: { accent: '#30D158', accent2: '#6EF08C', label: '已完成' },
  idle: { accent: '#8B95A4', accent2: '#5D6775', label: '待开始' },
};

function log(...args) {
  try {
    console.log(LOG, ...args);
  } catch {
    /* 忽略 */
  }
}

function warn(...args) {
  try {
    console.warn(LOG, ...args);
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 能力探测 ---------------- */

function canDocPip() {
  return typeof window !== 'undefined' && 'documentPictureInPicture' in window;
}

function canVideoPip() {
  return (
    typeof HTMLVideoElement !== 'undefined' &&
    typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function'
  );
}

function canWebkitPip() {
  return (
    typeof HTMLVideoElement !== 'undefined' &&
    typeof HTMLVideoElement.prototype.webkitSetPresentationMode === 'function'
  );
}

/** 是否具备任意一种画中画入口 */
export function supportsPip() {
  try {
    return canDocPip() || canVideoPip() || canWebkitPip();
  } catch {
    return false;
  }
}

/* ---------------- 内部状态 ---------------- */

let canvas = null;
let c2d = null;
let video = null;
let stream = null;
let docWin = null;
let active = false;
let mode = null; // 'document' | 'video' | 'webkit'
let loopHandle = null;
let keepAlive = null;
let changeHandler = null;

let view = {
  taskName: '',
  remainingSeconds: 0,
  totalSeconds: 0,
  state: 'running',
};

export function isPipActive() {
  return active;
}

export function getPipMode() {
  return mode;
}

/** 注册状态变化回调（进入/退出悬浮窗时触发） */
export function onPipChange(handler) {
  changeHandler = typeof handler === 'function' ? handler : null;
}

function emit() {
  try {
    changeHandler?.({ active, mode, supported: supportsPip() });
  } catch (err) {
    warn('change handler failed', err && err.name);
  }
}

/* ---------------- 绘制 ---------------- */

function ensureCanvas() {
  if (canvas && c2d) return canvas;
  canvas = document.createElement('canvas');
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  c2d = canvas.getContext('2d');
  if (c2d) c2d.scale(dpr, dpr);
  return canvas;
}

function fmtClock(totalSeconds) {
  const total = Math.max(0, Math.ceil(totalSeconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, h / 2, w / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radius);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function draw() {
  if (!c2d) return;
  try {
    const palette = PALETTE[view.state] || PALETTE.running;
    const progress =
      view.totalSeconds > 0
        ? Math.min(1, Math.max(0, 1 - view.remainingSeconds / view.totalSeconds))
        : 0;

    // 背景
    const bg = c2d.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, '#141C27');
    bg.addColorStop(1, '#0A0D12');
    c2d.fillStyle = bg;
    c2d.fillRect(0, 0, W, H);

    // 左上角光晕
    const glow = c2d.createRadialGradient(28, -10, 4, 28, 6, 150);
    glow.addColorStop(0, `${palette.accent}55`);
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    c2d.fillStyle = glow;
    c2d.fillRect(0, 0, W, H);

    // 状态点 + 任务名
    c2d.beginPath();
    c2d.arc(24, 27, 3.6, 0, Math.PI * 2);
    c2d.fillStyle = palette.accent;
    c2d.fill();

    const name = (view.taskName || '专注').trim() || '专注';
    c2d.font =
      '500 13px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, system-ui, sans-serif';
    c2d.fillStyle = '#9AA4B2';
    c2d.textBaseline = 'middle';
    let shown = name;
    while (shown.length > 1 && c2d.measureText(shown).width > W - 70) {
      shown = shown.slice(0, -1);
    }
    c2d.fillText(shown.length < name.length ? `${shown}…` : shown, 36, 27);

    // 大数字
    c2d.font =
      '600 46px "SF Mono", ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace';
    c2d.fillStyle = '#F5F7FA';
    c2d.textBaseline = 'alphabetic';
    const clockText = fmtClock(view.remainingSeconds);
    c2d.fillText(clockText, 22, 112);

    // 百分比
    c2d.font =
      '500 12px "PingFang SC", -apple-system, system-ui, sans-serif';
    c2d.fillStyle = '#6B7583';
    c2d.textAlign = 'right';
    c2d.textBaseline = 'middle';
    c2d.fillText(`${Math.round(progress * 100)}%`, W - 22, 104);
    c2d.textAlign = 'left';

    // 进度轨道
    const barX = 22;
    const barY = 146;
    const barW = W - 44;
    const barH = 5;
    c2d.fillStyle = 'rgba(255,255,255,0.1)';
    roundRect(c2d, barX, barY, barW, barH, barH / 2);
    c2d.fill();

    if (progress > 0.001) {
      const fillW = Math.max(barH, barW * progress);
      const fill = c2d.createLinearGradient(barX, 0, barX + barW, 0);
      fill.addColorStop(0, palette.accent2);
      fill.addColorStop(1, palette.accent);
      c2d.fillStyle = fill;
      roundRect(c2d, barX, barY, fillW, barH, barH / 2);
      c2d.fill();
    }
  } catch (err) {
    warn('draw failed', err && err.name);
  }
}

function startLoop() {
  if (loopHandle) return;
  loopHandle = window.setInterval(() => {
    try {
      draw();
    } catch (err) {
      warn('loop draw failed', err && err.name);
    }
  }, 1000);
}

function stopLoop() {
  if (loopHandle) {
    window.clearInterval(loopHandle);
    loopHandle = null;
  }
}

/* ---------------- 保活尝试（不承诺生效） ---------------- */

function startKeepAlive() {
  try {
    if (keepAlive) return;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const gain = ctx.createGain();
    gain.gain.value = 0.0001;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = 20;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    keepAlive = { ctx, osc, gain };
    log('keep-alive audio started (best effort only)');
  } catch (err) {
    warn('keep-alive failed', err && err.name);
  }
}

function stopKeepAlive() {
  if (!keepAlive) return;
  try {
    keepAlive.osc.stop();
  } catch {
    /* 忽略 */
  }
  try {
    keepAlive.ctx.close().catch(() => {});
  } catch {
    /* 忽略 */
  }
  keepAlive = null;
}

function syncMediaSession() {
  try {
    if (!('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') return;
    const palette = PALETTE[view.state] || PALETTE.running;
    navigator.mediaSession.metadata = new window.MediaMetadata({
      title: `${view.taskName || '专注'} · ${fmtClock(view.remainingSeconds)}`,
      artist: palette.label,
      album: 'FocusMobile',
    });
  } catch (err) {
    warn('mediaSession failed', err && err.name);
  }
}

/* ---------------- 进入 / 退出 ---------------- */

function handleDocClosed() {
  if (!docWin) return;
  docWin = null;
  log('document pip window closed');
  cleanup();
}

function handleVideoClosed() {
  log('video pip closed');
  cleanup();
}

function cleanup() {
  stopLoop();
  stopKeepAlive();
  const wasDocument = mode === 'document';
  active = false;
  mode = null;
  // Document PiP 的 canvas 随窗口一起销毁，不能复用
  if (wasDocument) {
    canvas = null;
    c2d = null;
  }
  try {
    canvas?.remove();
  } catch {
    /* 忽略 */
  }
  emit();
}

async function enterDocumentPip() {
  const api = window.documentPictureInPicture;
  if (!api || typeof api.requestWindow !== 'function') return false;

  // requestWindow 必须发生在用户手势的同一个任务里
  const win = await api.requestWindow({ width: W, height: H, disallowReturnToOpener: false });
  if (!win) return false;

  docWin = win;
  const cv = ensureCanvas();
  try {
    const doc = win.document;
    doc.body.textContent = '';
    doc.body.style.cssText =
      'margin:0;padding:0;background:#0B0E13;display:flex;align-items:center;justify-content:center;overflow:hidden;height:100vh;width:100vw;';
    cv.style.cssText = 'display:block;width:100%;height:100%;';
    doc.body.appendChild(cv);
  } catch (err) {
    warn('document pip styling failed', err && err.name);
  }

  win.addEventListener('pagehide', handleDocClosed);

  mode = 'document';
  active = true;
  draw();
  startLoop();
  startKeepAlive();
  syncMediaSession();
  emit();
  log('document pip active');
  return true;
}

async function enterVideoPip() {
  const cv = ensureCanvas();
  if (typeof cv.captureStream !== 'function') {
    warn('captureStream unavailable');
    return false;
  }

  stream = cv.captureStream(1);
  video = document.createElement('video');
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('aria-hidden', 'true');
  video.autoplay = true;
  video.srcObject = stream;
  video.style.cssText =
    'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1;';

  document.body.appendChild(video);

  try {
    await video.play();
  } catch (err) {
    warn('video.play failed', err && err.name);
  }

  // 等一帧，确保 video 有可用轨道后再申请 PiP
  await new Promise((resolve) => setTimeout(resolve, 150));

  video.addEventListener('leavepictureinpicture', handleVideoClosed);
  video.addEventListener('webkitpresentationmodechanged', () => {
    try {
      if (video.webkitPresentationMode === 'inline') handleVideoClosed();
    } catch {
      /* 忽略 */
    }
  });

  if (canVideoPip()) {
    await video.requestPictureInPicture();
    mode = 'video';
  } else if (canWebkitPip()) {
    video.webkitSetPresentationMode('picture-in-picture');
    mode = 'webkit';
  } else {
    throw new Error('no pip entry available');
  }

  active = true;
  draw();
  startLoop();
  startKeepAlive();
  syncMediaSession();
  emit();
  log('video pip active', mode);
  return true;
}

/**
 * 进入悬浮窗。返回是否成功；失败不抛异常，由调用方决定降级文案。
 * @param {{taskName?:string, remainingSeconds?:number, totalSeconds?:number, state?:string}} next
 */
export async function enterPip(next) {
  if (next) applyView(next);

  if (active) {
    draw();
    return true;
  }
  if (!supportsPip()) {
    warn('pip unsupported on this platform');
    return false;
  }

  try {
    ensureCanvas();
    draw();
  } catch (err) {
    warn('prepare canvas failed', err && err.name);
  }

  if (canDocPip()) {
    try {
      if (await enterDocumentPip()) return true;
    } catch (err) {
      warn('document pip failed', err && err.name, err && err.message);
    }
  }

  try {
    if (await enterVideoPip()) return true;
  } catch (err) {
    warn('video pip failed', err && err.name, err && err.message);
  }

  await exitPip();
  return false;
}

export async function exitPip() {
  try {
    if (docWin) {
      const win = docWin;
      docWin = null;
      try {
        win.removeEventListener('pagehide', handleDocClosed);
        win.close();
      } catch (err) {
        warn('close document pip failed', err && err.name);
      }
    }
  } catch (err) {
    warn('exit document pip failed', err && err.name);
  }

  try {
    if (video) {
      const node = video;
      video = null;
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
      } catch (err) {
        warn('exitPictureInPicture failed', err && err.name);
      }
      try {
        if (node.webkitPresentationMode === 'picture-in-picture') {
          node.webkitSetPresentationMode('inline');
        }
      } catch {
        /* 忽略 */
      }
      try {
        node.pause();
        node.srcObject = null;
        node.remove();
      } catch {
        /* 忽略 */
      }
    }
  } catch (err) {
    warn('exit video pip failed', err && err.name);
  }

  try {
    stream?.getTracks().forEach((track) => track.stop());
  } catch {
    /* 忽略 */
  }
  stream = null;

  cleanup();
}

/* ---------------- 数据更新 ---------------- */

function applyView(next) {
  view = {
    taskName: next.taskName ?? view.taskName,
    remainingSeconds: next.remainingSeconds ?? view.remainingSeconds,
    totalSeconds: next.totalSeconds ?? view.totalSeconds,
    state: next.state ?? view.state,
  };
}

/** 更新画中画内容（每秒调用一次即可，1fps 足够） */
export function updatePip(next) {
  try {
    applyView(next || {});
    if (!active) return;
    draw();
    syncMediaSession();
  } catch (err) {
    warn('update failed', err && err.name);
  }
}
