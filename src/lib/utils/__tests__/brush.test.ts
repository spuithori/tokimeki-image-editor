import { describe, expect, test } from 'vitest';
import type { Annotation } from '../../types';
import { addPointToBrush, createBrushAnnotation, finalizeBrushStroke } from '../drawing';
import { buildBrushSamples, createInkField, inkBounds, layInk } from '../brush-engine';

interface Drawn {
  stroke: Annotation;
  speeds: number[];
  steps: Annotation[];
}

function draw(hz: number, duration: number, at: (t: number) => [number, number], pressure?: (t: number) => number): Drawn {
  const count = Math.round((duration / 1000) * hz);
  const [x, y] = at(0);
  let { annotation, brushState } = createBrushAnnotation({ x, y }, '#000000', 90, false, { time: 0, pressure: pressure?.(0) });
  const steps = [annotation];
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    const [px, py] = at(t);
    const next = addPointToBrush(annotation, { x: px, y: py }, brushState, 90, { time: t * duration, pressure: pressure?.(t) });
    if (!next) continue;
    ({ annotation, brushState } = next);
    steps.push(annotation);
  }
  return { stroke: annotation, speeds: brushState.recentSpeeds, steps };
}

const curve = (t: number): [number, number] => [200 + 900 * t, 400 + 160 * Math.sin(t * 5)];
const widthsOf = (stroke: Annotation) => stroke.points.map((p) => p.width!);

describe('brush stroke endings', () => {
  test('a flick narrows all the way to the tip', () => {
    const { stroke, speeds } = draw(60, 450, curve);
    const widths = widthsOf(finalizeBrushStroke(stroke, speeds, 5));
    const tail = widths.slice(-4);
    for (let i = 1; i < tail.length; i++) expect(tail[i]).toBeLessThan(tail[i - 1]);
    expect(tail[3]).toBeLessThan(widths[0] * 0.1);
  });

  test('a pause before lifting keeps the width', () => {
    const { stroke, speeds } = draw(60, 450, curve);
    expect(finalizeBrushStroke(stroke, speeds, 200)).toBe(stroke);
  });

  test('slowing to a stop does not balloon', () => {
    const { stroke } = draw(60, 900, (t) => curve(t * t * (3 - 2 * t)));
    const widths = widthsOf(stroke);
    expect(widths[widths.length - 1]).toBeLessThan(stroke.strokeWidth * 1.5);
  });
});

test('high-rate pointers feel the same as 60Hz ones', () => {
  const slow = draw(60, 700, curve).stroke;
  const fast = draw(480, 700, curve).stroke;
  const at = (stroke: Annotation, x: number) => stroke.points.reduce((a, b) => (Math.abs(b.x - x) < Math.abs(a.x - x) ? b : a)).width!;
  for (const x of [400, 600, 800, 1000]) {
    expect(Math.abs(at(fast, x) - at(slow, x)) / at(slow, x)).toBeLessThan(0.15);
  }
});

test('pen pressure drives the width', () => {
  const { stroke } = draw(60, 900, curve, (t) => 0.1 + 0.8 * t);
  const widths = widthsOf(stroke);
  expect(widths[widths.length - 1]).toBeGreaterThan(widths[0] * 4);
});

test('ink laid while drawing equals the ink of the whole stroke', () => {
  const { stroke, steps } = draw(120, 320, (t) => [200 + 700 * t, 300 + 180 * Math.sin(t * 9)]);
  const { samples } = buildBrushSamples(stroke.points, 90);
  const last = samples.length - 1;
  const bounds = inkBounds(samples, 0, last);
  const whole = createInkField(bounds);
  layInk(whole, samples, 0, last, 90, 7);

  const live = createInkField(bounds);
  let settledTo = 0;
  for (const step of steps) {
    const partial = buildBrushSamples(step.points, 90);
    if (partial.settled > settledTo) {
      layInk(live, partial.samples, settledTo, partial.settled, 90, 7);
      settledTo = partial.settled;
    }
  }
  expect(settledTo).toBeGreaterThan(last * 0.6);
  layInk(live, samples, settledTo, last, 90, 7);

  let differing = 0;
  let inked = 0;
  for (let i = 0; i < whole.data.length; i++) {
    if (whole.data[i]) inked++;
    if (Math.abs(whole.data[i] - live.data[i]) > 2) differing++;
  }
  expect(inked).toBeGreaterThan(10000);
  expect(differing / inked).toBeLessThan(0.002);
});
