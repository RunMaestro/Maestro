/**
 * Whether the agent that judges for Pianola may answer by itself. PURE.
 *
 * It is only ever asked about a question no rule fits, that is not high risk, and
 * only where a decision profile was saved. This switch can take that away;
 * nothing can widen it.
 */

export const PIANOLA_JUDGE_ANSWERS_SETTING = 'pianolaJudgeAnswers';

/** On unless switched off: saving a decision profile is what puts it to use. */
export const judgeAnswersAllowed = (setting: unknown): boolean => setting !== false;

export interface PianolaJudgeState {
	/** The user's switch. */
	allowed: boolean;
	/** A saved decision profile applies to every project. */
	everywhere: boolean;
	/** Project folders with a decision profile of their own. */
	projects: string[];
}

/** Whether any question could be judged at all right now. */
export const judgeInUse = (judge: PianolaJudgeState): boolean =>
	judge.allowed && (judge.everywhere || judge.projects.length > 0);
