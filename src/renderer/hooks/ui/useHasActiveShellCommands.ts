import { useSyncExternalStore } from 'react';
import { hasActiveShellCommands, subscribeActiveShellCommands } from '../../services/shellCommand';

/**
 * Reactive view of whether any command-card shell run (`!`) is currently active.
 */
export function useHasActiveShellCommands(): boolean {
	return useSyncExternalStore(subscribeActiveShellCommands, hasActiveShellCommands);
}
