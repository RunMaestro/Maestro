import { describe, it, expect } from 'vitest';
import {
	AgentCapabilities,
	DEFAULT_CAPABILITIES,
	AGENT_CAPABILITIES,
	getAgentCapabilities,
	hasCapability,
} from '../../../main/agents';
import { GROK_CAPABILITY_EVIDENCE } from '../../../shared/maestro-lib/providers/capabilities';
import { isBetaAgent } from '../../../shared/agentMetadata';

describe('agent-capabilities', () => {
	describe('AgentCapabilities interface', () => {
		it('should have all required capability fields', () => {
			const capabilities: AgentCapabilities = {
				...DEFAULT_CAPABILITIES,
			};

			expect(capabilities.supportsResume).toBe(false);
			expect(capabilities.supportsReadOnlyMode).toBe(false);
			expect(capabilities.supportsJsonOutput).toBe(false);
			expect(capabilities.supportsSessionId).toBe(false);
			expect(capabilities.supportsImageInput).toBe(false);
			expect(capabilities.supportsImageInputOnResume).toBe(false);
			expect(capabilities.supportsSlashCommands).toBe(false);
			expect(capabilities.supportsSessionStorage).toBe(false);
			expect(capabilities.supportsCostTracking).toBe(false);
			expect(capabilities.supportsUsageStats).toBe(false);
			expect(capabilities.supportsBatchMode).toBe(false);
			expect(capabilities.supportsStreaming).toBe(false);
			expect(capabilities.supportsResultMessages).toBe(false);
			expect(capabilities.supportsWizard).toBe(false);
			expect(capabilities.supportsGroupChatModeration).toBe(false);
			expect(capabilities.usesJsonLineOutput).toBe(false);
			expect(capabilities.usesCombinedContextWindow).toBe(false);
		});
	});

	describe('DEFAULT_CAPABILITIES', () => {
		it('should have all capabilities set to false', () => {
			expect(DEFAULT_CAPABILITIES.supportsResume).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsReadOnlyMode).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsJsonOutput).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsSessionId).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsImageInput).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsImageInputOnResume).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsSlashCommands).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsSessionStorage).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsCostTracking).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsUsageStats).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsBatchMode).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsStreaming).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsResultMessages).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsWizard).toBe(false);
			expect(DEFAULT_CAPABILITIES.supportsGroupChatModeration).toBe(false);
			expect(DEFAULT_CAPABILITIES.usesJsonLineOutput).toBe(false);
			expect(DEFAULT_CAPABILITIES.usesCombinedContextWindow).toBe(false);
		});

		it('should be a conservative default (all false, no token speed)', () => {
			const { tokenSpeedMeasurement, ...flags } = DEFAULT_CAPABILITIES;
			expect(Object.values(flags).every((v) => v === false)).toBe(true);
			expect(tokenSpeedMeasurement).toBe('none');
		});
	});

	describe('AGENT_CAPABILITIES', () => {
		it('should have capabilities for claude-code', () => {
			const capabilities = AGENT_CAPABILITIES['claude-code'];
			expect(capabilities).toBeDefined();
			expect(capabilities.supportsResume).toBe(true);
			expect(capabilities.supportsReadOnlyMode).toBe(true);
			expect(capabilities.supportsJsonOutput).toBe(true);
			expect(capabilities.supportsSessionId).toBe(true);
			expect(capabilities.supportsImageInput).toBe(true);
			expect(capabilities.supportsSlashCommands).toBe(true);
			expect(capabilities.supportsSessionStorage).toBe(true);
			expect(capabilities.supportsCostTracking).toBe(true);
			expect(capabilities.supportsUsageStats).toBe(true);
			expect(capabilities.supportsBatchMode).toBe(true);
			expect(capabilities.supportsStreaming).toBe(true);
			expect(capabilities.supportsResultMessages).toBe(true);
			expect(capabilities.imageResumeMode).toBeUndefined();
		});

		it('should have capabilities for terminal', () => {
			const capabilities = AGENT_CAPABILITIES['terminal'];
			expect(capabilities).toBeDefined();
			expect(capabilities.supportsResume).toBe(false);
			expect(capabilities.supportsStreaming).toBe(true);
			// Terminal is not an AI agent, should have minimal capabilities
			expect(capabilities.supportsJsonOutput).toBe(false);
			expect(capabilities.supportsCostTracking).toBe(false);
		});

		it('should have capabilities for codex', () => {
			const capabilities = AGENT_CAPABILITIES['codex'];
			expect(capabilities).toBeDefined();
			// Verified capabilities based on CLI testing (v0.111.0+)
			expect(capabilities.supportsResume).toBe(true);
			expect(capabilities.supportsReadOnlyMode).toBe(true);
			expect(capabilities.supportsJsonOutput).toBe(true);
			expect(capabilities.supportsSessionId).toBe(true);
			expect(capabilities.supportsUsageStats).toBe(true);
			expect(capabilities.supportsBatchMode).toBe(true);
			expect(capabilities.supportsStreaming).toBe(true);
			// Custom skills/prompts read off disk and expanded renderer-side.
			expect(capabilities.supportsSlashCommands).toBe(true);
			expect(capabilities.supportsResultMessages).toBe(false);
			expect(capabilities.imageResumeMode).toBe('prompt-embed');
		});

		it('should have capabilities for gemini-cli', () => {
			const capabilities = AGENT_CAPABILITIES['gemini-cli'];
			expect(capabilities).toBeDefined();
			// Gemini supports multimodal
			expect(capabilities.supportsImageInput).toBe(true);
			expect(capabilities.supportsStreaming).toBe(true);
		});

		it('should have capabilities for qwen3-coder', () => {
			const capabilities = AGENT_CAPABILITIES['qwen3-coder'];
			expect(capabilities).toBeDefined();
			// Local/plan model - no cost tracking
			expect(capabilities.supportsCostTracking).toBe(false);
			expect(capabilities.supportsStreaming).toBe(true);
			expect(capabilities.supportsJsonOutput).toBe(true);
			expect(capabilities.supportsModelSelection).toBe(true);
		});

		it('should have capabilities for opencode', () => {
			const capabilities = AGENT_CAPABILITIES['opencode'];
			expect(capabilities).toBeDefined();
			expect(capabilities.supportsResume).toBe(true);
			expect(capabilities.supportsReadOnlyMode).toBe(true);
			expect(capabilities.supportsJsonOutput).toBe(true);
			expect(capabilities.supportsSessionId).toBe(true);
			expect(capabilities.supportsUsageStats).toBe(true);
			expect(capabilities.supportsBatchMode).toBe(true);
			expect(capabilities.supportsStreaming).toBe(true);
			expect(capabilities.supportsResultMessages).toBe(true);
		});

		it('should have verified capabilities for copilot', () => {
			const capabilities = AGENT_CAPABILITIES['copilot-cli'];
			expect(capabilities).toBeDefined();
			expect(capabilities.supportsResume).toBe(true);
			expect(capabilities.supportsReadOnlyMode).toBe(true);
			expect(capabilities.supportsJsonOutput).toBe(true);
			expect(capabilities.supportsSessionId).toBe(true);
			expect(capabilities.supportsImageInput).toBe(true);
			expect(capabilities.supportsImageInputOnResume).toBe(true);
			expect(capabilities.supportsSlashCommands).toBe(true);
			expect(capabilities.supportsSessionStorage).toBe(true);
			expect(capabilities.supportsBatchMode).toBe(true);
			expect(capabilities.supportsStreaming).toBe(true);
			expect(capabilities.supportsResultMessages).toBe(true);
			expect(capabilities.supportsThinkingDisplay).toBe(true);
			expect(capabilities.supportsContextMerge).toBe(true);
			expect(capabilities.supportsContextExport).toBe(true);
			expect(capabilities.supportsWizard).toBe(true);
			expect(capabilities.supportsGroupChatModeration).toBe(true);
		});

		it('should expose Pi capabilities backed by its documented CLI contract', () => {
			const capabilities = AGENT_CAPABILITIES.pi;

			expect(capabilities.supportsResume).toBe(true);
			expect(capabilities.supportsReadOnlyMode).toBe(true);
			expect(capabilities.supportsJsonOutput).toBe(true);
			expect(capabilities.supportsSessionId).toBe(true);
			expect(capabilities.supportsImageInputOnResume).toBe(true);
			expect(capabilities.supportsCostTracking).toBe(true);
			expect(capabilities.supportsUsageStats).toBe(true);
			expect(capabilities.supportsResultMessages).toBe(true);
			expect(capabilities.supportsThinkingDisplay).toBe(true);
			expect(capabilities.usesJsonLineOutput).toBe(true);
		});

		it('should expose Oh My Pi capabilities backed by its JSON event protocol', () => {
			const capabilities = AGENT_CAPABILITIES.omp;

			expect(capabilities).toBeDefined();
			expect(capabilities.supportsResume).toBe(true);
			expect(capabilities.supportsJsonOutput).toBe(true);
			expect(capabilities.supportsSessionId).toBe(true);
			expect(capabilities.supportsImageInput).toBe(true);
			expect(capabilities.supportsModelSelection).toBe(true);
			expect(capabilities.supportsCostTracking).toBe(true);
			expect(capabilities.supportsUsageStats).toBe(true);
			expect(capabilities.supportsBatchMode).toBe(true);
			expect(capabilities.supportsStreaming).toBe(true);
			expect(capabilities.supportsResultMessages).toBe(true);
			expect(capabilities.supportsThinkingDisplay).toBe(true);
			expect(capabilities.supportsReadOnlyMode).toBe(true);
			expect(capabilities.usesJsonLineOutput).toBe(true);
		});

		it('should define capabilities for all known agents', () => {
			const knownAgents = [
				'claude-code',
				'terminal',
				'codex',
				'gemini-cli',
				'qwen3-coder',
				'opencode',
				'factory-droid',
				'copilot-cli',
				'omp',
			];

			for (const agentId of knownAgents) {
				expect(AGENT_CAPABILITIES[agentId]).toBeDefined();
				// Each should have all capability fields
				expect(typeof AGENT_CAPABILITIES[agentId].supportsResume).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsReadOnlyMode).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsJsonOutput).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsSessionId).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsImageInput).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsImageInputOnResume).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsSlashCommands).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsSessionStorage).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsCostTracking).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsUsageStats).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsBatchMode).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsStreaming).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsResultMessages).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsWizard).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].supportsGroupChatModeration).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].usesJsonLineOutput).toBe('boolean');
				expect(typeof AGENT_CAPABILITIES[agentId].usesCombinedContextWindow).toBe('boolean');
			}
		});
	});

	describe('getAgentCapabilities', () => {
		it('should return capabilities for known agents', () => {
			const capabilities = getAgentCapabilities('claude-code');
			expect(capabilities).toEqual(AGENT_CAPABILITIES['claude-code']);
		});

		it('should return default capabilities for unknown agents', () => {
			const capabilities = getAgentCapabilities('unknown-agent');
			expect(capabilities).toEqual(DEFAULT_CAPABILITIES);
		});

		it('should return a copy of default capabilities for unknown agents', () => {
			const capabilities1 = getAgentCapabilities('unknown-agent-1');
			const capabilities2 = getAgentCapabilities('unknown-agent-2');

			// Should be equal but not the same reference
			expect(capabilities1).toEqual(capabilities2);
			expect(capabilities1).not.toBe(capabilities2);
		});

		it('should return correct capabilities for each agent type', () => {
			expect(getAgentCapabilities('claude-code').supportsResume).toBe(true);
			expect(getAgentCapabilities('terminal').supportsResume).toBe(false);
			expect(getAgentCapabilities('opencode').supportsResume).toBe(true);
		});
	});

	describe('hasCapability', () => {
		it('should return true for supported capabilities', () => {
			expect(hasCapability('claude-code', 'supportsResume')).toBe(true);
			expect(hasCapability('claude-code', 'supportsImageInput')).toBe(true);
			expect(hasCapability('claude-code', 'supportsJsonOutput')).toBe(true);
		});

		it('should return false for unsupported capabilities', () => {
			expect(hasCapability('terminal', 'supportsResume')).toBe(false);
			expect(hasCapability('terminal', 'supportsJsonOutput')).toBe(false);
			expect(hasCapability('openai-codex', 'supportsResume')).toBe(false);
		});

		it('should return false for unknown agents', () => {
			expect(hasCapability('unknown-agent', 'supportsResume')).toBe(false);
			expect(hasCapability('unknown-agent', 'supportsStreaming')).toBe(false);
		});

		it('should work for all capability types', () => {
			const capabilityKeys = Object.keys(DEFAULT_CAPABILITIES) as (keyof AgentCapabilities)[];

			for (const key of capabilityKeys) {
				// Should not throw for any capability
				expect(() => hasCapability('claude-code', key)).not.toThrow();
				// Result should be a boolean
				expect(typeof hasCapability('claude-code', key)).toBe('boolean');
			}
		});

		it('marks omp as unable to read the prompt from stdin', () => {
			// omp takes the prompt positionally: piping it to stdin makes the run
			// exit 0 with no output, which is why prompt delivery is capability-gated.
			expect(hasCapability('omp', 'supportsPromptViaStdin')).toBe(false);
			expect(hasCapability('claude-code', 'supportsPromptViaStdin')).toBe(true);
			expect(hasCapability('codex', 'supportsPromptViaStdin')).toBe(true);
			expect(hasCapability('opencode', 'supportsPromptViaStdin')).toBe(true);
			// Antigravity reads its own stream-json line on stdin (MAESTRO-NM), which
			// is not Claude's image-carrying stream-json, so that capability stays off.
			expect(hasCapability('antigravity', 'supportsPromptViaStdin')).toBe(true);
			expect(hasCapability('antigravity', 'supportsStreamJsonInput')).toBe(false);
			// Unknown agents fall back to argv delivery (loud failure over silent).
			expect(hasCapability('unknown-agent', 'supportsPromptViaStdin')).toBe(false);
		});

		it('offers Antigravity skills as slash commands', () => {
			// `agy -p /skills` lists them without a model turn (antigravity-skills.ts).
			expect(hasCapability('antigravity', 'supportsSlashCommands')).toBe(true);
		});

		it('offers acp agents for everything that runs as a background turn', () => {
			for (const flag of [
				'supportsBatchMode',
				'supportsWizard',
				'supportsContextMerge',
				'supportsContextExport',
				'supportsGroupChatModeration',
			] as const) {
				expect(hasCapability('acp', flag), flag).toBe(true);
			}
		});

		it('should return correct values for new capability flags', () => {
			// supportsWizard
			expect(hasCapability('claude-code', 'supportsWizard')).toBe(true);
			expect(hasCapability('codex', 'supportsWizard')).toBe(true);
			expect(hasCapability('opencode', 'supportsWizard')).toBe(true);
			expect(hasCapability('factory-droid', 'supportsWizard')).toBe(true);
			expect(hasCapability('copilot-cli', 'supportsWizard')).toBe(true);
			expect(hasCapability('grok', 'supportsWizard')).toBe(true);
			expect(hasCapability('terminal', 'supportsWizard')).toBe(false);

			// supportsGroupChatModeration
			expect(hasCapability('claude-code', 'supportsGroupChatModeration')).toBe(true);
			expect(hasCapability('codex', 'supportsGroupChatModeration')).toBe(true);
			expect(hasCapability('opencode', 'supportsGroupChatModeration')).toBe(true);
			expect(hasCapability('copilot-cli', 'supportsGroupChatModeration')).toBe(true);
			expect(hasCapability('factory-droid', 'supportsGroupChatModeration')).toBe(true);
			expect(hasCapability('terminal', 'supportsGroupChatModeration')).toBe(false);
			// Grok moderation is refused by the router; the flag stays honest.
			expect(hasCapability('grok', 'supportsGroupChatModeration')).toBe(false);

			// usesJsonLineOutput
			expect(hasCapability('claude-code', 'usesJsonLineOutput')).toBe(false);
			expect(hasCapability('codex', 'usesJsonLineOutput')).toBe(true);
			expect(hasCapability('opencode', 'usesJsonLineOutput')).toBe(true);
			expect(hasCapability('factory-droid', 'usesJsonLineOutput')).toBe(true);
			expect(hasCapability('terminal', 'usesJsonLineOutput')).toBe(false);
			expect(hasCapability('grok', 'usesJsonLineOutput')).toBe(true);

			// usesCombinedContextWindow
			expect(hasCapability('codex', 'usesCombinedContextWindow')).toBe(true);
			expect(hasCapability('claude-code', 'usesCombinedContextWindow')).toBe(false);
			expect(hasCapability('opencode', 'usesCombinedContextWindow')).toBe(false);
			// signals.json reports one contextTokensUsed; combined gauge math is unverified.
			expect(hasCapability('grok', 'usesCombinedContextWindow')).toBe(false);
		});
	});

	describe('capability consistency', () => {
		it('should have all fields in DEFAULT_CAPABILITIES match AgentCapabilities interface', () => {
			const expectedKeys: (keyof AgentCapabilities)[] = [
				'supportsResume',
				'supportsReadOnlyMode',
				'supportsJsonOutput',
				'supportsSessionId',
				'supportsImageInput',
				'supportsImageInputOnResume',
				'supportsSlashCommands',
				'supportsSessionStorage',
				'supportsCostTracking',
				'supportsUsageStats',
				'supportsBatchMode',
				'supportsStreaming',
				'supportsStreamJsonInput',
				'supportsPromptViaStdin',
				'supportsResultMessages',
				'supportsModelSelection',
				'requiresPromptToStart',
				'supportsThinkingDisplay',
				'supportsContextMerge',
				'supportsContextExport',
				'supportsWizard',
				'supportsGroupChatModeration',
				'usesJsonLineOutput',
				'usesCombinedContextWindow',
				'supportsAppendSystemPrompt',
				'supportsProjectMemory',
				'supportsAdditionalDirectories',
				'tokenSpeedMeasurement',
			];

			const defaultKeys = Object.keys(DEFAULT_CAPABILITIES);
			expect(defaultKeys.sort()).toEqual(expectedKeys.sort());
		});

		it('should have all agent capabilities contain all required fields', () => {
			const requiredKeys = Object.keys(DEFAULT_CAPABILITIES);

			for (const [agentId, capabilities] of Object.entries(AGENT_CAPABILITIES)) {
				const agentKeys = Object.keys(capabilities);
				// Every required key must be present in each agent
				for (const key of requiredKeys) {
					expect(agentKeys).toContain(key);
				}
				// Agent may have optional keys (e.g., imageResumeMode) not in DEFAULT_CAPABILITIES
			}
		});
	});

	// The floor holds only what the protocol gives every agent. A flag that needs
	// negotiation, or code that does not exist yet, stays false until it does.
	it('gives the ACP agent exactly the protocol floor', () => {
		const { tokenSpeedMeasurement, ...flags } = AGENT_CAPABILITIES.acp;
		const claimed = Object.entries(flags)
			.filter(([, value]) => value !== false)
			.map(([flag]) => flag);
		expect(claimed.sort()).toEqual(
			[
				'supportsBatchMode',
				'supportsContextExport',
				'supportsContextMerge',
				'supportsGroupChatModeration',
				'supportsJsonOutput',
				'supportsResultMessages',
				'supportsSessionId',
				'supportsStandardPermissionMode',
				'supportsStreaming',
				'supportsThinkingDisplay',
				'supportsWizard',
				'usesJsonLineOutput',
			].sort()
		);
		expect(tokenSpeedMeasurement).toBe('none');
	});

	// The finalized Grok registry. Every flag is read from the production
	// table; nothing here forces a value, so a promotion without evidence fails.
	describe('Grok finalized registry', () => {
		const grok = AGENT_CAPABILITIES.grok;
		// supportsStandardPermissionMode is optional (absent from DEFAULT_CAPABILITIES)
		// but is a claim like any other, so it needs a basis too.
		const capabilityKeys = [...Object.keys(DEFAULT_CAPABILITIES), 'supportsStandardPermissionMode'];

		it('records a basis for every retained flag and withholds the rest', () => {
			const retained = Object.keys(GROK_CAPABILITY_EVIDENCE.retained);
			const withheld = Object.keys(GROK_CAPABILITY_EVIDENCE.withheld);
			expect(retained.length).toBeGreaterThan(0);
			expect(withheld.length).toBeGreaterThan(0);
			for (const flag of [...retained, ...withheld]) {
				expect(capabilityKeys, flag).toContain(flag);
			}
			expect(retained.filter((flag) => withheld.includes(flag))).toEqual([]);
			for (const flag of retained) {
				expect(grok[flag as keyof AgentCapabilities], `${flag} is retained`).toBe(true);
				expect((GROK_CAPABILITY_EVIDENCE.retained as Record<string, string>)[flag].trim()).not.toBe(
					''
				);
			}
			for (const flag of withheld) {
				expect(grok[flag as keyof AgentCapabilities], `${flag} is withheld`).toBe(false);
				expect(hasCapability('grok', flag as keyof AgentCapabilities)).toBe(false);
			}
			expect(withheld).toEqual(
				expect.arrayContaining([
					'supportsImageInput',
					'supportsImageInputOnResume',
					'supportsContextMerge',
				])
			);
		});

		it('qualifies no binary, so the candidate stays beta and unqualified', () => {
			expect(GROK_CAPABILITY_EVIDENCE.qualifiedVersions).toEqual([]);
			expect(GROK_CAPABILITY_EVIDENCE.candidateVersion).toBe('1.0.70');
			expect(GROK_CAPABILITY_EVIDENCE.qualifiedVersions).not.toContain(
				GROK_CAPABILITY_EVIDENCE.candidateVersion
			);
			// Readiness waits for qualification; an unqualified provider is never promoted.
			expect(isBetaAgent('grok')).toBe(true);
			expect(Object.isFrozen(GROK_CAPABILITY_EVIDENCE.qualifiedVersions)).toBe(true);
		});

		it('advertises exactly the finalized set and nothing more', () => {
			const advertised = capabilityKeys
				.filter((flag) => grok[flag as keyof AgentCapabilities] === true)
				.sort();
			// A new true flag must add a recorded basis and update this list on purpose.
			expect(advertised).toEqual(
				[
					'requiresPromptToStart',
					'supportsBatchMode',
					'supportsContextExport',
					'supportsCostTracking',
					'supportsJsonOutput',
					'supportsModelSelection',
					'supportsReadOnlyMode',
					'supportsResultMessages',
					'supportsResume',
					'supportsSessionId',
					'supportsSessionStorage',
					'supportsStandardPermissionMode',
					'supportsStreaming',
					'supportsThinkingDisplay',
					'supportsUsageStats',
					'supportsWizard',
					'usesJsonLineOutput',
				].sort()
			);
			// The lookups every consumer uses serve this same object.
			expect(getAgentCapabilities('grok')).toBe(grok);
			// hasCapability answers boolean flags; tokenSpeedMeasurement and other
			// non-boolean fields are read directly, so they are not compared here.
			const booleanFlags = capabilityKeys.filter(
				(flag) => typeof grok[flag as keyof AgentCapabilities] !== 'string'
			);
			for (const flag of booleanFlags) {
				expect(hasCapability('grok', flag as keyof AgentCapabilities), flag).toBe(
					grok[flag as keyof AgentCapabilities] === true
				);
			}
		});
	});
});
