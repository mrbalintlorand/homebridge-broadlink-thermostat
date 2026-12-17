// Server side of the settings page (runs in its own process, started by the Homebridge UI).
// It talks to the thermostat with its own connection; the plugin's connection is unaffected.
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import { BeokClient } from '../lib/client.js';
import { clockDrift, deviceDay, sameSchedule, scheduleFromStatus, validateSchedule } from '../lib/schedule.js';

async function withClient({ host, mac, port, timeout }, fn) {
  if (!host || !mac) throw new RequestError('Device needs an IP address and a MAC address', { status: 400 });
  const client = new BeokClient({ host, mac, port: Number(port) || 80, timeout: Math.max(1, Number(timeout) || 5) * 1000 });
  try {
    return await fn(client);
  } catch (err) {
    if (err instanceof RequestError) throw err;
    throw new RequestError(err.message, { status: 500 });
  } finally {
    client.close();
  }
}

function view(s) {
  return {
    ...scheduleFromStatus(s),
    clock: { hour: s.hour, min: s.min, sec: s.sec, day: s.dayofweek, drift: clockDrift(s) },
    limits: { min: s.svl, max: s.svh },
    mode: s.power ? (s.autoMode ? 'schedule' : 'manual') : 'off',
    setpoint: s.thermostatTemp,
  };
}

class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super();

    this.onRequest('/status', (dev) => withClient(dev, async (c) => view(await c.status())));

    this.onRequest('/schedule', ({ device, schedule }) => withClient(device, async (c) => {
      const before = await c.status();
      const errors = validateSchedule(schedule, { minTemp: before.svl, maxTemp: before.svh });
      if (errors.length) throw new RequestError(errors.join('; '), { status: 400 });
      await c.setSchedule(schedule.weekDay, schedule.weekEnd);
      const after = await c.status();
      if (!sameSchedule(after, schedule)) {
        throw new RequestError('The thermostat did not keep the new schedule (read-back differs). Reload to see what it holds.', { status: 500 });
      }
      return view(after);
    }));

    this.onRequest('/sync-clock', (dev) => withClient(dev, async (c) => {
      const now = new Date();
      await c.setTime(now.getHours(), now.getMinutes(), now.getSeconds(), deviceDay(now));
      return view(await c.status());
    }));

    this.ready();
  }
}

(() => new UiServer())();
