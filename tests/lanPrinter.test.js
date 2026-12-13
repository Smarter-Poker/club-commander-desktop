'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const dgram = require('node:dgram');
const lanPrinter = require('../src/lanPrinter');

function listenServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

test('isPrivateLanIpv4 accepts RFC1918 LAN addresses and rejects public, loopback, metadata, and malformed hosts', () => {
  for (const good of ['192.168.1.50', '192.168.0.1', '192.168.255.254', '10.0.0.5', '10.255.255.254', '172.16.0.10', '172.31.255.254']) {
    assert.equal(lanPrinter.isPrivateLanIpv4(good), true, `should allow ${good}`);
  }
  for (const bad of [
    '',
    null,
    undefined,
    'localhost',
    'printer.local',
    '127.0.0.1',
    '127.0.0.2',
    '169.254.169.254',
    '8.8.8.8',
    '1.1.1.1',
    '172.15.0.1',
    '172.32.0.1',
    '192.168.1.0',
    '192.168.1.255',
    '10.0.0.0',
    '10.255.255.255',
    '192.168.01.50',
    '192.168.1.50:9100',
    '::1',
    'fe80::1',
    '999.168.1.1',
  ]) {
    assert.equal(lanPrinter.isPrivateLanIpv4(bad), false, `should reject ${String(bad)}`);
  }
});

test('normalizePrinterPort restricts ports to 9100..9109 by default', () => {
  assert.equal(lanPrinter.normalizePrinterPort(undefined), 9100);
  assert.equal(lanPrinter.normalizePrinterPort(''), 9100);
  assert.equal(lanPrinter.normalizePrinterPort(9100), 9100);
  assert.equal(lanPrinter.normalizePrinterPort('9109'), 9109);
  for (const bad of [0, 22, 80, 443, 631, 9099, 9110, 65535, 9100.5, 'abc', NaN]) {
    assert.equal(lanPrinter.normalizePrinterPort(bad), null, `should reject port ${String(bad)}`);
  }
});

test('normalizePayloadBytes accepts valid byte buffers/arrays and rejects empty, invalid, or oversized payloads', () => {
  const fromUint8 = lanPrinter.normalizePayloadBytes(new Uint8Array([0x1b, 0x2a, 0x72, 0x52]));
  assert.ok(Buffer.isBuffer(fromUint8));
  assert.deepEqual([...fromUint8], [0x1b, 0x2a, 0x72, 0x52]);

  const fromArray = lanPrinter.normalizePayloadBytes([0x1b, 0x40, 0x0a]);
  assert.ok(Buffer.isBuffer(fromArray));
  assert.deepEqual([...fromArray], [0x1b, 0x40, 0x0a]);

  assert.equal(lanPrinter.normalizePayloadBytes([]), null);
  assert.equal(lanPrinter.normalizePayloadBytes(new Uint8Array(0)), null);
  assert.equal(lanPrinter.normalizePayloadBytes([256]), null);
  assert.equal(lanPrinter.normalizePayloadBytes([-1]), null);
  assert.equal(lanPrinter.normalizePayloadBytes('raw string'), null);
  assert.equal(
    lanPrinter.normalizePayloadBytes(new Uint8Array(lanPrinter.MAX_RAW_PAYLOAD_BYTES + 1)),
    null
  );
});

test('identifyLanPrinterBanner recognizes Star TSP100III LAN/Wi-Fi models, ESC/POS thermal printers, and excludes office printers', () => {
  const starLan = lanPrinter.identifyLanPrinterBanner('<title>TSP143IIILAN Web Configuration</title>', '192.168.1.50', 9100);
  assert.equal(starLan.name, 'Star TSP100III (TSP143IIILAN)');
  assert.equal(starLan.protocol, 'star-graphic');
  assert.equal(starLan.isStarTsp100, true);
  assert.equal(starLan.isThermalReceiptPrinter, true);

  const starWifi = lanPrinter.identifyLanPrinterBanner('<html><h1>Star Micronics TSP143IIIW</h1></html>', '192.168.1.51', 9100);
  assert.equal(starWifi.name, 'Star TSP100III (TSP143IIIW)');
  assert.equal(starWifi.protocol, 'star-graphic');
  assert.equal(starWifi.isStarTsp100, true);

  const starGeneric = lanPrinter.identifyLanPrinterBanner('Server: StarPRNT Network Utility', '192.168.1.52', 9100);
  assert.equal(starGeneric.protocol, 'star-graphic');
  assert.equal(starGeneric.isStarTsp100, true);

  const epson = lanPrinter.identifyLanPrinterBanner('<title>EPSON TM-T88V</title>', '192.168.1.60', 9100);
  assert.equal(epson.name, 'Epson TM-T88V');
  assert.equal(epson.protocol, 'escpos');
  assert.equal(epson.isStarTsp100, false);
  assert.equal(epson.isThermalReceiptPrinter, true);

  const hp = lanPrinter.identifyLanPrinterBanner('<title>HP Color LaserJet CP4520</title>', '192.168.1.70', 9100);
  assert.equal(hp.isStarTsp100, false);
  assert.equal(hp.isThermalReceiptPrinter, false);

  const brother = lanPrinter.identifyLanPrinterBanner('<title>Brother QL-820NWB</title>', '192.168.1.71', 9100);
  assert.equal(brother.isThermalReceiptPrinter, false);

  // Brother QL-820NWB returns debut/1.30 + /general/status.html + Direct IP access is not allowed (without saying "Brother")
  const brotherDebut = lanPrinter.identifyLanPrinterBanner('debut/1.30  /general/status.html\nDirect IP access is not allowed', '192.168.0.210', 9100);
  assert.equal(brotherDebut.manufacturer, 'Brother');
  assert.equal(brotherDebut.isStarTsp100, false);
  assert.equal(brotherDebut.isThermalReceiptPrinter, false);

  const unknown = lanPrinter.identifyLanPrinterBanner('', '192.168.1.80', 9100);
  assert.equal(unknown.name, 'LAN Thermal Printer (192.168.1.80)');
  assert.equal(unknown.protocol, 'escpos');
  assert.equal(unknown.isThermalReceiptPrinter, true);
});

test('probeLanPrinter and sendRawToLanPrinter refuse loopback and non-9100 ports without test overrides', async () => {
  const probeLoopback = await lanPrinter.probeLanPrinter({ host: '127.0.0.1', port: 9100 });
  assert.equal(probeLoopback.ok, false);

  const probeMetadata = await lanPrinter.probeLanPrinter({ host: '169.254.169.254', port: 9100 });
  assert.equal(probeMetadata.ok, false);

  const probeBadPort = await lanPrinter.probeLanPrinter({ host: '192.168.1.50', port: 80 });
  assert.equal(probeBadPort.ok, false);

  const sendPublic = await lanPrinter.sendRawToLanPrinter({
    host: '8.8.8.8',
    port: 9100,
    bytes: new Uint8Array([0x1b, 0x40]),
  });
  assert.equal(sendPublic.ok, false);
  assert.equal(sendPublic.printed, false);
});

test('End-to-end TCP + HTTP round-trip: probes Star TSP143IIILAN (following same-host redirect), discovers it, and delivers exact Star Graphic Mode bytes', async () => {
  const receivedChunks = [];
  const tcpServer = net.createServer((socket) => {
    socket.on('data', (chunk) => receivedChunks.push(chunk));
    socket.on('end', () => socket.end());
  });
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(302, { Location: '/index.htm', Server: 'Star-HTTP/1.0' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>TSP143IIILAN</title></head><body>Star Micronics Network Utility</body></html>');
  });

  const tcpPort = await listenServer(tcpServer);
  const httpPort = await listenServer(httpServer);
  try {
    const testOpts = {
      _allowLoopbackForTest: true,
      _allowAnyPortForTest: true,
      _httpBannerPortForTest: httpPort,
      port: tcpPort,
    };

    const probeResult = await lanPrinter.probeLanPrinter({ host: '127.0.0.1', port: tcpPort }, testOpts);
    assert.equal(probeResult.ok, true);
    assert.equal(probeResult.reachable, true);
    assert.equal(probeResult.printer.name, 'Star TSP100III (TSP143IIILAN)');
    assert.equal(probeResult.printer.protocol, 'star-graphic');
    assert.equal(probeResult.printer.isStarTsp100, true);

    const discoverResult = await lanPrinter.discoverLanPrinters({
      ...testOpts,
      _explicitHostsForTest: ['127.0.0.1'],
      _skipUdpForTest: true,
    });
    assert.equal(discoverResult.ok, true);
    assert.equal(discoverResult.printers.length, 1);
    assert.equal(discoverResult.printers[0].model, 'TSP143IIILAN');

    // Star Graphic Mode sample bytes: ESC * r R ... ESC FF 04 ESC * r B
    const starGraphicBytes = new Uint8Array([
      0x1b, 0x2a, 0x72, 0x52,
      0x1b, 0x2a, 0x72, 0x41,
      0x62, 0x02, 0x00, 0xff, 0xaa,
      0x1b, 0x0c, 0x04,
      0x1b, 0x2a, 0x72, 0x42,
    ]);
    const sendResult = await lanPrinter.sendRawToLanPrinter(
      { host: '127.0.0.1', port: tcpPort, bytes: starGraphicBytes },
      testOpts
    );
    assert.equal(sendResult.ok, true);
    assert.equal(sendResult.printed, true);
    assert.equal(sendResult.bytesWritten, starGraphicBytes.length);

    // Wait briefly for server socket 'end' flush before comparing received bytes.
    await new Promise((r) => setTimeout(r, 30));
    const received = Buffer.concat(receivedChunks);
    assert.deepEqual([...received], [...starGraphicBytes]);
  } finally {
    await Promise.all([closeServer(tcpServer), closeServer(httpServer)]);
  }
});

test('localLanSubnets extracts private /24 subnets and ignores loopback, link-local, and public interfaces', () => {
  const subnets = lanPrinter.localLanSubnets({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [
      { address: '192.168.1.24', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
    ],
    utun0: [{ address: '169.254.10.2', family: 'IPv4', internal: false }],
    eth1: [{ address: '203.0.113.5', family: 'IPv4', internal: false }],
    en1: [{ address: '10.20.30.40', family: 'IPv4', internal: false }],
  });
  assert.deepEqual(subnets, [
    { prefix: '192.168.1', selfAddress: '192.168.1.24' },
    { prefix: '10.20.30', selfAddress: '10.20.30.40' },
  ]);
});

test('normalizePrivateSubnetPrefix accepts RFC1918 /24 prefixes and rejects public/loopback/link-local inputs', () => {
  assert.equal(lanPrinter.normalizePrivateSubnetPrefix('10.1.10'), '10.1.10');
  assert.equal(lanPrinter.normalizePrivateSubnetPrefix('10.1.10.0/24'), '10.1.10');
  assert.equal(lanPrinter.normalizePrivateSubnetPrefix('192.168.0.50'), '192.168.0');
  assert.equal(lanPrinter.normalizePrivateSubnetPrefix('172.16.4'), '172.16.4');
  for (const bad of ['', '127.0.0', '169.254.169', '8.8.8', '172.32.0', 'evil.local', '192.168.01']) {
    assert.equal(lanPrinter.normalizePrivateSubnetPrefix(bad), null, `should reject ${bad}`);
  }
});

test('discoverStarUdpPrinters parses Star STR_BCAST replies on UDP discovery socket', async () => {
  const udpServer = dgram.createSocket('udp4');
  const udpPort = await new Promise((resolve, reject) => {
    udpServer.once('error', reject);
    udpServer.bind(0, '127.0.0.1', () => {
      udpServer.removeListener('error', reject);
      resolve(udpServer.address().port);
    });
  });

  udpServer.on('message', (msg, rinfo) => {
    if (msg.toString('ascii', 0, 9) === 'STR_BCAST') {
      const reply = Buffer.from('STR_BCAST\x00TSP143IIILAN\x00Star Micronics\x00');
      udpServer.send(reply, rinfo.port, rinfo.address);
    }
  });

  try {
    const found = await lanPrinter.discoverStarUdpPrinters(['127.0.0.1'], {
      _allowLoopbackForTest: true,
      _udpPortForTest: udpPort,
      udpTimeoutMs: 250,
    });
    assert.equal(found.has('127.0.0.1'), true);
    assert.match(found.get('127.0.0.1'), /TSP143IIILAN/);
  } finally {
    await new Promise((resolve) => udpServer.close(() => resolve()));
  }
});

test('sanitizeSystemPrinterList sorts Star TSP100III first and excludes office/label printers from thermal auto-pick', () => {
  const list = lanPrinter.sanitizeSystemPrinterList([
    { name: 'Brother_QL_820NWB', displayName: 'Brother QL-820NWB', isDefault: true, status: 0 },
    { name: 'Canon_TS7700_series', displayName: 'Canon TS7700 series', isDefault: false, status: 0 },
    { name: 'Star_TSP143III', displayName: 'Star TSP100III (TSP143IIILAN)', isDefault: false, status: 0 },
    { name: 'Epson_TM_T88V', displayName: 'Epson TM-T88V', isDefault: false, status: 0 },
  ]);
  assert.equal(list.length, 4);
  assert.equal(list[0].name, 'Star_TSP143III');
  assert.equal(list[0].isStarTsp100, true);
  assert.equal(list[0].isThermalReceiptPrinter, true);
  assert.equal(list[1].name, 'Epson_TM_T88V');
  assert.equal(list[1].isThermalReceiptPrinter, true);
  assert.equal(list[2].name, 'Brother_QL_820NWB');
  assert.equal(list[2].isThermalReceiptPrinter, false);
});

test('validateSilentPrintPayload enforces non-empty HTML, 512 KiB ceiling, clean deviceName, optional pageSizeMicrons, and clamped copies', () => {
  const minimal = lanPrinter.validateSilentPrintPayload({ html: '<html><body>OK</body></html>' });
  assert.equal(minimal.ok, true);
  assert.equal(minimal.deviceName, '');
  assert.equal(minimal.pageSizeMicrons, null);
  assert.equal(minimal.copies, 1);

  const withDevice = lanPrinter.validateSilentPrintPayload({ html: '<html></html>', deviceName: 'Star TSP100III' });
  assert.equal(withDevice.ok, true);
  assert.equal(withDevice.deviceName, 'Star TSP100III');
  assert.equal(withDevice.pageSizeMicrons, null);
  assert.equal(withDevice.copies, 1);

  const brother62x48 = lanPrinter.validateSilentPrintPayload({
    html: '<html><body>Sticker</body></html>',
    deviceName: 'Brother_QL_820NWB',
    pageSizeMicrons: { width: 62000, height: 48000 },
    copies: 3,
  });
  assert.equal(brother62x48.ok, true);
  assert.deepEqual(brother62x48.pageSizeMicrons, { width: 62000, height: 48000 });
  assert.equal(brother62x48.copies, 3);

  const cr80Clamped = lanPrinter.validateSilentPrintPayload({
    html: '<html><body>Badge</body></html>',
    pageSizeMicrons: { width: 86000, height: 54000 },
    copies: 12,
  });
  assert.equal(cr80Clamped.ok, true);
  assert.deepEqual(cr80Clamped.pageSizeMicrons, { width: 86000, height: 54000 });
  assert.equal(cr80Clamped.copies, 5);

  const lowCopiesClamped = lanPrinter.validateSilentPrintPayload({
    html: '<p>One</p>',
    copies: 0,
  });
  assert.equal(lowCopiesClamped.ok, true);
  assert.equal(lowCopiesClamped.copies, 1);

  assert.equal(lanPrinter.validateSilentPrintPayload({ html: '' }).ok, false);
  assert.equal(lanPrinter.validateSilentPrintPayload({ html: 'x'.repeat(lanPrinter.MAX_SILENT_HTML_BYTES + 1) }).ok, false);
  assert.equal(lanPrinter.validateSilentPrintPayload({ html: '<p>Hi</p>', deviceName: 'Bad\nName' }).ok, false);
  assert.equal(lanPrinter.validateSilentPrintPayload({ html: '<p>Hi</p>', pageSizeMicrons: { width: 500, height: 48000 } }).ok, false);
  assert.equal(lanPrinter.validateSilentPrintPayload({ html: '<p>Hi</p>', pageSizeMicrons: { width: 62000, height: 999999 } }).ok, false);
  assert.equal(lanPrinter.validateSilentPrintPayload({ html: '<p>Hi</p>', pageSizeMicrons: '62x48' }).ok, false);
  assert.equal(lanPrinter.validateSilentPrintPayload({ html: '<p>Hi</p>', copies: 'two' }).ok, false);
  assert.equal(lanPrinter.validateSilentPrintPayload({ html: '<p>Hi</p>', copies: true }).ok, false);
});

test('buildSilentPrintOptions passes zero margins, copies, explicit pageSize when provided, and preferCSSPageSize when omitted', () => {
  const defaultOpts = lanPrinter.buildSilentPrintOptions('Star_TSP143III');
  assert.deepEqual(defaultOpts, {
    silent: true,
    printBackground: true,
    margins: { marginType: 'none' },
    copies: 1,
    deviceName: 'Star_TSP143III',
    preferCSSPageSize: true,
  });

  const stickerOpts = lanPrinter.buildSilentPrintOptions('Brother_QL_820NWB', {
    pageSizeMicrons: { width: 62000, height: 48000 },
    copies: 2,
  });
  assert.deepEqual(stickerOpts, {
    silent: true,
    printBackground: true,
    margins: { marginType: 'none' },
    copies: 2,
    deviceName: 'Brother_QL_820NWB',
    pageSize: { width: 62000, height: 48000 },
  });
  assert.equal('preferCSSPageSize' in stickerOpts, false);

  const cr80NoDevice = lanPrinter.buildSilentPrintOptions('', {
    pageSizeMicrons: { width: 86000, height: 54000 },
    copies: 9,
  });
  assert.deepEqual(cr80NoDevice, {
    silent: true,
    printBackground: true,
    margins: { marginType: 'none' },
    copies: 5,
    pageSize: { width: 86000, height: 54000 },
  });
  assert.equal('deviceName' in cr80NoDevice, false);

  const landscapeOpts = lanPrinter.buildSilentPrintOptions('Brother_QL_820NWB', {
    pageSizeMicrons: { width: 62000, height: 48000 },
    copies: 1,
    landscape: true,
  });
  assert.deepEqual(landscapeOpts, {
    silent: true,
    printBackground: true,
    margins: { marginType: 'none' },
    copies: 1,
    deviceName: 'Brother_QL_820NWB',
    landscape: true,
    pageSize: { width: 62000, height: 48000 },
  });

  const portraitOpts = lanPrinter.buildSilentPrintOptions('Brother_QL_820NWB', { landscape: false });
  assert.equal(portraitOpts.landscape, false);
  assert.equal(portraitOpts.printBackground, true);
  assert.deepEqual(portraitOpts.margins, { marginType: 'none' });

  // Non-boolean landscape values are ignored cleanly
  const ignoredLandscape = lanPrinter.buildSilentPrintOptions('Star_TSP143III', { landscape: 'yes' });
  assert.equal('landscape' in ignoredLandscape, false);

  const validatedLandscape = lanPrinter.validateSilentPrintPayload({
    html: '<p>Badge</p>',
    deviceName: 'Brother_QL_820NWB',
    landscape: true,
  });
  assert.equal(validatedLandscape.ok, true);
  assert.equal(validatedLandscape.landscape, true);
});

test('Serialized per-printer FIFO queue runs 3 simultaneous sendRawToLanPrinter calls strictly sequentially (max in-flight = 1, FIFO order)', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const receivedOrder = [];

  const tcpServer = net.createServer({ allowHalfOpen: true }, (socket) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      // Simulate single-session Star TSP100IIIW holding socket open while raster prints.
      setTimeout(() => {
        receivedOrder.push(Buffer.concat(chunks).toString('ascii'));
        inFlight -= 1;
        socket.end();
      }, 45);
    });
  });

  const tcpPort = await listenServer(tcpServer);
  try {
    const testOpts = {
      _allowLoopbackForTest: true,
      _allowAnyPortForTest: true,
      closeGraceMs: 400,
    };

    const started = Date.now();
    const [r1, r2, r3] = await Promise.all([
      lanPrinter.sendRawToLanPrinter({ host: '127.0.0.1', port: tcpPort, bytes: Buffer.from('JOB-1') }, testOpts),
      lanPrinter.sendRawToLanPrinter({ host: '127.0.0.1', port: tcpPort, bytes: Buffer.from('JOB-2') }, testOpts),
      lanPrinter.sendRawToLanPrinter({ host: '127.0.0.1', port: tcpPort, bytes: Buffer.from('JOB-3') }, testOpts),
    ]);
    const elapsed = Date.now() - started;

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.equal(maxInFlight, 1, 'TCP connections must never overlap on single-session printers');
    assert.ok(elapsed >= 120, `3 sequential 45ms jobs should take >= 120ms (took ${elapsed}ms)`);
    assert.deepEqual(receivedOrder, ['JOB-1', 'JOB-2', 'JOB-3'], 'FIFO execution order must be preserved');
  } finally {
    await closeServer(tcpServer);
  }
});

test('enqueuePrinterTask isolates errors so a failed task never stalls subsequent queued tasks', async () => {
  const key = 'test-queue-error-recovery:9100';
  const order = [];
  const p1 = lanPrinter.enqueuePrinterTask(key, async () => {
    order.push('first');
    throw new Error('simulated failure');
  });
  const p2 = lanPrinter.enqueuePrinterTask(key, async () => {
    order.push('second');
    return 'ok';
  });

  await assert.rejects(p1, /simulated failure/);
  assert.equal(await p2, 'ok');
  assert.deepEqual(order, ['first', 'second']);
});

test('enqueuePrinterTask enforces per-printer queue depth cap (max 8) and recovers once pending tasks finish', async () => {
  assert.equal(lanPrinter.MAX_PRINTER_QUEUE_DEPTH, 8);
  const key = 'test-queue-cap:9100';
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const tasks = [];
  for (let i = 0; i < 8; i += 1) {
    tasks.push(lanPrinter.enqueuePrinterTask(key, async () => {
      if (i === 0) await firstGate;
      return { ok: true, idx: i };
    }));
  }

  // 9th concurrent task on same printer key must fail fast immediately
  const overflow = await lanPrinter.enqueuePrinterTask(key, async () => ({ ok: true, idx: 8 }));
  assert.deepEqual(overflow, { ok: false, error: 'Printer Queue Full — Please Retry Shortly.' });

  // A different printer key is unaffected
  const otherPrinter = await lanPrinter.enqueuePrinterTask('other-printer:9100', async () => ({ ok: true }));
  assert.deepEqual(otherPrinter, { ok: true });

  releaseFirst();
  const settled = await Promise.all(tasks);
  assert.equal(settled.length, 8);
  assert.equal(settled.every((r, idx) => r.ok && r.idx === idx), true);

  // Queue accepts new work again after draining
  const afterDrain = await lanPrinter.enqueuePrinterTask(key, async () => ({ ok: true, drained: true }));
  assert.deepEqual(afterDrain, { ok: true, drained: true });
});

test('parseStarAsbStatus accurately decodes online, paperOut, paperLow, coverOpen, cutterError, offline, drawerOpen, and invalid frames', () => {
  const healthy = lanPrinter.parseStarAsbStatus(Buffer.from([0x23, 0x86, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  assert.equal(healthy.valid, true);
  assert.equal(healthy.statusSupported, true);
  assert.equal(healthy.online, true);
  assert.equal(healthy.offline, false);
  assert.equal(healthy.coverOpen, false);
  assert.equal(healthy.paperOut, false);
  assert.equal(healthy.paperLow, false);
  assert.equal(healthy.cutterError, false);
  assert.equal(healthy.drawerOpen, false);

  const paperOut = lanPrinter.parseStarAsbStatus(Buffer.from([0x23, 0x86, 0x08, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00]));
  assert.equal(paperOut.valid, true);
  assert.equal(paperOut.paperOut, true);
  assert.equal(paperOut.offline, true);
  assert.equal(paperOut.online, false);

  const paperLowInner = lanPrinter.parseStarAsbStatus(Buffer.from([0x23, 0x86, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00]));
  assert.equal(paperLowInner.valid, true);
  assert.equal(paperLowInner.paperLow, true);
  assert.equal(paperLowInner.paperOut, false);
  assert.equal(paperLowInner.online, true);

  const paperLowOuter = lanPrinter.parseStarAsbStatus(Buffer.from([0x23, 0x86, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00]));
  assert.equal(paperLowOuter.paperLow, true);

  const coverOpen = lanPrinter.parseStarAsbStatus(Buffer.from([0x23, 0x86, 0x28, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  assert.equal(coverOpen.coverOpen, true);
  assert.equal(coverOpen.offline, true);
  assert.equal(coverOpen.online, false);

  const cutterError = lanPrinter.parseStarAsbStatus(Buffer.from([0x23, 0x86, 0x08, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]));
  assert.equal(cutterError.cutterError, true);
  assert.equal(cutterError.offline, true);

  const drawerOpen = lanPrinter.parseStarAsbStatus(Buffer.from([0x23, 0x86, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  assert.equal(drawerOpen.drawerOpen, true);
  assert.equal(drawerOpen.online, true);

  const empty = lanPrinter.parseStarAsbStatus(Buffer.alloc(0));
  assert.equal(empty.valid, false);
  assert.equal(empty.statusSupported, false);

  const garbage = lanPrinter.parseStarAsbStatus(Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  assert.equal(garbage.valid, false);
});

test('queryStarPrinterStatus handles Star ASB replies, TCP-only fallback, unreachable ports, and SSRF rejections', async () => {
  // 1. SSRF / boundary rejections without test overrides
  const loopbackRefused = await lanPrinter.queryStarPrinterStatus('127.0.0.1', 9100);
  assert.equal(loopbackRefused.ok, false);
  assert.equal(loopbackRefused.online, false);

  const metadataRefused = await lanPrinter.queryStarPrinterStatus('169.254.169.254', 9100);
  assert.equal(metadataRefused.ok, false);

  const publicRefused = await lanPrinter.queryStarPrinterStatus('8.8.8.8', 9100);
  assert.equal(publicRefused.ok, false);

  const badPortRefused = await lanPrinter.queryStarPrinterStatus('192.168.1.50', 80);
  assert.equal(badPortRefused.ok, false);

  // 2. Live Star ASB server returning paperLow + drawerOpen
  let capturedRequest = null;
  const asbServer = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      capturedRequest = chunk;
      // 9-byte Star TSP100III ASB reply: drawerOpen (0x04 in byte 2) + paperLow (0x04 in byte 5)
      socket.write(Buffer.from([0x23, 0x86, 0x04, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00]));
    });
  });

  // 3. Silent TCP server accepting connection but sending 0 ASB bytes (fallback)
  const silentServer = net.createServer((socket) => {
    socket.resume();
  });

  const asbPort = await listenServer(asbServer);
  const silentPort = await listenServer(silentServer);
  // Reserve and immediately close a server to get a guaranteed-unreachable loopback port.
  const closedServer = net.createServer();
  const unreachablePort = await listenServer(closedServer);
  await closeServer(closedServer);

  try {
    const testOpts = { _allowLoopbackForTest: true, _allowAnyPortForTest: true };

    const asbRes = await lanPrinter.queryStarPrinterStatus('127.0.0.1', asbPort, testOpts);
    assert.deepEqual([...capturedRequest], [0x1b, 0x06, 0x01]);
    assert.equal(asbRes.ok, true);
    assert.equal(asbRes.online, true);
    assert.equal(asbRes.statusSupported, true);
    assert.equal(asbRes.statusSource, 'tcp-esc-ack');
    assert.equal(asbRes.paperLow, true);
    assert.equal(asbRes.drawerOpen, true);
    assert.equal(asbRes.paperOut, false);
    assert.equal(asbRes.coverOpen, false);
    assert.equal(asbRes.cutterError, false);
    assert.equal(asbRes.host, '127.0.0.1');
    assert.equal(asbRes.port, asbPort);

    const silentRes = await lanPrinter.queryStarPrinterStatus(
      { host: '127.0.0.1', port: silentPort },
      { ...testOpts, statusTimeoutMs: 120 }
    );
    assert.equal(silentRes.ok, true);
    assert.equal(silentRes.online, true);
    assert.equal(silentRes.statusSupported, false);
    assert.equal(silentRes.coverOpen, false);
    assert.equal(silentRes.paperOut, false);
    assert.equal(silentRes.paperLow, false);
    assert.equal(silentRes.cutterError, false);
    assert.equal(silentRes.host, '127.0.0.1');
    assert.equal(silentRes.port, silentPort);

    const unreachableRes = await lanPrinter.queryStarPrinterStatus('127.0.0.1', unreachablePort, testOpts);
    assert.equal(unreachableRes.ok, true);
    assert.equal(unreachableRes.online, false);
    assert.ok(typeof unreachableRes.error === 'string' && unreachableRes.error.length > 0);
  } finally {
    await Promise.all([closeServer(asbServer), closeServer(silentServer)]);
  }
});

test('parseArpStarHosts extracts both Star Micronics OUIs (00:11:62 and 00:1D:12, including macOS dropped-zero format) and filters non-Star/non-RFC1918 entries', () => {
  const mixedArpOutput = [
    '? (192.168.0.1) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]',
    '? (192.168.0.88) at 0:11:62:ab:cd:ef on en0 ifscope [ethernet]',
    '? (192.168.0.89) at 0:1d:12:c9:4c:8e on en0 ifscope [ethernet]',
    '  10.1.10.42          00-1D-12-11-22-33     dynamic',
    '? (172.16.4.15) at 00:11:62:1:2:3 [ether] on eth0',
    '? (8.8.8.8) at 00:11:62:aa:bb:cc on en0 ifscope [ethernet]',
    '? (127.0.0.1) at 00:1d:12:aa:bb:cc on lo0',
    '? (192.168.0.99) at (incomplete) on en0 ifscope [ethernet]',
    '? (192.168.0.100) at 10:11:62:aa:bb:cc on en0 ifscope [ethernet]',
    '? (192.168.0.89) at 00:1d:12:c9:4c:8e on en0 ifscope [ethernet]',
  ].join('\n');

  const hosts = lanPrinter.parseArpStarHosts(mixedArpOutput);
  assert.deepEqual(hosts, [
    { host: '192.168.0.88', mac: '00:11:62:ab:cd:ef' },
    { host: '192.168.0.89', mac: '00:1d:12:c9:4c:8e' },
    { host: '10.1.10.42', mac: '00:1d:12:11:22:33' },
    { host: '172.16.4.15', mac: '00:11:62:01:02:03' },
  ]);
});

test('discoverLanPrinters fastStarOnly returns Star ARP/UDP hits immediately in < 300ms without sweeping /24 targets', async () => {
  const tcpServer = net.createServer((socket) => {
    socket.end();
  });
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>TSP143IIIW</title>');
  });
  const tcpPort = await listenServer(tcpServer);
  const httpPort = await listenServer(httpServer);

  try {
    const started = Date.now();
    const res = await lanPrinter.discoverLanPrinters({
      fastStarOnly: true,
      _allowLoopbackForTest: true,
      _allowAnyPortForTest: true,
      _httpBannerPortForTest: httpPort,
      port: tcpPort,
      _skipUdpForTest: true,
      _arpOutputForTest: '? (127.0.0.1) at 0:1d:12:c9:4c:8e on en0 ifscope [ethernet]',
      _explicitHostsForTest: ['192.168.254.1', '192.168.254.2'],
      connectTimeoutMs: 200,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.ok, true);
    assert.equal(res.fastPath, true);
    assert.equal(res.printers.length, 1);
    assert.equal(res.printers[0].host, '127.0.0.1');
    assert.equal(res.printers[0].isStarTsp100, true);
    assert.equal(res.printers[0].model, 'TSP143IIIW');
    assert.ok(elapsed < 300, `fastStarOnly should finish in < 300ms (took ${elapsed}ms)`);
  } finally {
    await Promise.all([closeServer(tcpServer), closeServer(httpServer)]);
  }
});

test('kickCashDrawer and sendRawToLanPrinter(openDrawer: true) deliver exact 0x07 Star BEL byte and enforce RFC1918/port/2MB bounds', async () => {
  assert.deepEqual([...lanPrinter.STAR_CASH_DRAWER_KICK_BYTES], [0x07]);

  // Boundary enforcement without test overrides
  assert.equal((await lanPrinter.kickCashDrawer('127.0.0.1', 9100)).ok, false);
  assert.equal((await lanPrinter.kickCashDrawer('169.254.169.254', 9100)).ok, false);
  assert.equal((await lanPrinter.kickCashDrawer('8.8.8.8', 9100)).ok, false);
  assert.equal((await lanPrinter.kickCashDrawer('192.168.1.50', 80)).ok, false);
  assert.equal((await lanPrinter.kickCashDrawer('192.168.1.50', 9110)).ok, false);

  // 2 MiB exact payload + openDrawer: true exceeds 2 MiB and must be rejected
  const maxPayload = Buffer.alloc(lanPrinter.MAX_RAW_PAYLOAD_BYTES, 0x41);
  const oversized = await lanPrinter.sendRawToLanPrinter(
    { host: '192.168.1.50', port: 9100, bytes: maxPayload, openDrawer: true }
  );
  assert.equal(oversized.ok, false);
  assert.equal(oversized.printed, false);

  const receivedPayloads = [];
  const tcpServer = net.createServer((socket) => {
    const chunks = [];
    socket.on('data', (c) => chunks.push(c));
    socket.on('end', () => {
      receivedPayloads.push(Buffer.concat(chunks));
      socket.end();
    });
  });
  const tcpPort = await listenServer(tcpServer);

  try {
    const testOpts = { _allowLoopbackForTest: true, _allowAnyPortForTest: true };

    const kickRes = await lanPrinter.kickCashDrawer('127.0.0.1', tcpPort, testOpts);
    assert.equal(kickRes.ok, true);
    assert.equal(kickRes.kicked, true);
    assert.equal(kickRes.bytesWritten, 1);

    const receiptBytes = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x1b, 0x0c, 0x04]);
    const printWithDrawer = await lanPrinter.sendRawToLanPrinter(
      { host: '127.0.0.1', port: tcpPort, bytes: receiptBytes, openDrawer: true },
      testOpts
    );
    assert.equal(printWithDrawer.ok, true);
    assert.equal(printWithDrawer.printed, true);
    assert.equal(printWithDrawer.drawerKicked, true);
    assert.equal(printWithDrawer.bytesWritten, receiptBytes.length + 1);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(receivedPayloads.length, 2);
    assert.deepEqual([...receivedPayloads[0]], [0x07]);
    assert.deepEqual([...receivedPayloads[1]], [...receiptBytes, 0x07]);
  } finally {
    await closeServer(tcpServer);
  }
});

test('probeLanPrinter falls back to Star ARP MAC OUI when port-80 HTTP banner is empty so manual IP entry still selects Star Graphic Mode', async () => {
  const tcpServer = net.createServer((socket) => {
    socket.on('data', () => {});
    socket.on('end', () => socket.end());
  });
  // Silent HTTP server returning empty 200 body with no Star banner
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('');
  });

  const tcpPort = await listenServer(tcpServer);
  const httpPort = await listenServer(httpServer);
  try {
    const probed = await lanPrinter.probeLanPrinter(
      { host: '127.0.0.1', port: tcpPort },
      {
        _allowLoopbackForTest: true,
        _allowAnyPortForTest: true,
        _httpBannerPortForTest: httpPort,
        _arpOutputForTest: '? (127.0.0.1) at 0:1d:12:c9:4c:8e on en0 ifscope [ethernet]',
      }
    );
    assert.equal(probed.ok, true);
    assert.equal(probed.reachable, true);
    assert.equal(probed.printer.isStarTsp100, true);
    assert.equal(probed.printer.protocol, 'star-graphic');
    assert.equal(probed.printer.manufacturer, 'Star Micronics');
  } finally {
    await Promise.all([closeServer(tcpServer), closeServer(httpServer)]);
  }
});

test('parseStarAsbStatus decodes real 11-byte TSP100IIIW ASB frames and rejects plain ASCII non-Star responses', () => {
  const realTsp100iiiw = lanPrinter.parseStarAsbStatus(Buffer.from('2386000000000000000000', 'hex'));
  assert.equal(realTsp100iiiw.valid, true);
  assert.equal(realTsp100iiiw.statusSupported, true);
  assert.equal(realTsp100iiiw.online, true);
  assert.equal(realTsp100iiiw.coverOpen, false);
  assert.equal(realTsp100iiiw.paperOut, false);
  assert.equal(realTsp100iiiw.cutterError, false);

  for (const fakeAscii of [
    Buffer.from('OK\r\nREADY\r\n', 'ascii'),
    Buffer.from('HTTP/1.1 400 Bad Request\r\n', 'ascii'),
    Buffer.from('EPSON TM-T88V STATUS', 'ascii'),
  ]) {
    const parsed = lanPrinter.parseStarAsbStatus(fakeAscii);
    assert.equal(parsed.valid, false, `ASCII frame "${fakeAscii.toString('ascii')}" must not match Star ASB`);
    assert.equal(parsed.statusSupported, false);
  }
});

test('parseStarHttpDeviceStatus and queryStarPrinterStatus decode Star TSP100III /html/prnstas.htm without port-9100 contention and fall back to legacy Star Line ASB', async () => {
  const realPrnstasHtml = `
    <title>Device Status | TSP100III Network Utility</title>
    <dl class="settingList">
      <dt>Status :</dt><dd><pre>Ready</pre></dd>
      <dt>Raw Data:</dt>
      <dd><pre>[23 86 00 00 00 04 00 00  00 00 00 -- -- -- -- --]</pre></dd>
    </dl>
  `;
  const parsedHttp = lanPrinter.parseStarHttpDeviceStatus(realPrnstasHtml);
  assert.equal(parsedHttp.valid, true);
  assert.equal(parsedHttp.statusSupported, true);
  assert.equal(parsedHttp.statusSource, 'http-prnstas');
  assert.equal(parsedHttp.online, true);
  assert.equal(parsedHttp.paperLow, true);
  assert.equal(parsedHttp.paperOut, false);

  const textOnlyHtml = `
    <title>Device Status | TSP100III Network Utility</title>
    <dt>Status :</dt><dd><pre>Cover Open\nReceipt Empty</pre></dd>
  `;
  const parsedText = lanPrinter.parseStarHttpDeviceStatus(textOnlyHtml);
  assert.equal(parsedText.valid, true);
  assert.equal(parsedText.statusSource, 'http-text');
  assert.equal(parsedText.coverOpen, true);
  assert.equal(parsedText.paperOut, true);
  assert.equal(parsedText.online, false);

  // Live HTTP /html/prnstas.htm server proves zero TCP 9100 connection is opened when HTTP succeeds
  let tcpHits = 0;
  const tcpServer = net.createServer((socket) => {
    tcpHits += 1;
    socket.end();
  });
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/html/prnstas.htm') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(realPrnstasHtml);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  // Legacy-only Star Line server that ignores ESC ACK SOH and replies only to ESC RS a 1 ENQ
  const legacyChunks = [];
  const legacyServer = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      legacyChunks.push(chunk);
      if (chunk.includes(0x05)) {
        socket.write(Buffer.from([0x23, 0x86, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
      }
    });
  });

  const [tcpPort, httpPort, legacyPort] = await Promise.all([
    listenServer(tcpServer),
    listenServer(httpServer),
    listenServer(legacyServer),
  ]);

  try {
    const httpRes = await lanPrinter.queryStarPrinterStatus(
      { host: '127.0.0.1', port: tcpPort },
      { _allowLoopbackForTest: true, _allowAnyPortForTest: true, _httpStatusPortForTest: httpPort }
    );
    assert.equal(httpRes.ok, true);
    assert.equal(httpRes.statusSupported, true);
    assert.equal(httpRes.statusSource, 'http-prnstas');
    assert.equal(httpRes.paperLow, true);
    assert.equal(tcpHits, 0, 'HTTP /html/prnstas.htm must avoid touching single-session TCP 9100');

    const legacyRes = await lanPrinter.queryStarPrinterStatus(
      { host: '127.0.0.1', port: legacyPort },
      { _allowLoopbackForTest: true, _allowAnyPortForTest: true, statusTimeoutMs: 300 }
    );
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.statusSupported, true);
    assert.equal(legacyRes.statusSource, 'tcp-star-asb');
    assert.equal(legacyRes.online, true);
    const allSent = Buffer.concat(legacyChunks);
    assert.ok(allSent.includes(Buffer.from([0x1b, 0x06, 0x01])));
    assert.ok(allSent.includes(Buffer.from([0x1b, 0x1e, 0x61, 0x01, 0x05])));
  } finally {
    await Promise.all([closeServer(tcpServer), closeServer(httpServer), closeServer(legacyServer)]);
  }
});

test('sendRawBatchToLanPrinter streams multiple slips over ONE TCP connection with optional buzzer and drawer kick', async () => {
  let connectionCount = 0;
  const receivedChunks = [];
  const tcpServer = net.createServer((socket) => {
    connectionCount += 1;
    socket.on('data', (c) => receivedChunks.push(c));
    socket.on('end', () => socket.end());
  });
  const tcpPort = await listenServer(tcpServer);

  try {
    const testOpts = { _allowLoopbackForTest: true, _allowAnyPortForTest: true, closeGraceMs: 120 };
    const s1 = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x01, 0x1b, 0x0c, 0x04]);
    const s2 = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x02, 0x1b, 0x0c, 0x04]);
    const s3 = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x03, 0x1b, 0x0c, 0x04]);

    const res = await lanPrinter.sendRawBatchToLanPrinter(
      {
        host: '127.0.0.1',
        port: tcpPort,
        payloads: [s1, s2, s3],
        openDrawerOnLast: true,
        buzzer: true,
      },
      testOpts
    );
    assert.equal(res.ok, true);
    assert.equal(res.printed, true);
    assert.equal(res.batch, true);
    assert.equal(res.slipCount, 3);
    assert.equal(res.drawerKicked, true);
    assert.equal(res.buzzerTriggered, true);
    assert.equal(connectionCount, 1, 'All 3 slips must be written over ONE TCP socket');

    await new Promise((r) => setTimeout(r, 30));
    const expected = Buffer.concat([s1, s2, s3, lanPrinter.STAR_BUZZER_BYTES, lanPrinter.STAR_CASH_DRAWER_KICK_BYTES]);
    assert.deepEqual([...Buffer.concat(receivedChunks)], [...expected]);

    // Rejects > 20 slips and empty batches
    assert.equal((await lanPrinter.sendRawBatchToLanPrinter({ host: '192.168.0.80', payloads: [] })).ok, false);
    assert.equal((await lanPrinter.sendRawBatchToLanPrinter({ host: '8.8.8.8', payloads: [s1] })).ok, false);
  } finally {
    await closeServer(tcpServer);
  }
});

test('mDNS parser, savedHosts cross-VLAN discovery, Windows Star printer matching, and network diagnostics work cleanly', async () => {
  // Build minimal RFC 6762 mDNS response with an A record for Star-TSP100III.local -> 192.168.10.55
  const header = Buffer.from([0x00, 0x00, 0x84, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
  const name = Buffer.concat([
    Buffer.from([14]), Buffer.from('Star-TSP100III'),
    Buffer.from([5]), Buffer.from('local'),
    Buffer.from([0]),
  ]);
  const rrA = Buffer.from([0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x78, 0x00, 0x04, 192, 168, 10, 55]);
  const parsedMdns = lanPrinter.parseMdnsResponsePacket(Buffer.concat([header, name, rrA]));
  assert.equal(parsedMdns.length, 1);
  assert.equal(parsedMdns[0].host, '192.168.10.55');
  assert.match(parsedMdns[0].banner, /Star-TSP100III/i);

  // Windows Star spooler names + banner MAC/Firmware extraction
  const winPrinters = lanPrinter.sanitizeSystemPrinterList([
    { name: 'Microsoft Print to PDF', displayName: 'Microsoft Print to PDF', isDefault: true, status: 0 },
    { name: 'Star TSP100 Cutter (TSP143)', displayName: 'Star TSP100 Cutter (TSP143)', isDefault: false, status: 0 },
    { name: 'StarPRNT Thermal Desk', displayName: 'StarPRNT Thermal Desk', isDefault: false, status: 0 },
  ]);
  assert.equal(winPrinters[0].isStarTsp100, true);
  assert.equal(winPrinters[1].isStarTsp100, true);
  assert.equal(winPrinters[2].isThermalReceiptPrinter, false);

  const metaBanner = lanPrinter.identifyLanPrinterBanner(
    '<title>TSP100III Network Utility</title><dt>MAC Address :</dt><dd>00:1D:12:C9:4C:8E</dd><dd>Main F/W : V2.3</dd>',
    '192.168.0.80',
    9100
  );
  assert.equal(metaBanner.mac, '00:1D:12:C9:4C:8E');
  assert.equal(metaBanner.firmware, 'V2.3');

  // Cross-VLAN savedHosts + network diagnostics
  const tcpServer = net.createServer((s) => {
    s.resume();
    s.end();
  });
  const tcpPort = await listenServer(tcpServer);
  try {
    const disc = await lanPrinter.discoverLanPrinters({
      fastStarOnly: true,
      savedHosts: ['127.0.0.1'],
      _allowLoopbackForTest: true,
      _allowAnyPortForTest: true,
      port: tcpPort,
      _skipUdpForTest: true,
      _skipArpForTest: true,
      _skipMdnsForTest: true,
      _explicitHostsForTest: [],
    });
    assert.equal(disc.ok, true);
    assert.equal(disc.fastPath, true);
    assert.equal(disc.printers.length, 1);
    assert.equal(disc.printers[0].host, '127.0.0.1');

    const diag = await lanPrinter.runLanNetworkDiagnostics(
      { host: '127.0.0.1', port: tcpPort },
      { _allowLoopbackForTest: true, _allowAnyPortForTest: true, _platformForTest: 'win32', statusTimeoutMs: 80 }
    );
    assert.equal(diag.ok, true);
    assert.equal(diag.platform, 'win32');
    assert.equal(diag.target.tcpReachable, true);
    assert.equal(typeof diag.target.tcpLatencyMs, 'number');

    const badDiag = await lanPrinter.runLanNetworkDiagnostics({ host: '8.8.8.8' });
    assert.equal(badDiag.ok, false);
  } finally {
    await closeServer(tcpServer);
  }
});
