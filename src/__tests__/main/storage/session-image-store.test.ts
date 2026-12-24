import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	configureImageStore,
	storeInlineImage,
	resolveToDataUrl,
	resolveToDataUrlSync,
	resolveToBytesSync,
	resolveToFilePath,
	isImageRef,
	isInlineImageDataUrl,
	relocateSessionImages,
	getImageDir,
	IMAGE_REF_PREFIX,
	parseThumbnailRequest,
	__resetImageStoreCacheForTests,
} from '../../../main/storage/session-image-store';
import { MAX_THUMB_DIMENSION, sessionImageThumbnailSrc } from '../../../shared/sessionImageRefs';

// Deterministic sample images (bytes need not be valid PNGs - the store is
// content-addressed by raw bytes).
const dataUrl = (payload: string, mime = 'image/png') =>
	`data:${mime};base64,${Buffer.from(payload).toString('base64')}`;

const IMG_A = dataUrl('image-bytes-A');
const IMG_B = dataUrl('image-bytes-B');

describe('session-image-store', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-img-test-'));
		configureImageStore(tmpDir);
	});

	afterEach(() => {
		__resetImageStoreCacheForTests();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	// Regression guard: relocated images render as `<img src="maestro-image://...">`,
	// which the renderer's Content-Security-Policy must explicitly allow in
	// img-src. Omitting it silently blocks every historical image (they show as
	// broken placeholders) even though the bytes are safe on disk - the exact bug
	// that shipped when the CSP wasn't updated alongside the store. `data:` alone
	// is NOT enough once images are refs.
	describe('renderer CSP allows the image scheme', () => {
		it('has maestro-image: in img-src', () => {
			const html = fs.readFileSync(path.resolve('src/renderer/index.html'), 'utf-8');
			const imgSrc = html.match(/img-src([^;"]*)/)?.[1] ?? '';
			expect(imgSrc).toContain('maestro-image:');
		});
	});

	describe('predicates', () => {
		it('recognizes data URLs and refs', () => {
			expect(isInlineImageDataUrl(IMG_A)).toBe(true);
			expect(isInlineImageDataUrl('maestro-image://store/abc.png')).toBe(false);
			expect(isImageRef(`${IMAGE_REF_PREFIX}abc.png`)).toBe(true);
			expect(isImageRef(IMG_A)).toBe(false);
			expect(isImageRef('/some/path.png')).toBe(false);
		});
	});

	describe('storeInlineImage', () => {
		it('stores a data URL as a content-addressed file and returns a ref', async () => {
			const ref = await storeInlineImage(IMG_A);
			expect(ref.startsWith(IMAGE_REF_PREFIX)).toBe(true);
			expect(ref).toMatch(/^maestro-image:\/\/store\/[0-9a-f]{64}\.png$/);
			const filePath = resolveToFilePath(ref)!;
			expect(fs.existsSync(filePath)).toBe(true);
			expect(fs.readFileSync(filePath).toString()).toBe('image-bytes-A');
		});

		it('parses the header without scanning the payload', async () => {
			// The payload is taken by slicing rather than by a `(.+)` capture group,
			// so a multi-megabyte paste costs a header match instead of a full-string
			// scan + copy. Line-wrapped base64 now parses too (the old `.` could not
			// cross a newline); Buffer.from ignores the whitespace either way.
			const payload = Buffer.from('image-bytes-A').toString('base64');
			const wrapped = `data:image/png;base64,${payload.slice(0, 4)}\n${payload.slice(4)}`;
			const ref = await storeInlineImage(wrapped);
			expect(ref).toMatch(/^maestro-image:\/\/store\/[0-9a-f]{64}\.png$/);
			expect(fs.readFileSync(resolveToFilePath(ref)!).toString()).toBe('image-bytes-A');
		});

		it('leaves a header-only data URL alone rather than storing empty bytes', async () => {
			expect(await storeInlineImage('data:image/png;base64,')).toBe('data:image/png;base64,');
		});

		it('dedupes identical bytes to the same ref (content addressing)', async () => {
			const ref1 = await storeInlineImage(IMG_A);
			const ref2 = await storeInlineImage(dataUrl('image-bytes-A'));
			expect(ref1).toBe(ref2);
			const files = fs.readdirSync(getImageDir());
			expect(files).toHaveLength(1);
		});

		it('gives different bytes different refs', async () => {
			const ref1 = await storeInlineImage(IMG_A);
			const ref2 = await storeInlineImage(IMG_B);
			expect(ref1).not.toBe(ref2);
			expect(fs.readdirSync(getImageDir())).toHaveLength(2);
		});

		it('passes through values that are not inline data URLs', async () => {
			const ref = `${IMAGE_REF_PREFIX}deadbeef.png`;
			expect(await storeInlineImage(ref)).toBe(ref);
			expect(await storeInlineImage('/tmp/foo.png')).toBe('/tmp/foo.png');
		});

		it('maps jpeg media type to a jpeg extension', async () => {
			const ref = await storeInlineImage(dataUrl('jpeg-bytes', 'image/jpeg'));
			expect(ref).toMatch(/\.jpeg$/);
		});
	});

	describe('resolve', () => {
		it('round-trips a ref back to a data URL (async + sync)', async () => {
			const ref = await storeInlineImage(IMG_A);
			expect(await resolveToDataUrl(ref)).toBe(IMG_A);
			expect(resolveToDataUrlSync(ref)).toBe(IMG_A);
		});

		it('passes through data URLs unchanged', async () => {
			expect(await resolveToDataUrl(IMG_A)).toBe(IMG_A);
			expect(resolveToDataUrlSync(IMG_A)).toBe(IMG_A);
			expect(resolveToBytesSync(IMG_A)?.buffer.toString()).toBe('image-bytes-A');
		});

		it('returns null for a missing ref', async () => {
			const missing = `${IMAGE_REF_PREFIX}${'a'.repeat(64)}.png`;
			expect(await resolveToDataUrl(missing)).toBeNull();
			expect(resolveToDataUrlSync(missing)).toBeNull();
			expect(resolveToBytesSync(missing)).toBeNull();
		});
	});

	describe('resolveToFilePath (traversal guard)', () => {
		it('rejects anything but a lowercase-hex sha + known image ext', () => {
			expect(resolveToFilePath(`${IMAGE_REF_PREFIX}../../etc/passwd`)).toBeNull();
			expect(resolveToFilePath(`${IMAGE_REF_PREFIX}NOTHEX.png`)).toBeNull();
			expect(resolveToFilePath(`${IMAGE_REF_PREFIX}abc.exe`)).toBeNull();
			expect(resolveToFilePath(IMG_A)).toBeNull();
			expect(resolveToFilePath(`${IMAGE_REF_PREFIX}${'a'.repeat(64)}.png`)).not.toBeNull();
		});

		it('ignores a thumbnail query and still resolves to the original file', () => {
			const bare = `${IMAGE_REF_PREFIX}${'a'.repeat(64)}.png`;
			// A `?tw=&th=` query selects a rendition, not a different source, so the
			// export / clipboard / lightbox paths must land on the same bytes.
			expect(resolveToFilePath(`${bare}?tw=400&th=160`)).toBe(resolveToFilePath(bare));
			expect(resolveToFilePath(`${bare}#frag`)).toBe(resolveToFilePath(bare));
		});

		it('does not let a query smuggle a traversal past the basename guard', () => {
			expect(resolveToFilePath(`${IMAGE_REF_PREFIX}../../etc/passwd?tw=1&th=1`)).toBeNull();
			expect(resolveToFilePath(`${IMAGE_REF_PREFIX}abc.exe?tw=1&th=1`)).toBeNull();
		});
	});

	describe('parseThumbnailRequest', () => {
		const bare = `${IMAGE_REF_PREFIX}${'a'.repeat(64)}.png`;

		it('returns null for a bare ref so the original bytes are always served', () => {
			expect(parseThumbnailRequest(bare)).toBeNull();
		});

		it('reads the requested box', () => {
			expect(parseThumbnailRequest(`${bare}?tw=400&th=160`)).toEqual({
				maxWidth: 400,
				maxHeight: 160,
			});
		});

		it('clamps an oversized box and rejects nonsense', () => {
			expect(parseThumbnailRequest(`${bare}?tw=99999&th=99999`)).toEqual({
				maxWidth: MAX_THUMB_DIMENSION,
				maxHeight: MAX_THUMB_DIMENSION,
			});
			expect(parseThumbnailRequest(`${bare}?tw=0&th=160`)).toBeNull();
			expect(parseThumbnailRequest(`${bare}?tw=-5&th=160`)).toBeNull();
			expect(parseThumbnailRequest(`${bare}?tw=abc&th=160`)).toBeNull();
			expect(parseThumbnailRequest(`${bare}?th=160`)).toBeNull();
		});
	});

	describe('sessionImageThumbnailSrc', () => {
		const bare = `${IMAGE_REF_PREFIX}${'a'.repeat(64)}.png`;

		it('round-trips through parseThumbnailRequest', () => {
			expect(parseThumbnailRequest(sessionImageThumbnailSrc(bare, 400, 160))).toEqual({
				maxWidth: 400,
				maxHeight: 160,
			});
		});

		it('leaves non-refs untouched so a mixed images array is safe to map', () => {
			expect(sessionImageThumbnailSrc(IMG_A, 400, 160)).toBe(IMG_A);
			expect(sessionImageThumbnailSrc('https://example.com/a.png', 400, 160)).toBe(
				'https://example.com/a.png'
			);
		});

		it('clamps the requested box to the maximum', () => {
			expect(parseThumbnailRequest(sessionImageThumbnailSrc(bare, 99999, 99999))).toEqual({
				maxWidth: MAX_THUMB_DIMENSION,
				maxHeight: MAX_THUMB_DIMENSION,
			});
		});
	});

	describe('relocateSessionImages', () => {
		it('relocates inline images in logs, staged, and queue; leaves refs alone; is idempotent', async () => {
			const sessions = [
				{
					id: 's1',
					aiTabs: [
						{
							id: 't1',
							logs: [
								{ id: 'l1', text: 'hi', images: [IMG_A] },
								{ id: 'l2', text: 'no images' },
							],
							stagedImages: [IMG_B],
						},
					],
					executionQueue: [{ id: 'q1', images: [IMG_A] }],
				},
			];

			const first = await relocateSessionImages(sessions);
			// IMG_A appears twice but dedupes to one file; relocated counts each swap.
			expect(first.relocated).toBe(3);
			const log0Images = (first.sessions[0] as any).aiTabs[0].logs[0].images as string[];
			expect(isImageRef(log0Images[0])).toBe(true);
			expect(isImageRef((first.sessions[0] as any).aiTabs[0].stagedImages[0])).toBe(true);
			expect(isImageRef((first.sessions[0] as any).executionQueue[0].images[0])).toBe(true);
			// Only two distinct images -> two files on disk.
			expect(fs.readdirSync(getImageDir())).toHaveLength(2);

			// Second pass over the already-relocated tree does nothing and is
			// reference-stable (no needless re-clone / re-write).
			const second = await relocateSessionImages(first.sessions);
			expect(second.relocated).toBe(0);
			expect(second.sessions[0]).toBe(first.sessions[0]);
		});

		it('relocates images in closed AI tabs and leaves other closed entries alone', async () => {
			const terminal = { type: 'terminal', tab: { id: 'term' }, unifiedIndex: 0, closedAt: 1 };
			const sessions = [
				{
					id: 's1',
					unifiedClosedTabHistory: [
						{
							type: 'ai',
							tab: {
								id: 'closed',
								logs: [{ id: 'l1', images: [IMG_A] }],
								stagedImages: [IMG_B],
							},
							unifiedIndex: 0,
							closedAt: 1,
						},
						terminal,
					],
				},
			];

			const result = await relocateSessionImages(sessions);
			expect(result.relocated).toBe(2);
			const closed = (result.sessions[0] as any).unifiedClosedTabHistory;
			expect(isImageRef(closed[0].tab.logs[0].images[0])).toBe(true);
			expect(isImageRef(closed[0].tab.stagedImages[0])).toBe(true);
			expect(closed[1]).toBe(terminal);

			const again = await relocateSessionImages(result.sessions);
			expect(again.sessions[0]).toBe(result.sessions[0]);
		});

		it('relocates images on a closed tab kept for its queued messages', async () => {
			const parked = { id: 't', logs: [{ id: 'l', images: [IMG_A] }], stagedImages: [IMG_B] };
			const result = await relocateSessionImages([
				{ id: 's', aiTabs: [], orphanedThinkingTabs: [parked] },
			]);
			expect(result.relocated).toBe(2);
			const [tab] = result.sessions[0].orphanedThinkingTabs;
			expect(isImageRef(tab.logs[0].images[0])).toBe(true);
			expect(isImageRef(tab.stagedImages[0])).toBe(true);
		});

		it('leaves a session object untouched (same reference) when it has no inline images', async () => {
			const clean = { id: 's', aiTabs: [{ id: 't', logs: [{ id: 'l', text: 'x' }] }] };
			const result = await relocateSessionImages([clean]);
			expect(result.relocated).toBe(0);
			expect(result.sessions[0]).toBe(clean);
		});

		it('relocates inline Design Mode chip screenshots and keeps the rest of each chip', async () => {
			const storedRef = await storeInlineImage(IMG_B);
			const inlineChip = {
				id: 'p1',
				kind: 'element',
				label: 'button.cta "Sign up"',
				url: 'https://example.com/',
				note: 'make it bigger',
				text: 'selector + styles + html',
				screenshot: IMG_A,
				createdAt: 1,
			};
			const noShotChip = { ...inlineChip, id: 'p2', kind: 'region', screenshot: null };
			const refChip = { ...inlineChip, id: 'p3', screenshot: storedRef };
			const sessions = [
				{
					id: 's1',
					aiTabs: [
						{
							id: 't1',
							logs: [],
							stagedImages: [IMG_A],
							stagedDesignPicks: [inlineChip, noShotChip, refChip],
						},
					],
				},
			];

			const first = await relocateSessionImages(sessions);
			// The staged image and the chip screenshot are swaps; null and a ref are not.
			expect(first.relocated).toBe(2);
			const tab = (first.sessions[0] as any).aiTabs[0];
			const picks = tab.stagedDesignPicks;
			expect(isImageRef(picks[0].screenshot)).toBe(true);
			expect(picks[0]).toEqual({ ...inlineChip, screenshot: picks[0].screenshot });
			// Same bytes as the staged image, so both point at one content-addressed file.
			expect(picks[0].screenshot).toBe(tab.stagedImages[0]);
			expect(fs.readdirSync(getImageDir())).toHaveLength(2);
			expect(await resolveToDataUrl(picks[0].screenshot)).toBe(IMG_A);
			// Chips with nothing to move come back by reference, in their order.
			expect(picks[1]).toBe(noShotChip);
			expect(picks[2]).toBe(refChip);
			// The input tree is never mutated.
			expect(inlineChip.screenshot).toBe(IMG_A);

			const second = await relocateSessionImages(first.sessions);
			expect(second.relocated).toBe(0);
			expect(second.sessions[0]).toBe(first.sessions[0]);
		});

		it('leaves a session untouched (same reference) when its chips hold no inline screenshot', async () => {
			const storedRef = await storeInlineImage(IMG_A);
			const picks = [null, { id: 'p1', screenshot: null }, { id: 'p2', screenshot: storedRef }];
			const session = {
				id: 's',
				aiTabs: [{ id: 't', logs: [], stagedImages: [], stagedDesignPicks: picks }],
			};
			const result = await relocateSessionImages([session]);
			expect(result.relocated).toBe(0);
			expect(result.sessions[0]).toBe(session);
		});
	});
});
