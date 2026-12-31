/**
 * Computer History - the Overview: what a span of days was about, in words.
 *
 * Shows one `ComputerHistoryOverview` (`src/shared/computer-history/overview.ts`),
 * the same object `maestro-cli computer-history overview` prints: a headline,
 * where the time went, the threads of work, what is still open, and a line per
 * day. The viewer's Overview tab and Director's Notes both render it, so it
 * takes a range and knows nothing about either.
 *
 * Everything shown derives from captured screen text. It arrives as plain
 * text and is drawn as plain text: no markdown, no links.
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ScanEye, Sparkles } from 'lucide-react';
import type { Theme } from '../../types';
import { EmptyStatePlaceholder } from '../ui/EmptyStatePlaceholder';
import { Spinner } from '../ui/Spinner';
import { generateParticipantColor } from '../../utils/participantColors';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { formatDurationCompact } from '../../../shared/duration';
import { parseLocalYmd } from '../../../shared/localDay';
import type {
	ComputerHistoryOverview,
	OverviewDay,
	OverviewThread,
} from '../../../shared/computer-history/overview';
import type { AppActivity } from '../../../shared/computer-history/reader';
import { dayLabel, overviewSinceMs, rangeStartMs } from './timelineModel';

/** Apps named in the time bar; the rest share one "Other" segment. */
const BAR_APPS = 6;
/** A thread seen on more days than this shows the count instead of the names. */
const NAMED_DAYS = 4;

interface OverviewPanelProps {
	theme: Theme;
	/** Start of the range; the overview widens it to whole local days. Undefined reads everything. */
	sinceMs?: number;
	untilMs: number;
	/** Bump to read again. */
	refreshToken?: number;
	/** Show a day in the viewer's Timeline. */
	onOpenDay: (startMs: number, endMs: number) => void;
	/** Computer History settings, offered while digests are off. */
	onOpenSettings: () => void;
}

export function OverviewPanel({
	theme,
	sinceMs,
	untilMs,
	refreshToken = 0,
	onOpenDay,
	onOpenSettings,
}: OverviewPanelProps) {
	const api = window.maestro?.computerHistory;
	const [overview, setOverview] = useState<ComputerHistoryOverview | null>(null);
	const [digestsOn, setDigestsOn] = useState(true);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!api) return;
		let cancelled = false;
		setOverview(null);
		setError(null);
		Promise.all([api.overview({ sinceMs, untilMs }), api.getConfig()])
			.then(([next, config]) => {
				if (cancelled) return;
				setOverview(next);
				setDigestsOn(config.digests.enabled);
			})
			.catch((err) => {
				if (!cancelled) setError(ipcErrorMessage(err));
			});
		return () => {
			cancelled = true;
		};
	}, [api, sinceMs, untilMs, refreshToken]);

	if (error) {
		return (
			<EmptyStatePlaceholder theme={theme} title="Could not read the history" description={error} />
		);
	}
	if (!overview) {
		return (
			<div className="flex justify-center py-12" data-testid="computer-history-overview-loading">
				<Spinner size={24} color={theme.colors.textDim} />
			</div>
		);
	}

	const turnOn = !digestsOn && (
		<button
			type="button"
			onClick={onOpenSettings}
			className="text-xs underline whitespace-nowrap"
			style={{ color: theme.colors.accent }}
		>
			Turn on digests
		</button>
	);

	if (overview.days.length === 0 && overview.apps.length === 0) {
		return (
			<EmptyStatePlaceholder
				theme={theme}
				icon={<ScanEye className="w-8 h-8" />}
				title="Nothing recorded here"
				description="Try a wider range."
			/>
		);
	}

	const oneDay = overview.days.length <= 1;
	return (
		<div
			className="max-w-4xl mx-auto space-y-6 select-text"
			style={{ color: theme.colors.textMain }}
			data-testid="computer-history-overview"
		>
			{overview.days.length === 0 ? (
				<div
					className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs select-none"
					style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					data-testid="computer-history-overview-no-digests"
				>
					<Sparkles className="w-3.5 h-3.5 flex-shrink-0" style={{ color: theme.colors.accent }} />
					<span className="flex-1">
						{digestsOn
							? 'No summaries for these days yet. They appear as digests are written.'
							: 'Summaries are off. Turn on digests and an agent writes what each day was about.'}
					</span>
					{turnOn}
				</div>
			) : (
				<header data-testid="computer-history-overview-headline">
					{overview.headline && (
						<h3 className="text-xl font-semibold leading-snug">{overview.headline}</h3>
					)}
					{overview.summary && (
						<p className="mt-1 text-sm" style={{ color: theme.colors.textDim }}>
							{overview.summary}
						</p>
					)}
				</header>
			)}

			{overview.totalActiveMs > 0 && (
				<Section theme={theme} title="Where the time went">
					<TimeBar theme={theme} apps={overview.apps} totalMs={overview.totalActiveMs} />
				</Section>
			)}

			{overview.threads.length > 0 && (
				<Section theme={theme} title="What you worked on">
					<ul className="space-y-2">
						{overview.threads.map((thread) => (
							<ThreadCard
								key={thread.name}
								theme={theme}
								thread={thread}
								nowMs={untilMs}
								showDays={!oneDay}
							/>
						))}
					</ul>
					{overview.moreThreads > 0 && (
						<p className="mt-2 text-xs" style={{ color: theme.colors.textDim }}>
							{overview.moreThreads === 1
								? 'And 1 smaller thread.'
								: `And ${overview.moreThreads} smaller threads.`}
						</p>
					)}
				</Section>
			)}

			{overview.openItems.length > 0 && (
				<Section theme={theme} title="Still open">
					<ul className="space-y-1.5 text-sm" data-testid="computer-history-overview-open">
						{overview.openItems.map((item) => (
							<li key={`${item.day}|${item.text}`} className="flex items-start gap-2">
								<span
									className="mt-1.5 w-2 h-2 rounded-full border flex-shrink-0"
									style={{ borderColor: theme.colors.warning }}
									aria-hidden="true"
								/>
								<span className="flex-1 min-w-0 break-words">{item.text}</span>
								{!oneDay && (
									<span className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
										{ymdLabel(item.day, untilMs)}
									</span>
								)}
							</li>
						))}
					</ul>
				</Section>
			)}

			{overview.days.length > 0 && (
				<Section theme={theme} title="Day by day">
					<ul className="space-y-3">
						{overview.days.map((day) => (
							<DayRow
								key={day.day}
								theme={theme}
								day={day}
								nowMs={untilMs}
								// One day's lead is already the summary at the top.
								showLead={!oneDay}
								onOpen={onOpenDay}
							/>
						))}
					</ul>
				</Section>
			)}
		</div>
	);
}

function ymdLabel(ymd: string, nowMs: number): string {
	const date = parseLocalYmd(ymd);
	return date ? dayLabel(date.getTime(), nowMs) : ymd;
}

/** "Mon, Wed" for a few days, "6 days" for many. Past a week a weekday is ambiguous, so the date. */
function threadDays(days: readonly string[], nowMs: number): string {
	if (days.length > NAMED_DAYS) return `${days.length} days`;
	const weekStart = overviewSinceMs('7d', nowMs);
	return days
		.map((day) => {
			const date = parseLocalYmd(day);
			if (!date) return day;
			return date.toLocaleDateString(
				undefined,
				date.getTime() >= weekStart ? { weekday: 'short' } : { month: 'short', day: 'numeric' }
			);
		})
		.join(', ');
}

function Section({ theme, title, children }: { theme: Theme; title: string; children: ReactNode }) {
	return (
		<section>
			<h4
				className="pb-2 text-xs font-semibold uppercase tracking-wide select-none"
				style={{ color: theme.colors.textDim }}
			>
				{title}
			</h4>
			{children}
		</section>
	);
}

/** One bar split by app, with each segment named under it. */
function TimeBar({
	theme,
	apps,
	totalMs,
}: {
	theme: Theme;
	apps: readonly AppActivity[];
	totalMs: number;
}) {
	const segments = useMemo(() => {
		const timed = apps.filter((app) => app.activeMs > 0);
		const named = timed.slice(0, BAR_APPS).map((app, i) => ({
			id: app.id,
			name: app.name,
			ms: app.activeMs,
			color: generateParticipantColor(i, theme),
		}));
		const otherMs = timed.slice(BAR_APPS).reduce((sum, app) => sum + app.activeMs, 0);
		if (otherMs > 0) {
			named.push({ id: '', name: 'Other', ms: otherMs, color: theme.colors.textDim });
		}
		return named;
	}, [apps, theme]);
	return (
		<div data-testid="computer-history-overview-time">
			<div
				className="flex h-3 rounded-full overflow-hidden gap-px"
				style={{ backgroundColor: theme.colors.bgActivity }}
				aria-hidden="true"
			>
				{segments.map((s) => (
					<div
						key={s.id}
						title={`${s.name}: ${formatDurationCompact(s.ms)}`}
						style={{ width: `${(s.ms / totalMs) * 100}%`, minWidth: 2, backgroundColor: s.color }}
					/>
				))}
			</div>
			<ul className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs">
				{segments.map((s) => (
					<li key={s.id} className="flex items-center gap-1.5 whitespace-nowrap">
						<span
							className="w-2 h-2 rounded-full"
							style={{ backgroundColor: s.color }}
							aria-hidden="true"
						/>
						{s.name}
						<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
							{formatDurationCompact(s.ms)}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

function ThreadCard({
	theme,
	thread,
	nowMs,
	showDays,
}: {
	theme: Theme;
	thread: OverviewThread;
	nowMs: number;
	showDays: boolean;
}) {
	return (
		<li
			className="px-3 py-2 rounded-lg border"
			style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgActivity }}
			data-testid="computer-history-overview-thread"
		>
			<div className="flex items-baseline gap-3">
				<span className="flex-1 min-w-0 text-sm font-medium break-words">{thread.name}</span>
				{showDays && (
					<span
						className="text-xs whitespace-nowrap"
						style={{ color: theme.colors.textDim }}
						title={thread.days.join(', ')}
					>
						{threadDays(thread.days, nowMs)}
					</span>
				)}
			</div>
			{thread.text && (
				<p className="mt-0.5 text-sm break-words" style={{ color: theme.colors.textDim }}>
					{thread.text}
				</p>
			)}
		</li>
	);
}

function DayRow({
	theme,
	day,
	nowMs,
	showLead,
	onOpen,
}: {
	theme: Theme;
	day: OverviewDay;
	nowMs: number;
	showLead: boolean;
	onOpen: (startMs: number, endMs: number) => void;
}) {
	// The Timeline's widest range: an older day has nothing to show there.
	const inTimeline = day.startMs >= rangeStartMs('30d', nowMs);
	return (
		<li className="flex items-start gap-3" data-testid="computer-history-overview-day">
			<span
				className="w-24 flex-shrink-0 text-xs mt-0.5 whitespace-nowrap"
				style={{ color: theme.colors.textDim }}
			>
				{dayLabel(day.startMs, nowMs)}
			</span>
			<div className="flex-1 min-w-0">
				<div className="text-sm font-medium break-words">{day.title ?? 'Untitled day'}</div>
				{showLead && day.lead && (
					<p className="mt-0.5 text-sm break-words" style={{ color: theme.colors.textDim }}>
						{day.lead}
					</p>
				)}
			</div>
			{inTimeline && (
				<button
					type="button"
					onClick={() => onOpen(day.startMs, Math.min(day.endMs, nowMs))}
					className="text-xs underline whitespace-nowrap mt-0.5 select-none"
					style={{ color: theme.colors.accent }}
				>
					Open in Timeline
				</button>
			)}
		</li>
	);
}
