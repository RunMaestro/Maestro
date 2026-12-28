/**
 * The providers whose plan quota Maestro can read, in the order the Provider
 * Usage tab lists them (alphabetical by source name).
 *
 * One entry per source. Tab availability, sampling on open, "Refresh all" and
 * the section order all read this list, so a new source is one entry here plus
 * its panel in `ProviderUsageView`.
 *
 * Only a provider with a native plan-quota contract belongs here. Any other
 * provider (Grok included) is absent on purpose: "quota unavailable" is shown
 * as no group, never as zero, unlimited, or a guessed reset time.
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useAntigravityUsageStore } from '../../../stores/antigravityUsageStore';
import { useClaudeUsageStore } from '../../../stores/claudeUsageStore';
import { useCodexUsageStore } from '../../../stores/codexUsageStore';
import type { createQuotaSnapshotStore } from '../../../stores/quotaSnapshotStore';
import {
	hasUsefulAnthropicQuotaDetails,
	hasUsefulAntigravityQuotaDetails,
	hasUsefulCodexQuotaDetails,
} from '../../../../shared/usageQuota';

/** Agent `toolType` of each provider with a plan quota. */
export type QuotaProviderId = 'claude-code' | 'codex' | 'antigravity';

/** Dashboard section each source is drawn in. */
export type QuotaSectionId = 'anthropic-usage' | 'codex-usage' | 'antigravity-usage';

interface QuotaSourceIdentity {
	toolType: QuotaProviderId;
	sectionId: QuotaSectionId;
	/** Who meters the quota ("Anthropic"), which is not always the agent's name. */
	label: string;
}

export interface QuotaSource extends QuotaSourceIdentity {
	/** Whether a reading worth drawing exists. A source without one has no group. */
	hasDetails: () => boolean;
	isLoaded: () => boolean;
	isBusy: () => boolean;
	/** Pull the saved readings from main (cheap). */
	load: () => Promise<void>;
	/** Read the quota again for every account of this source (slow, single-flight). */
	sample: () => Promise<void>;
	subscribe: (listener: () => void) => () => void;
}

function defineQuotaSource<TSnapshot>(
	identity: QuotaSourceIdentity,
	store: ReturnType<typeof createQuotaSnapshotStore<TSnapshot>>,
	isUseful: (snapshot: TSnapshot) => boolean
): QuotaSource {
	return {
		...identity,
		hasDetails: () => Object.values(store.getState().snapshots).some(isUseful),
		isLoaded: () => store.getState().loaded,
		isBusy: () => store.getState().refreshing || store.getState().sampling,
		load: () => store.getState().refresh(),
		sample: () => store.getState().sample(),
		subscribe: (listener) => store.subscribe(listener),
	};
}

export const QUOTA_SOURCES: readonly QuotaSource[] = [
	defineQuotaSource(
		{ toolType: 'claude-code', sectionId: 'anthropic-usage', label: 'Anthropic' },
		useClaudeUsageStore,
		hasUsefulAnthropicQuotaDetails
	),
	defineQuotaSource(
		{ toolType: 'codex', sectionId: 'codex-usage', label: 'OpenAI' },
		useCodexUsageStore,
		hasUsefulCodexQuotaDetails
	),
	defineQuotaSource(
		{ toolType: 'antigravity', sectionId: 'antigravity-usage', label: 'Antigravity' },
		useAntigravityUsageStore,
		hasUsefulAntigravityQuotaDetails
	),
].sort((a, b) => a.label.localeCompare(b.label));

/** The source name for a provider's quota ("OpenAI" for `codex`). */
export function quotaSourceLabel(toolType: QuotaProviderId): string {
	return QUOTA_SOURCES.find((source) => source.toolType === toolType)?.label ?? toolType;
}

/** Whether any source has a reading, which is what makes the Provider Usage tab exist. */
export function hasAnyQuotaDetails(): boolean {
	return QUOTA_SOURCES.some((source) => source.hasDetails());
}

function subscribeToQuotaSources(listener: () => void): () => void {
	const unsubscribes = QUOTA_SOURCES.map((source) => source.subscribe(listener));
	return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
}

/** The available sources as one string, so the external-store snapshot compares by value. */
function availableSourceKey(): string {
	return QUOTA_SOURCES.filter((source) => source.hasDetails())
		.map((source) => source.toolType)
		.join(' ');
}

/** The sources with a reading to draw, in display order. Identity-stable until the set changes. */
export function useAvailableQuotaSources(): QuotaSource[] {
	const key = useSyncExternalStore(subscribeToQuotaSources, availableSourceKey);
	return useMemo(() => {
		const available = new Set(key.split(' '));
		return QUOTA_SOURCES.filter((source) => available.has(source.toolType));
	}, [key]);
}

/** True while every one of `sources` is reading, so there is nothing left to start. */
export function useAllQuotaSourcesBusy(sources: readonly QuotaSource[]): boolean {
	const allBusy = useCallback(
		() => sources.length > 0 && sources.every((source) => source.isBusy()),
		[sources]
	);
	return useSyncExternalStore(subscribeToQuotaSources, allBusy);
}
