import { Spinner } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import mapDark from '../../assets/illustrations/map-dark.svg';
import mapLight from '../../assets/illustrations/map-light.svg';
import stoatDark from '../../assets/illustrations/stoat-dark.svg';
import stoatLight from '../../assets/illustrations/stoat-light.svg';
import tortoiseDark from '../../assets/illustrations/tortoise-dark.svg';
import tortoiseLight from '../../assets/illustrations/tortoise-light.svg';
import '../../styles/illustration.css';

const ART = {
  map: [mapLight, mapDark],
  stoat: [stoatLight, stoatDark],
  tortoise: [tortoiseLight, tortoiseDark],
} as const;

const SLOW_LOAD_MS = 4000;

export function Illustration({ name }: { name: keyof typeof ART }) {
  const [light, dark] = ART[name];
  return (
    <>
      <img className="art art-light" src={light} width={180} height={120} alt="" />
      <img className="art art-dark" src={dark} width={180} height={120} alt="" />
    </>
  );
}

export function Loading({ busy }: { busy: boolean }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), SLOW_LOAD_MS);
    return () => clearTimeout(timer);
  }, []);
  const slow = late && busy;
  return (
    <div className={slow ? 'art-stack' : undefined}>
      {slow && <Illustration name="tortoise" />}
      <Spinner className="empty" size="small" label="Loading…" />
    </div>
  );
}
