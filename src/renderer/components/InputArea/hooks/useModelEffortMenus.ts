import { useRef, useState } from 'react';
import { useEventListener } from '../../../hooks/utils/useEventListener';

export function useModelEffortMenus() {
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [effortMenuOpen, setEffortMenuOpen] = useState(false);
	const modelMenuRef = useRef<HTMLDivElement>(null);
	const effortMenuRef = useRef<HTMLDivElement>(null);

	useEventListener(
		'mousedown',
		(event) => {
			const target = event.target as Node;
			const targetEl = target instanceof Element ? target : null;
			if (
				modelMenuOpen &&
				modelMenuRef.current &&
				!modelMenuRef.current.contains(target) &&
				!targetEl?.closest('[data-model-menu-portal]')
			) {
				setModelMenuOpen(false);
			}
			if (
				effortMenuOpen &&
				effortMenuRef.current &&
				!effortMenuRef.current.contains(target) &&
				!targetEl?.closest('[data-effort-menu-portal]')
			) {
				setEffortMenuOpen(false);
			}
		},
		{
			target: typeof document !== 'undefined' ? document : null,
			enabled: modelMenuOpen || effortMenuOpen,
		}
	);

	useEventListener(
		'keydown',
		(event) => {
			if ((event as KeyboardEvent).key !== 'Escape') return;
			event.stopPropagation();
			const returnTrigger = modelMenuOpen
				? modelMenuRef.current?.querySelector<HTMLButtonElement>('button')
				: effortMenuOpen
					? effortMenuRef.current?.querySelector<HTMLButtonElement>('button')
					: null;
			setModelMenuOpen(false);
			setEffortMenuOpen(false);
			if (returnTrigger) {
				requestAnimationFrame(() => returnTrigger.focus());
			}
		},
		{
			target: typeof document !== 'undefined' ? document : null,
			enabled: modelMenuOpen || effortMenuOpen,
			capture: true,
		}
	);

	return {
		modelMenuOpen,
		setModelMenuOpen,
		modelMenuRef,
		effortMenuOpen,
		setEffortMenuOpen,
		effortMenuRef,
	};
}
