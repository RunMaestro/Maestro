/**
 * Execution target classification for sessions (`local | ssh | paired`).
 *
 * A paired Zero-SSH Federation station session runs AI chat, tabs, queues, and
 * Auto Run through the Federation station transport without any SSH config.
 * Hub-local tools (Terminal, File Explorer, Git, Worktrees, OS Folder Picker)
 * must guard on `isPairedStationSession` / `getSessionExecutionTarget` so they
 * never silently fall through to hub-local execution.
 */

import {
	hostedPointer,
	readLiftedTo,
	type LiftedToPointer,
} from './maestro-lib/agents/lift-pointer';

export const PAIRED_STATION_REMOTE_PREFIX = 'paired:';

export type ExecutionTarget = 'local' | 'ssh' | 'paired';

export const PAIRED_STATION_LOCAL_OP_UNAVAILABLE =
	'This tool is unavailable for paired Zero-SSH Federation agents (AI chat, tabs, queues, and Auto Run are supported).';

export interface ExecutionTargetSessionLike {
	liftedTo?: unknown;
	sshRemoteId?: string;
	sessionSshRemoteConfig?: {
		enabled?: boolean;
		remoteId?: string | null;
	};
}

export function isPairedStationRemoteId(remoteId: string | null | undefined): boolean {
	return typeof remoteId === 'string' && remoteId.startsWith(PAIRED_STATION_REMOTE_PREFIX);
}

/**
 * Whether this desktop runs the session's CLI itself, through ssh. Its transcript, its
 * process and its queue are here then. False for a session another Maestro runs.
 */
export function runsOverSsh(session: ExecutionTargetSessionLike): boolean {
	const id = session.sessionSshRemoteConfig?.remoteId || session.sshRemoteId;
	return !!id && !isPairedStationRemoteId(id) && !readLiftedTo(session.liftedTo);
}

/** The remote id (`paired:...`) of the paired station a session runs on, or undefined. */
export function pairedStationRemoteIdOf(
	session: ExecutionTargetSessionLike | null | undefined
): string | undefined {
	if (!session) return undefined;
	const pointer = readLiftedTo(session.liftedTo);
	return (
		[
			pointer?.stationRemoteId,
			pointer?.hostRemoteId,
			session.sessionSshRemoteConfig?.remoteId,
			session.sshRemoteId,
		].find(isPairedStationRemoteId) ?? undefined
	);
}

export function isPairedStationSession(
	session: ExecutionTargetSessionLike | null | undefined
): boolean {
	return pairedStationRemoteIdOf(session) !== undefined;
}

/**
 * The host that runs this agent's turns, with its own environment and accounts, or undefined when
 * they run from here (locally or over SSH). `hostedPointer()`, plus every paired station row: it
 * has no SSH config to fall back to, so it never runs from here, whatever the setting says.
 */
export function turnHostPointer(
	session: ExecutionTargetSessionLike,
	/** The `federationHostedAgents` setting. */
	hostedEnabled: boolean
): LiftedToPointer | undefined {
	return hostedPointer(session, hostedEnabled || isPairedStationSession(session));
}

/** Why a dialog runs a shell for an agent: a provider login, or the install of its CLI. */
const AGENT_SHELL_PURPOSES = ['reauth', 'install'] as const;

/**
 * How the process id of a shell a dialog runs for an agent starts (`reauth-<agentId>`). The word
 * comes before the agent id, so the shell never reads as one of that agent's own terminal tabs.
 */
export function agentShellPrefix(
	purpose: (typeof AGENT_SHELL_PURPOSES)[number],
	agentId: string
): string {
	return `${purpose}-${agentId}`;
}

/** Whether a process id is one of this agent's: a turn, a terminal tab, or a dialog's shell. */
export function isProcessOfAgent(processSessionId: string, agentId: string): boolean {
	return [
		agentId,
		...AGENT_SHELL_PURPOSES.map((purpose) => agentShellPrefix(purpose, agentId)),
	].some((prefix) => processSessionId === prefix || processSessionId.startsWith(`${prefix}-`));
}

export function getSessionExecutionTarget(
	session: ExecutionTargetSessionLike | null | undefined
): ExecutionTarget {
	if (isPairedStationSession(session)) return 'paired';
	if (
		session?.sessionSshRemoteConfig?.enabled !== false &&
		(Boolean(session?.sshRemoteId) || Boolean(session?.sessionSshRemoteConfig?.enabled))
	) {
		return 'ssh';
	}
	return 'local';
}
