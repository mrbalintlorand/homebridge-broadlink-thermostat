// Manual checks against a real thermostat (not part of npm test). Each write is read back and undone.
//   node test/device-check.js <ip> <mac> status     read only
//   node test/device-check.js <ip> <mac> clock      set the clock to local time, read back
//   node test/device-check.js <ip> <mac> schedule   write the same schedule, then +0.5 on one period and back
//   node test/device-check.js <ip> <mac> autotemp   in schedule mode: setpoint +0.5, watch tempManual, restore
//   node test/device-check.js <ip> <mac> loop       switch the week loop to another option and back
//   node test/device-check.js <ip> <mac> resume     check the computed schedule setpoint, override it, resume
import { BeokClient } from '../lib/client.js';
import { clockDrift, deviceDay, sameSchedule, scheduleFromStatus, scheduledTemp } from '../lib/schedule.js';

const [host, mac, cmd = 'status'] = process.argv.slice(2);
if (!host || !mac) {
  console.error('usage: node test/device-check.js <ip> <mac> [status|clock|schedule|autotemp]');
  process.exit(2);
}
const c = new BeokClient({ host, mac, debug: (m) => console.log('  debug:', m) });
let fails = 0;
const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) fails++; };
const brief = (s) => ({
  power: s.power, active: s.active, tempManual: s.tempManual, autoMode: s.autoMode, loopMode: s.loopMode,
  sensor: s.sensor, roomTemp: s.roomTemp, externalTemp: s.externalTemp, setpoint: s.thermostatTemp,
  clock: `day${s.dayofweek} ${s.hour}:${String(s.min).padStart(2, '0')}:${String(s.sec).padStart(2, '0')}`,
  drift: clockDrift(s),
});

async function main() {
  const s0 = await c.status();
  console.log('NOW (local)', new Date().toString(), 'device day should be', deviceDay(new Date()));
  console.log('STATUS', brief(s0));

  if (cmd === 'status') {
    console.log(JSON.stringify(scheduleFromStatus(s0)));
  } else if (cmd === 'clock') {
    const now = new Date();
    await c.setTime(now.getHours(), now.getMinutes(), now.getSeconds(), deviceDay(now));
    const s = await c.status();
    console.log('AFTER', brief(s));
    check(`clock within 5 s of local time (drift ${clockDrift(s)} s)`, Math.abs(clockDrift(s)) <= 5);
  } else if (cmd === 'schedule') {
    const orig = scheduleFromStatus(s0);
    console.log('SCHEDULE', JSON.stringify(orig));
    try {
      await c.setSchedule(orig.weekDay, orig.weekEnd);
      check('rewrite same schedule, read back equal', sameSchedule(await c.status(), orig));
      const mod = structuredClone(orig);
      mod.weekEnd[1].temp += mod.weekEnd[1].temp < s0.svh ? 0.5 : -0.5;
      await c.setSchedule(mod.weekDay, mod.weekEnd);
      const s = await c.status();
      check(`weekend period 2 -> ${mod.weekEnd[1].temp}, read back ${s.weekEnd[1].temp}`, sameSchedule(s, mod));
    } finally {
      await c.setSchedule(orig.weekDay, orig.weekEnd);
      check('original schedule restored', sameSchedule(await c.status(), orig));
    }
  } else if (cmd === 'autotemp') {
    if (!s0.autoMode) throw new Error('thermostat is not in schedule mode');
    const t1 = s0.thermostatTemp + 0.5;
    try {
      await c.setTemp(t1);
      const s = await c.status();
      console.log('AFTER setTemp', brief(s));
      check(`still in schedule mode (autoMode ${s.autoMode})`, s.autoMode === s0.autoMode);
      check(`setpoint ${s.thermostatTemp} = ${t1}`, s.thermostatTemp === t1);
    } finally {
      await c.setTemp(s0.thermostatTemp);
      const s = await c.status();
      console.log('RESTORED', brief(s));
      check('setpoint and mode restored', s.thermostatTemp === s0.thermostatTemp && s.autoMode === s0.autoMode);
    }
  } else if (cmd === 'resume') {
    if (!s0.autoMode || s0.tempManual) throw new Error('needs Auto with no override running');
    const t0 = scheduledTemp(s0);
    check(`computed schedule setpoint ${t0} = device setpoint ${s0.thermostatTemp}`, t0 === s0.thermostatTemp);
    try {
      await c.setTemp(s0.thermostatTemp + 0.5);
      const s = await c.status();
      check(`override on (tempManual ${s.tempManual})`, s.tempManual === 1);
    } finally {
      await c.setTemp(scheduledTemp(await c.status()));
      const s = await c.status();
      console.log('RESUMED', brief(s));
      check(`override off and setpoint ${s.thermostatTemp} back`, s.tempManual === 0 && s.thermostatTemp === s0.thermostatTemp);
    }
  } else if (cmd === 'loop') {
    if (![1, 2, 3].includes(s0.loopMode)) throw new Error(`week loop reads ${s0.loopMode}; set it in the BEOK app first`);
    const other = s0.loopMode === 1 ? 2 : 1;
    try {
      await c.setLoop(other, s0);
      const s = await c.status();
      console.log('AFTER setLoop', other, brief(s));
      check(`loop ${s.loopMode} = ${other}`, s.loopMode === other);
      check(`auto/manual kept (autoMode ${s.autoMode})`, s.autoMode === (s0.autoMode ? other : 0));
      check('sensor kept', s.sensor === s0.sensor);
    } finally {
      await c.setLoop(s0.loopMode, s0);
      const s = await c.status();
      console.log('RESTORED', brief(s));
      check('loop and mode restored', s.loopMode === s0.loopMode && s.autoMode === s0.autoMode);
    }
  } else {
    throw new Error(`unknown command ${cmd}`);
  }
  if (cmd !== 'status') console.log(fails ? `\n${fails} FAIL(S)` : '\nALL PASS');
}

main()
  .catch((e) => { console.error('ERROR:', e.message); process.exitCode = 1; })
  .finally(() => c.close());
