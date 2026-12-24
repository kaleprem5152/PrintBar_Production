//! The USB text protocol. One line in, one line out.
//!
//!   status
//!   cfg flap=1 roller=1 switch=0 open=1500 shut=2400 [open_rate shut_rate roller_pct runon clear unseen left]
//!   run job=1 roller=1 fan=1          repeated about once a second by the Pi
//!   test [servo=1500] [roller=1] [fan=0]     lasts 10 s unless repeated; `test end` stops it
//!   boot                              restart into the USB update mode
//!
//! The answer is one line of JSON: the full state, or {"err":"..."}. A line with any unknown or bad field is
//! refused as a whole.

use crate::logic::{Config, Machine, Run, Test};
use crate::sensors::Held;
use core::fmt::{self, Write};

pub const FW_VERSION: &str = "1.0.0";
pub const MAX_LINE: usize = 200;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Command {
    Status,
    Cfg(Config),
    Run(Run),
    Test(Test),
    TestEnd,
    Boot,
}

fn flag(v: &str) -> Result<bool, &'static str> {
    match v {
        "0" => Ok(false),
        "1" => Ok(true),
        _ => Err("bad_flag"),
    }
}

pub fn parse(line: &str) -> Result<Command, &'static str> {
    let mut words = line.split_ascii_whitespace();
    let verb = words.next().ok_or("empty")?;
    let mut cfg = Config::default();
    let mut run = Run { fan_on: true, ..Run::default() };
    let mut test = Test::default();
    let mut seen = 0u32;
    for w in words {
        if verb == "test" && w == "end" {
            return Ok(Command::TestEnd);
        }
        let (k, v) = w.split_once('=').ok_or("bad_field")?;
        let num = || v.parse::<u32>().map_err(|_| "bad_number");
        seen += 1;
        match (verb, k) {
            ("cfg", "flap") => cfg.flap = flag(v)?,
            ("cfg", "roller") => cfg.roller = flag(v)?,
            ("cfg", "switch") => cfg.switch = flag(v)?,
            ("cfg", "open") => cfg.open_us = num()?,
            ("cfg", "shut") => cfg.shut_us = num()?,
            ("cfg", "open_rate") => cfg.open_rate = num()?,
            ("cfg", "shut_rate") => cfg.shut_rate = num()?,
            ("cfg", "roller_pct") => cfg.roller_pct = num()?,
            ("cfg", "runon") => cfg.runon_ms = num()?,
            ("cfg", "clear") => cfg.clear_ms = num()?,
            ("cfg", "unseen") => cfg.unseen_ms = num()?,
            ("cfg", "left") => cfg.left_ms = num()?,
            ("run", "job") => run.job = flag(v)?,
            ("run", "roller") => run.roller = flag(v)?,
            ("run", "fan") => run.fan_on = flag(v)?,
            ("test", "servo") => test.servo_us = Some(num()?),
            ("test", "roller") => test.roller = Some(flag(v)?),
            ("test", "fan") => test.fan_on = Some(flag(v)?),
            _ => return Err("unknown_field"),
        }
    }
    match verb {
        "status" if seen == 0 => Ok(Command::Status),
        "boot" if seen == 0 => Ok(Command::Boot),
        "cfg" if seen > 0 => Ok(Command::Cfg(cfg)),
        "run" if seen > 0 => Ok(Command::Run(run)),
        "test" if seen > 0 => Ok(Command::Test(test)),
        _ => Err("unknown_command"),
    }
}

/// Everything the status line shows besides the machine itself.
pub struct Report<'a> {
    pub reset: &'a str,
    pub printer: &'a Held,
    pub air: &'a Held,
    pub humidity: Option<u8>,
    pub switch_open: bool,
    pub paper_raw: bool,
    pub roller_pct: u32,
    pub fan_on: bool,
}

fn temp(w: &mut impl Write, key: &str, h: &Held, now: u64) -> fmt::Result {
    match h.get(now) {
        Some(c) => {
            let a = c.unsigned_abs();
            write!(w, ",\"{key}\":{}{}.{:02}", if c < 0 { "-" } else { "" }, a / 100, a % 100)?;
        }
        None => write!(w, ",\"{key}\":null")?,
    }
    match h.error(now) {
        Some(e) => write!(w, ",\"{key}_err\":\"{}\"", e.code()),
        None => write!(w, ",\"{key}_err\":null"),
    }
}

pub fn status(w: &mut impl Write, m: &Machine, r: &Report, now: u64) -> fmt::Result {
    write!(w, "{{\"board\":\"printbar-control\",\"fw\":\"{FW_VERSION}\",\"up\":{now},\"reset\":\"{}\",\"cfg\":{}",
        r.reset, m.configured as u8)?;
    temp(w, "printer_c", r.printer, now)?;
    temp(w, "air_c", r.air, now)?;
    match r.humidity.filter(|_| r.air.get(now).is_some()) {
        Some(h) => write!(w, ",\"air_rh\":{h}")?,
        None => write!(w, ",\"air_rh\":null")?,
    }
    write!(w, ",\"paper\":{},\"paper_raw\":{},\"switch\":{},\"flap\":\"{}\",\"ready\":{}", m.paper as u8,
        r.paper_raw as u8, r.switch_open as u8, m.state.name(), m.ready() as u8)?;
    match m.servo_us() {
        Some(u) => write!(w, ",\"servo\":{u}")?,
        None => write!(w, ",\"servo\":null")?,
    }
    write!(w, ",\"roller\":{},\"fan\":{},\"job\":{},\"lease\":{},\"test\":{},\"faults\":[", r.roller_pct,
        r.fan_on as u8, m.job(now) as u8, m.leased(now) as u8, m.testing(now) as u8)?;
    let f = &m.faults;
    let mut sep = "";
    for (on, name) in [
        (f.flap_not_open, "flap_not_open"),
        (f.flap_blocked, "flap_blocked"),
        (f.no_paper_seen, "no_paper_seen"),
        (f.paper_left, "paper_left"),
        (f.paper_sensor_stuck, "paper_sensor_stuck"),
    ] {
        if on {
            write!(w, "{sep}\"{name}\"")?;
            sep = ",";
        }
    }
    w.write_str("]}\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    extern crate std;
    use std::string::String;

    #[test]
    fn parses_the_messages_the_pi_sends() {
        assert_eq!(parse("status\r"), Ok(Command::Status));
        assert_eq!(parse("run job=1 roller=1 fan=0"),
            Ok(Command::Run(Run { job: true, roller: true, fan_on: false })));
        // Leaving the fan out must never mean "off".
        assert_eq!(parse("run job=0"), Ok(Command::Run(Run { job: false, roller: false, fan_on: true })));
        let Ok(Command::Cfg(c)) = parse("cfg flap=1 open=1000 shut=2000 runon=9000") else { panic!() };
        assert!(c.flap && c.valid() && c.runon_ms == 9000 && c.clear_ms == 5000);
        assert_eq!(parse("test end"), Ok(Command::TestEnd));
    }

    #[test]
    fn refuses_bad_lines_whole() {
        for l in ["", "run", "run job", "run job=2", "run job=1 x=1", "cfg open=-5", "cfg open=99999999999",
                  "boot now=1", "test", "reboot", "status x=1"] {
            assert!(parse(l).is_err(), "{l}");
        }
    }

    #[test]
    fn longest_status_fits_and_is_closed() {
        let mut m = Machine::default();
        m.faults = crate::logic::Faults {
            flap_not_open: true, flap_blocked: true, no_paper_seen: true, paper_left: true, paper_sensor_stuck: true,
        };
        let (a, b) = (Held::default(), Held::default());
        let r = Report { reset: "watchdog", printer: &a, air: &b, humidity: None, switch_open: true, paper_raw: true,
            roller_pct: 100, fan_on: true };
        let mut s = String::new();
        status(&mut s, &m, &r, u64::MAX).unwrap();
        assert!(s.len() < 640, "{}", s.len());
        assert!(s.starts_with('{') && s.ends_with("\"paper_sensor_stuck\"]}\r\n"));
    }
}
