import { describe, expect, it, vi } from 'vitest';
import {
	migrationHoldsTab,
	pendingTranslationSource,
	prepareTabForSend,
	TranslationSendWaitError,
} from '../../../shared/maestro-lib/translation/send';
import {
	commitTranslationSession,
	type TranslatableSession,
} from '../../../shared/maestro-lib/translation/session';
import type { LogEntryRecord } from '../../../shared/maestro-lib/store/transcript';
import type {
	TranslationPlan,
	TranslationReport,
	TranslationRequest,
} from '../../../shared/maestro-lib/translation/types';

function scenario() {
	let session: TranslatableSession = {
		id: 'agent',
		toolType: 'codex',
		aiTabs: [
			{
				id: 'tab',
				agentSessionId: null,
				providerSessions: { 'claude-code': { agentSessionId: 'source' } },
				logs: [
					{ id: 'u', timestamp: 1, source: 'user', text: 'The codeword is PELICAN.' },
					{ id: 'a', timestamp: 2, source: 'ai', text: 'Noted.' },
				],
			},
		],
	};
	const plan: TranslationPlan = {
		schemaVersion: 1,
		id: 'operation',
		agentId: session.id,
		tabId: 'tab',
		source: {
			provider: 'claude-code',
			version: '2.1.296',
			accountRoot: '/synthetic/claude',
			projectRoot: '/synthetic/project',
		},
		destination: {
			provider: 'codex',
			version: '0.162.1',
			accountRoot: '/synthetic/codex',
			projectRoot: '/synthetic/project',
		},
		scope: { projectKnowledge: true, selectedUserResources: [] },
		status: 'ready',
		verification: 'verified',
		limitations: [],
		tabs: [{ tabId: 'tab', sourceSessionId: 'source', records: 1, newRecords: 1 }],
		counts: { records: 1, artifacts: 0, bytes: 0 },
		fingerprint: 'synthetic',
	};
	const translate = vi.fn(async (request: TranslationRequest): Promise<TranslationReport> => {
		if (request.action === 'plan') return { success: true, plan };
		if (request.action !== 'apply') return { success: true };
		const mappings = [
			{
				tabId: 'tab',
				sourceSessionId: 'source',
				destinationSessionId: 'translated',
				artifacts: [],
				lineage: {},
			},
		];
		session = commitTranslationSession(
			session,
			'codex',
			plan.id,
			mappings,
			undefined,
			'claude-code',
			'tab'
		);
		return {
			success: true,
			plan,
			result: { success: true, state: 'committed' as const, plan, mappings },
		};
	});
	const host = {
		getSession: () => session,
		translate,
		isBusy: vi.fn(() => false),
		onProgress: vi.fn(),
		update: (change: (s: TranslatableSession) => TranslatableSession) => {
			session = change(session);
		},
		readTranscript: vi.fn(async () => session.aiTabs[0].logs ?? []),
		finishesDeferred: true,
	};
	const tab = () => host.getSession().aiTabs[0];
	const actions = () => translate.mock.calls.map(([request]) => request.action);
	return { session, plan, host, tab, actions };
}

describe('translate at send', () => {
	it('imports a marked source even when an older destination session exists', async () => {
		const s = scenario();
		s.session.aiTabs[0].agentSessionId = 'older-codex';
		s.session.aiTabs[0].pendingTranslation = 'claude-code';
		expect(await prepareTabForSend('tab', 'codex', s.host)).toBe('translated');
		expect(s.host.translate).toHaveBeenCalledTimes(2);
		expect(s.host.getSession().aiTabs[0].pendingTranslation).toBeUndefined();
	});

	it('translates a pending tab, parks its source and returns the native resume ID', async () => {
		const { host, plan } = scenario();
		plan.limitations = [{ code: 'note', severity: 'info', message: 'A note needs no consent' }];
		expect(await prepareTabForSend('tab', 'codex', host)).toBe('translated');
		expect(host.translate).toHaveBeenLastCalledWith({
			agentId: 'agent',
			tabId: 'tab',
			destination: 'codex',
			action: 'apply',
			planId: plan.id,
			acceptLimitations: true,
		});
		expect(host.getSession().aiTabs[0].providerSessions?.['claude-code']?.agentSessionId).toBe(
			'source'
		);
		expect(host.onProgress.mock.calls).toEqual([['claude-code'], [undefined]]);
	});
	it('sends through a plan that only warns, whatever it warns about', async () => {
		const { host, plan, tab, actions } = scenario();
		plan.limitations = [
			{ code: 'lossy-tool-output', severity: 'warning', message: 'Tool output is shortened' },
			{ code: 'never-seen-before', severity: 'warning', message: 'A new warning' },
			{ code: 'untested-version', severity: 'warning', message: 'Newer CLI' },
		];
		expect(await prepareTabForSend('tab', 'codex', host)).toBe('translated');
		expect(actions()).toEqual(['plan', 'apply']);
		expect(tab().pendingProviderHandoff).toBeUndefined();
	});

	describe('a conversation that does not convert goes as plain text', () => {
		/** The conversation waits as text, the source stays parked, and one line says so. */
		function expectCarriedAsText({ tab, host }: ReturnType<typeof scenario>, to = 'codex') {
			expect(tab().pendingProviderHandoff).toMatchObject({
				fromProvider: 'claude-code',
				toProvider: to,
			});
			expect(tab().pendingProviderHandoff?.context).toContain('The codeword is PELICAN.');
			expect(tab().providerSessions?.['claude-code']?.agentSessionId).toBe('source');
			const lines = (tab().logs as LogEntryRecord[]).filter((log) => log.source === 'system');
			expect(lines.map((line) => line.text)).toEqual([
				'Conversation carried over from Claude Code as plain text',
			]);
			expect(host.onProgress).toHaveBeenLastCalledWith(undefined);
		}

		it('when the plan is blocked', async () => {
			const s = scenario();
			s.plan.status = 'blocked';
			s.plan.limitations = [{ code: 'truncated-history', severity: 'block', message: 'Cut.' }];
			expect(await prepareTabForSend('tab', 'codex', s.host)).toBeUndefined();
			expectCarriedAsText(s);
			expect(s.actions()).not.toContain('apply');
		});

		it('when nothing converts between the two providers', async () => {
			const s = scenario();
			s.session.toolType = 'antigravity';
			s.plan.status = 'blocked';
			s.plan.limitations = [
				{ code: 'unsupported-provider', severity: 'block', message: 'No adapter.' },
			];
			expect(await prepareTabForSend('tab', 'antigravity', s.host)).toBeUndefined();
			expectCarriedAsText(s, 'antigravity');
		});

		it('when the preflight throws or answers nothing', async () => {
			for (const preflight of [
				async () => Promise.reject(new Error('Source transcript is unreadable')),
				async () => ({ success: false, error: 'No plan' }),
			]) {
				const s = scenario();
				s.host.translate.mockImplementation(preflight);
				expect(await prepareTabForSend('tab', 'codex', s.host)).toBeUndefined();
				expectCarriedAsText(s);
			}
		});

		it('when several parked providers hold a conversation, from the last one that ran', async () => {
			const s = scenario();
			s.session.aiTabs[0].providerSessions!.opencode = { agentSessionId: 'other' };
			s.session.aiTabs[0].turnProvider = 'claude-code';
			expect(await prepareTabForSend('tab', 'codex', s.host)).toBeUndefined();
			expectCarriedAsText(s);
			expect(s.actions()).not.toContain('plan');
		});

		it('when the conversion fails, only after what it wrote is undone', async () => {
			const s = scenario();
			const order: string[] = [];
			const { host, plan, session } = s;
			host.translate.mockImplementation(async (request) => {
				order.push(request.action);
				if (request.action === 'plan') return { success: true, plan };
				if (request.action === 'apply')
					session.providerMigration = {
						operationId: plan.id,
						tabId: 'tab',
						destination: 'codex',
						state: 'failed',
						verification: 'verified',
					};
				if (request.action === 'rollback') session.providerMigration!.state = 'rolled-back';
				return { success: request.action !== 'apply', error: 'disk full' };
			});
			const { update } = host;
			host.update = (change) => {
				order.push('text');
				update(change);
			};
			expect(await prepareTabForSend('tab', 'codex', host)).toBeUndefined();
			expect(order.filter((step) => step !== 'knowledge')).toEqual([
				'plan',
				'apply',
				'recover',
				'rollback',
				'text',
			]);
			expectCarriedAsText(s);
		});

		it('leaves out the message it goes ahead of, and puts its line before that message', async () => {
			const s = scenario();
			s.plan.status = 'blocked';
			(s.session.aiTabs[0].logs as LogEntryRecord[]).push({
				id: 'sending',
				timestamp: 3,
				source: 'user',
				text: 'What was the codeword?',
				queuedItemId: 'item',
			});
			await prepareTabForSend('tab', 'codex', { ...s.host, sending: { queuedItemId: 'item' } });
			expect(s.tab().pendingProviderHandoff?.context).not.toContain('What was the codeword?');
			expect((s.tab().logs as LogEntryRecord[]).map((log) => log.source)).toEqual([
				'user',
				'ai',
				'system',
				'user',
			]);
		});

		it('carries again after a failed turn, without a second line', async () => {
			const s = scenario();
			s.plan.status = 'blocked';
			await prepareTabForSend('tab', 'codex', s.host);
			// The turn took the text, then died before the provider had a session.
			s.tab().pendingProviderHandoff = undefined;
			await prepareTabForSend('tab', 'codex', s.host);
			expectCarriedAsText(s);
		});

		it('says how much of a conversation too large for the destination was left out', async () => {
			const s = scenario();
			s.plan.status = 'blocked';
			s.session.aiTabs[0].logs = Array.from({ length: 60 }, (_, i) => ({
				id: `m${i}`,
				timestamp: i,
				source: i % 2 ? 'ai' : 'user',
				text: `message ${i} ${'word '.repeat(10_000)}`,
			}));
			await prepareTabForSend('tab', 'codex', s.host);
			const line = (s.tab().logs as LogEntryRecord[]).at(-1)?.text;
			expect(line).toMatch(/as plain text \(\d+ earlier entries did not fit\)$/);
			expect(s.tab().pendingProviderHandoff?.context).toContain('message 59');
		});

		it('sends nothing when the transcript cannot be read', async () => {
			const s = scenario();
			s.plan.status = 'blocked';
			s.host.readTranscript.mockRejectedValue(new Error('unreadable file'));
			await expect(prepareTabForSend('tab', 'codex', s.host)).rejects.toThrow('unreadable file');
			expect(s.tab().pendingProviderHandoff).toBeUndefined();
			expect(s.host.onProgress).toHaveBeenLastCalledWith(undefined);
		});

		it('does not take an unreachable host for a failed conversion', async () => {
			const s = scenario();
			s.host.translate.mockRejectedValue(new Error('reconnecting'));
			const host = { ...s.host, isUnreachable: () => true };
			await expect(prepareTabForSend('tab', 'codex', host)).rejects.toThrow('reconnecting');
			expect(s.tab().pendingProviderHandoff).toBeUndefined();
		});
	});

	it('sends fresh, planning nothing, once the user chose that', async () => {
		const { host, session } = scenario();
		session.aiTabs[0].translationDeclinedFor = 'codex';
		expect(await prepareTabForSend('tab', 'codex', host)).toBeUndefined();
		expect(host.translate).not.toHaveBeenCalled();
		// The choice covers that provider alone.
		expect(pendingTranslationSource(session, 'tab', 'opencode')).toBe('claude-code');
	});

	it('waits for a busy source without extraction or interruption', async () => {
		const { host } = scenario();
		host.isBusy.mockReturnValue(true);
		await expect(prepareTabForSend('tab', 'codex', host)).rejects.toBeInstanceOf(
			TranslationSendWaitError
		);
		expect(host.translate).not.toHaveBeenCalled();
	});
	it('waits when the source turn starts between the plan and the apply', async () => {
		const { host, plan, tab } = scenario();
		host.translate.mockImplementation(async ({ action }) =>
			action === 'plan'
				? { success: true, plan }
				: { success: true, plan, result: { success: true, state: 'deferred', plan, mappings: [] } }
		);
		await expect(prepareTabForSend('tab', 'codex', host)).rejects.toBeInstanceOf(
			TranslationSendWaitError
		);
		expect(tab().pendingProviderHandoff).toBeUndefined();
	});
	it('uses a parked destination directly and leaves a fresh tab fresh', async () => {
		const { host, session } = scenario();
		expect(await prepareTabForSend('tab', 'claude-code', host)).toBe('source');
		session.aiTabs[0].providerSessions = {};
		expect(await prepareTabForSend('tab', 'codex', host)).toBeUndefined();
		expect(host.translate).not.toHaveBeenCalled();
	});
	// One tab's deferred migration once held every other tab's message.
	describe('another tab is waiting on its own deferred migration', () => {
		const deferOn = (session: TranslatableSession, tabId: string) => {
			session.providerMigration = {
				operationId: 'other',
				tabId,
				destination: 'codex',
				state: 'deferred',
				verification: 'verified',
			};
		};
		it('waits when this tab must translate too', async () => {
			const { host, session } = scenario();
			deferOn(session, 'other-tab');
			await expect(prepareTabForSend('tab', 'codex', host)).rejects.toBeInstanceOf(
				TranslationSendWaitError
			);
			expect(host.translate).not.toHaveBeenCalled();
		});
		it('drops a deferral its host never runs, then sends', async () => {
			const { host, session, actions } = scenario();
			deferOn(session, 'other-tab');
			expect(await prepareTabForSend('tab', 'codex', { ...host, finishesDeferred: false })).toBe(
				'translated'
			);
			expect(actions()).toEqual(['recover', 'rollback', 'plan', 'apply']);
		});
		it('sends at once when this tab has nothing to translate', async () => {
			const { host, session } = scenario();
			deferOn(session, 'other-tab');
			expect(await prepareTabForSend('tab', 'claude-code', host)).toBe('source');
		});
	});

	describe('a migration that was cut off', () => {
		const cutOff = (session: TranslatableSession) => {
			session.providerMigration = {
				operationId: 'cut-off',
				destination: 'codex',
				state: 'staging',
				verification: 'verified',
			};
		};
		it('is settled first, then the send goes', async () => {
			const { host, session, plan } = scenario();
			cutOff(session);
			const settled: string[] = [];
			const translate = host.translate.getMockImplementation()!;
			host.translate.mockImplementation(async (request) => {
				if (request.action === 'recover') return { success: false, error: 'not recoverable' };
				if (request.action === 'rollback') {
					settled.push(request.action);
					session.providerMigration!.state = 'rolled-back';
					return { success: true, plan };
				}
				return translate(request);
			});
			expect(await prepareTabForSend('tab', 'codex', host)).toBe('translated');
			expect(settled).toEqual(['rollback']);
		});
		it('refuses with the reason when it can be neither finished nor undone', async () => {
			const { host, session } = scenario();
			cutOff(session);
			session.providerMigration!.state = 'recovery-required';
			session.providerMigration!.error = 'The disk is read-only';
			host.translate.mockResolvedValue({ success: false, error: 'refused' });
			await expect(prepareTabForSend('tab', 'claude-code', host)).rejects.toThrow(
				'The disk is read-only'
			);
		});
	});
});

describe('Ensemble send ownership', () => {
	it('resumes the pinned live slot even when the agent default has a parked id', async () => {
		const session: TranslatableSession = {
			id: 'agent',
			toolType: 'claude-code',
			aiTabs: [
				{
					id: 'tab',
					tabProvider: 'codex',
					agentSessionId: 'codex-live',
					providerSessions: { 'claude-code': { agentSessionId: 'claude-parked' } },
				},
			],
		};
		const translate = vi.fn();
		expect(pendingTranslationSource(session, 'tab', 'codex')).toBeUndefined();
		expect(
			await prepareTabForSend('tab', 'codex', {
				getSession: () => session,
				translate,
				isBusy: () => false,
				update: () => undefined,
				readTranscript: async () => [],
			})
		).toBe('codex-live');
		expect(translate).not.toHaveBeenCalled();
	});

	it('holds a busy source before its first native id without treating the conversation as empty', async () => {
		const session: TranslatableSession = {
			id: 'agent',
			toolType: 'claude-code',
			aiTabs: [
				{
					id: 'tab',
					tabProvider: 'codex',
					agentSessionId: null,
					state: 'busy',
					pendingTranslation: 'claude-code',
					providerSessions: { 'claude-code': { agentSessionId: null } },
				},
			],
		};
		const translate = vi.fn();
		await expect(
			prepareTabForSend('tab', 'codex', {
				getSession: () => session,
				translate,
				isBusy: () => true,
				update: () => undefined,
				readTranscript: async () => [],
			})
		).rejects.toBeInstanceOf(TranslationSendWaitError);
		expect(translate).not.toHaveBeenCalled();
	});
});

describe('migrationHoldsTab', () => {
	const session = (state: 'deferred' | 'staging', tabId?: string): TranslatableSession => ({
		id: 'agent',
		toolType: 'codex',
		aiTabs: [
			{ id: 'source-tab', agentSessionId: 'live' },
			{
				id: 'pending-tab',
				agentSessionId: null,
				providerSessions: { 'claude-code': { agentSessionId: 'parked' } },
			},
			{ id: 'plain-tab', agentSessionId: 'codex-live' },
		],
		providerMigration: {
			operationId: 'op',
			...(tabId && { tabId }),
			destination: 'codex',
			state,
			verification: 'verified',
		},
	});

	it('holds only its own tab, and tabs that must translate, while one tab is deferred', () => {
		const deferred = session('deferred', 'source-tab');
		expect(migrationHoldsTab(deferred, 'source-tab')).toBe(true);
		expect(migrationHoldsTab(deferred, 'plain-tab', 'codex')).toBe(false);
		expect(migrationHoldsTab(deferred, 'pending-tab', 'codex')).toBe(true);
		// A spawn asks without a provider: its send already passed the translation gate.
		expect(migrationHoldsTab(deferred, 'pending-tab')).toBe(false);
	});
	it('holds an unreadable tab rather than guess', () => {
		expect(migrationHoldsTab(session('deferred', 'source-tab'), 'gone-tab', 'codex')).toBe(true);
	});
	it('holds every tab for an agent-wide deferral and for every other migration state', () => {
		expect(migrationHoldsTab(session('deferred'), 'plain-tab', 'codex')).toBe(true);
		expect(migrationHoldsTab(session('staging', 'source-tab'), 'plain-tab', 'codex')).toBe(true);
	});
	it('holds nothing once no migration is in flight', () => {
		expect(migrationHoldsTab({ providerMigration: undefined }, 'plain-tab')).toBe(false);
	});
});
