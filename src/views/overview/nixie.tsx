import { Dialog, DialogSurface } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import { pageIsDark } from '../shared/theme';

export interface NixieDate {
  // The date as the line shows it, for screen readers.
  label: string;
  // YYYY.MM.DD
  digits: string;
  // Where the date stands on the page: the meter grows from there.
  from: DOMRect;
}

const DIGITS = [
  'M10 2C4.5 2 3 9 3 16C3 23 4.5 30 10 30C15.5 30 17 23 17 16C17 9 15.5 2 10 2Z',
  'M6 8L11 2V30',
  'M3.5 9C3.5 0 16.5 0 16.5 9C16.5 16 4 21 3 30H17',
  'M4 3H16L9 14C14 13 17 17 17 22C17 31 5 32 3 25',
  'M13 30V2L3 22H18',
  'M16 3H5.5L4 14C8 11 17 12 17 21C17 31 5 32 3 25',
  'M14 2C8 6 3 14 3 21C3 32 17 32 17 21C17 12 5 12 3.5 20',
  'M3 3H17C12 10 9 20 8 30',
  'M10 14C4 14 4 2 10 2C16 2 16 14 10 14C2 14 2 30 10 30C18 30 18 14 10 14Z',
  'M6 30C12 26 17 18 17 11C17 0 3 0 3 11C3 20 15 20 16.5 12',
];

// Milliseconds. At most 3 digits flare per second so nothing flashes fast.
const [FADE_IN, SPIN, SETTLE, STEP, FLARE, HOLD, FADE_OUT, TICK] = [450, 150, 800, 335, 420, 3000, 400, 75];

const [TUBE, DOT, GAP, PAD, TOP, FLOOR, HEIGHT] = [26, 11, 3.5, 10, 4, 43, 62];

const clamp = (x: number): number => Math.max(0, Math.min(1, x));

// Each stop is "offset colour".
const stops = (all: string[]) => all.map((s) => <stop key={s} offset={s.split(' ')[0]} stopColor={s.split(' ')[1]} />);

const down = (id: string, ...all: string[]) => (
  <linearGradient id={`nx-${id}`} x2="0" y2="1">
    {stops(all)}
  </linearGradient>
);

const blur = (id: string, by: number) => (
  <filter id={`nx-${id}`} x="-1" y="-1.5" width="3" height="4">
    <feGaussianBlur stdDeviation={by} />
  </filter>
);

function Defs({ dark }: { dark: boolean }) {
  return (
    <defs>
      {down('glass', '0 #2c211c', '0.5 #17110e', '1 #0c0908')}
      {dark
        ? down('wood', '0 #463a32', '0.12 #2a221d', '1 #141010')
        : down('wood', '0 #f0dbb6', '0.14 #dcbd8e', '1 #b08a5a')}
      {down('rim', '0 #ffffffbf', '0.5 #dfe6ea80', '1 #c3ccd299')}
      {down('shine', dark ? '0 #ffffff57' : '0 #fffffff2', dark ? '0.6 #ffffff0d' : '0.6 #ffffff59', '1 #ffffff00')}
      {down('brass', '0 #c9a56a', '1 #6d5330')}
      {down('spill', '0 #ff8a2a80', '1 #ff8a2a00')}
      <radialGradient id="nx-haze" cy="0.55" r="0.6">
        {stops(['0 #ff8a2a80', '0.6 #ff6a1029', '1 #ff6a1000'])}
      </radialGradient>
      {blur('glow', 2.6)}
      {blur('soft', 0.7)}
      {blur('shadow', 3)}
      <pattern id="nx-mesh" width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <path d="M0 0H3M0 0V3" stroke="#e8b98a1f" strokeWidth="0.3" />
      </pattern>
      <g id="nx-unlit" stroke="#9a644238" strokeWidth="0.8">
        {DIGITS.map((d, k) => (
          <path key={d} d={d} transform={`translate(${(k - 4.5) * 0.28} 0)`} />
        ))}
      </g>
    </defs>
  );
}

interface Light {
  digit: number;
  // The digit before, still glowing a little while the tube spins.
  ghost: number | null;
  glow: number;
  flare: number;
}

function lightAt(t: number, char: string, i: number, settles: number): Light {
  const u = (t - settles) / FLARE;
  if (u >= 0) {
    const flare = u >= 1 ? 0 : Math.sin(Math.PI * Math.min(1, u * 1.25)) * (1 - u);
    return { digit: Number(char), ghost: null, glow: 1, flare };
  }
  if (char === '.') return { digit: 0, ghost: null, glow: 0, flare: 0 };
  const up = clamp((t - SPIN - i * 25) / 250);
  const n = Math.floor(t / TICK) * 7 + i * 3;
  return { digit: n % 10, ghost: (n + 3) % 10, glow: up * (0.55 + 0.05 * Math.sin(t / 130 + i)), flare: 0 };
}

function Tube({ x, dot, dark, light }: { x: number; dot: boolean; dark: boolean; light: Light }) {
  const w = dot ? DOT : TUBE;
  const r = w / 2 - 0.5;
  const { glow, flare } = light;
  const bulb = (n: number): string =>
    `M${0.5 + n} ${FLOOR - n / 2}V${r + 3}A${r - n} ${r - n} 0 0 1 ${w - 0.5 - n} ${r + 3}V${FLOOR - n / 2}Z`;
  const inner = bulb(dark ? 0 : 2);
  const wires = { transform: `translate(${w / 2 - 8} 9.5) scale(0.8)` };
  const d = DIGITS[light.digit];
  const at = { cx: w / 2, cy: FLOOR - 7 };
  return (
    <g transform={`translate(${x} ${TOP})`} fill="none" strokeLinecap="round" strokeLinejoin="round">
      <rect x="-1" y={FLOOR} width={w + 2} height="5" fill="url(#nx-spill)" opacity={glow * 0.8} />
      <path
        d={`M${w / 2 - 1.6} 3.4C${w / 2 - 1.2} 0.4 ${w / 2 + 1.2} 0.4 ${w / 2 + 1.6} 3.4Z`}
        fill={dark ? '#2c211c' : '#e9eef1'}
        stroke={dark ? '#ffffff29' : '#7d8891cc'}
        strokeWidth="0.5"
      />
      {!dark && <path d={bulb(0)} fill="url(#nx-rim)" />}
      <path d={inner} fill="url(#nx-glass)" />
      <path d={inner} fill="url(#nx-haze)" opacity={Math.min(1, glow + flare / 2)} />
      {dot ? <circle {...at} r="1.3" fill="#7a4d33" opacity="0.3" /> : <use href="#nx-unlit" {...wires} />}
      <path d={inner} fill="url(#nx-mesh)" />
      {dot ? (
        <g opacity={glow}>
          <circle {...at} r="3.2" fill="#ff7a1a" filter="url(#nx-glow)" />
          <circle {...at} r="1.5" fill="#ffd9a8" />
        </g>
      ) : (
        <g {...wires}>
          <g opacity={glow}>
            <path d={d} stroke="#ff5e00" strokeWidth="4.2" opacity="0.75" filter="url(#nx-glow)" />
            <path d={d} stroke="#ff8f2e" strokeWidth="2.4" filter="url(#nx-soft)" />
            <path d={d} stroke="#ffe0b4" strokeWidth="1.05" />
            {light.ghost !== null && (
              <path d={DIGITS[light.ghost]} stroke="#ff8f2e" strokeWidth="2" opacity="0.5" filter="url(#nx-soft)" />
            )}
          </g>
          <g opacity={flare * 0.7}>
            <path d={d} stroke="#ff7a1a" strokeWidth="7" filter="url(#nx-glow)" />
            <path d={d} stroke="#fff3df" strokeWidth="1.3" />
          </g>
        </g>
      )}
      <path d={bulb(0)} stroke={dark ? '#ffffff33' : '#6f7b85d9'} strokeWidth="0.7" />
      <path
        d={`M${w * 0.2} ${FLOOR - 4}V${r + 2}A${r * 0.62} ${r * 0.8} 0 0 1 ${w * 0.42} 4.5`}
        stroke="url(#nx-shine)"
        strokeWidth={w * 0.09}
      />
    </g>
  );
}

function Meter({ digits, dark, t }: { digits: string; dark: boolean; t: number }) {
  const chars = [...digits];
  const xOf = (i: number): number => chars.slice(0, i).reduce((x, c) => x + (c === '.' ? DOT : TUBE) + GAP, PAD);
  const w = xOf(chars.length) - GAP + PAD;
  const y = TOP + FLOOR;
  return (
    <svg viewBox={`0 0 ${w} ${HEIGHT}`} aria-hidden="true" style={{ display: 'block', overflow: 'visible' }}>
      <Defs dark={dark} />
      <ellipse
        cx={w / 2}
        cy={HEIGHT + 1.5}
        rx={w / 2}
        ry="3.2"
        fill={dark ? '#00000080' : '#3a2a1a6b'}
        filter="url(#nx-shadow)"
      />
      <rect y={y} width={w} height={HEIGHT - y} rx="4" fill="url(#nx-wood)" />
      <rect x="2" y={y + 0.3} width={w - 4} height="0.7" fill="#fff" opacity={dark ? 0.14 : 0.6} />
      {!dark &&
        [3.6, 5.4, 7.6, 9.3].map((dy, j) => (
          <path
            key={dy}
            d={`M3 ${y + dy}C${w * 0.3} ${y + dy - 0.5 + j * 0.2} ${w * 0.6} ${y + dy + 0.6 - j * 0.2} ${w - 3} ${y + dy}`}
            stroke="#8a643a59"
            strokeWidth="0.3"
            fill="none"
          />
        ))}
      {[8, w - 8].map((cx) => (
        <g key={cx}>
          <circle cx={cx} cy={HEIGHT - 7} r="1.8" fill="url(#nx-brass)" />
          <path d={`M${cx - 1.2} ${HEIGHT - 7.7}l2.4 1.4`} stroke="#3a2a16" strokeWidth="0.6" />
        </g>
      ))}
      {chars.map((c, i) => {
        // Give each dot the same settle time as the digit on its left.
        const place = chars.slice(0, i).filter((p) => p !== '.').length - (c === '.' ? 1 : 0);
        const light = lightAt(t, c, i, SETTLE + place * STEP);
        return <Tube key={i} x={xOf(i)} dot={c === '.'} dark={dark} light={light} />;
      })}
    </svg>
  );
}

const FULL_PAGE = { display: 'grid', placeItems: 'center', width: '100%', height: '100%', padding: 0, border: 0 };
const NO_LIMIT = { maxWidth: 'none', maxHeight: 'none', borderRadius: 0, overflow: 'hidden' };

export function NixieDialog({ date, onClose }: { date: NixieDate; onClose: () => void }) {
  const [{ dark, still }] = useState(() => ({
    dark: pageIsDark(),
    still: matchMedia('(prefers-reduced-motion: reduce)').matches,
  }));
  const [t, setT] = useState(0);
  const end = (still ? FADE_IN : SETTLE + 7 * STEP + FLARE) + HOLD;

  useEffect(() => {
    const start = performance.now();
    let frame = requestAnimationFrame(function tick() {
      const now = performance.now() - start;
      if (now >= end + FADE_OUT) return onClose();
      setT(now);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [end, onClose]);

  const { from } = date;
  const away = still ? 0 : (1 - clamp(t / FADE_IN)) ** 3;
  const width = Math.min(720, innerWidth * 0.88);
  const dx = (from.left + from.width / 2 - innerWidth / 2) * away;
  const dy = (from.top + from.height / 2 - innerHeight / 2) * away;
  const scale = 1 - (1 - Math.max(0.12, from.width / width)) * away;
  return (
    <Dialog open surfaceMotion={null} onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface
        aria-label={date.label}
        backdrop={null}
        onClick={onClose}
        style={{
          ...FULL_PAGE,
          ...NO_LIMIT,
          background: dark ? 'rgb(9 7 6 / 90%)' : 'rgb(247 245 241 / 95%)',
          opacity: Math.min(clamp(t / (FADE_IN * 0.8)), 1 - clamp((t - end) / FADE_OUT)),
        }}
      >
        <div style={{ width, transform: `translate(${dx}px, ${dy}px) scale(${scale})` }}>
          <Meter digits={date.digits} dark={dark} t={still ? Infinity : t} />
        </div>
      </DialogSurface>
    </Dialog>
  );
}
