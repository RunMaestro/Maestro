// Gist create - publish an agent's session transcript to a GitHub gist.
// Routes through the running Maestro desktop app (which holds live tab
// transcripts) and reuses the existing `gh gist create` IPC handler.
//
// `--session` narrows the publish to one provider session instead of the
// agent's open AI tabs. Headless callers (Maestro Relay, playbooks, Cue, CI)
// hold a session id from `send -s <id>` and have no desktop tab, so without it
// they publish whatever unrelated conversation the agent has open.
//
// The desktop screens the transcript for secrets before it publishes. A finding
// refuses the gist and comes back masked; `--allow-secrets` is the CLI's form
// of the modal's "Publish anyway".

import { resolveAgentId } from '../services/storage';
import {
	isSecretScreenRefusal,
	secretScreenReportLines,
	SECRETS_FOUND_CODE,
	type SecretFinding,
} from '../../shared/secretScan';
import type { CreateGistResult } from '../../shared/gitUtils';
import { exitCodeForError } from '../exit-codes';
import {
	emitCodedError,
	exitIfMaestroNotRunning,
	sendSimpleCommand,
} from '../services/session-command';
import { errorText } from '../../shared/serializeError';

interface GistCreateOptions {
	description?: string;
	public?: boolean;
	session?: string;
	allowSecrets?: boolean;
}

interface GistCreateResponse {
	success: boolean;
	agentId?: string;
	agentSessionId?: string;
	gistUrl?: string;
	error?: string;
	code?: string;
	/** Masked. Present when the secret screen refused the publish. */
	secretFindings?: SecretFinding[];
	secretScreenNote?: string;
}

export async function gistCreate(agentIdArg: string, options: GistCreateOptions): Promise<void> {
	let agentId: string;
	try {
		agentId = resolveAgentId(agentIdArg);
	} catch (error) {
		return emitCodedError(errorText(error), 'AGENT_NOT_FOUND', {
			exitCode: exitCodeForError(error),
		});
	}

	const description = options.description ?? '';
	const isPublic = Boolean(options.public);

	// Reject a blank `--session` rather than dropping it: falling through to the
	// agent's open tabs would publish a different conversation than the one the
	// caller named, and a gist is readable by anyone with the URL.
	const agentSessionId = options.session?.trim();
	if (options.session !== undefined && !agentSessionId) {
		return emitCodedError('--session requires a non-empty session id', 'INVALID_SESSION');
	}

	try {
		const result = await sendSimpleCommand<CreateGistResult>(
			{
				type: 'create_gist',
				sessionId: agentId,
				description,
				isPublic,
				...(agentSessionId ? { agentSessionId } : {}),
				...(options.allowSecrets === true ? { allowSecrets: true } : {}),
			},
			'create_gist_result',
			60000
		);

		if (isSecretScreenRefusal(result)) {
			// stdout stays one JSON document; the readable list goes to stderr.
			return emitCodedError(result.error ?? 'Possible secrets found', SECRETS_FOUND_CODE, {
				extra: {
					secretFindings: result.secretFindings,
					...(result.secretScreenNote ? { secretScreenNote: result.secretScreenNote } : {}),
				},
				stderrNote: secretScreenReportLines(result).join('\n'),
			});
		}

		if (!result.success || !result.gistUrl) {
			return emitCodedError(result.error ?? 'Failed to create gist', 'GIST_CREATE_FAILED');
		}

		const response: GistCreateResponse = {
			success: true,
			agentId,
			...(agentSessionId ? { agentSessionId } : {}),
			gistUrl: result.gistUrl,
		};
		console.log(JSON.stringify(response, null, 2));
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: true, indent: 2 });
		return emitCodedError(`Gist creation failed: ${errorText(error)}`, 'GIST_CREATE_FAILED', {
			exitCode: exitCodeForError(error),
		});
	}
}
