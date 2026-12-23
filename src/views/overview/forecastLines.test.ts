import type { Outcome } from '../../domain/overview/forecastChange';
import { expect, it } from 'vitest';
import { splitText, wasText } from './forecastLines';

it('says where the days come from, and in which direction when the two parts disagree', () => {
  expect(splitText({ total: 14, items: 9, history: 5 })).toBe(
    '14 days later: 9 from item changes, 5 from new pace history.',
  );
  expect(splitText({ total: -7, items: -7, history: 0 })).toBe(
    '7 days earlier: 7 from item changes, none from new pace history.',
  );
  expect(splitText({ total: 4, items: 10, history: -6 })).toBe(
    '4 days later: 10 later from item changes, 6 earlier from new pace history.',
  );
  expect(splitText({ total: 0, items: 6, history: -6 })).toBe(
    'Same date: 6 later from item changes, 6 earlier from new pace history.',
  );
  expect(splitText({ total: 0, items: 0, history: 0 })).toBeNull();
});

it('says what the date was, or that there was none', () => {
  const date = (day: string): Outcome => ({ kind: 'date', day });
  const was = (a: Outcome, b: Outcome): string => wasText(a, b, '2026-12-23T00:00:00Z');
  expect(was(date('2027-05-02'), date('2027-04-17'))).toBe(' was 17 Apr 2027');
  expect(was(date('2027-05-02'), date('2027-05-02'))).toBe(' as before');
  expect(was(date('2027-05-02'), { kind: 'none', why: '' })).toBe('. No date at your last reading.');
  expect(was(date('2027-05-02'), { kind: 'beyond' })).toBe('. At your last reading: not within 100 sprints.');
});
