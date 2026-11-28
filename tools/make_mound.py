"""Build the idealized mound heightmap from config.json.

h(x, y) = H * clamp(1 - d / (s * H), 0, 1), where d is the distance outside a rounded-rectangle
plateau and s the side slope (horizontal per vertical); crest and toe are rounded with a Gaussian
of sigma = edge_smoothing_m. Flat ground (h = 0) everywhere else.
Output: tools/out/mound_h.bin (float32, nx*ny, x fastest, cell centres (i+0.5) dx) + mound_hdr.txt.
"""
import json, os, numpy as np
from scipy.ndimage import gaussian_filter
here = os.path.dirname(os.path.abspath(__file__))
cfg = json.load(open(os.path.join(here, '..', 'config.json')))
m, d = cfg['mound'], cfg['domain']
dx, nx, ny = d['dx_m'], d['nx'], d['ny']

def mound_height(x, y, m):
    th = np.radians(m['rotation_deg'])
    xr = (x - m['center_x_m']) * np.cos(th) + (y - m['center_y_m']) * np.sin(th)
    yr = -(x - m['center_x_m']) * np.sin(th) + (y - m['center_y_m']) * np.cos(th)
    rc = m['plateau_corner_radius_m']
    qx = np.abs(xr) - (m['plateau_length_m'] / 2 - rc)
    qy = np.abs(yr) - (m['plateau_width_m'] / 2 - rc)
    dist = np.hypot(np.maximum(qx, 0), np.maximum(qy, 0)) + np.minimum(np.maximum(qx, qy), 0) - rc
    return m['height_m'] * np.clip(1 - np.maximum(dist, 0) / (m['side_slope_H_per_V'] * m['height_m']), 0, 1)

if __name__ == '__main__':
    x = (np.arange(nx) + 0.5) * dx; y = (np.arange(ny) + 0.5) * dx
    X, Y = np.meshgrid(x, y)                     # [ny, nx]
    h = mound_height(X, Y, m)
    h = gaussian_filter(h, m['edge_smoothing_m'] / dx, mode='nearest').astype('f4')
    h[h < 0.02] = 0
    out = os.path.join(here, 'out'); os.makedirs(out, exist_ok=True)
    h.tofile(os.path.join(out, 'mound_h.bin'))
    gy, gx = np.gradient(h, dx); s = np.hypot(gx, gy)
    foot = h > 0.5
    xs = X[foot]; ys = Y[foot]
    zc = (np.arange(1, d['nz_fluid'] + 1) - 0.5) * dx
    n_solid = int((zc[:, None, None] < h[None]).sum())
    with open(os.path.join(out, 'mound_hdr.txt'), 'w') as f:
        f.write(f"Nx = {nx}\nNy = {ny}\nNz_fluid = {d['nz_fluid']}\ndx_m = {dx}\nh_max_m = {h.max():.4f}\nn_solid_mound = {n_solid}\n")
    print(f"h max {h.max():.2f} m; plateau (h > H-0.5) area {(h > m['height_m'] - 0.5).sum() * dx * dx / 1e4:.2f} ha; "
          f"footprint (h > 0.5) area {foot.sum() * dx * dx / 1e4:.2f} ha, bbox x {xs.min():.0f}-{xs.max():.0f}, y {ys.min():.0f}-{ys.max():.0f} m; "
          f"side slope median {np.median(s[(h > 8) & (h < 32)]):.3f}; volume {h.sum() * dx * dx / 1e6:.2f} Mm3; mound solid cells {n_solid}")
