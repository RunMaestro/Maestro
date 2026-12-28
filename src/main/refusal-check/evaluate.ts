/** The refusal check (maestro-lib) on this app's own models. */

import { endpointModelRunsHere, findLocalModelEndpoint } from '../../shared/local-models/endpoints';
import { MODEL_SERVER_ENDPOINT_ID } from '../../shared/local-models/model-server';
import { resolveLocalModelAssignment } from '../../shared/local-models/tasks';
import {
	checkReplyForRefusal as checkReply,
	type RefusalCheckModel,
	type RefusalCheckRequest,
} from '../../shared/maestro-lib/refusal/check-reply';
import { REFUSAL_CHECK_TASK_ID, type RefusalCheckVerdict } from '../../shared/proseRefusal';
import { getConfiguredLocalModelEndpoints } from '../local-models/endpoint-service';
import { answerLocally } from '../local-models/helper-answer';
import { readLocalModelAssignments, sourceForAssignment } from '../local-models/sources';
import { getPrompt } from '../prompt-manager';

export type { RefusalCheckRequest };

function leavesOwnMachines(): string | null {
	const source = sourceForAssignment(
		resolveLocalModelAssignment(readLocalModelAssignments(), REFUSAL_CHECK_TASK_ID)
	);
	// A local model runs here or on a Maestro Pool member, both the user's own.
	if (source?.type !== 'endpoint' || source.endpointId === MODEL_SERVER_ENDPOINT_ID) return null;
	const found = findLocalModelEndpoint(getConfiguredLocalModelEndpoints(), source.endpointId);
	// A missing or disabled endpoint is the router's to report.
	if (!found.ok || endpointModelRunsHere(found.endpoint, source.model)) return null;
	return `${source.model} does not run on your own computers, and a reply is only checked by a model that does.`;
}

const model: RefusalCheckModel = {
	leavesOwnMachines,
	answer: async (request) => {
		const answer = await answerLocally(request);
		// The task has no agent path, so a provider slot already resolved to `off`.
		return answer.status === 'use-provider' ? { status: 'off' } : answer;
	},
	prompt: getPrompt,
};

export function checkReplyForRefusal(request: RefusalCheckRequest): Promise<RefusalCheckVerdict> {
	return checkReply(request, model);
}
