import {
	memo,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type CSSProperties,
	type ReactNode,
	type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type React from 'react';
import { Check, Gauge, RefreshCw, Sparkles } from 'lucide-react';
import type { Theme } from '../../../types';
import { ShortcutHint, shortcutSuffix } from '../../ui/ShortcutHint';
import { turnPillStyles } from '../../ui/TurnSettingPills';
import { composerPillClass } from '../../ChatComposer/composerToggle';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { DaybreakSwitchRow } from '../../shared/CodexDaybreak';
import { useDaybreakSwitch } from '../../../hooks/agent/useCodexDaybreak';
import type { CodexDaybreakControl } from '../../../../shared/codexCyberAccess';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import {
	studioEffortName,
	studioModelName,
	studioResolvedModelName,
} from '../../../utils/modelFamily';
import { COMPOSER_CARD } from '../../../utils/composerCard';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { useResizableModal } from '../../../hooks/ui/useResizableModal';
import { ResizeHandles } from '../../ui/ResizeHandles';
import { isAutoModel } from '../../../../shared/autoModel';
import { modelChoiceLabel } from '../../../../shared/autoTurn';
import type { ModelSourceMenuBinding } from '../../shared/ModelSourceDetails';
import { ModelChoices } from './ModelChoices';

/** Remembered size of the composer's model menu (Settings > modal sizes). */
const MODEL_MENU_RESIZE_KEY = 'composer-model-picker';
const MODEL_MENU_MIN_SIZE = { width: 260, height: 180 };
/** The model menu's width, and how far it widens to show long model names in full. */
const MODEL_MENU_WIDTH = 340;
const STUDIO_MODEL_MENU_WIDTH = 404;
const MODEL_MENU_MAX_GROWTH = 1.15;
const MENU_GAP = 6;
/** Room kept between a menu and the window edge, as the position clamp keeps. */
const MENU_VIEWPORT_PADDING = 8;
const pickerClass = `${composerPillClass} flex gap-1 px-2 py-1 border-transparent aria-expanded:border-current`;

/** The menu's edges, measured once it is placed, that stay put while it resizes. */
interface PinnedEdges {
	bottom: number;
	left?: number;
	right?: number;
}

function AnchoredDropdownPortal({
	theme,
	anchorRef,
	contentKey,
	ariaLabel,
	portalAttr,
	placement = 'above',
	clearOf,
	className,
	alignOverride,
	resizableDefaultSize,
	width,
	children,
}: {
	theme: Theme;
	anchorRef: RefObject<HTMLElement>;
	contentKey: number | string;
	ariaLabel: string;
	portalAttr: 'model' | 'effort';
	/** Which side of the pill the menu opens on (see `menuPlacement`). */
	placement?: 'above' | 'below';
	/** A container of the pill the menu opens clear of (see `useAnchoredMenuPosition`). */
	clearOf?: string;
	className?: string;
	/** Fixed edge to line the menu up with; omit to pick the side with more room. */
	alignOverride?: 'start' | 'end';
	/**
	 * Make the menu resizable by dragging, from this size until the user drags
	 * it, and remember the size. Only the model menu passes it.
	 */
	resizableDefaultSize?: { width: number; height: number };
	/** A fixed width, capped at the window. Omit it when `className` or a resize sets one. */
	width?: number;
	children: ReactNode;
}) {
	const menuRef = useRef<HTMLDivElement>(null);
	const anchorRect = anchorRef.current?.getBoundingClientRect();
	const anchorLeft = anchorRect?.left ?? 0;
	const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
	const align = alignOverride ?? (anchorLeft < viewportW * 0.45 ? 'start' : 'end');
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		placement,
		align,
		gap: MENU_GAP,
		contentKey,
		clearOf,
	});
	const resizable = resizableDefaultSize !== undefined;
	// The menu opens above its pill, so a drag grows it up, and right (`start`)
	// or left (`end`), from the corner beside the pill. Its size is capped at the
	// room there so a drag never pushes it off screen.
	const clearTop =
		(clearOf && anchorRef.current?.closest(clearOf)?.getBoundingClientRect().top) || undefined;
	const topEdge = clearTop ?? anchorRect?.top ?? 0;
	const resize = useResizableModal({
		resizeKey: MODEL_MENU_RESIZE_KEY,
		defaultSize: resizableDefaultSize ?? MODEL_MENU_MIN_SIZE,
		minSize: MODEL_MENU_MIN_SIZE,
		maxSize: anchorRect
			? {
					width: Math.max(
						MODEL_MENU_MIN_SIZE.width,
						align === 'end'
							? anchorRect.right - MENU_VIEWPORT_PADDING
							: viewportW - anchorRect.left - MENU_VIEWPORT_PADDING
					),
					height: Math.max(MODEL_MENU_MIN_SIZE.height, topEdge - MENU_GAP - MENU_VIEWPORT_PADDING),
				}
			: undefined,
		anchor: align === 'end' ? 'bottom-right' : 'bottom-left',
		enabled: resizable,
		externalRef: menuRef,
	});
	// A drag writes the size straight to the element, between renders, so the
	// placement's `top` cannot follow it. Pin the edges beside the pill instead,
	// read from where the placement put the menu.
	const [pinned, setPinned] = useState<PinnedEdges | null>(null);
	useLayoutEffect(() => {
		if (!resizable || !ready) return;
		const el = menuRef.current;
		if (!el) return;
		const { width, height } = el.getBoundingClientRect();
		const next: PinnedEdges =
			align === 'end'
				? { bottom: window.innerHeight - (top + height), right: window.innerWidth - (left + width) }
				: { bottom: window.innerHeight - (top + height), left };
		setPinned((prev) =>
			prev && prev.bottom === next.bottom && prev.left === next.left && prev.right === next.right
				? prev
				: next
		);
	}, [resizable, ready, left, top, align]);

	// The filter can shorten a menu and let it grow again. Above the pill it grows upwards, so
	// where a short one stands says nothing about its room.
	const cap = placement === 'above' && !clearOf ? window.innerHeight - 16 : maxHeight;
	const position: CSSProperties =
		resizable && pinned
			? { ...resize.style, ...pinned }
			: { left, top, maxHeight: Number.isFinite(cap) ? cap : undefined };
	return createPortal(
		<div
			ref={menuRef}
			role="menu"
			aria-label={ariaLabel}
			{...(portalAttr === 'model'
				? { 'data-model-menu-portal': '' }
				: { 'data-effort-menu-portal': '' })}
			className={`fixed rounded-lg z-[100] flex flex-col overflow-hidden ${className ?? ''}`}
			style={{
				...(width !== undefined ? { width, maxWidth: 'calc(100vw - 24px)' } : null),
				...(resizable && !pinned ? resize.style : null),
				...position,
				opacity: ready && (!resizable || pinned) ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			{children}
			{resizable && (
				<ResizeHandles
					contained
					testIdPrefix="model-menu-resize"
					onResizeStart={resize.onResizeStart}
					onResetSize={resize.onResetSize}
					canReset={resize.canReset}
					accentColor={theme.colors.accent}
					directions={align === 'end' ? ['n', 'w', 'nw'] : ['n', 'e', 'ne']}
				/>
			)}
		</div>,
		document.body
	);
}

interface ModelEffortPillsProps {
	isVisible: boolean;
	theme: Theme;
	/**
	 * Chord for the full-screen model/effort switcher, pinned as a hint row at
	 * the top of both dropdowns ("Try: ⌥ ⌘ .").
	 *
	 * Passed in rather than hardcoded because the chord is a rebindable
	 * shortcut, and because not every surface that shows these pills is one the
	 * shortcut can act on: it retunes the ACTIVE tab, so the composer offers the
	 * hint while the queued-message editor (which edits one pending item, not
	 * the tab) leaves it undefined. Omit it and no header row renders.
	 */
	shortcutKeys?: string[];
	currentModel?: string;
	/** Effective model source (model and source), when they override the provider model. */
	runOn?: string;
	/**
	 * The model source in force on this tab, for a menu that lists every Local
	 * Models source model (Ollama, LM Studio, the Maestro server) under the
	 * provider's own, as Edit Agent > Models does, and writes a pick where the
	 * binding says (the composer: this tab's own target). Picking a provider
	 * model while a source is in force runs the tab on its provider again. Omit
	 * it (the queued-message editor) and the menu names the source and points at
	 * Edit Agent instead.
	 */
	modelSources?: ModelSourceMenuBinding;
	currentEffort?: string;
	provider?: string;
	lastReportedModel?: string;
	/** What the CLI's own settings file picks when nothing here does, where Maestro reads it. */
	cliDefaultModel?: string;
	cliDefaultEffort?: string;
	availableModels: string[];
	/** Codex: the Daybreak switch and per-model support, or null to draw neither. */
	daybreak?: CodexDaybreakControl | null;
	onDaybreakChange?: (on: boolean) => void;
	/** Why some models are missing from the list; drawn under it. */
	hiddenModelsNote?: string | null;
	availableEfforts: string[];
	/**
	 * What the Auto model choice says for this agent (`useAutoModelChoice`):
	 * which axes it acts on and which router decides. The tooltip of the Auto row
	 * and, while Auto is the selection, of the pill. The row itself is in
	 * `availableModels` (`withAutoModelOption`), so a caller that does not offer
	 * Auto passes neither.
	 */
	autoModelTitle?: string;
	onModelChange?: (model: string) => void;
	onEffortChange?: (effort: string) => void;
	/**
	 * Re-run model discovery past the cache, for a model added since the list
	 * loaded (a fresh `ollama pull`). Drawn at the right end of the model
	 * dropdown's header row; omit it and no Refresh is offered.
	 */
	onRefreshModels?: () => void;
	/** Spins the Refresh icon and blocks a second click while one is running. */
	refreshingModels?: boolean;
	/**
	 * Which side of the pill the dropdowns open on. The composer sits at the
	 * bottom of its pane, so `above` is the default; a pill near the top of a
	 * surface (the wizard's planner line) opens `below`.
	 */
	menuPlacement?: 'above' | 'below';
	/** Tooltip for the model pill, where "Change model" undersells what it changes. */
	modelPillTitle?: string;
	/**
	 * Show the model pill even when discovery listed nothing (it failed, or the
	 * agent lives only on an SSH host). The dropdown then still offers the
	 * default row, Refresh, and the typed model ID. The composer hides it, since
	 * an agent with no model list there usually has no model selection at all.
	 */
	showModelPillWhenEmpty?: boolean;
	modelMenuOpen: boolean;
	setModelMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
	modelMenuRef: React.RefObject<HTMLDivElement>;
	effortMenuOpen: boolean;
	setEffortMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
	effortMenuRef: React.RefObject<HTMLDivElement>;
	/**
	 * Which edge of the pills the menus line up with. Omit it and each menu
	 * opens toward the side of the window with more room. `end` opens them
	 * leftward from the pill's right edge, for pills pushed to the right of
	 * their container (the queued-message editor).
	 */
	menuAlign?: 'start' | 'end';
}

export const ModelEffortPills = memo(function ModelEffortPills({
	isVisible,
	theme,
	shortcutKeys,
	currentModel,
	runOn,
	modelSources,
	currentEffort,
	provider,
	lastReportedModel,
	cliDefaultModel,
	cliDefaultEffort,
	availableModels,
	hiddenModelsNote,
	daybreak,
	onDaybreakChange,
	availableEfforts,
	autoModelTitle,
	onModelChange,
	onEffortChange,
	onRefreshModels,
	refreshingModels = false,
	menuPlacement = 'above',
	modelPillTitle = 'Change model',
	showModelPillWhenEmpty = false,
	modelMenuOpen,
	setModelMenuOpen,
	modelMenuRef,
	effortMenuOpen,
	setEffortMenuOpen,
	effortMenuRef,
	menuAlign,
}: ModelEffortPillsProps) {
	const daybreakSwitch = useDaybreakSwitch(daybreak, currentModel ?? '', onDaybreakChange);
	const modelTriggerRef = useRef<HTMLButtonElement>(null);
	const effortTriggerRef = useRef<HTMLButtonElement>(null);
	const effortListRef = useRef<HTMLDivElement>(null);
	const [listedModels, setListedModels] = useState(availableModels.length);
	const [fullNameWidth, setFullNameWidth] = useState(0);
	// Reported models describe past execution, never the selection sent to the provider.
	const studio = useSettingsStore(selectStudioEnabled);

	useEffect(() => {
		if (!effortMenuOpen) return;
		requestAnimationFrame(() => {
			const list = effortListRef.current;
			if (!list) return;
			const target =
				list.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ??
				list.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
			target?.focus();
		});
	}, [effortMenuOpen]);

	if (!isVisible) {
		return null;
	}

	const baseMenuWidth = studio ? STUDIO_MODEL_MENU_WIDTH : MODEL_MENU_WIDTH;
	const modelMenuWidth = Math.max(
		baseMenuWidth,
		Math.min(fullNameWidth, Math.round(baseMenuWidth * MODEL_MENU_MAX_GROWTH))
	);
	const styles = turnPillStyles(theme.colors);
	const clearOf = studio ? COMPOSER_CARD : undefined;
	const cliName = provider ? getAgentDisplayName(provider) : 'the CLI';
	const inheritedModel = lastReportedModel || cliDefaultModel;
	const displayedModel = currentModel || (studio ? inheritedModel : undefined);
	const displayedEffort = currentEffort || cliDefaultEffort;
	const modelLabel =
		runOn ??
		(studio
			? displayedModel
				? studioResolvedModelName(currentModel, inheritedModel)
				: provider
					? `${cliName} default`
					: 'Provider default'
			: currentModel
				? modelChoiceLabel(currentModel)
				: 'default');
	// What the "Default" row stands for, and who decides it when Maestro cannot know.
	const inheritedNote = (name: string | undefined, what: string) =>
		name ? `${name}, the last default seen from ${cliName}` : `${cliName} picks the ${what}`;
	// Keep short version or variant suffixes intact at split-screen widths.
	const suffixLength =
		studio && modelLabel.length > 15
			? (modelLabel.match(/[-_:]([a-z0-9.]{3,8})$/i)?.[1].length ?? 6)
			: 0;

	const closeModelMenu = () => {
		setModelMenuOpen(false);
		modelTriggerRef.current?.focus();
	};
	// Source pills say where the model runs; with no way to change it here, the
	// tooltip and the menu point at Edit Agent.
	const sourceFixedHere = runOn && !modelSources;
	// Studio names a model by its family, so the tooltip holds the full ID and who chose it.
	const modelOrigin = !studio
		? undefined
		: currentModel
			? `This chat runs ${currentModel}`
			: inheritedModel
				? `${cliName} chose ${inheritedModel}`
				: `${cliName} picks the model from its own settings`;
	const modelTitle = sourceFixedHere
		? `Model source: ${runOn}. This source overrides named provider models. Change the model source in Edit Agent > Models.`
		: runOn
			? `Model source: ${runOn}. Click to change${shortcutSuffix(shortcutKeys)}`
			: isAutoModel(currentModel) && autoModelTitle
				? `${autoModelTitle} Click to change${shortcutSuffix(shortcutKeys)}`
				: modelOrigin
					? `${modelOrigin}. ${modelPillTitle}${shortcutSuffix(shortcutKeys)}`
					: `${modelPillTitle}${currentModel ? `: ${currentModel}` : ''}${shortcutSuffix(shortcutKeys)}`;

	return (
		<>
			{(runOn ||
				(onModelChange &&
					(availableModels.length > 0 ||
						modelSources ||
						showModelPillWhenEmpty ||
						(studio && !!displayedModel)))) && (
				<div className="relative min-w-0 max-w-full" ref={modelMenuRef} data-tour="model-selector">
					<button
						ref={modelTriggerRef}
						type="button"
						onClick={() => {
							if (!onModelChange) return;
							setModelMenuOpen(!modelMenuOpen);
							setEffortMenuOpen(false);
						}}
						aria-haspopup="menu"
						aria-expanded={modelMenuOpen}
						className={`${pickerClass} max-w-full`}
						style={styles.accent}
						title={modelTitle}
					>
						<Sparkles className="w-3 h-3 shrink-0" />
						{suffixLength ? (
							<span className="inline-flex min-w-0 max-w-[140px]" aria-label={modelLabel}>
								<span className="truncate">{modelLabel.slice(0, -suffixLength)}</span>
								<span className="shrink-0">{modelLabel.slice(-suffixLength)}</span>
							</span>
						) : (
							<span className="max-w-[140px] truncate">{modelLabel}</span>
						)}
					</button>
					{modelMenuOpen && onModelChange && (
						<AnchoredDropdownPortal
							theme={theme}
							anchorRef={modelTriggerRef}
							alignOverride={menuAlign}
							contentKey={`${listedModels}:${modelMenuWidth}`}
							ariaLabel="Choose model"
							portalAttr="model"
							placement={menuPlacement}
							clearOf={clearOf}
							// A resize grows the menu away from its pill and pins the edge
							// beside it, which only works for a menu that opens above.
							resizableDefaultSize={
								menuPlacement === 'above' ? { width: modelMenuWidth, height: 320 } : undefined
							}
							width={menuPlacement === 'above' ? undefined : modelMenuWidth}
						>
							<ShortcutHint
								theme={theme}
								keys={shortcutKeys ?? []}
								label={studio ? 'Model' : 'Model:'}
								variant="row"
								trailing={
									onRefreshModels && (
										<button
											type="button"
											onClick={onRefreshModels}
											disabled={refreshingModels}
											className="flex items-center gap-1 font-sans rounded px-1 shrink-0 whitespace-nowrap focus-ring-inset enabled:hover:underline disabled:cursor-default disabled:opacity-60"
											style={{ color: theme.colors.textMain }}
											title="Re-read the model list (picks up newly installed models)"
											aria-label="Refresh model list"
											aria-busy={refreshingModels}
										>
											<RefreshCw
												className={`w-3 h-3 ${refreshingModels ? 'motion-safe:animate-spin' : ''}`}
											/>
											<span>Refresh</span>
										</button>
									)
								}
							/>
							{sourceFixedHere && (
								<p className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
									Model source: {runOn}. This source overrides named provider models. Change the
									model source in Edit Agent &gt; Models.
								</p>
							)}
							{daybreak && (
								<DaybreakSwitchRow
									theme={theme}
									on={daybreak.on}
									onToggle={daybreakSwitch.toggle}
									refusal={daybreakSwitch.refusal}
									className="border-b px-3 py-2"
								/>
							)}
							<ModelChoices
								theme={theme}
								studio={studio}
								availableModels={availableModels}
								currentModel={currentModel}
								defaultNote={inheritedNote(
									inheritedModel && studioModelName(inheritedModel),
									'model'
								)}
								autoModelTitle={autoModelTitle}
								daybreak={daybreak}
								modelSources={modelSources}
								fill={menuPlacement === 'above'}
								onListedChange={setListedModels}
								onFullNameWidthChange={setFullNameWidth}
								onPick={onModelChange}
								onPicked={closeModelMenu}
								onKeyboardClose={closeModelMenu}
							/>
							{hiddenModelsNote && (
								<p
									className="border-t px-3 py-1.5 text-2xs"
									style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
									data-testid="hidden-models-note"
								>
									{hiddenModelsNote}
								</p>
							)}
						</AnchoredDropdownPortal>
					)}
				</div>
			)}
			{onEffortChange && availableEfforts.some((e) => e !== '') && (
				<div className="relative shrink-0" ref={effortMenuRef} data-tour="effort-selector">
					<button
						ref={effortTriggerRef}
						type="button"
						onClick={() => {
							setEffortMenuOpen(!effortMenuOpen);
							setModelMenuOpen(false);
						}}
						aria-haspopup="menu"
						aria-expanded={effortMenuOpen}
						className={pickerClass}
						style={styles.warning}
						title={`${
							studio && !displayedEffort
								? `${cliName} picks the effort from its own settings. `
								: ''
						}Change effort level${shortcutSuffix(shortcutKeys)}`}
					>
						<Gauge className="w-3 h-3 shrink-0" />
						<span>
							{!studio ? (
								currentEffort || 'default'
							) : displayedEffort ? (
								<>
									{studioEffortName(displayedEffort)}
									<span data-studio-pill-tail> effort</span>
								</>
							) : (
								<>
									Effort: CLI<span data-studio-pill-tail> default</span>
								</>
							)}
						</span>
					</button>
					{effortMenuOpen && (
						<AnchoredDropdownPortal
							theme={theme}
							anchorRef={effortTriggerRef}
							contentKey={availableEfforts.length}
							ariaLabel="Choose effort level"
							portalAttr="effort"
							alignOverride={menuAlign}
							placement={menuPlacement}
							clearOf={clearOf}
							className={studio ? 'w-[272px]' : 'w-[196px]'}
						>
							<ShortcutHint
								theme={theme}
								keys={shortcutKeys ?? []}
								label={studio ? 'Effort' : 'Effort:'}
								variant="row"
							/>
							<div
								ref={effortListRef}
								data-effort-list
								className={`${studio ? 'max-h-[26rem]' : 'max-h-64'} overflow-y-auto scrollbar-thin flex flex-col`}
								onKeyDown={(e) => {
									const buttons = Array.from(
										effortListRef.current?.querySelectorAll<HTMLButtonElement>(
											'[role="menuitemradio"]'
										) ?? []
									);
									if (buttons.length === 0) return;
									const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
									if (e.key === 'ArrowDown') {
										e.preventDefault();
										e.stopPropagation();
										buttons[(currentIdx + 1) % buttons.length]?.focus();
									} else if (e.key === 'ArrowUp') {
										e.preventDefault();
										e.stopPropagation();
										buttons[(currentIdx - 1 + buttons.length) % buttons.length]?.focus();
									} else if (e.key === 'Home') {
										e.preventDefault();
										e.stopPropagation();
										buttons[0]?.focus();
									} else if (e.key === 'End') {
										e.preventDefault();
										e.stopPropagation();
										buttons[buttons.length - 1]?.focus();
									} else if (e.key === 'Escape') {
										e.preventDefault();
										e.stopPropagation();
										setEffortMenuOpen(false);
										effortTriggerRef.current?.focus();
									}
								}}
							>
								{availableEfforts.map((effort) => {
									const isSelected = effort === currentEffort;
									return (
										<button
											key={effort}
											type="button"
											role="menuitemradio"
											aria-checked={isSelected}
											onClick={() => {
												onEffortChange(effort);
												setEffortMenuOpen(false);
												effortTriggerRef.current?.focus();
											}}
											className="w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs whitespace-nowrap hover:bg-[var(--bg-hover-wash)] focus:bg-[var(--bg-hover-wash)] focus-ring-inset transition-colors"
											style={
												isSelected
													? studio
														? styles.accent
														: styles.warning
													: { color: theme.colors.textMain }
											}
										>
											<span className="w-3.5 shrink-0 flex items-center justify-center">
												{isSelected && <Check className="w-3 h-3" aria-hidden="true" />}
											</span>
											<span className="truncate flex-1">
												{studio ? studioEffortName(effort) : effort || '(default)'}
											</span>
											{studio && !effort && (
												<span data-studio-default-note>
													{inheritedNote(
														cliDefaultEffort && studioEffortName(cliDefaultEffort),
														'effort'
													)}
												</span>
											)}
										</button>
									);
								})}
							</div>
						</AnchoredDropdownPortal>
					)}
				</div>
			)}
		</>
	);
});
