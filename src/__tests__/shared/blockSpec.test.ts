/** Form rules of the block vocabulary: what is asked, checked, and sent. */
import { describe, expect, it } from 'vitest';
import {
	collectFields,
	conditionMet,
	initialFormValues,
	lintBlockSpec,
	validateForm,
	visibleFormValues,
	type Block,
} from '../../shared/blockSpec';

const form: Block[] = [
	{ kind: 'text', content: 'Hello' },
	{
		kind: 'field',
		name: 'channel',
		type: 'choice',
		required: true,
		options: ['beta', { value: 'stable', label: 'Stable' }],
	},
	{
		kind: 'tabs',
		tabs: [
			{
				label: 'More',
				children: [
					{
						kind: 'field',
						name: 'reason',
						type: 'textarea',
						required: true,
						when: { field: 'channel', is: 'stable' },
					},
					{ kind: 'field', name: 'rollout', type: 'slider', min: 10, max: 50 },
				],
			},
		],
	},
];

describe('conditionMet', () => {
	it.each([
		[undefined, {}, true],
		[{ field: 'a' }, { a: '' }, false],
		[{ field: 'a' }, { a: 'x' }, true],
		[{ field: 'a', is: 'x' }, { a: 'y' }, false],
		[{ field: 'a', is: ['x', 'y'] }, { a: 'y' }, true],
		[{ field: 'a', is: 'x' }, { a: ['w', 'x'] }, true],
		[{ field: 'a', is: false }, { a: false }, true],
		[{ field: 'missing', is: 'x' }, {}, false],
	])('%j against %j is %s', (when, values, expected) => {
		expect(conditionMet(when, values)).toBe(expected);
	});
});

describe('form values', () => {
	it('finds fields nested in tabs, and only the shown ones when given values', () => {
		expect(collectFields(form).map((field) => field.name)).toEqual([
			'channel',
			'reason',
			'rollout',
		]);
		expect(collectFields(form, { channel: 'beta' }).map((field) => field.name)).toEqual([
			'channel',
			'rollout',
		]);
	});

	it('starts each field at its own value and keeps what the user entered', () => {
		expect(initialFormValues(form)).toEqual({ channel: '', reason: '', rollout: 10 });
		expect(initialFormValues(form, { channel: 'beta', gone: 'x' })).toEqual({
			channel: 'beta',
			reason: '',
			rollout: 10,
		});
	});

	it('neither checks nor sends a hidden field', () => {
		const hidden = { channel: 'beta', reason: '', rollout: 20 };
		expect(validateForm(form, hidden)).toEqual({});
		expect(visibleFormValues(form, hidden)).toEqual({ channel: 'beta', rollout: 20 });
		expect(Object.keys(validateForm(form, { ...hidden, channel: 'stable' }))).toEqual(['reason']);
	});

	it('refuses a number outside its range', () => {
		const block: Block[] = [{ kind: 'field', name: 'n', type: 'number', min: 1, max: 5 }];
		expect(Object.keys(validateForm(block, { n: 0 }))).toEqual(['n']);
		expect(Object.keys(validateForm(block, { n: 6 }))).toEqual(['n']);
		expect(validateForm(block, { n: 5 })).toEqual({});
	});
});

describe('lintBlockSpec', () => {
	it('passes a good spec', () => {
		expect(lintBlockSpec(form)).toEqual([]);
	});

	it('names where an unknown kind is', () => {
		const problems = lintBlockSpec([{ kind: 'row', children: [{ kind: 'nope' }] }] as never);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('nope');
		expect(problems[0]).toContain('[0]');
	});
});
