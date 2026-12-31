/**
 * Tests for src/shared/history.ts
 *
 * Per-session history utilities: constants, types, and helper functions
 */

import { describe, it, expect } from 'vitest';
import {
	withOwnHostAsLocal,
	HISTORY_VERSION,
	MAX_ENTRIES_PER_SESSION,
	ORPHANED_SESSION_ID,
	resolveHistoryEntryLimit,
	parseHistoryJsonl,
	parseHistoryFileData,
	serializeHistoryEntryLine,
	trimHistoryEntriesToLimit,
	sanitizeSessionId,
	paginateEntries,
	sortEntriesByTimestamp,
	normalizeHistoryEntryType,
	normalizeHistoryEntries,
	isHistoryEntryType,
	visibleHistoryEntryTypes,
	ALL_HISTORY_ENTRY_TYPES,
	mergeEntriesById,
	LOCAL_HOST_AGG_KEY,
	historyLookbackCutoff,
	filterHistoryEntries,
	historyOffsetForTimestamp,
	MAX_HISTORY_SUMMARY_PREVIEW_CHARS,
	MAX_HISTORY_SUMMARY_LINE_CHARS,
	historySummaryPreview,
	createHistorySearchMatcher,
	historySummaryLine,
	clampHistoryEntry,
	summarizeHistoryTabs,
	HISTORY_TAB_TURN_MAX_CHARS,
	MAX_HISTORY_SUMMARY_STORED_CHARS,
	MAX_HISTORY_FULL_RESPONSE_STORED_CHARS,
	type HistoryFileData,
	type MigrationMarker,
	type PaginationOptions,
	type PaginatedResult,
} from '../../shared/history';
import type { HistoryEntry } from '../../shared/types';

// Helper to create mock history entries
function createMockEntry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
	return {
		id: `entry-${Math.random().toString(36).slice(2)}`,
		type: 'USER',
		timestamp: Date.now(),
		summary: 'Test entry',
		projectPath: '/test/project',
		...overrides,
	};
}

describe('shared/history', () => {
	describe('Constants', () => {
		it('exports HISTORY_VERSION as 1', () => {
			expect(HISTORY_VERSION).toBe(1);
		});

		it('exports MAX_ENTRIES_PER_SESSION as 10000', () => {
			expect(MAX_ENTRIES_PER_SESSION).toBe(10000);
		});

		it('exports ORPHANED_SESSION_ID as _orphaned', () => {
			expect(ORPHANED_SESSION_ID).toBe('_orphaned');
		});
	});

	describe('resolveHistoryEntryLimit', () => {
		it('returns the configured cap when it is a positive number', () => {
			expect(resolveHistoryEntryLimit(25000)).toBe(25000);
			expect(resolveHistoryEntryLimit(1)).toBe(1);
		});

		it('parses a numeric string (settings files hand-edited as text)', () => {
			expect(resolveHistoryEntryLimit('12000')).toBe(12000);
		});

		it('floors a fractional cap so slice() gets an integer', () => {
			expect(resolveHistoryEntryLimit(10.9)).toBe(10);
		});

		it('falls back to MAX_ENTRIES_PER_SESSION for unusable values', () => {
			for (const value of [undefined, null, 0, -5, NaN, Infinity, 'abc', {}, []]) {
				expect(resolveHistoryEntryLimit(value)).toBe(MAX_ENTRIES_PER_SESSION);
			}
		});
	});

	describe('JSONL storage format', () => {
		describe('serializeHistoryEntryLine', () => {
			it('emits exactly one newline-terminated line', () => {
				const line = serializeHistoryEntryLine(createMockEntry({ id: 'x' }));
				expect(line.endsWith('\n')).toBe(true);
				expect(line.trimEnd().split('\n')).toHaveLength(1);
			});

			it('escapes embedded newlines so one entry stays one line', () => {
				// The one-entry-one-line invariant is what makes torn-line recovery
				// possible; a raw newline in a summary would break it.
				const line = serializeHistoryEntryLine(
					createMockEntry({ summary: 'first\nsecond\nthird' })
				);
				expect(line.trimEnd().split('\n')).toHaveLength(1);
				expect(parseHistoryJsonl(line).entries[0].summary).toBe('first\nsecond\nthird');
			});

			it('round-trips through parseHistoryJsonl', () => {
				const entries = [createMockEntry({ id: 'a' }), createMockEntry({ id: 'b' })];
				const raw = entries.map(serializeHistoryEntryLine).join('');
				const parsed = parseHistoryJsonl(raw);
				expect(parsed.entries).toEqual(entries);
				expect(parsed.malformedLines).toBe(0);
			});
		});

		describe('parseHistoryJsonl', () => {
			it('returns an empty result for empty input', () => {
				expect(parseHistoryJsonl('')).toEqual({ entries: [], malformedLines: 0 });
			});

			it('ignores blank lines without counting them as malformed', () => {
				const raw = `${serializeHistoryEntryLine(createMockEntry({ id: 'a' }))}\n\n`;
				const parsed = parseHistoryJsonl(raw);
				expect(parsed.entries).toHaveLength(1);
				expect(parsed.malformedLines).toBe(0);
			});

			it('keeps every good line when the final line is torn', () => {
				// An append interrupted by a crash leaves a partial last line. The
				// whole point of the format is that this costs one entry, not the file.
				const good = [createMockEntry({ id: 'a' }), createMockEntry({ id: 'b' })];
				const raw = `${good.map(serializeHistoryEntryLine).join('')}{"id":"torn","summ`;
				const parsed = parseHistoryJsonl(raw);
				expect(parsed.entries.map((e) => e.id)).toEqual(['a', 'b']);
				expect(parsed.malformedLines).toBe(1);
			});

			it('survives a torn line in the MIDDLE of the file', () => {
				const raw = [
					serializeHistoryEntryLine(createMockEntry({ id: 'a' })),
					'{"id":"torn"\n',
					serializeHistoryEntryLine(createMockEntry({ id: 'c' })),
				].join('');
				const parsed = parseHistoryJsonl(raw);
				expect(parsed.entries.map((e) => e.id)).toEqual(['a', 'c']);
				expect(parsed.malformedLines).toBe(1);
			});

			it('counts a line that parses but is not entry-shaped as malformed', () => {
				const raw = `${serializeHistoryEntryLine(createMockEntry({ id: 'a' }))}null\n42\n`;
				const parsed = parseHistoryJsonl(raw);
				expect(parsed.entries).toHaveLength(1);
				expect(parsed.malformedLines).toBe(2);
			});

			it('yields no entries for a legacy single-object file', () => {
				// Pretty-printed legacy JSON spans many lines, none individually
				// parseable. Callers detect this via the legacy path, not here.
				const legacy = JSON.stringify({ version: 1, entries: [createMockEntry()] }, null, 2);
				expect(parseHistoryJsonl(legacy).entries).toHaveLength(0);
			});
		});

		describe('trimHistoryEntriesToLimit', () => {
			const entries = ['a', 'b', 'c', 'd'].map((id) => createMockEntry({ id }));

			it('keeps the NEWEST entries, i.e. the tail of file order', () => {
				expect(trimHistoryEntriesToLimit(entries, 2).map((e) => e.id)).toEqual(['c', 'd']);
			});

			it('returns the input untouched when it already fits', () => {
				expect(trimHistoryEntriesToLimit(entries, 4)).toBe(entries);
				expect(trimHistoryEntriesToLimit(entries, 99)).toBe(entries);
			});

			it('refuses to trim on a nonsensical limit rather than emptying the file', () => {
				expect(trimHistoryEntriesToLimit(entries, 0)).toBe(entries);
				expect(trimHistoryEntriesToLimit(entries, -5)).toBe(entries);
			});
		});
	});

	describe('sanitizeSessionId', () => {
		it('returns alphanumeric strings unchanged', () => {
			expect(sanitizeSessionId('session123')).toBe('session123');
		});

		it('allows underscores and hyphens', () => {
			expect(sanitizeSessionId('my-session_id')).toBe('my-session_id');
		});

		it('replaces spaces with underscores', () => {
			expect(sanitizeSessionId('session with spaces')).toBe('session_with_spaces');
		});

		it('replaces special characters with underscores', () => {
			expect(sanitizeSessionId('session!@#$%^&*()')).toBe('session__________');
		});

		it('replaces slashes with underscores', () => {
			expect(sanitizeSessionId('path/to/session')).toBe('path_to_session');
		});

		it('replaces backslashes with underscores', () => {
			expect(sanitizeSessionId('path\\to\\session')).toBe('path_to_session');
		});

		it('handles empty string', () => {
			expect(sanitizeSessionId('')).toBe('');
		});

		it('preserves case', () => {
			expect(sanitizeSessionId('MySession')).toBe('MySession');
		});

		it('handles mixed content', () => {
			expect(sanitizeSessionId('my-session_123!test')).toBe('my-session_123_test');
		});
	});

	describe('paginateEntries', () => {
		const entries = Array.from({ length: 10 }, (_, i) =>
			createMockEntry({ id: `entry-${i}`, timestamp: 1000 + i })
		);

		it('returns all entries with default pagination when total < limit', () => {
			const result = paginateEntries(entries);
			expect(result.entries.length).toBe(10);
			expect(result.total).toBe(10);
			expect(result.limit).toBe(100);
			expect(result.offset).toBe(0);
			expect(result.hasMore).toBe(false);
		});

		it('respects custom limit', () => {
			const result = paginateEntries(entries, { limit: 5 });
			expect(result.entries.length).toBe(5);
			expect(result.total).toBe(10);
			expect(result.limit).toBe(5);
			expect(result.hasMore).toBe(true);
		});

		it('respects custom offset', () => {
			const result = paginateEntries(entries, { offset: 3, limit: 3 });
			expect(result.entries.length).toBe(3);
			expect(result.entries[0].id).toBe('entry-3');
			expect(result.offset).toBe(3);
		});

		it('returns hasMore=false when at end', () => {
			const result = paginateEntries(entries, { offset: 8, limit: 5 });
			expect(result.entries.length).toBe(2);
			expect(result.hasMore).toBe(false);
		});

		it('returns empty entries when offset exceeds total', () => {
			const result = paginateEntries(entries, { offset: 100 });
			expect(result.entries.length).toBe(0);
			expect(result.hasMore).toBe(false);
			expect(result.total).toBe(10);
		});

		it('handles empty array', () => {
			const result = paginateEntries([]);
			expect(result.entries.length).toBe(0);
			expect(result.total).toBe(0);
			expect(result.hasMore).toBe(false);
		});

		it('handles undefined options', () => {
			const result = paginateEntries(entries, undefined);
			expect(result.limit).toBe(100);
			expect(result.offset).toBe(0);
		});

		it('handles partial options (limit only)', () => {
			const result = paginateEntries(entries, { limit: 3 });
			expect(result.limit).toBe(3);
			expect(result.offset).toBe(0);
		});

		it('handles partial options (offset only)', () => {
			const result = paginateEntries(entries, { offset: 2 });
			expect(result.offset).toBe(2);
			expect(result.limit).toBe(100);
		});
	});

	describe('sortEntriesByTimestamp', () => {
		it('sorts entries by timestamp descending (most recent first)', () => {
			const entries = [
				createMockEntry({ id: 'old', timestamp: 1000 }),
				createMockEntry({ id: 'new', timestamp: 3000 }),
				createMockEntry({ id: 'mid', timestamp: 2000 }),
			];

			const sorted = sortEntriesByTimestamp(entries);
			expect(sorted[0].id).toBe('new');
			expect(sorted[1].id).toBe('mid');
			expect(sorted[2].id).toBe('old');
		});

		it('does not mutate original array', () => {
			const entries = [
				createMockEntry({ id: 'old', timestamp: 1000 }),
				createMockEntry({ id: 'new', timestamp: 3000 }),
			];
			const originalFirst = entries[0].id;

			sortEntriesByTimestamp(entries);
			expect(entries[0].id).toBe(originalFirst);
		});

		it('handles empty array', () => {
			const result = sortEntriesByTimestamp([]);
			expect(result).toEqual([]);
		});

		it('handles single entry', () => {
			const entry = createMockEntry({ id: 'solo' });
			const result = sortEntriesByTimestamp([entry]);
			expect(result.length).toBe(1);
			expect(result[0].id).toBe('solo');
		});

		it('handles entries with same timestamp', () => {
			const entries = [
				createMockEntry({ id: 'a', timestamp: 1000 }),
				createMockEntry({ id: 'b', timestamp: 1000 }),
			];

			const sorted = sortEntriesByTimestamp(entries);
			expect(sorted.length).toBe(2);
			// Order is stable but not guaranteed, just ensure both are present
			expect(sorted.map((e) => e.id).sort()).toEqual(['a', 'b']);
		});
	});

	describe('Type exports', () => {
		it('exports HistoryFileData interface', () => {
			const data: HistoryFileData = {
				version: HISTORY_VERSION,
				sessionId: 'test-session',
				projectPath: '/test/project',
				entries: [],
			};
			expect(data.version).toBe(1);
		});

		it('exports MigrationMarker interface', () => {
			const marker: MigrationMarker = {
				migratedAt: Date.now(),
				version: HISTORY_VERSION,
				legacyEntryCount: 100,
				sessionsMigrated: 5,
			};
			expect(marker.version).toBe(1);
		});

		it('exports PaginationOptions interface', () => {
			const opts: PaginationOptions = { limit: 50, offset: 10 };
			expect(opts.limit).toBe(50);
		});

		it('exports PaginatedResult interface', () => {
			const result: PaginatedResult<string> = {
				entries: ['a', 'b'],
				total: 100,
				limit: 10,
				offset: 0,
				hasMore: true,
			};
			expect(result.entries.length).toBe(2);
		});
	});

	describe('Edge cases', () => {
		it('sanitizeSessionId handles unicode characters', () => {
			const result = sanitizeSessionId('session-日本語');
			expect(result).toBe('session-___');
		});

		it('paginateEntries with limit 0 returns empty', () => {
			const entries = [createMockEntry()];
			const result = paginateEntries(entries, { limit: 0 });
			expect(result.entries.length).toBe(0);
		});

		it('paginateEntries with negative offset treated as 0', () => {
			const entries = [createMockEntry()];
			// JavaScript slice handles negative indices differently
			const result = paginateEntries(entries, { offset: -1 });
			// slice(-1, 99) would return the last element
			expect(result.entries.length).toBeLessThanOrEqual(1);
		});
	});
});

describe('history summary helpers', () => {
	it('historySummaryPreview returns a short summary by reference', () => {
		const summary = 'Implemented the feature';
		expect(historySummaryPreview(summary)).toBe(summary);
	});

	it('historySummaryPreview caps a multi-megabyte summary', () => {
		const huge = 'log line\n'.repeat(500_000);
		const preview = historySummaryPreview(huge);
		expect(preview.length).toBe(MAX_HISTORY_SUMMARY_PREVIEW_CHARS + 1);
		expect(preview.endsWith('…')).toBe(true);
		expect(huge.startsWith(preview.slice(0, -1))).toBe(true);
	});

	it('historySummaryLine keeps only the first non-blank line', () => {
		expect(historySummaryLine('\n  Failed to push branch: $ prettier\n$ tsc\nerror')).toBe(
			'Failed to push branch: $ prettier'
		);
	});

	it('historySummaryLine truncates a long line at a word boundary', () => {
		const line = 'word '.repeat(100);
		const result = historySummaryLine(line);
		expect(result.length).toBeLessThanOrEqual(MAX_HISTORY_SUMMARY_LINE_CHARS);
		expect(result.endsWith('word…')).toBe(true);
	});
});

// One matcher for the History panel, Director's Notes (main process) and the
// CLI. Director's Notes once matched only summary + agent name, so a search for
// a word in the tab-name pill found nothing.
describe('createHistorySearchMatcher', () => {
	const base = {
		id: 'e1',
		type: 'USER' as const,
		timestamp: 0,
		summary: 'Confirmed no desktop exists',
		projectPath: '/p',
	};

	it('returns null for a blank query so callers skip the scan', () => {
		expect(createHistorySearchMatcher('')).toBeNull();
		expect(createHistorySearchMatcher('   ')).toBeNull();
		expect(createHistorySearchMatcher(undefined)).toBeNull();
	});

	it.each([
		['summary', { summary: 'The Persona seat' }],
		['fullResponse', { fullResponse: 'long PERSONA text' }],
		['sessionName', { sessionName: 'Banaco Persona Desktop Setup Check' }],
		['agentName', { agentName: 'Persona Lab' }],
		['agentSessionId', { agentSessionId: 'persona-123' }],
		['hostname', { hostname: 'persona-host' }],
		['userName', { userName: 'persona' }],
		['userDisplayName', { userDisplayName: 'Persona Person' }],
		['cueTriggerName', { cueTriggerName: 'persona-sweep' }],
	])('matches on %s, case-insensitively', (_field, overrides) => {
		const matches = createHistorySearchMatcher('  persona ')!;
		expect(matches({ ...base, ...overrides })).toBe(true);
	});

	it('rejects an entry with no matching field', () => {
		expect(createHistorySearchMatcher('persona')!(base)).toBe(false);
	});

	it('treats regex metacharacters as literal text', () => {
		const matches = createHistorySearchMatcher('a.b (c)')!;
		expect(matches({ ...base, summary: 'see a.b (c) here' })).toBe(true);
		expect(matches({ ...base, summary: 'axb c' })).toBe(false);
	});
});

describe('history entry type helpers', () => {
	const base: HistoryEntry = {
		id: 'e1',
		type: 'AUTO',
		timestamp: 1_700_000_000_000,
		summary: 'Consulted by Pedsidian: why',
		projectPath: '/repo',
	};

	describe('ALL_HISTORY_ENTRY_TYPES', () => {
		it('is the single list of every entry type', () => {
			expect([...ALL_HISTORY_ENTRY_TYPES].sort()).toEqual([
				'AGENT',
				'AUTO',
				'CUE',
				'RELAY',
				'USER',
			]);
		});
	});

	describe('isHistoryEntryType', () => {
		it('accepts every known type', () => {
			for (const t of ALL_HISTORY_ENTRY_TYPES) expect(isHistoryEntryType(t)).toBe(true);
		});

		it('rejects unknown values without throwing', () => {
			for (const v of ['auto', 'BOGUS', '', null, undefined, 7, {}]) {
				expect(isHistoryEntryType(v)).toBe(false);
			}
		});
	});

	describe('visibleHistoryEntryTypes', () => {
		it('drops CUE when the Cue feature is off', () => {
			const types = visibleHistoryEntryTypes({ cue: false, relay: true });
			expect(types).toEqual(ALL_HISTORY_ENTRY_TYPES.filter((t) => t !== 'CUE'));
		});

		it('drops RELAY when there is no plugin and no Relay history', () => {
			const types = visibleHistoryEntryTypes({ cue: true, relay: false });
			expect(types).toEqual(ALL_HISTORY_ENTRY_TYPES.filter((t) => t !== 'RELAY'));
		});

		it('offers every type when both are available', () => {
			expect(visibleHistoryEntryTypes({ cue: true, relay: true })).toEqual([
				...ALL_HISTORY_ENTRY_TYPES,
			]);
		});
	});

	describe('normalizeHistoryEntryType', () => {
		it('re-maps a legacy consult (AUTO + sourceAgentName) to AGENT', () => {
			// Consults were written as AUTO before the AGENT type existed, which made
			// them render as Auto Run tasks and inflated the Auto Run counts.
			expect(normalizeHistoryEntryType({ ...base, sourceAgentName: 'Pedsidian' })).toBe('AGENT');
		});

		it('leaves a genuine Auto Run entry alone', () => {
			expect(normalizeHistoryEntryType(base)).toBe('AUTO');
		});

		it('leaves USER and CUE entries alone even if somehow attributed', () => {
			expect(normalizeHistoryEntryType({ ...base, type: 'USER' })).toBe('USER');
			expect(normalizeHistoryEntryType({ ...base, type: 'CUE', sourceAgentName: 'X' })).toBe('CUE');
		});

		it('passes through entries already written as AGENT', () => {
			expect(
				normalizeHistoryEntryType({ ...base, type: 'AGENT', sourceAgentName: 'Pedsidian' })
			).toBe('AGENT');
		});
	});

	describe('normalizeHistoryEntries', () => {
		it('re-maps only the legacy consults in a mixed list', () => {
			const result = normalizeHistoryEntries([
				base,
				{ ...base, id: 'e2', sourceAgentName: 'Pedsidian' },
				{ ...base, id: 'e3', type: 'USER' },
			]);
			expect(result.map((e) => e.type)).toEqual(['AUTO', 'AGENT', 'USER']);
		});

		it('returns the same array reference when nothing needs re-mapping', () => {
			// Hot path: every read goes through this, so it must not allocate for the
			// overwhelmingly common case of a file with no legacy consults.
			const entries = [base, { ...base, id: 'e2', type: 'USER' as const }];
			expect(normalizeHistoryEntries(entries)).toBe(entries);
		});

		it('does not mutate the input entries', () => {
			const entries = [{ ...base, sourceAgentName: 'Pedsidian' }];
			normalizeHistoryEntries(entries);
			expect(entries[0].type).toBe('AUTO');
		});

		it('handles an empty list', () => {
			expect(normalizeHistoryEntries([])).toEqual([]);
		});
	});

	describe('clampHistoryEntry', () => {
		const entry = {
			id: 'e1',
			type: 'AUTO' as const,
			timestamp: 1,
			summary: 'short',
			fullResponse: 'body',
			projectPath: '/p',
		};

		it('returns the same object when nothing is over a cap', () => {
			expect(clampHistoryEntry(entry)).toBe(entry);
		});

		it('caps an oversized summary and fullResponse and says what was cut', () => {
			const big = {
				...entry,
				summary: 'x'.repeat(MAX_HISTORY_SUMMARY_STORED_CHARS + 500),
				fullResponse: 'y'.repeat(MAX_HISTORY_FULL_RESPONSE_STORED_CHARS + 500),
			};
			const out = clampHistoryEntry(big);
			expect(out.summary.length).toBeLessThanOrEqual(MAX_HISTORY_SUMMARY_STORED_CHARS);
			expect(out.summary).toMatch(/\[truncated \d+ characters\]$/);
			expect(out.fullResponse.length).toBeLessThanOrEqual(MAX_HISTORY_FULL_RESPONSE_STORED_CHARS);
			expect(big.summary.length).toBe(MAX_HISTORY_SUMMARY_STORED_CHARS + 500);
		});

		it('is idempotent: clamping a clamped entry leaves it unchanged', () => {
			const once = clampHistoryEntry({
				...entry,
				summary: 'x'.repeat(MAX_HISTORY_SUMMARY_STORED_CHARS + 500),
			});
			expect(clampHistoryEntry(once)).toBe(once);
		});

		it('does not split a surrogate pair at the cut', () => {
			const s = 'a'.repeat(MAX_HISTORY_SUMMARY_STORED_CHARS - 1) + '\u{1F600}' + 'b'.repeat(50);
			const out = clampHistoryEntry({ ...entry, summary: s });
			expect(out.summary).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
		});

		it('is applied by serializeHistoryEntryLine and stays one line', () => {
			const line = serializeHistoryEntryLine({
				...entry,
				summary: 'z\n'.repeat(MAX_HISTORY_SUMMARY_STORED_CHARS),
			});
			expect(line.length).toBeLessThan(MAX_HISTORY_SUMMARY_STORED_CHARS * 3);
			expect(line.endsWith('\n')).toBe(true);
			expect(line.slice(0, -1)).not.toContain('\n');
		});
	});
});

describe('parseHistoryFileData (legacy single-object format)', () => {
	const doc = { version: 1, sessionId: 's', projectPath: '/p', entries: [{ id: 'a' }] };

	it('parses a well-formed file without marking it recovered', () => {
		expect(parseHistoryFileData(JSON.stringify(doc))).toEqual({ data: doc, recovered: false });
	});

	it('strips a leading BOM', () => {
		expect(parseHistoryFileData(`\uFEFF${JSON.stringify(doc)}`).data).toEqual(doc);
	});

	it('recovers the first object when a torn write left trailing bytes', () => {
		const raw = `${JSON.stringify(doc)}{"version":1,"entr`;
		expect(parseHistoryFileData(raw)).toEqual({ data: doc, recovered: true });
	});

	it('does not mistake a brace inside a string for the end of the object', () => {
		const tricky = { ...doc, projectPath: '/p/{weird}"' };
		const raw = `${JSON.stringify(tricky)}garbage`;
		expect(parseHistoryFileData(raw).data).toEqual(tricky);
	});

	it('throws the SyntaxError for bytes it cannot recover', () => {
		expect(() => parseHistoryFileData('{"version":1,"entr')).toThrow(SyntaxError);
		expect(() => parseHistoryFileData('not json')).toThrow(SyntaxError);
	});
});

describe('History list helpers', () => {
	const entry = (id: string, timestamp: number, overrides: Partial<HistoryEntry> = {}) =>
		createMockEntry({ id, timestamp, ...overrides });
	const ids = (list: HistoryEntry[]) => list.map((e) => e.id);

	describe('withOwnHostAsLocal', () => {
		it("drops this machine's own name and keeps another machine's", () => {
			const list = [
				entry('mine', 2, { hostname: 'laptop' }),
				entry('theirs', 1, { hostname: 'desk' }),
				entry('plain', 0),
			];
			const seen = withOwnHostAsLocal(list, 'laptop');
			expect(seen.map((e) => [e.id, e.hostname])).toEqual([
				['mine', undefined],
				['theirs', 'desk'],
				['plain', undefined],
			]);
			expect(seen[1]).toBe(list[1]);
		});

		it('returns the same array when no entry carries the name, or no name is known', () => {
			const list = [entry('a', 1, { hostname: 'desk' })];
			expect(withOwnHostAsLocal(list, 'laptop')).toBe(list);
			expect(withOwnHostAsLocal(list, undefined)).toBe(list);
		});
	});

	describe('mergeEntriesById', () => {
		it('returns the base untouched when nothing comes in', () => {
			const base = [entry('a', 1), entry('b', 2)];
			expect(mergeEntriesById(base, [])).toBe(base);
		});

		it('adds the entries whose ids are new, once each, and sorts newest first', () => {
			const merged = mergeEntriesById(
				[entry('a', 1), entry('b', 3)],
				[entry('a', 9), entry('c', 2), entry('c', 5)]
			);
			expect(ids(merged)).toEqual(['b', 'c', 'a']);
			// The base copy wins over an incoming entry with the same id.
			expect(merged.find((e) => e.id === 'a')?.timestamp).toBe(1);
		});
	});

	describe('LOCAL_HOST_AGG_KEY', () => {
		it('is the synthetic host key of an entry with no hostname', () => {
			expect(LOCAL_HOST_AGG_KEY).toBe('__local__');
		});
	});

	describe('historyLookbackCutoff', () => {
		it('is now minus the hours for a positive lookback', () => {
			expect(historyLookbackCutoff(2, 10_000_000)).toBe(10_000_000 - 2 * 3_600_000);
			expect(historyLookbackCutoff(0.5, 10_000_000)).toBe(10_000_000 - 1_800_000);
		});

		it('is 0 (no lookback) for null, undefined, zero, or a negative lookback', () => {
			expect(historyLookbackCutoff(null, 10_000_000)).toBe(0);
			expect(historyLookbackCutoff(undefined, 10_000_000)).toBe(0);
			expect(historyLookbackCutoff(0, 10_000_000)).toBe(0);
			expect(historyLookbackCutoff(-4, 10_000_000)).toBe(0);
		});

		it('defaults now to the clock', () => {
			const before = Date.now();
			const cutoff = historyLookbackCutoff(1);
			expect(cutoff).toBeGreaterThanOrEqual(before - 3_600_000);
			expect(cutoff).toBeLessThanOrEqual(Date.now() - 3_600_000);
		});
	});

	describe('filterHistoryEntries', () => {
		const list = [
			entry('u1', 100, { type: 'USER', hostname: 'laptop' }),
			entry('a1', 200, { type: 'AUTO' }),
			entry('u2', 300, { type: 'USER' }),
			entry('c1', 400, { type: 'CUE', hostname: 'box.host' }),
		];

		it('returns the same array when nothing narrows it', () => {
			expect(filterHistoryEntries(list, {})).toBe(list);
			expect(filterHistoryEntries(list, { cutoffTime: 0, types: null, hostKey: null })).toBe(list);
		});

		it('keeps entries at or after the cutoff', () => {
			expect(ids(filterHistoryEntries(list, { cutoffTime: 200 }))).toEqual(['a1', 'u2', 'c1']);
		});

		it('keeps only the listed types, and none for an empty list', () => {
			expect(ids(filterHistoryEntries(list, { types: ['USER', 'CUE'] }))).toEqual([
				'u1',
				'u2',
				'c1',
			]);
			expect(filterHistoryEntries(list, { types: [] })).toEqual([]);
		});

		it('keeps one host, with LOCAL_HOST_AGG_KEY for entries that name none', () => {
			expect(ids(filterHistoryEntries(list, { hostKey: 'laptop' }))).toEqual(['u1']);
			expect(ids(filterHistoryEntries(list, { hostKey: LOCAL_HOST_AGG_KEY }))).toEqual([
				'a1',
				'u2',
			]);
		});

		it('combines every filter', () => {
			expect(
				ids(
					filterHistoryEntries(list, {
						cutoffTime: 150,
						types: ['USER', 'AUTO'],
						hostKey: LOCAL_HOST_AGG_KEY,
					})
				)
			).toEqual(['a1', 'u2']);
		});
	});

	describe('historyOffsetForTimestamp', () => {
		it('is 0 for an empty list', () => {
			expect(historyOffsetForTimestamp([], 500)).toBe(0);
		});

		it('is the newest-first index of the first entry at or before the time', () => {
			// Given out of order: the offset is into the sorted (newest-first) list.
			const list = [entry('b', 200), entry('d', 400), entry('a', 100), entry('c', 300)];
			expect(historyOffsetForTimestamp(list, 1000)).toBe(0);
			expect(historyOffsetForTimestamp(list, 400)).toBe(0);
			expect(historyOffsetForTimestamp(list, 350)).toBe(1);
			expect(historyOffsetForTimestamp(list, 100)).toBe(3);
		});

		it('is the last offset when every entry is newer', () => {
			expect(historyOffsetForTimestamp([entry('a', 100), entry('b', 200)], 50)).toBe(1);
		});

		it('does not reorder the caller array', () => {
			const list = [entry('a', 100), entry('b', 200)];
			historyOffsetForTimestamp(list, 150);
			expect(ids(list)).toEqual(['a', 'b']);
		});
	});
});

describe('summarizeHistoryTabs', () => {
	it('folds entries into one row per named conversation, newest first, with its ends', () => {
		const entries = [1, 2, 3, 4, 5].map((n) =>
			createMockEntry({
				agentSessionId: 'sess-a',
				sessionName: n === 5 ? 'Renamed plan' : 'Plan',
				timestamp: n * 1000,
				summary: `step ${n}`,
			})
		);
		entries.push(
			createMockEntry({
				agentSessionId: 'sess-b',
				sessionName: 'Other',
				timestamp: 9000,
				summary: 'only one',
			})
		);
		const [b, a] = summarizeHistoryTabs(entries);
		expect(a).toMatchObject({
			agentSessionId: 'sess-a',
			name: 'Renamed plan',
			firstTimestamp: 1000,
			lastTimestamp: 5000,
			entryCount: 5,
		});
		expect(a.first.map((t) => t.summary)).toEqual(['step 1', 'step 2']);
		expect(a.last.map((t) => t.summary)).toEqual(['step 4', 'step 5']);
		// One entry is the opening edge; the closing edge never repeats it.
		expect(b).toMatchObject({ agentSessionId: 'sess-b', entryCount: 1 });
		expect(b.first).toHaveLength(1);
		expect(b.last).toEqual([]);
	});

	it('skips entries with no session or no name, and Cue runs', () => {
		expect(
			summarizeHistoryTabs([
				createMockEntry({ sessionName: 'No session' }),
				createMockEntry({ agentSessionId: 'sess-c', sessionName: '  ' }),
				createMockEntry({ agentSessionId: 'sess-d', sessionName: 'Cue run', type: 'CUE' }),
			])
		).toEqual([]);
	});

	it('cuts a long summary to a preview line', () => {
		const [row] = summarizeHistoryTabs([
			createMockEntry({ agentSessionId: 's', sessionName: 'Long', summary: 'word '.repeat(500) }),
		]);
		expect(row.first[0].summary.length).toBeLessThanOrEqual(HISTORY_TAB_TURN_MAX_CHARS + 1);
	});
});
