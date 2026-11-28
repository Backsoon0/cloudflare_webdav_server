import type { Env } from './types';
import { canonical } from './dav-properties';

type Condition = { kind: 'token' | 'etag'; value: string; not: boolean };
type IfList = { resource: string | null; conditions: Condition[] };

/** Parse RFC 4918 If lists without interpreting coded URLs as lock tokens. */
export function parseIfHeader(input: string): IfList[] {
  let pos = 0;
  const lists: IfList[] = [];
  const ws = () => { while (pos < input.length && /[ \t]/.test(input[pos])) pos++; };
  const fail = (): never => { throw new Error('Invalid WebDAV If header'); };
  const enclosed = (open: string, close: string): string => {
    if (input[pos++] !== open) return fail();
    const end = input.indexOf(close, pos);
    if (end < pos) return fail();
    const value = input.slice(pos, end);
    if (!value || /[\s<>\[\]]/.test(value)) return fail();
    pos = end + 1;
    return value;
  };
  ws();
  const tagged = input[pos] === '<';
  let resource: string | null = null;
  while (pos < input.length) {
    ws();
    if (pos >= input.length) break;
    if (tagged && input[pos] === '<') {
      resource = enclosed('<', '>');
      ws();
      if (input[pos] !== '(') fail();
    } else if (tagged && resource === null) fail();
    if (input[pos++] !== '(') fail();
    const conditions: Condition[] = [];
    while (true) {
      ws();
      if (pos >= input.length) fail();
      if (input[pos] === ')') { pos++; break; }
      let not = false;
      if (input.slice(pos, pos + 3) === 'Not' && /[ \t]/.test(input[pos + 3] || '')) {
        pos += 3; ws(); not = true;
      }
      if (input[pos] === '<') {
        conditions.push({ kind: 'token', value: enclosed('<', '>'), not });
      } else if (input[pos] === '[') {
        // Brackets are legal inside the quoted opaque ETag itself.
        const match = /^\[((?:W\/)?"[\x21\x23-\x7e\x80-\xff]*")\]/.exec(input.slice(pos));
        if (!match) fail();
        pos += match![0].length;
        conditions.push({ kind: 'etag', value: match![1], not });
      } else fail();
    }
    if (!conditions.length) fail();
    lists.push({ resource, conditions });
    ws();
    if (!tagged && pos < input.length && input[pos] !== '(') fail();
  }
  if (!lists.length) fail();
  return lists;
}

function pathForResource(tag: string | null, requestUrl: URL): string | null {
  try {
    const url = tag === null ? requestUrl : new URL(tag, requestUrl);
    if (url.origin !== requestUrl.origin || url.search || url.hash) return null;
    return canonical(decodeURIComponent(url.pathname).replace(/\/+/g, '/').replace(/^\//, ''));
  } catch { return null; }
}

/** Return 400 for malformed syntax and 412 for a valid but false condition. */
export async function evaluateIfHeader(request: Request, env: Env): Promise<400 | 412 | null> {
  const header = request.headers.get('If');
  if (header === null) return null;
  let lists: IfList[];
  try { lists = parseIfHeader(header); } catch { return 400; }
  const url = new URL(request.url);
  const etags = new Map<string, string | null>();
  const tokens = new Map<string, boolean>();
  for (const list of lists) {
    const path = pathForResource(list.resource, url);
    let matches = true;
    for (const condition of list.conditions) {
      let present = false;
      if (path !== null && condition.kind === 'etag') {
        if (!etags.has(path)) {
          const object = await env.BUCKET.head(path) ?? (path ? await env.BUCKET.head(path + '/') : null);
          etags.set(path, object ? object.httpEtag || `"${object.etag}"` : null);
        }
        const actual = etags.get(path);
        present = actual !== null && actual !== undefined && actual === condition.value;
      } else if (path !== null && condition.kind === 'token') {
        const key = JSON.stringify([path, condition.value]);
        if (!tokens.has(key)) tokens.set(key, await env.LOCK_MANAGER.matchesToken(path, condition.value));
        present = tokens.get(key)!;
      }
      if (condition.not ? present : !present) { matches = false; break; }
    }
    if (matches) return null;
  }
  return 412;
}
