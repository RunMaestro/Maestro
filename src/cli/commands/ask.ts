// Ask command - consult another agent and print its answer.
//
// The agent-to-agent counterpart of `dispatch`, and the difference between them
// is the whole point:
//
//   dispatch  hands WORK to an agent. The prompt lands in a real tab (the active
//             one unless you name another), so it appears mid-conversation in
//             whatever the human has open there, and the reply goes to the
//             screen rather than back to you.
//   ask       asks a QUESTION of an agent. It rides the same consult path a
//             typed `@mention` does - a hidden tab on the target, a fresh
//             context, no focus, no unread - and the answer comes back here.
//
// So: `ask` when you want an answer, `dispatch` when you want the other agent to
// go do something.
//
// A `peer:agent` target (Federation) sends the same `cross_agent_ask` to that
// peer's host and reads the reply the same way. `--from` names the asker there
// (its consult tab and name), as the caller's own identity does; `--with-context`
// forwards a LOCAL transcript the host cannot read, so it is refused there rather
// than dropped.
//
// An agent on a linked computer (`src/shared/agentLinks.ts`) is asked through the
// desktop here, which holds the link.

import { getSessionById, resolveAgentId } from '../services/storage';
import {
	hostedTurnTargetRefusal,
	TARGET_OFF_HOST_CODE,
} from '../../shared/maestro-lib/agents/lift-pointer';
import { withMaestroClient, type MaestroClient } from '../services/maestro-client';
import * as os from 'os';
import { readCallerIdentity } from '../../shared/agentDelegation';
import type { ConsultChain } from '../../shared/consultBudget';
import { admitCliConsult } from '../services/consult-budget-guard';
import { ExitCode, exitWith } from '../exit-codes';
import { AGENT_LINK_ERROR_CODE, type LinkedRosterAgent } from '../../shared/agentLinks';
import { callLinkedAgent, isAgentNotFound, resolveLinkedAgent } from '../services/linked-agents';
import { buildRemoteAskerKey, CROSS_AGENT_ASK_TAB_ID } from '../../shared/crossAgentTypes';
import { exitIfMaestroNotRunning } from '../services/session-command';
import {
	PeerResolveError,
	peerErrorCode,
	hostedTurnPeerRefusal,
	isKnownPeer,
	liftedPeerTarget,
	routeAgentTarget,
	withPeerAgent,
	type PeerTarget,
} from '../services/peer-resolver';

export interface AskOptions {
	/**
	 * Your own agent id. Attribution + continuity on the target's consult tab.
	 * Defaults to the agent this runs under when invoked from a Maestro agent's
	 * shell, so the attribution does not depend on the agent remembering to pass it.
	 */
	from?: string;
	/** Forward your current transcript as context (off by default). */
	withContext?: boolean;
	/**
	 * Ask a side question (`/btw`) of the target's tab instead of consulting the
	 * agent: answered from a throwaway fork of that tab's conversation.
	 */
	btw?: boolean;
	/** With `btw`: the target's AI tab to fork. Defaults to its active tab. */
	tab?: string;
	/** Seconds to wait for the answer. */
	timeout?: string;
	json?: boolean;
}

/** Bounds mirrored from the main-process handler, which clamps again. */
const DEFAULT_TIMEOUT_SECONDS = 600;
const MIN_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 3600;

/**
 * Extra slack on the websocket wait so the DESKTOP's timeout is the one that
 * fires. Its message names the agent that went quiet; a client-side timeout can
 * only say the app did not answer, which sends the caller debugging Maestro
 * instead of the consult.
 */
const CLIENT_TIMEOUT_GRACE_MS = 15_000;

interface AskAnswer {
	success: boolean;
	answer?: string;
	error?: string;
	canceled?: boolean;
	targetAgentName?: string;
	targetTabId?: string;
}

interface AskResponse extends AskAnswer {
	type: string;
}

export async function ask(agentId: string, question: string, options: AskOptions): Promise<void> {
	/**
	 * Report and stop. Every caller `return`s after this even though
	 * `process.exit` does not come back: a validation failure that kept going
	 * would still consult the agent, and the tests that prove a bad invocation
	 * consults nobody can only do that if the guard actually stops.
	 */
	const fail = (
		message: string,
		extra: Record<string, unknown> = {},
		exitCode: ExitCode = ExitCode.GeneralError
	) => {
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: message, ...extra }));
		} else {
			console.error(`Error: ${message}`);
		}
		exitWith(exitCode);
	};

	if (!question.trim()) {
		fail('question cannot be empty');
		return;
	}

	const timeoutError = `--timeout must be between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS} seconds`;

	const sideQuestion = options.btw === true;
	if (options.tab !== undefined && !sideQuestion) {
		fail('--tab only applies to --btw');
		return;
	}
	if (sideQuestion && options.withContext) {
		fail('--with-context does not apply to --btw: a side question already reads the tab');
		return;
	}

	// A peer's agent answers on its host: the question goes there over the peer link.
	const askOnPeer = async (target: PeerTarget) => {
		// `--btw` (and its `--tab`) rides the same message: a desktop host forks its own tab, as a
		// `/btw` typed there does. A headless host refuses it.
		if (options.withContext) {
			fail(
				`--with-context forwards a local transcript, which the host on peer "${target.peer}" cannot read. Ask without it.`,
				{},
				ExitCode.InvalidUsage
			);
			return;
		}
		const peerTimeoutMs = parseTimeoutMs(options.timeout);
		if (peerTimeoutMs === null) {
			fail(timeoutError);
			return;
		}
		// `--from`, or an agent's own shell, names the asker as a local ask does: the host keeps one
		// consult tab per asking (machine, agent), named after it, so a follow-up continues that
		// thread. The asker's working directory stays here: the host cannot read it.
		let askerId: string | undefined;
		if (options.from !== undefined) {
			try {
				askerId = resolveAgentId(options.from);
			} catch (error) {
				fail(`--from: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
		} else {
			askerId = readCallerIdentity(process.env)?.agentId;
		}
		const askerName = askerId ? getSessionById(askerId)?.name : undefined;
		const askerFields: Record<string, unknown> = askerId
			? {
					askerKey: buildRemoteAskerKey({
						machine: os.hostname(),
						agentId: askerId,
						tabId: CROSS_AGENT_ASK_TAB_ID,
					}),
					...(askerName ? { fromAgentName: askerName } : {}),
				}
			: {};
		// A peer consult spends from this machine's chain like a local one, once the
		// asker resolved, and the chain travels with the question. The host counts it in its own
		// ledger, so two hosts that keep asking each other stay in one chain and stop at its budget.
		const peerAdmission = admitCliConsult();
		if (!peerAdmission.allowed) {
			fail(peerAdmission.message, { code: peerAdmission.code });
			return;
		}
		try {
			await withPeerAgent(target, ({ agent, peer, withBridge }) =>
				consult(
					withBridge,
					agent.id,
					question,
					{ ...askerFields, consultChain: peerAdmission.chain },
					peerTimeoutMs,
					options,
					fail,
					{ peer }
				)
			);
		} catch (error) {
			if (!(error instanceof PeerResolveError)) throw error;
			fail(
				error.message,
				{ code: peerErrorCode(error.code), ...(error.peer ? { peer: error.peer } : {}) },
				error.exitCode
			);
		}
	};

	// An agent on a linked computer: the desktop here carries the question over the link. False when
	// no live link shares such an agent, so the caller reports its own miss.
	const askOnLink = async (ref = agentId, linkId?: string): Promise<boolean> => {
		const target = await resolveLinkedAgent(ref, linkId);
		if (!target) return false;
		if (typeof target === 'string') {
			fail(target, { code: AGENT_LINK_ERROR_CODE });
			return true;
		}
		const localOnly = sideQuestion ? '--btw' : options.withContext ? '--with-context' : undefined;
		if (localOnly) {
			fail(
				`${localOnly} cannot reach ${target.name} on the linked computer ${target.computer}. Ask without it.`,
				{},
				ExitCode.InvalidUsage
			);
			return true;
		}
		const timeoutMs = parseTimeoutMs(options.timeout);
		if (timeoutMs === null) {
			fail(timeoutError);
			return true;
		}
		let fromAgentId: string | undefined;
		if (options.from !== undefined) {
			try {
				fromAgentId = resolveAgentId(options.from);
			} catch (error) {
				fail(`--from: ${error instanceof Error ? error.message : String(error)}`);
				return true;
			}
		}
		// Spent here, like any consult, and carried along: the other computer counts the chain too.
		const admission = admitCliConsult();
		if (!admission.allowed) {
			fail(admission.message, { code: admission.code });
			return true;
		}
		await reportAnswer(
			() => askLinkedAgent(target, question, admission.chain, timeoutMs, fromAgentId),
			target.id,
			options,
			fail,
			{ computer: target.computer }
		);
		return true;
	};

	const route = routeAgentTarget(agentId);
	if (route.kind === 'peer') {
		if (!isKnownPeer(route.target) && (await askOnLink())) return;
		const offHost = hostedTurnPeerRefusal(agentId, route.target, process.env);
		if (offHost) {
			fail(offHost, { code: TARGET_OFF_HOST_CODE });
			return;
		}
		return askOnPeer(route.target);
	}

	let targetSessionId: string;
	try {
		targetSessionId = resolveAgentId(agentId);
	} catch (error) {
		if (isAgentNotFound(error) && (await askOnLink())) return;
		const offHost = hostedTurnTargetRefusal(agentId, process.env);
		if (offHost) fail(offHost, { code: TARGET_OFF_HOST_CODE });
		else fail(error instanceof Error ? error.message : String(error));
		return;
	}
	// A hosted agent answers on its host, so the question goes there, as it does for `peer:agent`.
	let hostRoute: PeerTarget | undefined;
	try {
		hostRoute = liftedPeerTarget(getSessionById(targetSessionId));
	} catch (error) {
		if (!(error instanceof PeerResolveError)) throw error;
		fail(error.message, { code: peerErrorCode(error.code) }, error.exitCode);
		return;
	}
	if (hostRoute) {
		// A paired computer has no SSH remote for the peer route. Its agent link is the way there.
		const { remoteId, agent: hostedId } = hostRoute;
		if (remoteId && !isKnownPeer({ ...hostRoute, peer: remoteId })) {
			if (await askOnLink(hostedId, remoteId)) return;
		}
		return askOnPeer(hostRoute);
	}

	const caller = readCallerIdentity(process.env);
	let fromSessionId: string | undefined;
	if (options.from) {
		try {
			fromSessionId = resolveAgentId(options.from);
		} catch (error) {
			fail(`--from: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
	} else {
		fromSessionId = caller?.agentId;
	}
	// A side question forks a tab and never writes to it, so an agent asking
	// about its own conversation is fine; a consult of itself would deadlock.
	if (!sideQuestion && fromSessionId && fromSessionId === targetSessionId) {
		fail('an agent cannot consult itself');
		return;
	}
	// The spawn's tab only describes the agent it was stamped for. An explicit
	// `--from` naming some other agent must not borrow this shell's tab.
	const fromTabId = caller?.tabId && fromSessionId === caller.agentId ? caller.tabId : undefined;

	const timeoutMs = parseTimeoutMs(options.timeout);
	if (timeoutMs === null) {
		fail(timeoutError);
		return;
	}

	// The consult budget, checked last so an ask that was never going to start
	// spends nothing. An ask from an agent's shell is a consult made while
	// working on some user message: it spends one from that message's chain, and
	// when the chain is out it is refused here, loudly, because an empty answer
	// would read to the calling agent as a peer with nothing to say. An ask the
	// user runs is their own question and always passes. Either way the
	// consulted agent's place in the chain travels in the message and the
	// desktop puts it in the consult's environment, so what THAT agent asks and
	// delegates is counted against the same budget (see admitConsult).
	const admission = admitCliConsult();
	if (!admission.allowed) {
		fail(admission.message, { code: admission.code });
		return;
	}

	await consult(
		withMaestroClient,
		targetSessionId,
		question,
		{ fromSessionId, ...(fromTabId ? { fromTabId } : {}), consultChain: admission.chain },
		timeoutMs,
		options,
		fail
	);
}

/** `--timeout` in ms, the default when absent, or null when it is out of bounds. */
function parseTimeoutMs(timeout: string | undefined): number | null {
	if (timeout === undefined) return DEFAULT_TIMEOUT_SECONDS * 1000;
	const seconds = Number(timeout);
	if (!Number.isFinite(seconds) || seconds < MIN_TIMEOUT_SECONDS || seconds > MAX_TIMEOUT_SECONDS) {
		return null;
	}
	return Math.round(seconds * 1000);
}

/** Runs one bridge call: the local desktop's, or a peer host's (`withBridge`). */
type BridgeRunner = <T>(action: (client: MaestroClient) => Promise<T>) => Promise<T>;

/**
 * Send `cross_agent_ask` through `run` and print the reply. One body for the local desktop and a
 * peer's host, which answers the same message with the same fields. `extra` is merged into the
 * JSON (a peer's name).
 */
async function consult(
	run: BridgeRunner,
	targetSessionId: string,
	question: string,
	fromFields: Record<string, unknown>,
	timeoutMs: number,
	options: AskOptions,
	fail: (message: string) => void,
	extra: Record<string, unknown> = {}
): Promise<void> {
	await reportAnswer(
		() =>
			run(async (client) =>
				client.sendCommand<AskResponse>(
					{
						type: 'cross_agent_ask',
						sessionId: targetSessionId,
						question,
						...fromFields,
						withContext: options.withContext === true,
						...(options.btw === true ? { sideQuestion: true } : {}),
						...(options.tab ? { targetTabId: options.tab } : {}),
						timeoutMs,
					},
					'cross_agent_ask_result',
					timeoutMs + CLIENT_TIMEOUT_GRACE_MS
				)
			),
		targetSessionId,
		options,
		fail,
		extra
	);
}

/** Ask an agent on a linked computer. Its outcome carries the fields of a local consult. */
async function askLinkedAgent(
	target: LinkedRosterAgent,
	question: string,
	consultChain: ConsultChain,
	timeoutMs: number,
	fromAgentId: string | undefined
): Promise<AskAnswer> {
	const { tabId, ...outcome } = await callLinkedAgent(
		target,
		{ op: 'ask', text: question, consultChain, timeoutMs },
		fromAgentId
	);
	return { ...outcome, ...(tabId ? { targetTabId: tabId } : {}) };
}

/** Wait for one consult and print how it ended, wherever the agent answered. */
async function reportAnswer(
	answerOf: () => Promise<AskAnswer>,
	targetSessionId: string,
	options: AskOptions,
	fail: (message: string) => void,
	extra: Record<string, unknown>
): Promise<void> {
	try {
		const result = await answerOf();

		if (options.json) {
			console.log(
				JSON.stringify({
					success: result.success,
					answer: result.answer,
					error: result.error,
					canceled: result.canceled,
					agentId: targetSessionId,
					agentName: result.targetAgentName,
					tabId: result.targetTabId,
					...extra,
				})
			);
			if (!result.success) exitWith(ExitCode.GeneralError);
			return;
		}

		// A stopped or failed consult can still have said something useful before
		// it ended. Print the partial on stdout and the reason on stderr rather
		// than discarding one of them.
		if (result.answer) console.log(result.answer);
		if (!result.success) {
			console.error(
				result.canceled
					? `Consult with ${result.targetAgentName ?? 'the agent'} was stopped`
					: `Error: ${result.error || 'the agent did not answer'}`
			);
			exitWith(ExitCode.GeneralError);
		}
		if (!result.answer) {
			console.error(`Note: ${result.targetAgentName ?? 'The agent'} answered with nothing`);
		}
	} catch (error) {
		// A peer that could not be attached is reported by the caller, with its code and exit code.
		if (error instanceof PeerResolveError) throw error;
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error));
	}
}
