/**
 * What the provider's files say about each tab's subagents, as last read.
 * Written only by `src/renderer/services/subagents.ts`, and empty while the
 * Subagents plugin is off. Never persisted: the files are the record.
 */

import { create } from 'zustand';
import type { SubagentReadMoment, SubagentRecord } from '../../shared/subagents/types';

export interface SubagentRead {
	/** The provider session the records belong to. */
	providerSessionId: string;
	records: SubagentRecord[];
	/** The read that brought `records`, or null before one succeeded. */
	recordsRead: SubagentReadMoment | null;
	/** The latest read, failed or not. */
	lastRead: SubagentReadMoment;
	/** Why the latest read failed. The records are then the ones read before it. */
	error: string | null;
}

interface SubagentStore {
	/** Last read per AI tab id. */
	reads: Record<string, SubagentRead>;
	setRead: (tabId: string, read: SubagentRead) => void;
	/** Drops the reads of tabs that are gone. */
	keepOnly: (tabIds: ReadonlySet<string>) => void;
}

export const useSubagentStore = create<SubagentStore>()((set) => ({
	reads: {},
	setRead: (tabId, read) => set((state) => ({ reads: { ...state.reads, [tabId]: read } })),
	keepOnly: (tabIds) =>
		set((state) => {
			const kept = Object.entries(state.reads).filter(([tabId]) => tabIds.has(tabId));
			return kept.length === Object.keys(state.reads).length
				? state
				: { reads: Object.fromEntries(kept) };
		}),
}));
