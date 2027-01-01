import { memo, useEffect, useRef, type MutableRefObject } from 'react';
import type { WandTipState } from './NewInstanceModal/FuturisticWarpBackdrop';

interface InteractiveConductorWandProps {
	/** Mutable ref shared with FuturisticWarpBackdrop so the tip emits stardust & ribbon trails. */
	wandTipRef: MutableRefObject<WandTipState | null>;
}

/**
 * Backgroundless glowing Maestro wand that waves smoothly like a conductor's
 * baton, smoothly follows mouse movement when the user steers it, and publishes
 * its live tip coordinates so the futuristic warp backdrop responds to every
 * sweep with stardust sparks, ribbon trails, and gravity sway.
 */
export const InteractiveConductorWand = memo(function InteractiveConductorWand({
	wandTipRef,
}: InteractiveConductorWandProps) {
	const wrapperRef = useRef<HTMLDivElement | null>(null);
	const wandGroupRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		const reducedMotion =
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches;

		const mouse = {
			active: false,
			x: 0,
			y: 0,
			lastMovedAt: 0,
		};

		const handleMouseMove = (e: MouseEvent) => {
			mouse.active = true;
			mouse.x = e.clientX;
			mouse.y = e.clientY;
			mouse.lastMovedAt = performance.now();
		};

		const handleMouseLeave = () => {
			mouse.active = false;
		};

		window.addEventListener('mousemove', handleMouseMove, { passive: true });
		document.addEventListener('mouseleave', handleMouseLeave);

		let rafId = 0;
		let lastTs = performance.now();
		let elapsed = 0;
		let currentAngle = 0;
		let currentShiftX = 0;
		let currentShiftY = 0;
		let prevTipX: number | null = null;
		let prevTipY: number | null = null;

		const update = (now: number) => {
			const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
			lastTs = now;
			elapsed += dt;

			const wrapper = wrapperRef.current;
			const group = wandGroupRef.current;
			if (!wrapper || !group) return;

			const rect = wrapper.getBoundingClientRect();
			const pivotX = rect.left + rect.width * 0.5;
			const pivotY = rect.top + rect.height * 0.65;

			// Autonomous graceful conductor wave (harmonic sway + subtle figure-8 lift).
			const autoAngle = Math.sin(elapsed * 2.15) * 0.44 + Math.sin(elapsed * 4.3) * 0.08;
			const autoShiftX = Math.sin(elapsed * 2.15) * 14;
			const autoShiftY = Math.sin(elapsed * 4.3) * 5;

			// Blend smoothly into mouse-controlled conduction when the cursor recently moved.
			const msSinceMouse = now - mouse.lastMovedAt;
			const mouseBlend = mouse.active
				? Math.max(0, 1 - Math.max(0, msSinceMouse - 1800) / 1200)
				: 0;

			let targetAngle = autoAngle;
			let targetShiftX = autoShiftX;
			let targetShiftY = autoShiftY;

			if (mouseBlend > 0.01) {
				const dx = mouse.x - pivotX;
				const dy = mouse.y - pivotY;
				// Default wand graphic points up-right at -45 deg (-PI/4).
				// Compute relative rotation to aim toward the cursor while keeping it graceful.
				const rawAngle = Math.atan2(dy, dx) + Math.PI * 0.25;
				// Wrap to [-PI, PI] and clamp slightly so it feels like conducting rather than spinning wildly.
				const wrapped = Math.atan2(Math.sin(rawAngle), Math.cos(rawAngle));
				const clampedAngle = Math.max(-1.15, Math.min(1.15, wrapped * 0.72));
				const mouseAngle = clampedAngle + Math.sin(elapsed * 3.1) * 0.06;
				const mouseShiftX = Math.max(-24, Math.min(24, dx * 0.06));
				const mouseShiftY = Math.max(-14, Math.min(14, dy * 0.04));

				targetAngle = autoAngle * (1 - mouseBlend) + mouseAngle * mouseBlend;
				targetShiftX = autoShiftX * (1 - mouseBlend) + mouseShiftX * mouseBlend;
				targetShiftY = autoShiftY * (1 - mouseBlend) + mouseShiftY * mouseBlend;
			}

			const smooth = Math.min(1, dt * 10);
			currentAngle += (targetAngle - currentAngle) * smooth;
			currentShiftX += (targetShiftX - currentShiftX) * smooth;
			currentShiftY += (targetShiftY - currentShiftY) * smooth;

			const deg = (currentAngle * 180) / Math.PI;
			group.style.transform = `translate3d(${currentShiftX.toFixed(2)}px, ${currentShiftY.toFixed(2)}px, 0) rotate(${deg.toFixed(2)}deg)`;

			// Compute exact live screen position of the wand's glowing tip.
			// In SVG coordinates (viewBox 0 0 96 96), pivot is around (36, 62) and tip is at (76, 20).
			const tipVectorX = 34;
			const tipVectorY = -38;
			const cos = Math.cos(currentAngle);
			const sin = Math.sin(currentAngle);
			const tipX = pivotX + currentShiftX + (tipVectorX * cos - tipVectorY * sin);
			const tipY = pivotY + currentShiftY + (tipVectorX * sin + tipVectorY * cos);

			const vx = prevTipX !== null ? (tipX - prevTipX) / dt : 0;
			const vy = prevTipY !== null ? (tipY - prevTipY) / dt : 0;
			prevTipX = tipX;
			prevTipY = tipY;

			wandTipRef.current = {
				x: tipX,
				y: tipY,
				vx,
				vy,
				sway: Math.max(-1, Math.min(1, currentAngle / 0.6)),
				active: true,
			};

			if (!reducedMotion) {
				rafId = window.requestAnimationFrame(update);
			}
		};

		rafId = window.requestAnimationFrame(update);

		return () => {
			if (rafId) window.cancelAnimationFrame(rafId);
			window.removeEventListener('mousemove', handleMouseMove);
			document.removeEventListener('mouseleave', handleMouseLeave);
			if (wandTipRef.current) {
				wandTipRef.current.active = false;
			}
		};
	}, [wandTipRef]);

	return (
		<div
			ref={wrapperRef}
			className="relative w-24 h-24 mb-5 flex items-center justify-center select-none"
			aria-label="Maestro"
			data-testid="interactive-conductor-wand"
		>
			<div
				ref={wandGroupRef}
				className="w-24 h-24 flex items-center justify-center will-change-transform"
				style={{
					transformOrigin: '40% 66%',
					filter:
						'drop-shadow(0 0 12px rgba(0, 240, 255, 0.8)) drop-shadow(0 0 28px rgba(168, 85, 247, 0.75))',
				}}
			>
				<svg
					viewBox="0 0 96 96"
					className="w-24 h-24 overflow-visible"
					fill="none"
					xmlns="http://www.w3.org/2000/svg"
					aria-hidden="true"
				>
					<defs>
						<linearGradient
							id="maestro-wand-shaft"
							x1="18"
							y1="78"
							x2="78"
							y2="18"
							gradientUnits="userSpaceOnUse"
						>
							<stop offset="0%" stopColor="#a855f7" />
							<stop offset="52%" stopColor="#e879f9" />
							<stop offset="100%" stopColor="#ffffff" />
						</linearGradient>
						<linearGradient
							id="maestro-wand-tip"
							x1="56"
							y1="40"
							x2="78"
							y2="18"
							gradientUnits="userSpaceOnUse"
						>
							<stop offset="0%" stopColor="#38bdf8" />
							<stop offset="100%" stopColor="#ffffff" />
						</linearGradient>
					</defs>

					{/* Sparkle stars floating near the wand (transparent background, no square box) */}
					<path
						d="M36 22L38.2 27.8L44 30L38.2 32.2L36 38L33.8 32.2L28 30L33.8 27.8L36 22Z"
						fill="#67e8f9"
					/>
					<path
						d="M72 52L73.8 56.2L78 58L73.8 59.8L72 64L70.2 59.8L66 58L70.2 56.2L72 52Z"
						fill="#e879f9"
					/>
					<path
						d="M52 14L53.2 17L56.2 18.2L53.2 19.4L52 22.4L50.8 19.4L47.8 18.2L50.8 17L52 14Z"
						fill="#ffffff"
					/>

					{/* Main translucent-glow wand shaft */}
					<rect
						x="14"
						y="44"
						width="68"
						height="10"
						rx="5"
						transform="rotate(-45 48 48)"
						stroke="url(#maestro-wand-shaft)"
						strokeWidth="3.5"
						fill="rgba(168, 85, 247, 0.22)"
					/>

					{/* Illuminated magic tip */}
					<rect
						x="58"
						y="44"
						width="24"
						height="10"
						rx="5"
						transform="rotate(-45 48 48)"
						fill="url(#maestro-wand-tip)"
					/>

					{/* Tip flare */}
					<circle cx="72" cy="24" r="4" fill="#ffffff" />
				</svg>
			</div>
		</div>
	);
});
