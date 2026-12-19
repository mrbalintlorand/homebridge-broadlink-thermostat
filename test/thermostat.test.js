import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as hap from '@homebridge/hap-nodejs';
import { BeokThermostat } from '../lib/thermostat.js';
import { FakeBeok } from './fake-device.js';

const { Characteristic: C, Service } = hap;
const T = C.TargetHeatingCoolingState;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silent = { info() {}, warn() {}, error() {}, debug() {} };

let dev;
let port;
let t;
let svc;
let sw;

before(async () => { dev = new FakeBeok(); port = await dev.start(); });
after(() => dev.stop());

beforeEach(async () => {
  t?.stop();
  // back to: on, schedule, setpoint 19
  dev.regs[1] = 0x11; dev.regs[4] = 0x33; dev.regs[3] = 38; dev.regs[0] = 0;
  dev.regs[16] = 12; dev.regs[17] = 0; dev.regs[19] = 4; // Thu 12:00 -> weekday period 3 (11:30), 19 °C
  const accessory = new hap.Accessory('BEOK', hap.uuid.generate(String(Math.random())));
  accessory.context = {};
  const api = { hap };
  t = new BeokThermostat({ log: silent, api }, accessory, { name: 'BEOK', host: '127.0.0.1', mac: '34:ea:34:78:fd:48', clockSync: false });
  t.client.host.port = port;
  t.client.settle = 0;
  t.client.timeout = 300;
  svc = accessory.getService(Service.Thermostat);
  sw = accessory.getServiceById(Service.Switch, 'override');
  t.start();
  await sleep(100);
});

after(() => t?.stop());

const set = (char, v) => svc.getCharacteristic(char).handleSetRequest(v);
const get = (char) => svc.getCharacteristic(char).handleGetRequest();
const settle = () => sleep(700);

test('reports state from the device', async () => {
  assert.equal(await get(T), T.AUTO);
  assert.equal(await get(C.CurrentTemperature), 19.5); // external sensor (sensor 1)
  assert.equal(await get(C.TargetTemperature), 19);
  assert.equal(await get(C.CurrentHeatingCoolingState), C.CurrentHeatingCoolingState.HEAT);
});

test('Auto -> Heat writes only manual mode; the stored manual setpoint resumes and Home follows it', async () => {
  dev.manualSetpoint = 23; // the device resumes this on its own
  const before = dev.requests.length;
  await set(T, T.HEAT);
  await settle();
  assert.equal(dev.state.autoMode, 0);
  assert.equal(dev.state.loopMode, 3);
  assert.equal(dev.state.sensor, 1);
  assert.equal(dev.state.setpoint, 23);
  assert.equal(dev.requests.slice(before).filter((r) => r.func !== 0x03).length, 1);
  assert.equal(await get(T), T.HEAT);
  assert.equal(await get(C.TargetTemperature), 23);
  dev.manualSetpoint = 0;
});

test('mode + temperature from one Home tap are applied together', async () => {
  const before = dev.requests.length;
  await set(T, T.HEAT);
  await set(C.TargetTemperature, 21.5);
  await settle();
  assert.equal(dev.state.autoMode, 0);
  assert.equal(dev.state.setpoint, 21.5);
  const writes = dev.requests.slice(before).filter((r) => r.func !== 0x03);
  assert.equal(writes.length, 2); // setMode, setTemp
});

test('Off and back to Auto keeps the panel lock', async () => {
  dev.regs[0] = 1;
  await set(T, T.OFF);
  await settle();
  assert.equal(dev.state.power, 0);
  assert.equal(dev.state.remoteLock, 1);
  assert.equal(await get(T), T.OFF);
  await set(T, T.AUTO);
  await settle();
  assert.equal(dev.state.power, 1);
  assert.equal(dev.state.autoMode, 3);
  assert.equal(dev.state.remoteLock, 1);
});

test('Auto writes the loop code as the auto value (BEOK: 12345,67 -> 0x11)', async () => {
  dev.regs[4] = 0x10; // manual, loop 1
  await sleep(50);
  await set(T, T.AUTO);
  await settle();
  assert.equal(dev.regs[4], 0x11);
});

test('no write when nothing changes', async () => {
  const before = dev.requests.length;
  await set(T, T.AUTO);
  await set(C.TargetTemperature, 19);
  await settle();
  assert.equal(dev.requests.slice(before).filter((r) => r.func !== 0x03).length, 0);
});

test('while failing, reads answer No Response and writes are refused', async () => {
  t.failing = true;
  await assert.rejects(get(C.CurrentTemperature));
  await assert.rejects(set(C.TargetTemperature, 20));
  t.failing = false;
});

test('a failed write puts the real device state back in Home', async () => {
  t.client.retries = 0;
  dev.drop = 1;                      // the read at the start of the write is lost
  await set(C.TargetTemperature, 25);
  await sleep(1200);                 // debounce + timeout + the poll that follows
  assert.equal(dev.state.setpoint, 19);
  assert.equal(svc.getCharacteristic(C.TargetTemperature).value, 19);
});

test('setpoint changed in Auto shows Override on; turning it off resumes the schedule', async () => {
  const on = () => sw.getCharacteristic(C.On).handleGetRequest();
  assert.equal(await on(), false);
  await set(C.TargetTemperature, 22);
  await settle();
  assert.equal(dev.state.autoMode, 3);
  assert.equal(await on(), true);
  assert.equal(await get(T), T.AUTO);
  await sw.getCharacteristic(C.On).handleSetRequest(false);
  await settle();
  assert.equal(dev.state.setpoint, 19);               // the 11:30 period's temperature
  assert.equal(await on(), false);
  assert.equal(sw.getCharacteristic(C.On).value, false);
});

test('turning Override on by hand does nothing', async () => {
  const before = dev.requests.length;
  await sw.getCharacteristic(C.On).handleSetRequest(true);
  await settle();
  assert.equal(dev.requests.slice(before).filter((r) => r.func !== 0x03).length, 0);
  assert.equal(sw.getCharacteristic(C.On).value, false);
});

test('overrideSwitch: false removes the switch', () => {
  const accessory = new hap.Accessory('BEOK2', hap.uuid.generate('x2'));
  accessory.context = {};
  const mk = (cfg) => new BeokThermostat({ log: silent, api: { hap } }, accessory, { name: 'B', host: '127.0.0.1', mac: '34:ea:34:78:fd:49', ...cfg });
  mk({}).stop();
  assert.ok(accessory.getServiceById(Service.Switch, 'override'));
  mk({ overrideSwitch: false }).stop();
  assert.equal(accessory.getServiceById(Service.Switch, 'override'), undefined);
});

test('manualTimeout: manual (from anywhere) goes back to Auto after the timeout', async () => {
  t.manualTimeoutMs = 60 * 60_000;
  let clock = Date.now();
  t.now = () => clock;
  await set(T, T.HEAT);
  await settle();
  assert.equal(dev.state.autoMode, 0);
  assert.ok(t.accessory.context.manualSince);
  clock += 59 * 60_000;
  await set(C.TargetTemperature, dev.state.setpoint); // no-op write, forces a read
  await settle();
  assert.equal(dev.state.autoMode, 0);                // not yet
  clock += 2 * 60_000;
  await set(C.TargetTemperature, dev.state.setpoint);
  await sleep(1500);                                  // read -> timeout -> queued Auto -> applied
  assert.equal(dev.state.autoMode, 3);
  assert.equal(t.accessory.context.manualSince, null);
});

test('overrideTimeout: an Auto override resumes the schedule after the timeout', async () => {
  t.overrideTimeoutMs = 30 * 60_000;
  let clock = Date.now();
  t.now = () => clock;
  await set(C.TargetTemperature, 22);
  await settle();
  assert.equal(await sw.getCharacteristic(C.On).handleGetRequest(), true);
  clock += 31 * 60_000;
  await set(C.TargetTemperature, 22);                 // no-op write, forces a read
  await sleep(1500);
  assert.equal(dev.state.setpoint, 19);
  assert.equal(t.accessory.context.overrideSince, null);
});

test('timeouts retry at most every 5 minutes when the device does not follow', async () => {
  t.overrideTimeoutMs = 30 * 60_000;
  let clock = Date.now();
  t.now = () => clock;
  let warns = 0;
  t.log = { ...silent, warn: () => { warns++; } };
  dev.regs[4] = 0x53;                                 // unknown loop code: resume is impossible
  await set(C.TargetTemperature, 22);
  await settle();
  clock += 31 * 60_000;
  await set(C.TargetTemperature, 22);
  await sleep(1200);
  assert.equal(warns, 1);                             // tried once: "cannot resume"
  for (let i = 0; i < 3; i++) {                       // more reads within 5 min: no new attempts
    clock += 60_000;
    await set(C.TargetTemperature, 22);
    await sleep(900);
  }
  assert.equal(warns, 1);
  clock += 3 * 60_000;                                // past 5 min: one retry
  await set(C.TargetTemperature, 22);
  await sleep(1200);
  assert.equal(warns, 2);
});

test('manualTimeout: a setpoint change restarts the countdown; Auto by hand clears it', async () => {
  t.manualTimeoutMs = 60 * 60_000;
  let clock = Date.now();
  t.now = () => clock;
  await set(T, T.HEAT);
  await settle();
  clock += 50 * 60_000;
  await set(C.TargetTemperature, 21);                 // restarts the 60 min
  await settle();
  clock += 50 * 60_000;                               // 100 min since Heat, 50 since the change
  await set(C.TargetTemperature, 21);
  await sleep(1200);
  assert.equal(dev.state.autoMode, 0);
  await set(T, T.AUTO);                               // back to Auto by hand
  await settle();
  assert.equal(t.accessory.context.manualSince, null);
  await set(T, T.HEAT);                               // a new manual period starts from zero
  await settle();
  assert.equal(t.accessory.context.manualSince, clock);
});

test('the override timeout fires right after the manual timeout fired (separate retry guards)', async () => {
  t.manualTimeoutMs = 2 * 60_000;
  t.overrideTimeoutMs = 2 * 60_000;
  let clock = Date.now();
  t.now = () => clock;
  await set(T, T.HEAT);
  await settle();
  clock += 3 * 60_000;
  await set(C.TargetTemperature, dev.state.setpoint);
  await sleep(1500);
  assert.equal(dev.state.autoMode, 3);                // manual timeout fired
  await set(C.TargetTemperature, 22);                 // override in Auto, one minute later
  await settle();
  clock += 3 * 60_000;
  await set(C.TargetTemperature, 22);
  await sleep(1500);
  assert.equal(dev.state.setpoint, 19);               // override timeout fired too
});

test('Override switch carries a name the Home app shows', () => {
  assert.equal(sw.getCharacteristic(C.ConfiguredName).value, 'Schedule Override');
  assert.equal(sw.getCharacteristic(C.Name).value, 'Schedule Override');
});
