// Navigation commands - drive the interface the way the keyboard does:
// Next / Previous Unread, Agent, and Tab, an agent or tab by its place
// (first, last, a number), the unread filters (the Left Bar
// bell and the tab bar filter), the Left Bar and the Right Bar, every command
// the command palette lists (read them, run one by id), a file by name, the
// browser tab in front, typing into the box that has focus (and taking typed
// text back off its end), and a read of
// where the window is. Every verb rides
// the one `navigate_command` message to the primary window, which runs the
// same functions the shortcuts call, and every verb answers with where the
// window landed so a script can verify it.

import { sendSimpleCommand, failCommand, failFromError } from '../services/session-command';
import { isQuiet } from '../output/verbosity';
import {
	describeNavigateLocation,
	describePanelChange,
	describePanels,
	describeErased,
	describeTyped,
	describeUnreadFilters,
	NAVIGATE_COMMAND,
	NAVIGATE_COMMAND_RESULT,
	navigateTargetFields,
	parseNavigateRequest,
	type NavigateRequest,
	type NavigateResult,
	type PaletteCommandInfo,
} from '../../shared/interfaceNavigation';

export interface NavOptions {
	json?: boolean;
}

export interface NavPanelOptions extends NavOptions {
	/** The Right Bar tab to turn to: files, history, or autorun. */
	tab?: string;
}

export interface NavTypeOptions extends NavOptions {
	/** Press the box's own submit (Enter, or the composer's Send) after typing. */
	submit?: boolean;
	/** Type the text as given, with no spaces added around it. */
	exact?: boolean;
}

export interface NavCommandsOptions extends NavOptions {
	/** Keep only commands whose id, label or keywords contain this text. */
	search?: string;
}

/** Whether a palette row matches a `--search` text, by id, label or keyword. */
export function paletteCommandMatches(command: PaletteCommandInfo, search: string): boolean {
	const needle = search.trim().toLowerCase();
	if (!needle) return true;
	return [command.id, command.label, ...(command.keywords ?? [])].some((text) =>
		text.toLowerCase().includes(needle)
	);
}

async function runNav(
	raw: Record<string, unknown>,
	options: NavOptions & NavCommandsOptions
): Promise<void> {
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

	if (request.action === 'commands') {
		const commands = (result.commands ?? []).filter((command) =>
			paletteCommandMatches(command, options.search ?? '')
		);
		if (options.json) {
			console.log(JSON.stringify({ commands }, null, 2));
			return;
		}
		for (const command of commands) {
			console.log(
				`${command.id}\t${command.label}${command.shortcut ? `\t${command.shortcut}` : ''}`
			);
		}
		return;
	}

	if (options.json) {
		const { moved, location, filters, panels, ran, file, candidates, url } = result;
		const { typedInto, typedLabel, submitted } = result;
		console.log(
			JSON.stringify(
				{
					moved,
					location,
					filters,
					panels,
					ran,
					file,
					candidates,
					url,
					typedInto,
					typedLabel,
					submitted,
				},
				null,
				2
			)
		);
		return;
	}
	if (request.action !== 'where' && isQuiet()) return;
	const where = describeNavigateLocation(result.location);
	switch (request.action) {
		case 'unread-filter':
			console.log(describeUnreadFilters(result.filters));
			return;
		case 'where':
			// An older desktop answers without panels: say nothing about them.
			console.log(
				`${where}. ${describeUnreadFilters(result.filters)}.` +
					(result.panels ? ` ${describePanels(result.panels)}.` : '')
			);
			return;
		case 'panel':
			console.log(describePanelChange(request, result.panels));
			return;
		case 'command':
			console.log(`Ran ${result.ran?.label ?? request.id}`);
			return;
		case 'file':
			console.log(`Opened ${result.file?.path ?? request.query}`);
			return;
		case 'browse':
			console.log(`Browsing ${result.url ?? request.address}`);
			return;
		case 'dismiss':
			console.log(result.moved ? 'Closed the top modal' : 'Nothing was open to close');
			return;
		case 'type':
			console.log(describeTyped(result));
			return;
		case 'erase':
			console.log(describeErased(result));
			return;
		case 'agent':
		case 'tab':
			if ('index' in request && !result.moved) {
				console.log(`Already on ${where}`);
				return;
			}
			console.log(result.moved ? where : `Nothing to move to. Still on ${where}`);
			return;
		default:
			console.log(result.moved ? where : `Nothing to move to. Still on ${where}`);
	}
}

/** `maestro-cli nav where` - the agent and tab in front, and the unread filters. */
export const navWhere = (options: NavOptions) => runNav({ action: 'where' }, options);

/** `maestro-cli nav unread [next|previous]` - the Next / Previous Unread Tab walk. */
export const navUnread = (direction: string | undefined, options: NavOptions) =>
	runNav({ action: 'unread', direction }, options);

/**
 * `maestro-cli nav agent [next|previous|first|last|N]` - Next / Previous Agent
 * (Cmd+] / Cmd+[), or the agent at a place in that same walk.
 */
export const navAgent = (target: string | undefined, options: NavOptions) =>
	runNav({ action: 'agent', ...navigateTargetFields(target) }, options);

/**
 * `maestro-cli nav tab [next|previous|first|last|N]` - Next / Previous Tab
 * (Cmd+Shift+] / Cmd+Shift+[), or the tab at a place in the strip (Cmd+1 to Cmd+9, Cmd+0).
 */
export const navTab = (target: string | undefined, options: NavOptions) =>
	runNav({ action: 'tab', ...navigateTargetFields(target) }, options);

/** `maestro-cli nav unread-filter <agents|tabs|both> <on|off|toggle>` - the unread filters. */
export const navUnreadFilter = (scope: string, mode: string, options: NavOptions) =>
	runNav({ action: 'unread-filter', scope, mode }, options);

/**
 * `maestro-cli nav panel <left|right> [open|close|toggle] [--tab <tab>]` - the
 * Left Bar and the Right Bar, and the Right Bar's Files / History / Auto Run.
 */
export const navPanel = (side: string, mode: string | undefined, options: NavPanelOptions) =>
	runNav({ action: 'panel', side, mode, tab: options.tab }, options);

/** `maestro-cli nav commands [--search <text>]` - every command the command palette lists now. */
export const navCommands = (options: NavCommandsOptions) => runNav({ action: 'commands' }, options);

/** `maestro-cli nav run <command-id>` - run one command palette row, as picking it does. */
export const navRun = (id: string, options: NavOptions) =>
	runNav({ action: 'command', id }, options);

/** `maestro-cli nav file <query...>` - open the file Fuzzy File Search ranks first. */
export const navFile = (query: string[], options: NavOptions) =>
	runNav({ action: 'file', query: query.join(' ') }, options);

/** `maestro-cli nav browse <address...>` - point the browser tab in front at an address. */
export const navBrowse = (address: string[], options: NavOptions) =>
	runNav({ action: 'browse', address: address.join(' ') }, options);

/** `maestro-cli nav dismiss` - Escape: close the modal on top. */
export const navDismiss = (options: NavOptions) => runNav({ action: 'dismiss' }, options);

/**
 * `maestro-cli nav type <text...> [--submit] [--exact]` - type into the box
 * that has focus (or the composer of the tab in front), and with `--submit`
 * press its Enter or Send. `--exact` types the text as given, with no spaces
 * added around it.
 */
export const navType = (text: string[], options: NavTypeOptions) =>
	runNav(
		{
			action: 'type',
			text: text.join(' '),
			...(options.submit ? { submit: true } : {}),
			...(options.exact ? { exact: true } : {}),
		},
		options
	);

/**
 * `maestro-cli nav erase <text...>` - take text back off the end of the box
 * `nav type` types into, only when that box still ends with exactly it.
 */
export const navErase = (text: string[], options: NavOptions) =>
	runNav({ action: 'erase', text: text.join(' ') }, options);
