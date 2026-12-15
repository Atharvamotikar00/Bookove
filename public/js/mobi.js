/**
 * Minimal, dependency-free MOBI / PalmDOC text extractor for in-browser reading.
 *
 * Supports uncompressed (compression 1) and PalmDOC LZ77 (compression 2)
 * records, which covers the vast majority of .mobi / .prc books. Returns
 * plain text, or throws if the file isn't a readable MOBI.
 */
(function (global) {
  'use strict';

  function u16(buf, off) {
    return (buf[off] << 8) | buf[off + 1];
  }
  function u32(buf, off) {
    return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
  }

  function palmDocDecompress(data) {
    const out = [];
    let i = 0;
    while (i < data.length) {
      const c = data[i++];
      if (c === 0) {
        out.push(0);
      } else if (c <= 8) {
        for (let j = 0; j < c && i < data.length; j++) out.push(data[i++]);
      } else if (c <= 0x7f) {
        out.push(c);
      } else if (c <= 0xbf) {
        if (i >= data.length) break;
        const c2 = data[i++];
        const pair = ((c << 8) | c2) & 0x3fff;
        const dist = pair >> 3;
        const len = (pair & 7) + 3;
        if (dist === 0) continue;
        for (let j = 0; j < len; j++) {
          const idx = out.length - dist;
          out.push(idx >= 0 ? out[idx] : 0);
        }
      } else {
        out.push(32);
        out.push(c ^ 0x80);
      }
    }
    return out;
  }

  // Strip per-record trailing "extra data" entries announced in the MOBI header.
  function trimTrailing(bytes, flags) {
    let end = bytes.length;
    if (flags & 0x1) {
      if (end < 1) return bytes;
      end -= (bytes[end - 1] & 0x3) + 1;
    }
    for (let bit = 1; bit <= 14 && end > 0; bit++) {
      if (!(flags & (1 << bit))) continue;
      let val = 0;
      let shift = 0;
      let pos = end - 1;
      while (pos >= 0 && shift < 28) {
        const b = bytes[pos--];
        val |= (b & 0x7f) << shift;
        shift += 7;
        if (!(b & 0x80)) break;
      }
      // The decoded value is the total size of that trailing entry (including
      // the size bytes we just consumed).
      end = Math.max(0, pos + 1 - val);
    }
    return end >= bytes.length ? bytes : bytes.subarray(0, end);
  }

  function htmlToText(html) {
    const pre = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section)>/gi, '\n');
    let text;
    try {
      const doc = new DOMParser().parseFromString(pre, 'text/html');
      text = doc.body ? doc.body.textContent || '' : pre.replace(/<[^>]+>/g, '');
    } catch (_) {
      text = pre.replace(/<[^>]+>/g, '');
    }
    return text
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function decode(bytes, encodingCode) {
    let enc = 'utf-8';
    if (encodingCode === 1252) enc = 'windows-1252';
    else if (encodingCode === 65001) enc = 'utf-8';
    try {
      return new TextDecoder(enc).decode(bytes);
    } catch (_) {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }

  function parseMobiToText(arrayBuffer) {
    const buf = new Uint8Array(arrayBuffer);
    if (buf.length < 80) throw new Error('File is too small to be a MOBI book.');

    const type = String.fromCharCode(buf[60], buf[61], buf[62], buf[63]);
    const creator = String.fromCharCode(buf[64], buf[65], buf[66], buf[67]);
    if (type !== 'BOOK' || creator !== 'MOBI') {
      throw new Error('Not a MOBI/PRC file.');
    }

    const numRecords = u16(buf, 76);
    if (numRecords < 2) throw new Error('MOBI file has no text records.');
    const rec0Off = u32(buf, 78);

    const compression = u16(buf, rec0Off);
    const textLength = u32(buf, rec0Off + 4);
    const textRecordCount = Math.min(u16(buf, rec0Off + 8), numRecords - 1);
    const encryption = u16(buf, rec0Off + 12);

    if (encryption !== 0) throw new Error('This MOBI file is encrypted (DRM) and cannot be read.');
    if (compression !== 1 && compression !== 2) {
      throw new Error('This MOBI file uses an unsupported compression (HUFF/CDIC).');
    }

    let extraFlags = 0;
    let encodingCode = 1252;
    if (String.fromCharCode(buf[rec0Off + 16], buf[rec0Off + 17], buf[rec0Off + 18], buf[rec0Off + 19]) === 'MOBI') {
      encodingCode = u32(buf, rec0Off + 16 + 12);
      const flagsOff = rec0Off + 16 + 0xf2;
      if (flagsOff + 2 <= buf.length) extraFlags = u16(buf, flagsOff);
    }

    const chunks = [];
    let total = 0;
    for (let i = 0; i < textRecordCount; i++) {
      const start = u32(buf, 78 + (i + 1) * 8);
      const end = i + 2 < numRecords ? u32(buf, 78 + (i + 2) * 8) : buf.length;
      if (start >= end || end > buf.length) continue;
      let raw = buf.subarray(start, end);
      if (extraFlags) raw = trimTrailing(raw, extraFlags);
      const bytes = compression === 2 ? palmDocDecompress(raw) : Array.from(raw);
      chunks.push(bytes);
      total += bytes.length;
      if (total >= textLength) break;
    }

    const all = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
      const sliceEnd = Math.min(chunk.length, textLength - pos);
      if (sliceEnd <= 0) break;
      all.set(chunk.length === sliceEnd ? chunk : chunk.subarray(0, sliceEnd), pos);
      pos += sliceEnd;
    }

    const text = htmlToText(decode(all.subarray(0, pos), encodingCode));
    if (!text) throw new Error('No readable text found in this MOBI file.');
    return text;
  }

  global.parseMobiToText = parseMobiToText;
})(window);
