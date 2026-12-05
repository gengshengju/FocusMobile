/**
 * app.js —— 状态机与渲染
 *
 * 状态：idle（空闲） / running（计时） / paused（暂停）
 * 计时以绝对目标时间 targetEnd 为准：回到前台重算，超时立即按 targetEnd 结算。
 */

import * as store from './data.js';
import * as pip from './pip.js';
import * as sound from './sound.js';

const $ = (id) => document.getElementById(id);

const el = {
  card: $('card'),
  statusDot: $('statusDot'),
  taskLabel: $('taskLabel'),
  statusText: $('statusText'),
  clock: $('clockText'),
  clockSub: $('clockSub'),
  ringBar: $('ringBar'),
  setupPane: $('setupPane'),
  runPane: $('runPane'),
  taskInput: $('taskInput'),
  recentTasks: $('recentTasks'),
  chips: $('chips'),
  customChip: $('customChip'),
  customRow: $('customRow'),
  customMinutes: $('customMinutes'),
  startBtn: $('startBtn'),
  toggleBtn: $('toggleBtn'),
  pipBtn: $('pipBtn'),
  pipBtnText: $('pipBtnText'),
  restartBtn: $('restartBtn'),
  importBtn: $('importBtn'),
  importInput: $('importInput'),
  exportBtn: $('exportBtn'),
  countText: $('countText'),
  toasts: $('toasts'),
};

const DEFAULT_MINUTES = 25;
const TICK_MS = 250;
const APP_TITLE = '专注计时';

const state = {
  phase: 'idle', // idle | running | paused
  timer: null, // { sessionId, taskName, totalMs, targetEnd, remainingMs }
  minutes: DEFAULT_MINUTES,
  tickHandle: null,
  lastClock: '',
  wakeLock: null,
  degraded: false,
  hiddenAt: 0,
};

/* ---------------- 小工具 ---------------- */

function fmtClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function setRing(progress) {
  const p = Math.min(1, Math.max(0, progress));
  el.ringBar.style.setProperty('--p', p.toFixed(4));
}

function setPane(name) {
  const setup = name === 'setup';
  el.setupPane.classList.toggle('is-active', setup);
  el.runPane.classList.toggle('is-active', !setup);
}

function toast(message, level = 'info', timeout = 4200) {
  // 同文案的旧提示直接撤掉，避免连点按钮时堆出两条一模一样的 Toast
  for (const old of el.toasts.querySelectorAll('.toast')) {
    const oldMsg = old.querySelector('.toast-msg');
    if (oldMsg && oldMsg.textContent === message) old.remove();
  }
  // 同时最多保留 2 条，超出的从最早的开始清
  while (el.toasts.children.length >= 2) {
    el.toasts.firstElementChild.remove();
  }

  const node = document.createElement('div');
  node.className = `toast toast-${level}`;

  const dot = document.createElement('span');
  dot.className = 'toast-dot';

  const msg = document.createElement('span');
  msg.className = 'toast-msg';
  msg.textContent = message;

  const close = document.createElement('button');
  close.className = 'toast-x';
  close.type = 'button';
  close.setAttribute('aria-label', '关闭提示');
  close.textContent = '×';

  node.append(dot, msg, close);
  el.toasts.appendChild(node);
  requestAnimationFrame(() => node.classList.add('is-in'));

  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    node.classList.remove('is-in');
    window.setTimeout(() => node.remove(), 240);
  };
  close.addEventListener('click', remove);
  window.setTimeout(remove, Math.max(1500, timeout));
}

function refreshCount() {
  el.countText.textContent = `共 ${store.totalSessions()} 条记录`;
}

function refreshRecent() {
  const names = store.recentTaskNames(3);
  el.recentTasks.textContent = '';
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    el.recentTasks.appendChild(option);
  }
}

/* ---------------- 渲染 ---------------- */

function render() {
  if (state.phase === 'idle') renderIdle();
  else if (state.phase === 'running') renderRunning();
  else renderPaused();
}

function renderIdle() {
  el.card.dataset.state = 'idle';
  el.statusText.textContent = '空闲';
  el.taskLabel.textContent = (el.taskInput.value || '').trim() || APP_TITLE;
  el.clock.textContent = fmtClock(state.minutes * 60000);
  el.clockSub.textContent = '准备开始';
  setRing(0);
  setPane('setup');
  if (state.degraded) {
    state.degraded = false;
    document.title = APP_TITLE;
  }
}

function renderRunning() {
  const t = state.timer;
  if (!t) return;
  el.card.dataset.state = 'running';
  el.statusText.textContent = '专注中';
  el.taskLabel.textContent = t.taskName;
  el.toggleBtn.textContent = '暂停';
  setPane('run');
  paintClock(Math.max(0, t.targetEnd - Date.now()));
}

function renderPaused() {
  const t = state.timer;
  if (!t) return;
  el.card.dataset.state = 'paused';
  el.statusText.textContent = '已暂停';
  el.taskLabel.textContent = t.taskName;
  el.toggleBtn.textContent = '继续';
  setPane('run');
  paintClock(Math.max(0, t.remainingMs || 0));
}

function paintClock(remainingMs) {
  const t = state.timer;
  if (!t) return;

  const text = fmtClock(remainingMs);
  if (text !== state.lastClock) {
    state.lastClock = text;
    el.clock.textContent = text;
    el.clock.classList.remove('is-tick');
    void el.clock.offsetWidth;
    el.clock.classList.add('is-tick');
  }
  el.clockSub.textContent = `已专注 ${fmtClock(t.totalMs - remainingMs)}`;
  setRing(t.totalMs > 0 ? 1 - remainingMs / t.totalMs : 0);
}

/* ---------------- 计时状态机 ---------------- */

/**
 * 只对「计时中」做快照：iOS 可能随时回收标签页，回到前台要能按目标时间续上。
 * 暂停态的结束时间已经落库，重开页面回到空闲（与桌面版关窗后再启动一致），
 * 避免停留在无法退出的暂停态。
 */
function saveSnapshot() {
  const t = state.timer;
  if (!t || state.phase !== 'running') {
    store.clearSnapshot();
    return;
  }
  store.saveSnapshot({
    phase: 'running',
    sessionId: t.sessionId,
    taskName: t.taskName,
    totalMs: t.totalMs,
    targetEnd: t.targetEnd,
  });
}

function completeRecord(sessionId, atMs) {
  if (!sessionId) return;
  try {
    store.completeSession(sessionId, new Date(atMs));
  } catch (err) {
    console.warn('[app] 补写结束时间失败', err && err.name);
  }
}

function beginSession(minutes, taskName) {
  const totalMs = Math.round(minutes * 60000);
  const now = Date.now();
  const name = String(taskName || '').trim() || '专注';

  let row = null;
  try {
    row = store.insertSession(name, new Date(now));
  } catch (err) {
    console.warn('[app] 写入记录失败', err && err.name);
  }

  state.timer = {
    sessionId: row ? row.Id : null,
    taskName: name,
    totalMs,
    targetEnd: now + totalMs,
    remainingMs: totalMs,
  };
  state.phase = 'running';
  state.lastClock = '';

  saveSnapshot();
  refreshCount();
  refreshRecent();
  startTicking();
  requestWakeLock();
  render();
  syncPip();
}

function pauseSession() {
  const t = state.timer;
  if (!t) return;

  const now = Date.now();
  const remaining = Math.max(0, t.targetEnd - now);
  completeRecord(t.sessionId, now);

  t.remainingMs = remaining;
  t.targetEnd = 0;
  state.phase = 'paused';
  state.lastClock = '';

  stopTicking();
  saveSnapshot();
  render();
  refreshCount();
  syncPip();
}

function resumeSession() {
  const t = state.timer;
  if (!t) return;

  const remaining = Math.max(0, t.remainingMs || 0);
  if (remaining <= 0) {
    finishSession(Date.now());
    return;
  }

  const now = Date.now();
  let row = null;
  try {
    row = store.insertSession(t.taskName, new Date(now));
  } catch (err) {
    console.warn('[app] 写入记录失败', err && err.name);
  }

  t.sessionId = row ? row.Id : null;
  t.targetEnd = now + remaining;
  state.phase = 'running';
  state.lastClock = '';

  saveSnapshot();
  refreshCount();
  startTicking();
  requestWakeLock();
  render();
  syncPip();
}

/**
 * 与桌面版一致：结束当前记录并返回设置页，不响铃、不自动开始新计时。
 * 暂停时记录已写过结束时间，completeSession 不会重复覆盖。
 */
function restartSession() {
  const t = state.timer;
  if (!t) return;

  if (state.phase === 'running') completeRecord(t.sessionId, Date.now());

  stopTicking();
  state.timer = null;
  state.phase = 'idle';
  state.lastClock = '';
  state.degraded = false;

  // 把原任务名带回输入框，方便直接改名或改时长后重新开始
  el.taskInput.value = t.taskName;
  document.title = APP_TITLE;
  releaseWakeLock();

  if (pip.isPipActive()) {
    pip.exitPip().catch(() => {});
  }

  store.clearSnapshot();
  refreshCount();
  refreshRecent();
  render();
  toast('本次专注已结束，可以设置新任务', 'success', 4200);
}

function finishSession(endMs) {
  const t = state.timer;
  if (!t) return;

  completeRecord(t.sessionId, endMs);

  state.timer = null;
  state.phase = 'idle';
  state.lastClock = '';

  stopTicking();
  store.clearSnapshot();
  refreshCount();
  render();

  sound.playChime(3, 900);
  toast('专注完成，已记录结束时间', 'success', 5000);

  if (pip.isPipActive()) {
    pip.updatePip({
      taskName: t.taskName,
      remainingSeconds: 0,
      totalSeconds: t.totalMs / 1000,
      state: 'done',
    });
    window.setTimeout(() => {
      pip.exitPip().catch(() => {});
    }, 8000);
  }

  releaseWakeLock();
  document.title = APP_TITLE;
}

/* ---------------- 心跳 ---------------- */

function startTicking() {
  if (state.tickHandle) return;
  state.tickHandle = window.setInterval(tick, TICK_MS);
  tick();
}

function stopTicking() {
  if (!state.tickHandle) return;
  window.clearInterval(state.tickHandle);
  state.tickHandle = null;
}

function tick() {
  if (state.phase !== 'running') return;
  const t = state.timer;
  if (!t) return;

  const remaining = t.targetEnd - Date.now();
  if (remaining <= 0) {
    finishSession(t.targetEnd);
    return;
  }

  paintClock(remaining);
  if (pip.isPipActive()) syncPip();
  if (state.degraded) updateTitle(remaining);
}

/* ---------------- 屏幕常亮 ---------------- */

async function requestWakeLock() {
  try {
    if (!('wakeLock' in navigator) || !navigator.wakeLock) return;
    if (state.wakeLock && !state.wakeLock.released) return;
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => {
      state.wakeLock = null;
    });
  } catch {
    state.wakeLock = null;
  }
}

function releaseWakeLock() {
  try {
    state.wakeLock?.release?.();
  } catch {
    /* 忽略 */
  }
  state.wakeLock = null;
}

/* ---------------- 悬浮窗 ---------------- */

function pipView() {
  const t = state.timer;
  if (!t) {
    return { taskName: '', remainingSeconds: 0, totalSeconds: 0, state: 'idle' };
  }
  if (state.phase === 'paused') {
    return {
      taskName: t.taskName,
      remainingSeconds: Math.ceil((t.remainingMs || 0) / 1000),
      totalSeconds: Math.round(t.totalMs / 1000),
      state: 'paused',
    };
  }
  return {
    taskName: t.taskName,
    remainingSeconds: Math.max(0, Math.ceil((t.targetEnd - Date.now()) / 1000)),
    totalSeconds: Math.round(t.totalMs / 1000),
    state: 'running',
  };
}

function syncPip() {
  try {
    if (pip.isPipActive()) pip.updatePip(pipView());
  } catch (err) {
    console.warn('[app] 同步悬浮窗失败', err && err.name);
  }
}

function renderPipBtn() {
  const pipOn = pip.isPipActive();
  // 不支持画中画时用「常亮中」标记降级状态，避免用户以为按钮没生效而反复点击
  const fallbackOn = !pipOn && state.degraded && state.phase !== 'idle';
  el.pipBtn.classList.toggle('is-on', pipOn || fallbackOn);
  el.pipBtn.setAttribute('aria-pressed', String(pipOn || fallbackOn));
  el.pipBtnText.textContent = pipOn ? '关闭悬浮窗' : fallbackOn ? '常亮中' : '悬浮窗';
}

function updateTitle(remainingMs) {
  if (typeof remainingMs === 'number' && Number.isFinite(remainingMs)) {
    document.title = `${fmtClock(remainingMs)} · 专注`;
  } else {
    document.title = APP_TITLE;
  }
}

async function togglePip() {
  if (pip.isPipActive()) {
    await pip.exitPip();
    state.degraded = false;
    document.title = APP_TITLE;
    renderPipBtn();
    toast('悬浮窗已关闭');
    return;
  }

  // 设备本身没有画中画能力，已经处于常亮兜底状态，重复点击不再走一遍失败流程
  if (state.degraded && !pip.supportsPip()) {
    const hasHint = Array.from(el.toasts.querySelectorAll('.toast-msg')).some((node) =>
      node.textContent.includes('不支持悬浮窗')
    );
    if (!hasHint) toast('已保持屏幕常亮，本次专注不会熄屏', 'info', 3000);
    return;
  }

  const ok = await pip.enterPip(pipView());
  renderPipBtn();

  if (ok) {
    state.degraded = false;
    renderPipBtn();
    toast(
      pip.getPipMode() === 'document'
        ? '悬浮窗已开启，可拖到屏幕角落'
        : '悬浮窗已开启，切到后台也会显示',
      'success',
      4200
    );
    return;
  }

  // 降级：iPhone Safari 等不支持画中画的设备
  state.degraded = true;
  await requestWakeLock();
  renderPipBtn();
  if (state.phase === 'running') updateTitle(Math.max(0, state.timer.targetEnd - Date.now()));
  toast('当前设备不支持悬浮窗，已保持屏幕常亮；切回前台会提示剩余时间', 'warn', 6000);
}

/* ---------------- iOS 快捷指令联动 ---------------- */

// 必须和 iPhone「快捷指令」App 里那条的名称完全一致
const SHORTCUT_NAME = '启动计时';

/** 是否 iOS / iPadOS（iPadOS 13+ 的 UA 伪装成 Mac，要靠触屏数区分） */
function isIosDevice() {
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
}

/**
 * 拼出唤起快捷指令的 URL。
 * input 只传时长的纯数字（不带任务名），快捷指令里直接当「分钟数」用。
 */
function buildShortcutUrl(minutes) {
  return `shortcuts://run-shortcut?name=${encodeURIComponent(SHORTCUT_NAME)}&input=${minutes}`;
}

/**
 * 把时长交给系统「快捷指令」，由系统计时器负责后台准时响铃。
 * 必须在 beginSession() 之后调用——那时记录与快照已经同步写进 localStorage。
 * 任何失败都只降级，不影响网页内的计时。
 */
function launchSystemShortcut(minutes) {
  if (!isIosDevice()) return false;

  try {
    const url = buildShortcutUrl(minutes);
    console.log('[app] 唤起快捷指令', SHORTCUT_NAME);
    window.location.href = url;
  } catch (err) {
    console.warn('[app] 唤起快捷指令失败', err && err.name);
    return false;
  }

  // 兜底：1.8 秒后页面还可见，说明没跳出去（多半是没装这条快捷指令）
  window.setTimeout(() => {
    if (document.visibilityState === 'visible') {
      toast(`没找到「${SHORTCUT_NAME}」快捷指令，继续在网页内计时`, 'warn', 5200);
    }
  }, 1800);

  return true;
}

/* ---------------- 导入 / 导出 ---------------- */

function exportSessions() {
  try {
    const text = store.exportText();
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = store.exportFileName();
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    const count = JSON.parse(text).length;
    toast(count > 0 ? `已导出 ${count} 条记录` : '还没有记录可以导出', count > 0 ? 'success' : 'warn');
  } catch (err) {
    console.warn('[app] 导出失败', err && err.name);
    toast('导出失败，请重试', 'error');
  }
}

async function importFile(file) {
  try {
    const text = await file.text();
    const result = store.mergeImport(text);
    refreshCount();
    refreshRecent();
    const parts = [`新增 ${result.added} 条`, `跳过重复 ${result.skipped} 条`];
    if (result.invalid > 0) parts.push(`无效 ${result.invalid} 条`);
    toast(`导入完成：${parts.join('，')}`, result.invalid > 0 ? 'warn' : 'success', 5200);
  } catch (err) {
    toast(err && err.message ? err.message : '导入失败', 'error', 5200);
  } finally {
    el.importInput.value = '';
  }
}

/* ---------------- 交互绑定 ---------------- */

function markChip(minutes) {
  let matched = false;
  for (const chip of el.chips.querySelectorAll('.chip[data-min]')) {
    const on = Number(chip.dataset.min) === minutes;
    chip.classList.toggle('is-on', on);
    if (on) matched = true;
  }
  el.customChip.classList.toggle('is-on', !matched);
  if (!matched) {
    el.customMinutes.value = String(minutes);
    el.customRow.classList.add('is-open');
  }
}

function selectMinutes(minutes, fromCustom = false) {
  const value = Math.round(minutes);
  if (!Number.isFinite(value) || value < 1 || value > 600) return;
  state.minutes = value;
  if (!fromCustom) {
    markChip(value);
    el.customRow.classList.remove('is-open');
  }
  if (state.phase === 'idle') {
    el.clock.textContent = fmtClock(value * 60000);
  }
}

function wireEvents() {
  // 时长胶囊
  el.chips.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    if (chip === el.customChip) {
      const open = !el.customRow.classList.contains('is-open');
      el.customRow.classList.toggle('is-open', open);
      if (open) {
        el.customChip.classList.add('is-on');
        el.customMinutes.focus();
      } else {
        markChip(state.minutes);
      }
      return;
    }
    selectMinutes(Number(chip.dataset.min));
  });

  el.customMinutes.addEventListener('input', () => {
    const value = Number(el.customMinutes.value);
    if (Number.isFinite(value) && value >= 1 && value <= 600) {
      state.minutes = Math.round(value);
      for (const chip of el.chips.querySelectorAll('.chip[data-min]')) {
        chip.classList.remove('is-on');
      }
      if (state.phase === 'idle') el.clock.textContent = fmtClock(state.minutes * 60000);
    }
  });

  el.taskInput.addEventListener('input', () => {
    if (state.phase === 'idle') {
      el.taskLabel.textContent = (el.taskInput.value || '').trim() || APP_TITLE;
    }
  });

  el.taskInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      el.startBtn.click();
    }
  });

  el.startBtn.addEventListener('click', () => {
    if (state.minutes < 1 || state.minutes > 600) {
      toast('时长需要在 1 到 600 分钟之间', 'warn');
      return;
    }
    sound.unlockAudio();
    store.saveMinutes(state.minutes);

    const taskName = (el.taskInput.value || '').trim() || '专注';

    // 1) 先把记录、快照同步写进 localStorage，跳转不会丢数据
    beginSession(state.minutes, taskName);

    // 2) iOS 上再交给系统快捷指令计时（桌面端会自动跳过，继续网页内计时）
    launchSystemShortcut(state.minutes);
  });

  el.toggleBtn.addEventListener('click', () => {
    if (state.phase === 'running') pauseSession();
    else if (state.phase === 'paused') resumeSession();
  });

  el.restartBtn.addEventListener('click', () => {
    sound.unlockAudio();
    restartSession();
  });

  el.pipBtn.addEventListener('click', () => {
    togglePip().catch((err) => {
      console.warn('[app] 悬浮窗操作失败', err && err.name);
      toast('悬浮窗操作失败，计时不受影响', 'warn');
    });
  });

  el.importBtn.addEventListener('click', () => el.importInput.click());
  el.importInput.addEventListener('change', () => {
    const file = el.importInput.files && el.importInput.files[0];
    if (file) importFile(file);
  });

  el.exportBtn.addEventListener('click', exportSessions);

  // 首次触摸解锁音频（iOS）
  document.addEventListener('pointerdown', () => sound.unlockAudio(), { once: true, passive: true });

  // 前后台
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      state.hiddenAt = Date.now();
      saveSnapshot();
      if (state.phase === 'running') syncPip();
      return;
    }

    const away = state.hiddenAt ? Date.now() - state.hiddenAt : 0;
    state.hiddenAt = 0;

    if (state.phase !== 'running' || !state.timer) return;

    requestWakeLock();
    tick();

    if (state.phase === 'running' && !pip.isPipActive() && away > 8000) {
      toast(`欢迎回来，还剩 ${fmtClock(state.timer.targetEnd - Date.now())}`, 'info', 4000);
    }
  });

  window.addEventListener('pagehide', () => {
    saveSnapshot();
  });

  pip.onPipChange(({ active }) => {
    renderPipBtn();
    if (!active && !state.degraded) document.title = APP_TITLE;
  });
}

/* ---------------- 启动 ---------------- */

function restore() {
  const snapshot = store.loadSnapshot();
  if (!snapshot) return;

  const totalMs = Number(snapshot.totalMs) || 0;
  if (totalMs <= 0) {
    store.clearSnapshot();
    return;
  }

  if (snapshot.phase === 'running' && Number(snapshot.targetEnd) > 0) {
    state.timer = {
      sessionId: snapshot.sessionId ?? null,
      taskName: snapshot.taskName || '专注',
      totalMs,
      targetEnd: Number(snapshot.targetEnd),
      remainingMs: totalMs,
    };

    if (Number(snapshot.targetEnd) <= Date.now()) {
      // 离开期间已经结束：按目标时间补记
      const t = state.timer;
      completeRecord(t.sessionId, t.targetEnd);
      state.timer = null;
      state.phase = 'idle';
      store.clearSnapshot();
      refreshCount();
      toast('上次专注在离开期间已结束，已按结束时间补记', 'warn', 6000);
      return;
    }

    state.phase = 'running';
    startTicking();
    requestWakeLock();
    return;
  }

  // 暂停态不快照：结束时间已落库，重开即回到空闲
  store.clearSnapshot();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('[app] Service Worker 注册失败', err && err.name);
    });
  });
}

function boot() {
  state.minutes = store.loadMinutes();
  markChip(state.minutes);

  refreshCount();
  refreshRecent();
  restore();
  render();
  renderPipBtn();

  wireEvents();
  registerServiceWorker();
}

boot();
