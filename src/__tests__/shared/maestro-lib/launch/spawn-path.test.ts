import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pathUtils from '../../../../shared/pathUtils';
import * as shellPathModule from '../../../../shared/maestro-lib/launch/getShellPath';
import { buildSpawnPath } from '../../../../shared/maestro-lib/launch/spawn-path';

describe('buildSpawnPath (relative PATH entry stripping)', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('strips relative entries such as "." and "node_modules/.bin" from shellPath, expandedPath, and extraPaths', () => {
		const sep = path.delimiter;
		const absBin = path.resolve('/usr/local/bin');
		const absExtra = path.resolve('/opt/custom-tools/bin');
		const absExpanded = path.resolve('/usr/bin');

		vi.spyOn(shellPathModule, 'peekShellPath').mockReturnValue(
			['.', './bin', 'node_modules/.bin', absBin, '../evil'].join(sep)
		);
		vi.spyOn(pathUtils, 'buildExpandedPath').mockReturnValue(
			['', '.', 'relative/dir', absExpanded].join(sep)
		);

		const result = buildSpawnPath(['.', 'node_modules/.bin', absExtra]);
		const parts = result.split(sep);

		expect(parts).toContain(absExtra);
		expect(parts).toContain(absBin);
		expect(parts).toContain(absExpanded);
		expect(parts).not.toContain('.');
		expect(parts).not.toContain('./bin');
		expect(parts).not.toContain('node_modules/.bin');
		expect(parts).not.toContain('../evil');
		expect(parts).not.toContain('relative/dir');
		for (const entry of parts) {
			expect(path.isAbsolute(entry), `expected absolute PATH entry, got "${entry}"`).toBe(true);
		}
	});
});
