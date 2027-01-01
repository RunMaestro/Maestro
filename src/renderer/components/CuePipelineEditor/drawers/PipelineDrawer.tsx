/**
 * PipelineDrawer - shared left/right slide-over drawer shell for
 * `TriggerDrawer` and `AgentDrawer` with header, close button, and `<FilterInput>`.
 */

import { type ReactNode, type Ref } from 'react';
import { X } from 'lucide-react';
import type { Theme } from '../../../types';
import { FilterInput } from '../../ui/FilterInput';

export interface PipelineDrawerProps {
	side: 'left' | 'right';
	width: number;
	isOpen: boolean;
	title: string;
	onClose: () => void;
	theme: Theme;
	search: string;
	onSearchChange: (value: string) => void;
	searchPlaceholder: string;
	searchInputRef?: Ref<HTMLInputElement>;
	children: ReactNode;
}

export function PipelineDrawer({
	side,
	width,
	isOpen,
	title,
	onClose,
	theme,
	search,
	onSearchChange,
	searchPlaceholder,
	searchInputRef,
	children,
}: PipelineDrawerProps) {
	const isLeft = side === 'left';

	return (
		<div
			style={{
				position: 'absolute',
				[side]: 0,
				top: 0,
				bottom: 0,
				width,
				maxWidth: '100%',
				zIndex: 20,
				backgroundColor: theme.colors.bgMain,
				[isLeft ? 'borderRight' : 'borderLeft']: `1px solid ${theme.colors.border}`,
				transform: isOpen ? 'translateX(0)' : `translateX(${isLeft ? '-100%' : '100%'})`,
				transition: 'transform 200ms ease',
				display: 'flex',
				flexDirection: 'column',
				overflow: 'hidden',
			}}
		>
			{/* Header */}
			<div
				style={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'space-between',
					padding: '10px 12px',
					borderBottom: `1px solid ${theme.colors.border}`,
					flexShrink: 0,
				}}
			>
				<span style={{ color: theme.colors.textMain, fontSize: 13, fontWeight: 600 }}>{title}</span>
				<button
					type="button"
					onClick={onClose}
					aria-label={`Close ${title.toLowerCase()} drawer`}
					style={{
						background: 'none',
						border: 'none',
						cursor: 'pointer',
						padding: 2,
						display: 'flex',
						alignItems: 'center',
						color: theme.colors.textDim,
					}}
				>
					<X size={14} />
				</button>
			</div>

			{/* Search */}
			<div style={{ padding: '8px 12px 4px', flexShrink: 0 }}>
				<FilterInput
					ref={searchInputRef}
					theme={theme}
					value={search}
					onChange={onSearchChange}
					placeholder={searchPlaceholder}
					width="100%"
				/>
			</div>

			{/* Scrollable body */}
			<div style={{ flex: 1, overflowY: 'auto', padding: '4px 8px 8px' }}>{children}</div>
		</div>
	);
}
