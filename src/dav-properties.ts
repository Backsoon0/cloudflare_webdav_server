import { DOMParser, XMLSerializer, type Node, type Element } from '@xmldom/xmldom';

const DAV = 'DAV:';
export type Property = { namespace: string; name: string; xml: string };
export type FindRequest = { mode: 'allprop' | 'propname' | 'prop'; properties: Property[] };
export type Change = { action: 'set' | 'remove'; property: Property };

function children(node: Node): Element[] {
  return Array.from(node.childNodes).filter((n): n is Element => n.nodeType === 1);
}
function property(el: Element): Property {
  return { namespace: el.namespaceURI || '', name: el.localName || el.nodeName, xml: new XMLSerializer().serializeToString(el) };
}
function parse(body: string): Element {
  if (/<!DOCTYPE/i.test(body)) throw new Error('DOCTYPE not supported');
  let invalid = false;
  const doc = new DOMParser({ onError: () => { invalid = true; } }).parseFromString(body, 'application/xml');
  if (invalid || !doc.documentElement) throw new Error('Invalid XML');
  return doc.documentElement;
}
export function parseFind(body: string): FindRequest {
  if (!body.trim()) return { mode: 'allprop', properties: [] };
  const root = parse(body);
  if (root.namespaceURI !== DAV || root.localName !== 'propfind') throw new Error('Invalid PROPFIND');
  const content = children(root);
  if (content.length !== 1 || content[0].namespaceURI !== DAV) throw new Error('Invalid PROPFIND');
  const mode = content[0].localName;
  if (mode !== 'allprop' && mode !== 'propname' && mode !== 'prop') throw new Error('Invalid PROPFIND');
  return { mode, properties: mode === 'prop' ? children(content[0]).map(property) : [] };
}
export function parsePatch(body: string): Change[] {
  const root = parse(body);
  if (root.namespaceURI !== DAV || root.localName !== 'propertyupdate') throw new Error('Invalid PROPPATCH');
  const changes: Change[] = [];
  for (const action of children(root)) {
    if (action.namespaceURI !== DAV || (action.localName !== 'set' && action.localName !== 'remove')) throw new Error('Invalid PROPPATCH');
    const props = children(action);
    if (props.length !== 1 || props[0].namespaceURI !== DAV || props[0].localName !== 'prop') throw new Error('Invalid PROPPATCH');
    for (const el of children(props[0])) changes.push({ action: action.localName, property: property(el) });
  }
  if (!changes.length) throw new Error('Empty PROPPATCH');
  return changes;
}
export function canonical(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}
export async function getProperties(db: D1Database, path: string): Promise<Property[]> {
  const result = await db.prepare('SELECT namespace, name, xml FROM webdav_properties WHERE path = ?').bind(canonical(path)).all<Property>();
  return result.results;
}
export async function applyChanges(db: D1Database, path: string, changes: Change[]): Promise<void> {
  const statements = changes.map(({ action, property: p }) => action === 'set'
    ? db.prepare('INSERT INTO webdav_properties(path, namespace, name, xml) VALUES (?, ?, ?, ?) ON CONFLICT(path, namespace, name) DO UPDATE SET xml = excluded.xml').bind(canonical(path), p.namespace, p.name, p.xml)
    : db.prepare('DELETE FROM webdav_properties WHERE path = ? AND namespace = ? AND name = ?').bind(canonical(path), p.namespace, p.name));
  await db.batch(statements);
}
export async function deleteProperties(db: D1Database, path: string, tree: boolean): Promise<void> {
  path = canonical(path);
  await db.prepare('DELETE FROM webdav_properties WHERE path = ? OR (? = 1 AND substr(path, 1, length(?) + 1) = ? || "/")').bind(path, tree ? 1 : 0, path, path).run();
}
export async function copyProperties(db: D1Database, source: string, dest: string, tree: boolean, move: boolean): Promise<void> {
  source = canonical(source); dest = canonical(dest);
  const match = '(path = ? OR (? = 1 AND substr(path, 1, length(?) + 1) = ? || "/"))';
  const copy = db.prepare(`INSERT INTO webdav_properties(path, namespace, name, xml) SELECT ? || substr(path, length(?) + 1), namespace, name, xml FROM webdav_properties WHERE ${match}`).bind(dest, source, source, tree ? 1 : 0, source, source);
  const clean = db.prepare(`DELETE FROM webdav_properties WHERE ${match}`).bind(dest, 1, dest, dest);
  const statements = [clean, copy];
  if (move) statements.push(db.prepare(`DELETE FROM webdav_properties WHERE ${match}`).bind(source, tree ? 1 : 0, source, source));
  await db.batch(statements);
}
export function emptyProperty(p: Property): string {
  const escape = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<p:${p.name} xmlns:p="${escape(p.namespace)}"/>`.replace(/^<p:([^ ]+) xmlns:p=""\/>$/, '<$1 xmlns=""/>');
}
export async function enrichResponse(xml: string, request: FindRequest, db?: D1Database): Promise<string> {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const responses = Array.from(doc.getElementsByTagNameNS(DAV, 'response'));
  for (const response of responses) {
    const href = response.getElementsByTagNameNS(DAV, 'href')[0].textContent || '/';
    const path = canonical(decodeURIComponent(href).replace(/^\//, ''));
    const stored = db ? await getProperties(db, path) : [];
    const prop = response.getElementsByTagNameNS(DAV, 'prop')[0];
    const live = children(prop).map(el => {
      const p = property(el);
      p.xml = p.xml.replace(' xmlns:D="DAV:"', '');
      return p;
    });
    const all = [...live, ...stored];
    const selected = request.mode === 'prop' ? request.properties : all;
    const found: string[] = [], missing: string[] = [];
    for (const p of selected) {
      const value = all.find(v => v.namespace === p.namespace && v.name === p.name);
      if (value) found.push(request.mode === 'propname' ? emptyProperty(value) : value.xml);
      else missing.push(emptyProperty(p));
    }
    const hrefXml = new XMLSerializer().serializeToString(response.getElementsByTagNameNS(DAV, 'href')[0]!).replace(' xmlns:D="DAV:"', '');
    const statuses = `${found.length ? `<D:propstat><D:prop>${found.join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>` : ''}${missing.length ? `<D:propstat><D:prop>${missing.join('')}</D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>` : ''}`;
    const replacement = new DOMParser().parseFromString(`<D:response xmlns:D="DAV:">${hrefXml}${statuses}</D:response>`, 'application/xml').documentElement!;
    response.parentNode!.replaceChild(replacement, response);
  }
  return new XMLSerializer().serializeToString(doc);
}
