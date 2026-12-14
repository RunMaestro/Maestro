import type { DirectorNotesNarrative } from '../../../shared/directorNotesNarrative';
import type { SynopsisResult, SynopsisStats } from '../../../shared/directorNotesTypes';

export interface CachedSynopsis {
	content: string;
	generatedAt: number;
	lookbackDays: number;
	stats?: SynopsisStats;
	narrative?: DirectorNotesNarrative | null;
	narrativeError?: string | null;
	narrativeRecovery?: string | null;
}

// Module-level cache so synopsis survives tab switches (unmount/remount)
// Kept in a tiny leaf module so DirectorNotesModal can check `hasCachedSynopsis()`
// without statically pulling in the lazy AIOverviewTab chunk.
let cachedSynopsis: CachedSynopsis | null = null;

// Tracks the in-flight synopsis IPC promise so closing/reopening the modal
// attaches to the existing run instead of starting a duplicate.
let activeGenerationPromise: Promise<SynopsisResult> | null = null;

export function getCachedSynopsis(): CachedSynopsis | null {
	return cachedSynopsis;
}

export function setCachedSynopsis(next: CachedSynopsis | null): void {
	cachedSynopsis = next;
}

export function hasCachedSynopsis(): boolean {
	return cachedSynopsis !== null;
}

export function getActiveSynopsisGeneration(): Promise<SynopsisResult> | null {
	return activeGenerationPromise;
}

export function setActiveSynopsisGeneration(next: Promise<SynopsisResult> | null): void {
	activeGenerationPromise = next;
}

export function _resetSynopsisCacheForTesting(): void {
	cachedSynopsis = null;
	activeGenerationPromise = null;
}
