// Landfill methane plume explorer. Static page: WebGL2 particles in a precomputed FluidX3D wind field.
// Particle model: wind + Ornstein-Uhlenbeck (Langevin) velocity fluctuations,
// u' <- a u' + sigma sqrt(1 - a^2) N(0,1), a = exp(-dt / T_L), T_L = cTL z / sigma_w, reflection at the ground.
// Wind: the 15-minute mean field, or (optional download) the mean field plus a loop of instantaneous fluctuations.
// World frame: x east (downwind), y north, z up, metres.

const $ = (id) => document.getElementById(id);
const fatal = (msg) => { const f = $('fatal'); f.textContent = msg; f.style.display = 'grid'; throw new Error(msg); };
// interface colours come from the theme tokens in tokens.css / styles.css
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const tok = (name, a = 1) => { const c = document.createElement('canvas'); c.width = c.height = 1; const x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = css(name); x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return [d[0] / 255, d[1] / 255, d[2] / 255, a]; };
const rgb = (c) => `rgb(${c[0] * 255 | 0},${c[1] * 255 | 0},${c[2] * 255 | 0})`;
let C = {};
const toast = (msg) => { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 2600); };
const QS = new URLSearchParams(location.search);

const canvas = $('gl');
const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' });
if (!gl) fatal('This demo needs WebGL2, which this browser or device does not provide.');
if (!gl.getExtension('EXT_color_buffer_float')) fatal('This demo needs floating-point render targets (EXT_color_buffer_float), which this device does not provide.');

// ----------------------------------------------------------------------------------------------- constants
const PPM_PER_KG_M3 = 1e6 / (0.01604 * 40.87);   // kg CH4 per m3 of air -> ppm (25 C, 1 atm); also kg/m2 -> ppm-m
const PIX = 3;                                    // m, density grid
const NEAR_Z = 0.5;                               // m, depth of the near-surface layer used for the walker reading
const MAX_AGE = 420;                              // s
const MAX_SRC = 5;
const DEFAULT_RATE = 25;                          // kg/h for a new source
const SEM_LIMIT = 500;                            // ppm
const C_TL = 0.5, TL_MIN = 0.5, TL_MAX = 20;      // as in the validated particle model
const DENS_TAU = 6;                               // s, averaging time of the density grid
const FOV = 0.62;
// plume and column colours: one cool ramp, so that red stays free for the walking survey
const RAMP = [[0.80, 0.91, 0.98], [0.36, 0.62, 0.94], [0.19, 0.29, 0.74], [0.12, 0.09, 0.38]];
const ramp = (t) => { t = Math.min(Math.max(t, 0), 1) * 3; const i = Math.min(Math.floor(t), 2), f = t - i; return RAMP[i].map((c, k) => c + (RAMP[i + 1][k] - c) * f); };
// aerial map: its own multi-hue scale (pale yellow, green, teal, blue, dark purple) over 10 .. 1 000 ppm-m, log
const ARAMP = [[0.99, 0.91, 0.36], [0.37, 0.79, 0.38], [0.13, 0.57, 0.55], [0.23, 0.32, 0.55], [0.27, 0.05, 0.33]];
const aramp = (t) => { t = Math.min(Math.max(t, 0), 1) * 4; const i = Math.min(Math.floor(t), 3), f = t - i; return ARAMP[i].map((c, k) => c + (ARAMP[i + 1][k] - c) * f); };
const colT = (v) => (Math.log10(Math.max(v, 1e-6)) - 1) / 2;   // 10 .. 1 000 ppm-m -> 0 .. 1

// ----------------------------------------------------------------------------------------------- GL helpers
function shader(type, src) { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fatal('Shader error: ' + gl.getShaderInfoLog(s)); return s; }
function program(vs, fs) {
  const p = gl.createProgram(); gl.attachShader(p, shader(gl.VERTEX_SHADER, vs)); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) fatal('Link error: ' + gl.getProgramInfoLog(p));
  const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, ''); u[name] = gl.getUniformLocation(p, name); }
  return { p, u };
}
function tex2D(w, h, internal, format, type, data, filter) {
  const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return t;
}
function tex3D(w, h, d, data) {
  const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, w, h, d, 0, gl.RGB, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT); gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT); gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE); return t;
}
function fbo(...texs) {
  const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  texs.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
  gl.drawBuffers(texs.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) fatal('Framebuffer not supported on this device.');
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); return f;
}
const bind = (unit, target, t) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, t); };

// ----------------------------------------------------------------------------------------------- matrices (column-major)
const M = {
  persp(fovy, asp, n, f) { const t = 1 / Math.tan(fovy / 2); return [t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, 2 * f * n / (n - f), 0]; },
  look(e, c, up) {
    const z = norm(sub(e, c)), x = norm(cross(up, z)), y = cross(z, x);
    return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, e), -dot(y, e), -dot(z, e), 1];
  },
  mul(a, b) { const o = new Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; },
  inv(m) {
    const a = m, o = new Array(16);
    const b00 = a[0] * a[5] - a[1] * a[4], b01 = a[0] * a[6] - a[2] * a[4], b02 = a[0] * a[7] - a[3] * a[4], b03 = a[1] * a[6] - a[2] * a[5], b04 = a[1] * a[7] - a[3] * a[5], b05 = a[2] * a[7] - a[3] * a[6];
    const b06 = a[8] * a[13] - a[9] * a[12], b07 = a[8] * a[14] - a[10] * a[12], b08 = a[8] * a[15] - a[11] * a[12], b09 = a[9] * a[14] - a[10] * a[13], b10 = a[9] * a[15] - a[11] * a[13], b11 = a[10] * a[15] - a[11] * a[14];
    const det = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
    o[0] = (a[5] * b11 - a[6] * b10 + a[7] * b09) * det; o[1] = (a[2] * b10 - a[1] * b11 - a[3] * b09) * det; o[2] = (a[13] * b05 - a[14] * b04 + a[15] * b03) * det; o[3] = (a[10] * b04 - a[9] * b05 - a[11] * b03) * det;
    o[4] = (a[6] * b08 - a[4] * b11 - a[7] * b07) * det; o[5] = (a[0] * b11 - a[2] * b08 + a[3] * b07) * det; o[6] = (a[14] * b02 - a[12] * b05 - a[15] * b01) * det; o[7] = (a[8] * b05 - a[10] * b02 + a[11] * b01) * det;
    o[8] = (a[4] * b10 - a[5] * b08 + a[7] * b06) * det; o[9] = (a[1] * b08 - a[0] * b10 - a[3] * b06) * det; o[10] = (a[12] * b04 - a[13] * b02 + a[15] * b00) * det; o[11] = (a[9] * b02 - a[8] * b04 - a[11] * b00) * det;
    o[12] = (a[5] * b07 - a[4] * b09 - a[6] * b06) * det; o[13] = (a[0] * b09 - a[1] * b07 + a[2] * b06) * det; o[14] = (a[13] * b01 - a[12] * b03 - a[14] * b00) * det; o[15] = (a[8] * b03 - a[9] * b01 + a[10] * b00) * det;
    return o;
  },
  apply(m, v) { const w = m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15]; return [(m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12]) / w, (m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13]) / w, (m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14]) / w]; },
};
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };

// ----------------------------------------------------------------------------------------------- shaders
const FS_TRI = `#version 300 es
out vec2 vP;
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); vP = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

const COMMON = `
uniform sampler2D uH; uniform highp sampler3D uMean; uniform highp sampler3D uSig; uniform highp sampler3D uFA; uniform highp sampler3D uFB;
uniform vec3 uL; uniform vec3 uLev; uniform float uNK;
uniform vec3 uMeanLo, uMeanSc, uSigSc, uSigFloor, uFLo, uFSc; uniform float uZ0, uFBlend, uTV, uFNK;
float terrainH(vec2 xy) { return textureLod(uH, xy / uL.xy, 0.0).r; }
float levK(float zagl) { return clamp(log(max(zagl - uLev.x, 0.0) / uLev.y + 1.0) / uLev.z, 0.0, uNK - 1.0); }
vec3 windAt(vec3 p, float zagl) {
  float k = levK(zagl); vec2 uv = p.xy / uL.xy;
  vec3 u = textureLod(uMean, vec3(uv, (k + 0.5) / uNK), 0.0).rgb * uMeanSc + uMeanLo;
  if (uTV > 0.5) {                                                          // loop of instantaneous fluctuations (every second level)
    vec3 fc = vec3(uv, (min(k * 0.5, uFNK - 1.0) + 0.5) / uFNK);
    u += mix(textureLod(uFA, fc, 0.0).rgb, textureLod(uFB, fc, 0.0).rgb, uFBlend) * uFSc + uFLo;
  }
  if (zagl < uLev.x) u *= log(max(zagl, 2.0 * uZ0) / uZ0) / log(uLev.x / uZ0);   // log-law reduction below the first level
  return u;
}
vec3 sigmaAt(vec3 p, float zagl) { return max(textureLod(uSig, vec3(p.xy / uL.xy, (levK(zagl) + 0.5) / uNK), 0.0).rgb * uSigSc, uSigFloor); }
`;

const UPDATE_FS = `#version 300 es
precision highp float; precision highp int;
uniform sampler2D uPos, uVel;
uniform int uW, uN, uEmitHead, uEmitCount, uNumSrc; uniform uint uSeed;
uniform float uDt, uMaxAge, uMass, uCTL, uTLmin, uTLmax;
uniform vec4 uSrc[${MAX_SRC}];   // x, y, cumulative share of the total emission, release radius
${COMMON}
layout(location = 0) out vec4 oPos; layout(location = 1) out vec4 oVel;
uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float rand01(inout uint s) { s = pcg(s); return float(s >> 8) * (1.0 / 16777216.0); }
vec2 gauss2(inout uint s) { float a = sqrt(-2.0 * log(max(rand01(s), 1e-7))), b = 6.2831853 * rand01(s); return a * vec2(cos(b), sin(b)); }
void main() {
  ivec2 tc = ivec2(gl_FragCoord.xy); int idx = tc.y * uW + tc.x;
  vec4 P = texelFetch(uPos, tc, 0), V = texelFetch(uVel, tc, 0);
  uint rng = pcg(uint(idx) ^ pcg(uSeed));
  int rel = idx - uEmitHead; if (rel < 0) rel += uN;
  if (rel < uEmitCount && uNumSrc > 0) {                                  // release a new particle in this slot
    float r = rand01(rng); int s = 0;
    for (int i = 0; i < ${MAX_SRC}; i++) { if (i < uNumSrc - 1 && r > uSrc[i].z) s = i + 1; }
    float rad = uSrc[s].w * sqrt(rand01(rng)), th = 6.2831853 * rand01(rng);
    vec2 xy = uSrc[s].xy + rad * vec2(cos(th), sin(th));
    vec3 p = vec3(xy, terrainH(xy) + 0.1);
    vec3 sg = sigmaAt(p, 0.1); vec2 g1 = gauss2(rng), g2 = gauss2(rng);
    oPos = vec4(p, rand01(rng) * uDt); oVel = vec4(g1.x * sg.x, g1.y * sg.y, abs(g2.x) * sg.z, uMass); return;
  }
  if (P.w < 0.0) { oPos = P; oVel = V; return; }                          // empty slot
  float age = P.w + uDt;
  float zagl = max(P.z - terrainH(P.xy), 0.0);
  vec3 sg = sigmaAt(P.xyz, zagl);
  float a = exp(-uDt / clamp(uCTL * max(zagl, 0.5) / max(sg.z, 1e-3), uTLmin, uTLmax)), b = sqrt(max(1.0 - a * a, 0.0));
  vec2 g1 = gauss2(rng), g2 = gauss2(rng);
  vec3 v = a * V.xyz + b * sg * vec3(g1.x, g1.y, g2.x);
  vec3 p = P.xyz + (windAt(P.xyz, zagl) + v) * uDt;
  float h = terrainH(p.xy);
  if (p.z < h) { p.z = 2.0 * h - p.z; v.z = abs(v.z); }                   // reflection at the ground
  if (age > uMaxAge || p.x < 0.0 || p.x > uL.x || p.y < 0.0 || p.y > uL.y || p.z > uL.z - 2.0) age = -1.0;
  oPos = vec4(p, age); oVel = vec4(v, V.w);
}`;

const RAMP_GLSL = `vec3 ramp(float t) { t = clamp(t, 0.0, 1.0) * 3.0;
  vec3 c0 = vec3(${RAMP[0]}), c1 = vec3(${RAMP[1]}), c2 = vec3(${RAMP[2]}), c3 = vec3(${RAMP[3]});
  return t < 1.0 ? mix(c0, c1, t) : (t < 2.0 ? mix(c1, c2, t - 1.0) : mix(c2, c3, t - 2.0)); }`;

const POINT_VS = `#version 300 es
precision highp float; precision highp int;
uniform sampler2D uPos, uDens, uH; uniform mat4 uVP; uniform int uW, uMode; uniform float uPt, uMaxAge, uAlpha; uniform vec3 uL; uniform vec2 uDensL;
out vec4 vCol;
${RAMP_GLSL}
void main() {
  vec4 P = texelFetch(uPos, ivec2(gl_VertexID % uW, gl_VertexID / uW), 0);
  if (P.w < 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
  gl_Position = uVP * vec4(P.xyz, 1.0);
  gl_PointSize = clamp(uPt * 900.0 / gl_Position.w, 1.3, 7.0);
  float t;
  if (uMode == 0) t = 1.0 - P.w / uMaxAge * 1.6;
  else if (uMode == 1) t = (log(max(textureLod(uDens, P.xy / uDensL, 0.0).r, 1e-3)) / 2.302585 - 1.0) / 3.0;
  else t = 1.0 - (P.z - textureLod(uH, P.xy / uL.xy, 0.0).r) / 80.0;
  vCol = vec4(ramp(0.22 + 0.78 * t), uAlpha * (0.60 + 0.40 * clamp(t, 0.0, 1.0)) * smoothstep(1.0, 0.9, P.w / uMaxAge));
}`;
const POINT_FS = `#version 300 es
precision mediump float; in vec4 vCol; out vec4 o;
void main() { vec2 d = gl_PointCoord - 0.5; float r = dot(d, d); if (r > 0.25) discard; o = vec4(vCol.rgb, vCol.a * smoothstep(0.25, 0.08, r)); }`;

const SPLAT_VS = `#version 300 es
precision highp float; precision highp int;
uniform sampler2D uPos, uVel, uH; uniform int uW; uniform vec3 uL; uniform vec2 uDensL; uniform float uGain, uPix, uNearZ;
out vec4 vVal;
void main() {
  ivec2 tc = ivec2(gl_VertexID % uW, gl_VertexID / uW); vec4 P = texelFetch(uPos, tc, 0);
  if (P.w < 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
  float m = texelFetch(uVel, tc, 0).w, zagl = P.z - textureLod(uH, P.xy / uL.xy, 0.0).r;
  float col = m / (uPix * uPix) * ${PPM_PER_KG_M3.toFixed(1)};             // ppm-m contributed to this pixel
  vVal = vec4(col, zagl < uNearZ ? col / uNearZ : 0.0, 0.0, 0.0) * uGain;  // G: ppm averaged over the near-surface layer
  gl_Position = vec4(P.xy / uDensL * 2.0 - 1.0, 0.0, 1.0); gl_PointSize = 1.0;
}`;
const SPLAT_FS = `#version 300 es
precision highp float; in vec4 vVal; out vec4 o; void main() { o = vVal; }`;
const FLAT_FS = `#version 300 es
precision highp float; out vec4 o; void main() { o = vec4(1.0); }`;
const SKY_FS = `#version 300 es
precision highp float; in vec2 vP; uniform vec3 uLow, uHigh; out vec4 o; void main() { o = vec4(mix(uLow, uHigh, smoothstep(0.45, 1.0, vP.y)), 1.0); }`;

// Terrain: the idealized mound dressed as a closed landfill cell. Everything below is procedural decoration on the same
// height field the flow simulation used: grass and soil cover, benches, let-down channels, a haul road and a perimeter road.
const TERRAIN_VS = `#version 300 es
precision highp float; layout(location = 0) in vec2 aUV; uniform sampler2D uH; uniform mat4 uVP; uniform vec3 uL; out vec2 vUV; out float vH;
void main() { vUV = aUV; vH = textureLod(uH, aUV, 0.0).r; gl_Position = uVP * vec4(aUV * uL.xy, vH, 1.0); }`;
const TERRAIN_FS = `#version 300 es
precision highp float; in vec2 vUV; in float vH; uniform sampler2D uH; uniform vec3 uL; uniform vec4 uMc, uMs; uniform float uHm; out vec4 o;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y); }
float fbm(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
float band(float d, float halfW) { return 1.0 - smoothstep(halfW, halfW + 1.5, abs(d)); }
void main() {
  vec2 w = vUV * uL.xy, d = w - uMc.xy, r = vec2(d.x * uMc.z + d.y * uMc.w, -d.x * uMc.w + d.y * uMc.z);   // r: mound frame
  vec2 q = abs(r) - uMs.xy; float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uMs.z, toe = uMs.w;   // distance outside the plateau edge
  float n1 = fbm(w / 45.0), n2 = fbm(w / 7.0), n3 = vnoise(w / 1.7), n4 = fbm(w / 120.0 + 3.0);
  vec3 grass = mix(vec3(0.33, 0.44, 0.21), vec3(0.48, 0.55, 0.27), smoothstep(0.3, 0.7, n1));
  grass = mix(grass, vec3(0.64, 0.61, 0.37), smoothstep(0.52, 0.78, n4) * 0.55) * (0.86 + 0.28 * n2) * (0.93 + 0.14 * n3);
  vec3 field = mix(grass, vec3(0.60, 0.64, 0.40), 0.38);
  vec3 soil = vec3(0.60, 0.50, 0.37) * (0.84 + 0.32 * n2) * (0.95 + 0.05 * sin(r.y * 2.1 + 7.0 * n1));
  vec3 gravel = vec3(0.76, 0.73, 0.66) * (0.90 + 0.20 * n3);
  float onM = smoothstep(toe + 3.0, toe - 5.0, sd), plateau = smoothstep(5.0, -6.0, sd), slope = onM * (1.0 - plateau);
  vec3 c = mix(field, grass, onM);
  c = mix(c, soil, plateau * smoothstep(0.40, 0.60, fbm(w / 60.0 + 9.0) + 0.35 * smoothstep(-30.0, 90.0, r.x)) * 0.9);   // bare cover soil on part of the top
  float hb = vH / uHm * 4.0;
  c = mix(c, gravel * 0.94, (1.0 - smoothstep(0.018, 0.034, abs(fract(hb + 0.5) - 0.5))) * step(0.5, hb) * step(hb, 3.5) * slope * 0.6);   // benches
  c = mix(c, vec3(0.80, 0.80, 0.77), band((fract(r.x / 95.0 + 0.5) - 0.5) * 95.0, 0.5) * step(abs(r.x), uMs.x) * slope * 0.7);        // let-down channels
  c = mix(c, soil * 1.12, band(sd - (toe - (r.x + uMs.x * 0.9) * toe / (uMs.x * 1.6)), 3.2) * step(r.y, 0.0) * slope * 0.9);            // haul road up the south side
  c = mix(c, gravel, band(sd - (toe + 11.0), 3.4));                                                                                   // perimeter road
  c = mix(c, gravel, band(w.x - (uMc.x - 150.0), 3.4) * step(w.y, uMc.y) * step(toe + 11.0, sd));                                    // access road
  vec2 e = 3.0 / uL.xy;
  float hx = texture(uH, vUV + vec2(e.x, 0.0)).r - texture(uH, vUV - vec2(e.x, 0.0)).r, hy = texture(uH, vUV + vec2(0.0, e.y)).r - texture(uH, vUV - vec2(0.0, e.y)).r;
  vec3 n = normalize(vec3(-hx / 6.0 * 2.4 + (n2 - 0.5) * 0.10, -hy / 6.0 * 2.4 + (n3 - 0.5) * 0.08, 1.0));   // relief exaggerated for shading only
  float diff = clamp(dot(n, normalize(vec3(-0.70, 0.30, 0.50))), 0.0, 1.0);
  c *= (0.58 + 0.68 * diff) * (0.94 + 0.12 * vH / uHm);
  c *= 1.0 - 0.10 * exp(-abs(sd - toe) / 9.0);                                                                                        // slight darkening at the toe
  vec2 dEdge = min(vUV, 1.0 - vUV) * uL.xy;
  o = vec4(c, smoothstep(0.0, 110.0, min(dEdge.x, dEdge.y)));
}`;

const LINE_VS = `#version 300 es
precision highp float; layout(location = 0) in vec3 aP; layout(location = 1) in vec3 aQ; layout(location = 2) in float aSide; layout(location = 3) in vec4 aCol; layout(location = 4) in float aWidth;
uniform mat4 uVP; uniform vec2 uView; out vec4 vCol;
void main() {
  vec4 p = uVP * vec4(aP, 1.0), q = uVP * vec4(aQ, 1.0);
  vec2 d = (q.xy / max(q.w, 1e-4) - p.xy / max(p.w, 1e-4)) * uView; float l = length(d); d = l > 1e-5 ? d / l : vec2(1.0, 0.0);
  vec2 nrm = vec2(-d.y, d.x) * aSide * aWidth / uView;
  gl_Position = vec4(p.xy + nrm * p.w, p.z - 0.0008 * p.w, p.w); vCol = aCol;
}`;
const COLOR_FS = `#version 300 es
precision mediump float; in vec4 vCol; out vec4 o; void main() { o = vCol; }`;
const SPRITE_VS = `#version 300 es
precision highp float; layout(location = 0) in vec3 aP; layout(location = 1) in vec4 aCol; layout(location = 2) in float aSize; uniform mat4 uVP; uniform float uPxPerM; out vec4 vCol;
void main() { gl_Position = uVP * vec4(aP, 1.0); gl_PointSize = uPxPerM > 0.0 ? max(aSize * uPxPerM / gl_Position.w, 1.5) : aSize; if (uPxPerM <= 0.0) gl_Position.z -= 0.001 * gl_Position.w; vCol = aCol; }`;
const SPRITE_FS = `#version 300 es
precision mediump float; in vec4 vCol; out vec4 o;
void main() { vec2 d = gl_PointCoord - 0.5; float r = length(d); if (r > 0.5) discard; vec3 c = r > 0.34 ? vec3(1.0) : vCol.rgb; o = vec4(c, vCol.a); }`;
const BLOB_FS = `#version 300 es
precision mediump float; in vec4 vCol; out vec4 o;
void main() { vec2 d = gl_PointCoord - 0.5; float r = length(d); if (r > 0.5) discard;
  float l = 0.72 + 0.50 * dot(normalize(vec3(d.x * 2.0, -d.y * 2.0, 0.7)), normalize(vec3(-0.6, 0.55, 0.6)));
  o = vec4(vCol.rgb * l, vCol.a * smoothstep(0.5, 0.42, r)); }`;

// ----------------------------------------------------------------------------------------------- state
const S = { sources: [], paused: false, simTime: 0, speed: 12, mode: 1, emitHead: 0, emitAcc: 0, step: 0, W: 512, cur: 0, densDirty: 0, tv: false };
const cam = { target: [760, 560, 12], dist: 1180, az: -1.83, el: 0.50 };
const CAM0 = { target: [...cam.target], dist: cam.dist, az: cam.az, el: cam.el };
const CLEAN = !!QS.get('clean');                                            // scene only, no panels: used to record the landing-page clip
for (const [k, f] of [['az', (v) => (cam.az = v)], ['el', (v) => (cam.el = v)], ['dist', (v) => (cam.dist = v)], ['tx', (v) => (cam.target[0] = v)], ['ty', (v) => (cam.target[1] = v)]]) if (QS.get(k) !== null && isFinite(+QS.get(k))) f(+QS.get(k));
let meta, Hgrid, T = {}, P = {}, part = null, dens = null, VP, VPinv, eye;
const frames = { state: 'none', tex: [], n: 0 };                          // none | loading | ready

async function load() {
  const get = async (f, kind) => { const r = await fetch('data/' + f); if (!r.ok) throw new Error(f + ': HTTP ' + r.status); return kind === 'json' ? r.json() : r.arrayBuffer(); };
  let mean, sig, terr;
  try { [meta, terr, mean, sig] = await Promise.all([get('meta.json', 'json'), get('terrain.bin'), get('wind_mean.bin'), get('wind_sigma.bin')]); }
  catch (e) { fatal('Could not load the wind data (' + e.message + '). Serve this folder over http; it does not run from file://.'); }
  const t = meta.terrain, h16 = new Uint16Array(terr); Hgrid = new Float32Array(h16.length);
  for (let i = 0; i < h16.length; i++) Hgrid[i] = h16[i] / 65535 * t.h_max_m;
  T.h = tex2D(t.nx, t.ny, gl.R16F, gl.RED, gl.FLOAT, Hgrid, gl.LINEAR);
  T.mean = tex3D(meta.nx, meta.ny, meta.nk, new Uint8Array(mean));
  T.sig = tex3D(meta.sigma_nx, meta.sigma_ny, meta.nk, new Uint8Array(sig));
  T.zero = tex3D(1, 1, 1, new Uint8Array([0, 0, 0]));
  $('windTxt').textContent = meta.wind.speed_10m_ms + ' m/s at 10 m';
}
// optional download: a loop of instantaneous wind fluctuations (one small file per frame)
async function loadFrames() {
  const f = meta.frames; if (!f || frames.state !== 'none') return;
  frames.state = 'loading'; const note = $('windNote'); let done = 0;
  try {
    for (let i = 0; i < f.n; i++) {
      const r = await fetch(`data/frames/f${String(i).padStart(2, '0')}.bin`); if (!r.ok) throw new Error('HTTP ' + r.status);
      frames.tex.push(tex3D(f.nx, f.ny, f.nk, new Uint8Array(await r.arrayBuffer()))); done++;
      note.textContent = `Downloading the time-varying wind, ${Math.round(done / f.n * 100)} %`;
    }
    frames.n = f.n; frames.state = 'ready';
  } catch (e) { frames.tex.forEach((t) => gl.deleteTexture(t)); frames.tex = []; frames.state = 'none'; note.textContent = 'The time-varying wind could not be downloaded (' + e.message + ').'; throw e; }
}
async function setWind(tv) {
  if (tv && frames.state === 'none') { try { await loadFrames(); } catch (e) { tv = false; } }
  if (tv && frames.state !== 'ready') return;
  S.tv = tv; $('windMean').setAttribute('aria-pressed', String(!tv)); $('windTV').setAttribute('aria-pressed', String(tv));
  if (frames.state !== 'none' || !tv) $('windNote').textContent = tv
    ? `Wind changes in time (a ${meta.frames.n * meta.frames.dt_s} s loop), so plumes meander and readings come and go.`
    : (meta.frames ? `Mean wind, the 15-minute average. Time-varying wind is a one-time ${meta.frames.mb} MB download.` : 'Mean wind, the 15-minute average.');
}

function heightAt(x, y) {
  const t = meta.terrain, gx = Math.min(Math.max(x / t.dx_m - 0.5, 0), t.nx - 1.001), gy = Math.min(Math.max(y / t.dx_m - 0.5, 0), t.ny - 1.001);
  const i = Math.floor(gx), j = Math.floor(gy), fx = gx - i, fy = gy - j, a = i + j * t.nx;
  return (Hgrid[a] * (1 - fx) + Hgrid[a + 1] * fx) * (1 - fy) + (Hgrid[a + t.nx] * (1 - fx) + Hgrid[a + t.nx + 1] * fx) * fy;
}

function setCommon(pr) {
  const u = pr.u, f = meta.frames, tv = S.tv && frames.state === 'ready';
  let fa = T.zero, fb = T.zero, blend = 0;
  if (tv) { const ph = (S.simTime / f.dt_s) % f.n, i = Math.floor(ph); fa = frames.tex[i]; fb = frames.tex[(i + 1) % f.n]; blend = ph - i; }
  bind(2, gl.TEXTURE_2D, T.h); bind(3, gl.TEXTURE_3D, T.mean); bind(4, gl.TEXTURE_3D, T.sig); bind(5, gl.TEXTURE_3D, fa); bind(6, gl.TEXTURE_3D, fb);
  gl.uniform1i(u.uH, 2); gl.uniform1i(u.uMean, 3); gl.uniform1i(u.uSig, 4); gl.uniform1i(u.uFA, 5); gl.uniform1i(u.uFB, 6);
  gl.uniform3f(u.uL, meta.lx_m, meta.ly_m, meta.lz_m); gl.uniform3f(u.uLev, meta.levels.z_first_m, meta.levels.A_m, meta.levels.B); gl.uniform1f(u.uNK, meta.nk);
  const mr = meta.mean_range_ms, sr = meta.sigma_range_ms, sf = meta.sigma_floor_ms || [0.3, 0.3, 0.2];
  gl.uniform3f(u.uMeanLo, mr[0][0], mr[1][0], mr[2][0]); gl.uniform3f(u.uMeanSc, mr[0][1] - mr[0][0], mr[1][1] - mr[1][0], mr[2][1] - mr[2][0]);
  gl.uniform1f(u.uZ0, meta.wind.z0_m); gl.uniform1f(u.uTV, tv ? 1 : 0); gl.uniform1f(u.uFBlend, blend);
  if (tv) {                                                                // the eddies are in the wind itself: only a reduced random part is left
    const fr = f.range_ms, k = f.sigma_scale;
    gl.uniform3f(u.uFLo, fr[0][0], fr[1][0], fr[2][0]); gl.uniform3f(u.uFSc, fr[0][1] - fr[0][0], fr[1][1] - fr[1][0], fr[2][1] - fr[2][0]); gl.uniform1f(u.uFNK, f.nk);
    gl.uniform3f(u.uSigSc, 0, 0, 0); gl.uniform3f(u.uSigFloor, sf[0] * k, sf[1] * k, sf[2] * k);
  } else {
    gl.uniform3f(u.uFLo, 0, 0, 0); gl.uniform3f(u.uFSc, 0, 0, 0); gl.uniform1f(u.uFNK, 1);
    gl.uniform3f(u.uSigSc, sr[0][1], sr[1][1], sr[2][1]); gl.uniform3f(u.uSigFloor, sf[0], sf[1], sf[2]);
  }
}

function makeParticles(W) {
  if (part) { part.tex.flat().forEach((t) => gl.deleteTexture(t)); part.fb.forEach((f) => gl.deleteFramebuffer(f)); }
  const init = new Float32Array(W * W * 4).fill(-1);
  const mk = () => [tex2D(W, W, gl.RGBA32F, gl.RGBA, gl.FLOAT, init, gl.NEAREST), tex2D(W, W, gl.RGBA32F, gl.RGBA, gl.FLOAT, null, gl.NEAREST)];
  const tex = [mk(), mk()];
  part = { W, N: W * W, tex, fb: [fbo(...tex[0]), fbo(...tex[1])] };
  S.W = W; S.cur = 0; S.emitHead = 0; S.emitAcc = 0;
}
function makeDensity() {
  const w = Math.ceil(meta.lx_m / PIX), h = Math.ceil(meta.ly_m / PIX);
  const f32 = !!gl.getExtension('EXT_float_blend') && !!gl.getExtension('OES_texture_float_linear');
  const t = f32 ? tex2D(w, h, gl.RGBA32F, gl.RGBA, gl.FLOAT, null, gl.LINEAR) : tex2D(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, null, gl.LINEAR);
  dens = { w, h, tex: t, fb: fbo(t), cpu: new Float32Array(w * h * 4), px1: new Float32Array(4) };
  clearDensity();
}
function clearDensity() { gl.bindFramebuffer(gl.FRAMEBUFFER, dens.fb); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.bindFramebuffer(gl.FRAMEBUFFER, null); dens.cpu.fill(0); }

// ----------------------------------------------------------------------------------------------- simulation step
function simStep(dt) {
  const N = part.N, emitRate = N / MAX_AGE;                                // particles per simulated second
  const qTot = S.sources.reduce((a, s) => a + s.q, 0) / 3600;               // kg/s
  let count = 0;
  if (S.sources.length) { S.emitAcc += emitRate * dt; count = Math.floor(S.emitAcc); S.emitAcc -= count; }
  const src = new Float32Array(MAX_SRC * 4); let cum = 0;
  S.sources.forEach((s, i) => { cum += s.q / 3600 / qTot; src.set([s.x, s.y, cum, 1.5], i * 4); });
  const a = S.cur, b = 1 - a;
  gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, part.fb[b]); gl.viewport(0, 0, part.W, part.W);
  gl.useProgram(P.update.p); const u = P.update.u;
  bind(0, gl.TEXTURE_2D, part.tex[a][0]); bind(1, gl.TEXTURE_2D, part.tex[a][1]); gl.uniform1i(u.uPos, 0); gl.uniform1i(u.uVel, 1);
  setCommon(P.update);
  gl.uniform1i(u.uW, part.W); gl.uniform1i(u.uN, N); gl.uniform1i(u.uEmitHead, S.emitHead); gl.uniform1i(u.uEmitCount, count); gl.uniform1i(u.uNumSrc, S.sources.length);
  gl.uniform1ui(u.uSeed, (S.step * 2654435761) >>> 0); gl.uniform1f(u.uDt, dt); gl.uniform1f(u.uMaxAge, MAX_AGE); gl.uniform1f(u.uMass, qTot / emitRate);
  gl.uniform1f(u.uCTL, C_TL); gl.uniform1f(u.uTLmin, TL_MIN); gl.uniform1f(u.uTLmax, TL_MAX); gl.uniform4fv(u.uSrc, src);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  S.cur = b; S.emitHead = (S.emitHead + count) % N; S.step++; S.simTime += dt;

  // density grid: exponential running mean of the column (R, ppm-m) and the near-surface layer (G, ppm)
  const k = Math.exp(-dt / DENS_TAU);
  gl.bindFramebuffer(gl.FRAMEBUFFER, dens.fb); gl.viewport(0, 0, dens.w, dens.h); gl.enable(gl.BLEND);
  gl.blendColor(k, k, k, k); gl.blendFunc(gl.ZERO, gl.CONSTANT_COLOR); gl.useProgram(P.flat.p); gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.blendFunc(gl.ONE, gl.ONE); gl.useProgram(P.splat.p); const su = P.splat.u;
  bind(0, gl.TEXTURE_2D, part.tex[b][0]); bind(1, gl.TEXTURE_2D, part.tex[b][1]); bind(2, gl.TEXTURE_2D, T.h);
  gl.uniform1i(su.uPos, 0); gl.uniform1i(su.uVel, 1); gl.uniform1i(su.uH, 2); gl.uniform1i(su.uW, part.W);
  gl.uniform3f(su.uL, meta.lx_m, meta.ly_m, meta.lz_m); gl.uniform2f(su.uDensL, dens.w * PIX, dens.h * PIX); gl.uniform1f(su.uGain, 1 - k); gl.uniform1f(su.uPix, PIX); gl.uniform1f(su.uNearZ, NEAR_Z);
  gl.drawArrays(gl.POINTS, 0, N);
  gl.disable(gl.BLEND); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}
function readSurface(x, y) {                                                // near-surface ppm at one point (one-pixel read-back)
  const i = Math.min(Math.max(Math.floor(x / PIX), 0), dens.w - 1), j = Math.min(Math.max(Math.floor(y / PIX), 0), dens.h - 1);
  gl.bindFramebuffer(gl.FRAMEBUFFER, dens.fb); gl.readPixels(i, j, 1, 1, gl.RGBA, gl.FLOAT, dens.px1); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return dens.px1[1];
}

// ----------------------------------------------------------------------------------------------- geometry buffers
const GEO = {};
function makeTerrainMesh() {
  const nx = 400, ny = 280, v = new Float32Array((nx + 1) * (ny + 1) * 2), idx = new Uint32Array(nx * ny * 6);
  for (let j = 0, k = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) { v[k++] = i / nx; v[k++] = j / ny; }
  for (let j = 0, k = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const a = i + j * (nx + 1), b = a + nx + 1; idx.set([a, a + 1, b, a + 1, b + 1, b], k); k += 6; }
  const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.bindVertexArray(null); GEO.terrain = { vao, n: idx.length };
}
function dynMesh(stride, layout) {                                          // layout: [[loc, size, offset], ...] in floats
  const vao = gl.createVertexArray(), buf = gl.createBuffer(); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  layout.forEach(([loc, size, off]) => { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, off * 4); });
  gl.bindVertexArray(null); return { vao, buf, n: 0, stride };
}
function setMesh(m, arr) { gl.bindBuffer(gl.ARRAY_BUFFER, m.buf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.DYNAMIC_DRAW); m.n = arr.length / m.stride; }
function pushSeg(out, a, b, col, w) { for (const [p, q, s] of [[a, b, 1], [a, b, -1], [b, a, 1], [a, b, 1], [b, a, 1], [b, a, -1]]) out.push(p[0], p[1], p[2], q[0], q[1], q[2], s, col[0], col[1], col[2], col[3], w); }

// ----------------------------------------------------------------------------------------------- mound outline, scenery, survey route
function moundFrame() { const m = meta.mound, th = m.rotation_deg * Math.PI / 180; return { m, c: Math.cos(th), s: Math.sin(th) }; }
function toWorld(xr, yr) { const { m, c, s } = moundFrame(); return [m.center_x_m + xr * c - yr * s, m.center_y_m + xr * s + yr * c]; }
function toMound(x, y) { const { m, c, s } = moundFrame(), dx = x - m.center_x_m, dy = y - m.center_y_m; return [dx * c + dy * s, -dx * s + dy * c]; }
function sdMound(xr, yr) {                                                  // distance outside the plateau edge (mound frame)
  const m = meta.mound, rc = m.plateau_corner_radius_m, qx = Math.abs(xr) - (m.plateau_length_m / 2 - rc), qy = Math.abs(yr) - (m.plateau_width_m / 2 - rc);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rc;
}
const toeDist = () => meta.mound.side_slope_H_per_V * meta.mound.height_m;
function outline(dist) {                                                    // polygon at a given distance outside the plateau edge
  const m = meta.mound, rc = m.plateau_corner_radius_m, a = m.plateau_length_m / 2 - rc, b = m.plateau_width_m / 2 - rc, r = rc + dist, pts = [];
  [[a, b, 0], [-a, b, 90], [-a, -b, 180], [a, -b, 270]].forEach(([cx, cy, a0]) => { for (let t = 0; t <= 90; t += 6) { const an = (a0 + t) * Math.PI / 180; pts.push(toWorld(cx + r * Math.cos(an), cy + r * Math.sin(an))); } });
  return pts;
}
function buildScenery() {                                                   // trees around the site and gas wellheads on the mound (decoration only)
  let seed = 7; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [], toe = toeDist(), m = meta.mound;
  for (let i = 0; i < 5200; i++) {
    const x = 25 + rnd() * (meta.lx_m - 50), y = 25 + rnd() * (meta.ly_m - 50), [xr, yr] = toMound(x, y), sd = sdMound(xr, yr);
    const clump = Math.sin(x / 71 + 1.3) * Math.cos(y / 53 - 0.4) + 0.6 * Math.sin((x + 2 * y) / 37) + 0.9 * Math.exp(-Math.min(y, meta.ly_m - y) / 60);
    if (sd < toe + 26 || clump < 0.55 || (Math.abs(x - (m.center_x_m - 150)) < 11 && y < m.center_y_m)) continue;
    if (rnd() < 0.45) continue;
    const s = 5 + rnd() * 5, g = 0.75 + rnd() * 0.5;
    out.push(x, y, s * 0.45, 0.17 * g, 0.31 * g, 0.15 * g, 1, s);
  }
  for (let xr = -260; xr <= 260; xr += 65) for (let yr = -195; yr <= 195; yr += 65) {
    if (sdMound(xr, yr) > toe - 24) continue; const [x, y] = toWorld(xr, yr); out.push(x, y, heightAt(x, y) + 1.3, 0.90, 0.90, 0.87, 1, 3.2);
  }
  setMesh(GEO.scenery, out);
}
const route = { pts: [], read: null, len: 0, pos: 0, on: false, done: false, dirty: true, hits: 0, max: 0, spacing: 30 };
function buildRoute(spacing) {
  const m = meta.mound, toe = toeDist() - 3, half = m.plateau_width_m / 2 + toe, pts = [];
  let dir = 1;
  for (let yr = -half + spacing / 2; yr <= half; yr += spacing) {
    let x0 = null, x1 = null;
    for (let xr = -400; xr <= 400; xr += 1) if (sdMound(xr, yr) <= toe) { if (x0 === null) x0 = xr; x1 = xr; }
    if (x0 === null) continue;
    const a = dir > 0 ? x0 : x1, b = dir > 0 ? x1 : x0, last = pts.length ? pts[pts.length - 1] : null, start = [a, yr];
    if (last) { const n = Math.ceil(Math.hypot(start[0] - last[0], start[1] - last[1]) / 2); for (let i = 1; i < n; i++) pts.push([last[0] + (start[0] - last[0]) * i / n, last[1] + (start[1] - last[1]) * i / n]); }
    const n = Math.ceil(Math.abs(b - a) / 2); for (let i = 0; i <= n; i++) pts.push([a + (b - a) * i / n, yr]);
    dir = -dir;
  }
  route.pts = pts.map(([xr, yr]) => { const [x, y] = toWorld(xr, yr); return [x, y, heightAt(x, y) + 0.4]; });
  route.len = 0; for (let i = 1; i < route.pts.length; i++) route.len += Math.hypot(route.pts[i][0] - route.pts[i - 1][0], route.pts[i][1] - route.pts[i - 1][1]);
  route.read = new Float32Array(route.pts.length).fill(NaN); route.pos = 0; route.done = false; route.dirty = true; route.hits = 0;
}
function routeStats() {
  let hits = 0, hot = false, walked = 0;
  for (let i = 0; i < route.read.length; i++) { const r = route.read[i]; if (!(r >= 0)) break; walked = i; const h = r >= SEM_LIMIT; if (h && !hot) hits++; hot = h; }
  route.hits = hits; return { hits, walkedKm: walked * route.len / Math.max(route.pts.length - 1, 1) / 1000 };
}
// path colour by the reading (log scale): dark grey at or below 5 ppm, amber near 80 ppm, orange just under the limit;
// red is used only at 500 ppm and above, so a red stretch always counts as a location above the limit
function routeColor(r) {
  if (r >= SEM_LIMIT) return C.hot;
  const t = Math.min(Math.max(Math.log10(Math.max(r, 1e-3) / 5) / 2, 0), 1), a = t < 0.6 ? C.low : C.mid, b = t < 0.6 ? C.mid : C.high, f = t < 0.6 ? t / 0.6 : (t - 0.6) / 0.4;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, 1];
}
function rebuildRouteMesh() {
  if (!route.read) { route.dirty = false; return; }
  const out = [], R = C.hot, U = C.unwalked, dpr = Math.min(window.devicePixelRatio || 1, 2);
  for (let i = 1; i < route.pts.length; i++) { const r = route.read[i]; pushSeg(out, route.pts[i - 1], route.pts[i], !(r >= 0) ? U : routeColor(r), !(r >= 0) ? 0.8 : (r >= SEM_LIMIT ? 5.0 : (r > 5 ? 3.6 : 2.2))); }
  setMesh(GEO.route, out); route.dirty = false;
  const marks = [];                                                         // one marker per stretch of path above the limit
  for (let i = 0, a = -1; i <= route.read.length; i++) { const hot = i < route.read.length && route.read[i] >= SEM_LIMIT; if (hot && a < 0) a = i; if (!hot && a >= 0) { const p = route.pts[(a + i - 1) >> 1]; marks.push(p[0], p[1], p[2] + 1.5, ...R, 15 * dpr); a = -1; } }
  setMesh(GEO.hits, marks);
}
function placeLabels() {                                                    // numbered badges: the same numbers as the list and the aerial map
  const box = $('labels'); while (box.children.length < S.sources.length) { const d = document.createElement('span'); d.className = 'pinlabel'; box.appendChild(d); }
  [...box.children].forEach((d, i) => {
    const s = S.sources[i]; if (!s) { d.hidden = true; return; }
    const p = [s.x, s.y, heightAt(s.x, s.y) + 16], w = VP[3] * p[0] + VP[7] * p[1] + VP[11] * p[2] + VP[15];
    if (w <= 0) { d.hidden = true; return; }
    const nx = (VP[0] * p[0] + VP[4] * p[1] + VP[8] * p[2] + VP[12]) / w, ny = (VP[1] * p[0] + VP[5] * p[1] + VP[9] * p[2] + VP[13]) / w;
    d.hidden = false; d.textContent = i + 1; d.style.transform = `translate(${((nx * 0.5 + 0.5) * canvas.clientWidth).toFixed(1)}px, ${((0.5 - ny * 0.5) * canvas.clientHeight).toFixed(1)}px) translate(-50%, -50%)`;
  });
}
function rebuildSourceMesh() {
  const lines = [], pts = [], K = C.pin, dpr = Math.min(window.devicePixelRatio || 1, 2);
  S.sources.forEach((s) => { const z = heightAt(s.x, s.y); pushSeg(lines, [s.x, s.y, z], [s.x, s.y, z + 16], K, 2.2); pts.push(s.x, s.y, z + 16, ...K, 15 * dpr); });
  setMesh(GEO.pins, lines); setMesh(GEO.heads, pts);
}

// ----------------------------------------------------------------------------------------------- UI
const rateFromSlider = (v) => { const q = Math.pow(10, 0.3 + 2.0 * v), s = q < 20 ? 1 : 5; return Math.round(q / s) * s; };   // 2 .. 200 kg/h
const sliderFromRate = (q) => (Math.log10(q) - 0.3) / 2;
function updateTotal() { $('totalOut').textContent = S.sources.reduce((a, s) => a + s.q, 0) + ' kg/h'; $('clear').disabled = !S.sources.length; }
function renderSources() {
  const ul = $('sources'); ul.innerHTML = '';
  if (!S.sources.length) {                                                  // empty state: the instruction, and a quiet way to load an example
    const li = document.createElement('li'), b = document.createElement('button'); li.className = 'empty'; b.type = 'button'; b.id = 'example'; b.className = 'textlink'; b.textContent = 'load an example';
    b.onclick = () => loadExample(); li.append('No source yet. Click the mound to add one, or ', b, '.'); ul.appendChild(li);
  }
  S.sources.forEach((s, i) => {
    const li = document.createElement('li'), lab = document.createElement('label'), sl = document.createElement('input'), out = document.createElement('output'), b = document.createElement('button');
    lab.textContent = `Source ${i + 1}`; lab.className = 'num'; lab.htmlFor = sl.id = `src${i}`; sl.type = 'range'; sl.min = 0; sl.max = 1; sl.step = 0.001; sl.value = sliderFromRate(s.q);
    out.textContent = s.q + ' kg/h'; out.htmlFor = sl.id;
    sl.addEventListener('input', () => { s.q = rateFromSlider(+sl.value); out.textContent = s.q + ' kg/h'; updateTotal(); });
    b.type = 'button'; b.className = 'icon'; b.textContent = '×'; b.setAttribute('aria-label', `Remove source ${i + 1}`);
    b.onclick = () => { S.sources.splice(i, 1); renderSources(); rebuildSourceMesh(); };
    li.append(lab, sl, out, b); ul.appendChild(li);
  });
  updateTotal();
}
function addSource(x, y, q) {
  if (S.sources.length >= MAX_SRC) { toast(`At most ${MAX_SRC} sources. Remove one first.`); return; }
  S.sources.push({ x, y, q }); renderSources(); rebuildSourceMesh();
}
function resetPlume() { makeParticles(S.W); clearDensity(); }
function walkSummary() { const st = routeStats(); return `${st.hits} location${st.hits === 1 ? '' : 's'} above 500 ppm, highest reading ${Math.round(route.max).toLocaleString('en-US')} ppm`; }
function startWalk() {
  if (route.on && route.read && route.read[0] >= 0) S.prevWalk = `Previous walk at ${route.spacing} m spacing${route.done ? '' : ' (stopped early)'}: ${walkSummary()}.`;
  buildRoute(+$('spacing').value); route.spacing = +$('spacing').value; route.max = 0; route.on = true; $('walk').textContent = 'Restart walk'; $('prevWalk').textContent = S.prevWalk || '';
}
function loadExample(ask) {
  if (ask === true && S.sources.length && !confirm('Replace the leaks you placed with the two example leaks?')) return;
  S.sources = []; resetPlume();
  const [x1, y1] = toWorld(-95, 12), [x2, y2] = toWorld(60, -115);
  const rq = (QS.get('rates') || '').split(',').map(Number);
  addSource(x1, y1, rq[0] > 0 ? rq[0] : 60); addSource(x2, y2, rq[1] > 0 ? rq[1] : 15); startWalk();
}
function initUI() {
  const sync = () => {
    S.speed = +$('speed').value; $('speedOut').textContent = S.speed + '×'; drawLegend();
    $('paceOut').textContent = $('pace').value + '×'; $('thrOut').textContent = $('thr').value + ' ppm-m'; S.mode = +$('color').value; S.densDirty = 1;
  };
  ['speed', 'pace', 'thr', 'color', 'pixel'].forEach((id) => $(id).addEventListener('input', sync)); sync();
  $('clear').onclick = () => { S.sources = []; renderSources(); rebuildSourceMesh(); resetPlume(); };
  $('viewReset').onclick = () => Object.assign(cam, { target: [...CAM0.target], dist: CAM0.dist, az: CAM0.az, el: CAM0.el });
  $('pause').onclick = () => { S.paused = !S.paused; $('pause').textContent = S.paused ? 'Play' : 'Pause'; };
  $('count').onchange = () => { makeParticles(+$('count').value); clearDensity(); };
  $('walk').onclick = startWalk;
  $('spacing').onchange = () => { if (route.on) startWalk(); };
  $('windMean').onclick = () => setWind(false); $('windTV').onclick = () => setWind(true);
  if (!meta.frames) $('windRow').hidden = true;
  setWind(false); renderSources();
}
function drawLegend() {                                                     // colour bar with a tick at the threshold
  const lg = $('legend'), c = lg.getContext('2d'), bar = lg.height - 6; c.clearRect(0, 0, lg.width, lg.height);
  for (let i = 0; i < lg.width; i++) { c.fillStyle = rgb(aramp(i / (lg.width - 1))); c.fillRect(i, 6, 1, bar); }
  if (!C.ink) return; const x = Math.round(colT(+$('thr').value) * (lg.width - 1)); c.fillStyle = rgb(C.ink); c.fillRect(x - 1, 0, 3, lg.height);
}

// camera interaction and picking
function updateCamera() {
  const ce = Math.cos(cam.el), asp = canvas.width / canvas.height;
  eye = [cam.target[0] + cam.dist * ce * Math.cos(cam.az), cam.target[1] + cam.dist * ce * Math.sin(cam.az), cam.target[2] + cam.dist * Math.sin(cam.el)];
  const sh = canvas.clientWidth > 960 && !CLEAN ? 316 / canvas.clientWidth : 0, shift = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, sh, 0, 0, 1];
  VP = M.mul(shift, M.mul(M.persp(FOV, asp, 5, 9000), M.look(eye, cam.target, [0, 0, 1]))); VPinv = M.inv(VP);
  $('cRot').setAttribute('transform', `rotate(${cam.az * 180 / Math.PI + 90})`);
}
function pick(cx, cy) {
  const r = canvas.getBoundingClientRect(), nx = (cx - r.left) / r.width * 2 - 1, ny = 1 - (cy - r.top) / r.height * 2;
  const a = M.apply(VPinv, [nx, ny, -1]), b = M.apply(VPinv, [nx, ny, 1]), d = norm(sub(b, a));
  let prev = 0;
  for (let t = 0; t < 8000; t += 2) {
    const p = [a[0] + d[0] * t, a[1] + d[1] * t, a[2] + d[2] * t];
    if (p[0] >= 0 && p[0] <= meta.lx_m && p[1] >= 0 && p[1] <= meta.ly_m && p[2] <= heightAt(p[0], p[1])) {
      let lo = prev, hi = t; for (let k = 0; k < 12; k++) { const m = (lo + hi) / 2, q = [a[0] + d[0] * m, a[1] + d[1] * m, a[2] + d[2] * m]; if (q[2] <= heightAt(q[0], q[1])) hi = m; else lo = m; }
      return [a[0] + d[0] * hi, a[1] + d[1] * hi];
    }
    prev = t; if (p[2] < -1) break;
  }
  return null;
}
function initPointer() {
  const ptrs = new Map(); let moved = 0, pinch = 0, btn = 0;
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => { canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.clientX, e.clientY]); moved = 0; btn = e.button === 2 || e.shiftKey ? 2 : 0; pinch = 0; });
  canvas.addEventListener('pointermove', (e) => {
    const p = ptrs.get(e.pointerId); if (!p) return; const dx = e.clientX - p[0], dy = e.clientY - p[1]; ptrs.set(e.pointerId, [e.clientX, e.clientY]); moved += Math.abs(dx) + Math.abs(dy);
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (pinch) cam.dist = Math.min(Math.max(cam.dist * pinch / d, 120), 3500); pinch = d; return; }
    if (btn === 2) { const k = cam.dist / canvas.clientHeight * 1.1, sx = -Math.sin(cam.az), sy = Math.cos(cam.az), fx = -Math.cos(cam.az), fy = -Math.sin(cam.az);
      cam.target[0] = Math.min(Math.max(cam.target[0] - (sx * dx - fx * dy) * k, 0), meta.lx_m); cam.target[1] = Math.min(Math.max(cam.target[1] - (sy * dx - fy * dy) * k, 0), meta.ly_m); }
    else { cam.az -= dx * 0.006; cam.el = Math.min(Math.max(cam.el + dy * 0.005, 0.06), 1.52); }
  });
  const up = (e) => {
    if (ptrs.has(e.pointerId) && ptrs.size === 1 && moved < 5 && e.button === 0 && !e.shiftKey) {
      const hit = pick(e.clientX, e.clientY);
      if (hit && heightAt(hit[0], hit[1]) > 0.3) addSource(hit[0], hit[1], DEFAULT_RATE); else toast('Click on the mound to place a source.');
    }
    ptrs.delete(e.pointerId);
  };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', (e) => ptrs.delete(e.pointerId));
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); cam.dist = Math.min(Math.max(cam.dist * Math.exp(e.deltaY * 0.0012), 120), 3500); }, { passive: false });
}

// ----------------------------------------------------------------------------------------------- aerial panel (2-D canvas, from a read-back of the density grid)
const mapCtx = $('map').getContext('2d'); let mapImg = null;
function drawAerial() {
  const w = dens.w, h = dens.h; gl.bindFramebuffer(gl.FRAMEBUFFER, dens.fb); gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, dens.cpu); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (!mapImg) mapImg = mapCtx.createImageData(w, h);
  const px = +$('pixel').value, thr = +$('thr').value, B = Math.round(px / PIX), d = mapImg.data, src = dens.cpu;
  // column values: at 3 m pixels they are smoothed with a 5-tap binomial filter in x and y (sigma 3 m, about 7 m full width at
  // half maximum), standing in for the blur of a real imaging sensor; the 30 m view averages the unsmoothed 3 m values
  const N2 = w * h, colv = drawAerial.col || (drawAerial.col = new Float32Array(N2)), tmp = drawAerial.tmp || (drawAerial.tmp = new Float32Array(N2));
  for (let a = 0; a < N2; a++) colv[a] = src[a * 4];
  if (B === 1) {
    for (let j = 0; j < h; j++) for (let i = 0, a = j * w; i < w; i++, a++) tmp[a] = (colv[a - (i > 1 ? 2 : i)] + 4 * colv[a - (i > 0 ? 1 : 0)] + 6 * colv[a] + 4 * colv[a + (i < w - 1 ? 1 : 0)] + colv[a + (i < w - 2 ? 2 : w - 1 - i)]) / 16;
    for (let j = 0; j < h; j++) for (let i = 0, a = j * w; i < w; i++, a++) colv[a] = (tmp[a - (j > 1 ? 2 : j) * w] + 4 * tmp[a - (j > 0 ? w : 0)] + 6 * tmp[a] + 4 * tmp[a + (j < h - 1 ? w : 0)] + tmp[a + (j < h - 2 ? 2 : h - 1 - j) * w]) / 16;
  }
  let vmax = 0, nOver = 0; const over = [], ink = [C.ink[0] * 255, C.ink[1] * 255, C.ink[2] * 255];
  const hotMask = B === 1 ? (drawAerial.mask || (drawAerial.mask = new Uint8Array(w * h))) : null; if (hotMask) hotMask.fill(0);
  for (let J = 0; J < h; J += B) for (let I = 0; I < w; I += B) {
    let sum = 0, n = 0; for (let j = J; j < Math.min(J + B, h); j++) for (let i = I; i < Math.min(I + B, w); i++) { sum += colv[i + j * w]; n++; }
    const v = sum / n; if (v > vmax) vmax = v; const hot = v >= thr; if (hot) { nOver++; if (B > 1) over.push(I, J); else hotMask[I + J * w] = 1; }
    let r = 255, g = 255, b = 255;
    if (v >= 10) { const c = aramp(colT(v)); r = c[0] * 255; g = c[1] * 255; b = c[2] * 255; }
    for (let j = J; j < Math.min(J + B, h); j++) { let o = (I + (h - 1 - j) * w) * 4; for (let i = I; i < Math.min(I + B, w); i++, o += 4) { d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255; } }
  }
  if (hotMask) for (let j = 1; j < h - 1; j++) for (let i = 1; i < w - 1; i++) {   // 3 m pixels: draw the edge of the flagged area
    const a = i + j * w; if (!hotMask[a] && (hotMask[a - 1] || hotMask[a + 1] || hotMask[a - w] || hotMask[a + w])) { const o = (i + (h - 1 - j) * w) * 4; d[o] = ink[0]; d[o + 1] = ink[1]; d[o + 2] = ink[2]; }
  }
  mapCtx.putImageData(mapImg, 0, 0);
  const X = (x) => x / PIX, Y = (y) => h - y / PIX;
  mapCtx.lineWidth = 1.2; mapCtx.strokeStyle = rgb(C.muted);
  [0, toeDist()].forEach((dd) => { mapCtx.beginPath(); outline(dd).forEach(([x, y], i) => (i ? mapCtx.lineTo(X(x), Y(y)) : mapCtx.moveTo(X(x), Y(y)))); mapCtx.closePath(); mapCtx.stroke(); });
  mapCtx.strokeStyle = rgb(C.ink); mapCtx.lineWidth = 2; for (let i = 0; i < over.length; i += 2) mapCtx.strokeRect(over[i] + 0.5, h - over[i + 1] - B + 0.5, B - 1, B - 1);
  if (route.on && route.pts.length) {                                         // walked path, coloured by the reading
    mapCtx.lineCap = 'round';
    for (let i = 1, n = Math.min(Math.floor(route.pos), route.pts.length - 1); i <= n; i++) {
      const r = route.read[i], a = route.pts[i - 1], b = route.pts[i];
      mapCtx.strokeStyle = rgb(routeColor(r)); mapCtx.lineWidth = r >= SEM_LIMIT ? 7 : (r > 5 ? 4.5 : 1.4);
      mapCtx.beginPath(); mapCtx.moveTo(X(a[0]), Y(a[1])); mapCtx.lineTo(X(b[0]), Y(b[1])); mapCtx.stroke();
    }
    mapCtx.lineCap = 'butt';
  }
  mapCtx.font = '500 17px ' + css('--font-outlier'); mapCtx.textAlign = 'center'; mapCtx.textBaseline = 'middle';
  S.sources.forEach((s, i) => { mapCtx.beginPath(); mapCtx.arc(X(s.x), Y(s.y), 11, 0, 7); mapCtx.fillStyle = rgb(C.pin); mapCtx.fill(); mapCtx.lineWidth = 2; mapCtx.strokeStyle = rgb(C.white); mapCtx.stroke(); mapCtx.fillStyle = rgb(C.white); mapCtx.fillText(String(i + 1), X(s.x), Y(s.y) + 1); });
  mapCtx.textAlign = 'left'; mapCtx.textBaseline = 'alphabetic';
  if (route.on && route.pts.length) { const p = route.pts[Math.min(Math.floor(route.pos), route.pts.length - 1)]; mapCtx.beginPath(); mapCtx.arc(X(p[0]), Y(p[1]), 4.5, 0, 7); mapCtx.fillStyle = rgb(C.walker); mapCtx.fill(); mapCtx.strokeStyle = rgb(C.white); mapCtx.stroke(); }
  mapCtx.fillStyle = rgb(C.ink2); mapCtx.font = '500 19px ' + css('--font-body'); mapCtx.fillText('wind', 10, 24); mapCtx.fillText('N', w - 24, 24);
  mapCtx.strokeStyle = rgb(C.ink2); mapCtx.lineWidth = 2; mapCtx.beginPath(); mapCtx.moveTo(56, 18); mapCtx.lineTo(92, 18); mapCtx.moveTo(84, 12); mapCtx.lineTo(92, 18); mapCtx.lineTo(84, 24); mapCtx.moveTo(w - 36, 26); mapCtx.lineTo(w - 36, 8); mapCtx.moveTo(w - 41, 14); mapCtx.lineTo(w - 36, 8); mapCtx.lineTo(w - 31, 14); mapCtx.stroke();
  mapCtx.fillRect(10, h - 14, 200 / PIX, 3); mapCtx.fillText('200 m', 10, h - 22);
  const st = $('aerialStat');
  if (!S.sources.length && vmax < 10) st.textContent = 'No source yet.';
  else st.textContent = `Peak ${Math.round(vmax).toLocaleString('en-US')} ppm-m at ${px} m pixels${B === 1 ? ', smoothed over about 7 m as a sensor would see it' : ''}. Pixels above the threshold you set are outlined. Illustrative values.`;
}

// ----------------------------------------------------------------------------------------------- guided tour
const TOUR = [
  { el: null, title: 'A landfill mound and its wind', text: 'This is a simulated landfill mound, 40 m high, with a steady wind blowing across it. Click anywhere on the mound to place a methane leak and watch where the gas goes. Drag to turn the view, scroll to zoom, right-drag to move it.' },
  { el: 'secSources', title: 'Leaks and their size', text: 'Each leak you place is listed here. Drag its slider to make it larger or smaller, in kilograms of methane per hour. Up to five leaks; the total is shown below them. While the list is empty, a link here loads an example with two leaks.' },
  { el: 'secSim', title: 'Time and wind', text: 'The plume runs faster than real time; change the speed or pause it here. Mean wind is the 15-minute average. Time-varying wind adds gusts, so the plume wanders as it would outside.' },
  { el: 'secWalk', title: 'A walking survey', text: 'Start walk sends a technician along a serpentine path, as in surface emission monitoring. The path is coloured by the reading and turns red above 500 ppm. Wider spacing is quicker but can walk past a leak.' },
  { el: 'aerial', title: 'The view from an aircraft', text: 'This map shows what a sensor looking down would measure, the methane in the whole column of air, in ppm-m. Choose the pixel size and the detection threshold and see whether the leak would be flagged.' },
  { el: null, title: 'Compare the two', text: 'Place a leak, start a walk, and see whether the path passes close enough to find it. Then check whether the aerial map flags the same leak. All numbers here are illustrative, not a regulatory or quantitative result.' },
];
const tour = { i: -1 };
function tourShow(i) {
  tour.i = i; const st = TOUR[i], ov = $('tour'), hole = $('tourHole'), card = $('tourCard');
  ov.hidden = false; $('tourTitle').textContent = st.title; $('tourText').textContent = st.text; $('tourStep').textContent = `Step ${i + 1} of ${TOUR.length}`;
  $('tourBack').disabled = i === 0; $('tourNext').textContent = i === TOUR.length - 1 ? 'Done' : 'Next';
  const el = st.el ? $(st.el) : null, vw = innerWidth, vh = innerHeight;
  if (el) el.scrollIntoView({ block: 'nearest' });
  const r = el ? el.getBoundingClientRect() : null;
  if (r) { hole.style.cssText = `left:${r.left - 6}px;top:${r.top - 6}px;width:${r.width + 12}px;height:${r.height + 12}px`; hole.classList.remove('none'); }
  else { hole.style.cssText = `left:${vw / 2}px;top:${vh / 2}px;width:0;height:0`; hole.classList.add('none'); }
  const cw = Math.min(340, vw - 24); card.style.width = cw + 'px'; const chh = card.offsetHeight;
  let x = (vw - cw) / 2 + (vw > 960 ? 40 : 0), y = vh - chh - 64;             // one fixed place, so the buttons do not move between steps
  if (r && vw <= 960) y = r.bottom + 12 + chh < vh ? r.bottom + 12 : Math.max(r.top - chh - 12, 12);
  card.style.left = Math.max(12, x) + 'px'; card.style.top = Math.max(12, Math.min(y, vh - chh - 12)) + 'px';
  $('tourNext').focus();
}
function tourEnd() { $('tour').hidden = true; tour.i = -1; try { localStorage.setItem('tourDone', '1'); } catch (e) { /* storage unavailable: the tour shows again next time */ } }
function initTour() {
  $('tourNext').onclick = () => (tour.i >= TOUR.length - 1 ? tourEnd() : tourShow(tour.i + 1));
  $('tourBack').onclick = () => tour.i > 0 && tourShow(tour.i - 1);
  $('tourSkip').onclick = tourEnd; $('tourStart').onclick = () => tourShow(0);
  addEventListener('keydown', (e) => { if (tour.i < 0) return; if (e.key === 'Escape') tourEnd(); if (e.key === 'ArrowRight') $('tourNext').click(); if (e.key === 'ArrowLeft') $('tourBack').click(); });
  addEventListener('resize', () => tour.i >= 0 && tourShow(tour.i));
  let seen = false; try { seen = localStorage.getItem('tourDone') === '1'; } catch (e) { seen = false; }
  if (!seen && !QS.get('shot') && !QS.get('notour') && !CLEAN) tourShow(0);
}

// ----------------------------------------------------------------------------------------------- frame
function walkerStep(simDt) {
  if (route.on && !route.done && simDt > 0 && route.pts.length > 1) {
    const stepLen = route.len / (route.pts.length - 1), i0 = Math.floor(route.pos);
    route.pos = Math.min(route.pos + (+$('pace').value) * simDt / stepLen, route.pts.length - 1);
    const i1 = Math.floor(route.pos), p = route.pts[i1], r = readSurface(p[0], p[1]);
    for (let i = i0; i <= i1; i++) route.read[i] = Math.max(route.read[i] >= 0 ? route.read[i] : 0, r);
    if (r > route.max) route.max = r;
    if (i1 !== i0) route.dirty = true;
    $('ppm').textContent = r < 10 ? r.toFixed(1) : Math.round(r).toLocaleString('en-US'); $('reading').classList.toggle('hot', r >= SEM_LIMIT);
    if (route.pos >= route.pts.length - 1) { route.done = true; route.dirty = true; }
    const st = routeStats();
    $('walkStat').textContent = `${route.done ? 'Walk finished,' : 'Walked'} ${st.walkedKm.toFixed(2)} of ${(route.len / 1000).toFixed(2)} km at ${route.spacing} m spacing: ${walkSummary()}.`;
  }
}
let lastT = 0, fpsAcc = 0, fpsN = 0, fps = 0, lastAerial = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const real = Math.min((now - lastT) / 1000, 0.05) || 0.016; lastT = now; fpsAcc += real; fpsN++; if (fpsAcc > 0.5) { fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; }
  const dpr = Math.min(window.devicePixelRatio || 1, 2), cw = Math.round(canvas.clientWidth * dpr), ch = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
  updateCamera();

  let simDt = 0;
  if (!S.paused) { simDt = S.speed * real; const n = Math.max(1, Math.ceil(simDt / 0.4)); for (let i = 0; i < n; i++) simStep(simDt / n); }
  walkerStep(simDt);
  if (route.dirty) rebuildRouteMesh();

  // ---- draw
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(C.bg[0], C.bg[1], C.bg[2], 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.bindVertexArray(null);
  gl.useProgram(P.sky.p); gl.uniform3fv(P.sky.u.uLow, C.bg.slice(0, 3)); gl.uniform3fv(P.sky.u.uHigh, C.sky.slice(0, 3)); gl.drawArrays(gl.TRIANGLES, 0, 3);

  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  const m = meta.mound, mf = moundFrame(), rc = m.plateau_corner_radius_m;
  gl.useProgram(P.terrain.p); bind(2, gl.TEXTURE_2D, T.h); gl.uniform1i(P.terrain.u.uH, 2); gl.uniformMatrix4fv(P.terrain.u.uVP, false, VP);
  gl.uniform3f(P.terrain.u.uL, meta.lx_m, meta.ly_m, meta.lz_m); gl.uniform4f(P.terrain.u.uMc, m.center_x_m, m.center_y_m, mf.c, mf.s);
  gl.uniform4f(P.terrain.u.uMs, m.plateau_length_m / 2 - rc, m.plateau_width_m / 2 - rc, rc, toeDist()); gl.uniform1f(P.terrain.u.uHm, m.height_m);
  gl.bindVertexArray(GEO.terrain.vao); gl.drawElements(gl.TRIANGLES, GEO.terrain.n, gl.UNSIGNED_INT, 0);

  const pxPerM = canvas.height / (2 * Math.tan(FOV / 2));
  gl.useProgram(P.blob.p); gl.uniformMatrix4fv(P.blob.u.uVP, false, VP); gl.uniform1f(P.blob.u.uPxPerM, pxPerM);
  gl.bindVertexArray(GEO.scenery.vao); gl.drawArrays(gl.POINTS, 0, GEO.scenery.n);

  gl.useProgram(P.line.p); gl.uniformMatrix4fv(P.line.u.uVP, false, VP); gl.uniform2f(P.line.u.uView, canvas.width / dpr, canvas.height / dpr);
  if (route.pts.length) { gl.bindVertexArray(GEO.route.vao); gl.drawArrays(gl.TRIANGLES, 0, GEO.route.n); }
  gl.bindVertexArray(GEO.pins.vao); gl.drawArrays(gl.TRIANGLES, 0, GEO.pins.n);

  gl.depthMask(false); gl.bindVertexArray(null);
  gl.useProgram(P.point.p); const pu = P.point.u;
  bind(0, gl.TEXTURE_2D, part.tex[S.cur][0]); bind(1, gl.TEXTURE_2D, dens.tex); bind(2, gl.TEXTURE_2D, T.h);
  gl.uniform1i(pu.uPos, 0); gl.uniform1i(pu.uDens, 1); gl.uniform1i(pu.uH, 2); gl.uniformMatrix4fv(pu.uVP, false, VP); gl.uniform1i(pu.uW, part.W); gl.uniform1i(pu.uMode, S.mode);
  gl.uniform1f(pu.uPt, 2.3 * dpr * canvas.height / (900 * dpr)); gl.uniform1f(pu.uMaxAge, MAX_AGE); gl.uniform1f(pu.uAlpha, Math.min(0.8, 0.48 * Math.sqrt(262144 / part.N)));
  gl.uniform3f(pu.uL, meta.lx_m, meta.ly_m, meta.lz_m); gl.uniform2f(pu.uDensL, dens.w * PIX, dens.h * PIX);
  gl.drawArrays(gl.POINTS, 0, part.N);
  gl.depthMask(true);

  gl.useProgram(P.sprite.p); gl.uniformMatrix4fv(P.sprite.u.uVP, false, VP); gl.uniform1f(P.sprite.u.uPxPerM, 0);
  if (route.on && route.pts.length) { const p = route.pts[Math.min(Math.floor(route.pos), route.pts.length - 1)]; setMesh(GEO.walker, [p[0], p[1], p[2] + 2.5, ...C.walker, 17 * dpr]); gl.bindVertexArray(GEO.walker.vao); gl.drawArrays(gl.POINTS, 0, 1); }
  if (GEO.hits.n) { gl.bindVertexArray(GEO.hits.vao); gl.drawArrays(gl.POINTS, 0, GEO.hits.n); }
  if (GEO.heads.n) { gl.bindVertexArray(GEO.heads.vao); gl.drawArrays(gl.POINTS, 0, GEO.heads.n); }
  gl.bindVertexArray(null); gl.disable(gl.BLEND);

  placeLabels();
  if (now - lastAerial > 300 || S.densDirty) { drawAerial(); lastAerial = now; S.densDirty = 0; }
  const mm = Math.floor(S.simTime / 60), ss = Math.floor(S.simTime % 60);
  $('statTime').textContent = `simulated time ${mm}:${String(ss).padStart(2, '0')}`; $('statFps').textContent = `${fps.toFixed(0)} fps`;
}

addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
(async function main() {
  await load(); await (document.fonts ? document.fonts.ready : 0);
  C = { bg: tok('--color-paper'), sky: tok('--scene-sky'), ink: tok('--color-ink'), ink2: tok('--color-ink-2'), muted: tok('--color-muted'), white: tok('--glint'), pin: tok('--color-ink'), walker: tok('--scene-walker'),
    low: tok('--scene-low'), mid: tok('--scene-mid'), hot: tok('--color-error'), high: tok('--scene-high'), unwalked: tok('--glint', 0.5) };
  P.update = program(FS_TRI, UPDATE_FS); P.point = program(POINT_VS, POINT_FS); P.splat = program(SPLAT_VS, SPLAT_FS); P.flat = program(FS_TRI, FLAT_FS); P.sky = program(FS_TRI, SKY_FS);
  P.terrain = program(TERRAIN_VS, TERRAIN_FS); P.line = program(LINE_VS, COLOR_FS); P.sprite = program(SPRITE_VS, SPRITE_FS); P.blob = program(SPRITE_VS, BLOB_FS);
  makeTerrainMesh();
  const L = [[0, 3, 0], [1, 3, 3], [2, 1, 6], [3, 4, 7], [4, 1, 11]], Q = [[0, 3, 0], [1, 4, 3], [2, 1, 7]];
  GEO.route = dynMesh(12, L); GEO.pins = dynMesh(12, L); GEO.heads = dynMesh(8, Q); GEO.walker = dynMesh(8, Q); GEO.hits = dynMesh(8, Q); GEO.scenery = dynMesh(8, Q);
  if (QS.get('n')) { const o = [...$('count').options].find((x) => x.value === QS.get('n')); if (o) $('count').value = o.value; }
  makeParticles(+$('count').value); makeDensity(); initUI(); drawLegend(); initPointer(); buildScenery(); rebuildSourceMesh();
  if (QS.get('shot')) document.body.classList.add('shot');
  if (CLEAN) document.body.classList.add('clean');
  if (QS.get('wind') === 'tv') await setWind(true);
  if (QS.get('example')) loadExample();
  const wdt = Math.min(Math.max(+QS.get('wdt') || 0.4, 0.05), 0.5), wn = Math.round(Math.min(+QS.get('warm') || 0, 3600) / wdt);
  for (let i = 0; i < wn; i++) { simStep(wdt); walkerStep(wdt); }           // optional fast-forward (used for the screenshot and the clip)
  if (QS.get('freeze')) S.paused = true;
  window.__demo = { S, cam, route, frames, addSource, loadExample, toWorld, readSurface, setWind, dens: () => dens, meta: () => meta, simStep };
  document.body.classList.add('ready'); initTour();
  requestAnimationFrame(frame);
})();
