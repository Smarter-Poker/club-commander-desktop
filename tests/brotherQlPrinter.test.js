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
function buildMockIppResponse({ statusCode = 0x0000, mediaReady = [], mediaDefault = [], stateReasons = ['none'], model = 'Brother QL-820NWB' } = {}) {
  const encodeAttr = (tag, name, value) => {
    const nBuf = Buffer.from(name, 'utf8');
    const vBuf = Buffer.from(value, 'utf8');
    const out = Buffer.alloc(1 + 2 + nBuf.length + 2 + vBuf.length);
    let p = 0;
    out[p++] = tag;
    out.writeUInt16BE(nBuf.length, p); p += 2;
    nBuf.copy(out, p); p += nBuf.length;
    out.writeUInt16BE(vBuf.length, p); p += 2;
    vBuf.copy(out, p);
    return out;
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

test('encodeBrotherQlRaster produces exact Brother QL-820NWB ESC i header, 90-byte raster lines, auto-cut, and 0x1A terminator', () => {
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
  // Exact total byte count: 200 invalidate + 2 ESC@ + 4 ESC i a 01 + 30 page header + 4*93 lines + 1 terminator
  assert.equal(buf.length, 200 + 2 + 4 + 30 + heightDots * 93 + 1);

  // 1. 200-byte invalidate (all 0x00)
  for (let i = 0; i < 200; i += 1) {
    assert.equal(buf[i], 0x00, `invalidate byte ${i} should be 0x00`);
  }

  let off = 200;
  // 2. ESC @ init (1B 40)
  assert.deepEqual([...buf.subarray(off, off + 2)], [0x1b, 0x40]);
  off += 2;

  // 3. ESC i a 01 raster mode
  assert.deepEqual([...buf.subarray(off, off + 4)], [0x1b, 0x69, 0x61, 0x01]);
  off += 4;

  // 4. ESC i z 62mm continuous media header with UInt32LE raster line count
  assert.deepEqual([...buf.subarray(off, off + 7)], [0x1b, 0x69, 0x7a, 0x86, 0x0a, 0x3e, 0x00]);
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

  // 8. ESC i d 00 00 (zero margin)
  assert.deepEqual([...buf.subarray(off, off + 5)], [0x1b, 0x69, 0x64, 0x00, 0x00]);
  off += 5;

  // 9. 90-byte raster rows: g 00 5a <90 bytes>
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

  // 10. 0x1A print-and-cut terminator
  assert.equal(buf[off], 0x1a);
  assert.equal(off + 1, buf.length);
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

  const pageSize = 30 + 93 + 1; // 124 bytes per page
  const page0Start = 206;
  // Page 0 starting-page byte is 0x00 and ends with 0x0C
  assert.equal(mirrored.bytes[page0Start + 11], 0x00);
  assert.equal(mirrored.bytes[page0Start + pageSize - 1], 0x0c);
  // Mirrored dot 0 moves to dot 719 (byte 89, bit 0 = 0x01)
  assert.equal(mirrored.bytes[page0Start + 30 + 3 + 0], 0x00);
  assert.equal(mirrored.bytes[page0Start + 30 + 3 + 89], 0x01);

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
  const rowData = encoded.bytes.subarray(206 + 30 + 3, 206 + 30 + 93);
  // 12 left padding dots = 1 full zero byte + 4 zero bits (0x0F)
  assert.equal(rowData[0], 0x00);
  assert.equal(rowData[1], 0x0f);
  assert.equal(rowData[88], 0xf0);
  assert.equal(rowData[89], 0x00);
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

    // 1. IPP probe reports 62mm continuous roll healthy
    const status62 = await brotherQl.probeBrotherRollStatus({ host: '127.0.0.1' }, testOpts);
    assert.equal(status62.ok, true);
    assert.equal(status62.loadedWidthMm, 62);
    assert.equal(status62.isContinuousRoll, true);
    assert.equal(status62.is62mm, true);
    assert.equal(status62.warning, null);
    assert.equal(status62.printerModel, 'Brother QL-820NWB');
    assert.deepEqual(status62.mediaReady, ['roll_max_62x3000mm']);
    assert.equal(receivedIppRequest.method, 'POST');
    assert.equal(receivedIppRequest.url, '/ipp/print');
    assert.equal(receivedIppRequest.contentType, 'application/ipp');
    assert.equal(receivedIppRequest.body.readUInt16BE(2), 0x000b); // Get-Printer-Attributes

    // 2. IPP probe warns immediately when 29mm tape is loaded
    currentMediaReady = ['om_29x90mm_29x90mm'];
    const status29 = await brotherQl.probeBrotherRollStatus({ host: '127.0.0.1' }, testOpts);
    assert.equal(status29.ok, true);
    assert.equal(status29.loadedWidthMm, 29);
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
    assert.equal(received.length, 237 + 567 * 93);
    assert.deepEqual([...received.subarray(200, 206)], [0x1b, 0x40, 0x1b, 0x69, 0x61, 0x01]);
    assert.equal(received[received.length - 1], 0x1a);
  } finally {
    await Promise.all([closeServer(ippServer), closeServer(tcpServer)]);
  }
});
