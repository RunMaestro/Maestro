import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	MAX_INLINE_ATTACHMENT_BYTES,
	decodeAttachmentText,
	isSamePromptAttachment,
	messageWithAttachments,
	readPromptAttachment,
	toPromptAttachment,
} from '../../../renderer/utils/promptAttachments';

function fileWithPath(parts: BlobPart[], name: string, type: string, path?: string): File {
	const file = new File(parts, name, { type });
	if (path) Object.defineProperty(file, 'path', { value: path });
	return file;
}

const local = { remote: false, canAttachImages: true };
const remote = { remote: true, canAttachImages: true };

describe('promptAttachments', () => {
	afterEach(() => {
		vi.mocked(window.maestro.fs.getPathForFile).mockClear();
	});

	describe('readPromptAttachment', () => {
		it('inlines a text file, locally and on a remote host alike', async () => {
			for (const options of [local, remote]) {
				const result = await readPromptAttachment(
					fileWithPath(['# Spec\n'], 'spec.md', 'text/markdown'),
					options
				);
				expect(result).toEqual({
					ok: true,
					attachment: { kind: 'text', name: 'spec.md', size: 7, content: '# Spec\n' },
				});
			}
		});

		it('inlines a text file with no MIME type (most source files)', async () => {
			const result = await readPromptAttachment(
				fileWithPath(['fn main() {}'], 'main.rs', ''),
				local
			);
			expect(result.ok && result.attachment.kind).toBe('text');
		});

		it('stages an image as a data URL when the provider takes images', async () => {
			const result = await readPromptAttachment(
				fileWithPath([new Uint8Array([137, 80, 78, 71])], 'mock.png', 'image/png'),
				local
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.attachment.kind).toBe('image');
			expect(result.attachment.dataUrl).toMatch(/^data:image\/png;base64,/);
		});

		it('inlines an SVG as text rather than sending it as an image the API refuses', async () => {
			const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
			const result = await readPromptAttachment(
				fileWithPath([svg], 'logo.svg', 'image/svg+xml'),
				remote
			);
			expect(result).toEqual({
				ok: true,
				attachment: { kind: 'text', name: 'logo.svg', size: svg.length, content: svg },
			});
		});

		it('never sends an image format the provider cannot take as an image', async () => {
			const bmp = fileWithPath([new Uint8Array([66, 77, 0, 0])], 'shot.bmp', 'image/bmp', '/s.bmp');
			const asLocal = await readPromptAttachment(bmp, local);
			expect(asLocal.ok && asLocal.attachment.kind).toBe('path');

			const asRemote = await readPromptAttachment(bmp, remote);
			expect(asRemote.ok).toBe(false);
			if (asRemote.ok) return;
			expect(asRemote.reason).toContain('only PNG, JPEG, GIF and WebP');
		});

		it('passes a binary file as a path for a local agent', async () => {
			const result = await readPromptAttachment(
				fileWithPath(
					[new Uint8Array([0, 1, 2, 3])],
					'plan.pdf',
					'application/pdf',
					'/docs/plan.pdf'
				),
				local
			);
			expect(result).toEqual({
				ok: true,
				attachment: { kind: 'path', name: 'plan.pdf', size: 4, path: '/docs/plan.pdf' },
			});
		});

		it('passes an image as a path when the provider cannot take images', async () => {
			const result = await readPromptAttachment(
				fileWithPath([new Uint8Array([1])], 'mock.png', 'image/png', '/shots/mock.png'),
				{ remote: false, canAttachImages: false }
			);
			expect(result.ok && result.attachment.kind).toBe('path');
		});

		it('refuses a binary file for a remote agent, saying why', async () => {
			const result = await readPromptAttachment(
				fileWithPath([new Uint8Array([0, 1, 2])], 'plan.pdf', 'application/pdf', '/docs/plan.pdf'),
				remote
			);
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.reason).toContain('plan.pdf');
			expect(result.reason).toContain('not a text file');
			expect(result.reason).toContain('remote host');
		});

		it('refuses an oversized text file when there is no path to fall back on', async () => {
			const big = 'a'.repeat(MAX_INLINE_ATTACHMENT_BYTES + 1);
			const result = await readPromptAttachment(
				fileWithPath([big], 'huge.log', 'text/plain'),
				local
			);
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.reason).toContain('larger than');
		});
	});

	describe('decodeAttachmentText', () => {
		it('rejects invalid UTF-8 and NUL bytes, and drops a BOM', () => {
			expect(decodeAttachmentText(new Uint8Array([0xff, 0xfe, 0xfd]).buffer)).toBeNull();
			expect(decodeAttachmentText(new Uint8Array([104, 0, 105]).buffer)).toBeNull();
			expect(decodeAttachmentText(new TextEncoder().encode('\uFEFFhi').buffer)).toBe('hi');
		});
	});

	describe('messageWithAttachments', () => {
		it('returns the text untouched when nothing is attached', () => {
			expect(messageWithAttachments('Hello', undefined)).toBe('Hello');
			expect(messageWithAttachments('Hello', [])).toBe('Hello');
		});

		it('fences text so an inner fence cannot close it early', () => {
			const out = messageWithAttachments('Look', [
				{ kind: 'text', name: 'README.md', content: 'Use:\n```sh\nnpm i\n```\n' },
			]);
			expect(out).toBe('Look\n\nAttached file `README.md`:\n````md\nUse:\n```sh\nnpm i\n```\n````');
		});

		it('names paths and images, and stands alone with no typed text', () => {
			const out = messageWithAttachments('', [
				{ kind: 'path', name: 'plan.pdf', path: '/docs/plan.pdf' },
				{ kind: 'image', name: 'mock.png' },
			]);
			expect(out).toBe(
				'Attached file `plan.pdf` (read it from disk): /docs/plan.pdf\n\nAttached image `mock.png` (sent to you as an image with this message).'
			);
		});
	});

	it('keeps no image bytes on the sent message, and dedupes the same file', () => {
		const image = {
			id: 'a',
			kind: 'image' as const,
			name: 'x.png',
			size: 1,
			dataUrl: 'data:image/png;base64,AA',
		};
		expect(toPromptAttachment(image)).toEqual({ kind: 'image', name: 'x.png' });
		expect(isSamePromptAttachment(image, { ...image, id: 'b' })).toBe(true);
		expect(isSamePromptAttachment(image, { ...image, dataUrl: 'data:image/png;base64,BB' })).toBe(
			false
		);
	});
});
