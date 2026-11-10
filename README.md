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

Only complete, consistent telegrams are published. A telegram is discarded (and logged as `BLOCKED telegram`) if

- one of the 9 registers is missing or not a valid number,
- `total` differs from `total_day + total_night` by more than `SUM_TOLERANCE`,
- the rolling values are not ordered (`total_1d <= total_7d <= total_30d <= total_365d <= total`),
- `current_power` exceeds `MAX_POWER_KW`,
- a cumulative register decreases or grows faster than `MAX_POWER_KW` allows since the last valid reading.

If the stored baseline itself is wrong (e.g. after a meter exchange), a new baseline is accepted once
`REBASE_CONFIRMATIONS` consecutive telegrams agree with each other.

If no valid telegram arrives for `INVALID_TIMEOUT`, the bridge logs an `ERROR`, marks all sensors as
unavailable in Home Assistant (`house/power/<type>/availability` = `offline`) and reopens the reader.
Sensors become available again with the next valid telegram.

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
| `INVALID_TIMEOUT` | `300000` | ms without valid telegram until an error is raised |
| `REBASE_CONFIRMATIONS` | `5` | Consistent telegrams needed to accept a new baseline |
| `SUM_TOLERANCE` | `0.1` | Allowed kWh deviation for the consistency checks |
| `DEBUG` | `false` | Verbose logging |
