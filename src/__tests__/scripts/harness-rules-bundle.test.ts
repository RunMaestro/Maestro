/**
 * The Harness Rules publisher runs main-process code in plain Node. A static
 * `electron` import anywhere below it stops every command before it starts.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';

it('loads outside Electron', () => {
	const script = path.resolve(__dirname, '../../../scripts/harness-rules/run.mjs');
	const { stdout, stderr } = spawnSync(process.execPath, [script], { encoding: 'utf8' });
	expect(`${stdout}${stderr}`).toMatch(/usage/i);
});
