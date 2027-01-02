/**
 * Running a Federation lift: every step from "which agent" to "the local copy is a pointer", shared
 * by `maestro-cli lift` and the desktop's "Move to Host" action (#1716 section 6).
 *
 * The rules live in `lift-plan.ts` (refusals, payload, summary) and `lift-pointer.ts` (the
 * pointer). This module runs them in order against what the caller injects, so the CLI and the
 * desktop make the same checks, print the same plan, and roll back the same way:
 *
 * 1. Record refusals (`liftRefusal()`), the remote's Federation opt-out, a running turn the record
 *    cannot show (`busyReason`), and the caller's own refusal (`localRefusal`). None costs a dial.
 * 2. The plan (`planAgentLift()`), handed to `onPlan` once the host is reached. A dry run stops.
 *    A copy of the SAME agent that an earlier Move Back left on this host (`leftOnHost`) is read
 *    first: its tabs merge into what moves, and the import replaces it (`replacesAgentId`), so the
 *    move is not refused for the name that copy holds and nothing said there is lost.
 * 3. `import_agent` on the host, then the local pointer. The host must be one that has the agent on
 *    disk before it answers (`importRefusal()`): the pointer gives up the local copy on that answer.
 *    The two writes cannot be one
 *    transaction: when the pointer cannot be set, the host's copy is removed again, so the agent
 *    never has two owners.
 *
 * How the host is reached and who writes the pointer differ, and are the caller's: the CLI dials
 * its own SSH forward and writes through the desktop or the store file; the desktop borrows the
 * peer mirror's held client and asks its window, which owns the agent list.
 */

import type { SshRemoteConfig } from '../../types';
import { federationOffMessage, peerIdFor } from '../client/peer-connection';
import { isFederationRemote } from '../../federationRemote';
import { LIFT_HOST_TOO_OLD } from '../../federationCommands';
import type {
	AgentImportReceipt,
	ClientError,
	ClientResult,
	HostCapability,
	MaestroClient,
} from '../client/types';
import type { AgentRecord } from '../store/records';
import { visibleAiTabsOf } from '../store/read-stores';
import { isTranscriptParked } from '../../parkedTranscript';
import { staleCopyMismatch } from './import-plan';
import { formatHostTabMerge, liftRefusal, liftSshRemoteId, planAgentLift } from './lift-plan';
import type { LiftPlan, LiftPlanSummary } from './lift-plan';
import {
	liftedTokenSource,
	peerAgentRef,
	readLiftedTo,
	runningTurnWhere,
	type LiftedToPointer,
} from './lift-pointer';
import {
	containingTranscript,
	readLeftOnHost,
	withReturnedFromHost,
	type TranscriptMatchOptions,
	type TranscriptSide,
} from './lift-return-record';
import { buildLiftPeerIdMap, liftFollowUpPatch } from './lift-settings-sync';
import { runSettingsIn, withoutRunSettings } from './run-settings';
import type { AITabRecord } from '../store/records';
import { sessionImageContentSha256 } from '../store/session-images';
import { truncateAtWordBoundary } from '../../formatters';
import { stripMarkdown } from '../../markdown';

export interface LiftRunOptions {
	/** Build and show the plan, then stop. */
	dryRun?: boolean;
	/** Send secret env vars too. */
	withEnv?: boolean;
}

/** A refusal or failure of a lift. `code` is the stable `--json` code (`LIFT_BUSY`, ...). */
export class LiftRunError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = 'LiftRunError';
		this.code = code;
	}
}

/**
 * Thrown by `LiftRunDeps.setPointer` when it cannot tell whether the pointer was saved (the window
 * did not answer, and may still save it). The saved pointer takes the moved messages off this
 * machine's queue, so the host's copy may then be the only place they are.
 */
export class LiftUnsettledError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'LiftUnsettledError';
	}
}

/** The `LIFT_<CODE>` a refusal reports: `busy` is `LIFT_BUSY`. */
export function liftErrorCode(code: string): string {
	return `LIFT_${code.toUpperCase().replace(/-/g, '_')}`;
}

/** A client attached to the agent's host. `release()` is the caller's (a no-op for a borrowed one). */
export interface LiftHostConnection {
	/** The peer id the host is addressed by: the pointer names it. */
	peer: string;
	client: Pick<MaestroClient, 'agents' | 'tabs' | 'turns'> &
		Partial<Pick<MaestroClient, 'connection'>>;
	release(): Promise<void>;
}

/** What a lift needs from the world. */
export interface LiftRunDeps {
	/** The stored agent records (tabs and transcripts included). */
	readAgents(): AgentRecord[];
	readRemotes(): SshRemoteConfig[];
	/** The agent id `ref` names. Throws when it names none. Default: `ref` is the id. */
	resolveAgentId?(ref: string): string;
	/** The provider-level env vars (Settings -> Agents) for a provider. */
	providerEnvVars(provider: string): Record<string, string> | undefined;
	/** Settings -> Environment, which an SSH turn sends beneath the agent's env. */
	globalEnvVars?(): Record<string, string> | undefined;
	/**
	 * Whether `remote` has a maestro-p an SSH turn could run, undefined when that is not known. Asked
	 * only for a Claude agent with no token source chosen, whose SSH turns depended on it.
	 */
	remoteMaestroPAvailable?(remote: SshRemoteConfig): Promise<boolean | undefined>;
	/** Why the agent is busy where its record cannot show it (a CLI run, a live process). */
	busyReason(agentId: string): string | undefined;
	/** A refusal of the caller's own, checked last before the host is reached. */
	localRefusal?(): LiftRunError | undefined;
	/** Reach the host on `remote`. Throws when it cannot (the host is down, the peer is lost). */
	connect(remote: SshRemoteConfig, peer: string): Promise<LiftHostConnection>;
	/** A failed host call as the error to throw. Default: `LIFT_HOST_FAILED` naming the peer. */
	hostCallError?(peer: string, error: Pick<ClientError, 'code' | 'message'>): Error;
	/**
	 * Make the local agent a pointer and take the moved queue items off its queue. The items the host
	 * did not take (`keptQueueItemIds`) stay, held (`queueAfterLift()`). Throws on failure, and
	 * `LiftUnsettledError` when it cannot tell whether that was saved.
	 */
	setPointer(
		agentId: string,
		pointer: LiftedToPointer,
		movedQueueItemIds: string[],
		keptQueueItemIds?: string[]
	): Promise<void>;
	/**
	 * The agent records on disk, with every pending save written first. Only this can show that an
	 * unsettled pointer was NOT saved. Without it, one that `readAgents()` does not show stays unsettled.
	 */
	readSavedAgents?(): Promise<AgentRecord[]>;
	now?(): number;
}

export interface LiftResult {
	plan: LiftPlanSummary;
	dryRun: boolean;
	/** Set once the host made its copy. */
	liftedTo?: LiftedToPointer;
	/** `peer:agentId`: where to send from now on. */
	target?: string;
	/** Queued messages the host accepted. */
	queued?: number;
	notices?: string[];
}

/** Only the string entries of a stored env-var record (a provider config's `customEnvVars`). */
export function providerEnvVarsOf(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const out: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === 'string') out[key] = entry;
	}
	return out;
}

/** The plan, as a person reads it before anything moves (`maestro-cli lift` and the desktop). */
export function formatLiftPlan(summary: LiftPlanSummary, dryRun: boolean): string {
	const lines: string[] = [];
	lines.push(
		`${dryRun ? 'Would lift' : 'Lifting'} "${summary.agent.name}" (${summary.agent.provider}) onto peer "${summary.peer}" (SSH remote ${summary.remote.name})`
	);
	lines.push('Moves to the host:');
	lines.push(`  Working directory: ${summary.cwd}`);
	if (summary.model) lines.push(`  Model: ${summary.model}`);
	if (summary.effort) lines.push(`  Effort: ${summary.effort}`);
	if (summary.customArgs) lines.push(`  Arguments: ${summary.customArgs}`);
	if (summary.customPath) lines.push(`  Binary path: ${summary.customPath}`);
	lines.push(`  Tabs (${summary.tabs.length}):`);
	for (const tab of summary.tabs) {
		const label = tab.name ? `"${tab.name}"` : tab.id;
		const session = tab.agentSessionId
			? `resumes ${tab.agentSessionId}`
			: 'no provider session yet';
		const active = tab.id === summary.activeTabId ? ', active' : '';
		lines.push(`    - ${label}: ${tab.entries} transcript entries, ${session}${active}`);
	}
	lines.push(
		`  Env vars (${summary.env.sent.length}): ${summary.env.sent.length > 0 ? summary.env.sent.join(', ') : 'none'}`
	);
	if (summary.env.secretsSent.length > 0) {
		lines.push(`  Secret env vars sent (--with-env): ${summary.env.secretsSent.join(', ')}`);
	}
	if (summary.env.sessionDir) {
		lines.push(
			`  Provider session dir: ${summary.env.sessionDir.key}=${summary.env.sessionDir.value} (the host checks it exists)`
		);
	}
	lines.push(`  Queued messages: ${summary.queued.length}`);
	if (summary.replaces) {
		lines.push(
			`Replaces the copy an earlier Move Back left on the host (${summary.replaces}): its tabs and transcripts are merged into what moves, its processes are stopped, and its History on the host stays filed under its old id, so the moved agent's History does not show it.`
		);
		const merge = formatHostTabMerge(summary.tabMerge);
		if (merge) lines.push(`  ${merge}`);
	}
	lines.push('Stays on this machine:');
	lines.push(
		'  Every tab and transcript (the local agent becomes a pointer; sends to it are refused)'
	);
	for (const stay of summary.stays) {
		const what =
			stay.kind === 'secret-env'
				? `Env var ${stay.ref}`
				: stay.kind === 'hidden-tab'
					? `Hidden tab ${stay.ref}`
					: stay.kind === 'auto-run-folder'
						? `Auto Run folder ${stay.ref}`
						: stay.kind === 'transcript-image'
							? `Images of tab ${stay.ref}`
							: stay.kind === 'parked-env'
								? `Switched-off env var ${stay.ref}`
								: stay.kind === 'run-setting'
									? stay.ref
									: `Queue item ${stay.ref}`;
		lines.push(`  ${what}: ${stay.reason}`);
	}
	return lines.join('\n');
}

/**
 * The host on `peer` does not know `import_agent`. A newer maestro-cli cannot fix this when the
 * remote's desktop app is the host: the handler lives in that app's main process. And the version
 * string cannot predict it, because builds inside one RC share a version.
 */
function importUnsupportedMessage(peer: string): string {
	return (
		`the Maestro running there is an older build that cannot accept a moved agent. ` +
		`Update Maestro.app on ${peer} and relaunch it (or, when no desktop app runs there, ` +
		`run \`maestro-cli remote-host install ${peer} --restart --force\`), then move again.`
	);
}

function defaultHostCallError(peer: string, error: Pick<ClientError, 'code' | 'message'>): Error {
	return new LiftRunError(
		error.code === 'unsupported' ? LIFT_HOST_TOO_OLD : 'LIFT_HOST_FAILED',
		`Peer "${peer}": ${error.message}`
	);
}

/** Remove the host's copy after the pointer could not be set. Returns a line for the error. */
async function rollBack(connection: LiftHostConnection, hostAgentId: string): Promise<string> {
	const removed = await connection.client.agents.remove(hostAgentId);
	if (removed.ok) return `The host's copy was removed again, so the agent stays here, unchanged.`;
	const ref = peerAgentRef(connection.peer, hostAgentId);
	return `The host's copy (${ref}) could not be removed: ${removed.error.message} Once the host answers, run: maestro-cli remove-agent ${ref}`;
}

/**
 * Whether the pointer to `hostAgentId` was saved although `setPointer` could not tell. Undefined when
 * the disk cannot say, and then the host keeps its copy: two owners can be sorted out, lost messages
 * cannot.
 */
async function pointerSaved(
	deps: LiftRunDeps,
	agentId: string,
	hostAgentId: string
): Promise<boolean | undefined> {
	try {
		const records = deps.readSavedAgents ? await deps.readSavedAgents() : deps.readAgents();
		const record = records.find((candidate) => candidate.id === agentId);
		if (readLiftedTo(record?.liftedTo)?.agentId === hostAgentId) return true;
		return record && deps.readSavedAgents ? false : undefined;
	} catch {
		return undefined;
	}
}

/** The host copy an earlier Move Back left behind, read for a lift that replaces it. */
interface StaleHostCopy {
	pointer: LiftedToPointer;
	ref: string;
	/** The agent with that copy's tabs merged in, as an online Move Back would have left it. */
	merged: AgentRecord;
	/** How those tabs merged, for the plan (`LiftPlanSummary.tabMerge`). */
	tabMerge: NonNullable<LiftPlanSummary['tabMerge']>;
}

/**
 * The copy of this agent an earlier Move Back left on the host it moves to (`leftOnHost`), with
 * its tabs and transcripts, or undefined when there is none (never left, another host, or since
 * removed). A copy running a turn or holding queued messages is refused, as a Move Back refuses
 * it: replacing it would cut the turn or drop the messages.
 */
async function readStaleHostCopy(
	agent: AgentRecord,
	connection: LiftHostConnection,
	remoteId: string,
	hostError: (peer: string, error: Pick<ClientError, 'code' | 'message'>) => Error
): Promise<StaleHostCopy | undefined> {
	const pointer = readLeftOnHost(agent);
	if (
		!pointer ||
		(pointer.hostRemoteId ? pointer.hostRemoteId !== remoteId : pointer.peer !== connection.peer)
	)
		return undefined;
	const { client } = connection;
	const hostCopy = await client.agents.get(pointer.agentId);
	if (!hostCopy.ok) {
		if (hostCopy.error.code === 'not-found') return undefined;
		throw hostError(connection.peer, hostCopy.error);
	}
	const ref = peerAgentRef(connection.peer, pointer.agentId);
	// The host checks this too (`planAgentImport()`); asking first names the exact command.
	const mismatch = staleCopyMismatch(hostCopy.value, {
		name: agent.name,
		liftedFromAgentId: agent.id,
	});
	if (mismatch) {
		throw new LiftRunError(
			liftErrorCode('host-copy-foreign'),
			`${mismatch} Remove it (maestro-cli remove-agent ${ref}), then move again.`
		);
	}
	if (runningTurnWhere(hostCopy.value) !== null) {
		throw new LiftRunError(
			liftErrorCode('host-copy-busy'),
			`"${agent.name}" still has a copy on the host (${ref}) that is running a turn. Wait for it to finish, or stop it, then move again.`
		);
	}
	const queue = await client.turns.queue.list(pointer.agentId);
	if (!queue.ok) throw hostError(connection.peer, queue.error);
	if (queue.value.length > 0) {
		throw new LiftRunError(
			liftErrorCode('host-copy-queued'),
			`${queue.value.length} message(s) still wait in the queue of "${agent.name}"'s copy on the host (${ref}). Let them run or remove them, then move again.`
		);
	}
	const tabs = await client.tabs.list(pointer.agentId);
	if (!tabs.ok) throw hostError(connection.peer, tabs.error);
	const withLogs: AITabRecord[] = [];
	for (const tab of tabs.value) {
		const transcript = await client.tabs.transcript(pointer.agentId, tab.id);
		if (!transcript.ok) throw hostError(connection.peer, transcript.error);
		withLogs.push({ ...tab, logs: transcript.value });
	}
	const hostTabs = keepDivergentHostTabs(agent.aiTabs ?? [], withLogs);
	// The host's selection follows its tab when that tab comes in under another id.
	const hostActive = hostCopy.value.activeTabId;
	const activeIndex = hostActive ? withLogs.findIndex((tab) => tab.id === hostActive) : -1;
	const activeTabId = activeIndex >= 0 ? hostTabs.tabs[activeIndex].id : hostActive;
	const merged = withReturnedFromHost(
		agent as unknown as Record<string, unknown>,
		{
			tabs: hostTabs.tabs,
			transcriptSides: hostTabs.transcriptSides,
			...(activeTabId ? { activeTabId } : {}),
		},
		TRANSCRIPT_MATCH
	) as unknown as AgentRecord;
	return {
		pointer,
		ref,
		merged,
		tabMerge: { merged: hostTabs.merged, copies: hostTabs.copies, added: hostTabs.added },
	};
}

/**
 * How a stale-copy merge matches two transcripts: images by the sha256 of their bytes. This
 * machine keeps a pasted image as a `maestro-image://` ref; a headless host's transcript read sends
 * it as a data URL (M10) and a desktop host as a ref into its own store: one image, three strings,
 * one hash (U16).
 */
const TRANSCRIPT_MATCH: TranscriptMatchOptions = { imageKey: sessionImageContentSha256 };

/** The text of a transcript's user messages, in order: the turns of its conversation. */
function userTurns(tab: AITabRecord): string[] {
	const turns: string[] = [];
	for (const entry of Array.isArray(tab.logs) ? tab.logs : []) {
		if (!entry || typeof entry !== 'object') continue;
		const { source, text } = entry as { source?: unknown; text?: unknown };
		if (source === 'user') turns.push(typeof text === 'string' ? text : '');
	}
	return turns;
}

/** The longest name a host tab is given from its first message. */
const MAX_FIRST_MESSAGE_TAB_NAME_CHARS = 40;

/**
 * A name for a host tab that has none (a turn run on the host copy itself, which no client named):
 * the first line of its first message, as plain text. Undefined when it has no message.
 */
function firstMessageTabName(tab: AITabRecord): string | undefined {
	for (const turn of userTurns(tab)) {
		const line = stripMarkdown(turn)
			.split('\n')
			.map((part) => part.trim())
			.find(Boolean);
		if (line) return truncateAtWordBoundary(line, MAX_FIRST_MESSAGE_TAB_NAME_CHARS);
	}
	return undefined;
}

/** How the host copy's tabs merge into what moves (`keepDivergentHostTabs()`). */
export interface HostTabMerge {
	/** The host's tabs, in its order, ready for `withReturnedFromHost()`. */
	tabs: AITabRecord[];
	/** Host tabs that are a local tab's conversation: merged into it, one tab each. */
	merged: number;
	/** Host tabs of a conversation both sides went on in: kept as their own "(on the host)" tab. */
	copies: number;
	/** Host tabs this machine never had (a conversation started on the host copy). */
	added: number;
	/**
	 * For each merged tab, by its (local) id, the side whose transcript holds the other's: what
	 * `withReturnedFromHost()` keeps (`ReturnedFromHost.transcriptSides`).
	 */
	transcriptSides: Record<string, TranscriptSide>;
}

/**
 * The host copy's tabs, ready to merge into the local agent (`withReturnedFromHost()`). A host tab
 * is the local tab with its id, else the one that resumes its provider session. It is one
 * conversation, so one tab (U4), only when one transcript holds the other entry for entry
 * (`containingTranscript()`); that side's transcript is kept (`transcriptSides`), so a merge never
 * drops an entry. After a Move Back while the host was down, both sides may have gone on in it:
 * the host's tab comes in as a tab of its own, "(on the host)", so neither side's entries are lost. A host
 * tab with no name is named from its first message, never left to read as its session id.
 */
export function keepDivergentHostTabs(
	localTabs: readonly AITabRecord[],
	hostTabs: readonly AITabRecord[]
): HostTabMerge {
	const localById = new Map(localTabs.map((tab) => [tab.id, tab]));
	const localBySession = new Map<string, AITabRecord>();
	for (const tab of localTabs) {
		if (tab.agentSessionId && !localBySession.has(tab.agentSessionId)) {
			localBySession.set(tab.agentSessionId, tab);
		}
	}
	const taken = new Set([...localTabs, ...hostTabs].map((tab) => tab.id));
	const freshId = (base: string) => {
		let id = `${base}-host`;
		for (let n = 2; taken.has(id); n++) id = `${base}-host-${n}`;
		taken.add(id);
		return id;
	};
	// Which local tab each host tab is: its own id first, then its provider session. A local tab
	// takes at most one host tab; a second host tab of the same conversation is a copy of its own.
	const localOf = new Map<AITabRecord, AITabRecord>();
	const claimed = new Set<string>();
	// A host that lists two tabs under one id (a value from the host is untrusted) gets the second
	// as a copy, so no two tabs end with one id and neither overwrites the other.
	const extra = new Set<AITabRecord>();
	for (const host of hostTabs) {
		const local = localById.get(host.id);
		if (!local) continue;
		localOf.set(host, local);
		if (claimed.has(local.id)) extra.add(host);
		else claimed.add(local.id);
	}
	for (const host of hostTabs) {
		if (localOf.has(host) || !host.agentSessionId) continue;
		const local = localBySession.get(host.agentSessionId);
		if (!local) continue;
		localOf.set(host, local);
		if (claimed.has(local.id)) extra.add(host);
		else claimed.add(local.id);
	}
	const result: HostTabMerge = {
		tabs: [],
		merged: 0,
		copies: 0,
		added: 0,
		transcriptSides: Object.create(null) as Record<string, TranscriptSide>,
	};
	const added = new Set<string>();
	for (const host of hostTabs) {
		const local = localOf.get(host);
		if (!local) {
			result.added += 1;
			const named = host.name ? host : { ...host, name: firstMessageTabName(host) ?? host.name };
			const id = added.has(host.id) ? freshId(host.id) : host.id;
			added.add(id);
			result.tabs.push(id === host.id ? named : { ...named, id });
			continue;
		}
		const side = extra.has(host)
			? undefined
			: containingTranscript(host.logs, local.logs, TRANSCRIPT_MATCH);
		if (side) {
			result.merged += 1;
			result.transcriptSides[local.id] = side;
			result.tabs.push(local.id === host.id ? host : { ...host, id: local.id });
			continue;
		}
		result.copies += 1;
		result.tabs.push({
			...host,
			id: freshId(host.id),
			name: `${host.name || local.name || 'Tab'} (on the host)`,
		});
	}
	return result;
}

/** The plan, with the import replacing the stale copy and the summary saying so. */
function withReplacement(
	plan: LiftPlan,
	ref: string,
	replacesAgentId: string,
	tabMerge: LiftPlanSummary['tabMerge']
): LiftPlan {
	return {
		...plan,
		summary: { ...plan.summary, replaces: ref, ...(tabMerge ? { tabMerge } : {}) },
		input: { ...plan.input, replacesAgentId },
	};
}

/**
 * Why the moved queue items of `agent` no longer stand as planned in `latest` (the stored agents
 * read again), or undefined when every one is still there with the same hold.
 */
function movedQueueChange(
	agent: AgentRecord,
	latest: AgentRecord[],
	movedIds: readonly string[]
): string | undefined {
	if (movedIds.length === 0) return undefined;
	const holdOf = (record: AgentRecord | undefined) => {
		const holds = new Map<string, boolean>();
		const queue = Array.isArray(record?.executionQueue) ? (record.executionQueue as unknown[]) : [];
		for (const item of queue) {
			if (!item || typeof item !== 'object') continue;
			const { id, paused } = item as { id?: unknown; paused?: unknown };
			if (typeof id === 'string') holds.set(id, paused === true);
		}
		return holds;
	};
	const before = holdOf(agent);
	const now = holdOf(latest.find((record) => record.id === agent.id));
	const changed = movedIds.filter((id) => !now.has(id) || now.get(id) !== before.get(id));
	if (changed.length === 0) return undefined;
	return `${changed.length} queued message(s) of "${agent.name}" were held, resumed, or removed while the move was planned. Nothing changed; move it again.`;
}

/**
 * The planned queue items the host did not take, by its receipt. A host that sends only a count
 * (`queued`) cannot say which ones are missing, so all of them count as not taken: each stays here,
 * held, and the person decides.
 */
function queueItemsNotTaken(
	plannedItemIds: readonly string[],
	receipt: AgentImportReceipt
): string[] {
	const refused = receipt.refusedQueue;
	if (refused) return plannedItemIds.filter((_, place) => refused.includes(place));
	return receipt.queued < plannedItemIds.length ? [...plannedItemIds] : [];
}

/** Whether the agent has a message the person held (paused) in its queue. */
function hasHeldQueuedMessage(agent: AgentRecord): boolean {
	const queue = Array.isArray(agent.executionQueue) ? (agent.executionQueue as unknown[]) : [];
	return queue.some(
		(item) => !!item && typeof item === 'object' && (item as { paused?: unknown }).paused === true
	);
}

/** What the host says it can do. A client with no capabilities call reads as an older build. */
type AskedCapabilities = ClientResult<HostCapability[]>;

/**
 * Why this host must not be handed the agent, or undefined. A desktop host without `import-durable`
 * answers an import from memory: the pointer would then give up this machine's copy for one that a
 * restart of that app can lose. A headless host has always written the agent before it answered,
 * so an older one is fine.
 */
function importRefusal(
	connection: LiftHostConnection,
	asked: AskedCapabilities
): Pick<ClientError, 'code' | 'message'> | undefined {
	if (connection.client.connection?.host?.()?.kind === 'headless') return undefined;
	// The host did not answer: that is a link problem, not an old build.
	if (!asked.ok) return asked.error;
	if (asked.value.includes('import-durable')) return undefined;
	return {
		code: 'unsupported',
		message: `Update Maestro on the host. The Maestro running there is an older build that can accept a moved agent without saving it to its disk. Update Maestro.app on ${connection.peer} and relaunch it, then move again.`,
	};
}

/**
 * An import with no answer may still have landed on the host. The agent stays here either way; the
 * message says what to look for, so the next move is not refused for a name nobody recognizes.
 */
function maybeImported(name: string, code: ClientError['code']): string {
	return code === 'timeout' || code === 'host-lost'
		? ` The agent stays here. If "${name}" now shows on that host too, remove it there before you move again.`
		: '';
}

/**
 * Every step of a lift, without printing. `onPlan` gets the plan once the host is reached, before
 * anything moves. Throws `LiftRunError`, or whatever `connect` / `hostCallError` throw.
 */
export async function runLift(
	agentRef: string,
	options: LiftRunOptions,
	deps: LiftRunDeps,
	onPlan: (plan: LiftPlan) => void = () => {}
): Promise<LiftResult> {
	let agentId: string;
	try {
		agentId = deps.resolveAgentId ? deps.resolveAgentId(agentRef) : agentRef;
	} catch (error) {
		throw new LiftRunError(
			'AGENT_NOT_FOUND',
			error instanceof Error ? error.message : String(error)
		);
	}
	const agent = deps.readAgents().find((record) => record.id === agentId);
	if (!agent) throw new LiftRunError('AGENT_NOT_FOUND', `Agent not found: ${agentRef}`);

	const remotes = deps.readRemotes();
	const refusal = liftRefusal(agent, remotes);
	if (refusal) throw new LiftRunError(liftErrorCode(refusal.code), refusal.message);
	const remote = remotes.find((candidate) => candidate.id === liftSshRemoteId(agent));
	if (!remote) throw new LiftRunError(liftErrorCode('remote-missing'), 'SSH remote not found');
	if (!isFederationRemote(remote)) {
		throw new LiftRunError('PEER_FEDERATION_OFF', federationOffMessage(remote));
	}
	// A disabled remote is not mirrored, so its pointer would lead nowhere.
	if (remote.enabled === false) {
		throw new LiftRunError(
			liftErrorCode('remote-disabled'),
			`SSH remote "${remote.name}" is disabled. Enable it in Settings > SSH Hosts first.`
		);
	}

	const busy = deps.busyReason(agent.id);
	if (busy) {
		throw new LiftRunError(
			liftErrorCode('busy'),
			`"${agent.name}" is busy: ${busy}. A running turn cannot move: wait for it to finish, then lift again.`
		);
	}
	const local = deps.localRefusal?.();
	if (local) throw local;

	// Only an idle hidden tab parks its transcript, and hidden tabs do not move. One still parked in
	// sight is loading, or could not load: moving it would hand the host an empty conversation.
	const unloaded = visibleAiTabsOf(agent).find(isTranscriptParked);
	if (unloaded) {
		throw new LiftRunError(
			'LIFT_TRANSCRIPT_NOT_LOADED',
			`The transcript of ${unloaded.name ? `"${unloaded.name}"` : `tab ${unloaded.id}`} is not loaded. Open the tab, wait for it to load, then move "${agent.name}" again.`
		);
	}

	const peer = peerIdFor(remote, remotes);
	let hostKeepsHeld = true;
	let hostTakesRunSettings = true;
	let hostIsHeadless = false;
	const planFor = (record: AgentRecord) =>
		planAgentLift({
			agent: record,
			remote,
			peer,
			providerEnvVars: deps.providerEnvVars(record.toolType),
			globalEnvVars: deps.globalEnvVars?.(),
			withEnv: options.withEnv === true,
			hostKeepsHeld,
			hostTakesRunSettings,
			hostIsHeadless,
		});

	const connection = await deps.connect(remote, peer);
	try {
		const hostError = deps.hostCallError ?? defaultHostCallError;
		let asked: Promise<AskedCapabilities> | undefined;
		const askCapabilities = () =>
			(asked ??=
				connection.client.connection?.capabilities?.() ?? Promise.resolve({ ok: true, value: [] }));
		const stale = await readStaleHostCopy(agent, connection, remote.id, hostError);
		// The record the plan is built from: a stale host copy's tabs merged in can carry a held
		// message this machine's record does not (R63 c).
		const planned = stale ? stale.merged : agent;
		// A held message moves held only to a host that keeps it held; an older one would run it at
		// once, so it stays here, held, and the plan says so (R57). So it does when the host cannot say.
		if (hasHeldQueuedMessage(planned)) {
			const said = await askCapabilities();
			hostKeepsHeld = said.ok && said.value.includes('import-held');
		}
		hostIsHeadless = connection.client.connection?.host?.()?.kind === 'headless';
		// An older host drops these settings and says it took them, so they are not sent and the plan
		// names them. Asked only when the agent sets one.
		if (runSettingsIn(liftFollowUpPatch(planned) ?? {}).length > 0) {
			const said = await askCapabilities();
			hostTakesRunSettings = said.ok && said.value.includes('agent-run-settings');
		}
		const plan = stale
			? withReplacement(planFor(planned), stale.ref, stale.pointer.agentId, stale.tabMerge)
			: planFor(planned);
		onPlan(plan);
		if (options.dryRun) return { plan: plan.summary, dryRun: true };

		const notDurable = importRefusal(connection, await askCapabilities());
		if (notDurable) throw hostError(connection.peer, notDurable);

		// The queue moves as it was planned: a message held, resumed, or removed since the plan was
		// read would move in its old state (a held one running on the host). Read it again just
		// before the import; any change refuses with nothing changed (CodeRabbit on #2171).
		const queueChanged = movedQueueChange(planned, deps.readAgents(), plan.movedQueueItemIds);
		if (queueChanged) throw new LiftRunError('LIFT_QUEUE_CHANGED', queueChanged);

		// Asked before anything moves: the probe is an SSH call that can take a while.
		const tokenSource = liftedTokenSource(agent)
			? liftedTokenSource(agent, await deps.remoteMaestroPAvailable?.(remote))
			: undefined;

		const imported = await connection.client.agents.import(plan.input);
		if (!imported.ok) {
			const error =
				imported.error.code === 'unsupported'
					? { ...imported.error, message: importUnsupportedMessage(connection.peer) }
					: {
							...imported.error,
							message: imported.error.message + maybeImported(agent.name, imported.error.code),
						};
			throw hostError(connection.peer, error);
		}
		const { agentId: hostAgentId, queued } = imported.value;
		const notices = [...(imported.value.notices ?? [])];
		const kept = queueItemsNotTaken(plan.movedQueueItemIds, imported.value);
		const moved = plan.movedQueueItemIds.filter((id) => !kept.includes(id));
		if (kept.length > 0) {
			notices.push(
				`${kept.length} queued message(s) stay in the queue on this machine, held. Resume one to send it to the host.${
					queued > 0 && !imported.value.refusedQueue
						? ` The host took ${queued} of them and did not say which: check the tab before you resume one.`
						: ''
				}`
			);
		}
		// The settings an import cannot carry go right after it, so the hosted copy starts whole
		// and the first settings sync finds nothing to ask about. A refusal or a timeout here does
		// not undo the lift: the host has the agent on disk (`import-durable`), its moved messages may
		// already run there, and the update may have landed without its answer. Taking the copy away
		// would risk work to save a setting, which the settings sync shows and repairs. Peer rows are
		// rewritten to the host's ids: an agent lifted there earlier, or one the host holds. A row for
		// an agent anywhere else stays on this machine, shown as not honored by the host.
		// The host's agent list is read only for an agent with rows to rewrite.
		const hostAgents =
			Array.isArray(agent.peerAgents) && agent.peerAgents.length > 0
				? await connection.client.agents.list()
				: undefined;
		const peerIds = buildLiftPeerIdMap(
			deps.readAgents(),
			connection.peer,
			hostAgents?.ok ? hostAgents.value.map((hostAgent) => hostAgent.id) : []
		);
		const settings = liftFollowUpPatch({ ...agent, ...tokenSource }, peerIds) ?? {};
		const followUp = hostTakesRunSettings ? settings : withoutRunSettings(settings);
		if (Object.keys(followUp).length > 0) {
			const updated = await connection.client.agents.update(hostAgentId, followUp);
			if (!updated.ok) {
				notices.push(`Some settings did not reach the host: ${updated.error.message}`);
			}
		}
		const pointer: LiftedToPointer = {
			peer: connection.peer,
			agentId: hostAgentId,
			at: (deps.now ?? Date.now)(),
			...(tokenSource ? { tokenSource } : {}),
		};

		try {
			await deps.setPointer(agent.id, pointer, moved, ...(kept.length > 0 ? [kept] : []));
		} catch (error) {
			const saved =
				error instanceof LiftUnsettledError
					? await pointerSaved(deps, agent.id, hostAgentId)
					: false;
			if (saved !== true) {
				// The reason may be a whole sentence of its own (a busy agent's); it is joined to more below.
				const message = (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');
				const kept = peerAgentRef(connection.peer, hostAgentId);
				if (saved === undefined) {
					throw new LiftRunError(
						'LIFT_POINTER_UNSETTLED',
						`Could not tell whether "${agent.name}" was marked as moved: ${message}. The host's copy (${kept}) is kept, with the messages that moved. If the agent still runs from this machine, remove that copy: maestro-cli remove-agent ${kept}`
					);
				}
				// A lift that replaced the earlier copy holds tabs only the host had, and that copy is
				// gone: removing the new one would lose them. It stays, and the error says where.
				const undo = stale
					? `The host's copy (${kept}) is kept: it holds tabs from its earlier copy that this machine does not have. To get the agent back with them, add it to the Left Bar (maestro-cli federation add ${kept}) and move it back from there; to drop them instead: maestro-cli remove-agent ${kept}`
					: await rollBack(connection, hostAgentId);
				throw new LiftRunError(
					'LIFT_POINTER_FAILED',
					`Could not mark "${agent.name}" as moved: ${message}. ${undo}`
				);
			}
		}

		return {
			plan: plan.summary,
			dryRun: false,
			liftedTo: pointer,
			target: peerAgentRef(pointer.peer, pointer.agentId),
			queued,
			...(notices.length > 0 ? { notices } : {}),
		};
	} finally {
		await connection.release();
	}
}
