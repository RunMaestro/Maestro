/**
 * What Sign in Everywhere shows: the accounts, the hosts, the pairs that are on,
 * and what each host last said. Every host is asked when the window opens, and
 * it is shown as soon as it answers. The main process owns all of it
 * (`src/main/host-sign-in/`); this holds the last answer while the window is open.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
	parseSignInTargets,
	signInTargetKey,
	type HostSignInStatus,
	type SignInOverview,
	type SignInTarget,
} from '../../../shared/hostSignIn';
import { ipcErrorMessage } from '../../../shared/serializeError';

export interface HostSignInView {
	/** Null until the first read. */
	overview: SignInOverview | null;
	statuses: ReadonlyMap<string, HostSignInStatus>;
	/** Pairs being asked right now, by {@link signInTargetKey}. */
	checking: ReadonlySet<string>;
	/** Hosts a search still waits for, by remote id. */
	asking: ReadonlySet<string>;
	/** Hosts a search has reported on since the window opened, reached or not. */
	answered: ReadonlySet<string>;
	/** Why a host could not be asked, by remote id. */
	problems: ReadonlyMap<string, string>;
	/** True once every host has been asked for the first time. */
	checkedOnce: boolean;
	error: string | null;
	/** Ask about these pairs only. Returns what the hosts said. */
	check: (asked: SignInTarget[]) => Promise<HostSignInStatus[]>;
	/** Ask every host again, and turn on each account that is set up there. */
	search: () => Promise<void>;
	setTarget: (target: SignInTarget, included: boolean) => Promise<void>;
}

export function useHostSignIn(): HostSignInView {
	const [overview, setOverview] = useState<SignInOverview | null>(null);
	const [statuses, setStatuses] = useState<ReadonlyMap<string, HostSignInStatus>>(new Map());
	const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
	const [asking, setAsking] = useState<ReadonlySet<string>>(new Set());
	const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
	const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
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
		async (asked: SignInTarget[]): Promise<HostSignInStatus[]> => {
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

	useEffect(
		() =>
			window.maestro.hostSignIn.onAnswer(({ remoteId, statuses: fresh, problem }) => {
				showStatuses(fresh);
				const current = overviewRef.current;
				if (current) {
					showOverview({ ...current, targets: parseSignInTargets([...current.targets, ...fresh]) });
				}
				setProblems((known) => {
					const next = new Map(known);
					if (problem) next.set(remoteId, problem);
					else next.delete(remoteId);
					return next;
				});
				setAnswered((heard) => new Set(heard).add(remoteId));
				setAsking((waiting) => new Set([...waiting].filter((id) => id !== remoteId)));
			}),
		[showOverview, showStatuses]
	);

	const search = useCallback(async () => {
		setAsking(new Set(overviewRef.current?.hosts.map((host) => host.remoteId)));
		try {
			// The statuses came with each answer. Showing them again here could undo
			// what a login has changed since.
			showOverview(await window.maestro.hostSignIn.find());
			setError(null);
		} catch (err) {
			setError(ipcErrorMessage(err));
		} finally {
			setAsking(new Set());
		}
	}, [showOverview]);

	useEffect(() => {
		let disposed = false;
		void (async () => {
			try {
				const first = await window.maestro.hostSignIn.overview();
				if (disposed) return;
				showOverview(first);
				await search();
				if (!disposed) setCheckedOnce(true);
			} catch (err) {
				if (!disposed) setError(ipcErrorMessage(err));
			}
		})();
		return () => {
			disposed = true;
		};
	}, [search, showOverview]);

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

	return {
		overview,
		statuses,
		checking,
		asking,
		answered,
		problems,
		checkedOnce,
		error,
		check,
		search,
		setTarget,
	};
}
