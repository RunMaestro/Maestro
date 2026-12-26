/**
 * Pianola keeps an agent going: read a turn that just ended, decide, act once.
 *
 * The scope worker hands over a finished turn like any other question, with its
 * durable claim. This reads it and settles the claim: it sends one message through
 * the fenced answer path, closes the work as done, or leaves it to the person. A turn
 * that changed meanwhile, by the person or anything else, is dropped.
 */

import * as fs from 'fs';
import * as path from 'path';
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
/** A reader that is signed out, limited or silent is asked again later, more and more rarely. */
const RETRY_READ_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];
const READ_GRACE_MS = 10 * 60_000;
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
	/** What ties the checked-out branch to this chat. */
	branchOwner: BranchOwner;
	/** The command that made Pianola stop this turn itself. */
	stopped?: string;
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
	/** Tell the person, once, that turns wait because no model can read them. */
	readerDown: (reason: string) => Promise<void>;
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
	return { requests: requests.slice(-20), earlier: earlier.slice(-60), lastRequestAt };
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

/** What ties a branch to a chat. */
export interface BranchOwner {
	/** When the chat was opened, in epoch ms. */
	since: number;
	/** Set when Maestro made this folder and branch for the agent. */
	worktreeBranch?: string;
}

/** A workflow or a hook that lets a push or a pull request do more than share work. */
const DOES_MORE =
	/\b(?:deploy|publish|release|promote|auto-?merge|merge_when|pages|vercel|netlify|wrangler|kubectl|terraform|helm|aws|gcloud|flyctl|docker\s+push|npm\s+publish|gh\s+pr\s+merge)\b/i;

/**
 * The branch this chat may share, or null. Every part has to be shown by the repository:
 * the branch was made by or for this chat, only its own commits are on the remote, a
 * plain push goes to the same name on the one remote, and nothing known runs on it.
 */
export async function sharePermission(
	instructions: string,
	cwd: string | null,
	owner: BranchOwner
): Promise<SharePermission | null> {
	if (!cwd || !allowsSharing(instructions)) return null;
	const git = async (...args: string[]): Promise<string | null> => {
		const { exitCode, stdout } = await execFileNoThrow('git', args, cwd);
		return exitCode === 0 ? stdout.trim() : null;
	};
	const [branch, remotes, head] = await Promise.all([
		git('symbolic-ref', '--short', 'HEAD'),
		git('remote'),
		git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
	]);
	// With a second remote nobody can say which one is meant.
	if (remotes !== 'origin' || !isFeatureBranch(branch, head?.replace(/^origin\//, ''))) return null;

	const [log, upstream, upstreamRemote, pushRemote, pushDefault, pushUrl, pushRefs, root] =
		await Promise.all([
			git('reflog', 'show', '--format=%ct %gs', branch, '--'),
			git('config', '--get', `branch.${branch}.merge`),
			git('config', '--get', `branch.${branch}.remote`),
			git('config', '--get', `branch.${branch}.pushRemote`),
			git('config', '--get', 'push.default'),
			git('config', '--get', 'remote.origin.pushurl'),
			git('config', '--get-all', 'remote.origin.push'),
			git('rev-parse', '--show-toplevel'),
		]);
	const born = /^(\d+) branch: Created from/.exec(log?.split('\n').at(-1) ?? '');
	const own =
		owner.worktreeBranch === branch || (!!born && Number(born[1]) * 1000 >= owner.since - 1000);
	if (!own || !root) return null;
	if (upstream && upstream !== `refs/heads/${branch}`) return null;
	if ((upstreamRemote ?? 'origin') !== 'origin' || (pushRemote ?? 'origin') !== 'origin')
		return null;
	if (pushUrl || pushRefs || pushDefault === 'matching') return null;

	// Asked at the remote itself: what is known here may be old.
	const listed = await git('ls-remote', '--heads', 'origin', branch);
	if (listed === null) return null;
	const there = listed.split(/\s/)[0];
	if (there) {
		const foreign = await git('rev-list', '--max-count=1', there, `^${branch}`);
		if (foreign !== '') return null;
	}
	return (await pushDoesMore(root)) ? null : { branch, remote: 'origin' };
}

/** Whether a hook or a workflow of the project names something a push must not set off. */
async function pushDoesMore(root: string): Promise<boolean> {
	const files: string[] = [];
	for (const folder of ['.github/workflows', '.circleci', '.buildkite', '.husky', '.git/hooks'])
		for (const name of await fs.promises.readdir(path.join(root, folder)).catch(() => []))
			if (!name.endsWith('.sample')) files.push(path.join(folder, name));
	files.push('.gitlab-ci.yml', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', 'Jenkinsfile');
	for (const file of files) {
		const text = await fs.promises.readFile(path.join(root, file), 'utf8').catch(() => '');
		if (!text || !DOES_MORE.test(text)) continue;
		// A workflow that only starts by hand, on a tag, a release or named branches stays quiet.
		if (file.startsWith(path.join('.github', 'workflows')) && !startsOnAnyBranch(text)) continue;
		return true;
	}
	return false;
}

/** Whether a GitHub workflow starts for a push to a branch nobody named, or a pull request. */
export function startsOnAnyBranch(workflow: string): boolean {
	const on = /^["']?on["']?[ \t]*:[ \t]*(.*)$((?:\n(?:[ \t].*|\s*))*)/m.exec(workflow);
	if (!on) return true;
	const [, inline, block] = on;
	if (
		/\b(?:pull_request|pull_request_target|workflow_run|create|check_suite|status)\b/.test(
			inline + block
		)
	)
		return true;
	if (/\bpush\b/.test(inline)) return true;
	const push = /^([ \t]+)push[ \t]*:[ \t]*(.*)$((?:\n\1[ \t]+.*)*)/m.exec(block);
	if (!push) return /^\s*-\s*push\b/m.test(block);
	const rules = push[2] + push[3];
	// Only literal names are certain not to match. A pattern might.
	const branches = /\bbranches\s*:\s*(\[[^\]]*\]|(?:\n\s+-\s*.*)+)/.exec(rules)?.[1];
	return branches ? /[*?+!]/.test(branches) : !/\btags\s*:/.test(rules);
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
	/** How often a turn could not be read so far. */
	private readonly tries = new Map<string, number>();
	private readerDown = false;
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
			sharePermission(context.sharing, context.cwd, context.branchOwner),
			lookUp(context.cwd, messages.at(-1)?.content ?? ''),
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
			...(context.stopped ? { stopped: context.stopped } : {}),
			share,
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
		const now = actions.context(decisionId);
		if (!now || now.instructions !== context.instructions) return;
		if (verdict.outcome === 'unread') return this.waitForReader(now.record, verdict.reason);
		// A hard stop needs no reader, so it says nothing about whether one is back.
		if (verdict.read) this.readerDown = false;
		this.tries.delete(decisionId);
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
		setTimeout(() => this.take(record.id), delay).unref?.();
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
