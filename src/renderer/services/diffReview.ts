/**
 * diffReview - hand a review left in the Git Diff viewer to the agent the diff
 * was taken for (issue #1475), and the CLI half of the same thing
 * (`maestro-cli diff-review`).
 *
 * `deliverDiffReview` is the one place a review leaves the store: it drops the
 * comments the current diff has outdated, formats the rest, hands them to one
 * of the two ways out in `reviewDelivery.ts` (queue it, or put it in the
 * composer), and forgets only what was delivered. The viewer's buttons and the
 * CLI's `send` both go through it.
 */

import type { Session } from '../types';
import { getSessionById } from '../stores/sessionStore';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { diffReviewKey, useDiffReviewStore } from '../stores/diffReviewStore';
import {
	deliverPendingReview,
	runRemoteReviewCommand,
	type ReviewDeliveryMode,
	type ReviewDeliveryResult,
} from './reviewDelivery';
import { gitService } from './git';
import { resolveGitCwd, resolveGitSshRemoteId } from '../hooks/git/useGitAgentActions';
import { parseGitDiff, type ParsedFileDiff } from '../utils/gitDiffParser';
import { generateId } from '../utils/ids';
import { NEW_AI_TAB } from '../../shared/aiTabTarget';
import { isSameDirectory } from '../../shared/sameDirectory';
import {
	anchorForLines,
	findOutdatedComments,
	formatCommentLocation,
	formatDiffReviewPrompt,
	type DiffComment,
} from '../utils/diffReviewComments';
import type {
	DiffReviewCommandRequest,
	DiffReviewCommandResult,
	DiffReviewCommentSummary,
} from '../../shared/diffReviewCommands';

/** Which of the two ways out a delivery takes. */
export type DiffReviewDeliveryMode = ReviewDeliveryMode;

export type DiffReviewDeliveryResult = ReviewDeliveryResult<DiffComment>;

/**
 * Deliver one repository's pending review against the diff as it is now.
 *
 * Comments the diff has outdated are left in the store, flagged in the tray,
 * and never sent. Only the comments actually delivered are removed, so a
 * failed delivery keeps everything.
 */
export function deliverDiffReview({
	sessionId,
	key,
	cwd,
	files,
	mode,
	background,
	targetTab = NEW_AI_TAB,
	byPerson,
}: {
	sessionId: string;
	key: string;
	/** The directory the diff was taken in. */
	cwd: string;
	files: readonly ParsedFileDiff[];
	mode: DiffReviewDeliveryMode;
	background?: boolean;
	/** The AI tab that takes the review. Default: a new one. */
	targetTab?: string;
	/** The person sends it from the viewer (`ReviewDeliveryOptions`). */
	byPerson?: boolean;
}): Promise<DiffReviewDeliveryResult> {
	const comments = useDiffReviewStore.getState().commentsByKey[key] ?? [];
	// The diff is taken where the agent's git view points (its terminal's cwd in
	// terminal mode); the agent itself runs in its own cwd. Name the repo when
	// those differ, so relative paths cannot land in the wrong one.
	const agentCwd = getSessionById(sessionId)?.cwd;
	const repoDir = agentCwd !== undefined && !isSameDirectory(cwd, agentCwd) ? cwd : undefined;
	return deliverPendingReview({
		sessionId,
		comments,
		outdatedIds: findOutdatedComments(comments, files),
		formatPrompt: (current) => formatDiffReviewPrompt(current, { repoDir }),
		forget: (ids) => useDiffReviewStore.getState().removeComments(key, ids),
		mode,
		background,
		targetTab,
		byPerson,
	});
}

// ============================================================================
// CLI: `maestro-cli diff-review`
// ============================================================================

/**
 * The repository an agent's review is kept under: the same cwd and SSH remote
 * the Git Diff viewer is opened with (`useGitAgentActions.viewDiff`).
 */
function resolveReviewRepo(session: Session): { cwd: string; key: string; sshRemoteId?: string } {
	const cwd = resolveGitCwd(session);
	const sshRemoteId = resolveGitSshRemoteId(session);
	const threadId = selectStudioEnabled(useSettingsStore.getState()) ? session.id : undefined;
	return { cwd, sshRemoteId, key: diffReviewKey(cwd, sshRemoteId, threadId) };
}

function summarize(comment: DiffComment, outdated: boolean): DiffReviewCommentSummary {
	return {
		id: comment.id,
		path: comment.path,
		side: comment.side,
		startLine: comment.startLine,
		endLine: comment.endLine,
		location: formatCommentLocation(comment),
		body: comment.body,
		outdated,
	};
}

/**
 * Answer one `diff-review` verb. Every verb reads and writes the same store the
 * viewer draws, so a comment added here appears in an open viewer, and `send`
 * is the viewer's own `deliverDiffReview`.
 */
export async function runRemoteDiffReviewCommand(
	request: DiffReviewCommandRequest
): Promise<DiffReviewCommandResult> {
	return runRemoteReviewCommand<DiffComment, ParsedFileDiff[]>(request, (session) => {
		const repo = resolveReviewRepo(session);
		return {
			key: repo.key,
			resultMeta: { cwd: repo.cwd },
			getStore: () => useDiffReviewStore.getState(),
			loadSnapshot: async () => {
				const studio =
					selectStudioEnabled(useSettingsStore.getState()) &&
					typeof gitService.getReviewDiff === 'function';
				const { diff } = studio
					? await gitService.getReviewDiff(repo.cwd, repo.sshRemoteId)
					: await gitService.getDiff(repo.cwd, undefined, repo.sshRemoteId);
				// Read the paths the way the viewer that draws this diff does, or a
				// quoted name (`é.ts`) is not found and its comments read as outdated.
				return { ok: true, snapshot: parseGitDiff(diff, studio) };
			},
			createComment: (files) => {
				const resolved = anchorForLines(
					files,
					request.path!,
					request.side ?? 'new',
					request.startLine!,
					request.endLine ?? request.startLine!
				);
				if (!resolved.ok) return { ok: false, error: resolved.error };
				return {
					ok: true,
					comment: { ...resolved.anchor, id: generateId(), body: request.body! },
				};
			},
			findOutdated: findOutdatedComments,
			formatLocation: formatCommentLocation,
			summarize,
			deliver: (files, mode, { background, targetTab }) =>
				deliverDiffReview({
					sessionId: session.id,
					key: repo.key,
					cwd: repo.cwd,
					files,
					mode,
					background,
					targetTab,
				}),
		};
	});
}
