import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowRun,
} from '../../group-chat-workflow-types';
import { generateUUID } from '../../uuid';
import {
	MESSAGE_DELETE_COMMAND,
	MESSAGE_DELETE_REPLY_MS,
	MESSAGE_DELETE_RESULT,
	readDeletedEntryIds,
} from '../../messageDeletion';
import { isRecord as isObject } from '../../typeGuards';
import type { PianolaDispatchReceipt } from '../../pianola/pianola-dispatch';
/**
 * `createWsMaestroClient`: the `MaestroClient` interface over the running
 * desktop's WebSocket bridge (milestone M1).
 *
 * Follows `Plans/maestro-tui-client-api.md`. In short:
 *   - discovery reads `cli-server.json` from the caller's data dir, or takes
 *     the explicit endpoint the caller gave (a Federation remote's SSH
 *     forward); the socket is dialed on 127.0.0.1 with the per-boot `cliSecret`;
 *   - the client stays a dashboard client (it never sends `subscribe`), and
 *     turn streams come from `bridge.event` `process:*` frames (C3);
 *   - mutations are typed bridge messages; `bridge.invoke` is only for full
 *     reads and process control (R5);
 *   - nothing the client sends moves the desktop's view (R4): `background:
 *     true` rides every message that accepts it, and none of `select_session`,
 *     `select_tab`, `switch_mode`, `subscribe`, or an `open_*` is ever sent;
 *   - a drop is survived: heartbeat, backoff with jitter, resume from the last
 *     frame sequence, or a full resync with `gap` events for turns in flight.
 *
 * Every method resolves to a `ClientResult`; nothing here throws for an
 * expected failure (R2).
 */

import type { AgentRecord, AITabRecord, GroupRecord } from '../store/records';
import { agentsOf, groupsOf } from '../store/read-stores';
import { sliceTranscript, transcriptOf, type LogEntryRecord } from '../store/transcript';
import {
	buildAgentConfigPatch,
	buildTabConfigPatch,
	checkAgentCreateInput,
	checkAgentImportInput,
	MAX_AGENT_NAME_LENGTH,
} from '../agents/rules';
import { AGENT_RUN_SETTINGS_UNSUPPORTED, runSettingsIn } from '../agents/run-settings';
import { createEventBus } from './event-bus';
import { getAgentDisplayName } from '../../agentMetadata';
import {
	autoResumeFields,
	validateAutoRunLaunch,
	validateGoalRunLaunch,
	type AutoRunLaunchInput,
	type GoalRunLaunchInput,
} from '../autorun/launch';
import { parseAutoRunProgress } from '../autorun/progress';
import { parseAutoRunBroadcastState } from '../../autoRunBroadcast';
import {
	parseGroupChatFrame,
	parseGroupChatRecord,
	validateGroupChatCreate,
	type GroupChatCreateInput,
	type GroupChatRecord,
} from '../groupchat/chat';
import { isValidAgentId } from '../../agentIds';
import { buildSnapshotKey, type AgentCapabilitiesSnapshotMap } from '../../agentCapabilities';
import { stripBlankEnvVars } from '../../agentEnvironment';
import { validateGroupAppearance } from '../../groupAppearance';
import { WEB_LOGIN_WS_CLOSE_CODE } from '../../webLogin';
import { parseWireAskerKey } from '../../crossAgentTypes';
import { parseWireClosedTabs } from '../../closedTabHistory';
import { INTERRUPT_TURN_REPLY_TIMEOUT_MS, parseStoppedItemIds } from '../../turnInterrupt';
import { QUEUE_CHANGES_QUERY_PARAM } from '../../queueSnapshot';
import type { ClosedTabSummary, ClosedTabTarget } from '../../closedTabCommands';
import type { AgentError, HistoryEntry, SshRemoteConfig } from '../../types';
import {
	parseQueueSteerResult,
	QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS,
	type QueueSteerResult,
} from '../../chatSteering';
import {
	normalizeSteeringCommandResult,
	type SteeringCommandInput,
	type SteeringCommandResult,
} from '../../autoRunSteeringCommands';
import {
	PROJECT_TOKEN_USAGE_REPLY,
	parseProjectTokenUsageReply,
	projectTokenUsageRequest,
	type ProjectTokenUsage,
	type ProjectTokenUsageProject,
} from '../../projectTokenUsage';
import { CREW_MIRROR_REQUEST_TYPE, CREW_MIRROR_RESULT_TYPE } from '../../crew/types';
import {
	POOL_CANCEL_REQUEST,
	POOL_CANCEL_RESULT,
	POOL_OFFER_REQUEST,
	POOL_OFFER_RESULT,
	POOL_RUN_REQUEST,
	POOL_RUN_RESULT,
	type PoolJob,
} from '../../local-models/pool';
import {
	BridgeConnection,
	CommandTimeoutError,
	ConnectionClosedError,
	PAIRING_REVOKED_CLOSE_CODE,
	PairingRevokedError,
	TransientUpgradeError,
	UnsupportedCommandError,
} from './bridge-connection';
import {
	isDialableEndpoint,
	isPidAlive,
	readCliServerInfoFrom,
	type ExplicitHostEndpoint,
} from './discovery';
import {
	AGENT_ENV_CHANNEL,
	CUSTOM_COMMANDS_STORE_KEY,
	THEME_STORE_KEY,
	changedWebSettingKeys,
	classifyFailure,
	isUnsupportedInvokeError,
	parseAgentEnvFrame,
	parseBatchFrame,
	parseProcessFrame,
	parseTranscriptChangedFrame,
	parseUserInputFrame,
	resolveBridgeOutcome,
	TRANSCRIPT_CHANGED_CHANNEL,
	type ProcessFrame,
	type ProcessTarget,
} from './bridge-frames';
import {
	parseChatShellRun,
	type ChatShellCommandRequest,
	type ChatShellErrorCode,
	type ChatShellRun,
} from '../../chatShellCommands';
import { clampAgentRunTimeout, parseWireRunUsage, parseWireShellResult } from './agent-run';
import { ClientMirror, type ProjectedAgent, type ProjectedTab } from './mirror';
import type {
	AgentCreateInput,
	AgentImportInput,
	AgentImportReceipt,
	AgentImportTab,
	AgentPatch,
	AgentPatchField,
	AgentUpdateReceipt,
	AutoRunOutcome,
	ClientError,
	ClientErrorCode,
	ClientMethod,
	ClientResult,
	ConnectionState,
	ConsultAnswer,
	ConsultAskInput,
	EventFilter,
	GroupCreateInput,
	HistoryListOptions,
	HostInfo,
	MaestroClient,
	MaestroEvent,
	ProviderInfo,
	QueuedTurn,
	QueueExit,
	QueuedTurnEdit,
	SettingsChange,
	TabPatch,
	TranscriptOptions,
	TurnEvent,
	TurnInput,
	TurnSendReceipt,
	Unsubscribe,
	WsMaestroClientOptions,
	HostCapability,
	GroupChatSteerRequest,
} from './types';
import { parseGroupChatSteerResult, type GroupChatSteerResult } from '../../groupChatSteering';
import { isAgentLinkFrame, type AgentLinkFrame } from '../../agentLinks';
import {
	normalizeOriginHost,
	normalizeTurnOverrides,
	parseHostCapabilities,
	parseQueuedTurnImages,
	parseQueuedTurnSettings,
	readRequestedTabId,
	readTurnEntryId,
} from './types';
import { withTurnAgentText } from '../turns/prompt';

const LOG_CONTEXT = '[WsMaestroClient]';

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
/**
 * How long a sent message waits for the host's receipt. Its images travel in the same frame, and a
 * link that stalls and then flushes delivers it late: a wait that ends first reports a message the
 * host then runs, and the person sends it again. A live host always answers (its window has 5 s),
 * and a dead link ends the wait through the heartbeat, so this bounds only a slow delivery.
 */
const TURN_SEND_TIMEOUT_MS = 120_000;
/** How long Stop waits for a host to confirm it stopped a consult. An older host never answers. */
const CONSULT_CANCEL_TIMEOUT_MS = 10_000;
/** The host's own consult bounds (`handleCrossAgentAsk` clamps again). */
const DEFAULT_CONSULT_TIMEOUT_MS = 600_000;
const MIN_CONSULT_TIMEOUT_MS = 10_000;
const MAX_CONSULT_TIMEOUT_MS = 3_600_000;
/** Extra wait on the socket so the HOST's timeout, which names the agent that went quiet, is the one that fires. */
const CONSULT_WAIT_GRACE_MS = 15_000;
const SHELL_COMMAND_UNSUPPORTED =
	'This host is too old to run a shell command for another machine. Update Maestro on it.';

/** What a host's refusal of a chat shell command means to a client. */
const SHELL_FAILURE_CODES: Readonly<Record<ChatShellErrorCode, ClientErrorCode>> = {
	SESSION_NOT_FOUND: 'not-found',
	TAB_NOT_FOUND: 'not-found',
	RUN_NOT_FOUND: 'not-found',
	DISPATCH_REFUSED: 'rejected',
	NO_ANSWER: 'timeout',
};

/**
 * How a host may say an agent run failed; anything else reads as `failed`. The connection codes are
 * left out: they mean the answer was lost, and only this client can say that.
 */
const AGENT_RUN_FAILURE_CODES = [
	'timeout',
	'rejected',
	'not-found',
	'invalid',
	'unsupported',
] as const;
const DEFAULT_RECONNECT_INITIAL_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 5_000;
/** Section 8.5: the desktop persists a finished turn on a ~2 s debounce. */
const POST_OUTCOME_REFRESH_MS = 2_500;

/** The longest group chat name. Agent names have their own limit (`MAX_AGENT_NAME_LENGTH`). */
const MAX_CHAT_NAME_LENGTH = 100;

/** The longest queue item id read off a host's `queue_changed` frame (the host's ids are UUIDs). */
const MAX_QUEUE_ITEM_ID_CHARS = 200;

const TOO_OLD_MESSAGE = 'The running Maestro is too old for this request; update the desktop app.';

/** The least time an `import_agent` gets: it carries every transcript the agent has. */
const IMPORT_TIMEOUT_MS = 60_000;
/** Default timeout for `create_session` so desktop creation never times out prematurely at 10s. */
const CREATE_SESSION_TIMEOUT_MS = 60_000;
/** Standard WebSocket close code 1012 (Service Restart) - always transient and reconnectable. */
const SERVICE_RESTART_WS_CLOSE_CODE = 1012;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Reply = Record<string, unknown>;

const ok = <T>(value: T): ClientResult<T> => ({ ok: true, value });

function asString(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

/** The History entries in a host's reply, dropping any that lack an id, time, or type. */
function historyEntriesFrom(raw: unknown): HistoryEntry[] {
	const entries = Array.isArray(raw) ? raw : [];
	return entries.filter(
		(entry): entry is HistoryEntry =>
			isObject(entry) &&
			typeof entry.id === 'string' &&
			typeof entry.timestamp === 'number' &&
			typeof entry.type === 'string'
	);
}

/** A `queue_changed` frame's `exit`, or undefined when it is not one this client can read. */
function parseQueueExit(raw: unknown): QueueExit | undefined {
	if (!isObject(raw)) return undefined;
	const itemId = asString(raw.itemId);
	if (!itemId || itemId.length > MAX_QUEUE_ITEM_ID_CHARS) return undefined;
	return raw.exit === 'started' || raw.exit === 'removed' ? { itemId, exit: raw.exit } : undefined;
}

/**
 * The waiting messages of one agent, from `list_queue`'s item shape: the desktop bridge's reply
 * and a headless host's `queue_changed` frame (`queuedTurnsToWire`) both carry it.
 */
export function parseQueuedTurns(raw: unknown): QueuedTurn[] {
	const items = Array.isArray(raw) ? raw : [];
	return items.filter(isObject).map((item): QueuedTurn => {
		const command = asString(item.command);
		const args = asString(item.commandArgs);
		const turnSettings = parseQueuedTurnSettings(item.turnSettings);
		const images = parseQueuedTurnImages(item.images);
		const originHost = normalizeOriginHost(item.originHost);
		return {
			itemId: asString(item.id) ?? '',
			tabId: asString(item.tabId) ?? '',
			queuedAt: typeof item.timestamp === 'number' ? item.timestamp : 0,
			kind: item.type === 'command' ? 'command' : 'message',
			text: asString(item.text) ?? (command ? (args ? `${command} ${args}` : command) : ''),
			paused: item.paused === true,
			// Off the wire: a boolean and a finite time, or nothing (an older host says neither).
			...(typeof item.handOver === 'boolean' ? { handOver: item.handOver } : {}),
			...(item.handOver === true && Number.isFinite(item.handOverSince)
				? { handOverSince: item.handOverSince as number }
				: {}),
			...(turnSettings ? { turnSettings } : {}),
			...(images ? { images } : {}),
			// The host sent this item's images before: the mirror keeps the ones it holds (M26).
			...(!images && item.imagesKept === true ? { imagesKept: true as const } : {}),
			...(typeof item.readOnly === 'boolean' ? { readOnly: item.readOnly } : {}),
			...(item.readOnlyChoice === 'sender' ? { readOnlyChoice: 'sender' as const } : {}),
			...(typeof item.saveToHistory === 'boolean' ? { saveToHistory: item.saveToHistory } : {}),
			...(item.autoDrive === true ? { autoDrive: true as const } : {}),
			...(originHost ? { originHost } : {}),
		};
	});
}

/** The most item ids a desktop host's queue changes frame may list (a host caps its queue at 100). */
const MAX_QUEUE_CHANGES_ORDER = 1_000;

/** The most changes of one agent kept while its whole read is out; past it the queue is read again. */
const MAX_QUEUE_CHANGES_WHILE_READING = 100;

/** The most whole reads in a row one gap may take when changes keep outrunning the kept ones. */
const MAX_QUEUE_GAP_READS = 3;

/** A desktop host's queue change (`QueueChangesFrame`, M28), read off the wire. */
interface QueueChanges {
	seq: number;
	base: number;
	order: string[];
	changed: QueuedTurn[];
}

/** A `queue_changed` frame's `changes`, or undefined when it is not one this client can read. */
function parseQueueChanges(raw: unknown): QueueChanges | undefined {
	if (!isObject(raw) || !Array.isArray(raw.order) || !Array.isArray(raw.changed)) return undefined;
	const { seq, base } = raw;
	if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(base)) return undefined;
	if ((seq as number) <= (base as number) || (base as number) < 0) return undefined;
	if (raw.order.length > MAX_QUEUE_CHANGES_ORDER) return undefined;
	const order = raw.order.filter(
		(id): id is string =>
			typeof id === 'string' && id.length > 0 && id.length <= MAX_QUEUE_ITEM_ID_CHARS
	);
	if (order.length !== raw.order.length) return undefined;
	return {
		seq: seq as number,
		base: base as number,
		order,
		changed: parseQueuedTurns(raw.changed),
	};
}

/**
 * The list `changes` makes of `held` (the list of the frame it changes): each id in order, from the
 * change when it carries the item, else as held. Undefined when an id is in neither.
 */
function applyQueueChanges(
	held: readonly QueuedTurn[],
	changes: QueueChanges
): QueuedTurn[] | undefined {
	const byId = new Map(held.map((item) => [item.itemId, item]));
	for (const item of changes.changed) byId.set(item.itemId, item);
	const items: QueuedTurn[] = [];
	for (const id of changes.order) {
		const item = byId.get(id);
		if (!item) return undefined;
		items.push(item);
	}
	return items;
}

/**
 * A headless host's `autorun_ended` outcome, or `undefined` for anything else: a status this
 * client does not know is dropped rather than passed on as one it does.
 */
/**
 * An agent input in `create_session`'s spelling (the record's keys), for `create_session` and
 * `import_agent`. `name` is the checked name. Blank env values are dropped: blank means unset.
 */
function agentWireFields(
	input: Omit<AgentCreateInput, 'ssh'> & { ssh?: AgentCreateInput['ssh'] },
	name: string
): Record<string, unknown> {
	const env = input.env ? stripBlankEnvVars(input.env) : undefined;
	const fields: Record<string, unknown> = { name, toolType: input.provider, cwd: input.cwd };
	const optional: Array<[string, unknown]> = [
		['groupId', input.groupId],
		['nudgeMessage', input.nudgeMessage],
		['newSessionMessage', input.newSessionMessage],
		['customPath', input.customPath],
		['customArgs', input.customArgs],
		['customEnvVars', env && Object.keys(env).length > 0 ? env : undefined],
		['customModel', input.model],
		['customEffort', input.effort],
		['customContextWindow', input.contextWindow],
		['sessionSshRemoteConfig', input.ssh],
		['autoRunFolderPath', input.autoRunFolderPath],
		['sessionKind', input.sessionKind],
		['autoDrive', input.autoDrive],
		['harnessControlMode', input.harnessControlMode],
	];
	for (const [key, value] of optional) if (value !== undefined && value !== '') fields[key] = value;
	if (input.contextWindow !== undefined) fields.contextWindowSource = 'user-edited';
	return fields;
}

/** An imported tab in the record's spelling, as `import_agent` carries it. */
function importTabWireFields(tab: AgentImportTab): Record<string, unknown> {
	const fields: Record<string, unknown> = { id: tab.id, logs: tab.logs };
	const optional: Array<[string, unknown]> = [
		['name', tab.name],
		['starred', tab.starred],
		['pinnedMessages', tab.pinnedMessages],
		['agentSessionId', tab.agentSessionId],
		['createdAt', tab.createdAt],
		['saveToHistory', tab.saveToHistory],
		['showThinking', tab.showThinking],
		['readOnlyMode', tab.readOnlyMode],
		['customModel', tab.model],
		['customEffort', tab.effort],
		['cyberAccessProgram', tab.cyberAccessProgram],
		['usageStats', tab.usageStats],
	];
	for (const [key, value] of optional) if (value !== undefined) fields[key] = value;
	return fields;
}

function parseAutoRunOutcome(value: unknown): AutoRunOutcome | undefined {
	if (!isObject(value)) return undefined;
	const reason = asString(value.reason) ?? '';
	switch (value.status) {
		case 'completed':
		case 'stopped':
			return { status: value.status };
		case 'failed':
		case 'error':
			return { status: value.status, reason };
		default:
			return undefined;
	}
}

/** A timer that does not keep the process alive. */
function unref<T>(timer: T): T {
	(timer as { unref?: () => void } | undefined)?.unref?.();
	return timer;
}

interface TurnState {
	running: boolean;
	startedAt: number;
	answer: string;
	lastError: AgentError | undefined;
	interruptRequested: boolean;
}

type HandshakeResult = { ok: true; frame: Reply } | { ok: false; code?: number; reason?: string };

interface Attempt {
	conn?: BridgeConnection;
	/** Frames that arrived before the attempt finished, applied in order once it does. */
	pending: Reply[];
	settleHandshake: (result: HandshakeResult) => void;
	handshake: Promise<HandshakeResult>;
	handshakeSettled: boolean;
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

class WsMaestroClient implements MaestroClient {
	private readonly requestTimeoutMs: number;
	private readonly reconnectInitialMs: number;
	private readonly reconnectMaxMs: number;
	/** The reconnect attempt dialing right now, so a second one joins it. */
	private reconnectInFlight:
		| Promise<ClientResult<{ host: HostInfo; resumed: boolean }>>
		| undefined;
	private readonly heartbeatIntervalMs: number;
	private readonly heartbeatTimeoutMs: number;
	private readonly reconcileIntervalMs: number;
	private readonly now: () => number;

	private readonly mirror: ClientMirror;
	private readonly bus = createEventBus(LOG_CONTEXT);
	private readonly turnStates = new Map<string, TurnState>();
	/** Counts turn ends on this client; `turnEndSeqByKey` holds the count at each tab's last end. */
	private turnEndSeq = 0;
	private readonly turnEndSeqByKey = new Map<string, number>();
	/** Group chats this client has read or heard about: each gets a `gap` when a connection could not resume. */
	private readonly knownGroupChats = new Set<string>();

	private state: ConnectionState = 'idle';
	private hostInfo: HostInfo | undefined;
	/**
	 * What the attached host does beyond the base protocol (`host_capabilities`), asked once per
	 * connection: a reconnect may reach an upgraded host.
	 */
	private capabilitySupport: Promise<ClientResult<HostCapability[]>> | undefined;
	/**
	 * Per agent, its desktop host queue as this client last resolved it, and the `seq` of the
	 * changes frame (or the queue read's `queueSeq`) that list is at (M28). Dropped with the socket.
	 */
	private readonly heldQueues = new Map<string, { seq: number; items: QueuedTurn[] }>();
	/**
	 * Agents whose changes wait for a whole read, with the changes that came while it was out, in
	 * order: they are applied over its answer, so the list emitted last is at the newest change
	 * received (CodeRabbit on #2162). Bounded: past it the chain breaks and the next change reads
	 * the queue again.
	 */
	/**
	 * Per agent, bumped when the host removes it: a queue read answered after that never restores
	 * what it held, nor emits it (CodeRabbit on #2162).
	 */
	private readonly queueGenerations = new Map<string, number>();
	private readonly queueGapReads = new Map<
		string,
		{
			later: Array<{ changes: QueueChanges; named: { namesExits?: true; exit?: QueueExit } }>;
			/** A change came past the bound: the replay ends short of it, so the queue is read again. */
			overflowed: boolean;
		}
	>();
	private conn: BridgeConnection | undefined;
	private attempt: Attempt | undefined;
	private connecting: Promise<ClientResult<HostInfo>> | undefined;
	private secrets: string[] = [];

	private epoch: string | undefined;
	private lastSeq = 0;
	private lastWebSettings: Record<string, unknown> | undefined;

	private closedByCaller = false;
	private reconnectAttempt = 0;
	private unauthorizedStreak = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	private silenceTimer: ReturnType<typeof setTimeout> | undefined;
	private reconcileTimer: ReturnType<typeof setTimeout> | undefined;
	private reconcileBackedOff = false;
	private consecutiveIdleReconciles = 0;
	private lastSessionsVersion: string | undefined;
	private reconciling = false;
	private refreshing: Promise<void> | undefined;
	private refreshQueued = false;
	private readonly refreshTimers = new Set<ReturnType<typeof setTimeout>>();

	constructor(private readonly options: WsMaestroClientOptions) {
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.reconnectInitialMs = options.reconnect?.initialDelayMs ?? DEFAULT_RECONNECT_INITIAL_MS;
		this.reconnectMaxMs = options.reconnect?.maxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
		this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
		this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
		this.reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
		this.now = options.now ?? Date.now;
		this.mirror = new ClientMirror(this.now);
	}

	// =======================================================================
	// Interface surface
	// =======================================================================

	readonly connection = {
		discover: async (): Promise<ClientResult<HostInfo>> => {
			const found = await this.discoverHost('connection.discover');
			return found.ok ? ok(found.value.host) : found;
		},
		connect: (): Promise<ClientResult<HostInfo>> => this.connectPublic(),
		reconnect: (): Promise<ClientResult<HostInfo>> => this.reconnectPublic(),
		close: async (): Promise<void> => this.closePublic(),
		state: (): ConnectionState => this.state,
		host: (): HostInfo | undefined => (this.state === 'connected' ? this.hostInfo : undefined),
		capabilities: (): Promise<ClientResult<HostCapability[]>> =>
			this.hostCapabilities('connection.capabilities'),
	};

	readonly agents = {
		list: async (): Promise<ClientResult<AgentRecord[]>> => {
			const gate = this.requireConnected('agents.list');
			return gate ?? ok(this.mirror.listAgents());
		},
		get: (agentId: string) => this.agentsGet(agentId),
		create: (input: AgentCreateInput, options?: { timeoutMs?: number }) =>
			this.agentsCreate(input, options),
		import: (input: AgentImportInput) => this.agentsImport(input),
		update: (agentId: string, patch: AgentPatch) => this.agentsUpdate(agentId, patch),
		rename: (agentId: string, name: string) => this.agentsRename(agentId, name),
		remove: (agentId: string) => this.agentsRemove(agentId),
	};

	readonly groups = {
		list: async (): Promise<ClientResult<GroupRecord[]>> => {
			const gate = this.requireConnected('groups.list');
			return gate ?? ok(this.mirror.listGroups());
		},
		create: (input: GroupCreateInput) => this.groupsCreate(input),
		rename: (groupId: string, name: string) => this.groupsRename(groupId, name),
		remove: (groupId: string) => this.groupsRemove(groupId),
		moveAgent: (agentId: string, groupId: string | null) => this.groupsMoveAgent(agentId, groupId),
	};

	readonly tabs = {
		list: async (agentId: string): Promise<ClientResult<AITabRecord[]>> => {
			const gate = this.requireConnected('tabs.list');
			if (gate) return gate;
			const tabs = this.mirror.visibleTabs(agentId);
			return tabs ? ok(tabs) : this.fail('tabs.list', 'not-found', `No agent ${agentId}`);
		},
		create: (agentId: string, opts?: { tabId?: string }) => this.tabsCreate(agentId, opts),
		rename: (agentId: string, tabId: string, name: string) => this.tabsRename(agentId, tabId, name),
		close: (agentId: string, tabId: string) => this.tabsClose(agentId, tabId),
		closed: (agentId: string) => this.tabsClosed(agentId),
		reopen: (agentId: string, target: ClosedTabTarget) => this.tabsReopen(agentId, target),
		star: (agentId: string, tabId: string, starred: boolean) =>
			this.tabsStar(agentId, tabId, starred),
		update: (agentId: string, tabId: string, patch: TabPatch) =>
			this.tabsUpdate(agentId, tabId, patch),
		deleteMessage: (agentId: string, tabId: string, messageId: string) =>
			this.tabsDeleteMessage(agentId, tabId, messageId),
		shellCommand: (agentId: string, request: Omit<ChatShellCommandRequest, 'sessionId'>) =>
			this.tabsShellCommand(agentId, request),
		transcript: (agentId: string, tabId: string, options?: TranscriptOptions) =>
			this.tabsTranscript(agentId, tabId, options),
	};

	readonly turns = {
		send: (agentId: string, tabId: string, input: TurnInput) =>
			this.turnsSend(agentId, tabId, input),
		interrupt: (agentId: string, tabId: string) => this.turnsInterrupt(agentId, tabId),
		queue: {
			list: (agentId: string) => this.queueList(agentId),
			listAll: () => this.queueListAll(),
			remove: (agentId: string, itemId: string) => this.queueRemove(agentId, itemId),
			setPaused: (agentId: string, itemId: string, paused: boolean) =>
				this.queueSetPaused(agentId, itemId, paused),
			merge: (agentId: string, itemId: string) => this.queueMerge(agentId, itemId),
			steer: (agentId: string, itemId: string) => this.queueSteer(agentId, itemId),
			edit: (agentId: string, itemId: string, edit: QueuedTurnEdit) =>
				this.queueEdit(agentId, itemId, edit),
			move: (agentId: string, itemId: string, toIndex: number, tabId?: string) =>
				this.queueMove(agentId, itemId, toIndex, tabId),
			sendNow: (agentId: string, itemId: string) => this.queueSendNow(agentId, itemId),
		},
		subscribe: (
			agentId: string,
			tabId: string,
			listener: (event: TurnEvent) => void
		): Unsubscribe =>
			this.subscribe(
				(event) => {
					if (event.type === 'turn' && event.tabId === tabId) listener(event.event);
				},
				{ types: ['turn'], agentId }
			),
	};

	readonly autoRun = {
		launch: (agentId: string, input: AutoRunLaunchInput) => this.autoRunLaunch(agentId, input),
		launchGoal: (agentId: string, input: GoalRunLaunchInput) =>
			this.autoRunLaunchGoal(agentId, input),
		stop: (agentId: string) =>
			this.autoRunControl('autoRun.stop', agentId, 'stop_auto_run', 'stop_auto_run_result'),
		resume: (agentId: string) =>
			this.autoRunControl(
				'autoRun.resume',
				agentId,
				'resume_auto_run_error',
				'resume_auto_run_error_result'
			),
		skip: (agentId: string) =>
			this.autoRunControl(
				'autoRun.skip',
				agentId,
				'skip_auto_run_document',
				'skip_auto_run_document_result'
			),
		abort: (agentId: string) =>
			this.autoRunControl(
				'autoRun.abort',
				agentId,
				'abort_auto_run_error',
				'abort_auto_run_error_result'
			),
		steer: (agentId: string, input: SteeringCommandInput) => this.autoRunSteer(agentId, input),
	};

	readonly groupChats = {
		list: () => this.groupChatsList(),
		get: (chatId: string) => this.groupChatsGet(chatId),
		create: (input: GroupChatCreateInput) => this.groupChatsCreate(input),
		send: (chatId: string, message: string) => this.groupChatsSend(chatId, message),
		steer: (chatId: string, request: GroupChatSteerRequest) =>
			this.groupChatsSteer(chatId, request),
		stop: (chatId: string) => this.groupChatsStop(chatId),
		workflow: (chatId: string, action: GroupChatWorkflowAction, edit?: unknown) =>
			this.groupChatsWorkflow(chatId, action, edit),
		rename: (chatId: string, name: string) => this.groupChatsRename(chatId, name),
		remove: (chatId: string) => this.groupChatsRemove(chatId),
	};

	readonly consults = {
		ask: (input: ConsultAskInput) => this.consultsAsk(input),
		cancel: (input: { askerKey: string }) => this.consultsCancel(input),
	};

	readonly history = {
		list: (agentId: string, options?: HistoryListOptions) => this.historyList(agentId, options),
		remove: (agentId: string, entryId: string) => this.historyRemove(agentId, entryId),
	};

	readonly usage = {
		projectTokens: (
			projects: readonly ProjectTokenUsageProject[],
			options?: { timeoutMs?: number }
		) => this.usageProjectTokens(projects, options),
	};

	readonly crewMirror = {
		getSnapshot: (options?: { maxTasks?: number; includeRoster?: boolean; timeoutMs?: number }) =>
			this.crewMirrorGetSnapshot(options),
	};

	readonly inference = {
		offer: (options: { timeoutMs?: number } = {}) =>
			this.send('inference.offer', { type: POOL_OFFER_REQUEST }, POOL_OFFER_RESULT, options),
		run: (job: PoolJob, options: { timeoutMs?: number } = {}) =>
			this.send('inference.run', { type: POOL_RUN_REQUEST, job }, POOL_RUN_RESULT, options),
		cancel: (jobId: string) =>
			this.send('inference.cancel', { type: POOL_CANCEL_REQUEST, jobId }, POOL_CANCEL_RESULT),
	};

	readonly agentLink = {
		send: (frame: AgentLinkFrame) => this.conn?.send({ ...frame }) ?? false,
	};

	readonly settings = {
		get: (keys: readonly string[]) => this.settingsGet(keys),
		subscribe: (
			keys: readonly string[],
			listener: (change: SettingsChange) => void
		): Unsubscribe => {
			const wanted = new Set(keys);
			return this.subscribe(
				(event) => {
					if (event.type !== 'settings.changed') return;
					if (event.keys === 'unknown' || event.keys.some((key) => wanted.has(key))) {
						listener({ keys: event.keys });
					}
				},
				{ types: ['settings.changed'] }
			);
		},
		sshRemotes: () => this.settingsSshRemotes(),
	};

	readonly providers = {
		list: (options?: { sshRemoteId?: string }) => this.providersList(options),
		models: (providerId: string, options?: { sshRemoteId?: string; refresh?: boolean }) =>
			this.providersModels(providerId, options),
	};

	readonly events = {
		subscribe: (listener: (event: MaestroEvent) => void, filter?: EventFilter): Unsubscribe =>
			this.subscribe(listener, filter),
	};

	// =======================================================================
	// Events
	// =======================================================================

	private subscribe(listener: (event: MaestroEvent) => void, filter?: EventFilter): Unsubscribe {
		return this.bus.subscribe(listener, filter);
	}

	private emit(event: MaestroEvent): void {
		this.bus.emit(event);
	}

	private emitAll(events: MaestroEvent[]): void {
		this.bus.emitAll(events);
	}

	private emitTurn(agentId: string, tabId: string, event: TurnEvent): void {
		this.emit({ type: 'turn', agentId, tabId, event });
	}

	// =======================================================================
	// Errors and calls
	// =======================================================================

	private redact(text: string): string {
		let out = text;
		for (const secret of this.secrets) {
			if (secret) out = out.split(secret).join('***');
		}
		return out;
	}

	private fail<T = never>(
		method: ClientMethod,
		code: ClientErrorCode,
		message: string,
		extra: Partial<ClientError> = {}
	): ClientResult<T> {
		return { ok: false, error: { code, message: this.redact(message), method, ...extra } };
	}

	private requireConnected(method: ClientMethod): ClientResult<never> | undefined {
		if (this.state === 'connected' && this.conn) return undefined;
		return this.fail(method, 'host-unavailable', 'Not connected to a Maestro desktop.');
	}

	/** Map a thrown transport error to a typed failure. */
	private mapThrown<T>(method: ClientMethod, error: unknown): ClientResult<T> {
		if (error instanceof CommandTimeoutError) {
			return this.fail(method, 'timeout', 'The Maestro desktop did not answer in time.');
		}
		if (error instanceof UnsupportedCommandError) {
			return this.fail(method, 'unsupported', TOO_OLD_MESSAGE);
		}
		if (error instanceof PairingRevokedError) {
			return this.fail(method, 'pairing-revoked', error.message);
		}
		if (error instanceof ConnectionClosedError) {
			// The request was on its way in both cases, so the host may have acted on it: never
			// `host-unavailable`, which tells the person that nothing was sent.
			return this.fail(
				method,
				'host-lost',
				error.closedByCaller
					? 'It was closed before the host answered.'
					: 'The connection to the Maestro desktop dropped.'
			);
		}
		return this.fail(method, 'failed', error instanceof Error ? error.message : String(error));
	}

	/** Send one typed message on `conn` and wait for its reply. */
	private async sendOn<T = Reply>(
		conn: BridgeConnection,
		method: ClientMethod,
		message: Record<string, unknown>,
		replyType: string,
		options: { matchByType?: boolean; timeoutMs?: number } = {}
	): Promise<ClientResult<T>> {
		try {
			const { timeoutMs, ...commandOptions } = options;
			const reply = await conn.sendCommand<T>(
				message,
				replyType,
				timeoutMs ?? this.requestTimeoutMs,
				commandOptions
			);
			return ok(reply);
		} catch (error) {
			return this.mapThrown(method, error);
		}
	}

	/** `bridge.invoke` on `conn`: the IPC handler's result, or a typed failure. */
	private async invokeOn<T = unknown>(
		conn: BridgeConnection,
		method: ClientMethod,
		channel: string,
		args: unknown[] = [],
		options: { timeoutMs?: number } = {}
	): Promise<ClientResult<T>> {
		const sent = await this.sendOn<Reply>(
			conn,
			method,
			{ type: 'bridge.invoke', channel, args },
			'bridge.response',
			options
		);
		if (!sent.ok) return sent;
		const reply = sent.value;
		if (reply.ok === true) return ok(reply.result as T);
		const text = asString(reply.error) ?? `The desktop refused ${channel}`;
		if (isUnsupportedInvokeError(text)) return this.fail(method, 'unsupported', TOO_OLD_MESSAGE);
		return this.fail(method, classifyFailure(text), text);
	}

	private send<T = Reply>(
		method: ClientMethod,
		message: Record<string, unknown>,
		replyType: string,
		options: { matchByType?: boolean; timeoutMs?: number } = {}
	): Promise<ClientResult<T>> {
		const gate = this.requireConnected(method);
		if (gate || !this.conn) {
			return Promise.resolve(
				gate ?? this.fail(method, 'host-unavailable', 'Not connected to a Maestro desktop.')
			);
		}
		return this.sendOn<T>(this.conn, method, message, replyType, options);
	}

	private invoke<T = unknown>(
		method: ClientMethod,
		channel: string,
		args: unknown[] = [],
		options: { timeoutMs?: number } = {}
	): Promise<ClientResult<T>> {
		const gate = this.requireConnected(method);
		if (gate || !this.conn) {
			return Promise.resolve(
				gate ?? this.fail(method, 'host-unavailable', 'Not connected to a Maestro desktop.')
			);
		}
		return this.invokeOn<T>(this.conn, method, channel, args, options);
	}

	/**
	 * A `*_result` reply to `success`, or the failure it reports. `stateRefusal`
	 * marks the replies whose failure is a refusal on state (section 9).
	 */
	private checkResult(
		method: ClientMethod,
		reply: Reply,
		options: { stateRefusal?: boolean } = {}
	): ClientResult<Reply> {
		if (reply.success === true) return ok(reply);
		const text = asString(reply.error);
		const code = classifyFailure(text, {
			reason: asString(reply.reason),
			stateRefusal: options.stateRefusal,
		});
		return this.fail(method, code, text ?? `The desktop refused ${method}.`);
	}

	/** Send a typed message, verify `reply.success === true`, and map the reply. */
	private async sendChecked<T = Reply>(
		method: ClientMethod,
		message: Record<string, unknown>,
		replyType: string,
		map?: (reply: Reply) => ClientResult<T>,
		options: { matchByType?: boolean; timeoutMs?: number; stateRefusal?: boolean } = {}
	): Promise<ClientResult<T>> {
		const { stateRefusal, ...sendOptions } = options;
		const sent = await this.send(method, message, replyType, sendOptions);
		if (!sent.ok) return sent;
		const checked = this.checkResult(
			method,
			sent.value,
			stateRefusal ? { stateRefusal: true } : {}
		);
		if (!checked.ok) return checked;
		return map ? map(checked.value) : (checked as ClientResult<T>);
	}

	/** Send a typed message, verify `reply.success === true`, run optional `onSuccess`, and return void. */
	private async sendCheckedVoid(
		method: ClientMethod,
		message: Record<string, unknown>,
		replyType: string,
		onSuccess?: (reply: Reply) => void | Promise<void>,
		options: { matchByType?: boolean; timeoutMs?: number; stateRefusal?: boolean } = {}
	): Promise<ClientResult<void>> {
		const checked = await this.sendChecked(method, message, replyType, undefined, options);
		if (!checked.ok) return checked;
		if (onSuccess) await onSuccess(checked.value);
		return ok(undefined);
	}

	// =======================================================================
	// Connection
	// =======================================================================

	/**
	 * Find the host to dial: the explicit endpoint when the caller gave one, else the local
	 * `cli-server.json`. Every attempt asks again, since a host's port and secret change per boot.
	 */
	private async discoverHost(
		method: ClientMethod
	): Promise<ClientResult<{ endpoint: ExplicitHostEndpoint | undefined; host: HostInfo }>> {
		if (this.options.endpoint !== undefined) return this.resolveExplicitEndpoint(method);
		const info = readCliServerInfoFrom(this.options.userDataDir);
		if (!info) {
			return this.fail(
				method,
				'host-unavailable',
				'No running Maestro desktop was found (cli-server.json is missing or unreadable).'
			);
		}
		this.secrets = [info.token, info.cliSecret ?? ''];
		if (!isPidAlive(info.pid)) {
			return this.fail(
				method,
				'host-unavailable',
				`The Maestro desktop (pid ${info.pid}) is not running.`
			);
		}
		const kind = info.hostKind === 'headless' ? 'headless' : 'desktop';
		return ok({
			endpoint: undefined,
			host: {
				kind,
				pid: info.pid,
				...(info.version ? { version: info.version } : {}),
				startedAt: info.startedAt,
				label: `${kind} pid ${info.pid}`,
			},
		});
	}

	/**
	 * The explicit endpoint, resolved and checked. Its pid is a label only: it can belong to
	 * another machine, so liveness is the socket answering, not a pid probe.
	 */
	private async resolveExplicitEndpoint(
		method: ClientMethod
	): Promise<ClientResult<{ endpoint: ExplicitHostEndpoint; host: HostInfo }>> {
		const source = this.options.endpoint;
		let endpoint: ExplicitHostEndpoint;
		try {
			endpoint = typeof source === 'function' ? await source() : source!;
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			if (
				error instanceof PairingRevokedError ||
				(error &&
					typeof error === 'object' &&
					(error as { code?: unknown }).code === 'pairing-revoked')
			) {
				return this.fail(method, 'pairing-revoked', reason);
			}
			return this.fail(method, 'host-unavailable', `The host endpoint is not available: ${reason}`);
		}
		if (endpoint && endpoint.kind === 'paired') {
			this.secrets = [endpoint.credential ?? ''];
			if (!isDialableEndpoint(endpoint)) {
				return this.fail(
					method,
					'invalid',
					'The paired host endpoint is not valid: expected a valid WebSocket URL and device credential.'
				);
			}
			const kind = endpoint.hostKind === 'headless' ? 'headless' : 'desktop';
			let hostLabel = endpoint.hostHeader;
			if (!hostLabel) {
				try {
					hostLabel = new URL(endpoint.wsUrl).host;
				} catch {
					hostLabel = 'paired-host';
				}
			}
			return ok({
				endpoint,
				host: {
					kind,
					...(endpoint.version ? { version: endpoint.version } : {}),
					label: `${kind} ${hostLabel}`,
				},
			});
		}
		this.secrets = [endpoint?.token ?? '', endpoint?.cliSecret ?? ''];
		if (!endpoint || !isDialableEndpoint(endpoint)) {
			return this.fail(
				method,
				'invalid',
				'The host endpoint is not valid: expected a TCP port and a URL-safe path token.'
			);
		}
		const kind = endpoint.hostKind === 'headless' ? 'headless' : 'desktop';
		return ok({
			endpoint,
			host: {
				kind,
				...(endpoint.pid !== undefined ? { pid: endpoint.pid } : {}),
				...(endpoint.version ? { version: endpoint.version } : {}),
				label:
					endpoint.pid !== undefined
						? `${kind} pid ${endpoint.pid}`
						: `${kind} 127.0.0.1:${endpoint.port}`,
			},
		});
	}

	private connectPublic(): Promise<ClientResult<HostInfo>> {
		if (this.state === 'connected' && this.hostInfo) return Promise.resolve(ok(this.hostInfo));
		if (this.connecting) return this.connecting;
		if (this.state === 'reconnecting' || this.state === 'waiting-for-host') {
			return this.reconnectPublic();
		}
		this.closedByCaller = false;
		this.state = 'connecting';
		this.connecting = (async () => {
			try {
				const result = await this.establish('connection.connect', false);
				if (!result.ok) {
					this.state = 'idle';
					return result;
				}
				this.reconnectAttempt = 0;
				this.unauthorizedStreak = 0;
				return ok(result.value.host);
			} finally {
				this.connecting = undefined;
			}
		})();
		return this.connecting;
	}

	private async reconnectPublic(): Promise<ClientResult<HostInfo>> {
		if (this.state === 'connected' && this.hostInfo) return ok(this.hostInfo);
		if (this.state === 'idle') return this.connectPublic();
		this.clearReconnectTimer();
		const result = await this.tryReconnect('connection.reconnect');
		return result.ok ? ok(result.value.host) : result;
	}

	private async closePublic(): Promise<void> {
		this.closedByCaller = true;
		this.clearReconnectTimer();
		this.stopTimers();
		for (const timer of this.refreshTimers) clearTimeout(timer);
		this.refreshTimers.clear();
		this.attempt?.settleHandshake({ ok: false, reason: 'closed' });
		this.attempt?.conn?.disconnect();
		this.attempt = undefined;
		this.conn?.disconnect();
		this.conn = undefined;
		this.hostInfo = undefined;
		this.state = 'idle';
	}

	/**
	 * One connection attempt: discovery, socket, handshake, and (unless the host
	 * resumed us) the snapshot reads that double as the version probe (C1).
	 * On success the client is `connected` and the events have been emitted.
	 */
	private async establish(
		method: 'connection.connect' | 'connection.reconnect',
		resume: boolean
	): Promise<ClientResult<{ host: HostInfo; resumed: boolean }>> {
		const found = await this.discoverHost(method);
		if (!found.ok) return found;
		const { host, endpoint } = found.value;

		let settle!: Attempt['settleHandshake'];
		const handshake = new Promise<HandshakeResult>((resolve) => {
			settle = resolve;
		});
		const attempt: Attempt = {
			pending: [],
			handshakeSettled: false,
			handshake,
			settleHandshake: (result) => {
				if (attempt.handshakeSettled) return;
				attempt.handshakeSettled = true;
				settle(result);
			},
		};
		// This client reads a desktop host's queue changes (M28); resume says where it left off.
		const query = {
			[QUEUE_CHANGES_QUERY_PARAM]: 1,
			...(resume && this.epoch ? { since: this.lastSeq, epoch: this.epoch } : {}),
		};
		const conn = new BridgeConnection({
			...(endpoint ? { endpoint } : { userDataDir: this.options.userDataDir }),
			strictReplies: true,
			waitWhileReceiving: true,
			query,
			WebSocketImpl: this.options.WebSocketImpl,
			onFrame: (frame) => this.onFrame(attempt, conn, frame),
			onClose: (code, reason) => this.onSocketClose(attempt, conn, code, reason),
		});
		attempt.conn = conn;
		this.attempt = attempt;

		const abandon = (): void => {
			conn.disconnect();
			if (this.attempt === attempt) this.attempt = undefined;
		};

		try {
			await conn.connect();
		} catch (error) {
			abandon();
			if (error instanceof PairingRevokedError) {
				return this.fail(method, 'pairing-revoked', error.message);
			}
			if (error instanceof TransientUpgradeError) {
				return this.fail(method, 'host-unavailable', error.message);
			}
			const message = error instanceof Error ? error.message : String(error);
			return this.fail(
				method,
				/timed out/i.test(message) ? 'timeout' : 'host-unavailable',
				message
			);
		}

		const handshakeTimer = unref(
			setTimeout(
				() => attempt.settleHandshake({ ok: false, reason: 'handshake timed out' }),
				this.requestTimeoutMs
			)
		);
		const connected = await attempt.handshake;
		clearTimeout(handshakeTimer);
		if (!connected.ok) {
			abandon();
			if (this.closedByCaller)
				return this.fail(method, 'host-unavailable', 'The client was closed.');
			if (connected.code === PAIRING_REVOKED_CLOSE_CODE) {
				return this.fail(
					method,
					'pairing-revoked',
					connected.reason || 'Paired access was revoked or not authorized for Federation.'
				);
			}
			if (connected.code === WEB_LOGIN_WS_CLOSE_CODE) {
				return this.fail(
					method,
					'unauthorized',
					'The Maestro desktop refused this client (Web Login is on and the secret was not accepted).'
				);
			}
			return this.fail(
				method,
				connected.reason === 'handshake timed out' ? 'timeout' : 'host-lost',
				connected.reason ?? 'The connection closed before the desktop answered.'
			);
		}

		const frame = connected.frame;
		const resumed = resume && frame.resumed === true;
		if (!resumed) {
			this.epoch = asString(frame.bridgeEpoch);
			if (typeof frame.bridgeSeq === 'number') this.lastSeq = frame.bridgeSeq;
		}

		let snapshot: { agents: AgentRecord[]; groups: GroupRecord[] } | undefined;
		if (!resumed) {
			const read = await this.readSnapshot(conn, method);
			if (!read.ok) {
				abandon();
				return read;
			}
			snapshot = read.value;
		}

		// Commit. From here the client is attached.
		const wasReconnect = resume;
		this.conn = conn;
		this.attempt = undefined;
		this.hostInfo = host;
		this.capabilitySupport = undefined;
		this.state = 'connected';
		if (snapshot) this.mirror.replace(snapshot.agents, snapshot.groups);
		this.startTimers();

		this.emit({ type: 'host.connected', host, resumed });
		if (snapshot) {
			this.emit({
				type: 'snapshot',
				agents: this.mirror.listAgents(),
				groups: this.mirror.listGroups(),
			});
			if (wasReconnect) this.emitGapForRunningTurns();
			else this.turnStates.clear();
			this.emitGapForGroupChats();
		}
		for (const queued of attempt.pending) this.handleFrame(queued);
		attempt.pending = [];
		return ok({ host, resumed });
	}

	private async readSnapshot(
		conn: BridgeConnection,
		method: ClientMethod
	): Promise<ClientResult<{ agents: AgentRecord[]; groups: GroupRecord[] }>> {
		const [boot, groups] = await Promise.all([
			this.invokeOn<unknown>(conn, method, 'sessions:getBootstrap'),
			this.invokeOn<unknown>(conn, method, 'groups:getAll'),
		]);
		if (!boot.ok) return boot;
		if (!groups.ok) return groups;
		return ok({
			agents: agentsOf({ sessions: Array.isArray(boot.value) ? boot.value : [] }),
			groups: groupsOf({ groups: Array.isArray(groups.value) ? groups.value : [] }),
		});
	}

	private emitGapForRunningTurns(): void {
		for (const [key, turn] of this.turnStates) {
			if (!turn.running) continue;
			const [agentId, tabId] = key.split('\u0000');
			this.emitTurn(agentId, tabId, { kind: 'gap', at: this.now() });
		}
		this.turnStates.clear();
	}

	/** A fresh snapshot means pushes were missed: every chat held must be read again. */
	private emitGapForGroupChats(): void {
		for (const chatId of this.knownGroupChats) {
			this.emit({ type: 'groupChat', chatId, event: { kind: 'gap', at: this.now() } });
		}
	}

	// -- frames --------------------------------------------------------------

	private onFrame(attempt: Attempt, conn: BridgeConnection, frame: Reply): void {
		if (typeof frame.seq === 'number' && frame.seq > this.lastSeq) this.lastSeq = frame.seq;
		if (frame.type === 'connected' && attempt.conn === conn && !attempt.handshakeSettled) {
			attempt.settleHandshake({ ok: true, frame });
			return;
		}
		if (this.attempt === attempt) {
			attempt.pending.push(frame);
			return;
		}
		if (this.conn !== conn) return;
		this.silenceCleared();
		if (frame.type !== 'pong') {
			this.noteReconcileActivity();
		}
		this.handleFrame(frame);
	}

	private onSocketClose(
		attempt: Attempt,
		conn: BridgeConnection,
		code: number | undefined,
		reason: string | undefined
	): void {
		if (this.attempt === attempt && attempt.conn === conn) {
			attempt.settleHandshake({ ok: false, code, reason });
			return;
		}
		if (this.conn !== conn) return;
		// A list held from this socket's frames: the next socket's frames may not change it.
		this.heldQueues.clear();
		this.queueGapReads.clear();
		if (code === PAIRING_REVOKED_CLOSE_CODE) {
			this.handleRevoked(reason || 'Paired access was revoked by the host.');
			return;
		}
		this.handleDrop(
			code === WEB_LOGIN_WS_CLOSE_CODE
				? 'The Maestro desktop closed the connection (login required).'
				: code === SERVICE_RESTART_WS_CLOSE_CODE
					? reason || 'The Maestro host is restarting (code 1012).'
					: `The connection to the Maestro desktop closed${code ? ` (code ${code})` : ''}.`
		);
	}

	private handleFrame(frame: Reply): void {
		if (isAgentLinkFrame(frame)) {
			this.emit({ type: 'agentLink.frame', frame });
			return;
		}
		switch (frame.type) {
			case 'bridge.event':
				this.handleBridgeEvent(
					asString(frame.channel) ?? '',
					Array.isArray(frame.args) ? frame.args : []
				);
				break;
			case 'session_added': {
				const session = isObject(frame.session) ? frame.session : undefined;
				const id = asString(session?.id);
				if (id && !this.mirror.getAgent(id)) void this.refreshAgents();
				break;
			}
			case 'session_removed': {
				const id = asString(frame.sessionId);
				if (id) this.removeAgent(id);
				break;
			}
			case 'session_state_change': {
				const sessionId = asString(frame.sessionId);
				if (!sessionId) break;
				this.emitAll(
					this.mirror.mergeStateChange({
						sessionId,
						state: asString(frame.state),
						name: asString(frame.name),
						toolType: asString(frame.toolType),
						inputMode: asString(frame.inputMode),
						cwd: asString(frame.cwd),
					})
				);
				break;
			}
			case 'tabs_changed': {
				const sessionId = asString(frame.sessionId);
				if (!sessionId || !Array.isArray(frame.aiTabs)) break;
				const merged = this.mirror.mergeTabs(
					sessionId,
					frame.aiTabs as ProjectedTab[],
					asString(frame.activeTabId)
				);
				this.emitAll(merged.events);
				if (merged.unknownTab) void this.refreshAgents();
				break;
			}
			case 'autorun_state': {
				const agentId = asString(frame.sessionId);
				if (!agentId) break;
				this.emit({
					type: 'autorun',
					agentId,
					event: {
						kind: 'state',
						at: this.now(),
						state: parseAutoRunProgress(frame.state),
						frame: parseAutoRunBroadcastState(frame.state),
					},
				});
				break;
			}
			case 'queue_changed': {
				// A host's queue change: a headless host's, and a desktop's (`broadcastDesktopQueueChanges()`).
				const agentId = asString(frame.sessionId);
				if (!agentId) break;
				// How an item left, from a host that names it (an older one sends neither field).
				const exit = parseQueueExit(frame.exit);
				const named = {
					...(frame.namesExits === true ? { namesExits: true as const } : {}),
					...(exit ? { exit } : {}),
				};
				// A desktop host's change only, for this client that said it reads changes (M28).
				const changes = parseQueueChanges(frame.changes);
				if (changes) {
					this.onQueueChanges(agentId, changes, named);
					break;
				}
				if (!Array.isArray(frame.items)) break;
				this.emit({
					type: 'queue.changed',
					agentId,
					items: parseQueuedTurns(frame.items),
					...named,
				});
				break;
			}
			case 'autorun_ended': {
				// A headless host's own frame: the desktop sends none (see `AutoRunOutcome`).
				const agentId = asString(frame.sessionId);
				const outcome = parseAutoRunOutcome(frame.outcome);
				if (!agentId || !outcome) break;
				this.emit({ type: 'autorun.ended', agentId, at: this.now(), outcome });
				break;
			}
			case 'settings_changed': {
				const next = isObject(frame.settings) ? frame.settings : undefined;
				if (!next) break;
				const keys = changedWebSettingKeys(this.lastWebSettings, next);
				this.lastWebSettings = next;
				if (keys === null) this.emit({ type: 'settings.changed', keys: 'unknown' });
				else if (keys.length > 0) this.emit({ type: 'settings.changed', keys });
				break;
			}
			case 'theme':
				this.emit({ type: 'settings.changed', keys: [THEME_STORE_KEY] });
				break;
			case 'custom_commands':
				this.emit({ type: 'settings.changed', keys: [CUSTOM_COMMANDS_STORE_KEY] });
				break;
			default:
				// active_session_changed must stay ignored (CO-4), and the rest
				// (session_output, group_chat_*, cue_*, ...) is Phase 4.
				break;
		}
	}

	private handleBridgeEvent(channel: string, args: unknown[]): void {
		switch (channel) {
			case 'sessions:lifecycleSync': {
				const payload = isObject(args[0]) ? args[0] : undefined;
				if (!payload) return;
				// A headless host announces every changed agent in `added`. A desktop host lists the
				// agents that entered its store in `added` and the ones a write changed (an Edit
				// Agent save, a CLI update-agent) in `updated`; both are whole stored records without
				// transcripts, so both fold in the same way, and the mirror's diff drops a no-op.
				// `baselines` is the desktop windows' merge input and means nothing here.
				const records = [
					...(Array.isArray(payload.added) ? (payload.added as unknown[]) : []),
					...(Array.isArray(payload.updated) ? (payload.updated as unknown[]) : []),
				];
				for (const agent of agentsOf({ sessions: records })) {
					this.emitAll(this.mirror.upsert(this.withReportedEnv(this.withRunningTurns(agent))));
				}
				if (Array.isArray(payload.removedIds)) {
					for (const id of payload.removedIds) {
						if (typeof id === 'string') this.removeAgent(id);
					}
				}
				return;
			}
			case AGENT_ENV_CHANNEL:
				for (const { id, customEnvVars, customEnvVarsWithheld } of parseAgentEnvFrame(args)) {
					this.emitAll(this.mirror.patchAgent(id, { customEnvVars, customEnvVarsWithheld }));
				}
				return;
			case 'settings:externalChange':
				this.emit({ type: 'settings.changed', keys: 'unknown' });
				return;
			case 'history:externalChange':
			case 'history:entryAdded': {
				// A host wrote an agent's History. `externalChange` names the agent first, `entryAdded`
				// (a desktop's renderer write) after the entry.
				const agentId = asString(channel === 'history:entryAdded' ? args[1] : args[0]);
				if (agentId) this.emit({ type: 'history.changed', agentId });
				return;
			}
			case 'process:user-input': {
				const input = parseUserInputFrame(args);
				if (!input) return;
				const tabId = input.tabId ?? this.mirror.resolveActiveTabId(input.agentId);
				if (!tabId) return;
				this.emitTurn(input.agentId, tabId, {
					kind: 'user',
					at: this.now(),
					entry: input.entry as LogEntryRecord,
				});
				return;
			}
			case TRANSCRIPT_CHANGED_CHANNEL: {
				// A host wrote to an idle tab outside a turn (`/skills`, `/history`): read it again.
				const target = parseTranscriptChangedFrame(args);
				const resolved = target ? this.resolveTarget(target) : undefined;
				if (
					!resolved ||
					this.turnStates.get(this.turnKey(resolved.agentId, resolved.tabId))?.running
				) {
					// A running turn's own end reads the tab again, so its live text is never dropped.
					return;
				}
				this.emitTurn(resolved.agentId, resolved.tabId, {
					kind: 'gap',
					at: this.now(),
					transcriptChanged: true,
				});
				return;
			}
			default: {
				if (channel.startsWith('groupChat:')) {
					const parsed = parseGroupChatFrame(channel, args, this.now());
					if (parsed) {
						this.knownGroupChats.add(parsed.chatId);
						this.emit({ type: 'groupChat', chatId: parsed.chatId, event: parsed.event });
					}
					return;
				}
				const batch = parseBatchFrame(channel, args);
				if (batch) {
					this.emit({
						type: 'autorun',
						agentId: batch.agentId,
						event: { ...batch.frame, at: this.now(), processId: batch.processId },
					});
					return;
				}
				const parsed = parseProcessFrame(channel, args);
				if (!parsed) return;
				const resolved = this.resolveTarget(parsed.target);
				if (resolved) this.handleProcessFrame(resolved.agentId, resolved.tabId, parsed.frame);
			}
		}
	}

	private resolveTarget(target: ProcessTarget): { agentId: string; tabId: string } | undefined {
		if (target.kind === 'tab') return { agentId: target.agentId, tabId: target.tabId };
		const tabId = this.mirror.resolveActiveTabId(target.agentId);
		return tabId ? { agentId: target.agentId, tabId } : undefined;
	}

	// -- turns ---------------------------------------------------------------

	private turnKey(agentId: string, tabId: string): string {
		return `${agentId}\u0000${tabId}`;
	}

	private turnState(agentId: string, tabId: string): TurnState {
		const key = this.turnKey(agentId, tabId);
		let state = this.turnStates.get(key);
		if (!state) {
			state = {
				running: false,
				startedAt: 0,
				answer: '',
				lastError: undefined,
				interruptRequested: false,
			};
			this.turnStates.set(key, state);
		}
		return state;
	}

	/** Mark the turn running and say so, once per turn. */
	private beginTurn(agentId: string, tabId: string): TurnState {
		const state = this.turnState(agentId, tabId);
		if (!state.running) {
			state.running = true;
			state.startedAt = this.now();
			state.answer = '';
			state.lastError = undefined;
			this.emitTurn(agentId, tabId, { kind: 'started', at: state.startedAt });
			this.emitAll(this.mirror.patchTab(agentId, tabId, { state: 'busy' }));
		}
		return state;
	}

	/**
	 * `agent` as the host stored it, with every tab whose turn this client is following kept busy.
	 * A desktop host stores each tab idle (it persists no runtime state) and pushes those records
	 * mid-turn, on a usage or name write; folded as they are, they would draw a working tab idle
	 * until its turn ended, since `beginTurn()` marks it busy once (#2358). Only adds busy: a tab a
	 * host reports busy (a headless host's `withLiveTabState()`) stays as reported. The same holds
	 * for a `get_sessions` projection: its tab states come from the stored records too, so a reply
	 * folded by `reconcile()` would clear the tab just as a stored record would.
	 */
	private withRunningTurns<
		A extends { id: string; aiTabs?: ReadonlyArray<{ id: string; state?: string }> },
	>(agent: A): A {
		if (!Array.isArray(agent.aiTabs)) return agent;
		let changed = false;
		const aiTabs = agent.aiTabs.map((tab) => {
			if (tab.state === 'busy' || !this.turnStates.get(this.turnKey(agent.id, tab.id))?.running) {
				return tab;
			}
			changed = true;
			return { ...tab, state: 'busy' as const };
		});
		return changed ? { ...agent, aiTabs } : agent;
	}

	/**
	 * A desktop host's live record is broadcast to every client, browsers included, so it carries no
	 * env. It says nothing about env: keep what the host reported for this agent before. A full read
	 * is not folded through here, since the host's own answer there is the newest report.
	 */
	private withReportedEnv(agent: AgentRecord): AgentRecord {
		const known = this.mirror.getAgent(agent.id);
		if (agent.customEnvVarsWithheld || !known?.customEnvVarsWithheld) return agent;
		return {
			...agent,
			customEnvVars: known.customEnvVars,
			customEnvVarsWithheld: known.customEnvVarsWithheld,
		};
	}

	private handleProcessFrame(agentId: string, tabId: string, frame: ProcessFrame): void {
		const agent = this.mirror.getAgent(agentId);
		if (!agent?.aiTabs?.some((tab) => tab.id === tabId)) {
			// A turn for a tab the mirror does not hold yet: deliver it, and read the agent.
			void this.refreshAgents();
		}
		const state = this.beginTurn(agentId, tabId);
		const at = this.now();

		if (frame.kind === 'stream') {
			const event = frame.event;
			if (event.kind === 'text') state.answer += event.text;
			if (event.kind === 'error') state.lastError = event.error;
			this.emitTurn(agentId, tabId, { ...event, at } as TurnEvent);
			return;
		}

		const resolved = resolveBridgeOutcome({
			exitCode: frame.exitCode,
			signal: frame.signal,
			interruptRequested: state.interruptRequested,
			lastError: state.lastError,
			answerText: state.answer,
			providerId: agent?.toolType ?? '',
			sessionId: `${agentId}-ai-${tabId}`,
		});
		this.turnStates.delete(this.turnKey(agentId, tabId));
		this.turnEndSeqByKey.set(this.turnKey(agentId, tabId), ++this.turnEndSeq);
		this.emitTurn(agentId, tabId, {
			kind: 'outcome',
			at,
			outcome: resolved.outcome,
			exitCode: resolved.exitCode,
			...(resolved.error ? { error: resolved.error } : {}),
		});
		this.emitAll(this.mirror.patchTab(agentId, tabId, { state: 'idle' }));
		this.scheduleRefresh();
	}

	/** Section 8.5: re-read the agent once the desktop has persisted the finished turn. */
	private scheduleRefresh(): void {
		const timer = unref(
			setTimeout(() => {
				this.refreshTimers.delete(timer);
				if (this.state === 'connected') void this.refreshAgents();
			}, POST_OUTCOME_REFRESH_MS)
		);
		this.refreshTimers.add(timer);
	}

	// -- timers: heartbeat, silence, reconcile ---------------------------------

	private startTimers(): void {
		this.stopTimers();
		this.consecutiveIdleReconciles = 0;
		this.lastSessionsVersion = undefined;
		this.heartbeatTimer = unref(setInterval(() => this.heartbeat(), this.heartbeatIntervalMs));
		this.scheduleNextReconcile();
	}

	private stopTimers(): void {
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
		this.silenceCleared();
		this.heartbeatTimer = undefined;
		this.reconcileTimer = undefined;
		this.reconcileBackedOff = false;
		this.consecutiveIdleReconciles = 0;
		this.lastSessionsVersion = undefined;
	}

	private scheduleNextReconcile(): void {
		if (this.reconcileIntervalMs <= 0 || this.state !== 'connected' || !this.conn) return;
		if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
		const multiplier =
			this.consecutiveIdleReconciles === 0
				? 1
				: Math.min(6, 1 << Math.min(this.consecutiveIdleReconciles, 3));
		this.reconcileBackedOff = multiplier > 1;
		const delayMs = this.reconcileIntervalMs * multiplier;
		this.reconcileTimer = unref(
			setTimeout(() => {
				this.reconcileTimer = undefined;
				void this.reconcile();
			}, delayMs)
		);
	}

	private noteReconcileActivity(): void {
		this.consecutiveIdleReconciles = 0;
		if (this.reconcileBackedOff && !this.reconciling) {
			this.scheduleNextReconcile();
		}
	}

	/** A ping per interval; silence after one means the host is gone. */
	private heartbeat(): void {
		if (!this.conn || this.state !== 'connected') return;
		this.conn.send({ type: 'ping' });
		if (!this.silenceTimer) this.awaitBytes(this.conn);
	}

	/**
	 * Any frame ends the wait. So does part of one: on a slow link a large frame takes longer than
	 * the timeout to arrive, and dropping the link would only start the same transfer again.
	 */
	private awaitBytes(conn: BridgeConnection): void {
		const seenBytes = conn.bytesReceived;
		this.silenceTimer = unref(
			setTimeout(() => {
				this.silenceTimer = undefined;
				if (conn.bytesReceived > seenBytes) {
					this.awaitBytes(conn);
					return;
				}
				this.handleDrop('The Maestro desktop stopped answering.');
			}, this.heartbeatTimeoutMs)
		);
	}

	private silenceCleared(): void {
		if (this.silenceTimer) clearTimeout(this.silenceTimer);
		this.silenceTimer = undefined;
	}

	/** Section 6.3: cover what the bridge never pushes (G1 to G3). */
	private async reconcile(): Promise<void> {
		if (this.reconciling || this.state !== 'connected' || !this.conn) return;
		this.reconciling = true;
		let changed = false;
		try {
			const requestedAt = this.now();
			const getSessionsReq: Record<string, unknown> = this.lastSessionsVersion
				? { type: 'get_sessions', ifNoneMatchVersion: this.lastSessionsVersion }
				: { type: 'get_sessions' };
			const [sessions, groups] = await Promise.all([
				this.send<Reply>('agents.list', getSessionsReq, 'sessions_list', {
					matchByType: true,
				}),
				this.invoke<unknown>('groups.list', 'groups:getAll'),
			]);
			if (this.state !== 'connected') return;
			if (sessions.ok) {
				if (sessions.value.unchanged === true) {
					if (typeof sessions.value.version === 'string') {
						this.lastSessionsVersion = sessions.value.version;
					}
				} else if (Array.isArray(sessions.value.sessions)) {
					const result = this.mirror.reconcile(
						(sessions.value.sessions as ProjectedAgent[]).map((agent) =>
							this.withRunningTurns(agent)
						),
						requestedAt
					);
					if (result.events.length > 0 || result.needsRead) changed = true;
					this.emitAll(result.events);
					if (result.needsRead) {
						this.lastSessionsVersion = undefined;
						await this.refreshAgents();
					} else if (typeof sessions.value.version === 'string') {
						this.lastSessionsVersion = sessions.value.version;
					}
				}
			}
			if (groups.ok && Array.isArray(groups.value)) {
				const groupEvents = this.mirror.setGroups(groupsOf({ groups: groups.value }));
				if (groupEvents.length > 0) changed = true;
				this.emitAll(groupEvents);
			}
		} finally {
			this.reconciling = false;
			if (this.state === 'connected' && this.conn) {
				this.consecutiveIdleReconciles = changed
					? 0
					: Math.min(this.consecutiveIdleReconciles + 1, 4);
				this.scheduleNextReconcile();
			}
		}
	}

	/** One full read of every agent, single-flight, with one trailing re-run if asked meanwhile. */
	private refreshAgents(): Promise<void> {
		if (this.refreshing) {
			this.refreshQueued = true;
			return this.refreshing;
		}
		this.refreshing = (async () => {
			try {
				do {
					this.refreshQueued = false;
					const boot = await this.invoke<unknown>('agents.get', 'sessions:getBootstrap');
					if (boot.ok && Array.isArray(boot.value)) {
						const stored = agentsOf({ sessions: boot.value });
						this.emitAll(
							this.mirror.syncAgents(stored.map((agent) => this.withRunningTurns(agent)))
						);
					}
				} while (this.refreshQueued && this.state === 'connected');
			} finally {
				this.refreshing = undefined;
			}
		})();
		return this.refreshing;
	}

	private async refreshGroups(): Promise<void> {
		const groups = await this.invoke<unknown>('groups.list', 'groups:getAll');
		if (groups.ok && Array.isArray(groups.value)) {
			this.emitAll(this.mirror.setGroups(groupsOf({ groups: groups.value })));
		}
	}

	// -- drop and reconnect ----------------------------------------------------

	private handleDrop(reason: string): void {
		if (this.closedByCaller || this.state !== 'connected') return;
		this.stopTimers();
		this.conn?.disconnect({ lost: true });
		this.conn = undefined;
		this.hostInfo = undefined;
		this.state = 'reconnecting';
		this.emit({ type: 'host.lost', reason: this.redact(reason) });
		this.scheduleReconnect(false);
	}

	/**
	 * Non-retryable revocation: emit `host.lost` with `pairing-revoked` and stop reconnecting
	 * until the user re-pairs or explicitly calls `reconnect()`.
	 */
	private handleRevoked(reason: string): void {
		if (this.closedByCaller || this.state !== 'connected') return;
		this.stopTimers();
		this.clearReconnectTimer();
		this.conn?.disconnect();
		this.conn = undefined;
		this.hostInfo = undefined;
		this.state = 'idle';
		this.emit({ type: 'host.lost', code: 'pairing-revoked', reason: this.redact(reason) });
	}

	private backoffDelay(attempt: number): number {
		const base = Math.min(this.reconnectMaxMs, this.reconnectInitialMs * 2 ** (attempt - 1));
		const jitter = 1 + (Math.random() * 0.4 - 0.2);
		return Math.min(this.reconnectMaxMs, Math.round(base * jitter));
	}

	private scheduleReconnect(waiting: boolean, reason?: string): void {
		if (this.closedByCaller) return;
		this.clearReconnectTimer();
		const attempt = ++this.reconnectAttempt;
		const delayMs = waiting ? this.reconnectMaxMs : this.backoffDelay(attempt);
		this.emit({ type: 'host.reconnecting', attempt, delayMs, ...(reason ? { reason } : {}) });
		this.reconnectTimer = unref(
			setTimeout(() => {
				this.reconnectTimer = undefined;
				void this.tryReconnect('connection.reconnect');
			}, delayMs)
		);
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = undefined;
	}

	/**
	 * One reconnect attempt at a time: a caller's `reconnect()` while the backoff's own attempt is
	 * dialing joins that attempt instead of opening a second socket beside it.
	 */
	private tryReconnect(
		method: 'connection.reconnect'
	): Promise<ClientResult<{ host: HostInfo; resumed: boolean }>> {
		if (this.reconnectInFlight) return this.reconnectInFlight;
		const attempt = this.tryReconnectOnce(method).finally(() => {
			if (this.reconnectInFlight === attempt) this.reconnectInFlight = undefined;
		});
		this.reconnectInFlight = attempt;
		return attempt;
	}

	private async tryReconnectOnce(
		method: 'connection.reconnect'
	): Promise<ClientResult<{ host: HostInfo; resumed: boolean }>> {
		if (this.closedByCaller) return this.fail(method, 'host-unavailable', 'The client was closed.');
		const result = await this.establish(method, true);
		if (result.ok) {
			this.reconnectAttempt = 0;
			this.unauthorizedStreak = 0;
			return result;
		}
		if (this.closedByCaller) return result;

		switch (result.error.code) {
			case 'pairing-revoked':
				this.state = 'idle';
				this.clearReconnectTimer();
				this.emit({
					type: 'host.lost',
					code: 'pairing-revoked',
					reason: result.error.message,
				});
				return result;
			case 'unauthorized':
				// The secret rotates every boot, and each attempt re-reads discovery,
				// so one refusal can be a restart. Refused twice running: stop.
				this.unauthorizedStreak += 1;
				if (this.unauthorizedStreak >= 2) {
					this.state = 'idle';
					this.emit({ type: 'host.lost', reason: result.error.message });
					return result;
				}
				this.state = 'reconnecting';
				this.scheduleReconnect(false, result.error.message);
				return result;
			case 'host-unavailable':
				this.state = 'waiting-for-host';
				this.scheduleReconnect(true, result.error.message);
				return result;
			default:
				this.state = 'reconnecting';
				this.scheduleReconnect(false, result.error.message);
				return result;
		}
	}

	// =======================================================================
	// Agents
	// =======================================================================

	private async agentsGet(agentId: string): Promise<ClientResult<AgentRecord>> {
		// The stored records read idle mid-turn (the desktop persists every state as idle), so the
		// bridge's `get_sessions` projection, which reads the live process table (`isAgentBusy()`),
		// is folded over them: a caller asking "is it running a turn?" gets the live answer.
		const requestedAt = this.now();
		const [boot, live] = await Promise.all([
			this.invoke<unknown>('agents.get', 'sessions:getBootstrap'),
			this.send<Reply>('agents.get', { type: 'get_sessions' }, 'sessions_list', {
				matchByType: true,
			}),
		]);
		if (!boot.ok) return boot;
		const all = agentsOf({ sessions: Array.isArray(boot.value) ? boot.value : [] });
		this.emitAll(this.mirror.syncAgents(all.map((agent) => this.withRunningTurns(agent))));
		if (!all.some((agent) => agent.id === agentId)) {
			return this.fail('agents.get', 'not-found', `No agent ${agentId}`);
		}
		if (live.ok && Array.isArray(live.value.sessions)) {
			// The reconcile poll's own fold (section 6.3), so the mirror reads the same either way.
			this.emitAll(
				this.mirror.reconcile(
					(live.value.sessions as ProjectedAgent[]).map((agent) => this.withRunningTurns(agent)),
					requestedAt
				).events
			);
		}
		const found = this.mirror.getAgent(agentId) ?? all.find((agent) => agent.id === agentId);
		return found ? ok(found) : this.fail('agents.get', 'not-found', `No agent ${agentId}`);
	}

	private async agentsCreate(
		input: AgentCreateInput,
		options?: { timeoutMs?: number }
	): Promise<ClientResult<{ agentId: string }>> {
		const inputCheck = checkAgentCreateInput(input);
		if (!inputCheck.ok) return this.fail('agents.create', inputCheck.code, inputCheck.message);

		return this.sendChecked(
			'agents.create',
			{
				type: 'create_session',
				...agentWireFields(input, inputCheck.value.name),
				background: true,
			},
			'create_session_result',
			(reply) => {
				const agentId = asString(reply.sessionId);
				return agentId
					? ok({ agentId })
					: this.fail('agents.create', 'failed', 'The desktop did not report the new agent.');
			},
			{
				timeoutMs: Math.max(options?.timeoutMs ?? CREATE_SESSION_TIMEOUT_MS, this.requestTimeoutMs),
			}
		);
	}

	private async agentsImport(input: AgentImportInput): Promise<ClientResult<AgentImportReceipt>> {
		const inputCheck = checkAgentImportInput(input);
		if (!inputCheck.ok) return this.fail('agents.import', inputCheck.code, inputCheck.message);

		const message: Record<string, unknown> = {
			type: 'import_agent',
			agent: agentWireFields(input.agent, inputCheck.value.name),
			tabs: input.tabs.map(importTabWireFields),
			...(input.activeTabId ? { activeTabId: input.activeTabId } : {}),
			...(input.queue && input.queue.length > 0 ? { queue: input.queue } : {}),
			...(input.replacesAgentId ? { replacesAgentId: input.replacesAgentId } : {}),
			...(input.liftedFromAgentId ? { liftedFromAgentId: input.liftedFromAgentId } : {}),
		};
		// A long transcript is a large frame: give it the time a large frame takes.
		return this.sendChecked(
			'agents.import',
			message,
			'import_agent_result',
			(reply) => {
				const agentId = asString(reply.sessionId);
				if (!agentId) {
					return this.fail(
						'agents.import',
						'failed',
						'The host did not report the imported agent.'
					);
				}
				const notices = Array.isArray(reply.notices)
					? reply.notices.filter((notice): notice is string => typeof notice === 'string')
					: [];
				const refusedQueue = Array.isArray(reply.refusedQueue)
					? reply.refusedQueue.filter((place): place is number => Number.isInteger(place))
					: undefined;
				return ok({
					agentId,
					queued: typeof reply.queued === 'number' ? reply.queued : 0,
					...(notices.length > 0 ? { notices } : {}),
					...(refusedQueue ? { refusedQueue } : {}),
				});
			},
			{ timeoutMs: Math.max(this.requestTimeoutMs, IMPORT_TIMEOUT_MS) }
		);
	}

	private async agentsRename(agentId: string, name: string): Promise<ClientResult<void>> {
		const trimmed = name?.trim();
		if (!trimmed) return this.fail('agents.rename', 'invalid', 'The name cannot be empty.');
		if (trimmed.length > MAX_AGENT_NAME_LENGTH) {
			return this.fail(
				'agents.rename',
				'invalid',
				`The name must be ${MAX_AGENT_NAME_LENGTH} characters or fewer.`
			);
		}
		return this.sendCheckedVoid(
			'agents.rename',
			{ type: 'rename_session', sessionId: agentId, newName: trimmed },
			'rename_session_result',
			() => this.emitAll(this.mirror.patchAgent(agentId, { name: trimmed }))
		);
	}

	private async agentsRemove(agentId: string): Promise<ClientResult<void>> {
		const gate = this.requireConnected('agents.remove');
		if (gate) return gate;
		// Gap G6: the host's delete kills only the legacy process ids, so a busy
		// tab's process would outlive its agent. Stop those first.
		const agent = this.mirror.getAgent(agentId);
		for (const tab of agent?.aiTabs ?? []) {
			if (tab.state === 'busy') {
				await this.invoke('agents.remove', 'process:kill', [`${agentId}-ai-${tab.id}`]);
			}
		}
		return this.sendCheckedVoid(
			'agents.remove',
			{ type: 'delete_session', sessionId: agentId },
			'delete_session_result'
		);
	}

	private async agentsUpdate(
		agentId: string,
		patch: AgentPatch
	): Promise<ClientResult<AgentUpdateReceipt>> {
		const method: ClientMethod = 'agents.update';
		const gate = this.requireConnected(method);
		if (gate) return gate;

		if (
			patch.provider !== undefined &&
			(patch.provider === 'terminal' || !isValidAgentId(patch.provider))
		) {
			return this.fail(method, 'invalid', `Unknown provider "${patch.provider}".`);
		}
		if (patch.name !== undefined) {
			const trimmed = patch.name.trim();
			if (!trimmed) return this.fail(method, 'invalid', 'The name cannot be empty.');
			if (trimmed.length > MAX_AGENT_NAME_LENGTH) {
				return this.fail(
					method,
					'invalid',
					`The name must be ${MAX_AGENT_NAME_LENGTH} characters or fewer.`
				);
			}
		}
		if (patch.cwd !== undefined && !patch.cwd.trim()) {
			return this.fail(method, 'invalid', 'The working directory cannot be empty.');
		}
		if (patch.autoRunFolderPath !== undefined && !patch.autoRunFolderPath.trim()) {
			return this.fail(method, 'invalid', 'The Auto Run folder cannot be empty.');
		}
		if (runSettingsIn(patch).length > 0) {
			// An older host drops these and answers that it applied them.
			const capabilities = await this.hostCapabilities(method);
			if (!capabilities.ok) return capabilities;
			if (!capabilities.value.includes('agent-run-settings')) {
				return this.fail(method, 'unsupported', AGENT_RUN_SETTINGS_UNSUPPORTED);
			}
		}

		const applied: AgentPatchField[] = [];
		const config = buildAgentConfigPatch(patch);
		// cwd first: the field the host refuses most (a live process, an unvalidated SSH path).
		// Provider swap runs before config fields so a model/path lands on the new provider's slot.
		const steps: Array<{
			message: Record<string, unknown>;
			replyType: string;
			fields: AgentPatchField[];
			stateRefusal?: boolean;
			captureNotices?: boolean;
		}> = [];
		if (patch.cwd !== undefined) {
			steps.push({
				message: { type: 'update_session_cwd', sessionId: agentId, newCwd: patch.cwd },
				replyType: 'update_session_cwd_result',
				fields: ['cwd'],
				stateRefusal: true,
			});
		}
		if (patch.ssh !== undefined) {
			steps.push({
				message: { type: 'update_session_ssh', sessionId: agentId, sshPatch: patch.ssh },
				replyType: 'update_session_ssh_result',
				fields: ['ssh'],
				stateRefusal: true,
			});
		}
		if (
			patch.provider !== undefined &&
			patch.provider !== this.mirror.getAgent(agentId)?.toolType
		) {
			steps.push({
				message: {
					type: 'update_session_config',
					sessionId: agentId,
					configPatch: { toolType: patch.provider },
				},
				replyType: 'update_session_config_result',
				fields: ['provider'],
				captureNotices: true,
			});
		}
		if (config.fields.length > 0) {
			steps.push({
				message: { type: 'update_session_config', sessionId: agentId, configPatch: config.patch },
				replyType: 'update_session_config_result',
				fields: config.fields,
			});
		}
		if (patch.name !== undefined) {
			steps.push({
				message: { type: 'rename_session', sessionId: agentId, newName: patch.name.trim() },
				replyType: 'rename_session_result',
				fields: ['name'],
			});
		}
		if (patch.groupId !== undefined) {
			steps.push({
				message: { type: 'move_session_to_group', sessionId: agentId, groupId: patch.groupId },
				replyType: 'move_session_to_group_result',
				fields: ['groupId'],
			});
		}
		if (patch.autoRunFolderPath !== undefined) {
			steps.push({
				message: {
					type: 'set_auto_run_folder',
					sessionId: agentId,
					folderPath: patch.autoRunFolderPath,
				},
				replyType: 'set_auto_run_folder_result',
				fields: ['autoRunFolderPath'],
			});
		}

		let notices: string[] | undefined;
		for (const step of steps) {
			const res = await this.sendChecked(
				method,
				step.message,
				step.replyType,
				undefined,
				step.stateRefusal ? { stateRefusal: true } : {}
			);
			if (!res.ok) {
				return {
					ok: false,
					error: {
						...res.error,
						...(applied.length > 0 ? { appliedFields: [...applied] } : {}),
					},
				};
			}
			applied.push(...step.fields);
			if (step.captureNotices && Array.isArray(res.value.notices)) {
				const lines = res.value.notices.filter((line): line is string => typeof line === 'string');
				if (lines.length > 0) notices = lines;
			}
		}

		// Config fields are in no push (G2): one full read refreshes the mirror.
		await this.refreshAgents();
		return ok({ applied, ...(notices ? { notices } : {}) });
	}

	// =======================================================================
	// Groups
	// =======================================================================

	private async groupsCreate(input: GroupCreateInput): Promise<ClientResult<{ groupId: string }>> {
		const name = input.name?.trim();
		if (!name) return this.fail('groups.create', 'invalid', 'The group needs a name.');
		const appearance = validateGroupAppearance({ emoji: input.emoji });
		if (!appearance.ok) return this.fail('groups.create', 'invalid', appearance.error);
		const message: Record<string, unknown> = { type: 'create_group', name };
		if (appearance.value.emoji) message.emoji = appearance.value.emoji;
		if (input.parentGroupId) message.parentGroupId = input.parentGroupId;

		const checked = await this.sendChecked('groups.create', message, 'create_group_result');
		if (!checked.ok) return checked;
		const groupId = asString(checked.value.groupId);
		if (!groupId)
			return this.fail('groups.create', 'failed', 'The desktop did not report the new group.');
		await this.refreshGroups();
		return ok({ groupId });
	}

	private async groupsRename(groupId: string, name: string): Promise<ClientResult<void>> {
		const trimmed = name?.trim();
		if (!trimmed) return this.fail('groups.rename', 'invalid', 'The name cannot be empty.');
		return this.sendCheckedVoid(
			'groups.rename',
			{ type: 'rename_group', groupId, name: trimmed },
			'rename_group_result',
			() => this.refreshGroups()
		);
	}

	private groupsRemove(groupId: string): Promise<ClientResult<void>> {
		return this.sendCheckedVoid(
			'groups.remove',
			{ type: 'delete_group', groupId },
			'delete_group_result',
			async () => {
				await this.refreshGroups();
				await this.refreshAgents();
			}
		);
	}

	private groupsMoveAgent(agentId: string, groupId: string | null): Promise<ClientResult<void>> {
		return this.sendCheckedVoid(
			'groups.moveAgent',
			{ type: 'move_session_to_group', sessionId: agentId, groupId },
			'move_session_to_group_result',
			() => {
				const agent = this.mirror.getAgent(agentId);
				if (!agent) return;
				const next = { ...agent } as AgentRecord;
				if (groupId === null) delete next.groupId;
				else next.groupId = groupId;
				this.emitAll(this.mirror.upsert(next));
			}
		);
	}

	// =======================================================================
	// Tabs
	// =======================================================================

	private async tabsCreate(
		agentId: string,
		opts?: { tabId?: string }
	): Promise<ClientResult<{ tabId: string }>> {
		const requested = readRequestedTabId(opts?.tabId);
		const checked = await this.sendChecked(
			'tabs.create',
			{
				type: 'new_tab',
				sessionId: agentId,
				background: true,
				...(requested ? { tabId: requested } : {}),
			},
			'new_tab_result'
		);
		if (!checked.ok) return checked;
		const tabId = asString(checked.value.tabId);
		if (!tabId)
			return this.fail('tabs.create', 'failed', 'The desktop did not report the new tab.');
		// The reply names the tab but carries no record: one read fetches it.
		await this.refreshAgents();
		return ok({ tabId });
	}

	private tabsRename(agentId: string, tabId: string, name: string): Promise<ClientResult<void>> {
		// Silence (the renderer did not confirm in time) reads as `timeout`; the rename may still land.
		return this.sendCheckedVoid(
			'tabs.rename',
			{ type: 'rename_tab', sessionId: agentId, tabId, newName: name },
			'rename_tab_result',
			() => this.emitAll(this.mirror.patchTab(agentId, tabId, { name: name === '' ? null : name }))
		);
	}

	private tabsClose(agentId: string, tabId: string): Promise<ClientResult<void>> {
		return this.sendCheckedVoid(
			'tabs.close',
			{ type: 'close_tab', sessionId: agentId, tabId },
			'close_tab_result',
			() => this.emitAll(this.mirror.dropTab(agentId, tabId))
		);
	}

	private tabsStar(agentId: string, tabId: string, starred: boolean): Promise<ClientResult<void>> {
		return this.sendCheckedVoid(
			'tabs.star',
			{ type: 'star_tab', sessionId: agentId, tabId, starred },
			'star_tab_result',
			() => this.emitAll(this.mirror.patchTab(agentId, tabId, { starred }))
		);
	}

	/**
	 * A desktop answers in the renderer that owns the agent, a headless host itself; both remove
	 * the turn from the provider session first, so the reply can take a while on a long transcript.
	 * The tab record that names the removed ids arrives as the host's own agent update.
	 */
	private tabsDeleteMessage(
		agentId: string,
		tabId: string,
		messageId: string
	): Promise<ClientResult<{ removedIds: string[] }>> {
		return this.sendChecked(
			'tabs.deleteMessage',
			{ type: MESSAGE_DELETE_COMMAND, sessionId: agentId, tabId, messageId },
			MESSAGE_DELETE_RESULT,
			(reply) => ok({ removedIds: readDeletedEntryIds(reply.removedIds) }),
			{ timeoutMs: MESSAGE_DELETE_REPLY_MS }
		);
	}

	private async tabsShellCommand(
		agentId: string,
		request: Omit<ChatShellCommandRequest, 'sessionId'>
	): Promise<ClientResult<ChatShellRun>> {
		const method: ClientMethod = 'tabs.shellCommand';
		// An older desktop knows the message but not the run's id: a lost answer would then leave a
		// command nobody could name, so nothing is sent.
		const capabilities = await this.hostCapabilities(method);
		if (!capabilities.ok) return capabilities;
		if (!capabilities.value.includes('shell-command')) {
			return this.fail(method, 'unsupported', SHELL_COMMAND_UNSUPPORTED);
		}
		const sent = await this.send(
			method,
			{ type: 'chat_shell_command', ...request, sessionId: agentId },
			'chat_shell_command_result'
		);
		if (!sent.ok) return sent;
		const run = parseChatShellRun(sent.value.run);
		if (sent.value.success === true && run) return ok(run);
		return this.fail(
			method,
			SHELL_FAILURE_CODES[sent.value.code as ChatShellErrorCode] ?? 'failed',
			asString(sent.value.error) ?? 'The host did not say what became of the command.'
		);
	}

	private async tabsUpdate(
		agentId: string,
		tabId: string,
		patch: TabPatch
	): Promise<ClientResult<void>> {
		const tabPatch = buildTabConfigPatch(patch);
		if (Object.keys(tabPatch).length === 0) return ok(undefined);
		if (patch.pinnedMessages !== undefined) {
			// An older host drops the field, or refuses the patch as empty: said here in one code.
			const capabilities = await this.hostCapabilities('tabs.update');
			if (!capabilities.ok) return capabilities;
			if (!capabilities.value.includes('message-pins')) {
				return this.fail('tabs.update', 'unsupported', 'This host does not keep pinned messages.');
			}
		}

		return this.sendCheckedVoid(
			'tabs.update',
			{ type: 'update_session_config', sessionId: agentId, configPatch: { tabId, ...tabPatch } },
			'update_session_config_result',
			() => {
				const record: Record<string, unknown> = {};
				for (const [key, value] of Object.entries(tabPatch))
					record[key] = value === null ? undefined : value;
				this.emitAll(this.mirror.patchTab(agentId, tabId, record as Partial<AITabRecord>));
			}
		);
	}

	private async tabsTranscript(
		agentId: string,
		tabId: string,
		options: TranscriptOptions = {}
	): Promise<ClientResult<LogEntryRecord[]>> {
		const read = await this.invoke<{ logs?: unknown[] }>(
			'tabs.transcript',
			'sessions:getDeferredContent',
			[agentId, tabId, false],
			options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}
		);
		if (!read.ok) return read;
		return ok(sliceTranscript(transcriptOf({ id: tabId, logs: read.value?.logs ?? [] }), options));
	}

	// =======================================================================
	// Turns
	// =======================================================================

	private async turnsSend(
		agentId: string,
		tabId: string,
		input: TurnInput
	): Promise<ClientResult<TurnSendReceipt>> {
		const hasImages = Boolean(input.images && input.images.length > 0);
		if (!input.text?.trim() && !hasImages) {
			return this.fail('turns.send', 'invalid', 'There is nothing to send.');
		}
		const dispatchId = input.dispatchId ?? generateUUID();
		const message: Record<string, unknown> = {
			dispatchId,
			type: 'enqueue_command',
			sessionId: agentId,
			tabId,
			command: input.text,
			inputMode: 'ai',
			background: true,
		};
		if (hasImages) message.images = input.images;
		const originHost = normalizeOriginHost(input.originHost);
		if (originHost) message.originHost = originHost;
		const turnOverrides = normalizeTurnOverrides(input.overrides);
		if (turnOverrides) message.turnOverrides = turnOverrides;
		if (turnOverrides?.autoDrive) {
			// Unmarked, the message would read as the person's, and nothing would count how many Auto
			// Drive sent in a row.
			const capabilities = await this.hostCapabilities('turns.send');
			if (!capabilities.ok) return capabilities;
			if (!capabilities.value.includes('auto-drive-mark')) {
				return this.fail(
					'turns.send',
					'unsupported',
					'This host runs an older Maestro that cannot mark an Auto Drive message. Update Maestro there to use Auto Drive with its agents.'
				);
			}
		}
		// A message over the client protocol is a hosted agent's turn: a desktop host runs it with
		// `MAESTRO_HOSTED_TURN`, as `maestro-cli host` runs every turn.
		message.hostedTurn = true;
		if (input.held === true) message.held = true;
		if (input.automated === true) message.automated = true;
		if (input.consultChain) message.consultChain = input.consultChain;
		if (input.agentContext || input.agentNotes) {
			// A host too old to take the two fields would drop them, and the turn would answer
			// without a consult's replies. It gets them in the message instead, as an SSH turn's
			// prompt is built on this side (its transcript then shows them in the bubble).
			const applies = await this.hostAppliesAgentText();
			if (!applies.ok) return applies;
			if (applies.value) {
				if (input.agentContext) message.agentContext = input.agentContext;
				if (input.agentNotes) message.agentNotes = input.agentNotes;
			} else {
				message.command = withTurnAgentText(input.text, input);
			}
		}
		const entryId = readTurnEntryId(input.entryId);
		if (entryId) message.entryId = entryId;
		if (typeof input.expectedLastMessageId === 'string' && input.expectedLastMessageId) {
			message.expectedLastMessageId = input.expectedLastMessageId;
		}

		const turnEndSeqAtSend = this.turnEndSeq;
		const sent = await this.send('turns.send', message, 'enqueue_command_result', {
			timeoutMs: Math.max(this.requestTimeoutMs, TURN_SEND_TIMEOUT_MS),
		});
		if (!sent.ok)
			return {
				ok: false,
				error: {
					...sent.error,
					dispatchId,
					...(['timeout', 'host-lost'].includes(sent.error.code) ? { unknown: true } : {}),
				},
			};
		const admission = sent.value.admission as PianolaDispatchReceipt | undefined;
		if (sent.value.unknown === true || admission?.outcome === 'unknown')
			return {
				ok: false,
				error: {
					code: 'failed',
					method: 'turns.send',
					dispatchId,
					admission,
					unknown: true,
					message: 'The Maestro desktop could not confirm that it took the message.',
				},
			};
		const checked = this.checkResult('turns.send', sent.value);
		if (!checked.ok)
			return {
				ok: false,
				error: { ...checked.error, dispatchId, ...(admission ? { admission } : {}) },
			};
		const reply = sent.value;
		if (reply.queued === true) {
			const queueLength = typeof reply.queueLength === 'number' ? reply.queueLength : 1;
			return ok({
				status: 'queued',
				...(typeof reply.dispatchId === 'string' ? { dispatchId: reply.dispatchId } : {}),
				...(admission ? { admission } : {}),
				...(typeof reply.durable === 'boolean' ? { durable: reply.durable } : {}),
				itemId: asString(reply.itemId) ?? '',
				position: typeof reply.queuePosition === 'number' ? reply.queuePosition : queueLength,
				queueLength,
			});
		}
		// One of Maestro's own commands: the host ran it, and no turn will end, so none begins here.
		if (reply.ran === true) return ok({ status: 'ran' });
		// The host's own retry holds the message it named (`TurnSendReceipt` `retrying`): nothing
		// began. Checked first: the host also says `answered` for a client too old to know it.
		if (reply.retrying === true) return ok({ status: 'retrying' });
		// The message it named already ran on the host (`TurnSendReceipt` `answered`): nothing began.
		if (reply.answered === true) return ok({ status: 'answered' });
		// A short turn can exit before its admission reply lands. Starting it again here would
		// leave the tab busy with no exit to come, and `withRunningTurns()` keeps re-marking it.
		const startedTabId = asString(reply.tabId) ?? tabId;
		const lastEnd = this.turnEndSeqByKey.get(this.turnKey(agentId, startedTabId)) ?? 0;
		if (lastEnd <= turnEndSeqAtSend) this.beginTurn(agentId, startedTabId);
		return ok({ status: 'started' });
	}

	private async turnsInterrupt(
		agentId: string,
		tabId: string
	): Promise<ClientResult<{ stopped: boolean; stoppedItemIds?: string[] }>> {
		const gate = this.requireConnected('turns.interrupt');
		if (gate) return gate;
		const state = this.turnStates.get(this.turnKey(agentId, tabId));
		const previous = state?.interruptRequested ?? false;
		// Record the request BEFORE asking: the exit can arrive ahead of the reply.
		if (state?.running) state.interruptRequested = true;

		// A desktop host runs its own Stop (`interruptTurn()`, as `maestro-cli interrupt` does), which
		// names the queue item whose turn it ended: its queue frames trail its writes, so only this
		// answer says which waiting message was the stopped turn (M27). A host that cannot (headless,
		// which has no `interrupt_turn`, or one too old) takes the process signal below.
		if (this.hostInfo?.kind === 'desktop') {
			const named = await this.send(
				'turns.interrupt',
				{ type: 'interrupt_turn', sessionId: agentId, tabId },
				'interrupt_turn_result',
				{ timeoutMs: INTERRUPT_TURN_REPLY_TIMEOUT_MS }
			);
			if (named.ok && named.value.success === true) {
				const stopped =
					Array.isArray(named.value.stoppedTabIds) && named.value.stoppedTabIds.includes(tabId);
				if (!stopped && state) state.interruptRequested = previous;
				const stoppedItemIds = parseStoppedItemIds(named.value.stoppedItemIds);
				return ok({ stopped, ...(stoppedItemIds ? { stoppedItemIds } : {}) });
			}
			// The process signal only where the host's own Stop sent none: a host without it, or a
			// desktop with no window that owns the agent. Any other failure may come after the host
			// stopped the turn and started the next one on this tab, which a signal to the tab's
			// process would then stop (CodeRabbit on #2160): that failure is the answer.
			const code = named.ok ? asString(named.value.code) : undefined;
			const signalSent = named.ok
				? code !== 'RENDERER_UNAVAILABLE'
				: named.error.code !== 'unsupported';
			if (signalSent) {
				if (state) state.interruptRequested = previous;
				if (!named.ok) return named;
				if (code === 'AGENT_NOT_FOUND' || code === 'TAB_NOT_FOUND') return ok({ stopped: false });
				return this.fail(
					'turns.interrupt',
					'failed',
					asString(named.value.error) ?? 'The Maestro desktop could not stop the turn.'
				);
			}
		}

		let stopped = false;
		const first = await this.invoke<boolean>('turns.interrupt', 'process:interrupt', [
			`${agentId}-ai-${tabId}`,
		]);
		if (!first.ok) {
			if (state) state.interruptRequested = previous;
			return first;
		}
		stopped = first.value === true;
		if (!stopped && this.mirror.resolveActiveTabId(agentId) === tabId) {
			const legacy = await this.invoke<boolean>('turns.interrupt', 'process:interrupt', [
				`${agentId}-ai`,
			]);
			if (legacy.ok) stopped = legacy.value === true;
		}
		if (!stopped && state) state.interruptRequested = previous;
		return ok({ stopped });
	}

	/**
	 * Whether the host puts a turn's `agentContext` and `agentNotes` into the prompt. A host that
	 * echoes `host_capabilities` (an older build) does not; a failed ask is not remembered.
	 */
	private async hostAppliesAgentText(): Promise<ClientResult<boolean>> {
		const capabilities = await this.hostCapabilities('turns.send');
		return capabilities.ok ? ok(capabilities.value.includes('turn-agent-text')) : capabilities;
	}

	/**
	 * What the attached host does beyond the base protocol. A host that echoes `host_capabilities`
	 * (an older build) has none; a failed ask is not remembered.
	 */
	private hostCapabilities(method: ClientMethod): Promise<ClientResult<HostCapability[]>> {
		if (!this.capabilitySupport) {
			const asked = this.send<Reply>(
				method,
				{ type: 'host_capabilities' },
				'host_capabilities_result'
			).then((reply): ClientResult<HostCapability[]> => {
				if (reply.ok) return ok(parseHostCapabilities(reply.value.capabilities));
				if (reply.error.code === 'unsupported') return ok([]);
				if (this.capabilitySupport === asked) this.capabilitySupport = undefined;
				return reply;
			});
			this.capabilitySupport = asked;
		}
		return this.capabilitySupport;
	}

	/**
	 * A desktop host's queue change (M28): applied over the list this client holds when that list is
	 * the one it changes (its `base`), and emitted as the whole list, as every host's frame is. Any
	 * other list (a frame missed, a socket new since) reads the queue whole instead, once, and that
	 * answer goes out as a whole read (no `namesExits`), so the mirror counts the gap and judges
	 * what waits by the tab, as after a reconnect. The changes that come while the read is out are
	 * kept and applied over its answer, from the `seq` it names on (CodeRabbit on #2162).
	 */
	private onQueueChanges(
		agentId: string,
		changes: QueueChanges,
		named: { namesExits?: true; exit?: QueueExit }
	): void {
		const waiting = this.queueGapReads.get(agentId);
		if (waiting) {
			if (waiting.later.length < MAX_QUEUE_CHANGES_WHILE_READING) {
				waiting.later.push({ changes, named });
			} else {
				waiting.overflowed = true;
			}
			return;
		}
		const held = this.heldQueues.get(agentId);
		// A change the list held already includes (a read answered at or past it): nothing to do.
		if (held && changes.seq <= held.seq) return;
		const items = held?.seq === changes.base ? applyQueueChanges(held.items, changes) : undefined;
		if (items) {
			this.heldQueues.set(agentId, { seq: changes.seq, items });
			this.emit({ type: 'queue.changed', agentId, items, ...named });
			return;
		}
		this.readQueueAfterGap(agentId, 1);
	}

	/**
	 * The whole read a change that did not fit asked for. A read sent after that change answers at
	 * or past it (the host takes its `queueSeq` as it starts the read, M29); every change sent
	 * while it was out chains from that `seq`, and is applied over the answer in order. When more
	 * changes came than are kept, the queue is read again once the replay is done (CodeRabbit on
	 * #2162), at most `MAX_QUEUE_GAP_READS` times in a row; past that the list is not held as
	 * current, so the next change reads it again.
	 */
	private readQueueAfterGap(agentId: string, attempt: number): void {
		this.heldQueues.delete(agentId);
		this.queueGapReads.set(agentId, { later: [], overflowed: false });
		const generation = this.queueGenerations.get(agentId) ?? 0;
		void this.queueList(agentId).then((read) => {
			// The agent was removed while the read was out: its answer is for an agent gone.
			if ((this.queueGenerations.get(agentId) ?? 0) !== generation) return;
			const { later, overflowed } = this.queueGapReads.get(agentId) ?? {
				later: [],
				overflowed: false,
			};
			this.queueGapReads.delete(agentId);
			// A failed read leaves the mirror as it was; the next change tries again.
			if (!read.ok) return;
			// The newest list this client holds: a queue read meanwhile may have been newer.
			this.emit({
				type: 'queue.changed',
				agentId,
				items: this.heldQueues.get(agentId)?.items ?? read.value,
			});
			// An answer with no `seq` (a host before M28 sends no changes) has nothing to chain from.
			if (!this.heldQueues.has(agentId)) return;
			for (const { changes, named } of later) this.onQueueChanges(agentId, changes, named);
			if (!overflowed || this.queueGapReads.has(agentId)) return;
			if (attempt < MAX_QUEUE_GAP_READS) this.readQueueAfterGap(agentId, attempt + 1);
			else this.heldQueues.delete(agentId);
		});
	}

	/**
	 * An agent the host no longer has: its mirror record, its held queue and any gap read go (M29),
	 * and a read still out for it is answered into nothing.
	 */
	private removeAgent(agentId: string): void {
		this.queueGenerations.set(agentId, (this.queueGenerations.get(agentId) ?? 0) + 1);
		this.heldQueues.delete(agentId);
		this.queueGapReads.delete(agentId);
		this.emitAll(this.mirror.remove(agentId));
	}

	private async queueListAll(): Promise<ClientResult<Record<string, QueuedTurn[]>>> {
		const generations = new Map<string, number>();
		for (const agent of this.mirror.listAgents()) {
			generations.set(agent.id, this.queueGenerations.get(agent.id) ?? 0);
		}
		return this.sendChecked(
			'turns.queue.listAll',
			{ type: 'list_queue', inlineImages: true },
			'list_queue_result',
			(reply) => {
				const queues = Array.isArray(reply.queues) ? reply.queues : [];
				const byAgent: Record<string, QueuedTurn[]> = {};
				const seenInQueues = new Set<string>();
				for (const entry of queues) {
					if (!isObject(entry)) continue;
					const agentId = asString(entry.sessionId);
					if (!agentId) continue;
					seenInQueues.add(agentId);
					const items = parseQueuedTurns(entry.items);
					byAgent[agentId] = items;
					const queueSeq = entry.queueSeq;
					const expectedGen = generations.get(agentId) ?? 0;
					const current = (this.queueGenerations.get(agentId) ?? 0) === expectedGen;
					if (current && Number.isSafeInteger(queueSeq) && (queueSeq as number) >= 0) {
						const held = this.heldQueues.get(agentId);
						if (!held || held.seq <= (queueSeq as number)) {
							this.heldQueues.set(agentId, { seq: queueSeq as number, items });
						}
					}
				}
				if (isObject(reply.queueSeqs)) {
					for (const [agentId, rawSeq] of Object.entries(reply.queueSeqs)) {
						if (seenInQueues.has(agentId)) continue;
						const expectedGen = generations.get(agentId) ?? 0;
						const current = (this.queueGenerations.get(agentId) ?? 0) === expectedGen;
						if (current && Number.isSafeInteger(rawSeq) && (rawSeq as number) >= 0) {
							const held = this.heldQueues.get(agentId);
							if (!held || held.seq <= (rawSeq as number)) {
								this.heldQueues.set(agentId, { seq: rawSeq as number, items: [] });
							}
						}
					}
				}
				return ok(byAgent);
			}
		);
	}

	private async queueList(agentId: string): Promise<ClientResult<QueuedTurn[]>> {
		const generation = this.queueGenerations.get(agentId) ?? 0;
		return this.sendChecked(
			'turns.queue.list',
			// The images ride along as data URLs, so a hosted card draws them as a local one does.
			{ type: 'list_queue', sessionId: agentId, inlineImages: true },
			'list_queue_result',
			(reply) => {
				const queues = Array.isArray(reply.queues) ? reply.queues : [];
				const mine = queues.find((queue) => isObject(queue) && queue.sessionId === agentId);
				const items = parseQueuedTurns(isObject(mine) ? mine.items : undefined);
				// A desktop host's answer says which changes frame it is at (M28): the next change applies
				// over it. A list a newer frame already gave is kept.
				const queueSeq = isObject(mine) ? mine.queueSeq : undefined;
				const current = (this.queueGenerations.get(agentId) ?? 0) === generation;
				if (current && Number.isSafeInteger(queueSeq) && (queueSeq as number) >= 0) {
					const held = this.heldQueues.get(agentId);
					if (!held || held.seq <= (queueSeq as number)) {
						this.heldQueues.set(agentId, { seq: queueSeq as number, items });
					}
				}
				return ok(items);
			}
		);
	}

	private queueRemove(
		agentId: string,
		itemId: string
	): Promise<ClientResult<{ removed: boolean }>> {
		return this.sendChecked(
			'turns.queue.remove',
			{ type: 'remove_queue_item', sessionId: agentId, itemId },
			'remove_queue_item_result',
			(reply) => ok({ removed: reply.removed === true })
		);
	}

	/**
	 * A desktop host answers History through its own IPC handlers (`history:*`, on the bridge's
	 * remote inventory since 1.1.1-RC); `get_history` and its edits are a headless host's messages
	 * only. The handlers take the agent id last, so they touch that agent's History alone.
	 */
	private desktopHost(): boolean {
		return this.hostInfo?.kind === 'desktop';
	}

	private async historyRemove(
		agentId: string,
		entryId: string
	): Promise<ClientResult<{ removed: boolean }>> {
		if (this.desktopHost()) {
			const removed = await this.invoke<unknown>('history.remove', 'history:delete', [
				entryId,
				agentId,
			]);
			return removed.ok ? ok({ removed: removed.value === true }) : removed;
		}
		return this.sendChecked(
			'history.remove',
			{ type: 'delete_history_entry', sessionId: agentId, entryId },
			'delete_history_entry_result',
			(reply) => ok({ removed: reply.removed === true })
		);
	}

	private async historyList(
		agentId: string,
		options: HistoryListOptions = {}
	): Promise<ClientResult<HistoryEntry[]>> {
		const wait = options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {};
		if (this.desktopHost()) {
			// The project folder lets the host merge the shared History other Maestros wrote there,
			// as the desktop's own History panel does for a local agent.
			const agent = this.mirror.getAgent(agentId);
			const projectPath = agent?.projectRoot || agent?.cwd || undefined;
			const read = await this.invoke<unknown>(
				'history.list',
				'history:getAll',
				[projectPath, agentId],
				wait
			);
			if (!read.ok) return read;
			const entries = historyEntriesFrom(read.value);
			return ok(options.limit !== undefined ? entries.slice(0, options.limit) : entries);
		}
		return this.sendChecked(
			'history.list',
			{
				type: 'get_history',
				sessionId: agentId,
				...(options.limit !== undefined ? { limit: options.limit } : {}),
			},
			'get_history_result',
			(reply) => ok(historyEntriesFrom(reply.entries)),
			wait
		);
	}

	/**
	 * Both host kinds answer it (a desktop and a headless host); an older host echoes it, which
	 * reads as `unsupported`. The numbers are parsed as untrusted input.
	 */
	private usageProjectTokens(
		projects: readonly ProjectTokenUsageProject[],
		options: { timeoutMs?: number } = {}
	): Promise<ClientResult<ProjectTokenUsage>> {
		const request = projectTokenUsageRequest(projects);
		return this.sendChecked(
			'usage.projectTokens',
			{ ...request },
			PROJECT_TOKEN_USAGE_REPLY,
			(reply) => {
				const usage = parseProjectTokenUsageReply(reply, request.projects);
				return usage
					? ok(usage)
					: this.fail('usage.projectTokens', 'failed', 'The host answered no token usage.');
			},
			options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}
		);
	}

	/** Read-only Federation Crew Mirror snapshot request (Floor #7, <= 256 KB, 5000ms default). */
	private async crewMirrorGetSnapshot(
		options: { maxTasks?: number; includeRoster?: boolean; timeoutMs?: number } = {}
	): Promise<ClientResult<{ supported: boolean; snapshot?: Record<string, unknown> }>> {
		const sent = await this.send(
			'crewMirror.getSnapshot',
			{
				type: CREW_MIRROR_REQUEST_TYPE,
				...(options.maxTasks !== undefined ? { maxTasks: options.maxTasks } : {}),
				...(options.includeRoster !== undefined ? { includeRoster: options.includeRoster } : {}),
			},
			CREW_MIRROR_RESULT_TYPE,
			{ timeoutMs: options.timeoutMs ?? 5000 }
		);
		if (!sent.ok) return sent;
		if (sent.value.supported === false) {
			return ok({ supported: false });
		}
		const checked = this.checkResult('crewMirror.getSnapshot', sent.value);
		if (!checked.ok) return checked;
		const snapshot =
			typeof sent.value.snapshot === 'object' &&
			sent.value.snapshot !== null &&
			!Array.isArray(sent.value.snapshot)
				? (sent.value.snapshot as Record<string, unknown>)
				: undefined;
		if (!snapshot) {
			return this.fail('crewMirror.getSnapshot', 'failed', 'The host answered no Crew snapshot.');
		}
		return ok({ supported: true, snapshot });
	}

	/** The message `maestro-cli queue hold` sends a desktop, which a headless host answers too. */
	private queueSetPaused(
		agentId: string,
		itemId: string,
		paused: boolean
	): Promise<ClientResult<{ found: boolean; paused: boolean }>> {
		return this.sendChecked(
			'turns.queue.setPaused',
			{ type: 'set_queue_item_paused', sessionId: agentId, itemId, paused },
			'set_queue_item_paused_result',
			(reply) =>
				ok({
					found: reply.found === true,
					paused: typeof reply.paused === 'boolean' ? reply.paused : paused,
				})
		);
	}

	/** The message `maestro-cli queue merge` sends a desktop, which a headless host answers too. */
	private queueMerge(
		agentId: string,
		itemId: string
	): Promise<ClientResult<{ merged: boolean; mergedIntoId?: string }>> {
		return this.sendChecked(
			'turns.queue.merge',
			{ type: 'merge_queue_item', sessionId: agentId, itemId },
			'merge_queue_item_result',
			(reply) => {
				const mergedIntoId = reply.mergedIntoId;
				return ok(
					reply.merged === true && typeof mergedIntoId === 'string' && mergedIntoId
						? { merged: true, mergedIntoId }
						: { merged: false }
				);
			}
		);
	}

	/**
	 * The message `maestro-cli queue steer` sends a desktop: its renderer runs the steer and answers
	 * with the outcome. Waits as long as the CLI does, because the host waits on the agent's socket.
	 */
	private queueSteer(agentId: string, itemId: string): Promise<ClientResult<QueueSteerResult>> {
		const method: ClientMethod = 'turns.queue.steer';
		return this.sendChecked(
			method,
			{ type: 'steer_queue_item', sessionId: agentId, itemId },
			'steer_queue_item_result',
			(reply) => {
				const result = parseQueueSteerResult(reply.result);
				return result
					? ok(result)
					: this.fail(method, 'invalid', 'The host answered the steer with no outcome.');
			},
			{ timeoutMs: QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS }
		);
	}

	/** The message `maestro-cli queue edit` sends a desktop, which a headless host answers too. */
	private queueEdit(
		agentId: string,
		itemId: string,
		edit: QueuedTurnEdit
	): Promise<ClientResult<{ found: boolean }>> {
		return this.sendChecked(
			'turns.queue.edit',
			{
				type: 'edit_queue_item',
				sessionId: agentId,
				itemId,
				text: edit.text,
				...(edit.turnSettings ? { turnSettings: edit.turnSettings } : {}),
				...(edit.images ? { images: edit.images } : {}),
			},
			'edit_queue_item_result',
			(reply) => ok({ found: reply.found === true })
		);
	}

	/** The message `maestro-cli queue move` sends a desktop, which a headless host answers too. */
	private queueMove(
		agentId: string,
		itemId: string,
		toIndex: number,
		tabId?: string
	): Promise<ClientResult<{ moved: boolean }>> {
		return this.sendChecked(
			'turns.queue.move',
			{
				type: 'move_queue_item',
				sessionId: agentId,
				itemId,
				toIndex,
				...(tabId ? { tabId } : {}),
			},
			'move_queue_item_result',
			(reply) => ok({ moved: reply.moved === true })
		);
	}

	/** The message `maestro-cli queue send-now` sends a desktop, which a headless host answers too. */
	private queueSendNow(agentId: string, itemId: string): Promise<ClientResult<{ sent: boolean }>> {
		return this.sendChecked(
			'turns.queue.sendNow',
			{ type: 'send_queue_item_now', sessionId: agentId, itemId },
			'send_queue_item_now_result',
			(reply) => ok({ sent: reply.sent === true })
		);
	}

	// =======================================================================
	// Auto Run
	// =======================================================================

	/** The checks every launch makes before a message is sent: attached, and the agent exists. */
	private autoRunTarget(method: ClientMethod, agentId: string): ClientResult<never> | undefined {
		const gate = this.requireConnected(method);
		if (gate) return gate;
		if (!this.mirror.getAgent(agentId))
			return this.fail(method, 'not-found', `No agent ${agentId}`);
		return undefined;
	}

	private async autoRunLaunch(
		agentId: string,
		input: AutoRunLaunchInput
	): Promise<ClientResult<void>> {
		const method: ClientMethod = 'autoRun.launch';
		const refused = this.autoRunTarget(method, agentId);
		if (refused) return refused;
		const checked = validateAutoRunLaunch(input);
		if (!checked.ok) return this.fail(method, 'invalid', checked.reason);
		const {
			documents,
			loop,
			maxLoops,
			model,
			effort,
			prompt,
			ignoreModelHints,
			taskSelectionMode,
			runOn,
		} = checked.value;
		return this.sendCheckedVoid(
			method,
			{
				type: 'configure_auto_run',
				sessionId: agentId,
				launch: true,
				// Absolute paths: the desktop works out each name under the agent's Auto Run folder.
				documents: documents.map((document) => ({
					filename: document.file,
					...(document.resetOnCompletion ? { resetOnCompletion: true } : {}),
				})),
				...(loop ? { loopEnabled: true } : {}),
				...(loop && typeof maxLoops === 'number' ? { maxLoops } : {}),
				...(model ? { model } : {}),
				...(effort ? { effort } : {}),
				// Under the names `maestro-cli auto-run` sends them and both hosts read them.
				...(prompt ? { prompt } : {}),
				...(ignoreModelHints ? { ignoreModelHints: true } : {}),
				...(runOn ? { runOn } : {}),
				...(taskSelectionMode ? { taskSelectionMode } : {}),
				...autoResumeFields(checked.value),
			},
			'configure_auto_run_result',
			undefined,
			{ stateRefusal: true }
		);
	}

	private async autoRunLaunchGoal(
		agentId: string,
		input: GoalRunLaunchInput
	): Promise<ClientResult<{ tabId?: string }>> {
		const method: ClientMethod = 'autoRun.launchGoal';
		const refused = this.autoRunTarget(method, agentId);
		if (refused) return refused;
		const checked = validateGoalRunLaunch(input);
		if (!checked.ok) return this.fail(method, 'invalid', checked.reason);
		const { goal, exitCriteria, verifyCommand, maxIterations, persistHours, model, effort, runOn } =
			checked.value;
		// An older host would drop the command and report work nobody checked as done.
		if (verifyCommand) {
			const capabilities = await this.hostCapabilities(method);
			if (!capabilities.ok) return capabilities;
			if (!capabilities.value.includes('goal-verify')) {
				return this.fail(
					method,
					'unsupported',
					'The host does not support a verify command, so nothing would check the result. Update Maestro there, or remove the command.'
				);
			}
		}
		return this.sendChecked(
			method,
			{
				type: 'launch_goal_run',
				sessionId: agentId,
				goal,
				...(exitCriteria ? { exitCriteria } : {}),
				...(verifyCommand ? { verifyCommand } : {}),
				...(maxIterations !== undefined ? { maxIterations } : {}),
				...(typeof persistHours === 'number' ? { persistHours } : {}),
				...(model ? { model } : {}),
				...(effort ? { effort } : {}),
				...(runOn ? { runOn } : {}),
			},
			'launch_goal_run_result',
			(reply) => {
				const tabId = asString(reply.tabId);
				return ok(tabId ? { tabId } : {});
			},
			{ stateRefusal: true }
		);
	}

	/** Stop, resume, skip, and abort differ only in the message: each answers on delivery (G7). */
	private autoRunControl(
		method: ClientMethod,
		agentId: string,
		type: string,
		replyType: string
	): Promise<ClientResult<void>> {
		return this.sendCheckedVoid(method, { type, sessionId: agentId }, replyType, undefined, {
			stateRefusal: true,
		});
	}

	/**
	 * The message `maestro-cli steer-auto-run` sends a desktop, which a headless host answers too.
	 * A refusal (no run, the cap, a note already taken) is the host's answer, not a failure.
	 */
	private async autoRunSteer(
		agentId: string,
		input: SteeringCommandInput
	): Promise<ClientResult<SteeringCommandResult>> {
		const method: ClientMethod = 'autoRun.steer';
		const gate = this.requireConnected(method);
		if (gate) return gate;
		const sent = await this.send(
			method,
			{
				type: 'auto_run_steering_command',
				sessionId: agentId,
				action: input.action,
				...(input.text !== undefined ? { text: input.text } : {}),
				...(input.noteId !== undefined ? { noteId: input.noteId } : {}),
				...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
			},
			'auto_run_steering_command_result'
		);
		if (!sent.ok) return sent;
		return ok(normalizeSteeringCommandResult(sent.value));
	}

	// =======================================================================
	// Group chats
	// =======================================================================

	private async groupChatsList(): Promise<ClientResult<GroupChatRecord[]>> {
		const method: ClientMethod = 'groupChats.list';
		const sent = await this.send(method, { type: 'get_group_chats' }, 'group_chats_list');
		if (!sent.ok) return sent;
		const chats = Array.isArray(sent.value.chats)
			? sent.value.chats
					.map(parseGroupChatRecord)
					.filter((chat): chat is GroupChatRecord => chat !== undefined)
			: [];
		for (const chat of chats) this.knownGroupChats.add(chat.id);
		return ok(chats);
	}

	private async groupChatsGet(chatId: string): Promise<ClientResult<GroupChatRecord>> {
		const method: ClientMethod = 'groupChats.get';
		const sent = await this.send(
			method,
			{ type: 'get_group_chat_state', chatId },
			'group_chat_state'
		);
		if (!sent.ok) return sent;
		const chat = parseGroupChatRecord(sent.value.state);
		if (!chat) return this.fail(method, 'not-found', `No group chat ${chatId}`);
		this.knownGroupChats.add(chat.id);
		return ok(chat);
	}

	private async groupChatsCreate(
		input: GroupChatCreateInput
	): Promise<ClientResult<{ chatId: string }>> {
		const method: ClientMethod = 'groupChats.create';
		const gate = this.requireConnected(method);
		if (gate) return gate;
		const checked = validateGroupChatCreate(input);
		if (!checked.ok) return this.fail(method, 'invalid', checked.reason);
		const { name, participantIds, message } = checked.value;
		const missing = participantIds.find((id) => !this.mirror.getAgent(id));
		if (missing) return this.fail(method, 'not-found', `No agent ${missing}`);
		// The host moderates with a provider, so the moderator agent is read down to its provider.
		const moderator = input.moderatorAgentId
			? this.mirror.getAgent(input.moderatorAgentId)
			: undefined;
		if (input.moderatorAgentId && !moderator) {
			return this.fail(method, 'not-found', `No agent ${input.moderatorAgentId}`);
		}
		// The chat can exist when only its opening message failed; the host's text says so.
		return this.sendChecked(
			method,
			{
				type: 'start_group_chat',
				topic: name,
				participantIds,
				...(moderator?.toolType ? { moderatorAgentId: moderator.toolType } : {}),
				...(message ? { message } : {}),
			},
			'start_group_chat_result',
			(reply) => {
				const chatId = asString(reply.chatId);
				if (!chatId) return this.fail(method, 'failed', 'The desktop did not report the new chat.');
				this.knownGroupChats.add(chatId);
				return ok({ chatId });
			}
		);
	}

	private async groupChatsSend(chatId: string, message: string): Promise<ClientResult<void>> {
		const method: ClientMethod = 'groupChats.send';
		const gate = this.requireConnected(method);
		if (gate) return gate;
		if (!message.trim()) return this.fail(method, 'invalid', 'The message is empty.');
		const sent = await this.send(
			method,
			{ type: 'send_group_chat_message', chatId, message },
			'send_group_chat_message_result'
		);
		if (!sent.ok) return sent;
		if (sent.value.success === true) return ok(undefined);
		// The host answers a bare false for a chat that is busy and for one that is gone.
		return this.fail(
			method,
			'rejected',
			'The desktop did not take the message: the chat is still working, or it no longer exists.'
		);
	}

	/** `steer_group_chat`, which the desktop and a headless host both answer. */
	private async groupChatsSteer(
		chatId: string,
		request: GroupChatSteerRequest
	): Promise<ClientResult<GroupChatSteerResult>> {
		const method: ClientMethod = 'groupChats.steer';
		const sent = await this.send(
			method,
			{
				type: 'steer_group_chat',
				chatId,
				...(request.itemId ? { itemId: request.itemId } : { message: request.message ?? '' }),
				...(request.readOnly === true ? { readOnly: true } : {}),
			},
			'steer_group_chat_result',
			{ timeoutMs: QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS }
		);
		if (!sent.ok) return sent;
		const result = parseGroupChatSteerResult((sent.value as Reply & { result?: unknown }).result);
		if (result) return ok(result);
		return this.fail(
			method,
			'rejected',
			asString(sent.value.error) ?? 'The host answered the steer with no outcome.'
		);
	}

	private groupChatsStop(chatId: string): Promise<ClientResult<void>> {
		return this.sendCheckedVoid(
			'groupChats.stop',
			{ type: 'stop_group_chat', chatId },
			'stop_group_chat_result'
		);
	}

	private async groupChatsWorkflow(
		chatId: string,
		action: GroupChatWorkflowAction,
		edit?: unknown
	): Promise<ClientResult<GroupChatWorkflowRun | null>> {
		const method: ClientMethod = 'groupChats.workflow';
		const sent = await this.send(
			method,
			{ type: 'group_chat_workflow', chatId, action, ...(edit === undefined ? {} : { edit }) },
			'group_chat_workflow_result'
		);
		if (!sent.ok) return sent;
		const reply = sent.value as Reply & { run?: GroupChatWorkflowRun | null };
		if (reply.success === true) return ok(reply.run ?? null);
		return this.fail(
			method,
			'rejected',
			asString(reply.error) ?? 'The workflow action was refused.'
		);
	}

	/** The host has no message for these two (gap G15), so they ride the IPC handlers the desktop's own UI calls. */
	private async groupChatsRename(chatId: string, name: string): Promise<ClientResult<void>> {
		const method: ClientMethod = 'groupChats.rename';
		const trimmed = name.trim();
		if (!trimmed) return this.fail(method, 'invalid', 'The name cannot be empty.');
		if (trimmed.length > MAX_CHAT_NAME_LENGTH) {
			return this.fail(method, 'invalid', `Names are at most ${MAX_CHAT_NAME_LENGTH} characters.`);
		}
		const done = await this.invoke<unknown>(method, 'groupChat:rename', [chatId, trimmed]);
		return done.ok ? ok(undefined) : done;
	}

	private async groupChatsRemove(chatId: string): Promise<ClientResult<void>> {
		const done = await this.invoke<unknown>('groupChats.remove', 'groupChat:delete', [chatId]);
		if (!done.ok) return done;
		this.knownGroupChats.delete(chatId);
		return ok(undefined);
	}

	// =======================================================================
	// Consults
	// =======================================================================

	private async consultsAsk(input: ConsultAskInput): Promise<ClientResult<ConsultAnswer>> {
		const method: ClientMethod = 'consults.ask';
		const gate = this.requireConnected(method);
		if (gate) return gate;
		if (!input.question.trim()) return this.fail(method, 'invalid', 'The question is empty.');
		if (input.fromAgentId && input.fromAgentId === input.targetAgentId) {
			return this.fail(method, 'invalid', 'An agent cannot consult itself.');
		}
		if (input.agentRun) {
			// An older host drops the field and would answer a read-only consult: ask it nothing.
			const capabilities = await this.hostCapabilities(method);
			if (!capabilities.ok) return capabilities;
			if (!capabilities.value.includes('agent-run')) {
				return this.fail(
					method,
					'unsupported',
					'This host is too old to run a turn for another machine. Update Maestro on it.'
				);
			}
			if (input.agentRun.images?.length && !capabilities.value.includes('agent-run-images')) {
				return this.fail(
					method,
					'unsupported',
					'This host is too old to take images with this turn. Update Maestro on it, or send the message without them.'
				);
			}
			if (input.agentRun.shell && !capabilities.value.includes('shell-command')) {
				return this.fail(method, 'unsupported', SHELL_COMMAND_UNSUPPORTED);
			}
			if (input.agentRun.shell?.goalVerify && !capabilities.value.includes('goal-verify')) {
				return this.fail(
					method,
					'unsupported',
					'This host is too old to run a verify command. Update Maestro on it.'
				);
			}
		}
		const timeoutMs = input.agentRun
			? clampAgentRunTimeout(input.timeoutMs, input.agentRun.shell !== undefined)
			: Math.min(
					Math.max(input.timeoutMs ?? DEFAULT_CONSULT_TIMEOUT_MS, MIN_CONSULT_TIMEOUT_MS),
					MAX_CONSULT_TIMEOUT_MS
				);
		const sent = await this.send(
			method,
			{
				type: 'cross_agent_ask',
				...(input.consultChain ? { consultChain: input.consultChain } : {}),
				sessionId: input.targetAgentId,
				question: input.question,
				...(input.fromAgentId ? { fromSessionId: input.fromAgentId } : {}),
				...(input.fromTabId ? { fromTabId: input.fromTabId } : {}),
				withContext: input.withContext === true,
				...(input.transcript ? { transcript: input.transcript } : {}),
				...(input.fromAgentName ? { fromAgentName: input.fromAgentName } : {}),
				...(input.askerKey ? { askerKey: input.askerKey } : {}),
				timeoutMs,
				...(input.handoffAnswer !== undefined ? { handoffAnswer: input.handoffAnswer } : {}),
				...(input.sideQuestion === true ? { sideQuestion: true } : {}),
				...(input.targetTabId ? { targetTabId: input.targetTabId } : {}),
				...(input.agentRun ? { agentRun: input.agentRun } : {}),
			},
			'cross_agent_ask_result',
			{ timeoutMs: timeoutMs + CONSULT_WAIT_GRACE_MS }
		);
		if (!sent.ok) return sent;
		const reply = sent.value;
		const agentName = asString(reply.targetAgentName);
		if (reply.success === true) {
			const agentSessionId = asString(reply.agentSessionId);
			const usage = parseWireRunUsage(reply.usage);
			const shell = parseWireShellResult(reply.shell);
			if (input.agentRun?.shell && !shell) {
				return this.fail(method, 'failed', 'The host did not say how the command ended.');
			}
			return ok({
				answer: asString(reply.answer) ?? '',
				agentName,
				...(agentSessionId ? { agentSessionId } : {}),
				...(usage ? { usage } : {}),
				...(shell ? { shell } : {}),
			});
		}
		if (input.agentRun) {
			const code = AGENT_RUN_FAILURE_CODES.find((known) => known === reply.errorCode) ?? 'failed';
			return this.fail(method, code, asString(reply.error) ?? 'The run failed.');
		}
		const who = agentName ?? 'the agent';
		if (reply.canceled === true) {
			return this.fail(method, 'rejected', `The consult with ${who} was stopped.`);
		}
		const text = asString(reply.error);
		return this.fail(method, classifyFailure(text), text ?? `${who} did not answer.`);
	}

	/** The agent's closed-tab stack on the host (`closed_tab_command` list), bounded. */
	private tabsClosed(agentId: string): Promise<ClientResult<ClosedTabSummary[]>> {
		return this.sendChecked(
			'tabs.closed',
			{ type: 'closed_tab_command', action: 'list', sessionId: agentId },
			'closed_tab_command_result',
			(reply) => ok(parseWireClosedTabs(reply.closedTabs))
		);
	}

	/** Reopen a closed AI tab on the host in the background (`closed_tab_command` reopen). */
	private async tabsReopen(
		agentId: string,
		target: ClosedTabTarget
	): Promise<ClientResult<{ tabId: string; wasDuplicate?: boolean }>> {
		const method: ClientMethod = 'tabs.reopen';
		if (target.expectedNativeSessionBinding !== undefined) {
			const pending = this.hostCapabilities(method);
			const capabilities = await pending;
			if (
				!capabilities.ok ||
				pending !== this.capabilitySupport ||
				!capabilities.value.includes('scoped-tab-reopen')
			) {
				return this.fail(
					method,
					'unsupported',
					'This host has not confirmed support for scoped History reopen.'
				);
			}
		}
		return this.sendChecked(
			method,
			{
				type: 'closed_tab_command',
				action: 'reopen',
				sessionId: agentId,
				...(target.tabId ? { tabId: target.tabId } : { index: target.index ?? 0 }),
				...(target.expectedNativeSessionBinding !== undefined
					? { expectedNativeSessionBinding: target.expectedNativeSessionBinding }
					: {}),
				background: true,
			},
			'closed_tab_command_result',
			(reply) => {
				const tabId = asString(reply.tabId);
				if (!tabId || (reply.tabType !== undefined && reply.tabType !== 'ai')) {
					return this.fail(method, 'rejected', 'The host did not reopen an AI tab.');
				}
				return ok({ tabId, ...(reply.wasDuplicate === true ? { wasDuplicate: true } : {}) });
			}
		);
	}

	/** Stop one remote asker's consults on the host (`cross_agent_cancel`). */
	private async consultsCancel(input: {
		askerKey: string;
	}): Promise<ClientResult<{ canceled: number }>> {
		const method: ClientMethod = 'consults.cancel';
		const askerKey = parseWireAskerKey(input.askerKey);
		if (!askerKey) return this.fail(method, 'invalid', 'The asker key is not valid.');
		return this.sendChecked(
			method,
			{ type: 'cross_agent_cancel', askerKey },
			'cross_agent_cancel_result',
			(reply) =>
				ok({
					canceled: typeof reply.canceled === 'number' && reply.canceled > 0 ? reply.canceled : 0,
				}),
			{ timeoutMs: CONSULT_CANCEL_TIMEOUT_MS }
		);
	}

	// =======================================================================
	// Settings and providers
	// =======================================================================

	private async settingsGet(
		keys: readonly string[]
	): Promise<ClientResult<Record<string, unknown>>> {
		const gate = this.requireConnected('settings.get');
		if (gate) return gate;
		const reads = await Promise.all(
			keys.map((key) => this.invoke<unknown>('settings.get', 'settings:get', [key]))
		);
		const values: Record<string, unknown> = {};
		for (const [index, read] of reads.entries()) {
			if (!read.ok) return read;
			if (read.value !== undefined) values[keys[index]] = read.value;
		}
		return ok(values);
	}

	private async settingsSshRemotes(): Promise<ClientResult<SshRemoteConfig[]>> {
		const read = await this.invoke<{
			success?: boolean;
			configs?: SshRemoteConfig[];
			error?: string;
		}>('settings.sshRemotes', 'ssh-remote:getConfigs');
		if (!read.ok) return read;
		if (read.value?.success === false) {
			return this.fail(
				'settings.sshRemotes',
				'failed',
				read.value.error ?? 'The desktop could not list SSH remotes.'
			);
		}
		return ok(Array.isArray(read.value?.configs) ? read.value.configs : []);
	}

	private async providersList(options?: {
		sshRemoteId?: string;
	}): Promise<ClientResult<ProviderInfo[]>> {
		const remoteId = options?.sshRemoteId;
		const [detected, snapshots] = await Promise.all([
			this.invoke<unknown>('providers.list', 'agents:detect', remoteId ? [remoteId] : []),
			this.invoke<AgentCapabilitiesSnapshotMap>('providers.list', 'agents:getAllSnapshots'),
		]);
		if (!detected.ok) return detected;
		const versions = snapshots.ok && isObject(snapshots.value) ? snapshots.value : {};
		const list = Array.isArray(detected.value) ? detected.value : [];
		return ok(
			list
				.filter(isObject)
				.filter((agent) => agent.id !== 'terminal' && typeof agent.id === 'string')
				.map((agent): ProviderInfo => {
					const id = agent.id as string;
					// The detection entry carries its own snapshot; the persisted map is the fallback.
					const own = isObject(agent.snapshot) ? asString(agent.snapshot.version) : undefined;
					const version = own ?? versions[buildSnapshotKey(id, remoteId)]?.version;
					const path = asString(agent.path);
					const reason = asString(agent.error);
					return {
						id,
						name: asString(agent.name) ?? getAgentDisplayName(id),
						available: agent.available === true,
						...(version ? { version } : {}),
						...(path ? { path } : {}),
						...(reason ? { unavailableReason: reason } : {}),
					};
				})
		);
	}

	private async providersModels(
		providerId: string,
		options?: { sshRemoteId?: string; refresh?: boolean }
	): Promise<ClientResult<string[]>> {
		// Trailing `undefined` would serialize as `null`; leave the remote off instead.
		const args: unknown[] = [providerId, options?.refresh ?? false];
		if (options?.sshRemoteId) args.push(options.sshRemoteId);
		const read = await this.invoke<unknown>('providers.models', 'agents:getModels', args);
		if (!read.ok) return read;
		const models = Array.isArray(read.value) ? read.value : [];
		return ok(
			models
				.map((model) =>
					typeof model === 'string' ? model : asString((model as { id?: unknown })?.id)
				)
				.filter((model): model is string => typeof model === 'string' && model !== '')
		);
	}
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

/**
 * Create the `MaestroClient` for the desktop running against `userDataDir`, or for the
 * host at an explicit `endpoint`.
 * Nothing is opened until `client.connection.connect()`.
 */
export function createWsMaestroClient(options: WsMaestroClientOptions): MaestroClient {
	return new WsMaestroClient(options);
}
