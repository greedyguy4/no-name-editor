// Where the renderer finds the media it needs. The app keeps its media in one place (media.ts) and the
// background render worker keeps its own copy; both plug in here so the renderer doesn't care which it is.
import type { MediaRef } from '../core/types';

export interface RTLite {
  ref: MediaRef;
  file: Blob;
  proxyBlob?: Blob;
  bitmap?: ImageBitmap;
  lut?: { n: number; data: Uint8Array };
}
let source: (id: string) => RTLite | undefined = () => undefined;
export function setRTSource(f: (id: string) => RTLite | undefined) { source = f; }
export const getRT = (id: string) => source(id);
export const hasRT = (id: string) => !!source(id);
