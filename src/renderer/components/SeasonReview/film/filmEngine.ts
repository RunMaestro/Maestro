/**
 * The Season in Review stage: camera, light, the Maestro rig, particles, type
 * and the finishing pass, drawn on a 2D canvas.
 *
 * `createFilmEngine()` owns the drawing state for one film. The canvas factory
 * is injected and nothing here reads a clock or the DOM, so the same engine
 * serves the live player, an offline render, and the readability test.
 *
 * Coordinates: scenes draw in a 1080 x 1920 frame whatever the canvas size
 * (`scale` maps one to the other), centred on the frame inside `layer()`/`ui()`.
 */
import type { SeasonStaff } from '../../../../shared/seasonReviewPlan';
import {
	TAU,
	clamp,
	hash,
	inCubic,
	inOut,
	inOutExpo,
	lerp,
	outBack,
	outCubic,
	outExpo,
	sat,
	spring,
} from './filmMath';
import { BEAT, anticipation, kick, loudness, shakeX, shakeY } from './filmMusic';

export const FILM_WIDTH = 1080;
export const FILM_HEIGHT = 1920;
const W = FILM_WIDTH;
const H = FILM_HEIGHT;
/** Frame rate the grain and film wear step at, and the offline render's rate. */
export const FILM_FPS = 30;

export type FilmCanvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx = CanvasRenderingContext2D;
export type FilmImage = CanvasImageSource & { width: number; height: number };
export type FilmImages = Record<string, FilmImage>;

export const GOLD = '#E9B44C';
const PAPER = '#F6EBD0';
export const LAVENDER = '#BD93F9';
export const PINK = '#FF79C6';
export const DIM = '#D8C6E6';
export const CREAM = '#FFE7A8';

/** The film's own display face, registered by `filmAssets.ts`. */
export const FILM_DISPLAY_FAMILY = 'Maestro Billing';
export const DISPLAY = `"${FILM_DISPLAY_FAMILY}", Georgia, serif`;
export const SANS = 'Inter, "Helvetica Neue", Arial, sans-serif';
export const MONO = '"JetBrains Mono", Menlo, monospace';
export const SERIF = 'Georgia, "Times New Roman", serif';

/** The conductor's joints, in the artwork's own px. */
const RIG = {
	shoulder: [300, 262],
	elbow: [370, 304],
	tip: [553, 74],
	w: 554,
	h: 900,
	cx: 277,
} as const;

export type Point = [number, number];
export interface Camera {
	x: number;
	y: number;
	z: number;
	r: number;
}
export interface ArmPose {
	shoulder: number;
	elbow: number;
}
type Fill = string | 'GOLD' | 'GRAD';

export interface TextStyle {
	font: string;
	fill?: Fill;
	align?: 'left' | 'center' | 'right';
	/** Letter spacing, px. */
	spacing?: number;
	alpha?: number;
	scale?: number;
	/** Shrink to fit this width. */
	max?: number;
	shadow?: number;
	glow?: string;
	glowBlur?: number;
}
export interface KineticStyle extends TextStyle {
	stagger?: number;
	frequency?: number;
	damping?: number;
	/** When it leaves, on the line's own clock. */
	out?: number;
}
export interface FigureStyle extends TextStyle {
	/** Count-up time, seconds. */
	duration?: number;
	decimals?: number;
	/** False while something else (a camera whip) keeps it from being read. */
	readable?: boolean;
}
interface SpriteStyle {
	h?: number;
	rot?: number;
	sx?: number;
	sy?: number;
	skew?: number;
	flip?: boolean;
	alpha?: number;
}
interface NoteStreamStyle {
	seed: number;
	from: number;
	to: number;
	every?: number;
	life?: number;
	size?: number;
	rate?: number;
	dir?: number;
	spread?: number;
}
interface NoteBurstStyle {
	speed: number;
	size?: number;
	gravity?: number;
	life?: number;
}

export interface FilmEngineOptions {
	canvas: FilmCanvas;
	images: FilmImages;
	makeCanvas: (width: number, height: number) => FilmCanvas;
	/** Canvas px per film px. */
	scale: number;
	/** 0-1: how bright full-frame flashes get. Lower for reduced motion. */
	flashGain?: number;
	/** Camera shake and roll, 0-1. */
	motionGain?: number;
}

/** When each figure was on screen and settled: `[first, last]` film seconds. */
export type ReadableSpans = Map<string, [number, number]>;

const fontSize = (font: string): number => parseFloat(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? '16');
const formatWhole = (n: number): string => Math.round(n).toLocaleString('en-US');

export type FilmEngine = ReturnType<typeof createFilmEngine>;

export function createFilmEngine(options: FilmEngineOptions) {
	const { canvas, images, makeCanvas, scale } = options;
	const flashGain = options.flashGain ?? 1;
	const motionGain = options.motionGain ?? 1;
	canvas.width = Math.round(W * scale);
	canvas.height = Math.round(H * scale);
	const context = (target: FilmCanvas, settings?: CanvasRenderingContext2DSettings): Ctx => {
		const found = target.getContext('2d', settings) as Ctx | null;
		if (!found) throw new Error('Season in Review could not get a 2D canvas');
		return found;
	};
	const ctx = context(canvas, { alpha: false });

	let readable: ReadableSpans | null = null;
	let filmTime = 0;

	function image(name: string): FilmImage {
		const found = images[name];
		if (!found) throw new Error(`Season in Review is missing the "${name}" artwork`);
		return found;
	}

	/** Frame-space transform: film px, origin top left. */
	const frameSpace = () => ctx.setTransform(scale, 0, 0, scale, 0, 0);

	/** Clear whatever state a scene left behind. */
	function reset(): void {
		frameSpace();
		ctx.globalAlpha = 1;
		ctx.globalCompositeOperation = 'source-over';
		ctx.filter = 'none';
		shadow('transparent', 0);
		ctx.letterSpacing = '0px';
	}

	/** Shadows ignore the canvas transform, so they are scaled by hand. */
	function shadow(color: string, blur: number, offsetY = 0): void {
		ctx.shadowColor = color;
		ctx.shadowBlur = blur * scale;
		ctx.shadowOffsetY = offsetY * scale;
	}

	// ---------- one-time art ----------

	// The rig's silhouette pieces line up pixel for pixel with the full-colour
	// conductor, so they double as masks for a colour rig.
	const rig: Record<string, FilmImage> = {};
	for (const part of ['body', 'upper', 'fore']) {
		const piece = makeCanvas(RIG.w, RIG.h);
		const x = context(piece);
		x.drawImage(image(`maestro-${part}`), 0, 0);
		x.globalCompositeOperation = 'source-in';
		x.drawImage(image('conductor-up'), 0, 0);
		rig[part] = piece;
	}

	const grain = makeCanvas(256, 256);
	{
		const x = context(grain);
		const pixels = x.createImageData(256, 256);
		for (let i = 0; i < pixels.data.length; i += 4) {
			const v = 128 + (hash(i * 0.731) - 0.5) * 255;
			pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = v;
			pixels.data[i + 3] = 255;
		}
		x.putImageData(pixels, 0, 0);
	}
	const grainPattern = ctx.createPattern(grain, 'repeat');
	const bloom = makeCanvas(W / 4, H / 4);

	/** Average colour along a painting's top or bottom edge. */
	const edges = new Map<string, [number, number, number]>();
	function edgeColor(name: string, side: 'top' | 'bottom'): [number, number, number] {
		const key = `${name}:${side}`;
		const known = edges.get(key);
		if (known) return known;
		const art = image(name);
		const x = context(makeCanvas(32, 2), { willReadFrequently: true });
		x.drawImage(art, 0, side === 'top' ? 0 : art.height - 10, art.width, 10, 0, 0, 32, 2);
		const { data } = x.getImageData(0, 0, 32, 2);
		const sum = [0, 0, 0];
		for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
		const color = sum.map((v) => Math.round(v / (data.length / 4))) as [number, number, number];
		edges.set(key, color);
		return color;
	}

	// ---------- camera and layers ----------

	/**
	 * Draw a plane of the set. Depth 1 is the backdrop; nearer planes pan and zoom
	 * more, which is where the parallax comes from.
	 */
	function layer(cam: Camera, depth: number, draw: () => void): void {
		ctx.save();
		ctx.translate(W / 2, H / 2);
		if (cam.r) ctx.rotate(cam.r * motionGain);
		const z = Math.max(0.05, 1 + (cam.z - 1) * depth);
		ctx.scale(z, z);
		ctx.translate(-cam.x * depth, -cam.y * depth);
		draw();
		ctx.restore();
	}
	/** A plane that ignores the camera: type and overlays. */
	function ui(draw: () => void): void {
		ctx.save();
		ctx.translate(W / 2, H / 2);
		draw();
		ctx.restore();
	}
	function fillFrame(color: string): void {
		ctx.fillStyle = color;
		ctx.fillRect(0, 0, W, H);
	}
	function paint(name: string, h: number, x = 0, y = 0): void {
		const art = image(name);
		const w = (art.width * h) / art.height;
		ctx.drawImage(art, x - w / 2, y - h / 2, w, h);
	}
	/** Carry a painting's edge colour past the edge, darkening as it goes. */
	function extend(
		name: string,
		h: number,
		y: number,
		side: 'top' | 'bottom',
		length: number,
		dark = 0.75
	): void {
		const [r, g, b] = edgeColor(name, side);
		const dir = side === 'top' ? -1 : 1;
		const y0 = y + (dir * h) / 2;
		const shade = (v: number) => Math.round(v * (1 - dark));
		const fade = ctx.createLinearGradient(0, y0, 0, y0 + dir * length);
		fade.addColorStop(0, `rgb(${r},${g},${b})`);
		fade.addColorStop(1, `rgb(${shade(r)},${shade(g)},${shade(b)})`);
		ctx.fillStyle = fade;
		ctx.fillRect(-W * 2, Math.min(y0, y0 + dir * length) - 1, W * 4, length + 2);
		const seam = ctx.createLinearGradient(0, y0 - dir * 150, 0, y0);
		seam.addColorStop(0, `rgba(${r},${g},${b},0)`);
		seam.addColorStop(1, `rgb(${r},${g},${b})`);
		ctx.fillStyle = seam;
		ctx.fillRect(-W * 2, Math.min(y0, y0 - dir * 150), W * 4, 150);
	}
	/** A cutout standing on `(x, footY)`. */
	function sprite(name: string, x: number, footY: number, o: SpriteStyle = {}): void {
		const art = image(name);
		const h = o.h ?? art.height;
		const w = (art.width * h) / art.height;
		ctx.save();
		ctx.translate(x, footY);
		ctx.globalAlpha *= o.alpha ?? 1;
		if (o.rot) ctx.rotate(o.rot);
		if (o.skew) ctx.transform(1, 0, o.skew, 1, 0, 0);
		ctx.scale((o.flip ? -1 : 1) * (o.sx ?? 1), o.sy ?? 1);
		ctx.drawImage(art, -w / 2, -h, w, h);
		ctx.restore();
	}
	/** Hang a piece of set from `(x, y)`. */
	function hang(name: string, w: number, x = 0, y = 0): void {
		const art = image(name);
		ctx.drawImage(art, x - w / 2, y, w, (art.height * w) / art.width);
	}

	// ---------- light ----------

	function dim(alpha: number, color = '6,3,14'): void {
		if (alpha <= 0) return;
		ctx.fillStyle = `rgba(${color},${clamp(alpha)})`;
		ctx.fillRect(-W * 3, -H * 3, W * 6, H * 6);
	}
	function flash(alpha: number, color = '255,236,196'): void {
		const a = clamp(alpha) * flashGain;
		if (a <= 0.004) return;
		ctx.save();
		frameSpace();
		ctx.globalCompositeOperation = 'lighter';
		fillFrame(`rgba(${color},${a})`);
		ctx.restore();
	}
	/** A soft dark band behind type. */
	function band(y0: number, y1: number, alpha: number, soft = 0.28): void {
		const g = ctx.createLinearGradient(0, y0, 0, y1);
		g.addColorStop(0, 'rgba(8,3,16,0)');
		g.addColorStop(soft, `rgba(8,3,16,${alpha})`);
		g.addColorStop(1 - soft, `rgba(8,3,16,${alpha})`);
		g.addColorStop(1, 'rgba(8,3,16,0)');
		ctx.fillStyle = g;
		ctx.fillRect(-W, y0, W * 2, y1 - y0);
	}
	/** A spotlight beam from one point to another. */
	function cone(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		w0: number,
		w1: number,
		alpha: number,
		color = '255,236,190'
	): void {
		ctx.save();
		ctx.globalCompositeOperation = 'lighter';
		const g = ctx.createLinearGradient(x0, y0, x1, y1);
		g.addColorStop(0, `rgba(${color},${alpha})`);
		g.addColorStop(1, `rgba(${color},${alpha * 0.12})`);
		const across = Math.atan2(y1 - y0, x1 - x0) + Math.PI / 2;
		const cx = Math.cos(across);
		const cy = Math.sin(across);
		ctx.fillStyle = g;
		ctx.beginPath();
		ctx.moveTo(x0 - cx * w0, y0 - cy * w0);
		ctx.lineTo(x0 + cx * w0, y0 + cy * w0);
		ctx.lineTo(x1 + cx * w1, y1 + cy * w1);
		ctx.lineTo(x1 - cx * w1, y1 - cy * w1);
		ctx.closePath();
		ctx.fill();
		ctx.restore();
	}
	/** A pool of light. */
	function pool(
		x: number,
		y: number,
		rx: number,
		ry: number,
		alpha: number,
		color = '255,226,170'
	): void {
		if (alpha <= 0 || rx <= 0) return;
		ctx.save();
		ctx.globalCompositeOperation = 'lighter';
		ctx.translate(x, y);
		ctx.scale(1, ry / rx);
		const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
		g.addColorStop(0, `rgba(${color},${clamp(alpha)})`);
		g.addColorStop(0.55, `rgba(${color},${clamp(alpha) * 0.35})`);
		g.addColorStop(1, `rgba(${color},0)`);
		ctx.fillStyle = g;
		ctx.beginPath();
		ctx.arc(0, 0, rx, 0, TAU);
		ctx.fill();
		ctx.restore();
	}
	/** Dust in the light. `box` is x, y, width, height. */
	function motes(
		t: number,
		n: number,
		seed: number,
		box: [number, number, number, number],
		alpha = 0.5
	): void {
		ctx.save();
		ctx.globalCompositeOperation = 'lighter';
		for (let i = 0; i < n; i++) {
			const k = seed * 100 + i;
			const life = 9 + hash(k) * 9;
			const phase = (t / life + hash(k + 1)) % 1;
			const x = box[0] + hash(k + 2) * box[2] + Math.sin(t * (0.3 + hash(k + 3) * 0.5) + k) * 26;
			const y = box[1] + box[3] * (1 - phase) + Math.sin(t * 0.7 + k) * 8;
			const twinkle = 0.5 + 0.5 * Math.sin(t * (1 + hash(k + 5) * 2) + k);
			const a = clamp(alpha * Math.sin(phase * Math.PI) * twinkle);
			ctx.fillStyle = `rgba(255,232,190,${a})`;
			ctx.beginPath();
			ctx.arc(x, y, 1.6 + hash(k + 4) * 3.2, 0, TAU);
			ctx.fill();
		}
		ctx.restore();
	}

	// ---------- the Maestro ----------

	/** How the arm beats time: a quick downbeat, a small rebound, a slow lift. */
	function beatArm(t: number, gain = 1): ArmPose {
		const u = (t / BEAT) % 1;
		const stroke =
			u < 0.36
				? inOut(u / 0.36)
				: u < 0.5
					? 1 - 0.4 * inOut((u - 0.36) / 0.14)
					: 0.6 * (1 - inOut((u - 0.5) / 0.5));
		const amount = (0.5 + 1.7 * loudness(t)) * gain;
		const lift = anticipation(t);
		const hit = kick(t, 9);
		return {
			shoulder: clamp(-3 + 6 * stroke * amount - 7 * lift + 12 * hit, -12, 15),
			elbow: clamp(-8 + 17 * stroke * amount - 24 * lift + 44 * hit, -42, 50),
		};
	}
	/** Solve both joints so the baton points at `(px, py)`, in the rig's own px. */
	function aimArm(px: number, py: number): ArmPose {
		const [sx, sy] = RIG.shoulder;
		const [ex, ey] = RIG.elbow;
		const [tx, ty] = RIG.tip;
		const deg = 180 / Math.PI;
		const wrap = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;
		const whole = wrap(Math.atan2(py - sy, px - sx) * deg - Math.atan2(ty - sy, tx - sx) * deg);
		let shoulder = clamp(whole * 0.2, -12, 15);
		let elbow = 0;
		for (let pass = 0; pass < 2; pass++) {
			const a = shoulder / deg;
			const x = sx + (ex - sx) * Math.cos(a) - (ey - sy) * Math.sin(a);
			const y = sy + (ex - sx) * Math.sin(a) + (ey - sy) * Math.cos(a);
			const want = wrap(
				Math.atan2(py - y, px - x) * deg - Math.atan2(ty - ey, tx - ex) * deg - shoulder
			);
			elbow = clamp(want, -42, 50);
			const short = want - elbow;
			if (Math.abs(short) < 0.01) break;
			shoulder = clamp(shoulder + short, -12, 15);
		}
		return { shoulder, elbow };
	}
	/** Draw him standing on `(x, footY)`. Returns the baton tip in the layer's px. */
	function maestro(
		x: number,
		footY: number,
		h: number,
		pose: ArmPose,
		o: {
			lean?: number;
			bob?: number;
			stretch?: number;
			silhouette?: boolean;
			glow?: string;
			glowBlur?: number;
		} = {}
	): Point {
		const s = h / RIG.h;
		const rad = Math.PI / 180;
		const lean = (o.lean ?? 0) * rad;
		const bob = o.bob ?? 0;
		const stretch = o.stretch ?? 1;
		const upper = pose.shoulder * rad;
		const fore = pose.elbow * rad;
		const [sx, sy] = RIG.shoulder;
		const [ex, ey] = RIG.elbow;
		const part = (name: string) => (o.silhouette ? image(`maestro-${name}`) : rig[name]);
		ctx.save();
		ctx.translate(x, footY - bob);
		ctx.rotate(lean);
		ctx.scale(s, s * stretch);
		ctx.translate(-RIG.cx, -RIG.h);
		if (o.glow) shadow(o.glow, o.glowBlur ?? 40);
		ctx.drawImage(part('body'), 0, 0);
		shadow('transparent', 0);
		ctx.translate(sx, sy);
		ctx.rotate(upper);
		ctx.translate(-sx, -sy);
		ctx.drawImage(part('upper'), 0, 0);
		ctx.translate(ex, ey);
		ctx.rotate(fore);
		ctx.translate(-ex, -ey);
		ctx.drawImage(part('fore'), 0, 0);
		ctx.restore();
		// Forward kinematics for the tip.
		const turn = (px: number, py: number, cx: number, cy: number, a: number): Point => [
			cx + (px - cx) * Math.cos(a) - (py - cy) * Math.sin(a),
			cy + (px - cx) * Math.sin(a) + (py - cy) * Math.cos(a),
		];
		let p = turn(RIG.tip[0], RIG.tip[1], ex, ey, fore);
		p = turn(p[0], p[1], sx, sy, upper);
		const lx = (p[0] - RIG.cx) * s;
		const ly = (p[1] - RIG.h) * s * stretch;
		return [
			x + lx * Math.cos(lean) - ly * Math.sin(lean),
			footY - bob + lx * Math.sin(lean) + ly * Math.cos(lean),
		];
	}
	function tipGlow(p: Point, energy: number, color = '255,121,198'): void {
		ctx.save();
		ctx.globalCompositeOperation = 'lighter';
		const r = 22 + 32 * energy;
		const g = ctx.createRadialGradient(p[0], p[1], 0, p[0], p[1], r);
		g.addColorStop(0, 'rgba(255,255,255,0.95)');
		g.addColorStop(0.28, `rgba(${color},0.55)`);
		g.addColorStop(1, `rgba(${color},0)`);
		ctx.fillStyle = g;
		ctx.fillRect(p[0] - r, p[1] - r, r * 2, r * 2);
		ctx.restore();
	}

	// ---------- notes and petals ----------

	const noteColor = (k: number): string => {
		const u = hash(k * 3.1);
		return u < 0.3 ? GOLD : u < 0.65 ? LAVENDER : PINK;
	};
	function note(x: number, y: number, s: number, color: string, kind: number, rot: number): void {
		ctx.save();
		ctx.translate(x, y);
		ctx.rotate(rot);
		ctx.fillStyle = color;
		ctx.strokeStyle = color;
		ctx.lineWidth = Math.max(2, s * 0.13);
		ctx.lineCap = 'round';
		ctx.beginPath();
		ctx.ellipse(0, 0, s * 0.42, s * 0.3, -0.4, 0, TAU);
		ctx.fill();
		ctx.beginPath();
		ctx.moveTo(s * 0.38, -s * 0.08);
		ctx.lineTo(s * 0.38, -s * 1.5);
		ctx.stroke();
		if (kind === 1) {
			ctx.beginPath();
			ctx.moveTo(s * 0.38, -s * 1.5);
			ctx.quadraticCurveTo(s * 0.95, -s * 1.1, s * 0.8, -s * 0.55);
			ctx.stroke();
		}
		if (kind === 2) {
			ctx.beginPath();
			ctx.ellipse(s * 1.1, s * 0.1, s * 0.42, s * 0.3, -0.4, 0, TAU);
			ctx.fill();
			ctx.beginPath();
			ctx.moveTo(s * 1.48, s * 0.02);
			ctx.lineTo(s * 1.48, -s * 1.4);
			ctx.stroke();
			ctx.lineWidth = s * 0.25;
			ctx.beginPath();
			ctx.moveTo(s * 0.38, -s * 1.45);
			ctx.lineTo(s * 1.48, -s * 1.35);
			ctx.stroke();
		}
		ctx.restore();
	}
	/** Notes rising from a moving source; `source(te)` is where it was at `te`. */
	function noteStream(t: number, source: (at: number) => Point, o: NoteStreamStyle): void {
		const every = o.every ?? 0.06;
		const life = o.life ?? 2.4;
		const size = o.size ?? 26;
		for (let k = Math.max(0, Math.floor((t - life) / every)); k * every <= t; k++) {
			const at = k * every;
			const age = t - at;
			const id = k + o.seed * 977;
			if (at < o.from || at > o.to) continue;
			if (hash(id) > (o.rate ?? 0.25) + 0.75 * loudness(at)) continue;
			const [x0, y0] = source(at);
			const drift = (o.dir ?? 0) + (hash(id + 1) - 0.5) * (o.spread ?? 1.2);
			const x = x0 + drift * 260 * age + 24 * Math.sin(age * 3.5 + id);
			const y = y0 - (150 + hash(id + 2) * 190) * age + 40 * age * age;
			ctx.save();
			ctx.globalAlpha *= sat(age, 0, 0.1) * (1 - inCubic(age / life)) * 0.95;
			note(
				x,
				y,
				(size + hash(id + 9) * size * 0.9) * (0.6 + 0.4 * outBack(sat(age, 0, 0.25))),
				noteColor(id),
				id % 3,
				Math.sin(age * 2.6 + id) * 0.35
			);
			ctx.restore();
		}
	}
	/** Notes thrown upward from a point at `t0`. */
	function noteBurst(
		t: number,
		t0: number,
		x0: number,
		y0: number,
		n: number,
		seed: number,
		o: NoteBurstStyle
	): void {
		const age = t - t0;
		const life = o.life ?? 1.7;
		if (age < 0 || age > life) return;
		for (let i = 0; i < n; i++) {
			const k = seed * 131 + i;
			const angle = -Math.PI + Math.PI * hash(k);
			const reach = o.speed * (0.45 + 0.75 * hash(k + 5)) * (1 - Math.exp(-age * 2.2)) * 0.6;
			const x = x0 + Math.cos(angle) * reach;
			const y = y0 + Math.sin(angle) * reach + (o.gravity ?? 420) * age * age;
			ctx.save();
			ctx.globalAlpha *= 1 - inCubic(age / life);
			note(
				x,
				y,
				(o.size ?? 30) * (0.6 + 0.8 * hash(k + 7)),
				noteColor(k),
				k % 3,
				age * 3.4 * (hash(k + 3) - 0.5)
			);
			ctx.restore();
		}
	}
	/** Petals and gold flecks for the ovation. */
	function petals(t: number, t0: number, n: number, seed: number): void {
		for (let i = 0; i < n; i++) {
			const k = seed * 211 + i;
			const age = t - t0 - hash(k) * 2.6;
			if (age < 0) continue;
			const x = (hash(k + 1) - 0.5) * W * 1.11 + 70 * Math.sin(age * 1.7 + k);
			const y = -H / 2 - 80 + (330 + 300 * hash(k + 2)) * age + 30 * Math.sin(age * 3 + k);
			if (y > H / 2 + 60) continue;
			const s = 13 + 17 * hash(k + 3);
			const fleck = hash(k + 4) < 0.4;
			ctx.save();
			ctx.translate(x, y);
			ctx.rotate(age * (1.5 + 3 * hash(k + 5)) + k);
			ctx.scale(1, 0.35 + 0.65 * Math.abs(Math.sin(age * 4 + k)));
			ctx.fillStyle = fleck ? GOLD : hash(k + 6) < 0.5 ? '#E0245E' : '#FF6FA3';
			ctx.globalAlpha *= 0.92;
			ctx.beginPath();
			if (fleck) ctx.rect(-s * 0.5, -s * 0.22, s, s * 0.44);
			else ctx.ellipse(0, 0, s, s * 0.62, 0, 0, TAU);
			ctx.fill();
			ctx.restore();
		}
	}

	// ---------- set dressing ----------

	function valance(y = -985, w = 1330): void {
		hang('valance', w, 0, y);
	}
	/** Two drapes: `open` 0 is closed across the stage, 1 is gathered at the sides. */
	function curtains(
		open: number,
		t: number,
		top: number,
		bottom: number,
		half: number,
		billow = 0
	): void {
		const drape = image('leg');
		for (const side of [-1, 1]) {
			const w = lerp(half + 150, half * 0.3, open);
			const swing =
				side * (0.012 * Math.sin(t * 1.3 + side) + 0.05 * billow * Math.sin(t * 9 + side * 2));
			ctx.save();
			ctx.translate(side * (half + 50), top);
			ctx.rotate(swing);
			ctx.transform(1, 0, side * -0.05 * billow, 1, 0, 0);
			// The drape is painted for the left side; the right one is its mirror.
			if (side > 0) ctx.scale(-1, 1);
			shadow('rgba(0,0,0,0.6)', 40);
			ctx.drawImage(drape, 0, 0, drape.width, drape.height * 0.955, 0, 0, w, bottom - top);
			ctx.restore();
		}
	}
	/** Two rows of heads and a row of seat backs, close to the lens. */
	function audience(t: number, y0: number, clap = 0): void {
		const perRow = 5;
		const span = 923;
		const row = (y: number, height: number, offset: number, seed: number) => {
			for (let j = 0; j < perRow; j++) {
				const k = seed * 10 + j;
				const phase = hash(k + 3) * TAU;
				const x = -span / 2 + (span * j) / (perRow - 1) + offset + (hash(k + 5) - 0.5) * 40;
				const bob = clap * (Math.abs(Math.sin(t * TAU * 2.1 + phase)) * 16 + 10 * kick(t, 9));
				sprite(`head-${1 + ((j * 3 + seed * 2) % 7)}`, x, y - bob, {
					h: height * (0.9 + hash(k + 7) * 0.14),
					rot:
						0.025 * Math.sin((t * TAU) / (5 + hash(k) * 5) + phase) +
						0.03 * clap * Math.sin(t * 13 + phase),
				});
			}
		};
		row(y0, 250, 70, 1);
		hang('seats', 1560, 0, y0 - 70);
		row(y0 + 215, 360, -50, 2);
	}
	/** Silhouettes walking up to a point in the distance. */
	function walkers(
		t: number,
		n: number,
		o: { duration: number; y0: number; y1: number; h0: number; h1: number }
	): void {
		Array.from({ length: n }, (_, i) => ({
			i,
			side: i % 2 ? -1 : 1,
			u: (t / o.duration + i / n + hash(i + 40) * 0.04) % 1,
		}))
			.sort((a, b) => b.u - a.u)
			.forEach(({ i, u, side }) => {
				const far = Math.pow(u, 0.8);
				const h = lerp(o.h0, o.h1, Math.pow(u, 0.7));
				const step = t * TAU * 1.7 + i * 1.7;
				sprite(
					`walker-${1 + (i % 22)}`,
					lerp(side * (300 + hash(i + 5) * 430), side * (14 + hash(i + 7) * 60), far),
					lerp(o.y0, o.y1, far) - Math.abs(Math.sin(step)) * h * 0.024,
					{
						h,
						flip: hash(i + 9) > 0.5,
						rot: 0.025 * Math.sin(step),
						alpha: sat(u, 0, 0.07) * (1 - sat(u, 0.9, 1)),
					}
				);
			});
	}

	// ---------- type ----------

	function fillStyle(fill: Fill, x0: number, x1: number, top: number, bottom: number) {
		if (fill === 'GOLD') {
			const g = ctx.createLinearGradient(0, top, 0, bottom);
			g.addColorStop(0, '#FFF2C4');
			g.addColorStop(0.45, '#F2C25A');
			g.addColorStop(1, '#B9782A');
			return g;
		}
		if (fill === 'GRAD') {
			const g = ctx.createLinearGradient(x0, 0, x1, 0);
			g.addColorStop(0, LAVENDER);
			g.addColorStop(1, PINK);
			return g;
		}
		return fill;
	}
	/** Draw one line of type. Returns its drawn width. */
	function text(s: string, x: number, y: number, o: TextStyle): number {
		ctx.save();
		ctx.globalAlpha *= clamp(o.alpha ?? 1);
		if (ctx.globalAlpha <= 0.003) {
			ctx.restore();
			return 0;
		}
		const spacing = o.spacing ?? 0;
		ctx.font = o.font;
		ctx.textBaseline = 'alphabetic';
		ctx.textAlign = 'left';
		ctx.letterSpacing = `${spacing}px`;
		const w = ctx.measureText(s).width - spacing;
		const size = fontSize(o.font);
		const k = (o.max && w > o.max ? o.max / w : 1) * (o.scale ?? 1);
		const align = o.align ?? 'center';
		const x0 = align === 'center' ? -w / 2 : align === 'left' ? 0 : -w;
		ctx.translate(x, y);
		ctx.scale(k, k);
		if (o.glow) shadow(o.glow, o.glowBlur ?? 34);
		else shadow('rgba(0,0,0,0.85)', o.shadow ?? 18, 3);
		ctx.fillStyle = fillStyle(o.fill ?? PAPER, x0, x0 + w, -size * 0.78, size * 0.06);
		ctx.fillText(s, x0, 0);
		ctx.restore();
		return w * k;
	}
	/** A line that arrives letter by letter, each on its own spring. */
	function kinetic(s: string, x: number, y: number, lt: number, o: KineticStyle): void {
		if (lt <= 0) return;
		const out = o.out ?? Infinity;
		const gone = out === Infinity ? 0 : sat(lt, out, out + 0.3);
		if (gone >= 1) return;
		ctx.save();
		ctx.font = o.font;
		ctx.letterSpacing = '0px';
		ctx.textBaseline = 'alphabetic';
		ctx.textAlign = 'left';
		const size = fontSize(o.font);
		const full = ctx.measureText(s).width;
		const k = o.max && full > o.max ? o.max / full : 1;
		ctx.translate(x, y);
		ctx.scale(k, k);
		shadow('rgba(0,0,0,0.85)', 18, 3);
		const x0 = o.align === 'left' ? 0 : -full / 2;
		ctx.fillStyle = fillStyle(o.fill ?? PAPER, x0, x0 + full, -size * 0.78, size * 0.06);
		let cx = x0;
		[...s].forEach((ch, j) => {
			const cw = ctx.measureText(ch).width;
			const t = lt - j * (o.stagger ?? 0.028);
			if (t > 0 && ch !== ' ') {
				const e = spring(t, o.frequency ?? 3, o.damping ?? 0.52);
				const mid = cx + cw / 2;
				const squash = 1 + (1 - e) * 0.25;
				ctx.save();
				ctx.globalAlpha *= sat(t, 0, 0.09) * (1 - gone);
				ctx.translate(mid, (1 - e) * size * 0.85 - inCubic(gone) * size * 0.5);
				ctx.rotate((1 - e) * (j % 2 ? 0.16 : -0.16));
				ctx.scale(1 / squash, squash);
				ctx.translate(-mid, 0);
				ctx.fillText(ch, cx, 0);
				ctx.restore();
			}
			cx += cw;
		});
		ctx.restore();
	}
	/** A word that lands hard: big, then down to size with a little shake. */
	function slam(s: string, x: number, y: number, lt: number, o: TextStyle): void {
		if (lt <= 0) return;
		const jolt = Math.exp(-lt * 9) * 14 * motionGain;
		text(s, x + Math.sin(lt * 90) * jolt, y + Math.cos(lt * 70) * jolt, {
			...o,
			scale: (o.scale ?? 1) * (2.6 - 1.6 * outExpo(lt / 0.32)),
			alpha: sat(lt, 0, 0.07),
		});
	}
	/** Small caps with a hairline either side. */
	function label(
		s: string,
		x: number,
		y: number,
		lt: number,
		o: { size?: number; out?: number } = {}
	): void {
		if (lt <= 0) return;
		const alpha =
			outCubic(lt / 0.35) * (o.out === undefined ? 1 : 1 - sat(lt, o.out, o.out + 0.25));
		if (alpha <= 0) return;
		const size = o.size ?? 30;
		const e = outExpo(lt / 0.6);
		const w = text(s, x, y, {
			font: `700 ${size}px ${MONO}`,
			fill: GOLD,
			spacing: lerp(size * 0.9, size * 0.42, e),
			alpha,
			shadow: 14,
			max: 860,
		});
		const gap = w / 2 + 26;
		const length = Math.min(90, W / 2 - 24 - gap) * e;
		if (length <= 0) return;
		ctx.save();
		ctx.globalAlpha *= alpha * 0.9;
		ctx.strokeStyle = GOLD;
		ctx.lineWidth = 2.5;
		ctx.beginPath();
		for (const side of [-1, 1]) {
			ctx.moveTo(x + side * gap, y - size * 0.34);
			ctx.lineTo(x + side * (gap + length), y - size * 0.34);
		}
		ctx.stroke();
		ctx.restore();
	}
	function roundRect(x: number, y: number, w: number, h: number, r: number): void {
		ctx.beginPath();
		ctx.roundRect(x, y, w, h, r);
	}

	// ---------- readability ----------

	/** Note that `key` is fully drawn and done moving at the current film time. */
	function mark(key: string, settled: boolean): void {
		if (!settled || !readable) return;
		const span = readable.get(key);
		if (!span) readable.set(key, [filmTime, filmTime]);
		else {
			span[0] = Math.min(span[0], filmTime);
			span[1] = Math.max(span[1], filmTime);
		}
	}
	/** A figure that pops in, counts up, then holds. Ready text only pops in. */
	function figure(
		key: string,
		value: number | string,
		x: number,
		y: number,
		t: number,
		o: FigureStyle
	): void {
		if (t <= 0) return;
		const duration = o.duration ?? 0.6;
		const alpha = (o.alpha ?? 1) * sat(t, 0, 0.08);
		const shown = typeof value === 'number' ? value * outExpo(t / duration) : value;
		const s =
			typeof shown === 'string'
				? shown
				: o.decimals
					? shown.toFixed(o.decimals)
					: formatWhole(shown);
		text(s, x, y, {
			...o,
			fill: o.fill ?? 'GOLD',
			alpha,
			scale: (o.scale ?? 1) * (1.6 - 0.6 * outExpo(t / 0.3)),
		});
		mark(key, t >= duration && alpha >= 0.95 && (o.readable ?? true));
	}
	/** A line that fades in at `from` and out at `to`, on the scene's clock. */
	function line(
		key: string | null,
		s: string,
		x: number,
		y: number,
		lt: number,
		from: number,
		to: number,
		o: TextStyle
	): void {
		const alpha = sat(lt, from, from + 0.3) * (1 - sat(lt, to, to + 0.25));
		if (alpha <= 0) return;
		text(s, x, y, { ...o, alpha });
		if (key) mark(key, alpha >= 0.95);
	}

	/**
	 * Values as notes on a staff, projected on a screen of `w` px at `(x, y)`.
	 * `playhead` runs 0 to 1. Returns its x, for whoever is pointing at it.
	 */
	function staffScreen(
		screen: { x: number; y: number; w: number },
		staff: SeasonStaff,
		playhead: number,
		lt: number,
		t: number,
		on: number,
		flicker: number
	): number {
		const SW = 931;
		const SH = 523;
		const k = screen.w / SW;
		const headX = 70 + playhead * (SW - 140);
		const highest = Math.max(1, ...staff.values.map((v) => v ?? 0));
		const slots = staff.values.length;
		// Twelve notes sit 68 px apart; fewer spread over the same staff.
		const step = slots > 1 ? 748 / (slots - 1) : 0;
		ctx.save();
		ctx.translate(screen.x, screen.y);
		ctx.scale(k, k);
		roundRect(0, 0, SW, SH, 6);
		ctx.clip();
		const g = ctx.createRadialGradient(SW / 2, SH / 2, 60, SW / 2, SH / 2, 620);
		g.addColorStop(0, `rgba(74,48,120,${0.96 * on})`);
		g.addColorStop(1, `rgba(20,10,40,${0.98 * on})`);
		ctx.fillStyle = g;
		ctx.fillRect(0, 0, SW, SH);
		ctx.globalAlpha = clamp(on * flicker);
		const small = `700 28px ${MONO}`;
		text(staff.title, 44, 62, { font: small, fill: GOLD, spacing: 10, align: 'left', shadow: 0 });
		text(staff.year, SW - 44, 62, {
			font: small,
			fill: DIM,
			spacing: 6,
			align: 'right',
			shadow: 0,
		});
		const top = 205;
		const gap = 30;
		const drawn = outExpo((lt - 0.2) / 0.9);
		ctx.strokeStyle = 'rgba(233,180,76,0.5)';
		ctx.lineWidth = 2.5;
		for (let j = 0; j < 5; j++) {
			ctx.beginPath();
			ctx.moveTo(44, top + j * gap);
			ctx.lineTo(44 + (SW - 88) * drawn, top + j * gap);
			ctx.stroke();
		}
		staff.values.forEach((value, i) => {
			const x = 92 + i * step;
			const age = (headX - x) / 46;
			if (age <= 0) return;
			const appear = sat(age, 0, 0.3);
			const high = i === staff.high;
			const low = i === staff.low;
			text(staff.labels[i], x, SH - 108, {
				font: `700 26px ${MONO}`,
				fill: high ? PINK : '#9C8BC4',
				alpha: appear,
				shadow: 0,
			});
			if (value === null) return;
			const y = top + gap * 4.5 * (1 - value / highest);
			const size = spring(age * 0.35, 3.2, 0.45) * (high ? 1.35 : 1);
			const color = high ? '#FFFFFF' : low ? '#9C8BC4' : LAVENDER;
			ctx.save();
			ctx.globalAlpha *= appear;
			ctx.translate(x, y);
			ctx.scale(size, size);
			if (high) shadow(PINK, 30 + 30 * loudness(t));
			ctx.strokeStyle = color;
			ctx.lineWidth = 4;
			ctx.beginPath();
			ctx.moveTo(15, -2);
			ctx.lineTo(15, -82);
			ctx.stroke();
			ctx.fillStyle = color;
			ctx.beginPath();
			ctx.ellipse(0, 0, 19, 13, -0.4, 0, TAU);
			ctx.fill();
			ctx.restore();
			if (low) {
				// A fermata over the rest.
				ctx.save();
				ctx.globalAlpha *= sat(age, 0, 0.4);
				ctx.strokeStyle = GOLD;
				ctx.fillStyle = GOLD;
				ctx.lineWidth = 4;
				ctx.beginPath();
				ctx.arc(x + 4, y - 108, 22, Math.PI, 0);
				ctx.stroke();
				ctx.beginPath();
				ctx.arc(x + 4, y - 113, 5, 0, TAU);
				ctx.fill();
				ctx.restore();
			}
			if (high) {
				const late = x > 760;
				text('ff', x + (late ? 64 : -42), y - (late ? 6 : 64), {
					font: `italic bold 54px ${SERIF}`,
					fill: PINK,
					alpha: sat(age, 0.2, 0.6),
					glow: 'rgba(255,121,198,0.8)',
				});
			}
		});
		if (playhead > 0 && playhead < 1) {
			ctx.strokeStyle = 'rgba(255,121,198,0.85)';
			ctx.lineWidth = 3;
			ctx.beginPath();
			ctx.moveTo(headX, 100);
			ctx.lineTo(headX, SH - 150);
			ctx.stroke();
		}
		for (const caption of staff.captions) {
			const alpha =
				sat(lt, caption.from, caption.from + 0.3) * (1 - sat(lt, caption.to, caption.to + 0.25));
			text(caption.text, SW / 2, SH - 40, {
				font: `${caption.strong ? 700 : 400} 34px ${SANS}`,
				fill: caption.strong ? '#FFD9EC' : PAPER,
				alpha,
				shadow: 0,
				max: 860,
			});
			mark(caption.key, alpha >= 0.95 && on >= 0.95);
		}
		// Film wear.
		for (let i = 0; i < 3; i++) {
			const f = Math.floor(t * 24) + i * 7;
			if (hash(f) <= 0.55) continue;
			ctx.fillStyle = 'rgba(255,255,255,0.10)';
			ctx.fillRect(hash(f + 1) * SW, 0, 1.5, SH);
		}
		ctx.restore();
		return screen.x + headX * k;
	}

	/** Bloom, vignette and grain, over the finished frame. */
	function finish(t: number): void {
		reset();
		const b = context(bloom);
		// A quarter-size copy, crushed so only the highlights survive, blurred, added back.
		b.globalCompositeOperation = 'source-over';
		b.drawImage(canvas, 0, 0, W / 4, H / 4);
		b.globalCompositeOperation = 'multiply';
		b.drawImage(bloom, 0, 0);
		b.drawImage(bloom, 0, 0);
		ctx.globalCompositeOperation = 'screen';
		ctx.globalAlpha = 0.55;
		ctx.filter = `blur(${14 * scale}px)`;
		ctx.drawImage(bloom, 0, 0, W, H);
		ctx.filter = 'none';
		ctx.globalCompositeOperation = 'source-over';
		ctx.globalAlpha = 1;
		const v = ctx.createRadialGradient(W / 2, H * 0.48, H * 0.3, W / 2, H * 0.5, H * 0.74);
		v.addColorStop(0, 'rgba(0,0,0,0)');
		v.addColorStop(1, 'rgba(4,1,10,0.62)');
		fillFrameWith(v);
		if (grainPattern) {
			const f = Math.floor(t * FILM_FPS);
			const ox = Math.floor(hash(f) * 256);
			const oy = Math.floor(hash(f + 0.5) * 256);
			ctx.globalCompositeOperation = 'overlay';
			ctx.globalAlpha = 0.05;
			ctx.fillStyle = grainPattern;
			ctx.scale(2, 2);
			ctx.translate(-ox, -oy);
			ctx.fillRect(ox, oy, W / 2, H / 2);
		}
		reset();
	}
	function fillFrameWith(style: CanvasGradient): void {
		ctx.fillStyle = style;
		ctx.fillRect(0, 0, W, H);
	}

	return {
		canvas,
		ctx,
		aimArm,
		audience,
		band,
		beatArm,
		cone,
		context,
		curtains,
		dim,
		extend,
		figure,
		fillFrame,
		finish,
		flash,
		/** A glow around whatever is drawn next, until the state is restored. */
		glow: shadow,
		/** Camera shake on the music, scaled by `motionGain`. */
		shakeX: (t: number, amount: number) => shakeX(t, amount * motionGain),
		shakeY: (t: number, amount: number) => shakeY(t, amount * motionGain),
		hang,
		kinetic,
		label,
		layer,
		line,
		maestro,
		mark,
		motes,
		noteBurst,
		noteStream,
		paint,
		petals,
		pool,
		reset,
		roundRect,
		slam,
		sprite,
		staffScreen,
		text,
		tipGlow,
		ui,
		valance,
		walkers,
		/** Move the clock `mark()` reads. */
		setTime(t: number): void {
			filmTime = t;
		},
		/** Collect how long each figure stays readable; null stops. */
		collectReadable(into: ReadableSpans | null): void {
			readable = into;
		},
	};
}

/** Camera x for a whip pan across `count` stations, `spacing` apart, `step` seconds each. */
export function whipPan(lt: number, count: number, step: number, spacing: number): number {
	const HALF = 0.18;
	let x = 0;
	for (let i = 1; i < count; i++) {
		x += spacing * inOutExpo(sat(lt, i * step - HALF, i * step + HALF));
	}
	return x;
}
