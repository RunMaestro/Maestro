import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({ isWeb: true, storage: new Map<string, string>() }));
vi.mock('../../../renderer/utils/runtimeContext', () => ({ isWebDesktop: () => client.isWeb }));
vi.mock('../../../renderer/utils/safeLocalStorage', () => ({
	safeSessionStorage: () => ({ getItem: (key: string) => client.storage.get(key) ?? null }),
	writeStorageValue: (_storage: unknown, key: string, value: string) =>
		client.storage.set(key, value),
}));

import {
	getClientBrowserViewport,
	keepClientBrowserViewport,
} from '../../../renderer/utils/clientBrowserViewport';

describe('the viewport preset of a browser client', () => {
	beforeEach(() => {
		client.isWeb = true;
		client.storage.clear();
	});

	it('follows the saved preset until the client picks, then keeps its own pick per tab', () => {
		expect(getClientBrowserViewport({ id: 'a' })).toBe('fit');
		expect(getClientBrowserViewport({ id: 'a', viewportPreset: 'desktop' })).toBe('desktop');
		keepClientBrowserViewport('a', 'fit');
		expect(getClientBrowserViewport({ id: 'a', viewportPreset: 'desktop' })).toBe('fit');
		expect(getClientBrowserViewport({ id: 'b', viewportPreset: 'desktop' })).toBe('desktop');
	});

	it('is the saved preset in the desktop app', () => {
		keepClientBrowserViewport('a', 'phone');
		client.isWeb = false;
		expect(getClientBrowserViewport({ id: 'a', viewportPreset: 'laptop' })).toBe('laptop');
	});
});
