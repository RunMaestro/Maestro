// Tab commands - manage an agent's AI tabs in the running desktop app: open a
// new tab (optionally seeded with a prompt), close, rename, star/unstar, and
// move. These mirror the tab bar and AI tab overlay menu via the new_tab,
// new_ai_tab_with_prompt, close_tab, rename_tab, star_tab, and reorder_tab WS
// messages.
//
// Mutating verbs accept a tab ID (exact or unique prefix) and resolve the
// owning agent automatically, so "maestro-cli tab close <tab-id>" just works.
// The literal "active" targets whatever tab is on screen (of --agent's agent,
// or of the focused agent). Find tab IDs with "maestro-cli session list".
//
// The per-tab settings verbs (thinking, read-only, model, effort, cyber-access,
// enter-to-send, save-to-history) are the CLI half of the composer chips: one
// tab's state, written through the allowlisted + flushed config path so a
// script can set a value and read it straight back with "tab show".
//
// "tab closed" and "tab reopen" are the CLI half of Cmd+Shift+T: they read and
// restore an agent's closed-tab stack through the closed_tab_command message,
// which the renderer answers with the shortcut's own reopen function.
//
// "tab pins list|add|remove|rename|show" are the CLI half of message pins: the
// pin button on a message and the pin panel, through message_pin_command.
//
// "tab compact", "tab merge" and "tab transfer" are the overlay menu's Context:
// Compact, Merge Into and Send to Agent, sent as summarize_context,
// merge_context and transfer_context and run by the menu's own handlers.
// "tab continuity" is the read-only preview of what a continuation must keep,
// sent as its own continuity_preview message (never a flag on summarize_context,
// which an older desktop would answer by compacting).
//
// Federation: "tab new", "tab close", "tab rename", "tab star" and "tab unstar" take
// `--agent peer:agent` to act on an agent a peer's host owns. They reach the
// host over the peer's forward and run the shared `runPeerAgentAction()`, the
// same function the desktop's mirrored tab strip calls, so nothing here writes
// a local store. On a peer, <tab-id> resolves against the host's tabs.

import {
	sendSimpleCommand,
	reportResult,
	failCommand,
	resolveAgentOrFail,
	resolveDesktopAgentId,
	resolveTabEntry,
	resolveTabOwner,
	type SimpleResult,
	exitIfMaestroNotRunning,
	errorFrameMessage,
	failFromError,
	ACTIVE_TAB_KEYWORD,
} from '../services/session-command';
import { getSessionById } from '../services/storage';
import { describeAgentCodexModelIssue, readAgentCodexAccess } from '../services/codex-access';
import { codexCyberAccessLabel, type CodexCyberAccessProgram } from '../../shared/codexCyberAccess';
import { withMaestroClient, CommandTimeoutError } from '../services/maestro-client';
import { ExitCode, exitWith } from '../exit-codes';
import {
	TAB_CONTEXT_OP_CLI_MARGIN_MS,
	TAB_CONTEXT_OP_MESSAGES,
	TAB_CONTEXT_OP_REPLY_MS,
	buildTabContextOpMessage,
	normalizeTabContextOpResult,
	type TabContextOp,
	type TabContextOpRequest,
	type TabContextOpResult,
} from '../../shared/tabContextOps';
import { formatError, formatSuccess } from '../output/formatter';
import { printTranslationReport } from '../services/translation-report';
import {
	isTranslationFallback,
	TRANSLATION_FALLBACKS,
	type TranslationReport,
} from '../../shared/maestro-lib/translation/types';
import {
	limitationsNeedingAcceptance,
	translationHasNoConverter,
} from '../../shared/maestro-lib/translation/limitations';
import type { QueuedItemSnapshot } from '../../shared/queueSnapshot';
import { AGENT_IDS } from '../../shared/agentIds';
import { AUTO_MODEL, isAutoModel } from '../../shared/autoModel';
import { asThinkingMode, nextThinkingMode, type ThinkingMode } from '../../shared/types';
import type { ReorderTabResult } from '../../shared/reorderTab';
import type { DesktopTabEntry } from '../../shared/desktopTabs';
import { formatRunOnSpec } from '../../shared/local-models/run-on';
import { readRunOnFlags, reportedRunOnFlagContext } from '../services/run-on';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import { formatRelativeTime } from '../../shared/formatters';
import type { ClosedTabCommandRequest, ClosedTabSummary } from '../../shared/closedTabCommands';
import {
	MESSAGE_PIN_LAST_TARGETS,
	type MessagePinCommandRequest,
	type MessagePinLastTarget,
	type MessagePinSummary,
} from '../../shared/messagePinCommands';
import type {
	DeclinedStepCommandAction,
	DeclinedStepCommandResult,
} from '../../shared/declinedStepCommands';
import {
	MESSAGE_DELETE_COMMAND,
	MESSAGE_DELETE_REPLY_MS,
	MESSAGE_DELETE_RESULT,
	readDeletedEntryIds,
} from '../../shared/messageDeletion';
import {
	SESSION_REFRESH_COMMAND,
	SESSION_REFRESH_REPLY_MS,
	SESSION_REFRESH_RESULT,
	normalizeSessionRefreshResult,
} from '../../shared/sessionRefresh';
import { resolveAgentId, readActiveAgentId, readLiveSessions } from '../services/storage';
import {
	PeerResolveError,
	hostCallError,
	peerAgentRef,
	peerErrorCode,
	pickHostTab,
	routeAgentTarget,
	withPeerAgent,
	type PeerTarget,
} from '../services/peer-resolver';
import {
	runPeerAgentAction,
	type PeerAgentAction,
	type PeerAgentActionResult,
} from '../../shared/maestro-lib/client/peer-actions';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';

interface TabNewOptions {
	agent: string;
	prompt?: string;
	background?: boolean;
	focus?: boolean;
	json?: boolean;
}

interface TabMutateOptions {
	/** Disambiguates the `active` tab id: whose active tab did you mean? */
	agent?: string;
	json?: boolean;
}

/** `--agent` as a peer target, or null for a local agent (and always null while Federation is off). */
function peerTabTarget(agent: string | undefined): PeerTarget | null {
	if (!agent) return null;
	const route = routeAgentTarget(agent);
	return route.kind === 'peer' ? route.target : null;
}

/**
 * Run one tab action on a peer's agent and report it the way the local verb does, plus `peer`.
 * `build` picks the action from the host's record; a throw there (an unknown tab) is reported
 * with the agent's `peer:agent` address. Nothing is retried.
 */
async function peerTabAction(
	target: PeerTarget,
	json: boolean | undefined,
	build: (agent: AgentRecord) => PeerAgentAction,
	describe: (result: PeerAgentActionResult) => string
): Promise<void> {
	let done: { peer: string; agentId: string; result: PeerAgentActionResult };
	try {
		done = await withPeerAgent(target, async ({ agent, client, peer }) => {
			let action: PeerAgentAction;
			try {
				action = build(agent);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new PeerResolveError(
					'host-failed',
					`${message} (agent ${peerAgentRef(peer, agent.id)})`,
					ExitCode.GeneralError,
					peer
				);
			}
			const ran = await runPeerAgentAction(client, agent, action);
			if (!ran.ok) throw hostCallError(peer, ran.error);
			return { peer, agentId: agent.id, result: ran.value };
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const peerError = error instanceof PeerResolveError ? error : undefined;
		if (json) {
			console.log(
				JSON.stringify({
					success: false,
					error: message,
					...(peerError ? { code: peerErrorCode(peerError.code), peer: peerError.peer } : {}),
				})
			);
		} else {
			console.error(formatError(message));
		}
		return exitWith(peerError?.exitCode ?? ExitCode.GeneralError);
	}
	const tabId = 'tabId' in done.result ? done.result.tabId : null;
	if (json) {
		console.log(JSON.stringify({ success: true, agentId: done.agentId, tabId, peer: done.peer }));
	} else {
		console.log(
			formatSuccess(`${describe(done.result)} on ${peerAgentRef(done.peer, done.agentId)}`)
		);
	}
}

export async function tabNew(options: TabNewOptions): Promise<void> {
	const peerTarget = peerTabTarget(options.agent);
	if (peerTarget) {
		if (options.prompt?.trim()) {
			failCommand(
				`--prompt is not available for a peer's agent. Open the tab, then send to it, or use: maestro-cli dispatch ${options.agent} <prompt>`,
				options.json
			);
		}
		return peerTabAction(
			peerTarget,
			options.json,
			() => ({ kind: 'new-tab' }),
			(result) => `Opened new tab ${'tabId' in result ? result.tabId : ''}`.trim()
		);
	}
	const prompt = options.prompt?.trim();
	// Keyed by VERB, not by message. `tab new --prompt` sends the same
	// `new_ai_tab_with_prompt` as `dispatch --new-tab` but has always focused,
	// while dispatch has always been background - so the message cannot be what
	// decides, or one of the two would change behaviour.
	const background = resolveBackgroundFlag(options, 'tab-new');

	try {
		const sessionId = await resolveDesktopAgentId(options.agent);
		const payload = prompt
			? { type: 'new_ai_tab_with_prompt', sessionId, prompt, background }
			: { type: 'new_tab', sessionId, background };
		const responseType = prompt ? 'new_ai_tab_with_prompt_result' : 'new_tab_result';
		const result = await sendSimpleCommand(payload, responseType);

		if (!result.success) {
			failCommand((result.error as string) || 'Failed to create tab', options.json);
		}
		const tabId = result.tabId as string | undefined;
		if (options.json) {
			console.log(JSON.stringify({ success: true, sessionId, tabId: tabId ?? null, background }));
		} else {
			console.log(
				formatSuccess(`Opened new tab for ${sessionId}${background ? ' (background tab)' : ''}`)
			);
			if (tabId) console.log(`  Tab: ${tabId}`);
		}
	} catch (error) {
		failFromError(error, options.json);
	}
}

/**
 * Shared driver for tab-targeted verbs: resolve the tab's owning agent, send the
 * built message, and report the result.
 */
async function tabAction(
	tabId: string,
	options: TabMutateOptions,
	build: (owner: { agentId: string; tabId: string }) => {
		type: string;
		responseType: string;
		successMessage: string;
		extraPayload?: Record<string, unknown>;
	}
): Promise<void> {
	let owner: { agentId: string; tabId: string };
	try {
		owner = await resolveTabOwner(tabId, options.agent);
	} catch (error) {
		return failFromError(error, options.json);
	}

	const { type, responseType, successMessage, extraPayload } = build(owner);
	try {
		const result: SimpleResult = await sendSimpleCommand(
			{ type, sessionId: owner.agentId, tabId: owner.tabId, ...extraPayload },
			responseType
		);
		reportResult(result, {
			json: options.json,
			successMessage,
			jsonExtra: { tabId: owner.tabId, agentId: owner.agentId },
		});
	} catch (error) {
		failFromError(error, options.json);
	}
}

export async function tabClose(tabId: string, options: TabMutateOptions): Promise<void> {
	const peerTarget = peerTabTarget(options.agent);
	if (peerTarget) {
		return peerTabAction(
			peerTarget,
			options.json,
			(agent) => ({
				kind: 'close-tab',
				tabId: pickHostTab(agent.aiTabs ?? [], tabId, agent.activeTabId).id,
			}),
			(result) => `Closed tab ${'tabId' in result ? result.tabId : tabId}`
		);
	}
	await tabAction(tabId, options, (owner) => ({
		type: 'close_tab',
		responseType: 'close_tab_result',
		successMessage: `Closed tab ${owner.tabId}`,
	}));
}

/**
 * `maestro-cli tab delete-message <tab-id> <message-id>` - the message's Delete: the message you
 * sent (its transcript entry id, exact) leaves the tab with the reply that followed it, and leaves
 * the agent's provider session too, so the agent forgets it. A hosted agent's message is deleted
 * on its host, for every client of that host.
 */
export async function tabDeleteMessage(
	tabId: string,
	messageId: string,
	options: TabMutateOptions
): Promise<void> {
	const trimmed = (messageId ?? '').trim();
	if (!trimmed) failCommand('Message id must not be empty', options.json);
	const removedCount = (result: PeerAgentActionResult) =>
		result.kind === 'delete-message' ? result.removedIds.length : 0;
	const peerTarget = peerTabTarget(options.agent);
	if (peerTarget) {
		return peerTabAction(
			peerTarget,
			options.json,
			(agent) => ({
				kind: 'delete-message',
				tabId: pickHostTab(agent.aiTabs ?? [], tabId, agent.activeTabId).id,
				messageId: trimmed,
			}),
			(result) => `Deleted the message and its reply (${removedCount(result)} entries)`
		);
	}
	let owner: { agentId: string; tabId: string };
	try {
		owner = await resolveTabOwner(tabId, options.agent);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	let result: SimpleResult & { removedIds?: unknown };
	try {
		result = await sendSimpleCommand(
			{
				type: MESSAGE_DELETE_COMMAND,
				sessionId: owner.agentId,
				tabId: owner.tabId,
				messageId: trimmed,
			},
			MESSAGE_DELETE_RESULT,
			MESSAGE_DELETE_REPLY_MS
		);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	if (!result.success) {
		failCommand(
			result.error || errorFrameMessage(result) || 'The message was not deleted',
			options.json
		);
	}
	const removedIds = readDeletedEntryIds(result.removedIds);
	if (options.json) {
		console.log(
			JSON.stringify({ success: true, agentId: owner.agentId, tabId: owner.tabId, removedIds })
		);
		return;
	}
	console.log(
		formatSuccess(
			`Deleted the message and its reply from tab ${owner.tabId} (${removedIds.length} entries)`
		)
	);
}

/**
 * `maestro-cli tab refresh <tab-id>` - Refresh Session from Disk: reload the tab from its provider
 * session after turns that ran outside Maestro, and report how many messages were read.
 */
export async function tabRefresh(tabId: string, options: TabMutateOptions): Promise<void> {
	if (peerTabTarget(options.agent)) {
		return failCommand(
			"A hosted agent's session is on its host. Run `tab refresh` there.",
			options.json
		);
	}
	let owner: { agentId: string; tabId: string };
	let response: SimpleResult;
	try {
		owner = await resolveTabOwner(tabId, options.agent);
		response = await sendSimpleCommand(
			{ type: SESSION_REFRESH_COMMAND, sessionId: owner.agentId, tabId: owner.tabId },
			SESSION_REFRESH_RESULT,
			SESSION_REFRESH_REPLY_MS
		);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	if (!response.success) {
		failCommand(
			response.error || errorFrameMessage(response) || 'The session was not refreshed',
			options.json
		);
	}
	const { changed, messageCount } = normalizeSessionRefreshResult(response);
	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				agentId: owner.agentId,
				tabId: owner.tabId,
				changed,
				messageCount,
			})
		);
		return;
	}
	console.log(
		formatSuccess(
			changed
				? `Refreshed tab ${owner.tabId} from disk (${messageCount} messages read)`
				: `Tab ${owner.tabId} already matches its session on disk (${messageCount} messages read)`
		)
	);
}

export async function tabRename(
	tabId: string,
	newName: string,
	options: TabMutateOptions
): Promise<void> {
	const trimmed = (newName ?? '').trim();
	if (!trimmed) {
		failCommand('New name must not be empty', options.json);
	}
	const peerTarget = peerTabTarget(options.agent);
	if (peerTarget) {
		return peerTabAction(
			peerTarget,
			options.json,
			(agent) => ({
				kind: 'rename-tab',
				tabId: pickHostTab(agent.aiTabs ?? [], tabId, agent.activeTabId).id,
				name: trimmed,
			}),
			(result) => `Renamed tab ${'tabId' in result ? result.tabId : tabId} to "${trimmed}"`
		);
	}
	await tabAction(tabId, options, (owner) => ({
		type: 'rename_tab',
		responseType: 'rename_tab_result',
		successMessage: `Renamed tab ${owner.tabId} to "${trimmed}"`,
		extraPayload: { newName: trimmed },
	}));
}

export async function tabStar(
	tabId: string,
	starred: boolean,
	options: TabMutateOptions
): Promise<void> {
	const peerTarget = peerTabTarget(options.agent);
	if (peerTarget) {
		return peerTabAction(
			peerTarget,
			options.json,
			(agent) => ({
				kind: 'star-tab',
				tabId: pickHostTab(agent.aiTabs ?? [], tabId, agent.activeTabId).id,
				starred,
			}),
			(result) =>
				`${starred ? 'Starred' : 'Unstarred'} tab ${'tabId' in result ? result.tabId : tabId}`
		);
	}
	await tabAction(tabId, options, (owner) => ({
		type: 'star_tab',
		responseType: 'star_tab_result',
		successMessage: `${starred ? 'Starred' : 'Unstarred'} tab ${owner.tabId}`,
		extraPayload: { starred },
	}));
}

/**
 * Move a tab to a new position in its agent's tab bar (mirrors dragging a tab).
 *
 * Positions are 0-based and count the agent's AI tabs only, left to right: file,
 * browser and terminal tabs are skipped. `last` (or any index past the end)
 * moves the tab past the last AI tab. The desktop finds the tab's current place
 * and answers with both, see `src/shared/reorderTab.ts`.
 */
export async function tabMove(
	tabId: string,
	position: string,
	options: TabMutateOptions
): Promise<void> {
	const raw = (position ?? '').trim().toLowerCase();
	let toIndex: number;
	if (raw === 'last' || raw === 'end') {
		toIndex = Number.MAX_SAFE_INTEGER;
	} else if (raw === 'first' || raw === 'start') {
		toIndex = 0;
	} else {
		toIndex = raw === '' ? NaN : Number(raw);
		if (!Number.isInteger(toIndex) || toIndex < 0) {
			return failCommand(
				`Invalid position "${position}". Use a 0-based index, "first", or "last".`,
				options.json
			);
		}
	}

	try {
		const owner = await resolveTabOwner(tabId, options.agent);
		const result = await sendSimpleCommand<ReorderTabResult>(
			{ type: 'reorder_tab', sessionId: owner.agentId, tabId: owner.tabId, toIndex },
			'reorder_tab_result'
		);
		const { fromIndex, toIndex: landed } = result;
		reportResult(result, {
			json: options.json,
			successMessage:
				fromIndex === landed
					? `Tab ${owner.tabId} is already at position ${landed}`
					: `Moved tab ${owner.tabId} from position ${fromIndex} to ${landed}`,
			jsonExtra: { tabId: owner.tabId, agentId: owner.agentId, fromIndex, toIndex: landed },
		});
	} catch (error) {
		failFromError(error, options.json);
	}
}

/**
 * Set a persistent flag on one AI tab (unread marker, save-to-history).
 *
 * These ride `update_session_config` with a `tabId` rather than a dedicated
 * message: that path is allowlisted, acked, and flushed to disk before it
 * returns, so a script can write a flag and immediately read it back with
 * `maestro-cli session list --json`.
 */
async function writeTabPatch(
	owner: { agentId: string; tabId: string },
	patch: Record<string, unknown>,
	successMessage: string,
	options: TabMutateOptions,
	jsonExtra?: Record<string, unknown>
): Promise<void> {
	try {
		const result: SimpleResult = await sendSimpleCommand(
			{
				type: 'update_session_config',
				sessionId: owner.agentId,
				configPatch: { tabId: owner.tabId, ...patch },
			},
			'update_session_config_result'
		);
		reportResult(result, {
			json: options.json,
			successMessage,
			jsonExtra: { tabId: owner.tabId, agentId: owner.agentId, ...patch, ...jsonExtra },
		});
	} catch (error) {
		failFromError(error, options.json);
	}
}

async function tabFlag(
	tabId: string,
	patch: Record<string, unknown>,
	successMessage: (owner: { agentId: string; tabId: string }) => string,
	options: TabMutateOptions
): Promise<void> {
	let owner: { agentId: string; tabId: string };
	try {
		owner = await resolveTabOwner(tabId, options.agent);
	} catch (error) {
		return failFromError(error, options.json);
	}
	await writeTabPatch(owner, patch, successMessage(owner), options);
}

/** Mark a tab unread (or read) - the blue dot that flags a tab for the human. */
export async function tabUnread(
	tabId: string,
	hasUnread: boolean,
	options: TabMutateOptions
): Promise<void> {
	await tabFlag(
		tabId,
		{ hasUnread },
		(owner) => `Marked tab ${owner.tabId} as ${hasUnread ? 'unread' : 'read'}`,
		options
	);
}

/** Toggle whether a tab's completions are synopsized into History. */
export async function tabSaveToHistory(
	tabId: string,
	saveToHistory: boolean,
	options: TabMutateOptions
): Promise<void> {
	await tabFlag(
		tabId,
		{ saveToHistory },
		(owner) => `${saveToHistory ? 'Enabled' : 'Disabled'} history saving for tab ${owner.tabId}`,
		options
	);
}

/**
 * Set (or cycle) the thinking display for one tab: `off`, `on` (temporary),
 * `sticky` (pinned), or `cycle` to advance one step the way clicking the chip
 * does. `cycle` reads the tab's current mode from the same list call that
 * resolved it, so it agrees with what is on screen rather than with a value the
 * caller guessed.
 */
export async function tabThinking(
	tabId: string,
	mode: ThinkingMode | 'cycle',
	options: TabMutateOptions
): Promise<void> {
	// `--agent peer:agent` sets the mode on the host's tab, which runs the turn (its sibling verbs
	// route the same way). `cycle` reads the host's current mode.
	const peerTarget = peerTabTarget(options.agent);
	if (peerTarget) {
		let next: ThinkingMode | undefined;
		return peerTabAction(
			peerTarget,
			options.json,
			(agent) => {
				const tab = pickHostTab(agent.aiTabs ?? [], tabId, agent.activeTabId);
				next = mode === 'cycle' ? nextThinkingMode(asThinkingMode(tab.showThinking)) : mode;
				return { kind: 'update-tab', tabId: tab.id, patch: { thinking: next } };
			},
			(result) =>
				`Thinking for tab ${'tabId' in result ? result.tabId : tabId} is now ${next ?? mode}`
		);
	}
	let entry: DesktopTabEntry;
	try {
		entry = await resolveTabEntry(tabId, options.agent);
	} catch (error) {
		return failFromError(error, options.json);
	}
	const next = mode === 'cycle' ? nextThinkingMode(entry.thinking) : mode;
	await writeTabPatch(
		entry,
		{ showThinking: next },
		`Thinking for tab ${entry.tabId} is now ${next}`,
		options
	);
}

/** Put one tab into read-only / plan mode (the agent may not modify files). */
export async function tabReadOnly(
	tabId: string,
	readOnly: boolean,
	options: TabMutateOptions
): Promise<void> {
	await tabFlag(
		tabId,
		{ readOnlyMode: readOnly },
		(owner) => `${readOnly ? 'Enabled' : 'Disabled'} read-only mode for tab ${owner.tabId}`,
		options
	);
}

/**
 * Override the model for one tab, or pass `null` to drop the override so the
 * tab inherits the agent's model again. Values are not validated against the
 * provider's model list - same as `update-agent --model`, which lets you name a
 * model the local install knows about before Maestro has probed for it. `auto`
 * is the exception.
 */
export async function tabModel(
	tabId: string,
	model: string | null,
	options: TabMutateOptions
): Promise<void> {
	await writeModelSetting(
		tabId,
		{ customModel: isAutoModel(model) ? AUTO_MODEL : model },
		(owner) =>
			model === null
				? `Tab ${owner.tabId} now inherits its provider's model`
				: `Set tab ${owner.tabId} model to ${model}`,
		options
	);
}

/**
 * Override the Codex Cyber Access Program (Daybreak) for one tab, or `null` to
 * follow the agent's setting again, then its config.toml. The CLI half of the
 * Daybreak switch in the model menu.
 */
export async function tabCyberAccess(
	tabId: string,
	program: CodexCyberAccessProgram | null,
	options: TabMutateOptions
): Promise<void> {
	await writeModelSetting(
		tabId,
		{ cyberAccessProgram: program },
		(owner) =>
			program === null
				? `Tab ${owner.tabId} now inherits the agent's Cyber Access setting`
				: `Set tab ${owner.tabId} Cyber Access to ${codexCyberAccessLabel(program)}`,
		options
	);
}

/**
 * Write one half of a tab's model and Cyber Access pair, and warn when the two
 * no longer work together. The UI switches Daybreak off with the model; a script
 * sets exactly what it names, so it is told instead of being second-guessed.
 */
async function writeModelSetting(
	tabId: string,
	patch: { customModel: string | null } | { cyberAccessProgram: CodexCyberAccessProgram | null },
	successMessage: (entry: DesktopTabEntry) => string,
	options: TabMutateOptions
): Promise<void> {
	let entry: DesktopTabEntry;
	try {
		entry = await resolveTabEntry(tabId, options.agent);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	if ('cyberAccessProgram' in patch && entry.toolType !== 'codex') {
		return failCommand(
			`Cyber Access only applies to Codex agents; tab ${entry.tabId} belongs to a ${entry.toolType} agent.`,
			options.json
		);
	}
	const agent = entry.toolType === 'codex' ? getSessionById(entry.agentId) : undefined;
	const warning =
		agent &&
		describeAgentCodexModelIssue(agent, readAgentCodexAccess(agent), {
			model: 'customModel' in patch ? patch.customModel : entry.model,
			cyberAccessProgram:
				'cyberAccessProgram' in patch ? patch.cyberAccessProgram : entry.cyberAccessProgram,
		});
	await writeTabPatch(
		entry,
		patch,
		warning ? `${successMessage(entry)}\nWarning: ${warning}` : successMessage(entry),
		options,
		agent && { codexModelWarning: warning }
	);
}

/** Override the effort/reasoning level for one tab, or `null` to inherit. */
export async function tabEffort(
	tabId: string,
	effort: string | null,
	options: TabMutateOptions
): Promise<void> {
	await tabFlag(
		tabId,
		{ customEffort: effort },
		(owner) =>
			effort === null
				? `Tab ${owner.tabId} now inherits the agent's effort`
				: `Set tab ${owner.tabId} effort to ${effort}`,
		options
	);
}

interface TabModelSourceOptions extends TabMutateOptions {
	/** Context size for a source model, as typed. Default: where the picker starts it. */
	context?: string;
}

/**
 * Set one tab's own model source, the composer model menu's source rows: a
 * source model (`<source id>:<model>`), `provider` to run the tab on its
 * provider's own models even while the agent runs on a source, or `null`
 * (`inherit`) to follow the agent's target again. The agent and its other tabs
 * are left alone; `update-agent --model-source` is the agent-wide verb.
 *
 * The spec is read the way `update-agent --model-source` reads it
 * (`readRunOnFlags`, against the tab's provider and its current target), and the
 * desktop validates it again in `setTabSettings()` before it is stored.
 */
export async function tabModelSource(
	tabId: string,
	spec: string | null,
	options: TabModelSourceOptions
): Promise<void> {
	let entry: DesktopTabEntry;
	try {
		entry = await resolveTabEntry(tabId, options.agent);
	} catch (error) {
		return failFromError(error, options.json);
	}
	if (spec === null) {
		if (options.context !== undefined) {
			return failCommand('--context sets the size of a source model, not "inherit".', options.json);
		}
		return writeTabPatch(
			entry,
			{ runOn: null },
			`Tab ${entry.tabId} now follows its agent's model source`,
			options
		);
	}
	const flags = { modelSource: spec, modelSourceContext: options.context };
	const edit = readRunOnFlags(
		flags,
		{ toolType: entry.provider ?? entry.toolType, runOn: entry.runOn },
		await reportedRunOnFlagContext(flags)
	);
	if (edit.kind === 'refused') {
		return failCommand(
			edit.error
				.replace(/^--model-source-context\b/, '--context')
				.replace(/^--model-source\b/, 'model source'),
			options.json
		);
	}
	if (edit.kind === 'unchanged') return failCommand('Name a model source.', options.json);
	const target = edit.target ?? { type: 'provider' as const };
	await writeTabPatch(
		entry,
		{ runOn: target },
		target.type === 'provider'
			? `Tab ${entry.tabId} now runs on its provider's own models`
			: `Tab ${entry.tabId} now runs on ${formatRunOnSpec(target)} (${target.contextTokens ?? 'default'} tokens of context)`,
		options
	);
}

/**
 * Override the send key for one tab, or `null` to inherit the global
 * `enterToSendAI` setting. `false` is not the same as inheriting: it pins the
 * tab to Cmd+Enter even if the global default is Enter.
 */
export async function tabEnterToSend(
	tabId: string,
	enterToSend: boolean | null,
	options: TabMutateOptions
): Promise<void> {
	await tabFlag(
		tabId,
		{ enterToSend },
		(owner) =>
			enterToSend === null
				? `Tab ${owner.tabId} now inherits the enter-to-send setting`
				: `Tab ${owner.tabId} now sends on ${enterToSend ? 'Enter' : 'Cmd+Enter'}`,
		options
	);
}

/**
 * Print one tab's settings - the read half of the verbs above, so a script can
 * check state without diffing `session list --json`. Everything comes from the
 * single list call that resolves the tab.
 */
export async function tabShow(tabId: string, options: TabMutateOptions): Promise<void> {
	let entry: DesktopTabEntry;
	try {
		entry = await resolveTabEntry(tabId, options.agent);
	} catch (error) {
		return failFromError(error, options.json);
	}

	if (options.json) {
		console.log(JSON.stringify({ success: true, tab: entry }, null, 2));
		return;
	}

	// `inherited` rather than a bare value: the three nullable fields fall back
	// to the agent (model / effort) or the global setting (enter-to-send), and
	// printing an empty column would read as "off". `undefined` is folded in
	// too: an app older than this CLI does not send these fields at all, and
	// "undefined" in a settings column reads as a bug rather than as skew.
	const inherited = (value: string | boolean | null | undefined): string =>
		value === null || value === undefined ? 'inherited' : String(value);
	const row = (label: string, value: string): void =>
		console.log(`  ${`${label}:`.padEnd(17)}${value}`);
	console.log(`Tab ${entry.tabId}${entry.active ? ' (active)' : ''}`);
	row('Agent', `${entry.agentName} (${entry.agentId})`);
	row('Provider', entry.provider ?? entry.toolType);
	row('Agent default', entry.agentProvider ?? entry.toolType);
	row('Provider pin', entry.tabProvider ?? 'inherited');
	row('Turn provider', entry.turnProvider ?? '(unknown)');
	row('Name', entry.name ?? '(unnamed)');
	row('State', entry.state);
	row('Session', entry.agentSessionId ?? '(none yet)');
	row('Model', inherited(entry.model));
	row('Effort', inherited(entry.effort));
	row('Model source', inherited(entry.modelSource));
	if (entry.toolType === 'codex') {
		row(
			'Cyber access',
			inherited(entry.cyberAccessProgram && codexCyberAccessLabel(entry.cyberAccessProgram))
		);
	}
	row('Thinking', entry.thinking ?? 'off');
	row('Read-only', String(entry.readOnly ?? false));
	row('Save to History', String(entry.saveToHistory ?? false));
	row('Enter to send', inherited(entry.enterToSend));
	row('Starred', String(entry.starred));
	row('Unread', String(entry.hasUnread ?? false));
}

interface ClosedTabOptions {
	/** Whose stack. Absent means the agent the desktop has selected. */
	agent?: string;
	json?: boolean;
}

interface ClosedTabListOptions extends ClosedTabOptions {
	/** Every agent's stack (`tab closed --all`). */
	all?: boolean;
}

/** Agents asked at once by `tab closed --all`, over one connection. */
const CLOSED_TAB_FLEET_CONCURRENCY = 8;

interface TabReopenOptions extends ClosedTabOptions {
	/** Position in the stack, as typed (0 is what Cmd+Shift+T reopens next). */
	index?: string;
	/** The id the tab had when it was closed (exact or unique prefix). */
	tab?: string;
	background?: boolean;
	focus?: boolean;
}

interface ClosedTabResponse extends SimpleResult {
	closedTabs?: ClosedTabSummary[];
	reopened?: ClosedTabSummary;
	tabId?: string;
	tabType?: ClosedTabSummary['type'];
	wasDuplicate?: boolean;
	content?: string;
}

/**
 * The agent whose closed-tab stack a verb acts on: `--agent` when given, else
 * the agent the desktop has selected (the one Cmd+Shift+T would act on).
 */
function resolveClosedTabAgent(options: ClosedTabOptions): string {
	if (options.agent) return resolveAgentOrFail(options.agent, options.json);
	const active = readActiveAgentId();
	if (!active) {
		return failCommand(
			'No active agent recorded. Pass --agent <id> to say whose closed tabs you mean.',
			options.json
		);
	}
	try {
		return resolveAgentId(active);
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

/** Send one closed-tab verb and hand back the desktop's answer, or exit. */
async function sendClosedTabCommand(
	request: ClosedTabCommandRequest,
	json?: boolean
): Promise<ClosedTabResponse> {
	let result: ClosedTabResponse;
	try {
		result = (await sendSimpleCommand(
			{ type: 'closed_tab_command', ...request },
			'closed_tab_command_result'
		)) as ClosedTabResponse;
	} catch (error) {
		exitIfMaestroNotRunning(error, { json });
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}
	// Outside the try, so the desktop's own refusal ("no closed tabs") is what
	// gets reported rather than being re-caught and re-worded.
	if (!result.success) {
		failCommand(result.error || errorFrameMessage(result) || 'Closed-tab command failed', json);
	}
	return result;
}

/** One row of `tab closed`, for a human. */
function describeClosedTab(entry: ClosedTabSummary): string {
	const kind = entry.tiled ? `${entry.type}, tiled` : entry.type;
	return `  ${String(entry.index).padStart(2)}  ${entry.label}  (${kind}, ${entry.tabId}, closed ${formatRelativeTime(entry.closedAt)})`;
}

/**
 * `maestro-cli tab closed` - list an agent's closed-tab stack, newest first.
 * Index 0 is the entry Cmd+Shift+T (and `tab reopen` with no target) restores
 * next. An empty stack is not an error here: "nothing to reopen" is an answer.
 */
export async function tabClosed(options: ClosedTabListOptions): Promise<void> {
	if (options.all) {
		if (options.agent) failCommand('Pass --agent or --all, not both', options.json);
		return tabClosedFleet(options.json);
	}
	const sessionId = resolveClosedTabAgent(options);
	const result = await sendClosedTabCommand({ action: 'list', sessionId }, options.json);
	const closedTabs = result.closedTabs ?? [];

	if (options.json) {
		console.log(JSON.stringify({ success: true, sessionId, closedTabs }, null, 2));
		return;
	}
	if (closedTabs.length === 0) {
		console.log(`No closed tabs for ${sessionId}`);
		return;
	}
	console.log(`Closed tabs for ${sessionId} (newest first):`);
	for (const entry of closedTabs) console.log(describeClosedTab(entry));
}

/**
 * `maestro-cli tab closed --all` - every agent's closed-tab stack. Each stack
 * still comes from the window that owns the agent (one `list` per agent, a few
 * in flight on one connection), so an entry closed a moment ago is already
 * here. An agent the desktop could not answer for is reported, not fatal.
 */
async function tabClosedFleet(json?: boolean): Promise<void> {
	const agents = readLiveSessions();
	const results: Array<{
		sessionId: string;
		agentName: string;
		closedTabs: ClosedTabSummary[];
		error?: string;
	}> = [];
	try {
		await withMaestroClient(async (client) => {
			for (let i = 0; i < agents.length; i += CLOSED_TAB_FLEET_CONCURRENCY) {
				const batch = agents.slice(i, i + CLOSED_TAB_FLEET_CONCURRENCY);
				const replies = await Promise.all(
					batch.map(async (agent) => {
						try {
							const reply = await client.sendCommand<ClosedTabResponse>(
								{ type: 'closed_tab_command', action: 'list', sessionId: agent.id },
								'closed_tab_command_result'
							);
							const error = reply.success
								? null
								: reply.error || errorFrameMessage(reply) || 'Closed-tab command failed';
							return error ? { closedTabs: [], error } : { closedTabs: reply.closedTabs ?? [] };
						} catch (error) {
							// One agent's failure is its own entry, never the whole listing's.
							// A connect() failure still reaches the outer catch.
							return {
								closedTabs: [],
								error:
									error instanceof CommandTimeoutError
										? 'Maestro did not answer in time'
										: error instanceof Error
											? error.message
											: String(error),
							};
						}
					})
				);
				batch.forEach((agent, index) =>
					results.push({ sessionId: agent.id, agentName: agent.name, ...replies[index] })
				);
			}
		});
	} catch (error) {
		exitIfMaestroNotRunning(error, { json });
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}

	const failed = results.filter((r) => r.error);
	if (results.length > 0 && failed.length === results.length) {
		return failCommand(`No agent answered: ${failed[0].error}`, json);
	}
	const withTabs = results.filter((r) => !r.error && r.closedTabs.length > 0);
	const total = withTabs.reduce((sum, r) => sum + r.closedTabs.length, 0);

	if (json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					total,
					agents: withTabs.map(({ sessionId, agentName, closedTabs }) => ({
						sessionId,
						agentName,
						closedTabs,
					})),
					errors: failed.map(({ sessionId, agentName, error }) => ({
						sessionId,
						agentName,
						error,
					})),
				},
				null,
				2
			)
		);
		return;
	}
	if (total === 0) console.log('No closed tabs for any agent');
	for (const r of withTabs) {
		console.log(`${r.agentName} (${r.sessionId}), newest first:`);
		for (const entry of r.closedTabs) console.log(describeClosedTab(entry));
	}
	if (total > 0) {
		console.log(`${total} closed tab${total === 1 ? '' : 's'} across ${withTabs.length} agent(s)`);
	}
	for (const r of failed)
		console.log(`(could not read ${r.agentName} (${r.sessionId}): ${r.error})`);
}

/**
 * `maestro-cli tab reopen` - restore one closed tab, by default the newest
 * (exactly what Cmd+Shift+T does), or the one named by `--index` / `--tab`.
 * Prints the restored tab's id, which is usually NEW for an AI tab.
 */
export async function tabReopen(options: TabReopenOptions): Promise<void> {
	const tabId = options.tab?.trim();
	if (options.index !== undefined && tabId) {
		failCommand('Pass --index or --tab, not both', options.json);
	}
	let index: number | undefined;
	if (options.index !== undefined) {
		const raw = options.index.trim();
		if (!/^\d+$/.test(raw)) {
			failCommand(
				`Invalid index "${options.index}". Use a 0-based position from "tab closed".`,
				options.json
			);
		}
		index = Number(raw);
	}

	const sessionId = resolveClosedTabAgent(options);
	const background = resolveBackgroundFlag(options, 'tab-reopen');
	const result = await sendClosedTabCommand(
		{
			action: 'reopen',
			sessionId,
			...(index !== undefined ? { index } : {}),
			...(tabId ? { tabId } : {}),
			background,
		},
		options.json
	);

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				sessionId,
				tabId: result.tabId ?? null,
				tabType: result.tabType ?? null,
				reopened: result.reopened ?? null,
				wasDuplicate: result.wasDuplicate === true,
				content: result.content ?? null,
				background,
			})
		);
		return;
	}
	const label = result.reopened?.label ?? 'tab';
	const where = background ? ' (background)' : '';
	console.log(
		formatSuccess(
			result.wasDuplicate
				? `"${label}" was already open; dropped it from the closed tabs${where}`
				: `Reopened "${label}" for ${sessionId}${where}`
		)
	);
	if (result.tabId) console.log(`  Tab: ${result.tabId}`);
	if (result.content === 'pending') {
		console.log('  Content is still loading in the desktop app.');
	} else if (result.content === 'unavailable' || result.content === 'failed') {
		console.log(`  Content could not be read back (${result.content}).`);
	}
}

interface TabContextOptions extends TabMutateOptions {
	background?: boolean;
	focus?: boolean;
}

interface TabMergeOptions extends TabContextOptions {
	/** The agent whose tab receives the context. */
	into: string;
	/** The tab that receives it (default: that agent's active AI tab). */
	targetTab?: string;
	/** Combine both tabs into a new agent instead. */
	newAgent?: boolean;
}

interface TabTransferOptions extends TabContextOptions {
	/** The agent that gets a new tab carrying the context. */
	to: string;
}

/** How each operation is named in a human-facing line. */
const TAB_CONTEXT_OP_LABELS: Record<TabContextOp, string> = {
	compact: 'compaction',
	merge: 'context merge',
	transfer: 'context transfer',
	continuity: 'continuity preview',
};

/**
 * A timeout is reported apart from a refusal: the desktop may still finish the
 * operation (a compaction is a full summarization turn), so the caller is told
 * to look rather than to retry. Exit 5, the CLI's code for "no answer in time".
 */
function failTabContextTimeout(op: TabContextOp, json?: boolean): never {
	const seconds = Math.round(TAB_CONTEXT_OP_REPLY_MS[op] / 1000);
	// A preview only reads, so "may still be running" would be wrong for it. What a silent
	// desktop usually means is an older Maestro: it answers a message it does not know with
	// an echo, which this request does not wait on.
	const message =
		op === 'continuity'
			? `Timed out after ${seconds}s waiting for the continuity preview. Nothing was changed: it only reads. A Maestro that predates "tab continuity" never answers it.`
			: `Timed out after ${seconds}s waiting for the ${TAB_CONTEXT_OP_LABELS[op]} to finish. ` +
				'It may still be running in Maestro; check with "maestro-cli session list".';
	if (json) console.log(JSON.stringify({ success: false, timedOut: true, error: message }));
	else console.error(`Error: ${message}`);
	return exitWith(ExitCode.Timeout);
}

/**
 * Resolve a tab argument (`active` by default) to its entry, and refuse a tab
 * that belongs to a different agent than `--agent` names.
 */
async function resolveContextTab(
	tabId: string | undefined,
	agent: string | undefined,
	json?: boolean
): Promise<DesktopTabEntry> {
	const agentId = agent ? resolveAgentOrFail(agent, json) : undefined;
	let entry: DesktopTabEntry;
	try {
		entry = await resolveTabEntry(tabId ?? ACTIVE_TAB_KEYWORD, agentId);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json });
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}
	if (agentId && entry.agentId !== agentId) {
		failCommand(`Tab ${entry.tabId} belongs to agent ${entry.agentId}, not ${agentId}`, json);
	}
	return entry;
}

/** Send one context operation and hand back the desktop's answer, or exit. */
async function sendTabContextOp(
	request: TabContextOpRequest,
	json?: boolean
): Promise<TabContextOpResult> {
	const { op } = request;
	let result: TabContextOpResult;
	try {
		result = await withMaestroClient((client) =>
			client.sendCommand<TabContextOpResult>(
				buildTabContextOpMessage(request),
				TAB_CONTEXT_OP_MESSAGES[op].resultType,
				TAB_CONTEXT_OP_REPLY_MS[op] + TAB_CONTEXT_OP_CLI_MARGIN_MS
			)
		);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json });
		if (error instanceof CommandTimeoutError) failTabContextTimeout(op, json);
		return failFromError(error, json);
	}
	// Outside the try, so the desktop's own refusal is what gets reported.
	if (result.timedOut) failTabContextTimeout(op, json);
	if (!result.success) {
		failCommand(result.error || errorFrameMessage(result) || `Context ${op} failed`, json);
	}
	return result;
}

/**
 * `maestro-cli tab compact` - Context: Compact. Summarizes the tab into a new
 * tab beside it ("<name> Compacted <date>") and prints the new tab's id. The
 * source tab is left as it was, plus a line saying where the summary went.
 */
export async function tabCompact(
	tabId: string | undefined,
	options: TabContextOptions
): Promise<void> {
	const background = resolveBackgroundFlag(options, 'tab-compact');
	const entry = await resolveContextTab(tabId, options.agent, options.json);
	const result = await sendTabContextOp(
		{ op: 'compact', sessionId: entry.agentId, tabId: entry.tabId, background },
		options.json
	);

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				agentId: entry.agentId,
				tabId: entry.tabId,
				newTabId: result.newTabId ?? null,
				reductionPercent: result.reductionPercent ?? null,
				background,
			})
		);
		return;
	}
	const reduction =
		result.reductionPercent !== undefined ? ` (${result.reductionPercent}% smaller)` : '';
	console.log(formatSuccess(`Compacted tab ${entry.tabId} into a new tab${reduction}`));
	if (result.newTabId) console.log(`  Tab: ${result.newTabId}`);
}

interface TabTranslateOptions extends TabMutateOptions {
	apply?: boolean;
	continue?: string;
	acceptTranslationLimitations?: boolean;
	migrationPlan?: string;
	provider?: string;
}

const TRANSLATE_PROVIDERS: ReadonlySet<string> = new Set(
	AGENT_IDS.filter((id) => id !== 'terminal')
);

/**
 * `maestro-cli tab translate [tab-id]` - one tab's context translation review: the review the
 * Review Translation button on a held queued card (and the review toast) opens in Edit Agent.
 * Without `--apply` it plans and prints why the tab's sends are held; `--apply` commits the
 * translation, which releases the held messages to send. Same bridge operation as
 * `update-agent --provider`, scoped to the tab. `--continue` is the choice the review offers when
 * nothing converts between the two providers.
 */
export async function tabTranslate(
	tabId: string | undefined,
	options: TabTranslateOptions
): Promise<void> {
	const provider = options.provider?.trim().toLowerCase();
	if (provider !== undefined && !TRANSLATE_PROVIDERS.has(provider))
		failCommand(
			`Invalid provider "${options.provider}". Must be one of: ${[...TRANSLATE_PROVIDERS].join(', ')}`,
			options.json
		);
	const migrationPlan = options.migrationPlan?.trim();
	if (options.migrationPlan !== undefined && !migrationPlan)
		failCommand('--migration-plan must be a nonempty reviewed plan ID.', options.json);
	if (!options.apply && (options.acceptTranslationLimitations || migrationPlan))
		failCommand(
			'--accept-translation-limitations and --migration-plan only apply with --apply.',
			options.json
		);
	const fallback = options.continue?.trim().toLowerCase();
	if (fallback !== undefined && !isTranslationFallback(fallback))
		failCommand(
			`Invalid --continue "${options.continue}". Must be one of: ${TRANSLATION_FALLBACKS.join(', ')}`,
			options.json
		);
	if (fallback !== undefined && options.apply)
		failCommand('Use --continue or --apply, not both.', options.json);
	const entry = await resolveContextTab(tabId, options.agent, options.json);

	let report: TranslationReport;
	let held: QueuedItemSnapshot[];
	try {
		({ report, held } = await withMaestroClient(async (client) => {
			const report = await client.sendCommand<TranslationReport>(
				{
					type: 'provider_translation',
					sessionId: entry.agentId,
					configPatch: {
						tabId: entry.tabId,
						migrationAction: fallback ? 'continue' : options.apply ? 'apply' : 'plan',
						...(provider && { toolType: provider }),
						...(fallback
							? { translationFallback: fallback }
							: { acceptTranslationLimitations: options.acceptTranslationLimitations === true }),
						...(migrationPlan && { migrationPlanId: migrationPlan }),
					},
				},
				'provider_translation_result',
				120000
			);
			// Read after the review: a committed one has already released its messages.
			const queue = await client.sendCommand<{
				queues?: Array<{ sessionId: string; items?: QueuedItemSnapshot[] }>;
			}>({ type: 'list_queue', sessionId: entry.agentId }, 'list_queue_result');
			return {
				report,
				held: (queue.queues ?? [])
					.flatMap((q) => q.items ?? [])
					.filter((item) => item.tabId === entry.tabId && item.translationHold),
			};
		}));
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failFromError(error, options.json);
	}
	const bridgeError = errorFrameMessage(report);
	if (bridgeError)
		return failCommand(
			`${bridgeError}. Reviewing a tab's translation needs a matching desktop build.`,
			options.json
		);

	if (options.json) {
		console.log(
			JSON.stringify({ ...report, agentId: entry.agentId, tabId: entry.tabId, heldMessages: held })
		);
	} else {
		if (held.length === 0) console.log('No message on this tab is held for a translation review.');
		else {
			console.log(`Held for a translation review: ${held.length}`);
			for (const item of held) console.log(`  ${item.id}: ${item.translationHold?.reason}`);
		}
		printTranslationReport(report);
		for (const notice of report.notices ?? []) console.log(`  ${notice}`);
		if (fallback && report.success)
			console.log(
				fallback === 'transcript'
					? 'The tab continues with its transcript as plain text ahead of its next message.'
					: 'The tab continues without its earlier conversation.'
			);
		if (
			!fallback &&
			((report.plan && translationHasNoConverter(report.plan)) ||
				held.some((item) => item.translationHold?.unsupported))
		)
			console.log(
				`Nothing converts this conversation. To continue: maestro-cli tab translate ${entry.tabId} --continue <${TRANSLATION_FALLBACKS.join('|')}>`
			);
		if (
			!options.apply &&
			report.success &&
			report.plan &&
			(report.plan.status === 'ready' || report.plan.status === 'deferred')
		) {
			const accept =
				limitationsNeedingAcceptance(report.plan.limitations).length > 0
					? ' --accept-translation-limitations'
					: '';
			console.log(
				`To apply: maestro-cli tab translate ${entry.tabId} --apply --migration-plan ${report.plan.id}${accept}`
			);
		}
	}
	if (!report.success) exitWith(ExitCode.GeneralError);
}

/**
 * `maestro-cli tab continuity` - the read-only continuity preview of a tab: the
 * evidence a compaction or continuation must keep (the user's own constraints,
 * pending work, verified results, unresolved failures), each line with the
 * entry it came from, and what could not be established. It prints text and
 * changes nothing: no turn, no compaction, no log entry, no prompt.
 */
export async function tabContinuity(
	tabId: string | undefined,
	options: TabMutateOptions
): Promise<void> {
	const entry = await resolveContextTab(tabId, options.agent, options.json);
	const result = await sendTabContextOp(
		{ op: 'continuity', sessionId: entry.agentId, tabId: entry.tabId },
		options.json
	);
	// The desktop cleaned the preview before it left. It is printed to a terminal
	// here, so the same check runs again on what actually arrived.
	const { continuity } = normalizeTabContextOpResult({
		success: true,
		continuity: result.continuity,
	});
	if (!continuity) {
		return failCommand(
			'The desktop answered without a preview. It may be an older Maestro that does not know "tab continuity".',
			options.json
		);
	}

	if (options.json) {
		console.log(
			JSON.stringify({ success: true, agentId: entry.agentId, tabId: entry.tabId, ...continuity })
		);
		return;
	}
	console.log(continuity.text);
}

/**
 * `maestro-cli tab merge` - Context: Merge Into. Moves the tab's transcript,
 * verbatim, into a tab of another agent (or another tab of the same agent),
 * whose composer sends it on. With `--background` the context waits on that
 * tab until it is next opened, unless it is already the tab on screen.
 *
 * With `--new-agent` both transcripts go into a new agent, neither tab changes,
 * and the new agent gets the context with its first message.
 */
export async function tabMerge(tabId: string | undefined, options: TabMergeOptions): Promise<void> {
	const background = resolveBackgroundFlag(options, 'tab-merge');
	const targetAgentId = resolveAgentOrFail(options.into, options.json);
	const entry = await resolveContextTab(tabId, options.agent, options.json);
	const targetTabId = options.targetTab
		? (await resolveContextTab(options.targetTab, targetAgentId, options.json)).tabId
		: undefined;
	const result = await sendTabContextOp(
		{
			op: 'merge',
			sessionId: entry.agentId,
			tabId: entry.tabId,
			targetSessionId: targetAgentId,
			...(targetTabId ? { targetTabId } : {}),
			...(options.newAgent ? { newAgent: true } : {}),
			background,
		},
		options.json
	);

	if (options.newAgent) {
		// A desktop from before `newAgent` ignores the field and merges into the tab.
		if (!result.newAgentId) {
			failCommand(
				`This Maestro version does not support --new-agent, so it merged the context into the existing tab of agent ${targetAgentId}. Update Maestro to use --new-agent.`,
				options.json
			);
		}
		if (options.json) {
			console.log(
				JSON.stringify({
					success: true,
					agentId: entry.agentId,
					tabId: entry.tabId,
					targetAgentId,
					targetTabId: result.targetTabId ?? targetTabId ?? null,
					newAgentId: result.newAgentId,
					newTabId: result.newTabId ?? null,
					background,
				})
			);
			return;
		}
		console.log(
			formatSuccess(`Merged tab ${entry.tabId} and agent ${targetAgentId} into a new agent`)
		);
		console.log(`  Agent: ${result.newAgentId}`);
		if (result.newTabId) console.log(`  Tab: ${result.newTabId}`);
		console.log('  The context goes with the first message you send it.');
		return;
	}

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				agentId: entry.agentId,
				tabId: entry.tabId,
				targetAgentId,
				targetTabId: result.targetTabId ?? targetTabId ?? null,
				staged: result.staged === true,
				background,
			})
		);
		return;
	}
	console.log(formatSuccess(`Merged tab ${entry.tabId} into agent ${targetAgentId}`));
	if (result.targetTabId) console.log(`  Tab: ${result.targetTabId}`);
	if (result.staged) console.log('  The context sends when that tab is next opened.');
}

/**
 * `maestro-cli tab transfer` - Context: Send to Agent. Opens a new tab in the
 * target agent carrying the tab's transcript, verbatim, and starts the agent
 * on it (or queues it behind a running turn). Prints the new tab's id.
 */
export async function tabTransfer(
	tabId: string | undefined,
	options: TabTransferOptions
): Promise<void> {
	const background = resolveBackgroundFlag(options, 'tab-transfer');
	const targetAgentId = resolveAgentOrFail(options.to, options.json);
	const entry = await resolveContextTab(tabId, options.agent, options.json);
	if (entry.agentId === targetAgentId) {
		failCommand('Send to Agent needs a different agent than the source tab', options.json);
	}
	const result = await sendTabContextOp(
		{
			op: 'transfer',
			sessionId: entry.agentId,
			tabId: entry.tabId,
			targetSessionId: targetAgentId,
			background,
		},
		options.json
	);

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				agentId: entry.agentId,
				tabId: entry.tabId,
				targetAgentId,
				newTabId: result.newTabId ?? null,
				queued: result.queued === true,
				background,
			})
		);
		return;
	}
	console.log(formatSuccess(`Sent tab ${entry.tabId} to agent ${targetAgentId}`));
	if (result.newTabId) console.log(`  Tab: ${result.newTabId}`);
	if (result.queued) console.log('  The agent is busy; the context runs when its turn finishes.');
}

// ============================================================================
// Message pins: `tab pins list|add|remove|rename|show`
// ============================================================================
// The CLI half of the pin button on a message and the pin panel. Pins live on
// the tab in the desktop renderer, so every verb goes through the
// message_pin_command message and is answered with the tab's pins after it ran.

interface TabPinsOptions {
	/** The AI tab (exact id, unique prefix, or "active"). Default: the active tab. */
	tab?: string;
	/** Disambiguates "active": whose active tab. */
	agent?: string;
	json?: boolean;
}

interface TabPinsAddOptions extends TabPinsOptions {
	/** Pin the newest message of this kind instead of naming one. */
	last?: string;
}

interface MessagePinResponse extends SimpleResult {
	pins?: MessagePinSummary[];
	pin?: MessagePinSummary;
	alreadyPinned?: boolean;
}

/** Resolve the tab, send one pin verb, and hand back the answer, or exit. */
async function sendMessagePinCommand(
	options: TabPinsOptions,
	request: Omit<MessagePinCommandRequest, 'sessionId' | 'tabId'>
): Promise<{ entry: DesktopTabEntry; result: MessagePinResponse }> {
	const entry = await resolveContextTab(options.tab, options.agent, options.json);
	let result: MessagePinResponse;
	try {
		result = (await sendSimpleCommand(
			{ type: 'message_pin_command', sessionId: entry.agentId, tabId: entry.tabId, ...request },
			'message_pin_command_result'
		)) as MessagePinResponse;
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	if (!result.success) {
		failCommand(result.error || errorFrameMessage(result) || 'Pin command failed', options.json);
	}
	return { entry, result };
}

/** One pin, for a human. */
function describePin(pin: MessagePinSummary): string {
	const who = pin.source === 'user' ? 'you' : 'agent';
	const where = pin.loaded ? '' : ', not loaded';
	return `  ${pin.id}  ${pin.label}  (${who}, ${formatRelativeTime(pin.timestamp)}${where})`;
}

function printPinsJson(entry: DesktopTabEntry, result: MessagePinResponse): void {
	console.log(
		JSON.stringify(
			{
				success: true,
				agentId: entry.agentId,
				tabId: entry.tabId,
				...(result.pin ? { pin: result.pin } : {}),
				...(result.alreadyPinned ? { alreadyPinned: true } : {}),
				pins: result.pins ?? [],
			},
			null,
			2
		)
	);
}

/** `maestro-cli tab pins list` - a tab's pinned messages, in transcript order. */
export async function tabPinsList(options: TabPinsOptions): Promise<void> {
	const { entry, result } = await sendMessagePinCommand(options, { action: 'list' });
	if (options.json) return printPinsJson(entry, result);
	const pins = result.pins ?? [];
	if (pins.length === 0) {
		console.log(`No pinned messages in tab ${entry.tabId}`);
		return;
	}
	console.log(`Pinned messages in tab ${entry.tabId}:`);
	for (const pin of pins) console.log(describePin(pin));
}

/**
 * `maestro-cli tab pins add [message-id]` - pin a message, named by its
 * transcript entry id (exact or unique prefix) or by `--last user|agent`.
 */
export async function tabPinsAdd(
	messageId: string | undefined,
	options: TabPinsAddOptions
): Promise<void> {
	const id = messageId?.trim();
	const last = options.last?.trim().toLowerCase();
	if (id && last) failCommand('Pass a message id or --last, not both', options.json);
	if (!id && !last) failCommand('Name a message id, or pass --last user|agent', options.json);
	if (last && !MESSAGE_PIN_LAST_TARGETS.includes(last as MessagePinLastTarget)) {
		failCommand(`Invalid --last "${options.last}". Use: user, agent`, options.json);
	}
	const { entry, result } = await sendMessagePinCommand(options, {
		action: 'add',
		...(id ? { messageId: id } : { last: last as MessagePinLastTarget }),
	});
	if (options.json) return printPinsJson(entry, result);
	const label = result.pin?.label ?? 'message';
	console.log(
		formatSuccess(
			result.alreadyPinned
				? `Already pinned: "${label}"`
				: `Pinned "${label}" in tab ${entry.tabId}`
		)
	);
	if (result.pin) console.log(`  Pin: ${result.pin.id}`);
}

/** `maestro-cli tab pins remove <pin-id>` - unpin one message. */
export async function tabPinsRemove(pinId: string, options: TabPinsOptions): Promise<void> {
	const { entry, result } = await sendMessagePinCommand(options, { action: 'remove', pinId });
	if (options.json) return printPinsJson(entry, result);
	console.log(formatSuccess(`Unpinned "${result.pin?.label ?? pinId}" from tab ${entry.tabId}`));
}

/**
 * `maestro-cli tab pins rename <pin-id> [label...]` - rename a pin. No label
 * clears the rename, so the pin shows the message's own first line again.
 */
export async function tabPinsRename(
	pinId: string,
	labelWords: string[] | undefined,
	options: TabPinsOptions
): Promise<void> {
	const label = (labelWords ?? []).join(' ').trim();
	const { entry, result } = await sendMessagePinCommand(options, {
		action: 'rename',
		pinId,
		label,
	});
	if (options.json) return printPinsJson(entry, result);
	console.log(
		formatSuccess(
			label
				? `Renamed pin to "${result.pin?.label ?? label}"`
				: `Cleared the pin's name; it shows "${result.pin?.label ?? 'its title'}"`
		)
	);
}

/**
 * `maestro-cli tab pins show` - open the pin panel over the tab. Moves the
 * view (selects the agent and the tab), since the panel is only drawn there.
 */
export async function tabPinsShow(options: TabPinsOptions): Promise<void> {
	const { entry, result } = await sendMessagePinCommand(options, { action: 'show' });
	if (options.json) return printPinsJson(entry, result);
	const count = result.pins?.length ?? 0;
	console.log(formatSuccess(`Opened the pin panel on tab ${entry.tabId} (${count} pinned)`));
}

// ============================================================================
// Declined steps: `tab refusals list|preview|ask|dismiss`
// ============================================================================
// The CLI half of the card under a reply that declined a step. The renderer runs
// the same functions the card and its preview dialog do.

type TabRefusalsOptions = Pick<TabPinsOptions, 'tab' | 'agent' | 'json'> & {
	note?: string;
	ifLatest?: boolean;
};

async function runDeclinedStepCommand(
	action: DeclinedStepCommandAction,
	stepId: string | undefined,
	options: TabRefusalsOptions
): Promise<void> {
	const { json } = options;
	const entry = await resolveContextTab(options.tab, options.agent, json);
	let result: SimpleResult & DeclinedStepCommandResult;
	try {
		result = (await sendSimpleCommand(
			{
				type: 'declined_step_command',
				action,
				sessionId: entry.agentId,
				tabId: entry.tabId,
				...(stepId ? { stepId } : {}),
				...(options.note !== undefined ? { note: options.note } : {}),
				...(options.ifLatest ? { ifLatest: true } : {}),
			},
			'declined_step_command_result'
		)) as SimpleResult & DeclinedStepCommandResult;
	} catch (error) {
		exitIfMaestroNotRunning(error, { json });
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}
	if (!result.success) {
		failCommand(result.error || errorFrameMessage(result) || 'Declined step command failed', json);
	}
	const { steps = [], preview } = result;
	if (json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					agentId: entry.agentId,
					tabId: entry.tabId,
					...(preview ? { preview } : {}),
					steps,
				},
				null,
				2
			)
		);
		return;
	}
	if (preview) {
		const place = preview.runsHere ? 'runs on this machine' : 'does not run on this machine';
		console.log(
			formatSuccess(`${action === 'ask' ? 'Asked' : 'Would ask'} ${preview.toModel} (${place})`)
		);
		console.log(
			`  ${preview.included} messages sent, ${preview.omitted} left out, about ${preview.tokens} tokens${preview.redacted ? ', secrets removed' : ''}`
		);
		if (action === 'preview') console.log(`\n${preview.message}\n\n${preview.context}`);
		return;
	}
	if (steps.length === 0) {
		console.log('No declined steps in this tab.');
		return;
	}
	for (const step of steps) {
		console.log(
			`  ${step.id}  ${step.status}  ${step.step}  (${formatRelativeTime(step.timestamp)})`
		);
	}
}

export const tabRefusalsList = (options: TabRefusalsOptions) =>
	runDeclinedStepCommand('list', undefined, options);
export const tabRefusalsPreview = (stepId: string | undefined, options: TabRefusalsOptions) =>
	runDeclinedStepCommand('preview', stepId, options);
export const tabRefusalsAsk = (stepId: string | undefined, options: TabRefusalsOptions) =>
	runDeclinedStepCommand('ask', stepId, options);
export const tabRefusalsDismiss = (stepId: string | undefined, options: TabRefusalsOptions) =>
	runDeclinedStepCommand('dismiss', stepId, options);
