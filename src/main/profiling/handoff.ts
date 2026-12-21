/**
 * Hand a saved performance bundle to the agent chosen when the capture started.
 *
 * Runs in the main process, right after the bundle is written, from BOTH stop
 * paths (the desktop `debug:stopProfiling` handler and the CLI's
 * `profiling_stop`), so the target is honored no matter who ended the recording.
 *
 * Delivery is a NEW background AI tab on the target agent carrying the analysis
 * prompt - never whatever tab the user is in - through the one main-process
 * "new tab with prompt" path (`requestNewAITabWithPrompt`, or the web server's
 * callback that wraps it). The bundle stays on disk either way, so a target
 * that no longer exists costs the user nothing but the hand-off.
 */

import { logger } from '../utils/logger';
import {
	buildProfileAnalysisPrompt,
	type ProfilingHandoffResult,
	type ProfilingSendTarget,
} from '../../shared/profilingOptions';

/** Opens a new AI tab on `sessionId` and sends `prompt` into it, in the background. */
export type NewAITabWithPromptSender = (
	sessionId: string,
	prompt: string,
	background?: boolean
) => Promise<{ success: boolean; error?: string }>;

export async function handOffProfileToAgent(
	bundlePath: string,
	target: ProfilingSendTarget,
	send: NewAITabWithPromptSender
): Promise<ProfilingHandoffResult> {
	const base = { agentId: target.agentId, agentName: target.agentName };
	try {
		const result = await send(target.agentId, buildProfileAnalysisPrompt(bundlePath), true);
		if (result.success) {
			logger.info(`[Profiling] Sent ${bundlePath} to ${target.agentName} for analysis`);
			return { ...base, delivered: true };
		}
		logger.warn(`[Profiling] Could not send profile to ${target.agentName}: ${result.error}`);
		return { ...base, delivered: false, error: result.error || 'The agent did not accept it' };
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		logger.warn(`[Profiling] Could not send profile to ${target.agentName}: ${error}`);
		return { ...base, delivered: false, error };
	}
}
