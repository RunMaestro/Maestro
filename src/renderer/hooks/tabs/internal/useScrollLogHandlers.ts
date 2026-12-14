import { useCallback } from 'react';
import { selectActiveSession, useSessionStore } from '../../../stores/sessionStore';
import { useTabStore } from '../../../stores/tabStore';
import { notifyToast } from '../../../stores/notificationStore';
import type { Session } from '../../../types';
import { getActiveTab } from '../../../utils/tabHelpers';
import { messageDeletionSpan } from '../../../../shared/messageDeletion';
import { deleteTabMessage } from '../../../services/messageDeletion';
import type { ScrollLogHandlersReturn } from './types';

/** The index of the next message the person sent at or after `from` in `logs`, else the one before. */
function nextUserIndexAfter(logs: readonly { source?: string }[], from: number): number | null {
	for (let i = from; i < logs.length; i++) if (logs[i].source === 'user') return i;
	for (let i = from - 1; i >= 0; i--) if (logs[i].source === 'user') return i;
	return null;
}

export function useScrollLogHandlers(): ScrollLogHandlersReturn {
	const handleDeleteLog = useCallback(async (logId: string): Promise<number | null> => {
		const { setSessions } = useSessionStore.getState();
		const currentSession = selectActiveSession(useSessionStore.getState());
		if (!currentSession) return null;

		const isAIMode = currentSession.inputMode === 'ai';
		const currentActiveTab = isAIMode ? getActiveTab(currentSession) : null;
		const logs = isAIMode ? currentActiveTab?.logs || [] : currentSession.shellLogs;

		const logIndex = logs.findIndex((log) => log.id === logId);
		if (logIndex === -1) return null;

		const log = logs[logIndex];

		if (isAIMode) {
			if (!currentActiveTab) return null;
			// Only a message the person sent, or a command-mode card, has a Delete.
			if (!log.shellCommand && log.source !== 'user') return null;
			// Where to scroll once it is gone: the next message the person sent, else the one before.
			const span = log.shellCommand ? null : messageDeletionSpan(logs, logIndex);
			const outcome = await deleteTabMessage(currentSession.id, currentActiveTab.id, logId);
			if (!outcome.ok) {
				notifyToast({
					color: outcome.color,
					title: outcome.title,
					message: outcome.message,
					sessionId: currentSession.id,
					tabId: currentActiveTab.id,
				});
				return null;
			}
			// A command-mode card goes alone: removing it should leave the reader where they are.
			if (!span) return null;
			return nextUserIndexAfter([...logs.slice(0, span.from), ...logs.slice(span.to)], logIndex);
		}

		// The Command Terminal's own transcript: nothing of it is in an agent's context.
		if (log.source !== 'user') return null;
		const span = messageDeletionSpan(logs, logIndex);
		const newLogs = [...logs.slice(0, span.from), ...logs.slice(span.to)];
		const commandText = log.text.trim();
		setSessions((prev: Session[]) =>
			prev.map((s) => {
				if (s.id !== currentSession.id) return s;
				const newShellCommandHistory = (s.shellCommandHistory || []).filter(
					(cmd) => cmd !== commandText
				);
				return {
					...s,
					shellLogs: newLogs,
					shellCommandHistory: newShellCommandHistory,
				};
			})
		);
		return nextUserIndexAfter(newLogs, logIndex);
	}, []);

	// Both scroll handlers resolve the ACTIVE AI tab and then defer to the
	// tab-id-keyed store actions. A tiled AI pane can't use these - a wheel scroll
	// never focuses a pane, so a background pane would write its offset onto the
	// focused tab - so it calls the same store actions with its own tab id instead.
	const handleScrollPositionChange = useCallback((scrollTop: number) => {
		const session = selectActiveSession(useSessionStore.getState());
		if (!session) return;
		if (session.inputMode === 'ai') {
			const currentActiveTab = getActiveTab(session);
			if (!currentActiveTab) return;
			useTabStore.getState().setAiTabScrollTop(currentActiveTab.id, scrollTop);
		} else {
			useSessionStore.getState().updateSession(session.id, { terminalScrollTop: scrollTop });
		}
	}, []);

	const handleAtBottomChange = useCallback((isAtBottom: boolean) => {
		const session = selectActiveSession(useSessionStore.getState());
		if (!session) return;
		if (session.inputMode !== 'ai') return;
		const currentActiveTab = getActiveTab(session);
		if (!currentActiveTab) return;
		useTabStore.getState().setAiTabAtBottom(currentActiveTab.id, isAtBottom);
	}, []);

	return {
		handleScrollPositionChange,
		handleAtBottomChange,
		handleDeleteLog,
	};
}
