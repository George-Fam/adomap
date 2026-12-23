import { Caption1 } from '@fluentui/react-components';
import type { ForecastText } from './forecastLines';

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
              50% likely done: <b>{text.now}</b>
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
