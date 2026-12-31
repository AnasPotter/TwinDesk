'use strict';
// Windows takes about 10 ms to list its network adapters (os.networkInterfaces), and the app waits
// for it. State pushes and beacons heard go by the last look; everything else, and anything after a
// known network change, looks again. Counts looks, not time.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../protocol.js');

const nic = (address) => [{ family: 'IPv4', internal: false, address, netmask: '255.255.255.0' }];
let nics, looks = 0, clock = 1e12;
os.networkInterfaces = () => { looks++; return nics; };
Date.now = () => clock;
require('child_process').execFile = () => {}; // no `route print`
const D = require('../../windows/discovery.js');

const HOME = { 'vEthernet (WSL)': nic('172.20.0.1'), 'Wi-Fi': nic('192.168.1.10'), Ethernet: nic('192.168.50.1') };
const CAFE = { 'Wi-Fi': nic('10.9.0.7') };
const count = (f) => { const n = looks; f(); return looks - n; };

// The real ownAddresses, and the call buildState makes, from each main.js.
function app(file) {
  const src = fs.readFileSync(path.join(__dirname, '../../windows', file), 'utf8').replace(/\r\n/g, '\n');
  const fn = /^function ownAddresses\([\s\S]*?\n}/m.exec(src)[0];
  const call = /^ {4}addresses: (ownAddresses\(.*?\)),(?: \/\/.*)?$/m.exec(src)[1];
  assert.ok(/powerMonitor\.on\('resume', forgetInterfaces\)/.test(src), file + ': looks again after sleep');
  const link = { address: '', snapshot: () => ({ link: { address: link.address } }) };
  const names = ['interfaces', 'recentInterfaces', 'isIPv4', 'ipToInt'];
  const f = new Function('link', ...names, `${fn}\nreturn { pushed: () => ${call}, fresh: () => ownAddresses() };`)(link, ...names.map((n) => D[n]));
  return { ...f, link };
}

function discovery() {
  const d = new D.Discovery({ id: 'self', name: 'PC' });
  d.sock = { send() {} };
  let changes = 0;
  d.on('change', () => changes++);
  d.hear = (id, address) => d._onMessage(Buffer.from(JSON.stringify({ t: P.T.BEACON, v: P.PROTOCOL_VERSION, id, name: id, port: 47800, fp: '', os: P.OS.WIN })), { address, port: 47801 });
  return { d, changes: () => changes };
}

for (const file of ['main.js', 'mesh/main.js']) {
  nics = HOME;
  D.forgetInterfaces();
  const a = app(file);

  // 200 pushes (200 small files received) in a moment: one look.
  assert.strictEqual(count(() => { for (let i = 0; i < 200; i++) a.pushed(); }), 1, file + ': pushes');
  assert.deepStrictEqual(a.pushed(), ['192.168.50.1', '192.168.1.10', '172.20.0.1']);
  // The order goes by the peer of now, and ranking leaves the remembered list as it was.
  a.link.address = '::ffff:172.20.0.9';
  assert.deepStrictEqual(a.pushed(), ['172.20.0.1', '192.168.50.1', '192.168.1.10']);
  a.link.address = '192.168.1.20';
  assert.deepStrictEqual(a.pushed(), ['192.168.1.10', '192.168.50.1', '172.20.0.1']);
  assert.deepStrictEqual(D.recentInterfaces().map((i) => i.name), Object.keys(HOME));

  // Addresses given to another device (pairing QR code, wake, auto-join) are never remembered ones.
  nics = CAFE;
  assert.deepStrictEqual(a.fresh(), ['10.9.0.7']);
  assert.deepStrictEqual(a.pushed(), ['10.9.0.7'], 'and every look renews the memory');

  // Without beacons (discovery off) it still runs out, and a clock set back doesn't keep it.
  nics = HOME;
  clock += 5000;
  assert.strictEqual(a.pushed().length, 3);
  nics = CAFE;
  clock -= 3600e3;
  assert.deepStrictEqual(a.pushed(), ['10.9.0.7']);
  // Sleep and wake.
  nics = HOME;
  D.forgetInterfaces();
  assert.strictEqual(a.pushed().length, 3);
}

// 30 devices nearby for a minute, with a push a second: our own beacon's look is the only one.
{
  nics = HOME;
  const { d } = discovery(), a = app('main.js');
  for (let i = 0; i < 30; i++) d.hear('d' + i, '192.168.1.' + (100 + i));
  d._beacon();
  const n = count(() => {
    for (let s = 0; s < 30; s++) {
      clock += P.BEACON_MS;
      d._beacon();
      for (let i = 0; i < 30; i++) d.hear('d' + i, '192.168.1.' + (100 + i));
      a.pushed(); a.pushed();
    }
  });
  assert.strictEqual(n, 30, 'one look per beacon sent');
  assert.strictEqual(d.found.size, 30);
}

// Another network, at once: beacons go to it, a device heard there gets the right adapter, and a
// state that went out with the old addresses is followed by one with the new.
{
  nics = HOME;
  const { d, changes } = discovery(), a = app('main.js');
  d._beacon();
  d._beacon();
  assert.strictEqual(changes(), 0, 'the same network is no change');
  nics = CAFE;
  d.hear('new', '10.9.0.20');
  assert.deepStrictEqual(d.get('new').routes, [{ address: '10.9.0.20', via: 'Wi-Fi', local: '10.9.0.7' }]);
  nics = HOME;
  D.recentInterfaces();
  nics = CAFE;
  let shown = null;
  d.on('change', () => { shown = a.pushed(); });
  assert.ok([...d._targets()].includes('10.9.0.255'));
  assert.deepStrictEqual(shown, ['10.9.0.7']);
  // An adapter added, then the last one gone.
  nics = { ...CAFE, Ethernet: nic('192.168.50.1') };
  d._beacon();
  assert.deepStrictEqual(shown, ['192.168.50.1', '10.9.0.7']);
  nics = {};
  d._beacon();
  assert.deepStrictEqual(shown, []);
  // A device found or lost: looked at again too.
  nics = CAFE;
  d.emit('change');
  assert.deepStrictEqual(shown, ['10.9.0.7']);
}
console.log('win-adapters-recent: ok');
process.exit(0);
