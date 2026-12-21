/**
 * "What triggers what": every subscription that starts another one, drawn as a
 * small left-to-right graph per chain. Only pipelines with a real edge
 * (agent.completed, fan-in, fan-out) are drawn; the rest are counted. A cycle
 * is drawn in the error color. Clicking a chain or a step opens that pipeline
 * on the Pipeline Graph tab.
 */

import { useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { Theme } from '../../../types';
import type { CueFleetChain, CueFleetChains } from '../../../../shared/cue/fleet-chains';
import { PipelineDot } from '../StatusDot';
import { ShowMoreButton } from '../../UsageDashboard/ShowMoreButton';
import { CHAIN_NODE_HEIGHT, CHAIN_NODE_WIDTH, layoutChain } from './chainLayout';

/** Chains drawn per page of "Show more". */
const CHAIN_PAGE_SIZE = 6;

export interface ChainsPanelProps {
	theme: Theme;
	chains: CueFleetChains;
	pipelineColors: ReadonlyMap<string, string>;
	onOpenPipeline: (pipelineName: string) => void;
}

function edgeTitle(
	chain: CueFleetChain,
	from: string,
	to: string,
	runs: number,
	declared: boolean
) {
	const label = (id: string) => chain.nodes.find((n) => n.id === id)?.label ?? id;
	const seen = runs > 0 ? `seen ${runs}x in the last 7 days` : 'not seen in the last 7 days';
	return `${label(from)} -> ${label(to)}: ${declared ? seen : `recorded but not declared, ${seen}`}`;
}

function ChainDrawing({
	chain,
	theme,
	onOpenPipeline,
}: {
	chain: CueFleetChain;
	theme: Theme;
	onOpenPipeline: (pipelineName: string) => void;
}) {
	const layout = useMemo(() => layoutChain(chain), [chain]);
	const loopColor = theme.colors.error;
	return (
		<div className="overflow-x-auto pb-1">
			<div className="relative" style={{ width: layout.width, height: layout.height }}>
				<svg
					className="absolute inset-0 overflow-visible pointer-events-none"
					width={layout.width}
					height={layout.height}
					aria-hidden="true"
				>
					{layout.edges.map((edge) => (
						<path
							key={`${edge.from}->${edge.to}`}
							d={edge.path}
							fill="none"
							stroke={edge.inCycle ? loopColor : theme.colors.accent}
							strokeWidth={1.5}
							strokeDasharray={edge.declared ? (edge.observedRuns > 0 ? undefined : '4 3') : '1 3'}
							opacity={edge.declared && edge.observedRuns === 0 ? 0.7 : 1}
						>
							<title>
								{edgeTitle(chain, edge.from, edge.to, edge.observedRuns, edge.declared)}
							</title>
						</path>
					))}
				</svg>
				{layout.nodes.map((node) => {
					const border = node.inCycle ? loopColor : theme.colors.border;
					const fanOut = node.agentNames.length > 1;
					return (
						<button
							key={node.id}
							type="button"
							className="absolute flex items-center justify-center gap-1 px-2 rounded-md text-xs truncate hover:brightness-110"
							style={{
								left: node.x,
								top: node.y,
								width: CHAIN_NODE_WIDTH,
								height: CHAIN_NODE_HEIGHT,
								backgroundColor: theme.colors.bgMain,
								border: `1px solid ${border}`,
								color: theme.colors.textMain,
								opacity: node.enabled ? 1 : 0.5,
								fontStyle: node.kind === 'agent' ? 'italic' : undefined,
							}}
							onClick={() => node.pipelineName && onOpenPipeline(node.pipelineName)}
							disabled={!node.pipelineName}
							title={
								node.kind === 'agent'
									? `Any finished turn in ${node.label}`
									: `${node.pipelineName} / ${node.subscriptionName}\nRuns on ${node.agentNames.join(', ')}${
											node.enabled ? '' : '\nSwitched off'
										}`
							}
							data-testid="cue-chain-node"
							data-in-cycle={node.inCycle || undefined}
						>
							<span className="truncate">{node.label}</span>
							{fanOut && (
								<span className="flex-shrink-0" style={{ color: theme.colors.textDim }}>
									x{node.agentNames.length}
								</span>
							)}
						</button>
					);
				})}
			</div>
		</div>
	);
}

export function ChainsPanel({ theme, chains, pipelineColors, onOpenPipeline }: ChainsPanelProps) {
	const [shown, setShown] = useState(CHAIN_PAGE_SIZE);
	const visible = chains.chains.slice(0, shown);
	const hidden = chains.chains.length - visible.length;

	return (
		<section
			className="rounded-lg px-4 py-3 min-w-0"
			style={{ backgroundColor: theme.colors.bgActivity, flex: '3 1 420px' }}
			data-testid="cue-fleet-chains"
		>
			<div className="flex items-center gap-3 mb-3">
				<h3
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					What triggers what
				</h3>
				<span className="flex-1" />
				{chains.totalPipelines > 0 && (
					<span className="text-xs" style={{ color: theme.colors.textDim }}>
						{chains.chainingPipelines} of {chains.totalPipelines} pipeline
						{chains.totalPipelines === 1 ? '' : 's'} chain
					</span>
				)}
			</div>

			{chains.chains.length === 0 ? (
				<div className="text-xs py-4" style={{ color: theme.colors.textDim }}>
					{chains.totalPipelines === 0
						? 'No pipelines yet.'
						: 'No pipeline starts another. Each runs on its own trigger.'}
				</div>
			) : (
				<div className="space-y-3 max-h-[340px] overflow-y-auto pr-1">
					{visible.map((chain) => (
						<div
							key={chain.id}
							data-testid="cue-chain"
							data-has-cycle={chain.hasCycle || undefined}
						>
							<div className="flex items-center gap-1.5 mb-1.5 text-xs min-w-0">
								{chain.pipelineNames.map((name) => (
									<button
										key={name}
										type="button"
										onClick={() => onOpenPipeline(name)}
										className="flex items-center gap-1.5 min-w-0 hover:underline"
										style={{ color: theme.colors.textDim }}
										title="Open on the Pipeline Graph tab"
									>
										{pipelineColors.get(name) && (
											<PipelineDot color={pipelineColors.get(name)!} name={name} />
										)}
										<span className="truncate">{name}</span>
									</button>
								))}
								{chain.hasCycle && (
									<span
										className="flex items-center gap-1 ml-2 font-semibold flex-shrink-0"
										style={{ color: theme.colors.error }}
										title="These steps start each other. The engine stops a chain at its maximum depth, so every pass runs up to that limit."
									>
										<RefreshCw className="w-3 h-3" />
										loop: feeds itself
									</span>
								)}
							</div>
							<ChainDrawing chain={chain} theme={theme} onOpenPipeline={onOpenPipeline} />
						</div>
					))}
					<ShowMoreButton
						hidden={hidden}
						pageSize={CHAIN_PAGE_SIZE}
						onShowMore={() => setShown((n) => n + CHAIN_PAGE_SIZE)}
						onCollapse={
							chains.chains.length > CHAIN_PAGE_SIZE ? () => setShown(CHAIN_PAGE_SIZE) : undefined
						}
						theme={theme}
						testId="cue-chains-show-more"
					/>
				</div>
			)}
		</section>
	);
}
