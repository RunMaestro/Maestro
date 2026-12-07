import {
	AlarmClock,
	ArrowRightLeft,
	AtSign,
	BarChart3,
	ChevronRightSquare,
	ClipboardEdit,
	Clock,
	GitBranch,
	Headphones,
	Highlighter,
	Keyboard,
	Lightbulb,
	ListOrdered,
	MessagesSquare,
	Music,
	Play,
	Search,
	Server,
	ShieldCheck,
	Store,
	TowerControl,
	UserPlus,
	Workflow,
	Zap,
	type LucideIcon,
} from 'lucide-react';
import type { DidYouKnowTip } from '../../../shared/didYouKnow';
import agentResilienceArt from '../../assets/did-you-know/agent-resilience.webp';
import autoRunArt from '../../assets/did-you-know/auto-run.webp';
import commandModesArt from '../../assets/did-you-know/command-modes.webp';
import contextTransferArt from '../../assets/did-you-know/context-transfer.webp';
import crossAgentMentionsArt from '../../assets/did-you-know/cross-agent-mentions.webp';
import directorNotesArt from '../../assets/did-you-know/director-notes.webp';
import documentGraphArt from '../../assets/did-you-know/document-graph.webp';
import executionQueueArt from '../../assets/did-you-know/execution-queue.webp';
import gitWorktreesArt from '../../assets/did-you-know/git-worktrees.webp';
import groupChatArt from '../../assets/did-you-know/group-chat.webp';
import imageAnnotatorArt from '../../assets/did-you-know/image-annotator.webp';
import justAskYourAgentArt from '../../assets/did-you-know/just-ask-your-agent.webp';
import keyboardFirstArt from '../../assets/did-you-know/keyboard-first.webp';
import maestroCueArt from '../../assets/did-you-know/maestro-cue.webp';
import mediaPlayerArt from '../../assets/did-you-know/media-player.webp';
import newAgentsArt from '../../assets/did-you-know/new-agents.webp';
import playbookExchangeArt from '../../assets/did-you-know/playbook-exchange.webp';
import remoteAgentsArt from '../../assets/did-you-know/remote-agents.webp';
import remoteControlArt from '../../assets/did-you-know/remote-control.webp';
import scheduledTasksArt from '../../assets/did-you-know/scheduled-tasks.webp';
import searchPastWorkArt from '../../assets/did-you-know/search-past-work.webp';
import snoozeTabsArt from '../../assets/did-you-know/snooze-tabs.webp';
import symphonyArt from '../../assets/did-you-know/symphony.webp';
import usageDashboardArt from '../../assets/did-you-know/usage-dashboard.webp';
import type { Theme } from '../../types';

/**
 * Paintings keyed by tip id. Each is a 21:9 Artlist painting in the house style,
 * its subject in the right 40% so the placard can sit on the quiet left side.
 * Add a named import from ../../assets/did-you-know/ per tip so Vite bundles it;
 * a tip without an entry shows its icon plate instead.
 */
export const TIP_ART: Record<string, string> = {
	'agent-resilience': agentResilienceArt,
	'auto-run': autoRunArt,
	'command-modes': commandModesArt,
	'context-transfer': contextTransferArt,
	'cross-agent-mentions': crossAgentMentionsArt,
	'director-notes': directorNotesArt,
	'document-graph': documentGraphArt,
	'execution-queue': executionQueueArt,
	'git-worktrees': gitWorktreesArt,
	'group-chat': groupChatArt,
	'image-annotator': imageAnnotatorArt,
	'just-ask-your-agent': justAskYourAgentArt,
	'keyboard-first': keyboardFirstArt,
	'maestro-cue': maestroCueArt,
	'media-player': mediaPlayerArt,
	'playbook-exchange': playbookExchangeArt,
	'remote-agents': remoteAgentsArt,
	'remote-control': remoteControlArt,
	'snooze-tabs': snoozeTabsArt,
	'new-agents': newAgentsArt,
	'scheduled-tasks': scheduledTasksArt,
	'search-past-work': searchPastWorkArt,
	symphony: symphonyArt,
	'usage-dashboard': usageDashboardArt,
};

export const TIP_ICONS: Record<string, LucideIcon> = {
	AlarmClock,
	ArrowRightLeft,
	AtSign,
	BarChart3,
	ChevronRightSquare,
	ClipboardEdit,
	Clock,
	GitBranch,
	Headphones,
	Highlighter,
	Keyboard,
	Lightbulb,
	ListOrdered,
	MessagesSquare,
	Music,
	Play,
	Search,
	Server,
	ShieldCheck,
	Store,
	TowerControl,
	UserPlus,
	Workflow,
	Zap,
};

// The plate stands in for a painting, so it keeps the paintings' dark velvet in
// every theme: the placard's light text sits on it the same way.
const PLATE_VELVET = '#1c1030';
const PLATE_VELVET_DEEP = '#0c0716';

interface TipArtworkProps {
	tip: DidYouKnowTip;
	theme: Theme;
}

/** Fills the aperture; OrnateFrame alone owns the artwork's aspect ratio. */
export function TipArtwork({ tip, theme }: TipArtworkProps) {
	const artSrc = Object.prototype.hasOwnProperty.call(TIP_ART, tip.id)
		? TIP_ART[tip.id]
		: undefined;
	if (artSrc) {
		// Decorative: the placard beside it carries the tip's words.
		return (
			<img
				src={artSrc}
				alt=""
				aria-hidden
				draggable={false}
				className="w-full h-full object-cover object-right"
			/>
		);
	}

	const Icon = Object.prototype.hasOwnProperty.call(TIP_ICONS, tip.icon)
		? TIP_ICONS[tip.icon]
		: Lightbulb;
	return (
		<div
			aria-hidden
			className="dyk-plate w-full h-full flex items-center justify-end"
			style={{
				backgroundImage: `radial-gradient(ellipse at 75% 50%, color-mix(in srgb, ${theme.colors.accent} 35%, ${PLATE_VELVET}) 0%, ${PLATE_VELVET} 55%, ${PLATE_VELVET_DEEP} 100%)`,
				color: theme.colors.accent,
			}}
		>
			<Icon style={{ height: '40%', width: 'auto', marginRight: '14%' }} />
		</div>
	);
}
