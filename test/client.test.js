import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { BeokClient, parseMac } from '../lib/client.js';
import { FakeBeok } from './fake-device.js';
import { clockDrift, deviceDay, sameSchedule, scheduleFromStatus, scheduledTemp, validateSchedule } from '../lib/schedule.js';

let dev;
let port;
const client = (opts = {}) => {
  const c = new BeokClient({ host: '127.0.0.1', port, mac: '34:ea:34:78:fd:48', timeout: 300, settle: 0, ...opts });
  return c;
};

before(async () => { dev = new FakeBeok(); port = await dev.start(); });
after(() => dev.stop());

test('parseMac', () => {
  assert.deepEqual(parseMac('34:EA:34:78:fd:48'), [0x34, 0xea, 0x34, 0x78, 0xfd, 0x48]);
  assert.throws(() => parseMac('34:ea:34'));
});

test('status parses the device registers and drops roomTempAdj', async () => {
  const c = client();
  const s = await c.status();
  c.close();
  assert.equal(s.power, 1);
  assert.equal(s.autoMode, 3);
  assert.equal(s.loopMode, 3);
  assert.equal(s.sensor, 1);
  assert.equal(s.roomTemp, 20.5);
  assert.equal(s.externalTemp, 19.5);
  assert.equal(s.thermostatTemp, 19);
  assert.equal(s.weekDay.length, 6);
  assert.deepEqual(s.weekEnd[1], { startHour: 23, startMinute: 0, temp: 19 });
  assert.ok(!('roomTempAdj' in s));
});

test('setMode keeps loop mode and sensor (loop read 3 is written back as 3)', async () => {
  const c = client();
  await c.setMode(0, 3, 1);
  assert.deepEqual([dev.state.autoMode, dev.state.loopMode, dev.state.sensor], [0, 3, 1]);
  await c.setMode(3, 3, 1);
  assert.equal(dev.state.autoMode, 3);
  await assert.rejects(c.setMode(0, 0, 1), /loopMode/);
  c.close();
});

test('setLoop: Auto value follows the loop code, manual stays 0', async () => {
  const c = client();
  await c.setLoop(1, await c.status());
  assert.equal(dev.regs[4], 0x11);
  await c.setMode(0, 1, 1);
  await c.setLoop(2, await c.status());
  assert.equal(dev.regs[4], 0x20);
  await c.setMode(3, 2, 1);           // as the thermostat accessory would: auto value = loop
  assert.equal(dev.regs[4], 0x23);
  await c.setLoop(3, await c.status());
  assert.equal(dev.regs[4], 0x33);
  await assert.rejects(c.setLoop(5, await c.status()), /invalid week loop/);
  c.close();
});

test('setSchedule and setTime round-trip', async () => {
  const c = client();
  const s0 = await c.status();
  const sched = scheduleFromStatus(s0);
  sched.weekDay[2] = { startHour: 11, startMinute: 45, temp: 21.5 };
  sched.weekEnd[0].temp = 20;
  assert.deepEqual(validateSchedule(sched), []);
  await c.setSchedule(sched.weekDay, sched.weekEnd);
  const s1 = await c.status();
  assert.ok(sameSchedule(s1, sched));
  await c.setTime(3, 4, 5, 7);
  assert.deepEqual(dev.state.clock, [3, 4, 5, 7]);
  c.close();
});

test('a lost packet times out, then reconnects with a fresh auth and succeeds', async () => {
  const c = client();
  await c.status();
  const auths = dev.auths;
  dev.drop = 1;
  const s = await c.status();
  assert.equal(s.power, 1);
  assert.equal(dev.auths, auths + 1);
  c.close();
});

test('gives up after one retry', async () => {
  const c = client();
  dev.drop = 10;
  await assert.rejects(c.status(), /timeout/);
  dev.drop = 0;
  c.close();
});

test('a late reply never answers a later request', async () => {
  const c = client({ timeout: 150, retries: 0 });
  await c.status();
  dev.delay = 250;
  await assert.rejects(c.status(), /timeout/);       // reply arrives after we gave up
  dev.delay = 0;
  await c.setTemp(22);
  const s = await c.status();                         // must be the fresh read, not the stale one
  assert.equal(s.thermostatTemp, 22);
  await c.setTemp(19);
  c.close();
});

test('requests are serialized', async () => {
  const c = client();
  dev.delay = 30;
  const results = await Promise.all([c.setTemp(20), c.status(), c.setTemp(21), c.status()]);
  dev.delay = 0;
  assert.equal(results[1].thermostatTemp, 20);
  assert.equal(results[3].thermostatTemp, 21);
  await c.setTemp(19);
  c.close();
});

test('validateSchedule', () => {
  const ok = {
    weekDay: [[6, 0], [8, 0], [11, 30], [12, 30], [17, 0], [22, 0]].map(([h, m]) => ({ startHour: h, startMinute: m, temp: 19 })),
    weekEnd: [{ startHour: 8, startMinute: 0, temp: 20 }, { startHour: 23, startMinute: 0, temp: 17.5 }],
  };
  assert.deepEqual(validateSchedule(ok), []);
  const bad = structuredClone(ok);
  bad.weekDay[3].startHour = 9;     // before period 3
  bad.weekEnd[0].temp = 20.3;
  bad.weekEnd[1].temp = 40;
  assert.equal(validateSchedule(bad).length, 3);
  assert.match(validateSchedule({ weekDay: [], weekEnd: [] })[0], /expected 6/);
});

test('clockDrift and deviceDay', () => {
  const now = new Date(2026, 11, 17, 10, 0, 0); // Thursday
  assert.equal(deviceDay(now), 4);
  assert.equal(deviceDay(new Date(2026, 11, 20)), 7); // Sunday
  assert.equal(clockDrift({ dayofweek: 4, hour: 10, min: 1, sec: 0 }, now), 60);
  assert.equal(clockDrift({ dayofweek: 4, hour: 9, min: 0, sec: 0 }, now), -3600);
  assert.equal(clockDrift({ dayofweek: 5, hour: 10, min: 0, sec: 0 }, now), 86400);
  // Sunday 23:59:30 device vs Monday 00:00:10 real: 40 s behind across the week boundary
  assert.equal(clockDrift({ dayofweek: 7, hour: 23, min: 59, sec: 30 }, new Date(2026, 11, 21, 0, 0, 10)), -40);
});

test('scheduledTemp follows the week loop, the clock and the day', () => {
  const wd = [[6, 0, 18], [8, 30, 19], [11, 30, 20], [12, 30, 21], [18, 30, 22], [22, 0, 17]];
  const st = (loopMode, dayofweek, hour, min) => ({
    loopMode, dayofweek, hour, min,
    weekDay: wd.map(([h, m, t]) => ({ startHour: h, startMinute: m, temp: t })),
    weekEnd: [{ startHour: 8, startMinute: 0, temp: 23 }, { startHour: 23, startMinute: 0, temp: 16 }],
  });
  assert.equal(scheduledTemp(st(1, 4, 12, 0)), 20);    // Thu 12:00 -> period 3
  assert.equal(scheduledTemp(st(1, 4, 11, 30)), 20);   // exactly at the start
  assert.equal(scheduledTemp(st(1, 4, 23, 59)), 17);
  assert.equal(scheduledTemp(st(1, 6, 9, 0)), 23);     // Sat under 12345,67 -> rest day
  assert.equal(scheduledTemp(st(1, 6, 7, 0)), 17);     // Sat before 8:00 -> Friday's last period
  assert.equal(scheduledTemp(st(1, 1, 5, 0)), 16);     // Mon before 6:00 -> Sunday's last
  assert.equal(scheduledTemp(st(2, 6, 9, 0)), 19);     // Sat under 123456,7 -> workday
  assert.equal(scheduledTemp(st(2, 7, 9, 0)), 23);     // Sun under 123456,7 -> rest day
  assert.equal(scheduledTemp(st(3, 7, 9, 0)), 19);     // Sun under 1234567 -> workday
  assert.equal(scheduledTemp(st(5, 4, 12, 0)), null);  // unknown loop code
});
