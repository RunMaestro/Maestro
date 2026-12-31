import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../../../shared/canonicalJson';
import { formatCount } from '../../../shared/formatters';
import { TRANSLATION_HOLD_REASON_MAX_CHARS } from '../../../shared/maestro-lib/translation/limitations';
import { translationArtifact } from '../../../shared/maestro-lib/translation/identity';
import { projectResourceDefinition } from '../../../shared/maestro-lib/translation/resources';
import {
	migrationHoldsTab,
	pendingTranslationSource,
	prepareTabForSend,
	TranslationSendHeldError,
} from '../../../shared/maestro-lib/translation/send';
import {
	commitTranslationSession,
	type TranslatableSession,
} from '../../../shared/maestro-lib/translation/session';
import type {
	TranslationPlan,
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
	const translate = vi.fn(async (request: TranslationRequest) => {
		if (request.action === 'plan') return { success: true, plan };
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
	};
	const accept = () => {
		session.providerMigration = {
			operationId: 'previous',
			destination: 'codex',
			state: 'committed',
			verification: 'verified',
			acceptedDirections: [
				{
					source: plan.source.provider,
					destination: plan.destination.provider,
					sourceVersion: plan.source.version,
					destinationVersion: plan.destination.version,
					warnings: plan.limitations.filter((l) => l.severity === 'warning').map(canonicalJson),
				},
			],
		};
	};
	return { session, plan, host, accept };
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
	it.each(['warning', 'block'] as const)('holds a new %s without importing', async (severity) => {
		const { session, host, plan } = scenario();
		plan.limitations = [{ code: 'new-limit', severity, message: 'Needs review' }];
		const held = await prepareTabForSend('tab', 'codex', host).then(
			() => undefined,
			(error: unknown) => error
		);
		expect(held).toBeInstanceOf(TranslationSendHeldError);
		// The reason names what needs review, so the user is not left guessing.
		expect((held as Error).message).toContain('new-limit: Needs review');
		expect(host.translate).toHaveBeenCalledTimes(1);
		expect(session.aiTabs[0].agentSessionId).toBeNull();
		expect(host.onProgress).toHaveBeenLastCalledWith(undefined);
	});
	describe('nothing converts between the two providers', () => {
		const NO_CONVERTER = [
			{
				code: 'unsupported-provider',
				severity: 'block' as const,
				message: 'No translation adapter for antigravity.',
			},
			{
				code: 'unsupported-direction',
				severity: 'block' as const,
				message: 'No declared translation contract.',
			},
		];
		function unsupported() {
			const s = scenario();
			s.session.toolType = 'antigravity';
			s.plan.destination.provider = 'antigravity';
			s.plan.status = 'blocked';
			s.plan.limitations = [...NO_CONVERTER];
			return s;
		}
		it('asks how the tab continues instead of for a review that cannot pass', async () => {
			const { host } = unsupported();
			const held = await prepareTabForSend('tab', 'antigravity', host).catch((e: unknown) => e);
			expect(held).toBeInstanceOf(TranslationSendHeldError);
			expect(held).toMatchObject({ unsupported: true, deferred: false });
			expect((held as Error).message).toContain('cannot be converted for Antigravity');
			expect((held as Error).message).not.toContain('Review context translation');
			expect(host.translate).toHaveBeenCalledTimes(1);
		});
		it('names a block that says more, such as a version to update', async () => {
			const { host, plan } = unsupported();
			plan.limitations.push({
				code: 'unsupported-version',
				severity: 'block',
				message: 'Update Claude Code.',
			});
			await expect(prepareTabForSend('tab', 'antigravity', host)).rejects.toThrow(
				'Update Claude Code.'
			);
		});
		it('keeps the choice at the end of an oversized reason', async () => {
			const { host, plan } = unsupported();
			for (let i = 0; i < 500; i++)
				plan.limitations.push({
					code: `code-${i}`,
					severity: 'block',
					message: 'word '.repeat(500),
				});
			const held = await prepareTabForSend('tab', 'antigravity', host).catch((e: unknown) => e);
			expect((held as Error).message.length).toBeLessThanOrEqual(TRANSLATION_HOLD_REASON_MAX_CHARS);
			expect((held as Error).message).toMatch(/or start fresh\.$/);
		});
		it('sends fresh, planning nothing, once the user chose to continue there', async () => {
			const { host, session } = unsupported();
			session.aiTabs[0].translationDeclinedFor = 'antigravity';
			expect(await prepareTabForSend('tab', 'antigravity', host)).toBeUndefined();
			expect(host.translate).not.toHaveBeenCalled();
			// The choice covers that provider alone.
			expect(pendingTranslationSource(session, 'tab', 'opencode')).toBe('claude-code');
		});
		it('sends when plain-text context already waits for this provider, and only this one', async () => {
			const { host, session } = unsupported();
			const handoff = { fromProvider: 'claude-code' as const, context: 'earlier turns' };
			session.aiTabs[0].pendingProviderHandoff = { ...handoff, toProvider: 'antigravity' };
			expect(await prepareTabForSend('tab', 'antigravity', host)).toBeUndefined();
			session.aiTabs[0].pendingProviderHandoff = { ...handoff, toProvider: 'opencode' };
			await expect(prepareTabForSend('tab', 'antigravity', host)).rejects.toMatchObject({
				unsupported: true,
			});
		});
		it('keeps the review for a block a review can explain', async () => {
			const { host, plan } = scenario();
			plan.status = 'blocked';
			plan.limitations = [{ code: 'truncated-history', severity: 'block', message: 'Truncated.' }];
			await expect(prepareTabForSend('tab', 'codex', host)).rejects.toMatchObject({
				unsupported: false,
			});
		});
	});
	it('never holds a send on advisory warnings, even with no consent on record', async () => {
		// The 2026-12-21 repro: a Codex -> Claude swap after a CLI update parked the first send.
		const { session, host, plan } = scenario();
		plan.limitations = [
			{ code: 'untested-version', severity: 'warning', message: 'codex 0.179.0 is untested.' },
			{ code: 'unverified-native-resume', severity: 'warning', message: 'Unverified.' },
			{ code: 'native-project-memory-unavailable', severity: 'warning', message: 'Excluded.' },
			{ code: 'linked-resource-target', severity: 'warning', message: 'Archived as a link.' },
			{ code: 'instruction-semantics-unverified', severity: 'warning', message: 'Distinct.' },
		];
		expect(session.providerMigration).toBeUndefined();
		expect(await prepareTabForSend('tab', 'codex', host)).toBe('translated');
		expect(host.translate).toHaveBeenCalledTimes(2);
	});
	it('never holds a send because the project has skills, and still lists them', async () => {
		// The 2026-12-30 repro: a Codex -> Claude send held on `skill-runtime-bindings (6)` alone.
		const { host, plan } = scenario();
		plan.limitations = ['one', 'two'].flatMap(
			(name) =>
				projectResourceDefinition(
					translationArtifact(
						'skill',
						`/source/${name}/SKILL.md`,
						`.claude/skills/${name}/SKILL.md`,
						Buffer.from(`---\nname: ${name}\ndescription: Portable\n---\nBody`)
					),
					'codex'
				).limitations
		);
		expect(plan.limitations.map(({ code, severity }) => [code, severity])).toEqual([
			['skill-runtime-bindings', 'warning'],
			['skill-runtime-bindings', 'warning'],
		]);
		expect(await prepareTabForSend('tab', 'codex', host)).toBe('translated');
		// A send never asks to install resources, so no skill file is written for it to accept.
		for (const [request] of host.translate.mock.calls)
			expect(request).not.toHaveProperty('projectResourcesIntoRepo');
	});
	it('groups a limitation repeated for every record into one counted line', async () => {
		// Bench Lab, 2026-12: 10,063 unreadable records made a 925,190-character queued card.
		const { host, plan } = scenario();
		plan.status = 'blocked';
		plan.limitations = [
			...Array.from({ length: 10_063 }, (_, i) => ({
				code: 'malformed-native-record',
				severity: 'block' as const,
				message: `Native record ${i + 1} cannot be parsed.`,
			})),
			{ code: 'uncertified-payload', severity: 'warning', message: 'Uncovered payload.' },
		];
		const held = await prepareTabForSend('tab', 'codex', host).catch((error: unknown) => error);
		expect((held as Error).message.split('\n')).toEqual([
			'Review context translation before sending this message.',
			`malformed-native-record (${formatCount(10_063)}): Native record 1 cannot be parsed.`,
			'uncertified-payload: Uncovered payload.',
		]);
		// The review still gets every one of them.
		expect((held as TranslationSendHeldError).report?.plan?.limitations).toHaveLength(10_064);
	});
	it('bounds a hold with many codes or one endless error', async () => {
		const { host, plan } = scenario();
		plan.status = 'blocked';
		plan.limitations = Array.from({ length: 500 }, (_, i) => ({
			code: `code-${i}`,
			severity: 'block' as const,
			message: 'word '.repeat(500),
		}));
		const held = await prepareTabForSend('tab', 'codex', host).catch((error: unknown) => error);
		expect((held as Error).message.length).toBeLessThanOrEqual(TRANSLATION_HOLD_REASON_MAX_CHARS);
		expect((held as Error).message).toContain('code-1: ');
		expect(new TranslationSendHeldError('x'.repeat(900_000)).message.length).toBe(
			TRANSLATION_HOLD_REASON_MAX_CHARS
		);
	});
	it('names only the limitations that hold a send, not the advisory ones beside them', async () => {
		const { host, plan } = scenario();
		plan.limitations = [
			{ code: 'untested-version', severity: 'warning', message: 'Untested.' },
			{ code: 'uncertified-payload', severity: 'warning', message: 'Uncovered payload.' },
		];
		const held = await prepareTabForSend('tab', 'codex', host).catch((error: unknown) => error);
		expect(held).toBeInstanceOf(TranslationSendHeldError);
		expect((held as Error).message).toContain('uncertified-payload: Uncovered payload.');
		expect((held as Error).message).not.toContain('untested-version');
	});
	it('reuses exact accepted warnings for this direction and version, ignoring new info', async () => {
		const { host, plan, accept } = scenario();
		plan.limitations = [{ code: 'unverified', severity: 'warning', message: 'Not certified' }];
		accept();
		plan.limitations.push({ code: 'note', severity: 'info', message: 'New note' });
		expect(await prepareTabForSend('tab', 'codex', host)).toBe('translated');
	});
	it.each(['version', 'direction', 'warning'] as const)(
		'requires review for a changed %s',
		async (change) => {
			const { host, plan, accept, session } = scenario();
			plan.limitations = [{ code: 'unverified', severity: 'warning', message: 'Not certified' }];
			accept();
			if (change === 'version') plan.destination.version = '0.163.0';
			if (change === 'direction')
				session.providerMigration!.acceptedDirections![0].source = 'codex';
			if (change === 'warning') plan.limitations[0].message = 'Different consequence';
			await expect(prepareTabForSend('tab', 'codex', host)).rejects.toBeInstanceOf(
				TranslationSendHeldError
			);
			expect(host.translate).toHaveBeenCalledTimes(1);
		}
	);
	it('defers a busy source without extraction or interruption', async () => {
		const { host } = scenario();
		host.isBusy.mockReturnValue(true);
		await expect(prepareTabForSend('tab', 'codex', host)).rejects.toMatchObject({ deferred: true });
		expect(host.translate).not.toHaveBeenCalled();
	});
	it('uses a parked destination directly and leaves a fresh tab fresh', async () => {
		const { host, session } = scenario();
		expect(await prepareTabForSend('tab', 'claude-code', host)).toBe('source');
		session.aiTabs[0].providerSessions = {};
		expect(await prepareTabForSend('tab', 'codex', host)).toBeUndefined();
		expect(host.translate).not.toHaveBeenCalled();
	});
	// Pedsidian: one tab's deferred migration held every other tab's message as "needs review".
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
		it('waits, without a review hold, when this tab must translate too', async () => {
			const { host, session } = scenario();
			deferOn(session, 'other-tab');
			await expect(prepareTabForSend('tab', 'codex', host)).rejects.toMatchObject({
				deferred: true,
				message: 'Waiting for another tab to finish its context translation.',
			});
			expect(host.translate).not.toHaveBeenCalled();
		});
		it('sends at once when this tab has nothing to translate', async () => {
			const { host, session } = scenario();
			deferOn(session, 'other-tab');
			expect(await prepareTabForSend('tab', 'claude-code', host)).toBe('source');
		});
		it('still holds every tab for review while a migration is staged or needs recovery', async () => {
			const { host, session } = scenario();
			deferOn(session, 'other-tab');
			session.providerMigration!.state = 'recovery-required';
			await expect(prepareTabForSend('tab', 'claude-code', host)).rejects.toMatchObject({
				deferred: false,
			});
		});
	});
	it('holds ambiguous parked sources', async () => {
		const { host, session } = scenario();
		session.aiTabs[0].providerSessions!.opencode = { agentSessionId: 'other-branch' };
		const held = await prepareTabForSend('tab', 'codex', host).catch((error: unknown) => error);
		expect((held as Error).message).toContain('Multiple parked');
		// No review can pick a source either, so it offers the same choice.
		expect(held).toMatchObject({ unsupported: true });
		expect(host.translate).not.toHaveBeenCalled();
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
			})
		).rejects.toMatchObject({ deferred: true });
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
