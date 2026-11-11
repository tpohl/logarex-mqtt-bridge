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
// Registers linked by total = total_day + total_night
const SUM_KEYS = ['total', 'total_day', 'total_night'];
// Rolling consumption windows: must be ordered 1d <= 7d <= 30d <= 365d
const ROLLING_KEYS = ['total_1d', 'total_7d', 'total_30d', 'total_365d'];
const EPSILON = 0.00005; // registers have 4 decimals
// Fallback limit for an increase when no timestamp of the stored value is known (legacy state file)
const LEGACY_MAX_INCREASE = 10;

/**
 * Last accepted values of the cumulative registers, persisted to disk.
 * `_ts` holds the time each register was last accepted.
 * Only values that passed all checks ever end up here.
 */
const lastValidValues = {};
// Last valid value of every key (incl. rolling values and current_power); this is what gets published
const currentValues = {};
// Per register: candidate for a new baseline after a blocked jump { value, ts, count }
const rebaseCandidates = {};

// Telegram health / watchdog state
const startedAt = Date.now();
const health = {
  lastUsableAt: Date.now(), // last telegram with at least one valid register
  inError: false,
  keyValidAt: {}, // key -> time of last valid reading
  keyErrorLoggedAt: {}, // key -> time the watchdog last reported this key
  lastReasons: {}, // key -> last reason why the reading was rejected
  rejectedSinceUsable: 0,
  lastRejectLogAt: 0,
  suppressedRejectLogs: 0
};

function loadState() {
  const filePath = getStateFilePath();
  try {
    if (fs.existsSync(filePath)) {
      const dataStr = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(dataStr);
      if (parsed && typeof parsed === 'object') {
        for (const key of CUMULATIVE_KEYS) {
          if (Number.isFinite(parsed[key])) {
            lastValidValues[key] = parsed[key];
            // Published until the register delivers a valid reading again
            currentValues[key] = parsed[key];
          }
        }
        lastValidValues._ts = {};
        for (const key of CUMULATIVE_KEYS) {
          const ts = parsed._ts && parsed._ts[key] !== undefined ? parsed._ts[key] : parsed._timestamp;
          if (typeof ts === 'number') lastValidValues._ts[key] = ts;
        }
        console.log(`Loaded last valid values from ${filePath}:`, lastValidValues);
        if (!baselineSumConsistent()) {
          console.warn('⚠️ Stored values violate total = total_day + total_night; ' +
            'the deviating register will be corrected from the first consistent telegrams');
        }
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

function round(value) {
  return Math.round(value * 10000) / 10000;
}

function sumConsistent(values) {
  return Math.abs(values.total - (values.total_day + values.total_night)) <= env.SUM_TOLERANCE;
}

function baselineSumConsistent() {
  if (!SUM_KEYS.every(key => Number.isFinite(lastValidValues[key]))) return true;
  return sumConsistent(lastValidValues);
}

/** Maximum physically possible increase of a register since `ts`. */
function maxIncrease(ts, now) {
  if (typeof ts !== 'number' || ts > now) return LEGACY_MAX_INCREASE;
  return env.MAX_POWER_KW * (now - ts) / 3600000 + 0.01;
}

/**
 * Classifies a cumulative reading against the stored baseline:
 * 'new' (no baseline), 'ok', 'decrease' or 'jump'.
 */
function classify(key, value, now) {
  const oldValue = lastValidValues[key];
  if (oldValue === undefined) return { status: 'new' };
  const ts = lastValidValues._ts && lastValidValues._ts[key];
  const diff = value - oldValue;
  const limit = maxIncrease(ts, now);
  if (diff < -EPSILON) {
    return { status: 'decrease', reason: `${key} decreased: old ${oldValue}, new ${value}` };
  }
  if (diff > limit) {
    return { status: 'jump', reason: `${key} jumped: old ${oldValue}, new ${value} (+${round(diff)} kWh, max +${round(limit)})` };
  }
  return { status: 'ok' };
}

/**
 * Counts consecutive readings that are plausible among each other
 * (each >= the previous one, increase physically possible). Returns true once confirmed.
 */
function confirmCandidate(key, value, now) {
  const cand = rebaseCandidates[key];
  if (cand && value >= cand.value - EPSILON && value - cand.value <= maxIncrease(cand.ts, now)) {
    rebaseCandidates[key] = { value, ts: now, count: cand.count + 1 };
  } else {
    rebaseCandidates[key] = { value, ts: now, count: 1 };
  }
  return rebaseCandidates[key].count >= env.REBASE_CONFIRMATIONS;
}

/**
 * Checks every register of a telegram on its own.
 * Returns { accepted: {key: value}, rejected: {key: reason} }.
 * Accepted cumulative values are written to the baseline; rejected registers keep their last valid value.
 */
function evaluateTelegram(dataPoint, now = Date.now()) {
  const accepted = {};
  const rejected = {};
  const formatOk = {};

  // 1. Format and range of each register
  for (const key of KEYS) {
    const value = dataPoint[key];
    if (!(key in dataPoint)) {
      rejected[key] = `missing ${key}`;
    } else if (!Number.isFinite(value)) {
      rejected[key] = `invalid ${key}`;
    } else if (key === 'current_power' ? Math.abs(value) > env.MAX_POWER_KW * 1000 : value < 0) {
      rejected[key] = `${key} out of range: ${value}`;
    } else {
      formatOk[key] = true;
    }
  }

  // 2. Rolling windows: if the order is broken we cannot tell which one is wrong -> keep all
  if (ROLLING_KEYS.every(key => formatOk[key])) {
    for (let i = 1; i < ROLLING_KEYS.length; i++) {
      const smaller = ROLLING_KEYS[i - 1];
      const larger = ROLLING_KEYS[i];
      if (dataPoint[smaller] > dataPoint[larger] + env.SUM_TOLERANCE) {
        const reason = `${smaller} (${dataPoint[smaller]}) > ${larger} (${dataPoint[larger]})`;
        for (const key of ROLLING_KEYS) rejected[key] = reason;
        break;
      }
    }
  }
  for (const key of [...ROLLING_KEYS, 'current_power']) {
    if (formatOk[key] && !rejected[key]) accepted[key] = dataPoint[key];
  }

  // 3. Cumulative registers: monotonic, physically possible, sum rule
  const status = {};
  for (const key of CUMULATIVE_KEYS) {
    if (!formatOk[key]) continue;
    status[key] = classify(key, dataPoint[key], now);
  }

  const sumEvaluable = SUM_KEYS.every(key => formatOk[key]);
  const sumOk = sumEvaluable && sumConsistent(dataPoint);
  const healing = !baselineSumConsistent();

  if (sumEvaluable && !sumOk) {
    const plausible = SUM_KEYS.filter(key => ['ok', 'new'].includes(status[key].status));
    const culprits = SUM_KEYS.filter(key => !plausible.includes(key));
    const reason = `total (${dataPoint.total}) != total_day + total_night (${round(dataPoint.total_day + dataPoint.total_night)})`;
    if (culprits.length === 1) {
      // Exactly one register breaks the sum: that one is wrong, the other two are fine
      status[culprits[0]] = { status: 'sum', reason: `${culprits[0]} wrong, ${reason}` };
    } else {
      // Cannot tell which register is wrong -> keep all three
      for (const key of SUM_KEYS) status[key] = { status: 'sum', reason };
    }
  }

  for (const key of CUMULATIVE_KEYS) {
    if (!status[key]) continue;
    const value = dataPoint[key];
    const { status: s, reason } = status[key];
    const inSum = SUM_KEYS.includes(key);

    if (s === 'ok' || s === 'new') {
      delete rebaseCandidates[key];
      accepted[key] = value;
      continue;
    }

    // Candidates for a new baseline need a telegram that is consistent in itself
    const consistent = !inSum || sumOk;
    // A decrease is only ever accepted to repair a stored state that violates the sum rule
    const mayRebase = consistent && (s === 'jump' || (s === 'decrease' && inSum && healing));
    if (mayRebase && confirmCandidate(key, value, now)) {
      console.warn(`⚠️ ${key}: accepting new baseline ${value} after ${rebaseCandidates[key].count} consistent readings (${reason})`);
      delete rebaseCandidates[key];
      accepted[key] = value;
      continue;
    }
    if (!mayRebase) delete rebaseCandidates[key];
    rejected[key] = reason;
  }

  // 4. Store accepted cumulative values as new baseline
  if (!lastValidValues._ts) lastValidValues._ts = {};
  for (const key of CUMULATIVE_KEYS) {
    if (key in accepted) {
      lastValidValues[key] = accepted[key];
      lastValidValues._ts[key] = now;
    }
  }
  for (const key of Object.keys(accepted)) {
    currentValues[key] = accepted[key];
  }
  return { accepted, rejected };
}

function logRejection(errors, now) {
  health.rejectedSinceUsable++;
  // Meters send a telegram every few seconds - keep the log readable
  if (env.DEBUG || now - health.lastRejectLogAt >= 60000) {
    const suppressed = health.suppressedRejectLogs > 0 ? ` (+${health.suppressedRejectLogs} more since last log)` : '';
    console.warn(`⚠️ BLOCKED: ${errors.join('; ')}${suppressed}`);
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

function publishState(values) {
  const payload = {};
  for (const key of KEYS) payload[key] = values[key];
  mqttclient.publish(env.MQTT_TOPIC, JSON.stringify(payload), { retain: true });
}

/**
 * Handles one raw telegram: parse, validate each register and publish (throttled by DATA_INTERVAL).
 * Always publishes a complete message; rejected registers keep their last valid value.
 * Returns the evaluation result, or null for noise.
 */
function processTelegram(message, now = Date.now()) {
  const dataPoint = parseMessage(message);
  if (Object.keys(dataPoint).length === 0) {
    // Not a telegram at all (e.g. noise between telegrams); handled by the watchdog
    return null;
  }

  const result = evaluateTelegram(dataPoint, now);
  const rejectedKeys = Object.keys(result.rejected);
  for (const key of KEYS) {
    if (key in result.accepted) {
      health.keyValidAt[key] = now;
      delete health.lastReasons[key];
    } else {
      health.lastReasons[key] = result.rejected[key];
    }
  }
  if (rejectedKeys.length > 0) {
    logRejection([...new Set(Object.values(result.rejected))], now);
  }
  if (Object.keys(result.accepted).length === 0) {
    return result;
  }

  health.lastUsableAt = now;
  health.rejectedSinceUsable = 0;
  if (health.inError) {
    health.inError = false;
    console.log('✅ Usable telegrams received again, sensors are available again');
    publishAvailability();
  }

  const missing = KEYS.filter(key => !(key in currentValues));
  if (missing.length > 0) {
    // Never send incomplete messages: wait until every register was valid at least once
    if (env.DEBUG) console.log(`Waiting for first valid value of ${missing.join(', ')}`);
    return result;
  }

  if (now > lastUpdate + env.DATA_INTERVAL) {
    if (env.DEBUG || updateCounter < 11) {
      console.log('Sending Data Point', currentValues);
    }
    registerConfig();

    lastUpdate = now;
    lastPublished = { ...currentValues };
    publishState(currentValues);
    saveState();

    updateCounter++;
    if (updateCounter < 11 || updateCounter % 100 === 0) {
      console.log(`Sent ${updateCounter} messages`);
    }
  }
  return result;
}

/**
 * Runs periodically.
 * - A register that had no valid reading for INVALID_TIMEOUT is reported as ERROR (its last valid value is still sent).
 * - If no usable telegram arrived at all for INVALID_TIMEOUT, the sensors are marked unavailable
 *   and the reader connection is reopened.
 */
function checkWatchdog(now = Date.now()) {
  let raised = false;

  for (const key of KEYS) {
    const validAt = health.keyValidAt[key] !== undefined ? health.keyValidAt[key] : startedAt;
    const loggedAt = health.keyErrorLoggedAt[key] || 0;
    if (now - validAt >= env.INVALID_TIMEOUT && now - loggedAt >= env.INVALID_TIMEOUT) {
      const reason = health.lastReasons[key] || 'no reading';
      console.error(`❌ ERROR: no valid value for ${key} for ${Math.round((now - validAt) / 1000)} s, ` +
        `still sending last valid value ${currentValues[key]} (last problem: ${reason})`);
      health.keyErrorLoggedAt[key] = now;
      raised = true;
    }
  }

  const silentFor = now - health.lastUsableAt;
  if (silentFor >= env.INVALID_TIMEOUT) {
    console.error(`❌ ERROR: No usable telegram from the reading head for ${Math.round(silentFor / 1000)} s ` +
      `(${health.rejectedSinceUsable} rejected). Check the IR head position/cable.`);
    if (!health.inError) {
      health.inError = true;
      publishAvailability();
    }
    // Report again after another timeout period and try to recover by reopening the reader
    health.lastUsableAt = now;
    restartReader();
    raised = true;
  }
  return raised;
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
  currentValues,
  parseMessage,
  evaluateTelegram,
  processTelegram,
  checkWatchdog,
  registerSubConfig,
  loadState,
  saveState,
  getStateFilePath,
  resetForTests: () => {
    for (const obj of [lastValidValues, currentValues, rebaseCandidates, health.keyValidAt, health.keyErrorLoggedAt, health.lastReasons]) {
      for (const key of Object.keys(obj)) delete obj[key];
    }
    health.inError = false;
    health.lastUsableAt = Date.now();
    health.rejectedSinceUsable = 0;
    health.lastRejectLogAt = 0;
    health.suppressedRejectLogs = 0;
    lastUpdate = 0;
    lastPublished = null;
  }
};
