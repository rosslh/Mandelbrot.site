// Writes the files that exports are made of, byte by byte, so that no
// dependency is needed: the text chunks that make a saved PNG regenerable, and
// the NumPy array and ZIP archive of a raw-data export (issue #47).
//
// Everything is returned as parts for a Blob rather than joined up, since the
// data itself can be hundreds of megabytes.

type Bytes = Uint8Array<ArrayBuffer>;

// CRC-32 lookup table (IEEE polynomial, as used by ZIP and PNG).
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c;
});

function crc32(parts: Bytes[]): number {
  let crc = 0xffffffff;
  for (const bytes of parts) {
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function byteLength(parts: Bytes[]): number {
  return parts.reduce((sum, part) => sum + part.length, 0);
}

/** One byte per character: the formats here take ASCII or Latin-1. */
function encodeLatin1(text: string): Bytes {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

/** Packs little-endian unsigned integers, each given as [value, bytes]. */
function littleEndian(...fields: [number, number][]): Bytes {
  return Uint8Array.from(
    fields.flatMap(([value, size]) =>
      Array.from({ length: size }, (_, i) => Math.floor(value / 256 ** i)),
    ),
  );
}

// IEND, which ends every PNG, is always empty: a length, a type and a CRC.
const IEND_LENGTH = 12;

/** Adds tEXt chunks to a PNG, just before its end. oxipng keeps them, so they
 * survive the optional optimization pass. */
export function embedTextChunks(
  png: ArrayBuffer,
  entries: { keyword: string; text: string }[],
): Blob {
  const uint32 = (value: number) => littleEndian([value, 4]).reverse();
  const chunks = entries.flatMap(({ keyword, text }) => {
    const data = encodeLatin1(`${keyword}\0${text}`);
    const type = encodeLatin1("tEXt");
    return [uint32(data.length), type, data, uint32(crc32([type, data]))];
  });
  const end = png.byteLength - IEND_LENGTH;
  return new Blob([png.slice(0, end), ...chunks, png.slice(end)]);
}

/** A 2D float32 array as a NumPy `.npy` v1.0 file. `data` is row-major, so
 * `np.load(...)` yields an array indexable as `[y, x]`. */
export function encodeNpyFloat32(
  data: Float32Array<ArrayBuffer>,
  height: number,
  width: number,
): Bytes[] {
  // NumPy allows no other keys, so the view parameters go in their own file.
  const header = `{'descr': '<f4', 'fortran_order': False, 'shape': (${height}, ${width}), }`;
  // Padded so that the data starts at a multiple of 64 bytes, after the magic
  // string, version and header length (10 bytes) and a final newline.
  const length = Math.ceil((header.length + 11) / 64) * 64 - 10;
  return [
    encodeLatin1("\x93NUMPY\x01\x00"),
    littleEndian([length, 2]),
    encodeLatin1(`${header.padEnd(length - 1)}\n`),
    // Typed arrays are native-endian, which is little-endian on every platform
    // the app runs on.
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  ];
}

/** A ZIP archive of the given files, uncompressed: escape values compress
 * poorly anyway. */
export function buildZip(files: { name: string; data: Bytes[] }[]): Blob {
  const body: Bytes[] = [];
  const directory: Bytes[] = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBytes = encodeLatin1(name);
    const size = byteLength(data);
    // The fields that a file's own header and its directory entry share.
    const shared = littleEndian(
      [20, 2], // version needed to extract
      [0, 2], // flags
      [0, 2], // compression method: none
      [0, 4], // modification time and date
      [crc32(data), 4],
      [size, 4], // compressed size
      [size, 4], // uncompressed size
      [nameBytes.length, 2],
      [0, 2], // extra field length
    );
    directory.push(
      littleEndian([0x02014b50, 4], [20, 2]), // signature, version made by
      shared,
      // Comment length, disk number and attributes, then the header's offset.
      littleEndian([0, 10], [offset, 4]),
      nameBytes,
    );
    const entry = [littleEndian([0x04034b50, 4]), shared, nameBytes, ...data];
    body.push(...entry);
    offset += byteLength(entry);
  }

  const end = littleEndian(
    [0x06054b50, 4], // signature
    [0, 4], // disk numbers
    [files.length, 2], // entries on this disk
    [files.length, 2], // entries in all
    [byteLength(directory), 4],
    [offset, 4], // where the directory starts
    [0, 2], // comment length
  );
  return new Blob([...body, ...directory, end], { type: "application/zip" });
}
