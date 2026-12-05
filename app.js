/**
 * app.js —— 状态机与渲染
 *
 * 状态：idle（空闲） / running（计时） / paused（暂停）
 * 计时以绝对目标时间 targetEnd 为准：回到前台重算，超时立即按 targetEnd 结算。
 */

import * as store from './data.js';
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
  restartBtn: $('restartBtn'),
  importBtn: $('importBtn'),
  importInput: $('importInput'),
  exportBtn: $('exportBtn'),
  clearBtn: $('clearBtn'),
  clearModal: $('clearModal'),
  clearMask: $('clearMask'),
  clearCancel: $('clearCancel'),
  clearConfirm: $('clearConfirm'),
  updateBtn: $('updateBtn'),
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
  render();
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
  render();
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

  // 把原任务名带回输入框，方便直接改名或改时长后重新开始
  el.taskInput.value = t.taskName;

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

/* ---------------- 清空本机数据 ---------------- */

/** 打开二次确认弹窗 */
function openClearConfirm() {
  el.clearModal.classList.remove('is-open');
  el.clearModal.hidden = false;
  // 强制一次回流，保证从 0 透明度过渡到 1
  void el.clearModal.offsetWidth;
  el.clearModal.classList.add('is-open');
  el.clearModal.querySelector('.modal-card')?.focus();
}

function closeClearConfirm() {
  if (el.clearModal.hidden) return;
  el.clearModal.classList.remove('is-open');
  window.setTimeout(() => {
    el.clearModal.hidden = true;
  }, 240);
}

/**
 * 确认后清空全部本地存储并强制刷新。
 * 先把状态复位再清：pagehide 时的 saveSnapshot() 不会把计时快照又写回去。
 */
function clearAllData() {
  state.timer = null;
  state.phase = 'idle';
  stopTicking();

  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch (err) {
    console.warn('[app] 清空本地存储失败', err && err.name);
  }

  window.location.reload();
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

  el.importBtn.addEventListener('click', () => el.importInput.click());
  el.importInput.addEventListener('change', () => {
    const file = el.importInput.files && el.importInput.files[0];
    if (file) importFile(file);
  });

  el.exportBtn.addEventListener('click', exportSessions);

  // 清空数据：二次确认后清空存储并刷新
  el.clearBtn.addEventListener('click', openClearConfirm);
  el.clearCancel.addEventListener('click', closeClearConfirm);
  el.clearMask.addEventListener('click', closeClearConfirm);
  el.clearConfirm.addEventListener('click', clearAllData);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeClearConfirm();
  });

  // 检查更新：注销 SW + 清空缓存后强制刷新
  el.updateBtn.addEventListener('click', () => {
    forceUpdate().catch((err) => {
      console.warn('[app] 检查更新失败', err && err.name);
      window.location.reload();
    });
  });

  // 首次触摸解锁音频（iOS）
  document.addEventListener('pointerdown', () => sound.unlockAudio(), { once: true, passive: true });

  // 前后台
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      state.hiddenAt = Date.now();
      saveSnapshot();
      return;
    }

    const away = state.hiddenAt ? Date.now() - state.hiddenAt : 0;
    state.hiddenAt = 0;

    if (state.phase !== 'running' || !state.timer) return;

    tick();

    if (state.phase === 'running' && away > 8000) {
      toast(`欢迎回来，还剩 ${fmtClock(state.timer.targetEnd - Date.now())}`, 'info', 4000);
    }
  });

  window.addEventListener('pagehide', () => {
    saveSnapshot();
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
    return;
  }

  // 暂停态不快照：结束时间已落库，重开即回到空闲
  store.clearSnapshot();
}

/* ---------------- Service Worker 更新 ---------------- */

// 防止 controllerchange 连续触发多次刷新
let swRefreshing = false;

/**
 * 新 SW 通过 clients.claim() 接管页面时自动刷新一次，保证拿到新资源。
 * 首次安装也会触发 controllerchange，那时页面本来就是最新的，不刷新。
 */
function watchServiceWorkerChange() {
  if (!('serviceWorker' in navigator)) return;

  // 页面刚被旧 SW 控制时已为 true；首次安装后 claim 的第一次接管不算更新
  let sawController = Boolean(navigator.serviceWorker.controller);

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (swRefreshing) return;
    if (!sawController) {
      sawController = true;
      return;
    }
    swRefreshing = true;
    toast('已更新到最新版本，正在刷新…', 'info', 1800);
    window.setTimeout(() => window.location.reload(), 500);
  });
}

/**
 * 备用方案（「检查更新」文字链接）：
 * 注销全部 SW → 清空所有 Cache Storage → 强制刷新。
 * iOS Safari 上比手动去设置里清网站数据省事。
 */
async function forceUpdate() {
  toast('正在清理缓存并重新加载…', 'info', 2600);

  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        regs.map((reg) => reg.unregister().catch(() => false))
      );
    }
  } catch (err) {
    console.warn('[app] 注销 Service Worker 失败', err && err.name);
  }

  try {
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
    }
  } catch (err) {
    console.warn('[app] 清空缓存失败', err && err.name);
  }

  window.location.reload();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  watchServiceWorkerChange();

  window.addEventListener('load', () => {
    navigator.serviceWorker
      // sw.js 自身也不走 HTTP 缓存，iOS 上更容易发现新版本
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        const check = () => reg.update().catch(() => {});
        check();
        // iOS Safari 不会主动轮询更新：回到前台或每 30 分钟查一次
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) check();
        });
        window.setInterval(check, 30 * 60 * 1000);
      })
      .catch((err) => {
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

  wireEvents();
  registerServiceWorker();
}

boot();
