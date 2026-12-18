/**
 * Tests for split Cue Policy & SusFactor IPC handlers (`PM-04`), synchronous
 * `callingLocalEffectActor()` enforcement before the first `await`,
 * `markDesktopOnlyChannel` registration, and WebSocket CLI-only guardrails.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createIpcMainHarness } from '../../helpers/mockElectron';

vi.mock('electron', async () => (await import('../../helpers/mockElectron')).createMockElectron());

import {
	CUE_POLICY_DESKTOP_ONLY_CHANNELS,
	CUE_POLICY_REMOTE_SAFE_CHANNELS,
	registerCuePolicyHandlers,
} from '../../../main/ipc/handlers/cue-policy';
import {
	__resetDesktopOnlyChannelsForTests,
	isDesktopOnlyChannel,
} from '../../../main/ipc/desktop-only-channels';
import {
	callingLocalEffectActor,
	runWithLocalEffectActor,
} from '../../../main/enterprise/local-effects-policy';
import { createCuePolicyServiceForDataDir } from '../../../main/cue/policy/cue-policy-runtime';
import type { CuePolicyService } from '../../../main/cue/policy/cue-policy-service';
import {
	CUE_POLICY_CLI_ONLY_WS_TYPES,
	handleCuePolicyMessage,
} from '../../../main/web-server/handlers/messageHandlers/cue';
import type { MessageHandlerContext } from '../../../main/web-server/handlers/messageHandlers/types';
import type { WebClient, WebClientMessage } from '../../../main/web-server/types';

const ipc = createIpcMainHarness(ipcMain);
const invokeHandlers = ipc.handlers;

let tmpDir: string;
let policyService: CuePolicyService;
let disposeService: () => Promise<void>;

beforeEach(async () => {
	ipc.clear();
	__resetDesktopOnlyChannelsForTests();
	tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-policy-ipc-')));
	const runtime = await createCuePolicyServiceForDataDir({
		dataDir: tmpDir,
		useWorker: false,
		allowLocalFileFallback: true,
	});
	policyService = runtime.service;
	disposeService = runtime.dispose;
});

afterEach(async () => {
	await disposeService();
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Cue Policy split IPC handlers & callingLocalEffectActor (PM-04)', () => {
	it('registers all remote-safe and desktop-only channels and marks desktop-only channels', () => {
		registerCuePolicyHandlers({ getPolicyService: () => policyService });

		for (const ch of CUE_POLICY_REMOTE_SAFE_CHANNELS) {
			expect(invokeHandlers.has(ch)).toBe(true);
			expect(isDesktopOnlyChannel(ch)).toBe(false);
		}
		for (const ch of CUE_POLICY_DESKTOP_ONLY_CHANNELS) {
			expect(invokeHandlers.has(ch)).toBe(true);
			expect(isDesktopOnlyChannel(ch)).toBe(true);
		}
	});

	it.each([
		['cuePolicy:grantWaiver', [{ policyId: 'cue.risk.shell-untrusted-payload', scope: 'once' }]],
		[
			'cuePolicy:batchGrantWaivers',
			[{ requests: [{ policyId: 'cue.risk.shell-untrusted-payload', scope: 'once' }] }],
		],
		['cuePolicy:revokeAllWaivers', [{}]],
		[
			'cuePolicy:approveEscalation',
			[{ escalationId: 'esc-1', correlationToken: 'tok-1', scope: 'once' }],
		],
		['cuePolicy:setPreset', [{ preset: 'power-user' }]],
		['cueSusFactor:allowBlock', [{ subscriptionId: 'sub-1', contentHash: 'abc' }]],
		['cueSusFactor:dismissBlock', [{ subscriptionId: 'sub-1', contentHash: 'abc' }]],
	])(
		'rejects %s synchronously BEFORE first await when actor is non-desktop',
		async (channel, args) => {
			const getPolicyService = vi.fn(() => policyService);
			const approveEscalation = vi.fn();
			const allowBlock = vi.fn();
			const dismissBlock = vi.fn();

			registerCuePolicyHandlers({
				getPolicyService,
				getEscalationGate: () => ({
					listPending: vi.fn(async () => []),
					approveEscalation,
					abortEscalation: vi.fn(),
				}),
				getSusFactorAdapter: () => ({
					listBlocks: vi.fn(async () => []),
					allowBlock,
					dismissBlock,
				}),
			});

			const handler = invokeHandlers.get(channel)!;

			// 1. Browser actor via AsyncLocalStorage
			await expect(
				runWithLocalEffectActor({ actor: 'browser', clientId: 'web-1', userId: 'u1' }, () =>
					handler({}, ...args)
				)
			).rejects.toMatchObject({ code: 'CUE_REMOTE_ACTOR_FORBIDDEN' });

			// 2. CLI actor via AsyncLocalStorage (must use dedicated WS route, not desktop-only IPC)
			await expect(
				runWithLocalEffectActor({ actor: 'cli', clientId: 'cli-1' }, () => handler({}, ...args))
			).rejects.toMatchObject({ code: 'CUE_REMOTE_ACTOR_FORBIDDEN' });

			// 3. Fallback synthetic bridge event without AsyncLocalStorage
			await expect(handler({ type: 'bridge', clientId: 'web-2' }, ...args)).rejects.toMatchObject({
				code: 'CUE_REMOTE_ACTOR_FORBIDDEN',
			});

			// Synchronous actor guard fired BEFORE awaiting service or adapters!
			expect(getPolicyService).not.toHaveBeenCalled();
			expect(approveEscalation).not.toHaveBeenCalled();
			expect(allowBlock).not.toHaveBeenCalled();
			expect(dismissBlock).not.toHaveBeenCalled();
		}
	);

	it('allows desktop actor on Desktop/CLI-only channels and preserves actorSurface=desktop-ui', async () => {
		const onPresetChanged = vi.fn();
		registerCuePolicyHandlers({ getPolicyService: () => policyService, onPresetChanged });

		const setPreset = invokeHandlers.get('cuePolicy:setPreset')!;
		const presetState = (await setPreset({}, { preset: 'strict' })) as { preset: string };
		expect(presetState.preset).toBe('strict');
		expect(onPresetChanged).toHaveBeenCalledTimes(1);
		expect(onPresetChanged).toHaveBeenCalledWith(expect.objectContaining({ preset: 'strict' }));

		const grantWaiver = invokeHandlers.get('cuePolicy:grantWaiver')!;
		const waiver = (await grantWaiver(
			{},
			{
				policyId: 'cue.risk.shell-untrusted-payload',
				scope: 'once',
				subscriptionName: 'hook-shell',
			}
		)) as { actorSurface: string; policyId: string; waiverId: string };
		expect(waiver.actorSurface).toBe('desktop-ui');
		expect(waiver.policyId).toBe('cue.risk.shell-untrusted-payload');
	});

	it('forwards sessionId through cuePolicy:evaluateConfig so session-bound waivers match consistently', async () => {
		registerCuePolicyHandlers({ getPolicyService: () => policyService });

		const evaluateConfig = invokeHandlers.get('cuePolicy:evaluateConfig')!;
		const grantWaiver = invokeHandlers.get('cuePolicy:grantWaiver')!;
		const yamlText = [
			'subscriptions:',
			'  - name: pr-shell',
			'    event: github.pull_request',
			'    action: command',
			'    command:',
			'      mode: shell',
			'      shell: npm test',
		].join('\n');

		const initial = (await evaluateConfig(
			{},
			{ yamlText, projectRoot: tmpDir, sessionId: 'sess-ipc-1', chokePoint: 'config-save' }
		)) as {
			ok: boolean;
			violations: Array<{ policyId: string; sessionId?: string; subscriptionHash?: string }>;
		};
		expect(initial.ok).toBe(false);
		expect(initial.violations).toHaveLength(1);
		expect(initial.violations[0].sessionId).toBe('sess-ipc-1');

		await grantWaiver(
			{},
			{
				policyId: initial.violations[0].policyId,
				scope: 'subscription',
				projectRoot: tmpDir,
				sessionId: 'sess-ipc-1',
				subscriptionName: 'pr-shell',
				subscriptionHash: initial.violations[0].subscriptionHash,
			}
		);

		const matched = (await evaluateConfig(
			{},
			{ yamlText, projectRoot: tmpDir, sessionId: 'sess-ipc-1', chokePoint: 'config-save' }
		)) as { ok: boolean; violations: unknown[]; appliedWaivers: Array<{ policyId: string }> };
		expect(matched.ok).toBe(true);
		expect(matched.violations).toHaveLength(0);
		expect(matched.appliedWaivers).toHaveLength(1);

		const wrongSession = (await evaluateConfig(
			{},
			{ yamlText, projectRoot: tmpDir, sessionId: 'sess-ipc-2', chokePoint: 'config-save' }
		)) as { ok: boolean; violations: unknown[] };
		expect(wrongSession.ok).toBe(false);
		expect(wrongSession.violations).toHaveLength(1);
	});

	it('restricts cuePolicy:grantTier1Waiver to Tier 1 only and attributes remote actor as web-desktop', async () => {
		registerCuePolicyHandlers({ getPolicyService: () => policyService });
		const grantTier1 = invokeHandlers.get('cuePolicy:grantTier1Waiver')!;

		// Tier 1 succeeds from browser
		const tier1 = (await runWithLocalEffectActor(
			{ actor: 'browser', clientId: 'web-1', userId: 'alice' },
			() =>
				grantTier1(
					{},
					{
						policyId: 'cue.guard.max-concurrent',
						scope: 'once',
						overrideValue: 6,
					}
				)
		)) as { tier: number; actorSurface: string; actorId?: string };
		expect(tier1.tier).toBe(1);
		expect(tier1.actorSurface).toBe('web-desktop');
		expect(tier1.actorId).toBe('alice');

		// Tier 2 rejected on grantTier1Waiver
		await expect(
			runWithLocalEffectActor({ actor: 'browser', clientId: 'web-1' }, () =>
				grantTier1(
					{},
					{
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'once',
					}
				)
			)
		).rejects.toMatchObject({ code: 'CUE_REMOTE_ACTOR_FORBIDDEN' });

		// Tier 0 rejected with CUE_SAFETY_FLOOR_VIOLATION
		await expect(
			grantTier1({}, { policyId: 'cue.floor.path-containment', scope: 'once' })
		).rejects.toMatchObject({ code: 'CUE_SAFETY_FLOOR_VIOLATION' });
	});

	it('ignores caller-supplied actorId on bridge/web calls to grantTier1Waiver and abortEscalation', async () => {
		const abortEscalation = vi.fn(async (opts: { actorId?: string; actorSurface: string }) => ({
			ok: true as const,
			escalationId: 'esc-1',
			status: 'aborted' as const,
			actorId: opts.actorId,
		}));
		registerCuePolicyHandlers({
			getPolicyService: () => policyService,
			getEscalationGate: () => ({
				listPending: vi.fn(async () => []),
				approveEscalation: vi.fn(),
				abortEscalation,
			}),
		});

		const grantTier1 = invokeHandlers.get('cuePolicy:grantTier1Waiver')!;
		const abortHandler = invokeHandlers.get('cuePolicy:abortEscalation')!;

		// Browser caller attempts to spoof actorId: 'spoofed-admin' -> MUST record authenticated 'alice'.
		const waiver = (await runWithLocalEffectActor(
			{ actor: 'browser', clientId: 'web-9', userId: 'alice' },
			() =>
				grantTier1(
					{},
					{
						policyId: 'cue.guard.max-concurrent',
						scope: 'once',
						overrideValue: 6,
						actorId: 'spoofed-admin',
					}
				)
		)) as { actorId?: string; actorSurface: string };
		expect(waiver.actorSurface).toBe('web-desktop');
		expect(waiver.actorId).toBe('alice');

		// Browser caller without userId/clientId still cannot spoof actorId.
		const anonWaiver = (await runWithLocalEffectActor({ actor: 'browser' }, () =>
			grantTier1(
				{},
				{
					policyId: 'cue.guard.max-concurrent',
					scope: 'once',
					overrideValue: 6,
					actorId: 'spoofed-admin',
				}
			)
		)) as { actorId?: string };
		expect(anonWaiver.actorId).toBeUndefined();

		// abortEscalation over bridge also ignores payload actorId and uses authenticated context.
		await runWithLocalEffectActor({ actor: 'browser', clientId: 'web-9', userId: 'bob' }, () =>
			abortHandler(
				{},
				{
					escalationId: 'esc-1',
					correlationToken: 'tok-1',
					actorId: 'spoofed-admin',
				}
			)
		);
		expect(abortEscalation).toHaveBeenCalledWith(
			expect.objectContaining({
				actorSurface: 'web-desktop',
				actorId: 'bob',
			})
		);

		// Local desktop caller retains its explicit label if supplied.
		const desktopWaiver = (await grantTier1(
			{},
			{
				policyId: 'cue.guard.max-concurrent',
				scope: 'once',
				overrideValue: 6,
				actorId: 'desktop-operator',
			}
		)) as { actorId?: string; actorSurface: string };
		expect(desktopWaiver.actorSurface).toBe('desktop-ui');
		expect(desktopWaiver.actorId).toBe('desktop-operator');
	});

	it('captures callingLocalEffectActor shape accurately across desktop, browser, and cli', () => {
		expect(callingLocalEffectActor()).toEqual({ actor: 'desktop' });
		expect(
			runWithLocalEffectActor({ actor: 'browser', clientId: 'c1', userId: 'u1' }, () =>
				callingLocalEffectActor()
			)
		).toEqual({ actor: 'browser', clientId: 'c1', userId: 'u1' });
		expect(
			runWithLocalEffectActor({ actor: 'cli', clientId: 'cli-1' }, () => callingLocalEffectActor())
		).toEqual({ actor: 'cli', clientId: 'cli-1' });
	});
});

describe('Cue Policy WebSocket message handler', () => {
	function makeWsContext(cuePolicyAction = vi.fn(async () => ({ ok: true }))) {
		const sent: Array<Record<string, unknown>> = [];
		const ctx = {
			send: (_client: WebClient, payload: Record<string, unknown>) => {
				sent.push(payload);
			},
			callbacks: {
				cuePolicyAction,
			},
		} as unknown as MessageHandlerContext;
		return { ctx, sent, cuePolicyAction };
	}

	it.each([...CUE_POLICY_CLI_ONLY_WS_TYPES])(
		'refuses CLI-only WS action %s for non-CLI remote browser clients',
		(action) => {
			const { ctx, sent, cuePolicyAction } = makeWsContext();
			const browserClient = { id: 'web-99', cli: false } as unknown as WebClient;
			handleCuePolicyMessage(ctx, browserClient, {
				type: action,
				requestId: 'req-1',
			} as unknown as WebClientMessage);

			expect(cuePolicyAction).not.toHaveBeenCalled();
			expect(sent).toHaveLength(1);
			expect(sent[0]).toMatchObject({
				type: `${action}_result`,
				ok: false,
				code: 'CUE_REMOTE_ACTOR_FORBIDDEN',
				requestId: 'req-1',
			});
		}
	);

	it('permits CLI-only WS actions for authenticated local maestro-cli clients', async () => {
		const { ctx, sent, cuePolicyAction } = makeWsContext(vi.fn(async () => ({ preset: 'strict' })));
		const cliClient = { id: 'cli-42', cli: true } as unknown as WebClient;
		handleCuePolicyMessage(ctx, cliClient, {
			type: 'cue_policy_preset_set',
			preset: 'strict',
			requestId: 'req-2',
		} as unknown as WebClientMessage);

		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(cuePolicyAction).toHaveBeenCalledWith(
			'cue_policy_preset_set',
			expect.objectContaining({ preset: 'strict' }),
			{ cli: true, clientId: 'cli-42' }
		);
		expect(sent[0]).toMatchObject({
			type: 'cue_policy_preset_set_result',
			ok: true,
			data: { preset: 'strict' },
			requestId: 'req-2',
		});
	});
});
