// Curtains commands - close, open, or read the theatre curtain that comes
// across every Maestro window. Every verb rides the one `curtains_command`
// message to the same main-process controller the palette command and the
// hotkey use, and every verb answers with the state after it, so a script can
// verify what it just did.
//
// The curtain is a visual screen, not a lock: agents, Auto Run and Cue keep
// running behind it, and anyone at the keyboard can raise it.

import {
	sendSimpleCommand,
	failCommand,
	failFromError,
	type SimpleResult,
} from '../services/session-command';
import { isQuiet } from '../output/verbosity';
import {
	CURTAINS_COMMAND,
	CURTAINS_COMMAND_RESULT,
	describeCurtainsState,
	type CurtainsAction,
	type CurtainsState,
} from '../../shared/curtains';

export interface CurtainsOptions {
	json?: boolean;
}

interface CurtainsResponse extends SimpleResult {
	state?: CurtainsState;
}

async function sendCurtains(action: CurtainsAction, json?: boolean): Promise<CurtainsState> {
	let result: CurtainsResponse;
	try {
		result = await sendSimpleCommand<CurtainsResponse>(
			{ type: CURTAINS_COMMAND, action },
			CURTAINS_COMMAND_RESULT
		);
	} catch (error) {
		return failFromError(error, json);
	}
	if (!result.success) return failCommand(result.error || 'Curtains command failed', json);
	if (!result.state) return failCommand('Curtains response carried no state', json);
	return result.state;
}

async function runVerb(action: CurtainsAction, options: CurtainsOptions): Promise<void> {
	const state = await sendCurtains(action, options.json);
	if (options.json) {
		console.log(JSON.stringify(state, null, 2));
		return;
	}
	if (action !== 'status' && isQuiet()) return;
	console.log(describeCurtainsState(state));
}

/** `maestro-cli curtains close` - bring the curtains across every window. */
export const curtainsClose = (options: CurtainsOptions) => runVerb('close', options);
/** `maestro-cli curtains open` - raise them in every window. */
export const curtainsOpen = (options: CurtainsOptions) => runVerb('open', options);
/** `maestro-cli curtains status` - closed or open. */
export const curtainsStatus = (options: CurtainsOptions) => runVerb('status', options);
