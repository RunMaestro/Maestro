/**
 * `navigate_command` `type` (`maestro-cli nav type`, the voice Operator's
 * "type ... into the input"), answered in the renderer.
 *
 * Pinned here: the box that has focus is found the way the dictation shortcut
 * finds it, so a focused field takes the text and says its name; a submit
 * presses that box's own Enter after the text is in, and a box with no submit
 * is refused before anything is typed. With no box focused, or with the AI
 * composer focused, the text goes to the composer of the tab in front through
 * its draft, and a submit queues that draft the way the composer's Send does.
 *
 * jsdom: the destination is the focused DOM element.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../renderer/services/crossAgentMentions', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/crossAgentMentions')>()),
	planCrossAgentMentions: () => null,
}));
vi.mock('../../../renderer/services/hostedQueuedTurn', () => ({ handQueuedItemToHost: vi.fn() }));

import { resetAllStores } from '../../helpers/resetStores';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { runNavigateCommand } from '../../../renderer/services/interfaceNavigation';
import { registerDictationTarget } from '../../../renderer/services/dictation';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useComposerInputStore } from '../../../renderer/stores/composerInputStore';
import { AI_COMPOSER_ATTRIBUTE } from '../../../renderer/utils/dictationTargets';
import { clearLiveDraft } from '../../../renderer/utils/liveDraftStore';
import { getDraftText } from '../../../renderer/utils/tabHelpers';
import type { GroupChat } from '../../../shared/group-chat-types';

const BACKEND = createMockSession({
	id: 'a-backend',
	name: 'Backend',
	aiTabs: [createMockAITab({ id: 't-auth', name: 'Auth bug', inputValue: 'Look at' })],
	activeTabId: 't-auth',
	unifiedTabOrder: [{ type: 'ai', id: 't-auth' }],
	executionQueue: [],
	state: 'idle',
});

const liveTab = () => useSessionStore.getState().sessions[0].aiTabs[0];

function mount<T extends HTMLElement>(html: string): T {
	const host = document.createElement('div');
	host.innerHTML = html;
	document.body.appendChild(host);
	return host.firstElementChild as T;
}

beforeEach(() => {
	resetAllStores();
	useSessionStore.setState({ sessions: [BACKEND], activeSessionId: 'a-backend' });
	// As on screen: the composer's live slot holds the tab in front's draft.
	useComposerInputStore.setState({
		aiValue: 'Look at',
		aiValueTabId: 't-auth',
		aiCommandMode: 'off',
	});
	clearLiveDraft('t-auth');
});

afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = '';
});

describe('runNavigateCommand: type into the focused box', () => {
	it('types into the focused field, names it, and leaves the composer alone', async () => {
		const input = mount<HTMLInputElement>('<input type="search" aria-label="Search files" />');
		input.focus();

		const result = await runNavigateCommand({ action: 'type', text: 'auth flow' });

		expect(input.value).toBe('auth flow');
		expect(result).toMatchObject({
			success: true,
			typedInto: 'field',
			typedLabel: 'Search files',
			submitted: false,
		});
		expect(getDraftText(liveTab())).toBe('Look at');
	});

	it('falls back to the placeholder for a field with no label', async () => {
		const input = mount<HTMLInputElement>('<input placeholder="New name" />');
		input.focus();
		const result = await runNavigateCommand({ action: 'type', text: 'Release' });
		expect(result.typedLabel).toBe('New name');
	});

	it('presses Enter in the box once the text is in', async () => {
		vi.useFakeTimers();
		const input = mount<HTMLInputElement>('<input aria-label="Rename tab" />');
		input.focus();
		const seen: string[] = [];
		input.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') seen.push(input.value);
		});

		const pending = runNavigateCommand({ action: 'type', text: 'Auth', submit: true });
		// Not yet: the owner re-renders with the typed text before its Enter handler reads it.
		expect(seen).toEqual([]);
		await vi.advanceTimersByTimeAsync(0);

		expect(await pending).toMatchObject({ typedInto: 'field', submitted: true });
		expect(seen).toEqual(['Auth']);
	});

	it('submits the form a focused input belongs to', async () => {
		vi.useFakeTimers();
		const form = mount<HTMLFormElement>('<form><input name="query" /></form>');
		const onSubmit = vi.fn((event: Event) => event.preventDefault());
		form.addEventListener('submit', onSubmit);
		form.querySelector('input')!.focus();

		const pending = runNavigateCommand({ action: 'type', text: 'find me', submit: true });
		await vi.advanceTimersByTimeAsync(0);

		expect(await pending).toMatchObject({ typedLabel: 'query', submitted: true });
		expect(onSubmit).toHaveBeenCalledTimes(1);
	});

	it('refuses a submit the focused box does not have, before typing anything', async () => {
		const box = mount<HTMLTextAreaElement>('<textarea></textarea>');
		const insert = vi.fn(() => true);
		const unregister = registerDictationTarget({
			getElement: () => box,
			insert,
			eraseEnd: () => false,
		});
		box.focus();
		try {
			const result = await runNavigateCommand({ action: 'type', text: 'x', submit: true });
			expect(result).toMatchObject({ success: false, error: expect.stringContaining('submit') });
			expect(insert).not.toHaveBeenCalled();
		} finally {
			unregister();
		}
	});

	it('reports a box that would not take the text', async () => {
		const box = mount<HTMLTextAreaElement>('<textarea></textarea>');
		const unregister = registerDictationTarget({
			getElement: () => box,
			insert: () => false,
			eraseEnd: () => false,
		});
		box.focus();
		try {
			expect(await runNavigateCommand({ action: 'type', text: 'x' })).toMatchObject({
				success: false,
			});
		} finally {
			unregister();
		}
	});
});

describe('runNavigateCommand: type into the composer', () => {
	it('with nothing focused, continues the draft of the tab in front', async () => {
		const result = await runNavigateCommand({ action: 'type', text: 'the login test' });

		expect(result).toMatchObject({
			success: true,
			typedInto: 'composer',
			typedLabel: 'Auth bug',
			submitted: false,
		});
		expect(getDraftText(liveTab())).toBe('Look at the login test');
		expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
	});

	it('treats the focused AI composer as the composer, not a field', async () => {
		const composer = mount<HTMLTextAreaElement>(`<textarea ${AI_COMPOSER_ATTRIBUTE}></textarea>`);
		composer.focus();

		const result = await runNavigateCommand({ action: 'type', text: 'please' });

		expect(result.typedInto).toBe('composer');
		// The draft took it, not the textarea's own typing path.
		expect(composer.value).toBe('');
		expect(getDraftText(liveTab())).toBe('Look at please');
	});

	it('sends the draft on submit, queued as the composer would queue it', async () => {
		const result = await runNavigateCommand({
			action: 'type',
			text: 'the login test',
			submit: true,
		});

		expect(result).toMatchObject({ typedInto: 'composer', submitted: true });
		expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([
			expect.objectContaining({ type: 'message', tabId: 't-auth', text: 'Look at the login test' }),
		]);
		expect(getDraftText(liveTab())).toBe('');
	});

	it.each([
		['a password field', '<input type="password" />', 'does not take typed text'],
		['a read-only field', '<input type="text" readonly />', 'does not take typed text'],
		['a terminal', '<div class="xterm"><textarea></textarea></div>', 'maestro-cli send-terminal'],
	])('refuses %s instead of sending the composer draft', async (_what, html, reason) => {
		const host = mount<HTMLElement>(html);
		(host.querySelector('textarea') ?? host).focus();

		const typed = await runNavigateCommand({ action: 'type', text: 'hunter2', submit: true });
		expect(typed.success).toBe(false);
		expect(typed.error).toContain(reason);
		// Nothing moved to the tab in front, and nothing went to its agent.
		expect(getDraftText(liveTab())).toBe('Look at');
		expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);

		const erased = await runNavigateCommand({ action: 'erase', text: 'at' });
		expect(erased.success).toBe(false);
		expect(getDraftText(liveTab())).toBe('Look at');
	});

	it('still uses the composer when focus is on a control that holds no text', async () => {
		mount<HTMLInputElement>('<input type="checkbox" />').focus();

		const result = await runNavigateCommand({ action: 'type', text: 'the login test' });
		expect(result).toMatchObject({ success: true, typedInto: 'composer' });
	});

	it('refuses the composer hidden under a group chat', async () => {
		useGroupChatStore.setState({
			groupChats: [{ id: 'g-1', name: 'Launch plan' } as GroupChat],
			activeGroupChatId: 'g-1',
		});
		const typed = await runNavigateCommand({ action: 'type', text: 'hello', submit: true });
		expect(typed.error).toContain('group chat');
		expect(getDraftText(liveTab())).toBe('Look at');
	});

	it('refuses text into a terminal, since what lands in one can run', async () => {
		const pane = mount<HTMLDivElement>('<div class="xterm"><div tabindex="0"></div></div>');
		pane.querySelector<HTMLDivElement>('[tabindex]')!.focus();

		const typed = await runNavigateCommand({ action: 'type', text: 'rm -rf /' });
		expect(typed).toEqual({
			success: false,
			error: 'A terminal has focus. Send text to it with `maestro-cli send-terminal "<text>"`.',
		});
		expect(getDraftText(liveTab())).toBe('Look at');
	});

	it('refuses with no agent open', async () => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		expect(await runNavigateCommand({ action: 'type', text: 'hi' })).toEqual({
			success: false,
			error: 'No agent is open to type into',
		});
	});
});

describe('runNavigateCommand: exact typing and erase (voice dictation mode)', () => {
	it('types exactly as given into the focused box, trailing space and line breaks kept', async () => {
		const box = mount<HTMLTextAreaElement>('<textarea aria-label="Notes"></textarea>');
		box.focus();
		await runNavigateCommand({ action: 'type', text: 'one ', exact: true });
		await runNavigateCommand({ action: 'type', text: '\n\n', exact: true });
		await runNavigateCommand({ action: 'type', text: 'two ', exact: true });
		expect(box.value).toBe('one \n\ntwo ');
	});

	it('erases from the focused box only when it still ends with that text', async () => {
		const box = mount<HTMLInputElement>('<input aria-label="Search files" />');
		box.focus();
		await runNavigateCommand({ action: 'type', text: 'auth flow ', exact: true });

		expect(runNavigateCommand({ action: 'erase', text: 'flow ' })).toMatchObject({
			success: true,
			typedInto: 'field',
			typedLabel: 'Search files',
		});
		expect(box.value).toBe('auth ');

		expect(runNavigateCommand({ action: 'erase', text: 'flow ' })).toMatchObject({
			success: false,
			error: expect.stringContaining('nothing was erased'),
		});
		expect(box.value).toBe('auth ');
	});

	it('types exactly into the composer draft and erases from its end', async () => {
		await runNavigateCommand({ action: 'type', text: ' the test ', exact: true });
		expect(getDraftText(liveTab())).toBe('Look at the test ');

		expect(runNavigateCommand({ action: 'erase', text: 'test ' })).toMatchObject({
			success: true,
			typedInto: 'composer',
		});
		expect(getDraftText(liveTab())).toBe('Look at the ');

		expect(runNavigateCommand({ action: 'erase', text: 'test ' })).toMatchObject({
			success: false,
		});
		expect(getDraftText(liveTab())).toBe('Look at the ');
	});

	it('a bare submit sends the composer draft as it stands', async () => {
		const result = await runNavigateCommand({ action: 'type', text: '', submit: true });
		expect(result).toMatchObject({ typedInto: 'composer', submitted: true });
		expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([
			expect.objectContaining({ type: 'message', tabId: 't-auth', text: 'Look at' }),
		]);
	});
});
