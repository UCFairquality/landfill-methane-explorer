"""Prepare a FluidX3D clone (pinned commit dbf0bb5) for the mound run. Nothing from FluidX3D is stored in this folder.

  1. takes the clone's own src/setup.cpp and src/defines.hpp at HEAD,
  2. inserts setup_mound_block.cpp after the benchmark setup,
  3. switches the extensions: TRT (not SRT), FP32 (no FP16S), no BENCHMARK, VOLUME_FORCE, MOVING_BOUNDARIES, SUBGRID,
  4. writes case.txt (paths on this machine; not kept in the repository) into the run directory.

Usage: python prepare_build.py <FluidX3D clone> <run output dir>
Build: MSBuild FluidX3D.sln -p:Configuration=Release -p:Platform=x64 -p:PlatformToolset=v143
Run:   bin/FluidX3D.exe <run output dir>/case.txt
"""
import json, os, re, subprocess, sys
here = os.path.dirname(os.path.abspath(__file__))
clone, out_dir = sys.argv[1], sys.argv[2]
show = lambda f: subprocess.check_output(['git', '-C', clone, 'show', 'HEAD:' + f]).decode('utf-8')
src = show('src/setup.cpp')
blk = open(os.path.join(here, 'setup_mound_block.cpp'), encoding='utf-8').read()
key = "#endif // BENCHMARK\n"
i = src.index(key) + len(key)
open(os.path.join(clone, 'src', 'setup.cpp'), 'w', encoding='utf-8', newline='\n').write(src[:i] + "\n\n\n" + blk + src[i:])
d = show('src/defines.hpp')
for name in ('SRT', 'FP16S', 'BENCHMARK'):
    d, n = re.subn(r'(?m)^#define %s\b' % name, '//#define %s' % name, d); assert n == 1, name
for name in ('TRT', 'VOLUME_FORCE', 'MOVING_BOUNDARIES', 'SUBGRID'):
    d, n = re.subn(r'(?m)^//#define %s\b' % name, '#define %s' % name, d); assert n == 1, name
open(os.path.join(clone, 'src', 'defines.hpp'), 'w', encoding='utf-8', newline='\n').write(d)
cfg = json.load(open(os.path.join(here, '..', '..', 'config.json')))
out = os.path.join(here, '..', 'out')
fwd = lambda p: os.path.abspath(p).replace(os.sep, '/')
os.makedirs(out_dir, exist_ok=True)
case = (f"mound_hdr = {fwd(os.path.join(out, 'mound_hdr.txt'))}\nmound_bin = {fwd(os.path.join(out, 'mound_h.bin'))}\nout_dir = {fwd(out_dir)}\n"
        f"u10 = {cfg['wind']['speed_10m_ms']}\nz0 = {cfg['wind']['z0_m']}\ndt_s = {cfg['run']['dt_s']}\nspinup_s = {cfg['run']['spinup_s']}\n"
        f"avg_s = {cfg['run']['avg_s']}\nsample_dt_s = {cfg['run']['sample_dt_s']}\nseed = {cfg['run']['seed']}\n"
        f"frame_dt_s = {cfg['run'].get('frame_dt_s', 0)}\nn_frames = {cfg['run'].get('n_frames', 0)}\n")
open(os.path.join(out_dir, 'case.txt'), 'w').write(case)
print('prepared', clone, '->', os.path.join(out_dir, 'case.txt'))
