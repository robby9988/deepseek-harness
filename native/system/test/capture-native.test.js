import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const windowsOnly = process.platform === 'win32' ? false : 'Requires Windows Graphics Capture.';
const fixturePath = process.env.DSH_UIA_TEST_FIXTURE;
const fixtureOnly = windowsOnly || (!fixturePath && 'Set DSH_UIA_TEST_FIXTURE to the owned Win32 fixture.');

/** Runs one native operation in a fresh driver process; `onStarted` fires once the driver begins the operation. */
function native(operation, args, timeoutMs = 20_000, onStarted = () => {}) {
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
        onStarted();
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
    /** Writes a command and resolves with the first later message carrying `event`. */
    async signal(command, event) {
      const reply = (async () => {
        for (;;) {
          const value = await next();
          if (value.event === event) return value;
        }
      })();
      child.stdin.write(`${command}\n`);
      return reply;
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

const DARK = Buffer.from([0x0B, 0x0D, 0x11, 0xFF]);
const KLEIN_BLUE = Buffer.from([0x00, 0x2F, 0xA7, 0xFF]);
const MECHA_RED = Buffer.from([0xE6, 0x2E, 0x2D, 0xFF]);
const WHITE = Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]);

function pixelAt(decoded, x, y) {
  const offset = (y * decoded.width + x) * 4;
  return decoded.pixels.subarray(offset, offset + 4);
}

function countColor(decoded, color) {
  let count = 0;
  for (let offset = 0; offset < decoded.pixels.length; offset += 4) {
    if (decoded.pixels[offset] === color[0] && decoded.pixels[offset + 1] === color[1]
      && decoded.pixels[offset + 2] === color[2] && decoded.pixels[offset + 3] === color[3]) count += 1;
  }
  return count;
}

function assertMasked(decoded, rect, label) {
  for (let y = rect.top; y < rect.top + rect.height; y += 1) {
    for (let x = rect.left; x < rect.left + rect.width; x += 1) {
      assert.ok(pixelAt(decoded, x, y).equals(DARK), `${label} pixel (${x}, ${y}) must be #0B0D11, got ${pixelAt(decoded, x, y)}`);
    }
  }
}

/** A successful burst may legitimately omit the PNG for a static layout. */
function burstValue(reply) {
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.ok(reply.value);
  return reply.value;
}

function burstOptions(fixture, extra = {}) {
  return {
    windowHandle: fixture.windowHandle, processId: fixture.processId,
    maxObserveMs: 1_500, quietMs: 400,
    maxFramePixels: 16_000_000, maxImagePixels: 8_000_000, maxDimension: 8_192, maxImageBytes: 4_000_000,
    ...extra,
  };
}

test('captureWindow masks exact window-relative pixels and draws sparse badges', { skip: fixtureOnly, timeout: 300_000 }, async t => {
  const fixture = await ownedFixture(t);
  const plain = succeeded(await native('captureWindow', options(fixture)));
  const decoded = decodePng(plain.png);
  assert.equal(decoded.width, plain.sourceWidth);
  // DWM omits the invisible resize borders: the missing width splits into two sides and the height keeps the bottom.
  const side = fixture.windowSize.width - plain.sourceWidth;
  assert.ok(side >= 0 && side % 2 === 0, `window ${fixture.windowSize.width}px vs frame ${plain.sourceWidth}px`);
  assert.equal(fixture.windowSize.height - plain.sourceHeight, side / 2);
  const inset = side / 2;

  await t.test('paints every masked pixel #0B0D11 and leaves everything else untouched', async () => {
    const mask = { left: 40, top: 60, width: 80, height: 50 };
    const masked = succeeded(await native('captureWindow', options(fixture, { maskRects: [mask] })));
    const md = decodePng(masked.png);
    assert.equal(md.width, decoded.width);
    const frameRect = { left: mask.left - inset, top: mask.top, width: mask.width, height: mask.height };
    assertMasked(md, frameRect, 'mask');
    let compared = 0;
    for (let y = 0; y < md.height; y += 7) {
      for (let x = 0; x < md.width; x += 5) {
        const inside = x >= frameRect.left && x < frameRect.left + frameRect.width && y >= frameRect.top && y < frameRect.top + frameRect.height;
        if (inside) continue;
        assert.ok(pixelAt(md, x, y).equals(pixelAt(decoded, x, y)), `unmasked pixel (${x}, ${y}) changed`);
        compared += 1;
      }
    }
    assert.ok(compared > 1_000);
    assert.ok(countColor(decoded, DARK) < countColor(md, DARK));
  });

  await t.test('masks the UIA password rectangle without exposing its value', async () => {
    const require = createRequire(import.meta.url);
    const { UiaSession } = require(fileURLToPath(new URL(`../packages/win32-${process.arch}/bin/uia.node`, import.meta.url)));
    const api = new UiaSession(randomUUID(), { connectionTimeoutMs: 1_000, transactionTimeoutMs: 3_000, snapshotTtlMs: 30_000 });
    t.after(() => api.close());
    const reply = api.snapshot({ windowHandle: fixture.windowHandle, maxNodes: 500, maxScanNodes: 2_000, maxDepth: 16, maxTextChars: 4_096, maxResultBytes: 1_000_000 });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    const [sensitive] = reply.value.sensitiveRects;
    assert.ok(sensitive && sensitive.width > 0 && sensitive.height > 0);
    assert.equal(reply.value.nodes.find((node) => node.automationId === '106').state, '');
    const masked = succeeded(await native('captureWindow', options(fixture, { maskRects: reply.value.sensitiveRects })));
    const md = decodePng(masked.png);
    assertMasked(md, { left: sensitive.left - inset, top: sensitive.top, width: sensitive.width, height: sensitive.height }, 'sensitive');
    assert.ok(Math.abs(sensitive.width - 260) <= 2 && Math.abs(sensitive.height - 26) <= 2, JSON.stringify(sensitive));
  });

  await t.test('draws Klein Blue and Mecha Red pills with white digits', async () => {
    const badge = { left: 10, top: 10, width: 200, height: 120, label: '1' };
    const day = decodePng(succeeded(await native('captureWindow', options(fixture, { somBadges: [badge], somTheme: 'day' }))).png);
    const klein = countColor(day, KLEIN_BLUE);
    assert.ok(klein > 20, `Klein Blue pixels: ${klein}`);
    assert.ok(countColor(day, WHITE) > 40, 'white border and digit pixels');
    assert.equal(countColor(day, MECHA_RED), 0);
    const night = decodePng(succeeded(await native('captureWindow', options(fixture, { somBadges: [badge], somTheme: 'night' }))).png);
    assert.ok(countColor(night, MECHA_RED) > 20);
    assert.equal(countColor(night, KLEIN_BLUE), 0);
    const capped = decodePng(succeeded(await native('captureWindow', options(fixture, { somBadges: [badge], somMaxBadges: 0 }))).png);
    assert.equal(countColor(capped, KLEIN_BLUE), 0);
    assert.equal(countColor(capped, MECHA_RED), 0);
    // The pill anchors at the target's top-left corner in frame coordinates.
    const pill = { left: badge.left - inset, top: badge.top };
    assert.ok(pixelAt(day, pill.left, pill.top).equals(WHITE), 'pill border at the target corner');
    assert.ok(pixelAt(day, pill.left + 1, pill.top + 1).equals(KLEIN_BLUE), 'pill accent');
  });

  await t.test('rejects invalid overlays before touching the window', async () => {
    failed(await native('captureWindow', options(fixture, { somTheme: 'dusk' })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureWindow', options(fixture, { somBadges: [{ left: 0, top: 0, width: 10, height: 10, label: '12345' }] })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureWindow', options(fixture, { somBadges: [{ left: 0, top: 0, width: 10, height: 10, label: 'a b' }] })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureWindow', options(fixture, { somMaxBadges: 41 })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureWindow', options(fixture, { maskRects: [{ left: 0, top: 0, width: 0, height: 10 }] })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureWindow', options(fixture, { maskRects: [{ left: 1.5, top: 0, width: 10, height: 10 }] })), 'CAPTURE_INVALID_ARGUMENT');
  });

  await t.test('refuses masked pixels when the window moves under the masks', async () => {
    let jittered;
    const reply = await native('captureWindow', options(fixture, { maskRects: [{ left: 40, top: 60, width: 80, height: 50 }] }), 20_000, () => {
      jittered = fixture.signal('jitter', 'jittered');
    });
    failed(reply, 'CAPTURE_TOCTOU_RETRY_REQUIRED');
    assert.ok(jittered, 'the jitter started with the capture');
    await jittered;
    await fixture.command('capture-state');
    // Without masks the same drift is captured normally.
    succeeded(await native('captureWindow', options(fixture)));
  });
});

test('captureBurst fuses static, aligned, drifted, and changing windows', { skip: fixtureOnly, timeout: 300_000 }, async t => {
  const fixture = await ownedFixture(t);

  await t.test('a static window yields no image and a reusable end hash', async () => {
    const still = burstValue(await native('captureBurst', burstOptions(fixture)));
    assert.equal(still.layout, 'static');
    assert.equal(still.dirtyPct, 0);
    assert.equal(still.png, undefined);
    assert.equal(still.quiet, true);
    assert.equal(still.seamContinuity, 'initial');
    assert.deepEqual(still.dirtyBoxes, []);
    assert.match(still.endHash, /^[0-9a-f]{16}$/);
    assert.ok(still.keyframesCaptured >= 1);
    assert.equal(still.anchorWidth, still.sourceWidth);
    assert.equal(still.anchorHeight, still.sourceHeight);
    assert.ok(still.observedMs >= 400 && still.observedMs < 1_500);
    const aligned = burstValue(await native('captureBurst', burstOptions(fixture, { prevEndHash: still.endHash })));
    assert.equal(aligned.seamContinuity, 'aligned');
    assert.equal(aligned.layout, 'static');
    assert.equal(aligned.png, undefined);
    assert.equal(aligned.endHash, still.endHash);
  });

  await t.test('a mismatched previous hash is reported as external drift and keeps the anchor', async () => {
    const drifted = burstValue(await native('captureBurst', burstOptions(fixture, { prevEndHash: 'ffffffffffffffff' })));
    assert.equal(drifted.seamContinuity, 'external_drift_detected');
    assert.equal(drifted.layout, 'anchor_with_roi_strip');
    assert.equal(drifted.dirtyPct, 0);
    assert.ok(Buffer.isBuffer(drifted.png));
    const decoded = decodePng(drifted.png);
    assert.equal(decoded.width, drifted.anchorWidth);
    assert.equal(decoded.height, drifted.anchorHeight);
    assert.deepEqual(drifted.dirtyBoxes, []);
  });

  await t.test('a real repaint produces dirty tiles, boxes, and an anchored composite', async () => {
    let animated;
    const dynamic = burstValue(await native('captureBurst', burstOptions(fixture, { maxObserveMs: 4_000, quietMs: 600 }), 30_000, () => {
      animated = fixture.signal('animate', 'animated');
    }));
    assert.ok(animated, 'the repaint started with the observation');
    await animated;
    assert.ok(dynamic.dirtyPct > 0 && dynamic.dirtyPct <= 100, `dirtyPct ${dynamic.dirtyPct}`);
    assert.ok(dynamic.dirtyBoxes.length > 0);
    for (const box of dynamic.dirtyBoxes) {
      assert.ok(box.width > 0 && box.height > 0 && box.left + box.width <= dynamic.sourceWidth && box.top + box.height <= dynamic.sourceHeight);
    }
    assert.equal(dynamic.quiet, true);
    assert.equal(dynamic.layout, 'anchor_with_roi_strip');
    assert.ok(dynamic.keyframesCaptured >= 2);
    assert.match(dynamic.endHash, /^[0-9a-f]{16}$/);
    assert.ok(Buffer.isBuffer(dynamic.png));
    const decoded = decodePng(dynamic.png);
    assert.ok(decoded.width >= dynamic.anchorWidth, `composite ${decoded.width}px must hold the ${dynamic.anchorWidth}px anchor`);
    assert.ok(decoded.height >= dynamic.anchorHeight + 16, `composite ${decoded.height}px vs anchor ${dynamic.anchorHeight}px`);
    assert.ok(decoded.width <= 8_192 && decoded.width * decoded.height <= 8_000_000);
    assert.ok(dynamic.observedMs >= 600 && dynamic.observedMs < 4_000, `observedMs ${dynamic.observedMs}`);
  });

  await t.test('validates the observation window and the previous hash', async () => {
    failed(await native('captureBurst', burstOptions(fixture, { maxObserveMs: 100, quietMs: 200 })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureBurst', burstOptions(fixture, { prevEndHash: '0123456789ABCDEG' })), 'CAPTURE_INVALID_ARGUMENT');
    failed(await native('captureBurst', burstOptions(fixture, { quietMs: 0 })), 'CAPTURE_INVALID_ARGUMENT');
  });
});