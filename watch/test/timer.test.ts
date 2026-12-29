import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { stopAfter } from '../src/timer.ts';

test('a stop timer longer than setTimeout allows (about 24.8 days) still waits the full time instead of firing at once', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let fired = 0;
    stopAfter(720 * 3_600_000, () => { fired++; }); // 720 h = 30 days
    mock.timers.tick(1_000);
    assert.equal(fired, 0, 'fired at once');
    mock.timers.tick(719 * 3_600_000 - 1_000);
    assert.equal(fired, 0, 'fired early');
    mock.timers.tick(3_600_000);
    assert.equal(fired, 1);
  } finally { mock.timers.reset(); }
});

test('a short stop timer fires once, on time', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let fired = 0;
    stopAfter(72 * 3_600_000, () => { fired++; });
    mock.timers.tick(72 * 3_600_000 - 1);
    assert.equal(fired, 0);
    mock.timers.tick(1);
    assert.equal(fired, 1);
  } finally { mock.timers.reset(); }
});
