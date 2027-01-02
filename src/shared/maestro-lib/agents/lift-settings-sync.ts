/**
 * Federation settings sync: the host owns a hosted agent's settings, and every conductor follows.
 *
 * A hosted agent's settings live on its host. A conductor holds two kinds of local copy: the
 * pointer a lift left behind (a Session, still edited by Edit Agent, the bookmark, and `maestro-cli
 * update-agent`), and the pending edits made on a mirrored agent while its peer was down. This
 * module compares such a copy with the host's record field by field, against the last value both
 * sides agreed on (the baseline), a three-way merge:
 *
 * - equal on both sides: agreed, nothing to do.
 * - only the host moved off the baseline: take the host's value (another conductor changed it).
 * - only this side moved: send it to the host, which broadcasts it to every conductor.
 * - both moved, or the field was never compared and the two differ: a conflict. Nothing moves
 *   until the person picks the host's value, theirs, or a merge (`resolutions`).
 *
 * The host is the default: a conflict's suggested pick is the host's value, and a value this side
 * cannot express (an unset the host would read as its own default) never overrides it.
 *
 * Shared is the agent's own setting. A tab's model, effort, read-only, save to History, thinking,
 * and Enter to send are each conductor's own: they ride along on that conductor's messages
 * (`TurnOverrides`) or stay on screen. The tab fields every conductor shares are its name and its
 * star (`starHostedTab()` writes the star on the host, which draws the tab for everyone).
 *
 * What crosses follows the lift (`planAgentLift()`): the provider's working directory on the
 * remote (`liftRemoteCwd()`), a playbook folder only inside it (`liftedAutoRunFolder()`), and env
 * vars the person set on the agent. A secret env var crosses only when the host already holds it
 * (a lift `--with-env` sent it); one the lift withheld stays here. A host env var this agent never
 * set (a provider-level default the lift folded in) is never pulled or removed. A desktop host
 * names its secret vars without their values, and an older one reports no env at all: nothing is
 * decided about a var that cannot be read. Not synced: the
 * Left Bar group (each machine has its own groups), the SSH settings (the host agent runs there),
 * and the maestro-p binary path (a path on this machine).
 *
 * Peer grants name agents by id, and ids differ per machine. The sync compares a pointer's rows in
 * the host's ids (`splitPeerRowsForHost()`): a row for an agent lifted to the same host is
 * rewritten to its host id, a row for an agent the host holds is kept, and a row for an agent on
 * any other machine is never sent (the host cannot honor it) and stays on the pointer.
 *
 * Pure: no I/O, no clock. The caller runs the actions, applies the pull, and keeps the baseline.
 */

import {
	isBlankEnvKey,
	isBlankEnvValue,
	isEnvKeepList,
	isSecretEnvKey,
} from '../../agentEnvironment';
import {
	accessLabel,
	normalizeAdditionalDirectories,
	readAdditionalDirectories,
} from '../../additionalDirectories';
import { canonicalJson } from '../../canonicalJson';
import { isCodexCyberAccessProgram } from '../../codexCyberAccess';
import { isCodexTransport } from '../../codexTransport';
import {
	normalizePeerAgents,
	parsePeerAgentRows,
	parsePeerGrantValue,
	PEER_GRANT_FIELDS,
	type PeerGrantField,
} from '../../peerAgents';
import type { AdditionalDirectory, PeerAccess, PeerAgent } from '../../types';
import type { PeerAgentAction } from '../client/peer-actions';
import type {
	AgentPatch,
	AgentPatchField,
	HostKind,
	TabPatch,
	TurnOverrides,
} from '../client/types';
import { isHarnessControlMode } from '../providers/native-control';
import { visibleAiTabsOf } from '../store/read-stores';
import type { AgentRecord, AITabRecord } from '../store/records';
import { readLiftedTo } from './lift-pointer';
import { liftedAutoRunFolder, liftRemoteCwd } from './lift-plan';
import { AGENT_RUN_SETTINGS, isAgentRunSetting } from './run-settings';

/** A setting's value, normalized so "unset" has one spelling on both sides. */
export type SyncValue = string | number | boolean | undefined;

/** A value as JSON stores it: unset is `null`. */
export type StoredSyncValue = string | number | boolean | null;

/** The last state both sides agreed on, per field id. Stored as JSON, so unset is `null`. */
export interface LiftSyncBaseline {
	/** A missing id was never compared; `null` means both sides agreed it is unset. */
	values: Record<string, StoredSyncValue>;
	/** The env var names this agent holds that the sync follows; one that leaves was removed here. */
	envKeys: string[];
}

/**
 * A field sent to the host whose new value has not come back in the host's record yet. Until it
 * does (or `until` passes), the host's old value is not read as a change made there.
 */
export interface LiftSyncEcho {
	before: SyncValue;
	until: number;
}

/** How the person settled one conflict. */
export type LiftSyncResolution =
	| { take: 'host' }
	| { take: 'local' }
	/** A value of their own (a merge they approved). Written here and sent to the host. */
	| { take: 'value'; value: SyncValue };

/** One field the two sides disagree on, waiting for the person. */
export interface LiftSyncConflict {
	id: string;
	/** What a person reads: "Nudge message", "Env var FOO". */
	label: string;
	local: SyncValue;
	host: SyncValue;
	/** Free text two people may both have extended, so a merge of the two makes sense. */
	mergeable: boolean;
	/** True when the field was never compared before (the first sync of this agent). */
	firstSync: boolean;
}

export interface LiftSyncInput {
	local: AgentRecord;
	host: AgentRecord;
	/** How `local` names agents on the host; omit when `local` already uses the host's ids. */
	peerIds?: LiftPeerIdMap;
	baseline?: LiftSyncBaseline;
	awaiting?: Readonly<Record<string, LiftSyncEcho>>;
	resolutions?: Readonly<Record<string, LiftSyncResolution>>;
	/** The host's record says nothing about env (`hostEnvUnknown()`): env vars are left alone. */
	envUnknown?: boolean;
	/**
	 * The host stores the run settings (`agent-run-settings`). Without it they are left alone: such
	 * a host's record lacks them because it never kept them, not because someone cleared them.
	 */
	hostTakesRunSettings?: boolean;
	now: number;
}

/** One host call, and the field ids it settles. */
export interface LiftSyncPush {
	action: PeerAgentAction;
	ids: string[];
	/** `update-agent` only: the ids each patch field carries, for a partly applied update. */
	fieldIds?: Partial<Record<AgentPatchField, string[]>>;
}

/** The values to write onto the local copy. */
export interface LiftSyncPull {
	agent: Record<string, SyncValue>;
	env: Record<string, string | undefined>;
	tabs: Record<string, Record<string, SyncValue>>;
}

export interface LiftSyncPlan {
	pushes: LiftSyncPush[];
	pull: LiftSyncPull;
	/** True when `pull` changes anything. */
	pulls: boolean;
	conflicts: LiftSyncConflict[];
	/** The baseline after this plan, every pushed or conflicting field still at its old value. */
	baseline: LiftSyncBaseline;
	/** Each pushed field's local value (what the host should end at) and the host's value now. */
	pushed: Record<string, { local: SyncValue; host: SyncValue }>;
	/** The fields compared here and found equal. A field that was not compared is not listed. */
	same: string[];
}

// ---------------------------------------------------------------------------
// Field specs
// ---------------------------------------------------------------------------

function str(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

function flag(value: unknown): true | undefined {
	return value === true ? true : undefined;
}

function off(value: unknown): false | undefined {
	return value === false ? false : undefined;
}

function bool(value: unknown): boolean | undefined {
	return typeof value === 'boolean' ? value : undefined;
}

const ADDITIONAL_DIRECTORIES = 'additionalDirectories';

/**
 * The directory grants as one value: a `SyncValue` is a scalar, and a list is compared whole. The
 * text is the same for equal lists, whatever order a record keeps its keys in.
 */
function encodeDirectories(value: unknown): string | undefined {
	const dirs = normalizeAdditionalDirectories(readAdditionalDirectories(value));
	return dirs ? canonicalJson(dirs) : undefined;
}

function decodeDirectories(value: SyncValue): AdditionalDirectory[] | undefined {
	if (typeof value !== 'string') return undefined;
	try {
		return readAdditionalDirectories(JSON.parse(value));
	} catch {
		return undefined;
	}
}

/** A field's value as a person reads it, or undefined when it is not set. */
export function liftSyncValueText(id: string, value: SyncValue | null): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === 'boolean') return value ? 'On' : 'Off';
	if (id !== ADDITIONAL_DIRECTORIES) return String(value);
	return decodeDirectories(value)
		?.map(
			(dir) => `${dir.path} (${accessLabel(dir)})${dir.description ? `: ${dir.description}` : ''}`
		)
		.join('\n');
}

interface AgentFieldSpec {
	/** The record key, also the field id. */
	key: string;
	/** The patch field that carries it. */
	field: AgentPatchField;
	label: string;
	mergeable?: boolean;
	/** `peerIds` is set when the record names agents by this machine's ids (a pointer). */
	read(record: AgentRecord, peerIds?: LiftPeerIdMap): SyncValue;
	/** The patch for a value, or undefined when that value cannot be sent. */
	toPatch(value: SyncValue): AgentPatch | undefined;
	/**
	 * The record value a synced value stands for, when it is not the value itself (a list or an
	 * object carried as text). Without it, the value is written as is.
	 */
	toRecord?(value: SyncValue, record: AgentRecord, peerIds?: LiftPeerIdMap): unknown;
}

// ---------------------------------------------------------------------------
// Peer grants across machines
// ---------------------------------------------------------------------------

/** How a conductor's records name the agents of one host. */
export interface LiftPeerIdMap {
	/** A local agent id to its id on the host, for every agent lifted to that host. */
	toHost: Readonly<Record<string, string>>;
	/** Every agent id the host holds. */
	hostIds: ReadonlySet<string>;
}

/**
 * The id map for one host: the local agents lifted to `peerId` (their pointers), and the agents
 * the host holds.
 */
export function buildLiftPeerIdMap(
	localAgents: readonly Pick<AgentRecord, 'id' | 'liftedTo'>[],
	peerId: string,
	hostAgentIds: Iterable<string>
): LiftPeerIdMap {
	const toHost: Record<string, string> = {};
	for (const agent of localAgents) {
		const pointer = readLiftedTo(agent.liftedTo);
		if (pointer?.peer === peerId) toHost[agent.id] = pointer.agentId;
	}
	return { toHost, hostIds: new Set(hostAgentIds) };
}

/** The id the host knows a peer row's agent by, or undefined when the agent is not on the host. */
export function hostPeerId(sessionId: string, peerIds: LiftPeerIdMap): string | undefined {
	return peerIds.toHost[sessionId] ?? (peerIds.hostIds.has(sessionId) ? sessionId : undefined);
}

/**
 * A pointer's explicit peer rows split by whether the host can honor them: `honored` rewritten to
 * the host's ids, `unhonored` (an agent on this or another machine the host does not hold) as is.
 */
export function splitPeerRowsForHost(
	rows: readonly PeerAgent[] | undefined,
	peerIds: LiftPeerIdMap
): { honored: PeerAgent[]; unhonored: PeerAgent[] } {
	const honored: PeerAgent[] = [];
	const unhonored: PeerAgent[] = [];
	for (const row of rows ?? []) {
		const id = hostPeerId(row.sessionId, peerIds);
		if (id) honored.push({ ...row, sessionId: id });
		else unhonored.push(row);
	}
	return { honored, unhonored };
}

/**
 * The host's rows as a pointer stores them: an agent lifted from here gets its local id back, any
 * other host agent keeps its host id, and the rows the host could not honor are kept after them.
 */
export function peerRowsFromHost(
	hostRows: readonly PeerAgent[] | undefined,
	peerIds: LiftPeerIdMap,
	keep: readonly PeerAgent[]
): PeerAgent[] | undefined {
	const toLocal = new Map(Object.entries(peerIds.toHost).map(([local, host]) => [host, local]));
	const rows = (hostRows ?? []).map((row) => ({
		...row,
		sessionId: toLocal.get(row.sessionId) ?? row.sessionId,
	}));
	return normalizePeerAgents([...rows, ...keep]);
}

function peerRowsOf(record: AgentRecord): PeerAgent[] | undefined {
	const rows = parsePeerAgentRows(record.peerAgents ?? null);
	return rows.ok ? (rows.peerAgents ?? undefined) : undefined;
}

/** Rows as one text, in id order, so the same rows always compare equal. */
function encodePeerRows(rows: readonly PeerAgent[] | undefined): SyncValue {
	const clean = normalizePeerAgents(rows ? [...rows] : undefined);
	if (!clean) return undefined;
	return canonicalJson([...clean].sort((a, b) => a.sessionId.localeCompare(b.sessionId)));
}

function decodePeerRows(value: SyncValue): PeerAgent[] | undefined {
	if (typeof value !== 'string') return undefined;
	try {
		const rows = parsePeerAgentRows(JSON.parse(value) as unknown);
		return rows.ok ? (rows.peerAgents ?? undefined) : undefined;
	} catch {
		// Never written by this module: a damaged value reads as no rows.
		return undefined;
	}
}

/** A grant as a person reads it; the conflict list shows this text. */
const PEER_GRANT_TEXT = {
	read: 'Consult',
	write: 'Delegate',
	both: 'Consult + Delegate',
} as const;

function encodePeerGrant(value: unknown): SyncValue {
	const grant = parsePeerGrantValue(value ?? null);
	if (!grant.ok || !grant.access) return undefined;
	const { read, write } = grant.access;
	return read && write ? PEER_GRANT_TEXT.both : read ? PEER_GRANT_TEXT.read : PEER_GRANT_TEXT.write;
}

function decodePeerGrant(value: SyncValue): PeerAccess | undefined {
	if (value === PEER_GRANT_TEXT.both) return { read: true, write: true };
	if (value === PEER_GRANT_TEXT.read) return { read: true, write: false };
	if (value === PEER_GRANT_TEXT.write) return { read: false, write: true };
	return undefined;
}

function peerGrantSpec(key: PeerGrantField, label: string): AgentFieldSpec {
	return {
		key,
		field: key,
		label,
		read: (record) => encodePeerGrant(record[key]),
		toPatch: (value) => ({ [key]: decodePeerGrant(value) ?? null }) as AgentPatch,
		toRecord: (value) => decodePeerGrant(value),
	};
}

/** A field cleared with `null` on the host. */
function nullable(
	key: string,
	field: AgentPatchField,
	label: string,
	read: (value: unknown) => SyncValue = str,
	mergeable = false
): AgentFieldSpec {
	return {
		key,
		field,
		label,
		mergeable,
		read: (record) => read(record[key]),
		toPatch: (value) => ({ [field]: value ?? null }) as AgentPatch,
	};
}

const AGENT_FIELDS: readonly AgentFieldSpec[] = [
	{
		key: 'name',
		field: 'name',
		label: 'Name',
		read: (record) => str(record.name),
		toPatch: (value) => (typeof value === 'string' ? { name: value } : undefined),
	},
	{
		key: 'toolType',
		field: 'provider',
		label: 'Provider',
		read: (record) => str(record.toolType),
		toPatch: (value) => (typeof value === 'string' ? { provider: value } : undefined),
	},
	{
		key: 'cwd',
		field: 'cwd',
		label: 'Working directory',
		read: (record) => liftRemoteCwd(record) || undefined,
		toPatch: (value) => (typeof value === 'string' ? { cwd: value } : undefined),
	},
	{
		key: 'autoRunFolderPath',
		field: 'autoRunFolderPath',
		label: 'Auto Run folder',
		read: (record) => liftedAutoRunFolder(record, liftRemoteCwd(record)),
		// An empty folder is the host's default, `.maestro/playbooks` under the working directory.
		toPatch: (value) => ({ autoRunFolderPath: typeof value === 'string' ? value : '' }),
	},
	nullable('customModel', 'model', 'Model'),
	nullable('customEffort', 'effort', 'Effort'),
	nullable('customContextWindow', 'contextWindow', 'Context window', (value) =>
		typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
	),
	nullable('contextWindowSource', 'contextWindowSource', 'Context window source'),
	nullable('customPath', 'customPath', 'Custom path'),
	nullable('customArgs', 'customArgs', 'Custom arguments', str, true),
	nullable('nudgeMessage', 'nudgeMessage', 'Nudge message', str, true),
	nullable('newSessionMessage', 'newSessionMessage', 'New session message', str, true),
	{
		key: 'bookmarked',
		field: 'bookmarked',
		label: 'Bookmark',
		read: (record) => flag(record.bookmarked),
		toPatch: (value) => ({ bookmarked: value === true }),
	},
	nullable('enableMaestroP', 'enableMaestroP', 'Token source (maestro-p)', bool),
	nullable('maestroPMode', 'maestroPMode', 'Token source mode', (value) =>
		value === 'interactive' || value === 'dynamic' ? value : undefined
	),
	// Both transports are meaningful: `app-server` is the default when unset,
	// while an explicit `exec` opts out and must sync to and from the host.
	nullable('codexTransport', 'codexTransport', 'Codex transport', (value) =>
		isCodexTransport(value) ? value : undefined
	),
	nullable('harnessControlMode', 'harnessControlMode', 'Harness control mode', (value) =>
		isHarnessControlMode(value) && value !== 'current' ? value : undefined
	),
	{
		key: 'peerAgents',
		field: 'peerAgents',
		label: 'Peer agents',
		// Only the rows the host can honor, in its ids; the rest never leave this machine.
		read: (record, peerIds) => {
			const rows = peerRowsOf(record);
			return encodePeerRows(peerIds ? splitPeerRowsForHost(rows, peerIds).honored : rows);
		},
		toPatch: (value) => ({ peerAgents: decodePeerRows(value) ?? null }),
		toRecord: (value, record, peerIds) => {
			const rows = decodePeerRows(value);
			if (!peerIds) return rows;
			return peerRowsFromHost(
				rows,
				peerIds,
				splitPeerRowsForHost(peerRowsOf(record), peerIds).unhonored
			);
		},
	},
	peerGrantSpec('groupPeerAccess', 'Group peer grant'),
	peerGrantSpec('worktreePeerAccess', 'Worktree peer grant'),
	peerGrantSpec('allPeerAccess', 'All-agents peer grant'),
	nullable('peerDescription', 'peerDescription', 'How peers see this agent', str, true),
	{
		key: ADDITIONAL_DIRECTORIES,
		field: 'additionalDirectories',
		label: 'Additional directories',
		read: (record) => encodeDirectories(record.additionalDirectories),
		toPatch: (value) => ({ additionalDirectories: decodeDirectories(value) ?? null }),
	},
	// Agent Resilience is on unless it was switched off (`resilienceEnabled()`), so on reads as unset.
	nullable(
		'retryOnAvailabilityErrors',
		'retryOnAvailabilityErrors',
		'Agent Resilience: outages',
		off
	),
	nullable('retryOnTokenExhaustion', 'retryOnTokenExhaustion', 'Agent Resilience: quota', off),
	nullable('codexAutoResetOnExhaustion', 'codexAutoResetOnExhaustion', 'Codex auto reset', flag),
	{
		key: 'cyberAccessProgram',
		field: 'cyberAccessProgram',
		label: 'Cyber access program',
		// A host refuses one on any other provider, and with it the whole update.
		read: (record) =>
			record.toolType === 'codex' && isCodexCyberAccessProgram(record.cyberAccessProgram)
				? record.cyberAccessProgram
				: undefined,
		toPatch: (value) => ({
			cyberAccessProgram: isCodexCyberAccessProgram(value) ? value : null,
		}),
	},
];

const AGENT_FIELD_BY_KEY = new Map(AGENT_FIELDS.map((spec) => [spec.key, spec]));

// ---------------------------------------------------------------------------
// The Federation decision for every setting a host can be asked to change
// ---------------------------------------------------------------------------

/**
 * Where a setting of a hosted agent lives:
 * - `shared`: on the host. Every conductor sees it; this sync sends and takes it.
 * - `personal`: each conductor's own, sent with that conductor's messages (`TurnOverrides`) and
 *   never written to the host.
 * - `machine`: means something only on one machine (a Left Bar group, an SSH setting, a binary
 *   path here). Never sent.
 */
export type FederationSettingScope = 'shared' | 'personal' | 'machine';

export interface FederationSettingRule {
	scope: FederationSettingScope;
	/** Why, for the next person who reads this table. */
	why: string;
}

/**
 * Every field `agents.update` takes, with its Federation decision. A `Record` over
 * `AgentPatchField`, so a field added to `AgentPatch` does not compile until someone decides
 * here; a `shared` one must also have a spec in `AGENT_FIELDS` (or be `env`), which a test checks.
 * Read `docs/agent-guides/FEDERATION.md` before changing a row.
 */
export const AGENT_PATCH_FEDERATION: Readonly<Record<AgentPatchField, FederationSettingRule>> = {
	name: { scope: 'shared', why: 'Every conductor names the agent the same way.' },
	cwd: { scope: 'shared', why: 'The directory the provider runs in, on the host.' },
	groupId: {
		scope: 'machine',
		why: 'Left Bar groups are per machine; the host has its own group ids.',
	},
	provider: { scope: 'shared', why: 'The host runs the provider.' },
	model: { scope: 'shared', why: 'The agent default; a tab override is personal.' },
	effort: { scope: 'shared', why: 'The agent default; a tab override is personal.' },
	contextWindow: { scope: 'shared', why: 'Part of how the host runs every turn.' },
	customPath: {
		scope: 'shared',
		why: 'The provider binary on the host (an SSH agent already used the remote path).',
	},
	customArgs: { scope: 'shared', why: 'Arguments for the provider the host runs.' },
	env: {
		scope: 'shared',
		why: 'Per variable name, and only names this agent set; secrets only when the host holds them.',
	},
	ssh: {
		scope: 'machine',
		why: 'A hosted agent runs on the host; SSH settings would point it back out.',
	},
	autoRunFolderPath: {
		scope: 'shared',
		why: 'Only a folder inside the working directory; elsewhere is a path the host may not share.',
	},
	nudgeMessage: { scope: 'shared', why: 'Added to every turn the host runs.' },
	newSessionMessage: {
		scope: 'shared',
		why: 'Added to the first turn of every session the host starts.',
	},
	bookmarked: { scope: 'shared', why: 'The host keeps the bookmark, so every conductor sees it.' },
	contextWindowSource: { scope: 'shared', why: 'Provenance of the shared context window.' },
	enableMaestroP: { scope: 'shared', why: 'The token source the host runs turns with.' },
	maestroPMode: { scope: 'shared', why: 'The token source the host runs turns with.' },
	maestroPPath: { scope: 'machine', why: 'A binary path on one machine.' },
	codexTransport: { scope: 'shared', why: 'How the host runs Codex turns.' },
	harnessControlMode: { scope: 'shared', why: 'How the host drives the provider.' },
	peerAgents: {
		scope: 'shared',
		why: "Only rows for agents on the host, in the host's ids; a row for an agent elsewhere stays here, not honored.",
	},
	groupPeerAccess: {
		scope: 'shared',
		why: "The host's turns reach the other agents in its group of this agent.",
	},
	worktreePeerAccess: {
		scope: 'shared',
		why: "The host's turns reach this agent's worktree family on the host.",
	},
	allPeerAccess: {
		scope: 'shared',
		why: "The host's turns reach every other agent on the host.",
	},
	peerDescription: { scope: 'shared', why: 'Every agent that reaches this one reads it.' },
	sessionKind: {
		scope: 'machine',
		why: 'Studio Left Bar organization (quick thread vs long-lasting agent) belongs to each machine.',
	},
	// Never sent from here. `maestro-cli` beside a host sets the host's own.
	autoDrive: {
		scope: 'personal',
		why: 'Your standing answers: this Maestro reads the reply when a turn ends on the host, on a model it can reach, and answers for you.',
	},
	remoteBrowserTunnel: {
		scope: 'machine',
		why: 'Browser tabs open on the computer that shows them, so each one decides how its own load.',
	},
	additionalDirectories: {
		scope: 'shared',
		why: 'What the provider on the host may reach; the host leaves out a directory it does not have.',
	},
	retryOnAvailabilityErrors: {
		scope: 'shared',
		why: 'The host runs the turn, so the host sends it again after an outage.',
	},
	retryOnTokenExhaustion: {
		scope: 'shared',
		why: 'The host runs the turn, so the host sends it again when the quota is back.',
	},
	codexAutoResetOnExhaustion: {
		scope: 'shared',
		why: "It spends the reset credits of the host's Codex account; only a desktop host does that.",
	},
	cyberAccessProgram: { scope: 'shared', why: 'The agent default; a tab override is personal.' },
};

/**
 * Every tab field `tabs.update` takes. The settings are personal: a tab is one conversation several
 * conductors may type into, so each keeps their own choice (`TurnOverrides`, or on screen only).
 * Shared are the conversation itself (`agentSessionId`, which a wizard that ran elsewhere hands the
 * tab) and the tab name, which `tabs.rename` sets.
 */
export const TAB_PATCH_FEDERATION: Readonly<Record<keyof TabPatch, FederationSettingRule>> = {
	model: { scope: 'personal', why: 'Sent with each message as `TurnOverrides.model`.' },
	effort: { scope: 'personal', why: 'Sent with each message as `TurnOverrides.effort`.' },
	cyberAccessProgram: {
		scope: 'personal',
		why: 'Sent with each message as `TurnOverrides.cyberAccessProgram`, like the model it goes with.',
	},
	readOnly: { scope: 'personal', why: 'Sent with each message as `TurnOverrides.readOnly`.' },
	saveToHistory: {
		scope: 'personal',
		why: 'Sent with each message as `TurnOverrides.saveToHistory`.',
	},
	thinking: { scope: 'personal', why: 'How this conductor shows the transcript; never sent.' },
	enterToSend: { scope: 'personal', why: "This conductor's keyboard habit; never sent." },
	agentSessionId: {
		scope: 'shared',
		why: 'The conversation the host resumes on the next turn, for every conductor.',
	},
	mergedContext: {
		scope: 'shared',
		why: "Context the conversation's next turn carries (a merge), whoever sends it.",
	},
	pinnedMessages: {
		scope: 'shared',
		why: 'Marks on the one conversation, like its star; the tab on the host keeps them.',
	},
};

/**
 * Every personal tab choice a message can carry, so a new one is a compile error here too.
 * `autoDrive` says who wrote the message; it is no tab choice.
 */
export const TURN_OVERRIDE_FIELDS: Readonly<
	Record<Exclude<keyof TurnOverrides, 'autoDrive'>, keyof TabPatch>
> = {
	model: 'model',
	effort: 'effort',
	cyberAccessProgram: 'cyberAccessProgram',
	readOnly: 'readOnly',
	saveToHistory: 'saveToHistory',
};

/**
 * Agent settings Edit Agent writes that the host cannot take yet: `AgentPatch` has no field for
 * them, so they stay on this machine and a hosted agent runs without them. Each is a gap to close
 * by adding the field to `AgentPatch`, the host, and `AGENT_PATCH_FEDERATION`.
 */
export const HOSTED_SETTINGS_NOT_YET_SYNCED = {
	customEnvVarsDisabled:
		'Env vars parked with the eye button. No turn reads one, and a value may be a secret, so it stays here; the lift plan names them.',
	tierTargets:
		"Where a low, medium or high task launches; a tier can name this machine's Local Models sources, and the host has no field yet.",
} as const satisfies Readonly<Record<string, string>>;

export type NotYetSyncedSetting = keyof typeof HOSTED_SETTINGS_NOT_YET_SYNCED;

/**
 * Agent settings a conductor keeps that `agents.update` has no field for, on purpose: each means
 * something only to this conductor or this machine, so it is never sent. Edit Agent shows them on
 * a hosted agent with their scope, so a person knows the host does not use them.
 */
export const CONDUCTOR_ONLY_SETTINGS = {
	gatewayUrl: {
		scope: 'machine',
		why: 'A Local Models gateway is a server address as this machine reaches it.',
	},
	runOn: {
		scope: 'machine',
		why: "A model source is one of this machine's Local Models sources.",
	},
	tokenProxyMode: {
		scope: 'machine',
		why: "The Maestro token proxy runs in this machine's Maestro.",
	},
	backgroundRequests: {
		scope: 'machine',
		why: "Routed by this machine's token proxy.",
	},
	tokenProxyRetrieval: {
		scope: 'machine',
		why: "Served by this machine's token proxy.",
	},
	systemOneOptOut: {
		scope: 'machine',
		why: "Governs System One requests made on this machine; a hosted agent's turns ask the host.",
	},
	codexKeepAlive: {
		scope: 'machine',
		why: 'Each Maestro renews the Codex logins its own agents use; the host decides for its own.',
	},
	voiceWakePhrase: {
		scope: 'machine',
		why: "Heard by this machine's microphone.",
	},
	providerConfig: {
		scope: 'machine',
		why: 'Provider options Maestro keeps per provider on this machine, for every agent of it.',
	},
} as const satisfies Readonly<Record<string, FederationSettingRule>>;

export type ConductorOnlySetting = keyof typeof CONDUCTOR_ONLY_SETTINGS;

/** The `agents.update` fields this sync sends and takes (the `shared` rows that have a spec). */
export function syncedAgentPatchFields(): AgentPatchField[] {
	return [...new Set<AgentPatchField>([...AGENT_FIELDS.map((spec) => spec.field), 'env'])];
}

// ---------------------------------------------------------------------------
// Where each setting of a hosted agent lives, for a badge or `show agent --json`
// ---------------------------------------------------------------------------

/** A setting a hosted agent's settings form can show: one row of the three tables above. */
export type FederationFieldId = AgentPatchField | NotYetSyncedSetting | ConductorOnlySetting;

/** A field's scope, or `not-synced` for a setting the host should hold but has no field for. */
export type FederationFieldScope = FederationSettingScope | 'not-synced';

/** What a badge says for each scope. The CLI prints the same words. */
export const FEDERATION_SCOPE_LABELS: Readonly<Record<FederationFieldScope, string>> = {
	shared: 'From host',
	personal: 'Yours only',
	machine: 'This machine',
	'not-synced': 'Not synced yet',
};

/** One setting of a hosted agent: where it lives, and whether it waits on the host or a person. */
export interface FederationFieldStatus {
	field: FederationFieldId;
	scope: FederationFieldScope;
	why: string;
	/** An edit made here that the host has not taken yet. */
	pending: boolean;
	/** This machine and the host both changed it; a person picks (`setConflictsOpen`). */
	conflict: boolean;
}

/** Every field id, in table order: what `show agent --json` reports. */
export const FEDERATION_FIELD_IDS: readonly FederationFieldId[] = [
	...(Object.keys(AGENT_PATCH_FEDERATION) as AgentPatchField[]),
	...(Object.keys(HOSTED_SETTINGS_NOT_YET_SYNCED) as NotYetSyncedSetting[]),
	...(Object.keys(CONDUCTOR_ONLY_SETTINGS) as ConductorOnlySetting[]),
];

function isAgentPatchField(field: string): field is AgentPatchField {
	return Object.prototype.hasOwnProperty.call(AGENT_PATCH_FEDERATION, field);
}

/** A field's scope and the reason, read from the tables. */
export function federationFieldRule(field: FederationFieldId): {
	scope: FederationFieldScope;
	why: string;
} {
	if (isAgentPatchField(field)) return AGENT_PATCH_FEDERATION[field];
	if (field in HOSTED_SETTINGS_NOT_YET_SYNCED) {
		return {
			scope: 'not-synced',
			why: HOSTED_SETTINGS_NOT_YET_SYNCED[field as NotYetSyncedSetting],
		};
	}
	return CONDUCTOR_ONLY_SETTINGS[field as ConductorOnlySetting];
}

/** Whether a sync field id (`customModel`, `env:FOO`, `tab:t1:name`) belongs to a field. */
function carriesSyncId(field: FederationFieldId, id: string): boolean {
	if (field === 'env') return id.startsWith(ENV_PREFIX);
	return AGENT_FIELD_BY_KEY.get(id)?.field === field;
}

/**
 * Where one setting of a hosted agent lives, and whether it waits. `pendingIds` and `conflictIds`
 * are sync field ids, as the settings sync keeps them.
 */
export function describeFederationField(
	field: FederationFieldId,
	state: { pendingIds?: Iterable<string>; conflictIds?: Iterable<string> } = {}
): FederationFieldStatus {
	const rule = federationFieldRule(field);
	const has = (ids: Iterable<string> | undefined) => {
		for (const id of ids ?? []) if (carriesSyncId(field, id)) return true;
		return false;
	};
	return {
		field,
		scope: rule.scope,
		why: rule.why,
		pending: rule.scope === 'shared' && has(state.pendingIds),
		conflict: rule.scope === 'shared' && has(state.conflictIds),
	};
}

/** Every setting of a hosted agent, in table order. */
export function describeFederationFields(
	state: { pendingIds?: Iterable<string>; conflictIds?: Iterable<string> } = {}
): FederationFieldStatus[] {
	const pendingIds = [...(state.pendingIds ?? [])];
	const conflictIds = [...(state.conflictIds ?? [])];
	return FEDERATION_FIELD_IDS.map((field) =>
		describeFederationField(field, { pendingIds, conflictIds })
	);
}

/**
 * The sync field ids of a pointer that changed here and have not reached the host: each differs
 * from the value both sides last agreed on. A field never compared is not counted (the first sync
 * asks about it as a conflict instead).
 */
export function liftSyncPendingIds(
	local: AgentRecord,
	baseline: LiftSyncBaseline | undefined,
	peerIds?: LiftPeerIdMap
): string[] {
	if (!baseline) return [];
	const values = liftSyncAgentValues(local, peerIds);
	const ids = new Set([...Object.keys(values), ...baseline.envKeys.map(envId)]);
	return [...ids].filter(
		(id) => id in baseline.values && values[id] !== fromStored(baseline.values[id])
	);
}

/** The settings an import cannot carry; a lift sends them right after it (`liftFollowUpPatch`). */
const IMPORT_GAP_KEYS: ReadonlySet<string> = new Set([
	'bookmarked',
	'enableMaestroP',
	'maestroPMode',
	'codexTransport',
	'harnessControlMode',
	'contextWindowSource',
	'peerAgents',
	...PEER_GRANT_FIELDS,
	'peerDescription',
	...AGENT_RUN_SETTINGS,
]);

/**
 * The part of an agent's settings `agents.import` does not carry, as the update a lift sends right
 * after the import, so the hosted copy starts complete and the first sync finds nothing to ask.
 * `peerIds` rewrites peer rows to the host's ids (a row the host cannot honor stays here).
 * Undefined when the agent sets none of them.
 */
export function liftFollowUpPatch(
	agent: AgentRecord,
	peerIds?: LiftPeerIdMap
): AgentPatch | undefined {
	let patch: AgentPatch = {};
	for (const spec of AGENT_FIELDS) {
		if (!IMPORT_GAP_KEYS.has(spec.key)) continue;
		const value = spec.read(agent, peerIds);
		if (value === undefined) continue;
		const part = spec.toPatch(value);
		if (part) patch = { ...patch, ...part };
	}
	return Object.keys(patch).length > 0 ? patch : undefined;
}

/** The only tab field all conductors share; the rest are each conductor's own. */
const TAB_NAME_KEY = 'name';

// ---------------------------------------------------------------------------
// Field ids
// ---------------------------------------------------------------------------

const ENV_PREFIX = 'env:';
const TAB_PREFIX = 'tab:';

function envId(key: string): string {
	return `${ENV_PREFIX}${key}`;
}

function tabFieldId(tab: string, key: string): string {
	return `${TAB_PREFIX}${tab}:${key}`;
}

/** What a person reads for a field id, in a conflict list or `maestro-cli federation conflicts`. */
export function liftSyncFieldLabel(id: string): string {
	if (id.startsWith(ENV_PREFIX)) return `Env var ${id.slice(ENV_PREFIX.length)}`;
	if (id.startsWith(TAB_PREFIX)) return 'Tab name';
	return AGENT_FIELD_BY_KEY.get(id)?.label ?? id;
}

/** The env vars a record sets, blank names and values dropped (blank means unset). */
function envOf(record: AgentRecord): Record<string, string> {
	const env: Record<string, string> = {};
	const raw = record.customEnvVars;
	if (!raw || typeof raw !== 'object') return env;
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value !== 'string' || isBlankEnvKey(key) || isBlankEnvValue(value)) continue;
		env[key] = value;
	}
	return env;
}

/** The env var names the host says it holds and does not show, or undefined when it reported none. */
function envWithheldBy(host: AgentRecord): string[] | undefined {
	const names: unknown = host.customEnvVarsWithheld;
	return isEnvKeepList(names) ? names : undefined;
}

/**
 * Whether a host's record says nothing about the agent's env. A headless host sends its records
 * whole, so "no env" there is an answer. A desktop host strips env from what it sends unless it
 * reports it (`customEnvVarsWithheld`), so without that report, and from a host whose kind is not
 * known, an empty env must not be read as one.
 */
export function hostEnvUnknown(hostKind: HostKind | undefined, host: AgentRecord): boolean {
	if (envWithheldBy(host)) return false;
	return hostKind !== 'headless' && hostKind !== 'in-process';
}

/** Whether `id` is an env var whose value on the host cannot be read, so nothing settles it. */
export function isUnreadHostEnv(id: string, host: AgentRecord, envUnknown: boolean): boolean {
	if (!id.startsWith(ENV_PREFIX)) return false;
	return envUnknown || envWithheldBy(host)?.includes(id.slice(ENV_PREFIX.length)) === true;
}

export function fromStored(value: StoredSyncValue | undefined): SyncValue {
	return value === null ? undefined : value;
}

export function toStored(value: SyncValue): StoredSyncValue {
	return value === undefined ? null : value;
}

/**
 * Every shared agent setting of a record by field id (`env:NAME` for env vars), normalized. A
 * caller that edits a hosted agent compares the edited record with the host's through this.
 * `peerIds`: the record names agents by this machine's ids (a pointer).
 */
export function liftSyncAgentValues(
	record: AgentRecord,
	peerIds?: LiftPeerIdMap
): Record<string, SyncValue> {
	const values: Record<string, SyncValue> = {};
	for (const spec of AGENT_FIELDS) values[spec.key] = spec.read(record, peerIds);
	for (const [key, value] of Object.entries(envOf(record))) values[envId(key)] = value;
	return values;
}

/**
 * A pull that writes every shared setting of `host` onto a local copy. A Left Bar row added from a
 * host's roster starts from it, so the first sync finds both sides equal instead of a conflict on
 * every field the new row left at its default.
 */
export function hostSettingsPull(host: AgentRecord): LiftSyncPull {
	const pull: LiftSyncPull = { agent: {}, env: {}, tabs: {} };
	for (const spec of AGENT_FIELDS) pull.agent[spec.key] = spec.read(host);
	for (const [key, value] of Object.entries(envOf(host))) pull.env[key] = value;
	return pull;
}

/**
 * The host's record with some field values replaced: the local copy a set of pending edits on a
 * mirrored agent stands for. Unset values remove the field.
 */
export function overlaySyncValues(
	host: AgentRecord,
	values: Readonly<Record<string, StoredSyncValue>>
): AgentRecord {
	const agent: Record<string, SyncValue> = {};
	const env: Record<string, string | undefined> = {};
	for (const [id, stored] of Object.entries(values)) {
		const value = fromStored(stored);
		if (id.startsWith(ENV_PREFIX)) {
			env[id.slice(ENV_PREFIX.length)] = typeof value === 'string' ? value : undefined;
		} else if (AGENT_FIELD_BY_KEY.has(id)) {
			agent[id] = value;
		}
	}
	return applyLiftSyncPull(host, { agent, env, tabs: {} });
}

// ---------------------------------------------------------------------------
// The merge
// ---------------------------------------------------------------------------

type Decision = 'same' | 'push' | 'pull' | 'wait' | 'conflict';

/** Plan the sync of one hosted agent's local copy. */
export function planLiftedSettingsSync(input: LiftSyncInput): LiftSyncPlan {
	const { local, host, now } = input;
	const prior = input.baseline;
	const awaiting = input.awaiting ?? {};
	const resolutions = input.resolutions ?? {};
	const values: LiftSyncBaseline['values'] = { ...(prior?.values ?? {}) };
	const pushed: LiftSyncPlan['pushed'] = {};
	const pull: LiftSyncPull = { agent: {}, env: {}, tabs: {} };
	const conflicts: LiftSyncConflict[] = [];
	const same: string[] = [];
	/** Fields never compared before whose missing value is known to be "unset", not a difference. */
	const added = new Set<string>();
	/**
	 * A field followed only since a later build, on an agent synced before: whichever side has no
	 * value never had one, so the other side's is sent or taken instead of asked about.
	 */
	const meetNewField = (id: string, l: SyncValue, r: SyncValue) => {
		if (!prior || id in prior.values || (l !== undefined && r !== undefined)) return;
		added.add(id);
		values[id] = null;
	};
	let pulls = false;

	/**
	 * Decide one field and record its baseline. `canPush` false: this side's value cannot be sent,
	 * so the host's stands. Answers the value to push or pull (a resolution may supply its own).
	 */
	const decide = (
		id: string,
		l: SyncValue,
		r: SyncValue,
		canPush: (value: SyncValue) => boolean,
		mergeable: boolean
	): { decision: Decision; value: SyncValue } => {
		const resolution = resolutions[id];
		if (l === r && !(resolution?.take === 'value' && resolution.value !== l)) {
			values[id] = toStored(l);
			same.push(id);
			return { decision: 'same', value: l };
		}
		const known = prior !== undefined && (id in prior.values || added.has(id));
		if (resolution) {
			if (resolution.take === 'host') {
				values[id] = toStored(r);
				pulls = true;
				return { decision: 'pull', value: r };
			}
			const chosen = resolution.take === 'local' ? l : resolution.value;
			if (!canPush(chosen)) {
				values[id] = toStored(r);
				pulls = true;
				return { decision: 'pull', value: r };
			}
			if (known) values[id] = prior.values[id] ?? null;
			else delete values[id];
			pushed[id] = { local: chosen, host: r };
			if (chosen !== l) {
				// A merged value is written here as well, so this copy shows what was sent.
				pulls = true;
			}
			return { decision: 'push', value: chosen };
		}
		const echo = awaiting[id];
		if (echo && now < echo.until && r === echo.before) return { decision: 'wait', value: l };
		if (!known) {
			conflicts.push({
				id,
				label: liftSyncFieldLabel(id),
				local: l,
				host: r,
				mergeable,
				firstSync: true,
			});
			return { decision: 'conflict', value: l };
		}
		const b = fromStored(prior.values[id]);
		const localMoved = l !== b;
		const hostMoved = r !== b;
		if (localMoved && hostMoved) {
			conflicts.push({
				id,
				label: liftSyncFieldLabel(id),
				local: l,
				host: r,
				mergeable,
				firstSync: false,
			});
			return { decision: 'conflict', value: l };
		}
		if (localMoved && canPush(l)) {
			pushed[id] = { local: l, host: r };
			return { decision: 'push', value: l };
		}
		values[id] = toStored(r);
		pulls = true;
		return { decision: 'pull', value: r };
	};

	const pushes: LiftSyncPush[] = [];

	// -- agent fields --------------------------------------------------------
	let agentPatch: AgentPatch = {};
	const agentIds: string[] = [];
	const fieldIds: Partial<Record<AgentPatchField, string[]>> = {};
	for (const spec of AGENT_FIELDS) {
		if (isAgentRunSetting(spec.key) && !input.hostTakesRunSettings) continue;
		const l = spec.read(local, input.peerIds);
		const r = spec.read(host);
		if (isAgentRunSetting(spec.key)) meetNewField(spec.key, l, r);
		const { decision, value } = decide(
			spec.key,
			l,
			r,
			(candidate) => spec.toPatch(candidate) !== undefined,
			spec.mergeable === true
		);
		if (decision === 'push') {
			const patch = spec.toPatch(value);
			if (!patch) continue;
			agentPatch = { ...agentPatch, ...patch };
			agentIds.push(spec.key);
			fieldIds[spec.field] = [...(fieldIds[spec.field] ?? []), spec.key];
			if (value !== l) pull.agent[spec.key] = value;
		} else if (decision === 'pull') {
			pull.agent[spec.key] = value;
		}
	}

	// -- env vars, one field per name ----------------------------------------
	const localEnv = envOf(local);
	const hostEnv = envOf(host);
	const withheld = envWithheldBy(host);
	const followed = new Set(prior?.envKeys ?? []);
	const scope = new Set([...Object.keys(localEnv), ...followed]);
	const envKeys: string[] = [];
	const envChanges: Record<string, string | undefined> = {};
	for (const key of [...scope].sort()) {
		if (input.envUnknown === true || withheld?.includes(key)) {
			// Nothing to compare with: what was followed stays followed. A name found here before the
			// first comparison is followed too, so it is not taken for one added later.
			if (!prior || followed.has(key)) envKeys.push(key);
			continue;
		}
		if (isSecretEnvKey(key) && !(key in hostEnv)) continue;
		const id = envId(key);
		// A var added here since the last sync, which the host has never had: sent, not asked about.
		if (prior && !followed.has(key) && !(id in prior.values) && !(key in hostEnv)) {
			added.add(id);
			values[id] = null;
		}
		const { decision, value } = decide(id, localEnv[key], hostEnv[key], () => true, false);
		let after: SyncValue = localEnv[key];
		if (decision === 'push') {
			envChanges[key] = typeof value === 'string' ? value : undefined;
			if (value !== localEnv[key]) pull.env[key] = envChanges[key];
		} else if (decision === 'pull') {
			pull.env[key] = typeof value === 'string' ? value : undefined;
			after = value;
		}
		const keepsKey =
			decision === 'push' || decision === 'wait' || decision === 'conflict'
				? true
				: after !== undefined;
		if (keepsKey) envKeys.push(key);
	}
	const envChangeKeys = Object.keys(envChanges);
	if (envChangeKeys.length > 0) {
		// The patch replaces the host's whole map, so what this agent does not follow is kept, and
		// the host is told to keep what it did not show.
		const next: Record<string, string> = {};
		const raw = host.customEnvVars;
		if (raw && typeof raw === 'object') {
			for (const [key, value] of Object.entries(raw)) {
				if (typeof value === 'string') next[key] = value;
			}
		}
		for (const key of envChangeKeys) {
			const value = envChanges[key];
			if (value === undefined) delete next[key];
			else next[key] = value;
		}
		agentPatch = {
			...agentPatch,
			env: Object.keys(next).length > 0 ? next : null,
			...(withheld ? { envKeep: withheld } : {}),
		};
		const ids = envChangeKeys.map(envId);
		agentIds.push(...ids);
		fieldIds.env = ids;
	}
	if (agentIds.length > 0) {
		pushes.push({ action: { kind: 'update-agent', patch: agentPatch }, ids: agentIds, fieldIds });
	}

	// -- tab names, for tabs both sides hold -----------------------------------
	const hostTabs = new Map(visibleAiTabsOf(host).map((tab) => [tab.id, tab]));
	for (const localTab of visibleAiTabsOf(local)) {
		const hostTab = hostTabs.get(localTab.id);
		if (!hostTab) continue;
		const id = tabFieldId(localTab.id, TAB_NAME_KEY);
		const l = str(localTab.name);
		const r = str(hostTab.name);
		const { decision, value } = decide(id, l, r, () => true, false);
		if (decision === 'push') {
			// An empty name clears it, so the tab shows its session id label again.
			pushes.push({
				action: {
					kind: 'rename-tab',
					tabId: localTab.id,
					name: typeof value === 'string' ? value : '',
				},
				ids: [id],
			});
			if (value !== l) (pull.tabs[localTab.id] ??= {})[TAB_NAME_KEY] = value;
		} else if (decision === 'pull') {
			(pull.tabs[localTab.id] ??= {})[TAB_NAME_KEY] = value;
		}
	}

	return { pushes, pull, pulls, conflicts, baseline: { values, envKeys }, pushed, same };
}

/**
 * The baseline once the host settled some pushed fields: each takes its pushed value, so a field
 * the host refused reads as a change made here next time and the host's value comes back here.
 */
export function settleLiftSyncBaseline(
	plan: LiftSyncPlan,
	baseline: LiftSyncBaseline,
	ids: readonly string[]
): LiftSyncBaseline {
	const values = { ...baseline.values };
	for (const id of ids) {
		const entry = plan.pushed[id];
		if (entry) values[id] = toStored(entry.local);
	}
	return { values, envKeys: baseline.envKeys };
}

/**
 * Write values onto a local agent record (the Session in the renderer). `peerIds`: the record
 * names agents by this machine's ids (a pointer), so the host's peer rows are translated back.
 */
export function applyLiftSyncPull<T extends AgentRecord>(
	agent: T,
	pull: LiftSyncPull,
	peerIds?: LiftPeerIdMap
): T {
	const next: Record<string, unknown> = { ...agent };
	const setOrDelete = (target: Record<string, unknown>, key: string, value: unknown) => {
		if (value === undefined) delete target[key];
		else target[key] = value;
	};
	for (const [key, synced] of Object.entries(pull.agent)) {
		const spec = AGENT_FIELD_BY_KEY.get(key);
		const value = spec?.toRecord ? spec.toRecord(synced, agent, peerIds) : synced;
		if (key === 'cwd') {
			// The working directory lives where `liftRemoteCwd()` read it: the SSH override if set.
			const ssh = next.sessionSshRemoteConfig as Record<string, unknown> | undefined;
			if (
				ssh?.enabled &&
				typeof ssh.workingDirOverride === 'string' &&
				ssh.workingDirOverride.trim()
			) {
				next.sessionSshRemoteConfig = { ...ssh, workingDirOverride: value };
				continue;
			}
		}
		if (key === ADDITIONAL_DIRECTORIES) {
			setOrDelete(next, key, decodeDirectories(value as SyncValue));
			continue;
		}
		setOrDelete(next, key, value);
	}
	const envKeys = Object.keys(pull.env);
	if (envKeys.length > 0) {
		const env: Record<string, unknown> =
			next.customEnvVars && typeof next.customEnvVars === 'object'
				? { ...(next.customEnvVars as Record<string, unknown>) }
				: {};
		for (const key of envKeys) setOrDelete(env, key, pull.env[key]);
		if (Object.keys(env).length > 0) next.customEnvVars = env;
		else delete next.customEnvVars;
	}
	const tabEdits = Object.entries(pull.tabs);
	if (tabEdits.length > 0 && Array.isArray(next.aiTabs)) {
		next.aiTabs = (next.aiTabs as AITabRecord[]).map((tab) => {
			const edits = pull.tabs[tab.id];
			if (!edits) return tab;
			const edited: Record<string, unknown> = { ...tab };
			for (const [key, value] of Object.entries(edits)) setOrDelete(edited, key, value);
			return edited as AITabRecord;
		});
	}
	return next as T;
}

/** Read a stored baseline, or undefined for a malformed one (the sync then starts over). */
export function readLiftSyncBaseline(value: unknown): LiftSyncBaseline | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const { values, envKeys } = value as Record<string, unknown>;
	const clean = readStoredSyncValues(values);
	if (!clean) return undefined;
	const keys = Array.isArray(envKeys)
		? envKeys.filter((key): key is string => typeof key === 'string')
		: [];
	return { values: clean, envKeys: keys };
}

/** Read a stored `{ id: value }` map, or undefined when it is not one. Bad entries are dropped. */
export function readStoredSyncValues(value: unknown): Record<string, StoredSyncValue> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const clean: Record<string, StoredSyncValue> = {};
	for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
		if (
			entry === null ||
			typeof entry === 'string' ||
			typeof entry === 'boolean' ||
			(typeof entry === 'number' && Number.isFinite(entry))
		) {
			clean[id] = entry;
		}
	}
	return clean;
}
