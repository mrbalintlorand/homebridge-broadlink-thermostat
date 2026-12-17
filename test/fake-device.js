// A simulated BEOK/Hysen thermostat speaking the Broadlink UDP protocol, for tests.
// Holds 0x16 Modbus-style registers (44 bytes); read = func 0x03, write = 0x06 / 0x10.
import dgram from 'node:dgram';
import crypto from 'node:crypto';

const DEFAULT_KEY = Buffer.from([0x09, 0x76, 0x28, 0x34, 0x3f, 0xe9, 0x9e, 0x23, 0x76, 0x5c, 0x15, 0x13, 0xac, 0xcf, 0x8b, 0x02]);
const IV = Buffer.from([0x56, 0x2e, 0x17, 0x99, 0x6d, 0x09, 0x3d, 0x28, 0xdd, 0xb3, 0xba, 0x69, 0x5a, 0x2e, 0x6f, 0x58]);

const enc = (key, b) => crypto.createCipheriv('aes-128-cbc', key, IV).setAutoPadding(false).update(b);
const dec = (key, b) => {
  const d = crypto.createDecipheriv('aes-128-cbc', key, IV).setAutoPadding(false);
  return Buffer.concat([d.update(b), d.final()]);
};
const pad16 = (b) => Buffer.concat([b, Buffer.alloc((16 - (b.length % 16)) % 16)]);

export class FakeBeok {
  constructor() {
    this.key = crypto.randomBytes(16);
    this.auths = 0;
    this.requests = [];   // decoded requests (func, addr, data) after auth
    this.drop = 0;        // ignore the next N packets
    this.delay = 0;       // ms before answering
    const r = Buffer.alloc(44);
    // reg0: remoteLock, power (bit0) | active (bit4)
    r[0] = 0; r[1] = 0x01;
    // reg1: roomTemp*2, setpoint*2
    r[2] = 41; r[3] = 38;
    // reg2: (loop<<4)|auto, sensor   (loop 3 as read, auto 3 like the BEOK)
    r[4] = 0x33; r[5] = 1;
    // reg3..: osv, dif, svh, svl, adj hi, adj lo, fre, poweron, unknown, externalTemp*2
    r[6] = 42; r[7] = 1; r[8] = 35; r[9] = 5; r[10] = 0; r[11] = 0; r[12] = 0; r[13] = 0; r[14] = 0; r[15] = 39;
    // reg8-9: hour, min, sec, day
    r[16] = 12; r[17] = 0; r[18] = 0; r[19] = 4;
    // reg10..: 8 x (hour, minute), then 8 temps*2
    const times = [[6, 0], [8, 0], [11, 30], [12, 30], [17, 0], [22, 0], [8, 0], [23, 0]];
    times.forEach(([h, m], i) => { r[20 + 2 * i] = h; r[21 + 2 * i] = m; });
    for (let i = 0; i < 8; i++) r[36 + i] = 38;
    this.regs = r;
  }

  get state() {
    const r = this.regs;
    return {
      power: r[1] & 1, active: (r[1] >> 4) & 1, remoteLock: r[0] & 1, autoMode: r[4] & 15, loopMode: r[4] >> 4,
      sensor: r[5], setpoint: r[3] / 2, clock: [r[16], r[17], r[18], r[19]],
    };
  }

  start() {
    return new Promise((resolve) => {
      this.sock = dgram.createSocket('udp4');
      this.sock.on('message', (msg, rinfo) => this.#onPacket(msg, rinfo));
      this.sock.bind(0, '127.0.0.1', () => resolve(this.sock.address().port));
    });
  }

  stop() {
    this.sock?.close();
  }

  #reply(rinfo, command, payload, key) {
    const head = Buffer.alloc(0x38);
    head.writeUInt8(command, 0x26);
    const out = Buffer.concat([head, enc(key, pad16(payload))]);
    const send = () => this.sock.send(out, rinfo.port, rinfo.address);
    if (this.delay) setTimeout(send, this.delay); else send();
  }

  #onPacket(msg, rinfo) {
    if (this.drop > 0) { this.drop--; return; }
    const command = msg[0x26];
    if (command === 0x65) {
      this.auths++;
      const p = Buffer.alloc(0x20);
      p.writeUInt32LE(this.auths, 0);
      this.key.copy(p, 4);
      this.#reply(rinfo, 0xe9, p, DEFAULT_KEY);
      return;
    }
    const p = dec(this.key, msg.subarray(0x38));
    const len = p.readUInt16LE(0) - 2;
    const req = p.subarray(2, 2 + len);
    const func = req[1];
    const addr = req.readUInt16BE(2);
    let data;
    if (func === 0x03) {
      const n = req.readUInt16BE(4);
      data = Buffer.concat([Buffer.from([0x01, 0x03, n * 2]), this.regs.subarray(0, n * 2)]);
      this.requests.push({ func, addr });
    } else if (func === 0x06) {
      this.#write(addr, req.subarray(4, 6));
      this.requests.push({ func, addr, data: [...req.subarray(4, 6)] });
      data = req.subarray(0, 6);
    } else if (func === 0x10) {
      const n = req[6];
      this.#write(addr, req.subarray(7, 7 + n));
      this.requests.push({ func, addr, data: [...req.subarray(7, 7 + n)] });
      data = req.subarray(0, 6);
    }
    const body = Buffer.concat([Buffer.alloc(2), data, Buffer.alloc(2)]);
    body.writeUInt16LE(data.length + 2, 0);
    this.#reply(rinfo, 0xee, body, this.key);
  }

  #write(addr, bytes) {
    bytes.forEach((b, i) => {
      const at = addr * 2 + i;
      if (at === 2) return;                       // roomTemp is read-only
      if (at === 1) b = (b & 0x01) | (this.regs[1] & 0x50); // keep relay and override bits
      // Setpoint changed in Auto: temporary override (tempManual, bit 6) until it matches the schedule again.
      if (at === 3 && (this.regs[4] & 15)) {
        if (!(this.regs[1] & 0x40)) this.scheduled = this.regs[3];
        this.regs[1] = b === this.scheduled ? this.regs[1] & ~0x40 : this.regs[1] | 0x40;
      }
      // The real device keeps the manual setpoint apart from the schedule and resumes it.
      if (at === 4 && (this.regs[4] & 15) && !(b & 15) && this.manualSetpoint) this.regs[3] = this.manualSetpoint * 2;
      this.regs[at] = b;
    });
  }
}
