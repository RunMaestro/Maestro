/**
 * What an agent's settings may ask of Pianola while it is switched off. Its own handlers are not
 * loaded then (`./pianola.ts`), but switching it on for one agent has to know the words saved for
 * that agent, and must not bring back the work it did for others before.
 */

import { ipcMain } from 'electron';
import type { PianolaInstructions } from '../../../shared/pianola/turn/instructions';

/**
 * Saved work was put on hold for a start with one agent, and nothing has replaced it yet.
 * It stays so until that start succeeds, so a start that failed can be tried again.
 */
let held = false;

export const isWorkHeld = (): boolean => held;
export function endHold(): void {
	held = false;
}

export function registerPianolaOffHandlers(isEnabled: () => boolean): void {
	ipcMain.handle('pianola:saved-instructions', async (): Promise<PianolaInstructions> => {
		const { pianolaDir } = await import('../../pianola/pianola-store-main');
		const { readInstructions } = await import('../../pianola/pianola-instructions-store');
		return readInstructions(pianolaDir());
	});

	/** Nothing is deleted: its page lists what is on hold, and starts it again. */
	ipcMain.handle('pianola:hold-saved-work', async (): Promise<void> => {
		if (isEnabled()) throw new Error('Pianola is running. Pause it on its page.');
		const { updateSupervisorTargetsAsync } = await import('../../pianola/pianola-store-main');
		await updateSupervisorTargetsAsync((targets) =>
			targets.map((target) => ({ ...target, enabled: false }))
		);
		held = true;
	});
}
