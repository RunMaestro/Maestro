/**
 * Filesystem half of switching an agent's provider account
 * (`src/shared/providerAccountSwitch.ts` owns the decisions).
 *
 * Two jobs:
 *
 *   - Read WHO is signed into each account directory, so the switcher can show
 *     an email instead of a directory name nobody keeps honest.
 *   - Carry an open conversation across the switch. A tab resumes its provider
 *     session with `--resume <id>`, and the CLI looks that id up under the NEW
 *     config dir. Directories that share their transcript folder (a symlinked
 *     `projects/`, which is how most multi-account setups are built) need
 *     nothing; for the rest the transcript is copied across, or the next turn
 *     fails with "No conversation found" and the switch reads as having broken
 *     the agent.
 *
 * Local only: an SSH agent's directories live on the remote host and the
 * switcher refuses those agents before reaching here.
 */

import * as fs from 'fs';
import path from 'path';

import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import type {
	CarryProviderSessionRequest,
	CarryProviderSessionResult,
	ProviderAccountIdentity,
} from '../../shared/providerAccountSwitch';
import { getProviderProfileConfig } from '../../shared/providerProfiles';
import { readClaudeAccountIdentity } from './claude-account-identity';
import { readCodexAuth } from './codex-auth';
import { restoreTranscriptMirrorTo } from '../storage/starred-transcript-mirror';

/**
 * Whether a transcript exists and can be read. Only a file that is not there is
 * `false`: an access failure (EACCES, EIO) rethrows, because reporting it as
 * missing would switch the account and leave the conversation unresumable with
 * nothing but a count to show for it.
 */
async function readable(filePath: string): Promise<boolean> {
	try {
		await fs.promises.access(filePath, fs.constants.R_OK);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw err;
	}
}

/**
 * Whether the implicit default Claude login exists. With CLAUDE_CONFIG_DIR
 * unset, Claude keeps `.claude.json` in $HOME, so the `~/.claude-*` sweep never
 * finds that account; this is how it is found.
 */
export async function hasDefaultClaudeLogin(homeDir: string): Promise<boolean> {
	try {
		await fs.promises.access(path.join(homeDir, '.claude.json'), fs.constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

/** Whether `accountKey` is the provider's implicit `~/<defaultSubdir>` account. */
function isDefaultAccount(toolType: string, accountKey: string, homeDir: string): boolean {
	const config = getProviderProfileConfig(toolType);
	return !!config && path.resolve(accountKey) === path.resolve(homeDir, config.defaultSubdir);
}

async function readClaudeIdentity(
	accountKey: string,
	homeDir: string
): Promise<ProviderAccountIdentity> {
	// With CLAUDE_CONFIG_DIR unset, Claude keeps `.claude.json` in $HOME rather
	// than inside `~/.claude`, so the default account is read from there.
	const configDir = isDefaultAccount('claude-code', accountKey, homeDir) ? homeDir : accountKey;
	const identity = await readClaudeAccountIdentity(configDir);
	return { accountKey, email: identity?.email, signedIn: identity !== null };
}

/**
 * Same login test the Codex usage sampler applies (`readCodexAuth`): a malformed
 * or token-less `auth.json` is signed out, so the switcher never offers an
 * account that cannot run.
 */
async function readCodexIdentity(accountKey: string): Promise<ProviderAccountIdentity> {
	const auth = await readCodexAuth(accountKey);
	return { accountKey, email: auth.email, signedIn: auth.ok };
}

/** Identity of each account directory. Never throws: an unreadable dir is "not signed in". */
export async function readProviderAccountIdentities(
	toolType: string,
	accountKeys: string[],
	homeDir: string
): Promise<ProviderAccountIdentity[]> {
	return Promise.all(
		accountKeys.map((accountKey) => {
			if (toolType === 'claude-code') return readClaudeIdentity(accountKey, homeDir);
			if (toolType === 'codex') return readCodexIdentity(accountKey);
			return Promise.resolve({ accountKey, signedIn: false });
		})
	);
}

/** The folder the provider keeps transcripts in, under one account dir. */
function transcriptRoot(toolType: string, accountKey: string): string {
	return path.join(accountKey, toolType === 'codex' ? 'sessions' : 'projects');
}

async function realpathOrSelf(dir: string): Promise<string> {
	try {
		return await fs.promises.realpath(dir);
	} catch {
		return path.resolve(dir);
	}
}

/** Codex nests transcripts by date; find the one whose file name ends with the id. */
async function findCodexTranscript(root: string, sessionId: string): Promise<string | null> {
	const suffix = `${sessionId}.jsonl`;
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		let entries: fs.Dirent[];
		try {
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch (err) {
			// A folder that is not there holds no transcript; any other failure is
			// rethrown, the same way `readable()` treats it.
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
			throw err;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.isFile() && entry.name.endsWith(suffix)) return full;
		}
	}
	return null;
}

/** A provider session id, which is a UUID or a similar bare token. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Make `sessionId` resumable from `toAccountKey`.
 *
 * Copies rather than moves: the source account keeps its history, and a user
 * who switches back resumes the same conversation from either side. When the
 * destination already holds a copy, the newer file wins: a switch back to an
 * account must pick up the turns made on the other one, and an older copy that
 * is already up to date is left alone.
 */
export async function carryProviderSession(
	req: CarryProviderSessionRequest
): Promise<CarryProviderSessionResult> {
	if (req.toolType !== 'claude-code' && req.toolType !== 'codex') {
		throw new Error(`${req.toolType} has no per-account transcripts`);
	}
	// The session id becomes a file name under the account's transcript folder, so
	// it must be a bare id: a separator or `..` would reach outside that folder.
	if (!SAFE_SESSION_ID.test(req.sessionId)) {
		throw new Error('Refusing to carry a conversation with an unsafe session id');
	}
	if (!path.isAbsolute(req.fromAccountKey) || !path.isAbsolute(req.toAccountKey)) {
		throw new Error('Account directories must be absolute paths');
	}
	const fromRoot = transcriptRoot(req.toolType, req.fromAccountKey);
	const toRoot = transcriptRoot(req.toolType, req.toAccountKey);
	if ((await realpathOrSelf(fromRoot)) === (await realpathOrSelf(toRoot))) return 'shared';

	let source: string | null;
	let target: string;
	if (req.toolType === 'claude-code') {
		const relative = path.join(encodeClaudeProjectPath(req.cwd), `${req.sessionId}.jsonl`);
		source = path.join(fromRoot, relative);
		target = path.join(toRoot, relative);
		if (!(await readable(source))) source = null;
	} else {
		source = await findCodexTranscript(fromRoot, req.sessionId);
		target = source ? path.join(toRoot, path.relative(fromRoot, source)) : '';
	}

	if (!source) {
		// Not in the account being left, but still resumable from the target: a copy
		// is already there, or the provider aged the transcript out and Maestro holds
		// its own copy of it (a starred or snoozed tab). 'missing' makes the caller
		// drop the tab's session id, so it is only for a conversation that is gone.
		if (!target) return 'missing';
		if (await readable(target)) return 'present';
		const restored = await restoreTranscriptMirrorTo({
			agentId: req.toolType,
			sessionId: req.sessionId,
			dest: target,
		});
		return restored ? 'copied' : 'missing';
	}
	if (await readable(target)) {
		const [sourceStat, targetStat] = await Promise.all([
			fs.promises.stat(source),
			fs.promises.stat(target),
		]);
		if (sourceStat.mtimeMs <= targetStat.mtimeMs) return 'present';
		await fs.promises.copyFile(source, target);
		return 'copied';
	}
	await fs.promises.mkdir(path.dirname(target), { recursive: true });
	await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
	return 'copied';
}
