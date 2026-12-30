/**
 * What Sign in Everywhere shows: the accounts, the hosts, the pairs the user
 * turned on, and what each host last said. The main process owns all of it
 * (`src/main/host-sign-in/`); this holds the last answer while the window is open.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
	signInTargetKey,
	type HostSignInStatus,
	type SignInOverview,
	type SignInSearch,
	type SignInTarget,
} from '../../../shared/hostSignIn';
import { ipcErrorMessage } from '../../../shared/serializeError';

export interface HostSignInView {
	/** Null until the first read. */
	overview: SignInOverview | null;
	statuses: ReadonlyMap<string, HostSignInStatus>;
	/** Pairs being asked right now, by {@link signInTargetKey}. */
	checking: ReadonlySet<string>;
	/** True once every turned-on pair has been asked for the first time. */
	checkedOnce: boolean;
	error: string | null;
	/** Ask every turned-on pair, or only these. Returns what the hosts said. */
	check: (only?: SignInTarget[]) => Promise<HostSignInStatus[]>;
	/** True while every host is asked which accounts it has. */
	finding: boolean;
	/** Turn on every pair that is signed in already. Null when the search failed. */
	find: () => Promise<SignInSearch | null>;
	setTarget: (target: SignInTarget, included: boolean) => Promise<void>;
}

export function useHostSignIn(): HostSignInView {
	const [overview, setOverview] = useState<SignInOverview | null>(null);
	const [statuses, setStatuses] = useState<ReadonlyMap<string, HostSignInStatus>>(new Map());
	const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
	const [finding, setFinding] = useState(false);
	const [checkedOnce, setCheckedOnce] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const overviewRef = useRef<SignInOverview | null>(null);

	const showOverview = useCallback((next: SignInOverview) => {
		overviewRef.current = next;
		setOverview(next);
	}, []);

	const showStatuses = useCallback((fresh: readonly HostSignInStatus[]) => {
		setStatuses((current) => {
			const next = new Map(current);
			for (const status of fresh) next.set(signInTargetKey(status), status);
			return next;
		});
	}, []);

	const check = useCallback(
		async (only?: SignInTarget[]): Promise<HostSignInStatus[]> => {
			const asked = only ?? overviewRef.current?.targets ?? [];
			if (asked.length === 0) return [];
			const keys = asked.map(signInTargetKey);
			setChecking((current) => new Set([...current, ...keys]));
			try {
				const report = await window.maestro.hostSignIn.check(asked);
				setError(null);
				showStatuses(report.statuses);
				return report.statuses;
			} catch (err) {
				setError(ipcErrorMessage(err));
				return [];
			} finally {
				setChecking((current) => {
					const next = new Set(current);
					for (const key of keys) next.delete(key);
					return next;
				});
			}
		},
		[showStatuses]
	);

	const find = useCallback(async (): Promise<SignInSearch | null> => {
		setFinding(true);
		try {
			const search = await window.maestro.hostSignIn.find();
			setError(null);
			showStatuses(search.statuses);
			showOverview(search);
			return search;
		} catch (err) {
			setError(ipcErrorMessage(err));
			return null;
		} finally {
			setFinding(false);
		}
	}, [showOverview, showStatuses]);

	useEffect(() => {
		let disposed = false;
		void (async () => {
			try {
				const first = await window.maestro.hostSignIn.overview();
				if (disposed) return;
				showOverview(first);
				await check();
				if (!disposed) setCheckedOnce(true);
			} catch (err) {
				if (!disposed) setError(ipcErrorMessage(err));
			}
		})();
		return () => {
			disposed = true;
		};
	}, [check, showOverview]);

	const setTarget = useCallback(
		async (target: SignInTarget, included: boolean) => {
			try {
				showOverview(await window.maestro.hostSignIn.setTarget(target, included));
				setError(null);
			} catch (err) {
				setError(ipcErrorMessage(err));
				return;
			}
			if (included) await check([target]);
		},
		[check, showOverview]
	);

	return { overview, statuses, checking, checkedOnce, error, check, finding, find, setTarget };
}
