import {
	createContext,
	useContext,
	type CSSProperties,
	type KeyboardEvent,
	type ReactNode,
} from 'react';
import type { Theme } from '../../../../types';
import { ChartErrorBoundary } from '../../ChartErrorBoundary';
import { getSectionLabel, type SectionId } from '../sections';

export interface DashboardSectionNavContextValue {
	focusedSection: SectionId | null;
	setSectionRef: (sectionId: SectionId) => (el: HTMLDivElement | null) => void;
	handleSectionKeyDown: (event: KeyboardEvent<HTMLDivElement>, sectionId: SectionId) => void;
	/** Focus a section and scroll to it. `block` is where it lands; default `nearest`. */
	navigateToSection: (sectionId: SectionId, block?: ScrollLogicalPosition) => void;
	theme?: Theme;
}

const NO_SECTION_REF = () => () => {};
const NO_SECTION_KEYS = () => {};
const NO_SECTION_NAVIGATION = () => {};

const DEFAULT_SECTION_NAV: DashboardSectionNavContextValue = {
	focusedSection: null,
	setSectionRef: NO_SECTION_REF,
	handleSectionKeyDown: NO_SECTION_KEYS,
	navigateToSection: NO_SECTION_NAVIGATION,
};

export const DashboardSectionNavContext =
	createContext<DashboardSectionNavContextValue>(DEFAULT_SECTION_NAV);

export function DashboardSectionNavProvider({
	value,
	children,
}: {
	value: DashboardSectionNavContextValue;
	children: ReactNode;
}) {
	return (
		<DashboardSectionNavContext.Provider value={value}>
			{children}
		</DashboardSectionNavContext.Provider>
	);
}

interface DashboardSectionProps {
	sectionId: SectionId;
	/** Optional chart name: when set, wraps children in `ChartErrorBoundary`. */
	chartName?: string;
	focusedSection?: SectionId | null;
	setSectionRef?: (sectionId: SectionId) => (el: HTMLDivElement | null) => void;
	handleSectionKeyDown?: (event: KeyboardEvent<HTMLDivElement>, sectionId: SectionId) => void;
	theme?: Theme;
	children: ReactNode;
	className?: string;
	style?: CSSProperties;
}

export function DashboardSection({
	sectionId,
	chartName,
	focusedSection,
	setSectionRef,
	handleSectionKeyDown,
	theme,
	children,
	className = 'outline-none rounded-lg transition-shadow dashboard-section-enter',
	style,
}: DashboardSectionProps) {
	const nav = useContext(DashboardSectionNavContext);
	const resolvedFocus = focusedSection !== undefined ? focusedSection : nav.focusedSection;
	const resolvedSetRef = setSectionRef ?? nav.setSectionRef;
	const resolvedKeyDown = handleSectionKeyDown ?? nav.handleSectionKeyDown;
	const resolvedTheme = theme ?? nav.theme;

	return (
		<div
			ref={resolvedSetRef(sectionId)}
			tabIndex={0}
			role="region"
			aria-label={getSectionLabel(sectionId)}
			onKeyDown={(event) => resolvedKeyDown(event, sectionId)}
			className={className}
			style={{
				...style,
				boxShadow:
					resolvedFocus === sectionId && resolvedTheme
						? `0 0 0 2px ${resolvedTheme.colors.accent}`
						: 'none',
			}}
			data-testid={`section-${sectionId}`}
		>
			{chartName && resolvedTheme ? (
				<ChartErrorBoundary theme={resolvedTheme} chartName={chartName}>
					{children}
				</ChartErrorBoundary>
			) : (
				children
			)}
		</div>
	);
}
