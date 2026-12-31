<script lang="ts">
  import { onMount } from 'svelte';
  import { _ } from 'tokimeki-i18n';
  import type { Annotation, AnnotationType, AnnotationPoint, Viewport, TransformState, CropArea, StampArea } from '../types';
  import { screenToImageCoords, getOrCreateFillCanvas, applyStamps } from '../utils/canvas';
  import {
    createAnnotationCacheState,
    updateAnnotationCache,
    renderAnnotationsWithCache,
    clearLodCache,
    type AnnotationCacheState
  } from '../utils/annotation-cache';
  import {
    initAnnotationWebGPU,
    cancelPendingRenders,
    clearAnnotationTextureCache
  } from '../utils/webgpu-annotation';
  import { initWasm } from '../wasm/stroke-processor';
  import {
    getEventCoords,
    createPenAnnotation,
    createBrushAnnotation,
    createFillAnnotation,
    createEraserStrokeAnnotation,
    addPointToPen,
    addPointToBrush,
    finalizeBrushStroke,
    performFloodFill,
    getCompositeImageData,
    getAnnotationOnlyImageData,
    generateSmoothPath,
    generateSmoothPathWithLOD,
    smoothPoints,
    interpolateBrushPoints,
    generateBrushPath,
    generateBrushPathWithLOD,
    MIN_POINT_DISTANCE,
    type BrushState
  } from '../utils/drawing';
  import {
    createEditorInteractionState,
    handleOverlayKeyDown,
    handleOverlayKeyUp,
    calculatePanOffset,
    calculateZoomViewport,
    shouldPan,
    type EditorInteractionState,
    type EditorContext
  } from '../utils/editor-interaction';
  import {
    screenToImageCoords as sharedScreenToImageCoords,
    imageToCanvasCoords as sharedImageToCanvasCoords,
    type CoordinateContext
  } from '../utils/coordinates';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Eraser from '@lucide/svelte/icons/eraser';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Square from '@lucide/svelte/icons/square';
  import Brush from '@lucide/svelte/icons/brush';
  import Type from '@lucide/svelte/icons/type';
  import PaintBucket from '@lucide/svelte/icons/paint-bucket';
  import X from '@lucide/svelte/icons/x';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import Layers from '@lucide/svelte/icons/layers';
  import ImageOff from '@lucide/svelte/icons/image-off';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import FloatingRail from './FloatingRail.svelte';
  import RailButton from './RailButton.svelte';
  import Popover from './Popover.svelte';
  import Slider from './Slider.svelte';
  import { haptic } from '../utils/haptics';
  import { DEFAULT_COLOR_PRESETS, DEFAULT_DRAWING_COLOR } from '../utils/colors';
  import { prepareBrush } from '../utils/brush-engine';
  import { endLiveBrushStroke } from '../utils/brush-canvas';

  // Popover state
  let colorPopoverOpen = $state(false);
  let widthPopoverOpen = $state(false);
  let colorAnchor = $state<HTMLElement | null>(null);
  let widthAnchor = $state<HTMLElement | null>(null);

  function selectTool(tool: AnnotationType | 'eraser') {
    if (currentTool === tool) return;
    haptic('selection');
    if (tool === 'brush') prepareBrush();
    currentTool = tool;
  }
  function selectColor(c: string) {
    haptic('selection');
    currentColor = c;
    colorPopoverOpen = false;
  }
  function toggleColorPopover() {
    colorPopoverOpen = !colorPopoverOpen;
    widthPopoverOpen = false;
  }
  function toggleWidthPopover() {
    widthPopoverOpen = !widthPopoverOpen;
    colorPopoverOpen = false;
  }
  function toggleShadow() {
    haptic(shadowEnabled ? 'toggleOff' : 'toggleOn');
    shadowEnabled = !shadowEnabled;
  }
  function toggleIgnoreBg() {
    haptic(ignoreBackground ? 'toggleOff' : 'toggleOn');
    ignoreBackground = !ignoreBackground;
  }
  function setEraserMode(mode: 'layer' | 'paint') {
    if (eraserMode === mode) return;
    haptic('selection');
    eraserMode = mode;
  }

  interface Props {
    canvas: HTMLCanvasElement | null;
    image: HTMLImageElement | null;
    viewport: Viewport;
    transform: TransformState;
    annotations: Annotation[];
    stampAreas?: StampArea[];
    cropArea?: CropArea | null;
    initialTool?: AnnotationType | 'eraser';
    initialStrokeWidth?: number;
    initialColor?: string;
    onUpdate: (annotations: Annotation[]) => void;
    onClose: () => void;
    onViewportChange?: (viewport: Partial<Viewport>) => void;
  }

  let { canvas, image, viewport, transform, annotations, stampAreas = [], cropArea, initialTool, initialStrokeWidth, initialColor, onUpdate, onClose, onViewportChange }: Props = $props();

  let containerElement = $state<HTMLDivElement | null>(null);

  // Tool settings
  let currentTool = $state<AnnotationType | 'eraser'>(initialTool ?? 'pen');
  let currentColor = $state(initialColor ?? DEFAULT_DRAWING_COLOR);
  let strokeWidth = $state(initialStrokeWidth ?? 10);
  let opacity = $state(100);
  let supportsOpacity = $derived(currentTool !== 'eraser' && currentTool !== 'arrow');
  let shadowEnabled = $state(false);
  let ignoreBackground = $state(true); // Fill tool: ignore background image colors
  let eraserMode = $state<'layer' | 'paint'>('layer'); // Eraser mode: layer deletion or paint eraser

  // Text tool state
  let fontSize = $state(48);
  let textInput = $state('');
  let isTextInputVisible = $state(false);
  let textInputPosition = $state<{ x: number; y: number; imageX: number; imageY: number } | null>(null);
  let textInputElement = $state<HTMLInputElement | null>(null);

  // Text drag state
  let isDraggingText = $state(false);
  let draggedTextId = $state<string | null>(null);
  let textDragStart = $state<{ x: number; y: number; originalX: number; originalY: number } | null>(null);
  let isHoveringText = $state(false);

  // Text selection and resize state
  let selectedTextId = $state<string | null>(null);
  let isResizingText = $state(false);
  let textResizeStart = $state<{ y: number; originalFontSize: number } | null>(null);
  let isHoveringResizeHandle = $state(false);

  // Text editing state
  let editingTextId = $state<string | null>(null);
  let editingTextValue = $state('');

  // Clear text selection and editing when switching away from text tool
  $effect(() => {
    if (currentTool !== 'text') {
      selectedTextId = null;
      editingTextId = null;
      editingTextValue = '';
      isTextInputVisible = false;
      textInputPosition = null;
    }
  });

  // Update selected text color when currentColor changes
  let prevColor = $state(currentColor);
  $effect(() => {
    if (selectedTextId && currentColor !== prevColor) {
      const updatedAnnotations = annotations.map(a => {
        if (a.id === selectedTextId) {
          return { ...a, color: currentColor };
        }
        return a;
      });
      onUpdate(updatedAnnotations);
    }
    prevColor = currentColor;
  });

  // Get selected text annotation with canvas bounds
  let selectedTextBounds = $derived.by(() => {
    if (!selectedTextId) return null;
    const annotation = annotations.find(a => a.id === selectedTextId);
    if (!annotation || annotation.type !== 'text' || !annotation.text) return null;

    const point = toCanvasCoords(annotation.points[0]);
    if (!point) return null;

    const totalScale = viewport.scale * viewport.zoom;
    const scaledFontSize = (annotation.fontSize ?? 48) * totalScale;
    const textWidth = calculateTextWidth(annotation.text, scaledFontSize);
    const textHeight = scaledFontSize;

    return {
      annotation,
      x: point.x,
      y: point.y,
      width: textWidth,
      height: textHeight
    };
  });

  // Use shared color presets
  const colorPresets = DEFAULT_COLOR_PRESETS;

  // Calculate text width considering full-width and half-width characters
  function calculateTextWidth(text: string, fontSize: number): number {
    let width = 0;
    for (const char of text) {
      const code = char.charCodeAt(0);
      // Full-width characters: CJK, full-width alphanumeric, Hangul
      const isFullWidth =
        (code >= 0x3000 && code <= 0x9FFF) || // CJK symbols, Hiragana, Katakana, CJK Unified
        (code >= 0xFF00 && code <= 0xFFEF) || // Full-width forms
        (code >= 0xAC00 && code <= 0xD7AF) || // Hangul syllables
        (code >= 0x1100 && code <= 0x11FF);   // Hangul Jamo

      width += isFullWidth ? fontSize : fontSize * 0.6;
    }
    return width;
  }

  // Drawing state
  let isDrawing = $state(false);
  let currentAnnotation = $state.raw<Annotation | null>(null);

  // Brush state for speed-based width calculation (using shared type)
  let brushState: BrushState | null = null;

  interface PointerSample {
    clientX: number;
    clientY: number;
    time: number;
    pressure?: number;
  }

  // Pointer events fire just ahead of the mouse/touch events that drive drawing and carry
  // what those lack: pen pressure and the movements coalesced into a single frame.
  let pointerSamples: PointerSample[] = [];

  function toPointerSample(event: PointerEvent): PointerSample {
    const senses = event.pointerType === 'pen' && event.pressure > 0 && event.pressure !== 0.5;
    return {
      clientX: event.clientX,
      clientY: event.clientY,
      time: event.timeStamp,
      pressure: senses ? event.pressure : undefined
    };
  }

  function handlePointerDown(event: PointerEvent) {
    if (event.isPrimary) pointerSamples = [toPointerSample(event)];
  }

  function handlePointerMove(event: PointerEvent) {
    if (!event.isPrimary || !isDrawing || currentTool !== 'brush') return;
    const coalesced = event.getCoalescedEvents?.() ?? [];
    pointerSamples = (coalesced.length > 0 ? coalesced : [event]).map(toPointerSample);
  }

  function takePointerSamples(fallback: { clientX: number; clientY: number }): PointerSample[] {
    const samples = pointerSamples;
    pointerSamples = [];
    return samples.length > 0 ? samples : [{ ...fallback, time: performance.now() }];
  }

  function withOpacity(annotation: Annotation): Annotation {
    return opacity < 100 ? { ...annotation, opacity: opacity / 100 } : annotation;
  }

  // Interaction state (using shared utility - SAME as Canvas and QuickDrawEditor)
  let interactionState = $state<EditorInteractionState>(createEditorInteractionState());

  // Editor context for shared handlers
  let editorContext = $derived<EditorContext>({
    canvas,
    image,
    viewport,
    cropArea
  });

  // Coordinate context for shared utilities
  let coordContext = $derived<CoordinateContext | null>(
    canvas && image
      ? { canvas, image, viewport, cropArea }
      : null
  );

  // Convert screen coords to image coords (using shared utility)
  function toImageCoords(clientX: number, clientY: number): AnnotationPoint | null {
    if (!coordContext) return null;
    return sharedScreenToImageCoords(clientX, clientY, coordContext);
  }

  // Convert image coords to canvas coords for rendering (using shared utility)
  function toCanvasCoords(point: AnnotationPoint): { x: number; y: number } | null {
    if (!coordContext) return null;
    return sharedImageToCanvasCoords(point, coordContext);
  }

  // WebGPU state for annotation rendering
  let useWebGPUAnnotations = $state(false);

  onMount(() => {
    if (currentTool === 'brush') prepareBrush();

    // Initialize WebGPU for annotations
    initAnnotationWebGPU().then((success) => {
      useWebGPUAnnotations = success;
      if (success) {
        console.log('WebGPU annotation rendering enabled');
      }
    });

    // Initialize WASM for high-performance stroke processing
    initWasm().then((success) => {
      if (success) {
        console.log('WASM stroke processor enabled');
      } else {
        console.log('Using JavaScript fallback for stroke processing');
      }
    });

    if (containerElement) {
      containerElement.addEventListener('touchstart', handleTouchStart as any, { passive: false });
      containerElement.addEventListener('touchmove', handleTouchMove as any, { passive: false });
      containerElement.addEventListener('touchend', handleTouchEnd as any, { passive: false });
    }

    return () => {
      if (containerElement) {
        containerElement.removeEventListener('touchstart', handleTouchStart as any);
        containerElement.removeEventListener('touchmove', handleTouchMove as any);
        containerElement.removeEventListener('touchend', handleTouchEnd as any);
      }
      // Cleanup WebGPU resources on unmount
      cancelPendingRenders();
      clearAnnotationTextureCache();
    };
  });

  // Keyboard handlers for panning (using shared utility - SAME as QuickDrawEditor)
  function handleKeyDown(event: KeyboardEvent) {
    const result = handleOverlayKeyDown(event, interactionState);
    if (result) interactionState = result;
  }

  function handleKeyUp(event: KeyboardEvent) {
    const result = handleOverlayKeyUp(event, interactionState);
    if (result) interactionState = result;
  }

  function handleMouseDown(event: MouseEvent | TouchEvent) {
    if (!canvas || !image) return;
    if ('button' in event && event.button !== 0) return;

    const coords = getEventCoords(event);
    event.preventDefault();

    // Start panning if space is held (using shared utility - SAME as QuickDrawEditor)
    if (shouldPan(interactionState)) {
      interactionState = {
        ...interactionState,
        isPanning: true,
        lastPanPosition: { x: coords.clientX, y: coords.clientY }
      };
      return;
    }

    const imagePoint = toImageCoords(coords.clientX, coords.clientY);
    if (!imagePoint) return;

    if (currentTool === 'text') {
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      const canvasX = (coords.clientX - rect.left) * scaleX;
      const canvasY = (coords.clientY - rect.top) * scaleY;

      // Check if clicking on resize handle of selected text
      if (selectedTextBounds) {
        const handleSize = 12;
        const handleX = selectedTextBounds.x + selectedTextBounds.width;
        const handleY = selectedTextBounds.y + selectedTextBounds.height;

        if (canvasX >= handleX - handleSize && canvasX <= handleX + handleSize &&
            canvasY >= handleY - handleSize && canvasY <= handleY + handleSize) {
          // Start resizing
          isResizingText = true;
          textResizeStart = {
            y: coords.clientY,
            originalFontSize: selectedTextBounds.annotation.fontSize ?? 48
          };
          return;
        }
      }

      // Check if clicking on existing text annotation
      const textAnnotation = findTextAnnotationAtPoint(canvasX, canvasY);
      if (textAnnotation) {
        // Cancel any open text input first
        if (isTextInputVisible) {
          cancelTextInput();
        }

        // Select and start dragging immediately
        selectedTextId = textAnnotation.id;
        isDraggingText = true;
        draggedTextId = textAnnotation.id;
        textDragStart = {
          x: coords.clientX,
          y: coords.clientY,
          originalX: textAnnotation.points[0].x,
          originalY: textAnnotation.points[0].y
        };
        return;
      }

      // Clicking elsewhere - deselect and show text input for new text
      selectedTextId = null;
      textInputPosition = {
        x: coords.clientX - rect.left,
        y: coords.clientY - rect.top,
        imageX: imagePoint.x,
        imageY: imagePoint.y
      };
      textInput = '';
      isTextInputVisible = true;
      // Focus the input after it's rendered
      setTimeout(() => {
        textInputElement?.focus();
      }, 10);
      return;
    }

    if (currentTool === 'eraser') {
      if (eraserMode === 'layer') {
        // Find and remove annotation at click point
        const canvasPoint = { x: coords.clientX, y: coords.clientY };
        const rect = canvas.getBoundingClientRect();
        const localX = canvasPoint.x - rect.left;
        const localY = canvasPoint.y - rect.top;
        const scaleX = canvas.width / rect.width;
        const scaleY = canvas.height / rect.height;
        const canvasX = localX * scaleX;
        const canvasY = localY * scaleY;

        // Check each annotation for hit
        const hitIndex = findAnnotationAtPoint(canvasX, canvasY);
        if (hitIndex !== -1) {
          const updated = annotations.filter((_, i) => i !== hitIndex);
          onUpdate(updated);
        }
        return;
      } else {
        // Paint eraser mode: create eraser stroke
        isDrawing = true;
        currentAnnotation = createEraserStrokeAnnotation(imagePoint, strokeWidth);
        return;
      }
    }

    if (currentTool === 'fill') {
      // Get image data based on ignoreBackground setting
      const imageData = ignoreBackground
        ? getAnnotationOnlyImageData(image.width, image.height, annotations)
        : getCompositeImageData(image, annotations);
      const fillResult = performFloodFill(imageData, imagePoint.x, imagePoint.y, 32);

      if (fillResult && fillResult.pixelCount > 0) {
        const fillAnnotation = withOpacity(createFillAnnotation(imagePoint, currentColor, fillResult.mask));
        onUpdate([...annotations, fillAnnotation]);
      }
      return;
    }

    isDrawing = true;

    if (currentTool === 'pen') {
      // Use shared drawing utility
      currentAnnotation = withOpacity(createPenAnnotation(imagePoint, currentColor, strokeWidth, shadowEnabled));
    } else if (currentTool === 'brush') {
      // Use shared drawing utility
      const [sample] = takePointerSamples(coords);
      const result = createBrushAnnotation(imagePoint, currentColor, strokeWidth, shadowEnabled, sample);
      currentAnnotation = withOpacity(result.annotation);
      brushState = result.brushState;
    } else if (currentTool === 'arrow' || currentTool === 'rectangle') {
      currentAnnotation = {
        id: `annotation-${Date.now()}`,
        type: currentTool,
        color: currentColor,
        strokeWidth: strokeWidth,
        points: [imagePoint, imagePoint],
        shadow: shadowEnabled
      };
      if (currentTool === 'rectangle') currentAnnotation = withOpacity(currentAnnotation);
    }
  }

  function handleMouseMove(event: MouseEvent | TouchEvent) {
    const coords = getEventCoords(event);

    // Check hover state for text tool
    if (currentTool === 'text' && canvas && !isDraggingText && !interactionState.isPanning && !isResizingText) {
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      const canvasX = (coords.clientX - rect.left) * scaleX;
      const canvasY = (coords.clientY - rect.top) * scaleY;

      // Check if hovering over resize handle
      if (selectedTextBounds) {
        const handleSize = 12;
        const handleX = selectedTextBounds.x + selectedTextBounds.width;
        const handleY = selectedTextBounds.y + selectedTextBounds.height;
        if (canvasX >= handleX - handleSize && canvasX <= handleX + handleSize &&
            canvasY >= handleY - handleSize && canvasY <= handleY + handleSize) {
          isHoveringText = false;
          isHoveringResizeHandle = true;
          return;
        }
      }
      isHoveringResizeHandle = false;

      const textAnnotation = findTextAnnotationAtPoint(canvasX, canvasY);
      isHoveringText = textAnnotation !== null;
    } else if (currentTool !== 'text') {
      isHoveringText = false;
      isHoveringResizeHandle = false;
    }

    // Handle panning (using shared utility - SAME as QuickDrawEditor)
    if (interactionState.isPanning && canvas && image && onViewportChange) {
      event.preventDefault();
      const deltaX = coords.clientX - interactionState.lastPanPosition.x;
      const deltaY = coords.clientY - interactionState.lastPanPosition.y;
      const result = calculatePanOffset(viewport, deltaX, deltaY, image.width, image.height, canvas.width, canvas.height, cropArea);
      interactionState = { ...interactionState, lastPanPosition: { x: coords.clientX, y: coords.clientY } };
      onViewportChange(result);
      return;
    }

    // Handle text resizing
    if (isResizingText && selectedTextId && textResizeStart) {
      event.preventDefault();
      const dy = coords.clientY - textResizeStart.y;
      // Scale: moving down increases size, moving up decreases
      const scaleFactor = 1 + dy / 100;
      const newFontSize = Math.max(12, Math.min(300, textResizeStart.originalFontSize * scaleFactor));

      const updatedAnnotations = annotations.map(a => {
        if (a.id === selectedTextId) {
          return { ...a, fontSize: Math.round(newFontSize) };
        }
        return a;
      });
      onUpdate(updatedAnnotations);
      return;
    }

    // Handle text dragging
    if (isDraggingText && draggedTextId && textDragStart && canvas) {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const totalScale = viewport.scale * viewport.zoom;

      // Calculate delta in screen pixels, then convert to image coordinates
      const dx = (coords.clientX - textDragStart.x) * (canvas.width / rect.width) / totalScale;
      const dy = (coords.clientY - textDragStart.y) * (canvas.height / rect.height) / totalScale;

      // Update the annotation position
      const updatedAnnotations = annotations.map(a => {
        if (a.id === draggedTextId) {
          return {
            ...a,
            points: [{ x: textDragStart.originalX + dx, y: textDragStart.originalY + dy }]
          };
        }
        return a;
      });
      onUpdate(updatedAnnotations);
      return;
    }

    if (!isDrawing || !currentAnnotation || !canvas || !image) return;

    const imagePoint = toImageCoords(coords.clientX, coords.clientY);
    if (!imagePoint) return;

    event.preventDefault();

    if (currentTool === 'pen' || (currentTool === 'eraser' && eraserMode === 'paint')) {
      // Use shared drawing utility (also used for eraser strokes)
      const updated = addPointToPen(currentAnnotation, imagePoint);
      if (updated) {
        currentAnnotation = updated;
      }
    } else if (currentTool === 'brush' && brushState) {
      // Use shared drawing utility
      let stroke = currentAnnotation;
      let motion = brushState;
      for (const sample of takePointerSamples(coords)) {
        const point = toImageCoords(sample.clientX, sample.clientY);
        const result = point && addPointToBrush(stroke, point, motion, strokeWidth, sample);
        if (!result) continue;
        stroke = result.annotation;
        motion = result.brushState;
      }
      currentAnnotation = stroke;
      brushState = motion;
    } else if (currentTool === 'arrow' || currentTool === 'rectangle') {
      currentAnnotation = {
        ...currentAnnotation,
        points: [currentAnnotation.points[0], imagePoint]
      };
    }
  }

  function handleMouseUp(event?: MouseEvent | TouchEvent) {
    // Stop panning (using shared utility - SAME as QuickDrawEditor)
    if (interactionState.isPanning) {
      interactionState = { ...interactionState, isPanning: false };
      return;
    }

    // Stop text resizing
    if (isResizingText) {
      isResizingText = false;
      textResizeStart = null;
      return;
    }

    // Stop text dragging
    if (isDraggingText) {
      isDraggingText = false;
      draggedTextId = null;
      textDragStart = null;
      return;
    }

    if (!isDrawing || !currentAnnotation) {
      isDrawing = false;
      return;
    }

    // Apply exit stroke (抜き) for brush (using shared utility)
    if (currentAnnotation.type === 'brush' && brushState) {
      currentAnnotation = finalizeBrushStroke(
        currentAnnotation,
        brushState.recentSpeeds,
        performance.now() - brushState.lastPointTime
      );
    }

    // Only save if annotation has enough points
    if (currentAnnotation.points.length >= 2 ||
       (currentAnnotation.type === 'pen' && currentAnnotation.points.length >= 1) ||
       (currentAnnotation.type === 'brush' && currentAnnotation.points.length >= 1) ||
       (currentAnnotation.type === 'eraser-stroke' && currentAnnotation.points.length >= 1)) {
      // For arrow/rectangle, ensure start and end are different
      if (currentAnnotation.type !== 'pen' && currentAnnotation.type !== 'brush' && currentAnnotation.type !== 'eraser-stroke') {
        const start = currentAnnotation.points[0];
        const end = currentAnnotation.points[1];
        const distance = Math.sqrt(Math.pow(end.x - start.x, 2) + Math.pow(end.y - start.y, 2));
        if (distance > 5) {
          onUpdate([...annotations, currentAnnotation]);
        }
      } else {
        onUpdate([...annotations, currentAnnotation]);
      }
    }

    isDrawing = false;
    // Delay clearing currentAnnotation to ensure annotations update is processed first
    // This prevents a brief flash where hasEraserStrokes becomes false
    const annotationToReset = currentAnnotation;
    if (annotationToReset?.type === 'eraser-stroke') {
      setTimeout(() => {
        if (currentAnnotation === annotationToReset) {
          currentAnnotation = null;
        }
      }, 0);
    } else {
      currentAnnotation = null;
    }
    brushState = null;
    endLiveBrushStroke();
  }

  function findTextAnnotationAtPoint(canvasX: number, canvasY: number): Annotation | null {
    const totalScale = viewport.scale * viewport.zoom;

    for (let i = annotations.length - 1; i >= 0; i--) {
      const annotation = annotations[i];
      if (annotation.type !== 'text' || !annotation.text) continue;

      const points = annotation.points.map(p => toCanvasCoords(p)).filter(Boolean) as { x: number; y: number }[];
      if (points.length === 0) continue;

      const fontSize = (annotation.fontSize ?? 48) * totalScale;
      const textWidth = calculateTextWidth(annotation.text, fontSize);
      const textHeight = fontSize;
      const textX = points[0].x;
      const textY = points[0].y;

      if (canvasX >= textX - 5 && canvasX <= textX + textWidth + 5 &&
          canvasY >= textY - 5 && canvasY <= textY + textHeight + 5) {
        return annotation;
      }
    }

    return null;
  }

  function findAnnotationAtPoint(canvasX: number, canvasY: number): number {
    const hitRadius = 10;

    for (let i = annotations.length - 1; i >= 0; i--) {
      const annotation = annotations[i];
      const points = annotation.points.map(p => toCanvasCoords(p)).filter(Boolean) as { x: number; y: number }[];

      if (annotation.type === 'pen') {
        // Check distance to any segment
        for (let j = 0; j < points.length - 1; j++) {
          const dist = pointToSegmentDistance(canvasX, canvasY, points[j], points[j + 1]);
          if (dist < hitRadius) return i;
        }
      } else if (annotation.type === 'brush') {
        const totalScale = viewport.scale * viewport.zoom;
        for (let j = 0; j < points.length; j++) {
          const reach = ((annotation.points[j].width ?? annotation.strokeWidth) * totalScale) / 2;
          const dist = pointToSegmentDistance(canvasX, canvasY, points[j], points[Math.min(j + 1, points.length - 1)]);
          if (dist < Math.max(hitRadius, reach)) return i;
        }
      } else if (annotation.type === 'arrow') {
        if (points.length >= 2) {
          const dist = pointToSegmentDistance(canvasX, canvasY, points[0], points[1]);
          if (dist < hitRadius) return i;
        }
      } else if (annotation.type === 'rectangle') {
        if (points.length >= 2) {
          const minX = Math.min(points[0].x, points[1].x);
          const maxX = Math.max(points[0].x, points[1].x);
          const minY = Math.min(points[0].y, points[1].y);
          const maxY = Math.max(points[0].y, points[1].y);

          // Check if near any edge
          const nearTop = Math.abs(canvasY - minY) < hitRadius && canvasX >= minX - hitRadius && canvasX <= maxX + hitRadius;
          const nearBottom = Math.abs(canvasY - maxY) < hitRadius && canvasX >= minX - hitRadius && canvasX <= maxX + hitRadius;
          const nearLeft = Math.abs(canvasX - minX) < hitRadius && canvasY >= minY - hitRadius && canvasY <= maxY + hitRadius;
          const nearRight = Math.abs(canvasX - maxX) < hitRadius && canvasY >= minY - hitRadius && canvasY <= maxY + hitRadius;

          if (nearTop || nearBottom || nearLeft || nearRight) return i;
        }
      } else if (annotation.type === 'text' && annotation.text) {
        if (points.length >= 1) {
          const totalScale = viewport.scale * viewport.zoom;
          const fontSize = (annotation.fontSize ?? 48) * totalScale;
          const textWidth = calculateTextWidth(annotation.text, fontSize);
          const textHeight = fontSize;
          const textX = points[0].x;
          const textY = points[0].y;

          if (canvasX >= textX - hitRadius && canvasX <= textX + textWidth + hitRadius &&
              canvasY >= textY - hitRadius && canvasY <= textY + textHeight + hitRadius) {
            return i;
          }
        }
      }
    }

    return -1;
  }

  function pointToSegmentDistance(px: number, py: number, a: { x: number; y: number }, b: { x: number; y: number }): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSq = dx * dx + dy * dy;

    if (lengthSq === 0) {
      return Math.sqrt((px - a.x) ** 2 + (py - a.y) ** 2);
    }

    let t = ((px - a.x) * dx + (py - a.y) * dy) / lengthSq;
    t = Math.max(0, Math.min(1, t));

    const nearestX = a.x + t * dx;
    const nearestY = a.y + t * dy;

    return Math.sqrt((px - nearestX) ** 2 + (py - nearestY) ** 2);
  }

  function handleClearAll() {
    onUpdate([]);
  }

  function confirmTextInput() {
    if (textInput.trim() && textInputPosition) {
      const newAnnotation: Annotation = {
        id: `annotation-${Date.now()}`,
        type: 'text',
        color: currentColor,
        strokeWidth: strokeWidth,
        points: [{ x: textInputPosition.imageX, y: textInputPosition.imageY }],
        shadow: shadowEnabled,
        text: textInput.trim(),
        fontSize: fontSize
      };
      onUpdate([...annotations, withOpacity(newAnnotation)]);
    }
    cancelTextInput();
  }

  function cancelTextInput() {
    isTextInputVisible = false;
    textInput = '';
    textInputPosition = null;
  }

  function handleTextInputKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (editingTextId) {
        confirmTextEdit();
      } else {
        confirmTextInput();
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (editingTextId) {
        cancelTextEdit();
      } else {
        cancelTextInput();
      }
    }
  }

  function startTextEdit(annotation: Annotation) {
    if (!annotation.text) return;
    editingTextId = annotation.id;
    editingTextValue = annotation.text;
    isTextInputVisible = true;

    // Position the input at the text location
    const point = toCanvasCoords(annotation.points[0]);
    if (point && canvas) {
      const rect = canvas.getBoundingClientRect();
      const scaleX = rect.width / canvas.width;
      const scaleY = rect.height / canvas.height;
      textInputPosition = {
        x: point.x * scaleX,
        y: point.y * scaleY,
        imageX: annotation.points[0].x,
        imageY: annotation.points[0].y
      };
    }

    setTimeout(() => {
      textInputElement?.focus();
      textInputElement?.select();
    }, 10);
  }

  function confirmTextEdit() {
    if (editingTextId && editingTextValue.trim()) {
      const updatedAnnotations = annotations.map(a => {
        if (a.id === editingTextId) {
          return { ...a, text: editingTextValue.trim() };
        }
        return a;
      });
      onUpdate(updatedAnnotations);
    }
    cancelTextEdit();
  }

  function cancelTextEdit() {
    editingTextId = null;
    editingTextValue = '';
    isTextInputVisible = false;
    textInputPosition = null;
  }

  function handleDoubleClick(event: MouseEvent) {
    if (currentTool !== 'text' || !canvas) return;

    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const canvasX = (event.clientX - rect.left) * scaleX;
    const canvasY = (event.clientY - rect.top) * scaleY;

    const textAnnotation = findTextAnnotationAtPoint(canvasX, canvasY);
    if (textAnnotation) {
      event.preventDefault();
      startTextEdit(textAnnotation);
    }
  }

  function handleTouchStart(event: TouchEvent) {
    // Two-finger touch starts panning (using shared utility - SAME as QuickDrawEditor)
    if (event.touches.length === 2) {
      event.preventDefault();

      // Cancel any current drawing
      if (isDrawing) {
        isDrawing = false;
        currentAnnotation = null;
        brushState = null;
        endLiveBrushStroke();
      }

      interactionState = {
        ...interactionState,
        isTwoFingerTouch: true,
        isPanning: true,
        initialPinchDistance: 0,
        initialPinchZoom: viewport.zoom
      };
      return;
    }

    // Single finger - normal drawing (only if not already in two-finger mode)
    if (event.touches.length === 1 && !interactionState.isTwoFingerTouch) {
      handleMouseDown(event);
    }
  }

  function handleTouchMove(event: TouchEvent) {
    // Two-finger panning/zooming (using shared utility - SAME as QuickDrawEditor)
    if (event.touches.length === 2 && interactionState.isPanning && onViewportChange && canvas) {
      event.preventDefault();
      const touch1 = event.touches[0];
      const touch2 = event.touches[1];
      const distance = Math.hypot(touch2.clientX - touch1.clientX, touch2.clientY - touch1.clientY);
      const centerX = (touch1.clientX + touch2.clientX) / 2;
      const centerY = (touch1.clientY + touch2.clientY) / 2;

      if (interactionState.initialPinchDistance === 0) {
        interactionState = { ...interactionState, initialPinchDistance: distance, initialPinchZoom: viewport.zoom, lastPinchCenter: { x: centerX, y: centerY } };
      } else {
        const scale = distance / interactionState.initialPinchDistance;
        const newZoom = Math.max(0.1, Math.min(10, interactionState.initialPinchZoom * scale));
        const delta = Math.log(newZoom / viewport.zoom);
        const panDeltaX = centerX - interactionState.lastPinchCenter.x;
        const panDeltaY = centerY - interactionState.lastPinchCenter.y;
        // Compute zoom-at-point then add pan offset
        const canvasRect = canvas.getBoundingClientRect();
        const zoomedViewport = calculateZoomViewport(viewport, delta, canvas.width, canvas.height, centerX, centerY, canvasRect);
        onViewportChange({ zoom: zoomedViewport.zoom, offsetX: zoomedViewport.offsetX + panDeltaX, offsetY: zoomedViewport.offsetY + panDeltaY });
        interactionState = { ...interactionState, lastPinchCenter: { x: centerX, y: centerY } };
      }
      return;
    }

    // Single finger after two-finger gesture: pan instead of draw
    if (event.touches.length === 1 && interactionState.isTwoFingerTouch && interactionState.isPanning && onViewportChange && canvas && image) {
      event.preventDefault();
      const touch = event.touches[0];
      const deltaX = touch.clientX - interactionState.lastPanPosition.x;
      const deltaY = touch.clientY - interactionState.lastPanPosition.y;
      const result = calculatePanOffset(viewport, deltaX, deltaY, image.width, image.height, canvas.width, canvas.height, cropArea);
      onViewportChange(result);
      interactionState = { ...interactionState, lastPanPosition: { x: touch.clientX, y: touch.clientY } };
      return;
    }

    // Single finger drawing (only if not in two-finger mode)
    if (event.touches.length === 1 && !interactionState.isTwoFingerTouch) {
      handleMouseMove(event);
    }
  }

  function handleTouchEnd(event: TouchEvent) {
    // When all fingers are lifted (using shared utility - SAME as QuickDrawEditor)
    if (event.touches.length === 0) {
      if (interactionState.isPanning) {
        interactionState = { ...interactionState, isPanning: false, isTwoFingerTouch: false, initialPinchDistance: 0 };
      }
      handleMouseUp();
    }
    // When going from 2 fingers to 1, stay in pan mode but don't draw
    else if (event.touches.length === 1 && interactionState.isTwoFingerTouch) {
      interactionState = {
        ...interactionState,
        isPanning: true,
        lastPanPosition: { x: event.touches[0].clientX, y: event.touches[0].clientY },
        initialPinchDistance: 0
      };
    }
  }

  // Get current annotation canvas coordinates with width data for brush
  let currentAnnotationCanvas = $derived.by(() => {
    if (!currentAnnotation) return null;
    const points = currentAnnotation.points.map(p => {
      const canvasCoords = toCanvasCoords(p);
      if (!canvasCoords) return null;
      return { ...canvasCoords, width: p.width };
    }).filter(Boolean) as { x: number; y: number; width?: number }[];
    return { ...currentAnnotation, canvasPoints: points };
  });

  // Check if there are any fill or eraser strokes (requires Canvas rendering)
  // SVG is used for pen/brush/arrow/rectangle/text for sharp vector rendering
  // Canvas is required for fill (flood fill algorithm) and eraser (destination-out compositing)
  let hasFillAnnotations = $derived(annotations.some(a => a.type === 'fill'));
  let hasEraserStrokes = $derived(
    annotations.some(a => a.type === 'eraser-stroke') ||
    (currentAnnotation?.type === 'eraser-stroke')
  );

  // Always use Canvas rendering for performance (caching prevents re-rendering)
  let useCanvasRendering = true;

  // Annotation canvas reference (used when fill or eraser strokes exist)
  let annotationCanvasElement = $state<HTMLCanvasElement | null>(null);

  // Annotation cache state for high-performance rendering
  let annotationCacheState = $state<AnnotationCacheState>(createAnnotationCacheState());
  let prevAnnotationCount = $state(0);

  // Clear LOD cache when annotations are deleted (not just added)
  $effect(() => {
    if (annotations.length < prevAnnotationCount) {
      clearLodCache();
    }
    prevAnnotationCount = annotations.length;
  });

  // ANNOTATION RENDERING
  // Uses cached rendering for high performance with many annotations
  // Cache is updated only when annotations/zoom change, not during panning
  $effect(() => {
    if (!annotationCanvasElement || !canvas || !image) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.width;
    const height = canvas.height;

    // Ensure canvas is sized at physical pixel resolution for crisp rendering
    const physicalWidth = Math.round(width * dpr);
    const physicalHeight = Math.round(height * dpr);
    if (annotationCanvasElement.width !== physicalWidth || annotationCanvasElement.height !== physicalHeight) {
      annotationCanvasElement.width = physicalWidth;
      annotationCanvasElement.height = physicalHeight;
    }

    // Only render to canvas when useCanvasRendering is true
    if (!useCanvasRendering) return;

    // Update cache (only rebuilds when zoom/annotations change, not during pan)
    annotationCacheState = updateAnnotationCache(
      annotationCacheState,
      annotations,
      width,
      height,
      image,
      viewport,
      cropArea
    );

    // Render cached annotations + current stroke to canvas
    // Pan offset is applied via translation, avoiding cache rebuild
    renderAnnotationsWithCache(
      annotationCanvasElement,
      annotationCacheState,
      currentAnnotation,
      image,
      viewport,
      cropArea
    );
  });

  // Stamp canvas reference (stamps are rendered on top of annotations)
  let stampCanvasElement = $state<HTMLCanvasElement | null>(null);

  // Render stamps on top of annotations
  $effect(() => {
    if (!stampCanvasElement || !canvas || !image) return;

    const ctx = stampCanvasElement.getContext('2d');
    if (!ctx) return;

    // Ensure canvas size matches parent
    if (stampCanvasElement.width !== canvas.width || stampCanvasElement.height !== canvas.height) {
      stampCanvasElement.width = canvas.width;
      stampCanvasElement.height = canvas.height;
    }

    // Clear canvas
    ctx.clearRect(0, 0, stampCanvasElement.width, stampCanvasElement.height);

    // Render stamps if any
    if (stampAreas.length > 0) {
      applyStamps(stampCanvasElement, image, viewport, stampAreas, cropArea);
    }
  });
</script>

<svelte:window
  onmousemove={handleMouseMove}
  onmouseup={handleMouseUp}
  onkeydown={handleKeyDown}
  onkeyup={handleKeyUp}
/>

<!-- Overlay -->
<div
  bind:this={containerElement}
  class="annotation-tool-overlay"
  class:panning={interactionState.isSpaceHeld || interactionState.isTwoFingerTouch}
  class:dragging-text={isDraggingText}
  class:text-mode={currentTool === 'text'}
  class:fill-mode={currentTool === 'fill'}
  class:hovering-text={isHoveringText}
  class:hovering-resize={isHoveringResizeHandle}
  class:resizing-text={isResizingText}
  onpointerdown={handlePointerDown}
  onpointermove={handlePointerMove}
  onmousedown={handleMouseDown}
  ondblclick={handleDoubleClick}
  role="button"
  tabindex="-1"
>
  <!-- Annotation canvas (always used for high-performance rendering) -->
  {#if canvas}
    <canvas
      bind:this={annotationCanvasElement}
      class="annotation-preview-canvas"
      width={canvas.width}
      height={canvas.height}
    ></canvas>
  {/if}

  <!-- SVG rendering for sharp vector graphics (used when no fill/eraser) -->
  {#if !useCanvasRendering}
    <svg class="annotation-tool-svg">
      <!-- Shadow filter definition -->
      <defs>
        <filter id="annotation-shadow" x="-50%" y="-50%" width="200%" height="200%">
          <feDropShadow dx="2" dy="2" stdDeviation="3" flood-color="rgba(0,0,0,0.5)" />
        </filter>
      </defs>

      <!-- Render existing annotations -->
      {#each annotations as annotation (annotation.id)}
        {@const points = annotation.points.map(p => toCanvasCoords(p)).filter(Boolean) as { x: number; y: number }[]}
        {@const totalScale = viewport.scale * viewport.zoom}
        {@const shadowFilter = annotation.shadow ? 'url(#annotation-shadow)' : 'none'}

        {#if annotation.type === 'pen' && points.length > 0}
          {#if points.length === 1}
            <circle
              cx={points[0].x}
              cy={points[0].y}
              r={annotation.strokeWidth * totalScale / 2}
              fill={annotation.color}
              filter={shadowFilter}
            />
          {:else}
            <!-- Use LOD-enabled path for performance at low zoom levels -->
            <path
              d={generateSmoothPathWithLOD(points, viewport.zoom)}
              fill="none"
              stroke={annotation.color}
              stroke-width={annotation.strokeWidth * totalScale}
              stroke-linecap="round"
              stroke-linejoin="round"
              filter={shadowFilter}
            />
          {/if}
        {:else if annotation.type === 'brush' && points.length >= 1}
          {@const brushPoints = annotation.points.map(p => {
            const canvasCoords = toCanvasCoords(p);
            if (!canvasCoords) return null;
            return { ...canvasCoords, width: p.width };
          }).filter(Boolean) as { x: number; y: number; width?: number }[]}
          <!-- Use LOD-enabled brush path for performance at low zoom levels -->
          <path
            d={generateBrushPathWithLOD(brushPoints, annotation.strokeWidth, totalScale, viewport.zoom)}
            fill={annotation.color}
            stroke="none"
            filter={shadowFilter}
          />
        {:else if annotation.type === 'arrow' && points.length >= 2}
          {@const start = points[0]}
          {@const end = points[1]}
          {@const angle = Math.atan2(end.y - start.y, end.x - start.x)}
          {@const scaledStroke = annotation.strokeWidth * totalScale}
          {@const headLength = scaledStroke * 3}
          {@const headWidth = scaledStroke * 2}
          {@const lineEndX = end.x - headLength * 0.7 * Math.cos(angle)}
          {@const lineEndY = end.y - headLength * 0.7 * Math.sin(angle)}

          <g filter={shadowFilter}>
            <line
              x1={start.x}
              y1={start.y}
              x2={lineEndX}
              y2={lineEndY}
              stroke={annotation.color}
              stroke-width={scaledStroke}
              stroke-linecap="round"
            />
            <polygon
              points="{end.x},{end.y} {end.x - headLength * Math.cos(angle) + headWidth * Math.sin(angle)},{end.y - headLength * Math.sin(angle) - headWidth * Math.cos(angle)} {end.x - headLength * Math.cos(angle) - headWidth * Math.sin(angle)},{end.y - headLength * Math.sin(angle) + headWidth * Math.cos(angle)}"
              fill={annotation.color}
            />
          </g>
        {:else if annotation.type === 'rectangle' && points.length >= 2}
          {@const x = Math.min(points[0].x, points[1].x)}
          {@const y = Math.min(points[0].y, points[1].y)}
          {@const w = Math.abs(points[1].x - points[0].x)}
          {@const h = Math.abs(points[1].y - points[0].y)}
          {@const cornerRadius = annotation.strokeWidth * totalScale * 1.5}

          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            rx={cornerRadius}
            ry={cornerRadius}
            fill="none"
            stroke={annotation.color}
            stroke-width={annotation.strokeWidth * totalScale}
            filter={shadowFilter}
          />
        {:else if annotation.type === 'text' && points.length >= 1 && annotation.text && annotation.id !== editingTextId}
          {@const scaledFontSize = (annotation.fontSize ?? 48) * totalScale}
          <text
            x={points[0].x}
            y={points[0].y + scaledFontSize * 0.88}
            fill={annotation.color}
            font-size={scaledFontSize}
            font-family="sans-serif"
            font-weight="bold"
            dominant-baseline="alphabetic"
            filter={shadowFilter}
          >{annotation.text}</text>
        {/if}
      {/each}

      <!-- Render current annotation being drawn -->
      {#if currentAnnotationCanvas && currentAnnotationCanvas.canvasPoints.length > 0}
        {@const points = currentAnnotationCanvas.canvasPoints}
        {@const totalScale = viewport.scale * viewport.zoom}
        {@const currentShadowFilter = currentAnnotationCanvas.shadow ? 'url(#annotation-shadow)' : 'none'}

        {#if currentAnnotationCanvas.type === 'pen'}
          {#if points.length === 1}
            <circle
              cx={points[0].x}
              cy={points[0].y}
              r={currentAnnotationCanvas.strokeWidth * totalScale / 2}
              fill={currentAnnotationCanvas.color}
              filter={currentShadowFilter}
            />
          {:else}
            <path
              d={generateSmoothPath(points)}
              fill="none"
              stroke={currentAnnotationCanvas.color}
              stroke-width={currentAnnotationCanvas.strokeWidth * totalScale}
              stroke-linecap="round"
              stroke-linejoin="round"
              filter={currentShadowFilter}
            />
          {/if}
        {:else if currentAnnotationCanvas.type === 'brush' && points.length >= 1}
          <path
            d={generateBrushPath(points, currentAnnotationCanvas.strokeWidth, totalScale)}
            fill={currentAnnotationCanvas.color}
            stroke="none"
            filter={currentShadowFilter}
          />
        {:else if currentAnnotationCanvas.type === 'arrow' && points.length >= 2}
          {@const start = points[0]}
          {@const end = points[1]}
          {@const angle = Math.atan2(end.y - start.y, end.x - start.x)}
          {@const scaledStroke = currentAnnotationCanvas.strokeWidth * totalScale}
          {@const headLength = scaledStroke * 3}
          {@const headWidth = scaledStroke * 2}
          {@const lineEndX = end.x - headLength * 0.7 * Math.cos(angle)}
          {@const lineEndY = end.y - headLength * 0.7 * Math.sin(angle)}

          <g filter={currentShadowFilter}>
            <line
              x1={start.x}
              y1={start.y}
              x2={lineEndX}
              y2={lineEndY}
              stroke={currentAnnotationCanvas.color}
              stroke-width={scaledStroke}
              stroke-linecap="round"
            />
            <polygon
              points="{end.x},{end.y} {end.x - headLength * Math.cos(angle) + headWidth * Math.sin(angle)},{end.y - headLength * Math.sin(angle) - headWidth * Math.cos(angle)} {end.x - headLength * Math.cos(angle) - headWidth * Math.sin(angle)},{end.y - headLength * Math.sin(angle) + headWidth * Math.cos(angle)}"
              fill={currentAnnotationCanvas.color}
            />
          </g>
        {:else if currentAnnotationCanvas.type === 'rectangle' && points.length >= 2}
          {@const x = Math.min(points[0].x, points[1].x)}
          {@const y = Math.min(points[0].y, points[1].y)}
          {@const w = Math.abs(points[1].x - points[0].x)}
          {@const h = Math.abs(points[1].y - points[0].y)}
          {@const cornerRadius = currentAnnotationCanvas.strokeWidth * totalScale * 1.5}

          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            rx={cornerRadius}
            ry={cornerRadius}
            fill="none"
            stroke={currentAnnotationCanvas.color}
            stroke-width={currentAnnotationCanvas.strokeWidth * totalScale}
            filter={currentShadowFilter}
          />
        {/if}
      {/if}

      <!-- Selection box and resize handle for selected text -->
      {#if selectedTextBounds}
        {@const padding = 4}
        {@const handleSize = 10}
        <rect
          x={selectedTextBounds.x - padding}
          y={selectedTextBounds.y - padding}
          width={selectedTextBounds.width + padding * 2}
          height={selectedTextBounds.height + padding * 2}
          fill="none"
          stroke="var(--primary-color, #63b97b)"
          stroke-width="2"
          stroke-dasharray="4 2"
        />
        <rect
          x={selectedTextBounds.x + selectedTextBounds.width - handleSize / 2 + padding}
          y={selectedTextBounds.y + selectedTextBounds.height - handleSize / 2 + padding}
          width={handleSize}
          height={handleSize}
          fill="var(--primary-color, #63b97b)"
          stroke="var(--tk-handle-fill)"
          stroke-width="1"
          rx="2"
          class="resize-handle"
        />
      {/if}
    </svg>
  {:else if selectedTextBounds}
    <!-- Selection box overlay when using Canvas rendering -->
    {@const padding = 4}
    {@const handleSize = 10}
    <svg class="annotation-selection-svg">
      <rect
        x={selectedTextBounds.x - padding}
        y={selectedTextBounds.y - padding}
        width={selectedTextBounds.width + padding * 2}
        height={selectedTextBounds.height + padding * 2}
        fill="none"
        stroke="var(--primary-color, #63b97b)"
        stroke-width="2"
        stroke-dasharray="4 2"
      />
      <rect
        x={selectedTextBounds.x + selectedTextBounds.width - handleSize / 2 + padding}
        y={selectedTextBounds.y + selectedTextBounds.height - handleSize / 2 + padding}
        width={handleSize}
        height={handleSize}
        fill="var(--primary-color, #63b97b)"
        stroke="var(--tk-handle-fill)"
        stroke-width="1"
        rx="2"
        class="resize-handle"
      />
    </svg>
  {/if}

  <!-- Stamp canvas (rendered on top of annotations) -->
  {#if canvas && stampAreas.length > 0}
    <canvas
      bind:this={stampCanvasElement}
      class="stamp-preview-canvas"
      width={canvas.width}
      height={canvas.height}
    ></canvas>
  {/if}

  <!-- Text input overlay -->
  {#if isTextInputVisible && textInputPosition}
    {@const editingAnnotation = editingTextId ? annotations.find(a => a.id === editingTextId) : null}
    {@const inputColor = editingAnnotation?.color ?? currentColor}
    {@const inputFontSize = (editingAnnotation?.fontSize ?? fontSize) * viewport.scale * viewport.zoom}
    <div
      class="text-input-container"
      style="left: {textInputPosition.x}px; top: {textInputPosition.y}px;"
    >
      {#if editingTextId}
        <input
          bind:this={textInputElement}
          type="text"
          class="text-input"
          bind:value={editingTextValue}
          onkeydown={handleTextInputKeydown}
          onblur={confirmTextEdit}
          placeholder={$_('annotate.textPlaceholder')}
          style="color: {inputColor}; font-size: {inputFontSize}px;"
        />
      {:else}
        <input
          bind:this={textInputElement}
          type="text"
          class="text-input"
          bind:value={textInput}
          onkeydown={handleTextInputKeydown}
          onblur={confirmTextInput}
          placeholder={$_('annotate.textPlaceholder')}
          style="color: {inputColor}; font-size: {inputFontSize}px;"
        />
      {/if}
    </div>
  {/if}
</div>

<!-- Floating tool rail (right side) -->
<FloatingRail side="right">
  {#snippet top()}
    <RailButton label={$_('editor.close')} variant="default" haptics="light" onclick={onClose}>
      <X size={20} strokeWidth={2.2} />
    </RailButton>
  {/snippet}

  {#snippet children()}
    <RailButton label={$_('annotate.pen')} pressed={currentTool === 'pen'} onclick={() => selectTool('pen')}>
      <Pencil size={20} strokeWidth={1.8} />
    </RailButton>
    <RailButton label={$_('annotate.brush')} pressed={currentTool === 'brush'} onclick={() => selectTool('brush')}>
      <Brush size={20} strokeWidth={1.8} />
    </RailButton>
    <RailButton label={$_('annotate.fill')} pressed={currentTool === 'fill'} onclick={() => selectTool('fill')}>
      <PaintBucket size={20} strokeWidth={1.8} />
    </RailButton>
    <RailButton label={$_('annotate.eraser')} pressed={currentTool === 'eraser'} onclick={() => selectTool('eraser')}>
      <Eraser size={20} strokeWidth={1.8} />
    </RailButton>
    <RailButton label={$_('annotate.arrow')} pressed={currentTool === 'arrow'} onclick={() => selectTool('arrow')}>
      <ArrowRight size={20} strokeWidth={1.8} />
    </RailButton>
    <RailButton label={$_('annotate.rectangle')} pressed={currentTool === 'rectangle'} onclick={() => selectTool('rectangle')}>
      <Square size={20} strokeWidth={1.8} />
    </RailButton>
    <RailButton label={$_('annotate.text')} pressed={currentTool === 'text'} onclick={() => selectTool('text')}>
      <Type size={20} strokeWidth={1.8} />
    </RailButton>

    <span class="rail-divider" aria-hidden="true"></span>

    <button
      bind:this={colorAnchor}
      type="button"
      class="rail-color-trigger"
      class:open={colorPopoverOpen}
      aria-label={$_('annotate.color')}
      aria-pressed={colorPopoverOpen}
      title={$_('annotate.color')}
      onclick={toggleColorPopover}
    >
      <span
        class="color-swatch"
        style="background-color: {currentColor}; border-color: var(--tk-border-default)"
      ></span>
    </button>

    {#if currentTool !== 'text'}
      <button
        bind:this={widthAnchor}
        type="button"
        class="rail-width-trigger"
        class:open={widthPopoverOpen}
        aria-label={$_('annotate.strokeWidth')}
        aria-pressed={widthPopoverOpen}
        title={$_('annotate.strokeWidth')}
        onclick={toggleWidthPopover}
      >
        <span
          class="width-dot"
          style="width: {Math.min(Math.max(strokeWidth / 4, 4), 22)}px; height: {Math.min(Math.max(strokeWidth / 4, 4), 22)}px;"
        ></span>
      </button>
    {:else}
      <button
        bind:this={widthAnchor}
        type="button"
        class="rail-width-trigger"
        class:open={widthPopoverOpen}
        aria-label={$_('annotate.fontSize')}
        aria-pressed={widthPopoverOpen}
        title={$_('annotate.fontSize')}
        onclick={toggleWidthPopover}
      >
        <span class="font-label">T</span>
      </button>
    {/if}

    <RailButton
      label={$_('annotate.shadow')}
      pressed={shadowEnabled}
      onclick={toggleShadow}
      haptics={false}
    >
      <Sparkles size={18} strokeWidth={1.8} />
    </RailButton>

    {#if currentTool === 'fill'}
      <RailButton
        label={$_('annotate.ignoreBackground')}
        pressed={ignoreBackground}
        onclick={toggleIgnoreBg}
        haptics={false}
      >
        <ImageOff size={18} strokeWidth={1.8} />
      </RailButton>
    {/if}

    {#if currentTool === 'eraser'}
      <span class="rail-divider" aria-hidden="true"></span>
      <RailButton
        label={$_('annotate.eraserModeLayer')}
        pressed={eraserMode === 'layer'}
        onclick={() => setEraserMode('layer')}
      >
        <Layers size={18} strokeWidth={1.8} />
      </RailButton>
      <RailButton
        label={$_('annotate.eraserModePaint')}
        pressed={eraserMode === 'paint'}
        onclick={() => setEraserMode('paint')}
      >
        <EyeOff size={18} strokeWidth={1.8} />
      </RailButton>
    {/if}
  {/snippet}

  {#snippet bottom()}
    <RailButton
      label={$_('annotate.clearAll')}
      variant="danger"
      disabled={annotations.length === 0}
      haptics="warning"
      onclick={handleClearAll}
    >
      <Trash2 size={18} strokeWidth={1.8} />
    </RailButton>
  {/snippet}
</FloatingRail>

<!-- Color popover -->
<Popover open={colorPopoverOpen} onClose={() => (colorPopoverOpen = false)} side="left" anchor={colorAnchor}>
  {#snippet children()}
    <div class="popover-title">{$_('annotate.color')}</div>
    <div class="color-grid">
      {#each colorPresets as color}
        <button
          class="color-btn-pop"
          class:active={currentColor === color}
          style="background-color: {color};"
          onclick={() => selectColor(color)}
          title={color}
          aria-label={`Color ${color}`}
          aria-pressed={currentColor === color}
        ></button>
      {/each}
    </div>
    <label class="custom-color">
      <span>Custom</span>
      <input
        type="color"
        class="color-picker"
        value={currentColor}
        oninput={(e) => (currentColor = e.currentTarget.value)}
      />
    </label>
  {/snippet}
</Popover>

<!-- Width / font popover -->
<Popover open={widthPopoverOpen} onClose={() => (widthPopoverOpen = false)} side="left" anchor={widthAnchor}>
  {#snippet children()}
    {#if currentTool === 'text'}
      <Slider
        label={$_('annotate.fontSize')}
        value={fontSize}
        min={12}
        max={200}
        suffix="px"
        onInput={(v) => (fontSize = v)}
      />
    {:else}
      <Slider
        label={$_('annotate.strokeWidth')}
        value={strokeWidth}
        min={5}
        max={100}
        suffix="px"
        onInput={(v) => (strokeWidth = v)}
      />
    {/if}
    {#if supportsOpacity}
      <Slider
        label={$_('annotate.opacity')}
        value={opacity}
        min={5}
        max={100}
        step={5}
        suffix="%"
        onInput={(v) => (opacity = v)}
      />
    {/if}
  {/snippet}
</Popover>

<style lang="postcss">
  /* ─── Rail-specific elements (color/width triggers, popover content) ─── */
  :global(.rail-divider) {
    width: 24px;
    height: 1px;
    background: var(--tk-border-default);
    margin: 2px auto;
    flex-shrink: 0;
  }

  @media (max-width: 767px) {
    :global(.rail-divider) {
      width: 1px;
      height: 24px;
      margin: auto 2px;
    }
  }

  :global(.rail-color-trigger),
  :global(.rail-width-trigger) {
    appearance: none;
    width: var(--tk-touch-min);
    height: var(--tk-touch-min);
    border: none;
    border-radius: var(--tk-radius-lg);
    background: transparent;
    cursor: pointer;
    display: grid;
    place-items: center;
    flex-shrink: 0;
    transition:
      background var(--tk-dur-quick) var(--tk-ease-out),
      transform var(--tk-dur-quick) var(--tk-ease-spring);
    -webkit-tap-highlight-color: transparent;
  }

  @media (max-width: 767px) {
    :global(.rail-color-trigger),
    :global(.rail-width-trigger) {
      width: 40px;
      height: 40px;
      border-radius: var(--tk-radius-md);
    }
  }

  :global(.rail-color-trigger:hover),
  :global(.rail-width-trigger:hover) {
    background: var(--tk-surface-hover);
  }
  :global(.rail-color-trigger:active),
  :global(.rail-width-trigger:active) {
    transform: scale(0.92);
  }
  :global(.rail-color-trigger.open),
  :global(.rail-width-trigger.open) {
    background: var(--tk-accent-soft);
    box-shadow: 0 0 0 1px var(--tk-accent) inset;
  }

  :global(.color-swatch) {
    display: inline-block;
    width: 26px;
    height: 26px;
    border-radius: var(--tk-radius-full);
    border: 2px solid;
    box-shadow: var(--tk-shadow-sm), inset 0 0 0 1px var(--tk-border-default);
  }

  :global(.width-dot) {
    display: inline-block;
    background: currentColor;
    border-radius: var(--tk-radius-full);
    color: var(--tk-text-primary);
    transition: width var(--tk-dur-quick) var(--tk-ease-out),
      height var(--tk-dur-quick) var(--tk-ease-out);
  }

  :global(.font-label) {
    font-family: var(--tk-font-sans);
    font-weight: var(--tk-weight-bold);
    font-size: 18px;
    color: var(--tk-text-primary);
    line-height: 1;
  }

  :global(.popover-title) {
    font-size: var(--tk-text-2xs);
    text-transform: uppercase;
    letter-spacing: var(--tk-tracking-wide);
    color: var(--tk-text-tertiary);
    font-weight: var(--tk-weight-semibold);
    margin-bottom: var(--tk-space-2);
  }

  :global(.color-grid) {
    display: grid;
    grid-template-columns: repeat(6, 1fr);
    gap: var(--tk-space-2);
    margin-bottom: var(--tk-space-3);
  }

  :global(.color-btn-pop) {
    appearance: none;
    width: 32px;
    height: 32px;
    border-radius: var(--tk-radius-full);
    border: 2px solid transparent;
    cursor: pointer;
    box-shadow: var(--tk-shadow-sm),
      inset 0 0 0 1px var(--tk-border-strong);
    transition:
      transform var(--tk-dur-quick) var(--tk-ease-spring),
      box-shadow var(--tk-dur-quick) var(--tk-ease-out);
    -webkit-tap-highlight-color: transparent;
  }
  :global(.color-btn-pop:hover) {
    transform: scale(1.08);
  }
  :global(.color-btn-pop:active) {
    transform: scale(0.92);
  }
  :global(.color-btn-pop.active) {
    box-shadow: 0 0 0 2px var(--tk-bg-elevated),
      0 0 0 4px var(--tk-accent);
    transform: scale(1.06);
  }

  :global(.custom-color) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tk-space-3);
    padding: var(--tk-space-2) var(--tk-space-3);
    background: var(--tk-surface-1);
    border-radius: var(--tk-radius-md);
  }
  :global(.custom-color span) {
    font-size: var(--tk-text-xs);
    text-transform: uppercase;
    letter-spacing: var(--tk-tracking-wide);
    color: var(--tk-text-tertiary);
    font-weight: var(--tk-weight-semibold);
  }
  :global(.custom-color .color-picker) {
    width: 36px;
    height: 36px;
    border: none;
    border-radius: var(--tk-radius-md);
    padding: 0;
    cursor: pointer;
    background: transparent;
  }
  :global(.custom-color .color-picker::-webkit-color-swatch-wrapper) {
    padding: 0;
  }
  :global(.custom-color .color-picker::-webkit-color-swatch) {
    border-radius: var(--tk-radius-md);
    border: 1.5px solid var(--tk-border-strong);
  }

  .annotation-tool-overlay {
    position: absolute;
    inset: 0;
    cursor: crosshair;
    user-select: none;
    -webkit-user-select: none;
    touch-action: none;

    &.panning {
      cursor: grab;
    }
    &.panning:active {
      cursor: grabbing;
    }
    &.fill-mode {
      cursor: cell;
    }
    &.text-mode {
      cursor: text;
    }
    &.hovering-text,
    &.dragging-text {
      cursor: move;
    }
    &.hovering-resize,
    &.resizing-text {
      cursor: nwse-resize;
    }
  }

  .annotation-preview-canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    z-index: 2;

    &.visible {
      display: block;
    }
  }

  .annotation-tool-svg {
    position: relative;
    width: 100%;
    height: 100%;
    pointer-events: none;
    z-index: 2;
  }

  .annotation-selection-svg {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 4;
  }

  .stamp-preview-canvas {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 3;
  }

  /* ─── Tool / control rows inside the Sheet ─── */
  .tool-group,
  .control-group {
    display: flex;
    flex-direction: column;
    gap: var(--tk-space-2);
    margin-bottom: var(--tk-space-3);
  }
  .tool-group:last-child,
  .control-group:last-child {
    margin-bottom: 0;
  }

  .group-label {
    font-size: var(--tk-text-xs);
    text-transform: uppercase;
    letter-spacing: var(--tk-tracking-wide);
    color: var(--tk-text-tertiary);
    font-weight: var(--tk-weight-semibold);
  }

  .tool-buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tk-space-1);
    padding: var(--tk-space-1);
    background: var(--tk-surface-1);
    border-radius: var(--tk-radius-lg);
  }

  .tool-btn {
    display: grid;
    place-items: center;
    width: var(--tk-touch-min);
    height: var(--tk-touch-min);
    background: transparent;
    border: none;
    border-radius: var(--tk-radius-md);
    color: var(--tk-text-secondary);
    cursor: pointer;
    transition:
      background var(--tk-dur-quick) var(--tk-ease-out),
      color var(--tk-dur-quick) var(--tk-ease-out),
      transform var(--tk-dur-quick) var(--tk-ease-spring);
    -webkit-tap-highlight-color: transparent;
  }

  .tool-btn:hover {
    background: var(--tk-surface-hover);
    color: var(--tk-text-primary);
  }
  .tool-btn:active {
    transform: scale(0.92);
  }

  .tool-btn.active {
    background: var(--tk-bg-elevated);
    color: var(--tk-accent);
    box-shadow: var(--tk-shadow-xs);
  }

  .eraser-mode-buttons {
    display: flex;
    gap: var(--tk-space-1);
    padding: var(--tk-space-1);
    background: var(--tk-surface-1);
    border-radius: var(--tk-radius-lg);
  }

  .mode-btn {
    flex: 1;
    appearance: none;
    background: transparent;
    border: none;
    padding: 0 var(--tk-space-3);
    height: 34px;
    border-radius: var(--tk-radius-md);
    color: var(--tk-text-tertiary);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--tk-text-xs);
    font-weight: var(--tk-weight-semibold);
    text-transform: uppercase;
    letter-spacing: var(--tk-tracking-wide);
    transition: background var(--tk-dur-quick) var(--tk-ease-out),
      color var(--tk-dur-quick) var(--tk-ease-out);
    -webkit-tap-highlight-color: transparent;
  }
  .mode-btn:hover {
    color: var(--tk-text-secondary);
  }
  .mode-btn.active {
    background: var(--tk-bg-elevated);
    color: var(--tk-text-primary);
    box-shadow: var(--tk-shadow-xs);
  }

  /* ─── Color palette ─── */
  .color-presets {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tk-space-2);
    align-items: center;
  }

  .color-btn {
    width: 32px;
    height: 32px;
    border-radius: var(--tk-radius-full);
    border: 2px solid transparent;
    cursor: pointer;
    transition:
      transform var(--tk-dur-quick) var(--tk-ease-spring),
      box-shadow var(--tk-dur-quick) var(--tk-ease-out);
    -webkit-tap-highlight-color: transparent;
    position: relative;
    box-shadow: var(--tk-shadow-sm),
      inset 0 0 0 1px var(--tk-border-strong);
  }

  .color-btn:hover {
    transform: scale(1.08);
  }
  .color-btn:active {
    transform: scale(0.92);
  }

  .color-btn.active {
    box-shadow: 0 0 0 2px var(--tk-bg-elevated),
      0 0 0 4px var(--tk-accent);
    transform: scale(1.06);
  }

  .color-picker {
    width: 32px;
    height: 32px;
    border: none;
    border-radius: var(--tk-radius-full);
    padding: 0;
    cursor: pointer;
    background: transparent;
  }
  .color-picker::-webkit-color-swatch-wrapper { padding: 0; }
  .color-picker::-webkit-color-swatch {
    border-radius: var(--tk-radius-full);
    border: 1.5px solid var(--tk-border-strong);
  }

  /* ─── Sliders for stroke width / font size ─── */
  .control-group label {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: var(--tk-text-xs);
    text-transform: uppercase;
    letter-spacing: var(--tk-tracking-wide);
    color: var(--tk-text-tertiary);
    font-weight: var(--tk-weight-semibold);
  }

  .control-group .value {
    font-weight: var(--tk-weight-semibold);
    color: var(--tk-accent);
    font-variant-numeric: tabular-nums;
    text-transform: none;
    letter-spacing: 0;
  }

  .control-group input[type='range'] {
    width: 100%;
    height: var(--tk-touch-min);
    background: transparent;
    appearance: none;
    -webkit-appearance: none;
    cursor: pointer;
    margin: 0;
    touch-action: pan-y;
    --tk-track: var(--tk-surface-2);
  }

  .control-group input[type='range']::-webkit-slider-runnable-track {
    height: 6px;
    background: var(--tk-surface-2);
    border-radius: var(--tk-radius-full);
  }
  .control-group input[type='range']::-moz-range-track {
    height: 6px;
    background: var(--tk-surface-2);
    border-radius: var(--tk-radius-full);
  }

  .control-group input[type='range']::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 22px;
    height: 22px;
    margin-top: -8px;
    background: var(--tk-slider-thumb);
    border: 3px solid var(--tk-accent);
    border-radius: var(--tk-radius-full);
    cursor: grab;
    box-shadow: var(--tk-shadow-md);
    transition: transform var(--tk-dur-quick) var(--tk-ease-spring);
  }
  .control-group input[type='range']::-webkit-slider-thumb:hover {
    transform: scale(1.08);
  }
  .control-group input[type='range']::-webkit-slider-thumb:active {
    transform: scale(1.18);
    cursor: grabbing;
  }
  .control-group input[type='range']::-moz-range-thumb {
    width: 22px;
    height: 22px;
    background: var(--tk-slider-thumb);
    border: 3px solid var(--tk-accent);
    border-radius: var(--tk-radius-full);
    cursor: grab;
    box-shadow: var(--tk-shadow-md);
  }

  /* ─── Buttons inside the panel ─── */
  .btn {
    appearance: none;
    border: none;
    cursor: pointer;
    font-family: inherit;
    font-size: var(--tk-text-sm);
    font-weight: var(--tk-weight-semibold);
    padding: 0 var(--tk-space-4);
    height: var(--tk-touch-min);
    border-radius: var(--tk-radius-full);
    transition:
      background var(--tk-dur-quick) var(--tk-ease-out),
      color var(--tk-dur-quick) var(--tk-ease-out),
      transform var(--tk-dur-quick) var(--tk-ease-spring);
    -webkit-tap-highlight-color: transparent;
  }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn-danger {
    background: var(--tk-danger-soft);
    color: var(--tk-danger);
  }
  .btn-danger:hover:not(:disabled) {
    background: var(--tk-danger);
    color: var(--tk-text-on-accent);
  }
  .btn-danger:active:not(:disabled) {
    transform: scale(0.96);
  }

  /* ─── Toggle (shadow / ignore background) ─── */
  .toggle-label {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: var(--tk-space-3);
    font-size: var(--tk-text-sm);
    color: var(--tk-text-secondary);
    font-weight: var(--tk-weight-medium);
  }

  .toggle-btn {
    background: transparent;
    border: none;
    padding: 0;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
    flex-shrink: 0;
  }

  .toggle-track {
    display: block;
    width: 46px;
    height: 28px;
    background: var(--tk-surface-3);
    border-radius: var(--tk-radius-full);
    position: relative;
    transition: background var(--tk-dur-quick) var(--tk-ease-out);
  }

  .toggle-btn.active .toggle-track {
    background: var(--tk-accent);
  }

  .toggle-thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 24px;
    height: 24px;
    background: var(--tk-slider-thumb);
    border-radius: var(--tk-radius-full);
    box-shadow: var(--tk-shadow-sm);
    transition: transform var(--tk-dur-medium) var(--tk-ease-spring);
  }

  .toggle-btn.active .toggle-thumb {
    transform: translateX(18px);
  }

  /* ─── Inline text input (text annotation) ─── */
  .text-input-container {
    position: absolute;
    z-index: 10;
    transform: translateY(-50%);
  }

  .text-input {
    background: var(--tk-bg-glass-strong);
    backdrop-filter: var(--tk-blur-sm);
    -webkit-backdrop-filter: var(--tk-blur-sm);
    border: 2px solid var(--tk-accent);
    border-radius: var(--tk-radius-md);
    padding: var(--tk-space-1) var(--tk-space-2);
    min-width: 120px;
    max-width: 400px;
    font-weight: var(--tk-weight-bold);
    outline: none;
    color: var(--tk-text-primary);

    &::placeholder {
      color: var(--tk-text-tertiary);
      font-weight: var(--tk-weight-regular);
    }
  }
</style>
