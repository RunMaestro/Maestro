/**
 * The active group chat's history log, kept live.
 *
 * One owner for the log, so the History tab and the cost pills (header and
 * participant cards) read the same entries.
 */

import { useEffect, useState } from 'react';
import type { GroupChatHistoryEntry } from '../../../shared/group-chat-types';
import { logger } from '../../utils/logger';

export interface GroupChatHistoryState {
	/** Newest first. */
	entries: GroupChatHistoryEntry[];
	isLoading: boolean;
}

const EMPTY: GroupChatHistoryState = { entries: [], isLoading: false };

export function useGroupChatHistory(groupChatId: string | null): GroupChatHistoryState {
	const [state, setState] = useState<GroupChatHistoryState>(EMPTY);

	useEffect(() => {
		if (!groupChatId) {
			setState(EMPTY);
			return;
		}

		let cancelled = false;
		setState({ entries: [], isLoading: true });

		// Subscribe before loading, so a turn that ends mid-load is not lost.
		const unsubscribe = window.maestro.groupChat.onHistoryEntry((chatId, entry) => {
			if (chatId !== groupChatId) return;
			setState((prev) => ({ ...prev, entries: [entry, ...prev.entries] }));
		});

		window.maestro.groupChat
			.getHistory(groupChatId)
			.then((loaded) => {
				if (cancelled) return;
				const loadedIds = new Set(loaded.map((entry) => entry.id));
				setState((prev) => ({
					entries: [...prev.entries.filter((entry) => !loadedIds.has(entry.id)), ...loaded],
					isLoading: false,
				}));
			})
			.catch((error) => {
				if (cancelled) return;
				logger.error('Failed to load group chat history:', undefined, error);
				setState((prev) => ({ ...prev, isLoading: false }));
			});

		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [groupChatId]);

	return state;
}
