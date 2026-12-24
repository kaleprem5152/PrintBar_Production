//! PrintBar control board firmware, for the RP2040-Zero (or the pin-compatible glyph-mini-rp2040).
//!
//! | Pin  | Job                                             | At reset                       |
//! |------|-------------------------------------------------|--------------------------------|
//! | GP3  | Fan relay through Q1. HIGH = fans off           | LOW (R4), so the fans run      |
//! | GP6  | E18-D80NK paper sensor. LOW = paper             | input, no pulls                |
//! | GP8  | Roller motor through Q2, PWM                    | LOW (R11), so it stands still  |
//! | GP14 | Flap-open switch. HIGH = open                   | input, no pulls                |
//! | GP15 | Flap servo, 50 Hz                               | no signal until set up         |
//! | GP28 | DHT11, kiosk air                                | input, 4.7k pull-up on board   |
//! | GP29 | DS18B20, touching the printer                   | input, 4.7k pull-up on board   |
//!
//! One loop, no interrupts. All decisions are in `core/`, which is tested on a normal computer.
#![no_std]
#![no_main]

mod wires;

use board_core::logic::{Inputs, Machine};
use board_core::proto::{self, Command, Report, MAX_LINE};
use board_core::sensors::{self, Held, SensorError};
use core::fmt::Write;
use embedded_hal::digital::{InputPin, OutputPin};
use embedded_hal::pwm::SetDutyCycle;
use hal::clocks::init_clocks_and_plls;
use hal::fugit::ExtU32;
use hal::gpio::{FunctionSioInput, PullNone};
use hal::pac;
use rp2040_hal as hal;
use usb_device::{class_prelude::*, prelude::*};
use usbd_serial::{SerialPort, USB_CLASS_CDC};

#[link_section = ".boot2"]
#[no_mangle]
#[used]
pub static BOOT2_FIRMWARE: [u8; 256] = rp2040_boot2::BOOT_LOADER_W25Q080;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    // A reset puts every pin in its safe state.
    cortex_m::peripheral::SCB::sys_reset()
}

const XTAL_HZ: u32 = 12_000_000;
const SENSOR_EVERY_MS: u64 = 2_500;
const DS_CONVERT_MS: u64 = 800;
const DHT_START_MS: u64 = 20;

/// The DS18B20 is read in small steps so that USB is served in between.
enum Ds {
    Idle(u64),
    Converting(u64),
    Reading([u8; 9], usize),
}

enum Dht {
    Idle(u64),
    Starting(u64),
}

#[hal::entry]
fn main() -> ! {
    let mut p = pac::Peripherals::take().unwrap();
    let mut watchdog = hal::Watchdog::new(p.WATCHDOG);
    // REASON is cleared by a power-on or reset-button start.
    let reset = if unsafe { (*pac::WATCHDOG::ptr()).reason().read().timer().bit_is_set() } { "watchdog" } else { "power" };
    let clocks = init_clocks_and_plls(
        XTAL_HZ, p.XOSC, p.CLOCKS, p.PLL_SYS, p.PLL_USB, &mut p.RESETS, &mut watchdog,
    )
    .ok()
    .unwrap();
    let timer = hal::Timer::new(p.TIMER, &mut p.RESETS, &clocks);
    let now_ms = || timer.get_counter().ticks() / 1000;

    let sio = hal::Sio::new(p.SIO);
    let pins = hal::gpio::Pins::new(p.IO_BANK0, p.PADS_BANK0, sio.gpio_bank0, &mut p.RESETS);
    let mut fans_off = pins.gpio3.into_push_pull_output_in_state(hal::gpio::PinState::Low);
    let mut paper = pins.gpio6.into_pull_type::<PullNone>().into_function::<FunctionSioInput>();
    let mut flap_switch = pins.gpio14.into_pull_type::<PullNone>().into_function::<FunctionSioInput>();
    let _dht_pin = pins.gpio28.into_pull_type::<PullNone>().into_function::<FunctionSioInput>();
    let _ds_pin = pins.gpio29.into_pull_type::<PullNone>().into_function::<FunctionSioInput>();
    let dht_wire = wires::Wire::new(28);
    let ds_wire = wires::Wire::new(29);

    let slices = hal::pwm::Slices::new(p.PWM, &mut p.RESETS);
    // Roller: 125 MHz / 25 / 5000 = 1 kHz.
    let mut roller = slices.pwm4;
    roller.set_div_int(25);
    roller.set_top(4999);
    roller.channel_a.set_duty_cycle(0).ok();
    roller.enable();
    roller.channel_a.output_to(pins.gpio8);
    // Servo: 125 MHz / 125 = 1 us per count, 20000 counts = 50 Hz. Zero duty is no signal.
    let mut servo = slices.pwm7;
    servo.set_div_int(125);
    servo.set_top(19_999);
    servo.channel_b.set_duty_cycle(0).ok();
    servo.enable();
    servo.channel_b.output_to(pins.gpio15);

    let usb_bus = UsbBusAllocator::new(hal::usb::UsbBus::new(
        p.USBCTRL_REGS, p.USBCTRL_DPRAM, clocks.usb_clock, true, &mut p.RESETS,
    ));
    let mut serial = SerialPort::new(&usb_bus);
    let mut usb = UsbDeviceBuilder::new(&usb_bus, UsbVidPid(0x2E8A, 0x000A))
        .strings(&[StringDescriptors::default()
            .manufacturer("PrintBar")
            .product("Control_Board")
            .serial_number("PB1")])
        .unwrap()
        .device_class(USB_CLASS_CDC)
        .max_packet_size_0(64)
        .unwrap()
        .max_power(500)
        .unwrap()
        .build();

    let mut machine = Machine::default();
    let mut printer = Held::default();
    let mut air = Held::default();
    let mut humidity = None;
    let mut ds = Ds::Idle(300);
    let mut dht = Dht::Idle(1500);
    let mut line: heapless::Vec<u8, MAX_LINE> = heapless::Vec::new();
    let mut overlong = false;
    let mut out: heapless::String<700> = heapless::String::new();
    let mut sent = 0;

    watchdog.start(1_000_000u32.micros());

    loop {
        watchdog.feed();
        let now = now_ms();

        // ---- temperatures: at most one short bus action per turn
        match &mut ds {
            Ds::Idle(at) if now >= *at => {
                if ds_wire.reset() {
                    ds_wire.write(0xCC); // every device
                    ds_wire.write(0x44); // measure
                    ds = Ds::Converting(now + DS_CONVERT_MS);
                } else {
                    printer.update(Err(SensorError::Missing), now);
                    ds = Ds::Idle(now + SENSOR_EVERY_MS);
                }
            }
            Ds::Converting(at) if now >= *at => {
                if ds_wire.reset() {
                    ds_wire.write(0xCC);
                    ds_wire.write(0xBE); // read the result
                    ds = Ds::Reading([0; 9], 0);
                } else {
                    printer.update(Err(SensorError::Missing), now);
                    ds = Ds::Idle(now + SENSOR_EVERY_MS);
                }
            }
            Ds::Reading(pad, n) => {
                pad[*n] = ds_wire.read();
                *n += 1;
                if *n == pad.len() {
                    printer.update(sensors::ds18b20(pad, printer.get(now)), now);
                    ds = Ds::Idle(now + SENSOR_EVERY_MS - DS_CONVERT_MS);
                }
            }
            _ => {}
        }
        match dht {
            Dht::Idle(at) if now >= at => {
                dht_wire.low();
                dht = Dht::Starting(now + DHT_START_MS);
            }
            Dht::Starting(at) if now >= at => {
                match dht_wire.dht_read().ok_or(SensorError::Missing).and_then(|b| sensors::dht11(&b)) {
                    Ok((c, rh)) => {
                        humidity = Some(rh);
                        air.update(Ok(c), now);
                    }
                    Err(e) => air.update(Err(e), now),
                }
                dht = Dht::Idle(now + SENSOR_EVERY_MS);
            }
            _ => {}
        }

        // ---- decide and drive
        let paper_raw = paper.is_low().unwrap_or(true);
        let switch_open = flap_switch.is_high().unwrap_or(false);
        let hottest = printer.get(now).max(air.get(now));
        let o = machine.step(Inputs { paper: paper_raw, switch_open, hottest_c100: hottest }, now);
        fans_off.set_state((!o.fan_on).into()).ok();
        roller.channel_a.set_duty_cycle((o.roller_pct * 50) as u16).ok();
        servo.channel_b.set_duty_cycle(o.servo_us.unwrap_or(0) as u16).ok();

        // ---- USB
        usb.poll(&mut [&mut serial]);
        let mut buf = [0u8; 64];
        if let Ok(n) = serial.read(&mut buf) {
            for &b in &buf[..n] {
                if b != b'\n' {
                    overlong |= line.push(b).is_err();
                    continue;
                }
                // A new question replaces an answer that nobody has read.
                out.clear();
                sent = 0;
                let cmd = if overlong {
                    Err("too_long")
                } else {
                    core::str::from_utf8(&line).map_err(|_| "not_text").and_then(proto::parse)
                };
                line.clear();
                overlong = false;
                let result = cmd.and_then(|c| match c {
                    Command::Status => Ok(()),
                    Command::Run(r) => {
                        machine.run(r, now);
                        Ok(())
                    }
                    Command::Cfg(c) => machine.configure(c, now).then_some(()).ok_or("bad_config"),
                    Command::Test(t) => machine.test(t, now).then_some(()).ok_or("busy_or_bad_test"),
                    Command::TestEnd => {
                        machine.end_test(now);
                        Ok(())
                    }
                    Command::Boot if machine.job(now) => Err("printing"),
                    Command::Boot => hal::rom_data::reset_to_usb_boot(0, 0),
                });
                let written = match result {
                    Ok(()) => {
                        let r = Report {
                            reset, printer: &printer, air: &air, humidity, switch_open, paper_raw,
                            roller_pct: o.roller_pct, fan_on: o.fan_on,
                        };
                        proto::status(&mut out, &machine, &r, now)
                    }
                    Err(e) => write!(out, "{{\"err\":\"{e}\"}}\r\n"),
                };
                if written.is_err() {
                    out.clear();
                }
            }
        }
        if sent < out.len() {
            if let Ok(n) = serial.write(&out.as_bytes()[sent..]) {
                sent += n;
            }
            let _ = serial.flush();
        }
    }
}
