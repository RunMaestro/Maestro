/**
 * `import_agent` on the desktop app: a Federation lift whose remote runs Maestro itself, so the
 * desktop's bridge is the host the lift reaches (`discoverRemoteHost()` reports `desktop-running`
 * and no headless host starts). Without this the bridge echoed the message and the lift stopped
 * at "the running Maestro app does not support the 'import_agent' command".
 *
 * The checks and the stored record are `planAgentImport()`, the rule the headless host applies.
 * What is the desktop's own is where the record goes:
 *
 * - It is written to the sessions store and announced with `broadcastSessionLifecycle()`, the push
 *   every window and web-desktop client already applies when an agent appears from another client
 *   (`useSessionLifecycleSync`). The windows restore it exactly like an agent read from disk.
 * - The answer waits for the disk. The store holds its document in memory and writes it later, and
 *   the computer the agent comes from gives up its own copy on an `ok`: an import that only reached
 *   memory was served for days and gone at the next start. So the record is written alone among the
 *   sessions saves (`runInSessionsSaveQueue()`), flushed, and read back from the file, in a bounded
 *   time. When any of that fails, the record is taken out again and the import is refused. The
 *   `import-durable` host capability is this promise.
 * - Queued messages go through the bridge's own `enqueueCommand`, the path `dispatch --queue`
 *   takes. A window applies the push asynchronously, so a message that finds no agent yet is
 *   retried for a short, bounded time. A message still refused after that is reported as a notice,
 *   never retried again: the agent itself is already here (the headless host's contract).
 */

import type {
	AgentImportInput,
	AgentImportReceipt,
	TurnOverrides,
} from '../../shared/maestro-lib/client/types';
import { planAgentImport, type AgentImportPlan } from '../../shared/maestro-lib/agents/import-plan';
import { tabDefaultsFromSettings } from '../../shared/maestro-lib/agents/rules';
import { errorText } from '../../shared/serializeError';
import { broadcastSessionLifecycle, runInSessionsSaveQueue } from '../ipc/handlers/persistence';
import { getGroupsStore, getSessionsStore, getSettingsStore } from '../stores/getters';
import { readSavedSessions } from '../stores/saved-sessions';
import type { StoredSession } from '../stores/types';
import { removeAgentFiles } from '../../shared/maestro-lib/agents/removal-files';
import { isAgentBusy, type ProcessLivenessProbe } from '../utils/agent-busy';
import { getAppUserDataDir } from '../utils/app-user-data';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

/** What `enqueueCommand` answers, as far as an import reads it. */
export interface ImportEnqueueResult {
	success: boolean;
	error?: string;
	reason?: string;
}

export interface DesktopAgentImportDeps {
	/** Every stored agent, dormant ones included: an imported name must not collide with any. */
	getSessions(): StoredSession[];
	setSessions(sessions: StoredSession[]): void;
	/** Run `task` alone among the sessions saves, so no save in progress erases the import. */
	saveExclusively<T>(task: () => Promise<T>): Promise<T>;
	/** The agents in the sessions file once what is pending is written. Rejects within a bound. */
	readSaved(): Promise<StoredSession[]>;
	getGroupIds(): string[];
	getSettings(): Record<string, unknown>;
	/**
	 * The live process table the copy an import replaces is read from and stopped on. Absent (the
	 * table is not up yet): a replace is refused, since nobody can tell whether that copy runs a turn.
	 */
	processes?: DesktopAgentProcesses;
	/** Remove the files a removed agent leaves beside its record (`removeAgentFiles()`). */
	removeFiles(agentId: string): Promise<void>;
	/**
	 * Tell every window and web client the agent entered the store, and which agents it replaced
	 * (the copy an earlier Move Back left here) left it.
	 */
	announceAdded(agent: StoredSession, removedIds?: string[]): void;
	enqueue(
		agentId: string,
		tabId: string,
		text: string,
		images: string[] | undefined,
		/** Held where it came from: queued paused, until someone resumes it (R50). */
		held?: boolean,
		/** The choices it was queued with: it runs on them, not the tab's (R55). */
		overrides?: TurnOverrides,
		/** The computer it was sent from (`TurnInput.originHost`). */
		originHost?: string
	): Promise<ImportEnqueueResult>;
	checkCwd?: (cwd: string) => string | null;
	sleep?: (ms: number) => Promise<void>;
}

/** How long a queued message waits for the windows to hold the new agent. */
export const IMPORT_ENQUEUE_RETRY_MS = 250;
export const IMPORT_ENQUEUE_ATTEMPTS = 20;

/**
 * How long an import waits for its turn among the sessions saves, and then again for the disk. Both
 * together stay well under the 60 s the other computer waits for the answer, so it gets a reason.
 */
export const IMPORT_SAVE_TIMEOUT_MS = 10_000;

/** Disk errors with nothing for a developer to fix, or (`ESTALLED`) reported where they happened. */
const EXPECTED_SAVE_ERRORS = new Set(['ENOSPC', 'ENFILE', 'EMFILE', 'ESTALLED']);

interface ImportRefusal {
	ok: false;
	/** `failed`: the import was fine, and this computer could not save it. */
	code: Extract<AgentImportPlan, { ok: false }>['code'] | 'failed';
	message: string;
}

export type DesktopAgentImportResult = { ok: true; receipt: AgentImportReceipt } | ImportRefusal;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The slice of the ProcessManager replacing an agent's copy reads and stops. */
export type ImportProcessTable = ProcessLivenessProbe & {
	kill(processId: string): boolean;
	closeAgent(agentId: string): void;
};

/** What replacing an agent's copy asks of this desktop's processes. */
export interface DesktopAgentProcesses {
	/** Whether any tab of the agent runs a turn now: the live table (`isAgentBusy()`), never `state`. */
	isBusy(agent: StoredSession): boolean;
	/** Stop every process the agent owns, as a remove does: AI turns, native runtimes, terminals. */
	stop(agent: StoredSession): void;
}

/** The desktop's process table, read and stopped the way removing an agent does. */
export function desktopAgentProcesses(table: ImportProcessTable): DesktopAgentProcesses {
	return {
		isBusy: (agent) => isAgentBusy(agent, table),
		stop: (agent) => {
			// Every AI process of every tab plus retained runtimes (`killAgentAiProcesses()` in the
			// renderer ends in the same `closeAgent`), then the agent's terminals.
			table.closeAgent(agent.id);
			table.kill(`${agent.id}-terminal`);
			for (const tab of agent.terminalTabs ?? []) {
				if (tab && typeof tab.id === 'string') table.kill(`${agent.id}-terminal-${tab.id}`);
			}
		},
	};
}

/** The desktop's stores and lifecycle push, with the bridge's own `enqueueCommand` for the queue. */
export function buildDesktopAgentImportDeps(
	enqueue: DesktopAgentImportDeps['enqueue'],
	processTable: ImportProcessTable | null | undefined
): DesktopAgentImportDeps {
	return {
		...(processTable ? { processes: desktopAgentProcesses(processTable) } : {}),
		// The desktop keeps closed tabs on the record, so only the playbooks file is left to remove.
		removeFiles: (agentId) => removeAgentFiles({ userDataDir: getAppUserDataDir() }, agentId),
		getSessions: () => {
			const sessions = getSessionsStore().get('sessions', []);
			return Array.isArray(sessions) ? sessions : [];
		},
		setSessions: (sessions) => getSessionsStore().set('sessions', sessions),
		saveExclusively: runInSessionsSaveQueue,
		readSaved: () => readSavedSessions(IMPORT_SAVE_TIMEOUT_MS),
		getGroupIds: () => {
			const groups = getGroupsStore().get('groups', []);
			return Array.isArray(groups) ? groups.map((group) => group.id) : [];
		},
		getSettings: () => getSettingsStore().store as unknown as Record<string, unknown>,
		announceAdded: (agent, removedIds = []) =>
			broadcastSessionLifecycle(undefined, { added: [agent], removedIds }),
		enqueue,
	};
}

function notSaved(why: string): ImportRefusal {
	return {
		ok: false,
		code: 'failed',
		message: `Maestro on that computer could not save the agent to its disk, so it did not take it: ${why}. Nothing was moved. Check that computer's disk, then try again.`,
	};
}

/** Prove the import is in the sessions file. Throws the reason it is not. */
async function confirmSaved(agent: StoredSession, deps: DesktopAgentImportDeps): Promise<void> {
	// The file is what a restart reads. The live store is checked too: another main-process write
	// during the read could have dropped the agent again.
	for (const sessions of [await deps.readSaved(), deps.getSessions()]) {
		const saved = sessions.find((session) => session.id === agent.id);
		if (!saved) throw new Error('the agent is not in the saved agent list');
		const savedTabs = new Set((saved.aiTabs ?? []).map((tab: { id: string }) => tab.id));
		if ((agent.aiTabs ?? []).some((tab: { id: string }) => !savedTabs.has(tab.id))) {
			throw new Error('a tab of the agent is not in the saved agent list');
		}
	}
}

/**
 * Store the imported agent and hold the answer until it is on disk. Runs alone among the sessions
 * saves. A refusal leaves the stored list without the agent, and with the copy it would replace.
 */
async function storeImportedAgent(
	input: AgentImportInput,
	deps: DesktopAgentImportDeps
): Promise<{ ok: true; agent: StoredSession; replaced?: StoredSession } | ImportRefusal> {
	const sessions = deps.getSessions();
	const planned = planAgentImport(input, {
		agents: sessions,
		groupIds: deps.getGroupIds(),
		defaults: tabDefaultsFromSettings(deps.getSettings()),
		...(deps.checkCwd ? { checkCwd: deps.checkCwd } : {}),
	});
	if (!planned.ok) return planned;

	// The agent's earlier copy a Move Back left here (`planned.replaces`) leaves the way a remove
	// takes an agent away: refused while it runs a turn (the live table, read in the same tick as
	// the write, so no turn starts between the two), its processes stopped, its files removed.
	const replaced = planned.replaces
		? sessions.find((session) => session.id === planned.replaces)
		: undefined;
	if (replaced) {
		if (!deps.processes) {
			return {
				ok: false,
				code: 'rejected',
				message: `This Maestro cannot tell yet whether the copy this import replaces (${replaced.id}) is running a turn. Try the move again in a moment.`,
			};
		}
		if (deps.processes.isBusy(replaced)) {
			return {
				ok: false,
				code: 'rejected',
				message: `The copy this import replaces (${replaced.id}) is running a turn. Wait for it to finish, or stop it, then move again.`,
			};
		}
		deps.processes.stop(replaced);
	}

	// The maestro-lib record is the stored shape: the store keeps what the record holds. The
	// replaced copy goes in the same write.
	const agent = planned.agent as unknown as StoredSession;
	const kept = replaced ? sessions.filter((session) => session.id !== replaced.id) : sessions;
	deps.setSessions([...kept, agent]);
	try {
		await confirmSaved(agent, deps);
	} catch (error) {
		const restored = deps.getSessions().filter((session) => session.id !== agent.id);
		if (replaced && !restored.some((session) => session.id === replaced.id)) {
			restored.splice(sessions.indexOf(replaced), 0, replaced);
		}
		deps.setSessions(restored);
		logger.error(`An imported agent could not be saved: ${errorText(error)}`, 'Federation', {
			agentId: agent.id,
		});
		if (!EXPECTED_SAVE_ERRORS.has((error as NodeJS.ErrnoException)?.code ?? '')) {
			void captureException(error, { area: 'federation', operation: 'import-save' });
		}
		return notSaved(errorText(error));
	}
	return { ok: true, agent, ...(replaced ? { replaced } : {}) };
}

/** `storeImportedAgent()` in its turn among the sessions saves, refused when that never comes. */
function storeInTurn(
	input: AgentImportInput,
	deps: DesktopAgentImportDeps
): ReturnType<typeof storeImportedAgent> {
	return new Promise((resolve, reject) => {
		let waiting = true;
		const timer = setTimeout(() => {
			waiting = false;
			logger.error('An import was refused: another save of the agents never ended', 'Federation');
			resolve(notSaved('another save of its agents has not finished'));
		}, IMPORT_SAVE_TIMEOUT_MS);
		deps
			.saveExclusively(async () => {
				// Refused while it waited: the agent must not appear here after that answer.
				if (!waiting) return;
				clearTimeout(timer);
				resolve(await storeImportedAgent(input, deps));
			})
			.catch((error) => {
				clearTimeout(timer);
				reject(error);
			});
	});
}

/** Store an imported agent on this desktop, then queue its waiting messages in order. */
export async function importAgentIntoDesktop(
	input: AgentImportInput,
	deps: DesktopAgentImportDeps
): Promise<DesktopAgentImportResult> {
	const stored = await storeInTurn(input, deps);
	if (!stored.ok) return stored;
	const { agent, replaced } = stored;
	// Past here the save queue is free again: the windows save the agent they are told about.
	deps.announceAdded(agent, replaced ? [replaced.id] : []);
	const notices: string[] = [];
	if (replaced) {
		try {
			await deps.removeFiles(replaced.id);
		} catch (error) {
			// The agent is moved; a playbooks file left behind does not undo that, but it is said.
			void captureException(error, {
				area: 'federation',
				operation: 'import-replace-files',
				agentId: replaced.id,
			});
			notices.push(
				`The playbooks of the replaced copy (${replaced.id}) were not removed: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	const sleep = deps.sleep ?? defaultSleep;
	let queued = 0;
	const refusedQueue: number[] = [];
	for (const [place, item] of (input.queue ?? []).entries()) {
		let result: ImportEnqueueResult = { success: false };
		for (let attempt = 1; attempt <= IMPORT_ENQUEUE_ATTEMPTS; attempt++) {
			result = await deps.enqueue(
				agent.id,
				item.tabId,
				item.text,
				item.images,
				item.held === true,
				item.overrides,
				item.originHost
			);
			if (result.success || result.reason !== 'session-not-found') break;
			if (attempt < IMPORT_ENQUEUE_ATTEMPTS) await sleep(IMPORT_ENQUEUE_RETRY_MS);
		}
		if (result.success) queued += 1;
		else {
			refusedQueue.push(place);
			notices.push(
				`A queued message for tab ${item.tabId} was not queued: ${result.error ?? 'the desktop refused it'}`
			);
		}
	}
	return {
		ok: true,
		receipt: {
			agentId: agent.id,
			queued,
			...(notices.length > 0 ? { notices } : {}),
			...(refusedQueue.length > 0 ? { refusedQueue } : {}),
		},
	};
}
