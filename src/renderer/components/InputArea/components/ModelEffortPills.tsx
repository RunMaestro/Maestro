import { memo, useState } from 'react';
import type React from 'react';
import { Gauge, RefreshCw, Sparkles } from 'lucide-react';
import type { Theme } from '../../../types';
import { ShortcutHint, shortcutSuffix } from '../../ui/ShortcutHint';
import { isAutoModel } from '../../../../shared/autoModel';
import { modelChoiceLabel } from '../../../../shared/autoTurn';
import { FilterInput } from '../../ui/FilterInput';
import { ResizeHandles } from '../../ui/ResizeHandles';
import { useResizableModal } from '../../../hooks/ui/useResizableModal';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { isImeComposing } from '../../../utils/ime';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import {
	useModelSourceMenu,
	type ModelSourceMenu,
	type ModelSourceMenuBinding,
} from '../../shared/ModelSourceDetails';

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
	 * model while a source is in force runs the tab on its provider again. Omit it (the queued-message editor) and the menu names the
	 * source and points at Edit Agent instead.
	 */
	modelSources?: ModelSourceMenuBinding;
	currentEffort?: string;
	availableModels: string[];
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
	modelMenuOpen: boolean;
	setModelMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
	modelMenuRef: React.RefObject<HTMLDivElement>;
	effortMenuOpen: boolean;
	setEffortMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
	effortMenuRef: React.RefObject<HTMLDivElement>;
	/**
	 * Which edge of the pills the menus line up with. `start` (default) opens
	 * them rightward from the pill's left edge, for the composer's left-aligned
	 * toolbar. `end` opens them leftward from the pill's right edge, for pills
	 * pushed to the right of their container (the queued-message editor): a
	 * menu opened rightward there overflows the container, and focusing its
	 * filter scrolls the whole dialog sideways to reveal it.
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
	availableModels,
	availableEfforts,
	autoModelTitle,
	onModelChange,
	onEffortChange,
	onRefreshModels,
	refreshingModels = false,
	modelMenuOpen,
	setModelMenuOpen,
	modelMenuRef,
	effortMenuOpen,
	setEffortMenuOpen,
	effortMenuRef,
	menuAlign = 'start',
}: ModelEffortPillsProps) {
	const alignEnd = menuAlign === 'end';
	const menuEdgeClass = alignEnd ? 'right-0' : 'left-0';
	const [typedModel, setTypedModel] = useState('');
	const [modelFilter, setModelFilter] = useState('');
	const modelMenu = useResizableModal({
		resizeKey: 'composer-model-picker',
		defaultSize: { width: 420, height: 320 },
		minSize: { width: 260, height: 180 },
		anchor: alignEnd ? 'bottom-right' : 'bottom-left',
		enabled: isVisible && modelMenuOpen,
	});
	const modelOptions = availableModels.includes('') ? availableModels : ['', ...availableModels];
	const query = modelFilter.trim().toLowerCase();
	const filteredModels = modelOptions.filter((model) =>
		(model ? modelChoiceLabel(model) : '(default)').toLowerCase().includes(query)
	);

	if (!isVisible) {
		return null;
	}

	// A provider model (listed, typed or the default) runs the tab on its
	// provider again: picking it must not leave a source in force that hides it.
	const chooseProviderModel = (model: string) => {
		onModelChange?.(model);
		if (modelSources?.value.type === 'source') modelSources.onChange({ type: 'provider' });
		setModelMenuOpen(false);
	};
	const listProps: ModelMenuListProps = {
		theme,
		models: filteredModels,
		currentModel,
		autoModelTitle,
		onProviderModel: chooseProviderModel,
	};
	// Source pills say where the model runs; with no way to change it here, the
	// tooltip and the menu point at Edit Agent.
	const sourceFixedHere = runOn && !modelSources;

	return (
		<>
			{(runOn || (onModelChange && (availableModels.length > 0 || modelSources))) && (
				<div className="relative min-w-0 max-w-full" ref={modelMenuRef} data-tour="model-selector">
					<button
						onClick={() => {
							if (!onModelChange) return;
							setModelFilter('');
							setModelMenuOpen(!modelMenuOpen);
							setEffortMenuOpen(false);
						}}
						className="flex max-w-full items-center gap-1 whitespace-nowrap text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
						style={{
							backgroundColor: `${theme.colors.accent}10`,
							color: theme.colors.accent,
							border: `1px solid ${theme.colors.accent}25`,
						}}
						title={
							sourceFixedHere
								? `Model source: ${runOn}. This source overrides named provider models. Change the model source in Edit Agent > Models.`
								: runOn
									? `Model source: ${runOn}. Click to change${shortcutSuffix(shortcutKeys)}`
									: isAutoModel(currentModel) && autoModelTitle
										? `${autoModelTitle} Click to change${shortcutSuffix(shortcutKeys)}`
										: `Change model${shortcutSuffix(shortcutKeys)}`
						}
					>
						<Sparkles className="w-3 h-3 shrink-0" />
						<span className="max-w-48 truncate">
							{runOn ?? (currentModel ? modelChoiceLabel(currentModel) : 'default')}
						</span>
					</button>
					{modelMenuOpen && onModelChange && (
						<div
							ref={modelMenu.modalRef}
							data-testid="model-picker"
							className={`absolute bottom-full ${menuEdgeClass} mb-1 flex flex-col rounded z-50`}
							style={{
								...modelMenu.style,
								...elevatedSurfaceStyle(theme),
							}}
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
							{sourceFixedHere && (
								<p className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
									Model source: {runOn}. This source overrides named provider models. Change the
									model source in Edit Agent &gt; Models.
								</p>
							)}
							<div className="shrink-0 flex p-2">
								<FilterInput
									theme={theme}
									value={modelFilter}
									onChange={setModelFilter}
									placeholder="Filter models..."
									width={0}
									className="flex-1 min-w-0"
									autoFocus
									onKeyDown={(event) => {
										event.stopPropagation();
										if (event.key === 'Escape') setModelMenuOpen(false);
									}}
								/>
							</div>
							<div className="flex-1 min-h-0 overflow-auto scrollbar-thin">
								{modelSources ? (
									<ModelMenuListWithSources
										{...listProps}
										binding={modelSources}
										query={modelFilter}
										onSourcePicked={() => setModelMenuOpen(false)}
									/>
								) : (
									<ModelMenuList {...listProps} />
								)}
							</div>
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
							<div
								className="shrink-0 border-t px-3 py-1.5"
								style={{ borderColor: theme.colors.border }}
							>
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
										if (isImeComposing(e)) {
											return;
										}
										const next = typedModel.trim();
										if (!next) {
											return;
										}
										setTypedModel('');
										chooseProviderModel(next);
									}}
									placeholder="Or type a model ID"
									aria-label="Use a model ID that is not listed"
									className="w-full bg-transparent text-xs font-mono outline-none placeholder:opacity-50"
									style={{ color: theme.colors.textMain }}
								/>
							</div>
							<ResizeHandles
								onResizeStart={modelMenu.onResizeStart}
								onResetSize={modelMenu.onResetSize}
								canReset={modelMenu.canReset}
								accentColor={theme.colors.accent}
								directions={alignEnd ? ['n', 'w', 'nw'] : ['n', 'e', 'ne']}
							/>
						</div>
					)}
				</div>
			)}
			{onEffortChange && availableEfforts.some((e) => e !== '') && (
				<div className="relative shrink-0" ref={effortMenuRef} data-tour="effort-selector">
					<button
						onClick={() => {
							setEffortMenuOpen(!effortMenuOpen);
							setModelMenuOpen(false);
						}}
						className="flex items-center gap-1 whitespace-nowrap text-2xs px-2 py-1 rounded-full cursor-pointer transition-all opacity-60 hover:opacity-100"
						style={{
							backgroundColor: `${theme.colors.warning}10`,
							color: theme.colors.warning,
							border: `1px solid ${theme.colors.warning}25`,
						}}
						title={`Change effort level${shortcutSuffix(shortcutKeys)}`}
					>
						<Gauge className="w-3 h-3 shrink-0" />
						<span>{currentEffort || 'default'}</span>
					</button>
					{effortMenuOpen && (
						<div
							className={`absolute bottom-full ${menuEdgeClass} mb-1 rounded z-50`}
							style={{
								...elevatedSurfaceStyle(theme),
							}}
						>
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
						</div>
					)}
				</div>
			)}
		</>
	);
});

interface ModelMenuListProps {
	theme: Theme;
	/** The provider's models left after the filter, `''` for the agent default. */
	models: readonly string[];
	currentModel?: string;
	autoModelTitle?: string;
	onProviderModel: (model: string) => void;
	/** The source models under the provider's, when the menu lists them. */
	sourceMenu?: ModelSourceMenu & { providerLabel: string; onPicked: () => void };
}

/**
 * The model menu's rows: the provider's models, then each source's under its
 * name. The provider's are headed by the provider's name only while a source
 * group follows them, the way the Model field in Edit Agent draws them.
 */
function ModelMenuList({
	theme,
	models,
	currentModel,
	autoModelTitle,
	onProviderModel,
	sourceMenu,
}: ModelMenuListProps) {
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
		extra?: { title?: string; testId?: string; value?: string }
	) => (
		<button
			key={key}
			onClick={onClick}
			title={extra?.title}
			data-testid={extra?.testId}
			data-value={extra?.value}
			className="w-full text-left px-3 py-1.5 text-xs font-mono whitespace-nowrap hover:bg-white/10 transition-colors"
			style={{
				color: chosen ? theme.colors.accent : theme.colors.textMain,
				backgroundColor: chosen ? 'rgba(255,255,255,0.05)' : undefined,
			}}
		>
			{label}
		</button>
	);
	return (
		<>
			{sourceMenu && groups.length > 0 && models.length > 0 && header(sourceMenu.providerLabel)}
			{models.map((model) =>
				row(
					model || '__default__',
					model ? modelChoiceLabel(model) : '(default)',
					model === currentModel && !selectedSpec,
					() => onProviderModel(model),
					{ title: isAutoModel(model) ? autoModelTitle : undefined }
				)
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
			{models.length === 0 && groups.length === 0 && !sourceMenu?.loading && (
				<div className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
					No matching models
				</div>
			)}
		</>
	);
}

/**
 * {@link ModelMenuList} with the agent's source models. Its own component so the
 * sources are asked for their models only while the menu is open.
 */
function ModelMenuListWithSources({
	binding,
	query,
	onSourcePicked,
	...props
}: Omit<ModelMenuListProps, 'sourceMenu'> & {
	binding: ModelSourceMenuBinding;
	query: string;
	onSourcePicked: () => void;
}) {
	const menu = useModelSourceMenu(binding, query);
	return (
		<ModelMenuList
			{...props}
			sourceMenu={{
				...menu,
				providerLabel: getAgentDisplayName(binding.toolType),
				onPicked: onSourcePicked,
			}}
		/>
	);
}
