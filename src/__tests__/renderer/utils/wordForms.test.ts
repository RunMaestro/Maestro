import { describe, expect, it } from 'vitest';
import { isWordTypo, wordFormsPattern } from '../../../renderer/utils/wordForms';

const finds = (typed: string, text: string) => wordFormsPattern(typed)?.test(text) ?? false;

describe('wordFormsPattern', () => {
	it.each([
		['sleeping', 'Prevent Sleep While Working'],
		['sleeps', 'prevent sleep'],
		['sleep', 'sleeping'],
		['running', 'run'],
		['run', 'running'],
		['scrolling', 'scroll'],
		['saving', 'save'],
		['save', 'saving'],
		['saves', 'saved'],
		['retries', 'retry'],
		['retrying', 'retried'],
		['plays', 'playing'],
		['played', 'play'],
		['matches', 'match'],
		['themes', 'theme'],
		['sizes', 'size'],
		['pauses', 'pause'],
		['caches', 'cache'],
		['boxes', 'box'],
		['notifications', 'notification'],
	])('%s finds "%s"', (typed, text) => {
		expect(finds(typed, text)).toBe(true);
	});

	it.each([
		['themes', 'keep them'],
		['off', 'top of the list'],
		['tabs', 'a table'],
		['plans', 'plane'],
		['string', 'str'],
		['sleeping', 'sleepless'],
		['saving', 'savvy'],
	])('%s does not find "%s"', (typed, text) => {
		expect(finds(typed, text)).toBe(false);
	});

	it('has no forms for a short term or one that is not a plain word', () => {
		for (const term of ['gh', 'shift+enter', 'h264', 'model-directory', '.*']) {
			expect(wordFormsPattern(term), term).toBeNull();
		}
	});
});

describe('isWordTypo', () => {
	it.each([
		// A letter missing, doubled, or swapped.
		['slep', 'sleep'],
		['sleeep', 'sleep'],
		['slepe', 'sleep'],
		// Letters left out on purpose.
		['slp', 'sleep'],
		['prvnt', 'prevent'],
		// One wrong letter in a long word.
		['notificetion', 'notification'],
	])('reads "%s" as "%s"', (typed, word) => {
		expect(isWordTypo(typed, word)).toBe(true);
	});

	it.each([
		['clone', 'close'],
		['leep', 'sleep'],
		['sp', 'sleep'],
		['slt', 'sleep'],
		['pnt', 'prevent'],
		['tab', 'tb'],
	])('does not read "%s" as "%s"', (typed, word) => {
		expect(isWordTypo(typed, word)).toBe(false);
	});
});
