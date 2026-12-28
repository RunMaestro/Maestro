import { useState, useEffect, useRef } from 'react';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import type { SearchMode, SearchResult } from '../types';
import { ipcErrorMessage } from '../../../../shared/serializeError';

interface UseAgentSessionsSearchArgs {
	search: string;
	searchMode: SearchMode;
	projectPathForSessions: string | undefined;
	agentId: string;
	sshRemoteId: string | undefined;
	/** Named only for a provider whose sessions are found through one agent (`acp`). */
	ownerAgentId?: string;
}

export function useAgentSessionsSearch({
	search,
	searchMode,
	projectPathForSessions,
	agentId,
	sshRemoteId,
	ownerAgentId,
}: UseAgentSessionsSearchArgs): {
	searchResults: SearchResult[];
	isSearching: boolean;
	searchError: string | null;
} {
	const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
	const [isSearching, setIsSearching] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);
	const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null);

	useEffect(() => {
		if (searchTimeoutRef.current) {
			clearTimeout(searchTimeoutRef.current);
		}

		setSearchError(null);

		// Title search filters in-memory - no IPC needed
		if (searchMode === 'title' || !search.trim()) {
			setSearchResults([]);
			setIsSearching(false);
			return;
		}

		setIsSearching(true);
		searchTimeoutRef.current = setTimeout(async () => {
			if (!projectPathForSessions || !search.trim()) {
				setSearchResults([]);
				setIsSearching(false);
				return;
			}

			try {
				const results = await window.maestro.agentSessions.search(
					agentId,
					projectPathForSessions,
					search,
					searchMode,
					sshRemoteId,
					ownerAgentId
				);
				setSearchResults(results);
			} catch (error) {
				logger.error('Search failed:', undefined, error);
				if (ownerAgentId !== undefined) {
					// The agent itself answers this search, so it can fail for a reason the user
					// must see. The main process reports the failures that are Maestro's own.
					setSearchError(ipcErrorMessage(error));
				} else {
					captureException(error, {
						extra: { fn: 'useAgentSessionsSearch', agentId, projectPathForSessions },
					});
				}
				setSearchResults([]);
			} finally {
				setIsSearching(false);
			}
		}, 300);

		return () => {
			if (searchTimeoutRef.current) {
				clearTimeout(searchTimeoutRef.current);
			}
		};
	}, [search, searchMode, projectPathForSessions, agentId, sshRemoteId, ownerAgentId]);

	return { searchResults, isSearching, searchError };
}
