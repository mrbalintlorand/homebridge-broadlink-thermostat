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

before(async () => { dev = new FakeBeok(); port = await dev.start(); });
after(() => dev.stop());

beforeEach(async () => {
  t?.stop();
  // back to: on, schedule, setpoint 19
  dev.regs[1] = 0x11; dev.regs[4] = 0x33; dev.regs[3] = 38; dev.regs[0] = 0;
  const accessory = new hap.Accessory('BEOK', hap.uuid.generate(String(Math.random())));
  accessory.context = {};
  const api = { hap };
  t = new BeokThermostat({ log: silent, api }, accessory, { name: 'BEOK', host: '127.0.0.1', mac: '34:ea:34:78:fd:48', clockSync: false });
  t.client.host.port = port;
  t.client.settle = 0;
  t.client.timeout = 300;
  svc = accessory.getService(Service.Thermostat);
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
