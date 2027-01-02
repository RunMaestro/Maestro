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
import { isWordTypo, wordFormsPattern } from '../../utils/wordForms';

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
	 * The entry to land on while this control is not on screen: some controls
	 * show only after another one is turned on or a section is expanded.
	 */
	parentId?: string;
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

/** `Settings:` in front of a query: the label every setting has in the command palette. */
const SETTINGS_PREFIX = /^settings?\s*:/;

/** Words that say nothing about which setting is meant ("how do i prevent sleep"). */
const FILLER_WORDS = new Set(
	(
		'a an and are as at be by can could do does for how i if in is it make me my of or please ' +
		'setting settings should so that the this to want what when where with would you your'
	).split(' ')
);

/**
 * What somebody wants done, not what to ("stop sleeping", "close tab"). These
 * words still match a label, but alone they never point at a setting.
 */
const ACTION_WORDS = new Set(
	(
		'add allow always change close create delete disable enable hide keep keeps let move never new ' +
		'off on open remove reset run set show start stop turn use'
	).split(' ')
);

/** A label word in more settings than this does not point at one of them ("agent", "tab"). */
const MAX_POINTED_AT = 4;

/** The most words of a query that a listed setting may lack. */
const MAX_MISSING_WORDS = 2;

/** The most settings listed when the query also has a word that none of them has. */
const MAX_PARTIAL_RESULTS = 5;

/** The closer the whole query is to a label, the surer it is the setting somebody read and typed. */
function namedAsTyped(label: string, query: string): number {
	if (label === query) return 3;
	if (label.startsWith(query)) return 2;
	return label.includes(query) ? 1 : 0;
}

/** Where a term was found in one setting. */
interface TermHit {
	score: number;
	/** It is a whole word of the label, in some form, and not a piece of a longer one. */
	named: boolean;
}

/**
 * Search settings by query string, best match first: label, then description,
 * then tab label and keywords. Settings search and the command palette share it.
 *
 * - Words match in any order and by their start or middle ("prev sle").
 * - A word also matches its other forms ("sleeping" finds "sleep").
 * - A word that no setting has is read as a typo of one ("slep").
 * - When no setting has every word, the settings that the other words point at
 *   are listed ("laptop sleeping"). A word that many labels share points nowhere.
 * - `*` counts as a space, and a leading `Settings:` is ignored. `Settings:`
 *   alone lists every setting.
 * - A query under `MIN_SUBSTRING_QUERY_LENGTH` characters matches whole words only.
 */
export function searchSettings(
	query: string,
	additional: SearchableSetting[] = [],
	encoreFeatures?: Partial<EncoreFeatureFlags>
): SearchableSetting[] {
	const typed = query.toLowerCase().replace(/\*/g, ' ').trim();
	if (!typed) return [];
	const q = typed.replace(SETTINGS_PREFIX, '').trim();

	const candidates = [...ALL_SEARCHABLE_SETTINGS, ...additional].filter(
		(setting) =>
			!encoreFeatures ||
			!setting.requiresEncore ||
			(encoreFeatures[setting.requiresEncore] === true &&
				// A setting that needs one feature but sits in another's tile needs both.
				(!setting.encoreTile || encoreFeatures[setting.encoreTile] === true))
	);
	if (!q) return candidates;

	const allTerms = q.split(/\s+/);
	const meaningful = allTerms.filter((term) => !FILLER_WORDS.has(term));
	if (q.length < MIN_SUBSTRING_QUERY_LENGTH) {
		return meaningful.length > 0 ? searchShortQuery(meaningful, candidates, encoreFeatures) : [];
	}
	const terms = meaningful.length > 0 ? meaningful : allTerms;

	const entries = candidates.map((setting) => {
		const keywords = [
			...(setting.keywords || []),
			...activeEncoreKeywords(setting, encoreFeatures),
		].join(' ');
		const label = setting.label.toLowerCase();
		const other = `${setting.tabLabel} ${keywords}`.toLowerCase();
		return {
			setting,
			label,
			other,
			// Strongest field first: a term scores where it first appears.
			fields: [
				{ text: label, weight: 3 },
				{ text: (setting.description || '').toLowerCase(), weight: 2 },
				{ text: other, weight: 1 },
			],
		};
	});

	// Per term, where each entry has it.
	const hits = terms.map((term): (TermHit | null)[] => {
		// One or two letters occur inside nearly every word, so they match a start.
		const start =
			term.length < MIN_SUBSTRING_QUERY_LENGTH && /^[a-z0-9]+$/.test(term)
				? new RegExp(`\\b${term}`)
				: null;
		const asTyped = (text: string) => (start ? start.test(text) : text.includes(term));
		const forms = wordFormsPattern(term);
		const found = entries.map((entry) => {
			const field = entry.fields.find(({ text }) => asTyped(text) || forms?.test(text));
			if (!field) return null;
			// Another form of the word ranks below the same field with the word as typed.
			const score = asTyped(field.text) ? field.weight : field.weight - 0.5;
			const named = forms?.test(entry.label) || words(entry.label).includes(term);
			return { score, named };
		});
		if (found.some(Boolean) || !/^[a-z]{3,}$/.test(term)) return found;
		// "sleping" is a typo of "sleeping", and the setting says "sleep".
		const stem = term.replace(/(?:ing|ed|s)$/, '');
		const isTypo = (word: string) =>
			isWordTypo(term, word) || (stem.length >= 4 && isWordTypo(stem, word));
		return entries.map(({ label, other }) => {
			if (words(label).some(isTypo)) return { score: 1.5, named: true };
			return words(other).some(isTypo) ? { score: 0.5, named: false } : null;
		});
	});

	const scored = entries.map(({ setting, label }, i) => ({
		setting,
		missing: hits.filter((row) => !row[i]),
		score: hits.reduce((sum, row) => sum + (row[i]?.score ?? 0), 0) + namedAsTyped(label, q),
	}));
	type Scored = (typeof scored)[number];
	const byScore = (a: Scored, b: Scored) => b.score - a.score;

	const full = scored.filter((entry) => entry.missing.length === 0);
	if (full.length > 0) return full.sort(byScore).map((entry) => entry.setting);

	// A word no setting has says nothing, so it does not count against a setting.
	const known = hits.filter((row) => row.some(Boolean));
	const pointing = hits.filter(
		(row, i) =>
			!ACTION_WORDS.has(terms[i]) && row.filter((hit) => hit?.named).length <= MAX_POINTED_AT
	);
	return scored
		.filter(
			(entry, i) =>
				entry.missing.length <= MAX_MISSING_WORDS &&
				entry.missing.filter((row) => known.includes(row)).length <= known.length / 2 &&
				pointing.some((row) => row[i]?.named)
		)
		.sort((a, b) => a.missing.length - b.missing.length || byScore(a, b))
		.slice(0, MAX_PARTIAL_RESULTS)
		.map((entry) => entry.setting);
}
