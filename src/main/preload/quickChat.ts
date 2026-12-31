/**
 * Preload API for Quick Chat (`window.maestro.quickChat`).
 *
 * Two audiences share it. The Quick Chat window sends commands and renders
 * snapshots; the app renderer that owns the conversation (the engine, see
 * useQuickChatEngine) answers commands and reports snapshots. The main-process
 * side is src/main/quick-chat/quick-chat-controller.ts.
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type {
	QuickChatCommand,
	QuickChatCommandResult,
	QuickChatFontScaleRequest,
	QuickChatLayout,
	QuickChatRecent,
	QuickChatRecentSummary,
	QuickChatSnapshot,
	QuickChatStatus,
	QuickChatWindowAction,
} from '../../shared/quickChat';

export function createQuickChatApi() {
	return {
		// --- Quick Chat window side ---

		/** Ask the engine to act; resolves with its answer and the new state. */
		command: (command: QuickChatCommand): Promise<QuickChatCommandResult> =>
			ipcRenderer.invoke('quickChat:command', command),

		/** Show, hide, or toggle the Quick Chat window. */
		window: (action: QuickChatWindowAction): Promise<QuickChatStatus> =>
			ipcRenderer.invoke('quickChat:window', action),

		/** The last state the engine reported. */
		getSnapshot: (): Promise<QuickChatSnapshot> => ipcRenderer.invoke('quickChat:getSnapshot'),

		/** Grow the window to show the conversation, or shrink it to the composer. */
		setLayout: (layout: QuickChatLayout): void => ipcRenderer.send('quickChat:setLayout', layout),

		/** The composer's height, which the composer-only window follows as the draft grows. */
		setCompactHeight: (height: number): void =>
			ipcRenderer.send('quickChat:setCompactHeight', height),

		/** Grow the window to fill its display while a diagram is open full screen, or put it back. */
		setFullView: (on: boolean): void => ipcRenderer.send('quickChat:setFullView', on),

		/** Whether the window floats above other windows. */
		getPinned: (): Promise<boolean> => ipcRenderer.invoke('quickChat:getPinned'),

		/** Float the window above other windows, or let it fall behind them. Resolves with the new state. */
		setPinned: (pinned: boolean): Promise<boolean> =>
			ipcRenderer.invoke('quickChat:setPinned', pinned),

		/** The conversation's text zoom (1 = normal). */
		getFontScale: (): Promise<number> => ipcRenderer.invoke('quickChat:getFontScale'),

		/** Step, set, or reset the conversation's text zoom. Resolves with the new zoom. */
		setFontScale: (request: QuickChatFontScaleRequest): Promise<number> =>
			ipcRenderer.invoke('quickChat:setFontScale', request),

		/** The recent chats, newest first (the History button's list). */
		getRecents: (): Promise<QuickChatRecentSummary[]> => ipcRenderer.invoke('quickChat:getRecents'),

		/** Fired when the text zoom changes, including from `maestro-cli quick-chat font`. */
		onFontScale: (callback: (fontScale: number) => void): (() => void) =>
			subscribeIpc('quickChat:fontScale', callback),

		/** Fired when the pin changes from outside the window (`maestro-cli quick-chat pin`). */
		onPinned: (callback: (pinned: boolean) => void): (() => void) =>
			subscribeIpc('quickChat:pinned', callback),

		onSnapshot: (callback: (snapshot: QuickChatSnapshot) => void): (() => void) =>
			subscribeIpc('quickChat:snapshot', callback),

		/** Browser only: the state changed, read it with `getSnapshot`. The desktop gets `onSnapshot`. */
		onSnapshotChanged: (callback: () => void): (() => void) =>
			subscribeIpc('quickChat:snapshotChanged', () => callback()),

		/** Fired each time the window is shown, so the composer can take focus. */
		onFocusInput: (callback: () => void): (() => void) =>
			subscribeIpc('quickChat:focusInput', () => callback()),

		// --- Engine (app renderer) side ---

		/**
		 * Receive commands. The callback's result is sent back on the request's
		 * reply channel, which is how the controller learns the outcome.
		 */
		onCommand: (
			callback: (command: QuickChatCommand) => Promise<QuickChatCommandResult>
		): (() => void) =>
			subscribeIpc('quickChat:command', (command: QuickChatCommand, responseChannel: string) => {
				void callback(command).then((result) => ipcRenderer.send(responseChannel, result));
			}),

		/** A recent chat in full, to bring it back; null when it is not in the list. */
		getRecent: (id: string): Promise<QuickChatRecent | null> =>
			ipcRenderer.invoke('quickChat:getRecent', id),

		/** Remember the chat in progress in the recent chats list. */
		saveRecent: (recent: QuickChatRecent): void => ipcRenderer.send('quickChat:saveRecent', recent),

		/** Report the conversation's current state. */
		pushSnapshot: (snapshot: QuickChatSnapshot): void =>
			ipcRenderer.send('quickChat:snapshot', snapshot),

		/** The OS or another app refused the Quick Chat hotkey. */
		onHotkeyFailed: (callback: (keys: string[]) => void): (() => void) =>
			subscribeIpc('quickChat:hotkeyFailed', callback),
	};
}

export type QuickChatApi = ReturnType<typeof createQuickChatApi>;
