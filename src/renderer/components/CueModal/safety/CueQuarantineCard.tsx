/**
 * CueQuarantineCard - one held text in the Safety tab's "Needs a decision" list.
 *
 * Shows what the text is (a link to the pull request or issue, its title and
 * author), what it says, and every automation it was held back from. Each
 * automation keeps its own Allow Once and Dismiss.
 *
 * The text is untrusted: it is drawn as plain text, never as markdown, with
 * hidden characters marked.
 */

import { useMemo } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, ShieldAlert } from 'lucide-react';
import type { CueSusFactorBlock } from '../../../../main/cue/cue-db';
import { formatRelativeTime } from '../../../../shared/formatters';
import { collapseWhitespace, revealHiddenCharacters } from '../../../../shared/stringUtils';
import { isWebUrl } from '../../../../shared/urlRoutingHint';
import { selectSessionById, useSessionStore } from '../../../stores/sessionStore';
import type { Theme } from '../../../types';
import {
	leadQuarantineBlock,
	readQuarantineDetails,
	type CueQuarantineGroup,
} from '../../../utils/cueQuarantine';
import { openUrl } from '../../../utils/openUrl';
import { Spinner } from '../../ui/Spinner';
import { CopyCliButton } from '../shared';
import { CueSafetyCardLine } from './CueSafetyCardLine';

const PREVIEW_CHARS = 400;
const DESKTOP_ONLY_TITLE = 'Grant on Desktop or via local maestro-cli';

/** `busyKey` of one dismiss in flight. */
export function quarantineDismissKey(block: CueSusFactorBlock): string {
	return `sf-dismiss:${block.subscriptionId}:${block.contentHash}`;
}

/** `busyKey` of a whole card's dismiss in flight. */
export function quarantineDismissAllKey(group: CueQuarantineGroup): string {
	return `sf-dismiss-all:${group.key}`;
}

export interface CueQuarantineCardProps {
	theme: Theme;
	group: CueQuarantineGroup;
	/** Why the text was held, in one sentence. */
	why: string;
	expanded: boolean;
	onToggleExpanded: () => void;
	webDesktop: boolean;
	/** Min-height / padding classes for a button, sized for the pointer in use. */
	buttonClass: string;
	busyKey: string | null;
	allowCommand: (block: CueSusFactorBlock) => string;
	onAllow: (block: CueSusFactorBlock) => void;
	/** Dismiss these blocks as one action, reported busy under `busyKey`. */
	onDismiss: (busyKey: string, blocks: CueSusFactorBlock[]) => void;
}

function WebLink({ theme, url, label }: { theme: Theme; url: string; label: string }) {
	return (
		<button
			type="button"
			onClick={(e) => openUrl(url, { ctrlKey: e.ctrlKey || e.metaKey })}
			className="inline-flex items-center gap-1 min-w-0 hover:underline cursor-pointer"
			style={{ color: theme.colors.accent }}
			title={url}
		>
			<span className="truncate">{label}</span>
			<ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
		</button>
	);
}

function HeldFromRow({
	block,
	theme,
	webDesktop,
	buttonClass,
	busyKey,
	allowCommand,
	onAllow,
	onDismiss,
}: { block: CueSusFactorBlock } & Pick<
	CueQuarantineCardProps,
	'theme' | 'webDesktop' | 'buttonClass' | 'busyKey' | 'allowCommand' | 'onAllow' | 'onDismiss'
>) {
	const agentName = useSessionStore((state) => selectSessionById(block.sessionId)(state)?.name);
	const dismissKey = quarantineDismissKey(block);
	const testId = `${block.subscriptionId}-${block.contentHash}`;
	const disabled = webDesktop || busyKey !== null;

	return (
		<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
			<span className="min-w-0 truncate">
				<span className="font-medium">{block.subscriptionName}</span>
				{agentName && <span style={{ color: theme.colors.textDim }}> on {agentName}</span>}
			</span>
			<div className="flex flex-wrap items-center gap-1.5 select-none">
				<button
					type="button"
					disabled={disabled}
					onClick={() => onAllow(block)}
					className={`${buttonClass} inline-flex items-center rounded font-semibold whitespace-nowrap transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`}
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
					title={
						webDesktop
							? DESKTOP_ONLY_TITLE
							: `Review the risk, then run ${block.subscriptionName} once on this text`
					}
					data-testid={`susfactor-allow-${testId}`}
				>
					Allow Once...
				</button>
				<button
					type="button"
					disabled={disabled}
					onClick={() => onDismiss(dismissKey, [block])}
					className={`${buttonClass} inline-flex items-center gap-1 rounded border font-medium whitespace-nowrap transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`}
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
					title={webDesktop ? DESKTOP_ONLY_TITLE : 'Keep it blocked and clear it from here'}
					data-testid={`susfactor-dismiss-${testId}`}
				>
					{busyKey === dismissKey && <Spinner size={12} decorative />}
					Dismiss
				</button>
				{webDesktop && <CopyCliButton command={allowCommand(block)} theme={theme} size="2xs" />}
			</div>
		</div>
	);
}

export function CueQuarantineCard({
	theme,
	group,
	why,
	expanded,
	onToggleExpanded,
	webDesktop,
	buttonClass,
	busyKey,
	allowCommand,
	onAllow,
	onDismiss,
}: CueQuarantineCardProps) {
	const newest = group.blocks[0];
	const isHeld = leadQuarantineBlock(group).outcome === 'held';
	const details = useMemo(() => readQuarantineDetails(newest), [newest]);
	const sections = useMemo(
		() => details.sections.map((s) => ({ ...s, revealed: revealHiddenCharacters(s.text) })),
		[details]
	);
	const hiddenCount = sections.reduce((sum, s) => sum + s.revealed.hiddenCount, 0);
	const lead = sections[0];
	const dismissAllKey = quarantineDismissAllKey(group);
	const itemUrl = newest.url && isWebUrl(newest.url) ? newest.url : null;

	return (
		<div
			className="rounded-lg border px-3.5 py-3 space-y-2 text-xs"
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: `${theme.colors.warning}60`,
			}}
			data-testid={`susfactor-block-${newest.contentHash}`}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2 min-w-0">
					<span
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0"
						style={{
							backgroundColor: `${theme.colors.warning}18`,
							color: theme.colors.warning,
						}}
					>
						<ShieldAlert className="w-3 h-3" aria-hidden="true" />
						{isHeld ? 'HELD' : 'QUARANTINED'}
					</span>
					<span
						className="inline-flex min-w-0 text-sm font-semibold"
						style={{ color: theme.colors.textMain }}
					>
						{itemUrl ? (
							<WebLink theme={theme} url={itemUrl} label={newest.itemRef} />
						) : (
							newest.itemRef
						)}
					</span>
				</div>
				<span className="text-2xs tabular-nums shrink-0" style={{ color: theme.colors.textDim }}>
					{formatRelativeTime(newest.blockedAt)}
				</span>
			</div>

			{details.title && (
				<div className="text-sm" style={{ color: theme.colors.textMain }}>
					{revealHiddenCharacters(details.title).text}
					{details.author && (
						<span style={{ color: theme.colors.textDim }}> by {details.author}</span>
					)}
				</div>
			)}

			<CueSafetyCardLine theme={theme} label="Why">
				{why}
				{hiddenCount > 0 && (
					<span style={{ color: theme.colors.warning }}>
						{' '}
						The text holds {hiddenCount} hidden character{hiddenCount === 1 ? '' : 's'}, marked
						below.
					</span>
				)}
			</CueSafetyCardLine>

			<CueSafetyCardLine theme={theme} label="Held text">
				{expanded ? (
					<div
						className="rounded p-2 space-y-3 max-h-96 overflow-y-auto"
						style={{ backgroundColor: theme.colors.bgMain }}
						data-testid={`susfactor-text-${newest.contentHash}`}
					>
						{sections.map((section, index) => (
							<div key={index} className="space-y-1">
								<div
									className="flex items-center gap-1.5 text-2xs font-semibold"
									style={{ color: theme.colors.textDim }}
								>
									<span className="shrink-0">
										{section.label}
										{section.author && ` by ${section.author}`}
									</span>
									{section.url && isWebUrl(section.url) && (
										<WebLink theme={theme} url={section.url} label="Open" />
									)}
								</div>
								<pre className="font-mono text-2xs whitespace-pre-wrap [overflow-wrap:anywhere]">
									{section.revealed.text}
								</pre>
							</div>
						))}
					</div>
				) : (
					<div className="line-clamp-3 [overflow-wrap:anywhere]">
						<span style={{ color: theme.colors.textDim }}>
							{lead.label}
							{lead.author && ` by ${lead.author}`}:{' '}
						</span>
						<span className="font-mono text-2xs">
							{collapseWhitespace(lead.revealed.text).slice(0, PREVIEW_CHARS)}
						</span>
					</div>
				)}
				<button
					type="button"
					aria-expanded={expanded}
					onClick={onToggleExpanded}
					className="mt-1 inline-flex items-center gap-1 text-2xs font-medium whitespace-nowrap cursor-pointer select-none"
					style={{ color: theme.colors.accent }}
				>
					{expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
					{expanded ? 'Hide the text' : 'Read the full text'}
				</button>
			</CueSafetyCardLine>

			<CueSafetyCardLine theme={theme} label="Held from">
				<div className="space-y-1.5">
					{group.blocks.map((block) => (
						<HeldFromRow
							key={block.subscriptionId}
							block={block}
							theme={theme}
							webDesktop={webDesktop}
							buttonClass={buttonClass}
							busyKey={busyKey}
							allowCommand={allowCommand}
							onAllow={onAllow}
							onDismiss={onDismiss}
						/>
					))}
					{group.blocks.length > 1 && (
						<div className="flex justify-end select-none">
							<button
								type="button"
								disabled={webDesktop || busyKey !== null}
								onClick={() => onDismiss(dismissAllKey, group.blocks)}
								className="inline-flex items-center gap-1 text-2xs font-medium whitespace-nowrap hover:underline disabled:opacity-45 cursor-pointer"
								style={{ color: theme.colors.textDim }}
								title={
									webDesktop
										? DESKTOP_ONLY_TITLE
										: 'Keep it blocked for every automation and clear this card'
								}
								data-testid={`susfactor-dismiss-all-${newest.contentHash}`}
							>
								{busyKey === dismissAllKey && <Spinner size={12} decorative />}
								Dismiss All
							</button>
						</div>
					)}
				</div>
			</CueSafetyCardLine>
		</div>
	);
}
