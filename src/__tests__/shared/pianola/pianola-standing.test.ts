import { describe, expect, it } from 'vitest';
import { everythingSelection } from '../../../shared/pianola/pianola-everything';
import { holdsBack, onlyWatches } from '../../../shared/pianola/pianola-standing';
import {
	validatePianolaSupervisedTarget,
	type PianolaSupervisedTarget,
} from '../../../shared/pianola/storage';

const list = (over: Partial<PianolaSupervisedTarget> = {}): PianolaSupervisedTarget => ({
	id: '11111111-1111-4111-8111-111111111111',
	kind: 'watch-scope',
	enabled: true,
	createdAt: 1,
	managerAgentId: 'pianola',
	selection: {
		mode: 'agents-and-groups',
		label: 'Some',
		agentIds: ['a'],
		groupIds: [],
		excludedAgentIds: [],
	},
	...over,
});
const all = (over: Partial<PianolaSupervisedTarget> = {}) =>
	list({ selection: everythingSelection(), ...over });
const quiet = (target: PianolaSupervisedTarget) =>
	onlyWatches({ ...target, selection: target.selection! });

describe('what the last word of the owner allows', () => {
	it('sends nothing where it only watches, and leaves a list that never chose as it was', () => {
		expect(quiet(list())).toBe(false);
		expect(quiet(list({ onlyWatch: true }))).toBe(true);
		expect(quiet(all())).toBe(true);
		expect(quiet(all({ drive: true }))).toBe(false);
	});

	it('holds back plans and programs as well, for "Only watch" and for "Pause everything"', () => {
		expect(holdsBack([all({ drive: true })])).toBeNull();
		expect(holdsBack([all()])).toBe('only-watch');
		expect(holdsBack([all({ drive: true, enabled: false })])).toBe('paused');
		expect(holdsBack([list({ drive: true, enabled: false })])).toBe('paused');
		expect(holdsBack([list({ onlyWatch: true })])).toBe('only-watch');
		expect(holdsBack([list({ onlyWatch: true }), list({ id: 'b', drive: true })])).toBeNull();
		// From before there was a choice: pausing a list stops that list and nothing else.
		expect(holdsBack([list({ enabled: false })])).toBeNull();
		expect(holdsBack([])).toBeNull();
	});

	it('keeps the quieter word when a file claims both', () => {
		const read = validatePianolaSupervisedTarget(all({ drive: true, onlyWatch: true }))!;
		expect(read).toMatchObject({ onlyWatch: true });
		expect(read.drive).toBeUndefined();
	});
});
