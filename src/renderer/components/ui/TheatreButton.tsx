import type { ButtonHTMLAttributes } from 'react';
import './TheatreButton.css';

/**
 * The house's two buttons: velvet purple (the primary action) and gilt (the
 * Leaderboard). Fixed colours in every theme (THEATRE_COLORS.velvet /
 * goldButtonTop..goldButtonBottom), white or dark ink on them.
 */
interface TheatreButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	tone: 'velvet' | 'gold';
}

export function TheatreButton({
	tone,
	className = '',
	type = 'button',
	...props
}: TheatreButtonProps) {
	return (
		<button
			type={type}
			className={`theatre-btn theatre-btn--${tone} ${className}`.trim()}
			{...props}
		/>
	);
}
