/**
 * CrewSquadDraftPicker - Pre-Flight Crew Squad Draft Picker for Composer,
 * Phone ComposerOptionsSheet, PromptComposerModal, and BatchRunnerModal.
 *
 * Reconciled against `expansion-board.md` Post #18 (Floor #10) & `ux-expansion-design.md`:
 * - Completely hidden unless `encoreFeatures.crew === true`.
 * - Presets (`auto`, `founding-5`, `core-build`, `fast-spike`, `security-red-team`, `ops`, `growth`, `all`)
 *   + custom persona chips strictly capped at `<= 8` personas.
 * - Shows `Estimated Relative Weight` (`1.0x..3x+`) badge (never fake point USD quotes).
 * - Renders the host-templated `[CREW-DRAFT]` preamble visibly so users can inspect,
 *   edit, or remove it before sending.
 * - Uses unique `MODAL_PRIORITIES.CREW_DRAFT_POPOVER` (146) or
 *   `MODAL_PRIORITIES.CREW_PROMPT_DRAFT_POPOVER` (726) when open as a popover.
 * - Zero hardcoded hex colors and zero raw HTML injection.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	ChevronDown,
	ChevronRight,
	Compass,
	Settings,
	Sparkles,
	Trash2,
	Users,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import {
	CREW_BUILTIN_PERSONA_CATALOG,
	CREW_SQUAD_DRAFT_PRESET_MEMBERS,
	MAX_SQUAD_DRAFT_PERSONAS,
} from '../../../shared/crew/constants';
import { renderCrewDirectiveLine } from '../../../shared/crew/promptGuardrails';
import type { CrewSquadDraft, CrewSquadDraftPreset } from '../../../shared/crew/types';
import { useSettingsStore } from '../../stores/settingsStore';
import { useCrewStore } from '../../stores/crewStore';
import { getModalActions } from '../../stores/modalStore';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { PhoneSheetOptionRow, PhoneSheetSection } from '../ui/PhoneSheetRows';
import { computeCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import { CrewAvatar, getCrewSemanticColor, getCrewSemanticTextColor } from './crewTheme';

export type CrewSquadDraftSurface = 'toolbar' | 'prompt-modal' | 'phone-sheet' | 'batch-section';

const CREW_DRAFT_BLOCK_RE =
	/^\[CREW-DRAFT\s+[^\]]+\](?:\r?\n(?:Use installed Crew persona skills|Analyze the request and use Crew)[^\r\n]*)?\r?\n*/;

/** Remove any leading host-templated `[CREW-DRAFT]` block from a prompt string. */
export function stripCrewDraftPreamble(text: string): string {
	return text.replace(CREW_DRAFT_BLOCK_RE, '');
}

/** Prepend or replace the visible `[CREW-DRAFT]` block at the top of a prompt string. */
export function applyCrewDraftPreamble(currentText: string, preamble: string): string {
	const cleaned = stripCrewDraftPreamble(currentText);
	const trimmedPreamble = preamble.trim();
	if (!trimmedPreamble) return cleaned;
	return cleaned.length > 0 ? `${trimmedPreamble}\n\n${cleaned}` : `${trimmedPreamble}\n`;
}

/**
 * Prepend a host-generated `[CREW-DRAFT]` directive for hidden attachment without stripping
 * user-authored text that happens to mention `[CREW-DRAFT ...]`.
 */
export function prependCrewDraftPreamble(currentText: string, preamble: string): string {
	const trimmedPreamble = preamble.trim();
	if (!trimmedPreamble) return currentText;
	return currentText.length > 0 ? `${trimmedPreamble}\n\n${currentText}` : `${trimmedPreamble}\n`;
}

export interface CrewSquadDraftPickerProps {
	theme: Theme;
	surface: CrewSquadDraftSurface;
	/** Optional callback invoked when the user applies a visible `[CREW-DRAFT]` preamble. */
	onApplyPreamble?: (preamble: string, draft: CrewSquadDraft) => void;
	/** Optional callback invoked when the user clears the active draft preamble. */
	onClearPreamble?: () => void;
	/**
	 * When true, keep the selected draft local to this picker instead of reading or mutating
	 * the shared interactive composer `activeDraft` in `useCrewStore`.
	 */
	isolated?: boolean;
	/** Optional controlled draft when `isolated` is true. */
	draft?: CrewSquadDraft | null;
	/** Optional callback invoked whenever the selected draft changes or is cleared (`null`). */
	onDraftChange?: (draft: CrewSquadDraft | null) => void;
	/**
	 * Explicit workspace hash for the session or worktree that will receive this draft.
	 * Overrides `useCrewStore.workspaceHash` and prevents cross-workspace draft leakage.
	 */
	workspaceHash?: string | null;
	/**
	 * Optional workspace path used to resolve the target `workspaceHash` on demand if
	 * `workspaceHash` has not finished hashing yet when the user picks a squad.
	 */
	workspacePath?: string | null;
	/**
	 * Optional scope identifier (e.g. session ID or worktree target key) whose change
	 * invalidates pending and resolved drafts immediately.
	 */
	workspaceScopeKey?: string;
	/**
	 * Optional callback invoked whenever a squad draft request is pending (`true`) or settles,
	 * falls back, or is cleared (`false`).
	 */
	onPendingChange?: (pending: boolean) => void;
	/** Optional override for test environments. */
	forceEnabled?: boolean;
}

interface PresetDescriptor {
	id: Exclude<CrewSquadDraftPreset, 'custom'>;
	label: string;
	shortLabel: string;
}

const PRESET_OPTIONS: readonly PresetDescriptor[] = [
	{ id: 'auto', label: 'Auto (Crew Picks Team)', shortLabel: 'Auto' },
	{ id: 'fast-spike', label: 'Fast Spike', shortLabel: 'Spike (2)' },
	{ id: 'core-build', label: 'Core Build', shortLabel: 'Build (4)' },
	{ id: 'founding-5', label: 'Founding 5', shortLabel: 'Core (5)' },
	{ id: 'security-red-team', label: 'Security Red-Team', shortLabel: 'Red-Team (4)' },
	{ id: 'ops', label: 'Ops Squad', shortLabel: 'Ops (4)' },
	{ id: 'growth', label: 'Growth Squad', shortLabel: 'Growth (5)' },
	{ id: 'all', label: 'All Core (8)', shortLabel: 'All (8)' },
];

/** Local fallback estimator when `window.maestro.crew.draftSquad` is unavailable (e.g. offline UI preview). */
function buildLocalFallbackDraft(
	presetId: CrewSquadDraftPreset,
	personas: string[],
	targetMode: 'composer' | 'autorun',
	customDirectiveTemplate?: string | null,
	workspaceHash?: string
): CrewSquadDraft {
	const safePersonas = personas.slice(0, MAX_SQUAD_DRAFT_PERSONAS);
	const isAutoDynamic = presetId === 'auto' && safePersonas.length === 0;
	const verifyMode = isAutoDynamic
		? 'single_verifier'
		: safePersonas.length >= 4
			? 'full_3_gate_flashmob'
			: safePersonas.length >= 2
				? 'single_verifier'
				: 'none';
	const verifyMult =
		verifyMode === 'full_3_gate_flashmob' ? 1.35 : verifyMode === 'single_verifier' ? 1.15 : 1.0;
	const rawWeight = isAutoDynamic
		? 2.0
		: Math.max(1.0, Math.round(safePersonas.length * 0.78 * verifyMult * 10) / 10);
	const weightTier =
		rawWeight <= 1.5
			? 'light'
			: rawWeight <= 2.9
				? 'moderate'
				: rawWeight <= 4.9
					? 'heavy'
					: 'swarm';
	const directiveLine = renderCrewDirectiveLine(customDirectiveTemplate, {
		personas: safePersonas,
		autonomy: 'critical-only',
		verify: verifyMode,
		preset: presetId,
		waves: 1,
		mode: targetMode,
	});
	const personaCsv = isAutoDynamic ? 'auto' : safePersonas.join(',');
	const preamble = `[CREW-DRAFT preset=${presetId} personas=${personaCsv} mode=${targetMode} autonomy=critical-only verify=${verifyMode} waves=1 weight=${rawWeight.toFixed(1)}x]\n${directiveLine}`;

	return {
		presetId,
		personas: safePersonas,
		autonomy: 'critical-only',
		verificationMode: verifyMode,
		expectedWaves: 1,
		targetMode,
		weightEstimate: {
			label: 'Estimated Relative Weight',
			relativeWeight: rawWeight,
			weightTier,
			confidence: 'heuristic_prior',
			verificationMode: verifyMode,
			verificationMultiplier: verifyMult,
			expectedWaves: 1,
			waveMultiplier: 1.0,
			historicalMedianTokensPerSlice: null,
			personas: safePersonas.map((personaId) => ({
				personaId,
				role: 'specialist',
				factor: 0.85,
				basis: 'role_prior',
				sampleN: 0,
			})),
			historicalCostBandNote: null,
			disclaimer: isAutoDynamic
				? 'Auto mode lets Crew analyze your prompt and select only the minimal squad on demand. Estimated Relative Weight is an adaptive prior; actual token usage varies with task complexity.'
				: 'Estimated Relative Weight compares expected billable token load against a 1.0x solo turn. No exact USD guaranteed.',
		},
		preamble,
		...(workspaceHash ? { workspaceHash } : {}),
		generatedAtMs: Date.now(),
	};
}

function CrewDraftPopoverLayer({ priority, onClose }: { priority: number; onClose: () => void }) {
	useModalLayer(priority, 'Crew Squad Draft Picker', onClose, {
		focusTrap: 'none',
		blocksLowerLayers: false,
		capturesFocus: false,
		blocksAppShortcuts: false,
	});
	return null;
}

export function CrewSquadDraftPicker({
	theme,
	surface,
	onApplyPreamble,
	onClearPreamble,
	isolated = false,
	draft: controlledDraft,
	onDraftChange,
	workspaceHash: explicitWorkspaceHashProp,
	workspacePath,
	workspaceScopeKey,
	onPendingChange,
	forceEnabled,
}: CrewSquadDraftPickerProps) {
	const encoreCrewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const enabled = forceEnabled ?? encoreCrewEnabled;

	const roster = useCrewStore((s) => s.roster);
	const loadSnapshot = useCrewStore((s) => s.loadSnapshot);
	const crewSettings = useCrewStore((s) => s.settings);
	const storeWorkspaceHash = useCrewStore((s) => s.workspaceHash);
	const storeActiveDraft = useCrewStore((s) => s.activeDraft);
	const storeDraftLoading = useCrewStore((s) => s.draftLoading);
	const storeDraftError = useCrewStore((s) => s.draftError);
	const requestDraftSquad = useCrewStore((s) => s.requestDraftSquad);
	const setStoreActiveDraft = useCrewStore((s) => s.setActiveDraft);
	const clearStoreActiveDraft = useCrewStore((s) => s.clearActiveDraft);

	const hasExplicitWorkspaceScope =
		explicitWorkspaceHashProp !== undefined ||
		workspacePath !== undefined ||
		workspaceScopeKey !== undefined;
	const explicitWorkspaceHash = explicitWorkspaceHashProp
		? explicitWorkspaceHashProp.trim() || undefined
		: undefined;
	const effectiveWorkspaceHash = hasExplicitWorkspaceScope
		? explicitWorkspaceHash
		: storeWorkspaceHash;

	const [localDraft, setLocalDraft] = useState<CrewSquadDraft | null>(controlledDraft ?? null);
	const [localDraftLoading, setLocalDraftLoading] = useState(false);
	const [localDraftError, setLocalDraftError] = useState<string | null>(null);
	const [lastFailedDraftReq, setLastFailedDraftReq] = useState<
		| { kind: 'preset'; presetId: Exclude<CrewSquadDraftPreset, 'custom'> }
		| { kind: 'custom'; personas: string[] }
		| null
	>(null);

	const activeDraft = isolated
		? controlledDraft !== undefined
			? controlledDraft
			: localDraft
		: storeActiveDraft;
	const draftLoading = isolated ? localDraftLoading : storeDraftLoading;
	const draftError = isolated ? localDraftError : storeDraftError;

	const powerUserMode = crewSettings?.powerUserMode === true;
	const customDirectiveTemplate = powerUserMode
		? (crewSettings?.customDraftDirectiveTemplate ?? null)
		: null;

	const [open, setOpen] = useState(false);
	const [customizeOpen, setCustomizeOpen] = useState(false);
	const containerRef = useRef<HTMLDivElement | null>(null);
	const pickerIntentRef = useRef(0);
	const onPendingChangeRef = useRef(onPendingChange);
	onPendingChangeRef.current = onPendingChange;

	const resolvedScopeKey =
		workspaceScopeKey !== undefined
			? workspaceScopeKey
			: explicitWorkspaceHashProp !== undefined
				? `hash:${explicitWorkspaceHash ?? ''}`
				: workspacePath !== undefined
					? `path:${workspacePath ?? ''}`
					: null;
	const prevScopeKeyRef = useRef<string | null>(resolvedScopeKey);

	useEffect(() => {
		onPendingChangeRef.current?.(draftLoading);
	}, [draftLoading]);

	useEffect(() => {
		return () => {
			onPendingChangeRef.current?.(false);
		};
	}, []);

	// Invalidate any pending or resolved draft whenever the target workspace/worktree changes.
	useEffect(() => {
		if (resolvedScopeKey === null) return;
		if (prevScopeKeyRef.current === resolvedScopeKey) return;
		const previous = prevScopeKeyRef.current;
		prevScopeKeyRef.current = resolvedScopeKey;
		if (previous === null) return;

		pickerIntentRef.current += 1;
		setLastFailedDraftReq(null);
		if (isolated) {
			setLocalDraft(null);
			setLocalDraftLoading(false);
			setLocalDraftError(null);
			onPendingChangeRef.current?.(false);
			onDraftChange?.(null);
		} else {
			clearStoreActiveDraft();
			onPendingChangeRef.current?.(false);
			onDraftChange?.(null);
		}
		onClearPreamble?.();
	}, [clearStoreActiveDraft, isolated, onClearPreamble, onDraftChange, resolvedScopeKey]);

	// Clear any pre-existing draft whose recorded workspaceHash belongs to a different workspace.
	useEffect(() => {
		if (!hasExplicitWorkspaceScope || !effectiveWorkspaceHash) return;
		if (!activeDraft?.workspaceHash || activeDraft.workspaceHash === effectiveWorkspaceHash) {
			return;
		}
		pickerIntentRef.current += 1;
		setLastFailedDraftReq(null);
		if (isolated) {
			setLocalDraft(null);
			setLocalDraftLoading(false);
			setLocalDraftError(null);
			onPendingChangeRef.current?.(false);
			onDraftChange?.(null);
		} else {
			clearStoreActiveDraft();
			onPendingChangeRef.current?.(false);
			onDraftChange?.(null);
		}
		onClearPreamble?.();
	}, [
		activeDraft?.workspaceHash,
		clearStoreActiveDraft,
		effectiveWorkspaceHash,
		hasExplicitWorkspaceScope,
		isolated,
		onClearPreamble,
		onDraftChange,
	]);

	const resolveTargetWorkspaceHash = useCallback(async (): Promise<string | undefined> => {
		if (!hasExplicitWorkspaceScope) {
			return storeWorkspaceHash;
		}
		if (explicitWorkspaceHash) {
			return explicitWorkspaceHash;
		}
		if (workspacePath) {
			return computeCrewWorkspaceHash(workspacePath);
		}
		return undefined;
	}, [explicitWorkspaceHash, hasExplicitWorkspaceScope, storeWorkspaceHash, workspacePath]);

	useEffect(() => {
		if (!enabled || roster.length > 0) return;
		if (open || surface === 'batch-section' || surface === 'phone-sheet') {
			void loadSnapshot();
		}
	}, [enabled, open, roster.length, surface, loadSnapshot]);

	useEffect(() => {
		if (!open || (surface !== 'toolbar' && surface !== 'prompt-modal')) return;
		const onMouseDown = (event: MouseEvent) => {
			if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
				setOpen(false);
			}
		};
		document.addEventListener('mousedown', onMouseDown);
		return () => document.removeEventListener('mousedown', onMouseDown);
	}, [open, surface]);

	const targetMode: 'composer' | 'autorun' = surface === 'batch-section' ? 'autorun' : 'composer';

	const catalogEntries = useMemo(() => {
		if (roster.length > 0) {
			return roster.map((p) => ({
				id: p.id,
				displayName: p.displayName,
				squad: p.squad,
				alterEgoName:
					p.alterEgos.find((a) => a.id === p.activeAlterEgoId)?.name ??
					p.alterEgos[0]?.name ??
					p.displayName,
				avatarDataUrl: p.avatarDataUrl,
			}));
		}
		return CREW_BUILTIN_PERSONA_CATALOG.map((c) => ({
			id: c.id,
			displayName: c.displayName,
			squad: c.squad,
			alterEgoName: c.alterEgos[0]?.name ?? c.displayName,
			avatarDataUrl: null,
		}));
	}, [roster]);

	const entryMap = useMemo(
		() => new Map(catalogEntries.map((entry) => [entry.id, entry])),
		[catalogEntries]
	);

	const requestIsolatedDraft = useCallback(
		async (
			req: {
				presetId: CrewSquadDraftPreset;
				personas?: string[];
				targetMode: 'composer' | 'autorun';
			},
			fallbackPersonas: string[]
		) => {
			const token = ++pickerIntentRef.current;
			const bridge =
				typeof window !== 'undefined'
					? (
							window as unknown as {
								maestro?: {
									crew?: {
										draftSquad?: (payload: {
											workspaceHash?: string;
											presetId: CrewSquadDraftPreset;
											personas?: string[];
											targetMode: 'composer' | 'autorun';
										}) => Promise<CrewSquadDraft>;
									};
								};
							}
						).maestro?.crew
					: undefined;
			let remote: CrewSquadDraft | null = null;
			let targetWorkspaceHash: string | undefined = effectiveWorkspaceHash;
			if (bridge?.draftSquad) {
				setLocalDraftLoading(true);
				setLocalDraftError(null);
				setLastFailedDraftReq(null);
				onPendingChangeRef.current?.(true);
				try {
					targetWorkspaceHash = await resolveTargetWorkspaceHash();
					if (pickerIntentRef.current !== token) return;
					remote = await bridge.draftSquad({
						...(targetWorkspaceHash !== undefined ? { workspaceHash: targetWorkspaceHash } : {}),
						...req,
					});
				} catch (err) {
					if (pickerIntentRef.current !== token) return;
					setLocalDraft(null);
					setLocalDraftError(err instanceof Error ? err.message : String(err));
					setLastFailedDraftReq(
						req.presetId === 'custom'
							? { kind: 'custom', personas: [...(req.personas ?? fallbackPersonas)] }
							: { kind: 'preset', presetId: req.presetId }
					);
					onDraftChange?.(null);
					onClearPreamble?.();
					return;
				} finally {
					if (pickerIntentRef.current === token) {
						setLocalDraftLoading(false);
						onPendingChangeRef.current?.(false);
					}
				}
				if (pickerIntentRef.current !== token) return;
				if (!remote) {
					setLocalDraft(null);
					setLocalDraftError('Host draft request did not return a squad draft.');
					setLastFailedDraftReq(
						req.presetId === 'custom'
							? { kind: 'custom', personas: [...(req.personas ?? fallbackPersonas)] }
							: { kind: 'preset', presetId: req.presetId }
					);
					onDraftChange?.(null);
					onClearPreamble?.();
					return;
				}
				setLocalDraft(remote);
				onDraftChange?.(remote);
				if (surface === 'batch-section' || surface === 'phone-sheet') {
					onApplyPreamble?.(remote.preamble, remote);
				}
				return;
			}
			// Offline / bridge-unavailable preview fallback only.
			setLocalDraftError(null);
			setLastFailedDraftReq(null);
			targetWorkspaceHash = await resolveTargetWorkspaceHash();
			if (pickerIntentRef.current !== token) return;
			onPendingChangeRef.current?.(false);
			const resolved = buildLocalFallbackDraft(
				req.presetId,
				fallbackPersonas,
				req.targetMode,
				customDirectiveTemplate,
				targetWorkspaceHash
			);
			setLocalDraft(resolved);
			onDraftChange?.(resolved);
			if (surface === 'batch-section' || surface === 'phone-sheet') {
				onApplyPreamble?.(resolved.preamble, resolved);
			}
		},
		[
			customDirectiveTemplate,
			effectiveWorkspaceHash,
			onApplyPreamble,
			onClearPreamble,
			onDraftChange,
			resolveTargetWorkspaceHash,
			surface,
		]
	);

	const selectPreset = useCallback(
		async (presetId: Exclude<CrewSquadDraftPreset, 'custom'>) => {
			const fallbackPersonas =
				presetId === 'auto' ? [] : [...CREW_SQUAD_DRAFT_PRESET_MEMBERS[presetId]];
			if (isolated) {
				await requestIsolatedDraft({ presetId, targetMode }, fallbackPersonas);
				return;
			}
			setLastFailedDraftReq(null);
			const localToken = ++pickerIntentRef.current;
			const targetWorkspaceHash = await resolveTargetWorkspaceHash();
			if (pickerIntentRef.current !== localToken) {
				return;
			}
			const hasHostBridge = Boolean(
				typeof window !== 'undefined' && window.maestro?.crew?.draftSquad
			);
			const reqPromise = requestDraftSquad({
				presetId,
				targetMode,
				...(hasExplicitWorkspaceScope ? { workspaceHash: targetWorkspaceHash } : {}),
			});
			const expectedStoreSeq = useCrewStore.getState().draftIntentSeq;
			const remote = await reqPromise;
			if (
				pickerIntentRef.current !== localToken ||
				useCrewStore.getState().draftIntentSeq !== expectedStoreSeq
			) {
				return;
			}
			if (!remote) {
				if (hasHostBridge || useCrewStore.getState().draftError) {
					setLastFailedDraftReq({ kind: 'preset', presetId });
					onDraftChange?.(null);
					onClearPreamble?.();
					return;
				}
				const resolved = buildLocalFallbackDraft(
					presetId,
					fallbackPersonas,
					targetMode,
					customDirectiveTemplate,
					targetWorkspaceHash
				);
				setStoreActiveDraft(resolved);
				onDraftChange?.(resolved);
				if (surface === 'batch-section' || surface === 'phone-sheet') {
					onApplyPreamble?.(resolved.preamble, resolved);
				}
				return;
			}
			onDraftChange?.(remote);
			if (surface === 'batch-section' || surface === 'phone-sheet') {
				onApplyPreamble?.(remote.preamble, remote);
			}
		},
		[
			customDirectiveTemplate,
			hasExplicitWorkspaceScope,
			isolated,
			onApplyPreamble,
			onClearPreamble,
			onDraftChange,
			requestDraftSquad,
			requestIsolatedDraft,
			resolveTargetWorkspaceHash,
			setStoreActiveDraft,
			surface,
			targetMode,
		]
	);

	const handleClear = useCallback(() => {
		pickerIntentRef.current += 1;
		setLastFailedDraftReq(null);
		if (isolated) {
			setLocalDraft(null);
			setLocalDraftLoading(false);
			setLocalDraftError(null);
			onPendingChangeRef.current?.(false);
			onDraftChange?.(null);
		} else {
			clearStoreActiveDraft();
			onPendingChangeRef.current?.(false);
			onDraftChange?.(null);
		}
		onClearPreamble?.();
	}, [clearStoreActiveDraft, isolated, onClearPreamble, onDraftChange]);

	const requestCustomDraft = useCallback(
		async (next: string[]) => {
			if (isolated) {
				await requestIsolatedDraft({ presetId: 'custom', personas: next, targetMode }, next);
				return;
			}
			setLastFailedDraftReq(null);
			const localToken = ++pickerIntentRef.current;
			const targetWorkspaceHash = await resolveTargetWorkspaceHash();
			if (pickerIntentRef.current !== localToken) {
				return;
			}
			const hasHostBridge = Boolean(
				typeof window !== 'undefined' && window.maestro?.crew?.draftSquad
			);
			const reqPromise = requestDraftSquad({
				presetId: 'custom',
				personas: next,
				targetMode,
				...(hasExplicitWorkspaceScope ? { workspaceHash: targetWorkspaceHash } : {}),
			});
			const expectedStoreSeq = useCrewStore.getState().draftIntentSeq;
			const remote = await reqPromise;
			if (
				pickerIntentRef.current !== localToken ||
				useCrewStore.getState().draftIntentSeq !== expectedStoreSeq
			) {
				return;
			}
			if (!remote) {
				if (hasHostBridge || useCrewStore.getState().draftError) {
					setLastFailedDraftReq({ kind: 'custom', personas: [...next] });
					onDraftChange?.(null);
					onClearPreamble?.();
					return;
				}
				const resolved = buildLocalFallbackDraft(
					'custom',
					next,
					targetMode,
					customDirectiveTemplate,
					targetWorkspaceHash
				);
				setStoreActiveDraft(resolved);
				onDraftChange?.(resolved);
				if (surface === 'batch-section' || surface === 'phone-sheet') {
					onApplyPreamble?.(resolved.preamble, resolved);
				}
				return;
			}
			onDraftChange?.(remote);
			if (surface === 'batch-section' || surface === 'phone-sheet') {
				onApplyPreamble?.(remote.preamble, remote);
			}
		},
		[
			customDirectiveTemplate,
			hasExplicitWorkspaceScope,
			isolated,
			onApplyPreamble,
			onClearPreamble,
			onDraftChange,
			requestDraftSquad,
			requestIsolatedDraft,
			resolveTargetWorkspaceHash,
			setStoreActiveDraft,
			surface,
			targetMode,
		]
	);

	const togglePersona = useCallback(
		async (personaId: string) => {
			const current = activeDraft?.personas ?? [];
			const exists = current.includes(personaId);
			let next: string[];
			if (exists) {
				next = current.filter((id) => id !== personaId);
				if (next.length === 0) {
					handleClear();
					return;
				}
			} else {
				if (current.length >= MAX_SQUAD_DRAFT_PERSONAS) {
					return;
				}
				next = [...current, personaId];
			}
			await requestCustomDraft(next);
		},
		[activeDraft?.personas, handleClear, requestCustomDraft]
	);

	const handleRetryFailedDraft = useCallback(() => {
		if (!lastFailedDraftReq || draftLoading) return;
		if (lastFailedDraftReq.kind === 'preset') {
			void selectPreset(lastFailedDraftReq.presetId);
		} else {
			void requestCustomDraft(lastFailedDraftReq.personas);
		}
	}, [draftLoading, lastFailedDraftReq, requestCustomDraft, selectPreset]);

	const handleApply = useCallback(() => {
		if (!activeDraft) return;
		const trimmed = activeDraft.preamble.trim();
		if (trimmed.length === 0) {
			handleClear();
			setOpen(false);
			return;
		}
		onApplyPreamble?.(trimmed, activeDraft);
		setOpen(false);
	}, [activeDraft, handleClear, onApplyPreamble]);

	const handleOpenPowerUserSettings = useCallback(() => {
		setOpen(false);
		getModalActions().openSettings('encore', 'encore-crew-power-user');
	}, []);

	if (!enabled) return null;

	const weightVal = activeDraft?.weightEstimate.relativeWeight ?? null;
	const weightLabel = weightVal !== null ? `~${weightVal.toFixed(1)}x` : '1.0x';
	const weightColor =
		weightVal === null || weightVal <= 1.5
			? theme.colors.textDim
			: weightVal < 2.4
				? theme.colors.accent
				: getCrewSemanticColor('warning', theme, colorBlindMode);

	const isAutoDraft = activeDraft?.presetId === 'auto' && activeDraft.personas.length === 0;
	const activeDraftShortSummary = activeDraft
		? isAutoDraft
			? `Auto · ${weightLabel}`
			: `${activeDraft.presetId} (${activeDraft.personas.length}) · ${weightLabel}`
		: 'Off';

	// Phone ComposerOptionsSheet integration using Maestro's shared PhoneSheetRows vocabulary
	if (surface === 'phone-sheet') {
		return (
			<PhoneSheetSection
				icon={isAutoDraft ? Sparkles : Compass}
				label="Crew Squad"
				value={activeDraftShortSummary}
				accent={activeDraft ? theme.colors.accent : theme.colors.textDim}
				expanded={open}
				onToggle={() => setOpen((prev) => !prev)}
				theme={theme}
				testId="crew-draft-phone-section"
			>
				<PhoneSheetOptionRow
					label="Off"
					description="Single-agent prompt with zero Crew preamble overhead"
					selected={!activeDraft}
					accent={theme.colors.accent}
					onSelect={() => {
						handleClear();
						setOpen(false);
					}}
					theme={theme}
				/>
				{PRESET_OPTIONS.map((preset) => (
					<PhoneSheetOptionRow
						key={preset.id}
						label={preset.label}
						description={
							preset.id === 'auto'
								? 'Crew analyzes your prompt and selects the minimal team'
								: `${CREW_SQUAD_DRAFT_PRESET_MEMBERS[preset.id].length} personas`
						}
						selected={activeDraft?.presetId === preset.id}
						accent={theme.colors.accent}
						onSelect={() => {
							void selectPreset(preset.id);
						}}
						theme={theme}
					/>
				))}
				{draftError && (
					<div
						role="alert"
						className="mt-1.5 rounded border p-2 space-y-1.5 text-2xs"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: getCrewSemanticColor('error', theme, colorBlindMode),
						}}
						data-testid="crew-draft-error"
					>
						<div style={{ color: getCrewSemanticTextColor('error', theme, colorBlindMode) }}>
							{draftError}
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							{lastFailedDraftReq && (
								<button
									type="button"
									disabled={draftLoading}
									onClick={handleRetryFailedDraft}
									className="px-2 py-0.5 rounded border font-medium disabled:opacity-50"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgActivity,
										color: theme.colors.textMain,
									}}
									data-testid="crew-draft-retry-btn"
								>
									Retry
								</button>
							)}
							<button
								type="button"
								onClick={handleClear}
								className="px-2 py-0.5 rounded border"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-draft-dismiss-error-btn"
							>
								Continue without draft
							</button>
						</div>
					</div>
				)}
			</PhoneSheetSection>
		);
	}

	// Shared inner editor body for both Popover and BatchRunnerModal collapsible section
	const draftEditorBody = (
		<div className="space-y-2.5 text-xs" data-testid="crew-squad-draft-body">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span
					className="text-2xs font-bold uppercase tracking-wide"
					style={{ color: theme.colors.textDim }}
				>
					Draft Crew Squad
				</span>
				<span
					className="text-2xs font-mono tabular-nums px-1.5 py-0.5 rounded border"
					style={{
						color: weightColor,
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgMain,
					}}
					data-testid="crew-draft-weight-badge"
				>
					Estimated Relative Weight: {weightLabel}
				</span>
			</div>

			{/* Preset pills */}
			<div className="flex flex-wrap gap-1" role="group" aria-label="Crew squad presets">
				<button
					type="button"
					onClick={handleClear}
					className="px-2 py-1 rounded border text-2xs font-medium transition-colors"
					style={{
						backgroundColor: !activeDraft ? theme.colors.accentDim : theme.colors.bgMain,
						borderColor: !activeDraft ? theme.colors.accent : theme.colors.border,
						color: !activeDraft
							? getCrewSemanticTextColor('accent', theme, colorBlindMode)
							: theme.colors.textDim,
					}}
					data-testid="crew-draft-preset-off"
				>
					Off
				</button>
				{PRESET_OPTIONS.map((preset) => {
					const isSelected = activeDraft?.presetId === preset.id;
					return (
						<button
							key={preset.id}
							type="button"
							onClick={() => void selectPreset(preset.id)}
							disabled={draftLoading}
							className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium transition-colors"
							style={{
								backgroundColor: isSelected ? theme.colors.accentDim : theme.colors.bgMain,
								borderColor: isSelected ? theme.colors.accent : theme.colors.border,
								color: isSelected
									? getCrewSemanticTextColor('accent', theme, colorBlindMode)
									: theme.colors.textMain,
							}}
							title={
								preset.id === 'auto'
									? 'Let Crew analyze your prompt and dynamically pick only the minimal team needed'
									: preset.label
							}
							data-testid={`crew-draft-preset-${preset.id}`}
						>
							{preset.id === 'auto' && <Sparkles className="w-3 h-3" aria-hidden="true" />}
							<span>{preset.shortLabel}</span>
						</button>
					);
				})}
			</div>

			{/* Selected persona alter-ego chips */}
			{activeDraft && (
				<div
					className="rounded border p-2 space-y-2"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
				>
					{isAutoDraft ? (
						<>
							<div className="flex items-center justify-between gap-2">
								<span
									className="inline-flex items-center gap-1 text-2xs font-medium"
									style={{ color: theme.colors.textMain }}
								>
									<Sparkles
										className="w-3 h-3"
										style={{ color: theme.colors.accent }}
										aria-hidden="true"
									/>
									<span>Auto Squad Selection</span>
								</span>
								<span className="text-2xs" style={{ color: theme.colors.textDim }}>
									Dynamic prompt routing
								</span>
							</div>
							<div
								className="text-2xs leading-relaxed"
								style={{ color: theme.colors.textDim }}
								data-testid="crew-draft-auto-summary"
							>
								Crew will analyze your prompt and dynamically select only the minimal installed
								persona skills needed for this work.
							</div>
						</>
					) : (
						<>
							<div className="flex items-center justify-between gap-2">
								<span className="text-2xs font-medium" style={{ color: theme.colors.textMain }}>
									Lineup ({activeDraft.personas.length}/{MAX_SQUAD_DRAFT_PERSONAS})
								</span>
								<span className="text-2xs" style={{ color: theme.colors.textDim }}>
									{activeDraft.weightEstimate.confidence === 'historical'
										? 'Historical medians'
										: activeDraft.weightEstimate.confidence === 'mixed'
											? 'Mixed medians + priors'
											: 'Static role priors'}
								</span>
							</div>

							<div className="flex flex-wrap gap-1" data-testid="crew-draft-lineup-chips">
								{activeDraft.personas.map((pid) => {
									const info = entryMap.get(pid);
									return (
										<span
											key={pid}
											className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}}
										>
											<CrewAvatar
												profile={{
													id: pid,
													displayName: info?.displayName ?? pid,
													squad: info?.squad ?? 'build',
													avatarDataUrl: info?.avatarDataUrl ?? null,
												}}
												theme={theme}
												colorBlindMode={colorBlindMode}
												size={16}
											/>
											<span>{info?.alterEgoName ?? pid}</span>
											<button
												type="button"
												onClick={() => void togglePersona(pid)}
												aria-label={`Remove ${pid} from draft`}
												className="opacity-60 hover:opacity-100"
											>
												<X className="w-2.5 h-2.5" aria-hidden="true" />
											</button>
										</span>
									);
								})}
							</div>
						</>
					)}

					{activeDraft.personas.length > 6 && (
						<div
							className="text-2xs"
							style={{ color: getCrewSemanticTextColor('warning', theme, colorBlindMode) }}
						>
							Large squads ({activeDraft.personas.length}/{MAX_SQUAD_DRAFT_PERSONAS}) increase
							coordination latency and billable token load.
						</div>
					)}

					{/* Seamless attachment status (+ read-only preview in Power User Mode) */}
					<div className="space-y-1.5">
						<div className="flex items-center justify-between gap-2">
							<span className="text-2xs" style={{ color: theme.colors.textDim }}>
								{powerUserMode
									? 'Attached seamlessly on send (Power User prompt active)'
									: 'Attached seamlessly on send (skills load lazily)'}
							</span>
							<div className="inline-flex items-center gap-2 shrink-0">
								<button
									type="button"
									onClick={handleOpenPowerUserSettings}
									className="inline-flex items-center gap-1 text-2xs hover:underline"
									style={{ color: getCrewSemanticTextColor('accent', theme, colorBlindMode) }}
									data-testid="crew-draft-power-user-link"
								>
									<Settings className="w-3 h-3" aria-hidden="true" />
									{powerUserMode ? 'Edit Prompt' : 'Power User'}
								</button>
								<button
									type="button"
									onClick={handleClear}
									className="inline-flex items-center gap-1 text-2xs hover:underline"
									style={{ color: theme.colors.textDim }}
									data-testid="crew-draft-remove-preamble"
								>
									<Trash2 className="w-3 h-3" aria-hidden="true" />
									Remove
								</button>
							</div>
						</div>
						{powerUserMode && (
							<pre
								className="w-full rounded border px-2 py-1.5 text-2xs font-mono whitespace-pre-wrap break-words"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-draft-preamble-preview"
							>
								{activeDraft.preamble}
							</pre>
						)}
					</div>

					{activeDraft.weightEstimate.historicalCostBandNote && (
						<div className="text-2xs" style={{ color: theme.colors.textDim }}>
							{activeDraft.weightEstimate.historicalCostBandNote}
						</div>
					)}
				</div>
			)}

			{/* Expandable custom persona toggle grid (strict <= 8 cap) */}
			<div>
				<button
					type="button"
					onClick={() => setCustomizeOpen((prev) => !prev)}
					className="inline-flex items-center gap-1 text-2xs font-medium"
					style={{ color: getCrewSemanticTextColor('accent', theme, colorBlindMode) }}
					data-testid="crew-draft-customize-toggle"
				>
					{customizeOpen ? (
						<ChevronDown className="w-3 h-3" aria-hidden="true" />
					) : (
						<ChevronRight className="w-3 h-3" aria-hidden="true" />
					)}
					Customize Personas (max {MAX_SQUAD_DRAFT_PERSONAS})
				</button>

				{customizeOpen && (
					<div
						className="mt-1.5 flex flex-wrap gap-1 max-h-28 overflow-y-auto p-1.5 rounded border"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-draft-custom-list"
					>
						{catalogEntries.map((entry) => {
							const selected = activeDraft?.personas.includes(entry.id) ?? false;
							const atCap =
								!selected && (activeDraft?.personas.length ?? 0) >= MAX_SQUAD_DRAFT_PERSONAS;
							return (
								<button
									key={entry.id}
									type="button"
									disabled={atCap}
									onClick={() => void togglePersona(entry.id)}
									className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs disabled:opacity-40"
									style={{
										backgroundColor: selected ? theme.colors.accentDim : theme.colors.bgActivity,
										borderColor: selected ? theme.colors.accent : theme.colors.border,
										color: selected
											? getCrewSemanticTextColor('accent', theme, colorBlindMode)
											: theme.colors.textMain,
									}}
									data-testid={`crew-draft-persona-${entry.id}`}
								>
									<span>{entry.displayName}</span>
								</button>
							);
						})}
					</div>
				)}
			</div>

			{draftError && (
				<div
					role="alert"
					className="rounded border p-2 space-y-1.5 text-2xs"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: getCrewSemanticColor('error', theme, colorBlindMode),
					}}
					data-testid="crew-draft-error"
				>
					<div style={{ color: getCrewSemanticTextColor('error', theme, colorBlindMode) }}>
						{draftError}
					</div>
					<div className="flex flex-wrap items-center gap-1.5">
						{lastFailedDraftReq && (
							<button
								type="button"
								disabled={draftLoading}
								onClick={handleRetryFailedDraft}
								className="px-2 py-0.5 rounded border font-medium disabled:opacity-50"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textMain,
								}}
								data-testid="crew-draft-retry-btn"
							>
								Retry
							</button>
						)}
						<button
							type="button"
							onClick={handleClear}
							className="px-2 py-0.5 rounded border"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-draft-dismiss-error-btn"
						>
							Continue without draft
						</button>
					</div>
				</div>
			)}

			<div className="text-2xs" style={{ color: theme.colors.textDim }}>
				Estimated Relative Weight compares multi-persona review loops against a 1.0x solo turn. No
				exact USD quote is guaranteed.
			</div>

			{surface !== 'batch-section' && (
				<div className="flex items-center justify-end gap-2 pt-1">
					<button
						type="button"
						onClick={handleClear}
						className="px-2 py-1 rounded border text-2xs"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
							backgroundColor: 'transparent',
						}}
					>
						Clear
					</button>
					<button
						type="button"
						disabled={!activeDraft}
						onClick={handleApply}
						className="px-2.5 py-1 rounded text-2xs font-medium disabled:opacity-40"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						data-testid="crew-draft-apply-btn"
					>
						Done
					</button>
				</div>
			)}
		</div>
	);

	// Collapsible section inside BatchRunnerModal (never clutters AutoRunToolbar)
	if (surface === 'batch-section') {
		return (
			<div
				className="mb-4 rounded border"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-batch-squad-section"
			>
				<button
					type="button"
					onClick={() => setOpen((prev) => !prev)}
					aria-expanded={open}
					className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs font-medium"
					style={{ color: theme.colors.textMain }}
					data-testid="crew-batch-squad-toggle"
				>
					<span className="inline-flex items-center gap-1.5">
						<Users
							className="w-3.5 h-3.5"
							style={{ color: theme.colors.accent }}
							aria-hidden="true"
						/>
						<span>Crew Squad Draft</span>
					</span>
					<span
						className="inline-flex items-center gap-1.5 text-2xs"
						style={{ color: theme.colors.textDim }}
					>
						<span>{activeDraftShortSummary}</span>
						{open ? (
							<ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
						) : (
							<ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
						)}
					</span>
				</button>
				{open && (
					<div className="px-3 pb-3 pt-1 border-t" style={{ borderColor: theme.colors.border }}>
						{draftEditorBody}
					</div>
				)}
			</div>
		);
	}

	// Desktop ToolbarControls or PromptComposerModal compact pill + anchored popover
	const popoverPriority =
		surface === 'prompt-modal'
			? MODAL_PRIORITIES.CREW_PROMPT_DRAFT_POPOVER
			: MODAL_PRIORITIES.CREW_DRAFT_POPOVER;

	return (
		<div
			ref={containerRef}
			className="relative inline-flex items-center"
			data-testid={`crew-draft-pill-wrap-${surface}`}
		>
			<button
				type="button"
				onClick={() => setOpen((prev) => !prev)}
				aria-expanded={open}
				aria-haspopup="dialog"
				className={`flex items-center gap-1 text-2xs px-2 py-1 rounded transition-colors ${
					activeDraft ? '' : 'opacity-60 hover:opacity-100'
				}`}
				style={{
					backgroundColor: activeDraft ? theme.colors.accentDim : 'transparent',
					color: activeDraft
						? getCrewSemanticTextColor('accent', theme, colorBlindMode)
						: theme.colors.textDim,
					border: `1px solid ${activeDraft ? theme.colors.accent : 'transparent'}`,
				}}
				title="Select a Crew squad (attached seamlessly when you send)"
				data-testid={`crew-draft-pill-${surface}`}
			>
				{isAutoDraft ? (
					<Sparkles className="w-3 h-3" aria-hidden="true" />
				) : (
					<Compass className="w-3 h-3" aria-hidden="true" />
				)}
				<span>
					{activeDraft
						? isAutoDraft
							? `Crew: Auto · ${weightLabel}`
							: `${activeDraft.presetId} (${activeDraft.personas.length}) · ${weightLabel}`
						: 'Crew: Off'}
				</span>
			</button>

			{open && (
				<>
					<CrewDraftPopoverLayer priority={popoverPriority} onClose={() => setOpen(false)} />
					<div
						role="dialog"
						aria-label="Crew Squad Draft Picker"
						className="absolute bottom-full right-0 mb-2 w-[360px] max-w-[90vw] rounded-lg border shadow-xl p-3 z-50"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid={`crew-draft-popover-${surface}`}
					>
						{draftEditorBody}
					</div>
				</>
			)}
		</div>
	);
}
