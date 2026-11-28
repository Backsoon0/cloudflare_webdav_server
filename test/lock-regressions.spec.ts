import { describe, it, expect, beforeEach } from 'vitest';
import { WebDAVTest as t } from './webdav-test-utils';

describe('locked resource operations', () => {
  beforeEach(async () => t.clearTestBucket());
  const send = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    t.executeRequest(t.createAuthRequest(method, path, { headers, body }));
  it('copies a locked source without its token but still protects MOVE', async () => {
    await t.createTestFile('source', 'data');
    await t.createTestEnv().LOCK_MANAGER.acquire('source', { depth: '0' });
    expect((await send('COPY', '/source', { Destination: 'http://example.com/copy' })).status).toBe(201);
    expect(await t.getFileContent('copy')).toBe('data');
    expect((await send('MOVE', '/source', { Destination: 'http://example.com/moved' })).status).toBe(423);
  });
  it('refreshes a directory lock through a child, but not a sibling or wrong token', async () => {
    const manager = t.createTestEnv().LOCK_MANAGER;
    const lock = await manager.acquire('dir', { depth: 'infinity', timeout: 30 });
    expect(lock).not.toBeNull();
    expect(await manager.refresh('dir-other/file', [lock!.token], 90)).toBeNull();
    expect(await manager.refresh('dir/file', ['wrong'], 90)).toBeNull();
    expect((await manager.refresh('dir/file', [lock!.token], 90))?.timeout).toBe(90);
  });
  it('permits concurrent shared owners but excludes exclusive locks', async () => {
    const manager = t.createTestEnv().LOCK_MANAGER;
    const [first, second] = await Promise.all([
      manager.acquire('shared', { scope: 'shared', depth: '0' }),
      manager.acquire('shared', { scope: 'shared', depth: '0' }),
    ]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.token).not.toBe(second!.token);
    expect(await manager.acquire('shared', { scope: 'exclusive', depth: '0' })).toBeNull();
    expect(await manager.checkAccess('shared', [first!.token])).toBe(true);
    expect(await manager.checkAccess('shared', [])).toBe(false);
    expect(await manager.release('shared', first!.token)).toBe(true);
    expect(await manager.checkAccess('shared', [first!.token])).toBe(false);
    expect(await manager.checkAccess('shared', [second!.token])).toBe(true);
  });
  it('requires a token for each independently locked ancestor', async () => {
    const manager = t.createTestEnv().LOCK_MANAGER;
    const parent = await manager.acquire('parent', { scope: 'shared', depth: 'infinity' });
    const child = await manager.acquire('parent/child', { scope: 'shared', depth: 'infinity' });
    expect(parent && child).toBeTruthy();
    expect(await manager.checkAccess('parent/child/file', [parent!.token])).toBe(false);
    expect(await manager.checkAccess('parent/child/file', [parent!.token, child!.token])).toBe(true);
  });

});
