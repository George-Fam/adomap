import { Button, MessageBar, MessageBarActions, MessageBarBody } from '@fluentui/react-components';
import { usePart, type Part } from './part';

export function LoadFailed({ part, onRetry }: { part: Part<unknown>; onRetry?: () => void }) {
  const { retrying = false } = usePart(part, false);
  return (
    <MessageBar intent="error" politeness="assertive">
      <MessageBarBody>
        Could not load this part of the page. Check your connection and try again, or reload the page if adomap was
        updated.
      </MessageBarBody>
      <MessageBarActions>
        <Button
          disabledFocusable={retrying}
          onClick={() => {
            onRetry?.();
            part.retry();
          }}
        >
          Retry
        </Button>
      </MessageBarActions>
    </MessageBar>
  );
}
