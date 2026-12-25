/** Real Windows native tests for `./input` (UIPI, postClick, kill-switch) and `./overlay` (WDA_EXCLUDEFROMCAPTURE). */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { inflateSync } from 'node:zlib';

import { captureWindow } from '@deepseek-ai/node-addon-system/capture';
import {
  InputError,
  interruptInput,
  keyCombo,
  pointerClick,
  postClick,
  queryIntegrityLevel,
  typeText,
} from '@deepseek-ai/node-addon-system/input';
import { OverlayError, OverlaySession, overlaySupported } from '@deepseek-ai/node-addon-system/overlay';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const windowsOnly = process.platform === 'win32' ? false : 'Requires Windows native input and overlay.';
const fixturePath = process.env.DSH_UIA_TEST_FIXTURE;
const fixtureOnly = windowsOnly || (!fixturePath && 'Set DSH_UIA_TEST_FIXTURE to the owned Win32 fixture.');

const KLEIN_BLUE = Buffer.from([0x00, 0x2F, 0xA7, 0xFF]);
const MECHA_RED = Buffer.from([0xE6, 0x2E, 0x2D, 0xFF]);

function decodePng(bytes) {
  const data = Buffer.from(bytes);
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const compressed = [];
  for (let offset = 8; offset < data.length;) {
    const length = data.readUInt32BE(offset);
    const kind = data.subarray(offset + 4, offset + 8).toString();
    if (kind === 'IDAT') compressed.push(data.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const stride = width * 4;
  const raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: (stride + 1) * height });
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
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

function countColor(decoded, color) {
  let count = 0;
  for (let offset = 0; offset < decoded.pixels.length; offset += 4) {
    if (decoded.pixels[offset] === color[0]
      && decoded.pixels[offset + 1] === color[1]
      && decoded.pixels[offset + 2] === color[2]
      && decoded.pixels[offset + 3] === color[3]) {
      count += 1;
    }
  }
  return count;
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
      fail(new Error(`Owned input fixture exited (${code}, ${signal}): ${stderr}`));
      resolve();
    });
  });
  child.stdin.on('error', fail);
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch (cause) { fail(new Error('Owned input fixture emitted invalid JSON.', { cause })); return; }
    const next = pending.shift();
    if (next) { clearTimeout(next.timer); next.resolve(message); }
    else messages.push(message);
  });
  function next() {
    if (failure) return Promise.reject(failure);
    if (messages.length > 0) return Promise.resolve(messages.shift());
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: undefined };
      entry.timer = setTimeout(() => fail(new Error('Owned input fixture did not reply.')), 10_000);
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
  return {
    ...ready,
    async state() {
      const reply = next();
      child.stdin.write('state\n');
      const value = await reply;
      assert.equal(value.event, 'state');
      return value;
    },
    async captureState() {
      const reply = next();
      child.stdin.write('capture-state\n');
      const value = await reply;
      assert.equal(value.event, 'capture-state');
      return value;
    },
  };
}

function readSnapshot(windowHandle) {
  const require = createRequire(import.meta.url);
  const { UiaSession } = require(fileURLToPath(new URL(`../packages/win32-${process.arch}/bin/uia.node`, import.meta.url)));
  const session = new UiaSession(randomUUID(), {
    connectionTimeoutMs: 1_000,
    transactionTimeoutMs: 3_000,
    snapshotTtlMs: 30_000,
  });
  try {
    const reply = session.snapshot({
      windowHandle,
      maxNodes: 500,
      maxScanNodes: 2_000,
      maxDepth: 16,
      maxTextChars: 4_096,
      maxResultBytes: 1_000_000,
    });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.value;
  } finally {
    session.close();
  }
}

test('queryIntegrityLevel inspects self and fails closed on Windows System PID 4', { skip: windowsOnly }, () => {
  const selfLevel = queryIntegrityLevel(process.pid);
  assert.ok(['low', 'medium', 'high', 'system'].includes(selfLevel), `unexpected self level: ${selfLevel}`);
  const systemLevel = queryIntegrityLevel(4);
  assert.equal(systemLevel, 'unknown');
  assert.throws(
    () => queryIntegrityLevel(0),
    error => error instanceof InputError && error.code === 'INPUT_INVALID_ARGUMENT',
  );
  assert.throws(
    () => postClick({ windowHandle: '0x1', processId: 4, x: 1, y: 1, button: 'left' }),
    error => error instanceof InputError && error.code === 'INPUT_UIPI_BLOCKED',
  );
  assert.throws(
    () => pointerClick({ windowHandle: '0x1', processId: 4, x: 1, y: 1, button: 'left' }),
    error => error instanceof InputError && error.code === 'INPUT_UIPI_BLOCKED',
  );
});

test('input validation rejects invalid Tier-2 and Tier-3 arguments before touching Win32', { skip: windowsOnly }, () => {
  assert.throws(
    () => keyCombo({ windowHandle: '0x1', processId: 1, keys: ['not-a-key'] }),
    error => error instanceof InputError && error.code === 'INPUT_INVALID_ARGUMENT',
  );
  assert.throws(
    () => typeText({ windowHandle: '0x1', processId: 1, text: 'a\0b' }),
    error => error instanceof InputError && error.code === 'INPUT_INVALID_ARGUMENT',
  );
  assert.throws(
    () => typeText({ windowHandle: '0x1', processId: 1, text: 'a'.repeat(32_769) }),
    error => error instanceof InputError && error.code === 'INPUT_INVALID_ARGUMENT',
  );
});

test('postClick invokes the owned button without stealing foreground focus and enforces class allowlists', { skip: fixtureOnly, timeout: 60_000 }, async t => {
  const fixture = await ownedFixture(t);
  const snapshot = readSnapshot(fixture.windowHandle);
  const button = snapshot.nodes.find(node => node.automationId === '101');
  assert.ok(button, 'Invoke test button must exist');
  const relX = button.bounds.left - snapshot.windowBounds.left + Math.floor(button.bounds.width / 2);
  const relY = button.bounds.top - snapshot.windowBounds.top + Math.floor(button.bounds.height / 2);

  assert.throws(
    () => postClick({
      windowHandle: fixture.windowHandle,
      processId: fixture.processId,
      x: relX,
      y: relY,
      button: 'left',
      allowedWindowClasses: ['DefinitelyWrongClass'],
    }),
    error => error instanceof InputError && error.code === 'INPUT_UNSUPPORTED_TARGET',
  );

  assert.throws(
    () => postClick({
      windowHandle: fixture.windowHandle,
      processId: fixture.processId,
      x: relX,
      y: relY,
      button: 'left',
      allowedWindowClasses: [],
    }),
    error => error instanceof InputError && error.code === 'INPUT_UNSUPPORTED_TARGET',
  );

  // Client-area click proves postClick itself never calls SetForegroundWindow.
  const beforeFocus = await fixture.captureState();
  const clientResult = postClick({
    windowHandle: fixture.windowHandle,
    processId: fixture.processId,
    x: snapshot.windowBounds.width - 30,
    y: snapshot.windowBounds.height - 30,
    button: 'left',
    allowedWindowClasses: ['dshuiaownedtestwindow'],
  });
  assert.deepEqual(clientResult, { completed: true, deliveryGuarantee: 'best_effort_win32_message' });
  const afterClientFocus = await fixture.captureState();
  assert.equal(afterClientFocus.foregroundWindowHandle, beforeFocus.foregroundWindowHandle);

  // Standard Win32 BUTTON controls may call SetFocus inside ButtonWndProc on WM_LBUTTONDOWN.
  const beforeState = await fixture.state();
  const result = postClick({
    windowHandle: fixture.windowHandle,
    processId: fixture.processId,
    x: relX,
    y: relY,
    button: 'left',
    allowedWindowClasses: ['dshuiaownedtestwindow'],
  });
  assert.deepEqual(result, { completed: true, deliveryGuarantee: 'best_effort_win32_message' });
  const afterState = await fixture.state();
  assert.equal(afterState.invokes, beforeState.invokes + 1);
});

test('OverlaySession enforces WDA_EXCLUDEFROMCAPTURE and leaks zero accent pixels into WGC captures', { skip: fixtureOnly, timeout: 60_000 }, async t => {
  assert.equal(overlaySupported(), true);
  const fixture = await ownedFixture(t);
  const snapshot = readSnapshot(fixture.windowHandle);
  const bounds = snapshot.windowBounds;

  const captureOpts = {
    windowHandle: fixture.windowHandle,
    processId: fixture.processId,
    maxFramePixels: 16_000_000,
    maxImagePixels: 8_000_000,
    maxDimension: 8_192,
    maxImageBytes: 4_000_000,
    timeoutMs: 10_000,
  };
  const baseline = decodePng(captureWindow(captureOpts).png);
  assert.equal(countColor(baseline, KLEIN_BLUE), 0, 'baseline fixture has no Klein Blue pixels');
  assert.equal(countColor(baseline, MECHA_RED), 0, 'baseline fixture has no Mecha Red pixels');

  const overlay = new OverlaySession('M3 HUD Test');
  t.after(() => overlay.close());

  assert.throws(
    () => overlay.showTarget({ left: bounds.left, top: bounds.top, width: 0, height: 10, theme: 'day' }),
    error => error instanceof OverlayError && error.code === 'OVERLAY_INVALID_ARGUMENT',
  );
  assert.throws(
    () => overlay.showTarget({ left: bounds.left, top: bounds.top, width: 100, height: 100, theme: 'dusk' }),
    error => error instanceof OverlayError && error.code === 'OVERLAY_INVALID_ARGUMENT',
  );

  overlay.showTarget({
    left: bounds.left,
    top: bounds.top,
    width: bounds.width,
    height: bounds.height,
    theme: 'day',
    label: 'Day 小蓝框',
    crosshairX: bounds.left + Math.floor(bounds.width / 2),
    crosshairY: bounds.top + Math.floor(bounds.height / 2),
  });
  const dayCaptured = decodePng(captureWindow(captureOpts).png);
  assert.equal(countColor(dayCaptured, KLEIN_BLUE), 0, 'Day overlay Klein Blue must not leak into WGC');
  assert.ok(dayCaptured.pixels.includes(Buffer.from([...fixture.background, 255])));

  overlay.showTarget({
    left: bounds.left,
    top: bounds.top,
    width: bounds.width,
    height: bounds.height,
    theme: 'night',
    label: 'Night 机甲红',
    crosshairX: bounds.left + Math.floor(bounds.width / 2),
    crosshairY: bounds.top + Math.floor(bounds.height / 2),
  });
  const nightCaptured = decodePng(captureWindow(captureOpts).png);
  assert.equal(countColor(nightCaptured, MECHA_RED), 0, 'Night overlay Mecha Red must not leak into WGC');
  assert.ok(nightCaptured.pixels.includes(Buffer.from([...fixture.background, 255])));

  overlay.hide();
  overlay.close();
  overlay.close();
  assert.throws(
    () => overlay.hide(),
    error => error instanceof OverlayError && error.code === 'OVERLAY_DISPOSED',
  );
});

test('interruptInput aborts a paced Tier-3 typeText sequence inside a worker thread cleanly', { skip: fixtureOnly, timeout: 60_000 }, async t => {
  const fixture = await ownedFixture(t);
  const workerUrl = new URL('../packages/entry/lib/input.js', import.meta.url).href;
  const worker = new Worker(
    `
      import { parentPort, workerData } from 'node:worker_threads';
      const input = await import(workerData.moduleUrl);
      parentPort.postMessage({ phase: 'ready' });
      try {
        input.typeText({
          windowHandle: workerData.windowHandle,
          processId: workerData.processId,
          text: 'ABCDEFGHIJKLMNOPQRST',
          stepDelayMs: 50,
        });
        parentPort.postMessage({ phase: 'done', ok: true });
      } catch (error) {
        parentPort.postMessage({
          phase: 'done',
          ok: false,
          code: error?.code,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    `,
    {
      eval: true,
      workerData: {
        moduleUrl: workerUrl,
        windowHandle: fixture.windowHandle,
        processId: fixture.processId,
      },
    },
  );
  const startedAt = Date.now();
  const result = await new Promise((resolve, reject) => {
    let abortTimer;
    worker.once('error', reject);
    worker.on('message', message => {
      if (message.phase === 'ready') {
        abortTimer = setTimeout(() => interruptInput(), 120);
      } else if (message.phase === 'done') {
        clearTimeout(abortTimer);
        resolve(message);
      }
    });
  });
  await worker.terminate();
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.ok, false, JSON.stringify(result));
  if (result.code === 'INPUT_INTERRUPTED_BY_USER') {
    assert.ok(elapsedMs < 900, `interruptInput should abort before the 1s sequence ends (got ${elapsedMs}ms)`);
  } else {
    // Non-interactive sessions may refuse SetForegroundWindow without dispatching any keystrokes.
    assert.equal(result.code, 'INPUT_OPERATION_FAILED', JSON.stringify(result));
    assert.match(result.message, /foreground/i);
  }
});
