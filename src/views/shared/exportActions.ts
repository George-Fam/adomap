import { errorText, isAppError, type Client } from '../../api/client';
import { h } from './dom';

type SaveTextFile = NonNullable<Client['saveTextFile']>;
type SavePdfFile = NonNullable<Client['savePdfFile']>;

let hostSave: SaveTextFile | null = null;
let hostSavePdf: SavePdfFile | null = null;

export function setHostFiles(client: Pick<Client, 'saveTextFile' | 'savePdfFile'>): void {
  hostSave = client.saveTextFile ? client.saveTextFile.bind(client) : null;
  hostSavePdf = client.savePdfFile ? client.savePdfFile.bind(client) : null;
}

// Tauri's WebView does not save downloaded Blobs, so desktop requires hostSave.
export function canDownload(): boolean {
  return hostSave !== null || !('__TAURI_INTERNALS__' in window);
}

export function downloadFile(name: string, content: BlobPart, mime: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const CANCELLED = 'Cancelled.';

export interface SaveOutcome {
  line: string;
  failed: boolean;
}

export async function saveText(
  name: string,
  mime: string,
  text: string,
  download: (name: string, text: string, mime: string) => void = downloadFile,
): Promise<SaveOutcome> {
  if (!hostSave) {
    download(name, text, mime);
    return { line: `Exported ${name}.`, failed: false };
  }
  return outcomeOf(hostSave(name, mime, text));
}

export async function savePdf(
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
  download: (name: string, content: BlobPart, mime: string) => void = downloadFile,
): Promise<SaveOutcome> {
  if (!hostSavePdf) {
    download(name, bytes, 'application/pdf');
    return { line: `Exported ${name}.`, failed: false };
  }
  return outcomeOf(hostSavePdf(name, bytes));
}

async function outcomeOf(saving: Promise<string | null>): Promise<SaveOutcome> {
  try {
    const saved = await saving;
    return { line: saved === null ? CANCELLED : `Saved ${saved}.`, failed: false };
  } catch (e) {
    return { line: `Could not save: ${isAppError(e) ? e.message : errorText(e)}`, failed: true };
  }
}

// Fallback to a hidden textarea because an iframe may lack clipboard-write permission.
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
