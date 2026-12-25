import { describe, expect, it } from 'vitest';
import { historyTitles } from '../../../../renderer/components/PianolaDashboard/MemorySetup';
import type { MemoryRoot } from '../../../../shared/pianola/memory';

const root = (path: string): MemoryRoot => ({ provider: 'omp', path }) as MemoryRoot;

describe('historyTitles', () => {
	it('tells histories of one CLI apart by project', () => {
		const roots = [
			root('C:\\omp\\sessions\\--C--Users-me-live-projects-docs'),
			root('C:\\omp\\sessions\\--C--Users-me-live-projects-parser'),
			root('C:\\work\\live-account'),
			root('/home/me/.omp/agent/sessions'),
		];
		const titles = historyTitles(roots, () => []);
		expect(titles.slice(0, 3)).toEqual(['docs', 'parser', 'live-account']);
		// A folder every install has says nothing, so the CLI names it.
		expect(titles[3]).not.toBe('sessions');
	});

	it('uses the project a history was really written in when there is one', () => {
		expect(historyTitles([root('/x/sessions')], () => ['/repos/checkout'])).toEqual(['checkout']);
	});
});
