/**
 * The level-up applause plays once at a set volume, fades out and pauses when
 * stopped early, tolerates a second stop, and treats a refused start (no user
 * gesture) as silence rather than an error.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	APPLAUSE_STOP_FADE_MS,
	APPLAUSE_VOLUME,
	playLevelUpApplause,
	type ApplauseAudio,
} from '../../../renderer/services/levelUpApplause';

function fakeAudio(play: () => Promise<void> = () => Promise.resolve()) {
	const audio: ApplauseAudio & { src?: string } = {
		volume: 1,
		play: vi.fn(play),
		pause: vi.fn(),
	};
	return audio;
}

describe('playLevelUpApplause', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('plays the recording once at the applause volume', () => {
		const audio = fakeAudio();
		const create = vi.fn((_src: string) => audio);

		playLevelUpApplause(create);

		expect(create).toHaveBeenCalledTimes(1);
		expect(typeof create.mock.calls[0][0]).toBe('string');
		expect(audio.play).toHaveBeenCalledTimes(1);
		expect(audio.volume).toBe(APPLAUSE_VOLUME);
	});

	it('fades to silence and pauses when stopped, and a second stop does nothing', () => {
		const audio = fakeAudio();
		const stop = playLevelUpApplause(() => audio);

		stop();
		vi.advanceTimersByTime(APPLAUSE_STOP_FADE_MS / 2);
		expect(audio.volume).toBeGreaterThan(0);
		expect(audio.volume).toBeLessThan(APPLAUSE_VOLUME);
		expect(audio.pause).not.toHaveBeenCalled();

		vi.advanceTimersByTime(APPLAUSE_STOP_FADE_MS);
		expect(audio.volume).toBe(0);
		expect(audio.pause).toHaveBeenCalledTimes(1);

		stop();
		vi.advanceTimersByTime(APPLAUSE_STOP_FADE_MS * 2);
		expect(audio.pause).toHaveBeenCalledTimes(1);
	});

	// Vitest fails the run on an unhandled rejection, so a refused start that
	// escaped the player would fail this test.
	it('goes on silently when the browser refuses to start playback', async () => {
		const refused = Object.assign(new Error('play() needs a gesture'), { name: 'NotAllowedError' });
		const audio = fakeAudio(() => Promise.reject(refused));

		const stop = playLevelUpApplause(() => audio);
		await vi.runAllTimersAsync();

		expect(audio.play).toHaveBeenCalledTimes(1);
		expect(() => stop()).not.toThrow();
	});
});
