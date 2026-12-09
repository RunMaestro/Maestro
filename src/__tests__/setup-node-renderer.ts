import { afterEach, vi } from 'vitest';
import { CALLER_AUTORUN_ID_ENV_VAR } from '../shared/agentDelegation';
import { createMockMaestro } from './setup-maestro-mock';

// Lightweight setup for pure-logic renderer tests running in Vitest's `node`
// environment (no jsdom, no React, no @testing-library/jest-dom). Provides only
// the minimal browser/Electron bridge shims (`window.maestro`, in-memory
// `localStorage`/`sessionStorage`, `EventTarget`-backed window events, and
// platform-independent shortcut formatting / Sentry mocks) that renderer stores,
// services, and utils read without needing a DOM.
delete process.env[CALLER_AUTORUN_ID_ENV_VAR];

vi.mock('@sentry/electron/renderer', () => ({
	captureException: vi.fn(),
	captureMessage: vi.fn(),
	init: vi.fn(),
	setTag: vi.fn(),
	setUser: vi.fn(),
}));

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

class MemoryStorage implements Storage {
	private store = new Map<string, string>();
	get length(): number {
		return this.store.size;
	}
	clear(): void {
		this.store.clear();
	}
	getItem(key: string): string | null {
		const k = String(key);
		return this.store.has(k) ? (this.store.get(k) ?? null) : null;
	}
	key(index: number): string | null {
		return [...this.store.keys()][index] ?? null;
	}
	removeItem(key: string): void {
		this.store.delete(String(key));
	}
	setItem(key: string, value: string): void {
		this.store.set(String(key), String(value));
	}
}

if (typeof (globalThis as Record<string, unknown>).window === 'undefined') {
	let events = new EventTarget();
	const localStorage = new MemoryStorage();
	const sessionStorage = new MemoryStorage();
	const mockMaestro = createMockMaestro();

	if (typeof globalThis.requestAnimationFrame === 'undefined') {
		Object.defineProperty(globalThis, 'requestAnimationFrame', {
			configurable: true,
			writable: true,
			value: (cb: FrameRequestCallback) =>
				setTimeout(() => cb(performance.now()), 0) as unknown as number,
		});
	}
	if (typeof globalThis.cancelAnimationFrame === 'undefined') {
		Object.defineProperty(globalThis, 'cancelAnimationFrame', {
			configurable: true,
			writable: true,
			value: (id: number) => clearTimeout(id),
		});
	}

	const win = {
		maestro: mockMaestro,
		localStorage,
		sessionStorage,
		addEventListener: (...args: Parameters<EventTarget['addEventListener']>) =>
			events.addEventListener(...args),
		removeEventListener: (...args: Parameters<EventTarget['removeEventListener']>) =>
			events.removeEventListener(...args),
		dispatchEvent: (event: Event) => events.dispatchEvent(event),
		setTimeout: ((...args: Parameters<typeof globalThis.setTimeout>) =>
			globalThis.setTimeout(...args)) as typeof globalThis.setTimeout,
		clearTimeout: (id?: Parameters<typeof globalThis.clearTimeout>[0]) =>
			globalThis.clearTimeout(id),
		setInterval: ((...args: Parameters<typeof globalThis.setInterval>) =>
			globalThis.setInterval(...args)) as typeof globalThis.setInterval,
		clearInterval: (id?: Parameters<typeof globalThis.clearInterval>[0]) =>
			globalThis.clearInterval(id),
		requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.requestAnimationFrame(cb),
		cancelAnimationFrame: (id: number) => globalThis.cancelAnimationFrame(id),
		matchMedia: vi.fn().mockImplementation((query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
		location: {
			href: 'http://localhost/',
			origin: 'http://localhost',
			protocol: 'http:',
			host: 'localhost',
			hostname: 'localhost',
			port: '',
			pathname: '/',
			search: '',
			hash: '',
		},
	};

	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		writable: true,
		value: win,
	});
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		writable: true,
		value: localStorage,
	});
	Object.defineProperty(globalThis, 'sessionStorage', {
		configurable: true,
		writable: true,
		value: sessionStorage,
	});

	afterEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		events = new EventTarget();
	});
}
