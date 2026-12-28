import { useEffect } from 'react';
import type { RightPanelHandle } from '../../components/RightPanel';
import { sanitizeSessionId } from '../../../shared/history';
import { cueService } from '../../services/cue';
import { selectActiveSession, useSessionStore } from '../../stores/sessionStore';
import { buildSharedHistoryContext } from '../../utils/sessionHelpers';
import { captureException } from '../../utils/sentry';

/**
 * Dependencies for the useWebBroadcasting hook.
 */
export interface UseWebBroadcastingDeps {
	/** Ref to RightPanel for refreshing history panel */
	rightPanelRef: React.RefObject<RightPanelHandle | null>;
}

/**
 * Return type for useWebBroadcasting hook.
 * Currently empty as all functionality is side effects.
 */
export interface UseWebBroadcastingReturn {
	// No return values - all functionality is via side effects
}

/**
 * Whether a change to `changedSessionId`'s history file can matter to the
 * History panel, which shows the active agent.
 *
 * The panel never shows another local agent's file, but it does merge entries
 * other hosts wrote (over SSH, or into the project's `.maestro/history/`).
 * Those raise no change event, so an agent that has them keeps refreshing on
 * every append rather than going stale.
 */
async function shouldRefreshHistoryPanel(changedSessionId?: string): Promise<boolean> {
	if (!changedSessionId) return true;
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) return true;
	// The id comes from the file name, so compare it in its sanitized form.
	if (changedSessionId === sanitizeSessionId(session.id)) return true;
	if (buildSharedHistoryContext(session)) return true;

	const projectPath = session.projectRoot || session.cwd;
	if (!projectPath) return false;
	try {
		return await window.maestro.history.hasLocalShared(projectPath);
	} catch (error) {
		captureException(error, { extra: { operation: 'history:hasLocalShared' } });
		return true;
	}
}

/**
 * Hook for handling web broadcasting and external changes.
 *
 * Listens for external history changes (e.g., from CLI operations) and
 * refreshes the history panel when changes are detected. This ensures
 * the desktop app stays in sync with changes made from other sources.
 * Changes that cannot affect the active agent's panel are ignored.
 *
 * NOTE: Tab change broadcasting to web clients is handled separately
 * in useRemoteIntegration hook.
 *
 * @param deps - Hook dependencies
 * @returns Empty object (all functionality via side effects)
 */
export function useWebBroadcasting(deps: UseWebBroadcastingDeps): UseWebBroadcastingReturn {
	const { rightPanelRef } = deps;

	// Listen for external history changes (e.g., from CLI) and refresh history panel
	useEffect(() => {
		const unsubscribe = window.maestro.history.onExternalChange(async (changedSessionId) => {
			if (await shouldRefreshHistoryPanel(changedSessionId)) {
				rightPanelRef.current?.refreshHistoryPanel();
			}
		});
		return unsubscribe;
	}, [rightPanelRef]);

	// Cue runs live in `cue_events`, not in a history file, so they raise no
	// external change. Refresh when Cue reports something for the active agent.
	useEffect(() => {
		const unsubscribe = cueService.onActivityUpdate((payload) => {
			if (!payload || !('sessionId' in payload)) return;
			if (payload.sessionId !== selectActiveSession(useSessionStore.getState())?.id) return;
			rightPanelRef.current?.refreshHistoryPanel();
		});
		return unsubscribe;
	}, [rightPanelRef]);

	return {};
}
