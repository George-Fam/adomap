import { errorText, isAppError, type Client } from '../../api/client';
import { h } from './dom';

type SaveTextFile = NonNullable<Client['saveTextFile']>;

/** The host's own "Save as" (`Client.saveTextFile`), when the entry point gave one. */
let hostSave: SaveTextFile | null = null;

/**
 * Saves the exports through `client.saveTextFile` when it has one (the desktop app, whose WebView
 * saves no downloaded Blob). Called once by the entry point; without it exports are Blob downloads.
 */
export function setHostFiles(client: Pick<Client, 'saveTextFile'>): void {
  hostSave = client.saveTextFile ? client.saveTextFile.bind(client) : null;
}

/** Whether a file can be offered: the host saves it, or the browser downloads a Blob (not in the desktop WebView). */
export function canDownload(): boolean {
  return hostSave !== null || !('__TAURI_INTERNALS__' in window);
}

/** Offers `text` as a UTF-8 file named `name`, through a Blob and a link. */
export function downloadText(name: string, text: string, mime = 'text/csv;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** What a save did, as a status line; `failed` when it could not save. */
export interface SaveOutcome {
  line: string;
  failed: boolean;
}

/**
 * Saves `text` as `name`: in the host's "Save as" dialog when it has one, else as a Blob download.
 * Never rejects.
 */
export async function saveText(
  name: string,
  mime: string,
  text: string,
  download: (name: string, text: string, mime: string) => void = downloadText,
): Promise<SaveOutcome> {
  if (!hostSave) {
    download(name, text, mime);
    return { line: `Exported ${name}.`, failed: false };
  }
  try {
    const saved = await hostSave(name, mime, text);
    return { line: saved === null ? 'Cancelled.' : `Saved ${saved}.`, failed: false };
  } catch (e) {
    return { line: `Could not save: ${isAppError(e) ? e.message : errorText(e)}`, failed: true };
  }
}

/** Copies `text` to the clipboard: the async API, else a hidden textarea (an iframe may lack the permission). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { 'aria-hidden': 'true', tabindex: '-1', class: 'export-copybuf' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      ta.remove();
    }
  }
}
