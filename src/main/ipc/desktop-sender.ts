import { BrowserWindow, webContents, type IpcMainInvokeEvent } from 'electron';

/**
 * The desktop window an IPC call came from, or `null` when it did not come
 * from one.
 *
 * Every one of these must hold, and any doubt is a no:
 * - The event has a sender, and it is the `WebContents` Electron itself keeps
 *   under that id. The bridge's synthetic event has no sender at all, and an
 *   object that only looks like a `WebContents` is not the one Electron has.
 * - The sender is a window. A `<webview>` guest (an embedded browser tab) is
 *   owned by a window too, so the owner alone does not tell them apart.
 * - The call came from the window's own page, not from a frame inside it.
 * - A `BrowserWindow` owns it.
 *
 * The limit: this stops a caller that reaches a handler from outside the
 * desktop window, which is what the web bridge and the CLI are. It does not
 * stop a process that drives the desktop window itself. Pair it with
 * `markDesktopOnlyChannel()`, which keeps the channel off the bridge.
 */
export function desktopWindowOf(event: IpcMainInvokeEvent | undefined): BrowserWindow | null {
	try {
		const sender = event?.sender;
		if (!sender || typeof sender.id !== 'number') return null;
		if (webContents.fromId(sender.id) !== sender) return null;
		if (sender.getType() !== 'window') return null;
		if (!event.senderFrame || event.senderFrame !== sender.mainFrame) return null;
		return BrowserWindow.fromWebContents(sender);
	} catch {
		return null;
	}
}
