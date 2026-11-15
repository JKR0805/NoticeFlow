export interface DetectedType {
  mime: 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/webp' | 'audio/ogg';
  ext: 'pdf' | 'png' | 'jpg' | 'webp' | 'ogg';
}

/** Identify a file by its signature, never by extension or client-supplied MIME type. */
export function sniffFileType(buf: Buffer): DetectedType | null {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { mime: 'application/pdf', ext: 'pdf' };
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'OggS') {
    return { mime: 'audio/ogg', ext: 'ogg' }; // Telegram voice notes; the upload route does not accept audio
  }
  return null;
}
