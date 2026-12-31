/**
 * Season in Review: the year with your agents as a short film, in the theatre.
 *
 * The stats come from the main process (`getSeasonReview`, which
 * `maestro-cli stats-season` also reads), the cast and figures from
 * `planSeasonReview()`, and the picture is drawn here, on this computer.
 * Mounted only while open, so closing it stops the sound and frees the artwork.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, Volume2, VolumeX } from 'lucide-react';
import type { Theme } from '../../types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useModalStore } from '../../stores/modalStore';
import { captureException } from '../../utils/sentry';
import { getViewportSize } from '../../utils/modalSizing';
import {
	SEASON_REVIEW_CLOSED_MESSAGE,
	hasSeasonFilm,
	type SeasonReviewStats,
} from '../../../shared/seasonReview';
import {
	SEASON_FILM_SECONDS,
	planSeasonReview,
	type SeasonReviewPlan,
} from '../../../shared/seasonReviewPlan';
import { formatElapsedTimeColon } from '../../../shared/formatters';
import { GhostIconButton } from '../ui/GhostIconButton';
import { Spinner } from '../ui/Spinner';
import { TheatreButton } from '../ui/TheatreButton';
import { TheatreModal } from '../ui/TheatreModal';
import { theatreModalDefaultSize } from '../ui/theatreModalSize';
import { Slider } from '../widgets/input/Slider';
import { FILM_ASPECT, useSeasonFilmPlayer } from './useSeasonFilmPlayer';

/** The velvet bar, the controls and the credit under the picture, px. */
const CHROME_HEIGHT = 150;
/** The credit the recording's licence asks for, wherever it is heard. */
const MUSIC_CREDIT =
	'Music: Beethoven, Symphony No. 5. (O) Fulda Symphonic Orchestra, 2002, EFF Open Audio License 1.0';

/** As wide as the tallest 9:16 picture the window has room for. */
function filmWidth(): number {
	const viewport = getViewportSize();
	const height = theatreModalDefaultSize(viewport, 0).height - CHROME_HEIGHT;
	return Math.round(Math.min(620, Math.max(300, (height * 9) / 16)));
}

type SeasonState =
	| { kind: 'loading' }
	| { kind: 'stats'; stats: SeasonReviewStats }
	| { kind: 'closed' }
	| { kind: 'failed' };

function useSeasonStats(): SeasonState {
	const [state, setState] = useState<SeasonState>({ kind: 'loading' });
	useEffect(() => {
		let live = true;
		window.maestro.stats
			.getSeasonReview()
			.then((stats) => {
				if (live) setState(stats ? { kind: 'stats', stats } : { kind: 'closed' });
			})
			.catch((error: unknown) => {
				captureException(error, { tags: { surface: 'season-review' } });
				if (live) setState({ kind: 'failed' });
			});
		return () => {
			live = false;
		};
	}, []);
	return state;
}

export function SeasonReviewModal({ theme }: { theme: Theme }) {
	const close = useCallback(() => useModalStore.getState().closeModal('seasonReview'), []);
	const season = useSeasonStats();
	const [width] = useState(filmWidth);
	const stats = season.kind === 'stats' ? season.stats : null;
	const plan = useMemo(
		() => (stats && hasSeasonFilm(stats) ? planSeasonReview(stats) : null),
		[stats]
	);

	return (
		<TheatreModal
			theme={theme}
			title="Season in Review"
			priority={MODAL_PRIORITIES.SEASON_REVIEW}
			onClose={close}
			width={width}
			resizeKey="season-review"
			minSize={{ width: 300, height: 420 }}
			phoneFullscreen
			contentClassName="flex flex-col flex-1 min-h-0 overflow-y-auto select-none"
			testId="season-review-modal"
		>
			{plan ? (
				<SeasonFilmView theme={theme} plan={plan} />
			) : season.kind === 'loading' ? (
				<div className="flex justify-center py-24">
					<Spinner size={28} color={theme.colors.accent} />
				</div>
			) : (
				<Notice theme={theme} {...noticeFor(season)} />
			)}
		</TheatreModal>
	);
}

function noticeFor(season: SeasonState): { title: string; body: string } {
	if (season.kind === 'stats') {
		const { turns, activeDays } = season.stats;
		return {
			title: 'The overture has only just begun',
			body: `Your film needs a little more of the year: 25 turns, on 3 different days. So far you have ${turns} ${turns === 1 ? 'turn' : 'turns'} on ${activeDays} ${activeDays === 1 ? 'day' : 'days'}.`,
		};
	}
	if (season.kind === 'closed') {
		return { title: 'The house is dark', body: SEASON_REVIEW_CLOSED_MESSAGE };
	}
	return {
		title: 'The curtain is stuck',
		body: 'Maestro could not read your stats. Close this window and open it again.',
	};
}

function Notice({ theme, title, body }: { theme: Theme; title: string; body: string }) {
	return (
		<div className="flex flex-col items-center gap-3 px-8 py-20 text-center select-text">
			<h3 className="text-lg font-semibold" style={{ color: theme.colors.textMain }}>
				{title}
			</h3>
			<p className="text-sm leading-relaxed" style={{ color: theme.colors.textDim }}>
				{body}
			</p>
		</div>
	);
}

function SeasonFilmView({ theme, plan }: { theme: Theme; plan: SeasonReviewPlan }) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [reducedMotion] = useState(
		() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
	);
	const player = useSeasonFilmPlayer(canvasRef, plan, reducedMotion);
	const { status, time, muted } = player;
	const playing = status === 'playing';
	const ready = playing || status === 'paused';
	const toggle = playing ? player.pause : player.play;

	if (status === 'failed') {
		return (
			<Notice
				theme={theme}
				title="The curtain is stuck"
				body="Maestro could not play the film. Close this window and open it again."
			/>
		);
	}

	return (
		<>
			<div
				className="relative mx-auto w-full overflow-hidden"
				style={{ aspectRatio: FILM_ASPECT, backgroundColor: '#05020a' }}
			>
				<canvas
					ref={canvasRef}
					className="absolute inset-0 w-full h-full"
					onClick={ready ? toggle : undefined}
					role="img"
					aria-label={`Your ${plan.year} season as a film. The ${plan.persona.title}.`}
				/>
				{status === 'loading' && (
					<div className="absolute inset-0 flex items-center justify-center">
						<Spinner size={28} color={theme.colors.accent} />
					</div>
				)}
				{status === 'paused' && (
					<div className="absolute inset-x-0 bottom-6 flex justify-center">
						<TheatreButton
							tone="velvet"
							className="flex items-center gap-2 px-5 py-2 text-sm font-semibold"
							onClick={player.play}
						>
							<Play className="w-4 h-4" />
							<span className="whitespace-nowrap">
								{time === 0
									? 'Raise the curtain'
									: time >= SEASON_FILM_SECONDS - 0.5
										? 'Encore'
										: 'Resume'}
							</span>
						</TheatreButton>
					</div>
				)}
			</div>
			<div className="flex items-center gap-2 px-3 pt-2">
				<GhostIconButton
					onClick={toggle}
					disabled={!ready}
					ariaLabel={playing ? 'Pause' : 'Play'}
					title={playing ? 'Pause' : 'Play'}
				>
					{playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
				</GhostIconButton>
				<GhostIconButton
					onClick={() => {
						player.seek(0);
						player.play();
					}}
					disabled={!ready}
					ariaLabel="Play from the start"
					title="Play from the start"
				>
					<RotateCcw className="w-4 h-4" />
				</GhostIconButton>
				<div className="flex-1 min-w-0">
					<Slider
						theme={theme}
						value={Math.min(time, SEASON_FILM_SECONDS)}
						onChange={player.seek}
						max={SEASON_FILM_SECONDS}
						step={0.1}
						disabled={!ready}
						formatValue={(seconds) => formatElapsedTimeColon(Math.floor(seconds))}
					/>
				</div>
				<span
					className="text-xs tabular-nums whitespace-nowrap"
					style={{ color: theme.colors.textDim }}
				>
					{formatElapsedTimeColon(Math.floor(time))} /{' '}
					{formatElapsedTimeColon(Math.floor(SEASON_FILM_SECONDS))}
				</span>
				<GhostIconButton
					onClick={() => player.setMuted(!muted)}
					ariaLabel={muted ? 'Unmute' : 'Mute'}
					title={muted ? 'Unmute' : 'Mute'}
				>
					{muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
				</GhostIconButton>
			</div>
			<div
				className="px-4 pt-1 pb-3 text-center text-2xs leading-snug"
				style={{ color: theme.colors.textDim }}
			>
				<p>Made on this computer. Nothing is uploaded.</p>
				<p className="select-text">{MUSIC_CREDIT}</p>
			</div>
		</>
	);
}
