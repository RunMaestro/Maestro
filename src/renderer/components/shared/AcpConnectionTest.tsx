/**
 * AcpConnectionTest - "Test Connection" in the config panel of an ACP agent.
 *
 * What an ACP agent can do is only known from the agent itself. This starts it once with the
 * settings on screen, saved or not, and lists the answer. It sends no message.
 */

import { AlertTriangle, Check, CheckCircle2, Minus, PlugZap } from 'lucide-react';
import type { Theme } from '../../types';
import {
	ACP_CAPABILITY_LABELS,
	type AcpConnectionRequest,
	type AcpConnectionResult,
	type AcpHandshakeInfo,
	type AcpReportedCapability,
} from '../../../shared/acp/connection-check';
import { useAcpConnectionCheck } from '../../hooks/agent/useAcpConnectionCheck';
import { Spinner } from '../ui/Spinner';

export interface AcpConnectionTestProps {
	theme: Theme;
	command: string;
	args: string;
	envVars: Record<string, string>;
	presetId?: AcpConnectionRequest['acpPresetId'];
	/** The agent runs on another machine. With no remote chosen yet, there is nothing to test. */
	isSshEnabled?: boolean;
	sshRemoteId?: string;
}

export function AcpConnectionTest({
	theme,
	command,
	args,
	envVars,
	presetId,
	isSshEnabled = false,
	sshRemoteId,
}: AcpConnectionTestProps) {
	// As the dialogs save them, so the result is stored where the saved agent looks for it.
	const { result, isTesting, test } = useAcpConnectionCheck({
		customPath: command.trim() || undefined,
		customArgs: args.trim() || undefined,
		customEnvVars: Object.keys(envVars).length > 0 ? envVars : undefined,
		acpPresetId: presetId,
		sessionSshRemoteConfig: isSshEnabled
			? { enabled: true, remoteId: sshRemoteId ?? null }
			: undefined,
	});
	const canTest = command.trim() !== '' && (!isSshEnabled || !!sshRemoteId);

	return (
		<div className="mt-3" onClick={(e) => e.stopPropagation()} data-testid="acp-connection-test">
			<div className="flex flex-wrap items-center gap-2">
				<button
					type="button"
					onClick={test}
					disabled={!canTest || isTesting}
					className="px-2 py-1 rounded border inline-flex items-center gap-1 text-xs whitespace-nowrap disabled:opacity-50"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				>
					{isTesting ? <Spinner size={12} /> : <PlugZap className="w-3 h-3" />}
					{isTesting ? 'Testing...' : 'Test Connection'}
				</button>
				<span className="text-xs opacity-50">
					Starts the agent and lists what it can do. No message is sent.
				</span>
			</div>
			<div role="status" className="text-xs select-text">
				{result && <TestResult theme={theme} result={result} />}
			</div>
		</div>
	);
}

function TestResult({ theme, result }: { theme: Theme; result: AcpConnectionResult }) {
	const { handshake } = result;
	const Icon = result.ok ? CheckCircle2 : AlertTriangle;
	const color = result.ok ? theme.colors.success : theme.colors.warning;
	return (
		<div
			className="mt-2 p-2 rounded border flex items-start gap-2"
			style={{ borderColor: color, color: theme.colors.textMain }}
			data-testid={result.ok ? 'acp-connection-ok' : 'acp-connection-failed'}
		>
			<Icon className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color }} />
			<div className="flex-1 min-w-0 space-y-2 break-words">
				<p>{result.ok ? `Connected to ${agentTitle(result.handshake)}.` : result.error.message}</p>
				{!result.ok && handshake && (
					<p style={{ color: theme.colors.textDim }}>
						The program started and answered as {agentTitle(handshake)}.
					</p>
				)}
				{result.ok && <Capabilities theme={theme} result={result} />}
				{handshake && handshake.authMethods.length > 0 && (
					<p style={{ color: theme.colors.textDim }}>
						Sign-in methods: {handshake.authMethods.join(', ')}
					</p>
				)}
			</div>
		</div>
	);
}

function Capabilities({
	theme,
	result: { capabilities, modelCount, modeCount },
}: {
	theme: Theme;
	result: Extract<AcpConnectionResult, { ok: true }>;
}) {
	return (
		<>
			<ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1">
				{capabilities.supported.map((capability) => (
					<li key={capability} className="flex items-center gap-1.5">
						<Check
							className="w-3 h-3 shrink-0"
							style={{ color: theme.colors.success }}
							aria-label="Supported"
						/>
						{ACP_CAPABILITY_LABELS[capability]}
					</li>
				))}
				{capabilities.unsupported.map((capability) => (
					<li
						key={capability}
						className="flex items-center gap-1.5"
						style={{ color: theme.colors.textDim }}
					>
						<Minus className="w-3 h-3 shrink-0" aria-label="Not supported" />
						{ACP_CAPABILITY_LABELS[capability]}
					</li>
				))}
			</ul>
			{capabilities.unknown.length > 0 && (
				<p style={{ color: theme.colors.textDim }}>
					Not known before its first message: {labels(capabilities.unknown)}
				</p>
			)}
			<p style={{ color: theme.colors.textDim }}>
				Models offered: {modelCount}. Modes offered: {modeCount}.
			</p>
		</>
	);
}

const labels = (capabilities: AcpReportedCapability[]) =>
	capabilities.map((capability) => ACP_CAPABILITY_LABELS[capability]).join(', ');

function agentTitle({ name, version, protocolVersion }: AcpHandshakeInfo): string {
	const program = [name ?? 'an agent that gives no name', version].filter(Boolean).join(' ');
	return protocolVersion === undefined ? program : `${program} (ACP version ${protocolVersion})`;
}
