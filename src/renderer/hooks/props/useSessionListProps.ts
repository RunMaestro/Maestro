/**
 * useSessionListProps Hook
 *
 * Assembles and shallow-memoizes handler props for SessionList.
 */

import type { ComponentProps } from 'react';
import type { SessionList } from '../../components/SessionList';
import type { Session } from '../../types';
import { useShallowObjectMemo } from './useShallowObjectMemo';

type SessionListProps = ComponentProps<typeof SessionList>;

export type UseSessionListPropsDeps = Omit<
	SessionListProps,
	'onNewAgentSession' | 'onConfigureCue'
> & {
	/** Whether the Maestro Cue Encore Feature is enabled. Gates the context-menu action. */
	maestroCueEnabled: boolean;
	handleConfigureCue: (session: Session) => void;
};

export function useSessionListProps(deps: UseSessionListPropsDeps): SessionListProps {
	return useShallowObjectMemo(deps, (d): SessionListProps => {
		const { maestroCueEnabled, handleConfigureCue, ...passThrough } = d;
		return {
			...passThrough,
			onNewAgentSession: passThrough.addNewSession,
			onConfigureCue: maestroCueEnabled ? handleConfigureCue : undefined,
		};
	});
}
