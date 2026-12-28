/**
 * terminalSpawn.ts - the one place a terminal tab's PTY is started.
 *
 * This used to live inside `TerminalView`, which meant a tab only ever got a
 * shell if that component rendered it. `TerminalView` mounts per agent and only
 * for the agent that is (or has been) on screen, so a terminal opened into the
 * background never spawned at all: the tab appeared in the tab bar, `send-terminal`
 * answered "has no running shell yet", and the only cure was to click the tab -
 * exactly what `open-terminal --background` exists to avoid.
 *
 * The spawn itself never needed the view. It touches no DOM and no xterm
 * instance; it is an IPC call plus two store writes. So it lives here and both
 * callers share it (a caller that HAS a rendered terminal passes its measured
 * cols/rows in, but nothing here goes looking for them):
 *
 *   - `TerminalView`, when a tab has not initialized its host PTY yet
 *   - the `open-terminal` remote handler, the moment it creates the tab
 *
 * Callers differ only in how they REPORT failure: the view can write into the
 * live xterm buffer, the handler cannot. That is the `onSpawnFailure` hook.
 */

import {
	addTerminalTab,
	createTerminalTab,
	getTerminalSessionId,
} from '../utils/terminalTabHelpers';
import { selectSessionById, updateSessionWith, useSessionStore } from '../stores/sessionStore';
import { resolveCommandCwd } from './shellCommand';
import { useSettingsStore } from '../stores/settingsStore';
import { captureException } from '../utils/sentry';
import { isExpectedBridgeError } from '../../shared/bridgeError';
import { buildTerminalOwnerEnv } from '../../shared/agentDelegation';
import { canonicalJson } from '../../shared/canonicalJson';
import { refuseStationTerminal, stationTerminalRefusal } from './stationTerminal';
import type { Session, TerminalTab } from '../types';

/**
 * Tabs with a spawn already in flight, keyed by the PROCESS id
 * (`getTerminalSessionId(sessionId, tabId)`), never by the bare tab id.
 *
 * Module scope rather than a component ref, because the two callers live in
 * different React subtrees and a per-mount guard cannot see the other's spawn -
 * a background spawn racing a user clicking that tab would start two PTYs and
 * orphan one with no error anywhere.
 *
 * The key must be the composed process id: tab ids are only unique within an
 * agent, so guarding on the bare id would make two different agents' terminals
 * dedupe each other and the second one would silently never start.
 *
 * This only covers concurrent calls within this renderer. Successful initialization
 * is tracked separately from the PID, which ConPTY can report as zero.
 */
const spawnInFlight = new Set<string>();

function terminalSshConfig(session: Session) {
	// Build effective SSH config: prefer explicit sessionSshRemoteConfig, then fall back
	// to sshRemoteId which is set after an AI agent connects. Without this fallback,
	// terminal tabs under running SSH agents spawn locally instead of on the remote host.
	//
	// workingDirOverride must be a REMOTE path. Fallback chain:
	//   1. sessionSshRemoteConfig.workingDirOverride - user-configured remote project root
	//   2. session.remoteCwd - tracked remote cwd (set after agent reports cd)
	//   3. session.cwd - the working directory from session creation; for SSH sessions
	//      this IS a remote path (the user types a remote path when SSH is enabled)
	return session.sessionSshRemoteConfig?.enabled
		? {
				...session.sessionSshRemoteConfig,
				workingDirOverride:
					session.sessionSshRemoteConfig.workingDirOverride ||
					session.remoteCwd ||
					session.cwd ||
					undefined,
			}
		: session.sshRemoteId
			? {
					enabled: true,
					remoteId: session.sshRemoteId,
					workingDirOverride:
						session.remoteCwd ||
						session.sessionSshRemoteConfig?.workingDirOverride ||
						session.cwd ||
						undefined,
				}
			: undefined;
}

function terminalCommandTarget(session: Session) {
	return {
		sshConfig: terminalSshConfig(session),
		cwd: resolveCommandCwd(session) || session.projectRoot || '',
	};
}

// Keep one-shot scripts outside the persisted tab. TerminalView starts them
// after xterm subscribes to output, so the first prompt cannot be missed.
const pendingCommands = new Map<
	string,
	{
		command: string;
		target: ReturnType<typeof terminalCommandTarget>;
		sshBinding?: Promise<string | null>;
		clear: () => void;
	}
>();

export function openTerminalForCommand(session: Session, command: string): void {
	if (refuseStationTerminal(session)) return;
	const target = terminalCommandTarget(session);
	const tab = {
		...createTerminalTab(undefined, target.cwd, 'Interactive command'),
		keepOpenOnExit: true,
	};
	const processId = getTerminalSessionId(session.id, tab.id);
	const { sshConfig } = target;
	// Snapshot the current remote record at the click, including edits that keep its ID.
	const sshBinding = sshConfig
		? window.maestro.sshRemote
				.getConfigs()
				.then(({ success, configs }) => {
					const remote = success && configs?.find((item) => item.id === sshConfig.remoteId);
					return remote && remote.enabled
						? canonicalJson({ remote, cwd: sshConfig.workingDirOverride })
						: null;
				})
				.catch(() => null)
		: undefined;
	const selectSession = selectSessionById(session.id);
	const unsubscribe = useSessionStore.subscribe((state) => {
		if (!selectSession(state)?.terminalTabs?.some((item) => item.id === tab.id)) clear();
	});
	const clear = () => {
		pendingCommands.delete(processId);
		unsubscribe();
	};
	pendingCommands.set(processId, { command, target, sshBinding, clear });
	updateSessionWith(session.id, (current) => addTerminalTab(current, tab));
	if (!selectSession(useSessionStore.getState())) clear();
}

/** Whether a spawn for this tab is already on its way. Exported for tests. */
export function isSpawnInFlight(sessionId: string, tabId: string): boolean {
	return spawnInFlight.has(getTerminalSessionId(sessionId, tabId));
}

export interface SpawnPtyForTabOptions {
	session: Session;
	tab: TerminalTab;
	/**
	 * The grid the tab is actually showing, when a caller has one to offer. The
	 * PTY is born 80x24 otherwise (see `ProcessManager.spawnTerminalTab`), which a
	 * later resize has to correct - and a startup command runs before any resize
	 * can land, so a full-screen program launched that way would paint into an
	 * 80x24 box. Callers with no rendered terminal to measure (the background
	 * `open-terminal` path) omit these and let the resize path catch up.
	 */
	cols?: number;
	rows?: number;
	/** Called with the real PID once the shell is up, and the name of the computer it is on. */
	onPid: (tabId: string, pid: number, computer?: string) => void;
	/**
	 * Called when the shell could not be started. The caller keeps the tab as a
	 * restartable exited tab in every mode (local, remote, hosted): a failed start
	 * never silently discards a tab and its config.
	 */
	onSpawnFailure: (tabId: string, message: string) => void;
	/**
	 * Called when the web-desktop bridge was down, so the host never got the request. The tab
	 * stays idle and nothing here tries again: the caller says so and spawns it again.
	 */
	onSpawnDeferred?: (tabId: string) => void;
}

/**
 * Start the PTY for a terminal tab. Safe to call from anywhere in the renderer;
 * concurrent calls for the same tab collapse to one spawn.
 */
export async function spawnPtyForTab(options: SpawnPtyForTabOptions): Promise<void> {
	const { session, tab, cols, rows, onPid, onSpawnFailure, onSpawnDeferred } = options;
	const tabId = tab.id;
	const terminalSessionId = getTerminalSessionId(session.id, tabId);

	if (
		tab.ptyInitialized ||
		tab.pid !== 0 ||
		tab.state === 'exited' ||
		spawnInFlight.has(terminalSessionId)
	)
		return;

	// No new tab gets here for such an agent; one it had before it was paired does.
	const refusal = stationTerminalRefusal(session);
	if (refusal) {
		onSpawnFailure(tabId, refusal);
		return;
	}

	spawnInFlight.add(terminalSessionId);
	const pending = pendingCommands.get(terminalSessionId);
	pending?.clear();
	const oneShotCommand = pending?.command;

	const effectiveSshConfig = pending ? pending.target.sshConfig : terminalSshConfig(session);

	// When a startup command is configured, spawn the PTY in its configured cwd
	// (if any) so the command runs in the right directory. Otherwise keep the
	// existing fallback chain.
	const spawnCwd =
		pending?.target.cwd ??
		((tab.startupCommand && tab.startupCommandCwd) ||
			tab.cwd ||
			session.cwd ||
			session.projectRoot ||
			'');

	// Read shell settings from the store rather than taking them as props: this
	// runs outside React for the background path, and the settings are global.
	const { defaultShell, shellArgs, shellEnvVars } = useSettingsStore.getState();

	try {
		const sshBinding = pending?.sshBinding ? await pending.sshBinding : undefined;
		if (pending) {
			const current = selectSessionById(session.id)(useSessionStore.getState());
			const currentTab = current?.terminalTabs?.find((item) => item.id === tabId);
			if (!current || !currentTab || currentTab.state === 'exited') return;

			if (
				sshBinding === null ||
				canonicalJson(terminalCommandTarget(current)) !== canonicalJson(pending.target)
			) {
				onSpawnFailure(
					tabId,
					'The terminal destination changed or is unavailable. Run the code block again.'
				);
				return;
			}
		}

		const result = await window.maestro.process.spawnTerminalTab({
			sessionId: terminalSessionId,
			cwd: spawnCwd,
			...(oneShotCommand && { oneShotCommand, oneShotSshBinding: sshBinding ?? undefined }),
			shell: defaultShell || undefined,
			shellArgs,
			// Name the owning agent so `maestro-cli open-file` typed here targets it
			// without `--agent`. Passed per invocation so it reaches the SSH export too.
			shellEnvVars: { ...shellEnvVars, ...buildTerminalOwnerEnv(session.id) },
			cols,
			rows,
			toolType: session.toolType,
			sessionCustomEnvVars: session.customEnvVars,
			sessionSshRemoteConfig: effectiveSshConfig,
		});

		if (result.success) {
			onPid(tabId, result.pid, result.computer);
			// Run the user-configured startup command. The PTY buffers stdin, so the
			// shell will execute it once initialization (rc files, etc.) finishes.
			if (!pending && tab.startupCommand && !result.attached) {
				window.maestro.process.write(terminalSessionId, tab.startupCommand + '\n').catch(() => {
					// Write failures are surfaced by the process exit handler
				});
			}
		} else {
			onSpawnFailure(
				tabId,
				result.error ??
					(effectiveSshConfig?.enabled
						? 'SSH terminal could not be started. Check that the SSH remote is enabled and reachable.'
						: 'The shell process could not be started. Check system PTY availability.')
			);
		}
	} catch (err) {
		if (isExpectedBridgeError(err)) {
			// Transient web-desktop reconnect or host-state recovery: keep the tab idle
			// and avoid spamming "Failed to start terminal" error toasts while syncing.
			// A one-shot command is gone from `pendingCommands` by now, so a later spawn
			// would open a plain shell in its place: that one fails out loud.
			if (pending) {
				onSpawnFailure(
					tabId,
					'The connection to the Maestro host dropped before it confirmed the command. Run the code block again if it did not run.'
				);
			} else {
				onSpawnDeferred?.(tabId);
			}
			return;
		}
		captureException(err, {
			extra: { tabId, terminalSessionId, operation: 'spawnTerminalTab' },
		});
		// Spawn threw - the same handling as a failed spawn.
		onSpawnFailure(tabId, err instanceof Error ? err.message : 'An unexpected error occurred.');
	} finally {
		spawnInFlight.delete(terminalSessionId);
	}
}
