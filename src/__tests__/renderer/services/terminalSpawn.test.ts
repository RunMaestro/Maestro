/**
 * Tests for terminalSpawn - the shared PTY spawn.
 *
 * The bug this module exists to fix: a terminal tab only ever got a shell if
 * `TerminalView` rendered it, so `open-terminal --background` produced a tab
 * with no PTY, `send-terminal` answered "has no running shell yet", and the only
 * cure was clicking the tab. The spawn had to move off the view lifecycle.
 *
 * The guard is the sharp edge. It must key on the composed process id, because
 * tab ids are only unique within an agent - keying on the bare tab id makes two
 * different agents' terminals dedupe each other and the second silently never
 * starts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const spawnTerminalTab = vi.fn();
const write = vi.fn().mockResolvedValue(undefined);
const getSshConfigs = vi.fn();

vi.stubGlobal('window', {
	maestro: { process: { spawnTerminalTab, write }, sshRemote: { getConfigs: getSshConfigs } },
});

import {
	openTerminalForCommand,
	spawnPtyForTab,
	isSpawnInFlight,
} from '../../../renderer/services/terminalSpawn';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { Session, TerminalTab } from '../../../renderer/types';
import { AGENT_MODES, agentModeFields } from '../../helpers';
import { pairedStationFields } from '../../helpers/mockSession';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { BridgeTransportError } from '../../../shared/bridgeError';
import {
	updateTerminalTabPid,
	restartTerminalTab,
} from '../../../renderer/utils/terminalTabHelpers';

function session(overrides: Partial<Session> = {}): Session {
	return { id: 'sess-1', cwd: '/repo', projectRoot: '/repo', ...overrides } as Session;
}

function tab(overrides: Partial<TerminalTab> = {}): TerminalTab {
	return { id: 'tab-1', state: 'idle', pid: 0, ...overrides } as TerminalTab;
}

let onPid: (tabId: string, pid: number) => void;
let onSpawnFailure: (tabId: string, message: string) => void;

beforeEach(() => {
	vi.clearAllMocks();
	onPid = vi.fn();
	onSpawnFailure = vi.fn();
	spawnTerminalTab.mockResolvedValue({ success: true, pid: 4242, computer: 'Dev Server' });
	useSettingsStore.setState({ defaultShell: 'zsh', shellArgs: '', shellEnvVars: {} });
});

describe('spawnPtyForTab', () => {
	it('does not initialize an attached zero-PID terminal again after view remounts', async () => {
		spawnTerminalTab.mockResolvedValue({ success: true, pid: 0 });
		let current = { ...session(), terminalTabs: [tab({ startupCommand: 'npm run dev' })] };
		const reportPid = (id: string, pid: number) => {
			current = updateTerminalTabPid(current, id, pid) as typeof current;
		};
		await spawnPtyForTab({
			session: current,
			tab: current.terminalTabs[0],
			onPid: reportPid,
			onSpawnFailure,
		});
		for (let render = 0; render < 20; render++) {
			await spawnPtyForTab({
				session: current,
				tab: current.terminalTabs[0],
				onPid: reportPid,
				onSpawnFailure,
			});
		}
		expect(current.terminalTabs[0].ptyInitialized).toBe(true);
		expect(current.terminalTabs[0].pid).toBe(0);
		expect(spawnTerminalTab).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledTimes(1);
		current = restartTerminalTab(current, 'tab-1') as typeof current;
		await spawnPtyForTab({
			session: current,
			tab: current.terminalTabs[0],
			onPid: reportPid,
			onSpawnFailure,
		});
		expect(spawnTerminalTab).toHaveBeenCalledTimes(2);
	});
	it('never reruns the startup command when another client attaches to an existing host shell', async () => {
		spawnTerminalTab.mockResolvedValue({
			success: true,
			pid: 0,
			attached: true,
			computer: 'Dev Server',
		});
		await spawnPtyForTab({
			session: session(),
			tab: tab({ startupCommand: 'npm run dev' }),
			onPid,
			onSpawnFailure,
		});
		expect(onPid).toHaveBeenCalledWith('tab-1', 0, 'Dev Server');
		expect(write).not.toHaveBeenCalled();
	});
	it('spawns without any rendered terminal and reports the pid', async () => {
		await spawnPtyForTab({ session: session(), tab: tab(), onPid, onSpawnFailure });

		expect(spawnTerminalTab).toHaveBeenCalledTimes(1);
		expect(spawnTerminalTab.mock.calls[0][0]).toMatchObject({
			sessionId: 'sess-1-terminal-tab-1',
			cwd: '/repo',
			shell: 'zsh',
		});
		expect(onPid).toHaveBeenCalledWith('tab-1', 4242, 'Dev Server');
		expect(onSpawnFailure).not.toHaveBeenCalled();
	});

	it("names the owning agent in the shell's env, on top of the user's shell env", async () => {
		useSettingsStore.setState({ shellEnvVars: { FOO: 'bar' } });
		await spawnPtyForTab({ session: session(), tab: tab(), onPid, onSpawnFailure });

		// `maestro-cli open-file` typed in this tab reads it to default `--agent`.
		expect(spawnTerminalTab.mock.calls[0][0].shellEnvVars).toEqual({
			FOO: 'bar',
			MAESTRO_TERMINAL_AGENT_ID: 'sess-1',
		});
	});

	it('passes a code fence script to the PTY once and leaves restart as a plain shell', async () => {
		const owner = session({ aiTabs: [], terminalTabs: [], unifiedTabOrder: [] });
		useSessionStore.setState({ sessions: [owner] });
		const command = "read -rs -p 'Fixture prompt: ' answer\nprintf 'complete\\n'";

		openTerminalForCommand(owner, command);
		const [updated] = useSessionStore.getState().sessions;
		const [terminal] = updated.terminalTabs!;
		expect(updated.activeTerminalTabId).toBe(terminal.id);
		expect(updated.inputMode).toBe('terminal');
		expect(terminal.keepOpenOnExit).toBe(true);
		expect(JSON.stringify(updated)).not.toContain('Fixture prompt');

		await spawnPtyForTab({ session: updated, tab: terminal, onPid, onSpawnFailure });
		expect(spawnTerminalTab).toHaveBeenLastCalledWith(
			expect.objectContaining({ oneShotCommand: command, cwd: '/repo' })
		);
		expect(write).not.toHaveBeenCalled();

		const restarted = restartTerminalTab(updated, terminal.id);
		expect(restarted.terminalTabs![0].keepOpenOnExit).toBeUndefined();
		await spawnPtyForTab({
			session: restarted,
			tab: restarted.terminalTabs![0],
			onPid,
			onSpawnFailure,
		});
		expect(spawnTerminalTab.mock.lastCall?.[0]).not.toHaveProperty('oneShotCommand');
	});

	it('passes the approved SSH destination with a one-shot command', async () => {
		getSshConfigs.mockResolvedValue({
			success: true,
			configs: [{ id: 'remote-1', host: 'dev.example.com', enabled: true }],
		});
		const owner = session({
			aiTabs: [],
			terminalTabs: [],
			unifiedTabOrder: [],
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'remote-1',
				workingDirOverride: '/approved',
			},
		});
		useSessionStore.setState({ sessions: [owner] });
		openTerminalForCommand(owner, 'echo complete');
		const [updated] = useSessionStore.getState().sessions;
		const [terminal] = updated.terminalTabs!;

		await spawnPtyForTab({ session: updated, tab: terminal, onPid, onSpawnFailure });

		const [request] = spawnTerminalTab.mock.lastCall!;
		expect(JSON.parse(request.oneShotSshBinding)).toEqual({
			remote: { id: 'remote-1', host: 'dev.example.com', enabled: true },
			cwd: '/approved',
		});
		expect(request.sessionSshRemoteConfig).toEqual(owner.sessionSshRemoteConfig);
		expect(request.oneShotCommand).toBe('echo complete');
	});

	it.each([
		{ remoteId: 'remote-2', workingDirOverride: '/approved' },
		{ remoteId: 'remote-1', workingDirOverride: '/changed' },
	])('refuses a pending command when its SSH target changes to %j', async (changed) => {
		getSshConfigs.mockResolvedValue({
			success: true,
			configs: [{ id: 'remote-1', host: 'dev.example.com', enabled: true }],
		});
		const owner = session({
			aiTabs: [],
			terminalTabs: [],
			unifiedTabOrder: [],
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'remote-1',
				workingDirOverride: '/approved',
			},
		});
		useSessionStore.setState({ sessions: [owner] });
		openTerminalForCommand(owner, 'echo complete');
		const [approved] = useSessionStore.getState().sessions;
		const [terminal] = approved.terminalTabs!;
		const spawning = spawnPtyForTab({ session: approved, tab: terminal, onPid, onSpawnFailure });

		useSessionStore.setState({
			sessions: [{ ...approved, sessionSshRemoteConfig: { enabled: true, ...changed } }],
		});
		await spawning;

		expect(spawnTerminalTab).not.toHaveBeenCalled();
		expect(onSpawnFailure).toHaveBeenCalledWith(
			terminal.id,
			expect.stringContaining('destination changed')
		);
	});

	it('reports a shell-specific refusal without writing any part of the command', async () => {
		const error = 'Command Prompt cannot run a multiline code block.';
		spawnTerminalTab.mockResolvedValueOnce({ success: false, pid: 0, error });
		await spawnPtyForTab({ session: session(), tab: tab(), onPid, onSpawnFailure });

		expect(onSpawnFailure).toHaveBeenCalledWith('tab-1', error);
		expect(onPid).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
	});

	it('runs a startup command once the shell is up', async () => {
		await spawnPtyForTab({
			session: session(),
			tab: tab({ startupCommand: 'npm run dev' }),
			onPid,
			onSpawnFailure,
		});

		expect(write).toHaveBeenCalledWith('sess-1-terminal-tab-1', 'npm run dev\n');
	});

	it('collapses concurrent spawns for the same tab into one', async () => {
		let release: (v: unknown) => void = () => {};
		spawnTerminalTab.mockReturnValue(new Promise((r) => (release = r)));

		const a = spawnPtyForTab({ session: session(), tab: tab(), onPid, onSpawnFailure });
		expect(isSpawnInFlight('sess-1', 'tab-1')).toBe(true);
		const b = spawnPtyForTab({ session: session(), tab: tab(), onPid, onSpawnFailure });

		release({ success: true, pid: 1 });
		await Promise.all([a, b]);

		// Two callers, one PTY. Without this a background spawn racing a user click
		// starts two shells and orphans one with no error anywhere.
		expect(spawnTerminalTab).toHaveBeenCalledTimes(1);
		expect(isSpawnInFlight('sess-1', 'tab-1')).toBe(false);
	});

	// The guard keys on `${sessionId}-terminal-${tabId}`, not the bare tab id.
	// Two agents can each own a tab called 'tab-1'; deduping those against each
	// other would leave the second agent's terminal permanently dead.
	it('does not dedupe the same tab id across two different agents', async () => {
		let release: (v: unknown) => void = () => {};
		spawnTerminalTab.mockReturnValue(new Promise((r) => (release = r)));

		const a = spawnPtyForTab({
			session: session({ id: 'sess-1' }),
			tab: tab(),
			onPid,
			onSpawnFailure,
		});
		const b = spawnPtyForTab({
			session: session({ id: 'sess-2' }),
			tab: tab(),
			onPid,
			onSpawnFailure,
		});

		release({ success: true, pid: 1 });
		await Promise.all([a, b]);

		expect(spawnTerminalTab).toHaveBeenCalledTimes(2);
		const ids = spawnTerminalTab.mock.calls.map((c) => c[0].sessionId).sort();
		expect(ids).toEqual(['sess-1-terminal-tab-1', 'sess-2-terminal-tab-1']);
	});

	it.each(AGENT_MODES)(
		'reports a failed spawn of a scratch tab the same way in a %s agent',
		async (mode) => {
			spawnTerminalTab.mockResolvedValue({ success: false });

			await spawnPtyForTab({
				session: session(agentModeFields(mode)),
				tab: tab(),
				onPid,
				onSpawnFailure,
			});

			// The caller keeps the tab for restart in every mode; only the message names the cause.
			expect(onSpawnFailure).toHaveBeenCalledWith(
				'tab-1',
				mode === 'local' ? expect.stringContaining('shell') : expect.stringContaining('SSH')
			);
			expect(onPid).not.toHaveBeenCalled();
		}
	);

	it('reports a failed startup-command tab the same way', async () => {
		spawnTerminalTab.mockResolvedValue({ success: false });

		await spawnPtyForTab({
			session: session(),
			tab: tab({ startupCommand: 'npm run dev' }),
			onPid,
			onSpawnFailure,
		});

		expect(onSpawnFailure).toHaveBeenCalledWith('tab-1', expect.any(String));
	});

	it('releases the in-flight guard when the spawn throws', async () => {
		spawnTerminalTab.mockRejectedValue(new Error('boom'));

		await spawnPtyForTab({ session: session(), tab: tab(), onPid, onSpawnFailure });

		expect(onSpawnFailure).toHaveBeenCalledWith('tab-1', 'boom');
		// A stuck guard would make the tab unspawnable for the rest of the session.
		expect(isSpawnInFlight('sess-1', 'tab-1')).toBe(false);
	});
});

/**
 * The PTY is born 80x24 unless the caller says otherwise
 * (`ProcessManager.spawnTerminalTab`). A program that asks the kernel for the
 * window size - nano, vim, less, top - then paints into that box no matter how
 * large the pane is, while ordinary command output still fills it because xterm
 * does the wrapping itself. So a caller that CAN measure its terminal has to
 * pass the measurement down, and a startup command makes it load-bearing: it is
 * written the instant the pid lands, before any resize could correct the size.
 */
describe('a terminal for an agent on a paired station', () => {
	const paired = () =>
		session({
			...pairedStationFields('paired:st1', 'st1'),
			aiTabs: [],
			terminalTabs: [],
			unifiedTabOrder: [],
		});

	beforeEach(() => {
		usePeerMirrorStore.setState({
			peers: { st1: { peerId: 'st1', remoteId: 'paired:st1', name: 'Studio' } },
		} as never);
		useNotificationStore.setState({ toasts: [] });
	});

	it('starts nothing and names the host', async () => {
		await spawnPtyForTab({ session: paired(), tab: tab(), onPid, onSpawnFailure });
		expect(spawnTerminalTab).not.toHaveBeenCalled();
		expect(onSpawnFailure).toHaveBeenCalledWith('tab-1', expect.stringContaining('Studio'));
	});

	it('opens no tab for a code block and says why', () => {
		const owner = paired();
		useSessionStore.setState({ sessions: [owner] });
		openTerminalForCommand(owner, 'codex login');
		expect(useSessionStore.getState().sessions[0].terminalTabs).toEqual([]);
		expect(useNotificationStore.getState().toasts.at(-1)?.message).toContain('Studio');
	});
});

describe('a bridge that refuses the spawn', () => {
	const notSent = () =>
		new BridgeTransportError('Not submitted: reconnecting to the host.', 'BRIDGE_RECONNECTING');

	it('reports a deferred start instead of leaving the tab silent', async () => {
		spawnTerminalTab.mockRejectedValue(notSent());
		const onSpawnDeferred = vi.fn();
		await spawnPtyForTab({
			session: session(),
			tab: tab(),
			onPid,
			onSpawnFailure,
			onSpawnDeferred,
		});
		expect(onSpawnDeferred).toHaveBeenCalledWith('tab-1');
		expect(onSpawnFailure).not.toHaveBeenCalled();
	});

	it('fails a one-shot command, which a later plain shell would silently drop', async () => {
		const owner = session({ aiTabs: [], terminalTabs: [], unifiedTabOrder: [] });
		useSessionStore.setState({ sessions: [owner] });
		openTerminalForCommand(owner, 'make');
		const current = useSessionStore.getState().sessions[0];
		spawnTerminalTab.mockRejectedValue(notSent());
		const onSpawnDeferred = vi.fn();
		await spawnPtyForTab({
			session: current,
			tab: current.terminalTabs![0],
			onPid,
			onSpawnFailure,
			onSpawnDeferred,
		});
		expect(onSpawnDeferred).not.toHaveBeenCalled();
		expect(onSpawnFailure).toHaveBeenCalledWith(
			current.terminalTabs![0].id,
			expect.stringContaining('Run the code block again')
		);
	});
});

describe('spawnPtyForTab size', () => {
	it('spawns at the size the caller measured', async () => {
		await spawnPtyForTab({
			session: session(),
			tab: tab(),
			cols: 170,
			rows: 59,
			onPid,
			onSpawnFailure,
		});

		expect(spawnTerminalTab.mock.calls[0][0]).toMatchObject({ cols: 170, rows: 59 });
	});

	it('omits the size when the caller has no terminal to measure', async () => {
		await spawnPtyForTab({ session: session(), tab: tab(), onPid, onSpawnFailure });

		const config = spawnTerminalTab.mock.calls[0][0];
		expect(config.cols).toBeUndefined();
		expect(config.rows).toBeUndefined();
	});

	it('sizes the shell before a startup command can run in it', async () => {
		const order: string[] = [];
		spawnTerminalTab.mockImplementation(() => {
			order.push('spawn');
			return Promise.resolve({ success: true, pid: 7 });
		});
		write.mockImplementation(() => {
			order.push('write');
			return Promise.resolve(undefined);
		});

		await spawnPtyForTab({
			session: session(),
			tab: tab({ startupCommand: 'nano notes.md' }),
			cols: 170,
			rows: 59,
			onPid,
			onSpawnFailure,
		});

		expect(order).toEqual(['spawn', 'write']);
		expect(spawnTerminalTab.mock.calls[0][0]).toMatchObject({ cols: 170, rows: 59 });
	});
});
