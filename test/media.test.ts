import test from 'node:test';
import assert from 'node:assert/strict';
import { sniffMedia } from '../src/media.ts';

function bytes(...parts: Array<number[] | string>): Uint8Array {
  const chunks = parts.map((part) =>
    typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part),
  );
  return Buffer.concat(chunks);
}

test('sniffs image formats from magic bytes', () => {
  assert.deepEqual(sniffMedia(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), {
    kind: 'image',
    mime: 'image/png',
    ext: 'png',
  });
  assert.deepEqual(sniffMedia(bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), {
    kind: 'image',
    mime: 'image/jpeg',
    ext: 'jpg',
  });
  assert.deepEqual(sniffMedia(bytes('II', [0x2a, 0x00], [0x08, 0x00])), {
    kind: 'image',
    mime: 'image/tiff',
    ext: 'tiff',
  });
  assert.deepEqual(sniffMedia(bytes('MM', [0x00, 0x2a], [0x00, 0x00])), {
    kind: 'image',
    mime: 'image/tiff',
    ext: 'tiff',
  });
  assert.deepEqual(sniffMedia(bytes('RIFF', [0x24, 0x00, 0x00, 0x00], 'WEBPVP8 ')), {
    kind: 'image',
    mime: 'image/webp',
    ext: 'webp',
  });
});

test('sniffs pdf from magic bytes', () => {
  assert.deepEqual(sniffMedia(bytes('%PDF-1.7\n', [0x25, 0xe2, 0xe3, 0xcf]))!.kind, 'pdf');
  assert.equal(sniffMedia(bytes('%PDF-1.4\n'))!.mime, 'application/pdf');
  assert.equal(sniffMedia(bytes('%PDF-1.4\n'))!.ext, 'pdf');
});

test('sniffs voice and audio formats from magic bytes', () => {
  const cases: Array<[string, Uint8Array, string]> = [
    ['wav', bytes('RIFF', [0x24, 0x00, 0x00, 0x00], 'WAVEfmt '), 'wav'],
    ['mp3-id3', bytes('ID3', [0x04, 0x00, 0x00, 0x00, 0x00, 0x00]), 'mp3'],
    ['mp3-sync', bytes([0xff, 0xfb, 0x90, 0x64]), 'mp3'],
    ['ogg', bytes('OggS', [0x00, 0x02, 0x00, 0x00]), 'ogg'],
    ['webm', bytes([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00]), 'webm'],
    ['m4a', bytes([0x00, 0x00, 0x00, 0x20], 'ftypM4A ', [0x00, 0x00]), 'm4a'],
    ['flac', bytes('fLaC', [0x00, 0x00, 0x00, 0x22]), 'flac'],
    ['aac-adts', bytes([0xff, 0xf1, 0x50, 0x80, 0x02]), 'aac'],
    ['aiff', bytes('FORM', [0x00, 0x00, 0x00, 0x10], 'AIFFCOMM'), 'aiff'],
    ['amr', bytes('#!AMR\n', [0x00, 0x00]), 'amr'],
  ];
  for (const [label, input, ext] of cases) {
    const sniffed = sniffMedia(input);
    assert.ok(sniffed, `${label} should be recognized`);
    assert.equal(sniffed.kind, 'voice', label);
    assert.equal(sniffed.ext, ext, label);
    assert.match(sniffed.mime, /^audio\//, label);
  }
});

test('rejects unrecognized, empty and plain-text bytes', () => {
  assert.equal(sniffMedia(new Uint8Array()), null);
  assert.equal(sniffMedia(bytes('ab')), null);
  assert.equal(sniffMedia(bytes('hello world, this is just text')), null);
  assert.equal(sniffMedia(bytes('<html><body>bill</body></html>')), null);
  assert.equal(sniffMedia(bytes('{"amount": 1240}')), null);
  assert.equal(sniffMedia(bytes('PK', [0x03, 0x04, 0x14, 0x00])), null);
  assert.equal(sniffMedia(bytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  // MPEG sync-looking prefix with reserved layer bits is not treated as MP3.
  assert.equal(sniffMedia(bytes([0xff, 0xe0, 0x00, 0x00])), null);
});
