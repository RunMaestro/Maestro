/**
 * Atomic synchronous `cue.yaml` write, with no other Cue imports. A leaf so
 * `config/cue-config-repository` can write through it without importing
 * `cue-yaml-write`, which itself reads through the repository: the two would
 * otherwise import each other. Re-exported from `cue-yaml-write`.
 *
 * No Electron imports: the CLI bundles this module.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';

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
