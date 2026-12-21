import { Body1Strong } from '@fluentui/react-components';
import type { ReactNode } from 'react';

export function ChartRegion(props: {
  id: string;
  title: string;
  className?: string;
  hostClass?: string;
  children: ReactNode;
}) {
  const titleId = `${props.id}-title`;
  return (
    <section
      className={props.className ? `chart-region ${props.className}` : 'chart-region'}
      id={props.id}
      aria-labelledby={titleId}
    >
      <Body1Strong as="h4" className="chart-title" id={titleId}>
        {props.title}
      </Body1Strong>
      <div className={props.hostClass ? `chart-host ${props.hostClass}` : 'chart-host'}>{props.children}</div>
    </section>
  );
}
