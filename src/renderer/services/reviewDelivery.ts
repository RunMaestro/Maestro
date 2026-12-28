/**
 * reviewDelivery - the two ways a finished review reaches its agent, shared by
 * the Git Diff review (`diffReview.ts`) and the File Preview review
 * (`fileReview.ts`).
 *
 * Both self-source from the stores, so a view needs no callbacks threaded
 * through its host:
 *
 * - `sendReviewPrompt` QUEUES the review into the agent's AI tab through
 *   `enqueuePromptForTab`, the path the CLI's `dispatch --queue` and a snooze's
 *   wake prompt use. An idle agent runs it on the queue's next drain and a busy
 *   one when its turn ends, so a review never interrupts work in progress.
 * - `editReviewPromptInComposer` appends the review to that tab's draft
 *   through `insertIntoAgentComposer`, for a user who wants to reword it or add
 *   a note before it goes.
 *
 * From a view both land the user on the tab the review went to: sending a
 * review is asking to watch the agent act on it. A CLI caller passing
 * `--background` gets the same delivery with nothing moved.
 *
 * Either one can name the AI tab the review goes to (`targetTab`): one of the
 * agent's tabs, or `NEW_AI_TAB` for a tab opened for it. Left out, it goes
 * to the tab the agent's composer is on.
 */

import type { Session } from '../types';
import type { ReviewCommentBase } from '../stores/reviewCommentStore';
import { getSessionById } from '../stores/sessionStore';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { notifyToast } from '../stores/notificationStore';
import { enqueuePromptForTab } from './queuedPrompt';
import { insertIntoAgentComposer, resolveComposerTarget } from './quoteIntoComposer';
import { jumpToAgent } from './agentNavigation';
import { openAiTabForDelivery } from './newAiTab';
import { NEW_AI_TAB } from '../../shared/aiTabTarget';
import type {
	DiffReviewCommandRequest,
	DiffReviewCommandResult,
	DiffReviewCommentSummary,
} from '../../shared/diffReviewCommands';

/**
 * Whether an agent can receive a review. Terminal-only agents have no
 * conversation to send it to.
 */
export function canReceiveReview(session: Pick<Session, 'toolType'> | null | undefined): boolean {
	return !!session && session.toolType !== 'terminal';
}

/** How a review is handed over, and whether the user is taken to it. */
export interface ReviewDeliveryOptions {
	/** Write it and move nothing: no agent or tab switch, no flash. */
	background?: boolean;
	/**
	 * An AI tab id, or {@link NEW_AI_TAB}. Default: the agent's composer
	 * target. A named tab that is gone or hidden is a miss, never a reason to
	 * deliver somewhere else.
	 */
	targetTab?: string;
	/** The person sends it. A script sending their comments says nothing in their name. */
	byPerson?: boolean;
}

/**
 * The AI tab id a review goes to, or null when there is none. A new tab is
 * opened without moving the view: the delivery itself shows it.
 */
async function resolveReviewTab(session: Session, targetTab?: string): Promise<string | null> {
	if (targetTab === NEW_AI_TAB) return openAiTabForDelivery(session.id);
	return resolveComposerTarget(session, targetTab)?.tabId ?? null;
}

/** Why {@link resolveReviewTab} found no tab, ending with what became of the comments. */
function missingReviewTabMessage(session: Session, targetTab?: string): string {
	if (targetTab === NEW_AI_TAB) {
		return `Could not open a new tab on ${session.name}. Your comments are kept.`;
	}
	return targetTab
		? `The tab chosen for this review is closed or hidden. Choose another tab. Your comments are kept.`
		: `${session.name} has no AI tab to receive the review. Your comments are kept.`;
}

/** Which of the two ways out a delivery takes. */
export type ReviewDeliveryMode = 'send' | 'compose';

/**
 * Queue `prompt` for one of the agent's AI tabs and bring that tab on screen (inside
 * its tiled group when it is a pane of one).
 *
 * @returns The tab's id, or null (and says why in a toast) when the agent or the
 * tab no longer exists, so the caller keeps the comments.
 */
export async function sendReviewPrompt(
	sessionId: string,
	prompt: string,
	options: ReviewDeliveryOptions = {},
	/** What a person typed of it. The rest is the paths and the code around it. */
	typed?: string
): Promise<string | null> {
	if (!prompt.trim()) return null;
	const session = getSessionById(sessionId);
	const tabId =
		session && canReceiveReview(session)
			? await resolveReviewTab(session, options.targetTab)
			: null;
	const item = tabId ? enqueuePromptForTab({ sessionId, tabId, text: prompt, typed }) : null;
	if (!session || !item) {
		notifyToast({
			color: 'red',
			title: 'Review Not Sent',
			message: session
				? missingReviewTabMessage(session, options.targetTab)
				: 'The agent this review was written for no longer exists. Your comments are kept.',
		});
		return null;
	}

	if (options.background) return item.tabId;
	jumpToAgent(sessionId, { tabId: item.tabId, stayInTiledGroup: true });
	notifyCenterFlash({
		message: `Review sent to ${session.name}`,
		// True of a new tab too: an agent runs one write turn at a time, across tabs.
		detail: session.state === 'busy' ? 'Queued behind the current turn' : undefined,
		color: 'green',
	});
	return item.tabId;
}

/**
 * Put `prompt` in the agent's composer for editing instead of sending it.
 *
 * @returns The tab's id, or null (and says why in a toast) when there is no AI
 * tab to put it in, so the caller keeps the comments.
 */
export async function editReviewPromptInComposer(
	sessionId: string,
	prompt: string,
	options: ReviewDeliveryOptions = {}
): Promise<string | null> {
	if (!prompt.trim()) return null;
	const session = getSessionById(sessionId);
	if (!session || !canReceiveReview(session)) {
		notifyToast({
			color: 'red',
			title: 'No Composer to Fill',
			message: 'The agent this review was written for cannot take it. Your comments are kept.',
		});
		return null;
	}
	const missingTabMessage = missingReviewTabMessage(session, options.targetTab);
	const tabId = await resolveReviewTab(session, options.targetTab);
	if (!tabId) {
		notifyToast({ color: 'red', title: 'No Composer to Fill', message: missingTabMessage });
		return null;
	}
	// The helper switches to the agent (keeping its tiled group) unless this is
	// a background delivery, which only writes the tab's draft.
	return insertIntoAgentComposer(sessionId, prompt, {
		format: 'block',
		reveal: !options.background,
		missingTabMessage,
		...(options.targetTab ? { tabId } : {}),
	});
}

/** Hand `prompt` over the way `mode` names. */
export function deliverReviewPrompt(
	mode: ReviewDeliveryMode,
	sessionId: string,
	prompt: string,
	options: ReviewDeliveryOptions = {},
	typed?: string
): Promise<string | null> {
	return mode === 'compose'
		? editReviewPromptInComposer(sessionId, prompt, options)
		: sendReviewPrompt(sessionId, prompt, options, typed);
}

export type ReviewDeliveryResult<C> =
	| { ok: true; delivered: C[]; outdated: C[]; prompt: string; tabId: string }
	| { ok: false; error: string; outdated: C[] };

/**
 * Deliver one review's pending comments: every comment that is current and has
 * text goes into one prompt, outdated ones stay behind (flagged, never sent),
 * and only what was actually delivered is forgotten (`forget`), so a failed
 * delivery keeps everything.
 */
export async function deliverPendingReview<C extends ReviewCommentBase>({
	sessionId,
	comments,
	outdatedIds,
	formatPrompt,
	forget,
	mode,
	background,
	targetTab,
	byPerson,
}: {
	sessionId: string;
	comments: readonly C[];
	outdatedIds: ReadonlySet<string>;
	formatPrompt: (current: C[]) => string;
	/** Drop the delivered comments from the store. */
	forget: (ids: string[]) => void;
	mode: ReviewDeliveryMode;
} & ReviewDeliveryOptions): Promise<ReviewDeliveryResult<C>> {
	const outdated = comments.filter((c) => outdatedIds.has(c.id));
	const current = comments.filter((c) => !outdatedIds.has(c.id) && c.body.trim());
	const prompt = formatPrompt(current);
	if (!prompt) {
		return {
			ok: false,
			outdated,
			error:
				outdated.length > 0
					? 'Every pending comment is outdated: its lines changed since it was written'
					: 'There are no comments to send',
		};
	}
	const typed = byPerson ? current.filter((c) => c.typed).map((c) => c.body.trim()) : [];
	const tabId = await deliverReviewPrompt(
		mode,
		sessionId,
		prompt,
		{ background, targetTab },
		typed.join('\n\n')
	);
	if (!tabId) {
		return {
			ok: false,
			outdated,
			error: !targetTab
				? 'The agent has no AI tab to receive the review'
				: targetTab === NEW_AI_TAB
					? 'Could not open a new tab for the review'
					: `The agent has no visible AI tab ${targetTab}`,
		};
	}
	forget(current.map((c) => c.id));
	return { ok: true, delivered: current, outdated, prompt, tabId };
}

export interface ReviewCommentStoreSlice<C> {
	commentsByKey: Record<string, C[] | undefined>;
	addComment: (key: string, comment: C) => void;
	updateComment: (key: string, commentId: string, body: string) => void;
	removeComment: (key: string, commentId: string) => void;
	clearComments: (key: string) => void;
}

export interface RemoteReviewCommandContext<C extends ReviewCommentBase, TSnapshot> {
	/** Store key for this target's pending comments. */
	key: string;
	/** Result target metadata (`{ cwd }` for diff review, `{ file }` for file review). */
	resultMeta: Pick<DiffReviewCommandResult, 'cwd' | 'file'>;
	/** Live accessor to the backing review comment store. */
	getStore: () => ReviewCommentStoreSlice<C>;
	/** Load the current snapshot (parsed git diff or file content), or report why it failed. */
	loadSnapshot: () => Promise<{ ok: true; snapshot: TSnapshot } | { ok: false; error: string }>;
	/** Build a comment anchored against `snapshot`, or return an error string. */
	createComment: (snapshot: TSnapshot) => { ok: true; comment: C } | { ok: false; error: string };
	/** Return IDs of comments whose anchored lines changed in `snapshot`. */
	findOutdated: (comments: readonly C[], snapshot: TSnapshot) => ReadonlySet<string>;
	/** Human-readable location string for outdated-on-edit error reporting. */
	formatLocation: (comment: C) => string;
	/** Project a comment into the wire summary shape. */
	summarize: (comment: C, outdated: boolean) => DiffReviewCommentSummary;
	/** Deliver pending comments against `snapshot`. */
	deliver: (
		snapshot: TSnapshot,
		mode: ReviewDeliveryMode,
		options: ReviewDeliveryOptions
	) => Promise<ReviewDeliveryResult<C>>;
}

/**
 * Shared remote CLI command dispatcher for both `maestro-cli diff-review` and
 * `maestro-cli file-review`. Validates the target agent and runs the six verbs
 * (`list`, `add`, `edit`, `remove`, `clear`, `send`) against the caller's review
 * store and snapshot loader.
 */
export async function runRemoteReviewCommand<C extends ReviewCommentBase, TSnapshot>(
	request: DiffReviewCommandRequest,
	resolveContext: (session: Session) => RemoteReviewCommandContext<C, TSnapshot>
): Promise<DiffReviewCommandResult> {
	const session = getSessionById(request.sessionId);
	if (!session) return { success: false, error: `Agent not found: ${request.sessionId}` };
	if (!canReceiveReview(session)) {
		return {
			success: false,
			error: `${session.name} is a terminal agent and cannot take a review`,
		};
	}

	const ctx = resolveContext(session);
	const getComments = () => ctx.getStore().commentsByKey[ctx.key] ?? [];
	const findPending = () => getComments().find((c) => c.id === request.commentId);

	switch (request.action) {
		case 'list': {
			const loaded = await ctx.loadSnapshot();
			if (!loaded.ok) return { success: false, error: loaded.error };
			const comments = getComments();
			const outdated = ctx.findOutdated(comments, loaded.snapshot);
			return {
				success: true,
				...ctx.resultMeta,
				comments: comments.map((c) => ctx.summarize(c, outdated.has(c.id))),
			};
		}

		case 'add': {
			const loaded = await ctx.loadSnapshot();
			if (!loaded.ok) return { success: false, error: loaded.error };
			const created = ctx.createComment(loaded.snapshot);
			if (!created.ok) return { success: false, error: created.error };
			ctx.getStore().addComment(ctx.key, created.comment);
			return {
				success: true,
				...ctx.resultMeta,
				comment: ctx.summarize(created.comment, false),
			};
		}

		case 'edit': {
			const missing = { success: false, error: `No pending comment ${request.commentId}` };
			if (!findPending()) return missing;
			const loaded = await ctx.loadSnapshot();
			if (!loaded.ok) return { success: false, error: loaded.error };
			// Read it again: the viewer may have sent or removed it while the snapshot loaded.
			const existing = findPending();
			if (!existing) return missing;
			if (ctx.findOutdated([existing], loaded.snapshot).size > 0) {
				return {
					success: false,
					error: `${ctx.formatLocation(existing)} is outdated (its lines changed); remove it and add a new comment`,
				};
			}
			ctx.getStore().updateComment(ctx.key, existing.id, request.body!);
			return {
				success: true,
				...ctx.resultMeta,
				comment: ctx.summarize({ ...existing, body: request.body! }, false),
			};
		}

		case 'remove': {
			const existing = findPending();
			if (!existing) return { success: false, error: `No pending comment ${request.commentId}` };
			ctx.getStore().removeComment(ctx.key, existing.id);
			return {
				success: true,
				...ctx.resultMeta,
				comment: ctx.summarize(existing, false),
			};
		}

		case 'clear': {
			const count = getComments().length;
			ctx.getStore().clearComments(ctx.key);
			return { success: true, ...ctx.resultMeta, cleared: count };
		}

		case 'send': {
			const loaded = await ctx.loadSnapshot();
			if (!loaded.ok) return { success: false, error: loaded.error };
			const result = await ctx.deliver(loaded.snapshot, request.compose ? 'compose' : 'send', {
				background: request.background,
				targetTab: request.targetTab,
			});
			const outdated = result.outdated.map((c) => ctx.summarize(c, true));
			if (!result.ok) return { success: false, error: result.error, outdated };
			return {
				success: true,
				...ctx.resultMeta,
				delivered: result.delivered.map((c) => ctx.summarize(c, false)),
				outdated,
				prompt: result.prompt,
				tabId: result.tabId,
			};
		}
	}
}
