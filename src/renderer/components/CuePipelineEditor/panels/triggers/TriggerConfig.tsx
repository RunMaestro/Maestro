import { pluginJson } from '../../../../../shared/plugins/plugin-json';
/**
 * TriggerConfig - Event-type-specific configuration fields for trigger nodes.
 *
 * Renders form fields based on the trigger's event type (heartbeat, scheduled,
 * file change, agent completed, GitHub PR/issue/label, task pending, webhook), followed by
 * the Gate, which applies to every event type that can fire by itself, and
 * the prompt-injection screen, on the event types that carry untrusted text.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { ShieldAlert, SlidersHorizontal } from 'lucide-react';
import type { Theme } from '../../../../types';
import type { PipelineNode, TriggerNodeData } from '../../../../../shared/cue-pipeline-types';
import { CUE_COLOR } from '../../../../../shared/cue-pipeline-types';
import { DEFAULT_PRESENCE_AWAY_MINUTES } from '../../../../../shared/cue/contracts';
import { normalizeWebhookPath } from '../../../../../shared/cue';
import { DEFAULT_CUE_GATE_ON_UNAVAILABLE } from '../../../../../shared/cue/gate';
import {
	readCueInjectionScreenSetting,
	writeCueInjectionScreenFields,
	type CueInjectionScreenSetting,
} from '../../../../../shared/cue/injection-screen';
import { cueEventCarriesUntrustedText } from '../../../../../shared/templateVariables';
import { useDebouncedCallback } from '../../../../hooks/utils';
import { registerPendingEdit } from '../../../../hooks/cue/pendingEditsRegistry';
import { getInputStyle, getLabelStyle } from './triggerConfigStyles';
import { CueSelect } from '../CueSelect';
import { CueGateField, type CueGateFieldValue } from '../CueGateField';
import { CueInjectionScreenField } from '../CueInjectionScreenField';
import { hasWebhookTriggerConfig } from '../../utils/webhookTriggerConfig';

/** Sentinel value matching `cue-github-poller.UNLIMITED_NOTIFICATIONS`. */
const UNLIMITED_NOTIFICATIONS = 0;
const DEFAULT_MAX_NOTIFICATIONS = 10;
/** Inclusive bounds for the per-item cap slider. Values outside this range
 *  remain valid in YAML - the slider just clamps for visual display. */
const MAX_NOTIFICATIONS_SLIDER_MIN = 1;
const MAX_NOTIFICATIONS_SLIDER_MAX = 25;
/** Poll interval placeholders: the plain default, and the slower reconcile
 *  default once GitHub webhooks deliver changes (see the trigger source). */
const GITHUB_POLL_PLACEHOLDER = '5';
const GITHUB_RECONCILE_POLL_PLACEHOLDER = '30';

interface TriggerConfigProps {
	node: PipelineNode;
	theme: Theme;
	onUpdateNode: (nodeId: string, data: Partial<TriggerNodeData>) => void;
}

export function TriggerConfig({ node, theme, onUpdateNode }: TriggerConfigProps) {
	const data = node.data as TriggerNodeData;
	const [localConfig, setLocalConfig] = useState(data.config);
	const [pluginConfigError, setPluginConfigError] = useState('');
	const pluginDraftValid = useRef(true);
	useEffect(() => {
		pluginDraftValid.current = true;
		setPluginConfigError('');
	}, [node.id, data.eventType]);
	const [localCustomLabel, setLocalCustomLabel] = useState(data.customLabel ?? '');
	// Whether the GitHub trigger's webhook section is shown. Open whenever the
	// trigger already carries webhook settings; the checkbox opens it for a new one.
	const [githubWebhookOpen, setGithubWebhookOpen] = useState(() =>
		hasWebhookTriggerConfig(data.config)
	);

	const themedInputStyle = getInputStyle(theme);
	const themedLabelStyle = getLabelStyle(theme);

	useEffect(() => {
		setLocalConfig(data.config);
	}, [data.config]);

	useEffect(() => {
		setLocalCustomLabel(data.customLabel ?? '');
	}, [data.customLabel]);

	useEffect(() => {
		setGithubWebhookOpen(hasWebhookTriggerConfig(data.config));
		// Re-read only when a different trigger is selected: while editing, the
		// checkbox owns this, so clearing a field does not collapse the section.
	}, [node.id]);

	const { debouncedCallback: debouncedUpdate, flush: flushConfig } = useDebouncedCallback(
		(...args: unknown[]) => {
			const config = args[0] as TriggerNodeData['config'];
			onUpdateNode(node.id, { config } as Partial<TriggerNodeData>);
		},
		300
	);

	const { debouncedCallback: debouncedUpdateLabel, flush: flushLabel } = useDebouncedCallback(
		(...args: unknown[]) => {
			const customLabel = (args[0] as string) || undefined;
			onUpdateNode(node.id, { customLabel } as Partial<TriggerNodeData>);
		},
		300
	);

	// Flush pending debounced edits on unmount AND register with the
	// pending-edits registry so `handleSave` can flush before reading
	// pipelineState. Without this, toggling a checkbox (or editing the
	// custom label) and immediately closing the panel or saving inside
	// the 300ms window silently drops the edit - the user-visible
	// "re-trigger toggle won't stick across restarts" symptom.
	useEffect(() => {
		const unregister = registerPendingEdit(() => {
			flushConfig();
			flushLabel();
			return pluginDraftValid.current;
		});
		return () => {
			flushConfig();
			flushLabel();
			unregister();
		};
	}, [flushConfig, flushLabel]);

	const handleCustomLabelChange = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			setLocalCustomLabel(e.target.value);
			debouncedUpdateLabel(e.target.value);
		},
		[debouncedUpdateLabel]
	);

	const updateConfig = useCallback(
		(key: string, value: string | number | NonNullable<TriggerNodeData['config']['plugin']>) => {
			const updated = { ...localConfig, [key]: value };
			setLocalConfig(updated);
			debouncedUpdate(updated);
		},
		[localConfig, debouncedUpdate]
	);

	/**
	 * Parse the comma-separated `gh_labels` text box into the string array the
	 * schema stores. Blank input drops the key entirely so the runtime reads it
	 * as "fire on any label" rather than "fire on the empty label".
	 */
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
			if (labels.length === 0) {
				delete next.gh_labels;
			} else {
				next.gh_labels = labels;
			}
			setLocalConfig(next);
			debouncedUpdate(next);
		},
		[localConfig, debouncedUpdate]
	);

	/**
	 * Handle numeric input changes that need to support a blank state. Empty
	 * input drops the key from config (so the runtime falls back to its
	 * default), otherwise stores the parsed integer. Non-numeric junk is
	 * ignored entirely so transient typing states don't clobber the value.
	 * The keys here match TriggerNodeData['config'] entries; the cast keeps
	 * the index signature happy without enumerating each one.
	 */
	const updateNumericConfig = useCallback(
		(key: keyof TriggerNodeData['config'], raw: string, fractional = false) => {
			const next = { ...localConfig } as Record<string, unknown>;
			if (raw === '') {
				delete next[key as string];
			} else {
				const parsed = fractional ? Number.parseFloat(raw) : parseInt(raw, 10);
				if (!Number.isFinite(parsed)) return;
				next[key as string] = parsed;
			}
			const updated = next as TriggerNodeData['config'];
			setLocalConfig(updated);
			debouncedUpdate(updated);
		},
		[localConfig, debouncedUpdate]
	);

	const updateFilter = useCallback(
		(key: string, value: string) => {
			const updated = {
				...localConfig,
				filter: { ...(localConfig.filter ?? {}), [key]: value },
			};
			setLocalConfig(updated);
			debouncedUpdate(updated);
		},
		[localConfig, debouncedUpdate]
	);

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
			setLocalConfig(updated);
			debouncedUpdate(updated);
		},
		[localConfig, debouncedUpdate]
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
			setLocalConfig(updated);
			debouncedUpdate(updated);
		},
		[localConfig, debouncedUpdate]
	);

	// Rendered under the event-specific fields of every trigger that can fire
	// by itself. `cli.trigger` is left out: it only ever fires from a manual
	// run, and a manual run is never gated, so a gate there could not apply.
	// The injection screen joins it only where the event carries text someone
	// else wrote; elsewhere there is nothing for it to score.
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
					value={readCueInjectionScreenSetting(localConfig)}
					onChange={updateInjectionScreen}
				/>
			)}
		</div>
	);

	/** Turn a GitHub trigger's webhook section off, dropping its settings. */
	const clearWebhookConfig = useCallback(() => {
		const next = { ...localConfig };
		delete next.webhook_path;
		delete next.webhook_secret_env;
		delete next.webhook_secret;
		delete next.webhook_signature_header;
		setLocalConfig(next);
		debouncedUpdate(next);
	}, [localConfig, debouncedUpdate]);

	// With no path set, the listener uses the subscription's name. A saved
	// trigger knows it; a new one gets its path written when webhooks are
	// switched on, so what this panel shows is what the listener serves.
	const githubWebhookPath = normalizeWebhookPath(
		localConfig.webhook_path || data.subscriptionName || data.customLabel || data.label || ''
	);

	/** Optional webhook settings shared by the GitHub PR, issue and label triggers. */
	const githubWebhookFields = (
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
				<input
					type="checkbox"
					checked={githubWebhookOpen}
					onChange={(e) => {
						setGithubWebhookOpen(e.target.checked);
						if (!e.target.checked) clearWebhookConfig();
						// Saving the path keeps the choice through a save and reload, and
						// brings in the missing-secret check until one is set.
						else if (!localConfig.webhook_path) {
							updateConfig('webhook_path', githubWebhookPath || 'github');
						}
					}}
					style={{ accentColor: CUE_COLOR }}
				/>
				<span>Also take GitHub webhooks</span>
			</label>
			{githubWebhookOpen && (
				<>
					<label style={themedLabelStyle}>
						URL path
						<input
							type="text"
							value={localConfig.webhook_path ?? ''}
							onChange={(e) => updateConfig('webhook_path', e.target.value)}
							placeholder={githubWebhookPath || 'github'}
							style={themedInputStyle}
						/>
					</label>
					<label style={themedLabelStyle}>
						Secret environment variable
						<input
							type="text"
							value={localConfig.webhook_secret_env ?? ''}
							onChange={(e) => updateConfig('webhook_secret_env', e.target.value)}
							placeholder="GITHUB_WEBHOOK_SECRET"
							style={themedInputStyle}
						/>
					</label>
					{localConfig.webhook_secret && !localConfig.webhook_secret_env && (
						<div
							role="status"
							style={{
								display: 'flex',
								alignItems: 'flex-start',
								gap: 6,
								padding: '6px 8px',
								borderRadius: 6,
								fontSize: 11,
								backgroundColor: `${theme.colors.warning}15`,
								border: `1px solid ${theme.colors.warning}60`,
								color: theme.colors.warning,
							}}
							data-testid="webhook-literal-secret-advisory"
						>
							<ShieldAlert size={13} style={{ flexShrink: 0, marginTop: 1 }} />
							<span>
								Literal secret stored in cue.yaml. Move it to an environment variable above so the
								secret is never committed to git.
							</span>
						</div>
					)}
					<div style={{ color: theme.colors.textDim, fontSize: 12 }}>
						In the repository's webhook settings, point the payload URL at{' '}
						<code>/cue/{githubWebhookPath || 'github'}</code> on Maestro's webhook port (through a
						tunnel or reverse proxy), use <code>application/json</code>, and set the secret to this
						variable's value. Polling keeps running, every {GITHUB_RECONCILE_POLL_PLACEHOLDER}{' '}
						minutes unless set, to catch anything a delivery missed.
					</div>
				</>
			)}
		</>
	);

	const nameField = (
		<label style={themedLabelStyle}>
			Name
			<input
				type="text"
				value={localCustomLabel}
				onChange={handleCustomLabelChange}
				placeholder={data.label}
				style={themedInputStyle}
			/>
		</label>
	);

	switch (data.eventType) {
		case 'time.heartbeat': {
			const intervalVal = localConfig.interval_minutes;
			const isFastHeartbeat = typeof intervalVal === 'number' && intervalVal > 0 && intervalVal < 5;
			const runsPerDay = isFastHeartbeat ? Math.round(1440 / intervalVal) : 0;
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<label style={themedLabelStyle}>
						Run every N minutes
						<input
							type="number"
							min={1}
							value={localConfig.interval_minutes ?? ''}
							onChange={(e) => updateNumericConfig('interval_minutes', e.target.value)}
							placeholder="30"
							style={themedInputStyle}
						/>
					</label>
					{gateField}
					{isFastHeartbeat && (
						<div
							role="status"
							data-testid="heartbeat-guardrail-advisory"
							style={{
								display: 'flex',
								alignItems: 'center',
								justifyContent: 'space-between',
								gap: 8,
								padding: '6px 8px',
								borderRadius: 6,
								fontSize: 11,
								backgroundColor: `${theme.colors.warning}15`,
								border: `1px dashed ${theme.colors.warning}60`,
								color: theme.colors.warning,
							}}
						>
							<span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
								<SlidersHorizontal size={12} />
								Heartbeat of {intervalVal}m runs ~{runsPerDay} times/day (Tier 1 guardrail).
							</span>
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
									flexShrink: 0,
								}}
							>
								Keep 5m
							</button>
						</div>
					)}
				</div>
			);
		}
		case 'time.scheduled':
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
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
								const updated = { ...localConfig, schedule_times: times };
								setLocalConfig(updated);
								debouncedUpdate(updated);
							}}
							placeholder="09:00, 17:00"
							style={themedInputStyle}
						/>
					</label>
					<label style={themedLabelStyle}>
						Days (leave empty for every day)
						<div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
							{['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => {
								const days = localConfig.schedule_days ?? [];
								const isActive = days.includes(day);
								return (
									<button
										key={day}
										type="button"
										onClick={() => {
											const newDays = isActive
												? days.filter((d: string) => d !== day)
												: [...days, day];
											const updated = { ...localConfig, schedule_days: newDays };
											setLocalConfig(updated);
											debouncedUpdate(updated);
										}}
										style={{
											...themedInputStyle,
											width: 'auto',
											padding: '2px 8px',
											cursor: 'pointer',
											fontSize: 11,
											textTransform: 'capitalize',
											backgroundColor: isActive ? theme.colors.accent : theme.colors.bgActivity,
											color: isActive ? theme.colors.accentForeground : theme.colors.textDim,
											border: `1px solid ${isActive ? theme.colors.accent : theme.colors.border}`,
										}}
									>
										{day}
									</button>
								);
							})}
						</div>
					</label>
					{gateField}
				</div>
			);
		case 'file.changed': {
			const trimmedWatch = (localConfig.watch ?? '').trim();
			const isBroadGlob =
				trimmedWatch === '*' ||
				trimmedWatch === '**' ||
				trimmedWatch === '**/*' ||
				trimmedWatch === './*' ||
				trimmedWatch === './**' ||
				trimmedWatch === './**/*';
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<label style={themedLabelStyle}>
						Watch pattern
						<input
							type="text"
							value={localConfig.watch ?? ''}
							onChange={(e) => updateConfig('watch', e.target.value)}
							placeholder="**/*.ts"
							style={themedInputStyle}
						/>
					</label>
					{isBroadGlob && (
						<div
							role="status"
							data-testid="file-watcher-broad-glob-advisory"
							style={{
								display: 'flex',
								alignItems: 'flex-start',
								gap: 6,
								padding: '6px 8px',
								borderRadius: 6,
								fontSize: 11,
								backgroundColor: `${theme.colors.warning}15`,
								border: `1px solid ${theme.colors.warning}60`,
								color: theme.colors.warning,
							}}
						>
							<ShieldAlert size={13} style={{ flexShrink: 0, marginTop: 1 }} />
							<span>
								Broad glob &ldquo;{trimmedWatch}&rdquo; can trigger event storms or self-edit
								feedback loops (Tier 2). Narrow to a specific folder or extension such as{' '}
								<code>src/**/*.ts</code>.
							</span>
						</div>
					)}
					<label htmlFor="cue-change-type-select" style={themedLabelStyle}>
						Change type
						<CueSelect
							id="cue-change-type-select"
							value={(localConfig.filter?.changeType as string) ?? 'any'}
							options={[
								{ value: 'any', label: 'Any' },
								{ value: 'created', label: 'Created' },
								{ value: 'modified', label: 'Modified' },
								{ value: 'deleted', label: 'Deleted' },
							]}
							onChange={(v) => updateFilter('changeType', v)}
							theme={theme}
						/>
					</label>
					{gateField}
				</div>
			);
		}
		case 'agent.completed':
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<div style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
						Source agent is determined by incoming edges. Connect a trigger or agent node to
						configure the source.
					</div>
					{gateField}
				</div>
			);
		case 'github.pull_request':
		case 'github.issue': {
			const retriggerEnabled = localConfig.retrigger_on_comments === true;
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<label style={themedLabelStyle}>
						Repository
						<input
							type="text"
							value={localConfig.repo ?? ''}
							onChange={(e) => updateConfig('repo', e.target.value)}
							placeholder="owner/repo"
							style={themedInputStyle}
						/>
					</label>
					<label style={themedLabelStyle}>
						Poll every N minutes
						<input
							type="number"
							min={1}
							value={localConfig.poll_minutes ?? ''}
							onChange={(e) => updateNumericConfig('poll_minutes', e.target.value)}
							placeholder={
								githubWebhookOpen ? GITHUB_RECONCILE_POLL_PLACEHOLDER : GITHUB_POLL_PLACEHOLDER
							}
							style={themedInputStyle}
						/>
					</label>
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
						<input
							type="checkbox"
							checked={retriggerEnabled}
							onChange={(e) => {
								const next = {
									...localConfig,
									retrigger_on_comments: e.target.checked,
								};
								// Drop max_notifications when the toggle goes off so the
								// YAML stays clean - the cap is meaningless without it.
								if (!e.target.checked) delete next.max_notifications;
								setLocalConfig(next);
								debouncedUpdate(next);
							}}
							style={{ accentColor: CUE_COLOR }}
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
					{gateField}
					{githubWebhookFields}
				</div>
			);
		}
		case 'github.label': {
			const labelTarget = localConfig.gh_label_target ?? 'both';
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<label style={themedLabelStyle}>
						Repository
						<input
							type="text"
							value={localConfig.repo ?? ''}
							onChange={(e) => updateConfig('repo', e.target.value)}
							placeholder="owner/repo"
							style={themedInputStyle}
						/>
					</label>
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
					<label style={themedLabelStyle}>
						Poll every N minutes
						<input
							type="number"
							min={1}
							value={localConfig.poll_minutes ?? ''}
							onChange={(e) => updateNumericConfig('poll_minutes', e.target.value)}
							placeholder={
								githubWebhookOpen ? GITHUB_RECONCILE_POLL_PLACEHOLDER : GITHUB_POLL_PLACEHOLDER
							}
							style={themedInputStyle}
						/>
					</label>
					<div style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
						Fires once per label that lands on a PR or issue, within one poll interval. Labels
						already present when the trigger is first saved do not fire.
					</div>
					{gateField}
					{githubWebhookFields}
				</div>
			);
		}
		case 'task.pending':
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<label style={themedLabelStyle}>
						Scan pattern
						<input
							type="text"
							value={localConfig.watch ?? ''}
							onChange={(e) => updateConfig('watch', e.target.value)}
							placeholder="**/*.md"
							style={themedInputStyle}
						/>
					</label>
					{gateField}
				</div>
			);
		case 'presence.return':
		case 'presence.leave': {
			const isReturn = data.eventType === 'presence.return';
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<label style={themedLabelStyle}>
						{isReturn ? 'Away at least N minutes' : 'Fire after N minutes away'}
						<input
							type="number"
							min={1}
							value={localConfig.away_minutes ?? ''}
							onChange={(e) => updateNumericConfig('away_minutes', e.target.value)}
							placeholder={String(DEFAULT_PRESENCE_AWAY_MINUTES)}
							style={themedInputStyle}
						/>
					</label>
					{isReturn && (
						<label style={themedLabelStyle}>
							Settle for N minutes (blank or 0 = fire immediately)
							<input
								type="number"
								min={0}
								value={localConfig.settle_minutes ?? ''}
								onChange={(e) => updateNumericConfig('settle_minutes', e.target.value, true)}
								placeholder="0"
								style={themedInputStyle}
							/>
						</label>
					)}
					<div style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
						{isReturn
							? 'Fires when you come back to this machine (unlock, or the first keystroke after going idle) from an absence at least this long. A settle window waits that long after you return and drops the event if you lock or leave again first.'
							: 'Fires once you have been away from this machine this long, counted from your last keystroke or mouse move. A sleep that covers that mark cancels the leave; a short sleep before it does not.'}
					</div>
				</div>
			);
		}
		case 'app.startup':
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<div style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
						Fires once when the Maestro application starts. No additional configuration needed.
					</div>
					{gateField}
				</div>
			);
		case 'cli.trigger':
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<div style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
						Triggered manually via{' '}
						<code>maestro-cli cue trigger "{data.customLabel || data.label || 'name'}"</code>.
						Supports an optional <code>--prompt</code> override.
					</div>
				</div>
			);
		case 'plugin.event':
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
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
				</div>
			);
		case 'webhook.received': {
			// The path defaults to a slug of the subscription name, so show the
			// resolved URL rather than an empty placeholder - otherwise the user
			// has no way to know where to point the sending service.
			const resolvedPath = normalizeWebhookPath(
				localConfig.webhook_path || data.customLabel || data.label || ''
			);
			return (
				<div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
					{nameField}
					<label style={themedLabelStyle}>
						URL path
						<input
							type="text"
							value={localConfig.webhook_path ?? ''}
							onChange={(e) => updateConfig('webhook_path', e.target.value)}
							placeholder={resolvedPath || 'my-webhook'}
							style={themedInputStyle}
						/>
					</label>
					<div style={{ color: theme.colors.textDim, fontSize: 12 }}>
						POST to <code>/cue/{resolvedPath || 'my-webhook'}</code> on Maestro's local webhook port
						(default 17997, loopback only). Expose it to an external service with a tunnel or
						reverse proxy.
					</div>
					<label style={themedLabelStyle}>
						Secret environment variable
						<input
							type="text"
							value={localConfig.webhook_secret_env ?? ''}
							onChange={(e) => updateConfig('webhook_secret_env', e.target.value)}
							placeholder="MY_WEBHOOK_SECRET"
							style={themedInputStyle}
						/>
					</label>
					{localConfig.webhook_secret && !localConfig.webhook_secret_env && (
						<div
							role="status"
							style={{
								display: 'flex',
								alignItems: 'flex-start',
								gap: 6,
								padding: '6px 8px',
								borderRadius: 6,
								fontSize: 11,
								backgroundColor: `${theme.colors.warning}15`,
								border: `1px solid ${theme.colors.warning}60`,
								color: theme.colors.warning,
							}}
							data-testid="webhook-literal-secret-advisory"
						>
							<ShieldAlert size={13} style={{ flexShrink: 0, marginTop: 1 }} />
							<span>
								Literal secret stored in cue.yaml. Move it to an environment variable above so the
								secret is never committed to git.
							</span>
						</div>
					)}
					<label style={themedLabelStyle}>
						Signature header (optional)
						<input
							type="text"
							value={localConfig.webhook_signature_header ?? ''}
							onChange={(e) => updateConfig('webhook_signature_header', e.target.value)}
							placeholder="X-Hub-Signature-256"
							style={themedInputStyle}
						/>
					</label>
					<div style={{ color: theme.colors.textDim, fontSize: 12 }}>
						Set this for senders that sign the body (GitHub, GitLab). Leave blank and the sender
						must present the secret via <code>X-Maestro-Cue-Secret</code> or{' '}
						<code>Authorization: Bearer</code>.
					</div>
					{gateField}
				</div>
			);
		}
		default:
			return null;
	}
}

interface MaxNotificationsControlProps {
	entityLabel: 'PR' | 'issue';
	/** Current `max_notifications` value from the trigger config.
	 *  - `undefined` → user hasn't set a value; default of 10 applies at runtime.
	 *  - `0`         → infinite sentinel.
	 *  - positive    → explicit cap. */
	stored: number | undefined;
	theme: Theme;
	onChange: (value: number) => void;
	labelStyle: React.CSSProperties;
}

/**
 * Slider + "Infinite" checkbox for the per-item re-trigger cap.
 *
 * Mounted with `key={node.id}` so the local `lastFinite` memory resets when
 * the user switches to a different trigger node, preventing one trigger's
 * prior slider position from leaking into another.
 *
 * Values from YAML that fall outside [1, 25] (e.g. hand-edited `100`) display
 * clamped on the slider track but are preserved in the count label until the
 * user drags - at which point the slider value wins.
 */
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
	// `lastFinite` remembers the slider position so unchecking Infinite
	// restores it instead of always snapping back to the default.
	const [lastFinite, setLastFinite] = useState(initialFinite);
	const sliderValue = isInfinite
		? lastFinite
		: clampSliderValue(stored ?? DEFAULT_MAX_NOTIFICATIONS);
	// Display the raw stored value when it sits outside the slider's range so
	// legacy hand-edited YAML doesn't appear to silently truncate.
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
				<input
					type="checkbox"
					checked={isInfinite}
					onChange={(e) => onChange(e.target.checked ? UNLIMITED_NOTIFICATIONS : lastFinite)}
					style={{ accentColor: CUE_COLOR }}
				/>
				<span>Infinite</span>
			</label>
			{isInfinite && (
				<div
					role="alert"
					data-testid="infinite-retrigger-warning"
					style={{
						marginTop: 6,
						padding: '6px 8px',
						borderRadius: 6,
						fontSize: 11,
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'space-between',
						gap: 8,
						backgroundColor: `${theme.colors.warning}15`,
						border: `1px solid ${theme.colors.warning}60`,
						color: theme.colors.warning,
					}}
				>
					<span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
						<ShieldAlert size={13} style={{ flexShrink: 0 }} />
						<span>
							<strong>HIGH RISK:</strong> Infinite re-triggers per {entityLabel} can cause runaway
							loops and unbounded token spend (requires Tier 2 consent).
						</span>
					</span>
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
							flexShrink: 0,
						}}
						data-testid="infinite-retrigger-safe-cap-btn"
					>
						Set Safe Cap ({DEFAULT_MAX_NOTIFICATIONS})
					</button>
				</div>
			)}
		</div>
	);
}

function clampSliderValue(n: number): number {
	if (n < MAX_NOTIFICATIONS_SLIDER_MIN) return MAX_NOTIFICATIONS_SLIDER_MIN;
	if (n > MAX_NOTIFICATIONS_SLIDER_MAX) return MAX_NOTIFICATIONS_SLIDER_MAX;
	return n;
}
