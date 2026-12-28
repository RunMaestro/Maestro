import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

vi.mock('../../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: vi.fn(() => true),
}));

import { registerTabCallbacks } from '../../../../main/web-server/callbacks/tabCallbacks';

type RenameCallback = (
	sessionId: string,
	tabId: string,
	newName: string
) => Promise<boolean | { success: boolean; error?: string }>;

type StarCallback = (
	sessionId: string,
	tabId: string,
	starred: boolean
) => Promise<{ success: boolean; error?: string }>;

function setup() {
	let renameCallback: RenameCallback | undefined;
	let starCallback: StarCallback | undefined;
	let closeCallback: ((sessionId: string, tabId: string) => Promise<boolean>) | undefined;
	let reopenCallback:
		| ((sessionId: string, tabId: string) => Promise<{ tabId: string } | null>)
		| undefined;
	const webContents = {
		send: vi.fn(),
		once: vi.fn(),
		removeListener: vi.fn(),
	};
	const server = {
		registerCallbacks: (partial: {
			renameTab?: RenameCallback;
			starTab?: StarCallback;
			closeTab?: typeof closeCallback;
			reopenTab?: typeof reopenCallback;
		}) => {
			if (partial.renameTab) renameCallback = partial.renameTab;
			if (partial.starTab) starCallback = partial.starTab;
			if (partial.closeTab) closeCallback = partial.closeTab;
			if (partial.reopenTab) reopenCallback = partial.reopenTab;
		},
	};

	registerTabCallbacks(
		server as never,
		{
			getMainWindow: () => ({ webContents }) as never,
			getWindowForSession: undefined,
		} as never
	);

	return {
		renameCallback: renameCallback!,
		starCallback: starCallback!,
		closeCallback: closeCallback!,
		reopenCallback: reopenCallback!,
		webContents,
	};
}

/**
 * Renames are handed to the renderer from a per-tab queue, so the send lands a
 * microtask after the call rather than inside it. Drain the queue before
 * asserting on what the renderer was told.
 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Answer the renderer response channel opened by the Nth `webContents.send`. */
function respond(
	webContents: { send: { mock: { calls: unknown[][] } } },
	callIndex: number,
	result: unknown
) {
	const responseChannel = webContents.send.mock.calls[callIndex].at(-1);
	const handler = [...vi.mocked(ipcMain.on).mock.calls, ...vi.mocked(ipcMain.once).mock.calls].find(
		([channel]) => channel === responseChannel
	)?.[1];
	if (!handler) throw new Error(`No response listener for ${String(responseChannel)}`);
	handler({ sender: webContents } as never, result as never);
	return responseChannel;
}

describe('tab callbacks', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('does not acknowledge a close just because the event was delivered', async () => {
		const { closeCallback, webContents } = setup();
		let settled = false;
		const pending = closeCallback('session-1', 'tab-1').then((value) => {
			settled = true;
			return value;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(webContents.send).toHaveBeenCalledWith(
			'remote:closeTab',
			'session-1',
			'tab-1',
			expect.any(String)
		);
		respond(webContents, 0, true);
		expect(await pending).toBe(true);
	});

	it.each([false, undefined, {}, 'true'])(
		'rejects an unconfirmed close result %j',
		async (reply) => {
			const { closeCallback, webContents } = setup();
			const pending = closeCallback('session-1', 'tab-1');
			respond(webContents, 0, reply);
			expect(await pending).toBe(false);
		}
	);

	it('times out a renderer that is reloading and removes the reply listener', async () => {
		vi.useFakeTimers();
		try {
			const { closeCallback, webContents } = setup();
			const pending = closeCallback('session-1', 'tab-1');
			const channel = webContents.send.mock.calls[0].at(-1);
			await vi.advanceTimersByTimeAsync(3000);
			expect(await pending).toBe(false);
			expect(ipcMain.removeListener).toHaveBeenCalledWith(channel, expect.any(Function));
		} finally {
			vi.useRealTimers();
		}
	});

	it('returns only the desktop-minted reopen identity', async () => {
		const { reopenCallback, webContents } = setup();
		const pending = reopenCallback('session-1', 'tab-1');
		respond(webContents, 0, { tabId: 'restored' });
		expect(await pending).toEqual({ tabId: 'restored' });
	});

	it('waits for renderer rename persistence before reporting success', async () => {
		const { renameCallback, webContents } = setup();
		let settled = false;

		const resultPromise = renameCallback('session-1', 'tab-1', 'New name').then((result) => {
			settled = true;
			return result;
		});
		await flush();

		expect(settled).toBe(false);
		expect(webContents.send).toHaveBeenCalledWith(
			'remote:renameTab',
			'session-1',
			'tab-1',
			'New name',
			expect.stringMatching(/^remote:renameTab:response:/)
		);

		respond(webContents, 0, { success: true });

		await expect(resultPromise).resolves.toEqual({ success: true });
	});

	it('returns renderer rename failure instead of success', async () => {
		const { renameCallback, webContents } = setup();
		const resultPromise = renameCallback('session-1', 'tab-1', 'New name');
		await flush();

		respond(webContents, 0, { success: false, error: 'disk full' });

		await expect(resultPromise).resolves.toEqual({ success: false, error: 'disk full' });
	});

	it('serializes overlapping renames for one tab so the newest is applied last', async () => {
		const { renameCallback, webContents } = setup();

		const older = renameCallback('session-1', 'tab-1', 'Older');
		const newer = renameCallback('session-1', 'tab-1', 'Newer');
		await flush();

		// The second rename has NOT reached the renderer yet, so it cannot race
		// the first through persistence and finish before it.
		expect(webContents.send).toHaveBeenCalledTimes(1);
		expect(webContents.send.mock.calls[0][3]).toBe('Older');

		// Let the older one finish as slowly as it likes; the newer one only
		// starts afterwards, so the older result can never overwrite it.
		respond(webContents, 0, { success: true });
		await expect(older).resolves.toEqual({ success: true });
		await flush();

		expect(webContents.send).toHaveBeenCalledTimes(2);
		respond(webContents, 1, { success: true });
		await expect(newer).resolves.toEqual({ success: true });

		// The renderer saw the two renames in request order, so the last name it
		// persisted and painted is the newest one, and the two results went back
		// on the wire in that same order.
		expect(webContents.send.mock.calls.map((call) => call[3])).toEqual(['Older', 'Newer']);
	});

	it('does not serialize renames for different tabs', async () => {
		const { renameCallback, webContents } = setup();

		const first = renameCallback('session-1', 'tab-1', 'One');
		const second = renameCallback('session-1', 'tab-2', 'Two');
		await flush();

		expect(webContents.send).toHaveBeenCalledTimes(2);
		expect(webContents.send.mock.calls.map((call) => call[3])).toEqual(['One', 'Two']);

		respond(webContents, 1, { success: true });
		respond(webContents, 0, { success: true });
		await expect(Promise.all([first, second])).resolves.toEqual([
			{ success: true },
			{ success: true },
		]);
	});

	it('still reports the renderer result when persistence outlasts the old five second budget', async () => {
		vi.useFakeTimers();
		try {
			const { renameCallback, webContents } = setup();
			let settled = false;
			const resultPromise = renameCallback('session-1', 'tab-1', 'New name').then((result) => {
				settled = true;
				return result;
			});
			await vi.advanceTimersByTimeAsync(0);

			expect(webContents.send).toHaveBeenCalledTimes(1);

			// Well past the deadline that used to resolve a failure here while the
			// renderer was still persisting.
			await vi.advanceTimersByTimeAsync(30_000);
			expect(settled).toBe(false);

			respond(webContents, 0, { success: true });

			await expect(resultPromise).resolves.toEqual({ success: true });
		} finally {
			vi.useRealTimers();
		}
	});

	it('releases the queue slot without claiming failure when the renderer never answers', async () => {
		vi.useFakeTimers();
		try {
			const { renameCallback, webContents } = setup();
			const unanswered = renameCallback('session-1', 'tab-1', 'Never confirmed');
			const queuedBehind = renameCallback('session-1', 'tab-1', 'Behind it');
			await vi.advanceTimersByTimeAsync(0);

			expect(webContents.send).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(60_000);

			// Reports what it knows, and does NOT say the rename failed: the renderer
			// may still be applying it, and a claim of failure is exactly what a late
			// mutation would contradict.
			await expect(unanswered).resolves.toEqual({
				success: false,
				error: 'The desktop did not confirm the rename; it may still be applying',
				unconfirmed: true,
			});
			expect(ipcMain.removeListener).toHaveBeenCalled();

			// The tab is not wedged: the next rename gets its turn.
			await vi.advanceTimersByTimeAsync(0);
			expect(webContents.send).toHaveBeenCalledTimes(2);
			respond(webContents, 1, { success: true });
			await expect(queuedBehind).resolves.toEqual({ success: true });
		} finally {
			vi.useRealTimers();
		}
	});

	it('reports failure and detaches its listeners when the renderer goes away', async () => {
		const { renameCallback, webContents } = setup();
		const resultPromise = renameCallback('session-1', 'tab-1', 'New name');
		await flush();

		const responseChannel = webContents.send.mock.calls[0][4];
		const onGone = webContents.once.mock.calls.find(([event]) => event === 'destroyed')?.[1] as
			| (() => void)
			| undefined;
		expect(onGone).toBeTypeOf('function');
		onGone!();

		await expect(resultPromise).resolves.toEqual({
			success: false,
			error: 'The desktop renderer went away before the rename was confirmed',
		});
		expect(ipcMain.removeListener).toHaveBeenCalledWith(responseChannel, expect.any(Function));
		expect(webContents.removeListener).toHaveBeenCalledWith('destroyed', expect.any(Function));
		expect(webContents.removeListener).toHaveBeenCalledWith(
			'render-process-gone',
			expect.any(Function)
		);
	});
});

describe('star tab callback', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('waits for the renderer before reporting the star', async () => {
		const { starCallback, webContents } = setup();
		const resultPromise = starCallback('session-1', 'tab-1', true);

		expect(webContents.send).toHaveBeenCalledWith(
			'remote:starTab',
			'session-1',
			'tab-1',
			true,
			expect.stringMatching(/^remote:starTab:response:/)
		);
		respond(webContents, 0, { success: true });

		await expect(resultPromise).resolves.toEqual({ success: true });
	});

	// Regression: main used to answer `true` as soon as the IPC was sent, so a
	// star the renderer refused (a tab with no provider session) still printed
	// a success check in the CLI.
	it('forwards a renderer refusal instead of claiming success', async () => {
		const { starCallback, webContents } = setup();
		const resultPromise = starCallback('session-1', 'fresh-tab', true);

		respond(webContents, 0, { success: false, error: 'Tab fresh-tab has no conversation yet' });

		await expect(resultPromise).resolves.toEqual({
			success: false,
			error: 'Tab fresh-tab has no conversation yet',
		});
	});

	it('reports failure when the renderer never answers', async () => {
		vi.useFakeTimers();
		try {
			const { starCallback } = setup();
			const resultPromise = starCallback('session-1', 'tab-1', true);
			await vi.advanceTimersByTimeAsync(5000);
			await expect(resultPromise).resolves.toEqual({
				success: false,
				error: 'Maestro did not answer the star request',
			});
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('draft command callback', () => {
	type DraftCallback = (request: Record<string, unknown>) => Promise<Record<string, unknown>>;

	/** A window whose renderer answers each draft request with `drafts`, or never. */
	const fakeWindow = (agentIds: string[] | null) => {
		const send = vi.fn((_channel: string, _request: unknown, responseChannel: string) => {
			if (!agentIds) return;
			const handler = [
				...vi.mocked(ipcMain.on).mock.calls,
				...vi.mocked(ipcMain.once).mock.calls,
			].find(([channel]) => channel === responseChannel)?.[1];
			const drafts = agentIds.map((agentId) => ({
				agentId,
				agentName: agentId,
				tabId: `tab-${agentId}`,
				tabName: 'Tab',
				text: 'draft',
				imageCount: 0,
				designPickCount: 0,
				waits: false,
			}));
			// The bridge only accepts a reply from the window it asked.
			handler?.({ sender: webContents } as never, { success: true, drafts } as never);
		});
		const webContents = { send };
		return { webContents };
	};

	function setupDrafts(main: unknown, owners: Record<string, unknown>) {
		let callback: DraftCallback | undefined;
		const server = {
			registerCallbacks: (partial: { draftCommand?: DraftCallback }) => {
				if (partial.draftCommand) callback = partial.draftCommand;
			},
		};
		registerTabCallbacks(
			server as never,
			{
				getMainWindow: () => main,
				getWindowForSession: (id: string) => owners[id] ?? null,
				sessionsStore: { get: () => Object.keys(owners).map((id) => ({ id })) },
			} as never
		);
		return callback!;
	}

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('lists from every owning window, dropping the stale copies of agents owned elsewhere', async () => {
		const main = fakeWindow(['s1', 's2']);
		const second = fakeWindow(['s1', 's2']);
		const callback = setupDrafts(main, { s1: main, s2: second });

		const result = await callback({ action: 'list' });

		expect(main.webContents.send).toHaveBeenCalledTimes(1);
		expect(second.webContents.send).toHaveBeenCalledTimes(1);
		expect((result.drafts as { agentId: string }[]).map((d) => d.agentId)).toEqual(['s1', 's2']);
	});

	it('refuses a write that names no agent', async () => {
		const main = fakeWindow(['s1']);
		const result = await setupDrafts(main, { s1: main })({ action: 'delete', all: true });
		expect(result.success).toBe(false);
		expect(main.webContents.send).not.toHaveBeenCalled();
	});

	it('says an unconfirmed write may still apply', async () => {
		vi.useFakeTimers();
		try {
			const main = fakeWindow(null);
			const pending = setupDrafts(main, { s1: main })({
				action: 'send',
				sessionId: 's1',
				tabIds: ['a'],
			});
			await vi.advanceTimersByTimeAsync(3000);
			expect((await pending).error).toContain('may still apply');
		} finally {
			vi.useRealTimers();
		}
	});
});
