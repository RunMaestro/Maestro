/**
 * Sign in Everywhere: the rules, with no I/O.
 *
 * One provider login is good on one computer. Someone who runs agents on
 * several SSH hosts signs in once per account per host, and learns which login
 * lapsed only when an agent there fails. This module describes the pairs of
 * accounts and hosts, the read-only check run on a host, and the login command
 * typed there.
 *
 * TWO RULES THIS FEATURE KEEPS:
 *
 *  - **No credential moves.** Every login is the provider's own flow, run on the
 *    host it is for, and stays in that host's own store. Refresh tokens are
 *    single use, so two computers sharing one login sign each other out, and
 *    Anthropic does not let an app collect or pass on Claude.ai session tokens.
 *    The check asks the provider's CLI for its status; it reads no token.
 *  - **Nothing is assumed.** A host may be shared or belong to a client, so an
 *    account is checked or signed in on a host only when the user turned on that
 *    exact pair ({@link SignInTarget}), or when the host has that account's directory already.
 *    To find those, opening the window asks each enabled host to name its own
 *    account directories ({@link buildAccountListScript}), so a host never learns
 *    of an account it does not have. A pair the user turned off stays off.
 */

import { getProviderProfileConfig, isAccountDirName } from './providerProfiles';
import { getAgentLoginCommand } from './agentMetadata';
import { shellEscape } from './maestro-lib/launch/shell-escape';
import {
	CLAUDE_TOKEN_FILE,
	buildClaudeTokenAccountList,
	buildClaudeTokenCheck,
} from './claudeTokenFile';

/** Providers whose CLI has both a status command to ask and a login that works over SSH. */
export const SIGN_IN_PROVIDERS = ['claude-code', 'codex', 'antigravity'] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];

interface SignInProviderSpec {
	binary: string;
	/** The CLI's own "am I signed in?" command. */
	statusCommand: string;
	loginArgs: (email: string | undefined) => string;
	/** The provider's sign-in pages, as host and path. Nothing else opens by itself. */
	loginPages: readonly string[];
	/**
	 * Where a sign-in page must send its result, when {@link loginPages} is shared
	 * with every other app (Google's is). Without it, a host could open a Google
	 * consent page for an app of its own.
	 */
	loginRedirect?: string;
	/**
	 * The one directory of a provider that keeps a single account per computer and
	 * has no variable to choose another. Others name theirs in `providerProfiles.ts`.
	 */
	onlyAccount?: string;
}

const PROVIDER_SPECS: Record<SignInProvider, SignInProviderSpec> = {
	'claude-code': {
		binary: 'claude',
		statusCommand: 'claude auth status 2>/dev/null',
		// Not `/login`: that runs inside the TUI and never exits, so nothing could
		// tell that the login ended. This one exits, and fills in the email.
		loginArgs: (email) => (email ? `auth login --email ${shellEscape(email)}` : 'auth login'),
		loginPages: [
			'claude.ai/oauth/authorize',
			'claude.com/cai/oauth/authorize',
			'platform.claude.com/oauth/authorize',
			'console.anthropic.com/oauth/authorize',
		],
	},
	codex: {
		binary: 'codex',
		// Codex prints its status on stderr.
		statusCommand: 'codex login status 2>&1',
		loginArgs: () => getAgentLoginCommand('codex', undefined, { remote: true })?.args ?? 'login',
		loginPages: ['auth.openai.com/codex/device', 'auth.openai.com/oauth/authorize'],
	},
	antigravity: {
		binary: 'agy',
		statusCommand: 'agy login --status 2>&1',
		loginArgs: () =>
			getAgentLoginCommand('antigravity', undefined, { remote: true })?.args ?? 'login',
		loginPages: ['accounts.google.com/o/oauth2/auth', 'accounts.google.com/o/oauth2/v2/auth'],
		loginRedirect: 'https://antigravity.google/oauth-callback',
		onlyAccount: '.gemini',
	},
};

/** The account directory a provider uses with no variable set. */
function defaultSignInAccount(toolType: SignInProvider): string | undefined {
	return PROVIDER_SPECS[toolType].onlyAccount ?? getProviderProfileConfig(toolType)?.defaultSubdir;
}

/** One account on one host: the unit the user turns on, checks and signs in. */
export interface SignInTarget {
	toolType: SignInProvider;
	/** Account directory name under the home folder (`.claude-work`), the same on every computer. */
	account: string;
	/** SSH remote id. */
	remoteId: string;
}

/** An account this computer has, offered for every host. */
export interface SignInAccount {
	toolType: SignInProvider;
	account: string;
	/** Who is signed in to it here, when known. */
	email?: string;
}

export interface SignInHost {
	remoteId: string;
	name: string;
}

export interface SignInOverview {
	accounts: SignInAccount[];
	hosts: SignInHost[];
	targets: SignInTarget[];
}

export type HostSignInState =
	| 'signed-in'
	/** Claude agents there use a one-year token from the host's own file: no login needed. */
	| 'token'
	/** The file holds one, but others on the host can read it, so it is not used. */
	| 'token-exposed'
	| 'signed-out'
	/** Signed in, as someone other than this computer's account of that name. */
	| 'other-account'
	/**
	 * A Mac that holds a login its Keychain will not show to an SSH session. An
	 * agent in the Maestro app there is signed in; one run over SSH is not.
	 */
	| 'keychain-locked'
	/** The account directory does not exist on the host yet. A login creates it. */
	| 'not-set-up'
	/** The provider's CLI is not on the host. */
	| 'not-installed'
	| 'unreachable'
	/** The CLI answered with something that is not a status. */
	| 'unknown';

export interface HostSignInStatus extends SignInTarget {
	state: HostSignInState;
	/** Who the host is signed in as, when its CLI says. */
	email?: string;
	/** ISO date the login ends, when its CLI says. */
	expiresAt?: string;
	/** Why, for a state that needs words. */
	detail?: string;
	/** Absolute path of the CLI on the host. */
	binaryPath?: string;
}

/** Answer to a check, and to the CLI. */
export interface SignInReport extends SignInOverview {
	statuses: HostSignInStatus[];
}

/** IPC channel on which a search reports each host, a {@link HostSignInAnswer}. */
export const HOST_SIGN_IN_ANSWER_CHANNEL = 'hostSignIn:answer';

/** What one host said in a search. */
export interface HostSignInAnswer {
	remoteId: string;
	/** Every pair of this host that is on, the ones found just now included. */
	statuses: HostSignInStatus[];
	/** Why the host could not be asked, when it could not. */
	problem?: string;
}

/** Answer to a search of every host. */
export interface SignInSearch extends SignInReport {
	/** The hosts that could not be asked, and why. */
	unanswered: Array<{ remoteId: string; problem: string }>;
}

export function signInTargetKey(target: SignInTarget): string {
	return `${target.remoteId}|${target.toolType}|${target.account}`;
}

export function isSignInProvider(value: unknown): value is SignInProvider {
	return typeof value === 'string' && (SIGN_IN_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Whether a name is an account directory of this provider that is safe to put
 * in a shell line. Stricter than {@link isAccountDirName}, because this name is
 * written into scripts that run on another computer.
 */
export function isSignInAccountName(toolType: SignInProvider, account: unknown): account is string {
	const { onlyAccount } = PROVIDER_SPECS[toolType];
	if (onlyAccount) return account === onlyAccount;
	const config = getProviderProfileConfig(toolType);
	return (
		!!config &&
		typeof account === 'string' &&
		/^\.[A-Za-z0-9][A-Za-z0-9._-]*$/.test(account) &&
		isAccountDirName(account, config.defaultSubdir)
	);
}

/** Validate an untrusted target (an IPC argument, a stored file, a CLI message). */
export function parseSignInTarget(value: unknown): SignInTarget | null {
	if (!value || typeof value !== 'object') return null;
	const { toolType, account, remoteId } = value as Record<string, unknown>;
	if (!isSignInProvider(toolType) || !isSignInAccountName(toolType, account)) return null;
	if (typeof remoteId !== 'string' || !remoteId.trim()) return null;
	return { toolType, account, remoteId: remoteId.trim() };
}

/** Every valid target in a list, without repeats. */
export function parseSignInTargets(value: unknown): SignInTarget[] {
	if (!Array.isArray(value)) return [];
	const byKey = new Map<string, SignInTarget>();
	for (const entry of value) {
		const target = parseSignInTarget(entry);
		if (target) byKey.set(signInTargetKey(target), target);
	}
	return [...byKey.values()];
}

/** An email safe to show and to pass as an argument, or undefined. */
export function cleanSignInEmail(value: unknown): string | undefined {
	return typeof value === 'string' && /^[A-Za-z0-9][\w.+-]{0,63}@[\w.-]{1,190}$/.test(value)
		? value
		: undefined;
}

/** Whether an agent started on the host has a way in. */
export function isHostSignedIn(state: HostSignInState | undefined): boolean {
	return state === 'signed-in' || state === 'token';
}

/**
 * Whether a search turns this pair on: the account is set up on the host, signed
 * in or not. A signed-out one is shown because its login most likely lapsed, and
 * turning it off dismisses it for good.
 */
export function isAccountOnHost(state: HostSignInState): boolean {
	return state !== 'not-set-up' && state !== 'not-installed' && state !== 'unreachable';
}

/** Whether the host holds a login for the pair, or its CLI could not say. */
export function isHostLoginFound(state: HostSignInState): boolean {
	return isAccountOnHost(state) && state !== 'signed-out' && state !== 'token-exposed';
}

/**
 * States the sign-in queue takes by itself. `other-account` and
 * `keychain-locked` are not among them: a login works there for someone already,
 * so the user starts another one by hand.
 */
export function needsHostSignIn(state: HostSignInState | undefined): boolean {
	return state === 'signed-out' || state === 'not-set-up';
}

/** Whether starting a login on this pair makes sense at all. */
export function canHostSignIn(state: HostSignInState | undefined): boolean {
	return needsHostSignIn(state) || state === 'other-account' || state === 'keychain-locked';
}

export const HOST_SIGN_IN_LABELS: Record<HostSignInState, string> = {
	'signed-in': 'Signed in',
	token: 'Token',
	'token-exposed': 'Token exposed',
	'signed-out': 'Signed out',
	'other-account': 'Other account',
	'keychain-locked': 'Keychain locked',
	'not-set-up': 'Not set up',
	'not-installed': 'No CLI',
	unreachable: 'Unreachable',
	unknown: 'Unknown',
};

/**
 * `NAME="$HOME/<dir>"` for a named account, or `-u NAME` for the default one, as
 * `env` arguments. The default must stay UNSET: Claude Code keeps the login of
 * an explicit `CLAUDE_CONFIG_DIR=~/.claude` in a different Keychain slot from
 * the one an agent with no variable reads. Empty for a provider with one account.
 */
function accountEnvArgs(target: Pick<SignInTarget, 'toolType' | 'account'>): string {
	const config = getProviderProfileConfig(target.toolType);
	if (!config) return '';
	return target.account === config.defaultSubdir
		? `-u ${config.envVar} `
		: `${config.envVar}="$HOME/${target.account}" `;
}

const CHECK_MARKER = '@@maestro-sign-in';
/**
 * A CLI path the host may report. It is typed into a terminal later, where a
 * control character is a keystroke no shell quoting stops.
 */
const BINARY_PATH = /^\/[A-Za-z0-9._/+@ -]+$/;
const KEYCHAIN_LOCKED_LINE = 'maestro-keychain-locked';

/**
 * Print {@link KEYCHAIN_LOCKED_LINE} when a Mac holds this account's login in a
 * Keychain the SSH session may not read. Asks whether the item exists, never for
 * its secret. The service name is Claude Code's own (`claudeKeychainServices()`
 * in `src/main/agents/claude-oauth.ts`), hashed there because the full path is
 * the host's.
 */
function keychainLockedCheck(account: string): string {
	const isDefault = account === getProviderProfileConfig('claude-code')?.defaultSubdir;
	const service = isDefault
		? 'Claude Code-credentials'
		: `Claude Code-credentials-$(printf %s "$HOME/${account}" | shasum -a 256 | cut -c1-8)`;
	return (
		`if [ "$_c" -ne 0 ] && [ "$(uname)" = Darwin ] && ` +
		`security find-generic-password -s "${service}" >/dev/null 2>&1 && ` +
		`security show-keychain-info 2>&1 </dev/null | grep -q 'not allowed'; ` +
		`then echo ${KEYCHAIN_LOCKED_LINE}; fi`
	);
}

/**
 * A bash script that reports every target's sign-in state in one SSH run (some
 * remotes refuse parallel dials). It only asks: a missing directory is reported,
 * never created.
 */
export function buildSignInCheckScript(
	targets: ReadonlyArray<Pick<SignInTarget, 'toolType' | 'account'>>
): string {
	const checks = targets.map((target, index) => {
		const spec = PROVIDER_SPECS[target.toolType];
		const mark = (rest: string) => `echo "${CHECK_MARKER} ${index} ${rest}"`;
		const isClaude = target.toolType === 'claude-code';
		return (
			`_b=$(command -v ${spec.binary}); ` +
			// First, because an agent started there looks for a token first.
			`${isClaude ? buildClaudeTokenCheck(target.account) : '_mt_s='}; ` +
			`if [ -z "$_b" ]; then ${mark('not-installed')}; ` +
			`elif [ -n "$_mt_s" ]; then ${mark('$_mt_s $_b')}; ` +
			`elif [ ! -d "$HOME/${target.account}" ]; then ${mark('not-set-up $_b')}; ` +
			`else _o=$(env ${accountEnvArgs(target)}${spec.statusCommand} </dev/null); ` +
			`_c=$?; ${mark('ran-$_c $_b')}; printf '%s\\n' "$_o"; ` +
			`${isClaude ? `${keychainLockedCheck(target.account)}; ` : ''}fi`
		);
	});
	return [...checks, `echo "${CHECK_MARKER} end"`].join('; ');
}

const ACCOUNT_MARKER = '@@maestro-account';

/**
 * A bash script that prints the name of every account directory in the host's
 * home folder, and of every Claude account in its token file. It holds no
 * account name of this computer: see the second rule at the top.
 */
export function buildAccountListScript(): string {
	const globs = SIGN_IN_PROVIDERS.flatMap((toolType) => {
		const { onlyAccount } = PROVIDER_SPECS[toolType];
		const base = `"$HOME"/${defaultSignInAccount(toolType)}`;
		return onlyAccount ? [base] : [base, `${base}-*`];
	});
	return [
		`for _d in ${globs.join(' ')}; do if [ -d "$_d" ]; then echo "${ACCOUNT_MARKER} \${_d##*/}"; fi; done`,
		buildClaudeTokenAccountList(ACCOUNT_MARKER),
		`echo "${ACCOUNT_MARKER} end"`,
	].join('; ');
}

/** The names {@link buildAccountListScript} printed, or null when it did not finish. */
export function readAccountList(stdout: string): Set<string> | null {
	const names = stdout
		.split(/\r?\n/)
		.filter((line) => line.startsWith(`${ACCOUNT_MARKER} `))
		.map((line) => line.slice(ACCOUNT_MARKER.length + 1));
	return names.pop() === 'end' ? new Set(names) : null;
}

interface CheckBlock {
	outcome: string;
	binaryPath?: string;
	output: string;
}

function readCheckBlocks(stdout: string): { blocks: Map<number, CheckBlock>; finished: boolean } {
	const blocks = new Map<number, CheckBlock>();
	let finished = false;
	let current: CheckBlock | undefined;
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.startsWith(`${CHECK_MARKER} `)) {
			if (current) current.output += `${line}\n`;
			continue;
		}
		const [index, outcome = '', ...path] = line.slice(CHECK_MARKER.length + 1).split(' ');
		if (index === 'end') {
			finished = true;
			break;
		}
		const binaryPath = path.join(' ').trim();
		current = {
			outcome,
			...(BINARY_PATH.test(binaryPath) ? { binaryPath } : {}),
			output: '',
		};
		blocks.set(Number(index), current);
	}
	return { blocks, finished };
}

type StatusReading = Pick<HostSignInStatus, 'state' | 'email' | 'expiresAt' | 'detail'>;

function readClaudeStatus(output: string): StatusReading {
	const start = output.indexOf('{');
	const end = output.lastIndexOf('}');
	let parsed: Record<string, unknown> | null = null;
	try {
		parsed =
			start >= 0 ? (JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>) : null;
	} catch {
		// Not a status: reported as unknown below.
	}
	if (typeof parsed?.loggedIn !== 'boolean') {
		return { state: 'unknown', detail: 'Claude Code did not report a status. Update it there.' };
	}
	if (!parsed.loggedIn) {
		return output.includes(KEYCHAIN_LOCKED_LINE)
			? {
					state: 'keychain-locked',
					detail:
						'This Mac holds a login its Keychain does not show over SSH. Agents in the Maestro app there can use it; agents run over SSH need their own.',
				}
			: { state: 'signed-out' };
	}
	const email = cleanSignInEmail(parsed.email);
	const ends = typeof parsed.loginExpiresAt === 'string' ? Date.parse(parsed.loginExpiresAt) : NaN;
	return {
		state: 'signed-in',
		...(email ? { email } : {}),
		...(Number.isNaN(ends) ? {} : { expiresAt: new Date(ends).toISOString() }),
	};
}

function readCodexStatus(output: string, exitCode: number): StatusReading {
	if (exitCode === 0) return { state: 'signed-in' };
	// A crash exits non-zero too, and must not read as an invitation to log in:
	// `codex login` deletes the stored login the moment it starts.
	if (/not logged in/i.test(output)) return { state: 'signed-out' };
	return { state: 'unknown', detail: 'Codex did not report a status.' };
}

/** The email in `Signed in as a@b.c (Google OAuth).`, which is all `agy` says about the account. */
export function readAntigravityEmail(output: string): string | undefined {
	return cleanSignInEmail(/^Signed in as (\S+)/m.exec(output)?.[1]);
}

function readAntigravityStatus(output: string, exitCode: number): StatusReading {
	if (exitCode === 0) {
		const email = readAntigravityEmail(output);
		return { state: 'signed-in', ...(email ? { email } : {}) };
	}
	if (/not signed in/i.test(output)) return { state: 'signed-out' };
	return { state: 'unknown', detail: 'Antigravity did not report a status. Update agy there.' };
}

const STATUS_READERS: Record<SignInProvider, (output: string, exitCode: number) => StatusReading> =
	{
		'claude-code': readClaudeStatus,
		codex: readCodexStatus,
		antigravity: readAntigravityStatus,
	};

/**
 * Read what {@link buildSignInCheckScript} printed. `expectedEmails` is parallel
 * to `targets`: who this computer's account of the same name is signed in as.
 */
export function readSignInCheck(
	targets: readonly SignInTarget[],
	stdout: string,
	expectedEmails: ReadonlyArray<string | undefined> = []
): HostSignInStatus[] {
	const { blocks, finished } = readCheckBlocks(stdout);
	return targets.map((target, index) => {
		const block = blocks.get(index);
		// The last block of an unfinished run may be cut short.
		if (!block || (!finished && index === blocks.size - 1)) {
			return { ...target, state: 'unknown', detail: 'The host did not finish the check.' };
		}
		const { outcome, binaryPath, output } = block;
		const found = { ...target, ...(binaryPath ? { binaryPath } : {}) };
		if (outcome === 'not-installed') return { ...found, state: 'not-installed' };
		if (outcome === 'not-set-up') return { ...found, state: 'not-set-up' };
		if (outcome === 'token') {
			return {
				...found,
				state: 'token',
				detail: `Uses its token in ${CLAUDE_TOKEN_FILE}. If agents report a sign-in error, replace that token.`,
			};
		}
		if (outcome === 'token-exposed') {
			return {
				...found,
				state: 'token-exposed',
				detail: `Other users on the host can read ${CLAUDE_TOKEN_FILE}, so it is not used. Run chmod 600 on it there.`,
			};
		}
		const reading = STATUS_READERS[target.toolType](output, Number(outcome.slice('ran-'.length)));
		const expected = expectedEmails[index];
		if (
			reading.state === 'signed-in' &&
			reading.email &&
			expected &&
			reading.email.toLowerCase() !== expected.toLowerCase()
		) {
			return { ...found, ...reading, state: 'other-account' };
		}
		return { ...found, ...reading };
	});
}

/**
 * The line typed into the host's login shell (POSIX or fish). `exec` makes the
 * login's end the shell's end, with the login's exit code, which is how the
 * queue knows to move on. A named account's directory is made first: Codex
 * refuses a `CODEX_HOME` that does not exist.
 */
export function buildHostLoginCommand(
	target: Pick<SignInTarget, 'toolType' | 'account'>,
	options: { email?: string; binaryPath?: string } = {}
): string {
	const spec = PROVIDER_SPECS[target.toolType];
	const isDefault = target.account === defaultSignInAccount(target.toolType);
	const binary = options.binaryPath ? shellEscape(options.binaryPath) : spec.binary;
	const login = `exec env ${accountEnvArgs(target)}${binary} ${spec.loginArgs(options.email)}`;
	return isDefault ? login : `mkdir -p "$HOME/${target.account}" && ${login}`;
}

/**
 * Whether a URL printed by a host's login may open by itself. The text comes
 * from another computer, so it must be exactly one of the provider's sign-in
 * pages: another page on the same site is not enough. A page this list does not
 * know is still in the terminal, and on its Copy Login URL button.
 */
export function isProviderSignInUrl(toolType: SignInProvider, url: string): boolean {
	try {
		const { protocol, host, pathname, username, password, searchParams } = new URL(url);
		if (protocol !== 'https:' || username || password) return false;
		const { loginPages, loginRedirect } = PROVIDER_SPECS[toolType];
		if (!loginPages.includes(`${host}${pathname}`)) return false;
		if (!loginRedirect) return true;
		const redirects = searchParams.getAll('redirect_uri');
		return redirects.length === 1 && redirects[0] === loginRedirect;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// `maestro-cli account hosts | host-add | host-remove`
// ---------------------------------------------------------------------------

export const HOST_SIGN_IN_COMMAND = 'host_sign_in_command';
export const HOST_SIGN_IN_RESULT = 'host_sign_in_command_result';
/** Longest a check may take: one slow host must not outlive the CLI's wait. */
export const HOST_SIGN_IN_CHECK_TIMEOUT_MS = 60_000;
/** Longest a host may take to name its account directories. */
export const HOST_SIGN_IN_LIST_TIMEOUT_MS = 20_000;

export type HostSignInCommandRequest =
	| { action: 'status' }
	| { action: 'check' }
	| { action: 'find' }
	| { action: 'include' | 'exclude'; target: SignInTarget };

export function parseHostSignInCommand(
	message: Record<string, unknown>
): { ok: true; request: HostSignInCommandRequest } | { ok: false; error: string } {
	const { action } = message;
	if (action === 'status' || action === 'check' || action === 'find') {
		return { ok: true, request: { action } };
	}
	if (action === 'include' || action === 'exclude') {
		const target = parseSignInTarget(message.target);
		if (target) return { ok: true, request: { action, target } };
		return {
			ok: false,
			error: `Name a provider (${SIGN_IN_PROVIDERS.join(', ')}), one of its account directories (such as .claude-work), and an SSH remote`,
		};
	}
	return { ok: false, error: `Unknown host sign-in action: ${String(action)}` };
}
