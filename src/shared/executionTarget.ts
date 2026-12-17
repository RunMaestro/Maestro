/**
 * Execution target classification for sessions (`local | ssh | paired`).
 *
 * A paired Zero-SSH Federation station session runs AI chat, tabs, queues, and
 * Auto Run through the Federation station transport without any SSH config.
 * Hub-local tools (Terminal, File Explorer, Git, Worktrees, OS Folder Picker)
 * must guard on `isPairedStationSession` / `getSessionExecutionTarget` so they
 * never silently fall through to hub-local execution.
 */

import { readLiftedTo } from './maestro-lib/agents/lift-pointer';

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

export function isPairedStationSession(
	session: ExecutionTargetSessionLike | null | undefined
): boolean {
	if (!session) return false;
	const pointer = readLiftedTo(session.liftedTo);
	if (
		isPairedStationRemoteId(pointer?.stationRemoteId) ||
		isPairedStationRemoteId(pointer?.hostRemoteId)
	) {
		return true;
	}
	if (
		isPairedStationRemoteId(session.sessionSshRemoteConfig?.remoteId) ||
		isPairedStationRemoteId(session.sshRemoteId)
	) {
		return true;
	}
	return false;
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
