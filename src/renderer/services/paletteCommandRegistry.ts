/**
 * The command palette's rows, reachable without the palette on screen.
 *
 * Cmd+K lists several hundred commands, and every one is a closure the
 * `QuickActionsModal` component builds from its props and stores. Nothing else
 * knows them. That made the palette the one thing a script or a voice could
 * open but not USE: `maestro-cli open quick-actions` shows the list and then
 * someone has to type.
 *
 * This registry is the seam. A caller asks for the commands; that raises a
 * demand flag; `AppUtilityModals` answers it by mounting a second, headless
 * `QuickActionsModal` that renders nothing and publishes its action list here.
 * The rows a caller gets are therefore the palette's own, built by the same
 * code from the same state, so a command run by id does exactly what picking
 * its row does. There is no second catalog to drift.
 *
 * The headless instance stays mounted for a while after the last request
 * (`DEMAND_LINGER_MS`), so a burst of commands pays the mount once, and then it
 * goes away: the palette's hooks cost nothing while nobody is driving it.
 */

import { useSyncExternalStore } from 'react';
import type { PaletteCommandInfo } from '../../shared/interfaceNavigation';

/** One palette row: what `commands` lists, plus the closure `command` runs. */
export interface PaletteCommand extends PaletteCommandInfo {
	run: () => void | Promise<void>;
}

/**
 * Rows that only work inside the open palette: each turns the palette itself
 * into another mode or a text field, so run headless it would do nothing.
 */
export const PALETTE_ONLY_COMMAND_IDS: ReadonlySet<string> = new Set([
	'moveToGroup',
	'back',
	'rename-current-window',
]);

/** How long the headless palette outlives the last request for it. */
const DEMAND_LINGER_MS = 90_000;
/** How long a request waits for the headless palette to mount and publish. */
const PUBLISH_TIMEOUT_MS = 4_000;

let published: readonly PaletteCommand[] | null = null;
let wanted = false;
let lingerTimer: ReturnType<typeof setTimeout> | null = null;
const demandListeners = new Set<() => void>();
const waiters = new Set<(commands: readonly PaletteCommand[] | null) => void>();

function setWanted(next: boolean): void {
	if (wanted === next) return;
	wanted = next;
	for (const listener of demandListeners) listener();
}

function holdDemand(): void {
	setWanted(true);
	if (lingerTimer) clearTimeout(lingerTimer);
	lingerTimer = setTimeout(() => {
		lingerTimer = null;
		setWanted(false);
	}, DEMAND_LINGER_MS);
}

function subscribeDemand(listener: () => void): () => void {
	demandListeners.add(listener);
	return () => demandListeners.delete(listener);
}

/** Whether a headless palette should be mounted. Read by `AppUtilityModals`. */
export function usePaletteCommandsWanted(): boolean {
	return useSyncExternalStore(
		subscribeDemand,
		() => wanted,
		() => false
	);
}

/**
 * The headless palette's current rows, or `null` when it unmounts. Called on
 * every change of the list, so the closures here are never older than the last
 * render.
 */
export function publishPaletteCommands(commands: readonly PaletteCommand[] | null): void {
	published = commands
		? commands.filter((command) => !PALETTE_ONLY_COMMAND_IDS.has(command.id))
		: null;
	if (!published) return;
	for (const resolve of waiters) resolve(published);
	waiters.clear();
}

/**
 * The palette's rows as of now. Mounts the headless palette when it is not up,
 * and resolves `null` when it never publishes (a window with no agents has no
 * palette to mount).
 */
export function requestPaletteCommands(
	timeoutMs = PUBLISH_TIMEOUT_MS
): Promise<readonly PaletteCommand[] | null> {
	holdDemand();
	if (published) return Promise.resolve(published);
	return new Promise((resolve) => {
		const settle = (commands: readonly PaletteCommand[] | null) => {
			clearTimeout(timer);
			waiters.delete(settle);
			resolve(commands);
		};
		const timer = setTimeout(() => settle(null), timeoutMs);
		waiters.add(settle);
	});
}

/** The wire shape of the rows: everything but the closure. */
export function describePaletteCommands(commands: readonly PaletteCommand[]): PaletteCommandInfo[] {
	return commands.map(({ id, label, keywords, shortcut }) => ({
		id,
		label,
		...(keywords && keywords.length > 0 ? { keywords } : {}),
		...(shortcut ? { shortcut } : {}),
	}));
}

/** Test seam: forget the published rows and the demand. */
export function resetPaletteCommandRegistry(): void {
	published = null;
	if (lingerTimer) clearTimeout(lingerTimer);
	lingerTimer = null;
	for (const resolve of waiters) resolve(null);
	waiters.clear();
	setWanted(false);
}
