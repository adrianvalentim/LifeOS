// The sky behind Nebula: a cloud of dust that gathers around the ideas that
// pull hardest, printed in two editions. The same ideas always make the same
// sky, so it is a place you learn rather than decoration that shifts about.
const INKS = {
  night: { cloud: [[62, 98, 142], [196, 84, 66], [255, 219, 172]], grain: '236,230,217', far: 0.55 },
  paper: { cloud: null, grain: '27,25,20', far: 0.5 },
};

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

// Density at a point of the plate, in units of its height.
function densityFor(stars, w, h) {
  const masses = stars.map((star) => ({ x: star.x / h, y: star.y / h, m: 0.25 + star.mass * 0.75 }));
  return (px, py) => {
    const x = px / h; const y = py / h;
    const warp = fbm(x * 2.1 + 3, y * 2.1 + 8, 3);
    const n = fbm(x * 2.6 + warp * 2.2, y * 2.6 - warp * 1.7, 5);
    const across = (y - 0.86 + (x / (w / h)) * 0.72) * 0.8; // a band from low left to high right
    let pull = 0.62 * Math.exp(-(across * across) / 0.045);
    for (const mass of masses) {
      const dx = x - mass.x; const dy = y - mass.y;
      pull += mass.m * 0.5 * Math.exp(-(dx * dx + dy * dy) / 0.03);
    }
    return { n, d: smooth(0.26, 0.66, n) * Math.min(1, pull), warp };
  };
}

export function paintSky(canvas, { stars, width, height, edition }) {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  const inks = INKS[edition];
  const density = densityFor(stars, width, height);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (inks.cloud) {
    const scale = 3;
    const cw = Math.ceil(width / scale); const ch = Math.ceil(height / scale);
    const small = document.createElement('canvas');
    small.width = cw; small.height = ch;
    const sctx = small.getContext('2d');
    const image = sctx.createImageData(cw, ch);
    const [cool, warm, core] = inks.cloud;
    for (let y = 0; y < ch; y += 1) {
      for (let x = 0; x < cw; x += 1) {
        const { d, warp } = density(x * scale, y * scale);
        const heat = smooth(0.4, 0.58, warp + d * 0.12);
        const glow = smooth(0.5, 1, d);
        const at = (y * cw + x) * 4;
        for (let c = 0; c < 3; c += 1) {
          const base = cool[c] + (warm[c] - cool[c]) * heat;
          image.data[at + c] = base + (core[c] - base) * glow * 0.7;
        }
        image.data[at + 3] = 255 * clamp(d * 0.9);
      }
    }
    sctx.putImageData(image, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
  }

  // Stippling: every grain is a printed dot, denser where the dust gathers.
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const step = edition === 'paper' ? 4.2 : 6;
  for (let gy = 0; gy * step < height; gy += 1) {
    for (let gx = 0; gx * step < width; gx += 1) {
      const a = hash(gx + 11, gy + 5); const b = hash(gx + 71, gy + 31); const c = hash(gx + 131, gy + 97);
      const x = (gx + a) * step; const y = (gy + b) * step;
      const { d } = density(x, y);
      const faint = c > 0.985; // stars far behind the cloud
      if (!faint && c > d * (edition === 'paper' ? 1.15 : 0.8)) continue;
      const r = faint ? 0.5 + b * 0.6 : edition === 'paper' ? 0.35 + d * 0.65 * a + 0.12 : 0.3 + a * 0.45;
      ctx.fillStyle = `rgba(${inks.grain},${faint ? inks.far : edition === 'paper' ? 0.3 + d * 0.45 : 0.16 + d * 0.3})`;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 6.2832);
      ctx.fill();
    }
  }
}

// Ideas in one area form a constellation: the shortest set of lines that
// joins them all.
export function constellation(points) {
  if (points.length < 2) return [];
  const inside = [points[0]]; const outside = points.slice(1); const lines = [];
  while (outside.length) {
    let best = null;
    for (const from of inside) for (const [index, to] of outside.entries()) {
      const length = Math.hypot(from.x - to.x, from.y - to.y);
      if (!best || length < best.length) best = { from, to, index, length };
    }
    lines.push(best);
    inside.push(...outside.splice(best.index, 1));
  }
  return lines;
}

// Labels take the first side of their star that is free, heaviest first.
export function placeLabels(stars, width, height) {
  const taken = stars.map((star) => ({ x: star.x - 9, y: star.y - 9, w: 18, h: 18 }));
  const free = (box) => box.x >= 6 && box.x + box.w <= width - 6 && box.y >= 24 && box.y + box.h <= height - 24
    && !taken.some((other) => box.x < other.x + other.w && box.x + box.w > other.x && box.y < other.y + other.h && box.y + box.h > other.y);
  const sides = new Map();
  for (const star of [...stars].sort((a, b) => b.mass - a.mass)) {
    const w = star.text.length * 6.9 + 8; const h = 20;
    const options = {
      right: { x: star.x + 13, y: star.y - h / 2 }, left: { x: star.x - 13 - w, y: star.y - h / 2 },
      below: { x: star.x - w / 2, y: star.y + 12 }, above: { x: star.x - w / 2, y: star.y - 12 - h },
      'right-low': { x: star.x + 9, y: star.y + 6 }, 'right-high': { x: star.x + 9, y: star.y - 6 - h },
      'left-low': { x: star.x - 9 - w, y: star.y + 6 }, 'left-high': { x: star.x - 9 - w, y: star.y - 6 - h },
    };
    const side = Object.keys(options).find((key) => free({ ...options[key], w, h }));
    sides.set(star.id, side || (star.x > width * 0.6 ? 'left' : 'right'));
    if (side) taken.push({ ...options[side], w, h });
    else sides.set(`${star.id}:quiet`, true);
  }
  return sides;
}

// A star is drawn by how far it has been thought through: a speck of dust,
// then a point with four rays, then eight, then a ring around a finished one.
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
