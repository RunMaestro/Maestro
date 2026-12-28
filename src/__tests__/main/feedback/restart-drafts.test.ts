/**
 * Tests for the restart's reach into the other app windows' Feedback drafts:
 * main asking each window to save its draft, then asking again near the point
 * of no return whether a draft changed since (which pauses each editor), and
 * lifting that pause when the restart does not go ahead.
 *
 * The real `requestFromRenderer` runs against a fake `ipcMain`, so these pin the
 * whole round trip: the reply, a failed save, the timeout, a closed window, and
 * how a window opened after the save is judged.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import {
	FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL,
	type FeedbackRestartDraftReply,
	type FeedbackRestartDraftRequest,
} from '../../../shared/feedback';

const listeners = vi.hoisted(
	() => new Map<string, (event: { sender: unknown }, raw: unknown) => void>()
);

vi.mock('electron', () => ({
	ipcMain: {
		on: vi.fn((channel: string, listener: (event: { sender: unknown }, raw: unknown) => void) => {
			listeners.set(channel, listener);
		}),
		removeListener: vi.fn((channel: string) => {
			listeners.delete(channel);
		}),
	},
}));

vi.mock('../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (win: BrowserWindow | null | undefined) =>
		!!(win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()),
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	checkFeedbackDraftsForRestart,
	FEEDBACK_RESTART_DRAFT_TIMEOUT_MS,
	readSavedRevisions,
	releaseFeedbackDraftsForRestart,
	saveFeedbackDraftsForRestart,
	type FeedbackDraftWindow,
} from '../../../main/feedback/restart-drafts';
import { logger } from '../../../main/utils/logger';

type Answer =
	| FeedbackRestartDraftReply
	| 'silent'
	| 'destroy-on-send'
	| ((request: FeedbackRestartDraftRequest) => unknown);

/**
 * A fake app window. `answer` decides what it does with a request: reply at
 * once (a fixed reply, or one built from the request), stay silent, or tear
 * itself down. `destroyed` makes it a closed window.
 */
function fakeWindow(
	id: string,
	answer: Answer,
	{ destroyed = false } = {}
): FeedbackDraftWindow & { send: ReturnType<typeof vi.fn> } {
	let isDestroyed = destroyed;
	const webContents = {
		isDestroyed: () => isDestroyed,
		send: vi.fn(),
	};
	webContents.send.mockImplementation(
		(channel: string, request: FeedbackRestartDraftRequest, responseChannel: string) => {
			expect(channel).toBe(FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL);
			if (answer === 'silent') return;
			if (answer === 'destroy-on-send') {
				isDestroyed = true;
				throw new Error('Object has been destroyed');
			}
			const reply = typeof answer === 'function' ? answer(request) : answer;
			listeners.get(responseChannel)?.({ sender: webContents }, reply);
		}
	);
	const browserWindow = {
		isDestroyed: () => isDestroyed,
		webContents,
	} as unknown as BrowserWindow;
	return { id, browserWindow, send: webContents.send };
}

const saved = (revision: number, hasDraft = true): FeedbackRestartDraftReply => ({
	ok: true,
	revision,
	hasDraft,
});

/** A check answer from an editor holding stored draft `draftId`, maybe still busy. */
const holding = (revision: number, draftId: string, busy = false): FeedbackRestartDraftReply => ({
	ok: true,
	revision,
	hasDraft: true,
	draftId,
	busy,
});

/** Check options for a disk holding `ids`, with the restarting window holding `ownDraftId`. */
function onDisk(ids: string[], ownDraftId: string | null = null) {
	const storedDraftIds = vi.fn(async () => new Set(ids));
	return { ownDraftId, storedDraftIds };
}

describe('saveFeedbackDraftsForRestart', () => {
	beforeEach(() => {
		listeners.clear();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('asks every window to save and returns each draft revision by window', async () => {
		const first = fakeWindow('w1', saved(3));
		const second = fakeWindow('w2', saved(0, false));

		const result = await saveFeedbackDraftsForRestart([first, second]);

		expect(result).toEqual({ ok: true, revisions: { w1: 3, w2: 0 } });
		expect(first.send).toHaveBeenCalledWith(
			FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL,
			'save',
			expect.any(String)
		);
		expect(second.send).toHaveBeenCalledTimes(1);
		expect(listeners.size).toBe(0);
	});

	it('resolves at once with nothing to save when there are no other windows', async () => {
		expect(await saveFeedbackDraftsForRestart([])).toEqual({ ok: true, revisions: {} });
	});

	it('holds the restart when a window reports a failed save', async () => {
		const ok = fakeWindow('w1', saved(3));
		const failed = fakeWindow('w2', { ok: false, error: 'disk full' });

		expect(await saveFeedbackDraftsForRestart([ok, failed])).toEqual({
			ok: false,
			reason: 'save-failed',
		});
	});

	it('holds the restart when a reply is malformed', async () => {
		const garbled = fakeWindow('w1', () => ({ ok: true, revision: 'three' }));

		expect(await saveFeedbackDraftsForRestart([garbled])).toEqual({
			ok: false,
			reason: 'save-failed',
		});
	});

	it('holds the restart when a window does not answer in time', async () => {
		vi.useFakeTimers();
		const silent = fakeWindow('w1', 'silent');

		const pending = saveFeedbackDraftsForRestart([silent]);
		await vi.advanceTimersByTimeAsync(FEEDBACK_RESTART_DRAFT_TIMEOUT_MS);

		expect(await pending).toEqual({ ok: false, reason: 'no-answer' });
		expect(listeners.size).toBe(0);
	});

	it('reports a failed save over a silent window', async () => {
		vi.useFakeTimers();
		const silent = fakeWindow('w1', 'silent');
		const failed = fakeWindow('w2', { ok: false, error: 'disk full' });

		const pending = saveFeedbackDraftsForRestart([silent, failed]);
		await vi.advanceTimersByTimeAsync(FEEDBACK_RESTART_DRAFT_TIMEOUT_MS);

		expect(await pending).toEqual({ ok: false, reason: 'save-failed' });
	});

	it('skips a window that is closed, or closes as it is asked', async () => {
		const closed = fakeWindow('w1', saved(1), { destroyed: true });
		const closing = fakeWindow('w2', 'destroy-on-send');
		const open = fakeWindow('w3', saved(2));

		const result = await saveFeedbackDraftsForRestart([closed, closing, open]);

		expect(result).toEqual({ ok: true, revisions: { w3: 2 } });
		expect(closed.send).not.toHaveBeenCalled();
	});
});

describe('checkFeedbackDraftsForRestart', () => {
	beforeEach(() => {
		listeners.clear();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('is unchanged when every window still has the revision it saved at', async () => {
		const first = fakeWindow('w1', saved(3));
		const second = fakeWindow('w2', saved(0, false));

		const result = await checkFeedbackDraftsForRestart(
			[first, second],
			{ w1: 3, w2: 0 },
			onDisk([])
		);

		expect(result).toBe('unchanged');
		expect(first.send).toHaveBeenCalledWith(
			FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL,
			'check',
			expect.any(String)
		);
	});

	it('is changed when a window was edited after its save', async () => {
		const edited = fakeWindow('w1', saved(4));

		expect(await checkFeedbackDraftsForRestart([edited], { w1: 3 }, onDisk([]))).toBe('changed');
	});

	it('judges a window opened after the save by whether it holds a draft', async () => {
		const emptyNew = fakeWindow('w-new', saved(0, false));
		const draftingNew = fakeWindow('w-new2', saved(2, true));

		expect(await checkFeedbackDraftsForRestart([emptyNew], {}, onDisk([]))).toBe('unchanged');
		expect(await checkFeedbackDraftsForRestart([draftingNew], {}, onDisk([]))).toBe('changed');
	});

	it('ignores a window that closed since the save', async () => {
		const closed = fakeWindow('w1', saved(9), { destroyed: true });

		expect(await checkFeedbackDraftsForRestart([closed], { w1: 3 }, onDisk([]))).toBe('unchanged');
	});

	it('reports no-answer for a silent window or a malformed reply', async () => {
		vi.useFakeTimers();
		const silent = fakeWindow('w1', 'silent');
		const pending = checkFeedbackDraftsForRestart([silent], { w1: 3 }, onDisk([]));
		await vi.advanceTimersByTimeAsync(FEEDBACK_RESTART_DRAFT_TIMEOUT_MS);
		expect(await pending).toBe('no-answer');
		vi.useRealTimers();

		const garbled = fakeWindow('w2', () => ({ nope: true }));
		expect(await checkFeedbackDraftsForRestart([garbled], { w2: 3 }, onDisk([]))).toBe('no-answer');
	});

	it('reports changed over a silent window', async () => {
		vi.useFakeTimers();
		const silent = fakeWindow('w1', 'silent');
		const edited = fakeWindow('w2', saved(4));

		const pending = checkFeedbackDraftsForRestart([silent, edited], { w1: 3, w2: 3 }, onDisk([]));
		await vi.advanceTimersByTimeAsync(FEEDBACK_RESTART_DRAFT_TIMEOUT_MS);

		expect(await pending).toBe('changed');
	});

	it('reports busy when a reply or image is still on its way into a draft', async () => {
		// The pause stops typing, not work already running: the draft still
		// changes after the answer, so the restart must not count on it.
		const busy = fakeWindow('w1', holding(3, 'd1', true));
		const idle = fakeWindow('w2', holding(5, 'd2'));

		expect(
			await checkFeedbackDraftsForRestart([busy, idle], { w1: 3, w2: 5 }, onDisk(['d1', 'd2']))
		).toBe('busy');
	});

	it('reports missing when a draft another window holds is no longer stored', async () => {
		// Window w1 holds d1 unchanged, so it has nothing new to save; another
		// save trimmed d1 out at the draft limit after w1 was asked.
		const holder = fakeWindow('w1', holding(3, 'd1'));
		const disk = onDisk(['d2']);

		expect(await checkFeedbackDraftsForRestart([holder], { w1: 3 }, disk)).toBe('missing');
		expect(disk.storedDraftIds).toHaveBeenCalledTimes(1);
	});

	it("reports missing when the restarting window's own draft is no longer stored", async () => {
		const other = fakeWindow('w1', holding(3, 'd2'));

		expect(
			await checkFeedbackDraftsForRestart([other], { w1: 3 }, onDisk(['d2'], 'own-draft'))
		).toBe('missing');
		// With no other window at all, the own draft is still confirmed.
		expect(await checkFeedbackDraftsForRestart([], {}, onDisk([], 'own-draft'))).toBe('missing');
		expect(await checkFeedbackDraftsForRestart([], {}, onDisk(['own-draft'], 'own-draft'))).toBe(
			'unchanged'
		);
	});

	it('is unchanged when every draft an editor holds is still stored', async () => {
		const first = fakeWindow('w1', holding(3, 'd1'));
		const second = fakeWindow('w2', saved(0, false));

		expect(
			await checkFeedbackDraftsForRestart(
				[first, second],
				{ w1: 3, w2: 0 },
				onDisk(['d1', 'own'], 'own')
			)
		).toBe('unchanged');
	});

	it('reads the disk only after every window has answered, and only when a draft is held', async () => {
		const disk = onDisk(['d1']);
		const answered: string[] = [];
		const holder = fakeWindow('w1', () => {
			answered.push('w1');
			return holding(3, 'd1');
		});
		disk.storedDraftIds.mockImplementation(async () => {
			// A save that lands while the windows answer must be seen.
			expect(answered).toEqual(['w1']);
			return new Set(['d1']);
		});
		expect(await checkFeedbackDraftsForRestart([holder], { w1: 3 }, disk)).toBe('unchanged');

		const nothingHeld = onDisk([]);
		expect(
			await checkFeedbackDraftsForRestart(
				[fakeWindow('w2', saved(0, false))],
				{ w2: 0 },
				nothingHeld
			)
		).toBe('unchanged');
		expect(nothingHeld.storedDraftIds).not.toHaveBeenCalled();
	});

	it('holds when the stored drafts cannot be read', async () => {
		const holder = fakeWindow('w1', holding(3, 'd1'));
		const disk = onDisk([]);
		disk.storedDraftIds.mockRejectedValueOnce(new Error('EIO'));

		expect(await checkFeedbackDraftsForRestart([holder], { w1: 3 }, disk)).toBe('missing');
	});

	it('reports the most telling hold: changed, then missing, then no-answer, then busy', async () => {
		vi.useFakeTimers();
		const silent = fakeWindow('w1', 'silent');
		const gone = fakeWindow('w2', holding(3, 'gone-draft'));
		const edited = fakeWindow('w3', holding(9, 'd3'));
		const busy = fakeWindow('w4', holding(4, 'd4', true));
		const revisions = { w1: 1, w2: 3, w3: 3, w4: 4 };
		const disk = () => onDisk(['d3', 'd4']);

		const run = async (windows: FeedbackDraftWindow[]) => {
			const pending = checkFeedbackDraftsForRestart(windows, revisions, disk());
			await vi.advanceTimersByTimeAsync(FEEDBACK_RESTART_DRAFT_TIMEOUT_MS);
			return pending;
		};
		expect(await run([silent, gone, edited, busy])).toBe('changed');
		expect(await run([silent, gone, busy])).toBe('missing');
		expect(await run([silent, busy])).toBe('no-answer');
		expect(await run([busy])).toBe('busy');
	});

	it('does not let a busy window hide a draft that is no longer stored', async () => {
		const busy = fakeWindow('w1', holding(4, 'd1', true));
		const holder = fakeWindow('w2', holding(3, 'dropped'));

		expect(
			await checkFeedbackDraftsForRestart([busy, holder], { w1: 4, w2: 3 }, onDisk(['d1']))
		).toBe('missing');
	});

	it('treats a check answer with a malformed draft id or busy flag as no answer', async () => {
		for (const bad of [
			{ ok: true, revision: 3, hasDraft: true, draftId: 42 },
			{ ok: true, revision: 3, hasDraft: true, draftId: '' },
			{ ok: true, revision: 3, hasDraft: true, busy: 'yes' },
		]) {
			const garbled = fakeWindow('w1', () => bad);
			expect(await checkFeedbackDraftsForRestart([garbled], { w1: 3 }, onDisk([]))).toBe(
				'no-answer'
			);
		}
	});
});

describe('releaseFeedbackDraftsForRestart', () => {
	beforeEach(() => {
		listeners.clear();
		vi.mocked(logger.warn).mockClear();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('asks every open window to release, skipping a closed one', async () => {
		const first = fakeWindow('w1', saved(3));
		const closed = fakeWindow('w2', saved(1), { destroyed: true });

		await releaseFeedbackDraftsForRestart([first, closed]);

		expect(first.send).toHaveBeenCalledTimes(1);
		expect(first.send.mock.calls[0][1]).toBe('release');
		expect(closed.send).not.toHaveBeenCalled();
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('resolves after the timeout for a silent window, which lifts its own pause later', async () => {
		vi.useFakeTimers();
		const silent = fakeWindow('w1', 'silent');

		const pending = releaseFeedbackDraftsForRestart([silent]);
		await vi.advanceTimersByTimeAsync(FEEDBACK_RESTART_DRAFT_TIMEOUT_MS);

		await expect(pending).resolves.toBeUndefined();
		expect(logger.warn).toHaveBeenCalledWith(
			'A window did not answer the restart Feedback draft release',
			'Feedback',
			{ windowId: 'w1' }
		);
		expect(listeners.size).toBe(0);
	});
});

describe('readSavedRevisions', () => {
	it('keeps only finite numeric revisions', () => {
		expect(
			readSavedRevisions({ w1: 3, w2: '4', w3: Number.NaN, w4: Infinity, w5: null, w6: 0 })
		).toEqual({ w1: 3, w6: 0 });
	});

	it('reads anything that is not a plain object as no revisions', () => {
		expect(readSavedRevisions(null)).toEqual({});
		expect(readSavedRevisions('w1')).toEqual({});
		expect(readSavedRevisions([3, 4])).toEqual({});
	});
});
