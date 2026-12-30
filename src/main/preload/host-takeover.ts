/**
 * Preload of the hand-over window (`src/main/host-takeover/`): the view to draw, and the few
 * actions its buttons take. The page never sees the main preload.
 */

import { contextBridge, ipcRenderer } from 'electron';
import type { TakeoverAction, TakeoverView } from '../../shared/hostTakeover';

contextBridge.exposeInMainWorld('hostTakeover', {
	load: () => ipcRenderer.invoke('host-takeover:load'),
	act: (action: TakeoverAction) => ipcRenderer.invoke('host-takeover:act', action),
	fit: (height: number) => ipcRenderer.invoke('host-takeover:fit', height),
	onView: (listener: (view: TakeoverView) => void) => {
		ipcRenderer.on('host-takeover:view', (_event, view: TakeoverView) => listener(view));
	},
});
