import { generateLockToken, type LockInfo, type LockManager, type LockOptions } from './lock';

function canonicalPath(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') {
    end--;
  }
  return path.slice(0, end);
}

// Interpret both existing directory keys (with trailing slash) and new keys.
const activeLocks = `
  SELECT key, value, rtrim(substr(key, 6), '/') AS path
  FROM webdav_locks
  WHERE expires_at > ? AND substr(key, 1, 5) = 'lock:'
`;

const conflicts = `
  path = ? OR (
    json_extract(value, '$.depth') = 'infinity'
    AND (path = '' OR substr(?, 1, length(path) + 1) = path || '/')
  ) OR (
    ? AND (? = '' OR substr(path, 1, length(?) + 1) = ? || '/')
  )
`;

/**
 * Lock reads and mutations must use the primary D1 database.
 * The plain D1Database binding routes queries to the primary; do not use
 * replica-backed D1 Sessions for lock checks, which require current lock state.
 */
export class D1LockManager implements LockManager {
  constructor(private db: D1Database) {}

  async acquire(path: string, options: LockOptions): Promise<LockInfo | null> {
    path = canonicalPath(path);
    const now = Date.now();
    const lock: LockInfo = {
      token: generateLockToken(),
      path,
      owner: options.owner ?? '',
      created: now,
      timeout: options.timeout ?? 3600,
      depth: options.depth ?? 'infinity',
      scope: options.scope ?? 'exclusive',
    };
    const row = await this.db.prepare(`
      INSERT INTO webdav_locks (key, value, expires_at)
      SELECT ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM (${activeLocks}) WHERE ${conflicts})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
      WHERE webdav_locks.expires_at <= ?
      RETURNING value
    `).bind(
      'lock:' + path, JSON.stringify(lock), now + lock.timeout * 1000,
      now, path, path, lock.depth === 'infinity' ? 1 : 0, path, path, path, now
    ).first<{ value: string }>();
    return row ? JSON.parse(row.value) as LockInfo : null;
  }

  async refresh(path: string, tokens: string[], timeout = 3600): Promise<LockInfo | null> {
    path = canonicalPath(path);
    const now = Date.now();
    const row = await this.db.prepare(`
      UPDATE webdav_locks
      SET value = json_set(value, '$.created', ?, '$.timeout', ?), expires_at = ?
      WHERE key IN (?, ?) AND expires_at > ?
        AND json_extract(value, '$.token') IN (SELECT value FROM json_each(?))
      RETURNING value
    `).bind(now, timeout, now + timeout * 1000, 'lock:' + path, 'lock:' + path + '/', now, JSON.stringify(tokens))
      .first<{ value: string }>();
    return row ? JSON.parse(row.value) as LockInfo : null;
  }

  async release(path: string, token: string): Promise<boolean> {
    path = canonicalPath(path);
    const now = Date.now();
    const key = 'lock:' + path;
    const matches = 'key IN (?, ?) AND expires_at > ?';
    const results = await this.db.batch([
      this.db.prepare(`DELETE FROM webdav_locks WHERE ${matches} AND json_extract(value, '$.token') = ?`)
        .bind(key, key + '/', now, token),
      this.db.prepare(`SELECT key FROM webdav_locks WHERE ${matches} LIMIT 1`)
        .bind(key, key + '/', now),
    ]);
    // Preserve idempotent UNLOCK when no active lock remains.
    return results[0].meta.changes > 0 || results[1].results.length === 0;
  }

  async checkAccess(path: string, tokens: string[], descendants = false): Promise<boolean> {
    path = canonicalPath(path);
    const blocked = await this.db.prepare(`
      SELECT 1 AS blocked FROM (${activeLocks})
      WHERE (${conflicts}) AND json_extract(value, '$.token') NOT IN (SELECT value FROM json_each(?))
      LIMIT 1
    `).bind(Date.now(), path, path, descendants ? 1 : 0, path, path, path, JSON.stringify(tokens))
      .first();
    return blocked === null;
  }
}
