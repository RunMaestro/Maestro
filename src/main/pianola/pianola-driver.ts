/**
 * Pianola keeps an agent going: read a turn that just ended, decide, act once.
 *
 * The scope worker hands over a finished turn like any other question, with its
 * durable claim. This reads it and settles the claim: it sends one message through
 * the fenced answer path, closes the work as done, or leaves it to the person. A turn
 * that changed meanwhile, by the person or anything else, is dropped.
 */

import { execFileNoThrow } from '../utils/execFile';
import { logger } from '../utils/logger';
import { lookUp } from './pianola-look-up';
import { captureException } from '../utils/sentry';
import { updatePianolaDecision } from '../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord, PianolaDriveRecord } from '../../shared/pianola/storage';
import { PIANOLA_DRIVE_REASON } from '../../shared/pianola/pianola-watcher';
import type { PianolaMessage } from '../../shared/pianola/types';
import { isFeatureBranch, type SharePermission } from '../../shared/pianola/turn/action-risk';
import {
	decideTurn,
	type DriveExchange,
	type FinishedTurn,
	type PastAnswer,
	type TurnReader,
} from '../../shared/pianola/turn/decide-turn';
import { allowsSharing } from '../../shared/pianola/turn/instructions';
import { onlyProse, turnEvidence } from '../../shared/pianola/turn/turn-evidence';

const LOG_CONTEXT = '[PianolaDriver]';
/** The log is written by several processes. A busy one is free again in a moment. */
const CLAIM_ATTEMPTS = 6;
const CLAIM_RETRY_MS = 250;
/** Turns read at the same time. The rest wait; a turn costs a model call. */
const MAX_READS = 4;
/** A turn older than this is history. The person can always write to that chat. */
const OLD_TURN_MS = 12 * 3_600_000;
/** How far back an answer of the person's still says how they decide. */
const PAST_ANSWERS = 20;

/** A row of a chat's stored history, oldest first. */
export interface ChatRow {
	role: string;
	content: string;
	timestamp: string;
	/** Pianola sent it. */
	byPianola?: string;
}

export interface DriverContext {
	record: PianolaDecisionRecord;
	/** The current turn, as the worker's cursor names it. */
	messages: readonly PianolaMessage[];
	/** The whole chat as it is stored, to find what the person asked for. */
	history: readonly ChatRow[];
	observedHigh: boolean;
	/** Everything the person wrote that applies to this agent, plus their saved profile. */
	instructions: string;
	/** The part of it that may allow sharing a branch: only what the person saved. */
	sharing: string;
	/** Where the agent works, on this machine. Null when it works on another one. */
	cwd: string | null;
}

export interface DriverActions {
	/** Null once this turn is no longer the one to decide. */
	context: (decisionId: string) => DriverContext | null;
	decisions: () => PianolaDecisionRecord[];
	/** Send through the fenced path. Resolves to an error text, or null when it was taken. */
	send: (decisionId: string, message: string, drive: PianolaDriveRecord) => Promise<string | null>;
	settle: (record: PianolaDecisionRecord) => Promise<void>;
	/** Tell the person now: only they can go on, or the work they asked for is done. */
	notify: (record: PianolaDecisionRecord, goal: string) => Promise<void>;
	read: TurnReader;
}

/** The person's own messages, and what the agent said between them. */
export function readChat(history: readonly ChatRow[]): {
	requests: string[];
	earlier: string[];
	/** ISO time of the person's last message, or ''. */
	lastRequestAt: string;
} {
	const requests: string[] = [];
	const earlier: string[] = [];
	let lastRequestAt = '';
	let lastUser = -1;
	history.forEach((row, index) => {
		if (row.role === 'user') lastUser = index;
	});
	history.forEach((row, index) => {
		if (row.role === 'user' && !row.byPianola && row.content.trim()) {
			requests.push(row.content);
			lastRequestAt = row.timestamp;
		} else if (row.role === 'assistant' && index < lastUser) earlier.push(row.content);
	});
	return { requests: requests.slice(-8), earlier: earlier.slice(-12), lastRequestAt };
}

/** What Pianola sent in this chat since the person last wrote, and what came of it. */
export function driveExchanges(
	decisions: readonly PianolaDecisionRecord[],
	record: PianolaDecisionRecord,
	lastRequestAt: string,
	progressedNow: boolean
): DriveExchange[] {
	const chain = decisions.filter(
		(entry) =>
			entry.id !== record.id &&
			entry.agentId === record.agentId &&
			entry.tabId === record.tabId &&
			!!entry.drive &&
			entry.timestamp > lastRequestAt
	);
	return chain.flatMap((entry, index): DriveExchange[] =>
		entry.drive?.outcome === 'send' && entry.decision.action === 'auto_answer' && entry.dispatched
			? [
					{
						sent: entry.decision.answer,
						kind: entry.drive.kind ?? 'answer',
						// The turn after it was decided next, and that decision says what it did.
						progressed: chain[index + 1]?.drive?.progressed ?? progressedNow,
					},
				]
			: []
	);
}

/** The person's own answers in this project, newest last. */
function pastAnswers(
	decisions: readonly PianolaDecisionRecord[],
	record: PianolaDecisionRecord
): PastAnswer[] {
	return decisions
		.flatMap((entry): PastAnswer[] => {
			const { decision, lifecycle, classification, drive } = entry;
			if (entry.id === record.id || entry.dryRun || entry.projectPath !== record.projectPath)
				return [];
			const question = classification.questionText ?? classification.topic;
			if (drive?.changed)
				return [{ question: drive.decided ?? question, answer: drive.changed, corrected: true }];
			return decision.action === 'auto_answer' && lifecycle?.source.kind === 'human'
				? [{ question, answer: decision.answer }]
				: [];
		})
		.slice(-PAST_ANSWERS);
}

/** The branch this chat may share, or null when that is not certain. */
export async function sharePermission(
	instructions: string,
	cwd: string | null
): Promise<SharePermission | null> {
	if (!cwd || !allowsSharing(instructions)) return null;
	const git = async (...args: string[]): Promise<string | null> => {
		const { exitCode, stdout } = await execFileNoThrow('git', args, cwd);
		return exitCode === 0 ? stdout.trim() : null;
	};
	const [branch, remote, head] = await Promise.all([
		git('symbolic-ref', '--short', 'HEAD'),
		git('remote', 'get-url', 'origin'),
		git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
	]);
	// Without a known remote and its default branch nobody can say whose branch this is.
	return remote && isFeatureBranch(branch, head?.replace(/^origin\//, '')) ? { branch } : null;
}

/**
 * Whether the turn brought anything new. Doing something is not enough: the same
 * check failing twice in a row is standing still.
 */
function madeProgress(
	messages: readonly PianolaMessage[],
	before: PianolaDecisionRecord | undefined
): Pick<PianolaDriveRecord, 'progressed' | 'failing' | 'passed' | 'edited'> & {
	progressed: boolean;
} {
	const evidence = turnEvidence(messages);
	const last = evidence.checks.at(-1);
	const failing = last && !last.passed ? last.command : undefined;
	return {
		progressed: evidence.acted && !(failing && before?.drive?.failing === failing),
		...(failing ? { failing } : {}),
		...(evidence.proven && last ? { passed: last.command } : {}),
		...(evidence.files.length > 0 && !onlyProse(evidence.files) ? { edited: true as const } : {}),
	};
}

/** The last check that passed in this chat since the person wrote, unless files changed since. */
function provenBefore(chain: readonly PianolaDecisionRecord[]): string | undefined {
	for (const { drive } of [...chain].reverse()) {
		if (drive?.passed) return drive.passed;
		if (drive?.edited) return undefined;
	}
	return undefined;
}

export class PianolaDriver {
	private reading = 0;
	private readonly queue: string[] = [];
	private readonly known = new Set<string>();
	constructor(private readonly actions: DriverActions) {}

	/** Take one handed-over turn. Returns at once; the claim says that it is being read. */
	take(decisionId: string): void {
		if (this.known.has(decisionId)) return;
		this.known.add(decisionId);
		this.queue.push(decisionId);
		this.next();
	}

	private next(): void {
		while (this.reading < MAX_READS && this.queue.length > 0) {
			const id = this.queue.shift()!;
			this.reading += 1;
			void this.drive(id)
				.catch((error: unknown) => {
					logger.error('Turn not decided', LOG_CONTEXT, {
						reason: error instanceof Error ? (error.stack ?? error.message) : 'unknown',
					});
					void captureException(error, { operation: 'drive a finished Pianola turn' });
				})
				.finally(() => {
					this.reading -= 1;
					this.known.delete(id);
					this.next();
				});
		}
	}

	private async drive(decisionId: string): Promise<void> {
		const { actions } = this;
		const context = actions.context(decisionId);
		if (!context) return;
		const { record, messages } = context;
		// Driving that starts today does not wake up what ended yesterday.
		const endedAt = Date.parse(messages.at(-1)?.timestamp ?? '');
		if (Date.now() - endedAt > OLD_TURN_MS)
			return this.close(record, {
				version: 1,
				outcome: 'done',
				reason: 'It ended long before this.',
			});
		const decisions = actions.decisions();
		const chat = readChat(context.history);
		const before = [...decisions]
			.reverse()
			.find((entry) => entry.id !== decisionId && entry.tabId === record.tabId && !!entry.drive);
		const did = madeProgress(messages, before);
		const { progressed } = did;
		const proven = provenBefore(
			decisions.filter(
				(entry) =>
					entry.id !== decisionId &&
					entry.tabId === record.tabId &&
					entry.timestamp > chat.lastRequestAt
			)
		);
		const [share, looked] = await Promise.all([
			sharePermission(context.sharing, context.cwd),
			context.cwd ? lookUp(context.cwd, messages.at(-1)?.content ?? '') : Promise.resolve([]),
		]);
		const turn: FinishedTurn = {
			messages,
			requests: chat.requests,
			earlier: chat.earlier,
			exchanges: driveExchanges(decisions, record, chat.lastRequestAt, progressed),
			...(proven ? { provenBefore: proven } : {}),
			instructions: context.instructions,
			pastAnswers: pastAnswers(decisions, record),
			observedHigh: context.observedHigh,
			looked,
			share,
		};
		let cost: number | undefined;
		const verdict = await decideTurn(turn, async (finished, brief) => {
			const reading = await actions.read(finished, brief);
			cost = reading?.cost;
			return reading;
		});
		logger.info('Turn decided', LOG_CONTEXT, {
			agentId: record.agentId,
			outcome: verdict.outcome,
			read: verdict.read,
		});
		// The person may have written, paused or changed something while it was read.
		const now = actions.context(decisionId);
		if (!now || now.instructions !== context.instructions) return;
		const drive: PianolaDriveRecord = {
			version: 1,
			outcome: verdict.outcome,
			reason: verdict.reason,
			...did,
			...(verdict.read ? { read: true as const } : {}),
			...(cost === undefined ? {} : { cost }),
			...(verdict.outcome === 'send' ? { kind: verdict.kind } : {}),
			...(verdict.outcome === 'send' && verdict.decided ? { decided: verdict.decided } : {}),
			...(verdict.outcome === 'send' && share ? { branch: share.branch } : {}),
			...(verdict.outcome === 'done' && verdict.proof ? { proof: verdict.proof } : {}),
			...(verdict.outcome === 'person' && verdict.stop ? { stop: verdict.stop } : {}),
			...(verdict.outcome === 'person' && verdict.stuck ? { stuck: true as const } : {}),
		};
		if (verdict.outcome === 'send') {
			for (let attempt = 1; ; attempt += 1) {
				try {
					const refused = await actions.send(decisionId, verdict.message, drive);
					if (refused) logger.info('Message not taken', LOG_CONTEXT, { reason: refused });
					return;
				} catch (error) {
					// Nothing was claimed yet, so trying again cannot send twice.
					if (attempt === CLAIM_ATTEMPTS || !actions.context(decisionId)) throw error;
					await new Promise((resolve) => setTimeout(resolve, CLAIM_RETRY_MS * attempt));
				}
			}
		}
		// Work got done when any turn since the person wrote brought something new.
		const worked =
			progressed ||
			decisions.some(
				(entry) =>
					entry.tabId === record.tabId &&
					entry.timestamp > chat.lastRequestAt &&
					entry.drive?.progressed === true
			);
		const goal = chat.requests.at(-1) ?? '';
		await this.close(now.record, drive, drive.outcome === 'person' || worked ? goal : undefined);
	}

	/** Settle a turn without sending. `goal` is set when the person is told about it. */
	private async close(
		record: PianolaDecisionRecord,
		drive: PianolaDriveRecord,
		goal?: string
	): Promise<void> {
		const now = new Date().toISOString();
		const source = {
			kind: 'manager' as const,
			actorId: record.lifecycle!.managerAgentId,
			timestamp: now,
		};
		const done = drive.outcome === 'done';
		const next = updatePianolaDecision(
			{
				...record,
				drive,
				decision: {
					action: done ? 'ignore' : 'escalate',
					matchedRuleId: null,
					reason: drive.reason,
				},
			},
			{
				status: done ? 'done' : 'waiting_human',
				nextActor: done ? 'none' : 'human',
				nextAction: drive.reason,
				source,
			},
			now
		);
		await this.actions.settle(next);
		if (goal !== undefined) await this.actions.notify(next, goal);
	}
}

/** Whether a record is a finished turn that its host still has to decide. */
export const awaitsDriver = (record: PianolaDecisionRecord): boolean =>
	record.drive?.outcome === 'reading' &&
	record.decision.reason === PIANOLA_DRIVE_REASON &&
	record.lifecycle?.status === 'mira_processing';
