/**
 * Cue backup manager security & lifecycle tests (F-02, PR-0B).
 *
 * Verifies Electron-free operation via injected `backupsDir`, strict path
 * containment in `liveAbsolutePath()` and `assertBackupPath()`, symlink escape
 * refusal on read and restore, and bounded zip-bomb limits replacing `Infinity`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import {
	CUE_BACKUP_LEGACY_MAX_COMPRESSION_RATIO,
	CUE_BACKUP_LEGACY_MAX_ENTRY_SIZE,
	CUE_BACKUP_MAX_ARCHIVE_BYTES,
	CUE_BACKUP_MAX_COMPRESSION_RATIO,
	CUE_BACKUP_MAX_ENTRIES,
	CUE_BACKUP_MAX_ENTRY_SIZE,
	createCueBackup,
	deleteCueBackup,
	getCueBackupDiffStatus,
	inspectCueBackup,
	listCueBackups,
	readCueBackupFile,
	readLiveCueFile,
	resolveCueBackupIdentifier,
	restoreCueBackupAll,
	restoreCueBackupFile,
} from '../../../main/cue/backup/cue-backup-manager';
import { withCueYamlLock } from '../../../main/cue/config/cue-yaml-lock';
import { foldPathCase } from '../../../main/utils/real-path-containment';
import {
	CUE_BACKUP_MANIFEST_VERSION,
	type CueBackupManifest,
} from '../../../shared/cue-backup-types';
import type { StoredSession } from '../../../main/stores/types';

let tmp: string;
let backupsDir: string;
let workspaceDir: string;
let outsideDir: string;

function write(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, 'utf-8');
}

function makeZip(fileName: string, files: Record<string, string | Uint8Array>, level = 6): string {
	const data: Record<string, Uint8Array> = {};
	for (const [k, v] of Object.entries(files)) {
		data[k] = typeof v === 'string' ? strToU8(v) : v;
	}
	const out = path.join(backupsDir, fileName);
	fs.writeFileSync(out, zipSync(data, { level: level as 0 | 6 | 9 }));
	return out;
}

function makeManifest(
	workspaces: CueBackupManifest['workspaces'],
	options?: { includeMaxEntrySize?: boolean; maxEntrySize?: number }
): string {
	const manifest: CueBackupManifest & { maxEntrySize?: number } = {
		version: CUE_BACKUP_MANIFEST_VERSION,
		createdAt: new Date().toISOString(),
		appVersion: '0.18.6',
		...(options?.includeMaxEntrySize !== false
			? { maxEntrySize: options?.maxEntrySize ?? CUE_BACKUP_MAX_ENTRY_SIZE }
			: {}),
		workspaces,
	};
	return JSON.stringify(manifest);
}

function sameRealPath(candidate: unknown, targetPath: string): boolean {
	if (typeof candidate !== 'string' && !Buffer.isBuffer(candidate)) {
		return false;
	}
	const raw = Buffer.isBuffer(candidate) ? candidate.toString('utf-8') : candidate;
	const canonicalize = (filePath: string): string => {
		try {
			return fs.realpathSync.native(filePath);
		} catch {
			return path.resolve(filePath);
		}
	};
	return foldPathCase(canonicalize(raw)) === foldPathCase(canonicalize(targetPath));
}

beforeEach(() => {
	tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-backup-sec-')));
	backupsDir = path.join(tmp, 'cue-backups');
	workspaceDir = path.join(tmp, 'workspace');
	outsideDir = path.join(tmp, 'outside');
	fs.mkdirSync(backupsDir, { recursive: true });
	fs.mkdirSync(workspaceDir, { recursive: true });
	fs.mkdirSync(outsideDir, { recursive: true });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe('cue-backup-manager (Electron-free lifecycle)', () => {
	it('creates, lists, inspects, diffs, restores, and deletes backups using injected backupsDir', async () => {
		const cueYaml =
			'subscriptions:\n  - name: tick\n    event: time.heartbeat\n    interval_minutes: 5\n    prompt_file: .maestro/prompts/tick.md\n';
		const promptMd = '# Tick prompt\n';
		write(path.join(workspaceDir, '.maestro', 'cue.yaml'), cueYaml);
		write(path.join(workspaceDir, '.maestro', 'prompts', 'tick.md'), promptMd);

		const sessions = [
			{
				id: 'agent-1',
				name: 'Alpha',
				toolType: 'claude-code',
				cwd: workspaceDir,
				projectRoot: workspaceDir,
			},
		] as StoredSession[];

		const created = await createCueBackup(sessions, { backupsDir, appVersion: '1.2.3' });
		expect(created.filePath.startsWith(backupsDir)).toBe(true);
		expect(created.manifest.appVersion).toBe('1.2.3');
		expect(created.manifest.workspaces).toHaveLength(1);

		const wsId = created.manifest.workspaces[0].id;
		expect(listCueBackups({ backupsDir })).toHaveLength(1);
		expect(inspectCueBackup(created.filePath, { backupsDir }).workspaces[0].id).toBe(wsId);
		expect(readCueBackupFile(created.filePath, wsId, 'cue.yaml', { backupsDir })).toBe(cueYaml);
		expect(readCueBackupFile(created.filePath, wsId, 'prompts/tick.md', { backupsDir })).toBe(
			promptMd
		);
		expect(readLiveCueFile(workspaceDir, 'cue.yaml')).toBe(cueYaml);
		expect(readLiveCueFile(workspaceDir, 'prompts/tick.md')).toBe(promptMd);

		const diffBefore = getCueBackupDiffStatus(created.filePath, { backupsDir });
		expect(Object.values(diffBefore)).toEqual(['unchanged', 'unchanged']);

		// Modify live file, verify diff + restoreFile + restoreAll
		write(path.join(workspaceDir, '.maestro', 'prompts', 'tick.md'), '# Modified\n');
		const diffAfter = getCueBackupDiffStatus(created.filePath, { backupsDir });
		expect(diffAfter[`${wsId}::prompts/tick.md`]).toBe('changed');

		await restoreCueBackupFile(created.filePath, wsId, 'prompts/tick.md', { backupsDir });
		expect(readLiveCueFile(workspaceDir, 'prompts/tick.md')).toBe(promptMd);

		fs.rmSync(path.join(workspaceDir, '.maestro'), { recursive: true, force: true });
		const restored = await restoreCueBackupAll(created.filePath, { backupsDir });
		expect(restored.written).toBe(2);
		expect(restored.skipped).toEqual([]);
		expect(readLiveCueFile(workspaceDir, 'cue.yaml')).toBe(cueYaml);
		expect(readLiveCueFile(workspaceDir, 'prompts/tick.md')).toBe(promptMd);

		deleteCueBackup(created.filePath, { backupsDir });
		expect(listCueBackups({ backupsDir })).toEqual([]);
	});
});

describe('cue-backup-manager path containment (F-02)', () => {
	it.each([
		'prompts/../../../.ssh/id_rsa',
		'prompts/../../outside/secret.txt',
		'prompts/../../etc/passwd',
		'prompts/nested/file.md',
		'prompts/script.sh',
		'prompts/..md',
		'prompts/foo..bar.md',
		'prompts/bad\0.md',
		'prompts/..\\..\\secret.md',
		'../cue.yaml',
		'/etc/passwd',
		'cue.yaml/extra',
	])('rejects traversal or non-allowlisted relative path in readLiveCueFile: %s', (badRel) => {
		write(path.join(outsideDir, 'secret.txt'), 'TOP-SECRET');
		expect(() => readLiveCueFile(workspaceDir, badRel)).toThrow(/Unsupported backup relative path/);
	});

	it('rejects traversal relative paths in readCueBackupFile, restoreCueBackupFile, and skips them in restoreCueBackupAll', async () => {
		const secretFile = path.join(outsideDir, 'target.txt');
		write(secretFile, 'ORIGINAL');
		const traversal = 'prompts/../../../outside/target.txt';
		const zipPath = makeZip('evil-traversal.zip', {
			'manifest.json': makeManifest([
				{
					id: 'ws_evil',
					cwd: workspaceDir,
					agents: [],
					files: [{ relativePath: traversal, size: 6 }],
				},
			]),
			[`workspaces/ws_evil/${traversal}`]: 'PWNED!',
		});

		expect(() => readCueBackupFile(zipPath, 'ws_evil', traversal, { backupsDir })).toThrow(
			/Unsupported backup relative path/
		);
		await expect(
			restoreCueBackupFile(zipPath, 'ws_evil', traversal, { backupsDir })
		).rejects.toThrow(/Unsupported backup relative path/);

		const result = await restoreCueBackupAll(zipPath, { backupsDir });
		expect(result.written).toBe(0);
		expect(result.skipped).toEqual([
			expect.objectContaining({
				workspaceId: 'ws_evil',
				relativePath: traversal,
				reason: expect.stringContaining('Unsupported backup relative path'),
			}),
		]);
		expect(fs.readFileSync(secretFile, 'utf-8')).toBe('ORIGINAL');
	});

	it.skipIf(process.platform === 'win32')(
		'refuses to read or overwrite through symlinks inside .maestro or .maestro/prompts',
		async () => {
			const secretFile = path.join(outsideDir, 'secret.md');
			write(secretFile, 'ORIGINAL-SECRET');
			fs.mkdirSync(path.join(workspaceDir, '.maestro', 'prompts'), { recursive: true });
			fs.symlinkSync(secretFile, path.join(workspaceDir, '.maestro', 'prompts', 'leak.md'));

			expect(() => readLiveCueFile(workspaceDir, 'prompts/leak.md')).toThrow(/symlink/i);

			const zipPath = makeZip('symlink-overwrite.zip', {
				'manifest.json': makeManifest([
					{
						id: 'ws_sym',
						cwd: workspaceDir,
						agents: [],
						files: [{ relativePath: 'prompts/leak.md', size: 5 }],
					},
				]),
				'workspaces/ws_sym/prompts/leak.md': 'PWNED',
			});

			await expect(
				restoreCueBackupFile(zipPath, 'ws_sym', 'prompts/leak.md', { backupsDir })
			).rejects.toThrow(/symlink/i);
			expect(fs.readFileSync(secretFile, 'utf-8')).toBe('ORIGINAL-SECRET');

			// Also test symlinked .maestro directory itself
			const ws2 = path.join(tmp, 'workspace-2');
			fs.mkdirSync(ws2, { recursive: true });
			fs.symlinkSync(outsideDir, path.join(ws2, '.maestro'));
			expect(() => readLiveCueFile(ws2, 'cue.yaml')).toThrow(/symlink/i);
		}
	);

	it('rejects backup paths outside backupsDir and symlinked backups inside backupsDir', () => {
		const outsideZip = path.join(outsideDir, 'outside.zip');
		fs.writeFileSync(outsideZip, zipSync({ 'manifest.json': strToU8(makeManifest([])) }));

		expect(() => inspectCueBackup(outsideZip, { backupsDir })).toThrow(
			/inside the cue-backups directory/
		);
		expect(() =>
			inspectCueBackup(path.join(backupsDir, '..', 'outside', 'outside.zip'), { backupsDir })
		).toThrow(/inside the cue-backups directory/);
		expect(() => inspectCueBackup(backupsDir, { backupsDir })).toThrow(
			/inside the cue-backups directory/
		);

		if (process.platform !== 'win32') {
			const linkZip = path.join(backupsDir, 'linked.zip');
			fs.symlinkSync(outsideZip, linkZip);
			expect(() => inspectCueBackup(linkZip, { backupsDir })).toThrow(/symlink|inside/i);
			expect(() => deleteCueBackup(linkZip, { backupsDir })).toThrow(/symlink|inside/i);
			expect(fs.existsSync(outsideZip)).toBe(true);
		}
	});
});

describe('cue-backup-manager zip-bomb caps (F-02)', () => {
	it('refuses a backup zip exceeding maxEntries (2048)', async () => {
		const files: Record<string, string> = {
			'manifest.json': makeManifest([]),
		};
		for (let i = 0; i < CUE_BACKUP_MAX_ENTRIES + 2; i++) {
			files[`workspaces/ws_1/prompts/p${i}.md`] = 'x';
		}
		const zipPath = makeZip('too-many-entries.zip', files, 0);
		await expect(restoreCueBackupAll(zipPath, { backupsDir })).rejects.toThrow(
			/more than 2048 entries/i
		);
	});

	it('refuses a backup zip with an entry exceeding maxEntrySize (2 MiB)', async () => {
		// Incompressible pseudo-random bytes larger than 2 MiB so per-entry cap fires cleanly
		const big = Buffer.alloc(CUE_BACKUP_MAX_ENTRY_SIZE + 1024);
		for (let i = 0; i < big.length; i++) {
			big[i] = (i * 31 + 17) & 0xff;
		}
		const zipPath = makeZip(
			'oversized-entry.zip',
			{
				'manifest.json': makeManifest([
					{
						id: 'ws_1',
						cwd: workspaceDir,
						agents: [],
						files: [{ relativePath: 'prompts/huge.md', size: big.length }],
					},
				]),
				'workspaces/ws_1/prompts/huge.md': new Uint8Array(big),
			},
			0
		);
		await expect(restoreCueBackupAll(zipPath, { backupsDir })).rejects.toThrow(
			new RegExp(`exceeds ${CUE_BACKUP_MAX_ENTRY_SIZE} bytes`, 'i')
		);
	});

	it('refuses a zip-bomb entry exceeding the 100:1 compression ratio cap', async () => {
		// 512 KiB of repeated zeros compresses well past 100:1 at level 9
		const bomb = new Uint8Array(512 * 1024);
		const zipPath = makeZip(
			'ratio-bomb.zip',
			{
				'manifest.json': makeManifest([
					{
						id: 'ws_1',
						cwd: workspaceDir,
						agents: [],
						files: [{ relativePath: 'prompts/bomb.md', size: bomb.length }],
					},
				]),
				'workspaces/ws_1/prompts/bomb.md': bomb,
			},
			9
		);
		await expect(restoreCueBackupAll(zipPath, { backupsDir })).rejects.toThrow(
			/compression ratio 100:1/i
		);
	});

	it('backs up, diffs, and restores ordinary prompt filenames containing spaces and punctuation', async () => {
		const cueYaml = 'subscriptions: []\n';
		const reviewPrompt = '# Review notes\n';
		const teamPrompt = '# Team v2 prompt\n';
		write(path.join(workspaceDir, '.maestro', 'cue.yaml'), cueYaml);
		write(path.join(workspaceDir, '.maestro', 'prompts', 'review notes.md'), reviewPrompt);
		write(path.join(workspaceDir, '.maestro', 'prompts', 'team (v2).md'), teamPrompt);

		const sessions = [
			{
				id: 'agent-spaces',
				name: 'Alpha',
				toolType: 'claude-code',
				cwd: workspaceDir,
				projectRoot: workspaceDir,
			},
		] as StoredSession[];

		const created = await createCueBackup(sessions, { backupsDir });
		const wsId = created.manifest.workspaces[0].id;
		expect(
			readCueBackupFile(created.filePath, wsId, 'prompts/review notes.md', { backupsDir })
		).toBe(reviewPrompt);
		expect(readCueBackupFile(created.filePath, wsId, 'prompts/team (v2).md', { backupsDir })).toBe(
			teamPrompt
		);

		fs.rmSync(path.join(workspaceDir, '.maestro'), { recursive: true, force: true });
		const restored = await restoreCueBackupAll(created.filePath, { backupsDir });
		expect(restored.written).toBe(3);
		expect(restored.skipped).toEqual([]);
		expect(readLiveCueFile(workspaceDir, 'prompts/review notes.md')).toBe(reviewPrompt);
		expect(readLiveCueFile(workspaceDir, 'prompts/team (v2).md')).toBe(teamPrompt);
	});

	it('enforces per-entry size and compression-ratio limits during createCueBackup and cleans up rejected archives', async () => {
		const sessions = [
			{
				id: 'agent-limits',
				name: 'Alpha',
				toolType: 'claude-code',
				cwd: workspaceDir,
				projectRoot: workspaceDir,
			},
		] as StoredSession[];

		// 1. Oversized single prompt (> 2 MiB)
		const big = Buffer.alloc(CUE_BACKUP_MAX_ENTRY_SIZE + 512, 0x41);
		fs.mkdirSync(path.join(workspaceDir, '.maestro', 'prompts'), { recursive: true });
		fs.writeFileSync(path.join(workspaceDir, '.maestro', 'prompts', 'huge.md'), big);

		await expect(createCueBackup(sessions, { backupsDir })).rejects.toThrow(/per-entry limit/i);
		expect(fs.readdirSync(backupsDir)).toEqual([]);

		// 2. Highly compressible 512 KiB zero-filled prompt trips the 100:1 post-write validation
		fs.rmSync(path.join(workspaceDir, '.maestro', 'prompts', 'huge.md'));
		fs.writeFileSync(
			path.join(workspaceDir, '.maestro', 'prompts', 'compressible.md'),
			Buffer.alloc(512 * 1024, 0x20)
		);
		await expect(createCueBackup(sessions, { backupsDir })).rejects.toThrow(
			/compression ratio 100:1/i
		);
		expect(fs.readdirSync(backupsDir)).toEqual([]);
	});

	it.skipIf(process.platform === 'win32')(
		'canonicalizes symlinked backupsDir and workspaceDir aliases consistently',
		async () => {
			write(path.join(workspaceDir, '.maestro', 'cue.yaml'), 'subscriptions: []\n');
			const aliasBackupsDir = path.join(tmp, 'backups-alias');
			const aliasWorkspaceDir = path.join(tmp, 'workspace-alias');
			fs.symlinkSync(backupsDir, aliasBackupsDir);
			fs.symlinkSync(workspaceDir, aliasWorkspaceDir);

			const sessions = [
				{
					id: 'agent-alias',
					name: 'Alpha',
					toolType: 'claude-code',
					cwd: aliasWorkspaceDir,
					projectRoot: aliasWorkspaceDir,
				},
			] as StoredSession[];

			const created = await createCueBackup(sessions, { backupsDir: aliasBackupsDir });
			expect(inspectCueBackup(created.filePath, { backupsDir }).workspaces).toHaveLength(1);
			expect(
				inspectCueBackup(path.join(backupsDir, created.fileName), { backupsDir: aliasBackupsDir })
					.workspaces
			).toHaveLength(1);
		}
	);

	it('recovers pre-upgrade legacy snapshots (>2 MiB entry without maxEntrySize marker) up to the bounded legacy cap', async () => {
		// Generate >2 MiB printable ASCII text with low compressibility so ratio stays well under 100:1.
		const targetLen = CUE_BACKUP_MAX_ENTRY_SIZE + 64 * 1024;
		const chars = new Array<string>(targetLen);
		for (let i = 0; i < targetLen; i++) {
			chars[i] = String.fromCharCode(33 + ((i * 73 + (i >> 3) * 19 + (i >> 7) * 7) % 90));
		}
		const legacyPrompt = chars.join('');

		// Legacy pre-upgrade snapshot (no maxEntrySize marker in manifest.json) is recoverable.
		const legacyZip = makeZip(
			'legacy-large-prompt.zip',
			{
				'manifest.json': makeManifest(
					[
						{
							id: 'ws_legacy',
							cwd: workspaceDir,
							agents: [],
							files: [{ relativePath: 'prompts/legacy.md', size: legacyPrompt.length }],
						},
					],
					{ includeMaxEntrySize: false }
				),
				'workspaces/ws_legacy/prompts/legacy.md': legacyPrompt,
			},
			0
		);

		expect(readCueBackupFile(legacyZip, 'ws_legacy', 'prompts/legacy.md', { backupsDir })).toBe(
			legacyPrompt
		);
		expect(getCueBackupDiffStatus(legacyZip, { backupsDir })).toEqual({
			'ws_legacy::prompts/legacy.md': 'missing-live',
		});
		const restored = await restoreCueBackupAll(legacyZip, { backupsDir });
		expect(restored.written).toBe(1);
		expect(readLiveCueFile(workspaceDir, 'prompts/legacy.md')).toBe(legacyPrompt);

		// A tampered manifest claiming maxEntrySize > 2 MiB is still clamped to CUE_BACKUP_MAX_ENTRY_SIZE.
		const tamperedZip = makeZip(
			'tampered-cap.zip',
			{
				'manifest.json': makeManifest(
					[
						{
							id: 'ws_tampered',
							cwd: workspaceDir,
							agents: [],
							files: [{ relativePath: 'prompts/legacy.md', size: legacyPrompt.length }],
						},
					],
					{ maxEntrySize: CUE_BACKUP_LEGACY_MAX_ENTRY_SIZE }
				),
				'workspaces/ws_tampered/prompts/legacy.md': legacyPrompt,
			},
			0
		);
		await expect(restoreCueBackupAll(tamperedZip, { backupsDir })).rejects.toThrow(
			new RegExp(`exceeds ${CUE_BACKUP_MAX_ENTRY_SIZE} bytes`, 'i')
		);

		// Legacy snapshots exceeding the bounded 16 MiB legacy ceiling are still rejected.
		const tooBig = Buffer.alloc(CUE_BACKUP_LEGACY_MAX_ENTRY_SIZE + 1024);
		for (let i = 0; i < tooBig.length; i++) {
			tooBig[i] = (i * 29 + 13) & 0xff;
		}
		const overLegacyCapZip = makeZip(
			'over-legacy-cap.zip',
			{
				'manifest.json': makeManifest(
					[
						{
							id: 'ws_huge',
							cwd: workspaceDir,
							agents: [],
							files: [{ relativePath: 'prompts/too-huge.md', size: tooBig.length }],
						},
					],
					{ includeMaxEntrySize: false }
				),
				'workspaces/ws_huge/prompts/too-huge.md': new Uint8Array(tooBig),
			},
			0
		);
		await expect(restoreCueBackupAll(overLegacyCapZip, { backupsDir })).rejects.toThrow(
			new RegExp(`exceeds ${CUE_BACKUP_LEGACY_MAX_ENTRY_SIZE} bytes`, 'i')
		);
	});

	it('recovers deflate-compressed legacy snapshots with >3 MiB highly compressible Markdown prompts in both restore modes while retaining strict normal limits', async () => {
		// >3 MiB realistic repetitive Markdown prompt that compresses well past 100:1 (~290:1)
		const legacyMarkdown =
			'# Cue Prompt Section\n\nThis is a repeated markdown prompt line for legacy backup recovery.\n'.repeat(
				42_000
			);
		expect(Buffer.byteLength(legacyMarkdown, 'utf-8')).toBeGreaterThan(3 * 1024 * 1024);
		const cueYaml = 'subscriptions: []\n';

		const legacyCompressedZip = makeZip(
			'legacy-compressed-markdown.zip',
			{
				'manifest.json': makeManifest(
					[
						{
							id: 'ws_legacy_comp',
							cwd: workspaceDir,
							agents: [],
							files: [
								{ relativePath: 'cue.yaml', size: cueYaml.length },
								{
									relativePath: 'prompts/legacy-compressed.md',
									size: Buffer.byteLength(legacyMarkdown, 'utf-8'),
								},
							],
						},
					],
					{ includeMaxEntrySize: false }
				),
				'workspaces/ws_legacy_comp/cue.yaml': cueYaml,
				'workspaces/ws_legacy_comp/prompts/legacy-compressed.md': legacyMarkdown,
			},
			9
		);

		// Confirm the compressed test archive genuinely exceeds the normal 100:1 ratio cap.
		let compressedEntryRatio = 0;
		unzipSync(new Uint8Array(fs.readFileSync(legacyCompressedZip)), {
			filter(file) {
				if (file.name === 'workspaces/ws_legacy_comp/prompts/legacy-compressed.md') {
					compressedEntryRatio = file.originalSize / file.size;
				}
				return false;
			},
		});
		expect(compressedEntryRatio).toBeGreaterThan(CUE_BACKUP_MAX_COMPRESSION_RATIO);
		expect(compressedEntryRatio).toBeLessThanOrEqual(CUE_BACKUP_LEGACY_MAX_COMPRESSION_RATIO);

		// Inspect/read/diff all work on the compressed legacy snapshot.
		expect(
			readCueBackupFile(legacyCompressedZip, 'ws_legacy_comp', 'prompts/legacy-compressed.md', {
				backupsDir,
			})
		).toBe(legacyMarkdown);
		expect(getCueBackupDiffStatus(legacyCompressedZip, { backupsDir })).toEqual({
			'ws_legacy_comp::cue.yaml': 'missing-live',
			'ws_legacy_comp::prompts/legacy-compressed.md': 'missing-live',
		});

		// Restore mode 1: single-file restore (restoreCueBackupFile).
		await restoreCueBackupFile(
			legacyCompressedZip,
			'ws_legacy_comp',
			'prompts/legacy-compressed.md',
			{ backupsDir }
		);
		expect(readLiveCueFile(workspaceDir, 'prompts/legacy-compressed.md')).toBe(legacyMarkdown);

		// Restore mode 2: full restore (restoreCueBackupAll).
		fs.rmSync(path.join(workspaceDir, '.maestro'), { recursive: true, force: true });
		const restoredAll = await restoreCueBackupAll(legacyCompressedZip, { backupsDir });
		expect(restoredAll.written).toBe(2);
		expect(restoredAll.skipped).toEqual([]);
		expect(readLiveCueFile(workspaceDir, 'cue.yaml')).toBe(cueYaml);
		expect(readLiveCueFile(workspaceDir, 'prompts/legacy-compressed.md')).toBe(legacyMarkdown);

		// Normal stamped archives STILL enforce the strict 100:1 compression ratio in both restore modes.
		const stampedCompressible =
			'# Cue Prompt Section\n\nThis is a repeated markdown prompt line for normal limit testing.\n'.repeat(
				7_000
			);
		const stampedZip = makeZip(
			'stamped-high-ratio.zip',
			{
				'manifest.json': makeManifest([
					{
						id: 'ws_stamped',
						cwd: workspaceDir,
						agents: [],
						files: [
							{
								relativePath: 'prompts/compressible.md',
								size: Buffer.byteLength(stampedCompressible, 'utf-8'),
							},
						],
					},
				]),
				'workspaces/ws_stamped/prompts/compressible.md': stampedCompressible,
			},
			6
		);
		await expect(
			restoreCueBackupFile(stampedZip, 'ws_stamped', 'prompts/compressible.md', { backupsDir })
		).rejects.toThrow(new RegExp(`compression ratio ${CUE_BACKUP_MAX_COMPRESSION_RATIO}:1`, 'i'));
		await expect(restoreCueBackupAll(stampedZip, { backupsDir })).rejects.toThrow(
			new RegExp(`compression ratio ${CUE_BACKUP_MAX_COMPRESSION_RATIO}:1`, 'i')
		);

		// Legacy unstamped archives remain bounded and still reject degenerate zip bombs (> 1000:1).
		const legacyBomb = new Uint8Array(1024 * 1024);
		const legacyBombZip = makeZip(
			'legacy-ratio-bomb.zip',
			{
				'manifest.json': makeManifest(
					[
						{
							id: 'ws_legacy_bomb',
							cwd: workspaceDir,
							agents: [],
							files: [{ relativePath: 'prompts/bomb.md', size: legacyBomb.length }],
						},
					],
					{ includeMaxEntrySize: false }
				),
				'workspaces/ws_legacy_bomb/prompts/bomb.md': legacyBomb,
			},
			9
		);
		await expect(
			restoreCueBackupFile(legacyBombZip, 'ws_legacy_bomb', 'prompts/bomb.md', { backupsDir })
		).rejects.toThrow(
			new RegExp(`compression ratio ${CUE_BACKUP_LEGACY_MAX_COMPRESSION_RATIO}:1`, 'i')
		);
		await expect(restoreCueBackupAll(legacyBombZip, { backupsDir })).rejects.toThrow(
			new RegExp(`compression ratio ${CUE_BACKUP_LEGACY_MAX_COMPRESSION_RATIO}:1`, 'i')
		);
	});

	it('serializes cue.yaml restores through withCueYamlLock in both restoreCueBackupFile and restoreCueBackupAll', async () => {
		const originalYaml = 'subscriptions:\n  - name: restored-sub\n    event: time.heartbeat\n';
		write(path.join(workspaceDir, '.maestro', 'cue.yaml'), originalYaml);
		const sessions = [
			{
				id: 'agent-lock',
				name: 'LockAlpha',
				toolType: 'claude-code',
				cwd: workspaceDir,
				projectRoot: workspaceDir,
			},
		] as StoredSession[];
		const created = await createCueBackup(sessions, { backupsDir });
		const wsId = created.manifest.workspaces[0].id;

		// Hold the shared YAML lock and verify restoreCueBackupFile waits until release.
		const events: string[] = [];
		write(path.join(workspaceDir, '.maestro', 'cue.yaml'), 'subscriptions: []\n');
		const holdLock = withCueYamlLock(workspaceDir, async () => {
			events.push('lock:start');
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(readLiveCueFile(workspaceDir, 'cue.yaml')).toBe('subscriptions: []\n');
			events.push('lock:end');
		});
		const restoreOne = restoreCueBackupFile(created.filePath, wsId, 'cue.yaml', {
			backupsDir,
		}).then(() => {
			events.push('restoreFile:done');
		});
		await Promise.all([holdLock, restoreOne]);
		expect(events).toEqual(['lock:start', 'lock:end', 'restoreFile:done']);
		expect(readLiveCueFile(workspaceDir, 'cue.yaml')).toBe(originalYaml);

		// Also verify restoreCueBackupAll waits on the shared YAML lock for cue.yaml.
		const eventsAll: string[] = [];
		write(path.join(workspaceDir, '.maestro', 'cue.yaml'), 'subscriptions: []\n');
		const holdLock2 = withCueYamlLock(workspaceDir, async () => {
			eventsAll.push('lock2:start');
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(readLiveCueFile(workspaceDir, 'cue.yaml')).toBe('subscriptions: []\n');
			eventsAll.push('lock2:end');
		});
		const restoreAllPromise = restoreCueBackupAll(created.filePath, { backupsDir }).then(() => {
			eventsAll.push('restoreAll:done');
		});
		await Promise.all([holdLock2, restoreAllPromise]);
		expect(eventsAll).toEqual(['lock2:start', 'lock2:end', 'restoreAll:done']);
		expect(readLiveCueFile(workspaceDir, 'cue.yaml')).toBe(originalYaml);
	});
});

describe('cue-backup-manager atomic staging & single-snapshot reads', () => {
	it('creates distinct backups when invoked multiple times in the same second and preserves both', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(2026, 3, 12, 10, 30, 45, 0));

		const sessions = [
			{
				id: 'agent-same-sec',
				name: 'Alpha',
				toolType: 'claude-code',
				cwd: workspaceDir,
				projectRoot: workspaceDir,
			},
		] as StoredSession[];

		write(path.join(workspaceDir, '.maestro', 'cue.yaml'), 'subscriptions: []\n');
		write(path.join(workspaceDir, '.maestro', 'prompts', 'tick.md'), '# Version 1\n');
		const first = await createCueBackup(sessions, { backupsDir });

		// Update prompt content and create a second backup within the exact same second.
		write(path.join(workspaceDir, '.maestro', 'prompts', 'tick.md'), '# Version 2\n');
		const second = await createCueBackup(sessions, { backupsDir });

		expect(first.fileName).toBe('cue-backup-2026-04-12_103045.zip');
		expect(second.fileName).toBe('cue-backup-2026-04-12_103045-1.zip');
		expect(first.filePath).not.toBe(second.filePath);

		// A stale staging temp file must be ignored by listCueBackups.
		fs.writeFileSync(
			path.join(backupsDir, '.tmp-cue-backup-2026-04-12_103045-stale.zip'),
			fs.readFileSync(first.filePath)
		);
		const listed = listCueBackups({ backupsDir });
		expect(listed.map((b) => b.fileName).sort()).toEqual([first.fileName, second.fileName].sort());

		const wsId = first.manifest.workspaces[0].id;
		expect(readCueBackupFile(first.filePath, wsId, 'prompts/tick.md', { backupsDir })).toBe(
			'# Version 1\n'
		);
		expect(readCueBackupFile(second.filePath, wsId, 'prompts/tick.md', { backupsDir })).toBe(
			'# Version 2\n'
		);

		// Identifier resolution and restore both work on the suffixed filename.
		expect(resolveCueBackupIdentifier(second.fileName, { backupsDir })).toBe(second.filePath);
		await restoreCueBackupFile(first.filePath, wsId, 'prompts/tick.md', { backupsDir });
		expect(readLiveCueFile(workspaceDir, 'prompts/tick.md')).toBe('# Version 1\n');
		await restoreCueBackupAll(second.filePath, { backupsDir });
		expect(readLiveCueFile(workspaceDir, 'prompts/tick.md')).toBe('# Version 2\n');

		deleteCueBackup(second.filePath, { backupsDir });
		expect(listCueBackups({ backupsDir }).map((b) => b.fileName)).toEqual([first.fileName]);
	});

	it('preserves an existing same-second backup and leaves no temp file when a subsequent backup fails validation', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(2026, 3, 12, 10, 30, 45, 0));

		const sessions = [
			{
				id: 'agent-fail-second',
				name: 'Alpha',
				toolType: 'claude-code',
				cwd: workspaceDir,
				projectRoot: workspaceDir,
			},
		] as StoredSession[];

		write(path.join(workspaceDir, '.maestro', 'cue.yaml'), 'subscriptions: []\n');
		write(path.join(workspaceDir, '.maestro', 'prompts', 'good.md'), '# Good backup\n');
		const first = await createCueBackup(sessions, { backupsDir });
		const firstBytes = fs.readFileSync(first.filePath);

		// Add a highly compressible prompt that fails post-write 100:1 compression ratio check.
		fs.writeFileSync(
			path.join(workspaceDir, '.maestro', 'prompts', 'bomb.md'),
			Buffer.alloc(512 * 1024, 0x20)
		);
		await expect(createCueBackup(sessions, { backupsDir })).rejects.toThrow(
			/compression ratio 100:1/i
		);

		// First backup must remain intact on disk with identical bytes and no .tmp-* leftovers.
		expect(fs.readdirSync(backupsDir)).toEqual([first.fileName]);
		expect(fs.readFileSync(first.filePath)).toEqual(firstBytes);
		const wsId = first.manifest.workspaces[0].id;
		expect(readCueBackupFile(first.filePath, wsId, 'prompts/good.md', { backupsDir })).toBe(
			'# Good backup\n'
		);

		// Also verify fallback exclusive publish works when linkSync is unsupported (EXDEV).
		fs.rmSync(path.join(workspaceDir, '.maestro', 'prompts', 'bomb.md'));
		write(path.join(workspaceDir, '.maestro', 'prompts', 'good.md'), '# Fallback copy\n');
		const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
			const err = new Error('EXDEV') as NodeJS.ErrnoException;
			err.code = 'EXDEV';
			throw err;
		});
		try {
			const second = await createCueBackup(sessions, { backupsDir });
			expect(second.fileName).toBe('cue-backup-2026-04-12_103045-1.zip');
			expect(fs.readFileSync(first.filePath)).toEqual(firstBytes);
			expect(readCueBackupFile(second.filePath, wsId, 'prompts/good.md', { backupsDir })).toBe(
				'# Fallback copy\n'
			);
			expect(fs.readdirSync(backupsDir).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
		} finally {
			linkSpy.mockRestore();
		}
	});

	it('reads the archive file only once per readCueBackupZip operation and is immune to mid-read replacement', async () => {
		const zipPath = makeZip('snapshot-toctou.zip', {
			'manifest.json': makeManifest([
				{
					id: 'ws_snap',
					cwd: workspaceDir,
					agents: [],
					files: [{ relativePath: 'prompts/tick.md', size: 11 }],
				},
			]),
			'workspaces/ws_snap/prompts/tick.md': 'SNAPSHOT-V1',
		});

		const replacementBytes = zipSync({
			'manifest.json': strToU8(
				makeManifest([
					{
						id: 'ws_snap',
						cwd: workspaceDir,
						agents: [],
						files: [{ relativePath: 'prompts/tick.md', size: 10 }],
					},
				])
			),
			'workspaces/ws_snap/prompts/tick.md': strToU8('SWAPPED-V2'),
		});

		const replacementPath = path.join(tmp, 'replacement-toctou.zip');
		fs.writeFileSync(replacementPath, replacementBytes);

		const realCloseSync = fs.closeSync.bind(fs);
		const openSpy = vi.spyOn(fs, 'openSync');
		const readFileSpy = vi.spyOn(fs, 'readFileSync');

		let swapped = false;
		const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
			realCloseSync(fd);
			// Immediately after the single fd snapshot is closed, atomically replace the archive on disk.
			if (!swapped) {
				swapped = true;
				fs.renameSync(replacementPath, zipPath);
			}
		});

		try {
			const content = readCueBackupFile(zipPath, 'ws_snap', 'prompts/tick.md', { backupsDir });
			expect(content).toBe('SNAPSHOT-V1');
			expect(swapped).toBe(true);
			const zipOpens = openSpy.mock.calls.filter(([p]) => sameRealPath(p, zipPath));
			expect(zipOpens).toHaveLength(1);
			const zipReadFiles = readFileSpy.mock.calls.filter(([p]) => sameRealPath(p, zipPath));
			expect(zipReadFiles).toHaveLength(0);
		} finally {
			closeSpy.mockRestore();
			openSpy.mockRestore();
			readFileSpy.mockRestore();
		}

		// Verify restoreCueBackupFile and restoreCueBackupAll also open the archive only once.
		const restoreOpenSpy = vi.spyOn(fs, 'openSync');
		try {
			await restoreCueBackupFile(zipPath, 'ws_snap', 'prompts/tick.md', { backupsDir });
			expect(readLiveCueFile(workspaceDir, 'prompts/tick.md')).toBe('SWAPPED-V2');
			expect(restoreOpenSpy.mock.calls.filter(([p]) => sameRealPath(p, zipPath))).toHaveLength(1);

			restoreOpenSpy.mockClear();
			const result = await restoreCueBackupAll(zipPath, { backupsDir });
			expect(result.written).toBe(1);
			expect(restoreOpenSpy.mock.calls.filter(([p]) => sameRealPath(p, zipPath))).toHaveLength(1);
		} finally {
			restoreOpenSpy.mockRestore();
		}
	});

	it('rejects oversized backup archive files before reading unbounded bytes into memory', async () => {
		const oversizedPath = path.join(backupsDir, 'oversized-archive.zip');
		fs.writeFileSync(oversizedPath, '');
		fs.truncateSync(oversizedPath, CUE_BACKUP_MAX_ARCHIVE_BYTES + 1);

		const readSyncSpy = vi.spyOn(fs, 'readSync');
		const readFileSpy = vi.spyOn(fs, 'readFileSync');
		try {
			expect(() => inspectCueBackup(oversizedPath, { backupsDir })).toThrow(
				new RegExp(`archive size exceeds ${CUE_BACKUP_MAX_ARCHIVE_BYTES} bytes`, 'i')
			);
			expect(() => readCueBackupFile(oversizedPath, 'ws_1', 'cue.yaml', { backupsDir })).toThrow(
				new RegExp(`archive size exceeds ${CUE_BACKUP_MAX_ARCHIVE_BYTES} bytes`, 'i')
			);
			await expect(restoreCueBackupAll(oversizedPath, { backupsDir })).rejects.toThrow(
				new RegExp(`archive size exceeds ${CUE_BACKUP_MAX_ARCHIVE_BYTES} bytes`, 'i')
			);
			expect(readSyncSpy).not.toHaveBeenCalled();
			expect(readFileSpy).not.toHaveBeenCalled();
		} finally {
			readSyncSpy.mockRestore();
			readFileSpy.mockRestore();
		}
	});
});
