import { vi } from 'vitest';

// Default main-process logger mock for the `node` Vitest project so individual
// backend suites do not need to duplicate silent logger stubs. Suites that test
// the real Logger implementation call `vi.unmock('.../main/utils/logger')`, and
// suites needing custom logger behavior can override with their own `vi.mock()`.
vi.mock('../main/utils/logger', () => ({
	logger: {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		toast: vi.fn(),
		autorun: vi.fn(),
		cue: vi.fn(),
		getLogs: vi.fn(),
		clearLogs: vi.fn(),
		setLogLevel: vi.fn(),
		getLogLevel: vi.fn(),
		setMaxLogBuffer: vi.fn(),
		getMaxLogBuffer: vi.fn(),
		enableFileLogging: vi.fn(),
		disableFileLogging: vi.fn(),
		isFileLoggingEnabled: vi.fn(),
		getLogFilePath: vi.fn(),
		routeConsoleToStderr: vi.fn(),
		consoleJson: vi.fn(),
		writeStdout: vi.fn((...args: unknown[]) => console.log(...args)),
		on: vi.fn(),
		off: vi.fn(),
		emit: vi.fn(),
	},
}));

// Default main-process Sentry mock for the `node` Vitest project so backend
// suites do not need to duplicate silent Sentry stubs. Suites testing the real
// Sentry utilities call `vi.unmock('.../main/utils/sentry')`, and suites
// needing custom Sentry behavior can override with their own `vi.mock()`.
vi.mock('../main/utils/sentry', () => ({
	captureException: vi.fn().mockResolvedValue(undefined),
	captureMessage: vi.fn().mockResolvedValue(undefined),
	flushSentry: vi.fn().mockResolvedValue(true),
	addBreadcrumb: vi.fn().mockResolvedValue(undefined),
	setSentryScopeTags: vi.fn(),
	attachSentryScopeTags: vi.fn(),
	noteSentryAgentInventory: vi.fn(),
	noteSentryWorkReasons: vi.fn(),
	resetSentryScopeTagsForTests: vi.fn(),
	setScopeContext: vi.fn().mockResolvedValue(undefined),
	startMemoryMonitoring: vi.fn(),
}));
