import type { Annotation, AnnotationPoint } from '../types';

export interface BrushSample {
  x: number;
  y: number;
  r: number;
  dry: number;
  s: number;
}

const TILE = 256;
const TILE_MASK = TILE - 1;
const TIP_X = -0.62;
const TIP_Y = -0.78;
const TIP_REACH = 1.5;
const EDGE_PAD = 4;
const PRESS_SKEW = 0.5;
const PRESS_REACH = 1.45;

let hairTile: Float32Array | null = null;
let grainTile: Float32Array | null = null;

function randomSource(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function boxBlurWrapped(source: Float32Array, radius: number, horizontal: boolean): Float32Array {
  const out = new Float32Array(source.length);
  const span = radius * 2 + 1;
  for (let line = 0; line < TILE; line++) {
    const at = (i: number) => (horizontal ? line * TILE + (i & TILE_MASK) : (i & TILE_MASK) * TILE + line);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) sum += source[at(i)];
    for (let i = 0; i < TILE; i++) {
      out[at(i)] = sum / span;
      sum += source[at(i + radius + 1)] - source[at(i - radius)];
    }
  }
  return out;
}

function equalize(source: Float32Array): Float32Array {
  const sorted = Float32Array.from(source).sort();
  const last = sorted.length - 1;
  const out = new Float32Array(source.length);
  for (let i = 0; i < source.length; i++) {
    let low = 0;
    let high = last;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (sorted[mid] < source[i]) low = mid + 1;
      else high = mid;
    }
    out[i] = low / last;
  }
  return out;
}

export function prepareBrush(): void {
  if (hairTile && grainTile) return;
  const random = randomSource(20270101);
  const noise = () => Float32Array.from({ length: TILE * TILE }, random);

  hairTile = equalize(boxBlurWrapped(boxBlurWrapped(noise(), 9, true), 6, true));

  const fine = boxBlurWrapped(boxBlurWrapped(noise(), 1, true), 1, false);
  const coarse = boxBlurWrapped(boxBlurWrapped(boxBlurWrapped(boxBlurWrapped(noise(), 4, true), 4, false), 3, true), 3, false);
  const mixed = new Float32Array(TILE * TILE);
  for (let i = 0; i < mixed.length; i++) mixed[i] = fine[i] + (coarse[i] - 0.5) * 3.2;
  grainTile = equalize(mixed);
}

function smoothWeights(values: number[], reach: number, from: number, to: number, index: number): number {
  let sum = 0;
  let total = 0;
  for (let k = -reach; k <= reach; k++) {
    const i = index + k;
    if (i < from || i > to) continue;
    const weight = reach + 1 - Math.abs(k);
    sum += values[i] * weight;
    total += weight;
  }
  return sum / total;
}

export const UNSETTLED_POINTS = 4;

export interface BrushSampleSet {
  samples: BrushSample[];
  settled: number;
}

export function buildBrushSamples(points: readonly AnnotationPoint[], strokeWidth: number): BrushSampleSet {
  const count = points.length;
  if (count === 0) return { samples: [], settled: 0 };

  const px: number[] = new Array(count);
  const py: number[] = new Array(count);
  const widths: number[] = new Array(count);
  const drys: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const p = points[i];
    px[i] = p.x;
    py[i] = p.y;
    widths[i] = p.width ?? strokeWidth;
    drys[i] = p.dry ?? 0;
  }

  const x: number[] = new Array(count);
  const y: number[] = new Array(count);
  const r: number[] = new Array(count);
  const d: number[] = new Array(count);
  const last = count - 1;
  for (let i = 0; i < count; i++) {
    const inner = i > 0 && i < last;
    x[i] = inner ? (px[i - 1] + px[i] * 2 + px[i + 1]) / 4 : px[i];
    y[i] = inner ? (py[i - 1] + py[i] * 2 + py[i + 1]) / 4 : py[i];
    const width = smoothWeights(widths, 2, 0, last, i);
    const nearEnd = last - i < 2 ? smoothWeights(widths, last - i, 0, last, i) : width;
    r[i] = Math.min(width, nearEnd) / 2;
    d[i] = smoothWeights(drys, 3, 0, last, i);
  }

  const samples: BrushSample[] = [];
  const headReach = r[0] * TIP_REACH;
  const headSteps = Math.max(2, Math.ceil(headReach / 3));
  for (let k = 0; k < headSteps; k++) {
    const t = k / headSteps;
    samples.push({
      x: x[0] + TIP_X * headReach * (1 - t),
      y: y[0] + TIP_Y * headReach * (1 - t),
      r: r[0] * (0.03 + 0.97 * t),
      dry: 0,
      s: headReach * (t - 1)
    });
  }
  samples.push({ x: x[0], y: y[0], r: r[0], dry: d[0], s: 0 });
  if (count === 1) return { samples, settled: 0 };

  const mx: number[] = new Array(count);
  const my: number[] = new Array(count);
  const chord: number[] = new Array(last);
  for (let i = 0; i < last; i++) chord[i] = Math.max(1e-3, Math.hypot(x[i + 1] - x[i], y[i + 1] - y[i]));
  for (let i = 0; i < count; i++) {
    if (i === 0 || i === last) {
      const j = i === 0 ? 0 : last - 1;
      mx[i] = (x[j + 1] - x[j]) / chord[j];
      my[i] = (y[j + 1] - y[j]) / chord[j];
      continue;
    }
    const before = chord[i - 1];
    const after = chord[i];
    mx[i] = (((x[i + 1] - x[i]) / after) * before + ((x[i] - x[i - 1]) / before) * after) / (before + after);
    my[i] = (((y[i + 1] - y[i]) / after) * before + ((y[i] - y[i - 1]) / before) * after) / (before + after);
  }

  let settled = 0;
  let s = 0;
  for (let i = 0; i < last; i++) {
    const h = chord[i];
    const step = Math.min(7, Math.max(1.5, Math.min(r[i], r[i + 1]) * 0.22));
    const steps = Math.max(1, Math.ceil(h / step));
    let fromX = x[i];
    let fromY = y[i];
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const a = 2 * t3 - 3 * t2 + 1;
      const b = (t3 - 2 * t2 + t) * h;
      const c = 3 * t2 - 2 * t3;
      const e = (t3 - t2) * h;
      const sx = a * x[i] + b * mx[i] + c * x[i + 1] + e * mx[i + 1];
      const sy = a * y[i] + b * my[i] + c * y[i + 1] + e * my[i + 1];
      s += Math.hypot(sx - fromX, sy - fromY);
      fromX = sx;
      fromY = sy;
      samples.push({ x: sx, y: sy, r: r[i] + (r[i + 1] - r[i]) * t, dry: d[i] + (d[i + 1] - d[i]) * t, s });
    }
    if (i + 1 <= last - UNSETTLED_POINTS) settled = samples.length - 1;
  }
  return { samples, settled };
}

export interface InkField {
  x: number;
  y: number;
  width: number;
  height: number;
  data: Uint8Array;
}

export interface InkBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function createInkField(bounds: InkBounds): InkField {
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);
  return { x: bounds.minX, y: bounds.minY, width, height, data: new Uint8Array(width * height) };
}

export function inkBounds(samples: readonly BrushSample[], from: number, to: number, scale = 1): InkBounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = from; i <= to; i++) {
    const p = samples[i];
    const reach = p.r * (i === samples.length - 1 ? PRESS_REACH : 1.07) + EDGE_PAD;
    if (p.x - reach < minX) minX = p.x - reach;
    if (p.y - reach < minY) minY = p.y - reach;
    if (p.x + reach > maxX) maxX = p.x + reach;
    if (p.y + reach > maxY) maxY = p.y + reach;
  }
  return {
    minX: Math.floor(minX * scale) - 1,
    minY: Math.floor(minY * scale) - 1,
    maxX: Math.ceil(maxX * scale) + 1,
    maxY: Math.ceil(maxY * scale) + 1
  };
}

export function strokeSeed(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function turn(a: BrushSample, b: BrushSample, c: BrushSample): number {
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const vx = c.x - b.x;
  const vy = c.y - b.y;
  return Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
}

export function layInk(
  field: InkField,
  samples: readonly BrushSample[],
  from: number,
  to: number,
  strokeWidth: number,
  seed: number,
  scale = 1
): void {
  prepareBrush();
  const hair = hairTile!;
  const grain = grainTile!;
  const { data, width: fieldWidth, height: fieldHeight } = field;
  const end = samples.length - 1;

  const reference = Math.max(4, strokeWidth * 0.6);
  const hairGap = Math.min(4.2, Math.max(1.5, reference * 0.05));
  const hairScale = Math.sqrt(reference) / hairGap;
  const runScale = 1 / Math.min(5, Math.max(1.6, reference * 0.07));
  const hairShift = seed % 251;
  const runShift = (seed >>> 8) % 241;
  const inverse = 1 / scale;

  for (let i = from; i < to; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    if (length < 1e-4) continue;
    const tx = dx / length;
    const ty = dy / length;

    const widest = Math.max(a.r, b.r) * 1.07 + EDGE_PAD - 1;
    const bendBefore = i > 0 ? turn(samples[i - 1], a, b) : Math.PI;
    const bendAfter = i + 1 < end ? turn(a, b, samples[i + 2]) : Math.PI;
    const flare = Math.max(-0.98, Math.min(0.98, (b.r - a.r) / length));
    const lean = flare / Math.sqrt(1 - flare * flare);
    const reachBefore = Math.max(
      bendBefore > 1.1 ? a.r + 2 : a.r * Math.tan(bendBefore) + 0.8,
      flare > 0 ? a.r * flare + 1.5 : 0
    );
    const reachAfter = Math.max(
      bendAfter > 1.1 ? b.r * (i + 1 === end ? PRESS_REACH : 1) + 2 : b.r * Math.tan(bendAfter) + 0.8,
      flare < 0 ? -b.r * flare + 1.5 : 0
    );
    const press = i + 1 === end ? PRESS_SKEW * (ty * TIP_X - tx * TIP_Y) : 0;

    const cornerX = [a.x - tx * reachBefore, b.x + tx * reachAfter];
    const cornerY = [a.y - ty * reachBefore, b.y + ty * reachAfter];
    const top = Math.min(cornerY[0], cornerY[1]) - widest * Math.abs(tx);
    const bottom = Math.max(cornerY[0], cornerY[1]) + widest * Math.abs(tx);
    const left = Math.min(cornerX[0], cornerX[1]) - widest * Math.abs(ty);
    const right = Math.max(cornerX[0], cornerX[1]) + widest * Math.abs(ty);

    const rowFrom = Math.max(0, Math.floor(top * scale) - field.y);
    const rowTo = Math.min(fieldHeight - 1, Math.ceil(bottom * scale) - field.y);
    const columnFrom = Math.max(0, Math.floor(left * scale) - field.x);
    const columnTo = Math.min(fieldWidth - 1, Math.ceil(right * scale) - field.x);

    for (let row = rowFrom; row <= rowTo; row++) {
      const iy = (row + field.y + 0.5) * inverse;
      const oy = iy - a.y;

      let low = (columnFrom + field.x + 0.5) * inverse - a.x;
      let high = (columnTo + field.x + 0.5) * inverse - a.x;
      if (Math.abs(tx) > 1e-6) {
        const p = (-reachBefore - oy * ty) / tx;
        const q = (length + reachAfter - oy * ty) / tx;
        low = Math.max(low, Math.min(p, q));
        high = Math.min(high, Math.max(p, q));
      }
      if (Math.abs(ty) > 1e-6) {
        const p = (oy * tx - widest) / ty;
        const q = (oy * tx + widest) / ty;
        low = Math.max(low, Math.min(p, q));
        high = Math.min(high, Math.max(p, q));
      }
      if (low > high) continue;

      const first = Math.max(columnFrom, Math.floor((low + a.x) * scale - 0.5) - field.x);
      const final = Math.min(columnTo, Math.ceil((high + a.x) * scale - 0.5) - field.x);

      for (let column = first; column <= final; column++) {
        const ix = (column + field.x + 0.5) * inverse;
        const ox = ix - a.x;
        const along = ox * tx + oy * ty;
        if (along < -reachBefore || along > length + reachAfter) continue;
        const across = oy * tx - ox * ty;
        const foot = along + lean * Math.abs(across);
        const inside = foot < 0 ? 0 : foot > length ? length : foot;
        const f = inside / length;
        const radius = a.r + (b.r - a.r) * f;
        let over = along - inside;
        let square = false;
        if (press !== 0 && over > 0 && inside === length) {
          const pushed = over - Math.max(0, across * press);
          over = pushed > 0 ? pushed * 1.2 : 0;
          square = true;
        }
        const distance = over === 0
          ? Math.abs(across)
          : square
            ? Math.sqrt(Math.sqrt(over * over * over * over + across * across * across * across))
            : Math.sqrt(over * over + across * across);
        const fray = radius * 0.13;
        if (distance > radius + fray * 0.5 + 2) continue;

        const gx = ix * 0.8;
        const gy = iy * 0.8;
        const gxi = Math.floor(gx);
        const gyi = Math.floor(gy);
        const gxf = gx - gxi;
        const gyf = gy - gyi;
        const g0 = (gyi & TILE_MASK) * TILE;
        const g1 = ((gyi + 1) & TILE_MASK) * TILE;
        const c0 = gxi & TILE_MASK;
        const c1 = (gxi + 1) & TILE_MASK;
        const paper =
          (grain[g0 + c0] * (1 - gxf) + grain[g0 + c1] * gxf) * (1 - gyf) +
          (grain[g1 + c0] * (1 - gxf) + grain[g1 + c1] * gxf) * gyf;

        const dry = a.dry + (b.dry - a.dry) * f;
        const side = radius > 0.01 ? across / radius : 0;

        const lane = (across * hairScale) / Math.sqrt(radius + 1) + hairShift;
        const run = (a.s + along) * runScale + runShift;
        const laneIndex = Math.floor(lane);
        const runIndex = Math.floor(run);
        const laneMix = lane - laneIndex;
        const runMix = run - runIndex;
        const l0 = (laneIndex & TILE_MASK) * TILE;
        const l1 = ((laneIndex + 1) & TILE_MASK) * TILE;
        const r0 = runIndex & TILE_MASK;
        const r1 = (runIndex + 1) & TILE_MASK;
        const strand =
          (hair[l0 + r0] * (1 - runMix) + hair[l0 + r1] * runMix) * (1 - laneMix) +
          (hair[l1 + r0] * (1 - runMix) + hair[l1 + r1] * runMix) * laneMix;

        const clumpLane = lane * 0.29 + 90;
        const clumpIndex = Math.floor(clumpLane);
        const clumpMix = clumpLane - clumpIndex;
        const clumpRun = (runIndex >> 1) & TILE_MASK;
        const clump =
          hair[(clumpIndex & TILE_MASK) * TILE + clumpRun] * (1 - clumpMix) +
          hair[((clumpIndex + 1) & TILE_MASK) * TILE + clumpRun] * clumpMix;

        const rough = radius < 45 ? 0.35 + radius * 0.04 : 2.15;
        const edge = radius + (paper - 0.5) * rough + (strand * 0.6 + clump * 0.4 - 0.5) * fray;
        const cover = (edge - distance) * scale + 0.5;
        if (cover <= 0) continue;

        let ink = cover < 1 ? cover : 1;
        if (dry > 0.01) {
          const hold = strand * 0.46 + clump * 0.3 + paper * 0.24;
          const thirst = dry * (0.62 + 0.3 * side * side) + 0.06;
          const load = (hold - thirst) / (0.07 + 0.1 * (1 - dry)) + 0.5;
          if (load <= 0) continue;
          if (load < 1) ink *= load;
        }

        const rim = a.s < radius ? 1 : (radius - Math.abs(across)) / (radius * 0.1 + 1.5);
        const pool = rim < 1 ? (rim > 0 ? rim : 0) : 1;
        ink *= 1 - pool * (0.006 + 0.036 * strand + 0.022 * paper);

        const value = (ink * 255 + 0.5) | 0;
        const index = row * fieldWidth + column;
        if (value > data[index]) data[index] = value;
      }
    }
  }
}

export function parseHexColor(color: string): [number, number, number] {
  const hex = color.startsWith('#') ? color.slice(1) : color;
  const full = hex.length === 3 ? hex.replace(/./g, (c) => c + c) : hex;
  const value = parseInt(full.slice(0, 6), 16);
  return Number.isNaN(value) ? [0, 0, 0] : [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function traceBrushBody(ctx: CanvasRenderingContext2D, annotation: Annotation, ratio: number): void {
  const { samples } = buildBrushSamples(annotation.points, annotation.strokeWidth);
  ctx.fillStyle = annotation.color;
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i];
    const ra = Math.max(1, a.r * ratio);
    ctx.beginPath();
    ctx.arc(a.x, a.y, ra, 0, Math.PI * 2);
    ctx.fill();
    if (i === samples.length - 1) break;
    const b = samples[i + 1];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length < 1e-4) continue;
    const rb = Math.max(1, b.r * ratio);
    const nx = -(b.y - a.y) / length;
    const ny = (b.x - a.x) / length;
    ctx.beginPath();
    ctx.moveTo(a.x + nx * ra, a.y + ny * ra);
    ctx.lineTo(b.x + nx * rb, b.y + ny * rb);
    ctx.lineTo(b.x - nx * rb, b.y - ny * rb);
    ctx.lineTo(a.x - nx * ra, a.y - ny * ra);
    ctx.closePath();
    ctx.fill();
  }
}
