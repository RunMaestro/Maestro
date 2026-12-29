/**
 * Pianola keeps an agent going: read a turn that just ended, decide, act once.
 *
 * The scope worker hands over a finished turn like any other question, with its
 * durable claim. This reads it and settles the claim: it sends one message through
 * the fenced answer path, closes the work as done, or leaves it to the person. A turn
 * that changed meanwhile, by the person or anything else, is dropped.
 */

import { logger } from '../utils/logger';
import { finalInHooks, repositoryOf } from './pianola-git';
import { lookUp, lookUpTurn } from './pianola-look-up';
import { captureException } from '../utils/sentry';
import { updatePianolaDecision } from '../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord, PianolaDriveRecord } from '../../shared/pianola/storage';
import { typedWordsOf } from '../../shared/typedWords';
import { PIANOLA_DRIVE_REASON } from '../../shared/pianola/pianola-watcher';
import type { PianolaMessage } from '../../shared/pianola/types';
import {
	decideTurn,
	type DriveExchange,
	type FinishedTurn,
	type PastAnswer,
	type TurnReader,
} from '../../shared/pianola/turn/decide-turn';
import { onlyProse, turnEvidence } from '../../shared/pianola/turn/turn-evidence';
import { readWorkspacePulse } from '../../shared/pianola/turn/workspace-pulse';

const LOG_CONTEXT = '[PianolaDriver]';
/** The log is written by several processes. A busy one is free again in a moment. */
const CLAIM_ATTEMPTS = 6;
const CLAIM_RETRY_MS = 250;
/** A reader that is signed out, limited or silent is asked again later, more and more rarely. */
const RETRY_READ_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];
const READ_GRACE_MS = 10 * 60_000;
/** Turns read at the same time. The rest wait; a turn costs a model call. */
const MAX_READS = 4;
/** A turn that nobody could read for this long goes to the person. */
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
	/** A person typed it, and which words. */
	typed?: true | string;
}

export interface DriverContext {
	record: PianolaDecisionRecord;
	/** The current turn, as the worker's cursor names it. */
	messages: readonly PianolaMessage[];
	/** The whole chat as it is stored, to find what the person asked for. */
	history: readonly ChatRow[];
	observedHigh: boolean;
	/** Everything the person wrote that applies to this agent. */
	instructions: string;
	/** Their saved profile. It says how they tend to decide, and allows nothing. */
	profile?: string;
	/** Bounded advisory context recalled from Pianola Memory. Allows nothing. */
	memories?: string;
	/** What the person typed for the plan that this chat works for. */
	outcome?: readonly string[];
	/** The command that made Pianola stop this turn itself. */
	stopped?: string;
	/** Where the agent works, on this machine. Null when it works on another one. */
	cwd: string | null;
}

export interface DriverActions {
	/**
	 * Null once this turn is no longer the one to decide. An orphan was handed over before a
	 * restart or a pause, and is read from the stored chat.
	 */
	context: (decisionId: string, orphan?: boolean) => DriverContext | null;
	decisions: () => PianolaDecisionRecord[];
	/** Send through the fenced path. Resolves to an error text, or null when it was taken. */
	send: (
		decisionId: string,
		message: string,
		drive: PianolaDriveRecord,
		orphan: boolean
	) => Promise<string | null>;
	settle: (record: PianolaDecisionRecord) => Promise<void>;
	/** Tell the person now: only they can go on, or the work they asked for is done. */
	notify: (record: PianolaDecisionRecord, goal: string) => Promise<void>;
	read: TurnReader;
	/** Tell the person, once, that turns wait because no model can read them. */
	readerDown: (reason: string) => Promise<void>;
	/** Called for every turn that could not be read and enters retry waiting. */
	onUnread?: (record: PianolaDecisionRecord) => void;
	/** Optional bounded advisory recall from Pianola Memory. Never blocks or throws. */
	recall?: (query: string, projectPath: string) => Promise<string | undefined>;
}

/**
 * What the person typed, the work others gave the agent, and what it said between them. Only
 * words with the mark of a person are theirs. Whatever else stands in a chat under their name
 * is work: a command line, a schedule, a plugin, another agent or another machine wrote it.
 */
export function readChat(history: readonly ChatRow[]): {
	requests: string[];
	tasks: string[];
	earlier: string[];
	/** What was asked for last, by whom ever. */
	goal: string;
	/** ISO time of that message, or ''. */
	lastRequestAt: string;
} {
	const requests: string[] = [];
	const tasks: string[] = [];
	const earlier: string[] = [];
	let goal = '';
	let lastRequestAt = '';
	const users = history.flatMap(({ role }, index) => (role === 'user' ? [index] : []));
	const lastUser = users.at(-1) ?? -1;
	history.forEach((row, index) => {
		if (row.role === 'user' && row.content.trim()) {
			// A chat that Pianola's plan opened starts with the task. The rest are its answers.
			if (row.byPianola && index !== users[0]) return;
			const words = typedWordsOf({ text: row.content, typed: row.typed });
			if (words !== null) requests.push(words);
			// A command or a page that came along says what to do, and allows nothing.
			if (words !== row.content) tasks.push(row.content);
			goal = words ?? row.content;
			lastRequestAt = row.timestamp;
		} else if (row.role === 'assistant' && index < lastUser) earlier.push(row.content);
	});
	const keptRequests = requests.length > 20 ? [requests[0], ...requests.slice(-19)] : requests;
	const keptTasks = tasks.length > 5 ? [tasks[0], ...tasks.slice(-4)] : tasks;
	return {
		requests: keptRequests,
		tasks: keptTasks,
		earlier: earlier.slice(-60),
		goal,
		lastRequestAt,
	};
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
						...(entry.drive.stopped ? { stopped: entry.drive.stopped } : {}),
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
			// A browser that nobody signed in to can be an agent's.
			const { source } = lifecycle ?? {};
			return decision.action === 'auto_answer' &&
				source?.kind === 'human' &&
				source.actorId !== 'web-owner'
				? [{ question, answer: decision.answer }]
				: [];
		})
		.slice(-PAST_ANSWERS);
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
	const edited = evidence.files.length > 0 && !onlyProse(evidence.files);
	return {
		progressed: evidence.acted && (edited || !(failing && before?.drive?.failing === failing)),
		...(failing ? { failing } : {}),
		...(evidence.proven && last ? { passed: last.command } : {}),
		...(edited ? { edited: true as const } : {}),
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

/** Well within the time a claim lasts. */
const KEEP_MS = 3 * 60_000;
/** This often a turn without a holder is looked at before it goes to the person. */
const LOST_AFTER = 3;
const LOST =
	'Maestro was restarted or paused, and this chat could not be read since. Look at it yourself.';
const NOT_READ = 'No model could read this for twelve hours. Look at it yourself.';
const NOT_SENT = 'Its next message could not be sent, so the agent stands still.';

export class PianolaDriver {
	private reading = 0;
	private readonly queue: string[] = [];
	private readonly known = new Set<string>();
	/** How often a turn could not be read so far. */
	private readonly tries = new Map<string, number>();
	private readerDown = false;
	/** Turns that wait for a model to come back. Each has a timer of its own. */
	private readonly waiting = new Set<string>();
	/** Turns found without anybody reading them, and how often they could not be read. */
	private readonly orphans = new Map<string, number>();
	private keeper: ReturnType<typeof setInterval> | null = null;
	constructor(private readonly actions: DriverActions) {}

	/** Take one handed-over turn. Returns at once; the claim says that it is being read. */
	take(decisionId: string): void {
		if (this.known.has(decisionId)) return;
		this.waiting.delete(decisionId);
		this.known.add(decisionId);
		// The claim runs out when nobody holds it any more, not while it stands in line.
		this.keeper ??= setInterval(() => void this.keepClaims(), KEEP_MS);
		this.keeper.unref?.();
		this.queue.push(decisionId);
		this.next();
	}

	/** Take one stored waiting turn (swept from chat history without a live native turn). */
	takeOrphan(decisionId: string): void {
		if (!this.orphans.has(decisionId)) this.orphans.set(decisionId, 0);
		this.take(decisionId);
	}

	/**
	 * Take up turns that were handed over and that nobody holds: Maestro was restarted, or
	 * driving was paused meanwhile. The caller asks again and again, see `lost`.
	 */
	async resume(): Promise<void> {
		for (const record of this.actions.decisions()) {
			const { id } = record;
			if (!awaitsDriver(record) || this.known.has(id) || this.waiting.has(id)) continue;
			if (!this.orphans.has(id)) this.orphans.set(id, 0);
			this.take(id);
		}
		await this.keepClaims();
	}

	/** Every turn in line or being read stays claimed for as long as this process lives. */
	private async keepClaims(): Promise<void> {
		for (const id of [...this.known]) {
			// Read again each time: another one may have been settled while this waited.
			const record = this.actions.decisions().find((entry) => entry.id === id);
			if (!record || !this.known.has(id) || !awaitsDriver(record)) continue;
			const now = new Date();
			await this.actions
				.settle(
					updatePianolaDecision(
						record,
						{ deadlineAt: now.getTime() + READ_GRACE_MS },
						now.toISOString()
					)
				)
				.catch((error: unknown) =>
					// Somebody settled it in this very moment, or the log is busy. There is a next time.
					logger.info('Claim not renewed', LOG_CONTEXT, { reason: String(error) })
				);
		}
	}

	/** A turn without a holder that cannot be read. It may only need a moment, so not at once. */
	private async lost(decisionId: string): Promise<void> {
		const tried = this.orphans.get(decisionId);
		if (tried === undefined) return;
		this.orphans.set(decisionId, tried + 1);
		if (tried + 1 < LOST_AFTER) return;
		this.orphans.delete(decisionId);
		const record = this.actions.decisions().find(({ id }) => id === decisionId);
		if (record && awaitsDriver(record))
			await this.close(record, { version: 1, outcome: 'person', stuck: true, reason: LOST }, '');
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
					if (this.known.size === 0 && this.keeper) {
						clearInterval(this.keeper);
						this.keeper = null;
					}
					this.next();
				});
		}
	}

	private async drive(decisionId: string): Promise<void> {
		const { actions } = this;
		const orphan = this.orphans.has(decisionId);
		const context = actions.context(decisionId, orphan);
		if (!context) return this.lost(decisionId);
		const { record, messages } = context;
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
		const { cwd } = context;
		const recallQuery = (chat.goal || messages.at(-1)?.content || '').slice(0, 1200);
		const repository = cwd ? await repositoryOf(cwd) : undefined;
		const [looked, hooked, recalledMemories, workspace] = await Promise.all([
			lookUpTurn(cwd, messages.at(-1)?.content ?? '', chat.earlier),
			cwd ? finalInHooks('git commit', cwd, {}) : null,
			context.memories !== undefined
				? Promise.resolve(context.memories)
				: actions.recall && recallQuery && record.projectPath
					? actions.recall(recallQuery, record.projectPath).catch(() => undefined)
					: Promise.resolve(undefined),
			cwd ? readWorkspacePulse(cwd, repository).catch(() => null) : Promise.resolve(null),
		]);
		// "Commit it" says nothing about a hook that then publishes.
		if (hooked)
			looked.shown = [
				...looked.shown,
				{ command: 'git commit', file: hooked.hook.file, content: hooked.hook.content },
			];
		const memories = recalledMemories?.trim() || undefined;
		const turn: FinishedTurn = {
			messages,
			requests: chat.requests,
			tasks: chat.tasks,
			...(context.outcome?.length ? { outcome: context.outcome } : {}),
			earlier: chat.earlier,
			exchanges: driveExchanges(decisions, record, chat.lastRequestAt, progressed),
			...(proven ? { provenBefore: proven } : {}),
			instructions: context.instructions,
			...(context.profile ? { profile: context.profile } : {}),
			...(memories ? { memories } : {}),
			pastAnswers: pastAnswers(decisions, record),
			observedHigh: context.observedHigh,
			looked,
			...(context.stopped ? { stopped: context.stopped } : {}),
			repository,
			...(workspace ? { workspace } : {}),
		};
		let cost: number | undefined;
		const verdict = await decideTurn(
			turn,
			async (finished, brief) => {
				const reading = await actions.read(finished, brief);
				if (reading?.cost !== undefined) cost = (cost ?? 0) + reading.cost;
				return reading;
			},
			(text) => lookUp(context.cwd, text)
		);
		logger.info('Turn decided', LOG_CONTEXT, {
			agentId: record.agentId,
			outcome: verdict.outcome,
			read: verdict.read,
		});
		// The person may have written, paused or changed something while it was read.
		const now = actions.context(decisionId, orphan);
		if (!now || now.instructions !== context.instructions) return;
		const { goal } = chat;
		if (verdict.outcome === 'unread') {
			const endedAt = Date.parse(messages.at(-1)?.timestamp ?? '');
			if (Date.now() - endedAt < OLD_TURN_MS) return this.waitForReader(now.record, verdict.reason);
			// Nobody read it, so nobody knows whether it is finished.
			return this.close(
				now.record,
				{ version: 1, outcome: 'person', stuck: true, reason: NOT_READ, ...did },
				goal
			);
		}
		// Giving up needs no reader, so it says nothing about whether one is back.
		if (verdict.read) this.readerDown = false;
		this.tries.delete(decisionId);
		const since = decisions.filter(
			(entry) => entry.tabId === record.tabId && entry.timestamp > chat.lastRequestAt
		);
		// Said once more with the finished work, which is where the person looks.
		const repaired = since.flatMap(({ drive }) => drive?.harm ?? []).join(' ');
		const prChecks: PianolaDriveRecord['prChecks'] = workspace?.pr
			? workspace.pr.checksFailed > 0
				? 'fail'
				: workspace.pr.checksPending > 0
					? 'pending'
					: workspace.pr.checksPassed > 0
						? 'pass'
						: undefined
			: undefined;
		const drive: PianolaDriveRecord = {
			version: 1,
			outcome: verdict.outcome,
			reason: verdict.reason,
			...did,
			...(verdict.read ? { read: true as const } : {}),
			...(cost === undefined ? {} : { cost }),
			...(verdict.outcome === 'send' ? { kind: verdict.kind } : {}),
			...(verdict.outcome === 'send' && verdict.decided ? { decided: verdict.decided } : {}),
			...(verdict.outcome === 'send' ? { terms: verdict.terms } : {}),
			...(verdict.outcome === 'send' && verdict.harm ? { harm: verdict.harm } : {}),
			...(verdict.outcome === 'done' && verdict.proof ? { proof: verdict.proof } : {}),
			...(verdict.outcome === 'done' && repaired ? { harm: repaired } : {}),
			...(verdict.outcome === 'done' && workspace?.diffSummary
				? { diffSummary: workspace.diffSummary }
				: {}),
			...(verdict.outcome === 'done' && workspace?.pr
				? {
						prUrl: workspace.pr.url,
						prNumber: workspace.pr.number,
						...(prChecks ? { prChecks } : {}),
					}
				: {}),
			...(verdict.outcome === 'person' && verdict.stop ? { stop: verdict.stop } : {}),
			...(verdict.outcome === 'person' && verdict.stuck ? { stuck: true as const } : {}),
		};
		this.orphans.delete(decisionId);
		if (verdict.outcome === 'send') {
			for (let attempt = 1; ; attempt += 1) {
				try {
					const refused = await actions.send(decisionId, verdict.message, drive, orphan);
					if (!refused) return;
					logger.warn('Message not taken', LOG_CONTEXT, { reason: refused });
					// The chat stands still now, and nobody else would notice.
					await this.close(
						// The try was recorded, so the record is a newer one now.
						actions.decisions().find(({ id }) => id === decisionId) ?? now.record,
						{ ...drive, outcome: 'person', stuck: true, reason: NOT_SENT },
						goal
					);
					return;
				} catch (error) {
					// Nothing was claimed yet, so trying again cannot send twice.
					if (attempt === CLAIM_ATTEMPTS || !actions.context(decisionId, orphan)) throw error;
					await new Promise((resolve) => setTimeout(resolve, CLAIM_RETRY_MS * attempt));
				}
			}
		}
		// Work got done when any turn since the person wrote brought something new.
		const worked = progressed || since.some((entry) => entry.drive?.progressed === true);
		await this.close(now.record, drive, drive.outcome === 'person' || worked ? goal : undefined);
	}

	/**
	 * Nobody could read it, so nothing is sent and nothing is finished. The claim stays, and
	 * the turn is read again later. The person hears about it once, not once per turn.
	 */
	private async waitForReader(record: PianolaDecisionRecord, reason: string): Promise<void> {
		const tried = this.tries.get(record.id) ?? 0;
		this.tries.set(record.id, tried + 1);
		const delay = RETRY_READ_MS[Math.min(tried, RETRY_READ_MS.length - 1)];
		await this.actions.settle(
			updatePianolaDecision(
				record,
				{ deadlineAt: Date.now() + delay + READ_GRACE_MS },
				new Date().toISOString()
			)
		);
		this.waiting.add(record.id);
		setTimeout(() => this.take(record.id), delay).unref?.();
		this.actions.onUnread?.(record);
		if (this.readerDown) return;
		this.readerDown = true;
		await this.actions.readerDown(reason);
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
