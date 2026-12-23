import { describe, expect, it } from 'vitest';
import { reportInput, reportItems } from '../../testing/reportProject';
import { buildReport } from './data';
import { lettersText } from './fonts';

describe('the font of the report', () => {
  it('warns about the titles with a character it has no letter for', async () => {
    const [first, ...rest] = reportItems(1, 8, 8);
    if (!first) throw new Error('no item');
    const titled = async (title: string): Promise<string | null> => {
      const [story, ...others] = rest.filter((it) => it.state_category !== 'completed');
      return lettersText((await buildReport(reportInput([first, { ...story!, title }, ...others]))).data);
    };
    expect(await titled('Žluťoučký kůň, Ελληνικά, Кирилиця, Việt, 5 €')).toBeNull();
    expect(await titled('日本語')).toMatch(/Look at the title of #\d+\.$/);
    expect(await titled('Ship it 🚀')).toMatch(/Look at the title of #\d+\.$/);
  });
});
