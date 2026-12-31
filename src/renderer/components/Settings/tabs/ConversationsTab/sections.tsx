/**
 * Conversations tab sections, in display order. Each one reads its own settings so the
 * tab and the Settings search can mount it independently (see
 * settingsSections.ts). Setting ids keep the `general-` prefix they had on the
 * General tab: they are stable deep-link targets, not tab names.
 */

import { Brain, SpellCheck as SpellCheckIcon, Tag } from 'lucide-react';
import {
	MODELS_SETTINGS_PANEL_LABELS,
	taskAssignmentPanel,
} from '../../../../../shared/local-models/settings-location';
import { useSettingsValues } from '../../../../hooks/settings/useSettings';
import { getModalActions } from '../../../../stores/modalStore';
import {
	ChoiceSettingRow,
	DeclarativeSettingsSection,
	SectionCard,
	ToggleSettingRow,
	type SettingsSectionSpec,
} from '../../primitives';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import type { SettingsSectionDef, SettingsSectionProps } from '../../settingsSections';
import { HistorySection, InputBehaviorSection } from './components';

const SPELL_CHECK_SPEC: SettingsSectionSpec = {
	kind: 'checkbox',
	icon: SpellCheckIcon,
	sectionLabel: 'Spell Check',
	title: 'Enable spell checking',
	description:
		'Show spell check suggestions in input areas (prompt input, group chat, file editor). Disabled by default.',
	getValue: (s) => s.spellCheck,
	setValue: (s, v) => s.setSpellCheck(v),
};

const TAB_PLACEMENT_OPTIONS = [
	{ value: 'end' as const, label: 'End of list' },
	{ value: 'after-current' as const, label: 'After current tab' },
];

const SpellCheck = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-spell-check"
		theme={theme}
		spec={SPELL_CHECK_SPEC}
	/>
);

function ThinkingMode({ theme }: SettingsSectionProps) {
	const { defaultShowThinking, setDefaultShowThinking, showToolCalls, setShowToolCalls } =
		useSettingsValues();
	return (
		<div data-setting-id="general-thinking-mode">
			<SettingsSectionHeading icon={Brain}>Default Thinking Mode</SettingsSectionHeading>
			<SectionCard theme={theme} className="mb-4">
				<ChoiceSettingRow
					theme={theme}
					title="Show AI thinking/reasoning content for new tabs"
					description={
						defaultShowThinking === 'off'
							? 'Thinking hidden, only final responses shown'
							: defaultShowThinking === 'on'
								? 'Thinking streams live, clears on completion'
								: 'Thinking streams live and stays visible'
					}
					options={[
						{ value: 'off' as const, label: 'Off' },
						{ value: 'on' as const, label: 'On' },
						{ value: 'sticky' as const, label: 'Sticky' },
					]}
					value={defaultShowThinking}
					onChange={setDefaultShowThinking}
				/>
			</SectionCard>
			<SectionCard theme={theme} data-setting-id="general-tool-calls">
				<ToggleSettingRow
					theme={theme}
					title="Show tool calls in responses"
					titleClassName="font-medium"
					description="Display tool-call activity (tool badges and their input/output) in AI responses. Independent of the thinking mode above, so you can watch the reasoning chain without the tool noise. Agents still run tools normally either way."
					checked={showToolCalls}
					onChange={setShowToolCalls}
					ariaLabel="Show tool calls in responses"
					clickableRow
				/>
			</SectionCard>
		</div>
	);
}

/** The inner tab of Models that holds the `tab-naming` assignment. */
const NAMING_PANEL = taskAssignmentPanel('tab-naming');

function TabBehavior({ theme }: SettingsSectionProps) {
	const s = useSettingsValues();
	const placements = [
		{
			key: 'ai',
			title: 'New tab placement',
			description: 'Where new AI tabs appear in the tab bar.',
			value: s.newTabPlacement,
			onChange: s.setNewTabPlacement,
		},
		{
			key: 'browser',
			title: 'New browser tab placement',
			description: 'Where new browser tabs appear in the tab bar.',
			value: s.newBrowserTabPlacement,
			onChange: s.setNewBrowserTabPlacement,
		},
		{
			key: 'terminal',
			title: 'New terminal placement',
			description: 'Where new terminal tabs appear in the tab bar.',
			value: s.newTerminalPlacement,
			onChange: s.setNewTerminalPlacement,
		},
		{
			key: 'file',
			title: 'Opened file placement',
			description: 'Where opened file preview tabs appear in the tab bar.',
			value: s.openedFilePlacement,
			onChange: s.setOpenedFilePlacement,
		},
	];

	return (
		<div data-setting-id="general-tab-behavior">
			<SettingsSectionHeading icon={Tag}>Tab Behavior</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					title="Automatically name tabs based on first message"
					titleClassName="font-medium"
					description="When you send your first message to a new tab, an AI will analyze it and generate a descriptive tab name. The naming request runs in parallel and leaves no history."
					checked={s.automaticTabNamingEnabled}
					onChange={s.setAutomaticTabNamingEnabled}
					ariaLabel="Automatically name tabs based on first message"
					clickableRow
				/>
				<div className="text-xs opacity-70">
					Which model names them is chosen in{' '}
					<button
						type="button"
						className="underline"
						style={{ color: theme.colors.accent }}
						onClick={() => getModalActions().openSettings('models', undefined, NAMING_PANEL)}
					>
						Models &gt; {MODELS_SETTINGS_PANEL_LABELS[NAMING_PANEL]}
					</button>
					.
				</div>
				<ToggleSettingRow
					data-setting-id="general-shorten-tab-names"
					theme={theme}
					title="Shorten long tab names"
					titleClassName="font-medium"
					description="Cut an automatic tab name longer than 40 characters at the last whole word. When off, the full name is kept and shown in the tab bar."
					checked={s.shortenLongTabNames}
					onChange={s.setShortenLongTabNames}
					ariaLabel="Shorten long tab names"
					style={{ opacity: s.automaticTabNamingEnabled ? 1 : 0.5 }}
					clickableRow
				/>
				{placements.map((item) => (
					<ChoiceSettingRow
						key={item.key}
						theme={theme}
						title={item.title}
						description={item.description}
						options={TAB_PLACEMENT_OPTIONS}
						value={item.value}
						onChange={item.onChange}
					/>
				))}
			</SectionCard>
		</div>
	);
}

export const CONVERSATIONS_SECTIONS: readonly SettingsSectionDef[] = [
	{
		key: 'inputBehavior',
		settingIds: ['general-input-behavior', 'general-forced-parallel', 'general-send-button-menu'],
		Component: InputBehaviorSection,
	},
	{ key: 'spellCheck', settingIds: ['general-spell-check'], Component: SpellCheck },
	{
		key: 'thinkingMode',
		settingIds: ['general-thinking-mode', 'general-tool-calls'],
		Component: ThinkingMode,
	},
	{
		key: 'tabBehavior',
		settingIds: ['general-tab-behavior', 'general-shorten-tab-names'],
		Component: TabBehavior,
	},
	{
		key: 'history',
		settingIds: ['general-history', 'general-group-cue-entries', 'general-synopsis-debounce'],
		Component: HistorySection,
	},
];
