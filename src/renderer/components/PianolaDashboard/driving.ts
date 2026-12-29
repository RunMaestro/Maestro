/**
 * What Pianola is keeping going, and what got finished. PURE.
 *
 * Read off the decision log and the chats themselves. A chat counts as finished only
 * when Pianola closed it as done and nothing happened there since.
 */

import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { stripMarkdown } from '../../../shared/markdown';
import type { AITab, Session } from '../../types';
import { visibleAiTabs } from '../../utils/unifiedTabOrderUtils';

interface ChatSubject {
	agentId: string;
	tabId: string;
	agentName: string;
	/** Active branch or worktree branch when known. */
	branch?: string;
	/** What the person asked for, on one line. */
	goal: string;
}

export interface MovingChat extends ChatSubject {
	/** What Pianola last told it, when this turn is Pianola's doing. */
	told?: string;
	/** Pianola is deciding its last turn right now. */
	reading: boolean;
	/** Live operator phase for the fleet strip. */
	phase: 'reading' | 'steering' | 'working';
	/** How many times Pianola moved it on since the person last wrote. */
	steps: number;
	since: number;
}

/** A choice Pianola settled on the way, so that the person can still change it. */
export interface DecidedForYou {
	/** The decision it was made in. */
	id: string;
	question: string;
	/** What came of it, in the agent's words. */
	took: string;
	changed?: string;
}

export interface FinishedChat extends ChatSubject {
	/** The decision that closed it. */
	id: string;
	reason: string;
	/** What shows it, such as a check that passed. */
	proof?: string;
	/** Compact git diff summary captured when this turn settled. */
	diffSummary?: string;
	/** Open pull request link and CI status when detected on the branch. */
	prUrl?: string;
	prNumber?: number;
	prChecks?: 'pass' | 'fail' | 'pending';
	/** Damage that was put right on the way. */
	repaired?: string;
	/** Code changed and no check on record says that it works. */
	unchecked: boolean;
	steps: number;
	decided: DecidedForYou[];
	at: number;
}

export interface DrivingData {
	moving: MovingChat[];
	finished: FinishedChat[];
}

const DAY_MS = 86_400_000;

/** The person's last message in a chat. Pianola's own do not say what was asked for. */
export function goalOf(tab: AITab): { text: string; at: number } | null {
	for (let i = tab.logs.length - 1; i >= 0; i -= 1) {
		const log = tab.logs[i];
		if (log.source !== 'user' || log.byPianola || !log.text.trim()) continue;
		const line = stripMarkdown(log.text).trim().split(/\n/)[0];
		return { text: line.length > 90 ? `${line.slice(0, 87)}...` : line, at: log.timestamp };
	}
	return null;
}

const oneLine = (text: string, max: number): string => {
	const line = stripMarkdown(text).replace(/\s+/g, ' ').trim();
	return line.length > max ? `${line.slice(0, max - 3)}...` : line;
};

/** A long command line says no more than its first part. */
const shortProof = (proof: string): string => {
	const command = /^`([^`]+)`/.exec(proof)?.[1];
	if (!command || command.length <= 60) return proof;
	const first = command.split(/\s*(?:&&|;|\||\n)\s*/)[0];
	return `\`${first.length > 60 ? `${first.slice(0, 57)}...` : first}\`${proof.slice(command.length + 2)}`;
};

/** The choices made in a chat, each with the first thing the agent said after it. */
function decidedIn(tab: AITab, sent: readonly PianolaDecisionRecord[]): DecidedForYou[] {
	return sent.flatMap((record): DecidedForYou[] => {
		const { decided, changed } = record.drive ?? {};
		if (!decided || record.decision.action !== 'auto_answer') return [];
		const at = Date.parse(record.timestamp);
		const said = tab.logs.find(
			(log) =>
				log.timestamp >= at && (log.source === 'ai' || log.source === 'stdout') && log.text.trim()
		);
		return [
			{
				id: record.id,
				question: decided,
				took: oneLine(said?.text ?? record.decision.answer, 140),
				...(changed ? { changed } : {}),
			},
		];
	});
}

export function deriveDriving(
	sessions: readonly Session[],
	decisions: readonly PianolaDecisionRecord[],
	now: number,
	branchOf?: (agentId: string) => string | undefined
): DrivingData {
	const byTab = new Map<string, PianolaDecisionRecord[]>();
	for (const record of decisions) {
		if (!record.drive) continue;
		const known = byTab.get(record.tabId);
		if (known) known.push(record);
		else byTab.set(record.tabId, [record]);
	}
	const moving: MovingChat[] = [];
	const finished: FinishedChat[] = [];
	for (const session of sessions) {
		// A worker of an outcome runs in a chat outside the tab strip. It is work all the same.
		const shown = new Set(visibleAiTabs(session.aiTabs));
		for (const tab of session.aiTabs) {
			if (!shown.has(tab) && !byTab.has(tab.id)) continue;
			const records = byTab.get(tab.id) ?? [];
			const last = records.at(-1);
			const reading =
				last?.drive?.outcome === 'reading' && last.lifecycle?.status === 'mira_processing';
			if (tab.state !== 'busy' && !last) continue;
			const goal = goalOf(tab);
			if (!goal) continue;
			const own = records.filter((record) => Date.parse(record.timestamp) >= goal.at);
			const sent = own.filter((record) => record.drive?.outcome === 'send' && record.dispatched);
			const branch = session.worktreeBranch || branchOf?.(session.id) || undefined;
			const subject: ChatSubject = {
				agentId: session.id,
				tabId: tab.id,
				agentName: session.name,
				...(branch ? { branch } : {}),
				goal: goal.text,
			};
			if (tab.state === 'busy' || reading) {
				const told = sent.at(-1)?.decision;
				const hasTold = told?.action === 'auto_answer';
				moving.push({
					...subject,
					reading,
					phase: reading ? 'reading' : hasTold ? 'steering' : 'working',
					steps: sent.length,
					...(hasTold ? { told: told.answer } : {}),
					since: goal.at,
				});
				continue;
			}
			const closed = own.at(-1);
			if (closed?.drive?.outcome !== 'done' || closed.lifecycle?.status !== 'done') continue;
			const at = Date.parse(closed.lifecycle.updatedAt);
			// A plain answer is not work that got done. Only a turn that changed something is.
			const worked = own.some((record) => record.drive?.progressed);
			if (now - at > DAY_MS || !worked) continue;
			finished.push({
				...subject,
				id: closed.id,
				reason: closed.drive.reason,
				...(closed.drive.proof ? { proof: shortProof(closed.drive.proof) } : {}),
				...(closed.drive.diffSummary ? { diffSummary: closed.drive.diffSummary } : {}),
				...(closed.drive.prUrl ? { prUrl: closed.drive.prUrl } : {}),
				...(closed.drive.prNumber !== undefined ? { prNumber: closed.drive.prNumber } : {}),
				...(closed.drive.prChecks ? { prChecks: closed.drive.prChecks } : {}),
				...(closed.drive.harm ? { repaired: closed.drive.harm } : {}),
				unchecked: !closed.drive.proof && own.some((record) => record.drive?.edited),
				steps: sent.length,
				decided: decidedIn(tab, sent),
				at,
			});
		}
	}
	return {
		moving: moving.sort((a, b) => b.steps - a.steps || b.since - a.since),
		finished: finished.sort((a, b) => b.at - a.at),
	};
}
