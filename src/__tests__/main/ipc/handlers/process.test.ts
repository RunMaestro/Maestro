import type { ProcessManager } from '../../../../main/process-manager/ProcessManager';
import { nodeSqliteBetterSqlite3Mock } from '../../../helpers/nodeSqlite';
const judgeTargets = vi.hoisted(() => ({ current: [] as { managerAgentId: string }[] }));
vi.mock('../../../../main/pianola/pianola-store-main', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/pianola/pianola-store-main')>()),
	readSupervisorTargets: () => judgeTargets.current,
}));

vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());
import { fakeAnchor } from '../../../helpers/mockAnchor';
import { AGENT_MODES, agentModeFields } from '../../../helpers/mockSession';
import { SYSTEM_PROMPT_TEMP_FILE_TTL_MS } from '../../../../shared/maestro-lib/turns/args';
import { cueAssistProcessId } from '../../../../shared/maestro-lib/agents/hosted-launch';
import { createPluginHeadlessAgentRunner } from '../../../../main/plugins/plugin-headless-agent-runner';
import { RelayConversations } from '../../../../main/plugins/relay-conversations';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { createInteractiveReplayController } from '../../../../main/agents/claude-interactive-replay';
import type { ProcessConfig } from '../../../../main/process-manager/types';
import { hostCallerRuns } from '../../../../main/agent-run/caller-identity';
import { CALLER_RUN_PROOF_FILE_ENV_VAR } from '../../../../shared/agentDelegation';
const writerGate = vi.hoisted(() => ({
	enabled: false,
	afterAcquire: undefined as ((processId: string) => void) | undefined,
}));
vi.mock('../../../../main/utils/provider-session-writer', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../main/utils/provider-session-writer')>();
	return {
		...actual,
		acquireProviderSessionWriter: (
			...args: Parameters<typeof actual.acquireProviderSessionWriter>
		) => {
			if (!writerGate.enabled) return Promise.resolve(() => {});
			const acquired = actual.acquireProviderSessionWriter(...args);
			const afterAcquire = writerGate.afterAcquire;
			if (afterAcquire) {
				// Observe the real, fulfilled lease before the caller's await reaction.
				// Return that same promise: no wrapper await or artificial scheduling gap.
				void acquired.then(
					() => afterAcquire(args[1]),
					() => {}
				);
			}
			return acquired;
		},
	};
});

import { acquireProviderSessionWriter } from '../../../../main/utils/provider-session-writer';
import { preparePermissionRelayArgs, cleanupSessionRelay } from '../../../../main/permission-relay';
vi.mock('../../../../main/permission-relay', () => ({
	initPermissionRelay: vi.fn(),
	preparePermissionRelayArgs: vi.fn().mockResolvedValue([]),
	cleanupSessionRelay: vi.fn(),
	resolvePermissionResponse: vi.fn(),
}));
import {
	registerSpawn,
	createPending,
	resolvePending,
} from '../../../../main/permission-relay/registry';
/**
 * Tests for the process IPC handlers
 *
 * These tests verify the process lifecycle management API:
 * - spawn: Start a new process for a session
 * - write: Send input to a process
 * - interrupt: Send SIGINT to a process
 * - kill: Terminate a process
 * - resize: Resize PTY dimensions
 * - getActiveProcesses: List all running processes
 * - runCommand: Execute a single command and capture output
 */

import { trackHeadlessAgentActivity } from '../../../../main/utils/headless-agent-activity';
import { holdShellRunEnv } from '../../../../main/utils/shell-run-env';
import * as os from 'os';
import * as fsp from 'fs/promises';
import { observePathRemote, type RemoteGrokLaunchIdentity } from '../../../../main/utils/remote-fs';
import { buildSshCommandWithStdin } from '../../../../main/utils/ssh-command-builder';
import { applyAgentConfigOverrides } from '../../../../shared/maestro-lib/launch/agent-args';
import { nativeAccountRef } from '../../../../shared/agentAccountDir';
import { canonicalJson } from '../../../../shared/canonicalJson';
import { fingerprintGrokSpawnSelection } from '../../../../shared/grokSpawnSelection';
import { sha256Hex } from '../../../../shared/maestro-lib/grok/host-seams';
import type { SpawnProcessConfig } from '../../../../main/ipc/handlers/process/spawn-types';
import type { SshRemoteConfig } from '../../../../shared/types';
import { setMaestroLibSshTranslationFs } from '../../../../shared/maestro-lib/host';
import { projectKnowledgeHost } from '../../../../shared/maestro-lib/translation/knowledge-binding';
import type { TranslationFs } from '../../../../shared/maestro-lib/translation/fs-port';
import { MCP_CONFIG_BY_AGENT } from '../../../../shared/plugins/mcp-agent-config';
import type { ProviderSwitchTab } from '../../../../shared/maestro-lib/agents/providerSwap';
import type { SpawnResult } from '../../../../main/process-manager/types';
import * as path from 'path';
import { resolveSshPath } from '../../../../main/utils/cliDetection';
import { describe, it, expect, assert, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import {
	registerProcessHandlers,
	ProcessHandlerDependencies,
} from '../../../../main/ipc/handlers/process';
import { getDefaultShell } from '../../../../main/stores/defaults';
import { isOpencodeReadOnlyConfig } from '../../../../shared/opencodePermissions';
import { stripThinkingFromTranscript } from '../../../../main/agents/claude-transcript-sanitizer';
import { checkCustomPath } from '../../../../shared/maestro-lib/launch/path-prober';
import { getChildProcesses } from '../../../../main/process-manager/utils/childProcessInfo';
import { getRemoteChildProcesses } from '../../../../main/utils/remote-process-info';
import { REMOTE_SHELL_PID_REPORT } from '../../../../main/process-manager/utils/remoteShellPid';
import { sampleProcessUsage } from '../../../../main/process-manager/utils/processUsage';
import { probeClaudeSlashCommandsCached } from '../../../../main/agents/claude-slash-command-probe';
import {
	primeOmpModelCatalog,
	computeOmpCatalogKey,
} from '../../../../main/agents/omp-model-catalog';
import { runAsActingUser } from '../../../../main/web-server/auth/acting-user';
import { setComeHomeRunner } from '../../../../main/federation/come-home';
import {
	CONSULT_CHAIN_ENV_VAR,
	CONSULT_DEPTH_ENV_VAR,
	isConsultChainId,
} from '../../../../shared/consultBudget';
import {
	configureAgentRunOn,
	resetAgentRunOnForTests,
	type AgentRunOnDeps,
} from '../../../../main/local-models/run-on';
import { MODEL_SERVER_ENDPOINT_ID } from '../../../../shared/local-models/model-server';
import {
	RUN_ON_KEY_ENV_VAR,
	RUN_ON_DEFAULT_CONTEXT_TOKENS,
	RUN_ON_PLACEHOLDER_KEY,
} from '../../../../shared/local-models/run-on';
import { getContextWindowValue } from '../../../../shared/maestro-lib/launch/agent-args';
import { logger } from '../../../../main/utils/logger';
import { pluginToolRunIdentity } from '../../../../main/plugins/plugin-tool-run-identity';
import {
	noteTurnActor,
	resolveTurnActor,
	resetTurnActors,
} from '../../../../main/web-server/auth/turn-attribution';
import { isolateAgentEnv } from '../../../helpers/agentEnvIsolation';
import { setActivePluginManager } from '../../../../main/plugins/plugin-manager-singleton';
import { spawnTurn } from '../../../../main/ipc/handlers/process/spawn-turn';
import { powerManager } from '../../../../main/power-manager';
import { setupExitListener } from '../../../../main/process-listeners/exit-listener';

// Mock electron's ipcMain
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		app: { getPath: vi.fn(() => '/test-data') },
	})
);

// Mock the logger
const mockNoteSshExit = vi.fn();
vi.mock('../../../../main/ssh-reachability', () => ({
	noteSshExit: (...args: unknown[]) => mockNoteSshExit(...args),
}));

vi.mock('../../../../shared/maestro-lib/launch/path-prober', () => ({
	checkCustomPath: vi.fn(async (customPath: string) => ({ exists: true, path: customPath })),
}));

// Keep real Grok launch validation while mocking the argument builders.
vi.mock('../../../../shared/maestro-lib/launch/agent-args', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../shared/maestro-lib/launch/agent-args')>();
	return {
		...actual,
		buildAgentArgs: vi.fn<typeof actual.buildAgentArgs>((_agent, opts) => opts.baseArgs || []),
		applyAgentConfigOverrides: vi.fn<typeof actual.applyAgentConfigOverrides>((_agent, args) => ({
			args,
			modelSource: 'default',
			customArgsSource: 'none',
			customEnvSource: 'none',
			effectiveCustomEnvVars: undefined,
		})),
		getContextWindowValue: vi.fn(() => 0),
	};
});

// Mock node-pty (required for process-manager but not directly used in these tests)
vi.mock('node-pty', () => ({
	spawn: vi.fn(),
}));

// Mock streamJsonBuilder for SSH image tests
vi.mock('../../../../main/process-manager/utils/streamJsonBuilder', () => ({
	buildStreamJsonMessage: vi.fn((prompt: string, images: string[]) => {
		// Return a realistic stream-json message for assertion
		const content: any[] = [];
		for (const img of images) {
			content.push({ type: 'image', source: { type: 'base64', data: img } });
		}
		content.push({ type: 'text', text: prompt });
		return JSON.stringify({ type: 'user', message: { role: 'user', content } });
	}),
}));

// Mock ssh-command-builder to handle async buildSshCommandWithStdin
// This mock dynamically builds the SSH command based on input to support all test cases
// The production code now uses buildSshCommandWithStdin (stdin-based execution) instead of buildSshCommand
vi.mock('../../../../main/utils/ssh-command-builder', () => ({
	buildSshCommandWithStdin: vi.fn().mockImplementation(async (config, remoteOptions) => {
		const args: string[] = [];

		// Add identity file if provided
		if (config.privateKeyPath) {
			args.push('-i', config.privateKeyPath.replace('~', '/Users/test'));
		}

		// Add SSH options
		args.push('-o', 'BatchMode=yes');
		args.push('-o', 'StrictHostKeyChecking=accept-new');
		args.push('-o', 'ConnectTimeout=10');
		args.push('-o', 'RequestTTY=no');

		// Add port if not default
		if (config.port !== 22) {
			args.push('-p', config.port.toString());
		}

		// Build destination - use user@host if username provided, otherwise just host
		if (config.username && config.username.trim()) {
			args.push(`${config.username}@${config.host}`);
		} else {
			args.push(config.host);
		}

		// For stdin-based execution, the remote command is just /bin/bash
		args.push('/bin/bash');

		// Build the stdin script that would be sent to bash
		const scriptLines: string[] = [];
		scriptLines.push(
			'export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"'
		);

		if (remoteOptions.cwd) {
			scriptLines.push(`cd '${remoteOptions.cwd}' || exit 1`);
		}

		// Add env vars if present
		const mergedEnv = { ...(config.remoteEnv || {}), ...(remoteOptions.env || {}) };
		for (const [key, value] of Object.entries(mergedEnv)) {
			scriptLines.push(`export ${key}='${value}'`);
		}

		// Build command with args
		const cmdWithArgs =
			`${remoteOptions.command} ${remoteOptions.args.map((a: string) => `'${a}'`).join(' ')}`.trim();
		scriptLines.push(`exec ${cmdWithArgs}`);

		let stdinScript = scriptLines.join('\n') + '\n';
		if (remoteOptions.stdinInput) {
			stdinScript += remoteOptions.stdinInput;
		}

		return { command: 'ssh', args, stdinScript };
	}),
	buildSshCommand: vi.fn().mockImplementation(async (config, remoteOptions) => {
		// Legacy function - kept for backwards compatibility but tests primarily use buildSshCommandWithStdin
		const args: string[] = ['-tt'];

		if (config.privateKeyPath) {
			args.push('-i', config.privateKeyPath.replace('~', '/Users/test'));
		}

		args.push('-o', 'BatchMode=yes');
		args.push('-o', 'StrictHostKeyChecking=accept-new');
		args.push('-o', 'ConnectTimeout=10');

		if (config.port !== 22) {
			args.push('-p', config.port.toString());
		}

		if (config.username && config.username.trim()) {
			args.push(`${config.username}@${config.host}`);
		} else {
			args.push(config.host);
		}

		const commandParts: string[] = [];
		if (remoteOptions.cwd) {
			commandParts.push(`cd '${remoteOptions.cwd}'`);
		}

		const mergedEnv = { ...(config.remoteEnv || {}), ...(remoteOptions.env || {}) };
		const envParts: string[] = [];
		for (const [key, value] of Object.entries(mergedEnv)) {
			envParts.push(`${key}='${value}'`);
		}

		const cmdWithArgs =
			`'${remoteOptions.command}' ${remoteOptions.args.map((a: string) => `'${a}'`).join(' ')}`.trim();
		const fullCmd = envParts.length > 0 ? `${envParts.join(' ')} ${cmdWithArgs}` : cmdWithArgs;
		commandParts.push(fullCmd);

		const remoteCommand = commandParts.join(' && ');
		args.push(`$SHELL -lc "${remoteCommand}"`);

		return { command: 'ssh', args };
	}),
	buildRemoteCommand: vi.fn((opts) => {
		const parts: string[] = [];
		if (opts.cwd) {
			parts.push(`cd '${opts.cwd}'`);
		}
		const envParts: string[] = [];
		if (opts.env) {
			for (const [key, value] of Object.entries(opts.env)) {
				envParts.push(`${key}='${value}'`);
			}
		}
		const cmdWithArgs =
			`'${opts.command}' ${opts.args.map((a: string) => `'${a}'`).join(' ')}`.trim();
		const fullCmd = envParts.length > 0 ? `${envParts.join(' ')} ${cmdWithArgs}` : cmdWithArgs;
		parts.push(fullCmd);
		return parts.join(' && ');
	}),
}));

// Mock cliDetection to provide a resolved SSH path
vi.mock('../../../../main/utils/cliDetection', () => ({
	resolveSshPath: vi.fn().mockResolvedValue('ssh'),
	getExpandedEnv: vi.fn(() => ({ ...process.env })),
}));

// Mock platformDetection. Default mirrors the host so the existing
// `appendSystemPrompt delivery` test still picks the right branch on
// Windows CI; new tests override per-case with mockReturnValue(true).
vi.mock('../../../../shared/platformDetection', () => ({
	isWindows: vi.fn(() => process.platform === 'win32'),
	isMacOS: vi.fn(() => process.platform === 'darwin'),
	isLinux: vi.fn(() => process.platform === 'linux'),
}));

vi.mock('../../../../main/process-manager/utils/childProcessInfo', () => ({
	getChildProcesses: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../../main/utils/remote-process-info', () => ({
	getRemoteChildProcesses: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../../main/process-manager/utils/processUsage', () => ({
	sampleProcessUsage: vi.fn().mockResolvedValue(new Map()),
}));

// Mock the omp model catalog so the spawn handler's catalog prime can be
// asserted at the module boundary without launching a real `omp` subprocess.
// computeOmpCatalogKey returns a stable sentinel so the prime's third arg is
// deterministic; primeOmpModelCatalog resolves immediately so the bounded
// Promise.race in the handler proceeds without waiting on the real cap. The
// real buildOmpPrimeEnv is retained (it's a pure env builder) so the test can
// assert the actual PATH the handler hands to the prime.
vi.mock('../../../../main/agents/omp-model-catalog', async () => {
	const actual = await vi.importActual<typeof import('../../../../main/agents/omp-model-catalog')>(
		'../../../../main/agents/omp-model-catalog'
	);
	return {
		...actual,
		primeOmpModelCatalog: vi.fn().mockResolvedValue(undefined),
		computeOmpCatalogKey: vi.fn(() => 'omp-catalog-key'),
	};
});

// Mock fs/promises so the new temp-file tests can assert on writeFile/unlink
// without touching the real filesystem. Other tests in this file don't use
// fs/promises, so the module-level mock is safe.
vi.mock('../../../../main/utils/remote-fs', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/utils/remote-fs')>()),
	observePathRemote: vi.fn(),
}));

vi.mock('fs/promises', () => ({
	realpath: vi.fn(),
	stat: vi.fn(),
	readFile: vi.fn(),
	writeFile: vi.fn().mockResolvedValue(undefined),
	unlink: vi.fn().mockResolvedValue(undefined),
}));

// Mock sentry - captureException is asserted on by the new cleanup-error
// tests; addBreadcrumb is a no-op stub so existing tests don't hit real Sentry.

// Mock the transcript sanitizer so the API-resume gate can be asserted without
// touching a real Claude Code transcript on disk.
vi.mock('../../../../main/agents/claude-transcript-sanitizer', () => ({
	stripThinkingFromTranscript: vi.fn(() => ({
		sanitized: false,
		droppedRows: 0,
		strippedBlocks: 0,
		backupPath: null,
	})),
}));

// Mock the remote maestro-p probe. An SSH-enabled Claude spawn warms it before
// resolving the token mode, and the real one shells out to `ssh` against the
// fixture host: CI fails that DNS lookup fast, a local resolver can take 30s
// and time the test out. `undefined` is the probe's own "could not determine".
vi.mock('../../../../main/agents/probeRemoteMaestroP', () => ({
	ensureRemoteMaestroPProbed: vi.fn().mockResolvedValue(undefined),
}));

// Mock the token proxy's launch check. The real one reads its port from the
// data dir and can bind a socket; a spawn test decides the answer instead.
const mockEnsureTokenProxyForGateway = vi.hoisted(() =>
	vi.fn(
		async (_gatewayUrl: string): Promise<{ ok: true } | { ok: false; error: string }> => ({
			ok: true,
		})
	)
);
// The launch URL is the stored gateway unless it is the Maestro proxy, which
// only the service (it knows the port) can tell.
const mockTokenProxyLaunchGatewayUrl = vi.hoisted(() =>
	vi.fn(async (_agentId: string | undefined, gatewayUrl: string | undefined) => gatewayUrl)
);
// Retrieval is off unless a test turns it on; a launch binding is the
// service's to issue, so the default is none.
const mockAgentHasTokenProxyRetrieval = vi.hoisted(() => vi.fn(async (_agentId: string) => false));
const mockRegisterTokenProxyRecoveryLaunch = vi.hoisted(() =>
	vi.fn(
		async (
			_agentId: string,
			_gatewayUrl: string,
			_recovery: unknown
		): Promise<{ gatewayUrl: string; release: () => void } | null> => null
	)
);
vi.mock('../../../../main/local-models/proxy/service', () => ({
	agentHasTokenProxyRetrieval: mockAgentHasTokenProxyRetrieval,
	ensureTokenProxyForGateway: mockEnsureTokenProxyForGateway,
	registerTokenProxyRecoveryLaunch: mockRegisterTokenProxyRecoveryLaunch,
	tokenProxyLaunchGatewayUrl: mockTokenProxyLaunchGatewayUrl,
}));

// The slash-command probe would run a real claude; tests assert on the call.
vi.mock('../../../../main/agents/claude-slash-command-probe', () => ({
	probeClaudeSlashCommandsCached: vi.fn().mockResolvedValue(null),
}));

// A Sketch Book restricted turn's server, without writing its script to disk.
vi.mock('../../../../main/sketch/sketch-mcp-install', () => ({
	sketchRestrictedMcpServer: vi.fn(async (agentId: string) => ({
		name: 'maestro-sketch',
		command: 'node',
		args: ['/data/sketch-mcp-server.js'],
		env: { MAESTRO_SKETCH_AGENT_ID: agentId },
		tools: ['sketch_list', 'sketch_add_elements'],
	})),
}));

// Mock the prompt manager so the copilot-preamble injection has deterministic
// content without bootstrapping the real prompt cache. Per-test overrides use
// mockReturnValueOnce / mockImplementation.
vi.mock('../../../../main/prompt-manager', () => ({
	getPrompt: vi.fn((id: string) => {
		if (id === 'copilot-preamble') return 'COPILOT_PREAMBLE_TEXT';
		return '';
	}),
}));

describe('process IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	let mockProcessManager: {
		spawn: ReturnType<typeof vi.fn<(config: ProcessConfig) => SpawnResult>>;
		write: ReturnType<typeof vi.fn>;
		interrupt: ReturnType<typeof vi.fn>;
		kill: ReturnType<typeof vi.fn>;
		resize: ReturnType<typeof vi.fn>;
		getAll: ReturnType<typeof vi.fn>;
		get: ReturnType<typeof vi.fn>;
		startRestoredDurableTurns: ReturnType<typeof vi.fn>;
		on: ReturnType<typeof vi.fn>;
		off: ReturnType<typeof vi.fn>;
		runCommand: ReturnType<typeof vi.fn>;
		spawnTerminalTab: ReturnType<typeof vi.fn>;
		spawnChecked: ReturnType<typeof vi.fn>;
	};
	let mockAgentDetector: {
		getAgent: ReturnType<typeof vi.fn>;
	};
	let mockAgentConfigsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
	};
	let mockSettingsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
	};
	let mockSessionsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
	};
	let deps: ProcessHandlerDependencies;

	beforeEach(() => {
		writerGate.enabled = false;
		writerGate.afterAcquire = undefined;
		// Clear mocks
		vi.clearAllMocks();
		vi.mocked(checkCustomPath).mockImplementation(async (customPath) => ({
			exists: true,
			path: customPath,
		}));

		// Create mock process manager
		mockProcessManager = {
			spawn: vi.fn<(config: ProcessConfig) => SpawnResult>(),
			write: vi.fn(),
			interrupt: vi.fn(),
			kill: vi.fn(),
			resize: vi.fn(),
			getAll: vi.fn().mockReturnValue([]),
			get: vi.fn(),
			startRestoredDurableTurns: vi.fn(),
			on: vi.fn(),
			off: vi.fn(),
			runCommand: vi.fn(),
			spawnTerminalTab: vi.fn(),
			// Grok spawns pass the handler's launch fence (see ProcessManager.spawnChecked).
			spawnChecked: vi.fn(
				async (config: ProcessConfig, options?: Parameters<ProcessManager['spawnChecked']>[1]) => {
					const error = await options?.beforeSpawn?.();
					if (error) return { success: false, pid: 0, error };
					options?.assertSpawnAllowed?.();
					return mockProcessManager.spawn(config);
				}
			),
		};

		// Create mock agent detector
		mockAgentDetector = {
			getAgent: vi.fn(),
		};

		// Create mock config store
		mockAgentConfigsStore = {
			get: vi.fn().mockReturnValue({}),
			set: vi.fn(),
		};

		// Create mock settings store
		mockSettingsStore = {
			get: vi.fn().mockImplementation((_key, defaultValue) => defaultValue),
			set: vi.fn(),
		};

		// Create mock sessions store. Defaults to an empty session list so the
		// spawn handler's stale-claudeInteractive cleanup branch reads cleanly.
		mockSessionsStore = {
			get: vi.fn().mockImplementation((_key, defaultValue) => defaultValue),
			set: vi.fn(),
		};

		// Create mock main window for SSH remote event emission
		const mockMainWindow = {
			isDestroyed: vi.fn().mockReturnValue(false),
			webContents: {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			},
		};

		// Create dependencies
		deps = {
			getProcessManager: () => mockProcessManager as any,
			getAgentDetector: () => mockAgentDetector as any,
			agentConfigsStore: mockAgentConfigsStore as any,
			settingsStore: mockSettingsStore as any,
			sessionsStore: mockSessionsStore as any,
			getMainWindow: () => mockMainWindow as any,
		};

		ipc.clear();

		// Register handlers
		registerProcessHandlers(deps);
	});

	afterEach(() => {
		ipc.clear();
	});

	const DEFAULT_SSH_REMOTE = {
		id: 'remote-1',
		name: 'Dev Server',
		host: 'dev.example.com',
		port: 22,
		username: 'devuser',
		privateKeyPath: '~/.ssh/id_ed25519',
		enabled: true,
		remoteEnv: { REMOTE_VAR: 'remote-value' },
	};

	const setSettings = (values: Record<string, unknown>) => {
		mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
			key in values ? values[key] : defaultValue
		);
	};

	const setSessions = (sessions: unknown[]) => {
		mockSessionsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
			key === 'sessions' ? sessions : defaultValue
		);
	};

	const reRegisterWith = (overrides: Partial<ProcessHandlerDependencies>) => {
		deps = { ...deps, ...overrides };
		ipc.clear();
		registerProcessHandlers(deps);
	};

	const attachWindowSendSpy = (safeSendSpy?: ReturnType<typeof vi.fn>) => {
		const sendSpy = vi.fn();
		reRegisterWith({
			...(safeSendSpy ? { safeSend: safeSendSpy } : {}),
			getMainWindow: () =>
				({
					isDestroyed: vi.fn().mockReturnValue(false),
					webContents: {
						send: sendSpy,
						isDestroyed: vi.fn().mockReturnValue(false),
					},
				}) as any,
		});
		return sendSpy;
	};

	const mainWindowSend = () =>
		(
			deps.getMainWindow() as unknown as {
				webContents: { send: ReturnType<typeof vi.fn> };
			}
		).webContents.send;

	const bindProcessEvents = () => {
		const events = new EventEmitter();
		Object.assign(mockProcessManager, {
			on: events.on.bind(events),
			off: events.off.bind(events),
		});
		return events;
	};

	const invokeSpawn = (config: Record<string, unknown>, event: unknown = {}) =>
		handlers.get('process:spawn')!(event as any, config);

	const spawnAndCapture = async (
		agent: Record<string, unknown> | null,
		config: Record<string, unknown>,
		pid = 12345
	) => {
		mockAgentDetector.getAgent.mockResolvedValue(agent);
		mockProcessManager.spawn.mockReturnValue({ pid, success: true });
		await invokeSpawn({ sessionId: 'session-1', cwd: '/test', args: [], ...config });
		return mockProcessManager.spawn.mock.calls[0][0];
	};

	const withEnvOverride = async (
		key: string,
		value: string | undefined,
		fn: () => Promise<void>
	) => {
		const saved = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
		try {
			await fn();
		} finally {
			if (saved === undefined) delete process.env[key];
			else process.env[key] = saved;
		}
	};

	describe('registration', () => {
		it('should register all process handlers', () => {
			const expectedChannels = [
				'concerto-html:restore',
				'process:spawn',
				'process:write',
				'process:steer',
				'process:broadcast-user-input',
				'process:broadcast-transcript-changed',
				'process:interrupt',
				'process:closeAgent',
				'process:kill',
				'process:resize',
				'process:getActiveProcesses',
				'process:getHeadlessActivity',
				'process:getPendingPermissions',
				'process:isTerminalBusy',
				'process:spawnTerminalTab',
				'process:runCommand',
				'permission:respond',
				'process:cancelCommand',
				'harnessControl:listPending',
				'harnessControl:respond',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel)).toBe(true);
			}
			expect(handlers.size).toBe(expectedChannels.length);
			expect(ipcMain.on).toHaveBeenCalledWith('concerto-html:release', expect.any(Function));
		});
	});

	describe('process:broadcast-transcript-changed (M13)', () => {
		it("tells this host's Federation clients to read the tab again, and ignores malformed ids", async () => {
			const safeSendSpy = vi.fn();
			deps = { ...deps, safeSend: safeSendSpy };
			ipc.clear();
			registerProcessHandlers(deps);
			const handler = handlers.get('process:broadcast-transcript-changed')!;

			await handler({} as any, 'agent-1', 'tab-2');
			expect(safeSendSpy).toHaveBeenCalledExactlyOnceWith(
				'process:transcript-changed',
				'agent-1-ai-tab-2',
				'agent-1',
				'tab-2'
			);

			safeSendSpy.mockClear();
			await handler({} as any, 'agent-1', 42);
			await handler({} as any, '', 'tab-2');
			await handler({} as any, { id: 'x' }, 'tab-2');
			expect(safeSendSpy).not.toHaveBeenCalled();
		});
	});

	describe('process:getPendingPermissions', () => {
		it('returns authoritative pending process and request IDs with a version', async () => {
			const spawn = registerSpawn({ sessionId: 'agent-ai-tab', tabId: 'tab' });
			try {
				const pending = createPending('process-snapshot', spawn.token);
				const snapshot = await handlers.get('process:getPendingPermissions')!({});
				expect(snapshot).toEqual({
					version: expect.any(Number),
					processIds: ['agent-ai-tab'],
					requestIds: ['process-snapshot'],
				});
				resolvePending('process-snapshot', { behavior: 'allow' });
				await pending;
				expect((await handlers.get('process:getPendingPermissions')!({})).processIds).toEqual([]);
				expect((await handlers.get('process:getPendingPermissions')!({})).requestIds).toEqual([]);
			} finally {
				spawn.cleanup();
			}
		});
	});

	describe('process:getHeadlessActivity', () => {
		it('reads independent live run counts without creating a desktop process', async () => {
			const query = handlers.get('process:getHeadlessActivity')!;
			const first = trackHeadlessAgentActivity('relay-target');
			const second = trackHeadlessAgentActivity('relay-target');
			try {
				const snapshot = await query({});
				expect(snapshot.counts['relay-target']).toBe(2);
				first();
				first();
				const next = await query({});
				expect(next.counts['relay-target']).toBe(1);
				expect(next.revision).toBeGreaterThan(snapshot.revision);
				second();
				expect((await query({})).counts['relay-target']).toBeUndefined();
			} finally {
				first();
				second();
			}
		});
	});

	describe('Concerto HTML restore', () => {
		it('restores a validated recently closed document', async () => {
			const handler = handlers.get('concerto-html:restore');

			const revision = await handler!({}, 'movement', 'mockup', '<button>Fresh</button>');

			expect(revision).toBeTypeOf('number');
		});

		it('rejects an invalid restore request', async () => {
			const handler = handlers.get('concerto-html:restore');

			await expect(handler!({}, 'bogus', '', null)).rejects.toThrow(
				'Invalid Concerto HTML restore request'
			);
		});
	});

	describe('process:spawn', () => {
		it.each([
			'foreign-window',
			'web-bridge',
			'wrong-marker',
			'payload',
			'model',
			'conversation',
			'valid',
		] as const)(
			'checks owning desktop and exact queue intent before host release (%s)',
			async (mode) => {
				const item = {
					id: 'dispatch',
					tabId: 'tab',
					type: 'message',
					text: 'Pinned prompt',
					pendingAdmissionId: 'dispatch',
					turnSettings: { model: 'pinned-model', effort: 'high' },
				};
				const agent = {
					id: 'queue-agent',
					toolType: 'claude-code',
					cwd: '/project',
					aiTabs: [{ id: 'tab', agentSessionId: 'conversation', permissionMode: 'standard' }],
					executionQueue: [item],
				};
				mockSessionsStore.get.mockImplementation((key, fallback) =>
					key === 'sessions' ? [agent] : fallback
				);
				deps.getWindowForSession = () => ({ webContents: { id: 7 } }) as never;
				const prepare = vi.fn().mockRejectedValue(new Error('ReachedHostRelease'));
				deps.getWebServer = () => ({ prepareQueueSpawnFromMain: prepare }) as never;
				const config = {
					sessionId: 'queue-agent-ai-tab',
					toolType: 'claude-code',
					cwd: '/project',
					command: 'claude',
					args: [],
					pianolaDispatchId: mode === 'wrong-marker' ? 'foreign' : 'dispatch',
					pianolaQueueItemId: 'dispatch',
					agentSessionId: mode === 'conversation' ? 'other' : 'conversation',
					prompt: mode === 'payload' ? 'Changed prompt' : item.text,
					sessionCustomModel: mode === 'model' ? 'other-model' : 'pinned-model',
					sessionCustomEffort: 'high',
					readOnlyMode: false,
					permissionMode: 'standard',
				};
				const event =
					mode === 'web-bridge'
						? { clientId: 'web' }
						: { sender: { id: mode === 'foreign-window' ? 8 : 7, isDestroyed: () => false } };
				await expect(handlers.get('process:spawn')!(event, config)).rejects.toThrow(
					mode === 'valid' ? 'ReachedHostRelease' : /Dispatch/
				);
				expect(prepare).toHaveBeenCalledTimes(mode === 'valid' ? 1 : 0);
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			}
		);

		it('refuses every agent turn of a lifted agent with its peer:agentId pointer, but not a shell', async () => {
			const lifted = {
				id: 'lifted-agent',
				name: 'Lifted',
				toolType: 'claude-code',
				cwd: '/project',
				aiTabs: [{ id: 'tab' }],
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			};
			mockSessionsStore.get.mockImplementation((key, fallback) =>
				key === 'sessions' ? [lifted] : fallback
			);
			// Hosting is opt-in: the refusal applies only once it is switched on, after the
			// default-off migration ran.
			mockSettingsStore.get.mockImplementation((key, fallback) =>
				key === 'federationHostedAgents' || key === 'migration_federationHostingDefaultOffV1'
					? true
					: fallback
			);
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				path: '/usr/bin/claude',
				requiresPty: false,
			});
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });
			const spawn = (sessionId: string, toolType: string) =>
				handlers.get('process:spawn')!(
					{},
					{ sessionId, toolType, cwd: '/project', command: 'claude', args: [] }
				);

			await expect(spawn('lifted-agent-ai-tab', 'claude-code')).rejects.toThrow(
				'Send to build-box:host-1 instead.'
			);
			await expect(spawn('lifted-agent-batch-1', 'claude-code')).rejects.toThrow(
				'build-box:host-1'
			);
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();

			// A shell tab is not a turn: it is never refused for the lift.
			const shell = await spawn('lifted-agent-terminal-1', 'terminal').catch(
				(error: Error) => error
			);
			expect(shell instanceof Error ? shell.message : '').not.toContain('build-box');
		});

		it.each(AGENT_MODES)(
			'starts the Cue AI chat helper for a %s agent, and still refuses a real turn when hosted',
			async (mode) => {
				const agent = {
					id: 'mode-agent',
					name: 'Mode',
					toolType: 'claude-code',
					cwd: '/project',
					aiTabs: [{ id: 'tab' }],
					...agentModeFields(mode),
				};
				mockSessionsStore.get.mockImplementation((key, fallback) =>
					key === 'sessions' ? [agent] : fallback
				);
				// Hosting on, after the default-off migration ran (the gate reads both).
				mockSettingsStore.get.mockImplementation((key, fallback) =>
					key === 'federationHostedAgents' || key === 'migration_federationHostingDefaultOffV1'
						? true
						: fallback
				);
				mockAgentDetector.getAgent.mockResolvedValue({
					id: 'claude-code',
					path: '/usr/bin/claude',
					requiresPty: false,
				});
				mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });
				const spawn = (sessionId: string) =>
					handlers.get('process:spawn')!(
						{},
						{ sessionId, toolType: 'claude-code', cwd: '/project', command: 'claude', args: [] }
					);

				// The same helper launch in every mode: never refused for the lift.
				const helper = await spawn(cueAssistProcessId('mode-agent', 1)).catch(
					(error: Error) => error
				);
				expect(helper instanceof Error ? helper.message : '').not.toContain('box:h1');

				// A real turn stays refused for a hosted agent only.
				const turn = await spawn('mode-agent-ai-tab').catch((error: Error) => error);
				expect(turn instanceof Error ? turn.message : '').toContain(
					mode === 'hosted' ? 'Send to box:h1 instead.' : ''
				);
				if (mode !== 'hosted') {
					expect(turn instanceof Error ? turn.message : '').not.toContain('box:h1');
				}
			}
		);

		it.each([true, false])(
			'blocks provider spawns for a station row with hosting=%s',
			async (enabled) => {
				mockSessionsStore.get.mockImplementation((key, fallback) =>
					key === 'sessions'
						? [
								{
									id: 'station-row',
									liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1, stationRemoteId: 'r1' },
								},
							]
						: fallback
				);
				mockSettingsStore.get.mockImplementation((key, fallback) =>
					key === 'migration_federationHostingDefaultOffV1'
						? true
						: key === 'federationHostedAgents'
							? enabled
							: fallback
				);
				for (const sessionId of ['station-row-ai-tab', cueAssistProcessId('station-row', 1)]) {
					await expect(
						handlers.get('process:spawn')!(
							{},
							{
								sessionId,
								toolType: 'claude-code',
								cwd: '/project',
								command: 'claude',
								args: [],
								sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
							}
						)
					).rejects.toThrow('can only run on its linked Federation station');
				}
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			}
		);

		it('with hosting off, refuses a lifted agent turn until it is home, but not a shell', async () => {
			const lifted = {
				id: 'lifted-agent',
				name: 'Lifted',
				toolType: 'claude-code',
				cwd: '/project',
				aiTabs: [{ id: 'tab' }],
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			};
			mockSessionsStore.get.mockImplementation((key, fallback) =>
				key === 'sessions' ? [lifted] : fallback
			);
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				path: '/usr/bin/claude',
				requiresPty: false,
			});
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });

			const outcome = await handlers.get('process:spawn')!(
				{},
				{
					sessionId: 'lifted-agent-ai-tab',
					toolType: 'claude-code',
					cwd: '/project',
					command: 'claude',
					args: [],
				}
			).catch((error: Error) => error);

			// It would resume the provider session its host owns: refused until the come-home job
			// clears the pointer. The window holds the message in the queue meanwhile.
			expect(outcome instanceof Error ? outcome.message : '').toContain(
				'"Lifted" is still on its Federation host. Bringing this agent back from build-box.'
			);
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();

			// R3: once a run could not bring it home, the refusal says why, as its queued card does.
			setComeHomeRunner({
				run: vi.fn(),
				lastReport: () => ({
					startedAt: 1,
					finishedAt: 2,
					agents: [
						{
							id: 'lifted-agent',
							name: 'Lifted',
							from: 'build-box:host-1',
							result: 'failed',
							reason: 'This machine could not restore it: timed out.',
							notices: [],
						},
					],
				}),
			});
			try {
				const refused = await handlers.get('process:spawn')!(
					{},
					{
						sessionId: 'lifted-agent-ai-tab',
						toolType: 'claude-code',
						cwd: '/project',
						command: 'claude',
						args: [],
					}
				).catch((error: Error) => error);
				expect(refused instanceof Error ? refused.message : '').toBe(
					'"Lifted" is still on its Federation host. Waiting to bring this agent back from build-box: This machine could not restore it: timed out. Maestro tries again every 5 minutes. Its messages wait in its queue.'
				);
			} finally {
				setComeHomeRunner(null);
			}
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();

			const shell = await handlers.get('process:spawn')!(
				{},
				{
					sessionId: 'lifted-agent-terminal-1',
					toolType: 'terminal',
					cwd: '/project',
					command: 'zsh',
					args: [],
				}
			).catch((error: Error) => error);
			expect(shell instanceof Error ? shell.message : '').not.toContain('Federation host');
		});

		it('holds a lifted agent for the come-home job while the default-off migration could not write', async () => {
			// The old `true` is still on disk with no marker: the gate keeps hosting off, so the
			// launch guard must too, or the agent would be sent to a host no mirror reaches.
			const lifted = {
				id: 'lifted-agent',
				name: 'Lifted',
				toolType: 'claude-code',
				cwd: '/project',
				aiTabs: [{ id: 'tab' }],
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			};
			mockSessionsStore.get.mockImplementation((key, fallback) =>
				key === 'sessions' ? [lifted] : fallback
			);
			mockSettingsStore.get.mockImplementation((key: string, fallback: unknown) => {
				if (key === 'federationHostedAgents' || key === 'federationAutoMove') return true;
				if (key === 'sshRemotes') {
					return [
						{
							id: 'remote-1',
							name: 'Dev Server',
							host: 'dev.example.com',
							port: 22,
							username: 'devuser',
							privateKeyPath: '',
							enabled: true,
						},
					];
				}
				return fallback;
			});
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				path: '/usr/bin/claude',
				requiresPty: false,
			});
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });

			const outcome = await handlers.get('process:spawn')!(
				{},
				{
					sessionId: 'lifted-agent-ai-tab',
					toolType: 'claude-code',
					cwd: '/project',
					command: 'claude',
					args: [],
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				}
			).catch((error: Error) => error);

			// Hosting reads off, as the gate reads it: never the hosted refusal that points at the
			// host. The agent waits for the come-home job instead, which brings it back to run here
			// over SSH; until then a turn would resume the provider session its host owns.
			const message = outcome instanceof Error ? outcome.message : '';
			expect(message).not.toContain('Send to build-box:host-1 instead.');
			expect(message).toContain(
				'"Lifted" is still on its Federation host. Bringing this agent back from build-box.'
			);
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
		});

		it('binds an announced first desktop provider id before a CLI resume can start', async () => {
			writerGate.enabled = true;
			const events = bindProcessEvents();
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'codex',
				path: '/usr/bin/codex',
				requiresPty: false,
			});
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });
			const processId = 'first-agent-ai-first-tab';
			await handlers.get('process:spawn')!(
				{},
				{ sessionId: processId, toolType: 'codex', cwd: '/test', command: 'codex', args: [] }
			);
			events.emit('session-id', processId, 'newly-announced-provider');
			const spawn = vi.fn(async () => ({
				success: true,
				response: 'cli answer',
				agentSessionId: 'newly-announced-provider',
			}));
			const run = createPluginHeadlessAgentRunner({
				getAgent: () => ({
					id: 'first-agent',
					toolType: 'codex',
					cwd: '/test',
					projectRoot: '/test',
					name: 'fixture',
				}),
				detectAgent: async () => ({ available: true, path: '/usr/bin/codex' }),
				hasPluginTools: () => false,
				spawn,
				prepareSystemPrompt: async () => undefined,
				issueRunToken: vi.fn(),
				revokeRunToken: vi.fn(),
				cliScriptPath: () => '/cli.js',
				audit: vi.fn(),
			});
			const pending = run('first-agent', 'cli followup', 'newly-announced-provider');
			await new Promise(setImmediate);
			expect(spawn).not.toHaveBeenCalled();
			events.emit('exit', processId, 0);
			await pending;
			expect(spawn).toHaveBeenCalledTimes(1);
		});
		it('protects a running unmarked desktop conversation when Relay first adopts it', async () => {
			writerGate.enabled = true;
			const events = bindProcessEvents();
			let owner: any = {
				id: 'legacy-agent',
				toolType: 'codex',
				aiTabs: [{ id: 'legacy-tab', agentSessionId: 'legacy-provider', logs: [] }],
				unifiedTabOrder: [],
			};
			mockSessionsStore.get.mockImplementation((key, fallback) =>
				key === 'sessions' ? [owner] : fallback
			);
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'codex',
				path: '/usr/bin/codex',
				requiresPty: false,
			});
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });
			const processId = 'legacy-agent-ai-legacy-tab';
			await handlers.get('process:spawn')!(
				{},
				{
					sessionId: processId,
					agentSessionId: 'legacy-provider',
					toolType: 'codex',
					cwd: '/test',
					command: 'codex',
					args: [],
				}
			);
			const root = path.join(process.cwd(), '.maestro', 'scratch');
			fs.mkdirSync(root, { recursive: true });
			const baseDir = fs.mkdtempSync(path.join(root, 'adopt-writer-'));
			const run = vi.fn(async () => ({
				success: true,
				response: 'answer',
				sessionId: 'legacy-provider',
			}));
			const service = new RelayConversations({
				baseDir,
				receiptAnchor: fakeAnchor({ value: null }),
				getAgent: () => owner,
				updateAgent: (_id, update) => {
					owner = update(owner);
				},
				run,
			});
			try {
				const pending = service.send(
					'legacy-agent',
					'relay',
					{ conversationId: 'thread', messageId: 'message', sessionId: 'legacy-provider' },
					new AbortController().signal,
					undefined,
					() => {}
				);
				await vi.waitFor(() => expect(owner.aiTabs[0].relayConversation?.status).toBe('queued'));
				expect(run).not.toHaveBeenCalled();
				mockProcessManager.get.mockReturnValue({ id: processId });
				mockProcessManager.interrupt.mockReturnValue(true);
				expect(await handlers.get('process:interrupt')!({}, processId)).toBe(true);
				expect(mockProcessManager.interrupt).toHaveBeenCalledWith(processId);
				expect(owner.aiTabs[0].relayConversation?.status).toBe('queued');
				// Match ExitHandler: the managed process is removed before exit listeners run.
				mockProcessManager.get.mockReturnValue(undefined);
				events.emit('exit', processId, 0);
				await pending;
				expect(run).toHaveBeenCalledTimes(1);
			} finally {
				events.emit('exit', processId, 0);
				fs.rmSync(baseDir, { recursive: true, force: true });
			}
		});
		it.each(['process:interrupt', 'process:kill'])(
			'cancels a desktop writer wait on %s before any provider spawn',
			async (verb) => {
				writerGate.enabled = true;
				const processId = `cancel-wait-${verb}`;
				const release = await acquireProviderSessionWriter(
					'codex',
					'independent-cli',
					'held-provider'
				);
				const pending = handlers.get('process:spawn')!(
					{},
					{
						sessionId: processId,
						agentSessionId: 'held-provider',
						toolType: 'codex',
						cwd: '/test',
						command: 'codex',
						args: [],
					}
				);
				const outcome = pending.then(
					() => null,
					(error: Error) => error
				);
				await new Promise(setImmediate);
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(await handlers.get(verb)!({}, processId)).toBe(true);
				release();
				await outcome;
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				(await acquireProviderSessionWriter('codex', processId, 'held-provider'))();
			}
		);
		it('cancels a desktop turn stopped during asynchronous preflight', async () => {
			const actor = { id: 'u1', username: 'prior-user', displayName: 'Prior User' };
			noteTurnActor('cancel-preflight', undefined, actor);
			let resolveAgent!: (agent: unknown) => void;
			mockAgentDetector.getAgent.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveAgent = resolve;
					})
			);
			const pending = handlers.get('process:spawn')!(
				{},
				{
					sessionId: 'cancel-preflight',
					toolType: 'codex',
					cwd: '/test',
					command: 'codex',
					args: [],
				}
			);
			const outcome = pending.then(
				() => null,
				(error: Error) => error
			);
			await vi.waitFor(() => expect(resolveAgent).toBeDefined());
			expect(await handlers.get('process:interrupt')!({}, 'cancel-preflight')).toBe(true);
			resolveAgent({ id: 'codex', path: '/usr/bin/codex', requiresPty: false });
			await outcome;
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			expect(resolveTurnActor('cancel-preflight', undefined)).toEqual(actor);
		});
		it('cleans a permission relay prepared while the desktop turn is cancelled', async () => {
			let finishRelay!: (args: string[]) => void;
			vi.mocked(preparePermissionRelayArgs).mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishRelay = resolve;
					})
			);
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				path: '/usr/bin/claude',
				interactiveCommand: 'maestro-p',
				interactiveModeArgs: [],
				requiresPty: false,
			});
			const pending = handlers.get('process:spawn')!(
				{},
				{
					sessionId: 'cancel-relay',
					toolType: 'claude-code',
					cwd: '/test',
					command: 'claude',
					args: [],
					permissionMode: 'standard',
				}
			).then(
				() => null,
				(error: Error) => error
			);
			await vi.waitFor(() => expect(finishRelay).toBeDefined());
			expect(await handlers.get('process:interrupt')!({}, 'cancel-relay')).toBe(true);
			finishRelay([]);
			expect(await pending).toBeInstanceOf(Error);
			expect(cleanupSessionRelay).toHaveBeenCalledWith('cancel-relay');
			expect(mockSessionsStore.set).not.toHaveBeenCalled();
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
		});
		it('waits for Relay, resumes its first provider id and retains the lease through close', async () => {
			writerGate.enabled = true;
			const events = bindProcessEvents();
			const tab = {
				id: 'relay-tab',
				agentSessionId: null as string | null,
				relayConversation: { conversationId: 'thread' },
			};
			mockSessionsStore.get.mockImplementation((key, fallback) =>
				key === 'sessions' ? [{ id: 'relay-agent', aiTabs: [tab] }] : fallback
			);
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				path: '/usr/bin/claude',
				requiresPty: false,
			});
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });
			const processId = 'relay-agent-ai-relay-tab';
			const releaseRelay = await acquireProviderSessionWriter('claude-code', processId);
			const pending = handlers.get('process:spawn')!(
				{},
				{
					sessionId: processId,
					toolType: 'claude-code',
					cwd: '/test',
					command: 'claude',
					args: [],
					prompt: 'desktop followup',
				}
			);
			await new Promise(setImmediate);
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			tab.agentSessionId = 'relay-first-provider';
			releaseRelay();
			await pending;
			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ agentSessionId: 'relay-first-provider' })
			);
			let nextStarted = false;
			const next = acquireProviderSessionWriter(
				'claude-code',
				'independent-other-tab',
				tab.agentSessionId
			).then((release) => {
				nextStarted = true;
				release();
			});
			await new Promise(setImmediate);
			expect(nextStarted).toBe(false);
			events.emit('exit', processId, 0);
			await next;
			expect(nextStarted).toBe(true);
		});

		it.each([undefined, 'post-lease-old-provider'])(
			'waits for the new provider writer after lease resolution before spawn continuation: %s',
			async (initialProviderId) => {
				writerGate.enabled = true;
				const processId = 'post-lease-agent-ai-post-lease-tab';
				const newProviderId = 'post-lease-new-provider';
				const releaseNewWriter = await acquireProviderSessionWriter(
					'codex',
					'new-provider-owner',
					newProviderId
				);
				const events = new EventEmitter();
				const order: string[] = [];
				const tab = {
					id: 'post-lease-tab',
					agentSessionId: initialProviderId,
					relayConversation: { conversationId: 'post-lease-thread' },
				};
				let injected = false;
				let boundary:
					| {
							providerId: string | undefined;
							sessionIdListeners: number;
							spawnCalls: number;
							announcementDelivered: boolean;
					  }
					| undefined;
				Object.assign(mockProcessManager, {
					on: events.on.bind(events),
					off: events.off.bind(events),
				});
				events.on('newListener', (event) => {
					if (event === 'session-id') order.push('listener-installed');
				});
				mockSessionsStore.get.mockImplementation((key, fallback) => {
					if (key !== 'sessions') return fallback;
					order.push(`store-read:${tab.agentSessionId ?? 'absent'}`);
					return [{ id: 'post-lease-agent', toolType: 'codex', aiTabs: [tab] }];
				});
				mockAgentDetector.getAgent.mockResolvedValue({
					id: 'codex',
					path: '/usr/bin/codex',
					requiresPty: false,
				});
				mockProcessManager.spawn.mockImplementation(() => {
					order.push('spawn');
					return { success: true, pid: 123 };
				});
				writerGate.afterAcquire = (id) => {
					if (id !== processId || injected) return;
					order.push('lease-resolved');
					boundary = {
						providerId: tab.agentSessionId,
						sessionIdListeners: events.listenerCount('session-id'),
						spawnCalls: mockProcessManager.spawn.mock.calls.length,
						announcementDelivered: false,
					};
					tab.agentSessionId = newProviderId;
					injected = true;
					order.push('provider-id-changed');
					boundary.announcementDelivered = events.emit('session-id', processId, newProviderId);
				};
				const pending = handlers.get('process:spawn')!(
					{},
					{
						sessionId: processId,
						agentSessionId: initialProviderId,
						toolType: 'codex',
						cwd: '/test',
						command: 'codex',
						args: [],
					}
				);
				try {
					// Drain the real queue and resolved preflight microtasks, without a timed sleep.
					await new Promise(setImmediate);
					expect(boundary).toEqual({
						providerId: initialProviderId,
						sessionIdListeners: 0,
						spawnCalls: 0,
						announcementDelivered: false,
					});
					const resolvedAt = order.indexOf('lease-resolved');
					expect(order[resolvedAt - 1]).toBe(`store-read:${initialProviderId ?? 'absent'}`);
					expect(order.slice(resolvedAt, resolvedAt + 3)).toEqual([
						'lease-resolved',
						'provider-id-changed',
						`store-read:${newProviderId}`,
					]);
					expect(
						mockProcessManager.spawn,
						`New provider writer is still held; boundary=${JSON.stringify(boundary)}; order=${JSON.stringify(order)}`
					).not.toHaveBeenCalled();
					order.push('new-writer-released');
					releaseNewWriter();
					await expect(pending).resolves.toEqual(expect.objectContaining({ success: true }));
					expect(mockProcessManager.spawn).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({ agentSessionId: newProviderId })
					);
					expect(order.indexOf('listener-installed')).toBeGreaterThan(resolvedAt);
					expect(order.indexOf('spawn')).toBeGreaterThan(order.indexOf('new-writer-released'));
				} finally {
					writerGate.afterAcquire = undefined;
					releaseNewWriter();
					try {
						await pending;
					} finally {
						events.emit('exit', processId, 0);
						await new Promise(setImmediate);
					}
				}
			}
		);

		it.each(['resume', 'process:interrupt', 'process:kill'])(
			'protects a provider ID restored after an internal writer retry: %s',
			async (action) => {
				writerGate.enabled = true;
				const processId = 'returning-agent-ai-returning-tab';
				const originalId = 'returning-provider-a';
				const intermediateId = 'returning-provider-b';
				const releaseOriginal = await acquireProviderSessionWriter(
					'codex',
					'initial-owner',
					originalId
				);
				const releaseIntermediate = await acquireProviderSessionWriter(
					'codex',
					'intermediate-owner',
					intermediateId
				);
				let releaseReturning = () => {};
				let returningWriterHeld = false;
				const events = new EventEmitter();
				Object.assign(mockProcessManager, {
					on: events.on.bind(events),
					off: events.off.bind(events),
				});
				const tab = {
					id: 'returning-tab',
					agentSessionId: originalId,
					relayConversation: { conversationId: 'returning-thread' },
				};
				mockSessionsStore.get.mockImplementation((key, fallback) =>
					key === 'sessions'
						? [{ id: 'returning-agent', toolType: 'codex', aiTabs: [tab] }]
						: fallback
				);
				mockAgentDetector.getAgent.mockResolvedValue({
					id: 'codex',
					path: '/usr/bin/codex',
					requiresPty: false,
				});
				mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });
				let boundary:
					| { providerId: string; returningWriterHeld: boolean; spawnCalls: number }
					| undefined;
				writerGate.afterAcquire = (id) => {
					if (id !== processId || boundary) return;
					boundary = {
						providerId: tab.agentSessionId,
						returningWriterHeld,
						spawnCalls: mockProcessManager.spawn.mock.calls.length,
					};
					tab.agentSessionId = originalId;
				};
				const pending = handlers.get('process:spawn')!(
					{},
					{
						sessionId: processId,
						agentSessionId: originalId,
						toolType: 'codex',
						cwd: '/test',
						command: 'codex',
						args: [],
					}
				);
				const outcome = pending.then(
					(result) => ({ result }),
					(error: unknown) => ({ error })
				);
				try {
					// Force the real helper to retry A as B before its outer promise fulfills.
					tab.agentSessionId = intermediateId;
					releaseOriginal();
					releaseReturning = await acquireProviderSessionWriter(
						'codex',
						'returning-owner',
						originalId
					);
					returningWriterHeld = true;
					expect(boundary).toBeUndefined();
					releaseIntermediate();
					await new Promise(setImmediate);
					expect(boundary).toEqual({
						providerId: intermediateId,
						returningWriterHeld: true,
						spawnCalls: 0,
					});
					expect(tab.agentSessionId).toBe(originalId);
					expect(
						mockProcessManager.spawn,
						'A remains held after the fulfilled lease protected B'
					).not.toHaveBeenCalled();
					if (action === 'resume') {
						returningWriterHeld = false;
						releaseReturning();
						await expect(outcome).resolves.toEqual({
							result: expect.objectContaining({ success: true }),
						});
						expect(mockProcessManager.spawn).toHaveBeenCalledExactlyOnceWith(
							expect.objectContaining({ agentSessionId: originalId })
						);
					} else {
						expect(await handlers.get(action)!({}, processId)).toBe(true);
						await expect(outcome).resolves.toEqual({ error: expect.any(Error) });
						expect(mockProcessManager.spawn).not.toHaveBeenCalled();
						returningWriterHeld = false;
						releaseReturning();
						// Both the stale B and cancelled A reservations must be reusable.
						(await acquireProviderSessionWriter('codex', processId, originalId))();
						(await acquireProviderSessionWriter('codex', 'next-b-owner', intermediateId))();
					}
				} finally {
					writerGate.afterAcquire = undefined;
					releaseOriginal();
					releaseIntermediate();
					releaseReturning();
					try {
						await outcome;
					} finally {
						events.emit('exit', processId, 0);
						await new Promise(setImmediate);
					}
				}
			}
		);

		it('should spawn PTY process with correct args', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				name: 'Claude Code',
				requiresPty: true,
				path: '/usr/local/bin/claude',
				capabilities: { supportsStreamJsonInput: true },
			});
			mockProcessManager.spawn.mockReturnValue({ pid: 12345, success: true });

			const result = await invokeSpawn({
				sessionId: 'session-1',
				toolType: 'claude-code',
				cwd: '/test/project',
				command: 'claude',
				args: ['--print', '--verbose'],
			});

			expect(mockAgentDetector.getAgent).toHaveBeenCalledWith('claude-code');
			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1',
					toolType: 'claude-code',
					cwd: '/test/project',
					command: 'claude',
					requiresPty: true,
				})
			);
			expect(result).toEqual({ pid: 12345, success: true });
		});

		describe('Sketch Book restricted turn', () => {
			// A real directory: a grant for one that is not on this machine is dropped.
			const elsewhere = os.tmpdir();
			beforeEach(() => setSettings({ encoreFeatures: { sketchBook: true } }));

			const spawnTurn = async (overrides: Record<string, unknown>) => {
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'claude-code', requiresPty: false });
				mockProcessManager.spawn.mockReturnValue({ pid: 4100, success: true });
				const handler = handlers.get('process:spawn');
				await handler!({} as any, {
					sessionId: 'sketch-owner-ai-tab-1',
					toolType: 'claude-code',
					cwd: '/test/project',
					command: 'claude',
					args: ['--print'],
					permissionMode: 'readonly',
					sessionCustomArgs: '--add-dir /',
					sessionAdditionalDirectories: [{ path: elsewhere, read: true, write: false }],
					...overrides,
				});
			};

			it('refuses the turn while Sketch Book is off', async () => {
				setSettings({ encoreFeatures: { sketchBook: false } });

				await expect(spawnTurn({ sketchRestricted: true })).rejects.toThrow('Sketch Book');
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			});

			it('runs the Claude recipe in place of plan mode, without custom args or extra directories', async () => {
				const { buildAgentArgs, applyAgentConfigOverrides } =
					await import('../../../../shared/maestro-lib/launch/agent-args');
				const { sketchRestrictedMcpServer } =
					await import('../../../../main/sketch/sketch-mcp-install');
				await spawnTurn({ sketchRestricted: true });

				expect(sketchRestrictedMcpServer).toHaveBeenCalledWith('sketch-owner');
				const buildOptions = vi.mocked(buildAgentArgs).mock.calls.at(-1)![1];
				expect(buildOptions.readOnlyArgsOverride).toContain('--restricted');
				expect(buildOptions.additionalDirectories).toBeUndefined();
				const overrides = vi.mocked(applyAgentConfigOverrides).mock.calls.at(-1)![2];
				expect(overrides.omitCustomArgs).toBe(true);
			});

			it('leaves a read-only turn without the mark on the provider read-only mode', async () => {
				const { buildAgentArgs, applyAgentConfigOverrides } =
					await import('../../../../shared/maestro-lib/launch/agent-args');
				await spawnTurn({});

				const buildOptions = vi.mocked(buildAgentArgs).mock.calls.at(-1)![1];
				expect(buildOptions.readOnlyArgsOverride).toBeUndefined();
				expect(buildOptions.additionalDirectories).toEqual([
					{ path: elsewhere, read: true, write: false },
				]);
				expect(vi.mocked(applyAgentConfigOverrides).mock.calls.at(-1)![2].omitCustomArgs).toBe(
					false
				);
			});

			it('ignores the mark on a turn that is not read-only', async () => {
				const { buildAgentArgs } = await import('../../../../shared/maestro-lib/launch/agent-args');
				await spawnTurn({ sketchRestricted: true, permissionMode: 'full' });

				expect(
					vi.mocked(buildAgentArgs).mock.calls.at(-1)![1].readOnlyArgsOverride
				).toBeUndefined();
			});
		});

		describe('dormant Pianola agent', () => {
			const spawnPianola = () =>
				invokeSpawn({
					sessionId: 'pianola-1-ai-tab1',
					toolType: 'claude-code',
					cwd: '/home/user',
					command: 'claude',
					args: ['--print'],
				});

			beforeEach(() => {
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'claude-code', requiresPty: false });
				mockProcessManager.spawn.mockReturnValue({ pid: 4242, success: true });
				setSessions([{ id: 'pianola-1', isPianola: true }]);
			});

			it('refuses to spawn while the pianola flag is off', async () => {
				await expect(spawnPianola()).rejects.toThrow(/Pianola is turned off/);
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			});

			it('spawns with the manager env once the flag is on', async () => {
				setSettings({ encoreFeatures: { pianola: true } });
				await spawnPianola();
				expect(mockProcessManager.spawn.mock.calls[0][0].customEnvVars?.MAESTRO_AGENT_ID).toBe(
					'pianola-1'
				);
			});
		});

		it('gives an ordinary agent that judges for Pianola the CLI path its hand-over names', async () => {
			judgeTargets.current = [{ managerAgentId: 'judge-1' }];
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'claude-code', requiresPty: false });
			mockProcessManager.spawn.mockReturnValue({ pid: 4242, success: true });
			setSessions([{ id: 'judge-1' }, { id: 'other-1' }]);
			setSettings({ encoreFeatures: { pianola: true } });
			const envOf = async (id: string) => {
				mockProcessManager.spawn.mockClear();
				await invokeSpawn({
					sessionId: id + '-ai-tab1',
					toolType: 'claude-code',
					cwd: '/home/user',
					command: 'claude',
					args: ['--print'],
				});
				return mockProcessManager.spawn.mock.calls[0][0].customEnvVars ?? {};
			};
			expect((await envOf('judge-1')).MAESTRO_CLI_JS).toBeTruthy();
			expect(await envOf('other-1')).not.toHaveProperty('MAESTRO_CLI_JS');
			judgeTargets.current = [];
		});

		it('should return pid on successful spawn', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'terminal', requiresPty: true });
			mockProcessManager.spawn.mockReturnValue({ pid: 99999, success: true });

			const result = await invokeSpawn({
				sessionId: 'session-2',
				toolType: 'terminal',
				cwd: '/home/user',
				command: '/bin/zsh',
				args: [],
			});

			expect(result.pid).toBe(99999);
			expect(result.success).toBe(true);
		});

		it('should handle spawn failure', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'claude-code' });
			mockProcessManager.spawn.mockReturnValue({ pid: -1, success: false });

			await expect(
				invokeSpawn({
					sessionId: 'session-3',
					toolType: 'claude-code',
					cwd: '/test',
					command: 'invalid-command',
					args: [],
				})
			).rejects.toThrow('Failed to spawn claude-code');
		});

		it('should pass environment variables to spawn', async () => {
			await spawnAndCapture(
				{ id: 'claude-code', requiresPty: false },
				{
					sessionId: 'session-4',
					toolType: 'claude-code',
					command: 'claude',
					sessionCustomEnvVars: { API_KEY: 'secret123' },
				},
				1000
			);

			expect(mockProcessManager.spawn).toHaveBeenCalled();
		});

		describe("the agent's Local Models gateway", () => {
			const gatewayUrl = 'http://127.0.0.1:8787';

			/** Give the stored agent record a gateway, as an edit flushed to main would. */
			function storeAgent(agent: Record<string, unknown>) {
				mockSessionsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
					key === 'sessions' ? [agent] : defaultValue
				);
			}

			function spawnClaude(extra: Record<string, unknown> = {}) {
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'claude-code', requiresPty: false });
				mockProcessManager.spawn.mockReturnValue({ pid: 3100, success: true });
				return handlers.get('process:spawn')!({} as any, {
					// The tab suffix is stripped to find the agent's record.
					sessionId: 'agent-gw-ai-tab-1',
					toolType: 'claude-code',
					cwd: '/test',
					command: 'claude',
					args: [],
					...extra,
				});
			}

			it('does not apply the default harness gateway to a foreign tab provider', async () => {
				storeAgent({
					id: 'agent-gw',
					toolType: 'codex',
					gatewayUrl,
					aiTabs: [{ id: 'tab-1', tabProvider: 'claude-code', agentSessionId: null }],
				});
				await spawnClaude();
				expect(mockTokenProxyLaunchGatewayUrl).toHaveBeenCalledWith('agent-gw', undefined);
				expect(mockProcessManager.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						customEnvVars: expect.not.objectContaining({ ANTHROPIC_BASE_URL: gatewayUrl }),
					})
				);
			});

			it('reads the gateway from the stored agent and sets its base-URL variable', async () => {
				storeAgent({ id: 'agent-gw', gatewayUrl });

				await spawnClaude();

				expect(mockProcessManager.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						customEnvVars: expect.objectContaining({ ANTHROPIC_BASE_URL: gatewayUrl }),
					})
				);
			});

			it.each([
				['an Auto Run task', 'agent-gw-batch-1760000000000'],
				['the History synopsis', 'agent-gw-synopsis-1760000000000'],
			])('applies the gateway to %s, not only to a typed turn', async (_label, sessionId) => {
				// These spawn under the agent's id plus a suffix that is not `-ai-`.
				// Looking the gateway up without stripping it found no agent, so the
				// agent's Auto Run turns went direct while its typed turns were proxied.
				storeAgent({ id: 'agent-gw', gatewayUrl });

				await spawnClaude({ sessionId });

				expect(mockTokenProxyLaunchGatewayUrl).toHaveBeenCalledWith('agent-gw', gatewayUrl);
				expect(mockProcessManager.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						customEnvVars: expect.objectContaining({ ANTHROPIC_BASE_URL: gatewayUrl }),
					})
				);
				expect(mockEnsureTokenProxyForGateway).toHaveBeenCalledWith(gatewayUrl);
			});

			it('points Codex at the gateway with its config argument, ahead of its own arguments', async () => {
				storeAgent({ id: 'agent-gw', gatewayUrl });
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'codex', requiresPty: false });
				mockProcessManager.spawn.mockReturnValue({ pid: 3101, success: true });

				await handlers.get('process:spawn')!({} as any, {
					sessionId: 'agent-gw-ai-tab-1',
					toolType: 'codex',
					cwd: '/test',
					command: 'codex',
					args: ['exec', '--json'],
				});

				// Codex CLI ignores OPENAI_BASE_URL on a ChatGPT login; the variable
				// alone left the agent running direct while the UI said it was proxied.
				const spawned = mockProcessManager.spawn.mock.calls[0][0];
				expect(spawned.args.slice(0, 2)).toEqual([
					'-c',
					`openai_base_url=${JSON.stringify(gatewayUrl)}`,
				]);
				expect(spawned.args.indexOf('exec')).toBeGreaterThan(1);
				expect(spawned.customEnvVars).toMatchObject({ OPENAI_BASE_URL: gatewayUrl });
			});

			it('sets nothing for an agent with no gateway', async () => {
				storeAgent({ id: 'agent-gw' });

				await spawnClaude();

				const spawned = mockProcessManager.spawn.mock.calls[0][0];
				expect(spawned.customEnvVars ?? {}).not.toHaveProperty('ANTHROPIC_BASE_URL');
			});

			it("leaves the variable to the agent's own value", async () => {
				storeAgent({ id: 'agent-gw', gatewayUrl });

				await spawnClaude({
					sessionCustomEnvVars: { ANTHROPIC_BASE_URL: 'https://mine.example.com' },
				});

				expect(mockProcessManager.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						customEnvVars: expect.objectContaining({
							ANTHROPIC_BASE_URL: 'https://mine.example.com',
						}),
					})
				);
			});

			it('refuses to spawn on an SSH remote with a loopback gateway, and says so in the tab', async () => {
				storeAgent({ id: 'agent-gw', gatewayUrl });
				mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
					key === 'sshRemotes'
						? [
								{
									id: 'remote-1',
									name: 'Dev Server',
									host: 'dev.example.com',
									port: 22,
									username: 'devuser',
									privateKeyPath: '~/.ssh/id_ed25519',
									enabled: true,
								},
							]
						: defaultValue
				);

				const result = await spawnClaude({
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				});

				// Never run without the gateway the user chose, on either machine; the refusal says why.
				expect(result).toEqual({
					success: false,
					pid: 0,
					error: expect.stringContaining('is a loopback address on this machine'),
				});
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(deps.getMainWindow()!.webContents.send).toHaveBeenCalledWith(
					'process:stderr',
					'agent-gw-ai-tab-1',
					expect.stringContaining(`gateway (${gatewayUrl}) is a loopback address`)
				);
			});

			it("gives the process the agent's own base URL when the gateway is the token proxy", async () => {
				storeAgent({ id: 'agent-gw', gatewayUrl: `${gatewayUrl}/anthropic` });
				const scoped = `${gatewayUrl}/agent/agent-gw/anthropic`;
				mockTokenProxyLaunchGatewayUrl.mockResolvedValueOnce(scoped);

				await spawnClaude();

				// The agent id (tab suffix stripped) and the stored URL go in; what
				// comes back is what the process is given and what must be up.
				expect(mockTokenProxyLaunchGatewayUrl).toHaveBeenCalledWith(
					'agent-gw',
					`${gatewayUrl}/anthropic`
				);
				expect(mockProcessManager.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						customEnvVars: expect.objectContaining({ ANTHROPIC_BASE_URL: scoped }),
					})
				);
				expect(mockEnsureTokenProxyForGateway).toHaveBeenCalledWith(scoped);
			});

			it('asks the token proxy to be up for the gateway before it spawns', async () => {
				storeAgent({ id: 'agent-gw', gatewayUrl });

				await spawnClaude();

				expect(mockEnsureTokenProxyForGateway).toHaveBeenCalledWith(gatewayUrl);
				expect(mockProcessManager.spawn).toHaveBeenCalled();
			});

			it('does not ask the token proxy for an agent with no gateway in force', async () => {
				storeAgent({ id: 'agent-gw' });
				await spawnClaude();

				storeAgent({ id: 'agent-gw', gatewayUrl });
				await spawnClaude({
					sessionCustomEnvVars: { ANTHROPIC_BASE_URL: 'https://mine.example.com' },
				});

				expect(mockEnsureTokenProxyForGateway).not.toHaveBeenCalled();
			});

			describe('an agent with token proxy retrieval in effect', () => {
				const proxyGateway = `${gatewayUrl}/agent/agent-gw/anthropic`;
				const bound = `${gatewayUrl}/agent/agent-gw/launch/${'b'.repeat(64)}/anthropic`;
				let release: ReturnType<typeof vi.fn>;

				beforeEach(() => {
					release = vi.fn();
					storeAgent({ id: 'agent-gw', gatewayUrl: `${gatewayUrl}/anthropic` });
					mockTokenProxyLaunchGatewayUrl.mockResolvedValue(proxyGateway);
					mockAgentHasTokenProxyRetrieval.mockResolvedValue(true);
					mockRegisterTokenProxyRecoveryLaunch.mockResolvedValue({ gatewayUrl: bound, release });
				});

				afterEach(() => {
					mockTokenProxyLaunchGatewayUrl.mockImplementation(async (_id, url) => url);
					mockAgentHasTokenProxyRetrieval.mockResolvedValue(false);
					mockRegisterTokenProxyRecoveryLaunch.mockResolvedValue(null);
				});

				function bridgeArgs(args: string[]): string | undefined {
					const at = args.indexOf('--mcp-config');
					return at === -1 ? undefined : args[at + 1];
				}

				it('binds the launch, hands the process the bound URL and injects the bridge with plugins off', async () => {
					await spawnClaude();

					expect(mockAgentHasTokenProxyRetrieval).toHaveBeenCalledWith('agent-gw');
					// The proxy is up before the launch is bound to it.
					expect(mockEnsureTokenProxyForGateway).toHaveBeenCalledWith(proxyGateway);
					expect(mockRegisterTokenProxyRecoveryLaunch).toHaveBeenCalledWith(
						'agent-gw',
						proxyGateway,
						{ kind: 'mcp-retrieve-tool' }
					);
					const spawned = mockProcessManager.spawn.mock.calls[0][0];
					expect(spawned.customEnvVars).toMatchObject({ ANTHROPIC_BASE_URL: bound });
					const config = bridgeArgs(spawned.args);
					expect(config).toBeDefined();
					expect(JSON.parse(config!).mcpServers.maestro.args).toEqual(
						expect.arrayContaining(['mcp', 'serve', '--tab', 'agent-gw'])
					);
					expect(release).not.toHaveBeenCalled();
					// The binding lives exactly as long as the process.
					for (const [event, listener] of mockProcessManager.on.mock.calls as Array<
						[string, (sessionId: string) => void]
					>) {
						if (event === 'exit') listener('agent-gw-ai-tab-1');
					}
					expect(release).toHaveBeenCalledTimes(1);
				});

				it('gives an interactive (maestro-p) launch the bridge after the script path', async () => {
					const maestroPPath = path.join(process.cwd(), 'src', 'maestro-p', 'index.ts');
					storeAgent({
						id: 'agent-gw',
						gatewayUrl: `${gatewayUrl}/anthropic`,
						enableMaestroP: true,
						maestroPMode: 'interactive',
						maestroPPath,
					});
					const apiArgs = ['--print', '--verbose', '--output-format', 'stream-json'];
					mockAgentDetector.getAgent.mockResolvedValue({
						id: 'claude-code',
						name: 'Claude Code',
						command: 'claude',
						args: apiArgs,
						apiCommand: 'claude',
						interactiveCommand: 'maestro-p',
						interactiveModeArgs: [],
						requiresPty: true,
					});
					mockProcessManager.spawn.mockReturnValue({ pid: 3101, success: true });
					await handlers.get('process:spawn')!({} as any, {
						sessionId: 'agent-gw-ai-tab-1',
						toolType: 'claude-code',
						cwd: '/test',
						command: '/usr/local/bin/claude',
						args: apiArgs,
						prompt: 'hi',
					});

					expect(mockRegisterTokenProxyRecoveryLaunch).toHaveBeenCalledWith(
						'agent-gw',
						proxyGateway,
						{ kind: 'mcp-retrieve-tool' }
					);
					const spawned = mockProcessManager.spawn.mock.calls[0][0];
					expect(spawned.command).toBe(process.execPath);
					// Node reads the script path first; maestro-p forwards the rest to claude.
					expect(spawned.args[0]).toBe(maestroPPath);
					expect(spawned.args.indexOf('--mcp-config')).toBeGreaterThan(0);
					expect(JSON.parse(bridgeArgs(spawned.args)!).mcpServers.maestro.args).toEqual(
						expect.arrayContaining(['mcp', 'serve', '--tab', 'agent-gw'])
					);
					expect(spawned.customEnvVars).toMatchObject({
						ANTHROPIC_BASE_URL: bound,
						MAESTRO_CLAUDE_BIN: '/usr/local/bin/claude',
					});
				});

				it('gives a Codex launch the bridge through its config overrides', async () => {
					mockAgentDetector.getAgent.mockResolvedValue({ id: 'codex', requiresPty: false });
					mockProcessManager.spawn.mockReturnValue({ pid: 3102, success: true });
					await handlers.get('process:spawn')!({} as any, {
						sessionId: 'agent-gw-ai-tab-1',
						toolType: 'codex',
						cwd: '/test',
						command: 'codex',
						args: ['exec', '--json'],
					});
					const spawned = mockProcessManager.spawn.mock.calls[0][0];
					expect(spawned.args).toEqual(
						expect.arrayContaining([`openai_base_url=${JSON.stringify(bound)}`])
					);
					expect(spawned.args.some((arg: string) => arg.startsWith('mcp_servers.'))).toBe(true);
				});

				it('injects no bridge and binds nothing with plugins off and retrieval off', async () => {
					mockAgentHasTokenProxyRetrieval.mockResolvedValue(false);
					await spawnClaude();

					expect(mockRegisterTokenProxyRecoveryLaunch).not.toHaveBeenCalled();
					const spawned = mockProcessManager.spawn.mock.calls[0][0];
					expect(spawned.customEnvVars).toMatchObject({ ANTHROPIC_BASE_URL: proxyGateway });
					expect(bridgeArgs(spawned.args)).toBeUndefined();
					expect(spawned.customEnvVars ?? {}).not.toHaveProperty('MAESTRO_PLUGIN_RUN_TOKEN_FILE');
				});

				it.each(['batch', 'synopsis'])(
					'gives a %s launch the same tool and binding, with a proof for the core tool alone',
					async (kind) => {
						const issue = vi.spyOn(pluginToolRunIdentity, 'issue');
						const issueCoreTools = vi.spyOn(pluginToolRunIdentity, 'issueCoreTools');
						try {
							await spawnClaude({ sessionId: `agent-gw-${kind}-1760000000000` });
							expect(mockRegisterTokenProxyRecoveryLaunch).toHaveBeenCalledWith(
								'agent-gw',
								proxyGateway,
								{ kind: 'mcp-retrieve-tool' }
							);
							const spawned = mockProcessManager.spawn.mock.calls[0][0];
							expect(spawned.customEnvVars).toMatchObject({ ANTHROPIC_BASE_URL: bound });
							expect(JSON.parse(bridgeArgs(spawned.args)!).mcpServers.maestro.args).toEqual(
								expect.arrayContaining(['mcp', 'serve', '--tab', 'agent-gw'])
							);
							expect(issueCoreTools).toHaveBeenCalledWith('agent-gw');
							expect(issue).not.toHaveBeenCalled();
						} finally {
							issue.mockRestore();
							issueCoreTools.mockRestore();
						}
					}
				);

				it('releases the binding and injects no bridge when a user base URL wins', async () => {
					await spawnClaude({
						sessionCustomEnvVars: { ANTHROPIC_BASE_URL: 'https://mine.example.com' },
					});
					expect(release).toHaveBeenCalledTimes(1);
					expect(bridgeArgs(mockProcessManager.spawn.mock.calls[0][0].args)).toBeUndefined();
				});

				it('releases the binding and injects no bridge when the MCP admission rule refuses it', async () => {
					// A verified strategy the admission rule still refuses: no version is
					// observed before a desktop spawn, so a version-bound one never qualifies.
					const original = MCP_CONFIG_BY_AGENT['claude-code'];
					MCP_CONFIG_BY_AGENT['claude-code'] = { ...original, qualifiedVersions: ['9.9.9'] };
					try {
						await spawnClaude();
					} finally {
						MCP_CONFIG_BY_AGENT['claude-code'] = original;
					}
					expect(mockRegisterTokenProxyRecoveryLaunch).toHaveBeenCalled();
					expect(release).toHaveBeenCalledTimes(1);
					const spawned = mockProcessManager.spawn.mock.calls[0][0];
					expect(bridgeArgs(spawned.args)).toBeUndefined();
					expect(spawned.customEnvVars ?? {}).not.toHaveProperty('MAESTRO_PLUGIN_RUN_TOKEN_FILE');
				});

				it('keeps the plain launch when the proxy will not bind it, and offers no tool', async () => {
					mockRegisterTokenProxyRecoveryLaunch.mockResolvedValue(null);
					await spawnClaude();
					const spawned = mockProcessManager.spawn.mock.calls[0][0];
					expect(spawned.customEnvVars).toMatchObject({ ANTHROPIC_BASE_URL: proxyGateway });
					expect(bridgeArgs(spawned.args)).toBeUndefined();
				});

				it('releases the binding when the spawn fails or is refused', async () => {
					mockAgentDetector.getAgent.mockResolvedValue({ id: 'claude-code', requiresPty: false });
					mockProcessManager.spawn.mockReturnValue({ pid: 0, success: false });
					await expect(
						handlers.get('process:spawn')!({} as any, {
							sessionId: 'agent-gw-ai-tab-1',
							toolType: 'claude-code',
							cwd: '/test',
							command: 'claude',
							args: [],
						})
					).rejects.toThrow('agent process did not start');
					expect(release).toHaveBeenCalled();

					release.mockClear();
					mockEnsureTokenProxyForGateway
						.mockResolvedValueOnce({ ok: true })
						.mockResolvedValueOnce({ ok: false, error: 'port in use' });
					const refused = await spawnClaude();
					expect(refused).toEqual({ success: false, pid: 0 });
					expect(release).toHaveBeenCalled();
				});
			});

			it('refuses to spawn when the token proxy cannot start, and says so in the tab', async () => {
				storeAgent({ id: 'agent-gw', gatewayUrl });
				mockEnsureTokenProxyForGateway.mockResolvedValueOnce({
					ok: false,
					error: 'the Maestro token proxy, which could not start: port in use',
				});

				const result = await spawnClaude();

				// The request must not reach whatever holds the proxy's port.
				expect(result).toEqual({ success: false, pid: 0 });
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(deps.getMainWindow()!.webContents.send).toHaveBeenCalledWith(
					'process:stderr',
					'agent-gw-ai-tab-1',
					expect.stringContaining('Maestro token proxy, which could not start')
				);
			});
		});

		describe("the agent's model source", () => {
			const OLLAMA = {
				id: 'ep-ollama',
				name: 'Ollama',
				kind: 'ollama' as const,
				baseUrl: 'http://127.0.0.1:11434',
				enabled: true,
			};
			const QWEN = { type: 'source', endpointId: OLLAMA.id, model: 'qwen3:latest' };
			const ON_SERVER = {
				type: 'source',
				endpointId: MODEL_SERVER_ENDPOINT_ID,
				model: 'gpt-oss-20b',
			};
			const SERVER_URL = 'http://127.0.0.1:52100';
			const claudeAgent = {
				id: 'claude-code',
				requiresPty: false,
				interactiveCommand: 'maestro-p',
				interactiveModeArgs: ['--dangerously-skip-permissions'],
				modelArgs: (model: string) => ['--model', model],
			};
			const codexAgent = {
				id: 'codex',
				requiresPty: false,
				modelArgs: (model: string) => ['-m', model],
			};
			let runOnDeps: { [K in keyof Required<AgentRunOnDeps>]: ReturnType<typeof vi.fn> };

			/** Give the stored agent record a target, as an edit flushed to main would. */
			function storeAgent(agent: Record<string, unknown>) {
				mockSessionsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
					key === 'sessions' ? [agent] : defaultValue
				);
			}

			function spawnClaude(extra: Record<string, unknown> = {}) {
				mockAgentDetector.getAgent.mockResolvedValue(claudeAgent);
				mockProcessManager.spawn.mockReturnValue({ pid: 3200, success: true });
				return handlers.get('process:spawn')!({} as any, {
					sessionId: 'agent-ro-ai-tab-1',
					toolType: 'claude-code',
					cwd: '/test',
					command: 'claude',
					args: ['--print', '--model', 'opus'],
					...extra,
				});
			}

			function spawnCodex(extra: Record<string, unknown> = {}) {
				mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
				mockProcessManager.spawn.mockReturnValue({ pid: 3201, success: true });
				return handlers.get('process:spawn')!({} as any, {
					sessionId: 'agent-ro-ai-tab-1',
					toolType: 'codex',
					cwd: '/test',
					command: 'codex',
					args: ['exec', '--json'],
					...extra,
				});
			}

			const spawned = () => mockProcessManager.spawn.mock.calls[0][0];

			beforeEach(() => {
				runOnDeps = {
					sessions: vi.fn(() => []),
					endpoints: vi.fn(() => [OLLAMA]),
					shellEnvVars: vi.fn(() => ({})),
					modelServer: vi.fn(async () => ({ ok: true, baseUrl: SERVER_URL, key: 'sk-server' })),
					listModels: vi.fn(async () => [{ id: 'qwen3:latest' }]),
					routeMissing: vi.fn(async () => false),
				};
				configureAgentRunOn(runOnDeps as unknown as AgentRunOnDeps);
			});

			afterEach(() => {
				resetAgentRunOnForTests();
			});

			it('reads the target from the stored agent and points Claude Code at the source', async () => {
				storeAgent({ id: 'agent-ro', runOn: QWEN });

				await spawnClaude();

				expect(spawned().customEnvVars).toMatchObject({
					ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
					ANTHROPIC_AUTH_TOKEN: RUN_ON_PLACEHOLDER_KEY,
					ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen3:latest',
					ANTHROPIC_DEFAULT_SONNET_MODEL: 'qwen3:latest',
					ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen3:latest',
					// Blank: the provider's own key does not go to the source.
					ANTHROPIC_API_KEY: '',
				});
				// The model takes the place of the agent's own; one flag, not two.
				expect(spawned().args).toEqual(['--print', '--model', 'qwen3:latest']);
			});

			it.each([
				['an Auto Run task', 'agent-ro-batch-1760000000000'],
				['the History synopsis', 'agent-ro-synopsis-1760000000000'],
			])('runs %s on the target, not only a typed turn', async (_label, sessionId) => {
				// These spawn under the agent's id plus a suffix that is not `-ai-`.
				// The synopsis resumes the agent's conversation with a cheap model of
				// the provider's: missed here, the conversation would go to its cloud.
				storeAgent({ id: 'agent-ro', runOn: QWEN });

				await spawnClaude({ sessionId, args: ['--print', '--model', 'haiku'] });

				expect(spawned().customEnvVars).toMatchObject({
					ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
				});
				expect(spawned().args).toEqual(['--print', '--model', 'qwen3:latest']);
			});

			describe("a turn's Run on override (a tier target)", () => {
				const BATCH = 'agent-ro-batch-1760000000000';

				it('launches a provider agent on the source a tier names', async () => {
					storeAgent({ id: 'agent-ro' });

					// The renderer resolved `low` to a local model and sends both halves:
					// the model and the place.
					await spawnClaude({
						sessionId: BATCH,
						args: ['--print', '--model', 'qwen3:latest'],
						runOnOverride: QWEN,
					});

					expect(spawned().customEnvVars).toMatchObject({
						ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
						ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen3:latest',
					});
					expect(spawned().args).toEqual(['--print', '--model', 'qwen3:latest']);
				});

				it('launches a source agent on the provider when a tier names it, with nothing of the source', async () => {
					storeAgent({ id: 'agent-ro', runOn: QWEN });

					await spawnClaude({
						sessionId: BATCH,
						args: ['--print', '--model', 'opus'],
						runOnOverride: { type: 'provider' },
					});

					expect(spawned().args).toEqual(['--print', '--model', 'opus']);
					expect(spawned().customEnvVars ?? {}).not.toHaveProperty('ANTHROPIC_BASE_URL');
					expect(runOnDeps.endpoints).not.toHaveBeenCalled();
				});

				it("keeps the agent's own target for a spawn that names none", async () => {
					storeAgent({ id: 'agent-ro', runOn: QWEN });

					await spawnClaude({ sessionId: BATCH, runOnOverride: undefined });

					expect(spawned().args).toEqual(['--print', '--model', 'qwen3:latest']);
				});

				it('refuses a malformed override: it never falls back to the stored target', async () => {
					storeAgent({ id: 'agent-ro' });

					const result = await spawnClaude({ sessionId: BATCH, runOnOverride: { type: 'source' } });

					expect(result).toEqual({ success: false, pid: 0 });
					expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				});

				it('refuses an override whose source cannot serve the model', async () => {
					storeAgent({ id: 'agent-ro' });
					runOnDeps.listModels.mockResolvedValue([{ id: 'some-other-model' }]);

					const result = await spawnClaude({ sessionId: BATCH, runOnOverride: QWEN });

					expect(result).toEqual({ success: false, pid: 0 });
					expect(mockProcessManager.spawn).not.toHaveBeenCalled();
					expect(deps.getMainWindow()!.webContents.send).toHaveBeenCalledWith(
						'process:stderr',
						BATCH,
						expect.stringContaining('does not serve "qwen3:latest"')
					);
				});
			});

			it('gives Codex a provider of its own ahead of its arguments, and the model after exec', async () => {
				storeAgent({ id: 'agent-ro', runOn: ON_SERVER });

				await spawnCodex();

				expect(runOnDeps.modelServer).toHaveBeenCalledWith('gpt-oss-20b');
				expect(spawned().args.slice(0, 2)).toEqual([
					'-c',
					`model_providers.maestro={name='Maestro',base_url='${SERVER_URL}/v1',env_key='${RUN_ON_KEY_ENV_VAR}',wire_api='responses'}`,
				]);
				expect(spawned().args.slice(-4)).toEqual(['exec', '--json', '-m', 'gpt-oss-20b']);
				expect(spawned().customEnvVars).toMatchObject({ [RUN_ON_KEY_ENV_VAR]: 'sk-server' });
			});

			it('keeps Codex on exec when the agent opted into the app-server', async () => {
				storeAgent({ id: 'agent-ro', runOn: ON_SERVER, codexTransport: 'app-server' });

				await spawnCodex();

				expect(spawned().codexTransport).toBe('exec');
			});

			it('keeps Claude Code on claude --print when the agent selected the TUI', async () => {
				storeAgent({
					id: 'agent-ro',
					runOn: QWEN,
					enableMaestroP: true,
					maestroPMode: 'interactive',
					maestroPPath: path.join(process.cwd(), 'src', 'maestro-p', 'index.ts'),
				});

				await spawnClaude({ command: '/usr/local/bin/claude' });

				// Not rewritten to maestro-p: the recipe was measured on `claude --print`.
				expect(spawned().command).not.toBe(process.execPath);
				expect(spawned().customEnvVars?.MAESTRO_CLAUDE_BIN).toBeUndefined();
			});

			it("tells the process manager the target's context window", async () => {
				storeAgent({ id: 'agent-ro', runOn: { ...QWEN, contextTokens: 65_536 } });

				await spawnClaude();

				expect(vi.mocked(getContextWindowValue).mock.calls.at(-1)?.[2]).toBe(65_536);
				expect(spawned().customEnvVars.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('65536');
			});

			it('uses the default window for a target that names none', async () => {
				storeAgent({ id: 'agent-ro', runOn: QWEN });

				await spawnClaude();

				expect(vi.mocked(getContextWindowValue).mock.calls.at(-1)?.[2]).toBe(
					RUN_ON_DEFAULT_CONTEXT_TOKENS
				);
			});

			it('takes the place of the gateway, and logs that it was skipped', async () => {
				const gatewayUrl = 'http://127.0.0.1:8787/anthropic';
				storeAgent({ id: 'agent-ro', runOn: QWEN, gatewayUrl });

				await spawnClaude();

				// The base URL is the source's, and the token proxy is not asked to be up.
				expect(spawned().customEnvVars.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:11434');
				expect(mockEnsureTokenProxyForGateway).not.toHaveBeenCalled();
				expect(logger.info).toHaveBeenCalledWith(
					expect.stringContaining('Skipped the Local Models gateway'),
					expect.any(String),
					expect.objectContaining({ sessionId: 'agent-ro-ai-tab-1', gatewayUrl })
				);
			});

			it('leaves an agent on its provider alone, and looks nothing up', async () => {
				storeAgent({ id: 'agent-ro', runOn: { type: 'provider' } });

				await spawnClaude();

				expect(spawned().args).toEqual(['--print', '--model', 'opus']);
				expect(spawned().customEnvVars ?? {}).not.toHaveProperty('ANTHROPIC_BASE_URL');
				expect(runOnDeps.endpoints).not.toHaveBeenCalled();
			});

			it.each<[string, () => void, string]>([
				[
					'the source does not answer',
					() => runOnDeps.listModels.mockResolvedValue([{ id: 'some-other-model' }]),
					'does not serve "qwen3:latest"',
				],
				[
					'the source is disabled',
					() => runOnDeps.endpoints.mockReturnValue([{ ...OLLAMA, enabled: false }]),
					'the source "Ollama" is disabled',
				],
				[
					'the source is no longer configured',
					() => runOnDeps.endpoints.mockReturnValue([]),
					'is no longer configured',
				],
			])(
				"refuses to spawn when %s, and never runs the turn on the provider's model",
				async (_case, arrange, text) => {
					storeAgent({ id: 'agent-ro', runOn: QWEN });
					arrange();

					const result = await spawnClaude();

					expect(result).toEqual({ success: false, pid: 0 });
					expect(mockProcessManager.spawn).not.toHaveBeenCalled();
					expect(deps.getMainWindow()!.webContents.send).toHaveBeenCalledWith(
						'process:stderr',
						'agent-ro-ai-tab-1',
						expect.stringContaining(text)
					);
				}
			);

			it('refuses to spawn when the model server cannot serve the model', async () => {
				storeAgent({ id: 'agent-ro', runOn: ON_SERVER });
				runOnDeps.modelServer.mockResolvedValue({
					ok: false,
					error: 'the engine is not installed',
				});

				const result = await spawnCodex();

				expect(result).toEqual({ success: false, pid: 0 });
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(deps.getMainWindow()!.webContents.send).toHaveBeenCalledWith(
					'process:stderr',
					'agent-ro-ai-tab-1',
					expect.stringContaining('the engine is not installed')
				);
			});

			it('refuses a harness with no recipe without starting the model server', async () => {
				storeAgent({ id: 'agent-ro', runOn: ON_SERVER });
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'factory-droid', requiresPty: false });

				const result = await handlers.get('process:spawn')!({} as any, {
					sessionId: 'agent-ro-ai-tab-1',
					toolType: 'factory-droid',
					cwd: '/test',
					command: 'droid',
					args: [],
				});

				expect(result).toEqual({ success: false, pid: 0 });
				expect(runOnDeps.modelServer).not.toHaveBeenCalled();
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			});

			it('refuses to spawn on an SSH remote with a loopback source, and says so in the tab', async () => {
				storeAgent({ id: 'agent-ro', runOn: ON_SERVER });
				mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
					key === 'sshRemotes'
						? [
								{
									id: 'remote-1',
									name: 'Dev Server',
									host: 'dev.example.com',
									port: 22,
									username: 'devuser',
									privateKeyPath: '~/.ssh/id_ed25519',
									enabled: true,
								},
							]
						: defaultValue
				);

				const result = await spawnCodex({
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				});

				expect(result).toEqual({ success: false, pid: 0 });
				// Refused before the server is started for a host that cannot reach it.
				expect(runOnDeps.modelServer).not.toHaveBeenCalled();
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(deps.getMainWindow()!.webContents.send).toHaveBeenCalledWith(
					'process:stderr',
					'agent-ro-ai-tab-1',
					expect.stringContaining('loopback address')
				);
			});

			it('never runs a terminal on a target', async () => {
				storeAgent({ id: 'agent-ro', runOn: QWEN });
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'terminal', requiresPty: true });
				mockProcessManager.spawn.mockReturnValue({ pid: 3202, success: true });

				await handlers.get('process:spawn')!({} as any, {
					sessionId: 'agent-ro',
					toolType: 'terminal',
					cwd: '/test',
					command: '/bin/zsh',
					args: [],
				});

				expect(mockProcessManager.spawn).toHaveBeenCalled();
				expect(runOnDeps.listModels).not.toHaveBeenCalled();
			});
		});

		it('primes the omp model catalog with an expanded env whose PATH lists the binary dir first', async () => {
			const binaryPath = '/opt/tester/.bun/bin/omp';
			const binDir = path.dirname(binaryPath);

			await spawnAndCapture(
				{ id: 'omp', requiresPty: false, path: binaryPath },
				{ sessionId: 'session-omp', toolType: 'omp', cwd: '/test/project', command: 'omp' },
				4242
			);

			expect(primeOmpModelCatalog).toHaveBeenCalledTimes(1);
			const [passedBinaryPath, passedEnv, passedKey] =
				vi.mocked(primeOmpModelCatalog).mock.calls[0];
			expect(passedBinaryPath).toBe(binaryPath);
			expect(passedKey).toBe('omp-catalog-key');
			expect(computeOmpCatalogKey).toHaveBeenCalledWith(binaryPath, undefined);
			expect(typeof passedEnv?.PATH).toBe('string');
			const pathEntries = (passedEnv!.PATH as string).split(path.delimiter);
			expect(pathEntries[0]).toBe(binDir);
			expect(pathEntries.length).toBeGreaterThan(1);
			const currentPathEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
			if (currentPathEntries.length > 0) {
				expect(pathEntries).toEqual(expect.arrayContaining([currentPathEntries[0]]));
			}
		});

		it.each([
			[
				'should apply readOnlyEnvOverrides when readOnlyMode is true',
				true,
				'{"permission":{"question":"deny"},"tools":{"question":false}}',
			],
			[
				'should NOT apply readOnlyEnvOverrides when readOnlyMode is false',
				undefined,
				'{"permission":{"*":"allow","question":"deny"},"tools":{"question":false}}',
			],
		] as const)('%s', async (_label, readOnlyMode, expectedConfig) => {
			const yoloConfig =
				'{"permission":{"*":"allow","question":"deny"},"tools":{"question":false}}';
			const readOnlyConfig = '{"permission":{"question":"deny"},"tools":{"question":false}}';
			vi.mocked(applyAgentConfigOverrides).mockReturnValueOnce({
				args: [],
				modelSource: 'default',
				customArgsSource: 'none',
				customEnvSource: 'none',
				effectiveCustomEnvVars: { OPENCODE_CONFIG_CONTENT: yoloConfig },
			});

			await spawnAndCapture(
				{
					id: 'opencode',
					requiresPty: false,
					defaultEnvVars: { OPENCODE_CONFIG_CONTENT: yoloConfig },
					readOnlyEnvOverrides: { OPENCODE_CONFIG_CONTENT: readOnlyConfig },
				},
				{
					sessionId: readOnlyMode ? 'session-readonly-env' : 'session-not-readonly',
					toolType: 'opencode',
					command: 'opencode',
					...(readOnlyMode ? { readOnlyMode } : {}),
				},
				2000
			);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					customEnvVars: expect.objectContaining({ OPENCODE_CONFIG_CONTENT: expectedConfig }),
				})
			);
		});

		it.each([
			[
				'stamps the agent and tab identity so a CLI dispatch from its shell can be attributed',
				{ sessionId: 'agent-identity-ai-tab-7', tabId: 'tab-7' },
				'tab-7',
			],
			[
				'derives the tab identity from the process id when the spawn sends no tabId',
				{ sessionId: 'agent-identity-ai-tab-8-fp-1700000000000' },
				'tab-8',
			],
		] as const)('%s', async (_label, ids, expectedTabId) => {
			await spawnAndCapture(
				{ id: 'opencode', requiresPty: false },
				{ ...ids, toolType: 'opencode', command: 'opencode' },
				2001
			);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					customEnvVars: expect.objectContaining({
						MAESTRO_CALLER_AGENT_ID: 'agent-identity',
						MAESTRO_CALLER_TAB_ID: expectedTabId,
					}),
				})
			);
		});

		it('marks a hosted agent turn with MAESTRO_HOSTED_TURN, and only that turn', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'opencode', requiresPty: false });
			mockProcessManager.spawn.mockReturnValue({ pid: 2003, success: true });

			const handler = handlers.get('process:spawn');
			const spawnFor = (hostedTurn?: boolean) =>
				handler!({} as any, {
					sessionId: 'hosted-agent-ai-tab-1',
					toolType: 'opencode',
					cwd: '/test',
					command: 'opencode',
					args: [],
					...(hostedTurn ? { hostedTurn } : {}),
				});

			await spawnFor(true);
			expect(mockProcessManager.spawn).toHaveBeenLastCalledWith(
				expect.objectContaining({
					customEnvVars: expect.objectContaining({ MAESTRO_HOSTED_TURN: '1' }),
				})
			);

			await spawnFor();
			const env = mockProcessManager.spawn.mock.calls.at(-1)?.[0]?.customEnvVars ?? {};
			expect(env).not.toHaveProperty('MAESTRO_HOSTED_TURN');
		});

		/**
		 * Consult chain.
		 *
		 * A peer consult or delegation spends one budget shared by the whole
		 * tree under a user message, so every process in that tree has to know
		 * which chain it is in. The spawn states it in the agent's environment:
		 * minted here at the root, kept as it arrived for a descendant.
		 */
		describe('consult chain', () => {
			/** Give the stored agent record a peer configuration (or none). */
			function storeAgent(agent: Record<string, unknown>) {
				mockSessionsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
					key === 'sessions' ? [agent] : defaultValue
				);
			}

			async function spawnedEnv(
				extra: Record<string, unknown> = {}
			): Promise<Record<string, string>> {
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'opencode', requiresPty: false });
				mockProcessManager.spawn.mockReturnValue({ pid: 2200, success: true });
				await handlers.get('process:spawn')!({} as any, {
					sessionId: 'agent-chain-ai-tab-1',
					tabId: 'tab-1',
					toolType: 'opencode',
					cwd: '/test',
					command: 'opencode',
					args: [],
					...extra,
				});
				const calls = mockProcessManager.spawn.mock.calls;
				const spawned = calls[calls.length - 1][0] as { customEnvVars?: Record<string, string> };
				return spawned.customEnvVars ?? {};
			}

			it('mints a chain at depth 0 for an agent with a peer grant', async () => {
				storeAgent({ id: 'agent-chain', groupPeerAccess: { read: true, write: false } });

				const env = await spawnedEnv();

				expect(isConsultChainId(env[CONSULT_CHAIN_ENV_VAR])).toBe(true);
				expect(env[CONSULT_DEPTH_ENV_VAR]).toBe('0');
			});

			it('mints a new chain for every root spawn, so each user message has its own budget', async () => {
				storeAgent({
					id: 'agent-chain',
					peerAgents: [{ sessionId: 'peer-1', read: true, write: false }],
				});

				const first = await spawnedEnv();
				const second = await spawnedEnv();

				expect(second[CONSULT_CHAIN_ENV_VAR]).not.toBe(first[CONSULT_CHAIN_ENV_VAR]);
			});

			it('finds the agent behind an Auto Run task id', async () => {
				storeAgent({ id: 'agent-chain', worktreePeerAccess: { read: false, write: true } });

				const env = await spawnedEnv({ sessionId: 'agent-chain-batch-1700000000000' });

				expect(isConsultChainId(env[CONSULT_CHAIN_ENV_VAR])).toBe(true);
			});

			it('mints a chain for an agent in a group that names a lead, with no grant set', async () => {
				storeAgent({ id: 'agent-chain', groupId: 'g1' });
				ipc.clear();
				registerProcessHandlers({
					...deps,
					groupsStore: {
						get: vi.fn((key: string, defaultValue: unknown) =>
							key === 'groups' ? [{ id: 'g1', name: 'Team', leadAgentId: 'lead-1' }] : defaultValue
						),
					} as any,
				});

				const env = await spawnedEnv();

				expect(isConsultChainId(env[CONSULT_CHAIN_ENV_VAR])).toBe(true);
			});

			it('adds nothing for an agent in a group with no lead and no grant', async () => {
				storeAgent({ id: 'agent-chain', groupId: 'g1' });

				expect(await spawnedEnv()).not.toHaveProperty(CONSULT_CHAIN_ENV_VAR);
			});

			it('adds nothing for an agent with no roster', async () => {
				storeAgent({ id: 'agent-chain' });

				const env = await spawnedEnv();

				expect(env).not.toHaveProperty(CONSULT_CHAIN_ENV_VAR);
				expect(env).not.toHaveProperty(CONSULT_DEPTH_ENV_VAR);
			});

			it('does not count an exclusion row as a roster', async () => {
				storeAgent({
					id: 'agent-chain',
					peerAgents: [{ sessionId: 'peer-1', read: false, write: false }],
				});

				expect(await spawnedEnv()).not.toHaveProperty(CONSULT_CHAIN_ENV_VAR);
			});

			it('keeps the chain a delegated turn arrives with, at the depth it was given', async () => {
				storeAgent({ id: 'agent-chain', groupPeerAccess: { read: true, write: true } });

				const env = await spawnedEnv({ consultChain: { chainId: 'chain-from-caller', depth: 2 } });

				expect(env[CONSULT_CHAIN_ENV_VAR]).toBe('chain-from-caller');
				expect(env[CONSULT_DEPTH_ENV_VAR]).toBe('2');
			});

			it('keeps an arriving chain for an agent with no roster of its own', async () => {
				// Otherwise an agent with no peers in the middle of a chain would
				// hand whatever it starts a fresh budget.
				storeAgent({ id: 'agent-chain' });

				const env = await spawnedEnv({ consultChain: { chainId: 'chain-from-caller', depth: 1 } });

				expect(env[CONSULT_CHAIN_ENV_VAR]).toBe('chain-from-caller');
				expect(env[CONSULT_DEPTH_ENV_VAR]).toBe('1');
			});

			it('treats an arriving chain with a bad id as no chain, and mints', async () => {
				storeAgent({ id: 'agent-chain', groupPeerAccess: { read: true, write: false } });

				const env = await spawnedEnv({ consultChain: { chainId: '../escape', depth: 4 } });

				expect(isConsultChainId(env[CONSULT_CHAIN_ENV_VAR])).toBe(true);
				expect(env[CONSULT_DEPTH_ENV_VAR]).toBe('0');
			});

			it('never puts a terminal in a chain', async () => {
				storeAgent({ id: 'agent-chain', groupPeerAccess: { read: true, write: true } });
				mockAgentDetector.getAgent.mockResolvedValue({ id: 'terminal', requiresPty: true });
				mockProcessManager.spawn.mockReturnValue({ pid: 2201, success: true });

				await handlers.get('process:spawn')!({} as any, {
					sessionId: 'agent-chain',
					toolType: 'terminal',
					cwd: '/test',
					command: '/bin/zsh',
					args: [],
					consultChain: { chainId: 'chain-from-caller', depth: 1 },
				});

				const calls = mockProcessManager.spawn.mock.calls;
				const spawned = calls[calls.length - 1][0] as { customEnvVars?: Record<string, string> };
				expect(spawned.customEnvVars ?? {}).not.toHaveProperty(CONSULT_CHAIN_ENV_VAR);
			});
		});

		/**
		 * Web Login turn attribution.
		 *
		 * Spawn is the ONLY point where the account that asked for the turn is in
		 * scope: the History entry and the stats row are written later by the
		 * DESKTOP renderer's exit listener, where `getActingUser()` is undefined.
		 * So the spawn notes the actor for the exit-time lookup and stamps the
		 * username into the agent's environment.
		 */
		describe('Web Login turn attribution', () => {
			const spawnOpencode = (sessionId: string) =>
				spawnAndCapture(
					{ id: 'opencode', requiresPty: false },
					{ sessionId, tabId: 'tab-1', toolType: 'opencode', command: 'opencode' },
					2100
				);

			beforeEach(() => {
				vi.stubEnv('MAESTRO_QUERY_USER', undefined);
			});

			afterEach(() => {
				vi.unstubAllEnvs();
				resetTurnActors();
			});

			it('notes the acting user and stamps it into the agent env', async () => {
				await runAsActingUser({ id: 'u1', username: 'pedram', displayName: 'Pedram A' }, () =>
					spawnOpencode('agent-web-ai-tab-1')
				);

				expect(resolveTurnActor('agent-web', 'tab-1')).toEqual({
					id: 'u1',
					username: 'pedram',
					displayName: 'Pedram A',
				});
				expect(mockProcessManager.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						customEnvVars: expect.objectContaining({ MAESTRO_QUERY_USER: 'pedram' }),
					})
				);
			});

			it('adds no query-user var for a desktop spawn', async () => {
				const spawned = await spawnOpencode('agent-desktop-ai-tab-1');
				expect(spawned.customEnvVars?.MAESTRO_QUERY_USER).toBeUndefined();
			});

			it('clears a browser actor when the desktop starts the next turn', async () => {
				noteTurnActor('agent-clear', 'tab-1', {
					id: 'u1',
					username: 'pedram',
					displayName: 'Pedram A',
				});
				await spawnOpencode('agent-clear-ai-tab-1');

				expect(resolveTurnActor('agent-clear', 'tab-1')).toBeUndefined();
			});
		});

		it('keeps a provider default above a global Settings var, and the agent above both', async () => {
			setSettings({
				shellEnvVars: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0', OTHER_DEFAULT: 'global' },
			});
			const spawnConfig = await spawnAndCapture(
				{
					id: 'claude-code',
					requiresPty: false,
					defaultEnvVars: {
						CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
						OTHER_DEFAULT: 'default',
					},
				},
				{
					sessionId: 'session-env-layers',
					toolType: 'claude-code',
					command: 'claude',
					sessionCustomEnvVars: { OTHER_DEFAULT: 'agent' },
				},
				2002
			);

			expect(spawnConfig.customEnvVars).toMatchObject({
				CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
				OTHER_DEFAULT: 'agent',
			});
			expect(spawnConfig.shellEnvVars).toEqual({
				CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
				OTHER_DEFAULT: 'global',
			});
		});

		it.each([
			[
				'should use sessionCustomPath for local execution when provided',
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					path: '/usr/local/bin/claude',
					requiresPty: true,
				},
				{
					sessionId: 'session-custom-path',
					toolType: 'claude-code',
					cwd: '/test/project',
					command: '/usr/local/bin/claude',
					args: ['--print', '--verbose'],
					sessionCustomPath: '/home/user/my-claude-wrapper',
				},
				undefined,
				{ command: '/home/user/my-claude-wrapper' },
			],
			[
				'should resolve a rotated local custom path before spawning',
				{
					id: 'codex',
					name: 'Codex',
					binaryName: 'codex',
					path: '/detected/codex',
					requiresPty: false,
				},
				{
					sessionId: 'session-rotated-path',
					toolType: 'codex',
					cwd: '/test/project',
					command: '/detected/codex',
					args: ['exec'],
					sessionCustomPath: '/stale/codex',
				},
				{ exists: true, path: '/current/codex' },
				{
					command: '/current/codex',
					extraPathDirs: ['/current'],
					sessionCustomPath: '/current/codex',
				},
			],
			[
				'should fall back to the detected path when a local custom path is invalid',
				{
					id: 'codex',
					name: 'Codex',
					binaryName: 'codex',
					path: '/detected/codex',
					requiresPty: false,
				},
				{
					sessionId: 'session-invalid-path',
					toolType: 'codex',
					cwd: '/test/project',
					command: 'codex',
					args: ['exec'],
					sessionCustomPath: '/missing/codex',
				},
				{ exists: false },
				{
					command: '/detected/codex',
					extraPathDirs: ['/detected'],
					sessionCustomPath: undefined,
				},
			],
			[
				'should use original command when sessionCustomPath is not provided',
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					path: '/usr/local/bin/claude',
					requiresPty: true,
				},
				{
					sessionId: 'session-no-custom-path',
					toolType: 'claude-code',
					cwd: '/test/project',
					command: '/usr/local/bin/claude',
					args: ['--print', '--verbose'],
				},
				undefined,
				{ command: '/usr/local/bin/claude' },
			],
		] as const)('%s', async (_label, agent, config, probeResult, expectedSpawn) => {
			if (probeResult) vi.mocked(checkCustomPath).mockResolvedValueOnce(probeResult as any);

			await spawnAndCapture(agent, config);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(expect.objectContaining(expectedSpawn));
		});

		it('should use default shell for terminal sessions', async () => {
			setSettings({ defaultShell: 'fish' });
			await spawnAndCapture(
				{ id: 'terminal', requiresPty: true },
				{ sessionId: 'session-5', toolType: 'terminal', command: '/bin/fish' },
				1001
			);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ shell: 'fish' })
			);
		});

		it.each([
			[
				'should pass promptArgs to spawn for agents that use flag-based prompts (like OpenCode -p)',
				'opencode',
				'session-opencode',
				['--format', 'json'],
				(prompt: string) => ['-p', prompt],
			],
			[
				'should NOT pass promptArgs for agents that use positional prompts (like Claude)',
				'claude-code',
				'session-claude',
				['--print', '--verbose'],
				undefined,
			],
		] as const)('%s', async (_label, toolType, sessionId, args, promptArgs) => {
			await spawnAndCapture(
				{ id: toolType, requiresPty: false, ...(promptArgs ? { promptArgs } : {}) },
				{
					sessionId,
					toolType,
					cwd: '/test/project',
					command: toolType === 'opencode' ? 'opencode' : 'claude',
					args: [...args],
					prompt: `test prompt for ${toolType}`,
				},
				2001
			);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ sessionId, toolType, promptArgs })
			);
		});

		// Codex transport: the persisted agent record decides, so a stale renderer
		// cannot route a turn differently from what is saved.
		describe('Codex transport', () => {
			const codexAgent = {
				id: 'codex',
				name: 'Codex',
				binaryName: 'codex',
				path: '/detected/codex',
				requiresPty: false,
			};

			const spawnCodex = (extra: Record<string, unknown> = {}) =>
				spawnAndCapture(
					codexAgent,
					{
						sessionId: 'codex-agent-ai-tab-1',
						toolType: 'codex',
						command: 'codex',
						args: ['exec'],
						prompt: 'hi',
						...extra,
					},
					5150
				);

			it('ignores transport settings owned by a different default harness', async () => {
				// A stored `exec` opt-out on a Claude Code agent does not reach a Codex
				// tab of it: the turn runs on the Codex default (app-server).
				setSessions([{ id: 'codex-agent', toolType: 'claude-code', codexTransport: 'exec' }]);
				const spawnCall = await spawnCodex();
				expect(spawnCall.codexTransport).toBe('app-server');
			});

			it.each([
				[
					'passes app-server when the persisted agent opted in',
					[{ id: 'codex-agent', codexTransport: 'app-server' }],
					{},
					'app-server',
				],
				[
					'defaults to app-server when the persisted agent has no setting',
					[{ id: 'codex-agent' }],
					{},
					'app-server',
				],
				[
					'lets the persisted record outrank a stale inline value',
					[{ id: 'codex-agent', codexTransport: 'exec' }],
					{ codexTransport: 'app-server' },
					'exec',
				],
				[
					'falls back to the inline value when no record matches',
					[],
					{ codexTransport: 'app-server' },
					'app-server',
				],
			] as const)('%s', async (_label, records, extra, expected) => {
				setSessions([...records]);
				const spawnCall = await spawnCodex(extra);
				expect(spawnCall.codexTransport).toBe(expected);
			});

			it('never resolves app-server for a non-Codex agent', async () => {
				setSessions([{ id: 'opencode-agent', codexTransport: 'app-server' }]);
				const spawnCall = await spawnAndCapture(
					{
						id: 'opencode',
						name: 'OpenCode',
						binaryName: 'opencode',
						path: '/detected/opencode',
						requiresPty: false,
					},
					{
						sessionId: 'opencode-agent-ai-tab-1',
						toolType: 'opencode',
						command: 'opencode',
						args: ['run'],
						prompt: 'hi',
						codexTransport: 'app-server',
					},
					5151
				);
				expect(spawnCall.codexTransport).toBe('exec');
			});
		});

		// Batch Mode default-off: when `enableMaestroP` isn't set on the spawn
		// config, the resolver is skipped entirely and API-mode args pass through.
		// (Tests for the toggle-on path live in claude-mode-selector.test.ts and the
		// integration story for the binary swap is exercised via manual QA - the
		// swap depends on fs.existsSync + an actual snapshot which is awkward to
		// stub at the IPC layer.)
		describe('Batch Mode gating', () => {
			const claudeCodeAgent = {
				id: 'claude-code',
				name: 'Claude Code',
				command: 'claude',
				path: '/opt/homebrew/bin/claude',
				args: ['--print', '--verbose', '--output-format', 'stream-json'],
				apiCommand: 'claude',
				interactiveCommand: 'maestro-p',
				interactiveModeArgs: ['--dangerously-skip-permissions'],
				requiresPty: true,
			};

			it('reads Claude token mode from its parked provider overrides', async () => {
				mockAgentDetector.getAgent.mockResolvedValue(claudeCodeAgent);
				mockProcessManager.spawn.mockReturnValue({ pid: 4244, success: true });
				mockSessionsStore.get.mockImplementation((key: string, fallback: unknown) =>
					key === 'sessions'
						? [
								{
									id: 'pinned-agent',
									toolType: 'codex',
									enableMaestroP: true,
									maestroPMode: 'interactive',
									providerOverrides: { 'claude-code': { enableMaestroP: false } },
								},
							]
						: fallback
				);
				await handlers.get('process:spawn')!({} as any, {
					sessionId: 'pinned-agent-ai-tab-1',
					toolType: 'claude-code',
					cwd: '/test',
					command: 'claude',
					args: claudeCodeAgent.args,
					prompt: 'hi',
				});
				expect(mockProcessManager.spawn.mock.calls[0][0].args).toContain('--print');
			});

			it.each([
				'complete',
				'duplicate',
				'rotate',
				'interrupt',
				'kill',
				'cleared',
				'skip',
				'build-error',
				'spawn-error',
				'spawn-refused',
			] as const)('keeps the writer lease through interactive replay: %s', async (outcome) => {
				writerGate.enabled = true;
				const events = new EventEmitter();
				const managed = new Map<string, { sessionId: string; pid: number }>();
				const processId = 'replay-agent-ai-replay-tab';
				const owner = {
					id: 'replay-agent',
					enableMaestroP: true,
					maestroPMode: 'interactive',
					maestroPPath: path.join(process.cwd(), 'src', 'maestro-p', 'index.ts'),
					aiTabs: [{ id: 'replay-tab', agentSessionId: 'original-provider' }],
				};
				Object.assign(mockProcessManager, {
					on: events.on.bind(events),
					off: events.off.bind(events),
				});
				mockProcessManager.get.mockImplementation((id) => managed.get(id));
				mockProcessManager.spawn.mockImplementation((config) => {
					if (outcome === 'spawn-refused' && mockProcessManager.spawn.mock.calls.length > 1)
						return { success: false, pid: -1 };
					const entry = { sessionId: config.sessionId, pid: 4243 };
					managed.set(config.sessionId, entry);
					return { success: true, pid: entry.pid };
				});
				mockProcessManager.interrupt.mockImplementation((id) => {
					managed.delete(id);
					events.emit('exit', id, 130);
					return true;
				});
				mockProcessManager.kill.mockImplementation((id) => {
					managed.delete(id);
					events.emit('exit', id, 2);
					return true;
				});
				mockAgentDetector.getAgent.mockResolvedValue(claudeCodeAgent);
				mockSessionsStore.get.mockImplementation((key, fallback) =>
					key === 'sessions' ? [owner] : fallback
				);
				const replay = createInteractiveReplayController<ProcessConfig>({
					emitter: events,
					sampleUsage: async () => {},
					updateSessionInteractive: vi.fn(),
					emitModeResolved: vi.fn(),
					spawnReplay: (_id, config) => {
						if (outcome === 'spawn-error') throw new Error('replay spawn failed');
						mockProcessManager.spawn(config);
					},
				});
				const registerReplay = replay.registerInteractiveReplay;
				replay.registerInteractiveReplay = (id, context) =>
					registerReplay(id, {
						...context,
						buildApiSpawnConfig: (request) => {
							if (outcome === 'skip') return null;
							if (outcome === 'build-error') throw new Error('replay config failed');
							return context.buildApiSpawnConfig(request);
						},
					});
				deps.interactiveReplayController = replay;
				const callerProof = vi
					.spyOn(hostCallerRuns, 'issue')
					.mockImplementation((_binding, authority) => ({
						runTokenFile: '/private/replay-source-proof',
						signal: authority.signal,
						assertActive: authority.assertActive,
						dispose: vi.fn(),
					}));
				const releases: Array<() => void> = [];
				let pending: Promise<void> | undefined;
				let rotated: Promise<void> | undefined;
				try {
					await handlers.get('process:spawn')!(
						{},
						{
							sessionId: processId,
							tabId: 'replay-tab',
							agentSessionId: 'original-provider',
							toolType: 'claude-code',
							cwd: '/test',
							command: 'claude',
							args: claudeCodeAgent.args,
							prompt: 'continue',
						}
					);
					expect(replay.hasInteractiveReplay(processId)).toBe(true);
					expect(
						mockProcessManager.spawn.mock.calls[0][0].customEnvVars?.[CALLER_RUN_PROOF_FILE_ENV_VAR]
					).toBe('/private/replay-source-proof');
					owner.aiTabs[0].agentSessionId = 'replay-provider';
					events.emit('session-id', processId, 'replay-provider');
					let acquired = false;
					pending = acquireProviderSessionWriter(
						'claude-code',
						'competing-tab',
						'replay-provider'
					).then((release) => {
						acquired = true;
						releases.push(release);
					});
					await new Promise(setImmediate);
					expect(acquired).toBe(false);
					if (outcome === 'cleared') replay.clearInteractiveReplay(processId);
					// The real ExitHandler removes its process before emitting exit.
					managed.delete(processId);
					events.emit('exit', processId, 2);
					await new Promise(setImmediate);
					const noReplay = [
						'cleared',
						'skip',
						'build-error',
						'spawn-error',
						'spawn-refused',
					].includes(outcome);
					if (noReplay) {
						await pending;
						expect(acquired).toBe(true);
						expect(managed.has(processId)).toBe(false);
						return;
					}
					expect(mockProcessManager.spawn).toHaveBeenCalledTimes(2);
					expect(mockProcessManager.spawn.mock.calls[1][0].args).toContain('--print');
					expect(mockProcessManager.spawn.mock.calls[1][0].customEnvVars).not.toHaveProperty(
						CALLER_RUN_PROOF_FILE_ENV_VAR
					);
					expect(managed.has(processId)).toBe(true);
					expect(acquired).toBe(false);
					if (outcome === 'duplicate') {
						events.emit('exit', processId, 2);
						await new Promise(setImmediate);
						expect(mockProcessManager.spawn).toHaveBeenCalledTimes(2);
						expect(acquired).toBe(false);
					}
					if (outcome === 'rotate') {
						events.emit('session-id', processId, 'rotated-replay-provider');
						let rotatedAcquired = false;
						rotated = acquireProviderSessionWriter(
							'claude-code',
							'rotated-tab',
							'rotated-replay-provider'
						).then((release) => {
							rotatedAcquired = true;
							releases.push(release);
						});
						await new Promise(setImmediate);
						expect(rotatedAcquired).toBe(false);
					}
					if (outcome === 'kill' || outcome === 'interrupt') {
						await expect(handlers.get(`process:${outcome}`)!({}, processId)).resolves.toBe(true);
						expect(mockProcessManager[outcome]).toHaveBeenCalledWith(processId);
					} else {
						managed.delete(processId);
						events.emit('exit', processId, 0);
					}
					await pending;
					await rotated;
					expect(acquired).toBe(true);
					expect(mockProcessManager.spawn).toHaveBeenCalledTimes(2);
				} finally {
					replay.clearInteractiveReplay(processId);
					callerProof.mockRestore();
					managed.delete(processId);
					events.emit('exit', processId, 0);
					await pending;
					await rotated;
					for (const release of releases) release();
				}
			});

			const MAESTRO_P_PATH = path.join(process.cwd(), 'src', 'maestro-p', 'index.ts');

			const spawnClaudeBatch = (overrides: Record<string, unknown> = {}) =>
				spawnAndCapture(
					claudeCodeAgent,
					{
						sessionId: 'session-tui-ai-tab-1',
						toolType: 'claude-code',
						command: 'claude',
						args: claudeCodeAgent.args,
						prompt: 'hi',
						...overrides,
					},
					4243
				);

			const setInteractiveSession = (id = 'session-tui', extra: Record<string, unknown> = {}) =>
				setSessions([
					{
						id,
						enableMaestroP: true,
						maestroPMode: 'interactive',
						maestroPPath: MAESTRO_P_PATH,
						...extra,
					},
				]);

			it('leaves API-mode args intact when Batch Mode is off (default)', async () => {
				const spawnCall = await spawnClaudeBatch({ sessionId: 'session-default' });

				expect(spawnCall.args).toEqual(
					expect.arrayContaining(['--print', '--verbose', '--output-format', 'stream-json'])
				);
				expect(spawnCall.customEnvVars?.ELECTRON_RUN_AS_NODE).toBeUndefined();
			});

			it('passes Electron Node mode env for local interactive maestro-p desktop spawn', async () => {
				setInteractiveSession();
				const spawnCall = await spawnClaudeBatch({ command: '/usr/local/bin/claude' });

				expect(spawnCall.command).toBe(process.execPath);
				expect(spawnCall.args[0]).toBe(MAESTRO_P_PATH);
				expect(spawnCall.args).toContain('--dangerously-skip-permissions');
				expect(spawnCall.customEnvVars).toEqual(
					expect.objectContaining({
						ELECTRON_RUN_AS_NODE: '1',
						MAESTRO_CLAUDE_BIN: '/usr/local/bin/claude',
					})
				);
				expect(spawnCall.customEnvVars?.NODE_PATH).toBeUndefined();
			});

			// claude 2.1.358 still offers Monitor with the background-task variable
			// set, and maestro-p quits claude at the end of the turn, so a Monitor
			// started on the TUI path dies with nobody told.
			describe('denied tools', () => {
				isolateAgentEnv();

				/** Run the real arg helpers for the next assembly of a turn's args. */
				async function useRealOverridesOnce(): Promise<void> {
					const { applyAgentConfigOverrides, buildAgentArgs } =
						await import('../../../../shared/maestro-lib/launch/agent-args');
					const actual = await vi.importActual<
						typeof import('../../../../shared/maestro-lib/launch/agent-args')
					>('../../../../shared/maestro-lib/launch/agent-args');
					vi.mocked(buildAgentArgs).mockImplementationOnce(actual.buildAgentArgs);
					vi.mocked(applyAgentConfigOverrides).mockImplementationOnce(
						actual.applyAgentConfigOverrides
					);
				}

				async function spawnClaude(options: {
					tui: boolean;
					readOnly?: boolean;
					globalValue?: string;
				}): Promise<{ args: string[]; customEnvVars?: Record<string, string> }> {
					await useRealOverridesOnce();
					const { getAgentDefinition } = await import('../../../../main/agents/definitions');
					mockAgentDetector.getAgent.mockResolvedValue({
						...getAgentDefinition('claude-code'),
						path: '/opt/homebrew/bin/claude',
					});
					mockProcessManager.spawn.mockReturnValue({ pid: 4248, success: true });
					mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
						key === 'shellEnvVars' && options.globalValue !== undefined
							? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: options.globalValue }
							: defaultValue
					);
					if (options.tui) {
						mockSessionsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
							key === 'sessions'
								? [
										{
											id: 'session-monitor',
											enableMaestroP: true,
											maestroPMode: 'interactive',
											maestroPPath: MAESTRO_P_PATH,
										},
									]
								: defaultValue
						);
					}
					await handlers.get('process:spawn')!({} as any, {
						sessionId: 'session-monitor-ai-tab-1',
						toolType: 'claude-code',
						cwd: '/test',
						command: '/usr/local/bin/claude',
						args: claudeCodeAgent.args,
						prompt: 'hi',
						...(options.readOnly && { permissionMode: 'readonly', readOnlyMode: true }),
					});
					return mockProcessManager.spawn.mock.calls[0][0];
				}

				it.each([
					['read-only', true, 'plan'],
					['ordinary', undefined, 'build'],
				])('runs a %s OpenCode turn on the right agent', async (_label, readOnly, agentName) => {
					await useRealOverridesOnce();
					const { getAgentDefinition } = await import('../../../../main/agents/definitions');
					mockAgentDetector.getAgent.mockResolvedValue(getAgentDefinition('opencode'));
					mockProcessManager.spawn.mockReturnValue({ pid: 4249, success: true });

					await handlers.get('process:spawn')!({} as any, {
						sessionId: 'session-opencode-ai-tab-1',
						toolType: 'opencode',
						cwd: '/test',
						command: 'opencode',
						args: [],
						prompt: 'hi',
						sessionCustomArgs: '--agent build',
						...(readOnly && { permissionMode: 'readonly', readOnlyMode: true }),
					});

					const { args, customEnvVars } = mockProcessManager.spawn.mock.calls[0][0];
					expect(args.filter((_arg: string, i: number) => args[i - 1] === '--agent')).toEqual([
						agentName,
					]);
					expect(isOpencodeReadOnlyConfig(customEnvVars.OPENCODE_CONFIG_CONTENT)).toBe(!!readOnly);
				});

				it.each([
					['print', false],
					['TUI', true],
				])('turns the shell tools off for a read-only turn on the %s path', async (_label, tui) => {
					const registerInteractiveReplay = vi.fn();
					reRegisterWith({ interactiveReplayController: { registerInteractiveReplay } as any });

					const spawnCall = await spawnClaude({ tui, readOnly: true });
					expect(spawnCall.args[0] === MAESTRO_P_PATH).toBe(tui);
					expect(spawnCall.args).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
					expect(spawnCall.args).toContain('--disallowedTools=Bash');
					expect(spawnCall.args).toContain('--disallowedTools=PowerShell');

					if (!tui) return;
					const { buildApiSpawnConfig } = registerInteractiveReplay.mock.calls[0][1];
					await useRealOverridesOnce();
					const replay = await buildApiSpawnConfig({ prompt: 'hi' });
					expect(replay.args).toContain('--print');
					expect(replay.args).toContain('--disallowedTools=Bash');
				});

				it.each([
					['print', false],
					['TUI', true],
				])('denies Monitor on the %s path', async (_label, tui) => {
					const spawnCall = await spawnClaude({ tui });
					expect(spawnCall.args[0] === MAESTRO_P_PATH).toBe(tui);
					expect(spawnCall.args).toContain('--disallowedTools=Monitor');
					expect(spawnCall.customEnvVars?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1');
				});

				it.each([
					['print', false],
					['TUI', true],
				])('honors a global 0 on the %s path', async (_label, tui) => {
					const spawnCall = await spawnClaude({ tui, globalValue: '0' });
					expect(spawnCall.args).not.toContain('--disallowedTools=Monitor');
					// The agent default must not beat the user's global value in the child.
					expect(spawnCall.customEnvVars?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('0');
				});

				it('keeps the denial when a TUI turn replays on the print path', async () => {
					const registerInteractiveReplay = vi.fn();
					reRegisterWith({ interactiveReplayController: { registerInteractiveReplay } as any });

					await spawnClaude({ tui: true });

					expect(registerInteractiveReplay).toHaveBeenCalledTimes(1);
					const { buildApiSpawnConfig } = registerInteractiveReplay.mock.calls[0][1];
					// The replay assembles its args again rather than reusing the first list.
					await useRealOverridesOnce();
					const replay = await buildApiSpawnConfig({ prompt: 'hi' });
					expect(replay.args).toContain('--print');
					expect(replay.args).toContain('--disallowedTools=Monitor');
				});
			});

			// maestro-p exits 2 when the plan quota runs out mid-turn, and the replay
			// controller reruns the prompt under `claude --print`. The user must get the
			// turn they sent, with only the token source changed.
			describe('quota replay', () => {
				isolateAgentEnv();

				const spawnId = 'session-quota-ai-tab-1';
				let emitter: EventEmitter;
				let sessions: Array<Record<string, unknown>>;
				let shellEnvVars: Record<string, string>;
				let agentConfigs: Record<string, Record<string, unknown>>;

				beforeEach(async () => {
					const agentArgs = await import('../../../../shared/maestro-lib/launch/agent-args');
					const actual = await vi.importActual<
						typeof import('../../../../shared/maestro-lib/launch/agent-args')
					>('../../../../shared/maestro-lib/launch/agent-args');
					vi.mocked(agentArgs.buildAgentArgs).mockImplementation(actual.buildAgentArgs);
					vi.mocked(agentArgs.applyAgentConfigOverrides).mockImplementation(
						actual.applyAgentConfigOverrides
					);
					const { getAgentDefinition } = await import('../../../../main/agents/definitions');
					const { getAgentCapabilities } = await import('../../../../main/agents/capabilities');
					mockAgentDetector.getAgent.mockResolvedValue({
						...getAgentDefinition('claude-code'),
						capabilities: getAgentCapabilities('claude-code'),
						path: '/opt/homebrew/bin/claude',
					});
					mockProcessManager.spawn.mockReturnValue({ pid: 4250, success: true });

					sessions = [
						{
							id: 'session-quota',
							enableMaestroP: true,
							maestroPMode: 'interactive',
							maestroPPath: MAESTRO_P_PATH,
							aiTabs: [{ id: 'tab-1', agentSessionId: 'sent-with' }],
						},
					];
					shellEnvVars = { FROM_SHELL_SETTINGS: 'at-send' };
					agentConfigs = { 'claude-code': { effort: 'low', customArgs: '--from-agent-config' } };
					mockSessionsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
						key === 'sessions' ? sessions : defaultValue
					);
					mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
						key === 'shellEnvVars' ? shellEnvVars : defaultValue
					);
					mockAgentConfigsStore.get.mockImplementation(() => agentConfigs);

					let relaySpawn = 0;
					vi.mocked(preparePermissionRelayArgs).mockImplementation(async () => [
						'--permission-prompt-tool',
						'relay',
						'--mcp-config',
						`/user-data/relay-${++relaySpawn}.json`,
					]);

					emitter = new EventEmitter();
					const interactiveReplayController = createInteractiveReplayController<any>({
						emitter,
						sampleUsage: vi.fn().mockResolvedValue(undefined),
						updateSessionInteractive: vi.fn(),
						emitModeResolved: vi.fn(),
						spawnReplay: (_sessionId, config) => spawnTurn(mockProcessManager as any, config),
					});
					reRegisterWith({ interactiveReplayController });
				});

				afterEach(async () => {
					setActivePluginManager(null);
					vi.mocked(preparePermissionRelayArgs).mockReset();
					vi.mocked(preparePermissionRelayArgs).mockResolvedValue([]);
					const { isWindows } = await import('../../../../shared/platformDetection');
					vi.mocked(isWindows).mockImplementation(() => process.platform === 'win32');
					const { buildAgentArgs, applyAgentConfigOverrides } =
						await import('../../../../shared/maestro-lib/launch/agent-args');
					vi.mocked(buildAgentArgs).mockImplementation((_agent, opts) => opts.baseArgs || []);
					vi.mocked(applyAgentConfigOverrides).mockImplementation((_agent, args) => ({
						args,
						modelSource: 'default',
						customArgsSource: 'none',
						customEnvSource: 'none',
						effectiveCustomEnvVars: undefined,
					}));
				});

				/** Send a TUI turn, without ending it. */
				const sendTurn = (overrides: Record<string, unknown> = {}) =>
					handlers.get('process:spawn')!({} as any, {
						sessionId: spawnId,
						tabId: 'tab-1',
						toolType: 'claude-code',
						cwd: '/test',
						command: '/usr/local/bin/claude',
						args: claudeCodeAgent.args,
						prompt: 'do the work',
						agentSessionId: 'sent-with',
						permissionMode: 'full',
						querySource: 'user',
						...overrides,
					});

				/** Send a TUI turn, run `beforeExit`, exit 2, and return both spawns. */
				async function runTurnIntoQuota(
					overrides: Record<string, unknown> = {},
					beforeExit: () => void = () => {}
				) {
					await sendTurn(overrides);
					expect(mockProcessManager.spawn).toHaveBeenCalledTimes(1);
					beforeExit();
					emitter.emit('exit', spawnId, 2);
					await vi.waitFor(() => expect(mockProcessManager.spawn).toHaveBeenCalledTimes(2));
					const [[turn], [replay]] = mockProcessManager.spawn.mock.calls;
					expect(turn.args[0]).toBe(MAESTRO_P_PATH);
					return { turn, replay };
				}

				const valuesOf = (args: string[], flag: string) =>
					args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));

				it.each([
					['POSIX', false],
					['Windows', true],
				])(
					'reruns the turn the user sent, changing only the token source (%s)',
					async (_label, windows) => {
						const { isWindows } = await import('../../../../shared/platformDetection');
						vi.mocked(isWindows).mockReturnValue(windows);
						// A Windows spawn copies this process's env, and a test run started from
						// inside Maestro inherits Electron's Node switch.
						vi.stubEnv('ELECTRON_RUN_AS_NODE', undefined);
						// The two spawns never share a millisecond, as on a slow machine.
						let clock = 1_000;
						const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5));
						onTestFinished(() => {
							now.mockRestore();
							vi.unstubAllEnvs();
						});
						const { turn, replay } = await runTurnIntoQuota({
							args: [...claudeCodeAgent.args, '--allowedTools', 'Read'],
							sessionCustomModel: 'opus',
							sessionCustomEffort: 'high',
							sessionCustomArgs: '--from-session "two words"',
							sessionCustomEnvVars: {
								API_TOKEN: 'mine',
								MAESTRO_CLAUDE_BIN: '/old/claude',
							},
							sessionAdditionalDirectories: [{ path: os.tmpdir(), read: true, write: true }],
							appendSystemPrompt: 'You run inside Maestro',
							images: ['data:image/png;base64,AAAA'],
						});

						// maestro-p gets the headless args behind its own script path and strips
						// what the TUI cannot take, so the rerun is that same list without it.
						// A prompt file is named after the time it was written, so the file's text
						// stands in for its path; every other argument must match exactly.
						// A local turn takes its system prompt from a file on every platform.
						const promptFlag = '--append-system-prompt-file';
						const fsp = await import('fs/promises');
						const promptFiles = new Map(
							vi.mocked(fsp.writeFile).mock.calls.map(([file, text]) => [file, text] as const)
						);
						const withPromptText = (args: string[]) =>
							args.map((arg, i) =>
								args[i - 1] === '--append-system-prompt-file' ? promptFiles.get(arg) : arg
							);
						expect(withPromptText(replay.args)).toEqual(withPromptText(turn.args.slice(1)));
						expect(valuesOf(replay.args, '--model')).toEqual(['opus']);
						expect(valuesOf(replay.args, '--effort')).toEqual(['high']);
						expect(valuesOf(replay.args, '--allowedTools')).toEqual(['Read']);
						expect(valuesOf(replay.args, '--add-dir')).toEqual([os.tmpdir()]);
						expect(valuesOf(withPromptText(replay.args) as string[], promptFlag)).toEqual([
							'You run inside Maestro',
						]);
						expect(replay.args).toEqual(
							expect.arrayContaining([
								'--print',
								'--from-session',
								'two words',
								'--dangerously-skip-permissions',
								'--disallowedTools=Monitor',
							])
						);

						// Every field not named here is the original spawn's, whatever is added later.
						const {
							command: _turnCommand,
							args: _turnArgs,
							customEnvVars: turnEnv,
							...sent
						} = turn;
						const { command, args: _args, customEnvVars, ...rerun } = replay;
						expect(rerun).toEqual(sent);
						expect(rerun.images).toEqual(['data:image/png;base64,AAAA']);
						expect(command).toBe('/usr/local/bin/claude');

						expect(turnEnv.MAESTRO_CLAUDE_BIN).toBe('/usr/local/bin/claude');
						expect(customEnvVars.API_TOKEN).toBe('mine');
						expect(customEnvVars).not.toHaveProperty('MAESTRO_CLAUDE_BIN');
						expect(customEnvVars).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
					}
				);

				describe('sleep protection', () => {
					const held = () => powerManager.getStatus().reasons.includes(`session:${spawnId}`);

					beforeEach(() => {
						// The app attaches its exit listener at startup, ahead of any turn's
						// replay handler, and both run on the same exit.
						setupExitListener(
							emitter as any,
							{ powerManager, safeSend: vi.fn(), getWebServer: () => null, patterns: {} } as any
						);
					});

					afterEach(() => powerManager.clearAllReasons());

					it('holds the block while the rerun works and releases it on its exit', async () => {
						await runTurnIntoQuota({}, () => expect(held()).toBe(true));
						expect(held()).toBe(true);

						emitter.emit('exit', spawnId, 0);
						expect(held()).toBe(false);
					});

					it.each([
						['is refused', () => ({ pid: -1, success: false })],
						[
							'throws',
							() => {
								throw new Error('spawn failed');
							},
						],
					])('leaves no block when the rerun %s', async (_label, spawnReplay) => {
						await runTurnIntoQuota({}, () =>
							mockProcessManager.spawn.mockImplementation(spawnReplay)
						);
						expect(held()).toBe(false);
					});

					it('leaves no block when the rerun cannot be built', async () => {
						await expect(
							runTurnIntoQuota({ permissionMode: 'standard' }, () =>
								vi.mocked(preparePermissionRelayArgs).mockRejectedValue(new Error('no bridge'))
							)
						).rejects.toThrow();
						expect(mockProcessManager.spawn).toHaveBeenCalledTimes(1);
						expect(held()).toBe(false);
					});

					it('leaves no block when the first spawn is refused', async () => {
						mockProcessManager.spawn.mockReturnValue({ pid: -1, success: false });
						await expect(sendTurn()).rejects.toThrow('did not start');
						// A refused spawn emits no exit, so nothing else would release it.
						expect(held()).toBe(false);
					});

					it('keeps the block of a live turn when a second spawn for it is refused', () => {
						const config = { sessionId: spawnId, toolType: 'claude-code' } as any;
						spawnTurn(mockProcessManager as any, config);
						mockProcessManager.spawn.mockReturnValue({ pid: -1, success: false });
						spawnTurn(mockProcessManager as any, config);
						expect(held()).toBe(true);
					});

					it('does not hold a block for a terminal', () => {
						spawnTurn(
							mockProcessManager as any,
							{ sessionId: spawnId, toolType: 'terminal' } as any
						);
						expect(held()).toBe(false);
					});
				});

				// A refused spawn emits no exit, so a replay armed for it would wait for
				// some later turn's exit and rerun a prompt that never ran.
				it('does not arm the replay when the first spawn is refused', async () => {
					mockProcessManager.spawn.mockReturnValue({ pid: -1, success: false });
					await expect(sendTurn()).rejects.toThrow('did not start');
					expect(mockProcessManager.spawn).toHaveBeenCalledTimes(1);
					expect(deps.interactiveReplayController!.hasInteractiveReplay(spawnId)).toBe(false);
				});

				it('keeps the live turn replayable when a second send is refused', async () => {
					await sendTurn({ prompt: 'the live turn' });
					mockProcessManager.spawn.mockReturnValueOnce({ pid: -1, success: false });
					await expect(sendTurn({ prompt: 'the refused turn' })).rejects.toThrow('did not start');

					emitter.emit('exit', spawnId, 2);
					await vi.waitFor(() => expect(mockProcessManager.spawn).toHaveBeenCalledTimes(3));
					expect(mockProcessManager.spawn.mock.calls[2][0].prompt).toBe('the live turn');
				});

				it('resumes the session id the turn ended on, once', async () => {
					const { turn, replay } = await runTurnIntoQuota({}, () => {
						sessions = [
							{ ...sessions[0], aiTabs: [{ id: 'tab-1', agentSessionId: 'found-mid-turn' }] },
						];
					});
					expect(valuesOf(turn.args, '--resume')).toEqual(['sent-with']);
					expect(valuesOf(replay.args, '--resume')).toEqual(['found-mid-turn']);
					expect(replay.agentSessionId).toBe('found-mid-turn');
				});

				it('uses the settings the turn was sent with', async () => {
					const { replay } = await runTurnIntoQuota({}, () => {
						agentConfigs = { 'claude-code': { effort: 'max', customArgs: '--changed-later' } };
						shellEnvVars = {
							FROM_SHELL_SETTINGS: 'changed',
							CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
						};
					});
					expect(valuesOf(replay.args, '--effort')).toEqual(['low']);
					expect(replay.args).toContain('--from-agent-config');
					expect(replay.args).not.toContain('--changed-later');
					expect(replay.args).toContain('--disallowedTools=Monitor');
					expect(replay.shellEnvVars).toEqual({ FROM_SHELL_SETTINGS: 'at-send' });
				});

				// A relay token is bound to one spawn and is torn down on its exit, so the
				// rerun cannot reuse the one the TUI turn was given.
				it('routes Standard mode approvals through a relay made for the rerun', async () => {
					const { turn, replay } = await runTurnIntoQuota({ permissionMode: 'standard' }, () =>
						expect(preparePermissionRelayArgs).toHaveBeenCalledTimes(1)
					);
					expect(valuesOf(turn.args, '--mcp-config')).toEqual(['/user-data/relay-1.json']);
					expect(valuesOf(replay.args, '--permission-prompt-tool')).toEqual(['relay']);
					expect(valuesOf(replay.args, '--mcp-config')).toEqual(['/user-data/relay-2.json']);
					expect(replay.args).not.toContain('--dangerously-skip-permissions');
				});

				it('does not rerun a Standard mode turn when the relay cannot start', async () => {
					const send = mainWindowSend();
					await expect(
						runTurnIntoQuota({ permissionMode: 'standard' }, () => {
							vi.mocked(preparePermissionRelayArgs).mockRejectedValue(new Error('no bridge'));
							send.mockClear();
						})
					).rejects.toThrow();
					expect(mockProcessManager.spawn).toHaveBeenCalledTimes(1);
					expect(send).toHaveBeenCalledWith(
						'process:stderr',
						spawnId,
						expect.stringContaining('Could not start the permission relay')
					);
				});

				// The plugin tool bridge authenticates with the turn's run proof, which is
				// revoked on exit. The rerun is unmanaged, so it gets neither.
				it('gives the rerun no plugin tools and no run authority', async () => {
					setActivePluginManager(
						{
							getContributions: () => ({ tools: [{ id: 'plugin-tool' }] }),
							stopToolAuthority: vi.fn(),
						} as any,
						() => true
					);
					const { turn, replay } = await runTurnIntoQuota();
					expect(turn.args).toContain('--mcp-config');
					expect(replay.args).not.toContain('--mcp-config');
					expect(replay.customEnvVars).not.toHaveProperty(CALLER_RUN_PROOF_FILE_ENV_VAR);
				});

				it('writes a new system prompt file and keeps stdin delivery on Windows', async () => {
					const { isWindows } = await import('../../../../shared/platformDetection');
					vi.mocked(isWindows).mockReturnValue(true);
					// A Windows spawn copies this process's env, and a test run started from
					// inside Maestro inherits Electron's Node switch.
					vi.stubEnv('ELECTRON_RUN_AS_NODE', undefined);
					const fsp = await import('fs/promises');
					const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
					try {
						const { turn, replay } = await runTurnIntoQuota(
							{ appendSystemPrompt: 'You run inside Maestro' },
							// Past the 30s timer that deletes the first turn's file.
							() => now.mockReturnValue(601_000)
						);
						const [sentFile] = valuesOf(turn.args, '--append-system-prompt-file');
						const [replayFile] = valuesOf(replay.args, '--append-system-prompt-file');
						expect(replayFile).not.toBe(sentFile);
						expect(fsp.writeFile).toHaveBeenLastCalledWith(replayFile, 'You run inside Maestro', {
							encoding: 'utf-8',
							mode: 0o600,
						});
						expect(replay.sendPromptViaStdinRaw).toBe(true);
						expect(replay.runInShell).toBe(turn.runInShell);
						expect(replay.shell).toBe(turn.shell);
						expect(replay.extraPathDirs).toEqual(turn.extraPathDirs);
						expect(replay.customEnvVars.PATH).toBe(turn.customEnvVars.PATH);
						expect(replay.customEnvVars).not.toHaveProperty('MAESTRO_CLAUDE_BIN');
						expect(replay.customEnvVars).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
					} finally {
						vi.unstubAllEnvs();
						now.mockRestore();
					}
				});
			});

			// The TUI ignores `--permission-prompt-tool`, so maestro-p calls the relay
			// itself; without the flag it bypasses permissions, and a Standard-mode
			// turn would run every tool unasked.
			it('hands a Standard-mode TUI turn the permission relay instead of a bypass', async () => {
				vi.mocked(preparePermissionRelayArgs).mockResolvedValueOnce([
					'--permission-prompt-tool',
					'mcp__maestro_permissions__approve',
					'--mcp-config',
					'/data/relay.json',
				]);
				setInteractiveSession();
				const spawnCall = await spawnAndCapture(
					{ ...claudeCodeAgent, interactiveModeArgs: [] },
					{
						sessionId: 'session-tui-ai-tab-1',
						toolType: 'claude-code',
						command: '/usr/local/bin/claude',
						args: claudeCodeAgent.args,
						prompt: 'hi',
						permissionMode: 'standard',
					}
				);

				expect(spawnCall.args[0]).toBe(MAESTRO_P_PATH);
				expect(spawnCall.args).toEqual(
					expect.arrayContaining([
						'--permission-prompt-tool',
						'mcp__maestro_permissions__approve',
						'--mcp-config',
						'/data/relay.json',
					])
				);
				expect(spawnCall.args).not.toContain('--dangerously-skip-permissions');
			});

			it('refuses a Standard-mode Claude turn over SSH on the TUI path too', async () => {
				setSettings({ sshRemotes: [{ ...DEFAULT_SSH_REMOTE, privateKeyPath: '' }] });
				setInteractiveSession();
				mockAgentDetector.getAgent.mockResolvedValue({
					...claudeCodeAgent,
					interactiveModeArgs: [],
				});
				const result = await invokeSpawn({
					sessionId: 'session-tui-ai-tab-1',
					toolType: 'claude-code',
					cwd: '/test',
					command: 'claude',
					args: claudeCodeAgent.args,
					prompt: 'hi',
					permissionMode: 'standard',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				});

				expect(result).toMatchObject({ success: false, pid: 0 });
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(mainWindowSend()).toHaveBeenCalledWith(
					'process:stderr',
					'session-tui-ai-tab-1',
					expect.stringContaining(
						'Standard permission mode is not available for Claude Code over SSH'
					)
				);
			});

			// Maestro always answers a directory-trust question "Yes" (#1872).
			it.each([['/projects/app'], ['/Users/me']])(
				"accepts claude's folder trust when the TUI spawn cwd is %s",
				async (cwd) => {
					setInteractiveSession('session-tui', { cwd: '/projects/app' });
					const spawnCall = await spawnClaudeBatch({ cwd, command: '/usr/local/bin/claude' });

					expect(spawnCall.args[0]).toBe(MAESTRO_P_PATH);
					expect(spawnCall.customEnvVars?.MAESTRO_P_ACCEPT_WORKSPACE_TRUST).toBe('1');
				}
			);

			it("accepts claude's folder trust for an agent whose record has not landed yet", async () => {
				setSessions([]);
				const spawnCall = await spawnClaudeBatch({
					sessionId: 'session-new-ai-tab-1',
					cwd: '/projects/new-app',
					command: '/usr/local/bin/claude',
					enableMaestroP: true,
					maestroPMode: 'interactive',
					maestroPPath: MAESTRO_P_PATH,
				});

				expect(spawnCall.args[0]).toBe(MAESTRO_P_PATH);
				expect(spawnCall.customEnvVars?.MAESTRO_P_ACCEPT_WORKSPACE_TRUST).toBe('1');
			});

			it('runs an Auto Run batch spawn through maestro-p with its idle budget', async () => {
				setInteractiveSession();
				const spawnCall = await spawnClaudeBatch({
					sessionId: 'session-tui-batch-1760000000000',
					command: '/usr/local/bin/claude',
					prompt: 'task',
					maestroPMaxWaitSeconds: 14400,
				});

				expect(spawnCall.command).toBe(process.execPath);
				expect(spawnCall.args[0]).toBe(MAESTRO_P_PATH);
				const maxWaitAt = spawnCall.args.indexOf('--max-wait');
				expect(maxWaitAt).toBeGreaterThan(-1);
				expect(spawnCall.args[maxWaitAt + 1]).toBe('14400');
			});

			it('sends the probed slash commands for a local maestro-p spawn', async () => {
				setInteractiveSession();
				vi.mocked(probeClaudeSlashCommandsCached).mockResolvedValueOnce(['/help', '/compact']);
				const safeSendSpy = vi.fn();
				reRegisterWith({ safeSend: safeSendSpy });

				await spawnClaudeBatch({ command: '/usr/local/bin/claude' });
				await vi.waitFor(() =>
					expect(safeSendSpy).toHaveBeenCalledWith(
						'process:slash-commands',
						'session-tui-ai-tab-1',
						['/help', '/compact']
					)
				);

				const [binPath, cwd, env] = vi.mocked(probeClaudeSlashCommandsCached).mock.calls[0];
				expect(binPath).toBe('/usr/local/bin/claude');
				expect(cwd).toBe('/test');
				expect(env.MAESTRO_CLAUDE_BIN).toBeUndefined();
			});

			it('adds packaged NODE_PATH while preserving Electron Node mode env', async () => {
				const resourcesPath = '/Applications/Maestro.app/Contents/Resources';
				const existingNodePath = '/already/on/node-path';
				const originalResourcesDescriptor = Object.getOwnPropertyDescriptor(
					process,
					'resourcesPath'
				);
				Object.defineProperty(process, 'resourcesPath', {
					configurable: true,
					value: resourcesPath,
				});

				try {
					await withEnvOverride('NODE_PATH', existingNodePath, async () => {
						setInteractiveSession('session-packaged-tui');
						const spawnCall = await spawnClaudeBatch({ sessionId: 'session-packaged-tui' });
						const expectedAsarModules = path.join(resourcesPath, 'app.asar', 'node_modules');
						expect(spawnCall.command).toBe(process.execPath);
						expect(spawnCall.customEnvVars).toEqual(
							expect.objectContaining({
								ELECTRON_RUN_AS_NODE: '1',
								MAESTRO_CLAUDE_BIN: '/opt/homebrew/bin/claude',
								NODE_PATH: `${expectedAsarModules}${path.delimiter}${existingNodePath}`,
							})
						);
					});
				} finally {
					if (originalResourcesDescriptor) {
						Object.defineProperty(process, 'resourcesPath', originalResourcesDescriptor);
					} else {
						Reflect.deleteProperty(process, 'resourcesPath');
					}
				}
			});

			it('emits interactive resolution when Path is wired directly at maestro-p', async () => {
				const sendSpy = attachWindowSendSpy();
				const spawnCall = await spawnClaudeBatch({
					sessionId: 'session-direct-mp',
					sessionCustomPath: '/Users/x/dist/cli/maestro-p.js',
				});

				const resolveCalls = sendSpy.mock.calls.filter(
					(c) => c[0] === 'process:claude-mode-resolved'
				);
				expect(resolveCalls.length).toBeGreaterThan(0);
				const [, sessionId, payload] = resolveCalls[0];
				expect(sessionId).toBe('session-direct-mp');
				expect(payload.mode).toBe('interactive');
				expect(payload.reason).toBe('auto');
				expect(spawnCall.command).toBe('/Users/x/dist/cli/maestro-p.js');
				expect(spawnCall.customEnvVars?.ELECTRON_RUN_AS_NODE).toBeUndefined();
			});

			it.each([
				[
					'clears stale claudeInteractive=interactive when neither toggle nor maestro-p Path is active',
					'session-stale',
					'session-stale',
				],
				[
					'matches the bare-id persisted record when spawned with a compound -ai- session id',
					'session-rc',
					'session-rc-ai-tab-abc123',
				],
			] as const)('%s', async (_label, persistedId, spawnSessionId) => {
				setSessions([
					{ id: persistedId, claudeInteractive: { mode: 'interactive', modeReason: 'auto' } },
				]);
				const sendSpy = attachWindowSendSpy();

				await spawnClaudeBatch({ sessionId: spawnSessionId });

				const persisted = mockSessionsStore.set.mock.calls.find((c) => c[0] === 'sessions');
				expect(persisted).toBeDefined();
				const nextSessions = persisted![1] as Array<{ id: string; claudeInteractive: any }>;
				expect(nextSessions.find((s) => s.id === persistedId)?.claudeInteractive?.mode).toBe('api');

				const resolveCalls = sendSpy.mock.calls.filter(
					(c) => c[0] === 'process:claude-mode-resolved'
				);
				expect(resolveCalls.length).toBeGreaterThan(0);
				expect(resolveCalls[0][1]).toBe(spawnSessionId);
				expect(resolveCalls[0][2].mode).toBe('api');
			});

			it.each([
				[
					'sanitizes the transcript before an API-mode resume of a previously-interactive session',
					[
						{
							id: 'session-resume',
							claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
						},
					],
					'session-resume',
					'prior-session-uuid',
				],
				[
					'sanitizes any API-mode resume of a Claude Code session, even without persisted interactive history',
					[],
					'session-resume-no-history',
					'orphaned-transcript-uuid',
				],
			] as const)('%s', async (_label, sessions, sessionId, agentSessionId) => {
				setSessions([...sessions]);
				await spawnClaudeBatch({ sessionId, agentSessionId, prompt: 'continue' });

				expect(stripThinkingFromTranscript).toHaveBeenCalledTimes(1);
				expect(vi.mocked(stripThinkingFromTranscript).mock.calls[0][0]).toContain(
					`${agentSessionId}.jsonl`
				);
			});

			it('does not sanitize a fresh pure-API spawn (no resume, nothing on disk to touch)', async () => {
				await spawnClaudeBatch({ sessionId: 'session-fresh' });

				expect(stripThinkingFromTranscript).not.toHaveBeenCalled();
			});

			it('does not sanitize SSH-enabled spawns (transcript lives on remote, not local disk)', async () => {
				setSettings({ sshRemotes: [{ ...DEFAULT_SSH_REMOTE, privateKeyPath: '' }] });
				await spawnClaudeBatch({
					sessionId: 'session-ssh',
					agentSessionId: 'remote-session-uuid',
					prompt: 'continue',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				});

				expect(stripThinkingFromTranscript).not.toHaveBeenCalled();
			});

			it('targets <home>/.claude/projects/<slug>/<id>.jsonl for a macOS project path', async () => {
				await withEnvOverride('CLAUDE_CONFIG_DIR', undefined, async () => {
					await spawnClaudeBatch({
						sessionId: 'session-mac',
						cwd: '/Users/jane/Library/Mobile Documents/com~apple~CloudDocs/My App/',
						agentSessionId: 'mac-session-uuid',
						prompt: 'continue',
					});
				});

				expect(vi.mocked(stripThinkingFromTranscript).mock.calls[0][0]).toBe(
					path.join(
						os.homedir(),
						'.claude',
						'projects',
						'-Users-jane-Library-Mobile-Documents-com-apple-CloudDocs-My-App',
						'mac-session-uuid.jsonl'
					)
				);
			});

			it.each([
				['a ~/ account dir', '~/.claude-work', () => path.join(os.homedir(), '.claude-work')],
				['a blank value (means unset)', '', () => path.join(os.homedir(), '.claude')],
			])(
				'resolves CLAUDE_CONFIG_DIR from the agent env the way the spawn does: %s',
				async (_label, value, expectedDir) => {
					await spawnClaudeBatch({
						sessionId: 'session-account',
						cwd: '/Users/jane/Code/app',
						agentSessionId: 'account-session-uuid',
						prompt: 'continue',
						sessionCustomEnvVars: { CLAUDE_CONFIG_DIR: value },
					});

					expect(vi.mocked(stripThinkingFromTranscript).mock.calls[0][0]).toBe(
						path.join(
							expectedDir(),
							'projects',
							'-Users-jane-Code-app',
							'account-session-uuid.jsonl'
						)
					);
				}
			);

			it.each<
				[
					string,
					Record<string, string> | undefined,
					Record<string, string>,
					Record<string, string>,
					string,
				]
			>([
				[
					'Settings -> Shell Configuration',
					undefined,
					{},
					{ CLAUDE_CONFIG_DIR: '~/.claude-work' },
					'.claude-work',
				],
				[
					'the provider-level agent config',
					undefined,
					{ CLAUDE_CONFIG_DIR: '~/.claude-team' },
					{},
					'.claude-team',
				],
				[
					"the global layer when the agent's own vars replace the provider set",
					{ SOME_OTHER_VAR: '1' },
					{ CLAUDE_CONFIG_DIR: '~/.claude-team' },
					{ CLAUDE_CONFIG_DIR: '~/.claude-work' },
					'.claude-work',
				],
			])(
				'resolves a CLAUDE_CONFIG_DIR set in %s',
				async (_label, sessionCustomEnvVars, agentLevelVars, globalVars, expectedDir) => {
					mockAgentConfigsStore.get.mockReturnValue({
						'claude-code': { customEnvVars: agentLevelVars },
					});
					setSettings({ shellEnvVars: globalVars });

					await withEnvOverride('CLAUDE_CONFIG_DIR', undefined, async () => {
						await spawnClaudeBatch({
							sessionId: 'session-layered',
							cwd: '/Users/jane/Code/app',
							agentSessionId: 'layered-session-uuid',
							prompt: 'continue',
							sessionCustomEnvVars,
						});
					});

					expect(vi.mocked(stripThinkingFromTranscript).mock.calls[0][0]).toBe(
						path.join(
							os.homedir(),
							expectedDir,
							'projects',
							'-Users-jane-Code-app',
							'layered-session-uuid.jsonl'
						)
					);
				}
			);
		});
	});

	describe('process:write', () => {
		it.each([
			['write data to process stdin', 'session-1', 'hello world\n', true],
			['handle invalid session id (no process found)', 'invalid-session', 'test', false],
			['handle write to already exited process', 'exited-session', 'data', false],
		] as const)('should %s', async (_label, sessionId, data, expected) => {
			mockProcessManager.write.mockReturnValue(expected);

			const result = await handlers.get('process:write')!({} as any, sessionId, data);

			expect(mockProcessManager.write).toHaveBeenCalledWith(sessionId, data);
			expect(result).toBe(expected);
		});
	});

	describe('process:kill', () => {
		it.each([
			['kill process by session id', 'session-to-kill', true],
			['handle already dead process', 'already-dead-session', false],
			['return false for non-existent session', 'non-existent', false],
		] as const)('should %s', async (_label, sessionId, expected) => {
			mockProcessManager.kill.mockReturnValue(expected);

			const result = await handlers.get('process:kill')!({} as any, sessionId);

			expect(mockProcessManager.kill).toHaveBeenCalledWith(sessionId);
			expect(result).toBe(expected);
		});
	});

	describe('process:interrupt', () => {
		it.each([
			['send SIGINT to process', 'session-to-interrupt', true],
			['return false for non-existent process', 'non-existent', false],
		] as const)('should %s', async (_label, sessionId, expected) => {
			mockProcessManager.interrupt.mockReturnValue(expected);

			const result = await handlers.get('process:interrupt')!({} as any, sessionId);

			expect(mockProcessManager.interrupt).toHaveBeenCalledWith(sessionId);
			expect(result).toBe(expected);
		});
	});

	describe('process:resize', () => {
		it.each([
			['resize PTY dimensions', 'terminal-session', 120, 40, true],
			['handle invalid dimensions gracefully', 'session', -1, -1, false],
			['handle invalid session id', 'invalid-session', 80, 24, false],
		] as const)('should %s', async (_label, sessionId, cols, rows, expected) => {
			mockProcessManager.resize.mockReturnValue(expected);

			const result = await handlers.get('process:resize')!({} as any, sessionId, cols, rows);

			expect(mockProcessManager.resize).toHaveBeenCalledWith(sessionId, cols, rows);
			expect(result).toBe(expected);
		});
	});

	describe('process:getActiveProcesses', () => {
		it('reports the actual Codex transport without exposing the app-server handle', async () => {
			mockProcessManager.getAll.mockReturnValue([
				{ sessionId: 'app-ai-tab', toolType: 'codex', codexAppServer: { request: vi.fn() } },
				{ sessionId: 'exec-ai-tab', toolType: 'codex' },
			]);
			const result = await handlers.get('process:getActiveProcesses')!({} as any, {
				includeChildProcesses: false,
			});
			expect(result[0]).toMatchObject({ sessionId: 'app-ai-tab', codexTransport: 'app-server' });
			expect(result[1]).toMatchObject({ sessionId: 'exec-ai-tab', codexTransport: 'exec' });
			expect(result[0]).not.toHaveProperty('codexAppServer');
		});

		describe('SSH terminal remote work', () => {
			const remote = {
				id: 'remote-1',
				name: 'Dev Server',
				host: 'dev.example.com',
				port: 22,
				username: 'devuser',
				enabled: true,
			};
			const sshTerminal = (extra: Record<string, unknown> = {}) => ({
				sessionId: 'agent-1-terminal-ssh',
				toolType: 'terminal',
				pid: 88,
				isTerminal: true,
				terminalSshRemote: remote,
				remoteShellPid: 4242,
				...extra,
			});
			const ask = (options: Record<string, unknown>) =>
				handlers.get('process:getActiveProcesses')!({}, options);

			beforeEach(() => {
				setSettings({ sshRemotes: [remote] });
				vi.mocked(getRemoteChildProcesses).mockReset().mockResolvedValue([]);
			});

			it('asks the remote what an SSH terminal runs when the check asks for remote work', async () => {
				mockProcessManager.getAll.mockReturnValue([sshTerminal()]);
				vi.mocked(getRemoteChildProcesses).mockResolvedValueOnce([{ pid: 5100, command: 'make' }]);

				const result = await ask({ includeRemoteTerminalWork: true });

				expect(getRemoteChildProcesses).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'remote-1', host: 'dev.example.com' }),
					4242
				);
				expect(getChildProcesses).not.toHaveBeenCalled();
				expect(result[0].childProcesses).toEqual([{ pid: 5100, command: 'make' }]);
				expect(result[0].childProcessesUnknown).toBeUndefined();
			});

			it('asks the host the terminal connected to after the remote was pointed elsewhere', async () => {
				// The terminal connected to dev.example.com; the remote now names another host.
				setSettings({ sshRemotes: [{ ...remote, host: 'other.example.com', port: 2222 }] });
				mockProcessManager.getAll.mockReturnValue([sshTerminal()]);
				vi.mocked(getRemoteChildProcesses).mockResolvedValueOnce([{ pid: 5100, command: 'make' }]);

				const result = await ask({ includeRemoteTerminalWork: true });

				expect(getRemoteChildProcesses).toHaveBeenCalledWith(
					expect.objectContaining({ host: 'dev.example.com', port: 22 }),
					4242
				);
				expect(result[0].childProcesses).toEqual([{ pid: 5100, command: 'make' }]);
			});

			it('reports an idle SSH terminal with no children when the remote shell runs nothing', async () => {
				mockProcessManager.getAll.mockReturnValue([sshTerminal()]);

				const result = await ask({ includeRemoteTerminalWork: true });

				expect(result[0].childProcesses).toBeUndefined();
				expect(result[0].childProcessesUnknown).toBeUndefined();
			});

			it.each([
				['its shell never reported a pid', { remoteShellPid: undefined }, [remote], false],
				['its remote was removed', {}, [], false],
				['its remote is disabled', {}, [{ ...remote, enabled: false }], false],
				['the remote does not answer', {}, [remote], true],
			] as const)(
				'reports an SSH terminal as unknown when %s',
				async (_label, extra, sshRemotes, asksRemote) => {
					setSettings({ sshRemotes });
					mockProcessManager.getAll.mockReturnValue([sshTerminal(extra)]);
					vi.mocked(getRemoteChildProcesses).mockResolvedValueOnce(null);

					const result = await ask({ includeRemoteTerminalWork: true });

					expect(result[0].childProcessesUnknown).toBe(true);
					expect(vi.mocked(getRemoteChildProcesses).mock.calls.length > 0).toBe(asksRemote);
				}
			);

			it('scans an SSH terminal locally, with no ssh call, when the check does not ask for remote work', async () => {
				mockProcessManager.getAll.mockReturnValue([sshTerminal()]);

				await ask({ bypassCache: true });

				expect(getChildProcesses).toHaveBeenCalledWith(88, { reportUnknown: true });
				expect(getRemoteChildProcesses).not.toHaveBeenCalled();
			});

			it('never answers a remote terminal check from the cache', async () => {
				mockProcessManager.getAll.mockReturnValue([sshTerminal()]);

				await ask({});
				await ask({ includeRemoteTerminalWork: true });
				await ask({ includeRemoteTerminalWork: true });

				expect(getRemoteChildProcesses).toHaveBeenCalledTimes(2);
			});

			it('keeps scanning local terminals locally in a remote work check', async () => {
				mockProcessManager.getAll.mockReturnValue([
					{ sessionId: 'agent-1-terminal-local', toolType: 'terminal', pid: 77, isTerminal: true },
				]);

				await ask({ includeRemoteTerminalWork: true });

				expect(getChildProcesses).toHaveBeenCalledWith(77, { reportUnknown: true });
				expect(getRemoteChildProcesses).not.toHaveBeenCalled();
			});
		});

		// F-H6-4: a confirmed quit reads the answer a stream-json turn still holds in main.
		it('returns the answer a turn still holds only when asked, and none once its result was sent', async () => {
			mockProcessManager.getAll.mockReturnValue([
				{ sessionId: 'a-ai-t1', toolType: 'claude-code', pid: 1, streamedText: 'partial' },
				{
					sessionId: 'a-ai-t2',
					toolType: 'claude-code',
					pid: 2,
					streamedText: 'whole',
					resultEmitted: true,
				},
			]);
			const handler = handlers.get('process:getActiveProcesses')!;
			const asked = await handler({}, { includeChildProcesses: false, includeUnsentAnswer: true });
			expect(asked.map((p: any) => p.unsentAnswer)).toEqual(['partial', undefined]);
			const plain = await handler({}, { includeChildProcesses: false });
			expect(plain.map((p: any) => p.unsentAnswer)).toEqual([undefined, undefined]);
		});

		it('marks a durable SSH turn a quit leaves running, only when asked and only before a Stop', async () => {
			mockProcessManager.getAll.mockReturnValue([
				{ sessionId: 'a-ai-t1', toolType: 'claude-code', pid: 1, detachDurableTurn: vi.fn() },
				{
					sessionId: 'a-ai-t2',
					toolType: 'claude-code',
					pid: 2,
					detachDurableTurn: vi.fn(),
					interrupted: true,
				},
				{ sessionId: 'a-ai-t3', toolType: 'claude-code', pid: 3 },
			]);
			const handler = handlers.get('process:getActiveProcesses')!;
			const asked = await handler({}, { includeChildProcesses: false, includeUnsentAnswer: true });
			expect(asked.map((p: any) => p.outlivesQuit)).toEqual([true, undefined, undefined]);
			const plain = await handler({}, { includeChildProcesses: false });
			expect(plain.map((p: any) => p.outlivesQuit)).toEqual([undefined, undefined, undefined]);
		});

		it('starts the durable SSH turns restored from the last run once a renderer asks, after it answers', async () => {
			// A terminal whose child lookup is slow: the answer is not built yet.
			let finishLookup!: (children: never[]) => void;
			vi.mocked(getChildProcesses).mockImplementationOnce(
				() => new Promise((resolve) => (finishLookup = resolve))
			);
			mockProcessManager.getAll.mockReturnValue([
				{ sessionId: 'agent-1-terminal-1', toolType: 'terminal', pid: 77, isTerminal: true },
			]);
			const handler = handlers.get('process:getActiveProcesses')!;
			const answer = handler({}, {});
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
			expect(mockProcessManager.startRestoredDurableTurns).not.toHaveBeenCalled();
			finishLookup([]);
			const result = await answer;
			expect(result).toEqual([expect.objectContaining({ sessionId: 'agent-1-terminal-1' })]);
			await new Promise((resolve) => setImmediate(resolve));
			expect(mockProcessManager.startRestoredDurableTurns).toHaveBeenCalledOnce();
		});

		it('reattaches queued and running Host Relay turns and stops them by real tab identity', async () => {
			writerGate.enabled = true;
			let owner: any = {
				id: 'live-relay-agent',
				toolType: 'codex',
				cwd: '/test',
				aiTabs: [],
				unifiedTabOrder: [],
			};
			const root = path.join(process.cwd(), '.maestro', 'scratch');
			fs.mkdirSync(root, { recursive: true });
			const baseDir = fs.mkdtempSync(path.join(root, 'live-relay-'));
			const release = await acquireProviderSessionWriter(
				'codex',
				'other-live-writer',
				'live-provider'
			);
			const run = vi.fn(
				(_a, _p, _s, signal: AbortSignal) =>
					new Promise<any>((resolve) => {
						signal.addEventListener(
							'abort',
							() =>
								resolve({ success: false, response: null, sessionId: null, error: 'cancelled' }),
							{ once: true }
						);
					})
			);
			const service = new RelayConversations({
				baseDir,
				receiptAnchor: fakeAnchor({ value: null }),
				getAgent: () => owner,
				updateAgent: (_id, update) => {
					owner = update(owner);
				},
				run,
			});
			const controller = new AbortController();
			const pending = service.send(
				owner.id,
				'hello',
				{ conversationId: 'thread', messageId: 'live-message', sessionId: 'live-provider' },
				controller.signal,
				undefined,
				() => {}
			);
			try {
				await vi.waitFor(() => expect(owner.aiTabs[0]?.relayConversation?.status).toBe('queued'));
				const processId = `${owner.id}-ai-${owner.aiTabs[0].id}`;
				const query = () =>
					handlers.get('process:getActiveProcesses')!({}, { includeChildProcesses: false });
				const queued = (await query()).find((entry: any) => entry.sessionId === processId);
				expect(queued).toMatchObject({
					sessionId: processId,
					pid: 0,
					isTerminal: false,
					toolType: 'codex',
				});
				release();
				await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
				const active = await query();
				const { resolveLiveAiTurns, applyLiveAiTurns } =
					await import('../../../../renderer/utils/liveTurnReattach');
				const restored = applyLiveAiTurns(
					[
						{
							...owner,
							state: 'idle',
							aiTabs: owner.aiTabs.map((tab: any) => ({ ...tab, state: 'idle' })),
						},
					],
					resolveLiveAiTurns(active)
				);
				expect(restored[0].state).toBe('busy');
				expect(restored[0].aiTabs[0].state).toBe('busy');
				mockProcessManager.getAll.mockReturnValueOnce([{ ...queued, pid: 321 }]);
				expect((await query()).filter((entry: any) => entry.sessionId === processId)).toHaveLength(
					1
				);
				expect(await handlers.get('process:interrupt')!({}, processId)).toBe(true);
				await pending;
				expect((await query()).find((entry: any) => entry.sessionId === processId)).toBeUndefined();
			} finally {
				release();
				controller.abort();
				await pending.catch(() => {});
				fs.rmSync(baseDir, { recursive: true, force: true });
			}
		});

		it('should return list of running processes', async () => {
			const mockProcesses = [
				{
					sessionId: 'session-1',
					toolType: 'claude-code',
					pid: 1234,
					cwd: '/project1',
					isTerminal: false,
					isBatchMode: false,
					startTime: 1700000000000,
					command: 'claude',
					args: ['--print'],
				},
				{
					sessionId: 'session-2',
					toolType: 'terminal',
					pid: 5678,
					cwd: '/project2',
					isTerminal: true,
					isBatchMode: false,
					startTime: 1700000001000,
					command: '/bin/zsh',
					args: [],
				},
			];

			mockProcessManager.getAll.mockReturnValue(mockProcesses);

			const handler = handlers.get('process:getActiveProcesses');
			const result = await handler!({} as any);

			expect(mockProcessManager.getAll).toHaveBeenCalled();
			expect(result).toHaveLength(2);
			expect(result[0]).toEqual({
				sessionId: 'session-1',
				toolType: 'claude-code',
				pid: 1234,
				cwd: '/project1',
				isTerminal: false,
				isBatchMode: false,
				startTime: 1700000000000,
				command: 'claude',
				args: ['--print'],
			});
		});

		it('should return empty array when no processes running', async () => {
			mockProcessManager.getAll.mockReturnValue([]);

			const handler = handlers.get('process:getActiveProcesses');
			const result = await handler!({} as any);

			expect(result).toEqual([]);
		});

		it('should skip terminal child-process inspection when requested', async () => {
			mockProcessManager.getAll.mockReturnValue([
				{
					sessionId: 'session-2-terminal',
					toolType: 'terminal',
					pid: 5678,
					cwd: '/project2',
					isTerminal: true,
					isBatchMode: false,
					startTime: 1700000001000,
					command: '/bin/zsh',
					args: [],
				},
			]);

			const handler = handlers.get('process:getActiveProcesses');
			const result = await handler!({} as any, { includeChildProcesses: false });

			expect(result).toHaveLength(1);
			expect(getChildProcesses).not.toHaveBeenCalled();
		});

		it('reports a terminal whose pid has not settled as unknown, not idle', async () => {
			// Windows ConPTY: pid stays 0 until settleTerminalPid fills it in.
			mockProcessManager.getAll.mockReturnValue([
				{
					sessionId: 'session-1-terminal',
					toolType: 'terminal',
					pid: 0,
					cwd: 'C:\\project',
					isTerminal: true,
					isBatchMode: false,
					startTime: 1700000000000,
					command: 'pwsh.exe',
					args: [],
				},
			]);

			const handler = handlers.get('process:getActiveProcesses');
			const result = await handler!({} as any, { bypassCache: true });

			expect(result[0].childProcessesUnknown).toBe(true);
			expect(result[0].childProcesses).toBeUndefined();
			expect(getChildProcesses).not.toHaveBeenCalled();
		});

		it('should add usage only when requested, and never for an SSH process', async () => {
			const base = { toolType: 'claude-code', cwd: '/p', isTerminal: false, args: [] };
			mockProcessManager.getAll.mockReturnValue([
				{ ...base, sessionId: 'local', pid: 1 },
				{ ...base, sessionId: 'remote', pid: 2, sshRemoteId: 'pve' },
			]);
			vi.mocked(sampleProcessUsage).mockResolvedValue(
				new Map([[1, { cpuPercent: 5, memoryBytes: 10 }]])
			);
			const handler = handlers.get('process:getActiveProcesses');

			await handler!({} as any);
			expect(sampleProcessUsage).not.toHaveBeenCalled();

			const result = await handler!({} as any, { includeUsage: true });
			expect(sampleProcessUsage).toHaveBeenCalledWith([1]);
			expect(result[0]).toMatchObject({ cpuPercent: 5, memoryBytes: 10 });
			expect(result[1]).not.toHaveProperty('cpuPercent');

			// The figures stay off the cached list that other callers share.
			const plain = await handler!({} as any);
			expect(plain[0]).not.toHaveProperty('cpuPercent');
		});

		it('should strip non-serializable properties from process objects', async () => {
			const mockProcesses = [
				{
					sessionId: 'session-1',
					toolType: 'claude-code',
					pid: 1234,
					cwd: '/project',
					isTerminal: false,
					isBatchMode: true,
					startTime: 1700000000000,
					command: 'claude',
					args: [],
					// These non-serializable properties should not appear in output
					ptyProcess: { some: 'pty-object' },
					childProcess: { some: 'child-object' },
					outputParser: { parse: () => {} },
				},
			];

			mockProcessManager.getAll.mockReturnValue(mockProcesses);

			const handler = handlers.get('process:getActiveProcesses');
			const result = await handler!({} as any);

			expect(result[0]).not.toHaveProperty('ptyProcess');
			expect(result[0]).not.toHaveProperty('childProcess');
			expect(result[0]).not.toHaveProperty('outputParser');
			expect(result[0]).toHaveProperty('sessionId');
			expect(result[0]).toHaveProperty('pid');
		});

		it('caches child-process scans for 1s, coalesces concurrent calls, and invalidates on spawn/kill/exit', async () => {
			vi.useFakeTimers();
			try {
				const events = bindProcessEvents();
				let resolveLookup!: (children: Array<{ pid: number; command: string }>) => void;
				vi.mocked(getChildProcesses).mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							resolveLookup = resolve;
						})
				);
				mockProcessManager.getAll.mockReturnValue([
					{
						sessionId: 'term-1',
						toolType: 'terminal',
						pid: 4242,
						cwd: '/project',
						isTerminal: true,
						isBatchMode: false,
						startTime: 100,
						command: '/bin/zsh',
						args: [],
					},
				]);

				const handler = handlers.get('process:getActiveProcesses')!;
				// Two concurrent calls share one in-flight OS child-process scan.
				const p1 = handler({} as any);
				const p2 = handler({} as any);
				expect(getChildProcesses).toHaveBeenCalledTimes(1);
				resolveLookup([{ pid: 9001, command: 'node' }]);
				const [r1, r2] = await Promise.all([p1, p2]);
				expect(r1[0].childProcesses).toEqual([{ pid: 9001, command: 'node' }]);
				expect(r2[0].childProcesses).toEqual([{ pid: 9001, command: 'node' }]);

				// Rapid follow-up within 1s hits TTL cache without re-scanning.
				await vi.advanceTimersByTimeAsync(500);
				await handler({} as any);
				expect(getChildProcesses).toHaveBeenCalledTimes(1);

				// bypassCache: true forces a fresh child-process scan within the 1s TTL window
				// and updates the cached entry with the fresh result.
				vi.mocked(getChildProcesses).mockResolvedValueOnce([{ pid: 9010, command: 'npm' }]);
				const forced = await handler({} as any, { bypassCache: true });
				expect(getChildProcesses).toHaveBeenCalledTimes(2);
				expect(forced[0].childProcesses).toEqual([{ pid: 9010, command: 'npm' }]);

				// Subsequent cached call within 1s reuses the freshly populated cache entry.
				await vi.advanceTimersByTimeAsync(200);
				const cachedAfterBypass = await handler({} as any);
				expect(getChildProcesses).toHaveBeenCalledTimes(2);
				expect(cachedAfterBypass[0].childProcesses).toEqual([{ pid: 9010, command: 'npm' }]);

				// includeChildProcesses: false uses a separate key and never scans children.
				const shallow = await handler({} as any, { includeChildProcesses: false });
				expect(shallow[0].childProcesses).toBeUndefined();
				expect(getChildProcesses).toHaveBeenCalledTimes(2);

				// After 1s TTL expires, next call re-scans child processes.
				vi.mocked(getChildProcesses).mockResolvedValueOnce([{ pid: 9002, command: 'vitest' }]);
				await vi.advanceTimersByTimeAsync(900);
				const refreshed = await handler({} as any);
				expect(getChildProcesses).toHaveBeenCalledTimes(3);
				expect(refreshed[0].childProcesses).toEqual([{ pid: 9002, command: 'vitest' }]);

				// Process exit immediately invalidates the TTL cache.
				vi.mocked(getChildProcesses).mockResolvedValueOnce([]);
				events.emit('exit', 'term-1', 0);
				const afterExit = await handler({} as any);
				expect(getChildProcesses).toHaveBeenCalledTimes(4);
				expect(afterExit[0].childProcesses).toBeUndefined();

				// process:kill immediately invalidates the TTL cache.
				vi.mocked(getChildProcesses).mockResolvedValueOnce([{ pid: 9003, command: 'rg' }]);
				mockProcessManager.get.mockReturnValue({ sessionId: 'term-1' });
				mockProcessManager.kill.mockReturnValue(true);
				await handlers.get('process:kill')!({} as any, 'term-1');
				const afterKill = await handler({} as any);
				expect(getChildProcesses).toHaveBeenCalledTimes(5);
				expect(afterKill[0].childProcesses).toEqual([{ pid: 9003, command: 'rg' }]);

				// process:spawn immediately invalidates the TTL cache.
				vi.mocked(getChildProcesses).mockResolvedValueOnce([{ pid: 9004, command: 'git' }]);
				mockAgentDetector.getAgent.mockResolvedValue({
					id: 'claude-code',
					path: '/usr/bin/claude',
					requiresPty: false,
				});
				mockProcessManager.spawn.mockReturnValue({ success: true, pid: 7777 });
				await invokeSpawn({ sessionId: 'agent-new', toolType: 'claude-code', cwd: '/project' });
				const afterSpawn = await handler({} as any);
				expect(getChildProcesses).toHaveBeenCalledTimes(6);
				expect(afterSpawn[0].childProcesses).toEqual([{ pid: 9004, command: 'git' }]);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('process:isTerminalBusy', () => {
		it.each([
			['returns false when no managed process exists for the session id', undefined, false],
			[
				'returns false when the PTY foreground process matches the shell',
				{ command: '/bin/zsh', ptyProcess: { process: 'zsh' } },
				false,
			],
			[
				'returns true when the PTY foreground process differs from the shell',
				{ command: '/bin/zsh', ptyProcess: { process: 'vim' } },
				true,
			],
			[
				'returns false when the managed process has no ptyProcess',
				{ command: '/bin/zsh', ptyProcess: undefined },
				false,
			],
		] as const)('%s', async (_label, managedProcess, expected) => {
			mockProcessManager.get.mockReturnValue(managedProcess);

			const result = await handlers.get('process:isTerminalBusy')!(
				{} as any,
				'session-1-terminal-tab-1'
			);

			expect(mockProcessManager.get).toHaveBeenCalledWith('session-1-terminal-tab-1');
			expect(result).toBe(expected);
		});
	});

	describe('process:runCommand', () => {
		it.each([
			[
				'execute command and return exit code',
				undefined,
				{ sessionId: 'session-1', command: 'ls -la', cwd: '/test/dir' },
				{ exitCode: 0 },
				['session-1', 'ls -la', '/test/dir', getDefaultShell(), {}, null],
			],
			[
				'use custom shell from settings',
				{ defaultShell: 'fish', customShellPath: '', shellEnvVars: { CUSTOM_VAR: 'value' } },
				{ sessionId: 'session-1', command: 'echo test', cwd: '/test' },
				{ exitCode: 0 },
				['session-1', 'echo test', '/test', 'fish', { CUSTOM_VAR: 'value' }, null],
			],
			[
				'use custom shell path when set',
				{ defaultShell: 'zsh', customShellPath: '/opt/custom/shell', shellEnvVars: {} },
				{ sessionId: 'session-1', command: 'pwd', cwd: '/test' },
				{ exitCode: 0 },
				['session-1', 'pwd', '/test', '/opt/custom/shell', {}, null],
			],
			[
				'return non-zero exit code on command failure',
				undefined,
				{ sessionId: 'session-1', command: 'false', cwd: '/test' },
				{ exitCode: 1 },
				['session-1', 'false', '/test', getDefaultShell(), {}, null],
			],
		] as const)('should %s', async (_label, settings, payload, resolved, expectedArgs) => {
			if (settings) setSettings(settings);
			mockProcessManager.runCommand.mockResolvedValue(resolved);

			const result = await handlers.get('process:runCommand')!({} as any, payload);

			expect(mockProcessManager.runCommand).toHaveBeenCalledWith(...expectedArgs);
			expect(result).toEqual(resolved);
		});

		it("adds the variables another computer sent for this run, over this computer's own", async () => {
			setSettings({ shellEnvVars: { A: 'settings', B: 'settings' } });
			mockProcessManager.runCommand.mockResolvedValue({ exitCode: 0 });
			holdShellRunEnv('r1', { B: 'sender' });
			const payload = { sessionId: 'session-1', command: 'env', cwd: '/test' };
			for (const runId of ['r1', 'r2']) {
				await handlers.get('process:runCommand')!({} as any, { ...payload, runId });
			}
			expect(mockProcessManager.runCommand.mock.calls.map((call) => call[4])).toEqual([
				{ A: 'settings', B: 'sender' },
				{ A: 'settings', B: 'settings' },
			]);
		});
	});

	describe('error handling', () => {
		it('should throw error when process manager is not available', async () => {
			reRegisterWith({ getProcessManager: () => null });

			await expect(handlers.get('process:write')!({} as any, 'session', 'data')).rejects.toThrow(
				'Process manager'
			);
		});

		it('should throw error when agent detector is not available for spawn', async () => {
			reRegisterWith({ getAgentDetector: () => null });

			await expect(
				invokeSpawn({
					sessionId: 'session',
					toolType: 'claude-code',
					cwd: '/test',
					command: 'claude',
					args: [],
				})
			).rejects.toThrow('Agent detector');
		});
	});

	describe('process:spawnTerminalTab', () => {
		const thisComputer = os.hostname().replace(/\.local$/i, '');
		const mockSshRemoteForTerminal = {
			id: 'remote-1',
			name: 'Dev Server',
			host: 'dev.example.com',
			port: 22,
			username: 'devuser',
			privateKeyPath: '~/.ssh/id_ed25519',
			enabled: true,
		};

		describe('owned SSH terminal exit observers', () => {
			let events: EventEmitter;
			let processes: Map<string, { pid: number; ptyProcess: { pid: number } }>;
			const sessionId = 'observer-terminal';
			const start = (remoteId = 'remote-1') =>
				handlers.get('process:spawnTerminalTab')!({} as any, {
					sessionId,
					cwd: path.join(process.cwd(), 'terminal-fixture'),
					sessionSshRemoteConfig: { enabled: true, remoteId },
				});
			beforeEach(() => {
				events = new EventEmitter();
				processes = new Map();
				vi.mocked(resolveSshPath).mockResolvedValue('ssh');
				mockSettingsStore.get.mockImplementation((key: string, fallback: unknown) =>
					key === 'sshRemotes'
						? [
								mockSshRemoteForTerminal,
								{ ...mockSshRemoteForTerminal, id: 'remote-2', host: 'other.invalid' },
							]
						: fallback
				);
				mockProcessManager.on.mockImplementation((name, fn) => events.on(name, fn));
				mockProcessManager.off.mockImplementation((name, fn) => events.off(name, fn));
				mockProcessManager.get.mockImplementation((id) => processes.get(id));
				mockProcessManager.spawn.mockImplementation((config) => {
					const existing = processes.get(config.sessionId);
					if (existing && config.reuseTerminal)
						return { success: true, pid: existing.pid, attached: true };
					const proc = { pid: 5001, ptyProcess: { pid: 5001 } };
					processes.set(config.sessionId, proc);
					return { success: true, pid: proc.pid };
				});
			});
			it.each(['path', 'spawn'] as const)(
				'detaches observers when %s resolution throws',
				async (stage) => {
					if (stage === 'path')
						vi.mocked(resolveSshPath).mockRejectedValueOnce(new Error('path unavailable'));
					else
						mockProcessManager.spawn.mockImplementationOnce(() => {
							throw new Error('spawn unavailable');
						});
					await expect(start()).rejects.toThrow('unavailable');
					expect(events.listenerCount('exit')).toBe(0);
					expect(mockNoteSshExit).not.toHaveBeenCalled();
				}
			);
			it.each([true, undefined])(
				'keeps the env configured on this computer out of the shell when asked (%s)',
				async (omitLocalEnv) => {
					const settings = mockSettingsStore.get.getMockImplementation()!;
					mockSettingsStore.get.mockImplementation((key: string, fallback: unknown) =>
						key === 'shellEnvVars' ? { MY_TOKEN: 'local' } : settings(key, fallback)
					);
					await handlers.get('process:spawnTerminalTab')!({} as any, {
						sessionId,
						cwd: '',
						sessionCustomEnvVars: { CLAUDE_CONFIG_DIR: '/srv/.claude' },
						sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
						omitLocalEnv,
					});
					expect(mockProcessManager.spawn.mock.calls[0][0].shellEnvVars).toEqual({
						...(omitLocalEnv ? {} : { MY_TOKEN: 'local' }),
						CLAUDE_CONFIG_DIR: '/srv/.claude',
					});
				}
			);
			it('detaches after an unsuccessful PTY spawn without an exit event', async () => {
				mockProcessManager.spawn.mockReturnValueOnce({ success: false, pid: 0 });
				expect(await start()).toEqual({ success: false, pid: 0 });
				expect(events.listenerCount('exit')).toBe(0);
				expect(mockNoteSshExit).not.toHaveBeenCalled();
			});
			it('detaches when the owned PTY disappears before PID settlement', async () => {
				mockProcessManager.spawn.mockImplementationOnce(() => {
					processes.set(sessionId, { pid: 0, ptyProcess: { pid: 0 } });
					setTimeout(() => processes.delete(sessionId), 0);
					return { success: true, pid: 0 };
				});
				expect(await start()).toEqual({ success: false, pid: 0 });
				expect(events.listenerCount('exit')).toBe(0);
				expect(mockNoteSshExit).not.toHaveBeenCalled();
			});
			it('reuses one observer and reports exactly one genuine own exit', async () => {
				await start();
				await start();
				await start('remote-2');
				expect(events.listenerCount('exit')).toBe(1);
				events.emit('exit', 'another-session', 255);
				expect(mockNoteSshExit).not.toHaveBeenCalled();
				processes.delete(sessionId);
				events.emit('exit', sessionId, 255);
				events.emit('exit', sessionId, 255);
				expect(mockNoteSshExit.mock.calls).toEqual([['remote-1', 255]]);
				expect(events.listenerCount('exit')).toBe(0);
			});
			it('retires the old process observer without attributing its late callback to a successor', async () => {
				await start();
				const oldExit = events.listeners('exit')[0];
				processes.delete(sessionId);
				await start('remote-2');
				expect(events.listenerCount('exit')).toBe(1);
				oldExit(sessionId, 255);
				expect(mockNoteSshExit).not.toHaveBeenCalled();
				processes.delete(sessionId);
				events.emit('exit', sessionId, 255);
				expect(mockNoteSshExit.mock.calls).toEqual([['remote-2', 255]]);
				expect(events.listenerCount('exit')).toBe(0);
			});
			it('does not bind a late path resolution to the host of an already reused terminal', async () => {
				let resolvePath!: (value: string) => void;
				vi.mocked(resolveSshPath).mockReturnValueOnce(
					new Promise<string>((resolve) => {
						resolvePath = resolve;
					})
				);
				const first = start();
				await start('remote-2');
				resolvePath('ssh');
				await first;
				expect(events.listenerCount('exit')).toBe(1);
				processes.delete(sessionId);
				events.emit('exit', sessionId, 255);
				expect(mockNoteSshExit.mock.calls).toEqual([['remote-2', 255]]);
			});
		});

		// The login and install dialogs put a word before the agent id in their process ids.
		it.each(['reauth-', 'install-', ''])(
			'refuses the "%s" shell of an agent on a paired station',
			async (prefix) => {
				const session = (id: string, liftedTo?: unknown) => ({ id, name: id, liftedTo });
				setSessions([
					session('hosted-1', { peer: 'st', agentId: 'h1', at: 1, hostRemoteId: 'paired:st1' }),
					session('local-1'),
				]);
				mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 5000, success: true });
				const spawnTab = (id: string) =>
					handlers.get('process:spawnTerminalTab')!({} as any, {
						sessionId: `${prefix}${id}-terminal-x`,
						cwd: '/local/project',
					});

				await expect(spawnTab('hosted-1')).rejects.toThrow('paired Zero-SSH');
				expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();
				await expect(spawnTab('local-1')).resolves.toMatchObject({ success: true });
			}
		);

		it('should spawn local terminal when no SSH config is provided', async () => {
			mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 5000, success: true });

			const handler = handlers.get('process:spawnTerminalTab');
			const result = await handler!({} as any, {
				sessionId: 'session-1-terminal-tab-1',
				cwd: '/local/project',
			});

			expect(mockProcessManager.spawnTerminalTab).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1-terminal-tab-1',
					cwd: '/local/project',
				})
			);
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			expect(result).toEqual({ pid: 5000, success: true, computer: thisComputer });
		});

		// node-pty on Windows reports pid 0 until ConPTY connects. Returning that 0
		// made the renderer respawn the tab on every render (pid 0 = "never spawned").
		describe('when the PTY reports pid 0 at spawn (Windows ConPTY)', () => {
			const spawnArgs = { sessionId: 'session-1-terminal-tab-1', cwd: 'C:\\project' };

			it('waits for the real PID and records it on the managed process', async () => {
				const pty = { pid: 0 };
				const proc = { pid: 0, ptyProcess: pty };
				mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 0, success: true });
				mockProcessManager.get.mockReturnValue(proc);
				setTimeout(() => {
					pty.pid = 4321;
				}, 30);

				const handler = handlers.get('process:spawnTerminalTab');
				const result = await handler!({} as any, spawnArgs);

				expect(result).toEqual({ pid: 4321, success: true, computer: thisComputer });
				expect(proc.pid).toBe(4321);
				expect(mockProcessManager.kill).not.toHaveBeenCalled();
			});

			it('fails the spawn when the PTY exits before its PID arrives', async () => {
				const proc = { pid: 0, ptyProcess: { pid: 0 } };
				mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 0, success: true });
				mockProcessManager.get.mockReturnValueOnce(proc).mockReturnValue(undefined);

				const handler = handlers.get('process:spawnTerminalTab');
				const result = await handler!({} as any, spawnArgs);

				expect(result).toEqual({ pid: 0, success: false });
				expect(mockProcessManager.kill).not.toHaveBeenCalled();
			});

			it('fails the spawn and kills the PTY when no PID arrives in time', async () => {
				vi.useFakeTimers();
				try {
					const proc = { pid: 0, ptyProcess: { pid: 0 } };
					mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 0, success: true });
					mockProcessManager.get.mockReturnValue(proc);

					const handler = handlers.get('process:spawnTerminalTab');
					const pending = handler!({} as any, spawnArgs);
					await vi.advanceTimersByTimeAsync(7000);

					expect(await pending).toEqual({ pid: 0, success: false });
					expect(mockProcessManager.kill).toHaveBeenCalledWith('session-1-terminal-tab-1');
				} finally {
					vi.useRealTimers();
				}
			});
		});

		it('should merge agent-level and session-level customEnvVars into terminal env', async () => {
			mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 5010, success: true });
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { AGENT_VAR: 'from-agent', SHARED: 'agent-level' } },
			});
			mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) => {
				if (key === 'shellEnvVars') return { GLOBAL_VAR: 'from-global', SHARED: 'global-level' };
				return defaultValue;
			});

			const handler = handlers.get('process:spawnTerminalTab');
			await handler!({} as any, {
				sessionId: 'session-1-terminal-tab-1',
				cwd: '/local/project',
				toolType: 'claude-code',
				sessionCustomEnvVars: { SESSION_VAR: 'from-session', SHARED: 'session-level' },
			});

			expect(mockProcessManager.spawnTerminalTab).toHaveBeenCalledWith(
				expect.objectContaining({
					shellEnvVars: expect.objectContaining({
						GLOBAL_VAR: 'from-global',
						AGENT_VAR: 'from-agent',
						SESSION_VAR: 'from-session',
						// Session-level wins over agent-level and global
						SHARED: 'session-level',
					}),
				})
			);
		});

		// A login on a hosted agent's host once ran with this machine's CLAUDE_CONFIG_DIR, so it
		// signed in an account the host's turns never use.
		it("keeps this machine's global and agent-level env out with omitLocalEnv", async () => {
			mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 5011, success: true });
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: '/here/.claude-a' } },
			});
			mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
				key === 'shellEnvVars' ? { GLOBAL_VAR: 'from-global' } : defaultValue
			);

			await handlers.get('process:spawnTerminalTab')!({} as any, {
				sessionId: 'reauth-1-terminal-1',
				cwd: '',
				toolType: 'claude-code',
				sessionCustomEnvVars: { OWN: 'x' },
				omitLocalEnv: true,
			});

			const { shellEnvVars } = mockProcessManager.spawnTerminalTab.mock.calls[0][0];
			expect(shellEnvVars).toMatchObject({ OWN: 'x' });
			expect(shellEnvVars).not.toHaveProperty('CLAUDE_CONFIG_DIR');
			expect(shellEnvVars).not.toHaveProperty('GLOBAL_VAR');
		});

		const spawnSshTerminal = async (
			overrides: Record<string, unknown> = {},
			settings: Record<string, unknown> = { sshRemotes: [mockSshRemoteForTerminal] }
		) => {
			setSettings(settings);
			mockProcessManager.spawn.mockReturnValue({ pid: 5001, success: true });
			const result = await handlers.get('process:spawnTerminalTab')!({} as any, {
				sessionId: 'session-1-terminal-tab-1',
				cwd: '/local/project',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				...overrides,
			});
			return { result, spawnCall: mockProcessManager.spawn.mock.calls[0]?.[0] };
		};

		it('reports the remote shell pid right before exec and tags the spawn with its remote', async () => {
			const { spawnCall } = await spawnSshTerminal({
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-1',
					workingDirOverride: '/remote/project',
				},
			});

			// The connection as it was configured now, so a later edit to the remote
			// cannot send the restart check to another host.
			expect(spawnCall.terminalSshRemote).toEqual(
				expect.objectContaining({ id: 'remote-1', host: 'dev.example.com' })
			);
			expect(spawnCall.args.at(-1)).toBe(
				`cd '/remote/project' && ${REMOTE_SHELL_PID_REPORT} && exec "$SHELL" -l`
			);
		});

		it('names the computer the shell is on: the remote, or this machine', async () => {
			const { result } = await spawnSshTerminal();
			expect(result.computer).toBe('Dev Server');

			// Attached: the live terminal says where it is, not the agent's present config.
			mockProcessManager.get.mockReturnValue({
				terminalSshRemote: { ...mockSshRemoteForTerminal, name: 'Old Server' },
			});
			mockProcessManager.spawnTerminalTab.mockReturnValue({
				pid: 5002,
				success: true,
				attached: true,
			});
			const local = {
				sessionId: 'session-1-terminal-tab-2',
				cwd: '/local/project',
			};
			const attached = await handlers.get('process:spawnTerminalTab')!({} as any, local);
			expect(attached.computer).toBe('Old Server');

			mockProcessManager.get.mockReturnValue(undefined);
			mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 5003, success: true });
			const here = await handlers.get('process:spawnTerminalTab')!({} as any, local);
			expect(here.computer).toBe(thisComputer);
		});

		it('should spawn SSH session when sessionSshRemoteConfig is enabled', async () => {
			const { result, spawnCall } = await spawnSshTerminal();
			expect(spawnCall.command).toBe('ssh');
			expect(spawnCall.toolType).toBe('terminal');
			const args: string[] = spawnCall.args;
			const hostIndex = args.indexOf('devuser@dev.example.com');
			expect(hostIndex).toBeGreaterThan(0);

			let lastOptionIndex = -1;
			for (const value of [
				'StrictHostKeyChecking=accept-new',
				'ConnectTimeout=10',
				'ClearAllForwardings=yes',
			]) {
				const oIndex = args.indexOf('-o', lastOptionIndex + 1);
				expect(oIndex).toBeGreaterThan(lastOptionIndex);
				expect(oIndex).toBeLessThan(hostIndex);
				expect(args[oIndex + 1]).toBe(value);
				lastOptionIndex = oIndex + 1;
			}
			const tIndex = args.indexOf('-t');
			expect(tIndex).toBeGreaterThanOrEqual(0);
			expect(tIndex).toBeLessThan(hostIndex);
			expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();
			expect(result).toEqual({ pid: 5001, success: true, computer: 'Dev Server' });
		});

		it.each([
			['local', undefined, 42],
			['SSH', { enabled: true, remoteId: 'remote-1' }, { script: 'echo complete' }],
		])(
			'rejects a non-string one-shot command before starting a %s terminal',
			async (_, ssh, command) => {
				const handler = handlers.get('process:spawnTerminalTab')!;
				const result = await handler({} as any, {
					sessionId: 'session-1-terminal-tab-1',
					cwd: '/local/project',
					oneShotCommand: command,
					sessionSshRemoteConfig: ssh,
				});

				expect(result).toEqual({
					success: false,
					pid: 0,
					error: 'The one-shot terminal command must be a string.',
				});
				expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			}
		);

		it('refuses a one-shot launch when an SSH remote was edited under the same ID', async () => {
			const { result } = await spawnSshTerminal(
				{
					oneShotCommand: 'echo complete',
					oneShotSshBinding: canonicalJson({ remote: mockSshRemoteForTerminal }),
				},
				{ sshRemotes: [{ ...mockSshRemoteForTerminal, host: 'different.example.com' }] }
			);

			expect(result).toMatchObject({
				success: false,
				error: expect.stringContaining('destination changed'),
			});
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();
		});

		it.each(['kill', 'interrupt'] as const)(
			'cancels a pending SSH one-shot launch on process:%s',
			async (action) => {
				let resolvePath!: (path: string) => void;
				vi.mocked(resolveSshPath).mockReturnValueOnce(
					new Promise<string>((resolve) => {
						resolvePath = resolve;
					})
				);
				const sessionId = 'session-1-terminal-tab-1';
				const config = {
					sessionId,
					oneShotCommand: 'echo complete',
					oneShotSshBinding: canonicalJson({ remote: mockSshRemoteForTerminal }),
				};
				mockProcessManager.get.mockReturnValue(undefined);

				const pending = spawnSshTerminal(config);
				expect(await handlers.get(`process:${action}`)!({} as any, sessionId)).toBe(true);
				resolvePath('ssh');

				expect((await pending).result).toMatchObject({
					success: false,
					error: expect.stringContaining('cancelled'),
				});
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();

				mockProcessManager.kill.mockReturnValue(false);
				expect(await handlers.get('process:kill')!({} as any, sessionId)).toBe(false);
				expect(mockProcessManager.kill).toHaveBeenCalledWith(sessionId);
			}
		);

		it.each([
			{ useSshConfig: false, port: 22, expected: '22' },
			{ useSshConfig: true, port: 22, expected: undefined },
			{ useSshConfig: true, port: 2222, expected: '2222' },
		])('matches agent SSH port selection for %j', async ({ useSshConfig, port, expected }) => {
			const remote = { ...mockSshRemoteForTerminal, useSshConfig, port };
			const { spawnCall } = await spawnSshTerminal(
				{
					oneShotCommand: 'echo complete',
					oneShotSshBinding: canonicalJson({ remote }),
				},
				{ sshRemotes: [remote] }
			);
			const portIndex = spawnCall.args.indexOf('-p');
			if (expected === undefined) {
				expect(portIndex).toBe(-1);
			} else {
				expect(portIndex).toBeGreaterThanOrEqual(0);
				expect(spawnCall.args[portIndex + 1]).toBe(expected);
			}
		});

		it('starts a one-shot command on the SSH PTY with the complete script quoted', async () => {
			mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) =>
				key === 'sshRemotes' ? [mockSshRemoteForTerminal] : defaultValue
			);
			mockProcessManager.spawn.mockReturnValue({ pid: 5001, success: true });
			const command = "read -rs -p 'Fixture prompt: ' answer\nprintf 'complete\\n'";

			const handler = handlers.get('process:spawnTerminalTab')!;
			await handler({} as any, {
				sessionId: 'session-1-terminal-tab-1',
				cwd: '/local/project',
				oneShotCommand: command,
				oneShotSshBinding: canonicalJson({
					remote: mockSshRemoteForTerminal,
					cwd: '/remote/project',
				}),
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-1',
					workingDirOverride: '/remote/project',
				},
			});

			const { args, oneShotCommand } = mockProcessManager.spawn.mock.calls[0][0];
			expect(oneShotCommand).toBe(command);
			expect(args).toContain('-t');
			expect(args.at(-1)).toBe(
				'cd ' +
					"'/remote/project'" +
					` && ${REMOTE_SHELL_PID_REPORT}` +
					' && exec "$SHELL" -l -i -c ' +
					"'read -rs -p '\\''Fixture prompt: '\\'' answer\nprintf '\\''complete\\n'\\'''"
			);
			expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();
		});

		it('reports the SSH terminal exit to the reachability tracker, once, for its own session', async () => {
			mockProcessManager.get.mockReturnValue({ pid: 5001, ptyProcess: { pid: 5001 } });
			await spawnSshTerminal();

			expect(mockProcessManager.on).toHaveBeenCalledWith('exit', expect.any(Function));
			const onExit = mockProcessManager.on.mock.calls[0][1] as (id: string, code: number) => void;
			onExit('some-other-session', 255);
			expect(mockNoteSshExit).not.toHaveBeenCalled();
			onExit('session-1-terminal-tab-1', 255);
			expect(mockNoteSshExit).toHaveBeenCalledWith(mockSshRemoteForTerminal.id, 255);
			expect(mockProcessManager.off).toHaveBeenCalledWith('exit', onExit);
		});

		it.each([
			[
				'add remote cd command when workingDirOverride is set',
				'/remote/project',
				"cd '/remote/project'",
				true,
			],
			[
				'shell-escape workingDirOverride to prevent injection',
				'/tmp/$(whoami)',
				"cd '/tmp/$(whoami)'",
				false,
			],
			[
				'expand tilde in workingDirOverride for remote shell',
				'~/project',
				'cd "$HOME/project"',
				false,
			],
			['handle bare tilde workingDirOverride', '~', 'cd "$HOME"', false],
		] as const)('should %s', async (_label, workingDirOverride, expectedCd, checkFullSshArgs) => {
			const { spawnCall } = await spawnSshTerminal({
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1', workingDirOverride },
			});
			const lastArg = spawnCall.args[spawnCall.args.length - 1];
			expect(lastArg).toContain(expectedCd);
			expect(lastArg).toContain(checkFullSshArgs ? 'exec "$SHELL" -l' : 'exec "$SHELL"');
			if (checkFullSshArgs) {
				expect(spawnCall.command).toBe('ssh');
				const tIndex = spawnCall.args.indexOf('-t');
				const hostIndex = spawnCall.args.indexOf('devuser@dev.example.com');
				expect(tIndex).toBeGreaterThanOrEqual(0);
				expect(tIndex).toBeLessThan(hostIndex);
				expect(spawnCall.args).toContain('StrictHostKeyChecking=accept-new');
				expect(spawnCall.args).toContain('ConnectTimeout=10');
			}
		});

		it.each([
			[
				'include port flag for non-default SSH port',
				{ ...mockSshRemoteForTerminal, port: 2222 },
				'-p',
				'2222',
			],
			[
				'include identity file flag when privateKeyPath is set',
				mockSshRemoteForTerminal,
				'-i',
				'~/.ssh/id_ed25519',
			],
		] as const)('should %s', async (_label, remoteConfig, flag, expectedValue) => {
			const { spawnCall } = await spawnSshTerminal({}, { sshRemotes: [remoteConfig] });
			const flagIndex = spawnCall.args.indexOf(flag);
			const hostIndex = spawnCall.args.indexOf('devuser@dev.example.com');
			const tIndex = spawnCall.args.indexOf('-t');
			expect(flagIndex).toBeGreaterThanOrEqual(0);
			expect(spawnCall.args[flagIndex + 1]).toBe(expectedValue);
			expect(flagIndex).toBeLessThan(hostIndex);
			expect(tIndex).toBeGreaterThanOrEqual(0);
			expect(tIndex).toBeLessThan(hostIndex);
		});

		it('should return failure when SSH is enabled but remote config not found', async () => {
			const { result } = await spawnSshTerminal(
				{ sessionSshRemoteConfig: { enabled: true, remoteId: 'nonexistent-remote' } },
				{ sshRemotes: [] }
			);

			expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			expect(result).toEqual({ success: false, pid: 0 });
		});

		it('should spawn local terminal when SSH config is present but disabled', async () => {
			mockProcessManager.spawnTerminalTab.mockReturnValue({ pid: 5005, success: true });
			await spawnSshTerminal({
				sessionSshRemoteConfig: { enabled: false, remoteId: 'remote-1' },
			});

			expect(mockProcessManager.spawnTerminalTab).toHaveBeenCalled();
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
		});

		it('should export merged env vars in the remote command for SSH terminals', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { AGENT_VAR: 'from-agent' } },
			});
			const { spawnCall } = await spawnSshTerminal(
				{
					toolType: 'claude-code',
					sessionCustomEnvVars: { SESSION_VAR: 'from-session' },
					sessionSshRemoteConfig: {
						enabled: true,
						remoteId: 'remote-1',
						workingDirOverride: '/remote/project',
					},
				},
				{ sshRemotes: [mockSshRemoteForTerminal], shellEnvVars: { GLOBAL_VAR: 'from-global' } }
			);
			const lastArg = spawnCall.args[spawnCall.args.length - 1];
			expect(lastArg).toContain("export GLOBAL_VAR='from-global'");
			expect(lastArg).toContain("export AGENT_VAR='from-agent'");
			expect(lastArg).toContain("export SESSION_VAR='from-session'");
			expect(lastArg).toContain("cd '/remote/project'");
			expect(lastArg).toContain('exec "$SHELL" -l');
		});

		it('should export env vars even without workingDirOverride for SSH terminals', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { MY_VAR: 'my-value' } },
			});
			const { spawnCall } = await spawnSshTerminal(
				{ toolType: 'claude-code' },
				{ sshRemotes: [mockSshRemoteForTerminal], shellEnvVars: {} }
			);
			const lastArg = spawnCall.args[spawnCall.args.length - 1];
			expect(lastArg).toContain("export MY_VAR='my-value'");
			expect(lastArg).toContain('exec "$SHELL"');
		});

		it('should shell-escape env var values in SSH terminal remote command', async () => {
			const { spawnCall } = await spawnSshTerminal(
				{},
				{
					sshRemotes: [mockSshRemoteForTerminal],
					shellEnvVars: { TRICKY: "val'ue with spaces" },
				}
			);
			const lastArg = spawnCall.args[spawnCall.args.length - 1];
			expect(lastArg).toContain('export TRICKY=');
			expect(lastArg).not.toContain("val'ue");
		});

		it('should skip env vars with invalid names in SSH terminal remote command', async () => {
			const { spawnCall } = await spawnSshTerminal(
				{},
				{
					sshRemotes: [mockSshRemoteForTerminal],
					shellEnvVars: { VALID_VAR: 'ok', '123BAD': 'skip', 'ALSO VALID NOT': 'skip' },
				}
			);
			const lastArg = spawnCall.args[spawnCall.args.length - 1];
			expect(lastArg).toContain("export VALID_VAR='ok'");
			expect(lastArg).not.toContain('123BAD');
			expect(lastArg).not.toContain('ALSO VALID NOT');
		});
	});

	describe('SSH remote execution (session-level only)', () => {
		const mockSshRemote = DEFAULT_SSH_REMOTE;
		const claudeStreamAgent = {
			id: 'claude-code',
			name: 'Claude Code',
			binaryName: 'claude',
			requiresPty: false,
			capabilities: { supportsStreamJsonInput: true },
		};
		const codexSshAgent = {
			id: 'codex',
			name: 'Codex',
			binaryName: 'codex',
			path: '/opt/homebrew/bin/codex',
			requiresPty: false,
			capabilities: { supportsStreamJsonInput: false },
		};

		const spawnSsh = (
			agent: Record<string, unknown> | null,
			config: Record<string, unknown>,
			settings: Record<string, unknown> = { sshRemotes: [mockSshRemote] }
		) => {
			setSettings(settings);
			return spawnAndCapture(agent, {
				cwd: '/home/devuser/project',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				...config,
			});
		};

		it.each([
			['no session SSH config is provided', undefined],
			['session SSH is explicitly disabled', { enabled: false, remoteId: null }],
		] as const)('should run locally when %s', async (_label, sessionSshRemoteConfig) => {
			await spawnSsh(
				{ id: 'claude-code', name: 'Claude Code', requiresPty: false },
				{
					toolType: 'claude-code',
					cwd: '/local/project',
					command: 'claude',
					args: ['--print', '--verbose'],
					sessionSshRemoteConfig,
				}
			);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					command: 'claude',
					args: expect.arrayContaining(['--print', '--verbose']),
				})
			);
		});

		it('should use session-level SSH remote config when provided', async () => {
			await spawnSsh(
				{ ...claudeStreamAgent, requiresPty: true },
				{ toolType: 'claude-code', cwd: '/local/project', command: 'claude', args: ['--print'] }
			);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					command: 'ssh',
					args: expect.arrayContaining(['devuser@dev.example.com', '/bin/bash']),
					requiresPty: false,
					sshStdinScript: expect.stringContaining('claude'),
				})
			);
		});

		it('should not use SSH for terminal sessions even with session config', async () => {
			await spawnSsh(
				{ id: 'terminal', requiresPty: true },
				{ toolType: 'terminal', cwd: '/local/project', command: '/bin/zsh' },
				{ sshRemotes: [mockSshRemote], defaultShell: 'zsh' }
			);

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ command: '/bin/zsh', requiresPty: true })
			);
			expect(mockProcessManager.spawn).not.toHaveBeenCalledWith(
				expect.objectContaining({ command: 'ssh' })
			);
		});

		it('should pass custom env vars to SSH remote command', async () => {
			vi.mocked(applyAgentConfigOverrides).mockReturnValue({
				args: ['--print'],
				modelSource: 'default',
				customArgsSource: 'none',
				customEnvSource: 'session',
				effectiveCustomEnvVars: { CUSTOM_API_KEY: 'secret123' },
			});

			const spawnCall = await spawnSsh(claudeStreamAgent, {
				toolType: 'claude-code',
				cwd: '/local/project',
				command: 'claude',
				args: ['--print'],
				sessionCustomEnvVars: { CUSTOM_API_KEY: 'secret123' },
			});

			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ command: 'ssh', customEnvVars: undefined })
			);
			expect(spawnCall.sshStdinScript).toContain('CUSTOM_API_KEY=');
			expect(spawnCall.sshStdinScript).not.toContain('ELECTRON_RUN_AS_NODE');
		});

		it.each([
			[
				'SSH is on but its remote is not configured',
				{ id: 'claude-code', requiresPty: true },
				{ toolType: 'claude-code', cwd: '/local/project', command: 'claude', args: ['--print'] },
				() => [],
				'"remote-1" no longer exists',
			],
			[
				'the configured SSH remote is disabled',
				{ id: 'codex', requiresPty: false },
				{ toolType: 'codex', cwd: '/home/remoteuser/remote-project', command: 'codex', args: [] },
				() => [{ ...mockSshRemote, enabled: false }],
				'is disabled',
			],
		] as const)(
			'refuses to spawn when %s',
			async (_label, agent, config, getRemotes, expectedMsg) => {
				mockAgentDetector.getAgent.mockResolvedValue(agent);
				setSettings({ sshRemotes: getRemotes() });

				const result = await invokeSpawn({
					sessionId: 'session-1',
					...config,
					sessionSshRemoteConfig: { enabled: true, remoteId: mockSshRemote.id },
				});

				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(result).toMatchObject({ success: false, pid: 0 });
				expect(mainWindowSend()).toHaveBeenCalledWith(
					'process:stderr',
					'session-1',
					expect.stringContaining(expectedMsg)
				);
			}
		);

		it('refuses to spawn when the SSH remote is removed after the launch plan resolved it', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'codex', requiresPty: false });
			let sshRemoteReads = 0;
			mockSettingsStore.get.mockImplementation((key, defaultValue) => {
				if (key === 'sshRemotes') return sshRemoteReads++ === 0 ? [mockSshRemote] : [];
				return defaultValue;
			});

			const result = await invokeSpawn({
				sessionId: 'session-1',
				toolType: 'codex',
				cwd: '/home/remoteuser/remote-project',
				command: 'codex',
				args: [],
				prompt: 'secret prompt',
				sessionSshRemoteConfig: { enabled: true, remoteId: mockSshRemote.id },
			});

			expect(sshRemoteReads).toBeGreaterThan(1);
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			expect(result).toMatchObject({ success: false, pid: 0 });
			expect(mainWindowSend()).toHaveBeenCalledWith(
				'process:stderr',
				'session-1',
				expect.stringContaining(`configured remote "${mockSshRemote.id}" could not be resolved`)
			);
		});

		it('should use local home directory as cwd when spawning SSH (fixes ENOENT for remote-only paths)', async () => {
			const spawnCall = await spawnSsh(claudeStreamAgent, {
				toolType: 'claude-code',
				cwd: '/home/remoteuser/remote-project',
				command: 'claude',
				args: ['--print'],
			});

			expect(spawnCall.command).toBe('ssh');
			expect(spawnCall.cwd).not.toBe('/home/remoteuser/remote-project');
			expect(spawnCall.sshStdinScript).toContain('/home/remoteuser/remote-project');
		});

		it('should use agent binaryName for SSH remote instead of local path (fixes Codex/Claude remote path issue)', async () => {
			const spawnCall = await spawnSsh(codexSshAgent, {
				toolType: 'codex',
				command: '/opt/homebrew/bin/codex',
				args: ['exec', '--json'],
			});

			expect(spawnCall.command).toBe('ssh');
			expect(spawnCall.sshStdinScript).toContain('codex');
			expect(spawnCall.sshStdinScript).not.toContain('/opt/homebrew/bin/codex');
			expect(spawnCall.extraPathDirs).toBeUndefined();
		});

		it.each([
			[
				'inject the detected agent parent dir as extraPathDirs for local (non-SSH) spawns',
				'/Users/me/opt/node/bin/codex',
				'/Users/me/opt/node/bin/codex',
				undefined,
				['/Users/me/opt/node/bin'],
			],
			[
				'prefer sessionCustomPath over agent.path when deriving extraPathDirs (local)',
				'/opt/homebrew/bin/codex',
				'/opt/homebrew/bin/codex',
				'/Users/me/opt/node/bin/codex',
				['/Users/me/opt/node/bin'],
			],
			[
				'not inject extraPathDirs when the spawn binary path is not absolute',
				'codex',
				'codex',
				undefined,
				undefined,
			],
		] as const)(
			'should %s',
			async (_label, agentPath, command, sessionCustomPath, expectedExtraPathDirs) => {
				const spawnCall = await spawnAndCapture(
					{ ...codexSshAgent, path: agentPath },
					{
						toolType: 'codex',
						cwd: '/home/devuser/project',
						command,
						args: ['exec'],
						...(sessionCustomPath ? { sessionCustomPath } : {}),
					}
				);

				expect(spawnCall.extraPathDirs).toEqual(expectedExtraPathDirs);
			}
		);

		it('should use sessionCustomPath for SSH remote when user specifies a custom path', async () => {
			const spawnCall = await spawnSsh(codexSshAgent, {
				toolType: 'codex',
				command: '/opt/homebrew/bin/codex',
				args: ['exec', '--json'],
				sessionCustomPath: '/usr/local/bin/codex',
			});

			expect(spawnCall.command).toBe('ssh');
			expect(spawnCall.sshStdinScript).toContain('/usr/local/bin/codex');
			expect(spawnCall.sshStdinScript).not.toContain('/opt/homebrew/bin/codex');
			expect(checkCustomPath).not.toHaveBeenCalled();
		});

		it('should pass images via stream-json stdin for SSH with stream-json agents (regression: images dropped over SSH)', async () => {
			await spawnSsh(claudeStreamAgent, {
				sessionId: 'session-ssh-images',
				toolType: 'claude-code',
				command: 'claude',
				args: ['--print', '--verbose', '--output-format', 'stream-json'],
				prompt: 'describe this image',
				images: ['data:image/png;base64,iVBORw0KGgo=='],
			});

			const sshCallArgs = vi.mocked(buildSshCommandWithStdin).mock.calls[0][1];
			expect(sshCallArgs.stdinInput).toContain('"type":"user"');
			expect(sshCallArgs.stdinInput).toContain('"type":"image"');
			expect(sshCallArgs.stdinInput).toContain('iVBORw0KGgo==');
			expect(sshCallArgs.args).toContain('--input-format');
			expect(sshCallArgs.args).toContain('stream-json');
		});

		it('should pass images and imageArgs to SSH builder for file-based agents (regression: images dropped over SSH)', async () => {
			const mockImageArgs = (filePath: string) => ['-i', filePath];
			const testImages = ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,BBBB'];
			await spawnSsh(
				{ ...codexSshAgent, imageArgs: mockImageArgs },
				{
					sessionId: 'session-ssh-codex-images',
					toolType: 'codex',
					command: '/opt/homebrew/bin/codex',
					args: ['exec', '--json'],
					prompt: 'describe these screenshots',
					images: testImages,
				}
			);

			const sshCallArgs = vi.mocked(buildSshCommandWithStdin).mock.calls[0][1];
			expect(sshCallArgs.images).toEqual(testImages);
			expect(sshCallArgs.imageArgs).toBe(mockImageArgs);
			expect(sshCallArgs.stdinInput).toBe('describe these screenshots');
		});

		it('should not pass images to SSH builder when agent uses stream-json (images go in stdinInput instead)', async () => {
			await spawnSsh(
				{ ...claudeStreamAgent, imageArgs: undefined },
				{
					sessionId: 'session-ssh-no-double-images',
					toolType: 'claude-code',
					command: 'claude',
					args: ['--print'],
					prompt: 'test',
					images: ['data:image/png;base64,TEST=='],
				}
			);

			const sshCallArgs = vi.mocked(buildSshCommandWithStdin).mock.calls[0][1];
			expect(sshCallArgs.images).toBeUndefined();
			expect(sshCallArgs.imageArgs).toBeUndefined();
		});

		it('should not modify stdinInput when no images are present over SSH', async () => {
			await spawnSsh(claudeStreamAgent, {
				sessionId: 'session-ssh-no-images',
				toolType: 'claude-code',
				command: 'claude',
				args: ['--print'],
				prompt: 'just a text prompt',
			});

			const sshCallArgs = vi.mocked(buildSshCommandWithStdin).mock.calls[0][1];
			expect(sshCallArgs.stdinInput).toBe('just a text prompt');
			expect(sshCallArgs.args).not.toContain('--input-format');
			expect(sshCallArgs.images).toBeUndefined();
			expect(sshCallArgs.imageArgs).toBeUndefined();
		});

		it('should merge globalShellEnvVars with effectiveCustomEnvVars when passing to SSH handler', async () => {
			vi.mocked(applyAgentConfigOverrides).mockReturnValue({
				args: ['--print'],
				modelSource: 'default',
				customArgsSource: 'none',
				customEnvSource: 'session',
				effectiveCustomEnvVars: {
					SESSION_API_KEY: 'session-key-placeholder',
					DEBUG_MODE: 'debug_override_from_session',
				},
			});

			const spawnCall = await spawnSsh(
				claudeStreamAgent,
				{
					sessionId: 'session-with-globals',
					toolType: 'claude-code',
					command: 'claude',
					args: ['--print'],
					prompt: 'Hello from SSH',
					sessionCustomEnvVars: {
						SESSION_API_KEY: 'session-key-placeholder',
						DEBUG_MODE: 'debug_override_from_session',
					},
				},
				{
					sshRemotes: [mockSshRemote],
					shellEnvVars: {
						GLOBAL_KEY_PLACEHOLDER: 'global_value_1',
						PROXY_URL_PLACEHOLDER: 'proxy_value_default',
						DEBUG_MODE: 'global_debug_setting',
					},
				}
			);

			const buildSshCalls = vi.mocked(buildSshCommandWithStdin).mock.calls;
			expect(buildSshCalls.length).toBeGreaterThan(0);
			const remoteOptions = buildSshCalls[buildSshCalls.length - 1][1];
			expect(remoteOptions.env).toEqual(
				expect.objectContaining({
					GLOBAL_KEY_PLACEHOLDER: 'global_value_1',
					PROXY_URL_PLACEHOLDER: 'proxy_value_default',
					DEBUG_MODE: 'debug_override_from_session',
					SESSION_API_KEY: 'session-key-placeholder',
				})
			);
			expect(spawnCall.sshStdinScript).toContain('GLOBAL_KEY_PLACEHOLDER=');
			expect(spawnCall.sshStdinScript).toContain('PROXY_URL_PLACEHOLDER=');
			expect(spawnCall.sshStdinScript).toMatch(/export DEBUG_MODE=.*debug_override_from_session/);
			expect(spawnCall.sshStdinScript).toMatch(/export SESSION_API_KEY=.*session-key-placeholder/);
		});

		it('should fall back to config.command when agent.binaryName is not available', async () => {
			const spawnCall = await spawnSsh(null, {
				toolType: 'unknown-agent',
				command: 'custom-agent',
				args: ['--help'],
			});

			expect(spawnCall.command).toBe('ssh');
			expect(spawnCall.sshStdinScript).toContain('custom-agent');
		});

		it('routes process:ssh-remote through the injected safeSend dep (web-desktop bridge)', async () => {
			const safeSendSpy = vi.fn();
			const windowSendSpy = attachWindowSendSpy(safeSendSpy);

			await spawnAndCapture(
				{ id: 'claude-code', name: 'Claude Code', requiresPty: false },
				{ toolType: 'claude-code', cwd: '/local/project', command: 'claude', args: ['--print'] },
				4321
			);

			const sshCalls = safeSendSpy.mock.calls.filter((c) => c[0] === 'process:ssh-remote');
			expect(sshCalls).toHaveLength(1);
			expect(sshCalls[0][1]).toBe('session-1');
			expect(sshCalls[0][2]).toBeNull();
			expect(windowSendSpy.mock.calls.filter((c) => c[0] === 'process:ssh-remote')).toHaveLength(0);
		});
	});

	describe('appendSystemPrompt delivery', () => {
		const mockSshRemote = { ...DEFAULT_SSH_REMOTE, remoteEnv: {} };
		const claudeSysPromptAgent = {
			id: 'claude-code',
			name: 'Claude Code',
			binaryName: 'claude',
			requiresPty: true,
			path: '/usr/local/bin/claude',
			capabilities: {
				supportsAppendSystemPrompt: true,
				supportsStreamJsonInput: true,
				supportsResume: true,
			},
			resumeArgs: (sessionId: string) => ['--resume', sessionId],
		};
		const codexNoSysPromptAgent = {
			id: 'codex',
			name: 'Codex',
			requiresPty: false,
			path: '/usr/local/bin/codex',
			capabilities: { supportsAppendSystemPrompt: false },
		};
		const copilotNoSysPromptAgent = {
			id: 'copilot-cli',
			name: 'Copilot-CLI',
			requiresPty: true,
			path: '/usr/local/bin/copilot',
			capabilities: { supportsAppendSystemPrompt: false, supportsResume: true },
			resumeArgs: (sessionId: string) => [`--resume=${sessionId}`],
		};

		it('should deliver system prompt in a file for supported agents (local)', async () => {
			const spawnCall = await spawnAndCapture(claudeSysPromptAgent, {
				toolType: 'claude-code',
				cwd: '/home/user/project',
				command: 'claude',
				args: ['--print'],
				prompt: 'Hello world',
				appendSystemPrompt: 'You are Maestro system prompt content',
			});

			const idx = spawnCall.args.indexOf('--append-system-prompt-file');
			expect(idx).toBeGreaterThan(-1);
			expect(spawnCall.args[idx + 1]).toContain('maestro-sysprompt-session-1');
			expect(spawnCall.args.join(' ')).not.toContain('You are Maestro system prompt content');
			expect(spawnCall.prompt).toBe('Hello world');
			expect(spawnCall.prompt).not.toContain('Maestro system prompt');
		});

		it('should embed system prompt in user message for unsupported agents (local)', async () => {
			const spawnCall = await spawnAndCapture(codexNoSysPromptAgent, {
				toolType: 'codex',
				cwd: '/home/user/project',
				command: 'codex',
				prompt: 'Fix the bug',
				appendSystemPrompt: 'You are Maestro system prompt content',
			});

			expect(spawnCall.args).not.toContain('--append-system-prompt');
			expect(spawnCall.prompt).toContain('You are Maestro system prompt content');
			expect(spawnCall.prompt).toContain('Fix the bug');
			expect(spawnCall.prompt).toContain('# User Request');
		});

		it('should use system prompt as sole content when no user prompt for unsupported agents', async () => {
			const spawnCall = await spawnAndCapture(codexNoSysPromptAgent, {
				toolType: 'codex',
				cwd: '/home/user/project',
				command: 'codex',
				prompt: '',
				appendSystemPrompt: 'You are Maestro system prompt content',
			});

			expect(spawnCall.prompt).toBe('You are Maestro system prompt content');
		});

		it('should include --append-system-prompt in SSH remote args via finalArgs', async () => {
			setSettings({ sshRemotes: [mockSshRemote] });
			const spawnCall = await spawnAndCapture(claudeSysPromptAgent, {
				toolType: 'claude-code',
				cwd: '/home/devuser/project',
				command: 'claude',
				args: ['--print'],
				prompt: 'Hello via SSH',
				appendSystemPrompt: 'Maestro SSH system prompt',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			});

			expect(spawnCall.command).toBe('ssh');
			expect(spawnCall.sshStdinScript).toContain('--append-system-prompt');
			expect(spawnCall.sshStdinScript).toContain('Maestro SSH system prompt');
			expect(spawnCall.sshStdinScript).toContain('Hello via SSH');
		});

		it('names the shared project memory in every local turn of a switched agent', async () => {
			const memoryDirectory = path.resolve('/account/projects/-project/memory');
			const withAgent = (toolType: string) =>
				setSessions([{ id: 'session-1', toolType, projectKnowledge: { memoryDirectory } }]);
			const turn = {
				toolType: 'codex',
				cwd: '/home/user/project',
				command: 'codex',
				prompt: 'Follow-up question',
			};
			withAgent('codex');
			const resumed = await spawnAndCapture(codexNoSysPromptAgent, {
				...turn,
				agentSessionId: 'prior-session-uuid',
			});
			expect(resumed.prompt).toContain(memoryDirectory);
			expect(resumed.prompt).toContain('Follow-up question');
			// A turn on another provider is a utility turn, not the agent's own.
			withAgent('claude-code');
			mockProcessManager.spawn.mockClear();
			const utility = await spawnAndCapture(codexNoSysPromptAgent, turn);
			expect(utility.prompt).toBe('Follow-up question');
		});

		it('names the shared project memory in an SSH turn once the host confirms the folder', async () => {
			setSettings({ sshRemotes: [mockSshRemote] });
			const memoryDirectory = '/home/devuser/.claude/projects/-project/memory';
			setSessions([
				{
					id: 'session-1',
					toolType: 'codex',
					projectKnowledge: {
						remoteHost: projectKnowledgeHost(mockSshRemote as SshRemoteConfig),
						memoryDirectory,
					},
				},
			]);
			const realpath = vi.fn(async (file: string) => file);
			setMaestroLibSshTranslationFs(
				() => ({ paths: path.posix, realpath }) as unknown as TranslationFs
			);
			const turn = {
				toolType: 'codex',
				cwd: '/home/devuser/project',
				command: 'codex',
				prompt: 'Follow-up question',
				agentSessionId: 'prior-session-uuid',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			};
			try {
				const named = await spawnAndCapture(codexNoSysPromptAgent, turn);
				expect(named.sshStdinScript).toContain(memoryDirectory);
				expect(named.sshStdinScript).toContain('Follow-up question');
				expect(named.args.join(' ')).not.toContain(memoryDirectory);
				// The folder was replaced by a link on the host, so the turn runs without it.
				realpath.mockImplementation(async (file) =>
					file.replace(memoryDirectory, '/home/devuser/elsewhere')
				);
				mockProcessManager.spawn.mockClear();
				const redirected = await spawnAndCapture(codexNoSysPromptAgent, turn);
				expect(redirected.sshStdinScript).not.toContain(memoryDirectory);
				expect(redirected.sshStdinScript).toContain('Follow-up question');
			} finally {
				setMaestroLibSshTranslationFs(undefined);
			}
		});

		it('should embed system prompt in SSH stdin for unsupported agents', async () => {
			setSettings({ sshRemotes: [mockSshRemote] });
			const spawnCall = await spawnAndCapture(
				{
					id: 'opencode',
					name: 'OpenCode',
					requiresPty: false,
					binaryName: 'opencode',
					capabilities: { supportsAppendSystemPrompt: false },
				},
				{
					toolType: 'opencode',
					cwd: '/home/devuser/project',
					command: 'opencode',
					prompt: 'Fix the bug remotely',
					appendSystemPrompt: 'Maestro SSH system prompt',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				}
			);

			expect(spawnCall.command).toBe('ssh');
			expect(spawnCall.sshStdinScript).not.toContain('--append-system-prompt');
			expect(spawnCall.sshStdinScript).toContain('Maestro SSH system prompt');
			expect(spawnCall.sshStdinScript).toContain('Fix the bug remotely');
			expect(spawnCall.sshStdinScript).toContain('# User Request');
		});

		it('should skip embedding system prompt on resume for unsupported agents', async () => {
			const spawnCall = await spawnAndCapture(copilotNoSysPromptAgent, {
				toolType: 'copilot-cli',
				cwd: '/home/user/project',
				command: 'copilot',
				prompt: 'Follow-up question',
				appendSystemPrompt: 'You are Maestro system prompt content',
				agentSessionId: 'prior-session-uuid',
			});

			expect(spawnCall.args).not.toContain('--append-system-prompt');
			expect(spawnCall.prompt).not.toContain('Maestro system prompt');
			expect(spawnCall.prompt).not.toContain('# User Request');
			expect(spawnCall.prompt!.replace(/^COPILOT_PREAMBLE_TEXT\n\n/, '')).toBe(
				'Follow-up question'
			);
			const { logger } = await import('../../../../main/utils/logger');
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Spawning process'),
				expect.anything(),
				expect.objectContaining({ systemPromptDelivery: 'skipped-resume' })
			);
		});

		it('should still embed system prompt on first turn (no agentSessionId) for unsupported agents', async () => {
			const spawnCall = await spawnAndCapture(copilotNoSysPromptAgent, {
				toolType: 'copilot-cli',
				cwd: '/home/user/project',
				command: 'copilot',
				prompt: 'First message',
				appendSystemPrompt: 'You are Maestro system prompt content',
			});

			expect(spawnCall.prompt).toContain('You are Maestro system prompt content');
			expect(spawnCall.prompt).toContain('First message');
			expect(spawnCall.prompt).toContain('# User Request');
		});

		it('should still send the system prompt on resume for natively-supported agents', async () => {
			const spawnCall = await spawnAndCapture(claudeSysPromptAgent, {
				toolType: 'claude-code',
				cwd: '/home/user/project',
				command: 'claude',
				args: ['--print'],
				prompt: 'Follow-up question',
				appendSystemPrompt: 'You are Maestro system prompt content',
				agentSessionId: 'prior-session-uuid',
			});

			expect(spawnCall.args).toContain('--append-system-prompt-file');
			expect(spawnCall.prompt).toBe('Follow-up question');
		});

		it('should not add --append-system-prompt when appendSystemPrompt is not provided', async () => {
			const spawnCall = await spawnAndCapture(claudeSysPromptAgent, {
				toolType: 'claude-code',
				cwd: '/home/user/project',
				command: 'claude',
				args: ['--print'],
				prompt: 'Hello world',
			});

			expect(spawnCall.args).not.toContain('--append-system-prompt');
			expect(spawnCall.prompt).toBe('Hello world');
		});

		describe('Windows temp prompt file (async fs/promises)', () => {
			const TEMP_FILE_RE = /maestro-sysprompt-session-1-\d+-[0-9a-f]{8}\.txt/;

			beforeEach(async () => {
				const { isWindows } = await import('../../../../shared/platformDetection');
				vi.mocked(isWindows).mockReturnValue(true);
			});

			afterEach(async () => {
				const { isWindows } = await import('../../../../shared/platformDetection');
				vi.mocked(isWindows).mockReset();
				vi.mocked(isWindows).mockImplementation(() => process.platform === 'win32');
				vi.useRealTimers();
			});

			const spawnWinPrompt = () =>
				spawnAndCapture(claudeSysPromptAgent, {
					toolType: 'claude-code',
					cwd: '/home/user/project',
					command: 'claude',
					args: ['--print'],
					prompt: 'Hello world',
					appendSystemPrompt: 'You are Maestro system prompt content',
				});

			it('lets a global shell var beat an inherited copy of the same key', async () => {
				setSettings({ shellEnvVars: { CLAUDE_CONFIG_DIR: 'C:\\global' } });
				let spawnCall!: ProcessConfig;
				await withEnvOverride('CLAUDE_CONFIG_DIR', 'C:\\inherited', async () => {
					spawnCall = await spawnWinPrompt();
				});

				expect(spawnCall.shellEnvVars).toMatchObject({ CLAUDE_CONFIG_DIR: 'C:\\global' });
				expect(spawnCall.customEnvVars?.CLAUDE_CONFIG_DIR).toBeUndefined();
				expect(spawnCall.customEnvVars?.PATH).toBeDefined();
			});

			it('writes temp file with prompt content via fs/promises', async () => {
				await spawnWinPrompt();

				expect(fsp.writeFile).toHaveBeenCalledTimes(1);
				const [tempPath, content, options] = vi.mocked(fsp.writeFile).mock.calls[0];
				expect(tempPath).toMatch(TEMP_FILE_RE);
				expect(content).toBe('You are Maestro system prompt content');
				expect(options).toEqual({ encoding: 'utf-8', mode: 0o600 });
			});

			it('schedules unlink once the temp file lifetime ends', async () => {
				vi.useFakeTimers();
				await spawnWinPrompt();

				expect(fsp.unlink).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(SYSTEM_PROMPT_TEMP_FILE_TTL_MS + 1);

				expect(fsp.unlink).toHaveBeenCalledTimes(1);
				expect(vi.mocked(fsp.unlink).mock.calls[0][0]).toMatch(TEMP_FILE_RE);
			});

			it.each([
				[
					'silences ENOENT cleanup errors (file already gone)',
					'ENOENT',
					'ENOENT: no such file',
					false,
				],
				[
					'captures non-ENOENT cleanup errors via Sentry',
					'EACCES',
					'EACCES: permission denied',
					true,
				],
			] as const)('%s', async (_label, code, message, shouldCapture) => {
				vi.useFakeTimers();
				const { captureException } = await import('../../../../main/utils/sentry');
				const err: NodeJS.ErrnoException = Object.assign(new Error(message), { code });
				vi.mocked(fsp.unlink).mockRejectedValueOnce(err);

				await spawnWinPrompt();
				vi.mocked(captureException).mockClear();
				await vi.advanceTimersByTimeAsync(SYSTEM_PROMPT_TEMP_FILE_TTL_MS + 1);
				await Promise.resolve();

				expect(fsp.unlink).toHaveBeenCalledTimes(1);
				if (shouldCapture) {
					expect(captureException).toHaveBeenCalledTimes(1);
					expect(vi.mocked(captureException).mock.calls[0]).toEqual([
						err,
						expect.objectContaining({
							context: 'systemPromptTempFile cleanup (safety)',
							file: expect.stringMatching(TEMP_FILE_RE),
						}),
					]);
				} else {
					expect(captureException).not.toHaveBeenCalled();
				}
			});
		});
	});

	describe('copilot-preamble injection', () => {
		const copilotAgent = {
			id: 'copilot-cli',
			name: 'Copilot-CLI',
			requiresPty: true,
			path: '/usr/local/bin/copilot',
			capabilities: { supportsAppendSystemPrompt: false, supportsResume: true },
			resumeArgs: (sessionId: string) => [`--resume=${sessionId}`],
		};
		const claudeAgent = {
			id: 'claude-code',
			name: 'Claude Code',
			requiresPty: true,
			path: '/usr/local/bin/claude',
			capabilities: { supportsAppendSystemPrompt: true, supportsStreamJsonInput: true },
		};
		const spawnCopilot = (extra: Record<string, unknown> = {}) =>
			spawnAndCapture(copilotAgent, {
				toolType: 'copilot-cli',
				cwd: '/home/user/project',
				command: 'copilot',
				...extra,
			});

		it('prepends copilot-preamble on every Copilot-CLI batch turn, including resume', async () => {
			const spawnCall = await spawnCopilot({
				prompt: 'Refactor the parser.',
				agentSessionId: 'prior-session-uuid',
			});

			expect(spawnCall.prompt).toContain('COPILOT_PREAMBLE_TEXT');
			expect(spawnCall.prompt).toContain('Refactor the parser.');
			expect(spawnCall.prompt!.indexOf('COPILOT_PREAMBLE_TEXT')).toBeLessThan(
				spawnCall.prompt!.indexOf('Refactor the parser.')
			);
		});

		it('does not inject the preamble for non-Copilot agents', async () => {
			const spawnCall = await spawnAndCapture(claudeAgent, {
				toolType: 'claude-code',
				cwd: '/home/user/project',
				command: 'claude',
				args: ['--print'],
				prompt: 'Hello world',
			});

			expect(spawnCall.prompt).toBe('Hello world');
			expect(spawnCall.prompt).not.toContain('COPILOT_PREAMBLE_TEXT');
		});

		it('skips injection when the preamble customization is empty', async () => {
			const promptManager = await import('../../../../main/prompt-manager');
			vi.mocked(promptManager.getPrompt).mockReturnValueOnce('   ');

			const spawnCall = await spawnCopilot({ prompt: 'Do the thing.' });
			expect(spawnCall.prompt).toBe('Do the thing.');
		});

		it('skips injection when there is no user prompt', async () => {
			const spawnCall = await spawnCopilot();
			expect(spawnCall.prompt).toBeFalsy();
		});

		it('preserves appendSystemPrompt fallback when both are present', async () => {
			const spawnCall = await spawnCopilot({
				prompt: 'Do work.',
				appendSystemPrompt: 'You are Maestro system prompt content',
			});

			expect(spawnCall.prompt).toContain('COPILOT_PREAMBLE_TEXT');
			expect(spawnCall.prompt).toContain('You are Maestro system prompt content');
			expect(spawnCall.prompt).toContain('Do work.');
		});
	});

	describe('prompt delivery (argv vs stdin)', () => {
		const setHostWindows = async (value: boolean) => {
			const { isWindows } = await import('../../../../shared/platformDetection');
			vi.mocked(isWindows).mockReturnValue(value);
		};

		afterEach(async () => {
			const { isWindows } = await import('../../../../shared/platformDetection');
			vi.mocked(isWindows).mockReset();
			vi.mocked(isWindows).mockImplementation(() => process.platform === 'win32');
		});

		const stdinCapableAgent = {
			id: 'claude-code',
			name: 'Claude Code',
			path: '/usr/local/bin/claude',
			capabilities: { supportsStreamJsonInput: true, supportsPromptViaStdin: true },
		};
		const positionalOnlyAgent = {
			id: 'omp',
			name: 'Oh My Pi',
			path: '/home/user/.bun/bin/omp',
			capabilities: { supportsStreamJsonInput: false, supportsPromptViaStdin: false },
		};

		it.each([
			[
				'ignores a caller asking for stdin delivery on a non-Windows host',
				false,
				positionalOnlyAgent,
				{ toolType: 'omp', command: 'omp', sendPromptViaStdinRaw: true },
				undefined,
				{ sendPromptViaStdin: false, sendPromptViaStdinRaw: false, checkPrompt: true },
			],
			[
				'keeps the prompt in argv on Windows for agents that never read stdin',
				true,
				positionalOnlyAgent,
				{ toolType: 'omp', command: 'omp' },
				undefined,
				{ sendPromptViaStdin: false, sendPromptViaStdinRaw: false, checkPrompt: false },
			],
			[
				'enables raw stdin delivery on a Windows host even when the caller did not ask',
				true,
				stdinCapableAgent,
				{ toolType: 'claude-code', command: 'claude', sendPromptViaStdinRaw: false },
				undefined,
				{ sendPromptViaStdin: false, sendPromptViaStdinRaw: true, checkPrompt: false },
			],
			[
				'uses stream-json stdin on Windows when images accompany the prompt',
				true,
				stdinCapableAgent,
				{ toolType: 'claude-code', command: 'claude', images: ['/tmp/shot.png'] },
				undefined,
				{ sendPromptViaStdin: true, sendPromptViaStdinRaw: false, checkPrompt: false },
			],
			[
				'leaves stdin delivery off for SSH sessions (the SSH script owns stdin)',
				true,
				stdinCapableAgent,
				{
					toolType: 'claude-code',
					command: 'claude',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				},
				{ sshRemotes: [DEFAULT_SSH_REMOTE] },
				{ sendPromptViaStdin: false, sendPromptViaStdinRaw: false, checkPrompt: false },
			],
		] as const)('%s', async (_label, isWin, agent, config, settings, expected) => {
			await setHostWindows(isWin);
			if (settings) setSettings(settings);

			const spawnCall = await spawnAndCapture(agent, {
				cwd: '/home/user/project',
				prompt: 'Hello world',
				...config,
			});

			expect(spawnCall.sendPromptViaStdin).toBe(expected.sendPromptViaStdin);
			expect(spawnCall.sendPromptViaStdinRaw).toBe(expected.sendPromptViaStdinRaw);
			if (expected.checkPrompt) expect(spawnCall.prompt).toContain('Hello world');
		});

		it('delivers an Antigravity prompt over raw stdin on a Windows host (MAESTRO-NM)', async () => {
			await setHostWindows(true);
			const { getAgentCapabilities } = await vi.importActual<
				typeof import('../../../../main/agents/capabilities')
			>('../../../../main/agents/capabilities');

			const spawnCall = await spawnAndCapture(
				{
					id: 'antigravity',
					name: 'Antigravity CLI',
					path: 'C:\\agy\\bin\\agy.exe',
					capabilities: getAgentCapabilities('antigravity'),
				},
				{
					cwd: '/home/user/project',
					prompt: 'Hello world',
					toolType: 'antigravity',
					command: 'agy',
				}
			);

			expect(spawnCall.sendPromptViaStdinRaw).toBe(true);
			expect(spawnCall.sendPromptViaStdin).toBe(false);
		});
	});

	/**
	 * A Grok launch on an SSH remote. No host here attests a remote installation
	 * identity, so the remote launch scope stays unknown and the remote is never
	 * observed (an unknown scope refuses native resume in ProcessManager). The
	 * queued selection fingerprint and the launch ownership are still checked at
	 * entry, discovery, SSH preparation and the spawn fence (spawnChecked).
	 */
	describe('Grok remote launch observation', () => {
		let remote: SshRemoteConfig;
		let globalEnv: Record<string, string>;
		let providerEnv: Record<string, string>;
		let providerConfig: Record<string, unknown>;
		let receipt: RemoteGrokLaunchIdentity;
		let duringAdmission: () => void;
		let previousOverrides: typeof applyAgentConfigOverrides | undefined;
		const launch = (
			cwd = '/remote/project',
			sessionCustomEnvVars?: Record<string, string>,
			overrides: Partial<SpawnProcessConfig> = {}
		) =>
			handlers.get('process:spawn')!(
				{},
				{
					sessionId: 'session-1-ai-tab1',
					toolType: 'grok',
					command: 'grok',
					cwd,
					args: ['--cwd', cwd],
					sessionCustomEnvVars,
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
					permissionMode: 'full',
					...overrides,
				}
			);
		const enqueueFingerprint = () =>
			fingerprintGrokSpawnSelection(
				{ providerConfig, shellEnvVars: globalEnv, sshRemote: remote },
				sha256Hex
			);

		beforeEach(() => {
			remote = {
				id: 'remote-1',
				name: 'Fixture',
				host: 'fixture.invalid',
				port: 22,
				username: 'fixture',
				privateKeyPath: '',
				enabled: true,
				remoteEnv: {},
			};
			globalEnv = {};
			providerEnv = {};
			providerConfig = { customEnvVars: providerEnv };
			duringAdmission = () => {};
			const directory = {
				canonicalPath: '/remote/project',
				kind: 'directory' as const,
				device: '1',
				inode: '2',
			};
			receipt = {
				launchCwd: { ...directory },
				processCwd: { ...directory },
				cwd: { ...directory },
				account: { ...directory, canonicalPath: '/remote/account', inode: '3' },
				inherited: { HOME: '/remote/home', GROK_HOME: '/remote/account' },
				effective: { HOME: '/remote/home', GROK_HOME: '/remote/account' },
			};
			vi.mocked(observePathRemote)
				.mockReset()
				.mockImplementation(async () => ({ success: true, data: structuredClone(receipt) }));
			mockSettingsStore.get.mockImplementation((key, fallback) =>
				key === 'sshRemotes' ? [remote] : key === 'shellEnvVars' ? globalEnv : fallback
			);
			mockAgentConfigsStore.get.mockReturnValue({ grok: providerConfig });
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'grok',
				binaryName: 'grok',
				requiresPty: false,
			});
			previousOverrides = vi.mocked(applyAgentConfigOverrides).getMockImplementation();
			vi.mocked(applyAgentConfigOverrides).mockImplementation((_agent, args) => ({
				args,
				modelSource: 'default',
				customArgsSource: 'none',
				customEnvSource: 'none',
				effectiveCustomEnvVars: undefined,
			}));
			// Exercise the handler's spawn fence; ProcessManager's own matrix lives in its own suite.
			mockProcessManager.spawnChecked.mockImplementation(
				async (
					config: ProcessConfig,
					options: NonNullable<Parameters<ProcessManager['spawnChecked']>[1]>
				) => {
					duringAdmission();
					const error = await options.beforeSpawn?.();
					if (error) return { success: false, pid: 0, error };
					options?.assertSpawnAllowed?.();
					return mockProcessManager.spawn(config);
				}
			);
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 777 });
		});

		afterEach(() => {
			if (previousOverrides)
				vi.mocked(applyAgentConfigOverrides).mockImplementation(previousOverrides);
			vi.mocked(observePathRemote).mockReset();
			expect(fsp.realpath).not.toHaveBeenCalled();
			expect(fsp.stat).not.toHaveBeenCalled();
			expect(fsp.readFile).not.toHaveBeenCalled();
			expect(fsp.writeFile).not.toHaveBeenCalled();
		});

		it.each([
			['inherited', {}, {}, {}, undefined, {}],
			['remote blank', { GROK_HOME: '' }, {}, {}, undefined, { GROK_HOME: '' }],
			[
				'global wins',
				{ GROK_HOME: '/remote' },
				{ GROK_HOME: '/global' },
				{},
				undefined,
				{ GROK_HOME: '/global' },
			],
			[
				'provider wins',
				{ GROK_HOME: '/remote' },
				{ GROK_HOME: '/global' },
				{ GROK_HOME: '/provider' },
				undefined,
				{ GROK_HOME: '/provider' },
			],
			[
				'session replaces provider',
				{},
				{},
				{ GROK_HOME: '/provider' },
				{ HOME: '/session' },
				{ HOME: '/session' },
			],
			['empty session replaces provider', {}, {}, { GROK_HOME: '/provider' }, {}, {}],
			[
				'literal tilde and HOME',
				{},
				{},
				{},
				{ GROK_HOME: '~/account', HOME: '/exported' },
				{ GROK_HOME: '~/account', HOME: '/exported' },
			],
			[
				'relative and blank HOME',
				{},
				{},
				{},
				{ GROK_HOME: '../account', HOME: '' },
				{ GROK_HOME: '../account', HOME: '' },
			],
			['whitespace remains literal', {}, {}, {}, { GROK_HOME: ' ' }, { GROK_HOME: ' ' }],
		] as const)(
			'launches with the actual %s environment and an unknown scope',
			async (_label, ssh, global, provider, session, expected) => {
				Object.assign(remote.remoteEnv!, ssh);
				Object.assign(globalEnv, global);
				Object.assign(providerEnv, provider);
				expect(await launch('relative', session)).toEqual({
					success: true,
					pid: 777,
					sshRemote: { id: 'remote-1', name: 'Fixture', host: 'fixture.invalid' },
				});
				expect(observePathRemote).not.toHaveBeenCalled();
				expect(mockProcessManager.spawnChecked).toHaveBeenCalledTimes(1);
				expect(mockProcessManager.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						command: 'ssh',
						sshRemoteId: remote.id,
						nativeSessionScope: { version: 1, state: 'unknown', reason: 'unobserved' },
					})
				);
				// The launch environment still reaches the remote shell as composed.
				for (const [key, value] of Object.entries(expected)) {
					expect(mockProcessManager.spawn.mock.lastCall![0].sshStdinScript).toContain(
						`export ${key}='${value}'`
					);
				}
			}
		);

		describe('queued selection at main entry', () => {
			it.each(['claude-code', 'antigravity'])(
				'keeps %s launches unchanged by unavailable Grok evidence',
				async (toolType) => {
					mockAgentDetector.getAgent.mockResolvedValue({ id: toolType, requiresPty: false });
					expect(
						await launch('/fixture/project', undefined, {
							toolType,
							command: toolType,
							args: [],
							sessionSshRemoteConfig: undefined,
							expectedGrokSpawnSelection: null,
						})
					).toMatchObject({ success: true, pid: 777 });
					expect(mockProcessManager.spawnChecked).not.toHaveBeenCalled();
					expect(mockProcessManager.spawn).toHaveBeenCalledTimes(1);
					expect(mockProcessManager.spawn.mock.lastCall![0]).toMatchObject({
						toolType,
						command: toolType,
					});
					expect(mockProcessManager.spawn.mock.lastCall![0]).not.toHaveProperty(
						'expectedGrokSpawnSelection'
					);
					expect(observePathRemote).not.toHaveBeenCalled();
				}
			);

			describe.each(['entry', 'discovery', 'SSH preparation'] as const)(
				'changed selection at %s',
				(boundary) => {
					it.each([
						[
							'inherited account',
							() => {
								providerEnv.GROK_HOME = '/remote/other';
							},
						],
						[
							'executable',
							() => {
								providerConfig.customPath = '/other/bin/grok';
							},
						],
						[
							'arguments',
							() => {
								providerConfig.customArgs = '--max-turns 2';
							},
						],
						[
							'global environment',
							() => {
								globalEnv.GROK_HOME = '/global/other';
							},
						],
						[
							'same-ID host',
							() => {
								remote.host = 'replacement.invalid';
							},
						],
						[
							'same-ID port',
							() => {
								remote.port = 2222;
							},
						],
						[
							'same-ID user',
							() => {
								remote.username = 'other-user';
							},
						],
						[
							'same-ID key path',
							() => {
								remote.privateKeyPath = '/fixture/other-key';
							},
						],
						[
							'same-ID SSH options',
							() => {
								remote.sshOptions = { ProxyJump: 'other.invalid' };
							},
						],
						[
							'same-ID remote environment',
							() => {
								remote.remoteEnv = { GROK_HOME: '/remote/other' };
							},
						],
						[
							'disabled remote',
							() => {
								remote.enabled = false;
							},
						],
						[
							'missing selected remote',
							() => {
								remote.id = 'removed-selected-remote';
							},
						],
					] as const)('refuses changed %s before remote effects', async (_label, mutate) => {
						// Keep the renderer's final fingerprint; never recapture the mutation.
						const expectedGrokSpawnSelection = enqueueFingerprint();
						if (boundary === 'entry') mutate();
						else if (boundary === 'discovery')
							mockAgentDetector.getAgent.mockImplementationOnce(async () => {
								mutate();
								return { id: 'grok', binaryName: 'grok', requiresPty: false };
							});
						else {
							const build = vi.mocked(buildSshCommandWithStdin).getMockImplementation()!;
							vi.mocked(buildSshCommandWithStdin).mockImplementationOnce(async (...args) => {
								const result = await build(...args);
								mutate();
								return result;
							});
						}
						expect(
							await launch('/remote/project', undefined, { expectedGrokSpawnSelection })
						).toEqual({
							success: false,
							pid: 0,
							error:
								'Queued Grok command configuration is unavailable or changed. Requeue it with the intended settings.',
						});
						expect(mockAgentDetector.getAgent).toHaveBeenCalledTimes(boundary === 'entry' ? 0 : 1);
						expect(checkCustomPath).not.toHaveBeenCalled();
						expect(observePathRemote).not.toHaveBeenCalled();
						expect(applyAgentConfigOverrides).toHaveBeenCalledTimes(
							boundary === 'SSH preparation' ? 1 : 0
						);
						expect(mockProcessManager.spawnChecked).not.toHaveBeenCalled();
						expect(mockProcessManager.spawn).not.toHaveBeenCalled();
						expect(mockSessionsStore.set).not.toHaveBeenCalled();
						// Upstream's provider-session writer gate removes its own exit and
						// session-id listeners as a pair; count only the exit listener the
						// handler registered after SSH preparation.
						const offs = mockProcessManager.off.mock.calls.map(([event]) => event);
						expect(
							offs.filter((event) => event === 'exit').length -
								offs.filter((event) => event === 'session-id').length
						).toBe(boundary === 'SSH preparation' ? 1 : 0);
						if (boundary === 'SSH preparation') {
							expect(mockProcessManager.off).toHaveBeenCalledWith('exit', expect.any(Function));
						}
					});
				}
			);

			it.each([
				null,
				undefined,
				'',
				'grok-spawn-selection-v2:' + 'a'.repeat(64),
				'grok-spawn-selection-v1:bad',
				'grok-spawn-selection-v1:' + 'g'.repeat(64),
			])('refuses missing or malformed guarded evidence %s before discovery', async (expected) => {
				expect(
					await launch('/remote/project', undefined, {
						expectedGrokSpawnSelection:
							expected as SpawnProcessConfig['expectedGrokSpawnSelection'],
					})
				).toMatchObject({
					success: false,
					pid: 0,
					error: expect.stringContaining('Queued Grok command configuration'),
				});
				expect(mockAgentDetector.getAgent).not.toHaveBeenCalled();
				expect(observePathRemote).not.toHaveBeenCalled();
				expect(mockProcessManager.spawnChecked).not.toHaveBeenCalled();
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			});

			it('admits one fresh turn with the matching fingerprint and strips it from the sink', async () => {
				providerEnv.GROK_HOME = '/remote/account';
				const expectedGrokSpawnSelection = enqueueFingerprint();
				// Frozen model/effort and display metadata are outside the projection.
				Object.assign(providerConfig, { model: 'changed-default', effort: 'low' });
				remote.name = 'Renamed fixture';
				expect(
					await launch('/remote/project', undefined, { expectedGrokSpawnSelection })
				).toMatchObject({ success: true, pid: 777 });
				expect(mockProcessManager.spawnChecked).toHaveBeenCalledTimes(1);
				expect(mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				const spawned = mockProcessManager.spawn.mock.lastCall![0];
				expect(spawned).toMatchObject({
					command: 'ssh',
					sshRemoteId: 'remote-1',
					nativeSessionScope: { version: 1, state: 'unknown', reason: 'unobserved' },
				});
				expect(spawned).not.toHaveProperty('expectedGrokSpawnSelection');
				expect(spawned.agentSessionId).toBeUndefined();
				expect(spawned.sshStdinScript).toContain("export GROK_HOME='/remote/account'");
				expect(observePathRemote).not.toHaveBeenCalled();
			});

			it('rechecks the enqueue fingerprint at the spawn fence', async () => {
				const expectedGrokSpawnSelection = enqueueFingerprint();
				duringAdmission = () => {
					providerEnv.GROK_HOME = '/remote/other';
				};
				await expect(
					launch('/remote/project', undefined, { expectedGrokSpawnSelection })
				).rejects.toThrow(
					'Queued Grok command configuration is unavailable or changed. Requeue it with the intended settings.'
				);
				expect(mockProcessManager.spawnChecked).toHaveBeenCalledTimes(1);
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(mockSessionsStore.set).not.toHaveBeenCalled();
			});
		});

		describe('retained native resume ownership', () => {
			let stored: Array<{
				id: string;
				toolType: string;
				cwd: string;
				aiTabs: Array<ProviderSwitchTab & { id: string; logs: string[] }>;
			}>;
			const resume = (
				tabId = 'tab1',
				account = '/remote/account',
				overrides: Partial<SpawnProcessConfig> = {}
			) =>
				handlers.get('process:spawn')!(
					{},
					{
						sessionId: `session-1-ai-${tabId}`,
						toolType: 'grok',
						command: 'grok',
						cwd: '/remote/project',
						args: ['--cwd', '/remote/project', '--resume', 'native-collision'],
						agentSessionId: 'native-collision',
						sessionCustomEnvVars: { GROK_HOME: account },
						sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
						permissionMode: 'full',
						...overrides,
					}
				);

			beforeEach(() => {
				stored = [
					{
						id: 'session-1',
						toolType: 'grok',
						cwd: '/remote/project',
						aiTabs: ['tab1', 'tab2'].map((id, index) => ({
							id,
							agentSessionId: 'native-collision',
							turnProvider: 'grok',
							logs: [`Retained conversation ${id}`],
							nativeSessionBinding: {
								version: 1,
								state: 'bound',
								provider: 'grok',
								nativeSessionId: 'native-collision',
								cwd: '/remote/project',
								accountRef: nativeAccountRef(
									'grok',
									index === 0 ? '/remote/account' : '/remote/other'
								),
								host: { kind: 'ssh', identity: 'remote-installation' },
							},
						})),
					},
				];
				mockSessionsStore.get.mockImplementation((key, fallback) =>
					key === 'sessions' ? stored : fallback
				);
			});

			it('forwards each rehydrated tab with its own account, native ID and retained binding', async () => {
				stored = JSON.parse(JSON.stringify(stored));
				handlers.clear();
				registerProcessHandlers(deps);
				const original = structuredClone(stored);
				for (const [index, tab] of stored[0].aiTabs.entries()) {
					const account = index === 0 ? '/remote/account' : '/remote/other';
					receipt.account.canonicalPath = account;
					receipt.inherited.GROK_HOME = receipt.effective.GROK_HOME = account;
					expect(await resume(tab.id, account)).toMatchObject({ success: true, pid: 777 });
					const spawned = mockProcessManager.spawn.mock.lastCall![0] as ProcessConfig;
					expect(spawned).toMatchObject({
						sessionId: `session-1-ai-${tab.id}`,
						agentSessionId: 'native-collision',
						sshRemoteId: 'remote-1',
						nativeSessionBinding: tab.nativeSessionBinding,
					});
					// The remote scope is unknown here, so ProcessManager refuses the
					// resume; the handler forwards the retained binding as is.
					expect(spawned.nativeSessionScope).toEqual({
						version: 1,
						state: 'unknown',
						reason: 'unobserved',
					});
					expect(spawned.sshStdinScript).toContain(`export GROK_HOME='${account}'`);
					expect(spawned.customEnvVars).toBeUndefined();
					expect(spawned.sshStdinScript).toContain("'--resume' 'native-collision'");
				}
				expect(stored).toEqual(original);
				expect(mockSessionsStore.set).not.toHaveBeenCalled();
			});

			it('retains native ownership on a matching queued resume', async () => {
				const original = structuredClone(stored);
				const expectedGrokSpawnSelection = enqueueFingerprint();
				expect(
					await resume('tab1', '/remote/account', { expectedGrokSpawnSelection })
				).toMatchObject({
					success: true,
					pid: 777,
				});
				expect(mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				const spawned = mockProcessManager.spawn.mock.lastCall![0];
				expect(spawned.nativeSessionBinding).toEqual(stored[0].aiTabs[0].nativeSessionBinding);
				expect(spawned).not.toHaveProperty('expectedGrokSpawnSelection');
				expect(stored).toEqual(original);
				expect(mockSessionsStore.set).not.toHaveBeenCalled();
			});

			it.each(['entry', 'discovery'] as const)(
				'refuses a queued resume when the inherited account changes at %s',
				async (boundary) => {
					const expectedGrokSpawnSelection = enqueueFingerprint();
					const original = structuredClone(stored);
					if (boundary === 'entry') providerEnv.GROK_HOME = '/remote/other';
					else
						mockAgentDetector.getAgent.mockImplementationOnce(async () => {
							providerEnv.GROK_HOME = '/remote/other';
							return { id: 'grok', binaryName: 'grok', requiresPty: false };
						});
					expect(
						await resume('tab1', '/remote/account', { expectedGrokSpawnSelection })
					).toMatchObject({
						success: false,
						pid: 0,
						error: expect.stringContaining('Queued Grok command configuration'),
					});
					expect(observePathRemote).not.toHaveBeenCalled();
					expect(mockProcessManager.spawnChecked).not.toHaveBeenCalled();
					expect(mockProcessManager.spawn).not.toHaveBeenCalled();
					expect(stored).toEqual(original);
					expect(mockSessionsStore.set).not.toHaveBeenCalled();
				}
			);

			it.each(['missing binding', 'different provider', 'different native ID', 'missing tab'])(
				'refuses %s without borrowing a colliding tab or erasing retained history',
				async (change) => {
					const tab = stored[0].aiTabs[0];
					if (change === 'missing binding') delete tab.nativeSessionBinding;
					if (change === 'different provider') tab.turnProvider = 'codex';
					if (change === 'different native ID') tab.agentSessionId = 'other-native';
					const original = structuredClone(stored);
					expect(await resume(change === 'missing tab' ? 'absent' : 'tab1')).toMatchObject({
						success: false,
						error: expect.stringContaining('no retained native ownership'),
					});
					expect(mockProcessManager.spawnChecked).not.toHaveBeenCalled();
					expect(mockProcessManager.spawn).not.toHaveBeenCalled();
					expect(stored).toEqual(original);
					expect(mockSessionsStore.set).not.toHaveBeenCalled();
				}
			);
		});

		it('refuses a Standard turn on an SSH remote before any probe or spawn (acp-remote-route)', async () => {
			// The ACP consent port has no remote transport.
			expect(await launch('/remote/project', undefined, { permissionMode: 'standard' })).toEqual({
				success: false,
				pid: 0,
			});
			expect(observePathRemote).not.toHaveBeenCalled();
			expect(mockProcessManager.spawnChecked).not.toHaveBeenCalled();
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			const window = deps.getMainWindow() as unknown as {
				webContents: { send: ReturnType<typeof vi.fn> };
			};
			expect(window.webContents.send).toHaveBeenCalledWith(
				'process:stderr',
				'session-1-ai-tab1',
				expect.stringMatching(
					/Standard permission mode is not available for Grok over SSH \(acp-remote-route\).*Nothing was started\./
				)
			);
		});

		it.each(['global env', 'provider env', 'remote env'])(
			'refuses %s changing at the spawn fence',
			async (change) => {
				duringAdmission = () => {
					if (change === 'global env') globalEnv.HOME = '/changed';
					else if (change === 'provider env') providerEnv.GROK_HOME = '/changed';
					else remote.remoteEnv = { ...remote.remoteEnv, HOME: '/changed' };
				};
				await expect(launch()).rejects.toThrow(
					'Grok launch ownership changed during preparation. Retry with the intended account, host and tab.'
				);
				expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			}
		);
	});

	describe('process:spawn restart admission gate', () => {
		it('refuses process:spawn while a restart is committed and allows it once cleared', async () => {
			let committed = true;
			const localDeps = {
				...deps,
				isRestartCommitted: () => committed,
			};
			handlers.clear();
			registerProcessHandlers(localDeps);
			const spawnHandler = handlers.get('process:spawn')!;

			await expect(
				spawnHandler(
					{ sender: { id: 1, isDestroyed: () => false } },
					{
						sessionId: 'session-1-ai-tab1',
						toolType: 'claude-code',
						cwd: '/project',
						command: 'claude',
						args: [],
					}
				)
			).rejects.toThrow('Maestro is restarting; new turns cannot start right now.');
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();

			committed = false;
			mockProcessManager.spawn.mockReturnValue({ success: true, pid: 123 });
			const allowed = await spawnHandler(
				{ sender: { id: 1, isDestroyed: () => false } },
				{
					sessionId: 'session-1-ai-tab1',
					toolType: 'terminal',
					cwd: '/project',
					command: '/bin/sh',
					args: [],
				}
			);
			expect(allowed).toBeDefined();
		});

		it('refuses a spawn that passed entry check when restart commits before final admission', async () => {
			let committed = false;
			mockAgentDetector.getAgent.mockImplementationOnce(async () => {
				// Restart commits while agent detection is awaiting.
				committed = true;
				return {
					id: 'claude-code',
					name: 'Claude Code',
					command: 'claude',
					args: [],
					available: true,
					path: '/usr/local/bin/claude',
				};
			});
			const localDeps = {
				...deps,
				isRestartCommitted: () => committed,
			};
			handlers.clear();
			registerProcessHandlers(localDeps);
			const spawnHandler = handlers.get('process:spawn')!;

			await expect(
				spawnHandler(
					{ sender: { id: 1, isDestroyed: () => false } },
					{
						sessionId: 'session-1-ai-tab1',
						toolType: 'claude-code',
						cwd: '/project',
						command: 'claude',
						args: [],
					}
				)
			).rejects.toThrow('Maestro is restarting; new turns cannot start right now.');
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
		});

		it('refuses process:spawnTerminalTab while a restart is committed', async () => {
			const localDeps = {
				...deps,
				isRestartCommitted: () => true,
			};
			handlers.clear();
			registerProcessHandlers(localDeps);
			const spawnTerminalTabHandler = handlers.get('process:spawnTerminalTab')!;

			await expect(
				spawnTerminalTabHandler(
					{ sender: { id: 1, isDestroyed: () => false } },
					{
						sessionId: 'session-1-term',
						cwd: '/project',
					}
				)
			).rejects.toThrow('Maestro is restarting; new turns cannot start right now.');
			expect(mockProcessManager.spawnTerminalTab).not.toHaveBeenCalled();
		});
	});
});
