import type { Theme } from '../../types';
import { Spinner } from '../ui/Spinner';
import {
	STUDIO_STATUS_ORDER,
	STUDIO_STATUS_WORDS,
	type StudioStatus,
} from '../../utils/studioStatus';

function statusColor(status: StudioStatus, theme: Theme): string {
	if (status === 'failed') return theme.colors.error;
	if (status === 'waiting' || status === 'retrying') return theme.colors.warning;
	return theme.colors.accent;
}

/** The mark in a row's leading slot. The word beside the title says what it means. */
export function StudioStatusMark({ status, theme }: { status: StudioStatus; theme: Theme }) {
	if (status === 'working' || status === 'retrying') {
		return <Spinner size={12} color={statusColor(status, theme)} decorative />;
	}
	return (
		<span
			className="w-2 h-2 rounded-full shrink-0"
			style={{ backgroundColor: statusColor(status, theme) }}
			aria-hidden="true"
		/>
	);
}

/** The word at the end of a row. It never truncates; the title gives way first. */
export function StudioStatusWord({ status, theme }: { status: StudioStatus; theme: Theme }) {
	return (
		<span
			data-studio-status-word={status}
			style={{
				color:
					status === 'failed'
						? theme.colors.error
						: status === 'waiting' || status === 'retrying'
							? theme.colors.warning
							: undefined,
			}}
		>
			{STUDIO_STATUS_WORDS[status]}
		</span>
	);
}

/**
 * What a closed project or group is hiding, one entry per state, most urgent
 * first. Draws nothing when every hidden row is at rest.
 */
export function StudioStatusSummary({
	statuses,
	theme,
}: {
	statuses: readonly (StudioStatus | null)[];
	theme: Theme;
}) {
	const present = STUDIO_STATUS_ORDER.map((status) => ({
		status,
		count: statuses.filter((candidate) => candidate === status).length,
	})).filter(({ count }) => count > 0);
	if (present.length === 0) return null;
	return (
		<span data-studio-status-summary>
			{present.map(({ status, count }) => (
				<span key={status}>
					<StudioStatusMark status={status} theme={theme} />
					{count > 1 && <span>{count}</span>}
					<StudioStatusWord status={status} theme={theme} />
				</span>
			))}
		</span>
	);
}
