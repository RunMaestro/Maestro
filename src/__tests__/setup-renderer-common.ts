import { afterEach, vi } from 'vitest';
import { resetImeCompositionTracking } from '../renderer/utils/ime';
import { CALLER_AUTORUN_ID_ENV_VAR } from '../shared/agentDelegation';
import { toLoggableData } from '../shared/serializeError';

// A suite run from inside an Auto Run task inherits that task's run id, which
// changes what `maestro-cli dispatch` does (a new tab by default, tracked by the
// run). Tests that want it stub it themselves.
delete process.env[CALLER_AUTORUN_ID_ENV_VAR];

// The renderer Sentry SDK is never initialized in tests, so its calls are no-ops,
// but loading it costs every file that reaches a store. A test that asserts on
// Sentry calls declares its own vi.mock, which takes precedence.
vi.mock('@sentry/electron/renderer', () => ({
	captureException: vi.fn(),
	captureMessage: vi.fn(),
	init: vi.fn(),
	setTag: vi.fn(),
	setUser: vi.fn(),
}));

// Default renderer Sentry wrapper mock so renderer suites do not duplicate
// silent captureException/captureMessage stubs. Suites testing the real wrapper
// or filtering against @sentry/electron/renderer call `vi.unmock('.../renderer/utils/sentry')`.
vi.mock('../renderer/utils/sentry', () => ({
	captureException: vi.fn(),
	captureMessage: vi.fn(),
}));

// Default renderer logger mock so renderer suites do not duplicate logger stubs.
// Each level is a vi.fn() that also forwards to window.maestro?.logger?.log when
// present, preserving assertions on both `logger.*` and `window.maestro.logger.log`.
vi.mock('../renderer/utils/logger', () => ({
	logger: {
		debug: vi.fn((message: string, context?: string, data?: unknown) => {
			if (typeof window !== 'undefined') {
				window.maestro?.logger?.log?.('debug', message, context, toLoggableData(data));
			}
		}),
		info: vi.fn((message: string, context?: string, data?: unknown) => {
			if (typeof window !== 'undefined') {
				window.maestro?.logger?.log?.('info', message, context, toLoggableData(data));
			}
		}),
		warn: vi.fn((message: string, context?: string, data?: unknown) => {
			if (typeof window !== 'undefined') {
				window.maestro?.logger?.log?.('warn', message, context, toLoggableData(data));
			}
		}),
		error: vi.fn((message: string, context?: string, data?: unknown) => {
			if (typeof window !== 'undefined') {
				window.maestro?.logger?.log?.('error', message, context, toLoggableData(data));
			}
		}),
	},
	getRendererPerfMetrics: vi.fn(() => ({
		start: vi.fn(() => 0),
		end: vi.fn(() => 0),
		measure: vi.fn((_name: string, fn: () => unknown) => fn()),
		measureAsync: vi.fn((_name: string, fn: () => Promise<unknown>) => fn()),
		recordMetric: vi.fn(),
		getSummary: vi.fn(() => ({})),
		clear: vi.fn(),
	})),
}));

// Global mock for shortcutFormatter to ensure platform-independent test output.
// Without this, shortcutFormatter detects the platform via window.maestro.platform, producing
// different output on macOS vs Linux CI. This mock always uses the non-Mac format (Ctrl+, Shift+, etc.)
// so tests are deterministic regardless of where they run. Individual test files can override
// this with their own vi.mock() if they need custom behavior.
const SHORTCUT_KEY_MAP: Record<string, string> = {
	Meta: 'Ctrl',
	Alt: 'Alt',
	Shift: 'Shift',
	Control: 'Ctrl',
	Ctrl: 'Ctrl',
	ArrowUp: '↑',
	ArrowDown: '↓',
	ArrowLeft: '←',
	ArrowRight: '→',
	Backspace: 'Backspace',
	Delete: 'Delete',
	Enter: 'Enter',
	Return: 'Enter',
	Escape: 'Esc',
	Tab: 'Tab',
	Space: 'Space',
};
const mockFormatKey = (key: string): string => {
	if (SHORTCUT_KEY_MAP[key]) return SHORTCUT_KEY_MAP[key];
	if (key.length === 1) return key.toUpperCase();
	return key;
};
vi.mock('../renderer/utils/shortcutFormatter', () => ({
	formatKey: vi.fn((key: string) => mockFormatKey(key)),
	formatShortcutKeys: vi.fn((keys: string[], separator?: string) => {
		const sep = separator ?? '+';
		return keys.map(mockFormatKey).join(sep);
	}),
	formatMetaKey: vi.fn(() => 'Ctrl'),
	formatMetaKeyName: vi.fn(() => 'Ctrl'),
	formatAltKeyName: vi.fn(() => 'Alt'),
	formatEnterToSend: vi.fn((enterToSend: boolean) => (enterToSend ? 'Enter' : 'Ctrl + Enter')),
	formatEnterToSendTooltip: vi.fn((enterToSend: boolean) =>
		enterToSend ? 'Switch to Ctrl+Enter to send' : 'Switch to Enter to send'
	),
	isMacOS: vi.fn(() => false),
}));

// The IME tracker keeps the last composition at module scope. A composition one
// test simulates must not turn the next test's keyCode-229 key into IME input.
afterEach(() => {
	resetImeCompositionTracking();
});
