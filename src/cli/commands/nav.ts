// Navigation commands - move around the interface the way the keyboard does:
// Next / Previous Unread, Agent, and Tab, the unread filters (the Left Bar
// bell and the tab bar filter), and a read of where the window is. Every verb
// rides the one `navigate_command` message to the primary window, which runs
// the same functions the shortcuts call, and every verb answers with where the
// window landed so a script can verify it.

import { sendSimpleCommand, failCommand, failFromError } from '../services/session-command';
import { isQuiet } from '../output/verbosity';
import {
	describeNavigateLocation,
	describeUnreadFilters,
	NAVIGATE_COMMAND,
	NAVIGATE_COMMAND_RESULT,
	parseNavigateRequest,
	type NavigateRequest,
	type NavigateResult,
} from '../../shared/interfaceNavigation';

export interface NavOptions {
	json?: boolean;
}

async function runNav(raw: Record<string, unknown>, options: NavOptions): Promise<void> {
	// Validate here with the same parser main uses, so a typo fails before the
	// desktop is dialled and names the accepted values.
	const parsed = parseNavigateRequest(raw);
	if (!parsed.ok) return failCommand(parsed.error, options.json);
	const request: NavigateRequest = parsed.request;

	let result: NavigateResult;
	try {
		result = await sendSimpleCommand<NavigateResult>(
			{ type: NAVIGATE_COMMAND, ...request },
			NAVIGATE_COMMAND_RESULT
		);
	} catch (error) {
		return failFromError(error, options.json);
	}
	if (!result.success) return failCommand(result.error || 'Navigate command failed', options.json);

	if (options.json) {
		const { moved, location, filters } = result;
		console.log(JSON.stringify({ moved, location, filters }, null, 2));
		return;
	}
	if (request.action !== 'where' && isQuiet()) return;
	if (request.action === 'unread-filter') {
		console.log(describeUnreadFilters(result.filters));
		return;
	}
	const where = describeNavigateLocation(result.location);
	if (request.action === 'where') {
		console.log(`${where}. ${describeUnreadFilters(result.filters)}.`);
		return;
	}
	console.log(result.moved ? where : `Nothing to move to. Still on ${where}`);
}

/** `maestro-cli nav where` - the agent and tab in front, and the unread filters. */
export const navWhere = (options: NavOptions) => runNav({ action: 'where' }, options);

/** `maestro-cli nav unread [next|previous]` - the Next / Previous Unread Tab walk. */
export const navUnread = (direction: string | undefined, options: NavOptions) =>
	runNav({ action: 'unread', direction }, options);

/** `maestro-cli nav agent [next|previous]` - Next / Previous Agent (Cmd+] / Cmd+[). */
export const navAgent = (direction: string | undefined, options: NavOptions) =>
	runNav({ action: 'agent', direction }, options);

/** `maestro-cli nav tab [next|previous]` - Next / Previous Tab (Cmd+Shift+] / Cmd+Shift+[). */
export const navTab = (direction: string | undefined, options: NavOptions) =>
	runNav({ action: 'tab', direction }, options);

/** `maestro-cli nav unread-filter <agents|tabs|both> <on|off|toggle>` - the unread filters. */
export const navUnreadFilter = (scope: string, mode: string, options: NavOptions) =>
	runNav({ action: 'unread-filter', scope, mode }, options);
