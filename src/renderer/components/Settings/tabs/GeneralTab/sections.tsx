/**
 * General tab sections, in display order. Each one reads its own settings so
 * the tab and the Settings search can mount it independently (see
 * settingsSections.ts).
 */

import {
	AlertTriangle,
	AtSign,
	Brain,
	Bug,
	Camera,
	Clock,
	Footprints,
	Globe2,
	Lightbulb,
	Monitor,
	PartyPopper,
	RotateCcw,
	ScrollText,
	SpellCheck as SpellCheckIcon,
	Tag,
	Theater,
	Timer,
	Volume2,
} from 'lucide-react';
import { useSettingsValues } from '../../../../hooks/settings/useSettings';
import { notifyToast } from '../../../../stores/notificationStore';
import {
	ChoiceSettingRow,
	DeclarativeSettingsSection,
	NumberSettingRow,
	SectionCard,
	ToggleSettingRow,
	type SettingsSectionSpec,
} from '../../primitives';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import type { SettingsSectionDef, SettingsSectionProps } from '../../settingsSections';
import {
	BrowserSection,
	ConductorProfileSection,
	GitHubCliSection,
	GlobalHotkeySection,
	HistorySection,
	InputBehaviorSection,
	MaestroCliSection,
	PowerSection,
	PrimaryAgentSection,
	QuitConfirmationSection,
	ShellSettingsSection,
	StorageLocationSection,
	UpdatesSection,
	UtilityAgentSection,
} from './components';

const LOG_LEVEL_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: ScrollText,
	heading: 'System Log Level',
	options: [
		{ value: 'debug', label: 'Debug', activeColor: '#6366f1' },
		{ value: 'info', label: 'Info', activeColor: '#3b82f6' },
		{ value: 'warn', label: 'Warn', activeColor: '#f59e0b' },
		{ value: 'error', label: 'Error', activeColor: '#ef4444' },
	],
	getValue: (s) => s.logLevel,
	setValue: (s, v) => void s.setLogLevel(String(v)),
	footer: 'Higher levels show fewer logs. Debug shows all logs, Error shows only errors.',
};

const WEB_INTERFACE_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Globe2,
	heading: 'Web Interface',
	rows: [
		{
			kind: 'toggle',
			key: 'webInterfaceAutoStart',
			title: 'Turn on web interface at launch',
			description:
				"Automatically make Maestro's full UI available in a browser. Enabling this also turns it on now.",
			getValue: (s) => s.webInterfaceAutoStart,
			setValue: (s, v) => s.setWebInterfaceAutoStart(v),
			ariaLabel: 'Turn on web interface at launch',
			clickableRow: true,
		},
	],
};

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

const RENDERING_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Monitor,
	heading: 'Rendering Options',
	rows: [
		{
			kind: 'toggle',
			key: 'disableGpuAcceleration',
			title: 'Disable GPU acceleration',
			titleClassName: 'font-medium',
			description: 'Use software rendering instead of GPU. Requires restart to take effect.',
			getValue: (s) => s.disableGpuAcceleration,
			setValue: (s, v) => s.setDisableGpuAcceleration(v),
			ariaLabel: 'Disable GPU acceleration',
			clickableRow: true,
		},
		{
			kind: 'toggle',
			key: 'disableConfetti',
			title: (
				<span className="flex items-center gap-2">
					<PartyPopper className="w-4 h-4" />
					Disable confetti animations
				</span>
			),
			titleClassName: 'font-medium',
			description: 'Skip celebratory confetti effects on achievements and milestones',
			getValue: (s) => s.disableConfetti,
			setValue: (s, v) => s.setDisableConfetti(v),
			ariaLabel: 'Disable confetti animations',
			borderTop: true,
			clickableRow: true,
		},
	],
};

/** The credit the recording's licence (CC BY-SA 4.0) asks for, shown where it is switched on. */
export const APPLAUSE_CREDIT =
	'Applause: "2023-06-03 Ronacher Wien Schlussaplaus Publikum-Musical" by DrTrumpet, Wikimedia Commons, CC BY-SA 4.0.';

const APPLAUSE_SPEC: SettingsSectionSpec = {
	kind: 'checkbox',
	icon: Volume2,
	sectionLabel: 'Applause',
	title: 'Applause on level-up',
	description: `Play a short recording of real applause, once, when the Standing Ovation celebrates a new conductor level. Off by default. ${APPLAUSE_CREDIT}`,
	getValue: (s) => s.applauseOnLevelUp,
	setValue: (s, v) => s.setApplauseOnLevelUp(v),
};

const CRASH_REPORTING_SPEC: SettingsSectionSpec = {
	kind: 'checkbox',
	icon: Bug,
	sectionLabel: 'Privacy',
	title: 'Send anonymous crash reports',
	description:
		'Help improve Maestro by automatically sending crash reports. No personal data is collected. Changes take effect after restart.',
	getValue: (s) => s.crashReportingEnabled,
	setValue: (s, v) => s.setCrashReportingEnabled(v),
};

const USER_JOURNEY_SPEC: SettingsSectionSpec = {
	kind: 'checkbox',
	icon: Footprints,
	sectionLabel: 'User Journey',
	title: 'Record the files and pages you open in Maestro',
	description:
		'Agents read it with maestro-cli timeline to follow references like the file you just saved. Only names, paths, and page addresses are kept, on this computer, for 90 days. Turning it off stops recording.',
	getValue: (s) => s.userJourneyEnabled,
	setValue: (s, v) => s.setUserJourneyEnabled(v),
};

const AUTORUN_INACTIVITY_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: Clock,
	heading: 'Auto Run Inactivity Timeout',
	options: [
		{ value: 30, label: '30 min' },
		{ value: 60, label: '1 hr' },
		{ value: 240, label: '4 hr' },
		{ value: 480, label: '8 hr' },
		{ value: 0, label: 'Unlimited' },
	],
	getValue: (s) => s.autoRunInactivityTimeoutMin,
	setValue: (s, v) => s.setAutoRunInactivityTimeoutMin(Number(v)),
	footer:
		'Auto Run force-kills a task if the agent produces no output for this long. Increase for long refactors, heavy test runs, or web-research tasks driving a browser. Choose Unlimited to disable the inactivity watchdog; the Max Task Duration cap below still applies unless it is also set to Unlimited.',
};

const AUTORUN_MAX_TASK_DURATION_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: Timer,
	heading: 'Auto Run Max Task Duration',
	options: [
		{ value: 60, label: '1 hr' },
		{ value: 240, label: '4 hr' },
		{ value: 480, label: '8 hr' },
		{ value: 720, label: '12 hr' },
		{ value: 0, label: 'Unlimited' },
	],
	getValue: (s) => s.autoRunMaxTaskDurationMin,
	setValue: (s, v) => s.setAutoRunMaxTaskDurationMin(Number(v)),
	footer:
		'Absolute cap on how long a single task may run, regardless of output. Unlike the inactivity timeout, this also catches an agent that keeps emitting output but never finishes - which would otherwise hang the whole multi-document run. Choose Unlimited to disable the cap.',
};

const AUTORUN_PROGRAMME_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Theater,
	heading: 'Auto Run Programme',
	rows: [
		{
			kind: 'toggle',
			key: 'autoRunProgrammeAutoOpen',
			title: 'Show the programme when an Auto Run finishes',
			description:
				"Opens the finished run's summary by itself once you are on its agent and not typing. When off, open it with View programme on the run's History entry or finished notification, or from the command palette.",
			getValue: (s) => s.autoRunProgrammeAutoOpen,
			setValue: (s, v) => s.setAutoRunProgrammeAutoOpen(v),
			ariaLabel: 'Show the programme when an Auto Run finishes',
			clickableRow: true,
		},
	],
};

const AUTORUN_CHECKPOINTS_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Camera,
	heading: 'Auto Run Checkpoints',
	description: (
		<>
			Snapshot the working tree after each Auto Run pass that completes a task, so a long playbook
			can be rewound to the end of any such pass. Snapshots are git objects stored under
			<span className="font-mono"> refs/maestro/checkpoints</span>, not copies of your files, and
			they never move your branch. Browse and restore them from the branch pill&apos;s Checkpoints
			view or with <span className="font-mono">maestro-cli worktree checkpoint</span>.
		</>
	),
	rows: [
		{
			kind: 'toggle',
			key: 'autoRunCheckpointsEnabled',
			title: 'Checkpoint at task boundaries',
			description: (s) =>
				s.autoRunCheckpointsEnabled
					? 'A checkpoint is taken after each Auto Run pass that completes a task. Tasks ticked in the same pass share one checkpoint. Useful for runs left unattended for hours.'
					: 'Off. Take checkpoints by hand from the branch pill, or turn this on for long unattended runs.',
			getValue: (s) => s.autoRunCheckpointsEnabled,
			setValue: (s, v) => s.setAutoRunCheckpointsEnabled(v),
			ariaLabel: 'Checkpoint at task boundaries',
			clickableRow: true,
		},
		{
			kind: 'toggle',
			key: 'autoRunCheckpointsIncludeIgnored',
			title: 'Include ignored files',
			description: (s) =>
				s.autoRunCheckpointsIncludeIgnored
					? "Checkpoints also capture .gitignore'd files, so a restore brings back your .env and local state. In a repo that ignores large build output or dependencies, this snapshots all of it on every pass."
					: "Checkpoints skip .gitignore'd files. A restore leaves them as they are now, except a file the checkpoint already holds, because it was not ignored then: that one goes back to its saved version.",
			getValue: (s) => s.autoRunCheckpointsIncludeIgnored,
			setValue: (s, v) => s.setAutoRunCheckpointsIncludeIgnored(v),
			ariaLabel: 'Include ignored files in Auto Run checkpoints',
			borderTop: true,
			clickableRow: true,
			visible: (s) => s.autoRunCheckpointsEnabled,
		},
	],
};

const READ_WRITE_OPTIONS = [
	{ value: 'readonly' as const, label: 'Read-Only' },
	{ value: 'readwrite' as const, label: 'Read/Write' },
];

const TAB_PLACEMENT_OPTIONS = [
	{ value: 'end' as const, label: 'End of list' },
	{ value: 'after-current' as const, label: 'After current tab' },
];

const LogLevel = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-log-level"
		theme={theme}
		spec={LOG_LEVEL_SPEC}
	/>
);

const WebInterface = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-web-interface-auto-start"
		theme={theme}
		spec={WEB_INTERFACE_SPEC}
	/>
);

const SpellCheck = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-spell-check"
		theme={theme}
		spec={SPELL_CHECK_SPEC}
	/>
);

const Rendering = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-rendering"
		theme={theme}
		spec={RENDERING_SPEC}
	/>
);

const Applause = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-applause"
		theme={theme}
		spec={APPLAUSE_SPEC}
	/>
);

function Privacy({ theme }: SettingsSectionProps) {
	return (
		<>
			<DeclarativeSettingsSection
				data-setting-id="general-crash-reporting"
				theme={theme}
				spec={CRASH_REPORTING_SPEC}
			/>
			<DeclarativeSettingsSection
				data-setting-id="general-user-journey"
				theme={theme}
				spec={USER_JOURNEY_SPEC}
			/>
		</>
	);
}

const AutoRunCheckpoints = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-autorun-checkpoints"
		theme={theme}
		spec={AUTORUN_CHECKPOINTS_SPEC}
	/>
);

function AutoRunInactivity({ theme }: SettingsSectionProps) {
	return (
		<>
			<DeclarativeSettingsSection
				data-setting-id="general-autorun-inactivity-timeout"
				theme={theme}
				spec={AUTORUN_INACTIVITY_SPEC}
			/>
			<DeclarativeSettingsSection
				data-setting-id="general-autorun-max-task-duration"
				theme={theme}
				spec={AUTORUN_MAX_TASK_DURATION_SPEC}
			/>
			<DeclarativeSettingsSection
				data-setting-id="general-autorun-programme"
				theme={theme}
				spec={AUTORUN_PROGRAMME_SPEC}
			/>
		</>
	);
}

function AutoResume({ theme }: SettingsSectionProps) {
	const {
		autoResumeOnLimit,
		setAutoResumeOnLimit,
		autoResumeCheckIntervalHours,
		setAutoResumeCheckIntervalHours,
		autoResumeGiveUpDays,
		setAutoResumeGiveUpDays,
	} = useSettingsValues();
	return (
		<div>
			<SettingsSectionHeading icon={RotateCcw}>Auto-Resume on Limit</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					data-setting-id="general-auto-resume"
					theme={theme}
					title="Resume paused sessions when token/API credits are available"
					titleClassName="font-medium"
					description="Maestro probes every provider on a fixed interval and automatically resumes any queued work once the limit window reopens. Probing is cheap, so the give-up window is intentionally long."
					checked={autoResumeOnLimit}
					onChange={setAutoResumeOnLimit}
					ariaLabel="Resume paused sessions when token/API credits are available"
					clickableRow
				/>
				{autoResumeOnLimit && (
					<div
						data-setting-id="general-auto-resume-interval"
						className="pt-3 border-t flex flex-wrap items-center gap-4"
						style={{ borderColor: theme.colors.border }}
					>
						<NumberSettingRow
							theme={theme}
							label="Check for availability every (hours)"
							min={1}
							value={autoResumeCheckIntervalHours}
							onChange={setAutoResumeCheckIntervalHours}
						/>
						<NumberSettingRow
							theme={theme}
							label="Give up after (days)"
							min={1}
							value={autoResumeGiveUpDays}
							onChange={setAutoResumeGiveUpDays}
						/>
					</div>
				)}
			</SectionCard>
		</div>
	);
}

function CrossAgentMentions({ theme }: SettingsSectionProps) {
	const {
		crossAgentMentionsWritable,
		setCrossAgentMentionsWritable,
		crossAgentHandoffsWritable,
		setCrossAgentHandoffsWritable,
	} = useSettingsValues();
	return (
		<div data-setting-id="general-cross-agent-mentions">
			<SettingsSectionHeading icon={AtSign}>Cross-Agent Mentions</SettingsSectionHeading>
			<p className="text-xs opacity-70 mb-3">
				When you @-mention another agent, it answers from its own workspace. Read-Only makes that a{' '}
				<span className="font-medium">consult</span>: it reads and replies. Read/Write makes it a{' '}
				<span className="font-medium">delegation</span>: it can also change files. A{' '}
				<span className="font-medium">hand-off</span> (&quot;then send what you find to
				@agent&quot;) has its own switch below.
			</p>
			<SectionCard theme={theme} className="">
				<ChoiceSettingRow
					theme={theme}
					title="Consult or Delegate"
					description={
						crossAgentMentionsWritable
							? 'Delegate: mentioned agents may modify files in their own workspace while answering.'
							: 'Consult: mentioned agents read to inform their answer but never modify files (the default and safest choice).'
					}
					warning={
						crossAgentMentionsWritable ? (
							<div
								className="flex items-start gap-1.5 text-xs mb-2"
								style={{ color: theme.colors.warning }}
							>
								<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
								<span>
									Every mention is now a delegation: the agent can change files on its own. Enable
									this only when you trust the mentioned agent to edit its workspace unattended.
								</span>
							</div>
						) : undefined
					}
					options={READ_WRITE_OPTIONS}
					value={crossAgentMentionsWritable ? 'readwrite' : 'readonly'}
					onChange={(value) => setCrossAgentMentionsWritable(value === 'readwrite')}
				/>
			</SectionCard>
			<SectionCard theme={theme} className="mt-3">
				<ChoiceSettingRow
					theme={theme}
					title="Hand-offs"
					description={
						crossAgentHandoffsWritable
							? 'Read/Write: an agent handed a result ("then send what you find to @agent") may save it and change files in its own workspace (the default).'
							: 'Read-Only: an agent handed a result reads it and replies, but never modifies files.'
					}
					warning={
						crossAgentHandoffsWritable ? (
							<div
								className="flex items-start gap-1.5 text-xs mb-2"
								style={{ color: theme.colors.warning }}
							>
								<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
								<span>
									A hand-off forwards another agent&apos;s output, which can include text from the
									web. The receiving agent acts on it unattended.
								</span>
							</div>
						) : undefined
					}
					options={READ_WRITE_OPTIONS}
					value={crossAgentHandoffsWritable ? 'readwrite' : 'readonly'}
					onChange={(value) => setCrossAgentHandoffsWritable(value === 'readwrite')}
				/>
			</SectionCard>
		</div>
	);
}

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

function Discovery({ theme }: SettingsSectionProps) {
	const { didYouKnowEnabled, setDidYouKnowEnabled, didYouKnowSeenTipIds, setDidYouKnowSeenTipIds } =
		useSettingsValues();
	return (
		<div>
			<SettingsSectionHeading icon={Lightbulb}>Discovery</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					data-setting-id="general-did-you-know"
					theme={theme}
					title="Show 'Did You Know?' on launch"
					description="Learn one Maestro feature each time you start the app, once you have an agent and about an hour of use. Open one any time from the command palette."
					checked={didYouKnowEnabled}
					onChange={setDidYouKnowEnabled}
					ariaLabel="Show 'Did You Know?' on launch"
					clickableRow
				/>
				<div
					data-setting-id="general-did-you-know-reset"
					className="pt-3 border-t"
					style={{ borderColor: theme.colors.border }}
				>
					<div className="font-medium" style={{ color: theme.colors.textMain }}>
						Show all tips again
					</div>
					<div className="text-xs opacity-70 mt-0.5 mb-2">
						Clears the list of tips you have already seen, so the rotation starts over.
					</div>
					<button
						type="button"
						onClick={() => {
							setDidYouKnowSeenTipIds([]);
							notifyToast({
								color: 'green',
								title: 'Tip rotation reset',
								message: 'All Did You Know? tips are ready to show again.',
							});
						}}
						disabled={didYouKnowSeenTipIds.length === 0}
						className="flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors disabled:opacity-50"
						style={{
							backgroundColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						Show all tips again
					</button>
				</div>
			</SectionCard>
		</div>
	);
}

function QuitConfirmation({ theme }: SettingsSectionProps) {
	const settings = useSettingsValues();
	return (
		<QuitConfirmationSection
			theme={theme}
			confirmQuitWhileBusy={settings.confirmQuitWhileBusy}
			setConfirmQuitWhileBusy={settings.setConfirmQuitWhileBusy}
		/>
	);
}

export const GENERAL_SECTIONS: readonly SettingsSectionDef[] = [
	{
		key: 'globalHotkey',
		settingIds: ['general-global-show-hotkey'],
		Component: GlobalHotkeySection,
	},
	{
		key: 'conductorProfile',
		settingIds: ['general-conductor-profile'],
		Component: ConductorProfileSection,
	},
	{ key: 'maestroCli', settingIds: ['general-maestro-cli'], Component: MaestroCliSection },
	{ key: 'shell', settingIds: ['general-default-shell'], Component: ShellSettingsSection },
	{ key: 'logLevel', settingIds: ['general-log-level'], Component: LogLevel },
	{ key: 'githubCli', settingIds: ['general-gh-path'], Component: GitHubCliSection },
	{
		key: 'webInterface',
		settingIds: ['general-web-interface-auto-start'],
		Component: WebInterface,
	},
	{
		key: 'inputBehavior',
		settingIds: ['general-input-behavior', 'general-forced-parallel', 'general-send-button-menu'],
		Component: InputBehaviorSection,
	},
	{
		key: 'crossAgentMentions',
		settingIds: ['general-cross-agent-mentions'],
		Component: CrossAgentMentions,
	},
	{
		key: 'autoRunInactivity',
		settingIds: [
			'general-autorun-inactivity-timeout',
			'general-autorun-max-task-duration',
			'general-autorun-programme',
		],
		Component: AutoRunInactivity,
	},
	{
		key: 'autoRunCheckpoints',
		settingIds: ['general-autorun-checkpoints'],
		Component: AutoRunCheckpoints,
	},
	{
		key: 'autoResume',
		settingIds: ['general-auto-resume', 'general-auto-resume-interval'],
		Component: AutoResume,
	},
	{
		key: 'history',
		settingIds: [
			'general-history',
			'general-group-cue-entries',
			'general-synopsis-debounce',
			'general-relay-archive',
		],
		Component: HistorySection,
	},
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
		key: 'primaryAgent',
		settingIds: ['general-primary-agent'],
		Component: PrimaryAgentSection,
	},
	{
		key: 'utilityAgent',
		settingIds: ['general-utility-agent'],
		Component: UtilityAgentSection,
	},
	{ key: 'spellCheck', settingIds: ['general-spell-check'], Component: SpellCheck },
	{
		key: 'quitConfirmation',
		settingIds: ['general-confirm-quit-while-busy'],
		Component: QuitConfirmation,
	},
	{ key: 'power', settingIds: ['general-power', 'general-display-sleep'], Component: PowerSection },
	{ key: 'rendering', settingIds: ['general-rendering'], Component: Rendering },
	{ key: 'applause', settingIds: ['general-applause'], Component: Applause },
	{
		key: 'discovery',
		settingIds: ['general-did-you-know', 'general-did-you-know-reset'],
		Component: Discovery,
	},
	{
		key: 'updates',
		settingIds: [
			'general-updates',
			'general-auto-install-updates',
			'general-beta-updates',
			'general-harness-rule-updates',
		],
		Component: UpdatesSection,
	},
	{
		key: 'privacy',
		settingIds: ['general-crash-reporting', 'general-user-journey'],
		Component: Privacy,
	},
	{
		key: 'browser',
		settingIds: [
			'general-browser',
			'general-html-double-click',
			'general-browser-keepalive',
			'general-design-mode-collapse-panels',
		],
		Component: BrowserSection,
	},
	{
		key: 'storageLocation',
		settingIds: ['general-storage'],
		Component: StorageLocationSection,
	},
];
