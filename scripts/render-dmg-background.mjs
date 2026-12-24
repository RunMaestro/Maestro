#!/usr/bin/env node
/**
 * Render build/dmg/background.svg to build/dmg/background.tiff, the art behind
 * the icons in the macOS DMG window.
 *
 * The TIFF holds a 1x and a 2x image, so Finder stays sharp on Retina while
 * electron-builder still reads the 1x size, which it uses as the window size.
 * A lone 2x PNG would open a window twice as large.
 *
 * Run by hand on macOS after an edit to the SVG, and commit the TIFF. CI does
 * not render it: the text would change with the fonts on the runner.
 *
 * Needs `rsvg-convert` (brew install librsvg) and `tiffutil` (macOS).
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dmgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'dmg');
const source = path.join(dmgDir, 'background.svg');
const output = path.join(dmgDir, 'background.tiff');
const tempDir = mkdtempSync(path.join(tmpdir(), 'maestro-dmg-'));

try {
	const layers = [1, 2].map((zoom) => {
		const layer = path.join(tempDir, `background@${zoom}x.png`);
		execFileSync('rsvg-convert', ['--zoom', String(zoom), source, '-o', layer]);
		return layer;
	});
	execFileSync('tiffutil', ['-cathidpicheck', ...layers, '-out', output], { stdio: 'inherit' });
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
