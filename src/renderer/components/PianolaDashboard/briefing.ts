/**
 * The briefing: everything Pianola has to say, in one order. PURE.
 *
 * The page, the Left Bar row and the chat all read this list, so none of them can
 * put something else first or count something the others leave out.
 */

import type {
	PianolaBriefingItem,
	PianolaBriefingReport,
} from '../../../shared/pianola/pianola-briefing';
import { formatRelativeTime } from '../../../shared/formatters';
import { awaySentences, type AwaySentence, type AwaySummary } from './away';
import type { DrivingData } from './driving';
import type { NeedsData, OpenQuestion, Stoppage, UnaccountedQuestion, WaitingChat } from './needs';
import type { AskRow, PortfolioData, StuckTaskRow } from './programs';
import type { SupervisorState } from './supervisorState';
import type { PianolaCoverage } from './watch';

interface EntryBase {
	/** Stable while the thing itself stays the same. */
	key: string;
	/** Whose it is, as the row names it. */
	name: string;
	chatName?: string;
	/** What it is about, on one line, following the name. */
	line: string;
	agentId?: string;
	tabId?: string;
	since: number;
}

export type BriefingEntry = EntryBase &
	(
		| { type: 'question'; question: OpenQuestion }
		| { type: 'unaccounted'; question: UnaccountedQuestion }
		| { type: 'stopped'; stoppage: Stoppage }
		| { type: 'ask'; ask: AskRow }
		| { type: 'approval' }
		| { type: 'task'; task: StuckTaskRow }
		| { type: 'prompt'; prompt: WaitingChat }
	);

const oneLine = (text: string): string => {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
};

export const nameList = (names: readonly string[]): string =>
	names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

function questionEntry(question: OpenQuestion): BriefingEntry {
	return {
		type: 'question',
		key: question.id,
		name: question.agentName,
		...(question.chatName ? { chatName: question.chatName } : {}),
		line: oneLine(question.ask ?? question.text),
		agentId: question.agentId,
		tabId: question.tabId,
		since: question.since,
		question,
	};
}

/**
 * Everything worth a row, most important first: what can do harm, then what stands
 * still until the person acts, then what is ready to be looked at.
 */
export function composeBriefing({
	needs,
	portfolio,
	approvalFor,
}: {
	needs: NeedsData;
	portfolio: Pick<PortfolioData, 'asks' | 'stuckTasks'>;
	/** Lists whose planned tasks wait for a new approval of the rules. */
	approvalFor: readonly string[];
}): BriefingEntry[] {
	const questions = [...needs.questions, ...needs.earlier].sort((a, b) => a.since - b.since);
	const isUrgent = (ask: AskRow): boolean => ask.severity === 'critical' || ask.severity === 'high';
	const askEntry = (ask: AskRow): BriefingEntry => ({
		type: 'ask',
		key: ask.id,
		name: ask.programTitle ?? 'Pianola',
		line: oneLine(ask.title),
		agentId: ask.agentId,
		tabId: ask.tabId,
		since: ask.since,
		ask,
	});
	return [
		...questions.filter((question) => question.highRisk).map(questionEntry),
		...needs.unaccounted.map(
			(question): BriefingEntry => ({
				type: 'unaccounted',
				key: question.id,
				name: question.agentName,
				line: 'asked something risky, and no answer is on record',
				agentId: question.agentId,
				tabId: question.tabId,
				since: question.since,
				question,
			})
		),
		...needs.stopped.map((stoppage): BriefingEntry => {
			const [first] = stoppage.chats;
			const names = stoppage.chats.map((chat) => chat.agentName);
			return {
				type: 'stopped',
				key: `stopped:${stoppage.key}:${first.since}`,
				name: nameList(names),
				line: first.signedOut
					? `cannot work until you sign in to ${first.provider}`
					: `stopped: ${oneLine(first.text)}`,
				agentId: first.agentId,
				tabId: first.tabId,
				since: first.since,
				stoppage,
			};
		}),
		...portfolio.asks.filter(isUrgent).map(askEntry),
		...needs.prompts.map(
			(prompt): BriefingEntry => ({
				type: 'prompt',
				key: `prompt:${prompt.agentId}`,
				name: prompt.agentName,
				line: oneLine(prompt.text),
				agentId: prompt.agentId,
				tabId: prompt.tabId,
				since: 0,
				prompt,
			})
		),
		...questions.filter((question) => !question.highRisk).map(questionEntry),
		...portfolio.asks.filter((ask) => !isUrgent(ask)).map(askEntry),
		...(approvalFor.length > 0
			? [
					{
						type: 'approval' as const,
						key: `approval:${approvalFor.join()}`,
						name: 'Planned tasks',
						line: 'wait for your approval, because your rules changed',
						since: 0,
					},
				]
			: []),
		...portfolio.stuckTasks.map(
			(task): BriefingEntry => ({
				type: 'task',
				key: task.key,
				name: task.title,
				line: task.kind === 'failed' ? 'failed' : 'waits for your review',
				agentId: task.agentId,
				tabId: task.tabId,
				since: task.since,
				task,
			})
		),
	];
}

/** The one thing the Left Bar row says, or null when nothing is worth saying. */
export function briefingHeadline(
	entries: readonly BriefingEntry[],
	{ moving }: DrivingData,
	driving: boolean,
	/** No model can read finished turns, so everything that ended waits. */
	unread = false
): string | null {
	const [first] = entries;
	if (first)
		return first.type === 'question' || first.type === 'ask' || first.type === 'prompt'
			? `${first.name}: ${first.line}`
			: `${first.name} ${first.line}`;
	if (driving && unread) return 'Cannot read finished turns right now';
	return driving && moving.length > 0 ? `Keeping ${moving.length} going` : null;
}

/** An away sentence as plain text. */
export const awayText = ({ chats, text }: AwaySentence): string => {
	const names = chats.map((chat) => chat.name);
	if (names.length === 0) return text;
	return text.startsWith('and ') ? `${names.join(', ')} ${text}` : `${nameList(names)} ${text}`;
};

function reportItem(entry: BriefingEntry): PianolaBriefingItem {
	const base: PianolaBriefingItem = {
		kind: entry.type,
		agent: entry.name,
		...(entry.agentId ? { agentId: entry.agentId } : {}),
		...(entry.tabId ? { tabId: entry.tabId } : {}),
		...(entry.chatName ? { chat: entry.chatName } : {}),
		what: entry.line,
		...(entry.since > 0 ? { since: new Date(entry.since).toISOString() } : {}),
	};
	if (entry.type === 'question') {
		const { question } = entry;
		return {
			...base,
			what: question.text,
			...(question.highRisk ? { highRisk: true as const } : {}),
			...(question.record.drive?.reason ? { why: question.record.drive.reason } : {}),
		};
	}
	if (entry.type === 'task') return { ...base, why: entry.task.detail ?? entry.task.result };
	if (entry.type === 'ask') return { ...base, why: entry.ask.detail };
	return base;
}

/** The same briefing for the command line and Pianola's chat. */
export function briefingReport({
	state,
	driving,
	coverage,
	away,
	entries,
	chats,
}: {
	state: SupervisorState;
	driving: boolean;
	coverage: PianolaCoverage;
	away: AwaySummary | null;
	entries: readonly BriefingEntry[];
	chats: DrivingData;
}): PianolaBriefingReport {
	return {
		watching: state.headline,
		...(state.detail ? { detail: state.detail } : {}),
		driving,
		leftOut: coverage.leftOut.map(({ name }) => name),
		seenOnly: coverage.seenOnly.map(({ name, reason }) => ({ name, reason })),
		away: away ? awaySentences(away).map(awayText) : [],
		items: entries.map(reportItem),
		moving: chats.moving.map(({ agentName, agentId, tabId, goal, told, steps }) => ({
			agent: agentName,
			agentId,
			tabId,
			goal,
			steps,
			...(told ? { told } : {}),
		})),
		finished: chats.finished.map(({ agentName, agentId, tabId, goal, proof, at }) => ({
			agent: agentName,
			agentId,
			tabId,
			goal,
			when: formatRelativeTime(at),
			...(proof ? { proof } : {}),
		})),
	};
}
