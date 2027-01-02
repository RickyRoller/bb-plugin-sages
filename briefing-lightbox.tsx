import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";

export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 8;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
const ZOOM_BUTTON_FACTOR = 1.5;
const WHEEL_SENSITIVITY = 0.008;
const WHEEL_MIN_FACTOR = 0.8;
const WHEEL_MAX_FACTOR = 1.25;
const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_MAX_DIST_PX = 36;

export interface Point {
  x: number;
  y: number;
}

export interface ZoomView {
  scale: number;
  offset: Point;
}

export const INITIAL_ZOOM_VIEW: ZoomView = {
  scale: LIGHTBOX_MIN_SCALE,
  offset: { x: 0, y: 0 },
};

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return LIGHTBOX_MIN_SCALE;
  return Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, scale));
}

export function zoomAroundPoint(
  view: ZoomView,
  nextScale: number,
  focalPoint: Point,
): ZoomView {
  const clamped = clampScale(nextScale);
  if (clamped === LIGHTBOX_MIN_SCALE) return INITIAL_ZOOM_VIEW;
  if (clamped === view.scale) return view;
  const ratio = clamped / view.scale;
  return {
    scale: clamped,
    offset: {
      x: focalPoint.x - ratio * (focalPoint.x - view.offset.x),
      y: focalPoint.y - ratio * (focalPoint.y - view.offset.y),
    },
  };
}

export function constrainView(
  view: ZoomView,
  contentSize: { width: number; height: number },
  viewportSize: { width: number; height: number },
): ZoomView {
  const scale = clampScale(view.scale);
  if (scale <= LIGHTBOX_MIN_SCALE) return INITIAL_ZOOM_VIEW;
  const maxX = Math.max(0, (contentSize.width * scale - viewportSize.width) / 2);
  const maxY = Math.max(0, (contentSize.height * scale - viewportSize.height) / 2);
  const x = maxX === 0 ? 0 : Math.min(maxX, Math.max(-maxX, view.offset.x));
  const y = maxY === 0 ? 0 : Math.min(maxY, Math.max(-maxY, view.offset.y));
  if (scale === view.scale && x === view.offset.x && y === view.offset.y) {
    return view;
  }
  return { scale, offset: { x, y } };
}

function pointRelativeToCenter(
  clientX: number,
  clientY: number,
  container: HTMLElement,
): Point {
  const rect = container.getBoundingClientRect();
  return {
    x: clientX - rect.left - rect.width / 2,
    y: clientY - rect.top - rect.height / 2,
  };
}

function touchPairInfo(
  touches: TouchList,
  container: HTMLElement,
): { center: Point; distance: number } | null {
  const first = touches.item(0);
  const second = touches.item(1);
  if (first === null || second === null) return null;
  const p1 = pointRelativeToCenter(first.clientX, first.clientY, container);
  const p2 = pointRelativeToCenter(second.clientX, second.clientY, container);
  return {
    center: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
    distance: Math.hypot(p1.x - p2.x, p1.y - p2.y),
  };
}

function wheelZoomFactor(event: WheelEvent): number {
  const raw =
    event.deltaY !== 0
      ? event.deltaY
      : event.deltaX !== 0
        ? event.deltaX
        : event.deltaZ;
  if (raw === 0) return 1;
  const pixels =
    event.deltaMode === 1
      ? raw * 16
      : event.deltaMode === 2
        ? raw * 800
        : raw;
  return Math.min(
    WHEEL_MAX_FACTOR,
    Math.max(WHEEL_MIN_FACTOR, Math.exp(-pixels * WHEEL_SENSITIVITY)),
  );
}

interface SafariGestureEvent extends Event {
  clientX: number;
  clientY: number;
  scale: number;
}

function asSafariGesture(event: Event): SafariGestureEvent | null {
  const candidate = event as Partial<SafariGestureEvent>;
  if (
    typeof candidate.clientX !== "number" ||
    typeof candidate.clientY !== "number" ||
    typeof candidate.scale !== "number" ||
    candidate.scale <= 0
  ) {
    return null;
  }
  return candidate as SafariGestureEvent;
}

export interface BriefingLightboxProps {
  isOpen: boolean;
  src: string | null;
  alt: string;
  title: string;
  mediaType?: "image" | "video";
  hasMultiple?: boolean;
  previousDisabled?: boolean;
  nextDisabled?: boolean;
  navigationStatus?: string;
  onClose: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
}

const CONTROL_BUTTON_CLASS = [
  "inline-flex size-10 items-center justify-center rounded-full",
  "text-white/90 transition-colors hover:bg-white/15 hover:text-white",
  "disabled:pointer-events-none disabled:opacity-40",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60",
].join(" ");

const NAV_BUTTON_CLASS = [
  "absolute top-1/2 z-10 inline-flex size-11 -translate-y-1/2 items-center justify-center",
  "rounded-full bg-black/50 text-white backdrop-blur-xs transition-colors",
  "hover:bg-black/70 disabled:pointer-events-none disabled:opacity-40",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60",
].join(" ");

export function BriefingLightbox({
  isOpen,
  src,
  alt,
  title,
  mediaType = "image",
  hasMultiple = false,
  previousDisabled = false,
  nextDisabled = false,
  navigationStatus,
  onClose,
  onPrevious,
  onNext,
}: BriefingLightboxProps) {
  const titleId = useId();
  const portalScopeProps = usePortalScopeProps();
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [view, setView] = useState<ZoomView>(INITIAL_ZOOM_VIEW);
  const viewRef = useRef<ZoomView>(view);
  viewRef.current = view;

  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startOffset: Point;
  } | null>(null);
  const pinchRef = useRef<{
    startCenter: Point;
    startDistance: number;
    startView: ZoomView;
  } | null>(null);
  const gestureRef = useRef<{
    startScale: number;
    startView: ZoomView;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastClickZoomInAtRef = useRef<number>(0);

  const isImage = mediaType === "image" && src !== null;
  const isZoomed = view.scale > LIGHTBOX_MIN_SCALE + 0.001;
  const canNavigate =
    hasMultiple && onPrevious !== undefined && onNext !== undefined;

  const applyView = useCallback(
    (updater: (current: ZoomView) => ZoomView) => {
      setView((current) => {
        const next = updater(current);
        const img = imgRef.current;
        if (img === null || viewport === null) {
          return next.scale <= LIGHTBOX_MIN_SCALE ? INITIAL_ZOOM_VIEW : next;
        }
        const width = img.offsetWidth;
        const height = img.offsetHeight;
        const vw = viewport.clientWidth;
        const vh = viewport.clientHeight;
        if (width <= 0 || height <= 0 || vw <= 0 || vh <= 0) {
          return next.scale <= LIGHTBOX_MIN_SCALE ? INITIAL_ZOOM_VIEW : next;
        }
        return constrainView(next, { width, height }, { width: vw, height: vh });
      });
    },
    [viewport],
  );

  const resetZoom = useCallback(() => {
    setView(INITIAL_ZOOM_VIEW);
    setDragging(false);
    dragRef.current = null;
    pinchRef.current = null;
    gestureRef.current = null;
    lastClickZoomInAtRef.current = 0;
  }, []);

  const zoomIn = useCallback(() => {
    applyView((current) =>
      zoomAroundPoint(current, current.scale * ZOOM_BUTTON_FACTOR, {
        x: 0,
        y: 0,
      }),
    );
  }, [applyView]);

  const zoomOut = useCallback(() => {
    applyView((current) => {
      const next = current.scale / ZOOM_BUTTON_FACTOR;
      if (next <= 1.08) return INITIAL_ZOOM_VIEW;
      return zoomAroundPoint(current, next, { x: 0, y: 0 });
    });
  }, [applyView]);

  const toggleDoubleZoom = useCallback(
    (clientX: number, clientY: number) => {
      applyView((current) => {
        if (current.scale > LIGHTBOX_MIN_SCALE + 0.01) {
          return INITIAL_ZOOM_VIEW;
        }
        const focal =
          viewport !== null
            ? pointRelativeToCenter(clientX, clientY, viewport)
            : { x: 0, y: 0 };
        return zoomAroundPoint(current, LIGHTBOX_DOUBLE_TAP_SCALE, focal);
      });
    },
    [applyView, viewport],
  );

  // Reset zoom/pan whenever the image changes or the lightbox closes.
  useEffect(() => {
    resetZoom();
  }, [isOpen, src, mediaType, resetZoom]);

  // Lock background page scrolling while open.
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  // Keyboard shortcuts: Escape, arrows, +, -, 0.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.metaKey) return;
      if (
        event.target instanceof HTMLVideoElement &&
        event.key !== "Escape"
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (canNavigate && !event.ctrlKey) {
        if (event.key === "ArrowLeft" && !previousDisabled) {
          event.preventDefault();
          onPrevious();
          return;
        }
        if (event.key === "ArrowRight" && !nextDisabled) {
          event.preventDefault();
          onNext();
          return;
        }
      }
      if (isImage) {
        if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          zoomIn();
          return;
        }
        if (event.key === "-" || event.key === "_") {
          event.preventDefault();
          zoomOut();
          return;
        }
        if (event.key === "0") {
          event.preventDefault();
          resetZoom();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isOpen,
    isImage,
    canNavigate,
    previousDisabled,
    nextDisabled,
    onClose,
    onPrevious,
    onNext,
    zoomIn,
    zoomOut,
    resetZoom,
  ]);

  // Wheel zoom, trackpad/Safari gesture zoom, and 2-finger touch pinch + double-tap.
  useEffect(() => {
    if (!isOpen || !isImage || viewport === null) return;

    const onWheel = (event: WheelEvent) => {
      const factor = wheelZoomFactor(event);
      if (factor === 1) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      const focal = pointRelativeToCenter(
        event.clientX,
        event.clientY,
        viewport,
      );
      applyView((current) =>
        zoomAroundPoint(current, current.scale * factor, focal),
      );
    };

    const onGestureStart = (event: Event) => {
      // Avoid fighting active 2-finger touch pinch on iOS Safari.
      if (pinchRef.current !== null) return;
      const g = asSafariGesture(event);
      if (g === null) return;
      if (event.cancelable) event.preventDefault();
      gestureRef.current = { startScale: g.scale, startView: viewRef.current };
      dragRef.current = null;
      setDragging(false);
    };

    const onGestureChange = (event: Event) => {
      if (pinchRef.current !== null) return;
      const state = gestureRef.current;
      const g = asSafariGesture(event);
      if (state === null || g === null) return;
      if (event.cancelable) event.preventDefault();
      const focal = pointRelativeToCenter(g.clientX, g.clientY, viewport);
      applyView(() =>
        zoomAroundPoint(
          state.startView,
          state.startView.scale * (g.scale / state.startScale),
          focal,
        ),
      );
    };

    const onGestureEnd = () => {
      gestureRef.current = null;
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length >= 2) {
        if (event.cancelable) event.preventDefault();
        const pair = touchPairInfo(event.touches, viewport);
        if (pair !== null && pair.distance > 0) {
          pinchRef.current = {
            startCenter: pair.center,
            startDistance: pair.distance,
            startView: viewRef.current,
          };
          gestureRef.current = null;
          dragRef.current = null;
          setDragging(false);
          lastTapRef.current = null;
        }
        return;
      }

      if (
        event.touches.length === 1 &&
        event.target instanceof HTMLImageElement &&
        viewRef.current.scale > LIGHTBOX_MIN_SCALE + 0.01
      ) {
        const touch = event.touches.item(0);
        if (touch !== null) {
          const now = Date.now();
          const prev = lastTapRef.current;
          if (
            prev !== null &&
            now - prev.time <= DOUBLE_TAP_WINDOW_MS &&
            Math.hypot(touch.clientX - prev.x, touch.clientY - prev.y) <=
              DOUBLE_TAP_MAX_DIST_PX
          ) {
            if (event.cancelable) event.preventDefault();
            lastTapRef.current = null;
            resetZoom();
          } else {
            lastTapRef.current = {
              time: now,
              x: touch.clientX,
              y: touch.clientY,
            };
          }
        }
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      const pinch = pinchRef.current;
      if (pinch === null || event.touches.length < 2) return;
      if (event.cancelable) event.preventDefault();
      const pair = touchPairInfo(event.touches, viewport);
      if (pair === null || pinch.startDistance <= 0) return;
      applyView(() => {
        const zoomed = zoomAroundPoint(
          pinch.startView,
          pinch.startView.scale * (pair.distance / pinch.startDistance),
          pinch.startCenter,
        );
        return {
          scale: zoomed.scale,
          offset: {
            x: zoomed.offset.x + pair.center.x - pinch.startCenter.x,
            y: zoomed.offset.y + pair.center.y - pinch.startCenter.y,
          },
        };
      });
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinchRef.current = null;
      }
    };

    window.addEventListener("wheel", onWheel, {
      capture: true,
      passive: false,
    });
    window.addEventListener("gesturestart", onGestureStart, {
      capture: true,
      passive: false,
    });
    window.addEventListener("gesturechange", onGestureChange, {
      capture: true,
      passive: false,
    });
    window.addEventListener("gestureend", onGestureEnd, { capture: true });
    viewport.addEventListener("touchstart", onTouchStart, { passive: false });
    viewport.addEventListener("touchmove", onTouchMove, { passive: false });
    viewport.addEventListener("touchend", onTouchEnd);
    viewport.addEventListener("touchcancel", onTouchEnd);

    return () => {
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("gesturestart", onGestureStart, {
        capture: true,
      });
      window.removeEventListener("gesturechange", onGestureChange, {
        capture: true,
      });
      window.removeEventListener("gestureend", onGestureEnd, { capture: true });
      viewport.removeEventListener("touchstart", onTouchStart);
      viewport.removeEventListener("touchmove", onTouchMove);
      viewport.removeEventListener("touchend", onTouchEnd);
      viewport.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [isOpen, isImage, viewport, applyView, resetZoom]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLImageElement>) => {
      if (!isZoomed || !event.isPrimary || pinchRef.current !== null) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startOffset: viewRef.current.offset,
      };
      setDragging(true);
    },
    [isZoomed],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLImageElement>) => {
      const drag = dragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      applyView((current) => ({
        scale: current.scale,
        offset: {
          x: drag.startOffset.x + event.clientX - drag.startClientX,
          y: drag.startOffset.y + event.clientY - drag.startClientY,
        },
      }));
    },
    [applyView],
  );

  const onPointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLImageElement>) => {
      const drag = dragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      dragRef.current = null;
      setDragging(false);
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    },
    [],
  );

  const onImageClick = useCallback(
    (event: ReactMouseEvent<HTMLImageElement>) => {
      event.stopPropagation();
      if (!isZoomed) {
        lastClickZoomInAtRef.current = Date.now();
        toggleDoubleZoom(event.clientX, event.clientY);
      }
    },
    [isZoomed, toggleDoubleZoom],
  );

  const onDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLImageElement>) => {
      event.stopPropagation();
      if (Date.now() - lastClickZoomInAtRef.current < 400) {
        return;
      }
      toggleDoubleZoom(event.clientX, event.clientY);
    },
    [toggleDoubleZoom],
  );

  if (!isOpen) return null;

  const zoomPercent = Math.round(view.scale * 100);
  const canZoomIn = view.scale < LIGHTBOX_MAX_SCALE - 0.01;
  const canZoomOut = view.scale > LIGHTBOX_MIN_SCALE + 0.01;

  const dialog = (
    <div
      ref={setViewport}
      {...portalScopeProps}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-briefing-lightbox="true"
      className={`fixed inset-0 z-50 flex h-dvh w-full items-center justify-center overflow-hidden bg-black/80 p-4 outline-none ${isImage ? "touch-none" : ""}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <h2 id={titleId} className="sr-only">
        {title}
      </h2>

      {isImage ? (
        <div
          className="absolute left-[max(0.75rem,env(safe-area-inset-left))] top-[max(0.75rem,env(safe-area-inset-top))] z-10 flex items-center gap-0.5 rounded-full bg-black/55 p-1 text-white backdrop-blur-xs"
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            onClick={zoomOut}
            disabled={!canZoomOut}
            aria-label="Zoom out"
            title="Zoom out (-)"
            className={CONTROL_BUTTON_CLASS}
          >
            <Icon name="Minus" className="size-4" />
          </button>
          <button
            type="button"
            onClick={isZoomed ? resetZoom : zoomIn}
            aria-label={
              isZoomed ? `Reset zoom (${zoomPercent}%)` : "Zoom in (100%)"
            }
            title={isZoomed ? "Reset zoom (0)" : "Zoom in (+)"}
            data-lightbox-zoom-level={String(zoomPercent)}
            className="min-w-13 rounded-full px-2 py-1 text-center text-xs font-medium tabular-nums text-white/90 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            onClick={zoomIn}
            disabled={!canZoomIn}
            aria-label="Zoom in"
            title="Zoom in (+)"
            className={CONTROL_BUTTON_CLASS}
          >
            <Icon name="Plus" className="size-4" />
          </button>
          {isZoomed ? (
            <button
              type="button"
              onClick={resetZoom}
              aria-label="Reset zoom"
              title="Fit to screen (0)"
              className={CONTROL_BUTTON_CLASS}
            >
              <Icon name="RotateCcw" className="size-4" />
            </button>
          ) : null}
        </div>
      ) : null}

      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        aria-label={
          mediaType === "video" ? "Close video preview" : "Close image preview"
        }
        className="absolute right-[max(0.75rem,env(safe-area-inset-right))] top-[max(0.75rem,env(safe-area-inset-top))] z-10 inline-flex size-11 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
      >
        <Icon name="X" className="size-5" />
      </button>

      {src !== null && mediaType === "video" ? (
        <video
          key={src}
          src={src}
          aria-label={alt}
          controls
          autoPlay
          playsInline
          className="max-h-[82dvh] max-w-full cursor-auto"
          onClick={(event) => event.stopPropagation()}
        />
      ) : src !== null ? (
        <img
          key={src}
          ref={imgRef}
          src={src}
          alt={alt}
          draggable={false}
          onClick={onImageClick}
          onDoubleClick={onDoubleClick}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          style={{
            transform: `translate(${view.offset.x}px, ${view.offset.y}px) scale(${view.scale})`,
            transformOrigin: "center center",
          }}
          className={`max-h-[82dvh] max-w-full select-none object-contain ${
            isZoomed
              ? dragging
                ? "cursor-grabbing"
                : "cursor-grab"
              : "cursor-zoom-in"
          }`}
        />
      ) : null}

      {canNavigate ? (
        <>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onPrevious();
            }}
            disabled={previousDisabled}
            aria-label="Previous image"
            className={`${NAV_BUTTON_CLASS} left-[max(0.5rem,env(safe-area-inset-left))]`}
          >
            <Icon name="ChevronLeft" className="size-5" />
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onNext();
            }}
            disabled={nextDisabled}
            aria-label="Next image"
            className={`${NAV_BUTTON_CLASS} right-[max(0.5rem,env(safe-area-inset-right))]`}
          >
            <Icon name="ChevronRight" className="size-5" />
          </button>
        </>
      ) : null}

      {navigationStatus ? (
        <p
          role="status"
          onClick={(event) => event.stopPropagation()}
          className="pointer-events-auto absolute bottom-[max(1rem,env(safe-area-inset-bottom))] z-10 max-w-[calc(100vw-2rem)] truncate rounded-full bg-black/55 px-3.5 py-1.5 text-center text-xs text-white/95 backdrop-blur-xs"
        >
          {navigationStatus}
        </p>
      ) : null}
    </div>
  );

  return createPortal(dialog, document.body);
}
