/** UTF-8 safe base64 helpers used by PTY streaming (pty.output / pty.input / pty.attach). */

const encoder = new TextEncoder();

export function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function utf8ToB64(text: string): string {
  return bytesToB64(encoder.encode(text));
}

export function b64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64ToUtf8(b64: string): string {
  return new TextDecoder().decode(b64ToBytes(b64));
}
