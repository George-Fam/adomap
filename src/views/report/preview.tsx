import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { ReportData, ReportItem } from './data';
import { color, figureWidth, MARGIN, PAPER, type Paper } from './definition';
import { fontBytes } from './fonts';

const FAMILY = 'adomap report';

// The font of the file itself, so that lines break as they do in the PDF. Made from bytes: the page may fetch nothing.
let font: Promise<unknown> | null = null;
function loadFont(): Promise<unknown> {
  font ??= Promise.all(
    (['Regular', 'Bold'] as const).map(async (w) => {
      const face = new FontFace(FAMILY, fontBytes(`NotoSans-${w}.ttf`), { weight: w === 'Bold' ? '700' : '400' });
      document.fonts.add(await face.load());
    }),
  ).catch(() => undefined);
  return font;
}

const muted: CSSProperties = { color: color('muted') };
const cell: CSSProperties = { padding: '3px 5px', verticalAlign: 'top', textAlign: 'left' };
const rule = `0.5px solid ${color('line')}`;

function Heading({ text, note }: { text: string; note?: string }) {
  return (
    <div style={{ margin: '4px 0 2px', fontSize: 12 }}>
      <b>{text}</b>
      {note && <span style={{ ...muted, fontSize: 9 }}>{`  ${note}`}</span>}
    </div>
  );
}

const Bullets = ({ lines, style }: { lines: readonly string[]; style?: CSSProperties }) => (
  <ul style={{ margin: 0, paddingLeft: 12, ...style }}>
    {lines.map((l, i) => (
      <li key={i}>{l}</li>
    ))}
  </ul>
);

function Decisions({ data }: { data: ReportData }) {
  const cells = (tag: 'th' | 'td', r: ReportItem & { why: string }, style: CSSProperties = {}): ReactNode[] => {
    const Tag = tag;
    const texts = [r.id > 0 ? String(r.id) : '#', r.title, r.why, ...(data.people ? [r.who ?? ''] : [])];
    return texts.map((t, i) => (
      <Tag key={i} style={{ ...cell, ...style }}>
        {t}
      </Tag>
    ));
  };
  return (
    <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed', fontSize: 8.5 }}>
      <colgroup>
        {[44, undefined, 200, ...(data.people ? [92] : [])].map((w, i) => (
          <col key={i} style={{ width: w }} />
        ))}
      </colgroup>
      <thead>
        <tr>{cells('th', { id: 0, title: 'Title', why: 'Why', who: 'Assignee' }, { background: color('head') })}</tr>
      </thead>
      <tbody>
        {data.decisions.rows.map((r) => (
          <tr key={r.id}>{cells('td', r, { borderTop: rule })}</tr>
        ))}
      </tbody>
    </table>
  );
}

// The width in the file is without the padding of the cell.
const figureColumns = ({ figures }: ReportData): string =>
  figures
    .map(figureWidth)
    .map((w) => (w === '*' ? 'minmax(0, 1fr)' : `${w + 12}px`))
    .join(' ');

function Page({ data }: { data: ReportData }) {
  const { decisions, changes, forecast } = data;
  return (
    <>
      <div style={{ fontSize: 14, fontWeight: 700 }}>{data.title}</div>
      <div style={{ ...muted, margin: '1px 0 2px' }}>{`${data.about} ${data.fetched}.`}</div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: figureColumns(data),
          border: rule,
        }}
      >
        {data.figures.map((f, i) => (
          <div key={f.name} style={{ padding: '2px 6px', borderLeft: i > 0 ? rule : undefined }}>
            <div style={{ ...muted, fontSize: 7.5 }}>{f.name}</div>
            <div style={{ fontSize: 10, fontWeight: 700 }}>{f.value}</div>
            <div style={{ ...muted, fontSize: 7.5 }}>{f.label}</div>
          </div>
        ))}
      </div>
      <Heading text="Needs attention" note={decisions.note} />
      {decisions.rows.length > 0 && <Decisions data={data} />}
      {decisions.after.map((t) => (
        <div key={t} style={{ ...muted, marginTop: 3 }}>
          {t}
        </div>
      ))}
      {changes && (
        <>
          <Heading text="What changed" note={changes.since} />
          <Bullets lines={changes.lines} style={{ fontSize: 8 }} />
        </>
      )}
      <Heading text="Forecast" note={forecast.note} />
      {forecast.lines.map((t, i) => (
        <div key={i} style={i === 0 ? undefined : { ...muted, marginTop: 1.5, fontSize: 7.5 }}>
          {t}
        </div>
      ))}
      <Heading text="How to read this" />
      <Bullets lines={data.reading} style={{ ...muted, fontSize: 7.5 }} />
    </>
  );
}

// Page 1 drawn in points and scaled to the box. Always light: it stands for paper.
export function Preview({ data, paper }: { data: ReportData; paper: Paper }) {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let dead = false;
    void loadFont().then(() => !dead && setReady(true));
    return () => {
      dead = true;
    };
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = (): void => setWide(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [width, height] = PAPER[paper];
  const scale = wide / width;
  return (
    <div
      ref={box}
      role="region"
      aria-label="Preview of page 1"
      style={{ height: height * scale, overflow: 'hidden', background: '#ffffff', boxShadow: 'var(--shadow4)' }}
    >
      {ready && wide > 0 && (
        <div
          style={{
            boxSizing: 'border-box',
            width,
            height,
            padding: `${MARGIN.top}px ${MARGIN.side}px`,
            transform: `scale(${scale})`,
            transformOrigin: '0 0',
            font: `9px/1.5 '${FAMILY}'`,
            color: color('fg'),
            overflowWrap: 'anywhere',
          }}
        >
          <Page data={data} />
        </div>
      )}
    </div>
  );
}
