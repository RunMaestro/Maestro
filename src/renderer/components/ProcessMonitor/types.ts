import type { Session, Group, Theme, GroupChat } from '../../types';
import type { AgentModeKind } from '../../utils/agentModeLabels';

export interface ProcessMonitorProps {
	theme: Theme;
	sessions: Session[];
	groups: Group[];
	groupChats?: GroupChat[];
	onClose: () => void;
	onNavigateToSession?: (sessionId: string, tabId?: string, processType?: string) => void;
	onNavigateToGroupChat?: (groupChatId: string) => void;
}

export interface ActiveProcess {
	sessionId: string;
	toolType: string;
	pid: number;
	cwd: string;
	isTerminal: boolean;
	isBatchMode: boolean;
	startTime?: number;
	command?: string;
	args?: string[];
	isCueRun?: boolean;
	cueRunId?: string;
	cueSessionName?: string;
	cueSubscriptionName?: string;
	cueEventType?: string;
	childProcesses?: Array<{ pid: number; command: string }>;
	/** Env vars Maestro is explicitly setting on this process (global + agent + session overrides). */
	maestroEnvVars?: Record<string, string>;
	/** For SSH spawns: the agent invocation running on the remote host. */
	sshRemoteCommand?: string;
	/** CPU of the process and its descendants; 100 is one core. Absent for SSH and on the first sample. */
	cpuPercent?: number;
	/** Resident memory of the process and its descendants. Absent for SSH. */
	memoryBytes?: number;
}

export type ProcessTypeTag =
	| 'ai'
	| 'terminal'
	| 'batch'
	| 'synopsis'
	| 'moderator'
	| 'participant'
	| 'wizard'
	| 'wizard-gen'
	| 'cue'
	| 'cue-assist'
	/** An ephemeral `cross-agent-*` consult spawned by an `@mention`. */
	| 'consult'
	/** A process that belongs to no agent, chat or automation the app still knows. */
	| 'other';

/** The fields of an agent its mode pill reads. */
export type ModeAgent = Pick<
	Session,
	'id' | 'liftedTo' | 'sessionSshRemoteConfig' | 'sshConnectionFailed'
>;

/** Where a row sits when the table is grouped by Left Bar group. */
export interface ProcessSection {
	id: string;
	label: string;
	emoji?: string;
	/** Position among the sections: Left Bar groups first, then the special sections. */
	order: number;
}

/** One running process, resolved to the names the user knows it by. */
export interface ProcessRow {
	id: string;
	process: ActiveProcess;
	type: ProcessTypeTag;
	section: ProcessSection;
	/** Who is running it: an agent, a chat participant, or the feature that owns it. */
	agentName: string;
	/** What it is for: the tab, terminal command, chat or Cue subscription. */
	taskName: string;
	providerLabel: string;
	/** Where the work happens. Any mode but `local` means the PID is only a local client. */
	hostMode: AgentModeKind;
	/**
	 * The row's agent, for its mode pill (`AgentModePill`): the one mark of mode, the same as the
	 * Left Bar row. Never a remote's name or a transport badge of its own.
	 */
	modeAgent?: ModeAgent;
	sessionId?: string;
	tabId?: string;
	/** The tab's own name, absent when the user never named it. */
	tabName?: string;
	agentSessionId?: string;
	groupChatId?: string;
}

/** Rows drawn under one heading, with the heading's identity. */
export interface ProcessBand {
	id: string;
	label: string;
	emoji?: string;
	rows: ProcessRow[];
}

/** One visible line of the table, in drawn order. */
export type ProcessTableEntry =
	| { kind: 'band'; id: string; band: ProcessBand; isCollapsed: boolean }
	| { kind: 'row'; id: string; row: ProcessRow; bandId?: string };

export interface ProcessDetailData {
	processSessionId: string;
	pid: number;
	toolType: string;
	cwd: string;
	startTime: number;
	command?: string;
	args?: string[];
	agentSessionId?: string;
	sessionName?: string;
	processType?: string;
	isAutoRun?: boolean;
	cueRunId?: string;
	cueSubscriptionName?: string;
	cueEventType?: string;
	cueSessionName?: string;
	tabName?: string;
	childProcesses?: Array<{ pid: number; command: string }>;
	maestroEnvVars?: Record<string, string>;
	/** For SSH spawns: the agent invocation running on the remote host. */
	sshRemoteCommand?: string;
}
