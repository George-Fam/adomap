import { Accordion, AccordionHeader, AccordionItem, AccordionPanel } from '@fluentui/react-components';
import { Fragment, type ReactNode } from 'react';

// `about` tells the buttons of several charts apart for a screen reader.
export function How({ text, about, children }: { text: string; about: string; children: ReactNode }) {
  return (
    <Accordion className="pace-how" collapsible>
      <AccordionItem value="how">
        <AccordionHeader size="small" button={{ 'aria-label': `${text}: ${about}` }}>
          {text}
        </AccordionHeader>
        <AccordionPanel className="pace-how-body">{children}</AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
}

export const AboutChart = ({ chart, children }: { chart: string; children: ReactNode }) => (
  <How text="About this chart" about={chart}>
    {children}
  </How>
);

export const Cautions = ({ list }: { list: readonly string[] }) =>
  list.map((text) => (
    <Fragment key={text}>
      {' '}
      <span className="chip pace-caution">{text}</span>
    </Fragment>
  ));
