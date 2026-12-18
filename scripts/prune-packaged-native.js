/**
 * Prune non-target platform/architecture native binaries from the unpacked
 * package directory before code signing.
 *
 * Doing this in afterPack avoids setting platform-specific `files` arrays in
 * package.json, which in electron-builder override top-level `build.files`.
 */

const fs = require('fs');
const path = require('path');

const ARCH_NAMES = {
	0: 'ia32',
	1: 'x64',
	2: 'armv7l',
	3: 'arm64',
	4: 'universal',
};

function resourcesDir(context) {
	if (context.electronPlatformName === 'darwin' || context.electronPlatformName === 'mas') {
		const appName = `${context.packager.appInfo.productFilename}.app`;
		return path.join(context.appOutDir, appName, 'Contents', 'Resources');
	}
	return path.join(context.appOutDir, 'resources');
}

function removePath(targetPath) {
	if (fs.existsSync(targetPath)) {
		fs.rmSync(targetPath, { recursive: true, force: true });
		return true;
	}
	return false;
}

async function prunePackagedNative(context) {
	const platform = context.electronPlatformName === 'mas' ? 'darwin' : context.electronPlatformName;
	// electron-builder --mac --universal runs afterPack on intermediate
	// -x64-temp and -arm64-temp sub-packs before @electron/universal merges
	// them. Leave those temp bundles untouched so mergeASARs does not see
	// mismatched unpacked trees; the final universal afterPack prunes non-darwin
	// binaries once.
	if (platform === 'darwin' && /-(x64|arm64)-temp$/.test(context.appOutDir)) {
		return;
	}
	const archName = typeof context.arch === 'string' ? context.arch : ARCH_NAMES[context.arch];
	const unpackedModules = path.join(resourcesDir(context), 'app.asar.unpacked', 'node_modules');
	if (!fs.existsSync(unpackedModules)) return;

	let removedCount = 0;

	// 1. onnxruntime-node ships prebuilds for darwin, linux, and win32 across arches.
	// Keep only the target platform (and target arch when non-universal).
	const ortNapiDir = path.join(unpackedModules, 'onnxruntime-node', 'bin', 'napi-v3');
	if (fs.existsSync(ortNapiDir)) {
		for (const osEntry of fs.readdirSync(ortNapiDir, { withFileTypes: true })) {
			if (!osEntry.isDirectory()) continue;
			const osPath = path.join(ortNapiDir, osEntry.name);
			if (osEntry.name !== platform) {
				if (removePath(osPath)) removedCount++;
				continue;
			}
			for (const archEntry of fs.readdirSync(osPath, { withFileTypes: true })) {
				if (!archEntry.isDirectory()) continue;
				const archPath = path.join(osPath, archEntry.name);
				if (archName && archName !== 'universal' && archEntry.name !== archName) {
					if (removePath(archPath)) removedCount++;
					continue;
				}
				// Maestro uses CPU execution provider for local embeddings; DirectML.dll (~25 MB) is unused.
				if (platform === 'win32') {
					if (removePath(path.join(archPath, 'DirectML.dll'))) removedCount++;
				}
			}
		}
	}

	// 2. node-pty ships prebuilds for multiple arches on the target OS (e.g. win32-arm64 on x64).
	const nodePtyPrebuilds = path.join(unpackedModules, 'node-pty', 'prebuilds');
	if (fs.existsSync(nodePtyPrebuilds)) {
		for (const entry of fs.readdirSync(nodePtyPrebuilds, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const keep =
				archName && archName !== 'universal'
					? entry.name === `${platform}-${archName}`
					: entry.name.startsWith(`${platform}-`);
			if (!keep) {
				if (removePath(path.join(nodePtyPrebuilds, entry.name))) removedCount++;
			}
		}
	}

	if (removedCount > 0) {
		console.log(
			`  • pruned ${removedCount} non-target native bundle path(s) for ${platform}/${archName ?? 'all'}`
		);
	}
}

module.exports = { prunePackagedNative };
