import type { Theme } from '../../types';
import {
	needsPerson,
	STUDIO_STATUS_ORDER,
	STUDIO_STATUS_WORDS,
	type StudioStatus,
} from '../../utils/studioStatus';
import { Spinner } from '../ui/Spinner';

/** Color is spent only on what needs a person; every other state is told by shape and weight. */
export function studioStatusColor(status: StudioStatus, theme: Theme): string | undefined {
	if (status === 'waiting') return theme.colors.warning;
	if (status === 'failed') return theme.colors.error;
	return undefined;
}

/** The mark in a row's margin. The word it stands for is in the row, read or shown. */
export function StudioStatusMark({ status, theme }: { status: StudioStatus; theme: Theme }) {
	return (
		<span
			data-studio-mark={status}
			title={STUDIO_STATUS_WORDS[status]}
			style={{ color: studioStatusColor(status, theme) }}
			aria-hidden="true"
		>
			{(status === 'working' || status === 'retrying') && <Spinner size={12} decorative />}
		</span>
	);
}

/** The word itself. It never truncates; the title gives way first. */
export function StudioStatusWord({ status }: { status: StudioStatus }) {
	return <span data-studio-status-word={status}>{STUDIO_STATUS_WORDS[status]}</span>;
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
					{needsPerson(status) ? (
						<StudioStatusWord status={status} />
					) : (
						<span className="sr-only">{STUDIO_STATUS_WORDS[status]}</span>
					)}
				</span>
			))}
		</span>
	);
}
