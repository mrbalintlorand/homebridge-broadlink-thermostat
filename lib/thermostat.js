// One BEOK thermostat as a HomeKit Thermostat service.
//
// Mapping (decided from the 2026-12-16 device test):
//   Off  = power 0
//   Heat = power 1, manual mode (fixed setpoint)
//   Auto = power 1, device schedule
//   Current temperature = the sensor the device regulates on: externalTemp when sensor is 1
//     (external probe), roomTemp otherwise. The panel shows the same number.
//   Heating = power 1 and the relay (active) on. With hysteresis dif=1 the relay can stay on up
//     to 1 degree above the setpoint; that is the device, not a bug.
// The device keeps its manual setpoint separately from the schedule. Switching to Heat resumes that
// stored setpoint, as the panel does, and the Home app's target follows it. Writing the setpoint
// the Home app showed instead would run the device at the stored value for a moment, which can
// latch the relay on (hysteresis; seen in the 2026-12-16 test).
import { BeokClient } from './client.js';
import { clockDrift, deviceDay, scheduledTemp } from './schedule.js';

const DEBOUNCE_MS = 400;      // Home sends mode + temperature as separate writes; apply them together
const CLOCK_SYNC_AT = [4, 5]; // 04:05 local, after any DST switch
const CLOCK_MAX_DRIFT_S = 60;

export class BeokThermostat {
  constructor(platform, accessory, config) {
    this.platform = platform;
    this.log = platform.log;
    this.api = platform.api;
    this.accessory = accessory;
    this.config = config;
    this.name = config.name || 'BEOK Thermostat';
    this.pollMs = Math.max(10, Number(config.pollInterval) || 30) * 1000;
    this.clockSync = config.clockSync !== false;
    this.overrideSwitch = config.overrideSwitch !== false;
    // Optional: minutes after which manual mode / an Auto override goes back to the schedule (0 = never).
    this.manualTimeoutMs = Math.max(0, Number(config.manualTimeout) || 0) * 60_000;
    this.overrideTimeoutMs = Math.max(0, Number(config.overrideTimeout) || 0) * 60_000;
    this.now = () => Date.now();

    this.client = new BeokClient({
      host: config.host,
      mac: config.mac,
      port: Number(config.port) || 80, // not in the schema; for tests
      timeout: Math.max(1, Number(config.timeout) || 5) * 1000,
      debug: (m) => this.log.debug(`${this.name}: ${m}`),
    });

    this.s = null;          // last status read
    this.lastOk = 0;        // time of last successful read
    this.failing = false;
    this.pending = {};      // writes waiting for the debounce
    this.debounce = null;
    this.busy = 0;          // writes queued or running: polls do not overwrite the Home app's view meanwhile
    this.queued = 0;        // writes in the current debounce window
    this.chain = Promise.resolve();

    this.#setupServices();
  }

  #setupServices() {
    const { Service, Characteristic: C } = this.api.hap;
    const a = this.accessory;
    a.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'BEOK')
      .setCharacteristic(C.Model, 'Hysen HY02/HY03 (Broadlink 0x4ead)')
      .setCharacteristic(C.SerialNumber, this.config.mac.toLowerCase());

    const svc = a.getService(Service.Thermostat) || a.addService(Service.Thermostat, this.name);
    this.svc = svc;

    svc.getCharacteristic(C.CurrentHeatingCoolingState)
      .setProps({ validValues: [C.CurrentHeatingCoolingState.OFF, C.CurrentHeatingCoolingState.HEAT] })
      .onGet(() => this.#get(C.CurrentHeatingCoolingState, (s) => this.#currentState(s)));

    svc.getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          C.TargetHeatingCoolingState.OFF,
          C.TargetHeatingCoolingState.HEAT,
          C.TargetHeatingCoolingState.AUTO,
        ],
      })
      .onGet(() => this.#get(C.TargetHeatingCoolingState, (s) => this.#targetState(s)))
      .onSet((v) => this.#queue({ target: v }));

    svc.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -10, maxValue: 60, minStep: 0.5 })
      .onGet(() => this.#get(C.CurrentTemperature, (s) => this.#currentTemp(s)));

    svc.getCharacteristic(C.TargetTemperature)
      .setProps({ minValue: 5, maxValue: 35, minStep: 0.5 })
      .onGet(() => this.#get(C.TargetTemperature, (s) => s.thermostatTemp))
      .onSet((v) => this.#queue({ temp: v }));

    svc.getCharacteristic(C.TemperatureDisplayUnits)
      .setProps({ validValues: [C.TemperatureDisplayUnits.CELSIUS] })
      .onGet(() => C.TemperatureDisplayUnits.CELSIUS);

    // "Override" switch: on while a setpoint changed in Auto overrides the schedule (the device's
    // tempManual flag; it ends by itself at the next period). Turning it off resumes the schedule.
    const existing = a.getServiceById(Service.Switch, 'override');
    if (!this.overrideSwitch) {
      if (existing) a.removeService(existing);
      return;
    }
    const swName = this.config.overrideName || 'Schedule Override';
    const sw = existing || a.addService(Service.Switch, swName, 'override');
    this.overrideSvc = sw;
    // The Home app names secondary services from ConfiguredName (else it shows the accessory name).
    if (!sw.testCharacteristic(C.ConfiguredName)) sw.addOptionalCharacteristic(C.ConfiguredName);
    sw.setCharacteristic(C.Name, swName).setCharacteristic(C.ConfiguredName, swName);
    sw.getCharacteristic(C.On)
      .onGet(() => this.#get(C.On, (st) => this.#overriding(st), sw))
      .onSet((on) => {
        if (on) {
          // An override starts by changing the temperature; flip the switch back.
          setTimeout(() => this.s && sw.updateCharacteristic(C.On, this.#overriding(this.s)), 500);
          return;
        }
        this.#queue({ resume: true });
      });
  }

  #overriding(s) {
    return Boolean(s.power && s.autoMode && s.tempManual);
  }

  start() {
    this.#poll().then(() => this.clockSync && this.syncClock().catch(() => {}));
    this.pollTimer = setInterval(() => this.#poll(), this.pollMs);
    if (this.clockSync) this.#scheduleClockSync();
  }

  stop() {
    clearInterval(this.pollTimer);
    clearTimeout(this.clockTimer);
    clearTimeout(this.debounce);
    this.client.close();
  }

  // ---------------------------------------------------------------- reading

  #currentState(s) {
    const { OFF, HEAT } = this.api.hap.Characteristic.CurrentHeatingCoolingState;
    return s.power && s.active ? HEAT : OFF;
  }

  #targetState(s) {
    const { OFF, HEAT, AUTO } = this.api.hap.Characteristic.TargetHeatingCoolingState;
    if (!s.power) return OFF;
    return s.autoMode ? AUTO : HEAT;
  }

  #currentTemp(s) {
    return s.sensor === 1 ? s.externalTemp : s.roomTemp;
  }

  // Before the first read, answer with the value Homebridge cached from the last run.
  #get(char, fn, svc = this.svc) {
    if (this.failing) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.s ? fn(this.s) : svc.getCharacteristic(char).value;
  }

  async #poll() {
    if (this.busy) return;
    try {
      const s = await this.client.status();
      if (!this.busy) this.#update(s);
    } catch (err) {
      const stale = !this.lastOk || Date.now() - this.lastOk > 3 * this.pollMs;
      if (stale && !this.failing) {
        this.failing = true;
        this.log.warn(`${this.name}: not responding (${err.message})`);
      } else {
        this.log.debug(`${this.name}: poll failed (${err.message})`);
      }
    }
  }

  #update(s) {
    const C = this.api.hap.Characteristic;
    if (this.failing) this.log.info(`${this.name}: responding again`);
    this.failing = false;
    this.lastOk = Date.now();
    this.s = s;

    // Setpoint limits from the device (svl/svh), if they look sane.
    if (s.svl >= 5 && s.svh <= 35 && s.svl < s.svh) {
      const tt = this.svc.getCharacteristic(C.TargetTemperature);
      if (tt.props.minValue !== s.svl || tt.props.maxValue !== s.svh) {
        tt.setProps({ minValue: s.svl, maxValue: s.svh });
      }
    }

    this.svc.updateCharacteristic(C.CurrentHeatingCoolingState, this.#currentState(s));
    this.svc.updateCharacteristic(C.TargetHeatingCoolingState, this.#targetState(s));
    this.svc.updateCharacteristic(C.CurrentTemperature, this.#currentTemp(s));
    this.svc.updateCharacteristic(C.TargetTemperature, s.thermostatTemp);
    this.overrideSvc?.updateCharacteristic(C.On, this.#overriding(s));
    this.#checkTimeouts(s);
  }

  // Manual mode / override set from anywhere (Home, panel, BEOK app) is noticed at the next read.
  // Leaving the state (e.g. back to Auto by hand) clears its timer.
  // The start time lives in the accessory cache, so a Homebridge restart does not reset it.
  #checkTimeouts(s) {
    const ctx = this.accessory.context;
    const now = this.now();
    // A setpoint change (from anywhere) while the state lasts restarts its countdown.
    const track = (key, active) => {
      const before = ctx[key] ?? null;
      const tempKey = `${key}Temp`;
      const changed = active && ctx[tempKey] !== s.thermostatTemp;
      ctx[key] = active ? (before === null || changed ? now : before) : null;
      ctx[tempKey] = active ? s.thermostatTemp : null;
      if (ctx[key] !== before) this.api.updatePlatformAccessories?.([this.accessory]);
      return active ? now - ctx[key] : -1;
    };
    const manualFor = track('manualSince', Boolean(s.power && !s.autoMode));
    const overrideFor = track('overrideSince', this.#overriding(s));
    if (this.queued) return; // a write is about to go out; look again after it
    const T = this.api.hap.Characteristic.TargetHeatingCoolingState;
    // Fire once per expiry. If the device does not follow (ignored write, unknown loop code), retry
    // every 5 minutes rather than every poll. Per timer, so one never holds back the other.
    this.fired ??= {};
    const due = (key, timeoutMs, elapsed) => {
      if (!timeoutMs || elapsed < timeoutMs) return false;
      const f = this.fired[key];
      if (f && f.since === ctx[key] && now - f.at < 5 * 60_000) return false;
      this.fired[key] = { since: ctx[key], at: now };
      return true;
    };
    if (due('manualSince', this.manualTimeoutMs, manualFor)) {
      this.log.info(`${this.name}: manual timeout (${this.manualTimeoutMs / 60_000} min) reached, back to the schedule`);
      this.#queue({ target: T.AUTO });
    } else if (due('overrideSince', this.overrideTimeoutMs, overrideFor)) {
      this.log.info(`${this.name}: override timeout (${this.overrideTimeoutMs / 60_000} min) reached, resuming the schedule`);
      this.#queue({ resume: true });
    }
  }

  // ---------------------------------------------------------------- writing

  #queue(change) {
    if (this.failing) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    Object.assign(this.pending, change);
    clearTimeout(this.debounce);
    this.busy++;
    this.queued++;
    this.debounce = setTimeout(() => {
      const p = this.pending;
      const n = this.queued;
      this.pending = {};
      this.queued = 0;
      this.chain = this.chain
        .then(() => this.#apply(p))
        .then(() => { this.busy -= n; }, (err) => {
          this.busy -= n;
          this.log.error(`${this.name}: write failed (${err.message})`);
          // Show the device's real state again instead of what Home asked for. (Must run after
          // busy drops, or the poll skips itself.)
          return this.#poll();
        });
    }, DEBOUNCE_MS);
  }

  async #apply(p) {
    const T = this.api.hap.Characteristic.TargetHeatingCoolingState;
    const c = this.client;
    let s = await c.status();
    const desc = [];

    const wantPower = p.target === undefined ? s.power : (p.target === T.OFF ? 0 : 1);
    if (wantPower !== s.power) {
      await c.setPower(wantPower, s.remoteLock);
      desc.push(wantPower ? 'on' : 'off');
    }

    let temp = p.temp;
    if (p.target === T.HEAT || p.target === T.AUTO) {
      const wantAuto = p.target === T.AUTO;
      if (Boolean(s.autoMode) !== wantAuto) {
        // In Auto the BEOK's mode value is the week loop code (1-3); manual is 0.
        await c.setMode(wantAuto ? s.loopMode : 0, s.loopMode, s.sensor);
        desc.push(wantAuto ? 'schedule' : 'manual');
      }
    }

    if (temp !== undefined) {
      s = await c.status();
      const t = Math.min(Math.max(Math.round(temp * 2) / 2, s.svl || 5), s.svh || 35);
      if (s.thermostatTemp !== t) {
        await c.setTemp(t);
        desc.push(`${t} °C`);
      }
    }

    if (p.resume && temp === undefined) {
      s = await c.status();
      if (this.#overriding(s)) {
        const t = scheduledTemp(s);
        if (t === null) {
          this.log.warn(`${this.name}: cannot resume the schedule: unknown week loop code ${s.loopMode}`);
        } else {
          // Writing the current period's setpoint clears the override (tested 2026-12-17).
          await c.setTemp(t);
          desc.push(`schedule resumed (${t} °C)`);
        }
      }
    }

    s = await c.status();
    if (desc.length) this.log.info(`${this.name}: set ${desc.join(', ')}`);
    this.#update(s);
  }

  // ---------------------------------------------------------------- clock

  #scheduleClockSync() {
    const now = new Date();
    const next = new Date(now);
    next.setHours(CLOCK_SYNC_AT[0], CLOCK_SYNC_AT[1], 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    this.clockTimer = setTimeout(() => {
      this.syncClock().catch(() => {});
      this.#scheduleClockSync();
    }, next - now);
  }

  /** Set the device clock to local time if it is off by more than a minute. */
  async syncClock() {
    try {
      const s = await this.client.status();
      const drift = clockDrift(s);
      if (Math.abs(drift) <= CLOCK_MAX_DRIFT_S) {
        this.log.debug(`${this.name}: clock OK (drift ${drift} s)`);
        return;
      }
      const now = new Date();
      await this.client.setTime(now.getHours(), now.getMinutes(), now.getSeconds(), deviceDay(now));
      const after = clockDrift(await this.client.status());
      this.log.info(`${this.name}: clock was off by ${drift} s, set to local time (now off by ${after} s)`);
    } catch (err) {
      this.log.warn(`${this.name}: clock sync failed (${err.message})`);
      throw err;
    }
  }
}
