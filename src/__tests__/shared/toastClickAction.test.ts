/**
 * Tests for shared/toastClickAction.ts
 *
 * The parser is the gate every externally-fired toast passes through (CLI, web
 * bridge), so a bad shape has to come back as an error rather than becoming a
 * toast whose click silently does nothing.
 */

import { describe, it, expect } from 'vitest';
import {
	parseToastActionButtons,
	parseToastClickAction,
	TOAST_CLICK_ACTION_KINDS,
} from '../../shared/toastClickAction';

describe('parseToastClickAction', () => {
	it('validates a tab translation review destination', () => {
		const action = {
			kind: 'review-translation',
			sessionId: 'agent',
			tabId: 'tab',
			provider: 'codex',
		};
		expect(parseToastClickAction(action)).toEqual({ action });
		for (const patch of [{ sessionId: '' }, { tabId: '' }, { provider: 'unknown' }]) {
			expect(parseToastClickAction({ ...action, ...patch }).error).toContain(
				'requires sessionId, tabId and a valid provider'
			);
		}
	});
	it('returns nothing for an absent action', () => {
		expect(parseToastClickAction(undefined)).toEqual({});
		expect(parseToastClickAction(null)).toEqual({});
	});

	it('rejects a non-object', () => {
		expect(parseToastClickAction('jump-session').error).toBe('clickAction must be an object');
	});

	it('rejects an unknown kind and lists the valid ones', () => {
		const { error } = parseToastClickAction({ kind: 'open-modal' });
		expect(error).toContain('Invalid clickAction kind: open-modal');
		for (const kind of TOAST_CLICK_ACTION_KINDS) {
			expect(error).toContain(kind);
		}
	});

	describe('jump-session', () => {
		it('accepts a sessionId with an optional tabId', () => {
			expect(parseToastClickAction({ kind: 'jump-session', sessionId: 's1' }).action).toEqual({
				kind: 'jump-session',
				sessionId: 's1',
				tabId: undefined,
			});
			expect(
				parseToastClickAction({ kind: 'jump-session', sessionId: 's1', tabId: 't1' }).action
			).toEqual({ kind: 'jump-session', sessionId: 's1', tabId: 't1' });
		});

		it('requires sessionId', () => {
			expect(parseToastClickAction({ kind: 'jump-session' }).error).toContain('requires sessionId');
			expect(parseToastClickAction({ kind: 'jump-session', sessionId: '' }).error).toContain(
				'requires sessionId'
			);
		});
	});

	describe('open-file', () => {
		it('accepts a sessionId and path', () => {
			expect(
				parseToastClickAction({ kind: 'open-file', sessionId: 's1', path: '/tmp/a.ts' }).action
			).toEqual({ kind: 'open-file', sessionId: 's1', path: '/tmp/a.ts' });
		});

		it('requires both sessionId and path', () => {
			expect(parseToastClickAction({ kind: 'open-file', path: '/tmp/a.ts' }).error).toContain(
				'requires sessionId'
			);
			expect(parseToastClickAction({ kind: 'open-file', sessionId: 's1' }).error).toContain(
				'requires path'
			);
		});
	});

	describe('open-terminal', () => {
		it('accepts a bare agent target (active terminal tab)', () => {
			expect(parseToastClickAction({ kind: 'open-terminal', sessionId: 's1' }).action).toEqual({
				kind: 'open-terminal',
				sessionId: 's1',
				tabRef: undefined,
			});
		});

		it('accepts a tab ref', () => {
			expect(
				parseToastClickAction({ kind: 'open-terminal', sessionId: 's1', tabRef: 'Dev server' })
					.action
			).toEqual({ kind: 'open-terminal', sessionId: 's1', tabRef: 'Dev server' });
		});

		it('requires sessionId', () => {
			expect(parseToastClickAction({ kind: 'open-terminal' }).error).toContain(
				'requires sessionId'
			);
		});
	});

	describe('open-browser', () => {
		it('accepts a url', () => {
			expect(
				parseToastClickAction({ kind: 'open-browser', sessionId: 's1', url: 'https://a.dev' })
					.action
			).toEqual({ kind: 'open-browser', sessionId: 's1', url: 'https://a.dev', tabId: undefined });
		});

		it('accepts a tabId', () => {
			expect(
				parseToastClickAction({ kind: 'open-browser', sessionId: 's1', tabId: 'b1' }).action
			).toEqual({ kind: 'open-browser', sessionId: 's1', tabId: 'b1', url: undefined });
		});

		it('requires sessionId, and one of tabId / url', () => {
			expect(parseToastClickAction({ kind: 'open-browser', url: 'https://a.dev' }).error).toContain(
				'requires sessionId'
			);
			expect(parseToastClickAction({ kind: 'open-browser', sessionId: 's1' }).error).toContain(
				'requires tabId or url'
			);
		});
	});

	describe('open-url', () => {
		it('accepts a url', () => {
			expect(parseToastClickAction({ kind: 'open-url', url: 'https://a.dev' }).action).toEqual({
				kind: 'open-url',
				url: 'https://a.dev',
			});
		});

		it('requires url', () => {
			expect(parseToastClickAction({ kind: 'open-url' }).error).toContain('requires url');
		});
	});

	describe('open-sketch', () => {
		it('accepts a sessionId and a sketchId, with an optional name', () => {
			expect(
				parseToastClickAction({ kind: 'open-sketch', sessionId: 's1', sketchId: 'k1' }).action
			).toEqual({ kind: 'open-sketch', sessionId: 's1', sketchId: 'k1' });
			expect(
				parseToastClickAction({
					kind: 'open-sketch',
					sessionId: 's1',
					sketchId: 'k1',
					name: 'Board',
				}).action
			).toEqual({ kind: 'open-sketch', sessionId: 's1', sketchId: 'k1', name: 'Board' });
		});

		it('requires sessionId and sketchId', () => {
			for (const raw of [
				{ kind: 'open-sketch', sketchId: 'k1' },
				{ kind: 'open-sketch', sessionId: 's1' },
			]) {
				expect(parseToastClickAction(raw).error).toContain('requires sessionId and sketchId');
			}
		});
	});

	describe('undo-group-publish', () => {
		it('accepts a publishId', () => {
			expect(
				parseToastClickAction({ kind: 'undo-group-publish', publishId: 'publish-1' }).action
			).toEqual({ kind: 'undo-group-publish', publishId: 'publish-1' });
		});

		it('requires publishId', () => {
			expect(parseToastClickAction({ kind: 'undo-group-publish' }).error).toContain(
				'requires publishId'
			);
		});
	});

	describe('open-surface', () => {
		it('accepts cue surface with optional tab and escalationId', () => {
			expect(
				parseToastClickAction({
					kind: 'open-surface',
					surface: 'cue',
					tab: 'safety',
					escalationId: 'esc-42',
				}).action
			).toEqual({
				kind: 'open-surface',
				surface: 'cue',
				tab: 'safety',
				escalationId: 'esc-42',
			});
			expect(parseToastClickAction({ kind: 'open-surface', surface: 'cue' }).action).toEqual({
				kind: 'open-surface',
				surface: 'cue',
				tab: undefined,
				escalationId: undefined,
			});
		});

		it('rejects unknown surfaces and invalid Cue tab names', () => {
			expect(parseToastClickAction({ kind: 'open-surface', surface: 'settings' }).error).toContain(
				"requires surface 'cue'"
			);
			expect(
				parseToastClickAction({ kind: 'open-surface', surface: 'cue', tab: 'nonexistent' }).error
			).toContain('invalid tab');
		});
	});

	describe('open-autorun-programme', () => {
		it('accepts a sessionId and the run entryId', () => {
			expect(
				parseToastClickAction({ kind: 'open-autorun-programme', sessionId: 's1', entryId: 'e1' })
					.action
			).toEqual({ kind: 'open-autorun-programme', sessionId: 's1', entryId: 'e1' });
		});

		it('requires both ids, since the notice must name one run', () => {
			expect(
				parseToastClickAction({ kind: 'open-autorun-programme', sessionId: 's1' }).error
			).toContain('requires sessionId and entryId');
			expect(
				parseToastClickAction({ kind: 'open-autorun-programme', entryId: 'e1' }).error
			).toContain('requires sessionId and entryId');
		});
	});

	describe('copy-text', () => {
		it('accepts text and requires it', () => {
			expect(parseToastClickAction({ kind: 'copy-text', text: '/a/b.zip' })).toEqual({
				action: { kind: 'copy-text', text: '/a/b.zip' },
			});
			expect(parseToastClickAction({ kind: 'copy-text' }).error).toContain('requires text');
		});
	});

	describe('reveal-path', () => {
		it('accepts a path and requires it', () => {
			expect(parseToastClickAction({ kind: 'reveal-path', path: '/a/b.zip' })).toEqual({
				action: { kind: 'reveal-path', path: '/a/b.zip' },
			});
			expect(parseToastClickAction({ kind: 'reveal-path' }).error).toContain('requires path');
		});
	});
});

describe('parseToastActionButtons', () => {
	it('returns nothing for absent buttons', () => {
		expect(parseToastActionButtons(undefined)).toEqual({});
	});

	it('accepts labeled buttons with valid actions', () => {
		const actions = [
			{ label: 'Copy path', action: { kind: 'copy-text', text: '/p.zip' } },
			{ label: 'Reveal', action: { kind: 'reveal-path', path: '/p.zip' } },
		];
		expect(parseToastActionButtons(actions)).toEqual({ actions });
	});

	it('rejects a button with no label, a bad action, or a non-array', () => {
		expect(parseToastActionButtons({}).error).toBe('actions must be an array');
		expect(parseToastActionButtons([{ action: { kind: 'open-url', url: 'x' } }]).error).toContain(
			'label'
		);
		expect(parseToastActionButtons([{ label: 'Go', action: { kind: 'nope' } }]).error).toContain(
			'Invalid clickAction kind'
		);
		expect(parseToastActionButtons([{ label: 'Go' }]).error).toContain('needs an action');
	});
});
