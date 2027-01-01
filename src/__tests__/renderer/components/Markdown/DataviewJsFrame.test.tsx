/**
 * DataviewJsFrame (D4, DV-11, DEV-5): the host of one `dataviewjs` block. These tests drive the `<webview>`
 * the way Electron would (dom-ready, ipc-message, render-process-gone, did-fail-load) and check what the
 * host does with it: the tag carries only `partition` and `src`; every guest message is validated; DQL and
 * file reads go to main only within a run and a few at a time; links and tasks route like DataviewBlock's;
 * the 5 s watchdog and a crash replace the guest and stop on that block; changes re-run the script.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
	DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT,
	DataviewJsFrame,
} from '../../../../renderer/components/Markdown/components/DataviewJsFrame';
import type { DataviewDocumentScope } from '../../../../renderer/components/Markdown/components/DataviewDocumentContext';
import {
	DATAVIEW_GUEST_URL,
	DATAVIEW_JS_MAX_FRAME_HEIGHT,
	DATAVIEW_JS_INDEX_TIMEOUT_MS,
	DATAVIEW_JS_RUN_TIMEOUT_MS,
	SANDBOX_TO_GUEST_CHANNEL,
	SANDBOX_TO_HOST_CHANNEL,
	SANDBOX_ZOOM_KEY_CHANNEL,
	dataviewGuestPartition,
	type DataviewChangeEvent,
} from '../../../../shared/dataview';
import { PANEL_THEME_CHANNEL } from '../../../../shared/plugins/panel-theme';
import { DATAVIEW_REFRESH_DEBOUNCE_MS } from '../../../../renderer/hooks/file/useLiveDataviewResult';
import { resetDataviewJsGuestSlotsForTests } from '../../../../renderer/services/dataviewJsGuestSlots';
import { clearDataviewBlockRenders } from '../../../../renderer/services/dataviewBlockRenders';
import { clearCachedResources } from '../../../../renderer/hooks/utils/useCachedResource';
import { DataviewBackgroundHost } from '../../../../renderer/components/Markdown/components/DataviewBackgroundHost';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { openUrl } from '../../../../renderer/utils/openUrl';
import { toggleDataviewResultTask } from '../../../../renderer/services/dataviewTaskToggle';
import { mockTheme } from '../../../helpers/mockTheme';
import { snapshotPayload } from '../../../helpers/dataviewFixtureVault';
import {
	DATAVIEW_LOADING_PILL_DELAY_MS,
	DATAVIEW_REFRESH_DIM_OPACITY,
} from '../../../../renderer/components/Markdown/components/DataviewLoading';

vi.mock('../../../../renderer/utils/openUrl', () => ({ openUrl: vi.fn() }));
vi.mock('../../../../renderer/services/dataviewTaskToggle', () => ({
	toggleDataviewResultTask: vi.fn(async () => true),
}));

const ROOT = '/vault';
const NOTE = '/vault/Notes/Note.md';

function snapshotResponse(revision = 1, root = ROOT) {
	const result = snapshotPayload({
		revision,
		files: ['Notes/Note.md', 'Notes/Other.md'],
		folders: ['Notes'],
		stars: [],
		pages: [],
	});
	return { root, sshRemoteId: null, revision, path: 'Notes/Note.md', result };
}

function scope(overrides: Partial<DataviewDocumentScope> = {}): DataviewDocumentScope {
	return {
		filePath: NOTE,
		agentId: 'agent-1',
		openLink: vi.fn(),
		toggleOwnTask: vi.fn(async () => true),
		...overrides,
	};
}

// --- IntersectionObserver the test controls ---------------------------------------------------------

const observers: ControlledIntersectionObserver[] = [];

class ControlledIntersectionObserver {
	constructor(readonly callback: IntersectionObserverCallback) {
		observers.push(this);
	}
	observe() {}
	unobserve() {}
	disconnect() {
		const index = observers.indexOf(this);
		if (index >= 0) observers.splice(index, 1);
	}
	takeRecords() {
		return [];
	}
}

function setNear(near: boolean, observer?: ControlledIntersectionObserver) {
	act(() => {
		for (const target of observer ? [observer] : [...observers]) {
			target.callback(
				[{ isIntersecting: near } as IntersectionObserverEntry],
				target as unknown as IntersectionObserver
			);
		}
	});
}

// --- The guest element --------------------------------------------------------------------------------

type FakeGuest = HTMLElement & { send: ReturnType<typeof vi.fn> };

/** The guest element once it (or a new one, past `previous`) is mounted. Timer-free, so fake timers work. */
async function mountedGuest(container: HTMLElement, previous?: Element): Promise<FakeGuest> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const found = container.querySelector('webview');
		if (found && found !== previous) {
			const guest = found as FakeGuest;
			if (!vi.isMockFunction(guest.send)) guest.send = vi.fn();
			return guest;
		}
		await flush();
	}
	throw new Error('no new webview was mounted');
}

function domReady(guest: Element) {
	act(() => {
		guest.dispatchEvent(new Event('dom-ready'));
	});
}

function guestSays(guest: Element, message: unknown, channel = SANDBOX_TO_HOST_CHANNEL) {
	act(() => {
		const event = new Event('ipc-message');
		Object.assign(event, { channel, args: [message] });
		guest.dispatchEvent(event);
	});
}

function sentToGuest(guest: FakeGuest): Array<Record<string, unknown>> {
	return guest.send.mock.calls
		.filter((call) => call[0] === SANDBOX_TO_GUEST_CHANNEL)
		.map((call) => call[1] as Record<string, unknown>);
}

function runs(guest: FakeGuest) {
	return sentToGuest(guest).filter((message) => message.type === 'run');
}

function lastRun(guest: FakeGuest) {
	const all = runs(guest);
	return all[all.length - 1] as { runId: string; blockId: string; source: string };
}

/** Let resolved IPC promises and their reply hops settle. */
async function flush() {
	await act(async () => {
		for (let i = 0; i < 20; i++) await Promise.resolve();
	});
}

async function startFrame(code = 'dv.paragraph("hi")', doc = scope()) {
	vi.mocked(window.maestro.dataview.jsSnapshot).mockResolvedValue(snapshotResponse());
	const view = render(<DataviewJsFrame code={code} theme={mockTheme} doc={doc} />);
	setNear(true);
	const guest = await mountedGuest(view.container);
	domReady(guest);
	return { view, guest, doc, run: lastRun(guest) };
}

function indexReady(run: { runId: string }) {
	return { type: 'index.ready', runId: run.runId };
}

function done(run: { runId: string; blockId: string }, height = 120) {
	return { type: 'render.done', blockId: run.blockId, runId: run.runId, height };
}

beforeEach(() => {
	vi.clearAllMocks();
	observers.length = 0;
	vi.stubGlobal('IntersectionObserver', ControlledIntersectionObserver);
	resetDataviewJsGuestSlotsForTests();
	clearCachedResources();
	clearDataviewBlockRenders();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('DataviewJsFrame: mounting', () => {
	it('fetches nothing and mounts no guest until the block nears the viewport', () => {
		render(<DataviewJsFrame code="dv.paragraph(1)" theme={mockTheme} doc={scope()} />);
		expect(window.maestro.dataview.jsSnapshot).not.toHaveBeenCalled();
		expect(document.querySelector('webview')).toBeNull();
		expect(document.querySelector('[data-dataview-placeholder]')).not.toBeNull();
	});

	it('sets only the per-root partition and the guest document on the tag', async () => {
		const { guest } = await startFrame();
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledWith({
			filePath: NOTE,
			agentId: 'agent-1',
		});
		expect(guest.getAttribute('partition')).toBe(dataviewGuestPartition(ROOT, null));
		expect(guest.getAttribute('src')).toBe(DATAVIEW_GUEST_URL);
		for (const attribute of [
			'preload',
			'nodeintegration',
			'nodeintegrationinsubframes',
			'webpreferences',
			'allowpopups',
			'disablewebsecurity',
			'plugins',
			'srcdoc',
		]) {
			expect(guest.hasAttribute(attribute), attribute).toBe(false);
		}
	});

	it('shows main refusing the snapshot and mounts no guest', async () => {
		vi.mocked(window.maestro.dataview.jsSnapshot).mockRejectedValue(
			new Error('Dataview: DataviewJS does not run in /vault, a vault that is not trusted.')
		);
		render(<DataviewJsFrame code="dv.paragraph(1)" theme={mockTheme} doc={scope()} />);
		setNear(true);
		await screen.findByText(/a vault that is not trusted/);
		expect(document.querySelector('webview')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull();
	});

	it('keeps a block past the window cap waiting until a guest slot frees', async () => {
		resetDataviewJsGuestSlotsForTests(1);
		vi.mocked(window.maestro.dataview.jsSnapshot).mockResolvedValue(snapshotResponse());
		const first = render(
			<DataviewJsFrame code="dv.paragraph(1)" theme={mockTheme} doc={scope()} />
		);
		const second = render(
			<DataviewJsFrame code="dv.paragraph(2)" theme={mockTheme} doc={scope()} />
		);
		setNear(true);
		await mountedGuest(first.container);
		expect(second.container.querySelector('webview')).toBeNull();
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledTimes(1);

		first.unmount();
		await mountedGuest(second.container);
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledTimes(2);
	});
});

describe('DataviewJsFrame: runs', () => {
	it('sends the theme and one run with the script, the note, and the snapshot once the guest is ready', async () => {
		const { guest, run } = await startFrame('dv.table(["a"], [[1]])');
		expect(guest.send).toHaveBeenCalledWith(PANEL_THEME_CHANNEL, expect.objectContaining({}));
		expect(runs(guest)).toHaveLength(1);
		expect(run).toMatchObject({
			type: 'run',
			source: 'dv.table(["a"], [[1]])',
			thisPath: 'Notes/Note.md',
			snapshot: snapshotResponse().result,
		});
		expect(run.runId).toMatch(/^[\w.:-]+$/);
		expect(run.blockId).toMatch(/^[\w.:-]+$/);
	});

	it('tells the guest the text size around the block, and again when a zoom changes it', async () => {
		// jsdom lays nothing out: stand in for the probe, and for the observer that reports it resized.
		let probeWidth = 140;
		const layout = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (
			this: Element
		) {
			return this.hasAttribute('data-dataview-font-probe') ? probeWidth : 0;
		});
		const resized: Array<() => void> = [];
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(callback: () => void) {
					resized.push(callback);
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			}
		);
		const sizes = (guest: FakeGuest) =>
			guest.send.mock.calls
				.filter((call) => call[0] === PANEL_THEME_CHANNEL)
				.map((call) => (call[1] as { fontSizePx?: number }).fontSizePx);
		const resizeTo = (width: number) => {
			probeWidth = width;
			act(() => resized.forEach((callback) => callback()));
		};
		try {
			const { guest } = await startFrame();
			expect(sizes(guest)).toEqual([14]);
			resizeTo(238);
			expect(sizes(guest)).toEqual([14, 23.8]);
			// Hidden: nothing to measure, so the last size stands.
			resizeTo(0);
			expect(sizes(guest)).toEqual([14, 23.8]);
			expect(runs(guest)).toHaveLength(1);
		} finally {
			layout.mockRestore();
		}
	});

	it('raises a zoom key pressed in the guest on its tag, and nothing else', async () => {
		const { guest, view } = await startFrame();
		const keys: string[] = [];
		const onKeyDown = (event: KeyboardEvent) => keys.push(event.key);
		view.container.addEventListener('keydown', onKeyDown);
		guestSays(guest, '+', SANDBOX_ZOOM_KEY_CHANNEL);
		guestSays(guest, '0', SANDBOX_ZOOM_KEY_CHANNEL);
		guestSays(guest, 'Enter', SANDBOX_ZOOM_KEY_CHANNEL);
		guestSays(guest, { key: '-' }, SANDBOX_ZOOM_KEY_CHANNEL);
		guestSays(guest, '-');
		expect(keys).toEqual(['+', '0']);
	});

	it('keeps the display the guest needs to fill its frame', async () => {
		// Under `block`, Chromium leaves the guest's viewport at 150px and cuts off taller output.
		const { guest } = await startFrame();
		expect(guest.style.display).toBe('flex');
	});

	it('sizes the frame to the reported height, clamped, and drops the placeholder', async () => {
		const { guest, run } = await startFrame();
		expect(document.querySelector('[data-dataview-placeholder]')).not.toBeNull();
		guestSays(guest, done(run, 240.2));
		expect(guest.style.height).toBe('241px');
		expect(document.querySelector('[data-dataview-placeholder]')).toBeNull();

		guestSays(guest, done(run, DATAVIEW_JS_MAX_FRAME_HEIGHT * 3));
		expect(guest.style.height).toBe(`${DATAVIEW_JS_MAX_FRAME_HEIGHT}px`);
	});

	it('ignores an answer to another run or another block', async () => {
		const { guest, run } = await startFrame();
		guestSays(guest, done({ runId: 'run-elsewhere', blockId: run.blockId }));
		guestSays(guest, done({ runId: run.runId, blockId: 'block-elsewhere' }));
		expect(document.querySelector('[data-dataview-placeholder]')).not.toBeNull();
	});

	it("shows a script's error on the block", async () => {
		const { guest, run } = await startFrame();
		guestSays(guest, {
			type: 'render.error',
			blockId: run.blockId,
			runId: run.runId,
			message: 'Evaluation Error: Error: Obsidian API not available in Maestro',
		});
		expect(screen.getByText(/Obsidian API not available in Maestro/)).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull();
	});

	it('runs again when the script changes', async () => {
		const { guest, view, doc } = await startFrame('dv.paragraph(1)');
		view.rerender(<DataviewJsFrame code="dv.paragraph(2)" theme={mockTheme} doc={doc} />);
		expect(runs(guest)).toHaveLength(2);
		expect(lastRun(guest).source).toBe('dv.paragraph(2)');
	});

	it('shows ghost rows with a Calculating pill before the first output', async () => {
		vi.useFakeTimers();
		await startFrame();
		const placeholder = document.querySelector('[data-dataview-placeholder]') as HTMLElement;
		expect(placeholder.getAttribute('aria-label')).toBe('Running DataviewJS');
		expect(placeholder.querySelector('[data-dataview-pill]')).toBeNull();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_LOADING_PILL_DELAY_MS);
		});
		expect(placeholder.querySelector('[data-dataview-pill]')?.textContent).toBe('Calculating');
	});

	it('dims output on screen under a Recalculating pill while a new run is out', async () => {
		const { guest, view, doc, run } = await startFrame('dv.paragraph(1)');
		guestSays(guest, done(run, 120));
		vi.useFakeTimers();
		view.rerender(<DataviewJsFrame code="dv.paragraph(2)" theme={mockTheme} doc={doc} />);
		const second = lastRun(guest);
		expect(second.runId).not.toBe(run.runId);
		// A run that answers at once never dims the output.
		expect(document.querySelector('[data-dataview-pill]')).toBeNull();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_LOADING_PILL_DELAY_MS);
		});
		expect(document.querySelector('[data-dataview-pill]')?.textContent).toBe('Recalculating');
		expect(guest.style.opacity).toBe(String(DATAVIEW_REFRESH_DIM_OPACITY));
		// The old output stays; no skeleton replaces it.
		expect(document.querySelector('[data-dataview-placeholder]')).toBeNull();

		guestSays(guest, done(second, 130));
		expect(document.querySelector('[data-dataview-pill]')).toBeNull();
		expect(guest.style.opacity).toBe('1');
	});

	it('fetches a new snapshot and runs again after a change to its root, debounced', async () => {
		let emit: (event: DataviewChangeEvent) => void = () => {};
		vi.mocked(window.maestro.dataview.onChanged).mockImplementation((handler) => {
			emit = handler;
			return () => {};
		});
		const { guest } = await startFrame();
		vi.useFakeTimers();
		vi.mocked(window.maestro.dataview.jsSnapshot).mockResolvedValue(snapshotResponse(2));

		act(() => emit({ root: '/elsewhere', sshRemoteId: null, revision: 9, changedPaths: [] }));
		act(() => emit({ root: ROOT, sshRemoteId: null, revision: 1, changedPaths: [] }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_REFRESH_DEBOUNCE_MS + 10);
		});
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledTimes(1);

		act(() =>
			emit({ root: ROOT, sshRemoteId: null, revision: 2, changedPaths: ['Notes/Other.md'] })
		);
		act(() =>
			emit({ root: ROOT, sshRemoteId: null, revision: 2, changedPaths: ['Notes/Other.md'] })
		);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_REFRESH_DEBOUNCE_MS + 10);
		});
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledTimes(2);
		expect(runs(guest)).toHaveLength(2);
		expect(lastRun(guest)).toMatchObject({ snapshot: { revision: 2 } });
	});
});

describe('DataviewJsFrame: the watchdog and a dying guest', () => {
	it('replaces a guest that does not answer within 5 s, shows a timeout, and runs nothing until asked', async () => {
		vi.useFakeTimers();
		const { guest, view, run } = await startFrame('while (true) {}');
		guestSays(guest, indexReady(run));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_JS_RUN_TIMEOUT_MS - 1);
		});
		expect(view.container.querySelector('webview')).toBe(guest);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(screen.getByText(/did not finish within 5 seconds/)).toBeTruthy();
		const replacement = await mountedGuest(view.container, guest);
		expect(guest.isConnected).toBe(false);

		// The new guest gets ready but runs nothing, and a late answer from the old run changes nothing.
		domReady(replacement);
		expect(runs(replacement)).toHaveLength(0);
		guestSays(replacement, done(run));
		expect(screen.getByText(/did not finish within 5 seconds/)).toBeTruthy();

		fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
		const fresh = await mountedGuest(view.container, replacement);
		domReady(fresh);
		expect(runs(fresh)).toHaveLength(1);
		expect(screen.queryByText(/did not finish within 5 seconds/)).toBeNull();
	});

	it('gives the index build its own budget, and the script 5 s from its first index.ready only', async () => {
		vi.useFakeTimers();
		const { guest, view, run } = await startFrame('while (true) {}');
		// Still building the index: 5 s is not the limit yet.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_JS_RUN_TIMEOUT_MS * 2);
		});
		expect(view.container.querySelector('webview')).toBe(guest);

		guestSays(guest, indexReady(run));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_JS_RUN_TIMEOUT_MS - 1);
		});
		// A second index.ready (a script posting it) buys no more time.
		guestSays(guest, indexReady(run));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(screen.getByText(/did not finish within 5 seconds/)).toBeTruthy();
	});

	it('stops a guest that never finishes building the index', async () => {
		vi.useFakeTimers();
		const { guest, view } = await startFrame();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_JS_INDEX_TIMEOUT_MS - 1);
		});
		expect(view.container.querySelector('webview')).toBe(guest);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(screen.getByText(/did not finish within 5 seconds/)).toBeTruthy();
	});

	it('never fires after the run answered', async () => {
		vi.useFakeTimers();
		const { guest, view, run } = await startFrame();
		guestSays(guest, done(run));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_JS_RUN_TIMEOUT_MS * 2);
		});
		expect(view.container.querySelector('webview')).toBe(guest);
		expect(screen.queryByText(/did not finish/)).toBeNull();
	});

	it('replaces a guest whose process died, and stops there', async () => {
		const { guest, view } = await startFrame();
		act(() => {
			guest.dispatchEvent(new Event('render-process-gone'));
		});
		expect(screen.getByText(/the sandbox stopped unexpectedly/)).toBeTruthy();
		const replacement = await mountedGuest(view.container, guest);
		domReady(replacement);
		expect(runs(replacement)).toHaveLength(0);
	});

	it('shows a guest document that failed to load, but not a cancelled load', async () => {
		const { guest } = await startFrame();
		act(() => {
			guest.dispatchEvent(
				Object.assign(new Event('did-fail-load'), { errorCode: -3, isMainFrame: true })
			);
		});
		expect(screen.queryByText(/could not load/)).toBeNull();
		act(() => {
			guest.dispatchEvent(
				Object.assign(new Event('did-fail-load'), { errorCode: -6, isMainFrame: true })
			);
		});
		expect(screen.getByText(/the sandbox could not load/)).toBeTruthy();
	});
});

describe('DataviewJsFrame: the bridge', () => {
	it('drops every message parseSandboxMessage refuses, without asking main or answering', async () => {
		const { guest } = await startFrame();
		const before = guest.send.mock.calls.length;
		for (const message of [
			{ type: 'eval', code: 'x' },
			{ type: 'run', runId: 'r', blockId: 'b', source: 'x', thisPath: 'a.md', snapshot: {} },
			{ type: 'io.load', requestId: 'q1', path: '../../etc/passwd' },
			{ type: 'io.load', requestId: 'q2', path: '/etc/passwd' },
			{ type: 'io.load', requestId: 'q3', path: 'C:\\Windows\\win.ini' },
			JSON.parse('{"type":"io.load","requestId":"q4","path":"a.md","__proto__":{"x":1}}'),
			{ type: 'query.dql', requestId: 'q5', source: 'x'.repeat(1024 * 1024 + 1) },
			{ type: 'open.link', kind: 'url', url: 'javascript:alert(1)', newTab: false },
			null,
			'render.done',
		]) {
			guestSays(guest, message);
		}
		// Another channel is not the bridge at all.
		guestSays(guest, { type: 'io.load', requestId: 'q6', path: 'a.md' }, 'maestro:invokeCommand');
		await flush();
		expect(window.maestro.dataview.readInRoot).not.toHaveBeenCalled();
		expect(window.maestro.dataview.query).not.toHaveBeenCalled();
		expect(openUrl).not.toHaveBeenCalled();
		expect(guest.send.mock.calls.length).toBe(before);
	});

	it('answers query.dql through the DQL executor, binding `this` to the note or the origin page', async () => {
		const { guest } = await startFrame();
		const result = { kind: 'list', items: ['a'], idMeaning: { type: 'path' }, warnings: [] };
		vi.mocked(window.maestro.dataview.query).mockResolvedValue({
			root: ROOT,
			sshRemoteId: null,
			revision: 1,
			path: 'Notes/Note.md',
			result,
		} as never);

		guestSays(guest, { type: 'query.dql', requestId: 'q-1', source: 'LIST' });
		guestSays(guest, {
			type: 'query.dql',
			requestId: 'q-2',
			source: 'LIST',
			originPath: 'Notes/Other.md',
		});
		await flush();

		expect(window.maestro.dataview.query).toHaveBeenCalledWith({
			filePath: NOTE,
			source: 'LIST',
			agentId: 'agent-1',
		});
		expect(window.maestro.dataview.query).toHaveBeenCalledWith({
			filePath: '/vault/Notes/Other.md',
			source: 'LIST',
			agentId: 'agent-1',
		});
		expect(sentToGuest(guest)).toContainEqual({
			type: 'query.dql.result',
			requestId: 'q-1',
			result,
		});
	});

	it('answers io.load through readInRoot in main, and a failure as request.failed', async () => {
		const { guest } = await startFrame();
		vi.mocked(window.maestro.dataview.readInRoot)
			.mockResolvedValueOnce({ root: ROOT, sshRemoteId: null, path: 'data/a.csv', text: 'x,y' })
			.mockRejectedValueOnce(new Error('Dataview: escape.md resolves outside /vault'));

		guestSays(guest, { type: 'io.load', requestId: 'q-1', path: './data/a.csv' });
		guestSays(guest, { type: 'io.load', requestId: 'q-2', path: 'escape.md' });
		await flush();

		expect(window.maestro.dataview.readInRoot).toHaveBeenCalledWith({
			filePath: NOTE,
			agentId: 'agent-1',
			path: 'data/a.csv',
		});
		const replies = sentToGuest(guest);
		expect(replies).toContainEqual({ type: 'io.load.result', requestId: 'q-1', text: 'x,y' });
		expect(replies).toContainEqual(
			expect.objectContaining({ type: 'request.failed', requestId: 'q-2' })
		);
	});

	it('refuses requests once the run is over, without asking main', async () => {
		const { guest, run } = await startFrame();
		guestSays(guest, done(run));
		guestSays(guest, { type: 'io.load', requestId: 'late', path: 'data/a.csv' });
		await flush();
		expect(window.maestro.dataview.readInRoot).not.toHaveBeenCalled();
		expect(sentToGuest(guest)).toContainEqual(
			expect.objectContaining({ type: 'request.failed', requestId: 'late' })
		);
	});

	it('keeps at most a few requests in flight, and starts the next as one finishes', async () => {
		const { guest } = await startFrame();
		const pending: Array<(value: unknown) => void> = [];
		vi.mocked(window.maestro.dataview.query).mockImplementation(
			() => new Promise((resolve) => pending.push(resolve as (value: unknown) => void))
		);
		for (let i = 0; i < DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT + 2; i++) {
			guestSays(guest, { type: 'query.dql', requestId: `q-${i}`, source: 'LIST' });
		}
		await flush();
		expect(window.maestro.dataview.query).toHaveBeenCalledTimes(DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT);

		pending[0]({ result: { kind: 'error', message: 'x' } });
		await flush();
		expect(window.maestro.dataview.query).toHaveBeenCalledTimes(
			DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT + 1
		);
	});

	it('refuses what is still waiting in line when the run ends', async () => {
		const { guest, run } = await startFrame();
		vi.mocked(window.maestro.dataview.query).mockImplementation(() => new Promise(() => {}));
		for (let i = 0; i < DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT + 1; i++) {
			guestSays(guest, { type: 'query.dql', requestId: `q-${i}`, source: 'LIST' });
		}
		guestSays(guest, done(run));
		await flush();
		expect(window.maestro.dataview.query).toHaveBeenCalledTimes(DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT);
		expect(sentToGuest(guest)).toContainEqual(
			expect.objectContaining({
				type: 'request.failed',
				requestId: `q-${DATAVIEW_JS_MAX_REQUESTS_IN_FLIGHT}`,
			})
		);
	});

	it('opens a vault link through the document scope and a URL through openUrl', async () => {
		const { guest, doc } = await startFrame();
		guestSays(guest, { type: 'open.link', kind: 'file', path: 'Notes/Other.md', newTab: true });
		guestSays(guest, {
			type: 'open.link',
			kind: 'url',
			url: 'https://example.com/a',
			newTab: false,
		});
		expect(doc.openLink).toHaveBeenCalledWith('/vault/Notes/Other.md', { openInNewTab: true });
		expect(openUrl).toHaveBeenCalledWith('https://example.com/a', { ctrlKey: false });
	});

	it('toggles a task with the routing DataviewBlock uses, and runs again when nothing was written', async () => {
		const { guest, doc } = await startFrame();
		guestSays(guest, { type: 'toggle.task', path: 'Notes/Other.md', line: 4, text: 'ship it' });
		await flush();
		expect(toggleDataviewResultTask).toHaveBeenCalledWith(
			doc.toggleOwnTask,
			expect.objectContaining({ root: ROOT, sshRemoteId: null, path: 'Notes/Note.md' }),
			{ path: 'Notes/Other.md', line: 4, text: 'ship it' }
		);
		expect(runs(guest)).toHaveLength(1);

		vi.mocked(toggleDataviewResultTask).mockResolvedValueOnce(false);
		guestSays(guest, { type: 'toggle.task', path: 'Notes/Note.md', line: 2, text: 'x' });
		await flush();
		expect(runs(guest)).toHaveLength(2);
	});
});

describe('DataviewJsFrame: the output a note keeps', () => {
	const CACHED = {
		root: ROOT,
		sshRemoteId: null,
		path: 'Notes/Note.md',
		html: '<p>kept output</p>',
		height: 90,
	};
	const CODE = 'dv.paragraph(1)';
	const doc = scope({ contentHash: 'hash-1' });
	const block = () => <DataviewJsFrame code={CODE} theme={mockTheme} doc={doc} />;
	const paints = (guest: FakeGuest) =>
		sentToGuest(guest).filter((message) => message.type === 'paint') as Array<{
			runId: string;
			blockId: string;
			html: string;
		}>;

	/** The window's background host, and the guest that runs the one job it has. */
	function renderHost() {
		const host = render(<DataviewBackgroundHost theme={mockTheme} />);
		return {
			job: async () => {
				const guest = await mountedGuest(host.container);
				domReady(guest);
				return { guest, run: lastRun(guest) };
			},
			idle: () => host.container.querySelector('webview') === null,
		};
	}

	async function paintedBlock() {
		const view = render(block());
		await flush();
		setNear(true);
		const guest = await mountedGuest(view.container);
		domReady(guest);
		await flush();
		return { view, guest };
	}

	beforeEach(() => {
		useSettingsStore.setState({ dataviewJsEnabled: true });
		vi.mocked(window.maestro.dataview.jsSnapshot).mockResolvedValue(snapshotResponse());
		vi.mocked(window.maestro.dataview.renderCacheCheck).mockResolvedValue(1);
		vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue({
			value: CACHED,
			renderedAt: 1000,
		});
	});

	afterEach(() => {
		useSettingsStore.setState({ dataviewJsEnabled: false });
	});

	it('paints the output kept for this content of the note, with no snapshot and no run', async () => {
		const { guest } = await paintedBlock();

		expect(window.maestro.dataview.renderCacheGet).toHaveBeenCalledWith({
			filePath: NOTE,
			agentId: 'agent-1',
			contentHash: 'hash-1',
			kind: 'dataviewjs',
			source: CODE,
		});
		expect(window.maestro.dataview.jsSnapshot).not.toHaveBeenCalled();
		expect(guest.getAttribute('partition')).toBe(dataviewGuestPartition(ROOT, null));
		expect(runs(guest)).toHaveLength(0);
		expect(paints(guest)).toEqual([expect.objectContaining({ html: '<p>kept output</p>' })]);

		// The paint's own render.done is not kept again.
		guestSays(guest, { ...done(paints(guest)[0], 90), html: '<p>kept output</p>' });
		await flush();
		expect(window.maestro.dataview.renderCachePut).not.toHaveBeenCalled();
	});

	it('finishes a run after its block left the screen, keeps it, and paints it on the way back', async () => {
		vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(null);
		const host = renderHost();
		const first = render(block());
		await flush();
		// The block itself mounts no guest while it waits.
		setNear(true);
		expect(first.container.querySelector('webview')).toBeNull();
		first.unmount();

		const { guest, run } = await host.job();
		guestSays(guest, indexReady(run));
		guestSays(guest, { ...done(run, 140), html: '<p>fresh</p>' });
		await flush();
		expect(host.idle()).toBe(true);
		expect(window.maestro.dataview.renderCachePut).toHaveBeenCalledWith({
			filePath: NOTE,
			agentId: 'agent-1',
			contentHash: 'hash-1',
			kind: 'dataviewjs',
			source: CODE,
			root: ROOT,
			revision: 1,
			value: {
				root: ROOT,
				sshRemoteId: null,
				path: 'Notes/Note.md',
				html: '<p>fresh</p>',
				height: 140,
			},
		});

		const back = await paintedBlock();
		expect(paints(back.guest)).toEqual([expect.objectContaining({ html: '<p>fresh</p>' })]);
		expect(host.idle()).toBe(true);
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledTimes(1);
	});

	it('joins the run in progress when the note comes back before it ends', async () => {
		vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(null);
		const host = renderHost();
		render(block()).unmount();
		const { guest, run } = await host.job();
		const back = render(block());
		await flush();
		guestSays(guest, { ...done(run), html: '<p>joined</p>' });
		await flush();
		setNear(true);
		const painted = await mountedGuest(back.container);
		domReady(painted);
		expect(paints(painted)[0].html).toBe('<p>joined</p>');
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledTimes(1);
	});

	it('shows what stopped a background run, and Run again starts another', async () => {
		vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(null);
		const host = renderHost();
		render(block());
		await flush();
		const { guest } = await host.job();
		act(() => {
			guest.dispatchEvent(new Event('render-process-gone'));
		});
		await flush();
		expect(screen.getByText(/the sandbox stopped unexpectedly/)).toBeTruthy();
		expect(host.idle()).toBe(true);

		fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
		await flush();
		expect(host.idle()).toBe(false);
	});

	it('runs in the background after a change to the vault, and paints the new output', async () => {
		let emit: (event: DataviewChangeEvent) => void = () => {};
		vi.mocked(window.maestro.dataview.onChanged).mockImplementation((handler) => {
			emit = handler;
			return () => {};
		});
		const host = renderHost();
		const { guest } = await paintedBlock();
		vi.useFakeTimers();
		vi.mocked(window.maestro.dataview.jsSnapshot).mockResolvedValue(snapshotResponse(2));
		act(() =>
			emit({ root: ROOT, sshRemoteId: null, revision: 2, changedPaths: ['Notes/Other.md'] })
		);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DATAVIEW_REFRESH_DEBOUNCE_MS + 10);
		});

		vi.useRealTimers();
		const job = await host.job();
		guestSays(job.guest, { ...done(job.run), html: '<p>after</p>' });
		await flush();
		expect(paints(guest).map(({ html }) => html)).toEqual(['<p>kept output</p>', '<p>after</p>']);
		expect(runs(guest)).toHaveLength(0);
	});

	it('runs the script itself once a control of the painted output is clicked', async () => {
		const { view, guest } = await paintedBlock();
		guestSays(guest, { type: 'run.live' });
		await flush();
		expect(window.maestro.dataview.jsSnapshot).toHaveBeenCalledTimes(1);
		const live = await mountedGuest(view.container);
		if (live !== guest) domReady(live);
		expect(runs(live)).toHaveLength(1);

		// What it renders is the note's output now.
		guestSays(live, { ...done(lastRun(live)), html: '<p>live</p>' });
		await flush();
		expect(window.maestro.dataview.renderCachePut).toHaveBeenCalledWith(
			expect.objectContaining({ value: expect.objectContaining({ html: '<p>live</p>' }) })
		);
		expect(runs(live)).toHaveLength(1);
	});

	it('runs output that carries no HTML in the block, once per view', async () => {
		vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(null);
		const host = renderHost();
		const views = [render(block()), render(block())];
		await flush();
		const { guest, run } = await host.job();
		guestSays(guest, done(run));
		await flush();
		setNear(true);
		const guests = [await mountedGuest(views[0].container), await mountedGuest(views[1].container)];
		// Each view draws for itself; the output one of them reports does not start the other again.
		for (const own of guests) {
			domReady(own);
			guestSays(own, done(lastRun(own)));
			await flush();
		}
		expect(guests.map((own) => runs(own).length)).toEqual([1, 1]);
		expect(host.idle()).toBe(true);
	});

	it('routes a task ticked in painted output against the cached root', async () => {
		const { guest } = await paintedBlock();
		guestSays(guest, { type: 'toggle.task', path: 'Notes/Other.md', line: 4, text: 'ship it' });
		await flush();
		expect(toggleDataviewResultTask).toHaveBeenCalledWith(
			doc.toggleOwnTask,
			expect.objectContaining({ root: ROOT, sshRemoteId: null, path: 'Notes/Note.md' }),
			{ path: 'Notes/Other.md', line: 4, text: 'ship it' }
		);

		// Nothing was written: the kept output goes back on screen.
		vi.mocked(toggleDataviewResultTask).mockResolvedValueOnce(false);
		guestSays(guest, { type: 'toggle.task', path: 'Notes/Other.md', line: 4, text: 'ship it' });
		await flush();
		expect(paints(guest)).toHaveLength(2);
	});
});
