import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const windowsOnly = process.platform === 'win32' ? false : 'Requires Windows Graphics Capture.';
const fixturePath = process.env.DSH_UIA_TEST_FIXTURE;
const fixtureOnly = windowsOnly || (!fixturePath && 'Set DSH_UIA_TEST_FIXTURE to the owned Win32 fixture.');

function native(operation, args, timeoutMs = 20_000) {
  const driver = fileURLToPath(new URL('./fixtures/capture-driver.mjs', import.meta.url));
  const addon = fileURLToPath(new URL(`../packages/win32-${process.arch}/bin/uia.node`, import.meta.url));
  const child = spawn(process.execPath, [driver, addon], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced', windowsHide: true,
  });
  let failure;
  let response;
  let received = false;
  let started = false;
  let stderr = '';
  return new Promise((resolve, reject) => {
    let timer;
    function deadline(phase, duration) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        failure = Object.assign(new Error(`Native capture driver ${phase} exceeded ${duration} ms and was terminated.`), { phase, started });
        child.kill();
      }, duration);
    }
    deadline('startup', 20_000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8_192); });
    child.stdout.on('data', () => {
      failure ??= new Error('Native capture driver emitted unexpected stdout.');
      child.kill();
    });
    child.on('message', message => {
      if (message?.phase === 'started' && !started && !received) {
        started = true;
        deadline('operation', timeoutMs);
        return;
      }
      if (!started || received || (message?.phase !== 'result' && message?.phase !== 'error')) {
        failure ??= new Error('Native capture driver emitted an invalid response.');
        child.kill();
        return;
      }
      received = true;
      if (message.phase === 'error') failure ??= new Error(message.message);
      else response = message.value;
    });
    child.once('error', error => { failure ??= error; });
    // A reply is insufficient: every result waits for process and stdio closure, including after a forced stop.
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0 || signal !== null || !received) reject(new Error(`Native capture driver exited (${code}, ${signal}): ${stderr}`));
      else resolve(response);
    });
    child.send({ operation, args }, error => {
      if (error) { failure ??= error; child.kill(); }
    });
  });
}

function options(window, extra = {}) {
  return {
    windowHandle: window.windowHandle, processId: window.processId,
    maxFramePixels: 16_000_000, maxImagePixels: 8_000_000, maxDimension: 8_192,
    maxImageBytes: 4_000_000, timeoutMs: 10_000, ...extra,
  };
}

function failed(reply, code) {
  assert.equal(reply.value, undefined);
  assert.equal(reply.error?.code, code, JSON.stringify(reply.error));
  assert.equal(typeof reply.error.message, 'string');
}

function succeeded(reply) {
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.ok(reply.value);
  assert.ok(Buffer.isBuffer(reply.value.png));
  return reply.value;
}

// Decode WIC's lossless RGBA PNG independently of the native encoder, including all standard row filters.
function decodePng(data) {
  assert.deepEqual(data.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(data.subarray(12, 16).toString(), 'IHDR');
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  assert.equal(data[24], 8, 'Fixture PNG uses eight-bit channels.');
  assert.equal(data[25], 6, 'Fixture PNG preserves RGBA pixels.');
  assert.equal(data[28], 0, 'Fixture PNG is not interlaced.');
  const compressed = [];
  let ended = false;
  for (let offset = 8; offset < data.length;) {
    const length = data.readUInt32BE(offset);
    const kind = data.subarray(offset + 4, offset + 8).toString();
    const end = offset + 12 + length;
    assert.ok(end <= data.length, 'PNG chunk fits in the exact output.');
    if (kind === 'IDAT') compressed.push(data.subarray(offset + 8, offset + 8 + length));
    if (kind === 'IEND') { assert.equal(end, data.length); ended = true; }
    offset = end;
  }
  assert.equal(ended, true, 'PNG contains a terminal chunk without unused buffer capacity.');
  const stride = width * 4;
  const raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: (stride + 1) * height });
  assert.equal(raw.length, (stride + 1) * height);
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    assert.ok(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const above = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const corner = y > 0 && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0;
      const estimate = left + above - corner;
      const distances = [Math.abs(estimate - left), Math.abs(estimate - above), Math.abs(estimate - corner)];
      const paeth = distances[0] <= distances[1] && distances[0] <= distances[2] ? left
        : distances[1] <= distances[2] ? above : corner;
      const prediction = [0, left, above, Math.floor((left + above) / 2), paeth][filter];
      pixels[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + prediction) & 255;
    }
  }
  return { width, height, pixels };
}

async function ownedFixture(t) {
  const child = spawn(fixturePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const messages = [];
  const pending = [];
  let failure;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8_192); });
  function fail(error) {
    failure = error;
    for (const entry of pending.splice(0)) { clearTimeout(entry.timer); entry.reject(error); }
  }
  const closed = new Promise(resolve => {
    child.once('error', fail);
    child.once('close', (code, signal) => {
      fail(new Error(`Owned capture fixture exited (${code}, ${signal}): ${stderr}`));
      resolve();
    });
  });
  child.stdin.on('error', fail);
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch (cause) { fail(new Error('Owned capture fixture emitted invalid JSON.', { cause })); return; }
    const next = pending.shift();
    if (next) { clearTimeout(next.timer); next.resolve(message); }
    else messages.push(message);
  });
  function next() {
    if (failure) return Promise.reject(failure);
    if (messages.length > 0) return Promise.resolve(messages.shift());
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: undefined };
      entry.timer = setTimeout(() => fail(new Error('Owned capture fixture did not reply.')), 10_000);
      pending.push(entry);
    });
  }
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null && !failure) child.stdin.end('close\n');
    const killTimer = setTimeout(() => child.kill(), 2_000);
    try { await closed; }
    finally { clearTimeout(killTimer); lines.close(); }
  });
  const ready = await next();
  assert.equal(ready.event, 'ready');
  assert.equal(ready.processId, child.pid);
  assert.equal(ready.visible, true);
  return {
    ...ready,
    async command(command) {
      const reply = next();
      child.stdin.write(`${command}\n`);
      const value = await reply;
      assert.equal(value.event, 'capture-state');
      assert.equal(value.ok, true, `Fixture command ${command} failed.`);
      return value;
    },
  };
}

test('the native driver hard deadline interrupts synchronous work and waits for process closure', { timeout: 30_000 }, async () => {
  await assert.rejects(native('fixture-stall', undefined, 1_000), error => {
    assert.equal(error.started, true, 'The negative-control driver reached its synchronous stall.');
    assert.equal(error.phase, 'operation', 'A slow process startup is not evidence of an interrupted synchronous operation.');
    assert.match(error.message, /was terminated/);
    return true;
  });
});

test('capture exports probe WGC without creating a UIA session and validate raw numeric input', { skip: windowsOnly, timeout: 150_000 }, async () => {
  assert.equal(typeof await native('captureSupported'), 'boolean');
  for (const extra of [{ processId: 0 }, { processId: 1.5 }, { maxFramePixels: Number.NaN }, { timeoutMs: 0 }, { windowHandle: '0x0' }]) {
    failed(await native('captureWindow', options({ windowHandle: '0x1', processId: 1 }, extra)), 'CAPTURE_INVALID_ARGUMENT');
  }
});

test('WGC captures only the owned window, preserves crops and refuses protected or unavailable targets', { skip: fixtureOnly, timeout: 300_000 }, async t => {
  assert.equal(await native('captureSupported'), true, 'The configured Windows fixture run requires WGC support; no image evidence may be silently skipped.');
  const fixture = await ownedFixture(t);

  await t.test('returns an exact PNG without changing the foreground window', async () => {
    const before = await fixture.command('capture-state');
    const value = succeeded(await native('captureWindow', options(fixture)));
    const decoded = decodePng(value.png);
    assert.equal(value.windowHandle, fixture.windowHandle);
    assert.equal(value.processId, fixture.processId);
    assert.equal(value.sourceWidth, decoded.width);
    assert.equal(value.sourceHeight, decoded.height);
    // WGC may omit DWM's invisible outer border; a whole monitor cannot satisfy these owned-window bounds.
    assert.ok(value.sourceWidth >= fixture.clientSize.width && value.sourceWidth <= fixture.windowSize.width);
    assert.ok(value.sourceHeight >= fixture.clientSize.height && value.sourceHeight <= fixture.windowSize.height);
    assert.deepEqual(value.region, { left: 0, top: 0, width: decoded.width, height: decoded.height });
    assert.ok(value.png.length <= 4_000_000);
    assert.ok(decoded.pixels.includes(Buffer.from([...fixture.background, 255])), 'Captured pixels contain the fixture background in RGB order.');
    assert.equal((await fixture.command('capture-state')).foregroundWindowHandle, before.foregroundWindowHandle);
  });

  await t.test('reads the selected surface even while an independent opaque window covers it', async () => {
    assert.equal((await fixture.command('cover')).covered, true);
    try {
      const value = succeeded(await native('captureWindow', options(fixture)));
      assert.ok(decodePng(value.png).pixels.includes(Buffer.from([...fixture.background, 255])), 'Occluded target pixels remain visible in WGC.');
    } finally { await fixture.command('uncover'); }
  });

  await t.test('returns exact crop dimensions and rejects whole-frame, image and encoded-byte limits', async () => {
    const region = { left: 10, top: 10, width: 32, height: 24 };
    const value = succeeded(await native('captureWindow', options(fixture, { region })));
    const decoded = decodePng(value.png);
    assert.deepEqual(value.region, region);
    assert.equal(decoded.width, 32);
    assert.equal(decoded.height, 24);
    assert.ok(value.sourceWidth > region.width && value.sourceHeight > region.height);
    failed(await native('captureWindow', options(fixture, { region, maxFramePixels: 1 })), 'CAPTURE_RESULT_LIMIT');
    failed(await native('captureWindow', options(fixture, { region, maxImagePixels: 32 * 24 - 1 })), 'CAPTURE_RESULT_LIMIT');
    failed(await native('captureWindow', options(fixture, { region, maxImageBytes: 8 })), 'CAPTURE_RESULT_LIMIT');
    failed(await native('captureWindow', options(fixture, { region, maxImageBytes: 57 })), 'CAPTURE_RESULT_LIMIT');
    failed(await native('captureWindow', options(fixture, { region: { left: 2_000_000, top: 0, width: 1, height: 1 } })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureWindow', options(fixture, { processId: fixture.processId + 1 })), 'CAPTURE_WINDOW_UNAVAILABLE');
    // A failed capture leaves no persistent session or frame behind.
    succeeded(await native('captureWindow', options(fixture, { region })));
  });

  await t.test('refuses hidden and minimized windows without restoring them', async () => {
    assert.equal((await fixture.command('hide')).visible, false);
    failed(await native('captureWindow', options(fixture)), 'CAPTURE_WINDOW_UNAVAILABLE');
    assert.equal((await fixture.command('capture-state')).visible, false);
    await fixture.command('restore');
    assert.equal((await fixture.command('minimize')).minimized, true);
    failed(await native('captureWindow', options(fixture)), 'CAPTURE_WINDOW_UNAVAILABLE');
    assert.equal((await fixture.command('capture-state')).minimized, true);
    await fixture.command('restore');
  });

  await t.test('honors the owned window display-affinity protection', async () => {
    const state = await fixture.command('protect');
    assert.equal(state.affinityKnown, true);
    assert.notEqual(state.affinity, 0);
    try { failed(await native('captureWindow', options(fixture)), 'CAPTURE_ACCESS_DENIED'); }
    finally { await fixture.command('unprotect'); }
  });
});
