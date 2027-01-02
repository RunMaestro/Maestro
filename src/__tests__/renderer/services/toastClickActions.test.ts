/**
 * Tests for renderer/services/toastClickActions.ts: the copy and reveal
 * actions a toast button runs.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dispatchToastClickAction } from '../../../renderer/services/toastClickActions';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useCenterFlashStore, dismissCenterFlash } from '../../../renderer/stores/centerFlashStore';

describe('dispatchToastClickAction: copy and reveal buttons', () => {
	beforeEach(() => {
		useNotificationStore.setState({ toasts: [] });
		dismissCenterFlash();
	});

	it('copy-text copies the text and shows the Copied flash', async () => {
		const copyTextToClipboard = vi.fn().mockResolvedValue(undefined);
		(window as any).maestro = {
			...(window as any).maestro,
			shell: { ...(window as any).maestro?.shell, copyTextToClipboard },
		};

		expect(dispatchToastClickAction({ kind: 'copy-text', text: '/Desktop/p.zip' })).toBe(true);

		await vi.waitFor(() =>
			expect(useCenterFlashStore.getState().active).toMatchObject({
				message: 'Copied to Clipboard',
				detail: '/Desktop/p.zip',
			})
		);
		expect(copyTextToClipboard).toHaveBeenCalledWith('/Desktop/p.zip');
	});

	it('reveal-path shows the file in the OS file manager', () => {
		const showItemInFolder = vi.fn().mockResolvedValue(undefined);
		(window as any).maestro = { ...(window as any).maestro, shell: { showItemInFolder } };

		expect(dispatchToastClickAction({ kind: 'reveal-path', path: '/Desktop/p.zip' })).toBe(true);

		expect(showItemInFolder).toHaveBeenCalledWith('/Desktop/p.zip');
	});

	it('open-sketch does nothing, and says nothing, once Sketch Book is off', () => {
		const { encoreFeatures } = useSettingsStore.getState();
		useSettingsStore.setState({ encoreFeatures: { ...encoreFeatures, sketchBook: false } });

		expect(dispatchToastClickAction({ kind: 'open-sketch', sessionId: 's1', sketchId: 'k1' })).toBe(
			false
		);
		expect(useNotificationStore.getState().toasts).toEqual([]);
	});
});
