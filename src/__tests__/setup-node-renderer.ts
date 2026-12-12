import './setup-renderer-common';
import { afterEach, vi } from 'vitest';
import { createMockMaestro } from './setup-maestro-mock';

// Lightweight setup for pure-logic renderer tests running in Vitest's `node`
// environment (no jsdom, no React, no @testing-library/jest-dom). Provides only
// the minimal browser/Electron bridge shims (`window.maestro`, in-memory
// `localStorage`/`sessionStorage`, `EventTarget`-backed window events, and
// platform-independent shortcut formatting / Sentry mocks via setup-renderer-common)
// that renderer stores, services, and utils read without needing a DOM.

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
