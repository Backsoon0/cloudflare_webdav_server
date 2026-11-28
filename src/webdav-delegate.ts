import { parseFind, parsePatch, enrichResponse, applyChanges, deleteProperties, copyProperties, emptyProperty } from './dav-properties';
import { WebDAVDelegate, Env, ObjectMetadata } from './types';
import { createResponse, addMacOSCompatibilityHeaders, isMacOSWebDAVClient } from './macos';
import { logWriteOperation, logHttpInteraction } from './logger';
import {
	lockTokens,
	parseLockRequest,
	generateLockResponse,
	checkPathLocked
} from './lock';
import { getMimeType, detectMimeTypeFromContent } from './mime';

/**
 * Normalize a path by:
 * 1. Decoding URL-encoded characters (e.g., %20 -> space)
 * 2. Collapsing duplicate slashes
 * 3. Removing the leading slash
 */
function normalizePath(pathname: string): string {
	try {
		// Decode URL-encoded characters first
		const decoded = decodeURIComponent(pathname);
		return decoded.replace(/\/+/g, '/').replace(/^\//, '');
	} catch {
		// If decoding fails, fall back to original behavior
		return pathname.replace(/\/+/g, '/').replace(/^\//, '');
	}
}

function removeTrailingSlash(path: string): string {
	let end = path.length;
	while (end > 0 && path[end - 1] === '/') end--;
	return path.slice(0, end);
}

function ensureTrailingSlash(path: string): string {
	if (!path || path.endsWith('/')) return path;
	return `${path}/`;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/**
 * Parse HTTP Range header.
 * Supports formats: "bytes=0-1023", "bytes=1024-", "bytes=-1024"
 * Returns null if invalid.
 */
function parseRangeHeader(rangeHeader: string, fileSize: number): { start: number; end: number } | null {
	const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
	if (!match) return null;

	const startStr = match[1];
	const endStr = match[2];

	let start: number;
	let end: number;

	if (startStr === '') {
		// Suffix range: "bytes=-500" means last 500 bytes
		const suffixLength = parseInt(endStr, 10);
		if (isNaN(suffixLength) || suffixLength <= 0) return null;
		start = Math.max(0, fileSize - suffixLength);
		end = fileSize - 1;
	} else if (endStr === '') {
		// Open-ended range: "bytes=500-" means from byte 500 to end
		start = parseInt(startStr, 10);
		if (isNaN(start) || start < 0 || start >= fileSize) return null;
		end = fileSize - 1;
	} else {
		// Specific range: "bytes=0-499"
		start = parseInt(startStr, 10);
		end = parseInt(endStr, 10);
		if (isNaN(start) || isNaN(end) || start < 0 || end < start) return null;
		if (start >= fileSize) return null;
		// Clamp end to file size
		end = Math.min(end, fileSize - 1);
	}

	return { start, end };
}

function getDestinationPath(destination: string, requestUrl: string): string | null {
	try {
		return normalizePath(new URL(destination, requestUrl).pathname);
	} catch {
		return null;
	}
}

type ResourceInfo = {
	path: string;
	isCollection: boolean;
	size: number;
	updated: Date;
	contentType?: string;
	etag?: string;
};

async function getResourceInfo(path: string, bucket: R2Bucket): Promise<ResourceInfo | null> {
	if (!path) {
		return {
			path: '',
			isCollection: true,
			size: 0,
			updated: new Date(),
			contentType: 'httpd/unix-directory'
		};
	}

	const directObj = await bucket.get(path);
	if (directObj) {
		const contentType = directObj.httpMetadata?.contentType;
		return {
			path,
			isCollection: path.endsWith('/') || contentType === 'text/directory',
			size: directObj.size,
			updated: directObj.uploaded,
			contentType,
			etag: directObj.etag
		};
	}

	const dirPath = ensureTrailingSlash(path);
	const dirObj = await bucket.get(dirPath);
	if (dirObj) {
		return {
			path: dirPath,
			isCollection: true,
			size: dirObj.size,
			updated: dirObj.uploaded,
			contentType: dirObj.httpMetadata?.contentType || 'httpd/unix-directory',
			etag: dirObj.etag
		};
	}

	const listed = await bucket.list({ prefix: dirPath, delimiter: '/', limit: 1 });
	if (listed.objects.length > 0 || listed.delimitedPrefixes.length > 0) {
		return {
			path: dirPath,
			isCollection: true,
			size: 0,
			updated: listed.objects[0]?.uploaded || new Date(),
			contentType: 'httpd/unix-directory'
		};
	}

	return null;
}

/**
 * Format an R2 object's native etag as a quoted ETag string.
 * R2 provides an MD5-based etag for single-part uploads.
 */
function formatETag(etag: string): string {
	return '"' + etag + '"';
}

/**
 * Validate the If-Match condition.
 */
function validateIfMatch(
	ifMatch: string | null,
	exists: boolean,
	etag: string
): { valid: boolean; status?: number } {
	if (!ifMatch) return { valid: true };

	// If-Match: * means the resource must exist
	if (ifMatch === '*') {
		if (!exists) {
			return { valid: false, status: 412 }; // Precondition Failed
		}
		return { valid: true };
	}

	// If-Match: "etag1", "etag2" - one of them must match
	if (!exists) {
		return { valid: false, status: 412 };
	}

	const etags = ifMatch.split(',').map(e => e.trim().replace(/"/g, ''));
	const currentEtagClean = etag.replace(/"/g, '');

	if (!etags.includes(currentEtagClean)) {
		return { valid: false, status: 412 };
	}

	return { valid: true };
}

/**
 * Validate the If-None-Match condition.
 */
function validateIfNoneMatch(
	ifNoneMatch: string | null,
	exists: boolean,
	etag: string
): { valid: boolean; status?: number } {
	if (!ifNoneMatch) return { valid: true };

	// If-None-Match: * means the resource must not exist
	if (ifNoneMatch === '*') {
		if (exists) {
			return { valid: false, status: 412 }; // Precondition Failed
		}
		return { valid: true };
	}

	// If-None-Match: "etag1", "etag2" - none of them may match
	if (!exists) {
		return { valid: true };
	}

	const etags = ifNoneMatch.split(',').map(e => e.trim().replace(/"/g, ''));
	const currentEtagClean = etag.replace(/"/g, '');

	if (etags.includes(currentEtagClean)) {
		return { valid: false, status: 412 };
	}

	return { valid: true };
}

/**
 * Check whether the parent path exists.
 */
async function checkParentExists(path: string, bucket: R2Bucket): Promise<boolean> {
	// Remove trailing slash if present
	const normalizedPath = path.endsWith('/') ? path.slice(0, -1) : path;

	const lastSlash = normalizedPath.lastIndexOf('/');
	if (lastSlash <= 0) return true; // The root directory always exists.

	const parentPath = normalizedPath.substring(0, lastSlash);
	if (!parentPath) return true;

	const parentInfo = await getResourceInfo(parentPath, bucket);
	if (parentInfo?.isCollection) return true;

	// Check whether the parent path is a file, which should not happen
	const parentFile = await bucket.get(parentPath);
	if (parentFile) return false; // The parent path is a file, not a directory

	return false; // The parent path does not exist
}

async function handleMoveOrCopy(
	request: Request,
	env: Env,
	isMove: boolean
): Promise<Response> {
	const url = new URL(request.url);
	const sourcePath = normalizePath(url.pathname);

	// Parse the target path from the Destination header.
	const destination = request.headers.get('Destination');
	if (!destination) {
		return createResponse('Bad Request: Missing Destination header', { status: 400 }, request);
	}

	const destinationPath = getDestinationPath(destination, request.url);
	if (destinationPath === null) {
		return createResponse('Bad Request: Invalid Destination header', { status: 400 }, request);
	}

	// Reject moves/copies to the same path.
	if (
		removeTrailingSlash(sourcePath) === removeTrailingSlash(destinationPath)
	) {
		return createResponse('Forbidden: Cannot move/copy to self', { status: 403 }, request);
	}

	// COPY reads the source; MOVE changes it and requires its lock token.
	const ifHeader = request.headers.get('If');
	if (isMove) {
		const sourceLockCheck = await checkPathLocked(sourcePath, env, ifHeader, true);
		if (sourceLockCheck.locked) {
			return createResponse('Locked', { status: sourceLockCheck.status! }, request);
		}
	}

	const destinationLockCheck = await checkPathLocked(destinationPath, env, ifHeader, true);
	if (destinationLockCheck.locked) {
		return createResponse('Locked', { status: destinationLockCheck.status! }, request);
	}

	const overwrite = request.headers.get('Overwrite');
	const depth = request.headers.get('Depth') || 'infinity';

	try {
		const sourceInfo = await getResourceInfo(sourcePath, env.BUCKET);
		if (!sourceInfo) {
			return createResponse('Not Found', { status: 404 }, request);
		}

		const destinationInfo = await getResourceInfo(destinationPath, env.BUCKET);
		const destinationExists = destinationInfo !== null;
		if (destinationExists && overwrite === 'F') {
			return createResponse('Precondition Failed: Destination exists and Overwrite is F', { status: 412 }, request);
		}

		const parentExists = await checkParentExists(destinationPath, env.BUCKET);
		if (!parentExists) {
			return createResponse('Conflict: Destination parent does not exist', { status: 409 }, request);
		}

		// Overlapping trees cannot be copied safely: deleting or replacing the
		// destination could otherwise remove the source or its properties.
		const sourceBase = removeTrailingSlash(sourcePath);
		const destinationBase = removeTrailingSlash(destinationPath);
		if (sourceInfo.isCollection && (destinationBase.startsWith(sourceBase + '/') || sourceBase.startsWith(destinationBase + '/'))) {
			return createResponse('Forbidden: Overlapping collections', { status: 403 }, request);
		}

		// Handle collection (directory)
		if (sourceInfo.isCollection) {
			return await handleMoveOrCopyCollection(
				request, env, isMove, sourcePath, destinationPath,
				destinationExists, depth
			);
		}

		// Handle file
		const sourceObj = await env.BUCKET.get(sourceInfo.path);
		if (!sourceObj) return createResponse('Not Found', { status: 404 }, request);

		await env.BUCKET.put(destinationPath, sourceObj.body, { httpMetadata: sourceObj.httpMetadata });

		if (env.DB) await copyProperties(env.DB, sourcePath, destinationPath, false, isMove);
		if (isMove) {
			await env.BUCKET.delete(sourcePath);
		}

		console.log(`${request.method}: ${sourcePath} -> ${destinationPath}`);
		logWriteOperation(request.method, sourcePath, {
			sourcePath,
			destPath: destinationPath,
			result: 'SUCCESS'
		});

		const statusCode = destinationExists ? 204 : 201;
		const response = createResponse(null, { status: statusCode }, request);
		logHttpInteraction(request, response, `${request.method} SUCCESS: ${sourcePath} -> ${destinationPath}`);
		return response;
	} catch (error) {
		console.error(`${request.method} operation failed:`, error);
		const response = createResponse('Internal Server Error', { status: 500 }, request);
		logHttpInteraction(request, response, `${request.method} FAILED: ${error}`);
		return response;
	}
}

/**
 * Handle MOVE/COPY for collections (directories).
 * Recursively moves or copies all files and subdirectories.
 */
async function handleMoveOrCopyCollection(
	request: Request,
	env: Env,
	isMove: boolean,
	sourcePath: string,
	destinationPath: string,
	destinationExists: boolean,
	depth: string
): Promise<Response> {
	// Ensure paths end with /
	const sourcePrefix = ensureTrailingSlash(sourcePath);
	const destPrefix = ensureTrailingSlash(destinationPath);

	// If destination exists, delete it first
	if (destinationExists) {
		await deleteCollection(destPrefix, env.BUCKET);
	}

	// Create destination directory placeholder
	await env.BUCKET.put(destPrefix, '', {
		httpMetadata: { contentType: 'text/directory' }
	});

	// For Depth: 0, only create the directory itself (done above)
	// For Depth: infinity, recursively copy/move all contents
	if (depth === 'infinity' || depth === 'INFINITY') {
		// List all objects under source
		const allObjects: R2Objects[] = [];
		let cursor: string | undefined;
		do {
			const listed = await env.BUCKET.list({ prefix: sourcePrefix, cursor });
			allObjects.push(listed);
			cursor = listed.truncated ? listed.cursor : undefined;
		} while (cursor);

		// Copy each object to destination
		for (const list of allObjects) {
			for (const obj of list.objects) {
				// Skip the directory placeholder itself (we already created it)
				if (obj.key === sourcePrefix || obj.key === sourcePath) continue;

				// Calculate new key: replace source prefix with destination prefix
				const relativePath = obj.key.slice(sourcePrefix.length);
				const newKey = destPrefix + relativePath;

				// Get and put the object
				const sourceObj = await env.BUCKET.get(obj.key);
				if (sourceObj) {
					await env.BUCKET.put(newKey, sourceObj.body, { httpMetadata: sourceObj.httpMetadata });
				}
			}
		}

		// If MOVE, delete all source objects
		if (isMove) {
			for (const list of allObjects) {
				for (const obj of list.objects) {
					await env.BUCKET.delete(obj.key);
				}
			}
			// Delete source directory placeholder if it exists
			await env.BUCKET.delete(sourcePrefix);
			await env.BUCKET.delete(sourcePath);
		}
	}

	if (env.DB) await copyProperties(env.DB, sourcePath, destinationPath, depth.toLowerCase() === 'infinity', isMove);
	console.log(`${request.method} collection: ${sourcePath} -> ${destinationPath}`);
	logWriteOperation(request.method, sourcePath, {
		sourcePath,
		destPath: destinationPath,
		result: 'SUCCESS'
	});

	const statusCode = destinationExists ? 204 : 201;
	const response = createResponse(null, { status: statusCode }, request);
	logHttpInteraction(request, response, `${request.method} collection SUCCESS: ${sourcePath} -> ${destinationPath}`);
	return response;
}

/**
 * Delete a collection and all its contents.
 */
async function deleteCollection(prefix: string, bucket: R2Bucket): Promise<void> {
	const allObjects: R2Objects[] = [];
	let cursor: string | undefined;
	do {
		const listed = await bucket.list({ prefix, cursor });
		allObjects.push(listed);
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);

	for (const list of allObjects) {
		for (const obj of list.objects) {
			await bucket.delete(obj.key);
		}
	}
}

export class WebDAVDelegateImpl implements WebDAVDelegate {
	env: Env;
	constructor() {
		this.env = {} as Env;
	}
	init(env: Env) {
		this.env = env;
	}

	async onGet(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let path = normalizePath(url.pathname);

		// GET/HEAD download or metadata retrieval
		const obj = await this.env.BUCKET.get(path);

		// Early return for non-existent resources (but still check If-Match)
		if (!obj) {
			const ifMatch = request.headers.get('If-Match');
			if (ifMatch === '*') {
				return createResponse('Precondition Failed', { status: 412 }, request);
			}

			if (request.method === 'HEAD') {
				const resource = await getResourceInfo(path, this.env.BUCKET);
				if (resource?.isCollection) {
					return createResponse(null, {
						status: 200,
						headers: {
							'Content-Type': resource.contentType || 'httpd/unix-directory',
							'Content-Length': '0',
							'Last-Modified': resource.updated.toUTCString(),
							'Accept-Ranges': 'bytes'
						}
					}, request);
				}
			}

			return createResponse('Not Found', { status: 404 }, request);
		}

		const contentType = obj.httpMetadata?.contentType || 'application/octet-stream';
		const size = obj.size;
		const lastModified = obj.uploaded.toUTCString();

		// Use R2's native etag (MD5 of content for single-part uploads)
		const etag = formatETag(obj.etag);

		// Check If-Match precondition
		const ifMatch = request.headers.get('If-Match');
		if (ifMatch) {
			const matchResult = validateIfMatch(ifMatch, true, etag);
			if (!matchResult.valid) {
				return createResponse('Precondition Failed', { status: matchResult.status! }, request);
			}
		}

		// Check If-None-Match precondition
		const ifNoneMatch = request.headers.get('If-None-Match');
		if (ifNoneMatch) {
			const noneMatchResult = validateIfNoneMatch(ifNoneMatch, true, etag);
			if (!noneMatchResult.valid) {
				// For GET, return 304 if If-None-Match matches
				if (request.method === 'GET') {
					return createResponse(null, {
						status: 304,
						headers: {
							'ETag': etag,
							'Last-Modified': lastModified
						}
					}, request);
				}
				return createResponse('Precondition Failed', { status: noneMatchResult.status! }, request);
			}
		}

		// Check If-Modified-Since precondition (only for GET/HEAD)
		const ifModifiedSince = request.headers.get('If-Modified-Since');
		if (ifModifiedSince && (request.method === 'GET' || request.method === 'HEAD')) {
			const requestDate = new Date(ifModifiedSince);
			const resourceDate = new Date(lastModified);
			// If resource hasn't been modified since the date, return 304
			if (resourceDate <= requestDate) {
				return createResponse(null, {
					status: 304,
					headers: {
						'ETag': etag,
						'Last-Modified': lastModified
					}
				}, request);
			}
		}

		// Check If-Unmodified-Since precondition
		const ifUnmodifiedSince = request.headers.get('If-Unmodified-Since');
		if (ifUnmodifiedSince) {
			const requestDate = new Date(ifUnmodifiedSince);
			// Invalid dates (NaN) should be ignored
			// Some timezone abbreviations like EST are problematic, so check for those
			// GMT/UTC are standard and should work
			const hasProblematicTimezone = ifUnmodifiedSince.match(/\b(EST|CST|MST|PST)\b/);
			if (!isNaN(requestDate.getTime()) && !hasProblematicTimezone) {
				const resourceDate = new Date(lastModified);
				// If resource has been modified since the date, return 412
				if (resourceDate > requestDate) {
					return createResponse('Precondition Failed', { status: 412 }, request);
				}
			}
		}

		// Handle Range requests for video/audio streaming
		// Note: HEAD requests should ignore Range header per HTTP spec
		const rangeHeader = request.method !== 'HEAD' ? request.headers.get('Range') : null;
		if (rangeHeader && size) {
			// Check If-Range header
			const ifRange = request.headers.get('If-Range');
			if (ifRange) {
				// If-Range can be an ETag or a date
				// If it starts with " or W/, it's an ETag; otherwise it's a date
				if (ifRange.startsWith('"') || ifRange.startsWith('W/')) {
					// ETag comparison
					if (ifRange !== etag) {
						// If-Range doesn't match - return full content (200)
						return createResponse(request.method === 'HEAD' ? null : obj.body, {
							status: 200,
							headers: {
								'Content-Type': contentType,
								'Content-Length': size.toString(),
								'Last-Modified': lastModified,
								'ETag': etag,
								'Accept-Ranges': 'bytes'
							}
						}, request);
					}
				} else {
					// Date comparison - compare with Last-Modified
					// Per sabre/dav test expectations:
					// If file was modified AFTER If-Range date → condition passes → return 206
					// If file was modified BEFORE If-Range date → condition fails → return 200
					const ifRangeDate = new Date(ifRange);
					const lastModDate = new Date(lastModified);
					if (lastModDate > ifRangeDate) {
						// File was modified after client's version date
						// Client has old version, return full content (200)
						return createResponse(request.method === 'HEAD' ? null : obj.body, {
							status: 200,
							headers: {
								'Content-Type': contentType,
								'Content-Length': size.toString(),
								'Last-Modified': lastModified,
								'ETag': etag,
								'Accept-Ranges': 'bytes'
							}
						}, request);
					}
					// File was modified on or before client's version date
					// Client has current version, fall through to range handling
				}
			}

			const range = parseRangeHeader(rangeHeader, size);
			if (range) {
				const { start, end } = range;
				const contentLength = end - start + 1;

				// Buffer content only for range slicing
				const content = await obj.arrayBuffer();
				const slicedContent = content.slice(start, end + 1);

				return createResponse(request.method === 'HEAD' ? null : slicedContent, {
					status: 206,
					headers: {
						'Content-Type': contentType,
						'Content-Length': contentLength.toString(),
						'Content-Range': `bytes ${start}-${end}/${size}`,
						'Last-Modified': lastModified,
						'ETag': etag,
						'Accept-Ranges': 'bytes'
					}
				}, request);
			}
			// Invalid range - return 416
			return createResponse('Requested Range Not Satisfiable', {
				status: 416,
				headers: {
					'Content-Range': `bytes */${size}`
				}
			}, request);
		}

		// Non-range request: stream for GET, null for HEAD
		const body = request.method === 'GET' ? obj.body : null;

		return createResponse(body, {
			status: 200,
			headers: {
				'Content-Type': contentType,
				'Content-Length': size.toString(),
				'Last-Modified': lastModified,
				'ETag': etag,
				'Accept-Ranges': 'bytes'
			}
		}, request);
	}

	async onPut(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let path = normalizePath(url.pathname);

		// Check if resource is locked
		const ifHeader = request.headers.get('If');
		const lockCheck = await checkPathLocked(path, this.env, ifHeader);
		if (lockCheck.locked) {
			return createResponse('Locked', { status: lockCheck.status! }, request);
		}

		// Reject requests with a Content-Range header
		if (request.headers.get('Content-Range')) {
			return createResponse('Content-Range not supported for PUT', { status: 400 }, request);
		}

		// Check X-Expected-Entity-Length (macOS Finder)
		const expectedLength = request.headers.get('X-Expected-Entity-Length');
		const contentLength = request.headers.get('Content-Length');
		let putBody: ReadableStream | ArrayBuffer | string | null = request.body;
		let bodyLengthForLog = contentLength ? parseInt(contentLength, 10) : undefined;

		if (expectedLength) {
			const expectedLengthValue = parseInt(expectedLength, 10);

			if (contentLength) {
				if (bodyLengthForLog !== expectedLengthValue) {
					return createResponse('Content length mismatch', { status: 403 }, request);
				}
			} else {
				const body = await request.arrayBuffer();
				putBody = body;
				bodyLengthForLog = body.byteLength;
				if (body.byteLength !== expectedLengthValue) {
					return createResponse('Content length mismatch', { status: 403 }, request);
				}
			}
		}

		const contentType = request.headers.get('Content-Type') || getMimeType(path);

		// Check whether the file already exists
		const existingObj = await this.env.BUCKET.get(path);
		const isUpdate = existingObj !== null;

		// Validate conditional requests
		const ifMatch = request.headers.get('If-Match');
		const ifNoneMatch = request.headers.get('If-None-Match');

		// Get ETag for existing resource using R2's native etag (no buffering needed)
		let etag = null;
		if (existingObj) {
			etag = formatETag(existingObj.etag);
		}

		const matchResult = validateIfMatch(ifMatch, isUpdate, etag || '');
		if (!matchResult.valid) {
			return createResponse('Precondition Failed', { status: matchResult.status! }, request);
		}

		const noneMatchResult = validateIfNoneMatch(ifNoneMatch, isUpdate, etag || '');
		if (!noneMatchResult.valid) {
			return createResponse('Precondition Failed', { status: noneMatchResult.status! }, request);
		}

		// Check whether the parent path exists for new files only
		if (!isUpdate) {
			const parentExists = await checkParentExists(path, this.env.BUCKET);
			if (!parentExists) {
				return createResponse('Conflict: Parent does not exist', { status: 409 }, request);
			}
		}

		// Prepare log details
		const writeInfo = [
			`PUT Operation Details:`,
			`- Target path: ${path}`,
			`- Content-Type: ${contentType}`,
			`- Content-Length: ${bodyLengthForLog ?? 'stream'} bytes`,
			`- Is update: ${isUpdate}`,
			`- Timestamp: ${new Date().toISOString()}`
		];

		console.log('PUT operation:', writeInfo.join('\n'));

		try {
			const uploaded = await this.env.BUCKET.put(path, putBody ?? '', {
				httpMetadata: { contentType }
			});

			const etag = uploaded.httpEtag || `"${uploaded.etag}"`;
			const statusCode = isUpdate ? 204 : 201;

			logWriteOperation('PUT', path, { operation: 'PUT', path, result: 'SUCCESS' });

			const response = createResponse(null, {
				status: statusCode,
				headers: { 'ETag': etag }
			}, request);
			logHttpInteraction(request, response, writeInfo.join('\n') + '\n- Result: SUCCESS');
			return response;
		} catch (error) {
			console.error('PUT operation failed:', error);
			const response = createResponse('Internal Server Error', { status: 500 }, request);
			logHttpInteraction(request, response, `FAILED: ${error}`);
			return response;
		}
	}

	async onDelete(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let path = normalizePath(url.pathname);

		// Check if resource is locked
		const ifHeader = request.headers.get('If');
		const lockCheck = await checkPathLocked(path, this.env, ifHeader, true);
		if (lockCheck.locked) {
			return createResponse('Locked', { status: lockCheck.status! }, request);
		}

		// Check whether the resource exists (file or directory)
		const resourceInfo = await getResourceInfo(path, this.env.BUCKET);
		if (!resourceInfo) {
			// Finder cleans up AppleDouble sidecar files during replace flows and expects
			// missing cleanup targets to behave like successful idempotent deletes.
			if (isMacOSWebDAVClient(request.headers.get('user-agent') || '')) {
				return createResponse(null, { status: 204 }, request);
			}
			return createResponse('Not Found', { status: 404 }, request);
		}

		// Validate the If-Match condition
		const ifMatch = request.headers.get('If-Match');
		if (ifMatch) {
			const existingObj = await this.env.BUCKET.get(path);
			// Use R2's native etag (no buffering needed)
			const etag = existingObj ? formatETag(existingObj.etag) : '';
			const matchResult = validateIfMatch(ifMatch, existingObj !== null, etag);
			if (!matchResult.valid) {
				return createResponse('Precondition Failed', { status: matchResult.status! }, request);
			}
		}

		console.log(`DELETE operation: ${path}`);

		try {
			if (resourceInfo.isCollection) {
				// Delete directory and all its contents
				await deleteCollection(ensureTrailingSlash(path), this.env.BUCKET);
			} else {
				// Delete single file
				await this.env.BUCKET.delete(path);
			}
			if (this.env.DB) await deleteProperties(this.env.DB, path, resourceInfo.isCollection);
			logWriteOperation('DELETE', path, { operation: 'DELETE', path, result: 'SUCCESS' });
			const response = createResponse(null, { status: 204 }, request);
			logHttpInteraction(request, response, 'DELETE SUCCESS');
			return response;
		} catch (error) {
			console.error('DELETE operation failed:', error);
			const response = createResponse('Internal Server Error', { status: 500 }, request);
			return response;
		}
	}

	async onMkcol(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let path = normalizePath(url.pathname);
		if (!path.endsWith('/')) path += '/';

		const lockCheck = await checkPathLocked(path, this.env, request.headers.get('If'));
		if (lockCheck.locked) return createResponse('Locked', { status: 423 }, request);

		// Extended MKCOL bodies are not supported. Inspect the stream without
		// buffering an arbitrarily large request, including when length is unknown.
		if (request.body) {
			const reader = request.body.getReader();
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					if (value.byteLength > 0) {
						void reader.cancel().catch(() => {});
						return createResponse('Unsupported Media Type', { status: 415 }, request);
					}
				}
			} finally {
				reader.releaseLock();
			}
		}

		// Check whether it already exists
		const existing = await this.env.BUCKET.get(path);
		if (existing) {
			return createResponse('Method Not Allowed: Resource already exists', { status: 405 }, request);
		}

		// Check whether a file with the same name exists
		const filePath = path.slice(0, -1); // Remove the trailing slash
		const existingFile = await this.env.BUCKET.get(filePath);
		if (existingFile) {
			return createResponse('Method Not Allowed: File with same name exists', { status: 405 }, request);
		}

		// For root-level directories, skip parent check
		const pathWithoutSlash = path.slice(0, -1);
		if (pathWithoutSlash.includes('/')) {
			// Check whether the parent path exists
			const parentExists = await checkParentExists(path, this.env.BUCKET);
			if (!parentExists) {
				return createResponse('Conflict: Parent does not exist', { status: 409 }, request);
			}
		}

		console.log(`MKCOL operation: ${path}`);

		try {
			await this.env.BUCKET.put(path, '', { httpMetadata: { contentType: 'text/directory' } });
			logWriteOperation('MKCOL', path, { operation: 'MKCOL', path, result: 'SUCCESS' });
			const response = createResponse(null, { status: 201 }, request);
			logHttpInteraction(request, response, 'MKCOL SUCCESS');
			return response;
		} catch (error) {
			console.error('MKCOL operation failed:', error);
			const response = createResponse('Internal Server Error', { status: 500 }, request);
			return response;
		}
	}

	async onMove(request: Request): Promise<Response> {
		return handleMoveOrCopy(request, this.env, true);
	}

	async onCopy(request: Request): Promise<Response> {
		return handleMoveOrCopy(request, this.env, false);
	}

	/**
	 * Handle WebDAV PROPFIND requests to retrieve resource properties.
	 * 
	 * PROPFIND is used by WebDAV clients (e.g., macOS Finder) to query metadata
	 * about files and directories, such as size, modification date, and resource type.
	 * This implementation lists the target resource and its immediate children,
	 * then formats the response as XML according to the WebDAV multistatus format.
	 * 
	 * @param request - The incoming WebDAV PROPFIND request
	 * @returns A 207 Multi-Status response containing XML-formatted resource metadata
	 */
	async onPropfind(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let path = normalizePath(url.pathname);
		const depth = request.headers.get('Depth') || '1';
		let find;
		try { find = parseFind(await request.text()); } catch { return createResponse('Bad Request', { status: 400 }, request); }
		let xml = await buildPropfindResponse(path, url, this.env, depth);

		if (!xml) {
			return createResponse('Not Found', { status: 404 }, request);
		}

		xml = await enrichResponse(xml, find, this.env.DB);
		// PROPFIND returns 207 Multi-Status
		return createResponse(xml, {
			status: 207,
			headers: {
				'Content-Type': 'application/xml; charset=utf-8',
				'DAV': '1, 2'
			}
		}, request);
	}

	async onOptions(_request: Request): Promise<Response> {
		const response = new Response(null, {
			status: 200,
			headers: {
				'Allow': 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK',
				'DAV': '1, 2',
				'Ms-Author-Via': 'DAV'
			}
		});
		addMacOSCompatibilityHeaders(response.headers);
		return response;
	}

	async onProppatch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path = normalizePath(url.pathname);

		// Check if resource is locked
		const ifHeader = request.headers.get('If');
		const lockCheck = await checkPathLocked(path, this.env, ifHeader);
		if (lockCheck.locked) {
			return createResponse('Locked', { status: lockCheck.status! }, request);
		}

		// Verify the resource exists
		const resource = await getResourceInfo(path, this.env.BUCKET);
		if (!resource) {
			return createResponse('Not Found', { status: 404 }, request);
		}

		if (!this.env.DB) return createResponse('Property database is not configured', { status: 503 }, request);
		let changes;
		try { changes = parsePatch(await request.text()); } catch { return createResponse('Bad Request', { status: 400 }, request); }
		const protectedChange = changes.some(({ property }) => property.namespace === 'DAV:');
		if (!protectedChange) await applyChanges(this.env.DB, path, changes);
		const statuses = changes.map(({ property }) => {
			const status = protectedChange ? (property.namespace === 'DAV:' ? '403 Forbidden' : '424 Failed Dependency') : '200 OK';
			return `<D:propstat><D:prop>${emptyProperty(property)}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`;
		}).join('');
		const href = ('/' + path).split('/').map(s => s ? encodeURIComponent(s) : s).join('/');
		const xml = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escapeXml(href)}</D:href>${statuses}</D:response></D:multistatus>`;
		return createResponse(xml, { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8', DAV: '1, 2' } }, request);
	}

	async onLock(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let path = normalizePath(url.pathname);

		// Check if resource exists
		const existingObj = await this.env.BUCKET.get(path);

		// Parse lock request body
		const body = await request.text();
		const lockOptions = parseLockRequest(body);

		// Check Depth header (default to 0 for existing resources, infinity for collections)
		const depthHeader = request.headers.get('Depth');
		if (depthHeader) {
			lockOptions.depth = depthHeader === '0' ? '0' : 'infinity';
		}

		const tokens = lockTokens(request.headers.get('If'));
		const refreshing = body.trim() === '' && tokens.length > 0;
		const timeoutHeader = request.headers.get('Timeout') || '';
		const seconds = timeoutHeader.match(/(?:^|,)\s*Second-(\d+)/i);
		if (seconds) lockOptions.timeout = Math.max(1, Math.min(3600, Number(seconds[1])));
		const lock = refreshing
			? await this.env.LOCK_MANAGER.refresh(path, tokens, lockOptions.timeout)
			: await this.env.LOCK_MANAGER.acquire(path, lockOptions);
		if (!lock) return createResponse('Locked', { status: 423 }, request);

		console.log(`LOCK operation: ${path} (token: ${lock.token})`);
		logWriteOperation('LOCK', path, { operation: 'LOCK', path, token: lock.token, result: 'SUCCESS' });

		const rootResource = refreshing ? await getResourceInfo(lock.path, this.env.BUCKET) : null;
		let lockRoot = refreshing ? '/' + lock.path.split('/').map(encodeURIComponent).join('/') : url.pathname;
		if (rootResource?.isCollection && !lockRoot.endsWith('/')) lockRoot += '/';
		const response = createResponse(generateLockResponse(lock, lockRoot), {
			status: refreshing || existingObj ? 200 : 201,
			headers: {
				'Content-Type': 'application/xml; charset=utf-8',
				'Lock-Token': `<${lock.token}>`
			}
		}, request);

		logHttpInteraction(request, response, `LOCK SUCCESS: ${lock.token}`);
		return response;
	}

	async onUnlock(request: Request): Promise<Response> {
		const url = new URL(request.url);
		let path = normalizePath(url.pathname);

		// Parse Lock-Token header
		const lockTokenHeader = request.headers.get('Lock-Token');
		if (!lockTokenHeader) {
			return createResponse('Bad Request: Missing Lock-Token header', { status: 400 }, request);
		}

		// Extract token from header: <opaquelocktoken:xxx>
		const tokenMatch = lockTokenHeader.match(/<(opaquelocktoken:[^>]+)>/i);
		if (!tokenMatch) {
			return createResponse('Bad Request: Invalid Lock-Token format', { status: 400 }, request);
		}
		const token = tokenMatch[1];

		if (!await this.env.LOCK_MANAGER.release(path, token)) {
			return createResponse('Forbidden: Lock token does not match', { status: 403 }, request);
		}

		console.log(`UNLOCK operation: ${path} (token: ${token})`);
		logWriteOperation('UNLOCK', path, { operation: 'UNLOCK', path, token, result: 'SUCCESS' });

		const response = createResponse(null, { status: 204 }, request);
		logHttpInteraction(request, response, 'UNLOCK SUCCESS');
		return response;
	}
}

async function buildPropfindResponse(
	path: string,
	url: URL,
	env: Env,
	depth: string
): Promise<string | null> {
	const responses: string[] = [];
	const resource = await getResourceInfo(path, env.BUCKET);

	// If the resource doesn't exist but the parent collection does, return 404.
	// If the parent doesn't exist either, return an empty multistatus.
	if (!resource) {
		// Check if parent exists
		const parentPath = path.includes('/') ? path.split('/').slice(0, -1).join('/') : '';
		const parentResource = await getResourceInfo(parentPath, env.BUCKET);
		if (parentResource && parentResource.isCollection) {
			// Parent exists but this resource doesn't - return null to trigger 404
			return null;
		}
		// For non-existent paths without existing parent, return empty multistatus
		return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
</D:multistatus>`;
	}

	// Use decoded path for href (will be encoded in renderResponse)
	const requestHref = '/' + path;
	const selfHref = resource.isCollection && !requestHref.endsWith('/') ? `${requestHref}/` : requestHref;
	const selfMeta: ObjectMetadata = {
		size: resource.isCollection ? 0 : resource.size,
		etag: resource.etag,
		httpMetadata: {
			updated: resource.updated,
			contentType: resource.contentType
		}
	};

	responses.push(renderResponse(selfHref, selfMeta, resource.isCollection));

	if (!resource.isCollection || depth === '0') {
		return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  ${responses.join('\n')}
</D:multistatus>`;
	}

	const collectionPrefix = ensureTrailingSlash(resource.path);
	const list = await env.BUCKET.list({ prefix: collectionPrefix, delimiter: '/' });
	const seenHrefs = new Set<string>([selfHref]);

	// Render child files
	for (const obj of list.objects || []) {
		// Skip the directory itself (it's already added above)
		if (obj.key === resource.path || obj.key === collectionPrefix || obj.key.endsWith('/')) {
			continue;
		}

		const relativePath = obj.key.slice(collectionPrefix.length);
		// Only include immediate children (no nested slashes)
		if (!relativePath.includes('/')) {
			const href = `${selfHref}${relativePath}`;
			if (seenHrefs.has(href)) continue;
			seenHrefs.add(href);
			const objMeta: ObjectMetadata = {
				size: obj.size,
				etag: obj.etag,
				httpMetadata: {
					updated: obj.uploaded,
					contentType: obj.httpMetadata?.contentType
				}
			};
			responses.push(renderResponse(href, objMeta, false));
		}
	}

	// Render child directories
	for (const childPrefix of list.delimitedPrefixes || []) {
		const relativePath = childPrefix.slice(collectionPrefix.length);
		const href = `${selfHref}${relativePath}`;
		if (seenHrefs.has(href)) continue;
		seenHrefs.add(href);
		const dirMeta: ObjectMetadata = { size: 0, httpMetadata: { updated: new Date() } };
		responses.push(renderResponse(href, dirMeta, true));
	}

	return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  ${responses.join('\n')}
</D:multistatus>`;
}

function renderResponse(href: string, obj: ObjectMetadata, isCollection: boolean): string {
	const lastmod = obj.httpMetadata.updated.toUTCString();
	const size = obj.size || 0;
	const contentType = obj.httpMetadata.contentType || (isCollection ? 'httpd/unix-directory' : getMimeType(href));
	const displayName = href.split('/').filter(p => p).pop() || '/';

	// URL-encode the href path per RFC 4918
	const encodedHref = href.split('/').map(segment => {
		if (!segment) return segment;
		return encodeURIComponent(segment);
	}).join('/');

	// ETag is "hexstring" — only &, <, > need escaping in element content; " does not.
	const etagXml = (!isCollection && obj.etag)
		? `\n        <D:getetag>${formatETag(obj.etag)}</D:getetag>`
		: '';

	return `<D:response>
    <D:href>${escapeXml(encodedHref)}</D:href>
    <D:propstat>
      <D:prop>
        <D:getlastmodified>${lastmod}</D:getlastmodified>
        <D:getcontentlength>${size}</D:getcontentlength>
        <D:resourcetype>${isCollection ? '<D:collection/>' : ''}</D:resourcetype>
        <D:getcontenttype>${escapeXml(contentType)}</D:getcontenttype>
        <D:displayname>${escapeXml(displayName)}</D:displayname>${etagXml}
        <D:supportedlock>
          <D:lockentry>
            <D:lockscope><D:exclusive/></D:lockscope>
            <D:locktype><D:write/></D:locktype>
          </D:lockentry>
          <D:lockentry>
            <D:lockscope><D:shared/></D:lockscope>
            <D:locktype><D:write/></D:locktype>
          </D:lockentry>
        </D:supportedlock>
        <D:lockdiscovery/>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}
