import { Field } from '@fluentui/react-components';
import { useCallback, useLayoutEffect, type RefObject } from 'react';

/**
 * The personal access token field: a native password input read through `inputRef` on save.
 * Not Fluent's `Input`, which keeps its value in React state.
 */
export function TokenField({
  inputRef,
  hint,
  pat,
  saving,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  hint: string;
  /** The authentication is a personal access token: otherwise the field is disabled and emptied. */
  pat: boolean;
  /** A save is running: the field is disabled, so nothing typed then is wiped when it ends. */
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
      {/* Uncontrolled: the token is never copied into state nor rendered back. */}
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
