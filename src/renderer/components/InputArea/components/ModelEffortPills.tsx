import { memo, useLayoutEffect, useRef, useState } from 'react';
import type React from 'react';
import { Gauge, RefreshCw, Sparkles } from 'lucide-react';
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

/** Closest a menu may come to the window's edge. */
const MENU_EDGE_GAP_PX = 8;

/**
 * A pill's drop menu. It opens from the pill's left edge and slides left by
 * whatever would run past the window: the pills sit at the right of their row,
 * so on a phone most of the menu was off the screen.
 */
function PillMenu({
	theme,
	className,
	children,
}: {
	theme: Theme;
	className: string;
	children: React.ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const [shift, setShift] = useState(0);

	useLayoutEffect(() => {
		const rect = ref.current?.getBoundingClientRect();
		if (!rect) return;
		const overflow = rect.right - (window.innerWidth - MENU_EDGE_GAP_PX);
		if (overflow > 0) setShift(Math.min(overflow, Math.max(0, rect.left - MENU_EDGE_GAP_PX)));
	}, []);

	return (
		<div
			ref={ref}
			className={`absolute left-0 rounded z-50 max-w-[calc(100vw-16px)] ${className}`}
			style={{ ...elevatedSurfaceStyle(theme), marginLeft: -shift }}
		>
			{children}
		</div>
	);
}

export const ModelEffortPills = memo(function ModelEffortPills({
	isVisible,
	theme,
	shortcutKeys,
	currentModel,
	currentEffort,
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
	const [typedModel, setTypedModel] = useState('');
	const daybreakSwitch = useDaybreakSwitch(daybreak, currentModel ?? '', onDaybreakChange);
	const menuPositionClass = menuPlacement === 'below' ? 'top-full mt-1' : 'bottom-full mb-1';

	if (!isVisible) {
		return null;
	}

	return (
		<>
			{onModelChange && (availableModels.length > 0 || showModelPillWhenEmpty) && (
				<div className="relative" ref={modelMenuRef} data-tour="model-selector">
					<button
						onClick={() => {
							setModelMenuOpen(!modelMenuOpen);
							setEffortMenuOpen(false);
						}}
						className="flex items-center gap-1 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
						style={{
							backgroundColor: `${theme.colors.accent}10`,
							color: theme.colors.accent,
							border: `1px solid ${theme.colors.accent}25`,
						}}
						title={`${modelPillTitle}${shortcutSuffix(shortcutKeys)}`}
					>
						<Sparkles className="w-3 h-3" />
						<span>{currentModel || 'default'}</span>
					</button>
					{modelMenuOpen && (
						<PillMenu
							theme={theme}
							className={`${menuPositionClass} ${hiddenModelsNote || daybreak ? 'min-w-[16rem]' : ''}`}
						>
							<ShortcutHint
								theme={theme}
								keys={shortcutKeys ?? []}
								label="Try:"
								variant="row"
								trailing={
									onRefreshModels && (
										<button
											type="button"
											onClick={onRefreshModels}
											disabled={refreshingModels}
											className="flex items-center gap-1 font-sans rounded px-1 transition-opacity opacity-80 hover:opacity-100 disabled:cursor-default"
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
							{daybreak && (
								<DaybreakSwitchRow
									theme={theme}
									on={daybreak.on}
									onToggle={daybreakSwitch.toggle}
									refusal={daybreakSwitch.refusal}
									className="border-b px-3 py-2"
								/>
							)}
							<div className="max-h-48 overflow-y-auto scrollbar-thin">
								{(availableModels.includes('') ? availableModels : ['', ...availableModels]).map(
									(model) => (
										<button
											key={model || '__default__'}
											data-model-option={model}
											aria-current={model === currentModel ? 'true' : undefined}
											onClick={() => {
												onModelChange(model);
												setModelMenuOpen(false);
											}}
											className="w-full flex items-center justify-between gap-3 text-left px-3 py-1.5 text-xs font-mono whitespace-nowrap hover:bg-white/10 transition-colors"
											style={{
												color: model === currentModel ? theme.colors.accent : theme.colors.textMain,
												backgroundColor:
													model === currentModel ? 'rgba(255,255,255,0.05)' : undefined,
											}}
										>
											<span style={{ opacity: daybreakNameOpacity(daybreak, model) }}>
												{model || '(default)'}
											</span>
											<DaybreakModelMark theme={theme} control={daybreak} model={model} />
										</button>
									)
								)}
							</div>
							{/* w-0 + min-w-full: the note wraps to the menu's width instead of setting it. */}
							{hiddenModelsNote && (
								<p
									className="w-0 min-w-full border-t px-3 py-1.5 text-2xs"
									style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
									data-testid="hidden-models-note"
								>
									{hiddenModelsNote}
								</p>
							)}
							{/*
							 * Escape hatch for a model discovery cannot know about: a preview or
							 * limited-access model that the CLI's published catalog does not list
							 * and that this machine has never run. The typed ID is applied like
							 * any other selection, so it persists as the tab's model.
							 *
							 * It reaches this dropdown only once the CLI records a run of it in
							 * `lastModelUsage`, which the interactive (maestro-p) spawn path does
							 * and `claude --print` does not - so on an API-mode tab this field
							 * stays the way in.
							 */}
							<div className="border-t px-3 py-1.5" style={{ borderColor: theme.colors.border }}>
								<input
									type="text"
									value={typedModel}
									onChange={(e) => setTypedModel(e.target.value)}
									onKeyDown={(e) => {
										// The composer and the global shortcuts both listen for plain
										// keys; typing a model ID must not reach them. That includes
										// Escape, which elsewhere interrupts the turn - but swallowing
										// it outright left the field with no way out, so it closes the
										// menu here instead of doing nothing.
										e.stopPropagation();
										if (e.key === 'Escape') {
											setTypedModel('');
											setModelMenuOpen(false);
											return;
										}
										if (e.key !== 'Enter') {
											return;
										}
										// Enter confirms an IME candidate mid-composition; committing
										// there would apply half a model ID and close the menu.
										if (e.nativeEvent.isComposing) {
											return;
										}
										const next = typedModel.trim();
										if (!next) {
											return;
										}
										onModelChange(next);
										setTypedModel('');
										setModelMenuOpen(false);
									}}
									placeholder="Or type a model ID"
									aria-label="Use a model ID that is not listed"
									className="w-full bg-transparent text-xs font-mono outline-none placeholder:opacity-50"
									style={{ color: theme.colors.textMain }}
								/>
							</div>
						</PillMenu>
					)}
				</div>
			)}
			{onEffortChange && availableEfforts.some((e) => e !== '') && (
				<div className="relative" ref={effortMenuRef} data-tour="effort-selector">
					<button
						onClick={() => {
							setEffortMenuOpen(!effortMenuOpen);
							setModelMenuOpen(false);
						}}
						className="flex items-center gap-1 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
						style={{
							backgroundColor: `${theme.colors.warning}10`,
							color: theme.colors.warning,
							border: `1px solid ${theme.colors.warning}25`,
						}}
						title={`Change effort level${shortcutSuffix(shortcutKeys)}`}
					>
						<Gauge className="w-3 h-3" />
						<span>{currentEffort || 'default'}</span>
					</button>
					{effortMenuOpen && (
						<PillMenu theme={theme} className={menuPositionClass}>
							<ShortcutHint theme={theme} keys={shortcutKeys ?? []} label="Try:" variant="row" />
							<div className="max-h-48 overflow-y-auto scrollbar-thin">
								{availableEfforts.map((effort) => (
									<button
										key={effort}
										onClick={() => {
											onEffortChange(effort);
											setEffortMenuOpen(false);
										}}
										className="w-full text-left px-3 py-1.5 text-xs whitespace-nowrap hover:bg-white/10 transition-colors"
										style={{
											color:
												effort === currentEffort ? theme.colors.warning : theme.colors.textMain,
											backgroundColor:
												effort === currentEffort ? 'rgba(255,255,255,0.05)' : undefined,
										}}
									>
										{effort || '(default)'}
									</button>
								))}
							</div>
						</PillMenu>
					)}
				</div>
			)}
		</>
	);
});
