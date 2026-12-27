/**
 * The models a feature asks for one short answer (Auto Drive's decision, a
 * delegation summary, the refusal check).
 *
 * The library owns the question and what the answer means. The host owns the
 * model: which source the user chose for the task, the local engine, and the
 * provider turn behind it. Nothing falls back: a model that cannot answer is
 * `unavailable`, with a reason a person can act on.
 */

import type { HelperTurnLaunch } from '../../helperTurnLaunch';
import type { LocalModelAssignment, LocalModelTaskId } from '../../local-models/tasks';
import type { HostedStatelessHelper } from '../agents/hosted-launch';

export interface HelperAnswerRequest {
	taskId: LocalModelTaskId;
	system: string;
	prompt: string;
	maxTokens: number;
	contextTokens: number;
	jsonSchema: Record<string, unknown>;
	timeoutMs: number;
	/** The agent the answer is about. */
	agentId: string;
	launch: HelperTurnLaunch;
	launchFeature: HostedStatelessHelper;
	/** Run on this instead of the task's assignment. */
	assignment?: LocalModelAssignment;
	/** Nobody is waiting on the answer. */
	background?: boolean;
}

export type HelperAnswer =
	/** `json` is null when the text held no JSON object. */
	| { status: 'ok'; json: unknown; text: string }
	| { status: 'off' }
	| { status: 'timed-out' }
	| { status: 'unavailable'; reason: string; code?: string };

export interface ProviderAnswerRequest {
	/**
	 * The task whose Model Map slot names the provider. Leave it out for a job that
	 * runs on the agent's own provider whatever the Model Map says.
	 */
	taskId?: LocalModelTaskId;
	prompt: string;
	/** The agent the answer is about. */
	agentId: string;
	launch: HelperTurnLaunch;
	launchFeature: HostedStatelessHelper;
	timeoutMs: number;
	/** An agent's own choice for the task, in place of the stored assignment. */
	assignment?: LocalModelAssignment;
}

export type ProviderAnswer = { ok: true; response: string } | { ok: false; reason: string };

/** What the host lends a feature that asks a model. */
export interface HelperModels {
	/** One JSON answer from the source the task runs on. */
	answer(request: HelperAnswerRequest): Promise<HelperAnswer>;
	/** One answer from a provider's cheap model, with no tab and no tools. */
	askProvider(request: ProviderAnswerRequest): Promise<ProviderAnswer>;
	/** A core prompt, with the user's own edits applied. */
	prompt(id: string): string;
}
