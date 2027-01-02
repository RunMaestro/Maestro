/**
 * Which line the live captions show, and how each caption option maps to type.
 *
 * The rule that matters: A Cappella speaking wins, then (only with "Show what I
 * say" on) the words the user is saying, then the finished request while it is
 * routed. And nothing at all when no one is talking, so a caption never hangs
 * over the work claiming speech.
 */

import { describe, expect, it } from 'vitest';
import {
	CAPTION_FONT_SIZES,
	captionFontFamily,
	captionPlacement,
	selectVoiceCaption,
	selectVoiceCaptionThinking,
} from '../../../../renderer/components/ACappella/voiceCaptionModel';
import { MONO_FALLBACK_STACK } from '../../../../shared/fontStack';
import type { VoiceSpeechRun } from '../../../../shared/acappella/hud-state';

function speech(sentences: string[]): VoiceSpeechRun {
	return {
		utteranceId: 'u-1',
		sentenceCount: sentences.length,
		streaming: false,
		sentences,
		endedReason: null,
	};
}

const YOU = { showYou: true };

const quiet = {
	state: 'listening' as const,
	partialTranscript: '',
	utterance: null,
	speech: null,
};

describe('selectVoiceCaption', () => {
	it('shows nothing while nobody is talking', () => {
		expect(selectVoiceCaption(quiet, YOU)).toBeNull();
		expect(
			selectVoiceCaption({ ...quiet, state: 'idle', utterance: 'old request' }, YOU)
		).toBeNull();
	});

	it('shows the words being recognised as the user speaks', () => {
		expect(selectVoiceCaption({ ...quiet, partialTranscript: ' go to backend ' }, YOU)).toEqual({
			speaker: 'you',
			text: 'go to backend',
		});
	});

	it('keeps the finished request on screen while it is handled', () => {
		for (const state of ['transcribing', 'routing', 'dispatching'] as const) {
			expect(selectVoiceCaption({ ...quiet, state, utterance: 'next unread' }, YOU)).toEqual({
				speaker: 'you',
				text: 'next unread',
			});
		}
	});

	it('shows the sentence being spoken, the latest one, over everything else', () => {
		expect(
			selectVoiceCaption(
				{
					...quiet,
					state: 'speaking',
					partialTranscript: 'barge in',
					utterance: 'what changed',
					speech: speech(['First.', 'Second.']),
				},
				YOU
			)
		).toEqual({ speaker: 'assistant', text: 'Second.' });
	});

	it('falls back to the user when a speech run has no sentences yet', () => {
		expect(
			selectVoiceCaption(
				{
					...quiet,
					state: 'speaking',
					partialTranscript: 'hello',
					speech: speech([]),
				},
				YOU
			)
		).toEqual({ speaker: 'you', text: 'hello' });
	});

	it('never captions the user with "Show what I say" off, the default', () => {
		const off = { showYou: false };
		expect(selectVoiceCaption({ ...quiet, partialTranscript: 'go to backend' }, off)).toBeNull();
		expect(
			selectVoiceCaption({ ...quiet, state: 'routing', utterance: 'next unread' }, off)
		).toBeNull();
		expect(
			selectVoiceCaption({ ...quiet, state: 'speaking', speech: speech(['Done.']) }, off)
		).toEqual({ speaker: 'assistant', text: 'Done.' });
	});
});

describe('selectVoiceCaptionThinking', () => {
	const working = { agentSessionId: 'agent-1', agentName: 'Backend' };
	const waiting = {
		state: 'dispatching' as const,
		speech: null,
		working,
		scope: { kind: 'agent' as const, sessionId: 'agent-2' },
	};

	it('names the agent that has the request, not the one voice moved to', () => {
		expect(selectVoiceCaptionThinking(waiting)).toBe('Backend is thinking');
	});

	it('stays through "still working", and goes when the reply itself is spoken', () => {
		const aside = { ...speech(['It is still working on that one.']), aside: true };
		expect(selectVoiceCaptionThinking({ ...waiting, state: 'speaking', speech: aside })).toBe(
			'Backend is thinking'
		);
		expect(
			selectVoiceCaptionThinking({ ...waiting, state: 'speaking', speech: speech(['Done.']) })
		).toBeNull();
	});

	it('goes by the room for a Group Chat round, and is quiet with nothing sent', () => {
		expect(
			selectVoiceCaptionThinking({
				...waiting,
				working: null,
				scope: { kind: 'group-chat', groupChatId: 'g1', name: 'Launch' },
			})
		).toBe('Launch is thinking');
		expect(selectVoiceCaptionThinking({ ...waiting, working: null })).toBeNull();
		expect(selectVoiceCaptionThinking({ ...waiting, state: 'listening' })).toBeNull();
	});
});

describe('caption appearance', () => {
	it('grows with each size step', () => {
		const sizes = [
			CAPTION_FONT_SIZES.small,
			CAPTION_FONT_SIZES.medium,
			CAPTION_FONT_SIZES.large,
			CAPTION_FONT_SIZES.huge,
		];
		expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
	});

	it('maps each font choice to a family, following the app for "interface"', () => {
		expect(captionFontFamily('interface')).toBe('inherit');
		expect(captionFontFamily('mono')).toBe(MONO_FALLBACK_STACK);
		expect(captionFontFamily('serif')).toContain('serif');
	});

	it('centres horizontally at every position and vertically only at center', () => {
		expect(captionPlacement('center')).toEqual({ top: '50%', transform: 'translate(-50%, -50%)' });
		expect(captionPlacement('top')).toMatchObject({ top: '10%', transform: 'translateX(-50%)' });
		expect(captionPlacement('bottom')).toMatchObject({
			bottom: '10%',
			transform: 'translateX(-50%)',
		});
	});
});
