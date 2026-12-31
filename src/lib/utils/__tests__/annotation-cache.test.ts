import { describe, expect, test } from 'vitest';
import type { Annotation } from '../../types';
import { canDoIncrementalUpdate, createAnnotationCacheState, hashAnnotations } from '../annotation-cache';

const stroke = (id: string): Annotation => ({
  id,
  type: 'pen',
  color: '#000000',
  strokeWidth: 10,
  points: [{ x: 0, y: 0 }, { x: 10, y: 10 }],
  shadow: false
});

const cached = (annotations: Annotation[]) => ({
  ...createAnnotationCacheState(),
  committedCanvas: {} as HTMLCanvasElement,
  committedHash: hashAnnotations(annotations),
  committedCount: annotations.length,
  isDirty: false
});

describe('incremental annotation cache', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(stroke);

  test('a stroke added at the end is drawn on top of the cache', () => {
    expect(canDoIncrementalUpdate(cached([a, b]), [a, b, c])).toBe(true);
    expect(canDoIncrementalUpdate(cached([]), [a])).toBe(true);
  });

  test('a stroke restored in the middle by undo is not treated as an addition', () => {
    expect(canDoIncrementalUpdate(cached([a, c]), [a, b, c])).toBe(false);
  });
});
