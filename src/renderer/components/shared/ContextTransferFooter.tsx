import type { ReactNode } from 'react';
import type { Theme } from '../../types';
import { formatTokensCompact } from '../../utils/formatters';
import { Spinner } from '../ui/Spinner';
import { Checkbox } from '../ui/Checkbox';

/** The context-cleaning option of a transfer that can groom what it sends. */
export interface ContextGroomingOption {
	/** Screen-reader name of the options group. */
	legend: string;
	enabled: boolean;
	onChange: (enabled: boolean) => void;
	descriptionId: string;
	showEstimate: boolean;
	estimatedTokens: number;
}

export interface ContextTransferFooterProps {
	theme: Theme;
	regionLabel: string;
	sourceLabel: string;
	sourceTokens: number;
	targetPreview?: ReactNode;
	/** Leave out for a transfer that sends the conversation verbatim. */
	grooming?: ContextGroomingOption;
	onCancel: () => void;
	extraActions?: ReactNode;
	onConfirm: () => void;
	confirmDisabled: boolean;
	isSubmitting: boolean;
	confirmLabel: string;
	submittingLabel: string;
	confirmIcon?: ReactNode;
}

/**
 * Shared token-estimate readout, optional context-cleaning checkbox, and Cancel/Primary
 * footer actions for context transfer modals (SendToAgentModal, MergeSessionModal).
 */
export function ContextTransferFooter({
	theme,
	regionLabel,
	sourceLabel,
	sourceTokens,
	targetPreview,
	grooming,
	onCancel,
	extraActions,
	onConfirm,
	confirmDisabled,
	isSubmitting,
	confirmLabel,
	submittingLabel,
	confirmIcon,
}: ContextTransferFooterProps) {
	return (
		<div className="shrink-0">
			{/* Preview & Options */}
			<div
				className="p-4 border-t space-y-3"
				style={{ borderColor: theme.colors.border }}
				role="region"
				aria-label={regionLabel}
			>
				<div
					className="p-3 rounded-lg text-xs space-y-1"
					style={{ backgroundColor: theme.colors.bgMain }}
					role="status"
					aria-live="polite"
					aria-label="Token estimate"
				>
					<div className="flex justify-between">
						<span style={{ color: theme.colors.textDim }}>Source: {sourceLabel}</span>
						<span style={{ color: theme.colors.textMain }}>
							~{formatTokensCompact(sourceTokens)} tokens
						</span>
					</div>

					{targetPreview}

					{grooming?.showEstimate && (
						<div className="flex justify-between">
							<span style={{ color: theme.colors.success }}>After cleaning:</span>
							<span style={{ color: theme.colors.success }}>
								~{formatTokensCompact(grooming.estimatedTokens)} tokens (estimated)
							</span>
						</div>
					)}
				</div>

				{grooming && (
					<fieldset className="space-y-2">
						<legend className="sr-only">{grooming.legend}</legend>
						<label
							className="flex items-center gap-2 cursor-pointer"
							style={{ color: theme.colors.textMain }}
						>
							<Checkbox
								theme={theme}
								checked={grooming.enabled}
								onChange={(on) => grooming.onChange(on)}
								aria-describedby={grooming.descriptionId}
							/>
							<span className="text-xs" id={grooming.descriptionId}>
								Clean context (remove duplicates, reduce size)
							</span>
						</label>
					</fieldset>
				)}
			</div>

			{/* Action Buttons */}
			<div
				className="p-4 border-t flex justify-end gap-2"
				style={{ borderColor: theme.colors.border }}
			>
				<button
					type="button"
					onClick={onCancel}
					className="px-4 py-2 rounded text-sm border hover:bg-white/5 transition-colors"
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					Cancel
				</button>
				{extraActions}
				<button
					type="button"
					onClick={onConfirm}
					disabled={confirmDisabled}
					aria-busy={isSubmitting}
					className="px-4 py-2 rounded text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
				>
					{isSubmitting ? (
						<>
							<Spinner size={16} decorative />
							{submittingLabel}
						</>
					) : (
						<>
							{confirmIcon}
							{confirmLabel}
						</>
					)}
				</button>
			</div>
		</div>
	);
}

export default ContextTransferFooter;
