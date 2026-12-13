import { createRef } from 'react';
import { render, act } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
	XTerminal,
	MAX_ORPHANED_RESTORE_ENTRIES,
	MAX_ORPHANED_RESTORE_BYTES,
	__getOrphanedRestoreStatsForTests,
	__resetOrphanedRestoreWritesForTests,
	type XTerminalHandle,
} from '../../../renderer/components/XTerminal';
import type { Theme } from '../../../shared/theme-types';
import {
	TERMINAL_SCROLLBACK_MAX_SAVE_WAIT_MS,
	TERMINAL_SCROLLBACK_SAVE_DELAY_MS,
} from '../../../shared/terminalScrollback';

const { mockTerminalInstances, mockSerialize } = vi.hoisted(() => ({
	mockTerminalInstances: [] as Array<{ write: ReturnType<typeof vi.fn> }>,
	mockSerialize: vi.fn(),
}));

vi.mock('@xterm/addon-fit', () => ({
	FitAddon: class {
		fit = vi.fn();
	},
}));

vi.mock('@xterm/addon-search', () => ({
	SearchAddon: class {
		findNext = vi.fn().mockReturnValue(false);
		findPrevious = vi.fn().mockReturnValue(false);
	},
}));

vi.mock('@xterm/addon-unicode11', () => ({
	Unicode11Addon: class {},
}));

vi.mock('@xterm/addon-serialize', () => ({
	SerializeAddon: class {
		serialize = mockSerialize;
	},
}));

vi.mock('@xterm/addon-webgl', () => ({
	WebglAddon: class {
		onContextLoss = vi.fn();
		dispose = vi.fn();
	},
}));

vi.mock('@xterm/xterm', () => ({
	Terminal: class {
		rows = 24;
		cols = 80;
		options: Record<string, unknown>;
		unicode = { activeVersion: '' };
		buffer = { active: { length: 0, getLine: vi.fn() } };

		constructor(options: Record<string, unknown>) {
			this.options = options;
			mockTerminalInstances.push(this);
		}

		parser = { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) };

		loadAddon = vi.fn();
		registerLinkProvider = vi.fn(() => ({ dispose: vi.fn() }));
		attachCustomKeyEventHandler = vi.fn();
		open = vi.fn();
		// Completes the parse at once by default; a test can defer the callback to model xterm's async parse.
		write = vi.fn((_data: string, callback?: () => void) => callback?.());
		focus = vi.fn();
		clear = vi.fn();
		scrollToBottom = vi.fn();
		refresh = vi.fn();
		dispose = vi.fn();
		onTitleChange = vi.fn(() => ({ dispose: vi.fn() }));
		onData = vi.fn(() => ({ dispose: vi.fn() }));
		getSelection = vi.fn(() => '');
		onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
	},
}));

const theme = {
	id: 'dark',
	name: 'Dark',
	mode: 'dark',
	colors: {
		bgMain: '#111111',
		textMain: '#eeeeee',
		accent: '#00aaff',
		accentDim: '#004466',
		border: '#222222',
	},
} as unknown as Theme;

const KEY = 'agent-1-terminal-tab-1';

/** Capture the PTY data listener so tests can push output at the terminal. */
let emitPtyData: (sid: string, data: string) => void;

function writtenText(): string[] {
	return mockTerminalInstances[0].write.mock.calls.map((call) => call[0] as string);
}

async function flushPromises() {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

describe('XTerminal scrollback persistence', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		__resetOrphanedRestoreWritesForTests();
		mockTerminalInstances.length = 0;
		mockSerialize.mockReset();
		mockSerialize.mockReturnValue('SNAPSHOT');
		window.maestro.process.onData = vi.fn((listener) => {
			emitPtyData = listener;
			return () => {};
		});
		window.maestro.process.resize = vi.fn().mockResolvedValue(true);
		window.maestro.terminalScrollback.load = vi.fn().mockResolvedValue(null);
		window.maestro.terminalScrollback.save = vi.fn().mockResolvedValue(true);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('writes restored history before output that arrived while it loaded', async () => {
		let resolveLoad: (value: string | null) => void = () => {};
		window.maestro.terminalScrollback.load = vi.fn(
			() => new Promise<string | null>((resolve) => (resolveLoad = resolve))
		);
		const ref = createRef<XTerminalHandle>();
		render(
			<XTerminal ref={ref} sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />
		);

		ref.current!.write('Starting terminal...');
		act(() => emitPtyData(KEY, 'new prompt $ '));
		expect(writtenText()).toEqual([]);

		resolveLoad('old history');
		await flushPromises();

		const writes = writtenText();
		expect(window.maestro.terminalScrollback.load).toHaveBeenCalledWith(KEY);
		expect(writes[0]).toMatch(/^old history/);
		expect(writes[0]).toContain('restored from previous session');
		expect(writes.slice(1)).toEqual(['Starting terminal...', 'new prompt $ ']);

		// Output held back during the restore still gets saved.
		act(() => vi.advanceTimersByTime(TERMINAL_SCROLLBACK_SAVE_DELAY_MS));
		expect(window.maestro.terminalScrollback.save).toHaveBeenCalledTimes(1);
	});

	it('drops the stale restore and pre-clear output when cleared mid-restore', async () => {
		let resolveLoad: (value: string | null) => void = () => {};
		window.maestro.terminalScrollback.load = vi.fn(
			() => new Promise<string | null>((resolve) => (resolveLoad = resolve))
		);
		const ref = createRef<XTerminalHandle>();
		render(
			<XTerminal ref={ref} sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />
		);

		act(() => emitPtyData(KEY, 'before clear'));
		act(() => ref.current!.clear());
		act(() => emitPtyData(KEY, 'after clear'));

		resolveLoad('old history');
		await flushPromises();

		expect(writtenText()).toEqual(['after clear']);

		// The cleared buffer is saved, so the pre-clear snapshot cannot come back on restart.
		act(() => vi.advanceTimersByTime(TERMINAL_SCROLLBACK_SAVE_DELAY_MS));
		expect(window.maestro.terminalScrollback.save).toHaveBeenCalledTimes(1);
	});

	it('does not save a partial buffer when unmounted before restored writes parse', async () => {
		let resolveLoad: (value: string | null) => void = () => {};
		window.maestro.terminalScrollback.load = vi.fn(
			() => new Promise<string | null>((resolve) => (resolveLoad = resolve))
		);
		const parseCallbacks: Array<() => void> = [];
		const ref = createRef<XTerminalHandle>();
		const view = render(
			<XTerminal ref={ref} sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />
		);
		// xterm parses writes asynchronously: hold each callback until the test releases it.
		mockTerminalInstances[0].write.mockImplementation((_data: string, callback?: () => void) => {
			if (callback) parseCallbacks.push(callback);
		});

		resolveLoad('old history');
		await flushPromises();
		act(() => emitPtyData(KEY, 'output during parse'));
		act(() => view.unmount());

		// The unmount flush must not serialize the buffer while the restore is still parsing.
		act(() => vi.advanceTimersByTime(TERMINAL_SCROLLBACK_SAVE_DELAY_MS));
		expect(window.maestro.terminalScrollback.save).not.toHaveBeenCalled();
	});

	it('hands output held back by an unmount mid-restore to the next mount', async () => {
		const loads: Array<(value: string | null) => void> = [];
		window.maestro.terminalScrollback.load = vi.fn(
			() => new Promise<string | null>((resolve) => loads.push(resolve))
		);
		const first = render(
			<XTerminal sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />
		);
		act(() => emitPtyData(KEY, 'held output'));
		act(() => first.unmount());

		// The first load resolves after the unmount; the next mount then restores the tab.
		loads[0]('old history');
		await flushPromises();
		render(<XTerminal sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />);
		loads[1]('old history');
		await flushPromises();

		const writes = mockTerminalInstances[1].write.mock.calls.map((call) => call[0] as string);
		expect(writes[0]).toMatch(/^old history/);
		expect(writes[1]).toBe('held output');
	});

	it('writes nothing extra when there is no saved snapshot', async () => {
		render(<XTerminal sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />);
		await flushPromises();
		act(() => emitPtyData(KEY, 'hello'));

		expect(writtenText()).toEqual(['hello']);
	});

	it('saves once after output goes quiet, not once per chunk', async () => {
		render(<XTerminal sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />);
		await flushPromises();

		act(() => emitPtyData(KEY, 'a'));
		act(() => vi.advanceTimersByTime(TERMINAL_SCROLLBACK_SAVE_DELAY_MS - 1));
		act(() => emitPtyData(KEY, 'b'));
		act(() => vi.advanceTimersByTime(TERMINAL_SCROLLBACK_SAVE_DELAY_MS - 1));
		expect(window.maestro.terminalScrollback.save).not.toHaveBeenCalled();

		act(() => vi.advanceTimersByTime(1));
		expect(window.maestro.terminalScrollback.save).toHaveBeenCalledTimes(1);
		expect(window.maestro.terminalScrollback.save).toHaveBeenCalledWith(KEY, 'SNAPSHOT');
		expect(mockSerialize).toHaveBeenCalledWith(
			expect.objectContaining({ excludeAltBuffer: true, excludeModes: true })
		);
	});

	it('still saves within the max wait when output never goes quiet', async () => {
		render(<XTerminal sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />);
		await flushPromises();

		const step = TERMINAL_SCROLLBACK_SAVE_DELAY_MS / 2;
		for (let elapsed = 0; elapsed < TERMINAL_SCROLLBACK_MAX_SAVE_WAIT_MS; elapsed += step) {
			act(() => emitPtyData(KEY, 'tick'));
			act(() => vi.advanceTimersByTime(step));
		}

		expect(window.maestro.terminalScrollback.save).toHaveBeenCalledTimes(1);
	});

	it('flushes a pending save on beforeunload', async () => {
		render(<XTerminal sessionId={KEY} theme={theme} fontFamily="Menlo" persistScrollback />);
		await flushPromises();

		act(() => emitPtyData(KEY, 'output'));
		window.dispatchEvent(new Event('beforeunload'));

		expect(window.maestro.terminalScrollback.save).toHaveBeenCalledTimes(1);
	});

	it('neither loads nor saves without persistScrollback', async () => {
		render(<XTerminal sessionId={KEY} theme={theme} fontFamily="Menlo" />);
		await flushPromises();

		act(() => emitPtyData(KEY, 'output'));
		act(() => vi.advanceTimersByTime(TERMINAL_SCROLLBACK_MAX_SAVE_WAIT_MS));

		expect(writtenText()).toEqual(['output']);
		expect(window.maestro.terminalScrollback.load).not.toHaveBeenCalled();
		expect(window.maestro.terminalScrollback.save).not.toHaveBeenCalled();
	});

	it('caps orphanedRestoreWrites FIFO by max 16 entries and 512 KB total bytes', async () => {
		const loads: Array<(value: string | null) => void> = [];
		window.maestro.terminalScrollback.load = vi.fn(
			() => new Promise<string | null>((resolve) => loads.push(resolve))
		);

		// Create 20 terminals that each unmount mid-restore with held writes -> FIFO cap to 16 entries
		for (let i = 0; i < MAX_ORPHANED_RESTORE_ENTRIES + 4; i++) {
			const sid = `agent-${i}-terminal-tab-1`;
			const view = render(
				<XTerminal sessionId={sid} theme={theme} fontFamily="Menlo" persistScrollback />
			);
			act(() => emitPtyData(sid, `held-${i}`));
			act(() => view.unmount());
			loads[i](null);
			await flushPromises();
		}

		expect(__getOrphanedRestoreStatsForTests().entries).toBe(MAX_ORPHANED_RESTORE_ENTRIES);

		// Now push large 100 KB chunks (50,000 UTF-16 chars = 100,000 bytes) across 8 terminals -> stays <= 512 KB
		const bigChunk = 'a'.repeat(50_000);
		for (let i = 0; i < 8; i++) {
			const sid = `big-${i}-terminal-tab-1`;
			const view = render(
				<XTerminal sessionId={sid} theme={theme} fontFamily="Menlo" persistScrollback />
			);
			act(() => emitPtyData(sid, bigChunk));
			act(() => view.unmount());
			loads[loads.length - 1](null);
			await flushPromises();
		}

		const stats = __getOrphanedRestoreStatsForTests();
		expect(stats.bytes).toBeLessThanOrEqual(MAX_ORPHANED_RESTORE_BYTES);
		expect(stats.entries).toBeLessThanOrEqual(MAX_ORPHANED_RESTORE_ENTRIES);
		expect(stats.entries).toBeGreaterThan(0);
	});
});
