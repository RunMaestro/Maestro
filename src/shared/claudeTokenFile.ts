/**
 * One-year Claude tokens, read by the SSH host an agent runs on.
 *
 * Every login is good on one computer, so logins grow as accounts x hosts. A
 * token from `claude setup-token` is made for computers with no browser and
 * works on all of them. The user keeps one line per account in a private file
 * on each host, and puts the file there themselves:
 *
 *     # ~/.maestro/claude-tokens
 *     .claude-work=sk-ant-oat01-...
 *
 * MAESTRO NEVER SEES A TOKEN. Anthropic does not let an app collect, store or
 * pass Claude.ai tokens along, so everything here builds shell text that runs on
 * the host: the host's shell reads its own file into the environment of the
 * `claude` it starts. No value comes back over SSH, reaches a command line, or
 * lands in a log.
 *
 * Only hosts reached over SSH read the file. The computer the user signs in on
 * keeps its normal logins, which these tokens cannot replace: they cannot read
 * plan usage.
 */

import { isBlankEnvValue } from './agentEnvironment';
import { shellEscape } from './maestro-lib/launch/shell-escape';

/** The file as the user reads it in the docs and in a status. */
export const CLAUDE_TOKEN_FILE = '~/.maestro/claude-tokens';

const FILE = '"$HOME/.maestro/claude-tokens"';

/** Whatever the agent was given to sign in with, or to talk to, wins over the file. */
const OTHER_CREDENTIAL_ENV = [
	'CLAUDE_CODE_OAUTH_TOKEN',
	'ANTHROPIC_API_KEY',
	'ANTHROPIC_AUTH_TOKEN',
	// Another server: a claude.ai token must not be sent there.
	'ANTHROPIC_BASE_URL',
] as const;

/** True when only the owner can read the file, as `ssh` asks of a private key. */
const FILE_IS_PRIVATE =
	`{ [ -f ${FILE} ] && [ -O ${FILE} ] && ` +
	`case "$(ls -ldL ${FILE})" in -???------*) true;; *) false;; esac; }`;

/**
 * Set `_mt_t` to the token of the account named in `_mt_a`, or to nothing. A
 * line is `account=token` or `account token`; blank lines, comments and Windows
 * line ends are fine. The file is the loop's own stdin, so an agent's prompt
 * waiting on the shell's stdin is not touched.
 */
const FIND_TOKEN =
	`_mt_t=; while IFS=$'= \\t\\r' read -r _mt_n _mt_v || [ -n "$_mt_n" ]; do ` +
	`if [ "$_mt_n" = "$_mt_a" ]; then _mt_t=$_mt_v; fi; done < ${FILE}`;

/** Claude Code itself, or maestro-p, which starts it with the same environment. */
function runsClaude(command: string): boolean {
	const name = command.split(/[\\/]/).pop() ?? '';
	return /^(claude|maestro-p)([.-]|$)/i.test(name);
}

/**
 * Bash that gives the Claude account about to start its token from the host's
 * file, or null when `command` is not Claude Code or `env` already says how to
 * sign in. `env` is what the command will run with.
 *
 * The account is the basename of `CLAUDE_CONFIG_DIR`. When `env` does not set it
 * the host's own value counts, because that is the one Claude would use. An
 * unsafe file is skipped without a word here (stderr can be part of an agent's
 * reply); Sign in Everywhere reports it.
 */
export function buildClaudeTokenLine(
	command: string,
	env: Readonly<Record<string, string>> = {}
): string | null {
	if (!runsClaude(command)) return null;
	const isSet = (key: string) => env[key] !== undefined && !isBlankEnvValue(env[key]);
	if (OTHER_CREDENTIAL_ENV.some(isSet)) return null;
	const dir =
		env.CLAUDE_CONFIG_DIR === undefined
			? '${CLAUDE_CONFIG_DIR-}'
			: shellEscape(env.CLAUDE_CONFIG_DIR);
	const others = OTHER_CREDENTIAL_ENV.map((key) => `\${${key}-}`).join('');
	return (
		`if [ -z "${others}" ] && ${FILE_IS_PRIVATE}; then ` +
		`_mt_a=${dir}; _mt_a=\${_mt_a%/}; _mt_a=\${_mt_a##*/}; _mt_a=\${_mt_a:-.claude}; ` +
		`${FIND_TOKEN}; ` +
		`if [ -n "$_mt_t" ]; then export CLAUDE_CODE_OAUTH_TOKEN="$_mt_t"; fi; fi`
	);
}

/**
 * Bash that sets `_mt_s` to `token` when the file holds one for `account`, to
 * `token-exposed` when it does but others can read the file, and to nothing
 * otherwise. The token itself is never printed.
 */
export function buildClaudeTokenCheck(account: string): string {
	return (
		`_mt_s=; if [ -r ${FILE} ]; then _mt_a=${shellEscape(account)}; ${FIND_TOKEN}; ` +
		`if [ -n "$_mt_t" ]; then if ${FILE_IS_PRIVATE}; then _mt_s=token; else _mt_s=token-exposed; fi; fi; ` +
		`_mt_t=; fi`
	);
}

/**
 * Shell text that prints `<marker> <account>` for each Claude account the host's
 * file names. The whole name must be a plain, short account name: a line written
 * wrong (`.claude-work:sk-ant-...`) starts like one and holds the token.
 */
export function buildClaudeTokenAccountList(marker: string): string {
	return (
		`if [ -r ${FILE} ]; then while IFS=$'= \\t\\r' read -r _mt_n _mt_v || [ -n "$_mt_n" ]; do ` +
		`case "$_mt_n" in *[!A-Za-z0-9._-]*|*sk-ant*) ;; ` +
		`.claude|.claude-*) if [ "\${#_mt_n}" -le 64 ]; then echo "${marker} $_mt_n"; fi;; ` +
		`esac; done < ${FILE}; fi`
	);
}
