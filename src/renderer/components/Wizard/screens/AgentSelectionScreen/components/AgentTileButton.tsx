import { Check, Settings, X } from 'lucide-react';
import { isBetaAgent } from '../../../../../../shared/agentMetadata';
import { isNativeOnlyProvider } from '../../../../../../shared/maestro-lib/providers/native-control';
import { contrastForegroundOn } from '../../../../../../shared/colorContrast';
import type { Theme } from '../../../../../types';
import type { AgentTile } from '../types';
import { AgentLogo } from './AgentLogo';

interface AgentTileButtonProps {
	tile: AgentTile;
	index: number;
	theme: Theme;
	isDetected: boolean;
	isSelected: boolean;
	isFocused: boolean;
	/** Selected, but the provider still has no command to run. */
	needsCommand: boolean;
	onTileClick: (tile: AgentTile, index: number) => void;
	onOpenConfig: (agentId: string) => void;
	onFocusTile: (index: number) => void;
	setTileRef: (index: number, element: HTMLButtonElement | null) => void;
}

export function AgentTileButton({
	tile,
	index,
	theme,
	isDetected,
	isSelected,
	isFocused,
	needsCommand,
	onTileClick,
	onOpenConfig,
	onFocusTile,
	setTileRef,
}: AgentTileButtonProps): JSX.Element {
	const canSelect = tile.supported && isDetected;
	// It runs the command the user names, so "Installed" would be a guess.
	const showInstallState = tile.supported && !isNativeOnlyProvider(tile.id);
	const supportedText = isDetected
		? needsCommand
			? 'Needs a command'
			: tile.description
		: 'Not installed';

	// The Customize action is a sibling of the tile, not a child: a disabled
	// <button> swallows clicks and focus for everything inside it, which left an
	// uninstalled provider's custom path unreachable (#1895).
	return (
		<div className="relative flex flex-none">
			<button
				ref={(element) => setTileRef(index, element)}
				onClick={() => onTileClick(tile, index)}
				onFocus={() => onFocusTile(index)}
				disabled={!canSelect}
				className={`
				relative flex flex-none flex-col items-center justify-center pt-7 px-6 pb-11 rounded-xl
				border-2 transition-all duration-200 outline-none w-[220px]
				${canSelect ? 'cursor-pointer' : 'cursor-not-allowed'}
			`}
				style={{
					backgroundColor: isSelected
						? `${tile.brandColor || theme.colors.accent}15`
						: theme.colors.bgSidebar,
					borderColor: isSelected
						? tile.brandColor || theme.colors.accent
						: isFocused && canSelect
							? theme.colors.accent
							: theme.colors.border,
					opacity: tile.supported ? 1 : 0.5,
					boxShadow: isSelected
						? `0 0 0 3px ${tile.brandColor || theme.colors.accent}30`
						: isFocused && canSelect
							? `0 0 0 2px ${theme.colors.accent}40`
							: 'none',
				}}
				aria-label={`${tile.name}${canSelect ? '' : tile.supported ? ' (not installed)' : ' (coming soon)'}`}
				aria-pressed={isSelected}
			>
				{isSelected && (
					<div
						className="absolute top-2 right-2 w-5 h-5 rounded-full flex items-center justify-center"
						style={{ backgroundColor: tile.brandColor || theme.colors.accent }}
					>
						<Check
							className="w-3 h-3"
							style={{
								color: tile.brandColor
									? contrastForegroundOn(tile.brandColor, theme.colors)
									: theme.colors.accentForeground,
							}}
						/>
					</div>
				)}

				{showInstallState && !isSelected && (
					<div
						className="absolute top-2 right-2 w-5 h-5 rounded-full flex items-center justify-center"
						style={{
							backgroundColor: isDetected
								? `color-mix(in srgb, ${theme.colors.success} 15%, transparent)`
								: `color-mix(in srgb, ${theme.colors.error} 15%, transparent)`,
						}}
						title={isDetected ? 'Installed' : 'Not found'}
					>
						{isDetected ? (
							<Check className="w-3 h-3" style={{ color: theme.colors.success }} />
						) : (
							<X className="w-3 h-3" style={{ color: theme.colors.error }} />
						)}
					</div>
				)}

				<div className="mb-3">
					<AgentLogo
						agentId={tile.id}
						supported={tile.supported}
						detected={isDetected}
						brandColor={tile.brandColor}
						theme={theme}
					/>
				</div>

				<h4
					className="text-base font-medium mb-0.5"
					style={{ color: tile.supported ? theme.colors.textMain : theme.colors.textDim }}
				>
					{tile.name}
				</h4>

				<p className="text-xs text-center" style={{ color: theme.colors.textDim }}>
					{tile.supported ? supportedText : 'Coming soon'}
				</p>

				{!tile.supported && (
					<span
						className="absolute top-2 left-2 px-1.5 py-0.5 text-2xs rounded-full font-medium"
						style={{
							backgroundColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
					>
						Soon
					</span>
				)}

				{tile.supported && isBetaAgent(tile.id) && (
					<span
						className="absolute top-2 left-2 px-1.5 py-0.5 text-3xs rounded font-bold uppercase"
						style={{
							backgroundColor: theme.colors.warning + '30',
							color: theme.colors.warning,
						}}
					>
						Beta
					</span>
				)}
			</button>

			{tile.supported && (
				<button
					type="button"
					onClick={(event) => {
						event.stopPropagation();
						onOpenConfig(tile.id);
					}}
					onKeyDown={(event) => {
						if (event.key === 'Enter' || event.key === ' ') {
							event.preventDefault();
							event.stopPropagation();
							onOpenConfig(tile.id);
						}
					}}
					className="absolute bottom-2 left-1/2 -translate-x-1/2 flex items-center gap-1 px-2 py-1 mt-2 rounded text-2xs hover:bg-white/10 transition-colors cursor-pointer"
					style={{ color: theme.colors.textDim }}
					title="Customize agent settings"
					tabIndex={0}
					aria-label="Customize agent settings"
				>
					<Settings className="w-3 h-3" />
					Customize
				</button>
			)}
		</div>
	);
}
