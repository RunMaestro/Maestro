import { AlertTriangle, X } from 'lucide-react';
import type { Theme } from '../../../types';
import { Spinner } from '../../ui/Spinner';

interface FileTreeTruncatedBannerProps {
	theme: Theme;
	previousCap?: number;
	/**
	 * Present when the scan stopped solely at the `.maestro` always-visible cap
	 * rather than the user's configured `previousCap`.
	 */
	maestroTruncatedCap?: number;
	onLoadMore: () => void;
	onLoadAll: () => void;
	isRefreshing: boolean;
	/**
	 * Which button started the scan that is still running. A 200k-entry scan
	 * can take many seconds, and the banner stays up while it runs, so the
	 * clicked button has to show it is working or the click reads as dead.
	 */
	pendingLoad?: 'more' | 'all' | null;
	/**
	 * Collapses the banner down to the hazard icon next to the path row. The
	 * panel remembers this for good, so the banner does not come back.
	 */
	onCollapse: () => void;
}

/**
 * Next finite cap for the "Load more" action, or `undefined` when no finite
 * previous cap is known. Shared by the banner label and the panel click
 * handler so the displayed number always matches the requested override.
 */
export function resolveNextTruncationCap(
	previousCap: number | undefined,
	maestroTruncatedCap: number | undefined
): number | undefined {
	const hasFinitePrevious = previousCap !== undefined && Number.isFinite(previousCap);
	const hasFiniteMaestro =
		maestroTruncatedCap !== undefined && Number.isFinite(maestroTruncatedCap);
	if (hasFiniteMaestro) {
		return hasFinitePrevious && previousCap > maestroTruncatedCap
			? previousCap
			: maestroTruncatedCap * 2;
	}
	return hasFinitePrevious ? previousCap * 2 : undefined;
}

export function FileTreeTruncatedBanner({
	theme,
	previousCap,
	maestroTruncatedCap,
	onLoadMore,
	onLoadAll,
	isRefreshing,
	pendingLoad = null,
	onCollapse,
}: FileTreeTruncatedBannerProps) {
	const busy = isRefreshing || pendingLoad !== null;
	const hasFinitePreviousCap = previousCap !== undefined && Number.isFinite(previousCap);
	const hasFiniteMaestroCap =
		maestroTruncatedCap !== undefined && Number.isFinite(maestroTruncatedCap);
	const nextCapNumber = resolveNextTruncationCap(previousCap, maestroTruncatedCap);
	const loadMoreLabel =
		nextCapNumber !== undefined ? `Load more (${nextCapNumber.toLocaleString()})` : 'Load more';
	const loadingMoreLabel =
		nextCapNumber !== undefined
			? `Loading ${nextCapNumber.toLocaleString()}...`
			: 'Loading more...';
	const detailText = hasFiniteMaestroCap
		? `Scan stopped at ${maestroTruncatedCap.toLocaleString()} entries inside .maestro to protect memory.`
		: hasFinitePreviousCap
			? `Scan stopped at ${previousCap.toLocaleString()} entries to protect memory. Adjust the cap in Settings → Display → File Indexing.`
			: 'Scan stopped at the configured cap to protect memory. Adjust the cap in Settings → Display → File Indexing.';

	return (
		<div
			data-file-scan-warning
			className="flex items-start gap-2 px-3 py-2 rounded border mb-2"
			style={{
				borderColor: theme.colors.warning,
				backgroundColor: `${theme.colors.warning}15`,
				color: theme.colors.textMain,
			}}
		>
			<AlertTriangle
				className="w-4 h-4 mt-0.5 flex-shrink-0"
				style={{ color: theme.colors.warning }}
			/>
			<div className="flex-1 min-w-0">
				<div data-scan-title className="text-xs font-medium">
					File scan limit reached
				</div>
				<div data-scan-detail className="text-xs-plus opacity-70 mt-0.5">
					{detailText}
				</div>
				<div data-scan-actions className="flex-wrap flex gap-2 mt-1.5">
					<button
						type="button"
						onClick={onLoadMore}
						disabled={busy}
						aria-busy={pendingLoad === 'more'}
						className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs-plus font-medium transition-colors disabled:opacity-50"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
					>
						{pendingLoad === 'more' && <Spinner size={12} decorative />}
						{pendingLoad === 'more' ? loadingMoreLabel : loadMoreLabel}
					</button>
					<button
						type="button"
						onClick={onLoadAll}
						disabled={busy}
						aria-busy={pendingLoad === 'all'}
						className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs-plus font-medium border transition-colors disabled:opacity-50"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						{pendingLoad === 'all' && <Spinner size={12} decorative />}
						{pendingLoad === 'all' ? 'Loading all...' : 'Load all'}
					</button>
				</div>
			</div>
			<button
				type="button"
				onClick={onCollapse}
				aria-label="Minimize file scan warning"
				title="Dismiss (the warning icon next to the path stays; click it to reopen)"
				className="flex-shrink-0 p-0.5 rounded opacity-50 hover:opacity-100 transition-opacity"
				style={{ color: theme.colors.textMain }}
			>
				<X className="w-3.5 h-3.5" />
			</button>
		</div>
	);
}
