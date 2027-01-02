/**
 * ComposerOptionsSheet - everything the composer toolbar offers, on a phone.
 *
 * The desktop toolbar spreads History / Access / Thinking / Model / Effort
 * across one row of pills, each opening its own dropdown. At 390px that row
 * cannot hold them: it wrapped, then the model and effort pills crowded the
 * send button, and their dropdowns opened as anchored popovers sized for a
 * mouse. So on a phone the toolbar keeps only what a thumb reaches for while
 * typing (attach an image, send) plus a "..." that opens this sheet.
 *
 * Everything here is an ACCORDION rather than a tap-to-cycle pill. Access and
 * Thinking are three-state on the desktop toolbar and advance one step per
 * click, which is a fine control beside a mouse and a poor one on a
 * touchscreen: the user cannot see the options, cannot go back, and has to tap
 * twice through a state they did not want. Listing the options and letting one
 * be picked is the same information in a form a finger can use. History is a
 * plain boolean, so it stays a switch.
 *
 * Two jumps sit in the header, where a title would be: the agent switcher and the next unread tab.
 * Both are keyboard shortcuts on the desktop, and a phone has no keyboard for them.
 *
 * The rows themselves are the shared `PhoneSheetRows` vocabulary, so this sheet
 * and the file-preview actions sheet cannot drift on tap-target heights.
 */

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
	Brain,
	Eye,
	Gauge,
	History,
	Mail,
	Search,
	Sparkles,
	Terminal,
	Upload,
	Wand2,
} from 'lucide-react';
import type { Theme, ThinkingMode, ToolType } from '../../../types';
import { getAgentDisplayName, getPermissionModeLabel } from '../../../../shared/agentMetadata';
import { isAutoModel } from '../../../../shared/autoModel';
import { modelChoiceLabel } from '../../../../shared/autoTurn';
import { THINKING_MODES } from '../../../../shared/types';
import { PhoneBottomSheet } from '../../ui/PhoneBottomSheet';
import {
	PhoneSheetActionRow,
	PhoneSheetButtonRow,
	PhoneSheetOptionRow,
	PhoneSheetSection,
	PhoneSheetSwitchRow,
} from '../../ui/PhoneSheetRows';
import { useModelSourceMenu, type ModelSourceMenuBinding } from '../../shared/ModelSourceDetails';
import {
	DaybreakModelMark,
	DaybreakSwitchRow,
	daybreakNameOpacity,
} from '../../shared/CodexDaybreak';
import { useDaybreakSwitch } from '../../../hooks/agent/useCodexDaybreak';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import {
	studioEffortName,
	studioModelName,
	studioModelParts,
	studioResolvedModelName,
} from '../../../utils/modelFamily';
import { goToUnread } from '../../../services/unreadNavigation';
import { openCommandPalette } from '../../../services/commandPalette';
import { ACCESS_EXPLANATIONS, ACCESS_ICONS } from './accessExplanations';
import type { CodexDaybreakControl } from '../../../../shared/codexCyberAccess';

export type PermissionMode = 'full' | 'standard' | 'readonly';

export type ComposerOptionsSectionKey = 'cli' | 'access' | 'thinking' | 'effort' | 'model';

export interface ComposerProviderOptionConfig {
	current: ToolType;
	choices: ToolType[];
	parkedIds: Set<ToolType>;
	blocker: string | null;
	hasPriorTurns: boolean;
	onSelect: (destination: ToolType) => void;
}

interface ComposerOptionsSheetProps {
	open: boolean;
	onClose: () => void;
	theme: Theme;
	/** Optional section to auto-expand when the sheet opens from a direct status pill tap. */
	initialSection?: ComposerOptionsSectionKey | null;
	/** Studio inline CLI switcher for existing threads. */
	provider?: ComposerProviderOptionConfig;
	/** Provider id, so read-only reads as the agent's own word for it. */
	agentId?: string;
	tabSaveToHistory: boolean;
	onToggleTabSaveToHistory?: () => void;
	hasReadOnlyCapability: boolean;
	/** Whether `standard` is functional for this agent (has a working relay). */
	hasStandardCapability: boolean;
	permissionMode: PermissionMode;
	onPermissionModeChange: (mode: PermissionMode) => void;
	supportsThinking: boolean;
	tabShowThinking: ThinkingMode;
	onThinkingModeChange?: (mode: ThinkingMode) => void;
	currentModel?: string;
	/** Effective model source (model and source), when they override the provider model. */
	runOn?: string;
	/** The tab's model source, when the Model section lists and picks source models. */
	modelSources?: ModelSourceMenuBinding;
	/** What runs while no model is picked here, when Maestro knows it. */
	inheritedModel?: string;
	availableModels: string[];
	/** What the Auto row says for this agent. Auto itself is in `availableModels`. */
	autoModelTitle?: string;
	onModelChange?: (model: string) => void;
	/** Codex: the tab's Daybreak switch and per-model support, or null to draw neither. */
	daybreak?: CodexDaybreakControl | null;
	onDaybreakChange?: (on: boolean) => void;
	currentEffort?: string;
	inheritedEffort?: string;
	availableEfforts: string[];
	onEffortChange?: (effort: string) => void;
	/**
	 * Surface-specific rows, drawn after the built-in sections with the
	 * PhoneSheetRows primitives (the phone counterpart of the toolbar's
	 * `toolbarExtras`).
	 */
	extraRows?: ReactNode;
	onUploadFile?: () => void;
}

const THINKING_LABELS: Record<ThinkingMode, string> = {
	off: 'Off',
	on: 'On',
	sticky: 'Sticky',
};

export const ComposerOptionsSheet = memo(function ComposerOptionsSheet({
	open,
	onClose,
	theme,
	initialSection = null,
	provider,
	agentId,
	tabSaveToHistory,
	onToggleTabSaveToHistory,
	hasReadOnlyCapability,
	hasStandardCapability,
	permissionMode,
	onPermissionModeChange,
	supportsThinking,
	tabShowThinking,
	onThinkingModeChange,
	currentModel,
	runOn,
	modelSources,
	inheritedModel,
	availableModels,
	autoModelTitle,
	onModelChange,
	daybreak,
	onDaybreakChange,
	currentEffort,
	inheritedEffort,
	availableEfforts,
	onEffortChange,
	extraRows,
	onUploadFile,
}: ComposerOptionsSheetProps) {
	const daybreakSwitch = useDaybreakSwitch(daybreak, currentModel ?? '', onDaybreakChange);
	const studio = useSettingsStore(selectStudioEnabled);
	const cli = agentId ? getAgentDisplayName(agentId) : 'The CLI';
	/** Says who decides a setting that is left at its default. */
	const defaultNote = (name: string | undefined) =>
		name ? `${name}, the last default seen from ${cli}` : `${cli} picks it from its own settings`;
	const [expanded, setExpanded] = useState<string | null>(initialSection);
	const [modelFilter, setModelFilter] = useState('');
	const sectionRefs = useRef<Record<string, HTMLDivElement | null>>({});

	useEffect(() => {
		if (!open) return;
		setExpanded(initialSection ?? null);
		setModelFilter('');
		if (initialSection) {
			requestAnimationFrame(() => {
				sectionRefs.current[initialSection]?.scrollIntoView({
					block: 'start',
					behavior: 'auto',
				});
			});
		}
	}, [open, initialSection]);
	const toggle = (key: string) =>
		setExpanded((prev) => {
			const next = prev === key ? null : key;
			if (next) {
				requestAnimationFrame(() => {
					sectionRefs.current[next]?.scrollIntoView({
						block: 'nearest',
						behavior: 'smooth',
					});
				});
			}
			return next;
		});

	// `standard` is hidden for an agent with no working relay: offering it would
	// let the user pick a mode whose tool approvals never arrive.
	const permissionModes: PermissionMode[] = hasStandardCapability
		? ['full', 'standard', 'readonly']
		: ['full', 'readonly'];

	// A leading '' is the "(default)" entry - the agent's own configured model.
	const modelOptions = useMemo(
		() => (availableModels.includes('') ? availableModels : ['', ...availableModels]),
		[availableModels]
	);
	const filteredModels = useMemo(() => {
		const q = modelFilter.trim().toLowerCase();
		if (!q) return modelOptions;
		return modelOptions.filter((m) => (m || '(default)').toLowerCase().includes(q));
	}, [modelOptions, modelFilter]);
	const MODEL_DISPLAY_CAP = 60;
	const displayedModels = useMemo(() => {
		if (filteredModels.length <= MODEL_DISPLAY_CAP) return filteredModels;
		const head = filteredModels.slice(0, MODEL_DISPLAY_CAP);
		if (currentModel && filteredModels.includes(currentModel) && !head.includes(currentModel)) {
			return [currentModel, ...head.slice(0, MODEL_DISPLAY_CAP - 1)];
		}
		return head;
	}, [filteredModels, currentModel]);

	const onSource = modelSources?.value.type === 'source';
	// A provider model runs the tab on its provider again, so no source hides it.
	const chooseProviderModel = (model: string) => {
		onModelChange?.(model);
		if (onSource) modelSources?.onChange({ type: 'provider' });
	};

	return (
		<PhoneBottomSheet
			open={open}
			onClose={onClose}
			theme={theme}
			ariaLabel="Composer options"
			// No title: every row names itself, so the header line carries the jumps.
			headerActions={
				<PhoneSheetButtonRow
					theme={theme}
					buttons={[
						{
							icon: Wand2,
							label: 'Switch Agent',
							onSelect: () => {
								onClose();
								openCommandPalette('agents');
							},
							testId: 'composer-options-switch-agent',
						},
						{
							icon: Mail,
							label: 'Next Unread',
							onSelect: () => {
								onClose();
								goToUnread('next');
							},
							testId: 'composer-options-next-unread',
						},
					]}
				/>
			}
			// Give model search generous vertical space (82dvh) and keep effort/CLI
			// sheets tall enough (74dvh) so all options stay reachable without clipping.
			// Collapsed, it fits the jump buttons and every setting without a scroll.
			maxHeight={expanded === 'model' ? '82dvh' : expanded || provider ? '74dvh' : '68dvh'}
			// Opened by a plain tap, so no synthesized click trails the gesture and
			// the scrim can be live immediately.
			scrimArmMs={0}
			testId="composer-options-sheet"
		>
			{provider && provider.choices.length > 0 && (
				<div
					ref={(el) => {
						sectionRefs.current.cli = el;
					}}
				>
					<PhoneSheetSection
						icon={Terminal}
						label="CLI"
						value={getAgentDisplayName(provider.current)}
						accent={theme.colors.accent}
						expanded={expanded === 'cli'}
						onToggle={() => toggle('cli')}
						theme={theme}
						testId="composer-options-cli"
					>
						{provider.blocker ? (
							<div className="px-11 py-2 text-xs" style={{ color: theme.colors.textDim }}>
								{provider.blocker}
							</div>
						) : (
							<>
								{provider.choices.map((choice) => {
									const isCurrent = choice === provider.current;
									const isParked = !isCurrent && provider.parkedIds.has(choice);
									return (
										<PhoneSheetOptionRow
											key={choice}
											label={getAgentDisplayName(choice)}
											description={isParked ? 'Resumes parked session' : undefined}
											selected={isCurrent}
											accent={theme.colors.accent}
											onSelect={() => {
												provider.onSelect(choice);
												onClose();
											}}
											theme={theme}
											testId={`composer-options-cli-${choice}`}
										/>
									);
								})}
								{provider.hasPriorTurns && (
									<div className="px-11 pt-1 pb-1 text-2xs" style={{ color: theme.colors.textDim }}>
										Mid-thread switches hand off context to the next turn.
									</div>
								)}
							</>
						)}
					</PhoneSheetSection>
				</div>
			)}

			{onToggleTabSaveToHistory && (
				<PhoneSheetSwitchRow
					icon={History}
					label="History"
					checked={tabSaveToHistory}
					onToggle={onToggleTabSaveToHistory}
					accent={theme.colors.accent}
					theme={theme}
					testId="composer-options-history"
				/>
			)}

			{hasReadOnlyCapability && (
				<div
					ref={(el) => {
						sectionRefs.current.access = el;
					}}
				>
					<PhoneSheetSection
						icon={studio ? ACCESS_ICONS[permissionMode] : Eye}
						label="Access"
						value={getPermissionModeLabel(permissionMode, agentId)}
						accent={permissionMode === 'readonly' ? theme.colors.warning : theme.colors.accent}
						expanded={expanded === 'access'}
						onToggle={() => toggle('access')}
						theme={theme}
						testId="composer-options-access"
					>
						{permissionModes.map((mode) => (
							<PhoneSheetOptionRow
								key={mode}
								label={getPermissionModeLabel(mode, agentId)}
								description={studio ? ACCESS_EXPLANATIONS[mode] : undefined}
								selected={mode === permissionMode}
								accent={mode === 'readonly' ? theme.colors.warning : theme.colors.accent}
								onSelect={() => onPermissionModeChange(mode)}
								theme={theme}
							/>
						))}
					</PhoneSheetSection>
				</div>
			)}

			{supportsThinking && onThinkingModeChange && (
				<div
					ref={(el) => {
						sectionRefs.current.thinking = el;
					}}
				>
					<PhoneSheetSection
						icon={Brain}
						label="Thinking"
						value={THINKING_LABELS[tabShowThinking]}
						accent={tabShowThinking === 'sticky' ? theme.colors.warning : theme.colors.accentText}
						expanded={expanded === 'thinking'}
						onToggle={() => toggle('thinking')}
						theme={theme}
						testId="composer-options-thinking"
					>
						{THINKING_MODES.map((mode) => (
							<PhoneSheetOptionRow
								key={mode}
								label={THINKING_LABELS[mode]}
								selected={mode === tabShowThinking}
								accent={mode === 'sticky' ? theme.colors.warning : theme.colors.accentText}
								onSelect={() => onThinkingModeChange(mode)}
								theme={theme}
							/>
						))}
					</PhoneSheetSection>
				</div>
			)}

			{onEffortChange && availableEfforts.some((e) => e !== '') && (
				<div
					ref={(el) => {
						sectionRefs.current.effort = el;
					}}
				>
					<PhoneSheetSection
						icon={Gauge}
						label="Effort"
						value={
							studio
								? studioEffortName(currentEffort || inheritedEffort || '')
								: currentEffort || 'default'
						}
						accent={theme.colors.warning}
						expanded={expanded === 'effort'}
						onToggle={() => toggle('effort')}
						theme={theme}
						testId="composer-options-effort"
					>
						{availableEfforts.map((effort) => (
							<PhoneSheetOptionRow
								key={effort || '__default__'}
								label={studio ? studioEffortName(effort) : effort || '(default)'}
								description={
									studio && !effort
										? defaultNote(inheritedEffort && studioEffortName(inheritedEffort))
										: undefined
								}
								selected={effort === currentEffort}
								accent={theme.colors.warning}
								onSelect={() => onEffortChange(effort)}
								theme={theme}
							/>
						))}
					</PhoneSheetSection>
				</div>
			)}

			{(runOn || (onModelChange && (availableModels.length > 0 || modelSources))) && (
				<div
					ref={(el) => {
						sectionRefs.current.model = el;
					}}
				>
					<PhoneSheetSection
						icon={Sparkles}
						label="Model"
						value={
							runOn ??
							(studio
								? studioResolvedModelName(currentModel, inheritedModel)
								: currentModel
									? modelChoiceLabel(currentModel)
									: 'default')
						}
						accent={theme.colors.accent}
						expanded={expanded === 'model'}
						onToggle={() => toggle('model')}
						theme={theme}
						testId="composer-options-model"
					>
						{runOn && !modelSources && (
							<p className="px-4 py-2 text-xs" style={{ color: theme.colors.textDim }}>
								Model source: {runOn}. This source overrides named provider models. Change the model
								source in Edit Agent &gt; Models.
							</p>
						)}
						{daybreak && (
							<DaybreakSwitchRow
								theme={theme}
								on={daybreak.on}
								onToggle={daybreakSwitch.toggle}
								refusal={daybreakSwitch.refusal}
								className="py-3 pl-11 pr-4"
							/>
						)}
						{onModelChange && modelOptions.length > 15 && (
							<div className="px-4 pb-2">
								<div
									className="flex items-center gap-2 px-3 py-1.5 rounded-lg border"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgMain,
									}}
								>
									<Search
										className="w-3.5 h-3.5 shrink-0"
										style={{ color: theme.colors.textDim }}
									/>
									<input
										type="search"
										value={modelFilter}
										onChange={(e) => setModelFilter(e.target.value)}
										placeholder={`Filter ${modelOptions.length} models...`}
										aria-label="Filter models"
										data-testid="composer-options-model-search"
										className="w-full bg-transparent text-xs outline-none"
										style={{ color: theme.colors.textMain }}
									/>
								</div>
							</div>
						)}
						{onModelChange &&
							displayedModels.map((model) => {
								const parts = studio ? studioModelParts(model) : null;
								return (
									<PhoneSheetOptionRow
										key={model || '__default__'}
										label={parts ? parts.model : model ? modelChoiceLabel(model) : '(default)'}
										description={
											isAutoModel(model)
												? autoModelTitle
												: studio && !model
													? defaultNote(inheritedModel && studioModelName(inheritedModel))
													: (parts?.provider ?? undefined)
										}
										selected={model === currentModel && !onSource}
										accent={theme.colors.accent}
										onSelect={() => {
											chooseProviderModel(model);
											onClose();
										}}
										theme={theme}
										trailing={<DaybreakModelMark theme={theme} control={daybreak} model={model} />}
										labelOpacity={daybreakNameOpacity(daybreak, model)}
									/>
								);
							})}
						{onModelChange && filteredModels.length > displayedModels.length && (
							<div className="px-11 py-2 text-2xs" style={{ color: theme.colors.textDim }}>
								Showing {displayedModels.length} of {filteredModels.length} models. Type above to
								filter.
							</div>
						)}
						{onModelChange && filteredModels.length === 0 && (
							<div className="px-11 py-2 text-xs" style={{ color: theme.colors.textDim }}>
								No models match "{modelFilter.trim()}"
							</div>
						)}
						{onModelChange && modelSources && expanded === 'model' && (
							<SheetSourceModelRows theme={theme} binding={modelSources} />
						)}
					</PhoneSheetSection>
				</div>
			)}

			{onUploadFile && (
				<PhoneSheetActionRow
					icon={Upload}
					label="Upload files"
					onSelect={() => {
						onUploadFile();
						onClose();
					}}
					theme={theme}
				/>
			)}

			{extraRows}
		</PhoneBottomSheet>
	);
});

/**
 * The agent's source models under the provider's, each source under its name.
 * Its own component so the sources are asked for their models only while the
 * Model section is open.
 */
function SheetSourceModelRows({
	theme,
	binding,
}: {
	theme: Theme;
	binding: ModelSourceMenuBinding;
}) {
	const { groups, selectedSpec, onSelect, loading } = useModelSourceMenu(binding, '');
	return (
		<>
			{groups.map((group) => (
				<div key={group.label} data-testid="model-source-group">
					<p
						className="pl-11 pr-4 pt-3 pb-1 text-2xs font-bold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						{group.label}
					</p>
					{group.options.map((option) => (
						<PhoneSheetOptionRow
							key={option.value}
							label={option.label}
							selected={option.value === selectedSpec}
							accent={theme.colors.accent}
							onSelect={() => onSelect(option.value)}
							theme={theme}
							testId="model-source-option"
						/>
					))}
				</div>
			))}
			{loading && (
				<p className="pl-11 pr-4 py-2 text-xs" style={{ color: theme.colors.textDim }}>
					Listing model sources...
				</p>
			)}
		</>
	);
}
