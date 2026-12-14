# Themes

Maestro ships with a variety of themes that fall under three categories: Dark, Light, and "Vibes". Here are screenshots of the main window in each theme.

## Dark

### Dracula

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/bf76f858-e37d-48f5-966b-ee226f42cb76" />

### Monokai

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/09db8891-4303-419a-b4ab-be729cf65e04" />

### Nord

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/1c413246-5342-47d7-a012-4d50f7dd49ea" />

### Tokyo Night

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/9ede9789-bf71-4c1c-beec-b242cdb89a22" />

### Catppuccin Mocha

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/64c6a699-cb64-4d5a-a245-69ab29cb59e3" />

### Gruvbox Dark

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/3dab3ae6-ff18-4d66-aca5-ff5ef57096f2" />

## Light

### GitHub

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/b09e466a-5dbf-4510-80b9-a84815c52d14" />

### Solarized

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/a1848b27-f96d-44e1-85f5-8e383acde1e6" />

### One Light

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/ac7fd12c-f455-4b6f-9aa2-ad4fb4f1ea12" />

### Gruvbox Light

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/c0fd1590-93c7-4303-ba03-70d7ae7e25ee" />

### Catppuccin Latte

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/33fcb801-7978-4af4-b10d-7e9d5c9301e6" />

### Ayu Light

<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/ace98cd5-ef7d-4f52-bd5f-2d2af75f81a8" />

## Vibes

### Pedurple

Pedram's signature `#9146FF` on a neutral slate base. Purple is the accent, not the wallpaper.
<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/15875d3e-37c1-4b6c-b967-551afd40b658" />

### Maestro's Choice

We asked Maestro to make a theme for itself, this is what it came up with.
<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/2af219f3-220d-4587-b147-692580c2acf6" />

### Maestro Hall

The house palette: deep velvet purple surfaces, a gilt border, warm cream text, and a gold accent with purple as the second voice. The same colors as the curtains and the portrait frames.

### Dre Synth

It's a vibe.
<img width="3592" height="2302" alt="image" src="https://github.com/user-attachments/assets/fc20b716-b959-47b9-b2f0-f78df2a63329" />

---

## Showcase Mode

Every screenshot above is shot against **curated demo data**, never a real
workspace. Showcase Mode seeds a throwaway data directory with a fictional
twelve-agent fleet and launches the dev app pointed at it, so nothing published
here carries a real project path, client name, or spend figure.

```bash
# Dracula, default window size
npm run dev:showcase

# A specific theme
npm run dev:showcase -- --theme pedurple

# Theme plus the exact window size these screenshots use
# (2304x1360 logical pixels, 4608x2720 at 2x retina)
npm run dev:showcase -- --theme catppuccin-latte --size 2304x1360
```

`--theme` takes any id from `THEMES` in `src/shared/themes.ts`. The seed data is
regenerated from `scripts/showcase/seed/data/` on every launch, so edits made
while the showcase is running are discarded the next time you start it.

### Capturing the whole set

`npm run capture:showcase` drives the running app over Chrome DevTools Protocol
and shoots every surface in the shot list, in each theme, without a human
clicking through them. See
[docs/agent-guides/SCREENSHOT-CAPTURE.md](docs/agent-guides/SCREENSHOT-CAPTURE.md).

### Adding a screenshot

To get a hosted image URL for a new theme screenshot:

1. Capture it at `--size 2304x1360` so it matches the set.
2. Open any issue or pull request in this repo.
3. Drag the file into the comment box. GitHub uploads it and gives you a
   `https://github.com/user-attachments/assets/...` URL.
4. Use that URL in the `<img>` tag when adding the theme section above.
