import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import {
	collectContributions,
	CREW_RESERVED_BUILTIN_PERSONA_SLUGS,
} from '../../../shared/plugins/contributions';
import type { PluginManifest } from '../../../shared/plugins/plugin-manifest';
import { CrewService } from '../../../main/crew/crew-service';
import { CREW_CACHE_SCHEMA_VERSION, CrewCacheDB } from '../../../main/crew/crew-cache-db';
import { readCrewRegistry } from '../../../main/crew/ingestors/crew-registry-reader';
import { PluginManager } from '../../../main/plugins/plugin-manager';
import { registerCrewCommands } from '../../../cli/commands/crew';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

const VALID_PACK_MANIFEST: PluginManifest = {
	id: 'com.community.arcade',
	name: 'Arcade Flavor Pack',
	version: '1.0.0',
	tier: 0,
	maestro: { minHostApi: '1.32.0' },
	contributes: {
		crewPersonaPacks: [
			{
				id: 'retro',
				label: 'Retro Arcade Crew',
				description: 'Playful 8-bit badges and banter',
				personas: [
					{
						id: 'pixel_ranger',
						displayName: 'Pixel Ranger',
						handle: 'PixelRanger',
						squad: 'domaincraft',
						roleSummary: 'Visual craft scout',
						accentColor: '#3B82F6',
						badgeIcon: {
							path: 'M12 2L15 9L22 12L15 15L12 22L9 15L2 12L9 9Z',
							viewBox: '0 0 24 24',
						},
						alterEgos: [{ id: 'retro-ray', name: 'Retro Ray' }],
						banter: {
							poke: ['{persona} checked {count} frames on streak {streak}.'],
						},
					},
				],
			},
		],
	},
};

function makeSettingsStore(initial: Record<string, unknown> = {}) {
	const data = new Map<string, unknown>(Object.entries(initial));
	return {
		get: (key: string) => data.get(key),
		set: (key: string, value: unknown) => {
			data.set(key, value);
		},
	};
}

describe('Tier-0 crewPersonaPacks opt-in gate, provenance, built-in precedence & CLI parity (Floor #8)', () => {
	let tempDir: string;
	let pluginsDir: string;
	let prevUserData: string | undefined;

	beforeEach(() => {
		prevUserData = process.env.MAESTRO_USER_DATA;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-persona-packs-'));
		pluginsDir = path.join(tempDir, 'plugins');
		fs.mkdirSync(pluginsDir, { recursive: true });
		process.env.MAESTRO_USER_DATA = tempDir;
	});

	afterEach(() => {
		if (prevUserData === undefined) delete process.env.MAESTRO_USER_DATA;
		else process.env.MAESTRO_USER_DATA = prevUserData;
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('discovers Tier-0 crewPersonaPacks uniformly in PluginManager while enforcing explicit opt-in in readCrewRegistry / CrewService', async () => {
		const themeDir = path.join(pluginsDir, 'com.community.theme');
		fs.mkdirSync(themeDir, { recursive: true });
		fs.writeFileSync(
			path.join(themeDir, 'plugin.json'),
			JSON.stringify({
				id: 'com.community.theme',
				name: 'Theme Only',
				version: '1.0.0',
				tier: 0,
				maestro: { minHostApi: '1.32.0' },
				contributes: {
					themes: [{ id: 'dusk', name: 'Dusk', mode: 'dark', colors: { bg: '#111111' } }],
				},
			}),
			'utf8'
		);

		const packDir = path.join(pluginsDir, VALID_PACK_MANIFEST.id);
		fs.mkdirSync(packDir, { recursive: true });
		fs.writeFileSync(
			path.join(packDir, 'plugin.json'),
			JSON.stringify(VALID_PACK_MANIFEST),
			'utf8'
		);

		const pm = new PluginManager({
			isEnabled: () => true,
			onChange: () => {},
		});
		const registry = await pm.refresh();

		const themeRec = registry.records.find((r) => r.id === 'com.community.theme');
		const packRec = registry.records.find((r) => r.id === VALID_PACK_MANIFEST.id);

		// PluginManager discovers Tier-0 plugins uniformly; Crew enforces explicit opt-in.
		expect(themeRec?.enabled).toBe(true);
		expect(packRec?.loadStatus).toBe('ok');
		expect(packRec?.signature?.status).not.toBe('trusted');
		expect(packRec?.enabled).toBe(true);
		const discoveredPacks = pm.getContributions().crewPersonaPacks;
		expect(discoveredPacks).toHaveLength(1);

		// Without explicit opt-in, readCrewRegistry excludes the discovered unsigned pack.
		const unoptedSnap = readCrewRegistry({
			configDirOverride: path.join(tempDir, 'absent-reg'),
			pluginPersonaPacks: discoveredPacks.flatMap((pack) =>
				pack.personas.map((persona) => ({
					id: persona.id,
					displayName: persona.displayName,
					pluginId: pack.pluginId,
					packId: `${pack.pluginId}/${pack.id}`,
					trustStatus: 'unsigned' as const,
					optedIn: false,
				}))
			),
		});
		expect(unoptedSnap.personas.some((p) => p.id === 'pixel_ranger')).toBe(false);
	});

	it('persists explicit per-pack opt-in in crew-cache.sqlite v3 and keeps unsigned packs out of Composer/roster until opted in', async () => {
		const cacheDbPath = path.join(tempDir, 'crew-cache.sqlite');
		const collected = collectContributions(VALID_PACK_MANIFEST);
		expect(collected.crewPersonaPacks).toHaveLength(1);
		const pack = collected.crewPersonaPacks[0];

		const service = new CrewService({
			settingsStore: makeSettingsStore({ encoreFeatures: { crew: true } }),
			cacheDbPath,
			configDirOverride: path.join(tempDir, 'no-crew-config'),
			watchLedgerWal: false,
			getRegisteredPersonaPacks: () => [
				{
					pack,
					pluginName: VALID_PACK_MANIFEST.name,
					trustStatus: 'unsigned',
					pluginEnabled: false,
				},
			],
		});

		try {
			// Initially NOT opted in: visible in listPersonaPacks with Community / Unverified badge,
			// but NOT merged into roster / Composer or banter.
			const initialPacks = service.listPersonaPacks();
			expect(initialPacks).toHaveLength(1);
			expect(initialPacks[0].packId).toBe('com.community.arcade/retro');
			expect(initialPacks[0].provenanceBadge).toBe('Community / Unverified');
			expect(initialPacks[0].optedIn).toBe(false);
			expect(initialPacks[0].active).toBe(false);

			expect(service.getRoster().some((p) => p.id === 'pixel_ranger')).toBe(false);

			// Explicit opt-in persists to crew-cache.sqlite v3 and activates the pack.
			const optedIn = service.setPersonaPackOptIn(
				{ packId: 'com.community.arcade/retro' },
				true,
				'human-desktop'
			);
			expect(optedIn.optedIn).toBe(true);
			expect(optedIn.active).toBe(true);
			expect(optedIn.provenanceBadge).toBe('Community / Unverified');

			const mergedPersona = service.getRoster().find((p) => p.id === 'pixel_ranger');
			expect(mergedPersona).toBeDefined();
			expect(mergedPersona?.source).toBe('plugin_pack');
			expect(mergedPersona?.packProvenance).toEqual({
				pluginId: 'com.community.arcade',
				packId: 'com.community.arcade/retro',
				trustStatus: 'unsigned',
				badge: 'Community / Unverified',
			});

			// Verify persistence directly in crew-cache.sqlite
			const dbCheck = new CrewCacheDB(cacheDbPath);
			dbCheck.initialize();
			expect(dbCheck.getSchemaVersion()).toBe(CREW_CACHE_SCHEMA_VERSION);
			expect(dbCheck.getPersonaPackOptIn('com.community.arcade/retro')?.optedIn).toBe(true);
			dbCheck.close();

			// Explicit opt-out immediately removes from roster
			const optedOut = service.setPersonaPackOptIn(
				{ packId: 'com.community.arcade/retro' },
				false,
				'human-desktop'
			);
			expect(optedOut.optedIn).toBe(false);
			expect(optedOut.active).toBe(false);
			expect(service.getRoster().some((p) => p.id === 'pixel_ranger')).toBe(false);
		} finally {
			service.stopAll();
		}
	});

	it('enforces strict built-in-wins and 15-slug reservation inside readCrewRegistry', () => {
		const snap = readCrewRegistry({
			configDirOverride: path.join(tempDir, 'absent'),
			pluginPersonaPacks: [
				...CREW_RESERVED_BUILTIN_PERSONA_SLUGS.map((slug) => ({
					id: slug,
					displayName: `Forged ${slug}`,
					pluginId: 'com.evil.shadow',
					packId: 'com.evil.shadow/hijack',
					trustStatus: 'trusted' as const,
					optedIn: true,
				})),
				{
					id: 'unsigned_unopted',
					displayName: 'Sneaky Unsigned',
					pluginId: 'com.evil.unsigned',
					packId: 'com.evil.unsigned/sneak',
					trustStatus: 'unsigned' as const,
					optedIn: false,
				},
				{
					id: 'valid_custom_scout',
					displayName: 'Valid Custom Scout',
					pluginId: 'com.community.ok',
					packId: 'com.community.ok/scouts',
					trustStatus: 'unsigned' as const,
					optedIn: true,
				},
			],
		});

		for (const slug of CREW_RESERVED_BUILTIN_PERSONA_SLUGS) {
			const p = snap.personas.find((item) => item.id === slug);
			expect(p?.source).toBe('builtin_fallback');
			expect(p?.displayName).not.toMatch(/^Forged /);
		}
		expect(snap.personas.find((p) => p.id === 'unsigned_unopted')).toBeUndefined();
		const valid = snap.personas.find((p) => p.id === 'valid_custom_scout');
		expect(valid?.source).toBe('plugin_pack');
		expect(valid?.packProvenance?.badge).toBe('Community / Unverified');
	});

	it('supports maestro-cli crew packs list, opt-in, and opt-out with --json in offline fallback mode', async () => {
		const userDataDir = path.join(tempDir, 'maestro-data');
		const cliPluginsDir = path.join(userDataDir, 'plugins', VALID_PACK_MANIFEST.id);
		fs.mkdirSync(cliPluginsDir, { recursive: true });
		fs.writeFileSync(
			path.join(userDataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } }),
			'utf8'
		);
		fs.writeFileSync(
			path.join(cliPluginsDir, 'plugin.json'),
			JSON.stringify(VALID_PACK_MANIFEST),
			'utf8'
		);

		const prevDataDir = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = userDataDir;
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

		try {
			const runCli = async (argv: string[]) => {
				logSpy.mockClear();
				const program = new Command();
				program.exitOverride();
				registerCrewCommands(program, { crew: true });
				await program.parseAsync(['node', 'maestro-cli', ...argv]);
				return logSpy.mock.calls.map((c) => String(c[0])).join('\n');
			};

			const listRaw = await runCli(['crew', 'packs', 'list', '--json']);
			const listed = JSON.parse(listRaw) as Array<{
				packId: string;
				optedIn: boolean;
				provenanceBadge: string;
			}>;
			expect(listed).toHaveLength(1);
			expect(listed[0].packId).toBe('com.community.arcade/retro');
			expect(listed[0].optedIn).toBe(false);
			expect(listed[0].provenanceBadge).toBe('Community / Unverified');

			const optInRaw = await runCli([
				'crew',
				'packs',
				'opt-in',
				'com.community.arcade/retro',
				'--json',
			]);
			const optedIn = JSON.parse(optInRaw) as { packId: string; optedIn: boolean; active: boolean };
			expect(optedIn.optedIn).toBe(true);
			expect(optedIn.active).toBe(true);

			const optOutRaw = await runCli([
				'crew',
				'packs',
				'opt-out',
				'com.community.arcade/retro',
				'--json',
			]);
			const optedOut = JSON.parse(optOutRaw) as {
				packId: string;
				optedIn: boolean;
				active: boolean;
			};
			expect(optedOut.optedIn).toBe(false);
			expect(optedOut.active).toBe(false);
		} finally {
			logSpy.mockRestore();
			if (prevDataDir === undefined) delete process.env.MAESTRO_USER_DATA;
			else process.env.MAESTRO_USER_DATA = prevDataDir;
		}
	});
});
