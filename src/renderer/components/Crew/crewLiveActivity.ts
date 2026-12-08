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
import type { CrewPersonaProfile } from '../../../shared/crew/types';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../shared/crew/constants';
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
const CREW_WIRE_ENVELOPE_RE = /\[([A-Z][A-Z0-9_]{2,31})-[A-Z][A-Z0-9_-]{1,31}\]/g;
const CREW_SLASH_RE = /(?:^|[\s(`"'])\/([a-z][a-z0-9_-]{1,47})\b/gi;
const CREW_ROLE_PHRASE_RE =
	/\b(?:You are|Read the|Act as|Persona:|Subagent\s*\()\s*([A-Za-z][A-Za-z0-9 _-]{1,40})/gi;

const BARE_WRAPPER_TOOLS = new Set(['subagentinvoked', 'subagent', 'tool', 'step', 'agentstep']);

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

/**
 * Convert a `LogEntry` with `source === 'tool'` into a rich `LiveToolInvocation` carrying
 * the real verb, target, full command/input detail, and output preview.
 */
function toolLogToInvocation(entry: LogEntry): LiveToolInvocation {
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
	};
}

/**
 * Build a chronological list of rich tool invocations & commands for a tab, merging
 * `tab.logs` (`source === 'tool'` with full input/output metadata) and live
 * `thoughtStreamStore` tool events.
 */
export function extractTabToolInvocations(
	tab: AITab,
	buffer: ThoughtBuffer | undefined,
	totalTabsInSession: number,
	maxItems = 8
): LiveToolInvocation[] {
	const byKey = new Map<string, LiveToolInvocation>();

	// 1. Pull full-fidelity tool entries from tab.logs (contains full command input + output)
	const logs = tab.logs ?? [];
	// Scan recent logs (tail 120 entries is plenty for live stage inspection)
	const startIdx = Math.max(0, logs.length - 120);
	for (let i = startIdx; i < logs.length; i += 1) {
		const entry = logs[i];
		if (!entry || entry.source !== 'tool') continue;
		const inv = toolLogToInvocation(entry);
		byKey.set(inv.id, inv);
	}

	// 2. Merge live thoughtStreamStore tool events (catches in-flight calls even before tab log merge)
	const streamEvents = getTabStreamEvents(buffer, tab.id, totalTabsInSession);
	for (const ev of streamEvents) {
		if (!isToolEvent(ev)) continue;
		const canonicalId = ev.tool.toolCallId ? `tool-${ev.tool.toolCallId}` : ev.id;
		const existing = byKey.get(canonicalId);
		if (existing) {
			// Prefer richer metadata from tab.logs while updating live status if stream is fresher
			if (existing.status === 'running' && ev.tool.status !== 'running') {
				existing.status = ev.tool.status;
			}
			continue;
		}
		// Dedupe by same toolName + nearby timestamp (within 1.5s) when no toolCallId
		let matchedExisting = false;
		for (const item of byKey.values()) {
			if (item.toolName === ev.tool.name && Math.abs(item.timestamp - ev.timestamp) <= 1500) {
				matchedExisting = true;
				break;
			}
		}
		if (matchedExisting) continue;

		const target = ev.tool.label.target ? sanitizeBoardDisplayText(ev.tool.label.target) : '';
		const isBareWrapper = BARE_WRAPPER_TOOLS.has(normalizeBareName(ev.tool.name)) && !target;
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
		});
	}

	const all = Array.from(byKey.values()).sort((a, b) => a.timestamp - b.timestamp);
	// Drop empty bare wrapper events (e.g. bare `sub_agent_invoked` with no args/output)
	// whenever we have real tool invocations with actual details.
	const meaningful = all.filter((item) => !item.isBareWrapper);
	const chosen = meaningful.length > 0 ? meaningful : all;
	return chosen.slice(-maxItems);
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

function buildPersonaLookupIndex(roster: readonly CrewPersonaProfile[]): {
	byId: Map<string, PersonaLookupInfo>;
	aliasToId: Map<string, string>;
	envelopeToId: Map<string, string>;
} {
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

	const invocations = extractTabToolInvocations(tab, buffer, totalTabsInSession, 4);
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
