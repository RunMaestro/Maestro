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
	CheckCircle2,
	Compass,
	Cpu,
	FolderLock,
	RefreshCw,
	RotateCcw,
	ShieldAlert,
	ShieldCheck,
	SlidersHorizontal,
	Sparkles,
} from 'lucide-react';
import type { Theme } from '../../types';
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
	CrewLocalInferenceProtocol,
	CrewWorkspaceScope,
} from '../../../shared/crew/types';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ToggleSwitch } from '../ui/ToggleSwitch';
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
	const activeDraft = useCrewStore((s) => s.activeDraft);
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

	useEffect(() => {
		if (!isOpen) return;
		void loadSettings();
		void loadPosture();
	}, [isOpen, loadSettings, loadPosture]);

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

	const refreshActiveDraftIfSelected = useCallback(async () => {
		if (!activeDraft) return;
		await requestDraftSquad({
			presetId: activeDraft.presetId,
			personas: activeDraft.personas,
			targetMode: activeDraft.targetMode,
		});
	}, [activeDraft, requestDraftSquad]);

	const handleTogglePowerUserMode = useCallback(
		async (powerUserMode: boolean) => {
			setPromptSaveNotice(null);
			setPromptSaveError(null);
			await updateSettings({ powerUserMode });
			await refreshActiveDraftIfSelected();
		},
		[updateSettings, refreshActiveDraftIfSelected]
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
		const updated = await updateSettings({ customDraftDirectiveTemplate: toPersist });
		if (!updated) {
			setPromptSaveError('Could not save Crew prompt template.');
			return;
		}
		await refreshActiveDraftIfSelected();
		setPromptSaveNotice(
			toPersist ? 'Custom Crew directive saved.' : 'Using lean default directive.'
		);
	}, [promptDraft, promptValidation, updateSettings, refreshActiveDraftIfSelected]);

	const handleResetCustomDirective = useCallback(async () => {
		setPromptSaveNotice(null);
		setPromptSaveError(null);
		const updated = await updateSettings({ customDraftDirectiveTemplate: null });
		if (!updated) {
			setPromptSaveError('Could not reset Crew prompt template.');
			return;
		}
		setPromptDraft(DEFAULT_CREW_DIRECTIVE_TEMPLATE);
		await refreshActiveDraftIfSelected();
		setPromptSaveNotice('Reset to lean lazy-loading default.');
	}, [updateSettings, refreshActiveDraftIfSelected]);

	const handleRunChaosDrill = useCallback(async () => {
		if (runningDrill) return;
		setRunningDrill(true);
		try {
			await runChaosDrill();
		} finally {
			setRunningDrill(false);
		}
	}, [runningDrill, runChaosDrill]);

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
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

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
