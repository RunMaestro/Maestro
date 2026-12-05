/**
 * Write-side helpers for Maestro Cue configuration files (sibling to the
 * read-side `cue-yaml-loader`). These are shared by every surface that rewrites
 * `cue.yaml` - the engine's self-destruct path (`cue-self-destruct.ts`) and the
 * CLI scheduler (`cli/commands/cue-schedule.ts`) - so the comment-preservation
 * and atomic-write logic lives in exactly one place.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';

/**
 * Extract the leading comment block from a raw YAML file - every line at the
 * top of the file that is either blank or starts with `#`. Returns the block
 * including its trailing newline, or an empty string if none.
 *
 * Most `cue.yaml` files carry a `# Pipeline: …` header that lives only in YAML
 * comments; preserving it keeps pipeline metadata intact across a rewrite.
 */
export function extractLeadingCommentBlock(raw: string): string {
	const lines = raw.split('\n');
	const headerLines: string[] = [];
	for (const line of lines) {
		const trimmed = line.trimStart();
		if (trimmed.length === 0 || trimmed.startsWith('#')) {
			headerLines.push(line);
			continue;
		}
		break;
	}
	if (headerLines.length === 0) return '';
	return headerLines.join('\n') + '\n';
}

/**
 * Write `content` to `filePath` atomically (synchronous): create a unique
 * sibling temp file with `O_CREAT | O_EXCL | O_WRONLY` (`'wx'`, mode `0o600`),
 * write and `fsync` it, then rename over the target. Using a unique `O_EXCL`
 * temp file prevents concurrent-writer `.tmp` collisions and symlink clobbers,
 * and `0o600` keeps inline secrets private on POSIX before rename. On failure
 * the temp file is cleaned up on a best-effort basis and the error is rethrown.
 */
export function writeCueYamlAtomicSync(filePath: string, content: string): void {
	const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	let fd: number | null = null;
	try {
		fd = fs.openSync(tmpPath, 'wx', 0o600);
		fs.writeFileSync(fd, content, 'utf-8');
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = null;
		fs.renameSync(tmpPath, filePath);
	} catch (err) {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close error during cleanup
			}
		}
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// ignore - original file is still intact
		}
		throw err;
	}
}
