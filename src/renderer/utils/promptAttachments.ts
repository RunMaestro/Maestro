/**
 * Files a user attaches to a wizard message: how a picked, pasted or dropped
 * `File` becomes something the model can read, and how it is written into the
 * prompt text.
 *
 * Both wizards send each turn as ONE prompt to a fresh batch-mode spawn, with
 * the whole conversation replayed as text. So a text file is INLINED as a
 * fenced block rather than passed as a path:
 *
 * - It survives every later turn (and the onboarding wizard's plan generation,
 *   which replays the same history) without the agent having to re-read it.
 * - It reaches an agent on an SSH remote, where a local path names nothing.
 * - It does not depend on the agent being allowed to read outside its folder.
 *
 * What cannot be inlined (a PDF, an archive, a text file past the size cap, an
 * image the provider cannot take) is passed as its absolute path for a LOCAL
 * agent to open with its own tools, the way the main composer @-mentions a
 * dropped file. For a remote agent there is no such fallback, so it is refused
 * with a reason the UI shows.
 *
 * Images go to the provider natively (the `images` spawn field, which the main
 * process already delivers for local and SSH agents alike), so only their name
 * is kept on the message: data URLs stay out of the persisted wizard state.
 */

import { formatSize } from '../../shared/formatters';
import { getFileExtension } from '../../shared/fileCategories';
import { markdownFenceFor } from '../../shared/stringUtils';

/** Largest text file inlined into a prompt. Every later turn replays it. */
export const MAX_INLINE_ATTACHMENT_BYTES = 100 * 1024;

/**
 * The image formats a provider takes natively (the Messages API's
 * `media_type` set). Any other image would fail the whole send with a 400, so
 * it is handled like any other file instead.
 */
const NATIVE_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
	'image/jpeg',
	'image/png',
	'image/gif',
	'image/webp',
]);

/** What a sent message remembers about one attachment. */
export type PromptAttachment =
	| { kind: 'text'; name: string; content: string }
	| { kind: 'path'; name: string; path: string }
	| { kind: 'image'; name: string };

/** A file read for attaching: what will be sent, plus what the chip shows. */
export type LoadedPromptAttachment = PromptAttachment & {
	/** Bytes on disk, for the chip. */
	size: number;
	/** Image payload; present only on `kind: 'image'`. */
	dataUrl?: string;
};

/** An attachment staged in a composer, not yet sent. */
export type StagedPromptAttachment = LoadedPromptAttachment & { id: string };

export type ReadPromptAttachmentResult =
	| { ok: true; attachment: LoadedPromptAttachment }
	| { ok: false; reason: string };

export interface ReadPromptAttachmentOptions {
	/** The agent runs on an SSH remote: a local path is useless to it. */
	remote: boolean;
	/** The provider takes images natively (`supportsImageInput`). */
	canAttachImages: boolean;
}

function readWithFileReader<T extends string | ArrayBuffer>(
	file: Blob,
	mode: 'dataUrl' | 'arrayBuffer'
): Promise<T> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as T);
		reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
		if (mode === 'dataUrl') reader.readAsDataURL(file);
		else reader.readAsArrayBuffer(file);
	});
}

/**
 * The bytes as UTF-8 text, or null when they are not text: invalid UTF-8, or a
 * NUL byte (which valid UTF-8 allows but no text file the agent should read
 * contains).
 */
export function decodeAttachmentText(bytes: ArrayBuffer): string | null {
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
	if (text.includes('\u0000')) return null;
	return text.replace(/^\uFEFF/, '');
}

function localPathOf(file: File): string {
	// Electron resolves a File to its path; the browser build has no path at all.
	return window.maestro?.fs?.getPathForFile?.(file) || '';
}

/**
 * Turn one picked, pasted or dropped file into a staged attachment, or the
 * reason it cannot be sent to this agent.
 */
export async function readPromptAttachment(
	file: File,
	{ remote, canAttachImages }: ReadPromptAttachmentOptions
): Promise<ReadPromptAttachmentResult> {
	const name = file.name || 'attachment';
	const size = file.size;
	// An SVG is XML text: it is inlined like any other text file.
	const isImage = file.type.startsWith('image/') && file.type !== 'image/svg+xml';

	if (isImage && canAttachImages && NATIVE_IMAGE_MEDIA_TYPES.has(file.type)) {
		const dataUrl = await readWithFileReader<string>(file, 'dataUrl');
		return { ok: true, attachment: { kind: 'image', name, size, dataUrl } };
	}

	if (!isImage && size <= MAX_INLINE_ATTACHMENT_BYTES) {
		const text = decodeAttachmentText(await readWithFileReader<ArrayBuffer>(file, 'arrayBuffer'));
		if (text !== null) {
			return { ok: true, attachment: { kind: 'text', name, size, content: text } };
		}
	}

	const why = isImage
		? canAttachImages
			? 'only PNG, JPEG, GIF and WebP images go to the provider as images'
			: 'this provider does not take images'
		: size > MAX_INLINE_ATTACHMENT_BYTES
			? `it is larger than ${formatSize(MAX_INLINE_ATTACHMENT_BYTES)}`
			: 'it is not a text file';

	if (remote) {
		return {
			ok: false,
			reason: `${name} was not attached: ${why}, and the agent runs on a remote host that cannot read files from this computer.`,
		};
	}

	const path = localPathOf(file);
	if (!path) {
		return {
			ok: false,
			reason: `${name} was not attached: ${why}, and this window cannot tell where the file is on disk.`,
		};
	}
	return { ok: true, attachment: { kind: 'path', name, size, path } };
}

/** Two staged attachments carry the same thing (the same file staged twice). */
export function isSamePromptAttachment(
	a: LoadedPromptAttachment,
	b: LoadedPromptAttachment
): boolean {
	if (a.kind !== b.kind || a.name !== b.name) return false;
	if (a.kind === 'text' && b.kind === 'text') return a.content === b.content;
	if (a.kind === 'path' && b.kind === 'path') return a.path === b.path;
	return a.dataUrl === b.dataUrl;
}

/** The part of a staged attachment a sent message keeps. */
export function toPromptAttachment(staged: StagedPromptAttachment): PromptAttachment {
	switch (staged.kind) {
		case 'text':
			return { kind: 'text', name: staged.name, content: staged.content };
		case 'path':
			return { kind: 'path', name: staged.name, path: staged.path };
		case 'image':
			return { kind: 'image', name: staged.name };
	}
}

function formatAttachmentBlock(attachment: PromptAttachment): string {
	switch (attachment.kind) {
		case 'text': {
			const body = attachment.content.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
			const fence = markdownFenceFor(body);
			return `Attached file \`${attachment.name}\`:\n${fence}${getFileExtension(attachment.name)}\n${body}\n${fence}`;
		}
		case 'path':
			return `Attached file \`${attachment.name}\` (read it from disk): ${attachment.path}`;
		case 'image':
			return `Attached image \`${attachment.name}\` (sent to you as an image with this message).`;
	}
}

/**
 * A message's text as the model reads it: what the user typed, then each
 * attachment. Returns the text untouched when there is nothing attached.
 */
export function messageWithAttachments(
	text: string,
	attachments?: readonly PromptAttachment[]
): string {
	if (!attachments || attachments.length === 0) return text;
	return [text.trim(), ...attachments.map(formatAttachmentBlock)].filter(Boolean).join('\n\n');
}
