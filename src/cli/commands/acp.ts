// ACP Agents: the presets a new one can be set up from, and "Test Connection".
//
// The presets are shared data. The check runs in the desktop, in the service the button in
// the agent settings uses, so what it learns is saved where the desktop looks for it.

import {
	ACP_CONNECTION_CHECK_MAX_MS,
	acpAgentTitle,
	acpCapabilityLabels,
	type AcpConnectionResult,
} from '../../shared/acp/connection-check';
import { ACP_PRESETS, acpPresetDescription } from '../../shared/acp/presets';
import { errorText } from '../../shared/serializeError';
import { formatSuccess } from '../output/formatter';
import {
	emitCodedError,
	errorFrameMessage,
	exitIfMaestroNotRunning,
	failCommand,
	sendSimpleCommand,
	type SimpleResult,
} from '../services/session-command';
import { resolveAgentId, resolveSshRemoteId } from '../services/storage';
import { parseAcpPreset } from '../utils/acpPreset';
import { parseCliEnvVars } from '../utils/parse';

/** The desktop gives up first, so its own answer is the one that is shown. */
const REPLY_TIMEOUT_MS = ACP_CONNECTION_CHECK_MAX_MS + 15_000;

export function acpPresets(options: { json?: boolean }): void {
	if (options.json) {
		console.log(JSON.stringify({ success: true, presets: ACP_PRESETS }, null, 2));
		return;
	}
	for (const preset of ACP_PRESETS) {
		console.log(`${preset.id}  ${preset.label}`);
		console.log(`  ${acpPresetDescription(preset)}`);
		console.log(`  Install: ${preset.installHint}`);
		console.log(`  Sign in: ${preset.loginHint}`);
		console.log(`  Docs: ${preset.docsUrl}`);
	}
}

interface AcpCheckOptions {
	acpPreset?: string;
	customPath?: string;
	customArgs?: string;
	env?: string[];
	sshRemote?: string;
	json?: boolean;
}

/** Test a saved agent, or a command line that no agent has yet. It sends no prompt. */
export async function acpCheck(agent: string | undefined, options: AcpCheckOptions): Promise<void> {
	let agentId: string | undefined;
	let reply: SimpleResult & { result?: AcpConnectionResult };
	try {
		const launch = launchFromOptions(options);
		if (agent && launch) {
			throw new Error(
				'Name an agent, or give a command line with --acp-preset or --custom-path, not both.'
			);
		}
		if (!agent && !launch?.customPath) {
			throw new Error('Name an agent, or give a command line with --acp-preset or --custom-path.');
		}
		agentId = agent ? resolveAgentId(agent) : undefined;
		reply = await sendSimpleCommand<typeof reply>(
			{ type: 'acp_connection_check', ...(agentId ? { sessionId: agentId } : { launch }) },
			'acp_connection_check_result',
			REPLY_TIMEOUT_MS
		);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(errorText(error), options.json);
	}
	const { result } = reply;
	if (!result) {
		return failCommand(
			errorFrameMessage(reply) ?? reply.error ?? 'The connection test did not run.',
			options.json
		);
	}
	report(result, agentId, options.json);
}

/** The launch the flags describe, as `create-agent` would save it. Undefined without any flag. */
function launchFromOptions(options: AcpCheckOptions): Record<string, unknown> | undefined {
	const { acpPreset, customPath, customArgs, env = [], sshRemote } = options;
	const given = [acpPreset, customPath, customArgs, sshRemote].some((flag) => flag !== undefined);
	if (!given && env.length === 0) return undefined;
	const preset = acpPreset === undefined ? undefined : parseAcpPreset(acpPreset);
	return {
		acpPresetId: preset?.acpPresetId ?? undefined,
		customPath: customPath ?? preset?.customPath,
		customArgs: customArgs ?? preset?.customArgs,
		customEnvVars: env.length > 0 ? parseCliEnvVars(env) : undefined,
		sshRemoteId: sshRemote === undefined ? undefined : resolveSshRemoteId(sshRemote),
	};
}

function report(result: AcpConnectionResult, agentId: string | undefined, json?: boolean): void {
	const { handshake } = result;
	if (!result.ok) {
		return emitCodedError(result.error.message, result.error.type.toUpperCase(), {
			json: json === true,
			extra: { ...(agentId ? { agentId } : {}), ...(handshake ? { handshake } : {}) },
			stderrNote:
				handshake && !json
					? `The program started and answered as ${acpAgentTitle(handshake)}.`
					: undefined,
		});
	}
	const { capabilities, modelCount, modeCount } = result;
	if (json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					...(agentId ? { agentId } : {}),
					handshake: result.handshake,
					capabilities,
					modelCount,
					modeCount,
				},
				null,
				2
			)
		);
		return;
	}
	console.log(formatSuccess(`Connected to ${acpAgentTitle(result.handshake)}`));
	const lines: Array<[string, string]> = [
		['Supported', acpCapabilityLabels(capabilities.supported)],
		['Not supported', acpCapabilityLabels(capabilities.unsupported)],
		['Not known before its first message', acpCapabilityLabels(capabilities.unknown)],
		['Models offered', String(modelCount)],
		['Modes offered', String(modeCount)],
		['Sign-in methods', result.handshake.authMethods.join(', ')],
	];
	for (const [label, value] of lines) if (value) console.log(`  ${label}: ${value}`);
}
