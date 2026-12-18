/**
 * useRightPanelProps Hook
 *
 * Assembles and shallow-memoizes handler props for RightPanel.
 */

import type { ComponentProps } from 'react';
import type { RightPanel } from '../../components/RightPanel';
import type {
	ResumeSessionOptions,
	UseAgentSessionManagementReturn,
} from '../agent/useAgentSessionManagement';
import { useShallowObjectMemo } from './useShallowObjectMemo';

type RightPanelProps = ComponentProps<typeof RightPanel>;

export type UseRightPanelPropsDeps = Omit<
	RightPanelProps,
	'onOpenSessionAsTab' | 'onResumeSession'
> & {
	onResumeSession: UseAgentSessionManagementReturn['handleResumeSession'];
};

export function useRightPanelProps(deps: UseRightPanelPropsDeps): RightPanelProps {
	return useShallowObjectMemo(
		deps,
		(d): RightPanelProps => ({
			...d,
			// `sessionName` is the name the history entry already shows on its pill.
			// Carry it through because non-Claude providers have no session-origins fallback.
			onOpenSessionAsTab: (
				agentSessionId: string,
				projectPath?: string,
				sessionName?: string,
				opts?: ResumeSessionOptions
			) =>
				d.onResumeSession(
					agentSessionId,
					undefined,
					sessionName,
					undefined,
					undefined,
					projectPath,
					opts
				),
		})
	);
}
