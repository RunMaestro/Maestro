import {
	useState,
	useEffect,
	useCallback,
	useRef,
	useMemo,
	forwardRef,
	useImperativeHandle,
} from 'react';
import { RefreshCw, Save, Clock, Copy, Check, Bot, History, ScanEye, Timer } from 'lucide-react';
import rehypeSlug from 'rehype-slug';
import { Spinner } from '../ui/Spinner';
import { FontScaleControl } from '../ui/FontScaleControl';
import { useFontScale } from '../../hooks/ui/useFontScale';
import type { Theme } from '../../types';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { RichOverview } from './RichOverview';
import type { TabFocusHandle } from './OverviewTab';
import { NarrativeParseError } from './NarrativeParseError';
import { useNarrativeGroupLookup } from './useNarrativeGroupLookup';
import { SaveMarkdownModal } from '../SaveMarkdownModal';
import { TocOverlay, computeTocWidth } from '../Toc';
import { buildRichTocEntries, buildPlainTocEntries } from './directorNotesToc';
import { useTocOverlay } from '../../hooks/ui/useTocOverlay';
import { useSettings } from '../../hooks/settings/useSettings';
import { generateTerminalProseStyles } from '../../utils/markdownConfig';
import { safeClipboardWrite } from '../../utils/clipboard';
import { copyTextWithFlash } from '../../utils/inlineCodeCopy';
import { formatNumber } from '../../../shared/formatters';
import {
	isExplicitSynopsisProvider,
	synopsisProviderChoice,
} from '../../../shared/directorNotesProvider';
import { notifyToast } from '../../stores/notificationStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import { canOpenComputerHistory } from '../../utils/computerHistoryAvailability';
import { INCLUDE_COMPUTER_HISTORY_COPY } from './computerHistoryCopy';
import { safeStorageGet, safeStorageSet } from '../../utils/safeLocalStorage';
import {
	looksLikeStructuredOutput,
	narrativeToMarkdown,
	STRUCTURED_OUTPUT_UNPARSED_MESSAGE,
	type DirectorNotesNarrative,
} from '../../../shared/directorNotesNarrative';
import type { SynopsisStats } from '../../../shared/directorNotesTypes';
import {
	_resetSynopsisCacheForTesting,
	getActiveSynopsisGeneration,
	getCachedSynopsis,
	hasCachedSynopsis,
	setActiveSynopsisGeneration,
	setCachedSynopsis,
} from './synopsisCache';

interface AIOverviewTabProps {
	theme: Theme;
	onSynopsisReady?: () => void;
	/** A generation run started (first open or Regenerate). */
	onSynopsisStart?: () => void;
	/** A generation run failed. Receives the message the error banner shows. */
	onSynopsisError?: (error: string) => void;
}

// Font-scale zoom for the rendered synopsis. Stored as an em multiplier so the
// em-based prose styles scale proportionally, and persisted (by useFontScale)
// so the chosen size is remembered across opens of Director's Notes.
const FONT_SCALE_STORAGE_KEY = 'directorNotes.fontScale';

// Rich vs Plain reading mode for the AI Overview. Rich is a widget dashboard
// (stat cards, timeline, breakdowns) rendered from deterministic data. Plain
// reproduces the pre-Rich-Mode reading experience: a markdown synopsis. The
// agent now emits the structured JSON narrative, so Plain Mode (and Copy/Save)
// render `narrativeToMarkdown(narrative)` rather than the raw JSON string,
// falling back to the raw `synopsis` for legacy/no-data/parse-failure results.
//
// Mode resolution layers two sources: the persisted `directorNotesSettings.
// defaultMode` is the baseline default (a real product setting), and the
// localStorage key below is a transient per-session override that the in-tab
// toggle writes. The override wins when present; otherwise we fall back to the
// persisted default, then to 'rich'.
const VIEW_MODE_STORAGE_KEY = 'directorNotes.viewMode';
type ViewMode = 'rich' | 'plain';
const VIEW_MODE_DEFAULT: ViewMode = 'rich';

function loadViewMode(persistedDefault: ViewMode): ViewMode {
	const raw = safeStorageGet(VIEW_MODE_STORAGE_KEY);
	return raw === 'rich' || raw === 'plain' ? raw : persistedDefault;
}

/**
 * Gives Plain-mode headings the `id`s the table of contents scrolls to. Module
 * scope so the plugin array is referentially stable across renders (a fresh
 * array would rebuild the markdown processor on every render).
 */
const MARKDOWN_SLUG_PLUGINS = [rehypeSlug];

// Re-export cache helpers for backwards compatibility with tests/consumers.
export { _resetSynopsisCacheForTesting as _resetCacheForTesting, hasCachedSynopsis };

/**
 * Fire a toast when synopsis completes while the modal is closed. Skipped when
 * Director's Notes was switched off while the synopsis was generating: the
 * toast would advertise (and its click would open) a disabled feature.
 */
function fireSynopsisReadyToast() {
	if (useSettingsStore.getState().encoreFeatures?.directorNotes !== true) return;
	notifyToast({
		type: 'success',
		title: "Director's Notes",
		message: 'AI Synopsis is ready. Click to view.',
		dismissible: true,
		onClick: () => {
			useModalStore.getState().openModal('directorNotes', { initialTab: 'ai-overview' });
		},
	});
}

export const AIOverviewTab = forwardRef<TabFocusHandle, AIOverviewTabProps>(function AIOverviewTab(
	{ theme, onSynopsisReady, onSynopsisStart, onSynopsisError },
	ref
) {
	const {
		directorNotesSettings,
		setDirectorNotesSettings,
		encoreFeatures,
		bionifyReadingMode,
		shortcuts,
	} = useSettings();
	// Desktop only, and only while Computer History is on.
	const computerHistoryOffered = canOpenComputerHistory(encoreFeatures);
	const usesComputerHistory = directorNotesSettings.includeComputerHistory === true;
	// Agent -> group mapping used to bucket the narrative bullets.
	const groupLookup = useNarrativeGroupLookup();
	const initialCached = getCachedSynopsis();
	const [lookbackDays, setLookbackDays] = useState(directorNotesSettings.defaultLookbackDays);
	const [synopsis, setSynopsis] = useState<string>(initialCached?.content ?? '');
	// Structured narrative and its overt parse-failure detail, both derived from
	// the synopsis result. BOTH reading modes render from the narrative: Rich as
	// section cards, Plain as markdown prose. `narrativeRecovery` is set when the
	// narrative had to be salvaged, and drives the partial-recovery banner.
	const [narrative, setNarrative] = useState<DirectorNotesNarrative | null>(
		initialCached?.narrative ?? null
	);
	const [narrativeError, setNarrativeError] = useState<string | null>(
		initialCached?.narrativeError ?? null
	);
	const [narrativeRecovery, setNarrativeRecovery] = useState<string | null>(
		initialCached?.narrativeRecovery ?? null
	);
	const [generatedAt, setGeneratedAt] = useState<number | null>(initialCached?.generatedAt ?? null);
	const [isGenerating, setIsGenerating] = useState(false);
	const [showSaveModal, setShowSaveModal] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [stats, setStats] = useState<SynopsisStats | null>(initialCached?.stats ?? null);
	const fontScaleControl = useFontScale(FONT_SCALE_STORAGE_KEY);
	const { fontScale } = fontScaleControl;
	// Baseline default from the persisted setting; the localStorage override
	// (written by the in-tab toggle) layers on top of it.
	const [viewMode, setViewMode] = useState<ViewMode>(() =>
		loadViewMode(directorNotesSettings.defaultMode ?? VIEW_MODE_DEFAULT)
	);
	const mountedRef = useRef(true);
	/** Scrollable notes region: the TOC's scroll target and keyboard host. */
	const contentRef = useRef<HTMLDivElement>(null);

	// Switch reading mode and persist the choice.
	const changeViewMode = useCallback((mode: ViewMode) => {
		setViewMode(mode);
		safeStorageSet(VIEW_MODE_STORAGE_KEY, mode);
	}, []);

	// Three paths consume a synopsis result (fresh generation, attaching to an
	// in-flight run, restoring the cache) and each has to apply the same narrative
	// triple. Applying it in one place is what keeps a surface from silently
	// missing a field.
	const applyNarrative = useCallback(
		(source: {
			narrative?: DirectorNotesNarrative | null;
			narrativeError?: string | null;
			narrativeRecovery?: string | null;
		}) => {
			setNarrative(source.narrative ?? null);
			setNarrativeError(source.narrativeError ?? null);
			setNarrativeRecovery(source.narrativeRecovery ?? null);
		},
		[]
	);
	const isGeneratingRef = useRef(false);

	// Base prose styling for the Plain-mode markdown block. (Rich mode frames the
	// narrative inside RichOverview, which injects its own base prose styles.)
	const proseStyles = generateTerminalProseStyles(theme, '.director-notes-content');

	// Font-scale override, injected at the content-container level so every
	// reading surface under it picks the zoom up.
	//
	// Prose: MarkdownRenderer's root `.prose` carries Tailwind's `text-sm`
	// (0.875rem, an absolute rem unit), which would otherwise pin the base font
	// size and ignore the zoom control. Overriding it with a scaled size lets the
	// em-based prose children scale proportionally.
	//
	// Narrative: Rich Mode draws its bullets as widgets rather than prose, so the
	// `.prose` rule never reaches them and the control read as broken there. Each
	// utility class the narrative uses gets its own ABSOLUTE scaled size (rather
	// than an em chain off a scaled root) so nesting cannot compound the zoom. The
	// two-class selectors outrank Tailwind's single-class utilities without
	// `!important`. Rich Mode's stat cards and charts stay fixed on purpose: they
	// are chrome around the reading text, not the reading text.
	const proseScaleRule = [
		`.director-notes-content .prose { font-size: calc(0.875rem * ${fontScale}) !important; }`,
		`.director-notes-narrative { font-size: calc(0.875rem * ${fontScale}); }`,
		`.director-notes-narrative .text-sm { font-size: calc(0.875rem * ${fontScale}); }`,
		`.director-notes-narrative .text-xs { font-size: calc(0.75rem * ${fontScale}); }`,
		`.director-notes-narrative .text-\\[0\\.65rem\\] { font-size: calc(0.65rem * ${fontScale}); }`,
	].join('\n');

	// Format generation duration for display
	const formatDurationMs = (ms: number): string => {
		const totalSeconds = Math.floor(ms / 1000);
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		if (minutes > 0) return `${minutes}m ${seconds}s`;
		return `${seconds}s`;
	};

	// Format the generation timestamp
	const formatGeneratedAt = (timestamp: number): string => {
		const date = new Date(timestamp);
		return date.toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit',
		});
	};

	// Does the raw output claim to be the structured narrative? This is the
	// discriminator for what a MISSING narrative means. The handler already
	// makes the same call, but this recomputes it locally on purpose: the
	// narrative fields also arrive from the module-level synopsis cache, which
	// can hold a result produced before this logic existed. Deriving the shape
	// from the synopsis itself is what makes the no-raw-JSON invariant hold no
	// matter where the content came from.
	const isStructuredShaped = useMemo(() => looksLikeStructuredOutput(synopsis ?? ''), [synopsis]);

	// Human-readable markdown for Plain Mode, Copy, and Save. A parsed narrative
	// becomes prose. Otherwise the raw string IS the report (a markdown synopsis
	// from a markdown-contract prompt, or the no-history message) - unless it is
	// JSON-shaped, in which case there is no readable report to show and the
	// parse-error banner takes over. Empty rather than raw JSON: dumping the
	// object into the markdown renderer is the wall-of-JSON regression itself.
	// Bullets bucket by group (or agent) here too, so Plain Mode, Copy, and Save
	// read the same way Rich Mode does rather than as one flat list.
	const plainContent = useMemo(
		() =>
			narrative
				? narrativeToMarkdown(narrative, { groupLookup })
				: isStructuredShaped
					? ''
					: synopsis,
		[narrative, synopsis, isStructuredShaped, groupLookup]
	);

	// --- Table of contents ---------------------------------------------------
	// Same control, hotkey, and keyboard behavior as the File Preview's, from
	// the shared `components/Toc` library. Both reading modes offer the same
	// jump list; only the anchors differ (rendered heading ids in Plain, section
	// card ids in Rich).
	const tocEntries = useMemo(
		() =>
			viewMode === 'rich' ? buildRichTocEntries(narrative) : buildPlainTocEntries(plainContent),
		[viewMode, narrative, plainContent]
	);
	const tocWidth = useMemo(() => computeTocWidth(tocEntries), [tocEntries]);

	const toc = useTocOverlay({
		shortcuts,
		containerRef: contentRef,
		enabled: tocEntries.length > 0,
	});

	const scrollContentToBoundary = useCallback((direction: 'top' | 'bottom') => {
		const container = contentRef.current;
		if (!container) return;
		container.scrollTo({
			top: direction === 'top' ? 0 : container.scrollHeight,
			behavior: 'smooth',
		});
	}, []);

	// The TOC hotkey reaches the hook via the content region's own keydown, which
	// is why the modal focuses THIS element (through the handle below) rather
	// than an ancestor wrapper: a key pressed on an ancestor bubbles up, never
	// down into here.
	const handleContentKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			toc.handleKeyDown(e);
		},
		[toc]
	);

	// The modal owns Escape (it's a layer-stack modal) and delegates to the
	// active tab first, so closing the TOC takes priority over closing the modal.
	useImperativeHandle(
		ref,
		() => ({
			focus: () => contentRef.current?.focus(),
			onEscape: () => toc.closeIfOpen(),
		}),
		[toc]
	);

	// Copy the readable synopsis markdown to clipboard
	const copyToClipboard = useCallback(async () => {
		if (!plainContent) return;
		const ok = await safeClipboardWrite(plainContent);
		if (ok) {
			setCopied(true);
			setTimeout(() => setCopied(false), 2000);
		}
	}, [plainContent]);

	// A failure must reach the modal header too. Without it the AI Overview tab
	// stays disabled behind a spinner, which hides this error and the Regenerate
	// button that recovers from it (e.g. after switching providers on a usage limit).
	const reportError = useCallback(
		(message: string) => {
			setError(message);
			onSynopsisError?.(message);
		},
		[onSynopsisError]
	);

	// Generate synopsis - the handler reads history files directly via file paths,
	// so the renderer only needs to make a single IPC call.
	const generateSynopsis = useCallback(async () => {
		setIsGenerating(true);
		isGeneratingRef.current = true;
		setError(null);
		onSynopsisStart?.();

		// Under auto-selection the provider is decided in the main process, and a
		// local model runs no provider at all, so the per-provider overrides stored
		// here (they belong to the MANUAL pick) are sent only for that pick -
		// applying one provider's custom path or args to a different binary is
		// worse than sending nothing.
		const providerChoice = synopsisProviderChoice(directorNotesSettings);
		const useCustomConfig = isExplicitSynopsisProvider(providerChoice);
		const ipcPromise = window.maestro.directorNotes.generateSynopsis({
			lookbackDays,
			provider: providerChoice,
			customPath: useCustomConfig ? directorNotesSettings.customPath : undefined,
			customArgs: useCustomConfig ? directorNotesSettings.customArgs : undefined,
			customEnvVars: useCustomConfig ? directorNotesSettings.customEnvVars : undefined,
		});
		setActiveSynopsisGeneration(ipcPromise);

		try {
			const result = await ipcPromise;

			// Always cache regardless of mount state so result is available next open
			if (result.success) {
				const ts = result.generatedAt ?? Date.now();
				setCachedSynopsis({
					content: result.synopsis,
					generatedAt: ts,
					lookbackDays,
					stats: result.stats,
					narrative: result.narrative ?? null,
					narrativeError: result.narrativeError ?? null,
					narrativeRecovery: result.narrativeRecovery ?? null,
				});
			}

			// If component unmounted while generating, fire a toast notification
			if (!mountedRef.current) {
				if (result.success) {
					fireSynopsisReadyToast();
				}
				return;
			}

			if (result.success) {
				const ts = result.generatedAt ?? Date.now();
				setSynopsis(result.synopsis);
				applyNarrative(result);
				setGeneratedAt(ts);
				setStats(result.stats ?? null);
				onSynopsisReady?.();
			} else {
				reportError(result.error || 'Failed to generate synopsis');
			}
		} catch (err) {
			if (!mountedRef.current) return;
			reportError(err instanceof Error ? err.message : 'Failed to generate synopsis');
		} finally {
			// Only clear if this is still the active generation (not overwritten by Regenerate)
			if (getActiveSynopsisGeneration() === ipcPromise) {
				setActiveSynopsisGeneration(null);
			}
			isGeneratingRef.current = false;
			if (mountedRef.current) {
				setIsGenerating(false);
			}
		}
	}, [
		lookbackDays,
		directorNotesSettings,
		onSynopsisReady,
		onSynopsisStart,
		reportError,
		applyNarrative,
	]);

	// On mount: use cache if available, attach to in-flight generation, or start fresh
	useEffect(() => {
		mountedRef.current = true;
		const cached = getCachedSynopsis();
		const existingPromise = getActiveSynopsisGeneration();
		if (cached) {
			setSynopsis(cached.content);
			applyNarrative(cached);
			setGeneratedAt(cached.generatedAt);
			setStats(cached.stats ?? null);
			setLookbackDays(cached.lookbackDays);
			onSynopsisReady?.();
		} else if (existingPromise) {
			// A generation is already in flight (started before modal was closed).
			// Attach to it instead of starting a duplicate.
			setIsGenerating(true);
			isGeneratingRef.current = true;

			existingPromise
				.then((result) => {
					if (!mountedRef.current) return;
					if (result.success) {
						const ts = result.generatedAt ?? Date.now();
						setSynopsis(result.synopsis);
						applyNarrative(result);
						setGeneratedAt(ts);
						setStats(result.stats ?? null);
						const updatedCache = getCachedSynopsis();
						if (updatedCache) setLookbackDays(updatedCache.lookbackDays);
						onSynopsisReady?.();
					} else {
						reportError(result.error || 'Failed to generate synopsis');
					}
				})
				.catch((err) => {
					if (!mountedRef.current) return;
					reportError(err instanceof Error ? err.message : 'Failed to generate synopsis');
				})
				.finally(() => {
					isGeneratingRef.current = false;
					if (mountedRef.current) {
						setIsGenerating(false);
					}
				});
		} else {
			generateSynopsis();
		}
		return () => {
			mountedRef.current = false;
		};
	}, []); // Only on mount

	return (
		<div className="flex flex-col h-full">
			{/* Header: Controls */}
			<div
				className="shrink-0 p-4 border-b flex items-center gap-4 flex-wrap"
				style={{ borderColor: theme.colors.border }}
			>
				{/* Lookback slider */}
				<div className="flex items-center gap-3 flex-1 min-w-[200px]">
					<label
						htmlFor="director-notes-lookback"
						className="text-xs font-bold whitespace-nowrap"
						style={{ color: theme.colors.textMain }}
					>
						Lookback: {lookbackDays} days
					</label>
					<input
						id="director-notes-lookback"
						type="range"
						min={1}
						max={90}
						value={lookbackDays}
						onChange={(e) => setLookbackDays(Number(e.target.value))}
						className="focus-ring rounded flex-1"
						style={{ accentColor: theme.colors.accent }}
						aria-label={`Lookback window: ${lookbackDays} days`}
					/>
				</div>

				{/* Generated at timestamp - stays visible during regeneration */}
				{generatedAt && (
					<div className="flex items-center gap-1.5" style={{ color: theme.colors.textDim }}>
						<Clock className="w-3 h-3" />
						<span className="text-xs">{formatGeneratedAt(generatedAt)}</span>
					</div>
				)}

				{/* Rich/Plain mode toggle - segmented control. Rich is the default
				    widget dashboard; Plain is today's exact markdown view. */}
				<div
					className="flex items-center rounded overflow-hidden"
					style={{ border: `1px solid ${theme.colors.border}` }}
					role="group"
					aria-label="Reading mode"
				>
					{(['rich', 'plain'] as ViewMode[]).map((mode) => {
						const active = viewMode === mode;
						return (
							<button
								key={mode}
								type="button"
								onClick={() => changeViewMode(mode)}
								aria-pressed={active}
								// Inset ring (the wrapper is rounded + overflow-hidden, so an
								// outset ring would be clipped). On the active segment the ring
								// rides an accent fill, so use the contrasting accentForeground.
								className="focus-ring-inset px-3 py-1.5 text-xs font-medium capitalize transition-colors"
								style={{
									backgroundColor: active ? theme.colors.accent : 'transparent',
									color: active ? theme.colors.accentForeground : theme.colors.textDim,
									['--focus-ring-color' as any]: active
										? theme.colors.accentForeground
										: theme.colors.accent,
								}}
							>
								{mode}
							</button>
						);
					})}
				</div>

				{computerHistoryOffered && (
					<button
						type="button"
						onClick={() =>
							setDirectorNotesSettings({
								...directorNotesSettings,
								includeComputerHistory: !usesComputerHistory,
							})
						}
						aria-pressed={usesComputerHistory}
						title={INCLUDE_COMPUTER_HISTORY_COPY.description}
						className="focus-ring flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium whitespace-nowrap transition-colors"
						style={{
							backgroundColor: usesComputerHistory
								? `${theme.colors.accent}20`
								: theme.colors.bgActivity,
							color: usesComputerHistory ? theme.colors.accent : theme.colors.textDim,
							border: `1px solid ${usesComputerHistory ? theme.colors.accent : theme.colors.border}`,
						}}
					>
						<ScanEye className="w-3.5 h-3.5" />
						Computer History
					</button>
				)}

				{/* Regenerate button - only this disables during generation */}
				<button
					type="button"
					onClick={generateSynopsis}
					disabled={isGenerating}
					className="focus-ring flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors"
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
						opacity: isGenerating ? 0.5 : 1,
					}}
				>
					{isGenerating ? <Spinner size={14} /> : <RefreshCw className="w-3.5 h-3.5" />}
					{isGenerating ? 'Regenerating…' : 'Regenerate'}
				</button>

				{/* Save button - enabled whenever we have content */}
				<button
					type="button"
					onClick={() => setShowSaveModal(true)}
					disabled={!synopsis}
					className="focus-ring flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors"
					style={{
						backgroundColor: theme.colors.bgActivity,
						color: theme.colors.textMain,
						border: `1px solid ${theme.colors.border}`,
						opacity: synopsis ? 1 : 0.5,
					}}
				>
					<Save className="w-3.5 h-3.5" />
					Save
				</button>

				{/* Copy to clipboard button - enabled whenever we have content */}
				<button
					type="button"
					onClick={copyToClipboard}
					disabled={!synopsis}
					className="focus-ring flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors"
					style={{
						backgroundColor: theme.colors.bgActivity,
						color: copied ? theme.colors.accent : theme.colors.textMain,
						border: `1px solid ${copied ? theme.colors.accent : theme.colors.border}`,
						opacity: synopsis ? 1 : 0.5,
					}}
				>
					{copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
					{copied ? 'Copied!' : 'Copy'}
				</button>
			</div>

			{/* Stats bar - stays visible during regeneration */}
			{stats && synopsis && (
				<div
					className="shrink-0 flex items-center gap-6 px-6 py-2.5 border-b"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgActivity }}
				>
					<div className="flex items-center gap-1.5" style={{ color: theme.colors.textDim }}>
						<History className="w-3.5 h-3.5" />
						<span className="text-xs">
							<span style={{ color: theme.colors.textMain, fontWeight: 600 }}>
								{formatNumber(stats.entryCount)}
							</span>{' '}
							{stats.entryCount === 1 ? 'history entry' : 'history entries'}
						</span>
					</div>
					<div className="flex items-center gap-1.5" style={{ color: theme.colors.textDim }}>
						<Bot className="w-3.5 h-3.5" />
						<span className="text-xs">
							across{' '}
							<span style={{ color: theme.colors.textMain, fontWeight: 600 }}>
								{stats.agentCount}
							</span>{' '}
							{stats.agentCount === 1 ? 'agent' : 'agents'}
						</span>
					</div>
					{!!stats.digestCount && (
						<div className="flex items-center gap-1.5" style={{ color: theme.colors.textDim }}>
							<ScanEye className="w-3.5 h-3.5" />
							<span className="text-xs">
								<span style={{ color: theme.colors.textMain, fontWeight: 600 }}>
									{formatNumber(stats.digestCount)}
								</span>{' '}
								Computer History {stats.digestCount === 1 ? 'digest' : 'digests'}
							</span>
						</div>
					)}
					{stats.durationMs > 0 && (
						<div className="flex items-center gap-1.5" style={{ color: theme.colors.textDim }}>
							<Timer className="w-3.5 h-3.5" />
							<span className="text-xs">
								generated in{' '}
								<span style={{ color: theme.colors.textMain, fontWeight: 600 }}>
									{formatDurationMs(stats.durationMs)}
								</span>
							</span>
						</div>
					)}
				</div>
			)}

			{/* Content region. The wrapper is the TOC's positioning context: the
			    overlay must pin to the visible panel, so it cannot live inside the
			    scroller (absolute children of a scroll box scroll with content). */}
			<div className="flex-1 min-h-0 relative flex flex-col">
				{/* Old notes stay visible and scrollable during regeneration */}
				<div
					ref={contentRef}
					tabIndex={-1}
					onKeyDown={handleContentKeyDown}
					// `pb-24` lets the last lines scroll clear of the floating TOC
					// button pinned bottom-right, matching the file preview.
					className="flex-1 overflow-y-auto px-6 pt-6 pb-24 scrollbar-thin outline-none"
				>
					{/* Font-scale override - applies to both Plain and Rich narratives. */}
					<style>{proseScaleRule}</style>
					{/* Floating font zoom - the same control the file preview floats
					    opposite its Table of Contents button, here pinned to the
					    top-right of the pane: a circle at rest that expands to the full
					    A-/A+ pill on hover or keyboard focus. Sticky (not absolute) so it
					    stays put while the notes scroll under it, without depending on a
					    positioned ancestor. */}
					{synopsis && (
						<div className="sticky top-0 z-20 h-0 flex items-start justify-end pointer-events-none">
							<FontScaleControl
								theme={theme}
								control={fontScaleControl}
								variant="floating"
								collapsible
								className="pointer-events-auto"
								testId="director-notes-font-scale"
							/>
						</div>
					)}
					{/* Error banner - shown above content so old notes remain readable */}
					{error && (
						<div
							className={`p-4 rounded border ${synopsis ? 'mb-4' : ''}`}
							style={{
								backgroundColor: theme.colors.error + '10',
								borderColor: theme.colors.error + '40',
								color: theme.colors.error,
							}}
						>
							{error}
						</div>
					)}
					{synopsis ? (
						viewMode === 'rich' ? (
							<RichOverview
								theme={theme}
								stats={stats}
								synopsis={synopsis}
								narrative={narrative}
								narrativeError={narrativeError}
								narrativeRecovery={narrativeRecovery}
								lookbackDays={lookbackDays}
								enableBionifyReadingMode={bionifyReadingMode}
								chatMath
							/>
						) : (
							// Content-driven AI output: opt back into text selection under
							// the modal's select-none (see CLAUDE.md modal text rules).
							<div className="director-notes-content select-text flex flex-col gap-4">
								<style>{proseStyles}</style>
								{/* Plain Mode fails as loudly as Rich Mode. Dumping the raw
								    structured output into the markdown renderer would show a
								    wall of JSON where a report should be. Shown whenever the
								    output is JSON-shaped but produced no narrative - including
								    when no error came back at all, which is how a stale cached
								    result used to fall through to the raw string. */}
								{(narrativeError || (!narrative && isStructuredShaped)) && (
									<NarrativeParseError
										theme={theme}
										error={narrativeError ?? STRUCTURED_OUTPUT_UNPARSED_MESSAGE}
										rawOutput={synopsis}
										recovery={narrativeRecovery}
									/>
								)}
								{/* Prose from the narrative, or the raw string when the output is
								    not JSON-shaped - a markdown synopsis from a markdown-contract
								    prompt, or the "no history files" message. Gated on shape, not
								    on the error, so raw JSON can never reach the renderer. */}
								{(narrative || !isStructuredShaped) && (
									<MarkdownRenderer
										content={plainContent}
										theme={theme}
										onCopy={copyTextWithFlash}
										enableBionifyReadingMode={bionifyReadingMode}
										chatMath
										// Heading anchors for the table of contents' jump list.
										extraRehypePlugins={MARKDOWN_SLUG_PLUGINS}
									/>
								)}
							</div>
						)
					) : isGenerating ? (
						<div className="flex items-center justify-center h-full">
							<div className="flex items-center gap-3">
								<Spinner size={24} color={theme.colors.accent} />
								<p className="text-sm" style={{ color: theme.colors.textDim }}>
									Generating…
								</p>
							</div>
						</div>
					) : null}
				</div>

				{/* Table of Contents - same control, hotkey, and keyboard
				    behavior as the File Preview's (see components/Toc). */}
				<TocOverlay
					theme={theme}
					entries={tocEntries}
					width={tocWidth}
					open={toc.open}
					onOpenChange={toc.setOpen}
					onScrollToBoundary={scrollContentToBoundary}
					containerRef={contentRef}
					buttonRef={toc.buttonRef}
					overlayRef={toc.overlayRef}
				/>
			</div>

			{/* Save Modal */}
			{showSaveModal && (
				<SaveMarkdownModal
					theme={theme}
					content={plainContent}
					onClose={() => setShowSaveModal(false)}
					defaultFolder=""
				/>
			)}
		</div>
	);
});
