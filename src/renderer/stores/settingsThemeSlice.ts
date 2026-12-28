/**
 * Theme and appearance settings slice for settingsStore (color theme, fonts,
 * colorblind mode).
 */

import type { StateCreator } from 'zustand';
import type { ThemeId, ThemeColors } from '../types';
import { DEFAULT_CUSTOM_THEME_COLORS } from '../constants/themes';
import { resolveThemeId } from '../../shared/theme-types';
import { TYPOGRAPHY_PRESETS, type TypographyPresetId } from '../../shared/typographyPresets';
import { MAESTRO_FONT_STACK } from '../../shared/fontStack';
import type { GlossLevel } from '../../shared/themeGloss';
import { DEFAULT_GLOSS_LEVEL, asGlossLevel } from '../../shared/themeGloss';
import {
	BASE_FONT_SIZE_DEFAULT,
	FONT_ZOOM_DEFAULT,
	SURFACE_FONT_SIZE_MAX,
	SURFACE_FONT_SIZE_MIN,
	TYPOGRAPHY_SURFACE_LIST,
	TYPOGRAPHY_SURFACE_SPECS,
	canInherit,
	clampFontZoom,
	clampSurfaceFontSize,
	parseHeadingTypography,
	withHeadingStyle,
	HEADING_TYPOGRAPHY_KEY,
	type HeadingLevel,
	type HeadingTypography,
	type TypographySurface,
} from '../../shared/typography';
import {
	captureTypographySnapshot,
	parseTypographySnapshot,
	typographySnapshotPatch,
	type TypographySnapshot,
} from '../../shared/typographySnapshot';
import type { SettingsStore } from './settingsStore';
import {
	createPersistedSettings,
	isTrue,
	persistedSetting,
	toBoolean,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

function coerceLegacyColorBlindMode(raw: unknown): boolean {
	// Legacy installs and the mobile/web client persist this as a string
	// ('none', 'enabled', 'deuteranopia', 'protanopia', 'tritanopia', or 'false').
	return (
		raw === true || (typeof raw === 'string' && raw !== 'none' && raw !== 'false' && raw !== '')
	);
}

const themePersistedSettings = createPersistedSettings({
	fontFamily: MAESTRO_FONT_STACK,
	terminalFontFamily: '',
	chatFontFamily: '',
	filePreviewFontFamily: '',
	fileEditorFontFamily: '',
	/** Interface font size in px, before zoom. Base every other surface inherits when 0. */
	fontSize: BASE_FONT_SIZE_DEFAULT,
	/** Cmd+= / Cmd+- multiplier, applied to every surface equally. */
	fontZoom: persistedSetting(FONT_ZOOM_DEFAULT, {
		sanitize: clampFontZoom,
		hydrate: (raw) => clampFontZoom(Number(raw)),
	}),
	activeThemeId: persistedSetting<ThemeId>('dracula', {
		hydrate: (raw) => resolveThemeId(raw),
	}),
	/** Follow the device's light/dark appearance instead of `activeThemeId`. */
	themeFollowSystem: persistedSetting(false, { hydrate: isTrue }),
	/** Theme shown while following the system and the device is light. */
	lightThemeId: persistedSetting<ThemeId>('github-light', {
		hydrate: (raw) => resolveThemeId(raw, 'github-light'),
	}),
	/** Theme shown while following the system and the device is dark. */
	darkThemeId: persistedSetting<ThemeId>('dracula', {
		hydrate: (raw) => resolveThemeId(raw),
	}),
	customThemeColors: persistedSetting<ThemeColors>(DEFAULT_CUSTOM_THEME_COLORS),
	customThemeBaseId: persistedSetting<ThemeId>('dracula', {
		hydrate: (raw) => resolveThemeId(raw),
	}),
	colorBlindMode: persistedSetting(false, { hydrate: coerceLegacyColorBlindMode }),
	themeGloss: persistedSetting<GlossLevel>(DEFAULT_GLOSS_LEVEL, {
		sanitize: asGlossLevel,
		hydrate: asGlossLevel,
	}),
	typographyPromptSeen: persistedSetting(false, { hydrate: toBoolean }),
	themePromptSeen: persistedSetting(false, { hydrate: toBoolean }),
	updatesPromptSeen: persistedSetting(false, { hydrate: toBoolean }),
	agentPowersPromptSeen: persistedSetting(false, { hydrate: toBoolean }),
});

export interface ThemeState extends PersistedState<typeof themePersistedSettings.specs> {
	documentGraphFontFamily: string;
	chatFontSize: number;
	terminalFontSize: number;
	filePreviewFontSize: number;
	fileEditorFontSize: number;
	documentGraphFontSize: number;
	/** Per-level font family and size overrides for rendered markdown headings. */
	headingTypography: HeadingTypography;
	/** The user's own saved fonts and sizes, or null when never saved. */
	typographySnapshot: TypographySnapshot | null;
}

export interface ThemeActions extends PersistedActions<typeof themePersistedSettings.specs> {
	setSurfaceFontFamily: (surface: TypographySurface, value: string) => void;
	setSurfaceFontSize: (surface: TypographySurface, value: number) => void;
	/** Override one heading level's family. Empty restores the surrounding text font. */
	setHeadingFontFamily: (level: HeadingLevel, value: string) => void;
	/** Override one heading level's size in px. 0 restores the default size. */
	setHeadingFontSize: (level: HeadingLevel, value: number) => void;
	/** Clear every heading override, or just one level's. */
	resetHeadingTypography: (level?: HeadingLevel) => void;
	/** Restore both fonts and sizes to a preset. The Factory Reset control. */
	resetTypography: (id: TypographyPresetId) => void;
	/** Copy the current fonts and sizes into the single snapshot slot. */
	saveTypographySnapshot: () => void;
	/** Put the saved fonts and sizes back. A no-op when nothing is saved. */
	restoreTypographySnapshot: () => void;
	/** Write all five font settings at once from a typography preset. */
	applyTypographyPreset: (id: TypographyPresetId) => void;
}

export type ThemeSlice = ThemeState & ThemeActions;

export const createThemeSlice: StateCreator<SettingsStore, [], [], ThemeSlice> = (set, get) => ({
	...themePersistedSettings.buildSlice(set),
	documentGraphFontFamily: '',
	chatFontSize: 0,
	terminalFontSize: 0,
	filePreviewFontSize: 0,
	fileEditorFontSize: 0,
	documentGraphFontSize: 0,
	headingTypography: {},
	typographySnapshot: null,

	setSurfaceFontFamily: (surface, value) => {
		const spec = TYPOGRAPHY_SURFACE_SPECS[surface];
		set({ [spec.fontKey]: value } as Partial<ThemeState>);
		window.maestro.settings.set(spec.fontKey, value);
	},

	setSurfaceFontSize: (surface, value) => {
		const spec = TYPOGRAPHY_SURFACE_SPECS[surface];
		// The interface surface is the base of the inheritance chain, so a 0
		// there would mean "inherit from myself". Clamp against the base bounds instead.
		if (!canInherit(spec)) {
			const clamped = Math.max(
				SURFACE_FONT_SIZE_MIN,
				Math.min(SURFACE_FONT_SIZE_MAX, Math.round(value) || BASE_FONT_SIZE_DEFAULT)
			);
			set({ fontSize: clamped });
			window.maestro.settings.set('fontSize', clamped);
			return;
		}
		const clamped = clampSurfaceFontSize(value);
		set({ [spec.sizeKey]: clamped } as Partial<ThemeState>);
		window.maestro.settings.set(spec.sizeKey, clamped);
	},

	setHeadingFontFamily: (level, value) => {
		const next = withHeadingStyle(get().headingTypography, level, { fontFamily: value });
		set({ headingTypography: next });
		window.maestro.settings.set(HEADING_TYPOGRAPHY_KEY, next);
	},

	setHeadingFontSize: (level, value) => {
		const next = withHeadingStyle(get().headingTypography, level, { fontSize: value });
		set({ headingTypography: next });
		window.maestro.settings.set(HEADING_TYPOGRAPHY_KEY, next);
	},

	resetHeadingTypography: (level) => {
		let next: HeadingTypography = {};
		if (level) {
			next = { ...get().headingTypography };
			delete next[level];
		}
		set({ headingTypography: next });
		window.maestro.settings.set(HEADING_TYPOGRAPHY_KEY, next);
	},

	resetTypography: (id) => {
		const preset = TYPOGRAPHY_PRESETS[id];
		// Zoom is deliberately NOT reset - it is an accessibility accommodation.
		const patch = { ...preset.fonts, ...preset.sizes };
		set(patch);
		for (const [key, value] of Object.entries(patch)) {
			window.maestro.settings.set(key, value);
		}
	},

	saveTypographySnapshot: () => {
		const snapshot = captureTypographySnapshot(get() as unknown as Record<string, unknown>);
		set({ typographySnapshot: snapshot });
		window.maestro.settings.set('typographySnapshot', snapshot);
	},

	restoreTypographySnapshot: () => {
		const snapshot = get().typographySnapshot;
		if (!snapshot) return;
		const patch = typographySnapshotPatch(snapshot);
		set(patch as Partial<ThemeState>);
		for (const [key, value] of Object.entries(patch)) {
			window.maestro.settings.set(key, value);
		}
	},

	applyTypographyPreset: (id) => {
		const fonts = TYPOGRAPHY_PRESETS[id].fonts;
		set(fonts);
		for (const [key, value] of Object.entries(fonts)) {
			window.maestro.settings.set(key, value);
		}
	},
});

/** Mutates `patch` in place with any persisted Theme/Appearance fields found in `allSettings`. */
export function hydrateThemeSettings(
	allSettings: Record<string, unknown>,
	patch: Partial<ThemeState>
): void {
	themePersistedSettings.hydrate(allSettings, patch);

	if (allSettings['documentGraphFontFamily'] !== undefined) {
		patch.documentGraphFontFamily = allSettings['documentGraphFontFamily'] as string;
	}

	for (const spec of TYPOGRAPHY_SURFACE_LIST) {
		if (!canInherit(spec)) continue;
		const raw = allSettings[spec.sizeKey];
		if (raw !== undefined) {
			(patch as Record<string, unknown>)[spec.sizeKey] = clampSurfaceFontSize(Number(raw));
		}
	}

	if (allSettings[HEADING_TYPOGRAPHY_KEY] !== undefined) {
		patch.headingTypography = parseHeadingTypography(allSettings[HEADING_TYPOGRAPHY_KEY]);
	}

	if (allSettings['typographySnapshot'] !== undefined) {
		patch.typographySnapshot = parseTypographySnapshot(allSettings['typographySnapshot']);
	}
}
