/**
 * Claude OAuth credentials for one config dir: where Claude Code keeps them,
 * and the headers Anthropic's OAuth endpoints expect.
 *
 * Claude Code stores its claude.ai login in one of two places:
 *
 *  - **macOS Keychain**, generic password, account `$USER`, service
 *    `Claude Code-credentials`, plus `-<first 8 hex of sha256(configDir)>`
 *    when `CLAUDE_CONFIG_DIR` is set. Env-aware callers pass `explicitConfigDir`
 *    to pick the exact service; dir-only IPC callers pass `undefined` (or read
 *    the cached snapshot's flag) and fall back to trying both for `~/.claude`.
 *  - **`<configDir>/.credentials.json`** on Linux and Windows, and on macOS
 *    when the Keychain is unavailable (older Claude Code releases too).
 *
 * Both hold `{ claudeAiOauth: { accessToken, refreshToken, expiresAt, scopes } }`.
 *
 * THE RULE THIS MODULE EXISTS TO KEEP: Maestro never refreshes a token. A
 * refresh rotates the refresh token, and Claude Code, holding the old one,
 * would be signed out of the account on its next refresh. An expired or
 * missing token is reported as such and the caller falls back to a path that
 * runs Claude Code itself (the `/usage` probe), which refreshes the token the
 * way the CLI expects.
 *
 * The token never leaves main.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import os from 'os';
import path from 'path';

import { isMacOS } from '../../shared/platformDetection';
import { execFileNoThrow } from '../utils/execFile';

const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const KEYCHAIN_TIMEOUT_MS = 5_000;
/** Treat a token this close to expiry as expired: a request can outlive it. */
const EXPIRY_MARGIN_MS = 60_000;
/** The scope `/api/oauth/usage` requires. `claude setup-token` tokens lack it. */
const PROFILE_SCOPE = 'user:profile';

/** Header Anthropic's OAuth endpoints require on every call. */
export const CLAUDE_OAUTH_BETA = 'oauth-2025-04-20';
export const CLAUDE_API_BASE_URL = 'https://api.anthropic.com';

export type ClaudeOAuthUnavailableReason =
	/** No stored claude.ai login for this dir (API key, env token, or logged out). */
	| 'missing'
	/** The stored access token has expired; Claude Code refreshes it on next run. */
	| 'expired'
	/** The token cannot read usage (e.g. a `claude setup-token` inference-only token). */
	| 'scope';

export type ClaudeOAuthCredentials =
	| { ok: true; accessToken: string }
	| { ok: false; reason: ClaudeOAuthUnavailableReason };

interface StoredClaudeOAuth {
	accessToken?: unknown;
	expiresAt?: unknown;
	scopes?: unknown;
}

/** Keychain service names that may hold this dir's login, most specific first. */
export function claudeKeychainServices(
	configDirKey: string,
	homeDir = os.homedir(),
	explicitConfigDir?: boolean
): string[] {
	const hashed = `${KEYCHAIN_SERVICE}-${createHash('sha256')
		.update(configDirKey.normalize('NFC'))
		.digest('hex')
		.substring(0, 8)}`;
	if (explicitConfigDir === true) return [hashed];
	const isDefaultDir = path.resolve(configDirKey) === path.resolve(homeDir, '.claude');
	if (explicitConfigDir === false) {
		return isDefaultDir ? [KEYCHAIN_SERVICE] : [hashed];
	}
	// Unknown whether CLAUDE_CONFIG_DIR was set (e.g. cold IPC read before any
	// sample): for the default dir, try unsuffixed first then hashed.
	return isDefaultDir ? [KEYCHAIN_SERVICE, hashed] : [hashed];
}

/**
 * Read this dir's claude.ai access token, if a usable one is stored.
 *
 * Never throws and never refreshes. `now` is injectable for tests.
 */
export async function readClaudeOAuthCredentials(
	configDirKey: string,
	now = Date.now(),
	explicitConfigDir?: boolean,
	timeoutMs?: number
): Promise<ClaudeOAuthCredentials> {
	const deadlineMs = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
	const stored =
		(await readFromKeychain(configDirKey, explicitConfigDir, deadlineMs)) ??
		(await readFromFile(configDirKey));
	if (!stored || typeof stored.accessToken !== 'string' || stored.accessToken === '') {
		return { ok: false, reason: 'missing' };
	}
	if (typeof stored.expiresAt === 'number' && stored.expiresAt <= now + EXPIRY_MARGIN_MS) {
		return { ok: false, reason: 'expired' };
	}
	// Older stores carry no scopes; only an explicit list without the profile
	// scope is a refusal.
	if (Array.isArray(stored.scopes) && !stored.scopes.includes(PROFILE_SCOPE)) {
		return { ok: false, reason: 'scope' };
	}
	return { ok: true, accessToken: stored.accessToken };
}

/** Headers for an authenticated call to an Anthropic OAuth endpoint. */
export function claudeOAuthHeaders(
	accessToken: string,
	extra: Record<string, string> = {}
): Record<string, string> {
	return {
		Authorization: `Bearer ${accessToken}`,
		'anthropic-beta': CLAUDE_OAUTH_BETA,
		'User-Agent': 'Maestro',
		...extra,
	};
}

async function readFromKeychain(
	configDirKey: string,
	explicitConfigDir?: boolean,
	deadlineMs?: number
): Promise<StoredClaudeOAuth | null> {
	if (!isMacOS()) return null;
	const account = process.env.USER || safeUsername();
	for (const service of claudeKeychainServices(configDirKey, os.homedir(), explicitConfigDir)) {
		let stepTimeout = KEYCHAIN_TIMEOUT_MS;
		if (deadlineMs !== undefined) {
			const remaining = deadlineMs - Date.now();
			if (remaining <= 0) return null;
			stepTimeout = Math.min(KEYCHAIN_TIMEOUT_MS, remaining);
		}
		const args = ['find-generic-password', '-s', service, '-w'];
		if (account) args.splice(1, 0, '-a', account);
		const result = await execFileNoThrow('security', args, undefined, {
			timeout: stepTimeout,
		});
		if (result.exitCode !== 0) continue;
		const oauth = parseStoredOAuth(result.stdout.trim());
		// A per-dir item can hold only MCP tokens; keep looking for a login.
		if (oauth) return oauth;
	}
	return null;
}

async function readFromFile(configDirKey: string): Promise<StoredClaudeOAuth | null> {
	try {
		const raw = await fs.promises.readFile(path.join(configDirKey, '.credentials.json'), 'utf8');
		return parseStoredOAuth(raw);
	} catch {
		return null;
	}
}

function parseStoredOAuth(raw: string): StoredClaudeOAuth | null {
	try {
		const parsed = JSON.parse(raw) as { claudeAiOauth?: unknown };
		const oauth = parsed?.claudeAiOauth;
		return oauth && typeof oauth === 'object' ? (oauth as StoredClaudeOAuth) : null;
	} catch {
		return null;
	}
}

function safeUsername(): string | undefined {
	try {
		return os.userInfo().username;
	} catch {
		return undefined;
	}
}
