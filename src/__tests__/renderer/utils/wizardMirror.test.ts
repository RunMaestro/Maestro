import { describe, expect, it } from 'vitest';
import {
	applyWizardMirrorPatch,
	buildWizardMirrorPatch,
	isMirroredWizard,
	isStreamingWizardPatch,
	keepLiveWizardTabs,
	withHostWizardRows,
} from '../../../renderer/utils/wizardMirror';
import { rollUpWizardActivityToSessions } from '../../../renderer/utils/wizardActivity';
import type { AITab, Session } from '../../../renderer/types';
import type { WizardMirrorPatch } from '../../../shared/sessionTranscript';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const wizard = (overrides: Partial<NonNullable<AITab['wizardState']>> = {}) =>
	({
		isActive: true,
		mode: 'new',
		confidence: 10,
		conversationHistory: [],
		previousUIState: { readOnlyMode: false, saveToHistory: true, showThinking: 'off' },
		...overrides,
	}) as NonNullable<AITab['wizardState']>;
const tabWith = (state?: AITab['wizardState'], overrides: Partial<AITab> = {}) =>
	createMockAITab({ id: 'wiz', name: 'wizard', wizardState: state, ...overrides });
/** What the client receives: JSON drops `undefined`. */
const wire = (patch: WizardMirrorPatch | undefined) =>
	JSON.parse(JSON.stringify(patch)) as WizardMirrorPatch;
const chat = createMockAITab({ id: 'chat' });
const client = (aiTabs: AITab[]): Session =>
	createMockSession({
		id: 's',
		aiTabs,
		activeTabId: 'chat',
		unifiedTabOrder: aiTabs.map((tab) => ({ type: 'ai' as const, id: tab.id })),
	});

describe('the desktop wizard on a web client', () => {
	it('follows the wizard from its start, through a change, to its end', () => {
		const started = tabWith(wizard());
		let session = applyWizardMirrorPatch(client([chat]), {
			tabId: 'wiz',
			wizard: wire(buildWizardMirrorPatch(started)),
		});
		expect(session.aiTabs.map((tab) => tab.id)).toEqual(['chat', 'wiz']);
		expect(session.unifiedTabOrder).toContainEqual({ type: 'ai', id: 'wiz' });
		expect(session.deferredContent?.tabIds).toContain('wiz');
		expect(isMirroredWizard(session.aiTabs[1])).toBe(true);

		const asked = tabWith({ ...started.wizardState!, confidence: 60, error: 'Timed out' });
		const change = wire(buildWizardMirrorPatch(asked, started));
		expect(change.state).toEqual({ confidence: 60, error: 'Timed out' });
		session = applyWizardMirrorPatch(session, { tabId: 'wiz', wizard: change });
		expect(session.aiTabs[1].wizardState).toMatchObject({
			confidence: 60,
			error: 'Timed out',
			mode: 'new',
			mirrored: true,
		});

		// A field the host cleared must not survive on the client.
		const recovered = tabWith({ ...asked.wizardState!, error: undefined });
		session = applyWizardMirrorPatch(session, {
			tabId: 'wiz',
			wizard: wire(buildWizardMirrorPatch(recovered, asked)),
		});
		expect(session.aiTabs[1].wizardState?.error).toBeUndefined();

		session = applyWizardMirrorPatch(session, {
			tabId: 'wiz',
			wizard: wire(buildWizardMirrorPatch(tabWith(undefined, { name: 'Playbook' }), recovered)),
		});
		expect(session.aiTabs[1].wizardState).toBeUndefined();
		expect(session.aiTabs[1].name).toBe('Playbook');
	});

	it('publishes nothing for an unchanged wizard, and never republishes a mirror', () => {
		const tab = tabWith(wizard());
		expect(buildWizardMirrorPatch({ ...tab, hasUnread: true }, tab)).toBeUndefined();
		expect(buildWizardMirrorPatch(tabWith(wizard({ mirrored: true })))).toBeUndefined();
	});

	it('holds only streamed text back for the next flush', () => {
		const tab = tabWith(wizard({ streamingContent: 'a' }));
		const next = (state: Partial<NonNullable<AITab['wizardState']>>) =>
			buildWizardMirrorPatch(tabWith({ ...tab.wizardState!, ...state }), tab)!;
		expect(isStreamingWizardPatch(next({ streamingContent: 'ab' }))).toBe(true);
		expect(isStreamingWizardPatch(next({ streamingContent: 'ab', isWaiting: true }))).toBe(false);
	});

	it('leaves a wizard this client runs alone, and ignores a change to one it never received', () => {
		const own = client([chat, tabWith(wizard())]);
		const change = { tab: { id: 'wiz', name: 'x' }, state: { confidence: 99 } } as never;
		expect(applyWizardMirrorPatch(own, { tabId: 'wiz', wizard: change })).toBe(own);
		const without = client([chat]);
		expect(applyWizardMirrorPatch(without, { tabId: 'wiz', wizard: change })).toBe(without);
	});

	it('keeps a live wizard tab in place when a merge with the store drops it', () => {
		const wiz = tabWith(wizard({ mirrored: true }));
		const last = createMockAITab({ id: 'last' });
		const merged = keepLiveWizardTabs(client([chat, last]), client([chat, wiz, last]));
		expect(merged.unifiedTabOrder?.map((ref) => ref.id)).toEqual(['chat', 'wiz', 'last']);
		const closed = createMockAITab({ id: 'closed' });
		expect(keepLiveWizardTabs(client([chat]), client([chat, closed])).aiTabs).toEqual([chat]);
	});

	it('saves the stored row of a mirrored wizard tab exactly as the host wrote it', () => {
		const live = client([chat, tabWith(wizard({ mirrored: true }))]);
		// The host has not stored the tab: the save must not add it.
		expect(withHostWizardRows(client([chat, tabWith()]), live, client([chat])).aiTabs).toEqual([
			chat,
		]);
		// The host has: the save must not remove it.
		const stored = tabWith(undefined, { name: 'stored' });
		expect(withHostWizardRows(client([chat]), live, client([chat, stored])).aiTabs).toEqual([
			chat,
			stored,
		]);
	});

	it('counts a mirrored wizard in the agent indicator', () => {
		const session = client([chat, tabWith(wizard({ mirrored: true, isGeneratingDocs: true }))]);
		expect(rollUpWizardActivityToSessions(new Map(), [session]).get('s')).toEqual({
			isGeneratingDocs: true,
		});
		expect(rollUpWizardActivityToSessions(new Map(), [client([tabWith(wizard())])]).size).toBe(0);
	});
});
