/**
 * Asset rules `release.mjs verify` applies to a published release.
 *
 * Every shipped file must be full size: a binary under 1 MB or an empty `.yml`
 * means an upload was cut short. The one exception is the Windows signature
 * report, a few hundred bytes by design. The release workflow writes it only
 * when every Windows executable is validly signed, and the rollback list
 * offers a Windows release only when it carries the file. So instead of a size
 * floor, its content is checked: it must name each signed executable as Valid.
 */

import yaml from 'js-yaml';

/** Same name as `WINDOWS_SIGNATURE_ASSET` in src/shared/updateRollback.ts. */
export const WINDOWS_SIGNATURE_ASSET = 'windows-signature.json';

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The file URLs a `latest-mac.yml` manifest lists, including its legacy `path`. */
function manifestFileUrls(manifest) {
	if (Array.isArray(manifest.files) && manifest.files.length > 0) {
		return manifest.files
			.map((file) => (isRecord(file) && typeof file.url === 'string' ? file.url : ''))
			.filter(Boolean);
	}
	return typeof manifest.path === 'string' ? [manifest.path] : [];
}

/**
 * Combine the x64 and arm64 `latest-mac.yml` manifests electron-builder writes
 * when macOS is packaged one architecture at a time. The second build
 * overwrites the first manifest, so an Intel Mac would otherwise see only
 * arm64 files and fail to update (#2437). The second manifest supplies the
 * shared metadata and default `path`; file entries from both are kept.
 *
 * @param {string} firstText manifest from the first (x64) build
 * @param {string} secondText manifest from the second (arm64) build
 * @returns {string}
 */
export function mergeMacUpdaterManifests(firstText, secondText) {
	const first = yaml.load(firstText);
	const second = yaml.load(secondText);
	if (!isRecord(first) || !isRecord(second)) {
		throw new Error('latest-mac.yml must be a YAML mapping');
	}
	if (typeof first.version !== 'string' || typeof second.version !== 'string') {
		throw new Error('latest-mac.yml is missing its version');
	}
	if (first.version !== second.version) {
		throw new Error(`latest-mac.yml versions differ: ${first.version} vs ${second.version}`);
	}
	const files = [];
	const seen = new Set();
	for (const manifest of [first, second]) {
		if (!Array.isArray(manifest.files)) {
			throw new Error('latest-mac.yml is missing its files list');
		}
		for (const file of manifest.files) {
			if (!isRecord(file) || typeof file.url !== 'string') {
				throw new Error('latest-mac.yml has a file entry without a url');
			}
			const key = file.url.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			files.push(file);
		}
	}
	return yaml.dump({ ...second, files }, { lineWidth: -1 });
}

/**
 * Why a published `latest-mac.yml` would fail one of the two macOS
 * architectures, or null when it carries a zip build for both. electron-updater
 * needs the zip to install on macOS; a manifest with only one architecture
 * leaves the other Mac with no files to download.
 *
 * @param {string} text the downloaded manifest
 * @param {string} version expected release version, e.g. `1.1.4-RC`
 * @returns {string | null}
 */
export function macUpdaterManifestProblem(text, version) {
	let manifest;
	try {
		manifest = yaml.load(text);
	} catch {
		return 'is not valid YAML';
	}
	if (!isRecord(manifest)) return 'is not a YAML mapping';
	if (manifest.version !== version) {
		return `reads ${manifest.version ?? '<no version>'}, expected ${version}`;
	}
	const urls = manifestFileUrls(manifest).map((url) => url.toLowerCase());
	for (const arch of ['x64', 'arm64']) {
		if (!urls.some((url) => url.includes(arch) && url.endsWith('.zip'))) {
			return `does not list an ${arch} zip build`;
		}
	}
	return null;
}

/** Smallest size a shipped binary can have without being a cut-short upload. */
export const MIN_BINARY_ASSET_BYTES = 1_000_000;

/**
 * The attached files that are empty or too small to be complete.
 *
 * @param {{ name: string, size: number }[]} assets
 * @returns {string[]} names of the files that fail the size rule
 */
export function truncatedAssetNames(assets) {
	return assets
		.filter((a) => a.name !== WINDOWS_SIGNATURE_ASSET)
		.filter((a) => (a.name.endsWith('.yml') ? a.size === 0 : a.size < MIN_BINARY_ASSET_BYTES))
		.map((a) => a.name);
}

/**
 * The executables the release workflow's "Verify Windows signatures" step
 * reports on: the installer, the portable exe, and the unpacked app binary.
 *
 * @param {string} version e.g. `1.1.3-RC`
 */
export function signedWindowsExecutables(version) {
	return [`Maestro-Setup-${version}-x64.exe`, `Maestro-Portable-${version}-x64.exe`, 'Maestro.exe'];
}

/**
 * Why a Windows signature report does not prove a signed release, or null when
 * it does. A missing executable, bad JSON, or any status other than `Valid`
 * is a problem.
 *
 * @param {string} text the downloaded file
 * @param {string} version the release version, e.g. `1.1.3-RC`
 * @returns {string | null}
 */
export function windowsSignatureProblem(text, version) {
	let report;
	try {
		report = JSON.parse(text.replace(/^\uFEFF/, ''));
	} catch {
		return 'is not valid JSON';
	}
	if (!Array.isArray(report) || report.length === 0) return 'is not a non-empty JSON array';
	const notValid = report.filter((entry) => entry?.status !== 'Valid');
	if (notValid.length) {
		return `has entries that are not Valid: ${notValid
			.map((e) => `${e?.file ?? '<no file>'} (${e?.status ?? '<no status>'})`)
			.join(', ')}`;
	}
	const files = new Set(report.map((entry) => entry.file));
	const missing = signedWindowsExecutables(version).filter((name) => !files.has(name));
	if (missing.length) return `does not cover ${missing.join(', ')}`;
	return null;
}
