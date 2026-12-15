/**
 * Pure-JS Standard ZIP Builder (Store method, UTF-8 filenames, CRC32)
 * Zero external dependencies, works completely offline in MV3 pages.
 */
(function (globalScope) {
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function dateToDos(date) {
    const d = date instanceof Date ? date : new Date();
    const year = Math.max(1980, d.getFullYear());
    const dosTime =
      ((d.getHours() & 0x1f) << 11) |
      ((d.getMinutes() & 0x3f) << 5) |
      ((d.getSeconds() >> 1) & 0x1f);
    const dosDate =
      (((year - 1980) & 0x7f) << 9) |
      (((d.getMonth() + 1) & 0x0f) << 5) |
      (d.getDate() & 0x1f);
    return { dosTime, dosDate };
  }

  class SimpleZip {
    constructor() {
      this.files = [];
      this.usedPaths = new Set();
    }

    /**
     * Add a text or Uint8Array file into the archive.
     * Automatically deduplicates colliding filenames.
     */
    addFile(rawPath, content, modifiedAt = new Date()) {
      const normalizedPath = this._dedupePath(
        String(rawPath || 'untitled.md').replace(/^\/+/, '').replace(/\\/g, '/')
      );
      const encoder = new TextEncoder();
      const data =
        content instanceof Uint8Array
          ? content
          : encoder.encode(String(content ?? ''));
      const nameBytes = encoder.encode(normalizedPath);
      const checksum = crc32(data);
      const { dosTime, dosDate } = dateToDos(modifiedAt);

      this.files.push({
        path: normalizedPath,
        nameBytes,
        data,
        crc: checksum,
        dosTime,
        dosDate
      });
      return normalizedPath;
    }

    _dedupePath(path) {
      if (!this.usedPaths.has(path.toLowerCase())) {
        this.usedPaths.add(path.toLowerCase());
        return path;
      }
      const dotIdx = path.lastIndexOf('.');
      const base = dotIdx > 0 ? path.slice(0, dotIdx) : path;
      const ext = dotIdx > 0 ? path.slice(dotIdx) : '';
      let counter = 2;
      while (this.usedPaths.has(`${base}_${counter}${ext}`.toLowerCase())) {
        counter++;
      }
      const unique = `${base}_${counter}${ext}`;
      this.usedPaths.add(unique.toLowerCase());
      return unique;
    }

    generateBlob() {
      const localParts = [];
      const centralParts = [];
      let offset = 0;

      for (const file of this.files) {
        const nameLen = file.nameBytes.length;
        const dataLen = file.data.length;

        // Local file header (30 bytes + filename)
        const localHeader = new ArrayBuffer(30);
        const lv = new DataView(localHeader);
        lv.setUint32(0, 0x04034b50, true); // signature
        lv.setUint16(4, 20, true);         // version needed (2.0)
        lv.setUint16(6, 0x0800, true);     // general purpose bit flag: UTF-8
        lv.setUint16(8, 0, true);          // compression: 0 (store)
        lv.setUint16(10, file.dosTime, true);
        lv.setUint16(12, file.dosDate, true);
        lv.setUint32(14, file.crc, true);
        lv.setUint32(18, dataLen, true);
        lv.setUint32(22, dataLen, true);
        lv.setUint16(26, nameLen, true);
        lv.setUint16(28, 0, true);         // extra len

        localParts.push(new Uint8Array(localHeader), file.nameBytes, file.data);

        // Central directory file header (46 bytes + filename)
        const centralHeader = new ArrayBuffer(46);
        const cv = new DataView(centralHeader);
        cv.setUint32(0, 0x02014b50, true); // signature
        cv.setUint16(4, 20, true);         // version made by
        cv.setUint16(6, 20, true);         // version needed
        cv.setUint16(8, 0x0800, true);     // UTF-8 flag
        cv.setUint16(10, 0, true);         // store
        cv.setUint16(12, file.dosTime, true);
        cv.setUint16(14, file.dosDate, true);
        cv.setUint32(16, file.crc, true);
        cv.setUint32(20, dataLen, true);
        cv.setUint32(24, dataLen, true);
        cv.setUint16(28, nameLen, true);
        cv.setUint16(30, 0, true);         // extra len
        cv.setUint16(32, 0, true);         // comment len
        cv.setUint16(34, 0, true);         // disk number
        cv.setUint16(36, 0, true);         // internal attrs
        cv.setUint32(38, 0, true);         // external attrs
        cv.setUint32(42, offset, true);    // local header offset

        centralParts.push(new Uint8Array(centralHeader), file.nameBytes);
        offset += 30 + nameLen + dataLen;
      }

      const centralSize = centralParts.reduce((sum, arr) => sum + arr.length, 0);
      const eocd = new ArrayBuffer(22);
      const ev = new DataView(eocd);
      ev.setUint32(0, 0x06054b50, true); // EOCD signature
      ev.setUint16(4, 0, true);
      ev.setUint16(6, 0, true);
      ev.setUint16(8, this.files.length, true);
      ev.setUint16(10, this.files.length, true);
      ev.setUint32(12, centralSize, true);
      ev.setUint32(16, offset, true);
      ev.setUint16(20, 0, true);

      return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], {
        type: 'application/zip'
      });
    }
  }

  globalScope.SimpleZip = SimpleZip;
})(typeof globalThis !== 'undefined' ? globalThis : window);
