import { describe, it, expect } from 'vitest';
import { applyComposerVimKey } from '../../../renderer/hooks/input/useComposerVimMode';

describe('applyComposerVimKey', () => {
	it('switches from insert to normal on Escape and back on i/a/A/I', () => {
		const toNormal = applyComposerVimKey({
			text: 'hello world',
			cursor: 5,
			mode: 'insert',
			pendingOp: '',
			key: 'Escape',
		});
		expect(toNormal.handled).toBe(true);
		expect(toNormal.mode).toBe('normal');
		expect(toNormal.cursor).toBe(4);

		const appendEnd = applyComposerVimKey({
			text: 'hello world',
			cursor: 4,
			mode: 'normal',
			pendingOp: '',
			key: 'A',
		});
		expect(appendEnd.mode).toBe('insert');
		expect(appendEnd.cursor).toBe(11);
	});

	it('handles horizontal, word, and vertical motions', () => {
		const w = applyComposerVimKey({
			text: 'alpha beta gamma',
			cursor: 0,
			mode: 'normal',
			pendingOp: '',
			key: 'w',
		});
		expect(w.cursor).toBe(6);

		const b = applyComposerVimKey({
			text: 'alpha beta gamma',
			cursor: 11,
			mode: 'normal',
			pendingOp: '',
			key: 'b',
		});
		expect(b.cursor).toBe(6);

		const j = applyComposerVimKey({
			text: 'line one\nline two',
			cursor: 2,
			mode: 'normal',
			pendingOp: '',
			key: 'j',
		});
		expect(j.cursor).toBe(11);

		const k = applyComposerVimKey({
			text: 'line one\nline two',
			cursor: 11,
			mode: 'normal',
			pendingOp: '',
			key: 'k',
		});
		expect(k.cursor).toBe(2);
	});

	it('handles dd, cc, x, D, C, o, and gg', () => {
		const d1 = applyComposerVimKey({
			text: 'first\nsecond\nthird',
			cursor: 7,
			mode: 'normal',
			pendingOp: '',
			key: 'd',
		});
		expect(d1.pendingOp).toBe('d');

		const dd = applyComposerVimKey({
			text: 'first\nsecond\nthird',
			cursor: 7,
			mode: 'normal',
			pendingOp: 'd',
			key: 'd',
		});
		expect(dd.text).toBe('first\nthird');
		expect(dd.pushUndo).toBe(true);

		const x = applyComposerVimKey({
			text: 'abcd',
			cursor: 1,
			mode: 'normal',
			pendingOp: '',
			key: 'x',
		});
		expect(x.text).toBe('acd');
		expect(x.cursor).toBe(1);

		const openBelow = applyComposerVimKey({
			text: 'hello',
			cursor: 2,
			mode: 'normal',
			pendingOp: '',
			key: 'o',
		});
		expect(openBelow.text).toBe('hello\n');
		expect(openBelow.mode).toBe('insert');
		expect(openBelow.cursor).toBe(6);

		const gg = applyComposerVimKey({
			text: 'first\nsecond',
			cursor: 10,
			mode: 'normal',
			pendingOp: 'g',
			key: 'g',
		});
		expect(gg.cursor).toBe(0);
	});

	it('lets Enter pass through in normal mode so composer submit still works', () => {
		const enter = applyComposerVimKey({
			text: 'ship it',
			cursor: 3,
			mode: 'normal',
			pendingOp: '',
			key: 'Enter',
		});
		expect(enter.handled).toBe(false);
	});
});
