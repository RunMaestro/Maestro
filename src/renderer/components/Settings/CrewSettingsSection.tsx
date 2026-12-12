/**
 * CrewSettingsSection - Settings body for Maestro Crew inside Settings -> Plugins (EncoreTab).
 *
 * Every control is wrapped in a `data-setting-id` matching `searchableSettingsEncore.ts`
 * so `searchableSettings.test.ts` registry/DOM parity passes 1:1.
 *
 * Embeds `CrewSetupCard` at the top so enabling Maestro Crew immediately shows read-only
 * readiness status and One-Click Install without silently mutating the user's machine.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { SegmentedControl } from '../ui/SegmentedControl';
import { ToggleSwitch, ToggleSwitchTrack } from '../ui/ToggleSwitch';
import { Spinner } from '../ui/Spinner';
import { useSettingsStore } from '../../stores/settingsStore';
import { getModalActions } from '../../stores/modalStore';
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

interface FlashMobConfigBridge {
	getFlashMobConfig?: () => Promise<CrewFlashMobRuntimeConfig>;
	updateFlashMobConfig?: (
		patch: CrewFlashMobRuntimeConfigPatch
	) => Promise<CrewFlashMobRuntimeConfig>;
}

function getFlashMobConfigBridge(): FlashMobConfigBridge | null {
	if (typeof window === 'undefined') return null;
	const crew = (window as unknown as { maestro?: { crew?: FlashMobConfigBridge } }).maestro?.crew;
	return crew ?? null;
}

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

function createDefaultFlashMobDraft(): FlashMobDraftState {
	return {
		defaultQuit: false,
		promptTimeoutSeconds: String(CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultPromptTimeoutSeconds),
		raiseStepTurns: String(CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultRaiseStepTurns),
		maxCapTurns: String(CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultMaxCapTurns),
		autoUpdateEnabled: true,
		autoUpdatePersonas: true,
		autoUpdateIntervalHours: String(CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.defaultIntervalHours),
		styleEnabled: false,
		thinkingScope: 'all',
		voiceScope: 'comms',
		depth: 'balanced',
		skepticism: 'medium',
		maxDirectiveBytes: String(CREW_FLASHMOB_USER_STYLE_BOUNDS.defaultDirectiveBytes),
		tone: '',
		avoidText: '',
		useContractions: true,
		useBullets: true,
		useEmoji: false,
	};
}

function draftFromFlashMobConfig(config: CrewFlashMobRuntimeConfig): FlashMobDraftState {
	const thinkingScope = Array.isArray(config.userStyle.scope.thinking)
		? [...config.userStyle.scope.thinking]
		: config.userStyle.scope.thinking;
	const voiceScope = Array.isArray(config.userStyle.scope.voice)
		? [...config.userStyle.scope.voice]
		: config.userStyle.scope.voice;
	return {
		defaultQuit: Boolean(config.turnCap.default_quit),
		promptTimeoutSeconds: String(config.turnCap.promptTimeoutSeconds),
		raiseStepTurns: String(config.turnCap.raiseStepTurns),
		maxCapTurns: String(config.turnCap.maxCapTurns),
		autoUpdateEnabled: Boolean(config.autoUpdate.enabled),
		autoUpdatePersonas: Boolean(config.autoUpdate.updatePersonas),
		autoUpdateIntervalHours: String(config.autoUpdate.intervalHours),
		styleEnabled: Boolean(config.userStyle.enabled),
		thinkingScope,
		voiceScope,
		depth: config.userStyle.thinkingStyle.depth,
		skepticism: config.userStyle.thinkingStyle.skepticism,
		maxDirectiveBytes: String(config.userStyle.maxDirectiveBytes),
		tone: config.userStyle.writingVoice.tone ?? '',
		avoidText: (config.userStyle.writingVoice.avoid ?? []).join(', '),
		useContractions: Boolean(config.userStyle.writingVoice.useContractions),
		useBullets: Boolean(config.userStyle.writingVoice.useBullets),
		useEmoji: Boolean(config.userStyle.writingVoice.useEmoji),
	};
}

function parseBoundedInt(
	raw: string,
	min: number,
	max: number,
	label: string
): { value: number | null; error: string | null } {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) {
		return { value: null, error: `${label} must be an integer between ${min} and ${max}.` };
	}
	const num = Number.parseInt(trimmed, 10);
	if (!Number.isFinite(num) || num < min || num > max) {
		return { value: null, error: `${label} must be between ${min} and ${max}.` };
	}
	return { value: num, error: null };
}

function FlashMobToggle({
	checked,
	onChange,
	theme,
	ariaLabel,
	testId,
	disabled = false,
}: {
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
			aria-checked={checked}
			aria-label={ariaLabel}
			disabled={disabled}
			data-testid={testId}
			onClick={() => {
				if (!disabled) onChange(!checked);
			}}
			className={`focus-ring rounded-full flex-shrink-0 ${
				disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
			}`}
		>
			<ToggleSwitchTrack checked={checked} theme={theme} size="sm" />
		</button>
	);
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
	const localInferenceProbe = useCrewStore((s) => s.localInferenceProbe);
	const localInferenceProbing = useCrewStore((s) => s.localInferenceProbing);
	const localInferenceError = useCrewStore((s) => s.localInferenceError);
	const probeLocalInference = useCrewStore((s) => s.probeLocalInference);
	const requestDraftSquad = useCrewStore((s) => s.requestDraftSquad);
	const setupBannerDismissed = useCrewStore((s) => s.setupBannerDismissed);
	const setSetupBannerDismissed = useCrewStore((s) => s.setSetupBannerDismissed);

	const [runningDrill, setRunningDrill] = useState(false);
	const [endpointDraft, setEndpointDraft] = useState('http://127.0.0.1:11434');
	const [modelDraft, setModelDraft] = useState('');
	const [localSaveError, setLocalSaveError] = useState<string | null>(null);
	const [promptDraft, setPromptDraft] = useState(DEFAULT_CREW_DIRECTIVE_TEMPLATE);
	const [promptSaveNotice, setPromptSaveNotice] = useState<string | null>(null);
	const [promptSaveError, setPromptSaveError] = useState<string | null>(null);
	const [flashMobExpanded, setFlashMobExpanded] = useState(false);
	const [flashMobConfig, setFlashMobConfig] = useState<CrewFlashMobRuntimeConfig | null>(null);
	const [flashMobDraft, setFlashMobDraft] = useState<FlashMobDraftState>(() =>
		createDefaultFlashMobDraft()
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
				if (cancelled) return;
				setFlashMobStatus({
					kind: 'error',
					message: sanitizeBoardDisplayText(
						err instanceof Error ? err.message : 'Could not load CrewFlashMob runtime config.'
					),
				});
			})
			.finally(() => {
				if (!cancelled) setFlashMobLoading(false);
			});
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
		if (customDraftDirectiveTemplate === undefined) return;
		setPromptDraft(customDraftDirectiveTemplate ?? DEFAULT_CREW_DIRECTIVE_TEMPLATE);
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

	const captureCurrentDraftIntent = useCallback((): {
		draftIntentSeq: number;
		activeDraft: CrewSquadDraft;
	} | null => {
		const state = useCrewStore.getState();
		if (!state.activeDraft) return null;
		return {
			draftIntentSeq: state.draftIntentSeq,
			activeDraft: state.activeDraft,
		};
	}, []);

	const refreshActiveDraftIfIntentCurrent = useCallback(
		async (captured: { draftIntentSeq: number; activeDraft: CrewSquadDraft } | null) => {
			if (!captured) return;
			const live = useCrewStore.getState();
			// Never resurrect or overwrite a draft that the user cleared or changed while
			// settings persistence was in flight.
			if (!live.activeDraft) return;
			if (live.draftIntentSeq !== captured.draftIntentSeq) return;
			if (live.activeDraft !== captured.activeDraft) return;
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

	const handleTogglePowerUserMode = useCallback(
		async (powerUserMode: boolean) => {
			setPromptSaveNotice(null);
			setPromptSaveError(null);
			const capturedDraftIntent = captureCurrentDraftIntent();
			await updateSettings({ powerUserMode });
			await refreshActiveDraftIfIntentCurrent(capturedDraftIntent);
		},
		[updateSettings, captureCurrentDraftIntent, refreshActiveDraftIfIntentCurrent]
	);

	const handleSaveCustomDirective = useCallback(async () => {
		setPromptSaveNotice(null);
		setPromptSaveError(null);
		if (!promptValidation.ok) {
			setPromptSaveError(promptValidation.errors[0] ?? 'Prompt failed guardrails.');
			return;
		}
		const trimmed = promptDraft.trim();
		const toPersist =
			trimmed === DEFAULT_CREW_DIRECTIVE_TEMPLATE ? null : promptValidation.normalized;
		const capturedDraftIntent = captureCurrentDraftIntent();
		const updated = await updateSettings({ customDraftDirectiveTemplate: toPersist });
		if (!updated) {
			setPromptSaveError('Could not save Crew prompt template.');
			return;
		}
		await refreshActiveDraftIfIntentCurrent(capturedDraftIntent);
		setPromptSaveNotice(
			toPersist ? 'Custom Crew directive saved.' : 'Using lean default directive.'
		);
	}, [
		promptDraft,
		promptValidation,
		updateSettings,
		captureCurrentDraftIntent,
		refreshActiveDraftIfIntentCurrent,
	]);

	const handleResetCustomDirective = useCallback(async () => {
		setPromptSaveNotice(null);
		setPromptSaveError(null);
		const capturedDraftIntent = captureCurrentDraftIntent();
		const updated = await updateSettings({ customDraftDirectiveTemplate: null });
		if (!updated) {
			setPromptSaveError('Could not reset Crew prompt template.');
			return;
		}
		setPromptDraft(DEFAULT_CREW_DIRECTIVE_TEMPLATE);
		await refreshActiveDraftIfIntentCurrent(capturedDraftIntent);
		setPromptSaveNotice('Reset to lean lazy-loading default.');
	}, [updateSettings, captureCurrentDraftIntent, refreshActiveDraftIfIntentCurrent]);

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
		const timeout = parseBoundedInt(
			flashMobDraft.promptTimeoutSeconds,
			CREW_FLASHMOB_TURN_CAP_BOUNDS.minPromptTimeoutSeconds,
			CREW_FLASHMOB_TURN_CAP_BOUNDS.maxPromptTimeoutSeconds,
			'Prompt timeout (s)'
		);
		if (timeout.error) errors.push(timeout.error);

		const raiseStep = parseBoundedInt(
			flashMobDraft.raiseStepTurns,
			CREW_FLASHMOB_TURN_CAP_BOUNDS.minRaiseStepTurns,
			CREW_FLASHMOB_TURN_CAP_BOUNDS.maxRaiseStepTurns,
			'Raise step (turns)'
		);
		if (raiseStep.error) errors.push(raiseStep.error);

		const maxCap = parseBoundedInt(
			flashMobDraft.maxCapTurns,
			CREW_FLASHMOB_TURN_CAP_BOUNDS.minMaxCapTurns,
			CREW_FLASHMOB_TURN_CAP_BOUNDS.maxMaxCapTurns,
			'Max turn cap'
		);
		if (maxCap.error) errors.push(maxCap.error);

		const intervalHours = parseBoundedInt(
			flashMobDraft.autoUpdateIntervalHours,
			CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.minIntervalHours,
			CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.maxIntervalHours,
			'Check interval (hours)'
		);
		if (intervalHours.error) errors.push(intervalHours.error);

		const maxDirectiveBytes = parseBoundedInt(
			flashMobDraft.maxDirectiveBytes,
			CREW_FLASHMOB_USER_STYLE_BOUNDS.minDirectiveBytes,
			CREW_FLASHMOB_USER_STYLE_BOUNDS.maxDirectiveBytes,
			'Max directive bytes'
		);
		if (maxDirectiveBytes.error) errors.push(maxDirectiveBytes.error);

		const tone = flashMobDraft.tone.trim();
		if (tone.length > CREW_FLASHMOB_USER_STYLE_BOUNDS.maxToneChars) {
			errors.push(
				`Tone must be ${CREW_FLASHMOB_USER_STYLE_BOUNDS.maxToneChars} characters or fewer.`
			);
		}

		const avoid = flashMobDraft.avoidText
			.split(',')
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
		if (avoid.length > CREW_FLASHMOB_USER_STYLE_BOUNDS.maxListItems) {
			errors.push(
				`Avoid phrases supports at most ${CREW_FLASHMOB_USER_STYLE_BOUNDS.maxListItems} entries.`
			);
		}

		return {
			ok: errors.length === 0,
			errors,
			parsed: {
				promptTimeoutSeconds:
					timeout.value ?? CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultPromptTimeoutSeconds,
				raiseStepTurns: raiseStep.value ?? CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultRaiseStepTurns,
				maxCapTurns: maxCap.value ?? CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultMaxCapTurns,
				intervalHours: intervalHours.value ?? CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.defaultIntervalHours,
				maxDirectiveBytes:
					maxDirectiveBytes.value ?? CREW_FLASHMOB_USER_STYLE_BOUNDS.defaultDirectiveBytes,
				tone,
				avoid,
			},
		};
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
			const patch: CrewFlashMobRuntimeConfigPatch = {
				turnCap: {
					default_quit: flashMobDraft.defaultQuit,
					promptTimeoutSeconds: flashMobValidation.parsed.promptTimeoutSeconds,
					raiseStepTurns: flashMobValidation.parsed.raiseStepTurns,
					maxCapTurns: flashMobValidation.parsed.maxCapTurns,
				},
				autoUpdate: {
					enabled: flashMobDraft.autoUpdateEnabled,
					updatePersonas: flashMobDraft.autoUpdatePersonas,
					intervalHours: flashMobValidation.parsed.intervalHours,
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
					maxDirectiveBytes: flashMobValidation.parsed.maxDirectiveBytes,
					thinkingStyle: {
						depth: flashMobDraft.depth,
						skepticism: flashMobDraft.skepticism,
					},
					writingVoice: {
						tone: flashMobValidation.parsed.tone,
						useContractions: flashMobDraft.useContractions,
						useBullets: flashMobDraft.useBullets,
						useEmoji: flashMobDraft.useEmoji,
						avoid: flashMobValidation.parsed.avoid,
					},
				},
			};
			const saved = await bridge.updateFlashMobConfig(patch);
			if (!mountedRef.current) return;
			setFlashMobConfig(saved);
			setFlashMobDraft(draftFromFlashMobConfig(saved));
			setFlashMobStatus({
				kind: 'saved',
				message: 'CrewFlashMob runtime config saved.',
			});
		} catch (err: unknown) {
			if (!mountedRef.current) return;
			setFlashMobStatus({
				kind: 'error',
				message: sanitizeBoardDisplayText(
					err instanceof Error ? err.message : 'Could not save CrewFlashMob runtime config.'
				),
			});
		} finally {
			if (mountedRef.current) {
				setFlashMobSaving(false);
			}
		}
	}, [flashMobDraft, flashMobSaving, flashMobValidation]);

	const localInference = settings?.localInference ?? {
		enabled: false,
		protocol: 'ollama' as CrewLocalInferenceProtocol,
		endpoint: 'http://127.0.0.1:11434',
		model: '',
	};

	const normalizeEndpointForCompare = (value: string): string => value.trim().replace(/\/+$/, '');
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
		normalizeEndpointForCompare(localInferenceProbe.endpoint) ===
			normalizeEndpointForCompare(effectiveEndpoint)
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
		const targetEndpointNorm = normalizeEndpointForCompare(targetEndpoint);
		const gen = ++probeGenerationRef.current;
		const res = await probeLocalInference({
			endpoint: targetEndpoint,
			protocol: targetProtocol,
			model: modelDraft.trim(),
		});
		if (probeGenerationRef.current !== gen) return;
		if (
			currentServerConfigRef.current.protocol !== targetProtocol ||
			normalizeEndpointForCompare(currentServerConfigRef.current.endpoint) !== targetEndpointNorm
		) {
			return;
		}
		if (
			res?.reachable &&
			res.protocol === targetProtocol &&
			normalizeEndpointForCompare(res.endpoint) === targetEndpointNorm
		) {
			const nextModel = modelDraft.trim() || res.models[0] || '';
			if (nextModel && nextModel !== modelDraft) {
				setModelDraft(nextModel);
			}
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
		const parts: string[] = [];
		if (au.installedVersion) {
			parts.push(`Installed: ${sanitizeBoardDisplayText(au.installedVersion)}`);
		}
		if (au.latestVersion) {
			parts.push(`Latest: ${sanitizeBoardDisplayText(au.latestVersion)}`);
		}
		if (au.lastCheckStatus) {
			parts.push(`Status: ${sanitizeBoardDisplayText(au.lastCheckStatus)}`);
		}
		return parts;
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

				{setupBannerDismissed && (
					<div
						className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded border text-xs"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-settings-restore-banner-row"
					>
						<span style={{ color: theme.colors.textDim }}>
							The Crew HQ setup readiness banner is currently hidden.
						</span>
						<button
							type="button"
							onClick={() => setSetupBannerDismissed(false)}
							className="px-2.5 py-1 rounded border text-2xs font-medium"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-settings-restore-banner-btn"
						>
							Show Banner in Crew HQ
						</button>
					</div>
				)}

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

			{/* Local Inference & AI Synthesis Provider */}
			<div
				data-setting-id="encore-crew-local-inference"
				className="rounded border p-3 space-y-3"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-settings-local-inference"
			>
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
							Route Crew AI Spotlight, Banter Polish, and Standup Polish to a loopback local server
							(Ollama or OpenAI-compatible, $0, zero tools) or a zero-tool Maestro CLI agent.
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
					<div className="space-y-2.5 pt-1 border-t" style={{ borderColor: theme.colors.border }}>
						<div className="flex flex-wrap items-center justify-between gap-2 pt-2">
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
									className="w-full px-2.5 py-1.5 rounded border text-xs font-mono focus-visible:outline-2 focus-visible:outline-offset-2"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
										outlineColor: theme.colors.accent,
									}}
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
											const nextModel = e.target.value;
											setModelDraft(nextModel);
											void handleLocalInferencePatch({ model: nextModel });
										}}
										className="w-full px-2.5 py-1.5 rounded border text-xs font-mono focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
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
										className="w-full px-2.5 py-1.5 rounded border text-xs font-mono focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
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
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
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
								className="rounded border px-2.5 py-1.5 text-2xs flex flex-wrap items-center justify-between gap-2"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: matchingProbe.reachable ? successColor : errorColor,
									color: matchingProbe.reachable ? successText : errorText,
								}}
								data-testid="crew-settings-local-probe-status"
							>
								<span>
									{matchingProbe.reachable
										? `Connected (${matchingProbe.protocol}) · ${matchingProbe.models.length} local model(s) · ${matchingProbe.latencyMs}ms`
										: sanitizeBoardDisplayText(
												matchingProbe.error ?? 'Local inference server unreachable'
											)}
								</span>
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
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								outlineColor: theme.colors.accent,
							}}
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

			{/* Power User Mode - Guarded Crew Prompt Customization */}
			<div
				data-setting-id="encore-crew-power-user"
				className="rounded border p-3 space-y-3"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-settings-power-user"
			>
				<div className="flex items-center justify-between gap-3">
					<div className="min-w-0 flex-1">
						<div
							className="text-sm font-medium flex items-center gap-1.5"
							style={{ color: theme.colors.textMain }}
						>
							<SlidersHorizontal
								className="w-3.5 h-3.5"
								style={{ color: theme.colors.accent }}
								aria-hidden="true"
							/>
							Power User Mode (Crew Prompt Customization)
						</div>
						<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Crew attaches a lean lazy-loading directive seamlessly on send without pasting text
							into your composer. Enable Power User Mode to customize that directive under strict
							token-budget and lazy-loading guardrails.
						</div>
					</div>
					<ToggleSwitch
						checked={settings?.powerUserMode ?? false}
						onChange={(enabled) => void handleTogglePowerUserMode(enabled)}
						theme={theme}
						ariaLabel="Enable Crew Power User Mode for prompt customization"
					/>
				</div>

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
								style={{
									color: promptValidation.ok ? theme.colors.textDim : errorText,
								}}
								data-testid="crew-power-user-budget"
							>
								~{promptValidation.estimatedTokens}/{MAX_CREW_DIRECTIVE_TEMPLATE_TOKENS} est. tokens
								· {promptValidation.charCount}/{MAX_CREW_DIRECTIVE_TEMPLATE_CHARS} chars ·{' '}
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
							className="w-full rounded border px-2.5 py-2 text-xs font-mono resize-y focus-visible:outline-2 focus-visible:outline-offset-2"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: promptValidation.ok ? theme.colors.border : errorColor,
								color: theme.colors.textMain,
								outlineColor: theme.colors.accent,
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
										backgroundColor: theme.colors.bgMain,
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
									backgroundColor: theme.colors.bgMain,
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
									backgroundColor: theme.colors.bgMain,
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
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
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

			{/* CrewFlashMob Runtime Controls (turn-cap.json, auto-update.json, user-style.json) */}
			<div
				className="rounded border p-3 space-y-3"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-settings-flashmob-runtime"
			>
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
							Configure turn-cap checkpoints, CLI/persona auto-update cadence, and zero-token style
							directives under $CREW_CONFIG_DIR.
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
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-fm-runtime-unavailable"
							>
								CrewFlashMob runtime configuration bridge is unavailable in this environment.
							</div>
						)}

						{/* Subsection 1: Turn-Cap Policy (turn-cap.json) */}
						<div
							className="rounded border p-2.5 space-y-2.5"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
						>
							<div className="flex items-center justify-between gap-2">
								<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									Turn-Cap Policy
								</div>
								<span className="text-2xs font-mono" style={{ color: theme.colors.textDim }}>
									turn-cap.json
								</span>
							</div>

							<div className="flex items-center justify-between gap-3">
								<div className="min-w-0 flex-1">
									<div className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
										Stop &amp; checkpoint on timeout (default_quit)
									</div>
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										When the turn-cap prompt expires, halt cleanly and write a checkpoint instead of
										auto-raising.
									</div>
								</div>
								<FlashMobToggle
									checked={flashMobDraft.defaultQuit}
									onChange={(defaultQuit) =>
										updateFlashMobDraft((prev) => ({ ...prev, defaultQuit }))
									}
									theme={theme}
									ariaLabel="Stop and checkpoint on timeout (default_quit)"
									testId="crew-fm-turncap-default-quit"
									disabled={!flashMobBridgeAvailable}
								/>
							</div>

							<div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Prompt timeout (s)
									</span>
									<input
										type="number"
										min={CREW_FLASHMOB_TURN_CAP_BOUNDS.minPromptTimeoutSeconds}
										max={CREW_FLASHMOB_TURN_CAP_BOUNDS.maxPromptTimeoutSeconds}
										value={flashMobDraft.promptTimeoutSeconds}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({
												...prev,
												promptTimeoutSeconds: e.target.value,
											}))
										}
										className="w-full px-2 py-1 rounded border text-xs font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-turncap-timeout"
									/>
									<span className="block" style={{ color: theme.colors.textDim }}>
										{CREW_FLASHMOB_TURN_CAP_BOUNDS.minPromptTimeoutSeconds}-
										{CREW_FLASHMOB_TURN_CAP_BOUNDS.maxPromptTimeoutSeconds}s
									</span>
								</label>

								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Raise step (turns)
									</span>
									<input
										type="number"
										min={CREW_FLASHMOB_TURN_CAP_BOUNDS.minRaiseStepTurns}
										max={CREW_FLASHMOB_TURN_CAP_BOUNDS.maxRaiseStepTurns}
										value={flashMobDraft.raiseStepTurns}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({
												...prev,
												raiseStepTurns: e.target.value,
											}))
										}
										className="w-full px-2 py-1 rounded border text-xs font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-turncap-raise-step"
									/>
									<span className="block" style={{ color: theme.colors.textDim }}>
										{CREW_FLASHMOB_TURN_CAP_BOUNDS.minRaiseStepTurns}-
										{CREW_FLASHMOB_TURN_CAP_BOUNDS.maxRaiseStepTurns} turns
									</span>
								</label>

								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Max turn cap
									</span>
									<input
										type="number"
										min={CREW_FLASHMOB_TURN_CAP_BOUNDS.minMaxCapTurns}
										max={CREW_FLASHMOB_TURN_CAP_BOUNDS.maxMaxCapTurns}
										value={flashMobDraft.maxCapTurns}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({
												...prev,
												maxCapTurns: e.target.value,
											}))
										}
										className="w-full px-2 py-1 rounded border text-xs font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-turncap-max-cap"
									/>
									<span className="block" style={{ color: theme.colors.textDim }}>
										{CREW_FLASHMOB_TURN_CAP_BOUNDS.minMaxCapTurns}-
										{CREW_FLASHMOB_TURN_CAP_BOUNDS.maxMaxCapTurns} turns
									</span>
								</label>
							</div>
						</div>

						{/* Subsection 2: CLI & Persona Auto-Update (auto-update.json) */}
						<div
							className="rounded border p-2.5 space-y-2.5"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
						>
							<div className="flex items-center justify-between gap-2">
								<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									CLI &amp; Persona Auto-Update
								</div>
								<span className="text-2xs font-mono" style={{ color: theme.colors.textDim }}>
									auto-update.json
								</span>
							</div>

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

							<div className="flex items-center justify-between gap-3">
								<div className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
									Enable 8-hour CLI auto-update
								</div>
								<FlashMobToggle
									checked={flashMobDraft.autoUpdateEnabled}
									onChange={(autoUpdateEnabled) =>
										updateFlashMobDraft((prev) => ({ ...prev, autoUpdateEnabled }))
									}
									theme={theme}
									ariaLabel="Enable 8-hour CLI auto-update"
									testId="crew-fm-autoupdate-enabled"
									disabled={!flashMobBridgeAvailable}
								/>
							</div>

							<div className="flex items-center justify-between gap-3">
								<div className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
									Auto-update installed Crew personas
								</div>
								<FlashMobToggle
									checked={flashMobDraft.autoUpdatePersonas}
									onChange={(autoUpdatePersonas) =>
										updateFlashMobDraft((prev) => ({ ...prev, autoUpdatePersonas }))
									}
									theme={theme}
									ariaLabel="Auto-update installed Crew personas"
									testId="crew-fm-autoupdate-personas"
									disabled={!flashMobBridgeAvailable}
								/>
							</div>

							<div className="flex flex-wrap items-center justify-between gap-2">
								<label className="flex items-center gap-2 text-2xs">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Check interval (hours)
									</span>
									<input
										type="number"
										min={CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.minIntervalHours}
										max={CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.maxIntervalHours}
										value={flashMobDraft.autoUpdateIntervalHours}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({
												...prev,
												autoUpdateIntervalHours: e.target.value,
											}))
										}
										className="w-20 px-2 py-1 rounded border text-xs font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-autoupdate-interval"
									/>
									<span style={{ color: theme.colors.textDim }}>
										({CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.minIntervalHours}-
										{CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.maxIntervalHours}h)
									</span>
								</label>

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
						</div>

						{/* Subsection 3: User Style & Thinking Profile (user-style.json) */}
						<div
							className="rounded border p-2.5 space-y-2.5"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
						>
							<div className="flex items-center justify-between gap-2">
								<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									User Style &amp; Thinking Profile
								</div>
								<span className="text-2xs font-mono" style={{ color: theme.colors.textDim }}>
									user-style.json
								</span>
							</div>

							<div className="flex items-center justify-between gap-3">
								<div className="min-w-0 flex-1">
									<div className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
										Enable zero-token style directives
									</div>
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										Inject compact thinking and writing-voice hints into Crew prompts within a
										strict byte cap.
									</div>
								</div>
								<FlashMobToggle
									checked={flashMobDraft.styleEnabled}
									onChange={(styleEnabled) =>
										updateFlashMobDraft((prev) => ({ ...prev, styleEnabled }))
									}
									theme={theme}
									ariaLabel="Enable zero-token style directives"
									testId="crew-fm-style-enabled"
									disabled={!flashMobBridgeAvailable}
								/>
							</div>

							<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Thinking scope
									</span>
									<select
										value={
											Array.isArray(flashMobDraft.thinkingScope)
												? CUSTOM_SCOPE_SENTINEL
												: flashMobDraft.thinkingScope
										}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) => {
											const next = e.target.value;
											if (next === 'all' || next === 'none') {
												updateFlashMobDraft((prev) => ({ ...prev, thinkingScope: next }));
											}
										}}
										className="w-full px-2 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-style-thinking-scope"
									>
										{Array.isArray(flashMobDraft.thinkingScope) && (
											<option value={CUSTOM_SCOPE_SENTINEL}>
												Custom personas (
												{sanitizeBoardDisplayText(flashMobDraft.thinkingScope.join(', '))})
											</option>
										)}
										<option value="all">all</option>
										<option value="none">none</option>
									</select>
									{Array.isArray(flashMobDraft.thinkingScope) && (
										<span
											className="block font-mono"
											style={{ color: theme.colors.textDim }}
											data-testid="crew-fm-style-thinking-custom-note"
										>
											Preserving custom personas (read-only):{' '}
											{sanitizeBoardDisplayText(flashMobDraft.thinkingScope.join(', '))}
										</span>
									)}
								</label>

								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Voice scope
									</span>
									<select
										value={
											Array.isArray(flashMobDraft.voiceScope)
												? CUSTOM_SCOPE_SENTINEL
												: flashMobDraft.voiceScope
										}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) => {
											const next = e.target.value;
											if (next === 'comms' || next === 'all' || next === 'none') {
												updateFlashMobDraft((prev) => ({ ...prev, voiceScope: next }));
											}
										}}
										className="w-full px-2 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-style-voice-scope"
									>
										{Array.isArray(flashMobDraft.voiceScope) && (
											<option value={CUSTOM_SCOPE_SENTINEL}>
												Custom personas (
												{sanitizeBoardDisplayText(flashMobDraft.voiceScope.join(', '))})
											</option>
										)}
										<option value="comms">comms</option>
										<option value="all">all</option>
										<option value="none">none</option>
									</select>
									{Array.isArray(flashMobDraft.voiceScope) && (
										<span
											className="block font-mono"
											style={{ color: theme.colors.textDim }}
											data-testid="crew-fm-style-voice-custom-note"
										>
											Preserving custom personas (read-only):{' '}
											{sanitizeBoardDisplayText(flashMobDraft.voiceScope.join(', '))}
										</span>
									)}
								</label>

								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Depth
									</span>
									<select
										value={flashMobDraft.depth}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({
												...prev,
												depth: e.target.value as CrewUserStyleDepthValue,
											}))
										}
										className="w-full px-2 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-style-depth"
									>
										{CREW_USER_STYLE_DEPTHS.map((d) => (
											<option key={d} value={d}>
												{d}
											</option>
										))}
									</select>
								</label>

								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Skepticism
									</span>
									<select
										value={flashMobDraft.skepticism}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({
												...prev,
												skepticism: e.target.value as CrewUserStyleSkepticismValue,
											}))
										}
										className="w-full px-2 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-style-skepticism"
									>
										{CREW_USER_STYLE_SKEPTICISM_LEVELS.map((level) => (
											<option key={level} value={level}>
												{level}
											</option>
										))}
									</select>
								</label>
							</div>

							<div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Max directive bytes
									</span>
									<input
										type="number"
										min={CREW_FLASHMOB_USER_STYLE_BOUNDS.minDirectiveBytes}
										max={CREW_FLASHMOB_USER_STYLE_BOUNDS.maxDirectiveBytes}
										value={flashMobDraft.maxDirectiveBytes}
										disabled={!flashMobBridgeAvailable}
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({
												...prev,
												maxDirectiveBytes: e.target.value,
											}))
										}
										className="w-full px-2 py-1 rounded border text-xs font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-style-max-bytes"
									/>
									<span className="block" style={{ color: theme.colors.textDim }}>
										{CREW_FLASHMOB_USER_STYLE_BOUNDS.minDirectiveBytes}-
										{CREW_FLASHMOB_USER_STYLE_BOUNDS.maxDirectiveBytes} bytes
									</span>
								</label>

								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Tone
									</span>
									<input
										type="text"
										maxLength={CREW_FLASHMOB_USER_STYLE_BOUNDS.maxToneChars}
										value={flashMobDraft.tone}
										disabled={!flashMobBridgeAvailable}
										placeholder="e.g. crisp, direct, dry wit"
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({ ...prev, tone: e.target.value }))
										}
										className="w-full px-2 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-style-tone"
									/>
								</label>

								<label className="space-y-1 text-2xs block">
									<span className="font-medium" style={{ color: theme.colors.textMain }}>
										Avoid phrases
									</span>
									<input
										type="text"
										value={flashMobDraft.avoidText}
										disabled={!flashMobBridgeAvailable}
										placeholder="synergy, leverage, delve"
										onChange={(e) =>
											updateFlashMobDraft((prev) => ({ ...prev, avoidText: e.target.value }))
										}
										className="w-full px-2 py-1 rounded border text-xs focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											outlineColor: theme.colors.accent,
										}}
										data-testid="crew-fm-style-avoid"
									/>
								</label>
							</div>

							<div className="flex flex-wrap items-center gap-4 pt-1">
								<div className="inline-flex items-center gap-2 text-2xs">
									<span style={{ color: theme.colors.textMain }}>Contractions</span>
									<FlashMobToggle
										checked={flashMobDraft.useContractions}
										onChange={(useContractions) =>
											updateFlashMobDraft((prev) => ({ ...prev, useContractions }))
										}
										theme={theme}
										ariaLabel="Use contractions"
										testId="crew-fm-style-contractions"
										disabled={!flashMobBridgeAvailable}
									/>
								</div>

								<div className="inline-flex items-center gap-2 text-2xs">
									<span style={{ color: theme.colors.textMain }}>Bullets</span>
									<FlashMobToggle
										checked={flashMobDraft.useBullets}
										onChange={(useBullets) =>
											updateFlashMobDraft((prev) => ({ ...prev, useBullets }))
										}
										theme={theme}
										ariaLabel="Use bullets"
										testId="crew-fm-style-bullets"
										disabled={!flashMobBridgeAvailable}
									/>
								</div>

								<div className="inline-flex items-center gap-2 text-2xs">
									<span style={{ color: theme.colors.textMain }}>Emoji</span>
									<FlashMobToggle
										checked={flashMobDraft.useEmoji}
										onChange={(useEmoji) => updateFlashMobDraft((prev) => ({ ...prev, useEmoji }))}
										theme={theme}
										ariaLabel="Use emoji"
										testId="crew-fm-style-emoji"
										disabled={!flashMobBridgeAvailable}
									/>
								</div>
							</div>
						</div>

						{!flashMobValidation.ok && (
							<div
								className="rounded border px-2.5 py-1.5 space-y-0.5 text-2xs"
								style={{
									backgroundColor: theme.colors.bgMain,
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
								{flashMobSaving ? 'Saving CrewFlashMob config...' : (flashMobStatus?.message ?? '')}
							</div>
						</div>
					</div>
				)}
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
			</div>
		</div>
	);
}
