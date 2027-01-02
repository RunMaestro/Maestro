/**
 * crossAgentAsk - the CLI's face of the cross-agent consult (`maestro-cli ask`).
 *
 * An agent that wants another agent's opinion had exactly one verb before this:
 * `dispatch`, which writes into the target's ACTIVE tab. That drops a question
 * into the middle of whatever conversation the human has open there, and the
 * answer goes to the screen rather than back to the agent that asked. This is
 * the same consult a typed `@mention` performs - a hidden tab on the target,
 * fresh context, no focus, no unread - with the answer returned to the caller
 * instead of streamed into a chat bubble.
 *
 * It is deliberately a thin resolver over {@link sendCrossAgentRequest} rather
 * than a second dispatch path: continuity (the per-caller consult tab and its
 * resumed provider session), history attribution, cancellation, and the SSH /
 * token-mode spawn rules all live there, and a parallel implementation would
 * drift off every one of them.
 */

import { useSessionStore } from '../stores/sessionStore';
import { getActiveTab } from '../utils/tabHelpers';
import {
	sendCrossAgentRequest,
	type CrossAgentCompletion,
} from '../hooks/agent/useCrossAgentDispatch';
import {
	recordAgentDelegation,
	resolveDelegationSourceTab,
	settleAgentDelegation,
} from './agentDelegation';
import { isTranscriptParked } from '../../shared/parkedTranscript';
import { TRANSCRIPT_NOT_LOADED, withTabTranscript } from './parkedTranscripts';
import type { LogEntry } from '../types';
import type { ConsultChain } from '../../shared/consultBudget';
import {
	CROSS_AGENT_ASK_SESSION_ID,
	CROSS_AGENT_ASK_TAB_ID,
	parseWireAskerKey,
	remoteAskerConsultKey,
	type RemoteAskerContext,
} from '../../shared/crossAgentTypes';

// The stand-in ids live in shared code: the headless consult keys its tab the same way, so a
// TUI cannot tell a headless host from a desktop (req-D2).
export { CROSS_AGENT_ASK_TAB_ID, CROSS_AGENT_ASK_SESSION_ID };

/** Display name for an unattributed caller (names the target's consult tab). */
const CROSS_AGENT_ASK_FALLBACK_NAME = 'CLI';

export interface CrossAgentAskRequest extends RemoteAskerContext {
	/** The agent to consult. */
	targetSessionId: string;
	/** The self-contained question. */
	question: string;
	/**
	 * The agent doing the asking. Optional, but worth passing: it names the
	 * consult tab on the target, keys the continuity, forwards the caller's cwd
	 * so the target may read the caller's project, and makes Stop on the caller
	 * cancel the consult.
	 */
	fromSessionId?: string;
	/**
	 * The caller's AI tab, stamped into its shell at spawn. Only decides where the
	 * consult pill lands in the caller's transcript; continuity stays keyed on the
	 * calling AGENT (see {@link CROSS_AGENT_ASK_TAB_ID}).
	 */
	fromTabId?: string;
	/**
	 * Forward the asking tab's transcript as context (the active tab when the
	 * caller named no tab). Off by default -
	 * `ask` exists to send a fresh, self-contained question, and a relayed
	 * transcript is what `@mention` is for.
	 */
	withContext?: boolean;
	/**
	 * The consulted agent's place in a consult chain. `maestro-cli ask` admitted
	 * the consult and spent for it before sending; this only has to reach the
	 * consult's environment (see `CrossAgentRequest.consultChain`).
	 */
	consultChain?: ConsultChain;
	/** When the blocked caller stops waiting for the answer (epoch ms). */
	startBefore?: number;
}

export interface CrossAgentAskResult {
	success: boolean;
	/** The target's answer. Present (possibly partial) even when `success` is false. */
	answer?: string;
	error?: string;
	/** The user pressed Stop on the calling agent. Not a failure of the target. */
	canceled?: boolean;
	/** Display name of the consulted agent, for the caller's own reporting. */
	targetAgentName?: string;
	/** The hidden consult tab on the target that holds the persisted exchange. */
	targetTabId?: string;
	targetToolType?: CrossAgentCompletion['targetToolType'];
}

/**
 * Consult `targetSessionId` and resolve with its answer.
 *
 * Resolves rather than rejects on every outcome, including a missing target: the
 * caller is a CLI process reporting to an agent, and an exception there reads as
 * a broken command instead of "that agent could not answer".
 */
export async function runCrossAgentAsk(
	request: CrossAgentAskRequest
): Promise<CrossAgentAskResult> {
	const sessions = useSessionStore.getState().sessions;
	const target = sessions.find((s) => s.id === request.targetSessionId);
	if (!target) {
		return {
			success: false,
			error: `Agent ${request.targetSessionId} not found`,
		};
	}
	if (request.fromSessionId && request.fromSessionId === request.targetSessionId) {
		return {
			success: false,
			error: 'An agent cannot consult itself',
			targetAgentName: target.name,
		};
	}

	const source = request.fromSessionId
		? sessions.find((s) => s.id === request.fromSessionId)
		: undefined;

	// Only forwarded when explicitly asked for; `selectContextWindow` inside
	// `sendCrossAgentRequest` narrows it the same way a typed mention's would be.
	// The stamped tab is the transcript that asked; the active tab is only a
	// guess for a bare `--from` typed outside any turn.
	const sourceTab = !source
		? undefined
		: request.fromTabId
			? resolveDelegationSourceTab(source, request.fromTabId)
			: (getActiveTab(source) ?? undefined);
	let sourceLogs: LogEntry[] = [];
	if (request.withContext && source && sourceTab) {
		if (isTranscriptParked(sourceTab)) {
			const whole = await withTabTranscript(source, sourceTab.id);
			if (!whole) {
				return { success: false, error: TRANSCRIPT_NOT_LOADED, targetAgentName: target.name };
			}
			sourceLogs = whole.aiTabs.find((tab) => tab.id === sourceTab.id)?.logs ?? [];
		} else {
			sourceLogs = sourceTab.logs ?? [];
		}
	}

	// Mark the consult in the asking agent's transcript, the way a typed @mention
	// shows who answered. An unattributed caller has no transcript to mark.
	const pill = source
		? recordAgentDelegation(
				{
					kind: 'ask',
					fromSessionId: source.id,
					fromTabId: request.fromTabId,
					targetSessionId: target.id,
					prompt: request.question,
				},
				{ pending: true }
			)
		: null;

	return new Promise<CrossAgentAskResult>((resolve) => {
		const finish = (completion: CrossAgentCompletion) => {
			if (pill) {
				settleAgentDelegation(pill, {
					status: completion.canceled ? 'canceled' : completion.error ? 'error' : 'done',
					error: completion.error,
					toTabId: completion.targetTabId,
					toToolType: completion.targetToolType,
				});
			}
			resolve({
				success: !completion.error && !completion.canceled,
				answer: completion.text || undefined,
				error: completion.error,
				canceled: completion.canceled,
				targetAgentName: target.name,
				targetTabId: completion.targetTabId,
				targetToolType: completion.targetToolType,
			});
		};

		// One consult tab per calling agent here; an asker on another machine (a Federation peer
		// consulting this desktop's agent) gets one per (machine, agent, tab) it names, under a
		// prefix no agent here has, so it can reach its own consult tab and no other.
		const consultKey = source
			? { sourceSessionId: source.id, sourceTabId: CROSS_AGENT_ASK_TAB_ID }
			: remoteAskerConsultKey(parseWireAskerKey(request.askerKey));
		sendCrossAgentRequest({
			...consultKey,
			// That remote asker names itself and sends its own context and hand-off, as a typed
			// mention here would.
			sourceAgentName: source?.name ?? request.fromAgentName ?? CROSS_AGENT_ASK_FALLBACK_NAME,
			targetSessionId: request.targetSessionId,
			userPrompt: request.question,
			sourceLogs,
			...(request.transcript ? { contextTranscript: request.transcript } : {}),
			...(request.handoffAnswer !== undefined ? { handoffAnswer: request.handoffAnswer } : {}),
			sourceCwd: source?.cwd,
			...(request.consultChain ? { consultChain: request.consultChain } : {}),
			startBefore: request.startBefore,
			onComplete: finish,
		});
	});
}
