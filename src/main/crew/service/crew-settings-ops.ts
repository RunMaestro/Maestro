/**
 * Settings validation, normalization, and persistence helpers extracted from `CrewService`.
 *
 * 100% Electron-free. Enforces desktop-only path overrides, safe repo directory bounds,
 * loopback-only local inference SSRF guard, and directive template guardrails.
 */

import type { CrewSettingsPatch } from '../../../shared/crew/ipc';
import { validateCrewDirectiveTemplate } from '../../../shared/crew/promptGuardrails';
import type { CrewSettings } from '../../../shared/crew/types';
import type { EncoreSettingsReader } from '../../../shared/encoreFeatureDefaults';
import { validateSafeReposDir } from '../crew-setup-service';
import {
	assertLoopbackInferenceEndpoint,
	DEFAULT_CREW_LOCAL_INFERENCE_CONFIG,
	normalizeCrewLocalInferenceConfig,
} from '../local-inference';

export const CREW_SETTINGS_KEY = 'crewSettings';

export const DEFAULT_CREW_SETTINGS: CrewSettings = {
	configDirOverride: null,
	reposDirOverride: null,
	defaultBanterLevel: 'playful',
	banterMode: 'deterministic',
	spotlightAiPolishEnabled: false,
	spotlightProvider: 'auto',
	localInference: { ...DEFAULT_CREW_LOCAL_INFERENCE_CONFIG },
	powerUserMode: false,
	customDraftDirectiveTemplate: null,
	workspaceScope: 'current',
	defaultWindowMode: 'rolling',
	autonomyLevel: 'strategic',
	showLiveStatusBarChip: true,
	notifyOnGateRejection: true,
	sanitizedShareMode: false,
};

export interface CrewSettingsStore extends EncoreSettingsReader {
	set(key: string, value: unknown): void;
}

export function readCrewSettings(settingsStore: CrewSettingsStore): CrewSettings {
	const raw = settingsStore.get(CREW_SETTINGS_KEY);
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ...DEFAULT_CREW_SETTINGS };
	}
	const rec = raw as Partial<CrewSettings>;
	return {
		configDirOverride:
			typeof rec.configDirOverride === 'string' && rec.configDirOverride.trim()
				? rec.configDirOverride.trim()
				: null,
		reposDirOverride:
			typeof rec.reposDirOverride === 'string' && rec.reposDirOverride.trim()
				? rec.reposDirOverride.trim()
				: null,
		defaultBanterLevel:
			rec.defaultBanterLevel === 'off' ||
			rec.defaultBanterLevel === 'playful' ||
			rec.defaultBanterLevel === 'unhinged-lite'
				? rec.defaultBanterLevel
				: DEFAULT_CREW_SETTINGS.defaultBanterLevel,
		banterMode:
			rec.banterMode === 'ai_spiced' || rec.banterMode === 'deterministic'
				? rec.banterMode
				: DEFAULT_CREW_SETTINGS.banterMode,
		spotlightAiPolishEnabled: Boolean(rec.spotlightAiPolishEnabled),
		spotlightProvider:
			typeof rec.spotlightProvider === 'string' && rec.spotlightProvider.trim()
				? rec.spotlightProvider.trim()
				: DEFAULT_CREW_SETTINGS.spotlightProvider,
		localInference: normalizeCrewLocalInferenceConfig(
			rec.localInference,
			DEFAULT_CREW_LOCAL_INFERENCE_CONFIG
		),
		powerUserMode: Boolean(rec.powerUserMode),
		customDraftDirectiveTemplate: (() => {
			if (typeof rec.customDraftDirectiveTemplate !== 'string') return null;
			const validated = validateCrewDirectiveTemplate(rec.customDraftDirectiveTemplate);
			return validated.ok ? validated.normalized : null;
		})(),
		workspaceScope: rec.workspaceScope === 'all' ? 'all' : 'current',
		defaultWindowMode: rec.defaultWindowMode === 'calendar' ? 'calendar' : 'rolling',
		autonomyLevel: DEFAULT_CREW_SETTINGS.autonomyLevel,
		showLiveStatusBarChip:
			typeof rec.showLiveStatusBarChip === 'boolean'
				? rec.showLiveStatusBarChip
				: DEFAULT_CREW_SETTINGS.showLiveStatusBarChip,
		notifyOnGateRejection:
			typeof rec.notifyOnGateRejection === 'boolean'
				? rec.notifyOnGateRejection
				: DEFAULT_CREW_SETTINGS.notifyOnGateRejection,
		sanitizedShareMode:
			typeof rec.sanitizedShareMode === 'boolean'
				? rec.sanitizedShareMode
				: DEFAULT_CREW_SETTINGS.sanitizedShareMode,
	};
}

export function applyCrewSettingsPatch(
	settingsStore: CrewSettingsStore,
	patch: CrewSettingsPatch,
	options: { caller: 'desktop' | 'cli' | 'web'; homeDir: string }
): {
	next: CrewSettings;
	validatedConfigDirOverride: string | null | undefined;
	validatedReposDirOverride: string | null | undefined;
} {
	const hasPathOverrideMutation =
		patch.configDirOverride !== undefined || patch.reposDirOverride !== undefined;
	if (options.caller !== 'desktop' && hasPathOverrideMutation) {
		throw new Error('Refused Crew path-override mutation from non-desktop caller');
	}

	let validatedConfigDirOverride: string | null | undefined;
	if (patch.configDirOverride !== undefined) {
		if (patch.configDirOverride === null) {
			validatedConfigDirOverride = null;
		} else if (typeof patch.configDirOverride !== 'string') {
			throw new Error('Invalid configDirOverride: must be a string or null');
		} else {
			const trimmed = patch.configDirOverride.trim();
			if (trimmed.length === 0) {
				validatedConfigDirOverride = null;
			} else {
				const check = validateSafeReposDir(trimmed, { homeDir: options.homeDir });
				if (!check.ok) {
					throw new Error(`Invalid configDirOverride: ${check.reason}`);
				}
				validatedConfigDirOverride = check.resolvedPath;
			}
		}
	}

	let validatedReposDirOverride: string | null | undefined;
	if (patch.reposDirOverride !== undefined) {
		if (patch.reposDirOverride === null) {
			validatedReposDirOverride = null;
		} else if (typeof patch.reposDirOverride !== 'string') {
			throw new Error('Invalid reposDirOverride: must be a string or null');
		} else {
			const trimmed = patch.reposDirOverride.trim();
			if (trimmed.length === 0) {
				validatedReposDirOverride = null;
			} else {
				const check = validateSafeReposDir(trimmed, { homeDir: options.homeDir });
				if (!check.ok) {
					throw new Error(`Invalid reposDirOverride: ${check.reason}`);
				}
				validatedReposDirOverride = check.resolvedPath;
			}
		}
	}

	const current = readCrewSettings(settingsStore);
	const next: CrewSettings = {
		...current,
		...(validatedConfigDirOverride !== undefined
			? { configDirOverride: validatedConfigDirOverride }
			: {}),
		...(validatedReposDirOverride !== undefined
			? { reposDirOverride: validatedReposDirOverride }
			: {}),
		...(patch.defaultBanterLevel !== undefined
			? { defaultBanterLevel: patch.defaultBanterLevel }
			: {}),
		...(patch.banterMode !== undefined ? { banterMode: patch.banterMode } : {}),
		...(patch.spotlightAiPolishEnabled !== undefined
			? { spotlightAiPolishEnabled: patch.spotlightAiPolishEnabled }
			: {}),
		...(patch.spotlightProvider !== undefined
			? { spotlightProvider: patch.spotlightProvider }
			: {}),
		...(patch.localInference !== undefined
			? {
					localInference: (() => {
						if (
							typeof patch.localInference?.endpoint === 'string' &&
							patch.localInference.endpoint.trim().length > 0
						) {
							// Enforce loopback-only SSRF guard before persisting.
							assertLoopbackInferenceEndpoint(patch.localInference.endpoint);
						}
						return normalizeCrewLocalInferenceConfig(
							{ ...current.localInference, ...patch.localInference },
							current.localInference
						);
					})(),
				}
			: {}),
		...(patch.powerUserMode !== undefined ? { powerUserMode: Boolean(patch.powerUserMode) } : {}),
		...(patch.customDraftDirectiveTemplate !== undefined
			? {
					customDraftDirectiveTemplate: (() => {
						if (patch.customDraftDirectiveTemplate === null) return null;
						const check = validateCrewDirectiveTemplate(patch.customDraftDirectiveTemplate);
						if (!check.ok) {
							throw new Error(check.errors[0] ?? 'Invalid Crew directive template.');
						}
						return check.normalized;
					})(),
				}
			: {}),
		...(patch.workspaceScope !== undefined ? { workspaceScope: patch.workspaceScope } : {}),
		...(patch.defaultWindowMode !== undefined
			? { defaultWindowMode: patch.defaultWindowMode }
			: {}),
		...(patch.showLiveStatusBarChip !== undefined
			? { showLiveStatusBarChip: patch.showLiveStatusBarChip }
			: {}),
		...(patch.notifyOnGateRejection !== undefined
			? { notifyOnGateRejection: patch.notifyOnGateRejection }
			: {}),
		...(patch.sanitizedShareMode !== undefined
			? { sanitizedShareMode: Boolean(patch.sanitizedShareMode) }
			: {}),
		// Autonomy remains strictly read-only in MVP
		autonomyLevel: current.autonomyLevel,
	};
	settingsStore.set(CREW_SETTINGS_KEY, next);
	return { next, validatedConfigDirOverride, validatedReposDirOverride };
}
