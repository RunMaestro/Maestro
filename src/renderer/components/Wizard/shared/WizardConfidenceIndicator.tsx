import type { Theme } from '../../../types';
import { getConfidenceColor, READY_CONFIDENCE_THRESHOLD } from '../services/wizardPrompts';

export interface WizardConfidenceIndicatorProps {
	/** Current confidence level (0-100) */
	confidence: number;
	/** Theme for styling */
	theme: Theme;
	/** Display layout: full-width bar for onboarding header or compact inline gauge */
	variant?: 'bar' | 'compact';
}

export function WizardConfidenceIndicator({
	confidence,
	theme,
	variant = 'bar',
}: WizardConfidenceIndicatorProps): JSX.Element {
	const clampedConfidence = Math.max(0, Math.min(100, Math.round(confidence)));
	const isReady = clampedConfidence >= READY_CONFIDENCE_THRESHOLD;
	const color = getConfidenceColor(clampedConfidence);

	if (variant === 'compact') {
		return (
			<div
				className="flex min-w-0 items-center gap-2"
				title={`Project Understanding Confidence: ${clampedConfidence}%${isReady ? ' - Ready to proceed' : ''}`}
			>
				<span
					className="min-w-0 break-words text-2xs uppercase tracking-wide phone:sr-only"
					style={{ color: theme.colors.textDim }}
				>
					Project Understanding Confidence
				</span>
				<span
					className="text-xs font-medium tabular-nums min-w-[2.5rem] text-right"
					style={{ color }}
				>
					{clampedConfidence}%
				</span>
				<div
					className="relative w-16 h-1.5 rounded-full overflow-hidden"
					style={{ backgroundColor: theme.colors.bgActivity }}
				>
					<div
						className={`absolute inset-y-0 left-0 rounded-full transition-all duration-300 ${
							isReady ? 'animate-confidence-glow' : ''
						}`}
						style={{
							width: `${clampedConfidence}%`,
							backgroundColor: color,
							boxShadow: isReady ? `0 0 8px ${color}, 0 0 4px ${color}` : 'none',
						}}
					/>
				</div>
				<style>{`
					@keyframes confidence-glow {
						0%, 100% {
							filter: brightness(1);
						}
						50% {
							filter: brightness(1.2);
						}
					}
					.animate-confidence-glow {
						animation: confidence-glow 1.5s ease-in-out infinite;
					}
				`}</style>
			</div>
		);
	}

	return (
		<div className="w-full">
			<div className="flex items-center justify-between mb-2">
				<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
					Project Understanding Confidence
				</span>
				<span className="text-sm font-bold" style={{ color }}>
					{clampedConfidence}%
				</span>
			</div>
			<div
				className="w-full h-2 rounded-full overflow-hidden"
				style={{ backgroundColor: theme.colors.border }}
			>
				<div
					className="h-full rounded-full transition-all duration-500 ease-out"
					style={{
						width: `${clampedConfidence}%`,
						backgroundColor: color,
						boxShadow: `0 0 8px ${color}40`,
					}}
				/>
			</div>
			{isReady && (
				<p className="text-xs mt-1 text-center" style={{ color: theme.colors.success }}>
					Ready to create your Playbook!
				</p>
			)}
		</div>
	);
}
