/**
 * openAgentFile - open a file in an agent's File Preview from a surface with no file handler of its own
 * (a cadenza card, a Dataview link in a panel that passes no `onFileClick`).
 *
 * `useAppRemoteEventListeners` switches to the agent and opens the file in a preview tab.
 */
export function openAgentFile(sessionId: string, filePath: string): void {
	window.dispatchEvent(new CustomEvent('maestro:openFileTab', { detail: { sessionId, filePath } }));
}

/**
 * The same from a secondary window (the cadenza HUD, Quick Chat), which has none of the app's listeners: the
 * preload bridge raises the main window and opens the tab there.
 */
export function openAgentFileInMainWindow(sessionId: string, filePath: string): void {
	window.maestro?.process?.openCadenzaFileTab?.(sessionId, filePath);
}
