/**
 * The session mode of an ACP Agent tab, kept in step with the picker, the CLI and the
 * agent itself. Main holds the mode, because it is state of the tab's live session.
 */

import { useCallback, useEffect, useState } from 'react';
import { acpSnapshotKey, type AcpTabMode } from '../../../shared/acp/capabilities';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { notifyToast } from '../../stores/notificationStore';
import type { Session } from '../../types';

const NO_MODES: AcpTabMode = { modes: [], current: null };

export function useAcpTabMode(agent: Session, tabId: string) {
	const [read, setRead] = useState<{ tabId: string; mode: AcpTabMode }>();
	const agentId = agent.id;
	// An edited command is another program, with modes of its own.
	const launchKey = acpSnapshotKey(agent);

	useEffect(() => {
		let stale = false;
		const refresh = async () => {
			const mode = await window.maestro.tabs.getAcpMode(agentId, tabId);
			if (!stale) setRead({ tabId, mode });
		};
		void refresh();
		const unsubscribe = window.maestro.tabs.onAcpModeChanged((change) => {
			if (change.tabId === tabId) void refresh();
		});
		return () => {
			stale = true;
			unsubscribe();
		};
	}, [agentId, tabId, launchKey]);

	const setMode = useCallback(
		async (modeId: string) => {
			try {
				// The new mode comes back as a change event, as it does for every other client.
				await window.maestro.tabs.setAcpMode(agentId, tabId, modeId);
			} catch (error) {
				notifyToast({
					color: 'red',
					title: 'The mode did not change',
					message: ipcErrorMessage(error),
				});
			}
		},
		[agentId, tabId]
	);

	return { ...(read?.tabId === tabId ? read.mode : NO_MODES), setMode };
}
