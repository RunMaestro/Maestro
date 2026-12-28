/**
 * DataviewBackgroundHost - the window's own place for Dataview work that no block on screen owns. `AppShell` mounts
 * one while the Dataview Encore Feature is on, in the desktop app only.
 *
 * - It runs the scripts of `dataviewJsBackgroundRuns`, each in a hidden guest, so a `dataviewjs` block finishes after
 *   its note left the screen. The guests are ordinary `DataviewJsFrame` guests: the same isolation, the same
 *   watchdogs. With the DataviewJS setting off it runs none, and what was running fails.
 * - It answers `dataview:refreshNote` (`maestro-cli dataview refresh`).
 */

import { useEffect, useSyncExternalStore } from 'react';
import type { Theme } from '../../../types';
import {
	dataviewJsJobs,
	registerDataviewJsHost,
	subscribeDataviewJsJobs,
} from '../../../services/dataviewJsBackgroundRuns';
import { refreshDataviewNoteFile } from '../../../services/dataviewNoteRefresh';
import { useSettingsStore } from '../../../stores/settingsStore';
import { ipcErrorMessage } from '../../../utils/ipcErrorMessage';
import { DataviewJsBackgroundRun } from './DataviewJsFrame';

/**
 * On screen and one pixel high, so Chromium does not throttle the guests, but never seen or hit. As wide as a
 * reading column, because a script may measure its container.
 */
const HOST_STYLE: React.CSSProperties = {
	position: 'fixed',
	left: 0,
	top: 0,
	width: '800px',
	height: '1px',
	overflow: 'hidden',
	opacity: 0,
	pointerEvents: 'none',
};

export function DataviewBackgroundHost({ theme }: { theme: Theme }) {
	const scriptsOn = useSettingsStore((s) => s.dataviewJsEnabled);

	useEffect(
		() =>
			window.maestro.dataview.onRefreshNote((request, responseChannel) => {
				refreshDataviewNoteFile(request)
					.catch((error: unknown) => ({ error: ipcErrorMessage(error), problems: [] }))
					.then((outcome) =>
						window.maestro.dataview.sendRefreshNoteResult(responseChannel, outcome)
					);
			}),
		[]
	);

	return scriptsOn ? <ScriptHost theme={theme} /> : null;
}

function ScriptHost({ theme }: { theme: Theme }) {
	const jobs = useSyncExternalStore(subscribeDataviewJsJobs, dataviewJsJobs);
	// A changed trust list starts every run over, so main decides again whether the vault may be read.
	const trust = useSettingsStore((s) => s.dataviewJsTrustedRoots).join('\0');

	useEffect(() => registerDataviewJsHost(), []);

	if (jobs.length === 0) return null;
	return (
		<div aria-hidden="true" data-dataview-background-host="" style={HOST_STYLE}>
			{jobs.map((job) => (
				<DataviewJsBackgroundRun key={`${job.id}:${trust}`} job={job} theme={theme} />
			))}
		</div>
	);
}
