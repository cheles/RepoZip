/*
 * RepoZip - minimal ZIP writer.
 *
 * Produces standard PKZIP archives (no ZIP64) and uses the platform's
 * CompressionStream('deflate-raw') for DEFLATE. Runs in content scripts,
 * extension pages and Node 18+.
 */
(function (root) {
  'use strict';

  const MAX_UINT16 = 0xffff;
  const MAX_UINT32 = 0xffffffff;
  const FLAG_UTF8 = 0x0800;
  const METHOD_STORE = 0;
  const METHOD_DEFLATE = 8;
  const VERSION_NEEDED = 20;
  const VERSION_MADE_BY_UNIX = (3 << 8) | VERSION_NEEDED;
  const DEFAULT_FILE_MODE = 0o100644;
  const textEncoder = new TextEncoder();

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  class ZipLimitError extends Error {
    constructor(message) {
      super(message);
      this.name = 'ZipLimitError';
    }
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function toDosDateTime(date) {
    const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
    return {
      time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
      date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    };
  }

  let deflateSupported;
  function canDeflate() {
    if (deflateSupported === undefined) {
      try {
        new CompressionStream('deflate-raw');
        deflateSupported = true;
      } catch {
        deflateSupported = false;
      }
    }
    return deflateSupported;
  }

  async function deflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function normalizeEntryName(name) {
    const clean = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = clean.split('/');
    if (!clean || segments.some((s) => s === '' || s === '.' || s === '..')) {
      throw new Error(`Invalid ZIP entry name: ${name}`);
    }
    return clean;
  }

  /**
   * Computes the CRC and optionally compresses data so the entry can later be
   * appended to a ZipWriter. Preparing entries concurrently and adding them in
   * a fixed order keeps archives deterministic.
   */
  async function prepareEntry(name, data, options = {}) {
    const entryName = normalizeEntryName(name);
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const nameBytes = textEncoder.encode(entryName);
    if (nameBytes.length > MAX_UINT16) throw new ZipLimitError(`File name is too long for ZIP: ${entryName}`);
    if (bytes.length >= MAX_UINT32) throw new ZipLimitError(`File is too large for ZIP (over 4 GB): ${entryName}`);

    let method = METHOD_STORE;
    let payload = bytes;
    if (options.compress !== false && bytes.length > 0 && canDeflate()) {
      const deflated = await deflateRaw(bytes);
      if (deflated.length < bytes.length) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    const { time, date } = toDosDateTime(options.date || new Date());
    return {
      name: entryName,
      nameBytes,
      crc: crc32(bytes),
      method,
      payload,
      size: bytes.length,
      compressedSize: payload.length,
      mode: options.mode || DEFAULT_FILE_MODE,
      time,
      date,
    };
  }

  class ZipWriter {
    constructor() {
      this.parts = [];
      this.records = [];
      this.offset = 0;
    }

    get count() {
      return this.records.length;
    }

    add(entry) {
      if (this.records.length >= MAX_UINT16) {
        throw new ZipLimitError('Too many files for a ZIP archive (limit is 65,535).');
      }
      const header = new Uint8Array(30 + entry.nameBytes.length);
      const view = new DataView(header.buffer);
      view.setUint32(0, 0x04034b50, true);
      view.setUint16(4, VERSION_NEEDED, true);
      view.setUint16(6, FLAG_UTF8, true);
      view.setUint16(8, entry.method, true);
      view.setUint16(10, entry.time, true);
      view.setUint16(12, entry.date, true);
      view.setUint32(14, entry.crc, true);
      view.setUint32(18, entry.compressedSize, true);
      view.setUint32(22, entry.size, true);
      view.setUint16(26, entry.nameBytes.length, true);
      view.setUint16(28, 0, true);
      header.set(entry.nameBytes, 30);

      const localOffset = this.offset;
      const nextOffset = localOffset + header.length + entry.compressedSize;
      if (nextOffset >= MAX_UINT32) throw new ZipLimitError('Archive is too large for ZIP (over 4 GB).');

      // Wrapping each entry in a Blob lets the browser move the bytes out of the JS heap.
      this.parts.push(new Blob([header, entry.payload]));
      this.offset = nextOffset;
      this.records.push({ entry, localOffset });
    }

    toBlob() {
      const central = [];
      let centralSize = 0;
      for (const { entry, localOffset } of this.records) {
        const record = new Uint8Array(46 + entry.nameBytes.length);
        const view = new DataView(record.buffer);
        view.setUint32(0, 0x02014b50, true);
        view.setUint16(4, VERSION_MADE_BY_UNIX, true);
        view.setUint16(6, VERSION_NEEDED, true);
        view.setUint16(8, FLAG_UTF8, true);
        view.setUint16(10, entry.method, true);
        view.setUint16(12, entry.time, true);
        view.setUint16(14, entry.date, true);
        view.setUint32(16, entry.crc, true);
        view.setUint32(20, entry.compressedSize, true);
        view.setUint32(24, entry.size, true);
        view.setUint16(28, entry.nameBytes.length, true);
        view.setUint16(30, 0, true);
        view.setUint16(32, 0, true);
        view.setUint16(34, 0, true);
        view.setUint16(36, 0, true);
        view.setUint32(38, ((entry.mode & 0xffff) << 16) >>> 0, true);
        view.setUint32(42, localOffset, true);
        record.set(entry.nameBytes, 46);
        central.push(record);
        centralSize += record.length;
      }
      if (this.offset + centralSize >= MAX_UINT32) throw new ZipLimitError('Archive is too large for ZIP (over 4 GB).');

      const end = new Uint8Array(22);
      const view = new DataView(end.buffer);
      view.setUint32(0, 0x06054b50, true);
      view.setUint16(8, this.records.length, true);
      view.setUint16(10, this.records.length, true);
      view.setUint32(12, centralSize, true);
      view.setUint32(16, this.offset, true);
      return new Blob([...this.parts, ...central, end], { type: 'application/zip' });
    }
  }

  const api = { crc32, prepareEntry, ZipWriter, ZipLimitError, canDeflate, normalizeEntryName };
  root.RepoZip = Object.assign(root.RepoZip || {}, { Zip: api });
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
