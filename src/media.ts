import type { InputKind } from './types.ts';

export interface SniffedMedia {
  kind: Extract<InputKind, 'voice' | 'image' | 'pdf'>;
  mime: string;
  ext: string;
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function ascii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Detect the media type strictly from the first bytes of a file. Client MIME
 * types and filenames are never trusted.
 */
export function sniffMedia(bytes: Uint8Array): SniffedMedia | null {
  if (bytes.length < 4) return null;

  // Images
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: 'image', mime: 'image/png', ext: 'png' };
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return { kind: 'image', mime: 'image/jpeg', ext: 'jpg' };
  }
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) {
    return { kind: 'image', mime: 'image/tiff', ext: 'tiff' };
  }
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) {
    return { kind: 'image', mime: 'image/webp', ext: 'webp' };
  }

  // PDF
  if (ascii(bytes, 0, '%PDF-')) {
    return { kind: 'pdf', mime: 'application/pdf', ext: 'pdf' };
  }

  // Voice / audio
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WAVE')) {
    return { kind: 'voice', mime: 'audio/wav', ext: 'wav' };
  }
  if (ascii(bytes, 0, 'ID3')) {
    return { kind: 'voice', mime: 'audio/mpeg', ext: 'mp3' };
  }
  // MPEG audio frame sync: 11 set bits with a non-zero layer field.
  if (bytes[0] === 0xff && bytes[1] !== undefined && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0) {
    return { kind: 'voice', mime: 'audio/mpeg', ext: 'mp3' };
  }
  // AAC ADTS: 12-bit sync 0xFFF, layer bits 00.
  if (bytes[0] === 0xff && bytes[1] !== undefined && (bytes[1] & 0xf6) === 0xf0) {
    return { kind: 'voice', mime: 'audio/aac', ext: 'aac' };
  }
  if (ascii(bytes, 0, 'OggS')) {
    return { kind: 'voice', mime: 'audio/ogg', ext: 'ogg' };
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { kind: 'voice', mime: 'audio/webm', ext: 'webm' };
  }
  if (ascii(bytes, 4, 'ftyp')) {
    return { kind: 'voice', mime: 'audio/mp4', ext: 'm4a' };
  }
  if (ascii(bytes, 0, 'fLaC')) {
    return { kind: 'voice', mime: 'audio/flac', ext: 'flac' };
  }
  if (ascii(bytes, 0, 'FORM') && ascii(bytes, 8, 'AIFF')) {
    return { kind: 'voice', mime: 'audio/aiff', ext: 'aiff' };
  }
  if (ascii(bytes, 0, '#!AMR')) {
    return { kind: 'voice', mime: 'audio/amr', ext: 'amr' };
  }

  return null;
}
