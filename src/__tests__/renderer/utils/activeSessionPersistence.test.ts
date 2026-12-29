/**
 * Tests for activeSessionPersistence.
 *
 * Which agent a client has in front of it is per-client view state. A
 * web-desktop browser tab reloads on every refocus, and while it shared the
 * desktop's stored pointer that reload dropped the user onto the desktop's agent
 * instead of the one they had been working in (issue #1398).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	persistActiveSessionId,
	readPersistedActiveSessionId,
	takeRequestedActiveTabId,
	WEB_ACTIVE_SESSION_STORAGE_KEY,
	WEB_REQUESTED_TAB_STORAGE_KEY,
} from '../../../renderer/utils/activeSessionPersistence';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { installLocalStorageMock, installSessionStorageMock } from '../../helpers/mockLocalStorage';

vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));

const asWebDesktop = (value: boolean) => vi.mocked(isWebDesktop).mockReturnValue(value);

describe('activeSessionPersistence', () => {
	let setActiveSessionId: ReturnType<typeof vi.fn>;
	let getActiveSessionId: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		// Both tiers are mocked rather than cleared: this environment ships no
		// working Storage, so a bare `localStorage.clear()` throws and takes the
		// whole suite with it. Installing fresh mocks doubles as the per-test reset.
		installLocalStorageMock();
		installSessionStorageMock();
		asWebDesktop(false);
		setActiveSessionId = vi.fn().mockResolvedValue(undefined);
		getActiveSessionId = vi.fn().mockResolvedValue('desktop-agent');
		(window as unknown as { maestro: unknown }).maestro = {
			sessions: { setActiveSessionId, getActiveSessionId },
		};
	});

	describe('on the desktop', () => {
		it('writes the shared pointer', () => {
			persistActiveSessionId('agent-1');
			expect(setActiveSessionId).toHaveBeenCalledWith('agent-1');
			expect(localStorage.getItem(WEB_ACTIVE_SESSION_STORAGE_KEY)).toBeNull();
		});

		it('reads the shared pointer, ignoring any web-desktop leftover', async () => {
			localStorage.setItem(WEB_ACTIVE_SESSION_STORAGE_KEY, 'browser-agent');
			sessionStorage.setItem(WEB_ACTIVE_SESSION_STORAGE_KEY, 'browser-tab-agent');
			await expect(readPersistedActiveSessionId()).resolves.toBe('desktop-agent');
		});
	});

	describe('in web-desktop', () => {
		beforeEach(() => asWebDesktop(true));

		it('records its own pointer while still reporting to the shared one', () => {
			persistActiveSessionId('agent-2');
			expect(sessionStorage.getItem(WEB_ACTIVE_SESSION_STORAGE_KEY)).toBe('agent-2');
			expect(localStorage.getItem(WEB_ACTIVE_SESSION_STORAGE_KEY)).toBe('agent-2');
			// Still reported: plugin `session.activated` and the CLI's current-agent
			// answer are built on the shared value. Only the READ is per-client.
			expect(setActiveSessionId).toHaveBeenCalledWith('agent-2');
		});

		it('restores what THIS tab was on, not what another tab moved to', async () => {
			// Two tabs share an origin and therefore share localStorage, so a
			// tab-scoped answer has to win or the bleed just moves one level down.
			sessionStorage.setItem(WEB_ACTIVE_SESSION_STORAGE_KEY, 'this-tab-agent');
			localStorage.setItem(WEB_ACTIVE_SESSION_STORAGE_KEY, 'other-tab-agent');
			await expect(readPersistedActiveSessionId()).resolves.toBe('this-tab-agent');
			expect(getActiveSessionId).not.toHaveBeenCalled();
		});

		it('opens a fresh tab on the last agent used in this browser', async () => {
			localStorage.setItem(WEB_ACTIVE_SESSION_STORAGE_KEY, 'browser-agent');
			await expect(readPersistedActiveSessionId()).resolves.toBe('browser-agent');
			expect(getActiveSessionId).not.toHaveBeenCalled();
		});

		it('falls back to the desktop pointer on a first visit', async () => {
			await expect(readPersistedActiveSessionId()).resolves.toBe('desktop-agent');
		});

		it('falls back when browser Storage refuses reads', async () => {
			const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
				throw new DOMException('SecurityError');
			});
			try {
				await expect(readPersistedActiveSessionId()).resolves.toBe('desktop-agent');
			} finally {
				blocked.mockRestore();
			}
		});

		it('survives a Storage that refuses the write', () => {
			// Safari private mode throws on every setItem, and a full quota throws
			// anywhere. Losing the pointer is acceptable; throwing out of the store
			// action that set the active agent is not.
			const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
				throw new DOMException('QuotaExceededError');
			});
			try {
				expect(() => persistActiveSessionId('agent-3')).not.toThrow();
				expect(setActiveSessionId).toHaveBeenCalledWith('agent-3');
			} finally {
				blocked.mockRestore();
			}
		});
	});

	describe('the tab a deep link asks for (issue #2506)', () => {
		it('answers once and clears both storages', () => {
			asWebDesktop(true);
			sessionStorage.setItem(WEB_REQUESTED_TAB_STORAGE_KEY, 'own-tab');
			localStorage.setItem(WEB_REQUESTED_TAB_STORAGE_KEY, 'browser-tab');
			expect(takeRequestedActiveTabId()).toBe('own-tab');
			expect(takeRequestedActiveTabId()).toBe('');
		});

		it('is ignored on the desktop', () => {
			localStorage.setItem(WEB_REQUESTED_TAB_STORAGE_KEY, 'browser-tab');
			expect(takeRequestedActiveTabId()).toBe('');
		});

		it('answers nothing when browser Storage refuses reads', () => {
			asWebDesktop(true);
			// The installed mocks carry their own getItem, so Storage.prototype is
			// never reached; block the two installed reads directly.
			const blockedSession = vi.mocked(sessionStorage.getItem).mockImplementation(() => {
				throw new DOMException('SecurityError');
			});
			const blockedLocal = vi.mocked(localStorage.getItem).mockImplementation(() => {
				throw new DOMException('SecurityError');
			});
			expect(takeRequestedActiveTabId()).toBe('');
			expect(blockedSession).toHaveBeenCalledWith(WEB_REQUESTED_TAB_STORAGE_KEY);
			expect(blockedLocal).toHaveBeenCalledWith(WEB_REQUESTED_TAB_STORAGE_KEY);
		});
	});

	it('returns an empty id when there is no bridge at all', async () => {
		(window as unknown as { maestro: unknown }).maestro = {};
		await expect(readPersistedActiveSessionId()).resolves.toBe('');
	});
});
