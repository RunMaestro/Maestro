/**
 * Open the command palette from something the user tapped or clicked.
 *
 * A button must come through here instead of calling `openModal('quickAction')`:
 * on a touch device the palette's search field gets the keyboard only when the
 * tap itself asks for it (see `openWithSoftKeyboard`).
 */

import { useModalStore, type QuickActionModalData } from '../stores/modalStore';
import { openWithSoftKeyboard } from '../utils/softKeyboard';

export function openCommandPalette(
	initialMode: NonNullable<QuickActionModalData['initialMode']> = 'main'
): void {
	openWithSoftKeyboard(() => useModalStore.getState().openModal('quickAction', { initialMode }));
}
