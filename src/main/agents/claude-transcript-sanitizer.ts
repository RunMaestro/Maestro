/**
 * Claude Transcript Sanitizer
 *
 * Strips subscription-account thinking shells out of a Claude Code JSONL
 * transcript so it can be safely resumed under the API token source.
 *
 * Why this exists
 * ---------------
 * maestro-p's interactive turns persist thinking blocks as signature-only
 * shells: the `thinking` text is empty but a `signature` (bound to the
 * subscription account that produced it) is retained. When the wrapper exits
 * with code 2 mid-turn (Max-plan quota), the controller respawns the same
 * prompt under `claude --print --resume`, which re-sends those blocks to the
 * Anthropic API. The API rejects the request with:
 *
 *   400 messages.N.content.M: `thinking` or `redacted_thinking` blocks in the
 *   latest assistant message cannot be modified. These blocks must remain as
 *   they were in the original response.
 *
 * because the signature is account-scoped (subscription, not API). Once a
 * poisoned block is in history, every subsequent `--resume` re-hits the same
 * 400, which is what makes a conversation get permanently "stuck".
 *
 * Scope: empty-thinking shells only
 * ---------------------------------
 * Only blocks with **empty** `thinking` text are stripped. Valid API-account
 * thinking blocks always carry non-empty reasoning text alongside their
 * signature, and Anthropic's API requires them to be re-sent verbatim when
 * extended thinking is enabled on the next turn - removing them would itself
 * trip the same 400. The signature-only shell pattern is unique to maestro-p,
 * so the narrow predicate is the only safe target.
 *
 * Transform
 * ---------
 *   - For every assistant message, remove empty-thinking shells (any
 *     `thinking` / `redacted_thinking` block with `thinking === ''`).
 *   - If a message's content becomes empty, drop the whole row and re-link any
 *     descendants (`parentUuid`) to the dropped row's parent so the linked-list
 *     threading Claude Code relies on stays intact (transitively, in case of
 *     consecutive dropped rows).
 *   - Non-message rows (attachment, last-prompt, mode, ...) are preserved; only
 *     their `parentUuid` is re-linked when it pointed at a dropped row.
 *
 * The file is streamed, never read whole, and rewritten atomically (temp file +
 * rename). A one-time `.bak` sibling is copied before the first mutation so the
 * original is recoverable.
 *
 * Idempotent: a transcript with no empty thinking shells is left byte-for-byte
 * unchanged and reports `sanitized: false`. Safe to run on pure-API transcripts.
 */

import * as fs from 'fs';
import fsp from 'fs/promises';

import { splitFileLines } from '../utils/jsonl-stream';

const THINKING_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking']);

/** Raw-text form of an empty-thinking shell, tolerant of JSON whitespace. */
const EMPTY_THINKING_PATTERN = /"thinking"\s*:\s*""/;

export interface SanitizeResult {
	/** True when the transcript was rewritten (at least one block removed). */
	sanitized: boolean;
	/** Assistant rows dropped because their content became empty. */
	droppedRows: number;
	/** Thinking blocks removed from rows that retained other content. */
	strippedBlocks: number;
	/** Path of the `.bak` written before mutation, or null when untouched. */
	backupPath: string | null;
}

/**
 * Empty-thinking shell: a `thinking` / `redacted_thinking` block whose `thinking`
 * text is the empty string. This is what maestro-p persists for subscription-
 * account turns and the only shape we strip. API-account thinking blocks always
 * have non-empty reasoning text and are preserved verbatim.
 *
 * `redacted_thinking` blocks may legitimately lack a `thinking` field; treat a
 * missing field as empty for the same reason - they carry only an account-bound
 * signature with no resumable reasoning content.
 */
function isStrippableThinkingShell(block: unknown): boolean {
	if (!block || typeof block !== 'object') return false;
	const b = block as { type?: unknown; thinking?: unknown };
	if (!THINKING_BLOCK_TYPES.has(b.type as string)) return false;
	const thinking = b.thinking;
	if (thinking === undefined) return true;
	return typeof thinking === 'string' && thinking.length === 0;
}

function getMessage(obj: Record<string, unknown>): Record<string, unknown> | null {
	const msg = obj.message;
	return msg && typeof msg === 'object' ? (msg as Record<string, unknown>) : null;
}

/**
 * Whether a line can hold a strippable shell: an empty `thinking` string, or a
 * `redacted_thinking` block (which may carry no `thinking` field at all). A
 * line that cannot is passed through unparsed, and most lines cannot.
 */
function mayHoldThinking(raw: string): boolean {
	return EMPTY_THINKING_PATTERN.test(raw) || raw.includes('"redacted_thinking"');
}

/** Every `uuid` / `parentUuid` value a line mentions, at any depth. */
const UUID_FIELD_RE = /"(?:uuid|parentUuid)"\s*:\s*"([^"\\]*)"/g;

function mentionsAny(raw: string, uuids: Map<string, string | null>): boolean {
	if (uuids.size === 0) return false;
	for (const match of raw.matchAll(UUID_FIELD_RE)) {
		if (uuids.has(match[1])) return true;
	}
	return false;
}

function parseRow(raw: string): Record<string, unknown> | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	try {
		const obj: unknown = JSON.parse(trimmed);
		return obj && typeof obj === 'object' ? (obj as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** Lines are gathered and written in blocks of about this many characters. */
const WRITE_BLOCK_CHARS = 1 << 20;

/** One sanitize per transcript at a time; a second caller shares the first's result. */
const inFlight = new Map<string, Promise<SanitizeResult>>();

/**
 * Strip thinking blocks from the transcript at `transcriptPath`.
 *
 * Returns a no-op result (and leaves the file untouched) when the path doesn't
 * exist or contains no thinking blocks. Throws only on unexpected I/O failures
 * the caller should surface; malformed individual lines are passed through
 * verbatim rather than dropped.
 *
 * The file is streamed twice, never held whole. This runs on the Electron main
 * process before every API-mode resume, and a resumed session's transcript
 * grows for as long as the tab lives. Reading one whole, splitting it, and
 * parsing every row cost several times the file's size in heap, so a long
 * enough conversation aborted the app with a V8 OOM on each send to that one
 * agent (#2346). Now the cost is bounded by the longest line, and only lines
 * that can hold a thinking block, or that point at a dropped row, are parsed.
 *
 * If the transcript changes while it is being read (another process resumed
 * the same session), nothing is written: the rewrite would drop the new rows.
 */
export function stripThinkingFromTranscript(transcriptPath: string): Promise<SanitizeResult> {
	const running = inFlight.get(transcriptPath);
	if (running) return running;
	const run = sanitizeTranscript(transcriptPath).finally(() => inFlight.delete(transcriptPath));
	inFlight.set(transcriptPath, run);
	return run;
}

async function sanitizeTranscript(transcriptPath: string): Promise<SanitizeResult> {
	const noop: SanitizeResult = {
		sanitized: false,
		droppedRows: 0,
		strippedBlocks: 0,
		backupPath: null,
	};

	let before: fs.Stats;
	try {
		before = await fsp.stat(transcriptPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return noop;
		throw err;
	}

	// Pass 1: decide which rows to drop and which to rewrite, and remember each
	// dropped row's parentUuid so descendants can be re-linked.
	const droppedParentByUuid = new Map<string, string | null>();
	let droppedRows = 0;
	let strippedBlocks = 0;

	for await (const raw of splitFileLines(transcriptPath)) {
		if (!mayHoldThinking(raw)) continue;
		const obj = parseRow(raw);
		if (!obj) continue;
		const content = getMessage(obj)?.content;
		if (!Array.isArray(content)) continue;

		const thinkingCount = content.filter(isStrippableThinkingShell).length;
		if (thinkingCount === 0) continue;

		if (thinkingCount === content.length) {
			const uuid = typeof obj.uuid === 'string' ? obj.uuid : null;
			const parentUuid = typeof obj.parentUuid === 'string' ? obj.parentUuid : null;
			if (uuid) droppedParentByUuid.set(uuid, parentUuid);
			droppedRows += 1;
		} else {
			strippedBlocks += thinkingCount;
		}
	}

	if (droppedRows === 0 && strippedBlocks === 0) return noop;

	// Resolve a parentUuid past any chain of dropped rows.
	const resolveParent = (parentUuid: string | null): string | null => {
		let current = parentUuid;
		const seen = new Set<string>();
		while (current && droppedParentByUuid.has(current)) {
			if (seen.has(current)) break; // cycle guard
			seen.add(current);
			current = droppedParentByUuid.get(current) ?? null;
		}
		return current;
	};

	/** The line to write for `raw`, or null when its row is dropped. */
	const rewrite = (raw: string): string | null => {
		if (!mayHoldThinking(raw) && !mentionsAny(raw, droppedParentByUuid)) return raw;
		const obj = parseRow(raw);
		if (!obj) return raw;

		const uuid = typeof obj.uuid === 'string' ? obj.uuid : null;
		if (uuid && droppedParentByUuid.has(uuid)) return null;

		let mutated = false;
		// Re-link parentUuid if it pointed at a dropped row.
		const parentUuid = typeof obj.parentUuid === 'string' ? obj.parentUuid : null;
		if (parentUuid && droppedParentByUuid.has(parentUuid)) {
			obj.parentUuid = resolveParent(parentUuid);
			mutated = true;
		}
		// Strip thinking blocks from a surviving (mixed-content) message.
		const msg = getMessage(obj);
		const content = msg?.content;
		if (msg && Array.isArray(content) && content.some(isStrippableThinkingShell)) {
			msg.content = content.filter((b) => !isStrippableThinkingShell(b));
			mutated = true;
		}
		return mutated ? JSON.stringify(obj) : raw;
	};

	// Pass 2: stream the rewritten transcript to a temp file. Joining the kept
	// segments with `\n` reproduces every untouched line byte for byte.
	const tmpPath = `${transcriptPath}.maestro-sanitize.tmp`;
	const out = await fsp.open(tmpPath, 'w');
	try {
		let block: string[] = [];
		let blockChars = 0;
		let first = true;
		for await (const raw of splitFileLines(transcriptPath)) {
			const line = rewrite(raw);
			if (line === null) continue;
			const piece = first ? line : `\n${line}`;
			first = false;
			block.push(piece);
			blockChars += piece.length;
			if (blockChars >= WRITE_BLOCK_CHARS) {
				await out.write(block.join(''));
				block = [];
				blockChars = 0;
			}
		}
		if (block.length > 0) await out.write(block.join(''));
		await out.close();

		const after = await fsp.stat(transcriptPath);
		if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
			await fsp.rm(tmpPath, { force: true });
			return noop;
		}

		// Back up the original once (a native copy, never through the heap),
		// then swap the rewrite in atomically.
		const backupPath = `${transcriptPath}.maestro-presanitize.bak`;
		await fsp.copyFile(transcriptPath, backupPath, fs.constants.COPYFILE_EXCL).catch((err) => {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
		});
		await fsp.rename(tmpPath, transcriptPath);
		return { sanitized: true, droppedRows, strippedBlocks, backupPath };
	} catch (err) {
		await out.close().catch(() => undefined);
		await fsp.rm(tmpPath, { force: true });
		throw err;
	}
}
