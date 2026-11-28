"""Record the looping landing-page clip from the demo itself.

Each frame is one headless-browser screenshot of demo.html in its panel-free mode, fast-forwarded to a given simulated time
(the simulation is deterministic for a fixed step sequence, so consecutive frames are consistent). The camera makes one full orbit over
the clip length, and the last frames are cross-faded into a pre-roll so the loop closes.

Needs: the local server running (python -m http.server 8765), Microsoft Edge, and ffmpeg (pip install imageio-ffmpeg).
Usage: python tools/make_clip.py <work dir for frames>
Writes img/hero.mp4 and img/hero-poster.jpg.
"""
import math, os, subprocess, sys, shutil, tempfile
from concurrent.futures import ThreadPoolExecutor
from PIL import Image
import imageio_ffmpeg

HERE = os.path.dirname(os.path.abspath(__file__)); SITE = os.path.join(HERE, '..')
WORK = sys.argv[1]; os.makedirs(WORK, exist_ok=True)
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
URL = "http://localhost:8765/demo.html"
W, H, FPS, N, PRE = 1280, 720, 24, 432, 14            # 18 s clip, one full orbit; PRE frames of pre-roll for the cross-fade
T0, DT = 420.0, 0.5                                   # simulated start time and seconds per frame (12x real time)
AZ, EL, DIST, TX, TY = -1.78, 0.30, 900, 680, 560
RATES = '120,40'                                      # kg/h of the two example leaks in the clip (larger than the page default, so the plume reads)


def shot(i):
    out = os.path.join(WORK, 'f%04d.png' % (i + PRE))
    if os.path.exists(out) and os.path.getsize(out) > 10000: return
    ph = 2 * math.pi * i / N
    q = (f"?clean=1&example=1&rates={RATES}&wind=tv&freeze=1&wdt=0.25&warm={T0 + i * DT:.2f}"
         f"&az={AZ + ph:.4f}&el={EL:.4f}&dist={DIST:.1f}&tx={TX}&ty={TY}")
    prof = tempfile.mkdtemp(prefix='edgeclip_')
    try:
        subprocess.run([EDGE, '--headless=new', '--disable-extensions', '--disk-cache-size=1', '--user-data-dir=' + prof, '--enable-gpu',
                        '--ignore-gpu-blocklist', '--use-angle=d3d11', f'--window-size={W},{H}', '--hide-scrollbars',
                        '--virtual-time-budget=20000', '--screenshot=' + out, URL + q],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=240)
    finally:
        shutil.rmtree(prof, ignore_errors=True)


with ThreadPoolExecutor(6) as ex: list(ex.map(shot, range(-PRE, N)))
missing = [i for i in range(N + PRE) if not os.path.exists(os.path.join(WORK, 'f%04d.png' % i))]
if missing: sys.exit('missing frames: %s' % missing[:10])

# loop closure: the last PRE frames fade into the pre-roll (which leads into frame 0)
seq = os.path.join(WORK, 'seq'); os.makedirs(seq, exist_ok=True)
for k in range(N):
    im = Image.open(os.path.join(WORK, 'f%04d.png' % (k + PRE))).convert('RGB')
    j = k - (N - PRE)
    if j >= 0: im = Image.blend(im, Image.open(os.path.join(WORK, 'f%04d.png' % j)).convert('RGB'), (j + 1) / (PRE + 1))
    im.save(os.path.join(seq, 's%04d.png' % k))
img = os.path.join(SITE, 'img'); os.makedirs(img, exist_ok=True)
subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), '-y', '-loglevel', 'error', '-framerate', str(FPS), '-i', os.path.join(seq, 's%04d.png'),
                '-c:v', 'libx264', '-preset', 'slow', '-crf', '27', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an',
                os.path.join(img, 'hero.mp4')], check=True)
Image.open(os.path.join(seq, 's0000.png')).save(os.path.join(img, 'hero-poster.jpg'), quality=84, optimize=True)
print('hero.mp4 %.2f MB, poster %.0f kB' % (os.path.getsize(os.path.join(img, 'hero.mp4')) / 1e6, os.path.getsize(os.path.join(img, 'hero-poster.jpg')) / 1e3))
