import { vi } from 'vitest';
import { CALLER_AUTORUN_ID_ENV_VAR } from '../shared/agentDelegation';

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
