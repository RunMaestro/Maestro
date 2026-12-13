import { useEffect, useState, type CSSProperties } from 'react';
import type { Theme } from '../../../types';
import { getNextAustinFact, parseFactWithLinks, type FactSegment } from '../services/austinFacts';

export function TexasFlag({
	className,
	style,
}: {
	className?: string;
	style?: CSSProperties;
}): JSX.Element {
	return (
		<svg viewBox="0 0 150 100" className={className} style={style}>
			<rect x="0" y="0" width="50" height="100" fill="#002868" />
			<rect x="50" y="0" width="100" height="50" fill="#FFFFFF" />
			<rect x="50" y="50" width="100" height="50" fill="#BF0A30" />
			<polygon
				points="25,15 29.5,30 45,30 32.5,40 37,55 25,45 13,55 17.5,40 5,30 20.5,30"
				fill="#FFFFFF"
			/>
		</svg>
	);
}

function getFactPlainText(fact: string): string {
	return fact.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function FactContent({
	segments,
	displayLength,
	theme,
}: {
	segments: FactSegment[];
	displayLength: number;
	theme: Theme;
}): JSX.Element {
	let charCount = 0;
	const elements: JSX.Element[] = [];

	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i];

		if (segment.type === 'text') {
			const segmentLength = segment.content.length;
			const startChar = charCount;
			const endChar = charCount + segmentLength;

			if (displayLength > startChar) {
				const visibleChars = Math.min(displayLength - startChar, segmentLength);
				elements.push(<span key={i}>{segment.content.slice(0, visibleChars)}</span>);
			}
			charCount = endChar;
		} else if (segment.type === 'link') {
			const segmentLength = segment.text.length;
			const startChar = charCount;
			const endChar = charCount + segmentLength;

			if (displayLength > startChar) {
				const visibleChars = Math.min(displayLength - startChar, segmentLength);
				const isFullyVisible = visibleChars === segmentLength;

				if (isFullyVisible) {
					elements.push(
						<a
							key={i}
							href={segment.url}
							onClick={(e) => {
								e.preventDefault();
								if (!window.maestro?.shell?.openExternal?.(segment.url)) {
									window.open(segment.url, '_blank');
								}
							}}
							className="underline hover:opacity-80 cursor-pointer transition-opacity"
							style={{ color: theme.colors.accent }}
						>
							{segment.text}
						</a>
					);
				} else {
					elements.push(
						<span key={i} style={{ color: theme.colors.accent }}>
							{segment.text.slice(0, visibleChars)}
						</span>
					);
				}
			}
			charCount = endChar;
		}
	}

	return <>{elements}</>;
}

export interface AustinFactTypewriterProps {
	theme: Theme;
	/** 'wide' for onboarding wizard loading view; 'compact' for inline document generation */
	variant?: 'wide' | 'compact';
	/** Whether the facts display is visible (defaults to true) */
	isVisible?: boolean;
	/** For compact variant: center in flow instead of pinning bottom-right */
	centered?: boolean;
}

export function AustinFactTypewriter({
	theme,
	variant = 'wide',
	isVisible = true,
	centered = false,
}: AustinFactTypewriterProps): JSX.Element | null {
	const isCompact = variant === 'compact';
	const [currentFact, setCurrentFact] = useState(() => getNextAustinFact());
	const [displayLength, setDisplayLength] = useState(0);
	const [isTypingComplete, setIsTypingComplete] = useState(false);
	const [isFading, setIsFading] = useState(false);

	const segments = parseFactWithLinks(currentFact);
	const plainText = getFactPlainText(currentFact);

	useEffect(() => {
		let currentIndex = 0;
		setDisplayLength(0);
		setIsTypingComplete(false);
		setIsFading(false);

		const typeInterval = setInterval(() => {
			if (currentIndex < plainText.length) {
				currentIndex++;
				setDisplayLength(currentIndex);
			} else {
				setIsTypingComplete(true);
				clearInterval(typeInterval);
			}
		}, 25);

		return () => clearInterval(typeInterval);
	}, [currentFact, plainText.length]);

	useEffect(() => {
		if (!isTypingComplete) return;

		let fadeTimer: ReturnType<typeof setTimeout> | undefined;
		const rotateTimer = setTimeout(
			() => {
				if (isCompact) {
					setIsFading(true);
					fadeTimer = setTimeout(() => {
						setCurrentFact(getNextAustinFact());
					}, 300);
				} else {
					setCurrentFact(getNextAustinFact());
				}
			},
			isCompact ? 4500 : 20000
		);

		return () => {
			clearTimeout(rotateTimer);
			if (fadeTimer) clearTimeout(fadeTimer);
		};
	}, [isTypingComplete, isCompact]);

	if (!isVisible) return null;

	return (
		<div
			className={
				isCompact
					? centered
						? 'px-4 py-3 rounded-lg'
						: 'absolute bottom-4 right-4 px-4 py-3 rounded-lg'
					: 'mt-8 mx-auto px-4 py-4 rounded-lg'
			}
			style={{
				backgroundColor: `${theme.colors.accent}10`,
				border: `1px solid ${theme.colors.accent}30`,
				width: isCompact ? '320px' : '600px',
				maxWidth: isCompact ? undefined : '100%',
				opacity: isCompact && isFading ? 0 : 1,
				transition: isCompact ? 'opacity 300ms ease-in-out' : undefined,
			}}
		>
			<div className={isCompact ? 'flex items-start gap-3' : 'flex items-center gap-4'}>
				<TexasFlag
					className={isCompact ? 'w-8 h-6 shrink-0 mt-0.5' : 'w-10 h-7 shrink-0'}
					style={{ opacity: 0.85 }}
				/>
				<div className="flex-1 min-w-0">
					<p
						className={`${isCompact ? 'text-2xs' : 'text-xs'} font-medium uppercase tracking-wide mb-1`}
						style={{ color: theme.colors.accent }}
					>
						Austin Facts
					</p>
					<p
						className={`${isCompact ? 'text-xs' : 'text-sm'} leading-relaxed`}
						style={{
							color: theme.colors.textMain,
							minHeight: isCompact ? '2.5em' : '3em',
						}}
					>
						<FactContent segments={segments} displayLength={displayLength} theme={theme} />
						{!isTypingComplete && (
							<span
								className={`inline-block w-0.5 ${isCompact ? 'h-3' : 'h-4'} ml-0.5 animate-pulse`}
								style={{ backgroundColor: theme.colors.accent }}
							/>
						)}
					</p>
				</div>
			</div>
		</div>
	);
}
