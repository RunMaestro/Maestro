/**
 * useModelPool - the Maestro Pool for a surface: this computer's part in it and a
 * report of what each member offers now.
 *
 * Reading the report asks every member, which can open a connection to it, so it
 * is read only while the pool is in use: this computer shares, or it has a member.
 */

import { useCallback, useMemo, useState } from 'react';

import type {
	PoolModelReport,
	PoolReport,
	PoolSettings,
	PoolSettingsChange,
} from '../../../shared/local-models/pool';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { useCachedResource } from '../utils/useCachedResource';
import { usePoolSettings } from './usePoolSettings';

const readReport = () => window.maestro.localModels.pool.report();

/** One report for every surface, read again when who shares with whom changes. */
function usePoolReport(settings: PoolSettings, inUse: boolean) {
	return useCachedResource<PoolReport>(
		inUse ? `modelPool:report:${JSON.stringify(settings)}` : null,
		readReport
	);
}

/** The models another computer in the pool can run and this one has not downloaded. */
export function usePoolModels(): readonly PoolModelReport[] {
	const settings = usePoolSettings();
	const { data } = usePoolReport(settings, settings.members.length > 0);
	return useMemo(
		() => (data?.models ?? []).filter(({ here, members }) => !here && members.length > 0),
		[data]
	);
}

export interface ModelPoolHookState {
	settings: PoolSettings;
	/** Null until the first read answers, and while the pool is not in use. */
	report: PoolReport | null;
	loading: boolean;
	/** Why the last read or change failed, or null. */
	error: string | null;
	/** Ask every member again. */
	refresh: () => Promise<void>;
	setShare: (share: boolean) => void;
	setMember: (remoteId: string, included: boolean) => void;
}

export function useModelPool(): ModelPoolHookState {
	const settings = usePoolSettings();
	const report = usePoolReport(settings, settings.share || settings.members.length > 0);
	const [changeError, setChangeError] = useState<string | null>(null);

	const change = useCallback((next: PoolSettingsChange) => {
		window.maestro.localModels.pool
			.set(next)
			.then(() => setChangeError(null))
			.catch((err: unknown) => setChangeError(ipcErrorMessage(err)));
	}, []);

	return {
		settings,
		report: report.data ?? null,
		loading: report.loading || report.refreshing,
		error: changeError ?? report.error,
		refresh: report.refresh,
		setShare: useCallback((share) => change({ share }), [change]),
		setMember: useCallback(
			(remoteId, included) => change({ member: { remoteId, included } }),
			[change]
		),
	};
}
