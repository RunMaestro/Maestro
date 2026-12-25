// `maestro-cli auto-drive filter`: the CLI half of the reply filter under Auto
// Drive in Edit Agent. The renderer runs the functions the form does.

import {
	sendSimpleCommand,
	failCommand,
	resolveAgentOrFail,
	type SimpleResult,
} from '../services/session-command';
import type { AutoDriveFilterCommandResult } from '../../shared/autoDriveFilterCommand';
import { autoDrivePatternLabel, describeAutoDriveFilterState } from '../../shared/autoDriveFilter';
import { errorText } from '../../shared/serializeError';

export interface AutoDriveFilterOptions {
	agent: string;
	regenerate?: boolean;
	json?: boolean;
}

export async function autoDriveFilter(options: AutoDriveFilterOptions): Promise<void> {
	const { json, regenerate } = options;
	const sessionId = resolveAgentOrFail(options.agent, json);
	let result: SimpleResult & AutoDriveFilterCommandResult;
	try {
		result = (await sendSimpleCommand(
			{
				type: 'auto_drive_filter_command',
				action: regenerate ? 'regenerate' : 'show',
				sessionId,
			},
			'auto_drive_filter_command_result'
		)) as SimpleResult & AutoDriveFilterCommandResult;
	} catch (error) {
		return failCommand(errorText(error), json);
	}
	const { success, error, instructions, enabled, state } = result;
	if (!success || !state) return failCommand(error || 'The Auto Drive filter command failed', json);

	if (json) {
		console.log(
			JSON.stringify({ success, agentId: sessionId, enabled, instructions, state }, null, 2)
		);
		return;
	}
	if (!enabled) console.log('Auto Drive is off on this agent.');
	console.log(describeAutoDriveFilterState(state));
	for (const pattern of state.filter?.patterns ?? []) {
		console.log(`  ${autoDrivePatternLabel(pattern)}: ${pattern.regex}`);
	}
}
