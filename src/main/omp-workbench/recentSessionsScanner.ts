import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import Database from 'better-sqlite3';
import {
	firstCommandCwd,
	indexedWorkspaces,
	readLastConversationFolders,
	readSummaries,
} from '../storage/antigravity-session-storage';
import {
	ANTIGRAVITY_CONVERSATION_ID,
	antigravityConversationDbPath,
	antigravityHome,
} from '../parsers/antigravity-step-store';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import { stripEmbeddedSystemPrompt } from '../../shared/embeddedSystemPrompt';
import { extractTextFromContent as extractTranscriptText } from '../../shared/claudeTranscriptMessages';
import type {
	OmpRecentSessionCandidate,
	OmpRecentSessionsRequest,
	OmpRecentSessionsResult,
	OmpRecentSessionTranscriptMessage,
	OmpSessionSyncRequest,
	OmpSessionSyncState,
} from '../../shared/ompWorkbench';

const DEFAULT_SINCE_HOURS = 24;
const MIN_SINCE_HOURS = 1;
const MAX_SINCE_HOURS = 24 * 30; // 30 days
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const HEADER_READ_BYTES = 32 * 1024;
const TAIL_READ_CHUNK_BYTES = 64 * 1024;
const READONLY_SQLITE_CACHE_SIZE_PRAGMA = 'cache_size = -1024';
const PREVIEW_MAX_CHARS = 180;
const MAX_ANTIGRAVITY_CWD_PROBES = 20;

export const RECENT_SESSION_PROVIDERS = [
	'omp',
	'pi',
	'antigravity',
	'claude-code',
	'codex',
	'opencode',
	'kilo',
	'copilot-cli',
	'factory-droid',
	'grok',
] as const;

export interface ScanRecentSessionsOptions extends OmpRecentSessionsRequest {
	/** Override home directory (primarily for deterministic unit tests). */
	homeDir?: string;
	/** Override current timestamp in ms (primarily for deterministic unit tests). */
	nowMs?: number;
}

function clampSinceHours(raw: unknown): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SINCE_HOURS;
	return Math.max(MIN_SINCE_HOURS, Math.min(MAX_SINCE_HOURS, Math.round(raw)));
}

function clampLimit(raw: unknown): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(MAX_LIMIT, Math.round(raw)));
}

function cleanPreviewText(raw: string | undefined | null): string {
	if (!raw) return '';
	let text = stripEmbeddedSystemPrompt(raw);
	// Strip Claude/Codex XML wrappers like <command-message>...</command-message>
	text = text
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
		.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, ' ')
		.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (text.length <= PREVIEW_MAX_CHARS) return text;
	return `${text.slice(0, PREVIEW_MAX_CHARS - 3).trimEnd()}...`;
}

function deriveDisplayTitle(
	explicitTitle: string | undefined | null,
	firstMessage: string,
	cwd: string,
	sessionId: string
): string {
	const cleanedTitle = explicitTitle?.replace(/\s+/g, ' ').trim();
	if (cleanedTitle && cleanedTitle.toLowerCase() !== sessionId.toLowerCase()) {
		return cleanedTitle.length > 72 ? `${cleanedTitle.slice(0, 69).trimEnd()}...` : cleanedTitle;
	}
	if (firstMessage) {
		const single = firstMessage.replace(/^[#>*`\-\s]+/, '').trim();
		if (single) {
			return single.length > 64 ? `${single.slice(0, 61).trimEnd()}...` : single;
		}
	}
	const base = path.basename(cwd || '');
	return base || sessionId.slice(0, 12);
}

const extractTextFromContent = (content: unknown): string => extractTranscriptText(content, '\n');

function openReadonlySqlite(dbPath: string, timeout?: number): Database.Database {
	const db = new Database(dbPath, {
		readonly: true,
		fileMustExist: true,
		...(timeout !== undefined ? { timeout } : {}),
	});
	try {
		db.pragma(READONLY_SQLITE_CACHE_SIZE_PRAGMA);
		return db;
	} catch (error) {
		try {
			db.close();
		} catch {
			// Ignore close error while unwinding open failure
		}
		throw error;
	}
}

async function readHeadText(
	filePath: string,
	maxBytes = HEADER_READ_BYTES,
	reusableBuf?: Buffer
): Promise<string> {
	const handle = await fsPromises.open(filePath, 'r');
	try {
		const stat = await handle.stat();
		const len = Math.min(stat.size, maxBytes);
		if (len <= 0) return '';
		const buf = reusableBuf && reusableBuf.length >= len ? reusableBuf : Buffer.allocUnsafe(len);
		const { bytesRead } = await handle.read(buf, 0, len, 0);
		return buf.toString('utf8', 0, bytesRead);
	} finally {
		await handle.close();
	}
}

function parseTimestampMs(value: unknown, fallbackMs: number): number {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value > 1e12 ? value : value * 1000;
	}
	if (typeof value === 'string' && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return fallbackMs;
}

function extractOmpFilenameSessionId(filename: string): string | null {
	const base = filename.endsWith('.jsonl') ? filename.slice(0, -6) : filename;
	const underscore = base.indexOf('_');
	if (underscore < 0) return base || null;
	const id = base.slice(underscore + 1);
	return id || null;
}

/**
 * Scan OMP (`~/.omp/agent/sessions`) or Pi (`~/.pi/agent/sessions`) JSONL transcripts.
 */
async function scanOmpLikeSessions(
	provider: 'omp' | 'pi',
	sessionsRoot: string,
	cutoffMs: number
): Promise<OmpRecentSessionCandidate[]> {
	const results: OmpRecentSessionCandidate[] = [];
	let slugDirs: fs.Dirent[];
	try {
		slugDirs = await fsPromises.readdir(sessionsRoot, { withFileTypes: true });
	} catch {
		return results;
	}

	const candidateFiles: Array<{
		filePath: string;
		fileName: string;
		mtimeMs: number;
		size: number;
	}> = [];

	for (const dirEntry of slugDirs) {
		if (!dirEntry.isDirectory()) continue;
		const slugPath = path.join(sessionsRoot, dirEntry.name);
		let files: fs.Dirent[];
		try {
			files = await fsPromises.readdir(slugPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const fileEntry of files) {
			if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
			const filePath = path.join(slugPath, fileEntry.name);
			try {
				const stat = await fsPromises.stat(filePath);
				if (stat.mtimeMs >= cutoffMs && stat.size > 0) {
					candidateFiles.push({
						filePath,
						fileName: fileEntry.name,
						mtimeMs: stat.mtimeMs,
						size: stat.size,
					});
				}
			} catch {
				// Skip unreadable or deleted files
			}
		}
	}

	const readBuf = candidateFiles.length > 0 ? Buffer.allocUnsafe(HEADER_READ_BYTES) : undefined;
	for (const file of candidateFiles) {
		try {
			const head = await readHeadText(file.filePath, HEADER_READ_BYTES, readBuf);
			const lines = head.split(/\r?\n/);
			let sessionId = extractOmpFilenameSessionId(file.fileName) ?? '';
			let cwd = '';
			let title = '';
			let firstMessage = '';
			let createdAt = file.mtimeMs;
			let messageCount = 0;

			for (const rawLine of lines) {
				const trimmed = rawLine.trim();
				if (!trimmed) continue;
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(trimmed) as Record<string, unknown>;
				} catch {
					continue;
				}
				const type = typeof parsed.type === 'string' ? parsed.type : '';
				if (type === 'session') {
					if (typeof parsed.id === 'string' && parsed.id) sessionId = parsed.id;
					if (typeof parsed.cwd === 'string' && parsed.cwd) cwd = parsed.cwd;
					if (parsed.timestamp) createdAt = parseTimestampMs(parsed.timestamp, createdAt);
				} else if (type === 'title' || type === 'title_change' || type === 'session_info') {
					const maybeTitle =
						typeof parsed.title === 'string'
							? parsed.title
							: typeof parsed.name === 'string'
								? parsed.name
								: '';
					if (maybeTitle.trim()) title = maybeTitle.trim();
				} else if (type === 'message' && parsed.message && typeof parsed.message === 'object') {
					const msg = parsed.message as Record<string, unknown>;
					if (msg.role === 'user' || msg.role === 'assistant') {
						messageCount += 1;
						if (msg.role === 'user' && !firstMessage) {
							const text = cleanPreviewText(extractTextFromContent(msg.content));
							if (text) firstMessage = text;
						}
					}
				}
			}

			if (!sessionId || !cwd) continue;
			if (messageCount === 0 && !title && !firstMessage) continue;

			results.push({
				provider,
				sessionId,
				cwd,
				title: deriveDisplayTitle(title, firstMessage, cwd, sessionId),
				firstMessage,
				messageCount: Math.max(messageCount, 1),
				modifiedAt: Math.round(file.mtimeMs),
				createdAt: Math.round(createdAt),
				sourceFilePath: file.filePath,
				sizeBytes: file.size,
			});
		} catch {
			// Skip unreadable transcript
		}
	}

	return results;
}

/**
 * Scan Antigravity CLI (`~/.gemini/antigravity-cli/conversation_summaries.db`).
 * Filters by `last_modified_time` / `.db` / `-wal` mtime BEFORE touching any
 * per-conversation SQLite database.
 */
async function scanAntigravitySessions(
	homeDir: string,
	cutoffMs: number
): Promise<OmpRecentSessionCandidate[]> {
	const results: OmpRecentSessionCandidate[] = [];
	const agyHome =
		homeDir === os.homedir() ? antigravityHome() : path.join(homeDir, '.gemini', 'antigravity-cli');
	try {
		await fsPromises.access(path.join(agyHome, 'conversation_summaries.db'));
	} catch {
		return results;
	}

	const summaries = readSummaries(agyHome);
	if (summaries.length === 0) return results;
	const lastFolders = readLastConversationFolders(agyHome);

	// Pre-filter and sort by summary timestamp before stating per-conversation .db files
	// (with a 10-minute grace margin for WAL writes ahead of summary flush).
	const summaryCutoff = cutoffMs - 10 * 60 * 1000;
	const recentRows = summaries
		.filter((row) => {
			if (!ANTIGRAVITY_CONVERSATION_ID.test(row.conversation_id)) return false;
			const ts = Date.parse(row.last_modified_time);
			return !Number.isFinite(ts) || ts >= summaryCutoff;
		})
		.sort(
			(a, b) => (Date.parse(b.last_modified_time) || 0) - (Date.parse(a.last_modified_time) || 0)
		);

	let cwdProbes = 0;
	for (const row of recentRows) {
		const dbPath = antigravityConversationDbPath(row.conversation_id, agyHome);
		let stat: fs.Stats;
		try {
			stat = await fsPromises.stat(dbPath);
		} catch {
			continue;
		}
		let walMtimeMs = 0;
		try {
			walMtimeMs = (await fsPromises.stat(`${dbPath}-wal`)).mtimeMs;
		} catch {
			// No active WAL sidecar
		}
		const modifiedAt = Math.max(Date.parse(row.last_modified_time) || 0, stat.mtimeMs, walMtimeMs);
		if (modifiedAt < cutoffMs) continue;

		let cwd = indexedWorkspaces(row, lastFolders)[0] ?? '';
		if (!cwd && cwdProbes < MAX_ANTIGRAVITY_CWD_PROBES) {
			cwdProbes += 1;
			cwd = firstCommandCwd(row.conversation_id, agyHome) ?? '';
		}
		if (!cwd) continue;

		const title = deriveDisplayTitle(row.title, '', cwd, row.conversation_id);
		results.push({
			provider: 'antigravity',
			sessionId: row.conversation_id,
			cwd,
			title,
			firstMessage: row.title?.trim() || '',
			messageCount: Math.max(1, Number(row.step_count) || 1),
			modifiedAt: Math.round(modifiedAt),
			createdAt: Math.round(stat.birthtimeMs || modifiedAt),
			sizeBytes: stat.size,
		});
	}

	return results;
}

/**
 * Scan Claude Code (`~/.claude/projects/<encoded>/*.jsonl`).
 */
async function scanClaudeCodeSessions(
	homeDir: string,
	cutoffMs: number
): Promise<OmpRecentSessionCandidate[]> {
	const results: OmpRecentSessionCandidate[] = [];
	const projectsRoot = path.join(homeDir, '.claude', 'projects');
	let projectDirs: fs.Dirent[];
	try {
		projectDirs = await fsPromises.readdir(projectsRoot, { withFileTypes: true });
	} catch {
		return results;
	}

	const candidateFiles: Array<{
		filePath: string;
		fileName: string;
		mtimeMs: number;
		size: number;
	}> = [];

	for (const dirEntry of projectDirs) {
		if (!dirEntry.isDirectory()) continue;
		const dirPath = path.join(projectsRoot, dirEntry.name);
		let files: fs.Dirent[];
		try {
			files = await fsPromises.readdir(dirPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const fileEntry of files) {
			if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
			if (fileEntry.name.startsWith('agent-')) continue; // Skip internal subagent transcripts
			const filePath = path.join(dirPath, fileEntry.name);
			try {
				const stat = await fsPromises.stat(filePath);
				if (stat.mtimeMs >= cutoffMs && stat.size > 0) {
					candidateFiles.push({
						filePath,
						fileName: fileEntry.name,
						mtimeMs: stat.mtimeMs,
						size: stat.size,
					});
				}
			} catch {
				// Skip inaccessible file
			}
		}
	}

	const readBuf = candidateFiles.length > 0 ? Buffer.allocUnsafe(HEADER_READ_BYTES) : undefined;
	for (const file of candidateFiles) {
		try {
			const head = await readHeadText(file.filePath, HEADER_READ_BYTES, readBuf);
			const lines = head.split(/\r?\n/);
			let sessionId = file.fileName.slice(0, -6);
			let cwd = '';
			let title = '';
			let firstMessage = '';
			let createdAt = file.mtimeMs;
			let messageCount = 0;

			for (const rawLine of lines) {
				const trimmed = rawLine.trim();
				if (!trimmed) continue;
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(trimmed) as Record<string, unknown>;
				} catch {
					continue;
				}
				if (typeof parsed.sessionId === 'string' && parsed.sessionId) {
					sessionId = parsed.sessionId;
				}
				if (!cwd && typeof parsed.cwd === 'string' && parsed.cwd) {
					cwd = parsed.cwd;
				}
				if (
					parsed.type === 'summary' &&
					typeof parsed.summary === 'string' &&
					parsed.summary.trim()
				) {
					title = parsed.summary.trim();
				}
				if (parsed.type === 'custom-title' && typeof parsed.customTitle === 'string') {
					title = parsed.customTitle.trim();
				}
				if (parsed.timestamp && messageCount === 0) {
					createdAt = parseTimestampMs(parsed.timestamp, createdAt);
				}
				if (parsed.type === 'user' || parsed.type === 'assistant') {
					if (parsed.isSidechain === true || parsed.isMeta === true) continue;
					messageCount += 1;
					if (
						parsed.type === 'user' &&
						!firstMessage &&
						parsed.message &&
						typeof parsed.message === 'object'
					) {
						const msg = parsed.message as Record<string, unknown>;
						const text = cleanPreviewText(extractTextFromContent(msg.content));
						if (text) firstMessage = text;
					}
				}
			}

			if (!sessionId || !cwd || messageCount === 0) continue;

			results.push({
				provider: 'claude-code',
				sessionId,
				cwd,
				title: deriveDisplayTitle(title, firstMessage, cwd, sessionId),
				firstMessage,
				messageCount,
				modifiedAt: Math.round(file.mtimeMs),
				createdAt: Math.round(createdAt),
				sourceFilePath: file.filePath,
				sizeBytes: file.size,
			});
		} catch {
			// Skip unreadable file
		}
	}

	return results;
}

/**
 * Scan Codex CLI (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 * Walks only date directories overlapping `[cutoffMs - 1 day, nowMs]`.
 */
async function scanCodexSessions(
	homeDir: string,
	cutoffMs: number,
	nowMs: number
): Promise<OmpRecentSessionCandidate[]> {
	const results: OmpRecentSessionCandidate[] = [];
	const sessionsRoot = path.join(homeDir, '.codex', 'sessions');
	if (!fs.existsSync(sessionsRoot)) return results;

	const startDay = new Date(cutoffMs - 24 * 60 * 60 * 1000);
	startDay.setUTCHours(0, 0, 0, 0);
	const endDay = new Date(nowMs + 24 * 60 * 60 * 1000);

	const candidateFiles: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
	const visitedDays = new Set<string>();

	for (let cursor = startDay.getTime(); cursor <= endDay.getTime(); cursor += 24 * 60 * 60 * 1000) {
		const d = new Date(cursor);
		// Check both UTC and local calendar dates to avoid timezone edge misses
		const datePairs: Array<[number, number, number]> = [
			[d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()],
			[d.getFullYear(), d.getMonth() + 1, d.getDate()],
		];
		for (const [y, m, day] of datePairs) {
			const key = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
			if (visitedDays.has(key)) continue;
			visitedDays.add(key);
			const dayDir = path.join(
				sessionsRoot,
				String(y),
				String(m).padStart(2, '0'),
				String(day).padStart(2, '0')
			);
			let files: fs.Dirent[];
			try {
				files = await fsPromises.readdir(dayDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of files) {
				if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
				const filePath = path.join(dayDir, entry.name);
				try {
					const stat = await fsPromises.stat(filePath);
					if (stat.mtimeMs >= cutoffMs && stat.size > 0) {
						candidateFiles.push({ filePath, mtimeMs: stat.mtimeMs, size: stat.size });
					}
				} catch {
					// Ignore inaccessible file
				}
			}
		}
	}

	const readBuf = candidateFiles.length > 0 ? Buffer.allocUnsafe(HEADER_READ_BYTES) : undefined;
	for (const file of candidateFiles) {
		try {
			const head = await readHeadText(file.filePath, HEADER_READ_BYTES, readBuf);
			const lines = head.split(/\r?\n/);
			let sessionId = '';
			let cwd = '';
			let firstMessage = '';
			let createdAt = file.mtimeMs;
			let messageCount = 0;

			for (const rawLine of lines) {
				const trimmed = rawLine.trim();
				if (!trimmed) continue;
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(trimmed) as Record<string, unknown>;
				} catch {
					continue;
				}
				if (
					parsed.type === 'session_meta' &&
					parsed.payload &&
					typeof parsed.payload === 'object'
				) {
					const payload = parsed.payload as Record<string, unknown>;
					if (typeof payload.id === 'string') sessionId = payload.id;
					if (typeof payload.cwd === 'string') cwd = payload.cwd;
					if (payload.timestamp) createdAt = parseTimestampMs(payload.timestamp, createdAt);
				} else if (!sessionId && typeof parsed.id === 'string' && typeof parsed.cwd === 'string') {
					sessionId = parsed.id;
					cwd = parsed.cwd;
					if (parsed.timestamp) createdAt = parseTimestampMs(parsed.timestamp, createdAt);
				} else if (
					parsed.type === 'response_item' &&
					parsed.payload &&
					typeof parsed.payload === 'object'
				) {
					const payload = parsed.payload as Record<string, unknown>;
					if (
						payload.type === 'message' &&
						(payload.role === 'user' || payload.role === 'assistant')
					) {
						messageCount += 1;
						if (payload.role === 'user' && !firstMessage) {
							const text = cleanPreviewText(extractTextFromContent(payload.content));
							if (text) firstMessage = text;
						}
					}
				} else if (
					parsed.type === 'event_msg' &&
					parsed.payload &&
					typeof parsed.payload === 'object'
				) {
					const payload = parsed.payload as Record<string, unknown>;
					if (payload.type === 'user_message' && typeof payload.message === 'string') {
						messageCount += 1;
						if (!firstMessage) {
							const text = cleanPreviewText(payload.message);
							if (text) firstMessage = text;
						}
					}
				} else if (
					parsed.type === 'message' &&
					(parsed.role === 'user' || parsed.role === 'assistant')
				) {
					messageCount += 1;
					if (parsed.role === 'user' && !firstMessage) {
						const text = cleanPreviewText(extractTextFromContent(parsed.content));
						if (text) firstMessage = text;
					}
				}
			}

			if (!sessionId || !cwd) continue;

			results.push({
				provider: 'codex',
				sessionId,
				cwd,
				title: deriveDisplayTitle('', firstMessage, cwd, sessionId),
				firstMessage,
				messageCount: Math.max(messageCount, 1),
				modifiedAt: Math.round(file.mtimeMs),
				createdAt: Math.round(createdAt),
				sourceFilePath: file.filePath,
				sizeBytes: file.size,
			});
		} catch {
			// Skip unreadable rollout
		}
	}

	return results;
}

/**
 * Scan OpenCode / Kilo SQLite session stores (`~/.local/share/<brand>/<brand>.db`).
 */
function scanOpenCodeBrandSessions(
	provider: 'opencode' | 'kilo',
	homeDir: string,
	cutoffMs: number
): OmpRecentSessionCandidate[] {
	const results: OmpRecentSessionCandidate[] = [];
	const dbName = provider === 'kilo' ? 'kilo.db' : 'opencode.db';
	const candidates = [
		path.join(homeDir, '.local', 'share', provider, dbName),
		...(process.env.XDG_DATA_HOME && homeDir === os.homedir()
			? [path.join(process.env.XDG_DATA_HOME, provider, dbName)]
			: []),
	];
	const dbPath = candidates.find((p) => fs.existsSync(p));
	if (!dbPath) return results;

	let db: Database.Database | null = null;
	try {
		db = openReadonlySqlite(dbPath);
		const tableRow = db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'")
			.get();
		if (!tableRow) return results;

		const rows = db
			.prepare(
				`SELECT s.id, s.directory, s.title, s.time_created, s.time_updated, p.worktree
				 FROM session s
				 LEFT JOIN project p ON s.project_id = p.id
				 WHERE s.time_updated >= ? AND (s.parent_id IS NULL OR s.parent_id = '')
				 ORDER BY s.time_updated DESC
				 LIMIT 200`
			)
			.all(cutoffMs) as Array<{
			id: string;
			directory?: string | null;
			title?: string | null;
			time_created?: number | null;
			time_updated?: number | null;
			worktree?: string | null;
		}>;

		for (const row of rows) {
			const cwd = (row.directory || row.worktree || '').trim();
			if (!row.id || !cwd) continue;
			const modifiedAt = Number(row.time_updated) || Date.now();
			const createdAt = Number(row.time_created) || modifiedAt;
			const title = deriveDisplayTitle(row.title, '', cwd, row.id);
			results.push({
				provider,
				sessionId: row.id,
				cwd,
				title,
				firstMessage: row.title?.trim() || '',
				messageCount: 1,
				modifiedAt: Math.round(modifiedAt),
				createdAt: Math.round(createdAt),
			});
		}
	} catch {
		// Ignore locked or incompatible SQLite DB
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close error
		}
	}

	return results;
}

/**
 * Scan Copilot CLI (`~/.copilot/session-state/<uuid>/workspace.yaml` + `events.jsonl`).
 */
async function scanCopilotSessions(
	homeDir: string,
	cutoffMs: number
): Promise<OmpRecentSessionCandidate[]> {
	const results: OmpRecentSessionCandidate[] = [];
	const root = path.join(homeDir, '.copilot', 'session-state');
	let entries: fs.Dirent[];
	try {
		entries = await fsPromises.readdir(root, { withFileTypes: true });
	} catch {
		return results;
	}

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const sessionDir = path.join(root, entry.name);
		const eventsPath = path.join(sessionDir, 'events.jsonl');
		const workspacePath = path.join(sessionDir, 'workspace.yaml');
		try {
			const stat = await fsPromises.stat(eventsPath);
			if (stat.mtimeMs < cutoffMs || stat.size === 0) continue;

			let cwd = '';
			let summary = '';
			let createdAt = stat.mtimeMs;
			try {
				const yamlText = await fsPromises.readFile(workspacePath, 'utf8');
				for (const line of yamlText.split(/\r?\n/)) {
					const match = line.match(/^\s*([a-zA-Z0-9_]+)\s*:\s*(.+?)\s*$/);
					if (!match) continue;
					const key = match[1];
					const val = match[2].replace(/^['"]|['"]$/g, '').trim();
					if (key === 'cwd' && val) cwd = val;
					else if (key === 'summary' && val) summary = val;
					else if (key === 'created_at' && val) createdAt = parseTimestampMs(val, createdAt);
				}
			} catch {
				// workspace.yaml optional
			}
			if (!cwd) continue;

			results.push({
				provider: 'copilot-cli',
				sessionId: entry.name,
				cwd,
				title: deriveDisplayTitle(summary, '', cwd, entry.name),
				firstMessage: cleanPreviewText(summary),
				messageCount: 1,
				modifiedAt: Math.round(stat.mtimeMs),
				createdAt: Math.round(createdAt),
				sourceFilePath: eventsPath,
				sizeBytes: stat.size,
			});
		} catch {
			// Skip unreadable session dir
		}
	}

	return results;
}

/**
 * Scan Factory Droid (`~/.factory/sessions/<encoded>/<uuid>.jsonl`).
 */
async function scanFactoryDroidSessions(
	homeDir: string,
	cutoffMs: number
): Promise<OmpRecentSessionCandidate[]> {
	const results: OmpRecentSessionCandidate[] = [];
	const root = path.join(homeDir, '.factory', 'sessions');
	let dirs: fs.Dirent[];
	try {
		dirs = await fsPromises.readdir(root, { withFileTypes: true });
	} catch {
		return results;
	}

	let readBuf: Buffer | undefined;
	for (const dirEntry of dirs) {
		if (!dirEntry.isDirectory()) continue;
		const dirPath = path.join(root, dirEntry.name);
		let files: fs.Dirent[];
		try {
			files = await fsPromises.readdir(dirPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const fileEntry of files) {
			if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
			const filePath = path.join(dirPath, fileEntry.name);
			try {
				const stat = await fsPromises.stat(filePath);
				if (stat.mtimeMs < cutoffMs || stat.size === 0) continue;
				readBuf ??= Buffer.allocUnsafe(HEADER_READ_BYTES);
				const head = await readHeadText(filePath, HEADER_READ_BYTES, readBuf);
				const lines = head.split(/\r?\n/);
				let sessionId = fileEntry.name.slice(0, -6);
				let cwd = '';
				let title = '';
				let firstMessage = '';
				let createdAt = stat.mtimeMs;
				let messageCount = 0;

				for (const rawLine of lines) {
					const trimmed = rawLine.trim();
					if (!trimmed) continue;
					let parsed: Record<string, unknown>;
					try {
						parsed = JSON.parse(trimmed) as Record<string, unknown>;
					} catch {
						continue;
					}
					if (parsed.type === 'session_start') {
						if (typeof parsed.id === 'string' && parsed.id) sessionId = parsed.id;
						if (typeof parsed.cwd === 'string' && parsed.cwd) cwd = parsed.cwd;
						if (typeof parsed.title === 'string' && parsed.title) title = parsed.title;
						if (parsed.timestamp) createdAt = parseTimestampMs(parsed.timestamp, createdAt);
					} else if (
						parsed.type === 'message' &&
						parsed.message &&
						typeof parsed.message === 'object'
					) {
						const msg = parsed.message as Record<string, unknown>;
						if (msg.role === 'user' || msg.role === 'assistant') {
							messageCount += 1;
							if (msg.role === 'user' && !firstMessage) {
								const text = cleanPreviewText(extractTextFromContent(msg.content));
								if (text) firstMessage = text;
							}
						}
					}
				}
				if (!sessionId || !cwd) continue;
				results.push({
					provider: 'factory-droid',
					sessionId,
					cwd,
					title: deriveDisplayTitle(title, firstMessage, cwd, sessionId),
					firstMessage,
					messageCount: Math.max(messageCount, 1),
					modifiedAt: Math.round(stat.mtimeMs),
					createdAt: Math.round(createdAt),
					sourceFilePath: filePath,
					sizeBytes: stat.size,
				});
			} catch {
				// Skip unreadable file
			}
		}
	}

	return results;
}

/**
 * Scan Grok CLI (`~/.grok/sessions/<percent-encoded-cwd>/<uuid>/summary.json`).
 */
async function scanGrokSessions(
	homeDir: string,
	cutoffMs: number
): Promise<OmpRecentSessionCandidate[]> {
	const results: OmpRecentSessionCandidate[] = [];
	const root = path.join(homeDir, '.grok', 'sessions');
	let cwdDirs: fs.Dirent[];
	try {
		cwdDirs = await fsPromises.readdir(root, { withFileTypes: true });
	} catch {
		return results;
	}

	for (const cwdDir of cwdDirs) {
		if (!cwdDir.isDirectory()) continue;
		const cwdPath = path.join(root, cwdDir.name);
		let sessionDirs: fs.Dirent[];
		try {
			sessionDirs = await fsPromises.readdir(cwdPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const sessionDir of sessionDirs) {
			if (!sessionDir.isDirectory()) continue;
			const summaryPath = path.join(cwdPath, sessionDir.name, 'summary.json');
			try {
				const stat = await fsPromises.stat(summaryPath);
				if (stat.mtimeMs < cutoffMs) continue;
				const parsed = JSON.parse(await fsPromises.readFile(summaryPath, 'utf8')) as Record<
					string,
					unknown
				>;
				const sessionId = typeof parsed.id === 'string' && parsed.id ? parsed.id : sessionDir.name;
				let cwd = typeof parsed.cwd === 'string' ? parsed.cwd : '';
				if (!cwd) {
					try {
						cwd = decodeURIComponent(cwdDir.name);
					} catch {
						cwd = '';
					}
				}
				if (!sessionId || !cwd) continue;
				const title = typeof parsed.title === 'string' ? parsed.title : '';
				const modifiedAt = parseTimestampMs(parsed.updated_at ?? parsed.updatedAt, stat.mtimeMs);
				if (modifiedAt < cutoffMs) continue;
				const createdAt = parseTimestampMs(parsed.created_at ?? parsed.createdAt, modifiedAt);
				const messageCount =
					typeof parsed.message_count === 'number'
						? parsed.message_count
						: typeof parsed.messageCount === 'number'
							? parsed.messageCount
							: 1;
				results.push({
					provider: 'grok',
					sessionId,
					cwd,
					title: deriveDisplayTitle(title, '', cwd, sessionId),
					firstMessage: cleanPreviewText(title),
					messageCount: Math.max(1, messageCount),
					modifiedAt: Math.round(modifiedAt),
					createdAt: Math.round(createdAt),
					sizeBytes: stat.size,
				});
			} catch {
				// Skip unreadable summary
			}
		}
	}

	return results;
}

/**
 * Scan recent external CLI sessions across all supported local providers
 * modified within the requested lookback window (`sinceHours`, default 24h).
 */
export async function scanRecentExternalSessions(
	options: ScanRecentSessionsOptions = {}
): Promise<OmpRecentSessionsResult> {
	const sinceHours = clampSinceHours(options.sinceHours);
	const limit = clampLimit(options.limit);
	const nowMs = options.nowMs ?? Date.now();
	const cutoffMs = nowMs - sinceHours * 60 * 60 * 1000;
	const homeDir = options.homeDir ?? os.homedir();

	const requestedProviders =
		options.providers && options.providers.length > 0
			? new Set(options.providers)
			: new Set<string>(RECENT_SESSION_PROVIDERS);

	const scannedProviders: string[] = [];
	const tasks: Array<Promise<OmpRecentSessionCandidate[]>> = [];

	const enqueue = (provider: string, task: Promise<OmpRecentSessionCandidate[]>) => {
		if (!requestedProviders.has(provider)) return;
		scannedProviders.push(provider);
		tasks.push(task.catch(() => []));
	};

	enqueue(
		'omp',
		scanOmpLikeSessions('omp', path.join(homeDir, '.omp', 'agent', 'sessions'), cutoffMs)
	);
	enqueue(
		'pi',
		scanOmpLikeSessions('pi', path.join(homeDir, '.pi', 'agent', 'sessions'), cutoffMs)
	);
	enqueue('antigravity', scanAntigravitySessions(homeDir, cutoffMs));
	enqueue('claude-code', scanClaudeCodeSessions(homeDir, cutoffMs));
	enqueue('codex', scanCodexSessions(homeDir, cutoffMs, nowMs));
	enqueue(
		'opencode',
		Promise.resolve().then(() => scanOpenCodeBrandSessions('opencode', homeDir, cutoffMs))
	);
	enqueue(
		'kilo',
		Promise.resolve().then(() => scanOpenCodeBrandSessions('kilo', homeDir, cutoffMs))
	);
	enqueue('copilot-cli', scanCopilotSessions(homeDir, cutoffMs));
	enqueue('factory-droid', scanFactoryDroidSessions(homeDir, cutoffMs));
	enqueue('grok', scanGrokSessions(homeDir, cutoffMs));

	const nested = await Promise.all(tasks);
	const deduped = new Map<string, OmpRecentSessionCandidate>();
	for (const group of nested) {
		for (const item of group) {
			const key = `${item.provider}::${item.sessionId}`;
			const existing = deduped.get(key);
			if (!existing || item.modifiedAt > existing.modifiedAt) {
				deduped.set(key, item);
			}
		}
	}

	const sessions = [...deduped.values()]
		.sort((a, b) => b.modifiedAt - a.modifiedAt)
		.slice(0, limit);

	return {
		sessions,
		sinceHours,
		scannedProviders,
		scannedAt: nowMs,
	};
}

/**
 * Lightweight transcript reader for Pi (and fallback OMP-format) JSONL sessions
 * where Maestro does not register a dedicated `AgentSessionStorage` backend.
 * Validates that `filePath` lives inside `~/.pi/agent/sessions` or `~/.omp/agent/sessions`
 * before reading.
 */
export async function readOmpLikeSessionTranscript(
	filePath: string,
	limit = 60,
	homeDir = os.homedir()
): Promise<OmpRecentSessionTranscriptMessage[]> {
	if (!filePath || typeof filePath !== 'string') return [];
	const resolved = path.resolve(filePath);
	const allowedRoots = [
		path.resolve(path.join(homeDir, '.pi', 'agent', 'sessions')),
		path.resolve(path.join(homeDir, '.omp', 'agent', 'sessions')),
	];
	const normalizedResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
	const insideAllowed = allowedRoots.some((root) => {
		const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root;
		const prefix = normalizedRoot.endsWith(path.sep)
			? normalizedRoot
			: `${normalizedRoot}${path.sep}`;
		return normalizedResolved.startsWith(prefix);
	});
	if (!insideAllowed) return [];

	let raw: string;
	try {
		const stat = await fsPromises.stat(resolved);
		// Cap single read at 4 MB from the tail of huge transcripts
		const maxRead = 4 * 1024 * 1024;
		if (stat.size <= maxRead) {
			raw = await fsPromises.readFile(resolved, 'utf8');
		} else {
			const handle = await fsPromises.open(resolved, 'r');
			try {
				const decoder = new StringDecoder('utf8');
				const chunkBuf = Buffer.allocUnsafe(TAIL_READ_CHUNK_BYTES);
				const parts: string[] = [];
				let position = stat.size - maxRead;
				let remaining = maxRead;
				while (remaining > 0) {
					const toRead = Math.min(TAIL_READ_CHUNK_BYTES, remaining);
					const { bytesRead } = await handle.read(chunkBuf, 0, toRead, position);
					if (bytesRead <= 0) break;
					parts.push(decoder.write(chunkBuf.subarray(0, bytesRead)));
					position += bytesRead;
					remaining -= bytesRead;
				}
				const trailing = decoder.end();
				if (trailing) parts.push(trailing);
				raw = parts.join('');
				const firstNewline = raw.indexOf('\n');
				if (firstNewline >= 0) raw = raw.slice(firstNewline + 1);
			} finally {
				await handle.close();
			}
		}
	} catch {
		return [];
	}

	const messages: OmpRecentSessionTranscriptMessage[] = [];
	const now = Date.now();
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (parsed.type !== 'message' || !parsed.message || typeof parsed.message !== 'object') {
			continue;
		}
		const msg = parsed.message as Record<string, unknown>;
		if (msg.role !== 'user' && msg.role !== 'assistant') continue;
		const text = extractTextFromContent(msg.content).trim();
		if (!text) continue;
		messages.push({
			role: msg.role,
			content: msg.role === 'user' ? stripEmbeddedSystemPrompt(text) : text,
			timestamp: parseTimestampMs(msg.timestamp ?? parsed.timestamp, now),
			uuid: typeof parsed.id === 'string' ? parsed.id : undefined,
		});
	}

	const boundedLimit = Math.max(1, Math.min(200, limit));
	return messages.length > boundedLimit ? messages.slice(messages.length - boundedLimit) : messages;
}

const resolvedSessionPathCache = new Map<string, string>();
const negativeLookupCache = new Map<string, number>();
const sqliteSyncStateCache = new Map<string, { dbStatKey: string; state: OmpSessionSyncState }>();
const MAX_PATH_CACHE = 256;
const MAX_NEGATIVE_CACHE = 128;
const NEGATIVE_CACHE_TTL_MS = 60_000;

function cacheResolvedPath(key: string, filePath: string): void {
	negativeLookupCache.delete(key);
	if (resolvedSessionPathCache.size >= MAX_PATH_CACHE) {
		const oldest = resolvedSessionPathCache.keys().next().value;
		if (oldest) resolvedSessionPathCache.delete(oldest);
	}
	resolvedSessionPathCache.set(key, filePath);
}

function recordNegativeLookup(key: string): void {
	if (negativeLookupCache.size >= MAX_NEGATIVE_CACHE) {
		const oldest = negativeLookupCache.keys().next().value;
		if (oldest) negativeLookupCache.delete(oldest);
	}
	negativeLookupCache.set(key, Date.now() + NEGATIVE_CACHE_TTL_MS);
}

function isNegativelyCached(key: string): boolean {
	const until = negativeLookupCache.get(key);
	if (!until) return false;
	if (Date.now() < until) return true;
	negativeLookupCache.delete(key);
	return false;
}

async function statFileSyncStateAsync(filePath: string): Promise<OmpSessionSyncState> {
	try {
		const stat = await fsPromises.stat(filePath);
		return {
			found: true,
			fingerprint: `${stat.size}:${Math.floor(stat.mtimeMs)}`,
			modifiedAt: Math.round(stat.mtimeMs),
			sizeBytes: stat.size,
			sourceFilePath: filePath,
		};
	} catch {
		return { found: false, fingerprint: null, modifiedAt: 0, sizeBytes: 0 };
	}
}

async function findFileInSubdirs(
	rootDir: string,
	matcher: (fileName: string) => boolean
): Promise<string | null> {
	let subdirs: fs.Dirent[];
	try {
		subdirs = await fsPromises.readdir(rootDir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of subdirs) {
		if (!entry.isDirectory()) continue;
		const subPath = path.join(rootDir, entry.name);
		let files: string[];
		try {
			files = await fsPromises.readdir(subPath);
		} catch {
			continue;
		}
		const match = files.find(matcher);
		if (match) return path.join(subPath, match);
	}
	return null;
}

async function findCodexRolloutPath(
	homeDir: string,
	sessionId: string,
	configDir?: string
): Promise<string | null> {
	const root = path.join(configDir ?? path.join(homeDir, '.codex'), 'sessions');
	let years: string[];
	try {
		years = (await fsPromises.readdir(root)).sort().reverse();
	} catch {
		return null;
	}
	const needle = `${sessionId}.jsonl`;
	for (const y of years) {
		const yDir = path.join(root, y);
		let months: string[];
		try {
			months = (await fsPromises.readdir(yDir)).sort().reverse();
		} catch {
			continue;
		}
		for (const m of months) {
			const mDir = path.join(yDir, m);
			let days: string[];
			try {
				days = (await fsPromises.readdir(mDir)).sort().reverse();
			} catch {
				continue;
			}
			for (const d of days) {
				const dDir = path.join(mDir, d);
				let files: string[];
				try {
					files = await fsPromises.readdir(dDir);
				} catch {
					continue;
				}
				const match = files.find((f) => f.endsWith(needle) || f.includes(sessionId));
				if (match) return path.join(dDir, match);
			}
		}
	}
	return null;
}

/**
 * Resolve an OMP or Pi session ID (or direct `.jsonl` file path) to its
 * transcript `.jsonl` path on disk using the same fast filename lookup and
 * positive/negative path cache as `getSessionDiskSyncState`.
 */
export async function resolveOmpSessionJsonlPath(
	sessionIdOrPath: string,
	homeDir = os.homedir()
): Promise<string | null> {
	if (!sessionIdOrPath) return null;
	if (sessionIdOrPath.toLowerCase().endsWith('.jsonl')) {
		const direct = await statFileSyncStateAsync(sessionIdOrPath);
		if (direct.found) return sessionIdOrPath;
	}
	for (const provider of ['omp', 'pi'] as const) {
		const cacheKey = `${homeDir}::${provider}::${sessionIdOrPath}`;
		const cached = resolvedSessionPathCache.get(cacheKey);
		if (cached) {
			const hit = await statFileSyncStateAsync(cached);
			if (hit.found) return cached;
			resolvedSessionPathCache.delete(cacheKey);
		}
		if (isNegativelyCached(cacheKey)) continue;
		const root =
			provider === 'pi'
				? path.join(homeDir, '.pi', 'agent', 'sessions')
				: path.join(homeDir, '.omp', 'agent', 'sessions');
		const foundPath = await findFileInSubdirs(
			root,
			(f) => f === `${sessionIdOrPath}.jsonl` || f.endsWith(`_${sessionIdOrPath}.jsonl`)
		);
		if (foundPath) {
			cacheResolvedPath(cacheKey, foundPath);
			return foundPath;
		}
		recordNegativeLookup(cacheKey);
	}
	return null;
}

/**
 * Lightweight, non-blocking on-disk sync fingerprint for a single active tab's
 * external session. Uses async `fs.promises.stat` with path/negative caching
 * and stat-gated SQLite reads so idle checks never block the main thread or
 * reopen unchanged databases.
 */
export async function getSessionDiskSyncState(
	request: OmpSessionSyncRequest & { configDir?: string },
	homeDir = os.homedir()
): Promise<OmpSessionSyncState> {
	const { provider, sessionId, cwd, configDir } = request;
	const notFound: OmpSessionSyncState = {
		found: false,
		fingerprint: null,
		modifiedAt: 0,
		sizeBytes: 0,
	};
	if (!provider || !sessionId) return notFound;

	const cacheKey = configDir
		? `${homeDir}::${configDir}::${provider}::${sessionId}`
		: `${homeDir}::${provider}::${sessionId}`;

	// 1. OMP & Pi JSONL files
	if (provider === 'omp' || provider === 'pi') {
		if (sessionId.toLowerCase().endsWith('.jsonl')) {
			const direct = await statFileSyncStateAsync(sessionId);
			if (direct.found) return direct;
		}
		const cached = resolvedSessionPathCache.get(cacheKey);
		if (cached) {
			const hit = await statFileSyncStateAsync(cached);
			if (hit.found) return hit;
			resolvedSessionPathCache.delete(cacheKey);
		}
		if (isNegativelyCached(cacheKey)) return notFound;
		const root =
			provider === 'pi'
				? path.join(homeDir, '.pi', 'agent', 'sessions')
				: path.join(homeDir, '.omp', 'agent', 'sessions');
		const foundPath = await findFileInSubdirs(
			root,
			(f) => f === `${sessionId}.jsonl` || f.endsWith(`_${sessionId}.jsonl`)
		);
		if (!foundPath) {
			recordNegativeLookup(cacheKey);
			return notFound;
		}
		cacheResolvedPath(cacheKey, foundPath);
		return statFileSyncStateAsync(foundPath);
	}

	// 2. Antigravity SQLite store + WAL + live transcript.jsonl + summary step_count.
	// On Windows NTFS, SQLite WAL files held open by a live `agy` CLI process can
	// reuse frames without immediately updating `.db` or `.db-wal` mtime/size, so
	// we also stat `brain/<id>/.system_generated/logs/transcript.jsonl` and read
	// the single indexed `step_count` + `last_modified_time` row when available.
	if (provider === 'antigravity') {
		if (!ANTIGRAVITY_CONVERSATION_ID.test(sessionId)) return notFound;
		const agyHome =
			homeDir === os.homedir()
				? antigravityHome()
				: path.join(homeDir, '.gemini', 'antigravity-cli');
		const dbPath = antigravityConversationDbPath(sessionId, agyHome);
		let stat: fs.Stats;
		try {
			stat = await fsPromises.stat(dbPath);
		} catch {
			return notFound;
		}
		let walSize = 0;
		let walMtimeMs = 0;
		try {
			const walStat = await fsPromises.stat(`${dbPath}-wal`);
			walSize = walStat.size;
			walMtimeMs = walStat.mtimeMs;
		} catch {
			// WAL absent when checkpointed
		}
		let txSize = 0;
		let txMtimeMs = 0;
		try {
			const txPath = path.join(
				agyHome,
				'brain',
				sessionId,
				'.system_generated',
				'logs',
				'transcript.jsonl'
			);
			const txStat = await fsPromises.stat(txPath);
			txSize = txStat.size;
			txMtimeMs = txStat.mtimeMs;
		} catch {
			// Transcript log may not exist for older conversations
		}
		let summaryStepCount = 0;
		let summaryModifiedMs = 0;
		try {
			const summaryDbPath = path.join(agyHome, 'conversation_summaries.db');
			const summaryDbStat = await fsPromises.stat(summaryDbPath);
			let summaryWalKey = '0:0';
			try {
				const summaryWalStat = await fsPromises.stat(`${summaryDbPath}-wal`);
				summaryWalKey = `${summaryWalStat.size}:${Math.floor(summaryWalStat.mtimeMs)}`;
			} catch {
				// Summary WAL absent
			}
			const summaryStatKey = `${summaryDbStat.size}:${Math.floor(summaryDbStat.mtimeMs)}:${summaryWalKey}`;
			const summaryCacheKey = `agy-summary::${sessionId}`;
			const cachedSummary = sqliteSyncStateCache.get(summaryCacheKey);
			if (cachedSummary && cachedSummary.dbStatKey === summaryStatKey) {
				summaryStepCount = cachedSummary.state.sizeBytes;
				summaryModifiedMs = cachedSummary.state.modifiedAt;
			} else {
				const db = openReadonlySqlite(summaryDbPath, 50);
				try {
					const row = db
						.prepare(
							'SELECT step_count, last_modified_time FROM conversation_summaries WHERE conversation_id = ?'
						)
						.get(sessionId) as { step_count?: number; last_modified_time?: string } | undefined;
					if (row) {
						summaryStepCount = Number(row.step_count ?? 0) || 0;
						const parsed = row.last_modified_time ? Date.parse(row.last_modified_time) : 0;
						if (Number.isFinite(parsed)) summaryModifiedMs = parsed;
					}
				} finally {
					db.close();
				}
				if (sqliteSyncStateCache.size >= MAX_PATH_CACHE) {
					const oldest = sqliteSyncStateCache.keys().next().value;
					if (oldest) sqliteSyncStateCache.delete(oldest);
				}
				sqliteSyncStateCache.set(summaryCacheKey, {
					dbStatKey: summaryStatKey,
					state: {
						found: true,
						fingerprint: `${summaryStepCount}:${Math.floor(summaryModifiedMs)}`,
						modifiedAt: summaryModifiedMs,
						sizeBytes: summaryStepCount,
					},
				});
			}
		} catch {
			// Fall back to file stats if summary DB is locked or absent
		}
		const modifiedAt = Math.max(stat.mtimeMs, walMtimeMs, txMtimeMs, summaryModifiedMs);
		return {
			found: true,
			fingerprint: `${stat.size}:${Math.floor(stat.mtimeMs)}:${walSize}:${Math.floor(walMtimeMs)}:${txSize}:${Math.floor(txMtimeMs)}:${summaryStepCount}:${Math.floor(summaryModifiedMs)}`,
			modifiedAt: Math.round(modifiedAt),
			sizeBytes: stat.size + walSize + txSize + summaryStepCount,
		};
	}

	// 3. Claude Code JSONL
	if (provider === 'claude-code') {
		const claudeProjectsRoot = path.join(configDir ?? path.join(homeDir, '.claude'), 'projects');
		const cached = resolvedSessionPathCache.get(cacheKey);
		if (cached) {
			const hit = await statFileSyncStateAsync(cached);
			if (hit.found) return hit;
			resolvedSessionPathCache.delete(cacheKey);
		}
		if (cwd) {
			const directPath = path.join(
				claudeProjectsRoot,
				encodeClaudeProjectPath(cwd),
				`${sessionId}.jsonl`
			);
			const direct = await statFileSyncStateAsync(directPath);
			if (direct.found) {
				cacheResolvedPath(cacheKey, directPath);
				return direct;
			}
		}
		if (isNegativelyCached(cacheKey)) return notFound;
		const foundPath = await findFileInSubdirs(
			claudeProjectsRoot,
			(f) => f === `${sessionId}.jsonl`
		);
		if (!foundPath) {
			recordNegativeLookup(cacheKey);
			return notFound;
		}
		cacheResolvedPath(cacheKey, foundPath);
		return statFileSyncStateAsync(foundPath);
	}

	// 4. Codex JSONL rollout
	if (provider === 'codex') {
		const cached = resolvedSessionPathCache.get(cacheKey);
		if (cached) {
			const hit = await statFileSyncStateAsync(cached);
			if (hit.found) return hit;
			resolvedSessionPathCache.delete(cacheKey);
		}
		if (isNegativelyCached(cacheKey)) return notFound;
		const foundPath = await findCodexRolloutPath(homeDir, sessionId, configDir);
		if (!foundPath) {
			recordNegativeLookup(cacheKey);
			return notFound;
		}
		cacheResolvedPath(cacheKey, foundPath);
		return statFileSyncStateAsync(foundPath);
	}

	// 5. OpenCode & Kilo SQLite (stat-gated: zero SQLite open if DB + WAL are unchanged!)
	if (provider === 'opencode' || provider === 'kilo') {
		const dbName = provider === 'kilo' ? 'kilo.db' : 'opencode.db';
		const candidates = [
			path.join(homeDir, '.local', 'share', provider, dbName),
			...(process.env.XDG_DATA_HOME && homeDir === os.homedir()
				? [path.join(process.env.XDG_DATA_HOME, provider, dbName)]
				: []),
		];
		let dbPath: string | null = null;
		let dbStat: fs.Stats | null = null;
		for (const candidate of candidates) {
			try {
				dbStat = await fsPromises.stat(candidate);
				dbPath = candidate;
				break;
			} catch {
				// Try next candidate
			}
		}
		if (!dbPath || !dbStat) return notFound;

		let walKey = '0:0';
		try {
			const walStat = await fsPromises.stat(`${dbPath}-wal`);
			walKey = `${walStat.size}:${Math.floor(walStat.mtimeMs)}`;
		} catch {
			// WAL absent
		}
		const dbStatKey = `${dbStat.size}:${Math.floor(dbStat.mtimeMs)}:${walKey}`;
		const cachedSqlite = sqliteSyncStateCache.get(cacheKey);
		if (cachedSqlite && cachedSqlite.dbStatKey === dbStatKey) {
			return cachedSqlite.state;
		}

		let db: Database.Database | null = null;
		try {
			db = openReadonlySqlite(dbPath, 50);
			const row = db
				.prepare('SELECT time_updated FROM session WHERE id = ? LIMIT 1')
				.get(sessionId) as { time_updated?: number } | undefined;
			if (!row) {
				sqliteSyncStateCache.set(cacheKey, { dbStatKey, state: notFound });
				return notFound;
			}
			const modifiedAt = Number(row.time_updated) || 0;
			let msgCount = 0;
			try {
				const countRow = db
					.prepare('SELECT COUNT(*) AS cnt FROM message WHERE session_id = ?')
					.get(sessionId) as { cnt?: number } | undefined;
				msgCount = Number(countRow?.cnt) || 0;
			} catch {
				// Message count optional
			}
			const state: OmpSessionSyncState = {
				found: true,
				fingerprint: `${modifiedAt}:${msgCount}`,
				modifiedAt: Math.round(modifiedAt),
				sizeBytes: dbStat.size + msgCount,
			};
			if (sqliteSyncStateCache.size >= MAX_PATH_CACHE) {
				const oldest = sqliteSyncStateCache.keys().next().value;
				if (oldest) sqliteSyncStateCache.delete(oldest);
			}
			sqliteSyncStateCache.set(cacheKey, { dbStatKey, state });
			return state;
		} catch {
			return notFound;
		} finally {
			try {
				db?.close();
			} catch {
				// Ignore close error
			}
		}
	}

	// 6. Copilot CLI events.jsonl
	if (provider === 'copilot-cli') {
		const eventsPath = path.join(
			configDir ?? path.join(homeDir, '.copilot'),
			'session-state',
			sessionId,
			'events.jsonl'
		);
		return statFileSyncStateAsync(eventsPath);
	}

	// 7. Factory Droid JSONL
	if (provider === 'factory-droid') {
		const cached = resolvedSessionPathCache.get(cacheKey);
		if (cached) {
			const hit = await statFileSyncStateAsync(cached);
			if (hit.found) return hit;
			resolvedSessionPathCache.delete(cacheKey);
		}
		if (isNegativelyCached(cacheKey)) return notFound;
		const foundPath = await findFileInSubdirs(
			path.join(homeDir, '.factory', 'sessions'),
			(f) => f === `${sessionId}.jsonl`
		);
		if (!foundPath) {
			recordNegativeLookup(cacheKey);
			return notFound;
		}
		cacheResolvedPath(cacheKey, foundPath);
		return statFileSyncStateAsync(foundPath);
	}

	// 8. Grok CLI chat_history.jsonl / summary.json
	if (provider === 'grok') {
		const cached = resolvedSessionPathCache.get(cacheKey);
		if (cached) {
			const hit = await statFileSyncStateAsync(cached);
			if (hit.found) return hit;
			resolvedSessionPathCache.delete(cacheKey);
		}
		if (isNegativelyCached(cacheKey)) return notFound;
		const root = path.join(configDir ?? path.join(homeDir, '.grok'), 'sessions');
		let cwdDirs: fs.Dirent[];
		try {
			cwdDirs = await fsPromises.readdir(root, { withFileTypes: true });
		} catch {
			recordNegativeLookup(cacheKey);
			return notFound;
		}
		for (const d of cwdDirs) {
			if (!d.isDirectory()) continue;
			const historyPath = path.join(root, d.name, sessionId, 'chat_history.jsonl');
			const historyHit = await statFileSyncStateAsync(historyPath);
			if (historyHit.found) {
				cacheResolvedPath(cacheKey, historyPath);
				return historyHit;
			}
			const summaryPath = path.join(root, d.name, sessionId, 'summary.json');
			const summaryHit = await statFileSyncStateAsync(summaryPath);
			if (summaryHit.found) {
				cacheResolvedPath(cacheKey, summaryPath);
				return summaryHit;
			}
		}
		recordNegativeLookup(cacheKey);
	}

	return notFound;
}
