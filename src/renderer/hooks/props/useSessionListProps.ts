/**
 * useSessionListProps Hook
 *
 * Assembles and shallow-memoizes handler props for SessionList.
 */

import type { ComponentProps } from 'react';
import type { SessionList } from '../../components/SessionList';
import { useModalStore } from '../../stores/modalStore';
import type { Session } from '../../types';
import { useShallowObjectMemo } from './useShallowObjectMemo';

type SessionListProps = ComponentProps<typeof SessionList>;

const openNewStationAgentModal = (remoteId: string): void => {
	useModalStore.getState().openModal('newInstance', {
		duplicatingSessionId: null,
		targetStationRemoteId: remoteId,
	});
};

export type UseSessionListPropsDeps = Omit<
	SessionListProps,
	'onNewAgentSession' | 'onConfigureCue' | 'onNewStationAgent'
> & {
	/** Whether the Maestro Cue Encore Feature is enabled. Gates the context-menu action. */
	maestroCueEnabled: boolean;
	handleConfigureCue: (session: Session) => void;
	onNewStationAgent?: (remoteId: string) => void;
};

export function useSessionListProps(deps: UseSessionListPropsDeps): SessionListProps {
	return useShallowObjectMemo(deps, (d): SessionListProps => {
		const { maestroCueEnabled, handleConfigureCue, onNewStationAgent, ...passThrough } = d;
		return {
			...passThrough,
			onNewAgentSession: passThrough.addNewSession,
			onNewStationAgent: onNewStationAgent ?? openNewStationAgentModal,
			onConfigureCue: maestroCueEnabled ? handleConfigureCue : undefined,
		};
	});
}
