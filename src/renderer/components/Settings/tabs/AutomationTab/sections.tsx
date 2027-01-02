/**
 * Automation tab sections, in display order. Each one reads its own settings so the
 * tab and the Settings search can mount it independently (see
 * settingsSections.ts). Setting ids keep the `general-` prefix they had on the
 * General tab: they are stable deep-link targets, not tab names.
 */

import { AlertTriangle, AtSign, Clock, RotateCcw, Theater, Timer } from 'lucide-react';
import { useSettingsValues } from '../../../../hooks/settings/useSettings';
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
import { ConsultationBudgetSection } from './components/ConsultationBudgetSection';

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

const READ_WRITE_OPTIONS = [
	{ value: 'readonly' as const, label: 'Read-Only' },
	{ value: 'readwrite' as const, label: 'Read/Write' },
];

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

function ConsultationBudget({ theme }: SettingsSectionProps) {
	const settings = useSettingsValues();
	return (
		<ConsultationBudgetSection
			theme={theme}
			maxConsultationsPerTurn={settings.maxConsultationsPerTurn}
			setMaxConsultationsPerTurn={settings.setMaxConsultationsPerTurn}
		/>
	);
}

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

export const AUTOMATION_SECTIONS: readonly SettingsSectionDef[] = [
	{
		key: 'crossAgentMentions',
		settingIds: ['general-cross-agent-mentions'],
		Component: CrossAgentMentions,
	},
	{
		key: 'consultationBudget',
		settingIds: ['general-consultation-budget'],
		Component: ConsultationBudget,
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
		key: 'autoResume',
		settingIds: ['general-auto-resume', 'general-auto-resume-interval'],
		Component: AutoResume,
	},
];
