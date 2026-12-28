#!/usr/bin/env python3
"""Cut the gilt frame pieces (src/renderer/assets/gilt-frame/) from the painting.

    python3 scripts/cut-gilt-frame.py <ornate-gold-frame.png> [out-dir]

The painting is RunMaestro.ai's art/artlist/ornate-gold-frame.png (2752x1536,
on lime). Needs Pillow and numpy.

Why it is built this way (each rule fixed a visible seam):

- One resample. The whole painting is keyed and resampled ONCE, to the device
  pixels of a 48px top rail on a 2x display (a 96px master), and every piece
  is a crop of that one image. Pieces cut at different resolutions, or shrunk 5-9x by
  the browser (a repeating tile is filtered differently from a single image),
  render with different sharpness and tint where they meet.
- The resample maps the opening's corners onto whole pixels, so each band's
  inner edge is a pixel boundary.
- Top and bottom rail tiles are the painted columns between a corner and the
  cartouche (the only plain stretches in the painting), so both joins of a
  rail are neighbouring painted columns. Their smooth rows are made uniform
  across the tile (the painting's brush noise would repeat as stripes), and
  the pieces' last few columns ease into that.
- The painting has no plain side rail, so the side tile is the top rail's
  outer moulding turned 90 degrees plus the side's own plain inner moulding
  and bead column (cut next to each join). The corners and side cartouches
  melt their carving into that tile over a few rows at the joins, at the rows
  where the side carving is thinnest.
- Every size below is in grid units: the frame laid out at a 48px top rail,
  which is also the unit GiltFrame.css counts in. The master is K device
  pixels per unit (K = 2, the 2x display), so the pieces draw 1:1 on a 2x
  screen at a 48px rail. Every piece dimension along an edge is a whole
  number of units, so every piece lands on whole CSS pixels at that rail.
- Pieces are lossless WebP: lossy coding would change the pixels at a join.
"""
import os
import sys

import numpy as np
from PIL import Image, ImageDraw

LIME = np.array([175.0, 212.0, 65.0])
# The painting's opening (painting px).
OPEN_L, OPEN_T, OPEN_R, OPEN_B = 551, 419, 2205, 1115
# Master device pixels per grid unit. Everything below is grid units times K,
# so these counts are the ones GiltFrame.css uses.
K = 2
# The band thickness and the opening.
TOP, SIDE = 48 * K, 64 * K
OPEN_W, OPEN_H = 190 * K, 80 * K
W, H = SIDE * 2 + OPEN_W, TOP * 2 + OPEN_H  # 636 x 352
# Cuts. Corners end / cartouches begin at these.
TOP_CUTS = tuple(c * K for c in (98, 106, 206, 214))  # corner | tile | cartouche | tile | corner
BOT_CUTS = tuple(c * K for c in (96, 104, 208, 216))
SIDE_J1, SIDE_J2 = 70 * K, 106 * K  # rows: corner | cartouche | corner
SIDE_TILE_H = 11 * K  # three beads of the side's 3.67-unit bead column
SIDE_INNER = 10 * K  # plain painted moulding next to the opening on the sides
BEAD_PITCH = 4 * K  # the top and bottom rails' bead pitch
MELT_CORNER, MELT_CARTOUCHE, MELT_RAIL = 8 * K, 5 * K, 4 * K


def smoothstep(t):
	t = np.clip(t, 0, 1)
	return t * t * (3 - 2 * t)


def key_and_resample(path):
	src = np.asarray(Image.open(path).convert('RGB')).astype(float)
	h, w, _ = src.shape
	dist = np.sqrt(((src - LIME) ** 2).sum(-1))
	# Lime connected to the outside or to the opening is background; keying by
	# colour alone would punch out the gold's yellow-green highlights.
	mask = Image.fromarray(((dist < 60) * 255).astype(np.uint8), 'L').copy()
	ImageDraw.floodfill(mask, (0, 0), 128)
	ImageDraw.floodfill(mask, (w // 2, h // 2), 128)
	bg = np.asarray(mask) == 128
	near = bg.copy()
	for _ in range(3):
		g = near.copy()
		g[1:] |= near[:-1]
		g[:-1] |= near[1:]
		g[:, 1:] |= near[:, :-1]
		g[:, :-1] |= near[:, 1:]
		near = g
	alpha = np.ones((h, w))
	full = 0.9 * np.sqrt((LIME**2).sum())
	soft = np.clip((dist - 18) / (full - 18), 0, 1)
	alpha[near] = soft[near]
	alpha[bg & (dist < 18)] = 0
	rgb = src.copy()
	seen = alpha > 0.02
	rgb[seen] = (src[seen] - (1 - alpha[seen, None]) * LIME) / alpha[seen, None]
	rgb[~seen] = 0
	keyed = Image.fromarray(np.dstack([np.clip(rgb, 0, 255), alpha * 255]).astype(np.uint8), 'RGBA')
	kx, ky = OPEN_W / (OPEN_R - OPEN_L), OPEN_H / (OPEN_B - OPEN_T)
	x0, y0 = OPEN_L - SIDE / kx, OPEN_T - TOP / ky
	pad = 20
	big = Image.new('RGBA', (w + 2 * pad, h + 2 * pad), (0, 0, 0, 0))
	big.paste(keyed, (pad, pad))
	box = (x0 + pad, y0 + pad, x0 + W / kx + pad, y0 + H / ky + pad)
	master = big.convert('RGBa').resize((W, H), Image.LANCZOS, box=box).convert('RGBA')
	m = np.asarray(master).astype(float) / 255
	m[..., :3] *= m[..., 3:]  # premultiplied from here on
	return m


def bead_rows(m, r0, r1):
	"""Rows of a horizontal band whose detail repeats at the bead pitch."""
	rows = []
	for y in range(r0, r1):
		s = m[y, SIDE : SIDE + OPEN_W, :3].mean(1)
		s = s - s.mean()
		if s.std() < 0.01:
			continue
		lag = 9 * K  # the window the bead correlation compares over
		shifted = np.interp(np.arange(len(s) - lag) + float(BEAD_PITCH), np.arange(len(s)), s)
		if np.corrcoef(s[: len(s) - lag], shifted)[0, 1] > 0.6:
			rows.append(y - r0)
	return set(rows)


def build(m):
	t1, t2, t3, t4 = TOP_CUTS
	b1, b2, b3, b4 = BOT_CUTS
	j1, j2 = SIDE_J1, SIDE_J2
	beads = {'t': bead_rows(m, 0, TOP), 'b': bead_rows(m, H - TOP, H)}
	tiles = {
		'r-t-a': m[0:TOP, t1:t2],
		'r-t-b': m[0:TOP, t3:t4],
		'r-b-a': m[H - TOP : H, b1:b2],
		'r-b-b': m[H - TOP : H, b3:b4],
	}
	for k in list(tiles):
		t = tiles[k]
		uniform = t.mean(1, keepdims=True).repeat(t.shape[1], 1)
		keep = sorted(beads[k[2]])
		uniform[keep] = t[keep]
		tiles[k] = uniform

	def side_tile(top_tile, inner, left):
		profile = top_tile.mean(1)
		t = np.zeros((SIDE_TILE_H, SIDE, 4))
		for r in range(TOP):
			x = r + SIDE - TOP if left else TOP - 1 - r
			if 0 <= x < SIDE:
				t[:, x] = profile[r]
		if left:
			t[:, SIDE - SIDE_INNER :] = inner
		else:
			t[:, :SIDE_INNER] = inner
		return t

	li = slice(SIDE - SIDE_INNER, SIDE)
	ri = slice(W - SIDE, W - SIDE + SIDE_INNER)
	tiles['r-l-a'] = side_tile(tiles['r-t-a'], m[j1 : j1 + SIDE_TILE_H, li], True)
	tiles['r-l-b'] = side_tile(tiles['r-t-a'], m[j2 : j2 + SIDE_TILE_H, li], True)
	tiles['r-r-a'] = side_tile(tiles['r-t-b'], m[j1 : j1 + SIDE_TILE_H, ri], False)
	tiles['r-r-b'] = side_tile(tiles['r-t-b'], m[j2 : j2 + SIDE_TILE_H, ri], False)

	pieces = {
		'c-tl': m[0:j1, 0:t1].copy(),
		'c-tr': m[0:j1, t4:W].copy(),
		'c-bl': m[j2:H, 0:b1].copy(),
		'c-br': m[j2:H, b4:W].copy(),
		'e-t': m[0:TOP, t2:t3].copy(),
		'e-b': m[H - TOP : H, b2:b3].copy(),
		'e-l': m[j1:j2, 0:SIDE].copy(),
		'e-r': m[j1:j2, W - SIDE : W].copy(),
	}

	def ease_rail(name, cols, tile, rail_after):
		"""Ease a piece's smooth rows into the uniform tile next to a top/bottom join."""
		img = pieces[name]
		top = name in ('c-tl', 'c-tr', 'e-t')
		r0 = 0 if top else img.shape[0] - TOP
		n = len(cols)
		for i, c in enumerate(cols):
			w = smoothstep((i + 1) / n) if rail_after else smoothstep((n - i) / n)
			for r in range(TOP):
				if r not in beads['t' if top else 'b']:
					img[r0 + r, c] = img[r0 + r, c] * (1 - w) + tile[r, 0] * w

	n = MELT_RAIL
	ease_rail('c-tl', range(t1 - n, t1), tiles['r-t-a'], True)
	ease_rail('e-t', range(0, n), tiles['r-t-a'], False)
	ease_rail('e-t', range(t3 - t2 - n, t3 - t2), tiles['r-t-b'], True)
	ease_rail('c-tr', range(0, n), tiles['r-t-b'], False)
	ease_rail('c-bl', range(b1 - n, b1), tiles['r-b-a'], True)
	ease_rail('e-b', range(0, n), tiles['r-b-a'], False)
	ease_rail('e-b', range(b3 - b2 - n, b3 - b2), tiles['r-b-b'], True)
	ease_rail('c-br', range(0, n), tiles['r-b-b'], False)

	def melt(name, col0, rows, tile, join, rail_below, n, left):
		"""Melt a piece's carving into the side tile over the rows next to a side join.
		Only the carved (outer) columns change; the inner moulding is already the
		painted neighbour of the tile."""
		img = pieces[name]
		top_row = {'c-tl': 0, 'c-tr': 0, 'e-l': j1, 'e-r': j1, 'c-bl': j2, 'c-br': j2}[name]
		outer = slice(0, SIDE - SIDE_INNER) if left else slice(SIDE_INNER, SIDE)
		for y in rows:
			w = smoothstep((y - (join - n) + 1) / n) if rail_below else smoothstep(((join + n) - y) / n)
			band = img[y - top_row, col0 : col0 + SIDE]
			band[outer] = band[outer] * (1 - w) + tile[(y - join) % SIDE_TILE_H][outer] * w

	for side, left, corner_top, corner_bottom, cart in (
		('l', True, ('c-tl', 0), ('c-bl', 0), 'e-l'),
		('r', False, ('c-tr', W - SIDE - t4), ('c-br', W - SIDE - b4), 'e-r'),
	):
		ta, tb = tiles[f'r-{side}-a'], tiles[f'r-{side}-b']
		mc, mo = MELT_CORNER, MELT_CARTOUCHE
		melt(corner_top[0], corner_top[1], range(j1 - mc, j1), ta, j1, True, mc, left)
		melt(cart, 0, range(j1, j1 + mo), ta, j1, False, mo, left)
		melt(cart, 0, range(j2 - mo, j2), tb, j2, True, mo, left)
		melt(corner_bottom[0], corner_bottom[1], range(j2, j2 + mc), tb, j2, False, mc, left)
	return {**pieces, **tiles}


def save(out_dir, name, a):
	alpha = a[..., 3:]
	rgb = np.where(alpha > 1e-4, a[..., :3] / np.maximum(alpha, 1e-4), 0)
	px = np.clip(np.dstack([rgb, alpha]) * 255 + 0.5, 0, 255).astype(np.uint8)
	Image.fromarray(px, 'RGBA').save(
		os.path.join(out_dir, f'{name}.webp'), lossless=True, quality=100, method=6, exact=True
	)
	return px.shape[1], px.shape[0]


def main():
	if len(sys.argv) < 2:
		sys.exit(__doc__)
	out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(
		os.path.dirname(__file__), '..', 'src', 'renderer', 'assets', 'gilt-frame'
	)
	os.makedirs(out_dir, exist_ok=True)
	for name, a in build(key_and_resample(sys.argv[1])).items():
		print(name, *save(out_dir, name, a))


if __name__ == '__main__':
	main()
