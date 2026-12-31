/**
 * useCrossAgentDispatch
 *
 * Owns the renderer side of the cross-agent `@mention` pipeline (Phase 03):
 *
 * 1. `sendCrossAgentRequest` windows the source transcript with the Phase-02
 *    heuristics and fires `window.maestro.crossAgent.send(...)`. It's
 *    fire-and-forget: the source chat is never blocked.
 * 2. On mount it subscribes to `window.maestro.crossAgent.onChunk`. As chunks
 *    stream back, it accumulates text per `requestId` and appends/updates a
 *    single `source: 'ai'` LogEntry on the SOURCE tab, stamped with
 *    `metadata.crossAgent` provenance so Phase 04 can render the attribution
 *    pill.
 *
 * Mount the hook once (App-level) so the subscription is a singleton. The send
 * side is a plain module function, not a hook member, because the queue drain
 * dispatches a deferred consult from outside React - see
 * `services/crossAgentMentions` for who calls it and when.
 */

import { useCallback, useEffect, useRef } from 'react';
import type { HistoryEntry, LogEntry, Session, ToolType } from '../../types';
import { updateSessionWith, useSessionStore } from '../../stores/sessionStore';
import { useCrossAgentInFlightStore } from '../../stores/crossAgentInFlightStore';
import { createTab } from '../../utils/tabHelpers';
import { generateId } from '../../utils/ids';
import { updateProviderSlot } from '../../utils/providerTabSessions';
import { logger } from '../../utils/logger';
import { truncateAtWordBoundary } from '../../../shared/formatters';
import {
	CONSULT_SUBJECT_MAX_LENGTH,
	CONSULT_SUMMARY_MAX_LENGTH,
	deriveConsultSubject,
	inferContextStrategy,
	selectContextWindow,
} from '../../../shared/crossAgentContext';
import { parseSynopsis } from '../../../shared/synopsis';
import { settleConsultHold } from '../../services/crossAgentConsultHold';
import { requestConsultTabAutoName } from '../../services/tabAutoNaming';
import type {
	CrossAgentResponseChunk,
	CrossAgentTranscriptEntry,
} from '../../../shared/crossAgentTypes';

/**
 * The subset of `spawnBackgroundSynopsis` (see `useAgentExecution`) this hook
 * needs to condense a finished consult. Kept as a local structural type so the
 * dispatch hook doesn't take a dependency on the agent-execution module.
 */
export type SpawnBackgroundSynopsisFn = (
	sessionId: string,
	cwd: string,
	resumeAgentSessionId: string,
	prompt: string,
	toolType?: ToolType,
	sessionConfig?: {
		customArgs?: string;
		customEnvVars?: Record<string, string>;
		customModel?: string;
		customContextWindow?: number;
		enableMaestroP?: boolean;
		maestroPMode?: 'interactive' | 'dynamic';
		maestroPPath?: string;
		sessionSshRemoteConfig?: {
			enabled: boolean;
			remoteId: string | null;
			workingDirOverride?: string;
		};
	}
) => Promise<{ success: boolean; response?: string }>;

/**
 * Prompt for the post-consult summary pass. Resumes the consulted agent's own
 * session (so it still has the full Q&A in context) and asks it to condense its
 * OWN answer into the `**Summary:** / **Details:**` shape `parseSynopsis`
 * understands. We deliberately do NOT reuse the Auto Run synopsis prompt: that
 * one synopsizes "work done in a session" and returns NOTHING_TO_REPORT for an
 * advice-only turn (no tools) - exactly the common consult case - which would
 * leave the detail view showing the raw response we're trying to condense.
 */
const CONSULT_SUMMARY_PROMPT =
	'You were just consulted by another agent and gave the response above. ' +
	'Summarize YOUR OWN response for a history log, in EXACTLY this format:\n\n' +
	'**Summary:** [one sentence naming what you advised or concluded]\n' +
	'**Details:** [2-4 sentences capturing the key points, recommendations, and any caveats]\n\n' +
	'Do not restate the question. Do not add anything outside those two sections.';

/** Options for a single cross-agent dispatch (one resolved target). */
export interface SendCrossAgentRequestOptions {
	/** The agent the user typed the mention in. */
	sourceSessionId: string;
	/** Display name of the source (calling) agent, for the target's consult tab + history. */
	sourceAgentName: string;
	/** The AI tab within the source agent. */
	sourceTabId: string;
	/** The resolved target agent (session) to consult. */
	targetSessionId: string;
	/** The user's message (still contains the `@target` token). */
	userPrompt: string;
	/** The source tab's logs (windowed before sending). */
	sourceLogs: LogEntry[];
	/**
	 * The source agent's working directory. Forwarded so the consulted agent can
	 * be told it may READ files here to inform its answer (it runs in its own
	 * cwd, so this is the only pointer it has to the user's project).
	 */
	sourceCwd?: string;
	/**
	 * The source turn's final answer, when this request is a HAND-OFF rather than
	 * a consult (see services/crossAgentHandoff). `sourceLogs` is then the
	 * transcript BEFORE that turn, so the answer is not sent twice.
	 */
	handoffAnswer?: string;
	/** Drop the request unasked if it is still waiting its turn at this time (epoch ms). */
	startBefore?: number;
	/**
	 * Called once with the finished answer. A typed `@mention` needs nothing here
	 * (the streamed bubble IS the delivery), but a consult asked for over the CLI
	 * has to hand the text back to a caller that is blocked waiting for it, so
	 * `maestro-cli ask` rides this instead of growing a second dispatch path.
	 *
	 * Guaranteed to fire exactly once per request, including for a failure that
	 * lands before `crossAgent.send` resolves - see `completedRequests`.
	 */
	onComplete?: (completion: CrossAgentCompletion) => void;
}

/**
 * The terminal state of one consult: what the target said, and why it stopped
 * if it stopped early. Handed to {@link SendCrossAgentRequestOptions.onComplete}.
 */
export interface CrossAgentCompletion {
	/** Accumulated answer text (may be empty when the consult failed outright). */
	text: string;
	/** Failure reason, when the consult errored. */
	error?: string;
	/** The user pressed Stop; not a failure of the target agent. */
	canceled?: boolean;
	/** The consult tab on the target that holds the persisted answer. */
	targetTabId?: string;
	/** The target's provider session id, when one was captured. */
	targetAgentSessionId?: string;
}

/**
 * Pure: the note explaining why a consult ended, or null when it simply
 * finished. The attribution header only carries `error` in an `sr-only` span, so
 * the reason has to reach the bubble body or the user never sees it.
 *
 * Stop and failure are deliberately worded apart: the user pressing Stop is not
 * the target agent failing to answer, and reporting it as one blames the wrong
 * party for something the user chose.
 */
export function crossAgentTerminationNote(chunk: CrossAgentResponseChunk): string | null {
	if (chunk.canceled) return `⏹ ${chunk.targetAgentName} was stopped.`;
	if (chunk.error) return `⚠️ ${chunk.targetAgentName} could not respond: ${chunk.error}`;
	return null;
}

/**
 * Pure: fold a chunk's text into the prior accumulation and resolve what should
 * be displayed. Exported for unit testing.
 *
 * Three cases:
 * - finished cleanly: the accumulated text, verbatim.
 * - ended early, nothing accumulated: the termination note on its own.
 * - ended early WITH partial text (a stopped or timed-out consult that had
 *   already said something): the partial, followed by the note. Dropping either
 *   one loses information.
 */
export function accumulateCrossAgentChunk(
	prior: string,
	chunk: CrossAgentResponseChunk
): { accumulated: string; displayText: string } {
	const accumulated = prior + (chunk.chunk ?? '');
	const note = crossAgentTerminationNote(chunk);
	if (!note) return { accumulated, displayText: accumulated };
	return {
		accumulated,
		displayText: accumulated ? `${accumulated}\n\n${note}` : note,
	};
}

/**
 * Pure: build the source-tab LogEntry for a cross-agent response. `source` is
 * 'ai' for now (Phase 04 introduces distinct cross-agent styling); provenance
 * lives on `metadata.crossAgent`. Exported for unit testing.
 */
export function buildCrossAgentLogEntry(
	logEntryId: string,
	timestamp: number,
	displayText: string,
	chunk: CrossAgentResponseChunk
): LogEntry {
	return {
		id: logEntryId,
		timestamp,
		source: 'ai',
		text: displayText,
		metadata: {
			crossAgent: {
				requestId: chunk.requestId,
				fromSessionId: chunk.targetSessionId,
				// The consult tab on the target that holds the persisted answer, so the
				// attribution pill's jump arrow lands on the real conversation.
				fromTabId: chunk.targetTabId,
				fromAgentName: chunk.targetAgentName,
				fromToolType: chunk.targetToolType,
				// Streaming until the terminal (`done`) chunk lands. Phase 04's
				// attribution pill shows a spinner + pulses the border while true.
				streaming: !chunk.done,
				// Phase 05: surface the failure inline as a red-tinted bubble
				// variant instead of throwing.
				...(chunk.error ? { error: chunk.error } : {}),
			},
		},
	};
}

/**
 * Label for a consult tab on the target: signals an inbound consult, who it is
 * from, and (when known) what it is about, e.g. `↩ Pedsidian Refusal Side-Step`.
 * A tab opened by another agent's `dispatch --new-tab` carries the same label.
 */
export function buildConsultTabName(sourceAgentName: string, subject = ''): string {
	return subject ? `↩ ${sourceAgentName} ${subject}` : `↩ ${sourceAgentName}`;
}

/**
 * Find-or-create the consult tab on the TARGET agent for this (source tab ->
 * target) pairing, and append the user's question to it.
 *
 * The consult tab is the continuity store: one per
 * (sourceSessionId, sourceTabId, targetSessionId) triple, tagged with
 * `consultOrigin`. A repeat mention from the SAME source tab reuses it (and
 * resumes its captured provider `agentSessionId`); a mention from a fresh source
 * tab makes a new one.
 *
 * The tab is created HIDDEN: it holds the transcript and the resume id, but does
 * not appear in the target's tab strip. A mention typed in some other agent is not
 * the user asking for a tab in this one - it surfaces only when they deliberately
 * open it from the response bubble's attribution header (see `revealAiTab`).
 * Creation therefore steals neither focus nor strip real estate.
 *
 * The tab is named once, at creation, after the source agent and the subject of
 * its first question. A repeat consult keeps that name.
 *
 * Returns the consult tab id plus the provider session id to resume (undefined on
 * the first mention), or null if the target session no longer exists.
 * `createdName` is the derived name of a tab this call created, and is absent
 * when an existing tab was reused.
 */
export function ensureConsultTab(opts: {
	targetSessionId: string;
	sourceSessionId: string;
	sourceTabId: string;
	sourceAgentName: string;
	question: string;
}): { targetTabId: string; resumeAgentSessionId?: string; createdName?: string } | null {
	const questionEntry: LogEntry = {
		id: generateId(),
		timestamp: Date.now(),
		source: 'user',
		text: opts.question,
	};

	let resolvedTabId: string | null = null;
	let resumeAgentSessionId: string | undefined;
	let createdName: string | undefined;

	updateSessionWith(opts.targetSessionId, (session) => {
		const existing = session.aiTabs.find(
			(t) =>
				t.consultOrigin?.sourceSessionId === opts.sourceSessionId &&
				t.consultOrigin?.sourceTabId === opts.sourceTabId
		);
		if (existing) {
			resolvedTabId = existing.id;
			resumeAgentSessionId = existing.agentSessionId ?? undefined;
			return {
				...session,
				aiTabs: session.aiTabs.map((t) =>
					t.id === existing.id ? { ...t, logs: [...t.logs, questionEntry] } : t
				),
			};
		}

		// Reuse the canonical tab factory (defaults + unifiedTabOrder insertion),
		// then restore EVERY view pointer createTab moves. It focuses the new tab by
		// design (activeTabId, the non-AI active ids, inputMode, activeGroupId); a
		// consult must leave the target's view exactly as the user left it. Missing
		// activeGroupId in particular would silently pop the target out of a tiled
		// group it was displaying.
		const name = buildConsultTabName(opts.sourceAgentName, deriveConsultSubject(opts.question));
		const created = createTab(session, {
			name,
			logs: [questionEntry],
			saveToHistory: false,
		});
		if (!created) return session;
		resolvedTabId = created.tab.id;
		resumeAgentSessionId = undefined;
		createdName = name;
		return {
			...created.session,
			activeTabId: session.activeTabId,
			activeFileTabId: session.activeFileTabId,
			activeBrowserTabId: session.activeBrowserTabId,
			activeTerminalTabId: session.activeTerminalTabId,
			activeGroupId: session.activeGroupId,
			inputMode: session.inputMode,
			aiTabs: created.session.aiTabs.map((t) =>
				t.id === created.tab.id
					? {
							...t,
							// Hidden until the user opens it from the attribution header.
							hidden: true,
							consultOrigin: {
								sourceSessionId: opts.sourceSessionId,
								sourceTabId: opts.sourceTabId,
							},
						}
					: t
			),
		};
	});

	if (!resolvedTabId) return null;
	return { targetTabId: resolvedTabId, resumeAgentSessionId, createdName };
}

/** Per-request tracking so streamed chunks land on one stable LogEntry. */
interface TrackedRequest {
	sourceSessionId: string;
	sourceTabId: string;
	/** The attribution-bubble entry id on the SOURCE tab. */
	logEntryId: string;
	/** The consulted (target) agent + its consult tab, so chunks persist there too. */
	targetSessionId: string;
	targetTabId?: string;
	/** The answer entry id inside the consult tab on the target. */
	targetLogEntryId: string;
	/** The calling agent's display name (for the target's history entry). */
	sourceAgentName?: string;
	/**
	 * A subject derived from the user's question (mentions stripped), used
	 * for the history entry's list line + attribution pill so repeat consults are
	 * distinguishable. Absent when a chunk lands before dispatch registered it.
	 */
	subject?: string;
	accumulated: string;
	/** Delivered the finished answer to a blocked caller (`maestro-cli ask`). */
	onComplete?: (completion: CrossAgentCompletion) => void;
}

/**
 * requestId -> tracking state, and the terminal state of the ids whose `done`
 * chunk already landed. Module scope, not hook state, for two reasons: the send
 * path is a plain function (callable from the queue drain, which is not React),
 * and an in-flight consult must survive a remount of the subscribing hook.
 *
 * `completedRequests` guards the race where a fast failure/short response
 * arrives BEFORE send() resolves: without it, the late `.then()` re-registers
 * the request and calls start() for an already-finished one, leaving the
 * "N agents responding" pill stuck.
 *
 * It remembers the COMPLETION rather than just the id because that same race
 * decides whether a blocked caller ever hears back. `crossAgent.send` resolves
 * on a round trip to main, and "target agent not found" is emitted before it
 * does - so a bare id set would let the `.then()` return having never run
 * `onComplete`, and `maestro-cli ask` would sit there until its own timeout for
 * a consult that failed instantly. Bounded: this is a race guard, not a log.
 */
const pendingRequests = new Map<string, TrackedRequest>();
const completedRequests = new Map<string, CrossAgentCompletion>();
const COMPLETED_REQUEST_MEMORY = 100;

/** Record a finished request, evicting the oldest once past the cap. */
function rememberCompletion(requestId: string, completion: CrossAgentCompletion): void {
	completedRequests.set(requestId, completion);
	while (completedRequests.size > COMPLETED_REQUEST_MEMORY) {
		const oldest = completedRequests.keys().next();
		if (oldest.done) break;
		completedRequests.delete(oldest.value);
	}
}

/**
 * Pure: build the History entry for a finished consult. Exported for unit
 * testing; `recordConsultHistory` resolves the store state and hands the pieces
 * in, so every derivation rule below is verifiable without IPC or a store.
 */
export function buildConsultHistoryEntry(opts: {
	entryId: string;
	timestamp: number;
	/** Display name of the agent that did the consulting. */
	sourceAgentName: string;
	/**
	 * Subject derived from the question, up to `CONSULT_SUMMARY_MAX_LENGTH`;
	 * may be empty. The summary carries it whole, the pill a short cut of it.
	 */
	subject: string;
	/** Accumulated response text (empty on a consult that failed before answering). */
	accumulated: string;
	/** Failure reason, when the consult errored. */
	error?: string;
	/** The user stopped the consult; not a failure of the target agent. */
	canceled?: boolean;
	/** The target agent's provider session id, when one was captured. */
	agentSessionId?: string;
	/** Fallback label when there is no subject. */
	consultTabName?: string | null;
	targetName?: string | null;
	historySessionId: string;
	projectPath: string;
}): HistoryEntry {
	// Summary names WHO consulted and ABOUT WHAT; the pill carries the subject so
	// multiple consults from the same agent are distinguishable at a glance. The
	// consult TAB is the reused container for every consult from that source tab and
	// keeps the description of its first one - only this entry gets THIS subject.
	const summary = opts.subject
		? `Consulted by ${opts.sourceAgentName}: ${opts.subject}`
		: `Consulted by ${opts.sourceAgentName}`;
	const sessionName = opts.subject
		? `↩ ${truncateAtWordBoundary(opts.subject, CONSULT_SUBJECT_MAX_LENGTH)}`
		: (opts.consultTabName ?? opts.targetName ?? undefined) || undefined;

	// A failed or stopped consult may accumulate nothing, so the raw text alone
	// would leave the detail view blank. The reason lives on the chunk - not in
	// `accumulated` - so fold it in here the same way the inline bubble does
	// (partial text first, then the reason). A cancel is recorded as a SUCCESS
	// with a note: the user stopping a consult is not the target failing.
	const endNote = opts.canceled
		? '⏹ Consult stopped by the user.'
		: opts.error
			? `⚠️ Consult failed: ${opts.error}`
			: '';
	const detailFallback = [opts.accumulated, endNote].filter(Boolean).join('\n\n');

	return {
		id: opts.entryId,
		// A consult is an ordinary message that happened to be proxied in from
		// another agent - NOT automation. Logging it as AUTO made it render as an
		// Auto Run task and inflated the Auto Run counts.
		type: 'AGENT',
		timestamp: opts.timestamp,
		summary,
		// Raw response (or the failure reason) is the immediate fallback for the
		// detail view; replaced with a condensed summary by enrichConsultDetail
		// once it returns.
		fullResponse: detailFallback || undefined,
		agentSessionId: opts.agentSessionId,
		sessionId: opts.historySessionId,
		sessionName,
		projectPath: opts.projectPath,
		sourceAgentName: opts.sourceAgentName,
		success: !opts.error,
	};
}

/**
 * Record a durable History entry on the TARGET agent for a finished consult,
 * attributed to the calling agent (so the target's History shows who consulted
 * it) AND what it was consulted about. Best-effort: a failure here never
 * disrupts response streaming.
 *
 * The entry is written immediately with the raw response as the detail-view
 * fallback, then `enrichConsultDetail` patches in a condensed summary once a
 * background synopsis pass returns (so the detail reads as a summary, not the
 * whole answer). The raw answer is never lost - it stays in the consult tab the
 * attribution pill jumps to.
 */
function recordConsultHistory(
	tracked: TrackedRequest,
	chunk: CrossAgentResponseChunk,
	spawnBackgroundSynopsis?: SpawnBackgroundSynopsisFn
): void {
	if (!tracked.targetTabId) return; // No consult tab -> nothing to attribute.
	const state = useSessionStore.getState();
	const target = state.sessions.find((s) => s.id === chunk.targetSessionId);
	if (!target) return; // Target agent removed mid-flight; skip.

	const sourceAgentName =
		tracked.sourceAgentName ??
		state.sessions.find((s) => s.id === chunk.sourceSessionId)?.name ??
		'another agent';
	const consultTab = target.aiTabs.find((t) => t.id === tracked.targetTabId);

	const entryId = generateId();
	const historySessionId = chunk.targetSessionId;

	void window.maestro.history
		.add(
			buildConsultHistoryEntry({
				entryId,
				timestamp: Date.now(),
				sourceAgentName,
				subject: tracked.subject?.trim() || '',
				accumulated: tracked.accumulated,
				error: chunk.error,
				canceled: chunk.canceled,
				agentSessionId: chunk.targetAgentSessionId ?? consultTab?.agentSessionId ?? undefined,
				consultTabName: consultTab?.name,
				targetName: target.name,
				historySessionId,
				projectPath: target.cwd,
			})
		)
		.catch((err) => {
			logger.warn('[useCrossAgentDispatch] Failed to record consult history', undefined, err);
		});

	void enrichConsultDetail({
		spawnBackgroundSynopsis,
		target,
		consultToolType: chunk.targetToolType,
		resumeAgentSessionId: chunk.targetAgentSessionId,
		success: !chunk.error,
		entryId,
		historySessionId,
	});
}

/**
 * Replace a consult history entry's detail body with a condensed summary of the
 * response. Resumes the consulted agent's provider session (SSH/token-mode
 * honored by `spawnBackgroundSynopsis` itself) and asks it to summarize its own
 * answer, then patches `fullResponse`. Fully best-effort: on any miss (no
 * summarizer wired, a failed consult, no resumable session, a provider switch
 * since the consult started, synopsis failure, or NOTHING_TO_REPORT) the entry
 * keeps the raw-response fallback already stored.
 */
async function enrichConsultDetail(opts: {
	spawnBackgroundSynopsis?: SpawnBackgroundSynopsisFn;
	target: Session;
	/** The provider that ran the consult, and so the only one that can resume it. */
	consultToolType: ToolType;
	resumeAgentSessionId?: string;
	success: boolean;
	entryId: string;
	historySessionId: string;
}): Promise<void> {
	const {
		spawnBackgroundSynopsis,
		target,
		consultToolType,
		resumeAgentSessionId,
		success,
		entryId,
		historySessionId,
	} = opts;
	// A failed consult never captures a resumable session id, and without a
	// summarizer or that id there is nothing to condense - keep the raw fallback.
	if (!spawnBackgroundSynopsis || !success || !resumeAgentSessionId) return;
	// The target switched providers mid-consult. Its new provider cannot resume
	// this session, and its model, args and env no longer fit the old one.
	if (target.toolType !== consultToolType) return;
	try {
		const result = await spawnBackgroundSynopsis(
			historySessionId,
			target.cwd,
			resumeAgentSessionId,
			CONSULT_SUMMARY_PROMPT,
			target.toolType,
			{
				customArgs: target.customArgs,
				customEnvVars: target.customEnvVars,
				customModel: target.customModel,
				customContextWindow: target.customContextWindow,
				enableMaestroP: target.enableMaestroP,
				maestroPMode: target.maestroPMode,
				maestroPPath: target.maestroPPath,
				sessionSshRemoteConfig: target.sessionSshRemoteConfig,
			}
		);
		if (!result.success || !result.response) return;
		const parsed = parseSynopsis(result.response);
		if (parsed.nothingToReport) return;
		const detail = parsed.fullSynopsis?.trim() || parsed.shortSummary?.trim();
		if (!detail) return;
		await window.maestro.history.update(entryId, { fullResponse: detail }, historySessionId);
	} catch (err) {
		logger.warn('[useCrossAgentDispatch] Consult detail summary failed', undefined, err);
	}
}

/**
 * Fire a cross-agent consult at ONE resolved target. Fire-and-forget: the
 * caller's chat is never blocked.
 *
 * A plain module function, not a hook member: the queue drain
 * (`agentStore.processQueuedItem`) dispatches deferred mentions from outside
 * React, and both callers must share the one `pendingRequests` tracker so the
 * streamed chunks land on a single LogEntry.
 */
export function sendCrossAgentRequest(opts: SendCrossAgentRequestOptions): void {
	const strategy = inferContextStrategy(opts.userPrompt);
	// Subject for the target's History entry + attribution pill. Derived once,
	// synchronously, from the user's question (mentions stripped), at summary
	// length: the History line is CSS-clamped, and the pill cuts its own label.
	const subject = deriveConsultSubject(opts.userPrompt, CONSULT_SUMMARY_MAX_LENGTH);
	const windowed = selectContextWindow(opts.sourceLogs, strategy);
	const transcript: CrossAgentTranscriptEntry[] = windowed.map((l) => ({
		source: l.source,
		text: l.text,
		timestamp: l.timestamp,
	}));

	// Find-or-create the consult tab on the target BEFORE dispatch, so the
	// question is persisted immediately and we know which provider session to
	// resume. A repeat mention from the same source tab reuses the tab (and its
	// captured `agentSessionId`); a fresh source tab makes a new one.
	const consult = ensureConsultTab({
		targetSessionId: opts.targetSessionId,
		sourceSessionId: opts.sourceSessionId,
		sourceTabId: opts.sourceTabId,
		sourceAgentName: opts.sourceAgentName,
		question: opts.userPrompt,
	});

	// Fire-and-forget: never await before the caller clears the input.
	void window.maestro.crossAgent
		.send({
			sourceSessionId: opts.sourceSessionId,
			sourceAgentName: opts.sourceAgentName,
			sourceTabId: opts.sourceTabId,
			targetSessionId: opts.targetSessionId,
			targetTabId: consult?.targetTabId,
			resumeAgentSessionId: consult?.resumeAgentSessionId,
			userPrompt: opts.userPrompt,
			transcript,
			strategy,
			sourceCwd: opts.sourceCwd,
			...(opts.handoffAnswer !== undefined && { handoffAnswer: opts.handoffAnswer }),
			...(opts.startBefore !== undefined && { startBefore: opts.startBefore }),
		})
		.then(({ requestId }) => {
			// The terminal chunk already landed (fast failure/short response that
			// beat this resolution) - don't resurrect a finished request, but DO
			// deliver its answer: this is the only path a caller blocked on
			// `onComplete` has when the consult failed before send() resolved.
			const finished = completedRequests.get(requestId);
			if (finished) {
				opts.onComplete?.(finished);
				return;
			}
			// Pre-register so streamed chunks reuse one stable LogEntry id. If a
			// chunk already created a fallback entry (it lacks the source name +
			// subject, which only the send side knows), backfill them.
			const existing = pendingRequests.get(requestId);
			if (existing) {
				existing.sourceAgentName ??= opts.sourceAgentName;
				existing.subject ??= subject;
				existing.onComplete ??= opts.onComplete;
			} else {
				pendingRequests.set(requestId, {
					sourceSessionId: opts.sourceSessionId,
					sourceTabId: opts.sourceTabId,
					logEntryId: generateId(),
					targetSessionId: opts.targetSessionId,
					targetTabId: consult?.targetTabId,
					targetLogEntryId: generateId(),
					sourceAgentName: opts.sourceAgentName,
					subject,
					accumulated: '',
					onComplete: opts.onComplete,
				});
			}
			// Register for the live "N agents responding…" indicator. Resolve
			// the target's display name/tool type now (it came from the same
			// sessions list) rather than waiting on the first response chunk.
			const target = useSessionStore.getState().sessions.find((s) => s.id === opts.targetSessionId);
			useCrossAgentInFlightStore.getState().start({
				requestId,
				sourceSessionId: opts.sourceSessionId,
				sourceTabId: opts.sourceTabId,
				targetSessionId: opts.targetSessionId,
				// Carries the consult tab so the indicator chip is a deep link into the
				// exact conversation processing this request.
				targetTabId: consult?.targetTabId,
				targetAgentName: target?.name ?? 'agent',
				targetToolType: target?.toolType,
				startedAt: Date.now(),
			});
		})
		.catch((err) => {
			logger.error(
				'[useCrossAgentDispatch] Failed to dispatch cross-agent request',
				undefined,
				err
			);
			// A rejected send never produces a chunk, so nothing else will ever
			// settle a caller blocked on the answer - or the source turn's consult
			// hold, which would otherwise wait on this target forever.
			const error = err instanceof Error ? err.message : String(err);
			settleConsultHold({
				sourceSessionId: opts.sourceSessionId,
				sourceTabId: opts.sourceTabId,
				targetSessionId: opts.targetSessionId,
				text: '',
				error,
			});
			opts.onComplete?.({ text: '', error });
		});

	// Only a tab this call created: a reused one keeps its first description.
	if (consult?.createdName) {
		requestConsultTabAutoName({
			sessionId: opts.targetSessionId,
			tabId: consult.targetTabId,
			prefix: `${buildConsultTabName(opts.sourceAgentName)} `,
			createdName: consult.createdName,
			question: opts.userPrompt,
		});
	}
}

export interface UseCrossAgentDispatchResult {
	sendCrossAgentRequest: (opts: SendCrossAgentRequestOptions) => void;
}

export function useCrossAgentDispatch(
	spawnBackgroundSynopsis?: SpawnBackgroundSynopsisFn
): UseCrossAgentDispatchResult {
	// Held on a ref so `applyChunk` (a stable, deps-[] callback) always reads the
	// latest summarizer without being torn down and re-subscribed each render.
	const spawnSynopsisRef = useRef(spawnBackgroundSynopsis);
	spawnSynopsisRef.current = spawnBackgroundSynopsis;

	const applyChunk = useCallback((chunk: CrossAgentResponseChunk): void => {
		const map = pendingRequests;
		let tracked = map.get(chunk.requestId);
		if (!tracked) {
			// Chunk for a request this instance didn't register (e.g. a reload
			// mid-flight). Fall back to the chunk's own ids so the response still
			// lands, on a fresh entry - including the consult tab if the chunk names one.
			tracked = {
				sourceSessionId: chunk.sourceSessionId,
				sourceTabId: chunk.sourceTabId,
				logEntryId: generateId(),
				targetSessionId: chunk.targetSessionId,
				targetTabId: chunk.targetTabId,
				targetLogEntryId: generateId(),
				accumulated: '',
			};
			map.set(chunk.requestId, tracked);
		}

		const { accumulated, displayText } = accumulateCrossAgentChunk(tracked.accumulated, chunk);
		tracked.accumulated = accumulated;

		const entryId = tracked.logEntryId;
		const sourceTabId = tracked.sourceTabId;

		// 1. The attribution bubble on the SOURCE tab (what the user reads inline).
		updateSessionWith(tracked.sourceSessionId, (session) => {
			const tab = session.aiTabs.find((t) => t.id === sourceTabId);
			if (!tab) return session; // Source tab was closed; nothing to update.

			const existingIndex = tab.logs.findIndex((l) => l.id === entryId);
			const timestamp = existingIndex >= 0 ? tab.logs[existingIndex].timestamp : Date.now();
			const entry = buildCrossAgentLogEntry(entryId, timestamp, displayText, chunk);

			const nextLogs =
				existingIndex >= 0
					? tab.logs.map((l, i) => (i === existingIndex ? entry : l))
					: [...tab.logs, entry];

			return {
				...session,
				aiTabs: session.aiTabs.map((t) => (t.id === tab.id ? { ...t, logs: nextLogs } : t)),
			};
		});

		// 2. The persisted copy on the TARGET's consult tab (what the jump arrow
		// lands on, and what makes the target "remember it was consulted"). Written
		// as a native `ai` answer - no crossAgent provenance, since from the target's
		// point of view this IS its own reply.
		const targetTabId = tracked.targetTabId;
		if (targetTabId) {
			const answerId = tracked.targetLogEntryId;
			updateSessionWith(chunk.targetSessionId, (session) => ({
				...session,
				aiTabs: session.aiTabs.map((tab) => {
					if (tab.id !== targetTabId) return tab;
					const existingIndex = tab.logs.findIndex((l) => l.id === answerId);
					const timestamp = existingIndex >= 0 ? tab.logs[existingIndex].timestamp : Date.now();
					const answer: LogEntry = {
						id: answerId,
						timestamp,
						source: chunk.error ? 'error' : 'ai',
						text: displayText,
					};
					const nextLogs =
						existingIndex >= 0
							? tab.logs.map((l, i) => (i === existingIndex ? answer : l))
							: [...tab.logs, answer];
					// On success, store the target's captured provider session id so the
					// next mention from this source tab resumes it (continuity). It goes on
					// the slot of the provider that RAN the consult: the target may have
					// switched providers since, and the new one cannot resume this id.
					const updated = { ...tab, logs: nextLogs };
					return chunk.done && chunk.targetAgentSessionId
						? updateProviderSlot(updated, session, chunk.targetToolType, {
								agentSessionId: chunk.targetAgentSessionId,
							})
						: updated;
				}),
			}));
		}

		if (chunk.done) {
			// The target now has a durable record of the consult, attributed to the
			// caller so its History shows who consulted it (and about what).
			recordConsultHistory(tracked, chunk, spawnSynopsisRef.current);
			map.delete(chunk.requestId);
			const completion: CrossAgentCompletion = {
				text: accumulated,
				error: chunk.error,
				canceled: chunk.canceled,
				targetTabId: tracked.targetTabId,
				targetAgentSessionId: chunk.targetAgentSessionId,
			};
			rememberCompletion(chunk.requestId, completion);
			// Release the source turn's consult hold (when it has one) so the agent
			// that asked gets this reply and can finish its answer. Keyed on the
			// chunk's own ids, not `tracked`, so it still lands after a reload lost
			// the request bookkeeping.
			settleConsultHold({
				sourceSessionId: chunk.sourceSessionId,
				sourceTabId: chunk.sourceTabId,
				targetSessionId: chunk.targetSessionId,
				targetAgentName: chunk.targetAgentName,
				text: accumulated,
				error: chunk.error,
				canceled: chunk.canceled,
			});
			// Hand the answer to a caller blocked on it (`maestro-cli ask`). Runs
			// after the transcript writes so the consult tab already holds the text
			// the caller is about to be given.
			tracked.onComplete?.(completion);
			// Drop it from the live "N agents responding…" indicator.
			useCrossAgentInFlightStore.getState().finish(chunk.requestId);
		}
	}, []);

	useEffect(() => {
		const unsubscribe = window.maestro.crossAgent.onChunk(applyChunk);
		return () => unsubscribe();
	}, [applyChunk]);

	return { sendCrossAgentRequest };
}

export default useCrossAgentDispatch;
