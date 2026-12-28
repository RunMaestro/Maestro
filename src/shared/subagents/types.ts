/**
 * What the Subagents view knows about a subagent, in the words every reader
 * shares: the Right Bar tab, the running-count badges and `maestro-cli
 * subagents`. Two sources feed it. The tab's own log carries the live tool calls
 * (`metadata.parentToolUseId`); the provider's transcripts on disk carry what the
 * log lacks (a nested subagent's own steps, how a background one ended, and the
 * full prompt and answer, which stored logs cut at 4,000 characters).
 */

/**
 * `stopped`: its process ended before it did (Stop, a quit, a killed task, or a turn
 * that ended while it worked in the background).
 * `unknown`: its turn is over and the files were not read since, or its start cannot be
 * placed in a turn.
 */
export type SubagentStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';

/** One thing a subagent did: a tool call, or text it wrote between calls. */
export type SubagentStep =
	| {
			kind: 'tool';
			id: string;
			name: string;
			input?: unknown;
			output?: unknown;
			status: 'running' | 'completed' | 'failed';
			timestamp?: number;
	  }
	| {
			kind: 'text';
			id: string;
			text: string;
			/** A message it was sent while it worked, rather than its own words. */
			received?: boolean;
			timestamp?: number;
	  };

/** A subagent as its provider's files on disk state it. */
export interface SubagentRecord {
	/** The tool call that started it: its key in the tab's log. */
	toolCallId: string;
	/** The provider's own id for the subagent. */
	agentId: string;
	/** The subagent that started this one, when it is nested. */
	parentAgentId?: string;
	agentType?: string;
	description?: string;
	model?: string;
	background: boolean;
	/** How its transcript ends, or null while the transcript has no ending. */
	ended: 'completed' | 'failed' | null;
	startedAt?: number;
	/** When its transcript last grew; the end time once `ended` is set. */
	lastActivityAt?: number;
	/**
	 * How far off the two times may be, either way, when another machine wrote them. They
	 * are on this machine's clock, and absent when that machine's could not be read.
	 */
	timeErrorMs?: number;
}

/** When a read of a tab's subagent files began, and whether the tab was working then. */
export interface SubagentReadMoment {
	at: number;
	duringTurn: boolean;
}

/** One subagent's whole story, read from its transcript. */
export interface SubagentDetail {
	record: SubagentRecord;
	prompt: string;
	steps: SubagentStep[];
	/** Its final reply, or null while it has none. */
	answer: string | null;
}

/** One subagent in a tab's tree. */
export interface SubagentNode {
	/** The tool-call id that started it. */
	id: string;
	name: string;
	agentType?: string;
	model?: string;
	status: SubagentStatus;
	background: boolean;
	startedAt?: number;
	endedAt?: number;
	/** 0 for a subagent the tab itself started. */
	depth: number;
	parentId?: string;
	/** Steps the tab's log holds. The disk transcript can hold more. */
	steps: SubagentStep[];
	prompt?: string;
	answer?: string;
	children: SubagentNode[];
}

export interface SubagentTree {
	roots: SubagentNode[];
	/** Every node, parents before their children. */
	nodes: SubagentNode[];
	runningCount: number;
}
