/**
 * The typed WebSocket protocol's version, and the frames a host pushes over it.
 *
 * A client reads both from one request, `host_capabilities`: the reply names the
 * version, the message types the host answers, and the frames it pushes to that
 * client. The headless host (`maestro-cli host`) serves the CLI secret on
 * loopback only and does not declare them.
 */

/**
 * Bump on a breaking change: a message or frame removed or renamed, a field
 * removed or given another shape (replies included), or a frame no longer sent
 * to clients that had it. An addition does not bump it, because the lists show
 * it. `typedProtocol.test.ts` pins the sets this version stands for; it cannot
 * see a field change, so that bump is the author's to make.
 */
export const TYPED_PROTOCOL_VERSION = 1;

/**
 * Every frame a host sends without a request for it. The broadcast methods
 * take only these types, so a new push frame does not compile until it is named here.
 *
 * A name in a client's `frames` means the host can push it on that connection, not
 * that one is on its way. The client's `subscribe` message still decides which
 * sessions it hears about: `tool_event` and `thinking_chunk` arrive only while it
 * is subscribed to that session, as does `queue_changed` for a client the CLI
 * secret did not admit, and `session_output`, `session_exit`, `terminal_data` and
 * `user_input` arrive for every session until it subscribes to one, then for that
 * one only.
 */
export const PUSH_FRAME_TYPES = [
	'active_session_changed',
	'agentRun:eventAppended',
	'agentRun:updated',
	'autorun_docs_changed',
	'autorun_state',
	'bionify_reading_mode',
	'bridge.event',
	'connected',
	'context_operation_complete',
	'context_operation_progress',
	'cue_activity_event',
	'cue_subscriptions_changed',
	'custom_commands',
	'group_chat_message',
	'group_chat_state_change',
	'groups_changed',
	'notification_event',
	'queue_changed',
	'session_added',
	'session_exit',
	'session_live',
	'session_offline',
	'session_output',
	'session_removed',
	'session_state_change',
	'sessions_list',
	'settings_changed',
	'tabs_changed',
	'terminal_data',
	'theme',
	'thinking_chunk',
	'tool_event',
	'user_input',
] as const;

export type PushFrameType = (typeof PUSH_FRAME_TYPES)[number];

/** A frame as the broadcast methods take it. */
export type PushFrame = { type: PushFrameType } & Record<string, unknown>;
