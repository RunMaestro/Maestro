/**
 * The scenes of the Season in Review film, one per slot of the score.
 *
 * A scene is a function of its own clock (`lt`), the film's clock (`t`) and the
 * plan. What it says comes from `planSeasonReview()`; how it looks is here.
 * Every figure goes through `figure()` or a keyed `line()`, which is what lets
 * the readability test hold each of them to its three seconds.
 */
import {
	SEASON_CUES,
	SEASON_SLOTS,
	codaTime,
	type SeasonChair,
	type SeasonPlayer,
	type SeasonReviewPlan,
	type SeasonSlot,
} from '../../../../shared/seasonReviewPlan';
import {
	CREAM,
	DIM,
	DISPLAY,
	FILM_HEIGHT as H,
	FILM_WIDTH as W,
	GOLD,
	LAVENDER,
	MONO,
	PINK,
	SANS,
	SERIF,
	whipPan,
	type Camera,
	type FilmEngine,
	type Point,
} from './filmEngine';
import {
	TAU,
	hash,
	inCubic,
	inExpo,
	inOut,
	lerp,
	noise,
	outBack,
	outCubic,
	outExpo,
	outQuint,
	sat,
	spring,
	clamp,
} from './filmMath';
import { ACCENTS, BEAT, kick, loudness, sway } from './filmMusic';

interface SceneArgs {
	film: FilmEngine;
	plan: SeasonReviewPlan;
	/** Seconds since the scene began. */
	lt: number;
	/** Film seconds. */
	t: number;
	/** Film seconds the scene runs from and to, and its length. */
	from: number;
	to: number;
	dur: number;
}

/** A figure that stays until the scene ends. */
const HOLD = 99;
const STAGE_BLACK = '#0A0412';

const display = (px: number) => `900 ${px}px ${DISPLAY}`;
const mono = (px: number) => `700 ${px}px ${MONO}`;
const sans = (px: number) => `400 ${px}px ${SANS}`;
const italic = (px: number) => `italic ${px}px ${SERIF}`;

/** Per-user variation: the same number every time for one plan and `k`. */
const roll = (plan: SeasonReviewPlan, k: number) => hash(plan.seed * 0.618 + k * 7.31);

function burstOnAccents({ film, t, from, to }: SceneArgs, y: number, n: number, seed: number) {
	ACCENTS.forEach(([at], i) => {
		if (at >= from - 0.1 && at < to) {
			film.noteBurst(t, at, 0, y, n, seed + i, { speed: 1200, size: 37, gravity: 220 });
		}
	});
}

/** The hall seen from the podium, for the two big tuttis. */
function hallBackdrop(film: FilmEngine, cam: Camera) {
	film.fillFrame(STAGE_BLACK);
	film.layer(cam, 0.96, () => {
		film.paint('hall', 2050, 0, 170);
		film.extend('hall', 2050, 170, 'top', 300, 0.85);
	});
}

// ---------- 1. The plaza ----------

function overture({ film, plan, lt, t }: SceneArgs) {
	const { ctx } = film;
	const push = inExpo(sat(lt, 5.95, 7.12));
	const lit =
		lt < 0.14
			? 0
			: lt < 0.3
				? 0.09
				: lt < 0.46
					? 0.18
					: lt < 0.62
						? 0.27
						: 0.27 + 0.73 * outExpo((lt - 0.62) / 0.6);
	const second = lt > 3.31 ? Math.exp(-(lt - 3.31) * 5) : 0;
	const cam: Camera = {
		x: lerp(-30, 0, outCubic(lt / 6)) + film.shakeX(t, 10),
		y: lerp(70, 0, outCubic(lt / 6)) + push * 250,
		z: lerp(0.93, 1.05, lt / 7.1) + push * 3.2 + 0.035 * second,
		r: 0,
	};
	film.fillFrame('#0B0D2A');
	film.layer(cam, 1, () => {
		film.paint('exterior', 1260, 0, -40);
		film.extend('exterior', 1260, -40, 'top', 520, 0.72);
		film.extend('exterior', 1260, -40, 'bottom', 520, 0.8);
		film.pool(0, 12, 330, 120, 0.2 * lit * (0.7 + 0.3 * Math.sin(t * 9)), '255,214,140');
		film.pool(0, 250, 170 + 500 * push, 210 + 500 * push, 0.25 * lit + 0.9 * push, '255,220,160');
	});
	film.layer(cam, 0.6, () => {
		for (let i = 0; i < 70; i++) {
			const twinkle = 0.3 + 0.7 * Math.abs(Math.sin(t * (0.6 + hash(i) * 1.8) + i));
			ctx.fillStyle = `rgba(255,244,214,${twinkle * 0.85 * lit})`;
			ctx.beginPath();
			ctx.arc(
				(hash(i + 1) - 0.5) * 1500,
				-1250 + hash(i + 2) * 420,
				1.4 + hash(i + 3) * 2.6,
				0,
				TAU
			);
			ctx.fill();
		}
	});
	film.layer(cam, 1.12, () =>
		film.walkers(t + 20 + roll(plan, 1) * 10, 16, {
			duration: 15,
			y0: 930,
			y1: 345,
			h0: 400,
			h1: 96,
		})
	);
	film.ui(() => {
		film.dim(0.9 * (1 - lit), '3,4,20');
		for (const at of [0.14, 0.3, 0.46]) {
			if (lt >= at) film.flash(0.1 * Math.exp(-(lt - at) * 20), '180,190,255');
		}
		if (lt >= 0.62) film.flash(0.5 * Math.exp(-(lt - 0.62) * 5));
		film.flash(0.6 * second);
		ctx.globalAlpha = 1 - sat(lt, 5.75, 6.1);
		film.band(300, 900, 0.72 * sat(lt, 2.7, 3.3));
		film.label('MAESTRO PRESENTS', 0, -800, lt - 0.62, { size: 32 });
		film.kinetic(`The ${plan.year}`, 0, 505, lt - 2.83, {
			font: display(118),
			stagger: 0.05,
			frequency: 3.6,
		});
		film.slam('Season', 0, 690, lt - 3.31, { font: display(208), fill: 'GOLD', max: 940 });
		film.kinetic(`conducted by ${plan.billing.conductedBy}`, 0, 778, lt - 4.25, {
			font: sans(46),
			fill: DIM,
			stagger: 0.018,
			max: 940,
		});
		ctx.globalAlpha = 1;
		film.flash(push * push * 0.95);
	});
}

// ---------- 2. The lobby: who came in ----------

function arrivals({ film, plan, lt, t, dur }: SceneArgs) {
	const { ctx } = film;
	const push = inExpo(sat(lt, dur - 0.7, dur + 0.02));
	const pan = inOut(lt / (dur - 0.2));
	const out = dur - 0.85;
	const dir = roll(plan, 2) > 0.5 ? 1 : -1;
	const cam: Camera = {
		x: dir * lerp(-760, 760, pan),
		y: lerp(-40, 150, pan),
		z: lerp(1.45, 1, outExpo(lt / 0.8)) + push * 2.4,
		r: lerp(0.012, -0.008, pan),
	};
	film.fillFrame('#120718');
	film.layer(cam, 1, () => {
		film.paint('lobby', 1980);
		film.motes(t, 40, 2, [-1500, -900, 3000, 1700], 0.5);
	});
	film.layer(cam, 1.7, () => {
		for (let i = 0; i < 7; i++) {
			film.sprite(
				`walker-${2 + i * 3}`,
				dir * (-1900 + i * 560 + lt * (150 + 40 * hash(i))),
				1190 - Math.abs(Math.sin(t * TAU * 1.6 + i)) * 22,
				{ h: 860 + hash(i + 3) * 200, flip: i % 2 === 0, alpha: 0.96 }
			);
		}
	});
	film.ui(() => {
		film.dim(0.75 * push, '20,6,34');
		const alpha = 1 - sat(lt, out, out + 0.25);
		ctx.globalAlpha = alpha;
		film.band(250, 760, 0.72);
		film.label('THE DOORS OPEN', 0, 372, lt - 0.15, { size: 28 });
		// One line sits where two would centre.
		const y0 = plan.arrivals.length > 1 ? 520 : 590;
		plan.arrivals.forEach((figure, i) => {
			const start = 0.35 + i * 0.4;
			film.figure(figure.key, figure.value, -80, y0 + i * 148, lt - start, {
				font: mono(132),
				align: 'right',
				alpha,
				duration: 0.55,
				max: 480,
			});
			film.kinetic(figure.unit, -30, y0 - 8 + i * 148, lt - start - 0.1, {
				font: sans(54),
				align: 'left',
				stagger: 0.014,
				max: 500,
			});
		});
		ctx.globalAlpha = 1;
	});
}

// ---------- 3. The house: curtain up on the headline numbers ----------

function headline({ film, plan, lt, t }: SceneArgs) {
	const { ctx } = film;
	const since = t - SEASON_CUES.curtainUp;
	const up = since > 0;
	const open = up ? spring(since, 1.15, 0.72) : 0;
	const dark = up
		? lerp(0.66, 0.1, outExpo(since / 0.5))
		: lerp(0.1, 0.66, inOut(sat(lt, 0.1, 1.2)));
	const fermata = sat(t, 17.2, 17.5) * (1 - sat(t, 18.3, 18.41));
	const cam: Camera = {
		x: film.shakeX(t, 12) + 14 * Math.sin(t * 0.5),
		y: film.shakeY(t, 10) + lerp(40, 0, outCubic(lt / 3)),
		z: lerp(0.98, 1.1, lt / 6) + (up ? 0.05 * Math.exp(-since * 4) : 0),
		r: 0.004 * Math.sin(t * 0.4),
	};
	film.fillFrame(STAGE_BLACK);
	film.layer(cam, 0.94, () => {
		film.paint('hall', 1330, 0, -150);
		film.extend('hall', 1330, -150, 'bottom', 420, 0.85);
		film.dim(0.32 + 0.6 * (1 - sat(since, -0.05, 0.25)), '10,4,20');
	});
	film.layer(cam, 1, () => {
		if (since > -0.1) {
			film.cone(-60, -1000, 0, 240, 34, 330, 0.3 + 0.12 * loudness(t));
			film.pool(0, 452, 420, 76, 0.5);
			const { lean, bob } = sway(t);
			const beat = film.beatArm(t);
			const tip = film.maestro(
				0,
				452,
				650,
				{
					shoulder: lerp(beat.shoulder, -11 + 0.4 * Math.sin(t * 30), fermata),
					elbow: lerp(beat.elbow, -38 + 0.8 * Math.sin(t * 27), fermata),
				},
				{
					lean: lean * (1 - fermata),
					bob: bob * (1 - fermata) + 10 * fermata,
					glow: 'rgba(255,206,120,0.6)',
				}
			);
			film.tipGlow(tip, loudness(t));
			film.noteStream(t, () => tip, {
				seed: 3,
				from: SEASON_CUES.curtainUp + 0.2,
				to: 17.2,
				dir: 0.5,
				size: 24,
			});
			film.noteBurst(t, SEASON_CUES.curtainUp, 0, 0, 22, 1, { speed: 900 });
		}
		film.curtains(open, t, -700, 500, 520, up ? Math.exp(-since * 1.6) : 0.15);
		if (!up) {
			const sweep = inOut(sat(lt, 0.1, 1.4));
			film.pool(lerp(-380, 0, sweep), lerp(-320, -40, sweep), 300, 300, 0.2 * sat(lt, 0.1, 0.4));
		}
	});
	film.layer(cam, 1.05, () => {
		ctx.save();
		ctx.translate(0, -30 * open);
		film.valance();
		ctx.restore();
		const rising = inOut(sat(lt, 0, 1.5));
		if (rising < 1) {
			ctx.save();
			ctx.translate(0, -1000 - 760 * rising);
			ctx.rotate(0.03 * Math.sin(t * 1.6));
			film.hang('chandelier', 430);
			ctx.restore();
		}
		if (!up) return;
		const gone = sat(t, 18.2, 18.41);
		const alpha = 1 - gone;
		ctx.save();
		ctx.globalAlpha = alpha;
		ctx.translate(0, -80 * inCubic(gone));
		film.band(-700, -110, 0.74 * sat(since, 0, 0.3), 0.3);
		plan.headline.forEach((figure, i) => {
			const ft = since - (0.05 + i * 0.35);
			if (ft <= 0) return;
			const e = spring(ft, 2.6, 0.6);
			const y = -505 + i * 128;
			ctx.save();
			ctx.translate((1 - e) * 420, 0);
			film.figure(figure.key, figure.value, -36, y, ft, {
				font: mono(106),
				align: 'right',
				duration: 0.45,
				alpha: alpha * sat(e, 0.9, 0.99),
				max: 470,
			});
			ctx.restore();
			film.text(figure.unit, 6 + (1 - e) * 520, y - 8, {
				font: sans(48),
				align: 'left',
				alpha: sat(ft, 0.05, 0.2),
				max: 480,
			});
		});
		ctx.restore();
	});
	film.layer(cam, 1.55, () => film.audience(t, 760));
	film.ui(() => {
		film.dim(dark * 0.5);
		if (up) film.flash(0.75 * Math.exp(-since * 5));
		film.kinetic('Phones off.', 0, -150, lt - 0.1, {
			font: display(104),
			out: 1.4,
			frequency: 2.8,
		});
		film.kinetic('Agents on.', 0, -20, lt - 0.45, {
			font: display(104),
			fill: 'GOLD',
			out: 1.05,
			frequency: 2.8,
		});
	});
}

// ---------- 4. The ensemble: one chair per provider ----------

/** How each musician stands, and where the sound leaves the instrument. */
const CHAIR_ART: Record<SeasonChair, { art: string; h: number; x: number; source: Point }> = {
	violin: { art: 'musician-violin', h: 1250, x: 70, source: [-258, -883] },
	cello: { art: 'musician-cello', h: 1260, x: 40, source: [-260, -1118] },
	trumpet: { art: 'musician-trumpet', h: 1160, x: -20, source: [306, -696] },
	bass: { art: 'musician-bass', h: 1310, x: 20, source: [-331, -1202] },
};
/** Distance between chairs. */
const STATION = 1900;

function ensemble({ film, plan, lt, t, from, dur }: SceneArgs) {
	const { ctx } = film;
	const { cast } = plan;
	const step = dur / cast.length;
	const panX = whipPan(lt, cast.length, step, STATION);
	const cam: Camera = {
		x: panX + film.shakeX(t, 14),
		y: film.shakeY(t, 10),
		z: 1.02 + 0.04 * kick(t, 6) + 0.03 * Math.sin(lt * 0.9),
		r: 0,
	};
	const energy = loudness(t);
	const accent = kick(t, 9);
	const near = cast
		.map((player, i) => ({ player, i, x: i * STATION, at: i * step }))
		.filter((station) => Math.abs(panX - station.x) < STATION * 0.85);

	film.fillFrame(STAGE_BLACK);
	film.layer(cam, 0.9, () => {
		for (const { i, x } of near) {
			ctx.save();
			ctx.translate(x * 0.9, 0);
			ctx.beginPath();
			ctx.rect(-STATION * 0.45, -1500, STATION * 0.9, 3000);
			ctx.clip();
			ctx.save();
			ctx.scale(i % 2 ? -1 : 1, 1);
			film.paint('house', 2500, (roll(plan, 10 + i) - 0.5) * 900, -260);
			ctx.restore();
			film.dim(0.52, '14,5,26');
			ctx.restore();
		}
	});
	film.layer(cam, 1, () => {
		for (const { player, i, x, at } of near) {
			const chair = CHAIR_ART[player.chair];
			const st = lt - at + 0.2;
			const arrive = spring(st, 2.0, 0.62);
			const side = i % 2 ? -1 : 1;
			const phase = i * 1.3;
			const foot = 1030 - 12 * energy * Math.abs(Math.sin((Math.PI * t) / BEAT)) - 10 * accent;
			ctx.save();
			ctx.translate(x, 0);
			film.cone(-140, -1100, chair.x, 200, 40, 430, 0.26 + 0.14 * energy);
			film.pool(chair.x, 900, 560, 120, 0.4);
			film.sprite(chair.art, chair.x + (1 - arrive) * side * 500, foot, {
				h: chair.h,
				rot:
					((1 + 2.4 * energy) * Math.sin((TAU * t) / (BEAT * 2) + phase) * Math.PI) / 180 +
					(1 - arrive) * side * 0.12,
				skew: 0.016 * (0.3 + energy) * Math.sin((TAU * t) / BEAT + phase),
				sx: 1 + 0.025 * accent,
				sy: 1 - 0.025 * accent,
				alpha: sat(st, 0, 0.12),
			});
			film.noteStream(t, () => [chair.x + chair.source[0], 1030 + chair.source[1]], {
				seed: 10 + i,
				from: from + at,
				to: from + at + step - 0.2,
				rate: 0.4,
				dir: player.chair === 'trumpet' ? 0.7 : -0.5,
				size: 34,
				life: 2,
			});
			ctx.restore();
		}
	});
	film.layer(cam, 1.08, () => {
		for (const { player, x, at } of near) {
			ctx.save();
			ctx.translate(x * 1.08, 0);
			nameplate(film, player, lt - at + 0.05, Math.abs(panX - x) < 30);
			ctx.restore();
		}
	});
}

function nameplate(film: FilmEngine, player: SeasonPlayer, st: number, still: boolean) {
	const { ctx } = film;
	ctx.save();
	ctx.beginPath();
	ctx.rect(-STATION * 0.5, -1100, STATION, 1000);
	ctx.clip();
	film.band(-820, -220, 0.66);
	ctx.restore();
	film.label(player.role, 0, -660, st, { size: 30 });
	film.kinetic(player.name, 0, -520, st - 0.05, {
		font: display(124),
		max: 900,
		frequency: 3.6,
	});
	film.figure(`chair ${player.name}`, player.turns, -14, -410, st - 0.1, {
		font: mono(68),
		fill: 'GRAD',
		align: 'right',
		duration: 0.45,
		readable: still,
		shadow: 14,
	});
	film.text(player.turns === 1 ? 'turn' : 'turns', 14, -410, {
		font: mono(68),
		fill: 'GRAD',
		align: 'left',
		alpha: sat(st, 0.1, 0.25),
		shadow: 14,
	});
	const barWidth = 640;
	const alpha = sat(st, 0.15, 0.35);
	const filled = Math.max(0.012, player.share) * outExpo((st - 0.2) / 0.6);
	ctx.globalAlpha = alpha;
	ctx.fillStyle = 'rgba(255,255,255,0.16)';
	film.roundRect(-barWidth / 2, -366, barWidth, 14, 7);
	ctx.fill();
	if (filled > 0) {
		const g = ctx.createLinearGradient(-barWidth / 2, 0, barWidth / 2, 0);
		g.addColorStop(0, LAVENDER);
		g.addColorStop(1, PINK);
		ctx.fillStyle = g;
		film.roundRect(-barWidth / 2, -366, barWidth * filled, 14, 7);
		ctx.fill();
	}
	ctx.globalAlpha = 1;
	film.text(player.shareLabel, 0, -312, { font: sans(34), fill: DIM, alpha });
}

// ---------- 5. Fortissimo: the loudest day, then the loudest month ----------

function loud(args: SceneArgs) {
	const { film, plan, lt, t, from, to } = args;
	const { ctx } = film;
	const accent = kick(t, 8);
	const energy = loudness(t);
	const turnover = 4.6;
	const second = lt - 4.75;
	const cam: Camera = {
		x: 40 * Math.sin(lt * 0.5) + film.shakeX(t, 22),
		y: lerp(180, 60, outCubic(lt / 9)) + film.shakeY(t, 18),
		z: lerp(1.42, 1.02, outQuint(lt / 5)) + 0.05 * accent + 0.02 * Math.sin((TAU * t) / BEAT),
		r: 0.01 * Math.sin(lt * 0.7) + 0.008 * accent * noise(t * 9, 3),
	};
	hallBackdrop(film, cam);
	film.layer(cam, 1, () => {
		film.cone(-380, -1000, -160, 500, 30, 300, 0.1 + 0.1 * energy);
		film.cone(380, -1000, 160, 500, 30, 300, 0.1 + 0.1 * energy);
		film.motes(t, 50, 6, [-600, -700, 1200, 1500], 0.6);
	});
	film.layer(cam, 1.2, () => {
		burstOnAccents(args, 300, 26, 40);
		film.noteStream(t, () => [0, 0], {
			seed: 21,
			from,
			to: to - 0.3,
			rate: 0.5,
			size: 30,
			spread: 2.2,
		});
	});
	film.layer(cam, 1.32, () => {
		const { lean, bob } = sway(t);
		film.pool(0, 1040, 520, 110, 0.45);
		const tip = film.maestro(-10, 1130, 900, film.beatArm(t, 1.5), {
			lean: lean * 1.5,
			bob: bob * 1.4,
			glow: 'rgba(255,206,120,0.7)',
			glowBlur: 50,
		});
		film.tipGlow(tip, energy);
	});
	film.layer(cam, 1.1, () => {
		ctx.save();
		ctx.translate(0, -1060);
		ctx.rotate(0.05 * Math.sin(t * 2.1) + 0.07 * accent * Math.sin(t * 14));
		film.hang('chandelier', 250);
		ctx.restore();
		film.pool(0, -760, 380, 260, 0.3 + 0.2 * energy);
	});
	film.ui(() => {
		film.flash(0.6 * Math.exp(-lt * 7));
		film.flash(0.08 * accent);
		film.band(-700, 50, 0.84, 0.22);
		const beats = [
			{ figure: plan.loud.day, title: 'FORTISSIMO', bt: lt - 0.1, out: turnover },
			{ figure: plan.loud.second, title: secondTitle(plan), bt: second, out: HOLD },
		];
		for (const { figure, title, bt, out } of beats) {
			if (bt <= 0) continue;
			const alpha = 1 - sat(lt, out, out + 0.25);
			film.label(title, 0, -530, bt, { size: 28, out: out - 0.1 });
			film.kinetic(figure.label, 0, -390, bt - 0.05, {
				font: display(140),
				out: out - 0.3,
				frequency: 3.4,
				max: 900,
			});
			film.figure(figure.key, figure.value, 0, -190, bt - 0.15, {
				font: mono(220),
				duration: 0.7,
				alpha,
				max: 940,
			});
			film.line(null, figure.unit, 0, -110, bt, 0.5, out - 0.1, { font: sans(52), max: 940 });
			if (figure.note) {
				film.line(null, figure.note, 0, -50, bt, 0.85, out - 0.1, {
					font: sans(36),
					fill: DIM,
					max: 940,
				});
			}
		}
	});
}

const secondTitle = (plan: SeasonReviewPlan) =>
	plan.loud.second.key === 'loudest hour' ? 'YOUR LOUDEST HOUR' : 'YOUR LOUDEST MONTH';

// ---------- 6. Backstage: one personal detail ----------

function solo({ film, plan, lt, t, dur }: SceneArgs) {
	const pan = inOut(lt / dur);
	const accent = kick(t, 8);
	const dir = roll(plan, 3) > 0.5 ? 1 : -1;
	const cam: Camera = {
		x: dir * lerp(-360, 430, pan) + film.shakeX(t, 14),
		y: lerp(-250, -120, pan) + film.shakeY(t, 10),
		z: lerp(1.16, 1.0, outCubic(lt / 3)) + 0.04 * accent,
		r: dir * lerp(-0.012, 0.01, pan),
	};
	const { solo: detail } = plan;
	film.fillFrame(STAGE_BLACK);
	film.layer(cam, 1, () => {
		film.paint('sketch', 1990);
		film.extend('sketch', 1990, 0, 'top', 300, 0.6);
		film.pool(60, 300, 700, 300, 0.12 + 0.1 * loudness(t));
		film.motes(t, 30, 8, [-900, -700, 1800, 1400], 0.5);
	});
	film.ui(() => {
		film.flash(0.7 * Math.exp(-lt * 6));
		film.flash(0.12 * accent);
		film.band(220, 880, 0.8);
		film.label(detail.label, 0, 330, lt - 0.05, { size: 28 });
		film.figure(detail.key, detail.value, 0, 520, lt, {
			font: mono(150),
			duration: 0.5,
			max: 900,
		});
		film.line(null, detail.unit, 0, 600, lt, 0.2, HOLD, { font: sans(50), max: 940 });
		film.kinetic(detail.aside, 0, 690, lt - 0.6, {
			font: italic(46),
			fill: CREAM,
			stagger: 0.012,
			max: 940,
		});
	});
}

// ---------- 7. The projector: the year as a score ----------

const SCREEN = { x: -458, y: -257, w: 931, h: 523 };
const PROJECTOR_H = 1640;
const PROJECTOR_Y = 960 - PROJECTOR_H / 2;

function quiet({ film, plan, lt, t, dur }: SceneArgs) {
	const on = sat(lt, 0.05, 0.12);
	const flicker = 0.86 + 0.14 * noise(t * 23, 5) * (lt < 0.8 ? 3 : 1);
	const cam: Camera = {
		x: 10 * Math.sin(t * 0.6),
		y: lerp(30, -20, lt / dur),
		z: lerp(1.0, 1.05, inOut(lt / dur)) + 0.015 * kick(t, 7),
		r: 0,
	};
	let headX = 0;
	film.fillFrame('#07030D');
	film.layer(cam, 1, () => {
		film.paint('projector', PROJECTOR_H, 0, PROJECTOR_Y);
		film.extend('projector', PROJECTOR_H, PROJECTOR_Y, 'top', 260, 0.9);
		film.dim(0.5 * (1 - 0.25 * on), '6,3,14');
		headX = film.staffScreen(SCREEN, plan.staff, sat(lt, 0.7, 6.5), lt, t, on, flicker);
		film.cone(
			22,
			470,
			0,
			SCREEN.y + SCREEN.h / 2,
			12,
			420,
			0.2 * on * clamp(flicker),
			'210,190,255'
		);
		film.motes(t, 46, 4, [-420, -300, 840, 760], 0.5 * on);
	});
	film.layer(cam, 1.3, () => {
		// He follows the playhead, then rests the baton on the last bars.
		const rest = sat(lt, 6.5, 7.2);
		const x = -330;
		const footY = 1150;
		const targetX = lerp(headX, 250, rest);
		const targetY = lerp(-90, -140, rest) + 40 * Math.sin(lt * 1.6);
		const aim = film.aimArm(targetX - x + 277, targetY - footY + 900);
		const beat = film.beatArm(t, 0.4);
		const tip = film.maestro(
			x,
			footY,
			900,
			{
				shoulder: aim.shoulder + beat.shoulder * 0.25,
				elbow: aim.elbow + beat.elbow * 0.25,
			},
			{
				silhouette: true,
				lean: 1.2 * Math.sin(t * 1.4),
				bob: 6 * loudness(t),
				glow: 'rgba(190,160,255,0.55)',
				glowBlur: 26,
			}
		);
		film.tipGlow(tip, 0.4 + loudness(t) * 0.6, '233,180,76');
	});
	film.layer(cam, 1.6, () => film.audience(t, 1010));
	film.layer(cam, 1.02, () => film.valance(-1000, 1380));
	film.ui(() => {
		film.band(-790, -370, 0.55);
		film.label('ACT II', 0, -640, lt - 0.3, { size: 30 });
		film.kinetic('Crescendo', 0, -480, lt - 0.45, {
			font: display(136),
			fill: 'GOLD',
			frequency: 2.8,
			max: 940,
		});
		if (lt < 0.5) film.flash(0.5 * Math.exp(-lt * 9), '220,200,255');
	});
}

// ---------- 8. The workshop: the toolkit ----------

function build({ film, plan, lt, t, dur }: SceneArgs) {
	const { ctx } = film;
	const pan = inOut(lt / dur);
	const energy = loudness(t);
	const cam: Camera = {
		x: lerp(420, -380, pan),
		y: lerp(-60, 40, pan),
		z: lerp(1.22, 1.04, outCubic(lt / 4)) + 0.03 * energy + 0.03 * kick(t, 8),
		r: lerp(-0.006, 0.006, pan),
	};
	film.fillFrame(STAGE_BLACK);
	film.layer(cam, 1, () => {
		film.paint('workshop', 1990);
		film.pool(380, 260, 520, 360, 0.12 + 0.22 * energy, '255,214,150');
		film.motes(t, 40, 11, [-1000, -800, 2000, 1600], 0.55);
	});
	film.ui(() => {
		// He walks in and presents; he keeps to the frame while the room pans.
		const arrive = spring(lt - 0.3, 1.5, 0.62);
		const x = -280 - (1 - arrive) * 700 - (cam.x - 20) * 0.08;
		film.pool(x + 20, 925, 330, 60, 0.4 * arrive);
		film.sprite('conductor-point', x, 940 - 6 * Math.abs(Math.sin(t * 2.2)), {
			h: 760,
			rot: 0.02 * Math.sin(t * 1.7) - (1 - arrive) * 0.1,
		});
		film.dim(0.15 + 0.25 * (1 - energy), '10,4,20');
		film.band(-860, 80, 0.8, 0.16);
		film.label('THE TOOLKIT', 0, -720, lt - 0.2, { size: 30 });
		plan.tools.forEach((tool, i) => {
			const ft = lt - 0.6 - i;
			if (ft <= 0) return;
			const y = -545 + i * 205;
			ctx.save();
			ctx.translate(0, (1 - spring(ft, 2.8, 0.55)) * 70);
			film.figure(tool.key, tool.value, -30, y, ft, {
				font: mono(124),
				align: 'right',
				duration: 0.6,
				max: 470,
			});
			film.text(tool.label, 10, y - 46, {
				font: `700 46px ${SANS}`,
				align: 'left',
				alpha: sat(ft, 0.1, 0.3),
				max: 480,
			});
			film.text(tool.unit, 10, y + 4, {
				font: sans(34),
				fill: DIM,
				align: 'left',
				alpha: sat(ft, 0.3, 0.5),
				max: 480,
			});
			ctx.restore();
		});
	});
}

// ---------- 9. The climax: Auto Run at the podium, or the user ----------

function climax(args: SceneArgs) {
	const { film, plan, lt, t, from, to, dur } = args;
	const { ctx } = film;
	const act = plan.climax;
	const accent = kick(t, 8);
	const energy = loudness(t);
	const turnover = 6.25;
	const st = lt - 6.4;
	const cam: Camera = {
		x: 20 * Math.sin(lt * 0.4) + film.shakeX(t, 16),
		y: lerp(420, 560, inOut(lt / dur)) + film.shakeY(t, 12),
		z: lerp(1.15, 1.5, inOut(lt / dur)) + 0.04 * accent,
		r: 0.004 * Math.sin(lt * 0.6),
	};
	hallBackdrop(film, cam);
	film.layer(cam, 1, () => {
		// Auto Run leaves the podium empty under the spot. Otherwise he is on it.
		film.cone(0, -600, 0, 690, 30, 260, 0.22 + 0.18 * energy);
		film.pool(0, 700, 260, 70, 0.5 + 0.2 * energy);
		film.motes(t, 60, 12, [-500, -200, 1000, 1000], 0.7);
		let source: Point = [0, 640];
		if (act.kind === 'nightly') {
			const { lean, bob } = sway(t);
			source = film.maestro(0, 760, 420, film.beatArm(t, 1.3), {
				lean,
				bob: bob * 0.6,
				glow: 'rgba(255,206,120,0.7)',
			});
			film.tipGlow(source, energy);
		}
		burstOnAccents(args, 640, 22, 80);
		film.noteStream(t, () => source, {
			seed: 31,
			from,
			to: to - 0.3,
			rate: 0.6,
			size: 26,
			spread: 2.6,
		});
	});
	film.ui(() => {
		film.flash(0.7 * Math.exp(-lt * 6));
		film.flash(0.1 * accent);
		film.band(-880, 120, 0.84, 0.16);
		const alpha = 1 - sat(lt, turnover, turnover + 0.25);
		if (alpha > 0) {
			ctx.globalAlpha = alpha;
			film.label(act.first.label, 0, -720, lt - 0.1, { size: 28 });
			film.figure(act.first.key, act.first.value, 0, -500, lt - 0.3, {
				font: mono(190),
				duration: 1,
				alpha,
				max: 940,
			});
			film.line(null, act.first.unit, 0, -415, lt, 0.6, HOLD, { font: sans(46), max: 940 });
			if (act.aside) {
				film.figure(act.aside.key, act.aside.value, -20, -240, lt - 1.2, {
					font: mono(110),
					fill: 'GRAD',
					align: 'right',
					duration: 0.5,
					alpha,
					shadow: 12,
				});
				film.line(null, act.aside.unit, 10, -255, lt, 1.3, HOLD, {
					font: `700 56px ${SANS}`,
					align: 'left',
				});
			}
			ctx.globalAlpha = 1;
		}
		if (st <= 0) return;
		const { second } = act;
		film.label(second.label, 0, -720, st, { size: 28 });
		if (act.kind === 'auto-run') {
			film.figure(second.key, second.value, 70, -500, st - 0.2, {
				font: mono(168),
				align: 'right',
				duration: 1.4,
				decimals: second.decimals,
				max: 560,
			});
			film.text(second.unit, 96, -560, {
				font: display(84),
				align: 'left',
				alpha: sat(st, 0.4, 0.6),
			});
			film.text('one Auto Run', 96, -500, {
				font: sans(44),
				align: 'left',
				alpha: sat(st, 0.55, 0.75),
			});
		} else {
			film.figure(second.key, second.value, -20, -500, st - 0.2, {
				font: mono(168),
				align: 'right',
				duration: 1.2,
				max: 440,
			});
			film.text(second.unit, 20, -510, {
				font: display(72),
				align: 'left',
				alpha: sat(st, 0.4, 0.6),
				max: 480,
			});
		}
		if (act.days > 0) dayCells(film, act.days, st);
		if (second.note) {
			film.line(`${second.key} note`, second.note, 0, -310, st, 1.7, HOLD, {
				font: sans(46),
				max: 940,
			});
		}
	});
}

/** One cell per day, filling left to right. A long run wraps to more rows. */
function dayCells(film: FilmEngine, days: number, st: number) {
	const { ctx } = film;
	const total = Math.ceil(days);
	const perRow = total > 40 ? Math.min(73, Math.ceil(total / 2)) : total;
	const rows = Math.ceil(total / perRow);
	const cell = Math.min(56, 880 / perRow);
	const gap = Math.min(6, cell * 0.24);
	const height = rows === 1 ? 46 : 58 / rows;
	const filled = days * outCubic((st - 0.2) / 1.4);
	const pitch = height + 5;
	ctx.globalAlpha = sat(st, 0.2, 0.4);
	for (let i = 0; i < total; i++) {
		const row = Math.floor(i / perRow);
		const inRow = row === rows - 1 ? total - row * perRow : perRow;
		const x = -(inRow * cell) / 2 + (i % perRow) * cell + gap / 2;
		const y = -420 + row * pitch;
		ctx.fillStyle = 'rgba(255,255,255,0.12)';
		film.roundRect(x, y, cell - gap, height, Math.min(6, height / 3));
		ctx.fill();
		const part = clamp(filled - i);
		if (part <= 0) continue;
		ctx.fillStyle = i % 2 ? PINK : LAVENDER;
		film.roundRect(x, y, (cell - gap) * part, height, Math.min(6, height / 3));
		ctx.fill();
	}
	ctx.globalAlpha = 1;
}

// ---------- 10. The hush ----------

function hush({ film, plan, lt, t, dur }: SceneArgs) {
	const { ctx } = film;
	const lift = inOut(sat(lt, 0.7, dur - 0.4));
	const cam: Camera = {
		x: 0,
		y: lerp(60, 0, lt / dur),
		z: lerp(1.0, 1.14, inOut(lt / dur)),
		r: 0,
	};
	film.fillFrame('#05020A');
	film.layer(cam, 0.95, () => {
		film.paint('house', 2300, 0, -200);
		film.dim(0.9, '6,2,12');
	});
	film.layer(cam, 1, () => {
		film.cone(-90, -1100, -20, 300, 30, 400, 0.2 + 0.25 * lift);
		film.pool(-20, 1010, 560, 120, 0.5);
		film.motes(t, 60, 9, [-420, -900, 840, 1800], 0.75);
		const tip = film.maestro(
			-30,
			1120,
			1180,
			{
				shoulder: lerp(13, -11, lift) + 0.3 * Math.sin(t * 26) * lift,
				elbow: lerp(44, -40, lift) + 0.6 * Math.sin(t * 31) * lift,
			},
			{
				lean: -1 + 1.4 * lift,
				bob: 14 * lift,
				stretch: 1 + 0.012 * lift,
				glow: 'rgba(255,214,140,0.55)',
				glowBlur: 60,
			}
		);
		film.tipGlow(tip, 0.2 + 0.8 * lift, '255,214,140');
	});
	film.ui(() => {
		film.band(-800, -400, 0.5);
		film.kinetic(`${plan.billing.address},`, 0, -620, lt - 0.5, {
			font: display(120),
			frequency: 2.2,
			damping: 0.7,
			stagger: 0.06,
			max: 940,
		});
		film.kinetic('this year you were', 0, -500, lt - 1.7, {
			font: italic(62),
			fill: GOLD,
			frequency: 2.2,
			damping: 0.8,
			stagger: 0.035,
		});
		for (let i = 0; i < 3; i++) {
			const dot = lt - 3.2 - i * 0.35;
			if (dot <= 0) continue;
			ctx.fillStyle = `rgba(233,180,76,${sat(dot, 0, 0.2)})`;
			ctx.beginPath();
			ctx.arc(-40 + i * 40, -430, 7 * outBack(sat(dot, 0, 0.3)), 0, TAU);
			ctx.fill();
		}
		film.dim(sat(lt, dur - 0.17, dur - 0.02) * 0.9, '0,0,0');
	});
}

// ---------- 11. The encore and the ovation ----------

function encore({ film, plan, lt, t, from }: SceneArgs) {
	const accent = kick(t, 8);
	const ct = t - SEASON_CUES.crowd;
	const crowd = ct >= 0;
	const cam: Camera = crowd
		? {
				x: 30 * Math.sin(ct * 0.8) + film.shakeX(t, 22),
				y:
					lerp(150, 95, outCubic(ct / 3)) -
					14 * Math.abs(Math.sin((Math.PI * t) / (BEAT / 2))) * loudness(t) +
					film.shakeY(t, 16),
				z: lerp(1.3, 1.02, outExpo(ct / 1.6)) + 0.04 * accent,
				r: 0.006 * Math.sin(ct * 1.3),
			}
		: {
				x: film.shakeX(t, 26),
				y: 40 + film.shakeY(t, 20),
				z: lerp(1.32, 1.04, outExpo(lt / 1.2)) + 0.04 * accent + 0.012 * lt,
				r: 0.012 * accent * noise(t * 8, 4),
			};
	film.fillFrame(STAGE_BLACK);
	film.layer(cam, 1, () => {
		if (crowd) {
			film.paint('crowd', 2050, 0, 160);
			film.extend('crowd', 2050, 160, 'top', 300, 0.85);
		} else {
			film.paint('encore', 2080, 30, 60);
			film.extend('encore', 2080, 60, 'top', 200, 0.8);
			film.pool(0, 520, 700, 400, 0.18 + 0.15 * loudness(t));
		}
	});
	film.layer(cam, 1.25, () => {
		film.noteBurst(t, from, 0, 300, 40, 71, { speed: 1500, size: 38, gravity: 240, life: 2.4 });
		film.noteBurst(t, codaTime(427.517), 0, 300, 26, 72, { speed: 1300, size: 34, gravity: 240 });
	});
	film.layer(cam, 1.5, () => film.petals(t, from - 0.2, 110, 1 + Math.floor(roll(plan, 5) * 9)));
	if (crowd) film.layer(cam, 1.6, () => film.audience(t, 900, 1));
	film.ui(() => {
		film.flash(0.9 * Math.exp(-lt * 6));
		if (crowd) film.flash(0.5 * Math.exp(-ct * 7));
		film.flash(0.1 * accent);
		film.band(-880, -150, 0.76);
		film.text('The', 0, -690, { font: display(84), alpha: sat(lt, 0, 0.1) });
		film.slam(plan.persona.title, 0, -520, lt, {
			font: display(168),
			fill: 'GOLD',
			max: 960,
			glow: 'rgba(255,190,90,0.55)',
			glowBlur: 40,
		});
		film.mark('persona', lt > 0.4);
		plan.persona.lines.forEach((words, i) =>
			film.line(`persona line ${i + 1}`, words, 0, -400 + i * 70, lt, 0.7 + i * 0.5, HOLD, {
				font: italic(52),
				fill: CREAM,
				max: 960,
			})
		);
	});
}

// ---------- the curtain call and the card ----------

/** Drawn over the last scene from the final chord on. */
export function drawFinale(film: FilmEngine, plan: SeasonReviewPlan, t: number): void {
	const since = t - SEASON_CUES.close;
	if (since < 0) return;
	const { ctx } = film;
	const ct = t - SEASON_CUES.card;
	film.ui(() => {
		ctx.fillStyle = `rgba(10,4,18,${sat(since, 0.3, 0.6)})`;
		ctx.fillRect(-W, -H, W * 2, H * 2);
		film.curtains(
			Math.max(0, 1 - spring(since, 1.5, 0.78)),
			t,
			-1000,
			1120,
			540,
			Math.exp(-since * 2)
		);
		film.valance(-1000, 1340);
		if (ct <= 0) return;
		film.pool(0, -120, 620, 620, 0.22 + 0.1 * Math.sin(t * 1.2));
		film.cone(-200, -1100, 0, 0, 30, 520, 0.12);
		film.flash(0.8 * Math.exp(-ct * 5));
		const mark = 230 * outBack(sat(ct, 0, 0.5), 2.4);
		ctx.save();
		film.glow('rgba(189,147,249,0.8)', 50);
		film.hang('conductor-mark', mark, 0, -650 - mark / 2);
		ctx.restore();
		film.label('MAESTRO', 0, -470, ct - 0.2, { size: 34 });
		film.slam('Season', 0, -270, ct, { font: display(210), max: 940 });
		film.kinetic('in Review', 0, -105, ct - 0.25, {
			font: display(132),
			fill: 'GOLD',
			frequency: 2.8,
		});
		film.text(String(plan.year), 0, 0, {
			font: mono(44),
			fill: DIM,
			spacing: 22,
			alpha: sat(ct, 0.7, 1),
		});
		const arrive = spring(ct - 0.85, 1.7, 0.62);
		if (ct > 0.85) {
			film.pool(-150, 905, 420, 70, 0.4 * arrive);
			film.sprite(
				'conductor-point',
				-170 - (1 - arrive) * 700,
				915 - 8 * Math.abs(Math.sin(t * 2.2)),
				{ h: 700, rot: 0.02 * Math.sin(t * 1.7) - (1 - arrive) * 0.1 }
			);
		}
		const plate = sat(ct, 1.25, 1.55);
		ctx.save();
		ctx.translate(190 + (1 - outBack(plate)) * 60, 372);
		film.roundRect(-230, -58, 460, 92, 46);
		ctx.globalAlpha = plate * 0.92;
		ctx.fillStyle = 'rgba(20,8,36,0.82)';
		ctx.fill();
		ctx.strokeStyle = GOLD;
		ctx.lineWidth = 2.5;
		ctx.stroke();
		ctx.globalAlpha = 1;
		film.text('runmaestro.ai', 0, 4, { font: mono(44), fill: 'GRAD', alpha: plate, shadow: 8 });
		ctx.restore();
		film.petals(t, SEASON_CUES.card, 50, 5);
	});
}

// ---------- the running order ----------

interface SceneEntry {
	draw: (args: SceneArgs) => void;
	/** How it comes in: through black, on a flash, or on the scene's own terms. */
	entrance?: { kind: 'dip'; seconds: number } | { kind: 'flash' };
}

export const SCENES: Record<SeasonSlot, SceneEntry> = {
	overture: { draw: overture },
	arrivals: { draw: arrivals, entrance: { kind: 'flash' } },
	headline: { draw: headline, entrance: { kind: 'dip', seconds: 0.35 } },
	ensemble: { draw: ensemble, entrance: { kind: 'flash' } },
	loud: { draw: loud },
	solo: { draw: solo },
	quiet: { draw: quiet, entrance: { kind: 'dip', seconds: 0.4 } },
	build: { draw: build, entrance: { kind: 'dip', seconds: 0.3 } },
	climax: { draw: climax, entrance: { kind: 'flash' } },
	hush: { draw: hush, entrance: { kind: 'dip', seconds: 0.6 } },
	encore: { draw: encore },
};

export const SLOT_ORDER = Object.keys(SEASON_SLOTS) as SeasonSlot[];
