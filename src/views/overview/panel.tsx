import { Button, Caption1, Card, CardHeader, Subtitle2 } from '@fluentui/react-components';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function Panel(props: {
  id: string;
  title: string;
  note?: string;
  busy?: boolean;
  action: { label: string; ariaLabel?: string; disabled?: boolean; run: () => void } | null;
  children: ReactNode;
}) {
  const { action } = props;
  const card = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);
  // New content can take away the number that had the focus, which would send the focus to the page.
  useLayoutEffect(() => {
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement === document.body) card.current?.focus({ preventScroll: true });
  });
  return (
    <Card
      ref={card}
      tabIndex={-1}
      onFocus={(e) => {
        focused.current = e.target;
      }}
      onBlur={() => {
        focused.current = null;
      }}
      className="ov-panel"
      data-panel={props.id}
      focusMode="off"
      role="region"
      aria-label={props.title}
      aria-busy={props.busy ? 'true' : undefined}
    >
      <CardHeader
        header={
          <span className="ov-panel-head">
            <Subtitle2 as="h2">{props.title}</Subtitle2>
            {props.note && <Caption1 className="ov-panel-note">{props.note}</Caption1>}
          </span>
        }
        action={
          action && (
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
          )
        }
      />
      <div className="ov-panel-body">{props.children}</div>
    </Card>
  );
}
