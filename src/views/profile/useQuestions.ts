import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { Store } from '../../state/store';
import { processCheck } from './processCheck';
import type { Questions } from './processQuestions';
import { shownQuestions } from './review';

/** What a person can answer about the process now. Null: nothing. */
export function useQuestions(store: Store): Questions | null {
  const check = processCheck(store);
  const subscribe = useCallback(
    (changed: () => void) => {
      const stops = [store.subscribe(changed), check.subscribe(changed)];
      return () => stops.forEach((stop) => stop());
    },
    [store, check],
  );
  const asked = useSyncExternalStore(subscribe, check.questions);
  const snap = useSyncExternalStore(store.subscribe, () => store.get().snapshot);
  return useMemo(() => shownQuestions(snap, asked), [snap, asked]);
}
