/**
 * CrewSettingsSection - Settings body for Maestro Crew inside Settings -> Plugins (EncoreTab).
 *
 * Every control is wrapped in a `data-setting-id` matching `searchableSettingsEncore.ts`
 * so `searchableSettings.test.ts` registry/DOM parity passes 1:1.
 *
 * Embeds `CrewSetupCard` at the top so enabling Maestro Crew immediately shows read-only
 * readiness status and One-Click Install without silently mutating the user's machine.
 */

import { useCallback, useEffect, useState } from 'react';
import {
	CheckCircle2,
	Compass,
	FolderLock,
	ShieldAlert,
	ShieldCheck,
	Sparkles,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { CrewBanterLevel, CrewWorkspaceScope } from '../../../shared/crew/types';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { Spinner } from '../ui/Spinner';
import { useSettingsStore } from '../../stores/settingsStore';
import { getModalActions } from '../../stores/modalStore';
import { useCrewStore } from '../../stores/crewStore';
import { launchFromSettings } from '../../utils/launchFromSettings';
import { CrewSetupCard } from '../Crew/CrewSetupCard';
import { CrewPostureControls } from '../Crew/CrewPostureControls';
import { getCrewSemanticColor, sanitizeBoardDisplayText } from '../Crew/crewTheme';

export interface CrewSettingsSectionProps {
	theme: Theme;
	isOpen?: boolean;
}

export function CrewSettingsSection({ theme, isOpen = true }: CrewSettingsSectionProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);

	const settings = useCrewStore((s) => s.settings);
	const loadSettings = useCrewStore((s) => s.loadSettings);
	const updateSettings = useCrewStore((s) => s.updateSettings);
	const posture = useCrewStore((s) => s.posture);
	const postureSaving = useCrewStore((s) => s.postureSaving);
	const postureError = useCrewStore((s) => s.postureError);
	const loadPosture = useCrewStore((s) => s.loadPosture);
	const setPosture = useCrewStore((s) => s.setPosture);
	const chaosDrillReport = useCrewStore((s) => s.chaosDrillReport);
	const runChaosDrill = useCrewStore((s) => s.runChaosDrill);

	const [runningDrill, setRunningDrill] = useState(false);

	useEffect(() => {
		if (!isOpen) return;
		void loadSettings();
		void loadPosture();
	}, [isOpen, loadSettings, loadPosture]);

	const handleRunChaosDrill = useCallback(async () => {
		if (runningDrill) return;
		setRunningDrill(true);
		try {
			await runChaosDrill();
		} finally {
			setRunningDrill(false);
		}
	}, [runningDrill, runChaosDrill]);

	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);

	return (
		<div data-setting-id="encore-crew" className="space-y-4 pt-3">
			<div className="flex items-center justify-between gap-2">
				<div className="text-xs" style={{ color: theme.colors.textDim }}>
					Open Crew HQ to view Live Stage UML diagrams, Team Roster dossiers, and Watercooler
					controls.
				</div>
				<button
					type="button"
					onClick={() => launchFromSettings(() => getModalActions().setCrewHqOpen(true))}
					className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium shrink-0"
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
					data-testid="crew-settings-open-hq-btn"
				>
					<Compass className="w-3.5 h-3.5" aria-hidden="true" />
					Open Crew HQ
				</button>
			</div>

			{/* Setup & One-Click Install + Read-only config dir override */}
			<div data-setting-id="encore-crew-setup" className="space-y-3">
				<CrewSetupCard theme={theme} />

				<div
					className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded border text-xs"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
					}}
				>
					<div className="flex items-center gap-2 min-w-0">
						<FolderLock
							className="w-3.5 h-3.5 shrink-0"
							style={{ color: theme.colors.textDim }}
							aria-hidden="true"
						/>
						<div>
							<div className="font-medium" style={{ color: theme.colors.textMain }}>
								Crew Config Directory (read-only)
							</div>
							<div className="text-2xs font-mono" style={{ color: theme.colors.textDim }}>
								{settings?.configDirOverride
									? sanitizeBoardDisplayText(settings.configDirOverride)
									: '$CREW_CONFIG_DIR / ~/.crew (default)'}
							</div>
						</div>
					</div>
					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						Read-only WAL access
					</span>
				</div>
			</div>

			{/* Editable Rigor & Autonomy Posture Controls */}
			<div data-setting-id="encore-crew-posture">
				<CrewPostureControls
					theme={theme}
					colorBlindMode={colorBlindMode}
					posture={posture}
					saving={postureSaving}
					error={postureError}
					variant="panel"
					onUpdatePosture={setPosture}
				/>
			</div>

			{/* Default Workspace Scope */}
			<div
				data-setting-id="encore-crew-workspace-scope"
				className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 rounded border"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
			>
				<div className="min-w-0 flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Default Workspace Scope
					</div>
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Scope Crew Stage and Dossiers to the active workspace by default, or opt into
						cross-workspace rollups.
					</div>
				</div>
				<SegmentedControl<CrewWorkspaceScope>
					value={settings?.workspaceScope ?? 'current'}
					onChange={(workspaceScope) => void updateSettings({ workspaceScope })}
					theme={theme}
					ariaLabel="Default Crew workspace scope"
					testId="crew-settings-workspace-scope"
					options={[
						{ value: 'current', label: 'Current Workspace', shortLabel: 'Current' },
						{ value: 'all', label: 'All Workspaces', shortLabel: 'All' },
					]}
				/>
			</div>

			{/* Banter Level */}
			<div
				data-setting-id="encore-crew-banter-level"
				className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 rounded border"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
			>
				<div className="min-w-0 flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Watercooler Banter Level
					</div>
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Controls optional $0 telemetry banter (Desk Pokes, Diff Roasts, Mock PIP Cards).
						Strictly isolated from Verified Value (Non-VV).
					</div>
				</div>
				<SegmentedControl<CrewBanterLevel>
					value={settings?.defaultBanterLevel ?? 'playful'}
					onChange={(defaultBanterLevel) => void updateSettings({ defaultBanterLevel })}
					theme={theme}
					ariaLabel="Crew Banter Level"
					testId="crew-settings-banter-level"
					options={[
						{ value: 'off', label: 'Off' },
						{ value: 'playful', label: 'Playful' },
						{ value: 'unhinged-lite', label: 'Unhinged-Lite' },
					]}
				/>
			</div>

			{/* Opt-in AI Spotlight & Banter Polish */}
			<div
				data-setting-id="encore-crew-ai-polish"
				className="flex items-center justify-between gap-3 px-3 py-2.5 rounded border"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
			>
				<div className="min-w-0 flex-1">
					<div
						className="text-sm font-medium flex items-center gap-1.5"
						style={{ color: theme.colors.textMain }}
					>
						<Sparkles
							className="w-3.5 h-3.5"
							style={{ color: theme.colors.accent }}
							aria-hidden="true"
						/>
						Opt-in AI Spotlight &amp; Banter Polish
					</div>
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Off by default ($0 local deterministic templates). When enabled, user-triggered Polish
						Summary calls run zero-tool, hash-cached synthesis in an isolated temp directory.
					</div>
				</div>
				<ToggleSwitch
					checked={settings?.spotlightAiPolishEnabled ?? false}
					onChange={(spotlightAiPolishEnabled) => void updateSettings({ spotlightAiPolishEnabled })}
					theme={theme}
					ariaLabel="Enable opt-in AI spotlight and banter polish"
				/>
			</div>

			{/* Ambient Status-Bar Ticker Toggle */}
			<div
				data-setting-id="encore-crew-status-bar"
				className="flex items-center justify-between gap-3 px-3 py-2.5 rounded border"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
			>
				<div className="min-w-0 flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Ambient Crew Footer Trigger
					</div>
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Show a compact live-status Crew pill in the Left Bar footer when Crew FlashMobs are
						active.
					</div>
				</div>
				<ToggleSwitch
					checked={settings?.showLiveStatusBarChip ?? true}
					onChange={(showLiveStatusBarChip) => void updateSettings({ showLiveStatusBarChip })}
					theme={theme}
					ariaLabel="Show ambient Crew footer trigger"
				/>
			</div>

			{/* Chaos Drill Security Self-Test */}
			<div
				data-setting-id="encore-crew-chaos-drill"
				className="rounded border p-3 space-y-2.5"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="min-w-0 flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Chaos Drill Security Self-Test
						</div>
						<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Verifies EdgeLord Floors #1-#5 in an ephemeral sandbox (read-only WAL, symlink
							rejection, DLP redaction, INV-CREW-FUN-01 firewall, and graph caps).
						</div>
					</div>
					<button
						type="button"
						onClick={() => void handleRunChaosDrill()}
						disabled={runningDrill}
						className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border text-xs font-medium disabled:opacity-50"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="crew-settings-chaos-drill-btn"
					>
						{runningDrill ? (
							<Spinner size={12} color={theme.colors.accent} />
						) : (
							<ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
						)}
						Run Chaos Drill
					</button>
				</div>

				{chaosDrillReport && (
					<div
						className="rounded border p-2.5 space-y-1.5 text-xs"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: chaosDrillReport.passed ? successColor : errorColor,
						}}
						data-testid="crew-settings-chaos-receipt"
					>
						<div className="flex items-center justify-between gap-2">
							<span
								className="inline-flex items-center gap-1.5 font-bold"
								style={{ color: chaosDrillReport.passed ? successColor : errorColor }}
							>
								{chaosDrillReport.passed ? (
									<CheckCircle2 className="w-4 h-4" aria-hidden="true" />
								) : (
									<ShieldAlert className="w-4 h-4" aria-hidden="true" />
								)}
								{chaosDrillReport.passed ? 'BULLETPROOF' : 'FAULT'}
							</span>
							<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
								{chaosDrillReport.checks.filter((c) => c.passed).length}/
								{chaosDrillReport.checks.length} checks · {chaosDrillReport.durationMs}ms
							</span>
						</div>
						<p className="text-2xs" style={{ color: theme.colors.textDim }}>
							{sanitizeBoardDisplayText(chaosDrillReport.summary)}
						</p>
					</div>
				)}
			</div>
		</div>
	);
}
