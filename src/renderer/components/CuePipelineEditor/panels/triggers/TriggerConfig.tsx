/**
 * TriggerConfig - Event-type-specific configuration fields for trigger nodes.
 *
 * Declarative `TriggerFieldSchema[]` handles standard text/number/select/note
 * fields across event types; specialized widgets handle schedules, GitHub
 * triggers, plugins, and webhooks. The Gate follows on every event type that
 * can fire by itself, the prompt-injection screen on the event types that carry
 * untrusted text, and the battery choice on the event types that can wait.
 */

import {
	useState,
	useEffect,
	useCallback,
	useRef,
	type CSSProperties,
	type ReactNode,
} from 'react';
import { ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { pluginJson } from '../../../../../shared/plugins/plugin-json';
import type { Theme } from '../../../../types';
import type {
	CuePipelineSessionInfo,
	PipelineNode,
	TriggerNodeData,
} from '../../../../../shared/cue-pipeline-types';
import { CUE_COLOR } from '../../../../../shared/cue-pipeline-types';
import {
	DEFAULT_IDLE_MINUTES,
	DEFAULT_PRESENCE_AWAY_MINUTES,
	DEFAULT_WAKE_SLEEP_MINUTES,
} from '../../../../../shared/cue/contracts';
import { normalizeWebhookPath } from '../../../../../shared/cue';
import {
	cueEventCanHoldOnBattery,
	writeCueOnBatteryField,
	type CueOnBattery,
} from '../../../../../shared/cue/battery-hold';
import { DEFAULT_CUE_GATE_ON_UNAVAILABLE } from '../../../../../shared/cue/gate';
import {
	readCueInjectionScreenSetting,
	writeCueInjectionScreenFields,
	type CueInjectionScreenSetting,
} from '../../../../../shared/cue/injection-screen';
import { cueEventCarriesUntrustedText } from '../../../../../shared/templateVariables';
import { CueStatusBanner, WeekdayPicker } from '../../../CueModal/shared';
import { getInputStyle, getLabelStyle } from './triggerConfigStyles';
import { CueSelect } from '../CueSelect';
import { CueGateField, type CueGateFieldValue } from '../CueGateField';
import { CueInjectionScreenField } from '../CueInjectionScreenField';
import { CueOnBatteryField } from '../CueOnBatteryField';
import { hasWebhookTriggerConfig } from '../../utils/webhookTriggerConfig';
import { useDebouncedNodeField } from '../useDebouncedNodeField';
import {
	autoRunSourceFields,
	autoRunSourceKey,
	autoRunSourceText,
	autoRunSourceWords,
	parseAgentList,
} from './autoRunSource';
import { Checkbox } from '../../../ui/Checkbox';

/** Sentinel value matching `cue-github-poller.UNLIMITED_NOTIFICATIONS`. */
const UNLIMITED_NOTIFICATIONS = 0;
const DEFAULT_MAX_NOTIFICATIONS = 10;
const MAX_NOTIFICATIONS_SLIDER_MIN = 1;
const MAX_NOTIFICATIONS_SLIDER_MAX = 25;
const GITHUB_POLL_PLACEHOLDER = '5';
const GITHUB_RECONCILE_POLL_PLACEHOLDER = '30';

const BROAD_WATCH_GLOBS = new Set(['*', '**', '**/*', './*', './**', './**/*']);

type TriggerConfigMap = TriggerNodeData['config'];

type TriggerFieldSchema =
	| {
			kind: 'text';
			key: keyof TriggerConfigMap;
			label: string;
			placeholder?: string;
	  }
	| {
			kind: 'number';
			key: keyof TriggerConfigMap;
			label: string;
			placeholder?: string;
			min?: number;
			fractional?: boolean;
	  }
	| {
			kind: 'filterSelect';
			filterKey: string;
			id: string;
			label: string;
			defaultValue: string;
			options: Array<{ value: string; label: string }>;
	  }
	| {
			kind: 'note';
			text: ReactNode;
			italic?: boolean;
	  };

interface TriggerConfigProps {
	node: PipelineNode;
	theme: Theme;
	/** The agents on the canvas: names an `autorun.completed` source that YAML gave only by id. */
	sessions?: CuePipelineSessionInfo[];
	onUpdateNode: (nodeId: string, data: Partial<TriggerNodeData>) => void;
}

export function TriggerConfig({ node, theme, sessions, onUpdateNode }: TriggerConfigProps) {
	const data = node.data as TriggerNodeData;
	const [pluginConfigError, setPluginConfigError] = useState('');
	const pluginDraftValid = useRef(true);
	useEffect(() => {
		pluginDraftValid.current = true;
		setPluginConfigError('');
	}, [node.id, data.eventType]);

	const configField = useDebouncedNodeField(
		data.config,
		(config) => onUpdateNode(node.id, { config } as Partial<TriggerNodeData>),
		{ isValid: () => pluginDraftValid.current }
	);
	const labelField = useDebouncedNodeField(data.customLabel ?? '', (raw) =>
		onUpdateNode(node.id, { customLabel: raw || undefined } as Partial<TriggerNodeData>)
	);

	const localConfig = configField.value;
	const commitConfig = configField.setValue;

	// Whether the GitHub trigger's webhook section is shown. Open whenever the
	// trigger already carries webhook settings; the checkbox opens it for a new one.
	const [githubWebhookOpen, setGithubWebhookOpen] = useState(() =>
		hasWebhookTriggerConfig(data.config)
	);
	// The `autorun.completed` source box, as typed. Kept as text so a comma or a
	// space the user is still typing survives the parse into sources.
	const [sourceText, setSourceText] = useState(() => autoRunSourceText(data.config, sessions));

	useEffect(() => {
		setGithubWebhookOpen(hasWebhookTriggerConfig(data.config));
		setSourceText(autoRunSourceText(data.config, sessions));
	}, [node.id]);

	// The sources changed underneath the box: Discard restores the saved config
	// under the same node id. Typing changes them too, and then the box already
	// names the same sources, so that text stays as typed (a trailing comma or
	// space included).
	const configuredSourceWords = autoRunSourceWords(localConfig, sessions);
	const configuredSourceKey = autoRunSourceKey(configuredSourceWords, sessions);
	const configuredSourceText = configuredSourceWords.join(', ');
	useEffect(() => {
		setSourceText((typed) =>
			autoRunSourceKey(parseAgentList(typed), sessions) === configuredSourceKey
				? typed
				: configuredSourceText
		);
	}, [configuredSourceKey]);

	const themedInputStyle = getInputStyle(theme);
	const themedLabelStyle = getLabelStyle(theme);

	const updateConfig = useCallback(
		(key: string, value: string | number | NonNullable<TriggerConfigMap['plugin']>) => {
			commitConfig({ ...localConfig, [key]: value });
		},
		[localConfig, commitConfig]
	);

	const updateLabelList = useCallback(
		(raw: string) => {
			const labels = Array.from(
				new Set(
					raw
						.split(',')
						.map((entry) => entry.trim())
						.filter(Boolean)
				)
			);
			const next = { ...localConfig };
			if (labels.length === 0) delete next.gh_labels;
			else next.gh_labels = labels;
			commitConfig(next);
		},
		[localConfig, commitConfig]
	);

	/**
	 * Read the `autorun.completed` source box back into the trigger's sources
	 * (see autoRunSource.ts). Nothing is committed unless the set of sources
	 * changed, so typing a space or a comma leaves the config, and the stable
	 * ids a hand-written cue.yaml carries, alone. When it did change, both
	 * fields are rewritten from the text: an agent the user removed takes its
	 * id with it, and an agent the text names is stored with its id.
	 */
	const updateAutoRunSource = useCallback(
		(raw: string) => {
			setSourceText(raw);
			const words = parseAgentList(raw);
			if (autoRunSourceKey(words, sessions) === configuredSourceKey) return;
			const { names, ids } = autoRunSourceFields(words, sessions);
			const next = { ...localConfig };
			if (names.length === 0) delete next.source_session;
			else next.source_session = names.length === 1 ? names[0] : names;
			if (ids.length === 0) delete next.source_session_ids;
			else next.source_session_ids = ids;
			commitConfig(next);
		},
		[localConfig, commitConfig, sessions, configuredSourceKey]
	);

	const updateNumericConfig = useCallback(
		(key: keyof TriggerConfigMap, raw: string, fractional = false) => {
			const next = { ...localConfig } as Record<string, unknown>;
			if (raw === '') {
				delete next[key as string];
			} else {
				const parsed = fractional ? Number.parseFloat(raw) : parseInt(raw, 10);
				if (!Number.isFinite(parsed)) return;
				next[key as string] = parsed;
			}
			commitConfig(next as TriggerConfigMap);
		},
		[localConfig, commitConfig]
	);

	const updateFilter = useCallback(
		(key: string, value: string) => {
			commitConfig({
				...localConfig,
				filter: { ...(localConfig.filter ?? {}), [key]: value },
			});
		},
		[localConfig, commitConfig]
	);

	const clearWebhookConfig = useCallback(() => {
		const next = { ...localConfig };
		delete next.webhook_path;
		delete next.webhook_secret_env;
		delete next.webhook_secret;
		delete next.webhook_signature_header;
		commitConfig(next);
	}, [localConfig, commitConfig]);

	/**
	 * Store the gate on the trigger config. A blank condition is no gate, so
	 * both keys leave the config rather than being stored empty, and the
	 * default policy is not stored at all: `triggerGroupKey` compares the keys
	 * as written, so a spelled-out default would stop this trigger grouping
	 * with a sibling that left it out.
	 */
	const updateGate = useCallback(
		(next: CueGateFieldValue) => {
			const updated = { ...localConfig };
			if (next.condition.length === 0) {
				delete updated.gate;
				delete updated.gate_on_unavailable;
			} else {
				updated.gate = next.condition;
				if (next.onUnavailable === DEFAULT_CUE_GATE_ON_UNAVAILABLE) {
					delete updated.gate_on_unavailable;
				} else {
					updated.gate_on_unavailable = next.onUnavailable;
				}
			}
			commitConfig(updated);
		},
		[localConfig, commitConfig]
	);

	/**
	 * Store the screen on the trigger config, in the same shape every other
	 * writer uses (`writeCueInjectionScreenFields`): the automatic mode and the
	 * default threshold are no keys at all, for the reason given on `updateGate`.
	 */
	const updateInjectionScreen = useCallback(
		(next: CueInjectionScreenSetting) => {
			const updated = { ...localConfig };
			writeCueInjectionScreenFields(updated as Record<string, unknown>, next);
			commitConfig(updated);
		},
		[localConfig, commitConfig]
	);

	/** Store the battery choice; following the setting is no key at all. */
	const updateOnBattery = useCallback(
		(next: CueOnBattery | null) => {
			const updated = { ...localConfig };
			writeCueOnBatteryField(updated as Record<string, unknown>, next);
			commitConfig(updated);
		},
		[localConfig, commitConfig]
	);

	const batteryField = cueEventCanHoldOnBattery(data.eventType) && (
		<CueOnBatteryField
			theme={theme}
			value={localConfig.on_battery ?? null}
			onChange={updateOnBattery}
		/>
	);

	// Rendered under the event-specific fields of every trigger that can fire
	// by itself (`wrapGated`, and the GitHub triggers' common fields).
	// `cli.trigger` is left out: it only ever fires from a manual run, and a
	// manual run is never gated, so a gate there could not apply. The
	// injection screen joins it only where the event carries text someone else
	// wrote; elsewhere there is nothing for it to score.
	const gateField = (
		<div
			style={{
				borderTop: `1px solid ${theme.colors.border}`,
				paddingTop: 8,
				marginTop: 4,
				display: 'flex',
				flexDirection: 'column',
				gap: 12,
			}}
		>
			<CueGateField
				theme={theme}
				value={{
					condition: localConfig.gate ?? '',
					onUnavailable: localConfig.gate_on_unavailable ?? DEFAULT_CUE_GATE_ON_UNAVAILABLE,
				}}
				onChange={updateGate}
			/>
			{cueEventCarriesUntrustedText(data.eventType) && (
				<CueInjectionScreenField
					theme={theme}
					eventType={data.eventType}
					value={readCueInjectionScreenSetting(localConfig)}
					onChange={updateInjectionScreen}
				/>
			)}
			{batteryField}
		</div>
	);

	const renderSchemaFields = (fields: TriggerFieldSchema[]) =>
		fields.map((field, idx) => {
			if (field.kind === 'text') {
				return (
					<label key={String(field.key)} style={themedLabelStyle}>
						{field.label}
						<input
							type="text"
							value={(localConfig[field.key] as string | undefined) ?? ''}
							onChange={(e) => updateConfig(String(field.key), e.target.value)}
							placeholder={field.placeholder}
							style={themedInputStyle}
						/>
					</label>
				);
			}
			if (field.kind === 'number') {
				return (
					<label key={String(field.key)} style={themedLabelStyle}>
						{field.label}
						<input
							type="number"
							min={field.min}
							value={(localConfig[field.key] as number | undefined) ?? ''}
							onChange={(e) => updateNumericConfig(field.key, e.target.value, field.fractional)}
							placeholder={field.placeholder}
							style={themedInputStyle}
						/>
					</label>
				);
			}
			if (field.kind === 'filterSelect') {
				return (
					<label key={field.id} htmlFor={field.id} style={themedLabelStyle}>
						{field.label}
						<CueSelect
							id={field.id}
							value={(localConfig.filter?.[field.filterKey] as string) ?? field.defaultValue}
							options={field.options}
							onChange={(v) => updateFilter(field.filterKey, v)}
							theme={theme}
						/>
					</label>
				);
			}
			return (
				<div
					key={`note-${idx}`}
					style={{
						color: theme.colors.textDim,
						fontSize: 12,
						fontStyle: field.italic ? 'italic' : undefined,
					}}
				>
					{field.text}
				</div>
			);
		});

	const literalSecretAdvisory = localConfig.webhook_secret && !localConfig.webhook_secret_env && (
		<CueStatusBanner
			theme={theme}
			tone="warning"
			role="status"
			density="compact"
			icon={<ShieldAlert size={13} />}
			testId="webhook-literal-secret-advisory"
		>
			Literal secret stored in cue.yaml. Move it to an environment variable above so the secret is
			never committed to git.
		</CueStatusBanner>
	);

	const githubWebhookPath = normalizeWebhookPath(
		localConfig.webhook_path || data.subscriptionName || data.customLabel || data.label || ''
	);

	const renderGithubCommonFields = (extraBeforePoll?: ReactNode, extraAfterPoll?: ReactNode) => (
		<>
			{renderSchemaFields([
				{ kind: 'text', key: 'repo', label: 'Repository', placeholder: 'owner/repo' },
			])}
			{extraBeforePoll}
			{renderSchemaFields([
				{
					kind: 'number',
					key: 'poll_minutes',
					label: 'Poll every N minutes',
					min: 1,
					placeholder: githubWebhookOpen
						? GITHUB_RECONCILE_POLL_PLACEHOLDER
						: GITHUB_POLL_PLACEHOLDER,
				},
			])}
			{extraAfterPoll}
			{gateField}
			<label
				style={{
					...themedLabelStyle,
					display: 'flex',
					flexDirection: 'row',
					alignItems: 'center',
					gap: 6,
					cursor: 'pointer',
				}}
			>
				<Checkbox
					theme={theme}
					checked={githubWebhookOpen}
					onChange={(on) => {
						setGithubWebhookOpen(on);
						if (!on) clearWebhookConfig();
						else if (!localConfig.webhook_path) {
							updateConfig('webhook_path', githubWebhookPath || 'github');
						}
					}}
					color={CUE_COLOR}
				/>
				<span>Also take GitHub webhooks</span>
			</label>
			{githubWebhookOpen && (
				<>
					{renderSchemaFields([
						{
							kind: 'text',
							key: 'webhook_path',
							label: 'URL path',
							placeholder: githubWebhookPath || 'github',
						},
						{
							kind: 'text',
							key: 'webhook_secret_env',
							label: 'Secret environment variable',
							placeholder: 'GITHUB_WEBHOOK_SECRET',
						},
					])}
					{literalSecretAdvisory}
					<div style={{ color: theme.colors.textDim, fontSize: 12 }}>
						In the repository&apos;s webhook settings, point the payload URL at{' '}
						<code>/cue/{githubWebhookPath || 'github'}</code> on Maestro&apos;s webhook port
						(through a tunnel or reverse proxy), use <code>application/json</code>, and set the
						secret to this variable&apos;s value. Polling keeps running, every{' '}
						{GITHUB_RECONCILE_POLL_PLACEHOLDER} minutes unless set, to catch anything a delivery
						missed.
					</div>
				</>
			)}
		</>
	);

	const wrap = (body: ReactNode) => (
		<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
			<label style={themedLabelStyle}>
				Name
				<input
					type="text"
					value={labelField.value}
					onChange={(e) => labelField.setValue(e.target.value)}
					placeholder={data.label}
					style={themedInputStyle}
				/>
			</label>
			{body}
		</div>
	);

	/** `wrap` for an event type that can fire by itself: the Gate follows its fields. */
	const wrapGated = (body: ReactNode) =>
		wrap(
			<>
				{body}
				{gateField}
			</>
		);

	switch (data.eventType) {
		case 'time.heartbeat': {
			const intervalVal = localConfig.interval_minutes;
			const isFastHeartbeat = typeof intervalVal === 'number' && intervalVal > 0 && intervalVal < 5;
			const runsPerDay = isFastHeartbeat ? Math.round(1440 / intervalVal) : 0;
			return wrapGated(
				<>
					{renderSchemaFields([
						{
							kind: 'number',
							key: 'interval_minutes',
							label: 'Run every N minutes',
							min: 1,
							placeholder: '30',
						},
					])}
					{isFastHeartbeat && (
						<CueStatusBanner
							theme={theme}
							tone="warning"
							dashed
							role="status"
							density="compact"
							icon={<SlidersHorizontal size={12} />}
							testId="heartbeat-guardrail-advisory"
							action={
								<button
									type="button"
									onClick={() => updateNumericConfig('interval_minutes', '5')}
									style={{
										padding: '2px 8px',
										borderRadius: 4,
										fontSize: 10,
										fontWeight: 600,
										backgroundColor: theme.colors.bgMain,
										border: `1px solid ${theme.colors.warning}60`,
										color: theme.colors.warning,
										cursor: 'pointer',
									}}
								>
									Keep 5m
								</button>
							}
						>
							Heartbeat of {intervalVal}m runs ~{runsPerDay} times/day (Tier 1 guardrail).
						</CueStatusBanner>
					)}
				</>
			);
		}
		case 'time.scheduled':
			return wrapGated(
				<>
					<label style={themedLabelStyle}>
						Times (HH:MM, comma-separated)
						<input
							type="text"
							value={(localConfig.schedule_times ?? []).join(', ')}
							onChange={(e) => {
								const times = e.target.value
									.split(',')
									.map((t) => t.trim())
									.filter(Boolean);
								commitConfig({ ...localConfig, schedule_times: times });
							}}
							placeholder="09:00, 17:00"
							style={themedInputStyle}
						/>
					</label>
					<div style={themedLabelStyle}>
						<span>Days (leave empty for every day)</span>
						<div style={{ marginTop: 4 }}>
							<WeekdayPicker
								value={localConfig.schedule_days ?? []}
								onChange={(schedule_days) => commitConfig({ ...localConfig, schedule_days })}
								theme={theme}
								variant="solid"
							/>
						</div>
					</div>
				</>
			);
		case 'file.changed': {
			const trimmedWatch = (localConfig.watch ?? '').trim();
			const isBroadGlob = BROAD_WATCH_GLOBS.has(trimmedWatch);
			return wrapGated(
				<>
					{renderSchemaFields([
						{ kind: 'text', key: 'watch', label: 'Watch pattern', placeholder: '**/*.ts' },
					])}
					{isBroadGlob && (
						<CueStatusBanner
							theme={theme}
							tone="warning"
							role="status"
							density="compact"
							icon={<ShieldAlert size={13} />}
							testId="file-watcher-broad-glob-advisory"
						>
							Broad glob &ldquo;{trimmedWatch}&rdquo; can trigger event storms or self-edit feedback
							loops (Tier 2). Narrow to a specific folder or extension such as{' '}
							<code>src/**/*.ts</code>.
						</CueStatusBanner>
					)}
					{renderSchemaFields([
						{
							kind: 'filterSelect',
							filterKey: 'changeType',
							id: 'cue-change-type-select',
							label: 'Change type',
							defaultValue: 'any',
							options: [
								{ value: 'any', label: 'Any' },
								{ value: 'created', label: 'Created' },
								{ value: 'modified', label: 'Modified' },
								{ value: 'deleted', label: 'Deleted' },
							],
						},
					])}
				</>
			);
		}
		case 'agent.completed':
			return wrapGated(
				renderSchemaFields([
					{
						kind: 'note',
						italic: true,
						text: 'Source agent is determined by incoming edges. Connect a trigger or agent node to configure the source.',
					},
				])
			);
		case 'autorun.completed':
			return wrap(
				<>
					<label style={themedLabelStyle}>
						Source agent
						<input
							type="text"
							value={sourceText}
							onChange={(e) => updateAutoRunSource(e.target.value)}
							placeholder="Agent name"
							style={themedInputStyle}
						/>
					</label>
					<div style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
						Fires once when this agent&apos;s Auto Run ends, whether it completed, was stopped, or
						failed. Separate several agents with commas; any one of them fires it.
					</div>
				</>
			);
		case 'github.pull_request':
		case 'github.issue': {
			const retriggerEnabled = localConfig.retrigger_on_comments === true;
			return wrap(
				renderGithubCommonFields(
					undefined,
					<>
						<label
							style={{
								...themedLabelStyle,
								display: 'flex',
								flexDirection: 'row',
								alignItems: 'center',
								gap: 6,
								cursor: 'pointer',
							}}
						>
							<Checkbox
								theme={theme}
								checked={retriggerEnabled}
								onChange={(on) => {
									const next = {
										...localConfig,
										retrigger_on_comments: on,
									};
									// Drop max_notifications when the toggle goes off so the
									// YAML stays clean - the cap is meaningless without it.
									if (!on) delete next.max_notifications;
									commitConfig(next);
								}}
								color={CUE_COLOR}
							/>
							<span>Re-trigger on new activity (comments, edits, reviews)</span>
						</label>
						{retriggerEnabled && (
							<MaxNotificationsControl
								key={node.id}
								entityLabel={data.eventType === 'github.pull_request' ? 'PR' : 'issue'}
								stored={localConfig.max_notifications}
								theme={theme}
								onChange={(value) => updateConfig('max_notifications', value)}
								labelStyle={themedLabelStyle}
							/>
						)}
					</>
				)
			);
		}
		case 'github.label': {
			const labelTarget = localConfig.gh_label_target ?? 'both';
			return wrap(
				renderGithubCommonFields(
					<>
						<label style={themedLabelStyle} htmlFor="cue-label-target-select">
							Watch
						</label>
						<CueSelect
							id="cue-label-target-select"
							value={labelTarget}
							options={[
								{ value: 'both', label: 'Pull requests and issues' },
								{ value: 'pr', label: 'Pull requests only' },
								{ value: 'issue', label: 'Issues only' },
							]}
							onChange={(v) => updateConfig('gh_label_target', v)}
							theme={theme}
						/>
						<label style={themedLabelStyle}>
							Labels (comma-separated, blank = any label)
							<input
								type="text"
								value={(localConfig.gh_labels ?? []).join(', ')}
								onChange={(e) => updateLabelList(e.target.value)}
								placeholder="needs-review, bug"
								style={themedInputStyle}
							/>
						</label>
					</>,
					<div style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
						Fires once per label that lands on a PR or issue, within one poll interval. Labels
						already present when the trigger is first saved do not fire.
					</div>
				)
			);
		}
		case 'task.pending':
			return wrapGated(
				renderSchemaFields([
					{ kind: 'text', key: 'watch', label: 'Scan pattern', placeholder: '**/*.md' },
				])
			);
		case 'presence.return':
		case 'presence.leave': {
			const isReturn = data.eventType === 'presence.return';
			return wrap(
				<>
					{renderSchemaFields([
						{
							kind: 'number',
							key: 'away_minutes',
							label: isReturn ? 'Away at least N minutes' : 'Fire after N minutes away',
							min: 1,
							placeholder: String(DEFAULT_PRESENCE_AWAY_MINUTES),
						},
						...(isReturn
							? [
									{
										kind: 'number' as const,
										key: 'settle_minutes' as const,
										label: 'Settle for N minutes (blank or 0 = fire immediately)',
										min: 0,
										placeholder: '0',
										fractional: true,
									},
								]
							: []),
						{
							kind: 'note',
							italic: true,
							text: isReturn
								? 'Fires when you come back to this machine (unlock, or the first keystroke after going idle) from an absence at least this long. A settle window waits that long after you return and drops the event if you lock or leave again first.'
								: 'Fires once you have been away from this machine this long, counted from your last keystroke or mouse move. A sleep that covers that mark cancels the leave; a short sleep before it does not.',
						},
					])}
					{batteryField}
				</>
			);
		}
		case 'power.battery':
		case 'power.ac':
			return wrapGated(
				renderSchemaFields([
					{
						kind: 'note',
						italic: true,
						text:
							data.eventType === 'power.battery'
								? 'Fires once when this computer has been on battery for two minutes, so a bumped cable does nothing. It never waits for power, whatever Save battery says.'
								: 'Fires once when this computer has been back on mains power for two minutes, so a bumped cable does nothing.',
					},
				])
			);
		case 'system.wake':
		case 'agent.idle': {
			const isWake = data.eventType === 'system.wake';
			return wrap(
				renderSchemaFields([
					{
						kind: 'number',
						key: isWake ? 'min_sleep_minutes' : 'idle_minutes',
						label: isWake ? 'Asleep at least N minutes' : 'Idle for N minutes',
						min: 1,
						placeholder: String(isWake ? DEFAULT_WAKE_SLEEP_MINUTES : DEFAULT_IDLE_MINUTES),
					},
					{
						kind: 'note',
						italic: true,
						text: isWake
							? 'Fires a few seconds after this computer wakes from a sleep at least this long. It does not wait for you: use User Returns for that.'
							: 'Fires once when the agent has had no turn, Auto Run, queued message or Cue run for this long. Work this trigger starts does not fire it again; the next other work does.',
					},
				])
			);
		}
		case 'app.startup':
			return wrapGated(
				renderSchemaFields([
					{
						kind: 'note',
						italic: true,
						text: 'Fires once when the Maestro application starts. No additional configuration needed.',
					},
				])
			);
		case 'cli.trigger':
			return wrap(
				renderSchemaFields([
					{
						kind: 'note',
						italic: true,
						text: (
							<>
								Triggered manually via{' '}
								<code>
									maestro-cli cue trigger &quot;{data.customLabel || data.label || 'name'}&quot;
								</code>
								. Supports an optional <code>--prompt</code> override.
							</>
						),
					},
				])
			);
		case 'plugin.event':
			return wrap(
				<>
					{(
						[
							['pluginId', 'Plugin ID'],
							['topic', 'Event topic'],
						] as const
					).map(([key, label]) => (
						<label key={key} style={themedLabelStyle}>
							{label}
							<input
								style={themedInputStyle}
								value={localConfig.plugin?.[key] ?? ''}
								onChange={(event) =>
									updateConfig('plugin', {
										pluginId: '',
										topic: '',
										config: {},
										...localConfig.plugin,
										[key]: event.target.value,
									})
								}
							/>
						</label>
					))}
					<label style={themedLabelStyle}>
						Source configuration (JSON)
						<textarea
							key={node.id}
							style={themedInputStyle}
							rows={6}
							defaultValue={JSON.stringify(localConfig.plugin?.config ?? {}, null, 2)}
							onChange={(event) => {
								try {
									const config = pluginJson(JSON.parse(event.target.value));
									updateConfig('plugin', {
										pluginId: '',
										topic: '',
										...localConfig.plugin,
										config,
									});
									pluginDraftValid.current = true;
									setPluginConfigError('');
								} catch {
									pluginDraftValid.current = false;
									setPluginConfigError('Enter valid JSON up to 16 KiB.');
								}
							}}
						/>
					</label>
					{pluginConfigError && (
						<p role="alert" style={{ color: theme.colors.error, fontSize: 12 }}>
							{pluginConfigError}
						</p>
					)}
					<p style={{ color: theme.colors.textDim, fontSize: 12 }}>
						This agent owns the consumer. The selected plugin interprets source configuration and
						supplies event metadata.
					</p>
				</>
			);
		case 'webhook.received': {
			const resolvedPath = normalizeWebhookPath(
				localConfig.webhook_path || data.customLabel || data.label || ''
			);
			return wrapGated(
				<>
					{renderSchemaFields([
						{
							kind: 'text',
							key: 'webhook_path',
							label: 'URL path',
							placeholder: resolvedPath || 'my-webhook',
						},
						{
							kind: 'note',
							text: (
								<>
									POST to <code>/cue/{resolvedPath || 'my-webhook'}</code> on Maestro&apos;s local
									webhook port (default 17997, loopback only). Expose it to an external service with
									a tunnel or reverse proxy.
								</>
							),
						},
						{
							kind: 'text',
							key: 'webhook_secret_env',
							label: 'Secret environment variable',
							placeholder: 'MY_WEBHOOK_SECRET',
						},
					])}
					{literalSecretAdvisory}
					{renderSchemaFields([
						{
							kind: 'text',
							key: 'webhook_signature_header',
							label: 'Signature header (optional)',
							placeholder: 'X-Hub-Signature-256',
						},
						{
							kind: 'note',
							text: (
								<>
									Set this for senders that sign the body (GitHub, GitLab). Leave blank and the
									sender must present the secret via <code>X-Maestro-Cue-Secret</code> or{' '}
									<code>Authorization: Bearer</code>.
								</>
							),
						},
					])}
				</>
			);
		}
		default:
			return null;
	}
}

interface MaxNotificationsControlProps {
	entityLabel: 'PR' | 'issue';
	stored: number | undefined;
	theme: Theme;
	onChange: (value: number) => void;
	labelStyle: CSSProperties;
}

function MaxNotificationsControl({
	entityLabel,
	stored,
	theme,
	onChange,
	labelStyle,
}: MaxNotificationsControlProps) {
	const isInfinite = stored === UNLIMITED_NOTIFICATIONS;
	const initialFinite =
		stored === undefined || stored === UNLIMITED_NOTIFICATIONS
			? DEFAULT_MAX_NOTIFICATIONS
			: clampSliderValue(stored);
	const [lastFinite, setLastFinite] = useState(initialFinite);
	const sliderValue = isInfinite
		? lastFinite
		: clampSliderValue(stored ?? DEFAULT_MAX_NOTIFICATIONS);
	const displayValue =
		!isInfinite && stored !== undefined && stored > MAX_NOTIFICATIONS_SLIDER_MAX
			? stored
			: sliderValue;
	const percent =
		((sliderValue - MAX_NOTIFICATIONS_SLIDER_MIN) /
			(MAX_NOTIFICATIONS_SLIDER_MAX - MAX_NOTIFICATIONS_SLIDER_MIN)) *
		100;

	return (
		<div style={labelStyle}>
			<div
				style={{
					display: 'flex',
					justifyContent: 'space-between',
					alignItems: 'baseline',
					marginBottom: 4,
				}}
			>
				<span>Max re-triggers per {entityLabel}</span>
				<span
					style={{
						fontVariantNumeric: 'tabular-nums',
						color: isInfinite ? theme.colors.warning : theme.colors.textMain,
						fontSize: 14,
					}}
				>
					{isInfinite ? '∞' : displayValue}
				</span>
			</div>
			<input
				type="range"
				min={MAX_NOTIFICATIONS_SLIDER_MIN}
				max={MAX_NOTIFICATIONS_SLIDER_MAX}
				step={1}
				value={sliderValue}
				disabled={isInfinite}
				onChange={(e) => {
					const v = parseInt(e.target.value, 10);
					setLastFinite(v);
					onChange(v);
				}}
				style={{
					width: '100%',
					height: 4,
					borderRadius: 4,
					appearance: 'none',
					accentColor: CUE_COLOR,
					cursor: isInfinite ? 'not-allowed' : 'pointer',
					opacity: isInfinite ? 0.35 : 1,
					background: `linear-gradient(to right, ${CUE_COLOR} 0%, ${CUE_COLOR} ${percent}%, ${theme.colors.bgActivity} ${percent}%, ${theme.colors.bgActivity} 100%)`,
				}}
			/>
			<label
				style={{
					display: 'flex',
					alignItems: 'center',
					gap: 6,
					marginTop: 6,
					cursor: 'pointer',
					fontSize: 12,
					color: theme.colors.textDim,
				}}
			>
				<Checkbox
					theme={theme}
					checked={isInfinite}
					onChange={(on) => onChange(on ? UNLIMITED_NOTIFICATIONS : lastFinite)}
					color={CUE_COLOR}
				/>
				<span>Infinite</span>
			</label>
			{isInfinite && (
				<CueStatusBanner
					theme={theme}
					tone="warning"
					role="alert"
					density="compact"
					icon={<ShieldAlert size={13} />}
					style={{ marginTop: 6 }}
					testId="infinite-retrigger-warning"
					action={
						<button
							type="button"
							onClick={() => onChange(DEFAULT_MAX_NOTIFICATIONS)}
							style={{
								padding: '2px 8px',
								borderRadius: 4,
								fontSize: 10,
								fontWeight: 600,
								backgroundColor: theme.colors.bgMain,
								border: `1px solid ${theme.colors.warning}60`,
								color: theme.colors.warning,
								cursor: 'pointer',
							}}
							data-testid="infinite-retrigger-safe-cap-btn"
						>
							Set Safe Cap ({DEFAULT_MAX_NOTIFICATIONS})
						</button>
					}
				>
					<strong>HIGH RISK:</strong> Infinite re-triggers per {entityLabel} can cause runaway loops
					and unbounded token spend (requires Tier 2 consent).
				</CueStatusBanner>
			)}
		</div>
	);
}

function clampSliderValue(n: number): number {
	if (n < MAX_NOTIFICATIONS_SLIDER_MIN) return MAX_NOTIFICATIONS_SLIDER_MIN;
	if (n > MAX_NOTIFICATIONS_SLIDER_MAX) return MAX_NOTIFICATIONS_SLIDER_MAX;
	return n;
}
