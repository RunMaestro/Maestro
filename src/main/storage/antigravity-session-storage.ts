/**
 * Antigravity CLI (agy) Session Storage
 *
 * agy keeps no transcript file. It keeps two SQLite stores under
 * `~/.gemini/antigravity-cli/` (verified on agy 1.2.16):
 *
 *   conversation_summaries.db   one row per conversation, headless runs
 *                               included: workspace_uris (JSON array of
 *                               file:// URLs), title, step_count,
 *                               last_modified_time, parent_conversation_id
 *   conversations/<id>.db       table `steps`, one protobuf `step_payload`
 *                               per step (field map in antigravity-step-store.ts)
 *
 * Listing reads the summary index; a conversation's own store is opened only
 * when its row belongs to the project and its fingerprint changed (the
 * session-info cache). Subagent conversations (a parent id) are left out: they
 * are agy's internal workers, not something the user started.
 *
 * The index often has NO workspace (519 of 650 rows on one real machine,
 * Maestro-spawned runs among them), so a row's project is resolved in order:
 * the index's workspace_uris, agy's own folder -> last-conversation map
 * (cache/last_conversations.json), then the `Cwd` of the conversation's first
 * run_command. The last needs the store opened, so it is memoized per
 * conversation and step count.
 *
 * Local only. The stores are binary SQLite on the remote host and Maestro's
 * remote-fs helpers read text, so an SSH-remote agent shows no history rather
 * than a wrong one.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger';
import { yieldToEventLoop } from '../utils/concurrency';
import type {
	AgentSessionInfo,
	SessionMessage,
	SessionMessagesResult,
	SessionReadOptions,
} from '../agents';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import { stripEmbeddedSystemPrompt } from '../../shared/embeddedSystemPrompt';
import {
	ANTIGRAVITY_SNAPSHOT_FORMAT,
	type AntigravitySnapshot,
} from '../../shared/maestro-lib/translation/antigravity-records';
import { BaseSessionStorage } from './base-session-storage';
import { fileFingerprint, getSessionInfoCache, type SessionFileRef } from './session-info-cache';
import {
	ANTIGRAVITY_CONVERSATION_ID,
	antigravityConversationDbPath,
	antigravityHome,
	commandExitCode,
	fieldAt,
	fieldsAt,
	openAntigravityDb,
	storedResultSummary,
	toolResultFromStepPayload,
	utf8,
	varintAt,
} from '../parsers/antigravity-step-store';

const LOG_CONTEXT = '[AntigravitySessionStorage]';
const FIRST_MESSAGE_PREVIEW_LENGTH = 200;

const USER_STEP = 14;
const MODEL_STEP = 15;
const TOOL_STEP = 132;

/** One row of agy's conversation summary index. */
export interface SummaryRow {
	conversation_id: string;
	title: string;
	step_count: number;
	last_modified_time: string;
	workspace_uris: string;
}

interface ToolUseEntry {
	tool: string;
	args: string;
	state: { status: string; input?: unknown; output?: string };
}

export interface ParsedConversation {
	messages: SessionMessage[];
	firstUserMessage: string;
	firstAssistantMessage: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	createdMs: number;
	modifiedMs: number;
}

/** Fold the macOS `/private` prefix and trailing slashes so `/tmp/x` == `/private/tmp/x`. */
function normalizePath(value: string): string {
	const trimmed = value.replace(/\/+$/, '') || '/';
	return trimmed.replace(/^\/private(\/(?:var|tmp|etc))(\/|$)/, '$1$2');
}

/**
 * Whether a workspace is the project or a folder inside it. `path.relative`
 * does the separator and case work: on Windows agy's `file:///C:/...` URIs
 * come back with backslashes, and win32 paths compare case-insensitively.
 */
function matchesProject(workspace: string, projectPath: string): boolean {
	const rel = path.relative(normalizePath(projectPath), normalizePath(workspace));
	return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

/** Local paths out of a `workspace_uris` JSON array; non-file URIs are dropped. */
function workspacePaths(json: string): string[] {
	let uris: unknown;
	try {
		uris = JSON.parse(json);
	} catch {
		return [];
	}
	if (!Array.isArray(uris)) return [];
	return uris.flatMap((uri) => {
		if (typeof uri !== 'string' || !uri.startsWith('file://')) return [];
		try {
			return [fileURLToPath(uri)];
		} catch {
			return []; // e.g. a drive-less file URL on Windows; the row's other URIs still count
		}
	});
}

/** A step's creation time (5 -> 1 {seconds, nanos}) in ms, or 0. */
function stepTimeMs(payload: Uint8Array): number {
	const seconds = varintAt(payload, [5, 1, 1]);
	if (seconds === undefined) return 0;
	return seconds * 1000 + Math.floor((varintAt(payload, [5, 1, 2]) ?? 0) / 1e6);
}

/** Parsed tool arguments, without agy's UI-only label keys. */
function toolInput(args: string): unknown {
	try {
		const parsed = JSON.parse(args) as Record<string, unknown>;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
		const { toolAction: _action, toolSummary: _summary, ...rest } = parsed;
		return rest;
	} catch {
		return args;
	}
}

/**
 * Turn a conversation's steps into display messages and token totals. User
 * steps become user messages, model steps become assistant messages carrying
 * their tool calls, and each tool step settles the call it answers (by call id)
 * with its stored result. Background notices (101) and other step types carry
 * nothing the user said or saw as a reply.
 */
export function parseConversationSteps(
	rows: Array<{ idx: number; step_type: number; step_payload: Uint8Array | null }>
): ParsedConversation {
	const messages: SessionMessage[] = [];
	const pending = new Map<string, ToolUseEntry>();
	const out: ParsedConversation = {
		messages,
		firstUserMessage: '',
		firstAssistantMessage: '',
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		createdMs: 0,
		modifiedMs: 0,
	};

	for (const row of rows) {
		if (!row.step_payload) continue;
		const payload = new Uint8Array(row.step_payload);
		const timeMs = stepTimeMs(payload);
		if (timeMs) {
			out.createdMs ||= timeMs;
			out.modifiedMs = Math.max(out.modifiedMs, timeMs);
		}
		const timestamp = timeMs ? new Date(timeMs).toISOString() : '';
		const uuid = `agy-step-${row.idx}`;

		if (row.step_type === USER_STEP) {
			const text = utf8(fieldAt(payload, [19, 2])).trim();
			if (!text) continue;
			out.firstUserMessage ||= stripEmbeddedSystemPrompt(text);
			messages.push({ type: 'user', role: 'user', content: text, timestamp, uuid });
			continue;
		}

		if (row.step_type === MODEL_STEP) {
			out.inputTokens += varintAt(payload, [5, 9, 2]) ?? 0;
			out.outputTokens += varintAt(payload, [5, 9, 3]) ?? 0;
			out.cacheReadTokens += varintAt(payload, [5, 9, 5]) ?? 0;

			const text = utf8(fieldAt(payload, [20, 1]));
			const toolUse: ToolUseEntry[] = [];
			for (const call of fieldsAt(payload, [20, 7])) {
				const name = utf8(fieldAt(call, [2]));
				if (!name) continue;
				const args = utf8(fieldAt(call, [3]));
				const entry: ToolUseEntry = {
					tool: name,
					args,
					state: { status: 'running', input: toolInput(args) },
				};
				const id = utf8(fieldAt(call, [1]));
				if (id) pending.set(id, entry);
				toolUse.push(entry);
			}
			if (!text.trim() && toolUse.length === 0) continue;
			if (text.trim()) out.firstAssistantMessage ||= text;
			messages.push({
				type: 'assistant',
				role: 'assistant',
				content: text,
				timestamp,
				uuid,
				...(toolUse.length > 0 ? { toolUse } : {}),
			});
			continue;
		}

		if (row.step_type === TOOL_STEP) {
			const entry = pending.get(utf8(fieldAt(payload, [5, 4, 1])));
			if (!entry) continue;
			const result = toolResultFromStepPayload(payload);
			const exitCode = commandExitCode(entry.tool, result);
			entry.state = {
				...entry.state,
				status: exitCode !== undefined && exitCode !== 0 ? 'failed' : 'completed',
				...(result ? { output: storedResultSummary(result) } : {}),
			};
		}
	}

	return out;
}

/** Read a single top-level summary row by conversation ID (indexed PK lookup). */
export function readSummaryById(
	conversationId: string,
	home = antigravityHome()
): SummaryRow | undefined {
	if (!ANTIGRAVITY_CONVERSATION_ID.test(conversationId)) return undefined;
	const db = openAntigravityDb(path.join(home, 'conversation_summaries.db'));
	if (!db) return undefined;
	try {
		return db
			.prepare(
				`SELECT conversation_id, title, step_count, last_modified_time, workspace_uris
				 FROM conversation_summaries WHERE conversation_id = ? AND parent_conversation_id = '' LIMIT 1`
			)
			.get(conversationId) as SummaryRow | undefined;
	} catch (error) {
		logger.debug(`Unreadable agy summary ${conversationId}: ${String(error)}`, LOG_CONTEXT);
		return undefined;
	} finally {
		db.close();
	}
}

/**
 * Fast bounded tail reader for live sync & initial mobile load. Queries only the
 * newest N steps via `ORDER BY idx DESC LIMIT ?` instead of protobuf-decoding
 * thousands of historical steps synchronously on the main thread.
 */
export function readConversationTail(
	conversationId: string,
	limit: number,
	home = antigravityHome()
): { messages: SessionMessage[]; total: number; hasMore: boolean } | null {
	const db = openAntigravityDb(antigravityConversationDbPath(conversationId, home));
	if (!db) return null;
	try {
		// O(1) index count avoids scanning thousands of protobuf blobs on cold disk cache.
		const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM steps').get() as
			| { cnt?: number }
			| undefined;
		const totalSteps = Number(countRow?.cnt ?? 0) || 0;
		if (totalSteps === 0) return { messages: [], total: 0, hasMore: false };

		// Keep initial step scan bounded (max 720 steps) so cold reads stay fast;
		// widen once if tool-only steps starved visible text replies.
		let stepBudget = Math.min(totalSteps, Math.min(720, Math.max(limit * 3, 180)));
		for (let attempt = 0; attempt < 2; attempt++) {
			const descRows = db
				.prepare(
					'SELECT idx, step_type, step_payload FROM steps WHERE step_type IN (?, ?, ?) ORDER BY idx DESC LIMIT ?'
				)
				.all(USER_STEP, MODEL_STEP, TOOL_STEP, stepBudget) as Array<{
				idx: number;
				step_type: number;
				step_payload: Uint8Array | null;
			}>;
			descRows.reverse();
			const parsed = parseConversationSteps(descRows);
			const visibleCount = parsed.messages.filter((m) => m.content.trim().length > 0).length;
			const reachedStart = descRows.length < stepBudget || descRows.length >= totalSteps;
			if (visibleCount >= Math.min(limit, 16) || reachedStart || attempt === 1) {
				const slice =
					parsed.messages.length > limit
						? parsed.messages.slice(parsed.messages.length - limit)
						: parsed.messages;
				// Cap oversized raw tool outputs inside bounded tail reads so multi-MB
				// command dumps never bloat over-the-wire WebSocket transfers on mobile.
				const compacted = slice.map((msg) => {
					if (!Array.isArray(msg.toolUse) || msg.toolUse.length === 0) return msg;
					let touched = false;
					const toolUse = (msg.toolUse as ToolUseEntry[]).map((tu) => {
						const out = tu.state?.output;
						if (typeof out === 'string' && out.length > 2000) {
							touched = true;
							return {
								...tu,
								state: {
									...tu.state,
									output: `${out.slice(0, 2000)}\n... [truncated ${out.length - 2000} chars]`,
								},
							};
						}
						return tu;
					});
					return touched ? { ...msg, toolUse } : msg;
				});
				return {
					messages: compacted,
					total: Math.max(parsed.messages.length, totalSteps),
					hasMore: !reachedStart || parsed.messages.length > compacted.length,
				};
			}
			stepBudget = Math.min(totalSteps, Math.min(1440, stepBudget * 2));
		}
		return { messages: [], total: 0, hasMore: false };
	} catch (error) {
		logger.debug(`Unreadable agy tail ${conversationId}: ${String(error)}`, LOG_CONTEXT);
		return null;
	} finally {
		db.close();
	}
}

/** Read a conversation's steps, or null if its store cannot be opened. */
export function readConversation(
	conversationId: string,
	home = antigravityHome()
): ParsedConversation | null {
	const db = openAntigravityDb(antigravityConversationDbPath(conversationId, home));
	if (!db) return null;
	try {
		const rows = db
			.prepare(
				'SELECT idx, step_type, step_payload FROM steps WHERE step_type IN (?, ?, ?) ORDER BY idx'
			)
			.all(USER_STEP, MODEL_STEP, TOOL_STEP) as Array<{
			idx: number;
			step_type: number;
			step_payload: Uint8Array | null;
		}>;
		return parseConversationSteps(rows);
	} catch (error) {
		logger.debug(`Unreadable agy conversation ${conversationId}: ${String(error)}`, LOG_CONTEXT);
		return null;
	} finally {
		db.close();
	}
}

/** Top-level conversations from agy's summary index ([] when it is missing or unreadable). */
export function readSummaries(home = antigravityHome()): SummaryRow[] {
	const db = openAntigravityDb(path.join(home, 'conversation_summaries.db'));
	if (!db) return [];
	try {
		return db
			.prepare(
				`SELECT conversation_id, title, step_count, last_modified_time, workspace_uris
				 FROM conversation_summaries WHERE parent_conversation_id = ''`
			)
			.all() as SummaryRow[];
	} catch (error) {
		logger.debug(`Unreadable agy conversation index: ${String(error)}`, LOG_CONTEXT);
		return [];
	} finally {
		db.close();
	}
}

/** One top-level conversation agy indexed, fingerprinted without opening its store. */
export interface AntigravityConversationStore {
	conversationId: string;
	/** Newest of the index row's time, the store's mtime and its `-wal` mtime. */
	mtimeMs: number;
	sizeBytes: number;
}

/**
 * Every top-level conversation that still has a store, across all projects
 * (the lifetime usage scan's discovery; listing stays per project). The index
 * row moves with every step and a live run writes `-wal` before the `.db`, so
 * the newest of the three changes whenever the conversation does. No agy
 * folder, or no index, is an empty list.
 */
export function listConversationStores(): AntigravityConversationStore[] {
	const out: AntigravityConversationStore[] = [];
	for (const row of readSummaries()) {
		if (!ANTIGRAVITY_CONVERSATION_ID.test(row.conversation_id)) continue;
		const dbPath = antigravityConversationDbPath(row.conversation_id);
		let stat: fs.Stats;
		try {
			stat = fs.statSync(dbPath);
		} catch {
			continue; // indexed, but the store is gone
		}
		let walMtimeMs = 0;
		try {
			walMtimeMs = fs.statSync(`${dbPath}-wal`).mtimeMs;
		} catch {
			// A finished store has no sidecar.
		}
		out.push({
			conversationId: row.conversation_id,
			mtimeMs: Math.max(Date.parse(row.last_modified_time) || 0, stat.mtimeMs, walMtimeMs),
			sizeBytes: stat.size,
		});
	}
	return out;
}

/** conversation id -> folder, from agy's per-folder last-conversation map. */
export function readLastConversationFolders(home = antigravityHome()): Map<string, string> {
	const out = new Map<string, string>();
	try {
		const file = path.join(home, 'cache', 'last_conversations.json');
		const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
		for (const [folder, id] of Object.entries(parsed)) {
			if (typeof id === 'string') out.set(id, folder);
		}
	} catch {
		// Missing or unreadable: the other sources still apply.
	}
	return out;
}

/**
 * The folders a summary row names without opening its store: the index's
 * workspace_uris, else agy's folder -> last-conversation map. [] means only
 * `firstCommandCwd` can still attribute it.
 */
export function indexedWorkspaces(row: SummaryRow, lastFolders: Map<string, string>): string[] {
	const indexed = workspacePaths(row.workspace_uris);
	if (indexed.length > 0) return indexed;
	const last = lastFolders.get(row.conversation_id);
	return last ? [last] : [];
}

/**
 * One whole conversation for a provider switch, as `AntigravitySnapshot` bytes: every step with its
 * original payload. Null when agy keeps no store for the ID. A store that exists but cannot be read
 * throws, so a locked file is never mistaken for a deleted conversation.
 */
export async function readAntigravityConversation(
	conversationId: string,
	home = antigravityHome()
): Promise<Buffer | null> {
	if (!ANTIGRAVITY_CONVERSATION_ID.test(conversationId)) return null;
	const file = antigravityConversationDbPath(conversationId, home);
	if (!fs.existsSync(file)) return null;
	const db = openAntigravityDb(file);
	if (!db) throw new Error('The Antigravity conversation store cannot be opened');
	try {
		const steps = db
			.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx')
			.all() as Array<{
			idx: number;
			step_type: number;
			status: number;
			step_payload: Uint8Array | null;
		}>;
		const meta = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get() as
			| { data?: Uint8Array | null }
			| undefined;
		const uri = meta?.data ? utf8(fieldAt(new Uint8Array(meta.data), [1, 1])) : '';
		const workspace = uri.startsWith('file://') ? fileURLToPath(uri) : null;
		const snapshot: AntigravitySnapshot = {
			format: ANTIGRAVITY_SNAPSHOT_FORMAT,
			conversationId,
			workspace: workspace && fs.existsSync(workspace) ? fs.realpathSync(workspace) : workspace,
			steps: steps.map((step) => ({
				idx: step.idx,
				type: step.step_type,
				status: step.status,
				payloadBase64: Buffer.from(step.step_payload ?? []).toString('base64'),
			})),
		};
		return Buffer.from(JSON.stringify(snapshot));
	} finally {
		db.close();
	}
}

/** The `Cwd` of the conversation's first run_command, or null if it ran none. */
export function firstCommandCwd(conversationId: string, home = antigravityHome()): string | null {
	const db = openAntigravityDb(antigravityConversationDbPath(conversationId, home));
	if (!db) return null;
	try {
		const rows = db
			.prepare('SELECT step_payload FROM steps WHERE step_type = ? ORDER BY idx')
			.iterate(TOOL_STEP) as IterableIterator<{ step_payload: Uint8Array | null }>;
		for (const row of rows) {
			if (!row.step_payload) continue;
			try {
				const args = JSON.parse(utf8(fieldAt(new Uint8Array(row.step_payload), [5, 4, 3])));
				if (typeof args?.Cwd === 'string' && args.Cwd) return args.Cwd;
			} catch {
				// Not a JSON-argument call; keep looking.
			}
		}
		return null;
	} catch {
		return null;
	} finally {
		db.close();
	}
}

export class AntigravitySessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'antigravity';

	/** firstCommandCwd per conversation, valid while its step count holds. */
	private readonly scannedCwd = new Map<string, { steps: number; cwd: string | null }>();

	/** Every folder a row could belong to, cheapest source first. */
	private async rowWorkspaces(
		row: SummaryRow,
		lastFolders: Map<string, string>
	): Promise<string[]> {
		const known = indexedWorkspaces(row, lastFolders);
		if (known.length > 0) return known;
		const cached = this.scannedCwd.get(row.conversation_id);
		if (cached && cached.steps === row.step_count) return cached.cwd ? [cached.cwd] : [];
		// The scan is synchronous SQLite on the main process: yield between stores
		// so a first listing over hundreds of them never blocks IPC for its whole run.
		await yieldToEventLoop();
		const cwd = firstCommandCwd(row.conversation_id);
		this.scannedCwd.set(row.conversation_id, { steps: row.step_count, cwd });
		return cwd ? [cwd] : [];
	}

	/** The summary row for one conversation, when it belongs to the project
	 *  (or a git worktree inside that project, or has no indexed workspace yet). */
	private async summaryForProject(
		projectPath: string,
		conversationId: string
	): Promise<SummaryRow | undefined> {
		if (!ANTIGRAVITY_CONVERSATION_ID.test(conversationId)) return undefined;
		const row = readSummaryById(conversationId);
		if (!row) return undefined;
		const workspaces = await this.rowWorkspaces(row, readLastConversationFolders());
		if (workspaces.length === 0) return row;
		const matches = workspaces.some(
			(workspace) =>
				matchesProject(workspace, projectPath) ||
				(projectPath.toLowerCase().includes('.worktrees') && matchesProject(projectPath, workspace))
		);
		return matches ? row : undefined;
	}

	async listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<AgentSessionInfo[]> {
		if (sshConfig) return [];

		const refs: Array<SessionFileRef & { row: SummaryRow; workspace: string; sizeBytes: number }> =
			[];
		const lastFolders = readLastConversationFolders();
		for (const row of readSummaries()) {
			if (!ANTIGRAVITY_CONVERSATION_ID.test(row.conversation_id)) continue;
			const workspace = (await this.rowWorkspaces(row, lastFolders)).find((candidate) =>
				matchesProject(candidate, projectPath)
			);
			if (!workspace) continue;
			const dbPath = antigravityConversationDbPath(row.conversation_id);
			let stat: fs.Stats;
			try {
				stat = fs.statSync(dbPath);
			} catch {
				continue; // indexed, but the store is gone
			}
			refs.push({
				key: dbPath,
				// The store is WAL-mode, so its own mtime lags a live run; the index
				// row moves with every step.
				fingerprint: `${row.last_modified_time}|${row.step_count}|${fileFingerprint(stat.size, stat.mtimeMs)}`,
				row,
				workspace,
				sizeBytes: stat.size,
			});
		}

		const sessions = await getSessionInfoCache(this.agentId).resolve(
			normalizePath(projectPath),
			refs,
			async (ref) => {
				const { row, workspace, sizeBytes } = ref as (typeof refs)[number];
				// Each read is synchronous SQLite on the main process: yield first, so a
				// cold listing over hundreds of stores never blocks IPC for its whole run.
				await yieldToEventLoop();
				const parsed = readConversation(row.conversation_id);
				if (!parsed || parsed.messages.length === 0) return null;
				const indexedMs = Date.parse(row.last_modified_time) || 0;
				const modifiedMs = Math.max(parsed.modifiedMs, indexedMs);
				const createdMs = parsed.createdMs || modifiedMs;
				const preview = parsed.firstUserMessage || parsed.firstAssistantMessage || row.title;
				return {
					sessionId: row.conversation_id,
					projectPath: workspace,
					timestamp: new Date(createdMs).toISOString(),
					modifiedAt: new Date(modifiedMs).toISOString(),
					firstMessage: preview.slice(0, FIRST_MESSAGE_PREVIEW_LENGTH),
					messageCount: parsed.messages.length,
					// Sized from the stat taken while listing: a store deleted since then
					// would make a second stat throw out of the whole listing.
					sizeBytes,
					inputTokens: parsed.inputTokens,
					outputTokens: parsed.outputTokens,
					cacheReadTokens: parsed.cacheReadTokens,
					cacheCreationTokens: 0,
					durationSeconds: Math.max(0, Math.floor((modifiedMs - createdMs) / 1000)),
					sessionName: row.title || undefined,
				};
			},
			{ prune: true }
		);

		return BaseSessionStorage.sortSessionsByModifiedDesc([...sessions]);
	}

	async readSessionMessages(
		projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		if (sshConfig || !(await this.summaryForProject(projectPath, sessionId))) {
			return { messages: [], total: 0, hasMore: false };
		}
		const offset = options?.offset ?? 0;
		const limit = options?.limit;
		if (offset === 0 && typeof limit === 'number' && limit > 0) {
			const tail = readConversationTail(sessionId, limit);
			if (tail) return tail;
		}
		const parsed = readConversation(sessionId);
		if (!parsed) return { messages: [], total: 0, hasMore: false };
		return BaseSessionStorage.applyMessagePagination(parsed.messages, options);
	}

	/**
	 * None, on purpose. The starred-transcript mirror copies the one file this
	 * returns and freshness-checks its mtime, but agy's stores are WAL-mode:
	 * recent steps can still sit in `-wal`, so a copy of the `.db` alone is a
	 * stale snapshot, and restoring it beside a `-wal` it does not match could
	 * corrupt agy's own store. Opting out keeps the mirror away until it can
	 * snapshot through SQLite's backup API.
	 */
	getSessionPath(): string | null {
		return null;
	}

	async deleteMessagePair(): Promise<{ success: boolean; error?: string }> {
		// agy's store is a protobuf step log it also reads; editing it is not ours.
		return { success: false, error: 'Deleting messages is not supported for Antigravity sessions' };
	}
}
