import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const windowsOnly = process.platform === 'win32' ? false : 'Requires Windows UI Automation.';
const fixturePath = process.env.DSH_UIA_TEST_FIXTURE;
const fixtureOnly = windowsOnly || (!fixturePath && 'Set DSH_UIA_TEST_FIXTURE to the owned Win32 fixture.');
const sessionOptions = { connectionTimeoutMs: 1_000, transactionTimeoutMs: 3_000, snapshotTtlMs: 30_000 };

function session(options = sessionOptions) {
  const require = createRequire(import.meta.url);
  const file = fileURLToPath(new URL(`../packages/win32-${process.arch}/bin/uia.node`, import.meta.url));
  const { UiaSession } = require(file);
  return new UiaSession(randomUUID(), options);
}

function snapshotOptions(windowHandle, overrides = {}) {
  return { windowHandle, maxNodes: 500, maxScanNodes: 2_000, maxDepth: 16, maxTextChars: 4_096, maxResultBytes: 1_000_000, ...overrides };
}

function capture(api, windowHandle, overrides) {
  const reply = api.snapshot(snapshotOptions(windowHandle, overrides));
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.ok(reply.value);
  return reply.value;
}

function control(snapshot, automationId) {
  const node = snapshot.nodes.find((candidate) => candidate.automationId === automationId);
  assert.ok(node, `Fixture control ${automationId} is absent from the returned tree.`);
  return node;
}

function actionSucceeded(reply) {
  assert.equal(reply.completed, true, JSON.stringify(reply.error));
  assert.equal(reply.error, undefined);
}

function actionFailed(reply, code) {
  assert.equal(reply.completed, false);
  assert.equal(reply.error?.code, code, JSON.stringify(reply.error));
}

async function ownedFixture(t) {
  // A configured but missing/broken executable is a CI failure, never a silent skip.
  const child = spawn(fixturePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const queued = [];
  const pending = new Set();
  let failure;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });

  function fail(error) {
    failure = error;
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  const exited = new Promise((resolve) => {
    child.once('error', (error) => { fail(error); resolve(); });
    child.once('exit', (code, signal) => {
      fail(new Error(`Owned UIA fixture exited (${code}, ${signal}): ${stderr}`));
      resolve();
    });
  });
  child.stdin.on('error', fail);
  lines.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch (cause) {
      fail(new Error('Owned UIA fixture emitted invalid JSON.', { cause }));
      return;
    }
    const match = [...pending].find((entry) => entry.event === message.event);
    if (match) {
      clearTimeout(match.timer);
      pending.delete(match);
      match.resolve(message);
    } else {
      queued.push(message);
    }
  });

  function next(event) {
    if (failure) return Promise.reject(failure);
    const index = queued.findIndex((message) => message.event === event);
    if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const entry = { event, resolve, reject, timer: undefined };
      entry.timer = setTimeout(() => {
        pending.delete(entry);
        reject(new Error(`Owned UIA fixture did not emit ${event}.`));
      }, 10_000);
      pending.add(entry);
    });
  }

  function command(text, event) {
    const result = next(event);
    child.stdin.write(`${text}\n`);
    return result;
  }

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null && !failure) child.stdin.end('close\n');
    const killTimer = setTimeout(() => child.kill(), 2_000);
    try { await exited; } finally {
      clearTimeout(killTimer);
      lines.close();
    }
  });

  const ready = await next('ready');
  assert.equal(ready.processId, child.pid);
  assert.match(ready.windowHandle, /^0x[0-9a-f]+$/);
  assert.equal(ready.visible, true);
  return {
    ...ready,
    exited,
    state: () => command('state', 'state'),
    captureState: () => command('capture-state', 'capture-state'),
    animate: () => command('animate', 'animated'),
    jitter: () => command('jitter', 'jittered'),
    destroyEdit: () => command('destroy-edit', 'edit-destroyed'),
    async waitForState(predicate) {
      const deadline = performance.now() + 5_000;
      for (;;) {
        const state = await command('state', 'state');
        if (predicate(state)) return state;
        if (performance.now() >= deadline) assert.fail(`Fixture state did not converge: ${JSON.stringify(state)}`);
        await delay(25);
      }
    },
  };
}

test('native UIA session construction and idempotent close never inspect the desktop', { skip: windowsOnly, timeout: 15_000 }, () => {
  const api = session();
  api.close();
  api.close();
  const reply = api.snapshot(snapshotOptions('0x1'));
  assert.equal(reply.value, undefined);
  assert.equal(reply.error?.code, 'UIA_DISPOSED');
  actionFailed(api.invoke('expired', 'expired'), 'UIA_DISPOSED');
});

test('an unpackaged host can repeat OCR and notification availability probes', { skip: windowsOnly, timeout: 15_000 }, () => {
  const script = `
    import assert from 'node:assert/strict';
    import { ocrSupported } from '@deepseek-ai/node-addon-system/ocr';
    import { notificationsAccess } from '@deepseek-ai/node-addon-system/notifications';
    for (let count = 0; count < 2; count++) {
      assert.equal(ocrSupported(), false);
      assert.equal(notificationsAccess(), 'unavailable');
    }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
});

test('native UIA bounded tree and actions use only the owned Win32 fixture', { skip: fixtureOnly, timeout: 90_000 }, async (t) => {
  const fixture = await ownedFixture(t);
  const api = session();
  t.after(() => api.close());

  await t.test('reads cached control metadata without exposing password values', () => {
    const snapshot = capture(api, fixture.windowHandle);
    assert.equal(snapshot.windowHandle, fixture.windowHandle);
    assert.equal(snapshot.processId, fixture.processId);
    assert.equal(snapshot.truncated, false);
    const button = control(snapshot, '101');
    assert.equal(button.name, 'Invoke test');
    assert.ok(button.patterns.includes('invoke'));
    assert.ok(control(snapshot, '102').patterns.includes('value'));
    assert.equal(control(snapshot, '103').enabled, false);
    assert.equal(control(snapshot, '106').password, true);
    assert.equal(JSON.stringify(snapshot).includes('secret-not-in-snapshot'), false);
    for (const node of snapshot.nodes) {
      assert.ok(node.bounds.width >= 0 && node.bounds.height >= 0);
      assert.equal(Object.hasOwn(node, 'value'), false);
      if (node.parentId) assert.ok(snapshot.nodes.some((parent) => parent.id === node.parentId));
    }
  });

  await t.test('invokes once, verifies the independent window state, and consumes the snapshot', async () => {
    const snapshot = capture(api, fixture.windowHandle);
    const button = control(snapshot, '101');
    actionSucceeded(api.invoke(snapshot.snapshotId, button.id));
    await fixture.waitForState((state) => state.invokes === 1);
    actionFailed(api.invoke(snapshot.snapshotId, button.id), 'UIA_STALE_SNAPSHOT');
    assert.equal((await fixture.state()).invokes, 1);
  });

  await t.test('sets Unicode text through Value and preserves UTF-16 validation', async () => {
    const snapshot = capture(api, fixture.windowHandle, { maxTextChars: 3 });
    const edit = control(snapshot, '102');
    actionFailed(api.setValue(snapshot.snapshotId, edit.id, '😀😀'), 'UIA_INVALID_ARGUMENT');
    actionSucceeded(api.setValue(snapshot.snapshotId, edit.id, 'a😀'));
    await fixture.waitForState((state) => state.value === 'a😀');
    actionFailed(api.setValue(snapshot.snapshotId, edit.id, 'x'), 'UIA_STALE_SNAPSHOT');
  });

  await t.test('revalidates disabled, read-only, and unsupported controls before dispatch', async () => {
    let snapshot = capture(api, fixture.windowHandle);
    actionFailed(api.invoke(snapshot.snapshotId, control(snapshot, '103').id), 'UIA_NOT_ENABLED');
    snapshot = capture(api, fixture.windowHandle);
    actionFailed(api.setValue(snapshot.snapshotId, control(snapshot, '104').id, 'overwrite'), 'UIA_READ_ONLY');
    snapshot = capture(api, fixture.windowHandle);
    actionFailed(api.setValue(snapshot.snapshotId, control(snapshot, '101').id, 'overwrite'), 'UIA_PATTERN_UNSUPPORTED');
    assert.equal((await fixture.state()).invokes, 1);
  });

  await t.test('keeps result, scan, depth, and node limits explicit', () => {
    const bounded = capture(api, fixture.windowHandle, { maxNodes: 1 });
    assert.equal(bounded.nodes.length, 1);
    assert.ok(bounded.reasons.includes('max_nodes'));
    const scan = capture(api, fixture.windowHandle, { maxScanNodes: 1 });
    assert.equal(scan.nodes.length, 1);
    assert.ok(scan.reasons.includes('max_scan_nodes'));
    const shallow = capture(api, fixture.windowHandle, { maxDepth: 0 });
    assert.equal(shallow.nodes.length, 1);
    assert.ok(shallow.reasons.includes('max_depth'));
    const reply = api.snapshot(snapshotOptions(fixture.windowHandle, { maxResultBytes: 256 }));
    assert.equal(reply.error, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') <= 256);
    assert.ok(reply.value.reasons.includes('max_result_bytes'));
  });

  await t.test('rejects IDs from another native session and replaced snapshots', () => {
    const other = session();
    try {
      const snapshot = capture(api, fixture.windowHandle);
      const another = capture(other, fixture.windowHandle);
      assert.notEqual(snapshot.snapshotId, another.snapshotId);
      actionFailed(other.invoke(snapshot.snapshotId, control(snapshot, '101').id), 'UIA_STALE_SNAPSHOT');
      const replacement = capture(api, fixture.windowHandle);
      assert.notEqual(snapshot.snapshotId, replacement.snapshotId);
      actionFailed(api.invoke(snapshot.snapshotId, control(snapshot, '101').id), 'UIA_STALE_SNAPSHOT');
    } finally {
      other.close();
    }
  });

  await t.test('refuses a retained element after the owning window destroys it', async () => {
    const snapshot = capture(api, fixture.windowHandle);
    const edit = control(snapshot, '102');
    await fixture.destroyEdit();
    actionFailed(api.setValue(snapshot.snapshotId, edit.id, 'should not arrive'), 'UIA_ELEMENT_UNAVAILABLE');
    actionFailed(api.setValue(snapshot.snapshotId, edit.id, 'should not arrive'), 'UIA_STALE_SNAPSHOT');
    assert.equal((await fixture.state()).editExists, false);
  });
});

function within(inner, outer, tolerance = 1) {
  return Math.abs(inner.left - outer.left) <= tolerance && Math.abs(inner.top - outer.top) <= tolerance
    && Math.abs(inner.width - outer.width) <= tolerance && Math.abs(inner.height - outer.height) <= tolerance;
}

test('native UIA extended patterns expose state, window bounds, and sensitive rectangles', { skip: fixtureOnly, timeout: 90_000 }, async (t) => {
  const fixture = await ownedFixture(t);
  const api = session();
  t.after(() => api.close());

  await t.test('reports the physical window rectangle and one clamped password rectangle with blank password state', () => {
    const snapshot = capture(api, fixture.windowHandle);
    assert.ok(Number.isInteger(snapshot.windowBounds.left) && Number.isInteger(snapshot.windowBounds.top));
    // UIA coordinates are rescaled from this DPI-unaware process to the physical pixels the fixture reports.
    assert.ok(Math.abs(snapshot.windowBounds.width - fixture.windowSize.width) <= 2
      && Math.abs(snapshot.windowBounds.height - fixture.windowSize.height) <= 2,
    `${JSON.stringify(snapshot.windowBounds)} vs ${JSON.stringify(fixture.windowSize)}`);
    const password = control(snapshot, '106');
    assert.equal(password.state, '');
    assert.equal(snapshot.sensitiveRects.length, 1);
    const [rect] = snapshot.sensitiveRects;
    assert.ok(rect.width > 0 && rect.height > 0);
    assert.ok(rect.left >= 0 && rect.top >= 0 && rect.left + rect.width <= snapshot.windowBounds.width
      && rect.top + rect.height <= snapshot.windowBounds.height);
    const expected = {
      left: password.bounds.left - snapshot.windowBounds.left, top: password.bounds.top - snapshot.windowBounds.top,
      width: password.bounds.width, height: password.bounds.height,
    };
    assert.ok(within(rect, expected), `${JSON.stringify(rect)} vs ${JSON.stringify(expected)}`);
    const window = snapshot.nodes[0];
    assert.ok(window.patterns.includes('window'), JSON.stringify(window.patterns));
    assert.equal(window.state, 'normal');
    assert.equal(JSON.stringify(snapshot).includes('secret-not-in-snapshot'), false);
  });

  await t.test('toggles a check box and reports toggle=off then toggle=on', async () => {
    const snapshot = capture(api, fixture.windowHandle);
    const check = control(snapshot, '107');
    assert.ok(check.patterns.includes('toggle'), JSON.stringify(check.patterns));
    assert.equal(check.state, 'toggle=off');
    actionSucceeded(api.toggle(snapshot.snapshotId, check.id));
    const state = await fixture.waitForState((value) => value.checked === true);
    assert.equal(state.checked, true);
    actionFailed(api.toggle(snapshot.snapshotId, check.id), 'UIA_STALE_SNAPSHOT');
    const after = capture(api, fixture.windowHandle);
    assert.equal(control(after, '107').state, 'toggle=on');
    actionSucceeded(api.toggle(after.snapshotId, control(after, '107').id));
    await fixture.waitForState((value) => value.checked === false);
  });

  await t.test('expands and collapses a combo box and reports its items', async () => {
    // The dropped-down list exposes its items through several container paths; judge them by distinct name.
    const items = (snapshot) => snapshot.nodes.filter((node) => /^Item [123]$/u.test(node.name) && node.patterns.includes('selection'));
    const states = (snapshot) => Object.fromEntries([...new Set(items(snapshot).map((node) => node.name))]
      .map((name) => [name, [...new Set(items(snapshot).filter((node) => node.name === name).map((node) => node.state))]]));
    const snapshot = capture(api, fixture.windowHandle);
    const combo = control(snapshot, '108');
    assert.ok(combo.patterns.includes('expand_collapse'), JSON.stringify(combo.patterns));
    assert.equal(combo.state, 'collapsed');
    assert.equal(items(snapshot).length, 0, 'the closed list exposes no items');
    actionSucceeded(api.expandCollapse(snapshot.snapshotId, combo.id, true));
    await fixture.waitForState((value) => value.droppedDown === true);
    const open = capture(api, fixture.windowHandle);
    assert.equal(control(open, '108').state, 'expanded');
    assert.deepEqual(states(open), { 'Item 1': ['selected'], 'Item 2': [''], 'Item 3': [''] });
    // The popup list is a separate HWND: its items never pass the window ancestry check and are refused.
    actionFailed(api.select(open.snapshotId, items(open)[0].id), 'UIA_ELEMENT_UNAVAILABLE');
    actionFailed(api.select(open.snapshotId, items(open)[0].id), 'UIA_STALE_SNAPSHOT');
    const closing = capture(api, fixture.windowHandle);
    actionSucceeded(api.expandCollapse(closing.snapshotId, control(closing, '108').id, false));
    await fixture.waitForState((value) => value.droppedDown === false);
    assert.equal(control(capture(api, fixture.windowHandle), '108').state, 'collapsed');
  });

  await t.test('selects a list box row through SelectionItem and reports selected state', async () => {
    const rows = (snapshot) => snapshot.nodes.filter((node) => /^Row [123]$/u.test(node.name) && node.patterns.includes('selection'));
    const snapshot = capture(api, fixture.windowHandle);
    assert.deepEqual(rows(snapshot).map((node) => node.state), ['selected', '', '']);
    actionSucceeded(api.select(snapshot.snapshotId, rows(snapshot)[1].id));
    const state = await fixture.waitForState((value) => value.listSelected === 1);
    assert.equal(state.listSelected, 1);
    actionFailed(api.select(snapshot.snapshotId, rows(snapshot)[1].id), 'UIA_STALE_SNAPSHOT');
    const after = capture(api, fixture.windowHandle);
    assert.deepEqual(rows(after).map((node) => node.state), ['', 'selected', '']);
  });

  await t.test('scrolls a multi-line edit by large and small steps', async () => {
    const snapshot = capture(api, fixture.windowHandle);
    const scroller = control(snapshot, '109');
    assert.ok(scroller.patterns.includes('scroll'), JSON.stringify(scroller.patterns));
    assert.equal(scroller.state, 'vscroll');
    assert.equal((await fixture.state()).scrollPos, 0);
    actionSucceeded(api.scroll(snapshot.snapshotId, scroller.id, 'down', 'large'));
    const down = await fixture.waitForState((value) => value.scrollPos > 0);
    const large = down.scrollPos;
    actionFailed(api.scroll(snapshot.snapshotId, scroller.id, 'down', 'large'), 'UIA_STALE_SNAPSHOT');
    const next = capture(api, fixture.windowHandle);
    actionSucceeded(api.scroll(next.snapshotId, control(next, '109').id, 'up', 'small'));
    const up = await fixture.waitForState((value) => value.scrollPos < large);
    assert.ok(up.scrollPos >= 0);
  });

  await t.test('rejects unsupported patterns and invalid arguments before consuming the snapshot', () => {
    const snapshot = capture(api, fixture.windowHandle);
    const button = control(snapshot, '101');
    assert.equal(button.patterns.includes('toggle'), false);
    actionFailed(api.toggle(snapshot.snapshotId, button.id), 'UIA_PATTERN_UNSUPPORTED');
    actionFailed(api.toggle(snapshot.snapshotId, button.id), 'UIA_STALE_SNAPSHOT');
    const fresh = capture(api, fixture.windowHandle);
    const check = control(fresh, '107');
    actionFailed(api.scroll(fresh.snapshotId, check.id, 'sideways', 'small'), 'UIA_INVALID_ARGUMENT');
    actionFailed(api.scroll(fresh.snapshotId, check.id, 'down', 'medium'), 'UIA_INVALID_ARGUMENT');
    actionFailed(api.windowOp(fresh.snapshotId, 'hide'), 'UIA_INVALID_ARGUMENT');
    actionSucceeded(api.toggle(fresh.snapshotId, check.id));
    const state = capture(api, fixture.windowHandle);
    actionFailed(api.select(state.snapshotId, control(state, '108').id), 'UIA_PATTERN_UNSUPPORTED');
    actionFailed(api.select(state.snapshotId, control(state, '108').id), 'UIA_STALE_SNAPSHOT');
  });
});

test('native UIA window operations revalidate the window and consume the snapshot', { skip: fixtureOnly, timeout: 60_000 }, async (t) => {
  const fixture = await ownedFixture(t);
  const api = session();
  t.after(() => api.close());
  const captureState = () => fixture.captureState();
  const op = (operation) => api.windowOp(capture(api, fixture.windowHandle).snapshotId, operation);

  assert.equal((await captureState()).minimized, false);
  actionSucceeded(op('minimize'));
  assert.equal((await captureState()).minimized, true);
  actionSucceeded(op('restore'));
  assert.equal((await captureState()).minimized, false);
  actionSucceeded(op('maximize'));
  assert.equal((await captureState()).maximized, true);
  actionSucceeded(op('restore'));
  assert.equal((await captureState()).maximized, false);

  const before = await captureState();
  const focus = api.windowOp(capture(api, fixture.windowHandle).snapshotId, 'focus');
  const after = await captureState();
  if (focus.completed) {
    assert.equal(focus.error, undefined);
    assert.equal(after.foregroundWindowHandle, fixture.windowHandle, 'a confirmed focus brings the window forward');
  } else {
    assert.equal(focus.error?.code, 'UIA_OPERATION_FAILED', JSON.stringify(focus.error));
    assert.equal(after.foregroundWindowHandle, before.foregroundWindowHandle, 'a refused focus leaves the foreground alone');
  }

  actionSucceeded(op('close'));
  await fixture.exited;
});