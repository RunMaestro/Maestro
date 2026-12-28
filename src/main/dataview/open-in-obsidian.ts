/**
 * Open a file in the Obsidian app on this computer, through its `obsidian://` link (`dataview:openInObsidian`
 * and `maestro-cli dataview open`).
 */

import * as path from 'path';
import { promises as fs } from 'fs';
import { app } from 'electron';
import type { OpenInObsidianResponse } from '../../shared/dataview';
import { openExternalUrl } from '../utils/open-local-path';
import { findVaultRoot } from './vault-root';
import { toVaultRelativePath } from './vault-watcher';

const OBSIDIAN_SCHEME = 'obsidian://';

/**
 * Hand the local file at `filePath` to Obsidian. Throws, in words for the user, when the file is missing, sits in
 * no vault (Obsidian opens a file only as part of one), or no app on this computer opens `obsidian://` links.
 */
export async function openInObsidian(filePath: string): Promise<OpenInObsidianResponse> {
	const target = path.resolve(filePath);
	const stat = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
		throw error;
	});
	if (!stat?.isFile()) throw new Error(`No file at ${target}.`);

	const root = await findVaultRoot(target);
	const relPath = root === null ? null : toVaultRelativePath(root, target);
	if (root === null || relPath === null) {
		throw new Error(`${path.basename(target)} is not in an Obsidian vault.`);
	}
	if (!app.getApplicationNameForProtocol(OBSIDIAN_SCHEME)) {
		throw new Error('Obsidian is not installed on this computer.');
	}
	await openExternalUrl(`${OBSIDIAN_SCHEME}open?path=${encodeURIComponent(target)}`);
	return { root, path: relPath };
}
