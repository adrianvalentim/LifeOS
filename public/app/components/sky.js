// The night plate that lights the one chosen idea: a cloud of dust gathered
// around its star, stippled like an old print. Every idea has its own sky, and
// always the same one.
const CLOUD = [[62, 98, 142], [196, 84, 66], [255, 219, 172]];
const GRAIN = '236,230,217';

function hash(x, y) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function noise(x, y) {
  const xi = Math.floor(x); const yi = Math.floor(y);
  const fx = x - xi; const fy = y - yi;
  const u = fx * fx * (3 - 2 * fx); const v = fy * fy * (3 - 2 * fy);
  const top = hash(xi, yi) + (hash(xi + 1, yi) - hash(xi, yi)) * u;
  const bottom = hash(xi, yi + 1) + (hash(xi + 1, yi + 1) - hash(xi, yi + 1)) * u;
  return top + (bottom - top) * v;
}
function fbm(x, y, octaves = 4) {
  let sum = 0; let weight = 0.5;
  for (let index = 0; index < octaves; index += 1) { sum += noise(x, y) * weight; x = x * 2.03 + 17.1; y = y * 2.03 - 9.7; weight *= 0.5; }
  return sum;
}
const clamp = (value) => Math.max(0, Math.min(1, value));
const smooth = (from, to, value) => { const t = clamp((value - from) / (to - from)); return t * t * (3 - 2 * t); };

// Density at a point of the plate, in units of its height. The words sit on the
// left, so the dust thins out there.
function densityFor(star, w, h, seed) {
  const sx = star.x / h; const sy = star.y / h;
  return (px, py) => {
    const x = px / h; const y = py / h;
    const warp = fbm(x * 1.7 + 3 + seed, y * 1.7 + 8, 3);
    const n = fbm(x * 2 + warp * 2.2 + seed, y * 2 - warp * 1.7, 5);
    const dx = x - sx; const dy = y - sy;
    const far = dx * dx + dy * dy;
    const pull = 0.34 * Math.exp(-far / 0.035) + 0.62 * Math.exp(-(dx * dx * 0.8 + dy * dy * 1.6) / 0.42);
    return { d: smooth(0.24, 0.62, n) * Math.min(1, pull) * smooth(0.18, 0.62, px / w), warp };
  };
}

export function paintSky(canvas, { star, width, height, seed = 0 }) {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  const density = densityFor(star, width, height, seed);

  const scale = 3;
  const cw = Math.ceil(width / scale); const ch = Math.ceil(height / scale);
  const small = document.createElement('canvas');
  small.width = cw; small.height = ch;
  const sctx = small.getContext('2d');
  const image = sctx.createImageData(cw, ch);
  const [cool, warm, core] = CLOUD;
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      const { d, warp } = density(x * scale, y * scale);
      const heat = smooth(0.4, 0.58, warp + d * 0.12);
      const glow = smooth(0.52, 1, d);
      const at = (y * cw + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const base = cool[c] + (warm[c] - cool[c]) * heat;
        image.data[at + c] = base + (core[c] - base) * glow * 0.62;
      }
      image.data[at + 3] = 255 * clamp(d * 0.9);
    }
  }
  sctx.putImageData(image, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, canvas.width, canvas.height);

  // Stippling: every grain is a printed dot, denser where the dust gathers.
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const step = 5.5; const shift = Math.floor(seed * 100);
  for (let gy = 0; gy * step < height; gy += 1) {
    for (let gx = 0; gx * step < width; gx += 1) {
      const a = hash(gx + 11 + shift, gy + 5); const b = hash(gx + 71 + shift, gy + 31); const c = hash(gx + 131 + shift, gy + 97);
      const x = (gx + a) * step; const y = (gy + b) * step;
      const { d } = density(x, y);
      const faint = c > 0.992; // stars far behind the cloud
      if (!faint && c > d * 0.8) continue;
      ctx.fillStyle = `rgba(${GRAIN},${faint ? 0.5 : 0.16 + d * 0.32})`;
      ctx.beginPath();
      ctx.arc(x, y, faint ? 0.5 + b * 0.6 : 0.3 + a * 0.45, 0, 6.2832);
      ctx.fill();
    }
  }
}

// The star grows as the idea is thought through: four rays, then eight, then a
// ring once its why, its moment and its first step are all known.
export function starGlyph(formed, { size = 30 } = {}) {
  const rays = formed >= 3 ? 8 : 4;
  const long = [0, 7.5, 10.5, 13, 16][formed];
  const core = [2, 1.8, 2.2, 2.6, 3.2][formed];
  let path = '';
  if (formed) {
    for (let index = 0; index < rays * 2; index += 1) {
      const angle = (index / (rays * 2)) * Math.PI * 2 - Math.PI / 2;
      const main = index % (rays === 8 ? 4 : 2) === 0;
      const radius = index % 2 ? core * 0.72 : main ? long : long * 0.55;
      path += `${index ? 'L' : 'M'}${(Math.cos(angle) * radius).toFixed(2)} ${(Math.sin(angle) * radius).toFixed(2)}`;
    }
    path += 'Z';
  }
  return `<svg class="star-glyph" viewBox="-15 -15 30 30" width="${size}" height="${size}" aria-hidden="true">${formed === 4 ? '<circle class="star-ring" r="10"/>' : ''}${path ? `<path d="${path}"/>` : ''}<circle class="star-core" r="${core}"/></svg>`;
}
