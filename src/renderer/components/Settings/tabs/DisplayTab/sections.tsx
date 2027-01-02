/**
 * Display tab sections, in display order. Each one reads its own settings so
 * the tab and the Settings search can mount it independently (see
 * settingsSections.ts).
 */

import {
	AlignHorizontalJustifyCenter,
	AppWindow,
	Database,
	ListChecks,
	ListFilter,
	Maximize2,
	MessagesSquare,
	Palette,
	PanelTop,
	Sparkles,
	Tags,
	Theater,
	WrapText,
	ZoomIn,
} from 'lucide-react';
import { formatNumber } from '../../../../../shared/formatters';
import { FONT_ZOOM_DEFAULT } from '../../../../../shared/typography';
import { useSettingsValues } from '../../../../hooks/settings/useSettings';
import type { FileExplorerIconTheme } from '../../../../utils/fileExplorerIcons/shared';
import { formatMetaKeyName, formatShortcutKeys } from '../../../../utils/shortcutFormatter';
import {
	DeclarativeSettingsSection,
	SectionCard,
	ToggleSettingRow,
	type SettingsSectionSpec,
} from '../../primitives';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import {
	FONT_SURFACE_SETTING_IDS,
	HEADING_SETTING_IDS,
	TOOLBAR_BUTTON_SETTING_IDS,
} from '../../searchableSettingsDisplay';
import type { SettingsSectionDef, SettingsSectionProps } from '../../settingsSections';
import {
	AccessibilitySection,
	ContextWarningsSection,
	FileEditPreviewSection,
	FileIndexingSection,
	FontsSection,
	HeadingsSection,
	LeftSidePanelSection,
	SavedTypographySection,
	TypographyResetSection,
} from './components';

const MAX_LOG_BUFFER_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: Database,
	heading: 'Maximum Log Buffer',
	options: [1000, 5000, 10000, 25000, 50000].map((value) => ({
		value,
		label: formatNumber(value),
	})),
	getValue: (s) => s.maxLogBuffer,
	setValue: (s, v) => void s.setMaxLogBuffer(Number(v)),
	footer:
		'Maximum number of entries to retain for history and system log viewer. Older entries are automatically discarded as new ones arrive.',
};

const MAX_OUTPUT_LINES_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: WrapText,
	heading: 'Max Output Lines per Response',
	options: [
		{ value: 15 },
		{ value: 25 },
		{ value: 50 },
		{ value: 100 },
		{ value: Infinity, label: 'All' },
	],
	getValue: (s) => s.maxOutputLines,
	setValue: (s, v) => s.setMaxOutputLines(Number(v)),
	footer:
		'Long outputs will be collapsed into a scrollable window. Set to "All" to always show full output.',
};

const MESSAGE_ALIGNMENT_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: AlignHorizontalJustifyCenter,
	heading: 'User Message Alignment',
	options: [
		{ value: 'left', label: 'Left' },
		{ value: 'right', label: 'Right' },
	],
	getValue: (s) => s.userMessageAlignment ?? 'right',
	setValue: (s, v) => s.setUserMessageAlignment(v as 'left' | 'right'),
	footer:
		'Position your messages on the left or right side of the chat. AI responses appear on the opposite side.',
};

const GROUP_CHAT_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: MessagesSquare,
	heading: 'Group Chats',
	rows: [
		{
			kind: 'toggle',
			key: 'groupChatAutoScroll',
			title: 'Auto-scroll to newest message',
			description:
				'Automatically scroll a group chat to the bottom when new messages arrive. Turn off to keep your scroll position while reading earlier messages.',
			getValue: (s) => s.groupChatAutoScroll,
			setValue: (s, v) => s.setGroupChatAutoScroll(v),
			ariaLabel: 'Auto-scroll group chats to newest message',
		},
	],
};

const PROVIDER_MODE_PILL_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Tags,
	heading: 'Provider Mode Pill',
	useCardSurface: false,
	rows: [
		{
			kind: 'toggle',
			key: 'showProviderModePill',
			title: 'Show provider mode',
			description:
				'Display which Claude interface produced a turn ("claude -p" or "TUI Wrapper") as a pill under chat responses and on History entries.',
			getValue: (s) => s.showProviderModePill,
			setValue: (s, v) => s.setShowProviderModePill(v),
			ariaLabel: 'Show provider mode pill',
		},
	],
};

const ICON_THEME_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: Palette,
	heading: 'Files Pane Icon Theme',
	options: [
		{ value: 'flat', label: 'Flat' },
		{ value: 'rich', label: 'Rich' },
	],
	getValue: (s) => s.fileExplorerIconTheme,
	setValue: (s, v) => s.setFileExplorerIconTheme(v as FileExplorerIconTheme),
	footer:
		"Rich uses Material Icon Theme style file and folder SVGs in the Files pane. Flat uses Maestro's simpler monochrome icons.",
};

const WINDOW_CHROME_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: AppWindow,
	heading: 'Window Chrome',
	rows: [
		{
			kind: 'toggle',
			key: 'useNativeTitleBar',
			'data-setting-id': 'display-native-title-bar',
			title: 'Use native title bar',
			description:
				"Use the OS native title bar instead of Maestro's custom title bar. Requires restart.",
			getValue: (s) => s.useNativeTitleBar,
			setValue: (s, v) => s.setUseNativeTitleBar(v),
		},
		{
			kind: 'toggle',
			key: 'autoHideMenuBar',
			'data-setting-id': 'display-auto-hide-menu-bar',
			title: 'Auto-hide menu bar',
			description:
				'Hide the application menu bar. Press Alt to toggle visibility. Applies to Windows and Linux. Requires restart.',
			getValue: (s) => s.autoHideMenuBar,
			setValue: (s, v) => s.setAutoHideMenuBar(v),
			borderTop: true,
		},
	],
};

const CURTAINS_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Theater,
	heading: 'Curtains',
	rows: [
		{
			kind: 'toggle',
			key: 'curtainUpAtLaunch',
			title: 'Curtain up at launch',
			description:
				'The curtains hang closed while Maestro loads and open once it is ready. The app is usable the moment it is ready; the opening never delays it.',
			getValue: (s) => s.curtainUpAtLaunch,
			setValue: (s, v) => s.setCurtainUpAtLaunch(v),
			ariaLabel: 'Curtain up at launch',
		},
	],
};

const MAIN_HEADER_PANEL_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: PanelTop,
	heading: 'Main Header Panel',
	rows: [
		{
			kind: 'toggle',
			key: 'showAgentName',
			'data-setting-id': 'display-header-agent-name',
			title: 'Show agent name',
			description: 'Display the agent name in the main header.',
			getValue: (s) => s.showAgentName,
			setValue: (s, v) => s.setShowAgentName(v),
			ariaLabel: 'Show agent name',
		},
		{
			kind: 'toggle',
			key: 'showSessionIdPill',
			'data-setting-id': 'display-header-session-id',
			title: 'Show session ID pill',
			description:
				'Display the provider session ID pill (short hash, e.g. "B778BF42") in the main header. Click the pill to copy the full ID.',
			getValue: (s) => s.showSessionIdPill,
			setValue: (s, v) => s.setShowSessionIdPill(v),
			ariaLabel: 'Show session ID pill',
			borderTop: true,
		},
		{
			kind: 'toggle',
			key: 'showSessionCostPill',
			'data-setting-id': 'display-header-session-cost',
			title: 'Show session cost pill',
			description:
				'Display the per-session running cost (e.g. "$21.33") in the main header, and the total cost in the group chat header.',
			getValue: (s) => s.showSessionCostPill,
			setValue: (s, v) => s.setShowSessionCostPill(v),
			ariaLabel: 'Show session cost pill',
			borderTop: true,
		},
	],
};

const MODAL_LAYOUT_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Maximize2,
	heading: 'Modal Layout',
	rows: [
		{
			kind: 'action',
			key: 'resetModalSizes',
			title: 'Saved modal sizes',
			description: 'Clear custom dialog dimensions on this device.',
			buttonLabel: 'Reset',
			onClick: (s) => s.resetModalSizes(),
			layout: 'inline',
		},
	],
};

const DOCUMENT_GRAPH_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Sparkles,
	heading: 'Document Graph',
	rows: [
		{
			kind: 'toggle',
			key: 'documentGraphShowExternalLinks',
			'data-setting-id': 'display-graph-external-links',
			title: 'Show external links by default',
			description: 'Display external website links as nodes. Can be toggled in the graph view.',
			getValue: (s) => s.documentGraphShowExternalLinks,
			setValue: (s, v) => s.setDocumentGraphShowExternalLinks(v),
		},
		{
			kind: 'toggle',
			key: 'documentGraphConfirmClose',
			'data-setting-id': 'display-graph-confirm-close',
			title: 'Confirm before closing',
			description:
				'Ask before Escape discards the layout, depth, and node positions you set up. A graph opened from the Memories viewer never asks, since closing returns there.',
			getValue: (s) => s.documentGraphConfirmClose,
			setValue: (s, v) => s.setDocumentGraphConfirmClose(v),
		},
		{
			kind: 'slider',
			key: 'documentGraphMaxNodes',
			'data-setting-id': 'display-graph-max-nodes',
			id: 'document-graph-max-nodes',
			title: 'Maximum nodes to display',
			min: 50,
			max: 1000,
			step: 50,
			getValue: (s) => s.documentGraphMaxNodes,
			setValue: (s, v) => s.setDocumentGraphMaxNodes(v),
			valueClassName: 'text-sm font-mono w-12 text-right',
			footer:
				'Limits initial graph size for performance. Use "Load more" to show additional nodes.',
		},
	],
};

function FontZoom({ theme }: SettingsSectionProps) {
	const zoomIn = formatShortcutKeys(['Meta', '=']);
	const zoomOut = formatShortcutKeys(['Meta', '-']);
	const zoomReset = formatShortcutKeys(['Meta', 'Shift', '0']);
	return (
		<DeclarativeSettingsSection
			data-setting-id="display-font-zoom"
			theme={theme}
			spec={{
				kind: 'choice',
				icon: ZoomIn,
				heading: 'Zoom',
				description: (
					<>
						Scales every surface above by the same amount, so the sizes you set relative to each
						other stay that way. {zoomIn} / {zoomOut} to adjust, {zoomReset} to reset.
					</>
				),
				options: [
					{ value: 0.8, label: '80%' },
					{ value: 0.9, label: '90%' },
					{ value: FONT_ZOOM_DEFAULT, label: '100%' },
					{ value: 1.1, label: '110%' },
					{ value: 1.25, label: '125%' },
					{ value: 1.5, label: '150%' },
				],
				getValue: (s) => s.fontZoom,
				setValue: (s, v) => s.setFontZoom(Number(v)),
			}}
		/>
	);
}

function AgentTaskList({ theme }: SettingsSectionProps) {
	const {
		showAgentTaskListBar,
		setShowAgentTaskListBar,
		autoExpandAgentTaskListBar,
		setAutoExpandAgentTaskListBar,
	} = useSettingsValues();
	return (
		<div>
			<SettingsSectionHeading icon={ListChecks}>Agent Task List</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					data-setting-id="display-agent-task-list-bar"
					theme={theme}
					title="Dock the task list above the composer"
					description="Pin the agent's current checklist in a collapsible bar above the input box so it doesn't scroll away. Only appears once an agent writes a checklist; the inline cards in the conversation are unaffected."
					checked={showAgentTaskListBar}
					onChange={setShowAgentTaskListBar}
					ariaLabel="Dock the task list above the composer"
				/>
				<ToggleSettingRow
					data-setting-id="display-agent-task-list-auto-expand"
					theme={theme}
					title="Expand it automatically"
					description="Open the docked bar to the full checklist each time the agent writes a new one, instead of the one-line summary. Collapsing it applies to that checklist only."
					checked={autoExpandAgentTaskListBar}
					onChange={setAutoExpandAgentTaskListBar}
					ariaLabel="Expand the docked task list automatically"
					disabled={!showAgentTaskListBar}
					borderTop
					className={showAgentTaskListBar ? '' : 'opacity-50'}
				/>
			</SectionCard>
		</div>
	);
}

function TabOptions({ theme }: SettingsSectionProps) {
	const shortcutPrefix = formatMetaKeyName();
	return (
		<DeclarativeSettingsSection
			data-setting-id="display-tab-filtering"
			theme={theme}
			spec={{
				kind: 'card',
				icon: ListFilter,
				heading: 'Tab Options',
				rows: [
					{
						kind: 'toggle',
						key: 'showStarredInUnreadFilter',
						'data-setting-id': 'display-unread-filter-starred',
						title: 'Show starred tabs when filtering by unread',
						description:
							'When the unread filter is active, starred tabs and the Starred Sessions section in the Left Bar remain visible even if they have no unread messages.',
						getValue: (s) => s.showStarredInUnreadFilter,
						setValue: (s, v) => s.setShowStarredInUnreadFilter(v),
						ariaLabel: 'Show starred tabs when filtering by unread',
					},
					{
						kind: 'toggle',
						key: 'showFilePreviewsInUnreadFilter',
						'data-setting-id': 'display-unread-filter-files',
						title: 'Show file preview tabs when filtering by unread',
						description:
							'When the unread filter is active, file preview tabs remain visible instead of being hidden.',
						getValue: (s) => s.showFilePreviewsInUnreadFilter,
						setValue: (s, v) => s.setShowFilePreviewsInUnreadFilter(v),
						ariaLabel: 'Show file preview tabs when filtering by unread',
						borderTop: true,
					},
					{
						kind: 'toggle',
						key: 'showTerminalTabsInUnreadFilter',
						'data-setting-id': 'display-unread-filter-terminals',
						title: 'Show terminal tabs when filtering by unread',
						description:
							'When the unread filter is active, terminal tabs remain visible instead of being hidden.',
						getValue: (s) => s.showTerminalTabsInUnreadFilter,
						setValue: (s, v) => s.setShowTerminalTabsInUnreadFilter(v),
						ariaLabel: 'Show terminal tabs when filtering by unread',
						borderTop: true,
					},
					{
						kind: 'toggle',
						key: 'showBrowserTabsInUnreadFilter',
						'data-setting-id': 'display-unread-filter-browsers',
						title: 'Show browser tabs when filtering by unread',
						description:
							'When the unread filter is active, browser tabs remain visible instead of being hidden.',
						getValue: (s) => s.showBrowserTabsInUnreadFilter,
						setValue: (s, v) => s.setShowBrowserTabsInUnreadFilter(v),
						ariaLabel: 'Show browser tabs when filtering by unread',
						borderTop: true,
					},
					{
						kind: 'toggle',
						key: 'useCmd0AsLastTab',
						'data-setting-id': 'display-last-tab-shortcut',
						title: `Treat ${shortcutPrefix}+0 as the last tab`,
						description: `Maestro-style: ${shortcutPrefix}+1-9 jump to tabs 1-9, and ${shortcutPrefix}+0 jumps to the last tab. Disable to use browser-style: ${shortcutPrefix}+1-8 jump to tabs 1-8, and ${shortcutPrefix}+9 jumps to the last tab.`,
						getValue: (s) => s.useCmd0AsLastTab,
						setValue: (s, v) => s.setUseCmd0AsLastTab(v),
						ariaLabel: `Treat ${shortcutPrefix}+0 as the last tab`,
						borderTop: true,
					},
					{
						kind: 'toggle',
						key: 'showBrowserTabDomain',
						'data-setting-id': 'display-browser-tab-domain',
						title: 'Show domain on browser tabs',
						description:
							'Display a small domain pill (e.g. www.google.com) next to the page title on browser tabs. Disable to hide it.',
						getValue: (s) => s.showBrowserTabDomain,
						setValue: (s, v) => s.setShowBrowserTabDomain(v),
						ariaLabel: 'Show domain on browser tabs',
						borderTop: true,
					},
					{
						kind: 'toggle',
						key: 'showTabCountBadge',
						'data-setting-id': 'display-tab-count-badge',
						title: 'Show tab count on the search icon',
						description:
							'Display the number of open tabs as a small badge on the tab bar search (magnifier) icon. When off, the count is still shown next to "Search Tabs" in the popover that opens when you click the icon.',
						getValue: (s) => s.showTabCountBadge,
						setValue: (s, v) => s.setShowTabCountBadge(v),
						ariaLabel: 'Show tab count on the search icon',
						borderTop: true,
					},
					{
						kind: 'toggle',
						key: 'tabBarWheelScroll',
						'data-setting-id': 'display-tab-wheel-scroll',
						title: 'Scroll tabs with the mouse wheel',
						description:
							'When the tab strip overflows, hover over it and scroll the mouse wheel to pan the tabs left and right. Disable to stop translating vertical wheel movement into tab scrolling; native horizontal gestures like trackpad swipes are unaffected.',
						getValue: (s) => s.tabBarWheelScroll,
						setValue: (s, v) => s.setTabBarWheelScroll(v),
						ariaLabel: 'Scroll tabs with the mouse wheel',
						borderTop: true,
					},
				],
			}}
		/>
	);
}

const MaxLogBuffer = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-max-log-buffer"
		theme={theme}
		spec={MAX_LOG_BUFFER_SPEC}
	/>
);
const MaxOutputLines = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-max-output-lines"
		theme={theme}
		spec={MAX_OUTPUT_LINES_SPEC}
	/>
);
const MessageAlignment = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-message-alignment"
		theme={theme}
		spec={MESSAGE_ALIGNMENT_SPEC}
	/>
);
const GroupChat = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-group-chat-auto-scroll"
		theme={theme}
		spec={GROUP_CHAT_SPEC}
	/>
);
const ProviderModePill = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-provider-mode-pill"
		theme={theme}
		spec={PROVIDER_MODE_PILL_SPEC}
	/>
);
const IconTheme = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-icon-theme"
		theme={theme}
		spec={ICON_THEME_SPEC}
	/>
);
const WindowChrome = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-window-chrome"
		theme={theme}
		spec={WINDOW_CHROME_SPEC}
	/>
);
const Curtains = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-curtains"
		theme={theme}
		spec={CURTAINS_SPEC}
	/>
);
const MainHeaderPanel = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-main-header-panel"
		theme={theme}
		spec={MAIN_HEADER_PANEL_SPEC}
	/>
);
const ModalLayout = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-modal-layout"
		theme={theme}
		spec={MODAL_LAYOUT_SPEC}
	/>
);
const DocumentGraph = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="display-document-graph"
		theme={theme}
		spec={DOCUMENT_GRAPH_SPEC}
	/>
);

export const DISPLAY_SECTIONS: readonly SettingsSectionDef[] = [
	{
		key: 'typographyReset',
		settingIds: ['display-typography-reset'],
		Component: TypographyResetSection,
	},
	{
		key: 'savedTypography',
		settingIds: ['display-typography-snapshot'],
		Component: SavedTypographySection,
	},
	{
		key: 'fonts',
		settingIds: ['display-fonts', 'display-custom-fonts', ...FONT_SURFACE_SETTING_IDS],
		Component: FontsSection,
	},
	{
		key: 'headings',
		settingIds: ['display-heading-typography', ...HEADING_SETTING_IDS],
		Component: HeadingsSection,
	},
	{ key: 'fontZoom', settingIds: ['display-font-zoom'], Component: FontZoom },
	{ key: 'maxLogBuffer', settingIds: ['display-max-log-buffer'], Component: MaxLogBuffer },
	{ key: 'maxOutputLines', settingIds: ['display-max-output-lines'], Component: MaxOutputLines },
	{
		key: 'messageAlignment',
		settingIds: ['display-message-alignment'],
		Component: MessageAlignment,
	},
	{ key: 'groupChat', settingIds: ['display-group-chat-auto-scroll'], Component: GroupChat },
	{
		key: 'providerModePill',
		settingIds: ['display-provider-mode-pill'],
		Component: ProviderModePill,
	},
	{
		key: 'agentTaskList',
		settingIds: ['display-agent-task-list-bar', 'display-agent-task-list-auto-expand'],
		Component: AgentTaskList,
	},
	{ key: 'iconTheme', settingIds: ['display-icon-theme'], Component: IconTheme },
	{
		key: 'windowChrome',
		settingIds: ['display-window-chrome', 'display-native-title-bar', 'display-auto-hide-menu-bar'],
		Component: WindowChrome,
	},
	{ key: 'curtains', settingIds: ['display-curtains'], Component: Curtains },
	{
		key: 'mainHeaderPanel',
		settingIds: [
			'display-main-header-panel',
			'display-header-agent-name',
			'display-header-session-id',
			'display-header-session-cost',
		],
		Component: MainHeaderPanel,
	},
	{
		key: 'leftSidePanel',
		settingIds: [
			'display-left-side-panel',
			'display-left-panel-member-count',
			'display-left-panel-pills-per-row',
			'display-left-panel-location-pills',
			'display-left-panel-git-indicator',
			'display-left-panel-cue-indicator',
			'display-left-panel-startup-indicator',
			'display-left-panel-group-label',
			'display-left-panel-full-group-label',
			'display-left-panel-worktree-pill',
			'display-left-panel-worktree-branch',
			'display-left-panel-worktree-provider',
			'display-left-panel-starred-sessions',
			'display-left-panel-collapsed-initials',
		],
		Component: LeftSidePanelSection,
	},
	{ key: 'modalLayout', settingIds: ['display-modal-layout'], Component: ModalLayout },
	{
		key: 'fileEditPreview',
		settingIds: [
			'display-file-edit-preview',
			'display-editor-line-numbers',
			'display-editor-word-wrap',
			'display-editor-vim-mode',
			...TOOLBAR_BUTTON_SETTING_IDS,
		],
		Component: FileEditPreviewSection,
	},
	{
		key: 'tabOptions',
		settingIds: [
			'display-tab-filtering',
			'display-unread-filter-starred',
			'display-unread-filter-files',
			'display-unread-filter-terminals',
			'display-unread-filter-browsers',
			'display-last-tab-shortcut',
			'display-browser-tab-domain',
			'display-tab-count-badge',
			'display-tab-wheel-scroll',
		],
		Component: TabOptions,
	},
	{
		key: 'documentGraph',
		settingIds: [
			'display-document-graph',
			'display-graph-external-links',
			'display-graph-confirm-close',
			'display-graph-max-nodes',
		],
		Component: DocumentGraph,
	},
	{
		key: 'contextWarnings',
		settingIds: [
			'display-context-warnings',
			'display-context-warnings-enabled',
			'display-context-warning-yellow',
			'display-context-warning-red',
		],
		Component: ContextWarningsSection,
	},
	{
		key: 'accessibility',
		settingIds: [
			'display-colorblind-mode',
			'display-bionify-reading-mode',
			'display-bionify-intensity',
			'display-bionify-algorithm',
		],
		Component: AccessibilitySection,
	},
	{
		key: 'fileIndexing',
		settingIds: [
			'display-file-indexing',
			'display-file-index-ignore',
			'display-file-index-gitignore',
			'display-file-index-max-depth',
			'display-file-index-max-entries',
			'display-file-index-ssh-cap',
			'display-file-index-ssh-fraction',
		],
		Component: FileIndexingSection,
	},
];
