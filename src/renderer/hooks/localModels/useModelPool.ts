/**
 * useModelPool - the Maestro Pool for a surface: the two settings it owns and a
 * report of what each member offers now.
 *
 * Reading the report asks every member, which can open a connection to it, so it
 * is read only while the pool is in use: this computer shares, or it has a member.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import {
	withPoolMember,
	type PoolReport,
	type PoolSettings,
} from '../../../shared/local-models/pool';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { useSettingsStore } from '../../stores/settingsStore';

export interface ModelPoolHookState {
	settings: PoolSettings;
	/** Null until the first read answers, and while the pool is not in use. */
	report: PoolReport | null;
	loading: boolean;
	/** Why the last read failed, or null. */
	error: string | null;
	refresh: () => Promise<void>;
	setShare: (share: boolean) => void;
	setMember: (remoteId: string, included: boolean) => void;
}

export function useModelPool(): ModelPoolHookState {
	const settings = useSettingsStore((s) => s.localModelsPool);
	const setSettings = useSettingsStore((s) => s.setLocalModelsPool);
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
		} catch (err) {
			if (request === latest.current) setError(ipcErrorMessage(err));
		} finally {
			if (request === latest.current) setLoading(false);
		}
	}, []);

	const inUse = settings.share || settings.members.length > 0;
	useEffect(() => {
		if (inUse) void refresh();
		else setReport(null);
		return () => {
			// Unmounted, or the settings moved on: the read in flight is stale.
			latest.current += 1;
			setLoading(false);
		};
	}, [inUse, settings, refresh]);

	return {
		settings,
		report,
		loading,
		error,
		refresh,
		setShare: useCallback((share) => setSettings({ ...settings, share }), [settings, setSettings]),
		setMember: useCallback(
			(remoteId, included) => setSettings(withPoolMember(settings, remoteId, included)),
			[settings, setSettings]
		),
	};
}
