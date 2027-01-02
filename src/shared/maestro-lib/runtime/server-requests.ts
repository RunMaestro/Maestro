import type { AutoDrivePatch } from '../../autoDrive';
import { inspectTabProvider } from '../../desktopTabs';
/**
 * The requests a detached host answers: the desktop bridge's typed messages, run against a
 * `MaestroClient`.
 *
 * `createWsMaestroClient` turns each client method into one of these messages; this turns each
 * message back into the method. The two are written against the same table (section 5 of
 * `Plans/maestro-tui-client-api.md`), so a request here is spelled the way that client sends it and
 * a reply carries the keys that client reads (`success`, `error`, the `*_result` type).
 *
 * It takes any `MaestroClient`, never the runtime: the transport adds the request id, the pushes,
 * and the host's own control messages, and hands in the one runtime read a reply needs, the live
 * tab state (`liveTabs`) every agent record goes out with. A message it does not know returns `undefined`, which the
 * transport answers with the bridge's `echo`, the signal a client reads as "unsupported".
 */

import { parseConsultChain, type ConsultChain } from '../../consultBudget';
import { PEER_GRANT_FIELDS } from '../../peerAgents';
import { HEADLESS_GROUP_CHAT_NO_QUEUE_DETAIL } from '../../groupChatSteering';
import {
	GROUP_CHAT_WORKFLOW_ACTION_ERROR,
	isGroupChatWorkflowAction,
} from '../../group-chat-workflow-types';
import { goalVerifyCommandField } from '../../goalDriven/goalVerification';
import type { AgentRecord } from '../store/records';
import {
	parseWireAgentName,
	parseWireAskerKey,
	parseWireHandoffAnswer,
	parseWireTranscript,
} from '../../crossAgentTypes';
import { parseChatShellCommandRequest } from '../../chatShellCommands';
import { parseWireAgentRun } from '../client/agent-run';
import { parseProcessId } from '../client/bridge-frames';
import { parseClosedTabCommandRequest } from '../../closedTabCommands';
import {
	MESSAGE_DELETE_COMMAND,
	MESSAGE_DELETE_RESULT,
	parseMessageDeleteRequest,
} from '../../messageDeletion';
import { normalizeMessagePins } from '../../messagePins';
import { parseSteeringCommandRequest } from '../../autoRunSteeringCommands';
import type { TaskSelectionMode, ThinkingMode, UsageStats } from '../../types';
import type { RunOnTarget } from '../../local-models/run-on';
import type {
	AgentCreateInput,
	AgentImportInput,
	AgentImportQueuedMessage,
	AgentImportTab,
	AgentPatch,
	ClientResult,
	MaestroClient,
	ProviderInfo,
	TabPatch,
	TurnInput,
	TurnOverrides,
	TurnSendReceipt,
} from '../client/types';
import {
	HOST_CAPABILITIES,
	normalizeOriginHost,
	normalizeTurnOverrides,
	parseQueuedTurnEdit,
	readRequestedTabId,
	readTurnEntryId,
} from '../client/types';
import {
	groupChatToWire,
	queuedTurnsToWire,
	withLiveTabState,
	type AutoDrivesLookup,
	type PianolaDrivesLookup,
	type RetryingTabsLookup,
	type Frame,
	type LiveTabsLookup,
} from './server-frames';
import { isHarnessControlMode } from '../providers/native-control';
import { isCodexCyberAccessProgram } from '../../codexCyberAccess';
import { AGENT_RUN_SETTINGS } from '../agents/run-settings';

/** An agent record as a reply carries it: with its live tab state, when the host knows it. */
type LiveAgent = (agent: AgentRecord) => AgentRecord;

type Request = Record<string, unknown>;

const str = (value: unknown): string | undefined =>
	typeof value === 'string' && value !== '' ? value : undefined;
const bool = (value: unknown): boolean | undefined =>
	typeof value === 'boolean' ? value : undefined;
const num = (value: unknown): number | undefined =>
	typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const obj = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

/** The error text a reply carries. A missing thing says "not found", which is how a client tells it from a failure. */
function errorText(result: Extract<ClientResult<unknown>, { ok: false }>): string {
	const { code, message } = result.error;
	return code === 'not-found' && !/not found/i.test(message) ? `Not found: ${message}` : message;
}

/** A `{ success }` reply for any result, with `extra` merged in on success. */
function outcome<T>(
	type: string,
	result: ClientResult<T>,
	extra: (value: T) => Frame = () => ({})
): Frame {
	return result.ok
		? { type, success: true, ...extra(result.value) }
		: { type, success: false, error: errorText(result) };
}

/**
 * A stated refusal: the request asked for something this host does not do. Nothing was done, and
 * `error` says so in a sentence a person can act on. A request is never answered with success
 * for work that did not happen.
 */
function refusal(type: string, error: string, extra: Frame = {}): Frame {
	return { type, success: false, error, ...extra };
}

// ---------------------------------------------------------------------------
// Wire patches back to the client's patches
// ---------------------------------------------------------------------------

/** The inverse of `buildAgentConfigPatch`: the record-keyed config keys back to an `AgentPatch`. */
export function agentPatchFromConfig(config: Record<string, unknown>): AgentPatch {
	const patch: Record<string, unknown> = {};
	const take = (from: string, to: keyof AgentPatch): void => {
		if (from in config) patch[to] = config[from];
	};
	take('toolType', 'provider');
	take('customModel', 'model');
	take('customEffort', 'effort');
	take('customContextWindow', 'contextWindow');
	take('customPath', 'customPath');
	take('customArgs', 'customArgs');
	take('customEnvVars', 'env');
	if ('customEnvVars' in config) take('customEnvVarsKeep', 'envKeep');
	take('nudgeMessage', 'nudgeMessage');
	take('newSessionMessage', 'newSessionMessage');
	take('bookmarked', 'bookmarked');
	take('contextWindowSource', 'contextWindowSource');
	take('enableMaestroP', 'enableMaestroP');
	take('maestroPMode', 'maestroPMode');
	take('maestroPPath', 'maestroPPath');
	// Passed as sent: `applyAgentConfigPatch` is what refuses a transport it does not know.
	take('codexTransport', 'codexTransport');
	take('harnessControlMode', 'harnessControlMode');
	take('peerAgents', 'peerAgents');
	for (const field of PEER_GRANT_FIELDS) take(field, field);
	take('peerDescription', 'peerDescription');
	take('sessionKind', 'sessionKind');
	take('autoDrive', 'autoDrive');
	take('remoteBrowserTunnel', 'remoteBrowserTunnel');
	for (const key of AGENT_RUN_SETTINGS) take(key, key);
	return patch as AgentPatch;
}

/** The inverse of `buildTabConfigPatch`. */
export function tabPatchFromConfig(config: Record<string, unknown>): TabPatch {
	const patch: Record<string, unknown> = {};
	const take = (from: string, to: keyof TabPatch): void => {
		if (from in config) patch[to] = config[from];
	};
	take('readOnlyMode', 'readOnly');
	take('showThinking', 'thinking');
	take('customModel', 'model');
	take('customEffort', 'effort');
	take('cyberAccessProgram', 'cyberAccessProgram');
	take('saveToHistory', 'saveToHistory');
	take('enterToSend', 'enterToSend');
	take('agentSessionId', 'agentSessionId');
	take('pendingMergedContext', 'mergedContext');
	take('pinnedMessages', 'pinnedMessages');
	return patch as TabPatch;
}

// ---------------------------------------------------------------------------
// The IPC channels a client invokes (`bridge.invoke`)
// ---------------------------------------------------------------------------

class UnhandledChannel extends Error {
	constructor(channel: string) {
		super(`No ipcMain handler registered for '${channel}'`);
	}
}

function orThrow<T>(result: ClientResult<T>): T {
	if (!result.ok) throw new Error(errorText(result));
	return result.value;
}

/** A desktop process id to the tab it names; the legacy `<agentId>-ai` id means the active tab. */
async function tabOfProcess(
	client: MaestroClient,
	processId: unknown
): Promise<{ agentId: string; tabId: string } | undefined> {
	const target = typeof processId === 'string' ? parseProcessId(processId) : null;
	if (!target) return undefined;
	if (target.kind === 'tab') return { agentId: target.agentId, tabId: target.tabId };
	const agent = await client.agents.get(target.agentId);
	const tabId = agent.ok ? str(agent.value.activeTabId) : undefined;
	return tabId ? { agentId: target.agentId, tabId } : undefined;
}

async function stopTab(client: MaestroClient, processId: unknown): Promise<boolean> {
	const tab = await tabOfProcess(client, processId);
	if (!tab) return false;
	const result = await client.turns.interrupt(tab.agentId, tab.tabId);
	return result.ok && result.value.stopped;
}

function detectionEntry(provider: ProviderInfo): Record<string, unknown> {
	return {
		id: provider.id,
		name: provider.name,
		available: provider.available,
		...(provider.path ? { path: provider.path } : {}),
		...(provider.unavailableReason ? { error: provider.unavailableReason } : {}),
		...(provider.version ? { snapshot: { version: provider.version } } : {}),
	};
}

async function invokeChannel(
	client: MaestroClient,
	live: LiveAgent,
	channel: string,
	args: unknown[]
): Promise<unknown> {
	switch (channel) {
		case 'sessions:getBootstrap':
			return orThrow(await client.agents.list()).map(live);
		case 'groups:getAll':
			return orThrow(await client.groups.list());
		case 'sessions:getDeferredContent': {
			const agentId = str(args[0]);
			const tabId = str(args[1]);
			if (!agentId || !tabId) throw new Error('An agent and a tab are required.');
			return { logs: orThrow(await client.tabs.transcript(agentId, tabId)) };
		}
		case 'process:interrupt':
		case 'process:kill':
			return stopTab(client, args[0]);
		case 'settings:get': {
			const key = str(args[0]);
			if (!key) throw new Error('A settings key is required.');
			return orThrow(await client.settings.get([key]))[key];
		}
		// The desktop's Left Bar rename and delete have no bridge message of their own (gap G15), so a
		// client reaches them through the IPC channels the desktop's own UI calls.
		case 'groupChat:rename': {
			const chatId = str(args[0]);
			const name = typeof args[1] === 'string' ? args[1] : '';
			if (!chatId) throw new Error('A chat is required.');
			orThrow(await client.groupChats.rename(chatId, name));
			return { id: chatId, name: name.trim() };
		}
		case 'groupChat:delete': {
			const chatId = str(args[0]);
			if (!chatId) throw new Error('A chat is required.');
			orThrow(await client.groupChats.remove(chatId));
			return true;
		}
		case 'ssh-remote:getConfigs':
			return { success: true, configs: orThrow(await client.settings.sshRemotes()) };
		case 'agents:detect': {
			const sshRemoteId = str(args[0]);
			return orThrow(await client.providers.list(sshRemoteId ? { sshRemoteId } : undefined)).map(
				detectionEntry
			);
		}
		case 'agents:getAllSnapshots':
			// Versions ride the detection entries; there is no persisted snapshot map to read here.
			return {};
		case 'agents:getModels': {
			const providerId = str(args[0]);
			if (!providerId) throw new Error('A provider is required.');
			const sshRemoteId = str(args[2]);
			return orThrow(
				await client.providers.models(providerId, {
					refresh: args[1] === true,
					...(sshRemoteId ? { sshRemoteId } : {}),
				})
			);
		}
		default:
			throw new UnhandledChannel(channel);
	}
}

// ---------------------------------------------------------------------------
// Messages for a tab (`maestro-cli dispatch`)
// ---------------------------------------------------------------------------

type TabTarget =
	| { ok: true; tabId: string }
	| { ok: false; error: string; reason?: 'session-not-found' | 'tab-not-found' | 'no-ai-tabs' };

/**
 * The tab a message is for: the one it names, else the agent's active tab, as the desktop
 * resolves it. The error text is the desktop's, which `dispatch` maps to its error codes.
 */
async function resolveTargetTab(
	client: MaestroClient,
	agentId: string,
	requested: string | undefined
): Promise<TabTarget> {
	const agent = await client.agents.get(agentId);
	if (!agent.ok) {
		return agent.error.code === 'not-found'
			? { ok: false, error: 'Session not found', reason: 'session-not-found' }
			: { ok: false, error: errorText(agent) };
	}
	if (requested) return { ok: true, tabId: requested };
	const active = str(agent.value.activeTabId);
	if (active) return { ok: true, tabId: active };
	const tabs = await client.tabs.list(agentId);
	const first = tabs.ok ? tabs.value[0]?.id : undefined;
	return first
		? { ok: true, tabId: first }
		: { ok: false, error: 'The agent has no AI tab to send to.', reason: 'no-ai-tabs' };
}

/**
 * What a dispatch message asks for that a host without a window cannot do, or undefined. Checked
 * before anything is sent, so a refusal never leaves a message behind.
 */
function unsupportedDispatch(message: Request): string | undefined {
	if (message.inputMode === 'terminal') {
		return 'A headless host has no terminal to run a command in. Only AI messages can be sent to it.';
	}
	if (str(message.notifyOnComplete)) {
		return 'A headless host cannot arm a completion callback (--notify-on-complete). Nothing was sent; dispatch without it and poll the tab, or use the desktop app.';
	}
	// The host does not consult the agents a message mentions, so a routing for
	// those consults would be accepted and then do nothing.
	if (message.mentionRouting !== undefined && message.mentionRouting !== null) {
		return 'A headless host does not consult @mentioned agents, so it has no mention routing to set (--routing). Nothing was sent; dispatch without it, or use the desktop app.';
	}
	return undefined;
}

/**
 * A dispatch message's images exactly as they came, when the field is present. Never filtered here:
 * a malformed list or entry must reach `admitTurnImages()` (in `turns.send`), which refuses the
 * whole send with the reason, rather than become a text-only message (M12).
 */
function imagesOf(message: Request): string[] | undefined {
	if (message.images === undefined || message.images === null) return undefined;
	if (Array.isArray(message.images) && message.images.length === 0) return undefined;
	return message.images as string[];
}

/**
 * The reply fields that say whether the message is running or waiting its turn, or was one of
 * Maestro's own commands the host ran (`ran`, as a desktop host replies): no turn starts for it, so
 * a client must not wait for one to end.
 */
function receiptFields(receipt: TurnSendReceipt): Frame {
	if (receipt.status === 'ran') return { queued: false, ran: true };
	// The message it named already ran (`entryId`): nothing began, and the sender must not wait.
	if (receipt.status === 'answered') return { queued: false, answered: true };
	// The host's own retry holds it: `answered` too, for a client too old to know `retrying`.
	if (receipt.status === 'retrying') return { queued: false, answered: true, retrying: true };
	return receipt.status === 'queued'
		? {
				queued: true,
				itemId: receipt.itemId,
				queuePosition: receipt.position,
				queueLength: receipt.queueLength,
			}
		: { queued: false };
}

/** A failed send as the desktop words it: a tab that is not there is `Tab not found`. */
function sendFailure(
	type: string,
	agentId: string,
	tabId: string,
	result: Extract<ClientResult<unknown>, { ok: false }>
): Frame {
	return result.error.code === 'not-found'
		? refusal(type, `Tab not found: ${tabId}`, { sessionId: agentId, reason: 'tab-not-found' })
		: refusal(type, errorText(result), { sessionId: agentId });
}

/**
 * The agent fields of a `create_session` or `import_agent` message, in `create_session`'s
 * spelling (the record's keys), as an agent input. The SSH settings are the caller's: an import
 * refuses them.
 */
function agentInputFromMessage(message: Request): Omit<AgentCreateInput, 'ssh'> {
	return {
		name: str(message.name) ?? '',
		provider: str(message.toolType) ?? '',
		cwd: str(message.cwd) ?? '',
		...(str(message.groupId) ? { groupId: str(message.groupId) } : {}),
		...(str(message.customModel) ? { model: str(message.customModel) } : {}),
		...(str(message.customEffort) ? { effort: str(message.customEffort) } : {}),
		...(num(message.customContextWindow) !== undefined
			? { contextWindow: num(message.customContextWindow) }
			: {}),
		...(str(message.customPath) ? { customPath: str(message.customPath) } : {}),
		...(str(message.customArgs) ? { customArgs: str(message.customArgs) } : {}),
		...(obj(message.customEnvVars)
			? { env: obj(message.customEnvVars) as Record<string, string> }
			: {}),
		...(str(message.autoRunFolderPath)
			? { autoRunFolderPath: str(message.autoRunFolderPath) }
			: {}),
		...(str(message.nudgeMessage) ? { nudgeMessage: str(message.nudgeMessage) } : {}),
		...(str(message.newSessionMessage)
			? { newSessionMessage: str(message.newSessionMessage) }
			: {}),
		...(message.sessionKind === 'agent' || message.sessionKind === 'conversation'
			? { sessionKind: message.sessionKind }
			: {}),
		...(isHarnessControlMode(message.harnessControlMode)
			? { harnessControlMode: message.harnessControlMode }
			: {}),
		...(obj(message.autoDrive) ? { autoDrive: obj(message.autoDrive) as AutoDrivePatch } : {}),
	};
}

/** An `import_agent` tab, as the record spells it, back to the client's tab input. */
function importTabFromWire(entry: unknown): AgentImportTab | undefined {
	const tab = obj(entry);
	const id = str(tab?.id);
	if (!tab || !id) return undefined;
	return {
		id,
		// Passed as sent: the import rule is what refuses a tab without a transcript.
		logs: tab.logs as AgentImportTab['logs'],
		...(typeof tab.name === 'string' || tab.name === null
			? { name: tab.name as string | null }
			: {}),
		...(bool(tab.starred) !== undefined ? { starred: bool(tab.starred) } : {}),
		...(Array.isArray(tab.pinnedMessages)
			? { pinnedMessages: normalizeMessagePins(tab.pinnedMessages) }
			: {}),
		...(str(tab.agentSessionId) ? { agentSessionId: str(tab.agentSessionId) } : {}),
		...(num(tab.createdAt) !== undefined ? { createdAt: num(tab.createdAt) } : {}),
		...(bool(tab.saveToHistory) !== undefined ? { saveToHistory: bool(tab.saveToHistory) } : {}),
		...(str(tab.showThinking) ? { showThinking: str(tab.showThinking) as ThinkingMode } : {}),
		...(bool(tab.readOnlyMode) !== undefined ? { readOnlyMode: bool(tab.readOnlyMode) } : {}),
		...(str(tab.customModel) ? { model: str(tab.customModel) } : {}),
		...(str(tab.customEffort) ? { effort: str(tab.customEffort) } : {}),
		...(isCodexCyberAccessProgram(tab.cyberAccessProgram)
			? { cyberAccessProgram: tab.cyberAccessProgram }
			: {}),
		...(obj(tab.usageStats) ? { usageStats: obj(tab.usageStats) as unknown as UsageStats } : {}),
	};
}

/** An `import_agent` queued message back to the client's input. */
function importQueueItemFromWire(entry: unknown): AgentImportQueuedMessage | undefined {
	const item = obj(entry);
	const tabId = str(item?.tabId);
	if (!item || !tabId) return undefined;
	const images = imagesOf(item);
	// The choices it was queued with, checked as any client's per-turn overrides are (R55).
	const overrides = normalizeTurnOverrides(item.overrides);
	return {
		tabId,
		text: typeof item.text === 'string' ? item.text : '',
		...(images ? { images } : {}),
		...(item.held === true ? { held: true } : {}),
		...(overrides ? { overrides } : {}),
		...originHostOf(item),
	};
}

/**
 * An `import_agent` message back to the client's import input, or why it cannot be read. Every
 * host that answers `import_agent` reads it here: the headless host below and the desktop app's
 * bridge (`handleImportAgent`). The import rule (`planAgentImport`) checks the rest.
 */
export function importInputFromMessage(
	message: Request
): { ok: true; input: AgentImportInput } | { ok: false; error: string } {
	// `sessionSshRemoteConfig` is passed through so the rule that refuses it can say why.
	const agent = obj(message.agent) ?? {};
	const tabs = Array.isArray(message.tabs) ? message.tabs.map(importTabFromWire) : [];
	if (tabs.some((tab) => tab === undefined)) {
		return { ok: false, error: 'Every imported tab needs an id.' };
	}
	const queue = Array.isArray(message.queue) ? message.queue.map(importQueueItemFromWire) : [];
	if (queue.some((item) => item === undefined)) {
		return { ok: false, error: 'Every queued message needs the tab it is for.' };
	}
	return {
		ok: true,
		input: {
			agent: {
				...agentInputFromMessage(agent),
				...(obj(agent.sessionSshRemoteConfig)
					? { ssh: obj(agent.sessionSshRemoteConfig) as never }
					: {}),
			},
			tabs: tabs as AgentImportTab[],
			...(str(message.activeTabId) ? { activeTabId: str(message.activeTabId) } : {}),
			...(queue.length > 0 ? { queue: queue as AgentImportQueuedMessage[] } : {}),
			...(str(message.replacesAgentId) ? { replacesAgentId: str(message.replacesAgentId) } : {}),
			...(str(message.liftedFromAgentId)
				? { liftedFromAgentId: str(message.liftedFromAgentId) }
				: {}),
		},
	};
}

// ---------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------

/** `get_sessions`' projection: what `reconcile` reads (`SessionData`, no config fields). */
async function projectSessions(client: MaestroClient, live: LiveAgent): Promise<Frame[]> {
	const agents = await client.agents.list();
	if (!agents.ok) return [];
	return Promise.all(
		agents.value.map(async (stored: AgentRecord) => {
			const listed = await client.tabs.list(stored.id);
			// The tab list and the agent state both come from the live overlay, so they agree.
			const agent = live({ ...stored, aiTabs: listed.ok ? listed.value : [] });
			const tabs = agent.aiTabs ?? [];
			return {
				id: agent.id,
				name: agent.name,
				toolType: agent.toolType,
				...(agent.state ? { state: agent.state } : {}),
				...(typeof agent.inputMode === 'string' ? { inputMode: agent.inputMode } : {}),
				...(agent.cwd ? { cwd: agent.cwd } : {}),
				groupId: agent.groupId ?? null,
				parentSessionId: agent.parentSessionId ?? null,
				worktreeBranch: agent.worktreeBranch ?? null,
				...(agent.bookmarked !== undefined ? { bookmarked: agent.bookmarked } : {}),
				...(typeof agent.activeTabId === 'string' ? { activeTabId: agent.activeTabId } : {}),
				// A list that failed says nothing about the tabs: send none, so a client keeps the tabs
				// it holds. An empty list would read as "every tab was closed".
				...(listed.ok
					? {
							aiTabs: tabs.map((tab) => ({
								id: tab.id,
								...inspectTabProvider(tab as never, agent as never),
								agentSessionId: tab.agentSessionId ?? null,
								name: tab.name ?? null,
								...(tab.starred !== undefined ? { starred: tab.starred } : {}),
								...(tab.state ? { state: tab.state } : {}),
								...(tab.thinkingStartTime !== undefined
									? { thinkingStartTime: tab.thinkingStartTime }
									: {}),
								...(tab.hasUnread !== undefined ? { hasUnread: tab.hasUnread } : {}),
								...(tab.usageStats !== undefined ? { usageStats: tab.usageStats } : {}),
								...(tab.createdAt !== undefined ? { createdAt: tab.createdAt } : {}),
								// The list holds only tabs with a chip: a consult a client drew hidden is
								// shown once this host reveals it.
								hidden: tab.hidden === true,
							})),
						}
					: {}),
			};
		})
	);
}

/** The sender's hostname a send carries, for the History entry the turn writes. */
function originHostOf(message: Request): { originHost?: string } {
	const originHost = normalizeOriginHost(message.originHost);
	return originHost ? { originHost } : {};
}

/** The mark of a message no person typed (`TurnInput.automated`), which `maestro-cli dispatch` sets. */
function automatedOf(message: Request): { automated?: true } {
	return message.automated === true ? { automated: true } : {};
}

/** The consult chain a dispatch was admitted in (`TurnInput.consultChain`). */
function consultChainOf(message: Request): { consultChain?: ConsultChain } {
	const consultChain = parseConsultChain(message.consultChain);
	return consultChain ? { consultChain } : {};
}

/** The sender's own tab choices for this one turn (`TurnInput.overrides`), when the message carries any. */
function turnOverridesOf(message: Request): { overrides?: TurnOverrides } {
	const overrides = normalizeTurnOverrides(message.turnOverrides);
	return overrides ? { overrides } : {};
}

/**
 * The agent-only text a desktop's `@mention` adds to this one turn (`TurnInput.agentContext`,
 * `agentNotes`), passed through as sent: the runtime checks it and refuses a send it cannot take.
 */
function turnAgentTextOf(
	message: Request
): Pick<TurnInput, 'agentContext' | 'agentNotes' | 'entryId'> {
	const entryId = readTurnEntryId(message.entryId);
	return {
		...(entryId ? { entryId } : {}),
		...(message.agentContext !== undefined
			? { agentContext: message.agentContext as TurnInput['agentContext'] }
			: {}),
		...(message.agentNotes !== undefined
			? { agentNotes: message.agentNotes as TurnInput['agentNotes'] }
			: {}),
	};
}

export type RequestHandler = (message: Request) => Promise<Frame | undefined>;

export interface RequestHandlerOptions {
	/** The runtime's live tab state, laid over every agent record a reply carries. */
	liveTabs?: LiveTabsLookup;
	/** The tabs whose failed turn the runtime retries, laid over them the same way. */
	retryingTabs?: RetryingTabsLookup;
	/** Whether the host answers its agents' turns with Auto Drive, said on every agent record. */
	autoDrives?: AutoDrivesLookup;
	/** Whether this headless host drives finished Pianola turns for an agent. */
	pianolaDrives?: PianolaDrivesLookup;
}

/** Answer the desktop bridge's typed messages with `client`. */
export function createRequestHandler(
	client: MaestroClient,
	options: RequestHandlerOptions = {}
): RequestHandler {
	const sessionId = (message: Request): string => str(message.sessionId) ?? '';
	const { liveTabs, retryingTabs, autoDrives, pianolaDrives } = options;
	const live: LiveAgent = liveTabs
		? (agent) =>
				withLiveTabState(
					agent,
					liveTabs(agent.id),
					retryingTabs?.(agent.id),
					autoDrives?.(),
					pianolaDrives
				)
		: (agent) => agent;

	return async (message) => {
		switch (message.type) {
			case 'ping':
				return { type: 'pong' };

			case 'get_sessions':
				return { type: 'sessions_list', sessions: await projectSessions(client, live) };

			case 'bridge.invoke': {
				const channel = str(message.channel) ?? '';
				const args = Array.isArray(message.args) ? message.args : [];
				try {
					return {
						type: 'bridge.response',
						ok: true,
						result: await invokeChannel(client, live, channel, args),
					};
				} catch (error) {
					return {
						type: 'bridge.response',
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}

			// -- agents -----------------------------------------------------
			case 'create_session': {
				const result = await client.agents.create({
					...agentInputFromMessage(message),
					...(obj(message.sessionSshRemoteConfig)
						? { ssh: obj(message.sessionSshRemoteConfig) as never }
						: {}),
				});
				return outcome('create_session_result', result, (value) => ({ sessionId: value.agentId }));
			}
			case 'import_agent': {
				const type = 'import_agent_result';
				const parsed = importInputFromMessage(message);
				if (!parsed.ok) return refusal(type, parsed.error);
				const result = await client.agents.import(parsed.input);
				return outcome(type, result, (value) => ({
					sessionId: value.agentId,
					queued: value.queued,
					...(value.notices ? { notices: value.notices } : {}),
					...(value.refusedQueue ? { refusedQueue: value.refusedQueue } : {}),
				}));
			}
			case 'rename_session':
				return outcome(
					'rename_session_result',
					await client.agents.rename(sessionId(message), str(message.newName) ?? '')
				);
			case 'delete_session':
				return outcome('delete_session_result', await client.agents.remove(sessionId(message)));
			case 'update_session_cwd':
				return outcome(
					'update_session_cwd_result',
					await client.agents.update(sessionId(message), { cwd: str(message.newCwd) ?? '' })
				);
			case 'update_session_ssh':
				return outcome(
					'update_session_ssh_result',
					await client.agents.update(sessionId(message), {
						ssh: (obj(message.sshPatch) ?? {}) as never,
					})
				);
			case 'tab_provider':
				return refusal(
					'tab_provider_result',
					'Per-tab provider switching has been removed. Change the provider in Edit Agent.'
				);
			case 'update_session_config': {
				const config = obj(message.configPatch) ?? {};
				if (
					'tabProviderSelection' in config ||
					'tabProvider' in config ||
					'providerSessions' in config ||
					'pendingTranslation' in config
				)
					return refusal(
						'update_session_config_result',
						'Use tab provider through the desktop parking operation.'
					);
				if ('migrationAction' in config) {
					return refusal(
						'update_session_config_result',
						'Provider translation requires the desktop app; the headless host cannot migrate native conversations.'
					);
				}
				const tabId = str(config.tabId);
				if (tabId) {
					const { tabId: _tab, ...rest } = config;
					return outcome(
						'update_session_config_result',
						await client.tabs.update(sessionId(message), tabId, tabPatchFromConfig(rest))
					);
				}
				const patch = agentPatchFromConfig(config);
				// Nothing in the patch is a field a client may write: say so, as the desktop does,
				// rather than answer success for an update that changed nothing.
				if (Object.keys(patch).length === 0) {
					return refusal('update_session_config_result', 'No editable config fields in patch');
				}
				return outcome(
					'update_session_config_result',
					await client.agents.update(sessionId(message), patch),
					(receipt) => (receipt.notices ? { notices: receipt.notices } : {})
				);
			}
			case 'set_auto_run_folder':
				return outcome(
					'set_auto_run_folder_result',
					await client.agents.update(sessionId(message), {
						autoRunFolderPath: str(message.folderPath) ?? '',
					})
				);
			case 'move_session_to_group':
				return outcome(
					'move_session_to_group_result',
					await client.groups.moveAgent(sessionId(message), str(message.groupId) ?? null)
				);

			// -- groups -----------------------------------------------------
			case 'create_group':
				return outcome(
					'create_group_result',
					await client.groups.create({
						name: str(message.name) ?? '',
						...(str(message.emoji) ? { emoji: str(message.emoji) } : {}),
						...(str(message.parentGroupId) ? { parentGroupId: str(message.parentGroupId) } : {}),
					}),
					(value) => ({ groupId: value.groupId })
				);
			case 'rename_group':
				return outcome(
					'rename_group_result',
					await client.groups.rename(str(message.groupId) ?? '', str(message.name) ?? '')
				);
			case 'delete_group':
				return outcome(
					'delete_group_result',
					await client.groups.remove(str(message.groupId) ?? '')
				);

			// -- tabs -------------------------------------------------------
			case 'new_tab':
				return outcome(
					'new_tab_result',
					await client.tabs.create(sessionId(message), {
						tabId: readRequestedTabId(message.tabId),
					}),
					(value) => ({ tabId: value.tabId })
				);
			case 'rename_tab':
				return outcome(
					'rename_tab_result',
					await client.tabs.rename(
						sessionId(message),
						str(message.tabId) ?? '',
						typeof message.newName === 'string' ? message.newName : ''
					)
				);
			case 'close_tab':
				return outcome(
					'close_tab_result',
					await client.tabs.close(sessionId(message), str(message.tabId) ?? '')
				);
			case 'star_tab':
				return outcome(
					'star_tab_result',
					await client.tabs.star(
						sessionId(message),
						str(message.tabId) ?? '',
						bool(message.starred) ?? false
					)
				);
			// A message's Delete, from a Federation client or `maestro-cli tab delete-message`.
			case MESSAGE_DELETE_COMMAND: {
				const parsed = parseMessageDeleteRequest(message);
				if (!parsed.ok) return refusal(MESSAGE_DELETE_RESULT, parsed.error);
				if (!client.tabs.deleteMessage) {
					return refusal(MESSAGE_DELETE_RESULT, 'This host cannot delete a message.');
				}
				const { sessionId: agentId, tabId, messageId } = parsed.request;
				return outcome(
					MESSAGE_DELETE_RESULT,
					await client.tabs.deleteMessage(agentId, tabId, messageId),
					(value) => ({ sessionId: agentId, tabId, removedIds: value.removedIds })
				);
			}

			// Command mode (`!`): a hosted agent's, and `maestro-cli dispatch --shell` / `shell`.
			case 'chat_shell_command': {
				const type = 'chat_shell_command_result';
				const parsed = parseChatShellCommandRequest(message);
				if (!parsed.ok) return refusal(type, parsed.error);
				if (!client.tabs.shellCommand) {
					return refusal(type, 'This host cannot run a shell command.');
				}
				const { sessionId: agentId, ...request } = parsed.request;
				const answered = await client.tabs.shellCommand(agentId, request);
				if (answered.ok) return { type, success: true, run: answered.value };
				const missing = request.action === 'run' ? 'TAB_NOT_FOUND' : 'RUN_NOT_FOUND';
				const code = { 'not-found': missing, rejected: 'DISPATCH_REFUSED' }[
					answered.error.code as string
				];
				return refusal(type, errorText(answered), code ? { code } : {});
			}

			// -- turns ------------------------------------------------------
			// The three ways `maestro-cli dispatch` hands over a prompt. Each replies with the type
			// and fields the desktop replies with, so the CLI prints what it prints for a desktop.
			case 'enqueue_command': {
				const type = 'enqueue_command_result';
				const agentId = sessionId(message);
				const unsupported = unsupportedDispatch(message);
				if (unsupported) return refusal(type, unsupported, { sessionId: agentId });
				const target = await resolveTargetTab(client, agentId, str(message.tabId));
				if (!target.ok) {
					return refusal(type, target.error, {
						sessionId: agentId,
						...(target.reason ? { reason: target.reason } : {}),
					});
				}
				const images = imagesOf(message);
				const result = await client.turns.send(agentId, target.tabId, {
					text: typeof message.command === 'string' ? message.command : '',
					...(images ? { images } : {}),
					...originHostOf(message),
					...automatedOf(message),
					...consultChainOf(message),
					...turnOverridesOf(message),
					// Queue Held (`dispatch --queue --held`): queued paused, even on an idle agent.
					...(message.held === true ? { held: true } : {}),
					...(typeof message.expectedLastMessageId === 'string' && message.expectedLastMessageId
						? { expectedLastMessageId: message.expectedLastMessageId }
						: {}),
					...turnAgentTextOf(message),
				});
				if (!result.ok) return sendFailure(type, agentId, target.tabId, result);
				return {
					type,
					success: true,
					sessionId: agentId,
					tabId: target.tabId,
					...receiptFields(result.value),
				};
			}
			case 'send_command': {
				const type = 'command_result';
				const agentId = sessionId(message);
				const unsupported = unsupportedDispatch(message);
				if (unsupported) return refusal(type, unsupported, { sessionId: agentId });
				const target = await resolveTargetTab(client, agentId, str(message.tabId));
				if (!target.ok) return refusal(type, target.error, { sessionId: agentId });
				const images = imagesOf(message);
				// A busy agent queues the message where the desktop turns it away, so `force` has
				// nothing to override: the message is accepted either way, and `queued` says which.
				const result = await client.turns.send(agentId, target.tabId, {
					text: typeof message.command === 'string' ? message.command : '',
					...(images ? { images } : {}),
					...originHostOf(message),
					...automatedOf(message),
					...consultChainOf(message),
					...turnOverridesOf(message),
				});
				if (!result.ok) return sendFailure(type, agentId, target.tabId, result);
				return {
					type,
					success: true,
					sessionId: agentId,
					tabId: target.tabId,
					...receiptFields(result.value),
				};
			}
			case 'new_ai_tab_with_prompt': {
				const type = 'new_ai_tab_with_prompt_result';
				const agentId = sessionId(message);
				const prompt = typeof message.prompt === 'string' ? message.prompt : '';
				// Every refusal that does not need the tab comes before the tab exists.
				if (!agentId || !prompt.trim()) {
					return refusal(type, 'Missing sessionId or prompt', { sessionId: agentId });
				}
				const unsupported = unsupportedDispatch(message);
				if (unsupported) return refusal(type, unsupported, { sessionId: agentId });
				const created = await client.tabs.create(agentId);
				if (!created.ok) {
					return refusal(
						type,
						created.error.code === 'not-found' ? 'Session not found' : errorText(created),
						{ sessionId: agentId }
					);
				}
				const { tabId } = created.value;
				const result = await client.turns.send(agentId, tabId, {
					text: prompt,
					...originHostOf(message),
					...automatedOf(message),
					...consultChainOf(message),
				});
				// The tab exists by now, so a prompt that could not start is reported with it.
				if (!result.ok) return refusal(type, errorText(result), { sessionId: agentId, tabId });
				return {
					type,
					success: true,
					sessionId: agentId,
					tabId,
					...(result.value.status === 'queued' ? { queued: true } : {}),
				};
			}
			// A headless host's own read: the desktop's bridge has no message for it.
			case 'get_history': {
				const limit =
					typeof message.limit === 'number' && Number.isFinite(message.limit) && message.limit >= 0
						? Math.floor(message.limit)
						: undefined;
				return outcome(
					'get_history_result',
					await client.history.list(sessionId(message), limit !== undefined ? { limit } : {}),
					(entries) => ({ entries })
				);
			}
			case 'delete_history_entry':
				return outcome(
					'delete_history_entry_result',
					await client.history.remove(sessionId(message), str(message.entryId) ?? ''),
					(value) => ({ removed: value.removed })
				);
			// What this host does beyond the base protocol; an older host echoes the request.
			case 'host_capabilities':
				return {
					type: 'host_capabilities_result',
					success: true,
					capabilities: [...HOST_CAPABILITIES],
				};
			case 'list_queue': {
				const agentId = sessionId(message);
				if (!agentId) {
					const listed = await client.agents.list();
					if (!listed.ok) return refusal('list_queue_result', errorText(listed), { queues: [] });
					const queues: Frame[] = [];
					for (const agent of listed.value) {
						const result = await client.turns.queue.list(agent.id);
						if (result.ok && result.value.length > 0) {
							queues.push({ sessionId: agent.id, items: queuedTurnsToWire(result.value) });
						}
					}
					return { type: 'list_queue_result', success: true, queues };
				}
				const result = await client.turns.queue.list(agentId);
				return outcome('list_queue_result', result, (items) => ({
					queues: [{ sessionId: agentId, items: queuedTurnsToWire(items) }],
				}));
			}
			case 'remove_queue_item':
				return outcome(
					'remove_queue_item_result',
					await client.turns.queue.remove(sessionId(message), str(message.itemId) ?? ''),
					(value) => ({ removed: value.removed })
				);
			case 'set_queue_item_paused': {
				const type = 'set_queue_item_paused_result';
				if (typeof message.paused !== 'boolean') {
					return refusal(type, 'Missing sessionId, itemId, or paused', { found: false });
				}
				return outcome(
					type,
					await client.turns.queue.setPaused(
						sessionId(message),
						str(message.itemId) ?? '',
						message.paused
					),
					(value) => ({ found: value.found, paused: value.paused })
				);
			}
			case 'steer_queue_item':
				return outcome(
					'steer_queue_item_result',
					await client.turns.queue.steer(sessionId(message), str(message.itemId) ?? ''),
					(result) => ({ result })
				);
			case 'edit_queue_item': {
				const type = 'edit_queue_item_result';
				const parsed = parseQueuedTurnEdit(message);
				if ('error' in parsed) return refusal(type, parsed.error, { found: false });
				return outcome(
					type,
					await client.turns.queue.edit(sessionId(message), str(message.itemId) ?? '', parsed.edit),
					(value) => ({ found: value.found })
				);
			}
			case 'move_queue_item': {
				const type = 'move_queue_item_result';
				const toIndex = message.toIndex;
				if (typeof toIndex !== 'number' || !Number.isInteger(toIndex) || toIndex < 0) {
					return refusal(type, 'toIndex must be a whole number, 0 or more', { moved: false });
				}
				return outcome(
					type,
					await client.turns.queue.move(
						sessionId(message),
						str(message.itemId) ?? '',
						toIndex,
						str(message.tabId)
					),
					(value) => ({ moved: value.moved })
				);
			}
			case 'send_queue_item_now':
				return outcome(
					'send_queue_item_now_result',
					await client.turns.queue.sendNow(sessionId(message), str(message.itemId) ?? ''),
					(value) => ({ sent: value.sent })
				);
			case 'merge_queue_item':
				return outcome(
					'merge_queue_item_result',
					await client.turns.queue.merge(sessionId(message), str(message.itemId) ?? ''),
					(value) => ({
						merged: value.merged,
						...(value.mergedIntoId ? { mergedIntoId: value.mergedIntoId } : {}),
					})
				);

			// -- Auto Run ---------------------------------------------------
			case 'configure_auto_run': {
				const type = 'configure_auto_run_result';
				// On the desktop this message can fill the Auto Run panel, save a playbook, or
				// launch, in a worktree or not. A host has only the launch, and says so for the
				// rest before anything starts.
				if (message.saveAsPlaybook !== undefined && message.saveAsPlaybook !== null) {
					return refusal(
						type,
						'A headless host cannot save a playbook (--save-as): playbooks are saved by the desktop app. Nothing was saved or launched.'
					);
				}
				if (obj(message.worktree) && obj(message.worktree)?.enabled !== false) {
					return refusal(
						type,
						'A headless host cannot run Auto Run in a worktree (--worktree): the desktop app creates the worktree and its branch. Nothing was launched.'
					);
				}
				if (message.launch !== true) {
					return refusal(
						type,
						'A headless host has no Auto Run panel to configure. Pass --launch to start the run.'
					);
				}
				const documents = Array.isArray(message.documents) ? message.documents : [];
				return outcome(
					type,
					await client.autoRun.launch(sessionId(message), {
						documents: documents.flatMap((entry) => {
							const document = obj(entry);
							const file = str(document?.filename);
							return file
								? [
										{
											file,
											...(document?.resetOnCompletion === true ? { resetOnCompletion: true } : {}),
										},
									]
								: [];
						}),
						...(message.loopEnabled === true ? { loop: true } : {}),
						...(num(message.maxLoops) !== undefined ? { maxLoops: num(message.maxLoops) } : {}),
						...(str(message.prompt) ? { prompt: str(message.prompt) } : {}),
						...(str(message.model) ? { model: str(message.model) } : {}),
						...(str(message.effort) ? { effort: str(message.effort) } : {}),
						...(message.ignoreModelHints === true ? { ignoreModelHints: true } : {}),
						// Checked by `validateAutoRunLaunch` in the runtime: a malformed
						// target is refused there, never dropped.
						...(message.runOn !== undefined ? { runOn: message.runOn as RunOnTarget } : {}),
						// Passed as sent: the launch check refuses a mode or a count it does not know.
						...(message.taskSelectionMode !== undefined
							? { taskSelectionMode: message.taskSelectionMode as TaskSelectionMode }
							: {}),
						...(message.autoResumeOnError === false ? { autoResumeOnError: false } : {}),
						...(message.autoResumeAfterMin !== undefined
							? { autoResumeAfterMin: message.autoResumeAfterMin as number }
							: {}),
						...(message.maxAutoResumes !== undefined
							? { maxAutoResumes: message.maxAutoResumes as number }
							: {}),
					})
				);
			}
			case 'launch_goal_run': {
				const result = await client.autoRun.launchGoal(sessionId(message), {
					goal: typeof message.goal === 'string' ? message.goal : '',
					...(str(message.exitCriteria) ? { exitCriteria: str(message.exitCriteria) } : {}),
					...(message.verifyCommand !== undefined
						? { verifyCommand: message.verifyCommand as string }
						: {}),
					...(message.maxIterations === null || num(message.maxIterations) !== undefined
						? { maxIterations: message.maxIterations as number | null }
						: {}),
					// Checked by the launch rule (`validateGoalRunLaunch`) the runtime applies.
					...(num(message.persistHours) !== undefined
						? { persistHours: message.persistHours as number }
						: {}),
					...(str(message.model) ? { model: str(message.model) } : {}),
					...(str(message.effort) ? { effort: str(message.effort) } : {}),
					...(message.runOn !== undefined ? { runOn: message.runOn as RunOnTarget } : {}),
				});
				return outcome('launch_goal_run_result', result, (value) => ({
					...(value.tabId ? { tabId: value.tabId } : {}),
					// Echoed so a newer CLI can tell that this host enforces it.
					...goalVerifyCommandField(str(message.verifyCommand)),
				}));
			}
			case 'stop_auto_run':
				return outcome('stop_auto_run_result', await client.autoRun.stop(sessionId(message)));
			case 'resume_auto_run_error':
				return outcome(
					'resume_auto_run_error_result',
					await client.autoRun.resume(sessionId(message))
				);
			case 'skip_auto_run_document':
				return outcome(
					'skip_auto_run_document_result',
					await client.autoRun.skip(sessionId(message))
				);
			case 'abort_auto_run_error':
				return outcome(
					'abort_auto_run_error_result',
					await client.autoRun.abort(sessionId(message))
				);
			// The Thought Stream's Steer, in the desktop's own message (`maestro-cli steer-auto-run`).
			case 'auto_run_steering_command': {
				const type = 'auto_run_steering_command_result';
				const parsed = parseSteeringCommandRequest(message);
				if (!parsed.ok) return { type, success: false, error: parsed.error };
				const { sessionId: agentId, background: _notice, ...input } = parsed.request;
				const steered = await client.autoRun.steer(agentId, input);
				return steered.ok
					? { type, ...steered.value }
					: { type, success: false, error: errorText(steered) };
			}

			// -- group chats ------------------------------------------------
			case 'get_group_chats': {
				const chats = await client.groupChats.list();
				return {
					type: 'group_chats_list',
					chats: chats.ok ? chats.value.map(groupChatToWire) : [],
				};
			}
			case 'get_group_chat_state': {
				const chat = await client.groupChats.get(str(message.chatId) ?? '');
				return { type: 'group_chat_state', state: chat.ok ? groupChatToWire(chat.value) : null };
			}
			case 'start_group_chat': {
				const participantIds = Array.isArray(message.participantIds)
					? message.participantIds.filter((id): id is string => typeof id === 'string')
					: [];
				const result = await client.groupChats.create({
					name: typeof message.topic === 'string' ? message.topic : '',
					participantIds,
					// The wire names the moderator by PROVIDER: the host moderates with a provider, not an agent.
					...(str(message.moderatorAgentId)
						? { moderatorProvider: str(message.moderatorAgentId) }
						: {}),
					...(str(message.message) ? { message: str(message.message) } : {}),
				});
				return outcome('start_group_chat_result', result, (value) => ({ chatId: value.chatId }));
			}
			case 'send_group_chat_message':
				return outcome(
					'send_group_chat_message_result',
					await client.groupChats.send(
						str(message.chatId) ?? '',
						typeof message.message === 'string' ? message.message : ''
					)
				);
			// Steer into the running round: the shared engine answers, refusals included.
			case 'steer_group_chat': {
				const chatId = str(message.chatId) ?? '';
				const result = await client.groupChats.steer(chatId, {
					...(str(message.itemId) ? { itemId: str(message.itemId) } : {}),
					...(typeof message.message === 'string' ? { message: message.message } : {}),
					...(message.readOnly === true ? { readOnly: true } : {}),
				});
				return result.ok
					? {
							type: 'steer_group_chat_result',
							success: result.value.outcome === 'delivered' || result.value.outcome === 'settled',
							chatId,
							result: result.value,
						}
					: refusal('steer_group_chat_result', errorText(result), { chatId });
			}
			// No queue on this host, so no queued message to edit: say why rather than answer nothing.
			case 'edit_group_chat_queued_item':
				return refusal(
					'edit_group_chat_queued_item_result',
					`This host cannot edit a queued group chat message: ${HEADLESS_GROUP_CHAT_NO_QUEUE_DETAIL}`,
					{ chatId: str(message.chatId) ?? '' }
				);
			case 'stop_group_chat':
				return outcome(
					'stop_group_chat_result',
					await client.groupChats.stop(str(message.chatId) ?? '')
				);
			case 'group_chat_workflow': {
				const action = message.action ?? 'show';
				if (!isGroupChatWorkflowAction(action)) {
					return refusal('group_chat_workflow_result', GROUP_CHAT_WORKFLOW_ACTION_ERROR);
				}
				return outcome(
					'group_chat_workflow_result',
					await client.groupChats.workflow(str(message.chatId) ?? '', action, message.edit),
					(run) => ({ run, action })
				);
			}

			// -- consults ----------------------------------------------------
			// Waits as long as the answer takes: the caller's own timeout bounds it, not a delivery receipt.
			case 'cross_agent_ask': {
				// An asker on another machine sends its own windowed context: the host holds no tab of it.
				const transcript = parseWireTranscript(message.transcript);
				const fromAgentName = parseWireAgentName(message.fromAgentName);
				const handoffAnswer = parseWireHandoffAnswer(message.handoffAnswer);
				const askerKey = parseWireAskerKey(message.askerKey);
				const agentRun = parseWireAgentRun(message.agentRun);
				if (agentRun && !agentRun.ok) return refusal('cross_agent_ask_result', agentRun.error);
				const result = await client.consults.ask({
					targetAgentId: sessionId(message),
					...consultChainOf(message),
					question: typeof message.question === 'string' ? message.question : '',
					...(str(message.fromSessionId) ? { fromAgentId: str(message.fromSessionId) } : {}),
					...(str(message.fromTabId) ? { fromTabId: str(message.fromTabId) } : {}),
					withContext: message.withContext === true,
					...(transcript ? { transcript } : {}),
					...(fromAgentName ? { fromAgentName } : {}),
					...(askerKey ? { askerKey } : {}),
					...(num(message.timeoutMs) !== undefined ? { timeoutMs: num(message.timeoutMs) } : {}),
					...(handoffAnswer !== undefined ? { handoffAnswer } : {}),
					...(message.sideQuestion === true ? { sideQuestion: true } : {}),
					...(str(message.targetTabId) ? { targetTabId: str(message.targetTabId) } : {}),
					...(agentRun ? { agentRun: agentRun.request } : {}),
				});
				if (result.ok) {
					const { agentName, agentSessionId, usage, shell } = result.value;
					return {
						type: 'cross_agent_ask_result',
						success: true,
						answer: result.value.answer,
						...(agentName ? { targetAgentName: agentName } : {}),
						...(agentSessionId ? { agentSessionId } : {}),
						...(usage ? { usage } : {}),
						...(shell ? { shell } : {}),
					};
				}
				// A consult the caller's Stop ended is not the target failing to answer.
				const stopped =
					result.error.code === 'rejected' && /was stopped/i.test(result.error.message);
				return {
					type: 'cross_agent_ask_result',
					success: false,
					error: errorText(result),
					...(agentRun ? { errorCode: result.error.code } : {}),
					...(stopped ? { canceled: true } : {}),
				};
			}

			// Cmd+Shift+T and Quick Chat on an agent this host runs, from another machine.
			case 'closed_tab_command': {
				const parsed = parseClosedTabCommandRequest(message);
				if (!parsed.ok) return refusal('closed_tab_command_result', parsed.error);
				const { request } = parsed;
				if (request.action === 'list') {
					if (!client.tabs.closed) {
						return refusal('closed_tab_command_result', 'This host keeps no closed tabs.');
					}
					return outcome(
						'closed_tab_command_result',
						await client.tabs.closed(request.sessionId),
						(closedTabs) => ({ closedTabs })
					);
				}
				if (!client.tabs.reopen) {
					return refusal('closed_tab_command_result', 'This host cannot reopen a closed tab.');
				}
				return outcome(
					'closed_tab_command_result',
					await client.tabs.reopen(request.sessionId, {
						...(request.tabId ? { tabId: request.tabId } : { index: request.index ?? 0 }),
						...(request.expectedNativeSessionBinding
							? { expectedNativeSessionBinding: request.expectedNativeSessionBinding }
							: {}),
					}),
					(reopened) => ({
						tabId: reopened.tabId,
						tabType: 'ai',
						...(reopened.wasDuplicate ? { wasDuplicate: true } : {}),
					})
				);
			}

			// Stop on an asker on another machine: its consults here end as stopped ones.
			case 'cross_agent_cancel': {
				const cancel = client.consults.cancel;
				if (!cancel) {
					return refusal('cross_agent_cancel_result', 'This host cannot stop a consult.');
				}
				return outcome(
					'cross_agent_cancel_result',
					await cancel({ askerKey: str(message.askerKey) ?? '' }),
					(value) => ({ canceled: value.canceled })
				);
			}

			default:
				return undefined;
		}
	};
}
