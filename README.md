# Landfill methane plume explorer

A static web site. A visitor clicks an idealized landfill mound to place methane leaks and watches the plume disperse in a
precomputed large-eddy-simulation (LES) wind field. A walking surface-emission survey and a top-down column panel show whether a
walker or an aerial sensor would see each leak.

**Illustrative simulation; not a regulatory or quantitative result.** Every number on the pages is illustrative.

![screenshot](screenshot.png)

## Run it

```
python -m http.server 8765 --bind 127.0.0.1
```

from this folder, then open `http://localhost:8765/`. It does not run from `file://` (the data are fetched). All paths are relative,
so the folder works unchanged under a GitHub Pages subpath; `.nojekyll` is included. No backend, no build step, no JS libraries.

- `index.html` is the landing page: the clip, a short problem statement, the tool on screen, questions, and an About
  section at the foot (reached from "About" in the top bar) with the authors and a contact address.
- `demo.html` is the tool.

URL options for `demo.html`: `?example=1` loads two leaks and starts the walker; `&warm=560` fast-forwards 560 simulated seconds
before the first frame; `&wind=tv` starts in time-varying wind; `&shot=1` hides the frame-rate readout and the tutorial;
`&notour=1` hides the tutorial; `&n=256|512|724` sets the particle texture size.

## Files

| File | Purpose | Size |
|---|---|---|
| `index.html`, `landing.css`, `landing.js`, `img/` | landing page: four images, the background clip `hero.mp4` (18 s, 1280 x 720, 3.2 MB) and its poster | 4.2 MB |
| `demo.html`, `styles.css` | the tool's page | 17 kB |
| `tokens.css`, `base.css` | shared theme (Hallmark "Dose") | 5 kB |
| `app.js` | WebGL2 particles, rendering, walker, aerial panel, tutorial | 59 kB |
| `data/wind_mean.bin` | mean wind u, v, w, uint8, 400 x 280 x 32 | 10.75 MB |
| `data/wind_sigma.bin` | resolved sigma_u, sigma_v, sigma_w, uint8, 200 x 140 x 32 | 2.69 MB |
| `data/terrain.bin` | mound height, uint16, 800 x 560 | 0.90 MB |
| `data/meta.json` | grid, value ranges, mound and wind parameters | 2 kB |
| `data/frames/f00..f29.bin` | optional: 30 frames of wind fluctuation, uint8, 160 x 112 x 16, 0.86 MB each | 25.8 MB |
| `config.json` | the one parameter file (mound, domain, wind, run) | 1 kB |
| `screenshot.png` | 3000 x 1800 figure of the example state | 3.2 MB |
| `tools/` | scripts that built the data (not needed by the site) | 2.2 MB |

The tool loads 14.3 MB at start. The 25.8 MB of frames are fetched only when a visitor chooses "Time-varying" wind.
Whole folder 46 MB; largest file 10.75 MB.

Fonts (Schibsted Grotesk, Instrument Sans, DM Mono) load from Google Fonts; without network the pages fall back to system fonts.

## Landing-page clip

`img/hero.mp4` is recorded from the demo itself by `tools/make_clip.py`: 446 headless screenshots of `demo.html?clean=1`
(no panels) in time-varying wind, 0.5 simulated seconds apart (12 times real time), encoded with ffmpeg (H.264, CRF 27,
no audio). The two example leaks are set to 120 and 40 kg/h for the clip so the plume reads at this size. The camera makes
one full orbit of the mound in 18 s, and the last 14 frames are cross-faded into a pre-roll so the loop closes. From the
north and east the edge of the simulated area is in view. The page shows the poster first and starts the clip only when motion is allowed and the
screen is wider than 40rem; a "Pause video" control is in the corner. Rerecord it whenever the look of the demo changes.
Extra URL options used for this: `clean=1`, `freeze=1`, `wdt`, `rates`, `az`, `el`, `dist`, `tx`, `ty`.

## Mound geometry

The shape reference was a 1 m lidar DEM of the main mound of an existing landfill. Only the main mound was measured; the DEM and
the real terrain are not in this folder and are not shown.

| Quantity | Measured on the reference mound | Idealized mound (`config.json`) |
|---|---|---|
| Height above surrounding grade | about 40 m (31 to 50 m, the surrounding grade falls about 20 m from one side to the other) | 40 m |
| Top plateau | about 275 x 135 m bounding box, irregular; 1.7 ha within 5 m of the top, 2.6 ha within 7 m | 260 x 120 m rounded rectangle, 30 m corner radius (3.0 ha) |
| Side slope | median 0.23 (1V:4.4H); faces 1V:3.9H to 1V:4.9H | uniform 1V:4H |
| Footprint | about 600 x 420 m | 580 x 440 m (22.5 ha), flat ground around it |
| Volume | not measured | 4.6 million m3 |

Crest and toe are rounded with a 6 m Gaussian. The long axis is rotated 20 degrees from the wind so the flow is not symmetric.
`tools/make_mound.py` writes the height map from `config.json`.

What the 3-D view adds on top of that height map is decoration only and was not in the flow simulation: grass and soil
texture, benches, let-down channels, a haul road, a perimeter and access road, gas wellheads, trees and the sky.
Shading exaggerates the relief 2.4 times so the 1V:4H slopes read as slopes.

## Flow simulation (FluidX3D)

| Setting | Value |
|---|---|
| Code | FluidX3D, commit dbf0bb5, no kernel change; setup in `tools/fluidx3d/setup_mound_block.cpp` |
| Lattice and model | D3Q19, TRT collision, FP32, Smagorinsky subgrid model, physical air viscosity |
| Grid | 800 x 560 x 122 cells (54.7 million), 2 m; domain 1600 x 1120 x 240 m |
| Time step | 1/60 s (12 m/s corresponds to 0.1 lattice units) |
| Wind | one direction (+x, shown as a westerly), neutral, 4.5 m/s at 10 m, z0 = 0.1 m, u* = 0.391 m/s |
| Lateral boundaries | periodic in x and y |
| Ground | slip-velocity wall on the flat ground: wall speed adjusted every 10 s so the plane-mean wind in the first cell (1 m) matches the log law |
| Mound | no-slip stair-step solid |
| Top | lid moving at the log-law speed for 240 m (7.6 m/s) |
| Forcing | volume force with a bulk-velocity controller (holds the initial bulk mean of 6.65 m/s, 50 s relaxation) |
| Initial condition | log law above the local surface plus 20 % random perturbations below 120 m, seed 1 |
| Time | 900 s spin-up, then 900 s averaging with a sample every 2 s (450 samples) |
| Exported | time-mean u, v, w; resolved variances of u, v, w; 30 instantaneous frames, one every 3 s, over the last 90 s |
| Run | 108 000 steps, 52.7 min wall-clock on one NVIDIA RTX 4000 Ada (1870 million cell updates per second, 4.8 GB GPU memory) |

The run was done twice with the same seed (the second time to add the frames); the mean fields and all checks below were
identical. The plume from the upwind toe needs about 5 to 7 minutes to leave the domain; the page keeps particles up to 7 minutes.

To repeat the run: `python tools/make_mound.py`, `python tools/fluidx3d/prepare_build.py <FluidX3D clone> <run dir>`, build with
MSBuild (Release, x64, toolset v143), `bin/FluidX3D.exe <run dir>/case.txt`, `python tools/make_web_data.py <run dir>`.
FluidX3D source is not copied here (it has its own licence); the helper patches a clone.

## Web data

Terrain-following grid: level k is at height above ground 1 + 36.4 (exp(0.055 k) - 1) m, k = 0..31, so spacing is 2 to 4 m in the
first 30 m and coarsens to 11 m at 164 m. Mean wind at 4 m horizontal spacing (2 x 2 average, then a one-cell Gaussian), sigma at
8 m. Values are 8-bit with the ranges stored in `meta.json` (u step 0.036 m/s).

Frames: each is the instantaneous wind minus the mean of the 30 frames, at 10 m horizontal spacing on every second level
(16 levels). The loop therefore has zero mean and the mean flow stays the 15-minute mean. Fluctuation standard deviations in
the frames are 0.55, 0.38 and 0.31 m/s for u, v, w.

## Particle model

As in the earlier validated particle model: wind plus an Ornstein-Uhlenbeck velocity fluctuation per particle,
u' <- a u' + sigma sqrt(1 - a^2) N(0,1), a = exp(-dt / T_L), T_L = 0.5 z / sigma_w limited to 0.5 to 20 s, reflection at the ground.
Below 1 m the wind is reduced by the log law. Particles are released in a 1.5 m disc 0.1 m above the surface; each carries a
fixed mass, so counts convert to concentration. State lives in two float textures and is updated on the GPU; 65 k, 262 k or
524 k particles.

- **Mean wind** (default): wind is the 15-minute mean; sigma is the larger of the LES resolved value and
  0.8 x (2.4, 1.9, 1.25) u*.
- **Time-varying wind** (optional download): wind is the mean plus the frame loop, interpolated linearly between frames
  (90 s loop); sigma is half of that floor, because the larger eddies are now in the wind itself.

Density grid: 3 m pixels, 6 s running mean. Column enhancement in ppm-m = column mass / (M n_air) with n_air = 40.87 mol/m3
(25 C, 1 atm); 1 g/m2 = 1525 ppm-m. The 30 m view averages 10 x 10 pixels. The 3 m view is smoothed with a 5-tap binomial
filter in each direction (sigma 3 m, about 7 m full width at half maximum) to stand in for a sensor's blur; for a
200 kg/h leak the unsmoothed single-pixel peak was about 32 000 ppm-m and the smoothed peak about 12 000 ppm-m (one test). The walker reading is the mean concentration in the
lowest 0.5 m of the 3 m pixel under the walker.

## Page features

- Up to five leaks, each with its own rate slider (2 to 200 kg/h, new leaks start at 25 kg/h); the total is shown.
  A changed rate applies to newly released gas, so the plume takes a few minutes to catch up.
- Leaks carry numbered badges (1 to 5) in the 3-D view and on the aerial map, matching the list.
- The plume is blue. The walked path is coloured by its reading on a log scale: grey (5 ppm or less), amber, orange just
  under the limit, and red only at 500 ppm and above, so a red stretch always counts as a location above the limit.
  The walk reports the number of such locations and the highest reading, and keeps the previous walk's result for comparison.
- Aerial map: its own yellow-green-blue-purple scale over 10 to 1 000 ppm-m (log), a tick on the colour bar at the
  threshold, and an outline around flagged pixels. Threshold slider 100 to 500 ppm-m, pixel size 3 m or 30 m.
- The density grid uses 32-bit floats where the browser allows blending into them (half floats otherwise). With half
  floats the column was read about a quarter too low and large values stuck at powers of two.
- The three parts of the panel (Sources, Simulation, Walking survey) each open with a tinted full-width heading band.
  The example is no longer a button: while no leak is placed, the empty list offers a "load an example" link.
- Home and Tutorial buttons in the panel head, a Reset view button under the compass, and no way for the example to
  replace leaks the visitor placed (the link shows only while the list is empty).
- Tutorial: six steps that highlight one panel at a time, with Back, Next and Skip; starts on the first visit
  (remembered in localStorage) and can be reopened with the Tutorial button.

## What was checked

- Upstream mean wind against the log law: +1 % at 1 m, -9 % at 3 m, -7 % at 5 m, -1 % at 9 m, +1 % at 19 m, -3 % at 39 m and 79 m,
  +2 % at 159 m (`tools/out/flow_check.txt`).
- Mass drift 9e-7; largest speed 14.5 m/s (0.12 lattice units); bulk velocity held within 0.5 %
  (`tools/out/run_series.csv`, `run_summary.txt`).
- Flow picture: turbulent boundary layer, reversed mean flow on the lee slope and a wake behind the mound (`tools/out/flow_check.png`).
- Demo page: no console errors. Tested by script in Chromium: the tutorial opens on first visit, Next reaches "Done", Skip
  and the Tutorial button work, and the highlight matches the panel; a leak's slider changes its rate and the total; a sixth
  leak is refused; the threshold runs 100 to 500 ppm-m; "Time-varying" downloads the frames, switches, and switches back.
- Example state after 560 simulated seconds in mean wind: the walker (30 m spacing) has found both example leaks; the highest
  walker reading is about 2 270 ppm; the aerial panel at 30 m pixels peaks near 540 ppm-m and flags 2 pixels at a 300 ppm-m
  threshold, both in the plume of the 60 kg/h leak.
- 60 frames per second with 262 k particles on the RTX 4000 Ada was measured on the first version of the page, before the
  terrain decoration and the time-varying mode were added. It was not measured again.
- `prepare_build.py` reproduced the compiled `setup.cpp` and the active defines exactly (checked on the first run).
- Hallmark linter clean on both pages.

The clip was checked as still frames and as a first-screen capture of the landing page; it was not watched playing, so the
loop join and the pause control are untested by eye.

Not checked: laptops with integrated graphics, phones (layout only was looked at, on the first version), Safari and Firefox,
the site under an actual GitHub Pages URL, download time of the frames on a slow connection. The Hallmark finish review was not run.

## Known simplifications

- One wind direction, one speed, neutral stability, one idealized mound. No buoyancy, no chemistry, no deposition.
- In mean wind the plume does not meander; turbulence is added statistically, and the sigma floor double-counts part of the
  resolved turbulence. No well-mixed drift correction for the vertical change of sigma_w.
- In time-varying wind the 90 s loop is not periodic: the last frame blends into the first over 3 s, which is not a physical
  evolution. Frames are 3 s apart and 10 m coarse, so eddies smaller than about 20 m are not in them, and the factor of
  one half on the random part is a choice, not a derived value.
- The 2 m grid does not resolve near-surface turbulence: resolved sigma_w / u* is 0.46 at 5 m and 0.89 at 19 m (surface-layer
  value about 1.25), which is why the floor exists.
- The mound surface is no-slip stair steps, so the wind in the first metre above the mound is low (0.7 m/s at 1 m above the
  plateau centre against 2.3 m/s upstream; 1.07 times the upstream speed at 9 m).
- Periodic domain: the flow that reaches the mound is the far wake of the same mound, about 1000 m downstream. Blockage is
  roughly 5 to 7 %.
- A weak layer-to-layer oscillation is visible in the instantaneous wind above about 100 m; plumes stay below it.
- The walker reading is a 0.5 m layer average over a 3 m pixel, not a Method 21 probe 5 to 10 cm above the surface, so real
  readings next to a leak are higher. The walker moves faster than a person so a survey finishes in about a minute.
- The aerial panel has no instrument noise, no retrieval and no background; the threshold is a plain cut on the column value.
  Peaks right over a leak are probably still too high: the near-surface wind on the mound is too slow (see above) and the
  leak is a 1.5 m disc. The panel no longer says "detected"; it reports the peak and outlines pixels above the visitor's threshold.
- Particles that leave through the sides, the top or after 7 minutes are removed.
- Roads, benches, wells and trees in the 3-D view are drawn on, not simulated; trees do not affect the wind.
