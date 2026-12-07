import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	buildDeterministicMonogramDataUrl,
	readCrewRegistry,
	resolveSafePersonaArtwork,
} from '../../../main/crew/ingestors/crew-registry-reader';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../shared/crew/constants';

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

	it('has zero electron imports (Electron-free invariant)', () => {
		const src = fs.readFileSync(
			path.resolve(__dirname, '../../../main/crew/ingestors/crew-registry-reader.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/from\s+['"]electron['"]/);
		expect(src).not.toMatch(/require\(['"]electron['"]\)/);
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

	it('refuses symlinks in registry/personas/ and mismatched filename stems', () => {
		const personasDir = path.join(tempDir, 'registry', 'personas');
		fs.mkdirSync(personasDir, { recursive: true });

		const outsideSecret = path.join(outsideDir, 'evil_persona.json');
		fs.writeFileSync(outsideSecret, JSON.stringify({ id: 'evil_persona', handle: 'Evil' }), 'utf8');
		fs.symlinkSync(outsideSecret, path.join(personasDir, 'evil_persona.json'));

		// Mismatched stem: file named foo.json but id is bar
		fs.writeFileSync(
			path.join(personasDir, 'foo.json'),
			JSON.stringify({ id: 'bar', handle: 'Bar' }),
			'utf8'
		);

		const snap = readCrewRegistry({ configDirOverride: tempDir });
		expect(snap.personas.find((p) => p.id === 'evil_persona')).toBeUndefined();
		expect(snap.personas.find((p) => p.id === 'bar')).toBeUndefined();
		expect(
			snap.warnings.some((w) => w.file === 'evil_persona.json' && w.reason.includes('symlink'))
		).toBe(true);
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
});
