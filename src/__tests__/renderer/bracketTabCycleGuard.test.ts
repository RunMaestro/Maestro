/**
 * @file bracketTabCycleGuard.test.ts
 * @description Keeps Cmd/Ctrl+Shift+[ / ] in ONE matcher.
 *
 * Every tabbed surface used to hand-roll its own keydown listener for the tab
 * chord, and they broke one at a time in ways no component test could see:
 * bubble-phase listeners that a `stopPropagation()` upstream silenced (the
 * Execution Queue), `e.key === '['` tests that never match the `{` Shift gives
 * on Windows/Linux (Settings, Cue, Symphony, Marketplace, the Usage Dashboard),
 * and Cmd-only tests (Director's Notes, the Playground). All of them now go
 * through `hooks/utils/useBracketTabCycle.ts`, which listens in the capture
 * phase, reads the physical key, and lets exactly one surface act.
 *
 * This test reads the renderer source off disk and fails when bracket matching
 * appears anywhere else, so the next tab strip cannot quietly reintroduce one
 * of those bugs. Use `useBracketTabCycle` (a list of tabs) or `useBracketCycle`
 * (anything else) instead.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';

const rendererDir = path.join(__dirname, '../..', 'renderer');

/** Files allowed to match a bracket key, each for a reason that is not tab cycling. */
const ALLOWED = new Set(
	[
		// The canonical matcher itself.
		'hooks/utils/useBracketTabCycle.ts',
		// The user-rebindable shortcut system: recording and matching ANY chord.
		'utils/shortcutRecorder.ts',
		'utils/shortcutMatch.ts',
		// App-wide guard that lets the chord through to the agent's own tabs.
		'hooks/keyboard/useMainKeyboardHandler.ts',
		// Plain Cmd+[ / ] (no Shift) between diff files; the Shift form is claimed
		// through useBracketCycle like everywhere else.
		'components/GitDiffViewer.tsx',
		// Matches nothing: on Windows/Linux it REPLAYS Excalidraw's own
		// Ctrl+Shift+[ / ] (send to back, bring to front) when the user presses
		// Ctrl+Alt+[ / ], because the Shift form stays Maestro's tab cycling.
		'components/SketchBook/sketchKeyboard.ts',
	].map((p) => path.join(rendererDir, p))
);

/** Every `.ts` / `.tsx` file under `src/renderer`. */
const collectSources = (dir: string, out: string[] = []): string[] => {
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		if (statSync(full).isDirectory()) {
			collectSources(full, out);
		} else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
			out.push(full);
		}
	}
	return out;
};

// `code === 'BracketLeft'`, `key === '['`, `key !== ']'`, `key === '{'` ...
const BRACKET_MATCH = /BracketLeft|BracketRight|\bkey\s*[!=]==\s*['"`][[\]{}]['"`]/;

describe('Cmd/Ctrl+Shift+[ / ] tab cycling', () => {
	it('is matched only by useBracketTabCycle', () => {
		const offenders = collectSources(rendererDir)
			.filter((file) => !ALLOWED.has(file))
			.filter((file) => BRACKET_MATCH.test(readFileSync(file, 'utf-8')))
			.map((file) => path.relative(rendererDir, file));
		expect(offenders).toEqual([]);
	});

	it('still finds a hand-rolled matcher (the pattern is not dead)', () => {
		expect(BRACKET_MATCH.test("if (e.key === '[') {")).toBe(true);
		expect(BRACKET_MATCH.test("if (ke.code !== 'BracketLeft') return;")).toBe(true);
		expect(BRACKET_MATCH.test("e.key === '}'")).toBe(true);
	});
});
