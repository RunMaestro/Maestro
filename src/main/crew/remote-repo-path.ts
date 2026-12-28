/**
 * Remote SSH repository file path containment validator for Maestro Crew.
 *
 * Moved out of `src/main/utils/remote-fs.ts` so Crew-specific validation lives
 * inside `src/main/crew/` while reusing Maestro's canonical `buildSshCommand()`
 * and `execSshCommand()` from `src/main/utils/ssh-command-builder.ts`.
 */

import type { SshRemoteConfig } from '../../shared/types';
import type { ExecResult } from '../utils/execFile';
import { shellEscapeRemotePath } from '../utils/shell-escape';
import { buildSshCommand, execSshCommand } from '../utils/ssh-command-builder';

export type RemoteRepoFilePathFailureReason =
	| 'empty'
	| 'invalid_path'
	| 'absolute_path'
	| 'traversal'
	| 'url_scheme'
	| 'symlink'
	| 'outside_root'
	| 'missing'
	| 'io_error';

export interface RemoteRepoFilePathCheckResult {
	ok: boolean;
	relPath: string;
	resolvedPath?: string;
	reason?: RemoteRepoFilePathFailureReason;
	detail?: string;
}

export interface RemoteRepoPathDeps {
	execRemote?: (sshRemote: SshRemoteConfig, remoteCommand: string) => Promise<ExecResult>;
}

const REMOTE_REPO_PATH_URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const REMOTE_REPO_PATH_WIN_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const REMOTE_REPO_COMMAND_TIMEOUT_MS = 30_000;
const REMOTE_REPO_EXIT = {
	missing: 3,
	outside: 4,
	noRealpath: 6,
	symlink: 8,
} as const;

async function defaultExecRemote(
	sshRemote: SshRemoteConfig,
	remoteCommand: string
): Promise<ExecResult> {
	const sshCommand = await buildSshCommand(sshRemote, {
		command: '/bin/sh',
		args: ['-c', remoteCommand],
	});
	return execSshCommand(sshRemote, sshCommand, { timeout: REMOTE_REPO_COMMAND_TIMEOUT_MS });
}

/**
 * Validate and resolve a repository-relative file path on an SSH remote host in ONE round trip.
 *
 * Mirrors `resolveSafeRepoFilePath()` locally and `readFileInRootRemote()` remotely:
 * - Rejects empty paths, NUL bytes, URL schemes, absolute paths, and `..` traversal before SSH.
 * - Resolves `repoRoot` with `realpath` on the remote host.
 * - Walks every path segment under `repoRoot` with `[ -L ... ]` to reject symlinks.
 * - Resolves the target with `realpath`, verifies strict containment inside `repoRoot`, and
 *   confirms a regular file (`[ -f ... ]`) exists.
 */
export async function resolveRepoFilePathRemote(
	repoRoot: string,
	relPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteRepoPathDeps = {}
): Promise<RemoteRepoFilePathCheckResult> {
	if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
		return {
			ok: false,
			relPath: typeof relPath === 'string' ? relPath : '',
			reason: 'invalid_path',
			detail: 'Repository root is empty or contains NUL byte',
		};
	}
	if (typeof relPath !== 'string') {
		return {
			ok: false,
			relPath: '',
			reason: 'invalid_path',
			detail: 'Path must be a string',
		};
	}
	if (relPath.includes('\0')) {
		return {
			ok: false,
			relPath,
			reason: 'invalid_path',
			detail: 'Path contains NUL byte',
		};
	}
	const trimmed = relPath.trim();
	if (!trimmed) {
		return {
			ok: false,
			relPath,
			reason: 'invalid_path',
			detail: 'Path is empty',
		};
	}
	if (
		trimmed.startsWith('/') ||
		trimmed.startsWith('\\') ||
		REMOTE_REPO_PATH_WIN_DRIVE_RE.test(trimmed)
	) {
		return {
			ok: false,
			relPath,
			reason: 'absolute_path',
			detail: 'Absolute paths are forbidden',
		};
	}
	if (REMOTE_REPO_PATH_URL_SCHEME_RE.test(trimmed)) {
		return {
			ok: false,
			relPath,
			reason: 'url_scheme',
			detail: 'URL schemes are forbidden in repo file paths',
		};
	}

	const rawSegments = trimmed.split(/[/\\]/);
	const segments: string[] = [];
	for (const seg of rawSegments) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..') {
			return {
				ok: false,
				relPath,
				reason: 'traversal',
				detail: 'Parent directory traversal (..) is forbidden',
			};
		}
		if (/^[. ]+$/.test(seg)) {
			return {
				ok: false,
				relPath,
				reason: 'invalid_path',
				detail: 'Dot/space-only path segment is forbidden',
			};
		}
		segments.push(seg);
	}
	if (segments.length === 0) {
		return {
			ok: false,
			relPath,
			reason: 'invalid_path',
			detail: 'Path resolves to repository root',
		};
	}

	const normalizedRelPath = segments.join('/');
	const rootArg = shellEscapeRemotePath(repoRoot.trim());
	const segmentChecks = segments
		.map(
			(seg) =>
				`cur="$cur"/${shellEscapeRemotePath(seg)}; [ ! -L "$cur" ] || exit ${REMOTE_REPO_EXIT.symlink}`
		)
		.join('; ');
	const { missing, outside, noRealpath } = REMOTE_REPO_EXIT;
	const remoteCommand =
		`command -v realpath >/dev/null 2>&1 || exit ${noRealpath}; ` +
		`r=$(realpath ${rootArg} 2>/dev/null) || exit ${missing}; ` +
		`cur="$r"; ${segmentChecks}; ` +
		`f=$(realpath "$cur" 2>/dev/null) || exit ${missing}; ` +
		`[ "$r" = / ] || case "$f" in "$r"/*) ;; *) exit ${outside} ;; esac; ` +
		`[ -f "$f" ] || exit ${missing}; ` +
		`printf '%s' "$f"`;

	const execRemote = deps.execRemote ?? defaultExecRemote;
	const result = await execRemote(sshRemote, remoteCommand);
	switch (result.exitCode) {
		case 0: {
			const resolved = result.stdout;
			if (!resolved || resolved.includes('\0') || /[\r\n]/.test(resolved)) {
				return {
					ok: false,
					relPath: normalizedRelPath,
					reason: 'io_error',
					detail: 'Remote host returned an invalid resolved path',
				};
			}
			return {
				ok: true,
				relPath: normalizedRelPath,
				resolvedPath: resolved,
			};
		}
		case REMOTE_REPO_EXIT.symlink:
			return {
				ok: false,
				relPath: normalizedRelPath,
				reason: 'symlink',
				detail: 'Symlink path segments are forbidden inside repository root',
			};
		case outside:
			return {
				ok: false,
				relPath: normalizedRelPath,
				reason: 'outside_root',
				detail: `Path resolves outside remote repository root: ${normalizedRelPath}`,
			};
		case missing:
			return {
				ok: false,
				relPath: normalizedRelPath,
				reason: 'missing',
				detail: 'Target file does not exist on remote host',
			};
		case noRealpath:
			return {
				ok: false,
				relPath: normalizedRelPath,
				reason: 'io_error',
				detail: 'The remote host has no realpath command',
			};
		default:
			return {
				ok: false,
				relPath: normalizedRelPath,
				reason: 'io_error',
				detail: result.stderr || `Failed to validate remote file path: ${normalizedRelPath}`,
			};
	}
}
