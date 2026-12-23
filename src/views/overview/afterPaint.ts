import { useEffect, useState } from 'react';

export interface Shown<K, T> {
  key: K;
  value: T;
}

// Runs heavy work once the page is on screen, so the Overview opens as fast as without it.
// While new data of the same subject is worked on, the last result stays, with the key it was made from: whoever draws
// it must read everything from that key. Undefined when there is nothing to show about this subject yet.
export function useAfterPaint<K extends { subject: string }, T>(key: K, work: (key: K) => T): Shown<K, T> | undefined {
  const [shown, setShown] = useState<Shown<K, T> | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => setShown({ key, value: work(key) }), 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [key, work]);
  return shown?.key.subject === key.subject ? shown : undefined;
}
