import { describe, expect, it } from 'vitest';
import {
	PARK_AFTER_IDLE_MS,
	canParkTranscript,
	transcriptHold,
} from '../../../renderer/utils/transcriptParking';
import type { AITab, LogEntry, Session } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const NOW = 10 * PARK_AFTER_IDLE_MS;
const row = (over: Partial<LogEntry> = {}): LogEntry => ({
	id: 'a',
	timestamp: 1,
	source: 'stdout',
	text: 'Done.',
	...over,
});
const hidden = (over: Partial<AITab> = {}) =>
	createMockAITab({ id: 'hidden', hidden: true, state: 'idle', logs: [row()], ...over });
const agent = (tab: AITab, over: Partial<Session> = {}) =>
	createMockSession({
		aiTabs: [createMockAITab({ id: 'shown' }), tab],
		activeTabId: 'shown',
		executionQueue: [],
		...over,
	});
const parks = (tab: AITab, over?: Partial<Session>) =>
	canParkTranscript(agent(tab, over), tab, NOW);

describe('canParkTranscript', () => {
	it('parks an idle hidden tab', () => expect(parks(hidden())).toBe(true));

	it('parks a Quick Chat daily tab once its day is over', () => {
		const now = new Date(2026, 11, 9, 10).getTime();
		const daily = (day: string) => hidden({ quickChat: true, name: `Quick Chat ${day}` });
		const parksNow = (tab: AITab) => canParkTranscript(agent(tab), tab, now);
		expect(parksNow(daily('2026-12-07'))).toBe(true);
		expect(parksNow(daily('2026-12-08'))).toBe(false);
		expect(parksNow(daily('2026-12-09'))).toBe(false);
	});

	it.each<[string, Partial<AITab>, Partial<Session>?]>([
		['visible', { hidden: false }],
		['selected', {}, { activeTabId: 'hidden' }],
		['busy', { state: 'busy' }],
		['queued', {}, { executionQueue: [{ id: 'q', tabId: 'hidden' }] as never }],
		['holding a draft', { inputValue: 'half a thought' }],
		['a consult tab', { consultOrigin: { sessionId: 'x' } as never }],
		['a Quick Chat tab', { quickChat: true as never }],
		['a document chat', { documentOrigin: { path: '/notes/plan.md' } as never }],
		['on an agent another host runs', {}, { liftedTo: { hostId: 'h' } as never }],
		['recently active', { logs: [row({ timestamp: NOW - 1000 })] }],
		['running a shell command', { logs: [row({ shellCommand: { status: 'running' } as never })] }],
		['blank', { logs: [] }],
		['holding a row with no id', { logs: [row({ id: '' })] }],
	])('keeps a tab that is %s', (_label, tab, session) =>
		expect(parks(hidden(tab), session)).toBe(false)
	);
});

it('names a reason to load a parked tab once it is shown or gets a row', () => {
	const parked = hidden({ logs: [], parkedTranscript: { v: 1 } as never });
	expect(transcriptHold(agent(parked), parked)).toBeNull();
	expect(transcriptHold(agent(parked), { ...parked, hidden: false })).toBe('visible');
	expect(transcriptHold(agent(parked), { ...parked, logs: [row()] })).toBe('new rows');
	// Parked by a build that did not know the feature reads it in place.
	expect(transcriptHold(agent(parked), { ...parked, quickChat: true as never })).toBe(
		'read in place'
	);
});
