import { memo } from 'react';
import { Bot } from 'lucide-react';
import type { Theme } from '../../types';
import { selectWaitingAgentModals, useAgentModalStore } from '../../stores/agentModalStore';
import { modalOpener } from '../../stores/modalStore';
import { CornerCountBadge } from '../ui/CornerCountBadge';

interface AgentModalButtonProps {
	theme: Theme;
	/** The box around the icon, sized by the surface it sits on. */
	className: string;
}

/**
 * The Left Bar's way to the agent modals, with a count of the ones that wait for
 * the user. Nothing is drawn while none waits: Quick Actions still opens the list
 * of open and recent ones.
 */
export const AgentModalButton = memo(function AgentModalButton({
	theme,
	className,
}: AgentModalButtonProps) {
	const count = useAgentModalStore((s) => selectWaitingAgentModals(s).length);
	if (count === 0) return null;
	const waiting = `${count} agent ${count === 1 ? 'modal' : 'modals'} waiting`;
	return (
		<button
			type="button"
			onClick={modalOpener('agentModals')}
			className={className}
			title={`${waiting} - Click to see open and recent ones`}
			aria-label={waiting}
			style={{ color: theme.colors.accent }}
		>
			<span className="relative flex">
				<Bot className="w-4 h-4" aria-hidden="true" />
				{/* Raised so the robot's face stays in view. */}
				<CornerCountBadge
					count={count}
					theme={theme}
					ariaLabel={waiting}
					className="-translate-y-1.5"
				/>
			</span>
		</button>
	);
});
