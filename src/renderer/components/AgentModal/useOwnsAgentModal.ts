import { useCallback } from 'react';
import { useWindowContextOptional } from '../../contexts/WindowContext';

/** Whether this window shows a modal: the one that has its agent, or the main one when it has none. */
export function useOwnsAgentModal(): (modal: { agentId?: string }) => boolean {
	const windowContext = useWindowContextOptional();
	const ownsSession = windowContext?.ownsSession;
	const isMainWindow = windowContext?.isMainWindow ?? true;
	return useCallback(
		({ agentId }) => (agentId ? (ownsSession?.(agentId) ?? true) : isMainWindow),
		[ownsSession, isMainWindow]
	);
}
