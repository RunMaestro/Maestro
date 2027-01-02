/**
 * YamlTextEditor - YAML textarea with line numbers gutter and validation display.
 */

import { useCallback, useRef } from 'react';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import type { Theme } from '../../types';
import { TextareaLineNumbers, lineNumberGutterMetrics } from '../ui/TextareaLineNumbers';
import { YamlPolicyPanel } from './YamlPolicyPanel';

interface YamlTextEditorProps {
	theme: Theme;
	yamlContent: string;
	onYamlChange: (value: string) => void;
	readOnly?: boolean;
	isValid: boolean;
	validationErrors: string[];
	policyViolations?: CuePolicyViolation[];
	policyChecking?: boolean;
	policyError?: string | null;
	onRetryPolicyCheck?: () => void;
	onApplySafeFix?: (violation: CuePolicyViolation) => void;
	onFlexTier1?: (violation: CuePolicyViolation) => void;
	onReviewViolation?: (violation: CuePolicyViolation) => void;
}

export function YamlTextEditor({
	theme,
	yamlContent,
	onYamlChange,
	readOnly,
	isValid,
	validationErrors,
	policyViolations = [],
	policyChecking = false,
	policyError = null,
	onRetryPolicyCheck,
	onApplySafeFix,
	onFlexTier1,
	onReviewViolation,
}: YamlTextEditorProps) {
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const handleJumpToLine = useCallback(
		(lineNumber: number) => {
			const textarea = textareaRef.current;
			if (!textarea) return;
			const lines = yamlContent.split('\n');
			const clamped = Math.max(1, Math.min(lineNumber, lines.length));
			let startOffset = 0;
			for (let i = 0; i < clamped - 1; i++) {
				startOffset += lines[i].length + 1;
			}
			const endOffset = startOffset + (lines[clamped - 1]?.length ?? 0);
			textarea.focus();
			textarea.setSelectionRange(startOffset, endOffset);
			const approxLineHeightPx = 21.6;
			textarea.scrollTop = Math.max(0, (clamped - 3) * approxLineHeightPx);
		},
		[yamlContent]
	);

	// Handle Tab key in textarea for indentation
	const handleYamlKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
			if (e.key === 'Tab') {
				e.preventDefault();
				const textarea = e.currentTarget;
				const start = textarea.selectionStart;
				const end = textarea.selectionEnd;
				const indent = '  ';
				const newValue = yamlContent.substring(0, start) + indent + yamlContent.substring(end);
				onYamlChange(newValue);
				requestAnimationFrame(() => {
					textarea.selectionStart = textarea.selectionEnd = start + indent.length;
				});
			}
		},
		[yamlContent, onYamlChange]
	);

	return (
		<div
			className="flex flex-col gap-3 overflow-hidden phone:!w-full phone:h-[60vh] phone:shrink-0"
			style={{ width: '65%' }}
		>
			<h3
				className="text-xs font-bold uppercase tracking-wider shrink-0"
				style={{ color: theme.colors.textDim }}
			>
				YAML Configuration
			</h3>
			<div
				className="flex-1 flex rounded border overflow-hidden min-h-0"
				style={{
					borderColor: theme.colors.border,
					opacity: readOnly ? 0.5 : 1,
					pointerEvents: readOnly ? 'none' : 'auto',
				}}
			>
				{/* Editor textarea with a scroll-synced line-number gutter */}
				<div className="relative flex-1 min-w-0">
					<textarea
						ref={textareaRef}
						value={yamlContent}
						onChange={(e) => onYamlChange(e.target.value)}
						onKeyDown={handleYamlKeyDown}
						readOnly={readOnly}
						spellCheck={false}
						className="w-full h-full py-3 pr-3 bg-transparent outline-none text-sm resize-none font-mono leading-[1.35rem]"
						style={{
							color: theme.colors.textMain,
							paddingLeft: lineNumberGutterMetrics(yamlContent).textPaddingLeft,
						}}
						data-testid="yaml-editor"
					/>
					{/* After the textarea on purpose, or it draws unmeasured until the first
					    edit. See TextareaLineNumbers. */}
					<TextareaLineNumbers textareaRef={textareaRef} value={yamlContent} theme={theme} />
				</div>
			</div>

			{/* Validation errors */}
			{!isValid && validationErrors.length > 0 && (
				<div
					className="rounded px-3 py-2 text-xs space-y-1 shrink-0"
					style={{ backgroundColor: `${theme.colors.error}15` }}
					data-testid="validation-errors"
				>
					{validationErrors.map((err, i) => (
						<div key={i} style={{ color: theme.colors.error }}>
							{err}
						</div>
					))}
				</div>
			)}

			{/* Policy diagnostics */}
			<YamlPolicyPanel
				theme={theme}
				violations={policyViolations}
				checking={policyChecking}
				error={policyError}
				onRetry={onRetryPolicyCheck}
				onJumpToLine={handleJumpToLine}
				onApplySafeFix={onApplySafeFix}
				onFlexTier1={onFlexTier1}
				onReviewViolation={onReviewViolation}
			/>
		</div>
	);
}
