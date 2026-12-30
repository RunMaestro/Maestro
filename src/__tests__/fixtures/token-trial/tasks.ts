/** The tasks of the token savings trial. */

import { writeFileSync } from 'fs';
import * as path from 'path';
import type { TrialTask } from '../../helpers/tokenTrial';
import { BUILD_LOG_TURNS, buildLog } from './build-log';

/** Reads one log twice: enough for every arm to show that it is in effect. */
const smoke: TrialTask = {
	id: 'smoke',
	set: 'smoke',
	prompts: BUILD_LOG_TURNS.slice(0, 3),
	allowedTools: ['Bash(cat build.log)', 'Bash(rtk read build.log)'],
	setup: (dir) => writeFileSync(path.join(dir, 'build.log'), buildLog()),
	check: ({ replies }) => {
		if (!/billing/i.test(replies[0])) return 'the first answer does not name the billing module';
		if (!/invoice\.ts/.test(replies[1]) || !/212/.test(replies[1])) {
			return 'the second answer does not name src/billing/invoice.ts line 212';
		}
		return null;
	},
};

export const TRIAL_TASKS: readonly TrialTask[] = [smoke];
