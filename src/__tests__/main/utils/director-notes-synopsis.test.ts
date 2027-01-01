/**
 * What a Director's Notes synopsis does with a reply Claude Code flagged as an
 * error, and which binary, arguments and environment it runs with. The error is
 * raised by the real Claude parser from a `result` envelope, as in the app.
 */

import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/director-notes-prompt', () => ({
	buildDirectorNotesSynopsisPrompt: vi.fn(async () => ({
		prompt: 'write the synopsis',
		agentCount: 2,
		entryCount: 9,
	})),
}));
vi.mock('../../../main/utils/director-notes-shared-history', () => ({
	prepareSharedHistoryForSynopsis: vi.fn(async () => undefined),
}));
vi.mock('../../../main/prompt-manager', () => ({ getPrompt: () => 'base prompt' }));

import {
	generateDirectorNotesSynopsis,
	readConfiguredSynopsisOverrides,
	type GenerateDirectorNotesSynopsisParams,
} from '../../../main/utils/director-notes-synopsis';
import { ClaudeOutputParser } from '../../../shared/maestro-lib/parsers/claude-output-parser';
import { getAgentDefinition } from '../../../shared/maestro-lib/providers/definitions';

const NARRATIVE = {
	version: 1,
	sections: [
		{
			kind: 'accomplishments',
			title: 'Accomplishments',
			// Words an error pattern matches: they must not decide what the reply is.
			items: [{ text: 'Fixed the rate limit exceeded and 401 unauthorized handling.' }],
		},
	],
};
const REPLY = `I now have full coverage. Writing the synopsis.\n\n${JSON.stringify(NARRATIVE)}`;

const envelope = (over: Record<string, unknown>) => ({
	type: 'result',
	subtype: 'success',
	is_error: true,
	stop_reason: 'end_turn',
	session_id: 'sess-1',
	...over,
});

/** A narrative whose one section holds these items. */
const narrativeWith = (items: unknown[]) =>
	JSON.stringify({ version: 1, sections: [{ ...NARRATIVE.sections[0], items }] });

/** A process manager whose one turn ends on `result` and exits 1. */
function processManagerEndingOn(result: Record<string, unknown>) {
	const pm = new EventEmitter() as EventEmitter & {
		spawn: ReturnType<typeof vi.fn>;
		kill: ReturnType<typeof vi.fn>;
	};
	pm.kill = vi.fn();
	pm.spawn = vi.fn((config: { sessionId: string }) => {
		queueMicrotask(() => {
			const error = new ClaudeOutputParser().detectErrorFromParsed(result);
			if (error) pm.emit('agent-error', config.sessionId, error);
			pm.emit('exit', config.sessionId, 1);
		});
		return { pid: 42, success: true };
	});
	return pm;
}

function params(
	processManager: ReturnType<typeof processManagerEndingOn>,
	over: Partial<GenerateDirectorNotesSynopsisParams> = {}
): GenerateDirectorNotesSynopsisParams {
	const agent = {
		...getAgentDefinition('claude-code'),
		available: true,
		path: '/usr/local/bin/claude',
		capabilities: {},
	};
	return {
		lookbackDays: 7,
		provider: 'claude-code',
		processManager: processManager as never,
		agentDetector: { getAgent: async () => agent, detectAgents: async () => [agent] } as never,
		agentConfigsStore: { get: () => ({}) } as never,
		historyManager: {} as never,
		sessionNameMap: new Map(),
		excludeSessionIds: new Set(),
		idealEndState: '',
		...over,
	};
}

describe('generateDirectorNotesSynopsis with a turn flagged as an error', () => {
	beforeEach(() => vi.clearAllMocks());

	it.each([true, false])('accepts a complete narrative (parseNarrative: %s)', async (parse) => {
		const pm = processManagerEndingOn(envelope({ result: REPLY }));
		const result = await generateDirectorNotesSynopsis(params(pm, { parseNarrative: parse }));
		expect(result).toMatchObject({ success: true, synopsis: REPLY });
		expect(result.narrative).toEqual(parse ? NARRATIVE : undefined);
	});

	it.each([
		// Captured from claude 2.1.358 with an expired login (ids removed).
		[
			'an expired login',
			envelope({
				stop_reason: 'stop_sequence',
				terminal_reason: 'api_error',
				api_error_status: null,
				permission_denials: [],
				result:
					'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs',
			}),
		],
		['a narrative cut off mid-way', envelope({ result: REPLY.slice(0, -20) })],
		['a narrative with no sections', envelope({ result: '{"version":1,"sections":[]}' })],
		['a narrative whose sections are empty', envelope({ result: narrativeWith([]) })],
		[
			'a narrative with only blank item text',
			envelope({ result: narrativeWith([{ text: '' }, { text: ' \n\t' }]) }),
		],
	])('still fails on %s', async (_name, result) => {
		const outcome = await generateDirectorNotesSynopsis(params(processManagerEndingOn(result)));
		expect(outcome.success).toBe(false);
		expect(outcome.error).toContain('Synopsis generation failed');
	});
});

describe('readConfiguredSynopsisOverrides', () => {
	const custom = {
		customPath: '/opt/claude',
		customArgs: '--foo',
		customEnvVars: { CLAUDE_CONFIG_DIR: '/accounts/work' },
	};
	const read = (settings: unknown, provider: string) =>
		readConfiguredSynopsisOverrides({ get: () => settings }, provider as never);

	it('returns the configured binary, args and env for the configured provider', () => {
		expect(read({ provider: 'claude-code', ...custom }, 'claude-code')).toEqual(custom);
		// No stored provider means the default one.
		expect(read(custom, 'claude-code')).toEqual(custom);
	});

	it('returns nothing for auto-selection, another provider, or no settings', () => {
		expect(read({ provider: 'claude-code', ...custom }, 'auto')).toEqual({});
		expect(read({ provider: 'claude-code', ...custom }, 'codex')).toEqual({});
		expect(read(undefined, 'codex')).toEqual({});
	});
});
