/** What a saved plan prints about its tasks, so that the app can tell them from changed ones. */

import { createHash } from 'crypto';
import type { PianolaPlan } from './pianola-tasks';

/** A short mark of each task's text, by its id. */
export const planMarks = ({ tasks }: Pick<PianolaPlan, 'tasks'>): Record<string, string> =>
	Object.fromEntries(
		tasks.map(({ id, prompt }) => [
			id,
			createHash('sha256').update(prompt).digest('hex').slice(0, 16),
		])
	);
