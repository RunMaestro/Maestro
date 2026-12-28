import { Sparkles } from 'lucide-react';
import type { Theme } from '../../../../../types';
import type { SelfImproveMode } from '../../../../../../shared/selfImprove';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';

interface AutoOptimizeSectionProps {
	theme: Theme;
	selfImproveMode: SelfImproveMode;
	setSelfImproveMode: (mode: SelfImproveMode) => void;
	selfImproveMaxRefinements: number;
	setSelfImproveMaxRefinements: (max: number) => void;
}

const MODES: Array<{ value: SelfImproveMode; title: string; description: string }> = [
	{
		value: 'verify-and-learn',
		title: 'Verify + Learn (Recommended)',
		description:
			'Automatically verifies code changes with workspace checks, dispatches capped fix passes on failure, and distills reusable playbook rules across runs.',
	},
	{
		value: 'learn',
		title: 'Learn Only',
		description:
			'Silently scores completed turns, captures user corrections, and injects learned playbook rules into future turns without dispatching auto-fix retries.',
	},
	{
		value: 'off',
		title: 'Off',
		description: 'Disable automatic verification, evaluation, and playbook injection.',
	},
];

export function AutoOptimizeSection({
	theme,
	selfImproveMode,
	setSelfImproveMode,
	selfImproveMaxRefinements,
	setSelfImproveMaxRefinements,
}: AutoOptimizeSectionProps) {
	return (
		<div data-setting-id="general-self-improve-loop">
			<SettingsSectionHeading icon={Sparkles}>
				Recursive Self-Improvement Loop
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<div className="space-y-3">
					<div className="space-y-1.5">
						{MODES.map((opt) => {
							const selected = selfImproveMode === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									onClick={() => setSelfImproveMode(opt.value)}
									className="w-full text-left p-2.5 rounded-lg border transition-colors"
									style={{
										backgroundColor: selected ? `${theme.colors.accent}14` : theme.colors.bgMain,
										borderColor: selected ? theme.colors.accent : theme.colors.border,
									}}
								>
									<div className="flex items-center justify-between gap-2">
										<span
											className="text-xs font-semibold"
											style={{ color: theme.colors.textMain }}
										>
											{opt.title}
										</span>
										<span
											className="w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0"
											style={{
												borderColor: selected ? theme.colors.accent : theme.colors.border,
											}}
										>
											{selected && (
												<span
													className="w-2 h-2 rounded-full"
													style={{ backgroundColor: theme.colors.accent }}
												/>
											)}
										</span>
									</div>
									<p className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
										{opt.description}
									</p>
								</button>
							);
						})}
					</div>

					{selfImproveMode === 'verify-and-learn' && (
						<div
							className="pt-2 border-t flex items-center justify-between gap-3"
							style={{ borderColor: theme.colors.border }}
						>
							<div>
								<div className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
									Max auto-fix passes per task
								</div>
								<div className="text-xs" style={{ color: theme.colors.textDim }}>
									Hard cap on automatic refinement retries before handing back to you.
								</div>
							</div>
							<select
								aria-label="Max auto-fix passes per task"
								value={selfImproveMaxRefinements}
								onChange={(e) => setSelfImproveMaxRefinements(Number(e.target.value))}
								className="px-2.5 py-1.5 rounded-md border text-xs font-mono outline-none"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								{[0, 1, 2, 3, 4, 5].map((n) => (
									<option key={n} value={n}>
										{n}
									</option>
								))}
							</select>
						</div>
					)}
				</div>
			</SectionCard>
		</div>
	);
}
