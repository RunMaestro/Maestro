/**
 * Computer History - the Timeline tab: what you did, window by window.
 *
 * Every 15-minute window with activity is one entry on a rail, under the
 * 6-hour block its roll-up covers. An entry leads with its digest's title and
 * one-sentence summary when an agent wrote one, and with the apps used
 * otherwise; "Show details" opens the digest's threads and open items, time
 * per app, and the windows and sites seen (read on demand). The raw events of
 * a window are one click away in the Events tab.
 *
 * Digests are model output (a local model or an agent) summarizing screen
 * content: they render as a
 * document (no raw HTML), titles and sentences as plain text, and URLs are
 * shown as hosts, never linked.
 *
 * Loading: activity buckets come from the viewer (one index read per range).
 * Roll-ups for the range are read once; 15-minute digests are read for the
 * windows on screen, older pages as "Show older" reaches them. A search reads
 * matching digests across the whole range in main (the same rule as
 * `maestro-cli computer-history digests --grep`) and shows only those.
 */

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, ScanEye, ScrollText, SearchX, Sparkles } from 'lucide-react';
import type { Theme } from '../../types';
import { Markdown } from '../Markdown';
import { MiniBadge } from '../ui/MiniBadge';
import { Spinner } from '../ui/Spinner';
import { EmptyStatePlaceholder } from '../ui/EmptyStatePlaceholder';
import { generateProseStyles } from '../../utils/markdownConfig';
import { highlightMatches } from '../../utils/highlightMatches';
import { formatDurationCompact } from '../../../shared/duration';
import type { ActivityBucket, DigestWithBody } from '../../../shared/computer-history/reader';
import { splitDigestBody, splitDigestSummary } from '../../../shared/computer-history/digestBody';
import {
	buildStory,
	clockLabel,
	dayLabel,
	limitStory,
	localDayKey,
	sumStoryApps,
	summarizeWindowPlaces,
	type StoryApp,
	type StoryBlock,
	type StoryWindow,
	type WindowPlaces,
} from './timelineModel';

/** Windows per page; "Show older" adds another page. */
export const STORY_PAGE_WINDOWS = 48;
/** Most digests one read asks for (the service caps reads at 200). */
export const STORY_DIGEST_LIMIT = 200;
/** App chips an entry shows before "+N". */
const CHIP_APPS = 5;
/** Window titles the details list before "and N more". */
const DETAIL_WINDOWS = 8;
/** Navigation events read to list a window's titles and sites. */
const PLACES_EVENT_LIMIT = 400;

const SCOPE = 'computer-history-story';

interface StoryPanelProps {
	theme: Theme;
	/** Activity of the whole range; null while it loads. */
	buckets: readonly ActivityBucket[] | null;
	/** Why the activity read failed, if it did. */
	activityError: string | null;
	/** The range digests are read for. */
	rangeSinceMs: number;
	rangeUntilMs: number;
	/** What is shown (the range, or a focused strip bar inside it). */
	sinceMs: number;
	untilMs: number;
	nowMs: number;
	/** Debounced search text; empty = no filter. */
	query: string;
	refreshToken: number;
	selectedApps: ReadonlySet<string>;
	appColors: ReadonlyMap<string, string>;
	appNames: ReadonlyMap<string, string>;
	/** Show a window's raw events (switches to the Events tab, focused on it). */
	onShowEvents: (startMs: number, endMs: number) => void;
	/** Run the current search over raw events instead. */
	onSearchEvents: () => void;
	onOpenSettings: () => void;
}

interface DigestCache {
	/** Range + search + refresh these digests belong to. */
	key: string;
	byFile: Map<string, DigestWithBody>;
	/** 15-minute digests are loaded for windows starting at or after this. */
	coveredSinceMs: number;
	rollupsLoaded: boolean;
	/** A search stopped at STORY_DIGEST_LIMIT matches. */
	limited: boolean;
}

function mergeDigests(
	byFile: Map<string, DigestWithBody>,
	more: readonly DigestWithBody[]
): Map<string, DigestWithBody> {
	const next = new Map(byFile);
	for (const d of more) next.set(d.file, d);
	return next;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function StoryPanel({
	theme,
	buckets,
	activityError,
	rangeSinceMs,
	rangeUntilMs,
	sinceMs,
	untilMs,
	nowMs,
	query,
	refreshToken,
	selectedApps,
	appColors,
	appNames,
	onShowEvents,
	onSearchEvents,
	onOpenSettings,
}: StoryPanelProps) {
	const api = window.maestro?.computerHistory;
	const [config, setConfig] = useState<{ enabled: boolean; rollup: boolean } | null>(null);
	const [cache, setCache] = useState<DigestCache | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [pages, setPages] = useState(1);
	const key = `${rangeSinceMs}|${rangeUntilMs}|${query}|${refreshToken}`;
	const current = cache?.key === key ? cache : null;
	const windowsInFlight = useRef<string | null>(null);

	useEffect(() => {
		if (!api) return;
		let cancelled = false;
		api
			.getConfig()
			.then((c) => {
				if (!cancelled) setConfig({ enabled: c.digests.enabled, rollup: c.digests.rollup });
			})
			.catch((err) => {
				if (!cancelled) setError(errorText(err));
			});
		return () => {
			cancelled = true;
		};
	}, [api, refreshToken]);

	// A new range, search, or refresh starts over: roll-ups (or every match) first.
	useEffect(() => {
		if (!api) return;
		let cancelled = false;
		setPages(1);
		setError(null);
		setCache({
			key,
			byFile: new Map(),
			coveredSinceMs: query ? rangeSinceMs : Infinity,
			rollupsLoaded: false,
			limited: false,
		});
		api
			.digests({
				sinceMs: rangeSinceMs,
				untilMs: rangeUntilMs,
				limit: STORY_DIGEST_LIMIT,
				...(query ? { grep: query } : { kind: '6h' as const }),
			})
			.then((list) => {
				if (cancelled) return;
				setCache((prev) =>
					prev?.key === key
						? {
								...prev,
								byFile: mergeDigests(prev.byFile, list),
								rollupsLoaded: true,
								limited: Boolean(query) && list.length >= STORY_DIGEST_LIMIT,
							}
						: prev
				);
			})
			.catch((err) => {
				if (!cancelled) setError(errorText(err));
			});
		return () => {
			cancelled = true;
		};
	}, [api, key, query, rangeSinceMs, rangeUntilMs]);

	const digests = useMemo(() => [...(current?.byFile.values() ?? [])], [current]);
	const story = useMemo(
		() =>
			buildStory({
				buckets: buckets ?? [],
				digests,
				sinceMs,
				untilMs,
				apps: selectedApps,
				matchesOnly: Boolean(query),
			}),
		[buckets, digests, sinceMs, untilMs, selectedApps, query]
	);
	const shown = useMemo(() => limitStory(story, pages * STORY_PAGE_WINDOWS), [story, pages]);
	const oldestShownMs = useMemo(() => {
		let oldest = Infinity;
		for (const b of shown.blocks) {
			const last = b.windows.at(-1);
			if (last) oldest = Math.min(oldest, last.startMs);
		}
		return oldest;
	}, [shown]);

	// 15-minute digests for the windows on screen that are not loaded yet.
	useEffect(() => {
		if (!api || !current || query || !Number.isFinite(oldestShownMs)) return;
		if (oldestShownMs >= current.coveredSinceMs) return;
		const request = `${key}|${oldestShownMs}|${current.coveredSinceMs}`;
		if (windowsInFlight.current === request) return;
		windowsInFlight.current = request;
		const untilFetch = Math.min(current.coveredSinceMs, rangeUntilMs);
		api
			.digests({
				sinceMs: oldestShownMs,
				untilMs: untilFetch,
				kind: '15m',
				limit: STORY_DIGEST_LIMIT,
			})
			.then((list) => {
				setCache((prev) => {
					if (prev?.key !== key) return prev;
					// A full page may stop short of the oldest window: carry on from
					// the oldest digest read (the next read repeats it, deduped by file).
					const covered =
						list.length >= STORY_DIGEST_LIMIT
							? Math.min(...list.map((d) => d.startMs))
							: oldestShownMs;
					return {
						...prev,
						byFile: mergeDigests(prev.byFile, list),
						coveredSinceMs: Math.min(prev.coveredSinceMs, covered),
					};
				});
			})
			.catch((err) => setError(errorText(err)))
			.finally(() => {
				if (windowsInFlight.current === request) windowsInFlight.current = null;
			});
	}, [api, current, key, query, oldestShownMs, rangeUntilMs]);

	if (error || activityError) {
		return (
			<EmptyStatePlaceholder
				theme={theme}
				title="Could not read history"
				description={error ?? activityError ?? undefined}
			/>
		);
	}
	if (!buckets || !current || !current.rollupsLoaded || !config) {
		return (
			<div className="flex justify-center py-10">
				<Spinner size={20} color={theme.colors.textDim} />
			</div>
		);
	}
	if (shown.blocks.length === 0) {
		if (query) {
			return (
				<EmptyStatePlaceholder
					theme={theme}
					icon={<SearchX className="w-8 h-8" />}
					title="No summaries match"
					description={
						config.enabled
							? `No digest in this range mentions "${query}".`
							: 'Summaries are off, so only raw events can be searched.'
					}
					action={
						<button
							type="button"
							onClick={onSearchEvents}
							className="text-xs px-3 py-1.5 rounded border"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						>
							Search events instead
						</button>
					}
				/>
			);
		}
		return (
			<EmptyStatePlaceholder
				theme={theme}
				icon={<ScanEye className="w-8 h-8" />}
				title="Nothing recorded here"
				description="Try a wider range or another app."
			/>
		);
	}

	let lastDay = '';
	return (
		<div className="select-text" data-testid="computer-history-story">
			<style>
				{generateProseStyles({ theme, scopeSelector: `.${SCOPE}`, compactSpacing: true })}
			</style>
			{!config.enabled && !query && (
				<div
					className="flex items-center gap-2 mb-4 px-3 py-2 rounded-lg text-xs select-none"
					style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					data-testid="computer-history-story-digests-off"
				>
					<Sparkles className="w-3.5 h-3.5 flex-shrink-0" style={{ color: theme.colors.accent }} />
					<span className="flex-1">
						Summaries are off. Turn on digests and a local model or an agent writes what each 15
						minutes was about.
					</span>
					<button
						type="button"
						onClick={onOpenSettings}
						className="underline"
						style={{ color: theme.colors.accent }}
					>
						Turn on
					</button>
				</div>
			)}
			{query && (
				<div
					className="text-xs mb-3 select-none"
					style={{ color: theme.colors.textDim }}
					data-testid="computer-history-story-match-count"
				>
					{current.limited
						? `Newest ${STORY_DIGEST_LIMIT} matching summaries`
						: `${digests.length} matching ${digests.length === 1 ? 'summary' : 'summaries'}`}
				</div>
			)}
			<div className={SCOPE}>
				{shown.blocks.map((block) => {
					const day = localDayKey(block.windows[0]?.startMs ?? block.startMs);
					const separator = day !== lastDay;
					lastDay = day;
					return (
						<div key={block.startMs}>
							{separator && (
								<div
									className="pt-2 pb-2 text-xs font-semibold uppercase tracking-wide select-none"
									style={{ color: theme.colors.textDim }}
								>
									{dayLabel(block.windows[0]?.startMs ?? block.startMs, nowMs)}
								</div>
							)}
							<BlockSection
								theme={theme}
								block={block}
								nowMs={nowMs}
								config={config}
								highlight={query}
								coveredSinceMs={current.coveredSinceMs}
								appColors={appColors}
								appNames={appNames}
								onShowEvents={onShowEvents}
							/>
						</div>
					);
				})}
			</div>
			{shown.hidden > 0 && (
				<div className="flex justify-center py-2 select-none">
					<button
						type="button"
						onClick={() => setPages((n) => n + 1)}
						className="text-xs px-3 py-1.5 rounded border"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						data-testid="computer-history-story-older"
					>
						Show older ({shown.hidden.toLocaleString()} more)
					</button>
				</div>
			)}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Block
// ---------------------------------------------------------------------------

interface SharedRowProps {
	theme: Theme;
	nowMs: number;
	config: { enabled: boolean; rollup: boolean };
	highlight: string;
	appColors: ReadonlyMap<string, string>;
	appNames: ReadonlyMap<string, string>;
	onShowEvents: (startMs: number, endMs: number) => void;
}

function BlockSection({
	block,
	coveredSinceMs,
	...shared
}: SharedRowProps & { block: StoryBlock; coveredSinceMs: number }) {
	const { theme, nowMs, config } = shared;
	const blockApps = useMemo(() => sumStoryApps(block.windows), [block.windows]);
	const open = block.endMs > nowMs;
	const rollupNote =
		!config.enabled || !config.rollup || block.rollup
			? null
			: open
				? 'The roll-up is written when this block ends.'
				: 'The roll-up is pending.';
	return (
		<section className="mb-6" data-testid="computer-history-story-block">
			<header className="flex items-baseline gap-2 mb-2 select-none">
				<span className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
					{clockLabel(block.startMs)} to {clockLabel(block.endMs)}
				</span>
				{block.activeMs > 0 && (
					<span className="text-xs" style={{ color: theme.colors.textDim }}>
						{formatDurationCompact(block.activeMs)} active
					</span>
				)}
			</header>
			{block.rollup ? (
				<RollupCard {...shared} block={block} rollup={block.rollup} apps={blockApps} />
			) : (
				rollupNote && (
					<p className="text-xs mb-3 select-none" style={{ color: theme.colors.textDim }}>
						{rollupNote}
					</p>
				)
			)}
			{block.windows.length > 0 && (
				<ol>
					{block.windows.map((w, i) => (
						<WindowEntry
							key={w.startMs}
							{...shared}
							window={w}
							last={i === block.windows.length - 1}
							summaryLoaded={w.startMs >= coveredSinceMs}
						/>
					))}
				</ol>
			)}
		</section>
	);
}

function RollupCard({
	block,
	rollup,
	apps,
	...shared
}: SharedRowProps & { block: StoryBlock; rollup: DigestWithBody; apps: StoryApp[] }) {
	const { theme, highlight } = shared;
	const [expanded, setExpanded] = useState(false);
	const parts = useMemo(() => digestParts(rollup), [rollup]);
	return (
		<div
			className="rounded-lg border px-4 py-3 mb-4"
			style={{ borderColor: `${theme.colors.accent}55`, backgroundColor: theme.colors.accentDim }}
			data-testid="computer-history-story-rollup"
		>
			<div className="flex items-center gap-2 mb-1 select-none">
				<MiniBadge theme={theme} label="6-hour roll-up" />
			</div>
			<DigestHeadline theme={theme} parts={parts} fallbackTitle={null} highlight={highlight} />
			<DetailsToggle theme={theme} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
			{expanded && (
				<DetailsBox theme={theme}>
					<DigestDetails theme={theme} parts={parts} highlight={highlight} />
					<AppTimeList {...shared} apps={apps} />
					<ShowEventsButton
						theme={theme}
						onClick={() => shared.onShowEvents(block.startMs, block.endMs)}
						label="Show the events of this block"
					/>
				</DetailsBox>
			)}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

const WindowEntry = memo(function WindowEntry({
	window: w,
	last,
	summaryLoaded,
	...shared
}: SharedRowProps & { window: StoryWindow; last: boolean; summaryLoaded: boolean }) {
	const { theme, nowMs, config, highlight, appNames } = shared;
	const [expanded, setExpanded] = useState(false);
	const parts = useMemo(() => (w.digest ? digestParts(w.digest) : null), [w.digest]);
	const appTitle = w.apps
		.slice(0, 3)
		.map((a) => appNames.get(a.id) ?? a.id)
		.join(', ');
	const open = w.endMs > nowMs;
	const badge =
		w.digest || !config.enabled || !summaryLoaded ? null : open ? 'In progress' : 'Summary pending';
	return (
		<li className="flex gap-3" data-testid="computer-history-story-window">
			<span
				className="w-16 flex-shrink-0 text-right text-xs tabular-nums pt-1 select-none"
				style={{ color: theme.colors.textDim }}
				title={new Date(w.startMs).toLocaleString()}
			>
				{clockLabel(w.startMs)}
			</span>
			<span className="relative w-3 flex-shrink-0 flex justify-center" aria-hidden>
				{!last && (
					<span
						className="absolute top-3 bottom-0 w-px"
						style={{ backgroundColor: theme.colors.border }}
					/>
				)}
				<span
					className="relative mt-1.5 w-2.5 h-2.5 rounded-full border-2"
					style={{
						borderColor: w.digest ? theme.colors.textDim : theme.colors.border,
						backgroundColor: w.digest ? theme.colors.textDim : theme.colors.bgMain,
					}}
				/>
			</span>
			<div className="flex-1 min-w-0 pb-5">
				<DigestHeadline
					theme={theme}
					parts={parts}
					fallbackTitle={appTitle}
					highlight={highlight}
					badge={badge}
				/>
				<AppChips {...shared} apps={w.apps} />
				<DetailsToggle theme={theme} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
				{expanded && (
					<DetailsBox theme={theme}>
						{parts && <DigestDetails theme={theme} parts={parts} highlight={highlight} />}
						<div className="grid gap-4 sm:grid-cols-2">
							<AppTimeList {...shared} apps={w.apps} />
							<WindowPlacesList theme={theme} startMs={w.startMs} endMs={w.endMs} />
						</div>
						<ShowEventsButton
							theme={theme}
							onClick={() => shared.onShowEvents(w.startMs, w.endMs)}
							label="Show the events of these 15 minutes"
						/>
					</DetailsBox>
				)}
			</div>
		</li>
	);
});

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

interface DigestParts {
	title: string | null;
	lead: string | null;
	details: string;
	provenance: string | null;
}

function digestParts(digest: DigestWithBody): DigestParts {
	const body = splitDigestBody(digest.body);
	return { ...splitDigestSummary(body.summary), provenance: body.provenance };
}

function DigestHeadline({
	theme,
	parts,
	fallbackTitle,
	highlight,
	badge,
}: {
	theme: Theme;
	parts: DigestParts | null;
	fallbackTitle: string | null;
	highlight: string;
	badge?: string | null;
}) {
	const title = parts?.title ?? fallbackTitle;
	return (
		<>
			{(title || badge) && (
				<div className="flex flex-wrap items-center gap-2">
					{title && (
						<h4 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
							{highlightMatches(title, highlight, theme.colors.accent)}
						</h4>
					)}
					{badge && <MiniBadge theme={theme} label={badge} color={theme.colors.textDim} />}
				</div>
			)}
			{parts?.lead && (
				<p className="text-sm mt-1 leading-relaxed" style={{ color: theme.colors.textDim }}>
					{highlightMatches(parts.lead, highlight, theme.colors.accent)}
				</p>
			)}
		</>
	);
}

function AppChips({
	theme,
	apps,
	appColors,
	appNames,
}: Pick<SharedRowProps, 'theme' | 'appColors' | 'appNames'> & { apps: StoryApp[] }) {
	const rest = apps.length - CHIP_APPS;
	return (
		<div className="flex flex-wrap items-center gap-1.5 mt-2 select-none">
			{apps.slice(0, CHIP_APPS).map((a) => (
				<span
					key={a.id}
					className="inline-flex items-center gap-1.5 text-xs px-2 py-0.5 rounded-full"
					style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
					title={a.id}
				>
					<span
						className="w-1.5 h-1.5 rounded-full flex-shrink-0"
						style={{ backgroundColor: appColors.get(a.id) ?? theme.colors.textDim }}
					/>
					<span>{appNames.get(a.id) ?? a.id}</span>
					{a.activeMs >= 60_000 && (
						<span style={{ color: theme.colors.textDim }}>{formatDurationCompact(a.activeMs)}</span>
					)}
				</span>
			))}
			{rest > 0 && (
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					+{rest}
				</span>
			)}
		</div>
	);
}

function DetailsToggle({
	theme,
	expanded,
	onToggle,
}: {
	theme: Theme;
	expanded: boolean;
	onToggle: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onToggle}
			className="inline-flex items-center gap-1 mt-2 text-xs hover:underline select-none"
			style={{ color: theme.colors.accent }}
			aria-expanded={expanded}
		>
			<ChevronRight className={`w-3 h-3 transition-transform ${expanded ? 'rotate-90' : ''}`} />
			{expanded ? 'Hide details' : 'Show details'}
		</button>
	);
}

function DetailsBox({ theme, children }: { theme: Theme; children: ReactNode }) {
	return (
		<div
			className="mt-2 rounded-lg border px-4 py-3 space-y-4"
			style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgActivity }}
		>
			{children}
		</div>
	);
}

function DigestDetails({
	theme,
	parts,
	highlight,
}: {
	theme: Theme;
	parts: DigestParts;
	highlight: string;
}) {
	const searchHighlight = useMemo(
		() => (highlight ? { query: highlight, currentMatchIndex: -1 } : undefined),
		[highlight]
	);
	return (
		<div>
			{parts.details && (
				// `.prose` is what generateProseStyles targets; without it lists
				// lose their bullets and headings render as body text.
				<div className="prose prose-sm max-w-none">
					<Markdown
						preset="document"
						content={parts.details}
						theme={theme}
						searchHighlight={searchHighlight}
					/>
				</div>
			)}
			{parts.provenance && (
				<p className="text-xs mt-2 opacity-70 select-none" style={{ color: theme.colors.textDim }}>
					<ScrollText className="inline w-3 h-3 mr-1 -mt-0.5" />
					{parts.provenance}
				</p>
			)}
		</div>
	);
}

function DetailHeading({ theme, children }: { theme: Theme; children: ReactNode }) {
	return (
		<div className="text-xs font-semibold mb-1 select-none" style={{ color: theme.colors.textDim }}>
			{children}
		</div>
	);
}

function AppTimeList({
	theme,
	apps,
	appColors,
	appNames,
}: Pick<SharedRowProps, 'theme' | 'appColors' | 'appNames'> & { apps: StoryApp[] }) {
	const timed = apps.some((a) => a.activeMs > 0);
	return (
		<div>
			<DetailHeading theme={theme}>{timed ? 'Time per app' : 'Apps'}</DetailHeading>
			<ul className="space-y-0.5 text-sm">
				{apps.map((a) => (
					<li key={a.id} className="flex items-center gap-2">
						<span
							className="w-1.5 h-1.5 rounded-full flex-shrink-0"
							style={{ backgroundColor: appColors.get(a.id) ?? theme.colors.textDim }}
						/>
						<span className="truncate" style={{ color: theme.colors.textMain }}>
							{appNames.get(a.id) ?? a.id}
						</span>
						<span className="text-xs tabular-nums" style={{ color: theme.colors.textDim }}>
							{timed ? formatDurationCompact(a.activeMs) : `${a.events} events`}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

function WindowPlacesList({
	theme,
	startMs,
	endMs,
}: {
	theme: Theme;
	startMs: number;
	endMs: number;
}) {
	const api = window.maestro?.computerHistory;
	const [places, setPlaces] = useState<WindowPlaces | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (!api) return;
		let cancelled = false;
		api
			.query({
				sinceMs: startMs,
				// The reader's bound is inclusive; the next window starts at endMs.
				untilMs: endMs - 1,
				kinds: ['app.activated', 'window.changed'],
				limit: PLACES_EVENT_LIMIT,
			})
			.then((result) => {
				if (!cancelled) setPlaces(summarizeWindowPlaces(result.events));
			})
			.catch((err) => {
				if (!cancelled) setError(errorText(err));
			});
		return () => {
			cancelled = true;
		};
	}, [api, startMs, endMs]);

	if (error) {
		return (
			<p className="text-xs" style={{ color: theme.colors.error }}>
				{error}
			</p>
		);
	}
	if (!places) return <Spinner size={14} color={theme.colors.textDim} />;
	const more = places.windows.length - DETAIL_WINDOWS;
	return (
		<div className="space-y-3 min-w-0" data-testid="computer-history-story-places">
			{places.windows.length > 0 && (
				<div>
					<DetailHeading theme={theme}>Windows</DetailHeading>
					<ul className="space-y-0.5 text-sm">
						{places.windows.slice(0, DETAIL_WINDOWS).map((p) => (
							<li key={`${p.appName}\u0000${p.title}`} className="truncate" title={p.title}>
								<span style={{ color: theme.colors.textMain }}>{p.title}</span>{' '}
								<span className="text-xs" style={{ color: theme.colors.textDim }}>
									{p.appName}
								</span>
							</li>
						))}
						{more > 0 && (
							<li className="text-xs" style={{ color: theme.colors.textDim }}>
								and {more} more
							</li>
						)}
					</ul>
				</div>
			)}
			{places.hosts.length > 0 && (
				<div>
					<DetailHeading theme={theme}>Sites</DetailHeading>
					<ul className="space-y-0.5 text-sm font-mono">
						{places.hosts.map((h) => (
							<li key={h} className="truncate" style={{ color: theme.colors.textMain }}>
								{h}
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}

function ShowEventsButton({
	theme,
	onClick,
	label,
}: {
	theme: Theme;
	onClick: () => void;
	label: string;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="text-xs hover:underline select-none"
			style={{ color: theme.colors.accent }}
			data-testid="computer-history-story-show-events"
		>
			{label}
		</button>
	);
}
