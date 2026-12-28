import { memo, useEffect, useRef } from 'react';

interface FuturisticWarpBackdropProps {
	/** Theme accent color (hex or CSS color) blended into the warp field. */
	accentColor: string;
	/** Monotonic counter incremented on prompt input to briefly surge warp speed. */
	boostSignal?: number;
	/** Render positioned inside its parent container (`absolute inset-0`) instead of `fixed inset-0`. */
	contained?: boolean;
}

interface StarParticle {
	x: number;
	y: number;
	z: number;
	prevZ: number;
	speed: number;
	hueIndex: number;
	size: number;
}

interface EnergySpark {
	angle: number;
	radius: number;
	z: number;
	spin: number;
	hueIndex: number;
}

const STAR_COUNT = 320;
const SPARK_COUNT = 36;
const PORTAL_RING_COUNT = 10;
const GRID_DEPTH_LINES = 16;
const GRID_RADIAL_RAYS = 18;

function hexToRgb(color: string): [number, number, number] {
	const cleaned = color.trim().replace(/^#/, '');
	if (cleaned.length === 3) {
		const r = parseInt(cleaned[0] + cleaned[0], 16);
		const g = parseInt(cleaned[1] + cleaned[1], 16);
		const b = parseInt(cleaned[2] + cleaned[2], 16);
		if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
			return [r, g, b];
		}
	}
	if (cleaned.length === 6) {
		const r = parseInt(cleaned.slice(0, 2), 16);
		const g = parseInt(cleaned.slice(2, 4), 16);
		const b = parseInt(cleaned.slice(4, 6), 16);
		if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
			return [r, g, b];
		}
	}
	return [250, 204, 21];
}

function rgba(rgb: [number, number, number], alpha: number): string {
	return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(3)})`;
}

function createStar(randomDepth: boolean): StarParticle {
	const angle = Math.random() * Math.PI * 2;
	// Leave a small eye near the center so streaks burst dramatically from behind the dialog.
	const dist = 0.08 + Math.pow(Math.random(), 0.72) * 1.35;
	const z = randomDepth ? 0.08 + Math.random() * 1.45 : 1.35 + Math.random() * 0.25;
	return {
		x: Math.cos(angle) * dist,
		y: Math.sin(angle) * dist,
		z,
		prevZ: z,
		speed: 0.55 + Math.random() * 1.1,
		hueIndex: Math.floor(Math.random() * 4),
		size: 0.9 + Math.random() * 1.7,
	};
}

function createSpark(index: number): EnergySpark {
	return {
		angle: (index / SPARK_COUNT) * Math.PI * 2 + Math.random() * 0.3,
		radius: 0.22 + Math.random() * 0.65,
		z: Math.random(),
		spin: (Math.random() > 0.5 ? 1 : -1) * (0.4 + Math.random() * 0.9),
		hueIndex: index % 4,
	};
}

/**
 * Full-viewport futuristic hyperspace warp backdrop rendered behind the Create
 * New Agent modal: dual cybernetic horizon grids, counter-rotating holographic
 * wormhole rings, volumetric aurora plasma, and a 3D starfield that surges when
 * typing a prompt.
 */
export const FuturisticWarpBackdrop = memo(function FuturisticWarpBackdrop({
	accentColor,
	boostSignal = 0,
	contained = false,
}: FuturisticWarpBackdropProps) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const boostEnergyRef = useRef(0);
	const prevBoostSignalRef = useRef(boostSignal);

	// Typing into the prompt box briefly charges the warp drive.
	useEffect(() => {
		if (boostSignal !== prevBoostSignalRef.current) {
			prevBoostSignalRef.current = boostSignal;
			boostEnergyRef.current = Math.min(2.6, boostEnergyRef.current + 0.65);
		}
	}, [boostSignal]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const ctx = canvas.getContext('2d');
		if (!ctx) return;

		const accentRgb = hexToRgb(accentColor);
		const palette: [number, number, number][] = [
			[0, 240, 255], // electric cyan
			[192, 64, 255], // hyper violet
			[255, 56, 168], // neon magenta
			accentRgb, // theme accent
		];

		const stars: StarParticle[] = Array.from({ length: STAR_COUNT }, () => createStar(true));
		const sparks: EnergySpark[] = Array.from({ length: SPARK_COUNT }, (_, i) => createSpark(i));

		let width = 0;
		let height = 0;
		let dpr = 1;

		const resize = () => {
			const rect = contained ? containerRef.current?.getBoundingClientRect() : null;
			width = rect && rect.width > 0 ? rect.width : window.innerWidth || 1280;
			height = rect && rect.height > 0 ? rect.height : window.innerHeight || 800;
			dpr = Math.min(window.devicePixelRatio || 1, 2);
			canvas.width = Math.max(1, Math.floor(width * dpr));
			canvas.height = Math.max(1, Math.floor(height * dpr));
			canvas.style.width = `${width}px`;
			canvas.style.height = `${height}px`;
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		};

		resize();
		window.addEventListener('resize', resize);
		const resizeObserver =
			contained && typeof ResizeObserver !== 'undefined' && containerRef.current
				? new ResizeObserver(() => resize())
				: null;
		if (resizeObserver && containerRef.current) {
			resizeObserver.observe(containerRef.current);
		}

		const reducedMotion =
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches;

		let rafId = 0;
		let lastTs = performance.now();
		let elapsed = 0;

		const drawPerspectivePlane = (
			cx: number,
			cy: number,
			direction: 1 | -1,
			phase: number,
			boost: number
		) => {
			const horizonY = cy;
			const maxSpanY = direction === 1 ? height - horizonY : horizonY;
			if (maxSpanY <= 10) return;

			const primaryRgb = direction === 1 ? palette[0] : palette[1];
			const secondaryRgb = direction === 1 ? palette[2] : palette[0];

			ctx.save();
			ctx.beginPath();
			if (direction === 1) {
				ctx.rect(0, horizonY, width, height - horizonY);
			} else {
				ctx.rect(0, 0, width, horizonY);
			}
			ctx.clip();

			// Perspective radial rays streaming from the vanishing point.
			for (let i = -GRID_RADIAL_RAYS; i <= GRID_RADIAL_RAYS; i++) {
				const norm = i / GRID_RADIAL_RAYS;
				const spreadX = cx + norm * width * 1.45;
				const edgeY = direction === 1 ? height + 40 : -40;
				const grad = ctx.createLinearGradient(cx, horizonY, spreadX, edgeY);
				const edgeAlpha = (0.14 + boost * 0.05) * (1 - Math.abs(norm) * 0.45);
				grad.addColorStop(0, rgba(secondaryRgb, 0));
				grad.addColorStop(0.28, rgba(primaryRgb, edgeAlpha * 0.55));
				grad.addColorStop(1, rgba(primaryRgb, edgeAlpha));

				ctx.strokeStyle = grad;
				ctx.lineWidth = i % 3 === 0 ? 1.25 : 0.75;
				ctx.beginPath();
				ctx.moveTo(cx, horizonY);
				ctx.lineTo(spreadX, edgeY);
				ctx.stroke();
			}

			// Horizontal warp depth slices accelerating toward the viewer.
			for (let i = 0; i < GRID_DEPTH_LINES; i++) {
				const raw = (i + phase) / GRID_DEPTH_LINES;
				const t = Math.pow(raw, 2.35);
				const y = horizonY + direction * t * maxSpanY;
				const alpha = Math.min(0.45, (0.04 + t * 0.32) * (1 + boost * 0.25));
				ctx.strokeStyle = rgba(i % 2 === 0 ? primaryRgb : secondaryRgb, alpha);
				ctx.lineWidth = 0.7 + t * 1.3;
				ctx.beginPath();
				ctx.moveTo(0, y);
				ctx.lineTo(width, y);
				ctx.stroke();
			}

			ctx.restore();
		};

		const drawFrame = (dt: number) => {
			elapsed += dt;
			boostEnergyRef.current = Math.max(0, boostEnergyRef.current - dt * 1.75);
			const boost = boostEnergyRef.current;
			const warpFactor = 1 + boost * 1.15;

			const cx = width * 0.5;
			const cy = height * 0.5;
			const diag = Math.hypot(width, height);

			// 1. Deep futuristic void base.
			ctx.globalCompositeOperation = 'source-over';
			ctx.fillStyle = 'rgba(4, 5, 16, 0.90)';
			ctx.fillRect(0, 0, width, height);

			// 2. Orbiting volumetric aurora nebulae.
			ctx.globalCompositeOperation = 'lighter';
			const auroraNodes = [
				{
					x: cx + Math.cos(elapsed * 0.42) * width * 0.26,
					y: cy + Math.sin(elapsed * 0.35) * height * 0.22,
					r: diag * 0.38,
					rgb: palette[0],
					alpha: 0.14 + boost * 0.03,
				},
				{
					x: cx + Math.cos(elapsed * 0.31 + 2.1) * width * 0.3,
					y: cy + Math.sin(elapsed * 0.48 + 1.2) * height * 0.24,
					r: diag * 0.42,
					rgb: palette[1],
					alpha: 0.14 + boost * 0.03,
				},
				{
					x: cx + Math.sin(elapsed * 0.53) * width * 0.16,
					y: cy + Math.cos(elapsed * 0.39) * height * 0.16,
					r: diag * 0.32,
					rgb: palette[3],
					alpha: 0.1 + boost * 0.04,
				},
			];

			for (const node of auroraNodes) {
				const grad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, node.r);
				grad.addColorStop(0, rgba(node.rgb, node.alpha));
				grad.addColorStop(0.45, rgba(node.rgb, node.alpha * 0.38));
				grad.addColorStop(1, rgba(node.rgb, 0));
				ctx.fillStyle = grad;
				ctx.fillRect(0, 0, width, height);
			}

			// 3. Dual cybernetic perspective horizon grids (floor + ceiling).
			const gridPhase = (elapsed * 1.15 * warpFactor) % 1;
			drawPerspectivePlane(cx, cy, 1, gridPhase, boost);
			drawPerspectivePlane(cx, cy, -1, gridPhase, boost);

			// Glowing horizon seam.
			const seamGrad = ctx.createLinearGradient(0, cy, width, cy);
			seamGrad.addColorStop(0, rgba(palette[1], 0));
			seamGrad.addColorStop(0.25, rgba(palette[0], 0.34 + boost * 0.08));
			seamGrad.addColorStop(0.5, rgba(palette[3], 0.42 + boost * 0.1));
			seamGrad.addColorStop(0.75, rgba(palette[2], 0.34 + boost * 0.08));
			seamGrad.addColorStop(1, rgba(palette[1], 0));
			ctx.strokeStyle = seamGrad;
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.moveTo(0, cy);
			ctx.lineTo(width, cy);
			ctx.stroke();

			// 4. Expanding holographic wormhole rings with counter-rotating HUD arcs.
			const ringBaseSpeed = 0.32 * warpFactor;
			for (let i = 0; i < PORTAL_RING_COUNT; i++) {
				const cycle = (i / PORTAL_RING_COUNT + elapsed * ringBaseSpeed) % 1;
				const perspective = Math.pow(cycle, 2.15);
				const rx = (0.06 + perspective * 0.72) * diag;
				const ry = rx * (0.58 + 0.14 * Math.sin(elapsed * 0.7 + i));
				const fade = Math.sin(cycle * Math.PI);
				const ringAlpha = fade * (0.32 + boost * 0.08);
				const color = palette[i % palette.length];
				const spin = elapsed * (i % 2 === 0 ? 0.55 : -0.45) + i * 0.8;

				ctx.save();
				ctx.translate(cx, cy);
				ctx.rotate(Math.sin(elapsed * 0.25 + i * 0.4) * 0.08);

				// Main segmented neon ellipse.
				ctx.strokeStyle = rgba(color, ringAlpha);
				ctx.lineWidth = 1 + perspective * 2.4;
				ctx.setLineDash([14 + perspective * 46, 10 + perspective * 22]);
				ctx.lineDashOffset = -spin * 80;
				ctx.beginPath();
				ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
				ctx.stroke();

				// Bright accent arc sweep on alternate rings.
				if (i % 2 === 0) {
					ctx.setLineDash([]);
					ctx.strokeStyle = rgba(palette[(i + 1) % palette.length], ringAlpha * 1.15);
					ctx.lineWidth = 1.4 + perspective * 2.8;
					ctx.beginPath();
					ctx.ellipse(0, 0, rx, ry, 0, spin, spin + Math.PI * 0.42);
					ctx.stroke();
				}
				ctx.restore();
			}

			// 5. Spiraling quantum data sparks around the wormhole perimeter.
			for (const spark of sparks) {
				spark.z -= dt * 0.42 * warpFactor;
				spark.angle += dt * spark.spin;
				if (spark.z <= 0.05) {
					spark.z = 1;
					spark.radius = 0.22 + Math.random() * 0.65;
				}
				const inv = 1 / spark.z;
				const px = cx + Math.cos(spark.angle) * spark.radius * inv * (width * 0.22);
				const py = cy + Math.sin(spark.angle) * spark.radius * inv * (height * 0.22);
				if (px < -40 || px > width + 40 || py < -40 || py > height + 40) continue;

				const sparkAlpha = Math.min(0.9, (1 - spark.z) * 0.85);
				const r = 1.2 + (1 - spark.z) * 2.8;
				ctx.fillStyle = rgba(palette[spark.hueIndex], sparkAlpha);
				ctx.beginPath();
				ctx.arc(px, py, r, 0, Math.PI * 2);
				ctx.fill();
			}

			// 6. High-velocity 3D hyperspace starfield with warp streaks.
			const focal = Math.min(width, height) * 0.72;
			for (let i = 0; i < stars.length; i++) {
				const s = stars[i];
				s.prevZ = s.z;
				s.z -= dt * s.speed * 0.82 * warpFactor;

				if (s.z <= 0.04) {
					stars[i] = createStar(false);
					continue;
				}

				const sx = cx + (s.x / s.z) * focal;
				const sy = cy + (s.y / s.z) * focal;
				const px = cx + (s.x / Math.min(1.6, s.prevZ + 0.05 * warpFactor)) * focal;
				const py = cy + (s.y / Math.min(1.6, s.prevZ + 0.05 * warpFactor)) * focal;

				if (sx < -80 || sx > width + 80 || sy < -80 || sy > height + 80) {
					stars[i] = createStar(false);
					continue;
				}

				const proximity = Math.max(0, Math.min(1, 1 - s.z / 1.55));
				const alpha = Math.min(0.95, 0.2 + proximity * 0.8);
				const rgb =
					s.hueIndex === 0 ? ([235, 250, 255] as [number, number, number]) : palette[s.hueIndex];

				ctx.strokeStyle = rgba(rgb, alpha);
				ctx.lineWidth = s.size * (0.45 + proximity * 1.25);
				ctx.lineCap = 'round';
				ctx.beginPath();
				ctx.moveTo(px, py);
				ctx.lineTo(sx, sy);
				ctx.stroke();
			}

			// 7. Subtle sci-fi corner HUD brackets so the outer frame feels like a cockpit visor.
			ctx.globalCompositeOperation = 'source-over';
			const pad = 22;
			const arm = 26;
			ctx.strokeStyle = rgba(palette[0], 0.34);
			ctx.lineWidth = 1.25;
			ctx.beginPath();
			// Top-left
			ctx.moveTo(pad, pad + arm);
			ctx.lineTo(pad, pad);
			ctx.lineTo(pad + arm, pad);
			// Top-right
			ctx.moveTo(width - pad - arm, pad);
			ctx.lineTo(width - pad, pad);
			ctx.lineTo(width - pad, pad + arm);
			// Bottom-left
			ctx.moveTo(pad, height - pad - arm);
			ctx.lineTo(pad, height - pad);
			ctx.lineTo(pad + arm, height - pad);
			// Bottom-right
			ctx.moveTo(width - pad - arm, height - pad);
			ctx.lineTo(width - pad, height - pad);
			ctx.lineTo(width - pad, height - pad - arm);
			ctx.stroke();

			// Soft radial vignette to keep center modal focus crisp.
			const vignette = ctx.createRadialGradient(cx, cy, diag * 0.16, cx, cy, diag * 0.62);
			vignette.addColorStop(0, 'rgba(4, 5, 16, 0)');
			vignette.addColorStop(1, 'rgba(2, 3, 10, 0.42)');
			ctx.fillStyle = vignette;
			ctx.fillRect(0, 0, width, height);
		};

		// Render one rich frame immediately (also serves prefers-reduced-motion users).
		drawFrame(0.016);

		if (!reducedMotion) {
			const tick = (now: number) => {
				const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
				lastTs = now;
				drawFrame(dt);
				rafId = window.requestAnimationFrame(tick);
			};
			rafId = window.requestAnimationFrame(tick);
		}

		return () => {
			if (rafId) window.cancelAnimationFrame(rafId);
			window.removeEventListener('resize', resize);
			resizeObserver?.disconnect();
		};
	}, [accentColor, contained]);

	return (
		<div
			ref={containerRef}
			className={`${contained ? 'absolute' : 'fixed'} inset-0 pointer-events-none overflow-hidden`}
			aria-hidden="true"
			data-testid="futuristic-warp-backdrop"
		>
			<canvas ref={canvasRef} className="block w-full h-full" />
		</div>
	);
});
