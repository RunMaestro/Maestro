/**
 * Open Quick Chat from inside Maestro: the floating window on the desktop, a
 * modal in a browser, which has no window to float. Both show the one chat the
 * desktop runs.
 */

import { useModalStore } from '../stores/modalStore';
import { isWebDesktop } from '../utils/runtimeContext';
import { openWithSoftKeyboard } from '../utils/softKeyboard';

export function openQuickChat(): void {
	if (isWebDesktop()) {
		openWithSoftKeyboard(() => useModalStore.getState().openModal('quickChat'));
		return;
	}
	void window.maestro.quickChat.window('show');
}
