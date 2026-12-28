/**
 * @file open-browser.test.ts
 * @description Tests for `maestro-cli open-browser` URL resolution.
 *
 * The CLI is the one caller allowed to open local files, so it owns turning a
 * path into a `file://` URL and refusing a file that does not exist before the
 * request crosses the WebSocket bridge.
 */

import { describe, it, expect, vi, beforeEach, afterAll, type MockInstance } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	resolveTargetSessionId: vi.fn(() => 'session-123'),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn(() => 'session-123'),
}));

import { openBrowser, resolveOpenBrowserTarget } from '../../../cli/commands/open-browser';
import { withMaestroClient } from '../../../cli/services/maestro-client';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-open-browser-'));
const htmlPath = path.join(tmpDir, 'My Report.html');
const mdPath = path.join(tmpDir, 'notes.md');
fs.writeFileSync(htmlPath, '<h1>hi</h1>');
fs.writeFileSync(mdPath, '# hi');

afterAll(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Assert `url` is the file:// URL for `filePath`. Compare by round trip, not
 * against `pathToFileURL(filePath).href`: Node and the app's
 * `localPathToFileUrl` percent-encode different characters (Node encodes `~`,
 * which Windows 8.3 temp paths such as `RUNNER~1` contain), and both spellings
 * name the same file.
 */
function expectFileUrlFor(url: unknown, filePath: string): void {
	expect(typeof url).toBe('string');
	expect(url as string).toMatch(/^file:\/\/\//);
	// The space in the file name is encoded, not sent raw.
	expect(url as string).toContain('/My%20Report.html');
	expect(fileURLToPath(url as string)).toBe(filePath);
}

describe('resolveOpenBrowserTarget', () => {
	it('keeps http(s) URLs and prepends https:// to scheme-less input', () => {
		expect(resolveOpenBrowserTarget('http://localhost:5173/x')).toEqual({
			ok: true,
			url: 'http://localhost:5173/x',
		});
		expect(resolveOpenBrowserTarget('example.com')).toEqual({
			ok: true,
			url: 'https://example.com/',
		});
	});

	it('turns an absolute path to an existing .html file into a file:// URL', () => {
		const result = resolveOpenBrowserTarget(htmlPath);
		expect(result).toEqual({ ok: true, url: expect.any(String) });
		expectFileUrlFor((result as { url: string }).url, htmlPath);
	});

	it('resolves a ./relative path against the CLI cwd', () => {
		const cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
		try {
			const result = resolveOpenBrowserTarget('./My Report.html');
			expect(result).toEqual({ ok: true, url: expect.any(String) });
			expectFileUrlFor((result as { url: string }).url, htmlPath);
		} finally {
			cwd.mockRestore();
		}
	});

	it('accepts a file:// URL to an existing file of any type', () => {
		const url = pathToFileURL(mdPath).href;
		expect(resolveOpenBrowserTarget(url)).toEqual({ ok: true, url });
	});

	it('refuses a missing file, by path or by URL', () => {
		const missing = path.join(tmpDir, 'gone.html');
		expect(resolveOpenBrowserTarget(missing)).toEqual({
			ok: false,
			error: `File not found: ${missing}`,
		});
		expect(resolveOpenBrowserTarget(pathToFileURL(missing).href)).toEqual({
			ok: false,
			error: `File not found: ${missing}`,
		});
	});

	it('refuses a directory', () => {
		expect(resolveOpenBrowserTarget(tmpDir)).toEqual({ ok: false, error: `Not a file: ${tmpDir}` });
	});

	it('refuses a bare path to a non-HTML file', () => {
		const result = resolveOpenBrowserTarget(mdPath);
		expect(result.ok).toBe(false);
		expect(!result.ok && result.error).toContain('Only .html/.htm files open as a path');
	});

	it('refuses a network file URL', () => {
		expect(resolveOpenBrowserTarget('file://server/share/a.html')).toEqual({
			ok: false,
			error: 'Network file URLs are not supported: file://server/share/a.html',
		});
	});

	it.each(['javascript://alert(1)', 'ftp://example.com/a'])('refuses %s', (url) => {
		const result = resolveOpenBrowserTarget(url);
		expect(result.ok).toBe(false);
		expect(!result.ok && result.error).toContain('Only http(s) and file:// URLs are supported');
	});

	it('refuses empty input', () => {
		expect(resolveOpenBrowserTarget('  ')).toEqual({ ok: false, error: 'URL cannot be empty' });
	});
});

describe('openBrowser', () => {
	let sent: Record<string, unknown> | undefined;
	let processExitSpy: MockInstance;
	let consoleErrorSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		sent = undefined;
		vi.spyOn(console, 'log').mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('process.exit');
		}) as never);
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sent = msg;
					return Promise.resolve({
						type: 'open_browser_tab_result',
						success: true,
						tabId: 'tab-1',
					});
				}),
			};
			return action(mockClient as never);
		});
	});

	it('sends a local HTML path as a background file:// tab', async () => {
		await openBrowser(htmlPath, { agent: 'Maestro', background: true });

		expect(sent).toEqual({
			type: 'open_browser_tab',
			sessionId: 'session-123',
			url: expect.any(String),
			background: true,
		});
		expectFileUrlFor(sent?.url, htmlPath);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('exits before contacting the app when the file is missing', async () => {
		const missing = path.join(tmpDir, 'gone.html');
		await expect(openBrowser(missing, { agent: 'Maestro', background: true })).rejects.toThrow(
			'process.exit'
		);

		expect(consoleErrorSpy).toHaveBeenCalledWith(`Error: File not found: ${missing}`);
		expect(withMaestroClient).not.toHaveBeenCalled();
	});
});
