/**
 * fileReview - hand the line comments left in the File Preview to the agent
 * whose file tab they were written in, and the CLI half of the same thing
 * (`maestro-cli file-review`).
 *
 * `deliverFileReview` is the one place a file review leaves the store, the
 * twin of `deliverDiffReview`: it drops the comments the file has outdated,
 * formats the rest, hands them to one of the two ways out in
 * `reviewDelivery.ts` (queue it, or put it in the composer), and forgets only
 * what was delivered. The File Preview's tray and the CLI's `send` both go
 * through it.
 */

import type { Session } from '../types';
import { fileReviewKey, useFileReviewStore } from '../stores/fileReviewStore';
import {
	deliverPendingReview,
	runRemoteReviewCommand,
	type ReviewDeliveryMode,
	type ReviewDeliveryOptions,
	type ReviewDeliveryResult,
} from './reviewDelivery';
import { resolveGitSshRemoteId } from '../hooks/git/useGitAgentActions';
import { generateId } from '../utils/ids';
import { toRelativePath } from '../utils/fileLinks/matcher';
import { NEW_AI_TAB } from '../../shared/aiTabTarget';
import { getBasename, isAbsolutePath, joinPath } from '../../shared/formatters';
import { getLanguageFromFilename } from '../components/FilePreview/filePreviewUtils';
import {
	anchorForFileLines,
	findOutdatedFileComments,
	formatFileCommentLocation,
	formatFileReviewPrompt,
	type FileComment,
} from '../utils/fileReviewComments';
import type {
	DiffReviewCommandRequest,
	DiffReviewCommandResult,
	DiffReviewCommentSummary,
} from '../../shared/diffReviewCommands';

/**
 * The path an agent is told for `filePath`: relative to its working directory
 * when the file sits under it, else absolute.
 */
export function fileReviewPath(filePath: string, agentCwd: string | undefined): string {
	return toRelativePath(filePath, agentCwd) ?? filePath;
}

/**
 * Deliver one file's pending review against `content`, the file as the
 * reviewer sees it now. It goes to a new AI tab unless `targetTab` names one:
 * a file is often reviewed for work of its own, not for the conversation that
 * happens to be open.
 */
export function deliverFileReview({
	sessionId,
	key,
	content,
	mode,
	background,
	targetTab = NEW_AI_TAB,
	byPerson,
}: {
	sessionId: string;
	key: string;
	content: string;
	mode: ReviewDeliveryMode;
} & ReviewDeliveryOptions): Promise<ReviewDeliveryResult<FileComment>> {
	const comments = useFileReviewStore.getState().commentsByKey[key] ?? [];
	return deliverPendingReview({
		sessionId,
		comments,
		outdatedIds: findOutdatedFileComments(comments, content),
		formatPrompt: formatFileReviewPrompt,
		forget: (ids) => useFileReviewStore.getState().removeComments(key, ids),
		mode,
		background,
		targetTab,
		byPerson,
	});
}

// ============================================================================
// CLI: `maestro-cli file-review`
// ============================================================================

/** The file a CLI request names, and the review it is kept under. */
function resolveReviewFile(
	session: Session,
	file: string
): { filePath: string; key: string; sshRemoteId?: string } {
	const sshRemoteId = resolveGitSshRemoteId(session);
	const filePath = isAbsolutePath(file) ? file : joinPath(session.cwd, file);
	return { filePath, sshRemoteId, key: fileReviewKey(session.id, filePath, sshRemoteId) };
}

function summarize(comment: FileComment, outdated: boolean): DiffReviewCommentSummary {
	return {
		id: comment.id,
		path: comment.path,
		side: 'new',
		startLine: comment.startLine,
		endLine: comment.endLine,
		location: formatFileCommentLocation(comment),
		body: comment.body,
		outdated,
	};
}

/**
 * Answer one `file-review` verb. Every verb reads and writes the same store the
 * File Preview draws, so a comment added here appears on an open file tab, and
 * `send` is the tray's own `deliverFileReview`. Lines are checked against the
 * file as it is on disk.
 */
export async function runRemoteFileReviewCommand(
	request: DiffReviewCommandRequest & { file: string }
): Promise<DiffReviewCommandResult> {
	return runRemoteReviewCommand<FileComment, string>(request, (session) => {
		const { filePath, key, sshRemoteId } = resolveReviewFile(session, request.file);
		return {
			key,
			resultMeta: { file: filePath },
			getStore: () => useFileReviewStore.getState(),
			loadSnapshot: async () => {
				const content = await window.maestro.fs.readFile(filePath, sshRemoteId);
				if (content === null) return { ok: false, error: `Could not read ${filePath}` };
				return { ok: true, snapshot: content };
			},
			createComment: (content) => {
				const anchor = anchorForFileLines({
					content,
					path: fileReviewPath(filePath, session.cwd),
					startLine: request.startLine!,
					endLine: request.endLine ?? request.startLine!,
					language: getLanguageFromFilename(getBasename(filePath)),
				});
				if (!anchor) {
					const lineCount = content.split(/\r?\n/).length;
					return {
						ok: false,
						error: `${filePath} has ${lineCount} line${lineCount === 1 ? '' : 's'}; line ${request.endLine ?? request.startLine} is past its end`,
					};
				}
				return { ok: true, comment: { ...anchor, id: generateId(), body: request.body! } };
			},
			findOutdated: findOutdatedFileComments,
			formatLocation: formatFileCommentLocation,
			summarize,
			deliver: (content, mode, options) =>
				deliverFileReview({ sessionId: session.id, key, content, mode, ...options }),
		};
	});
}
