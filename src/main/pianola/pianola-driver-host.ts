/** The driver wired to this desktop: its stores, its model and its way to send. */

import { BrowserWindow } from 'electron';
import { isEncoreFeatureEnabled } from '../../shared/encoreFeatureDefaults';
import { stripMarkdown } from '../../shared/markdown';
import {
	releaseHandedTurn,
	updatePianolaDecision,
} from '../../shared/pianola/pianola-decision-lifecycle';
import { ONLY_WATCHES } from '../../shared/pianola/pianola-standing';
import type { PianolaDecisionRecord } from '../../shared/pianola/storage';
import {
	instructionsFor,
	parseTextReading,
	TEXT_READING_SCHEMA,
	unreadTexts,
	type PianolaInstructions,
} from '../../shared/pianola/turn/instructions';
import {
	pianolaScopeBindingFingerprint,
	pianolaScopeConfigurationFingerprint,
	pianolaScopeSnapshotFromDesktop,
} from '../../shared/pianola/pianola-scope-cycle';
import {
	isPianolaWatchSelection,
	resolvePianolaScopeOwnership,
} from '../../shared/pianola/pianola-scope';
import { classifyTurnEnd } from '../../shared/pianola/pianola-classifier';
import { PIANOLA_DRIVE_REASON } from '../../shared/pianola/pianola-watcher';
import { generateUUID } from '../../shared/uuid';
import type { PianolaMessage } from '../../shared/pianola/types';
import { withStoredTranscriptSync } from '../storage/parked-transcript-store';
import { getStatsDB } from '../stats';
import { isStatsCollectionEnabled } from '../stats/utils';
import type { PianolaOutcome } from '../../shared/stats-types';
import { getSessionsStore, getSettingsStore } from '../stores';
import { logger } from '../utils/logger';
import { createSafeSend } from '../utils/safe-send';
import type { MessageHandlerCallbacks } from '../web-server/handlers/messageHandlers/types';
import { awaitsDriver, PianolaDriver, type ChatRow, type DriverContext } from './pianola-driver';
import { stoppedCommand } from './pianola-driven-turn';
import {
	answerStoredTurn,
	readDrivenTurn,
	readStoredTurn,
	resolvePianolaDecision,
} from './pianola-decisions';
import { outcomeFor, type OutcomeRow } from './pianola-outcomes';
import { getPrompt } from '../prompt-manager';
import { readInstructions, writeReading } from './pianola-instructions-store';
import { getPianolaMemory } from './memory-host';
import type { MemoryPacket } from '../../shared/pianola/memory';
import { describeFinished, FinishedNotices } from './pianola-notices';
import { maybePollDrivenPullRequests } from './pianola-pr-watch';
import * as store from './pianola-store-main';
import {
	askReader,
	clearReaderProblem,
	createTurnReader,
	PIANOLA_READER_SETTING,
	readerState,
	readReaderSetting,
	testTurnReader,
	type PianolaReaderState,
	type PianolaReaderTestResult,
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

/** Clear any cached reader error after the owner switches models. */
export function clearDriverReaderProblem(): void {
	clearReaderProblem();
}

/** Verify the configured turn reader responds with valid JSON without affecting any agent. */
export async function testDriverReader(): Promise<PianolaReaderTestResult> {
	if (!readerDeps) {
		return {
			ok: false,
			readerName: null,
			latencyMs: 0,
			error: 'Turn reader is not configured yet.',
		};
	}
	return testTurnReader(readerDeps);
}

let checking: Promise<PianolaInstructions> | null = null;

/**
 * Read what the saved texts allow, each of them once, so that the person sees it beside
 * them. No turn waits for this: every one is decided by the words themselves.
 */
export function readInstructionTexts(): Promise<PianolaInstructions> {
	const dir = store.pianolaDir();
	const deps = readerDeps;
	if (checking) return checking.then(readInstructionTexts);
	const texts = unreadTexts(readInstructions(dir));
	if (!deps || texts.length === 0) return Promise.resolve(readInstructions(dir));
	checking = (async () => {
		for (const text of texts) {
			const answer = await askReader(
				deps,
				getPrompt('pianola-allowed'),
				JSON.stringify({ text }),
				TEXT_READING_SCHEMA
			);
			const reading = answer && parseTextReading(answer.content, text);
			// The person may have saved something else meanwhile. Then nobody needs this one.
			if (reading && unreadTexts(readInstructions(dir)).includes(text))
				writeReading(dir, text, reading);
		}
		return readInstructions(dir);
	})().finally(() => (checking = null));
	return checking;
}

/** The person's words for one agent, and the decision profile they approved before. */
function wordsFor(
	record: PianolaDecisionRecord,
	owners: Parameters<typeof instructionsFor>[2]
): Pick<DriverContext, 'instructions' | 'profile'> {
	const profile = store.getProfile(record.projectPath).entry?.profile.trim();
	return {
		instructions: instructionsFor(readInstructions(store.pianolaDir()), record.agentId, owners),
		...(profile ? { profile } : {}),
	};
}

/**
 * What Pianola's own chats hold, with their tool calls. The turn in memory comes on top,
 * because saving a chat trails what was said there by seconds.
 */
const chatsOfPianola = (): OutcomeRow[][] =>
	getSessionsStore()
		.get('sessions', [])
		.filter((agent) => agent.isPianola)
		.flatMap((agent) =>
			((agent.aiTabs ?? []) as { id: string; logs?: OutcomeRow[] }[]).map((tab) => {
				const stored = withStoredTranscriptSync(tab).logs ?? [];
				const live: OutcomeRow[] =
					callbacks.getStoredSessionHistory?.(tab.id, {
						currentTurn: true,
						currentTurnInterest: 'pianola',
					})?.currentTurn?.messages ?? [];
				const at = stored.findIndex(({ id }) => id === live[0]?.id);
				return live.length > 0 ? [...stored.slice(0, at < 0 ? undefined : at), ...live] : stored;
			})
		);

function context(decisionId: string, orphan = false): DriverContext | null {
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) return null;
	const record = store.readDecisions().find((entry) => entry.id === decisionId);
	if (!record || !awaitsDriver(record)) return null;
	try {
		const { messages, observedHigh, owners } = orphan
			? readStoredTurn(callbacks, record)
			: readDrivenTurn(callbacks, record);
		const stopped = stoppedCommand(record.agentId, record.tabId);
		const history = callbacks.getStoredSessionHistory?.(record.tabId)?.messages ?? [];
		return {
			record,
			messages,
			history: history as readonly ChatRow[],
			observedHigh,
			...wordsFor(record, owners),
			outcome: outcomeFor(
				store.pianolaDir(),
				store.readPlans(),
				record,
				history.find(({ role }) => role === 'user')?.content ?? '',
				chatsOfPianola
			),
			...(stopped ? { stopped } : {}),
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

/** Record one settled driven turn in SQLite usage stats and notify open dashboards. */
function recordPianolaStat(record: PianolaDecisionRecord, outcome: PianolaOutcome): void {
	try {
		if (!isStatsCollectionEnabled(getSettingsStore())) return;
		const db = getStatsDB();
		if (!db.isReady()) return;
		const agent = storedAgents().find((session) => session.id === record.agentId);
		db.recordPianolaEvent({
			id: record.id,
			sessionId: record.agentId,
			agentType: agent?.toolType ?? 'unknown',
			outcome,
			decidedAt: Date.now(),
		});
		if (typeof BrowserWindow?.getAllWindows === 'function') {
			createSafeSend(() => BrowserWindow.getAllWindows())('stats:updated', 'pianola');
		}
	} catch (error) {
		logger.debug('Pianola stat not recorded', '[PianolaDriver]', {
			reason: error instanceof Error ? error.message : String(error),
		});
	}
}

async function send(
	decisionId: string,
	message: string,
	drive: NonNullable<PianolaDecisionRecord['drive']>,
	orphan: boolean
): Promise<string | null> {
	const outcome = orphan
		? await answerStoredTurn(callbacks, decisionId, message, drive)
		: await resolvePianolaDecision(
				callbacks,
				{ decisionId, answer: message },
				{ kind: 'driver', drive }
			);
	if (outcome.status !== 'rejected') {
		if (outcome.status === 'accepted') {
			const sentRecord = store.readDecisions().find((entry) => entry.id === decisionId);
			if (sentRecord) recordPianolaStat(sentRecord, 'sent');
		}
		return null;
	}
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
	recordPianolaStat(record, 'superseded');
	return null;
}

/** Said once, however many turns wait. */
async function readerDown(reason: string): Promise<void> {
	const setting = readReaderSetting(getSettingsStore().get(PIANOLA_READER_SETTING));
	const { name, problem } = readerState(readerDeps?.choice() ?? null, setting);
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
			message: [
				asked,
				drive.proof?.replace(/`/g, ''),
				drive.harm && `Repaired on the way: ${drive.harm}`,
			]
				.filter(Boolean)
				.join('. '),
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

const MEMORY_RECALL_TIMEOUT_MS = 2_000;

async function recallDriverMemory(query: string, projectPath: string): Promise<string | undefined> {
	try {
		const host = getPianolaMemory();
		const packet = await Promise.race([
			host.request({
				action: 'recall',
				query: { query: query.slice(0, 1200), projectPath, limit: 5 },
			}) as Promise<MemoryPacket | undefined>,
			new Promise<undefined>((resolve) =>
				setTimeout(() => resolve(undefined), MEMORY_RECALL_TIMEOUT_MS).unref?.()
			),
		]);
		const context = packet?.context?.trim();
		return context || undefined;
	} catch {
		return undefined;
	}
}

function theDriver(native: Callbacks): PianolaDriver {
	callbacks = native;
	driver ??= new PianolaDriver({
		context,
		decisions: store.readDecisions,
		send,
		settle: async (record) => {
			await store.appendDecisionAsync(record);
			if (record.drive?.outcome === 'done') recordPianolaStat(record, 'done');
			else if (record.drive?.outcome === 'person')
				recordPianolaStat(record, record.drive.stop ? 'held' : 'person');
		},
		notify,
		readerDown,
		onUnread: (record) => recordPianolaStat(record, 'unavailable'),
		recall: recallDriverMemory,
		read: readerDeps ? createTurnReader(readerDeps) : async () => null,
	});
	return driver;
}

/** Result of an explicit owner-triggered sweep of pre-existing idle waiting chats. */
export interface PianolaSweepResult {
	queued: number;
	skipped: number;
	tabs: Array<{ agentId: string; tabId: string; decisionId: string }>;
	errors?: Array<{ agentId: string; tabId: string; error: string }>;
	reason?: string;
}

let sweepQueue: Promise<unknown> = Promise.resolve();

/**
 * Scan all idle covered tabs in active driving scopes whose latest message is an
 * unanswered assistant turn, create durable `reading` records, and queue them into
 * the Pianola driver immediately through the stored-turn safety path.
 *
 * Calls are serialized so concurrent sweeps cannot queue duplicate reads for the
 * same waiting turn before the first sweep persists its `reading` records.
 */
export function sweepWaitingChats(native: Callbacks): Promise<PianolaSweepResult> {
	const run = sweepQueue.then(
		() => sweepWaitingChatsLocked(native),
		() => sweepWaitingChatsLocked(native)
	);
	sweepQueue = run.catch(() => undefined);
	return run;
}

async function sweepWaitingChatsLocked(native: Callbacks): Promise<PianolaSweepResult> {
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) {
		return { queued: 0, skipped: 0, tabs: [], reason: 'Pianola is turned off.' };
	}
	if (!readerDeps) {
		return { queued: 0, skipped: 0, tabs: [], reason: 'Turn reader is not configured yet.' };
	}
	const targets = store.readSupervisorTargets();
	const scopeTargets = targets.flatMap((target) =>
		isPianolaWatchSelection(target.selection) && target.managerAgentId
			? [{ ...target, selection: target.selection, managerAgentId: target.managerAgentId }]
			: []
	);
	const drivingScopes = new Map(
		scopeTargets
			.filter((target) => target.enabled && target.drive === true)
			.map((target) => [target.id, target] as const)
	);
	if (drivingScopes.size === 0) {
		return {
			queued: 0,
			skipped: 0,
			tabs: [],
			reason: 'Pianola is not driving any agents right now.',
		};
	}
	const watchTargets = targets.filter((target) => target.kind === 'watch');
	const snapshot = pianolaScopeSnapshotFromDesktop({
		success: true,
		...native.listDesktopSessions?.(),
	});
	const existing = store.readDecisions();
	const queuedTabs: Array<{ agentId: string; tabId: string; decisionId: string }> = [];
	const errors: Array<{ agentId: string; tabId: string; error: string }> = [];
	let skipped = 0;

	for (const tab of snapshot.tabs) {
		if (tab.busy || tab.paused || tab.consult || tab.ephemeral) continue;
		const owned = resolvePianolaScopeOwnership(tab, snapshot.owners, scopeTargets, watchTargets);
		if (owned.kind !== 'scope') continue;
		const scope = drivingScopes.get(owned.scopeId);
		if (!scope) continue;
		try {
			const history = native.getStoredSessionHistory?.(tab.tabId);
			const rows = history?.messages ?? [];
			const lastRow = rows.at(-1);
			if (!lastRow || lastRow.role !== 'assistant' || !lastRow.content.trim()) continue;
			const lastUserIdx = rows.map((row) => row.role).lastIndexOf('user');
			if (lastUserIdx < 0) continue;

			const alreadyTracked = existing.some(
				(entry) =>
					!entry.dryRun &&
					entry.agentId === tab.agentId &&
					entry.tabId === tab.tabId &&
					(entry.classification.evidence.messageId === lastRow.id ||
						entry.lifecycle?.guard.cursor.id === lastRow.id) &&
					entry.lifecycle?.delivery !== 'rejected'
			);
			if (alreadyTracked) {
				skipped += 1;
				continue;
			}

			const turnRows = rows.slice(lastUserIdx) as PianolaMessage[];
			const classification = classifyTurnEnd(turnRows);
			if (!classification) {
				skipped += 1;
				continue;
			}

			const owner = snapshot.owners.find((candidate) => candidate.id === tab.agentId);
			const nowIso = new Date().toISOString();
			const decisionId = generateUUID();
			const record: PianolaDecisionRecord = {
				id: decisionId,
				timestamp: nowIso,
				agentId: tab.agentId,
				tabId: tab.tabId,
				...(owner?.cwd ? { projectPath: owner.cwd } : {}),
				classification,
				decision: { action: 'escalate', matchedRuleId: null, reason: PIANOLA_DRIVE_REASON },
				dispatched: false,
				dryRun: false,
				drive: { version: 1, outcome: 'reading', reason: PIANOLA_DRIVE_REASON },
				lifecycle: {
					version: 1,
					guard: {
						scopeId: scope.id,
						configurationFingerprint: pianolaScopeConfigurationFingerprint(scope),
						bindingFingerprint: pianolaScopeBindingFingerprint(scope, tab.agentId, snapshot.owners),
						agentId: tab.agentId,
						tabId: tab.tabId,
						messageId: lastRow.id,
						decisionId,
						cursor: {
							id: lastRow.id,
							count: rows.length,
							textLength: lastRow.content.length,
						},
					},
					managerAgentId: scope.managerAgentId,
					groupId: owner?.groupId ?? null,
					status: 'mira_processing',
					nextActor: 'manager',
					nextAction: 'Read swept waiting turn',
					phase: 'judgment',
					delivery: 'not_sent',
					updatedAt: nowIso,
					deadlineAt: Date.now() + 10 * 60_000,
					source: { kind: 'manager', actorId: scope.managerAgentId, timestamp: nowIso },
				},
			};
			await store.appendDecisionAsync(record);
			existing.push(record);
			theDriver(native).takeOrphan(decisionId);
			queuedTabs.push({ agentId: tab.agentId, tabId: tab.tabId, decisionId });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.warn('Skipped unreadable waiting chat during sweep', '[PianolaDriver]', {
				agentId: tab.agentId,
				tabId: tab.tabId,
				reason: message,
			});
			errors.push({ agentId: tab.agentId, tabId: tab.tabId, error: message });
			skipped += 1;
		}
	}

	return {
		queued: queuedTabs.length,
		skipped,
		tabs: queuedTabs,
		...(errors.length > 0 ? { errors } : {}),
	};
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
	maybePollDrivenPullRequests(native, readerDeps);
}
