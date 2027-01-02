/**
 * FederationAutomationSection - Settings > SSH Hosts: the switch for automatic Federation, and
 * what it did, waits on, or could not do, per remote and per SSH agent, each with the one thing a
 * person has to do. "Run Now" runs a pass at once (`maestro-cli federation auto run`).
 */

import { useState } from 'react';
import { Network, Play } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	AutoFederationAgentStatus,
	AutoFederationRemoteStatus,
} from '../../../shared/federationAuto';
import { useSettingsStore } from '../../stores/settingsStore';
import { useFederationAutoStore } from '../../stores/federationAutoStore';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { isWebDesktop } from '../../utils/runtimeContext';
import { notifyToast } from '../../stores/notificationStore';
import { formatRelativeTime } from '../../../shared/formatters';
import { SettingsSectionHeading } from './SettingsSectionHeading';
import { SectionCard, ToggleSettingRow } from './primitives';
import { Spinner } from '../ui/Spinner';

const REMOTE_STATE_LABEL: Record<AutoFederationRemoteStatus['state'], string> = {
	ready: 'Host running',
	'setting-up': 'Setting up',
	waiting: 'Waiting',
	blocked: 'Needs you',
	off: 'Off',
};

const AGENT_STATE_LABEL: Record<AutoFederationAgentStatus['state'], string> = {
	moved: 'Moved',
	pending: 'Pending',
	waiting: 'Waiting',
	blocked: 'Needs you',
	manual: 'Manual',
};

function StatusRow({
	theme,
	name,
	state,
	blocked,
	lines,
	fix,
}: {
	theme: Theme;
	name: string;
	state: string;
	blocked: boolean;
	lines: Array<string | undefined>;
	fix?: string;
}) {
	return (
		<div className="text-xs py-1.5 border-t" style={{ borderColor: theme.colors.border }}>
			<div className="flex items-center justify-between gap-2">
				<span className="font-medium truncate" style={{ color: theme.colors.textMain }}>
					{name}
				</span>
				<span
					className="shrink-0 font-semibold"
					style={{ color: blocked ? theme.colors.error : theme.colors.textMain }}
				>
					{state}
				</span>
			</div>
			{lines.filter(Boolean).map((line) => (
				<p key={line} className="opacity-70 mt-0.5 select-text">
					{line}
				</p>
			))}
			{fix && (
				<p className="mt-0.5 select-text" style={{ color: theme.colors.textMain }}>
					<span className="font-semibold">To fix: </span>
					{fix}
				</p>
			)}
		</div>
	);
}

export function FederationAutomationSection({ theme }: { theme: Theme }) {
	const hostedAgents = useSettingsStore((s) => s.federationHostedAgents);
	const setHostedAgents = useSettingsStore((s) => s.setFederationHostedAgents);
	const autoMove = useSettingsStore((s) => s.federationAutoMove);
	const setAutoMove = useSettingsStore((s) => s.setFederationAutoMove);
	const snapshot = useFederationAutoStore((s) => s.snapshot);
	const [runningNow, setRunningNow] = useState(false);
	const webDesktop = isWebDesktop();
	const desktopOnlyTooltip = 'Manage Federation settings on the Maestro desktop app';

	const runNow = async () => {
		if (webDesktop) return;
		const api = window.maestro?.federation;
		if (!api?.autoRun) return;
		setRunningNow(true);
		try {
			useFederationAutoStore.getState().applySnapshot(await api.autoRun());
		} catch (error) {
			notifyToast({
				color: 'red',
				title: 'Automatic hosting did not run',
				message: ipcErrorMessage(error),
			});
		} finally {
			setRunningNow(false);
		}
	};

	const agents = snapshot.agents.filter((agent) => agent.state !== 'manual' || !autoMove);
	const busy = runningNow || snapshot.running;
	// Automatic Federation writes run in the desktop app; web-desktop views status read-only.
	const available =
		!webDesktop && typeof window !== 'undefined' && Boolean(window.maestro?.federation?.autoRun);

	return (
		<div>
			<SettingsSectionHeading
				icon={Network}
				description="Both switches are off by default. With them off, Maestro changes nothing on your SSH remotes and every SSH agent stays a plain SSH agent."
			>
				Hosted agents
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="ssh-run-on-host"
					title="Run hosted agents on their host"
					description="Off by default: on, Maestro connects to each SSH remote to find its Maestro host and runs hosted agents there; off, it opens no connection to a remote on its own."
					checked={hostedAgents}
					onChange={setHostedAgents}
					disabled={webDesktop}
					switchTitle={webDesktop ? desktopOnlyTooltip : undefined}
					ariaLabel="Run hosted agents on their host"
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="ssh-move-to-host"
					title="Move SSH agents to their host automatically"
					description="Off by default: on, Maestro installs, upgrades, and starts the Maestro host on a remote by itself and moves SSH agents onto it; off, it changes nothing on a remote unless you use Move to Host or Start Host."
					checked={autoMove}
					onChange={setAutoMove}
					disabled={webDesktop}
					switchTitle={webDesktop ? desktopOnlyTooltip : undefined}
					ariaLabel="Move SSH agents to their host automatically"
				/>
				<div
					className="flex items-center justify-between gap-2 pt-3 border-t"
					style={{ borderColor: theme.colors.border }}
				>
					<span className="text-xs opacity-70">
						{snapshot.lastPassAt
							? `Last checked ${formatRelativeTime(snapshot.lastPassAt)}`
							: !available
								? 'Runs in the desktop app'
								: 'Not checked yet'}
					</span>
					<button
						type="button"
						onClick={() => void runNow()}
						disabled={busy || !available}
						title={
							webDesktop
								? desktopOnlyTooltip
								: available
									? undefined
									: 'Automatic hosting runs in the desktop app'
						}
						className="flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs disabled:opacity-50"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						data-testid="federation-auto-run-now"
					>
						{busy ? <Spinner size={12} /> : <Play className="w-3 h-3" />}
						{busy ? 'Checking...' : 'Run Now'}
					</button>
				</div>
				{snapshot.remotes.map((remote) => (
					<StatusRow
						key={remote.remoteId}
						theme={theme}
						name={remote.name}
						state={
							remote.needsYou && remote.state !== 'blocked'
								? 'Running, needs you'
								: REMOTE_STATE_LABEL[remote.state]
						}
						blocked={remote.state === 'blocked' || remote.needsYou === true}
						lines={[remote.reason, remote.service]}
						fix={remote.fix}
					/>
				))}
				{agents.map((agent) => (
					<StatusRow
						key={agent.agentId}
						theme={theme}
						name={`Agent: ${agent.agentName}`}
						state={AGENT_STATE_LABEL[agent.state]}
						blocked={agent.state === 'blocked'}
						lines={[agent.reason, agent.target ? `Now ${agent.target}` : undefined]}
						fix={agent.fix}
					/>
				))}
			</SectionCard>
		</div>
	);
}
