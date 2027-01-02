/**
 * A Cappella speaker route - hold the output device only while speaking.
 *
 * Capture and playback share one `AudioContext`, and an ordinary context keeps
 * the system output device running for as long as it exists. Hands-free listening
 * keeps that context alive all day, so the speakers (or a pair of headphones)
 * stayed open around the clock to play silence. Measured in Dec 2026, listening
 * cost 5.6% of a core with the device open and 3.5% without it.
 *
 * So the context starts on Chromium's `none` sink, which still pulls the graph:
 * microphone frames, and the voice track sent to a paired device, keep flowing.
 * The speaker is opened when there is speech to play and released once playback
 * has been quiet for a while.
 *
 * Speech is not clipped by opening late. Once the device is the sink its own
 * callback drives the context clock, so nothing is consumed before it runs.
 */

import { logger } from '../utils/logger';

const LOG_CONTEXT = 'ACappellaAudioHost';

/** Longer than the pause between two sentences or two quick replies. */
export const SPEAKER_RELEASE_MS = 30_000;

type SinkId = string | { type: 'none' };

const NO_DEVICE: SinkId = { type: 'none' };
/** The Web Audio spelling of "whatever the system default output is". */
const SYSTEM_DEFAULT_OUTPUT: SinkId = '';

/** Output routing on `AudioContext`, which TypeScript's DOM lib does not have yet. */
interface RoutableAudioContext {
	setSinkId?: (sinkId: SinkId) => Promise<void>;
}

/**
 * The context the audio host runs on. `playback` latency renders in larger
 * blocks: about 20 ms instead of 6, for a third fewer cycles on the audio thread.
 */
export function createAudioHostContext(): AudioContext {
	const options: AudioContextOptions & { sinkId: SinkId } = {
		latencyHint: 'playback',
		sinkId: NO_DEVICE,
	};
	return new AudioContext(options);
}

export class SpeakerRoute {
	private isOpen = false;
	/** Switches run one at a time; two overlapping `setSinkId` calls can settle out of order. */
	private switching: Promise<void> = Promise.resolve();
	private releaseTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly context: AudioContext) {}

	/** Resolves once the speaker is the output. Never rejects: silence is not a crash. */
	open(): Promise<void> {
		this.cancelRelease();
		if (!this.isOpen) {
			this.isOpen = true;
			this.switchTo(SYSTEM_DEFAULT_OUTPUT);
		}
		return this.switching;
	}

	/** Playback went quiet. Release the speaker unless more speech arrives first. */
	releaseWhenQuiet(): void {
		if (!this.isOpen || this.releaseTimer !== null) return;
		this.releaseTimer = setTimeout(() => {
			this.releaseTimer = null;
			this.isOpen = false;
			this.switchTo(NO_DEVICE);
		}, SPEAKER_RELEASE_MS);
	}

	dispose(): void {
		this.cancelRelease();
	}

	private cancelRelease(): void {
		if (this.releaseTimer !== null) clearTimeout(this.releaseTimer);
		this.releaseTimer = null;
	}

	private switchTo(sinkId: SinkId): void {
		this.switching = this.switching.then(async () => {
			try {
				await (this.context as unknown as RoutableAudioContext).setSinkId?.(sinkId);
			} catch (error) {
				// No output device, or the context closed under us. Marked closed so
				// the next sentence tries again instead of staying silent for good.
				this.isOpen = false;
				logger.warn(
					`Could not switch the audio output: ${error instanceof Error ? error.message : String(error)}`,
					LOG_CONTEXT
				);
			}
		});
	}
}
