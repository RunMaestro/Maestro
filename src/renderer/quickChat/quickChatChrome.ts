import type { QuickChatSnapshot } from '../../shared/quickChat';
import type { UseFontScaleReturn } from '../hooks/ui/useFontScale';

/** What Quick Chat needs from the place it is drawn in: its own window, or a modal in a browser. */
export interface QuickChatChrome {
	/**
	 * Drawn inside another surface that sizes it and owns the keyboard. False in
	 * the desktop's own window, which follows the composer's size and has chords.
	 */
	embedded: boolean;
	/** Report the chat's state now and on every change. Returns the unsubscribe. */
	followSnapshot: (apply: (snapshot: QuickChatSnapshot) => void) => () => void;
	/** Fired when the chat may be out of date and should ask for its state. Returns the unsubscribe. */
	onSummoned: (callback: () => void) => () => void;
	/** Put Quick Chat away. The chat is kept. */
	close: () => void;
	/** Set when "Open in Maestro" shows the tab here. Absent, the desktop shows it. */
	showTab?: (agentId: string, tabId: string) => void;
	/** Open a file of the chat's agent. */
	openFile: (agentId: string, filePath: string) => void;
	/** Text zoom of the conversation. */
	fontScale: UseFontScaleReturn;
	/** Floating above other windows; null where there is no window to float. */
	pin: { pinned: boolean; toggle: () => void } | null;
}
