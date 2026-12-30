/*! رضوان — سازندهٔ ZIP سبک (فقط ذخیرهٔ بدون فشرده‌سازی، بدون وابستگی بیرونی)
   در برنامهٔ دسکتاپ و پنل وب برای «خروجی کامل جلسه با فایل‌ها» استفاده می‌شود:
     RezvanZip.build([{ name: 'a.txt', data: Uint8Array | string }, ...]) → Uint8Array
   نام فایل‌ها UTF-8 هستند (پرچم 0x0800) و ساختار ZIP استاندارد است. */
(function (root) {
  'use strict';

  var CRC_TABLE = null;
  function crcTable() {
    if (CRC_TABLE) return CRC_TABLE;
    CRC_TABLE = new Int32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[n] = c;
    }
    return CRC_TABLE;
  }
  function crc32(bytes) {
    var t = crcTable(), c = -1;
    for (var i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }
  function utf8(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(str));
    var s = unescape(encodeURIComponent(String(str))), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function toBytes(data) {
    if (data == null) return new Uint8Array(0);
    if (data instanceof Uint8Array) return data;
    if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return new Uint8Array(data);
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (typeof data === 'string') return utf8(data);
    if (Array.isArray(data)) return Uint8Array.from(data);
    return utf8(String(data));
  }
  function dosDateTime(d) {
    d = d || new Date();
    var year = d.getFullYear();
    if (year < 1980) year = 1980;
    var time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
    var date = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
    return { time: time, date: date };
  }
  function writeU16(buf, off, v) { buf[off] = v & 0xFF; buf[off + 1] = (v >>> 8) & 0xFF; }
  function writeU32(buf, off, v) {
    buf[off] = v & 0xFF; buf[off + 1] = (v >>> 8) & 0xFF;
    buf[off + 2] = (v >>> 16) & 0xFF; buf[off + 3] = (v >>> 24) & 0xFF;
  }

  /* نام امن داخل آرشیو: بدون مسیر مطلق و بدون کاراکترهای کنترلی */
  function safeName(name) {
    var s = String(name == null ? '' : name).replace(/\\/g, '/').replace(/^\/+/, '');
    s = s.replace(/[\x00-\x1f<>:"|?*]/g, '-').replace(/\/{2,}/g, '/');
    if (!s || /(^|\/)\.\.(\/|$)/.test(s)) s = 'file';
    return s.slice(0, 180);
  }

  function build(entries) {
    var list = (entries || []).map(function (e) {
      var name = safeName(e && e.name);
      var data = toBytes(e && e.data);
      return { name: name, nameBytes: utf8(name), data: data, crc: crc32(data) };
    });
    var dt = dosDateTime(new Date());
    var total = 0, cdSize = 0;
    list.forEach(function (f) {
      f.offset = total;
      total += 30 + f.nameBytes.length + f.data.length;
      cdSize += 46 + f.nameBytes.length;
    });
    var out = new Uint8Array(total + cdSize + 22);
    var pos = 0;
    list.forEach(function (f) {
      writeU32(out, pos, 0x04034b50);
      writeU16(out, pos + 4, 20);          /* version needed */
      writeU16(out, pos + 6, 0x0800);      /* UTF-8 names */
      writeU16(out, pos + 8, 0);           /* store */
      writeU16(out, pos + 10, dt.time);
      writeU16(out, pos + 12, dt.date);
      writeU32(out, pos + 14, f.crc);
      writeU32(out, pos + 18, f.data.length);
      writeU32(out, pos + 22, f.data.length);
      writeU16(out, pos + 26, f.nameBytes.length);
      writeU16(out, pos + 28, 0);
      out.set(f.nameBytes, pos + 30);
      out.set(f.data, pos + 30 + f.nameBytes.length);
      pos += 30 + f.nameBytes.length + f.data.length;
    });
    var cdStart = pos;
    list.forEach(function (f) {
      writeU32(out, pos, 0x02014b50);
      writeU16(out, pos + 4, 20);          /* version made by */
      writeU16(out, pos + 6, 20);
      writeU16(out, pos + 8, 0x0800);
      writeU16(out, pos + 10, 0);
      writeU16(out, pos + 12, dt.time);
      writeU16(out, pos + 14, dt.date);
      writeU32(out, pos + 16, f.crc);
      writeU32(out, pos + 20, f.data.length);
      writeU32(out, pos + 24, f.data.length);
      writeU16(out, pos + 28, f.nameBytes.length);
      writeU16(out, pos + 30, 0);
      writeU16(out, pos + 32, 0);
      writeU16(out, pos + 34, 0);
      writeU16(out, pos + 36, 0);
      writeU32(out, pos + 38, 0);
      writeU32(out, pos + 42, f.offset);
      out.set(f.nameBytes, pos + 46);
      pos += 46 + f.nameBytes.length;
    });
    writeU32(out, pos, 0x06054b50);
    writeU16(out, pos + 4, 0);
    writeU16(out, pos + 6, 0);
    writeU16(out, pos + 8, list.length);
    writeU16(out, pos + 10, list.length);
    writeU32(out, pos + 12, cdSize);
    writeU32(out, pos + 16, cdStart);
    writeU16(out, pos + 20, 0);
    return out;
  }

  var API = { build: build, crc32: crc32 };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.RezvanZip = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
