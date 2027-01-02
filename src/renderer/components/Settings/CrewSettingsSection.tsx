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
	type LucideIcon,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { Theme } from '../../types';
import { transparentize } from '../../../shared/colorContrast';
import {
	CREW_FLASHMOB_AUTO_UPDATE_BOUNDS as AUTO_B,
	CREW_FLASHMOB_TURN_CAP_BOUNDS as TURN_B,
	CREW_FLASHMOB_USER_STYLE_BOUNDS as STYLE_B,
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
	CrewSettings,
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

type StatusMsg = { kind: 'saved' | 'error'; message: string } | null;
type NoticeTone = 'neutral' | 'success' | 'warning' | 'error';

const CUSTOM_SCOPE_SENTINEL = '__custom__';
const OLLAMA_EP = 'http://127.0.0.1:11434';
const OPENAI_EP = 'http://127.0.0.1:1234';
const FOCUS_CLS = 'focus-visible:outline-2 focus-visible:outline-offset-2';
const INPUT_CLS = `w-full px-2 py-1 rounded border text-xs ${FOCUS_CLS} disabled:opacity-50`;
const INLINE_NUM_CLS = `w-20 px-2 py-1 rounded border text-xs font-mono tabular-nums ${FOCUS_CLS} disabled:opacity-50`;

const SCOPE_OPTS: SegmentedOption<CrewWorkspaceScope>[] = [
	{ value: 'current', label: 'Current Workspace', shortLabel: 'Current' },
	{ value: 'all', label: 'All Workspaces', shortLabel: 'All' },
];
const BANTER_OPTS: SegmentedOption<CrewBanterLevel>[] = [
	{ value: 'off', label: 'Off' },
	{ value: 'playful', label: 'Playful' },
	{ value: 'unhinged-lite', label: 'Unhinged-Lite' },
];
const BACKEND_OPTS: SegmentedOption<'local' | 'cli'>[] = [
	{ value: 'local', label: 'Local Inference ($0)', shortLabel: 'Local' },
	{ value: 'cli', label: 'CLI Agent', shortLabel: 'CLI' },
];
const PROTOCOL_OPTS: SegmentedOption<CrewLocalInferenceProtocol>[] = [
	{ value: 'ollama', label: 'Ollama', shortLabel: 'Ollama' },
	{ value: 'openai_compatible', label: 'OpenAI-Compatible', shortLabel: 'OpenAI API' },
];
const CLI_PROVIDERS = [
	['auto', 'Auto (first zero-tool provider)'],
	['claude-code', 'Claude Code'],
	['antigravity', 'Antigravity'],
	['pi', 'Pi'],
	['omp', 'Oh My Pi'],
] as const;

type FlashMobBridge = {
	getFlashMobConfig?: () => Promise<CrewFlashMobRuntimeConfig>;
	updateFlashMobConfig?: (p: CrewFlashMobRuntimeConfigPatch) => Promise<CrewFlashMobRuntimeConfig>;
};

const getFlashMobBridge = (): FlashMobBridge | null =>
	typeof window === 'undefined'
		? null
		: ((window as unknown as { maestro?: { crew?: FlashMobBridge } }).maestro?.crew ?? null);

interface FlashMobDraft {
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

type FmNumKey =
	| 'promptTimeoutSeconds'
	| 'raiseStepTurns'
	| 'maxCapTurns'
	| 'autoUpdateIntervalHours'
	| 'maxDirectiveBytes';
type FmNumSpec = readonly [number, number, number, string, string, string];

const FM_NUMS: Record<FmNumKey, FmNumSpec> = {
	promptTimeoutSeconds: [
		TURN_B.minPromptTimeoutSeconds,
		TURN_B.maxPromptTimeoutSeconds,
		TURN_B.defaultPromptTimeoutSeconds,
		'Prompt timeout (s)',
		's',
		'crew-fm-turncap-timeout',
	],
	raiseStepTurns: [
		TURN_B.minRaiseStepTurns,
		TURN_B.maxRaiseStepTurns,
		TURN_B.defaultRaiseStepTurns,
		'Raise step (turns)',
		' turns',
		'crew-fm-turncap-raise-step',
	],
	maxCapTurns: [
		TURN_B.minMaxCapTurns,
		TURN_B.maxMaxCapTurns,
		TURN_B.defaultMaxCapTurns,
		'Max turn cap',
		' turns',
		'crew-fm-turncap-max-cap',
	],
	autoUpdateIntervalHours: [
		AUTO_B.minIntervalHours,
		AUTO_B.maxIntervalHours,
		AUTO_B.defaultIntervalHours,
		'Check interval (hours)',
		'h',
		'crew-fm-autoupdate-interval',
	],
	maxDirectiveBytes: [
		STYLE_B.minDirectiveBytes,
		STYLE_B.maxDirectiveBytes,
		STYLE_B.defaultDirectiveBytes,
		'Max directive bytes',
		' bytes',
		'crew-fm-style-max-bytes',
	],
};

const FM_TURN_FIELDS: readonly FmNumKey[] = [
	'promptTimeoutSeconds',
	'raiseStepTurns',
	'maxCapTurns',
];
const FM_AUTO_TOGGLES = [
	['autoUpdateEnabled', 'Enable 8-hour CLI auto-update', 'crew-fm-autoupdate-enabled'],
	['autoUpdatePersonas', 'Auto-update installed Crew personas', 'crew-fm-autoupdate-personas'],
] as const;
const FM_SCOPE_FIELDS = [
	[
		'thinkingScope',
		'Thinking scope',
		['all', 'none'] as const,
		'crew-fm-style-thinking-scope',
		'crew-fm-style-thinking-custom-note',
	],
	[
		'voiceScope',
		'Voice scope',
		['comms', 'all', 'none'] as const,
		'crew-fm-style-voice-scope',
		'crew-fm-style-voice-custom-note',
	],
] as const;
const FM_STYLE_SELECTS = [
	['Depth', 'depth', CREW_USER_STYLE_DEPTHS, 'crew-fm-style-depth'],
	['Skepticism', 'skepticism', CREW_USER_STYLE_SKEPTICISM_LEVELS, 'crew-fm-style-skepticism'],
] as const;
const FM_STYLE_TEXTS = [
	['Tone', 'tone', 'e.g. crisp, direct, dry wit', 'crew-fm-style-tone', STYLE_B.maxToneChars],
	['Avoid phrases', 'avoidText', 'synergy, leverage, delve', 'crew-fm-style-avoid', undefined],
] as const;
const FM_STYLE_TOGGLES = [
	['Contractions', 'useContractions', 'Use contractions', 'crew-fm-style-contractions'],
	['Bullets', 'useBullets', 'Use bullets', 'crew-fm-style-bullets'],
	['Emoji', 'useEmoji', 'Use emoji', 'crew-fm-style-emoji'],
] as const;

const cloneScope = <T extends string>(s: T | string[]): T | string[] =>
	Array.isArray(s) ? [...s] : s;
const normEp = (v: string) => v.trim().replace(/\/+$/, '');

const draftFromFmConfig = (c?: CrewFlashMobRuntimeConfig | null): FlashMobDraft => ({
	defaultQuit: Boolean(c?.turnCap.default_quit ?? false),
	promptTimeoutSeconds: String(c?.turnCap.promptTimeoutSeconds ?? FM_NUMS.promptTimeoutSeconds[2]),
	raiseStepTurns: String(c?.turnCap.raiseStepTurns ?? FM_NUMS.raiseStepTurns[2]),
	maxCapTurns: String(c?.turnCap.maxCapTurns ?? FM_NUMS.maxCapTurns[2]),
	autoUpdateEnabled: Boolean(c?.autoUpdate.enabled ?? true),
	autoUpdatePersonas: Boolean(c?.autoUpdate.updatePersonas ?? true),
	autoUpdateIntervalHours: String(
		c?.autoUpdate.intervalHours ?? FM_NUMS.autoUpdateIntervalHours[2]
	),
	styleEnabled: Boolean(c?.userStyle.enabled ?? false),
	thinkingScope: cloneScope(c?.userStyle.scope.thinking ?? 'all'),
	voiceScope: cloneScope(c?.userStyle.scope.voice ?? 'comms'),
	depth: c?.userStyle.thinkingStyle.depth ?? 'balanced',
	skepticism: c?.userStyle.thinkingStyle.skepticism ?? 'medium',
	maxDirectiveBytes: String(c?.userStyle.maxDirectiveBytes ?? FM_NUMS.maxDirectiveBytes[2]),
	tone: c?.userStyle.writingVoice.tone ?? '',
	avoidText: (c?.userStyle.writingVoice.avoid ?? []).join(', '),
	useContractions: Boolean(c?.userStyle.writingVoice.useContractions ?? true),
	useBullets: Boolean(c?.userStyle.writingVoice.useBullets ?? true),
	useEmoji: Boolean(c?.userStyle.writingVoice.useEmoji ?? false),
});

function validateFmDraft(draft: FlashMobDraft) {
	const errors: string[] = [];
	const nums = {} as Record<FmNumKey, number>;
	for (const key of Object.keys(FM_NUMS) as FmNumKey[]) {
		const [min, max, def, label] = FM_NUMS[key];
		const raw = draft[key].trim();
		const num = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
		if (!Number.isFinite(num) || num < min || num > max) {
			errors.push(`${label} must be between ${min} and ${max}.`);
			nums[key] = def;
		} else {
			nums[key] = num;
		}
	}
	const tone = draft.tone.trim();
	if (tone.length > STYLE_B.maxToneChars) {
		errors.push(`Tone must be ${STYLE_B.maxToneChars} characters or fewer.`);
	}
	const avoid = draft.avoidText
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (avoid.length > STYLE_B.maxListItems) {
		errors.push(`Avoid phrases supports at most ${STYLE_B.maxListItems} entries.`);
	}
	return { ok: errors.length === 0, errors, parsed: { ...nums, tone, avoid } };
}

function buildFmPatch(
	d: FlashMobDraft,
	p: ReturnType<typeof validateFmDraft>['parsed']
): CrewFlashMobRuntimeConfigPatch {
	return {
		turnCap: {
			default_quit: d.defaultQuit,
			promptTimeoutSeconds: p.promptTimeoutSeconds,
			raiseStepTurns: p.raiseStepTurns,
			maxCapTurns: p.maxCapTurns,
		},
		autoUpdate: {
			enabled: d.autoUpdateEnabled,
			updatePersonas: d.autoUpdatePersonas,
			intervalHours: p.autoUpdateIntervalHours,
		},
		userStyle: {
			enabled: d.styleEnabled,
			scope: { thinking: cloneScope(d.thinkingScope), voice: cloneScope(d.voiceScope) },
			maxDirectiveBytes: p.maxDirectiveBytes,
			thinkingStyle: { depth: d.depth, skepticism: d.skepticism },
			writingVoice: {
				tone: p.tone,
				useContractions: d.useContractions,
				useBullets: d.useBullets,
				useEmoji: d.useEmoji,
				avoid: p.avoid,
			},
		},
	};
}

const buildPalette = (theme: Theme, cb: boolean) => {
	const warning = getCrewSemanticColor('warning', theme, cb);
	return {
		success: getCrewSemanticColor('success', theme, cb),
		warning,
		error: getCrewSemanticColor('error', theme, cb),
		successText: getCrewSemanticTextColor('success', theme, cb),
		warningText: getCrewSemanticTextColor('warning', theme, cb),
		errorText: getCrewSemanticTextColor('error', theme, cb),
		accentText: getCrewSemanticTextColor('accent', theme, cb),
		warningTint: transparentize(warning, theme.colors.bgMain, 0.14),
	};
};
type Palette = ReturnType<typeof buildPalette>;

const noticeStyle = (theme: Theme, pal: Palette, tone: NoticeTone = 'neutral') =>
	tone === 'warning'
		? { backgroundColor: pal.warningTint, borderColor: pal.warning, color: pal.warningText }
		: tone === 'error'
			? { backgroundColor: theme.colors.bgSidebar, borderColor: pal.error, color: pal.errorText }
			: tone === 'success'
				? {
						backgroundColor: theme.colors.bgSidebar,
						borderColor: pal.success,
						color: pal.successText,
					}
				: {
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					};

const inputStyle = (theme: Theme) => ({
	backgroundColor: theme.colors.bgSidebar,
	borderColor: theme.colors.border,
	color: theme.colors.textMain,
	outlineColor: theme.colors.accent,
});

const accentBtnStyle = (theme: Theme) => ({
	backgroundColor: theme.colors.accent,
	color: theme.colors.accentForeground,
});

function IconTitle(p: { theme: Theme; icon: LucideIcon; children: ReactNode }) {
	const Icon = p.icon;
	return (
		<span className="inline-flex items-center gap-1.5 font-medium">
			<Icon className="w-3.5 h-3.5 shrink-0" style={{ color: p.theme.colors.accent }} aria-hidden />
			{p.children}
		</span>
	);
}

function SegmentedRow<T extends string>(p: {
	theme: Theme;
	title: ReactNode;
	description?: string;
	value: T;
	onChange: (next: T) => void;
	ariaLabel: string;
	testId: string;
	options: SegmentedOption<T>[];
}) {
	return (
		<div
			className={`flex flex-wrap ${p.description ? 'items-start' : 'items-center'} justify-between gap-2.5`}
		>
			<div className="min-w-0 flex-1">
				<div
					className={p.description ? 'text-sm font-medium' : 'text-xs font-medium'}
					style={{ color: p.theme.colors.textMain }}
				>
					{p.title}
				</div>
				{p.description && (
					<div className="text-xs mt-0.5" style={{ color: p.theme.colors.textDim }}>
						{p.description}
					</div>
				)}
			</div>
			<SegmentedControl<T>
				value={p.value}
				onChange={p.onChange}
				theme={p.theme}
				ariaLabel={p.ariaLabel}
				testId={p.testId}
				options={p.options}
			/>
		</div>
	);
}

function FmSwitch(p: {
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
			className={`focus-ring rounded-full flex-shrink-0 ${p.disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
		>
			<ToggleSwitchTrack checked={p.checked} theme={p.theme} size="sm" />
		</button>
	);
}

function FlashMobRuntimeCard(p: { theme: Theme; palette: Palette; isOpen: boolean }) {
	const { theme, palette, isOpen } = p;
	const [expanded, setExpanded] = useState(false);
	const [config, setConfig] = useState<CrewFlashMobRuntimeConfig | null>(null);
	const [draft, setDraft] = useState<FlashMobDraft>(() => draftFromFmConfig());
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [status, setStatus] = useState<StatusMsg>(null);
	const [bridgeAvailable, setBridgeAvailable] = useState(() =>
		Boolean(getFlashMobBridge()?.getFlashMobConfig)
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
		const bridge = getFlashMobBridge();
		if (!bridge?.getFlashMobConfig) {
			setBridgeAvailable(false);
			return;
		}
		setBridgeAvailable(true);
		let cancelled = false;
		setLoading(true);
		void bridge
			.getFlashMobConfig()
			.then((cfg) => {
				if (cancelled) return;
				setConfig(cfg);
				setDraft(draftFromFmConfig(cfg));
				setStatus(null);
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setStatus({
						kind: 'error',
						message: sanitizeBoardDisplayText(
							err instanceof Error ? err.message : 'Could not load CrewFlashMob runtime config.'
						),
					});
				}
			})
			.finally(() => !cancelled && setLoading(false));
		return () => {
			cancelled = true;
		};
	}, [isOpen]);

	const setField = useCallback(<K extends keyof FlashMobDraft>(key: K, value: FlashMobDraft[K]) => {
		setDraft((prev) => ({ ...prev, [key]: value }));
		setStatus(null);
	}, []);

	const validation = useMemo(() => validateFmDraft(draft), [draft]);
	const autoUpdateStatus = useMemo(() => {
		const au = config?.autoUpdate;
		if (!au) return '';
		return [
			au.installedVersion && `Installed: ${sanitizeBoardDisplayText(au.installedVersion)}`,
			au.latestVersion && `Latest: ${sanitizeBoardDisplayText(au.latestVersion)}`,
			au.lastCheckStatus && `Status: ${sanitizeBoardDisplayText(au.lastCheckStatus)}`,
		]
			.filter(Boolean)
			.join(' · ');
	}, [config?.autoUpdate]);

	const handleSave = useCallback(async () => {
		if (saving) return;
		if (!validation.ok) {
			setStatus({
				kind: 'error',
				message: validation.errors[0] ?? 'Fix validation errors before saving.',
			});
			return;
		}
		const bridge = getFlashMobBridge();
		if (!bridge?.updateFlashMobConfig) {
			setStatus({
				kind: 'error',
				message: 'CrewFlashMob runtime config API is unavailable in this environment.',
			});
			return;
		}
		setSaving(true);
		setStatus(null);
		try {
			const saved = await bridge.updateFlashMobConfig(buildFmPatch(draft, validation.parsed));
			if (!mountedRef.current) return;
			setConfig(saved);
			setDraft(draftFromFmConfig(saved));
			setStatus({ kind: 'saved', message: 'CrewFlashMob runtime config saved.' });
		} catch (err: unknown) {
			if (mountedRef.current) {
				setStatus({
					kind: 'error',
					message: sanitizeBoardDisplayText(
						err instanceof Error ? err.message : 'Could not save CrewFlashMob runtime config.'
					),
				});
			}
		} finally {
			if (mountedRef.current) setSaving(false);
		}
	}, [draft, saving, validation]);

	const disabled = !bridgeAvailable;
	const inpStyle = inputStyle(theme);
	const subsection = (title: string, filename: string, body: ReactNode) => (
		<SectionCard theme={theme} className="p-2.5 space-y-2.5">
			<div className="flex items-center justify-between gap-2">
				<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
					{title}
				</div>
				<span className="text-2xs font-mono" style={{ color: theme.colors.textDim }}>
					{filename}
				</span>
			</div>
			{body}
		</SectionCard>
	);
	const toggleRow = (
		key: 'defaultQuit' | 'autoUpdateEnabled' | 'autoUpdatePersonas' | 'styleEnabled',
		title: string,
		testId: string,
		desc?: string,
		ariaLabel = title
	) => (
		<div key={key} className="flex items-center justify-between gap-3">
			<div className="min-w-0 flex-1">
				<div className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
					{title}
				</div>
				{desc && (
					<div className="text-2xs" style={{ color: theme.colors.textDim }}>
						{desc}
					</div>
				)}
			</div>
			<FmSwitch
				checked={draft[key]}
				onChange={(v) => setField(key, v)}
				theme={theme}
				ariaLabel={ariaLabel}
				testId={testId}
				disabled={disabled}
			/>
		</div>
	);
	const numField = (field: FmNumKey, inline = false) => {
		const [min, max, , label, unit, testId] = FM_NUMS[field];
		return (
			<label
				key={field}
				className={inline ? 'flex items-center gap-2 text-2xs' : 'space-y-1 text-2xs block'}
			>
				<span className="font-medium" style={{ color: theme.colors.textMain }}>
					{label}
				</span>
				<input
					type="number"
					min={min}
					max={max}
					value={draft[field]}
					disabled={disabled}
					onChange={(e) => setField(field, e.target.value)}
					className={inline ? INLINE_NUM_CLS : `${INPUT_CLS} font-mono tabular-nums`}
					style={inpStyle}
					data-testid={testId}
				/>
				<span className={inline ? undefined : 'block'} style={{ color: theme.colors.textDim }}>
					{inline ? `(${min}-${max}${unit})` : `${min}-${max}${unit}`}
				</span>
			</label>
		);
	};

	return (
		<SectionCard theme={theme} data-setting-id="encore-crew-flashmob-runtime">
			<div className="space-y-3" data-testid="crew-settings-flashmob-runtime">
				<button
					type="button"
					onClick={() => setExpanded((prev) => !prev)}
					aria-expanded={expanded}
					className={`card-button w-full flex items-center justify-between gap-3 text-left ${FOCUS_CLS} rounded`}
					style={{ outlineColor: theme.colors.accent }}
					data-testid="crew-fm-runtime-toggle"
				>
					<div className="min-w-0 flex-1">
						<div
							className="text-sm font-medium flex flex-wrap items-center gap-1.5"
							style={{ color: theme.colors.textMain }}
						>
							<IconTitle theme={theme} icon={Terminal}>
								<span>CrewFlashMob Runtime Controls</span>
							</IconTitle>
							{config?.enclaveBlockedAutoUpdate && (
								<span
									className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium"
									style={noticeStyle(theme, palette, 'warning')}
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
						{loading && <Spinner size={12} color={theme.colors.accent} />}
						{expanded ? (
							<ChevronDown className="w-4 h-4" aria-hidden />
						) : (
							<ChevronRight className="w-4 h-4" aria-hidden />
						)}
					</span>
				</button>

				{expanded && (
					<div className="space-y-3 pt-2.5 border-t" style={{ borderColor: theme.colors.border }}>
						{disabled && (
							<div
								className="rounded border px-2.5 py-2 text-2xs"
								style={noticeStyle(theme, palette)}
								data-testid="crew-fm-runtime-unavailable"
							>
								CrewFlashMob runtime configuration bridge is unavailable in this environment.
							</div>
						)}

						{subsection(
							'Turn-Cap Policy',
							'turn-cap.json',
							<>
								{toggleRow(
									'defaultQuit',
									'Stop & checkpoint on timeout (default_quit)',
									'crew-fm-turncap-default-quit',
									'When the turn-cap prompt expires, halt cleanly and write a checkpoint instead of auto-raising.',
									'Stop and checkpoint on timeout (default_quit)'
								)}
								<div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
									{FM_TURN_FIELDS.map((f) => numField(f))}
								</div>
							</>
						)}

						{subsection(
							'CLI & Persona Auto-Update',
							'auto-update.json',
							<>
								{config?.enclaveBlockedAutoUpdate && (
									<div
										className="rounded border px-2.5 py-1.5 text-2xs flex items-center gap-1.5"
										style={noticeStyle(theme, palette, 'warning')}
										role="status"
										data-testid="crew-fm-autoupdate-enclave-notice"
									>
										<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden />
										<span className="font-medium">Blocked by CREW_ENCLAVE / offline policy</span>
									</div>
								)}
								{FM_AUTO_TOGGLES.map(([key, title, testId]) => toggleRow(key, title, testId))}
								<div className="flex flex-wrap items-center justify-between gap-2">
									{numField('autoUpdateIntervalHours', true)}
									{autoUpdateStatus && (
										<div
											className="text-2xs font-mono"
											style={{ color: theme.colors.textDim }}
											data-testid="crew-fm-autoupdate-status"
										>
											{autoUpdateStatus}
										</div>
									)}
								</div>
							</>
						)}

						{subsection(
							'User Style & Thinking Profile',
							'user-style.json',
							<>
								{toggleRow(
									'styleEnabled',
									'Enable zero-token style directives',
									'crew-fm-style-enabled',
									'Inject compact thinking and writing-voice hints into Crew prompts within a strict byte cap.'
								)}
								<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
									{FM_SCOPE_FIELDS.map(([key, label, opts, testId, noteId]) => {
										const val = draft[key];
										const isCustom = Array.isArray(val);
										const customLabel = isCustom ? sanitizeBoardDisplayText(val.join(', ')) : '';
										return (
											<label key={key} className="space-y-1 text-2xs block">
												<span className="font-medium" style={{ color: theme.colors.textMain }}>
													{label}
												</span>
												<select
													value={isCustom ? CUSTOM_SCOPE_SENTINEL : val}
													disabled={disabled}
													onChange={(e) => {
														if ((opts as readonly string[]).includes(e.target.value)) {
															setField(key, e.target.value as FlashMobDraft[typeof key]);
														}
													}}
													className={INPUT_CLS}
													style={inpStyle}
													data-testid={testId}
												>
													{isCustom && (
														<option value={CUSTOM_SCOPE_SENTINEL}>
															Custom personas ({customLabel})
														</option>
													)}
													{opts.map((o) => (
														<option key={o} value={o}>
															{o}
														</option>
													))}
												</select>
												{isCustom && (
													<span
														className="block font-mono"
														style={{ color: theme.colors.textDim }}
														data-testid={noteId}
													>
														Preserving custom personas (read-only): {customLabel}
													</span>
												)}
											</label>
										);
									})}
									{FM_STYLE_SELECTS.map(([label, key, opts, testId]) => (
										<label key={key} className="space-y-1 text-2xs block">
											<span className="font-medium" style={{ color: theme.colors.textMain }}>
												{label}
											</span>
											<select
												value={draft[key]}
												disabled={disabled}
												onChange={(e) => setField(key, e.target.value as FlashMobDraft[typeof key])}
												className={INPUT_CLS}
												style={inpStyle}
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
									{numField('maxDirectiveBytes')}
									{FM_STYLE_TEXTS.map(([label, key, placeholder, testId, maxLen]) => (
										<label key={key} className="space-y-1 text-2xs block">
											<span className="font-medium" style={{ color: theme.colors.textMain }}>
												{label}
											</span>
											<input
												type="text"
												maxLength={maxLen}
												value={draft[key]}
												disabled={disabled}
												placeholder={placeholder}
												onChange={(e) => setField(key, e.target.value)}
												className={INPUT_CLS}
												style={inpStyle}
												data-testid={testId}
											/>
										</label>
									))}
								</div>
								<div className="flex flex-wrap items-center gap-4 pt-1">
									{FM_STYLE_TOGGLES.map(([label, key, ariaLabel, testId]) => (
										<div key={key} className="inline-flex items-center gap-2 text-2xs">
											<span style={{ color: theme.colors.textMain }}>{label}</span>
											<FmSwitch
												checked={draft[key]}
												onChange={(v) => setField(key, v)}
												theme={theme}
												ariaLabel={ariaLabel}
												testId={testId}
												disabled={disabled}
											/>
										</div>
									))}
								</div>
							</>
						)}

						{!validation.ok && (
							<div
								className="rounded border px-2.5 py-1.5 space-y-0.5 text-2xs"
								style={noticeStyle(theme, palette, 'error')}
								role="alert"
								data-testid="crew-fm-runtime-validation-errors"
							>
								{validation.errors.map((err, i) => (
									<div key={i}>{err}</div>
								))}
							</div>
						)}

						{config && config.warnings.length > 0 && (
							<div
								className="rounded border px-2.5 py-1.5 space-y-0.5 text-2xs"
								style={noticeStyle(theme, palette, 'warning')}
								data-testid="crew-fm-runtime-warnings"
							>
								{config.warnings.map((w, i) => (
									<div key={i}>{sanitizeBoardDisplayText(w)}</div>
								))}
							</div>
						)}

						<div className="flex flex-wrap items-center justify-between gap-2">
							<button
								type="button"
								disabled={disabled || saving || !validation.ok}
								onClick={() => void handleSave()}
								className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
								style={accentBtnStyle(theme)}
								data-testid="crew-fm-runtime-save-btn"
							>
								{saving && <Spinner size={12} color={theme.colors.accentForeground} />}
								{saving ? 'Saving...' : 'Save CrewFlashMob Config'}
							</button>
							<div
								className="text-2xs"
								style={{
									color:
										status?.kind === 'error'
											? palette.errorText
											: status?.kind === 'saved'
												? palette.successText
												: theme.colors.textDim,
								}}
								role={status?.kind === 'error' ? 'alert' : 'status'}
								data-testid="crew-fm-runtime-status"
							>
								{saving ? 'Saving CrewFlashMob config...' : (status?.message ?? '')}
							</div>
						</div>
					</div>
				)}
			</div>
		</SectionCard>
	);
}

export function CrewSettingsSection({ theme, isOpen = true }: CrewSettingsSectionProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const crew = useCrewStore(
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
	const { settings, updateSettings } = crew;

	const [runningDrill, setRunningDrill] = useState(false);
	const [endpointDraft, setEndpointDraft] = useState(OLLAMA_EP);
	const [modelDraft, setModelDraft] = useState('');
	const [localSaveError, setLocalSaveError] = useState<string | null>(null);
	const [promptDraft, setPromptDraft] = useState(DEFAULT_CREW_DIRECTIVE_TEMPLATE);
	const [promptStatus, setPromptStatus] = useState<StatusMsg>(null);

	useEffect(() => {
		if (!isOpen) return;
		void crew.loadSettings();
		void crew.loadPosture();
	}, [isOpen, crew.loadSettings, crew.loadPosture]);

	useEffect(() => {
		if (!settings?.localInference) return;
		setEndpointDraft(settings.localInference.endpoint);
		setModelDraft(settings.localInference.model);
	}, [settings?.localInference?.endpoint, settings?.localInference?.model]);

	const customTemplate = settings?.customDraftDirectiveTemplate;
	useEffect(() => {
		if (customTemplate !== undefined)
			setPromptDraft(customTemplate ?? DEFAULT_CREW_DIRECTIVE_TEMPLATE);
	}, [customTemplate]);

	const promptValidation = useMemo(() => validateCrewDirectiveTemplate(promptDraft), [promptDraft]);
	const promptPreview = useMemo(
		() =>
			renderCrewDirectiveLine(promptValidation.ok ? promptValidation.normalized : null, {
				personas: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
				autonomy: crew.posture?.autonomy ?? 'critical-only',
				verify: 'full_3_gate_flashmob',
				preset: 'founding-5',
				waves: 1,
				mode: 'composer',
			}),
		[promptValidation.ok, promptValidation.normalized, crew.posture?.autonomy]
	);

	const updateDraftSetting = useCallback(
		async (
			patch: Partial<CrewSettings>,
			opts?: { onSaved?: () => void; savedMessage?: string; errorMessage?: string }
		) => {
			setPromptStatus(null);
			const s = useCrewStore.getState();
			const captured: { seq: number; draft: CrewSquadDraft } | null = s.activeDraft
				? { seq: s.draftIntentSeq, draft: s.activeDraft }
				: null;
			if (!(await updateSettings(patch))) {
				if (opts?.errorMessage) setPromptStatus({ kind: 'error', message: opts.errorMessage });
				return;
			}
			opts?.onSaved?.();
			if (captured) {
				const live = useCrewStore.getState();
				if (
					live.activeDraft &&
					live.draftIntentSeq === captured.seq &&
					live.activeDraft === captured.draft
				) {
					await crew.requestDraftSquad({
						presetId: live.activeDraft.presetId,
						personas: live.activeDraft.personas,
						targetMode: live.activeDraft.targetMode,
						...(live.activeDraft.workspaceHash
							? { workspaceHash: live.activeDraft.workspaceHash }
							: {}),
					});
				}
			}
			if (opts?.savedMessage) setPromptStatus({ kind: 'saved', message: opts.savedMessage });
		},
		[updateSettings, crew.requestDraftSquad]
	);

	const handleSaveDirective = useCallback(async () => {
		if (!promptValidation.ok) {
			setPromptStatus({
				kind: 'error',
				message: promptValidation.errors[0] ?? 'Prompt failed guardrails.',
			});
			return;
		}
		const toPersist =
			promptDraft.trim() === DEFAULT_CREW_DIRECTIVE_TEMPLATE ? null : promptValidation.normalized;
		await updateDraftSetting(
			{ customDraftDirectiveTemplate: toPersist },
			{
				savedMessage: toPersist ? 'Custom Crew directive saved.' : 'Using lean default directive.',
				errorMessage: 'Could not save Crew prompt template.',
			}
		);
	}, [promptDraft, promptValidation, updateDraftSetting]);

	const handleRunChaosDrill = useCallback(async () => {
		if (runningDrill) return;
		setRunningDrill(true);
		try {
			await crew.runChaosDrill();
		} finally {
			setRunningDrill(false);
		}
	}, [runningDrill, crew.runChaosDrill]);

	const localInf = settings?.localInference ?? {
		enabled: false,
		protocol: 'ollama' as CrewLocalInferenceProtocol,
		endpoint: OLLAMA_EP,
		model: '',
	};
	const effectiveEndpoint = endpointDraft.trim() || localInf.endpoint;
	const probeGenRef = useRef(0);
	const serverCfgRef = useRef({ protocol: localInf.protocol, endpoint: effectiveEndpoint });
	serverCfgRef.current = { protocol: localInf.protocol, endpoint: effectiveEndpoint };

	const matchingProbe =
		crew.localInferenceProbe &&
		crew.localInferenceProbe.protocol === localInf.protocol &&
		normEp(crew.localInferenceProbe.endpoint) === normEp(effectiveEndpoint)
			? crew.localInferenceProbe
			: null;

	const patchLocalInference = useCallback(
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

	const handleProtocolChange = useCallback(
		(protocol: CrewLocalInferenceProtocol) => {
			const trimmed = endpointDraft.trim();
			const nextEndpoint =
				protocol === 'openai_compatible' && trimmed === OLLAMA_EP
					? OPENAI_EP
					: protocol === 'ollama' && trimmed === OPENAI_EP
						? OLLAMA_EP
						: trimmed || localInf.endpoint;
			probeGenRef.current += 1;
			serverCfgRef.current = { protocol, endpoint: nextEndpoint };
			setEndpointDraft(nextEndpoint);
			void patchLocalInference({ protocol, endpoint: nextEndpoint });
		},
		[endpointDraft, localInf.endpoint, patchLocalInference]
	);

	const handleProbeLocalInference = useCallback(async () => {
		setLocalSaveError(null);
		const targetProtocol = localInf.protocol;
		const targetEndpoint = endpointDraft.trim() || localInf.endpoint;
		const targetNorm = normEp(targetEndpoint);
		const gen = ++probeGenRef.current;
		const res = await crew.probeLocalInference({
			endpoint: targetEndpoint,
			protocol: targetProtocol,
			model: modelDraft.trim(),
		});
		if (
			probeGenRef.current !== gen ||
			serverCfgRef.current.protocol !== targetProtocol ||
			normEp(serverCfgRef.current.endpoint) !== targetNorm
		) {
			return;
		}
		if (res?.reachable && res.protocol === targetProtocol && normEp(res.endpoint) === targetNorm) {
			const nextModel = modelDraft.trim() || res.models[0] || '';
			if (nextModel && nextModel !== modelDraft) setModelDraft(nextModel);
			await patchLocalInference({
				protocol: res.protocol,
				endpoint: res.endpoint,
				...(nextModel ? { model: nextModel } : {}),
			});
		}
	}, [
		endpointDraft,
		modelDraft,
		localInf.endpoint,
		localInf.protocol,
		crew.probeLocalInference,
		patchLocalInference,
	]);

	const palette = useMemo(() => buildPalette(theme, colorBlindMode), [theme, colorBlindMode]);
	const inpStyle = inputStyle(theme);
	const localErrors: Array<readonly [string, string]> = [];
	if (localSaveError) localErrors.push([localSaveError, 'crew-settings-local-save-error']);
	if (
		crew.localInferenceError &&
		(!crew.localInferenceProbe ||
			crew.localInferenceProbe.reachable ||
			crew.localInferenceProbe.error !== crew.localInferenceError)
	) {
		localErrors.push([crew.localInferenceError, 'crew-settings-local-inference-error']);
	}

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
					style={accentBtnStyle(theme)}
					data-testid="crew-settings-open-hq-btn"
				>
					<Compass className="w-3.5 h-3.5" aria-hidden />
					Open Crew HQ
				</button>
			</div>

			<div data-setting-id="encore-crew-setup" className="space-y-3">
				<CrewSetupCard theme={theme} />
				{crew.setupBannerDismissed && (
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
							onClick={() => crew.setSetupBannerDismissed(false)}
							className="px-2.5 py-1 rounded border text-2xs font-medium"
							style={inpStyle}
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
							aria-hidden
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
					posture={crew.posture}
					saving={crew.postureSaving}
					error={crew.postureError}
					variant="panel"
					onUpdatePosture={crew.setPosture}
				/>
			</div>

			<SectionCard theme={theme} data-setting-id="encore-crew-workspace-scope">
				<SegmentedRow
					theme={theme}
					title="Default Workspace Scope"
					description="Scope Crew Stage and Dossiers to the active workspace by default, or opt into cross-workspace rollups."
					value={settings?.workspaceScope ?? 'current'}
					onChange={(workspaceScope) => void updateSettings({ workspaceScope })}
					ariaLabel="Default Crew workspace scope"
					testId="crew-settings-workspace-scope"
					options={SCOPE_OPTS}
				/>
			</SectionCard>

			<SectionCard theme={theme} data-setting-id="encore-crew-banter-level">
				<SegmentedRow
					theme={theme}
					title="Watercooler Banter Level"
					description="Controls optional $0 telemetry banter (Desk Pokes, Diff Roasts, Mock PIP Cards). Strictly isolated from Verified Value (Non-VV)."
					value={settings?.defaultBanterLevel ?? 'playful'}
					onChange={(defaultBanterLevel) => void updateSettings({ defaultBanterLevel })}
					ariaLabel="Crew Banter Level"
					testId="crew-settings-banter-level"
					options={BANTER_OPTS}
				/>
			</SectionCard>

			<SectionCard theme={theme} data-setting-id="encore-crew-ai-polish">
				<ToggleSettingRow
					theme={theme}
					title={
						<IconTitle theme={theme} icon={Sparkles}>
							Opt-in AI Spotlight &amp; Banter Polish
						</IconTitle>
					}
					description="Off by default ($0 local deterministic templates). When enabled, user-triggered Polish Summary calls run zero-tool, hash-cached synthesis in an isolated temp directory."
					checked={settings?.spotlightAiPolishEnabled ?? false}
					onChange={(spotlightAiPolishEnabled) => void updateSettings({ spotlightAiPolishEnabled })}
					ariaLabel="Enable opt-in AI spotlight and banter polish"
				/>
			</SectionCard>

			<SectionCard theme={theme} data-setting-id="encore-crew-local-inference">
				<div className="space-y-3" data-testid="crew-settings-local-inference">
					<SegmentedRow
						theme={theme}
						title={
							<IconTitle theme={theme} icon={Cpu}>
								Local Inference &amp; AI Synthesis Provider
							</IconTitle>
						}
						description="Route Crew AI Spotlight, Banter Polish, and Standup Polish to a loopback local server (Ollama or OpenAI-compatible, $0, zero tools) or a zero-tool Maestro CLI agent."
						value={localInf.enabled ? 'local' : 'cli'}
						onChange={(mode) => {
							const useLocal = mode === 'local';
							void patchLocalInference(
								{ enabled: useLocal },
								useLocal ? 'local' : settings?.spotlightProvider === 'local' ? 'auto' : undefined
							);
						}}
						ariaLabel="Crew AI synthesis backend"
						testId="crew-settings-inference-backend"
						options={BACKEND_OPTS}
					/>

					{localInf.enabled ? (
						<div className="space-y-2.5 pt-2 border-t" style={{ borderColor: theme.colors.border }}>
							<SegmentedRow
								theme={theme}
								title="Local Server Protocol"
								value={localInf.protocol}
								onChange={handleProtocolChange}
								ariaLabel="Local inference protocol"
								testId="crew-settings-local-protocol"
								options={PROTOCOL_OPTS}
							/>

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
											probeGenRef.current += 1;
											serverCfgRef.current = {
												protocol: localInf.protocol,
												endpoint: nextVal.trim() || localInf.endpoint,
											};
											setEndpointDraft(nextVal);
										}}
										onBlur={() => {
											const trimmed = endpointDraft.trim();
											if (trimmed && trimmed !== localInf.endpoint) {
												void patchLocalInference({ endpoint: trimmed });
											}
										}}
										placeholder={localInf.protocol === 'openai_compatible' ? OPENAI_EP : OLLAMA_EP}
										className={`${INPUT_CLS} px-2.5 py-1.5 font-mono`}
										style={inpStyle}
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
												void patchLocalInference({ model: e.target.value });
											}}
											className={`${INPUT_CLS} px-2.5 py-1.5 font-mono`}
											style={inpStyle}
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
												if (trimmed !== localInf.model) {
													void patchLocalInference({ model: trimmed });
												}
											}}
											placeholder="Auto (or e.g. qwen3.8:latest)"
											className={`${INPUT_CLS} px-2.5 py-1.5 font-mono`}
											style={inpStyle}
											data-testid="crew-settings-local-model-input"
										/>
									)}
								</label>
							</div>

							<div className="flex flex-wrap items-center justify-between gap-2">
								<button
									type="button"
									onClick={() => void handleProbeLocalInference()}
									disabled={crew.localInferenceProbing}
									className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium disabled:opacity-50"
									style={inpStyle}
									data-testid="crew-settings-local-probe-btn"
								>
									<RefreshCw
										className={`w-3 h-3 ${crew.localInferenceProbing ? 'motion-safe:animate-spin' : ''}`}
										aria-hidden
									/>
									{crew.localInferenceProbing ? 'Detecting Models...' : 'Test & Detect Models'}
								</button>
								<span className="text-2xs" style={{ color: theme.colors.textDim }}>
									Loopback-only guard (127.0.0.1 / localhost / [::1])
								</span>
							</div>

							{matchingProbe && (
								<div
									className="rounded border px-2.5 py-1.5 text-2xs"
									style={noticeStyle(theme, palette, matchingProbe.reachable ? 'success' : 'error')}
									data-testid="crew-settings-local-probe-status"
								>
									{matchingProbe.reachable
										? `Connected (${matchingProbe.protocol}) · ${matchingProbe.models.length} local model(s) · ${matchingProbe.latencyMs}ms`
										: sanitizeBoardDisplayText(
												matchingProbe.error ?? 'Local inference server unreachable'
											)}
								</div>
							)}

							{localErrors.map(([msg, testId]) => (
								<div
									key={testId}
									className="text-2xs"
									style={{ color: palette.errorText }}
									role="alert"
									data-testid={testId}
								>
									{sanitizeBoardDisplayText(msg)}
								</div>
							))}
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
								className={`px-2.5 py-1 rounded border text-xs ${FOCUS_CLS}`}
								style={inpStyle}
								aria-label="Crew CLI synthesis provider"
								data-testid="crew-settings-cli-provider-select"
							>
								{CLI_PROVIDERS.map(([val, label]) => (
									<option key={val} value={val}>
										{label}
									</option>
								))}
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
							<IconTitle theme={theme} icon={SlidersHorizontal}>
								Power User Mode (Crew Prompt Customization)
							</IconTitle>
						}
						description="Crew attaches a lean lazy-loading directive seamlessly on send without pasting text into your composer. Enable Power User Mode to customize that directive under strict token-budget and lazy-loading guardrails."
						checked={settings?.powerUserMode ?? false}
						onChange={(powerUserMode) => void updateDraftSetting({ powerUserMode })}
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
									style={{ color: promptValidation.ok ? theme.colors.textDim : palette.errorText }}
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
									setPromptStatus(null);
								}}
								rows={3}
								className={`${INPUT_CLS} px-2.5 py-2 font-mono resize-y`}
								style={{
									...inpStyle,
									borderColor: promptValidation.ok ? theme.colors.border : palette.error,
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
											color: key === 'personas' ? palette.accentText : theme.colors.textMain,
										}}
									>
										{`{{${key}}}`}
									</code>
								))}
							</div>

							{promptValidation.errors.length > 0 ? (
								<div
									className="rounded border px-2.5 py-1.5 space-y-1 text-2xs"
									style={noticeStyle(theme, palette, 'error')}
									role="alert"
									data-testid="crew-power-user-guardrail-errors"
								>
									{promptValidation.errors.map((err, i) => (
										<div key={i}>{err}</div>
									))}
								</div>
							) : (
								<div
									className="rounded border px-2.5 py-1.5 space-y-1 text-2xs"
									style={noticeStyle(theme, palette)}
								>
									<div className="font-medium" style={{ color: palette.successText }}>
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
										onClick={() => void handleSaveDirective()}
										className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium disabled:opacity-40"
										style={accentBtnStyle(theme)}
										data-testid="crew-power-user-save-btn"
									>
										Save Directive
									</button>
									<button
										type="button"
										onClick={() =>
											void updateDraftSetting(
												{ customDraftDirectiveTemplate: null },
												{
													onSaved: () => setPromptDraft(DEFAULT_CREW_DIRECTIVE_TEMPLATE),
													savedMessage: 'Reset to lean lazy-loading default.',
													errorMessage: 'Could not reset Crew prompt template.',
												}
											)
										}
										className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs"
										style={inpStyle}
										data-testid="crew-power-user-reset-btn"
									>
										<RotateCcw className="w-3 h-3" aria-hidden />
										Reset Default
									</button>
								</div>
								{promptStatus && (
									<span
										className="text-2xs"
										style={{
											color:
												promptStatus.kind === 'error' ? palette.errorText : palette.successText,
										}}
									>
										{promptStatus.message}
									</span>
								)}
							</div>
						</div>
					)}
				</div>
			</SectionCard>

			<FlashMobRuntimeCard theme={theme} palette={palette} isOpen={isOpen} />

			<SectionCard theme={theme} data-setting-id="encore-crew-sanitized-share">
				<ToggleSettingRow
					theme={theme}
					title={<span className="font-medium">Sanitized Share Mode</span>}
					description="Crew HQ exports, diagrams, and analytics replace project names with codenames and remove secrets, so you can share them. The dossier Export button becomes Export Sanitized."
					checked={settings?.sanitizedShareMode ?? false}
					onChange={(sanitizedShareMode) => void updateSettings({ sanitizedShareMode })}
					ariaLabel="Sanitized Share Mode"
				/>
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
							Checks Crew&apos;s safety guards in a throwaway sandbox: telemetry opens read-only,
							symlinked files are refused, secrets are redacted, banter never affects scores, and
							diagrams stay within their size limits.
						</div>
					</div>
					<button
						type="button"
						onClick={() => void handleRunChaosDrill()}
						disabled={runningDrill}
						className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border text-xs font-medium disabled:opacity-50"
						style={inpStyle}
						data-testid="crew-settings-chaos-drill-btn"
					>
						{runningDrill ? (
							<Spinner size={12} color={theme.colors.accent} />
						) : (
							<ShieldCheck className="w-3.5 h-3.5" aria-hidden />
						)}
						Run Chaos Drill
					</button>
				</div>

				{crew.chaosDrillReport && (
					<div
						className="rounded border p-2.5 space-y-1.5 text-xs"
						style={noticeStyle(theme, palette, crew.chaosDrillReport.passed ? 'success' : 'error')}
						data-testid="crew-settings-chaos-receipt"
					>
						<div className="flex items-center justify-between gap-2">
							<span className="inline-flex items-center gap-1.5 font-bold">
								{crew.chaosDrillReport.passed ? (
									<CheckCircle2 className="w-4 h-4" aria-hidden />
								) : (
									<ShieldAlert className="w-4 h-4" aria-hidden />
								)}
								{crew.chaosDrillReport.passed ? 'BULLETPROOF' : 'FAULT'}
							</span>
							<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
								{crew.chaosDrillReport.checks.filter((c) => c.passed).length}/
								{crew.chaosDrillReport.checks.length} checks · {crew.chaosDrillReport.durationMs}ms
							</span>
						</div>
						<p className="text-2xs" style={{ color: theme.colors.textDim }}>
							{sanitizeBoardDisplayText(crew.chaosDrillReport.summary)}
						</p>
					</div>
				)}
			</SectionCard>
		</div>
	);
}
