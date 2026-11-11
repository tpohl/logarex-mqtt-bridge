// Scenarios from real meter data (heater = heat pump meter, 10./11.11.2026)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { app, stateMessages, KEYS, VALID, telegram, reset } = require('./helpers/setup');

const NIGHT = 3818.4732;
const r4 = v => Math.round(v * 10000) / 10000;

// Heater telegram with consistent total = day + night
function heater(day, overrides = {}) {
  return {
    total: r4(day + NIGHT), total_to_grid: 0, total_day: day, total_night: NIGHT,
    total_1d: 10.1, total_7d: 79.1, total_30d: 245.8, total_365d: 3123.3, current_power: 344,
    ...overrides
  };
}

const T0 = Date.parse('2026-11-11T07:33:47+01:00');
const STEP = 30000;

function feed(values, now) {
  return app.processTelegram(telegram(values), now);
}

function lastState() {
  const all = stateMessages();
  return all[all.length - 1];
}

function writeStateFile(content) {
  fs.mkdirSync(app.env.PERSIST_PATH, { recursive: true });
  fs.writeFileSync(app.getStateFilePath(), JSON.stringify(content), 'utf8');
}

test.beforeEach(() => {
  reset();
  app.env.DATA_INTERVAL = -1; // publish every telegram
});

test('1: single misread 10939.4349 -> 10929.4362 is discarded, then it continues normally', () => {
  feed(heater(10939.4137), T0);
  feed(heater(10939.4349), T0 + STEP);

  // Misread total_day while total keeps running (real values of 07:34:50)
  const result = feed(heater(10929.4362, { total: 14757.9288 }), T0 + 2 * STEP);
  assert.ok('total_day' in result.rejected);
  assert.strictEqual(lastState().total_day, 10939.4349, 'last valid total_day is sent');
  assert.strictEqual(lastState().total, 14757.9288, 'the other registers are not blocked');
  assert.strictEqual(app.lastValidValues.total_day, 10939.4349, 'misread never becomes the baseline');

  // Correct readings continue without any blocking
  let day = 10939.47;
  for (let i = 3; i < 20; i++) {
    const res = feed(heater(day), T0 + i * STEP);
    assert.deepStrictEqual(res.rejected, {}, `reading ${day} accepted`);
    assert.strictEqual(lastState().total_day, day);
    day = r4(day + 0.03);
  }
});

test('1b: repeated lower readings never become the baseline (monotonic)', () => {
  feed(heater(10939.4349), T0);
  for (let i = 1; i <= 50; i++) {
    feed(heater(r4(10929.4362 + i * 0.001)), T0 + i * STEP);
  }
  assert.strictEqual(app.lastValidValues.total_day, 10939.4349);
  assert.strictEqual(lastState().total_day, 10939.4349);
});

test('1c: the misread value is never persisted', async () => {
  feed(heater(10939.4349), T0);
  feed(heater(10929.4362, { total: 14757.9288 }), T0 + STEP);
  await app.saveState();
  const stored = JSON.parse(fs.readFileSync(app.getStateFilePath(), 'utf8'));
  assert.strictEqual(stored.total_day, 10939.4349);
  assert.strictEqual(stored.total, 14757.9288);
});

test('2: start with a wrongly stored total_day is corrected after a few readings', () => {
  // State file as written by the old code on the Pi (no timestamps, day frozen, to_grid misread)
  writeStateFile({ total: 14765.70, total_to_grid: 8, total_day: 10929.4362, total_night: 3816.1994 });
  app.loadState();

  let day = 10947.29;
  let healedAfter = null;
  for (let i = 0; i < 10; i++) {
    const values = { total: r4(day + 3818.47), total_to_grid: 0, total_day: day, total_night: 3818.47,
      total_1d: 10.1, total_7d: 79.1, total_30d: 245.8, total_365d: 3123.3, current_power: 344 };
    feed(values, T0 + i * STEP);
    if (healedAfter === null && app.lastValidValues.total_day === day) healedAfter = i + 1;
    day = r4(day + 0.03);
  }
  assert.ok(healedAfter !== null && healedAfter <= app.env.REBASE_CONFIRMATIONS, `healed after ${healedAfter} readings`);
  const last = lastState();
  assert.ok(Math.abs(last.total - (last.total_day + last.total_night)) < 0.001, 'published values are consistent');
  // total_to_grid may never decrease: the stored 8 stays until corrected manually
  assert.strictEqual(last.total_to_grid, 8);
});

test('2b: healing may also correct a stored value that is too high', () => {
  writeStateFile({ total: 14765.70, total_to_grid: 0, total_day: 10957.0, total_night: 3816.1994 });
  app.loadState();
  for (let i = 0; i < app.env.REBASE_CONFIRMATIONS; i++) {
    feed(heater(r4(10947.29 + i * 0.03)), T0 + i * STEP);
  }
  assert.strictEqual(app.lastValidValues.total_day, r4(10947.29 + (app.env.REBASE_CONFIRMATIONS - 1) * 0.03));
});

test('3: broken or missing registers -> complete message with last valid values', () => {
  feed(VALID, T0);

  const res1 = feed({ ...VALID, total: VALID.total + 0.01, total_day: VALID.total_day + 0.01, total_to_grid: 'garbage' }, T0 + STEP);
  assert.deepStrictEqual(Object.keys(res1.rejected), ['total_to_grid']);
  let msg = lastState();
  assert.deepStrictEqual(Object.keys(msg).sort(), [...KEYS].sort());
  assert.strictEqual(msg.total_to_grid, VALID.total_to_grid);
  assert.strictEqual(msg.total, r4(VALID.total + 0.01));

  feed({ ...VALID, total: VALID.total + 0.02, total_day: VALID.total_day + 0.02, current_power: null, total_7d: null }, T0 + 2 * STEP);
  msg = lastState();
  assert.deepStrictEqual(Object.keys(msg).sort(), [...KEYS].sort());
  assert.strictEqual(msg.current_power, VALID.current_power);
  assert.strictEqual(msg.total_7d, VALID.total_7d);
  assert.strictEqual(msg.total, r4(VALID.total + 0.02));
  for (const key of KEYS) assert.ok(Number.isFinite(msg[key]), `${key} is a number`);
});

test('3b: nothing is published before every register was valid once', () => {
  feed({ ...VALID, total_7d: null }, T0);
  assert.strictEqual(stateMessages().length, 0);
  feed(VALID, T0 + STEP);
  assert.strictEqual(stateMessages().length, 1);
});

test('3c: rolling values out of order are all kept at their last valid value', () => {
  feed(VALID, T0);
  const res = feed({ ...VALID, total_1d: 10.1, total_7d: 0 }, T0 + STEP);
  assert.ok('total_7d' in res.rejected && 'total_1d' in res.rejected);
  assert.strictEqual(lastState().total_7d, VALID.total_7d);
});

test('3d: sum violated by a register within physical limits -> the ambiguous registers are held', () => {
  feed(VALID, T0);
  // total_day misread by 0.2 kWh (possible within 30 s at 50 kW), but breaks the sum
  const res = feed({ ...VALID, total_day: r4(VALID.total_day + 0.2) }, T0 + STEP);
  assert.ok('total_day' in res.rejected);
  assert.strictEqual(lastState().total_day, VALID.total_day);
});

test('4: long downtime (2 days, +25 kWh) is accepted, nothing freezes', () => {
  const twoDaysAgo = T0 - 2 * 24 * 3600000;
  writeStateFile({ total: VALID.total - 25, total_to_grid: VALID.total_to_grid, total_day: VALID.total_day - 16,
    total_night: VALID.total_night - 9, _ts: { total: twoDaysAgo, total_to_grid: twoDaysAgo, total_day: twoDaysAgo, total_night: twoDaysAgo } });
  app.loadState();
  const res = feed(VALID, T0);
  assert.deepStrictEqual(res.rejected, {});
  assert.strictEqual(lastState().total, VALID.total);
});

test('4b: long downtime with a legacy state file (no timestamps) is rebased', () => {
  writeStateFile({ total: VALID.total - 25, total_to_grid: VALID.total_to_grid, total_day: VALID.total_day - 16, total_night: VALID.total_night - 9 });
  app.loadState();
  for (let i = 0; i < app.env.REBASE_CONFIRMATIONS; i++) {
    const inc = i * 0.01;
    feed({ ...VALID, total: r4(VALID.total + inc), total_day: r4(VALID.total_day + inc) }, T0 + i * STEP);
  }
  const inc = (app.env.REBASE_CONFIRMATIONS - 1) * 0.01;
  assert.strictEqual(app.lastValidValues.total, r4(VALID.total + inc));
  assert.strictEqual(lastState().total_day, r4(VALID.total_day + inc));
  // and continues normally afterwards
  const res = feed({ ...VALID, total: r4(VALID.total + inc + 0.01), total_day: r4(VALID.total_day + inc + 0.01) }, T0 + 10 * STEP);
  assert.deepStrictEqual(res.rejected, {});
});

test('4c: a one-off upward misread does not rebase', () => {
  feed(VALID, T0);
  for (let i = 1; i <= 10; i++) {
    // alternating garbage, never confirmed by consistent follow-ups
    const bogus = i % 2 ? 50000 : 60000;
    feed({ ...VALID, total: bogus, total_day: r4(bogus - VALID.total_night) }, T0 + i * 1000);
  }
  assert.strictEqual(app.lastValidValues.total, VALID.total);
  assert.strictEqual(app.lastValidValues.total_day, VALID.total_day);
});

test('regression: rejected total_to_grid does not freeze total_day/total_night (bug of the old code)', () => {
  writeStateFile({ total: 14745.6772, total_to_grid: 8, total_day: 10929.4362, total_night: 3816.1994, _ts: {
    total: T0 - 60000, total_to_grid: T0 - 60000, total_day: T0 - 60000, total_night: T0 - 60000 } });
  app.loadState();
  // Day grows by more than 10 kWh over many hours while total_to_grid is always rejected (0 < 8)
  let day = 10929.48;
  for (let i = 0; i < 1500; i++) {
    feed({ total: r4(day + 3816.1994), total_to_grid: 0, total_day: day, total_night: 3816.1994,
      total_1d: 10.1, total_7d: 79.1, total_30d: 245.8, total_365d: 3123.3, current_power: 1500 }, T0 + i * STEP);
    day = r4(day + 0.012);
  }
  assert.strictEqual(lastState().total_day, r4(day - 0.012));
  assert.ok(lastState().total_day > 10947);
  assert.strictEqual(lastState().total_to_grid, 8);
});
