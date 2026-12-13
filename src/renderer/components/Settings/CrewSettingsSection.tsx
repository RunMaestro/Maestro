/**
 * CrewSettingsSection - Settings body for Maestro Crew inside Settings -> Plugins (EncoreTab).
 *
 * Every control is wrapped in a `data-setting-id` matching `searchableSettingsEncore.ts`
 * so `searchableSettings.test.ts` registry/DOM parity passes 1:1.
 *
 * Built on shared `Settings/primitives/*` (`SectionCard`, `ToggleSettingRow`) with
 * `CrewSetupCard` embedded at the top so enabling Maestro Crew immediately shows
 * read-only readiness status and One-Click Install without silently mutating disk.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
	AlertTriangle,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Compass,
	Cpu,
	FolderLock,
	RefreshCw,
	RotateCcw,
	ShieldAlert,
	ShieldCheck,
	SlidersHorizontal,
	Sparkles,
	Terminal,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { Theme } from '../../types';
import { transparentize } from '../../../shared/colorContrast';
import {
	CREW_FLASHMOB_AUTO_UPDATE_BOUNDS,
	CREW_FLASHMOB_TURN_CAP_BOUNDS,
	CREW_FLASHMOB_USER_STYLE_BOUNDS,
	CREW_USER_STYLE_DEPTHS,
	CREW_USER_STYLE_SKEPTICISM_LEVELS,
	type CrewUserStyleDepthValue,
	type CrewUserStyleSkepticismValue,
} from '../../../shared/crew/constants';
import {
	ALLOWED_CREW_DIRECTIVE_PLACEHOLDERS,
	DEFAULT_CREW_DIRECTIVE_TEMPLATE,
	MAX_CREW_DIRECTIVE_TEMPLATE_CHARS,
	MAX_CREW_DIRECTIVE_TEMPLATE_LINES,
	MAX_CREW_DIRECTIVE_TEMPLATE_TOKENS,
	renderCrewDirectiveLine,
	validateCrewDirectiveTemplate,
} from '../../../shared/crew/promptGuardrails';
import type {
	CrewBanterLevel,
	CrewFlashMobRuntimeConfig,
	CrewFlashMobRuntimeConfigPatch,
	CrewLocalInferenceProtocol,
	CrewSquadDraft,
	CrewWorkspaceScope,
} from '../../../shared/crew/types';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { ToggleSwitchTrack } from '../ui/ToggleSwitch';
import { Spinner } from '../ui/Spinner';
import { SectionCard, ToggleSettingRow } from './primitives';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import { useCrewStore } from '../../stores/crewStore';
import { launchFromSettings } from '../../utils/launchFromSettings';
import { CrewSetupCard } from '../Crew/CrewSetupCard';
import { CrewPostureControls } from '../Crew/CrewPostureControls';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from '../Crew/crewTheme';

export interface CrewSettingsSectionProps {
	theme: Theme;
	isOpen?: boolean;
}

const CUSTOM_SCOPE_SENTINEL = '__custom__';
const FOCUS_INPUT_CLS =
	'w-full px-2 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50';

interface FlashMobConfigBridge {
	getFlashMobConfig?: () => Promise<CrewFlashMobRuntimeConfig>;
	updateFlashMobConfig?: (
		patch: CrewFlashMobRuntimeConfigPatch
	) => Promise<CrewFlashMobRuntimeConfig>;
}

const getFlashMobConfigBridge = (): FlashMobConfigBridge | null =>
	typeof window === 'undefined'
		? null
		: ((window as unknown as { maestro?: { crew?: FlashMobConfigBridge } }).maestro?.crew ?? null);

interface FlashMobDraftState {
	defaultQuit: boolean;
	promptTimeoutSeconds: string;
	raiseStepTurns: string;
	maxCapTurns: string;
	autoUpdateEnabled: boolean;
	autoUpdatePersonas: boolean;
	autoUpdateIntervalHours: string;
	styleEnabled: boolean;
	thinkingScope: 'all' | 'none' | string[];
	voiceScope: 'comms' | 'all' | 'none' | string[];
	depth: CrewUserStyleDepthValue;
	skepticism: CrewUserStyleSkepticismValue;
	maxDirectiveBytes: string;
	tone: string;
	avoidText: string;
	useContractions: boolean;
	useBullets: boolean;
	useEmoji: boolean;
}

type FmNumberKey =
	| 'promptTimeoutSeconds'
	| 'raiseStepTurns'
	| 'maxCapTurns'
	| 'autoUpdateIntervalHours'
	| 'maxDirectiveBytes';

const FM_NUMBER_SPECS: Record<
	FmNumberKey,
	{ min: number; max: number; def: number; label: string; unit: string; testId: string }
> = {
	promptTimeoutSeconds: {
		min: CREW_FLASHMOB_TURN_CAP_BOUNDS.minPromptTimeoutSeconds,
		max: CREW_FLASHMOB_TURN_CAP_BOUNDS.maxPromptTimeoutSeconds,
		def: CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultPromptTimeoutSeconds,
		label: 'Prompt timeout (s)',
		unit: 's',
		testId: 'crew-fm-turncap-timeout',
	},
	raiseStepTurns: {
		min: CREW_FLASHMOB_TURN_CAP_BOUNDS.minRaiseStepTurns,
		max: CREW_FLASHMOB_TURN_CAP_BOUNDS.maxRaiseStepTurns,
		def: CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultRaiseStepTurns,
		label: 'Raise step (turns)',
		unit: ' turns',
		testId: 'crew-fm-turncap-raise-step',
	},
	maxCapTurns: {
		min: CREW_FLASHMOB_TURN_CAP_BOUNDS.minMaxCapTurns,
		max: CREW_FLASHMOB_TURN_CAP_BOUNDS.maxMaxCapTurns,
		def: CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultMaxCapTurns,
		label: 'Max turn cap',
		unit: ' turns',
		testId: 'crew-fm-turncap-max-cap',
	},
	autoUpdateIntervalHours: {
		min: CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.minIntervalHours,
		max: CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.maxIntervalHours,
		def: CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.defaultIntervalHours,
		label: 'Check interval (hours)',
		unit: 'h',
		testId: 'crew-fm-autoupdate-interval',
	},
	maxDirectiveBytes: {
		min: CREW_FLASHMOB_USER_STYLE_BOUNDS.minDirectiveBytes,
		max: CREW_FLASHMOB_USER_STYLE_BOUNDS.maxDirectiveBytes,
		def: CREW_FLASHMOB_USER_STYLE_BOUNDS.defaultDirectiveBytes,
		label: 'Max directive bytes',
		unit: ' bytes',
		testId: 'crew-fm-style-max-bytes',
	},
};

const createDefaultFlashMobDraft = (): FlashMobDraftState => ({
	defaultQuit: false,
	promptTimeoutSeconds: String(FM_NUMBER_SPECS.promptTimeoutSeconds.def),
	raiseStepTurns: String(FM_NUMBER_SPECS.raiseStepTurns.def),
	maxCapTurns: String(FM_NUMBER_SPECS.maxCapTurns.def),
	autoUpdateEnabled: true,
	autoUpdatePersonas: true,
	autoUpdateIntervalHours: String(FM_NUMBER_SPECS.autoUpdateIntervalHours.def),
	styleEnabled: false,
	thinkingScope: 'all',
	voiceScope: 'comms',
	depth: 'balanced',
	skepticism: 'medium',
	maxDirectiveBytes: String(FM_NUMBER_SPECS.maxDirectiveBytes.def),
	tone: '',
	avoidText: '',
	useContractions: true,
	useBullets: true,
	useEmoji: false,
});

const draftFromFlashMobConfig = (cfg: CrewFlashMobRuntimeConfig): FlashMobDraftState => ({
	defaultQuit: Boolean(cfg.turnCap.default_quit),
	promptTimeoutSeconds: String(cfg.turnCap.promptTimeoutSeconds),
	raiseStepTurns: String(cfg.turnCap.raiseStepTurns),
	maxCapTurns: String(cfg.turnCap.maxCapTurns),
	autoUpdateEnabled: Boolean(cfg.autoUpdate.enabled),
	autoUpdatePersonas: Boolean(cfg.autoUpdate.updatePersonas),
	autoUpdateIntervalHours: String(cfg.autoUpdate.intervalHours),
	styleEnabled: Boolean(cfg.userStyle.enabled),
	thinkingScope: Array.isArray(cfg.userStyle.scope.thinking)
		? [...cfg.userStyle.scope.thinking]
		: cfg.userStyle.scope.thinking,
	voiceScope: Array.isArray(cfg.userStyle.scope.voice)
		? [...cfg.userStyle.scope.voice]
		: cfg.userStyle.scope.voice,
	depth: cfg.userStyle.thinkingStyle.depth,
	skepticism: cfg.userStyle.thinkingStyle.skepticism,
	maxDirectiveBytes: String(cfg.userStyle.maxDirectiveBytes),
	tone: cfg.userStyle.writingVoice.tone ?? '',
	avoidText: (cfg.userStyle.writingVoice.avoid ?? []).join(', '),
	useContractions: Boolean(cfg.userStyle.writingVoice.useContractions),
	useBullets: Boolean(cfg.userStyle.writingVoice.useBullets),
	useEmoji: Boolean(cfg.userStyle.writingVoice.useEmoji),
});

const inputStyleFor = (theme: Theme, surface: 'bgMain' | 'bgSidebar' = 'bgSidebar') => ({
	backgroundColor: theme.colors[surface],
	borderColor: theme.colors.border,
	color: theme.colors.textMain,
	outlineColor: theme.colors.accent,
});

function SettingSegmentedCard<T extends string>(p: {
	theme: Theme;
	'data-setting-id': string;
	title: string;
	description: string;
	value: T;
	onChange: (next: T) => void;
	ariaLabel: string;
	testId: string;
	options: SegmentedOption<T>[];
}) {
	return (
		<SectionCard
			theme={p.theme}
			data-setting-id={p['data-setting-id']}
			className="flex flex-wrap items-center justify-between gap-3"
		>
			<div className="min-w-0 flex-1">
				<div className="text-sm font-medium" style={{ color: p.theme.colors.textMain }}>
					{p.title}
				</div>
				<div className="text-xs mt-0.5" style={{ color: p.theme.colors.textDim }}>
					{p.description}
				</div>
			</div>
			<SegmentedControl<T>
				value={p.value}
				onChange={p.onChange}
				theme={p.theme}
				ariaLabel={p.ariaLabel}
				testId={p.testId}
				options={p.options}
			/>
		</SectionCard>
	);
}

function FlashMobToggle(p: {
	checked: boolean;
	onChange: (next: boolean) => void;
	theme: Theme;
	ariaLabel: string;
	testId: string;
	disabled?: boolean;
}) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={p.checked}
			aria-label={p.ariaLabel}
			disabled={p.disabled}
			data-testid={p.testId}
			onClick={() => !p.disabled && p.onChange(!p.checked)}
			className={`focus-ring rounded-full flex-shrink-0 ${
				p.disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
			}`}
		>
			<ToggleSwitchTrack checked={p.checked} theme={p.theme} size="sm" />
		</button>
	);
}

function FmToggleRow(p: {
	theme: Theme;
	title: string;
	description?: string;
	checked: boolean;
	onChange: (next: boolean) => void;
	ariaLabel: string;
	testId: string;
	disabled: boolean;
}) {
	return (
		<div className="flex items-center justify-between gap-3">
			<div className="min-w-0 flex-1">
				<div className="text-xs font-medium" style={{ color: p.theme.colors.textMain }}>
					{p.title}
				</div>
				{p.description && (
					<div className="text-2xs" style={{ color: p.theme.colors.textDim }}>
						{p.description}
					</div>
				)}
			</div>
			<FlashMobToggle
				checked={p.checked}
				onChange={p.onChange}
				theme={p.theme}
				ariaLabel={p.ariaLabel}
				testId={p.testId}
				disabled={p.disabled}
			/>
		</div>
	);
}

function FmNumberField(p: {
	theme: Theme;
	field: FmNumberKey;
	value: string;
	onChange: (next: string) => void;
	disabled: boolean;
	inline?: boolean;
}) {
	const spec = FM_NUMBER_SPECS[p.field];
	const input = (
		<input
			type="number"
			min={spec.min}
			max={spec.max}
			value={p.value}
			disabled={p.disabled}
			onChange={(e) => p.onChange(e.target.value)}
			className={
				p.inline
					? 'w-20 px-2 py-1 rounded border text-xs font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50'
					: `${FOCUS_INPUT_CLS} font-mono tabular-nums`
			}
			style={inputStyleFor(p.theme)}
			data-testid={spec.testId}
		/>
	);
	return (
		<label className={p.inline ? 'flex items-center gap-2 text-2xs' : 'space-y-1 text-2xs block'}>
			<span className="font-medium" style={{ color: p.theme.colors.textMain }}>
				{spec.label}
			</span>
			{input}
			<span className={p.inline ? undefined : 'block'} style={{ color: p.theme.colors.textDim }}>
				{p.inline ? `(${spec.min}-${spec.max}${spec.unit})` : `${spec.min}-${spec.max}${spec.unit}`}
			</span>
		</label>
	);
}

function FmSubsection(p: { theme: Theme; title: string; filename: string; children: ReactNode }) {
	return (
		<SectionCard theme={p.theme} className="p-2.5 space-y-2.5">
			<div className="flex items-center justify-between gap-2">
				<div className="text-xs font-semibold" style={{ color: p.theme.colors.textMain }}>
					{p.title}
				</div>
				<span className="text-2xs font-mono" style={{ color: p.theme.colors.textDim }}>
					{p.filename}
				</span>
			</div>
			{p.children}
		</SectionCard>
	);
}

function FmScopeSelect<T extends string>(p: {
	theme: Theme;
	label: string;
	value: T | string[];
	options: readonly T[];
	onChange: (next: T) => void;
	disabled: boolean;
	testId: string;
	customNoteTestId: string;
}) {
	const isCustom = Array.isArray(p.value);
	const customLabel = Array.isArray(p.value) ? sanitizeBoardDisplayText(p.value.join(', ')) : '';
	return (
		<label className="space-y-1 text-2xs block">
			<span className="font-medium" style={{ color: p.theme.colors.textMain }}>
				{p.label}
			</span>
			<select
				value={isCustom ? CUSTOM_SCOPE_SENTINEL : p.value}
				disabled={p.disabled}
				onChange={(e) => {
					const next = e.target.value as T;
					if ((p.options as readonly string[]).includes(next)) p.onChange(next);
				}}
				className={FOCUS_INPUT_CLS}
				style={inputStyleFor(p.theme)}
				data-testid={p.testId}
			>
				{isCustom && <option value={CUSTOM_SCOPE_SENTINEL}>Custom personas ({customLabel})</option>}
				{p.options.map((opt) => (
					<option key={opt} value={opt}>
						{opt}
					</option>
				))}
			</select>
			{isCustom && (
				<span
					className="block font-mono"
					style={{ color: p.theme.colors.textDim }}
					data-testid={p.customNoteTestId}
				>
					Preserving custom personas (read-only): {customLabel}
				</span>
			)}
		</label>
	);
}

export function CrewSettingsSection({ theme, isOpen = true }: CrewSettingsSectionProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const {
		settings,
		loadSettings,
		updateSettings,
		posture,
		postureSaving,
		postureError,
		loadPosture,
		setPosture,
		chaosDrillReport,
		runChaosDrill,
		localInferenceProbe,
		localInferenceProbing,
		localInferenceError,
		probeLocalInference,
		requestDraftSquad,
		setupBannerDismissed,
		setSetupBannerDismissed,
	} = useCrewStore(
		useShallow((s) => ({
			settings: s.settings,
			loadSettings: s.loadSettings,
			updateSettings: s.updateSettings,
			posture: s.posture,
			postureSaving: s.postureSaving,
			postureError: s.postureError,
			loadPosture: s.loadPosture,
			setPosture: s.setPosture,
			chaosDrillReport: s.chaosDrillReport,
			runChaosDrill: s.runChaosDrill,
			localInferenceProbe: s.localInferenceProbe,
			localInferenceProbing: s.localInferenceProbing,
			localInferenceError: s.localInferenceError,
			probeLocalInference: s.probeLocalInference,
			requestDraftSquad: s.requestDraftSquad,
			setupBannerDismissed: s.setupBannerDismissed,
			setSetupBannerDismissed: s.setSetupBannerDismissed,
		}))
	);

	const [runningDrill, setRunningDrill] = useState(false);
	const [endpointDraft, setEndpointDraft] = useState('http://127.0.0.1:11434');
	const [modelDraft, setModelDraft] = useState('');
	const [localSaveError, setLocalSaveError] = useState<string | null>(null);
	const [promptDraft, setPromptDraft] = useState(DEFAULT_CREW_DIRECTIVE_TEMPLATE);
	const [promptSaveNotice, setPromptSaveNotice] = useState<string | null>(null);
	const [promptSaveError, setPromptSaveError] = useState<string | null>(null);
	const [flashMobExpanded, setFlashMobExpanded] = useState(false);
	const [flashMobConfig, setFlashMobConfig] = useState<CrewFlashMobRuntimeConfig | null>(null);
	const [flashMobDraft, setFlashMobDraft] = useState<FlashMobDraftState>(
		createDefaultFlashMobDraft
	);
	const [flashMobLoading, setFlashMobLoading] = useState(false);
	const [flashMobSaving, setFlashMobSaving] = useState(false);
	const [flashMobStatus, setFlashMobStatus] = useState<{
		kind: 'saved' | 'error';
		message: string;
	} | null>(null);
	const [flashMobBridgeAvailable, setFlashMobBridgeAvailable] = useState(() =>
		Boolean(getFlashMobConfigBridge()?.getFlashMobConfig)
	);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (!isOpen) return;
		void loadSettings();
		void loadPosture();
	}, [isOpen, loadSettings, loadPosture]);

	useEffect(() => {
		if (!isOpen) return;
		const bridge = getFlashMobConfigBridge();
		if (!bridge?.getFlashMobConfig) {
			setFlashMobBridgeAvailable(false);
			return;
		}
		setFlashMobBridgeAvailable(true);
		let cancelled = false;
		setFlashMobLoading(true);
		void bridge
			.getFlashMobConfig()
			.then((cfg) => {
				if (cancelled) return;
				setFlashMobConfig(cfg);
				setFlashMobDraft(draftFromFlashMobConfig(cfg));
				setFlashMobStatus(null);
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setFlashMobStatus({
						kind: 'error',
						message: sanitizeBoardDisplayText(
							err instanceof Error ? err.message : 'Could not load CrewFlashMob runtime config.'
						),
					});
				}
			})
			.finally(() => !cancelled && setFlashMobLoading(false));
		return () => {
			cancelled = true;
		};
	}, [isOpen]);

	useEffect(() => {
		if (!settings?.localInference) return;
		setEndpointDraft(settings.localInference.endpoint);
		setModelDraft(settings.localInference.model);
	}, [settings?.localInference?.endpoint, settings?.localInference?.model]);

	const customDraftDirectiveTemplate = settings?.customDraftDirectiveTemplate;
	useEffect(() => {
		if (customDraftDirectiveTemplate !== undefined) {
			setPromptDraft(customDraftDirectiveTemplate ?? DEFAULT_CREW_DIRECTIVE_TEMPLATE);
		}
	}, [customDraftDirectiveTemplate]);

	const promptValidation = useMemo(() => validateCrewDirectiveTemplate(promptDraft), [promptDraft]);
	const promptPreview = useMemo(
		() =>
			renderCrewDirectiveLine(promptValidation.ok ? promptValidation.normalized : null, {
				personas: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
				autonomy: posture?.autonomy ?? 'critical-only',
				verify: 'full_3_gate_flashmob',
				preset: 'founding-5',
				waves: 1,
				mode: 'composer',
			}),
		[promptValidation.ok, promptValidation.normalized, posture?.autonomy]
	);

	const refreshActiveDraftIfCurrent = useCallback(
		async (captured: { draftIntentSeq: number; activeDraft: CrewSquadDraft } | null) => {
			if (!captured) return;
			const live = useCrewStore.getState();
			if (
				!live.activeDraft ||
				live.draftIntentSeq !== captured.draftIntentSeq ||
				live.activeDraft !== captured.activeDraft
			) {
				return;
			}
			await requestDraftSquad({
				presetId: live.activeDraft.presetId,
				personas: live.activeDraft.personas,
				targetMode: live.activeDraft.targetMode,
				...(live.activeDraft.workspaceHash
					? { workspaceHash: live.activeDraft.workspaceHash }
					: {}),
			});
		},
		[requestDraftSquad]
	);

	const captureDraftIntent = () => {
		const s = useCrewStore.getState();
		return s.activeDraft ? { draftIntentSeq: s.draftIntentSeq, activeDraft: s.activeDraft } : null;
	};

	const handleTogglePowerUserMode = useCallback(
		async (powerUserMode: boolean) => {
			setPromptSaveNotice(null);
			setPromptSaveError(null);
			const captured = captureDraftIntent();
			await updateSettings({ powerUserMode });
			await refreshActiveDraftIfCurrent(captured);
		},
		[updateSettings, refreshActiveDraftIfCurrent]
	);

	const handleSaveCustomDirective = useCallback(async () => {
		setPromptSaveNotice(null);
		setPromptSaveError(null);
		if (!promptValidation.ok) {
			setPromptSaveError(promptValidation.errors[0] ?? 'Prompt failed guardrails.');
			return;
		}
		const toPersist =
			promptDraft.trim() === DEFAULT_CREW_DIRECTIVE_TEMPLATE ? null : promptValidation.normalized;
		const captured = captureDraftIntent();
		if (!(await updateSettings({ customDraftDirectiveTemplate: toPersist }))) {
			setPromptSaveError('Could not save Crew prompt template.');
			return;
		}
		await refreshActiveDraftIfCurrent(captured);
		setPromptSaveNotice(
			toPersist ? 'Custom Crew directive saved.' : 'Using lean default directive.'
		);
	}, [promptDraft, promptValidation, updateSettings, refreshActiveDraftIfCurrent]);

	const handleResetCustomDirective = useCallback(async () => {
		setPromptSaveNotice(null);
		setPromptSaveError(null);
		const captured = captureDraftIntent();
		if (!(await updateSettings({ customDraftDirectiveTemplate: null }))) {
			setPromptSaveError('Could not reset Crew prompt template.');
			return;
		}
		setPromptDraft(DEFAULT_CREW_DIRECTIVE_TEMPLATE);
		await refreshActiveDraftIfCurrent(captured);
		setPromptSaveNotice('Reset to lean lazy-loading default.');
	}, [updateSettings, refreshActiveDraftIfCurrent]);

	const handleRunChaosDrill = useCallback(async () => {
		if (runningDrill) return;
		setRunningDrill(true);
		try {
			await runChaosDrill();
		} finally {
			setRunningDrill(false);
		}
	}, [runningDrill, runChaosDrill]);

	const updateFlashMobDraft = useCallback(
		(updater: (prev: FlashMobDraftState) => FlashMobDraftState) => {
			setFlashMobDraft(updater);
			setFlashMobStatus(null);
		},
		[]
	);

	const flashMobValidation = useMemo(() => {
		const errors: string[] = [];
		const nums = {} as Record<FmNumberKey, number>;
		for (const key of Object.keys(FM_NUMBER_SPECS) as FmNumberKey[]) {
			const spec = FM_NUMBER_SPECS[key];
			const trimmed = flashMobDraft[key].trim();
			const num = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
			if (!Number.isFinite(num) || num < spec.min || num > spec.max) {
				errors.push(`${spec.label} must be between ${spec.min} and ${spec.max}.`);
				nums[key] = spec.def;
			} else {
				nums[key] = num;
			}
		}
		const tone = flashMobDraft.tone.trim();
		if (tone.length > CREW_FLASHMOB_USER_STYLE_BOUNDS.maxToneChars) {
			errors.push(
				`Tone must be ${CREW_FLASHMOB_USER_STYLE_BOUNDS.maxToneChars} characters or fewer.`
			);
		}
		const avoid = flashMobDraft.avoidText
			.split(',')
			.map((item) => item.trim())
			.filter(Boolean);
		if (avoid.length > CREW_FLASHMOB_USER_STYLE_BOUNDS.maxListItems) {
			errors.push(
				`Avoid phrases supports at most ${CREW_FLASHMOB_USER_STYLE_BOUNDS.maxListItems} entries.`
			);
		}
		return { ok: errors.length === 0, errors, parsed: { ...nums, tone, avoid } };
	}, [flashMobDraft]);

	const handleSaveFlashMobConfig = useCallback(async () => {
		if (flashMobSaving) return;
		if (!flashMobValidation.ok) {
			setFlashMobStatus({
				kind: 'error',
				message: flashMobValidation.errors[0] ?? 'Fix validation errors before saving.',
			});
			return;
		}
		const bridge = getFlashMobConfigBridge();
		if (!bridge?.updateFlashMobConfig) {
			setFlashMobStatus({
				kind: 'error',
				message: 'CrewFlashMob runtime config API is unavailable in this environment.',
			});
			return;
		}
		setFlashMobSaving(true);
		setFlashMobStatus(null);
		try {
			const p = flashMobValidation.parsed;
			const saved = await bridge.updateFlashMobConfig({
				turnCap: {
					default_quit: flashMobDraft.defaultQuit,
					promptTimeoutSeconds: p.promptTimeoutSeconds,
					raiseStepTurns: p.raiseStepTurns,
					maxCapTurns: p.maxCapTurns,
				},
				autoUpdate: {
					enabled: flashMobDraft.autoUpdateEnabled,
					updatePersonas: flashMobDraft.autoUpdatePersonas,
					intervalHours: p.autoUpdateIntervalHours,
				},
				userStyle: {
					enabled: flashMobDraft.styleEnabled,
					scope: {
						thinking: Array.isArray(flashMobDraft.thinkingScope)
							? [...flashMobDraft.thinkingScope]
							: flashMobDraft.thinkingScope,
						voice: Array.isArray(flashMobDraft.voiceScope)
							? [...flashMobDraft.voiceScope]
							: flashMobDraft.voiceScope,
					},
					maxDirectiveBytes: p.maxDirectiveBytes,
					thinkingStyle: { depth: flashMobDraft.depth, skepticism: flashMobDraft.skepticism },
					writingVoice: {
						tone: p.tone,
						useContractions: flashMobDraft.useContractions,
						useBullets: flashMobDraft.useBullets,
						useEmoji: flashMobDraft.useEmoji,
						avoid: p.avoid,
					},
				},
			});
			if (!mountedRef.current) return;
			setFlashMobConfig(saved);
			setFlashMobDraft(draftFromFlashMobConfig(saved));
			setFlashMobStatus({ kind: 'saved', message: 'CrewFlashMob runtime config saved.' });
		} catch (err: unknown) {
			if (mountedRef.current) {
				setFlashMobStatus({
					kind: 'error',
					message: sanitizeBoardDisplayText(
						err instanceof Error ? err.message : 'Could not save CrewFlashMob runtime config.'
					),
				});
			}
		} finally {
			if (mountedRef.current) setFlashMobSaving(false);
		}
	}, [flashMobDraft, flashMobSaving, flashMobValidation]);

	const localInference = settings?.localInference ?? {
		enabled: false,
		protocol: 'ollama' as CrewLocalInferenceProtocol,
		endpoint: 'http://127.0.0.1:11434',
		model: '',
	};
	const normEp = (v: string) => v.trim().replace(/\/+$/, '');
	const effectiveEndpoint = endpointDraft.trim() || localInference.endpoint;
	const probeGenerationRef = useRef(0);
	const currentServerConfigRef = useRef({
		protocol: localInference.protocol,
		endpoint: effectiveEndpoint,
	});
	currentServerConfigRef.current = {
		protocol: localInference.protocol,
		endpoint: effectiveEndpoint,
	};

	const matchingProbe =
		localInferenceProbe &&
		localInferenceProbe.protocol === localInference.protocol &&
		normEp(localInferenceProbe.endpoint) === normEp(effectiveEndpoint)
			? localInferenceProbe
			: null;

	const handleLocalInferencePatch = useCallback(
		async (
			patch: Partial<{
				enabled: boolean;
				protocol: CrewLocalInferenceProtocol;
				endpoint: string;
				model: string;
			}>,
			spotlightProvider?: string
		) => {
			setLocalSaveError(null);
			const updated = await updateSettings({
				localInference: patch,
				...(spotlightProvider !== undefined ? { spotlightProvider } : {}),
			});
			if (!updated) {
				setLocalSaveError(
					'Could not save local inference settings. Endpoint must be a loopback URL (127.0.0.1, localhost, or [::1]).'
				);
			}
		},
		[updateSettings]
	);

	const handleProbeLocalInference = useCallback(async () => {
		setLocalSaveError(null);
		const targetProtocol = localInference.protocol;
		const targetEndpoint = endpointDraft.trim() || localInference.endpoint;
		const targetNorm = normEp(targetEndpoint);
		const gen = ++probeGenerationRef.current;
		const res = await probeLocalInference({
			endpoint: targetEndpoint,
			protocol: targetProtocol,
			model: modelDraft.trim(),
		});
		if (
			probeGenerationRef.current !== gen ||
			currentServerConfigRef.current.protocol !== targetProtocol ||
			normEp(currentServerConfigRef.current.endpoint) !== targetNorm
		) {
			return;
		}
		if (res?.reachable && res.protocol === targetProtocol && normEp(res.endpoint) === targetNorm) {
			const nextModel = modelDraft.trim() || res.models[0] || '';
			if (nextModel && nextModel !== modelDraft) setModelDraft(nextModel);
			await handleLocalInferencePatch({
				protocol: res.protocol,
				endpoint: res.endpoint,
				...(nextModel ? { model: nextModel } : {}),
			});
		}
	}, [
		endpointDraft,
		modelDraft,
		localInference.endpoint,
		localInference.protocol,
		probeLocalInference,
		handleLocalInferencePatch,
	]);

	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);
	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.14);

	const autoUpdateStatusParts = useMemo(() => {
		const au = flashMobConfig?.autoUpdate;
		if (!au) return [];
		return [
			au.installedVersion ? `Installed: ${sanitizeBoardDisplayText(au.installedVersion)}` : null,
			au.latestVersion ? `Latest: ${sanitizeBoardDisplayText(au.latestVersion)}` : null,
			au.lastCheckStatus ? `Status: ${sanitizeBoardDisplayText(au.lastCheckStatus)}` : null,
		].filter((part): part is string => Boolean(part));
	}, [flashMobConfig?.autoUpdate]);

	return (
		<div data-setting-id="encore-crew" className="space-y-4 pt-3">
			<div className="flex items-center justify-between gap-2">
				<div className="text-xs" style={{ color: theme.colors.textDim }}>
					Open Crew HQ to view Live Stage UML diagrams, Team Roster dossiers, and Watercooler
					controls.
				</div>
				<button
					type="button"
					onClick={() => launchFromSettings(() => useModalStore.getState().openModal('crewHq'))}
					className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium shrink-0"
					style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
					data-testid="crew-settings-open-hq-btn"
				>
					<Compass className="w-3.5 h-3.5" aria-hidden="true" />
					Open Crew HQ
				</button>
			</div>

			<div data-setting-id="encore-crew-setup" className="space-y-3">
				<CrewSetupCard theme={theme} />
				{setupBannerDismissed && (
					<SectionCard
						theme={theme}
						className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
					>
						<span
							style={{ color: theme.colors.textDim }}
							data-testid="crew-settings-restore-banner-row"
						>
							The Crew HQ setup readiness banner is currently hidden.
						</span>
						<button
							type="button"
							onClick={() => setSetupBannerDismissed(false)}
							className="px-2.5 py-1 rounded border text-2xs font-medium"
							style={inputStyleFor(theme, 'bgSidebar')}
							data-testid="crew-settings-restore-banner-btn"
						>
							Show Banner in Crew HQ
						</button>
					</SectionCard>
				)}
				<SectionCard
					theme={theme}
					className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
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
				</SectionCard>
			</div>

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

			<SettingSegmentedCard<CrewWorkspaceScope>
				theme={theme}
				data-setting-id="encore-crew-workspace-scope"
				title="Default Workspace Scope"
				description="Scope Crew Stage and Dossiers to the active workspace by default, or opt into cross-workspace rollups."
				value={settings?.workspaceScope ?? 'current'}
				onChange={(workspaceScope) => void updateSettings({ workspaceScope })}
				ariaLabel="Default Crew workspace scope"
				testId="crew-settings-workspace-scope"
				options={[
					{ value: 'current', label: 'Current Workspace', shortLabel: 'Current' },
					{ value: 'all', label: 'All Workspaces', shortLabel: 'All' },
				]}
			/>

			<SettingSegmentedCard<CrewBanterLevel>
				theme={theme}
				data-setting-id="encore-crew-banter-level"
				title="Watercooler Banter Level"
				description="Controls optional $0 telemetry banter (Desk Pokes, Diff Roasts, Mock PIP Cards). Strictly isolated from Verified Value (Non-VV)."
				value={settings?.defaultBanterLevel ?? 'playful'}
				onChange={(defaultBanterLevel) => void updateSettings({ defaultBanterLevel })}
				ariaLabel="Crew Banter Level"
				testId="crew-settings-banter-level"
				options={[
					{ value: 'off', label: 'Off' },
					{ value: 'playful', label: 'Playful' },
					{ value: 'unhinged-lite', label: 'Unhinged-Lite' },
				]}
			/>

			<SectionCard theme={theme} data-setting-id="encore-crew-ai-polish">
				<ToggleSettingRow
					theme={theme}
					title={
						<span className="inline-flex items-center gap-1.5 font-medium">
							<Sparkles
								className="w-3.5 h-3.5"
								style={{ color: theme.colors.accent }}
								aria-hidden="true"
							/>
							Opt-in AI Spotlight &amp; Banter Polish
						</span>
					}
					description="Off by default ($0 local deterministic templates). When enabled, user-triggered Polish Summary calls run zero-tool, hash-cached synthesis in an isolated temp directory."
					checked={settings?.spotlightAiPolishEnabled ?? false}
					onChange={(spotlightAiPolishEnabled) => void updateSettings({ spotlightAiPolishEnabled })}
					ariaLabel="Enable opt-in AI spotlight and banter polish"
				/>
			</SectionCard>

			<SectionCard theme={theme} data-setting-id="encore-crew-local-inference">
				<div className="space-y-3" data-testid="crew-settings-local-inference">
					<div className="flex flex-wrap items-start justify-between gap-2">
						<div className="min-w-0 flex-1">
							<div
								className="text-sm font-medium flex items-center gap-1.5"
								style={{ color: theme.colors.textMain }}
							>
								<Cpu
									className="w-3.5 h-3.5"
									style={{ color: theme.colors.accent }}
									aria-hidden="true"
								/>
								Local Inference &amp; AI Synthesis Provider
							</div>
							<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
								Route Crew AI Spotlight, Banter Polish, and Standup Polish to a loopback local
								server (Ollama or OpenAI-compatible, $0, zero tools) or a zero-tool Maestro CLI
								agent.
							</div>
						</div>
						<SegmentedControl<'local' | 'cli'>
							value={localInference.enabled ? 'local' : 'cli'}
							onChange={(mode) => {
								const useLocal = mode === 'local';
								void handleLocalInferencePatch(
									{ enabled: useLocal },
									useLocal ? 'local' : settings?.spotlightProvider === 'local' ? 'auto' : undefined
								);
							}}
							theme={theme}
							ariaLabel="Crew AI synthesis backend"
							testId="crew-settings-inference-backend"
							options={[
								{ value: 'local', label: 'Local Inference ($0)', shortLabel: 'Local' },
								{ value: 'cli', label: 'CLI Agent', shortLabel: 'CLI' },
							]}
						/>
					</div>

					{localInference.enabled ? (
						<div className="space-y-2.5 pt-2 border-t" style={{ borderColor: theme.colors.border }}>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
									Local Server Protocol
								</div>
								<SegmentedControl<CrewLocalInferenceProtocol>
									value={localInference.protocol}
									onChange={(protocol) => {
										const nextEndpoint =
											protocol === 'openai_compatible' &&
											endpointDraft.trim() === 'http://127.0.0.1:11434'
												? 'http://127.0.0.1:1234'
												: protocol === 'ollama' && endpointDraft.trim() === 'http://127.0.0.1:1234'
													? 'http://127.0.0.1:11434'
													: endpointDraft.trim() || localInference.endpoint;
										probeGenerationRef.current += 1;
										currentServerConfigRef.current = { protocol, endpoint: nextEndpoint };
										setEndpointDraft(nextEndpoint);
										void handleLocalInferencePatch({ protocol, endpoint: nextEndpoint });
									}}
									theme={theme}
									ariaLabel="Local inference protocol"
									testId="crew-settings-local-protocol"
									options={[
										{ value: 'ollama', label: 'Ollama', shortLabel: 'Ollama' },
										{
											value: 'openai_compatible',
											label: 'OpenAI-Compatible',
											shortLabel: 'OpenAI API',
										},
									]}
								/>
							</div>

							<div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
								<label className="space-y-1 text-xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Loopback Endpoint URL
									</span>
									<input
										type="text"
										value={endpointDraft}
										onChange={(e) => {
											const nextVal = e.target.value;
											probeGenerationRef.current += 1;
											currentServerConfigRef.current = {
												protocol: localInference.protocol,
												endpoint: nextVal.trim() || localInference.endpoint,
											};
											setEndpointDraft(nextVal);
										}}
										onBlur={() => {
											const trimmed = endpointDraft.trim();
											if (trimmed && trimmed !== localInference.endpoint) {
												void handleLocalInferencePatch({ endpoint: trimmed });
											}
										}}
										placeholder={
											localInference.protocol === 'openai_compatible'
												? 'http://127.0.0.1:1234'
												: 'http://127.0.0.1:11434'
										}
										className={`${FOCUS_INPUT_CLS} px-2.5 py-1.5 font-mono`}
										style={inputStyleFor(theme)}
										data-testid="crew-settings-local-endpoint"
									/>
								</label>

								<label className="space-y-1 text-xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Local Model
									</span>
									{matchingProbe?.reachable && matchingProbe.models.length > 0 ? (
										<select
											value={modelDraft}
											onChange={(e) => {
												setModelDraft(e.target.value);
												void handleLocalInferencePatch({ model: e.target.value });
											}}
											className={`${FOCUS_INPUT_CLS} px-2.5 py-1.5 font-mono`}
											style={inputStyleFor(theme)}
											data-testid="crew-settings-local-model-select"
										>
											<option value="">Auto (first available model)</option>
											{matchingProbe.models.map((m) => (
												<option key={m} value={m}>
													{m}
												</option>
											))}
										</select>
									) : (
										<input
											type="text"
											value={modelDraft}
											onChange={(e) => setModelDraft(e.target.value)}
											onBlur={() => {
												const trimmed = modelDraft.trim();
												if (trimmed !== localInference.model) {
													void handleLocalInferencePatch({ model: trimmed });
												}
											}}
											placeholder="Auto (or e.g. qwen3.8:latest)"
											className={`${FOCUS_INPUT_CLS} px-2.5 py-1.5 font-mono`}
											style={inputStyleFor(theme)}
											data-testid="crew-settings-local-model-input"
										/>
									)}
								</label>
							</div>

							<div className="flex flex-wrap items-center justify-between gap-2">
								<button
									type="button"
									onClick={() => void handleProbeLocalInference()}
									disabled={localInferenceProbing}
									className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium disabled:opacity-50"
									style={inputStyleFor(theme)}
									data-testid="crew-settings-local-probe-btn"
								>
									<RefreshCw
										className={`w-3 h-3 ${localInferenceProbing ? 'motion-safe:animate-spin' : ''}`}
										aria-hidden="true"
									/>
									{localInferenceProbing ? 'Detecting Models...' : 'Test & Detect Models'}
								</button>
								<span className="text-2xs" style={{ color: theme.colors.textDim }}>
									Loopback-only guard (127.0.0.1 / localhost / [::1])
								</span>
							</div>

							{matchingProbe && (
								<div
									className="rounded border px-2.5 py-1.5 text-2xs"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: matchingProbe.reachable ? successColor : errorColor,
										color: matchingProbe.reachable ? successText : errorText,
									}}
									data-testid="crew-settings-local-probe-status"
								>
									{matchingProbe.reachable
										? `Connected (${matchingProbe.protocol}) · ${matchingProbe.models.length} local model(s) · ${matchingProbe.latencyMs}ms`
										: sanitizeBoardDisplayText(
												matchingProbe.error ?? 'Local inference server unreachable'
											)}
								</div>
							)}

							{localSaveError && (
								<div
									className="text-2xs"
									style={{ color: errorText }}
									role="alert"
									data-testid="crew-settings-local-save-error"
								>
									{sanitizeBoardDisplayText(localSaveError)}
								</div>
							)}

							{localInferenceError &&
								(!localInferenceProbe ||
									localInferenceProbe.reachable ||
									localInferenceProbe.error !== localInferenceError) && (
									<div
										className="text-2xs"
										style={{ color: errorText }}
										role="alert"
										data-testid="crew-settings-local-inference-error"
									>
										{sanitizeBoardDisplayText(localInferenceError)}
									</div>
								)}
						</div>
					) : (
						<div
							className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t"
							style={{ borderColor: theme.colors.border }}
						>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Zero-tool CLI provider (requires provider `noToolsArgs`; falls back to $0 templates)
							</div>
							<select
								value={
									settings?.spotlightProvider && settings.spotlightProvider !== 'local'
										? settings.spotlightProvider
										: 'auto'
								}
								onChange={(e) => void updateSettings({ spotlightProvider: e.target.value })}
								className="px-2.5 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2"
								style={inputStyleFor(theme)}
								aria-label="Crew CLI synthesis provider"
								data-testid="crew-settings-cli-provider-select"
							>
								<option value="auto">Auto (first zero-tool provider)</option>
								<option value="claude-code">Claude Code</option>
								<option value="antigravity">Antigravity</option>
								<option value="pi">Pi</option>
								<option value="omp">Oh My Pi</option>
							</select>
						</div>
					)}
				</div>
			</SectionCard>

			<SectionCard theme={theme} data-setting-id="encore-crew-power-user">
				<div className="space-y-3" data-testid="crew-settings-power-user">
					<ToggleSettingRow
						theme={theme}
						title={
							<span className="inline-flex items-center gap-1.5 font-medium">
								<SlidersHorizontal
									className="w-3.5 h-3.5"
									style={{ color: theme.colors.accent }}
									aria-hidden="true"
								/>
								Power User Mode (Crew Prompt Customization)
							</span>
						}
						description="Crew attaches a lean lazy-loading directive seamlessly on send without pasting text into your composer. Enable Power User Mode to customize that directive under strict token-budget and lazy-loading guardrails."
						checked={settings?.powerUserMode ?? false}
						onChange={(enabled) => void handleTogglePowerUserMode(enabled)}
						ariaLabel="Enable Crew Power User Mode for prompt customization"
					/>

					{settings?.powerUserMode && (
						<div className="space-y-2.5 pt-2 border-t" style={{ borderColor: theme.colors.border }}>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<label
									htmlFor="crew-power-user-directive"
									className="text-xs font-medium"
									style={{ color: theme.colors.textMain }}
								>
									Crew Squad Directive Template
								</label>
								<span
									className="text-2xs tabular-nums font-mono"
									style={{ color: promptValidation.ok ? theme.colors.textDim : errorText }}
									data-testid="crew-power-user-budget"
								>
									~{promptValidation.estimatedTokens}/{MAX_CREW_DIRECTIVE_TEMPLATE_TOKENS} est.
									tokens · {promptValidation.charCount}/{MAX_CREW_DIRECTIVE_TEMPLATE_CHARS} chars ·{' '}
									{promptValidation.lineCount}/{MAX_CREW_DIRECTIVE_TEMPLATE_LINES} lines
								</span>
							</div>

							<textarea
								id="crew-power-user-directive"
								value={promptDraft}
								onChange={(e) => {
									setPromptDraft(e.target.value);
									setPromptSaveNotice(null);
									setPromptSaveError(null);
								}}
								rows={3}
								className={`${FOCUS_INPUT_CLS} px-2.5 py-2 font-mono resize-y`}
								style={{
									...inputStyleFor(theme),
									borderColor: promptValidation.ok ? theme.colors.border : errorColor,
								}}
								data-testid="crew-power-user-prompt-input"
							/>

							<div className="flex flex-wrap items-center gap-1.5 text-2xs">
								<span style={{ color: theme.colors.textDim }}>Placeholders:</span>
								{ALLOWED_CREW_DIRECTIVE_PLACEHOLDERS.map((key) => (
									<code
										key={key}
										className="px-1.5 py-0.5 rounded border font-mono"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: key === 'personas' ? accentText : theme.colors.textMain,
										}}
									>
										{`{{${key}}}`}
									</code>
								))}
							</div>

							{promptValidation.errors.length > 0 ? (
								<div
									className="rounded border px-2.5 py-1.5 space-y-1 text-2xs"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: errorColor,
										color: errorText,
									}}
									role="alert"
									data-testid="crew-power-user-guardrail-errors"
								>
									{promptValidation.errors.map((err, idx) => (
										<div key={idx}>{err}</div>
									))}
								</div>
							) : (
								<div
									className="rounded border px-2.5 py-1.5 text-2xs space-y-1"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
									}}
								>
									<div className="font-medium" style={{ color: successText }}>
										Guardrails passed - skills remain lazily loaded on demand.
									</div>
									<div className="font-mono break-words" style={{ color: theme.colors.textDim }}>
										Preview: {promptPreview}
									</div>
								</div>
							)}

							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<button
										type="button"
										disabled={!promptValidation.ok}
										onClick={() => void handleSaveCustomDirective()}
										className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium disabled:opacity-40"
										style={{
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}}
										data-testid="crew-power-user-save-btn"
									>
										Save Directive
									</button>
									<button
										type="button"
										onClick={() => void handleResetCustomDirective()}
										className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs"
										style={inputStyleFor(theme)}
										data-testid="crew-power-user-reset-btn"
									>
										<RotateCcw className="w-3 h-3" aria-hidden="true" />
										Reset Default
									</button>
								</div>
								{promptSaveNotice && (
									<span className="text-2xs" style={{ color: successText }}>
										{promptSaveNotice}
									</span>
								)}
								{promptSaveError && (
									<span className="text-2xs" style={{ color: errorText }}>
										{promptSaveError}
									</span>
								)}
							</div>
						</div>
					)}
				</div>
			</SectionCard>

			<SectionCard theme={theme}>
				<div className="space-y-3" data-testid="crew-settings-flashmob-runtime">
					<button
						type="button"
						onClick={() => setFlashMobExpanded((prev) => !prev)}
						aria-expanded={flashMobExpanded}
						className="w-full flex items-center justify-between gap-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 rounded"
						style={{ outlineColor: theme.colors.accent }}
						data-testid="crew-fm-runtime-toggle"
					>
						<div className="min-w-0 flex-1">
							<div
								className="text-sm font-medium flex flex-wrap items-center gap-1.5"
								style={{ color: theme.colors.textMain }}
							>
								<Terminal
									className="w-3.5 h-3.5 shrink-0"
									style={{ color: theme.colors.accent }}
									aria-hidden="true"
								/>
								<span>CrewFlashMob Runtime Controls</span>
								{flashMobConfig?.enclaveBlockedAutoUpdate && (
									<span
										className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium"
										style={{
											backgroundColor: warningTint,
											borderColor: warningColor,
											color: warningText,
										}}
									>
										Enclave Offline
									</span>
								)}
							</div>
							<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
								Configure turn-cap checkpoints, CLI/persona auto-update cadence, and zero-token
								style directives under $CREW_CONFIG_DIR.
							</div>
						</div>
						<span
							className="inline-flex items-center gap-1 text-xs shrink-0"
							style={{ color: theme.colors.textDim }}
						>
							{flashMobLoading && <Spinner size={12} color={theme.colors.accent} />}
							{flashMobExpanded ? (
								<ChevronDown className="w-4 h-4" aria-hidden="true" />
							) : (
								<ChevronRight className="w-4 h-4" aria-hidden="true" />
							)}
						</span>
					</button>

					{flashMobExpanded && (
						<div className="space-y-3 pt-2.5 border-t" style={{ borderColor: theme.colors.border }}>
							{!flashMobBridgeAvailable && (
								<div
									className="rounded border px-2.5 py-2 text-2xs"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
									data-testid="crew-fm-runtime-unavailable"
								>
									CrewFlashMob runtime configuration bridge is unavailable in this environment.
								</div>
							)}

							<FmSubsection theme={theme} title="Turn-Cap Policy" filename="turn-cap.json">
								<FmToggleRow
									theme={theme}
									title="Stop & checkpoint on timeout (default_quit)"
									description="When the turn-cap prompt expires, halt cleanly and write a checkpoint instead of auto-raising."
									checked={flashMobDraft.defaultQuit}
									onChange={(defaultQuit) =>
										updateFlashMobDraft((prev) => ({ ...prev, defaultQuit }))
									}
									ariaLabel="Stop and checkpoint on timeout (default_quit)"
									testId="crew-fm-turncap-default-quit"
									disabled={!flashMobBridgeAvailable}
								/>
								<div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
									{(['promptTimeoutSeconds', 'raiseStepTurns', 'maxCapTurns'] as const).map(
										(field) => (
											<FmNumberField
												key={field}
												theme={theme}
												field={field}
												value={flashMobDraft[field]}
												onChange={(val) =>
													updateFlashMobDraft((prev) => ({ ...prev, [field]: val }))
												}
												disabled={!flashMobBridgeAvailable}
											/>
										)
									)}
								</div>
							</FmSubsection>

							<FmSubsection
								theme={theme}
								title="CLI & Persona Auto-Update"
								filename="auto-update.json"
							>
								{flashMobConfig?.enclaveBlockedAutoUpdate && (
									<div
										className="rounded border px-2.5 py-1.5 text-2xs flex items-center gap-1.5"
										style={{
											backgroundColor: warningTint,
											borderColor: warningColor,
											color: warningText,
										}}
										role="status"
										data-testid="crew-fm-autoupdate-enclave-notice"
									>
										<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
										<span className="font-medium">Blocked by CREW_ENCLAVE / offline policy</span>
									</div>
								)}
								<FmToggleRow
									theme={theme}
									title="Enable 8-hour CLI auto-update"
									checked={flashMobDraft.autoUpdateEnabled}
									onChange={(autoUpdateEnabled) =>
										updateFlashMobDraft((prev) => ({ ...prev, autoUpdateEnabled }))
									}
									ariaLabel="Enable 8-hour CLI auto-update"
									testId="crew-fm-autoupdate-enabled"
									disabled={!flashMobBridgeAvailable}
								/>
								<FmToggleRow
									theme={theme}
									title="Auto-update installed Crew personas"
									checked={flashMobDraft.autoUpdatePersonas}
									onChange={(autoUpdatePersonas) =>
										updateFlashMobDraft((prev) => ({ ...prev, autoUpdatePersonas }))
									}
									ariaLabel="Auto-update installed Crew personas"
									testId="crew-fm-autoupdate-personas"
									disabled={!flashMobBridgeAvailable}
								/>
								<div className="flex flex-wrap items-center justify-between gap-2">
									<FmNumberField
										theme={theme}
										inline
										field="autoUpdateIntervalHours"
										value={flashMobDraft.autoUpdateIntervalHours}
										onChange={(autoUpdateIntervalHours) =>
											updateFlashMobDraft((prev) => ({ ...prev, autoUpdateIntervalHours }))
										}
										disabled={!flashMobBridgeAvailable}
									/>
									{autoUpdateStatusParts.length > 0 && (
										<div
											className="text-2xs font-mono"
											style={{ color: theme.colors.textDim }}
											data-testid="crew-fm-autoupdate-status"
										>
											{autoUpdateStatusParts.join(' · ')}
										</div>
									)}
								</div>
							</FmSubsection>

							<FmSubsection
								theme={theme}
								title="User Style & Thinking Profile"
								filename="user-style.json"
							>
								<FmToggleRow
									theme={theme}
									title="Enable zero-token style directives"
									description="Inject compact thinking and writing-voice hints into Crew prompts within a strict byte cap."
									checked={flashMobDraft.styleEnabled}
									onChange={(styleEnabled) =>
										updateFlashMobDraft((prev) => ({ ...prev, styleEnabled }))
									}
									ariaLabel="Enable zero-token style directives"
									testId="crew-fm-style-enabled"
									disabled={!flashMobBridgeAvailable}
								/>

								<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
									<FmScopeSelect<'all' | 'none'>
										theme={theme}
										label="Thinking scope"
										value={flashMobDraft.thinkingScope}
										options={['all', 'none'] as const}
										onChange={(thinkingScope) =>
											updateFlashMobDraft((prev) => ({ ...prev, thinkingScope }))
										}
										disabled={!flashMobBridgeAvailable}
										testId="crew-fm-style-thinking-scope"
										customNoteTestId="crew-fm-style-thinking-custom-note"
									/>
									<FmScopeSelect<'comms' | 'all' | 'none'>
										theme={theme}
										label="Voice scope"
										value={flashMobDraft.voiceScope}
										options={['comms', 'all', 'none'] as const}
										onChange={(voiceScope) =>
											updateFlashMobDraft((prev) => ({ ...prev, voiceScope }))
										}
										disabled={!flashMobBridgeAvailable}
										testId="crew-fm-style-voice-scope"
										customNoteTestId="crew-fm-style-voice-custom-note"
									/>
									{(
										[
											[
												'Depth',
												flashMobDraft.depth,
												CREW_USER_STYLE_DEPTHS,
												'depth',
												'crew-fm-style-depth',
											],
											[
												'Skepticism',
												flashMobDraft.skepticism,
												CREW_USER_STYLE_SKEPTICISM_LEVELS,
												'skepticism',
												'crew-fm-style-skepticism',
											],
										] as const
									).map(([label, val, opts, key, testId]) => (
										<label key={key} className="space-y-1 text-2xs block">
											<span className="font-medium" style={{ color: theme.colors.textMain }}>
												{label}
											</span>
											<select
												value={val}
												disabled={!flashMobBridgeAvailable}
												onChange={(e) =>
													updateFlashMobDraft((prev) => ({ ...prev, [key]: e.target.value }))
												}
												className={FOCUS_INPUT_CLS}
												style={inputStyleFor(theme)}
												data-testid={testId}
											>
												{opts.map((o) => (
													<option key={o} value={o}>
														{o}
													</option>
												))}
											</select>
										</label>
									))}
								</div>

								<div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
									<FmNumberField
										theme={theme}
										field="maxDirectiveBytes"
										value={flashMobDraft.maxDirectiveBytes}
										onChange={(maxDirectiveBytes) =>
											updateFlashMobDraft((prev) => ({ ...prev, maxDirectiveBytes }))
										}
										disabled={!flashMobBridgeAvailable}
									/>
									{(
										[
											[
												'Tone',
												'tone',
												'e.g. crisp, direct, dry wit',
												'crew-fm-style-tone',
												CREW_FLASHMOB_USER_STYLE_BOUNDS.maxToneChars,
											],
											[
												'Avoid phrases',
												'avoidText',
												'synergy, leverage, delve',
												'crew-fm-style-avoid',
												undefined,
											],
										] as const
									).map(([label, key, placeholder, testId, maxLen]) => (
										<label key={key} className="space-y-1 text-2xs block">
											<span className="font-medium" style={{ color: theme.colors.textMain }}>
												{label}
											</span>
											<input
												type="text"
												maxLength={maxLen}
												value={flashMobDraft[key]}
												disabled={!flashMobBridgeAvailable}
												placeholder={placeholder}
												onChange={(e) =>
													updateFlashMobDraft((prev) => ({ ...prev, [key]: e.target.value }))
												}
												className={FOCUS_INPUT_CLS}
												style={inputStyleFor(theme)}
												data-testid={testId}
											/>
										</label>
									))}
								</div>

								<div className="flex flex-wrap items-center gap-4 pt-1">
									{(
										[
											[
												'Contractions',
												'useContractions',
												'Use contractions',
												'crew-fm-style-contractions',
											],
											['Bullets', 'useBullets', 'Use bullets', 'crew-fm-style-bullets'],
											['Emoji', 'useEmoji', 'Use emoji', 'crew-fm-style-emoji'],
										] as const
									).map(([label, key, ariaLabel, testId]) => (
										<div key={key} className="inline-flex items-center gap-2 text-2xs">
											<span style={{ color: theme.colors.textMain }}>{label}</span>
											<FlashMobToggle
												checked={flashMobDraft[key]}
												onChange={(val) => updateFlashMobDraft((prev) => ({ ...prev, [key]: val }))}
												theme={theme}
												ariaLabel={ariaLabel}
												testId={testId}
												disabled={!flashMobBridgeAvailable}
											/>
										</div>
									))}
								</div>
							</FmSubsection>

							{!flashMobValidation.ok && (
								<div
									className="rounded border px-2.5 py-1.5 space-y-0.5 text-2xs"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: errorColor,
										color: errorText,
									}}
									role="alert"
									data-testid="crew-fm-runtime-validation-errors"
								>
									{flashMobValidation.errors.map((err, idx) => (
										<div key={idx}>{err}</div>
									))}
								</div>
							)}

							{flashMobConfig && flashMobConfig.warnings.length > 0 && (
								<div
									className="rounded border px-2.5 py-1.5 space-y-0.5 text-2xs"
									style={{
										backgroundColor: warningTint,
										borderColor: warningColor,
										color: warningText,
									}}
									data-testid="crew-fm-runtime-warnings"
								>
									{flashMobConfig.warnings.map((warn, idx) => (
										<div key={idx}>{sanitizeBoardDisplayText(warn)}</div>
									))}
								</div>
							)}

							<div className="flex flex-wrap items-center justify-between gap-2">
								<button
									type="button"
									disabled={!flashMobBridgeAvailable || flashMobSaving || !flashMobValidation.ok}
									onClick={() => void handleSaveFlashMobConfig()}
									className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
									data-testid="crew-fm-runtime-save-btn"
								>
									{flashMobSaving && <Spinner size={12} color={theme.colors.accentForeground} />}
									{flashMobSaving ? 'Saving...' : 'Save CrewFlashMob Config'}
								</button>
								<div
									className="text-2xs"
									style={{
										color:
											flashMobStatus?.kind === 'error'
												? errorText
												: flashMobStatus?.kind === 'saved'
													? successText
													: theme.colors.textDim,
									}}
									role={flashMobStatus?.kind === 'error' ? 'alert' : 'status'}
									data-testid="crew-fm-runtime-status"
								>
									{flashMobSaving
										? 'Saving CrewFlashMob config...'
										: (flashMobStatus?.message ?? '')}
								</div>
							</div>
						</div>
					)}
				</div>
			</SectionCard>

			<SectionCard theme={theme} data-setting-id="encore-crew-status-bar">
				<ToggleSettingRow
					theme={theme}
					title={<span className="font-medium">Ambient Crew Footer Trigger</span>}
					description="Show a compact live-status Crew pill in the Left Bar footer when Crew FlashMobs are active."
					checked={settings?.showLiveStatusBarChip ?? true}
					onChange={(showLiveStatusBarChip) => void updateSettings({ showLiveStatusBarChip })}
					ariaLabel="Show ambient Crew footer trigger"
				/>
			</SectionCard>

			<SectionCard theme={theme} data-setting-id="encore-crew-chaos-drill" className="space-y-2.5">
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
						style={inputStyleFor(theme)}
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
							backgroundColor: theme.colors.bgSidebar,
							borderColor: chaosDrillReport.passed ? successColor : errorColor,
						}}
						data-testid="crew-settings-chaos-receipt"
					>
						<div className="flex items-center justify-between gap-2">
							<span
								className="inline-flex items-center gap-1.5 font-bold"
								style={{ color: chaosDrillReport.passed ? successText : errorText }}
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
			</SectionCard>
		</div>
	);
}
