import { AGENT_LINK_ERROR_CODE } from '../../shared/agentLinks';
import { callLinkedAgent, isAgentNotFound, resolveLinkedAgent } from '../services/linked-agents';
import { generateUUID } from '../../shared/uuid';
import * as os from 'os';
import { isPianolaScopeId } from '../../shared/pianola/pianola-scope';
import type { PianolaDispatchReceipt } from '../../shared/pianola/pianola-dispatch';
// Dispatch command - hand off a prompt to the Maestro desktop app and return
// addressable tab/session IDs so callers (Maestro-Discord, Cue) can address
// the same tab on follow-up calls without owning a persistent channel.

import {
	resolveAgentId,
	getSessionById,
	readSettingValue,
	readLiveSessions,
	readGroups,
} from '../services/storage';
import {
	hostedTurnTargetRefusal,
	TARGET_OFF_HOST_CODE,
} from '../../shared/maestro-lib/agents/lift-pointer';
import { withMaestroClient, UnsupportedCommandError } from '../services/maestro-client';
import { emitCodedError, resolveDesktopAgentId } from '../services/session-command';
import { errorText } from '../../shared/serializeError';
import { MaestroNotRunningError, MAESTRO_NOT_RUNNING_CODE } from '../services/maestro-not-running';
import {
	CALLER_RUN_UNAVAILABLE_CODE,
	CALLER_RUN_UNAVAILABLE_HINT,
	CallerRunUnavailableError,
} from '../services/caller-run-unavailable';
import { activeAutoDrive } from '../../shared/autoDrive';
import { getSettingDefault } from '../../shared/settingsMetadata';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import {
	callerMessageFields,
	DISPATCH_CALLBACK_TURN_RULE,
	readCallerAutoRunId,
	readCallerIdentity,
	type CallerIdentity,
} from '../../shared/agentDelegation';
import {
	AUTORUN_CALLBACK_PROMPT_ERROR,
	dispatchReportsToAutoRun,
} from '../../shared/autoRunDelegation';
import { parseMentionRoutingField, type MentionRouting } from '../../shared/crossAgentContext';
import { resolveMentionedTargetSessionIds } from '../../shared/maestro-lib/mentions/roster';
import { admitCliConsult } from '../services/consult-budget-guard';
import type { ConsultChain } from '../../shared/consultBudget';
import { ExitCode, exitWith } from '../exit-codes';
import {
	PeerResolveError,
	peerErrorCode,
	resolvePeerAgent,
	liftedPeerTarget,
	hostedTurnPeerRefusal,
	isKnownPeer,
	routeAgentTarget,
	type PeerTarget,
} from '../services/peer-resolver';

/** Runs one bridge call: on the local desktop, or on a peer's host (`withBridge`). */
type BridgeRunner = typeof withMaestroClient;
import type { ChatShellCommandResult } from '../../shared/chatShellCommands';

/** `--unless-auto-drive` found Auto Drive on for the target, so nothing was sent. */
export const AUTO_DRIVE_ON_CODE = 'AUTO_DRIVE_ON';

export interface DispatchOptions {
	dispatchId?: string;
	newTab?: boolean;
	/** Tab id within the target agent. Mutually exclusive with --new-tab. */
	tab?: string;
	/**
	 * Write into a tab that is itself mid-turn (two answers interleaving in one
	 * conversation). Gated by `allowConcurrentSend`. An idle tab of a busy agent
	 * needs no force: it runs its own turn in parallel.
	 */
	force?: boolean;
	/**
	 * With `--new-tab`: draw the new tab's chip in the strip. Without it the tab
	 * is created hidden - named, running, and reachable from the completion toast
	 * or the caller's delegation pill, but out of the user's tab space. A
	 * hand-off between agents (or from a Cue pipeline) is background work, and a
	 * chip per hand-off is clutter the user never asked for. `--focus` implies it.
	 */
	visible?: boolean;
	/**
	 * Ask for background placement: the active agent and the active tab both stay
	 * where the user left them. Already the default with `--new-tab`; on the plain
	 * `send_command` path it suppresses the agent switch the desktop does today.
	 */
	background?: boolean;
	/** Commander sets this to `true` when `--focus` is passed. Unset/false is the
	 *  default and dispatches in the background: the desktop delivers the prompt
	 *  without switching to or focusing the target agent/tab. Only `focus === true`
	 *  brings the target to the foreground. */
	focus?: boolean;
	/** When true, queue the prompt into the target agent's execution queue if the
	 *  tab is busy (instead of rejecting). Idle target dispatches immediately.
	 *  Mutually exclusive with --new-tab and --force. */
	queue?: boolean;
	/** Alias for `queue`. */
	wait?: boolean;
	/** Queue Held: queue the prompt PAUSED, even on an idle agent, so it waits
	 *  until `queue resume` (or the card's Resume). Implies `queue`. */
	held?: boolean;
	/**
	 * Deliver only if this is still the target tab's last message, checked by the
	 * desktop in the same step that writes the prompt. Requires --tab.
	 */
	ifLastMessage?: string;
	/**
	 * Send only if Auto Drive is off for the target agent, read as the prompt goes out.
	 * For an answer that took a while to write: Auto Drive may have been switched on since.
	 */
	unlessAutoDrive?: boolean;
	/**
	 * Agent to wake with a real turn when THIS dispatch finishes. The callback is
	 * correlated to (target agent, target tab) established at dispatch time, so
	 * other runs of the same agent do not trigger it. Requires --new-tab or --tab.
	 */
	notifyOnComplete?: string;
	/**
	 * Specific caller tab to wake. Defaults to the tab that ran this command when
	 * it notifies its own agent, otherwise to the caller's active AI tab.
	 */
	callbackTab?: string;
	/** Overrides the default callback prompt body ({{DISPATCH_*}} substituted). */
	callbackPrompt?: string;
	/** Give up and fire a `timeout` callback after this many seconds. */
	callbackTimeout?: string;
	/**
	 * Send without consulting the consult budget. For Pianola's supervisor loops
	 * only (`pianola watch`, `pianola orchestrate`): one long-lived process
	 * answers and assigns work for hours under its own rules and autopilot gates.
	 * That is not a delegation made while working on one user message, and a
	 * per-message budget would stop the loop at its 25th dispatch. Not a CLI
	 * flag: the `dispatch` verb never sets it, so an agent cannot ask for it.
	 */
	skipConsultBudget?: boolean;
	/**
	 * How the prompt's `@mentions` run (`parallel`, `consult-first`, `handoff`,
	 * `only`), as if the composer's routing strip had been set. Without it the
	 * wording decides, exactly as for a typed message.
	 */
	routing?: string;
	/**
	 * Run the message as a shell command in the chat (command mode, `!`) instead
	 * of sending it to the agent. Read the output back with `shell read`.
	 */
	shell?: boolean;
	/**
	 * With `--shell`: the id the run takes, so a retry after an answer that was lost finds the run
	 * the first try started instead of starting another. Made here when not given.
	 */
	runId?: string;
}

/** Hard cap mirrored from the main-process registry (24h). */
const MAX_CALLBACK_TIMEOUT_SECONDS = 24 * 60 * 60;

export interface DispatchResponse {
	durable?: boolean;
	queuedAccepted?: boolean;
	dispatchId?: string;
	admission?: PianolaDispatchReceipt;
	unknown?: boolean;
	success: boolean;
	agentId?: string;
	/** Tab id the prompt was delivered to. Identical to `tabId` - the duplicate
	 *  field is kept so polling consumers can use either name. */
	sessionId?: string | null;
	tabId?: string | null;
	error?: string;
	code?: string;
	/** True when the prompt was queued (target tab busy); false when dispatched
	 *  now. Set by the --queue path. A desktop build older than this CLI may also
	 *  report it for --new-tab at a busy agent. */
	queued?: boolean;
	/** True when --held queued the prompt paused; release it with `queue resume`. */
	held?: boolean;
	/** 1-based position in the execution queue (only when queued). */
	queuePosition?: number;
	/** Id of the queued item (only when queued); usable with `queue remove`. */
	itemId?: string;
	/** Id of the armed dispatch callback (only with --notify-on-complete). */
	callbackId?: string;
	/** Caller agent that will be woken when this dispatch finishes. */
	notifyOnComplete?: string;
	/**
	 * Set when this ran inside an Auto Run task: true when the run tracks the
	 * dispatch (it waits for the result and hands it to its next turn), false
	 * when the work was handed over untracked.
	 */
	autoRunTracked?: boolean;
	/** Federation: the peer whose host took the prompt. */
	peer?: string;
	/** Federation: the exit code a peer failure carries. Not printed. */
	exitCode?: ExitCode;
	/** Id of the command (only with --shell), also on a failure; usable with `shell read`. */
	runId?: string;
	/** Directory the command runs in (only with --shell). */
	cwd?: string;
}

/**
 * Validate and normalize the `--notify-on-complete` family. Returns the fields
 * to merge into the outgoing websocket message, or an error response.
 *
 * The callback is bound to a specific tab, so an explicit target tab is
 * mandatory: without `--new-tab` or `--tab` the dispatch lands in whichever tab
 * happens to be active, and there is nothing stable to correlate a completion
 * against.
 *
 * When an agent asks to be notified itself and names no `--callback-tab`, the
 * callback goes back to the tab that ran this command (from its stamped shell
 * identity). Falling back to the agent's ACTIVE tab dropped the result into
 * whatever unrelated conversation the user was viewing when the run finished,
 * so a caller with no tab (a Cue or bot run, a human's shell) gets a new hidden
 * tab instead; main decides that at delivery time.
 *
 * Inside an Auto Run task, notifying the task's own agent with no
 * `--callback-tab` reports to the run instead (`dispatchReportsToAutoRun`): the
 * fields carry the run id beside the callback, main tracks it for the run, and
 * keeps the plain callback only when the run cannot take it.
 */
function buildCallbackFields(
	options: DispatchOptions,
	targetAgentId: string,
	caller: CallerIdentity | undefined,
	autoRunId?: string
):
	| { ok: true; fields: Record<string, unknown>; callerAgentId?: string; autoRunTracked?: boolean }
	| { ok: false; response: DispatchResponse } {
	if (!options.notifyOnComplete) {
		// Inside an Auto Run task the run itself is the destination: it waits for
		// the result before its next turn. Correlation needs a tab, so a dispatch
		// without one (`--queue` to the active tab) is handed over untracked.
		const autoRunTracked = !!autoRunId && !!caller && (options.newTab || !!options.tab);
		const modifierProblem = autoRunTracked
			? options.callbackTab !== undefined || options.callbackPrompt !== undefined
			: options.callbackTab !== undefined ||
				options.callbackPrompt !== undefined ||
				options.callbackTimeout !== undefined;
		if (modifierProblem) {
			return {
				ok: false,
				response: {
					success: false,
					error: autoRunTracked
						? '--callback-tab / --callback-prompt require --notify-on-complete (inside an Auto Run the run receives the result; only --callback-timeout applies)'
						: '--callback-tab / --callback-prompt / --callback-timeout require --notify-on-complete',
					code: 'INVALID_OPTIONS',
				},
			};
		}
		if (!autoRunTracked) return { ok: true, fields: {} };
		const timeout = parseCallbackTimeout(options);
		if (!timeout.ok) return timeout;
		return {
			ok: true,
			autoRunTracked: true,
			fields: {
				autoRunId,
				...(timeout.seconds !== undefined ? { callbackTimeout: timeout.seconds } : {}),
			},
		};
	}

	if (!options.newTab && !options.tab) {
		return {
			ok: false,
			response: {
				success: false,
				error:
					'--notify-on-complete requires --new-tab or --tab (the callback is correlated to a specific tab)',
				code: 'INVALID_OPTIONS',
			},
		};
	}

	let callerAgentId: string;
	try {
		callerAgentId = resolveAgentId(options.notifyOnComplete);
	} catch (error) {
		const msg = error instanceof Error ? error.message : 'Unknown error';
		return { ok: false, response: { success: false, error: msg, code: 'AGENT_NOT_FOUND' } };
	}

	// Inside an Auto Run task, notifying the task's own agent with no `--callback-tab`
	// means "tell the run": a task turn has no tab to wake. The rule is shared with
	// main, which falls back to a plain callback when the run cannot track it.
	const reportsToRun =
		!!autoRunId &&
		dispatchReportsToAutoRun({
			notifyOnComplete: callerAgentId,
			callbackTab: options.callbackTab,
			callerAgentId: caller?.agentId,
		});
	if (reportsToRun && options.callbackPrompt !== undefined) {
		return {
			ok: false,
			response: { success: false, error: AUTORUN_CALLBACK_PROMPT_ERROR, code: 'INVALID_OPTIONS' },
		};
	}

	const callbackTab = reportsToRun
		? undefined
		: (options.callbackTab ?? (caller?.agentId === callerAgentId ? caller.tabId : undefined));

	// A callback that wakes the tab it is waiting on never terminates.
	if (
		callerAgentId === targetAgentId &&
		(!callbackTab || (options.tab && callbackTab === options.tab))
	) {
		return {
			ok: false,
			response: {
				success: false,
				error:
					'--notify-on-complete cannot target the dispatch target itself (would wake the tab it waits on)',
				code: 'INVALID_OPTIONS',
			},
		};
	}

	const timeout = parseCallbackTimeout(options);
	if (!timeout.ok) return timeout;
	const callbackTimeoutSeconds = timeout.seconds;

	return {
		ok: true,
		callerAgentId,
		...(reportsToRun ? { autoRunTracked: true } : {}),
		fields: {
			notifyOnComplete: callerAgentId,
			...(reportsToRun ? { autoRunId } : {}),
			...(callbackTab ? { callbackTab } : {}),
			...(options.callbackPrompt ? { callbackPrompt: options.callbackPrompt } : {}),
			...(callbackTimeoutSeconds !== undefined ? { callbackTimeout: callbackTimeoutSeconds } : {}),
		},
	};
}

/** `--callback-timeout` in whole seconds (clamped), absent, or an error response. */
function parseCallbackTimeout(
	options: DispatchOptions
): { ok: true; seconds?: number } | { ok: false; response: DispatchResponse } {
	if (options.callbackTimeout === undefined) return { ok: true };
	const parsed = Number(options.callbackTimeout);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return {
			ok: false,
			response: {
				success: false,
				error: '--callback-timeout must be a positive number of seconds',
				code: 'INVALID_OPTIONS',
			},
		};
	}
	return { ok: true, seconds: Math.min(Math.round(parsed), MAX_CALLBACK_TIMEOUT_SECONDS) };
}

/**
 * Inside an Auto Run task, a dispatch that names no destination goes to a NEW
 * hidden tab on the target, as if `--new-tab` were passed. An unattended task
 * has no conversation with the target, so writing into its active tab drops a
 * prompt into whatever the human has open there; and only a known tab lets the
 * run track the work to completion. Anything explicit (`--tab`, `--queue`,
 * `--force`, `--notify-on-complete`) is left as typed, and so is a dispatch to a
 * Federation peer, which the run cannot track. Pure; exported for tests.
 */
export function applyAutoRunDispatchDefaults(
	agentIdArg: string,
	options: DispatchOptions,
	env: Record<string, string | undefined>
): DispatchOptions {
	if (!readCallerAutoRunId(env) || options.notifyOnComplete) return options;
	if (routeAgentTarget(agentIdArg).kind === 'peer') return options;
	const queue = options.queue === true || options.wait === true || options.held === true;
	if (options.tab || options.newTab || queue || options.force) return options;
	return { ...options, newTab: true };
}

/** A `command_result` refusal, carrying the desktop's reason and code. */
class DispatchRefusedError extends Error {
	constructor(
		message: string,
		readonly code: string
	) {
		super(message);
		this.name = 'DispatchRefusedError';
	}
}

/**
 * Map a thrown dispatch/enqueue error to the stable DispatchResponse error
 * codes downstream consumers (Maestro-Discord, Cue) rely on. Shared by the
 * send_command and enqueue_command paths so both surface "app down" vs
 * "session not found" vs "unsupported build" identically.
 */
/**
 * The prompt landed but the desktop never acked a callbackId - an older desktop
 * build that ignores `notifyOnComplete`, or an arming path that silently did
 * nothing. Reporting success here would leave the caller waiting forever for a
 * wake-up that nobody armed, so fail loudly with a dedicated code and hand back
 * the tab id so the caller can still poll or re-dispatch.
 */
function callbackNotArmedResponse(agentId: string, tabId: string | null): DispatchResponse {
	return {
		success: false,
		agentId,
		sessionId: tabId,
		tabId,
		error:
			'Prompt was dispatched but the desktop did not arm the completion callback (no callbackId acknowledged). No wake-up will arrive.',
		code: 'CALLBACK_NOT_ARMED',
	};
}

/** What an accepted `new_ai_tab_with_prompt` or `send_command` reply said. */
interface DispatchedPrompt {
	refused?: string;
	dispatchId?: string;
	admission?: PianolaDispatchReceipt;
	unknown?: boolean;
	tabId?: string;
	callbackId?: string;
	/** The desktop's word on whether an Auto Run took the callback. */
	autoRunTracked?: boolean;
	queued: boolean;
	itemId?: string;
	queuePosition?: number;
}

function mapDispatchError(error: unknown, agentId: string): DispatchResponse {
	if (error instanceof MaestroNotRunningError) {
		return { success: false, error: error.message, code: error.code };
	}
	if (error instanceof CallerRunUnavailableError) {
		return { success: false, error: error.message, code: error.code };
	}
	if (error instanceof UnsupportedCommandError) {
		return { success: false, error: error.message, code: 'UNSUPPORTED' };
	}
	// The desktop's own reason and code, passed through rather than re-sniffed.
	if (error instanceof DispatchRefusedError) {
		return { success: false, error: error.message, code: error.code };
	}
	const msg = errorText(error);
	// Checked before the substring sniffing below: this reason came from the
	// desktop verbatim, so it must not be re-classified by whatever words it
	// happens to contain.
	for (const prefix of ['NEW_TAB_REFUSED:', 'DISPATCH_REFUSED:']) {
		if (msg.startsWith(prefix)) {
			return { success: false, error: msg.slice(prefix.length), code: 'DISPATCH_REFUSED' };
		}
	}
	const lowerMsg = msg.toLowerCase();
	if (
		lowerMsg.includes('session not found') ||
		lowerMsg.includes('no such session') ||
		lowerMsg.includes('unknown session')
	) {
		return { success: false, error: `Session not found: ${agentId}`, code: 'SESSION_NOT_FOUND' };
	}
	if (msg.startsWith('NEW_TAB_NO_ID:')) {
		return {
			success: false,
			error:
				'Maestro desktop acknowledged --new-tab without returning a tab id (cannot chain dispatch)',
			code: 'NEW_TAB_NO_ID',
		};
	}
	return { success: false, error: `Command failed: ${msg}`, code: 'COMMAND_FAILED' };
}

/** Whether `message` `@mentions` any live agent other than `agentId`. */
function mentionsAnotherAgent(message: string, agentId: string): boolean {
	return resolveMentionedTargetSessionIds(message, readLiveSessions(), readGroups(), agentId).some(
		(id) => id !== agentId
	);
}

/** The outgoing message field for `--routing`, empty when the wording decides. */
function mentionRoutingFields(routing: MentionRouting | undefined): Record<string, unknown> {
	return routing ? { mentionRouting: routing } : {};
}

/**
 * Run the dispatch flow. Exported separately from the CLI action so
 * programmatic callers (e.g., Maestro-Discord, Cue) and tests can invoke
 * dispatch logic without re-shelling out.
 */
export async function runDispatch(
	agentIdArg: string,
	message: string,
	typedOptions: DispatchOptions
): Promise<DispatchResponse> {
	// Before the Auto Run defaults: they add a turn's callback, which a shell command has no use for.
	if (typedOptions.shell) return runShellDispatch(agentIdArg, message, typedOptions);
	if (typedOptions.runId !== undefined) {
		return { success: false, error: '--run-id requires --shell', code: 'INVALID_OPTIONS' };
	}
	const options = applyAutoRunDispatchDefaults(agentIdArg, typedOptions, process.env);
	if (options.dispatchId && !isPianolaScopeId(options.dispatchId))
		return {
			success: false,
			error: '--dispatch-id requires a UUID',
			code: 'INVALID_OPTIONS',
		};
	if (options.newTab && options.tab) {
		return {
			success: false,
			error: '--new-tab cannot be combined with --tab',
			code: 'INVALID_OPTIONS',
		};
	}

	if (options.visible && !options.newTab) {
		return {
			success: false,
			error: '--visible only applies to --new-tab (an existing tab is already in the strip)',
			code: 'INVALID_OPTIONS',
		};
	}

	// `--new-tab --force` is meaningless - a fresh tab is never mid-turn, so
	// there is nothing to bypass; it runs now even while another tab of the
	// agent is working. Reject the combo rather than silently ignoring --force,
	// which would mismatch the help text and confuse callers debugging why
	// nothing is being bypassed.
	if (options.newTab && options.force) {
		return {
			success: false,
			error:
				'--new-tab cannot be combined with --force (a new tab is never mid-turn, so it already runs now)',
			code: 'INVALID_OPTIONS',
		};
	}

	// --queue is the safe counterpart to --force: instead of bypassing the busy
	// guard, it respects it by waiting in line. Combining the two is
	// contradictory. And --queue waits for a busy TAB, which a fresh --new-tab
	// never is, so the flag is meaningless there; reject both combos rather than
	// silently ignoring --queue.
	const queue = options.queue === true || options.wait === true || options.held === true;
	if (queue && options.newTab) {
		return {
			success: false,
			error:
				'--queue cannot be combined with --new-tab (a new tab is never busy, so there is no line to wait in)',
			code: 'INVALID_OPTIONS',
		};
	}
	if (queue && options.force) {
		return {
			success: false,
			error:
				'--queue cannot be combined with --force (--queue waits for the busy guard; --force bypasses it)',
			code: 'INVALID_OPTIONS',
		};
	}

	const routingField = parseMentionRoutingField(options.routing);
	if (!routingField.ok) {
		return { success: false, error: `--routing: ${routingField.error}`, code: 'INVALID_OPTIONS' };
	}

	// A guarded prompt answers one message in one tab. A new tab has no such
	// message; queueing or forcing would deliver it after a newer one.
	if (options.ifLastMessage !== undefined) {
		const conflict = options.newTab
			? '--new-tab'
			: queue
				? '--queue'
				: options.force
					? '--force'
					: null;
		if (conflict || !options.tab || !options.ifLastMessage.trim()) {
			return {
				success: false,
				error: conflict
					? `--if-last-message cannot be combined with ${conflict} (it delivers now, into an idle tab, or not at all)`
					: '--if-last-message requires a message id and --tab <id>',
				code: 'INVALID_OPTIONS',
			};
		}
	}

	// Auto Drive is read once, at the send, so a prompt that waits in line would outlive the check.
	if (options.unlessAutoDrive && queue) {
		return {
			success: false,
			error: '--unless-auto-drive cannot be combined with --queue (it checks as it sends)',
			code: 'INVALID_OPTIONS',
		};
	}

	// --force is gated by the `allowConcurrentSend` setting. It's off by default
	// because a second turn in a tab that is already mid-turn interleaves two
	// responses in one conversation. An idle tab of a busy agent never needs it.
	if (options.force) {
		const stored = readSettingValue('allowConcurrentSend');
		const allowConcurrentSend =
			stored === undefined ? (getSettingDefault('allowConcurrentSend') as boolean) : stored;
		if (allowConcurrentSend !== true) {
			return {
				success: false,
				error:
					'--force is disabled. Enable it with: maestro-cli settings set allowConcurrentSend true',
				code: 'FORCE_NOT_ALLOWED',
			};
		}
	}

	const route = routeAgentTarget(agentIdArg);
	if (route.kind === 'peer') {
		if (!isKnownPeer(route.target)) {
			const linked = await runLinkedDispatch(agentIdArg, message, typedOptions);
			if (linked) return linked;
		}
		const offHost = hostedTurnPeerRefusal(agentIdArg, route.target, process.env);
		if (offHost) return { success: false, error: offHost, code: TARGET_OFF_HOST_CODE };
		if (options.unlessAutoDrive) {
			return {
				success: false,
				error:
					"--unless-auto-drive needs an agent of this Maestro: a peer's setting is not known here",
				code: 'INVALID_OPTIONS',
			};
		}
		return runPeerDispatch(route.target, message, options, queue, routingField.routing);
	}

	let agentId: string;
	try {
		agentId = await resolveDesktopAgentId(agentIdArg);
	} catch (error) {
		if (isAgentNotFound(error)) {
			const linked = await runLinkedDispatch(agentIdArg, message, typedOptions);
			if (linked) return linked;
		}
		const offHost = hostedTurnTargetRefusal(agentIdArg, process.env);
		if (offHost) return { success: false, error: offHost, code: TARGET_OFF_HOST_CODE };
		const msg = error instanceof Error ? error.message : 'Unknown error';
		return { success: false, error: msg, code: 'AGENT_NOT_FOUND' };
	}

	// A hosted agent of this desktop is dispatched to as a local agent is: through the running
	// desktop, which hands the turn to its host and arms the callback and the routing here (a
	// callback wakes a local agent, a routing steers local @mentions). Only with no desktop does
	// the dispatch go straight to the host, below, where those flags cannot apply.
	const agent = getSessionById(agentId);
	if (options.unlessAutoDrive && activeAutoDrive(agent?.autoDrive)) {
		return {
			success: false,
			error: 'Nothing was sent: Auto Drive is on for this agent and answers its finished turns',
			code: AUTO_DRIVE_ON_CODE,
		};
	}
	let hostRoute: PeerTarget | undefined;
	try {
		hostRoute = liftedPeerTarget(agent);
	} catch (error) {
		if (!(error instanceof PeerResolveError)) throw error;
		return peerFailureResponse(error);
	}

	// A routing only steers the consults a message's `@mentions` start, so a
	// message that mentions no other agent has nothing for it to route. Resolved
	// with the roster functions the desktop's planner uses, over the same agents.
	if (routingField.routing && !mentionsAnotherAgent(message, agentId)) {
		return {
			success: false,
			error: `--routing ${routingField.routing} needs an @mention of another agent in the message; this message mentions none, so there is nothing to route`,
			code: 'INVALID_OPTIONS',
		};
	}
	const routingFields = mentionRoutingFields(routingField.routing);

	// Dispatch runs in the background by default (no focus stealing); only an
	// explicit `--focus` (Commander: focus === true) tells the desktop to switch
	// to and focus the target agent/tab. The `background` bit is threaded to both
	// the new-tab and existing-tab command paths.
	const background = resolveBackgroundFlag(options, 'dispatch-new-tab');

	// Who is dispatching, when this runs inside a Maestro agent's shell. The
	// desktop uses it to mark the hand-off in the CALLER's transcript; a human or
	// an external script has no identity and the message goes out unchanged.
	const callerIdentity = readCallerIdentity(process.env);
	const caller = callerMessageFields(callerIdentity);

	// The Auto Run this runs under, when it is a task of one. Its tracking is
	// best-effort by design: the hand-off happens either way, and the reply says
	// whether the run will wait for it.
	const autoRunId = readCallerAutoRunId(process.env);
	const callback = buildCallbackFields(options, agentId, callerIdentity, autoRunId);
	if (!callback.ok) return callback.response;

	// The consult budget, checked last so a dispatch that was never going to
	// start spends nothing. A dispatch from an agent's shell is a delegation made
	// while working on some user message: it spends one from that message's
	// chain, and when the chain is out it is refused here, loudly, because a
	// silent no-op would read to the calling agent as work that was handed over.
	// A dispatch the user runs is their own message and always passes. Either
	// way the target's place in the chain travels in the message, on all three
	// paths below, and the desktop applies it to the turn the prompt starts, so
	// what THAT agent asks and delegates is counted against the same budget (see
	// admitConsult). The spend is made before the desktop is reached, so a
	// dispatch the desktop then refuses (a busy tab, an app that is not running)
	// has still spent one: a caller retrying against a refusal is bounded too.
	let chain: { consultChain?: ConsultChain } = {};
	if (!options.skipConsultBudget) {
		const admission = admitCliConsult();
		if (!admission.allowed) {
			return { success: false, error: admission.message, code: admission.code };
		}
		chain = { consultChain: admission.chain };
	}

	// --queue routes through the renderer's authoritative execution queue.
	const result = queue
		? await runQueueDispatch(
				withMaestroClient,
				agentId,
				message,
				options,
				background,
				callback.fields,
				routingFields,
				{ ...caller, ...chain }
			)
		: await deliverDispatch(withMaestroClient, agentId, message, options, {
				background,
				callbackFields: callback.fields,
				callerAgentId: callback.callerAgentId,
				routingFields,
				caller: { ...caller, ...chain },
			});
	// Nothing reached a desktop (it fails at connect), so the host is the one place left to send.
	if (hostRoute && result.code === MAESTRO_NOT_RUNNING_CODE) {
		return runPeerDispatch(hostRoute, message, options, queue, routingField.routing, {
			desktopDown: true,
		});
	}
	if (!autoRunId || !result.success) return result;
	// A callback with a destination of its own (another agent, a `--callback-tab`) is not the run's.
	if (callback.callerAgentId && !callback.autoRunTracked) return result;
	// The desktop says whether the run took it. A desktop that predates that field
	// tracked a plain dispatch whenever it acked a callback, and never tracked one
	// that also named `--notify-on-complete`.
	const desktopTracked = result.autoRunTracked ?? !callback.callerAgentId;
	return {
		...result,
		autoRunTracked: callback.autoRunTracked === true && !!result.callbackId && desktopTracked,
	};
}

/** What a resolved dispatch sends beside the prompt. */
interface DeliveryFields {
	background: boolean;
	callbackFields: Record<string, unknown>;
	/** Set when a completion callback was asked for; its ack is then required. */
	callerAgentId?: string;
	routingFields: Record<string, unknown>;
	caller: Record<string, unknown>;
}

/**
 * Deliver a prompt with `new_ai_tab_with_prompt` (`--new-tab`) or `send_command`, through `run`,
 * and read the reply. One body for the local desktop and a peer's host, which answers both
 * messages with the desktop's reply types and fields.
 */
async function deliverDispatch(
	run: BridgeRunner,
	agentId: string,
	message: string,
	options: DispatchOptions,
	{ background, callbackFields, callerAgentId, routingFields, caller }: DeliveryFields
): Promise<DispatchResponse> {
	const callback = { fields: callbackFields, callerAgentId };
	const dispatchId = options.dispatchId ?? generateUUID();
	let awaitingDispatchAck = false;
	try {
		const dispatched = await run(async (client): Promise<DispatchedPrompt> => {
			if (options.newTab) {
				awaitingDispatchAck = true;
				const result = await client.sendCommand<{
					success?: boolean;
					dispatchId?: string;
					admission?: PianolaDispatchReceipt;
					unknown?: boolean;
					tabId?: string;
					callbackId?: string;
					autoRunTracked?: boolean;
					queued?: boolean;
					error?: string;
				}>(
					{
						type: 'new_ai_tab_with_prompt',
						dispatchId: dispatchId,
						automated: true,
						sessionId: agentId,
						prompt: message,
						// Background by default: a dispatched prompt is an agent talking to
						// an agent, and the tab id we return is how the caller follows it.
						...(background ? { background: true } : {}),
						// Hidden by default too, so hand-offs do not pile up chips in the
						// target's tab strip. A focused tab is never hidden.
						...(background && !options.visible ? { hidden: true } : {}),
						...callback.fields,
						...routingFields,
						...caller,
					},
					'new_ai_tab_with_prompt_result'
				);
				awaitingDispatchAck = false;
				// An explicit refusal is reported with the desktop's OWN reason.
				// `sendCommand` resolves on any reply, success or not, so a refusal
				// carrying no tab id used to fall through to the NEW_TAB_NO_ID branch
				// below and be reported as a protocol fault - which is the one thing
				// it is not (#1602).
				if (result.success === false && !result.unknown) {
					throw new Error(
						`NEW_TAB_REFUSED:${result.error || 'Maestro desktop refused the dispatch'}`
					);
				}
				// `--new-tab`'s sole purpose is to surface a fresh tab id for
				// chaining (`dispatch --tab <tabId>`). If the desktop acked
				// without one (older build / race), fail loudly with a dedicated
				// code so consumers (Maestro-Discord, Cue) can distinguish this
				// from a generic command failure instead of silently returning
				// `tabId: null` from a "successful" response.
				if (!result.tabId && !result.unknown) {
					throw new Error('NEW_TAB_NO_ID: new_ai_tab_with_prompt acknowledged without a tabId');
				}
				return {
					tabId: result.tabId,
					...(result.dispatchId ? { dispatchId: result.dispatchId } : {}),
					...(result.admission ? { admission: result.admission } : {}),
					...(result.unknown ? { unknown: true } : {}),
					callbackId: result.callbackId,
					...(typeof result.autoRunTracked === 'boolean'
						? { autoRunTracked: result.autoRunTracked }
						: {}),
					queued: result.queued === true,
				};
			}
			awaitingDispatchAck = true;
			const result = await client.sendCommand<{
				success?: boolean;
				unknown?: boolean;
				dispatchId?: string;
				admission?: PianolaDispatchReceipt;
				tabId?: string;
				callbackId?: string;
				autoRunTracked?: boolean;
				queued?: boolean;
				itemId?: string;
				queuePosition?: number;
				error?: string;
				code?: string;
			}>(
				{
					dispatchId,
					// Its own type, so a desktop without the guard rejects it (UNSUPPORTED)
					// rather than sending unguarded.
					...(options.ifLastMessage !== undefined
						? {
								type: 'send_command_if_last_message',
								ifLastMessageId: options.ifLastMessage.trim(),
							}
						: { type: 'send_command' }),
					sessionId: agentId,
					automated: true,
					command: message,
					inputMode: 'ai',
					...(options.tab ? { tabId: options.tab } : {}),
					...(options.force ? { force: true } : {}),
					// Dispatch is background-by-default on BOTH paths (see the
					// resolve above); `--focus` is the opt-out. Do not re-resolve
					// under the `dispatch` key here - that key describes the
					// foreground default this verb deliberately does not take, and a
					// second `background` field in this object silently shadows the
					// spread below it.
					...(background ? { background: true } : {}),
					...callback.fields,
					...routingFields,
					...caller,
				},
				'command_result'
			);
			// Same rule as the new-tab branch above: `sendCommand` resolves on any
			// reply, so a `command_result` that says `success: false` (target tab
			// mid-turn, tab gone, agent missing, a headless host refusing what it
			// cannot do) has to be read here. Reporting it as delivered would tell
			// the caller a message landed that was in fact dropped.
			awaitingDispatchAck = false;
			if (result.success === false && !result.unknown) {
				if (!result.admission)
					throw new DispatchRefusedError(
						result.error || 'Maestro refused the message',
						result.code || 'DISPATCH_REFUSED'
					);
			}
			return {
				tabId: result.tabId,
				...(result.success === false && !result.unknown
					? { refused: result.error || 'Maestro refused the message' }
					: {}),
				...(result.unknown ? { unknown: true } : {}),
				...(result.dispatchId ? { dispatchId: result.dispatchId } : {}),
				...(result.admission ? { admission: result.admission } : {}),
				callbackId: result.callbackId,
				...(typeof result.autoRunTracked === 'boolean'
					? { autoRunTracked: result.autoRunTracked }
					: {}),
				// A headless host queues the message behind the running turn and
				// says so; the desktop answers a busy target tab with a refusal.
				queued: result.queued === true,
				itemId: result.itemId,
				queuePosition: result.queuePosition,
			};
		});
		// `--tab <tabId>` is the authoritative target; the desktop handler
		// echoes it back when we pass one. If the desktop omitted it (older
		// build / no active tab known), fall back to the value the caller
		// supplied so callers can still chain dispatches deterministically.
		const resolvedTabId = dispatched.tabId ?? options.tab ?? null;
		if (
			callback.callerAgentId &&
			!dispatched.callbackId &&
			!dispatched.unknown &&
			!dispatched.refused
		) {
			return callbackNotArmedResponse(agentId, resolvedTabId);
		}
		return {
			success: !dispatched.unknown && !dispatched.refused,
			...(dispatched.refused ? { code: 'DISPATCH_REFUSED', error: dispatched.refused } : {}),
			...(dispatched.dispatchId ? { dispatchId: dispatched.dispatchId } : {}),
			...(dispatched.admission ? { admission: dispatched.admission } : {}),
			...(dispatched.unknown
				? {
						unknown: true,
						code: 'DISPATCH_UNKNOWN',
						error: dispatched.admission
							? 'Delivery is unknown; reconcile with the same dispatch ID. Do not send a new dispatch.'
							: 'Delivery is unknown. No durable admission was confirmed. Check the target tab before sending again.',
					}
				: {}),
			agentId,
			sessionId: resolvedTabId,
			tabId: resolvedTabId,
			// A queued reply (a slash command for a fresh tab, a headless host
			// behind a running turn) says so, rather than reading as dispatched now.
			...(dispatched.queued ? { queued: true } : {}),
			...(dispatched.queued && dispatched.queuePosition !== undefined
				? { queuePosition: dispatched.queuePosition }
				: {}),
			...(dispatched.queued && dispatched.itemId ? { itemId: dispatched.itemId } : {}),
			...(dispatched.callbackId ? { callbackId: dispatched.callbackId } : {}),
			...(dispatched.autoRunTracked !== undefined
				? { autoRunTracked: dispatched.autoRunTracked }
				: {}),
			...(callback.callerAgentId ? { notifyOnComplete: callback.callerAgentId } : {}),
		};
	} catch (error) {
		// A peer that could not be attached is reported by the peer path, with its code.
		if (error instanceof PeerResolveError) throw error;
		if (error instanceof CallerRunUnavailableError) return mapDispatchError(error, agentId);
		if (awaitingDispatchAck)
			return {
				success: false,
				unknown: true,
				dispatchId: dispatchId,
				agentId,
				code: 'DISPATCH_UNKNOWN',
				tabId: options.tab ?? null,
				error:
					'The host acknowledgment was lost. No durable admission was confirmed. Check the target tab before sending again.',
			};
		return mapDispatchError(error, agentId);
	}
}

/**
 * `dispatch --queue` path. Routes the prompt to the renderer's authoritative
 * execution queue via the enqueue_command round-trip. A busy target joins the
 * queue (FIFO by timestamp); an idle target dispatches immediately. Returns the
 * tab/session id plus queue position so scripts can track status. The queue
 * lives in the desktop renderer, so this fails with MAESTRO_NOT_RUNNING when the
 * app is down - exactly like every other dispatch mode.
 */
async function runQueueDispatch(
	run: BridgeRunner,
	agentId: string,
	message: string,
	options: DispatchOptions,
	background: boolean,
	callbackFields: Record<string, unknown>,
	routingFields: Record<string, unknown>,
	/** Who is dispatching and the target's place in the consult chain. */
	callerFields: Record<string, unknown>
): Promise<DispatchResponse> {
	const dispatchId = options.dispatchId ?? generateUUID();
	let awaitingQueueAck = false;
	try {
		const result = await run(async (client) => {
			awaitingQueueAck = true;
			const reply = await client.sendCommand<{
				success?: boolean;
				durable?: boolean;
				queuedAccepted?: boolean;
				unknown?: boolean;
				dispatchId?: string;
				admission?: PianolaDispatchReceipt;
				tabId?: string;
				queued?: boolean;
				queuePosition?: number;
				queueLength?: number;
				itemId?: string;
				callbackId?: string;
				autoRunTracked?: boolean;
				error?: string;
			}>(
				{
					type: 'enqueue_command',
					dispatchId,
					automated: true,
					sessionId: agentId,
					command: message,
					inputMode: 'ai',
					...(options.tab ? { tabId: options.tab } : {}),
					...(background ? { background: true } : {}),
					...(options.held ? { held: true } : {}),
					...callbackFields,
					...routingFields,
					...callerFields,
				},
				'enqueue_command_result'
			);
			awaitingQueueAck = false;
			return reply;
		});

		if (result.unknown || result.admission?.outcome === 'unknown')
			return {
				success: false,
				unknown: true,
				code: 'DISPATCH_UNKNOWN',
				agentId,
				dispatchId,
				tabId: result.tabId ?? options.tab ?? null,
				itemId: result.itemId,
				admission: result.admission,
				error:
					'Queue admission unknown. Reconcile with the same --dispatch-id; do not resend with a new ID.',
			};
		if (result.success === false) {
			const err = result.error ?? 'Enqueue failed';
			const lower = err.toLowerCase();
			const code = lower.includes('session not found')
				? 'SESSION_NOT_FOUND'
				: lower.startsWith('tab not found')
					? 'TAB_NOT_FOUND'
					: 'ENQUEUE_FAILED';
			return { success: false, error: err, code, dispatchId, admission: result.admission };
		}

		const resolvedTabId = result.tabId ?? options.tab ?? null;
		if (typeof callbackFields.notifyOnComplete === 'string' && !result.callbackId) {
			return callbackNotArmedResponse(agentId, resolvedTabId);
		}
		return {
			success: true,
			agentId,
			sessionId: resolvedTabId,
			tabId: resolvedTabId,
			...(result.dispatchId ? { dispatchId: result.dispatchId } : {}),
			...(result.admission ? { admission: result.admission } : {}),
			queued: result.queued === true,
			...(typeof result.durable === 'boolean' ? { durable: result.durable } : {}),
			...(typeof result.queuedAccepted === 'boolean'
				? { queuedAccepted: result.queuedAccepted }
				: {}),
			...(options.held && result.queued ? { held: true } : {}),
			...(result.queuePosition !== undefined ? { queuePosition: result.queuePosition } : {}),
			...(result.itemId ? { itemId: result.itemId } : {}),
			...(result.callbackId ? { callbackId: result.callbackId } : {}),
			...(typeof result.autoRunTracked === 'boolean'
				? { autoRunTracked: result.autoRunTracked }
				: {}),
			...(typeof callbackFields.notifyOnComplete === 'string'
				? { notifyOnComplete: callbackFields.notifyOnComplete }
				: {}),
		};
	} catch (error) {
		if (error instanceof PeerResolveError) throw error;
		if (error instanceof CallerRunUnavailableError) return mapDispatchError(error, agentId);
		if (awaitingQueueAck)
			return {
				success: false,
				unknown: true,
				dispatchId,
				agentId,
				code: 'DISPATCH_UNKNOWN',
				error:
					'Queue acknowledgment lost. Reconcile with the same --dispatch-id; do not resend with a new ID.',
			};
		return mapDispatchError(error, agentId);
	}
}

/** A peer failure as a dispatch response: the `PEER_*` code, the peer, and the exit code. */
function peerFailureResponse(error: PeerResolveError): DispatchResponse {
	return {
		success: false,
		error: error.message,
		code: peerErrorCode(error.code),
		exitCode: error.exitCode,
		...(error.peer ? { peer: error.peer } : {}),
	};
}

/**
 * Dispatch to an agent on a peer's host: the same `send_command`, `new_ai_tab_with_prompt` or
 * `enqueue_command` the desktop path sends, over the peer's bridge. Taken for a `peer:agent`
 * target, and for a hosted agent of this desktop only while the desktop is not running
 * (`desktopDown`). What only this machine's desktop can resolve is refused before anything is
 * sent, naming which of the two cases it is: a completion callback names a LOCAL agent the host
 * cannot wake, a routing steers consults of LOCAL @mentions, and the caller's hand-off marker
 * belongs in a LOCAL transcript. A lost acknowledgement is `DISPATCH_UNKNOWN`.
 * Only a durable admission receipt identifies an attempt that can be reconciled.
 */
async function runPeerDispatch(
	target: PeerTarget,
	message: string,
	options: DispatchOptions,
	queue: boolean,
	routing: MentionRouting | undefined,
	{ desktopDown = false }: { desktopDown?: boolean } = {}
): Promise<DispatchResponse> {
	const localOnly = options.notifyOnComplete
		? '--notify-on-complete'
		: options.callbackTab !== undefined ||
			  options.callbackPrompt !== undefined ||
			  options.callbackTimeout !== undefined
			? '--callback-tab / --callback-prompt / --callback-timeout'
			: routing
				? '--routing'
				: undefined;
	if (localOnly) {
		return {
			success: false,
			error: desktopDown
				? `${localOnly} needs the Maestro desktop running: this agent is hosted on "${target.peer}", and only the desktop can wake a local agent when its turn ends or route its @mentions. Open Maestro and dispatch again, or dispatch without it.`
				: `${localOnly} cannot reach across to peer "${target.peer}": a callback wakes a local agent, and a routing steers local @mentions. Dispatch without it.`,
			code: 'INVALID_OPTIONS',
			peer: target.peer,
		};
	}

	// A peer dispatch spends from this machine's chain like a local one, and the chain travels with
	// the prompt. The host counts it in its own ledger, so work handed back and forth between two
	// hosts stays in one chain and stops at the budget of each.
	let chain: { consultChain?: ConsultChain } = {};
	if (!options.skipConsultBudget) {
		const admission = admitCliConsult();
		if (!admission.allowed) {
			return { success: false, error: admission.message, code: admission.code, peer: target.peer };
		}
		chain = { consultChain: admission.chain };
	}

	let resolved;
	try {
		resolved = await resolvePeerAgent(target);
	} catch (error) {
		if (error instanceof PeerResolveError) return peerFailureResponse(error);
		throw error;
	}
	const { agent, peer, withBridge } = resolved;
	const background = resolveBackgroundFlag(options, 'dispatch-new-tab');
	// The host stamps the turn's History entry with this machine, so the shared History names
	// whose work it was. A desktop ignores the field.
	const origin = { originHost: os.hostname(), ...chain };
	try {
		const response = queue
			? await runQueueDispatch(withBridge, agent.id, message, options, background, {}, {}, origin)
			: await deliverDispatch(withBridge, agent.id, message, options, {
					background,
					callbackFields: {},
					routingFields: {},
					caller: origin,
				});
		return { ...response, peer };
	} catch (error) {
		if (error instanceof PeerResolveError) return peerFailureResponse(error);
		throw error;
	} finally {
		await resolved.release();
	}
}

/**
 * Print the dispatch receipt and exit with the CLI error code on failure. Preserve admission
 * and unknown outcomes in JSON so callers can reconcile without resending.
 */
/** What a linked agent's computer cannot honor: its tabs, queue and settings are not known here. */
const LOCAL_TARGET_FLAGS: ReadonlyArray<[keyof DispatchOptions, string]> = [
	['tab', '--tab'],
	['focus', '--focus'],
	['force', '--force'],
	['queue', '--queue'],
	['wait', '--wait'],
	['held', '--held'],
	['routing', '--routing'],
	['dispatchId', '--dispatch-id'],
	['ifLastMessage', '--if-last-message'],
	['unlessAutoDrive', '--unless-auto-drive'],
	['notifyOnComplete', '--notify-on-complete'],
	['callbackTab', '--callback-tab'],
	['callbackPrompt', '--callback-prompt'],
	['callbackTimeout', '--callback-timeout'],
];

/**
 * Dispatch to an agent on a linked computer (`src/shared/agentLinks.ts`): always a new background
 * tab there. Undefined when no live link shares such an agent, so the caller reports its own miss.
 * Takes the options as typed: the Auto Run defaults add a callback, which cannot cross computers.
 */
async function runLinkedDispatch(
	ref: string,
	message: string,
	options: DispatchOptions
): Promise<DispatchResponse | undefined> {
	const target = await resolveLinkedAgent(ref);
	if (!target) return undefined;
	if (typeof target === 'string') {
		return { success: false, error: target, code: AGENT_LINK_ERROR_CODE };
	}
	const where = { agentId: target.id, peer: target.computer };
	const conflict = LOCAL_TARGET_FLAGS.find(([key]) => options[key] !== undefined);
	if (conflict) {
		return {
			success: false,
			error: `${conflict[1]} cannot reach across to the linked computer "${target.computer}": the prompt opens a new background tab there. Dispatch without it.`,
			code: 'INVALID_OPTIONS',
			...where,
		};
	}
	const admission = admitCliConsult();
	if (!admission.allowed) {
		return { success: false, error: admission.message, code: admission.code, ...where };
	}
	try {
		const { success, tabId, error, unknown } = await callLinkedAgent(target, {
			op: 'dispatch',
			text: message,
			consultChain: admission.chain,
			...(options.visible ? { visible: true } : {}),
		});
		return {
			success,
			...where,
			...(tabId ? { sessionId: tabId, tabId } : {}),
			...(success ? {} : { error: error ?? 'It was not delivered', code: AGENT_LINK_ERROR_CODE }),
			...(unknown ? { unknown: true } : {}),
			// Auto Run hears back by callback, which cannot cross computers: say it will not wait.
			...(success && readCallerAutoRunId(process.env) ? { autoRunTracked: false } : {}),
		};
	} catch (error) {
		return { ...mapDispatchError(error, target.id), ...where };
	}
}

/**
 * Flags that only mean something for a turn. A shell command starts no turn, so
 * there is no busy tab to wait for or bypass and no turn end to call back on.
 */
const TURN_ONLY_FLAGS: ReadonlyArray<[keyof DispatchOptions, string]> = [
	['newTab', '--new-tab'],
	['visible', '--visible'],
	['force', '--force'],
	['queue', '--queue'],
	['wait', '--wait'],
	['held', '--held'],
	['routing', '--routing'],
	['dispatchId', '--dispatch-id'],
	['ifLastMessage', '--if-last-message'],
	['unlessAutoDrive', '--unless-auto-drive'],
	['notifyOnComplete', '--notify-on-complete'],
	['callbackTab', '--callback-tab'],
	['callbackPrompt', '--callback-prompt'],
	['callbackTimeout', '--callback-timeout'],
];

/**
 * `dispatch --shell` path: command mode (`!`) from the CLI. Runs now, even while
 * the tab is mid-turn, and returns as soon as the card exists.
 */
async function runShellDispatch(
	agentIdArg: string,
	command: string,
	options: DispatchOptions
): Promise<DispatchResponse> {
	const conflict = TURN_ONLY_FLAGS.find(([key]) => options[key] !== undefined);
	if (conflict) {
		return {
			success: false,
			error: `--shell cannot be combined with ${conflict[1]} (a shell command is not an agent turn; it runs now in an existing tab)`,
			code: 'INVALID_OPTIONS',
		};
	}
	if (!command.trim()) {
		return { success: false, error: '--shell requires a command', code: 'INVALID_OPTIONS' };
	}

	let agentId: string;
	try {
		agentId = resolveAgentId(agentIdArg);
	} catch (error) {
		const msg = error instanceof Error ? error.message : 'Unknown error';
		return { success: false, error: msg, code: 'AGENT_NOT_FOUND' };
	}

	const askedRunId = options.runId?.trim() || generateUUID();
	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<ChatShellCommandResult>(
				{
					type: 'chat_shell_command',
					action: 'run',
					sessionId: agentId,
					command,
					runId: askedRunId,
					...(options.tab ? { tabId: options.tab } : {}),
					...(resolveBackgroundFlag(options, 'dispatch-new-tab') ? { background: true } : {}),
				},
				'chat_shell_command_result'
			)
		);
		if (!result.success) {
			const { error, code = 'COMMAND_FAILED' } = result;
			return { success: false, error, code, runId: askedRunId };
		}
		const { runId, tabId, cwd } = result.run;
		return { success: true, agentId, sessionId: tabId, tabId, runId, cwd };
	} catch (error) {
		return { ...mapDispatchError(error, agentId), runId: askedRunId };
	}
}

export async function dispatch(
	agentIdArg: string,
	message: string,
	options: DispatchOptions
): Promise<void> {
	const result = await runDispatch(agentIdArg, message, options);

	if (!result.success) {
		const { exitCode, ...printed } = result;
		const finalExit =
			exitCode ??
			(printed.code === MAESTRO_NOT_RUNNING_CODE ? ExitCode.NotRunning : ExitCode.GeneralError);
		if (printed.unknown || printed.admission) {
			console.log(JSON.stringify(printed, null, 2));
			exitWith(finalExit);
			return;
		}
		return emitCodedError(printed.error ?? 'Unknown error', printed.code ?? 'UNKNOWN', {
			extra: {
				...(printed.peer ? { peer: printed.peer } : {}),
				...(printed.runId ? { runId: printed.runId } : {}),
			},
			...(printed.code === CALLER_RUN_UNAVAILABLE_CODE
				? { stderrNote: CALLER_RUN_UNAVAILABLE_HINT }
				: {}),
			exitCode: finalExit,
		});
	}

	console.log(
		JSON.stringify(
			{
				success: true,
				agentId: result.agentId,
				sessionId: result.sessionId,
				tabId: result.tabId,
				...(result.dispatchId ? { dispatchId: result.dispatchId } : {}),
				...(result.admission ? { admission: result.admission } : {}),
				...(result.queued !== undefined ? { queued: result.queued } : {}),
				...(result.durable !== undefined ? { durable: result.durable } : {}),
				...(result.queuedAccepted !== undefined ? { queuedAccepted: result.queuedAccepted } : {}),
				...(result.held ? { held: true } : {}),
				...(result.queuePosition !== undefined ? { queuePosition: result.queuePosition } : {}),
				...(result.itemId ? { itemId: result.itemId } : {}),
				...(result.callbackId ? { callbackId: result.callbackId } : {}),
				...(result.notifyOnComplete ? { notifyOnComplete: result.notifyOnComplete } : {}),
				// Read by the dispatching agent as it decides its next step: a turn
				// that waits for the result deadlocks on its own queued callback.
				...(result.callbackId ? { note: DISPATCH_CALLBACK_TURN_RULE } : {}),
				...(result.autoRunTracked !== undefined ? { autoRunTracked: result.autoRunTracked } : {}),
				...(result.peer ? { peer: result.peer } : {}),
				...(result.runId ? { runId: result.runId, cwd: result.cwd } : {}),
			},
			null,
			2
		)
	);
	if (result.autoRunTracked === false) {
		console.error(
			result.callbackId
				? 'Note: this Auto Run will not wait for this dispatch. Its result goes to a new background tab of the notified agent.'
				: 'Note: this Auto Run will not wait for this dispatch or receive its result. Dispatch with --new-tab or --tab for the run to track it.'
		);
	}
}
