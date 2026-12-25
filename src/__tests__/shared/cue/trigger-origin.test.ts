/** Whether a `cue trigger` came from a Cue run or from a person. */

import { describe, expect, it } from 'vitest';
import { cueTriggerOriginFromEnv, parseCueTriggerOrigin } from '../../../shared/cue/trigger-origin';

describe('cueTriggerOriginFromEnv', () => {
	it('reads the run from inside a Cue command, and a run with no id as a Cue run still', () => {
		expect(cueTriggerOriginFromEnv({ MAESTRO_QUERY_SOURCE: 'cue', CUE_RUN_ID: 'run-1' })).toEqual({
			runId: 'run-1',
		});
		expect(cueTriggerOriginFromEnv({ MAESTRO_QUERY_SOURCE: 'cue' })).toEqual({});
	});

	it('takes anything else for a person, a leftover run id included', () => {
		expect(cueTriggerOriginFromEnv({ CUE_RUN_ID: 'run-1' })).toBeUndefined();
		expect(cueTriggerOriginFromEnv({ MAESTRO_QUERY_SOURCE: 'user' })).toBeUndefined();
	});
});

describe('parseCueTriggerOrigin', () => {
	it('keeps the run id only, and refuses what is not an origin', () => {
		expect(parseCueTriggerOrigin({ runId: 'run-1', subscriptionName: 'forged' })).toEqual({
			runId: 'run-1',
		});
		expect(parseCueTriggerOrigin({ runId: 7 })).toEqual({});
		for (const value of [undefined, null, true, 'cue', []]) {
			expect(parseCueTriggerOrigin(value)).toBeUndefined();
		}
	});
});
