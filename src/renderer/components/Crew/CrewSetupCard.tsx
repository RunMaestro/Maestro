/**
 * CrewSetupCard - Shared Enablement Readiness & One-Click Install UI (board.md Post #19).
 *
 * Mounted in BOTH:
 * 1. `CrewSettingsSection.tsx` (immediately visible when toggling Maestro Crew ON in Settings -> Plugins)
 * 2. `CrewModal.tsx` as a collapsible top banner whenever `setupReadiness.ready !== true`
 *
 * Invariants:
 * - Automatically probes `getSetupStatus()` on mount (fast, zero-network, read-only; NEVER silently installs).
 * - Explicitly lists every missing component (`cli`, `repo`, `persona`, `harness`, `antigravity_drift`, `doctor`).
 * - Primary "One-Click Install" (or "Install Missing Components") + expandable Customize & Preview (`--dry-run`) drawer.
 * - Live phase progress bar (`Checking -> Downloading -> Installing Personas -> Configuring Harnesses -> Validating`),
 *   bounded scrollable log drawer, and Cancel button (`AbortController`).
 * - Collapses into compact green "Crew Ready" receipt when ready with Re-validate & Update Crew actions.
 * - Plain-English error banner + recovery hints + Retry button on failure.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
	AlertTriangle,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Download,
	Eye,
	RefreshCw,
	ShieldCheck,
	SlidersHorizontal,
	Square,
	Terminal,
} from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewAntigravityMode,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupPhase,
	CrewSetupPreset,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
} from '../../../shared/crew/types';
import type { CrewSetupUpdateOptions } from '../../../shared/crew/ipc';
import {
	CREW_BUILTIN_PERSONA_CATALOG,
	CREW_FOUNDING_FIVE_IDS,
	CREW_PUBLIC_PERSONA_IDS,
	CREW_SETUP_PRESETS,
	CREW_SUPPORTED_HARNESSES,
} from '../../../shared/crew/constants';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Spinner } from '../ui/Spinner';
import { useSettingsStore } from '../../stores/settingsStore';
import { useCrewStore } from '../../stores/crewStore';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import { Checkbox } from '../ui/Checkbox';

const CREW_SETUP_PRESET_LABELS: Record<CrewSetupPreset, { label: string; shortLabel?: string }> = {
	all: { label: 'All 15 Personas (Default)', shortLabel: 'All 15' },
	'founding-5': { label: 'Founding 5', shortLabel: 'Founding 5' },
	executive: { label: 'Executive', shortLabel: 'Exec' },
	build: { label: 'Build', shortLabel: 'Build' },
	ops: { label: 'Ops', shortLabel: 'Ops' },
	growth: { label: 'Growth', shortLabel: 'Growth' },
	custom: { label: 'Custom', shortLabel: 'Custom' },
};

const PHASE_STEPS: ReadonlyArray<{ phase: CrewSetupPhase; label: string }> = [
	{ phase: 'checking', label: 'Checking' },
	{ phase: 'downloading', label: 'Downloading CrewFlashMob' },
	{ phase: 'installing_personas', label: 'Installing Personas' },
	{ phase: 'configuring_harnesses', label: 'Configuring Harnesses' },
	{ phase: 'validating', label: 'Validating' },
];

const NAMED_PRESET_PERSONAS: ReadonlyArray<{
	preset: Exclude<CrewSetupPreset, 'all' | 'custom'>;
	ids: readonly string[];
}> = [
	{ preset: 'founding-5', ids: CREW_FOUNDING_FIVE_IDS },
	{
		preset: 'executive',
		ids: CREW_BUILTIN_PERSONA_CATALOG.filter((p) => p.squad === 'governance').map((p) => p.id),
	},
	{
		preset: 'build',
		ids: CREW_BUILTIN_PERSONA_CATALOG.filter((p) => p.squad === 'build').map((p) => p.id),
	},
	{
		preset: 'ops',
		ids: CREW_BUILTIN_PERSONA_CATALOG.filter((p) => p.squad === 'ops').map((p) => p.id),
	},
	{
		preset: 'growth',
		ids: CREW_BUILTIN_PERSONA_CATALOG.filter((p) => p.squad === 'growth').map((p) => p.id),
	},
];

const DEFAULT_CUSTOM_PERSONAS: readonly string[] = CREW_BUILTIN_PERSONA_CATALOG.slice(0, 5).map(
	(p) => p.id
);

function inferInstalledPresetTarget(readiness: CrewSetupReadiness | null | undefined): {
	preset: CrewSetupPreset;
	personas: string[];
} {
	if (!readiness) {
		return { preset: 'all', personas: [...DEFAULT_CUSTOM_PERSONAS] };
	}
	const installed = Array.from(
		new Set(readiness.installedPersonaIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
	);
	const expectedIds = Array.from(
		new Set(
			(readiness.expectedPersonaIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean)
		)
	);
	const isRepairingExistingInstall =
		readiness.repoInstalled || readiness.cliInstalled || installed.length > 0;

	// Prefer explicit savedPreset / expectedPersonaIds when repairing a partial install so
	// "Install Missing Components" preserves the user's saved persona target (I11).
	if (readiness.savedPreset && isRepairingExistingInstall) {
		if (readiness.savedPreset === 'custom') {
			return {
				preset: 'custom',
				personas:
					expectedIds.length > 0
						? expectedIds
						: installed.length > 0
							? installed
							: [...DEFAULT_CUSTOM_PERSONAS],
			};
		}
		const named = NAMED_PRESET_PERSONAS.find((c) => c.preset === readiness.savedPreset);
		return {
			preset: readiness.savedPreset,
			personas:
				expectedIds.length > 0
					? expectedIds
					: named
						? [...named.ids]
						: [...DEFAULT_CUSTOM_PERSONAS],
		};
	}

	if (expectedIds.length > 0 && isRepairingExistingInstall) {
		if (expectedIds.length >= CREW_PUBLIC_PERSONA_IDS.length) {
			return { preset: 'all', personas: [...DEFAULT_CUSTOM_PERSONAS] };
		}
		const expectedSet = new Set(expectedIds);
		for (const candidate of NAMED_PRESET_PERSONAS) {
			if (
				expectedIds.length === candidate.ids.length &&
				candidate.ids.every((id) => expectedSet.has(id))
			) {
				return { preset: candidate.preset, personas: [...candidate.ids] };
			}
		}
		return { preset: 'custom', personas: expectedIds };
	}

	const expectedCount = readiness.expectedPersonaCount;

	if (installed.length === 0) {
		if (
			(readiness.repoInstalled || readiness.cliInstalled) &&
			expectedCount === CREW_FOUNDING_FIVE_IDS.length
		) {
			return { preset: 'founding-5', personas: [...CREW_FOUNDING_FIVE_IDS] };
		}
		return { preset: 'all', personas: [...DEFAULT_CUSTOM_PERSONAS] };
	}

	if (expectedCount >= CREW_PUBLIC_PERSONA_IDS.length) {
		return { preset: 'all', personas: [...DEFAULT_CUSTOM_PERSONAS] };
	}

	// Exact match against named presets first, then subset match with matching expected count.
	for (const candidate of NAMED_PRESET_PERSONAS) {
		if (expectedCount !== candidate.ids.length) continue;
		const candidateSet = new Set(candidate.ids);
		if (
			installed.length === candidate.ids.length &&
			installed.every((id) => candidateSet.has(id))
		) {
			return { preset: candidate.preset, personas: [...candidate.ids] };
		}
	}
	for (const candidate of NAMED_PRESET_PERSONAS) {
		if (expectedCount !== candidate.ids.length) continue;
		const candidateSet = new Set(candidate.ids);
		if (installed.every((id) => candidateSet.has(id))) {
			return { preset: candidate.preset, personas: [...candidate.ids] };
		}
	}

	if (expectedCount > 0 && expectedCount < CREW_PUBLIC_PERSONA_IDS.length) {
		if (installed.length === expectedCount) {
			return { preset: 'custom', personas: installed };
		}
	}

	return { preset: 'all', personas: [...DEFAULT_CUSTOM_PERSONAS] };
}

export interface CrewSetupCardProps {
	theme: Theme;
	/** Compact banner presentation when mounted at the top of CrewModal. */
	compactBanner?: boolean;
	/** Optional overrides for isolated unit testing without IPC. */
	readinessOverride?: CrewSetupReadiness | null;
	progressOverride?: CrewSetupProgressEvent | null;
	validationOverride?: CrewSetupValidationReceipt | null;
	planOverride?: CrewSetupInstallPlan | null;
	installingOverride?: boolean;
	loadingOverride?: boolean;
	errorOverride?: string | null;
	onProbeStatus?: () => Promise<CrewSetupReadiness | null> | void;
	onPreview?: (
		opts: Partial<CrewSetupInstallOptions>
	) => Promise<CrewSetupInstallPlan | null> | void;
	onInstall?: (
		opts: Partial<CrewSetupInstallOptions>
	) => Promise<CrewSetupValidationReceipt | null> | void;
	onUpdate?: (opts?: CrewSetupUpdateOptions) => Promise<CrewSetupValidationReceipt | null> | void;
	onValidate?: () => Promise<CrewSetupValidationReceipt | null> | void;
	onCancel?: () => Promise<boolean> | void;
}

export function CrewSetupCard({
	theme,
	compactBanner = false,
	readinessOverride,
	progressOverride,
	validationOverride,
	planOverride,
	installingOverride,
	loadingOverride,
	errorOverride,
	onProbeStatus,
	onPreview,
	onInstall,
	onUpdate,
	onValidate,
	onCancel,
}: CrewSetupCardProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);

	const storeReadiness = useCrewStore((s) => s.setupReadiness);
	const storeProgress = useCrewStore((s) => s.setupProgress);
	const storeValidation = useCrewStore((s) => s.setupValidation);
	const storePlan = useCrewStore((s) => s.setupPlan);
	const storeInstalling = useCrewStore((s) => s.setupInstalling);
	const storeLoading = useCrewStore((s) => s.setupLoading);
	const storeError = useCrewStore((s) => s.setupError);
	const storeLastOperation = useCrewStore((s) => s.setupLastOperation);
	const storeLastUpdateOpts = useCrewStore((s) => s.setupLastUpdateOpts);
	const storeBannerDismissed = useCrewStore((s) => s.setupBannerDismissed);
	const setStoreBannerDismissed = useCrewStore((s) => s.setSetupBannerDismissed);
	const storeLoadStatus = useCrewStore((s) => s.loadSetupStatus);
	const storePreview = useCrewStore((s) => s.previewSetupInstall);
	const storeInstall = useCrewStore((s) => s.installCrew);
	const storeUpdate = useCrewStore((s) => s.updateCrew);
	const storeValidate = useCrewStore((s) => s.validateCrewSetup);
	const storeCancel = useCrewStore((s) => s.cancelSetupInstall);

	const readiness = readinessOverride !== undefined ? readinessOverride : storeReadiness;
	const progress = progressOverride !== undefined ? progressOverride : storeProgress;
	const validation = validationOverride !== undefined ? validationOverride : storeValidation;
	const plan = planOverride !== undefined ? planOverride : storePlan;
	const installing = installingOverride !== undefined ? installingOverride : storeInstalling;
	const loading = loadingOverride !== undefined ? loadingOverride : storeLoading;
	const error = errorOverride !== undefined ? errorOverride : storeError;

	const [customizeOpen, setCustomizeOpen] = useState(false);
	const [logOpen, setLogOpen] = useState(false);
	const [preset, setPreset] = useState<CrewSetupPreset>('all');
	const [presetTouched, setPresetTouched] = useState(false);
	const [customPersonas, setCustomPersonas] = useState<string[]>(() => [
		...DEFAULT_CUSTOM_PERSONAS,
	]);
	const [customPersonasTouched, setCustomPersonasTouched] = useState(false);
	const [selectedHarnesses, setSelectedHarnesses] = useState<string[] | null>(null);
	const [antigravityMode, setAntigravityMode] = useState<CrewAntigravityMode>('skills');
	const [antigravityModeTouched, setAntigravityModeTouched] = useState(false);
	const [lastAttemptedAction, setLastAttemptedAction] = useState<'install' | 'update' | null>(null);
	const [lastUpdateOpts, setLastUpdateOpts] = useState<CrewSetupUpdateOptions | null>(null);

	const inferredTarget = useMemo(() => inferInstalledPresetTarget(readiness), [readiness]);
	const effectivePreset = presetTouched ? preset : inferredTarget.preset;
	const effectiveCustomPersonas = customPersonasTouched ? customPersonas : inferredTarget.personas;

	// Auto-probe read-only readiness on mount (never silently installs).
	useEffect(() => {
		if (readinessOverride !== undefined) return;
		if (onProbeStatus) {
			void onProbeStatus();
		} else {
			void storeLoadStatus();
		}
	}, [readinessOverride, onProbeStatus, storeLoadStatus]);

	// Pre-check detected Maestro harnesses once readiness arrives.
	const effectiveHarnesses = useMemo(() => {
		if (selectedHarnesses !== null) return selectedHarnesses;
		const detected = readiness?.harnesses.filter((h) => h.detected).map((h) => h.harnessId) ?? [];
		return detected.length > 0 ? detected : ['claude', 'codex', 'antigravity'];
	}, [selectedHarnesses, readiness]);

	// Preserve installed harness and Antigravity mode configuration when running Update Crew
	// from the ready receipt (unless the user explicitly edited those options).
	const updateHarnesses = useMemo(() => {
		if (selectedHarnesses !== null) return selectedHarnesses;
		const synced =
			readiness?.harnesses.filter((h) => h.detected && h.synced).map((h) => h.harnessId) ?? [];
		return synced.length > 0 ? synced : effectiveHarnesses;
	}, [selectedHarnesses, readiness, effectiveHarnesses]);

	const updateAntigravityMode: CrewAntigravityMode = useMemo(() => {
		if (antigravityModeTouched) return antigravityMode;
		const installedMode = readiness?.harnesses.find(
			(h) => h.harnessId === 'antigravity' && h.detected
		)?.mode;
		return installedMode ?? antigravityMode;
	}, [antigravityModeTouched, antigravityMode, readiness]);

	const hasSelectedHarnesses = effectiveHarnesses.length > 0;
	const hasValidCustomPersonas = effectivePreset !== 'custom' || effectiveCustomPersonas.length > 0;
	const canSubmitInstall = hasSelectedHarnesses && hasValidCustomPersonas;

	const matchingPlan = useMemo(() => {
		if (!plan) return null;
		const opts = plan.options;
		if (!opts) return null;
		if (opts.preset !== effectivePreset) return null;
		if ((opts.antigravityMode ?? 'skills') !== antigravityMode) return null;
		const planHarnesses = [...(opts.harnesses ?? [])].sort();
		const currentHarnesses = [...effectiveHarnesses].sort();
		if (
			planHarnesses.length !== currentHarnesses.length ||
			planHarnesses.some((h, idx) => h !== currentHarnesses[idx])
		) {
			return null;
		}
		if (effectivePreset === 'custom') {
			const planPersonas = [...(opts.personas ?? [])].sort();
			const currentPersonas = [...effectiveCustomPersonas].sort();
			if (
				planPersonas.length !== currentPersonas.length ||
				planPersonas.some((p, idx) => p !== currentPersonas[idx])
			) {
				return null;
			}
		}
		return plan;
	}, [plan, effectivePreset, antigravityMode, effectiveHarnesses, effectiveCustomPersonas]);

	const buildInstallOptions = useCallback(
		(dryRun = false): CrewSetupInstallOptions => ({
			preset: effectivePreset,
			personas: effectivePreset === 'custom' ? effectiveCustomPersonas : undefined,
			harnesses: effectiveHarnesses,
			antigravityMode,
			dryRun,
		}),
		[effectivePreset, effectiveCustomPersonas, effectiveHarnesses, antigravityMode]
	);

	const handlePreview = useCallback(() => {
		if (!canSubmitInstall) return;
		const opts = buildInstallOptions(true);
		if (onPreview) void onPreview(opts);
		else void storePreview(opts);
	}, [buildInstallOptions, canSubmitInstall, onPreview, storePreview]);

	const handleInstall = useCallback(() => {
		if (!canSubmitInstall) return;
		const opts = buildInstallOptions(false);
		setLastAttemptedAction('install');
		setLastUpdateOpts(null);
		if (onInstall) void onInstall(opts);
		else void storeInstall(opts);
	}, [buildInstallOptions, canSubmitInstall, onInstall, storeInstall]);

	const handleUpdate = useCallback(() => {
		if (updateHarnesses.length === 0) return;
		const opts: CrewSetupUpdateOptions = {
			harnesses: updateHarnesses,
			antigravityMode: updateAntigravityMode,
		};
		setLastAttemptedAction('update');
		setLastUpdateOpts(opts);
		if (onUpdate) void onUpdate(opts);
		else void storeUpdate(opts);
	}, [updateHarnesses, updateAntigravityMode, onUpdate, storeUpdate]);

	const effectiveLastAction =
		lastAttemptedAction ?? (readinessOverride === undefined ? storeLastOperation : null);
	const shouldRetryUpdate = effectiveLastAction === 'update';
	const retryUpdateOpts: CrewSetupUpdateOptions = useMemo(() => {
		const saved = lastUpdateOpts ?? (readinessOverride === undefined ? storeLastUpdateOpts : null);
		if (saved) return saved;
		return {
			harnesses: updateHarnesses,
			antigravityMode: updateAntigravityMode,
		};
	}, [
		lastUpdateOpts,
		readinessOverride,
		storeLastUpdateOpts,
		updateHarnesses,
		updateAntigravityMode,
	]);
	const canRetryUpdate =
		retryUpdateOpts.harnesses === undefined || retryUpdateOpts.harnesses.length > 0;

	const handleRetryFailedSetup = useCallback(() => {
		if (shouldRetryUpdate) {
			if (!canRetryUpdate) return;
			setLastAttemptedAction('update');
			setLastUpdateOpts(retryUpdateOpts);
			if (onUpdate) void onUpdate(retryUpdateOpts);
			else void storeUpdate(retryUpdateOpts);
			return;
		}
		handleInstall();
	}, [shouldRetryUpdate, canRetryUpdate, retryUpdateOpts, onUpdate, storeUpdate, handleInstall]);

	const handleValidate = useCallback(() => {
		if (onValidate) void onValidate();
		else void storeValidate();
	}, [onValidate, storeValidate]);

	const handleCancel = useCallback(() => {
		if (onCancel) void onCancel();
		else void storeCancel();
	}, [onCancel, storeCancel]);

	// Re-check invokes the host's persisted-target readiness probe with no full-catalog override
	// so partial/preset installs (e.g. Founding 5) stay aligned with their installed setup targets.
	const handleProbeRefresh = useCallback(() => {
		if (onProbeStatus) void onProbeStatus();
		else void storeLoadStatus();
	}, [onProbeStatus, storeLoadStatus]);

	const toggleHarness = (harnessId: string) => {
		setSelectedHarnesses((prev) => {
			const current = prev ?? effectiveHarnesses;
			return current.includes(harnessId)
				? current.filter((h) => h !== harnessId)
				: [...current, harnessId];
		});
	};

	const toggleCustomPersona = (personaId: string) => {
		setCustomPersonasTouched(true);
		setCustomPersonas((prev) => {
			const base = customPersonasTouched ? prev : effectiveCustomPersonas;
			return base.includes(personaId)
				? base.filter((id) => id !== personaId)
				: [...base, personaId];
		});
	};

	// When mounted as a compact top banner in CrewModal, hide when ready (with no error) or dismissed.
	if (compactBanner && readiness?.ready && !installing && !error) {
		return null;
	}
	if (compactBanner && storeBannerDismissed && !installing) {
		return null;
	}

	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);

	const isPartiallyInstalled = Boolean(
		readiness &&
		!readiness.ready &&
		(readiness.cliInstalled || readiness.repoInstalled || readiness.installedPersonaIds.length > 0)
	);
	const syncedHarnessesCount = readiness?.harnesses.filter((h) => h.synced).length ?? 0;
	const doctorCheck = validation?.checks.find(
		(c) => c.id === 'doctor' || c.label.toLowerCase().includes('doctor')
	);
	const doctorStatusLabel = validation
		? (doctorCheck ? doctorCheck.passed : validation.passed)
			? 'doctor PASS'
			: 'doctor WARN'
		: 'doctor not run';

	// State: Ready (compact green receipt; runtime check/update errors stay inline instead of hijacking to Retry Install)
	if (readiness?.ready && !installing) {
		return (
			<section
				aria-label="Crew setup readiness"
				className={`${compactBanner ? 'mx-4 mt-3 ' : ''}rounded-lg border px-3.5 py-2.5 space-y-2`}
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: error ? warningColor : successColor,
				}}
				data-testid="crew-setup-ready"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex flex-wrap items-center gap-2 min-w-0">
						<CheckCircle2
							className="w-4 h-4 shrink-0"
							style={{ color: successColor }}
							aria-hidden="true"
						/>
						<span className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
							Crew Ready
						</span>
						<span className="text-xs tabular-nums" style={{ color: theme.colors.textDim }}>
							{readiness.installedPersonaIds.length}/{readiness.expectedPersonaCount} personas ·{' '}
							{syncedHarnessesCount} harnesses synced ·{' '}
							{readiness.antigravityDriftDetected
								? 'Antigravity drift detected'
								: 'Antigravity 1x verified'}{' '}
							· {doctorStatusLabel}
						</span>
					</div>

					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={handleValidate}
							disabled={loading}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-2xs font-medium disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-setup-revalidate-btn"
						>
							<ShieldCheck className="w-3 h-3" aria-hidden="true" />
							Re-validate
						</button>
						<button
							type="button"
							onClick={handleUpdate}
							disabled={loading || updateHarnesses.length === 0}
							title={`Update Crew (targets: ${updateHarnesses.join(', ') || 'none'}, antigravity: ${updateAntigravityMode})`}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-2xs font-medium disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-setup-update-btn"
						>
							<RefreshCw className="w-3 h-3" aria-hidden="true" />
							Update Crew
						</button>
						{compactBanner && (
							<button
								type="button"
								onClick={() => setStoreBannerDismissed(true)}
								className="px-2 py-1 rounded border text-2xs"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-setup-hide-btn"
							>
								Hide
							</button>
						)}
					</div>
				</div>

				{error && (
					<div
						className="rounded border px-2.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: errorColor,
						}}
						role="alert"
						data-testid="crew-setup-ready-error"
					>
						<div className="flex items-start gap-1.5 min-w-0 flex-1">
							<AlertTriangle
								className="w-3.5 h-3.5 shrink-0 mt-0.5"
								style={{ color: errorColor }}
								aria-hidden="true"
							/>
							<span className="break-words" style={{ color: errorText }}>
								{sanitizeBoardDisplayText(error)}
							</span>
						</div>
						<button
							type="button"
							onClick={handleProbeRefresh}
							disabled={loading}
							className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium shrink-0 disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-setup-ready-recheck-btn"
						>
							<RefreshCw className="w-3 h-3" aria-hidden="true" />
							Re-check Status
						</button>
					</div>
				)}
			</section>
		);
	}

	return (
		<section
			aria-label="Crew setup and installation"
			className={`${compactBanner ? 'mx-4 mt-3' : ''} rounded-lg border p-3.5 space-y-3`}
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: error ? errorColor : warningColor,
			}}
			data-testid="crew-setup-card"
		>
			{/* Header row */}
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="space-y-0.5 min-w-0">
					<div className="flex items-center gap-2">
						{installing ? (
							<Spinner size={14} color={accentColor} />
						) : error ? (
							<AlertTriangle
								className="w-4 h-4 shrink-0"
								style={{ color: errorColor }}
								aria-hidden="true"
							/>
						) : (
							<Download
								className="w-4 h-4 shrink-0"
								style={{ color: warningColor }}
								aria-hidden="true"
							/>
						)}
						<h3 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
							{installing
								? 'Installing Maestro Crew...'
								: error
									? 'Crew Setup Needs Attention'
									: isPartiallyInstalled
										? 'Crew Components Missing'
										: 'Crew Not Installed Yet'}
						</h3>
					</div>
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						{installing
							? sanitizeBoardDisplayText(progress?.stepLabel ?? 'Running safe local setup...')
							: 'Maestro never installs repositories silently. Review missing components below and run One-Click Install whenever you are ready.'}
					</p>
				</div>

				<div className="flex items-center gap-1.5">
					{!installing && (
						<button
							type="button"
							onClick={handleProbeRefresh}
							disabled={loading}
							className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							title="Re-check local Crew installation (read-only)"
							data-testid="crew-setup-refresh-btn"
						>
							<RefreshCw
								className={`w-3 h-3 ${loading ? 'motion-safe:animate-spin' : ''}`}
								aria-hidden="true"
							/>
							Re-check
						</button>
					)}
					{compactBanner && !installing && (
						<button
							type="button"
							onClick={() => setStoreBannerDismissed(true)}
							className="px-2 py-1 rounded border text-2xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-setup-hide-btn"
						>
							Hide
						</button>
					)}
				</div>
			</div>

			{/* Error alert + recovery guidance */}
			{error && !installing && (
				<div
					className="rounded border p-2.5 space-y-1.5 text-xs"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: errorColor,
					}}
					role="alert"
					data-testid="crew-setup-error"
				>
					<div className="font-semibold break-words" style={{ color: errorText }}>
						{sanitizeBoardDisplayText(error)}
					</div>
					<div className="text-2xs" style={{ color: theme.colors.textDim }}>
						{(progress?.logTail.length ?? 0) > 0
							? 'Recovery: Inspect the setup log below for the exact failing step, verify git and Node.js 18+ are on PATH, or run Preview Plan (--dry-run) to inspect target directories before retrying.'
							: 'Recovery: Verify git and Node.js 18+ are on PATH, run Re-check, or open Customize & Preview (--dry-run) to inspect target directories before retrying.'}
					</div>
					<div className="flex flex-wrap items-center gap-2 pt-0.5">
						<button
							type="button"
							onClick={handleRetryFailedSetup}
							disabled={loading || (shouldRetryUpdate ? !canRetryUpdate : !canSubmitInstall)}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-2xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
							data-testid="crew-setup-retry-btn"
						>
							<RefreshCw className="w-3 h-3" aria-hidden="true" />
							{shouldRetryUpdate ? 'Retry Update' : 'Retry Install'}
						</button>
						{(progress?.logTail.length ?? 0) > 0 && (
							<button
								type="button"
								onClick={() => setLogOpen((prev) => !prev)}
								aria-expanded={logOpen}
								className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-setup-log-toggle"
							>
								{logOpen ? (
									<ChevronDown className="w-3 h-3" aria-hidden="true" />
								) : (
									<ChevronRight className="w-3 h-3" aria-hidden="true" />
								)}
								<Terminal className="w-3 h-3" aria-hidden="true" />
								Setup Log ({progress?.logTail.length ?? 0} lines)
							</button>
						)}
					</div>
					{logOpen && (progress?.logTail.length ?? 0) > 0 && (
						<pre
							className="rounded border p-2.5 text-2xs font-mono overflow-auto max-h-48 whitespace-pre-wrap"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-setup-log-drawer"
						>
							{progress!.logTail.map((line) => sanitizeBoardDisplayText(line)).join('\n')}
						</pre>
					)}
				</div>
			)}

			{/* Installing progress state */}
			{installing && (
				<div className="space-y-2.5" data-testid="crew-setup-progress">
					<div className="flex items-center justify-between text-xs tabular-nums">
						<span style={{ color: theme.colors.textMain }}>
							{sanitizeBoardDisplayText(progress?.stepLabel ?? 'Preparing setup...')}
						</span>
						<span style={{ color: theme.colors.textDim }}>
							{Math.round(progress?.percent ?? 10)}%
						</span>
					</div>

					{/* Phase step bar */}
					<div className="grid grid-cols-5 gap-1">
						{PHASE_STEPS.map((step, idx) => {
							const activeIdx = PHASE_STEPS.findIndex((p) => p.phase === progress?.phase);
							const done = activeIdx > idx || progress?.phase === 'ready';
							const current = activeIdx === idx;
							return (
								<div key={step.phase} className="space-y-1">
									<div
										className="h-1.5 rounded-full"
										style={{
											backgroundColor: done
												? successColor
												: current
													? accentColor
													: theme.colors.bgActivity,
										}}
									/>
									<div
										className="text-2xs truncate"
										style={{
											color: current || done ? theme.colors.textMain : theme.colors.textDim,
										}}
										title={step.label}
									>
										{step.label}
									</div>
								</div>
							);
						})}
					</div>

					<div className="flex items-center justify-between gap-2">
						<button
							type="button"
							onClick={() => setLogOpen((prev) => !prev)}
							aria-expanded={logOpen}
							className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-setup-log-toggle"
						>
							{logOpen ? (
								<ChevronDown className="w-3 h-3" aria-hidden="true" />
							) : (
								<ChevronRight className="w-3 h-3" aria-hidden="true" />
							)}
							<Terminal className="w-3 h-3" aria-hidden="true" />
							Setup Log ({progress?.logTail.length ?? 0} lines)
						</button>

						<button
							type="button"
							onClick={handleCancel}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-2xs font-medium"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: errorColor,
								color: errorText,
							}}
							data-testid="crew-setup-cancel-btn"
						>
							<Square className="w-3 h-3" aria-hidden="true" />
							Cancel
						</button>
					</div>

					{logOpen && (
						<pre
							className="rounded border p-2.5 text-2xs font-mono overflow-auto max-h-40 whitespace-pre-wrap"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-setup-log-drawer"
						>
							{progress?.logTail.length
								? progress.logTail.map((line) => sanitizeBoardDisplayText(line)).join('\n')
								: 'Waiting for installer output...'}
						</pre>
					)}
				</div>
			)}

			{/* Missing Components Checklist */}
			{!installing && readiness && readiness.missingComponents.length > 0 && (
				<div className="space-y-1.5" data-testid="crew-setup-missing-list">
					<div
						className="text-2xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Missing or Out-of-Sync Components ({readiness.missingComponents.length})
					</div>
					<ul className="space-y-1">
						{readiness.missingComponents.map((item) => (
							<li
								key={item.id}
								className="flex items-start justify-between gap-2 px-2.5 py-1.5 rounded border text-xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
								data-testid={`crew-missing-${item.id}`}
							>
								<div className="min-w-0">
									<div className="font-medium" style={{ color: theme.colors.textMain }}>
										{sanitizeBoardDisplayText(item.label)}
									</div>
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										{sanitizeBoardDisplayText(item.detail)}
									</div>
								</div>
								<span
									className="text-2xs px-1.5 py-0.5 rounded border shrink-0"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: item.required ? warningColor : theme.colors.border,
										color: item.required ? warningText : theme.colors.textDim,
									}}
								>
									{item.required ? 'Required' : 'Recommended'}
								</span>
							</li>
						))}
					</ul>
				</div>
			)}

			{/* Primary Install + Customize & Preview actions */}
			{!installing && (
				<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
					<div className="flex flex-wrap items-center gap-2">
						<button
							type="button"
							onClick={handleInstall}
							disabled={loading || !canSubmitInstall}
							className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
							data-testid="crew-setup-install-btn"
						>
							<Download className="w-3.5 h-3.5" aria-hidden="true" />
							{isPartiallyInstalled ? 'Install Missing Components' : 'One-Click Install'}
						</button>

						<button
							type="button"
							onClick={() => setCustomizeOpen((prev) => !prev)}
							aria-expanded={customizeOpen}
							className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-setup-customize-toggle"
						>
							<SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
							Customize &amp; Preview
							{customizeOpen ? (
								<ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
							) : (
								<ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
							)}
						</button>
					</div>

					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						Clones openasocket/CrewFlashMob via shell-free git + node scripts
					</span>
				</div>
			)}

			{/* Expandable Customize & Dry-Run Preview Drawer */}
			{!installing && customizeOpen && (
				<div
					className="rounded border p-3 space-y-3"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-setup-customize-drawer"
				>
					<div className="space-y-1.5">
						<div
							className="text-2xs font-semibold uppercase"
							style={{ color: theme.colors.textDim }}
						>
							Persona Preset
						</div>
						<SegmentedControl<CrewSetupPreset>
							value={effectivePreset}
							onChange={(next) => {
								setPresetTouched(true);
								setPreset(next);
							}}
							theme={theme}
							ariaLabel="Crew persona preset"
							testId="crew-setup-preset"
							options={CREW_SETUP_PRESETS.map((presetId) => ({
								value: presetId,
								label: CREW_SETUP_PRESET_LABELS[presetId].label,
								shortLabel: CREW_SETUP_PRESET_LABELS[presetId].shortLabel,
							}))}
						/>
					</div>

					{effectivePreset === 'custom' && (
						<div className="flex flex-wrap gap-1.5">
							{CREW_BUILTIN_PERSONA_CATALOG.map((persona) => {
								const checked = effectiveCustomPersonas.includes(persona.id);
								return (
									<label
										key={persona.id}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs cursor-pointer"
										style={{
											backgroundColor: checked ? theme.colors.accentDim : theme.colors.bgSidebar,
											borderColor: checked ? theme.colors.accent : theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										<Checkbox
											theme={theme}
											checked={checked}
											onChange={() => toggleCustomPersona(persona.id)}
										/>
										{persona.displayName}
									</label>
								);
							})}
						</div>
					)}

					<div className="space-y-1.5">
						<div
							className="text-2xs font-semibold uppercase"
							style={{ color: theme.colors.textDim }}
						>
							Target Maestro Harnesses
						</div>
						<div className="flex flex-wrap gap-1.5">
							{CREW_SUPPORTED_HARNESSES.map((harnessId) => {
								const status = readiness?.harnesses.find((h) => h.harnessId === harnessId);
								const checked = effectiveHarnesses.includes(harnessId);
								return (
									<label
										key={harnessId}
										className="inline-flex items-center gap-1.5 px-2 py-1 rounded border text-2xs cursor-pointer"
										style={{
											backgroundColor: checked ? theme.colors.accentDim : theme.colors.bgSidebar,
											borderColor: checked ? theme.colors.accent : theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										<Checkbox
											theme={theme}
											checked={checked}
											onChange={() => toggleHarness(harnessId)}
										/>
										<span>{harnessId}</span>
										{status?.detected && <span style={{ color: successText }}>(detected)</span>}
									</label>
								);
							})}
						</div>
					</div>

					<div className="flex flex-wrap items-center justify-between gap-2">
						<label
							className="inline-flex items-center gap-2 text-xs cursor-pointer"
							style={{ color: theme.colors.textMain }}
						>
							<Checkbox
								theme={theme}
								checked={antigravityMode === 'skills'}
								onChange={(on) => {
									setAntigravityModeTouched(true);
									setAntigravityMode(on ? 'skills' : 'agents');
								}}
								data-testid="crew-setup-antigravity-1x-toggle"
							/>
							<span>Antigravity 1x skills-only mode (prevents 4x context drift)</span>
						</label>

						<button
							type="button"
							onClick={handlePreview}
							disabled={loading || !canSubmitInstall}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-setup-preview-btn"
						>
							<Eye className="w-3.5 h-3.5" aria-hidden="true" />
							Preview Plan (--dry-run)
						</button>
					</div>

					{!canSubmitInstall && (
						<div
							className="text-2xs"
							style={{ color: warningText }}
							data-testid="crew-setup-selection-warning"
						>
							{!hasSelectedHarnesses
								? 'Select at least one harness to preview or install.'
								: 'Select at least one persona for the Custom preset.'}
						</div>
					)}

					{matchingPlan && (
						<div
							className="rounded border p-2.5 space-y-1.5 text-2xs"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-setup-plan-preview"
						>
							<div className="font-semibold" style={{ color: theme.colors.textMain }}>
								Dry-Run Plan ({matchingPlan.repoTargetLabel})
							</div>
							<div style={{ color: theme.colors.textDim }}>
								Personas ({matchingPlan.personasToInstall.length}):{' '}
								{matchingPlan.personasToInstall.join(', ')}
							</div>
							<div style={{ color: theme.colors.textDim }}>
								Harnesses: {matchingPlan.harnessesToConfigure.join(', ') || 'none selected'}
							</div>
							<ol
								className="list-decimal list-inside space-y-0.5 font-mono"
								style={{ color: theme.colors.textMain }}
							>
								{matchingPlan.steps.map((step, idx) => (
									<li key={idx}>{sanitizeBoardDisplayText(step)}</li>
								))}
							</ol>
						</div>
					)}
				</div>
			)}
		</section>
	);
}
