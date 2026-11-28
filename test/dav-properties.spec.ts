import { describe, it, expect } from 'vitest';
import { WebDAVTest as t } from './webdav-test-utils';

t.createWebDAVTestSuite('D1 dead properties', () => {
  const patch = '<D:propertyupdate xmlns:D="DAV:" xmlns:x="urn:test"><D:set><D:prop><x:color><x:value>blue</x:value></x:color></D:prop></D:set></D:propertyupdate>';
  const find = '<D:propfind xmlns:D="DAV:" xmlns:x="urn:test"><D:prop><x:color/></D:prop></D:propfind>';
  async function request(method: string, path: string, body?: string, headers?: Record<string, string>) {
    return t.executeRequest(t.createAuthRequest(method, path, { body, headers }));
  }
  it('persists XML and preserves it on PUT, COPY and MOVE; DELETE removes it', async () => {
    await t.createTestFile('a', 'content');
    expect((await request('PROPPATCH', '/a', patch)).status).toBe(207);
    expect(await (await request('PROPFIND', '/a', find, { Depth: '0' })).text()).toContain('blue');
    await request('PUT', '/a', 'updated');
    await request('COPY', '/a', undefined, { Destination: 'http://example.com/b' });
    expect(await (await request('PROPFIND', '/b', find, { Depth: '0' })).text()).toContain('blue');
    await request('MOVE', '/b', undefined, { Destination: 'http://example.com/c' });
    expect(await (await request('PROPFIND', '/c', find, { Depth: '0' })).text()).toContain('blue');
    await request('DELETE', '/c');
    await t.createTestFile('c', 'new');
    expect(await (await request('PROPFIND', '/c', find, { Depth: '0' })).text()).toContain('404 Not Found');
  });
  it('copies and moves directory properties and replaces destination properties', async () => {
    await t.createTestDirectory('source');
    await t.createTestFile('source/child', 'data');
    await request('PROPPATCH', '/source/', patch);
    await request('PROPPATCH', '/source/child', patch);
    await t.createTestDirectory('dest');
    await t.createTestFile('dest/old', 'old');
    await request('PROPPATCH', '/dest/old', patch);
    expect((await request('COPY', '/source/', undefined, { Destination: 'http://example.com/dest/' })).status).toBe(204);
    expect(await (await request('PROPFIND', '/dest/child', find, { Depth: '0' })).text()).toContain('blue');
    expect((await request('COPY', '/source/', undefined, { Destination: 'http://example.com/source/nested/' })).status).toBe(403);
    expect((await request('MOVE', '/dest/', undefined, { Destination: 'http://example.com/moved/' })).status).toBe(201);
    expect(await (await request('PROPFIND', '/moved/', find, { Depth: '0' })).text()).toContain('blue');
    expect(await (await request('PROPFIND', '/moved/child', find, { Depth: '0' })).text()).toContain('blue');
    await request('DELETE', '/moved/');
    await t.createTestDirectory('moved');
    await t.createTestFile('moved/child', 'new');
    expect(await (await request('PROPFIND', '/moved/child', find, { Depth: '0' })).text()).toContain('404 Not Found');
  });
  it('rejects malformed XML and atomically refuses protected properties', async () => {
    await t.createTestFile('a', 'content');
    expect((await request('PROPPATCH', '/a', '<broken>')).status).toBe(400);
    const mixed = '<D:propertyupdate xmlns:D="DAV:" xmlns:x="urn:test"><D:set><D:prop><x:color>red</x:color><D:getetag>bad</D:getetag></D:prop></D:set></D:propertyupdate>';
    expect(await (await request('PROPPATCH', '/a', mixed)).text()).toContain('424 Failed Dependency');
    expect(await (await request('PROPFIND', '/a', find, { Depth: '0' })).text()).toContain('404 Not Found');
  });
});
