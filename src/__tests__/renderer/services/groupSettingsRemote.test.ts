/**
 * Tests for the remote Group Settings write (`update-group-settings`): the same
 * four steps the dialog's Save takes, with a typed patch for the form. A
 * refusal writes nothing, a write is flushed before it is reported, and a
 * publish pushes exactly the diff of this call.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../renderer/services/groupLifecycle', () => ({
	runGroupLifecycleNow: vi.fn(),
}));

import { applyRemoteGroupSettings } from '../../../renderer/services/groupSettingsRemote';
import { runGroupLifecycleNow } from '../../../renderer/services/groupLifecycle';
import { __resetGroupDefaultsPublishForTests } from '../../../renderer/services/groupDefaultsPublish';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { Group, Session } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';

const GROUP_ID = 'g-backend';

function group(overrides: Partial<Group> = {}): Group {
	return { id: GROUP_ID, name: 'BACKEND', emoji: '🛠', collapsed: false, ...overrides };
}

function member(id: string, overrides: Partial<Session> = {}): Session {
	return createMockSession({ id, name: id, groupId: GROUP_ID, ...overrides });
}

function seed(groups: Group[], sessions: Session[] = []): void {
	useSessionStore.setState({
		groups,
		sessions,
		groupsLoaded: true,
		groupPersistenceBaseline: groups,
	});
}

function storedGroup(): Group {
	return useSessionStore.getState().groups.find((g) => g.id === GROUP_ID)!;
}

function storedAgent(id: string): Session {
	return useSessionStore.getState().sessions.find((s) => s.id === id)!;
}

beforeEach(() => {
	__resetGroupDefaultsPublishForTests();
	useNotificationStore.setState({ toasts: [] });
	useSettingsStore.setState({ shellEnvVars: {}, localModelEndpoints: [] });
	vi.mocked(window.maestro.groups.setAll).mockReset();
	vi.mocked(window.maestro.groups.setAll).mockResolvedValue(true as never);
	vi.mocked(window.maestro.sessions.setMany).mockReset();
	vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.sshRemote.getConfigs).mockResolvedValue({
		success: true,
		configs: [],
	} as never);
});

describe('applyRemoteGroupSettings', () => {
	it('writes the profile and flushes the group list before it reports', async () => {
		seed([group()]);

		const result = await applyRemoteGroupSettings(GROUP_ID, {
			configPatch: { nudgeMessage: 'Be brief.' },
		});

		expect(result).toMatchObject({
			success: true,
			defaults: { nudgeMessage: 'Be brief.' },
			shortLabel: null,
			changed: ['Nudge Message'],
		});
		expect(storedGroup().defaults).toEqual({ nudgeMessage: 'Be brief.' });
		const flushed = vi.mocked(window.maestro.groups.setAll).mock.calls[0][0] as Group[];
		expect(flushed.find((g) => g.id === GROUP_ID)?.defaults).toEqual({ nudgeMessage: 'Be brief.' });
	});

	it('reports a failed flush without publishing the changed defaults', async () => {
		const original = [group()];
		seed(original, [member('worker')]);
		vi.mocked(window.maestro.groups.setAll).mockResolvedValueOnce(false as never);

		const result = await applyRemoteGroupSettings(GROUP_ID, {
			configPatch: { nudgeMessage: 'Pending persistence.' },
			publish: true,
		});

		expect(result).toEqual({ success: false, error: 'Failed to persist group defaults' });
		expect(useSessionStore.getState().groupPersistenceBaseline).toBe(original);
		expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
	});

	it('writes nothing when a value is refused', async () => {
		seed([group({ defaults: { nudgeMessage: 'Keep.' } })]);

		const result = await applyRemoteGroupSettings(GROUP_ID, {
			configPatch: { nudgeMessage: 'New.', customModel: 'opus' },
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain('--model');
		expect(storedGroup().defaults).toEqual({ nudgeMessage: 'Keep.' });
		expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
	});

	it('refuses a group that does not exist', async () => {
		seed([]);
		const result = await applyRemoteGroupSettings('nope', { configPatch: { nudgeMessage: 'x' } });
		expect(result).toEqual({ success: false, error: 'Group not found' });
	});

	it('refuses a worktree group', async () => {
		seed([group({ kind: 'worktree' })]);
		const result = await applyRemoteGroupSettings(GROUP_ID, { shortLabel: 'WT' });
		expect(result.success).toBe(false);
		expect(result.error).toContain('worktree group');
	});

	describe('pill label', () => {
		it('sets, trims and clears the label without touching the defaults', async () => {
			seed([group({ defaults: { nudgeMessage: 'N' } })]);

			const set = await applyRemoteGroupSettings(GROUP_ID, { shortLabel: '  BE  ' });
			expect(set).toMatchObject({ success: true, shortLabel: 'BE' });
			expect(storedGroup()).toMatchObject({ shortLabel: 'BE', defaults: { nudgeMessage: 'N' } });
			expect(set.changed).toEqual([]);

			const cleared = await applyRemoteGroupSettings(GROUP_ID, { shortLabel: '' });
			expect(cleared).toMatchObject({ success: true, shortLabel: null });
			expect(storedGroup().shortLabel).toBeUndefined();
		});

		it('refuses a label longer than the pill holds', async () => {
			seed([group()]);
			const result = await applyRemoteGroupSettings(GROUP_ID, { shortLabel: 'ABCDEFGHIJKLM' });
			expect(result.success).toBe(false);
			expect(result.error).toContain('12');
			expect(storedGroup().shortLabel).toBeUndefined();
		});
	});

	describe('Group Lead', () => {
		it('sets a member as lead, reports it, and clears it with null', async () => {
			seed([group({ defaults: { nudgeMessage: 'N' } })], [member('bea'), member('bob')]);

			const set = await applyRemoteGroupSettings(GROUP_ID, { leadAgentId: 'bea' });
			expect(set).toMatchObject({ success: true, leadAgentId: 'bea', changed: ['Group Lead'] });
			expect(storedGroup()).toMatchObject({ leadAgentId: 'bea', defaults: { nudgeMessage: 'N' } });

			const cleared = await applyRemoteGroupSettings(GROUP_ID, { leadAgentId: null });
			expect(cleared).toMatchObject({ success: true, leadAgentId: null });
			expect('leadAgentId' in storedGroup()).toBe(false);
		});

		it('refuses an agent that is not a member, and writes nothing', async () => {
			seed([group()], [member('bea'), member('fay', { groupId: 'other' })]);

			const result = await applyRemoteGroupSettings(GROUP_ID, { leadAgentId: 'fay' });
			expect(result.success).toBe(false);
			expect(result.error).toBe(
				"fay is not in BACKEND. A group's lead must be one of its members."
			);
			expect(storedGroup().leadAgentId).toBeUndefined();
		});

		it('keeps the lead through a defaults-only write', async () => {
			seed([group({ leadAgentId: 'bea' })], [member('bea')]);

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				configPatch: { nudgeMessage: 'Be brief.' },
			});
			expect(result).toMatchObject({ success: true, leadAgentId: 'bea' });
			expect(storedGroup().leadAgentId).toBe('bea');
		});
	});

	describe('clearing', () => {
		it('removes the defaults and keeps the label', async () => {
			seed([group({ shortLabel: 'BE', defaults: { nudgeMessage: 'N' } })]);

			const result = await applyRemoteGroupSettings(GROUP_ID, { clearDefaults: true });

			expect(result).toMatchObject({ success: true, defaults: null, shortLabel: 'BE' });
			expect(storedGroup().defaults).toBeUndefined();
			expect(storedGroup().shortLabel).toBe('BE');
		});
	});

	describe('publish', () => {
		it('writes this call to direct members and leaves non-members and unpublishable fields alone', async () => {
			const outsider = member('outsider', { groupId: 'g-other' });
			const child = member('child', { groupId: 'g-child' });
			seed(
				[group(), group({ id: 'g-child', name: 'CHILD', parentGroupId: GROUP_ID })],
				[member('a'), member('b', { nudgeMessage: 'Mine.' }), outsider, child]
			);

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				configPatch: { nudgeMessage: 'Be brief.', projectRoot: '/work/app' },
				publish: true,
			});

			expect(result.success).toBe(true);
			expect(result.publish?.agents.map((agent) => agent.id).sort()).toEqual(['a', 'b']);
			expect(result.publish?.changed).toEqual(['Nudge Message']);
			expect(result.publish?.unpublished).toEqual(['Working Directory']);
			expect(storedAgent('a').nudgeMessage).toBe('Be brief.');
			expect(storedAgent('b').nudgeMessage).toBe('Be brief.');
			// Never the working directory.
			expect(storedAgent('a').projectRoot).not.toBe('/work/app');
			expect(storedAgent('outsider')).toBe(outsider);
			expect(storedAgent('child')).toBe(child);
		});

		it('pushes only what this call changed, not what the profile already held', async () => {
			seed(
				[group({ defaults: { nudgeMessage: 'Old group nudge.' } })],
				[member('a', { nudgeMessage: 'Tuned by hand.' })]
			);

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				configPatch: { newSessionMessage: 'Hello.' },
				publish: true,
			});

			expect(result.publish?.agents).toHaveLength(1);
			expect(storedAgent('a').newSessionMessage).toBe('Hello.');
			expect(storedAgent('a').nudgeMessage).toBe('Tuned by hand.');
		});

		it('offers the dialog Undo toast, since the CLI has none', async () => {
			seed([group()], [member('a')]);

			await applyRemoteGroupSettings(GROUP_ID, {
				configPatch: { nudgeMessage: 'N' },
				publish: true,
			});

			const toasts = useNotificationStore.getState().toasts;
			expect(toasts.some((toast) => toast.clickAction?.kind === 'undo-group-publish')).toBe(true);
		});

		it('reports nothing to publish when the label is the only change', async () => {
			seed([group()], [member('a')]);

			const result = await applyRemoteGroupSettings(GROUP_ID, { shortLabel: 'BE', publish: true });

			expect(result.success).toBe(true);
			expect(result.publish?.agents).toEqual([]);
			expect(result.publish?.changed).toEqual([]);
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});

		it('does not write a profile whose provider-bound value would reach another provider', async () => {
			seed(
				[group()],
				[member('claude', { toolType: 'claude-code' }), member('codex', { toolType: 'codex' })]
			);

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				configPatch: { toolType: 'claude-code', customModel: 'opus' },
				publish: true,
			});

			expect(result.success).toBe(true);
			expect(storedAgent('claude').customModel).toBe('opus');
			expect(storedAgent('codex').customModel).not.toBe('opus');
			// The provider itself is never published.
			expect(storedAgent('codex').toolType).toBe('codex');
			expect(result.publish?.unpublished).toContain('Provider');
		});
	});
	describe('lifecycle prompts', () => {
		it('writes a lifecycle patch beside the profile and names the stage it changed', async () => {
			seed([group()], [member('worker')]);

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				lifecyclePatch: { onboarding: { enabled: true, prompt: 'Set up {{AGENT_NAME}}' } },
			});

			expect(result).toMatchObject({
				success: true,
				changed: ['Onboarding'],
				lifecycle: {
					onboarding: {
						enabled: true,
						prompt: 'Set up {{AGENT_NAME}}',
						triggers: ['agent', 'worktree'],
					},
				},
			});
			expect(storedGroup().lifecycle?.onboarding?.prompt).toBe('Set up {{AGENT_NAME}}');
		});

		it('refuses a steward that does not exist, and writes nothing', async () => {
			seed([group()], [member('worker')]);

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				lifecyclePatch: { offboarding: { enabled: true, prompt: 'Bye', runsInAgentId: 'ghost' } },
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('no longer exists');
			expect(storedGroup().lifecycle).toBeUndefined();
			expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
		});

		it('runs a stage through the shared runner and writes nothing', async () => {
			seed(
				[
					group({
						lifecycle: { onboarding: { enabled: true, prompt: 'Hi', triggers: ['agent'] } },
					}),
				],
				[member('worker')]
			);
			const report = {
				stage: 'onboarding' as const,
				subjectAgentId: 'worker',
				runAgentId: 'worker',
				tabId: 't1',
				tabName: 'Onboarding',
			};
			vi.mocked(runGroupLifecycleNow).mockResolvedValueOnce({ ok: true, itemId: 'i1', report });

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				runLifecycle: { stage: 'onboarding', agentId: 'worker' },
			});

			expect(runGroupLifecycleNow).toHaveBeenCalledWith(GROUP_ID, 'onboarding', 'worker');
			expect(result).toMatchObject({ success: true, lifecycleRun: report, changed: [] });
			expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
		});

		it("reports the runner's refusal", async () => {
			seed([group()], [member('worker')]);
			vi.mocked(runGroupLifecycleNow).mockResolvedValueOnce({
				ok: false,
				error: '"BACKEND" has no Offboarding prompt.',
			});

			const result = await applyRemoteGroupSettings(GROUP_ID, {
				runLifecycle: { stage: 'offboarding', agentId: 'worker' },
			});

			expect(result).toEqual({ success: false, error: '"BACKEND" has no Offboarding prompt.' });
		});
	});
});
