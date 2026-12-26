import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { KittyGraphicsBridge, encodePng } from '../src/kitty.js';
import { PaneManager } from '../src/pane-manager.js';
import { loadRuntime } from '../src/config.js';

function parseIip(data) {
  const match = data.match(/\x1b\]1337;([^:]+):([^\x07]+)\x07/);
  assert.ok(match, 'expected an OSC 1337 IIP sequence');
  const header = Object.fromEntries(
    match[1].replace(/^File=/, '').split(';').map((part) => {
      const eq = part.indexOf('=');
      return [part.slice(0, eq), part.slice(eq + 1)];
    }),
  );
  return { header, png: Buffer.from(match[2], 'base64') };
}

test('Kitty bridge converts direct RGB/RGBA and PNG transmissions to IIP', () => {
  const bridge = new KittyGraphicsBridge();
  // 2x2 RGB red/green/blue/white
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
  const payload = rgb.toString('base64');
  const result = bridge.push(`\x1b_Gf=24,s=2,v=2,a=T;${payload}\x1b\\`);
  const { header, png } = parseIip(result.data);
  assert.equal(header.inline, '1');
  assert.equal(header.size, String(png.length));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 2);
  const idatStart = png.indexOf('IDAT');
  const idatLen = png.readUInt32BE(idatStart - 4);
  const raw = zlib.inflateSync(png.subarray(idatStart + 4, idatStart + 4 + idatLen));
  assert.equal(raw[0], 0);
  assert.deepEqual([...raw.subarray(1, 4)], [255, 0, 0]);

  // PNG format is passed through byte-for-byte, compressed RGBA is inflated.
  const sourcePng = encodePng(1, 1, Buffer.from([10, 20, 30, 255]), 4);
  const pngResult = bridge.push(`\x1b_Gf=100,c=4,r=2,a=T;${sourcePng.toString('base64')}\x1b\\`);
  const parsed = parseIip(pngResult.data);
  assert.equal(parsed.header.width, '4');
  assert.equal(parsed.header.height, '2');
  assert.equal(parsed.header.preserveAspectRatio, '0');
  assert.ok(parsed.png.equals(sourcePng));

  const rgba = Buffer.from([1, 2, 3, 255, 4, 5, 6, 128, 7, 8, 9, 255, 10, 11, 12, 0]);
  const z = zlib.deflateSync(rgba).toString('base64');
  const compressed = bridge.push(`\x1b_Gf=32,s=2,v=2,o=z,a=T;${z}\x1b\\`);
  assert.equal(compressed.responses.length, 0);
  assert.match(compressed.data, /\x1b\]1337;File=inline=1;size=\d+/);
});

test('Kitty bridge handles chunked APC payloads and split escape sequences', () => {
  const bridge = new KittyGraphicsBridge();
  const png = encodePng(1, 1, Buffer.from([200, 100, 50, 255]), 4);
  const b64 = png.toString('base64');
  const cut = Math.floor(b64.length / 2);
  const first = bridge.push(`\x1b_Gf=100,a=T,i=7,m=1;${b64.slice(0, cut)}\x1b\\`);
  assert.equal(first.data, '');
  assert.deepEqual(first.responses, []);
  // Split the final APC's ST terminator across pushes too.
  const result = bridge.push(`\x1b_Gm=0;${b64.slice(cut)}\x1b`);
  assert.equal(result.data, '');
  const final = bridge.push('\\');
  assert.equal(parseIip(final.data).png.equals(png), true);
  assert.deepEqual(final.responses, ['\x1b_Gi=7;OK\x1b\\']);
});

test('Kitty bridge streams a large APC payload across many chunks without rescanning state drift', () => {
  const width = 80;
  const height = 80;
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 37 + 11) & 0xff;
  const sequence = `\x1b_Gf=24,s=${width},v=${height},a=T,i=23;${raw.toString('base64')}\x1b\\`;
  const reference = new KittyGraphicsBridge();
  const expected = reference.push(sequence);
  const bridge = new KittyGraphicsBridge();
  let data = '';
  const responses = [];
  for (let offset = 0; offset < sequence.length; offset += 97) {
    const result = bridge.push(sequence.slice(offset, offset + 97));
    data += result.data;
    responses.push(...result.responses);
  }
  assert.equal(data, expected.data);
  assert.deepEqual(responses, expected.responses);
  assert.equal(bridge.apcActive, false);
  assert.equal(bridge.pending, '');
});

test('Kitty bridge supports stored images, placement, query and deletes', () => {
  const bridge = new KittyGraphicsBridge();
  const png = encodePng(1, 1, Buffer.from([1, 2, 3, 255]), 4);
  const stored = bridge.push(`\x1b_Gf=100,a=t,i=9,q=1;${png.toString('base64')}\x1b\\`);
  assert.equal(stored.data, '');
  assert.deepEqual(stored.responses, []);

  const placed = bridge.push('\x1b_Ga=p,i=9,c=3,r=2\x1b\\');
  const parsed = parseIip(placed.data);
  assert.equal(parsed.header.width, '3');
  assert.equal(parsed.header.height, '2');
  assert.deepEqual(placed.responses, ['\x1b_Gi=9;OK\x1b\\']);

  const missing = bridge.push('\x1b_Ga=p,i=10\x1b\\');
  assert.deepEqual(missing.responses, ['\x1b_Gi=10;ENOENT:No such image\x1b\\']);

  const query = bridge.push('\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\');
  assert.deepEqual(query.responses, ['\x1b_Gi=31;OK\x1b\\']);
  const featureQuery = bridge.push('\x1b_Ga=q,i=32,e=T,U=1\x1b\\');
  assert.deepEqual(featureQuery.responses, ['\x1b_Gi=32;OK\x1b\\']);

  const deleted = bridge.push('\x1b_Ga=d,d=I,i=9\x1b\\');
  assert.deepEqual(deleted.responses, ['\x1b_Gi=9;OK\x1b\\']);
  assert.equal(bridge.push('\x1b_Ga=p,i=9\x1b\\').responses[0].includes('ENOENT'), true);
});

test('PaneManager translates Kitty output into IIP, records replay and answers queries', () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({ runtime, processScan: false, logger: { warn() {} }, headlessFlushMs: 0 });
  const pane = manager._newPaneRecord({
    id: 'p1',
    title: 'Test',
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    requestedAdapterId: 'shell',
  });
  const procWrites = [];
  const termWrites = [];
  const outputs = [];
  pane.proc = { write: (data) => procWrites.push(data) };
  pane.term = {
    write: (data) => termWrites.push(data),
    buffer: { active: { length: 0, baseY: 0 } },
    rows: 24,
    cols: 80,
  };
  manager.panes.set(pane.id, pane);
  manager.on('output', (event) => outputs.push(event));

  const png = encodePng(1, 1, Buffer.from([255, 0, 0, 255]), 4);
  manager._onData(pane, `before\x1b_Gi=5,f=100,a=T,c=2;${png.toString('base64')}\x1b\\after`);
  manager._onData(pane, '\x1b_Gi=6,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\');

  assert.equal(outputs.length, 1);
  assert.match(outputs[0].data, /^before\x1b\]1337;File=inline=1;size=\d+;width=2;preserveAspectRatio=1:/);
  assert.match(outputs[0].data, /after$/);
  assert.equal(outputs[0].data.includes('\x1b_G'), false);
  assert.match(pane.replay.map((chunk) => chunk.data).join(''), /\x1b\]1337;/);
  assert.deepEqual(procWrites, ['\x1b_Gi=5;OK\x1b\\', '\x1b_Gi=6;OK\x1b\\']);
  assert.equal(termWrites.length, 1);

  pane.deleted = true;
  manager.panes.clear();
  manager.close();
});

test('Kitty bridge delete actions remove by id and all images', () => {
  const bridge = new KittyGraphicsBridge();
  const png = encodePng(1, 1, Buffer.from([1, 2, 3, 255]), 4).toString('base64');
  bridge.push(`\x1b_Ga=t,f=100,i=41;${png}\x1b\\`);
  bridge.push(`\x1b_Ga=t,f=100,i=42;${png}\x1b\\`);
  bridge.push('\x1b_Ga=d,d=i,i=41\x1b\\');
  assert.match(bridge.push('\x1b_Ga=p,i=41\x1b\\').responses[0], /ENOENT/);
  assert.match(bridge.push('\x1b_Ga=p,i=42\x1b\\').responses[0], /OK/);
  bridge.push('\x1b_Ga=d,d=a\x1b\\');
  assert.match(bridge.push('\x1b_Ga=p,i=42\x1b\\').responses[0], /ENOENT/);
  assert.equal(bridge.images.size, 0);
});

test('Kitty bridge drops oversized unterminated APC payloads instead of leaking raw text', () => {
  const bridge = new KittyGraphicsBridge({ maxPayloadBase64: 16, maxApcPending: 24 });
  const first = bridge.push('\x1b_Gi=7,f=100,a=T;ABCDEFGHIJKLMNOP');
  assert.equal(first.data, '');
  assert.match(first.responses.join(''), /EFBIG/);
  const second = bridge.push('QRSTUVWXYZ\x1b\\tail');
  assert.equal(second.data, 'tail');
  assert.deepEqual(bridge.push('next\x1b[31mred\x1b[0m').data, 'next\x1b[31mred\x1b[0m');
});

test('Kitty bridge resets a stale multi-frame transfer abandoned for oversized APC payloads', () => {
  const bridge = new KittyGraphicsBridge({ maxPayloadBase64: 500, maxApcPending: 200 });
  // First frame starts an m=1 transfer.
  const start = bridge.push('\x1b_Gf=100,a=T,i=77,m=1;AAAA\x1b\\');
  assert.deepEqual(start.responses, []);
  assert.ok(bridge.transfer);
  // A continuation frame streams past maxApcPending before its terminator.
  const oversized = bridge.push(`\x1b_Gm=1;${'B'.repeat(250)}`);
  assert.ok(oversized.responses.some((item) => /EFBIG/.test(item) && item.includes('i=77')));
  assert.equal(bridge.transfer, null);
  // The discarded remainder must not leak into output.
  const tail = bridge.push('CCCC\x1b\\');
  assert.equal(tail.data, '');
  // The next image starts clean instead of appending to the stale transfer.
  const png = encodePng(1, 1, Buffer.from([9, 8, 7, 255]), 4);
  const b64 = png.toString('base64');
  const next = bridge.push(`\x1b_Gf=100,a=T,i=78;${b64}\x1b\\`);
  assert.equal(parseIip(next.data).png.equals(png), true);
  assert.deepEqual(next.responses, ['\x1b_Gi=78;OK\x1b\\']);
});

test('Kitty bridge rejects unsupported transports/formats and preserves unrelated output', () => {
  const bridge = new KittyGraphicsBridge();
  const unsupported = bridge.push('\x1b_Gi=5,t=f,a=T;L3RtcC9pbWFnZS5wbmc=\x1b\\');
  assert.match(unsupported.responses[0], /ENOTSUP/);
  assert.equal(unsupported.data, '');

  const badFormat = bridge.push('\x1b_Gf=8,s=1,v=1,a=t,i=6;AA==\x1b\\');
  assert.match(badFormat.responses[0], /ENOTSUP/);

  const tooBig = bridge.push('\x1b_Gf=24,s=5000,v=5000,a=t,i=7;AAAA\x1b\\');
  assert.match(tooBig.responses[0], /EFBIG/);

  const quiet = bridge.push('\x1b_Gf=24,s=1,v=1,a=t,i=8,q=2;AAAA\x1b\\');
  assert.deepEqual(quiet.responses, []);

  const passthrough = bridge.push('before\x1b_Pother;data\x1b\\after');
  assert.equal(passthrough.data, 'before\x1b_Pother;data\x1b\\after');
  assert.deepEqual(passthrough.responses, []);
});
