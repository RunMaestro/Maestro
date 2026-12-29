/**
 * BottomConfigPanel - shared bottom slide-up configuration shell for
 * `NodeConfigPanel` and `EdgeConfigPanel`.
 */

import { type CSSProperties, type ReactNode } from 'react';
import type { Theme } from '../../../types';

export interface BottomConfigPanelProps {
	theme: Theme;
	left: number;
	right: number;
	height: number | string;
	transition?: string;
	headerLeft: ReactNode;
	headerActions: ReactNode;
	contentStyle?: CSSProperties;
	children: ReactNode;
}

export function BottomConfigPanel({
	theme,
	left,
	right,
	height,
	transition,
	headerLeft,
	headerActions,
	contentStyle,
	children,
}: BottomConfigPanelProps) {
	return (
		<div
			className="phone:!left-0 phone:!right-0"
			style={{
				position: 'absolute',
				bottom: 0,
				left,
				right,
				height,
				backgroundColor: theme.colors.bgMain,
				borderTop: `1px solid ${theme.colors.border}`,
				borderLeft: `1px solid ${theme.colors.border}`,
				borderRight: `1px solid ${theme.colors.border}`,
				borderRadius: '8px 8px 0 0',
				boxShadow: '0 -4px 16px rgba(0,0,0,0.3)',
				display: 'flex',
				flexDirection: 'column',
				zIndex: 10,
				animation: 'cueConfigSlideUp 0.15s ease-out',
				transition,
			}}
		>
			<style>{`
				@keyframes cueConfigSlideUp {
					from { transform: translateY(100%); }
					to { transform: translateY(0); }
				}
			`}</style>

			{/* Header */}
			<div
				style={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'space-between',
					padding: '8px 16px',
					borderBottom: `1px solid ${theme.colors.bgActivity}`,
					flexShrink: 0,
				}}
			>
				<div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 8 }}>
					{headerLeft}
				</div>
				<div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>{headerActions}</div>
			</div>

			{/* Content */}
			<div style={{ flex: 1, overflow: 'auto', padding: '12px 16px', ...contentStyle }}>
				{children}
			</div>
		</div>
	);
}
