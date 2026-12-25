/** The driver wired to this desktop: its stores, its model and its way to send. */

import { isEncoreFeatureEnabled } from '../../shared/encoreFeatureDefaults';
import { stripMarkdown } from '../../shared/markdown';
import { updatePianolaDecision } from '../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord } from '../../shared/pianola/storage';
import { instructionsFor } from '../../shared/pianola/turn/instructions';
import { getSettingsStore } from '../stores';
import { logger } from '../utils/logger';
import type { MessageHandlerCallbacks } from '../web-server/handlers/messageHandlers/types';
import { awaitsDriver, PianolaDriver, type ChatRow, type DriverContext } from './pianola-driver';
import { readDrivenTurn, resolvePianolaDecision } from './pianola-decisions';
import { readInstructions } from './pianola-instructions-store';
import * as store from './pianola-store-main';
import {
	createTurnReader,
	PIANOLA_READER_SETTING,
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
export const driverReaderState = (): PianolaReaderState =>
	readerState(
		readerDeps?.choice() ?? null,
		readReaderSetting(getSettingsStore().get(PIANOLA_READER_SETTING))
	);

/** The person's words for one agent, and the decision profile they approved before. */
function wordsFor(
	record: PianolaDecisionRecord,
	owners: Parameters<typeof instructionsFor>[2]
): Pick<DriverContext, 'instructions' | 'sharing'> {
	const saved = readInstructions(store.pianolaDir());
	const own = instructionsFor(saved, record.agentId, owners);
	const profile = store.getProfile(record.projectPath).entry?.profile.trim();
	return {
		instructions: profile ? `${own}\n\nHow the person tends to decide:\n${profile}` : own,
		// Sharing work takes words the person saved: not the starter text they may never
		// have seen, and not a profile that an agent wrote about them.
		sharing: instructionsFor(
			{ ...saved, everywhere: saved.everywhere ?? '' },
			record.agentId,
			owners
		),
	};
}

function context(decisionId: string): DriverContext | null {
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) return null;
	const record = store.readDecisions().find((entry) => entry.id === decisionId);
	if (!record || !awaitsDriver(record)) return null;
	try {
		const { messages, observedHigh, owners } = readDrivenTurn(callbacks, record);
		const history = callbacks.getStoredSessionHistory?.(record.tabId)?.messages ?? [];
		return {
			record,
			messages,
			history: history as readonly ChatRow[],
			observedHigh,
			...wordsFor(record, owners),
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
	// Not taken because the person took over is no news. Anything else is theirs to see.
	const record = store.readDecisions().find((entry) => entry.id === decisionId);
	if (record?.lifecycle && /person is writing|moved on|changed|busy/i.test(outcome.error))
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
	return outcome.error;
}

async function notify(record: PianolaDecisionRecord, goal: string): Promise<void> {
	const { drive, classification } = record;
	const [asked] = stripMarkdown(goal).trim().split('\n');
	const done = drive?.outcome === 'done';
	// A part of a bigger outcome is not news. Its plan reports once, when all of it is done.
	if (
		done &&
		store
			.readPlans()
			.some((plan) => !plan.programId && plan.tasks.some((task) => task.tabId === record.tabId))
	)
		return;
	await callbacks.notifyToast?.({
		title: done ? 'Finished' : drive?.stuck ? 'It got stuck' : 'Only you can decide this',
		message: done
			? [asked, drive.proof?.replace(/`/g, '')].filter(Boolean).join('. ')
			: drive?.stuck
				? drive.reason
				: stripMarkdown(classification.topic),
		color: done ? 'green' : drive?.stop ? 'red' : 'orange',
		dismissible: !!drive?.stop,
		sessionId: record.agentId,
		tabId: record.tabId,
		clickAction: { kind: 'jump-session', sessionId: record.agentId, tabId: record.tabId },
	});
}

/** Read and settle one finished turn that was just handed over. */
export function driveHandedTurn(native: Callbacks, decisionId: string): void {
	callbacks = native;
	driver ??= new PianolaDriver({
		context,
		decisions: store.readDecisions,
		send,
		settle: (record) => store.appendDecisionAsync(record),
		notify,
		read: readerDeps ? createTurnReader(readerDeps) : async () => null,
	});
	driver.take(decisionId);
}
