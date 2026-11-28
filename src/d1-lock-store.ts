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
  SELECT key, value, rtrim(coalesce(json_extract(value, '$.path'), substr(key, 6)), '/') AS path
  FROM webdav_locks
  WHERE expires_at > ? AND (substr(key, 1, 5) = 'lock:' OR substr(key, 1, 7) = 'shared:')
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
      WHERE NOT EXISTS (SELECT 1 FROM (${activeLocks}) WHERE (${conflicts}) AND (? = 'exclusive' OR coalesce(json_extract(value, '$.scope'), 'exclusive') = 'exclusive'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
      WHERE webdav_locks.expires_at <= ?
      RETURNING value
    `).bind(
      (lock.scope === 'shared' ? 'shared:' + lock.token : 'lock:' + path), JSON.stringify(lock), now + lock.timeout * 1000,
      now, path, path, lock.depth === 'infinity' ? 1 : 0, path, path, path, lock.scope, now
    ).first<{ value: string }>();
    return row ? JSON.parse(row.value) as LockInfo : null;
  }

  async refresh(path: string, tokens: string[], timeout = 3600): Promise<LockInfo | null> {
    path = canonicalPath(path);
    const now = Date.now();
    const row = await this.db.prepare(`
      UPDATE webdav_locks
      SET value = json_set(value, '$.created', ?, '$.timeout', ?), expires_at = ?
      WHERE expires_at > ?
        AND (rtrim(coalesce(json_extract(value, '$.path'), substr(key, 6)), '/') = ? OR (
          json_extract(value, '$.depth') = 'infinity'
          AND (rtrim(coalesce(json_extract(value, '$.path'), substr(key, 6)), '/') = '' OR substr(?, 1, length(rtrim(coalesce(json_extract(value, '$.path'), substr(key, 6)), '/')) + 1) = rtrim(coalesce(json_extract(value, '$.path'), substr(key, 6)), '/') || '/')
        ))
        AND (substr(key, 1, 5) = 'lock:' OR substr(key, 1, 7) = 'shared:')
        AND json_extract(value, '$.token') IN (SELECT value FROM json_each(?))
      RETURNING value
    `).bind(now, timeout, now + timeout * 1000, now, path, path, JSON.stringify(tokens))
      .first<{ value: string }>();
    return row ? JSON.parse(row.value) as LockInfo : null;
  }

  async release(path: string, token: string): Promise<boolean> {
    path = canonicalPath(path);
    const now = Date.now();
    const matches = `(substr(key, 1, 5) = 'lock:' OR substr(key, 1, 7) = 'shared:')
      AND rtrim(coalesce(json_extract(value, '$.path'), substr(key, 6)), '/') = ? AND expires_at > ?`;
    const results = await this.db.batch([
      this.db.prepare(`DELETE FROM webdav_locks WHERE ${matches} AND json_extract(value, '$.token') = ?`)
        .bind(path, now, token),
      this.db.prepare(`SELECT key FROM webdav_locks WHERE ${matches} LIMIT 1`).bind(path, now),
    ]);
    return results[0].meta.changes > 0 || results[1].results.length === 0;
  }

  async matchesToken(path: string, token: string): Promise<boolean> {
    path = canonicalPath(path);
    const row = await this.db.prepare(`
      SELECT 1 AS matched FROM (${activeLocks})
      WHERE (path = ? OR (json_extract(value, '$.depth') = 'infinity'
        AND (path = '' OR substr(?, 1, length(path) + 1) = path || '/')))
        AND json_extract(value, '$.token') = ? LIMIT 1
    `).bind(Date.now(), path, path, token).first();
    return row !== null;
  }

  async checkAccess(path: string, tokens: string[], descendants = false): Promise<boolean> {
    path = canonicalPath(path);
    const blocked = await this.db.prepare(`
      SELECT 1 AS blocked FROM (${activeLocks})
      WHERE (${conflicts})
      GROUP BY path
      HAVING sum(CASE WHEN json_extract(value, '$.token') IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END) = 0
      LIMIT 1
    `).bind(Date.now(), path, path, descendants ? 1 : 0, path, path, path, JSON.stringify(tokens))
      .first();
    return blocked === null;
  }
}
