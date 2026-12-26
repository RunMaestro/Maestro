import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isWindows } from '../../shared/platformDetection';

function probeFileSymlink(): boolean {
	// A CI machine without the right must fail loudly instead of skipping coverage.
	if (process.env.CI) return true;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-symlink-probe-'));
	try {
		fs.symlinkSync('target', path.join(dir, 'link'), 'file');
		return true;
	} catch (error) {
		if (isWindows() && (error as NodeJS.ErrnoException).code === 'EPERM') {
			return false;
		}
		throw error;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Whether this process may create a file symlink; Windows refuses without Developer Mode or
 * elevation. Guard a test that needs a real one with `it.skipIf(!canCreateFileSymlink)`.
 * Directory links need no guard: pass `'junction'`, which Windows always allows and POSIX ignores.
 */
export const canCreateFileSymlink = probeFileSymlink();
