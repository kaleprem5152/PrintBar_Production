//! Whole print cycles, stepped in 5 ms like the real board.
use board_core::logic::*;

const OPEN: u32 = 1000;
const SHUT: u32 = 2000;

struct Kiosk {
    m: Machine,
    now: u64,
    paper: bool,
    switch: Option<bool>, // None: follows the servo, like a working switch
    pi: Option<Run>,
    out: Outputs,
    hot: Option<i32>,
}

impl Kiosk {
    fn new(cfg: Config) -> Self {
        let mut k = Kiosk {
            m: Machine::default(), now: 1000, paper: false, switch: None,
            pi: Some(Run { job: false, roller: false, fan_on: false }),
            out: Outputs { servo_us: None, roller_pct: 0, fan_on: true }, hot: None,
        };
        assert!(k.m.configure(cfg, k.now));
        k.secs(2.0);
        k
    }
    fn secs(&mut self, s: f64) {
        for _ in 0..(s * 200.0) as u64 {
            self.now += 5;
            if let (Some(r), 0) = (self.pi, self.now % 1000) {
                self.m.run(r, self.now);
            }
            let sw = self.switch.unwrap_or(self.out.servo_us == Some(OPEN));
            self.out = self.m.step(Inputs { paper: self.paper, switch_open: sw, hottest_c100: self.hot }, self.now);
            // Never, in any test: the roller pushing paper against a flap that is not open.
            if self.m.cfg.flap && !self.m.testing(self.now) {
                assert!(self.out.roller_pct == 0 || self.out.servo_us == Some(OPEN), "roller on, flap {:?}", self.m.state);
            }
        }
    }
    fn job(&mut self, on: bool) {
        self.pi = Some(Run { job: on, roller: on, fan_on: on });
        self.m.run(self.pi.unwrap(), self.now);
        self.secs(1.0);
    }
}

fn cfg() -> Config {
    Config { flap: true, roller: true, switch: true, open_us: OPEN, shut_us: SHUT, ..Config::default() }
}

#[test]
fn normal_print() {
    let mut k = Kiosk::new(cfg());
    assert_eq!((k.m.state, k.out.servo_us, k.out.fan_on), (Flap::Closed, Some(SHUT), false));
    k.job(true);
    assert_eq!((k.m.state, k.out.roller_pct, k.m.ready()), (Flap::Opening, 0, false));
    k.secs(1.2);
    assert_eq!((k.m.state, k.out.roller_pct, k.out.fan_on, k.m.ready()), (Flap::Open, 100, true, true));
    k.secs(10.0);
    k.paper = true;
    k.secs(5.0);
    k.job(false);
    assert_eq!((k.m.state, k.out.roller_pct), (Flap::RunOn, 100));
    k.secs(8.0);
    assert_eq!((k.m.state, k.out.roller_pct), (Flap::Wait, 0));
    k.secs(30.0);
    assert_eq!(k.m.state, Flap::Wait);
    k.paper = false;
    k.secs(4.5);
    assert_eq!(k.m.state, Flap::Wait);
    k.secs(1.5);
    assert_eq!(k.m.state, Flap::Closing);
    k.secs(4.0);
    assert_eq!((k.m.state, k.out.servo_us), (Flap::Closed, Some(SHUT)));
    assert_eq!(k.m.faults, Faults::default());
}

#[test]
fn hand_while_closing_opens_again() {
    let mut k = Kiosk::new(cfg());
    k.job(true);
    k.paper = true;
    k.secs(5.0);
    k.job(false);
    k.secs(8.0);
    k.paper = false;
    k.secs(6.5);
    assert_eq!(k.m.state, Flap::Closing);
    k.paper = true;
    k.secs(0.1);
    assert_eq!(k.m.state, Flap::Opening);
    k.secs(3.0);
    assert_eq!((k.m.state, k.out.servo_us), (Flap::Wait, Some(OPEN)));
    k.paper = false;
    k.secs(12.0);
    assert_eq!(k.m.state, Flap::Closed);
}

#[test]
fn a_sensor_that_sees_the_flap_does_not_make_it_flutter() {
    let mut k = Kiosk::new(cfg());
    k.job(true);
    k.paper = true;
    k.secs(3.0);
    k.job(false);
    k.secs(8.0);
    let mut opens = 0;
    let mut was = k.m.state;
    for _ in 0..12_000 {
        k.paper = k.out.servo_us.unwrap() > 1500; // the closing flap itself trips the sensor
        k.secs(0.01);
        if k.m.state == Flap::Opening && was != Flap::Opening { opens += 1; }
        was = k.m.state;
    }
    assert!(k.m.faults.flap_blocked);
    assert!((3..=5).contains(&opens), "{opens}");
}

#[test]
fn unseen_paper_closes_late_and_is_reported() {
    let mut k = Kiosk::new(cfg());
    k.job(true);
    k.secs(5.0);
    k.job(false);
    k.secs(120.0);
    assert_eq!(k.m.state, Flap::Wait);
    k.secs(80.0);
    assert_eq!(k.m.state, Flap::Closed);
    assert!(k.m.faults.no_paper_seen);
    k.job(true);
    k.paper = true;
    k.secs(3.0);
    assert!(!k.m.faults.no_paper_seen);
}

#[test]
fn broken_sensor_wire_keeps_the_flap_open() {
    let mut k = Kiosk::new(cfg());
    k.paper = true; // LOW = paper, and a broken wire reads LOW
    k.secs(61.0);
    assert!(k.m.faults.paper_sensor_stuck);
    k.job(true);
    k.secs(5.0);
    k.job(false);
    k.secs(300.0);
    assert_eq!(k.m.state, Flap::Wait);
    assert!(k.m.faults.paper_left);
}

#[test]
fn next_customer_while_paper_waits() {
    let mut k = Kiosk::new(cfg());
    k.job(true);
    k.paper = true;
    k.secs(5.0);
    k.job(false);
    k.secs(20.0);
    k.job(true);
    assert_eq!((k.m.state, k.out.roller_pct), (Flap::Open, 100));
}

#[test]
fn switch_says_the_flap_is_stuck() {
    let mut k = Kiosk::new(cfg());
    k.switch = Some(false);
    k.job(true);
    k.secs(4.0);
    assert!(k.m.faults.flap_not_open && !k.m.ready());
    assert_eq!(k.m.state, Flap::Open);
    k.switch = Some(true);
    k.secs(0.1);
    assert!(!k.m.faults.flap_not_open && k.m.ready());
}

#[test]
fn canon_job_opens_the_flap_without_the_roller() {
    let mut k = Kiosk::new(cfg());
    k.pi = Some(Run { job: true, roller: false, fan_on: true });
    k.secs(5.0);
    assert_eq!((k.m.state, k.out.roller_pct), (Flap::Open, 0));
}

#[test]
fn pi_dies_while_printing() {
    let mut k = Kiosk::new(cfg());
    k.job(true);
    k.paper = true;
    k.secs(5.0);
    k.pi = None;
    k.secs(16.0);
    assert_eq!((k.m.state, k.out.roller_pct, k.out.fan_on), (Flap::RunOn, 100, true));
    k.secs(31.0);
    assert_eq!((k.m.state, k.out.roller_pct, k.out.fan_on), (Flap::Wait, 0, true));
    k.paper = false;
    k.secs(15.0);
    assert_eq!((k.m.state, k.out.fan_on), (Flap::Closed, true));
}

#[test]
fn fans_run_without_the_pi_or_when_hot() {
    let mut k = Kiosk::new(cfg());
    assert!(!k.out.fan_on);
    k.hot = Some(FAN_FORCE_C100);
    k.secs(0.1);
    assert!(k.out.fan_on);
    k.hot = Some(3000);
    k.secs(0.1);
    assert!(!k.out.fan_on);
    k.pi = None;
    k.secs(16.0);
    assert!(k.out.fan_on);
    assert!(Machine::default().step(Inputs::default(), 5).fan_on);
}

#[test]
fn nothing_moves_before_setup() {
    let mut m = Machine::default();
    m.run(Run { job: true, roller: true, fan_on: true }, 10);
    let o = m.step(Inputs::default(), 20);
    assert_eq!((o.servo_us, o.roller_pct, o.fan_on), (None, 0, true));
    assert!(!m.configure(Config { flap: true, open_us: 1500, shut_us: 1500, ..Config::default() }, 30));
    assert!(!m.configure(Config { open_us: 3000, ..Config::default() }, 30));
}

#[test]
fn roller_only_setup() {
    let mut k = Kiosk::new(Config { roller: true, ..Config::default() });
    assert_eq!((k.out.servo_us, k.out.roller_pct, k.m.ready()), (None, 0, true));
    k.job(true);
    assert_eq!(k.out.roller_pct, 100);
    k.job(false);
    k.secs(6.0);
    assert_eq!(k.out.roller_pct, 100);
    k.secs(3.0);
    assert_eq!((k.out.roller_pct, k.out.servo_us), (0, None));
}

#[test]
fn restart_with_paper_in_the_tray_stays_open() {
    let mut m = Machine::default();
    for t in 0..100 { m.step(Inputs { paper: true, ..Inputs::default() }, t * 5); }
    m.configure(Config { switch: false, ..cfg() }, 500);
    let o = m.step(Inputs { paper: true, ..Inputs::default() }, 505);
    assert_eq!((o.servo_us, m.state), (Some(OPEN), Flap::Wait));
}

#[test]
fn tests_time_out_and_never_interrupt_a_print() {
    let mut k = Kiosk::new(cfg());
    assert!(k.m.test(Test { servo_us: Some(1500), roller: Some(true), fan_on: Some(false) }, k.now));
    k.secs(2.0);
    assert_eq!((k.out.servo_us, k.out.roller_pct, k.out.fan_on), (Some(1500), 100, false));
    k.secs(9.0);
    assert_eq!(k.out.roller_pct, 0);
    k.secs(3.0);
    assert_eq!((k.m.state, k.out.servo_us), (Flap::Closed, Some(SHUT)));
    k.job(true);
    assert!(!k.m.test(Test { roller: Some(false), ..Test::default() }, k.now));
    assert!(!Machine::default().test(Test { servo_us: Some(3000), ..Test::default() }, 5));
}
