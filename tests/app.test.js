const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { app, mockEvents, mockClient, publishedMessages, stateMessages, KEYS, VALID, telegram, reset } = require('./helpers/setup');

test('Parser', async (t) => {
  await t.test('parses a complete telegram including units and CRLF', () => {
    assert.deepStrictEqual(app.parseMessage(telegram()), VALID);
  });

  await t.test('marks malformed values as NaN', () => {
    const dataPoint = app.parseMessage(telegram({ ...VALID, total_to_grid: 'garbage_val' }));
    assert.strictEqual(dataPoint.total, 41936.0181);
    assert(Number.isNaN(dataPoint.total_to_grid));
  });

  await t.test('marks empty values as NaN', () => {
    assert(Number.isNaN(app.parseMessage('1-0:1.8.0*255()').total));
  });

  await t.test('ignores truncated lines instead of reading a partial number', () => {
    assert.strictEqual(app.parseMessage('1-0:1.8.0*97(00007').total_7d, undefined);
  });

  await t.test('returns an empty object for noise', () => {
    assert.deepStrictEqual(app.parseMessage('random binary noise\nand scrambled serial characters'), {});
  });

  await t.test('marks a register that appears twice with different values as NaN', () => {
    const dataPoint = app.parseMessage('1-0:1.8.0*255(000001.0*kWh)\n1-0:1.8.0*255(000002.0*kWh)');
    assert(Number.isNaN(dataPoint.total));
  });
});

test('Stream handling and publishing', async (t) => {
  t.beforeEach(() => {
    reset();
    app.env.DATA_INTERVAL = -1;
  });

  await t.test('publishes fragmented telegrams completely and retained', () => {
    const raw = telegram() + '\r\n!';
    mockEvents['data'](Buffer.from(raw.slice(0, 100)));
    mockEvents['data'](Buffer.from(raw.slice(100, 250)));
    assert.strictEqual(stateMessages().length, 0);
    mockEvents['data'](Buffer.from(raw.slice(250)));

    assert.strictEqual(stateMessages().length, 1);
    assert.deepStrictEqual(stateMessages()[0], VALID);
    const msg = publishedMessages.find(m => m.topic === app.env.MQTT_TOPIC);
    assert.strictEqual(msg.opts.retain, true);
  });

  await t.test('every message contains all keys', () => {
    mockEvents['data'](Buffer.from(telegram() + '\r\n!'));
    mockEvents['data'](Buffer.from(telegram({ ...VALID, total_night: null }) + '\r\n!'));
    mockEvents['data'](Buffer.from(telegram({ ...VALID, current_power: 'xx' }) + '\r\n!'));
    assert.strictEqual(stateMessages().length, 3);
    for (const m of stateMessages()) {
      assert.deepStrictEqual(Object.keys(m).sort(), [...KEYS].sort());
      for (const key of KEYS) assert(Number.isFinite(m[key]), `${key} is a number`);
    }
  });

  await t.test('respects DATA_INTERVAL', () => {
    app.env.DATA_INTERVAL = 30000;
    const now = Date.now();
    app.processTelegram(telegram(), now);
    app.processTelegram(telegram(), now + 1000);
    app.processTelegram(telegram(), now + 31000);
    assert.strictEqual(stateMessages().length, 2);
  });

  await t.test('discards a runaway buffer without end marker', () => {
    mockEvents['data'](Buffer.from('x'.repeat(10000)));
    assert.strictEqual(app.health.rejectedSinceUsable, 1);
    mockEvents['data'](Buffer.from(telegram() + '\r\n!'));
    assert.strictEqual(stateMessages().length, 1);
  });
});

test('Watchdog', async (t) => {
  t.beforeEach(() => {
    reset();
    app.env.DATA_INTERVAL = -1;
  });
  const availability = () => publishedMessages.filter(m => m.topic === app.env.AVAILABILITY_TOPIC).map(m => m.message);

  await t.test('stays quiet while valid telegrams arrive', () => {
    const now = Date.now();
    app.processTelegram(telegram(), now);
    assert.strictEqual(app.checkWatchdog(now + app.env.INVALID_TIMEOUT - 1), false);
    assert.strictEqual(app.health.inError, false);
  });

  await t.test('reports a register that is invalid for too long, but keeps the sensors available', () => {
    const now = Date.now();
    app.processTelegram(telegram(), now);
    app.processTelegram(telegram({ ...VALID, total_to_grid: 'bad' }), now + app.env.INVALID_TIMEOUT);
    assert.strictEqual(app.checkWatchdog(now + app.env.INVALID_TIMEOUT), true);
    assert.strictEqual(app.health.inError, false);
    assert.deepStrictEqual(availability(), []);
    // only reported once per timeout period
    assert.strictEqual(app.checkWatchdog(now + app.env.INVALID_TIMEOUT + 1000), false);
  });

  await t.test('marks sensors unavailable when no usable telegram arrives', () => {
    mockClient.isOpen = true; // reader gets closed (mock emits no 'close', so no reconnect timer)
    app.processTelegram(telegram(), app.health.lastUsableAt);
    const now = app.health.lastUsableAt + app.env.INVALID_TIMEOUT;
    assert.strictEqual(app.checkWatchdog(now), true);
    assert.strictEqual(app.health.inError, true);
    assert.deepStrictEqual(availability(), ['offline']);
  });

  await t.test('becomes available again with the next usable telegram', () => {
    app.health.inError = true;
    app.processTelegram(telegram());
    assert.strictEqual(app.health.inError, false);
    assert.deepStrictEqual(availability(), ['online']);
  });
});

test('Discovery config', async (t) => {
  t.beforeEach(reset);

  await t.test('is retained, has availability and no deprecated keys', () => {
    const config = app.registerSubConfig('total');
    const msg = publishedMessages.find(m => m.topic === 'homeassistant/sensor/energy_main_total/config');
    assert.strictEqual(msg.opts.retain, true);
    assert.strictEqual(config.object_id, undefined);
    assert.strictEqual(config.entity_id, undefined);
    assert.strictEqual(config.device.via_device, undefined);
    assert.strictEqual(config.default_entity_id, 'sensor.energy_main_total');
    assert.strictEqual(config.availability_topic, 'house/power/main/availability');
    assert.strictEqual(config.value_template, '{{ value_json.total if value_json.total is defined else this.state }}');
  });
});

test('Persistence', async (t) => {
  t.beforeEach(reset);

  await t.test('persists values with per-register timestamps', async () => {
    const now = Date.now();
    app.processTelegram(telegram(), now);
    await app.saveState();
    const data = JSON.parse(fs.readFileSync(app.getStateFilePath(), 'utf8'));
    assert.strictEqual(data.total, VALID.total);
    assert.strictEqual(data._ts.total_day, now);
  });

  await t.test('loads persisted values and publishes them until registers are valid again', () => {
    reset();
    app.loadState();
    assert.strictEqual(app.lastValidValues.total, VALID.total);
    assert.strictEqual(app.currentValues.total_to_grid, VALID.total_to_grid);
  });

  await t.test('reads legacy files with a single _timestamp', () => {
    fs.writeFileSync(app.getStateFilePath(), JSON.stringify({ total: 1, total_to_grid: 0, total_day: 1, total_night: 0, _timestamp: 1234 }));
    app.loadState();
    assert.strictEqual(app.lastValidValues._ts.total_night, 1234);
  });

  await t.test('handles a corrupt file gracefully', () => {
    fs.writeFileSync(app.getStateFilePath(), 'corrupted json data', 'utf8');
    assert.doesNotThrow(() => app.loadState());
    assert.deepStrictEqual(app.lastValidValues, {});
  });
});
