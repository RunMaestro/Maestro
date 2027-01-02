/**
 * @file bridgeDenyList.test.ts
 * @description What a web client may reach and read through the bridge.
 *
 * What a browser on the web interface may read of a configuration container.
 * Pinned here: a Local Models endpoint's `apiKeyEnvVar` holds the NAME of an
 * environment variable, never a key, so it survives sanitizing. Were it
 * stripped, a browser that saves the endpoint list would write every endpoint
 * back without it, and the host would stop sending the key.
 *
 * rc's bridge is an exact allowlist: a channel is reachable from a web client only when the
 * inventory names it, and host lifecycle channels are deliberately absent. Rolling back replaces
 * the host's app with an OLDER build, which can reopen vulnerabilities a later release closed, so
 * only the person at the desktop (or its CLI) may run it.
 */

import { describe, expect, it } from 'vitest';
import {
	conductorEnvArgs,
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
	isRemoteSecretField,
	isRemoteSettingWritable,
	remoteDeniedChannelError,
	sanitizeRemoteConfiguration,
	sanitizeRemoteResult,
	withConductorEnv,
} from '../../../../main/web-server/handlers/bridgeDenyList';

describe('context audit bridge availability', () => {
	it('allows the same read-only audit method on web desktop without opening arbitrary context methods', () => {
		expect(isRemoteMethodAllowed('context:getFootprint')).toBe(true);
		expect(isRemoteMethodAllowed('context:getStartContext')).toBe(true);
		expect(isRemoteMethodAllowed('context:writeFootprint')).toBe(false);
	});
});

describe('voice bridge availability', () => {
	it('opens voice settings, and no channel that runs a session, a key, or a device', () => {
		for (const channel of ['get-send-wait', 'set-send-wait', 'apply-providers', 'list-voices']) {
			expect(isRemoteMethodAllowed(`acappella:${channel}`)).toBe(true);
		}
		expect(isRemoteMethodAllowed('models:readiness')).toBe(true);
		// A session channel here would act on the desktop's microphone.
		for (const channel of [
			'start-session',
			'set-scope',
			'set-listening',
			'set-listen-mode',
			'set-input-device',
			'set-credential',
			'set-turn-credential',
			'start-pairing',
			'approve-device',
			'revoke-device',
		]) {
			expect(isRemoteMethodAllowed(`acappella:${channel}`)).toBe(false);
		}
	});
});

describe('isRemoteSecretField', () => {
	it('keeps the name of the variable an endpoint reads its key from', () => {
		expect(isRemoteSecretField('apiKeyEnvVar')).toBe(false);
	});

	it.each(['apiKey', 'api_key', 'openaiApiKey', 'customEnvVars', 'authToken', 'password'])(
		'still treats %s as a secret',
		(key) => {
			expect(isRemoteSecretField(key)).toBe(true);
		}
	);
});

describe('sanitizeRemoteResult', () => {
	it('returns the endpoint list with its key variable names intact', () => {
		const endpoints = [
			{
				id: 'ollama',
				name: 'Ollama',
				kind: 'ollama',
				baseUrl: 'http://127.0.0.1:11434',
				apiKeyEnvVar: 'OLLAMA_API_KEY',
				enabled: true,
			},
		];
		const result = sanitizeRemoteResult('settings:getAll', {
			localModelEndpoints: endpoints,
			apiKey: 'sk-never',
		}) as Record<string, unknown>;

		expect(result.localModelEndpoints).toEqual(endpoints);
		expect(result).not.toHaveProperty('apiKey');
	});
});

describe('remote method inventory', () => {
	it('allows remote clients to record seen discovery tips', () => {
		expect(isRemoteMethodAllowed('settings:markDidYouKnowTipSeen')).toBe(true);
	});
	it('lets a browser client edit env vars by name while their values stay stripped (#2432)', () => {
		expect(isRemoteMethodAllowed('sessions:getEnvVars')).toBe(true);
		expect(isRemoteMethodAllowed('sessions:editEnvVars')).toBe(true);
		const entries = [{ key: 'CODEX_HOME', enabled: true, value: '/home/me/.codex-b' }];
		expect(sanitizeRemoteResult('sessions:getEnvVars', entries)).toEqual(entries);
		expect(
			sanitizeRemoteResult('sessions:getAll', [{ id: 'a', customEnvVars: { A: '1' } }])
		).toEqual([{ id: 'a' }]);
	});
	it('lets a browser client draw note embeds but not start Obsidian on the host', () => {
		expect(isRemoteMethodAllowed('dataview:noteEmbed')).toBe(true);
		expect(isRemoteMethodAllowed('dataview:openInObsidian')).toBe(false);
	});
	it('lets a browser client add its hands-on time to the shared counter', () => {
		expect(isRemoteMethodAllowed('settings:addTotalActiveTimeMs')).toBe(true);
	});
	it('lets a browser client read the leaderboard standing but not sync with credentials', () => {
		expect(isRemoteMethodAllowed('leaderboard:getStanding')).toBe(true);
		expect(isRemoteMethodAllowed('leaderboard:sync')).toBe(false);
	});
	it('lets a browser client read the host diagnostics for a bug report', () => {
		expect(isRemoteMethodAllowed('app:getDiagnostics')).toBe(true);
		expect(isRemoteMethodAllowed('app:getHostName')).toBe(true);
	});
	it('allows web-desktop file explorer remote tree listing methods', () => {
		expect(isRemoteMethodAllowed('fs:listTreeRemote')).toBe(true);
		expect(isRemoteMethodAllowed('fs:listTreeBatchRemote')).toBe(true);
	});
	it('lets a browser client drop a queued Auto Drive message, but not run its model', () => {
		expect(isRemoteMethodAllowed('autoDrive:release')).toBe(true);
		expect(isRemoteMethodAllowed('autoDrive:getFilter')).toBe(true);
		expect(isRemoteMethodAllowed('autoDrive:writeFilter')).toBe(true);
		expect(isRemoteMethodAllowed('autoDrive:evaluate')).toBe(false);
	});
	it('leaves writing a delegation summary to the desktop that owns the agent', () => {
		expect(isRemoteMethodAllowed('delegationSummary:write')).toBe(false);
	});
	it('lets a browser client count Auto Run tasks, or its Run button never enables', () => {
		expect(isRemoteMethodAllowed('autorun:countTasks')).toBe(true);
	});
	it("lets a browser client read History's tab names, or Search finds no History tabs there", () => {
		expect(isRemoteMethodAllowed('history:listTabNames')).toBe(true);
	});
	it('lets a browser client close, raise, and follow the Curtains', () => {
		for (const channel of ['curtains:getState', 'curtains:setClosed', 'curtains:toggle']) {
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		}
		expect(isRemoteEventAllowed('curtains:changed')).toBe(true);
	});
	it('lets a browser client read, reopen, and answer agent modals', () => {
		for (const method of ['list', 'recent', 'reopen', 'respond']) {
			const channel = `agentModals:${method}`;
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		}
		expect(isRemoteEventAllowed('agentModals:changed')).toBe(true);
	});
	it.each([
		'sideQuestion:ask',
		'autorun:runVerifyCommand',
		'autorun:cancelVerifyCommand',
		'web:requestSteerQueueItem',
		'process:closeAgent',
		'groupChat:workflowAction',
		'cue:setPipelinesEnabled',
		'cue-stats:get-source-totals',
		'app:getStartedAt',
	])('lets a browser client use %s, which backs a control it draws', (channel) => {
		expect(isRemoteMethodAllowed(channel)).toBe(true);
	});
	it("pushes a group chat's workflow changes to browser clients", () => {
		expect(isRemoteEventAllowed('groupChat:workflowRunChanged')).toBe(true);
	});
	it('keeps the raw steering channel off the bridge: a browser steers through the desktop', () => {
		expect(isRemoteMethodAllowed('process:steer')).toBe(false);
	});
	it.each(['updates:rollback', 'webLogin:createUser', 'promptLinks:create'])(
		'refuses %s',
		(channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(false);
		}
	);

	it('names the channel in its refusal', () => {
		expect(remoteDeniedChannelError('updates:rollback')).toContain('updates:rollback');
	});

	it('keeps who owns Pianola, and whether its judge may answer, out of generic web writes', () => {
		expect(isRemoteSettingWritable('pianolaLearningIdentity')).toBe(false);
		expect(isRemoteSettingWritable('pianolaJudgeAnswers')).toBe(false);
	});

	it('keeps who reads finished turns, and whether a host answers them, out of generic web writes', () => {
		expect(isRemoteSettingWritable('pianolaReader')).toBe(false);
		expect(isRemoteSettingWritable('hostPianolaEnabled')).toBe(false);
		expect(isRemoteSettingWritable('hostAutoDriveEnabled')).toBe(false);
	});

	it('blocks remote settings:set writes to crewSettings so desktop-only path overrides cannot be bypassed', () => {
		expect(isRemoteSettingWritable('crewSettings')).toBe(false);
		expect(isRemoteSettingWritable('crewSettingsOverride')).toBe(false);
		expect(isRemoteSettingWritable('crewSettings.configDirOverride')).toBe(false);
	});

	describe('Cue policy & SusFactor remote security split (PM-04)', () => {
		it.each([
			'cuePolicy:listRules',
			'cuePolicy:evaluateConfig',
			'cuePolicy:listWaivers',
			'cuePolicy:listAudit',
			'cuePolicy:queryAudit',
			'cuePolicy:getPreset',
			'cuePolicy:grantTier1Waiver',
			'cuePolicy:revokeWaiver',
			'cuePolicy:listEscalations',
			'cuePolicy:abortEscalation',
			'cueSusFactor:listBlocks',
			'cue:getScreenStatus',
		])('allows remote-safe channel %s', (channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		});

		it.each([
			'cuePolicy:grantWaiver',
			'cuePolicy:batchGrantWaivers',
			'cuePolicy:revokeAllWaivers',
			'cuePolicy:approveEscalation',
			'cuePolicy:setPreset',
			'cueSusFactor:allowBlock',
			'cueSusFactor:dismissBlock',
		])('denies Desktop/CLI-only mutating channel %s from remote web-desktop', (channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(false);
		});

		it.each(['cuePolicy:escalationOpened', 'cuePolicy:escalationResolved'])(
			'allows escalation push event %s for remote display',
			(eventChannel) => {
				expect(isRemoteEventAllowed(eventChannel)).toBe(true);
			}
		);

		it('prevents remote clients from mutating cueBoundaryPreset via settings:set', () => {
			expect(isRemoteSettingWritable('cueBoundaryPreset')).toBe(false);
		});
	});

	it('lets a web client say what became of a refusal, and read the summary', () => {
		expect(isRemoteMethodAllowed('stats:set-refusal-outcome')).toBe(true);
		expect(isRemoteMethodAllowed('stats:get-refusals')).toBe(true);
		expect(isRemoteMethodAllowed('stats:start-refusal-import')).toBe(true);
		expect(isRemoteMethodAllowed('stats:get-refusal-import')).toBe(true);
		expect(isRemoteMethodAllowed('stats:cancel-refusal-import')).toBe(true);
	});

	describe('Round 3 allowlist and CoW sanitizer fast paths', () => {
		it('allowlists git:statusSummaryBatch and logger:levelChanged', () => {
			expect(isRemoteMethodAllowed('git:statusSummaryBatch')).toBe(true);
			expect(isRemoteEventAllowed('logger:levelChanged')).toBe(true);
		});

		it('lets a web client that owns the agent hear a refused turn', () => {
			expect(isRemoteEventAllowed('process:model-refusal')).toBe(true);
		});

		it('returns the exact same reference from sanitizeRemoteConfiguration when no secret keys exist (CoW)', () => {
			const clean = { id: 's1', nested: { name: 'Tab', items: [{ id: 1, count: 2 }] } };
			const out = sanitizeRemoteConfiguration(clean);
			expect(out).toBe(clean);
			expect((out as typeof clean).nested).toBe(clean.nested);
			expect((out as typeof clean).nested.items).toBe(clean.nested.items);
		});

		it('copies only the path containing stripped secret keys and preserves clean sibling refs', () => {
			const cleanSibling = { id: 'clean', value: 42 };
			const dirty = {
				cleanSibling,
				auth: { name: 'ok', apiKey: 'secret-123' },
			};
			const out = sanitizeRemoteConfiguration(dirty) as Record<string, unknown>;
			expect(out).not.toBe(dirty);
			expect(out.cleanSibling).toBe(cleanSibling);
			expect(out.auth).toEqual({ name: 'ok' });
		});

		it('bypasses sanitizeRemoteResult for sessions:getDeferredContent', () => {
			const payload = {
				logs: [{ id: 'l1', token: 'content-field-untouched' }],
			};
			expect(sanitizeRemoteResult('sessions:getDeferredContent', payload)).toBe(payload);
		});
	});

	describe('Federation web portal security boundary', () => {
		it.each([
			'federation:act',
			'federation:autoStatus',
			'federation:createAgent',
			'federation:historyDelete',
			'federation:historyGraph',
			'federation:historyOffset',
			'federation:historyPage',
			'federation:hostStatus',
			'federation:lastComeHomeReport',
			'federation:linkStation',
			'federation:linkedAgents',
			'federation:listModels',
			'federation:listProviders',
			'federation:peers',
			'federation:reconnect',
			'federation:snapshot',
			'federation:stations',
			'federation:status',
			'federation:transcript',
			'federation:turnCancel',
			'federation:turnStart',
			'federation:turnWait',
			'federation:unlinkStation',
			'ssh-remote:checkReachability',
			'ssh-remote:getReachability',
		])('allows remote-safe Federation/SSH channel %s', (channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		});

		it.each([
			'federation:auto',
			'federation:comeHomeReport',
			'federation:event',
			'federation:reset',
			'federation:stationsChanged',
			'ssh-remote:reachability',
		])('allows remote-safe Federation/SSH event %s', (eventChannel) => {
			expect(isRemoteEventAllowed(eventChannel)).toBe(true);
		});

		it.each([
			'federation:pairStart',
			'federation:pairComplete',
			'federation:pairCancel',
			'federation:pairStatus',
			'federation:listPairedStations',
			'federation:removePairedStation',
			'federation:setupHost',
			'federation:stopHost',
			'federation:autoRun',
			'federation:comeHome',
			'federation:lift',
			'federation:unlift',
			'federation:windowRequest',
		])('denies desktop-only Federation channel %s over the web bridge', (channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(false);
		});

		it('blocks remote settings:set writes to federationHostedAgents and federationAutoMove', () => {
			expect(isRemoteSettingWritable('federationHostedAgents')).toBe(false);
			expect(isRemoteSettingWritable('federationAutoMove')).toBe(false);
		});

		it('lets a browser read the Maestro Pool, but not change who shares with whom', () => {
			expect(isRemoteMethodAllowed('localModels:pool:report')).toBe(true);
			expect(isRemoteMethodAllowed('localModels:pool:settings')).toBe(true);
			expect(isRemoteMethodAllowed('localModels:pool:set')).toBe(false);
		});

		it('sanitizes secret fields out of federation:snapshot results', () => {
			const snapshot = {
				peers: [
					{
						peerId: 'station-1',
						name: 'Studio',
						authToken: 'secret-token',
						agents: [
							{
								id: 'a1',
								name: 'Builder',
								customEnvVars: { OPENAI_API_KEY: 'sk-secret' },
								apiKey: 'should-strip',
								token: 'should-strip-too',
							},
						],
					},
				],
			};
			const sanitized = sanitizeRemoteResult('federation:snapshot', snapshot) as {
				peers: Array<Record<string, unknown>>;
			};
			expect(sanitized.peers[0]).toEqual({
				peerId: 'station-1',
				name: 'Studio',
				agents: [{ id: 'a1', name: 'Builder' }],
			});
		});
	});
});

describe('the env report a Federation conductor gets', () => {
	const env = { CLAUDE_CONFIG_DIR: '~/.claude-work', API_TOKEN: 'sk-secret' };
	const report = {
		customEnvVars: { CLAUDE_CONFIG_DIR: '~/.claude-work' },
		customEnvVarsWithheld: ['API_TOKEN'],
	};

	it('is added to a sanitized list, whose own env stays stripped', () => {
		const raw = [{ id: 'a', customEnvVars: env }, { id: 'b' }];
		const sanitized = sanitizeRemoteResult('sessions:getBootstrap', raw);
		expect(JSON.stringify(sanitized)).not.toContain('customEnvVars');
		expect(withConductorEnv(raw, sanitized)).toEqual([
			{ id: 'a', ...report },
			{ id: 'b', customEnvVarsWithheld: [] },
		]);
	});

	it('follows a change for the agents it adds and those whose env changed', () => {
		const same = { id: 'same', customEnvVars: env };
		expect(
			conductorEnvArgs({
				added: [{ id: 'new', customEnvVars: env }],
				updated: [same, { id: 'cleared' }, { id: 'no-baseline', customEnvVars: env }],
				baselines: [
					{
						id: 'same',
						customEnvVars: { API_TOKEN: 'sk-secret', CLAUDE_CONFIG_DIR: '~/.claude-work' },
					},
					{ id: 'cleared', customEnvVars: env },
				],
			})
		).toEqual([
			{
				agents: [
					{ id: 'new', ...report },
					{ id: 'cleared', customEnvVarsWithheld: [] },
					{ id: 'no-baseline', ...report },
				],
			},
		]);
		expect(conductorEnvArgs({ updated: [same], baselines: [same] })).toBeUndefined();
	});
});
