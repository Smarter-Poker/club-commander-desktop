'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const brotherQl = require('../src/brotherQlPrinter');

function listenServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Helper to construct a valid RFC 8010 IPP Get-Printer-Attributes response buffer.
 */
function buildMockIppResponse({
  statusCode = 0x0000,
  mediaReady = [],
  mediaColReady = [],
  mediaDefault = [],
  stateReasons = ['none'],
  model = 'Brother QL-820NWB',
} = {}) {
  const encodeAttr = (tag, name, value) => {
    const nBuf = Buffer.from(name, 'utf8');
    const vBuf = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const out = Buffer.alloc(1 + 2 + nBuf.length + 2 + vBuf.length);
    let p = 0;
    out[p++] = tag;
    out.writeUInt16BE(nBuf.length, p); p += 2;
    nBuf.copy(out, p); p += nBuf.length;
    out.writeUInt16BE(vBuf.length, p); p += 2;
    vBuf.copy(out, p);
    return out;
  };
  const encodeInt = (v) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(v, 0);
    return b;
  };
  const encodeRange = (min, max) => {
    const b = Buffer.alloc(8);
    b.writeInt32BE(min, 0);
    b.writeInt32BE(max, 4);
    return b;
  };

  const parts = [];
  const header = Buffer.alloc(8);
  header[0] = 0x01;
  header[1] = 0x01;
  header.writeUInt16BE(statusCode, 2);
  header.writeUInt32BE(1, 4);
  parts.push(header);

  // Operation attributes group
  parts.push(Buffer.from([0x01]));
  parts.push(encodeAttr(0x47, 'attributes-charset', 'utf-8'));
  parts.push(encodeAttr(0x48, 'attributes-natural-language', 'en'));

  // Printer attributes group
  parts.push(Buffer.from([0x04]));
  if (model) {
    parts.push(encodeAttr(0x41, 'printer-make-and-model', model));
  }
  mediaReady.forEach((val, idx) => {
    parts.push(encodeAttr(0x44, idx === 0 ? 'media-ready' : '', val));
  });
  mediaColReady.forEach((col, idx) => {
    parts.push(encodeAttr(0x34, idx === 0 ? 'media-col-ready' : '', Buffer.alloc(0)));
    if (col.mediaSize) {
      parts.push(encodeAttr(0x4a, '', 'media-size'));
      parts.push(encodeAttr(0x34, '', Buffer.alloc(0)));
      if (col.mediaSize.xDimension !== undefined) {
        parts.push(encodeAttr(0x4a, '', 'x-dimension'));
        parts.push(encodeAttr(0x21, '', encodeInt(col.mediaSize.xDimension)));
      }
      if (col.mediaSize.yDimension !== undefined) {
        parts.push(encodeAttr(0x4a, '', 'y-dimension'));
        if (typeof col.mediaSize.yDimension === 'object') {
          parts.push(encodeAttr(0x33, '', encodeRange(col.mediaSize.yDimension.min, col.mediaSize.yDimension.max)));
        } else {
          parts.push(encodeAttr(0x21, '', encodeInt(col.mediaSize.yDimension)));
        }
      }
      parts.push(encodeAttr(0x37, '', Buffer.alloc(0)));
    }
    if (col.mediaType) {
      parts.push(encodeAttr(0x4a, '', 'media-type'));
      parts.push(encodeAttr(0x44, '', col.mediaType));
    }
    parts.push(encodeAttr(0x37, '', Buffer.alloc(0)));
  });
  mediaDefault.forEach((val, idx) => {
    parts.push(encodeAttr(0x44, idx === 0 ? 'media-default' : '', val));
  });
  stateReasons.forEach((val, idx) => {
    parts.push(encodeAttr(0x44, idx === 0 ? 'printer-state-reasons' : '', val));
  });

  // End of attributes tag
  parts.push(Buffer.from([0x03]));
  return Buffer.concat(parts);
}

test('encodeBrotherQlRaster produces exact Brother QL-820NWB 400-byte invalidate, 0xC6 ESC i z, 35-dot continuous margin, M 00 uncompressed mode, 90-byte raster lines, and 0x1A terminator', () => {
  assert.equal(brotherQl.BROTHER_QL_INVALIDATE_BYTES, 400);
  assert.equal(brotherQl.BROTHER_QL_CONTINUOUS_MIN_MARGIN_DOTS, 35);

  const heightDots = 4;
  const bitmap = Buffer.alloc(heightDots * 90, 0x00);
  // Row 0: alternating pattern, Row 3: solid black
  bitmap[0] = 0xaa;
  bitmap[89] = 0x55;
  bitmap.fill(0xff, 3 * 90, 4 * 90);

  const encoded = brotherQl.encodeBrotherQlRaster({
    bitmapBytes: bitmap,
    widthDots: 720,
    heightDots,
  });

  assert.equal(encoded.ok, true);
  assert.equal(encoded.rasterLines, 4);
  assert.equal(encoded.widthDots, 720);
  assert.equal(encoded.copies, 1);

  const buf = encoded.bytes;
  // Exact total byte count: 400 invalidate + 2 ESC@ + 4 ESC i a 01 + 32 page header + 4*93 lines + 1 terminator
  assert.equal(buf.length, 400 + 2 + 4 + 32 + heightDots * 93 + 1);

  // 1. 400-byte invalidate (all 0x00)
  for (let i = 0; i < 400; i += 1) {
    assert.equal(buf[i], 0x00, `invalidate byte ${i} should be 0x00`);
  }

  let off = 400;
  // 2. ESC @ init (1B 40)
  assert.deepEqual([...buf.subarray(off, off + 2)], [0x1b, 0x40]);
  off += 2;

  // 3. ESC i a 01 raster mode
  assert.deepEqual([...buf.subarray(off, off + 4)], [0x1b, 0x69, 0x61, 0x01]);
  off += 4;

  // 4. ESC i z 62mm continuous media header with 0xC6 valid flags and UInt32LE raster line count
  assert.deepEqual([...buf.subarray(off, off + 7)], [0x1b, 0x69, 0x7a, 0xc6, 0x0a, 0x3e, 0x00]);
  assert.equal(buf.readUInt32LE(off + 7), heightDots);
  assert.deepEqual([...buf.subarray(off + 11, off + 13)], [0x00, 0x00]);
  off += 13;

  // 5. ESC i M 40 (auto-cut)
  assert.deepEqual([...buf.subarray(off, off + 4)], [0x1b, 0x69, 0x4d, 0x40]);
  off += 4;

  // 6. ESC i A 01 (cut every 1 page)
  assert.deepEqual([...buf.subarray(off, off + 4)], [0x1b, 0x69, 0x41, 0x01]);
  off += 4;

  // 7. ESC i K 08 (cut at end)
  assert.deepEqual([...buf.subarray(off, off + 4)], [0x1b, 0x69, 0x4b, 0x08]);
  off += 4;

  // 8. ESC i d 23 00 (35-dot / 3mm continuous tape minimum margin)
  assert.deepEqual([...buf.subarray(off, off + 5)], [0x1b, 0x69, 0x64, 0x23, 0x00]);
  off += 5;

  // 9. M 00 (explicit uncompressed raster mode)
  assert.deepEqual([...buf.subarray(off, off + 2)], [0x4d, 0x00]);
  off += 2;

  // 10. 90-byte raster rows: g 00 5a <90 bytes>
  for (let row = 0; row < heightDots; row += 1) {
    assert.deepEqual([...buf.subarray(off, off + 3)], [0x67, 0x00, 0x5a], `row ${row} prefix`);
    const rowData = buf.subarray(off + 3, off + 93);
    assert.equal(rowData.length, 90);
    if (row === 0) {
      assert.equal(rowData[0], 0xaa);
      assert.equal(rowData[89], 0x55);
    }
    if (row === 3) {
      assert.equal(rowData.every((b) => b === 0xff), true);
    }
    off += 93;
  }

  // 11. 0x1A print-and-cut terminator
  assert.equal(buf[off], 0x1a);
  assert.equal(off + 1, buf.length);
});

test('encodeBrotherQlRaster enforces 35-dot minimum margin on continuous tape and keeps 0 default for die-cut labels', () => {
  const row = Buffer.alloc(90, 0x00);

  // Continuous tape (0x0A) with marginDots: 0 is clamped up to 35 (0x23 0x00)
  const contZero = brotherQl.encodeBrotherQlRaster({
    bitmapBytes: row,
    widthDots: 720,
    heightDots: 1,
    mediaType: 0x0a,
    marginDots: 0,
  });
  assert.equal(contZero.ok, true);
  const marginOff = 400 + 2 + 4 + 13 + 4 + 4 + 4;
  assert.deepEqual([...contZero.bytes.subarray(marginOff, marginOff + 5)], [0x1b, 0x69, 0x64, 0x23, 0x00]);

  // Continuous tape with marginDots: 100 preserves 100 (0x64 0x00)
  const contLarger = brotherQl.encodeBrotherQlRaster({
    bitmapBytes: row,
    widthDots: 720,
    heightDots: 1,
    mediaType: 0x0a,
    marginDots: 100,
  });
  assert.equal(contLarger.ok, true);
  assert.deepEqual([...contLarger.bytes.subarray(marginOff, marginOff + 5)], [0x1b, 0x69, 0x64, 0x64, 0x00]);

  // Die-cut labels (0x0B) default to 0 margin (0x00 0x00) and allow small margins < 35
  const dieCutDefault = brotherQl.encodeBrotherQlRaster({
    bitmapBytes: row,
    widthDots: 720,
    heightDots: 1,
    mediaType: 0x0b,
  });
  assert.equal(dieCutDefault.ok, true);
  assert.deepEqual([...dieCutDefault.bytes.subarray(marginOff, marginOff + 5)], [0x1b, 0x69, 0x64, 0x00, 0x00]);

  const dieCutSmall = brotherQl.encodeBrotherQlRaster({
    bitmapBytes: row,
    widthDots: 720,
    heightDots: 1,
    mediaType: 0x0b,
    marginDots: 12,
  });
  assert.equal(dieCutSmall.ok, true);
  assert.deepEqual([...dieCutSmall.bytes.subarray(marginOff, marginOff + 5)], [0x1b, 0x69, 0x64, 0x0c, 0x00]);
});

test('encodeBrotherQlRaster supports multi-copy jobs with 0x0C page separators, clamping to 1..5, and horizontal mirroring', () => {
  const row = Buffer.alloc(90, 0x00);
  row[0] = 0x80; // Leftmost bit (dot 0)

  const mirrored = brotherQl.encodeBrotherQlRaster({
    bitmapBytes: row,
    widthDots: 720,
    heightDots: 1,
    mirrorX: true,
    copies: 9, // clamped to 5
  });
  assert.equal(mirrored.ok, true);
  assert.equal(mirrored.copies, 5);

  const pageSize = 32 + 93 + 1; // 126 bytes per page
  const page0Start = 406;
  // Page 0 starting-page byte is 0x00 and ends with 0x0C
  assert.equal(mirrored.bytes[page0Start + 11], 0x00);
  assert.equal(mirrored.bytes[page0Start + pageSize - 1], 0x0c);
  // Mirrored dot 0 moves to dot 719 (byte 89, bit 0 = 0x01)
  assert.equal(mirrored.bytes[page0Start + 32 + 3 + 0], 0x00);
  assert.equal(mirrored.bytes[page0Start + 32 + 3 + 89], 0x01);

  // Page 1 starting-page byte is 0x01
  assert.equal(mirrored.bytes[page0Start + pageSize + 11], 0x01);
  // Final page (page 4) ends with 0x1A
  assert.equal(mirrored.bytes[mirrored.bytes.length - 1], 0x1a);
});

test('encodeBrotherQlRaster centers narrower bitmaps (e.g. 696 dots) inside the 720-dot head', () => {
  const widthDots = 696; // 87 bytes
  const bitmap = Buffer.alloc(87, 0xff);
  const encoded = brotherQl.encodeBrotherQlRaster({
    bitmapBytes: bitmap,
    widthDots,
    heightDots: 1,
  });
  assert.equal(encoded.ok, true);
  const rowData = encoded.bytes.subarray(406 + 32 + 3, 406 + 32 + 93);
  // 12 left padding dots = 1 full zero byte + 4 zero bits (0x0F)
  assert.equal(rowData[0], 0x00);
  assert.equal(rowData[1], 0x0f);
  assert.equal(rowData[88], 0xf0);
  assert.equal(rowData[89], 0x00);
});

test('validateBrotherQlPayload defaults mirrorX=true in raw bitmap mode and enforces strict RFC 4648 base64 validation', () => {
  const row = Buffer.alloc(90, 0x00);
  row[0] = 0x80; // Leftmost bit (dot 0)

  // Raw bitmap mode defaults mirrorX=true (dot 0 -> dot 719, byte 89 bit 0 = 0x01)
  const defaultMirrored = brotherQl.validateBrotherQlPayload({
    host: '192.168.1.71',
    bitmapBase64: row.toString('base64'),
    widthDots: 720,
    heightDots: 1,
  });
  assert.equal(defaultMirrored.ok, true);
  assert.equal(defaultMirrored.mode, 'bitmap');
  const rowStart = 406 + 32 + 3;
  assert.equal(defaultMirrored.bytes[rowStart + 0], 0x00);
  assert.equal(defaultMirrored.bytes[rowStart + 89], 0x01);

  // Explicit mirrorX=false preserves raw byte order
  const unmirrored = brotherQl.validateBrotherQlPayload({
    host: '192.168.1.71',
    bitmapBase64: row.toString('base64'),
    widthDots: 720,
    heightDots: 1,
    mirrorX: false,
  });
  assert.equal(unmirrored.ok, true);
  assert.equal(unmirrored.bytes[rowStart + 0], 0x80);
  assert.equal(unmirrored.bytes[rowStart + 89], 0x00);

  // Strict RFC 4648 base64 rejects garbage and malformed padding
  for (const badB64 of ['not!valid!base64', '12345', '====', 'A===', 'AA=A', '###$$$%%%']) {
    const res = brotherQl.validateBrotherQlPayload({
      host: '192.168.1.71',
      bitmapBase64: badB64,
      widthDots: 720,
      heightDots: 1,
    });
    assert.equal(res.ok, false, `malformed base64 "${badB64}" must be rejected`);
    assert.match(res.error, /Invalid Base64/i);
  }
});

test('generateQrMatrix produces valid ISO/IEC 18004 finder patterns and timing patterns across versions', () => {
  const qrShort = brotherQl.generateQrMatrix('MBR-1042');
  assert.equal(qrShort.version, 1);
  assert.equal(qrShort.size, 21);
  // Top-left 7x7 finder outer ring and center 3x3
  assert.equal(qrShort.modules[0], 1);
  assert.equal(qrShort.modules[3 * 21 + 3], 1);
  assert.equal(qrShort.modules[1 * 21 + 1], 0);
  // Dark module at (4*version + 9, 8) = (13, 8)
  assert.equal(qrShort.modules[13 * 21 + 8], 1);

  const qrUrl = brotherQl.generateQrMatrix('https://smarter.poker/commander/m/abc12345-6789');
  assert.equal(qrUrl.version, 3);
  assert.equal(qrUrl.size, 29);
  assert.equal(qrUrl.modules[(29 - 8) * 29 + 8], 1);

  // Version 5-L (up to 106 bytes) and Version 6-L (up to 134 bytes, 2 interleaved EC blocks)
  const qrV5 = brotherQl.generateQrMatrix('https://commander.smarter.poker/m/' + 'a'.repeat(56)); // 90 bytes
  assert.equal(qrV5.version, 5);
  assert.equal(qrV5.size, 37);
  assert.equal(qrV5.modules[(37 - 8) * 37 + 8], 1);
  assert.equal(qrV5.modules[30 * 37 + 30], 1); // V5 alignment center

  const qrV6 = brotherQl.generateQrMatrix('https://commander.smarter.poker/m/' + 'b'.repeat(100)); // 134 bytes exact
  assert.equal(qrV6.version, 6);
  assert.equal(qrV6.size, 41);
  assert.equal(qrV6.modules[(41 - 8) * 41 + 8], 1);
  assert.equal(qrV6.modules[34 * 41 + 34], 1); // V6 alignment center

  // Over-capacity QR payload (> 134 bytes) must throw, never silently truncate
  assert.throws(
    () => brotherQl.generateQrMatrix('x'.repeat(135)),
    /QR Payload Exceeds Maximum Supported Length/
  );
  const stickerTooLongQr = brotherQl.renderMemberStickerBitmap({
    memberName: 'Alex Rivera',
    clubName: 'Austin Poker House',
    qrCode: 'https://commander.smarter.poker/m/' + 'z'.repeat(110),
  });
  assert.equal(stickerTooLongQr.ok, false);
  assert.match(stickerTooLongQr.error, /QR Payload Exceeds Maximum Supported Length/);
});

test('renderMemberStickerBitmap renders crisp 720x567 light and dark stickers with QR codes', () => {
  const light = brotherQl.renderMemberStickerBitmap({
    memberName: 'Daniel Bekavac',
    clubName: 'Smarter Poker Club',
    tier: 'VIP Founder',
    memberNumber: 'MBR-00421',
    qrCode: 'https://smarter.poker/m/00421',
    theme: 'light',
  });
  assert.equal(light.ok, true);
  assert.equal(light.widthDots, 720);
  assert.equal(light.heightDots, 567);
  assert.equal(light.bitmapBytes.length, 90 * 567);
  assert.equal(light.theme, 'light');

  const dark = brotherQl.renderMemberStickerBitmap({
    memberName: 'Daniel Bekavac',
    clubName: 'Smarter Poker Club',
    tier: 'VIP Founder',
    memberNumber: 'MBR-00421',
    qrCode: 'https://smarter.poker/m/00421',
    theme: 'dark',
  });
  assert.equal(dark.ok, true);
  assert.equal(dark.theme, 'dark');

  // Count dark ink pixels: dark theme has substantially more inked pixels than light theme
  const countBits = (buf) => {
    let total = 0;
    for (let i = 0; i < buf.length; i += 1) {
      let v = buf[i];
      while (v) { total += v & 1; v >>= 1; }
    }
    return total;
  };
  const lightInk = countBits(light.bitmapBytes);
  const darkInk = countBits(dark.bitmapBytes);
  assert.ok(lightInk > 10000, `light sticker should have visible ink (${lightInk})`);
  assert.ok(darkInk > lightInk * 1.5, `dark sticker (${darkInk}) should have more ink than light (${lightInk})`);

  // Missing all text fields rejected
  assert.equal(brotherQl.renderMemberStickerBitmap({ theme: 'light' }).ok, false);
});

test('renderMemberStickerBitmap prevents tier/club overflow, preserves unobstructed 4-module white QR quiet zone, and supports density', () => {
  const getPixel = (buf, x, y) => (buf[y * 90 + (x >> 3)] >> (7 - (x & 7))) & 1;

  for (const theme of ['light', 'dark']) {
    const res = brotherQl.renderMemberStickerBitmap({
      memberName: 'Alexandria Montgomery',
      clubName: 'SMARTER POKER CHAMPIONSHIP CARD HOUSE AUSTIN TEXAS',
      tier: 'ULTRA PLATINUM EXECUTIVE FOUNDER VIP',
      memberNumber: 'MBR-99999999999999',
      qrCode: 'https://smarter.poker/m/00421',
      theme,
    });
    assert.equal(res.ok, true);
    assert.equal(res.density, 'normal');

    // Club name must never overflow past the right border (x >= 700 is outside cardW=680 + marginX=20)
    for (let y = 14; y < 105; y += 1) {
      for (let x = 700; x < 720; x += 1) {
        assert.equal(getPixel(res.bitmapBytes, x, y), 0, `header overflow at (${x}, ${y}) in ${theme}`);
      }
    }

    // Recompute QR box geometry for V2 ('https://smarter.poker/m/00421' = 29 bytes -> size 25, quietModules=4, modulePx=7, qrBoxPx=231)
    const qrSize = 25;
    const quietModules = 4;
    const modulePx = 7;
    const qrBoxPx = modulePx * (qrSize + quietModules * 2); // 231
    const qrX = 20 + 680 - qrBoxPx - 20; // 449
    const bodyTop = 14 + 4 + 82 + 22; // 122
    const bodyHeight = (14 + 539 - 18) - bodyTop; // 413
    const qrY = bodyTop + Math.floor((bodyHeight - qrBoxPx) / 2); // 213

    // Verify all 4 sides of the 4-module quiet zone are completely unobstructed white (no 2px black strokeRect, no tier text bleed)
    const quietPx = quietModules * modulePx; // 28px
    for (let x = qrX; x < qrX + qrBoxPx; x += 1) {
      for (let dy = 0; dy < quietPx; dy += 1) {
        assert.equal(getPixel(res.bitmapBytes, x, qrY + dy), 0, `top quiet zone obstructed at (${x}, ${qrY + dy}) in ${theme}`);
        assert.equal(getPixel(res.bitmapBytes, x, qrY + qrBoxPx - 1 - dy), 0, `bottom quiet zone obstructed at (${x}, ${qrY + qrBoxPx - 1 - dy}) in ${theme}`);
      }
    }
    for (let y = qrY; y < qrY + qrBoxPx; y += 1) {
      for (let dx = 0; dx < quietPx; dx += 1) {
        assert.equal(getPixel(res.bitmapBytes, qrX + dx, y), 0, `left quiet zone obstructed at (${qrX + dx}, ${y}) in ${theme}`);
        assert.equal(getPixel(res.bitmapBytes, qrX + qrBoxPx - 1 - dx, y), 0, `right quiet zone obstructed at (${qrX + qrBoxPx - 1 - dx}, ${y}) in ${theme}`);
      }
    }
  }

  // Density modes ('crisp' < 'normal' < 'bold' ink weight) and invalid density rejection
  const countBits = (buf) => {
    let total = 0;
    for (let i = 0; i < buf.length; i += 1) {
      let v = buf[i];
      while (v) { total += v & 1; v >>= 1; }
    }
    return total;
  };
  const base = { memberName: 'Daniel Bekavac', clubName: 'Smarter Poker', tier: 'VIP', memberNumber: 'MBR-100', theme: 'light' };
  const crisp = brotherQl.renderMemberStickerBitmap({ ...base, density: 'crisp' });
  const normal = brotherQl.renderMemberStickerBitmap({ ...base, density: 'normal' });
  const bold = brotherQl.renderMemberStickerBitmap({ ...base, density: 'bold' });
  assert.equal(crisp.ok, true);
  assert.equal(crisp.density, 'crisp');
  assert.equal(normal.ok, true);
  assert.equal(normal.density, 'normal');
  assert.equal(bold.ok, true);
  assert.equal(bold.density, 'bold');
  assert.ok(countBits(bold.bitmapBytes) > countBits(crisp.bitmapBytes), 'bold density should have more ink than crisp');

  const badDensity = brotherQl.renderMemberStickerBitmap({ ...base, density: 'ultra-heavy' });
  assert.equal(badDensity.ok, false);
});

test('parseBrotherMediaReady classifies 62mm continuous, 29mm wrong width, 62mm die-cut, and empty roll accurately', () => {
  const ok62 = brotherQl.parseBrotherMediaReady(['roll_max_62x3000mm'], ['none']);
  assert.equal(ok62.loadedWidthMm, 62);
  assert.equal(ok62.isContinuousRoll, true);
  assert.equal(ok62.is62mm, true);
  assert.equal(ok62.warning, null);

  const ok62Zero = brotherQl.parseBrotherMediaReady(['om_62x0mm_62x0mm'], ['none']);
  assert.equal(ok62Zero.loadedWidthMm, 62);
  assert.equal(ok62Zero.isContinuousRoll, true);
  assert.equal(ok62Zero.is62mm, true);
  assert.equal(ok62Zero.warning, null);

  const wrong29 = brotherQl.parseBrotherMediaReady(['om_29x90mm_29x90mm'], ['none']);
  assert.equal(wrong29.loadedWidthMm, 29);
  assert.equal(wrong29.isContinuousRoll, false);
  assert.equal(wrong29.is62mm, false);
  assert.match(wrong29.warning, /29mm/);
  assert.match(wrong29.warning, /62mm/);

  const wrong29Roll = brotherQl.parseBrotherMediaReady(['roll_current_29x3000mm'], ['none']);
  assert.equal(wrong29Roll.loadedWidthMm, 29);
  assert.equal(wrong29Roll.isContinuousRoll, true);
  assert.equal(wrong29Roll.is62mm, false);
  assert.match(wrong29Roll.warning, /29mm/);

  const dieCut62 = brotherQl.parseBrotherMediaReady(['om_62x29mm_62x29mm'], ['none']);
  assert.equal(dieCut62.loadedWidthMm, 62);
  assert.equal(dieCut62.isContinuousRoll, false);
  assert.equal(dieCut62.is62mm, true);
  assert.match(dieCut62.warning, /Die-Cut/i);

  const emptyRoll = brotherQl.parseBrotherMediaReady([], ['media-empty-error']);
  assert.equal(emptyRoll.loadedWidthMm, null);
  assert.equal(emptyRoll.is62mm, false);
  assert.match(emptyRoll.warning, /No Tape Roll/i);

  // mediaEmpty MUST force is62mm=false even if stale media-ready reports 62mm
  const stale62Empty = brotherQl.parseBrotherMediaReady(['roll_max_62x3000mm'], ['media-empty-warning']);
  assert.equal(stale62Empty.loadedWidthMm, 62);
  assert.equal(stale62Empty.is62mm, false);
  assert.match(stale62Empty.warning, /No Tape Roll/i);

  // US-imperial 2.4in (=61mm) passes 62mm +/- 1mm tolerance
  const usImperial = brotherQl.parseBrotherMediaReady(['oe_2.4x118in'], ['none']);
  assert.equal(usImperial.loadedWidthMm, 61);
  assert.equal(usImperial.isContinuousRoll, true);
  assert.equal(usImperial.is62mm, true);
  assert.equal(usImperial.warning, null);

  // media-default fallback must NOT emit a false Die-Cut warning when media-ready was absent
  const defaultFallback = brotherQl.parseBrotherMediaReady(['om_62x29mm_62x29mm'], ['none'], { fromMediaDefault: true });
  assert.equal(defaultFallback.loadedWidthMm, 62);
  assert.equal(defaultFallback.loadedLengthMm, 29);
  assert.equal(defaultFallback.is62mm, true);
  assert.equal(defaultFallback.warning, null);
});

test('probeBrotherRollStatus and printBrotherQl refuse public, loopback, and metadata hosts without test overrides', async () => {
  for (const badHost of ['127.0.0.1', '8.8.8.8', '169.254.169.254', 'printer.local', '']) {
    const roll = await brotherQl.probeBrotherRollStatus({ host: badHost });
    assert.equal(roll.ok, false, `roll probe should refuse ${badHost}`);
    const printed = await brotherQl.printBrotherQl({
      host: badHost,
      memberName: 'Test Player',
      clubName: 'Test Club',
    });
    assert.equal(printed.ok, false, `print should refuse ${badHost}`);
    assert.equal(printed.printed, false);
  }
});

test('End-to-end IPP roll probe + TCP 9100 Brother QL print round-trip on loopback mock servers', async () => {
  let receivedIppRequest = null;
  let currentMediaReady = ['roll_max_62x3000mm'];

  const ippServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedIppRequest = {
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks),
      };
      const ippResp = buildMockIppResponse({
        mediaReady: currentMediaReady,
        model: 'Brother QL-820NWB',
      });
      res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': ippResp.length });
      res.end(ippResp);
    });
  });

  const tcpChunks = [];
  const tcpServer = net.createServer((socket) => {
    socket.on('data', (chunk) => tcpChunks.push(chunk));
    socket.on('end', () => socket.end());
  });

  const ippPort = await listenServer(ippServer);
  const tcpPort = await listenServer(tcpServer);

  try {
    const testOpts = {
      _allowLoopbackForTest: true,
      _allowAnyPortForTest: true,
      _ippPortForTest: ippPort,
    };

    // 1. IPP probe reports 62mm continuous roll healthy (and requests media-col-ready)
    const status62 = await brotherQl.probeBrotherRollStatus({ host: '127.0.0.1' }, testOpts);
    assert.equal(status62.ok, true);
    assert.equal(status62.loadedWidthMm, 62);
    assert.equal(status62.loadedLengthMm, 3000);
    assert.equal(status62.isContinuousRoll, true);
    assert.equal(status62.is62mm, true);
    assert.equal(status62.warning, null);
    assert.equal(status62.printerModel, 'Brother QL-820NWB');
    assert.deepEqual(status62.mediaReady, ['roll_max_62x3000mm']);
    assert.equal(receivedIppRequest.method, 'POST');
    assert.equal(receivedIppRequest.url, '/ipp/print');
    assert.equal(receivedIppRequest.contentType, 'application/ipp');
    assert.equal(receivedIppRequest.body.readUInt16BE(2), 0x000b); // Get-Printer-Attributes
    assert.equal(receivedIppRequest.body.includes(Buffer.from('media-col-ready', 'utf8')), true);

    // 2. IPP probe warns immediately when 29mm tape is loaded
    currentMediaReady = ['om_29x90mm_29x90mm'];
    const status29 = await brotherQl.probeBrotherRollStatus({ host: '127.0.0.1' }, testOpts);
    assert.equal(status29.ok, true);
    assert.equal(status29.loadedWidthMm, 29);
    assert.equal(status29.loadedLengthMm, 90);
    assert.equal(status29.is62mm, false);
    assert.match(status29.warning, /29mm/);

    // 3. Structured sticker print over TCP 9100 delivers valid Brother QL ESC i raster stream
    const printRes = await brotherQl.printBrotherQl(
      {
        host: '127.0.0.1',
        port: tcpPort,
        memberName: 'Alex Rivera',
        clubName: 'Austin Poker House',
        tier: 'Platinum',
        memberNumber: 'APH-9021',
        qrCode: 'https://smarter.poker/m/APH-9021',
        theme: 'light',
        copies: 1,
      },
      testOpts
    );
    assert.equal(printRes.ok, true);
    assert.equal(printRes.printed, true);
    assert.equal(printRes.mode, 'sticker');
    assert.equal(printRes.rasterLines, 567);
    assert.equal(printRes.copies, 1);

    await new Promise((r) => setTimeout(r, 30));
    const received = Buffer.concat(tcpChunks);
    assert.equal(received.length, 439 + 567 * 93);
    assert.deepEqual([...received.subarray(400, 406)], [0x1b, 0x40, 0x1b, 0x69, 0x61, 0x01]);
    assert.equal(received[received.length - 1], 0x1a);
  } finally {
    await Promise.all([closeServer(ippServer), closeServer(tcpServer)]);
  }
});

test('probeBrotherRollStatus supports media-col-ready x-dimension fallback, suppresses false media-default die-cut warning, aborts oversized responses, and enforces hard wall-clock timeout', async () => {
  let mode = 'media-col-ready';
  const ippServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'media-col-ready') {
        const ippResp = buildMockIppResponse({
          mediaReady: [],
          mediaColReady: [{ mediaSize: { xDimension: 6200, yDimension: { min: 1270, max: 100000 } }, mediaType: 'continuous' }],
          model: 'Brother QL-820NWB',
        });
        res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': ippResp.length });
        res.end(ippResp);
        return;
      }
      if (mode === 'media-default-only') {
        const ippResp = buildMockIppResponse({
          mediaReady: [],
          mediaDefault: ['om_62x29mm_62x29mm'],
          model: 'Brother QL-820NWB',
        });
        res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': ippResp.length });
        res.end(ippResp);
        return;
      }
      if (mode === 'oversized') {
        res.writeHead(200, { 'Content-Type': 'application/ipp' });
        res.write(Buffer.alloc(brotherQl.MAX_IPP_RESPONSE_BYTES + 1024, 0x41));
        res.end();
        return;
      }
      if (mode === 'trickle') {
        res.writeHead(200, { 'Content-Type': 'application/ipp' });
        const interval = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(interval);
            return;
          }
          res.write(Buffer.from([0x00]));
        }, 25);
        res.on('close', () => clearInterval(interval));
      }
    });
  });

  const ippPort = await listenServer(ippServer);
  const testOpts = { _allowLoopbackForTest: true, _allowAnyPortForTest: true, _ippPortForTest: ippPort };

  try {
    // 1. media-col-ready x-dimension fallback (6200 -> 62mm continuous)
    mode = 'media-col-ready';
    const colStatus = await brotherQl.probeBrotherRollStatus({ host: '127.0.0.1' }, testOpts);
    assert.equal(colStatus.ok, true);
    assert.equal(colStatus.loadedWidthMm, 62);
    assert.equal(colStatus.loadedLengthMm, 0);
    assert.equal(colStatus.isContinuousRoll, true);
    assert.equal(colStatus.is62mm, true);
    assert.equal(colStatus.warning, null);

    // 2. media-default fallback suppresses false Die-Cut 62mm warning
    mode = 'media-default-only';
    const defaultStatus = await brotherQl.probeBrotherRollStatus({ host: '127.0.0.1' }, testOpts);
    assert.equal(defaultStatus.ok, true);
    assert.equal(defaultStatus.loadedWidthMm, 62);
    assert.equal(defaultStatus.loadedLengthMm, 29);
    assert.equal(defaultStatus.is62mm, true);
    assert.equal(defaultStatus.warning, null);

    // 3. Oversized response (>= MAX_IPP_RESPONSE_BYTES) aborted via req.destroy()
    mode = 'oversized';
    const oversizedStatus = await brotherQl.probeBrotherRollStatus({ host: '127.0.0.1' }, testOpts);
    assert.equal(oversizedStatus.ok, false);
    assert.equal(oversizedStatus.loadedLengthMm, null);
    assert.match(oversizedStatus.error, /Maximum Size Limit/i);

    // 4. Hard wall-clock timeout stops a continuously trickling server
    mode = 'trickle';
    const started = Date.now();
    const trickleStatus = await brotherQl.probeBrotherRollStatus(
      { host: '127.0.0.1' },
      { ...testOpts, timeoutMs: 120 }
    );
    const elapsed = Date.now() - started;
    assert.equal(trickleStatus.ok, false);
    assert.match(trickleStatus.error, /Timed Out/i);
    assert.ok(elapsed < 600, `hardTimer should abort trickling server promptly (took ${elapsed}ms)`);
  } finally {
    await closeServer(ippServer);
  }
});
