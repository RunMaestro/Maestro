/**
 * Searchable Settings Registry
 *
 * Each tab exports its searchable settings entries. The SettingsModal
 * composes them into a single flat list for cross-tab search.
 *
 * When adding or editing an entry, ensure `keywords` covers every visible
 * string a user would type after seeing the section in the UI - section
 * headings, sub-headings, and notable button labels. The DOM-parity test in
 * searchableSettings.test.ts catches missing entries, but it cannot catch
 * keyword drift from rendered text. Add a query to the `it.each` block in
 * that test for any new visible string you want guaranteed-findable.
 */

import { GENERAL_SETTINGS } from './searchableSettingsGeneral';
import { DISPLAY_SETTINGS } from './searchableSettingsDisplay';
import {
	SHORTCUTS_SETTINGS,
	THEME_SETTINGS,
	SSH_SETTINGS,
	ENVIRONMENT_SETTINGS,
	PROMPTS_SETTINGS,
	ABOUT_SETTINGS,
} from './searchableSettingsMisc';
import { NOTIFICATION_SETTINGS, AI_COMMANDS_SETTINGS } from './searchableSettingsNotifications';
import { ENCORE_SETTINGS } from './searchableSettingsEncore';
import type { EncoreFeatureFlags } from '../../types';
import type { PanelContribution } from '../../../shared/plugins/contributions';
import { pluginSettingsId } from '../../../shared/plugins/panel-host';
import { wordFormsPattern } from '../../utils/wordForms';

export interface SearchableSetting {
	/** Unique id used as data-setting-id on the DOM element */
	id: string;
	/** Which tab this setting lives in */
	tab:
		| 'about'
		| 'general'
		| 'display'
		| 'shortcuts'
		| 'theme'
		| 'notifications'
		| 'aicommands'
		| 'ssh'
		| 'environment'
		| 'encore'
		| 'prompts'
		| `plugin-settings:${string}`;
	/** Human-readable tab label */
	tabLabel: string;
	/** The setting's visible title */
	label: string;
	/** Optional description text (shown below the title in UI) */
	description?: string;
	/** Extra keywords for search matching (not displayed) */
	keywords?: string[];
	/**
	 * Element to scroll to instead of `id`, for a setting whose control lives
	 * OUTSIDE the Settings modal (the Cue retention dial sits in the Cue
	 * modal's Activity Log header). Without this the jump would hunt for an id
	 * the Settings content never renders and quietly give up, leaving the user
	 * on a tab with nothing highlighted. Point it at the nearest section that
	 * does render so the result still lands somewhere meaningful.
	 */
	jumpToId?: string;
	/**
	 * Encore Feature this setting configures. The entry is left out of search
	 * while that feature is off, so a disabled feature's options cannot be
	 * found. Do NOT set it on the feature's own tile entry: the tile is how the
	 * user turns the feature on, so it has to stay findable.
	 */
	requiresEncore?: keyof EncoreFeatureFlags;
	/**
	 * Keywords that match only while the named Encore Feature is on, for an
	 * always-present setting that also touches a feature (Prevent Sleep counts
	 * scheduled Cue pipelines). A disabled feature's name must lead nowhere, so
	 * the description stays feature-neutral and these carry the feature terms.
	 */
	encoreKeywords?: { [K in keyof EncoreFeatureFlags]?: string[] };
	/**
	 * The Plugins tile whose details pane renders this entry's anchor, when the
	 * entry is that tile's own (it has no `requiresEncore`). A jump opens the
	 * tile first: the anchor is not mounted while the grid shows, so without
	 * this the jump would land on the grid and give up.
	 */
	encoreTile?: keyof EncoreFeatureFlags;
}

// ---------------------------------------------------------------------------
// Composed registry
// ---------------------------------------------------------------------------
export const ALL_SEARCHABLE_SETTINGS: SearchableSetting[] = [
	...ABOUT_SETTINGS,
	...GENERAL_SETTINGS,
	...DISPLAY_SETTINGS,
	...SHORTCUTS_SETTINGS,
	...THEME_SETTINGS,
	...NOTIFICATION_SETTINGS,
	...AI_COMMANDS_SETTINGS,
	...SSH_SETTINGS,
	...ENVIRONMENT_SETTINGS,
	...ENCORE_SETTINGS,
	...PROMPTS_SETTINGS,
];

const SETTING_BY_ID = new Map(ALL_SEARCHABLE_SETTINGS.map((s) => [s.id, s] as const));

/** The built-in entry with this id (plugin panels are not in the registry). */
export function findSearchableSetting(settingId: string): SearchableSetting | undefined {
	return SETTING_BY_ID.get(settingId);
}

/**
 * The Plugins tile a jump to `settingId` has to open, or undefined when the
 * anchor is not inside one. Sub-settings live in their feature's tile, so
 * `requiresEncore` names it; a tile's own entry names it with `encoreTile`.
 */
export function encoreTileForSetting(settingId: string): keyof EncoreFeatureFlags | undefined {
	const entry = findSearchableSetting(settingId);
	if (entry?.tab !== 'encore') return undefined;
	return entry.encoreTile ?? entry.requiresEncore;
}

/** Search entries for the plugin panels that live in Settings, one per panel. */
export function pluginPanelSettings(panels: readonly PanelContribution[]): SearchableSetting[] {
	return panels
		.filter((panel) => panel.placement === 'settings')
		.map((panel) => ({
			id: pluginSettingsId(panel.id),
			tab: pluginSettingsId(panel.id),
			tabLabel: 'Plugin settings',
			label: panel.title,
			description: `Settings from ${panel.pluginId}.`,
			keywords: [panel.pluginId, panel.localId],
		}));
}

/** The entry's `encoreKeywords` whose feature is on (all of them when no flags are given). */
function activeEncoreKeywords(
	setting: SearchableSetting,
	encoreFeatures: Partial<EncoreFeatureFlags> | undefined
): string[] {
	if (!setting.encoreKeywords) return [];
	const out: string[] = [];
	for (const [flag, words] of Object.entries(setting.encoreKeywords)) {
		if (!words) continue;
		if (encoreFeatures && encoreFeatures[flag as keyof EncoreFeatureFlags] !== true) continue;
		out.push(...words);
	}
	return out;
}

/**
 * A query shorter than this matches whole words in a setting's label, tab, or
 * keywords only. Substring matching starts at this length: one or two letters
 * occur in nearly every description, and every match opens its section.
 */
export const MIN_SUBSTRING_QUERY_LENGTH = 3;

function words(text: string): string[] {
	return text.split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * The settings a short query names outright ("gh", "ai", "ui"): every term must
 * be a whole word of the label, tab label, or keywords.
 */
function searchShortQuery(
	terms: string[],
	candidates: SearchableSetting[],
	encoreFeatures: Partial<EncoreFeatureFlags> | undefined
): SearchableSetting[] {
	return candidates
		.map((setting) => {
			const label = new Set(words(setting.label.toLowerCase()));
			const other = new Set(
				words(
					[
						setting.tabLabel,
						...(setting.keywords || []),
						...activeEncoreKeywords(setting, encoreFeatures),
					]
						.join(' ')
						.toLowerCase()
				)
			);
			let score = 0;
			for (const term of terms) {
				if (label.has(term)) score += 3;
				else if (other.has(term)) score += 1;
				else return null;
			}
			return { setting, score };
		})
		.filter((entry): entry is { setting: SearchableSetting; score: number } => entry !== null)
		.sort((a, b) => b.score - a.score)
		.map((entry) => entry.setting);
}

/**
 * Search settings by query string. Matches against label, description, tab label, and keywords.
 * Returns matching settings sorted by relevance (label match first, then description, then keywords).
 * A query under `MIN_SUBSTRING_QUERY_LENGTH` characters matches whole words only.
 * A term also matches other forms of its word ("sleeping" finds "sleep"), ranked
 * below the same field matching it as typed.
 */
export function searchSettings(
	query: string,
	additional: SearchableSetting[] = [],
	encoreFeatures?: Partial<EncoreFeatureFlags>
): SearchableSetting[] {
	if (!query.trim()) return [];
	const q = query.toLowerCase().trim();
	const terms = q.split(/\s+/);

	const candidates = [...ALL_SEARCHABLE_SETTINGS, ...additional].filter(
		(setting) =>
			!encoreFeatures ||
			!setting.requiresEncore ||
			(encoreFeatures[setting.requiresEncore] === true &&
				// A setting that needs one feature but sits in another's tile needs both.
				(!setting.encoreTile || encoreFeatures[setting.encoreTile] === true))
	);
	if (q.length < MIN_SUBSTRING_QUERY_LENGTH) {
		return searchShortQuery(terms, candidates, encoreFeatures);
	}

	const matchers = terms.map((term) => ({ term, forms: wordFormsPattern(term) }));

	return candidates
		.map((setting) => {
			const keywords = [
				...(setting.keywords || []),
				...activeEncoreKeywords(setting, encoreFeatures),
			].join(' ');
			// Strongest field first: a term scores where it first appears.
			const fields = [
				{ text: setting.label.toLowerCase(), weight: 3 },
				{ text: (setting.description || '').toLowerCase(), weight: 2 },
				{ text: `${setting.tabLabel} ${keywords}`.toLowerCase(), weight: 1 },
			];

			let score = 0;
			for (const { term, forms } of matchers) {
				const exact = fields.find((field) => field.text.includes(term));
				const match = exact ?? (forms && fields.find((field) => forms.test(field.text)));
				// Every search term must appear somewhere
				if (!match) return null;
				score += exact ? match.weight : match.weight - 0.5;
			}

			return { setting, score };
		})
		.filter(Boolean)
		.sort((a, b) => b!.score - a!.score)
		.map((entry) => entry!.setting);
}
