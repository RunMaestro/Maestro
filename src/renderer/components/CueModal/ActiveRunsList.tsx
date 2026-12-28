/**
 * ActiveRunsList - Displays currently running Cue tasks with stop controls
 * and a status line per run: what its agent last said it was doing, and how
 * long it has gone against its usual run time. A row expands to the run's story
 * (`RunStory`), with the in-flight stdout/stderr one click away.
 *
 * The header (ACTIVE RUNS, the count, Stop All) is static: it keeps its shape
 * and height at zero runs and at fifty, and names no agent. The rows below it
 * already say who is running what, so only they grow and shrink.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Trash2, StopCircle, ChevronDown, ChevronRight } from 'lucide-react';
import type { Theme } from '../../types';
import type { CueRunResult } from '../../hooks/useCue';
import { openConfirmModal } from '../../stores/modalStore';
import { CUE_COLOR } from '../../../shared/cue-pipeline-types';
import { cueService } from '../../services/cue';
import { parsePeekOutput, type PeekLine } from '../../utils/peekOutputParser';
import { SegmentedControl } from '../ui/SegmentedControl';
import { PipelineDot } from './StatusDot';
import { getPipelineForSubscription } from './cueModalUtils';
import { RunPace } from './RunPace';
import { RunStory } from './RunStory';
import { usePolledRead } from './usePolledRead';

interface ActiveRunsListProps {
	runs: CueRunResult[];
	theme: Theme;
	onStopRun: (runId: string) => void;
	onStopAll: () => void;
	subscriptionPipelineMap: Map<string, { name: string; color: string }>;
}

const LIVE_OUTPUT_POLL_MS = 1500;
const PROGRESS_POLL_MS = 2000;

export function ActiveRunsList({
	runs,
	theme,
	onStopRun,
	onStopAll,
	subscriptionPipelineMap,
}: ActiveRunsListProps) {
	// Track which run rows have their live-logs panel expanded.
	const [expandedRunIds, setExpandedRunIds] = useState<Set<string>>(() => new Set());

	const progress = usePolledRead(
		runs.length > 0 ? runs.map((r) => r.runId).join() : null,
		cueService.getActiveRunProgress,
		PROGRESS_POLL_MS
	);
	const progressByRun = useMemo(
		() => new Map((progress ?? []).map((entry) => [entry.runId, entry])),
		[progress]
	);

	const toggleExpanded = (runId: string) => {
		setExpandedRunIds((prev) => {
			const next = new Set(prev);
			if (next.has(runId)) next.delete(runId);
			else next.add(runId);
			return next;
		});
	};

	// Drop expansions for runs that have completed since last render so a
	// stale entry can't keep polling forever after the run finishes.
	useEffect(() => {
		const liveIds = new Set(runs.map((r) => r.runId));
		setExpandedRunIds((prev) => {
			let changed = false;
			const next = new Set<string>();
			for (const id of prev) {
				if (liveIds.has(id)) next.add(id);
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [runs]);

	return (
		<section
			className="pt-3"
			style={{ borderTop: `1px solid ${theme.colors.border}` }}
			data-testid="cue-active-runs"
		>
			<div className="flex items-center gap-2 h-7 mb-2" data-testid="cue-active-runs-header">
				<h3
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					Active Runs
				</h3>
				<span
					className="min-w-[1.25rem] px-1.5 py-0.5 rounded-full text-2xs font-bold text-center tabular-nums"
					style={
						runs.length > 0
							? { backgroundColor: CUE_COLOR, color: theme.colors.accentForeground }
							: { backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }
					}
					data-testid="cue-active-runs-count"
				>
					{runs.length}
				</span>
				<span className="flex-1" />
				<button
					type="button"
					onClick={onStopAll}
					disabled={runs.length === 0}
					className="flex items-center gap-1.5 px-2 py-1 rounded text-xs font-semibold uppercase tracking-wider hover:opacity-80 transition-opacity disabled:cursor-default"
					style={{ color: runs.length > 0 ? theme.colors.error : theme.colors.textDim }}
					title={runs.length > 0 ? 'Stop every running Cue run' : 'Nothing is running'}
				>
					<StopCircle className="w-3.5 h-3.5" />
					Stop All
				</button>
			</div>
			{runs.length === 0 ? (
				<div className="text-sm py-2" style={{ color: theme.colors.textDim }}>
					Nothing running
				</div>
			) : (
				<div className="space-y-2">
					{runs.map((run) => {
						const expanded = expandedRunIds.has(run.runId);
						const runProgress = progressByRun.get(run.runId);
						const step = runProgress?.step;
						const status =
							runProgress?.headline ??
							(step ? [step.text, step.code].filter(Boolean).join(' ') : '');
						return (
							<div
								key={run.runId}
								className="rounded"
								style={{ backgroundColor: theme.colors.bgActivity }}
							>
								<div className="flex items-center gap-3 px-3 py-2">
									<button
										onClick={() =>
											openConfirmModal(`Stop run "${run.subscriptionName}"?`, () =>
												onStopRun(run.runId)
											)
										}
										className="flex-shrink-0 p-1 rounded hover:bg-white/10 transition-colors"
										title="Stop run"
									>
										<Trash2 className="w-3.5 h-3.5" style={{ color: theme.colors.error }} />
									</button>
									<button
										onClick={() => toggleExpanded(run.runId)}
										className="flex-shrink-0 p-1 rounded hover:bg-white/10 transition-colors"
										title={expanded ? 'Hide what this run is doing' : 'Show what this run is doing'}
										aria-expanded={expanded}
									>
										{expanded ? (
											<ChevronDown
												className="w-3.5 h-3.5"
												style={{ color: theme.colors.textDim }}
											/>
										) : (
											<ChevronRight
												className="w-3.5 h-3.5"
												style={{ color: theme.colors.textDim }}
											/>
										)}
									</button>
									<div className="flex-1 min-w-0">
										<div className="flex items-center gap-1.5">
											{(() => {
												const pInfo = getPipelineForSubscription(
													run.subscriptionName,
													subscriptionPipelineMap
												);
												return pInfo ? <PipelineDot color={pInfo.color} name={pInfo.name} /> : null;
											})()}
											<span className="truncate" style={{ color: theme.colors.textMain }}>
												{run.sessionName}
											</span>
											<span style={{ color: theme.colors.textDim }}> - </span>
											<span
												className="truncate"
												style={{ color: CUE_COLOR }}
												title={run.subscriptionName}
											>
												"{run.subscriptionName}"
											</span>
										</div>
										{status && (
											<div
												className="text-xs truncate mt-0.5"
												style={{ color: theme.colors.textDim }}
												title={status}
												data-testid="cue-run-status"
											>
												{status}
											</div>
										)}
									</div>
									<RunPace
										startedAt={run.startedAt}
										typical={runProgress?.typical ?? null}
										theme={theme}
									/>
								</div>
								{expanded && <ExpandedRun runId={run.runId} theme={theme} />}
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}

type RunView = 'story' | 'log' | 'raw';

/** An expanded row: the run's story, or its live output as rows or as raw text. */
function ExpandedRun({ runId, theme }: { runId: string; theme: Theme }) {
	const [chosen, setChosen] = useState<RunView>('story');
	const story = usePolledRead(runId, () => cueService.getRunStory(runId), LIVE_OUTPUT_POLL_MS);
	// A shell command narrates nothing, so it has only its output to show.
	const view = chosen === 'story' && story === null ? 'log' : chosen;

	return (
		<div className="px-3 pb-3 text-xs" style={{ borderTop: `1px solid ${theme.colors.border}` }}>
			<div className="flex justify-end my-2">
				<SegmentedControl<RunView>
					value={view}
					onChange={setChosen}
					options={[
						{
							value: 'story',
							label: 'Story',
							title:
								story === null
									? 'This run reports only its output'
									: 'What the agent said, with its steps',
							disabled: story === null,
						},
						{ value: 'log', label: 'Log', title: 'Live output, one row per event' },
						{ value: 'raw', label: 'Raw', title: 'Live output, exactly as printed' },
					]}
					theme={theme}
					ariaLabel="Run view"
					testId="cue-run-view"
				/>
			</div>
			{view !== 'story' ? (
				<LiveOutputPanel runId={runId} showRaw={view === 'raw'} theme={theme} />
			) : (
				story && <RunStory story={story} theme={theme} />
			)}
		</div>
	);
}

interface LiveOutputPanelProps {
	runId: string;
	showRaw: boolean;
	theme: Theme;
}

/**
 * Polls the main process for the in-flight stdout/stderr buffer of a running
 * Cue run and renders the tail in a scrollable monospace panel. Polling
 * stops automatically when the panel unmounts (parent toggles expansion off
 * or the run leaves activeRuns) - see `ActiveRunsList`'s cleanup effect.
 */
function LiveOutputPanel({ runId, showRaw, theme }: LiveOutputPanelProps) {
	const [stdout, setStdout] = useState('');
	const [stderr, setStderr] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [stale, setStale] = useState(false);
	const scrollerRef = useRef<HTMLElement | null>(null);
	const userScrolledUpRef = useRef(false);

	useEffect(() => {
		let cancelled = false;
		const tick = async () => {
			try {
				const out = await cueService.getRunLiveOutput(runId);
				if (cancelled) return;
				if (out === null) {
					// Run is no longer active - keep whatever was last shown but
					// flag it as stale so the user knows it's frozen.
					setStale(true);
					return;
				}
				setError(null);
				setStdout(out.stdout);
				setStderr(out.stderr);
			} catch (e) {
				if (cancelled) return;
				setError(e instanceof Error ? e.message : String(e));
			}
		};
		tick();
		const id = setInterval(tick, LIVE_OUTPUT_POLL_MS);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [runId]);

	// Parse stdout into structured peek lines so each event renders as a
	// readable row (assistant text, tool calls, tool results, thinking,
	// final result) rather than raw JSONL. Falls back to text for non-JSON
	// / unknown formats.
	const parsedLines = useMemo(() => parsePeekOutput(stdout), [stdout]);
	const hasAny = parsedLines.length > 0 || stderr.length > 0;

	// Auto-scroll to bottom on new content unless the user scrolled up.
	useEffect(() => {
		const el = scrollerRef.current;
		if (!el || userScrolledUpRef.current) return;
		el.scrollTop = el.scrollHeight;
	}, [parsedLines, stderr, showRaw]);

	const handleScroll = (e: React.UIEvent<HTMLElement>) => {
		const el = e.currentTarget;
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		userScrolledUpRef.current = distanceFromBottom > 20;
	};

	return (
		<div>
			{stale && (
				<div className="mb-1" style={{ color: theme.colors.textDim }}>
					Run finished - last buffered output (full result lands in Activity Log)
				</div>
			)}
			{error && (
				<div className="mb-1" style={{ color: theme.colors.error }}>
					Failed to fetch live output: {error}
				</div>
			)}
			{showRaw ? (
				<pre
					ref={(el) => {
						scrollerRef.current = el;
					}}
					onScroll={handleScroll}
					className="font-mono whitespace-pre-wrap break-words rounded px-2 py-1.5"
					style={{
						maxHeight: 320,
						overflowY: 'auto',
						backgroundColor: theme.colors.bgMain,
						color: theme.colors.textMain,
						border: `1px solid ${theme.colors.border}`,
						margin: 0,
						fontSize: 11,
					}}
				>
					{!hasAny && !error && (
						<span style={{ color: theme.colors.textDim }}>Waiting for output…</span>
					)}
					{stdout}
					{stderr && (
						<>
							{stdout && '\n'}
							<span style={{ color: theme.colors.error }}>{stderr}</span>
						</>
					)}
				</pre>
			) : (
				<div
					ref={(el) => {
						scrollerRef.current = el;
					}}
					onScroll={handleScroll}
					className="rounded"
					style={{
						maxHeight: 320,
						overflowY: 'auto',
						backgroundColor: theme.colors.bgMain,
						color: theme.colors.textMain,
						border: `1px solid ${theme.colors.border}`,
					}}
				>
					{!hasAny && !error && (
						<div className="px-2 py-1.5" style={{ color: theme.colors.textDim }}>
							Waiting for output…
						</div>
					)}
					{parsedLines.map((line, idx) => (
						<FormattedLine key={idx} line={line} theme={theme} zebra={idx % 2 === 1} />
					))}
					{stderr && (
						<div
							className="font-mono whitespace-pre-wrap break-words px-2 py-1.5"
							style={{
								color: theme.colors.error,
								borderTop: `1px solid ${theme.colors.border}`,
								fontSize: 11,
							}}
						>
							{stderr}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

interface FormattedLineProps {
	line: PeekLine;
	theme: Theme;
	zebra: boolean;
}

/**
 * Render a parsed peek line as a two-column table row: a fixed-width label
 * cell on the left (icon + type) and a flex-grow content cell on the right.
 * Zebra striping helps the eye track rows in a long log.
 */
function FormattedLine({ line, theme, zebra }: FormattedLineProps) {
	const styles: Record<
		PeekLine['type'],
		{ color: string; icon: string; label: string; italic?: boolean }
	> = {
		system: { color: theme.colors.textDim, icon: '⚙', label: 'system' },
		thinking: { color: theme.colors.textDim, icon: '💭', label: 'think', italic: true },
		tool: { color: theme.colors.accent, icon: '🔧', label: 'tool' },
		tool_result: { color: theme.colors.textDim, icon: '↳', label: 'result' },
		text: { color: theme.colors.textMain, icon: '💬', label: 'say' },
		result: { color: theme.colors.success, icon: '✓', label: 'done' },
	};
	const style = styles[line.type];
	return (
		<div
			className="flex gap-2 px-2 py-1 font-mono"
			style={{
				fontSize: 11,
				backgroundColor: zebra ? 'rgba(127,127,127,0.06)' : undefined,
				borderBottom: `1px solid ${theme.colors.border}40`,
			}}
		>
			<div
				className="flex-shrink-0 flex items-center gap-1 select-none"
				style={{
					color: style.color,
					width: 64,
					opacity: 0.85,
				}}
				title={line.type}
			>
				<span>{style.icon}</span>
				<span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5 }}>
					{style.label}
				</span>
			</div>
			<div
				className="flex-1 min-w-0 whitespace-pre-wrap break-words"
				style={{
					color: style.color,
					fontStyle: style.italic ? 'italic' : undefined,
				}}
			>
				{line.content}
			</div>
		</div>
	);
}
