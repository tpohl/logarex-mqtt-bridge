# Home Assistant MQTT Bridge for Logarex Smart Power Meter

Just build it and run it to send MQTT Sensor Data to your Home Assistant.
I assume you have connected the IR Adapter to USB `/dev/ttyUSB0` and enabled the extended information `inf: on` on the smart meter.

Example `docker-compose.yml`

```yaml
services:
  main-power:
    build: .
    environment:
      AREA: House
      MQTT_HOST: 192.168.1.2
      POWERTYPE: main
      MODE: 'serial'
      SERIAL_PATH: '/dev/ttyUSB0'
      PERSIST_PATH: '/app/data'
    restart: unless-stopped
    devices:
      - "/dev/ttyUSB0:/dev/ttyUSB0"
    volumes:
      - logarex-data:/app/data

volumes:
  logarex-data:
```


## Data validation

Every register of a telegram is checked on its own. A register that fails a check keeps its last valid
value, the others are still updated. Home Assistant always receives a complete message with all 9 keys;
nothing is published before every register was valid at least once.

- **Format:** the line must be complete (`(value*unit)`), the value a number, not negative;
  `current_power` must not exceed `MAX_POWER_KW`.
- **Monotonic:** `total`, `total_to_grid`, `total_day` and `total_night` never decrease. A lower reading is
  always a read error and is discarded.
- **Physically possible:** a register may grow at most by `MAX_POWER_KW` × time since its last valid value.
  A larger jump is discarded first and accepted as new baseline once `REBASE_CONFIRMATIONS` consecutive
  readings are plausible among each other (each >= the previous one, possible increase). This covers a
  long downtime of the bridge.
- **Sum rule:** `total ≈ total_day + total_night` (`SUM_TOLERANCE`). If exactly one of the three breaks the
  sum, that one is treated as wrong; if it is not clear which one is wrong, all three keep their last value.
- **Rolling values:** `total_1d <= total_7d <= total_30d <= total_365d`, otherwise all four keep their last value.
- **Self-healing:** if the stored state violates the sum rule, the deviating register is corrected from the
  first consistent telegrams (also downwards, only in this case).

Only accepted values are written to `last_values_<type>.json` (with a timestamp per register).

Errors: a register without valid value for `INVALID_TIMEOUT` is logged as `ERROR` (its last value is still
sent). If no usable telegram arrives at all for `INVALID_TIMEOUT`, the sensors are marked unavailable in
Home Assistant (`house/power/<type>/availability` = `offline`) and the reader is reopened.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `POWERTYPE` | `main` | Meter name, used in topics and entity ids |
| `AREA` | `house` | Suggested area for the device (only used when HA creates the device) |
| `MQTT_HOST` | `192.168.178.100` | MQTT broker |
| `MODE` | `serial` | `serial` or `socket` |
| `SERIAL_PATH` | `/dev/ttyUSB0` | Serial device of the IR head |
| `SOCKET_HOST` / `SOCKET_PORT` | `192.168.178.100` / `2002` | Socket source in `socket` mode |
| `DATA_INTERVAL` | `30000` | Minimum ms between two published states |
| `REGISTER_INTERVAL` | `0` | Periodic re-send of the discovery config in ms (`0` = only on connect and HA restart) |
| `PERSIST_PATH` | `./data` | Directory for the last valid values |
| `MAX_POWER_KW` | `50` | Maximum plausible power of the meter |
| `INVALID_TIMEOUT` | `300000` | ms without valid value / usable telegram until an error is raised |
| `REBASE_CONFIRMATIONS` | `5` | Consistent readings needed to accept a new baseline |
| `SUM_TOLERANCE` | `0.1` | Allowed kWh deviation for the consistency checks |
| `DEBUG` | `false` | Verbose logging |
