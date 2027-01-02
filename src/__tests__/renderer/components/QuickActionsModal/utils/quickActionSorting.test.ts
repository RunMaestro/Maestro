import { describe, expect, it, vi } from 'vitest';
import type { QuickAction } from '../../../../../renderer/components/QuickActionsModal/types';
import {
	alphabetizeKey,
	filterAndSortQuickActions,
	insertSettingRows,
	shouldShowAgentBucketHeaders,
	withSearchForQueryAction,
	SEARCH_FOR_QUERY_ACTION_ID,
} from '../../../../../renderer/components/QuickActionsModal/utils/quickActionSorting';

const action = (
	overrides: Partial<QuickAction> & Pick<QuickAction, 'id' | 'label'>
): QuickAction => ({
	action: () => {},
	...overrides,
});

describe('quickActionSorting', () => {
	it('filters case-insensitively and hides debug commands until searching debug', () => {
		const actions = [
			action({ id: 'settings', label: 'Settings' }),
			action({ id: 'debugReset', label: 'Debug: Reset Busy State' }),
		];

		expect(filterAndSortQuickActions(actions, 'set', 'main').map((a) => a.id)).toEqual([
			'settings',
		]);
		expect(filterAndSortQuickActions(actions, 'debug', 'main').map((a) => a.id)).toEqual([
			'debugReset',
		]);
	});

	it('finds an action by words with others between them, and by its subtext', () => {
		const actions = [
			action({ id: 'zoom', label: 'Zoom In' }),
			action({ id: 'newAgent', label: 'Create New Agent' }),
			action({ id: 'import', label: 'Import Agents', subtext: 'Add agents from a bundle' }),
		];

		expect(filterAndSortQuickActions(actions, 'create agent', 'main').map((a) => a.id)).toEqual([
			'newAgent',
		]);
		expect(filterAndSortQuickActions(actions, 'bundle', 'main').map((a) => a.id)).toEqual([
			'import',
		]);
	});

	it('puts labels that contain the query ahead of looser matches, best match first', () => {
		const actions = [
			action({ id: 'scattered', label: 'Show Every Thread' }),
			action({ id: 'subtext', label: 'Appearance', subtext: 'set' }),
			action({ id: 'inside', label: 'Reset Layout' }),
			action({ id: 'prefix', label: 'Settings' }),
		];

		const ids = filterAndSortQuickActions(actions, 'set', 'main').map((a) => a.id);
		expect(ids.slice(0, 2)).toEqual(['prefix', 'inside']);
		expect(ids.slice(2).sort()).toEqual(['scattered', 'subtext']);
	});

	it('does not let a loose match on a live agent outrank the idle agent that was named', () => {
		const actions = [
			action({ id: 'live', label: 'Maestro Cue', isRunningAgent: true }),
			action({ id: 'named', label: 'rc', isRunningAgent: false }),
		];

		expect(filterAndSortQuickActions(actions, 'rc', 'agents').map((a) => a.id)).toEqual(['named']);
		expect(filterAndSortQuickActions(actions, 'mcue', 'agents').map((a) => a.id)).toEqual(['live']);
	});

	it('prefers bookmarked jump actions when two entries share the same agent sort key', () => {
		const sorted = filterAndSortQuickActions(
			[
				action({ id: 'child', label: 'Jump to Maestro subagent: rc', agentSortKey: 'rc' }),
				action({ id: 'root', label: 'Jump to: rc', agentSortKey: 'rc', bookmarked: true }),
			],
			'',
			'main'
		);

		expect(sorted[0].id).toBe('root');
	});

	it('keeps the bookmarked entry first while searching, though its label is longer', () => {
		const actions = [
			action({ id: 'root', label: 'Jump to: rc', agentSortKey: 'rc' }),
			action({
				id: 'child',
				label: 'Jump to Maestro subagent: rc',
				agentSortKey: 'rc',
				bookmarked: true,
			}),
		];

		expect(filterAndSortQuickActions(actions, 'rc', 'main')[0].id).toBe('child');
	});

	it('sorts agents by live bucket, then alphabetically with leading emoji skipped', () => {
		const sorted = filterAndSortQuickActions(
			[
				action({ id: 'idle-z', label: 'Zulu', isRunningAgent: false }),
				action({ id: 'live-b', label: 'Bravo', isRunningAgent: true }),
				action({ id: 'live-a', label: '🚀 Atlas', isRunningAgent: true }),
			],
			'',
			'agents'
		);

		expect(sorted.map((a) => a.id)).toEqual(['live-a', 'live-b', 'idle-z']);
		expect(alphabetizeKey('🚀 Atlas')).toBe('atlas');
	});

	it('only shows agent bucket headers when both live and idle buckets exist', () => {
		expect(
			shouldShowAgentBucketHeaders(
				[
					action({ id: 'live', label: 'Live', isRunningAgent: true }),
					action({ id: 'idle', label: 'Idle', isRunningAgent: false }),
				],
				'agents'
			)
		).toBe(true);
		expect(shouldShowAgentBucketHeaders([action({ id: 'live', label: 'Live' })], 'main')).toBe(
			false
		);
	});

	it('hides headers when every row is in the same bucket', () => {
		expect(
			shouldShowAgentBucketHeaders(
				[
					action({ id: 'a', label: 'A', isRunningAgent: false }),
					action({ id: 'b', label: 'B', isRunningAgent: false }),
				],
				'agents'
			)
		).toBe(false);
	});
});

describe('quickActionSorting - hidden tier', () => {
	const live = action({ id: 'live', label: 'Zulu', isRunningAgent: true });
	const idle = action({ id: 'idle', label: 'Alpha' });
	const hidden = action({ id: 'hidden', label: 'Bravo', inHiddenGroup: true });

	it('sorts hidden-group agents into the last tier, after live and idle', () => {
		const sorted = filterAndSortQuickActions([hidden, idle, live], '', 'agents');
		expect(sorted.map((a) => a.id)).toEqual(['live', 'idle', 'hidden']);
	});

	// The tier is a property of where the agent was PARKED, not of what it
	// happens to be doing, so it does not move between tiers as a turn runs.
	it('keeps a running agent in the hidden tier when its group is hidden', () => {
		const busyHidden = action({
			id: 'busyHidden',
			label: 'Charlie',
			isRunningAgent: true,
			inHiddenGroup: true,
		});
		const sorted = filterAndSortQuickActions([busyHidden, live], '', 'agents');
		expect(sorted.map((a) => a.id)).toEqual(['live', 'busyHidden']);
	});

	// The sort key is the agent's name, which two agents can share. A bookmark
	// must not lift the parked one out of its tier and under the wrong header.
	it('keeps a bookmarked hidden agent below a same-named visible agent', () => {
		const visible = action({ id: 'visible', label: 'Jump to: rc', agentSortKey: 'rc' });
		const parked = action({
			id: 'parked',
			label: 'Jump to: rc',
			agentSortKey: 'rc',
			bookmarked: true,
			inHiddenGroup: true,
		});
		const sorted = filterAndSortQuickActions([parked, visible], '', 'agents');
		expect(sorted.map((a) => a.id)).toEqual(['visible', 'parked']);
	});

	it('still prefers the bookmarked entry inside one tier', () => {
		const plain = action({ id: 'plain', label: 'Jump to: rc', agentSortKey: 'rc' });
		const starred = action({
			id: 'starred',
			label: 'Jump to: rc',
			agentSortKey: 'rc',
			bookmarked: true,
		});
		const sorted = filterAndSortQuickActions([plain, starred], '', 'agents');
		expect(sorted.map((a) => a.id)).toEqual(['starred', 'plain']);
	});

	// Hiding suppresses a group from the LIST; it never restricts access.
	it('still returns a hidden agent that matches the search', () => {
		expect(filterAndSortQuickActions([hidden, idle], 'bravo', 'agents').map((a) => a.id)).toEqual([
			'hidden',
		]);
	});

	it('shows bucket headers once a hidden agent joins a single-bucket list', () => {
		expect(shouldShowAgentBucketHeaders([idle], 'agents')).toBe(false);
		expect(shouldShowAgentBucketHeaders([idle, hidden], 'agents')).toBe(true);
	});
});

describe('withSearchForQueryAction (Cmd+K "Search for" row)', () => {
	it('replaces the "No actions found" dead end with a search for the typed text', () => {
		const open = vi.fn();
		const rows = withSearchForQueryAction([], '  kadsfk ', 'main', open);
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(SEARCH_FOR_QUERY_ACTION_ID);
		expect(rows[0].label).toBe('Search for "kadsfk"');
		rows[0].action();
		expect(open).toHaveBeenCalledWith('kadsfk');
	});

	it('comes last, after every action that matched', () => {
		const matched = [action({ id: 'settings', label: 'Settings' })];
		const rows = withSearchForQueryAction(matched, 'set', 'main', vi.fn());
		expect(rows.map((r) => r.id)).toEqual(['settings', SEARCH_FOR_QUERY_ACTION_ID]);
	});

	it('is absent with an empty query and outside the main palette', () => {
		const matched = [action({ id: 'a', label: 'A' })];
		expect(withSearchForQueryAction(matched, '   ', 'main', vi.fn())).toBe(matched);
		expect(withSearchForQueryAction(matched, 'a', 'agents', vi.fn())).toBe(matched);
		expect(withSearchForQueryAction(matched, 'a', 'move-to-group', vi.fn())).toBe(matched);
	});

	describe('insertSettingRows', () => {
		const setting = action({ id: 'setting:x', label: 'Settings: X' });
		const place = (query: string, label: string, subtext?: string) => {
			const sorted = filterAndSortQuickActions(
				[action({ id: 'row', label, subtext })],
				query,
				'main'
			);
			expect(sorted, 'the fuzzy filter keeps the row').toHaveLength(1);
			return insertSettingRows(sorted, [setting], query).map((a) => a.id);
		};

		it.each([
			['sidebar', 'Toggle Sidebar', undefined],
			['bundle', 'Import Agents', 'Add agents from a bundle'],
			['create agent', 'Create New Agent', undefined],
			// Initials and the starts of words, run together.
			['cdp', 'Create Debug Package', undefined],
			['togsid', 'Toggle Sidebar', undefined],
			// A typo.
			['togle sidbar', 'Toggle Sidebar', undefined],
		])('puts settings under the row that "%s" names', (query, label, subtext) => {
			expect(place(query, label, subtext)).toEqual(['row', 'setting:x']);
		});

		it.each([
			[
				'sleep',
				'Roles, Modes & Agents',
				'Switch configured model roles, thinking effort, or people',
			],
			['slep', 'Create Prompt Link', 'A maestro://run link that sends a prompt to Notes'],
			['slep', 'Collapse All Agent Groups', undefined],
		])('puts settings over a row that only has the letters of "%s"', (query, label, subtext) => {
			expect(place(query, label, subtext)).toEqual(['setting:x', 'row']);
		});

		it('leaves the order alone when no setting matched', () => {
			const rows = [
				action({ id: 'a', label: 'Create Prompt Link' }),
				action({ id: 'b', label: 'Sleep' }),
			];
			expect(insertSettingRows(rows, [], 'slep')).toBe(rows);
		});

		it("goes above Studio's other matches, so each heading stays in one piece", () => {
			const rows = filterAndSortQuickActions(
				[
					action({ id: 'loose', label: 'Collapse All Agent Groups' }),
					action({ id: 'named', label: 'Slept Well' }),
				],
				'slep',
				'main',
				true
			);
			expect(insertSettingRows(rows, [setting], 'slep', true).map((a) => a.id)).toEqual([
				'named',
				'setting:x',
				'loose',
			]);
		});
	});
});
