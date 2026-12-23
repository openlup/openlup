import { isRecord } from '../shared/offer.ts';

/** The POST response contains only an already-owned PDF, never a public ticket. */
export function downloadInvoice(value: unknown): void {
  if (!isRecord(value) || typeof value.contentType !== 'string' || !/^application\/pdf\s*(?:;|$)/iu.test(value.contentType) || typeof value.fileName !== 'string'
    || typeof value.base64 !== 'string') throw new TypeError('starter_invoice_download_invalid');
  const bytes = Uint8Array.from(atob(value.base64), character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: value.contentType }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = value.fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser its download task before releasing the local capability.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
