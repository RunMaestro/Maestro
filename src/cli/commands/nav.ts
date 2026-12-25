// Navigation commands - drive the interface the way the keyboard does:
// Next / Previous Unread, Agent, and Tab, an agent or tab by its place
// (first, last, a number), the unread filters (the Left Bar
// bell and the tab bar filter), the Left Bar and the Right Bar, every command
// the command palette lists (read them, run one by id), a file by name, the
// browser tab in front, typing into the box that has focus (and taking typed
// text back off its end), and a read of
// where the window is. Beside the keyboard, the trackpad: scroll any part of
// the window, press what is on screen by name, look at what is there, and
// `stream`, which holds one connection open for gestures that follow each
// other faster than a process can start. Every verb rides
// the one `navigate_command` message to the primary window, which runs the
// same functions the shortcuts call, and every verb answers with where the
// window landed so a script can verify it.

import { createInterface } from 'node:readline';
import { withMaestroClient } from '../services/maestro-client';
import { sendSimpleCommand, failCommand, failFromError } from '../services/session-command';
import { isQuiet } from '../output/verbosity';
import {
	describePress,
	describeScroll,
	describeScrollPlace,
	gestureAreaNamed,
	GESTURE_AREAS,
	parseScrollWords,
	type PressMode,
	type ScreenReport,
} from '../../shared/interfaceGestures';
import { describeModal } from '../../shared/modalReport';
import {
	describeNavigateLocation,
	describePanelChange,
	describePanels,
	describeDismissed,
	describeErased,
	describeLanding,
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
import { describeWorkspaceOverview } from '../../shared/workspaceOverview';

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

export interface NavPressOptions extends NavOptions {
	/** The part of the window to look in. */
	in?: string;
	/** Which one, when several share the name; with no name, which entry of the list. */
	nth?: string;
	open?: boolean;
	expand?: boolean;
	collapse?: boolean;
	/** Look among the fields only, and put the caret in one. */
	focus?: boolean;
	/** Press a button that stops, deletes or publishes something. */
	confirm?: boolean;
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

/** The answer's fields for a script. The palette (`commands`) is its own verb. */
function navResultFields(result: NavigateResult): Record<string, unknown> {
	const { moved, location, filters, panels, modal, ran, file, code, candidates, url } = result;
	const { typedInto, typedLabel, submitted, scroll, pressed, screen } = result;
	return {
		moved,
		location,
		filters,
		panels,
		modal,
		ran,
		file,
		code,
		candidates,
		url,
		typedInto,
		typedLabel,
		submitted,
		scroll,
		pressed,
		screen,
	};
}

/** What `nav look` prints: where each part is, then one line per thing to press. */
function describeScreen(screen: ScreenReport | undefined): string {
	if (!screen) return 'Nothing on screen';
	return [
		...(screen.modal ? [`On top: ${screen.modal}`] : []),
		...screen.scrolls.map((scroll) => `${scroll.label}: ${describeScrollPlace(scroll)}`),
		...screen.targets.map((target) => {
			const state = [
				target.selected ? 'selected' : '',
				target.expanded === undefined ? '' : target.expanded ? 'expanded' : 'collapsed',
				target.disabled ? 'disabled' : '',
				target.guarded ? 'needs --confirm' : '',
				target.under ? `under ${target.under}` : '',
				target.focused ? 'has the caret' : '',
				target.value ? `set to ${target.value}` : '',
				target.offScreen ? 'scrolled away' : '',
			].filter(Boolean);
			return [target.area, target.kind, target.name, ...state].join('\t');
		}),
	].join('\n');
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
	if (!result.success) {
		const { code, candidates, modal } = result;
		const error = result.error || 'Navigate command failed';
		// The names it could have meant are half the answer, so a person sees them too.
		const near = !options.json && candidates?.length ? ` (${candidates.join(' | ')})` : '';
		return failCommand(`${error}${near}`, options.json, undefined, {
			...(code ? { code } : {}),
			...(candidates ? { candidates } : {}),
			...(modal !== undefined ? { modal } : {}),
		});
	}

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

	if (request.action === 'overview') {
		if (!result.overview) {
			return failCommand('This Maestro is too old to answer `nav overview`', options.json);
		}
		console.log(
			options.json
				? JSON.stringify(result.overview, null, 2)
				: describeWorkspaceOverview(result.overview).join('\n')
		);
		return;
	}

	if (options.json) {
		console.log(JSON.stringify(navResultFields(result), null, 2));
		return;
	}
	if (request.action !== 'where' && request.action !== 'look' && isQuiet()) return;
	const where = describeNavigateLocation(result.location);
	const landing = describeLanding(result);
	switch (request.action) {
		case 'unread-filter':
			console.log(describeUnreadFilters(result.filters));
			return;
		case 'where':
			// An older desktop answers without panels: say nothing about them.
			console.log(
				`${where}. ${describeUnreadFilters(result.filters)}.` +
					(result.panels ? ` ${describePanels(result.panels)}.` : '') +
					(result.modal !== undefined ? ` ${describeModal(result.modal)}.` : '')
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
			console.log(describeDismissed(result));
			return;
		case 'type':
			console.log(describeTyped(result));
			return;
		case 'erase':
			console.log(describeErased(result));
			return;
		case 'scroll':
			console.log(describeScroll(result.scroll));
			return;
		case 'press':
			console.log(describePress(result.pressed, request.mode, result.moved === true));
			return;
		case 'look':
			console.log(describeScreen(result.screen));
			return;
		case 'agent':
		case 'tab':
			if (!('direction' in request) && !result.moved) {
				console.log(`Already on ${landing}`);
				return;
			}
			console.log(result.moved ? landing : `Nothing to move to. Still on ${landing}`);
			return;
		default:
			console.log(result.moved ? landing : `Nothing to move to. Still on ${landing}`);
	}
}

/** `maestro-cli nav where` - the agent and tab in front, the unread filters, the panels, and the modal on top. */
export const navWhere = (options: NavOptions) => runNav({ action: 'where' }, options);

/** `maestro-cli nav overview` - every agent and tab, and which are unread, working, starred, snoozed or drafts. */
export const navOverview = (options: NavOptions) => runNav({ action: 'overview' }, options);

/** `maestro-cli nav unread [next|previous]` - the Next / Previous Unread Tab walk. */
export const navUnread = (direction: string | undefined, options: NavOptions) =>
	runNav({ action: 'unread', direction }, options);

/**
 * `maestro-cli nav agent [next|previous|first|last|N|name]` - Next / Previous Agent
 * (Cmd+] / Cmd+[), the agent at a place in that same walk, or one by name.
 */
export const navAgent = (target: string | undefined, options: NavOptions) =>
	runNav({ action: 'agent', ...navigateTargetFields(target) }, options);

/**
 * `maestro-cli nav tab [next|previous|first|last|N|name]` - Next / Previous Tab
 * (Cmd+Shift+] / Cmd+Shift+[), the tab at a place in the strip (Cmd+1 to Cmd+9,
 * Cmd+0), or one by name.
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

/**
 * `maestro-cli nav scroll <words...>` - scroll one part of the window. The words
 * come in any order and are the ones the voice Operator reads: `history down 10`,
 * `chat up half`, `down 300px`, `tabs right 3`, `modal bottom`.
 */
export const navScroll = async (words: string[], options: NavOptions) => {
	const scroll = parseScrollWords(words.join(' '));
	if (!scroll.ok) return failCommand(scroll.error, options.json);
	return runNav({ action: 'scroll', ...scroll.words }, options);
};

/** An area by its id or its everyday name ("left panel"), or the text itself for the parser to refuse. */
const areaField = (area: string | undefined) =>
	area === undefined ? {} : { area: gestureAreaNamed(area) ?? area };

/**
 * `maestro-cli nav press [name...]` - press what is on screen by the name it
 * shows: an entry, a tab inside a modal, a button. With no name, `--nth` counts
 * the entries of a list. A button that stops, deletes or publishes something is
 * refused (`code: needs-confirm`) until `--confirm`.
 */
export const navPress = async (name: string[], options: NavPressOptions) => {
	const modes = (['open', 'expand', 'collapse', 'focus'] as const).filter((mode) => options[mode]);
	if (modes.length > 1) {
		return failCommand('Use one of --open, --expand, --collapse or --focus', options.json);
	}
	const nth = options.nth;
	return runNav(
		{
			action: 'press',
			...(name.length > 0 ? { name: name.join(' ') } : {}),
			...(nth !== undefined ? { index: /^\d+$/.test(nth) ? Number(nth) : nth } : {}),
			...areaField(options.in),
			...(modes.length > 0 ? { mode: modes[0] satisfies PressMode } : {}),
			...(options.confirm ? { confirm: true } : {}),
		},
		options
	);
};

/** `maestro-cli nav look [area]` - where each part is scrolled to, and what a press can name. */
export const navLook = (area: string[], options: NavOptions) =>
	runNav({ action: 'look', ...areaField(area.length > 0 ? area.join(' ') : undefined) }, options);

/**
 * One line of `nav stream` as the message it stands for: a JSON request
 * (`{"action":"scroll","area":"history","direction":"down"}`), or a verb and
 * its words as they are typed after `nav`.
 */
export function parseStreamLine(
	line: string
): { ok: true; raw: Record<string, unknown> } | { ok: false; error: string } {
	if (line.startsWith('{')) {
		try {
			return { ok: true, raw: JSON.parse(line) as Record<string, unknown> };
		} catch {
			return { ok: false, error: 'Not valid JSON' };
		}
	}
	const [verb, ...words] = line.split(/\s+/);
	const rest = words.join(' ');
	switch (verb.toLowerCase()) {
		case 'scroll': {
			const scroll = parseScrollWords(rest);
			return scroll.ok ? { ok: true, raw: { action: 'scroll', ...scroll.words } } : scroll;
		}
		case 'press':
			return { ok: true, raw: { action: 'press', name: rest } };
		case 'open':
		case 'expand':
		case 'collapse':
		case 'focus':
			return { ok: true, raw: { action: 'press', name: rest, mode: verb.toLowerCase() } };
		case 'look':
			return { ok: true, raw: { action: 'look', ...areaField(rest || undefined) } };
		case 'where':
		case 'overview':
		case 'dismiss':
			return { ok: true, raw: { action: verb.toLowerCase() } };
		case 'unread':
			return { ok: true, raw: { action: 'unread', direction: words[0] } };
		case 'agent':
		case 'tab':
			return {
				ok: true,
				raw: { action: verb.toLowerCase(), ...navigateTargetFields(rest || undefined) },
			};
		case 'panel':
			return {
				ok: true,
				raw: { action: 'panel', side: words[0], mode: words[1], tab: words[2] },
			};
		default:
			return {
				ok: false,
				error: `Unknown verb "${verb}". Use scroll, press, open, expand, collapse, focus, look, where, overview, dismiss, unread, agent, tab, panel, or a JSON request`,
			};
	}
}

/**
 * `maestro-cli nav stream` - gestures over one held-open connection: a line in
 * on stdin, one line of JSON out for it, in order, until stdin ends. A refused
 * gesture is an answer like any other. A lost connection ends the stream with a
 * failure and is never retried: the gesture may have landed already.
 */
export async function navStream(input: NodeJS.ReadableStream = process.stdin): Promise<void> {
	const say = (answer: Record<string, unknown>) => console.log(JSON.stringify(answer));
	try {
		await withMaestroClient(async (client) => {
			say({ ready: true, areas: GESTURE_AREAS });
			for await (const text of createInterface({ input })) {
				const line = text.trim();
				if (!line) continue;
				const startedAt = performance.now();
				const read = parseStreamLine(line);
				const parsed = read.ok ? parseNavigateRequest(read.raw) : read;
				if (!parsed.ok) {
					say({ success: false, error: parsed.error });
					continue;
				}
				const result = await client.sendCommand<NavigateResult>(
					{ type: NAVIGATE_COMMAND, ...parsed.request },
					NAVIGATE_COMMAND_RESULT
				);
				say({
					success: result.success,
					...(result.error ? { error: result.error } : {}),
					...navResultFields(result),
					ms: Math.round(performance.now() - startedAt),
				});
			}
		});
	} catch (error) {
		return failFromError(error, true);
	}
}
