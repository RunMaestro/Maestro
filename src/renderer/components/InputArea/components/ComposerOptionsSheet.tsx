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
 * The rows themselves are the shared `PhoneSheetRows` vocabulary, so this sheet
 * and the file-preview actions sheet cannot drift on tap-target heights.
 */

import { memo, useState, type ReactNode } from 'react';
import { Brain, Eye, Gauge, History, Sparkles } from 'lucide-react';
import type { Theme, ThinkingMode } from '../../../types';
import { getPermissionModeLabel } from '../../../../shared/agentMetadata';
import { isAutoModel } from '../../../../shared/autoModel';
import { modelChoiceLabel } from '../../../../shared/autoTurn';
import { THINKING_MODES } from '../../../../shared/types';
import { PhoneBottomSheet } from '../../ui/PhoneBottomSheet';
import {
	PhoneSheetOptionRow,
	PhoneSheetSection,
	PhoneSheetSwitchRow,
} from '../../ui/PhoneSheetRows';
import { useModelSourceMenu, type ModelSourceMenuBinding } from '../../shared/ModelSourceDetails';

export type PermissionMode = 'full' | 'standard' | 'readonly';

interface ComposerOptionsSheetProps {
	open: boolean;
	onClose: () => void;
	theme: Theme;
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
	availableModels: string[];
	/** What the Auto row says for this agent. Auto itself is in `availableModels`. */
	autoModelTitle?: string;
	onModelChange?: (model: string) => void;
	currentEffort?: string;
	availableEfforts: string[];
	onEffortChange?: (effort: string) => void;
	/**
	 * Surface-specific rows, drawn after the built-in sections with the
	 * PhoneSheetRows primitives (the phone counterpart of the toolbar's
	 * `toolbarExtras`).
	 */
	extraRows?: ReactNode;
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
	availableModels,
	autoModelTitle,
	onModelChange,
	currentEffort,
	availableEfforts,
	onEffortChange,
	extraRows,
}: ComposerOptionsSheetProps) {
	const [expanded, setExpanded] = useState<string | null>(null);
	const toggle = (key: string) => setExpanded((prev) => (prev === key ? null : key));

	// `standard` is hidden for an agent with no working relay: offering it would
	// let the user pick a mode whose tool approvals never arrive.
	const permissionModes: PermissionMode[] = hasStandardCapability
		? ['full', 'standard', 'readonly']
		: ['full', 'readonly'];

	// A leading '' is the "(default)" entry - the agent's own configured model.
	const modelOptions = availableModels.includes('') ? availableModels : ['', ...availableModels];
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
			// Half the screen, per the brief: enough that an expanded model list is
			// usable without the sheet swallowing the conversation behind it.
			maxHeight="50dvh"
			// Opened by a plain tap, so no synthesized click trails the gesture and
			// the scrim can be live immediately.
			scrimArmMs={0}
			testId="composer-options-sheet"
		>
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
				<PhoneSheetSection
					icon={Eye}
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
							selected={mode === permissionMode}
							accent={mode === 'readonly' ? theme.colors.warning : theme.colors.accent}
							onSelect={() => onPermissionModeChange(mode)}
							theme={theme}
						/>
					))}
				</PhoneSheetSection>
			)}

			{supportsThinking && onThinkingModeChange && (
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
			)}

			{onEffortChange && availableEfforts.some((e) => e !== '') && (
				<PhoneSheetSection
					icon={Gauge}
					label="Effort"
					value={currentEffort || 'default'}
					accent={theme.colors.warning}
					expanded={expanded === 'effort'}
					onToggle={() => toggle('effort')}
					theme={theme}
					testId="composer-options-effort"
				>
					{availableEfforts.map((effort) => (
						<PhoneSheetOptionRow
							key={effort || '__default__'}
							label={effort || '(default)'}
							selected={effort === currentEffort}
							accent={theme.colors.warning}
							onSelect={() => onEffortChange(effort)}
							theme={theme}
						/>
					))}
				</PhoneSheetSection>
			)}

			{(runOn || (onModelChange && (availableModels.length > 0 || modelSources))) && (
				<PhoneSheetSection
					icon={Sparkles}
					label="Model"
					value={runOn ?? (currentModel ? modelChoiceLabel(currentModel) : 'default')}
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
					{onModelChange &&
						modelOptions.map((model) => (
							<PhoneSheetOptionRow
								key={model || '__default__'}
								label={model ? modelChoiceLabel(model) : '(default)'}
								description={isAutoModel(model) ? autoModelTitle : undefined}
								selected={model === currentModel && !onSource}
								accent={theme.colors.accent}
								onSelect={() => chooseProviderModel(model)}
								theme={theme}
							/>
						))}
					{onModelChange && modelSources && expanded === 'model' && (
						<SheetSourceModelRows theme={theme} binding={modelSources} />
					)}
				</PhoneSheetSection>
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
