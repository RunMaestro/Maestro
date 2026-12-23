import {
	memo,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type ReactNode,
	type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type React from 'react';
import { Check, Gauge, RefreshCw, Search, Sparkles } from 'lucide-react';
import type { Theme } from '../../../types';
import { ShortcutHint, shortcutSuffix } from '../../ui/ShortcutHint';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import {
	DaybreakModelMark,
	DaybreakSwitchRow,
	daybreakNameOpacity,
} from '../../shared/CodexDaybreak';
import { useDaybreakSwitch } from '../../../hooks/agent/useCodexDaybreak';
import type { CodexDaybreakControl } from '../../../../shared/codexCyberAccess';
import { isImeComposing } from '../../../utils/ime';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { formatModelDisplayName } from '../../../utils/modelFamily';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { useResizableModal } from '../../../hooks/ui/useResizableModal';
import { ResizeHandles } from '../../ui/ResizeHandles';
import { isAutoModel } from '../../../../shared/autoModel';
import { modelChoiceLabel } from '../../../../shared/autoTurn';
import {
	useModelSourceMenu,
	type ModelSourceMenu,
	type ModelSourceMenuBinding,
} from '../../shared/ModelSourceDetails';

/** Remembered size of the composer's model menu (Settings > modal sizes). */
const MODEL_MENU_RESIZE_KEY = 'composer-model-picker';
const MODEL_MENU_MIN_SIZE = { width: 260, height: 180 };
const MENU_GAP = 6;
/** Room kept between a menu and the window edge, as the position clamp keeps. */
const MENU_VIEWPORT_PADDING = 8;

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
	className,
	alignOverride,
	resizableDefaultSize,
	children,
}: {
	theme: Theme;
	anchorRef: RefObject<HTMLElement>;
	contentKey: number;
	ariaLabel: string;
	portalAttr: 'model' | 'effort';
	/** Which side of the pill the menu opens on (see `menuPlacement`). */
	placement?: 'above' | 'below';
	className?: string;
	/** Fixed edge to line the menu up with; omit to pick the side with more room. */
	alignOverride?: 'start' | 'end';
	/**
	 * Make the menu resizable by dragging, from this size until the user drags
	 * it, and remember the size. Only the model menu passes it.
	 */
	resizableDefaultSize?: { width: number; height: number };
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
	});
	const resizable = resizableDefaultSize !== undefined;
	// The menu opens above its pill, so a drag grows it up, and right (`start`)
	// or left (`end`), from the corner beside the pill. Its size is capped at the
	// room there so a drag never pushes it off screen.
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
					height: Math.max(
						MODEL_MENU_MIN_SIZE.height,
						anchorRect.top - MENU_GAP - MENU_VIEWPORT_PADDING
					),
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

	const position: CSSProperties =
		resizable && pinned
			? { ...resize.style, ...pinned }
			: { left, top, maxHeight: Number.isFinite(maxHeight) ? maxHeight : undefined };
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
	/** True when an inline CLI pill sits right beside this picker, so "Default model" avoids repeating the CLI name. */
	providerShownBeside?: boolean;
	lastReportedModel?: string;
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
	providerShownBeside = false,
	lastReportedModel,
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
	const [typedModel, setTypedModel] = useState('');
	const daybreakSwitch = useDaybreakSwitch(daybreak, currentModel ?? '', onDaybreakChange);
	const [highlightedModelIdx, setHighlightedModelIdx] = useState(-1);
	const modelTriggerRef = useRef<HTMLButtonElement>(null);
	const effortTriggerRef = useRef<HTMLButtonElement>(null);
	const modelFilterInputRef = useRef<HTMLInputElement>(null);
	const modelListRef = useRef<HTMLDivElement>(null);
	const effortListRef = useRef<HTMLDivElement>(null);
	// Reported models describe past execution, never the selection sent to the provider.
	const studio = useSettingsStore(selectStudioEnabled);

	useEffect(() => {
		if (!modelMenuOpen) {
			setTypedModel('');
			setHighlightedModelIdx(-1);
			return;
		}
		setHighlightedModelIdx(-1);
		const frame = requestAnimationFrame(() => {
			modelFilterInputRef.current?.focus();
			modelListRef.current
				?.querySelector('[aria-checked="true"]')
				?.scrollIntoView({ block: 'nearest' });
		});
		return () => cancelAnimationFrame(frame);
	}, [modelMenuOpen]);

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

	const allModelOptions = useMemo(() => {
		return availableModels.includes('') ? availableModels : ['', ...availableModels];
	}, [availableModels]);
	const filteredModels = useMemo(() => {
		const q = typedModel.trim().toLowerCase();
		// A saved custom ID belongs in the initial list, not in discovery's
		// implicit substring matches when the user enters a different ID.
		if (!q)
			return currentModel && !allModelOptions.includes(currentModel)
				? [currentModel, ...allModelOptions]
				: allModelOptions;
		return allModelOptions.filter((m) =>
			(m ? `${m} ${modelChoiceLabel(m)}` : '(default)').toLowerCase().includes(q)
		);
	}, [allModelOptions, currentModel, typedModel]);
	const MODEL_ROW_CAP = 60;
	const displayedModels = useMemo(() => {
		if (filteredModels.length <= MODEL_ROW_CAP) return filteredModels;
		const head = filteredModels.slice(0, MODEL_ROW_CAP);
		if (currentModel && filteredModels.includes(currentModel) && !head.includes(currentModel)) {
			return [currentModel, ...head.slice(0, MODEL_ROW_CAP - 1)];
		}
		return head;
	}, [filteredModels, currentModel]);

	useEffect(() => {
		setHighlightedModelIdx(-1);
	}, [typedModel]);

	useEffect(() => {
		if (highlightedModelIdx < 0) return;
		const item = modelListRef.current?.querySelector<HTMLElement>(
			`[data-model-option-idx="${highlightedModelIdx}"]`
		);
		item?.scrollIntoView({ block: 'nearest' });
	}, [highlightedModelIdx]);

	if (!isVisible) {
		return null;
	}

	const displayedModel = currentModel || lastReportedModel;
	const modelLabel =
		runOn ??
		(studio
			? displayedModel
				? isAutoModel(displayedModel)
					? modelChoiceLabel(displayedModel)
					: formatModelDisplayName(displayedModel)
				: providerShownBeside
					? 'Default model'
					: provider
						? `${getAgentDisplayName(provider)} default`
						: 'Provider default'
			: currentModel
				? modelChoiceLabel(currentModel)
				: 'default');
	// Keep short version or variant suffixes intact at split-screen widths.
	const suffixLength =
		studio && modelLabel.length > 15
			? (modelLabel.match(/[-_:]([a-z0-9.]{3,8})$/i)?.[1].length ?? 6)
			: 0;

	// A provider model (listed, typed or the default) runs the tab on its
	// provider again: picking it must not leave a source in force that hides it.
	const chooseProviderModel = (model: string) => {
		onModelChange?.(model);
		if (modelSources?.value.type === 'source') modelSources.onChange({ type: 'provider' });
		setTypedModel('');
		setModelMenuOpen(false);
		modelTriggerRef.current?.focus();
	};
	// Source pills say where the model runs; with no way to change it here, the
	// tooltip and the menu point at Edit Agent.
	const sourceFixedHere = runOn && !modelSources;
	const menuRowProps: ModelMenuRowsProps = {
		theme,
		studio,
		models: displayedModels,
		filteredCount: filteredModels.length,
		typedModel,
		currentModel,
		highlightedIdx: highlightedModelIdx,
		onHighlight: setHighlightedModelIdx,
		autoModelTitle,
		daybreak,
		onProviderModel: chooseProviderModel,
	};
	const modelTitle = sourceFixedHere
		? `Model source: ${runOn}. This source overrides named provider models. Change the model source in Edit Agent > Models.`
		: runOn
			? `Model source: ${runOn}. Click to change${shortcutSuffix(shortcutKeys)}`
			: isAutoModel(currentModel) && autoModelTitle
				? `${autoModelTitle} Click to change${shortcutSuffix(shortcutKeys)}`
				: `${modelPillTitle}${studio && displayedModel ? `: ${displayedModel}` : ''}${shortcutSuffix(shortcutKeys)}`;

	return (
		<>
			{(runOn ||
				(onModelChange &&
					(availableModels.length > 0 || modelSources || showModelPillWhenEmpty))) && (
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
						className="flex max-w-full items-center gap-1 whitespace-nowrap text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
						style={{
							backgroundColor: `${theme.colors.accent}10`,
							color: theme.colors.accent,
							border: `1px solid ${theme.colors.accent}25`,
						}}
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
							contentKey={displayedModels.length}
							ariaLabel="Choose model"
							portalAttr="model"
							placement={menuPlacement}
							// A resize grows the menu away from its pill and pins the edge
							// beside it, which only works for a menu that opens above.
							resizableDefaultSize={
								menuPlacement === 'above' ? { width: studio ? 404 : 340, height: 320 } : undefined
							}
							className={
								menuPlacement === 'above'
									? undefined
									: studio
										? 'w-[min(404px,calc(100vw-24px))]'
										: 'w-[min(340px,calc(100vw-24px))]'
							}
						>
							<ShortcutHint
								theme={theme}
								keys={shortcutKeys ?? []}
								label={studio ? 'Model & effort' : 'Model:'}
								variant="row"
								trailing={
									onRefreshModels && (
										<button
											type="button"
											onClick={onRefreshModels}
											disabled={refreshingModels}
											className="flex items-center gap-1 font-sans rounded px-1 shrink-0 transition-opacity opacity-80 hover:opacity-100 disabled:cursor-default"
											style={{ color: theme.colors.accent }}
											title="Re-read the model list (picks up newly installed models)"
											aria-label="Refresh model list"
											aria-busy={refreshingModels}
										>
											<RefreshCw className={`w-3 h-3 ${refreshingModels ? 'animate-spin' : ''}`} />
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
							<div
								className="border-b px-2.5 py-1.5 flex items-center gap-1.5"
								style={{ borderColor: theme.colors.border }}
							>
								<Search
									className="w-3 h-3 shrink-0 opacity-50"
									style={{ color: theme.colors.textDim }}
								/>
								<input
									ref={modelFilterInputRef}
									type="text"
									value={typedModel}
									onChange={(e) => setTypedModel(e.target.value)}
									onKeyDown={(e) => {
										e.stopPropagation();
										if (e.key === 'Escape') {
											setTypedModel('');
											setModelMenuOpen(false);
											modelTriggerRef.current?.focus();
											return;
										}
										if (e.key === 'ArrowDown') {
											if (displayedModels.length === 0) return;
											e.preventDefault();
											setHighlightedModelIdx((prev) =>
												prev < displayedModels.length - 1 ? prev + 1 : 0
											);
											return;
										}
										if (e.key === 'ArrowUp') {
											if (displayedModels.length === 0) return;
											e.preventDefault();
											setHighlightedModelIdx((prev) =>
												prev > 0 ? prev - 1 : displayedModels.length - 1
											);
											return;
										}
										if (e.key !== 'Enter') return;
										if (isImeComposing(e)) return;
										if (highlightedModelIdx >= 0 && highlightedModelIdx < displayedModels.length) {
											e.preventDefault();
											chooseProviderModel(displayedModels[highlightedModelIdx]);
											return;
										}
										const next = typedModel.trim();
										if (!next) return;
										// If filter narrowed to an exact or single match, pick it; otherwise apply typed ID.
										const target =
											filteredModels.length === 1 && filteredModels[0] !== ''
												? filteredModels[0]
												: next;
										chooseProviderModel(target);
									}}
									placeholder={
										allModelOptions.length > 15
											? `Filter ${allModelOptions.length} models or type ID...`
											: 'Filter or type a model ID...'
									}
									aria-label="Filter models or enter a custom model ID"
									className="w-full bg-transparent text-xs font-mono outline-none placeholder:opacity-70"
									style={{ color: theme.colors.textMain }}
								/>
							</div>
							<div
								ref={modelListRef}
								className="flex-1 min-h-0 overflow-y-auto scrollbar-thin flex flex-col"
							>
								{modelSources ? (
									<ModelMenuRowsWithSources
										{...menuRowProps}
										binding={modelSources}
										query={typedModel}
										onSourcePicked={() => setModelMenuOpen(false)}
									/>
								) : (
									<ModelMenuRows {...menuRowProps} />
								)}
							</div>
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
						className="flex items-center gap-1 whitespace-nowrap text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
						style={{
							backgroundColor: `${theme.colors.warning}10`,
							color: theme.colors.warning,
							border: `1px solid ${theme.colors.warning}25`,
						}}
						title={`Change effort level${shortcutSuffix(shortcutKeys)}`}
					>
						<Gauge className="w-3 h-3 shrink-0" />
						<span>{currentEffort || (studio ? 'Effort' : 'default')}</span>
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
							className={studio ? 'w-[244px]' : 'w-[196px]'}
						>
							<ShortcutHint
								theme={theme}
								keys={shortcutKeys ?? []}
								label={studio ? 'Model & effort' : 'Effort:'}
								variant="row"
							/>
							<div
								ref={effortListRef}
								data-effort-list
								className="max-h-64 overflow-y-auto scrollbar-thin flex flex-col"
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
											className="w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs whitespace-nowrap hover:bg-[var(--bg-hover-wash)] focus:bg-[var(--bg-hover-wash)] focus:outline-none transition-colors"
											style={{
												color: isSelected
													? studio
														? theme.colors.accent
														: theme.colors.warning
													: theme.colors.textMain,
												backgroundColor: isSelected
													? 'var(--studio-active, var(--bg-hover-wash))'
													: undefined,
											}}
										>
											<span className="w-3.5 shrink-0 flex items-center justify-center">
												{isSelected && <Check className="w-3 h-3" aria-hidden="true" />}
											</span>
											<span className="truncate flex-1">{effort || '(default)'}</span>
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

interface ModelMenuRowsProps {
	theme: Theme;
	studio: boolean;
	/** The provider's models left after the filter and the row cap, `''` for the agent default. */
	models: readonly string[];
	/** How many provider models the filter matched before the row cap. */
	filteredCount: number;
	typedModel: string;
	currentModel?: string;
	/** Keyboard-highlighted provider row, `-1` for none. */
	highlightedIdx: number;
	onHighlight: (idx: number) => void;
	autoModelTitle?: string;
	/** Codex: which provider rows carry a Daybreak mark. */
	daybreak?: CodexDaybreakControl | null;
	onProviderModel: (model: string) => void;
	/** The source models under the provider's, when the menu lists them. */
	sourceMenu?: ModelSourceMenu & { providerLabel: string; onPicked: () => void };
}

/**
 * The model menu's rows: the provider's models, then each source's under its
 * name. The provider's are headed by the provider's name only while a source
 * group follows them, the way the Model field in Edit Agent draws them.
 */
function ModelMenuRows({
	theme,
	studio,
	models,
	filteredCount,
	typedModel,
	currentModel,
	highlightedIdx,
	onHighlight,
	autoModelTitle,
	daybreak,
	onProviderModel,
	sourceMenu,
}: ModelMenuRowsProps) {
	const selectedSpec = sourceMenu?.selectedSpec ?? null;
	const groups = sourceMenu?.groups ?? [];
	const header = (label: string) => (
		<div
			className="px-3 pt-2 pb-1 text-2xs font-bold uppercase tracking-wide"
			style={{ color: theme.colors.textDim }}
		>
			{label}
		</div>
	);
	const row = (
		key: string,
		label: string,
		chosen: boolean,
		onClick: () => void,
		extra?: {
			title?: string;
			testId?: string;
			value?: string;
			idx?: number;
			highlighted?: boolean;
			wrap?: boolean;
			opacity?: number;
			trailing?: ReactNode;
		}
	) => (
		<button
			key={key}
			type="button"
			role="menuitemradio"
			aria-checked={chosen}
			data-model-option-idx={extra?.idx}
			data-testid={extra?.testId}
			data-value={extra?.value}
			onMouseEnter={extra?.idx !== undefined ? () => onHighlight(extra.idx!) : undefined}
			onClick={onClick}
			className="w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs font-mono hover:bg-[var(--bg-hover-wash)] transition-colors"
			style={{
				color: chosen ? theme.colors.accent : theme.colors.textMain,
				backgroundColor:
					chosen || extra?.highlighted ? 'var(--studio-active, var(--bg-hover-wash))' : undefined,
			}}
			title={extra?.title ?? label}
		>
			<span className="w-3.5 shrink-0 flex items-center justify-center">
				{chosen && <Check className="w-3 h-3" aria-hidden="true" />}
			</span>
			<span
				className={
					extra?.wrap
						? 'min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]'
						: 'truncate flex-1'
				}
				style={{ opacity: extra?.opacity }}
			>
				{label}
			</span>
			{extra?.trailing}
		</button>
	);
	return (
		<>
			{sourceMenu && groups.length > 0 && models.length > 0 && header(sourceMenu.providerLabel)}
			{models.map((model, idx) => {
				const chosen = model === (currentModel || '') && !selectedSpec;
				return row(
					model || '__default__',
					model ? modelChoiceLabel(model) : '(default)',
					chosen,
					() => onProviderModel(model),
					{
						title: isAutoModel(model) ? autoModelTitle : model || '(default)',
						idx,
						highlighted: idx === highlightedIdx,
						wrap: studio && chosen,
						opacity: daybreakNameOpacity(daybreak, model),
						trailing: <DaybreakModelMark theme={theme} control={daybreak} model={model} />,
					}
				);
			})}
			{filteredCount > models.length && (
				<div className="px-3 py-1.5 text-2xs" style={{ color: theme.colors.textDim }}>
					Showing {models.length} of {filteredCount} models. Type to filter.
				</div>
			)}
			{sourceMenu &&
				groups.map((group) => (
					<div key={group.label} data-testid="model-source-group">
						{header(group.label)}
						{group.options.map((option) =>
							row(
								option.value,
								option.label,
								option.value === selectedSpec,
								() => {
									sourceMenu.onSelect(option.value);
									sourceMenu.onPicked();
								},
								{ testId: 'model-source-option', value: option.value }
							)
						)}
					</div>
				))}
			{sourceMenu?.loading && (
				<div className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
					Listing model sources...
				</div>
			)}
			{filteredCount === 0 && groups.length === 0 && typedModel.trim() && (
				<button
					type="button"
					onClick={() => onProviderModel(typedModel.trim())}
					className="w-full text-left px-3 py-2 text-xs font-mono hover:bg-[var(--bg-hover-wash)] transition-colors"
					style={{ color: theme.colors.accent }}
				>
					Use custom ID: {typedModel.trim()}
				</button>
			)}
		</>
	);
}

/**
 * {@link ModelMenuRows} with the agent's source models. Its own component so the
 * sources are asked for their models only while the menu is open.
 */
function ModelMenuRowsWithSources({
	binding,
	query,
	onSourcePicked,
	...props
}: Omit<ModelMenuRowsProps, 'sourceMenu'> & {
	binding: ModelSourceMenuBinding;
	query: string;
	onSourcePicked: () => void;
}) {
	const menu = useModelSourceMenu(binding, query);
	return (
		<ModelMenuRows
			{...props}
			sourceMenu={{
				...menu,
				providerLabel: getAgentDisplayName(binding.toolType),
				onPicked: onSourcePicked,
			}}
		/>
	);
}
