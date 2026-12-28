/**
 * Keep Codex logins alive: the rules, with no I/O.
 *
 * Codex renews a login only when it runs, so the login of an account nobody has
 * used for a while can end. `codex app-server` renews one on request
 * (`account/read` with `refreshToken`), which starts no model turn and spends no
 * plan usage. `src/main/agents/codex-keep-alive.ts` asks for it.
 *
 * Codex does the renewal and writes its own `auth.json`. Maestro looks at that
 * file's age and never at what is in it.
 */

import { getProviderProfileConfig } from './providerProfiles';
import { shellEscapeRemotePath } from './maestro-lib/launch/shell-escape';

/** A login this old is renewed. Codex itself treats one as stale after about eight days. */
export const CODEX_RENEW_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether an agent asks for its Codex login to be kept alive. On unless it was switched off. */
export function codexKeepAliveEnabled(agent: {
	toolType?: unknown;
	codexKeepAlive?: unknown;
}): boolean {
	return agent.toolType === 'codex' && agent.codexKeepAlive !== false;
}

const AGE_MARKER = '@@maestro-codex-login';

/** An `auth.json` where Codex runs. */
export interface CodexLoginFile {
	/** The account's directory, absolute. */
	dir: string;
	/** The file behind any symlink, which tells two directories sharing one login. */
	path: string;
	/** How long ago Codex wrote it. */
	ageMs: number;
}

/**
 * A POSIX script that prints the age of each account's `auth.json` on a host.
 * An account directory is a remote path, with `~/` for the home folder there, or
 * `undefined` for that host's default.
 * One that is signed out, or keeps its login in a keyring, prints nothing.
 */
export function buildCodexLoginAgeScript(accountDirs: ReadonlyArray<string | undefined>): string {
	const { envVar, defaultSubdir } = getProviderProfileConfig('codex')!;
	const checks = accountDirs.map((dir, index) => {
		const home = dir ? shellEscapeRemotePath(dir) : `"\${${envVar}:-$HOME/${defaultSubdir}}"`;
		return (
			`_d=${home}; if [ -f "$_d/auth.json" ]; then ` +
			// GNU stat first: BSD stat reads `-c` as an error, while GNU reads `-f` as a file system query.
			`_m=$(stat -L -c %Y "$_d/auth.json" 2>/dev/null || stat -L -f %m "$_d/auth.json"); ` +
			`_l=$(readlink "$_d/auth.json" || true); ` +
			`case "$_l" in /*) _p=$_l;; ?*) _p=$_d/$_l;; *) _p=$_d/auth.json;; esac; ` +
			`_p=$(cd "$(dirname "$_p")" && pwd -P)/$(basename "$_p"); ` +
			`echo "${AGE_MARKER} ${index} $(( $(date +%s) - _m ))"; echo "$_d"; echo "$_p"; fi`
		);
	});
	return checks.join('; ');
}

/** What {@link buildCodexLoginAgeScript} printed, by position in its `accountDirs`. */
export function readCodexLoginAges(stdout: string): Map<number, CodexLoginFile> {
	const files = new Map<number, CodexLoginFile>();
	const lines = stdout.split(/\r?\n/);
	for (const [at, line] of lines.entries()) {
		const match = new RegExp(`^${AGE_MARKER} (\\d+) (-?\\d+)$`).exec(line);
		const [dir, path] = lines.slice(at + 1, at + 3);
		if (match && dir?.startsWith('/') && path?.startsWith('/')) {
			files.set(Number(match[1]), { dir, path, ageMs: Number(match[2]) * 1000 });
		}
	}
	return files;
}

/**
 * Whether Codex said this login is over, and only a person can start a new one.
 * Every such refusal ends with "sign in again"; a network failure does not.
 */
export function isCodexLoginEnded(message: string): boolean {
	return /sign in again/i.test(message);
}
