/**
 * The connection check of an ACP agent: what is asked, what comes back, and the words for
 * it. The main process runs the check. The config panel and `maestro-cli` show the result.
 *
 * Every text from the agent in a result is already short plain text. Do not run it.
 */

import type { AgentError } from '../types';
import type {
	AcpCapabilityRecord,
	CapabilityAgent,
	NegotiatedAcpCapabilities,
} from './capabilities';

/** The launch to check. It does not have to belong to a saved agent. */
export type AcpConnectionRequest = Pick<
	CapabilityAgent,
	'customPath' | 'customArgs' | 'customEnvVars' | 'acpPresetId' | 'sessionSshRemoteConfig'
>;

/**
 * The longest a check can take: the limits of `initialize` and `session/new`, and the wait
 * for what a session tells late. A client that waits for the answer must wait longer.
 */
export const ACP_CONNECTION_CHECK_MAX_MS = 200_000;

/** What a user can see of each capability, in the order it is listed. */
export const ACP_CAPABILITY_LABELS = {
	supportsResume: 'Reopen earlier conversations',
	supportsSessionStorage: 'List its earlier conversations',
	supportsImageInput: 'Read images',
	supportsModelSelection: 'Choose the model',
	supportsReadOnlyMode: 'Read-Only mode',
	supportsAdditionalDirectories: 'Additional directories',
	supportsSlashCommands: 'Slash commands',
	supportsUsageStats: 'Report token usage',
	supportsCostTracking: 'Report cost',
} as const satisfies Partial<Record<keyof NegotiatedAcpCapabilities, string>>;

export type AcpReportedCapability = keyof typeof ACP_CAPABILITY_LABELS;

/** `unknown` is for what only a conversation can show: its absence so far proves nothing. */
export type AcpCapabilityReport = Record<
	'supported' | 'unsupported' | 'unknown',
	AcpReportedCapability[]
>;

/** What the agent said about itself in `initialize`. */
export interface AcpHandshakeInfo {
	name?: string;
	version?: string;
	protocolVersion?: number;
	/** Names of the ways to sign in that it offers. */
	authMethods: string[];
}

/** `not_configured`: Maestro never tried, because the settings do not name a start. */
export type AcpConnectionErrorType = AgentError['type'] | 'not_configured';

export type AcpConnectionResult =
	| {
			ok: true;
			handshake: AcpHandshakeInfo;
			capabilities: AcpCapabilityReport;
			modelCount: number;
			modeCount: number;
	  }
	| {
			ok: false;
			error: { type: AcpConnectionErrorType; message: string };
			/** Set when the agent did answer `initialize`, so it is there and speaks ACP. */
			handshake?: AcpHandshakeInfo;
	  };

/** Who answered: the program's name and version, and the protocol version. */
export function acpAgentTitle({ name, version, protocolVersion }: AcpHandshakeInfo): string {
	const program = [name ?? 'an agent that gives no name', version].filter(Boolean).join(' ');
	return protocolVersion === undefined ? program : `${program} (ACP version ${protocolVersion})`;
}

export const acpCapabilityLabels = (capabilities: readonly AcpReportedCapability[]): string =>
	capabilities.map((capability) => ACP_CAPABILITY_LABELS[capability]).join(', ');

const SHOWN_BY_A_SESSION: Partial<Record<AcpReportedCapability, 'commands' | 'usage' | 'cost'>> = {
	supportsSlashCommands: 'commands',
	supportsUsageStats: 'usage',
	supportsCostTracking: 'cost',
};

export function reportAcpCapabilities({
	negotiated,
	observed,
}: AcpCapabilityRecord): AcpCapabilityReport {
	const report: AcpCapabilityReport = { supported: [], unsupported: [], unknown: [] };
	for (const capability of Object.keys(ACP_CAPABILITY_LABELS) as AcpReportedCapability[]) {
		const shownBy = SHOWN_BY_A_SESSION[capability];
		if (negotiated[capability]) report.supported.push(capability);
		else if (shownBy && observed[shownBy] === undefined) report.unknown.push(capability);
		else report.unsupported.push(capability);
	}
	return report;
}
