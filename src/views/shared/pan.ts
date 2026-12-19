/** Drag the background of a scroll area to pan it. */
export interface PanOptions {
  /** Added to `target` while a drag is in progress. */
  activeClass: string;
  /** Presses starting inside a match of this selector do not start a drag. */
  ignore: string;
  /** Pointer travel, in px, before a press becomes a drag. */
  threshold: number;
  /** Capture the pointer on press (`down`) or when the drag starts (`move`). */
  capture: 'down' | 'move';
}

/** The content follows the pointer from where the press began. Returns a function that removes the listeners. */
export function dragToPan(target: HTMLElement, scroller: HTMLElement, opts: PanOptions): () => void {
  interface Drag {
    id: number;
    /** Pointer and scroll position the pan is measured from. */
    x: number;
    y: number;
    left: number;
    top: number;
    /** Last pointer position, and the scroll position this helper last set. */
    lastX: number;
    lastY: number;
    setLeft: number;
    setTop: number;
    moved: boolean;
  }
  let drag: Drag | null = null;
  const capture = (id: number): void => {
    try {
      target.setPointerCapture(id);
    } catch {
      // Not an active pointer (synthetic event): pan without capture.
    }
  };
  const onDown = (e: PointerEvent): void => {
    if (e.button !== 0 || !(e.target instanceof Element) || e.target.closest(opts.ignore)) return;
    // A press on the scroller's own scrollbar belongs to the native scrollbar drag.
    if (e.target === scroller && (e.offsetX >= scroller.clientWidth || e.offsetY >= scroller.clientHeight)) return;
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: scroller.scrollLeft,
      top: scroller.scrollTop,
      lastX: e.clientX,
      lastY: e.clientY,
      setLeft: scroller.scrollLeft,
      setTop: scroller.scrollTop,
      moved: false,
    };
    if (opts.capture === 'down') capture(e.pointerId);
  };
  const onMove = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    // The button was released where this element did not see it: the drag is over.
    if ((e.buttons & 1) === 0) {
      endDrag(e.pointerId);
      return;
    }
    if (drag.moved && (scroller.scrollLeft !== drag.setLeft || scroller.scrollTop !== drag.setTop)) {
      // Scrolled by something else during the drag (wheel, zoom, keys): measure from here, so the
      // content stays under the pointer instead of snapping back to the old origin.
      drag.x = drag.lastX;
      drag.y = drag.lastY;
      drag.left = scroller.scrollLeft;
      drag.top = scroller.scrollTop;
    }
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < opts.threshold) return;
    if (!drag.moved) {
      drag.moved = true;
      drag.left = scroller.scrollLeft;
      drag.top = scroller.scrollTop;
      if (opts.capture === 'move') capture(e.pointerId);
      target.classList.add(opts.activeClass);
    }
    scroller.scrollLeft = drag.left - dx;
    scroller.scrollTop = drag.top - dy;
    // What the browser kept after clamping: a later difference came from elsewhere.
    drag.setLeft = scroller.scrollLeft;
    drag.setTop = scroller.scrollTop;
  };
  const endDrag = (id: number): void => {
    if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
    target.classList.remove(opts.activeClass);
    drag = null;
  };
  const onUp = (e: PointerEvent): void => {
    if (drag && e.pointerId === drag.id) endDrag(e.pointerId);
  };
  target.addEventListener('pointerdown', onDown);
  target.addEventListener('pointermove', onMove);
  target.addEventListener('pointerup', onUp);
  target.addEventListener('pointercancel', onUp);
  return () => {
    target.removeEventListener('pointerdown', onDown);
    target.removeEventListener('pointermove', onMove);
    target.removeEventListener('pointerup', onUp);
    target.removeEventListener('pointercancel', onUp);
  };
}
