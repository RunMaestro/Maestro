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
import type { CrewGraphModel, CrewPersonaProfile } from '../../../shared/crew/types';
import { CREW_BUILTIN_PERSONA_CATALOG, isValidCrewPersonaId } from '../../../shared/crew/constants';
import { formatElapsedTimeColon, truncateAtWordBoundary } from '../../../shared/formatters';
import {
	describeToolActivity,
	describeToolActivityStatus,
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
}

export interface ExtractTabToolInvocationsOptions {
	roster?: readonly CrewPersonaProfile[];
	graph?: CrewGraphModel | null;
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
const NON_PERSONA_PLUGIN_SLUGS = new Set(['crew', 'crew-flashmob']);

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
	if (totalTabsInSession <= 1) return buffer.entries;
	return [];
}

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
	}
): LiveToolInvocation {
	const toolName = (entry.text || 'tool').trim();
	const toolState = entry.metadata?.toolState;
	const input = toolState?.input;
	const label = describeToolActivity(toolName, input);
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
		timestamp: entry.timestamp,
		isBareWrapper,
		personaId: attribution.personaId,
		attributionConfidence: attribution.attributionConfidence,
		parentToolUseId: attribution.parentToolUseId,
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
	const spawnToolEntryIds = new Set<string>();
	for (const entry of logs) {
		if (!entry || entry.source !== 'tool') continue;
		const normId = normalizeToolLookupId(entry.id);
		const isSpawn = referencedParentIds.has(normId) || isSubagentSpawnToolName(entry.text || '');
		if (!isSpawn) continue;
		spawnToolEntryIds.add(entry.id);
		const detected = detectSubagentSpawnPersona(entry.metadata?.toolState?.input, index);
		if (detected) {
			parentPersonaMap.set(normId, detected);
			parentPersonaMap.set(`tool-${normId}`, detected);
		}
	}

	// Build unified chronological timeline over recent logs (extending back to the latest user prompt
	// when nearby) + live thoughtStreamStore events for this tab.
	let startIdx = Math.max(0, logs.length - 120);
	for (let i = startIdx; i >= Math.max(0, logs.length - 200); i -= 1) {
		if (logs[i]?.source === 'user') {
			startIdx = i;
			break;
		}
	}

	type TimelineItem =
		| { kind: 'log'; entry: LogEntry; timestamp: number; order: number }
		| { kind: 'stream'; event: StreamEvent; timestamp: number; order: number };

	const timeline: TimelineItem[] = [];
	for (let i = startIdx; i < logs.length; i += 1) {
		const entry = logs[i];
		if (!entry) continue;
		timeline.push({ kind: 'log', entry, timestamp: entry.timestamp, order: i });
	}

	const streamEvents = getTabStreamEvents(buffer, tab.id, totalTabsInSession);
	for (let i = 0; i < streamEvents.length; i += 1) {
		const ev = streamEvents[i];
		timeline.push({ kind: 'stream', event: ev, timestamp: ev.timestamp, order: 1_000_000 + i });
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

		const ownedPersona = extractUniqueOwnedPathPersona(candidatePaths, graph);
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
			const label = describeToolActivity(toolName, input);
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

			const inv = toolLogToInvocation(entry, {
				personaId,
				attributionConfidence,
				parentToolUseId: parentRaw,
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
	return chosen.slice(-maxItems);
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
	maxItems?: number;
}): SessionUnifiedToolInvocation[] {
	const { session, allSessions, thoughtBuffers, roster = [], graph = null, maxItems = 60 } = args;
	const targetSessions: readonly Session[] = session ? [session] : (allSessions ?? []);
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

		const sessionName = sanitizeBoardDisplayText(s.name);
		for (const tab of inspectableTabs) {
			const tabName = sanitizeBoardDisplayText(tab.name || 'Main Agent');
			const invocations = extractTabToolInvocations(tab, buffer, inspectableTabs.length, maxItems, {
				roster,
				graph,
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
