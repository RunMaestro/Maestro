/**
 * Safe, non-truncating reconciliation of externally updated CLI transcript
 * tails (OMP, Antigravity, Codex, etc.) into an existing Maestro AI tab.
 *
 * Invariants:
 * 1. Never truncate existing conversation history (`prevLogs`) based on a
 *    text-prefix match or repeated boilerplate message.
 * 2. Prefer exact stable provider message IDs when present.
 * 3. When IDs differ, require exact full-text suffix-prefix alignment
 *    (>= 2 consecutive messages whenever both sides have >= 2 visible entries,
 *    or exact full text + timestamp proximity for single-entry tails).
 * 4. If alignment is ambiguous, preserve `prevLogs` untouched and set
 *    `ambiguous: true` so callers do not falsely advance sync baselines.
 */

export interface ExternalMergeLogEntry {
	id: string;
	timestamp: number;
	source: string;
	text: string;
}

export interface ExternalTranscriptMergeResult<T extends ExternalMergeLogEntry> {
	merged: T[];
	changed: boolean;
	ambiguous: boolean;
}

function isConversationalSource(source: string): boolean {
	return source === 'user' || source === 'stdout';
}

function normalizedText(entry: ExternalMergeLogEntry): string {
	return entry.text.trim();
}

function exactContentMatch(a: ExternalMergeLogEntry, b: ExternalMergeLogEntry): boolean {
	return a.source === b.source && normalizedText(a) === normalizedText(b);
}

/**
 * Merge newly read external tail logs (`freshLogs`) into existing tab logs
 * (`prevLogs`) without ever truncating prior history, tool cards, or thinking
 * entries.
 */
export function mergeExternalTailLogs<T extends ExternalMergeLogEntry>(
	prevLogs: T[],
	freshLogs: T[]
): ExternalTranscriptMergeResult<T> {
	if (freshLogs.length === 0) {
		return { merged: prevLogs, changed: false, ambiguous: false };
	}
	if (prevLogs.length === 0) {
		return { merged: freshLogs.slice(), changed: true, ambiguous: false };
	}

	const prevIds = new Set(prevLogs.map((entry) => entry.id));

	// Pass 1: Exact stable ID alignment.
	// Find the highest index in `freshLogs` whose ID already exists in `prevLogs`.
	let highestFreshIdIdx = -1;
	let matchedPrevIdx = -1;
	for (let fi = freshLogs.length - 1; fi >= 0; fi--) {
		const id = freshLogs[fi].id;
		if (!id || !prevIds.has(id)) continue;
		highestFreshIdIdx = fi;
		for (let pi = prevLogs.length - 1; pi >= 0; pi--) {
			if (prevLogs[pi].id === id) {
				matchedPrevIdx = pi;
				break;
			}
		}
		break;
	}

	if (highestFreshIdIdx >= 0 && matchedPrevIdx >= 0) {
		const additions = freshLogs
			.slice(highestFreshIdIdx + 1)
			.filter((entry) => !entry.id || !prevIds.has(entry.id));

		const prevAtAnchor = prevLogs[matchedPrevIdx];
		const freshAtAnchor = freshLogs[highestFreshIdIdx];
		const anchorGrew =
			freshAtAnchor.text.length > prevAtAnchor.text.length &&
			freshAtAnchor.text.startsWith(prevAtAnchor.text);

		if (additions.length === 0 && !anchorGrew) {
			return { merged: prevLogs, changed: false, ambiguous: false };
		}

		const next = prevLogs.slice();
		if (anchorGrew) {
			next[matchedPrevIdx] = { ...prevAtAnchor, text: freshAtAnchor.text };
		}
		if (additions.length > 0) {
			next.push(...additions);
		}
		return { merged: next, changed: true, ambiguous: false };
	}

	// Pass 2: Unambiguous ordered suffix-prefix overlap on conversational entries
	// (full normalized text equality, never a 160-char prefix).
	const prevConv = prevLogs.filter((entry) => isConversationalSource(entry.source));
	const freshConv = freshLogs.filter((entry) => isConversationalSource(entry.source));

	if (prevConv.length > 0 && freshConv.length > 0) {
		const maxOverlap = Math.min(prevConv.length, freshConv.length);
		const minRequiredOverlap = prevConv.length >= 2 && freshConv.length >= 2 ? 2 : 1;

		// Search for the longest exact ordered suffix-prefix overlap.
		for (let k = maxOverlap; k >= minRequiredOverlap; k--) {
			let allMatch = true;
			for (let i = 0; i < k; i++) {
				const prevEntry = prevConv[prevConv.length - k + i];
				const freshEntry = freshConv[i];
				if (!exactContentMatch(prevEntry, freshEntry)) {
					allMatch = false;
					break;
				}
				// For single-entry overlap, also require timestamp proximity so a repeated
				// prompt like "continue" hours later never falsely collapses as unchanged.
				if (k === 1 && Math.abs(prevEntry.timestamp - freshEntry.timestamp) >= 5_000) {
					allMatch = false;
					break;
				}
			}
			if (allMatch) {
				const lastMatchedFresh = freshConv[k - 1];
				const freshCutIdx = freshLogs.indexOf(lastMatchedFresh);
				const additions =
					freshCutIdx >= 0
						? freshLogs
								.slice(freshCutIdx + 1)
								.filter((entry) => !entry.id || !prevIds.has(entry.id))
						: [];
				if (additions.length === 0) {
					return { merged: prevLogs, changed: false, ambiguous: false };
				}
				return {
					merged: [...prevLogs, ...additions],
					changed: true,
					ambiguous: false,
				};
			}
		}

		// Also check if `freshConv` is already completely contained at the exact tail
		// of `prevConv` (e.g. a smaller fresh window over an already-synced tab).
		if (freshConv.length >= minRequiredOverlap && prevConv.length >= freshConv.length) {
			let tailAlreadyPresent = true;
			const offset = prevConv.length - freshConv.length;
			for (let i = 0; i < freshConv.length; i++) {
				const prevEntry = prevConv[offset + i];
				const freshEntry = freshConv[i];
				if (!exactContentMatch(prevEntry, freshEntry)) {
					tailAlreadyPresent = false;
					break;
				}
				if (
					freshConv.length === 1 &&
					Math.abs(prevEntry.timestamp - freshEntry.timestamp) >= 5_000
				) {
					tailAlreadyPresent = false;
					break;
				}
			}
			if (tailAlreadyPresent) {
				return { merged: prevLogs, changed: false, ambiguous: false };
			}
		}
	}

	// Pass 3: Strictly newer disjoint tail (e.g. >120 new turns occurred externally
	// while Maestro was closed, so the fresh window starts strictly after prevLast).
	const prevLastTs = prevLogs[prevLogs.length - 1]?.timestamp ?? 0;
	const freshFirstTs = freshLogs[0]?.timestamp ?? 0;
	if (prevLastTs > 0 && freshFirstTs > prevLastTs + 1_000) {
		const additions = freshLogs.filter((entry) => !entry.id || !prevIds.has(entry.id));
		if (additions.length > 0) {
			return { merged: [...prevLogs, ...additions], changed: true, ambiguous: false };
		}
		return { merged: prevLogs, changed: false, ambiguous: false };
	}

	// Unresolved overlap: never truncate or clobber existing history, and signal
	// ambiguity so callers do not mark the tab synchronized.
	return { merged: prevLogs, changed: false, ambiguous: true };
}
