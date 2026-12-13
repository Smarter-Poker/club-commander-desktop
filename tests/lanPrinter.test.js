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
});
