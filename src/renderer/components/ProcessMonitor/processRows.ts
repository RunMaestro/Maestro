import type { AITab, Session, Group, GroupChat } from '../../types';
import type {
	ActiveProcess,
	ProcessBand,
	ProcessRow,
	ProcessSection,
	ProcessTableEntry,
	ProcessTypeTag,
} from './types';
import type { InFlightCrossAgentRequest } from '../../stores/crossAgentInFlightStore';
import type { SortDirection } from '../../hooks/ui/useTableSort';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { getBasename } from '../../../shared/formatters';
import { AGENT_MODE_LABELS, agentModeKind } from '../../utils/agentModeLabels';
import { getTabDisplayName } from '../../utils/tabHelpers';
import {
	crossAgentRequestIdFromSessionId,
	isCrossAgentSessionId,
} from '../../../shared/crossAgentTypes';
import { REGEX_CUE_ASSIST, isCueAssistSession } from '../../utils/sessionIdParser';

// Parse the base session ID from a process session ID
// Process session IDs are formatted as:
// - {baseSessionId}-ai (legacy)
// - {baseSessionId}-ai-{tabId} (tab-based AI)
// - {baseSessionId}-terminal
// - {baseSessionId}-batch-{timestamp}
// - {baseSessionId}-synopsis-{timestamp}
// - {baseSessionId}-cue-assist-{timestamp}
export function parseBaseSessionId(processSessionId: string): string {
	const batchMatch = processSessionId.match(/^(.+)-batch-\d+$/);
	if (batchMatch) return batchMatch[1];
	const synopsisMatch = processSessionId.match(/^(.+)-synopsis-\d+$/);
	if (synopsisMatch) return synopsisMatch[1];
	const cueAssistMatch = processSessionId.match(REGEX_CUE_ASSIST);
	if (cueAssistMatch) return cueAssistMatch[1];
	const aiTabMatch = processSessionId.match(/^(.+)-ai-.+$/);
	if (aiTabMatch) return aiTabMatch[1];
	const terminalTabMatch = processSessionId.match(/^(.+)-terminal-.+$/);
	if (terminalTabMatch) return terminalTabMatch[1];
	const suffixes = ['-ai', '-terminal'];
	for (const suffix of suffixes) {
		if (processSessionId.endsWith(suffix)) {
			return processSessionId.slice(0, -suffix.length);
		}
	}
	return processSessionId;
}

// Determine process type from session ID
export function getProcessType(
	processSessionId: string
):
	| 'ai'
	| 'terminal'
	| 'batch'
	| 'synopsis'
	| 'wizard'
	| 'wizard-gen'
	| 'cue'
	| 'cue-assist'
	| 'consult' {
	if (processSessionId.startsWith('cue-run-')) return 'cue';
	// Checked before the suffix tests below: a consult id is `cross-agent-<uuid>`,
	// which none of them match, so without this it fell through to 'ai' and then
	// found no session to hang off.
	if (isCrossAgentSessionId(processSessionId)) return 'consult';
	if (processSessionId.endsWith('-terminal') || processSessionId.match(/-terminal-.+$/))
		return 'terminal';
	if (processSessionId.match(/-batch-\d+$/)) return 'batch';
	if (processSessionId.match(/-synopsis-\d+$/)) return 'synopsis';
	if (isCueAssistSession(processSessionId)) return 'cue-assist';
	if (processSessionId.startsWith('inline-wizard-gen-')) return 'wizard-gen';
	if (processSessionId.startsWith('inline-wizard-')) return 'wizard';
	return 'ai';
}

// Extract tab ID from process session ID
// Format: {sessionId}-ai-{tabId}[-fp-{timestamp}] or {sessionId}-terminal-{tabId}
export function parseTabId(processSessionId: string): string | null {
	const aiMatch = processSessionId.match(/-ai-(.+?)(?:-fp-\d+)?$/);
	if (aiMatch) return aiMatch[1];
	const terminalMatch = processSessionId.match(/-terminal-(.+)$/);
	if (terminalMatch) return terminalMatch[1];
	return null;
}

// Badge text for a Cue run row. It leads with CUE so the row names its source
// even though no tab exists for it, then the trigger (`time.heartbeat` ->
// `CUE · TIME HEARTBEAT`). An empty event type (run metadata already gone)
// still reads CUE instead of rendering an empty pill.
export function cueSourceBadgeLabel(eventType?: string): string {
	const trigger = eventType?.replace(/[._]/g, ' ').trim().toUpperCase();
	return trigger ? `CUE · ${trigger}` : 'CUE';
}

export interface BuildProcessRowsInput {
	sessions: Session[];
	groups: Group[];
	groupChats: GroupChat[];
	activeProcesses: ActiveProcess[];
	/**
	 * The renderer's live cross-agent registry, keyed by `requestId`. A consult
	 * process id carries only a uuid, so this is the only place the source and
	 * target agent NAMES exist. Absent entries (a consult that outlived a reload)
	 * still get a row - anonymous, but killable.
	 */
	crossAgentRequests?: InFlightCrossAgentRequest[];
	/** `federationHostedAgents`: with it off, a lifted agent stands as the SSH agent it was. */
	hostingOn?: boolean;
}

/** The part of a row that depends on what kind of process it is. */
type RowIdentity = Pick<ProcessRow, 'type' | 'section' | 'agentName' | 'taskName'> &
	Partial<
		Pick<
			ProcessRow,
			| 'sessionId'
			| 'tabId'
			| 'tabName'
			| 'agentSessionId'
			| 'groupChatId'
			| 'hostMode'
			| 'modeAgent'
		>
	>;

/** The command a terminal is running, or its shell when it sits at a prompt. */
function terminalTaskName(proc: ActiveProcess): string {
	const command = proc.childProcesses?.at(-1)?.command;
	return command ? getBasename(command) : 'Shell';
}

function providerLabel(proc: ActiveProcess, type: ProcessTypeTag): string {
	if (type === 'terminal' && proc.command) return getBasename(proc.command);
	return getAgentDisplayName(proc.toolType);
}

function agentTaskName(proc: ActiveProcess, type: ProcessTypeTag, tab?: AITab): string {
	switch (type) {
		case 'terminal':
			return terminalTaskName(proc);
		case 'batch':
			return 'Auto Run';
		case 'synopsis':
			return 'Synopsis';
		case 'cue-assist':
			return 'Cue Assistant';
		default:
			return tab ? getTabDisplayName(tab) : 'Closed tab';
	}
}

/**
 * Resolve every active process to one table row.
 *
 * Every process gets a row, including one whose agent or chat is gone: the
 * totals above the table count all of them, and a process that is counted but
 * not listed is one the user cannot find or kill.
 */
export function buildProcessRows(input: BuildProcessRowsInput): ProcessRow[] {
	const { sessions, groups, groupChats, activeProcesses, crossAgentRequests = [] } = input;
	const hostingOn = input.hostingOn === true;

	const sessionsById = new Map(sessions.map((session) => [session.id, session]));
	const chatsById = new Map(groupChats.map((chat) => [chat.id, chat]));
	const requestsById = new Map(crossAgentRequests.map((r) => [r.requestId, r]));

	const groupSections = new Map<string, ProcessSection>(
		groups.map((group, order) => [
			group.id,
			{ id: `group-${group.id}`, label: group.name, emoji: group.emoji, order },
		])
	);
	const special = (offset: number, id: string, label: string, emoji?: string): ProcessSection => ({
		id,
		label,
		emoji,
		order: groups.length + offset,
	});
	const ungrouped = special(0, 'group-root', 'Ungrouped Agents', '📁');
	const groupChatSection = special(1, 'group-chats-section', 'Group Chats', '💬');
	const wizardSection = special(2, 'wizard-section', 'Wizard', '🧙');
	const cueSection = special(3, 'cue-section', 'Cue Runs', '⚡');
	const consultSection = special(4, 'consult-section', 'Consults', '↩');
	const otherSection = special(5, 'other-section', 'Other');

	const identifyGroupChat = (proc: ActiveProcess): RowIdentity | null => {
		// Patterns:
		//   group-chat-{groupChatId}-moderator-{uuid}
		//   group-chat-{groupChatId}-moderator-synthesis-{uuid}
		//   group-chat-{groupChatId}-participant-{name}-{uuid|timestamp}
		const match = proc.sessionId.match(/^group-chat-(.+?)-(moderator|participant)-/);
		if (!match) return null;
		const chat = chatsById.get(match[1]);
		const chatName = chat?.name ?? 'Closed group chat';
		const shared = { section: groupChatSection, groupChatId: chat?.id };

		if (match[2] === 'moderator') {
			const isSynthesis = proc.sessionId.includes('-moderator-synthesis-');
			return {
				...shared,
				type: 'moderator',
				agentName: 'Group chat',
				taskName: isSynthesis ? `${chatName} (synthesis)` : chatName,
			};
		}
		const participant =
			proc.sessionId.match(/^group-chat-.+-participant-(.+?)-[a-f0-9-]+$/i) ||
			proc.sessionId.match(/^group-chat-.+-participant-(.+?)-\d{13,}$/);
		return {
			...shared,
			type: 'participant',
			agentName: participant?.[1] ?? 'Unknown',
			taskName: chatName,
		};
	};

	const identify = (proc: ActiveProcess): RowIdentity => {
		const groupChat = identifyGroupChat(proc);
		if (groupChat) return groupChat;

		const type = getProcessType(proc.sessionId);

		if (type === 'wizard' || type === 'wizard-gen') {
			return {
				type,
				section: wizardSection,
				agentName: 'Wizard',
				taskName: type === 'wizard-gen' ? 'Playbook Generation' : 'Wizard Conversation',
			};
		}

		if (type === 'cue') {
			return {
				type,
				section: cueSection,
				agentName: proc.cueSessionName ?? 'Unknown agent',
				taskName: proc.cueSubscriptionName ?? 'Cue Run',
			};
		}

		// A consult is deliberately invisible on the agent it is running for - no tab
		// chip, no unread mark, no thinking pill - because the user never addressed
		// that agent. The Process Monitor is the one surface they open ON PURPOSE to
		// ask "what is running right now", so a consult belongs here and nowhere else.
		if (type === 'consult') {
			const requestId = crossAgentRequestIdFromSessionId(proc.sessionId);
			const request = requestId ? requestsById.get(requestId) : undefined;
			const source = request && sessionsById.get(request.sourceSessionId);
			return {
				type,
				section: consultSection,
				agentName: request?.targetAgentName ?? 'Unknown agent',
				taskName: source ? `Asked by ${source.name}` : 'Cross-agent consult',
				// The consult tab on the target, so the jump arrow lands on the
				// conversation doing the work rather than the target's active tab.
				sessionId: request?.targetSessionId,
				tabId: request?.targetTabId,
			};
		}

		const session = sessionsById.get(parseBaseSessionId(proc.sessionId));
		if (!session) {
			return {
				type: type === 'terminal' ? type : 'other',
				section: otherSection,
				agentName: 'No agent',
				taskName: type === 'terminal' ? terminalTaskName(proc) : proc.sessionId,
			};
		}

		const tabId = parseTabId(proc.sessionId);
		const findTab = (id?: string | null) => session.aiTabs?.find((tab) => tab.id === id);
		const activeTab = type === 'terminal' ? undefined : findTab(session.activeTabId);
		// Only a legacy, Auto Run or synopsis id names no tab; those use the active one.
		const tab = tabId ? findTab(tabId) : activeTab;
		return {
			type,
			section: (session.groupId && groupSections.get(session.groupId)) || ungrouped,
			agentName: session.name,
			taskName: agentTaskName(proc, type, tab),
			sessionId: session.id,
			// A closed tab cannot be jumped to, so the jump lands on the active one.
			tabId: type === 'terminal' ? (tabId ?? undefined) : (tab ?? activeTab)?.id,
			tabName: (tabId && tab?.name) || undefined,
			agentSessionId: tab?.agentSessionId ?? undefined,
			hostMode: agentModeKind(session, hostingOn),
			modeAgent: {
				id: session.id,
				liftedTo: session.liftedTo,
				sessionSshRemoteConfig: session.sessionSshRemoteConfig,
				sshConnectionFailed: session.sshConnectionFailed,
			},
		};
	};

	return activeProcesses.map((proc) => {
		const identity = identify(proc);
		return {
			...identity,
			id: `process-${proc.sessionId}`,
			process: proc,
			providerLabel: providerLabel(proc, identity.type),
			hostMode: identity.hostMode ?? (proc.sshRemoteCommand ? 'remote' : 'local'),
		};
	});
}

/** Keep the rows whose visible text or ids contain every word of the query. */
export function filterProcessRows(rows: ProcessRow[], query: string): ProcessRow[] {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return rows;
	return rows.filter((row) => {
		const haystack = [
			row.agentName,
			row.taskName,
			row.section.label,
			row.providerLabel,
			PROCESS_TYPE_LABELS[row.type],
			AGENT_MODE_LABELS[row.hostMode],
			row.hostMode === 'remote' ? 'SSH' : undefined,
			row.agentSessionId,
			row.process.pid,
			row.process.cwd,
		]
			.join(' ')
			.toLowerCase();
		return terms.every((term) => haystack.includes(term));
	});
}

export const PROCESS_TYPE_LABELS: Record<ProcessTypeTag, string> = {
	ai: 'AI',
	terminal: 'Terminal',
	batch: 'Auto Run',
	synopsis: 'Synopsis',
	moderator: 'Moderator',
	participant: 'Participant',
	wizard: 'Wizard',
	'wizard-gen': 'Generating',
	cue: 'Cue',
	'cue-assist': 'Cue Assistant',
	consult: 'Consult',
	other: 'Other',
};

export type ProcessSortKey =
	| 'agent'
	| 'task'
	| 'type'
	| 'provider'
	| 'cpu'
	| 'memory'
	| 'pid'
	| 'uptime';

function sortValue(row: ProcessRow, key: ProcessSortKey): string | number | undefined {
	switch (key) {
		case 'agent':
			return row.agentName;
		case 'task':
			return row.taskName;
		case 'type':
			return PROCESS_TYPE_LABELS[row.type];
		case 'provider':
			return row.providerLabel;
		case 'cpu':
			return row.process.cpuPercent;
		case 'memory':
			return row.process.memoryBytes;
		case 'pid':
			return row.process.pid;
		case 'uptime':
			// An earlier start is a longer uptime.
			return row.process.startTime === undefined ? undefined : -row.process.startTime;
	}
}

/**
 * Oldest first, then by id, so equal rows do not trade places on every poll.
 * This is the whole order until the first CPU figures arrive.
 */
function breakTie(a: ProcessRow, b: ProcessRow): number {
	const age = (a.process.startTime ?? Infinity) - (b.process.startTime ?? Infinity);
	// Two missing start times subtract to NaN, which also falls through to the id.
	return age || a.id.localeCompare(b.id);
}

/** Sort rows by a column. A row with no value goes last in both directions. */
export function sortProcessRows(
	rows: ProcessRow[],
	key: ProcessSortKey,
	direction: SortDirection
): ProcessRow[] {
	const sign = direction === 'desc' ? -1 : 1;
	return [...rows].sort((a, b) => {
		const left = sortValue(a, key);
		const right = sortValue(b, key);
		if (left === undefined || right === undefined) {
			return Number(left === undefined) - Number(right === undefined) || breakTie(a, b);
		}
		const order =
			typeof left === 'string' || typeof right === 'string'
				? String(left).localeCompare(String(right), undefined, { sensitivity: 'base' })
				: left - right;
		return order * sign || breakTie(a, b);
	});
}

export const PROCESS_GROUPINGS = ['none', 'group', 'agent', 'provider'] as const;
export type ProcessGrouping = (typeof PROCESS_GROUPINGS)[number];

/** Split already-sorted rows into bands. Rows keep their order inside a band. */
export function groupProcessRows(
	rows: ProcessRow[],
	grouping: Exclude<ProcessGrouping, 'none'>
): ProcessBand[] {
	const bands = new Map<string, ProcessBand & { order: number }>();
	for (const row of rows) {
		const { id, label, emoji, order } =
			grouping === 'group'
				? row.section
				: {
						id: `${grouping}-${grouping === 'agent' ? row.agentName : row.providerLabel}`,
						label: grouping === 'agent' ? row.agentName : row.providerLabel,
						emoji: undefined,
						order: 0,
					};
		const band = bands.get(id);
		if (band) band.rows.push(row);
		else bands.set(id, { id, label, emoji, order, rows: [row] });
	}
	return [...bands.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
}

/** The lines to draw, top to bottom. Keyboard navigation walks this same list. */
export function buildTableEntries(
	rows: ProcessRow[],
	grouping: ProcessGrouping,
	collapsedBandIds: ReadonlySet<string>
): ProcessTableEntry[] {
	if (grouping === 'none') return rows.map((row) => ({ kind: 'row', id: row.id, row }));
	return groupProcessRows(rows, grouping).flatMap((band): ProcessTableEntry[] => {
		const isCollapsed = collapsedBandIds.has(band.id);
		const heading: ProcessTableEntry = { kind: 'band', id: band.id, band, isCollapsed };
		if (isCollapsed) return [heading];
		return [
			heading,
			...band.rows.map((row) => ({ kind: 'row' as const, id: row.id, row, bandId: band.id })),
		];
	});
}

export interface ProcessTotals {
	count: number;
	agentCount: number;
	/** Absent when no row has a figure yet, which is not the same as zero. */
	cpuPercent?: number;
	memoryBytes?: number;
	/** Start time of the longest-running process. */
	oldestStartTime?: number;
	/** Process count per type, most common first. */
	byType: Array<{ type: ProcessTypeTag; count: number }>;
}

/** Types whose `agentName` names a feature, not an agent. */
const AGENTLESS_TYPES: ReadonlySet<ProcessTypeTag> = new Set([
	'moderator',
	'wizard',
	'wizard-gen',
	'other',
]);

function sumDefined(values: Array<number | undefined>): number | undefined {
	const defined = values.filter((value): value is number => value !== undefined);
	return defined.length > 0 ? defined.reduce((total, value) => total + value, 0) : undefined;
}

export function summarizeProcessRows(rows: ProcessRow[]): ProcessTotals {
	const agents = new Set<string>();
	const counts = new Map<ProcessTypeTag, number>();
	let oldestStartTime: number | undefined;
	for (const { type, section, agentName, process } of rows) {
		if (!AGENTLESS_TYPES.has(type) && section.id !== 'other-section') agents.add(agentName);
		counts.set(type, (counts.get(type) ?? 0) + 1);
		if (process.startTime && process.startTime < (oldestStartTime ?? Infinity)) {
			oldestStartTime = process.startTime;
		}
	}
	return {
		count: rows.length,
		agentCount: agents.size,
		cpuPercent: sumDefined(rows.map((row) => row.process.cpuPercent)),
		memoryBytes: sumDefined(rows.map((row) => row.process.memoryBytes)),
		oldestStartTime,
		byType: [...counts]
			.map(([type, count]) => ({ type, count }))
			.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
	};
}
