/**
 * useModelPool - the Maestro Pool for a surface: this computer's part in it and a
 * report of what each member offers now.
 *
 * Reading the report asks every member, which can open a connection to it, so it
 * is read only while the pool is in use: this computer shares, or it has a member.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type {
	PoolReport,
	PoolSettings,
	PoolSettingsChange,
} from '../../../shared/local-models/pool';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { refreshPoolModels } from './useLocalModelEndpoints';
import { usePoolSettings } from './usePoolSettings';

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
	const [report, setReport] = useState<PoolReport | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Only the newest read may answer: a slow member must not overwrite a newer report.
	const latest = useRef(0);

	const refresh = useCallback(async () => {
		const request = ++latest.current;
		setLoading(true);
		try {
			const next = await window.maestro.localModels.pool.report();
			if (request !== latest.current) return;
			setReport(next);
			setError(null);
			// The report asked every member, so what the pickers offer may have changed too.
			void refreshPoolModels();
		} catch (err) {
			if (request === latest.current) setError(ipcErrorMessage(err));
		} finally {
			if (request === latest.current) setLoading(false);
		}
	}, []);

	const change = useCallback((next: PoolSettingsChange) => {
		window.maestro.localModels.pool
			.set(next)
			.then(() => setError(null))
			.catch((err: unknown) => setError(ipcErrorMessage(err)));
	}, []);

	const inUse = settings.share || settings.members.length > 0;
	// By value: a re-read of unchanged settings must not ask every member again.
	const settingsKey = JSON.stringify(settings);
	useEffect(() => {
		if (inUse) void refresh();
		else setReport(null);
		return () => {
			// Unmounted, or the settings moved on: the read in flight is stale.
			latest.current += 1;
			setLoading(false);
		};
	}, [inUse, settingsKey, refresh]);

	return {
		settings,
		report,
		loading,
		error,
		refresh,
		setShare: useCallback((share) => change({ share }), [change]),
		setMember: useCallback(
			(remoteId, included) => change({ member: { remoteId, included } }),
			[change]
		),
	};
}
