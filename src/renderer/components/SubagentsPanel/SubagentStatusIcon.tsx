import { Check, HelpCircle, Square, X } from 'lucide-react';
import type { Theme } from '../../types';
import type { SubagentStatus } from '../../../shared/subagents/types';
import { Spinner } from '../ui/Spinner';

export const SUBAGENT_STATUS_LABELS: Record<SubagentStatus, string> = {
	running: 'Running',
	completed: 'Finished',
	failed: 'Failed',
	stopped: 'Stopped',
	unknown: 'Unknown',
};

/** One size for every status, so the names in the list stay aligned. */
const ICON_SIZE = 14;

const ICONS = { completed: Check, failed: X, stopped: Square, unknown: HelpCircle } as const;

/** What a subagent is doing, as a mark at the start of its row. */
export function SubagentStatusIcon({ theme, status }: { theme: Theme; status: SubagentStatus }) {
	const label = SUBAGENT_STATUS_LABELS[status];
	if (status === 'running') {
		return <Spinner size={ICON_SIZE} color={theme.colors.warning} ariaLabel={label} />;
	}
	const Icon = ICONS[status];
	const color =
		status === 'completed'
			? theme.colors.success
			: status === 'failed'
				? theme.colors.error
				: theme.colors.textDim;
	return (
		<span className="shrink-0" role="img" aria-label={label} title={label}>
			<Icon size={ICON_SIZE} color={color} aria-hidden="true" />
		</span>
	);
}
