/**
 * Tests for the shared Cue run router (`cue-run-router.ts`): one path from a
 * fired subscription to its executor, used by both the desktop app and the
 * standalone runner. Every executor is a mock passed through the deps, which
 * is also how production wires them.
 */

import { describe, it, expect, vi } from 'vitest';
import {
	executeCueRunAction,
	type CueRunActionDeps,
	type CueRunSessionRecord,
	type OnCueRunParams,
} from '../../../main/cue/cue-run-router';
import type { CueRunResult } from '../../../shared/cue/contracts';

const SESSION: CueRunSessionRecord = {
	id: 'agent-1',
	name: 'Builder',
	toolType: 'claude-code',
	cwd: '/work/cwd',
	projectRoot: '/work/project',
	fullPath: '/work/full',
	autoRunFolderPath: '/work/project/autorun',
	sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-7' },
	customModel: 'opus',
};

function fakeResult(runId: string): CueRunResult {
	return { runId, subscriptionName: 'sub', status: 'completed' } as unknown as CueRunResult;
}

function makeDeps(overrides: Partial<CueRunActionDeps> = {}) {
	const deps = {
		executeCuePrompt: vi.fn(async (c: { runId: string }) => fakeResult(c.runId)),
		executeCueShell: vi.fn(async (c: { runId: string }) => fakeResult(c.runId)),
		executeCueCli: vi.fn(async (c: { runId: string }) => fakeResult(c.runId)),
		stopCueRun: vi.fn(() => true),
		findSession: vi.fn((id: string) => (id === SESSION.id ? SESSION : undefined)),
		resolveAgentPath: vi.fn(async () => '/detected/claude'),
		sshStore: { getSshRemotes: () => [] },
		getAgentConfigValues: vi.fn(() => ({}) as Record<string, unknown>),
		onLog: vi.fn(),
		getConductorProfile: vi.fn(() => 'I am the conductor'),
		onNotify: vi.fn(async (p: { runId: string }) => fakeResult(p.runId)),
		reportAuthFailure: vi.fn(async () => {}),
		...overrides,
	};
	return deps as unknown as CueRunActionDeps & typeof deps;
}

function params(overrides: Partial<OnCueRunParams> = {}): OnCueRunParams {
	return {
		runId: 'run-1',
		sessionId: SESSION.id,
		prompt: 'do the thing',
		subscriptionName: 'nightly',
		event: { type: 'time.heartbeat' } as OnCueRunParams['event'],
		timeoutMs: 60_000,
		...overrides,
	};
}

describe('executeCueRunAction', () => {
	it('throws when the target session is gone', async () => {
		const deps = makeDeps();
		await expect(executeCueRunAction(deps, params({ sessionId: 'missing' }))).rejects.toThrow(
			'Cue target session not found: missing'
		);
	});

	it('routes notify through onNotify with agent_id and the resolved message', async () => {
		const deps = makeDeps();
		await executeCueRunAction(
			deps,
			params({ action: 'notify', notify: { message: '  heads up  ', sticky: true } as never })
		);

		expect(deps.onNotify).toHaveBeenCalledTimes(1);
		const call = deps.onNotify.mock.calls[0][0] as Record<string, any>;
		expect(call.subscription.agent_id).toBe(SESSION.id);
		expect(call.agentId).toBe(SESSION.id);
		expect(call.message).toBe('heads up');
		expect(call.sticky).toBe(true);
		expect(call.title).toBe('Builder');
		expect(call.session.cwd).toBe('/work/project');
		expect(deps.executeCuePrompt).not.toHaveBeenCalled();
	});

	it('falls back to the prompt when notify carries no message', async () => {
		const deps = makeDeps();
		await executeCueRunAction(deps, params({ action: 'notify' }));
		expect((deps.onNotify.mock.calls[0][0] as Record<string, any>).message).toBe('do the thing');
	});

	it('runs a shell command with SSH config and the template context', async () => {
		const deps = makeDeps();
		await executeCueRunAction(
			deps,
			params({ action: 'command', command: { mode: 'shell', shell: 'echo hi' } as never })
		);

		expect(deps.executeCueShell).toHaveBeenCalledTimes(1);
		const call = deps.executeCueShell.mock.calls[0][0] as Record<string, any>;
		expect(call.shellCommand).toBe('echo hi');
		expect(call.projectRoot).toBe('/work/project');
		expect(call.sshRemoteConfig).toEqual(SESSION.sessionSshRemoteConfig);
		expect(call.sshStore).toBe(deps.sshStore);
		expect(call.templateContext.conductorProfile).toBe('I am the conductor');
		expect(deps.executeCueCli).not.toHaveBeenCalled();
	});

	it('runs a maestro-cli command locally, without SSH config', async () => {
		const deps = makeDeps();
		const cli = { command: 'send', target: 'agent-2' };
		await executeCueRunAction(
			deps,
			params({ action: 'command', command: { mode: 'cli', cli } as never })
		);

		expect(deps.executeCueCli).toHaveBeenCalledTimes(1);
		const call = deps.executeCueCli.mock.calls[0][0] as Record<string, any>;
		expect(call.cli).toBe(cli);
		expect(call).not.toHaveProperty('sshRemoteConfig');
		expect(deps.executeCueShell).not.toHaveBeenCalled();
	});

	it('refuses a command action with no command payload', async () => {
		const deps = makeDeps();
		await expect(executeCueRunAction(deps, params({ action: 'command' }))).rejects.toThrow(
			`has action='command' but no command payload`
		);
	});

	it('runs a prompt with the agent overrides and reports auth failures with the remote id', async () => {
		const deps = makeDeps();
		const result = await executeCueRunAction(deps, params());

		expect(result.runId).toBe('run-1');
		const call = deps.executeCuePrompt.mock.calls[0][0] as Record<string, any>;
		expect(call.promptPath).toBe('do the thing');
		expect(call.toolType).toBe('claude-code');
		expect(call.customPath).toBeUndefined();
		expect(deps.resolveAgentPath).not.toHaveBeenCalled();
		expect(call.customModel).toBe('opus');
		expect(call.templateContext.session.fullPath).toBe('/work/full');
		expect(deps.reportAuthFailure).toHaveBeenCalledWith(result, 'claude-code', 'remote-7');
	});

	it('hands the agent New Session Message to the prompt executor', async () => {
		// Each Cue prompt run starts a new provider session, so the executor
		// prefixes this onto the prompt. Dropping it here is how the field once
		// reached only the desktop's inline copy of this routing.
		const withMessage = { ...SESSION, newSessionMessage: 'Read AGENTS.md first.' };
		const deps = makeDeps({ findSession: vi.fn(() => withMessage) });
		await executeCueRunAction(deps, params());

		const call = deps.executeCuePrompt.mock.calls[0][0] as Record<string, any>;
		expect(call.session.newSessionMessage).toBe('Read AGENTS.md first.');
	});

	it('prefers the configured customPath over the detector', async () => {
		// A local agent: the provider-level path names a file on this machine, so
		// over SSH it never reaches the remote (covered by the SSH cases below).
		const localSession = { ...SESSION, sessionSshRemoteConfig: { enabled: false, remoteId: null } };
		const deps = makeDeps({
			findSession: vi.fn(() => localSession),
			getAgentConfigValues: vi.fn(() => ({ customPath: '/custom/claude' })),
		});
		await executeCueRunAction(deps, params());
		expect((deps.executeCuePrompt.mock.calls[0][0] as Record<string, any>).customPath).toBe(
			'/custom/claude'
		);
		expect(deps.resolveAgentPath).not.toHaveBeenCalled();
	});

	it('omits the remote id from the auth report while SSH is disabled', async () => {
		const deps = makeDeps({
			findSession: vi.fn(() => ({
				...SESSION,
				sessionSshRemoteConfig: { enabled: false, remoteId: 'remote-7' },
			})),
		});
		const result = await executeCueRunAction(deps, params());
		expect(deps.reportAuthFailure).toHaveBeenCalledWith(result, 'claude-code', undefined);
	});

	it('threads isServerMode into prompt and shell runs', async () => {
		const deps = makeDeps({ isServerMode: true });
		await executeCueRunAction(deps, params());
		await executeCueRunAction(
			deps,
			params({ action: 'command', command: { mode: 'shell', shell: 'env' } as never })
		);
		expect((deps.executeCuePrompt.mock.calls[0][0] as Record<string, any>).isServerMode).toBe(true);
		expect((deps.executeCueShell.mock.calls[0][0] as Record<string, any>).isServerMode).toBe(true);
	});

	it('reads the conductor profile on every run rather than once', async () => {
		let profile = 'first';
		const deps = makeDeps({ getConductorProfile: vi.fn(() => profile) });

		await executeCueRunAction(deps, params({ runId: 'a' }));
		profile = 'second';
		await executeCueRunAction(deps, params({ runId: 'b' }));

		expect(deps.getConductorProfile).toHaveBeenCalledTimes(2);
		const [first, second] = deps.executeCuePrompt.mock.calls.map(
			(c) => (c[0] as Record<string, any>).templateContext.conductorProfile
		);
		expect(first).toBe('first');
		expect(second).toBe('second');
	});
});

describe.each(['injected resolver', 'legacy detector'] as const)(
	'executeCueRunAction SSH paths with %s',
	(callbackMode) => {
		it.each([
			[
				'session precedence',
				' ~/Session Tools/grok ',
				'/remote/Provider Tools/grok',
				' ~/Session Tools/grok ',
			],
			// The provider path names a LOCAL file, so it never reaches the remote.
			['provider path stays local', undefined, '/local/Provider Tools/grok', undefined],
			['no overrides', undefined, undefined, undefined],
			['empty overrides', '', '', undefined],
		] as const)(
			'%s bypasses local callbacks at the executor handoff',
			async (_label, sessionPath, providerPath, expectedPath) => {
				const session: CueRunSessionRecord = {
					...SESSION,
					toolType: 'grok',
					customPath: sessionPath,
					customModel: 'grok-4.3',
					customArgs: '--fixture-route selected',
					customEnvVars: { GROK_HOME: '/remote/Account One', FIXTURE_SCOPE: 'session' },
				};
				const agentConfigValues = {
					customPath: providerPath,
					customEnvVars: { GROK_HOME: '/remote/Provider Account' },
				};
				const resolveAgentBinary = vi.fn(async () => '/local/resolver/grok');
				const resolveAgentPath = vi.fn(async () => '/local/detector/grok');
				const deps = makeDeps({
					findSession: vi.fn(() => session),
					getAgentConfigValues: vi.fn(() => agentConfigValues),
					...(callbackMode === 'injected resolver' ? { resolveAgentBinary } : {}),
					resolveAgentPath,
				});
				const { signal } = new AbortController();
				const result = await executeCueRunAction(deps, params({ signal }));

				expect(result.runId).toBe('run-1');
				expect(resolveAgentBinary).not.toHaveBeenCalled();
				expect(resolveAgentPath).not.toHaveBeenCalled();
				expect(deps.executeCuePrompt).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						toolType: 'grok',
						customPath: expectedPath,
						customModel: session.customModel,
						customArgs: session.customArgs,
						customEnvVars: session.customEnvVars,
						agentConfigValues,
						projectRoot: session.projectRoot,
						sshRemoteConfig: session.sessionSshRemoteConfig,
						sshStore: deps.sshStore,
						signal,
						session: expect.objectContaining({ id: session.id, cwd: session.projectRoot }),
					})
				);
				expect(deps.reportAuthFailure).toHaveBeenCalledWith(result, 'grok', 'remote-7');
			}
		);
	}
);

describe('executeCueRunAction local executable callbacks', () => {
	it.each([undefined, { enabled: false, remoteId: 'remote-7' }])(
		'keeps the injected resolver authoritative with SSH config %j',
		async (sessionSshRemoteConfig) => {
			const session = { ...SESSION, sessionSshRemoteConfig, customPath: '~/Session Tools/claude' };
			const agentConfigValues = { customPath: '/local/Provider Tools/claude' };
			const resolveAgentBinary = vi.fn(async () => '/local/Resolved Tools/claude');
			const deps = makeDeps({
				findSession: vi.fn(() => session),
				getAgentConfigValues: vi.fn(() => agentConfigValues),
				resolveAgentBinary,
			});

			await executeCueRunAction(deps, params());

			expect(resolveAgentBinary).toHaveBeenCalledExactlyOnceWith({ session, agentConfigValues });
			expect(deps.resolveAgentPath).not.toHaveBeenCalled();
			expect(deps.executeCuePrompt).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ customPath: '/local/Resolved Tools/claude' })
			);
		}
	);

	it.each([undefined, '/local/Provider Tools/claude'])(
		'preserves legacy local provider override and detector fallback for %s',
		async (customPath) => {
			const deps = makeDeps({
				findSession: vi.fn(() => ({ ...SESSION, sessionSshRemoteConfig: undefined })),
				getAgentConfigValues: vi.fn(() => ({ customPath })),
			});

			await executeCueRunAction(deps, params());

			if (customPath) expect(deps.resolveAgentPath).not.toHaveBeenCalled();
			else expect(deps.resolveAgentPath).toHaveBeenCalledExactlyOnceWith('claude-code');
			expect(deps.executeCuePrompt).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ customPath: customPath ?? '/detected/claude' })
			);
		}
	);
});

describe('executeCueRunAction with a stopped run', () => {
	it.each([
		['prompt', {}],
		['shell command', { action: 'command', command: { mode: 'shell', shell: 'echo hi' } }],
		[
			'maestro-cli command',
			{ action: 'command', command: { mode: 'cli', cli: { command: 'send', target: 'x' } } },
		],
		['notify', { action: 'notify' }],
	] as const)(
		'hands no %s run to an executor once the signal is aborted',
		async (_label, extra) => {
			const deps = makeDeps();
			const controller = new AbortController();
			controller.abort();
			const result = await executeCueRunAction(
				deps,
				params({ ...(extra as Partial<OnCueRunParams>), signal: controller.signal })
			);
			expect(result).toMatchObject({ runId: 'run-1', status: 'stopped', sessionName: 'Builder' });
			expect(deps.executeCuePrompt).not.toHaveBeenCalled();
			expect(deps.executeCueShell).not.toHaveBeenCalled();
			expect(deps.executeCueCli).not.toHaveBeenCalled();
			expect(deps.onNotify).not.toHaveBeenCalled();
		}
	);

	it('stops a prompt run whose agent path probe was still pending', async () => {
		let finishProbe!: (path: string) => void;
		const deps = makeDeps({
			findSession: vi.fn(() => ({ ...SESSION, sessionSshRemoteConfig: undefined })),
			resolveAgentPath: vi.fn(
				() =>
					new Promise<string>((resolve) => {
						finishProbe = resolve;
					})
			),
		});
		const controller = new AbortController();
		const pending = executeCueRunAction(deps, params({ signal: controller.signal }));
		await vi.waitFor(() => expect(finishProbe).toBeTypeOf('function'));
		controller.abort();
		finishProbe('/detected/claude');
		expect((await pending).status).toBe('stopped');
		expect(deps.executeCuePrompt).not.toHaveBeenCalled();
	});

	it('stops an SSH run cancelled during canonical executable resolution', async () => {
		const resolveAgentBinary = vi.fn(async () => '/local/resolver/claude');
		const deps = makeDeps({ resolveAgentBinary });
		const controller = new AbortController();
		const pending = executeCueRunAction(deps, params({ signal: controller.signal }));
		// The canonical SSH resolver yields before handing the run to its executor.
		controller.abort();

		expect((await pending).status).toBe('stopped');
		expect(resolveAgentBinary).not.toHaveBeenCalled();
		expect(deps.resolveAgentPath).not.toHaveBeenCalled();
		expect(deps.executeCuePrompt).not.toHaveBeenCalled();
		expect(deps.reportAuthFailure).not.toHaveBeenCalled();
	});

	it('passes the signal on to every executor', async () => {
		const deps = makeDeps();
		const { signal } = new AbortController();
		await executeCueRunAction(deps, params({ signal }));
		await executeCueRunAction(
			deps,
			params({ signal, action: 'command', command: { mode: 'shell', shell: 'echo hi' } })
		);
		await executeCueRunAction(
			deps,
			params({
				signal,
				action: 'command',
				command: { mode: 'cli', cli: { command: 'send', target: 'x' } },
			})
		);
		expect(deps.executeCuePrompt).toHaveBeenCalledWith(expect.objectContaining({ signal }));
		expect(deps.executeCueShell).toHaveBeenCalledWith(expect.objectContaining({ signal }));
		expect(deps.executeCueCli).toHaveBeenCalledWith(expect.objectContaining({ signal }));
	});
});

describe('executeCueRunAction turn settings', () => {
	/** A deps bundle whose only agent is SESSION with the given overrides. */
	function depsForAgent(agent: Partial<CueRunSessionRecord>) {
		const record = { ...SESSION, ...agent };
		return makeDeps({
			findSession: vi.fn((id: string) => (id === record.id ? record : undefined)),
		});
	}

	function promptCall(deps: ReturnType<typeof makeDeps>) {
		return deps.executeCuePrompt.mock.calls[0][0] as Record<string, any>;
	}

	function modelLines(deps: ReturnType<typeof makeDeps>) {
		return deps.onLog.mock.calls.filter(([, message]) =>
			String(message).includes('"nightly" model:')
		);
	}

	it('resolves a tier to a model over the agent model, and logs the choice', async () => {
		const deps = makeDeps();
		await executeCueRunAction(deps, params({ turnSettings: { tier: 'low' } }));

		expect(promptCall(deps).customModel).toBe('haiku');
		expect(modelLines(deps)).toEqual([['cue', expect.stringContaining('(subscription)')]]);
	});

	it('keeps an agent tier target and gateway on the shared launch path', async () => {
		const deps = depsForAgent({
			gatewayUrl: 'http://localhost:8080',
			tierTargets: { low: { type: 'provider-model', model: 'sonnet' } },
		});
		await executeCueRunAction(deps, params({ turnSettings: { tier: 'low' } }));
		expect(promptCall(deps)).toMatchObject({
			customModel: 'sonnet',
			gatewayUrl: 'http://localhost:8080',
		});
	});

	it('resolves Auto only after prompt substitution and uses the resolved model', async () => {
		const deps = makeDeps({
			resolveAutoTurn: vi.fn(async () => ({ model: 'sonnet', warnings: [], notes: [] })),
		});
		await executeCueRunAction(deps, params({ turnSettings: { model: 'auto' } }));
		expect(deps.resolveAutoTurn).not.toHaveBeenCalled();
		const launch = await promptCall(deps).resolveLateTurn('substituted prompt');
		expect(deps.resolveAutoTurn).toHaveBeenCalledWith(
			expect.objectContaining({ prompt: 'substituted prompt' })
		);
		expect(launch.customModel).toBe('sonnet');
	});

	it('hands an exact model through verbatim over the agent model', async () => {
		const deps = makeDeps();
		await executeCueRunAction(deps, params({ turnSettings: { model: 'claude-sonnet-4-5' } }));

		expect(promptCall(deps).customModel).toBe('claude-sonnet-4-5');
	});

	it('applies effort over the agent effort and keeps the agent model', async () => {
		const deps = depsForAgent({ customEffort: 'low' });
		await executeCueRunAction(deps, params({ turnSettings: { effort: 'high' } }));

		const call = promptCall(deps);
		expect(call.customEffort).toBe('max');
		expect(call.customModel).toBe('opus');
	});

	it('keeps the agent model and effort when the subscription sets none', async () => {
		const deps = depsForAgent({ customEffort: 'medium' });
		await executeCueRunAction(deps, params());

		const call = promptCall(deps);
		expect(call.customModel).toBe('opus');
		expect(call.customEffort).toBe('medium');
		expect(modelLines(deps)).toEqual([]);
	});

	it('falls back to the agent model and warns when the provider has no tier table', async () => {
		const deps = depsForAgent({ toolType: 'copilot-cli', customModel: 'copilot-model' });
		await executeCueRunAction(deps, params({ turnSettings: { tier: 'high' } }));

		expect(promptCall(deps).customModel).toBe('copilot-model');
		expect(deps.onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringMatching(/copilot-cli has no model tier mapping/)
		);
	});

	it('resolves the output-prompt phase the same way as the main run', async () => {
		const deps = makeDeps();
		await executeCueRunAction(
			deps,
			params({
				subscriptionName: 'nightly:output',
				event: {
					type: 'time.heartbeat',
					payload: { outputPromptPhase: true },
				} as unknown as OnCueRunParams['event'],
				turnSettings: { tier: 'low' },
			})
		);

		expect(promptCall(deps).customModel).toBe('haiku');
	});
});

describe('executeCueRunAction policy and dispatch context forwarding', () => {
	it('forwards policy ownership fields to executeCueShell on cross-session shell commands', async () => {
		const ownerSession: CueRunSessionRecord = {
			id: 'owner-1',
			name: 'Owner',
			toolType: 'claude-code',
			projectRoot: '/work/owner',
			autoRunFolderPath: '/work/owner/autorun',
		};
		const deps = makeDeps({
			findSession: vi.fn((id: string) =>
				id === SESSION.id ? SESSION : id === ownerSession.id ? ownerSession : undefined
			),
		});

		await executeCueRunAction(
			deps,
			params({
				action: 'command',
				command: { mode: 'shell', shell: 'echo {{CUE_GH_TITLE}}', shell_arg_mode: 'raw-legacy' },
				pipelineName: 'Shell Pipeline',
				webhookBodyMaxChars: 12_000,
				sourceSessionId: ownerSession.id,
				sourceProjectRoot: ownerSession.projectRoot,
			})
		);

		expect(deps.executeCueShell).toHaveBeenCalledTimes(1);
		const call = deps.executeCueShell.mock.calls[0][0] as Record<string, any>;
		expect(call.policySessionId).toBe('owner-1');
		expect(call.policyProjectRoot).toBe('/work/owner');
		expect(call.policyAutoRunFolderPath).toBe('/work/owner/autorun');
		expect(call.subscription.pipeline_name).toBe('Shell Pipeline');
		expect(call.subscription.webhook_body_max_chars).toBe(12_000);
		expect(call.subscription.shell_arg_mode).toBe('raw-legacy');
	});

	it('forwards full dispatch context fields to executeCuePrompt for escalation parking', async () => {
		const deps = makeDeps();
		const dispatchPolicy = {
			sourceSessionId: 'agent-1',
			sourceProjectRoot: '/work/project',
			permissionMode: 'full' as const,
			sourceOutputMaxChars: 8_000,
			maxRunsPerHour: 15,
			webhookBodyMaxChars: 12_000,
			cliSendTimeoutMs: 45_000,
			susfactorEnabled: true,
			susfactorMaxChars: 4_096,
		};

		await executeCueRunAction(
			deps,
			params({
				outputPrompt: 'Summarize for handoff',
				cliOutput: { target: 'agent-summary' },
				turnSettings: { tier: 'low', model: 'sonnet', effort: 'high' },
				chainDepth: 2,
				chainRootId: 'root-chain-1',
				parentEventId: 'parent-ev-1',
				pipelineName: 'Triage Pipeline',
				permissionMode: 'full',
				dispatchPolicy,
			})
		);

		expect(deps.executeCuePrompt).toHaveBeenCalledTimes(1);
		const call = deps.executeCuePrompt.mock.calls[0][0] as Record<string, any>;
		expect(call.outputPrompt).toBe('Summarize for handoff');
		expect(call.cliOutput).toEqual({ target: 'agent-summary' });
		expect(call.turnSettings).toEqual({ tier: 'low', model: 'sonnet', effort: 'high' });
		expect(call.chainDepth).toBe(2);
		expect(call.chainRootId).toBe('root-chain-1');
		expect(call.parentEventId).toBe('parent-ev-1');
		expect(call.pipelineName).toBe('Triage Pipeline');
		expect(call.dispatchPolicy).toEqual(dispatchPolicy);
		expect(call.subscription.output_prompt).toBe('Summarize for handoff');
		expect(call.subscription.cli_output).toEqual({ target: 'agent-summary' });
		expect(call.subscription.pipeline_name).toBe('Triage Pipeline');
	});
});
