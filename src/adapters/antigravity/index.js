/**
 * Antigravity 原生会话源
 *
 * 数据源：~/.gemini/antigravity（或 antigravity-cli）/conversation_summaries.db
 * 表 conversation_summaries 已经包含做状态看板所需的一切：
 *   conversation_id / title / preview / step_count / last_modified_time /
 *   workspace_uris / status / not_fully_idle / killed / last_user_input_time /
 *   parent_conversation_id / nesting_depth
 *
 * 说明：单会话的 conversations/<id>.db 里是 protobuf（steps / step_payload），
 * 没有 schema 不宜硬解；这里做**元数据级**观察（标题/状态/工作区/最近消息/活跃时间），
 * 不显示 thinking / 工具 / todo / token。Antigravity 有 ACP/日志时再另接。
 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseTime, workspaceFromUris } from '../native-utils.js';

const COLUMNS = [
  'conversation_id', 'title', 'preview', 'step_count', 'last_modified_time',
  'workspace_uris', 'status', 'not_fully_idle', 'killed',
  'last_user_input_time', 'parent_conversation_id', 'nesting_depth',
];

const dbs = new Map();

function dbPathIn(dir) {
  return path.join(dir, 'conversation_summaries.db');
}

/** 候选目录（antigravity / antigravity-cli） */
export function antigravityDirs() {
  const home = homedir();
  return [path.join(home, '.gemini', 'antigravity'), path.join(home, '.gemini', 'antigravity-cli')]
    .filter((d) => existsSync(dbPathIn(d)));
}

function openDb(dir) {
  if (dbs.has(dir)) return dbs.get(dir);
  try {
    const p = dbPathIn(dir);
    if (!existsSync(p)) return null;
    const db = new DatabaseSync(p, { readOnly: true });
    dbs.set(dir, db);
    return db;
  } catch {
    return null;
  }
}

function resetDb(dir) {
  try { dbs.get(dir)?.close(); } catch {}
  dbs.delete(dir);
}

function rowProjection(has) {
  return COLUMNS.map((c) => (has(c) ? c : `NULL AS ${c}`)).join(', ');
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

function rowToSession(row, dir) {
  const updatedMs = parseTime(row.last_modified_time);
  const promptedMs = parseTime(row.last_user_input_time);
  const status = String(row.status || '');
  const running = !!Number(row.not_fully_idle) || /RUNNING|PENDING|ACTIVE|IN_PROGRESS/i.test(status);
  return {
    provider: 'antigravity',
    sessionId: String(row.conversation_id),
    dbDir: dir,
    cwd: workspaceFromUris(row.workspace_uris),
    title: row.title || row.preview || '',
    mode: null,
    model: '',
    usage: null,
    lastMessage: row.preview || row.title || '',
    thought: '',
    tool: null,
    todo: null,
    activity: running ? '执行中' : '',
    replyState: running ? 'running' : 'done',
    replyStateAt: updatedMs,
    lastActivityAt: Math.max(updatedMs, promptedMs),
  };
}

/** 从 DB 列会话（纯函数，便于测试） */
export function listAntigravityFromDb(database, { since = 0, limit = 50, dir = '' } = {}) {
  const cols = tableColumns(database, 'conversation_summaries');
  if (!cols.has('conversation_id')) return [];
  let rows;
  try {
    rows = database
      .prepare(`SELECT ${rowProjection((c) => cols.has(c))} FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 300`)
      .all();
  } catch {
    return [];
  }
  return rows
    .filter((r) => r.conversation_id)
    .filter((r) => !r.parent_conversation_id)
    .filter((r) => Number(r.nesting_depth || 0) === 0)
    .filter((r) => Number(r.step_count || 0) > 0)
    .map((r) => ({ row: r, updatedMs: parseTime(r.last_modified_time) }))
    .filter((x) => x.updatedMs >= since)
    .sort((a, b) => b.updatedMs - a.updatedMs)
    .slice(0, limit)
    .map(({ row, updatedMs }) => ({
      sessionId: String(row.conversation_id),
      provider: 'antigravity',
      dbDir: dir,
      mtimeMs: updatedMs,
      signature: `${Number(row.last_modified_time) || row.last_modified_time || ''}|${row.step_count || 0}|${row.status || ''}|${row.not_fully_idle || 0}`,
    }));
}

/** 从 DB 读一个会话（纯函数，便于测试） */
export function readAntigravityFromDb(database, sessionId, { dir = '' } = {}) {
  const cols = tableColumns(database, 'conversation_summaries');
  if (!cols.has('conversation_id')) return null;
  let row;
  try {
    row = database
      .prepare(`SELECT ${rowProjection((c) => cols.has(c))} FROM conversation_summaries WHERE conversation_id = ?`)
      .get(sessionId);
  } catch {
    return null;
  }
  if (!row) return null;
  return rowToSession(row, dir);
}

/** 列最近有写入的 Antigravity 会话（多目录合并去重） */
export function listAntigravityNative({ since = 0, limit = 50 } = {}) {
  const byId = new Map();
  for (const dir of antigravityDirs()) {
    const database = openDb(dir);
    if (!database) continue;
    try {
      for (const row of listAntigravityFromDb(database, { since, limit, dir })) {
        if (!byId.has(row.sessionId)) byId.set(row.sessionId, row);
      }
    } catch {
      resetDb(dir);
    }
  }
  return [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

/** 读一个 Antigravity 会话 */
export function readAntigravityNative(sessionId, row = {}) {
  const dir = row.dbDir || antigravityDirs()[0];
  if (!dir) return null;
  const database = openDb(dir);
  if (!database) return null;
  try {
    return readAntigravityFromDb(database, sessionId, { dir });
  } catch {
    resetDb(dir);
    return null;
  }
}

export default {
  name: 'antigravity',
  displayName: 'Antigravity',
  logo: 'generic',
  normalize() { return null; },
  native: {
    list: listAntigravityNative,
    read: (sessionId, row) => readAntigravityNative(sessionId, row),
    watchPaths() {
      // 两个候选目录都监听：不存在的由 watch-hints 跳过，下次 sync 再试
      const out = [];
      for (const dir of ['antigravity', 'antigravity-cli']) {
        const dbPath = dbPathIn(path.join(homedir(), '.gemini', dir));
        out.push({ path: dbPath, recursive: false }, { path: `${dbPath}-wal`, recursive: false });
      }
      return out;
    },
  },
};
