/**
 * What Sign in Everywhere lists, and under which heading: one row per SSH host,
 * the ones that need a login first.
 */

import { getAgentDisplayName } from '../../shared/agentMetadata';
import { providerProfileShortLabel } from '../../shared/providerProfiles';
import {
	isHostLoginFound,
	needsHostSignIn,
	signInTargetKey,
	type HostSignInStatus,
	type SignInAccount,
	type SignInOverview,
	type SignInTarget,
} from '../../shared/hostSignIn';

export type SignInHostGroup = 'needs-login' | 'signed-in' | 'no-answer' | 'no-accounts' | 'asking';

export interface SignInHostPair {
	target: SignInTarget;
	key: string;
	status: HostSignInStatus | undefined;
}

export interface SignInHostRow {
	remoteId: string;
	name: string;
	group: SignInHostGroup;
	/** The accounts turned on for this host. */
	pairs: SignInHostPair[];
	/** The pairs a login would fix. */
	due: SignInTarget[];
	/** The accounts of this computer that are not turned on for this host. */
	available: SignInAccount[];
	/** Why the host gave no answer. */
	problem?: string;
}

/** "Codex work", "Claude Code default": the account with its provider, which two may share a name across. */
export function accountLabel({
	toolType,
	account,
}: Pick<SignInAccount, 'toolType' | 'account'>): string {
	const provider = getAgentDisplayName(toolType);
	const label = providerProfileShortLabel(toolType, account);
	return label.startsWith(provider) ? label : `${provider} ${label}`;
}

/**
 * One row per host, in the order of `overview.hosts`. A host that answered before
 * keeps its group while it is asked again, so Check Again moves nothing until
 * there is news.
 */
export function buildSignInHostRows(
	overview: SignInOverview,
	view: {
		statuses: ReadonlyMap<string, HostSignInStatus>;
		asking: ReadonlySet<string>;
		answered: ReadonlySet<string>;
		problems: ReadonlyMap<string, string>;
	}
): SignInHostRow[] {
	return overview.hosts.map(({ remoteId, name }): SignInHostRow => {
		const pairs = overview.targets
			.filter((target) => target.remoteId === remoteId)
			.map((target): SignInHostPair => {
				const key = signInTargetKey(target);
				return { target, key, status: view.statuses.get(key) };
			});
		const on = new Set(pairs.map((pair) => pair.key));
		const row = {
			remoteId,
			name,
			pairs,
			due: pairs.filter((pair) => needsHostSignIn(pair.status?.state)).map((pair) => pair.target),
			available: overview.accounts.filter(
				({ toolType, account }) => !on.has(signInTargetKey({ toolType, account, remoteId }))
			),
		};
		if (!view.answered.has(remoteId)) {
			return view.asking.has(remoteId)
				? { ...row, group: 'asking' }
				: { ...row, group: 'no-answer', problem: 'Not asked yet. Use Check Again.' };
		}
		const problem = view.problems.get(remoteId);
		if (problem) return { ...row, group: 'no-answer', problem };
		if (pairs.length === 0) return { ...row, group: 'no-accounts' };
		const hasLogin = pairs.some(({ status }) => status && isHostLoginFound(status.state));
		return { ...row, group: row.due.length === 0 && hasLogin ? 'signed-in' : 'needs-login' };
	});
}
