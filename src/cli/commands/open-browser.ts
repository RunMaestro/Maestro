// Open/close browser commands - manage browser tabs in the Maestro desktop app.
//
// `--background` creates the tab without moving the user: the active agent is
// left alone and the new tab does not become the visible one. This verb has had
// the flag since it shipped and is the model the others now follow. Agents doing
// research should always pass it, then `close-browser <tab-id>` when done.

import { statSync } from 'fs';
import { fileURLToPath } from 'url';
import { resolveTargetSessionId } from '../services/maestro-client';
import { resolveAiTabOption } from '../services/ai-tab-option';
import {
	failCommand,
	failPlain,
	resolveAgentOrActive,
	runDesktopCommand,
} from '../services/session-command';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import { localPathToFileUrl, parseOpenBrowserTabUrl } from '../../shared/browserTabUrl';
import { isHtmlFile } from '../../shared/fileCategories';
import { resolveCliPath } from '../utils/parse';
import {
	BROWSER_PICK_RECT_MIN_SIDE,
	BROWSER_PICK_TIMEOUT_MS,
	formatBrowserPickRect,
	parseBrowserPickRect,
	type BrowserPickTarget,
} from '../../shared/coworkingBrowser';
import type {
	DesignPickCommandRequest,
	DesignPickCommandResult,
	DesignPickSummary,
} from '../../shared/designPickCommands';
import {
	BROWSER_VIEWPORT_PRESETS,
	browserViewportWidth,
	describeBrowserViewport,
	parseBrowserViewportPreset,
	type BrowserViewportPreset,
} from '../../shared/browserViewport';
import type { BrowserTunnelStatus } from '../../shared/browserTunnel';
import { ExitCode } from '../exit-codes';

interface OpenBrowserOptions {
	agent?: string;
	background?: boolean;
	focus?: boolean;
	json?: boolean;
}

interface CloseBrowserOptions {
	json?: boolean;
}

/**
 * Whether the argument is a local path rather than a URL: absolute, `~`, or
 * explicitly relative (`./`, `../`). A bare `page.html` stays a hostname, the
 * same way `example.com` does.
 */
function looksLikeLocalPath(input: string): boolean {
	return /^(?:[/~]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(input);
}

/** Why a local file cannot be opened, or null when it is a regular file. */
function localFileProblem(filePath: string): string | null {
	try {
		return statSync(filePath).isFile() ? null : `Not a file: ${filePath}`;
	} catch {
		return `File not found: ${filePath}`;
	}
}

export type OpenBrowserTarget = { ok: true; url: string } | { ok: false; error: string };

/**
 * Turn what the user typed into the URL the browser tab loads. Accepts http(s)
 * URLs (scheme-less input gets https://), `file://` URLs, and paths to a local
 * .html/.htm file, which become `file://` URLs. A local file must exist: the
 * CLI runs on the same machine as the desktop app, so a typo is caught here
 * instead of opening a tab on an error page.
 */
export function resolveOpenBrowserTarget(input: string): OpenBrowserTarget {
	const trimmed = input.trim();
	if (!trimmed) return { ok: false, error: 'URL cannot be empty' };

	let candidate = trimmed;
	if (looksLikeLocalPath(trimmed)) {
		const filePath = resolveCliPath(trimmed);
		const problem = localFileProblem(filePath);
		if (problem) return { ok: false, error: problem };
		if (!isHtmlFile(filePath)) {
			return {
				ok: false,
				error: `Only .html/.htm files open as a path (got ${filePath}); pass a file:// URL to open another file type`,
			};
		}
		// Still goes through the URL rules below, so a UNC path is refused
		// here exactly as a `file://server/share` URL is.
		candidate = localPathToFileUrl(filePath);
	}

	const parsed = parseOpenBrowserTabUrl(candidate, { defaultScheme: 'https', allowFile: true });
	if (!parsed.ok) {
		if (parsed.reason === 'invalid') return { ok: false, error: `Invalid URL: ${input}` };
		if (parsed.reason === 'network-file') {
			return { ok: false, error: `Network file URLs are not supported: ${input}` };
		}
		return {
			ok: false,
			error: `Only http(s) and file:// URLs are supported (got ${parsed.protocol})`,
		};
	}

	if (parsed.protocol === 'file:') {
		let filePath: string;
		try {
			filePath = fileURLToPath(parsed.url);
		} catch {
			return { ok: false, error: `Invalid file URL: ${input}` };
		}
		const problem = localFileProblem(filePath);
		if (problem) return { ok: false, error: problem };
	}

	return { ok: true, url: parsed.url };
}

export async function openBrowser(url: string, options: OpenBrowserOptions): Promise<void> {
	const sessionId = resolveTargetSessionId(options.agent);

	const target = resolveOpenBrowserTarget(url);
	if (!target.ok) {
		failPlain(target.error);
	}
	const openUrl = target.url;

	const background = resolveBackgroundFlag(options, 'open-browser');

	await runDesktopCommand<{
		type: string;
		success: boolean;
		error?: string;
		tabId?: string;
	}>({
		payload: { type: 'open_browser_tab', sessionId, url: openUrl, background },
		responseType: 'open_browser_tab_result',
		json: options.json,
		fallbackError: 'Failed to open browser tab',
		onSuccess: (result) => {
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						sessionId,
						url: openUrl,
						tabId: result.tabId ?? null,
						background,
					})
				);
			} else {
				console.log(`Opened ${openUrl} in Maestro${background ? ' (background tab)' : ''}`);
				// Surface the id in plain output too - it's the handle for
				// `close-browser`, and agents shouldn't need --json just to clean up.
				if (result.tabId) console.log(`  Tab: ${result.tabId}`);
			}
		},
	});
}

/**
 * Close a browser tab by the id `open-browser` returned. The owning agent is
 * resolved in the desktop app, so no --agent is needed.
 */
export async function closeBrowser(tabId: string, options: CloseBrowserOptions): Promise<void> {
	const trimmed = tabId.trim();
	if (!trimmed) return failPlain('Tab ID cannot be empty');

	await runDesktopCommand<{ type: string; success: boolean; error?: string }>({
		payload: { type: 'close_browser_tab', tabId: trimmed },
		responseType: 'close_browser_tab_result',
		json: options.json,
		fallbackError: 'Failed to close browser tab',
		onSuccess: () => {
			if (options.json) console.log(JSON.stringify({ success: true, tabId: trimmed }));
			else console.log(`Closed browser tab ${trimmed}`);
		},
	});
}

interface BrowserPickOptions {
	selector?: string;
	/** `x,y,width,height` in the page's CSS px; the region instead of an element. */
	rect?: string;
	note?: string;
	agent?: string;
	/** The AI tab the pick goes to (exact id or unique prefix); default the composer target. */
	aiTab?: string;
	background?: boolean;
	focus?: boolean;
	queue?: boolean;
	json?: boolean;
}

interface BrowserPickResult {
	type: string;
	success: boolean;
	error?: string;
	tabId?: string;
	browserId?: string;
	text?: string;
	screenshot?: boolean;
	aiTabId?: string;
	pickId?: string;
	queueItemId?: string;
	background?: boolean;
}

/** The desktop gives a pick BROWSER_PICK_TIMEOUT_MS; wait a little longer so
 *  its own error (tab not live, no match) reaches the caller instead of a bare
 *  CLI timeout. */
const BROWSER_PICK_CLI_TIMEOUT_MS = BROWSER_PICK_TIMEOUT_MS + 5_000;

/**
 * Design Mode by selector or by region: describe the first element matching
 * `--selector` in a browser tab (selector path, trimmed HTML, computed styles,
 * cropped screenshot), or list the outermost elements in the `--rect` box with
 * the region's screenshot, and stage it as a chip in the owning agent's
 * composer, as a click or a drag in Design Mode does. Exactly one of the two.
 * `<tab>` is the tab id `open-browser` printed, or the tab's Coworking id
 * (`browser:N`, which needs Coworking on).
 *
 * `--rect x,y,width,height` is in the page's CSS px from the top-left of its
 * viewport (what `getBoundingClientRect()` reports), so it names what is on
 * screen now; the page clips the box to its viewport, as a drag stops at the
 * page's edge.
 *
 * The chip is for the person at the composer; the caller gets the full block
 * the chip adds to the message at send, and the chip's id for `browser-picks`.
 *
 * `--queue` is the pick card's Queue button: the pick goes out as its own
 * message on the agent's execution queue (an idle agent starts it, a busy one
 * runs it after its turn) and no chip is staged. The composer and the view stay
 * as they are, so the caller gets the queue item's id for `queue remove`
 * instead of a chip id, and the same block.
 *
 * `--ai-tab` is the pick card's "To" dropdown: the AI tab the chip or the
 * queued message goes to. Left out, it is the agent's composer target (its
 * active AI tab, or the AI pane of the tiled group on screen).
 */
export async function browserPick(tab: string, options: BrowserPickOptions): Promise<void> {
	const fail = (error: string): never => failPlain(error, options.json);

	const tabRef = tab.trim();
	if (!tabRef) return fail('Tab cannot be empty');
	// An element or a region, never both: a flag that is present counts, even
	// blank, so a script that fills both is told rather than guessed for.
	if (options.selector !== undefined && options.rect !== undefined) {
		return fail('Pass --selector or --rect, not both');
	}
	let target: BrowserPickTarget;
	if (options.rect !== undefined) {
		const rect = parseBrowserPickRect(options.rect);
		if (!rect) {
			return fail(
				`--rect must be x,y,width,height in CSS px, with width and height at least ${BROWSER_PICK_RECT_MIN_SIDE} (got "${options.rect}")`
			);
		}
		target = { rect };
	} else {
		const selector = (options.selector ?? '').trim();
		if (!selector) return fail('--selector or --rect is required');
		target = { selector };
	}
	// How the summary names the pick: the selector, or the region as typed.
	const picked =
		target.rect !== undefined ? `region ${formatBrowserPickRect(target.rect)}` : target.selector;

	let sessionId = '';
	let aiTabId: string | undefined;
	try {
		// The agent the user has selected, not the first stored one: a pick lands
		// in a composer and can switch the view, so the wrong agent is visible harm.
		sessionId = resolveAgentOrActive(options.agent, 'whose tab you mean');
		aiTabId = resolveAiTabOption(sessionId, options.aiTab);
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}

	const background = resolveBackgroundFlag(options, 'browser-pick');

	await runDesktopCommand<BrowserPickResult>({
		payload: {
			type: 'pick_browser_element',
			sessionId,
			tab: tabRef,
			...target,
			...(options.note ? { note: options.note } : {}),
			...(aiTabId ? { aiTabId } : {}),
			background,
			...(options.queue ? { queue: true } : {}),
		},
		responseType: 'pick_browser_element_result',
		timeoutMs: BROWSER_PICK_CLI_TIMEOUT_MS,
		json: options.json,
		fallbackError: target.rect ? 'Failed to pick region' : 'Failed to pick element',
		onSuccess: (result) => {
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						sessionId,
						tabId: result.tabId ?? null,
						browserId: result.browserId ?? null,
						aiTabId: result.aiTabId ?? null,
						pickId: result.pickId ?? null,
						queueItemId: result.queueItemId ?? null,
						// What was asked for: one is set, the other null.
						selector: target.selector ?? null,
						rect: target.rect ?? null,
						screenshot: result.screenshot === true,
						background,
						text: result.text ?? '',
					})
				);
				return;
			}
			if (options.queue) {
				// Nothing moved, so there is no "(background)" to report.
				console.log(
					`Queued ${picked} from ${tabRef} for tab ${result.aiTabId ?? 'unknown'} as its own message`
				);
				// The handle for `queue remove`, like the chip id below.
				if (result.queueItemId) console.log(`  Queue item: ${result.queueItemId}`);
			} else {
				console.log(
					`Added ${picked} from ${tabRef} to the composer of tab ${result.aiTabId ?? 'unknown'}${
						background ? ' (background)' : ''
					}`
				);
				// The chip id is the handle for `browser-picks --remove`; a plain-mode
				// caller should not need --json to get it.
				if (result.pickId) console.log(`  Chip: ${result.pickId}`);
			}
			if (result.browserId) console.log(`  Coworking id: ${result.browserId}`);
			console.log(`  Screenshot: ${result.screenshot ? 'attached' : 'none'}`);
			// The chip in the composer is short; the caller gets what it adds at send.
			if (result.text) console.log(`\n${result.text}`);
		},
	});
}

interface BrowserPicksOptions {
	agent?: string;
	/** The AI tab whose chips to act on (exact id or unique prefix); default the composer target. */
	aiTab?: string;
	remove?: string;
	edit?: string;
	note?: string;
	json?: boolean;
}

/** One chip in plain output: id, kind and label, then what else it carries. */
function describeDesignPick(pick: DesignPickSummary): string {
	return [
		`${pick.id}  ${pick.kind}  ${pick.label}`,
		`  URL: ${pick.url || '(none)'}`,
		`  Note: ${pick.note || '(none)'}`,
		`  Screenshot: ${pick.screenshot ? 'attached' : 'none'}`,
	].join('\n');
}

/**
 * The Design Mode chips waiting in an agent's composer: the strip a person
 * sees above the message box. Lists the chips on the agent's composer target
 * tab (the tab a pick lands in) in the order they are sent, each with the
 * block it adds to the message; `--edit <pickId> --note <text>` replaces a
 * chip's note, as the chip's note box does (an empty note clears it);
 * `--remove <pickId>` takes one off, as the chip's X does. `--ai-tab` reads
 * another AI tab's chips: one a pick card's "To" or `browser-pick --ai-tab`
 * sent them to.
 */
export async function browserPicks(options: BrowserPicksOptions): Promise<void> {
	const { json } = options;
	if (options.remove !== undefined && options.edit !== undefined) {
		return failCommand('Pass --remove or --edit, not both', json);
	}
	const removeId = options.remove?.trim();
	if (options.remove !== undefined && !removeId) {
		return failCommand('--remove needs a chip id (from browser-picks or browser-pick)', json);
	}
	const editId = options.edit?.trim();
	if (options.edit !== undefined && !editId) {
		return failCommand('--edit needs a chip id (from browser-picks or browser-pick)', json);
	}
	if (editId && options.note === undefined) {
		return failCommand('--edit needs --note <text> (an empty note clears it)', json);
	}
	if (!editId && options.note !== undefined) {
		return failCommand('--note needs --edit <pickId> to say which chip', json);
	}

	let sessionId: string;
	let tabId: string | undefined;
	try {
		// The agent on screen, like `browser-pick`: the chips belong to a composer.
		sessionId = resolveAgentOrActive(options.agent, 'whose composer you mean');
		tabId = resolveAiTabOption(sessionId, options.aiTab);
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}

	const target = { sessionId, ...(tabId ? { tabId } : {}) };
	const request: DesignPickCommandRequest = removeId
		? { action: 'remove', ...target, pickId: removeId }
		: editId
			? { action: 'note', ...target, pickId: editId, note: options.note ?? '' }
			: { action: 'list', ...target };
	await runDesktopCommand<DesignPickCommandResult>({
		payload: { type: 'design_pick_command', ...request },
		responseType: 'design_pick_command_result',
		json,
		errorStyle: 'formatted',
		fallbackError: 'Design Mode chip command failed',
		onSuccess: (result) => {
			const aiTabId = result.aiTabId ?? null;
			const where = `the composer of tab ${aiTabId ?? 'unknown'}`;

			if (removeId) {
				const removed = result.removed ?? null;
				if (json) {
					console.log(JSON.stringify({ success: true, sessionId, aiTabId, removed }));
					return;
				}
				console.log(
					`Removed Design Mode chip ${removeId}${removed ? ` (${removed.label})` : ''} from ${where}`
				);
				return;
			}

			if (editId) {
				// The chip as it reads now, so the write is its own read.
				const edited = result.edited ?? null;
				if (json) {
					console.log(JSON.stringify({ success: true, sessionId, aiTabId, edited }));
					return;
				}
				console.log(`Updated the note on Design Mode chip ${editId} in ${where}`);
				if (edited) console.log(describeDesignPick(edited));
				return;
			}

			const picks = result.picks ?? [];
			if (json) {
				console.log(JSON.stringify({ success: true, sessionId, aiTabId, picks }));
				return;
			}
			if (picks.length === 0) {
				console.log(`No Design Mode chips in ${where}`);
				return;
			}
			console.log(`Design Mode chips in ${where} (${picks.length}):`);
			for (const pick of picks) console.log(`\n${describeDesignPick(pick)}\n\n${pick.text}`);
		},
	});
}

interface BrowserViewportOptions {
	agent?: string;
	json?: boolean;
}

interface BrowserViewportReply {
	type: string;
	success: boolean;
	error?: string;
	tabId?: string;
	browserId?: string;
	preset?: string;
	previous?: string;
}

/**
 * Set or read a browser tab's viewport preset: the width the tab shows its page
 * at (`fit`, `desktop` 1440, `laptop` 1280, `tablet` 768, `phone` 390), as the
 * toolbar's viewport control and the palette's `Browser: Viewport ...` entries
 * choose it. With a preset it sets it; without, it only reads. Either way it
 * reports the preset the tab shows afterwards and the one it showed before, so
 * a write is its own read and `Was:` is the way back.
 *
 * `<tab>` is the tab id `open-browser` printed, or the tab's Coworking id
 * (`browser:N`, which needs Coworking on). The preset is a saved field of the
 * tab, so the tab need not be on screen, and nothing moves the view.
 */
export async function browserViewport(
	tab: string,
	preset: string | undefined,
	options: BrowserViewportOptions
): Promise<void> {
	const { json } = options;
	const tabRef = tab.trim();
	if (!tabRef) return failCommand('Tab cannot be empty', json);

	// A preset that is given but is not one of the five is refused, never read as
	// "no preset": a script that typos `phone` must not get a quiet read back.
	let wanted: BrowserViewportPreset | undefined;
	if (preset !== undefined) {
		const parsed = parseBrowserViewportPreset(preset);
		if (!parsed) {
			return failCommand(
				`Unknown viewport preset "${preset}". Use one of: ${BROWSER_VIEWPORT_PRESETS.join(', ')}`,
				json
			);
		}
		wanted = parsed;
	}

	let sessionId: string;
	try {
		// The agent on screen, like `browser-pick`: the tab is looked up in its list.
		sessionId = resolveAgentOrActive(options.agent, 'whose tab you mean');
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}

	await runDesktopCommand<BrowserViewportReply>({
		payload: {
			type: 'browser_viewport',
			sessionId,
			tab: tabRef,
			...(wanted ? { preset: wanted } : {}),
		},
		responseType: 'browser_viewport_result',
		json,
		errorStyle: 'formatted',
		fallbackError: 'Failed to set or read the viewport',
		onSuccess: (result) => {
			// What the tab shows now, as the desktop read it back from the tab itself.
			const current = parseBrowserViewportPreset(result.preset);
			const previous = parseBrowserViewportPreset(result.previous);
			if (!current || !previous) {
				return failCommand("Maestro did not report the tab's viewport", json);
			}
			const changed = current !== previous;

			if (json) {
				console.log(
					JSON.stringify({
						success: true,
						sessionId,
						tabId: result.tabId ?? null,
						browserId: result.browserId ?? null,
						preset: current,
						width: browserViewportWidth(current),
						previous,
						changed,
					})
				);
				return;
			}
			if (!wanted) {
				console.log(`The viewport of ${tabRef} is ${describeBrowserViewport(current)}`);
			} else if (changed) {
				console.log(`Set the viewport of ${tabRef} to ${describeBrowserViewport(current)}`);
				console.log(`  Was: ${describeBrowserViewport(previous)}`);
			} else {
				console.log(`The viewport of ${tabRef} is already ${describeBrowserViewport(current)}`);
			}
		},
	});
}

interface BrowserTunnelOptions {
	agent?: string;
	retry?: boolean;
	json?: boolean;
}

/**
 * `maestro-cli browser-tunnel [--agent <id>] [--retry]`: what the pill and the notice of a browser
 * tab show. A tunnel that is down is a failed check, so the command exits 1.
 */
export async function browserTunnel(options: BrowserTunnelOptions): Promise<void> {
	const { json } = options;
	let sessionId: string;
	try {
		sessionId = resolveAgentOrActive(options.agent, 'whose browser tabs you mean');
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}
	await runDesktopCommand<{ success: boolean; error?: string; status?: BrowserTunnelStatus }>({
		payload: { type: 'browser_tunnel', sessionId, ...(options.retry ? { retry: true } : {}) },
		responseType: 'browser_tunnel_result',
		json,
		errorStyle: 'formatted',
		fallbackError: 'Failed to read the browser tunnel',
		// Longer than the desktop waits for a machine that does not answer.
		timeoutMs: 40_000,
		onSuccess: ({ status }) => {
			if (!status) return failCommand('Maestro did not report the browser tunnel', json);
			// `--retry` promises a result, so a machine that is still silent then is a failure.
			if (
				status.route === 'remote' &&
				(status.state === 'down' ? status.error : options.retry && status.state !== 'up')
			) {
				process.exitCode = ExitCode.GeneralError;
			}
			if (json) {
				console.log(JSON.stringify({ success: true, sessionId, ...status }));
			} else if (status.route === 'local') {
				console.log('Browser tabs load from this computer');
			} else if (status.state === 'up') {
				console.log(`Browser tabs load through ${status.machine} (connected)`);
			} else if (status.state === 'connecting') {
				console.log(`Browser tabs load through ${status.machine} (connecting)`);
			} else {
				console.log(
					`Browser tabs load through ${status.machine} (not connected${status.error ? `: ${status.error}` : ', no tab is open'})`
				);
			}
		},
	});
}
