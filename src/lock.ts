/**
 * WebDAV locking contract and protocol helpers.
 *
 * Based on RFC 4918 Section 7: Locking
 * https://tools.ietf.org/html/rfc4918#section-7
 */

import { Env } from './types';
import { DOMParser } from '@xmldom/xmldom';
import { parseIfHeader } from './dav-if';

/**
 * WebDAV lock information.
 */
export interface LockInfo {
	token: string;           // opaquelocktoken:xxx
	path: string;            // Locked path
	owner: string;           // Lock owner (from XML)
	created: number;         // Creation timestamp (ms)
	timeout: number;         // Timeout in seconds
	depth: '0' | 'infinity'; // Lock depth
	scope: 'exclusive' | 'shared'; // Lock scope
}

/**
 * Generate a unique lock token.
 */
export function generateLockToken(): string {
	// Generate UUID v4
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);

	// Set version (4) and variant bits
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;

	const hex = Array.from(bytes)
		.map(b => b.toString(16).padStart(2, '0'))
		.join('');

	return `opaquelocktoken:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Parse lock request XML body.
 */
export function parseLockRequest(body: string): {
	scope?: 'exclusive' | 'shared';
	depth?: '0' | 'infinity';
	owner?: string;
	timeout?: number;
} {
	const result: any = {};

	// Namespace prefixes are arbitrary, including the default namespace.
	if (body.trim()) {
		try {
			const doc = new DOMParser().parseFromString(body, 'application/xml');
			const scope = doc.getElementsByTagNameNS('DAV:', 'lockscope')[0];
			if (scope?.getElementsByTagNameNS('DAV:', 'exclusive').length) result.scope = 'exclusive';
			else if (scope?.getElementsByTagNameNS('DAV:', 'shared').length) result.scope = 'shared';
		} catch { /* The caller handles unsupported lock requests. */ }
	}

	// Parse depth (default to infinity for collections)
	const depthMatch = body.match(/<D:depth>(.*?)<\/D:depth>/);
	if (depthMatch) {
		result.depth = depthMatch[1] === '0' ? '0' : 'infinity';
	}

	// Parse owner
	const ownerMatch = body.match(/<D:owner>([\s\S]*?)<\/D:owner>/);
	if (ownerMatch) {
		result.owner = ownerMatch[1].trim();
	}

	return result;
}

export type LockOptions = Partial<Pick<LockInfo, 'scope' | 'depth' | 'owner' | 'timeout'>>;

export interface LockManager {
	acquire(path: string, options: LockOptions): Promise<LockInfo | null>;
	refresh(path: string, tokens: string[], timeout?: number): Promise<LockInfo | null>;
	release(path: string, token: string): Promise<boolean>;
	checkAccess(path: string, tokens: string[], descendants?: boolean): Promise<boolean>;
	matchesToken(path: string, token: string): Promise<boolean>;
}

export function lockTokens(header: string | null): string[] {
	if (!header) return [];
	try {
		// Submission is independent of whether a list was true, including Not.
		return parseIfHeader(header).flatMap(list => list.conditions
			.filter(condition => condition.kind === 'token')
			.map(condition => condition.value));
	} catch {
		return [];
	}
}

/**
 * Generate LOCK response XML.
 */
export function generateLockResponse(lock: LockInfo, href: string): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:${lock.scope}/></D:lockscope>
      <D:depth>${lock.depth}</D:depth>
      <D:owner>${lock.owner}</D:owner>
      <D:timeout>Second-${lock.timeout}</D:timeout>
      <D:locktoken><D:href>${lock.token}</D:href></D:locktoken>
      <D:lockroot><D:href>${href}</D:href></D:lockroot>
    </D:activelock>
  </D:lockdiscovery>
</D:prop>`;
}

/**
 * Check if a path or its parent is locked.
 * Used for write operations (PUT, DELETE, MOVE, etc.)
 */
export async function checkPathLocked(
	path: string,
	env: Env,
	ifHeader: string | null,
	descendants = false
): Promise<{ locked: boolean; status?: number }> {
	const allowed = await env.LOCK_MANAGER.checkAccess(path, lockTokens(ifHeader), descendants);
	return allowed ? { locked: false } : { locked: true, status: 423 };
}
