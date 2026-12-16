'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bt = require('../src/bluetoothPrinter');
const lanPrinter = require('../src/lanPrinter');

test('isValidQueueNameSyntax allows Star Bluetooth queue names and rejects shell/path/office/label names', () => {
  assert.equal(bt.isValidQueueNameSyntax('Star_TSP100IIIBI'), true);
  assert.equal(bt.isValidQueueNameSyntax('Star-TSP143III.BT'), true);
  assert.equal(bt.isValidQueueNameSyntax(''), false);
  assert.equal(bt.isValidQueueNameSyntax('-dEvil'), false);
  assert.equal(bt.isValidQueueNameSyntax('../etc/passwd'), false);
  assert.equal(bt.isValidQueueNameSyntax('Star;rm -rf /'), false);
  assert.equal(bt.isValidQueueNameSyntax('Star TSP100'), false);
  assert.equal(bt.isValidQueueNameSyntax('Brother_QL_820NWB'), false);
  assert.equal(bt.isValidQueueNameSyntax('NIIMBOT_M3'), false);
  assert.equal(bt.isValidQueueNameSyntax('Canon_TS7700_series'), false);
});

test('parseStarBluetoothUri and MAC helpers identify Star TSP100III Bluetooth URIs and reject LAN/USB URIs', () => {
  assert.equal(bt.normalizeMacAddress('00-11-62-60-fb-99'), '00:11:62:60:FB:99');
  assert.equal(bt.normalizeMacAddress('00:11:62:60:fb:99'), '00:11:62:60:FB:99');
  assert.equal(bt.normalizeMacAddress('00116260fb99'), '00:11:62:60:FB:99');
  assert.equal(bt.normalizeMacAddress('not-a-mac'), '');
  assert.equal(bt.isStarBluetoothOui('00:11:62:60:FB:99'), true);
  assert.equal(bt.isStarBluetoothOui('00:12:F3:AA:BB:CC'), true);
  assert.equal(bt.isStarBluetoothOui('09:26:11:06:00:47'), false);

  const starBt = bt.parseStarBluetoothUri('starbluetooth://00-11-62-60-fb-99');
  assert.equal(starBt.isBluetooth, true);
  assert.equal(starBt.isStarBluetooth, true);
  assert.equal(starBt.address, '00:11:62:60:FB:99');

  const mobileBt = bt.parseStarBluetoothUri('starmobilebluetooth://00-12-f3-11-22-33');
  assert.equal(mobileBt.isBluetooth, true);
  assert.equal(mobileBt.isStarBluetooth, true);

  const lanSocket = bt.parseStarBluetoothUri('socket://192.168.0.80:9100');
  assert.equal(lanSocket.isBluetooth, false);
  assert.equal(lanSocket.isStarBluetooth, false);
});

test('parseLpstatOutput, parseLpoptionsOutput, parseCupsStateReasons, and parseMacBluetoothPersistentPorts parse real macOS formats', () => {
  const lpstatRaw = [
    'printer Brother_QL_820NWB is idle.  enabled since Mon Dec 14 10:14:31 2026',
    'printer Star_TSP100IIIBI is idle.  enabled since Wed Dec 16 13:42:11 2026',
    'device for Brother_QL_820NWB: dnssd://Brother%20QL-820NWB._ipp._tcp.local./?uuid=abc',
    'device for Star_TSP100IIIBI: starbluetooth://00-11-62-60-fb-99',
  ].join('\n');

  const parsed = bt.parseLpstatOutput(lpstatRaw);
  assert.equal(parsed.devices.get('Star_TSP100IIIBI'), 'starbluetooth://00-11-62-60-fb-99');
  assert.equal(parsed.states.get('Star_TSP100IIIBI').state, 'idle');
  assert.equal(parsed.states.get('Star_TSP100IIIBI').enabled, true);

  const lpoptRaw = "copies=1 device-uri=starbluetooth://00-11-62-60-fb-99 printer-info='Star TSP100III Bluetooth Receipt Printer' printer-is-accepting-jobs=true printer-location='Bluetooth 00:11:62:60:FB:99 (TSP100-D2481)' printer-make-and-model='Star TSP100 Cutter' printer-state=3 printer-state-reasons=none";
  const opts = bt.parseLpoptionsOutput(lpoptRaw);
  assert.equal(opts['printer-info'], 'Star TSP100III Bluetooth Receipt Printer');
  assert.equal(opts['printer-make-and-model'], 'Star TSP100 Cutter');
  assert.equal(opts['printer-state'], '3');

  const okState = bt.parseCupsStateReasons('none', 3, true);
  assert.equal(okState.online, true);
  assert.equal(okState.coverOpen, false);
  assert.equal(okState.paperOut, false);

  const errState = bt.parseCupsStateReasons('cover-open,com.star-paper_out_error,media-low', 3, true);
  assert.equal(errState.coverOpen, true);
  assert.equal(errState.paperOut, true);
  assert.equal(errState.paperLow, true);

  const stoppedState = bt.parseCupsStateReasons('offline-report', 5, false);
  assert.equal(stoppedState.online, false);
  assert.equal(stoppedState.offline, true);

  const paired = bt.parseMacBluetoothPersistentPorts({
    PersistentPorts: {
      '00:11:62:60:FB:99': { BSDName: 'TSP100-D2481', RFCOMMChannel: 1 },
      '09:26:11:06:00:47': { BSDName: 'M3-I611060047', RFCOMMChannel: 1 },
    },
  });
  assert.equal(paired.length, 1);
  assert.equal(paired[0].bsdName, 'TSP100-D2481');
  assert.equal(paired[0].suggestedUri, 'starbluetooth://00-11-62-60-fb-99');
});

test('discoverBluetoothPrinters, probe, status, raw print, batch print, and drawer kick work end-to-end and reject non-Bluetooth queues', async () => {
  const mockExecFile = (bin, args, _opts, cb) => {
    if (bin === '/usr/bin/lpstat') {
      cb(null, [
        'printer Brother_QL_820NWB is idle.  enabled since Mon Dec 14 10:14:31 2026',
        'printer Canon_TS7700_series is idle.  enabled since Mon Dec 14 12:08:15 2026',
        'printer Star_TSP100IIIBI is idle.  enabled since Wed Dec 16 13:42:11 2026',
        'device for Brother_QL_820NWB: dnssd://Brother._ipp._tcp.local./',
        'device for Canon_TS7700_series: dnssd://Canon._ipps._tcp.local./',
        'device for Star_TSP100IIIBI: starbluetooth://00-11-62-60-fb-99',
      ].join('\n'), '');
      return;
    }
    if (bin === '/usr/bin/lpoptions' && args[1] === 'Star_TSP100IIIBI') {
      cb(null, "printer-info='Star TSP100III Bluetooth Receipt Printer' printer-is-accepting-jobs=true printer-location='Bluetooth 00:11:62:60:FB:99' printer-make-and-model='Star TSP100 Cutter' printer-state=3 printer-state-reasons=none", '');
      return;
    }
    if (bin === '/usr/bin/plutil') {
      cb(null, JSON.stringify({
        PersistentPorts: {
          '00:11:62:60:FB:99': { BSDName: 'TSP100-D2481', RFCOMMChannel: 1 },
        },
      }), '');
      return;
    }
    cb(new Error(`Unexpected exec: ${bin}`), '', '');
  };

  const spawned = [];
  const mockSpawn = (bin, args, inputBuffer) => {
    spawned.push({ bin, args, inputBuffer: Buffer.from(inputBuffer) });
    return { ok: true, code: 0, stdout: 'request id is Star_TSP100IIIBI-301 (0 file(s))\n', stderr: '' };
  };

  const testOpts = {
    _platformForTest: 'darwin',
    _execFileForTest: mockExecFile,
    _spawnRawForTest: mockSpawn,
  };

  const disc = await bt.discoverBluetoothPrinters(testOpts);
  assert.equal(disc.ok, true);
  assert.equal(disc.printers.length, 1);
  assert.equal(disc.printers[0].queueName, 'Star_TSP100IIIBI');
  assert.equal(disc.printers[0].address, '00:11:62:60:FB:99');
  assert.equal(disc.printers[0].protocol, 'star-graphic');
  assert.equal(disc.printers[0].isStarTsp100, true);
  assert.equal(disc.pairedUnconfigured.length, 0);

  const probed = await bt.probeBluetoothPrinter({ queueName: 'Star_TSP100IIIBI' }, testOpts);
  assert.equal(probed.ok, true);
  assert.equal(probed.reachable, true);
  assert.equal(probed.status.online, true);

  const st = await bt.queryBluetoothPrinterStatus({ queueName: 'Star_TSP100IIIBI' }, testOpts);
  assert.equal(st.ok, true);
  assert.equal(st.online, true);
  assert.equal(st.coverOpen, false);
  assert.equal(st.paperOut, false);

  // Refuses office/label/unknown queues
  const badRes = await bt.sendRawToBluetoothPrinter({
    queueName: 'Canon_TS7700_series',
    bytes: Buffer.from([0x1b, 0x2a, 0x72, 0x41]),
  }, testOpts);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.printed, false);

  const badLabelRes = await bt.sendRawToBluetoothPrinter({
    queueName: 'Brother_QL_820NWB',
    bytes: Buffer.from([0x1b, 0x2a, 0x72, 0x41]),
  }, testOpts);
  assert.equal(badLabelRes.ok, false);

  // Single raw print with drawer kick + buzzer
  const slip = Buffer.from([0x1b, 0x2a, 0x72, 0x41, 0x1b, 0x2a, 0x72, 0x42]);
  const printRes = await bt.sendRawToBluetoothPrinter({
    queueName: 'Star_TSP100IIIBI',
    bytes: slip,
    openDrawer: true,
    buzzer: true,
    title: 'Cashier Receipt #101',
  }, testOpts);
  assert.equal(printRes.ok, true);
  assert.equal(printRes.printed, true);
  assert.equal(printRes.transport, 'bluetooth');
  assert.equal(printRes.jobId, 'Star_TSP100IIIBI-301');
  assert.equal(printRes.drawerKicked, true);
  assert.equal(printRes.buzzerFired, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, '/usr/bin/lp');
  assert.deepEqual(spawned[0].args, ['-d', 'Star_TSP100IIIBI', '-o', 'raw', '-t', 'Cashier Receipt #101']);
  const expectedBytes = Buffer.concat([slip, lanPrinter.STAR_CASH_DRAWER_KICK_BYTES, lanPrinter.STAR_BUZZER_BYTES]);
  assert.deepEqual(spawned[0].inputBuffer, expectedBytes);

  // Atomic batch print (2 slips -> single lp -o raw submission)
  const slip2 = Buffer.from([0x1b, 0x2a, 0x72, 0x41, 0x62, 0x00, 0x00, 0x1b, 0x2a, 0x72, 0x42]);
  const batchRes = await bt.sendRawBatchToBluetoothPrinter({
    queueName: 'Star_TSP100IIIBI',
    payloads: [slip, slip2],
    openDrawerOnLast: true,
    title: 'Tournament Dual Copy',
  }, testOpts);
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.printed, true);
  assert.equal(batchRes.batch, true);
  assert.equal(batchRes.count, 2);
  assert.equal(spawned.length, 2);
  assert.deepEqual(
    spawned[1].inputBuffer,
    Buffer.concat([slip, slip2, lanPrinter.STAR_CASH_DRAWER_KICK_BYTES])
  );

  // Cash drawer kick
  const kickRes = await bt.kickBluetoothCashDrawer({ queueName: 'Star_TSP100IIIBI' }, testOpts);
  assert.equal(kickRes.ok, true);
  assert.equal(kickRes.kicked, true);
  assert.equal(spawned.length, 3);
  assert.deepEqual(spawned[2].inputBuffer, lanPrinter.STAR_CASH_DRAWER_KICK_BYTES);
});
