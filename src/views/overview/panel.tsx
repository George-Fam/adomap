import { Button, Caption1, Subtitle2 } from '@fluentui/react-components';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function Panel(props: {
  id: string;
  title: string;
  note?: string;
  busy?: boolean;
  action: { label: string; ariaLabel?: string; disabled?: boolean; run: () => void } | null;
  // Without any, the panel is its heading line only.
  children?: ReactNode;
}) {
  const { action } = props;
  const panel = useRef<HTMLElement>(null);
  const focused = useRef<Element | null>(null);
  // New content can take away the number that had the focus, which would send the focus to the page.
  useLayoutEffect(() => {
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement === document.body) panel.current?.focus({ preventScroll: true });
  });
  return (
    <section
      ref={panel}
      tabIndex={-1}
      onFocus={(e) => {
        focused.current = e.target;
      }}
      onBlur={() => {
        focused.current = null;
      }}
      className="ov-panel"
      data-panel={props.id}
      aria-label={props.title}
      aria-busy={props.busy ? 'true' : undefined}
    >
      <div className="ov-panel-head">
        <Subtitle2 as="h2">{props.title}</Subtitle2>
        {props.note && <Caption1 className="ov-muted">{props.note}</Caption1>}
        {action && (
          <Button
            size="small"
            appearance="transparent"
            className="ov-panel-action"
            aria-label={action.ariaLabel}
            disabledFocusable={action.disabled}
            onClick={action.run}
          >
            {action.label}
          </Button>
        )}
      </div>
      {props.children && <div className="ov-panel-body">{props.children}</div>}
    </section>
  );
}
