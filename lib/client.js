// Reliable wrapper around node-broadlink's Hysen (BEOK, devtype 0x4ead) device.
//
// node-broadlink 2.4.1 has no timeout, no retry and no serialisation: sendPacket waits forever and
// listens with socket.once('message'), so a reply that arrives late can resolve the NEXT request.
// This wrapper:
//   - runs one request at a time (a queue),
//   - puts a timeout on every request,
//   - on any failure throws the device object away (closing its socket, so a late reply can never
//     reach a later request) and retries once with a fresh device and a fresh auth.
// Every write in this plugin sets absolute values, so one retry is safe.
import broadlink from 'node-broadlink';

const DEVTYPE = 0x4ead;

export function parseMac(mac) {
  const parts = String(mac).trim().split(/[:-]/);
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-f]{2}$/i.test(p))) {
    throw new Error(`invalid MAC address "${mac}" (expected aa:bb:cc:dd:ee:ff)`);
  }
  return parts.map((p) => parseInt(p, 16));
}

export class BeokClient {
  /**
   * @param {object} opts
   * @param {string} opts.host   IPv4 address of the thermostat
   * @param {string} opts.mac    MAC address, aa:bb:cc:dd:ee:ff
   * @param {number} [opts.port=80]
   * @param {number} [opts.timeout=5000] ms per request
   * @param {number} [opts.retries=1]  extra attempts after a failure
   * @param {number} [opts.settle=1000] ms to wait after a write before the next request
   *   (the test script that proved the device used 1 s)
   * @param {Function} [opts.debug]
   */
  constructor({ host, mac, port = 80, timeout = 5000, retries = 1, settle = 1000, debug = () => {} }) {
    this.host = { address: host, port, family: 'IPv4', size: 0 };
    this.mac = parseMac(mac);
    this.timeout = timeout;
    this.retries = retries;
    this.settle = settle;
    this.debug = debug;
    this.dev = null;
    this.queue = Promise.resolve();
  }

  /** Queue fn(device) behind every earlier request. */
  run(what, fn) {
    const result = this.queue.then(() => this.#attempt(what, fn));
    this.queue = result.catch(() => {});
    return result;
  }

  /** Like run(), then keep the queue blocked for `settle` ms so the device can apply the write. */
  write(what, fn) {
    const result = this.queue.then(async () => {
      await this.#attempt(what, fn);
      await new Promise((r) => setTimeout(r, this.settle));
    });
    this.queue = result.catch(() => {});
    return result;
  }

  async #attempt(what, fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!this.dev) await this.#connect();
        return await this.#withTimeout(fn(this.dev), what);
      } catch (err) {
        this.#drop();
        if (attempt >= this.retries) throw err;
        this.debug(`${what} failed (${err.message}), reconnecting and retrying`);
      }
    }
  }

  async #connect() {
    const dev = broadlink.genDevice(DEVTYPE, this.host, this.mac);
    // An unhandled 'error' on the socket would crash the whole Homebridge process.
    dev.socket.on('error', (err) => this.debug(`socket error: ${err.message}`));
    this.dev = dev;
    await this.#withTimeout(dev.auth(), 'auth');
  }

  #drop() {
    if (!this.dev) return;
    try {
      this.dev.socket.removeAllListeners('message');
      this.dev.socket.close();
    } catch {
      // already closed
    }
    this.dev = null;
  }

  #withTimeout(promise, what) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${this.timeout} ms: ${what}`)), this.timeout);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  close() {
    this.#drop();
  }

  // ---------------------------------------------------------------- device API

  /** Full status. roomTempAdj is dropped: the library parses garbage (32766) for it. */
  async status() {
    const s = await this.run('getFullStatus', (d) => d.getFullStatus());
    delete s.roomTempAdj;
    return s;
  }

  setPower(power, remoteLock) {
    return this.write('setPower', (d) => d.setPower(power ? 1 : 0, remoteLock ? 1 : 0));
  }

  /**
   * @param {number} autoMode 0 = manual, otherwise the device's auto value
   * @param {number} loopMode the loopMode as READ from status (the library writes loop+1, so we subtract)
   * @param {number} sensor
   */
  async setMode(autoMode, loopMode, sensor) {
    if (!(loopMode >= 1)) throw new Error(`refusing setMode: loopMode ${loopMode} read from device is invalid`);
    return this.write('setMode', (d) => d.setMode(autoMode, loopMode - 1, sensor));
  }

  /** Change the week loop (1-3), keeping Auto/manual and the sensor. */
  async setLoop(loop, status) {
    if (![1, 2, 3].includes(loop)) throw new Error(`invalid week loop ${loop}`);
    return this.setMode(status.autoMode ? loop : 0, loop, status.sensor);
  }

  setTemp(temp) {
    return this.write('setTemp', (d) => d.setTemp(Math.round(temp * 2) / 2));
  }

  /** day: 1 = Monday ... 7 = Sunday */
  setTime(hour, minute, second, day) {
    return this.write('setTime', (d) => d.setTime(hour, minute, second, day));
  }

  setSchedule(weekDay, weekEnd) {
    return this.write('setSchedule', (d) => d.setSchedule(weekDay, weekEnd));
  }
}
