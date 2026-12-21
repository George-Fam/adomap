import { Field } from '@fluentui/react-components';
import { useCallback, useLayoutEffect, type RefObject } from 'react';

// Uses a native password input read via ref instead of Fluent Input, which stores values in React state.
export function TokenField({
  inputRef,
  hint,
  pat,
  saving,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  hint: string;
  pat: boolean;
  // Disabled while saving so input typed mid-save is not wiped when the save clears the field.
  saving: boolean;
}) {
  // Emptied when it goes (Cancel, Escape, the dialog closed while a save runs).
  const attach = useCallback(
    (el: HTMLInputElement | null) => {
      inputRef.current = el;
      if (!el) return;
      return () => {
        el.value = '';
        inputRef.current = null;
      };
    },
    [inputRef],
  );
  // Emptied when another authentication is picked: it is not sent then.
  useLayoutEffect(() => {
    if (!pat && inputRef.current) inputRef.current.value = '';
  }, [pat, inputRef]);
  return (
    <Field label="Token" hint={hint}>
      {(control) => (
        <input
          {...control}
          ref={attach}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          className="settings-token"
          disabled={!pat || saving}
        />
      )}
    </Field>
  );
}
