/**
 * How an agent launches, for a one-answer helper turn (Auto Drive, a delegation
 * summary) whose Local Models source is a provider. The renderer reads it off
 * the agent with `helperTurnLaunch()`; main runs it with `answerOnProvider()`.
 */

import type { ClaudeTokenSourceFields } from './claudeTokenMode';

export interface HelperTurnLaunch {
	agentType: string;
	cwd: string;
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	/** The model the tab's chat turns use. */
	customModel?: string;
	claudeTokenSource?: ClaudeTokenSourceFields;
}
