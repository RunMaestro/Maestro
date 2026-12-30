/**
 * Opening the desktop beside a headless host instead of taking its data directory over.
 *
 * The host stays the only writer of its directory. The desktop runs on a profile of its own inside
 * it and shows the host's agents through Federation, as a linked station that happens to be this
 * computer. Every agent, tab and turn stays the host's, so nothing has to stop for the window.
 */

/**
 * The launch flag that asks for it. Read once: a restart of the attached app drops it
 * (`resolveRelaunchCommand()`), so restarting is how the app takes the host over later.
 */
export const ATTACH_HOST_FLAG = '--attach-host';

/**
 * The station id of the host on this computer. Not a `paired:` id on purpose: its agents' files,
 * terminals and git are right here, so the tools a paired station has to refuse work on it.
 */
export const LOCAL_HOST_STATION_ID = 'local:host';

export const LOCAL_HOST_STATION_NAME = 'Background Host';

/** The attached desktop's own data directory, inside the host's. */
export const ATTACHED_PROFILE_DIR_NAME = 'attached-desktop';

export function isLocalHostStationId(remoteId: string | null | undefined): boolean {
	return remoteId === LOCAL_HOST_STATION_ID;
}
