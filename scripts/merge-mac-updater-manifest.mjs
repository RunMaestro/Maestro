#!/usr/bin/env node
/**
 * Merge the x64 and arm64 latest-mac.yml manifests the release workflow writes
 * in separate electron-builder runs, so the published manifest carries builds
 * for both macOS architectures (#2437).
 *
 * Usage:
 *   node scripts/merge-mac-updater-manifest.mjs <x64.yml> <arm64.yml> <output.yml>
 */

import fs from 'node:fs';
import { mergeMacUpdaterManifests } from './lib/release-assets.mjs';

const [firstPath, secondPath, outputPath] = process.argv.slice(2);
if (!firstPath || !secondPath || !outputPath) {
	console.error(
		'Usage: node scripts/merge-mac-updater-manifest.mjs <x64.yml> <arm64.yml> <output.yml>'
	);
	process.exit(2);
}

const merged = mergeMacUpdaterManifests(
	fs.readFileSync(firstPath, 'utf8'),
	fs.readFileSync(secondPath, 'utf8')
);
fs.writeFileSync(outputPath, merged);
console.log(`Merged macOS update manifests into ${outputPath}`);
