import { memo } from 'react';
import { Bot } from 'lucide-react';
import type { Theme } from '../../types';
import { selectWaitingAgentModals, useAgentModalStore } from '../../stores/agentModalStore';
import { modalOpener } from '../../stores/modalStore';

/**
 * The Left Bar header's count of agent modals that wait for the user. A click
 * opens the list of open and recent ones. It draws nothing while none waits.
 */
export const AgentModalPill = memo(function AgentModalPill({ theme }: { theme: Theme }) {
	const count = useAgentModalStore((s) => selectWaitingAgentModals(s).length);
	if (count === 0) return null;
	const label = `${count} agent ${count === 1 ? 'modal' : 'modals'} waiting`;
	return (
		<button
			type="button"
			onClick={modalOpener('agentModals')}
			className="flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold transition-colors hover:bg-white/10"
			title={`${label} - Click to see open and recent ones`}
			aria-label={label}
			style={{ color: theme.colors.accent }}
		>
			<Bot className="w-3 h-3" aria-hidden="true" />
			<span>{count}</span>
		</button>
	);
});
