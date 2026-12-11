import '@testing-library/jest-dom';
import { afterEach, vi } from 'vitest';
import React from 'react';
import { clearCachedResources } from '../renderer/hooks/utils/useCachedResource';
import { CALLER_AUTORUN_ID_ENV_VAR } from '../shared/agentDelegation';
import { createMockMaestro } from './setup-maestro-mock';

// A suite run from inside an Auto Run task inherits that task's run id, which
// changes what `maestro-cli dispatch` does (a new tab by default, tracked by the
// run). Tests that want it stub it themselves.
delete process.env[CALLER_AUTORUN_ID_ENV_VAR];

// Create a mock icon component factory
const createMockIcon = (name: string) => {
	const defaultTestId = `${name
		.toLowerCase()
		.replace(/([A-Z])/g, '-$1')
		.toLowerCase()
		.replace(/^-/, '')}-icon`;
	const MockIcon = function (props: Record<string, unknown>) {
		const { 'data-testid': dataTestId, ...rest } = props;
		return React.createElement('svg', {
			...rest,
			'data-testid': dataTestId ?? defaultTestId,
		});
	};
	MockIcon.displayName = name;
	return MockIcon;
};

// Global mock for lucide-react using Proxy to auto-generate mock icons
// This ensures any icon import works without explicitly listing every icon
vi.mock('lucide-react', () => {
	const iconCache = new Map<string, ReturnType<typeof createMockIcon>>();

	return new Proxy(
		{},
		{
			get(_target, prop: string) {
				// Ignore internal properties
				if (
					prop === '__esModule' ||
					prop === 'default' ||
					prop === 'then' ||
					typeof prop === 'symbol'
				) {
					return undefined;
				}

				// Return cached icon or create new one
				if (!iconCache.has(prop)) {
					iconCache.set(prop, createMockIcon(prop));
				}
				return iconCache.get(prop);
			},
			has(_target, prop: string) {
				if (
					prop === '__esModule' ||
					prop === 'default' ||
					prop === 'then' ||
					typeof prop === 'symbol'
				) {
					return false;
				}
				return true;
			},
			getOwnPropertyDescriptor(_target, prop: string) {
				if (
					prop === '__esModule' ||
					prop === 'default' ||
					prop === 'then' ||
					typeof prop === 'symbol'
				) {
					return undefined;
				}
				return {
					configurable: true,
					enumerable: true,
					writable: false,
					value: this.get?.(_target, prop),
				};
			},
		}
	);
});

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

// PrismCodeBlock lazy-loads PrismHighlightedCodeImpl (react-syntax-highlighter +
// refractor/all, ~190 grammar modules). Without a lightweight stub in jsdom tests,
// rendering any code block synchronously kicks off an unawaited background transform
// of refractor/all that can block the worker event loop for >1s on Windows CI and
// starve subsequent tests' waitFor() timers. Individual tests that want the real
// implementation can call vi.unmock() or declare their own vi.mock().
vi.mock('../renderer/components/Markdown/components/PrismHighlightedCodeImpl', () => ({
	PrismHighlightedCodeImpl: ({
		code,
		sourceLine,
	}: {
		code: string;
		sourceLine?: string | number;
	}) =>
		React.createElement(
			'div',
			{
				className: 'relative',
				...(sourceLine !== undefined ? { 'data-source-line': sourceLine } : null),
			},
			React.createElement('pre', { translate: 'no' }, React.createElement('code', null, code))
		),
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

// Set browser APIs from the JSDOM environment.
// Only mock if window exists (jsdom environment)
if (typeof window !== 'undefined') {
	// Node 25 exposes native Web Storage globals; each DOM suite must use its own storage.
	const jsdomWindow = (globalThis as typeof globalThis & { jsdom: { window: Window } }).jsdom
		.window;
	for (const name of ['localStorage', 'sessionStorage'] as const) {
		Object.defineProperty(window, name, {
			configurable: true,
			writable: true,
			value: jsdomWindow[name],
		});
	}

	Object.defineProperty(window, 'matchMedia', {
		writable: true,
		value: vi.fn().mockImplementation((query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
	});
}

// Mock ResizeObserver using a proper class-like constructor
// Simulates a 1000px width by default which ensures all responsive UI elements are visible
class MockResizeObserver {
	callback: ResizeObserverCallback;
	private timers = new Map<ReturnType<typeof setTimeout>, Element>();
	constructor(callback: ResizeObserverCallback) {
		this.callback = callback;
	}
	observe = vi.fn((target: Element) => {
		// Immediately call callback with a reasonable width to simulate layout
		// This ensures responsive breakpoints work correctly in tests
		const entry: ResizeObserverEntry = {
			target,
			contentRect: {
				width: 1000,
				height: 500,
				top: 0,
				left: 0,
				bottom: 500,
				right: 1000,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			},
			borderBoxSize: [{ blockSize: 500, inlineSize: 1000 }],
			contentBoxSize: [{ blockSize: 500, inlineSize: 1000 }],
			devicePixelContentBoxSize: [{ blockSize: 500, inlineSize: 1000 }],
		};
		// Use setTimeout to simulate async behavior like the real ResizeObserver
		const timer = setTimeout(() => {
			this.timers.delete(timer);
			this.callback([entry], this as unknown as ResizeObserver);
		}, 0);
		this.timers.set(timer, target);
	});
	unobserve = vi.fn((target: Element) => {
		for (const [timer, observed] of this.timers) {
			if (observed === target) {
				clearTimeout(timer);
				this.timers.delete(timer);
			}
		}
	});
	disconnect = vi.fn(() => {
		for (const timer of this.timers.keys()) {
			clearTimeout(timer);
		}
		this.timers.clear();
	});
}
// Only set browser globals if window exists (jsdom environment)
if (typeof window !== 'undefined') {
	global.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

	// Mock offsetWidth to return reasonable values for responsive breakpoint tests
	// This ensures components that check element dimensions work correctly in jsdom
	Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
		configurable: true,
		get() {
			return 1000; // Default to wide enough for all responsive features to show
		},
	});

	// Mock IntersectionObserver as a proper class so `new IntersectionObserver(...)`
	// works for components that construct one (e.g. JumpToMessageTopButton).
	// vi.fn().mockImplementation(arrow) is not callable as a constructor here.
	class MockIntersectionObserver {
		constructor(_cb: IntersectionObserverCallback, _opts?: IntersectionObserverInit) {}
		observe = vi.fn();
		unobserve = vi.fn();
		disconnect = vi.fn();
		takeRecords = vi.fn(() => []);
		root = null;
		rootMargin = '';
		thresholds: ReadonlyArray<number> = [];
	}
	global.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

	// Mock Element.prototype.scrollTo - needed for components that use scrollTo
	Element.prototype.scrollTo = vi.fn();

	// Mock Element.prototype.scrollIntoView - needed for components that scroll elements into view
	Element.prototype.scrollIntoView = vi.fn();
}

// Mock window.maestro API (Electron IPC bridge)
const mockMaestro = createMockMaestro();

// Only mock window.maestro if window exists (jsdom environment)
if (typeof window !== 'undefined') {
	Object.defineProperty(window, 'maestro', {
		writable: true,
		value: mockMaestro,
	});
}

// `useCachedResource` keeps results at module scope so a remounted surface
// renders instantly. Within one test file that would hand one test's fetched
// data to the next, so every test starts from an empty cache.
afterEach(() => {
	clearCachedResources();
});
