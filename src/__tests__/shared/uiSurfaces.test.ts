/**
 * @file uiSurfaces.test.ts
 * @description Tests for the openable-surface registry behind
 * `maestro-cli open <surface> [--tab]`: name/alias resolution, tab resolution,
 * the discovery hint sentence, and the registry invariants that keep the CLI,
 * the main-process validator, and the renderer dispatcher agreeing.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import {
	UI_SURFACES,
	describeSurfaceAccess,
	isSurfaceInSeason,
	resolveUiSurface,
	resolveUiSurfaceTab,
	surfaceTabIds,
	uiSurfaceRefusal,
} from '../../shared/uiSurfaces';
import { formatShortcutKeysFor } from '../../shared/shortcutKeys';
import { DEFAULT_SHORTCUTS, FIXED_SHORTCUTS } from '../../renderer/constants/shortcuts';

describe('UI surface registry', () => {
	it('has unique ids and aliases across every surface', () => {
		const names = UI_SURFACES.flatMap((surface) => [surface.id, ...(surface.aliases ?? [])]);
		expect(new Set(names).size).toBe(names.length);
	});

	it('references only shortcut ids that actually exist', () => {
		for (const surface of UI_SURFACES) {
			if (!surface.shortcutId) continue;
			const shortcut = DEFAULT_SHORTCUTS[surface.shortcutId] ?? FIXED_SHORTCUTS[surface.shortcutId];
			expect(shortcut, `missing shortcut for ${surface.id}`).toBeDefined();
		}
	});

	it('gives every surface a unique set of tab ids', () => {
		for (const surface of UI_SURFACES) {
			const ids = surfaceTabIds(surface);
			expect(new Set(ids).size).toBe(ids.length);
		}
	});
});

describe('resolveUiSurface', () => {
	it('resolves by id, by alias, and case-insensitively', () => {
		expect(resolveUiSurface('cue')?.id).toBe('cue');
		expect(resolveUiSurface('maestro-cue')?.id).toBe('cue');
		expect(resolveUiSurface('  Usage  ')?.id).toBe('usage-dashboard');
	});

	it('resolves the Send Feedback modal so `open feedback` works', () => {
		const feedback = resolveUiSurface('feedback');
		expect(feedback?.modal).toBe('feedback');
		expect(resolveUiSurface('bug-report')?.id).toBe('feedback');
	});

	it('resolves the Throughput Gauge by id and by every alias', () => {
		for (const name of ['throughput-gauge', 'gauge', 'tokens-per-second', 'tps']) {
			expect(resolveUiSurface(name)?.id, name).toBe('throughput-gauge');
		}
		expect(resolveUiSurface('gauge')?.encore).toBe('throughputGauge');
	});

	it('points the Notification Center at the Left Bar bell, with no Encore gate', () => {
		const surface = resolveUiSurface('inbox');
		expect(surface?.id).toBe('notification-center');
		expect(surface?.encore).toBeUndefined();
		expect(surface?.click).toContain('the bell in the Left Bar header');
	});

	it('resolves Search by its name and its former name recall, with no Encore gate', () => {
		for (const name of ['search', 'recall', 'Search']) {
			const surface = resolveUiSurface(name);
			expect(surface?.id, name).toBe('search');
			expect(surface?.modal).toBe('recall');
			expect(surface?.encore).toBeUndefined();
			expect(uiSurfaceRefusal(surface!, null, {})).toBeNull();
		}
	});

	it('resolves Tasks by name and alias, gated on the Dataview Encore Feature', () => {
		for (const name of ['tasks', 'task-browser', 'Tasks']) {
			const surface = resolveUiSurface(name);
			expect(surface?.id, name).toBe('tasks');
			expect(surface?.modal).toBe('taskBrowser');
			expect(uiSurfaceRefusal(surface!, null, { dataview: false })).toContain('turned off');
			expect(uiSurfaceRefusal(surface!, null, { dataview: true })).toBeNull();
		}
	});

	it('returns null for an unknown or empty name', () => {
		expect(resolveUiSurface('nope')).toBeNull();
		expect(resolveUiSurface('')).toBeNull();
	});
});

describe('resolveUiSurfaceTab', () => {
	const cue = resolveUiSurface('cue')!;

	it('resolves a tab by id and by its display label', () => {
		expect(resolveUiSurfaceTab(cue, 'scheduled')?.id).toBe('scheduled');
		expect(resolveUiSurfaceTab(cue, 'Scheduled Tasks')?.id).toBe('scheduled');
	});

	it('no longer has the Bundles or Readiness tabs', () => {
		expect(resolveUiSurfaceTab(cue, 'bundles')).toBeNull();
		expect(resolveUiSurfaceTab(cue, 'readiness')).toBeNull();
	});

	it('returns null for a tab the surface does not have', () => {
		expect(resolveUiSurfaceTab(cue, 'nope')).toBeNull();
		const about = resolveUiSurface('about')!;
		expect(resolveUiSurfaceTab(about, 'anything')).toBeNull();
	});

	it('includes the models tab on the crew surface for `maestro-cli open crew --tab models`', () => {
		const crew = resolveUiSurface('crew')!;
		expect(surfaceTabIds(crew)).toContain('models');
		expect(resolveUiSurfaceTab(crew, 'models')?.id).toBe('models');
		expect(resolveUiSurfaceTab(crew, 'Model Efficacy')?.id).toBe('models');
	});

	it('resolves every Settings tab including Plugins, SSH Hosts, Environment, and About', () => {
		const settings = resolveUiSurface('settings')!;
		expect(resolveUiSurfaceTab(settings, 'plugins')?.id).toBe('encore');
		expect(resolveUiSurfaceTab(settings, 'encore')?.id).toBe('encore');
		expect(resolveUiSurfaceTab(settings, 'ssh')?.id).toBe('ssh');
		expect(resolveUiSurfaceTab(settings, 'SSH Hosts')?.id).toBe('ssh');
		expect(resolveUiSurfaceTab(settings, 'environment')?.id).toBe('environment');
		expect(resolveUiSurfaceTab(settings, 'about')?.id).toBe('about');
	});
});

describe('uiSurfaceRefusal', () => {
	it('refuses a surface whose Encore Feature is off, and allows it when on', () => {
		const notes = resolveUiSurface('director-notes')!;
		expect(uiSurfaceRefusal(notes, null, { directorNotes: false })).toContain('Settings → Plugins');
		expect(uiSurfaceRefusal(notes, null, { directorNotes: true })).toBeNull();
	});

	it("refuses the Usage Dashboard's Cue tab while Cue is off, but not the dashboard", () => {
		const dashboard = resolveUiSurface('usage-dashboard')!;
		const cueTab = resolveUiSurfaceTab(dashboard, 'cue');
		const flags = { usageStats: true, maestroCue: false };
		expect(uiSurfaceRefusal(dashboard, null, flags)).toBeNull();
		expect(uiSurfaceRefusal(dashboard, cueTab, flags)).toContain('Cue');
		expect(uiSurfaceRefusal(dashboard, cueTab, { ...flags, maestroCue: true })).toBeNull();
	});

	it('opens Provider Usage for the per-provider tab ids it replaced', () => {
		const dashboard = resolveUiSurface('usage-dashboard')!;
		for (const old of ['anthropic-usage', 'codex-usage', 'antigravity-usage']) {
			expect(resolveUiSurfaceTab(dashboard, old)?.id).toBe('provider-usage');
		}
	});

	describe('a seasonal surface', () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		it('is refused out of season even with its feature on, and unlisted', () => {
			const film = resolveUiSurface('season-review')!;
			vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 1) });
			expect(isSurfaceInSeason(film)).toBe(true);
			expect(uiSurfaceRefusal(film, null, { usageStats: true })).toBeNull();
			expect(uiSurfaceRefusal(film, null, { usageStats: false })).toContain('Settings → Plugins');
			vi.setSystemTime(new Date(2026, 6, 1));
			expect(isSurfaceInSeason(film)).toBe(false);
			expect(uiSurfaceRefusal(film, null, { usageStats: true })).toContain('December 1');
		});
	});

	it('never refuses an ungated surface', () => {
		expect(uiSurfaceRefusal(resolveUiSurface('about')!, null, {})).toBeNull();
	});
});

describe('describeSurfaceAccess', () => {
	it('lists every manual path so an agent can teach the user', () => {
		const cue = resolveUiSurface('cue')!;
		const keys = DEFAULT_SHORTCUTS[cue.shortcutId!].keys;
		const hint = describeSurfaceAccess(cue, formatShortcutKeysFor(keys, false, '+'));
		expect(hint).toContain('Alt+Q');
		expect(hint).toContain('command palette');
		expect(hint).toContain(cue.click!);
	});

	it('names both physical modifiers in the Crew HQ hotkey hint', () => {
		const crew = resolveUiSurface('crew')!;
		const keys = DEFAULT_SHORTCUTS[crew.shortcutId!].keys;

		expect(describeSurfaceAccess(crew, formatShortcutKeysFor(keys, false))).toContain('Ctrl+Win+C');
		expect(formatShortcutKeysFor(keys, true)).toBe('⌃ ⌘ C');
	});

	it('omits the hotkey clause when the surface has none', () => {
		const marketplace = resolveUiSurface('marketplace')!;
		const hint = describeSurfaceAccess(marketplace);
		expect(hint).not.toContain('press');
		expect(hint).toContain('command palette');
	});
});

describe('formatShortcutKeysFor', () => {
	it('uses macOS symbols with spaces and text with plus signs elsewhere', () => {
		expect(formatShortcutKeysFor(['Meta', 'Shift', 'k'], true)).toBe('⌘ ⇧ K');
		expect(formatShortcutKeysFor(['Meta', 'Shift', 'k'], false)).toBe('Ctrl+Shift+K');
	});
});
