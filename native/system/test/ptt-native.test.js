/** Native Windows smoke test for `@deepseek-ai/node-addon-system/ptt`. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PttError,
  pollPttEvents,
  pttSupported,
  startPttHook,
  stopPttHook,
} from '@deepseek-ai/node-addon-system/ptt';

const windowsOnly = process.platform === 'win32' ? false : 'Requires Windows native PTT hook.';

test('pttSupported reports true on Windows and validates invalid keys', { skip: windowsOnly }, () => {
  assert.equal(pttSupported(), true);
  assert.throws(
    () => startPttHook({ key: 'left_alt' }),
    error => error instanceof PttError && error.code === 'PTT_INVALID_ARGUMENT',
  );
});

test('startPttHook, pollPttEvents, and stopPttHook manage lifecycle cleanly for right_alt and right_ctrl', { skip: windowsOnly }, (t) => {
  t.after(() => stopPttHook());

  startPttHook({ key: 'right_alt' });
  assert.deepEqual(pollPttEvents(), []);

  // Replacing with right_ctrl must tear down the prior hook cleanly without deadlocking.
  startPttHook({ key: 'right_ctrl' });
  assert.deepEqual(pollPttEvents(), []);

  stopPttHook();
  // Repeated stop calls are idempotent.
  stopPttHook();
  assert.deepEqual(pollPttEvents(), []);
});
