/**
 * StartContextSection - what the selected agent's recent sessions carried before
 * any work, where it came from, and what of it went unused.
 *
 * Read when the user asks: it folds up to 60 transcripts on the parse workers.
 * The words and figures come from `src/shared/startContext.ts`, the ones
 * `maestro-cli agent footprint` prints.
 */
import { useMemo } from 'react';
import { Gauge } from 'lucide-react';
import { formatCount, formatNameList, formatTimestamp } from '../../../../shared/formatters';
import {
	describeStartContext,
	describeStartContextUnused,
	largestStartContextItems,
	START_CONTEXT_CATEGORY_LABELS,
	START_CONTEXT_UNEXPLAINED_LABEL,
	START_CONTEXT_UNEXPLAINED_NOTE,
	startContextBasis,
	startContextShare,
	type MeasuredStartContext,
} from '../../../../shared/startContext';
import { useOnDemandRead } from '../../../hooks/utils/useOnDemandRead';
import type { Theme } from '../../../types';
import { HeaderActionButton } from '../../ui/HeaderActionButton';
import { HorizontalBarList, type HorizontalBarItem } from '../primitives';

function StartContextReportView({ theme, report }: { theme: Theme; report: MeasuredStartContext }) {
	const bars = useMemo<HorizontalBarItem[]>(() => {
		const bar = (key: string, label: string, tokens: number): HorizontalBarItem => ({
			key,
			label,
			value: tokens,
			valueLabel: formatCount(tokens),
			shareLabel: startContextShare(report, tokens),
			color: theme.colors.accent,
			ariaLabel: `${label}: ${formatCount(tokens)} tokens, ${startContextShare(report, tokens)}`,
		});
		return [
			...report.categories.map((entry) =>
				bar(entry.category, START_CONTEXT_CATEGORY_LABELS[entry.category], entry.tokens)
			),
			{
				...bar('unexplained', START_CONTEXT_UNEXPLAINED_LABEL, report.unexplainedTokens),
				rowTitle: START_CONTEXT_UNEXPLAINED_NOTE,
				striped: true,
			},
		];
	}, [report, theme.colors.accent]);
	const largest = largestStartContextItems(report);
	const unused = describeStartContextUnused(report);
	const dim = { color: theme.colors.textDim };
	return (
		<div className="space-y-3 text-xs select-text" data-testid="start-context-report">
			<div className="space-y-1" style={{ color: theme.colors.textMain }}>
				{describeStartContext(report).map((line) => (
					<p key={line}>{line}</p>
				))}
			</div>
			<HorizontalBarList
				items={bars}
				theme={theme}
				listRole="list"
				listAriaLabel="Average start context by source, in tokens"
				valueStyle={{ width: 80 }}
			/>
			{largest.length > 0 && (
				<p className="break-words" style={dim}>
					Largest items:{' '}
					{formatNameList(largest.map((item) => `${item.name} (${formatCount(item.tokens)})`))}.
				</p>
			)}
			{unused.length > 0 && (
				<div className="space-y-1" data-testid="start-context-unused">
					<p className="font-medium" style={{ color: theme.colors.textMain }}>
						Offered and never called in these sessions
					</p>
					{unused.map((line) => (
						<p key={line} className="break-words" style={dim}>
							{line}
						</p>
					))}
				</div>
			)}
			<p style={dim}>
				{START_CONTEXT_UNEXPLAINED_LABEL}: {START_CONTEXT_UNEXPLAINED_NOTE}{' '}
				{startContextBasis(report)}
			</p>
		</div>
	);
}

export function StartContextSection({
	theme,
	agent,
}: {
	theme: Theme;
	agent: { id: string; name: string };
}) {
	const { snapshot, loading, error, read } = useOnDemandRead(() =>
		window.maestro.context.getStartContext(agent.id)
	);
	return (
		<section className="space-y-2" aria-label="Selected agent start context">
			<HeaderActionButton
				theme={theme}
				variant="ghost"
				icon={<Gauge />}
				onClick={() => void read()}
				disabled={loading}
				testId="start-context-read"
			>
				{loading ? 'Reading transcripts' : 'Measure start context'}
			</HeaderActionButton>
			<p className="text-xs" style={{ color: theme.colors.textDim }}>
				What this agent&apos;s last week of Claude Code sessions loaded before any work, and what of
				it was never used.
			</p>
			{error && (
				<p role="alert" className="text-xs" style={{ color: theme.colors.error }}>
					{error}
					{snapshot ? ' The previous report is still shown.' : ''}
				</p>
			)}
			{snapshot && (
				<>
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						Measured {formatTimestamp(snapshot.loadedAt)}.
					</p>
					{snapshot.value.state === 'measured' ? (
						<StartContextReportView theme={theme} report={snapshot.value} />
					) : (
						<p className="text-xs" style={{ color: theme.colors.textMain }}>
							{snapshot.value.reason}
						</p>
					)}
				</>
			)}
		</section>
	);
}
