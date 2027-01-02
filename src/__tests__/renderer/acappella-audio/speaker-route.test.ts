/**
 * @file speaker-route.test.ts
 *
 * The speaker is held only while there is something to say. Both failures here
 * are silent ones: a device left open costs power all day, and one released too
 * early or never reopened loses speech.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SPEAKER_RELEASE_MS, SpeakerRoute } from '../../../renderer/acappella-audio/speaker-route';

const NO_DEVICE = { type: 'none' };

function createRoute() {
	const setSinkId = vi.fn(async (_sinkId: unknown): Promise<void> => undefined);
	const route = new SpeakerRoute({ setSinkId } as unknown as AudioContext);
	return { route, setSinkId, sinks: () => setSinkId.mock.calls.map(([sinkId]) => sinkId) };
}

describe('SpeakerRoute', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('opens the speaker once however many chunks ask for it', async () => {
		const { route, sinks } = createRoute();
		await Promise.all([route.open(), route.open(), route.open()]);
		expect(sinks()).toEqual(['']);
	});

	it('releases the speaker after a quiet spell, and reopens it for the next reply', async () => {
		const { route, sinks } = createRoute();
		await route.open();
		route.releaseWhenQuiet();
		await vi.advanceTimersByTimeAsync(SPEAKER_RELEASE_MS);
		expect(sinks()).toEqual(['', NO_DEVICE]);

		await route.open();
		expect(sinks()).toEqual(['', NO_DEVICE, '']);
	});

	it('keeps the speaker when more speech arrives before the release', async () => {
		const { route, sinks } = createRoute();
		await route.open();
		route.releaseWhenQuiet();
		await vi.advanceTimersByTimeAsync(SPEAKER_RELEASE_MS - 1);
		await route.open();
		await vi.advanceTimersByTimeAsync(SPEAKER_RELEASE_MS);
		expect(sinks()).toEqual(['']);
	});

	it('does not touch a speaker that was never opened', async () => {
		const { route, sinks } = createRoute();
		route.releaseWhenQuiet();
		await vi.advanceTimersByTimeAsync(SPEAKER_RELEASE_MS);
		expect(sinks()).toEqual([]);
	});

	it('resolves when the device cannot be opened, and tries again next time', async () => {
		const { route, setSinkId, sinks } = createRoute();
		setSinkId.mockRejectedValueOnce(new Error('no output device'));
		await expect(route.open()).resolves.toBeUndefined();
		await route.open();
		expect(sinks()).toEqual(['', '']);
	});

	it('cancels a pending release on dispose', async () => {
		const { route, sinks } = createRoute();
		await route.open();
		route.releaseWhenQuiet();
		route.dispose();
		await vi.advanceTimersByTimeAsync(SPEAKER_RELEASE_MS);
		expect(sinks()).toEqual(['']);
	});
});
