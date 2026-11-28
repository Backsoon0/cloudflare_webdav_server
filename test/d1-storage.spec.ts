import { describe, it, expect, beforeAll } from 'vitest';
import { env, SELF, applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { D1LockManager } from '../src/d1-lock-store';
import worker from '../src/index-d1';

beforeAll(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const call = (method: string, path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Basic ' + btoa('test-user:local-test-only'));
  return SELF.fetch('https://webdav.test' + path, { ...init, method, headers });
};
describe('D1 deployment with real R2 and D1 bindings', () => {
  it('uploads, lists, locks, unlocks, moves and deletes files', async () => {
    expect((await call('MKCOL','/smoke/')).status).toBe(201);
    expect((await call('PUT','/smoke/file.txt',{body:'Sites WebDAV test',headers:{'Content-Type':'text/plain'}})).status).toBe(201);
    const get = await call('GET','/smoke/file.txt');
    expect(get.status).toBe(200); expect(await get.text()).toBe('Sites WebDAV test');
    const listing = await call('PROPFIND','/smoke/',{headers:{Depth:'1'}});
    expect(listing.status).toBe(207); expect(await listing.text()).toContain('file.txt');
    const lock = await call('LOCK','/smoke/file.txt',{body:'<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>',headers:{Depth:'0','Content-Type':'application/xml'}});
    expect(lock.status).toBe(200);
    const token = lock.headers.get('Lock-Token'); expect(token).toBeTruthy();
    expect((await call('PUT','/smoke/file.txt',{body:'blocked'})).status).toBe(423);
    expect((await call('UNLOCK','/smoke/file.txt',{headers:{'Lock-Token':token!}})).status).toBe(204);
    expect((await call('MOVE','/smoke/file.txt',{headers:{Destination:'https://webdav.test/smoke/moved.txt'}})).status).toBe(201);
    expect(await (await call('GET','/smoke/moved.txt')).text()).toBe('Sites WebDAV test');
    expect((await call('DELETE','/smoke/')).status).toBe(204);
    expect((await call('GET','/smoke/moved.txt')).status).toBe(404);
  });
  it('rejects missing and incorrect credentials', async () => {
    expect((await SELF.fetch('https://webdav.test/')).status).toBe(401);
    expect((await SELF.fetch('https://webdav.test/', {headers:{Authorization:'Basic '+btoa('wrong:wrong')}})).status).toBe(401);
  });
  it('fails closed if either credential is missing', async () => {
    const ctx = createExecutionContext();
    for (const credentials of [
      { WEBDAV_USERNAME: '', WEBDAV_PASSWORD: 'password' },
      { WEBDAV_USERNAME: 'user', WEBDAV_PASSWORD: '' }
    ]) {
      const response = await worker.fetch(new Request('https://webdav.test/') as Parameters<typeof worker.fetch>[0], { ...env, ...credentials }, ctx);
      expect(response.status).toBe(503);
    }
  });
  it('persists lock lifecycle across manager instances', async () => {
    const first = new D1LockManager(env.DB);
    const second = new D1LockManager(env.DB);
    const lock = await first.acquire('persistent', {depth:'0'});
    expect(lock).not.toBeNull();
    const refreshed = await second.refresh('persistent', [lock!.token], 120);
    expect(refreshed?.token).toBe(lock!.token);
    expect(refreshed?.timeout).toBe(120);
    expect(await first.checkAccess('persistent', [lock!.token])).toBe(true);
    expect(await second.release('persistent', lock!.token)).toBe(true);
    expect(await first.checkAccess('persistent', [])).toBe(true);
  });
  it('preserves existing D1 directory lock records', async () => {
    const store = new D1LockManager(env.DB);
    const oldLock = {
      token: 'opaquelocktoken:' + crypto.randomUUID(), path: 'legacy/', owner: '',
      created: Date.now(), timeout: 3600, depth: 'infinity', scope: 'exclusive',
    };
    await env.DB.prepare('INSERT INTO webdav_locks (key, value, expires_at) VALUES (?, ?, ?)')
      .bind('lock:legacy/', JSON.stringify(oldLock), oldLock.created + 3600000).run();
    expect((await store.refresh('legacy', [oldLock.token], 120))?.token).toBe(oldLock.token);
    expect(await store.release('legacy/', oldLock.token)).toBe(true);
    expect(await store.checkAccess('legacy/file.txt', [])).toBe(true);
  });
  it('expires persisted locks', async () => {
    const store = new D1LockManager(env.DB);
    await store.acquire('expired', {timeout:0});
    expect(await store.checkAccess('expired', [])).toBe(true);
    expect(await store.acquire('expired', {depth:'0'})).not.toBeNull();
  });
  it('grants one exclusive lock for concurrent requests', async () => {
    const managers = [new D1LockManager(env.DB), new D1LockManager(env.DB)];
    const locks = await Promise.all(managers.map(manager => manager.acquire('exclusive', {depth:'0'})));
    expect(locks.filter(Boolean)).toHaveLength(1);
  });
  it('checks directory locks and allows unrelated paths', async () => {
    const store = new D1LockManager(env.DB);
    const lock = await store.acquire('directory/', {depth:'infinity'});
    expect(lock).not.toBeNull();
    expect(await store.checkAccess('directory/nested/file', [lock!.token])).toBe(true);
    expect(await store.checkAccess('directory-other/file', [])).toBe(true);
    expect(await store.acquire('directory-other/file', {depth:'0'})).not.toBeNull();
  });
});
