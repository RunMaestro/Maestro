// `maestro-cli unlift <agent>` - move a hosted agent back from its Federation host: the reverse of
// `maestro-cli lift`, and the CLI half of the desktop's "Move Back from Host" right-click action.
//
// The agent becomes an SSH agent again. The host's tabs come back with their transcripts and
// provider session ids (a tab that moved lands on its own local tab), the host's copy is removed
// unless --keep-host-copy, and automatic Federation leaves the agent here from then on. A turn
// running on the host, or a message still waiting in its queue there, is refused.
//
// --offline moves the agent back without reaching the host: only what this machine kept comes
// back, and the host's copy stays until it is removed there.
//
// Every step runs in `runReturnFromHost()` (`src/shared/maestro-lib/agents/lift-return.ts`), the
// function the desktop runs too. This file adds the CLI's own: its SSH forward, the store owner
// check, the write through the desktop or the store file, and the output.

import * as os from 'os';

import { LiftRunError } from '../../shared/maestro-lib/agents/lift-run';
import {
	RestoreUnsettledError,
	runReturnFromHost,
	withReturnedFromHost,
	type ReturnedFromHost,
	type ReturnResult,
	type ReturnRunDeps,
} from '../../shared/maestro-lib/agents/lift-return';
import { isStationPointer, readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import { withOwnHostAsLocal } from '../../shared/history';
import { createHistoryWriter } from '../../shared/maestro-lib/turns/history';
import type { HistoryEntry, SshRemoteConfig } from '../../shared/types';
import {
	readSessionsStoreFile,
	writeSessionsStoreFile,
} from '../../main/stores/sessions-store-file';
import { ExitCode } from '../exit-codes';
import { formatError, formatSuccess, formatWarning } from '../output/formatter';
import { MaestroNotRunningError } from '../services/maestro-not-running';
import {
	PeerResolveError,
	connectPeer,
	hostCallError,
	peerErrorCode,
	type PeerConnection,
} from '../services/peer-resolver';
import {
	errorFrameMessage,
	sendSimpleCommand,
	type SimpleResult,
} from '../services/session-command';
import {
	getHistoryDir,
	getSyncDir,
	readSessions,
	readSshRemotes,
	resolveAgentId,
} from '../services/storage';
import { localStoreOwner, type LocalStoreOwner } from './lift';

export interface UnliftOptions {
	json?: boolean;
	/** Do not reach the host: restore from this machine's copy only. */
	offline?: boolean;
	/** Leave the agent on the host too. */
	keepHostCopy?: boolean;
}

/** What `unlift` needs from the world, so a test can stand in for it. */
export interface UnliftDeps {
	readAgents(): AgentRecord[];
	readRemotes(): SshRemoteConfig[];
	resolveAgentId(ref: string): string;
	localStoreOwner(): LocalStoreOwner;
	connect(remoteId: string): Promise<PeerConnection>;
	/** Restore through the running desktop, which owns the store while it runs. */
	restoreInDesktop(agentId: string, returned: ReturnedFromHost): Promise<SimpleResult>;
	/** Restore in the store file. Only while nothing else owns the store. */
	restoreOnDisk(agentId: string, returned: ReturnedFromHost): Promise<void>;
	/** Add the entries the host recorded to the agent's own History file. Throws on failure. */
	importHistory(agentId: string, entries: HistoryEntry[]): Promise<void>;
}

const defaultDeps: UnliftDeps = {
	readAgents: () => readSessions() as unknown as AgentRecord[],
	readRemotes: () => readSshRemotes(),
	resolveAgentId: (ref) => resolveAgentId(ref),
	localStoreOwner,
	connect: (remoteId) => connectPeer({ remoteId }),
	restoreInDesktop: (agentId, returned) =>
		sendSimpleCommand(
			{
				type: 'update_session_config',
				sessionId: agentId,
				// The window refuses it past this, before the desktop's own 5 s wait ends, so a
				// restore the desktop answered "no answer" for is never applied later.
				configPatch: {
					returnedFromHost: returned,
					restoreBy: Date.now() + DESKTOP_RESTORE_DEADLINE_MS,
				},
			},
			'update_session_config_result'
		),
	restoreOnDisk: async (agentId, returned) => {
		const dir = getSyncDir();
		const { data, sessions } = readSessionsStoreFile(dir);
		if (!sessions.some((session) => session.id === agentId)) {
			throw new Error(`Agent ${agentId} is no longer in the agent store`);
		}
		const updated = sessions.map((session) =>
			session.id === agentId
				? (withReturnedFromHost(
						session as unknown as Record<string, unknown>,
						returned
					) as unknown as typeof session)
				: session
		);
		await writeSessionsStoreFile(dir, { ...data, sessions: updated });
	},
	// An append, so it is safe beside a running desktop, which reads the file again when it changes.
	importHistory: async (agentId, entries) => {
		const writer = createHistoryWriter({ paths: { historyDir: getHistoryDir() } });
		const written = await writer.appendMissing(agentId, withOwnHostAsLocal(entries, os.hostname()));
		if (!written.ok) throw new Error(written.message);
	},
};

/** How long the desktop window may take to accept a restore (the desktop waits 5 s for it). */
const DESKTOP_RESTORE_DEADLINE_MS = 4000;

/** The desktop's answer when its window did not reply (`sessionCrudCallbacks.ts`). */
const DESKTOP_NO_ANSWER = 'Renderer did not respond in time';

/** The one line a successful return prints. */
function returnedLine(result: ReturnResult): string {
	const queued = result.queued ? `, ${result.queued} queued message(s)` : '';
	const removed = result.hostCopyRemoved ? ', host copy removed' : '';
	return `"${result.agent.name}" is an SSH agent again (${result.tabs} tab(s)${queued} back from ${result.from}${removed})`;
}

/**
 * Restore through the running desktop. False when it quit since the check (nothing owns the store
 * now, so the file is ours). Throws `RestoreUnsettledError` when it cannot tell whether the window
 * saved it (no answer in time, or a dropped link), so the return releases nothing on the host.
 */
async function restoreThroughDesktop(
	deps: UnliftDeps,
	agentId: string,
	returned: ReturnedFromHost
): Promise<boolean> {
	let result: SimpleResult;
	try {
		result = await deps.restoreInDesktop(agentId, returned);
	} catch (error) {
		if (error instanceof MaestroNotRunningError) return false;
		throw new RestoreUnsettledError(error instanceof Error ? error.message : String(error));
	}
	if (result.success) return true;
	if (result.error === DESKTOP_NO_ANSWER) throw new RestoreUnsettledError(result.error);
	throw new Error(result.error || errorFrameMessage(result) || 'The desktop refused');
}

/** Write the restored record through whoever owns the store. Throws on failure. */
async function restore(
	deps: UnliftDeps,
	agentId: string,
	returned: ReturnedFromHost
): Promise<void> {
	const owner = deps.localStoreOwner();
	if (owner === 'headless-host') {
		throw new Error(
			"A maestro-cli host owns this machine's agents. Stop it (maestro-cli host stop), or move the agent back from the desktop app"
		);
	}
	if (owner === 'desktop' && (await restoreThroughDesktop(deps, agentId, returned))) return;
	await deps.restoreOnDisk(agentId, returned);
}

function sharedDeps(deps: UnliftDeps): ReturnRunDeps {
	return {
		readAgents: deps.readAgents,
		readRemotes: deps.readRemotes,
		resolveAgentId: deps.resolveAgentId,
		connect: (remoteId) => deps.connect(remoteId),
		hostCallError,
		restore: (agentId, returned) => restore(deps, agentId, returned),
		importHistory: deps.importHistory,
	};
}

/** The code, exit code, and message `unlift` reports for a failed return. */
function failureOf(error: unknown): { code: string; exitCode: number; message: string } {
	const code =
		error instanceof LiftRunError
			? error.code
			: error instanceof PeerResolveError
				? peerErrorCode(error.code)
				: 'RETURN_FAILED';
	const exitCode = error instanceof PeerResolveError ? error.exitCode : ExitCode.GeneralError;
	const message = error instanceof Error ? error.message : String(error);
	return { code, exitCode, message };
}

/**
 * Refusals `--offline` gets around, the CLI half of the desktop's second confirm
 * (`offlineMoveBackPrompt()`): the host cannot be reached, reports a turn running (a host that kept
 * a finished turn's `busy`, which no Stop can clear), or answered but could not hand its tabs over.
 */
const OFFLINE_FALLBACK_CODES: ReadonlySet<string> = new Set([
	'RETURN_BUSY',
	'PEER_HOST_DOWN',
	'PEER_FORWARD_FAILED',
	'PEER_CONNECT_FAILED',
	'PEER_CONNECTION_LOST',
	'PEER_HOST_FAILED',
]);

/** `maestro-cli unlift <agent>`. */
export async function unlift(
	agentRef: string,
	options: UnliftOptions,
	overrides: Partial<UnliftDeps> = {}
): Promise<void> {
	const deps = { ...defaultDeps, ...overrides };
	try {
		const result = await runReturnFromHost(
			agentRef,
			{ offline: options.offline === true, keepHostCopy: options.keepHostCopy === true },
			sharedDeps(deps)
		);
		if (options.json) {
			console.log(JSON.stringify({ success: true, ...result }, null, 2));
			return;
		}
		for (const notice of result.notices ?? []) console.log(formatWarning(notice));
		console.log(formatSuccess(returnedLine(result)));
	} catch (error) {
		const { code, exitCode, message } = failureOf(error);
		if (options.json)
			console.log(JSON.stringify({ success: false, error: message, code }, null, 2));
		else {
			console.error(formatError(message));
			if (!options.offline && OFFLINE_FALLBACK_CODES.has(code)) {
				console.error(
					`To move it back now with only this machine's copy (nothing on the host is stopped or removed; Maestro finishes the return at a later launch, once the host answers), run: maestro-cli unlift ${JSON.stringify(agentRef)} --offline`
				);
			}
		}
		process.exitCode = exitCode;
	}
}

/** One agent's outcome in `unlift --all`. */
export type UnliftAllOutcome =
	| ({ ok: true } & ReturnResult)
	| { ok: false; agent: { id: string; name: string }; code: string; error: string };

/**
 * `maestro-cli unlift --all`: move every agent that is on a host back, one at a time (one SSH
 * connection at a time), and report each one. Each return reaches its host; one whose host does
 * not answer stays moved and is reported, unless --offline, which restores every agent from this
 * machine's copy without dialing.
 */
export async function unliftAll(
	options: UnliftOptions,
	overrides: Partial<UnliftDeps> = {}
): Promise<void> {
	const deps = { ...defaultDeps, ...overrides };
	const moved = deps
		.readAgents()
		.filter((agent) => readLiftedTo(agent.liftedTo) && !isStationPointer(agent.liftedTo));
	const outcomes: UnliftAllOutcome[] = [];
	for (const agent of moved) {
		try {
			const result = await runReturnFromHost(
				agent.id,
				{ offline: options.offline === true, keepHostCopy: options.keepHostCopy === true },
				// The id is already resolved: a name two agents share must not pick the wrong one.
				{ ...sharedDeps(deps), resolveAgentId: (id) => id }
			);
			outcomes.push({ ok: true, ...result });
		} catch (error) {
			const { code, message } = failureOf(error);
			outcomes.push({ ok: false, agent: { id: agent.id, name: agent.name }, code, error: message });
		}
	}
	const failed = outcomes.filter((outcome) => !outcome.ok).length;
	if (failed > 0) process.exitCode = ExitCode.GeneralError;
	if (options.json) {
		console.log(JSON.stringify({ success: failed === 0, agents: outcomes }, null, 2));
		return;
	}
	if (outcomes.length === 0) {
		console.log(formatSuccess('No agent is on a host: nothing to move back'));
		return;
	}
	for (const outcome of outcomes) {
		if (!outcome.ok) {
			console.error(formatError(`"${outcome.agent.name}" is still on its host: ${outcome.error}`));
			continue;
		}
		for (const notice of outcome.notices ?? []) console.log(formatWarning(notice));
		console.log(formatSuccess(returnedLine(outcome)));
	}
}
