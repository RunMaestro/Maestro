/**
 * Attachments IPC Handlers
 *
 * This module handles IPC calls for session attachment operations:
 * - save: Save an attachment for a session
 * - load: Load an attachment as base64 data URL
 * - delete: Delete an attachment
 * - list: List all attachments for a session
 * - getPath: Get the attachments directory path for a session
 *
 * Attachments are stored in userData/attachments/{sessionId}/{filename}
 *
 * Extracted from main/index.ts to improve code organization.
 */

import { ipcMain, App, BrowserWindow, dialog } from 'electron';
import path from 'path';
import fs from 'fs/promises';
import { isDeepStrictEqual } from 'node:util';

import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { mediaSubtype, parseBase64DataUrl } from '../../../shared/dataUrl';
import { parseStationAttachmentRequest } from '../../../shared/stationChatAttachments';
import {
	stationAttachmentTarget,
	uploadStationChatAttachments,
} from '../../utils/station-chat-attachments';
import { isBridgeInvokeEvent } from '../../web-server/handlers/bridgeHandlers';

/**
 * Dependencies required for attachments handlers
 */
export interface AttachmentsHandlerDependencies {
	app: App;
}

/**
 * Validate a session ID as one directory name and keep the resolved path
 * within the expected attachments base directory.
 */
function sanitizeSessionId(sessionId: string, baseDir: string): string {
	if (
		typeof sessionId !== 'string' ||
		!sessionId ||
		/[/\\:\0]/.test(sessionId) ||
		sessionId.includes('..')
	) {
		throw new Error(`Invalid session ID: ${sessionId}`);
	}
	const safe = path.basename(sessionId);
	if (!safe || safe === '.' || safe === '..') {
		throw new Error(`Invalid session ID: ${sessionId}`);
	}
	// Belt-and-suspenders: verify resolved path is inside the base directory
	const resolved = path.resolve(baseDir, safe);
	if (!resolved.startsWith(baseDir + path.sep) && resolved !== baseDir) {
		throw new Error(`Invalid session ID: path escapes attachments directory`);
	}
	return safe;
}

/**
 * Register all attachments-related IPC handlers.
 */
export function registerAttachmentsHandlers(deps: AttachmentsHandlerDependencies): void {
	const { app } = deps;

	ipcMain.handle('attachments:uploadToStation', async (event, raw: unknown) => {
		if (isBridgeInvokeEvent(event)) throw new Error('Station uploads require the desktop app.');
		const request = parseStationAttachmentRequest(raw);
		const target = stationAttachmentTarget(request.sessionId);
		if (request.placement) return uploadStationChatAttachments(request, request.placement, target);

		const owner = BrowserWindow.fromWebContents(event.sender);
		if (!owner) throw new Error('The conversation window is no longer available.');
		const canCopyToProject = target.projectRoot?.startsWith('/');
		const buttons = canCopyToProject
			? ['Cancel', 'Attach temporarily', 'Copy to project']
			: ['Cancel', 'Attach temporarily'];
		const { response } = await dialog.showMessageBox(owner, {
			type: 'question',
			message: `Send ${request.files.length === 1 ? 'this file' : `these ${request.files.length} files`} to ${target.agentName}?`,
			detail: canCopyToProject
				? `Attach temporarily puts a copy in the station’s temporary directory. Copy to project saves it in ${target.projectRoot}.`
				: 'Attach temporarily puts a copy in the station’s temporary directory.',
			buttons,
			cancelId: 0,
			defaultId: 1,
			noLink: true,
		});
		if (response !== 1 && response !== 2) return { paths: [], errors: [] };
		const current = stationAttachmentTarget(request.sessionId);
		if (
			!isDeepStrictEqual(current.remote, target.remote) ||
			current.projectRoot !== target.projectRoot
		) {
			throw new Error('The station or project folder changed. Drop the files again.');
		}
		return uploadStationChatAttachments(request, response === 1 ? 'temporary' : 'project', current);
	});

	// Save an attachment for a session
	ipcMain.handle(
		'attachments:save',
		async (_event, sessionId: string, base64Data: string, filename: string) => {
			try {
				if (
					typeof filename !== 'string' ||
					!filename ||
					/[/\\:\0]/.test(filename) ||
					filename === '.' ||
					filename === '..'
				) {
					throw new Error('Attachment filename must be a single file name');
				}
				const userDataPath = app.getPath('userData');
				const attachmentsBase = path.join(userDataPath, 'attachments');
				const safeSessionId = sanitizeSessionId(sessionId, attachmentsBase);
				const attachmentsDir = path.join(attachmentsBase, safeSessionId);

				// Ensure the attachments directory exists
				await fs.mkdir(attachmentsDir, { recursive: true });

				// Extract the base64 content (remove data:image/...;base64, prefix if present)
				const parsed = parseBase64DataUrl(base64Data);
				const subtype = parsed ? mediaSubtype(parsed.mediaType) : null;
				const extension = subtype && /^[a-zA-Z]+$/.test(subtype) ? subtype : null;
				let buffer: Buffer;
				let finalFilename = filename;

				if (parsed && extension) {
					buffer = Buffer.from(parsed.base64, 'base64');
					// Update filename with correct extension if not already present
					if (!filename.includes('.')) {
						finalFilename = `${filename}.${extension}`;
					}
				} else {
					// Assume raw base64
					buffer = Buffer.from(base64Data, 'base64');
				}

				// Keep uploaded bytes in this session, including when a host symlink exists.
				const root = await fs.realpath(attachmentsBase);
				const directory = await fs.realpath(attachmentsDir);
				const relative = path.relative(root, directory);
				if (
					relative.startsWith('..' + path.sep) ||
					relative === '..' ||
					path.isAbsolute(relative)
				) {
					throw new Error('Attachment directory escapes the attachment store');
				}

				const filePath = path.join(attachmentsDir, finalFilename);
				const existing = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
					if (error.code === 'ENOENT') return null;
					throw error;
				});
				if (existing?.isSymbolicLink()) throw new Error('Cannot overwrite an attachment symlink');
				await fs.writeFile(filePath, buffer);

				logger.info(`Saved attachment: ${filePath}`, 'Attachments', {
					sessionId,
					filename: finalFilename,
					size: buffer.length,
				});
				return { success: true, path: filePath, filename: finalFilename };
			} catch (error) {
				void captureException(error);
				logger.error('Error saving attachment', 'Attachments', error);
				return { success: false, error: String(error) };
			}
		}
	);

	// Load an attachment as base64 data URL
	ipcMain.handle('attachments:load', async (_event, sessionId: string, filename: string) => {
		try {
			const userDataPath = app.getPath('userData');
			const attachmentsBase = path.join(userDataPath, 'attachments');
			const safeSessionId = sanitizeSessionId(sessionId, attachmentsBase);
			// Sanitize filename to prevent path traversal attacks
			const safeFilename = path.basename(filename);
			const filePath = path.join(attachmentsBase, safeSessionId, safeFilename);

			const buffer = await fs.readFile(filePath);
			const base64 = buffer.toString('base64');

			// Determine MIME type from extension
			const ext = path.extname(filename).toLowerCase().slice(1);
			const mimeTypes: Record<string, string> = {
				png: 'image/png',
				jpg: 'image/jpeg',
				jpeg: 'image/jpeg',
				gif: 'image/gif',
				webp: 'image/webp',
				svg: 'image/svg+xml',
			};
			const mimeType = mimeTypes[ext] || 'image/png';

			logger.debug(`Loaded attachment: ${filePath}`, 'Attachments', {
				sessionId,
				filename,
				size: buffer.length,
			});
			return { success: true, dataUrl: `data:${mimeType};base64,${base64}` };
		} catch (error) {
			void captureException(error);
			logger.error('Error loading attachment', 'Attachments', error);
			return { success: false, error: String(error) };
		}
	});

	// Delete an attachment
	ipcMain.handle('attachments:delete', async (_event, sessionId: string, filename: string) => {
		try {
			const userDataPath = app.getPath('userData');
			const attachmentsBase = path.join(userDataPath, 'attachments');
			const safeSessionId = sanitizeSessionId(sessionId, attachmentsBase);
			// Sanitize filename to prevent path traversal attacks
			const safeFilename = path.basename(filename);
			const filePath = path.join(attachmentsBase, safeSessionId, safeFilename);

			await fs.unlink(filePath);
			logger.info(`Deleted attachment: ${filePath}`, 'Attachments', { sessionId, filename });
			return { success: true };
		} catch (error) {
			void captureException(error);
			logger.error('Error deleting attachment', 'Attachments', error);
			return { success: false, error: String(error) };
		}
	});

	// List all attachments for a session
	ipcMain.handle('attachments:list', async (_event, sessionId: string) => {
		try {
			const userDataPath = app.getPath('userData');
			const attachmentsBase = path.join(userDataPath, 'attachments');
			const safeSessionId = sanitizeSessionId(sessionId, attachmentsBase);
			const attachmentsDir = path.join(attachmentsBase, safeSessionId);

			try {
				const files = await fs.readdir(attachmentsDir);
				const imageFiles = files.filter((f) => /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(f));
				logger.debug(`Listed attachments for session: ${sessionId}`, 'Attachments', {
					count: imageFiles.length,
				});
				return { success: true, files: imageFiles };
			} catch (err: any) {
				if (err.code === 'ENOENT') {
					// Directory doesn't exist yet - no attachments
					return { success: true, files: [] };
				}
				throw err;
			}
		} catch (error) {
			void captureException(error);
			logger.error('Error listing attachments', 'Attachments', error);
			return { success: false, error: String(error), files: [] };
		}
	});

	// Get the attachments directory path for a session
	ipcMain.handle('attachments:getPath', async (_event, sessionId: string) => {
		const userDataPath = app.getPath('userData');
		const attachmentsBase = path.join(userDataPath, 'attachments');
		const safeSessionId = sanitizeSessionId(sessionId, attachmentsBase);
		const attachmentsDir = path.join(attachmentsBase, safeSessionId);
		return { success: true, path: attachmentsDir };
	});
}
