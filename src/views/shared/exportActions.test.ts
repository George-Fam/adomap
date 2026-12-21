import { afterEach, describe, expect, it, vi } from 'vitest';
import { appError } from '../../api/client';
import { saveText, setHostFiles } from './exportActions';

describe('saveText', () => {
  afterEach(() => setHostFiles({}));

  it('downloads a Blob when the host has no Save dialog (the web extension)', async () => {
    setHostFiles({});
    const download = vi.fn();
    await expect(saveText('t.csv', 'text/csv', 'a,b', download)).resolves.toEqual({
      line: 'Exported t.csv.',
      failed: false,
    });
    expect(download).toHaveBeenCalledWith('t.csv', 'a,b', 'text/csv');
  });

  it("uses the host's Save dialog when it has one, and never downloads", async () => {
    const saveTextFile = vi.fn().mockResolvedValue('chosen.csv');
    setHostFiles({ saveTextFile });
    const download = vi.fn();
    await expect(saveText('t.csv', 'text/csv', 'a,b', download)).resolves.toEqual({
      line: 'Saved chosen.csv.',
      failed: false,
    });
    expect(saveTextFile).toHaveBeenCalledWith('t.csv', 'text/csv', 'a,b');
    expect(download).not.toHaveBeenCalled();
  });

  it('says Cancelled when the user closes the dialog', async () => {
    setHostFiles({ saveTextFile: vi.fn().mockResolvedValue(null) });
    await expect(saveText('p.json', 'application/json', '{}')).resolves.toEqual({
      line: 'Cancelled.',
      failed: false,
    });
  });

  it('reports a failure without rejecting', async () => {
    setHostFiles({
      saveTextFile: vi.fn().mockRejectedValue(appError('invalid_input', 'The export is larger than 20 MB.')),
    });
    await expect(saveText('t.csv', 'text/csv', 'x')).resolves.toEqual({
      line: 'Could not save: The export is larger than 20 MB.',
      failed: true,
    });
  });
});
