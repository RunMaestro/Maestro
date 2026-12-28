/**
 * What one ACP agent can do, read from the protocol instead of a table.
 *
 * Capabilities have two layers. The floor is the `acp` entry in `AGENT_CAPABILITIES`:
 * what Maestro's own transport guarantees for any agent. The negotiated layer is what
 * one agent reported in `initialize` and in its live sessions. Two `acp` agents can
 * differ, so that layer is kept per launch identity ({@link acpLaunchId}).
 *
 * A capability nobody reported is NOT supported. Everything here reads data that an
 * arbitrary program sent, so a field counts only when it has the protocol's own shape.
 */

import { buildSnapshotKey } from '../agentCapabilities';
import { stripBlankEnvVars } from '../agentEnvironment';
import { canonicalJson } from '../canonicalJson';
import { textFingerprint } from '../dataview/textFingerprint';
import { asRecord, isRecord } from '../typeGuards';
import type { AgentCapabilities } from '../types';

/** The capabilities an ACP agent can report. Every other field stays at the floor. */
const NEGOTIATED_CAPABILITIES = [
	'supportsResume',
	'supportsReadOnlyMode',
	'supportsImageInput',
	'supportsImageInputOnResume',
	'supportsSlashCommands',
	'supportsSessionStorage',
	'supportsCostTracking',
	'supportsUsageStats',
	'supportsModelSelection',
	'supportsAdditionalDirectories',
] as const satisfies readonly (keyof AgentCapabilities)[];

export type NegotiatedAcpCapabilities = Record<(typeof NEGOTIATED_CAPABILITIES)[number], boolean>;

/** What only a live session shows. A field left out was not seen. */
export interface AcpObservedSession {
	/** An `available_commands_update` arrived. */
	commands?: boolean;
	/** A `usage_update` arrived, or a prompt response carried token usage. */
	usage?: boolean;
	/** A `usage_update` carried `cost`. */
	cost?: boolean;
	/** Ids of the models the session offers. Empty when it has no choice of model. */
	models?: readonly string[];
	/** The effort levels it offers for its current model. */
	efforts?: readonly string[];
	/** The session modes it offers. */
	modes?: readonly AcpModeChoice[];
}

export interface AcpModeChoice {
	id: string;
	name: string;
}

/** The mode of one tab of an ACP agent, and the modes it can be put in. */
export interface AcpTabMode {
	modes: AcpModeChoice[];
	/** Null until the tab's session said which mode it is in. */
	current: string | null;
}

export const ACP_MODE_CHANGED_CHANNEL = 'tabs:acpModeChanged';

/** What {@link ACP_MODE_CHANGED_CHANNEL} carries. */
export interface AcpTabModeChange {
	agentId: string;
	tabId: string;
	modeId: string;
}

/** The negotiated layer as a capability snapshot stores it. */
export interface AcpCapabilityRecord {
	negotiated: NegotiatedAcpCapabilities;
	/** Kept so a new handshake does not forget what an earlier session showed (never its modes). */
	observed: AcpObservedSession;
}

/**
 * Map an `initialize` response and a live session to Maestro's capabilities.
 *
 * `readOnlyModeId` is the mode the agent's preset documents as read-only. ACP v1 has
 * no enforceable read-only setting, so Read-Only needs that id AND the agent offering
 * the mode.
 */
export function deriveAcpCapabilities(
	initializeResult: unknown,
	observed: AcpObservedSession = {},
	readOnlyModeId?: string
): NegotiatedAcpCapabilities {
	const agent = asRecord(asRecord(initializeResult)?.agentCapabilities);
	const session = asRecord(agent?.sessionCapabilities);
	const loadSession = agent?.loadSession === true;
	const images = asRecord(agent?.promptCapabilities)?.image === true;
	return {
		// A session capability is an object when supported (`{}`), else null or absent.
		supportsResume: loadSession || isRecord(session?.resume),
		supportsSessionStorage: loadSession && isRecord(session?.list),
		supportsAdditionalDirectories: isRecord(session?.additionalDirectories),
		supportsImageInput: images,
		supportsImageInputOnResume: images,
		supportsSlashCommands: observed.commands === true,
		supportsUsageStats: observed.usage === true,
		supportsCostTracking: observed.cost === true,
		supportsModelSelection: (observed.models?.length ?? 0) > 0,
		supportsReadOnlyMode:
			!!readOnlyModeId && !!observed.modes?.some(({ id }) => id === readOnlyModeId),
	};
}

/**
 * The only merge of the two layers. Without a negotiated layer it answers `floor`
 * itself, so every other provider keeps the same object. The layer can only add a
 * capability from {@link NEGOTIATED_CAPABILITIES}: a stored snapshot cannot turn on
 * something ACP does not negotiate, such as batch mode.
 */
export function mergeAgentCapabilities(
	floor: AgentCapabilities,
	negotiated: Partial<NegotiatedAcpCapabilities> | null | undefined
): AgentCapabilities {
	if (!negotiated) return floor;
	const merged = { ...floor };
	for (const capability of NEGOTIATED_CAPABILITIES) {
		if (negotiated[capability] === true) merged[capability] = true;
	}
	return merged;
}

/** The agent fields that decide which program an `acp` agent runs, and how. */
export interface AcpLaunchSettings {
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	acpPresetId?: string;
}

/**
 * The launch identity of an `acp` agent, used as the agent id of its capability
 * snapshot. The snapshot key adds the SSH remote (`buildSnapshotKey()`).
 *
 * Only the NAMES of the environment variables count, because a value can be a secret.
 * The parts are hashed, because an argument can hold a secret too and the key is
 * written to disk and sent to every client. The preset counts because it names the
 * read-only mode: two agents with one command but different presets must not share
 * Read-Only.
 */
export function acpLaunchId(settings: AcpLaunchSettings): string {
	const identity = canonicalJson({
		command: settings.customPath?.trim() ?? '',
		args: settings.customArgs?.trim() ?? '',
		envKeys: Object.keys(stripBlankEnvVars(settings.customEnvVars)).sort(),
		preset: settings.acpPresetId ?? '',
	});
	return `acp@${textFingerprint(identity)}`;
}

/** The agent fields that decide its capabilities. Every agent record has them. */
export interface CapabilityAgent extends AcpLaunchSettings {
	toolType: string;
	sessionSshRemoteConfig?: { enabled?: boolean; remoteId?: string | null } | null;
	/** Set on an agent that another station runs. */
	liftedTo?: unknown;
}

/** True when an `acp` agent's saved settings no longer start the process they started before. */
export function acpLaunchChanged(
	before: CapabilityAgent & { cwd?: string },
	after: CapabilityAgent & { cwd?: string }
): boolean {
	if (before.toolType !== 'acp') return false;
	const launch = (agent: CapabilityAgent & { cwd?: string }) =>
		canonicalJson({
			toolType: agent.toolType,
			cwd: agent.cwd ?? '',
			command: agent.customPath?.trim() ?? '',
			args: agent.customArgs?.trim() ?? '',
			env: stripBlankEnvVars(agent.customEnvVars) ?? {},
			remote: agent.sessionSshRemoteConfig?.enabled ? agent.sessionSshRemoteConfig.remoteId : null,
		});
	return launch(before) !== launch(after);
}

/** An agent, or only its provider id. An id alone can never answer more than the floor. */
export type CapabilitySubject = string | CapabilityAgent;

/** The provider id of either form. Nothing, or a record with no provider, is an unknown one. */
export function capabilityProviderId(subject: CapabilitySubject | null | undefined): string {
	return (typeof subject === 'string' ? subject : subject?.toolType) ?? '';
}

/**
 * The capability snapshot key of one `acp` agent, or undefined when no snapshot on this
 * machine can describe it: another provider, a bare provider id, an agent another
 * station runs, or an SSH agent with no remote chosen.
 */
export function acpSnapshotKey(subject: CapabilitySubject | null | undefined): string | undefined {
	if (!subject || typeof subject === 'string') return undefined;
	if (subject.toolType !== 'acp' || subject.liftedTo) return undefined;
	const ssh = subject.sessionSshRemoteConfig;
	if (!ssh?.enabled) return buildSnapshotKey(acpLaunchId(subject));
	return ssh.remoteId ? buildSnapshotKey(acpLaunchId(subject), ssh.remoteId) : undefined;
}

/** Reads one stored record by its snapshot key. */
export type AcpRecordSource = (snapshotKey: string) => AcpCapabilityRecord | undefined;

let recordSource: AcpRecordSource | undefined;

/**
 * Tell this process where its capability snapshots are: main has the snapshot manager,
 * the renderer its mirror, the CLI the file. A process that never calls this answers
 * with the floor.
 */
export function setAcpRecordSource(source: AcpRecordSource | undefined): void {
	recordSource = source;
}

/** What this agent negotiated, or undefined when nothing is known about it. */
export function negotiatedCapabilitiesOf(
	subject: CapabilitySubject
): NegotiatedAcpCapabilities | undefined {
	return acpRecordOf(subject)?.negotiated;
}

/** What this agent's last session offered to choose from, or undefined before its first one. */
export function observedSessionOf(
	subject: CapabilitySubject | null | undefined
): AcpObservedSession | undefined {
	return acpRecordOf(subject)?.observed;
}

function acpRecordOf(
	subject: CapabilitySubject | null | undefined
): AcpCapabilityRecord | undefined {
	const key = acpSnapshotKey(subject);
	return key ? recordSource?.(key) : undefined;
}
