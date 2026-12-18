/**
 * HostedAgentSection - Edit Agent > SSH: run this SSH agent on its remote's Maestro host (Hosted)
 * or over SSH from this machine (Remote), with the difference said in two lines.
 *
 * The switch turns on only once the remote passes the check: Maestro installed there at
 * `MIN_HOSTED_AGENT_HOST_VERSION` or later (`checkRemoteHost()`, the same check as
 * `maestro-cli remote-host status`). Until then the card names what is missing and the one button
 * that fixes it. The switch itself drives the existing flows, so nothing here moves an agent on
 * its own: on opens Move to Host (plan, then confirm), off opens Move Back from Host.
 *
 * It never dials a remote while hosted agents are off: the app-wide switch is the first blocker
 * named, with a button that turns it on.
 */

import { useCallback, useEffect, useState } from 'react';
import { Server } from 'lucide-react';
import type { Session, Theme } from '../../types';
import type { SshRemoteConfig } from '../../../shared/types';
import type { DesktopHostStatusAnswer } from '../../../main/federation/host-status';
import { describeHostedAgentSupport } from '../../../shared/maestro-lib/client/remote-host-status';
import { isFederationRemote } from '../../../shared/federationRemote';
import { useSettingsStore } from '../../stores/settingsStore';
import { useMoveBackTarget } from '../../hooks/federation/useAgentLift';
import {
	checkRemoteHost,
	requestMoveBackFromHost,
	requestMoveToHost,
	setupRemoteHostFromWindow,
} from '../../services/agentLift';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { Spinner } from '../ui/Spinner';
import { isWebDesktop } from '../../utils/runtimeContext';

export interface HostedAgentSectionProps {
	theme: Theme;
	session: Pick<Session, 'id' | 'name' | 'liftedTo' | 'sessionSshRemoteConfig'>;
	sshRemotes: SshRemoteConfig[];
	/** The remote picked in the form right now, which may not be saved yet. */
	draftRemoteId?: string | null;
}

type CheckState =
	| { kind: 'idle' }
	| { kind: 'checking' }
	| { kind: 'done'; answer: DesktopHostStatusAnswer };

/** What keeps the switch off, and the one action that fixes it, if any. */
interface Blocker {
	text: string;
	action?: { label: string; run: () => void; desktopOnly?: boolean };
}

export function HostedAgentSection({
	theme,
	session,
	sshRemotes,
	draftRemoteId,
}: HostedAgentSectionProps) {
	const hostingOn = useSettingsStore((s) => s.federationHostedAgents === true);
	const setHostingOn = useSettingsStore((s) => s.setFederationHostedAgents);
	const webDesktop = isWebDesktop();
	const desktopOnlyMoveTooltip = 'Move agents between hosts from the Maestro desktop app';
	const moveBack = useMoveBackTarget(session);
	const savedSsh = session.sessionSshRemoteConfig;
	const remoteId = savedSsh?.enabled ? (savedSsh.remoteId ?? null) : null;
	const remote = remoteId ? sshRemotes.find((r) => r.id === remoteId) : undefined;
	const remoteName = remote?.name ?? moveBack?.peerName ?? 'the remote';
	const remoteReady =
		remote !== undefined && remote.enabled !== false && isFederationRemote(remote);
	const [check, setCheck] = useState<CheckState>({ kind: 'idle' });
	const [settingUp, setSettingUp] = useState(false);

	const runCheck = useCallback(async () => {
		if (!remoteId) return;
		setCheck({ kind: 'checking' });
		setCheck({ kind: 'done', answer: await checkRemoteHost(remoteId) });
	}, [remoteId]);

	// Check once the remote may be dialed: hosted agents on, the remote enabled and not opted out.
	useEffect(() => {
		if (moveBack || !hostingOn || !remoteReady) return;
		void runCheck();
	}, [moveBack, hostingOn, remoteReady, runCheck]);

	const setUpHost = useCallback(
		async (restart: boolean) => {
			if (!remoteId) return;
			setSettingUp(true);
			try {
				await setupRemoteHostFromWindow(remoteId, restart ? { restart: true } : {});
			} finally {
				setSettingUp(false);
			}
			await runCheck();
		},
		[remoteId, runCheck]
	);

	// A local agent with no saved remote has nothing to host.
	if (!remoteId && !moveBack) return null;

	const hosted = moveBack !== undefined;
	const draftDiffers = !hosted && (draftRemoteId ?? null) !== remoteId;

	let blocker: Blocker | null = null;
	if (!hosted) {
		if (draftDiffers) {
			blocker = { text: 'Save the SSH remote change first.' };
		} else if (!hostingOn) {
			blocker = {
				text: 'Hosted agents are off for this Maestro.',
				action: {
					label: 'Turn On Hosted Agents',
					run: () => setHostingOn(true),
					desktopOnly: true,
				},
			};
		} else if (!remote || remote.enabled === false) {
			blocker = { text: `${remoteName} is disabled. Enable it in Settings > SSH Hosts.` };
		} else if (!isFederationRemote(remote)) {
			blocker = {
				text: `Hosted agents are off for ${remoteName}. Turn them on in its SSH Hosts settings.`,
			};
		} else if (check.kind !== 'done') {
			blocker = { text: `Checking the Maestro on ${remoteName}...` };
		} else if (!check.answer.ok) {
			blocker =
				check.answer.code === 'unsupported'
					? {
							text: `The Maestro on ${remoteName} is too old for hosted agents.`,
							action: {
								label: 'Upgrade Host',
								run: () => void setUpHost(true),
								desktopOnly: true,
							},
						}
					: {
							text: check.answer.error,
							action: { label: 'Check Again', run: () => void runCheck() },
						};
		} else {
			const report = check.answer.report;
			if (report.hostedAgents !== 'supported') {
				blocker = {
					text: describeHostedAgentSupport(report),
					action: {
						label: report.hostedAgents === 'not-installed' ? 'Install Host' : 'Upgrade Host',
						run: () => void setUpHost(report.running === true),
						desktopOnly: true,
					},
				};
			}
		}
	}

	const report = check.kind === 'done' && check.answer.ok ? check.answer.report : null;
	const busy = settingUp || (!hosted && check.kind === 'checking');

	const onToggle = (next: boolean) => {
		if (webDesktop) return;
		if (next && !hosted) requestMoveToHost(session.id);
		if (!next && moveBack) requestMoveBackFromHost(session.id, session.name, moveBack.peerName);
	};

	const showStatusRow = Boolean(blocker || report || (webDesktop && hosted));

	return (
		<div
			className="mt-4 p-3 rounded border space-y-2"
			style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgActivity }}
			data-testid="hosted-agent-section"
		>
			<div className="flex items-start gap-3">
				<Server className="w-4 h-4 mt-0.5 shrink-0" style={{ color: theme.colors.textDim }} />
				<div className="flex-1 min-w-0">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Run on {remoteName}&apos;s Maestro host
					</div>
					<div className="text-xs mt-1 space-y-0.5" style={{ color: theme.colors.textDim }}>
						<div>
							<b>Remote</b> (off): this Maestro runs each turn over SSH. Stops when this machine
							sleeps.
						</div>
						<div>
							<b>Hosted</b> (on): the host on {remoteName} runs its turns, queue, Auto Run, and Cue.
							Keeps working while this machine sleeps.
						</div>
					</div>
				</div>
				<ToggleSwitch
					theme={theme}
					checked={hosted}
					onChange={onToggle}
					disabled={webDesktop || (!hosted && blocker !== null)}
					title={webDesktop ? desktopOnlyMoveTooltip : undefined}
					busy={busy}
					ariaLabel={`Run on ${remoteName}'s Maestro host`}
				/>
			</div>
			{showStatusRow && (
				<div
					className="flex items-center gap-2 pl-7 text-xs select-text"
					style={{ color: blocker ? theme.colors.warning : theme.colors.success }}
					data-testid="hosted-agent-status"
				>
					{busy && <Spinner size={12} />}
					<span className="flex-1 min-w-0">
						{blocker
							? blocker.text
							: report
								? `Ready: Maestro ${report.hostVersion ?? report.cliVersion} on ${remoteName}${report.running ? '' : '. The move starts its host'}.`
								: webDesktop && hosted
									? `Hosted on ${remoteName}. ${desktopOnlyMoveTooltip}.`
									: null}
					</span>
					{blocker?.action && !busy && (
						<button
							type="button"
							onClick={blocker.action.run}
							disabled={webDesktop && blocker.action.desktopOnly}
							title={webDesktop && blocker.action.desktopOnly ? desktopOnlyMoveTooltip : undefined}
							className="px-2 py-0.5 rounded border shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						>
							{blocker.action.label}
						</button>
					)}
				</div>
			)}
		</div>
	);
}
