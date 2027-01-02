/**
 * Preload API for tabs (window.maestro.tabs).
 *
 * The notifications are renderer -> main only, and deliberately fire-and-forget:
 * main keeps no tab state of its own, it just retires tab-scoped promises (armed
 * dispatch callbacks) when a tab goes away. The ACP mode is the exception: it is
 * state of the tab's live session, which main holds.
 */

import { ipcRenderer } from 'electron';
import {
	ACP_MODE_CHANGED_CHANNEL,
	type AcpTabMode,
	type AcpTabModeChange,
} from '../../shared/acp/capabilities';
import { subscribeIpc } from './ipc-helpers';

export interface TabsApi {
	/**
	 * An AI tab was really removed from an agent's tab strip.
	 *
	 * Not sent for a snoozed tab (it comes back) nor for a tab closed while its
	 * agent turn is still running (it survives in `orphanedThinkingTabs` and stays
	 * a valid dispatch target until that work finishes).
	 */
	notifyAiTabClosed: (agentId: string, tabId: string) => void;
	/**
	 * Agent Resilience is holding a retry of this tab's failed turn (`pending`),
	 * or no longer is. Lets a dispatch callback wait for the resend.
	 */
	notifyAiTabRetryState: (agentId: string, tabId: string, pending: boolean) => void;
	/** The mode of an ACP Agent tab, and the modes its agent offers. */
	getAcpMode: (agentId: string, tabId: string) => Promise<AcpTabMode>;
	/** Put an ACP Agent tab in a mode. Rejects with the reason when the agent does not go there. */
	setAcpMode: (agentId: string, tabId: string, modeId: string) => Promise<AcpTabMode>;
	/** An ACP Agent tab went to a mode: from a picker, the CLI, or the agent itself. */
	onAcpModeChanged: (callback: (change: AcpTabModeChange) => void) => () => void;
}

export function createTabsApi(): TabsApi {
	return {
		notifyAiTabClosed: (agentId: string, tabId: string) =>
			ipcRenderer.send('tabs:aiTabClosed', agentId, tabId),
		notifyAiTabRetryState: (agentId: string, tabId: string, pending: boolean) =>
			ipcRenderer.send('tabs:aiTabRetryState', agentId, tabId, pending),
		getAcpMode: (agentId: string, tabId: string) =>
			ipcRenderer.invoke('tabs:getAcpMode', agentId, tabId),
		setAcpMode: (agentId: string, tabId: string, modeId: string) =>
			ipcRenderer.invoke('tabs:setAcpMode', agentId, tabId, modeId),
		onAcpModeChanged: (callback: (change: AcpTabModeChange) => void) =>
			subscribeIpc(ACP_MODE_CHANGED_CHANNEL, callback),
	};
}
