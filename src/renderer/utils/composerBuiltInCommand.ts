/**
 * composerBuiltInCommand - the slash commands Maestro answers itself.
 *
 * `/history`, `/wizard`, `/skills` and `/btw` run a Maestro action; none of them
 * is a message for the agent. The composer branches on this to run them, and
 * the Draft Messages service reads it to leave such a draft alone, since
 * queueing one would send the literal `/history` to the agent as a prompt.
 */

import type { ToolType } from '../types';
import { parseSideQuestion } from '../../shared/sideQuestion';

export type ComposerBuiltInCommand = 'btw' | 'history' | 'wizard' | 'skills';

/**
 * Which built-in `text` is for this provider, or null. `/skills` and `/btw`
 * are Claude Code only: for any other provider they are ordinary text. The
 * match is exact or command-plus-space, so `/wizardry` is not `/wizard`.
 */
export function matchComposerBuiltInCommand(
	text: string,
	toolType: ToolType
): ComposerBuiltInCommand | null {
	const command = text.trim();
	if (command === '/history') return 'history';
	if (command === '/wizard' || command.startsWith('/wizard ')) return 'wizard';
	if (toolType !== 'claude-code') return null;
	if (command === '/skills') return 'skills';
	return parseSideQuestion(command) !== null ? 'btw' : null;
}
