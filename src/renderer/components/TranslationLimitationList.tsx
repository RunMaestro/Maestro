import type { TranslationLimitation } from '../../shared/maestro-lib/translation/types';
import type { Theme } from '../types';

type Severity = TranslationLimitation['severity'];

/** Blocks first: they decide whether the translation can run at all. */
const SEVERITY_ORDER: readonly Severity[] = ['block', 'warning', 'info'];

const SEVERITY_LABELS: Readonly<Record<Severity, string>> = {
	block: 'Translation blockers',
	warning: 'Translation warnings',
	info: 'Translation information',
};

/**
 * A context translation's limitations, grouped by severity, blocks first. A plan repeats a
 * limitation once per tab it touches; each distinct one is listed once. A group with a title
 * gets a heading in its severity's color.
 */
export function TranslationLimitationList({
	limitations,
	theme,
	titles = {},
}: {
	limitations: readonly TranslationLimitation[];
	theme: Theme;
	titles?: Partial<Record<Severity, string>>;
}): React.ReactElement | null {
	const distinct = [
		...new Map(
			limitations.map((limitation) => [
				`${limitation.severity}:${limitation.code}:${limitation.message}`,
				limitation,
			])
		).values(),
	];
	if (distinct.length === 0) return null;
	const colors: Readonly<Record<Severity, string>> = {
		block: theme.colors.error,
		warning: theme.colors.warning,
		info: theme.colors.textDim,
	};
	return (
		<>
			{SEVERITY_ORDER.map((severity) => {
				const items = distinct.filter((limitation) => limitation.severity === severity);
				if (items.length === 0) return null;
				const title = titles[severity];
				return (
					<div key={severity} className="break-words">
						{title && (
							<p className="font-semibold" style={{ color: colors[severity] }}>
								{title}
							</p>
						)}
						<ul
							className="list-disc pl-5"
							aria-label={SEVERITY_LABELS[severity]}
							style={severity === 'block' ? { color: colors.block } : undefined}
						>
							{items.map((limitation) => (
								<li key={`${limitation.code}:${limitation.message}`}>{limitation.message}</li>
							))}
						</ul>
					</div>
				);
			})}
		</>
	);
}
