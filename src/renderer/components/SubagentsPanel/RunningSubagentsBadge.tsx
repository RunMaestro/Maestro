import type { Theme } from '../../types';
import { useRunningSubagentCount, useSubagentsEnabled } from '../../hooks/subagents/useSubagents';
import { CountBadge } from '../ui/CountBadge';

interface RunningSubagentsBadgeProps {
	theme: Theme;
	sessionId: string;
	/** Count one AI tab. Omit for the whole agent. */
	tabId?: string;
	className?: string;
}

function RunningCount({ theme, sessionId, tabId, className }: RunningSubagentsBadgeProps) {
	const count = useRunningSubagentCount(sessionId, tabId);
	if (count === 0) return null;
	return (
		<CountBadge
			count={count}
			max={99}
			theme={theme}
			label="running subagent"
			// The badge comes and goes: the negative margin keeps it from resizing its row.
			className={`-my-1 ${className ?? ''}`}
			style={{
				color: theme.colors.warning,
				backgroundColor: `${theme.colors.warning}20`,
				border: `1px solid ${theme.colors.warning}66`,
			}}
			data-testid="running-subagents-badge"
		/>
	);
}

/** How many subagents run in an agent or a tab. Nothing while none do, or while the plugin is off. */
export function RunningSubagentsBadge(props: RunningSubagentsBadgeProps) {
	return useSubagentsEnabled() ? <RunningCount {...props} /> : null;
}
