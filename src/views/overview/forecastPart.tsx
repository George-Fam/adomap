import { Caption1 } from '@fluentui/react-components';
import { useRef, type MouseEvent } from 'react';
import { openNixie } from '../app/openDialogs';
import type { ForecastText } from './forecastLines';

// Hidden on purpose: nothing on the page says that the date reacts to 5 quick clicks.
function ForecastDate({ label, day }: { label: string; day: string }) {
  const clicks = useRef<number[]>([]);
  const onClick = (e: MouseEvent): void => {
    clicks.current = [...clicks.current.filter((at) => e.timeStamp - at < 3000), e.timeStamp];
    if (clicks.current.length < 5 || matchMedia('(forced-colors: active)').matches) return;
    clicks.current = [];
    openNixie({ label, digits: day.replaceAll('-', '.'), from: e.currentTarget.getBoundingClientRect() });
  };
  return <b onClick={onClick}>{label}</b>;
}

export function ForecastPart({ text }: { text: ForecastText | null | undefined }) {
  const ready = text !== undefined;
  return (
    <div className="ov-forecast" aria-busy={ready ? undefined : 'true'}>
      <Caption1 as="h3" className="ov-panel-sub">
        {text?.level ? `Forecast, counted on ${text.level}` : 'Forecast'}
      </Caption1>
      {!ready && <p className="ov-muted">Running the forecast…</p>}
      {ready && !text && <p className="ov-muted">Cannot assess: the forecast failed.</p>}
      {text && (
        <>
          {text.now && (
            <p>
              50% likely done: {text.day ? <ForecastDate label={text.now} day={text.day} /> : <b>{text.now}</b>}
              <span className="ov-muted">{text.was}</span>
            </p>
          )}
          {text.split && <p className="ov-muted">{text.split}</p>}
          {text.notes.map((n) => (
            <Caption1 key={n} className="ov-muted">
              {n}
            </Caption1>
          ))}
        </>
      )}
    </div>
  );
}
