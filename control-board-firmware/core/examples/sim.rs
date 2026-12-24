//! The board's real logic and protocol on a normal computer, for testing the Pi agent against it.
//! Protocol lines come in on stdin, answers go to stdout. Extra lines: `!paper 1`, `!switch 0`, `!air none`, `!reset`.
//! The first argument is how many times faster than real time it runs.
use board_core::{logic::*, proto::*, sensors::*};
use std::{io::BufRead, sync::mpsc, thread, time::{Duration, Instant}};

fn main() {
    let speed: u64 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(1);
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || std::io::stdin().lock().lines().map_while(Result::ok).for_each(|l| tx.send(l).unwrap()));
    let start = Instant::now();
    let (mut m, mut printer, mut air) = (Machine::default(), Held::default(), Held::default());
    let (mut paper, mut switch, mut air_c) = (false, false, Some(2700));
    let mut now = 0;
    loop {
        let target = start.elapsed().as_millis() as u64 * speed;
        let mut o = Outputs { servo_us: None, roller_pct: 0, fan_on: true };
        while now < target {
            now = (now + 5).min(target);
            printer.update(Ok(3100), now);
            if let Some(c) = air_c { air.update(Ok(c), now) }
            o = m.step(Inputs { paper, switch_open: switch, hottest_c100: printer.get(now) }, now);
        }
        match rx.recv_timeout(Duration::from_millis(1)) {
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => return,
            Ok(l) if l.starts_with('!') => {
                let (k, v) = l[1..].split_once(' ').unwrap_or((&l[1..], ""));
                match k {
                    "paper" => paper = v == "1",
                    "switch" => switch = v == "1",
                    "air" => air_c = v.parse().ok(),
                    _ => (m, printer, air) = (Machine::default(), Held::default(), Held::default()),
                }
            }
            Ok(l) => {
                let r = parse(&l).and_then(|c| match c {
                    Command::Status => Ok(()),
                    Command::Run(r) => { m.run(r, now); Ok(()) }
                    Command::Cfg(c) => m.configure(c, now).then_some(()).ok_or("bad_config"),
                    Command::Test(t) => m.test(t, now).then_some(()).ok_or("busy_or_bad_test"),
                    Command::TestEnd => { m.end_test(now); Ok(()) }
                    Command::Boot => Err("simulated"),
                });
                match r {
                    Err(e) => print!("{{\"err\":\"{e}\"}}\r\n"),
                    Ok(()) => {
                        let mut s = String::new();
                        let rep = Report { reset: "power", printer: &printer, air: &air, humidity: Some(50),
                            switch_open: switch, paper_raw: paper, roller_pct: o.roller_pct, fan_on: o.fan_on };
                        status(&mut s, &m, &rep, now).unwrap();
                        print!("{s}");
                    }
                }
                std::io::Write::flush(&mut std::io::stdout()).unwrap();
            }
        }
    }
}
