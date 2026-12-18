/**
 * A Cappella route decision - what the Brain decided to do with an utterance.
 *
 * This is the one shape that crosses every layer: a Brain provider produces it,
 * the session service validates and announces it, the dispatch executor performs
 * it, and every client narrates it. The JSON Schema below is exported alongside
 * the type on purpose: Phase 07 compiles it into a GBNF grammar so a local model
 * is structurally incapable of emitting an invalid decision, and a second,
 * drifting copy of the shape would defeat that.
 */

/** Where the prompt goes: the conductor, or one specific agent by id. */
export type RouteTarget = 'conductor' | { sessionId: string };

/**
 * What to do with tabs on the target:
 *   current - use whatever tab is active
 *   new     - open a fresh AI tab, named `tabName` when the Brain suggested one
 *   recall  - return to an existing tab by `tabId` ("back to the auth one")
 */
export const ROUTE_TAB_ACTIONS = ['current', 'new', 'recall'] as const;

export type RouteTabAction = (typeof ROUTE_TAB_ACTIONS)[number];

/**
 * What the decision asks for once the agent and tab are picked:
 *   send     - deliver `prompt` to that tab (the default when absent)
 *   navigate - take the user there and send nothing ("go to the auth tab")
 *
 * Navigation rides on the route decision rather than a shape of its own because
 * picking an agent and a tab IS the hard part, and every Brain already does it
 * under one grammar. A navigation is a route whose prompt is not sent.
 */
export const ROUTE_INTENTS = ['send', 'navigate', 'operate'] as const;

export type RouteIntent = (typeof ROUTE_INTENTS)[number];

export interface RouteDecision {
	target: RouteTarget;
	tabAction: RouteTabAction;
	/** Required by `recall`; ignored otherwise. */
	tabId?: string;
	/** Suggested name for a `new` tab. */
	tabName?: string;
	/** What to actually send the agent, cleaned of routing chatter. */
	prompt: string;
	/** 0 to 1. A low-confidence decision may be confirmed out loud before dispatch. */
	confidence: number;
	/** `navigate` lands the user on the target without sending anything. Absent means `send`. */
	// operate interprets prompt as an interface command, never an agent message.
	intent?: RouteIntent;
	/**
	 * When set, this is NOT a dispatch: it is one spoken line the user has to
	 * answer before anything is sent ("the backend agent or the API agent?").
	 *
	 * A field on the decision rather than a separate return type because every
	 * layer between the Brain and the floor already carries a `RouteDecision`, and
	 * a second parallel shape would need the same grammar, the same validation and
	 * the same event. The invariant that makes it safe is one line of code:
	 * {@link isClarification} is checked before dispatch, never after.
	 */
	clarify?: string;
	/**
	 * When set, this turn is CONVERSATION, not a request: one spoken line back,
	 * the floor stays open, and no agent is touched.
	 *
	 * The difference from {@link clarify} is what the Conductor is missing.
	 * `clarify` means "I know you asked for something and I need one fact before I
	 * can send it" - there is a pending request, and it is re-routed once you
	 * answer. `reply` means there is no request yet: you are thinking out loud,
	 * and it is talking with you until a task exists. A clarification resolves in
	 * one exchange; a conversation can run for as many as it takes.
	 *
	 * Both are optional fields with a guard rather than a discriminated union for
	 * the reason given above: the grammar the local model is constrained by
	 * compiles from this schema, and a `oneOf` over the whole object is far more
	 * grammar surface than one more optional string.
	 */
	reply?: string;
}

/**
 * True when the decision is a question rather than an instruction.
 *
 * The one guard between a low-confidence guess and a spoken instruction landing
 * in the wrong repository. Anything that dispatches must check it first.
 */
export function isClarification(decision: RouteDecision): boolean {
	return typeof decision.clarify === 'string' && decision.clarify.trim().length > 0;
}

/**
 * True when the decision is conversation rather than an instruction.
 *
 * Checked before dispatch, alongside {@link isClarification}: between them they
 * are the only two ways a turn ends without an agent hearing anything.
 */
export function isConversationalReply(decision: RouteDecision): boolean {
	return typeof decision.reply === 'string' && decision.reply.trim().length > 0;
}

/**
 * True when the decision does not reach an agent at all.
 *
 * One predicate for the two non-dispatch outcomes, so a caller that only wants
 * to know "does this go to an agent" cannot check one and forget the other.
 */
export function holdsTheFloor(decision: RouteDecision): boolean {
	return isClarification(decision) || isConversationalReply(decision);
}

/** True when the decision targets the conductor rather than a specific agent. */
export function isConductorTarget(target: RouteTarget): target is 'conductor' {
	return target === 'conductor';
}

/** The agent id a decision targets, or null for the conductor. */
export function routeTargetSessionId(target: RouteTarget): string | null {
	return isConductorTarget(target) ? null : target.sessionId;
}

/**
 * JSON Schema (draft-07 subset) for `RouteDecision`, kept deliberately plain so
 * it survives compilation to a GBNF grammar: no `$ref`, no conditionals, and a
 * closed `oneOf` for the target. Keep this in sync with the type above; the
 * shape is small enough that duplication is cheaper than a code generator.
 */
export const ROUTE_DECISION_JSON_SCHEMA = {
	$schema: 'http://json-schema.org/draft-07/schema#',
	title: 'RouteDecision',
	type: 'object',
	properties: {
		target: {
			oneOf: [
				{ type: 'string', const: 'conductor' },
				{
					type: 'object',
					properties: { sessionId: { type: 'string' } },
					required: ['sessionId'],
					additionalProperties: false,
				},
			],
		},
		tabAction: { type: 'string', enum: ROUTE_TAB_ACTIONS },
		tabId: { type: 'string' },
		tabName: { type: 'string' },
		prompt: { type: 'string' },
		confidence: { type: 'number', minimum: 0, maximum: 1 },
		intent: { type: 'string', enum: ROUTE_INTENTS },
		clarify: { type: 'string' },
		reply: { type: 'string' },
	},
	required: ['target', 'tabAction', 'prompt', 'confidence'],
	additionalProperties: false,
} as const;

/** An optional string, as a grammar has to spell it: present, and possibly null. */
const NULLABLE_STRING = { oneOf: [{ type: 'null' }, { type: 'string' }] } as const;

/**
 * The same decision for a grammar-constrained LOCAL model.
 *
 * A llama.cpp grammar compiled from a JSON Schema has no notion of `required`:
 * every listed property is emitted, in order. Held to the schema above, a local
 * model therefore HAS to write a `clarify` and a `reply` on every turn, and a
 * non-empty one turns the decision into a question (see {@link holdsTheFloor}),
 * so no utterance could ever reach an agent. Here the five optional fields may
 * be `null`, which `parseRouteDecision` reads as absent.
 *
 * A server that takes the schema as a response format honors `required`, so an
 * endpoint is sent {@link ROUTE_DECISION_JSON_SCHEMA} unchanged.
 */
export const ROUTE_DECISION_GRAMMAR_SCHEMA = {
	...ROUTE_DECISION_JSON_SCHEMA,
	properties: {
		...ROUTE_DECISION_JSON_SCHEMA.properties,
		tabId: NULLABLE_STRING,
		tabName: NULLABLE_STRING,
		intent: { oneOf: [{ type: 'null' }, { type: 'string', enum: ROUTE_INTENTS }] },
		clarify: NULLABLE_STRING,
		reply: NULLABLE_STRING,
	},
} as const;

/** A bound conversation delivers the whole utterance itself, without consulting a routing brain. */
export function conversationScopeDecision(utterance: string): RouteDecision {
	return { target: 'conductor', tabAction: 'current', prompt: utterance.trim(), confidence: 1 };
}
