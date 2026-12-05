/**
 * data.js —— 数据层
 *
 * 与桌面版 FocusApp 共用的 JSON 契约：
 *   [{ "Id": 12, "TaskName": "写方案", "StartTime": "2026-12-05 14:15:24", "EndTime": null }]
 *
 * 时间统一为本地时区的 "yyyy-MM-dd HH:mm:ss"（禁止 toISOString，那是 UTC）；
 * 解析时兼容旧的 ISO 8601（含 T / Z / 毫秒 / 时区偏移）。
 */

const KEY_SESSIONS = 'focus.sessions';
const KEY_SNAPSHOT = 'focus.state';
const KEY_MINUTES = 'focus.lastMinutes';

const MAX_NAME = 80;

/* ---------------- 时间 ---------------- */

/** 本地时间戳字符串 yyyy-MM-dd HH:mm:ss（唯一出口，不要另写一份） */
export function toLocalStamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

const STAMP_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/;

/**
 * 解析时间字符串，失败返回 null。
 * 先按新格式（本地时间，无时区）解析，再退回 Date 原生解析（ISO 8601）。
 */
export function parseTime(text) {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw) return null;

  const m = STAMP_RE.exec(raw);
  if (m) {
    const d = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6] || 0)
    );
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/* ---------------- 存储读写 ---------------- */

function readRaw(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function writeRaw(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.warn('[data] 写入 localStorage 失败', err && err.name);
    return false;
  }
}

/* ---------------- 记录 ---------------- */

function normalizeRow(row) {
  if (!row || typeof row !== 'object') return null;

  const start = parseTime(row.StartTime ?? row.startTime ?? '');
  if (!start) return null;

  const endRaw = row.EndTime ?? row.endTime;
  const end = endRaw ? parseTime(endRaw) : null;

  const idRaw = Number(row.Id ?? row.id);
  const id = Number.isFinite(idRaw) && idRaw > 0 ? Math.trunc(idRaw) : 0;

  return {
    Id: id,
    TaskName: String(row.TaskName ?? row.taskName ?? '').trim().slice(0, MAX_NAME),
    StartTime: toLocalStamp(start),
    EndTime: end ? toLocalStamp(end) : null,
  };
}

function nextId(list) {
  let max = 0;
  for (const row of list) if (row.Id > max) max = row.Id;
  return max + 1;
}

function sortByStartDesc(list) {
  return list.slice().sort((a, b) => {
    const ta = parseTime(a.StartTime)?.getTime() ?? 0;
    const tb = parseTime(b.StartTime)?.getTime() ?? 0;
    return tb - ta;
  });
}

/** 读取全部记录（已归一化到契约格式，Id 唯一） */
export function loadSessions() {
  const raw = readRaw(KEY_SESSIONS, []);
  if (!Array.isArray(raw)) return [];

  const out = [];
  const seen = new Set();
  let max = 0;

  for (const item of raw) {
    const row = normalizeRow(item);
    if (!row) continue;
    if (row.Id > max) max = row.Id;
    out.push(row);
  }

  // 修补缺失/重复的 Id，保证后续 completeSession 能定位
  for (const row of out) {
    if (row.Id <= 0 || seen.has(row.Id)) {
      max += 1;
      row.Id = max;
    }
    seen.add(row.Id);
  }

  return out;
}

export function saveSessions(list) {
  return writeRaw(KEY_SESSIONS, list);
}

export function countSessions() {
  return loadSessions().filter((row) => row.EndTime).length;
}

export function totalSessions() {
  return loadSessions().length;
}

/** 开始一条新记录（EndTime 为空），立即落库 */
export function insertSession(taskName, startDate) {
  const list = loadSessions();
  const row = {
    Id: nextId(list),
    TaskName: String(taskName || '').trim().slice(0, MAX_NAME),
    StartTime: toLocalStamp(startDate instanceof Date ? startDate : new Date(startDate)),
    EndTime: null,
  };
  list.push(row);
  saveSessions(list);
  return row;
}

/** 补写结束时间；已有结束时间则不覆盖 */
export function completeSession(id, endDate) {
  if (typeof id !== 'number' || id <= 0) return false;
  const list = loadSessions();
  const row = list.find((item) => item.Id === id);
  if (!row || row.EndTime) return false;
  row.EndTime = toLocalStamp(endDate instanceof Date ? endDate : new Date(endDate));
  saveSessions(list);
  return true;
}

/** 最近的任务名（去重，最多 limit 条） */
export function recentTaskNames(limit = 3) {
  const names = [];
  for (const row of sortByStartDesc(loadSessions())) {
    const name = row.TaskName.trim();
    if (!name || names.includes(name)) continue;
    names.push(name);
    if (names.length >= limit) break;
  }
  return names;
}

/* ---------------- 导入 / 导出 ---------------- */

function dedupeKey(row) {
  return `${row.TaskName.trim()}|${row.StartTime}`;
}

/** 导出为与桌面版一致的 JSON 文本（缩进 2，中文不转义） */
export function exportText() {
  const payload = sortByStartDesc(loadSessions()).map((row) => ({
    Id: row.Id,
    TaskName: row.TaskName,
    StartTime: row.StartTime,
    EndTime: row.EndTime,
  }));
  return JSON.stringify(payload, null, 2);
}

/** 导出文件名：focus-2026-12-05-141524.json */
export function exportFileName(now = new Date()) {
  return `focus-${toLocalStamp(now).replace(/[: ]/g, '-')}.json`;
}

/**
 * 导入合并：按「任务名 + 开始时间（秒级）」去重。
 * @returns {{added:number, skipped:number, invalid:number}}
 */
export function mergeImport(text) {
  const stripped = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!stripped) throw new Error('文件是空的');

  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    throw new Error('不是有效的 JSON 文件');
  }

  let rows;
  if (Array.isArray(parsed)) rows = parsed;
  else if (parsed && Array.isArray(parsed.Sessions)) rows = parsed.Sessions;
  else if (parsed && Array.isArray(parsed.sessions)) rows = parsed.sessions;
  else if (parsed && Array.isArray(parsed.Data)) rows = parsed.Data;
  else throw new Error('JSON 结构不符合约定（应为记录数组）');

  const list = loadSessions();
  const keys = new Set(list.map(dedupeKey));

  let added = 0;
  let skipped = 0;
  let invalid = 0;

  for (const item of rows) {
    const row = normalizeRow(item);
    if (!row) {
      invalid += 1;
      continue;
    }
    const key = dedupeKey(row);
    if (keys.has(key)) {
      skipped += 1;
      continue;
    }
    keys.add(key);
    row.Id = nextId(list);
    list.push(row);
    added += 1;
  }

  if (added > 0) saveSessions(list);
  return { added, skipped, invalid };
}

/* ---------------- 计时快照（刷新/切后台恢复） ---------------- */

/**
 * 快照结构：
 *   running: { phase:'running', sessionId, taskName, totalMs, targetEnd }
 *   paused : { phase:'paused',  sessionId, taskName, totalMs, remainingMs }
 */
export function saveSnapshot(snapshot) {
  return writeRaw(KEY_SNAPSHOT, snapshot);
}

export function loadSnapshot() {
  const raw = readRaw(KEY_SNAPSHOT, null);
  if (!raw || typeof raw !== 'object') return null;
  if (raw.phase !== 'running' && raw.phase !== 'paused') return null;
  return raw;
}

export function clearSnapshot() {
  try {
    localStorage.removeItem(KEY_SNAPSHOT);
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 上次时长 ---------------- */

export function loadMinutes() {
  const raw = readRaw(KEY_MINUTES, 25);
  return typeof raw === 'number' && raw >= 1 && raw <= 600 ? Math.round(raw) : 25;
}

export function saveMinutes(minutes) {
  return writeRaw(KEY_MINUTES, Math.round(minutes));
}
