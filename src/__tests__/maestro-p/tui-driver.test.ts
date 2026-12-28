/**
 * @file tui-driver.test.ts
 * @description Tests for src/maestro-p/tui-driver.ts - the slim PTY driver
 * that surfaces 'ready' / 'limit-hit' / 'line' / 'exit' events to maestro-p's
 * run and status flows.
 *
 * node-pty is mocked so tests can synchronously feed data through the
 * captured onData listener and trigger exit through the captured onExit
 * listener, without spawning a real PTY.
 */

import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mocks ──────────────────────────────────────────────────────────────────

type DataListener = (data: string) => void;
type ExitListener = (event: { exitCode: number; signal?: number }) => void;

const dataListeners: DataListener[] = [];
const exitListeners: ExitListener[] = [];

const mockPtyProcess = {
	pid: 12345,
	onData: vi.fn((listener: DataListener) => {
		dataListeners.push(listener);
		return {
			dispose: vi.fn(() => {
				const i = dataListeners.indexOf(listener);
				if (i >= 0) dataListeners.splice(i, 1);
			}),
		};
	}),
	onExit: vi.fn((listener: ExitListener) => {
		exitListeners.push(listener);
		return {
			dispose: vi.fn(() => {
				const i = exitListeners.indexOf(listener);
				if (i >= 0) exitListeners.splice(i, 1);
			}),
		};
	}),
	write: vi.fn(),
	kill: vi.fn(),
	resize: vi.fn(),
};

type SpawnOptions = {
	name: string;
	cwd: string;
	cols: number;
	rows: number;
	env: Record<string, string>;
};

const mockSpawn = vi.fn((_file: string, _args: string[], _options: SpawnOptions) => mockPtyProcess);

vi.mock('node-pty', () => ({
	spawn: (file: string, args: string[], options: SpawnOptions) => mockSpawn(file, args, options),
}));

// Pin the platform to POSIX. The kill assertions below name a literal signal,
// and killPty deliberately drops the signal on Windows - without this the
// quit()/kill() expectations would pass locally and fail only on the Windows
// CI leg. The Windows half of that contract is covered in
// tui-driver.ptyKill.test.ts.
vi.mock('../../shared/platformDetection', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../shared/platformDetection')>()),
	isWindows: () => false,
}));

// ── Imports (after mocks) ──────────────────────────────────────────────────

import {
	ADD_DIR_SETTLE_MS,
	PERMISSION_CHECK_SETTLE_MS,
	PERMISSION_REFUSAL_STEP_MS,
	type PermissionPromptAnswer,
	type PermissionPromptView,
	chunkPromptForPty,
	INJECT_ECHO_SETTLE_MS,
	CLAUDE_PASTE_THRESHOLD_CHARS,
	composerCommandWord,
	escapeComposerModeKey,
	expandPromptTabs,
	opensEmojiPicker,
	screenShowsEmojiPicker,
	submitKeystrokes,
	PICKER_ESCAPE_GAP_MS,
	PICKER_ESCAPE_SETTLE_MS,
	normalizeInjectedText,
	MACOS_PTY_INPUT_QUEUE_BYTES,
	PROMPT_CHUNK_DRAIN_TIMEOUT_MS,
	PROMPT_CHUNK_INTERVAL_MS,
	PROMPT_CHUNK_MAX_BYTES,
	PROMPT_MAX_UNDRAINED_CHUNKS,
	PROMPT_STALL_DRAIN_TIMEOUT_MS,
	PROMPT_SETTLE_MAX_MS,
	PROMPT_SETTLE_QUIET_MS,
	PROMPT_TAB_SPACES,
	QUIT_GRACE_MS,
	QUIT_TERM_GRACE_MS,
	READY_CHECK_MAX_WAIT_MS,
	READY_CHECK_QUIET_MS,
	READY_TIMEOUT_MS,
	selectedRefusalOption,
	SEND_ENTER_DELAY_MS,
	SLASH_RETRY_QUIET_MS,
	SUBMIT_ENTER_RETRIES,
	SUBMIT_ENTER_RETRY_INTERVAL_MS,
	TRUST_CONFIRM_QUIET_MS,
	TRUST_MAX_DOWNS,
	TRUST_REPAINT_WAIT_MS,
	TuiDriver,
	UNKNOWN_DIALOG_WAIT_MS,
} from '../../maestro-p/tui-driver';
import {
	BUILT_IN_HARNESS_RULES,
	mergeHarnessRules,
	parseHarnessRule,
	type HarnessDialogRule,
	type HarnessRuleWire,
} from '../../shared/harness-rules';

// claude 2.1.339's workspace-trust dialog as the PTY delivered it (a folder it
// had not seen, "No, exit" highlighted). Only the folder path is renamed.
const CLAUDE_2_1_339_TRUST_DIALOG =
	'\x1b7\x1b[r\x1b8\x1b[?25h\x1b[?25l\x1b[?2004h\x1b[?2031h\x1b[?1004h\r\r\n' +
	'\x1b[38;5;220m────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\x1b[39m\r\r\n' +
	'\x1b[2G\x1b[38;5;220m\x1b[1mAccessing\x1b[12Gworkspace:\x1b[22m\x1b[39m\r\r\n' +
	'\r\r\n' +
	'\x1b[2G\x1b[1m/Users/Shared/project\x1b[22m\r\r\n' +
	'\r\r\n' +
	'\x1b[2GQuick\x1b[8Gsafety\x1b[15Gcheck:\x1b[22GIs\x1b[25Gthis\x1b[30Ga\x1b[32Gproject\x1b[40Gyou\x1b[44Gcreated\x1b[52Gor\x1b[55Gone\x1b[59Gyou\x1b[63Gtrust?\x1b[70G(Like\x1b[76Gyour\x1b[81Gown\x1b[85Gcode,\x1b[91Ga\x1b[93Gwell-known\x1b[104Gopen\x1b[109Gsource\r\r\n' +
	"\x1b[2Gproject,\x1b[11Gor\x1b[14Gwork\x1b[19Gfrom\x1b[24Gyour\x1b[29Gteam).\x1b[36GIf\x1b[39Gnot,\x1b[44Gtake\x1b[49Ga\x1b[51Gmoment\x1b[58Gto\x1b[61Greview\x1b[68Gwhat's\x1b[75Gin\x1b[78Gthis\x1b[83Gfolder\x1b[90Gfirst.\r\r\n" +
	'\r\r\n' +
	"\x1b[2GClaude\x1b[9GCode'll\x1b[17Gbe\x1b[20Gable\x1b[25Gto\x1b[28Gread,\x1b[34Gedit,\x1b[40Gand\x1b[44Gexecute\x1b[52Gfiles\x1b[58Ghere.\r\r\n" +
	'\r\r\n' +
	'\x1b[2G\x1b]8;id=zaxmda;https://code.claude.com/docs/en/security\x07\x1b[38;5;246mSecurity guide\x1b[39m\x1b]8;;\x07\r\r\n' +
	'\r\r\n' +
	'\x1b[2G\x1b[38;5;153m❯\x1b[4GNo,\x1b[8Gexit\x1b[39m\r\r\n' +
	'\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\r\n' +
	'\r\r\n' +
	'\x1b[2G\x1b[38;5;246mEnter\x1b[8Gto\x1b[11Gconfirm\x1b[19G·\x1b[21GEsc\x1b[25Gto\x1b[28Gcancel\x1b[39m\r\r\n' +
	'\x1b[1C\x1b[4A\x1b[>0q\x1b[?u\x1b]7501;?\x07\x1b[c';

// ── Helpers ────────────────────────────────────────────────────────────────

function feed(data: string): void {
	for (const listener of [...dataListeners]) listener(data);
}

function triggerExit(exitCode: number): void {
	for (const listener of [...exitListeners]) listener({ exitCode });
}

async function makeDriver(): Promise<TuiDriver> {
	const driver = new TuiDriver({
		binPath: 'claude',
		args: ['--cwd', '/tmp'],
		cwd: '/tmp',
		env: { HOME: '/home/test' },
	});
	await driver.start();
	return driver;
}

function writes(): unknown[] {
	return mockPtyProcess.write.mock.calls.map((call) => call[0]);
}

function onEvent(driver: TuiDriver, event: string) {
	const handler = vi.fn();
	driver.on(event as never, handler);
	return handler;
}

function useFakeTimersLifecycle(): void {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});
}

// ── Tests ──────────────────────────────────────────────────────────────────

// claude (Ink) repaints a frame by moving the cursor up to its top and erasing
// each row before drawing it, so a repaint never leaves the old row's tail. A
// fixture that overwrites a row with a bare `\r` leaves that tail behind
// ("❯ Change loginCode"), which no real screen shows.
function inkFrame(rows: string[]): string {
	return `${rows.map((row) => `\x1b[2K${row}`).join('\r\n')}\r\n`;
}
function inkRepaint(rowsUp: number, rows: string[]): string {
	return `\x1b[${rowsUp}A\r${inkFrame(rows)}`;
}

// The input editor box as claude draws it: full-width rules around the prompt.
// `ready` waits for this box, and every Enter needs it on screen
// (steering-screen.ts reads a rule only at 40+ cells, so a short rule is not an
// editor).
const EDITOR_RULE = '─'.repeat(80);
const EDITOR = `\r\n${EDITOR_RULE}\r\n❯ \r\n${EDITOR_RULE}\r\n`;

/** Draw the input editor and let the `ready` check run (fake timers). */
function feedEditor(): void {
	feed(EDITOR);
	vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
}

// A dialog no rule knows, whose default is destructive: an Enter confirms it.
const UNKNOWN_DIALOG = [
	'  A dialog no rule knows',
	'',
	'  ❯ 1. Replace the conversation (recommended)',
	'    2. Keep it',
	'',
	'  enter to confirm · esc to cancel',
];
const UNKNOWN_DIALOG_OVER_EDITOR = inkRepaint(3, UNKNOWN_DIALOG);
const EDITOR_OVER_UNKNOWN_DIALOG = `\x1b[${UNKNOWN_DIALOG.length}A\r\x1b[J${inkFrame([EDITOR_RULE, '❯ ', EDITOR_RULE])}`;

// claude 2.1.351's LSP plugin recommendation as it draws it, heading to options.
const LSP_DIALOG_ROWS = [
	'  LSP plugin recommendation',
	'',
	'  LSP provides code intelligence like go-to-definition and error checking',
	'',
	'  Plugin: typescript-lsp',
	'  Marketplace: claude-plugins-official',
	'  Triggered by: .mjs files',
	'  Description: TypeScript/JavaScript language server for enhanced code intelligence',
	'',
	'  Plugins can run code on your computer, with access to your files and shell.',
	'  Install this LSP plugin?',
	'  ❯ 1. Not now',
	'    2. Yes, install',
	'    3. Never for this plugin',
	'    4. Disable all LSP recommendations',
];

describe('TuiDriver', () => {
	beforeEach(() => {
		// End the drivers the last test left alive before dropping their listeners:
		// on real timers their blind ready taps would go on writing into later tests'
		// counts on the shared mock PTY.
		triggerExit(0);
		dataListeners.length = 0;
		exitListeners.length = 0;
		mockSpawn.mockClear();
		mockPtyProcess.onData.mockClear();
		mockPtyProcess.onExit.mockClear();
		mockPtyProcess.write.mockClear();
		mockPtyProcess.kill.mockClear();
		mockPtyProcess.resize.mockClear();
	});

	describe('start()', () => {
		it('spawns node-pty with xterm-256color, the provided cwd, and default 200x50 dimensions', async () => {
			await makeDriver();
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			const [file, args, options] = mockSpawn.mock.calls[0] as unknown as [
				string,
				string[],
				{ name: string; cwd: string; cols: number; rows: number; env: Record<string, string> },
			];
			expect(file).toBe('claude');
			expect(args).toEqual(['--cwd', '/tmp']);
			expect(options.name).toBe('xterm-256color');
			expect(options.cwd).toBe('/tmp');
			expect(options.cols).toBe(200);
			expect(options.rows).toBe(50);
			expect(options.env.TERM).toBe('xterm-256color');
			expect(options.env.HOME).toBe('/home/test');
		});

		it('honors cols/rows overrides from constructor options', async () => {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: [],
				cwd: '/tmp',
				env: {},
				cols: 120,
				rows: 40,
			});
			await driver.start();
			const options = mockSpawn.mock.calls[0][2] as { cols: number; rows: number };
			expect(options.cols).toBe(120);
			expect(options.rows).toBe(40);
		});

		it('rejects a second start() call', async () => {
			const driver = await makeDriver();
			await expect(driver.start()).rejects.toThrow(/start\(\) called twice/);
		});
	});

	describe("'line' event (a)", () => {
		it('emits ANSI-stripped completed lines, one per newline', async () => {
			const driver = await makeDriver();
			const lines: string[] = [];
			driver.on('line', (line: unknown) => lines.push(line as string));
			feed('\x1b[31mhello\x1b[0m\nworld\n');
			expect(lines).toEqual(['hello', 'world']);
		});

		it('buffers partial lines across multiple data chunks', async () => {
			const driver = await makeDriver();
			const lines: string[] = [];
			driver.on('line', (line: unknown) => lines.push(line as string));
			feed('hel');
			feed('lo\nwor');
			feed('ld\n');
			expect(lines).toEqual(['hello', 'world']);
		});

		it('does not emit a trailing line until newline arrives', async () => {
			const driver = await makeDriver();
			const lines: string[] = [];
			driver.on('line', (line: unknown) => lines.push(line as string));
			feed('no-newline');
			expect(lines).toEqual([]);
		});

		it('flushes the trailing partial line as a final line on exit', async () => {
			const driver = await makeDriver();
			const lines: string[] = [];
			driver.on('line', (line: unknown) => lines.push(line as string));
			feed('lonely tail');
			triggerExit(0);
			expect(lines).toEqual(['lonely tail']);
		});
	});

	describe("'ready' event (b, d)", () => {
		useFakeTimersLifecycle();

		it('fires exactly once when the input editor paints, even on subsequent redraws', async () => {
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');
			feed('starting up\r\n');
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS);
			expect(readyHandler).not.toHaveBeenCalled();
			feedEditor();
			expect(readyHandler).toHaveBeenCalledTimes(1);
			feedEditor();
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('matches the alternate `›` indicator', async () => {
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');
			feed(EDITOR.replace('❯', '›'));
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('reads an editor split across chunks, even inside an escape sequence', async () => {
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');
			feed(`${EDITOR_RULE}\r\n\x1b[38;5;1`);
			feed('53m❯\x1b[39m');
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS);
			expect(readyHandler).not.toHaveBeenCalled();
			feed(` \r\n${EDITOR_RULE}\r\n`);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('never fires on a `❯` outside the editor box, on a fresh run too', async () => {
			// A fresh run used to take any `❯ ` as the prompt, a dialog's selector
			// included, and the submit Enter then confirmed that dialog.
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');
			feed('❯ \r\n');
			feed(inkFrame(UNKNOWN_DIALOG));
			vi.advanceTimersByTime(READY_TIMEOUT_MS);
			expect(readyHandler).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});
	});

	describe("'trust-accepted' event (b')", () => {
		// Maestro always answers a directory-trust question "Yes". Where claude
		// already highlights "Yes" the driver confirms it once the selection holds.
		// The dialog is answered only once a settled screen shows it whole.
		const ANSWER_MS = ADD_DIR_SETTLE_MS + TRUST_CONFIRM_QUIET_MS;

		useFakeTimersLifecycle();

		it('confirms "Yes" and emits trust-accepted when the trust prompt arrives', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			// Claude TUI v2.1.143+ trust prompt with the spacing collapsed, as some
			// paints arrive: `❯1.Yes,Itrustthisfolder` with no space.
			feed(
				'Accessingworkspace:\n\nQuicksafetycheck:Isthisaprojectyoucreatedoroneyoutrust?\n\n❯1.Yes,Itrustthisfolder\n2.No,exit\n'
			);
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
			vi.advanceTimersByTime(ANSWER_MS);
			expect(trustHandler).toHaveBeenCalledTimes(1);
			expect(mockPtyProcess.write).toHaveBeenCalledWith('\r');
		});

		it('matches the trust prompt with the raw (un-collapsed) wording', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			feed('Quick safety check: Is this a project you created or one you trust?\n');
			feed('❯ 1. Yes, I trust this folder\n  2. No, exit\n');
			vi.advanceTimersByTime(ANSWER_MS);
			expect(trustHandler).toHaveBeenCalledTimes(1);
			expect(mockPtyProcess.write).toHaveBeenCalledWith('\r');
		});

		it('waits for the selector to paint before answering', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			// The dialog text can land a chunk ahead of the `❯` line; an Enter sent
			// now would confirm whichever option the selector turns out to be on.
			feed('Quick safety check: Is this a project you created or one you trust?\n');
			feed('  1. Yes, I trust this folder\n');
			vi.advanceTimersByTime(ANSWER_MS);
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
			feed('❯ 1. Yes, I trust this folder\n  2. No, exit\n');
			vi.advanceTimersByTime(ANSWER_MS);
			expect(trustHandler).toHaveBeenCalledTimes(1);
			expect(mockPtyProcess.write).toHaveBeenCalledWith('\r');
		});

		it('fires at most once even if the trust line redraws', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			feed('Quicksafetycheck:\n❯1.Yes,Itrustthisfolder\n');
			feed('❯1.Yes,Itrustthisfolder\n');
			vi.advanceTimersByTime(ANSWER_MS);
			expect(trustHandler).toHaveBeenCalledTimes(1);
			// Only one Enter written, even with the redraw.
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
		});

		it('does NOT fire on unrelated lines that mention "trust" in passing', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			feed('Building trust between modules...\n');
			feed('I trust the linter to catch this.\n');
			vi.advanceTimersByTime(ANSWER_MS);
			expect(trustHandler).not.toHaveBeenCalled();
		});

		it('lets the ready handshake through once the trust prompt is answered', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			const readyHandler = onEvent(driver, 'ready');
			feed('Quicksafetycheck:\n❯1.Yes,Itrustthisfolder\n');
			vi.advanceTimersByTime(ANSWER_MS);
			expect(trustHandler).toHaveBeenCalledTimes(1);
			// The dialog's own `❯` did not count as the input prompt.
			expect(readyHandler).not.toHaveBeenCalled();
			feedEditor();
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});
	});

	describe("'bypass-accepted' event (--dangerously-skip-permissions gate)", () => {
		useFakeTimersLifecycle();

		it('selects "Yes, I accept" (Down then Enter) instead of the "No, exit" default', async () => {
			const driver = await makeDriver();
			const bypassHandler = onEvent(driver, 'bypass-accepted');
			// ANSI-stripped bypass dialog. Default highlight is `❯ 1. No, exit`.
			feed('WARNING:ClaudeCoderunninginBypassPermissionsmode\n\n❯1.No,exit\n2.Yes,Iaccept\n');
			// Down arrow goes out immediately to move off the "No, exit" default.
			expect(mockPtyProcess.write).toHaveBeenCalledWith('\x1b[B');
			expect(bypassHandler).toHaveBeenCalledTimes(1);
			// The confirming Enter is split from the Down keystroke by SEND_ENTER_DELAY_MS.
			expect(mockPtyProcess.write).not.toHaveBeenCalledWith('\r');
			vi.advanceTimersByTime(SEND_ENTER_DELAY_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledWith('\r');
		});

		it("does NOT prematurely fire ready on the dialog's own ❯ selector glyph", async () => {
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');
			feed('Bypass Permissions mode\n❯ 1. No, exit\n2. Yes, I accept\n');
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS);
			expect(readyHandler).not.toHaveBeenCalled();
			// Real editor prompt re-paints after acceptance -> ready fires now.
			feedEditor();
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('fires at most once even if the dialog redraws', async () => {
			const driver = await makeDriver();
			const bypassHandler = onEvent(driver, 'bypass-accepted');
			feed('❯1.No,exit\n2.Yes,Iaccept\n');
			feed('❯1.No,exit\n2.Yes,Iaccept\n');
			expect(bypassHandler).toHaveBeenCalledTimes(1);
			// Exactly one Down written despite the redraw.
			expect(mockPtyProcess.write.mock.calls.filter((c) => c[0] === '\x1b[B')).toHaveLength(1);
		});

		it('does NOT fire on unrelated lines mentioning permissions in passing', async () => {
			const driver = await makeDriver();
			const bypassHandler = onEvent(driver, 'bypass-accepted');
			feed('Checking file permissions...\n');
			feed('Accepted the changes.\n');
			expect(bypassHandler).not.toHaveBeenCalled();
		});

		it('leaves another dialog alone when it only shares the "Yes, I accept" option', async () => {
			// Down then Enter would confirm whatever that dialog lists second.
			const driver = await makeDriver();
			const bypassHandler = onEvent(driver, 'bypass-accepted');
			feed(
				inkFrame([
					'New terms for this account',
					'',
					'❯ 1. Yes, I accept',
					'  2. Delete my data',
					'',
					'Enter to confirm · Esc to cancel',
				])
			);
			vi.advanceTimersByTime(READY_TIMEOUT_MS);
			expect(bypassHandler).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});

		it('ignores the gate quoted in a reply once the editor has been seen', async () => {
			const driver = await makeDriver();
			const bypassHandler = onEvent(driver, 'bypass-accepted');
			feedEditor();
			feed(
				inkFrame(['Bypass Permissions mode', '', '❯ 1. No, exit', '  2. Yes, I accept', '', ''])
			);
			vi.advanceTimersByTime(READY_TIMEOUT_MS);
			expect(bypassHandler).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});
	});

	describe('trust prompt defaulting to "No, exit" (home and temp dirs)', () => {
		// claude 2.1.26x defaults the trust prompt to "No, exit" in the home and
		// temp dirs and re-renders it shortly after painting, snapping a sent Down
		// back to "No". Maestro answers "Yes" there too, with no opt-in.
		const PROMPT_ON_NO =
			'Quicksafetycheck:Isthisaprojectyoucreatedoroneyoutrust?\n❯No,exit\nYes,Itrustthisfolder\n';
		const REPAINT_ON_YES = 'No, exit\r❯Yes, I trust this folder\r\n';
		const REPAINT_ON_NO = '❯No, exit\r Yes, I trust this folder\r\n';

		useFakeTimersLifecycle();

		it('moves off "No, exit" and confirms "Yes" once the selection holds', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');

			feed(PROMPT_ON_NO);
			expect(writes()).toEqual([]);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);

			feed(REPAINT_ON_YES);
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS - 1);
			expect(writes()).toEqual(['\x1b[B']);
			vi.advanceTimersByTime(1);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(trustHandler).toHaveBeenCalledTimes(1);
		});

		it('selects "Yes" again when a re-render snaps the selector back to "No"', async () => {
			// The same dialog as real rows: its heading, then the two options read
			// off the fixtures above, repainted whole the way claude does it.
			const heading = PROMPT_ON_NO.split('\r')[0];
			const [noRow, yesRow] = REPAINT_ON_NO.replace(/\r\n$/, '')
				.split('\r')
				.map((row) => row.replace(/^[❯ ]/, '').trim());
			const frame = (onYes: boolean) => [
				heading,
				'',
				onYes ? `  ${noRow}` : `❯ ${noRow}`,
				onYes ? `❯ ${yesRow}` : `  ${yesRow}`,
				'',
				'Enter to confirm · Esc to exit',
			];
			const rows = frame(false).length;
			await makeDriver();
			feed(inkFrame(frame(false)));
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			feed(inkRepaint(rows, frame(true)));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS - 100);

			feed(inkRepaint(rows, frame(false)));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			// The pending Enter was cancelled: it would have confirmed "No".
			expect(writes()).toEqual(['\x1b[B', '\x1b[B']);

			feed(inkRepaint(rows, frame(true)));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r']);
		});

		it('never presses Enter while the selector stays on "No"', async () => {
			await makeDriver();
			feed(PROMPT_ON_NO);
			// No repaint ever arrives: Downs retry up to the cap, and nothing confirms.
			vi.advanceTimersByTime(
				ADD_DIR_SETTLE_MS + TRUST_REPAINT_WAIT_MS * (TRUST_MAX_DOWNS + 1) + READY_TIMEOUT_MS
			);
			expect(writes()).not.toContain('\r');
			expect(writes().filter((key) => key === '\x1b[B')).toHaveLength(TRUST_MAX_DOWNS);
		});

		it("does not fire ready on the dialog's own ❯ selector", async () => {
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');

			feed('Quick safety check:\n❯ No, exit\nYes, I trust this folder\n');
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			feed('No, exit\r❯ Yes, I trust this folder\r\n');
			expect(readyHandler).not.toHaveBeenCalled();

			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			feedEditor();
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('answers "Yes" with "Yes" listed first and "No, exit" highlighted', async () => {
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			feed(
				'Quicksafetycheck:Isthisaprojectyoucreatedoroneyoutrust?\n1.Yes,Itrustthisfolder\n❯2.No,exit\n'
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			// "Yes" is drawn above the selector: Up heads toward it (a Down only
			// reaches it where claude wraps the list).
			expect(writes()).toEqual(['\x1b[A']);
			feed('❯ 1. Yes, I trust this folder\r\n  2. No, exit\r\n');
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[A', '\r']);
			expect(trustHandler).toHaveBeenCalledTimes(1);
		});

		// claude 2.1.353 calls the folder a repository when it is inside a git
		// checkout; Maestro's desktop path failed every turn there as
		// startup_dialog_blocked (2026-12-20).
		it.each(['folder', 'repository'])(
			'answers the dialog under the one-line question claude 2.1.353 heads it with (%s)',
			async (noun) => {
				// The dialog rows of a 2.1.353 canary screen: a new heading, the same
				// two options, "No, exit" highlighted.
				const driver = await makeDriver();
				const trustHandler = onEvent(driver, 'trust-accepted');
				const frame = (onYes: boolean) => [
					` Trust this ${noun}?`,
					'',
					' /private/tmp/harness-rules-canary',
					'',
					' Files here can run code without asking.',
					'',
					onYes ? '   No, exit' : ' ❯ No, exit',
					onYes ? ` ❯ Yes, I trust this ${noun}` : `   Yes, I trust this ${noun}`,
					'',
					' enter to confirm · esc to cancel',
				];
				const rows = frame(false).length;
				feed(inkFrame(frame(false)));
				vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
				expect(writes()).toEqual(['\x1b[B']);

				feed(inkRepaint(rows, frame(true)));
				vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
				expect(writes()).toEqual(['\x1b[B', '\r']);
				expect(trustHandler).toHaveBeenCalledTimes(1);
			}
		);

		it('answers the dialog exactly as claude 2.1.339 paints it', async () => {
			// A raw capture: words placed by cursor moves, the cursor parked on the
			// selector row afterward.
			const driver = await makeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			feed(CLAUDE_2_1_339_TRUST_DIALOG);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			// claude repaints the two option rows from the selector row down.
			feed(
				'\r\x1b[2G \x1b[4GNo,\x1b[8Gexit\r\n\x1b[2G❯\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\n\x1b[1A'
			);
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(trustHandler).toHaveBeenCalledTimes(1);
		});
	});

	describe('trust prompt wording quoted by a resumed conversation', () => {
		// 2026-12-08: a tab whose conversation discussed auto-clicking "Yes, I
		// trust this folder" failed every turn as ready_timeout. --resume repaints
		// the conversation on the startup screen before the input editor, and the
		// driver read the quote as the dialog and waited for its selector forever.

		useFakeTimersLifecycle();

		async function makeResumeDriver(): Promise<TuiDriver> {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: ['--resume', 'abc'],
				cwd: '/work',
				env: {},
			});
			await driver.start();
			return driver;
		}

		it('starts a conversation that quotes the options in prose', async () => {
			const driver = await makeResumeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			const readyHandler = onEvent(driver, 'ready');
			const readyTimeout = onEvent(driver, 'ready-timeout');

			feed(
				'⏺ The dialog defaults to the first option, so we auto-click "Yes, I trust this folder":\r\n' +
					'  ❯ 1. No, exit\r\n' +
					'    2. Yes, I trust this folder\r\n'
			);
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(readyTimeout).not.toHaveBeenCalled();
			expect(trustHandler).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});

		it('starts a conversation that quotes the whole dialog, editor in a later chunk', async () => {
			const driver = await makeResumeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			const readyHandler = onEvent(driver, 'ready');

			feed(
				'Quick safety check: Is this a project you created or one you trust?\r\n\r\n❯ No, exit\r\n  Yes, I trust this folder\r\n'
			);
			// The editor lands inside the settle window, so the quote is never answered.
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS - 50);
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(trustHandler).not.toHaveBeenCalled();
			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toEqual([]);
		});

		it('drops a selection whose dialog the editor proves was a quote', async () => {
			// The quote held still past the settle window, so a selection began.
			// Once the editor paints under it, the selection must not hold `ready`.
			const driver = await makeResumeDriver();
			const trustHandler = onEvent(driver, 'trust-accepted');
			const readyHandler = onEvent(driver, 'ready');
			const readyTimeout = onEvent(driver, 'ready-timeout');

			feed(
				'Quick safety check: Is this a project you created or one you trust?\r\n\r\n❯ No, exit\r\n  Yes, I trust this folder\r\n'
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);

			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(readyTimeout).not.toHaveBeenCalled();
			expect(trustHandler).not.toHaveBeenCalled();
			expect(writes()).not.toContain('\r');
		});
	});

	describe('selectedRefusalOption()', () => {
		it('names a highlighted option that quits or refuses', () => {
			expect(selectedRefusalOption(' Some new gate?\n ❯ No, exit\n   Yes, continue')).toBe(
				'No, exit'
			);
			expect(selectedRefusalOption(' ❯ 1. Cancel\n   2. Proceed')).toBe('Cancel');
			expect(selectedRefusalOption(' ❯ Exit')).toBe('Exit');
		});

		it('is null when the selector sits on a forward option', () => {
			expect(selectedRefusalOption('   No, exit\n ❯ Yes, add it')).toBeNull();
			expect(selectedRefusalOption(' ❯ 1. Yes, I trust this folder\n   2. No, exit')).toBeNull();
		});

		it('reads only the newest selector row', () => {
			expect(selectedRefusalOption(' ❯ No, exit\n\n ❯ Try "edit <filepath>"')).toBeNull();
		});

		it('is null with no selector on screen', () => {
			expect(selectedRefusalOption('Loading MCP servers...')).toBeNull();
		});

		it('does not read a word that only starts like a refusal', () => {
			expect(selectedRefusalOption(' ❯ Notes and next steps')).toBeNull();
		});
	});

	describe("'startup-dialog-blocked' event (an unknown dialog that defaults to quitting)", () => {
		useFakeTimersLifecycle();

		it('leaves a dialog whose selector lost its space to ready-timeout, unanswered', async () => {
			// ANSI-stripped paints often lose the space after `❯`, so READY_REGEX never
			// matches and no ready check reads the dialog.
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');
			const readyTimeout = onEvent(driver, 'ready-timeout');

			feed('A gate claude added in a future release\r\n\r\n❯No, exit\r\n  Yes, go on\r\n');
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(readyTimeout).toHaveBeenCalledTimes(1);
			expect(readyHandler).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});

		it("does not read the dialog's own `❯ ` as the input prompt", async () => {
			const driver = await makeDriver();
			const blocked = onEvent(driver, 'startup-dialog-blocked');
			const readyHandler = onEvent(driver, 'ready');

			feed(
				'A gate claude added in a future release\r\n\r\n❯ No, exit\r\n  Yes, go on\r\n\r\nEnter to confirm · Esc to cancel\r\n'
			);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);

			expect(blocked).toHaveBeenCalledWith('No, exit');
			expect(readyHandler).not.toHaveBeenCalled();
		});

		it('reads an old "❯ No, ..." line as neither a dialog nor the input prompt', async () => {
			// A resumed conversation can show a past message starting with "No".
			const driver = await makeDriver();
			const blocked = onEvent(driver, 'startup-dialog-blocked');
			const readyHandler = onEvent(driver, 'ready');

			feed('❯ No, use the other branch\r\n');
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS);
			expect(blocked).not.toHaveBeenCalled();
			expect(readyHandler).not.toHaveBeenCalled();

			feedEditor();
			expect(blocked).not.toHaveBeenCalled();
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});
	});

	describe('add-dir prompt (claude 2.1.326+, one dialog per added directory)', () => {
		// As claude paints it: heading, blank, path, blank, body, "No, exit" selected.
		const dialog = (dir: string) =>
			`Adding a new directory:\r\n\r\n${dir}\r\n\r\nThis session hasn't worked here before. Is this a directory you created or one you trust?\r\n\r\n❯ No, exit\r\n  Yes, add it\r\n`;
		const REPAINT_ON_YES = 'No, exit\r❯ Yes, add it\r\n';

		useFakeTimersLifecycle();

		async function makeAddDirDriver(args: string[]): Promise<TuiDriver> {
			const driver = new TuiDriver({ binPath: 'claude', args, cwd: '/work', env: {} });
			await driver.start();
			return driver;
		}

		it('answers "Yes, add it" for each directory in turn', async () => {
			const driver = await makeAddDirDriver(['--add-dir', '/work/a', '--add-dir', '/work/b']);
			const accepted = onEvent(driver, 'add-dir-accepted');
			const readyHandler = onEvent(driver, 'ready');

			feed(dialog('/work/a'));
			expect(writes()).toEqual([]);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(REPAINT_ON_YES);
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(1);

			feed(dialog('/work/b'));
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B', '\r', '\x1b[B']);
			feed(REPAINT_ON_YES);
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r', '\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(2);

			// The dialogs' own `❯` never read as the input prompt.
			expect(readyHandler).not.toHaveBeenCalled();
			feedEditor();
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('answers the 2.1.336 dialog, whose default reads "No, start without it"', async () => {
			const driver = await makeAddDirDriver(['--add-dir', '/work/a']);
			const accepted = onEvent(driver, 'add-dir-accepted');
			const readyTimeout = onEvent(driver, 'ready-timeout');

			feed(
				"Adding a new directory:\r\n\r\n/work/a\r\n\r\nThis session hasn't worked here before. Is this a directory you created or one you trust?\r\n\r\nSecurity guide\r\n\r\n❯ No, start without it\r\n  Yes, add it\r\n\r\nEnter to confirm · Esc to exit\r\n"
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			// Options and footer repainted in place, cursor up from below the footer.
			feed(
				inkRepaint(4, [
					'  No, start without it',
					'❯ Yes, add it',
					'',
					'Enter to confirm · Esc to exit',
				])
			);
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(1);
			expect(readyTimeout).not.toHaveBeenCalled();
		});

		it('answers the next dialog when claude repaints it over the last without its heading (2.1.353)', async () => {
			// claude 2.1.353 repaints only the cells that change. The next directory's
			// dialog keeps the heading row of the one just answered, so the heading is
			// never written again: only the path and option rows are.
			const driver = await makeAddDirDriver(['--add-dir', '/work/a', '--add-dir', '/work/b']);
			const accepted = onEvent(driver, 'add-dir-accepted');
			const blocked = onEvent(driver, 'startup-dialog-blocked');
			const footer = 'enter to confirm · esc to exit';
			const body =
				"This session hasn't worked here before. Is this a directory you created or one you trust?";

			feed(
				inkFrame([
					'─'.repeat(80),
					'Adding a new directory:',
					'',
					'/work/a',
					'',
					body,
					'',
					'❯ No, start without it',
					'  Yes, add it',
					'',
					footer,
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			feed(inkRepaint(4, ['  No, start without it', '❯ Yes, add it', '', footer]));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(1);

			// The second dialog: path row, then the options back on their default.
			feed(
				`\x1b[8A\r\x1b[2K/work/b\r\n\x1b[3B\r${inkFrame(['❯ No, start without it', '  Yes, add it', '', footer])}`
			);
			expect(blocked).not.toHaveBeenCalled();
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B', '\r', '\x1b[B']);
			feed(inkRepaint(4, ['  No, start without it', '❯ Yes, add it', '', footer]));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r', '\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(2);
			expect(blocked).not.toHaveBeenCalled();
		});

		it('also answers "Yes, add it" for a directory not passed with --add-dir', async () => {
			// Maestro always answers a directory-trust question "Yes": a directory
			// from a project's settings gets the same answer as an --add-dir one.
			const driver = await makeAddDirDriver(['--add-dir', '/work/a']);
			const accepted = onEvent(driver, 'add-dir-accepted');

			feed(dialog('/work/a-sibling'));
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(REPAINT_ON_YES);
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(1);
		});

		it('reports the dialog as it was drawn when claude quits on it', async () => {
			const driver = await makeAddDirDriver(['--add-dir', '/work/a']);
			feed(dialog('/work/a-sibling'));
			const screen = driver.getFailureScreen();
			expect(screen).toContain('Adding a new directory:');
			expect(screen).toContain('/work/a-sibling');
			expect(screen).toContain("This session hasn't worked here before.");
		});

		it('answers nothing while the path is still painting', async () => {
			await makeAddDirDriver(['--add-dir', '/work/a']);
			feed('Adding a new directory:\r\n\r\n/work/a');
			vi.advanceTimersByTime(READY_TIMEOUT_MS / 2);
			// An Enter here would confirm the "No, exit" default.
			expect(writes()).toEqual([]);

			feed("\r\n\r\nThis session hasn't worked here before.\r\n❯ No, exit\r\n  Yes, add it\r\n");
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
		});

		it('starts a resumed conversation that quotes the dialog, with no --add-dir', async () => {
			// 2026-11-23: a tab whose conversation discussed this dialog failed every
			// turn as add_dir_untrusted, because --resume repaints the conversation on
			// the startup screen before the input editor.
			const driver = await makeAddDirDriver(['--resume', 'abc']);
			const accepted = onEvent(driver, 'add-dir-accepted');
			const readyHandler = onEvent(driver, 'ready');

			feed(
				'⏺ Today\'s error would have read "Adding a new directory: /work/sec590 … No, exit".\r\n'
			);
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(accepted).not.toHaveBeenCalled();
			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toEqual([]);
		});

		it('starts a resumed conversation that quotes the whole dialog, editor in a later chunk', async () => {
			const driver = await makeAddDirDriver(['--resume', 'abc']);
			const accepted = onEvent(driver, 'add-dir-accepted');
			const readyHandler = onEvent(driver, 'ready');

			feed(dialog('/work/elsewhere'));
			// The editor lands inside the settle window, so the quote is never answered.
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS - 50);
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(accepted).not.toHaveBeenCalled();
			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toEqual([]);
		});
	});

	describe('account-switch prompt (a resumed session started under another login)', () => {
		// As claude paints it on --resume: "Exit Claude Code" selected by default.
		const dialog = (email: string) =>
			`This session belongs to another account\r\n\r\nStarted as    another account\r\nLogged in as  ${email}\r\n\r\n❯ Exit Claude Code\r\n  Change login\r\n  Copy to ${email} and continue\r\n\r\nEnter to confirm · Esc to exit\r\n`;

		useFakeTimersLifecycle();

		async function makeResumeDriver(): Promise<TuiDriver> {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: ['--resume', 'abc'],
				cwd: '/work',
				env: {},
			});
			await driver.start();
			return driver;
		}

		it('moves past "Exit Claude Code" and "Change login" to "Copy to <email> and continue"', async () => {
			const driver = await makeResumeDriver();
			const accepted = onEvent(driver, 'account-switch-accepted');
			const readyHandler = onEvent(driver, 'ready');
			const blocked = onEvent(driver, 'startup-dialog-blocked');

			feed(dialog('someone@example.com'));
			// No Enter while the dialog waits: it would confirm "Exit Claude Code".
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS - 1);
			expect(writes()).toEqual([]);
			vi.advanceTimersByTime(1);
			expect(writes()).toEqual(['\x1b[B']);

			// Options and footer repainted in place, cursor up from below the footer.
			const options = (selected: number) =>
				['Exit Claude Code', 'Change login', 'Copy to someone@example.com and continue'].map(
					(option, i) => `${i === selected ? '❯' : ' '} ${option}`
				);
			feed(inkRepaint(5, [...options(1), '', 'Enter to confirm · Esc to exit']));
			// "Change login" is not the answer either, so another Down and no Enter.
			expect(writes()).toEqual(['\x1b[B', '\x1b[B']);
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B']);

			feed(inkRepaint(5, [...options(2), '', 'Enter to confirm · Esc to exit']));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(1);
			expect(blocked).not.toHaveBeenCalled();

			// The dialog's own `❯` never read as the input prompt.
			expect(readyHandler).not.toHaveBeenCalled();
			feed(EDITOR);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('sends no extra Down on a repaint that leaves the selector where it was', async () => {
			// 2026-12-19, claude 2.1.353 under load: the dialog repainted unchanged
			// while a Down waited in its input queue. Each such repaint drew a `❯`
			// and read as the Down's repaint, so the driver sent another; the list
			// wraps, and four Downs from "Exit Claude Code" park on "Change login".
			const driver = await makeResumeDriver();
			const accepted = onEvent(driver, 'account-switch-accepted');
			const options = [
				'Exit Claude Code',
				'Change login',
				'Copy to someone@example.com and continue',
			];
			const frame = (selected: number) => [
				...options.map((option, i) => `${i === selected ? '❯' : ' '} ${option}`),
				'',
				'Enter to confirm · Esc to exit',
			];
			const downs = () => writes().filter((key) => key === '\x1b[B').length;
			// Where claude's selector sits once it has read every Down sent so far.
			const claudeSelection = () => downs() % options.length;

			feed(dialog('someone@example.com'));
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(downs()).toBe(1);
			// Two repaints before claude reads the key: the selector has not moved.
			feed(inkRepaint(5, frame(0)));
			feed(inkRepaint(5, frame(0)));
			// Then claude reads its queued keys and repaints until the driver stops.
			for (let i = 0; i < 6 && !writes().includes('\r'); i += 1) {
				feed(inkRepaint(5, frame(claudeSelection())));
				vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			}

			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r']);
			expect(options[claudeSelection()]).toBe('Copy to someone@example.com and continue');
			expect(accepted).toHaveBeenCalledTimes(1);
		});

		it('answers nothing while the options are still painting', async () => {
			await makeResumeDriver();
			feed('This session belongs to another account\r\n\r\nStarted as    another account\r\n');
			vi.advanceTimersByTime(READY_TIMEOUT_MS / 2);
			expect(writes()).toEqual([]);

			feed(
				'Logged in as  me@example.com\r\n\r\n❯ Exit Claude Code\r\n  Change login\r\n  Copy to me@example.com and continue\r\n'
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
		});

		it('starts a resumed conversation that quotes the dialog without answering it', async () => {
			const driver = await makeResumeDriver();
			const accepted = onEvent(driver, 'account-switch-accepted');
			const readyHandler = onEvent(driver, 'ready');

			feed(dialog('me@example.com'));
			// The editor lands inside the settle window, so the quote is never answered.
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS - 50);
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(accepted).not.toHaveBeenCalled();
			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toEqual([]);
		});

		it('starts a resumed conversation that quotes the heading mid-row', async () => {
			const driver = await makeResumeDriver();
			const readyHandler = onEvent(driver, 'ready');

			feed('⏺ claude said "This session belongs to another account" and quit.\r\n');
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);

			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toEqual([]);
		});
	});

	describe('resumed run: `ready` waits for the input editor box', () => {
		// 2026-12-10: --resume painted the conversation first, a past user message
		// drew as "❯ old prompt", and `ready` fired on it before the account-switch
		// dialog painted below. The runner typed the prompt and its Enter confirmed
		// "Exit Claude Code", so the turn died as tui_exited.
		const CONVERSATION = inkFrame([
			'⏺ Earlier reply from the assistant.',
			'',
			'❯ old prompt',
			'',
			'⏺ Done.',
			'',
		]);
		const footer = 'Enter to confirm · Esc to exit';

		useFakeTimersLifecycle();

		async function makeResumeDriver(args = ['--resume', 'abc']): Promise<TuiDriver> {
			const driver = new TuiDriver({ binPath: 'claude', args, cwd: '/work', env: {} });
			await driver.start();
			return driver;
		}

		it('answers the account-switch dialog painted under a past "❯ old prompt" message', async () => {
			const driver = await makeResumeDriver();
			const accepted = onEvent(driver, 'account-switch-accepted');
			const readyHandler = onEvent(driver, 'ready');
			const blocked = onEvent(driver, 'startup-dialog-blocked');

			feed(CONVERSATION);
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS);
			// The old message's `❯ ` is not the input prompt.
			expect(readyHandler).not.toHaveBeenCalled();

			const options = (selected: number) =>
				['Exit Claude Code', 'Change login', 'Copy to me@example.com and continue'].map(
					(option, i) => `${i === selected ? '❯' : ' '} ${option}`
				);
			feed(
				inkFrame([
					'This session belongs to another account',
					'',
					'Started as    another account',
					'Logged in as  me@example.com',
					'',
					...options(0),
					'',
					footer,
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(inkRepaint(5, [...options(1), '', footer]));
			expect(writes()).toEqual(['\x1b[B', '\x1b[B']);
			feed(inkRepaint(5, [...options(2), '', footer]));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			// Enter only once "Copy to <email> and continue" is highlighted.
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(1);
			expect(blocked).not.toHaveBeenCalled();
			expect(readyHandler).not.toHaveBeenCalled();

			feed(EDITOR);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('answers the add-dir dialog painted under a past "❯ old prompt" message', async () => {
			const driver = await makeResumeDriver(['--resume', 'abc', '--add-dir', '/work/a']);
			const accepted = onEvent(driver, 'add-dir-accepted');
			const readyHandler = onEvent(driver, 'ready');

			feed(CONVERSATION);
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS);
			expect(readyHandler).not.toHaveBeenCalled();

			const options = (onYes: boolean) => [
				onYes ? '  No, exit' : '❯ No, exit',
				onYes ? '❯ Yes, add it' : '  Yes, add it',
			];
			feed(
				inkFrame([
					'Adding a new directory:',
					'',
					'/work/a',
					'',
					"This session hasn't worked here before. Is this a directory you created or one you trust?",
					'',
					...options(false),
					'',
					footer,
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(inkRepaint(4, [...options(true), '', footer]));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(accepted).toHaveBeenCalledTimes(1);
			expect(readyHandler).not.toHaveBeenCalled();

			feed(EDITOR);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('answers the workspace-trust dialog painted under a past "❯ old prompt" message', async () => {
			const driver = await makeResumeDriver();
			const trusted = onEvent(driver, 'trust-accepted');
			const readyHandler = onEvent(driver, 'ready');

			feed(CONVERSATION);
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS);
			expect(readyHandler).not.toHaveBeenCalled();

			const options = (onYes: boolean) => [
				onYes ? '  No, exit' : '❯ No, exit',
				onYes ? '❯ Yes, I trust this folder' : '  Yes, I trust this folder',
			];
			feed(
				inkFrame([
					'Quick safety check: Is this a project you created or one you trust?',
					'',
					...options(false),
					'',
					footer,
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(inkRepaint(4, [...options(true), '', footer]));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(trusted).toHaveBeenCalledTimes(1);
			expect(readyHandler).not.toHaveBeenCalled();

			feed(EDITOR);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('fires ready once the editor paints under the conversation, after output pauses', async () => {
			const driver = await makeResumeDriver();
			const readyHandler = onEvent(driver, 'ready');

			feed(CONVERSATION);
			feed(EDITOR);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS - 1);
			expect(readyHandler).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toEqual([]);
		});

		it('checks at least every READY_CHECK_MAX_WAIT_MS while output never pauses', async () => {
			const driver = await makeResumeDriver();
			const readyHandler = onEvent(driver, 'ready');

			feed(CONVERSATION);
			feed(EDITOR);
			// A row claude repaints in place, faster than the quiet window.
			const step = READY_CHECK_QUIET_MS / 2;
			for (let elapsed = 0; elapsed < READY_CHECK_MAX_WAIT_MS; elapsed += step) {
				feed('\x1b[s\x1b[1;1H\x1b[2K⏺ Earlier reply from the assistant.\x1b[u');
				vi.advanceTimersByTime(step);
			}
			expect(readyHandler).toHaveBeenCalledTimes(1);
		});

		it('never fires ready on a short rule that is not the editor box', async () => {
			const driver = await makeResumeDriver();
			const readyHandler = onEvent(driver, 'ready');

			feed(CONVERSATION);
			feed('\r\n────────\r\n❯ \r\n────────\r\n');
			vi.advanceTimersByTime(READY_CHECK_MAX_WAIT_MS * 2);
			expect(readyHandler).not.toHaveBeenCalled();
		});
	});

	describe('harness rules (downloaded dialog rules, one answering path)', () => {
		const packRule = (wire: HarnessRuleWire): HarnessDialogRule => {
			const parsed = parseHarnessRule(wire, 'pack');
			if (!('rule' in parsed)) throw new Error(parsed.skip.reason);
			return parsed.rule;
		};
		const OPTION = String.raw`^[\s│]*(?:[›❯]\s*)?`;

		useFakeTimersLifecycle();

		async function makeRulesDriver(
			dialogRules: readonly HarnessDialogRule[],
			args: string[] = []
		): Promise<TuiDriver> {
			const driver = new TuiDriver({ binPath: 'claude', args, cwd: '/work', env: {}, dialogRules });
			await driver.start();
			return driver;
		}

		it('dismisses a downloaded dismiss-dialog rule with Esc and reports it answered', async () => {
			const notice = packRule({
				id: 'release-notice',
				kind: 'dismiss-dialog',
				heading: String.raw`^[\s│]*A new release notice`,
				option: `${OPTION}(?:Got it|Show me)[\\s│]*$`,
			});
			const driver = await makeRulesDriver([...BUILT_IN_HARNESS_RULES, notice]);
			const answered = onEvent(driver, 'dialog-answered');
			const readyHandler = onEvent(driver, 'ready');

			feed(inkFrame(['A new release notice', '', '❯ Got it', '  Show me', '', 'Esc to exit']));
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS - 1);
			expect(writes()).toEqual([]);
			vi.advanceTimersByTime(1);
			expect(writes()).toEqual(['\x1b']);
			expect(answered).toHaveBeenCalledWith('release-notice');
			// The dialog's own selector never reads as the input prompt.
			expect(readyHandler).not.toHaveBeenCalled();
		});

		it('answers a built-in dialog with the downloaded rule that replaces it', async () => {
			// A pack moves the account-switch answer to "Change login" for this
			// Claude Code: the driver follows the pack, not the built-in target.
			const replacer = packRule({
				id: 'account-switch-v2',
				kind: 'select-dialog',
				replaces: 'account-switch',
				heading: String.raw`^[\s│]*This session belongs to another account`,
				option: `${OPTION}(?:Exit Claude Code|Change login|Copy to .+ and continue)[\\s│]*$`,
				target: `${OPTION}Change login[\\s│]*$`,
			});
			const { rules } = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [replacer], {
				claudeVersion: '2.1.400',
				maestroVersion: '1.1.4',
			});
			const driver = await makeRulesDriver(rules, ['--resume', 'abc']);
			const legacy = onEvent(driver, 'account-switch-accepted');
			const answered = onEvent(driver, 'dialog-answered');

			const options = (selected: number) =>
				['Exit Claude Code', 'Change login', 'Copy to someone@example.com and continue'].map(
					(option, i) => `${i === selected ? '❯' : ' '} ${option}`
				);
			feed(
				inkFrame([
					'This session belongs to another account',
					'',
					...options(0),
					'',
					'Enter to confirm · Esc to exit',
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(inkRepaint(5, [...options(1), '', 'Enter to confirm · Esc to exit']));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			// Confirmed on "Change login": no second Down toward the built-in target.
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(answered).toHaveBeenCalledWith('account-switch-v2');
			// Callers keyed on the built-in's event still hear it.
			expect(legacy).toHaveBeenCalledTimes(1);
		});

		it('carries a resumed session to another account through both dialogs, with no stray Enter (A2b)', async () => {
			// claude 2.1.341, as the publisher cycle's cross-account resume met it: the
			// account-switch dialog, then a copy confirmation whose selector starts on
			// "Go Back", then the editor with the conversation title written into its
			// top border. A blind Enter 79 ms after the first answer used to land on
			// "Go Back", and the labeled border kept `ready` from ever firing.
			// "Continue" is drawn ABOVE the selected "Go Back": the driver presses Up.
			// 2.1.341 wrapped a Down around to "Continue"; 2.1.347 does not, and a
			// Down-only driver timed out on the selector parked on "Go Back".
			const source = JSON.parse(
				fs.readFileSync(
					path.join(__dirname, '../../../scripts/harness-rules/rules.source.json'),
					'utf8'
				)
			) as { rules: HarnessRuleWire[] };
			const copyConfirm = source.rules.find((r) => r.id === 'account-switch-copy-confirm');
			if (!copyConfirm) throw new Error('rules.source.json lost account-switch-copy-confirm');
			const { rules } = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [packRule(copyConfirm)], {
				claudeVersion: '2.1.341',
				maestroVersion: '1.1.4',
			});
			const driver = await makeRulesDriver(rules, ['--resume', 'abc']);
			const answered = onEvent(driver, 'dialog-answered');
			const readyHandler = onEvent(driver, 'ready');
			const blocked = onEvent(driver, 'startup-dialog-blocked');

			const switchOptions = (selected: number) =>
				['Exit Claude Code', 'Change login', 'Copy to me@example.com and continue'].map(
					(option, i) => `${i === selected ? '❯' : ' '} ${option}`
				);
			const switchFooter = 'Enter to confirm · Esc to exit';
			feed(
				inkFrame([
					'This session belongs to another account',
					'',
					'Started as    another account',
					'Logged in as  me@example.com',
					'',
					...switchOptions(0),
					'',
					switchFooter,
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			feed(inkRepaint(5, [...switchOptions(1), '', switchFooter]));
			feed(inkRepaint(5, [...switchOptions(2), '', switchFooter]));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r']);
			expect(answered).toHaveBeenLastCalledWith('account-switch');

			const copyFooter = 'enter to confirm · esc to cancel';
			feed(
				inkRepaint(10, [
					'Copy this session to me@example.com?',
					'',
					'The conversation is copied to the account you are signed in with.',
					'',
					'  Continue',
					'❯ Go Back',
					'',
					copyFooter,
					'',
					'',
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r', '\x1b[A']);
			feed(inkRepaint(6, ['❯ Continue', '  Go Back', '', copyFooter, '', '']));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r', '\x1b[A', '\r']);
			expect(answered).toHaveBeenLastCalledWith('account-switch-copy');
			expect(readyHandler).not.toHaveBeenCalled();

			// Time passes before claude paints the editor (the capture had a blind
			// Enter 79 ms after "Continue"): nothing may be written.
			vi.advanceTimersByTime(READY_TIMEOUT_MS / 2);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r', '\x1b[A', '\r']);

			const width = 120;
			const label = ' An earlier prompt. (Branch 5) ';
			const top = `${'─'.repeat(width - label.length - 1)}${label}─`;
			feed(
				inkRepaint(10, [
					'∷ Copied to me@example.com. The original stays with the account that started it.',
					'',
					top,
					'❯ ',
					'─'.repeat(width),
					'  [user:~/work]',
					'  ⏵⏵ bypass permissions on (shift+tab to cycle)',
					'',
					'',
					'',
				])
			);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(READY_TIMEOUT_MS);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\r', '\x1b[A', '\r']);
			expect(blocked).not.toHaveBeenCalled();
		});

		it('answers the account, copy and LSP plugin dialogs of a resume with the built-ins alone', async () => {
			// Rows captured from claude 2.1.348 and 2.1.351 resuming a conversation
			// another account started. The LSP plugin recommendation follows "Copied
			// to ..." and parked every resumed turn until ready-timeout, since
			// nothing but a rule answers a dialog. It is drawn in the main area, with the
			// file-changes pane to its right.
			const driver = await makeRulesDriver(BUILT_IN_HARNESS_RULES, ['--resume', 'abc']);
			const answered = vi.fn();
			const readyHandler = vi.fn();
			driver.on('dialog-answered', answered);
			driver.on('ready', readyHandler);

			feed(
				inkFrame([
					'  This session belongs to another account',
					'',
					'  Started as    another account',
					'  Logged in as  me@example.com',
					'',
					'    Exit Claude Code',
					'    Change login',
					'  ❯ Copy to me@example.com and continue',
					'',
					'',
					'  enter to confirm · esc to exit',
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS + TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\r']);

			const copyRows = (selected: 'Continue' | 'Go Back') => [
				'  Copy this session to me@example.com?',
				'',
				'  Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.',
				'',
				`  ${selected === 'Continue' ? '❯' : ' '} Continue`,
				`  ${selected === 'Go Back' ? '❯' : ' '} Go Back`,
				'',
				'',
				'  enter to confirm · esc to cancel',
				'',
				'',
			];
			feed(inkRepaint(11, copyRows('Go Back')));
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			// One arrow key, whichever way the driver reaches "Continue".
			expect(writes()).toHaveLength(2);
			expect(writes()[1]).toMatch(/^\x1b\[[AB]$/);
			feed(inkRepaint(11, copyRows('Continue')));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes().slice(2)).toEqual(['\r']);
			expect(answered).toHaveBeenLastCalledWith('account-switch-copy');

			const width = 200;
			const mainWidth = 110;
			const pane = ' +4 files edited before this session (show)';
			feed(
				inkRepaint(11, [
					'∷ Copied to me@example.com. The original stays with the account that started it.',
					'',
					'─'.repeat(mainWidth),
					...LSP_DIALOG_ROWS,
					`${''.padEnd(mainWidth)}${pane}`,
					'  enter to confirm · esc to cancel',
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS + TRUST_CONFIRM_QUIET_MS);
			expect(writes().slice(3)).toEqual(['\r']);
			expect(answered).toHaveBeenLastCalledWith('lsp-recommendation');
			expect(readyHandler).not.toHaveBeenCalled();

			feed(
				`\x1b[18A\r\x1b[J${inkFrame(['─'.repeat(width), '❯ ', '─'.repeat(width), '  ⏵⏵ bypass permissions on'])}`
			);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toHaveLength(4);
		});

		it('resumes a large idle conversation whole, never from its summary', async () => {
			// Rows as claude 2.1.358 draws them. Its default option runs /compact on
			// the user's conversation.
			const driver = await makeRulesDriver(BUILT_IN_HARNESS_RULES, ['--resume', 'abc']);
			const answered = onEvent(driver, 'dialog-answered');
			const readyHandler = onEvent(driver, 'ready');
			const dialog = (selected: number) => [
				EDITOR_RULE,
				'  This session is 2h 40m old and 340.9k tokens.',
				'',
				'  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
				'',
				...[
					'1. Resume from summary (instant, recommended)',
					'2. Resume full session as-is',
					"3. Don't ask again",
				].map((option, i) => `  ${i === selected ? '❯' : ' '} ${option}`),
				'',
				'  enter to confirm · esc to cancel',
			];

			feed(inkFrame(dialog(0)));
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(inkRepaint(10, dialog(1)));
			vi.advanceTimersByTime(TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\x1b[B', '\r']);
			expect(answered).toHaveBeenCalledWith('resume-full-session');
			expect(readyHandler).not.toHaveBeenCalled();

			feed(`\x1b[10A\r\x1b[J${EDITOR}`);
			vi.advanceTimersByTime(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
			expect(writes()).toEqual(['\x1b[B', '\r']);
		});

		it('emits dialog-answered with the built-in id when a built-in answers', async () => {
			const driver = await makeRulesDriver(BUILT_IN_HARNESS_RULES, ['--resume', 'abc']);
			const answered = onEvent(driver, 'dialog-answered');
			const options = (selected: number) =>
				['Exit Claude Code', 'Change login', 'Copy to someone@example.com and continue'].map(
					(option, i) => `${i === selected ? '❯' : ' '} ${option}`
				);
			feed(
				inkFrame([
					'This session belongs to another account',
					'',
					...options(2),
					'',
					'Enter to confirm · Esc to exit',
				])
			);
			vi.advanceTimersByTime(ADD_DIR_SETTLE_MS + TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual(['\r']);
			expect(answered).toHaveBeenCalledWith('account-switch');
		});
	});

	describe('a startup that never reaches the input editor (g)', () => {
		useFakeTimersLifecycle();

		it('presses nothing while the screen stays empty', async () => {
			await makeDriver();
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);
			expect(writes()).toEqual([]);
		});

		it.each([
			['a fresh run', []],
			['a resumed run', ['--resume', 'abc']],
		])('leaves an unknown dialog unanswered on %s, and ends as ready-timeout', async (_, args) => {
			const driver = new TuiDriver({ binPath: 'claude', args, cwd: '/work', env: {} });
			await driver.start();
			const readyHandler = onEvent(driver, 'ready');
			const timeoutHandler = onEvent(driver, 'ready-timeout');
			feed(inkFrame(UNKNOWN_DIALOG));
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
			expect(timeoutHandler).toHaveBeenCalledTimes(1);
			expect(readyHandler).not.toHaveBeenCalled();
			expect(driver.getFailureScreen()).toContain('A dialog no rule knows');

			const quitting = driver.quit({ discardTypedInput: true });
			triggerExit(0);
			await quitting;
			expect(writes()).toEqual([]);
		});

		it("emits 'ready-timeout' after READY_TIMEOUT_MS if ready never matches", async () => {
			const driver = await makeDriver();
			const timeoutHandler = onEvent(driver, 'ready-timeout');
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 1);
			expect(timeoutHandler).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(timeoutHandler).toHaveBeenCalledTimes(1);
		});

		it('honors a caller-supplied readyTimeoutMs instead of READY_TIMEOUT_MS', async () => {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: [],
				cwd: '/tmp',
				env: { HOME: '/home/test' },
				readyTimeoutMs: 30_000,
			});
			await driver.start();
			const timeoutHandler = onEvent(driver, 'ready-timeout');
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);
			expect(timeoutHandler).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(30_000 - READY_TIMEOUT_MS * 2);
			expect(timeoutHandler).toHaveBeenCalledTimes(1);
		});

		it("does NOT emit 'ready-timeout' if ready fires first", async () => {
			const driver = await makeDriver();
			const timeoutHandler = onEvent(driver, 'ready-timeout');
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);
			expect(timeoutHandler).not.toHaveBeenCalled();
		});

		it("does NOT emit 'ready-timeout' if the PTY exits first", async () => {
			const driver = await makeDriver();
			const timeoutHandler = onEvent(driver, 'ready-timeout');
			triggerExit(0);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS * 2);
			expect(timeoutHandler).not.toHaveBeenCalled();
		});

		it('presses nothing after a rule dismissed its dialog and the editor stays away', async () => {
			const notice = parseHarnessRule(
				{
					id: 'release-notice',
					kind: 'dismiss-dialog',
					heading: String.raw`^[\s│]*A new release notice`,
					option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:Got it|Show me)[\s│]*$`,
				},
				'pack'
			);
			if (!('rule' in notice)) throw new Error(notice.skip.reason);
			const driver = new TuiDriver({
				binPath: 'claude',
				args: [],
				cwd: '/work',
				env: {},
				dialogRules: [...BUILT_IN_HARNESS_RULES, notice.rule],
			});
			await driver.start();
			const timeoutHandler = onEvent(driver, 'ready-timeout');

			feed(inkFrame(['A new release notice', '', '❯ Got it', '  Show me', '', 'Esc to exit']));
			await vi.advanceTimersByTimeAsync(ADD_DIR_SETTLE_MS);
			expect(writes()).toEqual(['\x1b']);
			feed(inkRepaint(6, ['', '', '', '', '', '']));
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
			expect(writes()).toEqual(['\x1b']);
			expect(timeoutHandler).toHaveBeenCalledTimes(1);
		});
	});

	describe("'limit-hit' event (c)", () => {
		it('fires on a 5-hour limit message', async () => {
			const driver = await makeDriver();
			const limitHandler = onEvent(driver, 'limit-hit');
			feed('Your 5-hour limit reached. Try again later.\n');
			expect(limitHandler).toHaveBeenCalledTimes(1);
			expect(limitHandler).toHaveBeenCalledWith('Your 5-hour limit reached. Try again later.');
		});

		it('fires on a weekly limit message', async () => {
			const driver = await makeDriver();
			const limitHandler = onEvent(driver, 'limit-hit');
			feed('Weekly limit exceeded for this account.\n');
			expect(limitHandler).toHaveBeenCalledTimes(1);
		});

		it('fires at most once even on repeated occurrences', async () => {
			const driver = await makeDriver();
			const limitHandler = onEvent(driver, 'limit-hit');
			feed('5-hour limit reached\n5-hour limit reached again\n');
			expect(limitHandler).toHaveBeenCalledTimes(1);
		});

		it('does not fire on unrelated lines', async () => {
			const driver = await makeDriver();
			const limitHandler = onEvent(driver, 'limit-hit');
			feed('Reading file... done.\n');
			feed('Limit reached on disk usage\n');
			feed('weekly status report\n');
			expect(limitHandler).not.toHaveBeenCalled();
		});

		// Real Max-plan banners Claude actually paints. The match is ANCHORED to
		// these literal wordings on purpose (see LIMIT_REGEX comment): the regex
		// runs against every line of rendered TUI output, so it must catch the
		// genuine banner without matching the assistant's own prose.
		it.each([
			'5-hour limit reached',
			'Your 5-hour limit exceeded for this account.',
			'weekly limit reached',
			'weekly limit exceeded',
			'Claude Opus weekly limit reached',
			'Claude AI usage limit reached|1781551200',
			'Claude usage limit reached',
			// Current banner wording, painted as its own line (optionally inside the
			// TUI's box chrome).
			"You've hit your session limit · resets 11:40am (America/Chicago)",
			'You’ve hit your session limit · resets 11:40am (America/Chicago)',
			"│  You've hit your weekly limit · resets Monday at 9am (America/Chicago)",
			"You've hit your 5-hour limit",
		])('fires on a real plan-quota banner: %s', async (msg) => {
			const driver = await makeDriver();
			const limitHandler = onEvent(driver, 'limit-hit');
			feed(`${msg}\n`);
			expect(limitHandler).toHaveBeenCalledTimes(1);
		});

		// CRITICAL false-positive guard. The agent's own conversational text and
		// tool output stream through the SAME line scanner. A broad "limit +
		// reached/hit/exceeded" match silently aborts a good turn and swaps it for
		// an API replay (the user sees a no-response "dead in the water" turn).
		// This is exactly what regressed when an agent deployed Maestro's own
		// token-mode feature copy. None of these benign lines may fire limit-hit.
		it.each([
			// Assistant prose that merely DISCUSSES limits.
			'we hit the limit of 4 feature cards, so I trimmed the list',
			'When your usage limit is reached, Maestro falls back to API.',
			'Done. The chat interface limit was reached for free-tier users.',
			'the message "usage limit reached" appears in the feature box',
			"You've reached your usage limit",
			// Quota/credit prose that isn't Claude's banner.
			'Your quota has been exceeded',
			'You are out of credits',
			'Monthly limit reached',
			// Non-quota resource limits: switching the token source wouldn't help.
			'Maximum token limit reached. Start a new session.',
			'Context limit exceeded. Start a new session.',
			'Rate limit exceeded. Please wait.',
			'Limit reached on disk usage',
			// Capacity warnings (no reached/exceeded word in the banner form).
			'Approaching your weekly limit',
			'Upgrade to raise your usage limit',
			// The current banner's wording quoted MID-SENTENCE by the agent. Only a
			// line-anchored occurrence is the real banner.
			'The CLI prints "You\'ve hit your session limit" and then sits there',
			"When you've hit your session limit, Maestro schedules a retry.",
			// Limit kinds Claude never paints a plan banner for.
			"You've hit your disk limit",
		])('does not fire on benign line: %s', async (msg) => {
			const driver = await makeDriver();
			const limitHandler = onEvent(driver, 'limit-hit');
			feed(`${msg}\n`);
			expect(limitHandler).not.toHaveBeenCalled();
		});
	});

	// #1577: claude falls back to API Usage Billing without an error when it
	// cannot read the subscription login, and the startup header is the only
	// place that says so.
	describe("'api-billing' event", () => {
		it('fires when the startup header shows API Usage Billing', async () => {
			const driver = await makeDriver();
			const handler = onEvent(driver, 'api-billing');
			feed('\x1b[1mFable 5.1\x1b[0m · API Usage Billing\r\n');
			expect(handler).toHaveBeenCalledTimes(1);
		});

		it('matches a header split across data chunks', async () => {
			const driver = await makeDriver();
			const handler = onEvent(driver, 'api-billing');
			feed('Fable 5.1 · API Us');
			feed('age Billing\n');
			expect(handler).toHaveBeenCalledTimes(1);
		});

		it('fires at most once across repaints', async () => {
			const driver = await makeDriver();
			const handler = onEvent(driver, 'api-billing');
			feed('Fable 5.1 · API Usage Billing\n');
			feed('Fable 5.1 · API Usage Billing\n');
			expect(handler).toHaveBeenCalledTimes(1);
		});

		it('does not fire for a subscription plan header', async () => {
			const driver = await makeDriver();
			const handler = onEvent(driver, 'api-billing');
			feed('Fable 5.1 · Claude Max\n❯ \n');
			expect(handler).not.toHaveBeenCalled();
		});

		it('ignores the phrase once input has been typed', async () => {
			vi.useFakeTimers();
			try {
				const driver = await makeDriver();
				feed('Fable 5.1 · Claude Max\n❯ \n');
				const handler = onEvent(driver, 'api-billing');
				const sending = driver.send('what does · API Usage Billing mean?');
				await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
				await sending;
				feed('what does · API Usage Billing mean?\n');
				expect(handler).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('chunkPromptForPty()', () => {
		it('splits on the byte budget and reassembles to the original text', () => {
			const text = 'a'.repeat(1100);
			const chunks = chunkPromptForPty(text, 512);
			expect(chunks.map((c) => c.length)).toEqual([512, 512, 76]);
			expect(chunks.join('')).toBe(text);
		});

		it('budgets UTF-8 bytes and never cuts a multi-byte character or surrogate pair', () => {
			// 'é' is 2 bytes, '界' is 3, '😀' is 4 (a UTF-16 surrogate pair).
			const text = 'é界😀'.repeat(200);
			const chunks = chunkPromptForPty(text, 100);
			expect(chunks.join('')).toBe(text);
			for (const chunk of chunks) {
				expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(100);
				// A cut surrogate pair would re-encode as U+FFFD.
				expect(chunk).not.toContain('�');
				expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk);
			}
		});

		it('returns no chunks for an empty prompt', () => {
			expect(chunkPromptForPty('')).toEqual([]);
		});
	});

	describe('normalizeInjectedText()', () => {
		it('turns CRLF and lone CR into LF, then expands tabs', () => {
			expect(normalizeInjectedText('a\r\nb\rc\td')).toBe('a\nb\nc    d');
		});

		it('leaves plain text untouched', () => {
			expect(normalizeInjectedText('go left\nthen right')).toBe('go left\nthen right');
		});

		it('drops escape sequences and control keystrokes, keeping only newlines', () => {
			// Each of these is a KEY to the TUI: ESC interrupts the running turn, DEL
			// is Backspace, Ctrl+C quits, Ctrl+U clears the composer. A sequence goes
			// whole, so no `[31m` debris is left once its ESC is removed.
			expect(
				normalizeInjectedText('a\u001b[31mred\u001b[0m\u0003\u007fb\u0015\nc\u001b\u0000\u009b')
			).toBe('aredb\nc');
		});
	});

	describe('expandPromptTabs()', () => {
		it('replaces every tab with PROMPT_TAB_SPACES spaces, matching what claude does on paste', () => {
			expect(PROMPT_TAB_SPACES).toBe(4);
			expect(expandPromptTabs('a\tb\tc\nline two\twith tab')).toBe(
				'a    b    c\nline two    with tab'
			);
		});

		it('leaves a prompt without tabs untouched', () => {
			const text = 'no tabs here\n  indented with spaces';
			expect(expandPromptTabs(text)).toBe(text);
		});
	});

	describe('escapeComposerModeKey()', () => {
		it('puts a space before a leading ! or ?, so claude types it instead of switching modes', () => {
			// Typed first into an empty composer, `!` opens shell mode and runs the
			// prompt as a command; `?` opens the shortcuts panel and is never typed.
			expect(escapeComposerModeKey('!rm -rf build failed, why?')).toBe(
				' !rm -rf build failed, why?'
			);
			expect(escapeComposerModeKey('?')).toBe(' ?');
		});

		it('leaves every other prompt alone', () => {
			expect(escapeComposerModeKey('why? because!')).toBe('why? because!');
			expect(escapeComposerModeKey(' !already spaced')).toBe(' !already spaced');
			expect(escapeComposerModeKey('/compact')).toBe('/compact');
		});

		it('is applied by normalizeInjectedText once the controls before the key are gone', () => {
			expect(normalizeInjectedText('\u001b[31m!ls')).toBe(' !ls');
		});
	});

	describe('composerCommandWord()', () => {
		it('names the words claude runs as its own command when submitted alone', () => {
			for (const word of ['exit', 'quit', ':q', ':q!', ':wq', ':wq!', '/']) {
				expect(composerCommandWord(word)).toBe(word);
			}
			// claude trims before it compares, so spaces do not keep the word text.
			expect(composerCommandWord('  exit \n')).toBe('exit');
		});

		it('passes everything else, including other spellings claude sends to the model', () => {
			for (const text of [
				'Exit',
				'EXIT',
				'exit()',
				'quit.',
				':x',
				':qa',
				'bye',
				'exit now',
				'/compact',
			]) {
				expect(composerCommandWord(text)).toBeNull();
			}
		});
	});

	describe('opensEmojiPicker()', () => {
		it('is true when the prompt ends in a `:` word at the start or after whitespace', () => {
			expect(opensEmojiPicker(':qa')).toBe(true);
			expect(opensEmojiPicker('Reply OK then :smile')).toBe(true);
			expect(opensEmojiPicker('Reply OK then :smile  ')).toBe(true);
			expect(opensEmojiPicker('thumbs\n:+1')).toBe(true);
		});

		it('is false for a `:` inside a word, earlier in the prompt, or in a slash command', () => {
			expect(opensEmojiPicker('see foo:qa')).toBe(false);
			expect(opensEmojiPicker('at 10:30')).toBe(false);
			expect(opensEmojiPicker('the key :qa is fine')).toBe(false);
			expect(opensEmojiPicker('ends with a colon:')).toBe(false);
			expect(opensEmojiPicker('/model :qa')).toBe(false);
		});
	});

	describe('screenShowsEmojiPicker()', () => {
		it('finds a picker row: an emoji, then its :name:', () => {
			expect(screenShowsEmojiPicker('x\n    \u{1F603}   :smiley:\n\u276f hi :smile')).toBe(true);
		});

		it('ignores a :name: inside a line of text', () => {
			expect(screenShowsEmojiPicker('\u23fa Use :smile: here\n\u276f hi')).toBe(false);
		});
	});

	describe('between the typed prompt and the turn', () => {
		useFakeTimersLifecycle();

		const typePrompt = async (text: string): Promise<TuiDriver> => {
			const driver = await makeDriver();
			feed('❯ \n');
			const sending = driver.send(text);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			return driver;
		};

		it("emits 'unknown-command' with the refusal a fresh session only paints", async () => {
			const driver = await typePrompt('/compactly now');
			const unknown = onEvent(driver, 'unknown-command');
			feed('\r∷Unknown command: /compactly. Did you mean /compact?\r');
			expect(unknown).toHaveBeenCalledWith('Unknown command: /compactly. Did you mean /compact?');
		});

		it('ignores a refusal painted before the prompt was typed, or after the turn started', async () => {
			const driver = await makeDriver();
			const unknown = onEvent(driver, 'unknown-command');
			feed('Unknown command: /old\n❯ \n');
			const sending = driver.send('/compact');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			driver.noteTurnStarted();
			feed('Unknown command: /new\n');
			expect(unknown).not.toHaveBeenCalled();
		});

		it("emits 'panel-opened' for a picker, and closePanel() leaves it with one Esc and no Enter", async () => {
			const driver = await typePrompt('/model');
			const panel = onEvent(driver, 'panel-opened');
			// The stripped stream of a repaint can drop letters ("esc to cloe").
			feed('  enter to save · esc to canc\n');
			expect(panel).toHaveBeenCalledTimes(1);
			mockPtyProcess.write.mockClear();
			driver.closePanel();
			// An Enter would choose the highlighted option, so no submit tap may follow.
			vi.advanceTimersByTime(
				SEND_ENTER_DELAY_MS + (SUBMIT_ENTER_RETRIES + 1) * SUBMIT_ENTER_RETRY_INTERVAL_MS
			);
			expect(mockPtyProcess.write.mock.calls).toEqual([['\u001b']]);
		});

		describe("a slash command's Enter retries", () => {
			const RULE = '\u2500'.repeat(60);
			const editorShowing = (text: string) =>
				`\u001b[2J\u001b[H${RULE}\r\n\u276f ${text}\r\n${RULE}\r\n`;
			const enters = () => mockPtyProcess.write.mock.calls.filter(([chunk]) => chunk === '\r');

			const typeSlash = async (captureScreen: boolean): Promise<TuiDriver> => {
				const driver = new TuiDriver({
					binPath: 'claude',
					args: [],
					cwd: '/tmp',
					env: { HOME: '/home/test' },
					captureScreen,
				});
				await driver.start();
				feed(editorShowing(''));
				const sending = driver.send('/model');
				await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
				await sending;
				mockPtyProcess.write.mockClear();
				return driver;
			};

			it('never retries without a captured screen to prove the Enter was dropped', async () => {
				await typeSlash(false);
				vi.advanceTimersByTime(
					SEND_ENTER_DELAY_MS + (SUBMIT_ENTER_RETRIES + 1) * SUBMIT_ENTER_RETRY_INTERVAL_MS
				);
				expect(enters()).toHaveLength(1);
			});

			it('never retries once the editor no longer shows the command', async () => {
				// The submit went through and a panel is opening but has not painted.
				await typeSlash(true);
				vi.advanceTimersByTime(SEND_ENTER_DELAY_MS);
				feed(editorShowing(''));
				vi.advanceTimersByTime((SUBMIT_ENTER_RETRIES + 1) * SUBMIT_ENTER_RETRY_INTERVAL_MS);
				expect(enters()).toHaveLength(1);
			});

			it('retries when the screen went quiet with the command still in the editor', async () => {
				await typeSlash(true);
				feed(editorShowing('/model'));
				vi.advanceTimersByTime(SEND_ENTER_DELAY_MS);
				expect(enters()).toHaveLength(1);
				vi.advanceTimersByTime(SLASH_RETRY_QUIET_MS + SUBMIT_ENTER_RETRY_INTERVAL_MS);
				expect(enters().length).toBeGreaterThan(1);
			});
		});

		it('takes a footer missing its "to", or a footerless list, for a panel', async () => {
			for (const screen of [
				'To change this hook, ask Claude.\nescgo back\n',
				'  Changelog\n  \u2315 type to search\n',
			]) {
				const driver = await typePrompt('/hooks');
				const panel = onEvent(driver, 'panel-opened');
				feed(screen);
				expect(panel).toHaveBeenCalledTimes(1);
			}
		});

		it("does not take a running turn's footer for a panel", async () => {
			const driver = await typePrompt('explain this');
			const panel = onEvent(driver, 'panel-opened');
			feed('✻ Pondering… · esc to interrupt\n');
			expect(panel).not.toHaveBeenCalled();
		});
	});

	describe('send()', () => {
		useFakeTimersLifecycle();

		it('closes the emoji picker with one Escape, then waits before the first Enter', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('Reply OK then :smile');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			vi.advanceTimersByTime(PICKER_ESCAPE_SETTLE_MS);
			expect(mockPtyProcess.write.mock.calls.slice(1)).toEqual([['\u001b']]);
			// An ESC directly followed by CR reads as Alt+Enter.
			vi.advanceTimersByTime(PICKER_ESCAPE_GAP_MS - 1);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(2);
			vi.advanceTimersByTime(1);
			expect(mockPtyProcess.write).toHaveBeenLastCalledWith('\r');
		});

		it('moves to the line start before each Enter when the prompt ends in a backslash', async () => {
			// Measured live (claude 2.1.353): Enter right after `\` is the editor's
			// line-break key, so the run failed as prompt_truncated minus its `\`.
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('the path is C:\\temp\\');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			vi.advanceTimersByTime(SEND_ENTER_DELAY_MS + SUBMIT_ENTER_RETRY_INTERVAL_MS);
			expect(mockPtyProcess.write.mock.calls.slice(1)).toEqual([['\u0001\r'], ['\u0001\r']]);
			driver.resubmit();
			expect(mockPtyProcess.write).toHaveBeenLastCalledWith('\u0001\r');
		});

		it('submits a prompt with a backslash mid-text with a plain Enter', () => {
			expect(submitKeystrokes('a \\\nb')).toBe('\r');
			expect(submitKeystrokes('a\\ \n')).toBe('\u0001\r');
		});

		it('never types a raw tab, which claude would read as the Tab key', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('a\tb');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			expect(mockPtyProcess.write).toHaveBeenNthCalledWith(1, 'a    b');
			for (const [chunk] of mockPtyProcess.write.mock.calls) {
				expect(chunk).not.toContain('\t');
			}
		});

		it('writes text first, then \\r at SEND_ENTER_DELAY_MS, then retry taps', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('hello world');
			// Nothing is typed until the screen has been quiet for the settle window.
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			// First write is the text body alone - no trailing \r, because
			// claude's TUI swallows a same-chunk \r as a literal newline in its
			// multi-line input editor and the prompt sits unsubmitted.
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			expect(mockPtyProcess.write).toHaveBeenNthCalledWith(1, 'hello world');
			// First Enter arrives as a separate write after the delay.
			vi.advanceTimersByTime(SEND_ENTER_DELAY_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(2);
			expect(mockPtyProcess.write).toHaveBeenNthCalledWith(2, '\r');
			// A single Enter is unreliable on a cold TUI (the input editor may not
			// accept a submit yet), so send() re-taps Enter SUBMIT_ENTER_RETRIES
			// more times at SUBMIT_ENTER_RETRY_INTERVAL_MS spacing. After all
			// retries fire, total writes = 1 (text) + 1 (first Enter) + retries.
			for (let i = 0; i < SUBMIT_ENTER_RETRIES; i += 1) {
				vi.advanceTimersByTime(SUBMIT_ENTER_RETRY_INTERVAL_MS);
			}
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(2 + SUBMIT_ENTER_RETRIES);
			// Every retry write is a bare carriage return.
			for (let n = 3; n <= 2 + SUBMIT_ENTER_RETRIES; n += 1) {
				expect(mockPtyProcess.write).toHaveBeenNthCalledWith(n, '\r');
			}
		});

		// A chunk that claude has not read yet is still sitting in the PTY's input
		// queue when the next one lands. At 512 bytes two undrained chunks were
		// 1,024 against a 1,022-byte queue, which is how 3.4 KB prompts kept
		// losing exactly one queue (issue #1598) with paced writes already in
		// place. The budget has to leave room for several chunks in flight.
		it('sizes chunks so several can sit undrained inside the PTY input queue', () => {
			expect(PROMPT_CHUNK_MAX_BYTES * 3).toBeLessThan(MACOS_PTY_INPUT_QUEUE_BYTES);
		});

		it('types a long prompt in paced chunks, each well under the PTY input queue', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			// 1,300 bytes: one write would overfill a macOS PTY's 1,022-byte input
			// queue, so any input flush while claude reads it loses a full queue.
			const prompt = 'x'.repeat(1300);
			const sending = driver.send(prompt);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			let typed = 1;
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(typed);
			// Each subsequent chunk waits for claude to paint (drain evidence) and
			// then the floor, so drive both per chunk until the prompt is out.
			while (mockPtyProcess.write.mock.calls.length < Math.ceil(1300 / PROMPT_CHUNK_MAX_BYTES)) {
				feed('redraw');
				await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS);
				typed += 1;
				expect(mockPtyProcess.write).toHaveBeenCalledTimes(typed);
			}
			await sending;
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes).toHaveLength(Math.ceil(1300 / PROMPT_CHUNK_MAX_BYTES));
			expect(writes.join('')).toBe(prompt);
			for (const chunk of writes) {
				expect(chunk.length).toBeLessThanOrEqual(PROMPT_CHUNK_MAX_BYTES);
			}
			// No Enter until SEND_ENTER_DELAY_MS after the LAST chunk: an earlier
			// tap would submit a half-typed prompt.
			expect(writes).not.toContain('\r');
			await vi.advanceTimersByTimeAsync(SEND_ENTER_DELAY_MS);
			expect(mockPtyProcess.write).toHaveBeenLastCalledWith('\r');
		});

		// The point of drain-aware pacing: a chunk is held until claude has
		// actually read the last one, so a slow editor render cannot let chunks
		// pile up in the queue the way a fixed interval did.
		it('cancelSubmitRetries() drops every submit tap that has not fired yet', async () => {
			// The steer gate opens on the first transcript entry, about a second in,
			// while the taps run to ~3s; a stray one would submit half a steer.
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('hello world');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			await vi.advanceTimersByTimeAsync(SEND_ENTER_DELAY_MS);
			expect(mockPtyProcess.write).toHaveBeenLastCalledWith('\r');
			const before = mockPtyProcess.write.mock.calls.length;

			driver.cancelSubmitRetries();
			await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_RETRIES * SUBMIT_ENTER_RETRY_INTERVAL_MS);

			expect(mockPtyProcess.write).toHaveBeenCalledTimes(before);
		});

		it('holds the next chunk until claude paints, however long that takes', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('z'.repeat(PROMPT_CHUNK_MAX_BYTES * 2));
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			// The floor alone is not enough: with no paint, nothing more is typed.
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS * 4);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			// claude redraws its editor - it read the chunk. Typing resumes.
			feed('redraw');
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS);
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(2);
		});

		// A screen that goes quiet must not strand the prompt: past the ceiling
		// we keep typing, which is no worse than the fixed interval it replaced.
		it('types on anyway once the drain ceiling passes with no paint', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('q'.repeat(PROMPT_CHUNK_MAX_BYTES * 2));
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_DRAIN_TIMEOUT_MS + PROMPT_CHUNK_INTERVAL_MS);
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(2);
		});

		// claude reads more than 800 characters in one batch as a paste and tags
		// it as text the user may not have written. A paint already in flight can
		// stand in for one chunk's drain signal, so the queue may hold one chunk
		// more than the count send() holds at.
		it("keeps the unread backlog under claude's paste threshold and the PTY queue", () => {
			const worstCaseBytes = (PROMPT_MAX_UNDRAINED_CHUNKS + 1) * PROMPT_CHUNK_MAX_BYTES;
			expect(worstCaseBytes).toBeLessThanOrEqual(CLAUDE_PASTE_THRESHOLD_CHARS);
			expect(worstCaseBytes).toBeLessThan(MACOS_PTY_INPUT_QUEUE_BYTES);
		});

		// The field failure: claude stalled for about a second, the short wait
		// timed out chunk after chunk, and a full 1,022-byte queue was read at
		// once. Past the undrained limit only a paint releases the next chunk.
		it('stops typing into a stalled claude once the undrained limit is reached', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('s'.repeat(PROMPT_CHUNK_MAX_BYTES * 4));
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			// No paint: the short wait lets chunks through up to the limit.
			for (let typed = 1; typed < PROMPT_MAX_UNDRAINED_CHUNKS; typed += 1) {
				expect(mockPtyProcess.write).toHaveBeenCalledTimes(typed);
				await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_DRAIN_TIMEOUT_MS + PROMPT_CHUNK_INTERVAL_MS);
			}
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(PROMPT_MAX_UNDRAINED_CHUNKS);
			// Many short waits later the stalled claude still has not painted.
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_DRAIN_TIMEOUT_MS * 20);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(PROMPT_MAX_UNDRAINED_CHUNKS);
			// claude wakes and repaints: it read the backlog. Typing resumes.
			feed('redraw');
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(PROMPT_MAX_UNDRAINED_CHUNKS + 1);
			feed('redraw');
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS);
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(4);
		});

		// A screen that never paints must not strand the prompt: one long wait is
		// the whole cost, then typing carries on at the short ceiling.
		it('pays the long stall wait once, then types on at the short ceiling', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const chunkCount = PROMPT_MAX_UNDRAINED_CHUNKS + 3;
			const sending = driver.send('n'.repeat(PROMPT_CHUNK_MAX_BYTES * chunkCount));
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await vi.advanceTimersByTimeAsync(
				(PROMPT_CHUNK_DRAIN_TIMEOUT_MS + PROMPT_CHUNK_INTERVAL_MS) *
					(PROMPT_MAX_UNDRAINED_CHUNKS - 1)
			);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(PROMPT_MAX_UNDRAINED_CHUNKS);
			await vi.advanceTimersByTimeAsync(PROMPT_STALL_DRAIN_TIMEOUT_MS + PROMPT_CHUNK_INTERVAL_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(PROMPT_MAX_UNDRAINED_CHUNKS + 1);
			await vi.advanceTimersByTimeAsync(
				(PROMPT_CHUNK_DRAIN_TIMEOUT_MS + PROMPT_CHUNK_INTERVAL_MS) * 2
			);
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(chunkCount);
		});

		// send() parks on a paint that a dead PTY will never send; exit has to
		// release it rather than leave the caller waiting out the ceiling.
		it('unwinds immediately when the PTY exits while waiting for a paint', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('w'.repeat(PROMPT_CHUNK_MAX_BYTES * 2));
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			triggerExit(1);
			// No timer advance at all: the exit itself is what resolves send().
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
		});

		it('stops typing and never presses Enter if the PTY exits mid-prompt', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('y'.repeat(PROMPT_CHUNK_MAX_BYTES * 3));
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			triggerExit(1);
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS * 5 + SEND_ENTER_DELAY_MS);
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
		});

		it('waits until the screen has been quiet for the settle window before typing', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('hello');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS - 100);
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
			// claude is still mounting its UI and paints again: the quiet window restarts.
			feed('auto mode unavailable for this model\n');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS - 100);
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(100);
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledWith('hello');
		});

		it('types anyway at PROMPT_SETTLE_MAX_MS when the screen never goes quiet', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('hello');
			let elapsed = 0;
			while (mockPtyProcess.write.mock.calls.length === 0 && elapsed < PROMPT_SETTLE_MAX_MS * 2) {
				feed('⠋ spinner\n');
				await vi.advanceTimersByTimeAsync(100);
				elapsed += 100;
			}
			await sending;
			expect(mockPtyProcess.write).toHaveBeenCalledWith('hello');
			expect(elapsed).toBeLessThanOrEqual(PROMPT_SETTLE_MAX_MS + 100);
		});

		it('never types if the PTY exits while waiting for the screen to settle', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			const sending = driver.send('hello');
			triggerExit(1);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_MAX_MS + SEND_ENTER_DELAY_MS);
			await sending;
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it('throws if called before start()', async () => {
			const driver = new TuiDriver({ binPath: 'claude', args: [], cwd: '/tmp', env: {} });
			await expect(driver.send('hello')).rejects.toThrow(/before start\(\)/);
		});

		it('becomes a no-op after exit', async () => {
			const driver = await makeDriver();
			triggerExit(0);
			mockPtyProcess.write.mockClear();
			await driver.send('ignored');
			vi.advanceTimersByTime(SEND_ENTER_DELAY_MS);
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it('skips the trailing \\r if exit fires between writes', async () => {
			const driver = await makeDriver();
			mockPtyProcess.write.mockClear();
			await driver.send('hello');
			// Text write already happened; PTY dies before the deferred Enter.
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			triggerExit(1);
			vi.advanceTimersByTime(SEND_ENTER_DELAY_MS);
			// No second write - we'd otherwise be writing to a dead PTY.
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
		});
	});

	describe('send(): a dialog that takes the keyboard after ready', () => {
		// 2026-12-17, claude 2.1.351: the LSP plugin recommendation popped over a
		// resumed conversation's editor a moment after `ready`. It swallowed the
		// first chunks of the prompt and closed itself 30s later, and claude
		// received the rest: three turns failed as prompt_truncated.
		useFakeTimersLifecycle();

		const FOOTER = '  enter to confirm · esc to cancel';
		const DIALOG = [EDITOR_RULE, ...LSP_DIALOG_ROWS, '', FOOTER];
		// Ink repaints the dialog over the editor box, and the box over the dialog.
		const dialogOverEditor = inkRepaint(3, DIALOG);
		const editorOverDialog = `\x1b[${DIALOG.length}A\r\x1b[J${inkFrame([EDITOR_RULE, '❯ ', EDITOR_RULE])}`;

		async function readyResumedDriver(): Promise<TuiDriver> {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: ['--resume', 'abc'],
				cwd: '/work',
				env: {},
			});
			await driver.start();
			const readyHandler = onEvent(driver, 'ready');
			feed(EDITOR);
			await vi.advanceTimersByTimeAsync(READY_CHECK_QUIET_MS);
			expect(readyHandler).toHaveBeenCalledTimes(1);
			mockPtyProcess.write.mockClear();
			return driver;
		}

		it('answers the dialog, empties the composer and types the whole prompt again', async () => {
			const driver = await readyResumedDriver();
			const answered = onEvent(driver, 'dialog-answered');
			const first = 'a'.repeat(PROMPT_CHUNK_MAX_BYTES);
			const prompt = `${first}${'b'.repeat(PROMPT_CHUNK_MAX_BYTES)}${'c'.repeat(10)}`;
			const sending = driver.send(prompt);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			expect(writes()).toEqual([first]);

			// The dialog took the first chunk. Nothing more is typed into it, and its
			// rule puts it off with "Not now".
			feed(dialogOverEditor);
			await vi.advanceTimersByTimeAsync(ADD_DIR_SETTLE_MS + TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual([first, '\r']);
			expect(answered).toHaveBeenCalledWith('lsp-recommendation');

			// The editor is back. Once the screen settles the composer is emptied
			// and the prompt typed from its first byte.
			feed(editorOverDialog);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			expect(writes().slice(2)).toEqual(['\u0015\u0015']);
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_DRAIN_TIMEOUT_MS + INJECT_ECHO_SETTLE_MS);
			expect(writes().slice(3)).toEqual([first]);
			while (writes().slice(3).join('') !== prompt) {
				feed('redraw');
				await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS);
			}
			await sending;

			await vi.advanceTimersByTimeAsync(SEND_ENTER_DELAY_MS);
			expect(writes().at(-1)).toBe('\r');
			expect(writes().filter((w) => w === '\r')).toHaveLength(2);
		});

		it('never submits while a dialog owns the keyboard: its Enter would confirm an option', async () => {
			const driver = await readyResumedDriver();
			feed(dialogOverEditor);
			driver.resubmit();
			expect(writes()).toEqual([]);
		});

		it('reads a heading inside the drawn editor box as text, not a dialog', async () => {
			const driver = await readyResumedDriver();
			feed(
				inkRepaint(3, [
					EDITOR_RULE,
					'❯ the next line quotes it',
					'  LSP plugin recommendation',
					EDITOR_RULE,
				])
			);
			const sending = driver.send('hello');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			await vi.advanceTimersByTimeAsync(SEND_ENTER_DELAY_MS);
			expect(writes()).toEqual(['hello', '\r']);
		});

		it('leaves dialogs alone once the turn has started', async () => {
			const driver = await readyResumedDriver();
			driver.noteTurnStarted();
			feed(dialogOverEditor);
			await vi.advanceTimersByTimeAsync(ADD_DIR_SETTLE_MS + TRUST_CONFIRM_QUIET_MS);
			expect(writes()).toEqual([]);
		});
	});

	describe("'login-expired' event", () => {
		useFakeTimersLifecycle();

		const startupHeader = (plan: string): string =>
			` ▐▛███▛█   Claude Code v2.1.358\r\n▝▜██████▀  Haiku 5.5 · ${plan}\r\n`;
		const loginDialog = inkRepaint(3, [
			'  Login',
			'',
			'  Your login expired. Sign in again to continue.',
			'',
			'  Select login method:',
			'',
			'  ❯ 1. Claude account with subscription · Individual, Team, or Enterprise',
			'    2. Anthropic Console account · API usage billing',
			'    3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI',
			'',
			'  esc to cancel',
		]);

		async function startedDriver() {
			const driver = await makeDriver();
			return {
				driver,
				ready: onEvent(driver, 'ready'),
				expired: onEvent(driver, 'login-expired'),
				blocked: onEvent(driver, 'startup-dialog-blocked'),
				timedOut: onEvent(driver, 'ready-timeout'),
			};
		}

		it('stops before ready when the header says so, and types nothing', async () => {
			const { ready, expired, timedOut } = await startedDriver();
			feed(startupHeader('Login expired'));
			feedEditor();
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
			expect(expired).toHaveBeenCalledTimes(1);
			expect(ready).not.toHaveBeenCalled();
			expect(timedOut).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});

		it('stops at the next tap when Enter opens the login dialog, and never answers it', async () => {
			const { driver, ready, expired, blocked } = await startedDriver();
			feed(startupHeader('Claude Max'));
			feedEditor();
			expect(ready).toHaveBeenCalledTimes(1);

			const sending = driver.send('hello');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			await vi.advanceTimersByTimeAsync(SEND_ENTER_DELAY_MS);
			expect(writes()).toEqual(['hello', '\r']);

			feed(loginDialog);
			await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_RETRY_INTERVAL_MS);
			expect(expired).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_MAX_MS);
			driver.resubmit();
			expect(writes()).toEqual(['hello', '\r']);
			expect(expired).toHaveBeenCalledTimes(1);
			expect(blocked).not.toHaveBeenCalled();
		});

		it('names a login dialog drawn at boot, and does not call it API billing', async () => {
			const { driver, expired, blocked, timedOut } = await startedDriver();
			const billing = onEvent(driver, 'api-billing');
			feed(`${startupHeader('Login expired')}\r\n\r\n\r\n`);
			feed(loginDialog);
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
			expect(expired).toHaveBeenCalledTimes(1);
			expect(billing).not.toHaveBeenCalled();
			expect(blocked).not.toHaveBeenCalled();
			expect(timedOut).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});
	});

	describe('a dialog no rule knows, after ready', () => {
		useFakeTimersLifecycle();

		const first = 'a'.repeat(PROMPT_CHUNK_MAX_BYTES);
		const prompt = `${first}${'b'.repeat(PROMPT_CHUNK_MAX_BYTES)}`;

		async function readyDriver() {
			const driver = await makeDriver();
			const readyHandler = onEvent(driver, 'ready');
			feedEditor();
			expect(readyHandler).toHaveBeenCalledTimes(1);
			return { driver, blocked: onEvent(driver, 'startup-dialog-blocked') };
		}

		it('stops typing into it and ends the run by name', async () => {
			const { driver, blocked } = await readyDriver();
			const sending = driver.send(prompt);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			expect(writes()).toEqual([first]);

			feed(UNKNOWN_DIALOG_OVER_EDITOR);
			await vi.advanceTimersByTimeAsync(UNKNOWN_DIALOG_WAIT_MS + PROMPT_CHUNK_DRAIN_TIMEOUT_MS * 2);
			await sending;
			expect(blocked).toHaveBeenCalledTimes(1);
			expect(blocked).toHaveBeenCalledWith(null);

			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_MAX_MS);
			expect(writes()).toEqual([first]);
		});

		it('types the prompt again when the dialog closes itself in time', async () => {
			const { driver, blocked } = await readyDriver();
			const sending = driver.send(prompt);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			feed(UNKNOWN_DIALOG_OVER_EDITOR);
			await vi.advanceTimersByTimeAsync(UNKNOWN_DIALOG_WAIT_MS / 2);
			feed(EDITOR_OVER_UNKNOWN_DIALOG);
			await vi.advanceTimersByTimeAsync(
				PROMPT_SETTLE_QUIET_MS + PROMPT_CHUNK_DRAIN_TIMEOUT_MS + INJECT_ECHO_SETTLE_MS
			);
			expect(writes()).toEqual([first, '\u0015\u0015', first]);
			feed('redraw');
			await vi.advanceTimersByTimeAsync(PROMPT_CHUNK_INTERVAL_MS + SEND_ENTER_DELAY_MS);
			await sending;
			expect(writes().slice(2).join('')).toBe(`${prompt}\r`);
			expect(blocked).not.toHaveBeenCalled();
		});

		it('holds every submit tap, then ends the run by name', async () => {
			const { driver, blocked } = await readyDriver();
			const sending = driver.send('hello');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			feed(UNKNOWN_DIALOG_OVER_EDITOR);
			await vi.advanceTimersByTimeAsync(SEND_ENTER_DELAY_MS);
			// An early tap only waits: the dialog may close itself.
			expect(blocked).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_RETRIES * SUBMIT_ENTER_RETRY_INTERVAL_MS);
			expect(blocked).toHaveBeenCalledWith(null);
			expect(writes()).toEqual(['hello']);
		});

		it('refuses the resubmit Enter and ends the run by name', async () => {
			const { driver, blocked } = await readyDriver();
			feed(UNKNOWN_DIALOG_OVER_EDITOR);
			driver.resubmit();
			expect(blocked).toHaveBeenCalledWith(null);
			expect(writes()).toEqual([]);
		});

		it('refuses the resubmit Enter on a screen it cannot read, without ending the run', async () => {
			const { driver, blocked } = await readyDriver();
			feed(inkRepaint(3, ['  Something half painted', '', '']));
			driver.resubmit();
			expect(blocked).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});

		it('is terminated at the end of a turn, never sent /quit', async () => {
			// The timeout path: a turn parked on a dialog that opened mid-turn. The
			// Enter in `/quit\r` used to confirm it.
			const { driver, blocked } = await readyDriver();
			driver.noteTurnStarted();
			feed(UNKNOWN_DIALOG_OVER_EDITOR);
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_MAX_MS);
			const quitting = driver.quit();
			await vi.advanceTimersByTimeAsync(0);
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
			triggerExit(0);
			await quitting;
			expect(blocked).not.toHaveBeenCalled();
			expect(writes()).toEqual([]);
		});
	});

	describe('prompts the gate must not hold back', () => {
		useFakeTimersLifecycle();

		// Rows as claude 2.1.358 draws a prompt inside its editor box.
		it.each([
			[
				'a prompt taller than the pane (fullscreen: scrolled top border)',
				[
					`─── ↑ 70 more ${'─'.repeat(66)}`,
					...Array.from({ length: 24 }, (_, i) => `  line ${i}`),
					EDITOR_RULE,
				],
			],
			[
				'a prompt that quotes a whole dialog',
				[EDITOR_RULE, '❯ what is this?', ...UNKNOWN_DIALOG, EDITOR_RULE],
			],
		])('submits %s, and quits with /quit', async (_, rows) => {
			const driver = await makeDriver();
			feedEditor();
			const sending = driver.send('hello');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			feed(inkRepaint(3, rows));
			await vi.advanceTimersByTimeAsync(SEND_ENTER_DELAY_MS);
			expect(writes()).toEqual(['hello', '\r']);

			driver.noteTurnStarted();
			const quitting = driver.quit();
			await vi.advanceTimersByTimeAsync(0);
			expect(writes().at(-1)).toBe('/quit\r');
			triggerExit(0);
			await quitting;
		});
	});

	describe('resubmit()', () => {
		it('writes a bare \\r so a parked prompt gets re-submitted', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			driver.resubmit();
			expect(mockPtyProcess.write).toHaveBeenCalledTimes(1);
			expect(mockPtyProcess.write).toHaveBeenCalledWith('\r');
		});

		it('never re-types the prompt body (avoids a double prompt)', async () => {
			const driver = await makeDriver();
			feed(EDITOR);
			mockPtyProcess.write.mockClear();
			driver.resubmit();
			driver.resubmit();
			// Every write is a bare carriage return, never any text.
			for (const call of mockPtyProcess.write.mock.calls) {
				expect(call[0]).toBe('\r');
			}
		});

		it('is a no-op before start() and after exit', async () => {
			const notStarted = new TuiDriver({ binPath: 'claude', args: [], cwd: '/tmp', env: {} });
			expect(() => notStarted.resubmit()).not.toThrow();

			const driver = await makeDriver();
			triggerExit(0);
			mockPtyProcess.write.mockClear();
			driver.resubmit();
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});
	});

	describe('getScreenTail()', () => {
		it('returns the ANSI-stripped rolling buffer, capped to maxBytes', async () => {
			const driver = await makeDriver();
			feed('\x1b[1mhello\x1b[0m world');
			// ANSI escapes are stripped before buffering.
			expect(driver.getScreenTail()).toBe('hello world');
			// Cap keeps only the trailing bytes.
			expect(driver.getScreenTail(5)).toBe('world');
		});

		it('returns empty string before any data', async () => {
			const driver = await makeDriver();
			expect(driver.getScreenTail()).toBe('');
		});
	});

	describe("'exit' event", () => {
		it('emits exit with the PTY exit code', async () => {
			const driver = await makeDriver();
			const exitHandler = onEvent(driver, 'exit');
			triggerExit(42);
			expect(exitHandler).toHaveBeenCalledWith(42);
		});

		it('emits exit at most once even if onExit fires twice', async () => {
			const driver = await makeDriver();
			const exitHandler = onEvent(driver, 'exit');
			triggerExit(0);
			triggerExit(0);
			expect(exitHandler).toHaveBeenCalledTimes(1);
		});
	});

	describe('quit() (e)', () => {
		useFakeTimersLifecycle();

		it('writes /quit\\r and resolves on natural exit within 2s', async () => {
			const driver = await makeDriver();
			feedEditor();
			const promise = driver.quit();
			expect(mockPtyProcess.write).toHaveBeenCalledWith('/quit\r');
			triggerExit(0);
			await promise;
			expect(mockPtyProcess.kill).not.toHaveBeenCalled();
		});

		it('falls through to SIGTERM after 2s if exit never fires', async () => {
			const driver = await makeDriver();
			feedEditor();
			const promise = driver.quit();
			expect(mockPtyProcess.write).toHaveBeenCalledWith('/quit\r');
			await vi.advanceTimersByTimeAsync(QUIT_GRACE_MS);
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
			// A claude that ignores SIGTERM does not hold the result back for long.
			await vi.advanceTimersByTimeAsync(QUIT_TERM_GRACE_MS);
			await promise;
		});

		it('waits for the exit SIGTERM causes, so claude finishes writing its transcript', async () => {
			const driver = await makeDriver();
			feedEditor();
			let resolved = false;
			const promise = driver.quit().then(() => {
				resolved = true;
			});
			await vi.advanceTimersByTimeAsync(QUIT_GRACE_MS);
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
			// Still shutting down: resolving now would let the next resumed turn
			// read this claude's last rows as its own.
			await vi.advanceTimersByTimeAsync(QUIT_TERM_GRACE_MS / 2);
			expect(resolved).toBe(false);
			triggerExit(0);
			await promise;
			expect(resolved).toBe(true);
		});

		it('terminates instead of typing /quit onto a prompt that was never submitted', async () => {
			const driver = await makeDriver();
			feedEditor();
			const sending = driver.send('summarize the session');
			await vi.advanceTimersByTimeAsync(PROMPT_SETTLE_QUIET_MS);
			await sending;
			mockPtyProcess.write.mockClear();
			const promise = driver.quit({ discardTypedInput: true });
			// "/quit\r" would land after the parked prompt and submit both.
			await vi.advanceTimersByTimeAsync(QUIT_GRACE_MS + QUIT_TERM_GRACE_MS);
			await promise;
			expect(mockPtyProcess.write).not.toHaveBeenCalledWith('/quit\r');
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
		});

		it('still types /quit when nothing was typed, even if asked to discard', async () => {
			const driver = await makeDriver();
			feedEditor();
			const promise = driver.quit({ discardTypedInput: true });
			await vi.advanceTimersByTimeAsync(0);
			expect(mockPtyProcess.write).toHaveBeenCalledWith('/quit\r');
			triggerExit(0);
			await promise;
			expect(mockPtyProcess.kill).not.toHaveBeenCalled();
		});

		it('terminates at once, typing nothing, when claude never reached ready', async () => {
			// No rule knows this dialog, and its default is destructive: the Enter in
			// `/quit\r` would confirm it.
			const driver = new TuiDriver({
				binPath: 'claude',
				args: ['--resume', 'abc'],
				cwd: '/work',
				env: {},
			});
			await driver.start();
			feed(inkFrame(UNKNOWN_DIALOG));
			const timedOut = onEvent(driver, 'ready-timeout');
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
			expect(timedOut).toHaveBeenCalledTimes(1);

			const promise = driver.quit({ discardTypedInput: true });
			await vi.advanceTimersByTimeAsync(0);
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
			triggerExit(0);
			await promise;
			expect(writes()).toEqual([]);
		});

		it('stops the dialog answers when stopped during the boot', async () => {
			const driver = await makeDriver();
			feed(
				inkFrame([
					'  This session is 2h 40m old and 340.9k tokens.',
					'',
					'    1. Resume from summary (instant, recommended)',
					'  ❯ 2. Resume full session as-is',
					"    3. Don't ask again",
					'',
					'  enter to confirm · esc to cancel',
				])
			);
			await vi.advanceTimersByTimeAsync(ADD_DIR_SETTLE_MS);
			const promise = driver.quit();
			await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
			await promise;
			expect(writes()).toEqual([]);
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
		});

		it('terminates at once when neither the editor nor a dialog can be read', async () => {
			// The `/usage` panel replaces the editor and has no option list.
			const driver = await makeDriver();
			feedEditor();
			feed(inkRepaint(3, ['  Current session', '  23% used', '  Esc to close']));
			const promise = driver.quit();
			await vi.advanceTimersByTimeAsync(0);
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
			triggerExit(0);
			await promise;
			expect(writes()).toEqual([]);
		});

		it('is a no-op when called before start()', async () => {
			const driver = new TuiDriver({ binPath: 'claude', args: [], cwd: '/tmp', env: {} });
			await driver.quit();
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
			expect(mockPtyProcess.kill).not.toHaveBeenCalled();
		});

		it('is a no-op when called after exit', async () => {
			const driver = await makeDriver();
			triggerExit(0);
			mockPtyProcess.write.mockClear();
			await driver.quit();
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
			expect(mockPtyProcess.kill).not.toHaveBeenCalled();
		});
	});

	describe('kill() (f)', () => {
		it('sends SIGKILL immediately', async () => {
			const driver = await makeDriver();
			driver.kill();
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGKILL');
		});

		it('sends SIGTERM when asked, so claude can shut down its MCP servers', async () => {
			const driver = await makeDriver();
			driver.kill('SIGTERM');
			expect(mockPtyProcess.kill).toHaveBeenCalledWith('SIGTERM');
		});

		it('is a no-op before start()', () => {
			const driver = new TuiDriver({ binPath: 'claude', args: [], cwd: '/tmp', env: {} });
			driver.kill();
			expect(mockPtyProcess.kill).not.toHaveBeenCalled();
		});

		it('is a no-op after exit', async () => {
			const driver = await makeDriver();
			triggerExit(0);
			mockPtyProcess.kill.mockClear();
			driver.kill();
			expect(mockPtyProcess.kill).not.toHaveBeenCalled();
		});
	});

	// A turn that keeps its own --permission-mode (read-only is `plan`) can meet a
	// permission prompt mid-turn. claude -p refuses what it cannot ask about and the
	// model carries on; a plain "No" in the TUI would end the turn with no reply.
	describe('mid-turn permission prompt (a turn that keeps its own --permission-mode)', () => {
		const RULE = '╌'.repeat(80);
		const OPTION_1 = '1. Yes';
		const OPTION_2 = '2. Yes, and always allow access to plans/ for this session (shift+tab)';
		const FOOTER = 'tab to amend · ctrl+x r to report unwanted prompt · esc to cancel';
		const options = (selected: number, third = '3. No', footer = FOOTER) =>
			[OPTION_1, OPTION_2, third]
				.map((o, i) => (i + 1 === selected ? `❯ ${o}` : `  ${o}`))
				.concat(footer);
		const PROMPT = inkFrame([
			'⏺ Updated plan',
			RULE,
			'   1 # Plan',
			RULE,
			'Do you want to create plan.md?',
			...options(1),
		]);
		const REASON =
			'This turn runs with no one to approve tool calls, so this call was refused. Do not retry it; continue without it.';

		useFakeTimersLifecycle();

		async function makeRefusingDriver(refusePermissionPrompts = true): Promise<TuiDriver> {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: ['--permission-mode', 'plan'],
				cwd: '/work',
				env: {},
				captureScreen: true,
				refusePermissionPrompts,
			});
			await driver.start();
			driver.noteTurnStarted();
			mockPtyProcess.write.mockClear();
			return driver;
		}

		it('moves to "No", opens the amendment, types the reason and sends it', async () => {
			const driver = await makeRefusingDriver();
			const refused = onEvent(driver, 'permission-refused');

			feed(PROMPT);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			feed(inkRepaint(4, options(2)));
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B']);
			feed(inkRepaint(4, options(3)));
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\t']);
			feed(
				inkRepaint(4, options(3, '3. No, and tell Claude what to do differently', 'esc to cancel'))
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\t', REASON]);
			expect(refused).not.toHaveBeenCalled();
			feed(inkRepaint(4, options(3, `3. No, ${REASON}`, 'esc to cancel')));
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\t', REASON, '\r']);
			expect(refused).toHaveBeenCalledWith('Do you want to create plan.md?', REASON, undefined);
		});

		// Tab on a "Yes" opens an amendment to an APPROVAL. The selector must be seen
		// on "No" before Tab, so a key claude never showed taking ends the attempt.
		it('never presses Tab before the screen shows the selector on "No"', async () => {
			await makeRefusingDriver();
			feed(PROMPT);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[B']);
			await vi.advanceTimersByTimeAsync(PERMISSION_REFUSAL_STEP_MS);
			expect(writes()).toEqual(['\x1b[B']);
		});

		it('never presses Enter before the whole reason shows in the field', async () => {
			const driver = await makeRefusingDriver();
			const refused = onEvent(driver, 'permission-refused');
			feed(
				inkFrame([
					'Do you want to create plan.md?',
					'  1. Yes',
					'  2. Yes, always',
					'❯ 3. No',
					FOOTER,
				])
			);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			expect(writes()).toEqual(['\t']);
			feed(
				inkRepaint(4, ['  1. Yes', '  2. Yes, always', '❯ 3. No, and tell Claude', 'esc to cancel'])
			);
			await vi.advanceTimersByTimeAsync(0);
			feed(
				inkRepaint(4, ['  1. Yes', '  2. Yes, always', '❯ 3. No, This turn runs', 'esc to cancel'])
			);
			await vi.advanceTimersByTimeAsync(PERMISSION_REFUSAL_STEP_MS);
			expect(writes()).toEqual(['\t', REASON]);
			expect(refused).not.toHaveBeenCalled();
		});

		it('leaves a prompt alone on a turn that bypasses permissions', async () => {
			await makeRefusingDriver(false);
			feed(PROMPT);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS + PERMISSION_REFUSAL_STEP_MS);
			expect(writes()).toEqual([]);
		});

		it('leaves a prompt that offers no amendment alone', async () => {
			await makeRefusingDriver();
			feed(inkFrame(['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'esc to cancel']));
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS + PERMISSION_REFUSAL_STEP_MS);
			expect(writes()).toEqual([]);
		});

		it('never answers a prompt the conversation only quotes', async () => {
			await makeRefusingDriver();
			feed(
				inkFrame([
					'⏺ The dialog read:',
					'  Do you want to create plan.md?',
					'  ❯ 3. No',
					'  tab to amend · esc to cancel',
					EDITOR_RULE,
					'❯ ',
					EDITOR_RULE,
				])
			);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS + PERMISSION_REFUSAL_STEP_MS);
			expect(writes()).toEqual([]);
		});

		// Standard mode: the caller's permission prompt tool decides each prompt.
		async function makeDecidingDriver(
			answerPermissionPrompt: (view: PermissionPromptView) => Promise<PermissionPromptAnswer>
		): Promise<TuiDriver> {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: [],
				cwd: '/work',
				env: {},
				captureScreen: true,
				refusePermissionPrompts: true,
				answerPermissionPrompt,
			});
			await driver.start();
			driver.noteTurnStarted();
			mockPtyProcess.write.mockClear();
			return driver;
		}

		it('approves with plain "1. Yes" and Enter when the decision allows', async () => {
			const answer = vi.fn(async () => ({ approve: true as const, callId: 'c1' }));
			const driver = await makeDecidingDriver(answer);
			const approved = onEvent(driver, 'permission-approved');

			feed(PROMPT);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			expect(answer).toHaveBeenCalledWith({
				heading: 'Do you want to create plan.md?',
				body: expect.stringContaining('1 # Plan'),
			});
			expect(writes()).toEqual(['\r']);
			expect(approved).toHaveBeenCalledWith('Do you want to create plan.md?', 'c1');
		});

		// "2. Yes, and always allow..." would also approve later calls.
		it('walks up to "1. Yes" and never presses Enter on another "Yes"', async () => {
			const driver = await makeDecidingDriver(async () => ({ approve: true }));
			const approved = onEvent(driver, 'permission-approved');

			feed(inkFrame(['⏺ Updated plan', RULE, 'Do you want to create plan.md?', ...options(3)]));
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			expect(writes()).toEqual(['\x1b[A']);
			feed(inkRepaint(4, options(2)));
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual(['\x1b[A', '\x1b[A']);
			expect(approved).not.toHaveBeenCalled();
			feed(inkRepaint(4, options(1)));
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual(['\x1b[A', '\x1b[A', '\r']);
			expect(approved).toHaveBeenCalled();
		});

		it("refuses with the decision's own reason", async () => {
			const reason = 'The user refused this tool call.';
			const driver = await makeDecidingDriver(async () => ({
				approve: false,
				reason,
				callId: 'c1',
			}));
			const refused = onEvent(driver, 'permission-refused');

			feed(PROMPT);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			feed(inkRepaint(4, options(2)));
			await vi.advanceTimersByTimeAsync(0);
			feed(inkRepaint(4, options(3)));
			await vi.advanceTimersByTimeAsync(0);
			feed(
				inkRepaint(4, options(3, '3. No, and tell Claude what to do differently', 'esc to cancel'))
			);
			await vi.advanceTimersByTimeAsync(0);
			feed(inkRepaint(4, options(3, `3. No, ${reason}`, 'esc to cancel')));
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual(['\x1b[B', '\x1b[B', '\t', reason, '\r']);
			expect(refused).toHaveBeenCalledWith('Do you want to create plan.md?', reason, 'c1');
		});

		// The decision belongs to the prompt it was asked about. A person can
		// take minutes; by then claude may show another prompt.
		it('sends no key for a decision once its prompt has been replaced', async () => {
			let decide!: (answer: PermissionPromptAnswer) => void;
			const answer = vi.fn(
				() =>
					new Promise<PermissionPromptAnswer>((resolve) => {
						decide = resolve;
					})
			);
			await makeDecidingDriver(answer);

			feed(PROMPT);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			expect(answer).toHaveBeenCalledTimes(1);
			feed(inkFrame(['⏺ Updated plan', RULE, 'Do you want to create other.md?', ...options(1)]));
			decide({ approve: true });
			await vi.advanceTimersByTimeAsync(0);
			expect(writes()).toEqual([]);
			await vi.advanceTimersByTimeAsync(PERMISSION_CHECK_SETTLE_MS);
			expect(answer).toHaveBeenCalledTimes(2);
			expect(answer).toHaveBeenLastCalledWith(
				expect.objectContaining({ heading: 'Do you want to create other.md?' })
			);
		});
	});

	describe('getScreenCapture()', () => {
		async function makeCapturingDriver(): Promise<TuiDriver> {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: [],
				cwd: '/tmp',
				env: { HOME: '/home/test' },
				captureScreen: true,
			});
			await driver.start();
			return driver;
		}

		it('stays empty when captureScreen is not set', async () => {
			// Run mode never asks for the capture, and paying to concatenate every byte
			// of a long session would be pure overhead there.
			const driver = await makeDriver();
			feed('some output\r\n');
			expect(driver.getScreenCapture()).toBe('');
		});

		it('ACCUMULATES across paints instead of replacing', async () => {
			// Required by statusMode's /usage retry (#1595): a re-sent /usage
			// appends its panel rather than replacing the previous one, and parseUsage
			// resolves that by anchoring on the LAST `Current session` header. If this
			// ever becomes a per-paint snapshot, the retry still "works" but silently
			// loses claude's differential repaints - the ones that carry only changed
			// cells and no section header - and every retry parses to null.
			const driver = await makeCapturingDriver();
			feed('first panel');
			feed(' second panel');
			expect(driver.getScreenCapture()).toBe('first panel second panel');
		});

		it('keeps raw ANSI rather than the stripped line stream', async () => {
			// Why statusMode parses this instead of the 'line' events: heavier /usage
			// panels paint by cursor-addressing with no line feeds, so the newline
			// -delimited stream is empty while the panel is fully present here.
			const driver = await makeCapturingDriver();
			feed('\u001b[2J\u001b[H23% used');
			expect(driver.getScreenCapture()).toContain('\u001b[2J');
			expect(driver.getScreenCapture()).toContain('23% used');
		});
	});
	// ── inject() / chat steering ───────────────────────────────────────────────
	describe('inject (chat steering)', () => {
		const RULE = '\u2500'.repeat(120);
		// A screen with the input editor drawn. Steering types only when this is
		// what the replayed grid shows.
		const EDITOR_FRAME = `\u001b[2J\u001b[H${RULE}\r\n\u276f\r\n${RULE}\r\n`;
		// A permission prompt. Note the editor box is gone, which is what the gate
		// keys on.
		const DIALOG_FRAME =
			`\u001b[2J\u001b[H Do you want to create x.txt?\r\n \u276f 1. Yes\r\n   3. No\r\n` +
			` Esc to cancel \u00b7 Tab to amend\r\n`;

		// The global beforeEach only clears CALLS, not the implementation, so the echo
		// simulator below would otherwise leak into every later test in the file.
		afterEach(() => {
			mockPtyProcess.write.mockImplementation(() => {});
		});

		/**
		 * Make the mocked PTY behave like the real TUI for the one behaviour inject()
		 * depends on: claude REPAINTS the composer with whatever has been typed. Without
		 * an echo the injection correctly refuses with `echo-missing`, so a test that
		 * expects a submit has to simulate the repaint.
		 */
		function simulateEditorEcho(): void {
			let typed = '';
			mockPtyProcess.write.mockImplementation((chunk: string) => {
				if (chunk === '\r') return;
				typed += chunk;
				// claude indents every continuation row of the composer by two cells.
				const drawn = typed.replaceAll('\n', '\r\n  ');
				feed(`\u001b[2J\u001b[H${RULE}\r\n\u276f ${drawn}\r\n${RULE}\r\n`);
			});
		}

		async function makeSteerableDriver(): Promise<TuiDriver> {
			const driver = new TuiDriver({
				binPath: 'claude',
				args: [],
				cwd: '/tmp',
				env: { HOME: '/home/test' },
			});
			await driver.start();
			return driver;
		}

		/** quit() types `/quit` only once `ready` has fired. Real timers here. */
		async function makeReadySteerableDriver(): Promise<TuiDriver> {
			const driver = await makeSteerableDriver();
			const readyHandler = onEvent(driver, 'ready');
			feed(EDITOR_FRAME);
			await vi.waitFor(() => expect(readyHandler).toHaveBeenCalled());
			return driver;
		}

		it('types the text and submits with exactly ONE Enter', async () => {
			// The retry burst send() uses is safe on a cold start and dangerous here:
			// mid-turn a dialog can be on screen and each extra tap is another chance
			// to accept it.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();

			const outcome = await driver.inject('go left');

			expect(outcome).toEqual({ submitted: true, typed: 'go left' });
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes.filter((w) => w === '\r')).toHaveLength(1);
			expect(writes.join('')).toContain('go left');
		});

		it('closes an emoji picker the steer opened with one Escape before its Enter', async () => {
			// Measured live: the Enter chose the emoji and never submitted, so the steer
			// was lost; one Escape closed the picker without interrupting the turn.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			let typed = '';
			let pickerOpen = false;
			mockPtyProcess.write.mockImplementation((chunk: string) => {
				if (chunk === '\r') return;
				if (chunk === '\u001b') pickerOpen = false;
				else {
					typed += chunk;
					pickerOpen = /\s:\w+$/.test(typed);
				}
				const picker = pickerOpen ? `    \u{1F604}   :smile:\r\n` : '';
				feed(`\u001b[2J\u001b[H${picker}${RULE}\r\n\u276f ${typed}\r\n${RULE}\r\n`);
			});

			const outcome = await driver.inject('also end with :smile');

			expect(outcome).toEqual({ submitted: true, typed: 'also end with :smile' });
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes.slice(-2)).toEqual(['\u001b', '\r']);
		});

		it('refuses, without typing, a steer claude would run as a command', async () => {
			// Measured live: a steer of `exit` was delivered and quit the TUI mid-turn.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();

			for (const text of ['exit', '/compact', '!ls']) {
				const outcome = await driver.inject(text);
				expect(outcome).toMatchObject({ submitted: false, refusal: 'editor-unavailable' });
			}
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it('moves to the line start before submitting a steer that ends in a backslash', async () => {
			// Measured live: Enter right after `\` added a line break and dropped the `\`.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();

			const outcome = await driver.inject('the path is C:\\temp\\');

			expect(outcome).toMatchObject({ submitted: true });
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes.at(-1)).toBe('\u0001\r');
		});

		it('sends no Escape when no picker painted, as mid-turn it would interrupt', async () => {
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();

			await driver.inject('try the flag :zzqq');

			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes).not.toContain('\u001b');
			expect(writes.at(-1)).toBe('\r');
		});

		it('serializes concurrent injections so two steers never share one editor', async () => {
			// Measured live: two steers sent together were typed back to back before
			// either Enter, and claude received ONE merged message.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();

			const [first, second] = await Promise.all([
				driver.inject('first steer'),
				driver.inject('second steer'),
			]);

			expect(first.submitted).toBe(true);
			expect(second.submitted).toBe(true);
			// Ordering, not an exact list: earlier send() tests leave retry-Enter timers
			// that can still tap the shared mock PTY.
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes.filter((w) => w !== '\r')).toEqual(['first steer', 'second steer']);
			const firstAt = writes.indexOf('first steer');
			const secondAt = writes.indexOf('second steer');
			const firstEnterAt = writes.indexOf('\r', firstAt);
			expect(firstEnterAt).toBeGreaterThan(firstAt);
			expect(firstEnterAt).toBeLessThan(secondAt);
		});

		it('types normalized text: CR/CRLF become LF and tabs become spaces', async () => {
			// A `\r` in the body is the Enter key and would submit half the message;
			// a `\t` is the Tab key. Measured live: claude records a tab as four
			// spaces, so `typed` is also what the verdict has to be matched against.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();

			const outcome = await driver.inject('line one\r\nline two\rcol1\tcol2');

			expect(outcome).toEqual({ submitted: true, typed: 'line one\nline two\ncol1    col2' });
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			// The only CR written is the single submitting Enter.
			expect(writes.filter((w) => w.includes('\r'))).toEqual(['\r']);
			expect(writes.join('')).not.toContain('\t');
		});

		it('refuses without typing anything when a dialog owns the keyboard', async () => {
			// Measured consequence of getting this wrong: one Enter on a live
			// permission prompt selected "1. Yes" and wrote the file, and the user's
			// message never reached the transcript at all.
			const driver = await makeSteerableDriver();
			feed(DIALOG_FRAME);
			mockPtyProcess.write.mockClear();

			const outcome = await driver.inject('rename it instead');

			expect(outcome.submitted).toBe(false);
			expect(outcome.refusal).toBe('blocking-dialog');
			expect(outcome.detail).toBe('a permission prompt');
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it('refuses an unknown screen with no editor box and no known dialog', async () => {
			const driver = await makeSteerableDriver();
			feed('\u001b[2J\u001b[H Something new entirely\r\n');
			mockPtyProcess.write.mockClear();

			const outcome = await driver.inject('anything');

			expect(outcome.submitted).toBe(false);
			expect(outcome.refusal).toBe('editor-unavailable');
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it('stops typing a long steer into a dialog that opened mid-type', async () => {
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			mockPtyProcess.write.mockImplementation(() => feed(DIALOG_FRAME));

			const outcome = await driver.inject('d'.repeat(PROMPT_CHUNK_MAX_BYTES * 3));

			expect(outcome).toMatchObject({ submitted: false, refusal: 'blocking-dialog' });
			expect(writes()).toEqual(['d'.repeat(PROMPT_CHUNK_MAX_BYTES)]);
		});

		it('refuses after the PTY has exited', async () => {
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			triggerExit(0);
			mockPtyProcess.write.mockClear();

			const outcome = await driver.inject('go left');

			expect(outcome).toEqual({ submitted: false, refusal: 'tui-exited' });
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it('does NOT wait for a quiet screen', async () => {
			// send() waits for PROMPT_SETTLE_QUIET_MS of silence, which mid-response
			// never arrives - it would burn the full PROMPT_SETTLE_MAX_MS and then type
			// anyway. Constant output here would hang that path.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			simulateEditorEcho();
			const noisy = setInterval(() => feed('\u001b[K'), 5);
			try {
				const started = Date.now();
				const outcome = await driver.inject('go left');
				expect(outcome.submitted).toBe(true);
				expect(Date.now() - started).toBeLessThan(PROMPT_SETTLE_MAX_MS);
			} finally {
				clearInterval(noisy);
			}
		});

		it('refuses at the Enter when a dialog replaced the editor mid-type, even with the text in scrollback', async () => {
			// The gate passed, then a permission prompt opened while the steer was
			// being typed. The transcript above it already quotes the steer, so a
			// whole-screen echo search "finds" it - and the Enter would select
			// "1. Yes".
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			mockPtyProcess.write.mockImplementation((chunk: string) => {
				if (chunk === '\r') return;
				feed(`\u001b[2J\u001b[H\u276f yes go ahead\r\n${DIALOG_FRAME.slice(7)}`);
			});

			const outcome = await driver.inject('yes go ahead');

			expect(outcome.submitted).toBe(false);
			expect(outcome.refusal).toBe('blocking-dialog');
		});

		it('looks for the echo INSIDE the editor box, not anywhere on screen', async () => {
			// A short steer is usually in the transcript already. If the editor box
			// itself stayed empty, the keystrokes went somewhere else.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			mockPtyProcess.write.mockImplementation((chunk: string) => {
				if (chunk === '\r') return;
				feed(
					`\u001b[2J\u001b[H\u276f stop\r\n\u23fa Stopping.\r\n${RULE}\r\n\u276f\r\n${RULE}\r\n`
				);
			});

			const outcome = await driver.inject('stop');

			// Refused means no Enter was pressed: inject() only reports a submit after
			// writing it. (The shared mock PTY also collects stray taps from other
			// tests' drivers, so a raw '\r' count would be noise.)
			expect(outcome).toMatchObject({ submitted: false, refusal: 'echo-missing' });
		});

		it('clears an earlier refused steer from the editor before typing the next one', async () => {
			// A refusal after typing leaves the text in the editor; typing behind it
			// would submit both as one message.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			let editor = '';
			let echo = false;
			mockPtyProcess.write.mockImplementation((chunk: string) => {
				if (chunk === '\r') return;
				if (chunk.startsWith('\u0015')) editor = '';
				else editor += chunk;
				feed(`\u001b[2J\u001b[H${RULE}\r\n\u276f ${echo ? editor : ''}\r\n${RULE}\r\n`);
			});

			const first = await driver.inject('go left');
			expect(first).toMatchObject({ submitted: false, refusal: 'echo-missing' });

			echo = true;
			const second = await driver.inject('go right');

			expect(second).toEqual({ submitted: true, typed: 'go right' });
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			const clearAt = writes.findIndex((w) => w.startsWith('\u0015'));
			const typeAt = writes.findIndex((w) => w.includes('go right'));
			expect(clearAt).toBeGreaterThan(-1);
			expect(clearAt).toBeLessThan(typeAt);
		});

		it('submits a multi-line steer that grows the editor box', async () => {
			// The pre-Enter check re-requires the box, and a steer with a newline makes
			// it taller than one row. A one-row-only box check would refuse every one.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();

			const outcome = await driver.inject('first do this\nthen do that');

			expect(outcome).toEqual({ submitted: true, typed: 'first do this\nthen do that' });
		});

		it('never types an escape or control key, and reports what it did type', async () => {
			// ESC mid-turn interrupts claude. The typed text is also what the verdict
			// is matched against, so it must be the cleaned text.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();

			const outcome = await driver.inject('go\u001b[A left\u001b');

			expect(outcome).toEqual({ submitted: true, typed: 'go left' });
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes.join('')).not.toContain('\u001b');
		});

		it('refuses a steer with nothing printable left, without typing or pressing Enter', async () => {
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();

			const outcome = await driver.inject('\u001b[A\u0003 ');

			expect(outcome).toMatchObject({ submitted: false, refusal: 'echo-missing' });
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it("cancels send()'s pending submit taps before typing", async () => {
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			const cancel = vi.spyOn(driver, 'cancelSubmitRetries');
			simulateEditorEcho();

			await driver.inject('go left');

			expect(cancel).toHaveBeenCalled();
		});

		it('refuses as not-running once shutdown has begun, without typing', async () => {
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			driver.beginShutdown();

			const outcome = await driver.inject('go left');

			expect(outcome).toMatchObject({ submitted: false, refusal: 'not-running' });
			expect(mockPtyProcess.write).not.toHaveBeenCalled();
		});

		it('quit() stops an in-flight steer before its Enter and clears it before typing /quit', async () => {
			// Without this, `/quit\r` is appended to the half-typed steer and claude
			// receives "<steer>/quit" as one message.
			const driver = await makeReadySteerableDriver();
			mockPtyProcess.write.mockClear();
			let typed = '';
			mockPtyProcess.write.mockImplementation((chunk: string) => {
				if (chunk === '\r' || chunk === '/quit\r') return;
				typed = chunk.startsWith('\u0015') ? '' : typed + chunk;
				feed(`\u001b[2J\u001b[H${RULE}\r\n\u276f ${typed}\r\n${RULE}\r\n`);
			});

			const steering = driver.inject('b'.repeat(PROMPT_CHUNK_MAX_BYTES * 4));
			// Quit once the steer is partway in, which is the race being fixed.
			await vi.waitFor(() => expect(typed.length).toBeGreaterThan(0));
			const quitting = driver.quit();
			const outcome = await steering;
			await vi.waitFor(() => expect(mockPtyProcess.write).toHaveBeenCalledWith('/quit\r'));
			triggerExit(0);
			await quitting;

			expect(outcome).toMatchObject({ submitted: false, refusal: 'not-running' });
			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			const clearAt = writes.findIndex((w) => w.startsWith('\u0015'));
			const quitAt = writes.indexOf('/quit\r');
			expect(clearAt).toBeGreaterThanOrEqual(0);
			expect(quitAt).toBeGreaterThan(clearAt);
		});

		it('quit() terminates instead of typing /quit when an unsent steer will not clear', async () => {
			const driver = await makeReadySteerableDriver();
			mockPtyProcess.write.mockClear();
			// An editor that ignores Ctrl+U: the steer stays on screen.
			let typed = '';
			mockPtyProcess.write.mockImplementation((chunk: string) => {
				if (chunk === '\r' || chunk.startsWith('\u0015')) return;
				typed += chunk;
				feed(`\u001b[2J\u001b[H${RULE}\r\n\u276f ${typed}\r\n${RULE}\r\n`);
			});

			const steering = driver.inject('c'.repeat(PROMPT_CHUNK_MAX_BYTES * 4));
			await vi.waitFor(() => expect(typed.length).toBeGreaterThan(0));
			const quitting = driver.quit();
			await steering;
			await vi.waitFor(() => {
				expect(mockPtyProcess.write.mock.calls.some((c) => String(c[0]).startsWith('\u0015'))).toBe(
					true
				);
			});
			// Give the clear time to be read back and the /quit decision to be made.
			await new Promise((resolve) => setTimeout(resolve, 600));
			triggerExit(0);
			await quitting;

			const writes = mockPtyProcess.write.mock.calls.map((c) => c[0] as string);
			expect(writes).not.toContain('/quit\r');
		});

		it('types a multi-KB steer in paced chunks, never one write', async () => {
			// Not a startup concern: a macOS PTY holds 1,022 unread bytes and claude
			// discards what is queued at a flush, so a single large write loses whole
			// queues whenever it happens.
			const driver = await makeSteerableDriver();
			feed(EDITOR_FRAME);
			mockPtyProcess.write.mockClear();
			simulateEditorEcho();
			const long = 'a'.repeat(3000);

			const outcome = await driver.inject(long);

			expect(outcome.submitted).toBe(true);
			const bodyWrites = mockPtyProcess.write.mock.calls
				.map((c) => c[0] as string)
				.filter((w) => w !== '\r');
			expect(bodyWrites.length).toBeGreaterThan(1);
			for (const w of bodyWrites) {
				expect(Buffer.byteLength(w, 'utf8')).toBeLessThanOrEqual(PROMPT_CHUNK_MAX_BYTES);
			}
			expect(bodyWrites.join('')).toBe(long);
		});
	});
});
