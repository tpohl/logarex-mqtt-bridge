// Loads main.js with mocked MQTT and serial port, so tests run without hardware or broker.
const fs = require('fs');
const os = require('os');
const path = require('path');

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
  connected: false,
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
  exports: { SerialPortStream: function () { return mockClient; } }
};
require.cache[require.resolve('@serialport/bindings-cpp')] = {
  exports: { autoDetect: () => {} }
};

// Bridge logs are noisy in simulated scenarios; set TEST_VERBOSE=1 to see them
if (!process.env.TEST_VERBOSE) {
  console.log = console.warn = console.error = () => {};
}

const app = require('../../main.js');
// Keep state files written during tests out of the repository
app.env.PERSIST_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'logarex-test-'));

const KEYS = ['total', 'total_to_grid', 'total_day', 'total_night', 'total_1d', 'total_7d', 'total_30d', 'total_365d', 'current_power'];

// Values of the real main meter, consistent: total = day + night
const VALID = {
  total: 41936.0181, total_to_grid: 224.5, total_day: 24188.098, total_night: 17747.9201,
  total_1d: 35.2, total_7d: 261.3, total_30d: 625, total_365d: 8600.1, current_power: 262
};

const FORMAT = {
  total: v => v.toFixed(4).padStart(11, '0'),
  total_to_grid: v => v.toFixed(4).padStart(11, '0'),
  total_day: v => v.toFixed(4).padStart(11, '0'),
  total_night: v => v.toFixed(4).padStart(11, '0'),
  total_1d: v => v.toFixed(1).padStart(8, '0'),
  total_7d: v => v.toFixed(1).padStart(8, '0'),
  total_30d: v => v.toFixed(1).padStart(8, '0'),
  total_365d: v => v.toFixed(1).padStart(8, '0'),
  current_power: v => String(Math.round(v)).padStart(6, '0')
};
const OBIS = {
  total: '1.8.0*255', total_to_grid: '2.8.0*255', total_day: '1.8.1*255', total_night: '1.8.2*255',
  total_1d: '1.8.0*96', total_7d: '1.8.0*97', total_30d: '1.8.0*98', total_365d: '1.8.0*99', current_power: '16.7.0*255'
};

/**
 * Builds a telegram in the format the Logarex meter sends.
 * Numbers are formatted, strings are inserted verbatim (to simulate garbage), null drops the line.
 */
function telegram(values = VALID) {
  const lines = ['/LOG5LK13BE803039', '', '1-0:96.1.0*255(001LOG0065800041)'];
  for (const key of KEYS) {
    const v = values[key];
    if (v === null || v === undefined) continue;
    const text = typeof v === 'number' ? FORMAT[key](v) : v;
    const unit = key === 'current_power' ? 'W' : 'kWh';
    lines.push(`1-0:${OBIS[key]}(${text}*${unit})`);
  }
  lines.push('1-0:C.1.0*255(ffff)');
  return lines.join('\r\n');
}

function reset() {
  app.resetForTests();
  publishedMessages.length = 0;
  mockClient.isOpen = false;
}

const stateMessages = () => publishedMessages.filter(m => m.topic === app.env.MQTT_TOPIC).map(m => m.message);

module.exports = { app, mockEvents, mockClient, publishedMessages, stateMessages, KEYS, VALID, telegram, reset };
