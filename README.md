# homebridge-beok-thermostat

Homebridge 2 plugin for BEOK / Hysen heating thermostats that use the Broadlink protocol
(device type `0x4ead`, e.g. BEOK TGT/BOT series, Hysen HY02/HY03). Local only, no cloud.

- **HomeKit Thermostat:** Off / Heat (fixed setpoint) / Auto (the thermostat's own schedule),
  setpoint in 0.5 °C steps within the device's limits, current temperature, heating on/off.
- **Schedule editor** in the plugin's settings page (Homebridge UI): reads the 6 weekday and
  2 weekend periods from the thermostat, writes them back and verifies the read-back.
- **Clock sync:** keeps the thermostat clock on the Homebridge host's local time (checked at
  start and daily at 04:05, so DST changes are picked up).

## Behaviour worth knowing

- *Current temperature* is the sensor the thermostat regulates on: the external probe when the
  device is set to sensor 1, otherwise the built-in one. It matches the panel.
- *Heating* follows the relay. With the device's hysteresis (`dif`, minimum 1 °C) the relay may
  stay on up to 1 °C above the setpoint.
- The thermostat keeps its manual setpoint apart from the schedule. Switching to **Heat** resumes
  that stored setpoint (as the panel does) and the Home app's target updates to it. No extra
  setpoint write, because a brief wrong setpoint can latch the relay on.
- Changing the setpoint while in **Auto** makes a temporary override: the thermostat stays in
  Auto and returns to the schedule at the next period. The **Override** switch (same accessory)
  is on meanwhile; turning it off resumes the schedule now (the plugin writes the current
  period's temperature, worked out from the schedule, week loop and device clock). Turning it on
  by hand does nothing. Hide it with `"overrideSwitch": false`.
- Mode and temperature changes arriving together (one tap in the Home app) are sent as one batch.
- node-broadlink has no timeout or retry. This plugin queues requests, times each out, and on a
  failure reconnects with a fresh socket and auth before one retry. After three missed polls the
  accessory shows *No Response*.

## Config

```json
{
  "platform": "BeokThermostat",
  "devices": [
    { "name": "Living room", "host": "192.168.1.107", "mac": "34:ea:34:78:fd:48" }
  ]
}
```

Optional per device: `pollInterval` (s, default 30), `timeout` (s, default 5),
`clockSync` (default true), `overrideSwitch` (default true), `overrideName` (default "Schedule Override"),
`manualTimeout` (minutes; after manual/Heat has been on this long, switch back to Auto; 0 = never),
`overrideTimeout` (minutes; after an Auto override has lasted this long, resume the schedule;
0 = let the thermostat end it at the next period). Both count from when the plugin first saw the
state or its last setpoint change, whoever made it (Home, panel, BEOK app); leaving the state
(e.g. back to Auto by hand) clears the timer. Checked at every poll; survives restarts. Give the thermostat a DHCP reservation.

## Development

```sh
npm install
npm test        # runs against a simulated thermostat (test/fake-device.js)
node test/device-check.js <ip> <mac> status    # manual checks against a real one
```
