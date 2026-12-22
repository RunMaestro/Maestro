/**
 * Which control on screen a name means. jsdom lays nothing out, so targets are
 * built by hand: finding them is proven in the running app, choosing is here.
 */

import { describe, expect, it } from 'vitest';
import type { ScreenTargetKind } from '../../../shared/interfaceGestures';
import { matchTarget, type FoundTarget } from '../../../renderer/utils/screenTargets';

function target(
	name: string,
	kind: ScreenTargetKind = 'button',
	inside?: FoundTarget
): FoundTarget {
	const element = {
		contains: (other: unknown) => other === element || children.has(other),
	} as unknown as HTMLElement;
	const children = new Set<unknown>();
	const found = { element, names: [name], name, kind, area: 'modal' as const, children };
	if (inside) (inside as FoundTarget & { children: Set<unknown> }).children.add(element);
	return found;
}

const nameOf = (said: string, targets: FoundTarget[]) => {
	const match = matchTarget(said, targets);
	return match.kind === 'one' ? match.target.name : match.kind;
};

describe('matchTarget', () => {
	it('takes an exact name over a longer one that holds it', () => {
		const tabs = [target('Agent Overview', 'tab'), target('Overview', 'tab')];
		expect(nameOf('overview', tabs)).toBe('Overview');
	});

	it('reads a trailing noun as the kind meant', () => {
		const both = [target('Tokens', 'button'), target('Tokens', 'tab')];
		const match = matchTarget('the tokens tab', both);
		expect(match).toMatchObject({ kind: 'one', target: { kind: 'tab' } });
	});

	it('never presses another number, or a name that only shares a word', () => {
		const files = [target('.files'), target('file-005.md', 'entry')];
		expect(nameOf('file-004', files)).toBe('none');
		expect(nameOf('file-005', files)).toBe('file-005.md');
	});

	it('asks between two of the same name, in reading order', () => {
		const match = matchTarget('close', [target('Close'), target('Close')]);
		expect(match).toMatchObject({ kind: 'many', targets: [{ name: 'Close' }, { name: 'Close' }] });
	});

	it('counts a row and the button inside it as one press', () => {
		const row = target('Backend', 'entry');
		expect(nameOf('backend', [row, target('Backend', 'button', row)])).toBe('Backend');
	});
});
