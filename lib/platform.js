// Dynamic platform: accessories are cached by Homebridge, so they keep their room and name in the
// Home app even if the plugin fails to load once.
import { BeokThermostat } from './thermostat.js';

export const PLUGIN_NAME = 'homebridge-beok-thermostat';
export const PLATFORM_NAME = 'BeokThermostat';

export class BeokPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config ?? {};
    this.api = api;
    this.cached = new Map();
    this.thermostats = [];

    api.on('didFinishLaunching', () => this.#setup());
    api.on('shutdown', () => this.thermostats.forEach((t) => t.stop()));
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  #setup() {
    const { uuid } = this.api.hap;
    const PlatformAccessory = this.api.platformAccessory;
    const wanted = new Set();

    for (const dev of this.config.devices ?? []) {
      if (!dev?.host || !dev?.mac) {
        this.log.error('Skipping a device without host or mac:', JSON.stringify(dev));
        continue;
      }
      const id = uuid.generate(`${PLATFORM_NAME}:${dev.mac.toLowerCase()}`);
      wanted.add(id);
      let accessory = this.cached.get(id);
      if (!accessory) {
        accessory = new PlatformAccessory(dev.name || 'BEOK Thermostat', id);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.log.info(`Added ${accessory.displayName} (${dev.host})`);
      }
      try {
        const t = new BeokThermostat(this, accessory, dev);
        this.thermostats.push(t);
        t.start();
      } catch (err) {
        this.log.error(`${dev.name || dev.host}: ${err.message}`);
      }
    }

    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach((a) => this.log.info(`Removed ${a.displayName} (no longer in config)`));
    }
  }
}
