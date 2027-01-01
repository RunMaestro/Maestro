/**
 * The top of every agent modal: who made it, and the ways out. Maestro draws
 * it, no part of it can be set by the agent, and it is the same on every one,
 * so a person can always tell an agent's modal from Maestro's own.
 */

import { Bot, Minimize2 } from 'lucide-react';
import type { Theme } from '../../types';
import { agentModalTakesInput, type AgentModalRecord } from '../../../shared/agentModal';
import { EscCloseButton } from '../ui/EscCloseButton';
import { HeaderActionButton } from '../ui/HeaderActionButton';

interface AgentModalBannerProps {
	theme: Theme;
	modal: AgentModalRecord;
	onSetAside: () => void;
	onClose: () => void;
}

export function AgentModalBanner({ theme, modal, onSetAside, onClose }: AgentModalBannerProps) {
	const { accent, accentForeground, bgActivity, border, textMain, textDim } = theme.colors;
	const stripe = `color-mix(in srgb, ${accent} 16%, transparent)`;
	return (
		<header className="shrink-0 border-b select-none" style={{ borderColor: border }}>
			<div
				className="flex items-center gap-3 px-4 py-2 border-b"
				style={{
					borderColor: accent,
					backgroundColor: bgActivity,
					backgroundImage: `repeating-linear-gradient(-45deg, ${stripe} 0 8px, transparent 8px 16px)`,
				}}
				data-testid="agent-modal-banner"
			>
				<span
					className="flex items-center gap-1.5 shrink-0 px-2 py-1 rounded text-xs font-bold uppercase tracking-wide whitespace-nowrap"
					style={{ backgroundColor: accent, color: accentForeground }}
				>
					<Bot className="w-3.5 h-3.5" aria-hidden="true" />
					Agent-made
				</span>
				<span
					className="flex-1 min-w-0 truncate text-xs"
					style={{ color: textMain }}
					title={modal.agentName}
				>
					{modal.agentName ? (
						<>
							Built by the agent <strong>{modal.agentName}</strong>, not by the app
						</>
					) : (
						'Built by a script, not by the app'
					)}
				</span>
				{/* A solid patch, so the stripes do not run behind the labels. */}
				<div
					className="flex items-center gap-2 shrink-0 rounded pl-1"
					style={{ backgroundColor: bgActivity }}
				>
					<HeaderActionButton
						theme={theme}
						variant="ghost"
						size="compact"
						icon={<Minimize2 />}
						onClick={onSetAside}
						title="Keep it open. The robot icon in the Left Bar brings it back"
						className="!text-[var(--text-main)]"
					>
						Set aside
					</HeaderActionButton>
					<EscCloseButton theme={theme} onClose={onClose} />
				</div>
			</div>
			<div className="px-6 pt-4 pb-3">
				<h2 className="text-lg font-bold leading-snug" style={{ color: textMain }}>
					{modal.title}
				</h2>
				{agentModalTakesInput(modal) && (
					<p className="mt-0.5 text-xs" style={{ color: textDim }}>
						Your answer goes to the agent. Do not enter passwords or keys here.
					</p>
				)}
			</div>
		</header>
	);
}
