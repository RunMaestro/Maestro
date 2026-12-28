import { describe, it, expect, afterEach } from 'vitest';
import { matchesModChord } from '../../../renderer/utils/modChord';

// Renderer tests compile without Node's types; reach `process` through globalThis.
const proc = (globalThis as unknown as { process: { platform: string } }).process;
const originalPlatform = proc.platform;

function setPlatform(platform: string): void {
	Object.defineProperty(proc, 'platform', { value: platform, configurable: true });
}

const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

describe('matchesModChord', () => {
	afterEach(() => setPlatform(originalPlatform));

	it('reads Mod as Cmd on macOS and Ctrl elsewhere', () => {
		setPlatform('darwin');
		expect(matchesModChord(key({ key: 'd', metaKey: true }), 'Mod-d')).toBe(true);
		expect(matchesModChord(key({ key: 'd', ctrlKey: true }), 'Mod-d')).toBe(false);
		setPlatform('linux');
		expect(matchesModChord(key({ key: 'd', ctrlKey: true }), 'Mod-d')).toBe(true);
		expect(matchesModChord(key({ key: 'd', metaKey: true }), 'Mod-d')).toBe(false);
	});

	it('requires Shift exactly when the chord names it', () => {
		setPlatform('darwin');
		const shifted = key({ key: 'D', metaKey: true, shiftKey: true });
		expect(matchesModChord(shifted, 'Shift-Mod-d')).toBe(true);
		expect(matchesModChord(shifted, 'Mod-d')).toBe(false);
		expect(matchesModChord(key({ key: 'd', metaKey: true }), 'Shift-Mod-d')).toBe(false);
	});

	it('rejects Alt and the other platform modifier', () => {
		setPlatform('darwin');
		expect(matchesModChord(key({ key: 'd', metaKey: true, altKey: true }), 'Mod-d')).toBe(false);
		expect(matchesModChord(key({ key: 'd', metaKey: true, ctrlKey: true }), 'Mod-d')).toBe(false);
	});
});
