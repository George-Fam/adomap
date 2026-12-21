import { Body1, Button } from '@fluentui/react-components';
import '../../styles/emptyState.css';

/** One line saying why a view is empty, and at most one action. */
export function EmptyState({
  text,
  action,
  hidden,
  className,
}: {
  text: string;
  action?: { label: string; run: () => void };
  hidden?: boolean;
  className?: string;
}) {
  return (
    <div className={className ? `es ${className}` : 'es'} role="status" hidden={hidden}>
      <Body1 as="p" className="es-text">
        {text}
      </Body1>
      {action && <Button onClick={action.run}>{action.label}</Button>}
    </div>
  );
}
