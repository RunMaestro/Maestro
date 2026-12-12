import { ipcMain, BrowserWindow, App, dialog } from 'electron';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { createWriteStream } from 'fs';
import { readZipArchive } from '../../utils/zip-archive';
import { logger } from '../../utils/logger';
import { createIpcHandler, createHandlerOpts } from '../../utils/ipcHandler';
import {
	resolvePlaybookDocumentPathLexical,
	resolvePlaybooksJsonPathLexical,
	withPlaybookSessionLock,
} from '../../playbooks/playbook-store';
import {
	hasGitMetadataSegment,
	isPathInsideRoot,
	normalizeRootRelativePath,
} from '../../../shared/pathContainment';
import { foldPathCase, isPathWithin } from '../../utils/real-path-containment';

const LOG_CONTEXT = '[Playbooks]';

// Helper to create handler options with consistent context
const handlerOpts = createHandlerOpts(LOG_CONTEXT);

/**
 * Dependencies required for playbooks handler registration
 */
export interface PlaybooksHandlerDependencies {
	mainWindow: BrowserWindow | null;
	getMainWindow: () => BrowserWindow | null;
	app: App;
}

function isEnoentError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/**
 * Resolve the canonical real path of the Auto Run folder if it exists.
 * Returns null when the folder does not exist yet (ENOENT) or when fs.realpath
 * is unavailable in a mocked environment. Rejects dangling symlinks and unexpected
 * filesystem errors by failing closed.
 */
async function resolveRealAutoRunRoot(autoRunFolderPath: string): Promise<string | null> {
	if (typeof fs.realpath !== 'function') {
		return null;
	}
	try {
		const resolved = await fs.realpath(autoRunFolderPath);
		return typeof resolved === 'string' && resolved.length > 0 ? resolved : null;
	} catch (error) {
		if (!isEnoentError(error)) {
			throw new Error(
				`Failed to resolve Auto Run folder real path: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		// Confirm autoRunFolderPath is genuinely absent rather than a dangling symlink
		if (typeof fs.lstat === 'function') {
			try {
				const stat = await fs.lstat(autoRunFolderPath);
				if (stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
					throw new Error(
						`Invalid Auto Run folder: symlink target does not exist (${autoRunFolderPath})`
					);
				}
			} catch (lstatError) {
				if (!isEnoentError(lstatError)) {
					throw lstatError;
				}
			}
		}
		return null;
	}
}

/**
 * Verify that no existing intermediate directory segment or target file under
 * `autoRunFolderPath` is a symlink, and that every existing segment resolves
 * strictly inside `realAutoRunRoot`. Runs before any directory creation or file
 * writes so malicious archives fail closed without touching disk.
 */
async function assertNoSymlinkEscapeUnderRoot(
	autoRunFolderPath: string,
	relativeSegments: readonly string[],
	realAutoRunRoot: string | null,
	entryName: string
): Promise<void> {
	if (typeof fs.lstat !== 'function') {
		return;
	}

	let curPath = autoRunFolderPath;
	let effectiveRealRoot = realAutoRunRoot;

	for (let i = 0; i < relativeSegments.length; i++) {
		curPath = path.join(curPath, relativeSegments[i]);
		let stat: Awaited<ReturnType<typeof fs.lstat>>;
		try {
			stat = await fs.lstat(curPath);
		} catch (error) {
			if (isEnoentError(error)) {
				// Remaining segments do not exist yet and will be created under validated parent
				return;
			}
			throw new Error(
				`Invalid playbook document path in archive (failed to inspect ${entryName}): ${error instanceof Error ? error.message : String(error)}`
			);
		}

		if (!stat) {
			return;
		}

		if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
			throw new Error(`Invalid playbook document path in archive (symlink rejected): ${entryName}`);
		}

		const isIntermediateSegment = i < relativeSegments.length - 1;
		if (isIntermediateSegment && typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
			throw new Error(
				`Invalid playbook document path in archive (non-directory segment): ${entryName}`
			);
		}

		if (typeof fs.realpath === 'function') {
			if (!effectiveRealRoot) {
				effectiveRealRoot = await resolveRealAutoRunRoot(autoRunFolderPath);
				if (!effectiveRealRoot) {
					throw new Error(
						`Invalid playbook document path in archive (cannot verify real path containment): ${entryName}`
					);
				}
			}

			const realCurPath = await fs.realpath(curPath);
			if (typeof realCurPath === 'string' && realCurPath.length > 0) {
				const contained = isPathWithin(
					foldPathCase(path.resolve(realCurPath)),
					foldPathCase(path.resolve(effectiveRealRoot))
				);
				if (!contained) {
					throw new Error(
						`Invalid playbook document path in archive (escapes Auto Run folder): ${entryName}`
					);
				}
			}
		}
	}
}

/**
 * Get path to playbooks file for a session, enforcing Floor #9 sessionId validation
 * and containment inside `<userData>/playbooks`.
 */
function getPlaybooksFilePath(app: App, sessionId: string): string {
	const userDataPath = app.getPath('userData');
	return resolvePlaybooksJsonPathLexical(userDataPath, sessionId);
}

/**
 * Read playbooks from file
 */
async function readPlaybooks(app: App, sessionId: string): Promise<any[]> {
	const filePath = getPlaybooksFilePath(app, sessionId);
	try {
		const content = await fs.readFile(filePath, 'utf-8');
		const data = JSON.parse(content);
		return Array.isArray(data.playbooks) ? data.playbooks : [];
	} catch {
		// File doesn't exist or is invalid, return empty array
		return [];
	}
}

/**
 * Write playbooks to file
 */
async function writePlaybooks(app: App, sessionId: string, playbooks: any[]): Promise<void> {
	const filePath = getPlaybooksFilePath(app, sessionId);
	const dir = path.dirname(filePath);

	// Ensure the playbooks directory exists
	await fs.mkdir(dir, { recursive: true });

	// Write the playbooks file
	await fs.writeFile(filePath, JSON.stringify({ playbooks }, null, 2), 'utf-8');
}

/**
 * Register all Playbooks-related IPC handlers.
 *
 * These handlers provide playbook CRUD operations:
 * - List all playbooks for a session
 * - Create a new playbook
 * - Update an existing playbook
 * - Delete a playbook
 * - Export a playbook to ZIP file
 * - Import a playbook from ZIP file
 */
export function registerPlaybooksHandlers(deps: PlaybooksHandlerDependencies): void {
	const { getMainWindow, app } = deps;

	// List all playbooks for a session
	ipcMain.handle(
		'playbooks:list',
		createIpcHandler(handlerOpts('list'), async (sessionId: string) => {
			const playbooks = await readPlaybooks(app, sessionId);
			logger.info(`Listed ${playbooks.length} playbooks for session ${sessionId}`, LOG_CONTEXT);
			return { playbooks };
		})
	);

	// Create a new playbook
	ipcMain.handle(
		'playbooks:create',
		createIpcHandler(
			handlerOpts('create'),
			async (
				sessionId: string,
				playbook: {
					name: string;
					documents: any[];
					loopEnabled: boolean;
					maxLoops?: number | null;
					prompt: string;
					taskSelectionMode?: 'task' | 'document';
					worktreeSettings?: {
						branchNameTemplate: string;
						createPROnCompletion: boolean;
						prTargetBranch?: string;
					};
				}
			) => {
				return withPlaybookSessionLock(app.getPath('userData'), sessionId, async () => {
					const playbooks = await readPlaybooks(app, sessionId);

					// Create new playbook with generated ID and timestamps
					const now = Date.now();
					const newPlaybook: {
						id: string;
						name: string;
						createdAt: number;
						updatedAt: number;
						documents: any[];
						loopEnabled: boolean;
						maxLoops?: number | null;
						prompt: string;
						taskSelectionMode?: 'task' | 'document';
						worktreeSettings?: {
							branchNameTemplate: string;
							createPROnCompletion: boolean;
							prTargetBranch?: string;
						};
					} = {
						id: crypto.randomUUID(),
						name: playbook.name,
						createdAt: now,
						updatedAt: now,
						documents: playbook.documents,
						loopEnabled: playbook.loopEnabled,
						maxLoops: playbook.maxLoops,
						prompt: playbook.prompt,
						taskSelectionMode: playbook.taskSelectionMode,
					};

					// Include worktree settings if provided
					if (playbook.worktreeSettings) {
						newPlaybook.worktreeSettings = playbook.worktreeSettings;
					}

					// Add to list and save
					playbooks.push(newPlaybook);
					await writePlaybooks(app, sessionId, playbooks);

					logger.info(`Created playbook "${playbook.name}" for session ${sessionId}`, LOG_CONTEXT);
					return { playbook: newPlaybook };
				});
			}
		)
	);

	// Update an existing playbook
	ipcMain.handle(
		'playbooks:update',
		createIpcHandler(
			handlerOpts('update'),
			async (
				sessionId: string,
				playbookId: string,
				updates: Partial<{
					name: string;
					documents: any[];
					loopEnabled: boolean;
					maxLoops?: number | null;
					prompt: string;
					taskSelectionMode?: 'task' | 'document';
					updatedAt: number;
					worktreeSettings?: {
						branchNameTemplate: string;
						createPROnCompletion: boolean;
						prTargetBranch?: string;
					};
				}>
			) => {
				return withPlaybookSessionLock(app.getPath('userData'), sessionId, async () => {
					const playbooks = await readPlaybooks(app, sessionId);

					// Find the playbook to update
					const index = playbooks.findIndex((p: any) => p.id === playbookId);
					if (index === -1) {
						throw new Error('Playbook not found');
					}

					// Update the playbook
					const updatedPlaybook = {
						...playbooks[index],
						...updates,
						updatedAt: Date.now(),
					};
					playbooks[index] = updatedPlaybook;

					await writePlaybooks(app, sessionId, playbooks);

					logger.info(
						`Updated playbook "${updatedPlaybook.name}" for session ${sessionId}`,
						LOG_CONTEXT
					);
					return { playbook: updatedPlaybook };
				});
			}
		)
	);

	// Delete a playbook
	ipcMain.handle(
		'playbooks:delete',
		createIpcHandler(handlerOpts('delete'), async (sessionId: string, playbookId: string) => {
			return withPlaybookSessionLock(app.getPath('userData'), sessionId, async () => {
				const playbooks = await readPlaybooks(app, sessionId);

				// Find the playbook to delete
				const index = playbooks.findIndex((p: any) => p.id === playbookId);
				if (index === -1) {
					throw new Error('Playbook not found');
				}

				const deletedName = playbooks[index].name;

				// Remove from list and save
				playbooks.splice(index, 1);
				await writePlaybooks(app, sessionId, playbooks);

				logger.info(`Deleted playbook "${deletedName}" from session ${sessionId}`, LOG_CONTEXT);
				return {};
			});
		})
	);

	// Delete all playbooks for a session (used when session is deleted)
	ipcMain.handle(
		'playbooks:deleteAll',
		createIpcHandler(handlerOpts('deleteAll'), async (sessionId: string) => {
			return withPlaybookSessionLock(app.getPath('userData'), sessionId, async () => {
				const filePath = getPlaybooksFilePath(app, sessionId);
				try {
					await fs.unlink(filePath);
					logger.info(`Deleted all playbooks for session ${sessionId}`, LOG_CONTEXT);
				} catch (error) {
					// File doesn't exist, that's fine
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
						throw error;
					}
				}
				return {};
			});
		})
	);

	// Export a playbook as a ZIP file
	ipcMain.handle(
		'playbooks:export',
		createIpcHandler(
			handlerOpts('export'),
			async (sessionId: string, playbookId: string, autoRunFolderPath: string) => {
				const playbooks = await readPlaybooks(app, sessionId);
				const playbook = playbooks.find((p: any) => p.id === playbookId);

				if (!playbook) {
					throw new Error('Playbook not found');
				}

				const mainWindow = getMainWindow();
				if (!mainWindow) {
					throw new Error('No main window available');
				}

				// Show save dialog
				const result = await dialog.showSaveDialog(mainWindow, {
					title: 'Export Playbook',
					defaultPath: `${playbook.name.replace(/[^a-zA-Z0-9-_]/g, '_')}.maestro-playbook.zip`,
					filters: [
						{ name: 'Maestro Playbook', extensions: ['maestro-playbook.zip'] },
						{ name: 'All Files', extensions: ['*'] },
					],
				});

				if (result.canceled || !result.filePath) {
					throw new Error('Export cancelled');
				}

				const zipPath = result.filePath;

				// Create ZIP archive
				const { default: archiver } = await import('archiver');
				const output = createWriteStream(zipPath);
				const archive = archiver('zip', { zlib: { level: 9 } });

				// Wait for archive to finish
				const archivePromise = new Promise<void>((resolve, reject) => {
					output.on('close', () => resolve());
					archive.on('error', (err) => reject(err));
				});

				archive.pipe(output);

				// Create manifest JSON (playbook settings without the id - will be regenerated on import)
				const manifest = {
					version: 1,
					name: playbook.name,
					documents: playbook.documents,
					loopEnabled: playbook.loopEnabled,
					maxLoops: playbook.maxLoops,
					prompt: playbook.prompt,
					taskSelectionMode: playbook.taskSelectionMode,
					worktreeSettings: playbook.worktreeSettings,
					exportedAt: Date.now(),
				};

				// Add manifest to archive
				archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });

				// Add each document markdown file
				for (const doc of playbook.documents) {
					let docPath: string;
					try {
						docPath = resolvePlaybookDocumentPathLexical(autoRunFolderPath, `${doc.filename}.md`);
					} catch {
						logger.warn(
							`Rejected unsafe document path ${doc.filename}.md during export`,
							LOG_CONTEXT
						);
						continue;
					}
					try {
						const content = await fs.readFile(docPath, 'utf-8');
						archive.append(content, { name: `documents/${doc.filename}.md` });
					} catch {
						// Document file doesn't exist, skip it but log warning
						logger.warn(`Document ${doc.filename}.md not found during export`, LOG_CONTEXT);
					}
				}

				// Add assets/ folder if it exists
				// Assets are stored in a subfolder relative to the first document's directory
				if (playbook.documents.length > 0) {
					const firstDocFilename = playbook.documents[0].filename;
					const docDir = path.dirname(firstDocFilename);
					const assetsDir = path.join(autoRunFolderPath, docDir, 'assets');

					try {
						const assetFiles = await fs.readdir(assetsDir);
						for (const assetFile of assetFiles) {
							const assetPath = path.join(assetsDir, assetFile);
							const stat = await fs.stat(assetPath);
							if (stat.isFile()) {
								const content = await fs.readFile(assetPath);
								archive.append(content, { name: `assets/${assetFile}` });
								logger.debug(`Added asset to export: ${assetFile}`, LOG_CONTEXT);
							}
						}
					} catch {
						// assets/ folder doesn't exist, that's fine
						logger.debug('No assets/ folder found during export', LOG_CONTEXT);
					}
				}

				// Finalize archive
				await archive.finalize();
				await archivePromise;

				logger.info(`Exported playbook "${playbook.name}" to ${zipPath}`, LOG_CONTEXT);
				return { filePath: zipPath };
			}
		)
	);

	// Import a playbook from a ZIP file
	ipcMain.handle(
		'playbooks:import',
		createIpcHandler(
			handlerOpts('import'),
			async (sessionId: string, autoRunFolderPath: string) => {
				// Validate sessionId before touching dialogs or extracting archive files.
				getPlaybooksFilePath(app, sessionId);

				const mainWindow = getMainWindow();
				if (!mainWindow) {
					throw new Error('No main window available');
				}

				// Show open dialog
				const result = await dialog.showOpenDialog(mainWindow, {
					title: 'Import Playbook',
					filters: [
						{ name: 'Maestro Playbook', extensions: ['maestro-playbook.zip', 'zip'] },
						{ name: 'All Files', extensions: ['*'] },
					],
					properties: ['openFile'],
				});

				if (result.canceled || result.filePaths.length === 0) {
					throw new Error('Import cancelled');
				}

				const zipPath = result.filePaths[0];

				const zip = readZipArchive(zipPath);
				const zipEntries = zip.getEntries();

				// Find and parse manifest
				const manifestEntry = zipEntries.find((e) => e.entryName === 'manifest.json');
				if (!manifestEntry) {
					throw new Error('Invalid playbook file: missing manifest.json');
				}

				const manifest = JSON.parse(manifestEntry.getData().toString('utf-8'));

				// Validate manifest
				if (!manifest.name || !Array.isArray(manifest.documents)) {
					throw new Error('Invalid playbook manifest');
				}

				// Resolve canonical Auto Run root once for symlink and real-path containment checks
				const realAutoRunRoot = await resolveRealAutoRunRoot(autoRunFolderPath);

				// Validate and stage all document files before creating any directories or writing files
				const documentsToWrite: Array<{
					relativeDocPath: string;
					destPath: string;
					content: string;
				}> = [];
				for (const entry of zipEntries) {
					if (entry.isDirectory) continue;
					const hasDocumentsPrefix =
						entry.entryName.startsWith('documents/') || entry.entryName.startsWith('documents\\');
					if (!hasDocumentsPrefix || !entry.entryName.endsWith('.md')) continue;

					const rawRelativePath = entry.entryName.slice('documents/'.length);
					const normalizedRelativePath = normalizeRootRelativePath(rawRelativePath);
					if (
						!rawRelativePath ||
						rawRelativePath.split(/[/\\]/).includes('..') ||
						!normalizedRelativePath ||
						!isPathInsideRoot(rawRelativePath) ||
						hasGitMetadataSegment(rawRelativePath) ||
						hasGitMetadataSegment(normalizedRelativePath) ||
						!normalizedRelativePath.endsWith('.md')
					) {
						throw new Error(`Invalid playbook document path in archive: ${entry.entryName}`);
					}

					const destPath = resolvePlaybookDocumentPathLexical(
						autoRunFolderPath,
						normalizedRelativePath
					);
					const relativeSegments = normalizedRelativePath.split('/').filter(Boolean);
					await assertNoSymlinkEscapeUnderRoot(
						autoRunFolderPath,
						relativeSegments,
						realAutoRunRoot,
						entry.entryName
					);
					documentsToWrite.push({
						relativeDocPath: normalizedRelativePath,
						destPath,
						content: entry.getData().toString('utf-8'),
					});
				}

				// Validate and stage asset files before creating any directories or writing files
				const assetsToWrite: Array<{
					entryName: string;
					filename: string;
					assetsDir: string;
					destPath: string;
					data: Buffer;
				}> = [];
				for (const entry of zipEntries) {
					if (entry.entryName.startsWith('assets/') && !entry.isDirectory) {
						const filename = path.basename(entry.entryName);
						if (!filename || filename === '.' || filename === '..') {
							throw new Error(`Invalid playbook asset path in archive: ${entry.entryName}`);
						}
						await assertNoSymlinkEscapeUnderRoot(
							autoRunFolderPath,
							['assets', filename],
							realAutoRunRoot,
							entry.entryName
						);
						const assetsDir = path.join(autoRunFolderPath, 'assets');
						const destPath = path.join(assetsDir, filename);
						assetsToWrite.push({
							entryName: entry.entryName,
							filename,
							assetsDir,
							destPath,
							data: entry.getData(),
						});
					}
				}

				// Reject any destination collision across documents and assets before creating directories
				// or writing any files (e.g. `documents/assets/intro.md` vs `assets/intro.md`).
				const stagedDestinations = new Map<string, string>();
				for (const doc of documentsToWrite) {
					const destKey = foldPathCase(path.resolve(doc.destPath));
					const prior = stagedDestinations.get(destKey);
					if (prior) {
						throw new Error(
							`Playbook archive destination collision between "${prior}" and "documents/${doc.relativeDocPath}"`
						);
					}
					stagedDestinations.set(destKey, `documents/${doc.relativeDocPath}`);
				}
				for (const asset of assetsToWrite) {
					const destKey = foldPathCase(path.resolve(asset.destPath));
					const prior = stagedDestinations.get(destKey);
					if (prior) {
						throw new Error(
							`Playbook archive destination collision between "${prior}" and "${asset.entryName}"`
						);
					}
					stagedDestinations.set(destKey, asset.entryName);
				}

				const importedDocs: string[] = [];
				for (const doc of documentsToWrite) {
					// Ensure parent directory inside autorun folder exists (creates autorunFolderPath for flat docs)
					await fs.mkdir(path.dirname(doc.destPath), { recursive: true });

					// Write document file
					await fs.writeFile(doc.destPath, doc.content, 'utf-8');
					importedDocs.push(doc.relativeDocPath.slice(0, -3));
				}

				// Extract asset files to assets/ subfolder
				const importedAssets: string[] = [];
				for (const asset of assetsToWrite) {
					// Ensure assets folder exists
					await fs.mkdir(asset.assetsDir, { recursive: true });

					// Write asset file (binary-safe)
					await fs.writeFile(asset.destPath, asset.data);
					importedAssets.push(asset.filename);
					logger.debug(`Imported asset: ${asset.filename}`, LOG_CONTEXT);
				}

				// Create new playbook entry under the per-session metadata lock.
				const newPlaybook = await withPlaybookSessionLock(
					app.getPath('userData'),
					sessionId,
					async () => {
						const playbooks = await readPlaybooks(app, sessionId);
						const now = Date.now();

						const created = {
							id: crypto.randomUUID(),
							name: manifest.name,
							createdAt: now,
							updatedAt: now,
							documents: manifest.documents,
							loopEnabled: manifest.loopEnabled ?? false,
							maxLoops: manifest.maxLoops,
							prompt: manifest.prompt || '',
							taskSelectionMode: manifest.taskSelectionMode,
							worktreeSettings: manifest.worktreeSettings,
						};

						// Add to list and save
						playbooks.push(created);
						await writePlaybooks(app, sessionId, playbooks);
						return created;
					}
				);

				logger.info(
					`Imported playbook "${manifest.name}" with ${importedDocs.length} documents and ${importedAssets.length} assets`,
					LOG_CONTEXT
				);
				return { playbook: newPlaybook, importedDocs, importedAssets };
			}
		)
	);

	logger.debug(`${LOG_CONTEXT} Playbooks IPC handlers registered`);
}
