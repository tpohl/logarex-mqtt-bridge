const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// 1. Mock connection packages BEFORE requiring main.js
const mockEvents = {};
const mockClient = {
  on: (event, callback) => {
    mockEvents[event] = callback;
  },
  isOpen: false,
  open: (callback) => {
    mockClient.isOpen = true;
    if (callback) callback(null);
  },
  close: (callback) => {
    mockClient.isOpen = false;
    if (callback) callback(null);
  }
};

const publishedMessages = [];
const mockMqttClient = {
  on: () => {},
  subscribe: () => {},
  publish: (topic, message, opts, cb) => {
    let parsed = message;
    try { parsed = JSON.parse(message); } catch (e) {}
    publishedMessages.push({ topic, message: parsed, opts: typeof opts === 'object' ? opts : {} });
    if (typeof opts === 'function') opts();
    if (typeof cb === 'function') cb();
  }
};

require.cache[require.resolve('mqtt')] = { exports: { connect: () => mockMqttClient } };
require.cache[require.resolve('@serialport/stream')] = {
  exports: {
    SerialPortStream: function () {
      return mockClient;
    }
  }
};
require.cache[require.resolve('@serialport/bindings-cpp')] = {
  exports: {
    autoDetect: () => {}
  }
};

// Now import the main module
const app = require('../main.js');
// Keep state files written during publishing tests out of the repository
app.env.PERSIST_PATH = fs.mkdtempSync(path.join(require('os').tmpdir(), 'logarex-test-'));

const KEYS = ['total', 'total_to_grid', 'total_day', 'total_night', 'total_1d', 'total_7d', 'total_30d', 'total_365d', 'current_power'];

// Telegram in the format the Logarex meter sends (values taken from the real main meter)
function telegram(overrides = {}) {
  const v = {
    total: '041936.0181', total_to_grid: '000224.5000', total_day: '024188.0980', total_night: '017747.9201',
    total_1d: '000035.2', total_7d: '000261.3', total_30d: '000625.0', total_365d: '008600.1', current_power: '000262',
    ...overrides
  };
  return [
    '/LOG5LK13BE803039',
    '',
    '1-0:96.1.0*255(001LOG0065800041)',
    `1-0:1.8.0*255(${v.total}*kWh)`,
    `1-0:2.8.0*255(${v.total_to_grid}*kWh)`,
    `1-0:1.8.1*255(${v.total_day}*kWh)`,
    `1-0:1.8.2*255(${v.total_night}*kWh)`,
    `1-0:1.8.0*96(${v.total_1d}*kWh)`,
    `1-0:1.8.0*97(${v.total_7d}*kWh)`,
    `1-0:1.8.0*98(${v.total_30d}*kWh)`,
    `1-0:1.8.0*99(${v.total_365d}*kWh)`,
    `1-0:16.7.0*255(${v.current_power}*W)`,
    '1-0:C.1.0*255(ffff)'
  ].join('\r\n');
}

const VALID = {
  total: 41936.0181, total_to_grid: 224.5, total_day: 24188.098, total_night: 17747.9201,
  total_1d: 35.2, total_7d: 261.3, total_30d: 625, total_365d: 8600.1, current_power: 262
};

function resetState() {
  for (const key in app.lastValidValues) delete app.lastValidValues[key];
  app.resetRebaseCandidate();
  app.health.inError = false;
  app.health.lastValidAt = Date.now();
  app.health.rejectedSinceValid = 0;
  app.health.lastRejectReasons = [];
  publishedMessages.length = 0;
}

test('Parser', async (t) => {
  await t.test('parses a complete telegram including units and CRLF', () => {
    assert.deepStrictEqual(app.parseMessage(telegram()), VALID);
  });

  await t.test('marks malformed values as NaN', () => {
    const dataPoint = app.parseMessage(telegram({ total_to_grid: 'garbage_val' }));
    assert.strictEqual(dataPoint.total, 41936.0181);
    assert(Number.isNaN(dataPoint.total_to_grid));
  });

  await t.test('marks empty values as NaN', () => {
    assert(Number.isNaN(app.parseMessage('1-0:1.8.0*255()').total));
  });

  await t.test('ignores truncated lines instead of reading a partial number', () => {
    // Old fixed-offset parser read "7" from such a line
    const dataPoint = app.parseMessage('1-0:1.8.0*97(00007');
    assert.strictEqual(dataPoint.total_7d, undefined);
  });

  await t.test('returns an empty object for noise', () => {
    assert.deepStrictEqual(app.parseMessage('random binary noise\nand scrambled serial characters'), {});
  });

  await t.test('marks a register that appears twice with different values as NaN', () => {
    const dataPoint = app.parseMessage('1-0:1.8.0*255(000001.0*kWh)\n1-0:1.8.0*255(000002.0*kWh)');
    assert(Number.isNaN(dataPoint.total));
  });
});

test('Telegram validation', async (t) => {
  await t.test('accepts a consistent telegram', () => {
    assert.deepStrictEqual(app.validateTelegram({ ...VALID }), []);
  });

  await t.test('rejects telegrams with missing keys', () => {
    const { total_night, ...partial } = VALID;
    assert.deepStrictEqual(app.validateTelegram(partial), ['missing total_night']);
  });

  await t.test('rejects NaN values', () => {
    assert.deepStrictEqual(app.validateTelegram({ ...VALID, current_power: NaN }), ['invalid current_power']);
  });

  await t.test('rejects total != total_day + total_night', () => {
    const errors = app.validateTelegram({ ...VALID, total_night: 17723.1908 });
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /total_day \+ total_night/);
  });

  await t.test('rejects unordered rolling windows (7d = 0 while 1d = 10.1)', () => {
    const errors = app.validateTelegram({ ...VALID, total_1d: 10.1, total_7d: 0 });
    assert(errors.some(e => e.startsWith('total_1d')));
  });

  await t.test('rejects implausible current_power', () => {
    const errors = app.validateTelegram({ ...VALID, current_power: 999999 });
    assert(errors.some(e => e.startsWith('current_power out of range')));
  });
});

test('Jump detection', async (t) => {
  t.beforeEach(resetState);
  const now = Date.parse('2026-11-10T08:00:00Z');

  await t.test('accepts first telegram without baseline', () => {
    assert.deepStrictEqual(app.checkJumps(VALID, {}, now), []);
  });

  await t.test('blocks decreasing registers', () => {
    const errors = app.checkJumps(VALID, { total: VALID.total + 1, _timestamp: now - 1000 }, now);
    assert.match(errors[0], /jump at total/);
  });

  await t.test('limits increases by MAX_POWER_KW * elapsed time', () => {
    const ref = { total: VALID.total - 1, _timestamp: now - 30000 }; // 1 kWh in 30 s = 120 kW
    assert.strictEqual(app.checkJumps(VALID, ref, now).length, 1);
    const refLongAgo = { total: VALID.total - 1, _timestamp: now - 3600000 }; // 1 kWh in 1 h
    assert.deepStrictEqual(app.checkJumps(VALID, refLongAgo, now), []);
  });

  await t.test('accepts large increases after a long downtime', () => {
    const ref = { total: VALID.total - 200, _timestamp: now - 7 * 24 * 3600000 };
    assert.deepStrictEqual(app.checkJumps(VALID, ref, now), []);
  });

  await t.test('falls back to 10 kWh for legacy state files without timestamp', () => {
    assert.strictEqual(app.checkJumps(VALID, { total: VALID.total - 11 }, now).length, 1);
    assert.deepStrictEqual(app.checkJumps(VALID, { total: VALID.total - 9 }, now), []);
  });
});

test('Baseline handling', async (t) => {
  t.beforeEach(resetState);
  const now = Date.parse('2026-11-10T08:00:00Z');

  await t.test('updates all cumulative baselines on a valid telegram', () => {
    assert.strictEqual(app.evaluateTelegram({ ...VALID }, now).valid, true);
    assert.strictEqual(app.lastValidValues.total_night, VALID.total_night);
    assert.strictEqual(app.lastValidValues._timestamp, now);
  });

  await t.test('recovers from a stale baseline after consecutive consistent telegrams', () => {
    // Situation seen in production: total_night baseline stuck 24.7 kWh behind
    Object.assign(app.lastValidValues, { total: 41911.29, total_to_grid: 224.5, total_day: 24188.098, total_night: 17723.1908 });
    const confirmations = app.env.REBASE_CONFIRMATIONS;
    for (let i = 1; i < confirmations; i++) {
      assert.strictEqual(app.evaluateTelegram({ ...VALID }, now + i * 1000).valid, false);
    }
    assert.strictEqual(app.evaluateTelegram({ ...VALID }, now + confirmations * 1000).valid, true);
    assert.strictEqual(app.lastValidValues.total_night, VALID.total_night);
  });

  await t.test('does not re-baseline on alternating corrupted values', () => {
    app.evaluateTelegram({ ...VALID }, now);
    for (let i = 1; i <= 10; i++) {
      const bogus = i % 2 ? 50000 : 60000;
      const result = app.evaluateTelegram({ ...VALID, total: bogus, total_day: bogus - VALID.total_night }, now + i * 1000);
      assert.strictEqual(result.valid, false);
    }
    assert.strictEqual(app.lastValidValues.total, VALID.total);
  });
});

test('Publishing', async (t) => {
  t.beforeEach(() => {
    resetState();
    app.env.DATA_INTERVAL = -1;
  });

  const stateMessages = () => publishedMessages.filter(m => m.topic === app.env.MQTT_TOPIC);

  await t.test('publishes fragmented telegrams completely and retained', () => {
    const raw = telegram() + '\r\n!';
    mockEvents['data'](Buffer.from(raw.slice(0, 100)));
    mockEvents['data'](Buffer.from(raw.slice(100, 250)));
    assert.strictEqual(stateMessages().length, 0);
    mockEvents['data'](Buffer.from(raw.slice(250)));

    assert.strictEqual(stateMessages().length, 1);
    const msg = stateMessages()[0];
    assert.deepStrictEqual(Object.keys(msg.message).sort(), [...KEYS].sort());
    assert.deepStrictEqual(msg.message, VALID);
    assert.strictEqual(msg.opts.retain, true);
  });

  await t.test('never publishes partial or inconsistent telegrams', () => {
    const partial = telegram().split('\r\n').filter(l => !l.startsWith('1-0:1.8.2')).join('\r\n');
    mockEvents['data'](Buffer.from(partial + '\r\n!'));
    mockEvents['data'](Buffer.from(telegram({ total_7d: '000000.0' }) + '\r\n!'));
    mockEvents['data'](Buffer.from(telegram({ current_power: 'xx' }) + '\r\n!'));
    assert.strictEqual(stateMessages().length, 0);
    assert.strictEqual(app.health.rejectedSinceValid, 3);
  });

  await t.test('publishes every message with all keys', () => {
    for (let i = 0; i < 5; i++) {
      mockEvents['data'](Buffer.from(telegram() + '\r\n!'));
    }
    assert.strictEqual(stateMessages().length, 5);
    for (const m of stateMessages()) {
      for (const key of KEYS) assert(Number.isFinite(m.message[key]), `missing ${key}`);
    }
  });

  await t.test('discards a runaway buffer without end marker', () => {
    mockEvents['data'](Buffer.from('x'.repeat(10000)));
    assert.strictEqual(app.health.rejectedSinceValid, 1);
    mockEvents['data'](Buffer.from(telegram() + '\r\n!'));
    assert.strictEqual(stateMessages().length, 1);
  });
});

test('Watchdog', async (t) => {
  t.beforeEach(resetState);
  const availability = () => publishedMessages.filter(m => m.topic === app.env.AVAILABILITY_TOPIC).map(m => m.message);

  await t.test('stays quiet while valid telegrams arrive', () => {
    assert.strictEqual(app.checkWatchdog(app.health.lastValidAt + app.env.INVALID_TIMEOUT - 1), false);
    assert.strictEqual(app.health.inError, false);
  });

  await t.test('raises an error and marks sensors unavailable after INVALID_TIMEOUT', () => {
    mockClient.isOpen = true; // reader gets closed (mock emits no 'close', so no reconnect timer)
    const now = app.health.lastValidAt + app.env.INVALID_TIMEOUT;
    assert.strictEqual(app.checkWatchdog(now), true);
    assert.strictEqual(app.health.inError, true);
    assert.deepStrictEqual(availability(), ['offline']);
  });

  await t.test('becomes available again with the next valid telegram', () => {
    app.health.inError = true;
    app.env.DATA_INTERVAL = -1;
    app.processTelegram(telegram());
    assert.strictEqual(app.health.inError, false);
    assert.deepStrictEqual(availability(), ['online']);
  });
});

test('Discovery config', async (t) => {
  t.beforeEach(resetState);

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

test('Persistence File Sync Tests', async (t) => {
  const testDir = './test_state_dir';
  const testFile = path.join(testDir, `last_values_${app.env.POWER_TYPE}.json`);

  const clean = () => {
    try {
      if (fs.existsSync(testFile)) fs.unlinkSync(testFile);
      if (fs.existsSync(`${testFile}.tmp`)) fs.unlinkSync(`${testFile}.tmp`);
      if (fs.existsSync(testDir)) fs.rmdirSync(testDir);
    } catch (e) {}
  };

  let originalPersistPath;

  t.before(() => {
    clean();
    originalPersistPath = app.env.PERSIST_PATH;
    app.env.PERSIST_PATH = testDir;
    for (const key in app.lastValidValues) delete app.lastValidValues[key];
  });

  t.after(() => {
    clean();
    app.env.PERSIST_PATH = originalPersistPath;
  });

  await t.test('should create folder and persist file atomically', async () => {
    app.lastValidValues.total = 5555;
    app.lastValidValues._timestamp = 1234;
    await app.saveState();

    assert(fs.existsSync(testFile));
    const data = JSON.parse(fs.readFileSync(testFile, 'utf8'));
    assert.strictEqual(data.total, 5555);
    assert.strictEqual(data._timestamp, 1234);
  });

  await t.test('should load persisted files successfully', () => {
    for (const key in app.lastValidValues) delete app.lastValidValues[key];
    app.loadState();
    assert.strictEqual(app.lastValidValues.total, 5555);
  });

  await t.test('should handle corrupt file gracefully', () => {
    fs.writeFileSync(testFile, 'corrupted json data', 'utf8');
    for (const key in app.lastValidValues) delete app.lastValidValues[key];
    assert.doesNotThrow(() => app.loadState());
    assert.deepStrictEqual(app.lastValidValues, {});
  });
});
