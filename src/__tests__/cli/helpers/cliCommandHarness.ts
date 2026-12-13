import { afterEach, beforeEach, vi, type MockInstance } from 'vitest';
import type { Group, Playbook, SessionInfo } from '../../../shared/types';

export interface CliProcessSpies {
	consoleSpy: MockInstance;
	consoleErrorSpy: MockInstance;
	processExitSpy: MockInstance;
	getJsonOutput: <T = any>(callIndex?: number) => T;
	getLogOutput: () => string;
	getErrorOutput: () => string;
	restore: () => void;
}

export interface InstallCliProcessSpiesOptions {
	/**
	 * 'throw' (default): process.exit throws `Error('process.exit(code)')`.
	 * 'noop': process.exit returns `undefined as never`.
	 * Function: custom mockImplementation for `process.exit`.
	 * Any other string: process.exit throws `new Error(exitBehavior)`.
	 */
	exitBehavior?:
		| 'throw'
		| 'noop'
		| ((code?: string | number | null | undefined) => never)
		| (string & {});
	/** Whether to spy on console.error (default: true). */
	spyError?: boolean;
}

/**
 * Install console.log, console.error, and process.exit spies for CLI command tests.
 * Call inside beforeEach() and call `spies.restore()` in afterEach(), or use
 * `useCliProcessSpies()` to wire beforeEach/afterEach automatically.
 */
export function installCliProcessSpies(
	options: InstallCliProcessSpiesOptions = {}
): CliProcessSpies {
	const { exitBehavior = 'throw', spyError = true } = options;
	const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
	const consoleErrorSpy = spyError
		? vi.spyOn(console, 'error').mockImplementation(() => {})
		: (undefined as unknown as MockInstance);
	const processExitSpy =
		typeof exitBehavior === 'function'
			? vi.spyOn(process, 'exit').mockImplementation(exitBehavior)
			: exitBehavior === 'noop'
				? vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
				: exitBehavior === 'throw'
					? vi
							.spyOn(process, 'exit')
							.mockImplementation((code?: string | number | null | undefined) => {
								throw new Error(`process.exit(${code})`);
							})
					: vi.spyOn(process, 'exit').mockImplementation(() => {
							throw new Error(exitBehavior);
						});

	return {
		consoleSpy,
		consoleErrorSpy,
		processExitSpy,
		getJsonOutput: <T = any>(callIndex = 0): T => JSON.parse(consoleSpy.mock.calls[callIndex][0]),
		getLogOutput: () => consoleSpy.mock.calls.map((c) => c.join(' ')).join('\n'),
		getErrorOutput: () =>
			consoleErrorSpy ? consoleErrorSpy.mock.calls.map((c) => c.join(' ')).join('\n') : '',
		restore: () => {
			consoleSpy.mockRestore();
			consoleErrorSpy?.mockRestore();
			processExitSpy.mockRestore();
		},
	};
}

/**
 * Register beforeEach/afterEach hooks that install and restore CLI process spies.
 * Access the active spies via the returned object's properties inside tests.
 */
export function useCliProcessSpies(
	options: InstallCliProcessSpiesOptions = {},
	onBeforeEach?: () => void
): CliProcessSpies {
	let current!: CliProcessSpies;
	beforeEach(() => {
		vi.clearAllMocks();
		current = installCliProcessSpies(options);
		onBeforeEach?.();
	});
	afterEach(() => {
		current.restore();
	});
	return {
		get consoleSpy() {
			return current.consoleSpy;
		},
		get consoleErrorSpy() {
			return current.consoleErrorSpy;
		},
		get processExitSpy() {
			return current.processExitSpy;
		},
		getJsonOutput: <T = any>(callIndex = 0): T => current.getJsonOutput<T>(callIndex),
		getLogOutput: () => current.getLogOutput(),
		getErrorOutput: () => current.getErrorOutput(),
		restore: () => current.restore(),
	};
}

/**
 * Create a mock module object for `../../../cli/services/storage`.
 * Any override passed in replaces the default vi.fn() implementation.
 */
export function createMockCliStorage(overrides: Record<string, unknown> = {}) {
	const readSessions = vi.fn().mockReturnValue([]);
	return {
		readSessions,
		readLiveSessions: vi.fn((...args: unknown[]) => readSessions(...args)),
		readGroups: vi.fn().mockReturnValue([]),
		getSessionsByGroup: vi.fn().mockReturnValue([]),
		getSessionById: vi.fn(),
		resolveAgentId: vi.fn((id: string) => id),
		resolveGroupId: vi.fn((id: string) => id),
		readActiveAgentId: vi.fn(() => null),
		readPrimaryAgentId: vi.fn(() => null),
		readHistory: vi.fn(() => []),
		getSessionHistoryMtimeMs: vi.fn(() => null),
		readStoredAiTabs: (agentId: string) =>
			(readSessions() as Array<{ id: string; aiTabs?: unknown[] }>).find((s) => s.id === agentId)
				?.aiTabs ?? [],
		resolveStoredAiTabId: vi.fn((_agentId: string, tabId: string) => tabId),
		readAgentConfigs: vi.fn().mockReturnValue({}),
		readAgentConfig: vi.fn().mockReturnValue({}),
		readAgentConfigValue: vi.fn(),
		writeAgentConfigValue: vi.fn(),
		deleteAgentConfigValue: vi.fn(),
		readSettings: vi.fn().mockReturnValue({}),
		readSettingValue: vi.fn(),
		writeSettingValue: vi.fn(),
		writeSettingValueIn: vi.fn(),
		deleteSettingValue: vi.fn(),
		readSshRemotes: vi.fn(() => []),
		readSshRemotesForEdit: vi.fn(() => []),
		writeSshRemotes: vi.fn(),
		resolveSshRemoteId: vi.fn((id: string) => id),
		getConfigDirectory: vi.fn(() => '/mock/config'),
		getSyncDir: vi.fn(() => '/mock/sync'),
		addHistoryEntry: vi.fn(),
		writeSessions: vi.fn(),
		writeGroups: vi.fn(),
		writeSettings: vi.fn(),
		...overrides,
	};
}

export function createMockCliFormatter(overrides: Record<string, unknown> = {}) {
	return {
		formatError: vi.fn((msg: string) => `Error: ${msg}`),
		formatSuccess: vi.fn((msg: string) => `Success: ${msg}`),
		formatInfo: vi.fn((msg: string) => `Info: ${msg}`),
		formatWarning: vi.fn((msg: string) => `Warning: ${msg}`),
		...overrides,
	};
}

export function createMockCliSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		id: 'sess-1',
		name: 'Test Agent',
		toolType: 'claude-code',
		cwd: '/path/to/project',
		groupId: undefined,
		autoRunFolderPath: undefined,
		...overrides,
	};
}

export function createMockPlaybook(overrides: Partial<Playbook> = {}): Playbook {
	return {
		id: 'pb-123',
		name: 'Test Playbook',
		documents: [{ filename: 'doc1.md', resetOnCompletion: false }],
		loopEnabled: false,
		maxLoops: null,
		...overrides,
	};
}

export function createMockGroup(overrides: Partial<Group> = {}): Group {
	return {
		id: 'group-1',
		name: 'Test Group',
		emoji: '📁',
		collapsed: false,
		...overrides,
	};
}

export function mockMaestroClientWith(
	withMaestroClientFn: unknown,
	sendCommand: ReturnType<typeof vi.fn>
) {
	vi.mocked(
		withMaestroClientFn as (action: (client: unknown) => Promise<unknown>) => Promise<unknown>
	).mockImplementation(async (action) => action({ sendCommand } as never));
	return sendCommand;
}

export function mockMaestroClientReply(
	withMaestroClientFn: unknown,
	reply:
		| unknown
		| ((payload: Record<string, unknown>, responseType?: string, timeout?: number) => unknown)
) {
	const sent: Array<Record<string, unknown>> = [];
	const timeouts: Array<number | undefined> = [];
	const calls: Array<{
		message: Record<string, unknown>;
		payload: Record<string, unknown>;
		responseType?: string;
		timeoutMs?: number;
	}> = [];
	const sendCommand = vi.fn(
		async (payload: Record<string, unknown>, responseType?: string, timeout?: number) => {
			sent.push(payload);
			timeouts.push(timeout);
			calls.push({ message: payload, payload, responseType, timeoutMs: timeout });
			return typeof reply === 'function' ? reply(payload, responseType, timeout) : reply;
		}
	);
	mockMaestroClientWith(withMaestroClientFn, sendCommand);
	return {
		sendCommand,
		sent,
		timeouts,
		calls,
		getLastPayload: () => sent[sent.length - 1] ?? {},
	};
}

export function mockMaestroClientByType(
	withMaestroClientFn: unknown,
	repliesByType: Record<string, unknown>
) {
	return mockMaestroClientReply(
		withMaestroClientFn,
		(payload) => repliesByType[payload.type as string]
	);
}
