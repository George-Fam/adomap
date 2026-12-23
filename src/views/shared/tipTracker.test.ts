import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackTips, type TipTracker } from './tipTracker';

const DELAY = 250;

describe('trackTips', () => {
  const card = { name: 'card' } as unknown as HTMLElement;
  const next = { name: 'next' } as unknown as HTMLElement;
  let board: EventTarget;
  let doc: EventTarget & { activeElement: HTMLElement | null };
  let at: HTMLElement | null;
  let open: HTMLElement | null;
  let tracker: TipTracker;
  const fire = (on: EventTarget, type: string, props: object = {}) =>
    on.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), props));
  const hover = (target: HTMLElement | null) => {
    at = target;
    fire(board, 'pointerover', { buttons: 0, clientX: 10 });
  };
  const tabTo = (target: HTMLElement) => {
    fire(doc, 'keydown', { key: 'Tab' });
    at = target;
    doc.activeElement = target;
    fire(board, 'focusin');
    fire(doc, 'keyup', { key: 'Tab' });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    board = Object.assign(new EventTarget(), { contains: () => true });
    doc = Object.assign(new EventTarget(), { activeElement: null });
    at = null;
    open = null;
    tracker = trackTips(board as HTMLElement, doc as unknown as Document, new EventTarget() as Window, {
      tipTarget: () => at,
      show: (t) => {
        open = t;
        return true;
      },
      hide: () => (open = null),
    });
  });
  afterEach(() => {
    tracker.stop();
    vi.useRealTimers();
  });

  it('opens after the delay, and at once on the next card', () => {
    hover(card);
    vi.advanceTimersByTime(DELAY - 1);
    expect(open).toBeNull();
    vi.advanceTimersByTime(1);
    expect(open).toBe(card);
    hover(next);
    expect(open).toBe(next);
  });

  it('does not open after Escape while it waits, with the focus outside the board', () => {
    hover(card);
    vi.advanceTimersByTime(100);
    expect(fire(doc, 'keydown', { key: 'Escape' })).toBe(true);
    vi.advanceTimersByTime(DELAY * 2);
    expect(open).toBeNull();
  });

  it('opens for the keyboard on the card whose hover tooltip was closed', () => {
    hover(card);
    vi.advanceTimersByTime(DELAY);
    tracker.close();
    expect(open).toBeNull();
    tabTo(card);
    vi.advanceTimersByTime(DELAY);
    expect(open).toBe(card);
  });

  it('stays closed when Escape closed the tooltip of the focused card', () => {
    tabTo(card);
    vi.advanceTimersByTime(DELAY);
    fire(board, 'keydown', { key: 'Escape' });
    fire(doc, 'keyup', { key: 'Escape' });
    hover(card);
    vi.advanceTimersByTime(DELAY * 2);
    expect(open).toBeNull();
  });
});
