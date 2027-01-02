import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
	readFirstJsonlLine,
	transcriptFileStem,
	uniqueTranscriptFiles,
} from '../storage/jsonl-stream';
import type { TranslationFs } from '../translation/fs-port';
import { assertTranslationTarget } from '../translation/resource-projections';

export function extractSessionIdFromFilename(filename: string): string | null {
	// Match pattern: rollout-YYYYMMDD_HHMMSS_MMM-UUID.jsonl, or .jsonl.zst once
	// Codex compressed it (the same session, so the same ID).
	const match = filename.match(/rollout-[\d_]+-([a-f0-9-]+)\.jsonl(?:\.zst)?$/i);
	if (match) {
		return match[1];
	}
	// Fallback: use filename without extension
	return transcriptFileStem(filename) ?? filename;
}

export async function listCodexSessionFiles(
	sessionsDir: string,
	nativeFs?: TranslationFs,
	/**
	 * Counts the folders that are there but could not be listed, whose rollouts are
	 * therefore missed. Local scans only: a `nativeFs` scan throws instead.
	 */
	unreadable?: { dirs: number }
): Promise<Array<{ filePath: string; filename: string }>> {
	const paths = nativeFs?.paths ?? path;
	const filesystem = nativeFs ?? fs;
	const sessionFiles: Array<{ filePath: string; filename: string }> = [];
	const missed = (error: unknown): void => {
		if (unreadable && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') unreadable.dirs++;
	};

	// A missing root is an account with no rollouts; one that is there but cannot be listed
	// misses all of them, and says so.
	let years: string[];
	try {
		if (nativeFs) {
			if (!(await nativeFs.exists(sessionsDir))) return [];
		} else await fs.access(sessionsDir);
		years = await filesystem.readdir(sessionsDir);
	} catch (error) {
		if (nativeFs) throw error;
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR') missed(error);
		return [];
	}

	// Scan YYYY directories
	for (const year of years) {
		if (!/^\d{4}$/.test(year)) continue;

		const yearDir = paths.join(sessionsDir, year);
		try {
			const yearStat = await (nativeFs ? nativeFs.lstat(yearDir) : fs.stat(yearDir));
			if (!yearStat.isDirectory()) continue;
		} catch (error) {
			if (nativeFs) throw error;
			missed(error);
			continue;
		}

		// Scan MM directories; an unlisted year misses only its own rollouts.
		let months: string[];
		try {
			months = await filesystem.readdir(yearDir);
		} catch (error) {
			if (nativeFs) throw error;
			missed(error);
			continue;
		}
		for (const month of months) {
			if (!/^\d{2}$/.test(month)) continue;

			const monthDir = paths.join(yearDir, month);
			try {
				const monthStat = await (nativeFs ? nativeFs.lstat(monthDir) : fs.stat(monthDir));
				if (!monthStat.isDirectory()) continue;
			} catch (error) {
				if (nativeFs) throw error;
				missed(error);
				continue;
			}

			// Scan DD directories; an unlisted month misses only its own rollouts.
			let days: string[];
			try {
				days = await filesystem.readdir(monthDir);
			} catch (error) {
				if (nativeFs) throw error;
				missed(error);
				continue;
			}
			for (const day of days) {
				if (!/^\d{2}$/.test(day)) continue;

				const dayDir = paths.join(monthDir, day);
				try {
					const dayStat = await (nativeFs ? nativeFs.lstat(dayDir) : fs.stat(dayDir));
					if (!dayStat.isDirectory()) continue;

					// Plain rollouts, and locally the ones Codex compressed (`.jsonl.zst`),
					// one per session. A filesystem port reads raw bytes only, so it keeps
					// to the plain ones.
					const files = await filesystem.readdir(dayDir);
					const rollouts = nativeFs
						? files.filter((file) => file.endsWith('.jsonl'))
						: uniqueTranscriptFiles(files);
					for (const file of rollouts) {
						sessionFiles.push({
							filePath: paths.join(dayDir, file),
							filename: file,
						});
					}
				} catch (error) {
					if (nativeFs) throw error;
					missed(error);
					continue;
				}
			}
		}
	}

	return sessionFiles;
}

export async function findCodexSessionFile(
	sessionId: string,
	accountRoot: string,
	nativeFs?: TranslationFs
): Promise<string | null> {
	const paths = nativeFs?.paths ?? path;
	// Confined to the sessions folder Codex reads, which a user may link to a shared folder.
	const sessionsDir = paths.join(accountRoot, 'sessions');
	const allFiles = await listCodexSessionFiles(sessionsDir, nativeFs);

	for (const { filePath, filename } of allFiles) {
		const fileSessionId = extractSessionIdFromFilename(filename);
		if (fileSessionId === sessionId) {
			return filePath;
		}

		// Also check by reading first line for session ID
		try {
			if (nativeFs) await assertTranslationTarget(filePath, sessionsDir, nativeFs);
			const firstLine = nativeFs
				? (await nativeFs.readFile(filePath)).toString('utf8').split('\n')[0]
				: await readFirstJsonlLine(filePath);
			if (firstLine) {
				const metadata = JSON.parse(firstLine) as { payload?: { id?: string }; id?: string };
				const metadataId = metadata?.payload?.id || metadata.id;
				if (metadataId === sessionId) {
					return filePath;
				}
			}
		} catch (error) {
			if (nativeFs && !(error instanceof SyntaxError)) throw error;
			// Skip malformed metadata; local History also skips unreadable files
		}
	}

	return null;
}
