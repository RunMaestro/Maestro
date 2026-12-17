/** About's version plate: what is copied, and what is copied when the app cannot be asked. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	safeClipboardWrite: vi.fn(),
	flashCopiedToClipboard: vi.fn(),
}));
vi.mock('../../../renderer/utils/clipboard', () => ({
	safeClipboardWrite: mocks.safeClipboardWrite,
}));
vi.mock('../../../renderer/utils/flashCopiedToClipboard', () => ({
	flashCopiedToClipboard: mocks.flashCopiedToClipboard,
}));

import { copyAppDiagnostics } from '../../../renderer/services/copyDiagnostics';

const BUILT_WITH = { version: '1.2.3', commitHash: 'abc123' };

describe('copyAppDiagnostics', () => {
	beforeEach(() => {
		mocks.safeClipboardWrite.mockReset().mockResolvedValue(true);
		mocks.flashCopiedToClipboard.mockReset();
		vi.mocked(window.maestro.app.getDiagnostics).mockReset().mockResolvedValue({
			version: '1.2.3',
			commitHash: 'abc123',
			platform: 'darwin',
			arch: 'arm64',
			osVersion: '15.2',
			electron: '39.1.0',
		});
	});

	it('copies the version, commit, OS and architecture the app reports', async () => {
		expect(await copyAppDiagnostics(BUILT_WITH)).toBe(true);

		const text = 'Maestro 1.2.3 (abc123)\nmacOS 15.2 (darwin arm64)\nElectron 39.1.0';
		expect(mocks.safeClipboardWrite).toHaveBeenCalledWith(text);
		expect(mocks.flashCopiedToClipboard).toHaveBeenCalledWith(text);
	});

	it('copies what the client was built with when the app cannot be asked', async () => {
		vi.mocked(window.maestro.app.getDiagnostics).mockRejectedValue(new Error('no such channel'));

		expect(await copyAppDiagnostics(BUILT_WITH)).toBe(true);
		expect(mocks.safeClipboardWrite).toHaveBeenCalledWith('Maestro 1.2.3 (abc123)');
	});

	it('does not claim a copy the clipboard refused', async () => {
		mocks.safeClipboardWrite.mockResolvedValue(false);

		expect(await copyAppDiagnostics(BUILT_WITH)).toBe(false);
		expect(mocks.flashCopiedToClipboard).not.toHaveBeenCalled();
	});
});
