import { memo, useEffect, useRef, type RefObject } from 'react';

export interface WandTipState {
	/** Viewport X coordinate (clientX space) of the wand tip. */
	x: number;
	/** Viewport Y coordinate (clientY space) of the wand tip. */
	y: number;
	/** Tip velocity in px/sec for intensity scaling. */
	vx: number;
	vy: number;
	/** Normalized horizontal sway (-1..1) used to subtly conduct the warp field. */
	sway: number;
	/** True while the wand is mounted and emitting. */
	active: boolean;
}

interface FuturisticWarpBackdropProps {
	/** Theme accent color (hex or CSS color) blended into the warp field. */
	accentColor: string;
	/** Monotonic counter incremented on prompt input to briefly surge warp speed. */
	boostSignal?: number;
	/** Render positioned inside its parent container (`absolute inset-0`) instead of `fixed inset-0`. */
	contained?: boolean;
	/** Optional live wand tip state for ribbon trails, stardust bursts, and warp conduction. */
	wandTipRef?: RefObject<WandTipState | null>;
	/** Enable mouse parallax, cursor plasma wake, and click shockwaves. Defaults to true. */
	interactiveMouse?: boolean;
	/** Visual intensity preset: full 'portal' for welcome, lively 'modal' for new prompts, subtle 'ambient' for chat. */
	variant?: 'portal' | 'modal' | 'ambient';
	/** When true in ambient mode (e.g., agent busy), subtly boosts warp speed and horizon glow. */
	activeEnergy?: boolean;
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

interface StardustParticle {
	x: number;
	y: number;
	vx: number;
	vy: number;
	life: number;
	maxLife: number;
	size: number;
	hueIndex: number;
}

interface ShockwaveRing {
	x: number;
	y: number;
	radius: number;
	maxRadius: number;
	life: number;
	hueIndex: number;
}

interface TrailPoint {
	x: number;
	y: number;
	age: number;
}

const STAR_COUNT = 320;
const MODAL_STAR_COUNT = 150;
const AMBIENT_STAR_COUNT = 72;
const SPARK_COUNT = 36;
const PORTAL_RING_COUNT = 10;
const GRID_DEPTH_LINES = 16;
const GRID_RADIAL_RAYS = 18;
const MAX_STARDUST = 220;
const MAX_TRAIL_POINTS = 26;
const AMBIENT_FRAME_INTERVAL_MS = 1000 / 24;
const MODAL_FRAME_INTERVAL_MS = 1000 / 30;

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
	return [168, 85, 247];
}

function rgba(rgb: [number, number, number], alpha: number): string {
	return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

function createStar(randomDepth: boolean): StarParticle {
	const angle = Math.random() * Math.PI * 2;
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
 * Full-viewport or contained futuristic hyperspace warp backdrop:
 * - Dual cybernetic horizon grids (floor + ceiling)
 * - Counter-rotating holographic wormhole rings
 * - Volumetric aurora plasma nebulae
 * - 320-star hyperspace field with warp boost
 * - Interactive mouse steering, plasma wake, and click shockwaves
 * - Live conductor wand ribbon trail and stardust bursts
 */
export const FuturisticWarpBackdrop = memo(function FuturisticWarpBackdrop({
	accentColor,
	boostSignal = 0,
	contained = false,
	wandTipRef,
	interactiveMouse = true,
	variant = 'portal',
	activeEnergy = false,
}: FuturisticWarpBackdropProps) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const boostEnergyRef = useRef(0);
	const prevBoostSignalRef = useRef(boostSignal);
	const activeEnergyRef = useRef(activeEnergy);
	activeEnergyRef.current = activeEnergy;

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
			[168, 85, 247], // hyper violet
			[236, 72, 153], // neon magenta
			accentRgb, // theme accent
		];

		const isAmbient = variant === 'ambient';
		const isModal = variant === 'modal';
		const isCalmPreset = isAmbient || isModal;
		const stars: StarParticle[] = Array.from(
			{ length: isAmbient ? AMBIENT_STAR_COUNT : isModal ? MODAL_STAR_COUNT : STAR_COUNT },
			() => createStar(true)
		);
		const sparks: EnergySpark[] = Array.from({ length: isCalmPreset ? 14 : SPARK_COUNT }, (_, i) =>
			createSpark(i)
		);
		const stardust: StardustParticle[] = [];
		const shockwaves: ShockwaveRing[] = [];
		const wandTrail: TrailPoint[] = [];
		let smoothActiveEnergy = activeEnergyRef.current ? 1 : 0;

		// Live mouse tracking (smoothed in the RAF loop, zero React re-renders).
		const mouse = {
			active: false,
			x: 0,
			y: 0,
			normX: 0,
			normY: 0,
			targetNormX: 0,
			targetNormY: 0,
			speed: 0,
		};

		let width = 0;
		let height = 0;
		let offsetLeft = 0;
		let offsetTop = 0;
		let dpr = 1;

		const resize = () => {
			const rect = containerRef.current?.getBoundingClientRect();
			width = rect && rect.width > 0 ? rect.width : window.innerWidth || 1280;
			height = rect && rect.height > 0 ? rect.height : window.innerHeight || 800;
			offsetLeft = rect ? rect.left : 0;
			offsetTop = rect ? rect.top : 0;
			// Ambient chat backdrop renders at 1x DPR (4x fewer pixels than Retina 2x)
			// for soft drifting stars/rings with negligible visual difference.
			const maxDpr = isAmbient ? 1 : isModal ? 1.5 : 2;
			dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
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

		const spawnStardust = (
			x: number,
			y: number,
			vxBase: number,
			vyBase: number,
			count: number,
			spread: number
		) => {
			for (let i = 0; i < count; i++) {
				if (stardust.length >= MAX_STARDUST) {
					stardust.shift();
				}
				const angle = Math.random() * Math.PI * 2;
				const mag = Math.random() * spread;
				stardust.push({
					x,
					y,
					vx: vxBase + Math.cos(angle) * mag,
					vy: vyBase + Math.sin(angle) * mag,
					life: 0,
					maxLife: 0.45 + Math.random() * 0.65,
					size: 1.2 + Math.random() * 2.6,
					hueIndex: Math.floor(Math.random() * 3),
				});
			}
		};

		const handleMouseMove = (e: MouseEvent) => {
			if (!interactiveMouse) return;
			// Reuse cached container bounds from resize/ResizeObserver to avoid forcing
			// synchronous layout reflows on every mousemove event.
			const localX = e.clientX - offsetLeft;
			const localY = e.clientY - offsetTop;
			const dx = mouse.active ? localX - mouse.x : 0;
			const dy = mouse.active ? localY - mouse.y : 0;
			const dist = Math.hypot(dx, dy);

			mouse.active = true;
			mouse.x = localX;
			mouse.y = localY;
			mouse.targetNormX = Math.max(-1, Math.min(1, (localX / Math.max(1, width)) * 2 - 1));
			mouse.targetNormY = Math.max(-1, Math.min(1, (localY / Math.max(1, height)) * 2 - 1));
			mouse.speed = Math.min(1600, dist * 24);

			if (dist > 4 && localX >= 0 && localX <= width && localY >= 0 && localY <= height) {
				if (isAmbient) {
					if (dist > 22) {
						spawnStardust(localX, localY, -dx * 0.6, -dy * 0.6, 1, 24);
					}
				} else if (isModal) {
					if (dist > 14) {
						spawnStardust(localX, localY, -dx * 0.75, -dy * 0.75, 1, 30);
					}
				} else {
					const count = Math.min(4, Math.max(1, Math.floor(dist / 14)));
					spawnStardust(localX, localY, -dx * 1.4, -dy * 1.4, count, 48);
					boostEnergyRef.current = Math.min(
						2.2,
						boostEnergyRef.current + Math.min(0.18, dist * 0.002)
					);
				}
			}
		};

		const handleMouseLeave = () => {
			mouse.active = false;
			mouse.targetNormX = 0;
			mouse.targetNormY = 0;
			mouse.speed = 0;
		};

		const handleMouseDown = (e: MouseEvent) => {
			if (!interactiveMouse || isCalmPreset) return;
			const rect = containerRef.current?.getBoundingClientRect();
			const localX = e.clientX - (rect ? rect.left : offsetLeft);
			const localY = e.clientY - (rect ? rect.top : offsetTop);
			if (localX < 0 || localX > width || localY < 0 || localY > height) return;

			shockwaves.push({
				x: localX,
				y: localY,
				radius: 8,
				maxRadius: Math.min(width, height) * 0.42,
				life: 0,
				hueIndex: Math.floor(Math.random() * 3),
			});
			spawnStardust(localX, localY, 0, 0, 14, 150);
			boostEnergyRef.current = Math.min(2.6, boostEnergyRef.current + 0.75);
		};

		if (interactiveMouse) {
			window.addEventListener('mousemove', handleMouseMove, { passive: true });
			document.addEventListener('mouseleave', handleMouseLeave);
			window.addEventListener('mousedown', handleMouseDown, { passive: true });
		}

		const reducedMotion =
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches;

		let rafId = 0;
		let lastTs = performance.now();
		let elapsed = 0;
		let wandEmitCarry = 0;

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
			boostEnergyRef.current = Math.max(0, boostEnergyRef.current - dt * 1.65);
			const energyTarget = activeEnergyRef.current ? 1 : 0;
			smoothActiveEnergy += (energyTarget - smoothActiveEnergy) * Math.min(1, dt * 2.5);

			// Smoothly ease mouse parallax so steering feels weighty and futuristic.
			const ease = Math.min(1, dt * 6);
			mouse.normX += (mouse.targetNormX - mouse.normX) * ease;
			mouse.normY += (mouse.targetNormY - mouse.normY) * ease;
			mouse.speed = Math.max(0, mouse.speed - dt * 1200);

			if (isCalmPreset) {
				const diag = Math.hypot(width, height);
				const cx = width * 0.5 + mouse.normX * width * (isModal ? 0.08 : 0.06);
				const cy =
					height * (isModal ? 0.52 : 0.54) + mouse.normY * height * (isModal ? 0.06 : 0.05);
				const speedScale = isModal
					? 0.62 + smoothActiveEnergy * 0.55
					: 0.34 + smoothActiveEnergy * 0.48;
				const glowScale = 1 + smoothActiveEnergy * (isModal ? 0.4 : 0.45);

				// Clear transparently so the active Maestro theme background + static CSS
				// ambient nebulae shine through with zero per-frame full-canvas gradient fill.
				ctx.globalCompositeOperation = 'source-over';
				ctx.clearRect(0, 0, width, height);

				// Volumetric auroras & cursor halo are kept on the modal preset (which only
				// mounts briefly), while ambient chat uses static GPU CSS gradients on the
				// container to save ~1B blended pixels/sec.
				ctx.globalCompositeOperation = 'lighter';
				if (isModal) {
					const modalAuroras = [
						{
							x: width * 0.14 + Math.cos(elapsed * 0.28) * width * 0.09 + mouse.normX * 32,
							y: height * 0.12 + Math.sin(elapsed * 0.24) * height * 0.07 + mouse.normY * 22,
							r: diag * 0.45,
							rgb: palette[1],
							alpha: 0.115 * glowScale,
						},
						{
							x: width * 0.86 + Math.sin(elapsed * 0.24) * width * 0.08 - mouse.normX * 28,
							y: height * 0.22 + Math.cos(elapsed * 0.28) * height * 0.07,
							r: diag * 0.4,
							rgb: palette[0],
							alpha: 0.09 * glowScale,
						},
						{
							x: cx + Math.sin(elapsed * 0.3) * width * 0.12,
							y: height * 0.9,
							r: diag * 0.44,
							rgb: palette[2],
							alpha: 0.085 * glowScale,
						},
					];
					for (const node of modalAuroras) {
						const grad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, node.r);
						grad.addColorStop(0, rgba(node.rgb, node.alpha));
						grad.addColorStop(0.5, rgba(node.rgb, node.alpha * 0.38));
						grad.addColorStop(1, rgba(node.rgb, 0));
						ctx.fillStyle = grad;
						const minX = Math.max(0, node.x - node.r);
						const minY = Math.max(0, node.y - node.r);
						const maxX = Math.min(width, node.x + node.r);
						const maxY = Math.min(height, node.y + node.r);
						ctx.fillRect(minX, minY, maxX - minX, maxY - minY);
					}

					if (interactiveMouse && mouse.active) {
						const haloR = Math.min(width, height) * 0.24;
						const aura = ctx.createRadialGradient(mouse.x, mouse.y, 0, mouse.x, mouse.y, haloR);
						aura.addColorStop(0, rgba(palette[1], 0.09));
						aura.addColorStop(0.5, rgba(palette[0], 0.04));
						aura.addColorStop(1, rgba(palette[0], 0));
						ctx.fillStyle = aura;
						ctx.fillRect(mouse.x - haloR, mouse.y - haloR, haloR * 2, haloR * 2);
					}
				}

				// Lower horizon perspective floor (single shared vertical gradient + batched paths).
				const floorHorizonY =
					height * (isModal ? 0.68 : 0.72) + mouse.normY * height * (isModal ? 0.04 : 0.03);
				const floorSpan = height - floorHorizonY;
				if (floorSpan > 20) {
					const gridPhase = (elapsed * (isModal ? 0.62 : 0.42) * speedScale) % 1;
					const ambientRays = isModal ? 12 : 9;
					const edgeA = (isModal ? 0.068 : 0.042) + smoothActiveEnergy * (isModal ? 0.036 : 0.028);
					const rayGrad = ctx.createLinearGradient(0, floorHorizonY, 0, height);
					rayGrad.addColorStop(0, rgba(palette[1], 0));
					rayGrad.addColorStop(0.4, rgba(palette[0], edgeA * 0.55));
					rayGrad.addColorStop(1, rgba(palette[0], edgeA));
					ctx.strokeStyle = rayGrad;
					ctx.lineWidth = isModal ? 0.85 : 0.75;
					ctx.beginPath();
					for (let i = -ambientRays; i <= ambientRays; i++) {
						const norm = i / ambientRays;
						const spreadX = cx + norm * width * 1.4;
						ctx.moveTo(cx, floorHorizonY);
						ctx.lineTo(spreadX, height);
					}
					ctx.stroke();

					const depthCount = isModal ? 10 : 7;
					const depthAlpha = (isModal ? 0.072 : 0.046) * glowScale;
					ctx.lineWidth = isModal ? 0.9 : 0.8;
					for (let parity = 0; parity < 2; parity++) {
						ctx.strokeStyle = rgba(parity === 0 ? palette[0] : palette[1], depthAlpha);
						ctx.beginPath();
						for (let i = parity; i < depthCount; i += 2) {
							const raw = (i + gridPhase) / depthCount;
							const t = Math.pow(raw, 2.2);
							const y = floorHorizonY + t * floorSpan;
							ctx.moveTo(0, y);
							ctx.lineTo(width, y);
						}
						ctx.stroke();
					}
				}

				// Harmonic orbital rings behind the center (2 whisper rings in chat, 3 flowing rings in modal).
				const ringCount = isModal ? 3 : 2;
				for (let i = 0; i < ringCount; i++) {
					const cycle =
						(i / ringCount +
							elapsed *
								(isModal ? 0.13 : 0.08) *
								(1 + smoothActiveEnergy * (isModal ? 0.75 : 0.9))) %
						1;
					const p = Math.pow(cycle, isModal ? 1.75 : 1.8);
					const rx = ((isModal ? 0.12 : 0.14) + p * (isModal ? 0.58 : 0.55)) * diag;
					const ry = rx * (isModal ? 0.54 : 0.52);
					const fade = Math.sin(cycle * Math.PI);
					const ringA =
						fade * ((isModal ? 0.105 : 0.065) + smoothActiveEnergy * (isModal ? 0.065 : 0.055));
					ctx.save();
					ctx.translate(cx, cy);
					ctx.rotate(
						mouse.normX * (isModal ? 0.1 : 0.08) +
							(i % 2 === 0 ? (isModal ? 0.07 : 0.06) : isModal ? -0.07 : -0.06)
					);
					ctx.strokeStyle = rgba(palette[i % 3], ringA);
					ctx.lineWidth = isModal ? 1.15 : 1;
					ctx.setLineDash(isModal ? [22, 24] : [18, 24]);
					ctx.lineDashOffset = -elapsed * (i % 2 === 0 ? (isModal ? 32 : 22) : isModal ? -26 : -18);
					ctx.beginPath();
					ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
					ctx.stroke();
					ctx.restore();
				}

				// 3D drifting starfield - batched by palette bucket in ambient mode (4 fills
				// instead of 72+ individual beginPath/fill calls per frame).
				const focal = Math.min(width, height) * 0.78;
				const drawTails = isModal || smoothActiveEnergy > 0.15;
				const tailDepth = isModal ? 0.022 + smoothActiveEnergy * 0.024 : 0.025;
				const starPalette: [number, number, number][] = [
					[226, 244, 255],
					palette[1],
					palette[2],
					palette[3],
				];

				if (isAmbient && !drawTails) {
					const buckets: Array<Array<{ x: number; y: number; r: number }>> = [[], [], [], []];
					for (let i = 0; i < stars.length; i++) {
						const s = stars[i];
						s.prevZ = s.z;
						s.z -= dt * s.speed * 0.42 * speedScale;
						if (s.z <= 0.06) {
							stars[i] = createStar(false);
							continue;
						}
						const sx = cx + (s.x / s.z) * focal;
						const sy = cy + (s.y / s.z) * focal;
						if (sx < -40 || sx > width + 40 || sy < -40 || sy > height + 40) {
							stars[i] = createStar(false);
							continue;
						}
						const proximity = Math.max(0, Math.min(1, 1 - s.z / 1.55));
						buckets[s.hueIndex].push({ x: sx, y: sy, r: 0.75 + proximity * s.size * 0.65 });
					}
					const ambientAlpha = 0.28 * (0.85 + smoothActiveEnergy * 0.35);
					for (let h = 0; h < 4; h++) {
						const list = buckets[h];
						if (list.length === 0) continue;
						ctx.fillStyle = rgba(starPalette[h], ambientAlpha);
						ctx.beginPath();
						for (let i = 0; i < list.length; i++) {
							const pt = list[i];
							ctx.moveTo(pt.x + pt.r, pt.y);
							ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
						}
						ctx.fill();
					}
				} else {
					for (let i = 0; i < stars.length; i++) {
						const s = stars[i];
						s.prevZ = s.z;
						s.z -= dt * s.speed * (isModal ? 0.56 : 0.42) * speedScale;
						if (s.z <= 0.06) {
							stars[i] = createStar(false);
							continue;
						}
						const sx = cx + (s.x / s.z) * focal;
						const sy = cy + (s.y / s.z) * focal;
						if (sx < -40 || sx > width + 40 || sy < -40 || sy > height + 40) {
							stars[i] = createStar(false);
							continue;
						}
						const proximity = Math.max(0, Math.min(1, 1 - s.z / 1.55));
						const alpha = isModal
							? (0.18 + proximity * 0.44) * (0.9 + smoothActiveEnergy * 0.32)
							: (0.12 + proximity * 0.34) * (0.85 + smoothActiveEnergy * 0.35);
						const rgb = starPalette[s.hueIndex];

						if (drawTails) {
							const px = cx + (s.x / Math.min(1.6, s.prevZ + tailDepth * speedScale)) * focal;
							const py = cy + (s.y / Math.min(1.6, s.prevZ + tailDepth * speedScale)) * focal;
							ctx.strokeStyle = rgba(
								rgb,
								alpha * (isModal ? 0.42 + smoothActiveEnergy * 0.3 : 0.65)
							);
							ctx.lineWidth = (isModal ? 0.75 : 0.7) + proximity * (isModal ? 0.95 : 0.9);
							ctx.beginPath();
							ctx.moveTo(px, py);
							ctx.lineTo(sx, sy);
							ctx.stroke();
						}

						ctx.fillStyle = rgba(rgb, alpha);
						ctx.beginPath();
						ctx.arc(
							sx,
							sy,
							(isModal ? 0.75 : 0.7) + proximity * s.size * (isModal ? 0.72 : 0.65),
							0,
							Math.PI * 2
						);
						ctx.fill();
					}
				}

				// Subtle cursor sweep stardust.
				for (let i = stardust.length - 1; i >= 0; i--) {
					const p = stardust[i];
					p.life += dt;
					if (p.life >= p.maxLife) {
						stardust.splice(i, 1);
						continue;
					}
					p.x += p.vx * dt;
					p.y += p.vy * dt;
					p.vx *= 0.94;
					p.vy *= 0.94;
					const ratio = 1 - p.life / p.maxLife;
					ctx.fillStyle = rgba(palette[p.hueIndex], ratio * (isModal ? 0.55 : 0.45));
					ctx.beginPath();
					ctx.arc(p.x, p.y, p.size * ratio * (isModal ? 0.85 : 0.8), 0, Math.PI * 2);
					ctx.fill();
				}

				return;
			}

			const wand = wandTipRef?.current;
			const wandActive = Boolean(wand?.active);
			const wandSway = wandActive && wand ? wand.sway : 0;
			const wandSpeed = wandActive && wand ? Math.hypot(wand.vx, wand.vy) : 0;

			const boost = boostEnergyRef.current + Math.min(0.75, wandSpeed / 700);
			const warpFactor = 1 + boost * 1.05;

			// Vanishing point steered by both the user's cursor and the waving wand.
			const cx = width * 0.5 + mouse.normX * width * 0.13 + wandSway * width * 0.045;
			const cy = height * 0.5 + mouse.normY * height * 0.11;
			const diag = Math.hypot(width, height);

			// 1. Deep cosmic void base.
			ctx.globalCompositeOperation = 'source-over';
			ctx.fillStyle = 'rgba(4, 5, 16, 0.90)';
			ctx.fillRect(0, 0, width, height);

			// 2. Orbiting volumetric aurora nebulae (reacting to wand & mouse).
			ctx.globalCompositeOperation = 'lighter';
			const auroraNodes = [
				{
					x: cx + Math.cos(elapsed * 0.42 + wandSway * 0.6) * width * 0.25,
					y: cy + Math.sin(elapsed * 0.35) * height * 0.2,
					r: diag * 0.38,
					rgb: palette[0],
					alpha: 0.15 + boost * 0.03,
				},
				{
					x: cx + Math.cos(elapsed * 0.31 + 2.1 - wandSway * 0.5) * width * 0.28,
					y: cy + Math.sin(elapsed * 0.48 + 1.2) * height * 0.22,
					r: diag * 0.44,
					rgb: palette[1],
					alpha: 0.17 + boost * 0.035,
				},
				{
					x: cx + Math.sin(elapsed * 0.53) * width * 0.16,
					y: cy + Math.cos(elapsed * 0.39) * height * 0.15,
					r: diag * 0.32,
					rgb: palette[2],
					alpha: 0.11 + boost * 0.035,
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

			// Soft reactive aura directly following the cursor.
			if (interactiveMouse && mouse.active) {
				const cursorAura = ctx.createRadialGradient(
					mouse.x,
					mouse.y,
					0,
					mouse.x,
					mouse.y,
					Math.min(width, height) * 0.24
				);
				cursorAura.addColorStop(0, rgba(palette[0], 0.14 + Math.min(0.14, mouse.speed / 5000)));
				cursorAura.addColorStop(0.5, rgba(palette[1], 0.07));
				cursorAura.addColorStop(1, rgba(palette[1], 0));
				ctx.fillStyle = cursorAura;
				ctx.fillRect(0, 0, width, height);
			}

			// 3. Dual cybernetic perspective horizon grids (floor + ceiling).
			const gridPhase = (elapsed * 1.15 * warpFactor) % 1;
			drawPerspectivePlane(cx, cy, 1, gridPhase, boost);
			drawPerspectivePlane(cx, cy, -1, gridPhase, boost);

			// Glowing horizon seam.
			const seamGrad = ctx.createLinearGradient(0, cy, width, cy);
			seamGrad.addColorStop(0, rgba(palette[1], 0));
			seamGrad.addColorStop(0.25, rgba(palette[0], 0.36 + boost * 0.08));
			seamGrad.addColorStop(0.5, rgba(palette[1], 0.45 + boost * 0.1));
			seamGrad.addColorStop(0.75, rgba(palette[2], 0.36 + boost * 0.08));
			seamGrad.addColorStop(1, rgba(palette[1], 0));
			ctx.strokeStyle = seamGrad;
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.moveTo(0, cy);
			ctx.lineTo(width, cy);
			ctx.stroke();

			// 4. Expanding holographic wormhole rings (tilted by mouse & wand sway).
			const ringBaseSpeed = 0.32 * warpFactor;
			for (let i = 0; i < PORTAL_RING_COUNT; i++) {
				const cycle = (i / PORTAL_RING_COUNT + elapsed * ringBaseSpeed) % 1;
				const perspective = Math.pow(cycle, 2.15);
				const rx = (0.06 + perspective * 0.72) * diag;
				const ry = rx * (0.58 + 0.14 * Math.sin(elapsed * 0.7 + i));
				const fade = Math.sin(cycle * Math.PI);
				const ringAlpha = fade * (0.33 + boost * 0.08);
				const color = palette[i % 3];
				const spin = elapsed * (i % 2 === 0 ? 0.55 : -0.45) + i * 0.8 + wandSway * 0.35;

				ctx.save();
				ctx.translate(cx, cy);
				ctx.rotate(
					Math.sin(elapsed * 0.25 + i * 0.4) * 0.08 + mouse.normX * 0.16 + wandSway * 0.12
				);

				ctx.strokeStyle = rgba(color, ringAlpha);
				ctx.lineWidth = 1 + perspective * 2.4;
				ctx.setLineDash([14 + perspective * 46, 10 + perspective * 22]);
				ctx.lineDashOffset = -spin * 80;
				ctx.beginPath();
				ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
				ctx.stroke();

				if (i % 2 === 0) {
					ctx.setLineDash([]);
					ctx.strokeStyle = rgba(palette[(i + 1) % 3], ringAlpha * 1.15);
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
				spark.angle += dt * (spark.spin + wandSway * 0.55);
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

			// 7. Live conductor wand tip ribbon trail, glow orb, and stardust emission.
			if (wandActive && wand) {
				const rect = containerRef.current?.getBoundingClientRect();
				const tipX = wand.x - (rect ? rect.left : offsetLeft);
				const tipY = wand.y - (rect ? rect.top : offsetTop);

				if (tipX >= -80 && tipX <= width + 80 && tipY >= -80 && tipY <= height + 80) {
					wandTrail.push({ x: tipX, y: tipY, age: 0 });
					if (wandTrail.length > MAX_TRAIL_POINTS) {
						wandTrail.shift();
					}

					// Emit stardust proportional to wand movement + ambient shimmer.
					wandEmitCarry += dt * (18 + Math.min(75, wandSpeed * 0.16));
					const toEmit = Math.floor(wandEmitCarry);
					if (toEmit > 0) {
						wandEmitCarry -= toEmit;
						spawnStardust(
							tipX,
							tipY,
							-wand.vx * 0.18 + (Math.random() - 0.5) * 30,
							-wand.vy * 0.18 - 18,
							Math.min(6, toEmit),
							68
						);
					}

					// Glowing wand-tip plasma halo.
					const tipHalo = ctx.createRadialGradient(tipX, tipY, 0, tipX, tipY, 54);
					tipHalo.addColorStop(0, 'rgba(255, 255, 255, 0.55)');
					tipHalo.addColorStop(0.28, rgba(palette[0], 0.42));
					tipHalo.addColorStop(0.62, rgba(palette[1], 0.22));
					tipHalo.addColorStop(1, rgba(palette[1], 0));
					ctx.fillStyle = tipHalo;
					ctx.beginPath();
					ctx.arc(tipX, tipY, 54, 0, Math.PI * 2);
					ctx.fill();
				}
			}

			// Draw fading holographic wand ribbon trail.
			for (let i = wandTrail.length - 1; i >= 0; i--) {
				wandTrail[i].age += dt;
				if (wandTrail[i].age > 0.55) {
					wandTrail.splice(i, 1);
				}
			}
			if (wandTrail.length >= 2) {
				ctx.lineCap = 'round';
				ctx.lineJoin = 'round';
				for (let i = 1; i < wandTrail.length; i++) {
					const a = wandTrail[i - 1];
					const b = wandTrail[i];
					const t = i / wandTrail.length;
					const fade = Math.max(0, 1 - b.age / 0.55) * t;
					const rgb = i % 2 === 0 ? palette[0] : palette[1];
					ctx.strokeStyle = rgba(rgb, fade * 0.78);
					ctx.lineWidth = 1.2 + t * 5.2;
					ctx.beginPath();
					ctx.moveTo(a.x, a.y);
					ctx.lineTo(b.x, b.y);
					ctx.stroke();
				}
			}

			// 8. Update & render stardust sparks (from both wand tip and mouse wake).
			for (let i = stardust.length - 1; i >= 0; i--) {
				const p = stardust[i];
				p.life += dt;
				if (p.life >= p.maxLife) {
					stardust.splice(i, 1);
					continue;
				}
				p.x += p.vx * dt;
				p.y += p.vy * dt;
				p.vx *= 0.96;
				p.vy *= 0.96;

				const progress = p.life / p.maxLife;
				const alpha = (1 - progress) * 0.92;
				const radius = p.size * (1 - progress * 0.55);
				const rgb = palette[p.hueIndex];

				ctx.fillStyle = rgba(rgb, alpha);
				ctx.beginPath();
				ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
				ctx.fill();

				// Subtle 4-point star glint on larger sparks.
				if (radius > 1.7) {
					ctx.strokeStyle = rgba([255, 255, 255], alpha * 0.65);
					ctx.lineWidth = 0.8;
					const armLen = radius * 2.4;
					ctx.beginPath();
					ctx.moveTo(p.x - armLen, p.y);
					ctx.lineTo(p.x + armLen, p.y);
					ctx.moveTo(p.x, p.y - armLen);
					ctx.lineTo(p.x, p.y + armLen);
					ctx.stroke();
				}
			}

			// 9. Expanding click shockwaves.
			for (let i = shockwaves.length - 1; i >= 0; i--) {
				const w = shockwaves[i];
				w.life += dt;
				const t = w.life / 0.75;
				if (t >= 1) {
					shockwaves.splice(i, 1);
					continue;
				}
				const eased = 1 - Math.pow(1 - t, 3);
				w.radius = 8 + eased * w.maxRadius;
				const alpha = (1 - t) * 0.55;
				ctx.strokeStyle = rgba(palette[w.hueIndex], alpha);
				ctx.lineWidth = 2.5 * (1 - t) + 0.5;
				ctx.beginPath();
				ctx.arc(w.x, w.y, w.radius, 0, Math.PI * 2);
				ctx.stroke();
			}

			// 10. Subtle sci-fi corner HUD brackets.
			ctx.globalCompositeOperation = 'source-over';
			const pad = 22;
			const arm = 26;
			ctx.strokeStyle = rgba(palette[0], 0.34);
			ctx.lineWidth = 1.25;
			ctx.beginPath();
			ctx.moveTo(pad, pad + arm);
			ctx.lineTo(pad, pad);
			ctx.lineTo(pad + arm, pad);
			ctx.moveTo(width - pad - arm, pad);
			ctx.lineTo(width - pad, pad);
			ctx.lineTo(width - pad, pad + arm);
			ctx.moveTo(pad, height - pad - arm);
			ctx.lineTo(pad, height - pad);
			ctx.lineTo(pad + arm, height - pad);
			ctx.moveTo(width - pad - arm, height - pad);
			ctx.lineTo(width - pad, height - pad);
			ctx.lineTo(width - pad, height - pad - arm);
			ctx.stroke();

			// Soft radial vignette to keep foreground crisp.
			const vignette = ctx.createRadialGradient(cx, cy, diag * 0.16, cx, cy, diag * 0.64);
			vignette.addColorStop(0, 'rgba(4, 5, 16, 0)');
			vignette.addColorStop(1, 'rgba(2, 3, 10, 0.40)');
			ctx.fillStyle = vignette;
			ctx.fillRect(0, 0, width, height);
		};

		drawFrame(0.016);

		let handleVisibilityChange: (() => void) | null = null;
		let handleWindowBlur: (() => void) | null = null;
		let handleWindowFocus: (() => void) | null = null;
		let windowBlurred = false;
		const minFrameIntervalMs = isAmbient
			? AMBIENT_FRAME_INTERVAL_MS
			: isModal
				? MODAL_FRAME_INTERVAL_MS
				: 0;

		if (!reducedMotion) {
			const shouldPause = () => document.hidden || (isAmbient && windowBlurred);
			const stopLoop = () => {
				if (rafId) {
					window.cancelAnimationFrame(rafId);
					rafId = 0;
				}
			};
			const startLoop = () => {
				if (rafId || shouldPause()) return;
				lastTs = performance.now();
				rafId = window.requestAnimationFrame(tick);
			};
			const tick = (now: number) => {
				if (shouldPause()) {
					rafId = 0;
					return;
				}
				const deltaMs = now - lastTs;
				if (minFrameIntervalMs > 0 && deltaMs < minFrameIntervalMs) {
					rafId = window.requestAnimationFrame(tick);
					return;
				}
				const dt = Math.min(0.08, Math.max(0.001, deltaMs / 1000));
				lastTs = now;
				drawFrame(dt);
				rafId = window.requestAnimationFrame(tick);
			};
			handleVisibilityChange = () => {
				if (shouldPause()) stopLoop();
				else startLoop();
			};
			document.addEventListener('visibilitychange', handleVisibilityChange);
			if (isAmbient) {
				handleWindowBlur = () => {
					windowBlurred = true;
					stopLoop();
				};
				handleWindowFocus = () => {
					windowBlurred = false;
					startLoop();
				};
				window.addEventListener('blur', handleWindowBlur);
				window.addEventListener('focus', handleWindowFocus);
			}
			startLoop();
		}

		return () => {
			if (rafId) window.cancelAnimationFrame(rafId);
			if (handleVisibilityChange) {
				document.removeEventListener('visibilitychange', handleVisibilityChange);
			}
			if (handleWindowBlur) window.removeEventListener('blur', handleWindowBlur);
			if (handleWindowFocus) window.removeEventListener('focus', handleWindowFocus);
			window.removeEventListener('resize', resize);
			resizeObserver?.disconnect();
			if (interactiveMouse) {
				window.removeEventListener('mousemove', handleMouseMove);
				document.removeEventListener('mouseleave', handleMouseLeave);
				window.removeEventListener('mousedown', handleMouseDown);
			}
		};
	}, [accentColor, contained, interactiveMouse, variant, wandTipRef]);

	const ambientCssBackground =
		variant === 'ambient'
			? `radial-gradient(circle at 14% 12%, rgba(168, 85, 247, 0.085) 0%, rgba(168, 85, 247, 0.025) 32%, transparent 58%), radial-gradient(circle at 86% 22%, rgba(0, 240, 255, 0.065) 0%, rgba(0, 240, 255, 0.02) 30%, transparent 54%), radial-gradient(circle at 50% 92%, rgba(236, 72, 153, 0.06) 0%, rgba(236, 72, 153, 0.018) 32%, transparent 56%)`
			: undefined;

	return (
		<div
			ref={containerRef}
			className={`${contained ? 'absolute' : 'fixed'} inset-0 pointer-events-none overflow-hidden`}
			style={{
				contain: 'strict',
				backgroundImage: ambientCssBackground,
			}}
			aria-hidden="true"
			data-testid="futuristic-warp-backdrop"
		>
			<canvas ref={canvasRef} className="block w-full h-full" />
		</div>
	);
});
