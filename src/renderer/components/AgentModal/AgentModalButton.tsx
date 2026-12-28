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
	/** Draw nothing while no modal waits, instead of a dimmed icon. */
	hideWhenIdle?: boolean;
}

/**
 * The Left Bar's way to the agent modals, with a count of the ones that wait for
 * the user. A click opens the list of open and recent ones, so it stays useful
 * while the count is zero.
 */
export const AgentModalButton = memo(function AgentModalButton({
	theme,
	className,
	hideWhenIdle = false,
}: AgentModalButtonProps) {
	const count = useAgentModalStore((s) => selectWaitingAgentModals(s).length);
	if (count === 0 && hideWhenIdle) return null;
	const waiting = `${count} agent ${count === 1 ? 'modal' : 'modals'} waiting`;
	return (
		<button
			type="button"
			onClick={modalOpener('agentModals')}
			className={className}
			title={
				count > 0 ? `${waiting} - Click to see open and recent ones` : 'Agent Modals: none waiting'
			}
			aria-label={count > 0 ? waiting : 'Agent Modals'}
			style={{ color: count > 0 ? theme.colors.accent : theme.colors.textDim }}
		>
			<span className="relative flex">
				<Bot className="w-4 h-4" aria-hidden="true" />
				{/* Raised so the robot's face stays in view. */}
				{count > 0 && (
					<CornerCountBadge
						count={count}
						theme={theme}
						ariaLabel={waiting}
						className="-translate-y-1.5"
					/>
				)}
			</span>
		</button>
	);
});
