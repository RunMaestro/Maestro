/**
 * crewLiveActivity - Pure live-activity, tool-invocation, and operating-persona extraction
 * helpers shared across Crew HQ Live Stage (`CrewStageView` and `CrewLiveSessionsPanel`).
 *
 * Bridges Maestro's live `Session` / `AITab` / `LogEntry` / `thoughtStreamStore` state into:
 * - Accurate elapsed durations (converting ms -> whole seconds before `formatElapsedTimeColon`).
 * - Rich tool invocations & shell commands (combining `tab.logs` `source === 'tool'` metadata
 *   with `thoughtStreamStore` events so users see actual commands, file paths, subagent roles,
 *   and output previews - never bare wrapper tokens like `sub_agent_invoked`).
 * - Real-time Crew persona detection (`[CREW-DRAFT]`, `SKILL.md` reads, wire envelopes,
 *   `/persona` commands, subagent roles, and alter-ego mentions) so Live Stage and the Roster
 *   Strip show exactly which Crew personas are actively operating in each session.
 */

import type { AITab, LogEntry, Session } from '../../types';
import type {
	CrewGraphModel,
	CrewPersonaProfile,
	CrewTaskSession,
} from '../../../shared/crew/types';
import { CREW_BUILTIN_PERSONA_CATALOG, isValidCrewPersonaId } from '../../../shared/crew/constants';
import {
	formatElapsedTimeColon,
	truncateAtWordBoundary,
	truncateCommand,
	truncatePath,
} from '../../../shared/formatters';
import {
	describeToolActivity,
	describeToolActivityStatus,
	type ToolActivityLabel,
	type ToolActivityStatus,
} from '../../../shared/toolActivityLabel';
import { summarizeToolInput, summarizeToolOutput } from '../TerminalOutput/utils/toolSummaries';
import { isToolEvent, type StreamEvent, type ThoughtBuffer } from '../../stores/thoughtStreamStore';
import { stripCrewDraftPreamble } from './CrewSquadDraftPicker';
import { sanitizeBoardDisplayText } from './crewTheme';

export interface DetectedTabCrewBadge {
	presetId: string;
	personas: string[];
	label: string;
}

export type ToolAttributionConfidence = 'exact' | 'inferred' | 'shared_tab';

export interface LiveToolInvocation {
	id: string;
	toolName: string;
	verb: string;
	target: string;
	targetIsCode: boolean;
	/** Full structured command, path, or subagent detail when available. */
	commandOrDetail: string | null;
	/** Optional short description from tool input. */
	description: string | null;
	/** Optional summarized stdout / tool result preview. */
	outputPreview: string | null;
	status: ToolActivityStatus;
	timestamp: number;
	/** True when this event is a bare wrapper (e.g. `sub_agent_invoked`) with zero detail. */
	isBareWrapper: boolean;
	/** Resolved executing persona ID (open string), or `null` for honest `shared_tab` fallback. */
	personaId: string | null;
	/** Attribution confidence tier (`exact`, `inferred`, or `shared_tab`). */
	attributionConfidence: ToolAttributionConfidence;
	/** Parent subagent spawn tool call ID when invoked inside a subagent. */
	parentToolUseId: string | null;
	/** True when this invocation spawned a subagent (e.g. `Agent`, `Task`, `invoke_subagent`). */
	isSubagentSpawn?: boolean;
	/** Resolved target Crew persona ID when this invocation spawned a subagent. */
	subagentTargetPersonaId?: string | null;
	/** True when this invocation belongs to a verifier/auditor/postmortem/reviewer role. */
	isVerifierRole?: boolean;
}

export type CrewGraphTaskOwner = Pick<
	CrewTaskSession,
	'taskId' | 'maestroSessionId' | 'maestroTabId'
>;

export interface ExtractTabToolInvocationsOptions {
	roster?: readonly CrewPersonaProfile[];
	graph?: CrewGraphModel | null;
	/**
	 * Optional task/session ownership context for `graph`.
	 * Scopes Tier 2 `ownedPaths` exact attribution strictly to the task/session that owns `graph`
	 * so an unrelated session's file read is never marked `exact` for a persona from another graph.
	 */
	activeTask?: CrewGraphTaskOwner | null;
	/** Owning Maestro session ID of the tab being inspected. */
	sessionId?: string | null;
	/** Optional explicit task ID expected for `graph`. */
	taskId?: string | null;
	/** Optional explicit owning session ID of `graph` when `activeTask` is omitted. */
	graphSessionId?: string | null;
	/** Optional explicit owning tab ID of `graph` when `activeTask` is omitted. */
	graphTabId?: string | null;
	/** Optional 0-based `tab.logs` index to begin scanning from (overrides the default 120/200 tail window). */
	logStartIndex?: number;
}

export interface SessionUnifiedToolInvocation extends LiveToolInvocation {
	sessionId: string;
	sessionName: string;
	tabId: string;
	tabName: string;
}

export interface DetectedOperatingPersona {
	personaId: string;
	displayName: string;
	alterEgoName: string;
	squad: string;
	source: 'draft' | 'skill_read' | 'wire_envelope' | 'subagent' | 'mention';
	sessionId: string;
	sessionName: string;
	tabId: string;
	tabName: string;
	isWorking: boolean;
	currentActivity: string | null;
}

const CREW_DRAFT_HEADER_INLINE_RE = /\[CREW-DRAFT\s+([^\]]{1,512})\]/i;
const CREW_SKILL_PATH_RE =
	/(?:plugins|skills|agents(?:\.disabled)?)[\\/]([a-z0-9_-]{2,48})(?:[\\/](?:skills[\\/][a-z0-9_-]{2,48}[\\/])?SKILL\.md|\.md)\b/gi;
const CREW_PLUGIN_SKILL_DIRECT_RE =
	/(?:^|[\s"'`(/\\])(?:plugins|skills)[\\/]([a-z0-9_-]{2,48})(?:[\\/][^\\/\s"'`]+)*[\\/]SKILL\.md\b/gi;
const CREW_WIRE_ENVELOPE_RE = /\[([A-Z][A-Z0-9_]{2,31})-[A-Z][A-Z0-9_-]{1,31}\]/g;
const CREW_SLASH_RE = /(?:^|[\s(`"'])\/([a-z][a-z0-9_-]{1,47})\b/gi;
const CREW_ROLE_PHRASE_RE =
	/\b(?:You are|Read the|Act as|Persona:|Subagent\s*\()\s*([A-Za-z][A-Za-z0-9 _-]{1,40})/gi;

const BARE_WRAPPER_TOOLS = new Set(['subagentinvoked', 'subagent', 'tool', 'step', 'agentstep']);
const SUBAGENT_SPAWN_TOOLS = new Set([
	'task',
	'subagent',
	'invokesubagent',
	'agent',
	'subagentinvoked',
]);
const CREW_SUBAGENT_LABEL_TOOLS = new Set([
	'task',
	'agent',
	'dispatchagent',
	'invokesubagent',
	'subagentinvoked',
	'subagent',
	'spawnsubagent',
	'spawnagent',
]);
const CREW_TOOL_TARGET_MAX_LEN = 72;
const NON_PERSONA_PLUGIN_SLUGS = new Set(['crew', 'crew-flashmob']);

function firstNonEmptyString(
	record: Record<string, unknown>,
	keys: readonly string[]
): string | undefined {
	for (const key of keys) {
		const val = record[key];
		if (typeof val === 'string' && val.trim().length > 0) {
			return val.trim();
		}
	}
	return undefined;
}

/**
 * Crew-specific enrichment over shared `describeToolActivity`:
 * - Formats subagent spawn tools (`Task`, `Agent`, `invoke_subagent`, `sub_agent_invoked`, etc.)
 *   with explicit `Subagent (<Role>)` verb and role/brief target.
 * - Handles PascalCase `Path` and `toolSummary` / `description` / `summary` fallbacks without
 *   modifying shared `src/shared/toolActivityLabel.ts`.
 */
export function describeCrewToolActivity(toolName: string, input: unknown): ToolActivityLabel {
	const name = (toolName || '').trim();
	const normalized = normalizeBareName(name);
	const record: Record<string, unknown> =
		input && typeof input === 'object' && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: {};
	const rawInput = typeof input === 'string' && input.trim() ? input.trim() : undefined;
	const toolSummary = firstNonEmptyString(record, ['toolSummary', 'description', 'summary']);

	if (CREW_SUBAGENT_LABEL_TOOLS.has(normalized)) {
		const explicitRole = firstNonEmptyString(record, ['Role', 'role']);
		const fallbackRole = firstNonEmptyString(record, ['subagent_type', 'TypeName', 'typeName']);
		const brief = firstNonEmptyString(record, [
			'description',
			'Prompt',
			'prompt',
			'task',
			'message',
		]);
		const targetRaw = brief ?? fallbackRole ?? toolSummary ?? rawInput;
		return {
			verb: explicitRole ? `Subagent (${explicitRole})` : 'Delegated to a subagent',
			target: targetRaw ? truncateCommand(targetRaw, CREW_TOOL_TARGET_MAX_LEN) : '',
			targetIsCode: false,
		};
	}

	const base = describeToolActivity(toolName, input);
	if (base.target) {
		return base;
	}

	const pascalPath = firstNonEmptyString(record, ['Path']);
	if (pascalPath) {
		return {
			verb: base.verb,
			target: truncatePath(pascalPath, CREW_TOOL_TARGET_MAX_LEN),
			targetIsCode: true,
		};
	}

	if (toolSummary && base.verb.startsWith('Used ')) {
		return {
			verb: base.verb,
			target: truncateCommand(toolSummary, CREW_TOOL_TARGET_MAX_LEN),
			targetIsCode: false,
		};
	}

	return base;
}

/**
 * Scope `graph.nodes[].ownedPaths` Tier 2 exact attribution strictly to the task/session/tab
 * that owns `graph`. Returns `null` when `graph` belongs to another task, session, or tab so
 * unrelated sessions fall back cleanly to Tier 1 lineage, Tier 3 cursor, or Tier 4 `shared_tab`.
 */
function resolveScopedOwnedPathGraph(args: {
	graph: CrewGraphModel | null | undefined;
	activeTask?: CrewGraphTaskOwner | null;
	taskId?: string | null;
	sessionId?: string | null;
	tabId?: string | null;
	graphSessionId?: string | null;
	graphTabId?: string | null;
	multiSessionUnbound?: boolean;
}): CrewGraphModel | null {
	const {
		graph,
		activeTask,
		taskId,
		sessionId,
		tabId,
		graphSessionId,
		graphTabId,
		multiSessionUnbound = false,
	} = args;
	if (!graph || graph.nodes.length === 0) return null;

	if (taskId && graph.taskId && graph.taskId !== taskId) {
		return null;
	}
	if (activeTask && activeTask.taskId && graph.taskId && graph.taskId !== activeTask.taskId) {
		return null;
	}

	const ownerSessionId = graphSessionId ?? activeTask?.maestroSessionId ?? null;
	const ownerTabId = graphTabId ?? activeTask?.maestroTabId ?? null;

	if (ownerSessionId !== null) {
		if (!sessionId || sessionId !== ownerSessionId) {
			return null;
		}
	} else if (activeTask !== undefined && activeTask !== null && sessionId) {
		return null;
	} else if (multiSessionUnbound) {
		return null;
	}

	if (ownerTabId !== null && tabId && tabId !== ownerTabId) {
		return null;
	}

	return graph;
}

/**
 * Format an elapsed millisecond duration as `m:ss` or `h:mm:ss`.
 * Guards against invalid/future timestamps and converts ms -> whole seconds
 * (because `formatElapsedTimeColon` expects seconds, not milliseconds).
 */
export function formatElapsedDurationMs(
	startTimeMs: number | null | undefined,
	nowMs: number
): string | null {
	if (typeof startTimeMs !== 'number' || !Number.isFinite(startTimeMs) || startTimeMs <= 0) {
		return null;
	}
	const diffMs = Math.max(0, nowMs - startTimeMs);
	const totalSeconds = Math.floor(diffMs / 1000);
	return formatElapsedTimeColon(totalSeconds);
}

/** Parse any `[CREW-DRAFT ...]` header from a tab's recent user prompts. */
export function extractTabCrewBadge(tab: AITab): DetectedTabCrewBadge | null {
	const logs = tab.logs ?? [];
	for (let i = logs.length - 1; i >= 0 && i >= logs.length - 16; i -= 1) {
		const entry = logs[i];
		if (!entry || entry.source !== 'user' || !entry.text) continue;
		const match = CREW_DRAFT_HEADER_INLINE_RE.exec(entry.text);
		if (!match) continue;
		const attrs = match[1];
		const presetMatch = /\bpreset=([a-z0-9_-]+)/i.exec(attrs);
		const personasMatch = /\bpersonas=([a-z0-9_,-]+)/i.exec(attrs);
		const presetId = (presetMatch?.[1] ?? 'custom').toLowerCase();
		const rawPersonas = (personasMatch?.[1] ?? '').toLowerCase();
		if (presetId === 'auto' && (rawPersonas === 'auto' || rawPersonas === '')) {
			return { presetId: 'auto', personas: [], label: 'Crew: Auto' };
		}
		const personas = rawPersonas
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean);
		const label =
			presetId === 'custom'
				? `Crew: ${personas.length} persona${personas.length === 1 ? '' : 's'}`
				: `Crew: ${presetId}`;
		return { presetId, personas, label };
	}
	return null;
}

/** Extract the latest user task/prompt from an AI tab, stripping any `[CREW-DRAFT]` wrapper. */
export function extractTabCurrentTask(tab: AITab, maxChars = 180): string | null {
	const logs = tab.logs ?? [];
	for (let i = logs.length - 1; i >= 0; i -= 1) {
		const entry = logs[i];
		if (!entry || entry.source !== 'user' || !entry.text) continue;
		const cleaned = sanitizeBoardDisplayText(stripCrewDraftPreamble(entry.text))
			.replace(/\s+/g, ' ')
			.trim();
		if (cleaned.length > 0) {
			return truncateAtWordBoundary(cleaned, maxChars);
		}
	}
	return null;
}

/**
 * Extract the latest non-tool assistant/error prose message from `tab.logs`.
 * Explicitly skips `source === 'tool'` entries so raw tool names like `sub_agent_invoked`
 * are NEVER rendered as "Latest output".
 */
export function extractTabLatestAssistantSummary(tab: AITab, maxChars = 160): string | null {
	if (tab.agentError?.message) {
		return truncateAtWordBoundary(sanitizeBoardDisplayText(tab.agentError.message), maxChars);
	}
	const logs = tab.logs ?? [];
	for (let i = logs.length - 1; i >= 0; i -= 1) {
		const entry = logs[i];
		if (!entry || !entry.text) continue;
		if (entry.source === 'user' || entry.source === 'tool' || entry.source === 'thinking') {
			continue;
		}
		const cleaned = sanitizeBoardDisplayText(entry.text).replace(/\s+/g, ' ').trim();
		if (cleaned.length > 0) {
			return truncateAtWordBoundary(cleaned, maxChars);
		}
	}
	return null;
}

function getTabStreamEvents(
	buffer: ThoughtBuffer | undefined,
	tabId: string,
	totalTabsInSession: number
): StreamEvent[] {
	if (!buffer || buffer.entries.length === 0) return [];
	const direct = buffer.entries.filter((e) => e.tabId === tabId);
	if (direct.length > 0) return direct;
	// Legacy fallback applies strictly to untagged events lacking a tabId; tagged events
	// belonging to another (e.g. hidden or closed) tab must never leak into this tab.
	if (totalTabsInSession <= 1) {
		return buffer.entries.filter((e) => !e.tabId || e.tabId.trim() === '');
	}
	return [];
}

function isValidTimestamp(ts: unknown): ts is number {
	return typeof ts === 'number' && Number.isFinite(ts);
}

function pickTimestamp(...candidates: Array<number | null | undefined>): number {
	for (const ts of candidates) {
		if (isValidTimestamp(ts)) return ts;
	}
	return 0;
}

/** Deterministic FNV-1a 32-bit hex digest (8 chars) for anchoring stable prompt run IDs. */
function hashPromptContent(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

const MAX_TOOLS_PER_PROMPT = 80;

function normalizeBareName(name: string): string {
	return name.toLowerCase().replace(/[-_\s]/g, '');
}

function normalizeToolLookupId(id: string): string {
	const trimmed = id.trim();
	return trimmed.startsWith('tool-') ? trimmed.slice(5) : trimmed;
}

function isSubagentSpawnToolName(toolName: string): boolean {
	return SUBAGENT_SPAWN_TOOLS.has(normalizeBareName(toolName));
}

function normalizeSkillSlug(rawSlug: string): string {
	return rawSlug.toLowerCase().replace(/-redteam$|-verify$|-postmortem$/, '');
}

function serializeToolInputForAttribution(input: unknown, maxLen = 4000): string {
	if (typeof input === 'string') return input.slice(0, maxLen);
	if (input === null || input === undefined) return '';
	try {
		return JSON.stringify(input).slice(0, maxLen);
	} catch {
		return '';
	}
}

function normalizePathForOwnedMatch(rawPath: string): string {
	return rawPath
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\.\//, '')
		.replace(/\/+/g, '/')
		.replace(/\/$/, '');
}

function extractCandidatePathsFromTool(
	input: unknown,
	target: string,
	commandOrDetail: string | null
): string[] {
	const paths: string[] = [];
	const pushIfString = (val: unknown) => {
		if (typeof val === 'string' && val.trim().length > 0) {
			paths.push(val.trim());
		}
	};
	if (input && typeof input === 'object' && !Array.isArray(input)) {
		const rec = input as Record<string, unknown>;
		for (const key of [
			'file_path',
			'filePath',
			'path',
			'Path',
			'target_file',
			'TargetFile',
			'AbsolutePath',
			'SearchPath',
			'notebook_path',
			'cwd',
		]) {
			pushIfString(rec[key]);
		}
		if (Array.isArray(rec.paths)) {
			for (const p of rec.paths) pushIfString(p);
		}
	}
	if (target) paths.push(target);
	if (commandOrDetail && commandOrDetail !== target) paths.push(commandOrDetail);
	return paths;
}

function extractDirectSkillPersona(text: string, index: PersonaLookupIndex): string | null {
	if (!text) return null;
	const matched = new Set<string>();

	for (const m of text.matchAll(CREW_PLUGIN_SKILL_DIRECT_RE)) {
		const slug = normalizeSkillSlug(m[1]);
		if (NON_PERSONA_PLUGIN_SLUGS.has(slug)) continue;
		const resolved = index.aliasToId.get(slug) ?? (isValidCrewPersonaId(slug) ? slug : undefined);
		if (resolved) matched.add(resolved);
	}

	for (const m of text.matchAll(CREW_SKILL_PATH_RE)) {
		const slug = normalizeSkillSlug(m[1]);
		if (NON_PERSONA_PLUGIN_SLUGS.has(slug)) continue;
		const resolved = index.aliasToId.get(slug);
		if (resolved) matched.add(resolved);
	}

	return matched.size === 1 ? [...matched][0] : null;
}

function extractUniqueWirePersona(text: string, index: PersonaLookupIndex): string | null {
	if (!text) return null;
	const matched = new Set<string>();
	for (const m of text.matchAll(CREW_WIRE_ENVELOPE_RE)) {
		const stem = m[1].toUpperCase();
		if (stem === 'CREW') continue;
		const resolved = index.envelopeToId.get(stem) ?? index.aliasToId.get(stem.toLowerCase());
		if (resolved) matched.add(resolved);
	}
	return matched.size === 1 ? [...matched][0] : null;
}

function pathMatchesOwnedPrefix(normToolPath: string, normOwnedPath: string): boolean {
	if (!normToolPath || !normOwnedPath) return false;
	if (normToolPath === normOwnedPath) return true;
	if (normToolPath.startsWith(`${normOwnedPath}/`)) return true;
	if (normToolPath.endsWith(`/${normOwnedPath}`)) return true;
	if (normToolPath.includes(`/${normOwnedPath}/`)) return true;
	return false;
}

function extractUniqueOwnedPathPersona(
	candidatePaths: readonly string[],
	graph: CrewGraphModel | null | undefined
): string | null {
	if (!graph || graph.nodes.length === 0 || candidatePaths.length === 0) return null;
	const normCandidates = candidatePaths.map(normalizePathForOwnedMatch).filter((p) => p.length > 0);
	if (normCandidates.length === 0) return null;

	let bestLength = 0;
	const bestPersonas = new Set<string>();

	for (const node of graph.nodes) {
		const personaId = node.personaId?.trim().toLowerCase();
		if (!personaId || node.ownedPaths.length === 0) continue;
		for (const rawOwned of node.ownedPaths) {
			const normOwned = normalizePathForOwnedMatch(rawOwned);
			if (!normOwned) continue;
			for (const candidate of normCandidates) {
				if (!pathMatchesOwnedPrefix(candidate, normOwned)) continue;
				if (normOwned.length > bestLength) {
					bestLength = normOwned.length;
					bestPersonas.clear();
					bestPersonas.add(personaId);
				} else if (normOwned.length === bestLength) {
					bestPersonas.add(personaId);
				}
			}
		}
	}

	return bestPersonas.size === 1 ? [...bestPersonas][0] : null;
}

function detectPersonaInShortLabel(raw: string, index: PersonaLookupIndex): string | null {
	const cleaned = raw.trim().toLowerCase();
	if (!cleaned) return null;
	const direct = index.aliasToId.get(cleaned) ?? index.aliasToId.get(cleaned.replace(/\s+/g, '-'));
	if (direct) return direct;

	const tokens = cleaned
		.replace(/[^a-z0-9 _-]+/g, ' ')
		.split(/\s+/)
		.filter(Boolean);
	for (let i = 0; i < tokens.length; i += 1) {
		const single = index.aliasToId.get(normalizeSkillSlug(tokens[i]));
		if (single) return single;
		if (i + 1 < tokens.length) {
			const pair = index.aliasToId.get(`${tokens[i]} ${tokens[i + 1]}`);
			if (pair) return pair;
		}
	}
	return null;
}

const VERIFIER_SUBAGENT_CUE_RE =
	/(?:-(?:postmortem|verifier|reviewer|auditor|redteam|audit)\b|\bread-only verifier\b|\bpre-mortem verify\b|\bverification gate\b)/i;

function isVerifierSubagentInput(input: unknown): boolean {
	if (input && typeof input === 'object' && !Array.isArray(input)) {
		const rec = input as Record<string, unknown>;
		for (const field of [
			'subagent_type',
			'subagentType',
			'role',
			'Role',
			'description',
			'Description',
			'prompt',
			'Prompt',
		]) {
			const val = rec[field];
			if (typeof val === 'string' && VERIFIER_SUBAGENT_CUE_RE.test(val)) {
				return true;
			}
		}
		return false;
	}
	return typeof input === 'string' && VERIFIER_SUBAGENT_CUE_RE.test(input);
}

function detectSubagentSpawnPersona(input: unknown, index: PersonaLookupIndex): string | null {
	if (input && typeof input === 'object' && !Array.isArray(input)) {
		const rec = input as Record<string, unknown>;
		for (const field of ['role', 'Role', 'subagent_type', 'subagentType', 'agent', 'persona']) {
			const val = rec[field];
			if (typeof val === 'string' && val.trim()) {
				const fromLabel = detectPersonaInShortLabel(val, index);
				if (fromLabel) return fromLabel;
				const fromSkill = extractDirectSkillPersona(val, index);
				if (fromSkill) return fromSkill;
			}
		}
		for (const field of ['description', 'Description', 'prompt', 'Prompt']) {
			const val = rec[field];
			if (typeof val === 'string' && val.trim()) {
				const fromSkill = extractDirectSkillPersona(val, index);
				if (fromSkill) return fromSkill;
				const found = new Map<string, DetectedOperatingPersona['source']>();
				scanTextForPersonaIds(val, index, found);
				if (found.size >= 1) {
					return [...found.keys()][0];
				}
			}
		}
	}

	const serialized = serializeToolInputForAttribution(input, 3000);
	if (!serialized) return null;
	const fromSkill = extractDirectSkillPersona(serialized, index);
	if (fromSkill) return fromSkill;
	const found = new Map<string, DetectedOperatingPersona['source']>();
	scanTextForPersonaIds(serialized, index, found);
	return found.size >= 1 ? [...found.keys()][0] : null;
}

function detectCursorSignalsInText(
	text: string,
	index: PersonaLookupIndex
): { count: number; personaId: string | null } {
	if (!text) return { count: 0, personaId: null };
	const found = new Map<string, DetectedOperatingPersona['source']>();
	scanTextForPersonaIds(text, index, found);
	const directSkill = extractDirectSkillPersona(text, index);
	if (directSkill && !found.has(directSkill)) {
		found.set(directSkill, 'skill_read');
	}
	if (found.size === 1) {
		return { count: 1, personaId: [...found.keys()][0] };
	}
	return { count: found.size, personaId: null };
}

function resolveParentPersonaFromChain(
	parentToolUseId: string,
	parentPersonaMap: ReadonlyMap<string, string>,
	parentChainMap: ReadonlyMap<string, string>
): string | null {
	let current: string | undefined = normalizeToolLookupId(parentToolUseId);
	const visited = new Set<string>();
	for (let depth = 0; depth < 8 && current; depth += 1) {
		if (visited.has(current)) break;
		visited.add(current);
		const hit = parentPersonaMap.get(current) ?? parentPersonaMap.get(`tool-${current}`);
		if (hit) return hit;
		current = parentChainMap.get(current);
	}
	return null;
}

/**
 * Convert a `LogEntry` with `source === 'tool'` into a rich `LiveToolInvocation` carrying
 * the real verb, target, full command/input detail, output preview, and attribution metadata.
 */
function toolLogToInvocation(
	entry: LogEntry,
	attribution: {
		personaId: string | null;
		attributionConfidence: ToolAttributionConfidence;
		parentToolUseId: string | null;
		isSubagentSpawn?: boolean;
		subagentTargetPersonaId?: string | null;
		isVerifierRole?: boolean;
	}
): LiveToolInvocation {
	const toolName = (entry.text || 'tool').trim();
	const toolState = entry.metadata?.toolState;
	const input = toolState?.input;
	const label = describeCrewToolActivity(toolName, input);
	const inputSummary = summarizeToolInput(input);
	const outputPreview = summarizeToolOutput(toolState?.output);
	const status = describeToolActivityStatus(toolState);

	const commandOrDetail = inputSummary?.detail
		? sanitizeBoardDisplayText(inputSummary.detail).trim()
		: label.target || null;
	const description = inputSummary?.description
		? sanitizeBoardDisplayText(inputSummary.description).trim()
		: null;
	const isBareWrapper =
		BARE_WRAPPER_TOOLS.has(normalizeBareName(toolName)) &&
		!label.target &&
		!commandOrDetail &&
		!description &&
		!outputPreview;

	return {
		id: entry.id,
		toolName,
		verb: label.verb,
		target: label.target ? sanitizeBoardDisplayText(label.target) : '',
		targetIsCode: label.targetIsCode,
		commandOrDetail,
		description,
		outputPreview: outputPreview ? sanitizeBoardDisplayText(outputPreview) : null,
		status,
		timestamp: isValidTimestamp(entry.timestamp) ? entry.timestamp : 0,
		isBareWrapper,
		personaId: attribution.personaId,
		attributionConfidence: attribution.attributionConfidence,
		parentToolUseId: attribution.parentToolUseId,
		isSubagentSpawn: attribution.isSubagentSpawn,
		subagentTargetPersonaId: attribution.subagentTargetPersonaId,
		isVerifierRole: attribution.isVerifierRole,
	};
}

/**
 * Build a chronological list of rich, persona-attributed tool invocations & commands for a tab,
 * merging `tab.logs` (`source === 'tool'` with full input/output metadata) and live
 * `thoughtStreamStore` events via the 4-tier deterministic attribution pipeline:
 * - Tier 1 (`exact`): Subagent lineage via `entry.metadata.parentToolUseId`.
 * - Tier 2 (`exact`): Direct `plugins/<id>/.../SKILL.md`, `[PERSONA-...]` wire envelope, or unique `graph.nodes[i].ownedPaths` prefix.
 * - Tier 3 (`inferred`): Chronological turn cursor across `tab.logs` + `ThoughtBuffer.entries`.
 * - Tier 4 (`shared_tab`): Honest fallback (`personaId: null`) rather than cross-persona cloning.
 */
export function extractTabToolInvocations(
	tab: AITab,
	buffer: ThoughtBuffer | undefined,
	totalTabsInSession: number,
	maxItems = 8,
	options?: ExtractTabToolInvocationsOptions
): LiveToolInvocation[] {
	const roster = options?.roster ?? [];
	const graph = options?.graph ?? null;
	const ownedPathGraph = resolveScopedOwnedPathGraph({
		graph,
		activeTask: options?.activeTask,
		taskId: options?.taskId,
		sessionId: options?.sessionId,
		tabId: tab.id,
		graphSessionId: options?.graphSessionId,
		graphTabId: options?.graphTabId,
	});
	const index = buildPersonaLookupIndex(roster, graph);
	const logs = tab.logs ?? [];

	// Pre-pass across all tab logs to index subagent spawn parent IDs and parent chains
	// so long-running subagents retain Tier 1 lineage even beyond the recent 120-entry window.
	const referencedParentIds = new Set<string>();
	const parentChainMap = new Map<string, string>();
	for (const entry of logs) {
		if (!entry || entry.source !== 'tool') continue;
		const parentRaw = entry.metadata?.parentToolUseId?.trim();
		if (parentRaw) {
			const normParent = normalizeToolLookupId(parentRaw);
			referencedParentIds.add(normParent);
			parentChainMap.set(normalizeToolLookupId(entry.id), normParent);
		}
	}

	const parentPersonaMap = new Map<string, string>();
	const parentVerifierMap = new Map<string, boolean>();
	const spawnToolEntryIds = new Set<string>();
	for (const entry of logs) {
		if (!entry || entry.source !== 'tool') continue;
		const normId = normalizeToolLookupId(entry.id);
		const isSpawn = referencedParentIds.has(normId) || isSubagentSpawnToolName(entry.text || '');
		if (!isSpawn) continue;
		spawnToolEntryIds.add(entry.id);
		const isVerifierSpawn = isVerifierSubagentInput(entry.metadata?.toolState?.input);
		if (isVerifierSpawn) {
			parentVerifierMap.set(normId, true);
			parentVerifierMap.set(`tool-${normId}`, true);
		}
		const detected = detectSubagentSpawnPersona(entry.metadata?.toolState?.input, index);
		if (detected) {
			parentPersonaMap.set(normId, detected);
			parentPersonaMap.set(`tool-${normId}`, detected);
		}
	}

	// Build unified chronological timeline over recent logs (extending back to the latest user prompt
	// when nearby, or honoring an explicit `logStartIndex` for multi-turn prompt extraction) + live
	// thoughtStreamStore events for this tab.
	let startIdx: number;
	if (typeof options?.logStartIndex === 'number' && Number.isFinite(options.logStartIndex)) {
		startIdx = Math.max(0, Math.min(logs.length, Math.floor(options.logStartIndex)));
	} else {
		startIdx = Math.max(0, logs.length - 120);
		for (let i = startIdx; i >= Math.max(0, logs.length - 200); i -= 1) {
			if (logs[i]?.source === 'user') {
				startIdx = i;
				break;
			}
		}
	}

	type TimelineItem =
		| { kind: 'log'; entry: LogEntry; timestamp: number; order: number }
		| { kind: 'stream'; event: StreamEvent; timestamp: number; order: number };

	const timeline: TimelineItem[] = [];
	for (let i = startIdx; i < logs.length; i += 1) {
		const entry = logs[i];
		if (!entry) continue;
		timeline.push({
			kind: 'log',
			entry,
			timestamp: isValidTimestamp(entry.timestamp) ? entry.timestamp : 0,
			order: i,
		});
	}

	const streamEvents = getTabStreamEvents(buffer, tab.id, totalTabsInSession);
	for (let i = 0; i < streamEvents.length; i += 1) {
		const ev = streamEvents[i];
		timeline.push({
			kind: 'stream',
			event: ev,
			timestamp: isValidTimestamp(ev.timestamp) ? ev.timestamp : 0,
			order: 1_000_000 + i,
		});
	}

	timeline.sort((a, b) => a.timestamp - b.timestamp || a.order - b.order);

	const byKey = new Map<string, LiveToolInvocation>();
	let activeCursorPersonaId: string | null = null;

	const resolveTier2 = (
		toolTextForDirectSignals: string,
		candidatePaths: readonly string[],
		allowSkillAndWire: boolean
	): { personaId: string; updatesCursor: boolean } | null => {
		if (allowSkillAndWire) {
			const skillPersona = extractDirectSkillPersona(toolTextForDirectSignals, index);
			if (skillPersona) return { personaId: skillPersona, updatesCursor: true };

			const wirePersona = extractUniqueWirePersona(toolTextForDirectSignals, index);
			if (wirePersona) return { personaId: wirePersona, updatesCursor: true };
		}

		const ownedPersona = extractUniqueOwnedPathPersona(candidatePaths, ownedPathGraph);
		if (ownedPersona) return { personaId: ownedPersona, updatesCursor: false };

		return null;
	};

	for (const item of timeline) {
		if (item.kind === 'log') {
			const { entry } = item;
			if (entry.source !== 'tool') {
				// Non-tool log entry: update chronological Tier 3 turn cursor when unambiguous
				if (entry.metadata?.parentToolUseId) continue;
				const signal = detectCursorSignalsInText(entry.text || '', index);
				if (entry.source === 'user') {
					// New user turn: set cursor on single persona, or reset to null on multi-persona / neutral prompt
					activeCursorPersonaId = signal.count === 1 ? signal.personaId : null;
				} else if (signal.count === 1 && signal.personaId) {
					activeCursorPersonaId = signal.personaId;
				}
				continue;
			}

			const toolName = (entry.text || 'tool').trim();
			const toolState = entry.metadata?.toolState;
			const input = toolState?.input;
			const label = describeCrewToolActivity(toolName, input);
			const inputSummary = summarizeToolInput(input);
			const target = label.target ? sanitizeBoardDisplayText(label.target) : '';
			const commandOrDetail = inputSummary?.detail
				? sanitizeBoardDisplayText(inputSummary.detail).trim()
				: target || null;
			const rawInputText = serializeToolInputForAttribution(input);
			const directSignalText = [target, commandOrDetail ?? '', rawInputText]
				.filter(Boolean)
				.join(' ');
			const candidatePaths = extractCandidatePathsFromTool(input, target, commandOrDetail);

			const parentRaw = entry.metadata?.parentToolUseId?.trim() || null;
			let personaId: string | null = null;
			let attributionConfidence: ToolAttributionConfidence = 'shared_tab';

			if (parentRaw) {
				// Tier 1 (exact): Subagent lineage via parentToolUseId (never mutates top-level cursor)
				const fromParent = resolveParentPersonaFromChain(
					parentRaw,
					parentPersonaMap,
					parentChainMap
				);
				if (fromParent) {
					personaId = fromParent;
					attributionConfidence = 'exact';
				} else {
					// If parent spawn had no explicit persona, let child's direct skill/wire/ownedPath resolve & backfill
					const tier2 = resolveTier2(directSignalText, candidatePaths, true);
					if (tier2) {
						personaId = tier2.personaId;
						attributionConfidence = 'exact';
						const normParent = normalizeToolLookupId(parentRaw);
						parentPersonaMap.set(normParent, tier2.personaId);
						parentPersonaMap.set(`tool-${normParent}`, tier2.personaId);
					}
				}
			} else {
				const isSpawnParent = spawnToolEntryIds.has(entry.id);
				// Tier 2 (exact): Direct SKILL.md, [PERSONA-...] wire envelope, or unique ownedPaths prefix
				const tier2 = resolveTier2(directSignalText, candidatePaths, !isSpawnParent);
				if (tier2) {
					personaId = tier2.personaId;
					attributionConfidence = 'exact';
					if (tier2.updatesCursor) {
						activeCursorPersonaId = tier2.personaId;
					}
				} else if (activeCursorPersonaId) {
					// Tier 3 (inferred): Active chronological turn cursor
					personaId = activeCursorPersonaId;
					attributionConfidence = 'inferred';
				} else {
					// Tier 4 (shared_tab): Honest fallback
					personaId = null;
					attributionConfidence = 'shared_tab';
				}
			}

			const isSpawnEntry = spawnToolEntryIds.has(entry.id);
			const spawnTargetPersonaId = isSpawnEntry
				? (parentPersonaMap.get(normalizeToolLookupId(entry.id)) ?? null)
				: null;
			const isReportFindings = toolName.toLowerCase() === 'reportfindings';
			const isVerifierFromParent = Boolean(
				parentRaw &&
				(parentVerifierMap.get(normalizeToolLookupId(parentRaw)) ||
					parentVerifierMap.get(parentRaw))
			);
			const isVerifierRole =
				isReportFindings ||
				isVerifierFromParent ||
				(isSpawnEntry && isVerifierSubagentInput(input));

			const inv = toolLogToInvocation(entry, {
				personaId,
				attributionConfidence,
				parentToolUseId: parentRaw,
				isSubagentSpawn: isSpawnEntry,
				subagentTargetPersonaId: spawnTargetPersonaId,
				isVerifierRole,
			});
			byKey.set(inv.id, inv);
			continue;
		}

		// Live thoughtStreamStore event
		const ev = item.event;
		if (!isToolEvent(ev)) {
			const signal = detectCursorSignalsInText(ev.text, index);
			if (signal.count === 1 && signal.personaId) {
				activeCursorPersonaId = signal.personaId;
			}
			continue;
		}

		const canonicalId = ev.tool.toolCallId ? `tool-${ev.tool.toolCallId}` : ev.id;
		const existing = byKey.get(canonicalId);
		if (existing) {
			// Prefer richer metadata and attribution from tab.logs while updating live status if stream is fresher
			if (existing.status === 'running' && ev.tool.status !== 'running') {
				existing.status = ev.tool.status;
			}
			continue;
		}

		// Dedupe by same toolName + nearby timestamp (within 1.5s) only when no toolCallId
		// is present (or when both target and toolName match the same invocation).
		const target = ev.tool.label.target ? sanitizeBoardDisplayText(ev.tool.label.target) : '';
		let matchedExisting = false;
		for (const existingItem of byKey.values()) {
			if (
				existingItem.toolName === ev.tool.name &&
				Math.abs(existingItem.timestamp - ev.timestamp) <= 1500 &&
				(!ev.tool.toolCallId || (target !== '' && existingItem.target === target))
			) {
				matchedExisting = true;
				break;
			}
		}
		if (matchedExisting) continue;
		const isBareWrapper = BARE_WRAPPER_TOOLS.has(normalizeBareName(ev.tool.name)) && !target;
		const isSpawnTool = isSubagentSpawnToolName(ev.tool.name);
		const signalText = `${ev.tool.name} ${ev.tool.label.verb} ${target}`;
		const tier2 = resolveTier2(signalText, target ? [target] : [], !isSpawnTool);

		let personaId: string | null = null;
		let attributionConfidence: ToolAttributionConfidence = 'shared_tab';
		if (tier2) {
			personaId = tier2.personaId;
			attributionConfidence = 'exact';
			if (tier2.updatesCursor) {
				activeCursorPersonaId = tier2.personaId;
			}
		} else if (activeCursorPersonaId) {
			personaId = activeCursorPersonaId;
			attributionConfidence = 'inferred';
		}

		byKey.set(canonicalId, {
			id: canonicalId,
			toolName: ev.tool.name,
			verb: ev.tool.label.verb,
			target,
			targetIsCode: ev.tool.label.targetIsCode,
			commandOrDetail: target || null,
			description: null,
			outputPreview: null,
			status: ev.tool.status,
			timestamp: ev.timestamp,
			isBareWrapper,
			personaId,
			attributionConfidence,
			parentToolUseId: null,
		});
	}

	const all = Array.from(byKey.values()).sort((a, b) => a.timestamp - b.timestamp);
	// Drop empty bare wrapper events (e.g. bare `sub_agent_invoked` with no args/output)
	// whenever we have real tool invocations with actual details.
	const meaningful = all.filter((item) => !item.isBareWrapper);
	const chosen = meaningful.length > 0 ? meaningful : all;
	if (!Number.isFinite(maxItems)) return chosen;
	if (maxItems <= 0) return [];
	return chosen.slice(-Math.floor(maxItems));
}

/**
 * Merge persona-attributed tool invocations across all inspectable tabs of one session
 * (or all live sessions when `session` is `null`) cleanly without cross-persona duplication.
 */
export function extractSessionUnifiedToolInvocations(args: {
	session: Session | null;
	allSessions?: readonly Session[];
	thoughtBuffers: Record<string, ThoughtBuffer | undefined>;
	roster?: readonly CrewPersonaProfile[];
	graph?: CrewGraphModel | null;
	activeTask?: CrewGraphTaskOwner | null;
	graphSessionId?: string | null;
	graphTabId?: string | null;
	maxItems?: number;
}): SessionUnifiedToolInvocation[] {
	const {
		session,
		allSessions,
		thoughtBuffers,
		roster = [],
		graph = null,
		activeTask,
		graphSessionId,
		graphTabId,
		maxItems = 60,
	} = args;
	const targetSessions: readonly Session[] = session ? [session] : (allSessions ?? []);
	const multiSessionUnbound =
		targetSessions.length > 1 && !graphSessionId && !activeTask?.maestroSessionId;
	const deduped = new Map<string, SessionUnifiedToolInvocation>();

	for (const s of targetSessions) {
		const buffer = thoughtBuffers[s.id];
		const seenTabs = new Set<string>();
		const inspectableTabs: AITab[] = [];
		for (const t of s.aiTabs ?? []) {
			if (t.hidden && t.state !== 'busy') continue;
			if (!seenTabs.has(t.id)) {
				seenTabs.add(t.id);
				inspectableTabs.push(t);
			}
		}
		for (const orphan of s.orphanedThinkingTabs ?? []) {
			if (!seenTabs.has(orphan.id)) {
				seenTabs.add(orphan.id);
				inspectableTabs.push(orphan);
			}
		}

		const allSessionTabIds = new Set<string>();
		for (const t of s.aiTabs ?? []) {
			allSessionTabIds.add(t.id);
		}
		for (const orphan of s.orphanedThinkingTabs ?? []) {
			allSessionTabIds.add(orphan.id);
		}
		const totalSessionTabs = Math.max(inspectableTabs.length, allSessionTabIds.size);

		const sessionName = sanitizeBoardDisplayText(s.name);
		for (const tab of inspectableTabs) {
			const tabName = sanitizeBoardDisplayText(tab.name || 'Main Agent');
			const scopedGraph = resolveScopedOwnedPathGraph({
				graph,
				activeTask,
				sessionId: s.id,
				tabId: tab.id,
				graphSessionId,
				graphTabId,
				multiSessionUnbound,
			});
			const invocations = extractTabToolInvocations(tab, buffer, totalSessionTabs, maxItems, {
				roster,
				graph: scopedGraph,
				activeTask,
				sessionId: s.id,
				graphSessionId,
				graphTabId,
			});
			for (const inv of invocations) {
				const compositeKey = `${s.id}:${tab.id}:${inv.id}`;
				if (!deduped.has(compositeKey)) {
					deduped.set(compositeKey, {
						...inv,
						sessionId: s.id,
						sessionName,
						tabId: tab.id,
						tabName,
					});
				}
			}
		}
	}

	return Array.from(deduped.values())
		.sort(
			(a, b) =>
				a.timestamp - b.timestamp || a.tabId.localeCompare(b.tabId) || a.id.localeCompare(b.id)
		)
		.slice(-maxItems);
}

/** Extract the latest live reasoning snippet (non-tool thought) for a tab, if any. */
export function extractTabLatestReasoning(
	tab: AITab,
	buffer: ThoughtBuffer | undefined,
	totalTabsInSession: number,
	maxChars = 150
): string | null {
	const streamEvents = getTabStreamEvents(buffer, tab.id, totalTabsInSession);
	for (let i = streamEvents.length - 1; i >= 0; i -= 1) {
		const ev = streamEvents[i];
		if (isToolEvent(ev)) continue;
		const cleaned = sanitizeBoardDisplayText(ev.text).replace(/\s+/g, ' ').trim();
		if (cleaned.length > 0) {
			return truncateAtWordBoundary(cleaned, maxChars);
		}
	}
	return null;
}

/** Format a single LiveToolInvocation into a crisp one-line summary for cards & headers. */
export function formatToolInvocationOneLine(inv: LiveToolInvocation, maxChars = 120): string {
	const detail = inv.target || inv.commandOrDetail || inv.description || '';
	const line = detail ? `${inv.verb} ${detail}` : inv.verb;
	return truncateAtWordBoundary(line, maxChars);
}

// ---------------------------------------------------------------------------
// Real-Time Operating Crew Persona Detection Across Open Sessions
// ---------------------------------------------------------------------------

interface PersonaLookupInfo {
	id: string;
	displayName: string;
	alterEgoName: string;
	squad: string;
}

interface PersonaLookupIndex {
	byId: Map<string, PersonaLookupInfo>;
	aliasToId: Map<string, string>;
	envelopeToId: Map<string, string>;
}

function buildPersonaLookupIndex(
	roster: readonly CrewPersonaProfile[],
	graph?: CrewGraphModel | null
): PersonaLookupIndex {
	const byId = new Map<string, PersonaLookupInfo>();
	const aliasToId = new Map<string, string>();
	const envelopeToId = new Map<string, string>();

	const addEntry = (entry: {
		id: string;
		handle?: string;
		displayName: string;
		squad: string;
		wireEnvelope?: string | null;
		alterEgos?: ReadonlyArray<{ id: string; name: string }>;
		activeAlterEgoId?: string | null;
	}) => {
		const id = entry.id.toLowerCase();
		const activeEgo =
			entry.alterEgos?.find((a) => a.id === entry.activeAlterEgoId)?.name ??
			entry.alterEgos?.[0]?.name ??
			entry.displayName;
		byId.set(id, {
			id,
			displayName: entry.displayName,
			alterEgoName: activeEgo,
			squad: entry.squad,
		});
		aliasToId.set(id, id);
		aliasToId.set(entry.displayName.toLowerCase(), id);
		if (entry.handle) aliasToId.set(entry.handle.toLowerCase(), id);
		if (entry.wireEnvelope) {
			const clean = entry.wireEnvelope.replace(/^\[|\]$/g, '').toUpperCase();
			const stem = clean.split('-')[0];
			if (stem && stem !== 'CREW') envelopeToId.set(stem, id);
		}
		for (const ego of entry.alterEgos ?? []) {
			if (ego.id) aliasToId.set(ego.id.toLowerCase(), id);
			if (ego.name) {
				aliasToId.set(ego.name.toLowerCase(), id);
				aliasToId.set(ego.name.toLowerCase().replace(/\s+/g, '-'), id);
			}
		}
	};

	for (const builtin of CREW_BUILTIN_PERSONA_CATALOG) {
		addEntry(builtin);
	}
	for (const p of roster) {
		addEntry(p);
	}
	for (const node of graph?.nodes ?? []) {
		const pid = node.personaId?.trim().toLowerCase();
		if (pid && !byId.has(pid)) {
			addEntry({
				id: pid,
				displayName: node.displayName,
				squad: node.kind,
			});
		}
	}

	return { byId, aliasToId, envelopeToId };
}

function scanTextForPersonaIds(
	text: string,
	index: ReturnType<typeof buildPersonaLookupIndex>,
	into: Map<string, DetectedOperatingPersona['source']>
): void {
	if (!text) return;

	const record = (personaId: string | undefined, source: DetectedOperatingPersona['source']) => {
		if (!personaId || !index.byId.has(personaId)) return;
		if (!into.has(personaId)) {
			into.set(personaId, source);
		}
	};

	// 1. [CREW-DRAFT personas=a,b]
	const draftMatch = CREW_DRAFT_HEADER_INLINE_RE.exec(text);
	if (draftMatch) {
		const personasMatch = /\bpersonas=([a-z0-9_,-]+)/i.exec(draftMatch[1]);
		if (personasMatch && personasMatch[1].toLowerCase() !== 'auto') {
			for (const slug of personasMatch[1].toLowerCase().split(',').filter(Boolean)) {
				record(index.aliasToId.get(slug), 'draft');
			}
		}
	}

	// 2. Skill file reads (plugins/edgelord/skills/edgelord/SKILL.md, agents.disabled/rainmaker.md)
	for (const m of text.matchAll(CREW_SKILL_PATH_RE)) {
		const slug = m[1].toLowerCase().replace(/-redteam$|-verify$|-postmortem$/, '');
		record(index.aliasToId.get(slug), 'skill_read');
	}

	// 3. Wire envelopes ([RAINMAKER-TASK], [NECKBEARD-DONE], [EDGELORD-REPORT])
	for (const m of text.matchAll(CREW_WIRE_ENVELOPE_RE)) {
		const stem = m[1].toUpperCase();
		if (stem === 'CREW') continue;
		record(
			index.envelopeToId.get(stem) ?? index.aliasToId.get(stem.toLowerCase()),
			'wire_envelope'
		);
	}

	// 4. Slash commands (/rainmaker, /edgelord, /hipster)
	for (const m of text.matchAll(CREW_SLASH_RE)) {
		const token = m[1].toLowerCase().replace(/-redteam$|-verify$|-postmortem$/, '');
		if (token === 'crew' || token === 'crew-flashmob') continue;
		record(index.aliasToId.get(token), 'mention');
	}

	// 5. Role phrases ("You are RainMaker", "Act as EdgeLord", "Subagent (Hipster)")
	for (const m of text.matchAll(CREW_ROLE_PHRASE_RE)) {
		const phrase = m[1].trim().toLowerCase();
		const firstWord = phrase.split(/\s+/)[0]?.replace(/[^a-z0-9_-]/g, '') ?? '';
		const twoWords = phrase
			.split(/\s+/)
			.slice(0, 2)
			.join(' ')
			.replace(/[^a-z0-9 _-]/g, '');
		record(
			index.aliasToId.get(twoWords) ??
				index.aliasToId.get(firstWord.replace(/-redteam$|-verify$|-postmortem$/, '')),
			'subagent'
		);
	}
}

/**
 * Detect every Crew persona currently operating (or recently active in the current turn)
 * on a single AI tab, by scanning its prompt, tool calls (skill reads, subagent invocations),
 * assistant wire envelopes, and live thought stream.
 */
export function detectTabOperatingPersonas(
	session: Session,
	tab: AITab,
	buffer: ThoughtBuffer | undefined,
	roster: readonly CrewPersonaProfile[],
	totalTabsInSession: number
): DetectedOperatingPersona[] {
	const index = buildPersonaLookupIndex(roster);
	const found = new Map<string, DetectedOperatingPersona['source']>();

	// Scan the last 40 logs of this tab (starting from the latest user prompt when present)
	const logs = tab.logs ?? [];
	let scanStart = Math.max(0, logs.length - 40);
	for (let i = logs.length - 1; i >= scanStart; i -= 1) {
		if (logs[i]?.source === 'user') {
			scanStart = i;
			break;
		}
	}

	for (let i = scanStart; i < logs.length; i += 1) {
		const entry = logs[i];
		if (!entry) continue;
		if (entry.text) {
			scanTextForPersonaIds(entry.text, index, found);
		}
		if (entry.source === 'tool' && entry.metadata?.toolState?.input !== undefined) {
			const input = entry.metadata.toolState.input;
			const spawnedPersona = detectSubagentSpawnPersona(input, index);
			if (spawnedPersona && index.byId.has(spawnedPersona) && !found.has(spawnedPersona)) {
				found.set(spawnedPersona, 'subagent');
			}
			const inputText =
				typeof input === 'string'
					? input
					: (() => {
							try {
								return JSON.stringify(input).slice(0, 2000);
							} catch {
								return '';
							}
						})();
			scanTextForPersonaIds(inputText, index, found);
		}
	}

	// Scan live thoughtStreamStore events for this tab
	const streamEvents = getTabStreamEvents(buffer, tab.id, totalTabsInSession);
	for (const ev of streamEvents.slice(-30)) {
		if (isToolEvent(ev)) {
			scanTextForPersonaIds(
				`${ev.tool.name} ${ev.tool.label.verb} ${ev.tool.label.target}`,
				index,
				found
			);
		} else {
			scanTextForPersonaIds(ev.text, index, found);
		}
	}

	const invocations = extractTabToolInvocations(tab, buffer, totalTabsInSession, 4, { roster });
	const latestTool = invocations.length > 0 ? invocations[invocations.length - 1] : null;
	const currentActivity = latestTool
		? formatToolInvocationOneLine(latestTool, 90)
		: extractTabCurrentTask(tab, 90);
	const isWorking =
		tab.state === 'busy' || (session.state === 'busy' && tab.id === session.activeTabId);
	const tabName = sanitizeBoardDisplayText(tab.name || 'Main Agent');

	return Array.from(found.entries()).map(([personaId, source]) => {
		const info = index.byId.get(personaId)!;
		return {
			personaId,
			displayName: info.displayName,
			alterEgoName: info.alterEgoName,
			squad: info.squad,
			source,
			sessionId: session.id,
			sessionName: sanitizeBoardDisplayText(session.name),
			tabId: tab.id,
			tabName,
			isWorking,
			currentActivity,
		};
	});
}

/**
 * Aggregate all operating Crew personas across all tabs of a session.
 */
export function detectSessionOperatingPersonas(
	session: Session,
	buffer: ThoughtBuffer | undefined,
	roster: readonly CrewPersonaProfile[]
): DetectedOperatingPersona[] {
	const tabs = [
		...(session.aiTabs ?? []).filter((t) => !t.hidden || t.state === 'busy'),
		...(session.orphanedThinkingTabs ?? []),
	];
	const byPersona = new Map<string, DetectedOperatingPersona>();
	for (const tab of tabs) {
		const detected = detectTabOperatingPersonas(session, tab, buffer, roster, tabs.length);
		for (const item of detected) {
			const existing = byPersona.get(item.personaId);
			// Prefer a currently working tab over an idle one
			if (!existing || (!existing.isWorking && item.isWorking)) {
				byPersona.set(item.personaId, item);
			}
		}
	}
	return Array.from(byPersona.values());
}

// ---------------------------------------------------------------------------
// Prompt Run Extraction (Current Live Processing Prompt + Previous Prompts)
// ---------------------------------------------------------------------------

export interface SessionPromptRun {
	/** Stable timestamp + content-hash anchored identifier (`prompt:<sessionId>:<tabId>:<anchorTs>:<hash>`). */
	id: string;
	sessionId: string;
	sessionName: string;
	tabId: string;
	tabName: string;
	/** 1-based chronological prompt index within the tab. */
	turnIndex: number;
	/** Cleaned user prompt text (with `[CREW-DRAFT]` wrapper stripped). */
	promptText: string;
	/** Short compact label for the run/prompt selector. */
	shortLabel: string;
	/** True when this is the active turn on a currently processing (`busy`) tab/session. */
	isLive: boolean;
	/** True when backed by an explicit user prompt log entry (vs. a bare busy-tab placeholder). */
	hasUserPrompt: boolean;
	/** Epoch ms when this prompt turn started. */
	startedAtMs: number;
	/** Epoch ms when the next user prompt began, or `null` for the latest turn on this tab. */
	endedAtMs: number | null;
	/** Latest thinking/reasoning line scoped strictly to this prompt turn. */
	latestReasoning: string | null;
	/** Latest non-tool assistant prose scoped strictly to this prompt turn. */
	latestAssistant: string | null;
	/** Personas detected specifically within this prompt turn. */
	personaIds: string[];
	/** Personas operating in a verifier/auditor/postmortem/reviewer role during this prompt turn. */
	verifierPersonaIds: string[];
	/** Tool invocations belonging strictly to this prompt turn. */
	toolInvocations: SessionUnifiedToolInvocation[];
}

/**
 * Extract all prompt runs (previous completed prompts + any currently processing live prompt)
 * across one session (or all live sessions when `session` is `null`), sorted with active live
 * prompts first and then newest-first.
 */
export function extractSessionPromptRuns(args: {
	session: Session | null;
	allSessions?: readonly Session[];
	thoughtBuffers: Record<string, ThoughtBuffer | undefined>;
	roster?: readonly CrewPersonaProfile[];
	graph?: CrewGraphModel | null;
	activeTask?: CrewGraphTaskOwner | null;
	graphSessionId?: string | null;
	graphTabId?: string | null;
	maxPrompts?: number;
}): SessionPromptRun[] {
	const {
		session,
		allSessions,
		thoughtBuffers,
		roster = [],
		graph = null,
		activeTask,
		graphSessionId,
		graphTabId,
		maxPrompts = 24,
	} = args;
	const targetSessions: readonly Session[] = session ? [session] : (allSessions ?? []);
	if (targetSessions.length === 0) return [];
	const multiSessionUnbound =
		targetSessions.length > 1 && !graphSessionId && !activeTask?.maestroSessionId;

	const index = buildPersonaLookupIndex(roster, graph);
	const runs: SessionPromptRun[] = [];

	for (const s of targetSessions) {
		const buffer = thoughtBuffers[s.id];
		const seenTabs = new Set<string>();
		const inspectableTabs: AITab[] = [];
		for (const t of s.aiTabs ?? []) {
			if (t.hidden && t.state !== 'busy') continue;
			if (seenTabs.has(t.id)) continue;
			seenTabs.add(t.id);
			inspectableTabs.push(t);
		}
		for (const ot of s.orphanedThinkingTabs ?? []) {
			if (seenTabs.has(ot.id)) continue;
			seenTabs.add(ot.id);
			inspectableTabs.push(ot);
		}

		const totalTabs = inspectableTabs.length;
		const safeSessionName = sanitizeBoardDisplayText(s.name || 'Session');

		for (const tab of inspectableTabs) {
			const safeTabName = sanitizeBoardDisplayText(tab.name || 'Main Agent');
			// Flag live strictly when THIS specific tab is busy (never when an idle activeTabId
			// merely coexists with a busy background tab in the same session).
			const isTabLive = tab.state === 'busy';
			const logs = tab.logs ?? [];

			// Partition tab.logs into chronological user-prompt turns and pre-index every tool log ID
			// to its owning turn in a single O(L) pass so adjacent turns can never steal each other's
			// log tools via slack windows and tool assignment runs in O(P + T) per tab.
			const userIndices: number[] = [];
			const allLogToolIds = new Set<string>();
			const logToolIdToTurns = new Map<string, number | number[]>();
			const registerLogToolOwner = (key: string, turnIdx: number) => {
				const existing = logToolIdToTurns.get(key);
				if (existing === undefined) {
					logToolIdToTurns.set(key, turnIdx);
				} else if (typeof existing === 'number') {
					if (existing !== turnIdx) {
						logToolIdToTurns.set(key, [existing, turnIdx]);
					}
				} else if (!existing.includes(turnIdx)) {
					existing.push(turnIdx);
				}
			};
			let currentTurnIdx = -1;
			for (let i = 0; i < logs.length; i += 1) {
				const entry = logs[i];
				if (!entry) continue;
				if (entry.source === 'tool') {
					const normId = normalizeToolLookupId(entry.id);
					allLogToolIds.add(entry.id);
					allLogToolIds.add(normId);
					if (currentTurnIdx >= 0) {
						registerLogToolOwner(entry.id, currentTurnIdx);
						if (normId !== entry.id) {
							registerLogToolOwner(normId, currentTurnIdx);
						}
					}
				} else if (entry.source === 'user' && entry.text) {
					const cleaned = sanitizeBoardDisplayText(stripCrewDraftPreamble(entry.text))
						.replace(/\s+/g, ' ')
						.trim();
					if (cleaned.length > 0) {
						userIndices.push(i);
						currentTurnIdx = userIndices.length - 1;
					}
				}
			}

			// Retain tool invocations aligned with extracted prompt turns rather than letting the
			// default 120/200 tail window or global 80-tool cap wipe older historical prompt turns.
			const earliestPromptLogIdx =
				userIndices.length > 0
					? logs.length <= 4000
						? userIndices[0]
						: userIndices[Math.max(0, userIndices.length - Math.max(1, maxPrompts))]
					: undefined;

			const scopedGraph = resolveScopedOwnedPathGraph({
				graph,
				activeTask,
				sessionId: s.id,
				tabId: tab.id,
				graphSessionId,
				graphTabId,
				multiSessionUnbound,
			});
			const tabTools = extractTabToolInvocations(
				tab,
				buffer,
				totalTabs,
				userIndices.length > 0 ? Number.POSITIVE_INFINITY : MAX_TOOLS_PER_PROMPT,
				{
					roster,
					graph: scopedGraph,
					activeTask,
					sessionId: s.id,
					graphSessionId,
					graphTabId,
					...(earliestPromptLogIdx !== undefined ? { logStartIndex: earliestPromptLogIdx } : {}),
				}
			).map(
				(inv): SessionUnifiedToolInvocation => ({
					...inv,
					sessionId: s.id,
					sessionName: safeSessionName,
					tabId: tab.id,
					tabName: safeTabName,
				})
			);

			if (userIndices.length === 0) {
				// If the tab is actively processing even before a user log entry is recorded,
				// still expose a live prompt run so the Diorama tracks live execution immediately.
				if (isTabLive || tabTools.length > 0) {
					const liveReasoning = extractTabLatestReasoning(tab, buffer, totalTabs, 200);
					const liveAssistant = extractTabLatestAssistantSummary(tab, 200);
					const found = new Map<string, DetectedOperatingPersona['source']>();
					if (liveReasoning) scanTextForPersonaIds(liveReasoning, index, found);
					if (liveAssistant) scanTextForPersonaIds(liveAssistant, index, found);
					const verifierIds = new Set<string>();
					for (const inv of tabTools) {
						if (inv.personaId) {
							const pid = inv.personaId.toLowerCase();
							found.set(pid, 'subagent');
							if (inv.isVerifierRole) verifierIds.add(pid);
						}
					}
					const fallbackPrompt =
						sanitizeBoardDisplayText(tab.name || '').trim() ||
						(isTabLive ? 'Processing live prompt...' : 'Active agent run');
					runs.push({
						id: `prompt:${s.id}:${tab.id}:live`,
						sessionId: s.id,
						sessionName: safeSessionName,
						tabId: tab.id,
						tabName: safeTabName,
						turnIndex: 1,
						promptText: truncateAtWordBoundary(fallbackPrompt, 180),
						shortLabel: truncateAtWordBoundary(fallbackPrompt, 48),
						isLive: isTabLive,
						hasUserPrompt: false,
						startedAtMs: pickTimestamp(tab.thinkingStartTime, tab.createdAt),
						endedAtMs: null,
						latestReasoning: liveReasoning,
						latestAssistant: liveAssistant,
						personaIds: Array.from(found.keys()),
						verifierPersonaIds: Array.from(verifierIds),
						toolInvocations: tabTools,
					});
				}
				continue;
			}

			// Precompute per-turn timestamp windows once for this tab.
			const turnCount = userIndices.length;
			const turnWindows: Array<{
				startedAtMs: number;
				endedAtMs: number | null;
				lowerBound: number;
			}> = new Array(turnCount);
			const toolsByTurn: SessionUnifiedToolInvocation[][] = Array.from(
				{ length: turnCount },
				() => []
			);

			let isMonotonicPartition = true;
			for (let tIdx = 0; tIdx < turnCount; tIdx += 1) {
				const userEntry = logs[userIndices[tIdx]];
				const isLastTurn = tIdx === turnCount - 1;
				const startedAtMs = pickTimestamp(
					userEntry.timestamp,
					isLastTurn ? tab.thinkingStartTime : undefined,
					tab.createdAt
				);
				const nextUserEntry = tIdx + 1 < turnCount ? logs[userIndices[tIdx + 1]] : null;
				const endedAtMs =
					nextUserEntry && isValidTimestamp(nextUserEntry.timestamp)
						? nextUserEntry.timestamp
						: null;
				// Allow -1500ms clock/IPC slack only on the first turn (no preceding turn to contaminate).
				const lowerBound = tIdx === 0 ? startedAtMs - 1500 : startedAtMs;
				turnWindows[tIdx] = { startedAtMs, endedAtMs, lowerBound };

				if (!isValidTimestamp(startedAtMs)) {
					isMonotonicPartition = false;
				} else if (!isLastTurn && (endedAtMs === null || lowerBound > endedAtMs)) {
					isMonotonicPartition = false;
				}
				if (tIdx > 0) {
					const prev = turnWindows[tIdx - 1];
					if (
						prev.endedAtMs === null ||
						prev.endedAtMs !== startedAtMs ||
						prev.startedAtMs > startedAtMs
					) {
						isMonotonicPartition = false;
					}
				}
			}

			// Partition tabTools once per tab in O(P + T): O(1) map lookup for log-backed tools and
			// a single sorted two-pointer sweep (with binary-search fallback) for stream-only tools.
			let streamTurnPtr = 0;
			let lastStreamTs = Number.NEGATIVE_INFINITY;
			for (const inv of tabTools) {
				const normId = normalizeToolLookupId(inv.id);
				const ownerByRaw = logToolIdToTurns.get(inv.id);
				const ownerByNorm = normId !== inv.id ? logToolIdToTurns.get(normId) : undefined;
				if (ownerByRaw !== undefined || ownerByNorm !== undefined) {
					if (
						typeof ownerByRaw === 'number' &&
						(ownerByNorm === undefined || ownerByNorm === ownerByRaw)
					) {
						toolsByTurn[ownerByRaw].push(inv);
					} else if (ownerByRaw === undefined && typeof ownerByNorm === 'number') {
						toolsByTurn[ownerByNorm].push(inv);
					} else {
						const targetTurns = new Set<number>();
						if (typeof ownerByRaw === 'number') {
							targetTurns.add(ownerByRaw);
						} else if (ownerByRaw) {
							for (const owner of ownerByRaw) targetTurns.add(owner);
						}
						if (typeof ownerByNorm === 'number') {
							targetTurns.add(ownerByNorm);
						} else if (ownerByNorm) {
							for (const owner of ownerByNorm) targetTurns.add(owner);
						}
						for (const owner of targetTurns) {
							toolsByTurn[owner].push(inv);
						}
					}
					continue;
				}

				// Tools already present in tab.logs belong strictly to their own turn slice;
				// never let adjacent turns steal them via timestamp slack windows.
				if (allLogToolIds.has(inv.id) || allLogToolIds.has(normId)) {
					continue;
				}

				// Live thoughtStream-only tools associate by non-overlapping turn timestamp windows.
				if (!isValidTimestamp(inv.timestamp)) {
					if (turnCount === 1) {
						toolsByTurn[0].push(inv);
					}
					continue;
				}

				if (isMonotonicPartition) {
					const ts = inv.timestamp;
					if (ts < lastStreamTs) {
						let lo = 0;
						let hi = turnCount - 1;
						while (lo < hi) {
							const mid = (lo + hi) >>> 1;
							const end = turnWindows[mid].endedAtMs;
							if (end !== null && ts >= end) {
								lo = mid + 1;
							} else {
								hi = mid;
							}
						}
						streamTurnPtr = lo;
					} else {
						while (
							streamTurnPtr < turnCount &&
							turnWindows[streamTurnPtr].endedAtMs !== null &&
							ts >= turnWindows[streamTurnPtr].endedAtMs!
						) {
							streamTurnPtr += 1;
						}
					}
					lastStreamTs = ts;
					if (streamTurnPtr < turnCount) {
						const win = turnWindows[streamTurnPtr];
						if (ts >= win.lowerBound && (win.endedAtMs === null || ts < win.endedAtMs)) {
							toolsByTurn[streamTurnPtr].push(inv);
						}
					}
				} else {
					for (let tIdx = 0; tIdx < turnCount; tIdx += 1) {
						const win = turnWindows[tIdx];
						if (isValidTimestamp(win.startedAtMs)) {
							if (
								inv.timestamp >= win.lowerBound &&
								(win.endedAtMs === null || inv.timestamp < win.endedAtMs)
							) {
								toolsByTurn[tIdx].push(inv);
							}
						} else if (tIdx === turnCount - 1 && turnCount === 1) {
							toolsByTurn[tIdx].push(inv);
						}
					}
				}
			}

			const seenBaseRunIds = new Map<string, number>();

			for (let tIdx = 0; tIdx < turnCount; tIdx += 1) {
				const startLogIdx = userIndices[tIdx];
				const endLogIdx = tIdx + 1 < turnCount ? userIndices[tIdx + 1] : logs.length;
				const isLastTurn = tIdx === turnCount - 1;
				const userEntry = logs[startLogIdx];
				const rawPrompt = sanitizeBoardDisplayText(stripCrewDraftPreamble(userEntry.text ?? ''))
					.replace(/\s+/g, ' ')
					.trim();
				const promptText = truncateAtWordBoundary(rawPrompt, 200);
				const { startedAtMs, endedAtMs } = turnWindows[tIdx];

				const foundPersonas = new Map<string, DetectedOperatingPersona['source']>();
				scanTextForPersonaIds(userEntry.text ?? '', index, foundPersonas);

				let turnThinking: string | null = null;
				let turnAssistant: string | null = null;

				for (let li = startLogIdx + 1; li < endLogIdx; li += 1) {
					const entry = logs[li];
					if (!entry) continue;
					if (entry.source === 'thinking' && entry.text) {
						const cleaned = sanitizeBoardDisplayText(entry.text).replace(/\s+/g, ' ').trim();
						if (cleaned) turnThinking = truncateAtWordBoundary(cleaned, 200);
					} else if (entry.source !== 'user' && entry.source !== 'tool' && entry.text) {
						const cleaned = sanitizeBoardDisplayText(entry.text).replace(/\s+/g, ' ').trim();
						if (cleaned) turnAssistant = truncateAtWordBoundary(cleaned, 200);
					}
					if (entry.text) {
						scanTextForPersonaIds(entry.text, index, foundPersonas);
					}
				}

				// On the latest live turn, also fold in live streaming thoughtBuffer reasoning
				if (isLastTurn && isTabLive) {
					const streamReasoning = extractTabLatestReasoning(tab, buffer, totalTabs, 200);
					if (streamReasoning) {
						turnThinking = streamReasoning;
						scanTextForPersonaIds(streamReasoning, index, foundPersonas);
					}
				}

				const rawTurnTools = toolsByTurn[tIdx];
				const turnTools =
					rawTurnTools.length > MAX_TOOLS_PER_PROMPT
						? rawTurnTools.slice(-MAX_TOOLS_PER_PROMPT)
						: rawTurnTools;

				const verifierIds = new Set<string>();
				for (const inv of turnTools) {
					if (inv.personaId) {
						const pid = inv.personaId.toLowerCase();
						foundPersonas.set(pid, 'subagent');
						if (inv.isVerifierRole) verifierIds.add(pid);
					}
				}

				// Anchor run ID on timestamp + content hash (not positional tIdx) so active
				// selection survives log rotation cleanly.
				const anchorTs = isValidTimestamp(userEntry.timestamp)
					? userEntry.timestamp
					: pickTimestamp(tab.createdAt);
				const baseRunId = `prompt:${s.id}:${tab.id}:${anchorTs}:${hashPromptContent(rawPrompt)}`;
				const seenCount = (seenBaseRunIds.get(baseRunId) ?? 0) + 1;
				seenBaseRunIds.set(baseRunId, seenCount);
				const stableRunId = seenCount === 1 ? baseRunId : `${baseRunId}#${seenCount}`;

				runs.push({
					id: stableRunId,
					sessionId: s.id,
					sessionName: safeSessionName,
					tabId: tab.id,
					tabName: safeTabName,
					turnIndex: tIdx + 1,
					promptText,
					shortLabel: truncateAtWordBoundary(rawPrompt, 48),
					isLive: isLastTurn && isTabLive,
					hasUserPrompt: true,
					startedAtMs,
					endedAtMs,
					latestReasoning: turnThinking,
					latestAssistant: turnAssistant,
					personaIds: Array.from(foundPersonas.keys()),
					verifierPersonaIds: Array.from(verifierIds),
					toolInvocations: turnTools,
				});
			}
		}
	}

	return runs
		.sort((a, b) => {
			if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
			if (b.startedAtMs !== a.startedAtMs) return b.startedAtMs - a.startedAtMs;
			return b.turnIndex - a.turnIndex;
		})
		.slice(0, maxPrompts);
}
