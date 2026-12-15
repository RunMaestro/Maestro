/**
 * Preload API for the Curtains (`window.maestro.curtains`).
 *
 * Mirrors the `curtains:*` channels in `src/main/ipc/handlers/curtains.ts`.
 * Remote-safe: the web-desktop bridge allows them, so a browser client closes
 * and raises with every other window.
 */

import { ipcRenderer } from 'electron';
import { CURTAINS_CHANGED_CHANNEL, type CurtainsState } from '../../shared/curtains';
import { subscribeIpc } from './ipc-helpers';

export function createCurtainsApi() {
	return {
		getState: (): Promise<CurtainsState> => ipcRenderer.invoke('curtains:getState'),
		setClosed: (closed: boolean): Promise<CurtainsState> =>
			ipcRenderer.invoke('curtains:setClosed', closed),
		toggle: (): Promise<CurtainsState> => ipcRenderer.invoke('curtains:toggle'),
		/** Every change, in every window. Returns the unsubscribe. */
		onChanged: (callback: (state: CurtainsState) => void): (() => void) =>
			subscribeIpc(CURTAINS_CHANGED_CHANNEL, callback),
	};
}

export type CurtainsApi = ReturnType<typeof createCurtainsApi>;
