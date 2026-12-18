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

/** Same name as `WINDOWS_SIGNATURE_ASSET` in src/shared/updateRollback.ts. */
export const WINDOWS_SIGNATURE_ASSET = 'windows-signature.json';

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
