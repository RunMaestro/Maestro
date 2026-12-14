/**
 * The Move to Host window once the agent moved: what moved, what hosting gives it, and what is
 * left for the person to do. Shown after every move.
 *
 * "It keeps working" is only true while the host outlives this machine's SSH session, so the page
 * asks the remote (`checkRemoteHost()`, read-only) and shows the fix in its place when it does not.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
	CheckCircle2,
	ExternalLink,
	ListChecks,
	Monitor,
	Moon,
	type LucideIcon,
} from 'lucide-react';
import type { Theme } from '../types';
import type { LiftResult } from '../../shared/maestro-lib/agents/lift-run';
import { checkRemoteHost } from '../services/agentLift';
import { jumpToAgent } from '../services/agentNavigation';
import { useSettingsStore } from '../stores/settingsStore';
import { useFocusOnMount } from '../hooks/utils/useFocusAfterRender';
import { buildMaestroUrl } from '../utils/buildMaestroUrl';
import { openUrl } from '../utils/openUrl';
import {
	hostStayUpFrom,
	hostedBenefits,
	movedWithAgentText,
	type HostedBenefit,
	type HostStayUp,
} from '../utils/movedToHost';
import { BundleNotice } from './Bundles/bundleUi';
import { Spinner } from './ui/Spinner';

const BENEFIT_ICONS: Record<HostedBenefit['id'], LucideIcon> = {
	'survives-sleep': Moon,
	automation: ListChecks,
	shared: Monitor,
};

function BenefitRow({
	theme,
	icon,
	title,
	detail,
}: {
	theme: Theme;
	icon: ReactNode;
	title: string;
	detail?: string;
}) {
	return (
		<li
			className="flex items-center gap-3 rounded-lg px-4 py-3"
			style={{ backgroundColor: theme.colors.bgActivity }}
		>
			<span className="shrink-0" style={{ color: theme.colors.accent }}>
				{icon}
			</span>
			<div className="min-w-0">
				<div className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
					{title}
				</div>
				{detail && (
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						{detail}
					</div>
				)}
			</div>
		</li>
	);
}

/** The "keeps working" row: the promise, or why it cannot be made yet. */
function StayUpRow({
	theme,
	benefit,
	stayUp,
	remoteName,
}: {
	theme: Theme;
	benefit: HostedBenefit;
	stayUp: HostStayUp;
	remoteName: string;
}) {
	if (stayUp.state === 'checking') {
		return (
			<BenefitRow
				theme={theme}
				icon={<Spinner size={18} />}
				title={`Checking that ${remoteName} keeps the host running…`}
			/>
		);
	}
	if (stayUp.state === 'yes') {
		const Icon = BENEFIT_ICONS[benefit.id];
		return (
			<BenefitRow
				theme={theme}
				icon={<Icon className="w-5 h-5" />}
				title={benefit.title}
				detail={benefit.detail}
			/>
		);
	}
	return (
		<li data-testid="move-to-host-stay-up-warning">
			{stayUp.state === 'no' ? (
				<BundleNotice
					theme={theme}
					tone="warning"
					title={`One step left: ${remoteName} may stop the host when you disconnect`}
				>
					<div className="text-xs">
						Lingering is off for the SSH user there.{' '}
						{stayUp.fix ? (
							<>
								Run <code className="font-mono">{stayUp.fix}</code> on {remoteName}, and the agent
								keeps working with your laptop closed.
							</>
						) : (
							'Turn it on, and the agent keeps working with your laptop closed.'
						)}
					</div>
				</BundleNotice>
			) : (
				<BundleNotice
					theme={theme}
					tone="warning"
					title="Could not check that the host stays up when you disconnect"
				>
					<div className="text-xs">{stayUp.error}</div>
				</BundleNotice>
			)}
		</li>
	);
}

export function MoveToHostDone({ theme, result }: { theme: Theme; result: LiftResult }) {
	const cueOn = useSettingsStore((s) => s.encoreFeatures?.maestroCue === true);
	const [stayUp, setStayUp] = useState<HostStayUp>({ state: 'checking' });
	const { agent, remote, env } = result.plan;
	const movedWith = movedWithAgentText(result);

	useEffect(() => {
		let cancelled = false;
		void checkRemoteHost(remote.id).then((answer) => {
			if (!cancelled) setStayUp(hostStayUpFrom(answer));
		});
		return () => {
			cancelled = true;
		};
	}, [remote.id]);

	return (
		<div className="space-y-4" data-testid="move-to-host-done">
			<div className="flex items-center gap-3" role="status">
				<CheckCircle2 className="w-9 h-9 shrink-0" style={{ color: theme.colors.success }} />
				<div className="min-w-0">
					<div
						className="text-lg font-semibold break-words"
						style={{ color: theme.colors.textMain }}
					>
						{agent.name} now lives on {remote.name}
					</div>
					{movedWith && (
						<div className="text-sm" style={{ color: theme.colors.textDim }}>
							{movedWith}
						</div>
					)}
				</div>
			</div>

			<ul className="space-y-2">
				{hostedBenefits(remote.name, cueOn).map((benefit) => {
					if (benefit.id === 'survives-sleep') {
						return (
							<StayUpRow
								key={benefit.id}
								theme={theme}
								benefit={benefit}
								stayUp={stayUp}
								remoteName={remote.name}
							/>
						);
					}
					const Icon = BENEFIT_ICONS[benefit.id];
					return (
						<BenefitRow
							key={benefit.id}
							theme={theme}
							icon={<Icon className="w-5 h-5" />}
							title={benefit.title}
							detail={benefit.detail}
						/>
					);
				})}
			</ul>

			{env.withheld.length > 0 && (
				<BundleNotice theme={theme} tone="warning" title="Secret env vars stayed on this machine">
					<div className="text-xs">
						<span className="font-mono">{env.withheld.join(', ')}</span>. Set them on {remote.name}{' '}
						if the agent needs them.
					</div>
				</BundleNotice>
			)}
			{(result.notices ?? []).map((notice) => (
				<BundleNotice key={notice} theme={theme} tone="warning">
					<div className="text-xs">{notice}</div>
				</BundleNotice>
			))}

			<p className="text-xs" style={{ color: theme.colors.textDim }}>
				Use it from the Left Bar as before. Changed your mind? Right-click the agent, then Move Back
				from Host.
			</p>
		</div>
	);
}

/** The success page's footer: the docs, and the way to the agent that moved. */
export function MoveToHostDoneFooter({
	theme,
	sessionId,
	agentName,
	onClose,
}: {
	theme: Theme;
	sessionId: string;
	agentName: string;
	onClose: () => void;
}) {
	const openRef = useRef<HTMLButtonElement>(null);
	// The button that had focus (Move to Host) is gone with the plan.
	useFocusOnMount(openRef);
	return (
		<div className="flex items-center justify-between gap-2 w-full">
			<button
				type="button"
				onClick={() => openUrl(buildMaestroUrl('https://docs.runmaestro.ai/federation'))}
				className="flex items-center gap-1.5 text-xs hover:underline"
				style={{ color: theme.colors.accent }}
			>
				<ExternalLink className="w-3.5 h-3.5" /> Learn more
			</button>
			<button
				ref={openRef}
				type="button"
				onClick={() => {
					onClose();
					jumpToAgent(sessionId);
				}}
				className="px-3 py-1.5 rounded text-xs font-medium transition-colors truncate max-w-xs"
				style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				data-testid="move-to-host-open-agent"
			>
				Open {agentName}
			</button>
		</div>
	);
}
