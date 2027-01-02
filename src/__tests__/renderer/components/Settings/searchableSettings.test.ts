/**
 * Tests for searchableSettings.ts
 *
 * Tests the search algorithm, scoring, and registry completeness.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
	FONT_SURFACE_SETTING_IDS,
	HEADING_SETTING_IDS,
	TOOLBAR_BUTTON_SETTING_IDS,
} from '../../../../renderer/components/Settings/searchableSettingsDisplay';
import { THROUGHPUT_GAUGE_SETTING_IDS } from '../../../../renderer/components/Settings/searchableSettingsEncore';
import {
	searchSettings,
	ALL_SEARCHABLE_SETTINGS,
	encoreTileForSetting,
	findSearchableSetting,
	MIN_SUBSTRING_QUERY_LENGTH,
} from '../../../../renderer/components/Settings/searchableSettings';

const RENDERER_ROOT = resolve(__dirname, '../../../../renderer');

function walkTsx(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walkTsx(full, out);
		else if (full.endsWith('.tsx')) out.push(full);
	}
	return out;
}

function collectRenderedSettingIds(): { id: string; file: string }[] {
	const matches: { id: string; file: string }[] = [];
	// IDs use kebab-case for legacy entries (e.g. `general-thinking-mode`) and
	// also accept dotted notation that mirrors a `settingsMetadata` key.
	// Written as a prop (`data-setting-id="x"`), as a field of a declarative row
	// (`'data-setting-id': 'x'`), or passed down by name (`gitignoreSettingId="x"`).
	const re = /(?:data-setting-id|SettingId)(?:=|': )["']([A-Za-z0-9.-]+)["']/g;
	for (const file of walkTsx(RENDERER_ROOT)) {
		const src = readFileSync(file, 'utf8');
		for (const m of src.matchAll(re)) {
			matches.push({ id: m[1], file });
		}
	}
	return matches;
}

describe('searchableSettings', () => {
	it.each([
		'notification center',
		'queued reply',
		'expand details',
		'keyboard navigation',
		'auto run task',
	])('finds inbox preferences for %s', (query) => {
		expect(searchSettings(query).some((s) => s.id === 'notifications-center')).toBe(true);
	});

	it.each([
		'autopilot',
		'automatic repairs',
		'supervision',
		'merge approval',
		'Allow automatic repairs',
		'three repair attempts',
		'existing access',
	])('finds the separate Pianola repair permission for %s only while enabled', (query) => {
		expect(
			searchSettings(query, [], { pianola: true }).some((s) => s.id === 'encore-pianola-auto-fix')
		).toBe(true);
		expect(
			searchSettings(query, [], { pianola: false }).some((s) => s.id === 'encore-pianola-auto-fix')
		).toBe(false);
		expect(encoreTileForSetting('encore-pianola-auto-fix')).toBe('pianola');
	});

	it.each(['Allow typing without confirmation', 'browser_type', 'signed-in pages'])(
		'finds the typing permission for %s only while Coworking is enabled',
		(query) => {
			const id = 'coworking-browser-typing-without-confirmation';
			expect(searchSettings(query, [], { coworking: true }).some((s) => s.id === id)).toBe(true);
			expect(searchSettings(query, [], { coworking: false }).some((s) => s.id === id)).toBe(false);
			expect(encoreTileForSetting(id)).toBe('coworking');
		}
	);

	it.each(['Sanitized Share Mode', 'codename', 'redact'])(
		'finds Crew Sanitized Share Mode for %s only while Crew is enabled',
		(query) => {
			const id = 'encore-crew-sanitized-share';
			expect(searchSettings(query, [], { crew: true }).some((s) => s.id === id)).toBe(true);
			expect(searchSettings(query, [], { crew: false }).some((s) => s.id === id)).toBe(false);
			expect(encoreTileForSetting(id)).toBe('crew');
		}
	);

	describe('ALL_SEARCHABLE_SETTINGS', () => {
		it('should contain entries from all tabs', () => {
			const tabs = new Set(ALL_SEARCHABLE_SETTINGS.map((s) => s.tab));
			expect(tabs).toContain('general');
			expect(tabs).toContain('display');
			expect(tabs).toContain('shortcuts');
			expect(tabs).toContain('theme');
			expect(tabs).toContain('notifications');
			expect(tabs).toContain('aicommands');
			expect(tabs).toContain('ssh');
			expect(tabs).toContain('environment');
			expect(tabs).toContain('encore');
		});

		it('should have unique ids', () => {
			const ids = ALL_SEARCHABLE_SETTINGS.map((s) => s.id);
			expect(new Set(ids).size).toBe(ids.length);
		});

		it('should have non-empty labels and tabLabels', () => {
			for (const s of ALL_SEARCHABLE_SETTINGS) {
				expect(s.label.length).toBeGreaterThan(0);
				expect(s.tabLabel.length).toBeGreaterThan(0);
			}
		});
	});

	it.each(['drafts', 'unread', 'starred', 'provider context'])(
		'finds Relay archive for visible %s only while plugins is enabled',
		(query) => {
			expect(
				searchSettings(query, [], { plugins: true }).some(
					(entry) => entry.id === 'general-relay-archive'
				)
			).toBe(true);
			expect(
				searchSettings(query, [], { plugins: false }).some(
					(entry) => entry.id === 'general-relay-archive'
				)
			).toBe(false);
		}
	);
	describe('searchSettings', () => {
		it('should return empty array for empty query', () => {
			expect(searchSettings('')).toEqual([]);
			expect(searchSettings('   ')).toEqual([]);
		});

		describe('queries under MIN_SUBSTRING_QUERY_LENGTH', () => {
			it('does not match a fragment of a word', () => {
				expect(MIN_SUBSTRING_QUERY_LENGTH).toBe(3);
				expect(searchSettings('qu')).toEqual([]);
				expect(searchSettings('a')).toEqual([]);
			});

			it('matches a whole word in a label or keyword', () => {
				expect(searchSettings('gh').some((s) => s.id === 'general-gh-path')).toBe(true);
			});

			it('ignores descriptions, where short words are everywhere', () => {
				const named = (s: (typeof ALL_SEARCHABLE_SETTINGS)[number]) =>
					/\bto\b/i.test([s.label, s.tabLabel, ...(s.keywords ?? [])].join(' '));
				expect(ALL_SEARCHABLE_SETTINGS.some((s) => / to /.test(s.description ?? ''))).toBe(true);
				expect(searchSettings('to').every(named)).toBe(true);
			});

			it('switches to substring matching at three characters', () => {
				expect(searchSettings('qui').some((s) => s.id === 'encore-quick-chat')).toBe(true);
			});
		});

		it('should match by label', () => {
			const results = searchSettings('Fonts');
			expect(results.some((s) => s.id === 'display-fonts')).toBe(true);
		});

		it('should match by description', () => {
			const results = searchSettings('desktop notifications');
			expect(results.some((s) => s.id === 'notifications-os')).toBe(true);
		});

		it('should match by keywords', () => {
			const results = searchSettings('gpu');
			expect(results.some((s) => s.id === 'general-rendering')).toBe(true);
		});

		it.each([
			'Whisper',
			'Relay',
			'speech recognition',
			'model-directory',
			'MAESTRO_MEDIA_MODEL_DIR',
			'Available models',
			'Check status',
		])('finds host media settings for %s', (query) => {
			expect(searchSettings(query).some((s) => s.id === 'environment-host-media')).toBe(true);
		});

		it.each(['Primary Agent', 'right hand', 'default agent', 'None'])(
			'finds the Primary Agent setting for %s',
			(query) => {
				expect(searchSettings(query).some((s) => s.id === 'general-primary-agent')).toBe(true);
			}
		);

		it('should be case insensitive', () => {
			const lower = searchSettings('font');
			const upper = searchSettings('FONT');
			const mixed = searchSettings('Font');
			expect(lower.length).toBe(upper.length);
			expect(lower.length).toBe(mixed.length);
		});

		it('should match multiple terms (AND logic)', () => {
			const results = searchSettings('tab naming');
			expect(results.some((s) => s.id === 'general-tab-behavior')).toBe(true);
			// Should not match things that only have one of the terms
			for (const r of results) {
				const all =
					`${r.label} ${r.description || ''} ${r.tabLabel} ${(r.keywords || []).join(' ')}`.toLowerCase();
				expect(all).toContain('tab');
				// "name" counts: a term matches the other forms of its word.
				expect(all).toMatch(/nam(ing|e|es|ed)\b/);
			}
		});

		// A disabled Encore Feature's options must not be findable; its tile must,
		// because the tile is how it gets switched on.
		it('hides the sub-settings of an Encore Feature that is off, but keeps its tile', () => {
			const off = searchSettings('cue', [], { maestroCue: false }).map((s) => s.id);
			expect(off).toContain('encore-cue');
			expect(off).not.toContain('encore-cue-safety');
			expect(off).not.toContain('cue-history-retention');
			expect(off).not.toContain('general-group-cue-entries');

			const on = searchSettings('cue', [], { maestroCue: true }).map((s) => s.id);
			expect(on).toEqual(
				expect.arrayContaining([
					'encore-cue',
					'encore-cue-safety',
					'cue-history-retention',
					'general-group-cue-entries',
				])
			);
		});

		// An always-present setting that also touches a feature names it only
		// through encoreKeywords, so the feature's name leads nowhere while off.
		it('matches encoreKeywords only while their feature is on', () => {
			const off = searchSettings('cue', [], { maestroCue: false }).map((s) => s.id);
			expect(off).not.toContain('general-power');
			expect(off).not.toContain('display-left-side-panel');

			const on = searchSettings('cue', [], { maestroCue: true }).map((s) => s.id);
			expect(on).toEqual(expect.arrayContaining(['general-power', 'display-left-side-panel']));

			// The setting itself stays findable by its own terms either way.
			expect(searchSettings('prevent sleep', [], { maestroCue: false }).map((s) => s.id)).toContain(
				'general-power'
			);
		});

		it('hides the Throughput Gauge display settings while the gauge is off, but keeps its tile', () => {
			const off = searchSettings('throughput gauge', [], { throughputGauge: false }).map(
				(s) => s.id
			);
			expect(off).toContain('encore-throughput-gauge');
			expect(off).not.toContain('encore-throughput-gauge-display');

			const on = searchSettings('throughput gauge', [], { throughputGauge: true }).map((s) => s.id);
			expect(on).toEqual(
				expect.arrayContaining(['encore-throughput-gauge', 'encore-throughput-gauge-display'])
			);
		});

		it('hides the DataviewJS settings while Dataview is off, but keeps its tile', () => {
			const off = searchSettings('dataview', [], { dataview: false }).map((s) => s.id);
			expect(off).toContain('encore-dataview');
			expect(off).not.toContain('encore-dataview-js');
			expect(off).not.toContain('encore-dataview-trusted-roots');

			const on = searchSettings('dataview', [], { dataview: true }).map((s) => s.id);
			expect(on).toEqual(
				expect.arrayContaining([
					'encore-dataview',
					'encore-dataview-js',
					'encore-dataview-trusted-roots',
				])
			);
		});

		it('never gates an Encore tile entry on its own flag', () => {
			const tiles = ALL_SEARCHABLE_SETTINGS.filter(
				(s) => s.tab === 'encore' && s.requiresEncore && !s.jumpToId
			);
			// Every gated Encore-tab entry is a sub-setting: its id extends a tile id
			// or names a control inside one, never the bare tile.
			const tileIds = new Set([
				'encore-usage-stats',
				'encore-symphony',
				'encore-cue',
				'encore-computer-history',
				'encore-coworking',
				'encore-director-notes',
				'encore-pianola',
				'encore-concerto',
				'encore-groups-plus',
				'encore-web-login',
				'encore-maestro-run',
				'encore-quick-chat',
				'encore-throughput-gauge',
				'encore-dataview',
				'encore-federation',
				'encore-studio',
				'encore-plugins',
			]);
			for (const entry of tiles) expect(tileIds.has(entry.id), entry.id).toBe(false);
		});

		it('maps a jump to the Plugins tile whose details pane holds it', () => {
			expect(encoreTileForSetting('encore-computer-history')).toBe('computerHistory');
			expect(encoreTileForSetting('encore-cue')).toBe('maestroCue');
			// A sub-setting opens its feature's tile through requiresEncore.
			expect(encoreTileForSetting('encore-director-notes-provider')).toBe('directorNotes');
			// Grid-level anchors and other tabs open nothing.
			expect(encoreTileForSetting('encore-pianola')).toBeUndefined();
			expect(encoreTileForSetting('encore-plugins')).toBeUndefined();
			expect(encoreTileForSetting('nope')).toBeUndefined();
		});

		it('every tile entry with a settings body names its tile', () => {
			const withBodies = [
				'encore-usage-stats',
				'encore-symphony',
				'encore-cue',
				'encore-computer-history',
				'encore-coworking',
				'encore-director-notes',
				'encore-maestro-run',
				'encore-quick-chat',
				'encore-throughput-gauge',
				'encore-dataview',
			];
			for (const id of withBodies) expect(encoreTileForSetting(id), id).toBeDefined();
		});

		it.each(['prevent sleeping', 'prevent sleeps', 'prevent sleep', 'PREVENT SLEEPING'])(
			'finds a setting by another form of its words: %s',
			(query) => {
				expect(searchSettings(query)[0]?.id).toBe('general-power');
			}
		);

		it('ranks another form of a word in the label over the typed word in the keywords', () => {
			const [first] = searchSettings('logging');
			expect(first.id).toBe('general-log-level');
		});

		// How people type a setting's name when they do not know it.
		it.each([
			// Words in any order, and parts of words.
			'sleep',
			'prev sle',
			'sleep prevent',
			// Words that match nothing, or say nothing.
			'stop sleeping',
			'how do i prevent sleep',
			'laptop keeps sleeping',
			// Typos and left-out letters.
			'slep',
			'sleeep',
			'sleping',
			'prevnet slepe',
			'prvnt slp',
			'stop slep',
			// An asterisk is no wildcard, only a space.
			'prevent*sleep',
			'*sleep*',
			// The prefix the command palette shows.
			'setting sleep',
			'settings sleep',
			'settings: sleep',
			'Settings:sleep',
		])('finds the sleep setting first for "%s"', (query) => {
			expect(searchSettings(query)[0]?.id).toBe('general-power');
		});

		it('finds every setting first by its own name, with the prefix or without', () => {
			for (const { id, label } of ALL_SEARCHABLE_SETTINGS) {
				expect(searchSettings(label)[0]?.id, label).toBe(id);
				expect(searchSettings(`Settings: ${label}`)[0]?.id, label).toBe(id);
			}
		});

		it('finds "keep awake" in the label before the keywords', () => {
			expect(searchSettings('keep awake').map((s) => s.id)).toEqual([
				'general-display-sleep',
				'general-power',
			]);
		});

		it.each(['Settings:', 'setting:', ' settings : '])('lists every setting for "%s"', (query) => {
			expect(searchSettings(query)).toEqual(ALL_SEARCHABLE_SETTINGS);
			const off = searchSettings(query, [], {});
			expect(off.some((s) => s.requiresEncore)).toBe(false);
			expect(off.some((s) => s.id === 'encore-cue')).toBe(true);
		});

		it('lists the settings with every word, and no others, when there are any', () => {
			for (const { label, description, keywords, tabLabel } of searchSettings('unread terminal')) {
				const text = [label, description, tabLabel, ...(keywords ?? [])].join(' ').toLowerCase();
				expect(text).toContain('unread');
				expect(text).toContain('terminal');
			}
		});

		// Names of agents, commands, and messages that are not about a setting.
		it.each([
			'clone',
			'refresh',
			'asdf',
			'***',
			'switch to atlas',
			'jump to bottom',
			'fix login bug',
			'create new group',
			'mark all unread',
			'fix the login crash on safari tabs',
		])('finds nothing for "%s"', (query) => {
			expect(searchSettings(query)).toEqual([]);
		});

		it('should return no results for gibberish', () => {
			expect(searchSettings('xyznonexistent123')).toEqual([]);
		});

		it('should rank label matches higher than keyword matches', () => {
			const results = searchSettings('font');
			// 'Fonts' should appear before items where 'font' is only a keyword
			const labelMatches = results.filter((s) => s.label.toLowerCase().includes('font'));
			const keywordOnly = results.filter(
				(s) =>
					!s.label.toLowerCase().includes('font') && !s.description?.toLowerCase().includes('font')
			);
			if (labelMatches.length > 0 && keywordOnly.length > 0) {
				const firstLabelIdx = results.indexOf(labelMatches[0]);
				const firstKwIdx = results.indexOf(keywordOnly[0]);
				expect(firstLabelIdx).toBeLessThan(firstKwIdx);
			}
		});

		// Each query below is a string a user would naturally type after seeing it
		// rendered in the Settings UI (section headings, sub-headings, button
		// labels). When you add a new setting, add the visible strings here so
		// they remain findable - keyword drift from UI text is silent otherwise.
		it.each([
			// General tab
			['Discovery', 'general-did-you-know'],
			["Show 'Did You Know?' on launch", 'general-did-you-know'],
			['command palette', 'general-did-you-know'],
			['startup tips', 'general-did-you-know'],
			['onboarding', 'general-did-you-know'],
			['feature tour', 'general-did-you-know'],
			['Show all tips again', 'general-did-you-know-reset'],
			['reset tips', 'general-did-you-know-reset'],
			['seen tips', 'general-did-you-know-reset'],
			['did you know', 'general-did-you-know-reset'],
			['clear tips', 'general-did-you-know-reset'],
			['rotation starts over', 'general-did-you-know-reset'],
			['Auto Run Inactivity Timeout', 'general-autorun-inactivity-timeout'],
			['refactor', 'general-autorun-inactivity-timeout'],
			['Show the programme when an Auto Run finishes', 'general-autorun-programme'],
			["don't show these again", 'general-autorun-programme'],
			['completion', 'general-autorun-programme'],
			['resume paused', 'general-auto-resume'],
			['rate limit', 'general-auto-resume'],
			['quota', 'general-auto-resume'],
			['give up', 'general-auto-resume-interval'],
			['Claude dialog fixes', 'general-harness-rule-updates'],
			['harness rules', 'general-harness-rule-updates'],
			['startup dialogs', 'general-harness-rule-updates'],
			['built-in rules', 'general-harness-rule-updates'],
			['runmaestro.ai', 'general-harness-rule-updates'],
			['forced parallel execution', 'general-input-behavior'],
			['shift+enter', 'general-input-behavior'],
			['prompt composer', 'general-input-behavior'],
			['ai interaction mode', 'general-input-behavior'],
			['send button menu', 'general-send-button-menu'],
			['just send', 'general-send-button-menu'],
			['cross-agent mentions', 'general-cross-agent-mentions'],
			['consult or delegate', 'general-cross-agent-mentions'],
			['delegation', 'general-cross-agent-mentions'],
			['read-only consult', 'general-cross-agent-mentions'],
			['custom shell path', 'general-default-shell'],
			['pwsh', 'general-default-shell'],
			['worktree', 'general-gh-path'],
			['web interface', 'general-web-interface-auto-start'],
			['online at launch', 'general-web-interface-auto-start'],
			['remote control', 'general-web-interface-auto-start'],
			['cue pipeline', 'general-power'],
			['ctrl+click', 'general-browser'],
			['context menu', 'general-browser'],
			['design mode', 'general-design-mode-collapse-panels'],
			['collapse side bars', 'general-design-mode-collapse-panels'],
			['left bar', 'general-design-mode-collapse-panels'],
			['mobile breakpoint', 'general-design-mode-collapse-panels'],
			['icloud drive', 'general-storage'],
			['environment variables', 'general-storage'],
			['migrate', 'general-storage'],
			['final response', 'general-thinking-mode'],
			['spell check', 'general-spell-check'],
			['spelling', 'general-spell-check'],
			['quit confirmation', 'general-confirm-quit-while-busy'],
			['typo', 'general-spell-check'],
			['applause', 'general-applause'],
			['standing ovation', 'general-applause'],
			['user journey', 'general-user-journey'],
			['record the files', 'general-user-journey'],
			// Theme tab
			['follow system', 'theme-follow-system'],
			['prefers-color-scheme', 'theme-follow-system'],
			['group cue', 'general-group-cue-entries'],
			['collapse cue runs', 'general-group-cue-entries'],
			['repeated', 'general-group-cue-entries'],

			// Display tab. The single Small/Medium/Large global size was replaced
			// by a per-surface stepper plus a global zoom, so "font size" now
			// leads to Zoom and to the individual surface pickers.
			['zoom', 'display-font-zoom'],
			['Show provider in subagent list', 'display-left-side-panel'],
			['provider source', 'display-left-side-panel'],
			['bigger', 'display-font-zoom'],
			['factory reset', 'display-typography-reset'],
			['hacker', 'display-typography-reset'],
			// The snapshot section is what makes the two presets above safe to
			// click, so it has to be findable by the words on its own buttons.
			['save customizations', 'display-typography-snapshot'],
			['restore customizations', 'display-typography-snapshot'],
			['saved fonts', 'display-typography-snapshot'],
			['manage custom fonts', 'display-custom-fonts'],
			// The five per-surface pickers are one grouped section now, so every
			// surface's name has to surface that one entry.
			['ai chat font', 'display-fonts'],
			['file preview font', 'display-fonts'],
			['file editor font', 'display-fonts'],
			['terminal font', 'display-fonts'],
			['custom font', 'display-fonts'],
			// Per-level heading styles (H1-H6) are their own card.
			['heading font', 'display-heading-typography'],
			['h2', 'display-heading-typography'],
			['restore default headings', 'display-heading-typography'],
			['ai response', 'display-message-alignment'],
			['file indexing', 'display-file-indexing'],
			['file panel', 'display-file-indexing'],
			['File Panel Settings', 'display-file-indexing'],
			['max recursion depth', 'display-file-indexing'],
			['max file entries', 'display-file-indexing'],
			['load more', 'display-file-indexing'],
			['100k', 'display-file-indexing'],
			['ignore patterns', 'display-file-indexing'],
			['soft', 'display-bionify-reading-mode'],
			['strong', 'display-bionify-reading-mode'],
			['file preview', 'display-bionify-reading-mode'],
			['speed reading', 'display-bionify-reading-mode'],
			['alt menu bar', 'display-window-chrome'],
			['custom title bar', 'display-window-chrome'],
			['curtain up at launch', 'display-curtains'],
			['intermission', 'display-curtains'],
			['compaction', 'display-context-warnings'],
			['mindmap', 'display-document-graph'],
			['backlinks', 'display-document-graph'],

			// Notifications tab
			['idle notification', 'notifications-idle'],
			['festival', 'notifications-custom'],
			['voice', 'notifications-custom'],
			['dismiss', 'notifications-toast'],

			// AI Commands tab
			['slash command', 'aicommands-custom'],
			['built-in command', 'aicommands-custom'],

			// SSH tab
			['test connection', 'ssh-remotes'],

			// Encore tab
			['lookback', 'encore-usage-stats'],
			['coding activity', 'encore-usage-stats'],
			['wakatime', 'encore-usage-stats'],
			['registry sources', 'encore-symphony'],
			['github pr', 'encore-cue'],
			['cron', 'encore-cue'],
			['global cue settings', 'encore-cue'],
			['boundary preset', 'encore-cue-safety'],
			['susfactor', 'encore-cue-safety'],
			['spend cap', 'encore-cue-safety'],
			['playbook registry', 'encore-symphony'],
			['synopsis provider', 'encore-director-notes'],
			['computer history', 'encore-computer-history'],
			['digest agent', 'encore-computer-history'],
			['throughput gauge', 'encore-throughput-gauge'],
			['tokens per second', 'encore-throughput-gauge'],
			['tps', 'encore-throughput-gauge'],
			['speedometer', 'encore-throughput-gauge'],
			['show gauge now', 'encore-throughput-gauge'],
			['active agent', 'encore-throughput-gauge-display'],
			['all three', 'encore-throughput-gauge-display'],
			['vu meter', 'encore-throughput-gauge-display'],
			['lcd', 'encore-throughput-gauge-display'],
			['sparkline', 'encore-throughput-gauge-display'],
			['rate window', 'encore-throughput-gauge-display'],
			['reset peak', 'encore-throughput-gauge-display'],
			['dataview', 'encore-dataview'],
			['obsidian', 'encore-dataview'],
			['obsidian compatibility', 'encore-dataview'],
			['obsidian tasks', 'encore-dataview'],
			['dataviewjs', 'encore-dataview-js'],
			['trusted vaults', 'encore-dataview-trusted-roots'],

			// Prompts tab
			['wizard prompt', 'prompts-editor'],
			['group chat', 'prompts-editor'],
			['inline wizard', 'prompts-editor'],

			// About tab
			['about maestro', 'about-maestro'],
			['version', 'about-maestro'],
		])('should find "%s" and return id %s', (query, expectedId) => {
			const results = searchSettings(query);
			expect(
				results.some((s) => s.id === expectedId),
				`Expected "${query}" to surface ${expectedId}. ` +
					`Add the missing terms to that entry's keywords/label/description in searchableSettings.ts.`
			).toBe(true);
		});
	});

	it('names every setting differently, so two rows never read the same', () => {
		const labels = ALL_SEARCHABLE_SETTINGS.map((s) => s.label.toLowerCase());
		expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
	});

	it('points a conditional control at a parent in the same tile', () => {
		for (const setting of ALL_SEARCHABLE_SETTINGS.filter((s) => s.parentId)) {
			expect(findSearchableSetting(setting.parentId!)?.tab, setting.id).toBe(setting.tab);
			expect(encoreTileForSetting(setting.parentId!), setting.id).toBe(
				encoreTileForSetting(setting.id)
			);
		}
	});

	describe('registry/DOM parity', () => {
		const renderedIds = collectRenderedSettingIds();
		const registryIds = new Set(ALL_SEARCHABLE_SETTINGS.map((s) => s.id));
		// shortcuts-tab is intentionally registered as a tab-level entry rather than a per-setting entry
		const KNOWN_TAB_LEVEL_ENTRIES = new Set(['shortcuts-tab']);

		it('every rendered data-setting-id should have a matching registry entry', () => {
			const orphanedRendered = renderedIds.filter(({ id }) => !registryIds.has(id));
			expect(
				orphanedRendered,
				`Found data-setting-id values in the DOM with no matching searchableSettings entry. ` +
					`Add them to src/renderer/components/Settings/searchableSettings.ts so they are findable via search:\n` +
					orphanedRendered.map((o) => `  - "${o.id}" in ${o.file}`).join('\n')
			).toEqual([]);
		});

		it('every registry entry should have a corresponding rendered data-setting-id', () => {
			const renderedSet = new Set([
				...renderedIds.map((r) => r.id),
				// Computed from the list the controls are drawn from. The tests of
				// those sections check that the rendered anchors are these.
				...FONT_SURFACE_SETTING_IDS,
				...HEADING_SETTING_IDS,
				...TOOLBAR_BUTTON_SETTING_IDS,
				...THROUGHPUT_GAUGE_SETTING_IDS,
			]);
			const orphanedRegistry = ALL_SEARCHABLE_SETTINGS.filter(
				(s) => !renderedSet.has(s.id) && !KNOWN_TAB_LEVEL_ENTRIES.has(s.id)
			);
			expect(
				orphanedRegistry,
				`Found searchableSettings entries with no matching data-setting-id in the DOM. ` +
					`Either remove the entry or add data-setting-id="<id>" to the rendered control:\n` +
					orphanedRegistry.map((o) => `  - "${o.id}" (${o.tab} / ${o.label})`).join('\n')
			).toEqual([]);
		});
	});
});
