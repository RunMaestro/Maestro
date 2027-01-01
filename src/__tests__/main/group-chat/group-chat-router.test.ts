/**
 * @file group-chat-router.test.ts
 * @description Unit tests for the Group Chat message router.
 *
 * Tests cover:
 * - Extracting @mentions (5.1, 5.2)
 * - Routing user messages (5.3)
 * - Routing moderator responses (5.4)
 * - Routing agent responses (5.5)
 * - Read-only mode propagation (5.6)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { readFileSync } from 'fs';

// Mock Electron's app module before importing modules that use it
let mockUserDataPath: string;
vi.mock('electron', () => ({
	app: {
		getPath: vi.fn((name: string) => {
			if (name === 'userData') {
				return mockUserDataPath;
			}
			throw new Error(`Unknown path name: ${name}`);
		}),
	},
}));

// Mock electron-store to return no custom path (use userData)
vi.mock('electron-store', async () =>
	(await import('../../helpers/mockElectronStore')).createElectronStoreMock()
);

// Mock wrapSpawnWithSsh so we can verify it's called for SSH sessions
const mockWrapSpawnWithSsh = vi.fn();
vi.mock('../../../shared/maestro-lib/launch/ssh-spawn-wrapper', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../shared/maestro-lib/launch/ssh-spawn-wrapper')
	>()),
	wrapSpawnWithSsh: (...args: unknown[]) => mockWrapSpawnWithSsh(...args),
}));

const mockCaptureException = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

// The main-process system prompt builders read the persisted stores; stub them
// so the router tests can assert which spawn gets which prompt.
const mockBuildMaestroSystemPromptForSession = vi.fn(
	async (_sessionId: string): Promise<string | undefined> => undefined
);
const mockBuildPluginSystemPromptSections = vi.fn(
	(_opts: { isSsh: boolean }): string | undefined => undefined
);
vi.mock('../../../main/utils/maestro-system-prompt', () => ({
	buildMaestroSystemPromptForSession: (sessionId: string) =>
		mockBuildMaestroSystemPromptForSession(sessionId),
	buildPluginSystemPromptSections: (opts: { isSsh: boolean }) =>
		mockBuildPluginSystemPromptSections(opts),
}));

// Real platform detection; `isWindows` is a spy so the system-prompt tests can
// pin the inline-flag branch on a Windows CI host too.
vi.mock('../../../shared/platformDetection', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/platformDetection')>();
	return { ...actual, isWindows: vi.fn(actual.isWindows) };
});

vi.mock('../../../main/prompt-manager', () => ({
	getPrompt: vi.fn((id: string) => {
		const fs = require('fs');
		const path = require('path');
		const promptsDir = path.resolve(__dirname, '..', '..', '..', '..', 'src', 'prompts');
		const filenameMap: Record<string, string> = {
			'group-chat-participant': 'group-chat-participant.md',
			'group-chat-participant-request': 'group-chat-participant-request.md',
			'group-chat-participant-continuation': 'group-chat-participant-continuation.md',
			'group-chat-moderator-system': 'group-chat-moderator-system.md',
			'group-chat-workflow-planning': 'group-chat-workflow-planning.md',
			'group-chat-moderator-synthesis': 'group-chat-moderator-synthesis.md',
		};
		const filename = filenameMap[id];
		if (!filename) throw new Error(`Unknown prompt ID in test mock: ${id}`);
		return fs.readFileSync(path.join(promptsDir, filename), 'utf-8');
	}),
}));

import {
	extractMentions,
	extractAllMentions,
	extractAutoRunDirectives,
	routeUserMessage,
	routeModeratorResponse,
	routeAgentResponse,
	spawnModeratorSynthesis,
	respawnParticipantWithRecovery,
	getGroupChatReadOnlyState,
	clearPendingParticipants,
	setGetSessionsCallback,
	setSshStore,
	setModeratorResponseTimeout,
	clearModeratorResponseTimeout,
	noteGroupChatActivity,
	addParticipantByAgentId,
	findParticipantForMention,
	canSpawnGroupChatAgent,
	moderatorCwd,
	type GroupChatSessionInfo,
} from '../../../main/group-chat/group-chat-router';
import { findUnmatchedMentions } from '../../../shared/group-chat-types';
import {
	spawnModerator,
	killModerator,
	clearAllModeratorSessions,
	getModeratorSessionId,
	type IProcessManager,
} from '../../../main/group-chat/group-chat-moderator';
import {
	addParticipant,
	removeParticipant,
	clearAllParticipantSessionsGlobal,
	getParticipantSessionId,
} from '../../../main/group-chat/group-chat-agent';
import {
	createGroupChat,
	deleteGroupChat,
	loadGroupChat,
	updateGroupChat,
	getGroupChatHistory,
	GroupChatParticipant,
	updateParticipant,
} from '../../../main/group-chat/group-chat-storage';
import { readLog } from '../../../main/group-chat/group-chat-log';
import { AgentDetector } from '../../../main/agents';
import { getAgentDefinition } from '../../../main/agents/definitions';
import { groupChatEmitters } from '../../../main/ipc/handlers/groupChat';
import { getPrompt } from '../../../main/prompt-manager';
import * as platformDetection from '../../../shared/platformDetection';

// Captured at import, before any test installs fake timers, so a wait on it
// still runs on the real clock while vi.useFakeTimers() is active.
const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

describe('group-chat-router', () => {
	let mockProcessManager: IProcessManager;
	let mockAgentDetector: AgentDetector;
	let createdChats: string[] = [];
	let testDir: string;

	beforeEach(async () => {
		// Create a unique temp directory for each test
		testDir = path.join(
			os.tmpdir(),
			`group-chat-router-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
		);
		await fs.mkdir(testDir, { recursive: true });

		// Set the mock userData path to our test directory
		mockUserDataPath = testDir;

		// Create a fresh mock for each test
		mockProcessManager = {
			spawn: vi.fn().mockReturnValue({ pid: 12345, success: true }),
			write: vi.fn().mockReturnValue(true),
			kill: vi.fn().mockReturnValue(true),
		};

		// Create a mock agent detector that returns a mock agent config
		mockAgentDetector = {
			getAgent: vi.fn().mockResolvedValue({
				id: 'claude-code',
				name: 'Claude Code',
				binaryName: 'claude',
				command: 'claude',
				args: ['--print', '--verbose', '--output-format', 'stream-json'],
				fullAccessArgs: ['--dangerously-skip-permissions'],
				readOnlyArgs: getAgentDefinition('claude-code')!.readOnlyArgs,
				readOnlyCliEnforced: true,
				available: true,
				path: '/usr/local/bin/claude',
				capabilities: {},
			}),
			detectAgents: vi.fn().mockResolvedValue([]),
			clearCache: vi.fn(),
			setCustomPaths: vi.fn(),
			getCustomPaths: vi.fn().mockReturnValue({}),
			discoverModels: vi.fn().mockResolvedValue([]),
			clearModelCache: vi.fn(),
		} as unknown as AgentDetector;

		// Clear any leftover sessions from previous tests
		clearAllModeratorSessions();
		clearAllParticipantSessionsGlobal();
	});

	afterEach(async () => {
		// Clean up any created chats
		for (const id of createdChats) {
			try {
				await deleteGroupChat(id);
			} catch {
				// Ignore errors
			}
		}
		createdChats = [];

		// Clear sessions
		clearAllModeratorSessions();
		clearAllParticipantSessionsGlobal();

		// Clean up temp directory
		try {
			await fs.rm(testDir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors
		}

		// Clear mocks
		vi.clearAllMocks();
		groupChatEmitters.emitMessage = undefined;
		setGetSessionsCallback(() => []);
	});

	// Helper to track created chats for cleanup
	async function createTestChat(name: string, agentId: string = 'claude-code') {
		const chat = await createGroupChat(name, agentId);
		createdChats.push(chat.id);
		return chat;
	}

	// Helper to create chat with moderator spawned
	async function createTestChatWithModerator(name: string, agentId: string = 'claude-code') {
		const chat = await createTestChat(name, agentId);
		await spawnModerator(chat, mockProcessManager);
		return chat;
	}

	const makeParticipants = (...names: string[]): GroupChatParticipant[] =>
		names.map((name, i) => ({
			name,
			agentId: 'claude-code',
			sessionId: String(i + 1),
			addedAt: 0,
		}));

	const routeUser = (chatId: string, content: string, readOnly?: boolean) =>
		routeUserMessage(chatId, content, mockProcessManager, mockAgentDetector, readOnly);

	const routeMod = (chatId: string, content: string, readOnly?: boolean) =>
		routeModeratorResponse(chatId, content, mockProcessManager, mockAgentDetector, readOnly);

	// ===========================================================================
	// Test 5.1: extractMentions finds @mentions
	// ===========================================================================
	describe('extractMentions', () => {
		it.each([
			[
				'extracts @mentions from text',
				'Hey @Client and @Server, please coordinate',
				['Client', 'Server'],
				['Client', 'Server'],
			],
			[
				'returns mentions in order of appearance',
				'@Gamma first, then @Alpha, finally @Beta',
				['Alpha', 'Beta', 'Gamma'],
				['Gamma', 'Alpha', 'Beta'],
			],
			['handles single mention', '@Client: Please implement this', ['Client'], ['Client']],
			['returns empty array for no mentions', 'No mentions here', ['Client'], []],
			['handles empty text', '', ['Client'], []],
			['handles empty participants list', '@Client and @Server', [], []],
			['does not duplicate mentions', '@Client and then @Client again', ['Client'], ['Client']],
			[
				'handles mentions with underscores',
				'@Backend_Dev: Please help',
				['Backend_Dev'],
				['Backend_Dev'],
			],
			[
				'handles mentions with numbers',
				'@Agent1 and @Agent2',
				['Agent1', 'Agent2'],
				['Agent1', 'Agent2'],
			],
			[
				'handles mentions with emojis',
				'@✅-autorun-wizard and @🚀-launcher please help',
				['✅-autorun-wizard', '🚀-launcher'],
				['✅-autorun-wizard', '🚀-launcher'],
			],
			[
				'handles mentions with mixed unicode characters',
				'@日本語-agent and @émoji-✨-test',
				['日本語-agent', 'émoji-✨-test'],
				['日本語-agent', 'émoji-✨-test'],
			],
			[
				'handles mention-safe aliases for participants with parentheses',
				'@CIA-Agent-Super-Cool please investigate',
				['CIA Agent (Super Cool)'],
				['CIA Agent (Super Cool)'],
			],
			[
				'handles legacy normalized mentions that include parentheses',
				'@CIA-Agent-(Super-Cool): please investigate',
				['CIA Agent (Super Cool)'],
				['CIA Agent (Super Cool)'],
			],
			[
				'uses legacy aliases to disambiguate normalized-name collisions',
				'@CIA-Agent-(Super-Cool): please investigate',
				['CIA Agent Super Cool', 'CIA Agent (Super Cool)'],
				['CIA Agent (Super Cool)'],
			],
			[
				'handles legacy aliases that include square brackets',
				'@Review-Bot-[Linux]: please investigate',
				['Review Bot [Linux]'],
				['Review Bot [Linux]'],
			],
			[
				'does not pick an arbitrary participant for ambiguous safe aliases',
				'@Review-Bot-Linux: please investigate',
				['Review Bot [Linux]', 'Review Bot (Linux)'],
				[],
			],
			[
				'handles plain mentions wrapped in closing punctuation',
				'Please coordinate with (@Client) and @Server)',
				['Client', 'Server'],
				['Client', 'Server'],
			],
			[
				'resolves a mention used as Markdown link text',
				'See [@Client](https://example.com/path) for details',
				['Client'],
				['Client'],
			],
		] as const)('%s', (_label, text, names, expected) => {
			expect(extractMentions(text, makeParticipants(...names))).toEqual(expected);
		});
	});

	// ===========================================================================
	// Test 5.2: extractMentions ignores unknown mentions
	// ===========================================================================
	describe('extractMentions - unknown mentions', () => {
		it.each([
			['ignores mentions not in participants', 'Hey @Client and @Unknown', ['Client'], ['Client']],
			['returns empty when all mentions are unknown', '@Unknown1 and @Unknown2', ['Client'], []],
			['case sensitive - ignores wrong case', '@client @CLIENT @Client', ['Client'], ['Client']],
			[
				'only matches valid participant names',
				'@Cli and @ServerX and @Client',
				['Client', 'Server'],
				['Client'],
			],
		] as const)('%s', (_label, text, names, expected) => {
			expect(extractMentions(text, makeParticipants(...names))).toEqual(expected);
		});
	});

	// ===========================================================================
	// Test 5.2b: Markdown-formatted mentions
	// AI moderators often wrap mentions in bold/italic/code markdown.
	// ===========================================================================
	describe('extractMentions - markdown formatting', () => {
		const participants = makeParticipants('controlplane', 'dataplane', 'Client');

		it.each([
			[
				'handles bold markdown **@name**',
				'**@controlplane** - Please execute your plan.',
				['controlplane'],
			],
			['handles italic markdown _@name_', '_@Client_ should review this', ['Client']],
			['handles bold+italic markdown ***@name***', '***@dataplane*** is ready', ['dataplane']],
			['handles backtick markdown `@name`', '`@controlplane` run the task', ['controlplane']],
			['handles strikethrough markdown ~~@name~~', '~~@Client~~ was reassigned', ['Client']],
			[
				'handles multiple markdown-formatted mentions in one message',
				'- **@controlplane** - execute plan\n- **@dataplane** - verify results',
				['controlplane', 'dataplane'],
			],
			[
				'handles mixed formatted and plain mentions',
				'**@controlplane** and @dataplane should coordinate',
				['controlplane', 'dataplane'],
			],
		] as const)('%s', (_label, text, expected) => {
			expect(extractMentions(text, participants)).toEqual(expected);
		});
	});

	// ===========================================================================
	// Test 5.2c: extractAllMentions with markdown formatting
	// ===========================================================================
	describe('extractAllMentions - markdown formatting', () => {
		it.each([
			[
				'strips markdown from extracted mention names',
				'**@controlplane** and _@dataplane_',
				['controlplane', 'dataplane'],
			],
			['handles backtick-wrapped mentions', '`@myAgent` should handle this', ['myAgent']],
			['does not produce empty mentions from bare @**', '@** is not a real mention', []],
			[
				'keeps mention-safe aliases for names with parentheses',
				'@CIA-Agent-Super-Cool should handle this',
				['CIA-Agent-Super-Cool'],
			],
			[
				'keeps legacy parenthesized aliases intact for matching',
				'@CIA-Agent-(Super-Cool) should handle this',
				['CIA-Agent-(Super-Cool)'],
			],
			[
				'strips unmatched closing punctuation from plain mentions',
				'Please ask (@Client) and @Server)',
				['Client', 'Server'],
			],
			[
				'drops the markdown link tail from mention names',
				'See [@Client](https://example.com) and [@Server](/relative/path)',
				['Client', 'Server'],
			],
		] as const)('%s', (_label, text, expected) => {
			expect(extractAllMentions(text)).toEqual(expected);
		});
	});

	// ===========================================================================
	// Test 5.2d: extractAutoRunDirectives with markdown formatting
	// ===========================================================================
	describe('extractAutoRunDirectives - markdown formatting', () => {
		it('strips markdown from autorun directive participant names', () => {
			const result = extractAutoRunDirectives('!autorun @**controlplane**');
			expect(result.autoRunParticipants).toEqual(['controlplane']);
		});

		it.each([
			[
				'handles autorun with filename and markdown',
				'!autorun @*controlplane*:plan.md',
				'controlplane',
				'plan.md',
			],
			[
				'handles autorun mention-safe aliases with filenames',
				'!autorun @CIA-Agent-Super-Cool:plan.md',
				'CIA-Agent-Super-Cool',
				'plan.md',
			],
			[
				'handles autorun legacy parenthesized aliases with filenames',
				'!autorun @CIA-Agent-(Super-Cool):plan.md',
				'CIA-Agent-(Super-Cool)',
				'plan.md',
			],
			[
				'handles autorun target filenames that contain parentheses',
				'!autorun @CIA-Agent-Super-Cool:Phase-01-(Setup).md',
				'CIA-Agent-Super-Cool',
				'Phase-01-(Setup).md',
			],
			[
				'trims unmatched trailing closers from a parenthesized directive filename',
				'(!autorun @CIA-Agent-Super-Cool:plan.md)',
				'CIA-Agent-Super-Cool',
				'plan.md',
			],
		] as const)('%s', (_label, text, participantName, filename) => {
			expect(extractAutoRunDirectives(text).autoRunDirectives).toEqual([
				{ participantName, filename },
			]);
		});
	});

	// ===========================================================================
	// Test 5.2e: Names that contain a colon
	// "CyberForce: Isabelle Quinn" normalizes to "CyberForce:-Isabelle-Quinn".
	// The colon is also the !autorun file separator, so known names decide.
	// ===========================================================================
	describe('mentions of names that contain a colon', () => {
		const isabelle = '👩‍💻 CyberForce: Isabelle Quinn';
		const tome = 'Tome: RSSidian';
		const participant = (name: string, id: string): GroupChatParticipant => ({
			name,
			agentId: 'claude-code',
			sessionId: id,
			addedAt: 0,
		});

		it('resolves a colon-dash name', () => {
			const mentions = extractMentions('@Tome:-RSSidian please summarize the feeds', [
				participant(tome, '1'),
			]);
			expect(mentions).toEqual([tome]);
		});

		it('resolves a name with an emoji and a colon', () => {
			const mentions = extractMentions('@👩‍💻-CyberForce:-Isabelle-Quinn teach Archer', [
				participant('Archer', '1'),
				participant(isabelle, '2'),
			]);
			expect(mentions).toEqual([isabelle]);
		});

		it('keeps the colon in extractAllMentions only when it yields a known name', () => {
			const text = '@👩‍💻-CyberForce:-Isabelle-Quinn and @Archer:please look';
			expect(extractAllMentions(text, [isabelle, 'Archer'])).toEqual([
				'👩‍💻-CyberForce:-Isabelle-Quinn',
				'Archer',
			]);
			// Without known names a mention still ends at its first colon.
			expect(extractAllMentions(text)).toEqual(['👩‍💻-CyberForce', 'Archer']);
		});

		it('drops trailing punctuation such as a colon at the end of a sentence', () => {
			expect(extractMentions('Over to you, @Client:', [participant('Client', '1')])).toEqual([
				'Client',
			]);
			expect(
				extractMentions('Question for @Tome:-RSSidian: what changed?', [participant(tome, '1')])
			).toEqual([tome]);
			expect(
				extractMentions('Ask @👩‍💻-CyberForce:-Isabelle-Quinn.', [participant(isabelle, '1')])
			).toEqual([isabelle]);
		});

		it('still splits !autorun @Agent:file.md at the colon', () => {
			const result = extractAutoRunDirectives('!autorun @Client:plan.md', ['Client']);
			expect(result.autoRunDirectives).toEqual([
				{ participantName: 'Client', filename: 'plan.md' },
			]);
			expect(result.cleanedText).toBe('');
			// Same result with no known names (the legacy first-colon split).
			expect(extractAutoRunDirectives('!autorun @Client:plan.md').autoRunDirectives).toEqual([
				{ participantName: 'Client', filename: 'plan.md' },
			]);
		});

		it('splits !autorun for an agent whose name holds a colon', () => {
			const result = extractAutoRunDirectives(
				'!autorun @👩‍💻-CyberForce:-Isabelle-Quinn:Phase-01.md',
				[isabelle]
			);
			expect(result.autoRunDirectives).toEqual([
				{ participantName: '👩‍💻-CyberForce:-Isabelle-Quinn', filename: 'Phase-01.md' },
			]);
			expect(
				extractAutoRunDirectives('!autorun @Tome:-RSSidian', [tome]).autoRunDirectives
			).toEqual([{ participantName: 'Tome:-RSSidian', filename: undefined }]);
		});

		it('never reads a Windows drive path as an agent named after the drive letter', () => {
			const c = participant('C', '1');
			const drivePath = '@C:/Users/x/project/a.md please review';
			// No routing, no auto-add, and no false unmatched warning for `@C`.
			expect(extractMentions(drivePath, [c])).toEqual([]);
			expect(extractAllMentions(drivePath, ['C'])).toEqual([]);
			expect(findUnmatchedMentions(drivePath, ['C'])).toEqual([]);
			// A bare `@C` is still that agent, and colon syntax still splits.
			expect(extractMentions('@C please review', [c])).toEqual(['C']);
			expect(extractAutoRunDirectives('!autorun @C:plan.md', ['C']).autoRunDirectives).toEqual([
				{ participantName: 'C', filename: 'plan.md' },
			]);
			// A drive path is not an autorun target.
			expect(
				extractAutoRunDirectives('!autorun @C:/Users/x/a.md', ['C']).autoRunDirectives
			).toEqual([]);
		});
	});

	// ===========================================================================
	// Test 5.3: routeUserMessage spawns moderator process in batch mode
	// Note: routeUserMessage now spawns a batch process per message instead of
	// writing to a persistent session.
	// ===========================================================================
	describe('routeUserMessage', () => {
		it('routes user message to moderator', async () => {
			const chat = await createTestChatWithModerator('Route Test');

			await routeUserMessage(chat.id, 'Hello', mockProcessManager, mockAgentDetector);

			// Should be in log
			const messages = await readLog(chat.logPath);
			expect(messages.some((m) => m.from === 'user')).toBe(true);
			expect(messages.some((m) => m.content === 'Hello')).toBe(true);

			// Should spawn a batch process for the moderator
			expect(mockProcessManager.spawn).toHaveBeenCalled();
		});

		it('logs message with correct sender', async () => {
			const chat = await createTestChatWithModerator('Sender Test');

			await routeUserMessage(chat.id, 'User message here', mockProcessManager, mockAgentDetector);

			const messages = await readLog(chat.logPath);
			const userMessage = messages.find((m) => m.from === 'user');
			expect(userMessage).toBeDefined();
			expect(userMessage?.content).toBe('User message here');
		});

		it('sends message to moderator session', async () => {
			const chat = await createTestChatWithModerator('Session Test');

			await routeUserMessage(chat.id, 'Test message', mockProcessManager, mockAgentDetector);

			// Check that spawn was called with prompt containing the message
			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: expect.stringContaining('Test message'),
				})
			);
		});

		it('disambiguates available-session aliases against current participants', async () => {
			const chat = await createTestChatWithModerator('Available Alias Collision Test');
			await addParticipant(chat.id, 'Review Bot [Linux]', 'claude-code', mockProcessManager);
			setGetSessionsCallback(() => [
				{
					id: 'session-existing',
					name: 'Review Bot [Linux]',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
				{
					id: 'session-available',
					name: 'Review Bot (Linux)',
					toolType: 'codex',
					cwd: '/tmp/project',
				},
			]);
			mockProcessManager.spawn.mockClear();

			await routeUserMessage(chat.id, 'Who can help?', mockProcessManager, mockAgentDetector);

			const moderatorPrompt = mockProcessManager.spawn.mock.calls[0]?.[0]?.prompt ?? '';
			expect(moderatorPrompt).toContain('- @Review-Bot-Linux (claude-code session)');
			expect(moderatorPrompt).toContain('- @Review-Bot-(Linux) (codex)');
			expect(moderatorPrompt.match(/@Review-Bot-Linux/g)).toHaveLength(1);
		});

		it('does not advertise a participant alias that exact-matches a different participant', async () => {
			// "Agent-(X)" owns the literal "@Agent-(X)" alias (exact match). The
			// spaced "Agent (X)" must not also advertise "@Agent-(X)" via its legacy
			// fallback, which would route the moderator to the wrong participant.
			const chat = await createTestChatWithModerator('Participant Alias Collision Test');
			await addParticipant(chat.id, 'Agent (X)', 'claude-code', mockProcessManager);
			await addParticipant(chat.id, 'Agent-(X)', 'claude-code', mockProcessManager);
			mockProcessManager.spawn.mockClear();

			await routeUserMessage(chat.id, 'Who can help?', mockProcessManager, mockAgentDetector);

			const moderatorPrompt = mockProcessManager.spawn.mock.calls[0]?.[0]?.prompt ?? '';
			expect(moderatorPrompt.match(/@Agent-\(X\)/g)).toHaveLength(1);
		});

		it('injects the executable @mention contract into the moderator prompt', async () => {
			const chat = await createTestChatWithModerator('Moderator Routing Contract Test');
			await addParticipant(chat.id, 'Codex Reviewer', 'codex', mockProcessManager);
			vi.mocked(getPrompt).mockReturnValueOnce(
				'Customized moderator instructions.\n\n{{CONDUCTOR_PROFILE}}'
			);
			mockProcessManager.spawn.mockClear();

			await routeUserMessage(
				chat.id,
				'@Codex-Reviewer please inspect the migration plan',
				mockProcessManager,
				mockAgentDetector
			);

			const moderatorPrompt = mockProcessManager.spawn.mock.calls[0]?.[0]?.prompt ?? '';
			expect(moderatorPrompt).toContain('Customized moderator instructions.');
			expect(moderatorPrompt).toContain('## Required Routing Protocol');
			expect(moderatorPrompt).toContain(
				'Never claim that work was assigned, dispatched, addressed, or started'
			);
			expect(moderatorPrompt).toContain('Without it, zero participant processes start.');
			expect(moderatorPrompt).toContain('- @Codex-Reviewer (codex session)');
		});

		it('throws for non-existent chat', async () => {
			await expect(
				routeUserMessage('non-existent-id', 'Hello', mockProcessManager, mockAgentDetector)
			).rejects.toThrow(/not found/i);
		});

		it('throws when moderator is not active', async () => {
			const chat = await createTestChat('No Moderator');
			// Don't spawn moderator

			await expect(
				routeUserMessage(chat.id, 'Hello', mockProcessManager, mockAgentDetector)
			).rejects.toThrow(/not active/i);
		});

		it('records the user prompt in history', async () => {
			const chat = await createTestChatWithModerator('User History Test');

			await routeUserMessage(
				chat.id,
				'Ship the login form. Then tell me what broke.',
				mockProcessManager,
				mockAgentDetector
			);

			const history = await getGroupChatHistory(chat.id);
			const userEntry = history.find((e) => e.type === 'user');
			expect(userEntry).toBeDefined();
			expect(userEntry?.participantName).toBe('You');
			// Summary is the first sentence; the whole prompt stays searchable.
			expect(userEntry?.summary).toBe('Ship the login form.');
			expect(userEntry?.fullResponse).toBe('Ship the login form. Then tell me what broke.');
			// A conductor prompt costs nothing and takes no time to run.
			expect(userEntry?.cost).toBeUndefined();
			expect(userEntry?.elapsedTimeMs).toBeUndefined();
		});

		it('works without process manager (log only)', async () => {
			const chat = await createTestChatWithModerator('Log Only Test');

			// No process manager - should still log
			await routeUserMessage(chat.id, 'Log only message');

			const messages = await readLog(chat.logPath);
			expect(messages.some((m) => m.from === 'user' && m.content === 'Log only message')).toBe(
				true
			);
		});

		it('auto-adds sessions with parentheses from user mentions', async () => {
			const chat = await createTestChatWithModerator('User Parentheses Mention Test');
			setGetSessionsCallback(() => [
				{
					id: 'session-cia',
					name: 'CIA Agent (Super Cool)',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
			]);

			await routeUserMessage(
				chat.id,
				'@CIA-Agent-Super-Cool: please help',
				mockProcessManager,
				mockAgentDetector
			);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: 'CIA Agent (Super Cool)',
					}),
				])
			);
		});

		it('does not auto-add a user mention with an ambiguous safe alias', async () => {
			const chat = await createTestChatWithModerator('User Ambiguous Mention Test');
			setGetSessionsCallback(() => [
				{
					id: 'session-review-linux-square',
					name: 'Review Bot [Linux]',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
				{
					id: 'session-review-linux-round',
					name: 'Review Bot (Linux)',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
			]);

			await routeUserMessage(
				chat.id,
				'@Review-Bot-Linux: please help',
				mockProcessManager,
				mockAgentDetector
			);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants).toEqual([]);
		});

		it('auto-adds a session whose name holds an emoji and a colon', async () => {
			const chat = await createTestChatWithModerator('User Colon Mention Test');
			setGetSessionsCallback(() => [
				{ id: 'session-archer', name: '🎯 Archer', toolType: 'claude-code', cwd: '/tmp/a' },
				{
					id: 'session-isabelle',
					name: '👩‍💻 CyberForce: Isabelle Quinn',
					toolType: 'claude-code',
					cwd: '/tmp/b',
				},
			]);

			await routeUserMessage(
				chat.id,
				'@👩‍💻-CyberForce:-Isabelle-Quinn teach @🎯-Archer how you watch Slack',
				mockProcessManager,
				mockAgentDetector
			);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants.map((p) => p.name).sort()).toEqual(
				['👩‍💻 CyberForce: Isabelle Quinn', '🎯 Archer'].sort()
			);
		});

		it('warns in the chat when a user mention matches no agent', async () => {
			const chat = await createTestChatWithModerator('User Unmatched Mention Test');
			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;
			setGetSessionsCallback(() => [
				{ id: 'session-client', name: 'Client', toolType: 'claude-code', cwd: '/tmp/c' },
			]);

			await routeUserMessage(
				chat.id,
				'@Client and @Nobody-Here: mail me@example.com about @types/node',
				mockProcessManager,
				mockAgentDetector
			);

			const warnings = emitMessage.mock.calls
				.map(([, message]) => message)
				.filter((message) => message.from === 'system');
			expect(warnings).toHaveLength(1);
			expect(warnings[0].content).toContain('No agent matches @Nobody-Here.');
			expect(warnings[0].content).not.toContain('example.com');
			expect(warnings[0].content).not.toContain('types');
			const log = await readLog(chat.logPath);
			expect(log.some((m) => m.from === 'system' && m.content.includes('@Nobody-Here'))).toBe(true);
		});
	});

	// ===========================================================================
	// Test 5.3b: Agents referenced by GUID, and participants linked by GUID
	// Agent names change; a GUID does not. Participants store the GUID of the
	// agent they came from so a rename does not break an existing chat.
	// ===========================================================================
	describe('agents referenced by GUID', () => {
		const ISABELLE_ID = '8dac9050-cc32-4bfa-a0e3-33bd62d8a503';
		const isabelle = (name = 'Isabelle Quinn'): GroupChatSessionInfo => ({
			id: ISABELLE_ID,
			name,
			toolType: 'codex',
			cwd: '/tmp/isabelle',
		});

		it('auto-adds an agent mentioned by its full GUID and links it by GUID', async () => {
			const chat = await createTestChatWithModerator('GUID Mention Test');
			setGetSessionsCallback(() => [isabelle()]);

			await routeUserMessage(
				chat.id,
				`@${ISABELLE_ID} please join`,
				mockProcessManager,
				mockAgentDetector
			);

			const updated = await loadGroupChat(chat.id);
			expect(updated?.participants).toEqual([
				expect.objectContaining({ name: 'Isabelle Quinn', sourceSessionId: ISABELLE_ID }),
			]);
		});

		it('does not warn about a GUID mention', async () => {
			const chat = await createTestChatWithModerator('GUID Mention No Warning Test');
			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;
			setGetSessionsCallback(() => [isabelle()]);

			await routeUserMessage(chat.id, `@${ISABELLE_ID} hi`, mockProcessManager, mockAgentDetector);

			const warnings = emitMessage.mock.calls.filter(([, m]) => m.from === 'system');
			expect(warnings).toEqual([]);
		});

		it('keeps a participant linked after its agent is renamed', async () => {
			const chat = await createTestChatWithModerator('Rename Survival Test');
			setGetSessionsCallback(() => [isabelle()]);
			await routeUserMessage(chat.id, '@Isabelle-Quinn hi', mockProcessManager, mockAgentDetector);

			// The agent is renamed. Mentioning the new name must reach the same
			// participant, not add the agent a second time.
			setGetSessionsCallback(() => [isabelle('CyberForce Isabelle')]);
			await routeUserMessage(
				chat.id,
				'@CyberForce-Isabelle hi again',
				mockProcessManager,
				mockAgentDetector
			);

			const updated = await loadGroupChat(chat.id);
			expect(updated?.participants).toHaveLength(1);
			expect(
				findParticipantForMention('CyberForce-Isabelle', updated!.participants, [
					isabelle('CyberForce Isabelle'),
				])?.name
			).toBe('Isabelle Quinn');
			expect(findParticipantForMention(ISABELLE_ID, updated!.participants)?.name).toBe(
				'Isabelle Quinn'
			);
		});

		it('links a participant saved before GUID links existed (migration)', async () => {
			const chat = await createTestChatWithModerator('Legacy Participant Test');
			// The old add path stored no sourceSessionId.
			await addParticipant(chat.id, 'Isabelle Quinn', 'codex', mockProcessManager);
			expect((await loadGroupChat(chat.id))?.participants[0].sourceSessionId).toBeUndefined();
			setGetSessionsCallback(() => [isabelle()]);

			await routeUserMessage(chat.id, 'hello', mockProcessManager, mockAgentDetector);

			expect((await loadGroupChat(chat.id))?.participants[0].sourceSessionId).toBe(ISABELLE_ID);
		});

		it('resolves !autorun @<guid>:file.md to the linked participant', () => {
			const participants: GroupChatParticipant[] = [
				{
					name: 'Isabelle Quinn',
					agentId: 'codex',
					sessionId: 'p1',
					addedAt: 0,
					sourceSessionId: ISABELLE_ID,
				},
			];
			const { autoRunDirectives } = extractAutoRunDirectives(`!autorun @${ISABELLE_ID}:plan.md`, [
				ISABELLE_ID,
			]);
			expect(autoRunDirectives).toEqual([{ participantName: ISABELLE_ID, filename: 'plan.md' }]);
			expect(findParticipantForMention(ISABELLE_ID, participants)?.name).toBe('Isabelle Quinn');
			expect(extractMentions(`@${ISABELLE_ID} go`, participants)).toEqual(['Isabelle Quinn']);
		});

		describe('addParticipantByAgentId', () => {
			it('adds the agent, links it by GUID and tells the chat', async () => {
				const chat = await createTestChatWithModerator('Add By ID Test');
				const emitMessage = vi.fn();
				groupChatEmitters.emitMessage = emitMessage;
				setGetSessionsCallback(() => [isabelle('👩‍💻 CyberForce: Isabelle Quinn')]);

				const result = await addParticipantByAgentId(chat.id, ISABELLE_ID);

				expect(result.alreadyMember).toBe(false);
				expect(result.participant).toMatchObject({
					name: '👩‍💻 CyberForce: Isabelle Quinn',
					agentId: 'codex',
					sourceSessionId: ISABELLE_ID,
				});
				const log = await readLog(chat.logPath);
				expect(
					log.some(
						(m) =>
							m.from === 'system' && m.content === '@👩‍💻-CyberForce:-Isabelle-Quinn joined the chat.'
					)
				).toBe(true);
			});

			it('reports an agent that is already a participant', async () => {
				const chat = await createTestChatWithModerator('Add By ID Twice Test');
				setGetSessionsCallback(() => [isabelle()]);
				await addParticipantByAgentId(chat.id, ISABELLE_ID);

				const again = await addParticipantByAgentId(chat.id, ISABELLE_ID);

				expect(again.alreadyMember).toBe(true);
				expect((await loadGroupChat(chat.id))?.participants).toHaveLength(1);
			});

			it('refuses an unknown agent ID and a terminal agent', async () => {
				const chat = await createTestChatWithModerator('Add By ID Refusal Test');
				setGetSessionsCallback(() => [
					{ id: 'term-1', name: 'Shell', toolType: 'terminal', cwd: '/tmp' },
				]);

				await expect(addParticipantByAgentId(chat.id, ISABELLE_ID)).rejects.toThrow(
					`No agent with ID ${ISABELLE_ID}`
				);
				await expect(addParticipantByAgentId(chat.id, 'term-1')).rejects.toThrow(
					'is a terminal agent'
				);
			});
		});
	});

	// ===========================================================================
	// Test 5.4: routeModeratorResponse forwards to mentioned agents
	// ===========================================================================
	describe('routeModeratorResponse', () => {
		it('spawns mentioned agents', async () => {
			const chat = await createTestChatWithModerator('Forward Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			await routeModeratorResponse(
				chat.id,
				'@Client: Please implement the login form',
				mockProcessManager,
				mockAgentDetector
			);

			const spawnCall = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0]?.prompt?.includes('login form')
			);
			expect(spawnCall).toBeDefined();
		});

		it.each([
			['its first turn', undefined],
			['a follow-up turn', 'provider-session-1'],
		])(
			'tells a participant on %s that an Auto Run document needs checkbox tasks',
			async (_turn, agentSessionId) => {
				const agent = await mockAgentDetector.getAgent('claude-code');
				vi.mocked(mockAgentDetector.getAgent).mockResolvedValue({
					...agent!,
					resumeArgs: (id: string) => ['--resume', id],
				});
				const chat = await createTestChatWithModerator('Document Format Test');
				await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
				if (agentSessionId) await updateParticipant(chat.id, 'Client', { agentSessionId });

				await routeModeratorResponse(
					chat.id,
					'@Client: Write a playbook for the login form',
					mockProcessManager,
					mockAgentDetector
				);

				const spawn = mockProcessManager.spawn.mock.calls.find((call) =>
					call[0]?.prompt?.includes('login form')
				)?.[0];
				// Only the first turn introduces the participant
				expect(spawn?.prompt.includes('## Your Role')).toBe(!agentSessionId);
				expect(spawn?.prompt).toContain('MUST be a `- [ ]` checkbox task');
			}
		);

		it('retries a prose-only acknowledgement of explicitly mentioned participants', async () => {
			const chat = await createTestChatWithModerator('Missing Mention Retry Test');
			await addParticipant(chat.id, 'Codex Reviewer', 'codex', mockProcessManager);
			await routeUserMessage(
				chat.id,
				'@Codex-Reviewer review the migration plan',
				mockProcessManager,
				mockAgentDetector
			);
			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'The review has been assigned to the participant.',
				mockProcessManager,
				mockAgentDetector
			);

			const retrySpawn = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0]?.sessionId?.includes(`group-chat-${chat.id}-moderator-`)
			);
			expect(retrySpawn).toBeDefined();
			expect(retrySpawn?.[0].prompt).toContain('## Routing Correction');
			expect(retrySpawn?.[0].prompt).toContain(
				'Participants explicitly addressed by the user: @Codex-Reviewer'
			);
			expect(retrySpawn?.[0].prompt).toContain('The review has been assigned to the participant.');

			const messages = await readLog(chat.logPath);
			expect(messages.filter((entry) => entry.from === 'user')).toHaveLength(1);
			expect(messages.some((entry) => entry.from === 'moderator')).toBe(false);
		});

		it('rejects a second prose-only acknowledgement instead of presenting it as final', async () => {
			const chat = await createTestChatWithModerator('Missing Mention Rejection Test');
			await addParticipant(chat.id, 'Client', 'codex', mockProcessManager);
			await routeUserMessage(
				chat.id,
				'@Client review the migration plan',
				mockProcessManager,
				mockAgentDetector
			);
			await routeModeratorResponse(
				chat.id,
				'The review has been assigned.',
				mockProcessManager,
				mockAgentDetector
			);
			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'The participant is working now.',
				mockProcessManager,
				mockAgentDetector
			);

			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			const messages = await readLog(chat.logPath);
			expect(messages.some((entry) => entry.from === 'moderator')).toBe(false);
			expect(
				messages.some(
					(entry) =>
						entry.from === 'system' &&
						entry.content.includes('after one retry') &&
						entry.content.includes('@Client')
				)
			).toBe(true);

			const history = await getGroupChatHistory(chat.id);
			expect(history).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						participantName: 'Moderator',
						type: 'error',
					}),
				])
			);
		});

		it('accepts an executable handoff produced by the correction turn', async () => {
			const chat = await createTestChatWithModerator('Missing Mention Recovery Test');
			await addParticipant(chat.id, 'Client', 'codex', mockProcessManager);
			await routeUserMessage(
				chat.id,
				'@Client review the migration plan',
				mockProcessManager,
				mockAgentDetector
			);
			await routeModeratorResponse(
				chat.id,
				'The review has been assigned.',
				mockProcessManager,
				mockAgentDetector
			);
			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'@Client: Review the migration plan and report any conflicts.',
				mockProcessManager,
				mockAgentDetector
			);

			const participantSpawn = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0]?.sessionId?.includes(`group-chat-${chat.id}-participant-Client-`)
			);
			expect(participantSpawn).toBeDefined();
			const messages = await readLog(chat.logPath);
			expect(
				messages.some((entry) => entry.from === 'moderator' && entry.content.startsWith('@Client:'))
			).toBe(true);
		});

		it('retries a partial handoff and starts every requested participant after correction', async () => {
			const chat = await createTestChatWithModerator('Partial Handoff Recovery Test');
			await addParticipant(chat.id, 'Codex Reviewer', 'codex', mockProcessManager);
			await addParticipant(chat.id, 'Codex Tester', 'codex', mockProcessManager);
			await routeUserMessage(
				chat.id,
				'@Codex-Reviewer review the migration and @Codex-Tester test it',
				mockProcessManager,
				mockAgentDetector
			);
			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'@Codex-Reviewer: Review the migration plan.',
				mockProcessManager,
				mockAgentDetector
			);

			const retrySpawn = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0]?.sessionId?.includes(`group-chat-${chat.id}-moderator-`)
			);
			expect(retrySpawn).toBeDefined();
			expect(retrySpawn?.[0].prompt).toContain(
				'Participants explicitly addressed by the user: @Codex-Reviewer, @Codex-Tester'
			);
			expect(
				mockProcessManager.spawn.mock.calls.some((call) =>
					call[0]?.sessionId?.includes(`group-chat-${chat.id}-participant-`)
				)
			).toBe(false);

			mockProcessManager.spawn.mockClear();
			await routeModeratorResponse(
				chat.id,
				'@Codex-Reviewer: Review the migration plan.\n@Codex-Tester: Test the migration plan.',
				mockProcessManager,
				mockAgentDetector
			);

			const participantSessionIds = mockProcessManager.spawn.mock.calls
				.map((call) => call[0]?.sessionId as string)
				.filter((sessionId) => sessionId?.includes(`group-chat-${chat.id}-participant-`));
			expect(participantSessionIds).toEqual(
				expect.arrayContaining([
					expect.stringContaining('-participant-Codex Reviewer-'),
					expect.stringContaining('-participant-Codex Tester-'),
				])
			);
		});

		it('auto-adds and spawns sessions with parentheses from moderator mentions', async () => {
			const chat = await createTestChatWithModerator('Moderator Parentheses Mention Test');
			setGetSessionsCallback(() => [
				{
					id: 'session-cia',
					name: 'CIA Agent (Super Cool)',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
			]);

			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'@CIA-Agent-Super-Cool: review the login form',
				mockProcessManager,
				mockAgentDetector
			);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: 'CIA Agent (Super Cool)',
					}),
				])
			);

			const spawnCall = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0]?.prompt?.includes('review the login form')
			);
			expect(spawnCall).toBeDefined();
		});

		it('auto-adds the parenthesized session when moderator uses its legacy alias', async () => {
			const chat = await createTestChatWithModerator('Moderator Legacy Collision Test');
			setGetSessionsCallback(() => [
				{
					id: 'session-cia-plain',
					name: 'CIA Agent Super Cool',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
				{
					id: 'session-cia-parenthesized',
					name: 'CIA Agent (Super Cool)',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
			]);

			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'@CIA-Agent-(Super-Cool): review the login form',
				mockProcessManager,
				mockAgentDetector
			);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants).toEqual([
				expect.objectContaining({
					name: 'CIA Agent (Super Cool)',
				}),
			]);
		});

		it('does not re-add a participant the user just removed (issue #1100)', async () => {
			// Regression: a moderator turn that finishes after the user removes a
			// participant must not resurrect them via an @mention. This is the
			// large-group-chat "removal does not persist" bug.
			const chat = await createTestChatWithModerator('Removed Participant Guard Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			setGetSessionsCallback(() => [
				{
					id: 'session-client',
					name: 'Client',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
			]);

			await removeParticipant(chat.id, 'Client', mockProcessManager);

			// Moderator output mentions the just-removed participant.
			await routeModeratorResponse(
				chat.id,
				'@Client: keep working on the login form',
				mockProcessManager,
				mockAgentDetector
			);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants.map((p) => p.name)).not.toContain('Client');
		});

		it('clears the removal guard when the user explicitly re-adds the participant', async () => {
			// The guard must not permanently suppress a participant: an explicit
			// re-add restores them, and only a fresh removal re-arms the guard.
			const chat = await createTestChatWithModerator('Removed Participant Reset Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			await removeParticipant(chat.id, 'Client', mockProcessManager);
			// Explicit re-add clears the guard and restores the participant.
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants.map((p) => p.name)).toContain('Client');
		});

		it('auto-adds a stronger-matching session despite a weak existing participant alias', async () => {
			// An existing "Review Bot [Linux]" participant only safe-folds (priority 1)
			// against "@Review-Bot-(Linux)", so it must not shadow the legacy
			// (priority 3) match to the available "Review Bot (Linux)" session.
			const chat = await createTestChatWithModerator('Weak Participant Shadow Test');
			await addParticipant(chat.id, 'Review Bot [Linux]', 'claude-code', mockProcessManager);
			setGetSessionsCallback(() => [
				{
					id: 'session-square',
					name: 'Review Bot [Linux]',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
				{
					id: 'session-round',
					name: 'Review Bot (Linux)',
					toolType: 'codex',
					cwd: '/tmp/project',
				},
			]);
			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'@Review-Bot-(Linux): please investigate',
				mockProcessManager,
				mockAgentDetector
			);

			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants).toEqual(
				expect.arrayContaining([expect.objectContaining({ name: 'Review Bot (Linux)' })])
			);
		});

		it('logs moderator message', async () => {
			const chat = await createTestChatWithModerator('Log Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			await routeModeratorResponse(chat.id, '@Client: Task for you', mockProcessManager);

			const messages = await readLog(chat.logPath);
			expect(
				messages.some((m) => m.from === 'moderator' && m.content.includes('Task for you'))
			).toBe(true);
		});

		it('spawns multiple mentioned agents', async () => {
			const chat = await createTestChatWithModerator('Multi Forward Test');
			const client = await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			const server = await addParticipant(chat.id, 'Server', 'claude-code', mockProcessManager);

			await routeModeratorResponse(
				chat.id,
				'@Client and @Server: Coordinate on API',
				mockProcessManager,
				mockAgentDetector
			);

			const spawnCalls = mockProcessManager.spawn.mock.calls;
			const clientSpawn = spawnCalls.find((call) => call[0]?.prompt?.includes('Client'));
			const serverSpawn = spawnCalls.find((call) => call[0]?.prompt?.includes('Server'));

			expect(clientSpawn).toBeDefined();
			expect(serverSpawn).toBeDefined();
		});

		it('ignores unknown mentions', async () => {
			const chat = await createTestChatWithModerator('Unknown Mention Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			// Clear the write mock after setup
			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'@Unknown: This should not route',
				mockProcessManager,
				mockAgentDetector
			);

			// Should not spawn any participant (since Unknown doesn't exist)
			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
		});

		it('treats unresolved @tokens as plain text without emitting a system warning', async () => {
			const chat = await createTestChatWithModerator('Literal At Symbol Test');
			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;

			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'Please keep the literal @example value in the final message.',
				mockProcessManager,
				mockAgentDetector
			);

			expect(mockProcessManager.spawn).not.toHaveBeenCalled();
			expect(emitMessage).not.toHaveBeenCalledWith(
				chat.id,
				expect.objectContaining({
					from: 'system',
				})
			);
		});

		it('is a no-op for non-existent chat (benign race on moderator exit)', async () => {
			await expect(
				routeModeratorResponse('non-existent-id', 'Hello', mockProcessManager)
			).resolves.toBeUndefined();
		});

		it('works without process manager (log only)', async () => {
			const chat = await createTestChatWithModerator('Log Only Mod Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			mockProcessManager.write.mockClear();

			// No process manager - should still log
			await routeModeratorResponse(chat.id, '@Client: Log only');

			const messages = await readLog(chat.logPath);
			expect(messages.some((m) => m.from === 'moderator')).toBe(true);
		});
	});

	// ===========================================================================
	// Test 5.4b: moderator history entries are classified by what the turn did
	// ===========================================================================
	describe('moderator history entry classification', () => {
		it.each([
			[
				'classifies a turn that forwards work to participants as delegation',
				false,
				'@Client: Please implement the login form',
				'delegation',
			],
			[
				'classifies a plain moderator turn with no mentions as response',
				false,
				'Here is the final summary for the user.',
				'response',
			],
			[
				'classifies the post-round summary turn as synthesis',
				true,
				'Synthesizing: the participants agreed on the approach.',
				'synthesis',
			],
		] as const)('%s', async (_label, isSynthesis, message, expectedType) => {
			const chat = await createTestChatWithModerator('Classify Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			if (isSynthesis)
				await spawnModeratorSynthesis(chat.id, mockProcessManager, mockAgentDetector);

			await routeMod(chat.id, message);

			const history = await getGroupChatHistory(chat.id);
			expect(history.find((e) => e.participantName === 'Moderator')?.type).toBe(expectedType);
		});

		it('injects the executable @mention contract into synthesis prompts', async () => {
			const chat = await createTestChatWithModerator('Synthesis Routing Contract Test');
			await addParticipant(chat.id, 'Codex Reviewer', 'codex', mockProcessManager);
			mockProcessManager.spawn.mockClear();

			await spawnModeratorSynthesis(chat.id, mockProcessManager, mockAgentDetector);

			const synthesisPrompt = mockProcessManager.spawn.mock.calls[0]?.[0]?.prompt ?? '';
			expect(synthesisPrompt).toContain('## Required Routing Protocol');
			expect(synthesisPrompt).toContain(
				'Before responding, verify that every participant you claim is working'
			);
			expect(synthesisPrompt).toContain('- @Codex-Reviewer (codex session)');
		});

		it('records an error entry when a participant fails to spawn', async () => {
			const chat = await createTestChatWithModerator('Spawn Error Classify Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			// Make the participant spawn throw (moderator was already spawned during setup).
			mockProcessManager.spawn = vi.fn().mockImplementation(() => {
				throw new Error('spawn failed');
			});

			await routeModeratorResponse(
				chat.id,
				'@Client: Please implement the login form',
				mockProcessManager,
				mockAgentDetector
			);

			const history = await getGroupChatHistory(chat.id);
			expect(history).toContainEqual(
				expect.objectContaining({
					type: 'error',
					participantName: 'Client',
					summary: 'Failed to start Client: spawn failed',
				})
			);
		});
	});

	// ===========================================================================
	// Test 5.5: routeAgentResponse logs and notifies moderator
	// ===========================================================================
	describe('routeAgentResponse', () => {
		it('logs agent response', async () => {
			const chat = await createTestChatWithModerator('Agent Response Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			await routeAgentResponse(chat.id, 'Client', 'Done implementing the form', mockProcessManager);

			// Should be in log
			const messages = await readLog(chat.logPath);
			expect(messages.some((m) => m.from === 'Client')).toBe(true);
			expect(messages.some((m) => m.content === 'Done implementing the form')).toBe(true);
		});

		it('logs message with participant name as sender', async () => {
			const chat = await createTestChatWithModerator('Sender Name Test');
			await addParticipant(chat.id, 'Backend', 'claude-code', mockProcessManager);

			await routeAgentResponse(chat.id, 'Backend', 'API endpoint created', mockProcessManager);

			const messages = await readLog(chat.logPath);
			const agentMessage = messages.find((m) => m.from === 'Backend');
			expect(agentMessage).toBeDefined();
			expect(agentMessage?.content).toBe('API endpoint created');
		});

		it('does not notify moderator via process manager write', async () => {
			const chat = await createTestChatWithModerator('Format Test');
			await addParticipant(chat.id, 'Frontend', 'claude-code', mockProcessManager);

			mockProcessManager.write.mockClear();

			await routeAgentResponse(chat.id, 'Frontend', 'Component ready', mockProcessManager);

			expect(mockProcessManager.write).not.toHaveBeenCalled();
		});

		it('throws for non-existent chat', async () => {
			await expect(
				routeAgentResponse('non-existent-id', 'Client', 'Hello', mockProcessManager)
			).rejects.toThrow(/not found/i);
		});

		it('throws for unknown participant', async () => {
			const chat = await createTestChatWithModerator('Unknown Agent Test');

			await expect(
				routeAgentResponse(chat.id, 'Unknown', 'Hello', mockProcessManager)
			).rejects.toThrow(/not found/i);
		});

		it('works without process manager (log only)', async () => {
			const chat = await createTestChatWithModerator('Log Only Agent Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			mockProcessManager.write.mockClear();

			// No process manager - should still log
			await routeAgentResponse(chat.id, 'Client', 'Log only response');

			const messages = await readLog(chat.logPath);
			expect(messages.some((m) => m.from === 'Client' && m.content === 'Log only response')).toBe(
				true
			);
		});

		it('handles multiple responses from same agent', async () => {
			const chat = await createTestChatWithModerator('Multi Response Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			await routeAgentResponse(chat.id, 'Client', 'First message', mockProcessManager);
			await routeAgentResponse(chat.id, 'Client', 'Second message', mockProcessManager);

			const messages = await readLog(chat.logPath);
			const clientMessages = messages.filter((m) => m.from === 'Client');
			expect(clientMessages).toHaveLength(2);
		});
	});

	// ===========================================================================
	// Test 5.6: Read-only mode propagation
	// ===========================================================================
	describe('read-only mode propagation', () => {
		it('moderator spawns with the provider read-only args', async () => {
			const chat = await createTestChatWithModerator('Moderator ReadOnly Test');

			await routeUserMessage(chat.id, 'Hello', mockProcessManager, mockAgentDetector);

			// The moderator always runs read-only: the composed args carry the provider readOnlyArgs
			const modCall = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0].sessionId?.includes('moderator')
			);
			expect(modCall).toBeDefined();
			expect(modCall?.[0].args).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
		});

		it('includes READ-ONLY MODE in prompt when readOnly flag is set', async () => {
			const chat = await createTestChatWithModerator('ReadOnly Prompt Test');

			await routeUserMessage(chat.id, 'Hello', mockProcessManager, mockAgentDetector, true);

			// Prompt should include READ-ONLY MODE indicator
			expect(mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: expect.stringContaining('READ-ONLY MODE'),
				})
			);
		});

		it('logs message with readOnly flag when set', async () => {
			const chat = await createTestChatWithModerator('ReadOnly Log Test');

			await routeUserMessage(
				chat.id,
				'Read-only message',
				mockProcessManager,
				mockAgentDetector,
				true
			);

			const messages = await readLog(chat.logPath);
			const userMessage = messages.find((m) => m.from === 'user');
			expect(userMessage).toBeDefined();
			expect(userMessage?.readOnly).toBe(true);
		});

		it('stores readOnly state for the group chat', async () => {
			const chat = await createTestChatWithModerator('ReadOnly State Test');

			// Initially should be false
			expect(getGroupChatReadOnlyState(chat.id)).toBe(false);

			// After sending read-only message, state should be true
			await routeUserMessage(
				chat.id,
				'Read-only message',
				mockProcessManager,
				mockAgentDetector,
				true
			);
			expect(getGroupChatReadOnlyState(chat.id)).toBe(true);

			// After sending non-read-only message, state should be false
			await routeUserMessage(
				chat.id,
				'Normal message',
				mockProcessManager,
				mockAgentDetector,
				false
			);
			expect(getGroupChatReadOnlyState(chat.id)).toBe(false);
		});

		it('does not include READ-ONLY MODE in prompt when readOnly flag is not set', async () => {
			const chat = await createTestChatWithModerator('No ReadOnly Prompt Test');

			await routeUserMessage(
				chat.id,
				'Normal message',
				mockProcessManager,
				mockAgentDetector,
				false
			);

			// The planning guide explains read-only workflows in every prompt, but
			// this ordinary turn must not be marked as actively read-only.
			const spawnCall = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0].prompt?.includes('Normal message')
			);
			expect(spawnCall).toBeDefined();
			expect(spawnCall?.[0].prompt).not.toContain('## User Request (READ-ONLY MODE');
			expect(spawnCall?.[0].prompt).not.toContain('READ-ONLY MODE is active.');
		});

		it.each([
			['readOnly participants spawn with the provider read-only args', true],
			['participants spawn without read-only args when readOnly is not set', undefined],
		] as const)('%s', async (_label, readOnly) => {
			const chat = await createTestChatWithModerator('Participant ReadOnly Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			mockProcessManager.spawn.mockClear();

			await routeMod(chat.id, '@Client: Please handle this task', readOnly);

			const call = mockProcessManager.spawn.mock.calls.find((c) =>
				c[0].sessionId?.includes('participant')
			);
			expect(call).toBeDefined();
			expect(call?.[0].readOnlyMode).toBe(Boolean(readOnly));
			if (readOnly) {
				expect(call?.[0].args).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
				expect(call?.[0].args).not.toContain('--dangerously-skip-permissions');
			} else {
				expect(call?.[0].args).toContain('--dangerously-skip-permissions');
				expect(call?.[0].args).not.toContain('plan');
			}
		});

		it('respawnParticipantWithRecovery propagates full-access and read-only permission args', async () => {
			const chat = await createTestChatWithModerator('Participant Recovery Permission Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			mockProcessManager.spawn.mockClear();
			await respawnParticipantWithRecovery(
				chat.id,
				'Client',
				mockProcessManager,
				mockAgentDetector
			);

			const writableRecoverySpawn = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0].sessionId?.includes('recovery')
			);
			expect(writableRecoverySpawn).toBeDefined();
			expect(writableRecoverySpawn?.[0].readOnlyMode).toBe(false);
			expect(writableRecoverySpawn?.[0].args).toContain('--dangerously-skip-permissions');
			expect(writableRecoverySpawn?.[0].args).not.toContain('plan');

			// Switch the group chat to read-only and verify recovery honors it
			await routeUserMessage(chat.id, 'Inspect only', mockProcessManager, mockAgentDetector, true);
			mockProcessManager.spawn.mockClear();

			await respawnParticipantWithRecovery(
				chat.id,
				'Client',
				mockProcessManager,
				mockAgentDetector
			);

			const readOnlyRecoverySpawn = mockProcessManager.spawn.mock.calls.find((call) =>
				call[0].sessionId?.includes('recovery')
			);
			expect(readOnlyRecoverySpawn).toBeDefined();
			expect(readOnlyRecoverySpawn?.[0].readOnlyMode).toBe(true);
			expect(readOnlyRecoverySpawn?.[0].args).toEqual(
				expect.arrayContaining(['--permission-mode', 'plan', '--disallowedTools=Bash'])
			);
			expect(readOnlyRecoverySpawn?.[0].args).not.toContain('--dangerously-skip-permissions');
		});

		it('auto-added participants are only started once for a moderator handoff', async () => {
			const chat = await createTestChatWithModerator('Auto Add Single Spawn Test');
			setGetSessionsCallback(() => [
				{
					id: 'session-client',
					name: 'Client',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
			]);

			await routeModeratorResponse(
				chat.id,
				'@Client: Please create the requested file',
				mockProcessManager,
				mockAgentDetector
			);

			const participantSpawns = mockProcessManager.spawn.mock.calls.filter((call) =>
				call[0].sessionId?.includes(`group-chat-${chat.id}-participant-Client-`)
			);
			expect(participantSpawns).toHaveLength(1);
		});

		it('does not report auto-add races after the moderator has stopped', async () => {
			const chat = await createTestChatWithModerator('Auto Add Stopped Moderator Test');
			clearAllModeratorSessions();
			mockCaptureException.mockClear();
			setGetSessionsCallback(() => [
				{
					id: 'session-client',
					name: 'Client',
					toolType: 'claude-code',
					cwd: '/tmp/project',
				},
			]);

			await routeModeratorResponse(
				chat.id,
				'@Client: Please create the requested file',
				mockProcessManager,
				mockAgentDetector
			);

			expect(mockCaptureException).not.toHaveBeenCalled();
			expect((await loadGroupChat(chat.id))?.participants).toEqual([]);
		});
	});

	// ===========================================================================
	// Busy-agent gating (requireIdleParticipants)
	// ===========================================================================
	describe('only engaging agents that are free', () => {
		const busyClientSession: GroupChatSessionInfo = {
			id: 'session-client',
			name: 'Client',
			toolType: 'claude-code',
			cwd: '/tmp/project',
			isBusy: true,
		};

		function participantSpawnsFor(chatId: string) {
			return mockProcessManager.spawn.mock.calls.filter((call) =>
				call[0].sessionId?.includes(`group-chat-${chatId}-participant-Client-`)
			);
		}

		/**
		 * Drives the queued-delegation poll loop forward under fake timers until
		 * `done()` reports the handoff landed. Each pass advances one poll interval,
		 * then sleeps briefly on the REAL clock: every poll tick reads the chat from
		 * disk and the delivery writes the log before it spawns, and that I/O only
		 * completes on real event-loop turns. Flushing microtasks alone burned the
		 * whole pass budget in a few milliseconds on a slow CI runner, before the
		 * I/O finished, which is what made these tests flaky. A pass that misses
		 * the I/O is not lost: the next one fires the timer the poller registers
		 * late. 100 passes is 500s of fake time, inside the 15 minute wait budget,
		 * so a give-up can never stand in for a delivery.
		 */
		async function runPollsUntil(done: () => boolean, passes = 100): Promise<void> {
			for (let i = 0; i < passes && !done(); i++) {
				await vi.advanceTimersByTimeAsync(5000);
				await realSleep(20);
			}
		}

		it('holds delegation for a busy agent and says who it is waiting on', async () => {
			const chat = await createTestChatWithModerator('Busy Wait Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			setGetSessionsCallback(() => [busyClientSession]);
			mockProcessManager.spawn.mockClear();

			await routeModeratorResponse(
				chat.id,
				'@Client: Please implement this feature',
				mockProcessManager,
				mockAgentDetector
			);

			expect(participantSpawnsFor(chat.id)).toHaveLength(0);

			// The wait is logged, not just emitted: the moderator reads recent log
			// lines as context, so this is how it learns the work is still pending.
			const messages = await readLog(chat.logPath);
			const systemMessage = messages.find((m) => m.from === 'system');
			expect(systemMessage?.content).toContain('@Client');
			expect(systemMessage?.content).toContain('Waiting');

			clearPendingParticipants(chat.id);
		});

		it('delivers the held delegation once the agent frees up', async () => {
			vi.useFakeTimers();
			try {
				const chat = await createTestChatWithModerator('Busy Then Free Test');
				await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
				let busy = true;
				setGetSessionsCallback(() => [{ ...busyClientSession, isBusy: busy }]);
				mockProcessManager.spawn.mockClear();

				await routeModeratorResponse(
					chat.id,
					'@Client: Please implement this feature',
					mockProcessManager,
					mockAgentDetector
				);
				expect(participantSpawnsFor(chat.id)).toHaveLength(0);

				// Still busy: the poll must not hand the work over early.
				await runPollsUntil(() => false, 2);
				expect(participantSpawnsFor(chat.id)).toHaveLength(0);

				busy = false;
				await runPollsUntil(() => participantSpawnsFor(chat.id).length > 0);
				expect(participantSpawnsFor(chat.id)).toHaveLength(1);

				clearPendingParticipants(chat.id);
			} finally {
				vi.useRealTimers();
			}
		});

		it('gives up on an agent that never frees up and says so', async () => {
			const previousEmitMessage = groupChatEmitters.emitMessage;
			vi.useFakeTimers();
			try {
				const chat = await createTestChatWithModerator('Busy Forever Test');
				await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
				setGetSessionsCallback(() => [busyClientSession]);
				mockProcessManager.spawn.mockClear();
				const emitMessage = vi.fn();
				groupChatEmitters.emitMessage = emitMessage;

				await routeModeratorResponse(
					chat.id,
					'@Client: Please implement this feature',
					mockProcessManager,
					mockAgentDetector
				);

				// Past the 15 minute wait budget, then keep pumping until the give-up
				// announcement is actually on disk. Reaching the deadline only starts
				// it: the announce runs in a floating async chain and writes the log
				// file, so a fixed number of timer passes followed by a single read
				// can land between the last poll and that write - which is what made
				// this test fail on every run rather than only under load.
				let gaveUp = false;
				for (let i = 0; i < 400 && !gaveUp; i++) {
					await vi.advanceTimersByTimeAsync(5000);
					await vi.advanceTimersByTimeAsync(0);
					const written = await readLog(chat.logPath);
					gaveUp = written.some((m) => m.from === 'system' && m.content.includes('Gave up'));
				}
				expect(gaveUp).toBe(true);
				expect(participantSpawnsFor(chat.id)).toHaveLength(0);

				clearPendingParticipants(chat.id);
			} finally {
				groupChatEmitters.emitMessage = previousEmitMessage;
				vi.useRealTimers();
			}
		});

		it('releases a held delegation when the chat opts out mid-wait', async () => {
			vi.useFakeTimers();
			try {
				const chat = await createTestChatWithModerator('Busy Opt Out Mid Wait Test');
				await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
				setGetSessionsCallback(() => [busyClientSession]);
				mockProcessManager.spawn.mockClear();

				await routeModeratorResponse(
					chat.id,
					'@Client: Please implement this feature',
					mockProcessManager,
					mockAgentDetector
				);
				await runPollsUntil(() => false, 2);
				expect(participantSpawnsFor(chat.id)).toHaveLength(0);

				// The user flips the toggle off in Edit Group Chat while the agent is
				// still busy: the waiting delegation must go in on the next poll
				// rather than sit out the rest of the wait budget.
				await updateGroupChat(chat.id, { requireIdleParticipants: false });

				// The release path writes its "No longer waiting" line to the log file
				// before it spawns; runPollsUntil gives that real I/O time to land.
				await runPollsUntil(() => participantSpawnsFor(chat.id).length > 0);
				expect(participantSpawnsFor(chat.id)).toHaveLength(1);

				const messages = await readLog(chat.logPath);
				expect(
					messages.some((m) => m.from === 'system' && m.content.includes('No longer waiting'))
				).toBe(true);

				clearPendingParticipants(chat.id);
			} finally {
				vi.useRealTimers();
			}
		});

		it('stops waiting when the chat is stopped', async () => {
			vi.useFakeTimers();
			try {
				const chat = await createTestChatWithModerator('Busy Cancel Test');
				await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
				let busy = true;
				setGetSessionsCallback(() => [{ ...busyClientSession, isBusy: busy }]);
				mockProcessManager.spawn.mockClear();

				await routeModeratorResponse(
					chat.id,
					'@Client: Please implement this feature',
					mockProcessManager,
					mockAgentDetector
				);

				clearPendingParticipants(chat.id);
				busy = false;
				await runPollsUntil(() => false, 3);

				// The agent freed up, but the chat is no longer waiting on it.
				expect(participantSpawnsFor(chat.id)).toHaveLength(0);
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([
			['delegates to a busy agent when the chat opted out', true, () => [busyClientSession], true],
			[
				'delegates to an idle agent with the default setting on',
				false,
				() => [{ ...busyClientSession, isBusy: false }],
				false,
			],
			[
				'still delegates when the agent has no matching Maestro agent to probe',
				false,
				() => [],
				false,
			],
		] as const)('%s', async (_label, optOut, getSessions, checkNoSystemLog) => {
			const chat = await createTestChatWithModerator('Immediate Delegation Test');
			if (optOut) await updateGroupChat(chat.id, { requireIdleParticipants: false });
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			setGetSessionsCallback(getSessions);
			mockProcessManager.spawn.mockClear();

			await routeMod(chat.id, '@Client: Please implement this feature');

			expect(participantSpawnsFor(chat.id)).toHaveLength(1);
			if (checkNoSystemLog) {
				const messages = await readLog(chat.logPath);
				expect(messages.some((m) => m.from === 'system')).toBe(false);
			}
		});

		it('holds Auto Run for a busy agent and triggers it once free', async () => {
			vi.useFakeTimers();
			const emitAutoRunTriggered = vi.fn();
			try {
				const chat = await createTestChatWithModerator('Busy Auto Run Test');
				await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
				let busy = true;
				setGetSessionsCallback(() => [
					{
						...busyClientSession,
						isBusy: busy,
						autoRunFolderPath: '/tmp/project/.maestro/playbooks',
					},
				]);
				groupChatEmitters.emitAutoRunTriggered = emitAutoRunTriggered;

				await routeModeratorResponse(
					chat.id,
					'!autorun @Client',
					mockProcessManager,
					mockAgentDetector
				);

				expect(emitAutoRunTriggered).not.toHaveBeenCalled();

				busy = false;
				await runPollsUntil(() => emitAutoRunTriggered.mock.calls.length > 0);
				expect(emitAutoRunTriggered).toHaveBeenCalledTimes(1);
				// The participant's agent id rides along, so the renderer starts the run
				// on that agent even after a rename.
				expect(emitAutoRunTriggered).toHaveBeenCalledWith(
					chat.id,
					'Client',
					undefined,
					'session-client'
				);

				clearPendingParticipants(chat.id);
			} finally {
				groupChatEmitters.emitAutoRunTriggered = undefined;
				vi.useRealTimers();
			}
		});
	});

	// ===========================================================================
	// Edge cases and integration scenarios
	// ===========================================================================
	describe('edge cases', () => {
		it('handles full message flow', async () => {
			const chat = await createTestChatWithModerator('Full Flow Test');
			await addParticipant(chat.id, 'Dev', 'claude-code', mockProcessManager);

			// User message
			await routeUserMessage(
				chat.id,
				'Please help me build a feature',
				mockProcessManager,
				mockAgentDetector
			);

			// Moderator response
			await routeModeratorResponse(chat.id, '@Dev: Build the feature', mockProcessManager);

			// Agent response
			await routeAgentResponse(chat.id, 'Dev', 'Feature built!', mockProcessManager);

			const messages = await readLog(chat.logPath);
			expect(messages.filter((m) => m.from === 'user')).toHaveLength(1);
			expect(messages.filter((m) => m.from === 'moderator')).toHaveLength(1);
			expect(messages.filter((m) => m.from === 'Dev')).toHaveLength(1);
		});

		it('handles special characters in messages', async () => {
			const chat = await createTestChatWithModerator('Special Char Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);

			await routeUserMessage(
				chat.id,
				'Message with pipes | and newlines\nand more',
				mockProcessManager,
				mockAgentDetector
			);

			const messages = await readLog(chat.logPath);
			const userMessage = messages.find((m) => m.from === 'user');
			expect(userMessage?.content).toBe('Message with pipes | and newlines\nand more');
		});

		it('handles concurrent routing', async () => {
			const chat = await createTestChatWithModerator('Concurrent Test');
			await addParticipant(chat.id, 'Agent1', 'claude-code', mockProcessManager);
			await addParticipant(chat.id, 'Agent2', 'claude-code', mockProcessManager);

			// Send multiple messages concurrently
			await Promise.all([
				routeAgentResponse(chat.id, 'Agent1', 'Response 1', mockProcessManager),
				routeAgentResponse(chat.id, 'Agent2', 'Response 2', mockProcessManager),
			]);

			const messages = await readLog(chat.logPath);
			expect(messages.filter((m) => m.from === 'Agent1' || m.from === 'Agent2')).toHaveLength(2);
		});
	});

	// ===========================================================================
	// Test 5.7: SSH remote execution for group chat participants
	// ===========================================================================
	describe('Maestro system prompt', () => {
		/** What the agent reads from the system prompt file its arguments name. */
		const deliveredSystemPrompt = (args: string[]) =>
			readFileSync(args[args.indexOf('--append-system-prompt-file') + 1], 'utf8');

		const nativeAgent = () =>
			vi.mocked(mockAgentDetector.getAgent).mockResolvedValue({
				id: 'claude-code',
				name: 'Claude Code',
				binaryName: 'claude',
				command: 'claude',
				args: ['--print'],
				available: true,
				path: '/usr/local/bin/claude',
				capabilities: { supportsAppendSystemPrompt: true },
			} as any);

		beforeEach(() => {
			vi.mocked(platformDetection.isWindows).mockReturnValue(false);
		});

		afterEach(async () => {
			const actual = await vi.importActual<typeof import('../../../shared/platformDetection')>(
				'../../../shared/platformDetection'
			);
			vi.mocked(platformDetection.isWindows).mockImplementation(actual.isWindows);
			mockBuildMaestroSystemPromptForSession.mockReset();
			mockBuildMaestroSystemPromptForSession.mockResolvedValue(undefined);
			mockBuildPluginSystemPromptSections.mockReset();
			mockBuildPluginSystemPromptSections.mockReturnValue(undefined);
		});

		it('gives the moderator only the plugin sections (no Maestro agent behind it)', async () => {
			const chat = await createTestChatWithModerator('Moderator Sections Test');
			nativeAgent();
			mockBuildPluginSystemPromptSections.mockReturnValue('PLUGIN SECTIONS');

			await routeUserMessage(chat.id, 'Hello', mockProcessManager, mockAgentDetector);

			expect(mockBuildPluginSystemPromptSections).toHaveBeenCalledWith({ isSsh: false });
			expect(mockBuildMaestroSystemPromptForSession).not.toHaveBeenCalled();
			const moderatorSpawn = vi
				.mocked(mockProcessManager.spawn)
				.mock.calls.find((call) => call[0]?.sessionId?.includes('-moderator-'));
			const args = moderatorSpawn?.[0].args as string[];
			expect(deliveredSystemPrompt(args)).toBe('PLUGIN SECTIONS');
		});

		it('passes nothing to the moderator when no plugin section applies', async () => {
			const chat = await createTestChatWithModerator('Moderator No Sections Test');
			nativeAgent();

			await routeUserMessage(chat.id, 'Hello', mockProcessManager, mockAgentDetector);

			const moderatorSpawn = vi
				.mocked(mockProcessManager.spawn)
				.mock.calls.find((call) => call[0]?.sessionId?.includes('-moderator-'));
			expect(moderatorSpawn?.[0].args).not.toContain('--append-system-prompt-file');
		});

		it("gives a participant its own agent's full Maestro system prompt", async () => {
			const chat = await createTestChatWithModerator('Participant Prompt Test');
			setGetSessionsCallback(() => [
				{ id: 'agent-client', name: 'Client', toolType: 'claude-code', cwd: '/tmp/client' },
			]);
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			nativeAgent();
			mockBuildMaestroSystemPromptForSession.mockResolvedValue('FULL PROMPT FOR CLIENT');

			await routeModeratorResponse(
				chat.id,
				'@Client: Please implement the login form',
				mockProcessManager,
				mockAgentDetector
			);

			expect(mockBuildMaestroSystemPromptForSession).toHaveBeenCalledWith('agent-client');
			const participantSpawn = vi
				.mocked(mockProcessManager.spawn)
				.mock.calls.find((call) => call[0]?.prompt?.includes('login form'));
			const args = participantSpawn?.[0].args as string[];
			expect(deliveredSystemPrompt(args)).toBe('FULL PROMPT FOR CLIENT');
		});

		it('falls back to plugin sections for a participant with no matching agent', async () => {
			const chat = await createTestChatWithModerator('Participant Fallback Test');
			await addParticipant(chat.id, 'Client', 'claude-code', mockProcessManager);
			nativeAgent();
			mockBuildPluginSystemPromptSections.mockReturnValue('PLUGIN ONLY');

			await routeModeratorResponse(
				chat.id,
				'@Client: Please implement the login form',
				mockProcessManager,
				mockAgentDetector
			);

			const participantSpawn = vi
				.mocked(mockProcessManager.spawn)
				.mock.calls.find((call) => call[0]?.prompt?.includes('login form'));
			const args = participantSpawn?.[0].args as string[];
			expect(deliveredSystemPrompt(args)).toBe('PLUGIN ONLY');
		});
	});

	describe('SSH remote participant support', () => {
		const sshRemoteConfig = {
			enabled: true,
			remoteId: 'remote-1',
			workingDirOverride: '/home/user/project',
		};

		const mockSshStore = {
			getSshRemotes: vi
				.fn()
				.mockReturnValue([
					{ id: 'remote-1', name: 'PedTome', host: 'pedtome.local', user: 'user', enabled: true },
				]),
		};

		beforeEach(() => {
			// Configure the SSH wrapping mock to return transformed spawn config
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['-t', 'user@pedtome.local', 'claude', '--print'],
				cwd: '/home/user/project',
				prompt: 'test prompt',
				customEnvVars: {},
				sshRemoteUsed: { name: 'PedTome' },
			});
		});

		afterEach(() => {
			// Clear the module-level callbacks after SSH tests
			setGetSessionsCallback(() => []);
			mockWrapSpawnWithSsh.mockReset();
		});

		it('user-mention auto-add stores SSH participant metadata without spawning yet', async () => {
			const chat = await createTestChatWithModerator('SSH User Mention Test');

			// Set up a session with SSH config that the router can discover
			const sshSession: GroupChatSessionInfo = {
				id: 'ses-ssh-1',
				name: 'RemoteAgent',
				toolType: 'claude-code',
				cwd: '/home/user/project',
				sshRemoteName: 'PedTome',
				sshRemoteConfig,
			};
			setGetSessionsCallback(() => [sshSession]);
			setSshStore(mockSshStore);

			// User mentions @RemoteAgent - this should auto-add with SSH config
			await routeUserMessage(
				chat.id,
				'@RemoteAgent: please help',
				mockProcessManager,
				mockAgentDetector
			);

			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			const updatedChat = await loadGroupChat(chat.id);
			expect(updatedChat?.participants).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: 'RemoteAgent',
						sshRemoteName: 'PedTome',
					}),
				])
			);
		});

		async function setupSshParticipant(
			chatTitle: string,
			name: string,
			extra: Partial<GroupChatSessionInfo> = {}
		) {
			const chat = await createTestChatWithModerator(chatTitle);
			const sshSession: GroupChatSessionInfo = {
				id: `ses-${name}`,
				name,
				toolType: 'claude-code',
				cwd: '/home/user/project',
				sshRemoteName: 'PedTome',
				sshRemoteConfig,
				...extra,
			};
			setGetSessionsCallback(() => [sshSession]);
			setSshStore(mockSshStore);
			await addParticipant(
				chat.id,
				name,
				'claude-code',
				mockProcessManager,
				'/home/user/project',
				mockAgentDetector,
				{},
				undefined,
				{ sshRemoteName: 'PedTome', sshRemoteConfig },
				mockSshStore
			);
			return chat;
		}

		it('moderator-mention participant spawn applies SSH wrapping', async () => {
			const chat = await setupSshParticipant('SSH Moderator Mention Test', 'SSHWorker');
			mockWrapSpawnWithSsh.mockClear();

			await routeMod(chat.id, '@SSHWorker: implement the feature');

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(1);
			const [wrapConfig, wrapSsh, wrapStore] = mockWrapSpawnWithSsh.mock.calls[0];
			expect(wrapConfig).toEqual(
				expect.objectContaining({ command: expect.any(String), agentBinaryName: 'claude' })
			);
			expect(wrapSsh).toEqual(sshRemoteConfig);
			expect(wrapStore.getSshRemotes()).toEqual(mockSshStore.getSshRemotes());
		});

		it('does not apply SSH wrapping for non-SSH sessions', async () => {
			const chat = await createTestChatWithModerator('No SSH Test');

			const localSession: GroupChatSessionInfo = {
				id: 'ses-local-1',
				name: 'LocalAgent',
				toolType: 'claude-code',
				cwd: '/Users/dev/project',
			};
			setGetSessionsCallback(() => [localSession]);
			setSshStore(mockSshStore);

			await routeUser(chat.id, '@LocalAgent: help please');

			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
		});

		// #1895: a Mac with no local agent CLIs still runs SSH agents.
		const notInstalledLocally = () =>
			vi.mocked(mockAgentDetector.getAgent).mockResolvedValue({
				id: 'claude-code',
				name: 'Claude Code',
				binaryName: 'claude',
				command: 'claude',
				args: ['--print'],
				available: false,
				capabilities: {},
			} as never);

		it('spawns an SSH participant whose provider is not installed locally', async () => {
			const chat = await setupSshParticipant('SSH Not Local Participant', 'RemoteOnly');
			notInstalledLocally();
			mockWrapSpawnWithSsh.mockClear();

			await routeMod(chat.id, '@RemoteOnly: implement the feature');

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
				expect.objectContaining({ agentBinaryName: 'claude' }),
				sshRemoteConfig,
				expect.objectContaining({ getSshRemotes: expect.any(Function) })
			);
		});

		it.each([
			['the remote home when no override is set', undefined, ''],
			['the working directory override', '/home/dev/work/repo', '/home/dev/work/repo'],
		])('runs an SSH moderator in %s, never the local home', async (_label, override, cwd) => {
			const moderatorSsh = { enabled: true, remoteId: 'remote-1', workingDirOverride: override };
			const chat = await createGroupChat('SSH Moderator Cwd', 'claude-code', {
				sshRemoteConfig: moderatorSsh,
			});
			createdChats.push(chat.id);
			await spawnModerator(chat, mockProcessManager);
			setSshStore(mockSshStore);
			notInstalledLocally();
			mockWrapSpawnWithSsh.mockClear();

			await routeUser(chat.id, 'hello');

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
				expect.objectContaining({ cwd }),
				moderatorSsh,
				expect.objectContaining({ getSshRemotes: expect.any(Function) })
			);
			expect(mockWrapSpawnWithSsh.mock.calls[0][0].cwd).not.toBe(os.homedir());
		});

		it("runs an SSH participant on its agent's own remote binary", async () => {
			const chat = await setupSshParticipant('SSH Custom Binary Test', 'PinnedRemote', {
				customPath: '/opt/remote/claude',
			});
			mockWrapSpawnWithSsh.mockClear();

			await routeMod(chat.id, '@PinnedRemote: implement the feature');

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(1);
			expect(mockWrapSpawnWithSsh.mock.calls[0][0]).toEqual(
				expect.objectContaining({ agentBinaryName: '/opt/remote/claude' })
			);
		});
	});

	describe('canSpawnGroupChatAgent / moderatorCwd', () => {
		it('lets an SSH spawn through when the provider is missing locally', () => {
			const missing = { id: 'claude-code', available: false };
			expect(canSpawnGroupChatAgent(missing, { enabled: true })).toBe(true);
			expect(canSpawnGroupChatAgent(missing, { enabled: false })).toBe(false);
			expect(canSpawnGroupChatAgent(missing, undefined)).toBe(false);
			expect(canSpawnGroupChatAgent({ ...missing, available: true }, undefined)).toBe(true);
			expect(canSpawnGroupChatAgent(null, { enabled: true })).toBe(false);
		});

		it('lets an ACP Agent through, whose command detection never finds', () => {
			expect(canSpawnGroupChatAgent({ id: 'acp', available: false }, undefined)).toBe(true);
		});

		it('keeps a local moderator in the local home', () => {
			expect(moderatorCwd(undefined)).toBe(os.homedir());
			expect(moderatorCwd({ enabled: false, workingDirOverride: '/x' })).toBe(os.homedir());
			expect(moderatorCwd({ enabled: true })).toBe('');
			expect(moderatorCwd({ enabled: true, workingDirOverride: ' /srv/app ' })).toBe('/srv/app');
		});
	});

	describe("a participant's own custom binary", () => {
		afterEach(() => {
			setGetSessionsCallback(() => []);
		});

		const participantSpawnFor = (chatId: string, name: string) =>
			mockProcessManager.spawn.mock.calls.find((call) =>
				call[0]?.sessionId?.includes(`group-chat-${chatId}-participant-${name}-`)
			)?.[0];

		it.each([
			[
				'runs the binary its agent names, as its tab would',
				'Pinned',
				process.execPath,
				process.execPath,
			],
			[
				"falls back to the provider's binary when the agent's own path is not executable",
				'Missing',
				'/definitely/not/a/claude-binary',
				'/usr/local/bin/claude',
			],
		] as const)('%s', async (_label, name, customPath, expectedCommand) => {
			const chat = await createTestChatWithModerator(`Participant Binary ${name}`);
			setGetSessionsCallback(() => [
				{
					id: `ses-${name}`,
					name,
					toolType: 'claude-code',
					cwd: '/tmp/project',
					customPath,
				},
			]);
			await addParticipant(chat.id, name, 'claude-code', mockProcessManager, '/tmp/project');
			mockProcessManager.spawn.mockClear();

			await routeMod(chat.id, `@${name}: implement the feature`);

			expect(participantSpawnFor(chat.id, name)?.command).toBe(expectedCommand);
		});
	});

	// ===========================================================================
	// Turn supervision: the budget is SILENCE, not wall clock
	// ===========================================================================
	describe('turn supervision', () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		const IDLE_MS = 10 * 60 * 1000;
		const MAX_MS = 30 * 60 * 1000;

		/**
		 * The id a turn actually spawns under. `getModeratorSessionId` returns the
		 * per-chat PREFIX; every turn appends a timestamp to it, and that full id is
		 * what the process manager and the liveness events both speak.
		 */
		function moderatorTurnSessionId(chatId: string): string {
			return `${getModeratorSessionId(chatId)}-1700000000000`;
		}

		it('gives up on a moderator that goes silent, and kills its process', async () => {
			const emitMessage = vi.fn();
			const emitStateChange = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;
			groupChatEmitters.emitStateChange = emitStateChange;

			const chat = await createTestChatWithModerator('Silent moderator');
			const sessionId = moderatorTurnSessionId(chat.id);
			setModeratorResponseTimeout(chat.id, mockProcessManager, sessionId);

			vi.advanceTimersByTime(IDLE_MS);

			expect(emitMessage).toHaveBeenCalledWith(
				chat.id,
				expect.objectContaining({ content: expect.stringContaining('went silent') })
			);
			expect(emitStateChange).toHaveBeenCalledWith(chat.id, 'idle');
			// Reporting a failure while leaving the cause running is the worse half of
			// the original bug: the room was told nothing had been implemented while
			// the process it gave up on went on committing and starting a push. The
			// FULL session id must reach kill - the prefix matches nothing.
			expect(mockProcessManager.kill).toHaveBeenCalledWith(sessionId);

			groupChatEmitters.emitStateChange = undefined;
		});

		// The regression this whole change exists for. A wall-clock timer armed at
		// dispatch declared a participant dead at ten minutes while its transcript
		// showed 19-41 events per minute straight through the cutoff.
		it('never gives up on a moderator that keeps producing output', async () => {
			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;

			const chat = await createTestChatWithModerator('Busy moderator');
			const sessionId = moderatorTurnSessionId(chat.id);
			setModeratorResponseTimeout(chat.id, mockProcessManager, sessionId);

			// Twenty minutes of steady work: twice the old hard deadline, still
			// inside both the silence budget and the ceiling.
			for (let elapsed = 0; elapsed < MAX_MS - IDLE_MS; elapsed += 60_000) {
				vi.advanceTimersByTime(60_000);
				noteGroupChatActivity(sessionId);
			}

			expect(emitMessage).not.toHaveBeenCalled();
			expect(mockProcessManager.kill).not.toHaveBeenCalled();

			clearModeratorResponseTimeout(chat.id);
		});

		it('still stops a moderator that chatters past the hard ceiling', async () => {
			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;

			const chat = await createTestChatWithModerator('Chattering moderator');
			const sessionId = moderatorTurnSessionId(chat.id);
			setModeratorResponseTimeout(chat.id, mockProcessManager, sessionId);

			// Output every five minutes forever: the silence budget never expires.
			for (let elapsed = 0; elapsed < MAX_MS; elapsed += 5 * 60 * 1000) {
				vi.advanceTimersByTime(5 * 60 * 1000);
				noteGroupChatActivity(sessionId);
			}

			expect(emitMessage).toHaveBeenCalledWith(
				chat.id,
				expect.objectContaining({
					content: expect.stringContaining('exceeded the single-turn limit'),
				})
			);
			expect(mockProcessManager.kill).toHaveBeenCalledWith(sessionId);
		});

		it('stops supervising once the turn is cleared', async () => {
			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;

			const chat = await createTestChatWithModerator('Finished moderator');
			setModeratorResponseTimeout(chat.id, mockProcessManager, moderatorTurnSessionId(chat.id));
			clearModeratorResponseTimeout(chat.id);

			vi.advanceTimersByTime(MAX_MS * 2);

			expect(emitMessage).not.toHaveBeenCalled();
			expect(mockProcessManager.kill).not.toHaveBeenCalled();
		});

		it('ignores liveness for sessions it is not supervising', async () => {
			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;

			const chat = await createTestChatWithModerator('Unrelated liveness');
			setModeratorResponseTimeout(chat.id, mockProcessManager, moderatorTurnSessionId(chat.id));

			// Neither of these belongs to this chat, so neither may re-arm it.
			expect(() => noteGroupChatActivity('some-agent-session-ai-1')).not.toThrow();
			expect(() =>
				noteGroupChatActivity('group-chat-00000000-0000-4000-8000-000000000000-moderator-1')
			).not.toThrow();

			vi.advanceTimersByTime(IDLE_MS);
			expect(emitMessage).toHaveBeenCalledWith(
				chat.id,
				expect.objectContaining({ content: expect.stringContaining('went silent') })
			);
		});

		/**
		 * Dispatch a participant so its silence budget is armed, and hand back the
		 * id the process actually spawned under - the same id the liveness listener
		 * reports activity on.
		 */
		async function dispatchParticipant(chatId: string, name: string): Promise<string> {
			await addParticipant(chatId, name, 'claude-code', mockProcessManager);
			await routeModeratorResponse(
				chatId,
				`@${name}: Build the feature`,
				mockProcessManager,
				mockAgentDetector
			);
			const sessionId = getParticipantSessionId(chatId, name);
			if (!sessionId) throw new Error(`Participant ${name} did not spawn a session`);
			return sessionId;
		}

		// The participant half of the same regression: this is the one the user hit,
		// where a working agent was declared dead and the room was told nothing had
		// been implemented while the process went on committing.
		it('never gives up on a participant that keeps producing output', async () => {
			const chat = await createTestChatWithModerator('Busy participant');
			const sessionId = await dispatchParticipant(chat.id, 'Dev');

			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;
			vi.mocked(mockProcessManager.kill).mockClear();

			// Twenty minutes of steady work: twice the old hard deadline.
			for (let elapsed = 0; elapsed < MAX_MS - IDLE_MS; elapsed += 60_000) {
				await vi.advanceTimersByTimeAsync(60_000);
				noteGroupChatActivity(sessionId);
			}

			expect(emitMessage).not.toHaveBeenCalled();
			expect(mockProcessManager.kill).not.toHaveBeenCalled();
		});

		it('gives up on a silent participant, killing the session it spawned', async () => {
			const chat = await createTestChatWithModerator('Silent participant');
			const sessionId = await dispatchParticipant(chat.id, 'Dev');

			const emitMessage = vi.fn();
			groupChatEmitters.emitMessage = emitMessage;
			vi.mocked(mockProcessManager.kill).mockClear();

			await vi.advanceTimersByTimeAsync(IDLE_MS);

			expect(emitMessage).toHaveBeenCalledWith(
				chat.id,
				expect.objectContaining({ content: expect.stringContaining('@Dev went silent') })
			);
			// The participant's own session, never the moderator's or the user's agent.
			expect(mockProcessManager.kill).toHaveBeenCalledWith(sessionId);
		});
	});

	// ===========================================================================
	// Stopping a running moderator (GD23 a)
	// ===========================================================================
	describe('stopping a running moderator', () => {
		it('kills the running turn by its full session id, not the per-chat prefix', async () => {
			const chat = await createTestChatWithModerator('Stop Moderator Test');
			await routeUserMessage(chat.id, 'Start the work', mockProcessManager, mockAgentDetector);
			const spawnedId = vi.mocked(mockProcessManager.spawn).mock.calls.at(-1)![0].sessionId;
			const prefix = getModeratorSessionId(chat.id);
			// ProcessManager.kill matches exact keys: the prefix names no running process
			expect(spawnedId).not.toBe(prefix);
			vi.mocked(mockProcessManager.kill).mockClear();

			await killModerator(chat.id, mockProcessManager);

			expect(mockProcessManager.kill).toHaveBeenCalledWith(spawnedId);
		});
	});
});
