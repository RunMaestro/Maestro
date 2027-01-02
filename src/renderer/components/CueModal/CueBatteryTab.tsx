/**
 * CueBatteryTab - what every subscription does while this computer runs on
 * battery, and why. Readable while plugged in and while Save battery is off, so
 * the user can check the list before relying on the setting, and change a
 * subscription's own choice in place.
 *
 * The rows and every reason come from `src/shared/cue/battery-list.ts`; the CLI
 * half is `maestro-cli cue battery`.
 */

import { useCallback, useMemo, useState } from 'react';
import { AlertTriangle, BatteryCharging } from 'lucide-react';
import type { Theme } from '../../types';
import { CUE_EVENT_LABELS } from '../../../shared/cue/cue-summary';
import { describeCueBatteryWaiting, type CueOnBattery } from '../../../shared/cue/battery-hold';
import {
	CUE_BATTERY_LIST_DAYS,
	CUE_BATTERY_VIEWS,
	describeCueBatteryList,
	filterCueBatteryRows,
	groupCueBatteryRows,
	type CueBatteryListRow,
	type CueBatteryView,
} from '../../../shared/cue/battery-list';
import { formatDurationCompact } from '../../../shared/duration';
import { formatCount, formatCountNoun, formatNameList } from '../../../shared/formatters';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { useCueLiveRead } from '../../hooks/cue/useCueLiveRead';
import { cueService } from '../../services/cue';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { CueOnBatterySelect } from '../CuePipelineEditor/panels/CueOnBatteryField';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { CueErrorBanner } from './CueErrorBanner';

const VIEW_LABELS: Record<CueBatteryView, string> = {
	waits: 'Waits',
	runs: 'Keeps running',
	'starts-agents': 'Still starts agents',
	all: 'All',
};

const VIEW_HINTS: Partial<Record<CueBatteryView, string>> = {
	'starts-agents':
		'Commands that keep running on battery and start agent work that keeps running too. Set them to wait to stop that.',
};

const EMPTY_TEXT: Record<CueBatteryView, string> = {
	waits: 'No subscription waits for power.',
	runs: 'Every subscription waits for power.',
	'starts-agents': 'No command that keeps running is known to start an agent.',
	all: 'No Cue subscriptions are switched on.',
};

const ACTION_LABELS: Record<CueBatteryListRow['action'], string> = {
	prompt: 'Agent prompt',
	autorun: 'Auto Run',
	command: 'Command',
	notify: 'Notice',
};

const readBatteryList = () => cueService.getBatteryList();

export interface CueBatteryTabProps {
	theme: Theme;
	/** A cue.yaml changed: the other tabs re-read it. */
	onChanged: () => void;
}

export function CueBatteryTab({ theme, onChanged }: CueBatteryTabProps) {
	const saveBattery = useSettingsStore((s) => s.cueSaveBattery);
	const setSaveBattery = useSettingsStore((s) => s.setCueSaveBattery);
	const { data, error, refresh } = useCueLiveRead(
		readBatteryList,
		true,
		'Failed to load the battery list'
	);
	const [view, setView] = useState<CueBatteryView>('waits');
	const [savingId, setSavingId] = useState<string | null>(null);
	const [writeError, setWriteError] = useState<string | null>(null);

	// The toggle above answers at once; the engine reads the setting after it is saved.
	const list = useMemo(() => (data ? { ...data, saveBattery } : null), [data, saveBattery]);
	const groups = useMemo(
		() => (list ? groupCueBatteryRows(filterCueBatteryRows(list.rows, view)) : []),
		[list, view]
	);
	const viewOptions = useMemo(
		() =>
			CUE_BATTERY_VIEWS.map((value) => ({
				value,
				label: list
					? `${VIEW_LABELS[value]} ${formatCount(filterCueBatteryRows(list.rows, value).length)}`
					: VIEW_LABELS[value],
				title: VIEW_HINTS[value],
			})),
		[list]
	);

	const handleChange = useCallback(
		async (row: CueBatteryListRow, next: CueOnBattery | null) => {
			setSavingId(row.subscriptionId);
			setWriteError(null);
			try {
				const result = await cueService.setSubscriptionOnBattery(row.subscriptionId, next);
				if (!result.ok) {
					setWriteError(`"${row.name}" was not changed. ${result.error}`);
					return;
				}
				// One trigger can carry several subscriptions, and they change together.
				if (result.updated.length > 1) {
					notifyCenterFlash({ message: `Changed ${formatNameList(result.updated)}` });
				}
				await refresh();
				onChanged();
			} catch (caught) {
				setWriteError(`"${row.name}" was not changed. ${ipcErrorMessage(caught)}`);
			} finally {
				setSavingId(null);
			}
		},
		[onChanged, refresh]
	);

	return (
		<div className="flex-1 min-h-0 flex flex-col select-none" data-testid="cue-battery-tab">
			<div
				className="shrink-0 px-5 py-4 space-y-3 border-b"
				style={{ borderColor: theme.colors.border }}
			>
				<div className="flex items-start justify-between gap-6">
					<div className="min-w-0">
						<div
							className="flex items-center gap-2 text-sm font-semibold"
							style={{ color: theme.colors.textMain }}
						>
							<BatteryCharging className="w-4 h-4" aria-hidden />
							Save battery
						</div>
						<p className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
							{list ? describeCueBatteryList(list) : 'Loading...'}
						</p>
					</div>
					<ToggleSwitch
						checked={saveBattery}
						onChange={setSaveBattery}
						theme={theme}
						ariaLabel="Save battery"
					/>
				</div>
				<div className="flex">
					<SegmentedControl
						value={view}
						onChange={setView}
						options={viewOptions}
						theme={theme}
						ariaLabel="Which subscriptions to show"
						testId="cue-battery-view"
					/>
				</div>
			</div>

			<div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5">
				{(error || writeError) && (
					<CueErrorBanner
						theme={theme}
						message={writeError ?? error ?? ''}
						onRetry={() => {
							setWriteError(null);
							void refresh();
						}}
					/>
				)}
				{list && groups.length === 0 && (
					<div className="text-center py-12 text-sm" style={{ color: theme.colors.textDim }}>
						{EMPTY_TEXT[view]}
					</div>
				)}
				{groups.map((pipeline) => (
					<section key={pipeline.pipelineName} aria-label={pipeline.pipelineName}>
						<h3
							className="text-sm font-semibold truncate"
							style={{ color: theme.colors.textMain }}
							title={pipeline.pipelineName}
						>
							{pipeline.pipelineName}
						</h3>
						{pipeline.agents.map((agent) => (
							<div key={agent.sessionId} className="mt-2">
								<div className="text-xs mb-1 truncate" style={{ color: theme.colors.textDim }}>
									{agent.sessionName}
								</div>
								<div
									className="rounded-lg border divide-y"
									style={{ borderColor: theme.colors.border }}
								>
									{agent.rows.map((row) => (
										<BatteryRow
											key={row.subscriptionId}
											row={row}
											theme={theme}
											saving={savingId === row.subscriptionId}
											disabled={savingId !== null}
											onChange={handleChange}
										/>
									))}
								</div>
							</div>
						))}
					</section>
				))}
			</div>
		</div>
	);
}

function BatteryRow({
	row,
	theme,
	saving,
	disabled,
	onChange,
}: {
	row: CueBatteryListRow;
	theme: Theme;
	saving: boolean;
	disabled: boolean;
	onChange: (row: CueBatteryListRow, next: CueOnBattery | null) => void;
}) {
	return (
		<div
			className="grid items-center gap-4 px-3 py-2.5 text-xs"
			style={{
				gridTemplateColumns: 'minmax(0, 1.3fr) 96px minmax(0, 1.5fr) 120px 148px',
				borderColor: theme.colors.border,
				opacity: saving ? 0.6 : 1,
			}}
			data-testid="cue-battery-row"
		>
			<div className="min-w-0">
				<div className="truncate text-sm" style={{ color: theme.colors.textMain }} title={row.name}>
					{row.name}
				</div>
				<div className="truncate" style={{ color: theme.colors.textDim }}>
					{CUE_EVENT_LABELS[row.eventType] ?? row.eventType} · {ACTION_LABELS[row.action]}
				</div>
			</div>
			<span
				className="whitespace-nowrap font-medium"
				style={{ color: row.waits ? theme.colors.warning : theme.colors.textDim }}
			>
				{row.waits ? 'Waits' : 'Keeps running'}
			</span>
			<div className="min-w-0" style={{ color: theme.colors.textDim }}>
				<div>{row.reason}</div>
				{row.startsAgents && (
					<div
						className="flex items-start gap-1 mt-0.5"
						style={{ color: theme.colors.warning }}
						data-testid="cue-battery-starts-agents"
					>
						<AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" aria-hidden />
						<span>{row.startsAgents}</span>
					</div>
				)}
				{row.waiting && (
					<div className="mt-0.5" style={{ color: theme.colors.accent }}>
						{describeCueBatteryWaiting(row.waiting)}
					</div>
				)}
			</div>
			<div
				className="text-right whitespace-nowrap"
				style={{ color: theme.colors.textDim }}
				title={`Over the last ${CUE_BATTERY_LIST_DAYS} days`}
			>
				<div style={{ color: theme.colors.textMain }}>
					{row.runs > 0 ? formatDurationCompact(row.runtimeMs) : 'No runs'}
				</div>
				<div>
					{row.runs > 0 ? `${formatCountNoun(row.runs, 'run')}, ` : ''}
					{CUE_BATTERY_LIST_DAYS} days
				</div>
			</div>
			{row.canWait ? (
				<CueOnBatterySelect
					theme={theme}
					value={row.onBattery}
					onChange={(next) => onChange(row, next)}
					compact
					disabled={disabled}
					aria-label={`On battery: ${row.name}`}
				/>
			) : (
				<span className="text-right" style={{ color: theme.colors.textDim }}>
					No choice here
				</span>
			)}
		</div>
	);
}
