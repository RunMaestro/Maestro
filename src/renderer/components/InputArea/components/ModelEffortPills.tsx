import { memo, useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type React from 'react';
import { Check, Gauge, RefreshCw, Sparkles } from 'lucide-react';
import type { Theme } from '../../../types';
import { ResizeHandles } from '../../ui/ResizeHandles';
import { ShortcutHint, shortcutSuffix } from '../../ui/ShortcutHint';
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
	studioResolvedModelParts,
} from '../../../utils/modelFamily';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { useResizableAnchoredMenu } from '../../../hooks/ui/useResizableAnchoredMenu';
import { COMPOSER_CARD } from '../../../utils/composerCard';
import { ModelChoices } from './ModelChoices';

const MENU_GAP = 6;
const MODEL_MENU_MIN_SIZE = { width: 240, height: 200 };
/** The header, the Daybreak row and the filter, over about nine models. */
const MODEL_MENU_DEFAULT_HEIGHT = 350;

/** A pill on the right of the window opens its menu leftwards. */
function menuAlign(anchorRef: RefObject<HTMLElement>): 'start' | 'end' {
	const anchorLeft = anchorRef.current?.getBoundingClientRect().left ?? 0;
	return anchorLeft < window.innerWidth * 0.45 ? 'start' : 'end';
}

/** The model menu's frame: the user sizes it, and it opens at that size next time. */
function ModelMenuPortal({
	theme,
	anchorRef,
	placement,
	clearOf,
	defaultWidth,
	children,
}: {
	theme: Theme;
	anchorRef: RefObject<HTMLElement>;
	placement: 'above' | 'below';
	clearOf?: string;
	defaultWidth: number;
	/** Handed the class that lets the model list fill the frame. */
	children: (listClassName: string) => ReactNode;
}) {
	const { menuRef, style, handleProps } = useResizableAnchoredMenu(anchorRef, {
		resizeKey: 'model-menu',
		defaultSize: { width: defaultWidth, height: MODEL_MENU_DEFAULT_HEIGHT },
		minSize: MODEL_MENU_MIN_SIZE,
		placement,
		align: menuAlign(anchorRef),
		gap: MENU_GAP,
		clearOf,
	});
	// A handle on the right edge would sit on the list's scrollbar.
	const listClassName = handleProps.directions.includes('e') ? 'min-h-0 mr-2' : 'min-h-0';
	return createPortal(
		<div
			ref={menuRef}
			role="menu"
			aria-label="Choose model"
			data-model-menu-portal=""
			className="fixed rounded-lg z-[100] flex flex-col overflow-hidden"
			style={{ ...style, ...elevatedSurfaceStyle(theme) }}
		>
			{children(listClassName)}
			<ResizeHandles
				{...handleProps}
				contained
				accentColor={theme.colors.accent}
				testIdPrefix="model-menu-resize"
			/>
		</div>,
		document.body
	);
}

function EffortMenuPortal({
	theme,
	anchorRef,
	contentKey,
	placement = 'above',
	clearOf,
	className,
	children,
}: {
	theme: Theme;
	anchorRef: RefObject<HTMLElement>;
	contentKey: number;
	/** Which side of the pill the menu opens on (see `menuPlacement`). */
	placement?: 'above' | 'below';
	clearOf?: string;
	className?: string;
	children: ReactNode;
}) {
	const menuRef = useRef<HTMLDivElement>(null);
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		placement,
		align: menuAlign(anchorRef),
		gap: MENU_GAP,
		contentKey,
		clearOf,
	});
	// Above the pill the menu grows upwards, so where it stands says nothing about its room.
	const cap = placement === 'above' && !clearOf ? window.innerHeight - 16 : maxHeight;
	return createPortal(
		<div
			ref={menuRef}
			role="menu"
			aria-label="Choose effort level"
			data-effort-menu-portal=""
			className={`fixed rounded-lg z-[100] flex flex-col overflow-hidden ${className ?? ''}`}
			style={{
				left,
				top,
				maxHeight: Number.isFinite(cap) ? cap : undefined,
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
}

export const ModelEffortPills = memo(function ModelEffortPills({
	isVisible,
	theme,
	shortcutKeys,
	currentModel,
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
}: ModelEffortPillsProps) {
	const daybreakSwitch = useDaybreakSwitch(daybreak, currentModel ?? '', onDaybreakChange);
	const modelTriggerRef = useRef<HTMLButtonElement>(null);
	const effortTriggerRef = useRef<HTMLButtonElement>(null);
	const effortListRef = useRef<HTMLDivElement>(null);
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

	const hasEfforts = !!onEffortChange && availableEfforts.some((e) => e !== '');
	const clearOf = studio ? COMPOSER_CARD : undefined;
	const cliName = provider ? getAgentDisplayName(provider) : 'the CLI';
	const inheritedModel = lastReportedModel || cliDefaultModel;
	const displayedModel = currentModel || inheritedModel;
	const displayedEffort = currentEffort || cliDefaultEffort;
	const modelParts =
		studio && displayedModel ? studioResolvedModelParts(currentModel, inheritedModel) : null;
	const modelLabel = studio
		? displayedModel
			? studioResolvedModelName(currentModel, inheritedModel)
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
					<div className="relative min-w-0" ref={modelMenuRef} data-tour="model-selector">
						<button
							ref={modelTriggerRef}
							type="button"
							onClick={() => {
								setModelMenuOpen(!modelMenuOpen);
								setEffortMenuOpen(false);
							}}
							aria-haspopup="menu"
							aria-expanded={modelMenuOpen}
							className="flex max-w-full items-center gap-1 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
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
							{studio && modelParts?.provider ? (
								<span
									className="inline-flex items-center gap-1.5 min-w-0 max-w-[260px]"
									aria-label={modelLabel}
								>
									<span data-studio-run-provider>{modelParts.provider}</span>
									<span className="truncate">{modelParts.model}</span>
								</span>
							) : suffixLength ? (
								<span className="inline-flex min-w-0 max-w-[220px]" aria-label={modelLabel}>
									<span className="truncate">{modelLabel.slice(0, -suffixLength)}</span>
									<span className="shrink-0">{modelLabel.slice(-suffixLength)}</span>
								</span>
							) : (
								<span className={studio ? 'max-w-[240px] truncate' : 'max-w-[140px] truncate'}>
									{modelLabel}
								</span>
							)}
						</button>
						{modelMenuOpen && (
							<ModelMenuPortal
								theme={theme}
								anchorRef={modelTriggerRef}
								placement={menuPlacement}
								clearOf={clearOf}
								defaultWidth={studio ? 404 : 340}
							>
								{(listClassName) => (
									<>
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
										<ModelChoices
											theme={theme}
											studio={studio}
											availableModels={availableModels}
											currentModel={currentModel}
											defaultNote={inheritedNote(
												inheritedModel && studioModelName(inheritedModel),
												'model'
											)}
											daybreak={daybreak}
											listClassName={listClassName}
											onPick={(model) => {
												onModelChange(model);
												setModelMenuOpen(false);
											}}
											onKeyboardClose={() => {
												setModelMenuOpen(false);
												modelTriggerRef.current?.focus();
											}}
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
									</>
								)}
							</ModelMenuPortal>
						)}
					</div>
				)}
			{hasEfforts && (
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
						<EffortMenuPortal
							theme={theme}
							anchorRef={effortTriggerRef}
							contentKey={availableEfforts.length}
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
							</div>
						</EffortMenuPortal>
					)}
				</div>
			)}
		</>
	);
});
