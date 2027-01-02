/**
 * @file voice-session-service.test.ts
 *
 * Unit tests for the headless voice session service: the wake -> listen ->
 * transcribe -> route -> dispatch -> speak pipeline, monotonic `seq`, the
 * barge-in / stop distinction, and the classified failure modes.
 *
 * No electron, no providers, no timers: a fake trio drives the pipeline
 * synchronously so every assertion is about the service's own sequencing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/**
 * Every transition the service takes, recorded in order.
 *
 * `transition()` is private and most edges are invisible in the event stream
 * (`transcribing` and `routing` emit nothing of their own), so the only honest
 * way to prove which edges the pipeline actually walks is to wrap the shared
 * assertion the service routes all of them through. The wrapper still delegates,
 * so an illegal edge throws exactly as it would in production.
 */
const transitionLog = vi.hoisted(() => ({ edges: [] as string[] }));

vi.mock('../../../shared/acappella/session-state', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/acappella/session-state')>();
	return {
		...actual,
		assertVoiceStateTransition: (from: string, to: string) => {
			transitionLog.edges.push(`${from} -> ${to}`);
			actual.assertVoiceStateTransition(from as VoiceSessionState, to as VoiceSessionState);
		},
	};
});

import { captureException } from '../../../main/utils/sentry';
import { logger } from '../../../main/utils/logger';
import {
	VoiceSessionService,
	VoiceDispatchError,
	VoiceDispatchBusyError,
	type AgentReplyStream,
	type VoiceDispatchResult,
	type VoiceFocusTarget,
	type VoiceOperatorExecutor,
	type VoiceRouteExecutor,
	COUNT_TOP_UP_WINDOW_MS,
	OPERATOR_MODEL_MULTI_REFUSAL,
	OPERATOR_NO_HANDOFF_AGENT,
	OPERATOR_QUESTION_DROPPED,
	OVERHEARD_LINE,
	OPERATOR_REMOTE_REFUSAL,
} from '../../../main/acappella/voice-session-service';
import {
	lastTurn,
	resetTurnMetrics,
	turnHistory,
} from '../../../main/acappella/telemetry/turn-metrics';
import { OPERATOR_NO_CONTROL } from '../../../shared/acappella/operator-intent';
import type {
	NavigateRequest,
	NavigateResult,
	PaletteCommandInfo,
} from '../../../shared/interfaceNavigation';
import type { AgentOutputChunk } from '../../../main/acappella/speech';
import type { BackgroundAnnouncementSetting } from '../../../shared/acappella/announcements';
import type {
	RosterAgent,
	VoiceEvent,
	VoiceEventType,
	VoiceScope,
} from '../../../shared/acappella/protocol';
import type {
	BrainProvider,
	SttCallbacks,
	SttProvider,
	TtsChunk,
	TtsProvider,
	VoiceConverseContext,
	VoiceProviderTrio,
	VoiceRouteContext,
} from '../../../shared/acappella/providers';
import type { VoiceReadiness, VoiceSlotReadiness } from '../../../shared/acappella/readiness';
import type { RouteDecision } from '../../../shared/acappella/route-decision';
import type { TabBriefing } from '../../../shared/acappella/tab-briefing';
import { splitIntoSpokenSentences } from '../../../shared/acappella/sentences';
import { QUICK_CHAT_SEND_COUNTDOWN_MS } from '../../../shared/acappella/quick-chat-scope';
import { WAKE_LISTEN_WINDOW_MS, type VoiceListenMode } from '../../../shared/acappella/listen-mode';
import {
	InvalidVoiceStateTransitionError,
	VOICE_STATE_TRANSITIONS,
	type VoiceSessionState,
} from '../../../shared/acappella/session-state';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Text-in STT: two partials then a final, exactly like the mock tier will. */
class FakeStt implements SttProvider {
	readonly id = 'fake-stt';
	readonly label = 'Fake STT';
	readonly tier = 'mock' as const;
	readonly sampleRate = 16_000;
	readonly acceptsAudio = false;
	setVocabulary = vi.fn();

	callbacks: SttCallbacks | null = null;
	started = false;
	stopped = false;
	/** When set, `start()` rejects with it. */
	startError: Error | null = null;

	async start(callbacks: SttCallbacks): Promise<void> {
		if (this.startError) throw this.startError;
		this.callbacks = callbacks;
		this.started = true;
	}
	feed(): void {}
	async flush(): Promise<void> {}
	async stop(): Promise<void> {
		this.stopped = true;
	}
	injectUtterance(text: string): void {
		this.callbacks?.onPartial(text.slice(0, Math.ceil(text.length / 3)), 0.3);
		this.callbacks?.onPartial(text.slice(0, Math.ceil((text.length * 2) / 3)), 0.7);
		this.callbacks?.onFinal(text, 0.95);
	}
}

class FakeBrain implements BrainProvider {
	readonly id = 'fake-brain';
	readonly label = 'Fake Brain';
	readonly tier = 'mock' as const;

	decision: RouteDecision = {
		target: 'conductor',
		tabAction: 'current',
		prompt: 'hello',
		confidence: 0.9,
	};
	spoken = 'All done. Two files changed.';
	routeError: Error | null = null;
	/** When set, `route()` parks here, so a test can act while the brain thinks. */
	routeGate: Promise<void> | null = null;

	/** Every context the brain was routed with, so a test can read the conversation. */
	contexts: VoiceRouteContext[] = [];
	/** Every sentence the brain was asked to route, in order. */
	inputs: string[] = [];
	async route(input: string, context: VoiceRouteContext): Promise<RouteDecision> {
		this.inputs.push(input);
		this.contexts.push(context);
		if (this.routeGate) await this.routeGate;
		if (this.routeError) throw this.routeError;
		return this.decision;
	}
	async converse(_agentText: string, _context: VoiceConverseContext): Promise<string> {
		return this.spoken;
	}
}

/**
 * Yields one chunk per sentence, checking a cancel flag between them so
 * `cancel()` cuts the run off rather than draining it.
 */
class FakeTts implements TtsProvider {
	readonly id = 'fake-tts';
	readonly label = 'Fake TTS';
	readonly tier = 'mock' as const;

	cancelled = false;
	/** Called after each chunk, so a test can interrupt mid-run. */
	onChunk: (() => void) | null = null;
	/** Thrown from inside the iterator, the way a streaming cloud voice fails. */
	speakError: Error | null = null;

	speak(text: string, options: { utteranceId: string }): AsyncIterable<TtsChunk> {
		this.cancelled = false;
		const sentences = splitIntoSpokenSentences(text);
		const self = this;
		return {
			async *[Symbol.asyncIterator]() {
				for (let index = 0; index < sentences.length; index++) {
					if (self.cancelled) return;
					if (self.speakError) throw self.speakError;
					yield {
						utteranceId: options.utteranceId,
						index,
						text: sentences[index],
						format: 'none' as const,
						audio: null,
					};
					self.onChunk?.();
				}
			},
		};
	}
	cancel(): void {
		this.cancelled = true;
	}
}

/**
 * An agent reply the translator will NOT pass through.
 *
 * Two lines, so it is markdown-shaped by the passthrough test's own rule, which
 * is what sends it to the Brain and makes `FakeBrain.spoken` the thing that gets
 * said. A short single-line reply is passed through untouched on purpose - that
 * is the "no translation hop for `yes, done`" behaviour, covered on its own in
 * conversational-translator.test.ts and again below.
 */
const AGENT_REPLY = 'Rewrote the stale token check in the auth middleware.\nTwo files changed.';

function makeRoster(): RosterAgent[] {
	return [
		{
			sessionId: 'agent-backend',
			name: 'Backend',
			agentType: 'claude-code',
			cwd: '/repo',
			tabs: [{ id: 'tab-1', name: 'Auth', lastActiveAt: 1 }],
		},
	];
}

interface Harness {
	service: VoiceSessionService;
	stt: FakeStt;
	tts: FakeTts;
	brain: FakeBrain;
	events: VoiceEvent[];
	types: () => VoiceEventType[];
	executor: ReturnType<typeof vi.fn>;
}

function makeHarness(
	overrides: {
		executeRoute?: VoiceRouteExecutor;
		/** The Operator's executor; absent means a session wired without one. */
		operate?: VoiceOperatorExecutor;
		/** The command palette's rows, as `maestro-cli nav commands` answers them. */
		getPaletteCommands?: () => Promise<PaletteCommandInfo[] | null>;
		watchTerminalInput?: (listener: (processId: string, data: string) => void) => () => void;
		getForceSendAllowed?: () => boolean;
		onSpeechChunk?: (chunk: TtsChunk) => void;
		flushPlayback?: () => void;
		checkReadiness?: () => VoiceReadiness | Promise<VoiceReadiness>;
		agentReplyStream?: AgentReplyStream;
		focusTarget?: VoiceFocusTarget;
		getBackgroundAnnouncementSetting?: () => BackgroundAnnouncementSetting | undefined;
		bargeInGuardMs?: number;
		getUtteranceComposerConfig?: () => {
			settleMs?: number;
			maxHoldMs?: number;
			sendPhrases?: readonly string[];
		};
		getAdaptiveSendWait?: () => boolean;
		getHoldUntilSend?: () => boolean;
		judgeThoughtEnd?: (text: string, signal: AbortSignal) => Promise<number | null>;
		judgeAddressed?: (input: {
			utterance: string;
			lastReply?: string | null;
		}) => Promise<number | null>;
		onOverheard?: (routed: boolean) => void;
		getEarlyCommands?: () => boolean;
		getCommandsInEveryMode?: () => boolean;
		getCommandSounds?: () => boolean;
		playCommandSound?: () => void;
		flash?: (message: string) => void;
		navigate?: (request: NavigateRequest) => Promise<NavigateResult>;
		getConversationalMode?: () => boolean;
		getHoldWhileBusy?: () => boolean;
		isScopeBusy?: (scope: VoiceScope) => boolean;
		isDispatchTargetBusy?: (target: { agentSessionId: string; tabId: string }) => boolean;
		/** Roster override, for the tests that need more than one agent running. */
		getRoster?: () => RosterAgent[];
		getHandoffAgentSessionId?: () => string | null;
		getRoutedOutsideBrain?: () => boolean;
		getListenMode?: () => VoiceListenMode;
		persistListenMode?: (mode: VoiceListenMode) => void;
		getWakePhrase?: () => string;
		getVocabulary?: () => readonly string[];
		refineTranscript?: (
			text: string,
			terms: readonly string[],
			signal: AbortSignal
		) => Promise<string>;
		readTabBriefing?: (ref: { agentSessionId: string; tabId?: string }) => TabBriefing | null;
		/** Absent reads as off, so a dispatch waits in silence unless a test asks. */
		acknowledgesDispatches?: boolean;
	} = {}
): Harness {
	const stt = new FakeStt();
	const tts = new FakeTts();
	const brain = new FakeBrain();
	const providers: VoiceProviderTrio = { stt, tts, brain };

	const dispatchResult: VoiceDispatchResult = {
		agentSessionId: 'agent-backend',
		agentName: 'Backend',
		tabId: 'tab-1',
		action: 'focused',
		promptSent: true,
	};
	const executor = vi.fn(async () => dispatchResult);

	const service = new VoiceSessionService({
		providers,
		getForceSendAllowed: overrides.getForceSendAllowed,
		getRoster: overrides.getRoster ?? (() => makeRoster()),
		getVocabulary: overrides.getVocabulary,
		refineTranscript: overrides.refineTranscript,
		executeRoute: overrides.executeRoute ?? (executor as unknown as VoiceRouteExecutor),
		operate: overrides.operate,
		getPaletteCommands: overrides.getPaletteCommands,
		watchTerminalInput: overrides.watchTerminalInput,
		onSpeechChunk: overrides.onSpeechChunk,
		flushPlayback: overrides.flushPlayback,
		checkReadiness: overrides.checkReadiness,
		agentReplyStream: overrides.agentReplyStream,
		focusTarget: overrides.focusTarget,
		getBackgroundAnnouncementSetting: overrides.getBackgroundAnnouncementSetting,
		// Off unless a test asks for it. The guard is real-time dead time after
		// speech starts, so leaving it on would make every barge-in assertion here a
		// race against the wall clock; it has its own tests below.
		bargeInGuardMs: overrides.bargeInGuardMs ?? 0,
		// Off unless a test asks: `FakeStt` is text-in, so the composer is bypassed
		// for every existing test here, which is the production rule too.
		getUtteranceComposerConfig: overrides.getUtteranceComposerConfig,
		// Absent reads as off, so every existing test runs the configured wait.
		getAdaptiveSendWait: overrides.getAdaptiveSendWait,
		getHoldUntilSend: overrides.getHoldUntilSend,
		// Absent unless a test asks: only a System One Brain is handed one.
		judgeThoughtEnd: overrides.judgeThoughtEnd,
		judgeAddressed: overrides.judgeAddressed,
		onOverheard: overrides.onOverheard,
		getEarlyCommands: overrides.getEarlyCommands,
		// Absent reads as the shipped default: certain commands run in Tab and
		// Agent mode too.
		getCommandsInEveryMode: overrides.getCommandsInEveryMode,
		// Absent reads as on; absent player means no speakers, so nothing plays.
		getCommandSounds: overrides.getCommandSounds,
		playCommandSound: overrides.playCommandSound,
		flash: overrides.flash,
		navigate: overrides.navigate,
		// Off unless a test asks, which is the shipped default: every utterance is
		// a command until someone turns conversation on.
		getConversationalMode: overrides.getConversationalMode,
		getHoldWhileBusy: overrides.getHoldWhileBusy,
		isScopeBusy: overrides.isScopeBusy,
		isDispatchTargetBusy: overrides.isDispatchTargetBusy,
		getHandoffAgentSessionId: overrides.getHandoffAgentSessionId,
		getRoutedOutsideBrain: overrides.getRoutedOutsideBrain,
		getListenMode: overrides.getListenMode,
		persistListenMode: overrides.persistListenMode,
		getWakePhrase: overrides.getWakePhrase,
		readTabBriefing: overrides.readTabBriefing,
		acknowledgesDispatches: overrides.acknowledgesDispatches,
	});

	const events: VoiceEvent[] = [];
	service.subscribe((event) => events.push(event));

	return { service, stt, tts, brain, events, types: () => events.map((e) => e.type), executor };
}

/** Start a session and drain the events emitted by startup. */
async function start(h: Harness): Promise<void> {
	await h.service.startSession({ scope: { kind: 'conductor' }, source: 'hotkey' });
	h.events.length = 0;
	takeEdges();
}

/** Read and clear the recorded transitions. */
function takeEdges(): string[] {
	return transitionLog.edges.splice(0, transitionLog.edges.length);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('speech vocabulary context', () => {
	it('refreshes recognition hints from live names and configured vocabulary', async () => {
		const roster = makeRoster();
		const h = makeHarness({ getRoster: () => roster, getVocabulary: () => ['NorseStar'] });
		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(h.stt.setVocabulary).toHaveBeenLastCalledWith(
			expect.arrayContaining(['Backend', 'NorseStar', 'Maestro'])
		);
		roster[0].name = '🏢 Pedro Sidián';
		await h.service.publishRoster();
		expect(h.stt.setVocabulary).toHaveBeenLastCalledWith(expect.arrayContaining(['Pedro Sidián']));
		await h.service.stopSession('user');
	});
	it('corrects finalized audio before routing and drops correction after session shutdown', async () => {
		let resolve!: (value: string) => void;
		const refine = vi.fn(
			(_text: string, _terms: readonly string[], _signal: AbortSignal) =>
				new Promise<string>((done) => {
					resolve = done;
				})
		);
		const h = makeHarness({
			refineTranscript: refine,
			getUtteranceComposerConfig: () => ({ settleMs: 0 }),
		});
		Object.defineProperty(h.stt, 'acceptsAudio', { value: true });
		await h.service.startSession({ scope: { kind: 'conductor' } });
		h.stt.callbacks?.onFinal('ask Pet Sidian', 0.95);
		await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1));
		await h.service.stopSession('user');
		resolve('ask Pedro Sidián');
		await Promise.resolve();
		expect(refine.mock.calls[0][2].aborted).toBe(true);
		expect(h.types()).not.toContain('dispatch');
	});
});

describe('VoiceSessionService document scope', () => {
	/** Start a session pinned to a document in the roster's one agent. */
	async function startDocument(h: Harness, path = '/repo/docs/system-overview.md') {
		await h.service.startSession({
			scope: { kind: 'document', sessionId: 'agent-backend', path },
			source: 'hotkey',
		});
		h.events.length = 0;
	}

	it('tells the Brain what the conversation is about', async () => {
		const h = makeHarness();
		await startDocument(h);

		h.service.submitUtterance('add a diagram');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const context = h.brain.contexts[h.brain.contexts.length - 1];
		expect(context.document).toEqual({
			path: '/repo/docs/system-overview.md',
			name: 'system-overview.md',
		});
		// A document scope IS a bound scope, so the routing bias has to survive it.
		expect(context.activeAgentSessionId).toBe('agent-backend');
	});

	it('opens a tab named after the document and hands the document over', async () => {
		const h = makeHarness();
		h.brain.decision = { ...h.brain.decision, prompt: 'add a diagram of the dispatch flow' };
		await startDocument(h);

		h.service.submitUtterance('add a diagram of the dispatch flow');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		expect(decision.tabAction).toBe('new');
		expect(decision.tabName).toBe('system-overview.md');
		expect(decision.target).toEqual({ sessionId: 'agent-backend' });
		expect(decision.prompt).toContain('/repo/docs/system-overview.md');
		expect(decision.prompt).toContain('add a diagram of the dispatch flow');
	});

	it('stays in that tab afterwards, without repeating the document', async () => {
		const h = makeHarness();
		await startDocument(h);

		h.service.submitUtterance('first thing');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));
		h.events.length = 0;

		// The harness roster lists tab-1, which is what the dispatch result reports,
		// so the conversation is pinned there for every later turn.
		h.brain.decision = { ...h.brain.decision, prompt: 'second thing' };
		h.service.submitUtterance('second thing');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[1] as [RouteDecision];
		expect(decision.tabAction).toBe('recall');
		expect(decision.tabId).toBe('tab-1');
		expect(decision.prompt).toBe('second thing');
	});

	it('joins the conversation the chat bubble already started', async () => {
		// The persistent binding lives on the tab and reaches the router as
		// `RosterTab.documentPath`. Preferring it over the last dispatch is what
		// makes "type something, then say something" ONE conversation - and it is
		// the only source that survives an app restart, since `lastDispatch` is
		// per-session memory.
		const path = '/repo/docs/system-overview.md';
		const h = makeHarness({
			getRoster: () => [
				{
					sessionId: 'agent-backend',
					name: 'Backend',
					agentType: 'claude-code',
					cwd: '/repo',
					tabs: [
						{ id: 'tab-1', name: 'Auth', lastActiveAt: 1 },
						{ id: 'tab-doc', name: 'system-overview.md', lastActiveAt: 2, documentPath: path },
					],
				},
			],
		});
		await startDocument(h, path);

		h.brain.decision = { ...h.brain.decision, prompt: 'first thing' };
		h.service.submitUtterance('first thing');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		// Recall, not new: the very FIRST spoken turn continues the typed one
		// rather than opening a second tab about the same file.
		expect(decision.tabAction).toBe('recall');
		expect(decision.tabId).toBe('tab-doc');
		expect(decision.prompt).toBe('first thing');
	});

	it('opens a fresh conversation when the bound tab is gone', async () => {
		// A binding that no longer resolves is reported as absent, which reopens
		// the conversation with the document handed over again - the only state a
		// fresh tab can honestly be in.
		const h = makeHarness();
		await startDocument(h);

		h.service.submitUtterance('anything');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		expect(decision.tabAction).toBe('new');
	});

	it('refuses to let the Brain move the conversation to another running agent', async () => {
		// The user pointed at a file inside ONE workspace. A second agent is really
		// running here, so this is the case the roster guard lets through and only
		// the document binding can catch.
		const h = makeHarness({
			getRoster: () => [
				...makeRoster(),
				{
					sessionId: 'agent-frontend',
					name: 'Frontend',
					agentType: 'claude-code',
					cwd: '/repo/web',
					tabs: [{ id: 'tab-web', name: 'Styles', lastActiveAt: 1 }],
				},
			],
		});
		h.brain.decision = {
			target: { sessionId: 'agent-frontend' },
			tabAction: 'current',
			prompt: 'rewrite the intro',
			confidence: 0.9,
		};
		await startDocument(h);

		h.service.submitUtterance('rewrite the intro');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		expect(decision.target).toEqual({ sessionId: 'agent-backend' });
	});

	it('leaves a conductor session completely alone', async () => {
		const h = makeHarness();
		await start(h);

		h.service.submitUtterance('run the tests');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		expect(decision).toEqual(h.brain.decision);
	});
});

describe('VoiceSessionService modes (Tab, Agent, Conductor)', () => {
	/** Two agents, so a request can name the one the session is NOT bound to. */
	function twoAgents(): RosterAgent[] {
		return [
			...makeRoster(),
			{
				sessionId: 'agent-frontend',
				name: 'Frontend',
				agentType: 'claude-code',
				cwd: '/web',
				tabs: [{ id: 'tab-f', name: 'Styles', lastActiveAt: 2 }],
			},
		];
	}

	it('Tab mode sends the words verbatim to the pinned tab without asking the Brain', async () => {
		const h = makeHarness({ getRoster: twoAgents });
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' },
			source: 'hotkey',
		});
		h.events.length = 0;

		h.service.submitUtterance('In one sentence, ask the frontend agent about the styles');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		expect(h.brain.contexts).toHaveLength(0);
		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		expect(decision).toEqual({
			target: { sessionId: 'agent-backend' },
			tabAction: 'recall',
			tabId: 'tab-1',
			prompt: 'In one sentence, ask the frontend agent about the styles',
			confidence: 1,
		});
		const routed = h.events.find((event) => event.type === 'route-decision');
		expect(routed).toMatchObject({ brainProviderId: 'tab-scope' });
	});

	it('Tab mode reports a pinned tab that no longer exists instead of picking another', async () => {
		const h = makeHarness();
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-gone' },
			source: 'hotkey',
		});
		h.events.length = 0;

		h.service.submitUtterance('hello');
		await vi.waitFor(() => expect(JSON.stringify(h.events)).toContain('did not get your message'));

		// Said out loud, and the session goes on: other tabs may have lines waiting.
		expect(h.executor).not.toHaveBeenCalled();
		expect(h.types()).not.toContain('session-error');
	});

	it('Agent mode keeps a request that names another agent with the bound agent', async () => {
		const h = makeHarness({ getRoster: twoAgents });
		h.brain.decision = {
			target: { sessionId: 'agent-frontend' },
			tabAction: 'current',
			prompt: 'compare with the frontend styles',
			confidence: 0.8,
		};
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'hotkey',
		});
		h.events.length = 0;

		h.service.submitUtterance('compare with the frontend styles');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		expect(decision.target).toEqual({ sessionId: 'agent-backend' });
	});

	it('Conductor mode still lets the Brain pick the agent', async () => {
		const h = makeHarness({ getRoster: twoAgents });
		h.brain.decision = {
			target: { sessionId: 'agent-frontend' },
			tabAction: 'current',
			prompt: 'check the styles',
			confidence: 0.8,
		};
		await start(h);

		h.service.submitUtterance('ask frontend to check the styles');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		expect(decision.target).toEqual({ sessionId: 'agent-frontend' });
	});

	it('switches mode mid-session and applies it from the next utterance', async () => {
		const h = makeHarness();
		await start(h);

		expect(h.service.setScope({ kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' })).toBe(
			true
		);
		expect(h.events.find((event) => event.type === 'scope-change')).toMatchObject({
			scope: { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' },
		});

		h.service.submitUtterance('run the tests');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));
		expect(h.brain.contexts).toHaveLength(0);
	});

	it('refuses to switch when no session is running', () => {
		const h = makeHarness();

		expect(h.service.setScope({ kind: 'conductor' })).toBe(false);
		expect(h.events).toEqual([]);
	});

	it('finishes a turn already being routed under the mode it started in', async () => {
		const h = makeHarness();
		const gate = deferred();
		h.brain.routeGate = gate.promise;
		h.brain.decision = {
			target: { sessionId: 'agent-backend' },
			tabAction: 'new',
			tabName: 'Tests',
			prompt: 'run the tests',
			confidence: 0.9,
		};
		await start(h);

		h.service.submitUtterance('open a new tab and run the tests');
		await vi.waitFor(() => expect(h.brain.contexts).toHaveLength(1));
		// Switched while the Brain is still thinking about the first request.
		h.service.setScope({ kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' });
		gate.resolve();

		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));
		const [decision] = h.executor.mock.calls[0] as [RouteDecision];
		// Routed as the Conductor turn it was, not re-pinned halfway through.
		expect(decision.tabAction).toBe('new');
	});
});

describe('VoiceSessionService commands in every mode', () => {
	const TAB_SCOPE = { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' } as const;

	/** A session with an Operator whose walks land quietly, as "next tab" does. */
	function reachHarness(overrides: Parameters<typeof makeHarness>[0] = {}) {
		const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
			ok: true,
			spoken: 'Next tab.',
			quiet: true,
		}));
		const getPaletteCommands = vi.fn(async () => []);
		const h = makeHarness({ operate, getPaletteCommands, ...overrides });
		return { h, operate, getPaletteCommands };
	}

	async function startIn(h: Harness, scope: VoiceScope): Promise<void> {
		await h.service.startSession({ scope, source: 'hotkey' });
		h.events.length = 0;
	}

	/** The prompts the agent was sent, in order. */
	const sent = (h: Harness) =>
		(h.executor.mock.calls as unknown as [RouteDecision][]).map(([decision]) => decision.prompt);

	it('runs "next tab" in Tab mode and sends the agent nothing', async () => {
		const { h, operate } = reachHarness();
		await startIn(h, TAB_SCOPE);

		h.service.submitUtterance('next tab');
		await vi.waitFor(() => expect(operate).toHaveBeenCalled());
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		expect(operate.mock.calls[0][0]).toEqual({
			kind: 'navigate',
			request: { action: 'tab', direction: 'next' },
		});
		expect(h.executor).not.toHaveBeenCalled();
		expect(h.brain.contexts).toHaveLength(0);
	});

	it('sends "fix the next tab bug" to the agent unchanged', async () => {
		const { h, operate } = reachHarness();
		await startIn(h, TAB_SCOPE);

		h.service.submitUtterance('fix the next tab bug');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(sent(h)).toEqual(['fix the next tab bug']);
		expect(operate).not.toHaveBeenCalled();
	});

	it('sends a sentence with only a tentative plan unchanged and speaks nothing', async () => {
		// Conductor mode on this mock Brain acts on the same plan: it says there is
		// no such control. Tab mode is not the Operator's to refuse in.
		const { h, operate } = reachHarness();
		await startIn(h, TAB_SCOPE);

		h.service.submitUtterance('collapse the foo panel');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(sent(h)).toEqual(['collapse the foo panel']);
		expect(operate).not.toHaveBeenCalled();
		expect(h.types()).not.toContain('speak-start');
	});

	it('runs a certain command in Agent mode without asking the Brain', async () => {
		const { h, operate } = reachHarness();
		await startIn(h, { kind: 'agent', sessionId: 'agent-backend' });

		h.service.submitUtterance('next tab');
		await vi.waitFor(() => expect(operate).toHaveBeenCalled());

		expect(h.executor).not.toHaveBeenCalled();
		expect(h.brain.contexts).toHaveLength(0);
	});

	it('sends "literally next tab" as "next tab" in Tab mode', async () => {
		const { h, operate } = reachHarness();
		await startIn(h, TAB_SCOPE);

		h.service.submitUtterance('literally next tab');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(sent(h)).toEqual(['next tab']);
		expect(operate).not.toHaveBeenCalled();
	});

	it('routes "literally next tab" as the words "next tab" in Conductor mode', async () => {
		const { h, operate } = reachHarness();
		// Even a model that reads a control in the words does not operate them.
		h.brain.decision = { ...h.brain.decision, prompt: 'next tab', intent: 'operate' };
		await startIn(h, { kind: 'conductor' });

		h.service.submitUtterance('Literally, next tab');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(h.brain.inputs).toEqual(['next tab']);
		expect(h.brain.contexts[0].operatorCommands).toBeUndefined();
		expect(sent(h)).toEqual(['next tab']);
		expect(operate).not.toHaveBeenCalled();
	});

	it('with the setting off, sends "next tab" in Tab mode exactly as before', async () => {
		const { h, operate, getPaletteCommands } = reachHarness({
			getCommandsInEveryMode: () => false,
		});
		await startIn(h, TAB_SCOPE);

		h.service.submitUtterance('next tab');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(h.executor.mock.calls[0][0]).toEqual({
			target: { sessionId: 'agent-backend' },
			tabAction: 'recall',
			tabId: 'tab-1',
			prompt: 'next tab',
			confidence: 1,
		});
		expect(operate).not.toHaveBeenCalled();
		expect(getPaletteCommands).not.toHaveBeenCalled();
	});

	it.each<[string, VoiceScope]>([
		['a document', { kind: 'document', sessionId: 'agent-backend', path: '/repo/README.md' }],
		['Quick Chat', { kind: 'quick-chat' }],
		['Group Chat', { kind: 'group-chat', groupChatId: 'room' }],
	])('never reaches the planner in %s', async (_name, scope) => {
		const { h, operate, getPaletteCommands } = reachHarness();
		await startIn(h, scope);

		h.service.submitUtterance('next tab');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		// Words to the conversation: as the message, or to the Brain that routes it.
		expect([...h.brain.inputs, ...sent(h)]).toContain('next tab');
		expect(operate).not.toHaveBeenCalled();
		// The palette is only ever read for the planner.
		expect(getPaletteCommands).not.toHaveBeenCalled();
	});
});

describe('VoiceSessionService command sound', () => {
	/** A session whose commands land quietly, with a player to count ticks. */
	function soundHarness(
		result: Awaited<ReturnType<VoiceOperatorExecutor>> = { ok: true, spoken: 'Done', quiet: true },
		overrides: Parameters<typeof makeHarness>[0] = {}
	) {
		const operate = vi.fn<VoiceOperatorExecutor>(async () => result);
		const playCommandSound = vi.fn();
		const h = makeHarness({
			operate,
			playCommandSound,
			getPaletteCommands: async () => [
				{ id: 'gitDiff', label: 'Git: View Diff' },
				{ id: 'closeAllTabs', label: 'Close All Tabs' },
			],
			...overrides,
		});
		return { h, operate, playCommandSound };
	}

	async function settle(h: Harness, operate: ReturnType<typeof vi.fn>, calls = 1) {
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(calls));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
	}

	it('ticks once for a quiet command that landed, and speaks nothing', async () => {
		const { h, operate, playCommandSound } = soundHarness();
		await start(h);

		h.service.submitUtterance('collapse the left panel');
		await settle(h, operate);

		expect(playCommandSound).toHaveBeenCalledTimes(1);
		// Not speech: no speaking state, no speak events, nothing for barge-in.
		expect(h.types()).not.toContain('speak-start');
		expect(h.types()).not.toContain('speak-end');
		expect(takeEdges().some((edge) => edge.endsWith('-> speaking'))).toBe(false);
	});

	it('ticks for each command said back to back, holding none of them', async () => {
		const { h, operate, playCommandSound } = soundHarness();
		await start(h);

		h.service.submitUtterance('next tab');
		await settle(h, operate);
		h.service.submitUtterance('next tab');
		await settle(h, operate, 2);

		expect(playCommandSound).toHaveBeenCalledTimes(2);
	});

	it('ticks for a command run in Tab mode too', async () => {
		const { h, operate, playCommandSound } = soundHarness();
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' },
			source: 'hotkey',
		});

		h.service.submitUtterance('next tab');
		await settle(h, operate);

		expect(playCommandSound).toHaveBeenCalledTimes(1);
		expect(h.executor).not.toHaveBeenCalled();
	});

	it('does not tick for a command whose result is spoken', async () => {
		const { h, operate, playCommandSound } = soundHarness({ ok: true, spoken: 'Backend.' });
		await start(h);

		h.service.submitUtterance('collapse the left panel');
		await vi.waitFor(() => expect(h.types()).toContain('speak-start'));
		await settle(h, operate);

		expect(playCommandSound).not.toHaveBeenCalled();
	});

	it('does not tick for a failed action', async () => {
		const { h, operate, playCommandSound } = soundHarness({
			ok: false,
			spoken: 'Nothing unread.',
			quiet: true,
		});
		await start(h);

		h.service.submitUtterance('next unread');
		await settle(h, operate);

		expect(playCommandSound).not.toHaveBeenCalled();
	});

	it('does not tick for a terminal run left waiting for "yes"', async () => {
		const { h, operate, playCommandSound } = soundHarness(
			{
				ok: true,
				spoken: 'Typed.',
				quiet: true,
				terminal: { agentSessionId: 'agent-backend', tabId: 'term-1', tabName: 'Terminal 1' },
			},
			{ getListenMode: () => 'hands-free', watchTerminalInput: () => () => undefined }
		);
		await start(h);

		h.service.submitUtterance('run npm test in the terminal');
		await settle(h, operate);

		expect(h.types()).toContain('speak-start');
		expect(playCommandSound).not.toHaveBeenCalled();
	});

	it('does not tick for a confirmation question, only for the command it confirms', async () => {
		const { h, operate, playCommandSound } = soundHarness();
		await start(h);

		h.service.submitUtterance('close all tabs');
		await vi.waitFor(() => expect(h.types()).toContain('speak-start'));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
		expect(operate).not.toHaveBeenCalled();
		expect(playCommandSound).not.toHaveBeenCalled();

		h.service.submitUtterance('Yes.');
		await settle(h, operate);
		expect(playCommandSound).toHaveBeenCalledTimes(1);
	});

	it('does not tick for a refusal or for any turn of a paired device', async () => {
		const { h, operate, playCommandSound } = soundHarness();
		await h.service.startSession({
			scope: { kind: 'conductor' },
			source: 'hotkey',
			origin: { kind: 'remote', deviceId: 'phone-1', deviceName: 'Phone' },
		});

		// Refused: the palette is past a paired device's reach.
		h.service.submitUtterance('Git: View Diff');
		await vi.waitFor(() => expect(h.types()).toContain('speak-start'));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
		expect(operate).not.toHaveBeenCalled();

		// Allowed, and quiet, but the tick belongs to this computer's speakers.
		h.service.submitUtterance('open the right panel');
		await settle(h, operate);

		expect(playCommandSound).not.toHaveBeenCalled();
	});

	it('plays nothing with the setting off, and reads it at every command', async () => {
		let on = false;
		const { h, operate, playCommandSound } = soundHarness(undefined, {
			getCommandSounds: () => on,
		});
		await start(h);

		h.service.submitUtterance('next tab');
		await settle(h, operate);
		expect(playCommandSound).not.toHaveBeenCalled();

		on = true;
		h.service.submitUtterance('next tab');
		await settle(h, operate, 2);
		expect(playCommandSound).toHaveBeenCalledTimes(1);
	});
});

describe('VoiceSessionService spoken terminal runs', () => {
	const TYPED = { agentSessionId: 'agent-backend', tabId: 'term-1', tabName: 'Terminal 1' };

	function runHarness(mode: VoiceListenMode) {
		const operate = vi.fn<VoiceOperatorExecutor>(async (action) => ({
			ok: true,
			spoken:
				action.kind === 'terminal-input' && action.submit ? 'Running in Terminal 1.' : 'Typed.',
			terminal: TYPED,
		}));
		let terminalListener: ((processId: string, data: string) => void) | null = null;
		const stopWatching = vi.fn(() => {
			terminalListener = null;
		});
		const h = makeHarness({
			operate,
			getListenMode: () => mode,
			watchTerminalInput: (listener) => {
				terminalListener = listener;
				return stopWatching;
			},
		});
		const typeInTerminal = (processId: string, data: string) => terminalListener?.(processId, data);
		const spoken = () =>
			h.events
				.filter(
					(e): e is Extract<VoiceEvent, { type: 'speak-sentence' }> => e.type === 'speak-sentence'
				)
				.map((e) => e.text)
				.join(' ');
		return { h, operate, stopWatching, typeInTerminal, spoken };
	}

	it('runs a command said on push-to-talk straight away', async () => {
		const { h, operate } = runHarness('push-to-talk');
		await start(h);

		h.service.submitUtterance('run npm test in the terminal');
		await vi.waitFor(() => expect(operate).toHaveBeenCalled());

		expect(operate.mock.calls[0][0]).toEqual({
			kind: 'terminal-input',
			text: 'npm test',
			submit: true,
		});
	});

	it('types a command heard on an open microphone and runs it on "yes"', async () => {
		const { h, operate, spoken, stopWatching } = runHarness('hands-free');
		await start(h);

		h.service.submitUtterance('run npm test in the terminal');
		await vi.waitFor(() => expect(spoken()).toContain('Say yes to run it, or press Enter.'));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
		expect(operate.mock.calls[0][0]).toEqual({
			kind: 'terminal-input',
			text: 'npm test',
			submit: false,
		});

		h.service.submitUtterance('Yes.');
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
		// Enter only, into the terminal it was typed in, wherever the user is now.
		expect(operate.mock.calls[1][0]).toEqual({
			kind: 'terminal-input',
			text: '',
			submit: true,
			target: TYPED,
		});
		expect(stopWatching).toHaveBeenCalled();
		expect(h.brain.contexts).toHaveLength(0);
	});

	it('drops the question when Enter is pressed in that terminal', async () => {
		const { h, operate, spoken, stopWatching, typeInTerminal } = runHarness('wake-word');
		await start(h);

		h.service.submitUtterance('run npm test in the terminal');
		await vi.waitFor(() => expect(spoken()).toContain('Say yes to run it'));

		// The typed text itself, and another terminal, are not an answer.
		typeInTerminal('agent-backend-terminal-term-1', 'x');
		typeInTerminal('agent-backend-terminal-term-2', '\r');
		expect(stopWatching).not.toHaveBeenCalled();

		typeInTerminal('agent-backend-terminal-term-1', '\r');
		expect(stopWatching).toHaveBeenCalledTimes(1);

		// A later "yes" is just words now: no second run.
		h.service.submitUtterance('hey jarvis yes');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(operate).toHaveBeenCalledTimes(1);
	});

	it('leaves the command typed on "no"', async () => {
		const { h, operate, spoken } = runHarness('hands-free');
		await start(h);

		h.service.submitUtterance('run npm test in the terminal');
		await vi.waitFor(() => expect(spoken()).toContain('Say yes to run it'));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
		h.service.submitUtterance('never mind');
		await vi.waitFor(() => expect(spoken()).toContain('Left it typed.'));
		expect(operate).toHaveBeenCalledTimes(1);
	});
});

describe('VoiceSessionService Operator', () => {
	function operatorHarness(result?: Awaited<ReturnType<VoiceOperatorExecutor>>) {
		const operate = vi.fn<VoiceOperatorExecutor>(
			async () =>
				result ?? {
					ok: true,
					spoken: 'Backend, Auth.',
					landing: {
						agentSessionId: 'agent-backend',
						agentName: 'Backend',
						tabId: 'tab-1',
						tabName: 'Auth',
						action: 'focused',
					},
				}
		);
		return { h: makeHarness({ operate }), operate };
	}

	it('performs a spoken command in Conductor mode without waiting on the Brain', async () => {
		const { h, operate } = operatorHarness();
		await start(h);

		h.service.submitUtterance('go to the backend agent');
		await vi.waitFor(() => expect(h.types()).toContain('speak-start'));

		expect(operate).toHaveBeenCalledWith(
			{ kind: 'go-to', sessionId: 'agent-backend' },
			{ roster: makeRoster() }
		);
		expect(h.brain.contexts).toHaveLength(0);
		expect(h.executor).not.toHaveBeenCalled();
	});

	it('reports the landing as a dispatch that sent nothing', async () => {
		const { h } = operatorHarness();
		await start(h);

		h.service.submitUtterance('next unread');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		expect(h.events.find((e) => e.type === 'dispatch')).toMatchObject({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			tabName: 'Auth',
			action: 'focused',
			promptSent: false,
		});
	});

	describe('reading the tab it lands on', () => {
		const briefing: TabBriefing = {
			agentSessionId: 'agent-backend',
			agentName: 'Backend',
			tabId: 'tab-1',
			tabName: 'Auth',
			busy: false,
			opening: null,
			recent: [
				{ role: 'user', text: 'Fix the stale token check' },
				{ role: 'agent', text: AGENT_REPLY },
			],
			latestReply: AGENT_REPLY,
		};
		function spokenText(h: Harness): string {
			return h.events
				.filter(
					(e): e is Extract<VoiceEvent, { type: 'speak-sentence' }> => e.type === 'speak-sentence'
				)
				.map((e) => e.text)
				.join(' ');
		}

		it('says what the tab says after where it landed', async () => {
			const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
				ok: true,
				spoken: 'Backend, Auth.',
				landing: {
					agentSessionId: 'agent-backend',
					agentName: 'Backend',
					tabId: 'tab-1',
					tabName: 'Auth',
					action: 'focused',
				},
			}));
			const readTabBriefing = vi.fn(() => briefing);
			const h = makeHarness({ operate, readTabBriefing });
			await start(h);

			h.service.submitUtterance('next unread');
			await vi.waitFor(() => expect(h.types()).toContain('speak-end'));

			expect(readTabBriefing).toHaveBeenCalledWith({
				agentSessionId: 'agent-backend',
				tabId: 'tab-1',
			});
			// The landing line, then the reply rewritten for the ear, and no offer of
			// detail nothing could answer.
			expect(spokenText(h)).toBe(`Backend, Auth. ${h.brain.spoken}`);
		});

		it('reads nothing for a tab it just created', async () => {
			const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
				ok: true,
				spoken: 'New tab on Backend.',
				landing: {
					agentSessionId: 'agent-backend',
					agentName: 'Backend',
					tabId: 'tab-9',
					action: 'created',
				},
			}));
			const readTabBriefing = vi.fn(() => briefing);
			const h = makeHarness({ operate, readTabBriefing });
			await start(h);

			h.service.submitUtterance('new tab');
			await vi.waitFor(() => expect(h.types()).toContain('speak-end'));
			expect(spokenText(h)).toBe('New tab on Backend.');
		});

		it('hands the tab it landed on to the next routing turn, read fresh', async () => {
			const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
				ok: true,
				spoken: 'Backend, Auth.',
				landing: {
					agentSessionId: 'agent-backend',
					agentName: 'Backend',
					tabId: 'tab-1',
					tabName: 'Auth',
					action: 'recalled',
				},
			}));
			const readTabBriefing = vi.fn(() => briefing);
			const h = makeHarness({ operate, readTabBriefing });
			await start(h);

			h.service.submitUtterance('next unread');
			await vi.waitFor(() => expect(h.types()).toContain('speak-end'));
			const readsAtLanding = readTabBriefing.mock.calls.length;

			h.service.submitUtterance('what is going on with the token check here');
			await vi.waitFor(() => expect(h.brain.contexts).toHaveLength(1));
			expect(h.brain.contexts[0].frontTab).toEqual(briefing);
			expect(readTabBriefing.mock.calls.length).toBeGreaterThan(readsAtLanding);
		});
	});

	it('says so when there is nowhere to go, and emits no landing', async () => {
		const { h } = operatorHarness({ ok: false, spoken: 'Nothing unread.' });
		await start(h);

		h.service.submitUtterance('next unread');
		await vi.waitFor(() => expect(h.types()).toContain('speak-start'));

		expect(h.types()).not.toContain('dispatch');
	});

	it('sends the words on in an agent session with commands in every mode off', async () => {
		const operate = vi.fn<VoiceOperatorExecutor>(async () => ({ ok: true, spoken: 'Backend.' }));
		const h = makeHarness({ operate, getCommandsInEveryMode: () => false });
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'hotkey',
		});

		h.service.submitUtterance('go to the backend agent');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(operate).not.toHaveBeenCalled();
	});

	it('leaves a compound request to the Brain', async () => {
		const { h, operate } = operatorHarness();
		await start(h);

		h.service.submitUtterance('go to backend and tell it to run the tests');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(operate).not.toHaveBeenCalled();
		expect(h.brain.contexts).toHaveLength(1);
	});

	it('executes a paraphrased interface request instead of sending chat', async () => {
		const { h, operate } = operatorHarness();
		h.brain.decision = {
			target: 'conductor',
			tabAction: 'current',
			prompt: 'next unread',
			confidence: 0.9,
			intent: 'operate',
			reply: 'I can help with that.',
		};
		await start(h);
		h.service.submitUtterance('Take me to whatever needs me next');
		await vi.waitFor(() => expect(operate).toHaveBeenCalled());
		expect(operate).toHaveBeenCalledWith(
			{ kind: 'navigate', request: { action: 'unread', direction: 'next' } },
			{ roster: makeRoster() }
		);
		expect(h.executor).not.toHaveBeenCalled();
	});

	describe('a request about Maestro that no command covers', () => {
		const REARRANGE: RouteDecision = {
			target: 'conductor',
			tabAction: 'current',
			prompt: 'rearrange every window',
			confidence: 0.9,
			intent: 'operate',
		};

		it('goes whole to the agent chosen for it, in a tab of its own', async () => {
			const operate = vi.fn<VoiceOperatorExecutor>();
			const h = makeHarness({ operate, getHandoffAgentSessionId: () => 'agent-backend' });
			h.brain.decision = REARRANGE;
			await start(h);
			h.service.submitUtterance('Rearrange my workspace and star the busy tabs');
			await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

			expect(h.executor.mock.calls[0][0]).toMatchObject({
				target: { sessionId: 'agent-backend' },
				tabAction: 'new',
				prompt: expect.stringContaining('Rearrange my workspace and star the busy tabs'),
			});
			expect(operate).not.toHaveBeenCalled();
		});

		it('shares one tab with the request before it, unless that tab is working', async () => {
			let busy = false;
			const h = makeHarness({
				operate: vi.fn<VoiceOperatorExecutor>(),
				getHandoffAgentSessionId: () => 'agent-backend',
				isDispatchTargetBusy: () => busy,
			});
			h.brain.decision = REARRANGE;
			await start(h);
			const ask = async (text: string, nth: number) => {
				h.service.submitUtterance(text);
				await vi.waitFor(() => expect(h.executor).toHaveBeenCalledTimes(nth));
				await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
				return h.executor.mock.calls[nth - 1][0] as RouteDecision;
			};

			await ask('Rearrange my workspace', 1);
			const second = await ask('Now do the same for the others', 2);
			expect(second).toMatchObject({ tabAction: 'recall', tabId: 'tab-1' });
			expect(second.prompt).toContain('"Rearrange my workspace"');

			busy = true;
			expect(await ask('And star the busy ones', 3)).toMatchObject({ tabAction: 'new' });
		});

		it.each([
			['none is chosen', null],
			['the one chosen is gone', 'agent-gone'],
		])('is refused by name when %s, and sent to nobody', async (_why, id) => {
			const operate = vi.fn<VoiceOperatorExecutor>();
			const h = makeHarness({ operate, getHandoffAgentSessionId: () => id });
			h.brain.decision = REARRANGE;
			await start(h);
			h.service.submitUtterance('Rearrange my workspace');
			await vi.waitFor(() => expect(h.types()).toContain('speak-start'));

			const said = h.events.flatMap((e) => (e.type === 'speak-sentence' ? [e.text] : []));
			expect(OPERATOR_NO_HANDOFF_AGENT).toContain(said[0]);
			expect(h.executor).not.toHaveBeenCalled();
		});
	});

	it('asks many agents only after a yes, and never asks the Brain', async () => {
		const members = [{ id: 'agent-backend', name: 'Backend' }];
		const operate = vi.fn<VoiceOperatorExecutor>(async (action) =>
			action.kind === 'ask-agents' && !action.members
				? { ok: false, spoken: 'Say yes to ask them.', confirm: { ...action, members } }
				: { ok: true, spoken: 'Asked 1 agent.', answer: true }
		);
		const h = makeHarness({ operate });
		await start(h);
		h.service.submitUtterance('Ask every agent with work trees to clean up the finished ones.');
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		h.service.submitUtterance('Okay.');
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
		expect(operate.mock.calls[1][0]).toEqual({
			kind: 'ask-agents',
			audience: { state: 'worktrees' },
			prompt: 'Clean up the finished ones.',
			members,
		});
		expect(h.brain.contexts).toHaveLength(0);
		expect(h.executor).not.toHaveBeenCalled();
	});

	it('lands on what a navigate decision names, and sends nothing to it', async () => {
		const { h, operate } = operatorHarness();
		h.brain.decision = {
			target: { sessionId: 'agent-backend' },
			tabAction: 'recall',
			tabId: 'tab-1',
			prompt: 'back to the conversation about auth',
			confidence: 0.9,
			intent: 'navigate',
		};
		await start(h);

		h.service.submitUtterance('back to the conversation about auth');
		await vi.waitFor(() => expect(operate).toHaveBeenCalled());

		expect(operate).toHaveBeenCalledWith(
			{ kind: 'go-to', sessionId: 'agent-backend', tabId: 'tab-1' },
			{ roster: makeRoster() }
		);
		expect(h.executor).not.toHaveBeenCalled();
	});

	it('fails the turn by name when the move cannot be made', async () => {
		const { h, operate } = operatorHarness();
		operate.mockRejectedValueOnce(new VoiceDispatchError('The tab is gone'));
		await start(h);

		h.service.submitUtterance('go to backend');
		await vi.waitFor(() => expect(h.types()).toContain('session-error'));

		expect(h.events.find((e) => e.type === 'session-error')).toMatchObject({
			code: 'dispatch-failed',
			message: 'The tab is gone',
		});
	});

	describe('everything the interface can do, said loosely', () => {
		const PALETTE: PaletteCommandInfo[] = [
			{ id: 'gitDiff', label: 'Git: View Diff' },
			{ id: 'closeAllTabs', label: 'Close All Tabs' },
		];
		/** An executor whose result is on screen: flashed, never spoken. */
		function quietHarness() {
			const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
				ok: true,
				spoken: 'Done',
				quiet: true,
			}));
			const h = makeHarness({ operate, getPaletteCommands: async () => PALETTE });
			return { h, operate };
		}
		function spoken(h: Harness): string {
			return h.events
				.filter(
					(e): e is Extract<VoiceEvent, { type: 'speak-sentence' }> => e.type === 'speak-sentence'
				)
				.map((e) => e.text)
				.join(' ');
		}

		it('runs a loosely worded command with no Brain, and gives the floor back without speaking', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('Collapse the left panel.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalled());
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			expect(operate.mock.calls[0][0]).toEqual({ kind: 'panel', side: 'left', mode: 'close' });
			expect(h.brain.contexts).toHaveLength(0);
			expect(h.executor).not.toHaveBeenCalled();
			// The screen showed it. Saying it too would hold the next command off.
			expect(h.types()).not.toContain('speak-start');
		});

		it('runs a command palette row by the name a person calls it', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('show me the git diff');
			await vi.waitFor(() => expect(operate).toHaveBeenCalled());

			expect(operate.mock.calls[0][0]).toEqual({
				kind: 'run-command',
				id: 'gitDiff',
				label: 'Git: View Diff',
			});
			expect(h.brain.contexts).toHaveLength(0);
		});

		it('runs several commands said in one breath, in order', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('collapse the left panel and then open the right panel');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			expect(operate.mock.calls.map(([action]) => action)).toEqual([
				{ kind: 'panel', side: 'left', mode: 'close' },
				{ kind: 'panel', side: 'right', mode: 'open' },
			]);
		});

		it('says every answer when several questions are asked in one breath', async () => {
			const answers = ['3 unread tabs, on Backend.', '1 working agent: Backend.'];
			const operate = vi
				.fn<VoiceOperatorExecutor>()
				.mockResolvedValueOnce({ ok: true, spoken: answers[0], answer: true })
				.mockResolvedValueOnce({ ok: true, spoken: answers[1], answer: true });
			const h = makeHarness({ operate, getPaletteCommands: async () => PALETTE });
			await start(h);

			h.service.submitUtterance('how many unread tabs do I have and how many agents are working');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			expect(spoken(h)).toBe(answers.join(' '));
			expect(h.executor).not.toHaveBeenCalled();
		});

		it('repeats the last walk on "again"', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('Next tab.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			h.service.submitUtterance('Again.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			const walk = { kind: 'navigate', request: { action: 'tab', direction: 'next' } };
			expect(operate.mock.calls.map(([action]) => action)).toEqual([walk, walk]);
			expect(h.brain.contexts).toHaveLength(0);
		});

		it('repeats nothing on "again" after a command that is not safe to repeat', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('Close this tab.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			// Not a command: the words go on to the Brain as ordinary speech.
			h.service.submitUtterance('Again.');
			await vi.waitFor(() => expect(h.brain.contexts).toHaveLength(1));

			expect(operate).toHaveBeenCalledTimes(1);
			expect(operate.mock.calls[0][0]).toEqual({ kind: 'close-tab' });
		});

		it('forgets the last walk when the mode changes', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('Next tab.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
			expect(h.service.setScope({ kind: 'agent', sessionId: 'agent-backend' })).toBe(true);

			h.service.submitUtterance('Again.');
			await vi.waitFor(() => expect(h.brain.contexts).toHaveLength(1));
			expect(operate).toHaveBeenCalledTimes(1);
		});

		it('keeps the last walk when the walk itself re-binds the session in the same mode', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('Next tab.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
			// A surface that follows focus re-binds after the walk lands.
			expect(h.service.setScope({ kind: 'conductor' })).toBe(true);

			h.service.submitUtterance('Again.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
			expect(h.brain.contexts).toHaveLength(0);
		});

		it('forgets the last walk once a request has gone to an agent', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('Next tab.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			h.service.submitUtterance('tell backend to run the tests');
			await vi.waitFor(() => expect(h.executor).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

			// About the request now, not the walk before it: the Brain's to read.
			h.service.submitUtterance('Again.');
			await vi.waitFor(() => expect(h.brain.contexts).toHaveLength(2));
			expect(operate).toHaveBeenCalledTimes(1);
		});

		it('ends a sequence at the first step that fails', async () => {
			const { h, operate } = quietHarness();
			operate.mockResolvedValueOnce({ ok: false, spoken: 'Nothing is open to close.' });
			await start(h);

			h.service.submitUtterance('close that and open the right panel');
			await vi.waitFor(() => expect(spoken(h)).toContain('Nothing is open to close.'));

			expect(operate).toHaveBeenCalledTimes(1);
		});

		it('asks before a command that removes something, and runs it only on "yes"', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('close all tabs');
			await vi.waitFor(() => expect(spoken(h)).toContain('Close All Tabs. Say yes to confirm.'));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
			expect(operate).not.toHaveBeenCalled();

			h.service.submitUtterance('Yes.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
			expect(operate.mock.calls[0][0]).toMatchObject({ kind: 'run-command', id: 'closeAllTabs' });
		});

		it('does not take the command said again as the confirmation', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('close all tabs');
			await vi.waitFor(() => expect(spoken(h)).toContain('Say yes to confirm.'));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			// A recogniser that misheard once can mishear twice: only "yes" confirms.
			h.service.submitUtterance('close all tabs');
			await vi.waitFor(() => expect(h.types().filter((t) => t === 'speak-end')).toHaveLength(2));
			expect(operate).not.toHaveBeenCalled();
		});

		it('drops the command on "no"', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('close all tabs');
			await vi.waitFor(() => expect(spoken(h)).toContain('Say yes to confirm.'));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			h.service.submitUtterance('no');
			await vi.waitFor(() => expect(spoken(h)).toContain(OPERATOR_QUESTION_DROPPED));
			expect(operate).not.toHaveBeenCalled();
			expect(h.executor).not.toHaveBeenCalled();
		});

		it('says there is no such control instead of sending an interface order to an agent', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('collapse the foo panel');
			await vi.waitFor(() => expect(spoken(h)).toContain(OPERATOR_NO_CONTROL));

			expect(operate).not.toHaveBeenCalled();
			expect(h.executor).not.toHaveBeenCalled();
		});

		it('resolves the control a Brain names against the palette', async () => {
			const { h, operate } = quietHarness();
			h.brain.decision = {
				target: 'conductor',
				tabAction: 'current',
				prompt: 'Git: View Diff',
				confidence: 0.9,
				intent: 'operate',
			};
			await start(h);

			h.service.submitUtterance('what did I touch since this morning');
			await vi.waitFor(() => expect(spoken(h)).toContain('Say yes to confirm.'));
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
			// A model's guess at a palette row runs only after the user says yes.
			expect(operate).not.toHaveBeenCalled();

			h.service.submitUtterance('Yes.');
			await vi.waitFor(() => expect(operate).toHaveBeenCalled());

			expect(operate.mock.calls[0][0]).toMatchObject({ kind: 'run-command', id: 'gitDiff' });
			expect(h.executor).not.toHaveBeenCalled();
		});

		it('refuses a model guess that names several palette steps at once', async () => {
			const { h, operate } = quietHarness();
			h.brain.decision = {
				target: 'conductor',
				tabAction: 'current',
				prompt: 'collapse the left panel and then Git: View Diff',
				confidence: 0.9,
				intent: 'operate',
			};
			await start(h);

			h.service.submitUtterance('sort out my screen');
			await vi.waitFor(() => expect(spoken(h)).toContain(OPERATOR_MODEL_MULTI_REFUSAL));
			expect(operate).not.toHaveBeenCalled();
		});

		it('refuses a paired device the palette, browse and file actions the microphone may take', async () => {
			const { h, operate } = quietHarness();
			await h.service.startSession({
				scope: { kind: 'conductor' },
				source: 'hotkey',
				origin: { kind: 'remote', deviceId: 'phone-1', deviceName: 'Phone' },
			});
			h.events.length = 0;
			takeEdges();

			h.service.submitUtterance('Git: View Diff');
			await vi.waitFor(() => expect(spoken(h)).toContain(OPERATOR_REMOTE_REFUSAL));
			expect(operate).not.toHaveBeenCalled();
		});

		it('refuses a paired device typing into a box on this computer', async () => {
			const { h, operate } = quietHarness();
			await h.service.startSession({
				scope: { kind: 'conductor' },
				source: 'hotkey',
				origin: { kind: 'remote', deviceId: 'phone-1', deviceName: 'Phone' },
			});
			h.events.length = 0;
			takeEdges();

			h.service.submitUtterance('type hello there into the input');
			await vi.waitFor(() => expect(spoken(h)).toContain(OPERATOR_REMOTE_REFUSAL));
			expect(operate).not.toHaveBeenCalled();
		});

		it.each([
			['a terminal command', 'run git status in the terminal'],
			['a web address in a new tab', 'open github.com in a new tab'],
		])('refuses a paired device %s', async (_what, utterance) => {
			const { h, operate } = quietHarness();
			await h.service.startSession({
				scope: { kind: 'conductor' },
				source: 'hotkey',
				origin: { kind: 'remote', deviceId: 'phone-1', deviceName: 'Phone' },
			});
			h.events.length = 0;
			takeEdges();

			h.service.submitUtterance(utterance);
			await vi.waitFor(() => expect(spoken(h)).toContain(OPERATOR_REMOTE_REFUSAL));
			expect(operate).not.toHaveBeenCalled();
		});

		it('types into a box when the microphone is this computer', async () => {
			const { h, operate } = quietHarness();
			await start(h);

			h.service.submitUtterance('type hello there into the input');
			await vi.waitFor(() => expect(operate).toHaveBeenCalled());
			expect(operate.mock.calls[0][0]).toEqual({ kind: 'composer-input', text: 'hello there' });
		});

		it('still drives agents, tabs and panels when the window never answers with its palette', async () => {
			const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
				ok: true,
				spoken: 'Done',
				quiet: true,
			}));
			const h = makeHarness({ operate, getPaletteCommands: async () => null });
			await start(h);

			h.service.submitUtterance('open the right panel');
			await vi.waitFor(() => expect(operate).toHaveBeenCalled());
			expect(operate.mock.calls[0][0]).toEqual({ kind: 'panel', side: 'right', mode: 'open' });
		});
	});

	it('routes a command through the Brain when the session has no Operator', async () => {
		const h = makeHarness();
		await start(h);

		h.service.submitUtterance('go to backend');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(h.brain.contexts).toHaveLength(1);
	});
});

describe('VoiceSessionService listen modes', () => {
	/**
	 * A session that hears a room (so the gate applies), with an Operator so a
	 * request ends quickly and the floor comes back, and a listen mode stored
	 * where `setListenMode` writes it, as Settings does in the app.
	 */
	function modeHarness(initial: VoiceListenMode = 'hands-free') {
		let mode = initial;
		const persistListenMode = vi.fn((next: VoiceListenMode) => {
			mode = next;
		});
		const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
			ok: false,
			spoken: 'Nothing unread.',
		}));
		const h = makeHarness({
			operate,
			getUtteranceComposerConfig: () => ({ settleMs: 0 }),
			getListenMode: () => mode,
			persistListenMode,
			getWakePhrase: () => 'Hey Jarvis',
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		const final = (text: string) => h.stt.callbacks?.onFinal(text, 0.9);
		const lastListenMode = () => {
			const event = [...h.events].reverse().find((e) => e.type === 'listen-mode');
			return event?.type === 'listen-mode' ? event : null;
		};
		return { h, operate, persistListenMode, final, lastListenMode };
	}

	it('announces the mode and the phrase when the session opens', async () => {
		const { h } = modeHarness('wake-word');
		await h.service.startSession({ scope: { kind: 'conductor' }, source: 'hotkey' });

		// The first request of a session needs no phrase: starting it was the ask.
		expect(h.events.find((e) => e.type === 'listen-mode')).toMatchObject({
			mode: 'wake-word',
			awake: true,
			wakePhrase: 'Hey Jarvis',
		});
		expect(h.service.getSnapshot()).toMatchObject({ listenMode: 'wake-word', awake: true });
	});

	it('takes one request, then ignores speech until the phrase', async () => {
		const { h, operate, final, lastListenMode } = modeHarness('wake-word');
		await start(h);

		final('next unread');
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
		expect(lastListenMode()).toMatchObject({ mode: 'wake-word', awake: false });

		// A conversation in the room: heard, not taken down. Only what this
		// sentence emits counts; the first request's own transcript is history.
		h.events.length = 0;
		final('next unread');
		expect(h.types()).not.toContain('final-transcript');
		await Promise.resolve();
		expect(operate).toHaveBeenCalledTimes(1);

		final('Hey Jarvis, next unread');
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(2));
		expect(operate.mock.calls[1][0]).toEqual({
			kind: 'navigate',
			request: { action: 'unread', direction: 'next' },
		});
	});

	it('tells the recogniser which words it did not take, and when a sentence was dropped', async () => {
		const { h, final } = modeHarness('hands-free');
		const discard = vi.fn();
		Object.assign(h.stt, { discard });
		await start(h);

		h.service.setListenMode('wake-word');
		expect(final('a talk across the room')).toBe(false);
		expect(final('Hey Jarvis')).not.toBe(false);

		// A release sends what was said, so its audio has to stay.
		h.service.setListening(false, { send: true });
		expect(discard).not.toHaveBeenCalled();
		h.service.setListening(true);
		h.service.setListening(false);
		expect(discard).toHaveBeenCalledWith('all');
	});

	it('wakes on the phrase alone and takes the next thing said', async () => {
		const { h, operate, final, lastListenMode } = modeHarness('hands-free');
		await start(h);
		h.service.setListenMode('wake-word');
		expect(h.service.getSnapshot().awake).toBe(false);

		final('hey jarvis');
		expect(lastListenMode()).toMatchObject({ awake: true });
		expect(operate).not.toHaveBeenCalled();

		final('next unread');
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
	});

	it('goes back to sleep when nothing follows the phrase', async () => {
		vi.useFakeTimers();
		try {
			const { h, final, lastListenMode } = modeHarness('hands-free');
			await start(h);
			h.service.setListenMode('wake-word');
			final('hey jarvis');
			expect(h.service.getSnapshot().awake).toBe(true);

			vi.advanceTimersByTime(WAKE_LISTEN_WINDOW_MS);

			expect(h.service.getSnapshot().awake).toBe(false);
			expect(lastListenMode()).toMatchObject({ awake: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it('never lets the room cut a reply off while asleep, and a press still wakes it', async () => {
		const { h } = modeHarness('hands-free');
		await start(h);
		h.service.setListenMode('wake-word');

		expect(h.service.acceptsVoiceBargeIn()).toBe(false);

		h.service.setListening(true);
		expect(h.service.acceptsVoiceBargeIn()).toBe(true);
		expect(h.service.getSnapshot().awake).toBe(true);
	});

	it('takes the phrase off the front in open mic too', async () => {
		const { h, operate, final } = modeHarness('hands-free');
		await start(h);

		final('Hey Jarvis, next unread');
		await vi.waitFor(() => expect(operate).toHaveBeenCalledTimes(1));
		expect(operate.mock.calls[0][0]).toEqual({
			kind: 'navigate',
			request: { action: 'unread', direction: 'next' },
		});
	});

	it('switches by voice in any scope, stores it, and says so', async () => {
		const { h, persistListenMode, final } = modeHarness('hands-free');
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'hotkey',
		});

		final('switch to wake word mode');
		await vi.waitFor(() => expect(h.types()).toContain('speak-start'));

		expect(persistListenMode).toHaveBeenCalledWith('wake-word');
		// Not a prompt for the agent the session is bound to.
		expect(h.executor).not.toHaveBeenCalled();
		expect(h.service.getSnapshot()).toMatchObject({ listenMode: 'wake-word', awake: false });
	});

	it('shuts the microphone for push-to-talk and opens it again on the way out', async () => {
		const { h } = modeHarness('hands-free');
		await start(h);

		h.service.setListenMode('push-to-talk');
		expect(h.service.isListenPaused()).toBe(true);

		h.service.setListenMode('hands-free');
		expect(h.service.isListenPaused()).toBe(false);
	});

	it('stores a mode picked with no session, and reports it was not applied', () => {
		const { h, persistListenMode } = modeHarness('hands-free');

		expect(h.service.setListenMode('wake-word')).toBe(false);
		expect(persistListenMode).toHaveBeenCalledWith('wake-word');
		expect(h.types()).not.toContain('listen-mode');
	});
});

describe('VoiceSessionService bound to Quick Chat', () => {
	async function startQuickChat(h: Harness): Promise<void> {
		await h.service.startSession({ scope: { kind: 'quick-chat' }, source: 'client-button' });
		h.events.length = 0;
	}

	it('sends the words whole, without asking the Brain, and names no agent', async () => {
		const h = makeHarness();
		await startQuickChat(h);

		h.service.submitUtterance('ask the frontend agent what day it is');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		expect(h.brain.contexts).toHaveLength(0);
		const [decision, context] = h.executor.mock.calls[0] as [RouteDecision, { scope: unknown }];
		expect(decision).toEqual({
			target: 'conductor',
			tabAction: 'current',
			prompt: 'ask the frontend agent what day it is',
			confidence: 1,
		});
		// The executor reads the SCOPE to know the turn is Quick Chat's.
		expect(context.scope).toEqual({ kind: 'quick-chat' });
		const routed = h.events.find((event) => event.type === 'route-decision');
		expect(routed).toMatchObject({ brainProviderId: 'quick-chat-scope' });
	});

	it('sends "no, the other one" as a message: there was no routing to correct', async () => {
		const h = makeHarness();
		await startQuickChat(h);

		h.service.submitUtterance('what day is today');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.service.submitUtterance('no, the other one');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalledTimes(2));

		expect(h.types()).not.toContain('route-correction');
		const [decision] = h.executor.mock.calls[1] as [RouteDecision];
		expect(decision.prompt).toBe('no, the other one');
		await h.service.stopSession('user');
	});

	it('cannot be re-bound: the mode switch does not apply', async () => {
		const h = makeHarness();
		await startQuickChat(h);

		expect(h.service.setScope({ kind: 'conductor' })).toBe(false);
		expect(h.service.setScope({ kind: 'agent', sessionId: 'agent-backend' })).toBe(false);
		expect(h.service.setScope({ kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' })).toBe(
			false
		);

		expect(h.types()).not.toContain('scope-change');
		expect(h.service.getSnapshot().scope).toEqual({ kind: 'quick-chat' });
	});

	it('cannot be switched INTO from another session', async () => {
		const h = makeHarness();
		await start(h);

		expect(h.service.setScope({ kind: 'quick-chat' })).toBe(false);

		expect(h.types()).not.toContain('scope-change');
		expect(h.service.getSnapshot().scope).toEqual({ kind: 'conductor' });
	});

	describe('the send countdown', () => {
		/** A recogniser that listens to a room, which is what holds a sentence. */
		function roomHarness() {
			const h = makeHarness({ getUtteranceComposerConfig: () => ({ settleMs: 40 }) });
			(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
			return h;
		}
		const callbacks = (h: Harness) =>
			h.stt.callbacks as {
				onFinal: (t: string, c: number) => void;
				onPartial: (t: string, s: number) => void;
			};
		const lastPartial = (h: Harness) => {
			const partial = h.events.filter((e) => e.type === 'partial-transcript').at(-1);
			return partial?.type === 'partial-transcript' ? partial : undefined;
		};

		it('holds a sentence for the Quick Chat countdown, not the shorter base wait', async () => {
			const h = roomHarness();
			await startQuickChat(h);

			callbacks(h).onFinal('what day is it', 0.9);

			expect(lastPartial(h)?.held?.settlesInMs).toBe(QUICK_CHAT_SEND_COUNTDOWN_MS);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(h.executor).not.toHaveBeenCalled();
			await h.service.stopSession('user');
		});

		it('stops the countdown on a sound and starts it over once it is quiet', async () => {
			const h = roomHarness();
			await startQuickChat(h);

			callbacks(h).onFinal('what day is it', 0.9);
			h.service.noteSpeechStart();
			// The HUD stops counting: a live partial carries no hold.
			expect(lastPartial(h)?.held).toBeUndefined();

			h.service.noteSpeechEnd('silence');
			expect(lastPartial(h)?.held?.settlesInMs).toBe(QUICK_CHAT_SEND_COUNTDOWN_MS);
			await h.service.stopSession('user');
		});

		it('shows the words already held ahead of the ones being heard', async () => {
			// Alone, the new fragment replaced the held sentence on screen.
			const h = roomHarness();
			await startQuickChat(h);

			callbacks(h).onFinal('what day is it', 0.9);
			callbacks(h).onPartial('and the weather', 0.5);

			expect(lastPartial(h)?.text).toBe('what day is it and the weather');
			await h.service.stopSession('user');
		});
	});
});

describe('VoiceSessionService lifecycle', () => {
	let h: Harness;

	beforeEach(() => {
		h = makeHarness();
	});

	it('starts idle with no session', () => {
		const snapshot = h.service.getSnapshot();
		expect(snapshot.state).toBe('idle');
		expect(snapshot.sessionId).toBeNull();
		expect(snapshot.providerIds).toEqual({ stt: 'fake-stt', tts: 'fake-tts', brain: 'fake-brain' });
	});

	it('wakes into listening and announces the provider', async () => {
		const snapshot = await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'wake-word',
		});

		expect(snapshot.state).toBe('listening');
		expect(snapshot.sessionId).toBeTruthy();
		expect(h.stt.started).toBe(true);
		expect(h.types()).toEqual(['wake', 'listen-start', 'listen-mode', 'agent-roster']);

		const listenStart = h.events[1];
		expect(listenStart.type === 'listen-start' && listenStart.sttProviderId).toBe('fake-stt');
	});

	/**
	 * Conversational mode: the Conductor answers instead of dispatching, until a
	 * doable thing has been described. Off by default, because it changes what a
	 * spoken sentence means.
	 */
	describe('talking it through before dispatching', () => {
		function chatHarness() {
			return makeHarness({ getConversationalMode: () => true });
		}

		it('speaks a reply and touches no agent', async () => {
			const chat = chatHarness();
			chat.brain.decision = {
				target: 'conductor',
				tabAction: 'current',
				prompt: '',
				confidence: 0.3,
				reply: 'Is that failing on every load, or only the second?',
			};
			await start(chat);

			chat.service.submitUtterance('the token refresh keeps breaking');
			await vi.waitFor(() => expect(chat.types()).toContain('speak-start'));

			expect(chat.executor).not.toHaveBeenCalled();
			expect(chat.types()).not.toContain('dispatch');
		});

		it('hands the floor straight back, so the exchange continues', async () => {
			const chat = chatHarness();
			chat.brain.decision = {
				target: 'conductor',
				tabAction: 'current',
				prompt: '',
				confidence: 0.3,
				reply: 'Which repository is that in?',
			};
			await start(chat);

			chat.service.submitUtterance('something is wrong with auth');
			await vi.waitFor(() => expect(chat.service.getState()).toBe('listening'));

			expect(chat.service.getState()).toBe('listening');
		});

		it('shows the Brain what has already been said', async () => {
			// Without the history the second sentence is routed on its own, which is
			// how a two-word answer becomes a tab called "the second one".
			const chat = chatHarness();
			chat.brain.decision = {
				target: 'conductor',
				tabAction: 'current',
				prompt: '',
				confidence: 0.3,
				reply: 'Every load, or the second?',
			};
			await start(chat);

			chat.service.submitUtterance('the refresh keeps failing');
			await vi.waitFor(() => expect(chat.service.getState()).toBe('listening'));
			chat.service.submitUtterance('the second one');
			await vi.waitFor(() => expect(chat.brain.contexts.length).toBeGreaterThan(1));

			const latest = chat.brain.contexts[chat.brain.contexts.length - 1];
			expect(latest.conversational).toBe(true);
			expect(latest.conversation?.map((turn) => turn.text)).toEqual([
				'the refresh keeps failing',
				'Every load, or the second?',
				'the second one',
			]);
		});

		it('dispatches once the Brain stops replying', async () => {
			const chat = chatHarness();
			chat.brain.decision = {
				target: 'conductor',
				tabAction: 'current',
				prompt: '',
				confidence: 0.3,
				reply: 'Which part is failing?',
			};
			await start(chat);
			chat.service.submitUtterance('auth is broken');
			await vi.waitFor(() => expect(chat.service.getState()).toBe('listening'));

			// The Brain decides there is a task now.
			chat.brain.decision = {
				target: 'conductor',
				tabAction: 'current',
				prompt: 'Fix the token refresh on the second load.',
				confidence: 0.9,
			};
			chat.service.submitUtterance('the token refresh on the second load');
			await vi.waitFor(() => expect(chat.types()).toContain('dispatch'));

			expect(chat.executor).toHaveBeenCalledTimes(1);
		});

		it('forgets the discussion once it has been sent', async () => {
			// Otherwise the next request arrives wearing the last one's context.
			const chat = chatHarness();
			await start(chat);

			chat.service.submitUtterance('run the tests');
			await vi.waitFor(() => expect(chat.types()).toContain('dispatch'));
			chat.service.submitUtterance('now the other thing');
			await vi.waitFor(() => expect(chat.brain.contexts.length).toBeGreaterThan(1));

			const latest = chat.brain.contexts[chat.brain.contexts.length - 1];
			expect(latest.conversation?.map((turn) => turn.text)).toEqual(['now the other thing']);
		});

		it('routes every utterance when the mode is off', async () => {
			// The shipped default, and the behaviour anyone already using voice has.
			await start(h);

			h.service.submitUtterance('run the tests');
			await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

			expect(h.executor).toHaveBeenCalledTimes(1);
			expect(h.brain.contexts[0].conversational).toBe(false);
			expect(h.brain.contexts[0].conversation).toBeUndefined();
		});
	});

	/**
	 * A pause mid-sentence is not the end of a request. Before the composer, the
	 * 700 ms endpoint in `audio/vad.ts` turned one thought into two dispatches and
	 * the agent answered half a sentence.
	 */
	describe('assembling one thought from several fragments', () => {
		/** A recogniser that listens to a room, which is what triggers composing. */
		function listeningHarness(settleMs: number) {
			const h = makeHarness({ getUtteranceComposerConfig: () => ({ settleMs }) });
			(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
			return h;
		}

		/** A recogniser final, bypassing the fake provider's own partial timing. */
		function final(h: Harness, text: string) {
			(h.stt.callbacks as { onFinal: (t: string, c: number) => void }).onFinal(text, 0.9);
		}

		it('dispatches ONE request for a sentence said in two halves', async () => {
			const h2 = listeningHarness(40);
			await start(h2);

			final(h2, 'look at the auth module');
			final(h2, 'and say why the refresh is failing');
			await vi.waitFor(() => expect(h2.types()).toContain('dispatch'));

			expect(h2.executor).toHaveBeenCalledTimes(1);
			const finals = h2.events.filter((e) => e.type === 'final-transcript');
			expect(finals).toHaveLength(1);
			expect(finals[0].type === 'final-transcript' && finals[0].text).toBe(
				'look at the auth module and say why the refresh is failing'
			);
		});

		it('leaves a text-in provider alone, since its utterance was already whole', async () => {
			// `FakeStt` is text-in. Someone who typed a message and pressed send has
			// delimited it themselves; holding it would be latency for nothing.
			await start(h);

			h.service.submitUtterance('do the thing');
			await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

			expect(h.executor).toHaveBeenCalledTimes(1);
		});

		it('sends on a release without waiting out the hold', async () => {
			// Letting go of a push-to-talk key. The recogniser flush is a separate
			// call; without `endUtteranceNow` the resulting final would be buffered
			// and sit out a settle window the user already answered.
			const h2 = listeningHarness(30_000);
			await start(h2);

			final(h2, 'fix the auth bug');
			h2.service.endUtteranceNow();
			await vi.waitFor(() => expect(h2.types()).toContain('dispatch'));

			expect(h2.executor).toHaveBeenCalledTimes(1);
		});

		it('drops a half-collected thought when the floor closes', async () => {
			// Otherwise it settles into a session nobody is in.
			const h2 = listeningHarness(10_000);
			await start(h2);

			final(h2, 'half a sentence');
			await h2.service.stopSession('user');
			await new Promise((resolve) => setTimeout(resolve, 30));

			expect(h2.executor).not.toHaveBeenCalled();
		});
	});

	/**
	 * A recogniser that hears but does not transcribe (the microphone check) is a
	 * meter, not a voice. Routing its measurement onward sent live agents prompts
	 * like "Echo utterance 4: 1.5s of speech." and billed the user for the reply.
	 */
	describe('a diagnostic recogniser', () => {
		function deafHarness() {
			const h = makeHarness();
			// Same object the service holds, so the flag is read at turn time.
			(h.stt as unknown as { transcribesSpeech: boolean }).transcribesSpeech = false;
			return h;
		}

		it('shows the transcript but never dispatches it to an agent', async () => {
			const deaf = deafHarness();
			await start(deaf);

			deaf.service.submitUtterance('Echo utterance 1: 1.5s of speech.');
			// Waiting for the FLOOR TO REOPEN, not for the transcript: the transcript
			// is emitted before routing would happen, so asserting on it would pass
			// even with the guard removed. Reopening is the end of the whole turn.
			await vi.waitFor(() => expect(deaf.service.getState()).toBe('listening'));

			// The user still sees proof the microphone works...
			expect(deaf.types()).toContain('final-transcript');
			// ...and no agent is told anything.
			expect(deaf.executor).not.toHaveBeenCalled();
			expect(deaf.types()).not.toContain('route-decision');
			expect(deaf.types()).not.toContain('dispatch');
		});

		it('reopens the floor, so the meter keeps working turn after turn', async () => {
			const deaf = deafHarness();
			await start(deaf);

			deaf.service.submitUtterance('Echo utterance 1: 1.5s of speech.');
			await vi.waitFor(() => expect(deaf.service.getState()).toBe('listening'));

			expect(deaf.service.getState()).toBe('listening');
		});

		it('still routes for an ordinary recogniser', async () => {
			// The guard is one flag; a regression that read it backwards would make
			// every real provider silent, which is worse than the bug it fixes.
			await start(h);

			h.service.submitUtterance('do the thing');
			await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

			expect(h.executor).toHaveBeenCalled();
		});
	});

	it('stamps every event with the session id and a monotonic seq', async () => {
		await start(h);
		h.service.submitUtterance('do the thing');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const sessionId = h.service.getSnapshot().sessionId;
		expect(new Set(h.events.map((e) => e.sessionId))).toEqual(new Set([sessionId]));

		const seqs = h.events.map((e) => e.seq);
		expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
		expect(new Set(seqs).size).toBe(seqs.length);
	});

	it('resets seq when a new session replaces the old one', async () => {
		await start(h);
		await h.service.stopSession('user');
		h.events.length = 0;

		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(h.events[0].seq).toBe(1);
	});

	it('replaces a running session rather than stacking one', async () => {
		await start(h);
		const first = h.service.getSnapshot().sessionId;

		await h.service.startSession({ scope: { kind: 'agent', sessionId: 'agent-backend' } });
		expect(h.service.getSnapshot().sessionId).not.toBe(first);
		expect(h.service.getState()).toBe('listening');
		expect(h.types()).toContain('listen-stop');
	});

	it('stops back to idle and releases the provider', async () => {
		await start(h);
		await h.service.stopSession('user');

		expect(h.service.getState()).toBe('idle');
		expect(h.service.getSnapshot().sessionId).toBeNull();
		expect(h.stt.stopped).toBe(true);
		expect(h.types()).toEqual(['listen-stop']);
	});

	it('ignores stopSession when already idle', async () => {
		await h.service.stopSession('user');
		expect(h.events).toHaveLength(0);
	});
});

describe('VoiceSessionService turn pipeline', () => {
	let h: Harness;

	beforeEach(async () => {
		h = makeHarness();
		await start(h);
	});

	it('runs partials, final, routing, and dispatch in order', async () => {
		h.service.submitUtterance('open the auth tab');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		expect(h.types()).toEqual([
			'partial-transcript',
			'partial-transcript',
			'final-transcript',
			'agent-roster',
			'route-decision',
			'dispatch',
		]);
		expect(h.service.getState()).toBe('dispatching');
	});

	it('passes the roster and recent utterances to the brain', async () => {
		const spy = vi.spyOn(h.brain, 'route');
		h.service.submitUtterance('first thing');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		const context = spy.mock.calls[0][1];
		expect(context.roster.map((agent) => agent.sessionId)).toEqual(['agent-backend']);
		expect(context.recentUtterances).toEqual(['first thing']);
	});

	it('returns to listening on an empty utterance', async () => {
		h.service.submitUtterance('   ');
		await vi.waitFor(() => expect(h.types()).toContain('listen-start'));

		expect(h.service.getState()).toBe('listening');
		expect(h.types()).not.toContain('route-decision');
	});

	it('refuses an utterance that arrives in a state that cannot take one', async () => {
		await h.service.stopSession('user');
		expect(h.service.submitUtterance('too late')).toBe(false);
	});

	it('abandons a pending reply when the user speaks again', async () => {
		h.service.submitUtterance('first');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		h.events.length = 0;
		expect(h.service.submitUtterance('second')).toBe(true);
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));
		expect(h.events[0].type).toBe('listen-start');
	});
});

describe('VoiceSessionService speech', () => {
	let h: Harness;

	beforeEach(async () => {
		h = makeHarness();
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.events.length = 0;
	});

	it('speaks a reply sentence by sentence and returns the floor', async () => {
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(h.types()).toEqual([
			'agent-reply',
			'speak-start',
			'speak-sentence',
			'speak-sentence',
			'speak-end',
			'listen-start',
		]);

		const start = h.events[1];
		expect(start.type === 'speak-start' && start.sentenceCount).toBe(2);
		const sentences = h.events.filter((e) => e.type === 'speak-sentence');
		expect(sentences.map((e) => (e.type === 'speak-sentence' ? e.text : ''))).toEqual([
			'All done.',
			'Two files changed.',
		]);
		expect(h.service.getState()).toBe('listening');
	});

	it('skips the speech run when there is nothing worth speaking', async () => {
		h.brain.spoken = '   ';
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(h.types()).toEqual(['agent-reply', 'listen-start']);
		expect(h.service.getState()).toBe('listening');
	});

	it('ignores a reply that arrives when nothing was dispatched', async () => {
		await h.service.stopSession('user');
		const accepted = await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: 'late',
		});
		expect(accepted).toBe(false);
	});
});

describe('VoiceSessionService adaptive send wait', () => {
	/**
	 * A recogniser that listens to a room, so finals go through the composer. The
	 * wait is read off the held partial the HUD counts down to: the same number
	 * the composer's timer runs, observed without waiting it out.
	 */
	function adaptiveHarness(options: {
		settleMs: number;
		adaptive?: boolean;
		holdUntilSend?: boolean;
	}): Harness {
		const h = makeHarness({
			getUtteranceComposerConfig: () => ({ settleMs: options.settleMs }),
			getAdaptiveSendWait: () => options.adaptive ?? true,
			getHoldUntilSend: () => options.holdUntilSend ?? false,
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		return h;
	}

	async function heldWaitFor(h: Harness, text: string): Promise<number | undefined> {
		(h.stt.callbacks as { onFinal: (t: string, c: number) => void }).onFinal(text, 0.9);
		const partial = h.events.filter((e) => e.type === 'partial-transcript').at(-1);
		const wait = partial?.type === 'partial-transcript' ? partial.held?.settlesInMs : undefined;
		// Cancel the held thought so no settle timer outlives the test.
		await h.service.stopSession('user');
		return wait;
	}

	it('waits longer when the sentence ends on a hanging word', async () => {
		const h = adaptiveHarness({ settleMs: 900 });
		await start(h);
		expect(await heldWaitFor(h, 'look at the auth module and')).toBe(2250);
	});

	it('waits less after an explicit closing phrase', async () => {
		const h = adaptiveHarness({ settleMs: 900 });
		await start(h);
		expect(await heldWaitFor(h, "fix the flaky test that's it")).toBe(360);
	});

	it('keeps the wait in force, an override included, when the words say nothing', async () => {
		// 1200 stands for a HUD override: the base is whatever wait is in force.
		const h = adaptiveHarness({ settleMs: 1200 });
		await start(h);
		expect(await heldWaitFor(h, 'run the tests')).toBe(1200);
	});

	it('stretches from the wait in force, an override included', async () => {
		const h = adaptiveHarness({ settleMs: 1200 });
		await start(h);
		expect(await heldWaitFor(h, 'send the summary to')).toBe(3000);
	});

	it('keeps the configured wait when the switch is off', async () => {
		const h = adaptiveHarness({ settleMs: 900, adaptive: false });
		await start(h);
		expect(await heldWaitFor(h, 'look at the auth module and')).toBe(900);
	});

	it('leaves hold until send alone: a closing word never cuts its backstop short', async () => {
		const h = adaptiveHarness({ settleMs: 30_000, holdUntilSend: true });
		await start(h);
		expect(await heldWaitFor(h, 'run the whole suite thanks')).toBe(30_000);
	});

	it('leaves hold until send alone for a hanging word too', async () => {
		const h = adaptiveHarness({ settleMs: 3000, holdUntilSend: true });
		await start(h);
		expect(await heldWaitFor(h, 'look at the auth module and')).toBe(3000);
	});
});

describe('VoiceSessionService closers and take-backs on a pending thought', () => {
	function controlHarness() {
		const flash = vi.fn();
		const playCommandSound = vi.fn();
		const h = makeHarness({
			getUtteranceComposerConfig: () => ({ settleMs: 900 }),
			getAdaptiveSendWait: () => true,
			getHoldUntilSend: () => false,
			flash,
			playCommandSound,
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		return { h, flash, playCommandSound };
	}

	function final(h: Harness, text: string) {
		(h.stt.callbacks as { onFinal: (t: string, c: number) => void }).onFinal(text, 0.9);
	}

	/** The last partial the HUD was told: its text and the wait it counts down. */
	function lastPartial(h: Harness): { text: string; wait: number | undefined } | undefined {
		const partial = h.events.filter((e) => e.type === 'partial-transcript').at(-1);
		return partial?.type === 'partial-transcript'
			? { text: partial.text, wait: partial.held?.settlesInMs }
			: undefined;
	}

	const finals = (h: Harness) =>
		h.events.flatMap((e) => (e.type === 'final-transcript' ? [e.text] : []));

	afterEach(async () => {
		vi.useRealTimers();
	});

	it.each(['send it', 'Send that.', "That's it."])(
		'%j sends the pending thought now, without the closer in it',
		async (closer) => {
			const { h } = controlHarness();
			await start(h);
			vi.useFakeTimers();
			final(h, 'rename the helper to parse config');
			final(h, closer);
			await vi.advanceTimersByTimeAsync(0);
			expect(finals(h)).toEqual(['rename the helper to parse config']);
			await h.service.stopSession('user');
		}
	);

	it.each(['scratch that', 'Never mind.', 'cancel that'])(
		'%j drops the pending thought, sends nothing, and flashes Dropped',
		async (takeBack) => {
			const { h, flash, playCommandSound } = controlHarness();
			await start(h);
			vi.useFakeTimers();
			final(h, 'rename the helper to parse config');
			final(h, takeBack);
			// The HUD's held partial and its countdown are cleared.
			expect(lastPartial(h)).toEqual({ text: '', wait: undefined });
			expect(flash).toHaveBeenCalledWith('Dropped');
			expect(playCommandSound).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(finals(h)).toEqual([]);
			expect(h.service.getState()).toBe('listening');
			await h.service.stopSession('user');
		}
	);

	it('takes "send it" as the end of a thought left hanging, not as the order to send', async () => {
		const { h } = controlHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'after you write the email,');
		final(h, 'send it');
		await vi.advanceTimersByTimeAsync(0);
		// Nothing sent yet, and the words are part of the request.
		expect(finals(h)).toEqual([]);
		expect(lastPartial(h)?.text).toBe('after you write the email, send it');
		await h.service.stopSession('user');
	});

	it('keeps words that end a request even when they sound like a hold', async () => {
		const { h } = controlHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'set the retry delay to');
		final(h, 'one second');
		expect(lastPartial(h)?.text).toBe('set the retry delay to one second');
		await h.service.stopSession('user');
	});

	it.each(['hold on', 'Hang on.', 'wait a second'])(
		'%j keeps the thought open at the open wait, counted from now',
		async (hold) => {
			const { h } = controlHarness();
			await start(h);
			vi.useFakeTimers();
			final(h, 'run the whole test suite');
			expect(lastPartial(h)?.wait).toBe(900);
			await vi.advanceTimersByTimeAsync(800);
			final(h, hold);
			// The open wait over a 900 ms base, and the words are not added.
			expect(lastPartial(h)).toEqual({ text: 'run the whole test suite', wait: 2250 });
			await vi.advanceTimersByTimeAsync(2249);
			expect(finals(h)).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(finals(h)).toEqual(['run the whole test suite']);
			await h.service.stopSession('user');
		}
	);

	it.each(['send it', 'scratch that', 'hold on'])(
		'%j with nothing pending is ordinary speech',
		async (words) => {
			const { h, flash } = controlHarness();
			await start(h);
			final(h, words);
			expect(lastPartial(h)?.text).toBe(words);
			expect(lastPartial(h)?.wait).toBeGreaterThan(0);
			expect(flash).not.toHaveBeenCalled();
			await h.service.stopSession('user');
		}
	);

	it('treats a longer fragment that ends with a closer as content', async () => {
		const { h, flash } = controlHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'draft a reply to the reviewer');
		final(h, 'write the email and send it');
		expect(lastPartial(h)?.text).toBe('draft a reply to the reviewer write the email and send it');
		final(h, 'the migration failed again, never mind');
		expect(lastPartial(h)?.text).toContain('never mind');
		expect(flash).not.toHaveBeenCalled();
		expect(finals(h)).toEqual([]);
		await h.service.stopSession('user');
	});
});

describe('VoiceSessionService dictation mode', () => {
	/**
	 * A session with a fake focused box: `navigate` types into and erases from
	 * `box.value` the way the renderer does, so "scratch that" is checked
	 * against what the box really holds.
	 */
	function dictationHarness(overrides: Parameters<typeof makeHarness>[0] = {}) {
		const box = { value: '', submits: 0 };
		const navigate = vi.fn(async (request: NavigateRequest): Promise<NavigateResult> => {
			if (request.action === 'type') {
				box.value += request.text;
				if (request.submit) {
					box.submits += 1;
					box.value = '';
				}
				return { success: true, moved: false, typedInto: 'field', submitted: !!request.submit };
			}
			if (request.action === 'erase') {
				if (!box.value.endsWith(request.text)) {
					return { success: false, error: 'The box no longer ends with that text' };
				}
				box.value = box.value.slice(0, box.value.length - request.text.length);
				return { success: true, moved: false, typedInto: 'field' };
			}
			return { success: false, error: `unexpected ${request.action}` };
		});
		const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
			ok: true,
			spoken: 'Done',
			quiet: true,
		}));
		const flash = vi.fn();
		const playCommandSound = vi.fn();
		const h = makeHarness({ navigate, operate, flash, playCommandSound, ...overrides });
		return { h, box, navigate, operate, flash, playCommandSound };
	}

	/** Say one line and wait for the floor to come back. */
	async function say(h: Harness, text: string): Promise<void> {
		h.service.submitUtterance(text);
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
	}

	function spokenLines(h: Harness): string {
		return h.events
			.filter(
				(e): e is Extract<VoiceEvent, { type: 'speak-sentence' }> => e.type === 'speak-sentence'
			)
			.map((e) => e.text)
			.join(' ');
	}

	function lastListenMode(h: Harness) {
		const event = [...h.events].reverse().find((e) => e.type === 'listen-mode');
		return event?.type === 'listen-mode' ? event : null;
	}

	it.each(['start dictating', 'Dictation mode.', 'dictate'])(
		'%j arms it: shown on the HUD and in the snapshot, flashed, and ticked',
		async (phrase) => {
			const { h, operate, flash, playCommandSound, navigate } = dictationHarness();
			await start(h);
			await say(h, phrase);
			expect(h.service.isDictating()).toBe(true);
			expect(h.service.getSnapshot().dictating).toBe(true);
			expect(lastListenMode(h)?.dictating).toBe(true);
			expect(flash).toHaveBeenCalledWith('Dictating');
			expect(playCommandSound).toHaveBeenCalledTimes(1);
			expect(operate).not.toHaveBeenCalled();
			expect(navigate).not.toHaveBeenCalled();
			expect(h.executor).not.toHaveBeenCalled();
		}
	);

	it('types each utterance into the focused box with one space after it, and routes nothing', async () => {
		const { h, box, navigate, operate } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'Dear team,');
		await say(h, 'the build is green.');
		expect(box.value).toBe('Dear team, the build is green. ');
		expect(navigate).toHaveBeenCalledWith({ action: 'type', text: 'Dear team, ', exact: true });
		expect(operate).not.toHaveBeenCalled();
		expect(h.executor).not.toHaveBeenCalled();
		expect(spokenLines(h)).toBe('');
	});

	it('types "next tab" instead of running it while armed', async () => {
		const { h, box, operate } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'next tab');
		expect(box.value).toBe('next tab ');
		expect(operate).not.toHaveBeenCalled();
	});

	it('types the other take-backs and closers as words: only its own commands act', async () => {
		const { h, box } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'hold on');
		await say(h, 'never mind');
		await say(h, 'dictate');
		expect(box.value).toBe('hold on never mind dictate ');
	});

	it('disarms when the session is switched to Wake word mode', async () => {
		const { h } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		expect(h.service.isDictating()).toBe(true);

		// "Act only on the phrase" and "type every line" cannot both hold.
		h.service.setListenMode('wake-word');
		expect(h.service.isDictating()).toBe(false);
	});

	it('"new line" and "new paragraph" insert breaks', async () => {
		const { h, box, playCommandSound } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'one');
		await say(h, 'New line.');
		await say(h, 'two');
		await say(h, 'new paragraph');
		await say(h, 'three');
		expect(box.value).toBe('one \ntwo \n\nthree ');
		// The arm, then each break.
		expect(playCommandSound).toHaveBeenCalledTimes(3);
	});

	it('"scratch that" takes back the last utterance typed, one at a time', async () => {
		const { h, box } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'keep this');
		await say(h, 'drop this');
		await say(h, 'scratch that');
		expect(box.value).toBe('keep this ');
		await say(h, 'scratch that');
		expect(box.value).toBe('');
		await say(h, 'scratch that');
		expect(spokenLines(h)).toContain('Nothing to scratch.');
	});

	it('"scratch that" leaves a box that no longer ends with what was typed, and says so', async () => {
		const { h, box, navigate } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'hello world');
		// The user typed after it by hand.
		box.value += 'and more';
		await say(h, 'scratch that');
		expect(navigate).toHaveBeenLastCalledWith({ action: 'erase', text: 'hello world ' });
		expect(box.value).toBe('hello world and more');
		expect(spokenLines(h)).toContain('The box no longer ends with that text');
		expect(h.service.isDictating()).toBe(true);
	});

	it('"send it" submits the box and stays armed', async () => {
		const { h, box, navigate } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'ship it');
		await say(h, 'send it');
		expect(navigate).toHaveBeenLastCalledWith({ action: 'type', text: '', submit: true });
		expect(box.submits).toBe(1);
		expect(h.service.isDictating()).toBe(true);
		// What was sent cannot be scratched.
		await say(h, 'scratch that');
		expect(spokenLines(h)).toContain('Nothing to scratch.');
		await say(h, 'again');
		expect(box.value).toBe('again ');
	});

	it.each(['stop dictating', 'Dictation off.', 'end dictation'])(
		'%j disarms it, and the next line is a request again',
		async (phrase) => {
			const { h, box, operate, flash } = dictationHarness();
			await start(h);
			await say(h, 'start dictating');
			await say(h, phrase);
			expect(h.service.isDictating()).toBe(false);
			expect(lastListenMode(h)?.dictating).toBe(false);
			expect(flash).toHaveBeenLastCalledWith('Dictation off');
			expect(box.value).toBe('');
			await say(h, 'next tab');
			expect(operate).toHaveBeenCalledTimes(1);
			expect(box.value).toBe('');
		}
	);

	it('is disarmed by a scope change, quietly', async () => {
		const { h, flash } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		flash.mockClear();
		expect(h.service.setScope({ kind: 'agent', sessionId: 'agent-backend' })).toBe(true);
		expect(h.service.isDictating()).toBe(false);
		expect(lastListenMode(h)?.dictating).toBe(false);
		expect(flash).not.toHaveBeenCalled();
	});

	it('is cleared when the session ends, and a new session starts without it', async () => {
		const { h } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await h.service.stopSession('user');
		expect(h.service.isDictating()).toBe(false);
		expect(h.service.getSnapshot().dictating).toBe(false);
		await start(h);
		expect(h.service.isDictating()).toBe(false);
	});

	it('is the same switch from the CLI, and needs a live session', async () => {
		const { h, box } = dictationHarness();
		expect(h.service.setDictating(true)).toEqual({ applied: false });
		await start(h);
		expect(h.service.setDictating(true)).toEqual({ applied: true });
		await say(h, 'from the command line');
		expect(box.value).toBe('from the command line ');
		expect(h.service.setDictating(false)).toEqual({ applied: true });
		expect(h.service.isDictating()).toBe(false);
	});

	it('is refused for a paired device, spoken and from the CLI', async () => {
		const { h, navigate } = dictationHarness();
		await h.service.startSession({
			scope: { kind: 'conductor' },
			source: 'hotkey',
			origin: { kind: 'remote', deviceId: 'phone-1', deviceName: 'Phone' },
		});
		h.events.length = 0;
		takeEdges();
		await say(h, 'start dictating');
		expect(spokenLines(h)).toContain(OPERATOR_REMOTE_REFUSAL);
		expect(h.service.isDictating()).toBe(false);
		expect(h.service.setDictating(true)).toEqual({
			applied: false,
			refusal: OPERATOR_REMOTE_REFUSAL,
		});
		expect(navigate).not.toHaveBeenCalled();
	});

	it('types the words after the escape word, even a command', async () => {
		const { h, box } = dictationHarness();
		await start(h);
		await say(h, 'start dictating');
		await say(h, 'literally stop dictating');
		expect(box.value).toBe('stop dictating ');
		expect(h.service.isDictating()).toBe(true);
	});

	describe('with a recogniser that hears a room', () => {
		function final(h: Harness, text: string) {
			(h.stt.callbacks as { onFinal: (t: string, c: number) => void }).onFinal(text, 0.9);
		}

		function roomHarness() {
			const harness = dictationHarness({
				getUtteranceComposerConfig: () => ({ settleMs: 900 }),
				getAdaptiveSendWait: () => true,
				getHoldUntilSend: () => false,
			});
			(harness.h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
			return harness;
		}

		afterEach(() => {
			vi.useRealTimers();
		});

		it('waits the closed wait, since nothing is being sent', async () => {
			const { h, box } = roomHarness();
			await start(h);
			h.service.setDictating(true);
			vi.useFakeTimers();
			final(h, 'and then the');
			// An open sentence would stretch to 2250 ms; dictating it is 360 ms.
			const held = h.events.filter((e) => e.type === 'partial-transcript').at(-1);
			expect(held?.type === 'partial-transcript' ? held.held?.settlesInMs : null).toBe(360);
			await vi.advanceTimersByTimeAsync(360);
			await vi.waitFor(() => expect(box.value).toBe('and then the '));
			await h.service.stopSession('user');
		});

		it('a command said while the line before it settles runs after that line is typed', async () => {
			const { h, box } = roomHarness();
			await start(h);
			h.service.setDictating(true);
			vi.useFakeTimers();
			final(h, 'first line');
			final(h, 'new line');
			await vi.advanceTimersByTimeAsync(0);
			await vi.waitFor(() => expect(box.value).toBe('first line \n'));
			await h.service.stopSession('user');
		});

		it('settles a command said on its own at once', async () => {
			const { h, box } = roomHarness();
			await start(h);
			h.service.setDictating(true);
			vi.useFakeTimers();
			final(h, 'new paragraph');
			await vi.advanceTimersByTimeAsync(0);
			await vi.waitFor(() => expect(box.value).toBe('\n\n'));
			await h.service.stopSession('user');
		});
	});
});

describe('VoiceSessionService thought judge', () => {
	/** One judge call the test answers by hand. */
	interface JudgeCall {
		text: string;
		signal: AbortSignal;
		answer: (probability: number | null) => void;
		fail: (error: Error) => void;
	}

	function judgeHarness(
		options: { settleMs?: number; holdUntilSend?: boolean; judge?: boolean } = {}
	) {
		const calls: JudgeCall[] = [];
		const judge = vi.fn(
			(text: string, signal: AbortSignal) =>
				new Promise<number | null>((resolve, reject) => {
					calls.push({ text, signal, answer: resolve, fail: reject });
				})
		);
		const h = makeHarness({
			getUtteranceComposerConfig: () => ({ settleMs: options.settleMs ?? 900 }),
			getAdaptiveSendWait: () => true,
			getHoldUntilSend: () => options.holdUntilSend ?? false,
			...(options.judge === false ? {} : { judgeThoughtEnd: judge }),
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		return { h, judge, calls };
	}

	function final(h: Harness, text: string) {
		(h.stt.callbacks as { onFinal: (t: string, c: number) => void }).onFinal(text, 0.9);
	}

	/** The wait the HUD was last told, which is the wait the composer runs. */
	function heldWait(h: Harness): number | undefined {
		const partial = h.events.filter((e) => e.type === 'partial-transcript').at(-1);
		return partial?.type === 'partial-transcript' ? partial.held?.settlesInMs : undefined;
	}

	/** True once the composer let go of the thought and a turn began. */
	const settled = (h: Harness) => h.service.getState() !== 'listening';

	/** Let an answered judge promise run its continuation. */
	const flush = () => Promise.resolve().then(() => undefined);

	afterEach(() => {
		vi.useRealTimers();
	});

	it('shortens the wait to the closed one, measured from the fragment, when the model is sure it is whole', async () => {
		const { h, calls } = judgeHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'run the whole test suite');
		expect(calls.map((c) => c.text)).toEqual(['run the whole test suite']);
		expect(heldWait(h)).toBe(900);

		vi.advanceTimersByTime(100);
		calls[0].answer(0.9);
		await flush();
		// Closed is 360 ms from arrival; 100 have passed.
		expect(heldWait(h)).toBe(260);
		vi.advanceTimersByTime(259);
		expect(settled(h)).toBe(false);
		vi.advanceTimersByTime(1);
		expect(settled(h)).toBe(true);
	});

	it('settles at once when the closed moment has already passed', async () => {
		const { h, calls } = judgeHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'run the whole test suite');
		vi.advanceTimersByTime(400);
		calls[0].answer(0.95);
		await flush();
		expect(settled(h)).toBe(true);
	});

	it('stretches the wait to the open one when the model hears more coming', async () => {
		const { h, calls } = judgeHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'open the file called notes');
		calls[0].answer(0.2);
		await flush();
		expect(heldWait(h)).toBe(2250);
		vi.advanceTimersByTime(900);
		expect(settled(h)).toBe(false);
		vi.advanceTimersByTime(1350);
		expect(settled(h)).toBe(true);
	});

	it.each([
		['an undecided answer', (c: JudgeCall) => c.answer(0.5)],
		['no answer', (c: JudgeCall) => c.answer(null)],
		['an error', (c: JudgeCall) => c.fail(new Error('budget spent'))],
	])('changes nothing on %s', async (_label, respond) => {
		const { h, calls } = judgeHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'run the whole test suite');
		respond(calls[0]);
		await flush();
		await flush();
		expect(heldWait(h)).toBe(900);
		vi.advanceTimersByTime(899);
		expect(settled(h)).toBe(false);
		vi.advanceTimersByTime(1);
		expect(settled(h)).toBe(true);
	});

	it('changes nothing when the answer comes after 600 ms', async () => {
		const { h, calls } = judgeHarness({ settleMs: 2000 });
		await start(h);
		vi.useFakeTimers();
		final(h, 'run the whole test suite');
		vi.advanceTimersByTime(600);
		expect(calls[0].signal.aborted).toBe(true);
		calls[0].answer(0.99);
		await flush();
		expect(heldWait(h)).toBe(2000);
		expect(settled(h)).toBe(false);
		vi.advanceTimersByTime(1400);
		expect(settled(h)).toBe(true);
	});

	it('aborts the earlier call on a new fragment, and its late answer moves nothing', async () => {
		const { h, calls } = judgeHarness();
		await start(h);
		vi.useFakeTimers();
		final(h, 'run the whole test suite');
		vi.advanceTimersByTime(100);
		final(h, 'on the staging branch');
		expect(calls[0].signal.aborted).toBe(true);
		expect(calls[1].text).toBe('run the whole test suite on the staging branch');

		calls[0].answer(0.99);
		await flush();
		expect(heldWait(h)).toBe(900);
		expect(settled(h)).toBe(false);
	});

	it.each(['look at the auth module and', 'fix the flaky one thanks', 'run the tests'])(
		'is not asked about "%s": the words decide, or there are fewer than four',
		async (text) => {
			const { h, judge } = judgeHarness();
			await start(h);
			vi.useFakeTimers();
			final(h, text);
			expect(judge).not.toHaveBeenCalled();
		}
	);

	it('is not asked under hold until send', async () => {
		const { h, judge } = judgeHarness({ settleMs: 30_000, holdUntilSend: true });
		await start(h);
		vi.useFakeTimers();
		final(h, 'run the whole test suite');
		expect(judge).not.toHaveBeenCalled();
		expect(heldWait(h)).toBe(30_000);
	});

	it('runs the words-only wait when there is no judge', async () => {
		const { h } = judgeHarness({ judge: false });
		await start(h);
		vi.useFakeTimers();
		final(h, 'run the whole test suite');
		expect(heldWait(h)).toBe(900);
		vi.advanceTimersByTime(900);
		expect(settled(h)).toBe(true);
	});
});

describe('VoiceSessionService talk in the room', () => {
	/** A recogniser that hears a room, and a judge the test scores. */
	async function roomHarness(
		probability: number | null | Error,
		mode: VoiceListenMode = 'hands-free'
	) {
		const flash = vi.fn();
		const onOverheard = vi.fn();
		const judgeAddressed = vi.fn(async () => {
			if (probability instanceof Error) throw probability;
			return probability;
		});
		const h = makeHarness({
			judgeAddressed,
			onOverheard,
			flash,
			getListenMode: () => mode,
			getUtteranceComposerConfig: () => ({ settleMs: 0 }),
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		await start(h);
		const hear = (text: string) => {
			h.service.noteSpeechEnd('silence');
			h.stt.callbacks?.onFinal(text, 0.9);
		};
		return { h, hear, flash, onOverheard, judgeAddressed };
	}

	it('sends none of it, says so, and keeps listening', async () => {
		const { h, hear, flash, onOverheard } = await roomHarness(0.1);
		hear('did you feed the dog already');
		await vi.waitFor(() => expect(flash).toHaveBeenCalledWith(OVERHEARD_LINE));

		expect(h.executor).not.toHaveBeenCalled();
		expect(onOverheard).toHaveBeenCalledWith(true);
		expect(h.service.getState()).toBe('listening');
	});

	it('sends the same words when they are said again', async () => {
		const { h, hear, flash } = await roomHarness(0.1);
		hear('did you feed the dog already');
		await vi.waitFor(() => expect(flash).toHaveBeenCalled());
		hear('Did you feed the dog already?');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalledTimes(1));
	});

	it.each([
		['it was meant for Maestro', 0.9],
		['nothing answered', null],
		['the check failed', new Error('engine down')],
	])('sends the words when %s', async (_label, probability) => {
		const { h, hear } = await roomHarness(probability);
		hear('run the tests');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalledTimes(1));
	});

	it('asks nothing about typed text, or once a wake phrase says who is meant', async () => {
		const typed = await roomHarness(0.1);
		typed.h.service.submitUtterance('did you feed the dog already');
		await vi.waitFor(() => expect(typed.h.executor).toHaveBeenCalled());
		expect(typed.judgeAddressed).not.toHaveBeenCalled();

		const woken = await roomHarness(0.1, 'wake-word');
		woken.hear('did you feed the dog already');
		await vi.waitFor(() => expect(woken.h.executor).toHaveBeenCalled());
		expect(woken.judgeAddressed).not.toHaveBeenCalled();
	});
});

describe('VoiceSessionService microphone gate', () => {
	/** A recogniser that listens to a room, so finals go through the composer. */
	function listeningHarness(settleMs: number): Harness {
		const h = makeHarness({ getUtteranceComposerConfig: () => ({ settleMs }) });
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		return h;
	}

	function final(h: Harness, text: string) {
		(h.stt.callbacks as { onFinal: (t: string, c: number) => void }).onFinal(text, 0.9);
	}

	it('shuts the microphone without ending the session', async () => {
		const h = makeHarness();
		await start(h);

		expect(h.service.setListening(false)).toBe(true);

		// The whole point: a pause is not a hang-up. The session is still there to
		// be resumed, re-bound, or answered.
		expect(h.service.getState()).toBe('listening');
		expect(h.service.getSnapshot().listenPaused).toBe(true);
		expect(h.events.at(-1)).toMatchObject({ type: 'listen-gate', paused: true });
		expect(h.types()).not.toContain('listen-stop');
	});

	it('opens it again, and says so once', async () => {
		const h = makeHarness();
		await start(h);

		h.service.setListening(false);
		h.service.setListening(true);
		h.service.setListening(true);

		expect(h.service.getSnapshot().listenPaused).toBe(false);
		// One event per change: a client must not be told twice that nothing moved.
		expect(h.events.filter((e) => e.type === 'listen-gate')).toHaveLength(2);
	});

	it('refuses when there is no session, so the caller starts one', () => {
		const h = makeHarness();

		expect(h.service.setListening(true)).toBe(false);
		expect(h.service.setListening(false)).toBe(false);
		expect(h.events).toEqual([]);
	});

	it('drops a half-said thought on a plain pause', async () => {
		// Reaching for the off switch mid-sentence is the opposite of "send it".
		const h = listeningHarness(40);
		await start(h);

		final(h, 'half a sentence');
		h.service.setListening(false);
		await new Promise((resolve) => setTimeout(resolve, 80));

		expect(h.executor).not.toHaveBeenCalled();
	});

	it('holds a push-to-talk thought across pauses and sends it on release', async () => {
		const h = listeningHarness(40);
		await start(h);

		h.service.setListening(true, { hold: true });
		final(h, 'look at the auth module');
		// Well past the settle window: the button is still down, so nothing goes.
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(h.executor).not.toHaveBeenCalled();

		final(h, 'and say why the refresh is failing');
		h.service.setListening(false, { send: true });
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		expect(h.executor).toHaveBeenCalledTimes(1);
		const finals = h.events.filter((e) => e.type === 'final-transcript');
		expect(finals[0].type === 'final-transcript' && finals[0].text).toBe(
			'look at the auth module and say why the refresh is failing'
		);
		// Sent, and the microphone is shut behind it.
		expect(h.service.getSnapshot().listenPaused).toBe(true);
	});

	it('announces a gated start before the first listen-start', async () => {
		// Push-to-talk, started by something other than a press. Nothing following
		// the stream may open a device it then has to close.
		const h = makeHarness();
		await h.service.startSession({ scope: { kind: 'conductor' }, paused: true });

		const types = h.types();
		expect(types.indexOf('listen-gate')).toBeGreaterThan(-1);
		expect(types.indexOf('listen-gate')).toBeLessThan(types.indexOf('listen-start'));
		expect(h.service.getSnapshot().listenPaused).toBe(true);
	});

	it('does not carry the gate into the next session', async () => {
		const h = makeHarness();
		await start(h);
		h.service.setListening(false);
		await h.service.stopSession('user');

		await start(h);

		expect(h.service.getSnapshot().listenPaused).toBe(false);
	});

	it('opening over a reply cuts the reply and keeps the floor', async () => {
		const h = makeHarness();
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.service.setListening(false);
		h.events.length = 0;

		h.service.subscribe((event) => {
			if (event.type === 'speak-sentence' && event.index === 0) {
				h.service.setListening(true, { hold: true });
			}
		});
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(h.types()).toContain('barge-in');
		expect(h.service.getSnapshot().listenPaused).toBe(false);
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
	});
});

describe('VoiceSessionService barge-in versus stop', () => {
	let h: Harness;

	beforeEach(async () => {
		h = makeHarness();
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.events.length = 0;
	});

	it('barge-in cancels speech mid-run and keeps the floor', async () => {
		// Triggered from the FIRST spoken sentence rather than from a TTS chunk: the
		// scheduler synthesizes a sentence ahead of the one being heard, so a chunk
		// arriving says nothing about what the user has actually listened to.
		h.service.subscribe((event) => {
			if (event.type === 'speak-sentence' && event.index === 0) h.service.interrupt('voice');
		});

		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(h.types()).toEqual([
			'agent-reply',
			'speak-start',
			'speak-sentence',
			'barge-in',
			'speak-end',
			'listen-start',
		]);
		const end = h.events.find((e) => e.type === 'speak-end');
		expect(end?.type === 'speak-end' && end.reason).toBe('cancelled');
		expect(h.tts.cancelled).toBe(true);
		// The floor is retained: still in session, still listening.
		expect(h.service.getState()).toBe('listening');
		expect(h.service.getSnapshot().sessionId).toBeTruthy();
	});

	it('barge-in is a no-op when nothing is speaking', () => {
		expect(h.service.interrupt('client-button')).toBe(false);
		expect(h.events).toHaveLength(0);
	});

	it('the stop word ends the session from any state', async () => {
		await h.service.hardStop('voice', 'never mind');

		expect(h.types()).toEqual(['stop-word', 'listen-stop']);
		expect(h.service.getState()).toBe('idle');
		expect(h.service.getSnapshot().sessionId).toBeNull();
		expect(h.stt.stopped).toBe(true);
	});

	it('the stop word cancels speech on the way out', async () => {
		h.tts.onChunk = () => {
			void h.service.hardStop('voice');
		};
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(h.tts.cancelled).toBe(true);
		expect(h.service.getState()).toBe('idle');
	});
});

describe('VoiceSessionService classified failures', () => {
	it('reports a provider that cannot start', async () => {
		const h = makeHarness();
		h.stt.startError = new Error('microphone busy');

		const snapshot = await h.service.startSession({ scope: { kind: 'conductor' } });

		expect(snapshot.state).toBe('error');
		expect(h.types()).toEqual(['wake', 'session-error']);
		const error = h.events[1];
		expect(error.type === 'session-error' && error.code).toBe('provider-unavailable');
		expect(error.type === 'session-error' && error.providerId).toBe('fake-stt');
	});

	it('refuses to start when the capability gate blocks a slot, and never substitutes', async () => {
		const blocked: VoiceSlotReadiness = {
			slot: 'stt',
			providerId: 'whisper-local',
			satisfied: false,
			reason: 'model-not-installed',
			detail: 'Speech-to-Text: Whisper Base (English) is not installed.',
			suggestedAction: 'Download it in Settings > Plugins > A Cappella > Voice Setup.',
		};
		const h = makeHarness({
			checkReadiness: () => ({
				canStartSession: false,
				canRunHandsFree: false,
				slots: [blocked],
				blocking: [blocked],
			}),
		});

		const snapshot = await h.service.startSession({ scope: { kind: 'conductor' } });

		expect(snapshot.state).toBe('error');
		const error = h.events.find((event) => event.type === 'session-error');
		expect(error?.type === 'session-error' && error.code).toBe('provider-unavailable');
		// The missing piece AND the recovery are both named: a disabled voice mode
		// with no stated reason is indistinguishable from a bug.
		expect(error?.type === 'session-error' && error.message).toContain('is not installed');
		expect(error?.type === 'session-error' && error.message).toContain('Download it in Settings');
		// The gate ran BEFORE the device. Nothing was opened for a session that was
		// never going to work.
		expect(h.stt.started).toBe(false);
		// And the blocked provider is reported as-is, never swapped for a working one.
		expect(error?.type === 'session-error' && error.providerId).toBe('whisper-local');
	});

	it('starts normally when the gate is satisfied', async () => {
		const h = makeHarness({
			checkReadiness: () => ({
				canStartSession: true,
				canRunHandsFree: true,
				slots: [],
				blocking: [],
			}),
		});

		const snapshot = await h.service.startSession({ scope: { kind: 'conductor' } });

		expect(snapshot.state).toBe('listening');
		expect(h.stt.started).toBe(true);
	});

	it('reports a decision that targets an agent which is not running', async () => {
		const h = makeHarness();
		await start(h);
		h.brain.decision = {
			target: { sessionId: 'agent-ghost' },
			tabAction: 'current',
			prompt: 'hi',
			confidence: 0.5,
		};

		h.service.submitUtterance('talk to the ghost');
		await vi.waitFor(() => expect(h.types()).toContain('session-error'));

		const error = h.events.find((e) => e.type === 'session-error');
		expect(error?.type === 'session-error' && error.code).toBe('no-agent-matched');
		expect(h.service.getState()).toBe('error');
		expect(h.types()).not.toContain('dispatch');
	});

	it('reports a known dispatch failure and swallows nothing else', async () => {
		const h = makeHarness({
			executeRoute: async () => {
				throw new VoiceDispatchError('renderer did not answer in time');
			},
		});
		await start(h);

		h.service.submitUtterance('open a new tab');
		await vi.waitFor(() => expect(h.types()).toContain('session-error'));

		const error = h.events.find((e) => e.type === 'session-error');
		expect(error?.type === 'session-error' && error.code).toBe('dispatch-failed');
		expect(h.service.getState()).toBe('error');
	});

	it('reports a missing route executor rather than dispatching nowhere', async () => {
		const stt = new FakeStt();
		const service = new VoiceSessionService({
			providers: { stt, tts: new FakeTts(), brain: new FakeBrain() },
			getRoster: () => makeRoster(),
		});
		const events: VoiceEvent[] = [];
		service.subscribe((e) => events.push(e));

		await service.startSession({ scope: { kind: 'conductor' } });
		service.submitUtterance('do it');
		await vi.waitFor(() => expect(events.some((e) => e.type === 'session-error')).toBe(true));

		expect(service.getState()).toBe('error');
	});

	it('recovers from error only by stopping', async () => {
		const h = makeHarness();
		h.stt.startError = new Error('nope');
		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(h.service.getState()).toBe('error');

		await h.service.stopSession('error');
		expect(h.service.getState()).toBe('idle');
	});

	it('reports an unexpected provider exception to Sentry and closes the floor', async () => {
		const h = makeHarness();
		await start(h);
		h.brain.routeError = new Error('brain exploded');

		h.service.submitUtterance('boom');
		await vi.waitFor(() => expect(h.service.getState()).toBe('error'));

		const stop = h.events.find((e) => e.type === 'listen-stop');
		expect(stop?.type === 'listen-stop' && stop.reason).toBe('error');
		// Unexpected failures are never dressed up as a classified session-error.
		expect(h.types()).not.toContain('session-error');
		expect(vi.mocked(captureException)).toHaveBeenCalledWith(
			h.brain.routeError,
			expect.objectContaining({ context: 'acappella.runTurn' })
		);
	});
});

describe('VoiceSessionService audio telemetry', () => {
	it('publishes a meter update on the one ordered stream', async () => {
		const h = makeHarness();
		await start(h);

		h.service.publishAudioLevel(0.4, true);
		const event = h.events.at(-1);

		expect(event?.type).toBe('audio-level');
		expect(event).toMatchObject({ level: 0.4, speech: true, sessionId: expect.any(String) });
	});

	it('clamps a level rather than putting an impossible number on the wire', async () => {
		const h = makeHarness();
		await start(h);

		h.service.publishAudioLevel(4, false);
		h.service.publishAudioLevel(Number.NaN, false);

		const levels = h.events
			.filter((e) => e.type === 'audio-level')
			.map((e) => (e as Extract<VoiceEvent, { type: 'audio-level' }>).level);
		expect(levels).toEqual([1, 0]);
	});

	it('says an ended utterance is being transcribed until the recogniser is done', async () => {
		const h = makeHarness();
		await start(h);
		const levels = () => h.events.filter((e) => e.type === 'audio-level');

		h.service.publishAudioLevel(0.4, true);
		expect(levels().at(-1)).not.toHaveProperty('transcribing');

		h.service.noteSpeechEnd('silence');
		expect(levels().at(-1)).toMatchObject({ speech: false, transcribing: true });

		// A second utterance while the first is still being read.
		h.service.noteSpeechEnd('silence');
		h.service.noteUtteranceSettled();
		h.service.publishAudioLevel(0.01, false);
		expect(levels().at(-1)).toMatchObject({ transcribing: true });

		h.service.noteUtteranceSettled();
		expect(levels().at(-1)).not.toHaveProperty('transcribing');
	});

	it('logs the words a session drops by ending mid-transcription, and only those', async () => {
		const dropped = () =>
			vi
				.mocked(logger.warn)
				.mock.calls.filter(([message]) => String(message).includes('its words were dropped'));
		vi.mocked(logger.warn).mockClear();

		const settled = makeHarness();
		await start(settled);
		settled.service.noteSpeechEnd('silence');
		settled.service.noteUtteranceSettled();
		await settled.service.stopSession('user');
		expect(dropped()).toHaveLength(0);

		const cutOff = makeHarness();
		await start(cutOff);
		cutOff.service.noteSpeechEnd('silence');
		await cutOff.service.stopSession('user');
		expect(dropped()).toHaveLength(1);
	});

	it('numbers audio events in the same seq space as the rest', async () => {
		const h = makeHarness();
		await start(h);

		h.service.publishAudioLevel(0.1, false);
		h.service.publishMicState({
			permission: 'granted',
			capturing: true,
			deviceId: 'default',
			deviceLabel: 'Built-in Microphone',
			issue: null,
			deviceChanged: false,
		});

		const seqs = h.events.map((e) => e.seq);
		expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
		expect(new Set(seqs).size).toBe(seqs.length);
	});

	it('publishes the microphone state, including the benign transitions', async () => {
		const h = makeHarness();
		await start(h);

		h.service.publishMicState({
			permission: 'denied',
			capturing: false,
			deviceId: null,
			deviceLabel: null,
			issue: 'permission-denied',
			deviceChanged: false,
		});

		expect(h.events.at(-1)).toMatchObject({
			type: 'mic-state',
			permission: 'denied',
			issue: 'permission-denied',
		});
	});

	it('drops telemetry that belongs to no session', () => {
		const h = makeHarness();

		// A frame in flight when the session ended has no envelope to travel in.
		h.service.publishAudioLevel(0.5, true);
		expect(h.events).toHaveLength(0);
	});
});

describe('VoiceSessionService audio seams', () => {
	it('exposes the recogniser only while a session exists', async () => {
		const h = makeHarness();

		// Audio that arrives with no session behind it has nowhere to go, and the
		// pipeline reads this null to decide to drop it rather than buffer it.
		expect(h.service.getActiveStt()).toBeNull();

		await start(h);
		expect(h.service.getActiveStt()).toBe(h.stt);

		await h.service.stopSession('user');
		expect(h.service.getActiveStt()).toBeNull();
	});

	it('parks the session on a capture failure the user can fix, and says it is fixable', async () => {
		const h = makeHarness();
		await start(h);

		h.service.reportAudioCaptureFailure('permission-denied', 'Microphone permission denied');

		expect(h.events.at(-1)).toMatchObject({
			type: 'session-error',
			code: 'audio-capture-failed',
			recoverable: true,
		});
		// A listening indicator over a microphone that will never produce a
		// transcript is the worst outcome this feature has.
		expect(h.service.getState()).toBe('error');
	});

	it('reports an environment failure as unrecoverable, so no client offers a fix', async () => {
		const h = makeHarness();
		await start(h);

		h.service.reportAudioCaptureFailure('audio-init-failed', 'AudioContext unavailable');

		expect(h.events.at(-1)).toMatchObject({
			type: 'session-error',
			code: 'audio-capture-failed',
			recoverable: false,
		});
	});

	it('hands every spoken chunk to the audio sink, after its sentence event', async () => {
		const seen: Array<{ index: number; eventsSoFar: number }> = [];
		const h = makeHarness({
			onSpeechChunk: (chunk) => seen.push({ index: chunk.index, eventsSoFar: h.events.length }),
		});
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.events.length = 0;

		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		// One per sentence, and each after the `speak-sentence` that announced it:
		// the text should be on screen by the time it is audible. The chunk's own
		// `index` is the PROVIDER's, and the scheduler synthesises one sentence per
		// call, so it is 0 for both here - what is being asserted is the ordering
		// against the events, not a counter the provider owns.
		expect(seen).toHaveLength(2);
		const sentenceEvents = h.events
			.map((event, index) => ({ event, index }))
			.filter(({ event }) => event.type === 'speak-sentence');
		expect(sentenceEvents).toHaveLength(2);
		expect(seen[0].eventsSoFar).toBe(sentenceEvents[0].index + 1);
		expect(seen[1].eventsSoFar).toBe(sentenceEvents[1].index + 1);
	});

	it('drops chunks from a run that was cancelled mid-sentence', async () => {
		const chunks: TtsChunk[] = [];
		const h = makeHarness({ onSpeechChunk: (chunk) => chunks.push(chunk) });
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		h.service.subscribe((event) => {
			if (event.type === 'speak-sentence' && event.index === 0) h.service.interrupt('voice');
		});
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		// The interrupt lands while the first sentence is being announced, so nothing
		// reaches an output device the user has already talked over - including the
		// second sentence, which the scheduler had synthesized ahead.
		expect(chunks).toHaveLength(0);
	});
});

describe('VoiceSessionService subscribers', () => {
	it('keeps delivering when one subscriber throws', async () => {
		const h = makeHarness();
		const good = vi.fn();
		h.service.subscribe(() => {
			throw new Error('bad client');
		});
		h.service.subscribe(good);

		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(good).toHaveBeenCalled();
	});

	it('stops delivering after unsubscribe', async () => {
		const h = makeHarness();
		const listener = vi.fn();
		const unsubscribe = h.service.subscribe(listener);
		unsubscribe();

		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(listener).not.toHaveBeenCalled();
	});

	it('drops every subscriber on dispose', async () => {
		const h = makeHarness();
		await start(h);
		await h.service.dispose();

		expect(h.service.getState()).toBe('idle');
		h.events.length = 0;
		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(h.events).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// State machine coverage
//
// One test per edge the service can actually reach, each asserting the exact
// sequence of transitions it took. `DEFENSIVE_EDGES` names the rest, and the
// last test fails if the table grows an edge that appears in neither list.
// ---------------------------------------------------------------------------

/** Edges driven end to end by the tests in this block. */
const DRIVEN_EDGES = [
	'idle -> arming',
	'arming -> listening',
	'arming -> error',
	'listening -> transcribing',
	'listening -> idle',
	'listening -> error',
	'transcribing -> routing',
	'transcribing -> listening',
	'routing -> dispatching',
	'routing -> speaking',
	'routing -> idle',
	'routing -> error',
	'dispatching -> speaking',
	'dispatching -> listening',
	'dispatching -> idle',
	'dispatching -> error',
	'speaking -> interrupted',
	'speaking -> listening',
	'speaking -> dispatching',
	'speaking -> idle',
	'speaking -> error',
	'interrupted -> listening',
	'error -> idle',
];

/**
 * Edges the table allows that nothing in Phase 01 can reach. Each is a guard
 * against a shape a later phase adds, not dead weight: leaving them out of the
 * table would turn that phase's first real failure into a thrown
 * `InvalidVoiceStateTransitionError` instead of a clean teardown.
 */
const DEFENSIVE_EDGES = [
	// `arming` is only held across `stt.start()`, which no client can interrupt
	// today. A real microphone permission prompt (Phase 05) is cancellable.
	'arming -> idle',
	// `transcribing` and `interrupted` are both crossed synchronously, so nothing
	// can stop or fail a session while it is in either one.
	'transcribing -> idle',
	'transcribing -> error',
	'interrupted -> idle',
	'interrupted -> error',
];

describe('VoiceSessionService state machine', () => {
	let h: Harness;

	beforeEach(() => {
		h = makeHarness();
		takeEdges();
	});

	it('idle -> arming -> listening on wake', async () => {
		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(takeEdges()).toEqual(['idle -> arming', 'arming -> listening']);
	});

	it('arming -> error when the speech provider will not open', async () => {
		h.stt.startError = new Error('microphone busy');
		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(takeEdges()).toEqual(['idle -> arming', 'arming -> error']);
	});

	it('error -> idle is the only way out of error', async () => {
		h.stt.startError = new Error('microphone busy');
		await h.service.startSession({ scope: { kind: 'conductor' } });
		takeEdges();

		await h.service.stopSession('error');
		expect(takeEdges()).toEqual(['error -> idle']);
		expect(h.service.getState()).toBe('idle');
	});

	it('listening -> idle when the session is stopped', async () => {
		await start(h);
		await h.service.stopSession('user');
		expect(takeEdges()).toEqual(['listening -> idle']);
	});

	it('listening -> error when the speech provider drops out mid-session', async () => {
		await start(h);
		h.stt.callbacks?.onError(new Error('device disappeared'));
		expect(takeEdges()).toEqual(['listening -> error']);
	});

	it('listening -> transcribing -> routing -> dispatching for a full utterance', async () => {
		await start(h);
		h.service.submitUtterance('open the auth tab');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		expect(takeEdges()).toEqual([
			'listening -> transcribing',
			'transcribing -> routing',
			'routing -> dispatching',
		]);
	});

	it('transcribing -> listening when the utterance was empty', async () => {
		await start(h);
		h.service.submitUtterance('   ');
		await vi.waitFor(() => expect(transitionLog.edges).toContain('transcribing -> listening'));

		expect(takeEdges()).toEqual(['listening -> transcribing', 'transcribing -> listening']);
	});

	it('routing -> idle when the stop word lands while the brain is still thinking', async () => {
		await start(h);
		const gate = deferred();
		h.brain.routeGate = gate.promise;

		h.service.submitUtterance('think about it');
		await vi.waitFor(() => expect(h.service.getState()).toBe('routing'));

		await h.service.hardStop('voice', 'never mind');
		expect(h.service.getState()).toBe('idle');

		// The superseded turn resumes and drops itself rather than transitioning.
		gate.resolve();
		await gate.promise;
		expect(takeEdges()).toEqual([
			'listening -> transcribing',
			'transcribing -> routing',
			'routing -> idle',
		]);
	});

	it('routing -> error when the decision names an agent that is gone', async () => {
		await start(h);
		h.brain.decision = {
			target: { sessionId: 'agent-ghost' },
			tabAction: 'current',
			prompt: 'hi',
			confidence: 0.5,
		};

		h.service.submitUtterance('talk to the ghost');
		await vi.waitFor(() => expect(h.service.getState()).toBe('error'));

		expect(takeEdges()).toEqual([
			'listening -> transcribing',
			'transcribing -> routing',
			'routing -> error',
		]);
	});

	it('dispatching -> error when the dispatch itself fails', async () => {
		const failing = makeHarness({
			executeRoute: async () => {
				throw new VoiceDispatchError('renderer did not answer in time');
			},
		});
		await start(failing);

		failing.service.submitUtterance('open a new tab');
		await vi.waitFor(() => expect(failing.service.getState()).toBe('error'));

		expect(takeEdges()).toEqual([
			'listening -> transcribing',
			'transcribing -> routing',
			'routing -> dispatching',
			'dispatching -> error',
		]);
	});

	it('dispatching -> speaking -> listening for a spoken reply', async () => {
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		takeEdges();

		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(takeEdges()).toEqual(['dispatching -> speaking', 'speaking -> listening']);
	});

	it('speaking -> dispatching when it only said the agent is still working', async () => {
		h = makeHarness({ agentReplyStream: makeReplyStream() });
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'hotkey',
		});
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		takeEdges();

		h.service.pushAgentOutput(chunk({ kind: 'waiting', text: 'It is still working on that one.' }));
		await vi.waitFor(() =>
			expect(takeEdges()).toEqual(['dispatching -> speaking', 'speaking -> dispatching'])
		);
	});

	it('dispatching -> listening when the reply is not worth speaking', async () => {
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		takeEdges();

		h.brain.spoken = '   ';
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(takeEdges()).toEqual(['dispatching -> listening']);
	});

	it('dispatching -> idle when the session is stopped before the reply lands', async () => {
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		takeEdges();

		await h.service.stopSession('user');
		expect(takeEdges()).toEqual(['dispatching -> idle']);
	});

	it('speaking -> interrupted -> listening on barge-in, keeping the floor', async () => {
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		takeEdges();

		h.tts.onChunk = () => {
			h.service.interrupt('voice');
		};
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(takeEdges()).toEqual([
			'dispatching -> speaking',
			'speaking -> interrupted',
			'interrupted -> listening',
		]);
		expect(h.service.getSnapshot().sessionId).toBeTruthy();
	});

	it('speaking -> idle when the stop word lands mid-sentence', async () => {
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		takeEdges();

		h.tts.onChunk = () => {
			void h.service.hardStop('voice');
		};
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});
		await vi.waitFor(() => expect(h.service.getState()).toBe('idle'));

		expect(takeEdges()).toEqual(['dispatching -> speaking', 'speaking -> idle']);
	});

	it('speaking -> error when the voice throws mid-run, releasing the floor', async () => {
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		takeEdges();

		h.tts.speakError = new Error('voice stream closed');
		// The rejection must not escape: a caller that only awaited this would
		// otherwise leave the session in `speaking` with the floor held.
		await expect(
			h.service.submitAgentReply({
				agentSessionId: 'agent-backend',
				tabId: 'tab-1',
				text: AGENT_REPLY,
			})
		).resolves.toBe(true);

		expect(takeEdges()).toEqual(['dispatching -> speaking', 'speaking -> error']);
		expect(h.service.getState()).toBe('error');
		expect(h.events.filter((e) => e.type === 'listen-stop')).toEqual([
			expect.objectContaining({ reason: 'error' }),
		]);
	});

	it('never takes an edge the table does not name', async () => {
		await start(h);
		h.service.submitUtterance('open the auth tab');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: 'done',
		});
		await h.service.stopSession('user');

		// The wrapper delegates, so an illegal edge would already have thrown. This
		// asserts the recorder is watching the same table the service asserts on.
		for (const edge of takeEdges()) {
			const [from, to] = edge.split(' -> ') as [VoiceSessionState, VoiceSessionState];
			expect(VOICE_STATE_TRANSITIONS[from]).toContain(to);
		}
	});

	it('routing -> speaking when the router asks instead of guessing', async () => {
		await start(h);
		h.brain.decision = {
			target: 'conductor',
			tabAction: 'current',
			prompt: 'run it',
			confidence: 0.3,
			clarify: 'the backend agent or the API agent?',
		};

		h.service.submitUtterance('run it');
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		// Nothing was dispatched: the question IS the turn, and the answer arrives
		// as the next utterance.
		expect(h.executor).not.toHaveBeenCalled();
		expect(takeEdges()).toEqual([
			'listening -> transcribing',
			'transcribing -> routing',
			'routing -> speaking',
			'speaking -> listening',
		]);
	});

	it('has a driving test or a documented reason for every edge in the table', () => {
		const declared = Object.entries(VOICE_STATE_TRANSITIONS).flatMap(([from, targets]) =>
			targets.map((to) => `${from} -> ${to}`)
		);

		expect(DRIVEN_EDGES.filter((edge) => DEFENSIVE_EDGES.includes(edge))).toEqual([]);
		expect([...DRIVEN_EDGES, ...DEFENSIVE_EDGES].sort()).toEqual([...declared].sort());
	});
});

describe('illegal transitions throw', () => {
	it('surfaces the offending edge', () => {
		expect(() => {
			throw new InvalidVoiceStateTransitionError('listening', 'speaking');
		}).toThrow(/listening -> speaking/);
	});
});

// ---------------------------------------------------------------------------
// Disambiguation and correction
//
// The two paths that exist so a low-confidence guess never becomes a spoken
// instruction in the wrong repository: asking before dispatching, and moving a
// dispatch the user says went to the wrong place.
// ---------------------------------------------------------------------------

describe('spoken disambiguation', () => {
	let h: Harness;

	beforeEach(() => {
		h = makeHarness();
	});

	afterEach(async () => {
		await h.service.stopSession('user');
	});

	function askAbout(question: string): void {
		h.brain.decision = {
			target: 'conductor',
			tabAction: 'current',
			prompt: 'run it',
			confidence: 0.3,
			clarify: question,
		};
	}

	it('speaks the question and hands the floor straight back', async () => {
		await start(h);
		askAbout('the backend agent or the API agent?');

		h.service.submitUtterance('run it');
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		expect(h.types()).toContain('route-decision');
		expect(h.events.filter((e) => e.type === 'speak-sentence')).toEqual([
			expect.objectContaining({ text: 'the backend agent or the API agent?' }),
		]);
		expect(h.types()).not.toContain('dispatch');
	});

	it('routes the ORIGINAL request on the answer, not the fragment', async () => {
		await start(h);
		askAbout('the backend agent or the API agent?');
		h.service.submitUtterance('deploy the gateway');
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		const contexts: VoiceRouteContext[] = [];
		h.brain.decision = {
			target: 'conductor',
			tabAction: 'current',
			prompt: 'deploy the gateway',
			confidence: 0.9,
		};
		const originalRoute = h.brain.route.bind(h.brain);
		h.brain.route = async (input, context) => {
			contexts.push(context);
			return originalRoute(input, context);
		};

		h.service.submitUtterance('the backend one');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		// "the backend one" routed on its own becomes a prompt, and the request it
		// was answering is lost.
		expect(contexts[0].clarification).toEqual({
			question: 'the backend agent or the API agent?',
			utterance: 'deploy the gateway',
		});
	});

	it('forgets an abandoned question rather than reinterpreting a later sentence', async () => {
		await start(h);
		askAbout('the backend agent or the API agent?');
		h.service.submitUtterance('deploy the gateway');
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		const contexts: VoiceRouteContext[] = [];
		h.brain.decision = {
			target: 'conductor',
			tabAction: 'current',
			prompt: 'x',
			confidence: 0.9,
		};
		h.brain.route = async (_input, context) => {
			contexts.push(context);
			return h.brain.decision;
		};

		h.service.submitUtterance('the backend one');
		await vi.waitFor(() => expect(contexts).toHaveLength(1));
		h.service.submitUtterance('something else entirely');
		await vi.waitFor(() => expect(contexts).toHaveLength(2));

		expect(contexts[1].clarification).toBeUndefined();
	});
});

describe('wrong-tab correction', () => {
	/** Two agents, so "the other one" has an unambiguous answer. */
	function twoAgentRoster(): RosterAgent[] {
		return [
			...makeRoster(),
			{
				sessionId: 'agent-api',
				name: 'API',
				agentType: 'codex',
				cwd: '/repo/gateway',
				tabs: [{ id: 'tab-gw', name: 'Gateway', lastActiveAt: 2 }],
			},
		];
	}

	function makeCorrectionHarness(roster = twoAgentRoster()) {
		const stt = new FakeStt();
		const tts = new FakeTts();
		const brain = new FakeBrain();
		brain.decision = {
			target: { sessionId: 'agent-backend' },
			tabAction: 'current',
			prompt: 'deploy the gateway',
			confidence: 0.9,
		};

		const executed: RouteDecision[] = [];
		const executor = vi.fn(async (decision: RouteDecision) => {
			executed.push(decision);
			const target =
				typeof decision.target === 'string' ? 'agent-backend' : decision.target.sessionId;
			return {
				agentSessionId: target,
				agentName: target === 'agent-api' ? 'API' : 'Backend',
				tabId: target === 'agent-api' ? 'tab-gw' : 'tab-1',
				action: 'focused' as const,
				promptSent: true,
			};
		});

		const service = new VoiceSessionService({
			providers: { stt, tts, brain },
			getRoster: () => roster,
			executeRoute: executor as unknown as VoiceRouteExecutor,
		});
		const events: VoiceEvent[] = [];
		service.subscribe((event) => events.push(event));

		return { service, stt, tts, brain, events, executor, executed };
	}

	it('moves the last prompt on a spoken "no, the other one"', async () => {
		const h = makeCorrectionHarness();
		await h.service.startSession({ scope: { kind: 'conductor' } });
		h.service.submitUtterance('deploy the gateway');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		h.service.submitUtterance('no, the other one');
		await vi.waitFor(() => expect(h.executed).toHaveLength(2));

		// The prompt that was actually sent, not the correction phrase.
		expect(h.executed[1]).toMatchObject({
			target: { sessionId: 'agent-api' },
			prompt: 'deploy the gateway',
		});
		const correction = h.events.find((event) => event.type === 'route-correction');
		expect(correction).toMatchObject({
			fromAgentSessionId: 'agent-backend',
			agentSessionId: 'agent-api',
			source: 'voice',
		});
		await h.service.stopSession('user');
	});

	it('never sends a correction phrase to an agent as a prompt', async () => {
		const h = makeCorrectionHarness();
		await h.service.startSession({ scope: { kind: 'conductor' } });
		h.service.submitUtterance('deploy the gateway');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		h.service.submitUtterance('wrong agent');
		await vi.waitFor(() => expect(h.executed).toHaveLength(2));

		expect(h.executed.map((decision) => decision.prompt)).toEqual([
			'deploy the gateway',
			'deploy the gateway',
		]);
		await h.service.stopSession('user');
	});

	it('sends by the mode it was said in when the switch comes during the transcript pass', async () => {
		const cleaned = deferred();
		const h = makeHarness({
			getVocabulary: () => ['Backend'],
			refineTranscript: async (text) => {
				await cleaned.promise;
				return text;
			},
		});
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' },
		});
		h.service.submitUtterance('what changed in the gateway');
		await vi.waitFor(() => expect(h.service.getState()).toBe('transcribing'));
		h.service.setScope({ kind: 'conductor' });
		cleaned.resolve();
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalledTimes(1));

		expect(h.executor.mock.calls[0]).toMatchObject([
			{ tabAction: 'recall', tabId: 'tab-1' },
			{ scope: { kind: 'agent', tabId: 'tab-1' } },
		]);
		await h.service.dispose();
	});

	describe('in Agent mode, where no other agent may get the request', () => {
		const BOUND: VoiceScope = { kind: 'agent', sessionId: 'agent-backend' };
		const tab = (id: string, name: string) => ({ id, name, lastActiveAt: 1 });

		/** Backend holds `tabs`, API is running beside it, and one request has gone to Backend. */
		async function sentToBackend(tabs = [tab('tab-1', 'Auth')], scope: VoiceScope = BOUND) {
			const roster = twoAgentRoster();
			roster[0] = { ...roster[0], tabs };
			const h = makeCorrectionHarness(roster);
			await h.service.startSession({ scope });
			h.service.submitUtterance('deploy the gateway');
			await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
			const spoken = () =>
				h.events.flatMap((e) => (e.type === 'speak-sentence' ? [e.text] : [])).join(' ');
			return { ...h, spoken };
		}

		it('does not move the request to the only other agent', async () => {
			const h = await sentToBackend();
			h.service.submitUtterance('no, the other one');
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

			expect(h.executed).toHaveLength(1);
			expect(h.spoken()).not.toContain('API');
			await h.service.stopSession('user');
		});

		it('moves it to the other tab of the bound agent', async () => {
			const h = await sentToBackend([tab('tab-1', 'Auth'), tab('tab-2', 'Migration')]);
			h.service.submitUtterance('no, the other one');
			await vi.waitFor(() => expect(h.executed).toHaveLength(2));

			expect(h.executed[1]).toMatchObject({
				target: { sessionId: 'agent-backend' },
				tabAction: 'recall',
				tabId: 'tab-2',
				prompt: 'deploy the gateway',
			});
			await h.service.stopSession('user');
		});

		it('asks between its own tabs when there are several', async () => {
			const h = await sentToBackend([
				tab('tab-1', 'Auth'),
				tab('tab-2', 'Migration'),
				tab('tab-3', 'Docs'),
			]);
			h.service.submitUtterance('wrong tab');
			await vi.waitFor(() => expect(h.spoken()).toBe('Migration, or Docs?'));
			expect(h.executed).toHaveLength(1);
			await h.service.stopSession('user');
		});

		it('sends the original request, not the answer, when the answer reads as another agent', async () => {
			const h = await sentToBackend([
				tab('tab-1', 'Auth'),
				tab('tab-2', 'Migration'),
				tab('tab-3', 'Docs'),
			]);
			h.service.submitUtterance('wrong tab');
			await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
			h.brain.decision = {
				target: { sessionId: 'agent-api' },
				tabAction: 'current',
				prompt: 'deploy the gateway',
				confidence: 0.9,
			};
			h.service.submitUtterance('the gateway one');
			await vi.waitFor(() => expect(h.executed).toHaveLength(2));

			expect(h.executed[1]).toMatchObject({
				target: { sessionId: 'agent-backend' },
				prompt: 'deploy the gateway',
			});
			await h.service.stopSession('user');
		});

		it('says where to go for another agent, and moves nothing', async () => {
			const h = await sentToBackend([tab('tab-1', 'Auth'), tab('tab-2', 'Migration')]);
			h.service.submitUtterance('wrong agent');
			await vi.waitFor(() => expect(h.spoken()).toContain('Conductor mode'));
			expect(h.executed).toHaveLength(1);
			await h.service.stopSession('user');
		});

		it('refuses the HUD control too, in Agent and Tab mode', async () => {
			for (const scope of [BOUND, { ...BOUND, tabId: 'tab-1' }]) {
				const h = await sentToBackend(undefined, scope);
				await expect(h.service.correctLastDispatch('agent-api')).resolves.toBe(false);
				expect(h.executed).toHaveLength(1);
				expect(h.service.getState()).toBe('dispatching');
				await h.service.stopSession('user');
			}
		});
	});

	it('does nothing when there is no dispatch to correct', async () => {
		const h = makeCorrectionHarness();
		await h.service.startSession({ scope: { kind: 'conductor' } });

		await expect(h.service.correctLastDispatch('agent-api')).resolves.toBe(false);
		await h.service.stopSession('user');
	});

	it('takes a correction from a HUD control as well as from the voice', async () => {
		const h = makeCorrectionHarness();
		await h.service.startSession({ scope: { kind: 'conductor' } });
		h.service.submitUtterance('deploy the gateway');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		await expect(h.service.correctLastDispatch('agent-api')).resolves.toBe(true);

		expect(h.events.find((event) => event.type === 'route-correction')).toMatchObject({
			source: 'client-button',
			agentName: 'API',
		});
		await h.service.stopSession('user');
	});

	it('surfaces the last decision and dispatch in the snapshot', async () => {
		const h = makeCorrectionHarness();
		await h.service.startSession({ scope: { kind: 'conductor' } });
		h.service.submitUtterance('deploy the gateway');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		const snapshot = h.service.getSnapshot();

		expect(snapshot.lastDecision).toMatchObject({ confidence: 0.9 });
		expect(snapshot.lastDispatch).toMatchObject({ agentName: 'Backend', tabId: 'tab-1' });
		await h.service.stopSession('user');
	});
});

// ---------------------------------------------------------------------------
// The Phase 08 speech layer, wired
// ---------------------------------------------------------------------------

/** A fake tap: records what it was asked to follow, and lets a test push chunks. */
function makeReplyStream(): AgentReplyStream & { watched: string[]; unwatched: string[] } {
	const watched: string[] = [];
	const unwatched: string[] = [];
	return {
		watched,
		unwatched,
		watch: ({ agentSessionId, tabId }) => watched.push(`${agentSessionId}/${tabId}`),
		unwatch: ({ agentSessionId, tabId }) => unwatched.push(`${agentSessionId}/${tabId}`),
	};
}

function chunk(overrides: Partial<AgentOutputChunk> = {}): AgentOutputChunk {
	return {
		agentSessionId: 'agent-backend',
		tabId: 'tab-1',
		kind: 'text',
		text: AGENT_REPLY,
		ts: 1,
		...overrides,
	};
}

describe('VoiceSessionService streamed agent output', () => {
	/** Dispatch a turn and leave the session waiting on the tap. */
	async function dispatched(overrides: Parameters<typeof makeHarness>[0] = {}) {
		const stream = overrides.agentReplyStream ?? makeReplyStream();
		const h = makeHarness({ ...overrides, agentReplyStream: stream });
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.events.length = 0;
		return { h, stream: stream as ReturnType<typeof makeReplyStream> };
	}

	it('follows the dispatched tab and speaks a chunk before the turn is over', async () => {
		const { h, stream } = await dispatched();
		expect(stream.watched).toEqual(['agent-backend/tab-1']);

		h.service.pushAgentOutput(chunk());
		await vi.waitFor(() => expect(h.types()).toContain('speak-sentence'));

		// Still speaking: the agent has not said it is finished, so the run stays
		// open for the rest of the reply rather than closing after the first thought.
		expect(h.service.getState()).toBe('speaking');
		expect(h.types()).not.toContain('speak-end');
	});

	it('announces a streamed run as streaming, so the count is a lower bound', async () => {
		const { h } = await dispatched();
		h.service.pushAgentOutput(chunk());
		await vi.waitFor(() => expect(h.types()).toContain('speak-start'));

		const started = h.events.find((event) => event.type === 'speak-start');
		expect(started).toMatchObject({ streaming: true, sentenceCount: 0 });
	});

	it('closes the run and hands the floor back on the final chunk', async () => {
		const { h, stream } = await dispatched();

		h.service.pushAgentOutput(chunk({ kind: 'final' }));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		// The speech events in order. `agent-reply` is deliberately not pinned in
		// among them: the record of the chunk is written when its rewrite finishes,
		// while its last sentences are still being spoken, and holding it back until
		// the audio caught up would put the transcript behind the voice.
		expect(h.types().filter((type) => type !== 'agent-reply')).toEqual([
			'speak-start',
			'speak-sentence',
			'speak-sentence',
			'speak-end',
			'listen-start',
		]);
		expect(h.types()).toContain('agent-reply');
		expect(stream.unwatched).toEqual(['agent-backend/tab-1']);
	});

	it('hands the floor back when the whole turn produced nothing speakable', async () => {
		const { h } = await dispatched();
		h.brain.spoken = '   ';

		h.service.pushAgentOutput(chunk({ kind: 'final' }));
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		// No run was ever opened: a chunk the translator had nothing to say about
		// must not strand the session in `speaking` with a silent floor.
		expect(h.types()).toEqual(['listen-start']);
	});

	it('speaks a status chunk straight through, without a translation hop', async () => {
		const { h } = await dispatched();

		h.service.pushAgentOutput(chunk({ kind: 'status', text: 'It hit an error: exit code 1.' }));
		await vi.waitFor(() => expect(h.types()).toContain('speak-sentence'));

		expect(h.events.filter((event) => event.type === 'speak-sentence')).toEqual([
			expect.objectContaining({ text: 'It hit an error: exit code 1.' }),
		]);
	});

	it('ignores output from a tab this turn is not about', async () => {
		const { h } = await dispatched();

		h.service.pushAgentOutput(chunk({ tabId: 'tab-other' }));
		await Promise.resolve();

		expect(h.events).toHaveLength(0);
		expect(h.service.getState()).toBe('dispatching');
	});

	it('takes the next request while an agent works, then reads its answer out by name', async () => {
		const { h } = await dispatched({ getHoldWhileBusy: () => false });
		// The user moved on before the answer came.
		h.brain.decision = { ...h.brain.decision, clarify: 'Backend, or API?' };
		h.service.submitUtterance('and the other thing');
		await vi.waitFor(() => expect(h.types()).toContain('speak-end'));
		h.events.length = 0;

		h.service.pushAgentOutput(chunk({ kind: 'final', text: 'Tests pass.' }));
		await vi.waitFor(() => expect(h.types()).toContain('speak-end'));
		const spoken = h.events.flatMap((e) => (e.type === 'speak-sentence' ? [e.text] : []));
		expect(spoken.join(' ')).toBe('From Backend: Tests pass.');
	});

	it('says who has the request once it is delivered, in a Conductor session only', async () => {
		const spoken = (h: Harness) =>
			h.events.flatMap((e) => (e.type === 'speak-sentence' ? [e.text] : []));
		const overrides = { agentReplyStream: makeReplyStream(), acknowledgesDispatches: true };

		const conductor = makeHarness(overrides);
		await start(conductor);
		conductor.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(spoken(conductor)).toEqual(['Backend is on it, in Auth.']));
		expect(conductor.types().indexOf('dispatch')).toBeLessThan(
			conductor.types().indexOf('speak-start')
		);

		const bound = makeHarness(overrides);
		await bound.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'hotkey',
		});
		bound.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(bound.service.getState()).toBe('dispatching'));
		expect(spoken(bound)).toEqual([]);
	});

	it('acknowledges by the mode the request was made in, not one switched to meanwhile', async () => {
		const landed = deferred();
		const h = makeHarness({
			agentReplyStream: makeReplyStream(),
			acknowledgesDispatches: true,
			executeRoute: vi.fn<VoiceRouteExecutor>(async () => {
				await landed.promise;
				return {
					agentSessionId: 'agent-backend',
					agentName: 'Backend',
					tabId: 'tab-1',
					action: 'focused',
					promptSent: true,
				};
			}),
		});
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'hotkey',
		});
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.service.setScope({ kind: 'conductor' });
		landed.resolve();
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(h.types()).not.toContain('speak-start');
		await h.service.dispose();
	});

	it('claims nothing for an agent that is busy, and says the request is waiting', async () => {
		const h = makeHarness({
			acknowledgesDispatches: true,
			executeRoute: vi
				.fn<VoiceRouteExecutor>()
				.mockRejectedValue(new VoiceDispatchBusyError('agent-backend', 'tab-1')),
		});
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.types()).toContain('speak-end'));

		const spoken = h.events.flatMap((e) => (e.type === 'speak-sentence' ? [e.text] : []));
		expect(spoken.join(' ')).toBe("Backend is busy. I'll send it when it's free.");
		expect(h.types()).not.toContain('dispatch');
		expect(h.service.getSendState().pending).toHaveLength(1);
		await h.service.dispose();
	});

	it('stops following the tab when the session ends', async () => {
		const { h, stream } = await dispatched();
		await h.service.stopSession('user');
		expect(stream.unwatched).toEqual(['agent-backend/tab-1']);
	});
});

describe('VoiceSessionService follow-ups', () => {
	/** Speak one reply, so there is a retained turn to drill into. */
	async function afterAReply(overrides: Parameters<typeof makeHarness>[0] = {}) {
		const h = makeHarness(overrides);
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: `${AGENT_REPLY}\nThe stale check lived in src/main/auth/session.ts.`,
		});
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));
		h.events.length = 0;
		h.executor.mockClear();
		return h;
	}

	it('serves "tell me more" from the retained output, with no agent turn', async () => {
		const h = await afterAReply();

		h.service.submitUtterance('tell me more');
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		expect(h.executor).not.toHaveBeenCalled();
		expect(h.types()).not.toContain('route-decision');
		expect(h.events.filter((event) => event.type === 'speak-sentence').length).toBeGreaterThan(0);
	});

	it('repeats what was actually said, not what was queued', async () => {
		const h = await afterAReply();

		h.service.submitUtterance('say that again');
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		const spoken = h.events
			.filter((event) => event.type === 'speak-sentence')
			.map((event) => (event.type === 'speak-sentence' ? event.text : ''));
		expect(spoken.join(' ')).toContain('All done.');
	});

	it('answers "show me" on screen and says nothing at all', async () => {
		const focused: unknown[] = [];
		const h = await afterAReply({ focusTarget: (target) => focused.push(target) });

		h.service.submitUtterance('show me that file');
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		expect(focused).toEqual([
			expect.objectContaining({ agentSessionId: 'agent-backend', tabId: 'tab-1' }),
		]);
		expect(h.types()).not.toContain('speak-start');
		expect(h.executor).not.toHaveBeenCalled();
	});

	it('still routes a fresh request that only looks like a follow-up', async () => {
		const h = await afterAReply();

		h.service.submitUtterance('open a new tab for the migration');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());

		expect(h.types()).toContain('route-decision');
	});
});

describe('VoiceSessionService barge-in guard window', () => {
	it('refuses a voice barge-in inside the guard window', async () => {
		const h = makeHarness({ bargeInGuardMs: 60_000 });
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		h.service.subscribe((event) => {
			if (event.type === 'speak-sentence' && event.index === 0) h.service.interrupt('voice');
		});
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		// The assistant's own leaked syllable must not interrupt the assistant.
		expect(h.types()).not.toContain('barge-in');
		expect(h.events.filter((event) => event.type === 'speak-sentence')).toHaveLength(2);
	});

	it('still takes a button press inside the guard window', async () => {
		const h = makeHarness({ bargeInGuardMs: 60_000 });
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));

		h.service.subscribe((event) => {
			if (event.type === 'speak-sentence' && event.index === 0) {
				h.service.interrupt('client-button');
			}
		});
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(h.types()).toContain('barge-in');
		expect(h.service.getState()).toBe('listening');
	});
});

describe('VoiceSessionService background completions', () => {
	const completion = {
		agentSessionId: 'agent-api',
		agentName: 'API',
		summary: 'the migration',
	};

	it('speaks a completion at a pause, naming the source', async () => {
		const h = makeHarness({ getBackgroundAnnouncementSetting: () => 'on' });
		await start(h);

		expect(h.service.noteAgentCompletion(completion)).toBe(true);
		await vi.waitFor(() => expect(h.types()).toContain('speak-sentence'));

		const spoken = h.events
			.filter((event) => event.type === 'speak-sentence')
			.map((event) => (event.type === 'speak-sentence' ? event.text : ''));
		expect(spoken.join(' ')).toContain('the API agent finished the migration');
	});

	it('waits for the pause rather than talking over the turn in progress', async () => {
		const h = makeHarness({ getBackgroundAnnouncementSetting: () => 'on' });
		await start(h);
		h.service.submitUtterance('what changed');
		await vi.waitFor(() => expect(h.service.getState()).toBe('dispatching'));
		h.events.length = 0;

		expect(h.service.noteAgentCompletion(completion)).toBe(true);
		expect(h.types()).toEqual([]);

		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});
		await vi.waitFor(() => {
			const spoken = h.events
				.filter((event) => event.type === 'speak-sentence')
				.map((event) => (event.type === 'speak-sentence' ? event.text : ''));
			expect(spoken.join(' ')).toContain('the API agent finished');
		});
	});

	it('waits for words that are still being transcribed', async () => {
		const h = makeHarness({ getBackgroundAnnouncementSetting: () => 'on' });
		await start(h);
		// Speech ended and its transcript is not back: a recogniser with no partials
		// shows no other sign of it.
		h.service.noteSpeechEnd('silence');
		vi.useFakeTimers();
		try {
			h.service.noteAgentCompletion(completion);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(h.types()).not.toContain('speak-start');

			h.service.noteUtteranceSettled();
			await vi.advanceTimersByTimeAsync(5_000);
			expect(h.types()).toContain('speak-start');
		} finally {
			await h.service.dispose();
			vi.useRealTimers();
		}
	});

	it('says nothing when the setting is off', async () => {
		const h = makeHarness({ getBackgroundAnnouncementSetting: () => 'off' });
		await start(h);

		expect(h.service.noteAgentCompletion(completion)).toBe(false);
		expect(h.types()).toEqual([]);
	});
});

describe('VoiceSessionService pending sends', () => {
	let h: Harness;
	beforeEach(() => vi.useFakeTimers());
	afterEach(async () => {
		await h?.service.dispose();
		vi.useRealTimers();
	});

	it('keeps listening, joins more context and sends the whole request once free', async () => {
		let busy = true;
		const execute = vi.fn<VoiceRouteExecutor>(async () => {
			if (busy) throw new VoiceDispatchBusyError('agent-backend', 'tab-1');
			return {
				agentSessionId: 'agent-backend',
				agentName: 'Backend',
				tabId: 'tab-1',
				action: 'focused',
				promptSent: true,
			};
		});
		h = makeHarness({ executeRoute: execute });
		h.brain.decision.prompt = 'first request';
		await start(h);
		h.service.submitUtterance('first request');
		await vi.advanceTimersByTimeAsync(0);
		expect(h.service.getState()).toBe('listening');
		expect(h.types()).not.toContain('session-error');
		h.service.submitUtterance('include this context');
		await vi.advanceTimersByTimeAsync(0);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(h.service.getSnapshot().sendState?.pending[0].text).toBe(
			'first request\n\ninclude this context'
		);
		busy = false;
		await vi.advanceTimersByTimeAsync(750);
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls[1][0]).toMatchObject({
			target: { sessionId: 'agent-backend' },
			tabAction: 'recall',
			tabId: 'tab-1',
			prompt: 'first request\n\ninclude this context',
		});
		expect(h.service.getSendState().pending).toEqual([]);
		expect(h.types().filter((type) => type === 'dispatch')).toHaveLength(1);
	});

	it('does not retry while speech is still being transcribed', async () => {
		const execute = vi
			.fn<VoiceRouteExecutor>()
			.mockRejectedValue(new VoiceDispatchBusyError('agent-backend', 'tab-1'));
		h = makeHarness({ executeRoute: execute });
		await start(h);
		h.service.submitUtterance('request');
		await vi.advanceTimersByTimeAsync(0);
		h.service.publishAudioLevel(0.5, true);
		await vi.advanceTimersByTimeAsync(1500);
		expect(execute).toHaveBeenCalledTimes(1);
		h.service.publishAudioLevel(0, false);
		h.stt.callbacks?.onFinal('the rest', 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.service.getSendState().pending[0].text).toContain('the rest');
	});

	it('keeps the original tab when the voice scope changes', async () => {
		const execute = vi
			.fn<VoiceRouteExecutor>()
			.mockRejectedValueOnce(new VoiceDispatchBusyError('agent-backend', 'tab-1'))
			.mockResolvedValue({
				agentSessionId: 'agent-backend',
				agentName: 'Backend',
				tabId: 'tab-1',
				action: 'focused',
				promptSent: true,
			});
		h = makeHarness({ executeRoute: execute });
		await start(h);
		h.service.submitUtterance('request');
		await vi.advanceTimersByTimeAsync(0);
		h.service.setScope({ kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-other' });
		await vi.advanceTimersByTimeAsync(750);
		expect(execute.mock.calls[1][0]).toMatchObject({
			target: { sessionId: 'agent-backend' },
			tabId: 'tab-1',
		});
	});

	it('gates Force Send on Settings and immediately retries an enabled pending send', async () => {
		let allowed = false;
		const execute = vi.fn<VoiceRouteExecutor>(async (_decision, context) => {
			if (!context.force) throw new VoiceDispatchBusyError('agent-backend', 'tab-1');
			return {
				agentSessionId: 'agent-backend',
				agentName: 'Backend',
				tabId: 'tab-1',
				action: 'focused',
				promptSent: true,
			};
		});
		h = makeHarness({ executeRoute: execute, getForceSendAllowed: () => allowed });
		await start(h);
		expect(h.service.setForceSend(true)).toBe(false);
		h.service.submitUtterance('request');
		await vi.advanceTimersByTimeAsync(0);
		allowed = true;
		expect(h.service.setForceSend(true)).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(execute.mock.calls[1][1].force).toBe(true);
		expect(h.service.getSendState().pending).toEqual([]);
		// Audio callbacks also accept another request while an earlier reply is pending.
		h.stt.callbacks?.onFinal('next request', 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(execute).toHaveBeenCalledTimes(3);
		expect(execute.mock.calls[2][1].force).toBe(true);
		allowed = false;
		h.service.submitUtterance('do not force this');
		await vi.advanceTimersByTimeAsync(0);
		expect(execute.mock.calls[3][1].force).toBeUndefined();
	});

	it('cancels pending delivery and the toggle when the session closes', async () => {
		const execute = vi
			.fn<VoiceRouteExecutor>()
			.mockRejectedValue(new VoiceDispatchBusyError('agent-backend', 'tab-1'));
		h = makeHarness({ executeRoute: execute, getForceSendAllowed: () => true });
		await start(h);
		h.service.submitUtterance('request');
		await vi.advanceTimersByTimeAsync(0);
		h.service.setForceSend(true);
		await h.service.stopSession('user');
		await vi.advanceTimersByTimeAsync(1500);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(h.service.getSendState()).toEqual({ forceSend: false, pending: [] });
	});

	it('ignores a busy receipt that arrives after the session has stopped', async () => {
		const gate = deferred();
		h = makeHarness({
			executeRoute: async () => {
				await gate.promise;
				throw new VoiceDispatchBusyError('agent-backend', 'tab-1');
			},
		});
		await start(h);
		h.service.submitUtterance('request');
		await vi.advanceTimersByTimeAsync(0);
		await h.service.stopSession('user');
		gate.resolve();
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.service.getState()).toBe('idle');
		expect(h.service.getSendState().pending).toEqual([]);
	});
});

describe('VoiceSessionService busy hold', () => {
	it('accepts another spoken message during a room round when busy hold is off', async () => {
		const execute = vi.fn<VoiceRouteExecutor>(async (_decision, context) => {
			context.onAccepted?.();
			return new Promise<VoiceDispatchResult>((_resolve, reject) => {
				context.signal?.addEventListener(
					'abort',
					() => reject(new VoiceDispatchError('cancelled')),
					{ once: true }
				);
			});
		});
		const h = makeHarness({ executeRoute: execute, getHoldWhileBusy: () => false });
		await h.service.startSession({ scope: { kind: 'group-chat', groupChatId: 'room' } });
		h.stt.callbacks?.onFinal('First request.', 0.9);
		await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
		h.stt.callbacks?.onPartial('Next request.', 0.5);
		h.stt.callbacks?.onFinal('Next request.', 0.9);
		await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
		expect(execute.mock.calls[1][0].prompt).toBe('Next request.');
		await h.service.stopSession();
	});

	afterEach(() => vi.useRealTimers());
	it('holds an already busy room and resumes automatically when it becomes idle', async () => {
		vi.useFakeTimers();
		let busy = true;
		const h = makeHarness({ getHoldWhileBusy: () => true, isScopeBusy: () => busy });
		await h.service.startSession({ scope: { kind: 'group-chat', groupChatId: 'room' } });
		expect(h.service.isListenPaused()).toBe(true);
		busy = false;
		await vi.advanceTimersByTimeAsync(250);
		expect(h.service.isListenPaused()).toBe(false);
		await h.service.stopSession();
	});
	it('never reopens a manually paused or push-to-talk microphone when busy ends', async () => {
		vi.useFakeTimers();
		let busy = true;
		const h = makeHarness({ getHoldWhileBusy: () => true, isScopeBusy: () => busy });
		await h.service.startSession({
			scope: { kind: 'group-chat', groupChatId: 'room' },
			paused: true,
		});
		busy = false;
		await vi.advanceTimersByTimeAsync(250);
		expect(h.service.isListenPaused()).toBe(true);
		h.service.setListening(true);
		expect(h.service.isListenPaused()).toBe(false);
		await h.service.stopSession();
	});
	it('keeps a mute made while an agent works through a switch to an idle agent', async () => {
		vi.useFakeTimers();
		const h = makeHarness({
			getHoldWhileBusy: () => true,
			isScopeBusy: (scope) => scope.kind === 'agent' && scope.sessionId === 'agent-backend',
		});
		await h.service.startSession({ scope: { kind: 'agent', sessionId: 'agent-backend' } });
		await vi.advanceTimersByTimeAsync(250);
		// Held for the agent, and the user's own switch has not moved.
		expect(h.service.getSnapshot()).toMatchObject({ listenPaused: true, micMuted: false });

		h.service.setListening(false);
		// The gate was already shut, so the mute itself is the news.
		expect(h.events.at(-1)).toMatchObject({ type: 'listen-gate', paused: true, micMuted: true });

		h.service.setScope({ kind: 'agent', sessionId: 'agent-api' });
		await vi.advanceTimersByTimeAsync(500);
		expect(h.service.getSnapshot()).toMatchObject({ listenPaused: true, micMuted: true });

		h.service.setListening(true);
		expect(h.service.getSnapshot()).toMatchObject({ listenPaused: false, micMuted: false });
		await h.service.stopSession('user');
	});
	it('applies a changed preference to a running busy session', async () => {
		vi.useFakeTimers();
		let hold = true;
		const h = makeHarness({ getHoldWhileBusy: () => hold, isScopeBusy: () => true });
		await start(h);
		expect(h.service.isListenPaused()).toBe(true);
		hold = false;
		await vi.advanceTimersByTimeAsync(250);
		expect(h.service.isListenPaused()).toBe(false);
		h.service.setListening(false);
		await vi.advanceTimersByTimeAsync(250);
		expect(h.service.isListenPaused()).toBe(true);
		await h.service.stopSession();
	});
	it('sends a room utterance verbatim without asking the routing brain', async () => {
		const h = makeHarness();
		await h.service.startSession({ scope: { kind: 'group-chat', groupChatId: 'room' } });
		h.brain.decision = {
			target: 'conductor',
			tabAction: 'current',
			prompt: 'rewritten',
			confidence: 1,
		};
		h.service.submitUtterance('Ask everyone to review this.');
		await vi.waitFor(() => expect(h.executor).toHaveBeenCalled());
		expect(h.executor.mock.calls[0][0]).toMatchObject({ prompt: 'Ask everyone to review this.' });
		expect(h.executor.mock.calls[0][1].scope).toEqual({ kind: 'group-chat', groupChatId: 'room' });
		expect(
			h.events.some(
				(event) => event.type === 'route-decision' && event.brainProviderId === 'group-chat-scope'
			)
		).toBe(true);
		await h.service.stopSession();
	});
});

describe('VoiceSessionService error cleanup and stop/start lifecycle races', () => {
	afterEach(() => vi.useRealTimers());

	it('cancels composer and pending sends on error without closing the microphone', async () => {
		vi.useFakeTimers();
		let calls = 0;
		const execute = vi.fn<VoiceRouteExecutor>(async () => {
			calls += 1;
			if (calls === 1) throw new VoiceDispatchBusyError('agent busy');
			return { accepted: true, message: 'ok', agentSessionId: 'agent-backend' };
		});
		const h = makeHarness({
			executeRoute: execute,
			getForceSendAllowed: () => true,
			getUtteranceComposerConfig: () => ({ settleMs: 1200 }),
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		await start(h);

		// Enqueue a pending send with its retry timer.
		h.service.submitUtterance('first request');
		await vi.advanceTimersByTimeAsync(1200);
		expect(h.service.getSendState().pending).toHaveLength(1);

		// Leave a partial utterance in the composer (acceptsAudio: true routes through composer).
		h.stt.callbacks?.onFinal('half finished thought', 0.9);
		expect(h.events.some((e) => e.type === 'partial-transcript' && Boolean(e.held))).toBe(true);

		// Trigger a recoverable provider error.
		h.stt.callbacks?.onError(new Error('temporary glitch'));

		expect(h.service.getState()).toBe('error');
		expect(h.service.getSendState().pending).toEqual([]);
		expect(h.service.getSendState().forceSend).toBe(false);
		expect(h.stt.stopped).toBe(false);
		expect(vi.getTimerCount()).toBe(0);

		// Advancing timers must not flush the composer fragment or retry the cleared send.
		await vi.advanceTimersByTimeAsync(5000);
		expect(execute).toHaveBeenCalledTimes(1);

		// A recoverable error can still be restarted cleanly.
		await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(h.service.getState()).toBe('listening');
		await h.service.stopSession('user');
	});

	it('cancels active speech playback and flushes the device when a session moves to error', async () => {
		const flushPlayback = vi.fn();
		const h = makeHarness({ flushPlayback });
		await start(h);

		h.stt.injectUtterance('tell me what happened.');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		h.tts.onChunk = () => {
			h.stt.callbacks?.onError(new Error('tts interrupted by stt error'));
		};
		await h.service.submitAgentReply({
			agentSessionId: 'agent-backend',
			tabId: 'tab-1',
			text: AGENT_REPLY,
		});

		expect(h.service.getState()).toBe('error');
		expect(h.types()).toContain('speak-start');
		expect(h.tts.cancelled).toBe(true);
		expect(flushPlayback).toHaveBeenCalledTimes(1);
		expect(h.events.filter((event) => event.type === 'speak-sentence').length).toBeLessThan(2);
		await h.service.stopSession('user');
	});

	it('flushes playback once on stop even when paused or using a text-only recognizer', async () => {
		const textOnlyFlush = vi.fn();
		const textOnly = makeHarness({ flushPlayback: textOnlyFlush });
		await start(textOnly);
		await textOnly.service.stopSession('user');
		expect(textOnlyFlush).toHaveBeenCalledTimes(1);

		const pausedFlush = vi.fn();
		const paused = makeHarness({ flushPlayback: pausedFlush });
		(paused.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		await paused.service.startSession({ scope: { kind: 'conductor' }, paused: true });
		await paused.service.stopSession('user');
		expect(pausedFlush).toHaveBeenCalledTimes(1);
	});

	it('ignores late provider callbacks from a failed turn after error', async () => {
		const routeGate = deferred();
		const h = makeHarness();
		h.brain.routeGate = routeGate.promise;
		await start(h);

		h.stt.injectUtterance('open the logs.');
		await vi.waitFor(() => expect(h.brain.contexts).toHaveLength(1));

		h.stt.callbacks?.onError(new Error('connection lost'));
		expect(h.service.getState()).toBe('error');

		routeGate.resolve();
		await Promise.resolve();
		await Promise.resolve();

		expect(h.executor).not.toHaveBeenCalled();
		expect(h.service.getState()).toBe('error');
		await h.service.stopSession('user');
	});

	it('waits for an in-flight stopSession before starting a new session', async () => {
		const h = makeHarness();
		const order: string[] = [];
		const stopGate = deferred();
		const origStart = h.stt.start.bind(h.stt);
		const origStop = h.stt.stop.bind(h.stt);
		h.stt.start = vi.fn(async (cb) => {
			order.push('stt.start');
			return origStart(cb);
		});
		h.stt.stop = vi.fn(async () => {
			order.push('stt.stop:begin');
			await stopGate.promise;
			order.push('stt.stop:end');
			return origStop();
		});

		await start(h);
		const stopping = h.service.stopSession('user');
		const restarting = h.service.startSession({ scope: { kind: 'conductor' } });

		await vi.waitFor(() => expect(h.stt.stop).toHaveBeenCalledTimes(1));
		expect(h.stt.start).toHaveBeenCalledTimes(1);

		stopGate.resolve();
		await Promise.all([stopping, restarting]);

		expect(h.stt.start).toHaveBeenCalledTimes(2);
		expect(order).toEqual(['stt.start', 'stt.stop:begin', 'stt.stop:end', 'stt.start']);
		expect(h.service.getState()).toBe('listening');
		stopGate.resolve();
	});

	it('deduplicates concurrent stopSession calls and awaits the same teardown', async () => {
		const h = makeHarness();
		const stopGate = deferred();
		let stopFinished = false;
		const origStop = h.stt.stop.bind(h.stt);
		h.stt.stop = vi.fn(async () => {
			await stopGate.promise;
			stopFinished = true;
			return origStop();
		});

		await start(h);
		const firstStop = h.service.stopSession('user');
		const secondStop = h.service.stopSession('stop-word');

		await vi.waitFor(() => expect(h.stt.stop).toHaveBeenCalledTimes(1));
		let secondResolved = false;
		void secondStop.then(() => {
			secondResolved = true;
		});
		await Promise.resolve();
		expect(secondResolved).toBe(false);

		stopGate.resolve();
		await Promise.all([firstStop, secondStop]);

		expect(stopFinished).toBe(true);
		expect(h.stt.stop).toHaveBeenCalledTimes(1);
		expect(h.service.getState()).toBe('idle');
	});

	it('leaves no live recognizer or timers when dispose runs during an in-flight startSession', async () => {
		vi.useFakeTimers();
		const h = makeHarness();
		const startGate = deferred();
		const origStart = h.stt.start.bind(h.stt);
		const origStop = h.stt.stop.bind(h.stt);
		h.stt.start = vi.fn(async (cb) => {
			await startGate.promise;
			return origStart(cb);
		});
		h.stt.stop = vi.fn(async () => origStop());

		const starting = h.service.startSession({ scope: { kind: 'conductor' } });
		await vi.waitFor(() => expect(h.stt.start).toHaveBeenCalledTimes(1));

		const disposing = h.service.dispose();
		startGate.resolve();
		await Promise.all([starting, disposing]);

		expect(h.service.getState()).toBe('idle');
		expect(h.stt.stopped).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reports stt.stop() failure on an aborted start without rejecting startSession', async () => {
		const h = makeHarness();
		const startGate = deferred();
		const origStart = h.stt.start.bind(h.stt);
		const stopError = new Error('device busy on abort');
		h.stt.start = vi.fn(async (cb) => {
			await startGate.promise;
			return origStart(cb);
		});
		h.stt.stop = vi.fn(async () => {
			throw stopError;
		});

		const starting = h.service.startSession({ scope: { kind: 'conductor' } });
		await vi.waitFor(() => expect(h.stt.start).toHaveBeenCalledTimes(1));

		const disposing = h.service.dispose();
		startGate.resolve();
		const snapshot = await starting;
		await disposing;

		expect(snapshot.state).toBe('idle');
		expect(captureException).toHaveBeenCalledWith(stopError, {
			context: 'acappella.abortedStart',
			providerId: 'fake-stt',
		});
	});

	it('does not let an overtaken start stop the newer session recognizer', async () => {
		const h = makeHarness();
		const start1Gate = deferred();
		const start2Gate = deferred();
		let startCall = 0;
		let recognizerActive = false;
		const origStart = h.stt.start.bind(h.stt);
		const origStop = h.stt.stop.bind(h.stt);
		h.stt.start = vi.fn(async (cb) => {
			startCall += 1;
			if (startCall === 1) {
				await start1Gate.promise;
			} else {
				await start2Gate.promise;
			}
			recognizerActive = true;
			return origStart(cb);
		});
		h.stt.stop = vi.fn(async () => {
			recognizerActive = false;
			return origStop();
		});

		const first = h.service.startSession({ scope: { kind: 'conductor' } });
		await vi.waitFor(() => expect(h.stt.start).toHaveBeenCalledTimes(1));

		const second = h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-2' },
		});
		await vi.waitFor(() => expect(h.stt.start).toHaveBeenCalledTimes(2));
		expect(h.stt.stop).toHaveBeenCalledTimes(1);

		start2Gate.resolve();
		const secondSnapshot = await second;
		expect(secondSnapshot.state).toBe('listening');
		expect(recognizerActive).toBe(true);

		start1Gate.resolve();
		await first;

		expect(h.stt.stop).toHaveBeenCalledTimes(1);
		expect(recognizerActive).toBe(true);
		expect(h.service.getState()).toBe('listening');
		expect(h.service.getSnapshot().scope).toEqual({ kind: 'agent', sessionId: 'agent-2' });

		h.stt.injectUtterance('run tests');
		await vi.waitFor(() =>
			expect(h.events.some((e) => e.type === 'final-transcript' && e.text === 'run tests')).toBe(
				true
			)
		);
		await h.service.stopSession('user');
	});

	it('waits for every in-flight start in dispose even when a newer start finishes first', async () => {
		vi.useFakeTimers();
		const h = makeHarness();
		const start1Gate = deferred();
		const start2Gate = deferred();
		let startCall = 0;
		const origStart = h.stt.start.bind(h.stt);
		const origStop = h.stt.stop.bind(h.stt);
		h.stt.start = vi.fn(async (cb) => {
			startCall += 1;
			if (startCall === 1) {
				await start1Gate.promise;
			} else {
				await start2Gate.promise;
			}
			return origStart(cb);
		});
		h.stt.stop = vi.fn(async () => origStop());

		const first = h.service.startSession({ scope: { kind: 'conductor' } });
		await vi.waitFor(() => expect(h.stt.start).toHaveBeenCalledTimes(1));

		const second = h.service.startSession({ scope: { kind: 'conductor' } });
		await vi.waitFor(() => expect(h.stt.start).toHaveBeenCalledTimes(2));

		let disposed = false;
		const disposing = h.service.dispose().then(() => {
			disposed = true;
		});

		start2Gate.resolve();
		await second;
		await Promise.resolve();
		await Promise.resolve();
		expect(disposed).toBe(false);

		start1Gate.resolve();
		await Promise.all([first, disposing]);

		expect(disposed).toBe(true);
		expect(h.service.getState()).toBe('idle');
		expect(h.stt.stopped).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('stops the recognizer if an overtaken start finishes after the newer start failed', async () => {
		const h = makeHarness();
		const start1Gate = deferred();
		let startCall = 0;
		let recognizerActive = false;
		const origStart = h.stt.start.bind(h.stt);
		const origStop = h.stt.stop.bind(h.stt);
		h.stt.start = vi.fn(async (cb) => {
			startCall += 1;
			if (startCall === 1) {
				await start1Gate.promise;
				recognizerActive = true;
				return origStart(cb);
			}
			throw new Error('mic busy');
		});
		h.stt.stop = vi.fn(async () => {
			recognizerActive = false;
			return origStop();
		});

		const first = h.service.startSession({ scope: { kind: 'conductor' } });
		await vi.waitFor(() => expect(h.stt.start).toHaveBeenCalledTimes(1));

		const secondSnapshot = await h.service.startSession({ scope: { kind: 'conductor' } });
		expect(secondSnapshot.state).toBe('error');
		expect(h.stt.stop).toHaveBeenCalledTimes(1);

		start1Gate.resolve();
		await first;

		expect(h.service.getState()).toBe('error');
		expect(h.stt.stop).toHaveBeenCalledTimes(2);
		expect(recognizerActive).toBe(false);
	});

	it('reports cancellation to the wake microphone handoff after teardown finishes', async () => {
		const startup = deferred();
		const stopping = deferred();
		const h = makeHarness();
		const startStt = vi.spyOn(h.stt, 'start').mockReturnValue(startup.promise);
		const stopStt = vi.spyOn(h.stt, 'stop').mockReturnValue(stopping.promise);
		const completed = vi.fn();
		const pending = h.service.startSession({ scope: { kind: 'conductor' }, source: 'wake-word' });
		void pending.then(completed);
		await vi.waitFor(() => expect(startStt).toHaveBeenCalledOnce());

		const stop = h.service.stopSession('shutdown');
		expect(stopStt).toHaveBeenCalledOnce();
		startup.resolve();
		await startup.promise;
		await Promise.resolve();
		expect(completed).not.toHaveBeenCalled();

		stopping.resolve();
		await stop;
		await expect(pending).resolves.toMatchObject({ state: 'idle' });
		expect(h.types()).not.toContain('listen-start');
	});

	it('aborts startSession without emitting wake when stillRequested becomes false during teardown', async () => {
		const h = makeHarness();
		await h.service.startSession({ scope: { kind: 'conductor' } });
		h.events.length = 0;

		const stopping = deferred();
		vi.spyOn(h.stt, 'stop').mockReturnValueOnce(stopping.promise);
		const startStt = vi.spyOn(h.stt, 'start');

		let requested = true;
		const pending = h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-2' },
			stillRequested: () => requested,
		});
		requested = false;
		stopping.resolve();

		await expect(pending).resolves.toMatchObject({ state: 'idle' });
		expect(startStt).not.toHaveBeenCalled();
		expect(h.types()).not.toContain('wake');
		expect(h.types()).not.toContain('listen-start');
	});
});

describe('VoiceSessionService rapid commands', () => {
	afterEach(() => vi.useRealTimers());

	function landing(): Awaited<ReturnType<VoiceOperatorExecutor>> {
		return {
			ok: true,
			spoken: 'Backend, Auth.',
			landing: {
				agentSessionId: 'agent-backend',
				agentName: 'Backend',
				tabId: 'tab-1',
				tabName: 'Auth',
				action: 'focused',
			},
		};
	}

	/** A recogniser that hears a room, so finals go through the 900 ms composer. */
	function roomHarness(overrides: Parameters<typeof makeHarness>[0] = {}) {
		const operate = vi.fn<VoiceOperatorExecutor>(async () => landing());
		const refineTranscript = vi.fn(async (text: string) => text);
		const h = makeHarness({
			operate,
			refineTranscript,
			getUtteranceComposerConfig: () => ({ settleMs: 900 }),
			getHoldWhileBusy: () => true,
			...overrides,
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		return { h, operate, refineTranscript };
	}

	it('runs an Operator command the moment it is heard, not after the settle window', async () => {
		vi.useFakeTimers();
		const { h, operate, refineTranscript } = roomHarness();
		await start(h);

		h.stt.callbacks?.onFinal('next unread', 0.9);
		// A fraction of the 900 ms window: the command must not be waiting on it.
		for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10);

		expect(operate).toHaveBeenCalledWith(
			{ kind: 'navigate', request: { action: 'unread', direction: 'next' } },
			expect.anything()
		);
		// Matched exactly, so the vocabulary model is not asked to fix it.
		expect(refineTranscript).not.toHaveBeenCalled();
		await h.service.stopSession('user');
	});

	it('still waits out the window for an ordinary request', async () => {
		vi.useFakeTimers();
		const { h, refineTranscript } = roomHarness();
		await start(h);

		h.stt.callbacks?.onFinal('look at the auth module', 0.9);
		for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10);
		expect(h.executor).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(900);
		for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10);
		expect(refineTranscript).toHaveBeenCalledTimes(1);
		expect(h.executor).toHaveBeenCalledTimes(1);
		await h.service.stopSession('user');
	});

	it('keeps the microphone open through an Operator command with the busy hold on', async () => {
		// Closing it for the turn and reopening it after cost the first ~120 ms of
		// the next command, which is exactly where rapid speech starts.
		const { h, operate } = roomHarness();
		await start(h);

		h.service.submitUtterance('next unread');
		await vi.waitFor(() => expect(operate).toHaveBeenCalled());
		await vi.waitFor(() => expect(h.service.getState()).toBe('listening'));

		expect(h.types()).not.toContain('listen-gate');
		expect(h.service.isListenPaused()).toBe(false);
		await h.service.stopSession('user');
	});

	it('still holds the microphone shut while a dispatched agent works', async () => {
		const { h } = roomHarness();
		// Text in, so the request goes without waiting out the composer.
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = false;
		await start(h);

		h.service.submitUtterance('what changed in the auth module');
		await vi.waitFor(() => expect(h.types()).toContain('dispatch'));

		expect(h.service.getState()).toBe('dispatching');
		expect(h.service.isListenPaused()).toBe(true);
		await h.service.stopSession('user');
	});

	it('runs an Operator command instead of folding it into a pending send', async () => {
		// The live bug: the first request went pending on a busy agent, and every
		// command said afterwards silently joined that prompt.
		vi.useFakeTimers();
		const execute = vi
			.fn<VoiceRouteExecutor>()
			.mockRejectedValue(new VoiceDispatchBusyError('agent-backend', 'tab-1'));
		const { h, operate } = roomHarness({
			executeRoute: execute,
			isDispatchTargetBusy: () => true,
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = false;
		h.brain.decision.prompt = 'first request';
		await start(h);

		h.service.submitUtterance('first request');
		await vi.advanceTimersByTimeAsync(0);
		expect(h.service.getSendState().pending).toHaveLength(1);

		h.service.submitUtterance('next unread');
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(0);

		expect(operate).toHaveBeenCalledWith(
			{ kind: 'navigate', request: { action: 'unread', direction: 'next' } },
			expect.anything()
		);
		expect(h.service.getSendState().pending[0].text).toBe('first request');
		await h.service.stopSession('user');
	});

	it('retries a pending send without moving the session or the microphone while the agent is busy', async () => {
		vi.useFakeTimers();
		let busy = true;
		const execute = vi.fn<VoiceRouteExecutor>(async () => {
			if (busy) throw new VoiceDispatchBusyError('agent-backend', 'tab-1');
			return {
				agentSessionId: 'agent-backend',
				agentName: 'Backend',
				tabId: 'tab-1',
				action: 'focused',
				promptSent: true,
			};
		});
		const h = makeHarness({
			executeRoute: execute,
			getHoldWhileBusy: () => true,
			isDispatchTargetBusy: () => busy,
		});
		await start(h);
		h.service.submitUtterance('request');
		await vi.advanceTimersByTimeAsync(0);
		expect(h.service.getSendState().pending).toHaveLength(1);
		h.events.length = 0;
		takeEdges();

		// Several retry periods: no turn walked, no gate, no reopened floor.
		await vi.advanceTimersByTimeAsync(750 * 4);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(takeEdges()).toEqual([]);
		expect(h.types()).not.toContain('listen-gate');
		expect(h.types()).not.toContain('listen-start');

		busy = false;
		await vi.advanceTimersByTimeAsync(750);
		expect(execute).toHaveBeenCalledTimes(2);
		expect(h.service.getSendState().pending).toEqual([]);
		expect(h.types()).toContain('dispatch');
		await h.service.stopSession('user');
	});
});

describe('VoiceSessionService early look', () => {
	afterEach(() => vi.useRealTimers());

	const NEXT_TAB = { kind: 'navigate', request: { action: 'tab', direction: 'next' } };

	/**
	 * Every gate open: Conductor mode with an Operator, a recogniser that hears a
	 * room, this computer's microphone, Open mic. A walk lands quietly, so a turn
	 * ends with no speech and the floor comes straight back.
	 */
	function earlyHarness(overrides: Parameters<typeof makeHarness>[0] = {}) {
		let mode: VoiceListenMode = 'hands-free';
		const operate = vi.fn<VoiceOperatorExecutor>(async () => ({
			ok: true,
			spoken: 'Next tab.',
			quiet: true,
		}));
		const refineTranscript = vi.fn(async (text: string) => text);
		const h = makeHarness({
			operate,
			refineTranscript,
			getUtteranceComposerConfig: () => ({ settleMs: 900, sendPhrases: ['send it'] }),
			getListenMode: () => mode,
			persistListenMode: (next) => {
				mode = next;
			},
			getWakePhrase: () => 'Hey Jarvis',
			...overrides,
		});
		(h.stt as unknown as { acceptsAudio: boolean }).acceptsAudio = true;
		return { h, operate, refineTranscript };
	}

	/** A recogniser's peek at the open utterance. */
	const reads = (text: string | null) => vi.fn(async () => text);

	/** Let a turn run out: a few ms, far inside the settle window and the count window. */
	async function settleTurn(): Promise<void> {
		for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10);
	}

	it('ends an utterance at its pause when the words so far are an instant command', async () => {
		vi.useFakeTimers();
		vi.mocked(logger.info).mockClear();
		const { h } = earlyHarness();
		await start(h);
		const peek = vi.fn(async () => {
			await new Promise((resolve) => setTimeout(resolve, 40));
			return 'next tab';
		});

		const answer = h.service.endsAtPause(peek);
		await vi.advanceTimersByTimeAsync(40);

		await expect(answer).resolves.toBe(true);
		const lines = vi
			.mocked(logger.info)
			.mock.calls.map(([line]) => String(line))
			.filter((line) => line.startsWith('Early look'));
		expect(lines).toEqual([expect.stringContaining('(peek 40 ms)')]);
		await h.service.stopSession('user');
	});

	it('says no with the setting off, without decoding a peek', async () => {
		const { h } = earlyHarness({ getEarlyCommands: () => false });
		await start(h);
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});

	it('says no when the session is not listening', async () => {
		const { h } = earlyHarness();
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});

	it('says no in Agent mode with commands in every mode off', async () => {
		const { h } = earlyHarness({ getCommandsInEveryMode: () => false });
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			source: 'hotkey',
		});
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});

	it('says no in a document conversation, where words are content', async () => {
		const { h } = earlyHarness();
		await h.service.startSession({
			scope: { kind: 'document', sessionId: 'agent-backend', path: '/repo/README.md' },
			source: 'hotkey',
		});
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});

	it('ends a command at its pause in Tab mode, and never an escaped one', async () => {
		const { h } = earlyHarness();
		await h.service.startSession({
			scope: { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-1' },
			source: 'hotkey',
		});

		await expect(h.service.endsAtPause(reads('next tab'))).resolves.toBe(true);
		await expect(h.service.endsAtPause(reads('literally next tab'))).resolves.toBe(false);
	});

	it('says no on a session wired without an Operator', async () => {
		const { h } = earlyHarness({ operate: undefined });
		await start(h);
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});

	it('says no while the composer holds part of a thought', async () => {
		vi.useFakeTimers();
		const { h } = earlyHarness();
		await start(h);
		h.stt.callbacks?.onFinal('look at the auth module', 0.9);
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
		await h.service.stopSession('user');
	});

	it('says no while a push-to-talk key is held', async () => {
		const { h } = earlyHarness();
		await start(h);
		h.service.setListening(true, { hold: true });
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});

	it("says no on a paired device's microphone", async () => {
		const { h } = earlyHarness();
		await h.service.startSession({
			scope: { kind: 'conductor' },
			source: 'hotkey',
			origin: { kind: 'remote', deviceId: 'phone-1', deviceName: 'Phone' },
		});
		const peek = reads('next tab');

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).not.toHaveBeenCalled();
	});

	it('says no while a Wake word session sleeps, and reads past the phrase once awake', async () => {
		const { h } = earlyHarness();
		await start(h);
		h.service.setListenMode('wake-word');
		const asleep = reads('Hey Jarvis, next tab');

		await expect(h.service.endsAtPause(asleep)).resolves.toBe(false);
		expect(asleep).not.toHaveBeenCalled();

		h.service.setListening(true);
		await expect(h.service.endsAtPause(reads('Hey Jarvis, next tab'))).resolves.toBe(true);
	});

	it('reads a send phrase off the end, as the composer will', async () => {
		const { h } = earlyHarness();
		await start(h);

		await expect(h.service.endsAtPause(reads('next tab send it'))).resolves.toBe(true);
		await expect(h.service.endsAtPause(reads('send it'))).resolves.toBe(false);
	});

	it('says no when the peek has nothing to read', async () => {
		const { h } = earlyHarness();
		await start(h);

		await expect(h.service.endsAtPause(reads(null))).resolves.toBe(false);
		await expect(h.service.endsAtPause(reads(''))).resolves.toBe(false);
	});

	it('says no to words that are not a command safe to run at once', async () => {
		const { h } = earlyHarness();
		await start(h);

		for (const words of [
			'look at the auth module',
			'open a new tab',
			'close this tab',
			'run git status in the terminal',
		]) {
			await expect(h.service.endsAtPause(reads(words)), words).resolves.toBe(false);
		}
	});

	it('says no to a command that could still grow into another', async () => {
		const { h } = earlyHarness({
			getRoster: () => [
				...makeRoster(),
				{
					sessionId: 'agent-backend-api',
					name: 'Backend API',
					agentType: 'claude-code',
					cwd: '/repo',
					tabs: [],
				},
			],
		});
		await start(h);

		for (const words of ['next', 'next tab and', 'go to backend']) {
			await expect(h.service.endsAtPause(reads(words)), words).resolves.toBe(false);
		}
		await expect(h.service.endsAtPause(reads('go to backend api'))).resolves.toBe(true);
	});

	it('asks again after the peek: a fragment that lands while it decodes wins', async () => {
		vi.useFakeTimers();
		const { h } = earlyHarness();
		await start(h);
		const peek = vi.fn(async () => {
			h.stt.callbacks?.onFinal('look at the auth module', 0.9);
			return 'next tab';
		});

		await expect(h.service.endsAtPause(peek)).resolves.toBe(false);
		expect(peek).toHaveBeenCalledTimes(1);
		await h.service.stopSession('user');
	});

	describe('the turn telemetry', () => {
		beforeEach(() => resetTurnMetrics());

		/** A peek that takes `ms` to decode and reads `text`. */
		const slowRead = (text: string | null, ms: number) =>
			vi.fn(async () => {
				await new Promise((resolve) => setTimeout(resolve, ms));
				return text;
			});

		it('files a quiet command that ended at its pause, with the peek decode time', async () => {
			vi.useFakeTimers();
			const { h } = earlyHarness();
			await start(h);
			const answer = h.service.endsAtPause(slowRead('next tab', 40));
			await vi.advanceTimersByTimeAsync(40);
			await expect(answer).resolves.toBe(true);

			h.service.noteSpeechEnd('early');
			h.stt.callbacks?.onFinal('next tab', 0.9);
			await settleTurn();

			expect(lastTurn()).toMatchObject({ ending: 'early', peekMs: 40 });
			expect(lastTurn()?.endingRow?.formatted).toBe('at a pause (peek 40.00ms)');
			await h.service.stopSession('user');
		});

		it('keeps the peek of a look that said no on a turn that ended on silence', async () => {
			vi.useFakeTimers();
			const { h } = earlyHarness();
			await start(h);
			const answer = h.service.endsAtPause(slowRead('next', 30));
			await vi.advanceTimersByTimeAsync(30);
			await expect(answer).resolves.toBe(false);

			h.service.noteSpeechEnd('silence');
			h.stt.callbacks?.onFinal('next tab', 0.9);
			await settleTurn();

			expect(lastTurn()).toMatchObject({ ending: 'silence', peekMs: 30 });
			await h.service.stopSession('user');
		});

		it('does not credit a peek that resolved after its utterance ended to the next one', async () => {
			vi.useFakeTimers();
			const { h } = earlyHarness();
			await start(h);
			// The look starts, then the utterance ends on silence before it answers.
			const late = h.service.endsAtPause(slowRead('next tab', 50));
			h.service.noteSpeechEnd('silence');
			h.stt.callbacks?.onFinal('next tab', 0.9);
			await vi.advanceTimersByTimeAsync(50);
			await late;
			await settleTurn();
			expect(lastTurn()?.ending).toBe('silence');
			expect(lastTurn()?.peekMs).toBeUndefined();

			// The next utterance had no look of its own.
			h.service.noteSpeechEnd('silence');
			h.stt.callbacks?.onFinal('previous tab', 0.9);
			await settleTurn();
			expect(turnHistory()).toHaveLength(2);
			expect(lastTurn()?.ending).toBe('silence');
			expect(lastTurn()?.peekMs).toBeUndefined();
			await h.service.stopSession('user');
		});
	});

	describe('a count said after the pause', () => {
		/** Say a sentence the way the audio pipeline delivers one: the ending, then the final. */
		function say(h: Harness, text: string, ending: 'early' | 'silence' = 'silence'): void {
			h.service.noteSpeechEnd(ending);
			h.stt.callbacks?.onFinal(text, 0.9);
		}

		it('runs the walk the rest of the times when the count comes inside the window', async () => {
			vi.useFakeTimers();
			const { h, operate, refineTranscript } = earlyHarness();
			await start(h);
			say(h, 'next tab', 'early');
			await settleTurn();
			expect(operate).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(COUNT_TOP_UP_WINDOW_MS - 500);
			say(h, 'twice');
			// Far inside the 900 ms settle window: the count is a whole command.
			await settleTurn();

			expect(operate).toHaveBeenCalledTimes(2);
			expect(operate.mock.calls[1][0]).toEqual(NEXT_TAB);
			expect(refineTranscript).not.toHaveBeenCalled();
			expect(h.executor).not.toHaveBeenCalled();
			await h.service.stopSession('user');
		});

		it('counts the walk that already ran toward "three times"', async () => {
			vi.useFakeTimers();
			const { h, operate } = earlyHarness();
			await start(h);
			say(h, 'next tab', 'early');
			await settleTurn();

			say(h, 'three times');
			await settleTurn();

			expect(operate).toHaveBeenCalledTimes(3);
			await h.service.stopSession('user');
		});

		it('hears the count as ordinary speech once the window has passed', async () => {
			vi.useFakeTimers();
			const { h, operate } = earlyHarness();
			await start(h);
			say(h, 'next tab', 'early');
			await settleTurn();

			await vi.advanceTimersByTimeAsync(COUNT_TOP_UP_WINDOW_MS + 1);
			say(h, 'twice');
			await settleTurn();
			expect(operate).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(900);
			await settleTurn();
			expect(operate).toHaveBeenCalledTimes(1);
			expect(h.executor).toHaveBeenCalledTimes(1);
			await h.service.stopSession('user');
		});

		it('opens no window after a walk that ended on its silence', async () => {
			vi.useFakeTimers();
			const { h, operate } = earlyHarness();
			await start(h);
			say(h, 'next tab');
			await settleTurn();

			say(h, 'twice');
			await vi.advanceTimersByTimeAsync(900);
			await settleTurn();

			expect(operate).toHaveBeenCalledTimes(1);
			expect(h.executor).toHaveBeenCalledTimes(1);
			await h.service.stopSession('user');
		});

		it('closes the window on any other sentence', async () => {
			vi.useFakeTimers();
			const { h, operate } = earlyHarness();
			await start(h);
			say(h, 'next tab', 'early');
			await settleTurn();
			say(h, 'collapse the left panel');
			await settleTurn();
			expect(operate).toHaveBeenCalledTimes(2);

			say(h, 'twice');
			await vi.advanceTimersByTimeAsync(900);
			await settleTurn();

			expect(operate).toHaveBeenCalledTimes(2);
			await h.service.stopSession('user');
		});

		it('repeats the whole count on "again", as after "next tab twice" said in one breath', async () => {
			vi.useFakeTimers();
			const { h, operate } = earlyHarness();
			await start(h);
			say(h, 'next tab', 'early');
			await settleTurn();
			say(h, 'twice');
			await settleTurn();
			expect(operate).toHaveBeenCalledTimes(2);

			say(h, 'again');
			await settleTurn();

			expect(operate).toHaveBeenCalledTimes(4);
			expect(operate.mock.calls.map(([action]) => action)).toEqual([
				NEXT_TAB,
				NEXT_TAB,
				NEXT_TAB,
				NEXT_TAB,
			]);
			await h.service.stopSession('user');
		});
	});
});
