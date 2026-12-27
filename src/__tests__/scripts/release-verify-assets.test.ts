/**
 * @file release-verify-assets.test.ts
 * @description Guards the asset rules `release.mjs verify` applies: every file
 * stays above the size floor except the Windows signature report, whose content
 * must name each signed executable as Valid instead.
 */

import { describe, expect, it } from 'vitest';
import {
	WINDOWS_SIGNATURE_ASSET,
	macUpdaterManifestProblem,
	mergeMacUpdaterManifests,
	signedWindowsExecutables,
	truncatedAssetNames,
	windowsSignatureProblem,
} from '../../../scripts/lib/release-assets.mjs';
import { WINDOWS_SIGNATURE_ASSET as ROLLBACK_SIGNATURE_ASSET } from '../../shared/updateRollback';

const VERSION = '1.1.3-RC';
const entry = (file: string, status = 'Valid') => ({
	file,
	status,
	subject: 'CN=Pedram Amini, O=Pedram Amini, L=Austin, S=tx, C=US',
});
const validReport = () => signedWindowsExecutables(VERSION).map((file) => entry(file));

describe('release verify: truncated assets', () => {
	it('uses the same signature file name the rollback list reads', () => {
		expect(WINDOWS_SIGNATURE_ASSET).toBe(ROLLBACK_SIGNATURE_ASSET);
	});

	it('exempts only the signature report from the 1 MB floor, by exact name', () => {
		expect(
			truncatedAssetNames([
				{ name: WINDOWS_SIGNATURE_ASSET, size: 451 },
				{ name: `Maestro-Setup-${VERSION}-x64.exe`, size: 451_403_408 },
				{ name: 'latest.yml', size: 360 },
			])
		).toEqual([]);
	});

	it('still fails a different small file, including a look-alike name', () => {
		expect(
			truncatedAssetNames([
				{ name: 'notes.json', size: 451 },
				{ name: `x-${WINDOWS_SIGNATURE_ASSET}`, size: 451 },
				{ name: `maestro-${VERSION}-amd64.deb`, size: 999_999 },
				{ name: 'latest-mac.yml', size: 0 },
			])
		).toEqual([
			'notes.json',
			`x-${WINDOWS_SIGNATURE_ASSET}`,
			`maestro-${VERSION}-amd64.deb`,
			'latest-mac.yml',
		]);
	});
});

describe('release verify: macOS update manifest', () => {
	const manifest = (arch: string, version = VERSION) =>
		[
			`version: ${version}`,
			'files:',
			`  - url: maestro-${version}-${arch}-mac.zip`,
			'    sha512: zip-sha',
			'    size: 1000000',
			`  - url: maestro-${version}-${arch}-mac.dmg`,
			'    sha512: dmg-sha',
			'    size: 2000000',
			`path: maestro-${version}-${arch}-mac.zip`,
			'sha512: zip-sha',
			`releaseDate: '2026-12-23T17:00:00.000Z'`,
		].join('\n');

	it('merges x64 and arm64 manifests without losing either architecture', () => {
		const merged = mergeMacUpdaterManifests(manifest('x64'), manifest('arm64'));
		expect(macUpdaterManifestProblem(merged, VERSION)).toBeNull();
		expect(merged).toContain(`maestro-${VERSION}-x64-mac.zip`);
		expect(merged).toContain(`maestro-${VERSION}-arm64-mac.dmg`);
	});

	it('does not duplicate a file both manifests already list', () => {
		const withDuplicate = manifest('arm64').replace(
			'files:\n',
			`files:\n  - url: maestro-${VERSION}-x64-mac.zip\n    sha512: zip-sha\n    size: 1000000\n`
		);
		const merged = mergeMacUpdaterManifests(manifest('x64'), withDuplicate);
		const occurrences = merged.split(`maestro-${VERSION}-x64-mac.zip`).length - 1;
		expect(occurrences).toBe(1);
	});

	it('refuses to merge manifests for different versions', () => {
		expect(() => mergeMacUpdaterManifests(manifest('x64'), manifest('arm64', '1.1.5-RC'))).toThrow(
			/versions differ/
		);
	});

	it('fails a manifest that lists only the arm64 build', () => {
		expect(macUpdaterManifestProblem(manifest('arm64'), VERSION)).toContain(
			'does not list an x64 zip build'
		);
	});

	it('fails a manifest that lists x64 but not arm64', () => {
		expect(macUpdaterManifestProblem(manifest('x64'), VERSION)).toContain(
			'does not list an arm64 zip build'
		);
	});

	it('fails a manifest for another version or invalid YAML', () => {
		expect(macUpdaterManifestProblem(manifest('x64', '1.1.5-RC'), VERSION)).toMatch(
			/reads 1\.1\.5-RC, expected 1\.1\.3-RC/
		);
		expect(macUpdaterManifestProblem('version: [unclosed', VERSION)).toBe('is not valid YAML');
	});
});

describe('release verify: Windows signature report', () => {
	it('accepts a report that covers Setup, Portable and Maestro.exe, all Valid', () => {
		expect(windowsSignatureProblem(JSON.stringify(validReport()), VERSION)).toBeNull();
	});

	it('accepts the report PowerShell writes with a UTF-8 byte order mark', () => {
		expect(windowsSignatureProblem(`\uFEFF${JSON.stringify(validReport())}`, VERSION)).toBeNull();
	});

	it('fails an empty file', () => {
		expect(windowsSignatureProblem('', VERSION)).toBe('is not valid JSON');
	});

	it('fails bad JSON', () => {
		expect(windowsSignatureProblem('[{"file": "Maestro.exe",', VERSION)).toBe('is not valid JSON');
	});

	it('fails an empty array and a value that is not an array', () => {
		expect(windowsSignatureProblem('[]', VERSION)).toBe('is not a non-empty JSON array');
		expect(windowsSignatureProblem(JSON.stringify(entry('Maestro.exe')), VERSION)).toBe(
			'is not a non-empty JSON array'
		);
	});

	it('fails a report missing an executable', () => {
		const report = validReport().filter((e) => e.file !== `Maestro-Portable-${VERSION}-x64.exe`);
		expect(windowsSignatureProblem(JSON.stringify(report), VERSION)).toBe(
			`does not cover Maestro-Portable-${VERSION}-x64.exe`
		);
	});

	it('fails a report for another version', () => {
		const report = signedWindowsExecutables('1.1.2-RC').map((file) => entry(file));
		expect(windowsSignatureProblem(JSON.stringify(report), VERSION)).toMatch(/^does not cover /);
	});

	it('fails any status that is not Valid', () => {
		for (const status of ['NotSigned', 'HashMismatch', 'UnknownError', 'valid']) {
			const report = validReport();
			report[1] = entry(report[1].file, status);
			expect(windowsSignatureProblem(JSON.stringify(report), VERSION)).toBe(
				`has entries that are not Valid: ${report[1].file} (${status})`
			);
		}
	});

	it('fails an entry with no status', () => {
		const report = [...validReport(), { file: 'extra.exe' }];
		expect(windowsSignatureProblem(JSON.stringify(report), VERSION)).toBe(
			'has entries that are not Valid: extra.exe (<no status>)'
		);
	});
});
