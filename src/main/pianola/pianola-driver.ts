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
import * as yaml from 'js-yaml';
import { isRecord } from '../../shared/typeGuards';
import { logger } from '../utils/logger';
import { gitIn, hookReport } from './pianola-git';
import { lookUp } from './pianola-look-up';
import { escapeRegExp } from '../../shared/stringUtils';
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
import { commandHardStop, fileHardStop } from '../../shared/pianola/turn/tool-guard';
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
	/** The person saved words that let Pianola push a chat's own branch. */
	sharing: boolean;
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
 * the branch was made here, by or for this chat, only its own commits are on the remote, a
 * plain push goes to the same name on the one remote, and nothing known runs on it.
 */
export async function sharePermission(
	allowed: boolean,
	cwd: string | null,
	owner: BranchOwner
): Promise<SharePermission | null> {
	if (!cwd || !allowed) return null;
	const git = (...args: string[]): Promise<string | null> => gitIn(cwd, ...args);
	const [branch, remotes, head] = await Promise.all([
		git('symbolic-ref', '--short', 'HEAD'),
		git('remote'),
		git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
	]);
	// With a second remote nobody can say which one is meant.
	if (remotes !== 'origin' || !isFeatureBranch(branch, head?.replace(/^origin\//, ''))) return null;

	const [log, settings, fetchUrl, pushUrl, root] = await Promise.all([
		// The time of the entry. A commit can be much older or newer than its branch.
		git('reflog', 'show', '--date=unix', '--format=%gd %gs', branch, '--'),
		git('config', '--list', '--null'),
		git('remote', 'get-url', 'origin'),
		git('remote', 'get-url', '--push', '--all', 'origin'),
		git('rev-parse', '--show-toplevel'),
	]);
	const born = /@\{(\d+)\} branch: Created from (.+)$/.exec(log?.split('\n').at(-1) ?? '');
	// Checked out from the remote's branch of that name, it is somebody else's.
	if (!born || !root || new RegExp(`(?:^|/)origin/${escapeRegExp(branch)}$`).test(born[2]))
		return null;
	if (owner.worktreeBranch !== branch && Number(born[1]) * 1000 < owner.since - 1000) return null;
	// Two addresses, or another one for pushing, and it arrives somewhere else.
	if (!fetchUrl || pushUrl !== fetchUrl) return null;
	if (pushesMore(settings ?? '', branch)) return null;

	// Asked at the remote itself: what is known here may be old.
	const listed = await git('ls-remote', '--heads', 'origin', branch);
	if (listed === null) return null;
	const there = listed.split(/\s/)[0];
	if (there) {
		// It is there already, so this clone has to be the one that first put it there.
		const pushes = await git(
			'reflog',
			'show',
			'--format=%gs',
			`refs/remotes/origin/${branch}`,
			'--'
		);
		if (pushes?.split('\n').at(-1) !== 'update by push') return null;
		const foreign = await git('rev-list', '--max-count=1', there, `^${branch}`);
		if (foreign !== '') return null;
	}
	const hooks = await hookReport(cwd, 'push');
	if (hooks.stop || hooks.unclear || (await pushDoesMore(root))) return null;
	return { branch, remote: 'origin' };
}

/** Whether git is set up to send more than this branch, or to send it somewhere else. */
function pushesMore(settings: string, branch: string): boolean {
	const values = new Map(
		settings.split('\0').map((entry): [string, string] => {
			const at = entry.indexOf('\n');
			// A key without a value stands for "true".
			return at < 0 ? [entry, 'true'] : [entry.slice(0, at), entry.slice(at + 1)];
		})
	);
	const own = `branch.${branch}`;
	const on = (key: string): boolean => {
		const value = values.get(key);
		return value !== undefined && !/^(?:false|no|off|0|)$/i.test(value);
	};
	return (
		(values.get(`${own}.merge`) ?? `refs/heads/${branch}`) !== `refs/heads/${branch}` ||
		(values.get(`${own}.remote`) ?? 'origin') !== 'origin' ||
		(values.get(`${own}.pushremote`) ?? values.get('remote.pushdefault') ?? 'origin') !==
			'origin' ||
		values.get('push.default') === 'matching' ||
		values.has('remote.origin.push') ||
		on('remote.origin.mirror') ||
		on('push.followtags') ||
		on('push.pushoption') ||
		/^(?:on-demand|only)$/.test(values.get('push.recursesubmodules') ?? '')
	);
}

/** Services that merge a pull request by themselves once they are set up. */
const MERGE_BOTS = [
	'.mergify.yml',
	'.mergify/config.yml',
	'.github/mergify.yml',
	'.kodiak.toml',
	'.github/.kodiak.toml',
	'bors.toml',
	'.github/bors.toml',
	'.bulldozer.yml',
	'.policy.yml',
	'.github/auto-merge.yml',
	'.github/automerge.yml',
	'.trunk/merge.yaml',
];

/** CI of other services. What it does on a push is not read, so it is not known to be harmless. */
const OTHER_CI = [
	'.gitlab-ci.yml',
	'azure-pipelines.yml',
	'bitbucket-pipelines.yml',
	'Jenkinsfile',
	'.circleci',
	'.buildkite',
	'.travis.yml',
	'.drone.yml',
	'.woodpecker.yml',
	'appveyor.yml',
];

/** Actions that fetch, set up, check or keep results. */
const HARMLESS_ACTION =
	/^(?:actions\/(?:checkout|cache(?:\/\w+)?|setup-[\w-]+|(?:up|down)load-artifact|dependency-review-action)|pnpm\/action-setup|oven-sh\/setup-bun|denoland\/setup-deno|dtolnay\/rust-toolchain|actions-rs\/[\w-]+|swatinem\/rust-cache|astral-sh\/(?:setup-uv|ruff-action)|ruby\/setup-ruby|shivammathur\/setup-php|gradle\/(?:actions\/[\w-]+|gradle-build-action|wrapper-validation-action)|golangci\/golangci-lint-action|codecov\/codecov-action|coverallsapp\/github-action|github\/codeql-action\/[\w-]+|docker\/setup-[\w-]+|cypress-io\/github-action|browser-actions\/[\w-]+|subosito\/flutter-action|erlef\/setup-beam|julia-actions\/setup-julia|haskell-actions\/setup)@/i;

/**
 * Whether something runs on a push or a pull request that is not known to only check it.
 * A name says little here: whatever cannot be followed to its end counts as doing more.
 */
async function pushDoesMore(root: string): Promise<boolean> {
	const present = await Promise.all(
		[...MERGE_BOTS, ...OTHER_CI].map((file) =>
			fs.promises.access(path.join(root, file)).then(
				() => true,
				() => false
			)
		)
	);
	if (present.includes(true)) return true;
	const folder = path.join(root, '.github', 'workflows');
	for (const name of await fs.promises.readdir(folder).catch(() => [])) {
		if (!/\.ya?ml$/.test(name)) continue;
		const text = await fs.promises.readFile(path.join(folder, name), 'utf8').catch(() => null);
		// A workflow that only starts by hand, on a tag, a release or named branches stays quiet.
		if (text === null || (startsOnAnyBranch(text) && !(await onlyChecks(root, text)))) return true;
	}
	return false;
}

const records = (value: unknown): Record<string, unknown>[] =>
	(Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : []).filter(isRecord);

/** Whether every step of a workflow is known to stay with the change it checks. */
async function onlyChecks(root: string, text: string): Promise<boolean> {
	if (DOES_MORE.test(text)) return false;
	let workflow: unknown;
	try {
		workflow = yaml.load(text);
	} catch {
		return false;
	}
	if (!isRecord(workflow)) return false;
	const commands: string[] = [];
	for (const job of [workflow, ...records(workflow.jobs)]) {
		// A job of a reusable workflow, or one that enters a deployment environment.
		if (job.uses || job.environment || !mayOnlyRead(job.permissions)) return false;
		for (const step of records(job.steps)) {
			if (typeof step.uses === 'string' && !HARMLESS_ACTION.test(step.uses)) return false;
			if (typeof step.run === 'string') commands.push(step.run);
		}
	}
	const { shown, unclear } = await lookUp(root, `\`\`\`\n${commands.join('\n')}\n\`\`\``);
	return (
		unclear.length === 0 &&
		!commands.some((command) => commandHardStop(command, null)) &&
		!shown.some(
			({ file, content, imported }) =>
				(!imported && DOES_MORE.test(content)) || !!fileHardStop(file, content, null, imported)
		)
	);
}

/** Checks may write comments and statuses, not code, packages or deployments. */
const mayOnlyRead = (permissions: unknown): boolean =>
	permissions === undefined ||
	permissions === 'read-all' ||
	(isRecord(permissions) &&
		Object.entries(permissions).every(
			([scope, level]) =>
				level !== 'write' || /^(?:checks|statuses|pull-requests|security-events)$/.test(scope)
		));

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

const NOT_READ = 'No model could read this for twelve hours. Look at it yourself.';
const NOT_SENT = 'Its next message could not be sent, so the agent stands still.';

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
		const [share, looked, commit] = await Promise.all([
			sharePermission(context.sharing, context.cwd, context.branchOwner),
			lookUp(context.cwd, messages.at(-1)?.content ?? ''),
			context.cwd ? hookReport(context.cwd, 'commit') : null,
		]);
		// "Commit it" says nothing about a hook that then pushes.
		if (commit?.stop && commit.hook)
			looked.shown = [
				...looked.shown,
				{ command: 'git commit', file: commit.hook.file, content: commit.hook.content ?? '' },
			];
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
		const goal = chat.requests.at(-1) ?? '';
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
					if (!refused) return;
					logger.warn('Message not taken', LOG_CONTEXT, { reason: refused });
					// The chat stands still now, and nobody else would notice.
					await this.close(
						now.record,
						{ ...drive, outcome: 'person', stuck: true, reason: NOT_SENT },
						goal
					);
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
