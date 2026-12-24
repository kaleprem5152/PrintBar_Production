// Runs the real firmware file on an emulated RP2040 (rp2040js) with simulated sensors on its pins, talks to it
// over the emulated USB port, and checks what the pins do.   npm ci && npm test
import { readFileSync } from "node:fs";
import { Simulator, USBCDC, GPIOPinState } from "rp2040js";

const file = process.argv[2] ?? new URL("../../raspberry-pi-agent/board/printbar-board.uf2", import.meta.url);
const NS = 1e9 / 125e6;
const { clock, rp2040: mcu } = new Simulator();
const uf2 = readFileSync(file);
for (let i = 0; i < uf2.length; i += 512) mcu.flash.set(uf2.subarray(i + 32, i + 288), uf2.readUInt32LE(i + 12) - 0x10000000);
// The bootrom and boot2 are skipped: start where they would hand over.
const word = (a) => new DataView(mcu.flash.buffer, mcu.flash.byteOffset).getUint32(a, true);
mcu.core.VTOR = 0x10000100;
mcu.core.SP = word(0x100);
mcu.core.PC = word(0x104) & ~1;

mcu.logger = { debug() {}, info() {}, warn() {}, error(n, m) { throw new Error(`${n}: ${m}`); } };

// The chip's boot ROM is not included here. Its table points at small stand-ins for the few helpers the firmware uses.
const ROM = {
  P3: (c) => { let v = c.registers[0], n = 0; for (; v; v &= v - 1) n++; return n; },
  L3: (c) => Math.clz32(c.registers[0]),
  T3: (c) => { const v = c.registers[0]; return v ? 31 - Math.clz32(v & -v) : 32; },
  MS: (c) => { const [d, v, n] = c.registers; for (let i = 0; i < n; i++) mcu.writeUint8(d + i, v); return d; },
  MC: (c) => { const [d, f, n] = c.registers; for (let i = 0; i < n; i++) mcu.writeUint8(d + i, mcu.readUint8(f + i)); return d; },
};
ROM.S4 = ROM.MS; ROM.C4 = ROM.MC;
const names = Object.keys(ROM);
mcu.bootrom[5] = 0x0100 | (0x0100 << 16); // the two table pointers
mcu.bootrom[6] = 0x0201;                  // the lookup function
function step() {
  const { core } = mcu, pc = core.PC;
  if (pc >= 0x10000000) return core.executeInstruction();
  if (pc === 0x200) {
    const code = String.fromCharCode(core.registers[1] & 255, (core.registers[1] >> 8) & 255);
    const i = names.indexOf(code);
    if (i < 0) throw new Error(`ROM function ${JSON.stringify(code)} is not simulated`);
    core.registers[0] = 0x301 + i * 4;
  } else {
    const fn = ROM[names[(pc - 0x300) / 4]];
    if (!fn) throw new Error(`jump into ROM at ${pc.toString(16)}`);
    core.registers[0] = fn(core);
  }
  core.PC = core.LR & ~1;
  return 20;
}

const after = (us, fn) => { const a = clock.createAlarm(fn); a.schedule(us * 1000); return a; };
const us = () => clock.nanos / 1000;
const driven = (pin) => mcu.gpio[pin].value === GPIOPinState.Low;

// ---- DS18B20 on GP29: answers a reset, understands CC 44 and CC BE, sends its scratchpad.
const ds = { raw: 0x1f4, present: true, rx: [], bits: 0, byte: 0, tx: null, fell: 0, hold: false };
const crc8 = (d) => d.reduce((c, b) => { c ^= b; for (let i = 0; i < 8; i++) c = c & 1 ? (c >> 1) ^ 0x8c : c >> 1; return c; }, 0);
const dsLevel = () => mcu.gpio[29].setInputValue(!driven(29) && !ds.hold);
mcu.gpio[29].addListener(() => {
  if (!ds.present) return dsLevel();
  if (driven(29)) {
    ds.fell = us();
    if (ds.tx) {
      const bit = ds.tx.length ? (ds.tx[0] >> ds.bits) & 1 : 1;
      if (++ds.bits === 8) { ds.bits = 0; ds.tx.shift(); }
      if (!bit) { ds.hold = true; after(30, () => { ds.hold = false; dsLevel(); }); }
    }
  } else {
    const low = us() - ds.fell;
    if (low > 400) {
      Object.assign(ds, { rx: [], bits: 0, byte: 0, tx: null });
      after(30, () => { ds.hold = true; dsLevel(); });
      after(150, () => { ds.hold = false; dsLevel(); });
    } else if (!ds.tx) {
      if (low < 15) ds.byte |= 1 << ds.bits;
      if (++ds.bits === 8) {
        ds.rx.push(ds.byte); ds.bits = 0; ds.byte = 0;
        if (ds.rx[1] === 0xbe) { const p = [ds.raw & 255, (ds.raw >> 8) & 255, 0x4b, 0x46, 0x7f, 0xff, 0x0c, 0x10]; ds.tx = [...p, crc8(p)]; }
      }
    }
  }
  dsLevel();
});

// ---- DHT11 on GP28: after an 18+ ms LOW it sends 40 bits.
const dht = { data: [55, 0, 26, 8], present: true, fell: 0, out: true };
const dhtLevel = () => mcu.gpio[28].setInputValue(!driven(28) && dht.out);
mcu.gpio[28].addListener(() => {
  if (driven(28)) dht.fell = us();
  else if (dht.present && us() - dht.fell > 18000) {
    let t = 30;
    const at = (d, v) => { after(t, () => { dht.out = v; dhtLevel(); }); t += d; };
    at(80, false); at(80, true);
    for (const b of [...dht.data, dht.data.reduce((a, c) => a + c) & 255])
      for (let i = 7; i >= 0; i--) { at(50, false); at((b >> i) & 1 ? 70 : 26, true); }
    at(50, false); at(0, true);
  }
  dhtLevel();
});

// ---- outputs: measured pulse widths
const pulse = (pin) => {
  const p = { up: 0, last: 0, width: null, period: null };
  mcu.gpio[pin].addListener((s) => {
    if (s === GPIOPinState.High) { p.period = us() - p.up; p.up = us(); } else if (s === GPIOPinState.Low) { p.width = us() - p.up; p.last = us(); }
  });
  return p;
};
const servo = pulse(15), roller = pulse(8);
const fansOff = () => mcu.gpio[3].value === GPIOPinState.High;
const paper = (v) => mcu.gpio[6].setInputValue(!v);
paper(false); mcu.gpio[14].setInputValue(false); mcu.gpio[28].setInputValue(true); mcu.gpio[29].setInputValue(true);

// ---- USB
const cdc = new USBCDC(mcu.usbCtrl);
let connected = false, text = "";
cdc.onDeviceConnected = () => { connected = true; };
// The firmware offers its receive buffer before the emulated host knows the endpoint number: remember the offer.
const onRead = mcu.usbCtrl.onEndpointRead;
mcu.usbCtrl.onEndpointRead = (ep, size) => { if (ep && cdc.outEndpoint < 0) cdc.pendingReadSize = size; else onRead(ep, size); };
cdc.onSerialData = (b) => { text += Buffer.from(b).toString("latin1"); };

function until(done, maxMs, what) {
  const end = clock.nanos + maxMs * 1e6;
  while (!done()) {
    for (let i = 0; i < 200; i++) clock.tick(step() * NS);
    if (clock.nanos > end) { if (what) throw new Error(`no ${what} within ${maxMs} ms`); return; }
  }
}
const run = (ms) => until(() => false, ms);
function ask(line) {
  text = "";
  for (const c of Buffer.from(line + "\n")) cdc.sendSerialByte(c);
  until(() => text.includes("\n"), 300, `answer to "${line}"`);
  return JSON.parse(text);
}
let failed = 0;
const check = (name, ok, got) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ": " + JSON.stringify(got)}`); failed += !ok; };
const near = (a, b, by) => a !== null && Math.abs(a - b) <= by;

until(() => connected, 3000, "USB connection");
run(50);
let s = ask("status");
check("starts safe: fans on, roller off, no servo signal", !fansOff() && !roller.up && !servo.up && s.cfg === 0 && s.fan === 1, s);
run(3500);
s = ask("status");
check("DS18B20 reads 31.25 C", s.printer_c === 31.25 && s.printer_c_err === null, s);
check("DHT11 reads 26.8 C, 55 %", s.air_c === 26.8 && s.air_rh === 55, s);
check("a bad line is refused", ask("run job=7").err === "bad_flag");

s = ask("cfg flap=1 roller=1 switch=1 open=1000 shut=1500 open_rate=1000 shut_rate=1000 runon=500 clear=500");
run(100);
check("closed flap: servo pulse 1500 us at 50 Hz", near(servo.width, 1500, 3) && near(servo.period, 20000, 20), servo);
ask("run job=0 fan=0"); run(20);
check("fans can be switched off", fansOff());
ask("run job=1 roller=1 fan=0"); run(200);
check("a print starts the fans whatever the Pi says", !fansOff());
check("roller waits for the flap", !roller.up);
run(450); mcu.gpio[14].setInputValue(true); run(600);
s = ask("run job=1 roller=1 fan=1");
check("flap open: servo pulse 1000 us", near(servo.width, 1000, 3) && s.flap === "open" && s.ready === 1, s);
check("roller runs", s.roller === 100 && mcu.gpio[8].value === GPIOPinState.High, s);
check("tests are refused while printing", ask("test roller=0").err === "busy_or_bad_test");
check("update mode is refused while printing", ask("boot").err === "printing");
paper(true); run(200);
s = ask("run job=0 fan=1"); check("sees paper, roller still pushes", s.paper === 1 && s.roller === 100, s);
run(800);
s = ask("status"); check("roller stops, flap waits", s.flap === "waiting" && s.roller === 0 && mcu.gpio[8].value === GPIOPinState.Low, s);
paper(false); run(1700);
s = ask("status"); check("paper taken: flap closes", s.flap === "closed" && near(servo.width, 1500, 3), s);

ds.raw = -0x58 & 0xffff; dht.data = [40, 0, 31, 2]; run(3500);
s = ask("status"); check("new values, also below zero", s.printer_c === -5.5 && s.air_c === 31.2, s);
console.log(failed ? `${failed} FAILED` : "all passed", `(${(clock.nanos / 1e9).toFixed(1)} s of board time)`);
process.exit(failed ? 1 : 0);
