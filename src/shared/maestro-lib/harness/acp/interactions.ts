import type {
	PermissionOption,
	PermissionOptionKind,
	RequestPermissionRequest,
	RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type {
	HarnessInteractionCancelReason,
	HarnessInteractionOpenRequest,
	HarnessInteractionOptionKind,
	HarnessInteractionResolution,
} from '../../../harness-control/types';

const OPTION_KINDS: Record<string, HarnessInteractionOptionKind> = {
	allow_once: 'allow-once',
	allow_always: 'allow-always',
	reject_once: 'reject-once',
	reject_always: 'reject-always',
};

/** How the turn that a request belongs to answers it. */
export interface AcpPermissionPolicy {
	mode: 'full' | 'standard' | 'readonly';
	/** False when nobody watches the turn, such as an Auto Run: a request must not wait. */
	attended: boolean;
}

/** Who a permission request is shown to. */
export interface AcpPermissionOwner {
	sessionId: string;
	tabId?: string;
	spawnGeneration: number;
	provider: string;
	/**
	 * Set for `acp` only, whose agent does not know the permission mode. The other
	 * providers were started in their mode, so all they still ask is for the user.
	 */
	policy?: AcpPermissionPolicy;
}

/** The part of `InteractionBroker` a permission request needs. */
export interface AcpPermissionBroker {
	open(request: HarnessInteractionOpenRequest): {
		request: { requestId: string };
		completion: Promise<HarnessInteractionResolution>;
	};
	withdraw(requestId: string, reason?: HarnessInteractionCancelReason): boolean;
}

/** Convert ACP tool-call permission options without losing their stable protocol IDs. */
export function acpPermissionOpenRequest(
	request: RequestPermissionRequest,
	context: AcpPermissionOwner
): HarnessInteractionOpenRequest {
	return {
		sessionId: context.sessionId,
		tabId: context.tabId,
		spawnGeneration: context.spawnGeneration,
		toolCallId: request.toolCall.toolCallId,
		kind: 'permission',
		provider: context.provider,
		title: request.toolCall.title ?? `${context.provider} requests permission`,
		toolName: request.toolCall.name ?? request.toolCall.kind ?? 'tool',
		input: { toolCall: request.toolCall },
		options: request.options.map((option) => ({
			optionId: option.optionId,
			label: option.name,
			kind: OPTION_KINDS[option.kind] ?? 'choice',
		})),
	};
}

/** Resolve the exact ACP option selected by the owner, defaulting cancellation to reject. */
export function acpPermissionResponse(
	resolution: HarnessInteractionResolution
): RequestPermissionResponse {
	if (resolution.outcome === 'selected') {
		return { outcome: { outcome: 'selected', optionId: resolution.optionId } };
	}
	return { outcome: { outcome: 'cancelled' } };
}

/**
 * The answer the turn's permission mode gives by itself, or undefined to ask the user.
 *
 * Full Access takes the one way to allow the call, once if it can. No way, or a choice
 * between several, is a question for a person: Maestro never picks an answer to it.
 */
export function decideAcpPermission(
	options: readonly PermissionOption[],
	{ mode, attended }: AcpPermissionPolicy
): RequestPermissionResponse | undefined {
	const ofKind = (kind: PermissionOptionKind) => options.filter((option) => option.kind === kind);
	const only = (found: PermissionOption[]) =>
		found.length === 1
			? acpPermissionResponse({ outcome: 'selected', optionId: found[0].optionId })
			: undefined;
	const cancelled = acpPermissionResponse({ outcome: 'cancelled', reason: 'owner-unavailable' });

	if (mode === 'full') {
		const once = ofKind('allow_once');
		const allowed = only(once.length > 0 ? once : ofKind('allow_always'));
		return allowed ?? (attended ? undefined : cancelled);
	}
	if (mode === 'standard' && attended) return undefined;
	// A plain "no" lets the agent go on without the call. Never one that it would remember.
	return only(ofKind('reject_once')) ?? cancelled;
}

/**
 * Answer one permission request: by the turn's own policy, else with the exact option its
 * owner chose. A request with no owner, or from another session than the open one, is
 * cancelled. `signal` aborts when the agent no longer waits for the answer.
 */
export async function askAcpPermission(
	broker: AcpPermissionBroker,
	request: RequestPermissionRequest,
	owner: AcpPermissionOwner | undefined,
	openSessionId: string | undefined,
	signal?: AbortSignal
): Promise<RequestPermissionResponse> {
	if (!owner || (openSessionId && request.sessionId !== openSessionId)) {
		return acpPermissionResponse({ outcome: 'cancelled', reason: 'cancelled' });
	}
	const decided = owner.policy && decideAcpPermission(request.options, owner.policy);
	if (decided) return decided;
	const opened = broker.open(acpPermissionOpenRequest(request, owner));
	if (owner.policy && signal) {
		const withdraw = () => void broker.withdraw(opened.request.requestId);
		if (signal.aborted) withdraw();
		else signal.addEventListener('abort', withdraw, { once: true });
	}
	return acpPermissionResponse(await opened.completion);
}
