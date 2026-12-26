import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	applyLocalRepoAlterEgoArtwork,
	buildDeterministicMonogramDataUrl,
	readCrewRegistry,
	resolveSafePersonaArtwork,
} from '../../../main/crew/ingestors/crew-registry-reader';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../shared/crew/constants';
import { canCreateFileSymlink } from '../../helpers/symlink';

// Minimal valid 1x1 transparent PNG bytes
const TINY_PNG_BYTES = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64'
);

describe('CrewRegistryReader (Source A2 Ingestor)', () => {
	let tempDir: string;
	let outsideDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-registry-'));
		outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-registry-outside-'));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
		fs.rmSync(outsideDir, { recursive: true, force: true });
	});

	it('falls back to all 15 builtin personas with deterministic SVG monograms when configDir is absent', () => {
		const missingDir = path.join(tempDir, 'does-not-exist');
		const snap = readCrewRegistry({ configDirOverride: missingDir });
		expect(snap.configDirExists).toBe(false);
		expect(snap.registryJsonPresent).toBe(false);
		expect(snap.personas).toHaveLength(CREW_BUILTIN_PERSONA_CATALOG.length);
		expect(snap.installedPersonaIds).toHaveLength(0);
		for (const p of snap.personas) {
			expect(p.avatarDataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
		}
	});

	it('merges registry.json, registry/personas/*.json DomainCraft drop-ins, and Tier-0 plugin persona packs', () => {
		const personasDir = path.join(tempDir, 'registry', 'personas');
		const artDir = path.join(tempDir, 'assets');
		fs.mkdirSync(personasDir, { recursive: true });
		fs.mkdirSync(artDir, { recursive: true });

		fs.writeFileSync(path.join(artDir, 'neckbeard-dark.png'), TINY_PNG_BYTES);
		fs.writeFileSync(
			path.join(tempDir, 'registry.json'),
			JSON.stringify({
				personas: [
					{
						id: 'neckbeard',
						version: '2.1.0',
						artwork: { dark: 'assets/neckbeard-dark.png' },
					},
				],
			}),
			'utf8'
		);

		fs.writeFileSync(
			path.join(personasDir, 'biomed_auditor.json'),
			JSON.stringify({
				id: 'biomed_auditor',
				handle: 'BiomedAuditor',
				displayName: 'Biomed Auditor',
				version: '1.2.0',
				kind: 'domaincraft',
				squad: 'domaincraft',
				roleSummary: 'HIPAA & FDA validation specialist',
				wireEnvelope: '[BIOMED-AUDIT]',
			}),
			'utf8'
		);

		const snap = readCrewRegistry({
			configDirOverride: tempDir,
			polarity: 'dark',
			pluginPersonaPacks: [
				{
					id: 'fintech_sentinel',
					handle: 'FintechSentinel',
					displayName: 'Fintech Sentinel',
					squad: 'governance',
					roleSummary: 'PCI-DSS automated verifier',
					optedIn: true,
				},
			],
		});

		expect(snap.configDirExists).toBe(true);
		expect(snap.registryJsonPresent).toBe(true);
		expect(snap.installedPersonaIds).toContain('neckbeard');
		expect(snap.installedPersonaIds).toContain('biomed_auditor');
		expect(snap.installedPersonaIds).toContain('fintech_sentinel');

		const nb = snap.personas.find((p) => p.id === 'neckbeard');
		expect(nb?.version).toBe('2.1.0');
		expect(nb?.avatarDataUrl).toMatch(/^data:image\/png;base64,/);
		expect(nb?.source).toBe('crew_registry');

		const biomed = snap.personas.find((p) => p.id === 'biomed_auditor');
		expect(biomed?.kind).toBe('domaincraft');
		expect(biomed?.wireEnvelope).toBe('[BIOMED-AUDIT]');
	});

	it.skipIf(!canCreateFileSymlink)('refuses symlinks in registry/personas/', () => {
		const personasDir = path.join(tempDir, 'registry', 'personas');
		fs.mkdirSync(personasDir, { recursive: true });

		const outsideSecret = path.join(outsideDir, 'evil_persona.json');
		fs.writeFileSync(outsideSecret, JSON.stringify({ id: 'evil_persona', handle: 'Evil' }), 'utf8');
		fs.symlinkSync(outsideSecret, path.join(personasDir, 'evil_persona.json'));

		const snap = readCrewRegistry({ configDirOverride: tempDir });
		expect(snap.personas.find((p) => p.id === 'evil_persona')).toBeUndefined();
		expect(
			snap.warnings.some((w) => w.file === 'evil_persona.json' && w.reason.includes('symlink'))
		).toBe(true);
	});

	it('refuses mismatched filename stems in registry/personas/', () => {
		const personasDir = path.join(tempDir, 'registry', 'personas');
		fs.mkdirSync(personasDir, { recursive: true });

		// Mismatched stem: file named foo.json but id is bar
		fs.writeFileSync(
			path.join(personasDir, 'foo.json'),
			JSON.stringify({ id: 'bar', handle: 'Bar' }),
			'utf8'
		);

		const snap = readCrewRegistry({ configDirOverride: tempDir });
		expect(snap.personas.find((p) => p.id === 'bar')).toBeUndefined();
		expect(
			snap.warnings.some((w) => w.file === 'foo.json' && w.reason.includes('filename stem'))
		).toBe(true);
	});

	it('rejects XSS SVG artwork and outside-root artwork, falling back to safe deterministic monograms', () => {
		const artDir = path.join(tempDir, 'assets');
		fs.mkdirSync(artDir, { recursive: true });

		const badSvg = path.join(artDir, 'xss.svg');
		fs.writeFileSync(badSvg, '<svg onload="alert(1)"><script>evil()</script></svg>', 'utf8');
		expect(resolveSafePersonaArtwork('assets/xss.svg', tempDir)).toBeNull();

		const outsidePng = path.join(outsideDir, 'leak.png');
		fs.writeFileSync(outsidePng, TINY_PNG_BYTES);
		expect(resolveSafePersonaArtwork(outsidePng, tempDir)).toBeNull();
		expect(resolveSafePersonaArtwork('https://evil.example/avatar.png', tempDir)).toBeNull();

		const darkMono = buildDeterministicMonogramDataUrl('EdgeLord', '#2563EB', 'dark');
		const lightMono = buildDeterministicMonogramDataUrl('EdgeLord', '#2563EB', 'light');
		expect(darkMono).toMatch(/^data:image\/svg\+xml;base64,/);
		expect(lightMono).toMatch(/^data:image\/svg\+xml;base64,/);
		expect(darkMono).not.toBe(lightMono);
	});

	it('discovers real hero character portraits safely from local Crew reposDir', () => {
		const reposDir = path.join(tempDir, 'repos');
		const hipsterAssets = path.join(reposDir, 'Hipster', 'assets');
		const infraAssets = path.join(reposDir, 'InfraSmith', 'assets');
		fs.mkdirSync(hipsterAssets, { recursive: true });
		fs.mkdirSync(infraAssets, { recursive: true });

		fs.writeFileSync(path.join(hipsterAssets, 'logo.png'), TINY_PNG_BYTES);
		// InfraSmith uses alter-ego portrait (`zack.png`) with no `logo.png`
		fs.writeFileSync(path.join(infraAssets, 'zack.png'), TINY_PNG_BYTES);

		let encoderCalls = 0;
		const missingConfigDir = path.join(tempDir, 'no-crew-dir');
		const snap = readCrewRegistry({
			configDirOverride: missingConfigDir,
			reposDir,
			encodeRasterArtwork: (buf, mime) => {
				encoderCalls += 1;
				return `data:${mime};base64,${buf.toString('base64')}`;
			},
		});

		const hipster = snap.personas.find((p) => p.id === 'hipster');
		const infra = snap.personas.find((p) => p.id === 'infrasmith');

		expect(hipster?.avatarDataUrl).toMatch(/^data:image\/png;base64,/);
		expect(infra?.avatarDataUrl).toMatch(/^data:image\/png;base64,/);
		expect(encoderCalls).toBe(2);
	});

	it.skipIf(!canCreateFileSymlink)('refuses symlinked hero character portraits', () => {
		const reposDir = path.join(tempDir, 'repos');
		const evilAssets = path.join(reposDir, 'EdgeLord', 'assets');
		fs.mkdirSync(evilAssets, { recursive: true });
		// Symlink escaping reposDir must be rejected cleanly
		const outsidePng = path.join(outsideDir, 'outside.png');
		fs.writeFileSync(outsidePng, TINY_PNG_BYTES);
		fs.symlinkSync(outsidePng, path.join(evilAssets, 'logo.png'));

		let encoderCalls = 0;
		const snap = readCrewRegistry({
			configDirOverride: path.join(tempDir, 'no-crew-dir'),
			reposDir,
			encodeRasterArtwork: (buf, mime) => {
				encoderCalls += 1;
				return `data:${mime};base64,${buf.toString('base64')}`;
			},
		});

		const edgelord = snap.personas.find((p) => p.id === 'edgelord');
		// Symlink rejected -> safe deterministic SVG monogram fallback
		expect(edgelord?.avatarDataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
		expect(encoderCalls).toBe(0);
	});

	it('resolves distinct male vs female alter-ego portraits across naming conventions and post-merge applyLocalRepoAlterEgoArtwork', () => {
		// Two distinct valid 1x1 PNG buffers (different pixel bytes -> distinct base64 URLs)
		const MALE_PNG = TINY_PNG_BYTES;
		const FEMALE_PNG = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=',
			'base64'
		);

		const reposDir = path.join(tempDir, 'repos');
		const writeAsset = (repo: string, file: string, buf: Buffer) => {
			const dir = path.join(reposDir, repo, 'assets');
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, file), buf);
		};

		// EdgeLord: logo.png is female (ronica), male is ron-logo.png
		writeAsset('EdgeLord', 'logo.png', FEMALE_PNG);
		writeAsset('EdgeLord', 'ron-logo.png', MALE_PNG);
		writeAsset('EdgeLord', 'ronica-logo.png', FEMALE_PNG);
		// Hipster: logo-samuel.png / logo-samantha.png
		writeAsset('Hipster', 'logo.png', MALE_PNG);
		writeAsset('Hipster', 'logo-samuel.png', MALE_PNG);
		writeAsset('Hipster', 'logo-samantha.png', FEMALE_PNG);
		// RainMaker: valentino.png / valentina.png
		writeAsset('RainMaker', 'logo.png', MALE_PNG);
		writeAsset('RainMaker', 'valentino.png', MALE_PNG);
		writeAsset('RainMaker', 'valentina.png', FEMALE_PNG);
		// PaceMaker: carl-dark.png / clara-dark.png (dark-only portraits)
		writeAsset('PaceMaker', 'carl-dark.png', MALE_PNG);
		writeAsset('PaceMaker', 'clara-dark.png', FEMALE_PNG);
		// NeckBeard: only logo.png (graceful fallback for female alter-ego)
		writeAsset('NeckBeard', 'logo.png', MALE_PNG);

		// Registry descriptors carrying canonical short alter-ego IDs
		const personasDir = path.join(tempDir, 'registry', 'personas');
		fs.mkdirSync(personasDir, { recursive: true });
		fs.writeFileSync(
			path.join(personasDir, 'rainmaker.json'),
			JSON.stringify({
				id: 'rainmaker',
				handle: 'RainMaker',
				displayName: 'RainMaker',
				alterEgos: [
					{ id: 'valentino', name: 'Value Valentino' },
					{ id: 'valentina', name: 'Value Valentina' },
				],
			}),
			'utf8'
		);

		const baseSnap = readCrewRegistry({ configDirOverride: tempDir });
		const rmBase = baseSnap.personas.find((p) => p.id === 'rainmaker');
		// mergeDescriptor must align activeAlterEgoId with the registry descriptor's alterEgos
		expect(rmBase?.activeAlterEgoId).toBe('valentino');

		const maleProfiles = applyLocalRepoAlterEgoArtwork(baseSnap.personas, { reposDir });
		const femaleMerged = baseSnap.personas.map((p) => {
			if (p.id === 'edgelord') return { ...p, activeAlterEgoId: 'ruckus-ronica' };
			if (p.id === 'hipster') return { ...p, activeAlterEgoId: 'slick-samantha' };
			if (p.id === 'rainmaker') return { ...p, activeAlterEgoId: 'valentina' };
			if (p.id === 'pacemaker') return { ...p, activeAlterEgoId: 'tempo-tessa' };
			if (p.id === 'neckbeard') return { ...p, activeAlterEgoId: 'ashy-lari' };
			return p;
		});
		const femaleProfiles = applyLocalRepoAlterEgoArtwork(femaleMerged, { reposDir });

		const byId = (list: typeof maleProfiles, id: string) => list.find((p) => p.id === id);

		const maleUrl = `data:image/png;base64,${MALE_PNG.toString('base64')}`;
		const femaleUrl = `data:image/png;base64,${FEMALE_PNG.toString('base64')}`;

		for (const id of ['edgelord', 'hipster', 'rainmaker', 'pacemaker']) {
			expect(byId(maleProfiles, id)?.avatarDataUrl).toBe(maleUrl);
			expect(byId(femaleProfiles, id)?.avatarDataUrl).toBe(femaleUrl);
		}
		// NeckBeard falls back cleanly to logo.png when no separate female PNG exists
		expect(byId(femaleProfiles, 'neckbeard')?.avatarDataUrl).toBe(maleUrl);
	});

	it('enforces containment before cache/stat, PNG/WebP magic bytes, fail-closed encoder, no external .svg loading, and pack size cap (SEC-07)', () => {
		const artDir = path.join(tempDir, 'assets');
		fs.mkdirSync(artDir, { recursive: true });

		// 1. Even benign external .svg files must NEVER be loaded as raw base64
		fs.writeFileSync(
			path.join(artDir, 'benign.svg'),
			'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>',
			'utf8'
		);
		expect(resolveSafePersonaArtwork('assets/benign.svg', tempDir)).toBeNull();

		// 2. Spoofed PNG / WebP magic bytes must be rejected
		fs.writeFileSync(path.join(artDir, 'fake.png'), Buffer.from('<svg onload=alert(1)>', 'utf8'));
		fs.writeFileSync(path.join(artDir, 'fake.webp'), Buffer.from('NOT_A_WEBP_HEADER_1234', 'utf8'));
		expect(resolveSafePersonaArtwork('assets/fake.png', tempDir)).toBeNull();
		expect(resolveSafePersonaArtwork('assets/fake.webp', tempDir)).toBeNull();

		// Valid WebP magic bytes (RIFF....WEBP) are accepted
		const validWebp = Buffer.from([
			0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
			0x20,
		]);
		const webpPath = path.join(artDir, 'ok.webp');
		fs.writeFileSync(webpPath, validWebp);
		expect(resolveSafePersonaArtwork('assets/ok.webp', tempDir)).toMatch(
			/^data:image\/webp;base64,/
		);

		// 3. Cache key MUST include realRoot so caching under tempDir cannot leak when called with outsideDir
		const cachedPngPath = path.join(artDir, 'cached.png');
		fs.writeFileSync(cachedPngPath, TINY_PNG_BYTES);
		expect(resolveSafePersonaArtwork(cachedPngPath, tempDir)).toMatch(/^data:image\/png;base64,/);
		expect(resolveSafePersonaArtwork(cachedPngPath, outsideDir)).toBeNull();

		// 4. Fail closed when encodeRasterArtwork returns null (never fall back to raw base64)
		expect(resolveSafePersonaArtwork(cachedPngPath, tempDir, () => null)).toBeNull();

		// 5. Plugin-pack oversized avatarDataUrl (> MAX_ARTWORK_BYTES) falls back to deterministic monogram
		const oversizedDataUrl = `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}${'A'.repeat(600_000)}`;
		const snap = readCrewRegistry({
			configDirOverride: tempDir,
			pluginPersonaPacks: [
				{
					id: 'oversized_pack_persona',
					displayName: 'Oversized Pack',
					avatarDataUrl: oversizedDataUrl,
					trustStatus: 'trusted',
					optedIn: true,
				},
			],
		});
		const packPersona = snap.personas.find((p) => p.id === 'oversized_pack_persona');
		expect(packPersona?.avatarDataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
	});

	it('reads only own keys from portrait and alias lookup tables (never throws on constructor/toString persona IDs)', () => {
		const reposDir = path.join(tempDir, 'repos');
		const ctorAssets = path.join(reposDir, 'constructor', 'assets');
		fs.mkdirSync(ctorAssets, { recursive: true });
		fs.writeFileSync(path.join(ctorAssets, 'logo.png'), TINY_PNG_BYTES);

		const personasDir = path.join(tempDir, 'registry', 'personas');
		fs.mkdirSync(personasDir, { recursive: true });
		fs.writeFileSync(
			path.join(personasDir, 'constructor.json'),
			JSON.stringify({
				id: 'constructor',
				handle: 'constructor',
				displayName: 'Constructor Persona',
				alterEgos: [{ id: 'toString', name: 'toString' }],
			}),
			'utf8'
		);

		const snap = readCrewRegistry({
			configDirOverride: tempDir,
			reposDir,
		});
		const ctorPersona = snap.personas.find((p) => p.id === 'constructor');
		expect(ctorPersona).toBeDefined();
		expect(ctorPersona?.avatarDataUrl).toMatch(/^data:image\/png;base64,/);
	});

	it('bounds alter-ego count and artwork candidate generation linearly on adversarial descriptors', () => {
		const reposDir = path.join(tempDir, 'repos-bounded');
		const assetsDir = path.join(reposDir, 'mass_ego', 'assets');
		fs.mkdirSync(assetsDir, { recursive: true });
		fs.writeFileSync(path.join(assetsDir, 'logo.png'), TINY_PNG_BYTES);

		const personasDir = path.join(tempDir, 'registry', 'personas');
		fs.mkdirSync(personasDir, { recursive: true });
		const manyAlterEgos = Array.from({ length: 10_000 }, (_, i) => ({
			id: `e${i}`,
			name: `Ego ${i}`,
		}));
		fs.writeFileSync(
			path.join(personasDir, 'mass_ego.json'),
			JSON.stringify({
				id: 'mass_ego',
				handle: 'mass_ego',
				displayName: 'Mass Ego',
				alterEgos: manyAlterEgos,
			}),
			'utf8'
		);

		const t0 = performance.now();
		const snap = readCrewRegistry({
			configDirOverride: tempDir,
			reposDir,
		});
		const elapsedMs = performance.now() - t0;
		const persona = snap.personas.find((p) => p.id === 'mass_ego');
		expect(persona).toBeDefined();
		expect(persona!.alterEgos.length).toBeLessThanOrEqual(16);
		expect(persona?.avatarDataUrl).toMatch(/^data:image\/png;base64,/);
		expect(elapsedMs).toBeLessThan(250);
	});

	it('enforces explicit opt-in inside readCrewRegistry for all unsigned/untrusted persona packs (including omitted trustStatus)', () => {
		const snap = readCrewRegistry({
			configDirOverride: tempDir,
			pluginPersonaPacks: [
				{
					id: 'unopted_default_pack',
					displayName: 'Unopted Default',
				},
				{
					id: 'unopted_unsigned_pack',
					displayName: 'Unopted Unsigned',
					trustStatus: 'unsigned',
				},
				{
					id: 'opted_unsigned_pack',
					displayName: 'Opted Unsigned',
					trustStatus: 'unsigned',
					optedIn: true,
				},
				{
					id: 'trusted_pack',
					displayName: 'Trusted Pack',
					trustStatus: 'trusted',
				},
			],
		});

		expect(snap.installedPersonaIds).not.toContain('unopted_default_pack');
		expect(snap.installedPersonaIds).not.toContain('unopted_unsigned_pack');
		expect(snap.installedPersonaIds).toContain('opted_unsigned_pack');
		expect(snap.installedPersonaIds).toContain('trusted_pack');
		expect(snap.warnings.some((w) => w.reason.includes('unopted_default_pack'))).toBe(true);
		expect(snap.warnings.some((w) => w.reason.includes('unopted_unsigned_pack'))).toBe(true);
	});
});
