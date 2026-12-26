/** The driver wired to this desktop: its stores, its model and its way to send. */

import { isEncoreFeatureEnabled } from '../../shared/encoreFeatureDefaults';
import { stripMarkdown } from '../../shared/markdown';
import {
	releaseHandedTurn,
	updatePianolaDecision,
} from '../../shared/pianola/pianola-decision-lifecycle';
import { ONLY_WATCHES } from '../../shared/pianola/pianola-standing';
import type { PianolaDecisionRecord } from '../../shared/pianola/storage';
import {
	allowsSharing,
	instructionsFor,
	parseSharing,
	SHARING_SCHEMA,
	unreadTexts,
	type PianolaInstructions,
} from '../../shared/pianola/turn/instructions';
import { pianolaScopeSnapshotFromDesktop } from '../../shared/pianola/pianola-scope-cycle';
import { getSessionsStore, getSettingsStore } from '../stores';
import { logger } from '../utils/logger';
import type { MessageHandlerCallbacks } from '../web-server/handlers/messageHandlers/types';
import { awaitsDriver, PianolaDriver, type ChatRow, type DriverContext } from './pianola-driver';
import { stoppedCommand } from './pianola-driven-turn';
import { readDrivenTurn, readStoredTurn, resolvePianolaDecision } from './pianola-decisions';
import { getPrompt } from '../prompt-manager';
import { readInstructions, writeSharing } from './pianola-instructions-store';
import { describeFinished, FinishedNotices } from './pianola-notices';
import * as store from './pianola-store-main';
import {
	askReader,
	createTurnReader,
	readerState,
	readReaderSetting,
	type PianolaReaderState,
	type TurnReaderDeps,
} from './pianola-turn-reader';

type Callbacks = Partial<
	Pick<
		MessageHandlerCallbacks,
		'listDesktopSessions' | 'getStoredSessionHistory' | 'executeCommand' | 'notifyToast'
	>
>;

let callbacks: Callbacks = {};
let readerDeps: TurnReaderDeps | null = null;
let driver: PianolaDriver | null = null;

/** Called once while Pianola is set up. Until then a turn is decided without a model. */
export function configurePianolaDriver(deps: TurnReaderDeps): void {
	readerDeps = deps;
	driver = null;
}

/** What reads finished turns, for the page to name and to warn about. */
export const driverReaderState = (setting: unknown): PianolaReaderState =>
	readerState(readerDeps?.choice() ?? null, readReaderSetting(setting));

const SHARING_RETRY_MS = 5 * 60_000;
let checking: Promise<PianolaInstructions> | null = null;
let checkedAt = 0;

/**
 * Read what the saved texts say about pushing, each of them once. The answers are kept
 * with the texts, so that no turn has to guess about wording. `now` is for the person who
 * just saved; everybody else waits a while after a failed try.
 */
export function checkSharing(now = false): Promise<PianolaInstructions> {
	const dir = store.pianolaDir();
	const deps = readerDeps;
	if (checking) return checking.then(() => (now ? checkSharing() : readInstructions(dir)));
	const texts = unreadTexts(readInstructions(dir));
	if (!deps || texts.length === 0 || (!now && Date.now() - checkedAt < SHARING_RETRY_MS))
		return Promise.resolve(readInstructions(dir));
	checkedAt = Date.now();
	checking = (async () => {
		for (const text of texts) {
			const answer = await askReader(
				deps,
				getPrompt('pianola-sharing'),
				JSON.stringify({ text }),
				SHARING_SCHEMA
			);
			const verdict = answer && parseSharing(answer.content, text);
			// The person may have saved something else meanwhile. Then nobody needs this one.
			if (verdict && unreadTexts(readInstructions(dir)).includes(text))
				writeSharing(dir, text, verdict);
		}
		return readInstructions(dir);
	})().finally(() => (checking = null));
	return checking;
}

/** The person's words for one agent, and the decision profile they approved before. */
function wordsFor(
	record: PianolaDecisionRecord,
	owners: Parameters<typeof instructionsFor>[2]
): Pick<DriverContext, 'instructions' | 'sharing'> {
	const saved = readInstructions(store.pianolaDir());
	// Saved from the command line, or while no model answered. It is a no until then.
	if (unreadTexts(saved).length > 0) void checkSharing();
	const own = instructionsFor(saved, record.agentId, owners);
	const profile = store.getProfile(record.projectPath).entry?.profile.trim();
	return {
		instructions: profile ? `${own}\n\nHow the person tends to decide:\n${profile}` : own,
		sharing: allowsSharing(saved, record.agentId, owners),
	};
}

function context(decisionId: string, orphan = false): DriverContext | null {
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) return null;
	const record = store.readDecisions().find((entry) => entry.id === decisionId);
	if (!record || !awaitsDriver(record)) return null;
	try {
		const { messages, observedHigh, owners, openedAt } = orphan
			? readStoredTurn(callbacks, record)
			: readDrivenTurn(callbacks, record);
		const agent = getSessionsStore()
			.get('sessions', [])
			.find((session) => session?.id === record.agentId);
		const stopped = stoppedCommand(record.agentId, record.tabId);
		const history = callbacks.getStoredSessionHistory?.(record.tabId)?.messages ?? [];
		return {
			record,
			messages,
			history: history as readonly ChatRow[],
			observedHigh,
			...wordsFor(record, owners),
			branchOwner: {
				since: openedAt,
				// Maestro made this folder and its branch for this agent.
				...(agent?.parentSessionId && agent.worktreeBranch
					? { worktreeBranch: agent.worktreeBranch }
					: {}),
			},
			...(stopped ? { stopped } : {}),
			...(orphan ? { readOnly: true as const } : {}),
			cwd: owners.get(record.agentId)?.remote === false ? owners.get(record.agentId)!.cwd : null,
		};
	} catch (error) {
		// The chat moved on, was paused or left out. Whatever is there now has its own turn.
		logger.info('Turn not readable', '[PianolaDriver]', {
			agentId: record.agentId,
			reason: error instanceof Error ? error.message : 'unknown',
		});
		return null;
	}
}

const PAUSED = 'Pianola was paused before it answered';

async function send(
	decisionId: string,
	message: string,
	drive: NonNullable<PianolaDecisionRecord['drive']>
): Promise<string | null> {
	const outcome = await resolvePianolaDecision(
		callbacks,
		{ decisionId, answer: message },
		{ kind: 'driver', drive }
	);
	if (outcome.status !== 'rejected') return null;
	const record = store.readDecisions().find((entry) => entry.id === decisionId);
	const list = store
		.readSupervisorTargets()
		.find(({ id }) => id === record?.lifecycle?.guard.scopeId);
	// The person switched to only watching, or paused, while this was on its way. That is
	// their word, not a failure: what the agent asked is still open, and nothing was sent.
	if (record?.lifecycle && !(list?.enabled && list.drive)) {
		await store.appendDecisionAsync(
			releaseHandedTurn(
				{ ...record, drive },
				list?.enabled ? ONLY_WATCHES : PAUSED,
				new Date().toISOString()
			)
		);
		return null;
	}
	// Not taken because the person took over is no news. Anything else is theirs to see.
	const snapshot = pianolaScopeSnapshotFromDesktop({
		success: true,
		...callbacks.listDesktopSessions?.(),
	});
	const chat = snapshot.tabs.find(
		({ agentId, tabId }) => agentId === record?.agentId && tabId === record.tabId
	);
	const tookOver = !!chat?.busy || /person is writing|moved on|changed|busy/i.test(outcome.error);
	if (!record?.lifecycle || !tookOver) return outcome.error;
	await store.appendDecisionAsync(
		updatePianolaDecision(
			{
				...record,
				decision: { action: 'ignore', matchedRuleId: null, reason: 'You took over.' },
				drive: { ...drive, outcome: 'done', reason: 'You took over.' },
			},
			{ status: 'done', nextActor: 'none', nextAction: 'The person took over' },
			new Date().toISOString()
		)
	);
	return null;
}

/** Said once, however many turns wait. */
async function readerDown(reason: string): Promise<void> {
	const { name, problem } = readerState(readerDeps?.choice() ?? null, { mode: 'strong' });
	await callbacks.notifyToast?.({
		title: 'Pianola cannot read turns right now',
		message: `${name ?? 'No model'}: ${(problem ?? reason).replace(/\.$/, '')}. Finished turns wait, nothing is sent and nothing is closed. Pianola tries again by itself.`,
		color: 'orange',
		dismissible: true,
	});
}

/** A driven turn was stopped while it ran. It cannot wait until the turn is read. */
export function tellStoppedTurn(processId: string, command: string, decisionId: string): void {
	const [agentId, tabId] = processId.split('-ai-');
	const record = store.readDecisions().find((entry) => entry.id === decisionId);
	if (record?.drive)
		void store
			.appendDecisionAsync({ ...record, drive: { ...record.drive, stopped: command } })
			.catch((error: unknown) =>
				logger.warn('Stop not recorded', '[PianolaDrivenTurn]', { reason: String(error) })
			);
	void callbacks.notifyToast?.({
		title: 'Pianola stopped an agent',
		message: `It started "${command.slice(0, 160)}". Look whether something already happened.`,
		color: 'red',
		dismissible: true,
		sessionId: agentId,
		tabId,
		clickAction: { kind: 'jump-session', sessionId: agentId, tabId },
	});
}

const storedAgents = () => getSessionsStore().get('sessions', []);

/** One piece opens its chat. Several open Pianola, where all of them are listed. */
const finished = new FinishedNotices((work) => {
	const [{ agentId, tabId }] = work;
	const one = work.length === 1;
	const sessionId = one ? agentId : storedAgents().find((agent) => agent.isPianola)?.id;
	void Promise.resolve(
		callbacks.notifyToast?.({
			...describeFinished(work),
			color: 'green',
			...(sessionId && {
				sessionId,
				...(one && { tabId }),
				clickAction: { kind: 'jump-session', sessionId, ...(one && { tabId }) },
			}),
		})
	).catch((error: unknown) =>
		logger.warn('Notice not shown', '[PianolaDriver]', { reason: String(error) })
	);
});

async function notify(record: PianolaDecisionRecord, goal: string): Promise<void> {
	const { drive, classification } = record;
	const asked = stripMarkdown(goal)
		.trim()
		.split('\n')[0]
		.replace(/[.\s]+$/, '');
	const done = drive?.outcome === 'done';
	// A part of a bigger outcome is not news. Its plan reports once, when all of it is done.
	if (
		done &&
		store
			.readPlans()
			.some((plan) => !plan.programId && plan.tasks.some((task) => task.tabId === record.tabId))
	)
		return;
	if (done) {
		const agent = storedAgents().find(({ id }) => id === record.agentId);
		finished.add({
			agentId: record.agentId,
			tabId: record.tabId,
			agentName: agent?.name ?? 'An agent',
			message: [asked, drive.proof?.replace(/`/g, '')].filter(Boolean).join('. '),
		});
		return;
	}
	await callbacks.notifyToast?.({
		title: drive?.stuck ? 'It got stuck' : 'Only you can decide this',
		message: drive?.stuck ? drive.reason : stripMarkdown(classification.topic),
		color: drive?.stop ? 'red' : 'orange',
		dismissible: !!drive?.stop,
		sessionId: record.agentId,
		tabId: record.tabId,
		clickAction: { kind: 'jump-session', sessionId: record.agentId, tabId: record.tabId },
	});
}

function theDriver(native: Callbacks): PianolaDriver {
	callbacks = native;
	driver ??= new PianolaDriver({
		context,
		decisions: store.readDecisions,
		send,
		settle: (record) => store.appendDecisionAsync(record),
		notify,
		readerDown,
		read: readerDeps ? createTurnReader(readerDeps) : async () => null,
	});
	return driver;
}

/** Read and settle one finished turn that was just handed over. */
export function driveHandedTurn(native: Callbacks, decisionId: string): void {
	theDriver(native).take(decisionId);
}

const RESUME_EVERY_MS = 30_000;
let resumedAt = 0;

/**
 * Take up handed-over turns that nobody holds, after a restart or a pause. Called with
 * every census of a worker, and looks at most twice a minute.
 */
export function resumeHandedTurns(native: Callbacks): void {
	const now = Date.now();
	if (!readerDeps || now - resumedAt < RESUME_EVERY_MS) return;
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) return;
	if (!store.readSupervisorTargets().some((target) => target.enabled && target.drive)) return;
	resumedAt = now;
	void theDriver(native)
		.resume()
		.catch((error: unknown) =>
			logger.warn('Handed turns not taken up', '[PianolaDriver]', { reason: String(error) })
		);
}
