/**
 * Every agent modal there is: what is open, who is waiting on it, and how it
 * ended.
 *
 * Main owns the records so a modal shows in the window (or browser client)
 * that has the agent, the first answer wins everywhere at once, and a CLI can
 * wait on an answer or read it later. Nothing is written to disk: a modal lives
 * as long as the app does, and a settled one is kept for a day so the user can
 * bring it back.
 *
 * `maestro-cli modal` (the `agent_modal_command` WebSocket message) and the
 * renderer (`agentModals:*` IPC) both call this one controller.
 */

import {
	AGENT_MODALS_CHANGED_CHANNEL,
	agentModalAsks,
	formatAgentModalAnswer,
	type AgentModalCommandRequest,
	type AgentModalContent,
	type AgentModalRecord,
	type AgentModalRespondResult,
	type AgentModalResponse,
	type AgentModalSummary,
} from '../../shared/agentModal';

const MAX_OPEN_MODALS = 20;
const MAX_SETTLED_MODALS = 50;
const SETTLED_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long an answer waits for the CLI that was just waiting on it. `modal open
 * --wait` asks in slices, so there is a short gap between two requests, and a
 * shell that was killed leaves a request nobody reads. Past this, the answer
 * goes to the agent's tab as a message instead.
 */
const COLLECT_GRACE_MS = 2500;
/** A wait older than this is not a CLI between two slices. */
const RECENT_WAIT_MS = 5000;

interface Waiter {
	/** False once the CLI's connection is gone, so an answer is never handed to nobody. */
	isAlive: () => boolean;
	resolve: (modal: AgentModalRecord) => void;
}

/** How a modal ended. */
type Outcome = Pick<AgentModalRecord, 'status' | 'action' | 'values'>;

interface Entry {
	modal: AgentModalRecord;
	/**
	 * An HTML modal's page. The served copy is released when the modal ends,
	 * because every HTML surface shares one small pool, so this is what brings
	 * the page back.
	 */
	html?: string;
	/** How it had ended before it was reopened. Leaving it again restores this, unless it changed. */
	previous?: Outcome;
	waiters: Set<Waiter>;
	lastWaitAt: number;
	/** A CLI has read the outcome. */
	collected: boolean;
}

export interface AgentModalDeps {
	broadcast: (channel: string, modals: AgentModalRecord[]) => void;
	/** The agent's display name, or undefined for an id that names none. */
	agentName: (agentId: string) => string | undefined;
	/** Register an HTML modal's page and return its document revision. */
	setDocument: (id: string, html: string) => number;
	releaseDocument: (id: string) => void;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

export type OpenRequest = Extract<AgentModalCommandRequest, { action: 'open' }>;

export interface AgentModalController {
	/** Every open modal, oldest first. */
	list(): AgentModalRecord[];
	/** The settled ones that can still be reopened, newest first. */
	recent(): AgentModalSummary[];
	/** One modal, open or recently settled. */
	get(id: string): AgentModalRecord | undefined;
	/** Open a modal, or replace the caller's own open one with the same id. Throws a sentence. */
	open(request: OpenRequest): AgentModalRecord;
	/** Change an open modal in place. Throws a sentence. */
	update(id: string, content: AgentModalContent): AgentModalRecord;
	/** Bring a settled modal back. One that is still open is returned as it is. Throws a sentence. */
	reopen(id: string, background: boolean): AgentModalRecord;
	/** Take a modal down without an answer. Throws a sentence. */
	close(id: string): AgentModalRecord;
	/** Read a modal for a CLI. A settled one counts as collected. */
	collect(id: string): AgentModalRecord | undefined;
	/** Resolve when the modal settles or `waitMs` passes, with its state then. */
	wait(id: string, waitMs: number, isAlive: () => boolean): Promise<AgentModalRecord | undefined>;
	/** The user's answer, from any window or browser client. The first one wins. */
	respond(id: string, response: AgentModalResponse): Promise<AgentModalRespondResult>;
}

export function createAgentModalController(deps: AgentModalDeps): AgentModalController {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
	const entries = new Map<string, Entry>();

	const list = () =>
		[...entries.values()].filter((e) => e.modal.status === 'open').map((e) => e.modal);
	const publish = () => deps.broadcast(AGENT_MODALS_CHANGED_CHANNEL, list());

	const prune = () => {
		const settled = [...entries.values()].filter((e) => e.modal.status !== 'open');
		settled.sort((a, b) => (a.modal.settledAt ?? 0) - (b.modal.settledAt ?? 0));
		const excess = settled.length - MAX_SETTLED_MODALS;
		settled.forEach((entry, i) => {
			if (i < excess || now() - (entry.modal.settledAt ?? 0) > SETTLED_TTL_MS) {
				entries.delete(entry.modal.id);
			}
		});
	};

	const requireRoom = () => {
		if (list().length >= MAX_OPEN_MODALS) {
			throw new Error(`${MAX_OPEN_MODALS} modals are already open. Close one first.`);
		}
	};

	const requireOpen = (id: string): Entry => {
		const entry = entries.get(id);
		if (!entry) throw new Error(`No modal called "${id}"`);
		if (entry.modal.status !== 'open') {
			throw new Error(`The modal "${id}" is already ${entry.modal.status}`);
		}
		return entry;
	};

	/** The body fields of a record after `content` is applied to `id`. */
	const body = (
		id: string,
		content: AgentModalContent
	): Partial<Pick<AgentModalRecord, 'mode' | 'blocks' | 'htmlRevision'>> => {
		if (content.html !== undefined) {
			const htmlRevision = deps.setDocument(id, content.html);
			return { mode: 'html', blocks: undefined, htmlRevision };
		}
		if (content.blocks !== undefined) {
			deps.releaseDocument(id);
			return { mode: 'blocks', blocks: content.blocks, htmlRevision: undefined };
		}
		return {};
	};

	const settle = (entry: Entry, outcome: Outcome) => {
		const { previousValues: _reopenedFrom, ...modal } = entry.modal;
		entry.modal = { ...modal, ...outcome, settledAt: now() };
		deps.releaseDocument(entry.modal.id);
		for (const waiter of entry.waiters) {
			if (waiter.isAlive()) entry.collected = true;
			waiter.resolve(entry.modal);
		}
		entry.waiters.clear();
		publish();
		prune();
	};

	return {
		list,
		recent() {
			prune();
			return [...entries.values()]
				.filter((e) => e.modal.status !== 'open')
				.sort((a, b) => (b.modal.settledAt ?? 0) - (a.modal.settledAt ?? 0))
				.map(({ modal }) => {
					const { id, title, agentId, agentName, status, action, createdAt, settledAt } = modal;
					const asks = agentModalAsks(modal);
					return { id, title, agentId, agentName, status, action, createdAt, settledAt, asks };
				});
		},
		get: (id) => entries.get(id)?.modal,

		open({ id, content, agentId, tabId, background }) {
			const existing = entries.get(id);
			const replaces = existing?.modal.status === 'open' ? existing : undefined;
			if (replaces && replaces.modal.agentId !== agentId) {
				const owner = replaces.modal.agentName ?? 'another caller';
				throw new Error(`The modal id "${id}" is in use by ${owner}. Pick another id.`);
			}
			if (!replaces) requireRoom();
			const at = now();
			const agentName = agentId ? deps.agentName(agentId) : undefined;
			const modal: AgentModalRecord = {
				id,
				title: content.title,
				mode: 'blocks',
				...body(id, content),
				...(content.data !== undefined ? { data: content.data } : {}),
				size: content.size ?? 'md',
				actions: content.actions ?? [],
				...(agentName ? { agentId, agentName } : {}),
				...(agentName && tabId ? { tabId } : {}),
				background,
				createdAt: replaces?.modal.createdAt ?? at,
				updatedAt: at,
				status: 'open',
			};
			entries.set(id, {
				modal,
				html: content.html,
				waiters: replaces?.waiters ?? new Set(),
				lastWaitAt: replaces?.lastWaitAt ?? 0,
				collected: false,
			});
			publish();
			return modal;
		},

		update(id, content) {
			const entry = requireOpen(id);
			const { title, size, actions, data } = content;
			entry.modal = {
				...entry.modal,
				...body(id, content),
				...(title !== undefined ? { title } : {}),
				...(size !== undefined ? { size } : {}),
				...(actions !== undefined ? { actions } : {}),
				...(data !== undefined ? { data } : {}),
				updatedAt: now(),
			};
			// New blocks replace a page, so the page is not what a reopen brings back.
			if (content.html !== undefined || content.blocks !== undefined) entry.html = content.html;
			// An earlier answer was to the earlier content. It must not come back as the
			// answer to this one. A new size changes nothing the user was asked.
			const { size: _size, ...asked } = content;
			if (Object.values(asked).some((value) => value !== undefined)) {
				entry.previous = undefined;
				delete entry.modal.previousValues;
			}
			publish();
			return entry.modal;
		},

		reopen(id, background) {
			const entry = entries.get(id);
			if (!entry) throw new Error(`No modal called "${id}"`);
			if (entry.modal.status === 'open') return entry.modal;
			requireRoom();
			const { status, action, values, settledAt: _ended, ...kept } = entry.modal;
			const modal: AgentModalRecord = {
				...kept,
				...(entry.html !== undefined ? body(id, { html: entry.html }) : {}),
				...(values ? { previousValues: values } : {}),
				background,
				updatedAt: now(),
				status: 'open',
			};
			// A new entry, so an answer still on its way out of the old one is not mixed up with this.
			entries.set(id, {
				modal,
				html: entry.html,
				previous: { status, action, values },
				waiters: new Set(),
				lastWaitAt: 0,
				collected: false,
			});
			publish();
			return modal;
		},

		close(id) {
			const entry = requireOpen(id);
			settle(entry, entry.previous ?? { status: 'closed' });
			return entry.modal;
		},

		collect(id) {
			const entry = entries.get(id);
			if (entry && entry.modal.status !== 'open') entry.collected = true;
			return entry?.modal;
		},

		async wait(id, waitMs, isAlive) {
			const entry = entries.get(id);
			if (!entry) return undefined;
			entry.lastWaitAt = now();
			if (entry.modal.status !== 'open') {
				entry.collected = true;
				return entry.modal;
			}
			return new Promise((resolve) => {
				const waiter: Waiter = {
					isAlive,
					resolve: (modal) => {
						clearTimeout(timer);
						resolve(modal);
					},
				};
				const timer = setTimeout(() => {
					entry.waiters.delete(waiter);
					entry.lastWaitAt = now();
					resolve(entry.modal);
				}, waitMs);
				entry.waiters.add(waiter);
			});
		},

		async respond(id, response) {
			const entry = entries.get(id);
			if (!entry || entry.modal.status !== 'open') {
				return { success: false, error: 'This modal is no longer open' };
			}
			const asks = agentModalAsks(entry.modal);
			const wasWaiting = entry.waiters.size > 0 || now() - entry.lastWaitAt < RECENT_WAIT_MS;
			if (response.kind === 'dismiss' && (asks || entry.previous)) {
				// Looking at an answered modal again and leaving it does not take the answer back.
				settle(entry, entry.previous ?? { status: 'dismissed' });
				return { success: true };
			}
			settle(
				entry,
				response.kind === 'submit'
					? { status: 'submitted', action: response.action, values: response.values }
					: { status: 'submitted', action: 'done' }
			);
			const { agentId, tabId } = entry.modal;
			const changed = entry.previous?.status === 'submitted';
			// A report has no answer to send, and a caller with no tab reads it with `modal result`.
			if (!asks || !agentId || !tabId) return { success: true };
			if (wasWaiting && !entry.collected) await sleep(COLLECT_GRACE_MS);
			if (entry.collected) return { success: true };
			entry.collected = true;
			return {
				success: true,
				deliver: { agentId, tabId, message: formatAgentModalAnswer(entry.modal, changed) },
			};
		},
	};
}

let controller: AgentModalController | null = null;

/** Install the app's controller. Called once, when the IPC handlers register. */
export function setAgentModalController(next: AgentModalController | null): void {
	controller = next;
}

/** The app's controller, or null before the IPC handlers have registered. */
export function getAgentModalController(): AgentModalController | null {
	return controller;
}
