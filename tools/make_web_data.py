"""Convert the FluidX3D mound run into the small files the web page loads.

Usage: python make_web_data.py <run dir with mean_*.bin / var_*.bin>
Writes Demo/data/: wind_mean.bin (uint8 RGB = u, v, w), wind_sigma.bin (uint8 RGB = sigma_u, sigma_v, sigma_w),
terrain.bin (uint16 height), meta.json; and Demo/tools/out/flow_check.png + flow_check.txt.

Web grid: terrain-following. Level k sits at height above ground z_agl(k) = z_first + A (exp(B k) - 1), so the first
30 m above the surface keep 2-4 m spacing and the levels coarsen above. Horizontal: mean wind at 4 m, sigma at 8 m.
"""
import json, os, sys, numpy as np
from scipy.ndimage import gaussian_filter
here = os.path.dirname(os.path.abspath(__file__))
run = sys.argv[1]
cfg = json.load(open(os.path.join(here, '..', 'config.json')))
d = cfg['domain']; nx, ny, nz, dx = d['nx'], d['ny'], d['nz_fluid'], d['dx_m']
summ = dict(l.strip().split(' = ') for l in open(os.path.join(run, 'run_summary.txt')) if ' = ' in l)
assert summ['status'] == 'DONE'
h = np.fromfile(os.path.join(here, 'out', 'mound_h.bin'), 'f4').reshape(ny, nx)
ld = lambda n: np.fromfile(os.path.join(run, n), 'f4').reshape(nz, ny, nx)

NK, Z_FIRST, A, B = 32, 1.0, 36.4, 0.055
zagl = Z_FIRST + A * (np.exp(B * np.arange(NK)) - 1)
kfirst = np.clip(np.ceil(h / dx - 0.5), 0, nz - 1)          # first fluid layer of each column


def to_levels(f):
    """[nz, ny, nx] Cartesian -> [NK, ny, nx] at heights above the local ground (linear in z, clamped to fluid cells)."""
    out = np.empty((NK, ny, nx), 'f4')
    for k in range(NK):
        fz = np.clip((h + zagl[k]) / dx - 0.5, kfirst, nz - 1)
        k0 = np.minimum(np.floor(fz).astype(np.intp), nz - 2); w = (fz - k0).astype('f4')
        a = np.take_along_axis(f, k0[None], 0)[0]; b = np.take_along_axis(f, (k0 + 1)[None], 0)[0]
        out[k] = a * (1 - w) + b * w
    return out


def coarsen(f, n):
    return f.reshape(f.shape[0], f.shape[1] // n, n, f.shape[2] // n, n).mean((2, 4))


def quant(f, lo, hi):
    return np.clip(np.round((f - lo) / (hi - lo) * 255), 0, 255).astype('u1')


os.makedirs(os.path.join(here, '..', 'data'), exist_ok=True)
D = os.path.join(here, '..', 'data')
meta = {'nx': nx // 2, 'ny': ny // 2, 'nk': NK, 'dx_m': dx * 2, 'sigma_nx': nx // 4, 'sigma_ny': ny // 4, 'sigma_dx_m': dx * 4,
        'lx_m': nx * dx, 'ly_m': ny * dx, 'lz_m': nz * dx,
        'levels': {'z_first_m': Z_FIRST, 'A_m': A, 'B': B, 'z_agl_m': [round(float(z), 2) for z in zagl]},
        'terrain': {'nx': nx, 'ny': ny, 'dx_m': dx, 'h_max_m': float(h.max())},
        'mound': cfg['mound'], 'wind': cfg['wind'], 'ustar_ms': float(summ['ustar_ms']),
        'layout': 'value index = c + 3 * (i + nx * (j + ny * k)); x fastest; physical = lo + byte / 255 * (hi - lo)'}

# ---- mean wind ----
mean = []; prof = {}
for c, name in enumerate(('u', 'v', 'w')):
    f = ld(f'mean_{name}.bin')
    if name == 'u':
        up = f[:, :, :60].reshape(nz, -1).mean(1)                       # upstream strip x < 120 m, all y (flat ground)
        prof['z'] = ((np.arange(nz) + 0.5) * dx).tolist(); prof['u_up'] = up
        fmean_u = f
    lv = coarsen(to_levels(f), 2)
    lv = gaussian_filter(lv, (0, 1, 1), mode='wrap')                    # light horizontal smoothing of the 900 s mean (domain is periodic)
    mean.append(lv)
rng_mean = []
out = np.empty((NK, ny // 2, nx // 2, 3), 'u1')
for c in range(3):
    lo, hi = round(float(np.floor(mean[c].min() * 10) / 10), 1), round(float(np.ceil(mean[c].max() * 10) / 10), 1)
    rng_mean.append([lo, hi]); out[..., c] = quant(mean[c], lo, hi)
out.tofile(os.path.join(D, 'wind_mean.bin'))
meta['mean_range_ms'] = rng_mean

# ---- turbulence (resolved standard deviations) ----
sig = []
for name in ('u', 'v', 'w'):
    f = ld(f'var_{name}.bin')
    if name == 'w': var_w = f
    if name == 'u': var_u = f
    sig.append(np.sqrt(coarsen(to_levels(f), 4)))
rng_sig = []
out = np.empty((NK, ny // 4, nx // 4, 3), 'u1')
for c in range(3):
    hi = round(float(np.ceil(sig[c].max() * 10) / 10), 1); rng_sig.append([0.0, hi]); out[..., c] = quant(sig[c], 0.0, hi)
out.tofile(os.path.join(D, 'wind_sigma.bin'))
meta['sigma_range_ms'] = rng_sig
# The 2 m grid resolves only part of the near-surface turbulence (see flow_check.txt), so the page uses
# sigma = max(resolved sigma, 0.8 x surface-layer values (2.4, 1.9, 1.25) u*). Labelled approximation.
meta['sigma_floor_ms'] = [round(0.8 * c * float(summ['ustar_ms']), 2) for c in (2.4, 1.9, 1.25)]

(np.round(h / h.max() * 65535)).astype('<u2').tofile(os.path.join(D, 'terrain.bin'))

# ---- optional loop of instantaneous fluctuations (time-varying wind) ----
# Each frame: instantaneous wind minus the mean of the frames, on a coarser grid (10 m, every second level). The page adds
# it to the 4 m mean wind above and loops it. With the eddies in the wind itself the random part is reduced
# (sigma = FRAME_SIGMA_SCALE x the floor); labelled approximation.
FR_DIR = os.path.join(run, 'frames'); FRAME_SIGMA_SCALE = 0.5
n_fr = int(summ.get('n_frames', 0))
if n_fr > 0 and os.path.isdir(FR_DIR):
    nzw, CO = int(summ['frame_layers']), 5
    ksel = np.arange(0, NK, 2); zsel = zagl[ksel]
    def frame_levels(f):
        out = np.empty((len(zsel), ny, nx), 'f4')
        for q, zz in enumerate(zsel):
            fz = np.clip((h + zz) / dx - 0.5, kfirst, nzw - 1)
            k0 = np.minimum(np.floor(fz).astype(np.intp), nzw - 2); w = (fz - k0).astype('f4')
            out[q] = np.take_along_axis(f, k0[None], 0)[0] * (1 - w) + np.take_along_axis(f, (k0 + 1)[None], 0)[0] * w
        return coarsen(out, CO)
    fr = np.empty((n_fr, 3, len(zsel), ny // CO, nx // CO), 'f4')
    for i in range(n_fr):
        raw = np.fromfile(os.path.join(FR_DIR, 'f%03d.bin' % i), np.float16).reshape(nzw, ny, nx, 3)
        for c in range(3): fr[i, c] = frame_levels(raw[..., c].astype('f4'))
        del raw
    fr -= fr.mean(0, keepdims=True)                                     # zero-mean loop: the mean flow stays the 15-minute mean
    os.makedirs(os.path.join(D, 'frames'), exist_ok=True)
    rng_fr = []
    for c in range(3):
        m = float(np.ceil(np.percentile(np.abs(fr[:, c]), 99.95) * 10) / 10); rng_fr.append([-m, m])
    for i in range(n_fr):
        o = np.empty((len(zsel), ny // CO, nx // CO, 3), 'u1')
        for c in range(3): o[..., c] = quant(fr[i, c], rng_fr[c][0], rng_fr[c][1])
        o.tofile(os.path.join(D, 'frames', 'f%02d.bin' % i))
    mb = sum(os.path.getsize(os.path.join(D, 'frames', 'f%02d.bin' % i)) for i in range(n_fr)) / 1e6
    meta['frames'] = {'n': n_fr, 'dt_s': float(summ['frame_dt_s']), 'nx': nx // CO, 'ny': ny // CO, 'nk': len(zsel), 'dx_m': dx * CO,
                      'range_ms': rng_fr, 'sigma_scale': FRAME_SIGMA_SCALE, 'mb': int(round(mb))}
    frame_note = 'Frames: %d x %.2f MB = %.1f MB; fluctuation std (m/s) u %.2f v %.2f w %.2f; ranges %s' % (
        n_fr, mb / n_fr, mb, fr[:, 0].std(), fr[:, 1].std(), fr[:, 2].std(), rng_fr)
else:
    frame_note = 'Frames: none in this run'
json.dump(meta, open(os.path.join(D, 'meta.json'), 'w'), indent=1)

# ---- checks ----
ust, z0, kap = float(summ['ustar_ms']), cfg['wind']['z0_m'], cfg['wind']['kappa']
z = np.array(prof['z']); loglaw = ust / kap * np.log(z / z0)
m = cfg['mound']; ic, jc = int(m['center_x_m'] / dx), int(m['center_y_m'] / dx)
kc = int(kfirst[jc, ic])
lines = ['Upstream mean wind (x < 120 m, all y) vs log law (u* = %.3f m/s, z0 = %.2f m):' % (ust, z0)]
for zz in (1, 3, 5, 9, 19, 39, 79, 159):
    k = int(zz / dx - 0.5); lines.append('  z = %5.1f m: LES %.2f m/s, log law %.2f m/s (%+.0f %%)' % (z[k], prof['u_up'][k], loglaw[k], 100 * (prof['u_up'][k] / loglaw[k] - 1)))
for zz in (1, 5, 9):
    k = int(zz / dx - 0.5)
    lines.append('  crest (mound centre) at %.0f m above the plateau: %.2f m/s; upstream at the same height above ground: %.2f m/s; speed-up %.2f' % (z[k], fmean_u[kc + k, jc, ic], prof['u_up'][k], fmean_u[kc + k, jc, ic] / prof['u_up'][k]))
su_up = np.sqrt(var_u[:, :, :60].reshape(nz, -1).mean(1)); sw_up = np.sqrt(var_w[:, :, :60].reshape(nz, -1).mean(1))
for zz in (5, 19, 39):
    k = int(zz / dx - 0.5); lines.append('  upstream resolved sigma_u / u* = %.2f, sigma_w / u* = %.2f at z = %.0f m (surface-layer reference 2.4-2.5 and 1.25-1.3)' % (su_up[k] / ust, sw_up[k] / ust, z[k]))
neg = (fmean_u[:20] < 0) & ((np.arange(20)[:, None, None] + 0.5) * dx > h[None])
lines.append('  cells with reversed mean flow (u < 0) below 40 m: %d (%.0f m3)' % (neg.sum(), neg.sum() * dx ** 3))
lines.append(frame_note)
lines.append('Web data: mean range (m/s) ' + str(rng_mean) + ', sigma max (m/s) ' + str([r[1] for r in rng_sig]))
for n in ('wind_mean.bin', 'wind_sigma.bin', 'terrain.bin', 'meta.json'):
    lines.append('  %s: %.2f MB' % (n, os.path.getsize(os.path.join(D, n)) / 1e6))
open(os.path.join(here, 'out', 'flow_check.txt'), 'w').write('\n'.join(lines) + '\n'); print('\n'.join(lines))

import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
fig, ax = plt.subplots(3, 1, figsize=(13, 9), constrained_layout=True)
x = (np.arange(nx) + 0.5) * dx; ext = [0, nx * dx, 0, nz * dx]
for a, f, t, cm, vm in ((ax[0], fmean_u[:, jc], 'mean u (m/s), x-z plane through the mound centre', 'viridis', (-1, 9)), (ax[1], np.sqrt(var_w[:, jc]), 'resolved sigma_w (m/s), same plane', 'magma', (0, 1.2))):
    im = a.imshow(f, origin='lower', extent=ext, aspect='auto', cmap=cm, vmin=vm[0], vmax=vm[1]); plt.colorbar(im, ax=a); a.fill_between(x, 0, h[jc], color='0.85'); a.set_ylim(0, 160); a.set_title(t); a.set_ylabel('z (m)')
sl = np.fromfile(os.path.join(run, 'slice_xz.bin'), 'f4').reshape(nz, nx, 3)
im = ax[2].imshow(sl[..., 0], origin='lower', extent=ext, aspect='auto', cmap='viridis', vmin=-1, vmax=9); plt.colorbar(im, ax=ax[2]); ax[2].fill_between(x, 0, h[ny // 2], color='0.85'); ax[2].set_ylim(0, 160)
ax[2].set_title('instantaneous u (m/s) at the end of the run, centre x-z plane'); ax[2].set_xlabel('x (m)'); ax[2].set_ylabel('z (m)')
plt.savefig(os.path.join(here, 'out', 'flow_check.png'), dpi=80)
