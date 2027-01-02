/**
 * @file groupchat/log.ts
 * @description Pipe-delimited log format utilities for Group Chat feature.
 *
 * Log format: TIMESTAMP|FROM|CONTENT
 * - TIMESTAMP: ISO 8601 format (e.g., 2024-01-15T10:30:00.000Z)
 * - FROM: Participant name (user, moderator, or agent name)
 * - CONTENT: Message content with escaped characters
 *
 * Escaping rules (order matters for escaping: backslashes first, then pipes, then newlines):
 * - Backslashes (\) -> \\
 * - Pipes (|) -> \|
 * - Newlines (\n) -> \n
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { formatSteeredLogField, parseSteeredLogField } from '../../groupChatSteering';
import type { GroupChatMessage } from '../../group-chat-types';

export type { GroupChatMessage };

interface CachedChatLog {
	ino: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	messages: GroupChatMessage[];
}

function sameFileVersion(
	cached: Pick<CachedChatLog, 'ino' | 'mtimeNs' | 'ctimeNs' | 'size'>,
	stat: { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }
): boolean {
	return (
		cached.ino === stat.ino &&
		cached.size === stat.size &&
		cached.mtimeNs === stat.mtimeNs &&
		cached.ctimeNs === stat.ctimeNs
	);
}

const MAX_CACHED_CHAT_LOGS = 64;
const logCache = new Map<string, CachedChatLog>();

function cacheKey(logPath: string): string {
	return path.resolve(logPath);
}

function cloneMessages(messages: readonly GroupChatMessage[]): GroupChatMessage[] {
	return messages.map((msg) => ({
		...msg,
		...(msg.images ? { images: [...msg.images] } : {}),
		...(msg.steeredTo ? { steeredTo: [...msg.steeredTo] } : {}),
	}));
}

function setCachedLog(key: string, entry: CachedChatLog): void {
	// Refresh insertion order for simple LRU eviction.
	logCache.delete(key);
	logCache.set(key, entry);
	if (logCache.size > MAX_CACHED_CHAT_LOGS) {
		const oldest = logCache.keys().next().value;
		if (oldest !== undefined) logCache.delete(oldest);
	}
}

/**
 * Drop cached parsed messages for one chat log (or all logs when omitted).
 * Normal external edits are also auto-detected via stat (size + mtimeMs).
 */
export function clearLogCache(logPath?: string): void {
	if (logPath) {
		logCache.delete(cacheKey(logPath));
	} else {
		logCache.clear();
	}
}

/**
 * Escapes content for storage in the pipe-delimited log format.
 * - Backslashes are escaped as \\\\
 * - Pipes are escaped as \\|
 * - Newlines are escaped as \\n
 *
 * Order matters: escape backslashes first, then pipes, then newlines.
 *
 * @param content - Raw content to escape
 * @returns Escaped content safe for log storage
 */
export function escapeContent(content: string): string {
	return content.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, '\\n');
}

/**
 * Reverses escaping to restore original content from log format.
 *
 * Uses a single pass with alternation to correctly handle all escape sequences.
 * This prevents issues where \\n (escaped backslash + n) would be incorrectly
 * interpreted as an escaped newline.
 *
 * @param escaped - Escaped content from log
 * @returns Original unescaped content
 */
export function unescapeContent(escaped: string): string {
	// Use a single regex with alternation to handle all escapes correctly.
	// \\\\  matches escaped backslash
	// \\n   matches escaped newline
	// \\|   matches escaped pipe (note: \| in regex is just |, but \\| is backslash-pipe)
	return escaped.replace(/\\\\|\\n|\\\|/g, (match) => {
		switch (match) {
			case '\\\\':
				return '\\';
			case '\\n':
				return '\n';
			case '\\|':
				return '|';
			default:
				return match;
		}
	});
}

/**
 * Appends a message to the chat log file.
 *
 * @param logPath - Path to the log file
 * @param from - Sender name (user, moderator, or participant name)
 * @param content - Message content
 * @param readOnly - Optional flag indicating read-only mode
 * @param imageFilenames - Optional array of saved image filenames (not data URLs)
 * @param steeredTo - Optional turns a steered user message was typed into
 */
export async function appendToLog(
	logPath: string,
	from: string,
	content: string,
	readOnly?: boolean,
	imageFilenames?: string[],
	steeredTo?: string[]
): Promise<void> {
	const timestamp = new Date().toISOString();
	const escapedContent = escapeContent(content);
	// Format: TIMESTAMP|FROM|CONTENT[|readOnly][|images:file1,file2,...][|steered:name,...]
	let line = `${timestamp}|${from}|${escapedContent}`;
	if (readOnly) {
		line += '|readOnly';
	}
	if (imageFilenames && imageFilenames.length > 0) {
		line += `|images:${imageFilenames.join(',')}`;
	}
	if (steeredTo && steeredTo.length > 0) {
		line += `|${formatSteeredLogField(steeredTo)}`;
	}
	line += '\n';

	// Ensure directory exists
	await fs.mkdir(path.dirname(logPath), { recursive: true });

	// Append to file and invalidate cached parse so concurrent or same-length
	// external writes can never leave a stale prefix cached under new stat metadata.
	await fs.appendFile(logPath, line, 'utf-8');
	logCache.delete(cacheKey(logPath));
}

/**
 * Reads and parses the chat log file.
 * Uses a stat-validated (size + mtimeMs) in-memory cache so repeated reads inside
 * active rounds avoid re-reading and re-parsing the entire file from byte 0.
 *
 * @param logPath - Path to the log file
 * @returns Array of parsed messages
 */
export async function readLog(logPath: string): Promise<GroupChatMessage[]> {
	const key = cacheKey(logPath);
	try {
		const stat = await fs.stat(logPath, { bigint: true });
		const cached = logCache.get(key);
		if (cached && sameFileVersion(cached, stat)) {
			// Refresh LRU position and return cloned message objects so callers (e.g.
			// groupChat:getMessages replacing filenames with data URLs) cannot mutate the cache.
			setCachedLog(key, cached);
			return cloneMessages(cached.messages);
		}

		const content = await fs.readFile(logPath, 'utf-8');
		const afterStat = await fs.stat(logPath, { bigint: true });
		const statMatchesRead = sameFileVersion(stat, afterStat);

		if (!content.trim()) {
			if (statMatchesRead) {
				setCachedLog(key, {
					ino: stat.ino,
					mtimeNs: stat.mtimeNs,
					ctimeNs: stat.ctimeNs,
					size: stat.size,
					messages: [],
				});
			}
			return [];
		}

		const lines = content.split('\n').filter((line) => line.trim());
		const messages: GroupChatMessage[] = [];

		for (const line of lines) {
			// Find unescaped pipes to split the line
			const pipeIndices: number[] = [];

			for (let i = 0; i < line.length; i++) {
				if (line[i] === '|' && (i === 0 || line[i - 1] !== '\\')) {
					pipeIndices.push(i);
				}
			}

			// Need at least 2 pipes for TIMESTAMP|FROM|CONTENT
			if (pipeIndices.length >= 2) {
				const timestamp = line.substring(0, pipeIndices[0]);
				const from = line.substring(pipeIndices[0] + 1, pipeIndices[1]);

				// Parse optional trailing fields (readOnly, images:..., steered:...)
				let escapedContent: string;
				let readOnly = false;
				let imageFilenames: string[] | undefined;
				let steeredTo: string[] | undefined;

				if (pipeIndices.length >= 3) {
					escapedContent = line.substring(pipeIndices[1] + 1, pipeIndices[2]);
					// Parse remaining fields after content
					for (let fi = 2; fi < pipeIndices.length; fi++) {
						const nextEnd = fi + 1 < pipeIndices.length ? pipeIndices[fi + 1] : line.length;
						const field = line.substring(pipeIndices[fi] + 1, nextEnd);
						if (field === 'readOnly') {
							readOnly = true;
						} else if (field.startsWith('images:')) {
							imageFilenames = field.substring(7).split(',').filter(Boolean);
						} else {
							steeredTo = parseSteeredLogField(field) ?? steeredTo;
						}
					}
					// If there's only one trailing field and it's not a known flag, it's part of content
					// This handles the edge case of the last field
					if (pipeIndices.length === 3) {
						const trailingField = line.substring(pipeIndices[2] + 1);
						if (
							trailingField !== 'readOnly' &&
							!trailingField.startsWith('images:') &&
							!parseSteeredLogField(trailingField)
						) {
							// Not a known flag - re-parse as content extending to end
							escapedContent = line.substring(pipeIndices[1] + 1);
							readOnly = false;
							imageFilenames = undefined;
							steeredTo = undefined;
						}
					}
				} else {
					escapedContent = line.substring(pipeIndices[1] + 1);
				}

				messages.push({
					timestamp,
					from,
					content: unescapeContent(escapedContent),
					...(readOnly && { readOnly: true }),
					...(imageFilenames && imageFilenames.length > 0 && { images: imageFilenames }),
					...(steeredTo && { steeredTo }),
				});
			}
		}

		if (statMatchesRead) {
			setCachedLog(key, {
				ino: stat.ino,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
				size: stat.size,
				messages,
			});
		}
		return cloneMessages(messages);
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			logCache.delete(key);
			return [];
		}
		throw error;
	}
}

export interface FormatChatHistoryOptions {
	/** How many of the most recent messages to keep. */
	last: number;
	/** Cut each message body at this many characters, marked with `...`. Omitted, bodies are whole. */
	maxContentChars?: number;
}

/**
 * The recent chat log as `[from]: content` lines, for a prompt. Every prompt
 * that hands an agent or model the conversation so far reads it this way.
 */
export function formatChatHistoryForPrompt(
	messages: readonly GroupChatMessage[],
	options: FormatChatHistoryOptions
): string {
	const { last, maxContentChars } = options;
	return messages
		.slice(-last)
		.map((m) => {
			const content =
				maxContentChars !== undefined && m.content.length > maxContentChars
					? `${m.content.substring(0, maxContentChars)}...`
					: m.content;
			return `[${m.from}]: ${content}`;
		})
		.join('\n');
}

/** Allowed image file extensions */
const ALLOWED_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

/**
 * Save an image to the group chat's images directory.
 * Returns the filename for reference in chat log.
 *
 * @param imagesDir - Path to the images directory
 * @param imageBuffer - The image data as a Buffer
 * @param originalFilename - Original filename to extract extension from
 * @returns The generated filename for the saved image
 * @throws Error if extension is invalid or path traversal is detected
 */
export async function saveImage(
	imagesDir: string,
	imageBuffer: Buffer,
	originalFilename: string
): Promise<string> {
	const ext = path.extname(originalFilename).toLowerCase() || '.png';

	// Validate extension against whitelist
	if (!ALLOWED_IMAGE_EXTENSIONS.includes(ext)) {
		throw new Error(
			`Invalid image extension: ${ext}. Allowed: ${ALLOWED_IMAGE_EXTENSIONS.join(', ')}`
		);
	}

	const filename = `image-${randomUUID().slice(0, 8)}${ext}`;
	const filepath = path.join(imagesDir, filename);

	// Defense-in-depth: verify resolved path stays within expected directory
	const resolvedPath = path.resolve(filepath);
	const resolvedDir = path.resolve(imagesDir);
	if (!resolvedPath.startsWith(resolvedDir + path.sep) && resolvedPath !== resolvedDir) {
		throw new Error('Path traversal attempt detected');
	}

	await fs.mkdir(imagesDir, { recursive: true });
	await fs.writeFile(filepath, imageBuffer);

	return filename;
}
