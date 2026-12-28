/**
 * The hostname of the computer Maestro runs on, which every message sent from here carries
 * (`LogEntry.sentFrom`), so a conversation shared between computers names who sent what.
 */

import {
	readCachedResource,
	revalidateCachedResource,
	useCachedResource,
} from '../hooks/utils/useCachedResource';

const KEY = 'app:hostName';
const fetchHostName = async () => window.maestro.app.getHostName();

/** Read the name once at startup, so the first message sent already carries it. */
export function loadThisComputerName(): Promise<void> {
	return revalidateCachedResource(KEY, fetchHostName);
}

/** This computer's hostname, or `undefined` until the main process has answered. */
export function thisComputerName(): string | undefined {
	return readCachedResource<string>(KEY) || undefined;
}

/** {@link thisComputerName} for a component. The name never changes, so it is fetched once. */
export function useThisComputerName(): string | undefined {
	const enabled = readCachedResource(KEY) === undefined;
	return useCachedResource(KEY, fetchHostName, { enabled }).data || undefined;
}

/** The sender stamp of a user entry: `originHost` when another computer sent it, else this one. */
export function sentFromFields(originHost?: string): { sentFrom?: string } {
	const sentFrom = originHost ?? thisComputerName();
	return sentFrom ? { sentFrom } : {};
}

/** The same stamp for a message queued here: it may run on a host, whose own name this is not. */
export function originHostFields(): { originHost?: string } {
	const originHost = thisComputerName();
	return originHost ? { originHost } : {};
}
