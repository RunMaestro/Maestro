/**
 * Automatic refusal side-stepping - the full recovery, against the real stores.
 *
 * The claim under test is the one a user cares about: a message the model refused
 * leaves the conversation with its refusal, is asked again on the Refusal model,
 * and a Claude Code tab stays on that model. When it cannot land, the refusal and
 * the error that came with it stand as they would have.
 *
 * It drives the same call order the app does: the refusal listener schedules, the
 * exit listener starts the work (`noteFailedTurnExited`), and the resend's own
 * exit settles it (`clearRetryIfSettled`). Only the provider transcript edit is
 * faked, at the IPC seam.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	cancelTurnRepair,
	clearRetryIfSettled,
	failInFlightRetry,
	getRetryEntry,
	hasPendingRetry,
	noteDispatch,
	noteFailedTurnExited,
	noteRefusedTurnError,
	noteRetryProgress,
	registerAgentErrorSurfacer,
	resetDispatchSnapshotsForTests,
	scheduleRefusalSideStep,
	stopRetriesForAgent,
	useRetryStore,
} from '../../../renderer/stores/retryStore';
import { useAgentStore, type ProcessQueuedItemDeps } from '../../../renderer/stores/agentStore';
import {
	__resetRefusalModelChecks,
	decideRefusalSideStep,
} from '../../../renderer/services/refusalSideStep';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { AUTO_MODEL } from '../../../shared/autoModel';
import { DEFAULT_MODEL_MAP, type ModelMapSlot } from '../../../shared/local-models/model-map';
import type { ModelRefusal } from '../../../shared/modelRefusal';
import type { DeleteMessagePairResult } from '../../../main/agents/session-storage';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { logger } from '../../../renderer/utils/logger';
import { REFUSAL_LOG_CONTEXT } from '../../../shared/modelRefusal';
import { __resetRefusalModelWindows } from '../../../renderer/services/refusalModelWindow';
import { codifyTurnSettings } from '../../../renderer/utils/providerTabSessions';
import type { AgentError, AITab, LogEntry, QueuedItem, Session } from '../../../renderer/types';

const SONNET = { type: 'provider', agentId: 'claude-code', modelId: 'sonnet' } as const;
const CODEX = { type: 'provider', agentId: 'codex' } as const;
const NOW = 1_700_000_000_000;
const SESSION = 's-refusal';
const TAB = 'tab-1';
const PROVIDER_SESSION = 'claude-session-1';
const REFUSAL: ModelRefusal = {
	eventId: 'refusal-1',
	model: 'claude-opus-5-5',
	category: 'cyber',
	explanation: 'Flagged.',
	userMessageId: 'provider-uuid',
};
const REFUSAL_ERROR = {
	type: 'agent_crashed',
	message: 'API Error: refused',
	recoverable: true,
	timestamp: NOW,
	agentId: 'claude-code',
} as AgentError;

const deps = {} as unknown as ProcessQueuedItemDeps;

const log = (id: string, source: LogEntry['source'], text: string, extra = {}): LogEntry => ({
	id,
	source,
	text,
	timestamp: NOW,
	...extra,
});

function queuedItem(overrides: Partial<QueuedItem> = {}): QueuedItem {
	return {
		id: 'turn-1',
		timestamp: NOW,
		tabId: TAB,
		type: 'message',
		text: 'explain',
		...overrides,
	};
}

function session(): Session {
	return useSessionStore.getState().sessions.find((s) => s.id === SESSION)!;
}

function tab() {
	return session().aiTabs.find((t) => t.id === TAB)!;
}

function toasts() {
	return useNotificationStore.getState().toasts.map((toast) => toast.message);
}

/** One short turn on the Refusal model: a provider's own, and one on a model source. */
const askProvider = vi.fn<typeof window.maestro.context.groomContext>();
const askSource = () => vi.mocked(window.maestro.localModels.runOn.test);

const deleteMessagePair = () => vi.mocked(window.maestro.agentSessions.deleteMessagePair);

/** Lets the caller decide when the provider transcript edit answers. */
function deferredDelete() {
	let finish!: (result: DeleteMessagePairResult) => void;
	deleteMessagePair().mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			})
	);
	return (result: DeleteMessagePairResult) => finish(result);
}

let dispatched: QueuedItem[];
let info: ReturnType<typeof vi.spyOn<typeof logger, 'info'>>;
let warn: ReturnType<typeof vi.spyOn<typeof logger, 'warn'>>;

/** The reason the System Log gives for leaving a refusal as written. */
function leftStandingReasons(): unknown[] {
	return info.mock.calls
		.filter(
			([message, context]) =>
				message === 'Refusal left as written' && context === REFUSAL_LOG_CONTEXT
		)
		.map(([, , data]) => (data as { reason: string }).reason);
}
let surfaced: ReturnType<typeof vi.fn<(processSessionId: string, error: AgentError) => void>>;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	useRetryStore.setState({ retries: {}, outages: {} });
	resetDispatchSnapshotsForTests();
	__resetRefusalModelChecks();
	useNotificationStore.setState({ toasts: [] });
	useSettingsStore.setState({
		refusalSideStepEnabled: true,
		modelMap: {
			...DEFAULT_MODEL_MAP,
			refusal: [SONNET],
		},
	});
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: SESSION,
				toolType: 'claude-code',
				aiTabs: [
					createMockAITab({
						id: TAB,
						agentSessionId: PROVIDER_SESSION,
						turnModel: 'opus',
						logs: [
							log('m0', 'user', 'hello'),
							log('r0', 'ai', 'hi', { turnEnded: true }),
							log('m1', 'user', 'explain', { queuedItemId: 'turn-1' }),
							log('r1', 'stderr', 'Refused.'),
						],
					}),
				],
				activeTabId: TAB,
				aiCommandHistory: ['hello', 'explain'],
			}),
		],
	} as never);
	askProvider.mockReset().mockResolvedValue('ready');
	window.maestro.context = { ...window.maestro.context, groomContext: askProvider };
	askSource()
		.mockReset()
		.mockResolvedValue({ ok: true, model: '', label: '', reply: 'ready' } as never);
	deleteMessagePair().mockReset();
	deleteMessagePair().mockResolvedValue({ success: true, linesRemoved: 2 });
	dispatched = [];
	useAgentStore.setState({
		processQueuedItem: vi.fn(async (sessionId: string, item: QueuedItem) => {
			dispatched.push(item);
			noteDispatch(sessionId, item, deps);
			return true;
		}),
	} as never);
	surfaced = vi.fn<(processSessionId: string, error: AgentError) => void>();
	registerAgentErrorSurfacer(surfaced);
	info = vi.spyOn(logger, 'info');
	warn = vi.spyOn(logger, 'warn');
});

afterEach(() => {
	registerAgentErrorSurfacer(null);
	info.mockRestore();
	warn.mockRestore();
	vi.clearAllTimers();
	vi.useRealTimers();
});

/** The tab's transcript, as another window's send or an earlier turn left it. */
function setLogs(logs: LogEntry[]) {
	useSessionStore.setState({
		sessions: [{ ...session(), aiTabs: [{ ...tab(), logs }] }],
	} as never);
}

/** The user's turn goes out and ends refused. */
function refuse(item = queuedItem(), refusal = REFUSAL): boolean {
	noteDispatch(SESSION, item, deps);
	return scheduleRefusalSideStep(SESSION, TAB, refusal);
}

/** What was put on record about refusals, in order. */
const outcomes = () => vi.mocked(window.maestro.stats.setRefusalOutcome).mock.calls;

describe('automatic refusal side-stepping', () => {
	beforeEach(() => vi.mocked(window.maestro.stats.setRefusalOutcome).mockClear());

	it('deletes the exchange, asks the Refusal model, and keeps the tab on it', async () => {
		expect(refuse()).toBe(true);
		// The refused process still holds the provider session, so nothing moves yet.
		expect(deleteMessagePair()).not.toHaveBeenCalled();
		expect(session().executionQueue.map((item) => item.id)).toEqual(['turn-1']);

		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expect(deleteMessagePair()).toHaveBeenCalledTimes(1);
		const [provider, , providerSession, messageId, text, , owner, options] =
			deleteMessagePair().mock.calls[0];
		expect([provider, providerSession, messageId, text, owner]).toEqual([
			'claude-code',
			PROVIDER_SESSION,
			'provider-uuid',
			'explain',
			SESSION,
		]);
		expect(options).toEqual({ newest: true });

		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]).toMatchObject({
			id: 'turn-1',
			text: 'explain',
			refusalReask: true,
			turnSettings: { provider: 'claude-code', model: 'sonnet' },
		});
		expect(session().executionQueue).toEqual([]);

		// The refusal is gone; the message is back once, with the marker under it.
		const logs = tab().logs;
		expect(logs.map((entry) => entry.source)).toEqual(['user', 'ai', 'user', 'system']);
		expect(logs[2]).toMatchObject({ text: 'explain', queuedItemId: 'turn-1' });
		expect(logs[2].id).not.toBe('m1');
		expect(logs[3].refusalSideStep).toMatchObject({ category: 'cyber', explanation: 'Flagged.' });
		expect(tab().deletedEntryIds).toEqual(['m1', 'r1']);
		// The message is on its way again, so up-arrow still recalls it.
		expect(session().aiCommandHistory).toEqual(['hello', 'explain']);

		// Claude would refuse the rest of this conversation too, so the tab does not go back.
		expect(tab().agentSessionId).toBe(PROVIDER_SESSION);
		expect(tab()).toMatchObject({ customModel: 'sonnet', runOn: { type: 'provider' } });
		expect(logs[3].refusalSideStep).toMatchObject({ tabStays: true });
		expect(codifyTurnSettings(tab(), session()).turnModel).toBe('sonnet');
		expect(useRetryStore.getState().outages).toEqual({});

		clearRetryIfSettled(SESSION, TAB);
		expect(hasPendingRetry(SESSION, TAB)).toBe(false);
		expect(surfaced).not.toHaveBeenCalled();
		expect(outcomes()).toEqual([['refusal-1', 'side-stepped']]);

		// Every step is in the System Logs under one context.
		const steps = info.mock.calls
			.filter(([, context]) => context === REFUSAL_LOG_CONTEXT)
			.map(([message]) => message);
		expect(steps).toEqual([
			'Asking with the whole conversation',
			'Side-stepping a refusal once the turn ends',
			'The Refusal model answers; removing the refused exchange',
			'Refused exchange removed; asking the Refusal model',
		]);
	});

	it('starts a fresh provider session when the refused message was the only one', async () => {
		deleteMessagePair().mockResolvedValue({ success: true, linesRemoved: 2, emptied: true });
		refuse();
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expect(tab().agentSessionId).toBeNull();
		expect(dispatched).toHaveLength(1);
	});

	it('passes over another provider that cannot hold a read-only turn to that', async () => {
		const refusal = [{ type: 'provider', agentId: 'hermes' } as const, SONNET];
		useSettingsStore.setState({ modelMap: { ...DEFAULT_MODEL_MAP, refusal } });
		refuse(queuedItem({ readOnlyMode: true }));
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);
		expect(dispatched[0]).toMatchObject({
			readOnlyMode: true,
			turnSettings: { provider: 'claude-code', model: 'sonnet' },
		});
	});

	it('asks once with one model: a second refusal is left standing', () => {
		expect(refuse(queuedItem({ refusalReask: true }))).toBe(false);
		expect(hasPendingRetry(SESSION, TAB)).toBe(false);
		expect(toasts()).toEqual([]);
		expect(leftStandingReasons()).toEqual(['The Refusal model refused the message too']);
	});

	it('puts the first refusal down as failed when the Refusal model refuses too', async () => {
		refuse();
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);
		scheduleRefusalSideStep(SESSION, TAB, { ...REFUSAL, eventId: 'refusal-2' });
		clearRetryIfSettled(SESSION, TAB);

		// The second keeps the "left standing" it was recorded with.
		expect(outcomes()).toEqual([['refusal-1', 'side-step-failed']]);
	});

	it.each([
		['finishes', () => clearRetryIfSettled(SESSION, TAB), [['refusal-1', 'side-stepped']]],
		[
			'fails',
			() => {
				failInFlightRetry(SESSION, TAB, 'Crashed.');
				clearRetryIfSettled(SESSION, TAB);
			},
			[['refusal-1', 'side-step-failed']],
		],
		[
			'is stopped',
			() => {
				stopRetriesForAgent(SESSION, TAB);
				clearRetryIfSettled(SESSION, TAB);
			},
			[],
		],
	])('waits past the first output, until the re-ask %s', async (_how, end, expected) => {
		refuse();
		// The refused turn's own exit settles nothing.
		clearRetryIfSettled(SESSION, TAB);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);
		noteRetryProgress(SESSION, TAB);
		expect(outcomes()).toEqual([]);
		end();
		expect(outcomes()).toEqual(expected);
	});

	it('does nothing while the switch is off', () => {
		useSettingsStore.setState({ refusalSideStepEnabled: false });
		expect(refuse()).toBe(false);
		expect(tab().logs).toHaveLength(4);
		expect(toasts()).toEqual([]);
		// Silent in the tab, but the System Logs say why.
		expect(leftStandingReasons()).toEqual(['Side-step refusals is off']);
		expect(outcomes()).toEqual([]);
	});

	it('leaves the refusal, and says why, when no Refusal model is set', () => {
		useSettingsStore.setState({ modelMap: DEFAULT_MODEL_MAP });
		expect(refuse()).toBe(false);
		expect(toasts()).toEqual([expect.stringMatching(/No Refusal model is set/)]);
		expect(outcomes()).toEqual([['refusal-1', 'side-step-failed']]);
		// Also in the chat, with the provider's explanation, for a user who runs with toasts off.
		expect(tab().logs).toHaveLength(5);
		expect(tab().logs[4]).toMatchObject({
			source: 'system',
			text: expect.stringMatching(
				/^Refusal not side-stepped: No Refusal model is set[\s\S]*Flagged\.$/
			),
		});
		expect(warn).toHaveBeenCalledWith(
			'Refusal could not be side-stepped',
			REFUSAL_LOG_CONTEXT,
			expect.objectContaining({ reason: expect.stringMatching(/No Refusal model is set/) })
		);
	});

	it('leaves the refusal when the Refusal model is the default that refused', () => {
		useSettingsStore.setState({
			modelMap: {
				...DEFAULT_MODEL_MAP,
				refusal: [{ ...SONNET, modelId: 'opus' }],
			},
		});
		const only = session();
		useSessionStore.setState({
			sessions: [{ ...only, aiTabs: [{ ...tab(), turnModel: undefined }] }],
		});
		noteDispatch(SESSION, queuedItem(), deps);

		expect(scheduleRefusalSideStep(SESSION, TAB, REFUSAL)).toBe(false);
		expect(toasts()).toEqual([expect.stringMatching(/is the model that refused/)]);
		expect(deleteMessagePair()).not.toHaveBeenCalled();
	});

	const steer = (steerState: LogEntry['steerState']) =>
		log('s1', 'user', 'cover the weekend', { steered: true, steerState, queuedItemId: 'steer-1' });

	it('asks again with what was steered into the refused turn, as one message', async () => {
		setLogs([...tab().logs, steer('absorbed'), log('r2', 'ai', 'Noted.')]);
		expect(refuse()).toBe(true);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		// The provider's session is searched for the message as it was sent.
		expect(deleteMessagePair().mock.calls[0][4]).toBe('explain');
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]).toMatchObject({
			id: 'turn-1',
			text: 'explain\n\ncover the weekend',
			refusalReask: true,
		});
		const logs = tab().logs;
		expect(logs.slice(0, 2).map((entry) => entry.id)).toEqual(['m0', 'r0']);
		expect(logs.slice(2).map((entry) => entry.source)).toEqual(['user', 'system']);
		expect(logs[2]).toMatchObject({
			text: 'explain\n\ncover the weekend',
			queuedItemId: 'turn-1',
		});
		expect(toasts()).toEqual([]);
	});

	it('deletes nothing when a steer turns out to run as a turn of its own', async () => {
		setLogs([...tab().logs, steer('pending')]);
		expect(refuse()).toBe(true);
		setLogs(
			tab().logs.map((entry) => (entry.id === 's1' ? { ...entry, steerState: 'queued' } : entry))
		);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expect(deleteMessagePair()).not.toHaveBeenCalled();
		expect(dispatched).toEqual([]);
		expect(toasts()).toEqual([expect.stringMatching(/Other messages arrived during the turn/)]);
	});

	it("never deletes a consulted agent's reply along with the refusal", () => {
		useSessionStore.setState({
			sessions: [
				{
					...session(),
					aiTabs: [
						{
							...tab(),
							logs: [
								...tab().logs,
								log('consult', 'ai', 'From the peer', { metadata: { crossAgent: {} } }),
							],
						},
					],
				},
			],
		} as never);
		expect(refuse()).toBe(false);
		expect(deleteMessagePair()).not.toHaveBeenCalled();
		expect(toasts()).toEqual([expect.stringMatching(/Other messages arrived during the turn/)]);
	});

	it('masks the error of the refused turn, and hands it back when the delete fails', async () => {
		deleteMessagePair().mockResolvedValue({ success: false, error: 'disk full' });
		refuse();
		expect(noteRefusedTurnError(SESSION, TAB, REFUSAL_ERROR)).toBe(true);
		expect(surfaced).not.toHaveBeenCalled();
		// The hand-back must not be masked a second time, or the error would vanish.
		surfaced.mockImplementation(() => {
			expect(noteRefusedTurnError(SESSION, TAB, REFUSAL_ERROR)).toBe(false);
		});

		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expect(surfaced).toHaveBeenCalledTimes(1);
		expect(surfaced.mock.calls[0].slice(0, 2)).toEqual([`${SESSION}-ai-${TAB}`, REFUSAL_ERROR]);
		expect(dispatched).toEqual([]);
		expect(
			tab()
				.logs.slice(0, 4)
				.map((entry) => entry.id)
		).toEqual(['m0', 'r0', 'm1', 'r1']);
		expect(tab().state).toBe('idle');
		expect(session().executionQueue).toEqual([]);
		expect(hasPendingRetry(SESSION, TAB)).toBe(false);
		expect(toasts()).toEqual([expect.stringMatching(/disk full/)]);
		expect(outcomes()).toEqual([['refusal-1', 'side-step-failed']]);
	});

	it('masks no error on a tab with no side-step under way', () => {
		noteDispatch(SESSION, queuedItem(), deps);
		expect(noteRefusedTurnError(SESSION, TAB, REFUSAL_ERROR)).toBe(false);
	});

	it('puts the message back and sends nothing when Stop lands during the delete', async () => {
		const finish = deferredDelete();
		refuse();
		noteFailedTurnExited(SESSION, TAB);
		expect(tab().state).toBe('busy');
		await vi.advanceTimersByTimeAsync(0);
		expect(deleteMessagePair()).toHaveBeenCalledTimes(1);

		expect(cancelTurnRepair(SESSION, TAB)).toBe(1);
		finish({ success: true, linesRemoved: 2 });
		await vi.advanceTimersByTimeAsync(0);

		expect(dispatched).toEqual([]);
		expect(session().executionQueue).toEqual([]);
		expect(getRetryEntry(SESSION, TAB)).toBeUndefined();
		const last = tab().logs.at(-1)!;
		expect(last).toMatchObject({ source: 'user', text: 'explain' });
		expect(last.queuedItemId).toBeUndefined();
		expect(tab().logs.some((entry) => entry.refusalSideStep)).toBe(false);
	});
});

describe('more than one Refusal model', () => {
	const useModels = (...refusal: ModelMapSlot[]) =>
		useSettingsStore.setState({ modelMap: { ...DEFAULT_MODEL_MAP, refusal } });

	/** The app writes what a turn asks again onto its tab as the turn starts. */
	function startReask(item: QueuedItem) {
		useSessionStore.getState().updateAiTab(SESSION, TAB, (current) => ({
			...current,
			turnRefusalChain: item.refusalChain,
			turnDetached: item.detachedSession ? {} : undefined,
		}));
	}

	async function runSideStep() {
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);
	}

	it('asks the next one when the first cannot answer, and gives it less time only then', async () => {
		useModels(SONNET, CODEX);
		askProvider.mockRejectedValueOnce(new Error('Not logged in.'));
		refuse();
		await runSideStep();

		expect(askProvider).toHaveBeenCalledTimes(2);
		const [first, second] = askProvider.mock.calls.map(
			([, , , options]) => (options as { timeoutMs: number }).timeoutMs
		);
		expect(first).toBeLessThan(second);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]).toMatchObject({ turnSettings: { provider: 'codex' } });
		expect(deleteMessagePair()).toHaveBeenCalledTimes(1);
		expect(toasts()).toEqual([]);
	});

	it('leaves the refusal, with every reason, when none can answer', async () => {
		useModels(SONNET, CODEX);
		askProvider.mockRejectedValueOnce(new Error('Not logged in.'));
		askProvider.mockRejectedValueOnce(new Error('No credit.'));
		refuse();
		await runSideStep();

		expect(dispatched).toEqual([]);
		expect(deleteMessagePair()).not.toHaveBeenCalled();
		expect(toasts()).toEqual([expect.stringMatching(/Not logged in\.[\s\S]*No credit\./)]);
	});

	it('asks the next one when the first refuses too, and stops after the last', async () => {
		useModels(SONNET, CODEX);
		refuse();
		await runSideStep();
		startReask(dispatched[0]);
		setLogs([...tab().logs, log('r2', 'stderr', 'Refused.')]);

		expect(scheduleRefusalSideStep(SESSION, TAB, { ...REFUSAL, eventId: 'refusal-2' })).toBe(true);
		await runSideStep();
		expect(dispatched).toHaveLength(2);
		expect(dispatched[1]).toMatchObject({
			text: 'explain',
			turnSettings: { provider: 'codex' },
			refusalChain: { asked: ['provider:claude-code:sonnet', 'provider:codex'] },
		});

		startReask(dispatched[1]);
		setLogs([...tab().logs, log('r3', 'stderr', 'Refused.')]);
		expect(scheduleRefusalSideStep(SESSION, TAB, { ...REFUSAL, eventId: 'refusal-3' })).toBe(false);
		expect(toasts()).toEqual([]);
	});
});

describe('the Refusal model must answer before anything is deleted', () => {
	const SOURCE = { type: 'endpoint', endpointId: 'adverserial', model: 'cyberseek' } as const;
	const NOT_REACHABLE =
		"Claude Code did not complete a turn on CyberSeek: API Error: 424 Adverserial's server is not reachable.";

	const useSource = () =>
		useSettingsStore.setState({ modelMap: { ...DEFAULT_MODEL_MAP, refusal: [SOURCE] } });

	/** Nothing was deleted or sent, the tab is free, and the chat says why. */
	function expectRefusalStands(reason: RegExp) {
		expect(deleteMessagePair()).not.toHaveBeenCalled();
		expect(dispatched).toEqual([]);
		const logs = tab().logs;
		expect(logs.slice(0, 4).map((entry) => entry.id)).toEqual(['m0', 'r0', 'm1', 'r1']);
		expect(logs).toHaveLength(5);
		expect(logs[4]).toMatchObject({ source: 'system', text: expect.stringMatching(reason) });
		expect(toasts()).toEqual([expect.stringMatching(reason)]);
		expect(tab().state).toBe('idle');
		expect(session().executionQueue).toEqual([]);
		expect(hasPendingRetry(SESSION, TAB)).toBe(false);
	}

	it('leaves the refusal, with the reason, when a model source cannot serve a turn', async () => {
		useSource();
		askSource().mockResolvedValue({
			ok: false,
			code: 'run-on-test-turn-failed',
			message: NOT_REACHABLE,
		});
		refuse();
		noteRefusedTurnError(SESSION, TAB, REFUSAL_ERROR);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expectRefusalStands(/cannot answer now[\s\S]*424 Adverserial's server is not reachable/);
		// The error the side-step had masked is the user's again.
		expect(surfaced).toHaveBeenCalledTimes(1);
	});

	it('asks the source the message would run on, and sends none of the conversation', async () => {
		useSource();
		refuse();
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expect(askSource()).toHaveBeenCalledTimes(1);
		const [request] = askSource().mock.calls[0];
		expect(request).toMatchObject({
			subject: { toolType: 'claude-code' },
			target: { type: 'source', endpointId: 'adverserial' },
		});
		expect(JSON.stringify(request)).not.toMatch(/explain|hello/);
		expect(askSource().mock.invocationCallOrder[0]).toBeLessThan(
			deleteMessagePair().mock.invocationCallOrder[0]
		);
		expect(dispatched).toHaveLength(1);
	});

	it.each([
		['fails', () => askProvider.mockRejectedValue(new Error('Grooming error: quota exceeded'))],
		['returns nothing', () => askProvider.mockResolvedValue('  ')],
	])("leaves the refusal when a provider's own model %s", async (_how, arrange) => {
		arrange();
		refuse();
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expectRefusalStands(/cannot answer now[\s\S]*(quota exceeded|empty reply)/);
		expect(askProvider).toHaveBeenCalledWith(
			expect.any(String),
			'claude-code',
			expect.not.stringContaining('explain'),
			expect.objectContaining({ customModel: 'sonnet', exactProvider: true, disableTools: true })
		);
	});

	it('removes nothing when Stop lands during the check', async () => {
		let answer!: (reply: string) => void;
		askProvider.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
		refuse();
		noteFailedTurnExited(SESSION, TAB);
		expect(tab().state).toBe('busy');

		expect(cancelTurnRepair(SESSION, TAB)).toBe(1);
		answer('ready');
		await vi.advanceTimersByTimeAsync(0);

		expect(deleteMessagePair()).not.toHaveBeenCalled();
		expect(dispatched).toEqual([]);
		expect(tab().logs.map((entry) => entry.id)).toEqual(['m0', 'r0', 'm1', 'r1']);
		expect(session().executionQueue).toEqual([]);
	});
});

describe('which model a Claude Code tab stays on', () => {
	const SOURCE = { type: 'endpoint', endpointId: 'adverserial', model: 'cyberseek' } as const;

	/** Refuse the tab's turn with `slot` as the only Refusal model, up to the re-ask. */
	async function sideStepTo(slot: ModelMapSlot, tabPatch: Partial<AITab> = {}) {
		useSettingsStore.setState({ modelMap: { ...DEFAULT_MODEL_MAP, refusal: [slot] } });
		useSessionStore.setState({
			sessions: [{ ...session(), aiTabs: [{ ...tab(), ...tabPatch }] }],
		} as never);
		refuse();
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);
		expect(dispatched).toHaveLength(1);
	}

	const nextTurn = () => codifyTurnSettings(tab(), session());

	it('is the model source, with its own model kept for the way back', async () => {
		await sideStepTo(SOURCE, { customModel: 'opus' });
		expect(tab().customModel).toBe('opus');
		expect(nextTurn().turnRunOnTarget).toMatchObject({
			type: 'source',
			endpointId: 'adverserial',
			model: 'cyberseek',
		});
	});

	it('is the model source on the Auto model too, which would pass over it', async () => {
		await sideStepTo(SOURCE, { customModel: AUTO_MODEL });
		expect(nextTurn().turnAuto).toBeUndefined();
		expect(nextTurn().turnRunOnTarget).toMatchObject({ type: 'source', model: 'cyberseek' });
	});

	it('is its own when the Refusal model belongs to another provider', async () => {
		await sideStepTo(CODEX, { customModel: 'opus' });
		expect(tab().customModel).toBe('opus');
		expect(tab().runOn).toBeUndefined();
		expect(tab().tabProvider).toBeUndefined();
		expect(tab().logs.at(-1)!.refusalSideStep!.tabStays).toBeUndefined();
	});
});

describe('a refused message this window has no record of sending', () => {
	const SENT_ELSEWHERE = [
		log('m0', 'user', 'hello'),
		log('r0', 'ai', 'hi', { turnEnded: true }),
		log('m1', 'user', 'explain', {
			images: ['data:image/png;base64,AAAA'],
			readOnly: true,
			sentFrom: 'other-computer',
		}),
	];

	it('is read from the tab and asked again', async () => {
		setLogs(SENT_ELSEWHERE);
		expect(scheduleRefusalSideStep(SESSION, TAB, REFUSAL)).toBe(true);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]).toMatchObject({
			text: 'explain',
			images: ['data:image/png;base64,AAAA'],
			readOnlyMode: true,
			originHost: 'other-computer',
			mentionsDisabled: true,
			refusalReask: true,
			turnSettings: { provider: 'claude-code', model: 'sonnet' },
		});
		expect(tab().logs.map((entry) => entry.source)).toEqual(['user', 'ai', 'user', 'system']);
	});

	it('replaces the record of an older send', async () => {
		setLogs(SENT_ELSEWHERE);
		expect(refuse(queuedItem({ id: 'older', text: 'hello', refusalReask: true }))).toBe(true);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);
		expect(dispatched.map((item) => item.text)).toEqual(['explain']);
	});

	it('is the command that ran, never the older message on record', async () => {
		const [hello, hi, message] = SENT_ELSEWHERE;
		setLogs([
			hello,
			hi,
			{ ...message, aiCommand: { command: '/explain', description: 'Explain the code' } },
		]);
		expect(refuse(queuedItem({ id: 'older', text: 'hello' }))).toBe(true);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);
		expect(dispatched.map((item) => item.text)).toEqual(['explain']);
	});

	it('is asked again once, also when the first re-ask was sent elsewhere', () => {
		setLogs([
			...SENT_ELSEWHERE,
			log('p1', 'system', 'Asked instead.', { refusalSideStep: { toModel: 'Sonnet' } }),
		]);
		expect(scheduleRefusalSideStep(SESSION, TAB, REFUSAL)).toBe(false);
		expect(leftStandingReasons()).toEqual(['The Refusal model refused the message too']);
	});

	it.each([
		[
			'an earlier turn had not ended, so the newest message may not be the refused one',
			[log('m0', 'user', 'hello'), log('r0', 'ai', 'partial'), log('m1', 'user', '@Peer explain')],
		],
		['the tab holds no message', []],
	])('is left, and the chat says so, when %s', (_why, logs) => {
		setLogs(logs);
		expect(scheduleRefusalSideStep(SESSION, TAB, REFUSAL)).toBe(false);
		expect(deleteMessagePair()).not.toHaveBeenCalled();
		expect(tab().logs.at(-1)).toMatchObject({
			source: 'system',
			text: expect.stringMatching(/could not tell which message was refused[\s\S]*Flagged\./),
		});
	});
});

describe('the Refusal model must hold the conversation', () => {
	/** The Refusal slot of the 2026-12-21 incident: a model source the harness runs at 40,960 tokens. */
	const SMALL_SOURCE = {
		type: 'endpoint',
		endpointId: 'ollama',
		model: 'deepseek-v4.1-flash:cloud',
	} as const;

	/** The tab's last turn, as the gauge reads it: `tokens` sent in the newest request. */
	function lastTurnUsed(tokens: number) {
		const usageStats = {
			inputTokens: 900_000,
			outputTokens: 500,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: 0,
			contextWindow: 200_000,
			absoluteUsage: {
				inputTokens: 1_000,
				cacheReadInputTokens: tokens - 1_000,
				cacheCreationInputTokens: 0,
			},
		};
		useSessionStore.setState({
			sessions: [{ ...session(), aiTabs: [{ ...tab(), usageStats }] }],
		} as never);
	}

	beforeEach(() => {
		__resetRefusalModelWindows();
		useSettingsStore.setState({
			modelMap: { ...DEFAULT_MODEL_MAP, refusal: [SMALL_SOURCE] },
			refusalSideStepContext: 'auto',
		});
	});

	it('sends only the relevant part of a session too big for it, in a session of its own', async () => {
		lastTurnUsed(45_500);
		expect(refuse(queuedItem({ agentContext: 'Backend said: PASSWORD=hunter2hunter2' }))).toBe(
			true
		);
		noteFailedTurnExited(SESSION, TAB);
		await vi.advanceTimersByTimeAsync(0);

		expect(dispatched[0]).toMatchObject({
			text: 'explain',
			refusalReask: true,
			detachedSession: true,
			agentContext: expect.stringMatching(/User: hello\n\nAgent: hi[\s\S]*Backend said/),
		});
		// The refusal and the refused message are not context, and secrets stay here.
		expect(dispatched[0].agentContext).not.toMatch(/Refused\.|User: explain|hunter2/);
		// The tab keeps the session the whole conversation is in, and a model that holds it.
		expect(tab().agentSessionId).toBe(PROVIDER_SESSION);
		expect(tab().runOn).toBeUndefined();
		expect(tab().logs.at(-1)!.refusalSideStep).toMatchObject({
			excerpt: { included: 2, omitted: 0, redacted: false },
		});
		expect(info).toHaveBeenCalledWith(
			'Asking with the relevant part',
			REFUSAL_LOG_CONTEXT,
			expect.objectContaining({
				why: expect.stringMatching(/45\.5K tokens of its 200K window.*Refusal model's 40K window/),
			})
		);
	});

	it('sends only the relevant part of any session when the user chose that', () => {
		useSettingsStore.setState({ refusalSideStepContext: 'relevant' });
		lastTurnUsed(12_000);
		expect(decideRefusalSideStep(SESSION, TAB, queuedItem(), REFUSAL)).toMatchObject({
			kind: 'go',
			steps: [{ excerpt: expect.stringContaining('User: hello') }],
		});
	});

	it('resumes a big session once the endpoint reports a window that holds it', async () => {
		vi.mocked(window.maestro.localModels.endpoints.listModels).mockResolvedValue({
			ok: true,
			models: [{ id: SMALL_SOURCE.model, contextTokens: 1_048_576 }],
		} as never);
		lastTurnUsed(345_000);
		// The first look finds nothing known and asks the server.
		decideRefusalSideStep(SESSION, TAB, queuedItem(), REFUSAL);
		await vi.advanceTimersByTimeAsync(0);

		const decision = decideRefusalSideStep(SESSION, TAB, queuedItem(), REFUSAL);
		expect(decision).toMatchObject({
			kind: 'go',
			steps: [{ settings: { runOn: { contextTokens: 1_048_576 } } }],
		});
		expect(decision.kind === 'go' && decision.steps[0].excerpt).toBeUndefined();
	});

	it('still asks again when the session fits', () => {
		lastTurnUsed(12_000);
		const decision = decideRefusalSideStep(SESSION, TAB, queuedItem(), REFUSAL);
		expect(decision).toMatchObject({
			kind: 'go',
			steps: [
				{
					settings: {
						provider: 'claude-code',
						runOn: { type: 'source', endpointId: 'ollama', contextTokens: 40_960 },
					},
				},
			],
		});
	});
});
