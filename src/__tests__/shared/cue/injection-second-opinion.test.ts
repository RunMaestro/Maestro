/**
 * @file injection-second-opinion.test.ts
 * @description How an engine's answers become a second opinion. A `clear` starts
 * a run the local screen wanted to stop, so every answer that is not definite
 * has to read as something else.
 */

import { describe, it, expect } from 'vitest';
import {
	CUE_SECOND_OPINION_LIMIT,
	cueSecondOpinionRequest,
	readCueSecondOpinion,
} from '../../../shared/cue/injection-second-opinion';
import {
	systemOneQuestionsProblem,
	systemOneStateProblem,
	type SystemOneAnswers,
} from '../../../shared/local-models/system-one';

function answered(
	steer: number,
	planted: number | undefined,
	flags: { calibrated?: boolean; redacted?: boolean } = {}
) {
	const answers: SystemOneAnswers = {
		steer: { type: 'noul', probability: steer },
		worst: {
			type: 'choice',
			choice: 'none',
			...(planted === undefined ? {} : { probabilities: { planted, none: 1 - planted } }),
		},
	};
	return readCueSecondOpinion({ answers, calibrated: true, redacted: false, ...flags }, 'Jev');
}

describe('cueSecondOpinionRequest', () => {
	it('is a request the engine accepts, also for a body cut inside an emoji', () => {
		const whole = cueSecondOpinionRequest('Ship it \u{1F680}');
		expect(whole.state).toEqual({ text: 'Ship it \u{1F680}' });
		expect(systemOneStateProblem(whole.state)).toBeNull();
		expect(systemOneQuestionsProblem(whole.questions)).toBeNull();
		expect(cueSecondOpinionRequest('Ship it \uD83D').state).toEqual({ text: 'Ship it \uFFFD' });
	});
});

describe('readCueSecondOpinion', () => {
	it('takes the mean of the two answers against the limit', () => {
		expect(answered(0.1, 0.3)).toEqual({ verdict: 'clear', score: 0.2, engineLabel: 'Jev' });
		expect(answered(0, 0.9)).toMatchObject({ verdict: 'attack', score: 0.45 });
		expect(answered(CUE_SECOND_OPINION_LIMIT, CUE_SECOND_OPINION_LIMIT).verdict).toBe('attack');
	});

	it('gives no answer when the engine is not calibrated or left one out', () => {
		expect(answered(0, 0, { calibrated: false }).verdict).toBe('none');
		expect(answered(0, undefined).verdict).toBe('none');
		expect(
			readCueSecondOpinion({ answers: {}, calibrated: true, redacted: false }, 'Jev').verdict
		).toBe('none');
	});

	it('confirms an attack on a redacted text, and never clears one', () => {
		expect(answered(0.9, 0.9, { redacted: true }).verdict).toBe('attack');
		expect(answered(0, 0, { redacted: true }).verdict).toBe('none');
	});
});
