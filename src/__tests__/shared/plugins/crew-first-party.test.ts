/**
 * Maestro Crew first-party Encore plugin, defaults, and UI surface registration tests (CP-01-02).
 *
 * Verifies:
 * - `encoreFeatures.crew` defaults strictly to `false` (zero-footprint gate).
 * - `CREW_FIRST_PARTY_PLUGIN` satisfies registry invariants, honest permission disclosures
 *   (read-only observation + explicit user-initiated One-Click Setup scopes), supervised
 *   `crew.observer` background service, and full usage guide with zero em/en dashes.
 * - `UI_SURFACES` resolves `crew` and all aliases without collisions, exposes canonical tabs
 *   `['stage', 'roster', 'watercooler']`, maps to modal `'crewHq'`, and enforces Encore refusal.
 */

import { describe, expect, it } from 'vitest';
import {
	ENCORE_FEATURE_DEFAULTS,
	encoreDisabledMessage,
	encoreFeatureCliName,
	encoreFeatureName,
	resolveEncoreFeatures,
} from '../../../shared/encoreFeatureDefaults';
import {
	CREW_FIRST_PARTY_PLUGIN,
	CREW_FIRST_PARTY_PLUGIN_ID,
	CREW_FIRST_PARTY_PLUGIN_PERMISSIONS,
	FIRST_PARTY_PLUGIN_DEFINITIONS,
	FIRST_PARTY_PLUGINS,
} from '../../../shared/plugins/first-party';
import {
	grantsFromRequests,
	isHighRiskActCapability,
	isPermitted,
	parsePermissions,
} from '../../../shared/plugins/permissions';
import {
	UI_SURFACES,
	resolveUiSurface,
	resolveUiSurfaceTab,
	surfaceTabIds,
	uiSurfaceRefusal,
} from '../../../shared/uiSurfaces';
import { hasRequiredFirstPartyGrants } from '../../../main/plugins/first-party-bridge';
import { ENCORE_FEATURE_LABELS } from '../../../shared/maestro-lib/settings/snapshot';
import type { EncoreFeatureFlags } from '../../../renderer/types';

describe('Crew Encore feature defaults and labels', () => {
	it('defaults crew to false and resolves missing persisted values to false', () => {
		expect(ENCORE_FEATURE_DEFAULTS.crew).toBe(false);
		expect(resolveEncoreFeatures({}).crew).toBe(false);
		expect(resolveEncoreFeatures(undefined).crew).toBe(false);
		expect(resolveEncoreFeatures({ crew: true }).crew).toBe(true);
		expect(resolveEncoreFeatures({ crew: 'yes' }).crew).toBe(false);

		const rendererFlags: EncoreFeatureFlags = {
			directorNotes: false,
			usageStats: false,
			symphony: false,
			maestroCue: false,
			pianola: false,
			plugins: false,
			crew: false,
		};
		expect(rendererFlags.crew).toBe(false);
	});

	it('wires display name, CLI name, disabled message, and snapshot label', () => {
		expect(encoreFeatureName('crew')).toBe('Maestro Crew');
		expect(encoreFeatureCliName('crew')).toBe('crew');
		expect(encoreDisabledMessage('crew')).toContain('Maestro Crew is turned off');
		expect(encoreDisabledMessage('crew')).toContain('maestro-cli encore enable crew');
		expect(ENCORE_FEATURE_LABELS.crew).toBe('Maestro Crew');
	});
});

describe('CREW_FIRST_PARTY_PLUGIN definition', () => {
	it('registers com.maestro.crew as a first-party agents plugin under the crew flag', () => {
		expect(CREW_FIRST_PARTY_PLUGIN_ID).toBe('com.maestro.crew');
		expect(CREW_FIRST_PARTY_PLUGIN).toMatchObject({
			id: 'com.maestro.crew',
			name: 'Maestro Crew',
			firstParty: true,
			category: 'agents',
			settingsNamespace: 'crew',
			encoreFlag: 'crew',
		});
		expect(CREW_FIRST_PARTY_PLUGIN.releaseDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(FIRST_PARTY_PLUGINS.crew).toBe(CREW_FIRST_PARTY_PLUGIN);
		expect(FIRST_PARTY_PLUGIN_DEFINITIONS).toContain(CREW_FIRST_PARTY_PLUGIN);
	});

	it('declares honest read-only and user-initiated One-Click Setup permissions with zero errors', () => {
		const parsed = parsePermissions(CREW_FIRST_PARTY_PLUGIN_PERMISSIONS);
		expect(parsed.errors).toEqual([]);
		expect(parsed.requests.map((p) => [p.capability, p.scope ?? null])).toEqual([
			['settings:read', null],
			['sessions:read', null],
			['history:read', null],
			['fs:read', '~/.config/crew'],
			['fs:watch', null],
			['storage:read', null],
			['storage:write', null],
			['background:service', null],
			['notifications:toast', null],
			['net:fetch', 'github.com'],
			['fs:write', '~/.local/share/crew-flashmob/repos'],
			['fs:write', '~/.local/bin'],
			['fs:write', '~/.claude'],
			['fs:write', '~/.codex'],
			['fs:write', '~/.gemini'],
		]);
		expect(parsed.requests.every((p) => typeof p.reason === 'string' && p.reason.length > 0)).toBe(
			true
		);
	});

	it('never declares high-risk act verbs (setup execFile and Stage 2 synthesis stay host-owned)', () => {
		for (const request of CREW_FIRST_PARTY_PLUGIN_PERMISSIONS) {
			expect(isHighRiskActCapability(request.capability)).toBe(false);
		}
		const caps = CREW_FIRST_PARTY_PLUGIN_PERMISSIONS.map((p) => p.capability);
		expect(caps).not.toContain('process:spawn');
		expect(caps).not.toContain('agents:dispatch');
	});

	it('round-trips minted grants cleanly while keeping net:fetch and fs:write strictly scoped', () => {
		const grants = grantsFromRequests([...CREW_FIRST_PARTY_PLUGIN_PERMISSIONS], 1000);
		expect(hasRequiredFirstPartyGrants(CREW_FIRST_PARTY_PLUGIN, grants)).toBe(true);

		expect(isPermitted(grants, 'net:fetch', 'github.com')).toBe(true);
		expect(isPermitted(grants, 'net:fetch', 'api.github.com')).toBe(true);
		expect(isPermitted(grants, 'net:fetch', 'evil.example.com')).toBe(false);

		expect(isPermitted(grants, 'fs:write', '~/.local/share/crew-flashmob/repos/CrewFlashMob')).toBe(
			true
		);
		expect(isPermitted(grants, 'fs:write', '~/.local/bin/crew-flashmob')).toBe(true);
		expect(isPermitted(grants, 'fs:write', '~/.ssh/authorized_keys')).toBe(false);
		expect(isPermitted(grants, 'fs:read', '~/.config/crew/ledger.db')).toBe(true);
		expect(isPermitted(grants, 'fs:read', '/etc/passwd')).toBe(false);
	});

	it('registers the supervised crew.observer background service', () => {
		expect(CREW_FIRST_PARTY_PLUGIN.backgroundServices).toEqual([
			{
				id: 'crew.observer',
				kind: 'supervised',
				description: expect.stringContaining('.crew/flashmob'),
			},
		]);
	});

	it('ships a complete usage guide including One-Click Setup & Validation and zero em/en dashes', () => {
		const { usage } = CREW_FIRST_PARTY_PLUGIN;
		expect(usage.overview.length).toBeGreaterThanOrEqual(2);
		expect(usage.access?.length ?? 0).toBeGreaterThanOrEqual(1);
		expect(usage.steps?.length ?? 0).toBeGreaterThanOrEqual(3);
		expect(usage.agentCommands?.length ?? 0).toBeGreaterThanOrEqual(4);
		expect(usage.notes?.length ?? 0).toBeGreaterThanOrEqual(3);
		expect(usage.docsSlug).toBe('crew');

		const stepsText = (usage.steps ?? []).map((s) => `${s.title} ${s.body}`).join(' ');
		expect(stepsText).toContain('One-Click');
		expect(stepsText).toContain('Verified Ready');

		const allCopy = [
			CREW_FIRST_PARTY_PLUGIN.name,
			CREW_FIRST_PARTY_PLUGIN.description,
			...usage.overview,
			...(usage.access ?? []).flatMap((a) => [a.label, a.commandPalette ?? '', a.menu ?? '']),
			...(usage.steps ?? []).flatMap((s) => [s.title, s.body]),
			...(usage.agentCommands ?? []).flatMap((c) => [c.label, c.command]),
			...(usage.notes ?? []),
		].join(' ');
		expect(allCopy).not.toMatch(/[\u2013\u2014]/);
	});
});

describe('Crew UI_SURFACES registration', () => {
	it('registers crew with canonical modal, tabs, aliases, and Encore gate without alias collisions', () => {
		const allNames = UI_SURFACES.flatMap((surface) => [surface.id, ...(surface.aliases ?? [])]);
		expect(new Set(allNames).size).toBe(allNames.length);

		const crew = resolveUiSurface('crew');
		expect(crew).not.toBeNull();
		expect(crew).toMatchObject({
			id: 'crew',
			modal: 'crewHq',
			encore: 'crew',
		});
		expect(surfaceTabIds(crew!)).toEqual(['stage', 'roster', 'models', 'watercooler']);

		for (const alias of ['crew-hq', 'flashmob', 'dossier', 'roster', 'crew-stage']) {
			expect(resolveUiSurface(alias)?.id, alias).toBe('crew');
		}
		expect(resolveUiSurfaceTab(crew!, 'stage')?.id).toBe('stage');
		expect(resolveUiSurfaceTab(crew!, 'Team & Dossiers')?.id).toBe('roster');
		expect(resolveUiSurfaceTab(crew!, 'watercooler')?.id).toBe('watercooler');
	});

	it('refuses opening Crew HQ while encoreFeatures.crew is off and allows it when on', () => {
		const crew = resolveUiSurface('crew')!;
		expect(uiSurfaceRefusal(crew, null, { crew: false })).toContain('Settings');
		expect(uiSurfaceRefusal(crew, null, {})).toContain('turned off');
		expect(uiSurfaceRefusal(crew, null, { crew: true })).toBeNull();
	});
});
