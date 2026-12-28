import React from 'react';
import { List, Plus, X } from 'lucide-react';
import type { Theme } from '../../../types';
import { HeaderActionButton } from '../../ui/HeaderActionButton';

interface SessionListHeaderProps {
	agentId: string;
	sessionName: string | undefined;
	activeAgentSessionId: string | null;
	theme: Theme;
	onNewSession: () => void;
	onClose: () => void;
}

export const SessionListHeader = React.memo(function SessionListHeader({
	agentId,
	sessionName,
	activeAgentSessionId,
	theme,
	onNewSession,
	onClose,
}: SessionListHeaderProps) {
	return (
		<>
			<div className="flex items-center gap-4 min-w-0">
				<List className="w-5 h-5 shrink-0" style={{ color: theme.colors.textDim }} />
				<span className="text-sm font-medium truncate" style={{ color: theme.colors.textMain }}>
					{agentId === 'claude-code' ? 'Claude' : 'Agent'} Sessions for {sessionName || 'Agent'}
				</span>
				{activeAgentSessionId && (
					<span
						className="text-xs px-2 py-0.5 rounded-full whitespace-nowrap shrink-0 phone:hidden"
						style={{
							backgroundColor: theme.colors.accent + '20',
							color: theme.colors.accent,
						}}
					>
						Active: {activeAgentSessionId.slice(0, 8)}...
					</span>
				)}
			</div>
			<div className="flex items-center gap-2 shrink-0">
				<HeaderActionButton
					theme={theme}
					onClick={onNewSession}
					icon={<Plus />}
					title="New session"
					iconOnlyOnPhone
				>
					New Session
				</HeaderActionButton>
				<button
					onClick={onClose}
					className="p-2 rounded hover:bg-white/5 transition-colors"
					aria-label="Close agent sessions"
					style={{ color: theme.colors.textDim }}
				>
					<X className="w-4 h-4" />
				</button>
			</div>
		</>
	);
});
