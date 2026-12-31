import type { Annotation } from '../types';
import {
  buildBrushSamples,
  createInkField,
  inkBounds,
  layInk,
  parseHexColor,
  strokeSeed,
  type InkBounds,
  type InkField
} from './brush-engine';

interface BrushPicture {
  canvas: HTMLCanvasElement;
  x: number;
  y: number;
  scale: number;
}

type Projection = (point: { x: number; y: number }) => { x: number; y: number };

const MAX_PICTURE_PIXELS = 4_000_000;
const MAX_CACHED_PIXELS = 16_000_000;
const LIVE_BLOCK = 256;

const pictures = new Map<string, BrushPicture>();
let cachedPixels = 0;

function pictureKey(annotation: Annotation): string {
  return `${annotation.id}:${annotation.points.length}:${annotation.strokeWidth}:${annotation.color}`;
}

function paint(field: InkField, region: InkBounds, rgb: [number, number, number], overlay?: InkField): ImageData {
  const width = region.maxX - region.minX;
  const height = region.maxY - region.minY;
  const image = new ImageData(width, height);
  const pixels = new Uint32Array(image.data.buffer);
  const color = (rgb[2] << 16) | (rgb[1] << 8) | rgb[0];
  for (let row = 0; row < height; row++) {
    const y = region.minY + row;
    let source = (y - field.y) * field.width + (region.minX - field.x);
    let target = row * width;
    const overlayRow = overlay && y >= overlay.y && y < overlay.y + overlay.height ? (y - overlay.y) * overlay.width : -1;
    for (let column = 0; column < width; column++, source++, target++) {
      let ink = field.data[source];
      if (overlayRow >= 0) {
        const ox = region.minX + column - overlay!.x;
        if (ox >= 0 && ox < overlay!.width) {
          const top = overlay!.data[overlayRow + ox];
          if (top > ink) ink = top;
        }
      }
      if (ink) pixels[target] = (ink << 24) | color;
    }
  }
  return image;
}

function makePicture(annotation: Annotation): BrushPicture | null {
  const { samples } = buildBrushSamples(annotation.points, annotation.strokeWidth);
  if (samples.length < 2) return null;
  const last = samples.length - 1;
  const full = inkBounds(samples, 0, last);
  const area = (full.maxX - full.minX) * (full.maxY - full.minY);
  const scale = area > MAX_PICTURE_PIXELS ? Math.sqrt(MAX_PICTURE_PIXELS / area) : 1;
  const bounds = scale === 1 ? full : inkBounds(samples, 0, last, scale);
  const field = createInkField(bounds);
  layInk(field, samples, 0, last, annotation.strokeWidth, strokeSeed(annotation.id), scale);

  const canvas = document.createElement('canvas');
  canvas.width = field.width;
  canvas.height = field.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.putImageData(paint(field, bounds, parseHexColor(annotation.color)), 0, 0);
  return { canvas, x: field.x, y: field.y, scale };
}

function release(picture: BrushPicture): void {
  cachedPixels -= picture.canvas.width * picture.canvas.height;
  picture.canvas.width = 0;
  picture.canvas.height = 0;
}

function getPicture(annotation: Annotation): BrushPicture | null {
  const key = pictureKey(annotation);
  const cached = pictures.get(key);
  if (cached) {
    pictures.delete(key);
    pictures.set(key, cached);
    return cached;
  }
  const picture = makePicture(annotation);
  if (!picture) return null;
  pictures.set(key, picture);
  cachedPixels += picture.canvas.width * picture.canvas.height;
  for (const [oldKey, old] of pictures) {
    if (cachedPixels <= MAX_CACHED_PIXELS || old === picture) break;
    pictures.delete(oldKey);
    release(old);
  }
  return picture;
}

function drawPicture(ctx: CanvasRenderingContext2D, picture: BrushPicture, project: Projection, totalScale: number): void {
  const origin = project({ x: picture.x / picture.scale, y: picture.y / picture.scale });
  const ratio = totalScale / picture.scale;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(picture.canvas, origin.x, origin.y, picture.canvas.width * ratio, picture.canvas.height * ratio);
}

export function drawBrushStroke(
  ctx: CanvasRenderingContext2D,
  annotation: Annotation,
  project: Projection,
  totalScale: number
): void {
  const picture = getPicture(annotation);
  if (picture) drawPicture(ctx, picture, project, totalScale);
}

interface LiveStroke {
  id: string;
  field: InkField;
  picture: BrushPicture;
  settled: number;
  tail: InkBounds | null;
}

let live: LiveStroke | null = null;

function blockBounds(bounds: InkBounds): InkBounds {
  return {
    minX: Math.floor(bounds.minX / LIVE_BLOCK) * LIVE_BLOCK,
    minY: Math.floor(bounds.minY / LIVE_BLOCK) * LIVE_BLOCK,
    maxX: Math.ceil(bounds.maxX / LIVE_BLOCK) * LIVE_BLOCK,
    maxY: Math.ceil(bounds.maxY / LIVE_BLOCK) * LIVE_BLOCK
  };
}

function join(a: InkBounds, b: InkBounds): InkBounds {
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY)
  };
}

function fieldBounds(field: InkField): InkBounds {
  return { minX: field.x, minY: field.y, maxX: field.x + field.width, maxY: field.y + field.height };
}

function startLive(id: string, bounds: InkBounds): LiveStroke {
  const field = createInkField(blockBounds(bounds));
  const canvas = live?.picture.canvas ?? document.createElement('canvas');
  canvas.width = field.width;
  canvas.height = field.height;
  return { id, field, picture: { canvas, x: field.x, y: field.y, scale: 1 }, settled: 0, tail: null };
}

function growLive(stroke: LiveStroke, bounds: InkBounds): void {
  const current = fieldBounds(stroke.field);
  if (bounds.minX >= current.minX && bounds.minY >= current.minY && bounds.maxX <= current.maxX && bounds.maxY <= current.maxY) return;
  const grown = createInkField(join(current, blockBounds(bounds)));
  const { field, picture } = stroke;
  const offsetX = field.x - grown.x;
  const offsetY = field.y - grown.y;
  for (let row = 0; row < field.height; row++) {
    grown.data.set(field.data.subarray(row * field.width, (row + 1) * field.width), (row + offsetY) * grown.width + offsetX);
  }
  const canvas = document.createElement('canvas');
  canvas.width = grown.width;
  canvas.height = grown.height;
  canvas.getContext('2d')?.drawImage(picture.canvas, offsetX, offsetY);
  picture.canvas.width = 0;
  picture.canvas.height = 0;
  stroke.field = grown;
  stroke.picture = { canvas, x: grown.x, y: grown.y, scale: 1 };
}

export function drawLiveBrushStroke(
  ctx: CanvasRenderingContext2D,
  annotation: Annotation,
  project: Projection,
  totalScale: number
): void {
  const { samples, settled } = buildBrushSamples(annotation.points, annotation.strokeWidth);
  const last = samples.length - 1;
  if (last < 1) return;
  if (live?.id !== annotation.id) live = startLive(annotation.id, inkBounds(samples, 0, last));

  const stroke = live;
  const from = stroke.settled;
  const fresh = inkBounds(samples, from, last);
  growLive(stroke, fresh);

  const seed = strokeSeed(annotation.id);
  if (settled > from) {
    layInk(stroke.field, samples, from, settled, annotation.strokeWidth, seed);
    stroke.settled = settled;
  }

  const tailBounds = inkBounds(samples, stroke.settled, last);
  const tail = createInkField(tailBounds);
  layInk(tail, samples, stroke.settled, last, annotation.strokeWidth, seed);

  const region = stroke.tail ? join(fresh, stroke.tail) : fresh;
  stroke.tail = tailBounds;
  stroke.picture.canvas
    .getContext('2d')
    ?.putImageData(
      paint(stroke.field, region, parseHexColor(annotation.color), tail),
      region.minX - stroke.field.x,
      region.minY - stroke.field.y
    );

  drawPicture(ctx, stroke.picture, project, totalScale);
}

export function endLiveBrushStroke(): void {
  if (!live) return;
  live.picture.canvas.width = 0;
  live.picture.canvas.height = 0;
  live = null;
}

export function clearBrushPictures(): void {
  for (const picture of pictures.values()) release(picture);
  pictures.clear();
  cachedPixels = 0;
  endLiveBrushStroke();
}
