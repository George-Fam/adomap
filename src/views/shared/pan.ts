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
  let drag: { id: number; x: number; y: number; left: number; top: number; moved: boolean } | null = null;
  const capture = (id: number): void => {
    try {
      target.setPointerCapture(id);
    } catch {
      // Not an active pointer (synthetic event): pan without capture.
    }
  };
  const onDown = (e: PointerEvent): void => {
    if (e.button !== 0 || !(e.target instanceof Element) || e.target.closest(opts.ignore)) return;
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: scroller.scrollLeft,
      top: scroller.scrollTop,
      moved: false,
    };
    if (opts.capture === 'down') capture(e.pointerId);
  };
  const onMove = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < opts.threshold) return;
    if (!drag.moved) {
      drag.moved = true;
      if (opts.capture === 'move') capture(e.pointerId);
      target.classList.add(opts.activeClass);
    }
    scroller.scrollLeft = drag.left - dx;
    scroller.scrollTop = drag.top - dy;
  };
  const onUp = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    if (target.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId);
    target.classList.remove(opts.activeClass);
    drag = null;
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
