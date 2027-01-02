/**
 * Sign in Everywhere, main-process half: which accounts and hosts there are,
 * which pairs the user turned on, and what each host says about its login.
 *
 * The IPC handlers and `maestro-cli account hosts` both call this module. The
 * login itself is not here: it is a person at a terminal, and runs in the
 * renderer's `LoginTerminal`. The rules, and why no credential is ever read or
 * moved, are in `src/shared/hostSignIn.ts`.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { buildRemoteScriptArgs } from '../../shared/maestro-lib/client/remote-discovery';
import {
	describeSshUnreachable,
	isSshConnectionFailure,
	sshRemoteLabel,
} from '../../shared/sshConnection';
import {
	HOST_SIGN_IN_CHECK_TIMEOUT_MS,
	HOST_SIGN_IN_LIST_TIMEOUT_MS,
	SIGN_IN_PROVIDERS,
	buildAccountListScript,
	buildSignInCheckScript,
	cleanSignInEmail,
	isAccountOnHost,
	isSignInAccountName,
	parseSignInTargets,
	readAccountList,
	readAntigravityEmail,
	readSignInCheck,
	signInTargetKey,
	type HostSignInAnswer,
	type HostSignInCommandRequest,
	type HostSignInStatus,
	type SignInAccount,
	type SignInOverview,
	type SignInProvider,
	type SignInReport,
	type SignInSearch,
	type SignInTarget,
} from '../../shared/hostSignIn';
import { getProviderProfileConfig } from '../../shared/providerProfiles';
import type { SshRemoteConfig } from '../../shared/types';
import { readClaudeAccountIdentity } from '../agents/claude-account-identity';
import { readCodexAuth } from '../agents/codex-auth';
import { getProviderAccountDirs } from '../agents/provider-account-dirs';
import { buildChildProcessEnv } from '../process-manager/utils/envBuilder';
import { getSettingsStore } from '../stores/getters';
import { getAppUserDataDir } from '../utils/app-user-data';
import { resolveSshPath } from '../utils/cliDetection';
import { mapWithConcurrency } from '../utils/concurrency';
import { execFileNoThrow } from '../utils/execFile';
import { createJsonStoreFile } from '../utils/json-store-file';
import { execSshCommand } from '../utils/ssh-command-builder';

/** Hosts dialed at once. Each host gets one connection for all of its accounts. */
const MAX_PARALLEL_HOSTS = 4;

interface TargetStore {
	version: 1;
	targets: SignInTarget[];
	/** Pairs the user turned off, which a search must not turn on again. */
	off: SignInTarget[];
}

const targetFile = createJsonStoreFile<TargetStore>({
	filePath: () => path.join(getAppUserDataDir(), 'host-sign-in.json'),
	empty: () => ({ version: 1, targets: [], off: [] }),
	parse: (value) => ({
		version: 1,
		targets: parseSignInTargets((value as { targets?: unknown } | null)?.targets),
		off: parseSignInTargets((value as { off?: unknown } | null)?.off),
	}),
	logContext: 'HostSignIn',
});

function enabledRemotes(): SshRemoteConfig[] {
	const remotes: unknown = getSettingsStore().get('sshRemotes', []);
	return Array.isArray(remotes)
		? (remotes as SshRemoteConfig[]).filter((remote) => remote?.id && remote.enabled !== false)
		: [];
}

/** Longest `agy` may take to say who is signed in here. */
const LOCAL_STATUS_TIMEOUT_MS = 10_000;

/** Who is signed in to a local account directory. Never returns a token. */
async function localEmail(toolType: SignInProvider, dir: string): Promise<string | undefined> {
	if (toolType === 'antigravity') {
		// Its login is in the OS keyring, so only the CLI can say.
		const status = await execFileNoThrow('agy', ['login', '--status'], os.homedir(), {
			timeout: LOCAL_STATUS_TIMEOUT_MS,
			env: buildChildProcessEnv(),
		});
		return readAntigravityEmail(status.stdout);
	}
	if (toolType === 'codex') return cleanSignInEmail((await readCodexAuth(dir)).email);
	// With no CLAUDE_CONFIG_DIR, Claude Code keeps `.claude.json` beside `~/.claude`.
	const isDefault = path.basename(dir) === getProviderProfileConfig(toolType)?.defaultSubdir;
	return cleanSignInEmail(
		(await readClaudeAccountIdentity(isDefault ? path.dirname(dir) : dir))?.email
	);
}

/** The directories a provider keeps an account in on this computer. */
async function localAccountDirs(toolType: SignInProvider, home: string): Promise<string[]> {
	if (toolType !== 'antigravity') {
		return getProviderAccountDirs(toolType, { separateSharedPools: true });
	}
	// `~/.gemini` alone may be the older Gemini CLI's.
	const dir = path.join(home, '.gemini');
	const used = await fs.stat(path.join(dir, 'antigravity-cli')).then(
		(stat) => stat.isDirectory(),
		() => false
	);
	return used ? [dir] : [];
}

/** This computer's accounts. One outside the home folder has no counterpart on a host. */
async function listAccounts(): Promise<SignInAccount[]> {
	const home = path.resolve(os.homedir());
	const perProvider = await Promise.all(
		SIGN_IN_PROVIDERS.map(async (toolType) => {
			const dirs = await localAccountDirs(toolType, home);
			const portable = dirs.filter(
				(dir) => path.dirname(dir) === home && isSignInAccountName(toolType, path.basename(dir))
			);
			const accounts = await Promise.all(
				portable.map(async (dir): Promise<SignInAccount> => {
					const email = await localEmail(toolType, dir);
					return { toolType, account: path.basename(dir), ...(email ? { email } : {}) };
				})
			);
			return accounts.sort((a, b) => a.account.localeCompare(b.account));
		})
	);
	return perProvider.flat();
}

/** Every pair the user turned on, without dialing a host or asking any CLI. */
export function getSignInTargets(): Promise<SignInTarget[]> {
	return targetFile.read((store) => store.targets);
}

export async function getSignInOverview(): Promise<SignInOverview> {
	return overviewOf(await listAccounts());
}

async function overviewOf(accounts: SignInAccount[]): Promise<SignInOverview> {
	const targets = await getSignInTargets();
	const hosts = enabledRemotes().map((remote) => ({
		remoteId: remote.id,
		name: sshRemoteLabel(remote),
	}));
	// A pair whose host or account is gone stays stored, in case it comes back,
	// and is neither shown nor dialed.
	const hostIds = new Set(hosts.map((host) => host.remoteId));
	const accountKeys = new Set(accounts.map((a) => `${a.toolType}|${a.account}`));
	return {
		accounts,
		hosts,
		targets: targets.filter(
			(t) => hostIds.has(t.remoteId) && accountKeys.has(`${t.toolType}|${t.account}`)
		),
	};
}

/** Turn one account on or off for one host. Turning on needs both to exist. */
export async function setSignInTarget(
	target: SignInTarget,
	included: boolean
): Promise<SignInOverview> {
	const key = signInTargetKey(target);
	if (included) {
		const { accounts, hosts } = await getSignInOverview();
		if (!hosts.some((host) => host.remoteId === target.remoteId)) {
			throw new Error('That SSH remote is not configured, or is turned off.');
		}
		if (!accounts.some((a) => a.toolType === target.toolType && a.account === target.account)) {
			throw new Error(`This computer has no ${target.account} account.`);
		}
	}
	await targetFile.update((store) => {
		const without = (list: SignInTarget[]) =>
			list.filter((entry) => signInTargetKey(entry) !== key);
		const targets = without(store.targets);
		const off = without(store.off);
		(included ? targets : off).push(target);
		return { store: { version: 1, targets, off }, result: undefined };
	});
	return getSignInOverview();
}

async function runOnHost(remote: SshRemoteConfig, script: string, timeout: number) {
	return execSshCommand(
		remote,
		{ command: await resolveSshPath(), args: buildRemoteScriptArgs(remote, script) },
		{ timeout }
	);
}

async function checkHost(
	remote: SshRemoteConfig,
	targets: SignInTarget[],
	accounts: SignInAccount[]
): Promise<HostSignInStatus[]> {
	const emails = targets.map(
		(t) => accounts.find((a) => a.toolType === t.toolType && a.account === t.account)?.email
	);
	const result = await runOnHost(
		remote,
		buildSignInCheckScript(targets),
		HOST_SIGN_IN_CHECK_TIMEOUT_MS
	);
	if (isSshConnectionFailure(result.exitCode)) {
		const detail = describeSshUnreachable(remote, result.stderr);
		return targets.map((target) => ({ ...target, state: 'unreachable', detail }));
	}
	return readSignInCheck(targets, result.stdout, emails);
}

/**
 * Ask hosts about their logins. Only pairs the user turned on are ever dialed;
 * `only` narrows that set and cannot widen it.
 */
export async function checkHostSignIns(only?: SignInTarget[]): Promise<SignInReport> {
	const overview = await getSignInOverview();
	const wanted = only && new Set(only.map(signInTargetKey));
	const targets = wanted
		? overview.targets.filter((target) => wanted.has(signInTargetKey(target)))
		: overview.targets;
	const remotes = enabledRemotes().filter((r) => targets.some((t) => t.remoteId === r.id));
	const perHost = await mapWithConcurrency(remotes, MAX_PARALLEL_HOSTS, (remote) => {
		const own = targets.filter((target) => target.remoteId === remote.id);
		return checkHost(remote, own, overview.accounts);
	});
	return { ...overview, statuses: perHost.flat() };
}

/**
 * Ask one host about the pairs that are on, and about every account it shares
 * with this computer. Turns on the shared ones that are set up there.
 */
async function searchHost(
	remote: SshRemoteConfig,
	accounts: SignInAccount[]
): Promise<HostSignInAnswer> {
	const remoteId = remote.id;
	const { on, off } = await targetFile.read((store) => ({
		on: new Set(store.targets.map(signInTargetKey)),
		off: new Set(store.off.map(signInTargetKey)),
	}));
	const pairs = accounts.map(
		({ toolType, account }): SignInTarget => ({ toolType, account, remoteId })
	);
	const isOn = (target: SignInTarget) => on.has(signInTargetKey(target));
	const noAnswer = (problem: string): HostSignInAnswer => ({
		remoteId,
		problem,
		statuses: pairs
			.filter(isOn)
			.map((target) => ({ ...target, state: 'unreachable', detail: problem })),
	});

	const listed = await runOnHost(remote, buildAccountListScript(), HOST_SIGN_IN_LIST_TIMEOUT_MS);
	const names = readAccountList(listed.stdout);
	if (!names) {
		return noAnswer(
			isSshConnectionFailure(listed.exitCode)
				? describeSshUnreachable(remote, listed.stderr)
				: 'The host did not finish the check.'
		);
	}
	const asked = pairs.filter(
		(target) => isOn(target) || (names.has(target.account) && !off.has(signInTargetKey(target)))
	);
	if (asked.length === 0) return { remoteId, statuses: [] };

	const statuses = await checkHost(remote, asked, accounts);
	const lost = statuses.find((status) => status.state === 'unreachable');
	if (lost) return noAnswer(lost.detail ?? 'The host did not answer.');
	const found = statuses
		.filter((status) => isAccountOnHost(status.state))
		.map(({ toolType, account }): SignInTarget => ({ toolType, account, remoteId }));
	// Read again under the write: the user may have turned a pair off meanwhile.
	const nowOn = await targetFile.update((store) => {
		const offNow = new Set(store.off.map(signInTargetKey));
		const targets = parseSignInTargets([
			...store.targets,
			...found.filter((target) => !offNow.has(signInTargetKey(target))),
		]);
		return { store: { ...store, targets }, result: new Set(targets.map(signInTargetKey)) };
	});
	return { remoteId, statuses: statuses.filter((status) => nowOn.has(signInTargetKey(status))) };
}

type AnswerListener = (answer: HostSignInAnswer) => void;

/** The search under way, which a second caller joins: a host is not dialed twice at once. */
let search:
	| { answers: HostSignInAnswer[]; listeners: Set<AnswerListener>; done: Promise<SignInSearch> }
	| undefined;

async function searchHosts(onAnswer: AnswerListener): Promise<SignInSearch> {
	const accounts = await listAccounts();
	const answers = await mapWithConcurrency(enabledRemotes(), MAX_PARALLEL_HOSTS, async (remote) => {
		const answer = await searchHost(remote, accounts);
		onAnswer(answer);
		return answer;
	});
	return {
		...(await overviewOf(accounts)),
		statuses: answers.flatMap((answer) => answer.statuses),
		unanswered: answers.flatMap(({ remoteId, problem }) =>
			problem ? [{ remoteId, problem }] : []
		),
	};
}

/**
 * Ask every enabled host which of these accounts are set up there, and turn those
 * pairs on, signed in or not, except the ones the user turned off. The one call that dials a host with
 * nothing turned on: only the window and `account hosts --find` make it.
 * `onAnswer` hears each host as it answers.
 */
export async function findHostSignIns(onAnswer?: AnswerListener): Promise<SignInSearch> {
	if (!search) {
		const answers: HostSignInAnswer[] = [];
		const listeners = new Set<AnswerListener>();
		const done = searchHosts((answer) => {
			answers.push(answer);
			for (const listener of listeners) listener(answer);
		}).finally(() => {
			search = undefined;
		});
		search = { answers, listeners, done };
	}
	const { answers, listeners, done } = search;
	if (onAnswer) {
		answers.forEach(onAnswer);
		listeners.add(onAnswer);
	}
	return done;
}

/** Run one `maestro-cli account host*` request. */
export async function runHostSignInCommand(
	request: HostSignInCommandRequest
): Promise<SignInOverview | SignInReport | SignInSearch> {
	switch (request.action) {
		case 'status':
			return getSignInOverview();
		case 'check':
			return checkHostSignIns();
		case 'find':
			return findHostSignIns();
		case 'include':
		case 'exclude':
			return setSignInTarget(request.target, request.action === 'include');
	}
}
