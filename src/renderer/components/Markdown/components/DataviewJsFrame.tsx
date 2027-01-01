/**
 * DataviewJsFrame - the host of one `dataviewjs` block (D4, DV-11, DEV-5): an
 * isolated `<webview>` guest that runs the block's script against the vault
 * index, sized to its output and placed inline in the document.
 *
 * Isolation is enforced in MAIN (`src/main/dataview/guest-host.ts`), not here:
 * this component sets only `partition` (one in-memory session per vault root)
 * and `src` (the one guest document) on the tag. Main forces no Node,
 * contextIsolation, the OS sandbox, webSecurity, and the bridge-only preload,
 * serves the document with the D4 CSP, and denies navigation, popups, every
 * permission, and every request off the guest scheme.
 *
 * The bridge. The guest preload forwards guest messages as `ipc-message`
 * events on the tag. Every one goes through `parseSandboxMessage(raw, 'guest')`
 * and is dropped when it fails. The host answers:
 * - `query.dql` through `window.maestro.dataview.query`, the executor DQL
 *   blocks use;
 * - `io.load` through `window.maestro.dataview.readInRoot`, which checks the
 *   path again in main (realpath containment, trust);
 * - `open.link` and `toggle.task` with what `DataviewBlock` uses: the
 *   document scope's `openLink`, `openUrl`, and `toggleDataviewResultTask()`;
 * - `render.done` and `render.error` of the current run only.
 * A zoom key pressed in a focused guest comes on a channel of its own and is raised again on the tag, so the
 * surface around the block zooms as if the key had been pressed there.
 * `query.dql` and `io.load` are answered only while a run is in flight, at
 * most {@link DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT} at a time, so a script can
 * neither keep main busy after it finished nor flood it while it runs.
 *
 * A run. Once the guest is ready and the index snapshot (`dataview:jsSnapshot`,
 * refused in main unless DataviewJS is on and the root trusted) is in, the host
 * sends `run` and arms a {@link DATAVIEW_JS_INDEX_TIMEOUT_MS} watchdog for
 * the index build. The guest's first `index.ready` for the run re-arms it
 * with the script's own {@link DATAVIEW_JS_RUN_TIMEOUT_MS}; a later one is
 * ignored, so a script cannot keep its guest alive. No answer in time, or a guest process that dies, destroys the guest
 * (a new key remounts the tag) and shows the error on this block only; the
 * block then waits for a source change or Run again, rather than burning
 * another five seconds on the next save. A `dataview:changed` event for the
 * snapshot's root fetches a new snapshot (debounced) and runs the script again,
 * keeping the old output on screen, dimmed under `DataviewLoading`'s "Recalculating" pill, until the new run
 * answers. Before the first output the block shows `DataviewSkeleton`.
 *
 * Who runs. A block in a note does not run its script itself: its output belongs to
 * `src/renderer/services/dataviewBlockRenders.ts`, which outlives the block, keeps it on disk, and runs the script
 * in a hidden guest of the window's own (`DataviewJsBackgroundRun` below, rendered by `DataviewBackgroundHost`). The
 * block shows that output by sending its own guest `paint` with the HTML: no snapshot, no run. It runs the script
 * itself, "live", only where painting cannot do:
 * - in markdown that is no note (an agent's message), which keeps nothing;
 * - when the output carries no HTML (a canvas, or more than the bridge takes), or no background host is mounted;
 * - once the user clicks a control the script made (`run.live`), which has no listener in painted output.
 * A live run's output replaces the kept one, and a newer output from the service (Refresh) ends the live run.
 *
 * Mounting. A guest mounts only while the block holds one of the window's guest
 * slots, which it asks for only while near the viewport
 * (`src/renderer/services/dataviewJsGuestSlots.ts`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Theme } from '../../../types';
import {
	DATAVIEW_GUEST_URL,
	DATAVIEW_JS_INDEX_TIMEOUT_MS,
	DATAVIEW_JS_MAX_FRAME_HEIGHT,
	DATAVIEW_JS_RUN_TIMEOUT_MS,
	SANDBOX_TO_GUEST_CHANNEL,
	SANDBOX_ZOOM_KEY_CHANNEL,
	dataviewGuestPartition,
	dataviewJsGuestFailureText,
	type SandboxGuestMessage,
} from '../../../../shared/dataview';
import {
	buildPanelThemePayload,
	isPanelThemeColor,
	PANEL_THEME_CHANNEL,
} from '../../../../shared/plugins/panel-theme';
import {
	createIdleWatchdog,
	type IdleWatchdog,
} from '../../../../shared/maestro-lib/control/idle-watchdog';
import { joinPath } from '../../../../shared/formatters';
import { fontZoomForKey } from '../../../../shared/scaleRange';
import { useElementSize } from '../../../hooks/ui/useElementWidth';
import { useEventListener } from '../../../hooks/utils/useEventListener';
import { useDataviewBlockRender } from '../../../hooks/file/useDataviewBlockRender';
import {
	dataviewBlockOf,
	dataviewBlockVersion,
	needsLiveRun,
	recordDataviewJsRender,
	type DataviewJsAnswer,
	type DataviewJsRunProblem,
} from '../../../services/dataviewBlockRenders';
import type { DataviewJsJob } from '../../../services/dataviewJsBackgroundRuns';
import { toggleDataviewResultTask } from '../../../services/dataviewTaskToggle';
import { openUrl } from '../../../utils/openUrl';
import { logger } from '../../../utils/logger';
import { AlertCallout } from './AlertCallout';
import type { DataviewDocumentScope } from './DataviewDocumentContext';
import {
	DATAVIEW_REFRESH_DIM_OPACITY,
	DataviewCalculatingPill,
	DataviewSkeleton,
	useDataviewRefreshIndicator,
} from './DataviewLoading';
import {
	pushToGuest,
	useDataviewJsGuestEvents,
	useDataviewJsGuestLifecycle,
	type GuestIpcMessageEvent,
	type GuestRunBase,
	type GuestWebviewElement,
} from './dataviewJsGuestBridge';

export { DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT } from './dataviewJsGuestBridge';

const LOG_CONTEXT = 'DataviewJsFrame';

/** How far past the viewport a block starts asking for a guest (clipping scroll containers still apply). */
const NEAR_VIEWPORT_MARGIN = '600px 0px';

/** Width of the text size probe. Element sizes are whole pixels, so ten of them read a size to 0.1px. */
const FONT_SIZE_PROBE_EMS = 10;

export interface DataviewJsFrameProps {
	/** The block's script. */
	code: string;
	theme: Theme;
	/** The note the block sits in. */
	doc: DataviewDocumentScope;
}

/** Why the block shows an error instead of (or above) its output. */
type FrameProblem = DataviewJsRunProblem | { kind: 'snapshot'; message: string };

interface Run extends GuestRunBase {
	watchdog: IdleWatchdog;
	/** A `paint` of cached output rather than a run of the script. */
	painted?: boolean;
}

let blockCount = 0;
let runCount = 0;

/** The frame height for a reported output height. */
function frameHeight(height: number): number {
	return Math.ceil(Math.min(Math.max(height, 0), DATAVIEW_JS_MAX_FRAME_HEIGHT));
}

/**
 * One `dataviewjs` block's guest. A new note is a new frame: nothing of the old note's guest, snapshot, or run
 * carries over.
 */
export function DataviewJsFrame(props: DataviewJsFrameProps) {
	const { agentId, filePath } = props.doc;
	return <DataviewJsGuestFrame key={`${agentId}\0${filePath}`} {...props} />;
}

/** One run of a block's script in the background: a guest nobody sees, which settles `job` and is done. */
export function DataviewJsBackgroundRun({ job, theme }: { job: DataviewJsJob; theme: Theme }) {
	const { agentId, filePath, contentHash } = job.block;
	const doc = useMemo<DataviewDocumentScope>(
		() => ({ agentId, filePath, contentHash, openLink: () => {} }),
		[agentId, filePath, contentHash]
	);
	return <DataviewJsGuestFrame code={job.block.source} theme={theme} doc={doc} job={job} />;
}

function DataviewJsGuestFrame({
	code,
	theme,
	doc,
	job,
}: DataviewJsFrameProps & {
	/** Set for a background run: the frame runs the script once and settles the job. */
	job?: DataviewJsJob;
}) {
	const blockId = useMemo(() => `block-${++blockCount}`, []);
	const containerRef = useRef<HTMLDivElement>(null);
	/** What stopped the last run; a refused snapshot is shown from `snapshotError` instead. */
	const [runProblem, setProblem] = useState<FrameProblem | null>(null);
	/** After a timeout, crash, or failed load: no run until the source changes or the user asks. */
	const [halted, setHalted] = useState(false);
	/** The last output height the guest reported; null before the first output and after a failure. */
	const [height, setHeight] = useState<number | null>(null);
	/** Bumped to run again with the same snapshot (a task toggle that did not write). */
	const [rerunToken, setRerunToken] = useState(0);
	/** A run was sent and has not settled: drives the "Recalculating" look over output already on screen. */
	const [running, setRunning] = useState(false);

	// --- The block's output, which the render service owns. ---
	const { filePath, agentId, contentHash } = doc;
	const block = useMemo(
		() => dataviewBlockOf({ agentId, filePath, contentHash }, 'dataviewjs', code),
		[agentId, filePath, contentHash, code]
	);
	const shared = !job && dataviewBlockVersion(block) !== null;
	const [wentLive, setWentLive] = useState(false);
	const live = !shared || wentLive;
	const {
		data: kept,
		error: renderError,
		loading: waiting,
		refreshing: rendering,
		refresh: renderAgain,
	} = useDataviewBlockRender<DataviewJsAnswer>(shared ? block : null, { follow: !live });
	/** The kept output to paint, or null while there is none or the block runs the script itself. */
	const cached = !live && kept && kept.html !== null ? kept : null;
	const paintHtml = cached?.html ?? null;

	// Going live, and back: a newer output than the one the block went live over (or rendered itself) ends it.
	const liveOverRef = useRef<number | null>(null);
	const goLive = useCallback(() => {
		liveOverRef.current = kept?.renderedAt ?? null;
		setWentLive(true);
	}, [kept]);
	const mustGoLive = !live && needsLiveRun(kept);
	useEffect(() => {
		if (mustGoLive) goLive();
	}, [mustGoLive, goLive]);
	const keptAt = kept?.renderedAt ?? null;
	useEffect(() => {
		if (!wentLive || keptAt === null || keptAt === liveOverRef.current) return;
		liveOverRef.current = keptAt;
		if (!needsLiveRun(kept)) setWentLive(false);
		// A refresh. Another block's own live run is no reason to run: two views of one note would never stop.
		else if (!kept?.ranInBlock) setRerunToken((token) => token + 1);
	}, [wentLive, keptAt, kept]);

	// A new output is worth a fresh try, whatever stopped this block's guest over the last one.
	useEffect(() => {
		if (keptAt === null) return;
		setHalted(false);
		setProblem(null);
	}, [keptAt]);

	// The room the output took when it was rendered, until this guest has measured it.
	const paintHeight = cached?.height ?? null;
	useEffect(() => {
		if (!live) setHeight(paintHeight === null ? null : frameHeight(paintHeight));
	}, [live, paintHeight, paintHtml]);

	const lifecycle = useDataviewJsGuestLifecycle<Run>({
		doc,
		// A guest slot is for a guest: a block that still waits for its output takes none.
		active: live || cached !== null,
		fetchSnapshot: live,
		oneOff: job !== undefined,
		containerRef,
		rootMargin: NEAR_VIEWPORT_MARGIN,
		onSettleRun: (run) => {
			// A settled run that was replaced already has its successor running; only the current one stops the look.
			if (lifecycle.runRef.current === run || lifecycle.runRef.current === null) setRunning(false);
		},
	});
	const {
		hasSlot,
		snapshot,
		snapshotError,
		snapshotRef,
		guestKey,
		setGuestKey,
		webview,
		attachWebview,
		ready,
		runRef,
		settleRun,
	} = lifecycle;

	/** Hand the end of a live run to whoever keeps it: the job that asked for it, or the block's kept output. */
	const report = (
		output: Pick<DataviewJsAnswer, 'html' | 'height'> | null,
		problem: DataviewJsRunProblem | null
	): void => {
		const origin = snapshotRef.current;
		if (!origin) {
			job?.fail('DataviewJS: the script lost its vault index before it finished.');
			return;
		}
		// A block that failed while live says so itself; what is kept stays the last good output.
		if (!job && (!shared || !output)) return;
		const { omittedListPages } = origin.result;
		const answer: DataviewJsAnswer = {
			root: origin.root,
			sshRemoteId: origin.sshRemoteId,
			path: origin.path,
			revision: origin.revision,
			renderedAt: Date.now(),
			html: output?.html ?? null,
			height: output?.height ?? 0,
			...(omittedListPages === undefined ? {} : { omittedListPages }),
			problem,
		};
		if (job) {
			job.settle(answer);
			return;
		}
		liveOverRef.current = answer.renderedAt;
		recordDataviewJsRender(block, { ...answer, ranInBlock: true });
	};
	const reportRef = useRef(report);
	reportRef.current = report;
	useEffect(() => {
		if (job && snapshotError !== null) job.fail(snapshotError);
	}, [job, snapshotError]);

	/** Throw the guest away (a new key remounts the tag) and wait for a source change or Run again. */
	const stopGuest = useCallback(
		(next: DataviewJsRunProblem) => {
			const run = runRef.current;
			if (run) settleRun(run);
			// Nothing may answer for the abandoned run any more, not even a late message.
			runRef.current = null;
			setProblem(next);
			setHalted(true);
			setHeight(null);
			setGuestKey((key) => key + 1);
			reportRef.current(null, next);
		},
		[runRef, settleRun, setGuestKey]
	);

	/**
	 * A watchdog that stops the guest when the run `current()` returns is still the current one, unsettled, and
	 * has gone `idleMs` without an answer. A thunk, so a run can arm its first watchdog as it is built.
	 */
	const runWatchdog = useCallback(
		(idleMs: number, current: () => Run): IdleWatchdog =>
			createIdleWatchdog({
				idleMs,
				onIdle: () => {
					const run = current();
					if (runRef.current !== run || run.settled) return;
					logger.warn(`A DataviewJS script in ${doc.filePath} timed out`, LOG_CONTEXT);
					stopGuest({ kind: 'timeout' });
				},
			}),
		[doc.filePath, runRef, stopGuest]
	);

	const refusal = live ? snapshotError : kept === undefined && !waiting ? renderError : null;
	const problem: FrameProblem | null =
		refusal !== null
			? { kind: 'snapshot', message: refusal }
			: // What stopped the background run stays said until the next one starts.
				(runProblem ?? (live || rendering ? null : (kept?.problem ?? null)));

	/** Where links and task toggles resolve: the snapshot of a live run, else the cached output's root. */
	const originFor = useCallback(() => {
		const live = snapshotRef.current;
		if (live) return live;
		return cached
			? { root: cached.root, sshRemoteId: cached.sshRemoteId, path: cached.path, revision: -1 }
			: null;
	}, [snapshotRef, cached]);

	// --- Guest lifecycle: theme, crash, failed load, and validated IPC messages. ---
	// The guest paints its own page, so it takes the color of the surface it sits on.
	const surfaceColor = doc.background ?? theme.colors.bgMain;
	// Nothing of the document's CSS reaches the guest, so it is told the text size around it. Measured, not
	// passed down: every zoom and typography setting of every surface ends up in it.
	const fontSizeProbeRef = useRef<HTMLSpanElement>(null);
	const probedFontSize = useElementSize(fontSizeProbeRef).width / FONT_SIZE_PROBE_EMS;
	const fontSizeRef = useRef<number | undefined>(undefined);
	// A hidden document measures 0: keep the last real size.
	if (probedFontSize > 0) fontSizeRef.current = probedFontSize;
	const fontSizePx = fontSizeRef.current;
	const themePayload = useMemo(
		() => ({
			...buildPanelThemePayload({ ...theme, colors: { ...theme.colors, bgMain: surfaceColor } }),
			fontSizePx,
		}),
		[theme, surfaceColor, fontSizePx]
	);

	useEffect(() => {
		if (ready && webview) pushToGuest(webview, PANEL_THEME_CHANNEL, themePayload);
	}, [ready, webview, themePayload]);

	useEventListener(
		'ipc-message',
		(event) => {
			const { channel, args } = event as GuestIpcMessageEvent;
			const key = args?.[0];
			if (channel !== SANDBOX_ZOOM_KEY_CHANNEL || typeof key !== 'string') return;
			if (fontZoomForKey(key) === undefined) return;
			webview?.dispatchEvent(
				new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
			);
		},
		{ target: webview }
	);

	useEventListener('render-process-gone', () => stopGuest({ kind: 'crashed' }), {
		target: webview,
	});

	// --- Runs: every new snapshot, source, or guest runs the script again, unless halted. ---
	const codeRef = useRef(code);
	useEffect(() => {
		if (codeRef.current === code) return;
		codeRef.current = code;
		// A changed script deserves a fresh try, whatever stopped the last one.
		setHalted(false);
		setProblem(null);
	}, [code]);

	useEffect(() => {
		if (!ready || !webview || !snapshot || halted) return;
		const previous = runRef.current;
		if (previous) settleRun(previous);
		const runId = `run-${++runCount}`;
		const run: Run = {
			runId,
			guest: webview,
			settled: false,
			indexed: false,
			watchdog: runWatchdog(DATAVIEW_JS_INDEX_TIMEOUT_MS, () => run),
		};
		runRef.current = run;
		const sent = pushToGuest(webview, SANDBOX_TO_GUEST_CHANNEL, {
			type: 'run',
			runId,
			blockId,
			source: code,
			thisPath: snapshot.path,
			snapshot: snapshot.result,
		});
		// The guest went away before it took the run; its replacement's dom-ready runs again.
		if (sent) setRunning(true);
		else settleRun(run);
	}, [ready, webview, snapshot, code, halted, rerunToken, blockId, runRef, settleRun, runWatchdog]);

	// A cache hit: paint its HTML into the guest instead of running the script.
	useEffect(() => {
		// A live run that just ended still holds its snapshot; the run is dropped with it, so paint after that.
		if (paintHtml === null || snapshot || !ready || !webview || halted) return;
		const previous = runRef.current;
		if (previous) settleRun(previous);
		const runId = `run-${++runCount}`;
		const run: Run = {
			runId,
			guest: webview,
			settled: false,
			indexed: true,
			painted: true,
			watchdog: runWatchdog(DATAVIEW_JS_RUN_TIMEOUT_MS, () => run),
		};
		runRef.current = run;
		const sent = pushToGuest(webview, SANDBOX_TO_GUEST_CHANNEL, {
			type: 'paint',
			runId,
			blockId,
			html: paintHtml,
		});
		if (!sent) settleRun(run);
	}, [
		paintHtml,
		ready,
		webview,
		halted,
		snapshot,
		rerunToken,
		blockId,
		runRef,
		settleRun,
		runWatchdog,
	]);

	/** Whether a render answer is for `run`, from the guest the run was sent to, for this block. */
	const answersRun = (
		run: Run,
		guest: GuestWebviewElement,
		answer: { blockId: string; runId: string }
	) => run.guest === guest && answer.blockId === blockId && answer.runId === run.runId;

	useDataviewJsGuestEvents(lifecycle, {
		doc,
		logContext: LOG_CONTEXT,
		onLoadFailed: () => {
			// The guest stays: a remount here would fail the same way, over and over. Run again remounts it.
			setProblem({ kind: 'loadFailed' });
			setHalted(true);
			report(null, { kind: 'loadFailed' });
		},
		onIndexReady: (run) => {
			run.watchdog.disarm();
			run.watchdog = runWatchdog(DATAVIEW_JS_RUN_TIMEOUT_MS, () => run);
		},
		onMessage: (guest: GuestWebviewElement, message: SandboxGuestMessage, run: Run | null) => {
			switch (message.type) {
				case 'render.done': {
					if (!run || !answersRun(run, guest, message)) return;
					// Later ones for the same run only say that the output changed height.
					const first = !run.settled;
					settleRun(run);
					setProblem(null);
					setHeight(frameHeight(message.height));
					if (first && !run.painted) {
						report({ html: message.html ?? null, height: message.height }, null);
					}
					return;
				}
				case 'render.error':
					if (!run || !answersRun(run, guest, message)) return;
					settleRun(run);
					setProblem({ kind: 'script', message: message.message });
					setHeight(null);
					report(null, { kind: 'script', message: message.message });
					return;
				case 'run.live':
					if (!live) goLive();
					return;
				case 'open.link': {
					if (message.kind === 'url') {
						openUrl(message.url, { ctrlKey: message.newTab });
						return;
					}
					const origin = originFor();
					if (origin)
						doc.openLink(joinPath(origin.root, message.path), { openInNewTab: message.newTab });
					return;
				}
				case 'toggle.task': {
					const origin = originFor();
					if (!origin) return;
					void toggleDataviewResultTask(doc.toggleOwnTask, origin, {
						path: message.path,
						line: message.line,
						text: message.text,
					}).then((written) => {
						// The guest flipped the box already. A write reaches the block as a change of the vault;
						// without one, the same output again puts the truth back.
						if (!written) setRerunToken((token) => token + 1);
					});
					return;
				}
			}
		},
	});

	const runAgain = useCallback(() => {
		setProblem(null);
		setHalted(false);
		setHeight(null);
		setGuestKey((key) => key + 1);
		// A guest that failed to paint paints again; a script that was stopped runs again.
		if (!live && !cached) void renderAgain();
	}, [setGuestKey, live, cached, renderAgain]);

	const partition = snapshot
		? dataviewGuestPartition(snapshot.root, snapshot.sshRemoteId)
		: cached
			? dataviewGuestPartition(cached.root, cached.sshRemoteId)
			: null;
	const mountGuest = hasSlot && partition !== null;
	const omittedListPages = snapshot?.result.omittedListPages ?? cached?.omittedListPages ?? 0;
	const background = isPanelThemeColor(surfaceColor) ? surfaceColor : 'transparent';
	// Output on screen and a run re-computing it: keep the output, dimmed, under the "Recalculating" pill.
	const refreshShown = useDataviewRefreshIndicator(
		(running || rendering) && height !== null && !problem
	);

	return (
		<div
			ref={containerRef}
			className="dataview dataview-js"
			data-dataview-js-block=""
			data-dataview-refreshing={refreshShown ? '' : undefined}
			aria-busy={refreshShown || undefined}
			style={{ margin: '0.5em 0', position: 'relative' }}
		>
			{/* Clipped to nothing, so the probe never adds to what the document scrolls. */}
			<span
				aria-hidden="true"
				style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden' }}
			>
				<span
					ref={fontSizeProbeRef}
					data-dataview-font-probe=""
					style={{ display: 'block', width: `${FONT_SIZE_PROBE_EMS}em` }}
				/>
			</span>
			{refreshShown && <DataviewCalculatingPill theme={theme} label="Recalculating" />}
			{problem && <DataviewJsProblem problem={problem} theme={theme} onRunAgain={runAgain} />}
			{!problem && height === null && (
				<DataviewSkeleton theme={theme} ariaLabel="Running DataviewJS" />
			)}
			{mountGuest ? (
				<webview
					key={`${partition}:${guestKey}`}
					ref={attachWebview}
					partition={partition}
					src={DATAVIEW_GUEST_URL}
					title="DataviewJS output"
					style={{
						// `flex`, as Electron's own style sets it: with `block` the guest's viewport stays 150px high
						// and everything below that is cut off.
						display: 'flex',
						width: '100%',
						// At least 1px, so Chromium never treats the guest as hidden and throttles it.
						height: `${Math.max(1, height ?? 0)}px`,
						border: 0,
						backgroundColor: background,
						opacity: refreshShown ? DATAVIEW_REFRESH_DIM_OPACITY : 1,
						transition: 'opacity 150ms ease',
					}}
				/>
			) : (
				height !== null && <div data-dataview-js-spacer="" style={{ height: `${height}px` }} />
			)}
			{omittedListPages > 0 && (
				<div
					data-dataview-js-trimmed=""
					className="text-xs"
					style={{ color: theme.colors.textDim, marginTop: '0.25em' }}
				>
					{`Tasks and lists of ${omittedListPages} large ${omittedListPages === 1 ? 'page were' : 'pages were'} left out to keep this script fast.`}
				</div>
			)}
		</div>
	);
}

function DataviewJsProblem({
	problem,
	theme,
	onRunAgain,
}: {
	problem: FrameProblem;
	theme: Theme;
	onRunAgain: () => void;
}) {
	const canRunAgain = problem.kind !== 'script' && problem.kind !== 'snapshot';
	const message =
		problem.kind === 'script' || problem.kind === 'snapshot'
			? problem.message
			: dataviewJsGuestFailureText(problem.kind);
	return (
		<AlertCallout type="caution" theme={theme}>
			<div
				data-dataview-error=""
				data-dataview-js-problem={problem.kind}
				style={{
					whiteSpace: 'pre-wrap',
					fontFamily: 'var(--maestro-font-mono, ui-monospace, SFMono-Regular, monospace)',
					fontSize: '0.85em',
				}}
			>
				{message}
			</div>
			{canRunAgain && (
				<button
					type="button"
					onClick={onRunAgain}
					className="mt-2 px-2 py-0.5 rounded text-xs"
					style={{ border: `1px solid ${theme.colors.border}`, color: theme.colors.textMain }}
				>
					Run again
				</button>
			)}
		</AlertCallout>
	);
}
