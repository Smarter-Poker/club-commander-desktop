'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  LOCAL_BRIDGE_HOST,
  LOCAL_BRIDGE_PORT,
  REQUEST_TIMEOUT_MS,
  isTrustedBridgeOrigin,
  isValidLoopbackHostHeader,
  createLocalPrintBridge,
} = require('../src/localPrintBridge');

function requestJson(port, { method = 'GET', path = '/health', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('isTrustedBridgeOrigin strictly enforces exact Smarter.Poker / Commander HTTPS origins', () => {
  assert.equal(LOCAL_BRIDGE_HOST, '127.0.0.1');
  assert.equal(LOCAL_BRIDGE_PORT, 18100);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker'), true);
  assert.equal(isTrustedBridgeOrigin('https://smarter.poker'), true);
  assert.equal(isTrustedBridgeOrigin('https://www.smarter.poker'), true);

  assert.equal(isTrustedBridgeOrigin(''), false);
  assert.equal(isTrustedBridgeOrigin('http://commander.smarter.poker'), false);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker/path'), false);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker:8443'), false);
  assert.equal(isTrustedBridgeOrigin('https://evil.example'), false);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker.evil.example'), false);
  assert.equal(isTrustedBridgeOrigin('http://127.0.0.1:3000'), false);
  assert.equal(isTrustedBridgeOrigin('null'), false);
});

test('isValidLoopbackHostHeader blocks DNS rebinding Host headers', () => {
  assert.equal(isValidLoopbackHostHeader('127.0.0.1:18100', 18100), true);
  assert.equal(isValidLoopbackHostHeader('localhost:18100', 18100), true);
  assert.equal(isValidLoopbackHostHeader('LOCALHOST:18100', 18100), true);
  assert.equal(isValidLoopbackHostHeader('127.0.0.1:9999', 18100), false);
  assert.equal(isValidLoopbackHostHeader('evil.example:18100', 18100), false);
  assert.equal(isValidLoopbackHostHeader('rebind.smarter.poker:18100', 18100), false);
  assert.equal(isValidLoopbackHostHeader('', 18100), false);
});

test('Local print bridge rejects missing Origin, untrusted Origin, and spoofed Host with 403 and no CORS headers', async () => {
  const bridge = createLocalPrintBridge({ version: '1.1.5' });
  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  assert.equal(started.host, '127.0.0.1');

  try {
    const noOrigin = await requestJson(started.port, { path: '/health' });
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.headers['access-control-allow-origin'], undefined);

    const evilOrigin = await requestJson(started.port, {
      path: '/health',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.headers['access-control-allow-origin'], undefined);

    const evilPreflight = await requestJson(started.port, {
      method: 'OPTIONS',
      path: '/discover',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilPreflight.status, 403);
    assert.equal(evilPreflight.headers['access-control-allow-origin'], undefined);

    const dnsRebind = await requestJson(started.port, {
      path: '/health',
      headers: {
        Host: 'rebind.evil.example:18100',
        Origin: 'https://commander.smarter.poker',
      },
    });
    assert.equal(dnsRebind.status, 403);
    assert.equal(dnsRebind.headers['access-control-allow-origin'], undefined);
  } finally {
    await bridge.close();
  }
});

test('Local print bridge serves OPTIONS PNA preflight, health, discover, probe, print-raw, system-printers, and print-silent for trusted Commander origins', async () => {
  const received = { discover: null, probe: null, printRaw: null, printSilent: null };
  const bridge = createLocalPrintBridge({
    version: '1.1.5',
    discover: async (params) => {
      received.discover = params;
      return {
        ok: true,
        printers: [{ host: '192.168.0.88', port: 9100, name: 'Star TSP100III (LAN)', isStarTsp100: true, isThermalReceiptPrinter: true }],
        scannedSubnets: ['192.168.0.0/24', '10.1.10.0/24'],
      };
    },
    probe: async (params) => {
      received.probe = params;
      return { ok: true, reachable: true, printer: { host: params.host, port: params.port || 9100, name: 'Star TSP100III (LAN)', isStarTsp100: true } };
    },
    printRaw: async (params) => {
      received.printRaw = params;
      return { ok: true, printed: true, bytesSent: params.bytes.length, host: params.host, port: params.port || 9100 };
    },
    listSystemPrinters: async () => ({
      ok: true,
      printers: [
        { name: 'Star_TSP143III', displayName: 'Star TSP100III', isDefault: true, status: 0 },
        { name: 'Brother_QL820', displayName: 'Brother QL-820NWB', isDefault: false, status: 0 },
      ],
    }),
    printSilent: async (html, deviceName) => {
      received.printSilent = { html, deviceName };
      return { ok: true, printed: true, deviceName: deviceName || '' };
    },
  });

  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  const trustedOrigin = 'https://commander.smarter.poker';

  try {
    // 1. OPTIONS Private Network Access preflight
    const opt = await requestJson(started.port, {
      method: 'OPTIONS',
      path: '/discover',
      headers: { Origin: trustedOrigin, 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers['access-control-allow-origin'], trustedOrigin);
    assert.equal(opt.headers['access-control-allow-private-network'], 'true');

    // 2. GET /health
    const health = await requestJson(started.port, { path: '/health', headers: { Origin: trustedOrigin } });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.service, 'club-commander-print-bridge');
    assert.equal(health.json.version, '1.1.5');
    assert.equal(health.json.capabilities.rawTcp9100, true);
    assert.equal(health.json.capabilities.silentOsPrint, true);

    // 3. POST /discover with extraSubnets capped to 4
    const disc = await requestJson(started.port, {
      method: 'POST',
      path: '/discover',
      headers: { Origin: 'https://smarter.poker' },
      body: { extraSubnets: ['10.1.10', '192.168.1', '192.168.2', '192.168.3', '192.168.4'] },
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.headers['access-control-allow-origin'], 'https://smarter.poker');
    assert.deepEqual(received.discover, { extraSubnets: ['10.1.10', '192.168.1', '192.168.2', '192.168.3'] });
    assert.equal(disc.json.printers[0].host, '192.168.0.88');

    // 4. POST /probe
    const probe = await requestJson(started.port, {
      method: 'POST',
      path: '/probe',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.88', port: 9100 },
    });
    assert.equal(probe.status, 200);
    assert.equal(probe.json.reachable, true);
    assert.deepEqual(received.probe, { host: '192.168.0.88', port: 9100 });

    // 5. POST /print-raw with base64 Star Graphic bytes
    const rawBytes = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x1b, 0x2a, 0x72, 0x41]);
    const pr = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.88', port: 9100, bytesBase64: rawBytes.toString('base64') },
    });
    assert.equal(pr.status, 200);
    assert.equal(pr.json.printed, true);
    assert.equal(pr.json.bytesSent, rawBytes.length);
    assert.deepEqual(received.printRaw.bytes, rawBytes);

    // 6. GET /system-printers (Star sorted first)
    const sys = await requestJson(started.port, {
      path: '/system-printers',
      headers: { Origin: trustedOrigin },
    });
    assert.equal(sys.status, 200);
    assert.equal(sys.json.printers.length, 2);
    assert.equal(sys.json.printers[0].isStarTsp100, true);

    // 7. POST /print-silent
    const silent = await requestJson(started.port, {
      method: 'POST',
      path: '/print-silent',
      headers: { Origin: trustedOrigin },
      body: { html: '<html><body>Receipt</body></html>', deviceName: 'Star_TSP143III' },
    });
    assert.equal(silent.status, 200);
    assert.equal(silent.json.printed, true);
    assert.deepEqual(received.printSilent, {
      html: '<html><body>Receipt</body></html>',
      deviceName: 'Star_TSP143III',
    });

    // 8. POST /print-silent rejects empty HTML with 400
    const badSilent = await requestJson(started.port, {
      method: 'POST',
      path: '/print-silent',
      headers: { Origin: trustedOrigin },
      body: { html: '   ' },
    });
    assert.equal(badSilent.status, 400);
    assert.equal(badSilent.json.printed, false);

    // 9. POST /print-raw rejects empty payload with 400
    const badRaw = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.88', port: 9100, bytesBase64: '' },
    });
    assert.equal(badRaw.status, 400);
    assert.equal(badRaw.json.printed, false);
  } finally {
    await bridge.close();
  }
});

test('Local print bridge serves enhanced /print-silent options, GET /brother-roll-status, and POST /print-brother-ql', async () => {
  const received = { silent: null, rollStatus: null, rawTcp: [] };
  const bridge = createLocalPrintBridge({
    version: '1.1.5',
    printSilent: async (html, deviceName, options) => {
      received.silent = { html, deviceName, options };
      return { ok: true, printed: true, deviceName: deviceName || '', copies: options.copies };
    },
    brotherRollStatus: async (params) => {
      received.rollStatus = params;
      return {
        ok: true,
        host: params.host,
        loadedWidthMm: 62,
        isContinuousRoll: true,
        is62mm: true,
        mediaReady: ['roll_max_62x3000mm'],
        printerModel: 'Brother QL-820NWB',
        warning: null,
      };
    },
    printRaw: async (params) => {
      received.rawTcp.push(params);
      return { ok: true, printed: true, bytesWritten: params.bytes.length, host: params.host, port: params.port || 9100 };
    },
  });

  const started = await bridge.start(0);
  const trustedOrigin = 'https://commander.smarter.poker';

  try {
    // 1. Health advertises Brother QL & silent page size capabilities
    const health = await requestJson(started.port, { path: '/health', headers: { Origin: trustedOrigin } });
    assert.equal(health.status, 200);
    assert.equal(health.json.capabilities.silentPrintPageSize, true);
    assert.equal(health.json.capabilities.brotherQlRaster, true);
    assert.equal(health.json.capabilities.brotherRollStatus, true);

    // 2. POST /print-silent forwards pageSizeMicrons, copies, and optional landscape
    const silent62x48 = await requestJson(started.port, {
      method: 'POST',
      path: '/print-silent',
      headers: { Origin: trustedOrigin },
      body: {
        html: '<html><body>Member Sticker</body></html>',
        deviceName: 'Brother_QL_820NWB',
        pageSizeMicrons: { width: 62000, height: 48000 },
        copies: 2,
      },
    });
    assert.equal(silent62x48.status, 200);
    assert.equal(silent62x48.json.printed, true);
    assert.equal(silent62x48.json.copies, 2);
    assert.deepEqual(received.silent, {
      html: '<html><body>Member Sticker</body></html>',
      deviceName: 'Brother_QL_820NWB',
      options: {
        pageSizeMicrons: { width: 62000, height: 48000 },
        copies: 2,
      },
    });

    const silentLandscape = await requestJson(started.port, {
      method: 'POST',
      path: '/print-silent',
      headers: { Origin: trustedOrigin },
      body: {
        html: '<html><body>CR80 Badge</body></html>',
        deviceName: 'Evolis_Primacy',
        pageSizeMicrons: { width: 86000, height: 54000 },
        copies: 1,
        landscape: true,
      },
    });
    assert.equal(silentLandscape.status, 200);
    assert.equal(received.silent.options.landscape, true);
    assert.equal(REQUEST_TIMEOUT_MS, 60000);
    assert.equal(bridge.server.requestTimeout, 60000);

    // 3. POST /print-silent rejects invalid pageSizeMicrons with 400
    const badPageSize = await requestJson(started.port, {
      method: 'POST',
      path: '/print-silent',
      headers: { Origin: trustedOrigin },
      body: {
        html: '<html><body>Sticker</body></html>',
        pageSizeMicrons: { width: 100, height: 48000 },
      },
    });
    assert.equal(badPageSize.status, 400);
    assert.equal(badPageSize.json.printed, false);

    // 4. GET /brother-roll-status queries IPP status for valid private LAN host
    const rollOk = await requestJson(started.port, {
      path: '/brother-roll-status?host=192.168.1.71',
      headers: { Origin: trustedOrigin },
    });
    assert.equal(rollOk.status, 200);
    assert.equal(rollOk.json.ok, true);
    assert.equal(rollOk.json.loadedWidthMm, 62);
    assert.equal(rollOk.json.isContinuousRoll, true);
    assert.equal(rollOk.json.is62mm, true);
    assert.equal(rollOk.json.warning, null);
    assert.deepEqual(received.rollStatus, { host: '192.168.1.71' });

    // 5. GET /brother-roll-status rejects missing, loopback, and public hosts with 400
    for (const badPath of [
      '/brother-roll-status',
      '/brother-roll-status?host=127.0.0.1',
      '/brother-roll-status?host=169.254.169.254',
      '/brother-roll-status?host=8.8.8.8',
    ]) {
      const bad = await requestJson(started.port, { path: badPath, headers: { Origin: trustedOrigin } });
      assert.equal(bad.status, 400, `${badPath} should return 400`);
      assert.equal(bad.json.ok, false);
    }

    // 6. POST /print-brother-ql with structured sticker payload encodes Brother QL raster and sends via TCP 9100
    const stickerRes = await requestJson(started.port, {
      method: 'POST',
      path: '/print-brother-ql',
      headers: { Origin: trustedOrigin },
      body: {
        host: '192.168.1.71',
        port: 9100,
        memberName: 'Jordan Lee',
        clubName: 'Smarter Poker Club',
        tier: 'VIP',
        memberNumber: 'SPC-7741',
        qrCode: 'https://smarter.poker/m/SPC-7741',
        theme: 'light',
        copies: 1,
      },
    });
    assert.equal(stickerRes.status, 200);
    assert.equal(stickerRes.json.ok, true);
    assert.equal(stickerRes.json.printed, true);
    assert.equal(stickerRes.json.mode, 'sticker');
    assert.equal(stickerRes.json.rasterLines, 567);
    assert.equal(received.rawTcp.length, 1);
    assert.equal(received.rawTcp[0].host, '192.168.1.71');
    assert.equal(received.rawTcp[0].port, 9100);
    assert.equal(received.rawTcp[0].bytes[received.rawTcp[0].bytes.length - 1], 0x1a);

    // 7. POST /print-brother-ql with raw bitmapBase64
    const rawBitmap = Buffer.alloc(90 * 2, 0xf0);
    const bitmapRes = await requestJson(started.port, {
      method: 'POST',
      path: '/print-brother-ql',
      headers: { Origin: trustedOrigin },
      body: {
        host: '192.168.1.71',
        bitmapBase64: rawBitmap.toString('base64'),
        widthDots: 720,
        heightDots: 2,
        copies: 2,
      },
    });
    assert.equal(bitmapRes.status, 200);
    assert.equal(bitmapRes.json.printed, true);
    assert.equal(bitmapRes.json.mode, 'bitmap');
    assert.equal(bitmapRes.json.rasterLines, 2);
    assert.equal(bitmapRes.json.copies, 2);

    // 8. POST /print-brother-ql rejects public IP and empty payload with 400
    const badHost = await requestJson(started.port, {
      method: 'POST',
      path: '/print-brother-ql',
      headers: { Origin: trustedOrigin },
      body: { host: '8.8.8.8', memberName: 'Nope' },
    });
    assert.equal(badHost.status, 400);
    assert.equal(badHost.json.printed, false);

    // 9. Untrusted origin rejected on Brother endpoints with 403
    const evilRoll = await requestJson(started.port, {
      path: '/brother-roll-status?host=192.168.1.71',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilRoll.status, 403);
    assert.equal(evilRoll.headers['access-control-allow-origin'], undefined);
  } finally {
    await bridge.close();
  }
});

test('Local print bridge serves v1.1.6 POS hardening capabilities, POST /status, POST /kick-drawer, openDrawer, and fastStarOnly with strict security bounds', async () => {
  const received = { status: null, kickDrawer: null, printRaw: null, discover: null };
  const bridge = createLocalPrintBridge({
    version: '1.1.6',
    discover: async (params) => {
      received.discover = params;
      return { ok: true, printers: [], fastPath: Boolean(params && params.fastStarOnly) };
    },
    status: async (params) => {
      received.status = params;
      return {
        ok: true,
        online: true,
        statusSupported: true,
        offline: false,
        coverOpen: false,
        paperOut: false,
        paperLow: true,
        cutterError: false,
        drawerOpen: false,
        host: params.host,
        port: params.port,
      };
    },
    kickDrawer: async (params) => {
      received.kickDrawer = params;
      return { ok: true, kicked: true, bytesWritten: 1, host: params.host, port: params.port };
    },
    printRaw: async (params) => {
      received.printRaw = params;
      return {
        ok: true,
        printed: true,
        drawerKicked: Boolean(params.openDrawer),
        bytesWritten: params.bytes.length + (params.openDrawer ? 1 : 0),
        host: params.host,
        port: params.port || 9100,
      };
    },
  });

  const started = await bridge.start(0);
  const trustedOrigin = 'https://commander.smarter.poker';

  try {
    // 1. GET /health advertises all v1.1.6 POS hardening capabilities alongside Brother QL flags
    const health = await requestJson(started.port, { path: '/health', headers: { Origin: trustedOrigin } });
    assert.equal(health.status, 200);
    assert.equal(health.json.version, '1.1.6');
    assert.equal(health.json.capabilities.starStatus, true);
    assert.equal(health.json.capabilities.cashDrawerKick, true);
    assert.equal(health.json.capabilities.fifoQueue, true);
    assert.equal(health.json.capabilities.trayPersistence, true);
    assert.equal(health.json.capabilities.brotherQlRaster, true);
    assert.equal(health.json.capabilities.brotherRollStatus, true);

    // 2. POST /status returns 200 for trusted origin + RFC1918 host
    const statusOk = await requestJson(started.port, {
      method: 'POST',
      path: '/status',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.89', port: 9100 },
    });
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.json.ok, true);
    assert.equal(statusOk.json.online, true);
    assert.equal(statusOk.json.paperLow, true);
    assert.deepEqual(received.status, { host: '192.168.0.89', port: 9100 });

    // 3. POST /status returns 403 for missing or untrusted Origin
    const statusNoOrigin = await requestJson(started.port, {
      method: 'POST',
      path: '/status',
      body: { host: '192.168.0.89' },
    });
    assert.equal(statusNoOrigin.status, 403);
    assert.equal(statusNoOrigin.headers['access-control-allow-origin'], undefined);

    const statusEvilOrigin = await requestJson(started.port, {
      method: 'POST',
      path: '/status',
      headers: { Origin: 'https://evil.example' },
      body: { host: '192.168.0.89' },
    });
    assert.equal(statusEvilOrigin.status, 403);
    assert.equal(statusEvilOrigin.headers['access-control-allow-origin'], undefined);

    // 4. POST /status returns 400 for non-RFC1918 host or invalid port
    for (const badBody of [
      { host: '127.0.0.1' },
      { host: '8.8.8.8' },
      { host: '169.254.169.254' },
      { host: '192.168.0.89', port: 80 },
      {},
    ]) {
      const bad = await requestJson(started.port, {
        method: 'POST',
        path: '/status',
        headers: { Origin: trustedOrigin },
        body: badBody,
      });
      assert.equal(bad.status, 400, `POST /status ${JSON.stringify(badBody)} should return 400`);
      assert.equal(bad.json.ok, false);
    }

    // 5. POST /kick-drawer returns 200 for trusted origin + RFC1918 host
    const kickOk = await requestJson(started.port, {
      method: 'POST',
      path: '/kick-drawer',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.89' },
    });
    assert.equal(kickOk.status, 200);
    assert.equal(kickOk.json.ok, true);
    assert.equal(kickOk.json.kicked, true);
    assert.deepEqual(received.kickDrawer, { host: '192.168.0.89', port: 9100 });

    // 6. POST /kick-drawer returns 403 for missing or untrusted Origin
    const kickNoOrigin = await requestJson(started.port, {
      method: 'POST',
      path: '/kick-drawer',
      body: { host: '192.168.0.89' },
    });
    assert.equal(kickNoOrigin.status, 403);

    const kickEvilOrigin = await requestJson(started.port, {
      method: 'POST',
      path: '/kick-drawer',
      headers: { Origin: 'https://evil.example' },
      body: { host: '192.168.0.89' },
    });
    assert.equal(kickEvilOrigin.status, 403);
    assert.equal(kickEvilOrigin.headers['access-control-allow-origin'], undefined);

    // 7. POST /kick-drawer returns 400 for non-RFC1918 host or invalid port
    for (const badBody of [
      { host: '127.0.0.1' },
      { host: '8.8.8.8' },
      { host: '169.254.169.254' },
      { host: '192.168.0.89', port: 9110 },
      {},
    ]) {
      const bad = await requestJson(started.port, {
        method: 'POST',
        path: '/kick-drawer',
        headers: { Origin: trustedOrigin },
        body: badBody,
      });
      assert.equal(bad.status, 400, `POST /kick-drawer ${JSON.stringify(badBody)} should return 400`);
      assert.equal(bad.json.ok, false);
    }

    // 8. POST /print-raw forwards openDrawer: true
    const rawWithDrawer = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw',
      headers: { Origin: trustedOrigin },
      body: {
        host: '192.168.0.89',
        port: 9100,
        bytesBase64: Buffer.from([0x1b, 0x2a, 0x72, 0x52]).toString('base64'),
        openDrawer: true,
      },
    });
    assert.equal(rawWithDrawer.status, 200);
    assert.equal(rawWithDrawer.json.drawerKicked, true);
    assert.equal(received.printRaw.openDrawer, true);

    // 9. POST /discover forwards fastStarOnly: true
    const fastDisc = await requestJson(started.port, {
      method: 'POST',
      path: '/discover',
      headers: { Origin: trustedOrigin },
      body: { fastStarOnly: true },
    });
    assert.equal(fastDisc.status, 200);
    assert.deepEqual(received.discover, { fastStarOnly: true });

    // 10. POST /print-raw strictly rejects malformed base64 and out-of-range byte arrays with 400
    for (const badRawBody of [
      { host: '192.168.0.89', port: 9100, bytesBase64: 'not!valid!base64' },
      { host: '192.168.0.89', port: 9100, bytes: [300, -1, 10] },
      { host: '192.168.0.89', port: 9100, bytes: ['bad'] },
    ]) {
      const badRaw = await requestJson(started.port, {
        method: 'POST',
        path: '/print-raw',
        headers: { Origin: trustedOrigin },
        body: badRawBody,
      });
      assert.equal(badRaw.status, 400, `malformed /print-raw ${JSON.stringify(badRawBody)} should return 400`);
      assert.equal(badRaw.json.ok, false);
      assert.equal(badRaw.json.printed, false);
    }
  } finally {
    await bridge.close();
  }
});

test('Local print bridge serves v1.1.8 batch TCP 9100, disk spool, VLAN savedHosts, buzzer, and network diagnostics endpoints', async () => {
  const { createPrintSpool } = require('../src/printSpool');
  const received = { batch: null, discover: null, diagnostics: null };
  let failPrints = true;
  const spool = createPrintSpool({
    sendRaw: async (params) => {
      if (failPrints) return { ok: false, printed: false, error: 'Printer Offline' };
      return { ok: true, printed: true, bytesWritten: params.bytes.length, host: params.host, port: params.port };
    },
  });

  const bridge = createLocalPrintBridge({
    version: '1.1.8',
    spool,
    discover: async (params) => {
      received.discover = params;
      return { ok: true, printers: [], fastPath: true };
    },
    printRaw: async (params) => {
      if (failPrints) return { ok: false, printed: false, error: 'Printer Offline' };
      return { ok: true, printed: true, bytesWritten: params.bytes.length, host: params.host, port: params.port || 9100 };
    },
    printRawBatch: async (params) => {
      received.batch = params;
      return {
        ok: true,
        printed: true,
        batch: true,
        slipCount: params.payloads.length,
        drawerKicked: Boolean(params.openDrawerOnLast),
        buzzerTriggered: Boolean(params.buzzer),
        bytesWritten: params.payloads.reduce((s, b) => s + b.length, 0),
        host: params.host,
        port: params.port || 9100,
      };
    },
    networkDiagnostics: async (params) => {
      received.diagnostics = params;
      return { ok: true, platform: 'win32', subnets: ['192.168.0.0/24'], udpBroadcastOk: true, firewallHint: null };
    },
  });

  const started = await bridge.start(0);
  const trustedOrigin = 'https://commander.smarter.poker';

  try {
    // 1. Health advertises v1.1.8 capabilities + spoolCount
    const health = await requestJson(started.port, { path: '/health', headers: { Origin: trustedOrigin } });
    assert.equal(health.status, 200);
    assert.equal(health.json.version, '1.1.8');
    assert.equal(health.json.capabilities.batchTcp9100, true);
    assert.equal(health.json.capabilities.diskSpool, true);
    assert.equal(health.json.capabilities.mdnsDiscovery, true);
    assert.equal(health.json.capabilities.networkDiagnostics, true);
    assert.equal(health.json.capabilities.httpStarStatus, true);
    assert.equal(health.json.capabilities.buzzerSupport, true);

    // 2. POST /print-raw-batch streams multiple slips in 1 request
    const b1 = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x01]).toString('base64');
    const b2 = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x02]).toString('base64');
    const batchRes = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw-batch',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.80', port: 9100, payloadsBase64: [b1, b2], openDrawerOnLast: true, buzzer: true },
    });
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.printed, true);
    assert.equal(batchRes.json.slipCount, 2);
    assert.equal(batchRes.json.drawerKicked, true);
    assert.equal(batchRes.json.buzzerTriggered, true);
    assert.equal(received.batch.payloads.length, 2);

    // Bad base64 in batch rejected with 400
    const badBatch = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw-batch',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.80', payloadsBase64: [b1, 'not!!base64'] },
    });
    assert.equal(badBatch.status, 400);

    // 3. Failed /print-raw with spoolOnFailure persists to spool; GET /spool & POST /spool/retry flush on recovery
    const failedPrint = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.80', port: 9100, bytesBase64: b1, spoolOnFailure: true, title: 'Seat Card #9' },
    });
    assert.equal(failedPrint.status, 200);
    assert.equal(failedPrint.json.printed, false);
    assert.equal(failedPrint.json.spooled, true);
    assert.equal(failedPrint.json.spoolCount, 1);

    const spoolList = await requestJson(started.port, { path: '/spool', headers: { Origin: trustedOrigin } });
    assert.equal(spoolList.status, 200);
    assert.equal(spoolList.json.count, 1);
    assert.equal(spoolList.json.items[0].title, 'Seat Card #9');

    failPrints = false;
    const retryRes = await requestJson(started.port, {
      method: 'POST',
      path: '/spool/retry',
      headers: { Origin: trustedOrigin },
      body: {},
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.succeeded, 1);
    assert.equal(retryRes.json.remaining, 0);

    // 4. POST /discover forwards savedHosts
    const disc = await requestJson(started.port, {
      method: 'POST',
      path: '/discover',
      headers: { Origin: trustedOrigin },
      body: { fastStarOnly: true, savedHosts: ['10.20.30.40'] },
    });
    assert.equal(disc.status, 200);
    assert.deepEqual(received.discover, { fastStarOnly: true, savedHosts: ['10.20.30.40'] });

    // 5. POST /diagnostics/network validates host and returns diagnostics
    const diagOk = await requestJson(started.port, {
      method: 'POST',
      path: '/diagnostics/network',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.80', port: 9100 },
    });
    assert.equal(diagOk.status, 200);
    assert.equal(diagOk.json.ok, true);
    assert.equal(received.diagnostics.host, '192.168.0.80');

    const diagBad = await requestJson(started.port, {
      method: 'POST',
      path: '/diagnostics/network',
      headers: { Origin: trustedOrigin },
      body: { host: '8.8.8.8' },
    });
    assert.equal(diagBad.status, 400);
  } finally {
    await bridge.close();
  }
});

test('Local print bridge serves v1.1.9 Bluetooth Star TSP100III discovery, probe, status, raw single/batch print, drawer kick, and spool-on-failure', async () => {
  const { createPrintSpool } = require('../src/printSpool');
  const received = { print: null, batch: null, kick: null, activity: [] };
  let failBt = false;

  const spool = createPrintSpool({
    sendRawBluetooth: async (params) => {
      if (failBt) return { ok: false, printed: false, error: 'Offline' };
      received.print = params;
      return { ok: true, printed: true, transport: 'bluetooth', queueName: params.queueName, bytesWritten: params.bytes.length };
    },
  });

  const btPrinter = {
    id: 'cups:Star_TSP100IIIBI',
    queueName: 'Star_TSP100IIIBI',
    address: '00:11:62:60:FB:99',
    name: 'Star TSP100III Bluetooth Receipt Printer',
    manufacturer: 'Star Micronics',
    model: 'TSP100IIIBI',
    transport: 'bluetooth',
    protocol: 'star-graphic',
    isStarTsp100: true,
    isThermalReceiptPrinter: true,
    online: true,
    offline: false,
    coverOpen: false,
    paperOut: false,
    paperLow: false,
    cutterError: false,
    statusSupported: true,
    statusSource: 'cups-starbluetooth',
  };

  const bridge = createLocalPrintBridge({
    version: '1.1.9',
    spool,
    onPrinterActivity: (info) => received.activity.push(info),
    discoverBluetooth: async () => ({ ok: true, printers: [btPrinter], pairedUnconfigured: [], durationMs: 12 }),
    probeBluetooth: async () => ({ ok: true, reachable: true, printer: btPrinter, status: { ok: true, online: true } }),
    statusBluetooth: async () => ({ ok: true, online: true, offline: false, coverOpen: false, paperOut: false, paperLow: false, cutterError: false, statusSupported: true, statusSource: 'cups-starbluetooth', queueName: 'Star_TSP100IIIBI', address: '00:11:62:60:FB:99' }),
    printRawBluetooth: async (params) => {
      if (failBt) return { ok: false, printed: false, queueName: params.queueName || 'Star_TSP100IIIBI', error: 'Bluetooth Offline' };
      received.print = params;
      return { ok: true, printed: true, transport: 'bluetooth', queueName: params.queueName || 'Star_TSP100IIIBI', address: '00:11:62:60:FB:99', bytesWritten: params.bytes.length };
    },
    printRawBatchBluetooth: async (params) => {
      received.batch = params;
      return { ok: true, printed: true, batch: true, count: params.payloads.length, transport: 'bluetooth', queueName: params.queueName || 'Star_TSP100IIIBI', bytesWritten: params.payloads.reduce((s, b) => s + b.length, 0) };
    },
    kickDrawerBluetooth: async (params) => {
      received.kick = params;
      return { ok: true, kicked: true, transport: 'bluetooth', queueName: params.queueName || 'Star_TSP100IIIBI', bytesWritten: 1 };
    },
  });

  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  const trustedOrigin = 'https://commander.smarter.poker';

  try {
    const health = await requestJson(started.port, { path: '/health', headers: { Origin: trustedOrigin } });
    assert.equal(health.status, 200);
    assert.equal(health.json.capabilities.bluetoothStar, true);

    const disc = await requestJson(started.port, { method: 'POST', path: '/bluetooth/discover', headers: { Origin: trustedOrigin }, body: {} });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.printers.length, 1);
    assert.equal(disc.json.printers[0].queueName, 'Star_TSP100IIIBI');

    const probe = await requestJson(started.port, { method: 'POST', path: '/bluetooth/probe', headers: { Origin: trustedOrigin }, body: { queueName: 'Star_TSP100IIIBI' } });
    assert.equal(probe.status, 200);
    assert.equal(probe.json.reachable, true);

    const status = await requestJson(started.port, { method: 'POST', path: '/bluetooth/status', headers: { Origin: trustedOrigin }, body: { queueName: 'Star_TSP100IIIBI' } });
    assert.equal(status.status, 200);
    assert.equal(status.json.online, true);

    const b1 = Buffer.from([0x1b, 0x2a, 0x72, 0x41, 0x1b, 0x2a, 0x72, 0x42]).toString('base64');
    const printed = await requestJson(started.port, {
      method: 'POST',
      path: '/bluetooth/print-raw',
      headers: { Origin: trustedOrigin },
      body: { queueName: 'Star_TSP100IIIBI', bytesBase64: b1, openDrawer: true, buzzer: true, title: 'Buy-In #1' },
    });
    assert.equal(printed.status, 200);
    assert.equal(printed.json.printed, true);
    assert.equal(received.print.openDrawer, true);
    assert.equal(received.print.buzzer, true);

    const batch = await requestJson(started.port, {
      method: 'POST',
      path: '/bluetooth/print-raw-batch',
      headers: { Origin: trustedOrigin },
      body: { queueName: 'Star_TSP100IIIBI', payloadsBase64: [b1, b1], openDrawerOnLast: true },
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.json.batch, true);
    assert.equal(batch.json.count, 2);

    const kick = await requestJson(started.port, {
      method: 'POST',
      path: '/bluetooth/kick-drawer',
      headers: { Origin: trustedOrigin },
      body: { queueName: 'Star_TSP100IIIBI' },
    });
    assert.equal(kick.status, 200);
    assert.equal(kick.json.kicked, true);

    // Offline Bluetooth print with spoolOnFailure persists and recovers on /spool/retry
    failBt = true;
    const failed = await requestJson(started.port, {
      method: 'POST',
      path: '/bluetooth/print-raw',
      headers: { Origin: trustedOrigin },
      body: { queueName: 'Star_TSP100IIIBI', bytesBase64: b1, spoolOnFailure: true, title: 'Offline BT Receipt' },
    });
    assert.equal(failed.status, 200);
    assert.equal(failed.json.printed, false);
    assert.equal(failed.json.spooled, true);
    assert.equal(failed.json.spoolCount, 1);

    failBt = false;
    const retried = await requestJson(started.port, {
      method: 'POST',
      path: '/spool/retry',
      headers: { Origin: trustedOrigin },
      body: {},
    });
    assert.equal(retried.status, 200);
    assert.equal(retried.json.succeeded, 1);
    assert.equal(retried.json.remaining, 0);

    // Untrusted origin blocked
    const evil = await requestJson(started.port, {
      method: 'POST',
      path: '/bluetooth/discover',
      headers: { Origin: 'https://evil.example' },
      body: {},
    });
    assert.equal(evil.status, 403);
  } finally {
    await bridge.close();
  }
});
