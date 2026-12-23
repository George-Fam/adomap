import { useEffect, useState } from 'react';

export interface Shown<K, T> {
  key: K;
  value: T;
}

// Runs heavy work once the page is on screen, so the Overview opens as fast as without it.
// While new data of the same subject is worked on, the last result stays, with the key it was made from: whoever draws
// it must read everything from that key. Undefined when there is nothing to show about this subject yet.
// `first` shows a part of the result early, only when no finished one is on screen: that one is replaced once, at the end.
export function useAfterPaint<K extends { subject: string }, T>(
  key: K,
  work: (key: K, first: (part: T) => void) => Promise<T>,
): Shown<K, T> | undefined {
  const [shown, setShown] = useState<(Shown<K, T> & { done: boolean }) | null>(null);
  useEffect(() => {
    let dead = false;
    const first = (value: T): void => {
      if (!dead) setShown((s) => (s?.done && s.key.subject === key.subject ? s : { key, value, done: false }));
    };
    const run = async (): Promise<void> => {
      const value = await work(key, first);
      if (!dead) setShown({ key, value, done: value !== null });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => void run(), 0);
    });
    return () => {
      dead = true;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [key, work]);
  return shown?.key.subject === key.subject ? shown : undefined;
}

// Resolves after the browser had a turn for input and painting.
export function pause(): Promise<void> {
  return new Promise((go) => {
    setTimeout(go, 0);
  });
}
