import { memo, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type React from 'react';
import { Check, Gauge, RefreshCw, Search, Sparkles } from 'lucide-react';
import type { Theme, ThinkingMode } from '../../../types';
import { ShortcutHint, ShortcutKeys, shortcutSuffix } from '../../ui/ShortcutHint';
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
import {
	studioEffortName,
	studioModelName,
	studioResolvedModelName,
} from '../../../utils/modelFamily';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { COMPOSER_CARD } from '../../../utils/composerCard';

function AnchoredDropdownPortal({
	theme,
	anchorRef,
	contentKey,
	ariaLabel,
	portalAttr,
	placement = 'above',
	clearOf,
	className,
	children,
}: {
	theme: Theme;
	anchorRef: RefObject<HTMLElement>;
	contentKey: number;
	ariaLabel: string;
	portalAttr: 'model' | 'effort';
	/** Which side of the pill the menu opens on (see `menuPlacement`). */
	placement?: 'above' | 'below';
	clearOf?: string;
	className?: string;
	children: ReactNode;
}) {
	const menuRef = useRef<HTMLDivElement>(null);
	const anchorLeft = anchorRef.current?.getBoundingClientRect().left ?? 0;
	const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
	const align = anchorLeft < viewportW * 0.45 ? 'start' : 'end';
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		placement,
		align,
		gap: 6,
		contentKey,
		clearOf,
	});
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
				left,
				top,
				maxHeight: Number.isFinite(maxHeight) ? maxHeight : undefined,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			{children}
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
	currentEffort?: string;
	provider?: string;
	/** True when an inline CLI pill sits right beside this picker, so "Default model" avoids repeating the CLI name. */
	providerShownBeside?: boolean;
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
	/** Studio: whether reasoning shows in the thread, chosen in the effort menu. */
	thinkingMode?: ThinkingMode;
	onThinkingModeChange?: (mode: ThinkingMode) => void;
	thinkingKeys?: string[];
}

const THINKING_CHOICES: { mode: ThinkingMode; label: string }[] = [
	{ mode: 'off', label: 'Hidden' },
	{ mode: 'on', label: 'While it works' },
	{ mode: 'sticky', label: 'Always' },
];

export const ModelEffortPills = memo(function ModelEffortPills({
	isVisible,
	theme,
	shortcutKeys,
	currentModel,
	currentEffort,
	provider,
	providerShownBeside = false,
	lastReportedModel,
	cliDefaultModel,
	cliDefaultEffort,
	availableModels,
	hiddenModelsNote,
	daybreak,
	onDaybreakChange,
	availableEfforts,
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
	thinkingMode,
	onThinkingModeChange,
	thinkingKeys,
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
		return allModelOptions.filter((m) => (m || '(default)').toLowerCase().includes(q));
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

	const hasEfforts = !!onEffortChange && availableEfforts.some((e) => e !== '');
	const showsThinking = thinkingMode !== undefined && !!onThinkingModeChange;
	const clearOf = studio ? COMPOSER_CARD : undefined;
	const cliName = provider ? getAgentDisplayName(provider) : 'the CLI';
	const inheritedModel = lastReportedModel || cliDefaultModel;
	const displayedModel = currentModel || inheritedModel;
	const displayedEffort = currentEffort || cliDefaultEffort;
	const modelLabel = studio
		? displayedModel
			? studioResolvedModelName(currentModel, inheritedModel)
			: providerShownBeside
				? // Nothing known: the pill says the CLI decides, below.
					''
				: provider
					? `${cliName} default`
					: 'Provider default'
		: currentModel || 'default';
	// What the "Default" row stands for, and who decides it when Maestro cannot know.
	const inheritedNote = (name: string | undefined, what: string) =>
		name ? `${name}, the last default seen from ${cliName}` : `${cliName} picks the ${what}`;
	// Keep short version or variant suffixes intact at split-screen widths.
	const suffixLength =
		studio && modelLabel.length > 15
			? (modelLabel.match(/[-_:]([a-z0-9.]{3,8})$/i)?.[1].length ?? 6)
			: 0;

	return (
		<>
			{onModelChange &&
				(availableModels.length > 0 || showModelPillWhenEmpty || (studio && !!displayedModel)) && (
					<div className="relative" ref={modelMenuRef} data-tour="model-selector">
						<button
							ref={modelTriggerRef}
							type="button"
							onClick={() => {
								setModelMenuOpen(!modelMenuOpen);
								setEffortMenuOpen(false);
							}}
							aria-haspopup="menu"
							aria-expanded={modelMenuOpen}
							className="flex items-center gap-1 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
							style={{
								backgroundColor: `${theme.colors.accent}10`,
								color: theme.colors.accent,
								border: `1px solid ${theme.colors.accent}25`,
							}}
							title={
								studio
									? `${
											currentModel
												? `This chat runs ${currentModel}`
												: inheritedModel
													? `${cliName} chose ${inheritedModel}`
													: `${cliName} picks the model from its own settings`
										}. ${modelPillTitle}${shortcutSuffix(shortcutKeys)}`
									: `${modelPillTitle}${shortcutSuffix(shortcutKeys)}`
							}
						>
							<Sparkles className="w-3 h-3 shrink-0" />
							{suffixLength ? (
								<span className="inline-flex min-w-0 max-w-[140px]" aria-label={modelLabel}>
									<span className="truncate">{modelLabel.slice(0, -suffixLength)}</span>
									<span className="shrink-0">{modelLabel.slice(-suffixLength)}</span>
								</span>
							) : (
								<span className="max-w-[140px] truncate">
									{modelLabel || (
										<>
											Model: CLI<span data-studio-pill-tail> default</span>
										</>
									)}
								</span>
							)}
						</button>
						{modelMenuOpen && (
							<AnchoredDropdownPortal
								theme={theme}
								anchorRef={modelTriggerRef}
								contentKey={displayedModels.length}
								ariaLabel="Choose model"
								portalAttr="model"
								placement={menuPlacement}
								clearOf={clearOf}
								className={
									studio ? 'w-[min(404px,calc(100vw-24px))]' : 'w-[min(340px,calc(100vw-24px))]'
								}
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
												className="flex items-center gap-1 font-sans rounded px-1 shrink-0 transition-opacity opacity-80 hover:opacity-100 disabled:cursor-default"
												style={{ color: theme.colors.accent }}
												title="Re-read the model list (picks up newly installed models)"
												aria-label="Refresh model list"
												aria-busy={refreshingModels}
											>
												<RefreshCw
													className={`w-3 h-3 ${refreshingModels ? 'animate-spin' : ''}`}
												/>
												<span>Refresh</span>
											</button>
										)
									}
								/>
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
											if (
												highlightedModelIdx >= 0 &&
												highlightedModelIdx < displayedModels.length
											) {
												e.preventDefault();
												onModelChange(displayedModels[highlightedModelIdx]);
												setTypedModel('');
												setModelMenuOpen(false);
												modelTriggerRef.current?.focus();
												return;
											}
											const next = typedModel.trim();
											if (!next) return;
											// If filter narrowed to an exact or single match, pick it; otherwise apply typed ID.
											const target =
												filteredModels.length === 1 && filteredModels[0] !== ''
													? filteredModels[0]
													: next;
											onModelChange(target);
											setTypedModel('');
											setModelMenuOpen(false);
											modelTriggerRef.current?.focus();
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
									className="max-h-60 overflow-y-auto scrollbar-thin flex flex-col"
								>
									{displayedModels.map((model, idx) => {
										const isSelected = model === (currentModel || '');
										const isHighlighted = idx === highlightedModelIdx;
										return (
											<button
												key={model || '__default__'}
												type="button"
												role="menuitemradio"
												aria-checked={isSelected}
												data-model-option-idx={idx}
												onMouseEnter={() => setHighlightedModelIdx(idx)}
												onClick={() => {
													onModelChange(model);
													setModelMenuOpen(false);
												}}
												className="w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs font-mono hover:bg-[var(--bg-hover-wash)] transition-colors"
												style={{
													color: isSelected ? theme.colors.accent : theme.colors.textMain,
													backgroundColor:
														isSelected || isHighlighted
															? 'var(--studio-active, var(--bg-hover-wash))'
															: undefined,
												}}
												title={model || '(default)'}
											>
												<span className="w-3.5 shrink-0 flex items-center justify-center">
													{isSelected && <Check className="w-3 h-3" aria-hidden="true" />}
												</span>
												<span
													className={
														studio && isSelected
															? 'min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]'
															: 'truncate flex-1'
													}
													style={{ opacity: daybreakNameOpacity(daybreak, model) }}
												>
													{studio ? studioModelName(model) : model || '(default)'}
												</span>
												{studio && !model && (
													<span data-studio-default-note>
														{inheritedNote(
															inheritedModel && studioModelName(inheritedModel),
															'model'
														)}
													</span>
												)}
												<DaybreakModelMark theme={theme} control={daybreak} model={model} />
											</button>
										);
									})}
									{filteredModels.length > displayedModels.length && (
										<div className="px-3 py-1.5 text-2xs" style={{ color: theme.colors.textDim }}>
											Showing {displayedModels.length} of {filteredModels.length} models. Type to
											filter.
										</div>
									)}
									{filteredModels.length === 0 && typedModel.trim() && (
										<button
											type="button"
											onClick={() => {
												onModelChange(typedModel.trim());
												setTypedModel('');
												setModelMenuOpen(false);
											}}
											className="w-full text-left px-3 py-2 text-xs font-mono hover:bg-[var(--bg-hover-wash)] transition-colors"
											style={{ color: theme.colors.accent }}
										>
											Use custom ID: {typedModel.trim()}
										</button>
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
			{(hasEfforts || showsThinking) && (
				<div className="relative" ref={effortMenuRef} data-tour="effort-selector">
					<button
						ref={effortTriggerRef}
						type="button"
						onClick={() => {
							setEffortMenuOpen(!effortMenuOpen);
							setModelMenuOpen(false);
						}}
						aria-haspopup="menu"
						aria-expanded={effortMenuOpen}
						className="flex items-center gap-1 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
						style={{
							backgroundColor: `${theme.colors.warning}10`,
							color: theme.colors.warning,
							border: `1px solid ${theme.colors.warning}25`,
						}}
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
							) : !hasEfforts ? (
								'Thinking'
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
							placement={menuPlacement}
							clearOf={clearOf}
							className={studio ? 'w-[272px]' : 'w-[196px]'}
						>
							<ShortcutHint
								theme={theme}
								keys={shortcutKeys ?? []}
								label={studio ? (hasEfforts ? 'Effort' : 'Thinking') : 'Effort:'}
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
								{hasEfforts &&
									availableEfforts.map((effort) => {
										const isSelected = effort === currentEffort;
										return (
											<button
												key={effort}
												type="button"
												role="menuitemradio"
												aria-checked={isSelected}
												onClick={() => {
													onEffortChange?.(effort);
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
								{showsThinking && (
									<>
										<div data-studio-effort-section>
											<span>Show thinking</span>
											{thinkingKeys && <ShortcutKeys theme={theme} keys={thinkingKeys} />}
										</div>
										{THINKING_CHOICES.map(({ mode, label }) => (
											<button
												key={mode}
												type="button"
												role="menuitemradio"
												aria-checked={mode === thinkingMode}
												onClick={() => {
													onThinkingModeChange?.(mode);
													setEffortMenuOpen(false);
													effortTriggerRef.current?.focus();
												}}
												className="w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs whitespace-nowrap hover:bg-[var(--bg-hover-wash)] focus:bg-[var(--bg-hover-wash)] focus:outline-none transition-colors"
												style={{
													color: theme.colors.textMain,
													backgroundColor:
														mode === thinkingMode ? 'var(--studio-active)' : undefined,
												}}
											>
												<span className="w-3.5 shrink-0 flex items-center justify-center">
													{mode === thinkingMode && (
														<Check className="w-3 h-3" aria-hidden="true" />
													)}
												</span>
												<span className="truncate flex-1">{label}</span>
											</button>
										))}
									</>
								)}
							</div>
						</AnchoredDropdownPortal>
					)}
				</div>
			)}
		</>
	);
});
