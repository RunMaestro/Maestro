/**
 * @file command-sound.test.ts
 *
 * The tick a quiet interface command plays. Its bounds are what keep it from
 * being heard as speech: shorter than the voice detector's entry window, soft,
 * and faded at both ends so it does not click.
 */

import { describe, it, expect } from 'vitest';

import {
	COMMAND_SOUND_DURATION_MS,
	COMMAND_SOUND_FADE_MS,
	COMMAND_SOUND_SAMPLE_RATE,
	commandSoundPcm,
} from '../../../../main/acappella/audio/command-sound';
import { DEFAULT_VAD_CONFIG } from '../../../../main/acappella/audio/vad';

function samples(): number[] {
	const { data } = commandSoundPcm();
	const view = new DataView(data);
	const out: number[] = [];
	for (let i = 0; i < data.byteLength; i += 2) out.push(view.getInt16(i, true) / 0x7fff);
	return out;
}

describe('commandSoundPcm', () => {
	it('is 50 ms or less, at the rate it says', () => {
		const { data, sampleRate } = commandSoundPcm();
		expect(sampleRate).toBe(COMMAND_SOUND_SAMPLE_RATE);
		const ms = (data.byteLength / 2 / sampleRate) * 1000;
		expect(ms).toBeGreaterThan(0);
		expect(ms).toBeLessThanOrEqual(50);
		expect(ms).toBeCloseTo(COMMAND_SOUND_DURATION_MS, 0);
	});

	it('stays shorter than the detector needs to open an utterance', () => {
		const entryWindowMs = DEFAULT_VAD_CONFIG.enterFrames * DEFAULT_VAD_CONFIG.frameMs;
		const { data, sampleRate } = commandSoundPcm();
		expect((data.byteLength / 2 / sampleRate) * 1000).toBeLessThan(entryWindowMs);
	});

	it('peaks at 0.2 of full scale or less, and is not silent', () => {
		const peak = Math.max(...samples().map(Math.abs));
		expect(peak).toBeLessThanOrEqual(0.2);
		expect(peak).toBeGreaterThan(0.05);
	});

	it('fades in and out instead of starting on a click', () => {
		const all = samples();
		const fade = Math.round((COMMAND_SOUND_SAMPLE_RATE * COMMAND_SOUND_FADE_MS) / 1000);
		expect(Math.abs(all[0])).toBe(0);
		expect(Math.abs(all[all.length - 1])).toBe(0);
		const edgePeak = Math.max(...all.slice(0, fade / 5).map(Math.abs));
		const middlePeak = Math.max(...all.slice(fade, all.length - fade).map(Math.abs));
		expect(edgePeak).toBeLessThan(middlePeak / 4);
	});

	it('hands out a fresh buffer each call', () => {
		expect(commandSoundPcm().data).not.toBe(commandSoundPcm().data);
	});
});
