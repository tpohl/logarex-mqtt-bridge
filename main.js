const fs = require('fs');
const path = require('path');

const env = {
  AREA: process.env.AREA || 'house',
  MQTT_HOST: process.env.MQTT_HOST || '192.168.178.100',
  MQTT_TOPIC: `house/power/${process.env.POWERTYPE || 'main'}`,
  POWER_TYPE: process.env.POWERTYPE || 'main',
  MODE: process.env.MODE || 'serial',
  SOCKET_HOST: process.env.SOCKET_HOST || '192.168.178.100',
  SOCKET_PORT: parseInt(process.env.SOCKET_PORT || '2002'),
  SERIAL_PATH: process.env.SERIAL_PATH || '/dev/ttyUSB0',
  DEBUG: process.env.DEBUG === 'true',
  DATA_INTERVAL: parseInt(process.env.DATA_INTERVAL || '30000'), // Default 30 Sec
  // Discovery is retained and re-sent on MQTT (re)connect and on the Home Assistant birth message.
  // A periodic re-registration is therefore optional (0 = disabled).
  REGISTER_INTERVAL: parseInt(process.env.REGISTER_INTERVAL || '0'),
  PERSIST_PATH: process.env.PERSIST_PATH || './data',
  // Upper bound for the power a meter can plausibly draw; used for jump detection and current_power range check
  MAX_POWER_KW: parseFloat(process.env.MAX_POWER_KW || '50'),
  // If no valid telegram arrived for this long, the bridge reports an error, marks the sensors unavailable and reopens the reader
  INVALID_TIMEOUT: parseInt(process.env.INVALID_TIMEOUT || '300000'), // Default 5 mins
  // Number of consecutive, mutually consistent telegrams needed to accept a new baseline after a blocked jump
  REBASE_CONFIRMATIONS: parseInt(process.env.REBASE_CONFIRMATIONS || '5'),
  // Allowed difference between total and total_day + total_night (rounding of the meter registers)
  SUM_TOLERANCE: parseFloat(process.env.SUM_TOLERANCE || '0.1'),
  HA_STATUS_TOPIC: process.env.HA_STATUS_TOPIC || 'homeassistant/status'
};
env.AVAILABILITY_TOPIC = `${env.MQTT_TOPIC}/availability`;

function getStateFilePath() {
  return path.join(env.PERSIST_PATH, `last_values_${env.POWER_TYPE}.json`);
}

let client;

let reconnectTimeout;
function scheduleReconnect() {
  if (reconnectTimeout) clearTimeout(reconnectTimeout);
  console.log('Scheduling reconnection in 5 seconds...');
  reconnectTimeout = setTimeout(() => {
    connect();
  }, 5000);
}

let clientConnect = function () {
  console.warn('Client Connect not configured');
};

if (env.MODE === 'socket') {
  const net = require('net');
  const socket = new net.Socket();
  client = socket;
  clientConnect = function () {
    console.log(`Connecting to socket at ${env.SOCKET_HOST}:${env.SOCKET_PORT}...`);
    socket.connect(env.SOCKET_PORT, env.SOCKET_HOST);
  };
  socket.on('error', err => {
    console.error('Socket error:', err.message);
  });
} else if (env.MODE === 'serial') {
  const { SerialPortStream } = require('@serialport/stream');
  const { autoDetect } = require('@serialport/bindings-cpp');
  const binding = autoDetect();
  const serialPort = new SerialPortStream({ binding, path: env.SERIAL_PATH, baudRate: 9600, autoOpen: false });
  client = serialPort;
  clientConnect = function () {
    if (!serialPort.isOpen) {
      console.log(`Opening serial port ${env.SERIAL_PATH}...`);
      serialPort.open(err => {
        if (err) {
          console.error('Error opening serial port:', err.message);
          scheduleReconnect();
        }
      });
    }
  };
  serialPort.on('error', err => {
    console.error('SerialPort error:', err.message);
  });
} else {
  console.warn(' Please define a valid MODE (either "serial" or "socket")');
}


const mqtt = require('mqtt');
const mqttclient = mqtt.connect(`mqtt://${env.MQTT_HOST}`, {
  will: { topic: env.AVAILABILITY_TOPIC, payload: 'offline', retain: true, qos: 1 }
});

mqttclient.on('connect', () => {
  console.log('MQTT Client connected successfully');
  registerConfig(true);
  publishAvailability();
  mqttclient.subscribe(env.HA_STATUS_TOPIC);
});
mqttclient.on('message', (topic, payload) => {
  if (topic === env.HA_STATUS_TOPIC && payload.toString() === 'online') {
    console.log('Home Assistant came online, re-sending discovery and last state');
    registerConfig(true);
    publishAvailability();
    if (lastPublished) {
      publishState(lastPublished);
    }
  }
});
mqttclient.on('reconnect', () => {
  console.log('MQTT Client reconnecting...');
});
mqttclient.on('close', () => {
  console.log('MQTT Client connection closed');
});
mqttclient.on('offline', () => {
  console.log('MQTT Client offline');
});
mqttclient.on('error', err => {
  console.error('MQTT Client error:', err.message);
});

let received = '';
const MAX_BUFFER = 8192; // a telegram is ~500 bytes; anything larger without '!' is garbage
let lastUpdate = 0;
let lastRegister = 0;
let updateCounter = 0;
let registerCounter = 0;
let lastPublished = null;

// OBIS code -> key. All keys are required in every published message.
const OBIS_MAP = {
  '1.8.0*255': 'total',
  '2.8.0*255': 'total_to_grid',
  '1.8.1*255': 'total_day',
  '1.8.2*255': 'total_night',
  '1.8.0*96': 'total_1d',
  '1.8.0*97': 'total_7d',
  '1.8.0*98': 'total_30d',
  '1.8.0*99': 'total_365d',
  '16.7.0*255': 'current_power'
};
const KEYS = Object.values(OBIS_MAP);
// Cumulative meter registers: must never decrease and can only grow by MAX_POWER_KW * elapsed time
const CUMULATIVE_KEYS = ['total', 'total_to_grid', 'total_day', 'total_night'];
// Rolling consumption windows: must be ordered 1d <= 7d <= 30d <= 365d
const ROLLING_KEYS = ['total_1d', 'total_7d', 'total_30d', 'total_365d'];

// Saves last valid values (plus `_timestamp` of when they were read) to detect jumps
const lastValidValues = {};

// Telegram health / watchdog state
const health = {
  lastValidAt: Date.now(),
  inError: false,
  rejectedSinceValid: 0,
  lastRejectReasons: [],
  lastRejectLogAt: 0,
  suppressedRejectLogs: 0
};

// Candidate for a new baseline after a jump was blocked
let rebaseCandidate = null;

function loadState() {
  const filePath = getStateFilePath();
  try {
    if (fs.existsSync(filePath)) {
      const dataStr = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(dataStr);
      if (parsed && typeof parsed === 'object') {
        Object.assign(lastValidValues, parsed);
        console.log(`Loaded last valid values from ${filePath}:`, lastValidValues);
      }
    } else {
      console.log(`No previous state file found at ${filePath}. Starting fresh.`);
    }
  } catch (err) {
    console.warn(`Could not load previous state from ${filePath}:`, err.message);
  }
}

// Serialize writes so that two saves never race on the same temp file
let saveChain = Promise.resolve();
function saveState() {
  saveChain = saveChain.then(writeState);
  return saveChain;
}

async function writeState() {
  const filePath = getStateFilePath();
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${filePath}.tmp`;
    const dataStr = JSON.stringify(lastValidValues, null, 2);

    await fs.promises.writeFile(tempPath, dataStr, 'utf8');
    await fs.promises.rename(tempPath, filePath);

    if (env.DEBUG) {
      console.log('Successfully persisted last valid values:', lastValidValues);
    }
  } catch (err) {
    console.error('Failed to persist last valid values:', err.message);
  }
}

const LINE_RE = /^1-0:(\d+\.\d+\.\d+\*\d+)\((.*)\)\s*$/;
const VALUE_RE = /^([-+]?\d+(?:\.\d+)?)(?:\*[A-Za-z]+)?$/;

/**
 * Parses an OBIS telegram. Known registers with a malformed value become NaN,
 * a register that appears twice with different values becomes NaN as well.
 */
function parseMessage(message) {
  const dataPoint = {};
  const lines = message.split('\n');
  for (const rawLine of lines) {
    const match = LINE_RE.exec(rawLine.trim());
    if (!match) continue;
    const key = OBIS_MAP[match[1]];
    if (!key) continue;
    const valueMatch = VALUE_RE.exec(match[2]);
    const value = valueMatch ? parseFloat(valueMatch[1]) : NaN;
    if (key in dataPoint && dataPoint[key] !== value) {
      dataPoint[key] = NaN;
    } else {
      dataPoint[key] = value;
    }
  }
  return dataPoint;
}

/**
 * Checks a single telegram on its own: completeness, number format, ranges and internal consistency.
 * Returns a list of problems (empty = ok).
 */
function validateTelegram(dataPoint) {
  const errors = [];
  for (const key of KEYS) {
    if (!(key in dataPoint)) {
      errors.push(`missing ${key}`);
    } else if (!Number.isFinite(dataPoint[key])) {
      errors.push(`invalid ${key}`);
    }
  }
  if (errors.length > 0) return errors;

  for (const key of [...CUMULATIVE_KEYS, ...ROLLING_KEYS]) {
    if (dataPoint[key] < 0) errors.push(`negative ${key}: ${dataPoint[key]}`);
  }
  if (Math.abs(dataPoint.current_power) > env.MAX_POWER_KW * 1000) {
    errors.push(`current_power out of range: ${dataPoint.current_power} W`);
  }
  const tariffSum = dataPoint.total_day + dataPoint.total_night;
  if (Math.abs(dataPoint.total - tariffSum) > env.SUM_TOLERANCE) {
    errors.push(`total (${dataPoint.total}) != total_day + total_night (${round(tariffSum)})`);
  }
  for (let i = 1; i < ROLLING_KEYS.length; i++) {
    const smaller = ROLLING_KEYS[i - 1];
    const larger = ROLLING_KEYS[i];
    if (dataPoint[smaller] > dataPoint[larger] + env.SUM_TOLERANCE) {
      errors.push(`${smaller} (${dataPoint[smaller]}) > ${larger} (${dataPoint[larger]})`);
    }
  }
  if (dataPoint.total_365d > dataPoint.total + env.SUM_TOLERANCE) {
    errors.push(`total_365d (${dataPoint.total_365d}) > total (${dataPoint.total})`);
  }
  return errors;
}

/**
 * Checks the cumulative registers against a reference reading (`_timestamp` = time of that reading).
 * A register may not decrease and may grow at most by MAX_POWER_KW * elapsed hours.
 * Returns a list of problems (empty = ok). Without reference values everything is accepted.
 */
function checkJumps(dataPoint, reference, now = Date.now()) {
  const errors = [];
  const refTime = reference._timestamp;
  for (const key of CUMULATIVE_KEYS) {
    const oldValue = reference[key];
    if (oldValue === undefined) continue;
    const diff = dataPoint[key] - oldValue;
    let maxIncrease;
    if (typeof refTime === 'number' && refTime <= now) {
      const hours = (now - refTime) / 3600000;
      maxIncrease = env.MAX_POWER_KW * hours + 0.01;
    } else {
      // Legacy state file without timestamp: fall back to the old fixed limit
      maxIncrease = 10;
    }
    if (diff < -0.0001 || diff > maxIncrease) {
      errors.push(`jump at ${key}: old ${oldValue}, new ${dataPoint[key]} (diff ${round(diff)} kWh, max +${round(maxIncrease)})`);
    }
  }
  return errors;
}

function round(value) {
  return Math.round(value * 10000) / 10000;
}

function acceptBaseline(dataPoint, now) {
  for (const key of CUMULATIVE_KEYS) {
    lastValidValues[key] = dataPoint[key];
  }
  lastValidValues._timestamp = now;
}

/**
 * Full check of one telegram including jump detection and re-baselining.
 * Returns { valid, errors }. On success the baseline is updated.
 */
function evaluateTelegram(dataPoint, now = Date.now()) {
  const errors = validateTelegram(dataPoint);
  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const jumpErrors = checkJumps(dataPoint, lastValidValues, now);
  if (jumpErrors.length === 0) {
    rebaseCandidate = null;
    acceptBaseline(dataPoint, now);
    return { valid: true, errors: [] };
  }

  // The telegram is consistent in itself but does not fit the stored baseline.
  // That happens after a long downtime, a meter exchange or a corrupted state file.
  // Accept it only once enough consecutive telegrams agree with each other.
  if (rebaseCandidate && checkJumps(dataPoint, rebaseCandidate.values, now).length === 0) {
    rebaseCandidate = { values: { ...dataPoint, _timestamp: now }, count: rebaseCandidate.count + 1 };
  } else {
    rebaseCandidate = { values: { ...dataPoint, _timestamp: now }, count: 1 };
  }

  if (rebaseCandidate.count >= env.REBASE_CONFIRMATIONS) {
    console.warn(`⚠️ Accepting new baseline after ${rebaseCandidate.count} consistent telegrams (${jumpErrors.join('; ')})`);
    rebaseCandidate = null;
    acceptBaseline(dataPoint, now);
    return { valid: true, errors: [] };
  }

  return { valid: false, errors: jumpErrors };
}

function logRejection(errors, now) {
  health.rejectedSinceValid++;
  health.lastRejectReasons = errors;
  // Meters send a telegram every few seconds - keep the log readable
  if (env.DEBUG || now - health.lastRejectLogAt >= 60000) {
    const suppressed = health.suppressedRejectLogs > 0 ? ` (+${health.suppressedRejectLogs} more rejected since last log)` : '';
    console.warn(`⚠️ BLOCKED telegram: ${errors.join('; ')}${suppressed}`);
    health.lastRejectLogAt = now;
    health.suppressedRejectLogs = 0;
  } else {
    health.suppressedRejectLogs++;
  }
}

function publishAvailability() {
  const state = health.inError ? 'offline' : 'online';
  mqttclient.publish(env.AVAILABILITY_TOPIC, state, { retain: true, qos: 1 });
}

function publishState(dataPoint) {
  const payload = {};
  for (const key of KEYS) payload[key] = dataPoint[key];
  mqttclient.publish(env.MQTT_TOPIC, JSON.stringify(payload), { retain: true });
}

/**
 * Handles one raw telegram: parse, validate and publish (throttled by DATA_INTERVAL).
 */
function processTelegram(message, now = Date.now()) {
  const dataPoint = parseMessage(message);
  if (Object.keys(dataPoint).length === 0) {
    // Not a telegram at all (e.g. noise between telegrams); handled by the watchdog
    return false;
  }

  const result = evaluateTelegram(dataPoint, now);
  if (!result.valid) {
    logRejection(result.errors, now);
    return false;
  }

  health.lastValidAt = now;
  health.rejectedSinceValid = 0;
  if (health.inError) {
    health.inError = false;
    console.log('✅ Valid telegrams received again, sensors are available again');
    publishAvailability();
  }

  if (now > lastUpdate + env.DATA_INTERVAL) {
    if (env.DEBUG || updateCounter < 11) {
      console.log('Sending Data Point', dataPoint);
    }
    registerConfig();

    lastUpdate = now;
    lastPublished = { ...dataPoint };
    publishState(dataPoint);
    saveState();

    updateCounter++;
    if (updateCounter < 11 || updateCounter % 100 === 0) {
      console.log(`Sent ${updateCounter} messages`);
    }
  }
  return true;
}

/**
 * Raises an error when the reading head did not deliver a valid telegram for INVALID_TIMEOUT:
 * the sensors are marked unavailable in Home Assistant and the reader connection is reopened.
 */
function checkWatchdog(now = Date.now()) {
  const silentFor = now - health.lastValidAt;
  if (silentFor < env.INVALID_TIMEOUT) return false;

  const reasons = health.lastRejectReasons.length ? `last problem: ${health.lastRejectReasons.join('; ')}` : 'no telegrams received';
  console.error(`❌ ERROR: No valid telegram from the reading head for ${Math.round(silentFor / 1000)} s ` +
    `(${health.rejectedSinceValid} rejected, ${reasons}). Check the IR head position/cable.`);

  if (!health.inError) {
    health.inError = true;
    publishAvailability();
  }
  // Report again after another timeout period and try to recover by reopening the reader
  health.lastValidAt = now;
  restartReader();
  return true;
}

function restartReader() {
  if (!client) return;
  console.log('Reopening reader connection...');
  received = '';
  try {
    if (env.MODE === 'socket') {
      client.destroy(); // emits 'close' -> scheduleReconnect
    } else if (env.MODE === 'serial' && client.isOpen) {
      client.close(); // emits 'close' -> scheduleReconnect
    } else {
      scheduleReconnect();
    }
  } catch (err) {
    console.error('Failed to reopen reader:', err.message);
    scheduleReconnect();
  }
}

client.on('data', data => {
  received += data.toString();
  const messages = received.split('!');
  received = messages.pop();
  if (received.length > MAX_BUFFER) {
    logRejection([`no telegram end marker in ${received.length} bytes, discarding buffer`], Date.now());
    received = '';
  }
  for (const message of messages) {
    if (message.trim() !== '') {
      processTelegram(message);
    }
  }
});
client.on('close', () => {
  console.log('Connection closed.');
  scheduleReconnect();
});


function connect() {
  clientConnect();
  console.log(
    `
   __        ______     _______      ___      .______       __________   ___    .___  ___.   ______     .___________.___________.
  |  |      /  __  \\   /  _____|    /   \\     |   _  \\     |   ____\\  \\ /  /    |   \\/   |  /  __  \\    |           |           |
  |  |     |  |  |  | |  |  __     /  ^  \\    |  |_)  |    |  |__   \\  V  /     |  \\  /  | |  |  |  |   \`---|  |----\`---|  |----\`
  |  |     |  |  |  | |  | |_ |   /  /_\\  \\   |      /     |   __|   >   <      |  |\\/|  | |  |  |  |       |  |        |  |     
  |  \`----.|  \`--'  | |  |__| |  /  _____  \\  |  |\\  \\----.|  |____ /  .  \\     |  |  |  | |  \`--'  '--.    |  |        |  |     
  |_______| \\______/   \\______| /__/     \\__\\ | _| \`._____||_______/__/ \\__\\    |__|  |__|  \\_____\\_____\\   |__|        |__|     
                                                                                                                                 
  Logarex Power Meter to MQTT Bridge
  `
  );
  console.log('Connected for Parameters', env);
}

function registerConfig(force = false) {
  const now = Date.now();
  const periodicDue = env.REGISTER_INTERVAL > 0 && now > lastRegister + env.REGISTER_INTERVAL;
  if (!force && !periodicDue) return;

  lastRegister = now;
  registerSubConfig('total');
  registerSubConfig('total_to_grid');
  registerSubConfig('total_day');
  registerSubConfig('total_night');
  registerSubConfig('total_1d', 'total');
  registerSubConfig('total_7d', 'total');
  registerSubConfig('total_30d', 'total');
  registerSubConfig('total_365d', 'total');
  registerSubConfig('current_power', 'measurement', 'W', 'power');

  // Update Register Counter
  registerCounter++;
  if (registerCounter < 11 || registerCounter % 100 === 0) {
    console.log(`Registered ${registerCounter} times`);
  }
}

function registerSubConfig(measure, state_class = 'total_increasing', unit = 'kWh', device_class = 'energy') {
  const objectId = `energy_${env.POWER_TYPE}_${measure}`;
  const config = {
    'unique_id': objectId,
    'default_entity_id': `sensor.${objectId}`,
    name: `Energy ${env.POWER_TYPE} ${measure}`,
    'state_topic': env.MQTT_TOPIC,
    'availability_topic': env.AVAILABILITY_TOPIC,
    'state_class': state_class,
    'device_class': device_class,
    device: {
      identifiers: [`logarex-meter-${env.POWER_TYPE}`],
      name: `Electricity Meter ${env.POWER_TYPE}`,
      manufacturer: 'Logarex',
      model: 'Logarex',
      suggested_area: `${env.AREA}`
    },
    'unit_of_measurement': unit,
    // The bridge always sends complete messages; the fallback keeps the current state should a key ever be missing
    'value_template': `{{ value_json.${measure} if value_json.${measure} is defined else this.state }}`
  };
  mqttclient.publish(`homeassistant/sensor/${objectId}/config`, JSON.stringify(config), { retain: true });
  if (env.DEBUG) {
    console.log('Registering Config', config);
  }
  return config;
}

let watchdogTimer;
if (require.main === module) {
  loadState();
  connect();
  watchdogTimer = setInterval(() => checkWatchdog(), 10000);
}

// Graceful shutdown
const shutdown = () => {
  console.log('Shutdown signal received. Closing connections...');
  if (reconnectTimeout) clearTimeout(reconnectTimeout);
  if (watchdogTimer) clearInterval(watchdogTimer);
  if (client) {
    if (env.MODE === 'socket') {
      client.destroy();
    } else if (env.MODE === 'serial') {
      client.close();
    }
  }
  const exit = () => process.exit(0);
  if (mqttclient && mqttclient.connected) {
    setTimeout(exit, 2000).unref();
    mqttclient.publish(env.AVAILABILITY_TOPIC, 'offline', { retain: true, qos: 1 }, () => mqttclient.end(false, exit));
  } else {
    exit();
  }
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = {
  env,
  health,
  lastValidValues,
  parseMessage,
  validateTelegram,
  checkJumps,
  evaluateTelegram,
  processTelegram,
  checkWatchdog,
  registerSubConfig,
  loadState,
  saveState,
  getStateFilePath,
  resetRebaseCandidate: () => { rebaseCandidate = null; }
};
