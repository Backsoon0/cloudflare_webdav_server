import { describe, it, expect, beforeEach } from 'vitest';
import { WebDAVTest as t } from './webdav-test-utils';
import { parseIfHeader } from '../src/dav-if';

describe('WebDAV If conditions', () => {
  beforeEach(async () => { await t.clearTestBucket(); });
  const send = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    t.executeRequest(t.createAuthRequest(method, path, { headers, body }));
  it('rejects malformed and mixed tagged/untagged syntax', async () => {
    for (const value of ['', '()', '(<bad>', '(Not)', '([bad])', '(<a>) </x> (<b>)', '</x>']) {
      expect(() => parseIfHeader(value)).toThrow();
    }
    expect((await send('PUT', '/file', { If: '(<broken>' }, 'x')).status).toBe(400);
    expect(parseIfHeader('(["tag[inside]"])')[0].conditions[0].value).toBe('"tag[inside]"');
  });
  it('evaluates AND, OR, Not and ETag without changing the file on failure', async () => {
    await t.createTestFile('file', 'original');
    const head = await send('HEAD', '/file');
    const etag = head.headers.get('ETag')!;
    expect((await send('PUT', '/file', { If: `(Not <DAV:no-lock> ["wrong"]) (["bad"])` }, 'bad')).status).toBe(412);
    expect(await t.getFileContent('file')).toBe('original');
    expect((await send('PUT', '/file', { If: `(["wrong"]) (Not <DAV:no-lock> [${etag}])` }, 'updated')).status).toBe(204);
    expect((await send('PUT', '/file', { If: '(<DAV:no-lock>)' }, 'bad')).status).toBe(412);
  });
  it('matches locks on the resource and inherited directory locks', async () => {
    await t.createTestDirectory('dir');
    await t.createTestFile('dir/file', 'original');
    const env = t.createTestEnv();
    const lock = await env.LOCK_MANAGER.acquire('dir', { depth: 'infinity' });
    expect(lock).not.toBeNull();
    const token = lock!.token;
    expect((await send('PUT', '/dir/file', { If: `(<${token}>)` }, 'new')).status).toBe(204);
    expect((await send('PUT', '/dir/file', { If: `(Not <${token}>)` }, 'bad')).status).toBe(412);
    expect((await send('PUT', '/dir/file', { If: '(<DAV:no-lock>)' }, 'bad')).status).toBe(412);
  });
  it('evaluates resource-tagged lists against the tagged resource', async () => {
    await t.createTestFile('a', 'a'); await t.createTestFile('b', 'b');
    const etag = (await send('HEAD', '/b')).headers.get('ETag');
    expect((await send('PUT', '/a', { If: `</b> ([${etag}])` }, 'changed')).status).toBe(204);
    expect((await send('PUT', '/a', { If: '</b> (["wrong"])' }, 'bad')).status).toBe(412);
  });
});
