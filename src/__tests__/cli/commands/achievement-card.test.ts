/**
 * Tests for `maestro-cli achievement-card`.
 *
 * Pinned here: the verb asks the desktop to draw the card (it has no canvas),
 * `--output` writes the exact bytes the desktop drew with no dialog, `--copy`
 * asks the desktop to copy, and a failed draw exits 1 without writing a file.
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));

import { achievementCard } from '../../../cli/commands/achievement-card';
import { withMaestroClient } from '../../../cli/services/maestro-client';

const PNG_BYTES = Buffer.from('fake-card-png');
const DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;

let sent: Array<Record<string, unknown>>;
let reply: Record<string, unknown>;

describe('maestro-cli achievement-card', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' }, () => {
		sent = [];
		reply = {
			success: true,
			dataUrl: DATA_URL,
			fileName: 'maestro-achievement-level-8.png',
		};
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({
				sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>) => {
					sent.push(msg);
					return msg.action === 'copy' ? { ...reply, copied: true } : reply;
				}),
			} as never)
		);
	});

	it('writes the PNG the desktop drew for --output, without a dialog', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cli-card-'));
		const target = path.join(dir, 'nested', 'card.png');
		await achievementCard({ output: target, json: true });

		expect(sent).toEqual([{ type: 'achievement_card_command', action: 'render' }]);
		expect(fs.readFileSync(target)).toEqual(PNG_BYTES);
		expect(spies.getJsonOutput()).toEqual({
			success: true,
			fileName: 'maestro-achievement-level-8.png',
			copied: false,
			output: target,
		});
	});

	it('asks the desktop to copy for --copy, and still writes --output from the same draw', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cli-card-'));
		const target = path.join(dir, 'card.png');
		await achievementCard({ copy: true, output: target });

		expect(sent).toEqual([{ type: 'achievement_card_command', action: 'copy' }]);
		expect(fs.readFileSync(target)).toEqual(PNG_BYTES);
		expect(spies.getLogOutput()).toContain('Copied the achievement card to the clipboard');
		expect(spies.getLogOutput()).toContain(`Saved: ${target}`);
	});

	it('refuses to run with neither --output nor --copy', async () => {
		await expect(achievementCard({ json: true })).rejects.toThrow('process.exit');
		expect(sent).toEqual([]);
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('exits 1 and writes nothing when the desktop could not draw the card', async () => {
		reply = { success: false, error: 'The clipboard rejected the share image' };
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cli-card-'));
		const target = path.join(dir, 'card.png');

		await expect(achievementCard({ output: target, json: true })).rejects.toThrow('process.exit');
		expect(spies.getJsonOutput()).toEqual({
			success: false,
			error: 'The clipboard rejected the share image',
		});
		expect(fs.existsSync(target)).toBe(false);
	});
});
