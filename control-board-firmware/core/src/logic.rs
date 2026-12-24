//! What the flap, the roller and the fans do. Pure: time and pins come in, wanted outputs go out.
//!
//! The Pi repeats a `run` message about once a second. If those stop (`LEASE_MS`), the board assumes the Pi is
//! gone: the fans run, a print in progress is finished with a longer roller run-on, and the flap closes only
//! after the paper has been taken.

pub const LEASE_MS: u64 = 15_000;
pub const TEST_MS: u64 = 10_000;
/// The fans can never be switched off at or above this, whatever the Pi asks.
pub const FAN_FORCE_C100: i32 = 5_500;
const LOST_RUNON_MS: u64 = 30_000;
const SWITCH_WAIT_MS: u64 = 1_500;
const ROLLER_RAMP_MS: u64 = 400;
const PAPER_ON_MS: u64 = 60;
const PAPER_OFF_MS: u64 = 300;
const MAX_REOPEN: u8 = 3;
const BLOCKED_CLEAR_MS: u64 = 60_000;
const STUCK_MS: u64 = 60_000;

pub const SERVO_MIN_US: u32 = 500;
pub const SERVO_MAX_US: u32 = 2_500;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Config {
    pub flap: bool,
    pub roller: bool,
    /// A flap-open switch is fitted. Without one the flap counts as open when the servo has been sent there.
    pub switch: bool,
    pub open_us: u32,
    pub shut_us: u32,
    /// Servo speed, in microseconds of pulse width per second (1000 is 90 degrees a second).
    pub open_rate: u32,
    pub shut_rate: u32,
    pub roller_pct: u32,
    /// Roller time after the Pi says the print has ended.
    pub runon_ms: u32,
    /// The tray must be empty this long before the flap closes.
    pub clear_ms: u32,
    /// Close anyway after this long if the sensor never saw this job's paper.
    pub unseen_ms: u32,
    /// Report "paper left" after this long.
    pub left_ms: u32,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            flap: false, roller: false, switch: false, open_us: 1500, shut_us: 1500, open_rate: 600, shut_rate: 300,
            roller_pct: 100, runon_ms: 8_000, clear_ms: 5_000, unseen_ms: 180_000, left_ms: 120_000,
        }
    }
}

impl Config {
    pub fn valid(&self) -> bool {
        let us = SERVO_MIN_US..=SERVO_MAX_US;
        us.contains(&self.open_us) && us.contains(&self.shut_us)
            && (!self.flap || self.open_us.abs_diff(self.shut_us) >= 100)
            && (50..=4000).contains(&self.open_rate) && (50..=4000).contains(&self.shut_rate)
            && (20..=100).contains(&self.roller_pct)
            && self.runon_ms <= 60_000 && (500..=120_000).contains(&self.clear_ms)
            && (10_000..=3_600_000).contains(&self.unseen_ms) && (10_000..=3_600_000).contains(&self.left_ms)
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Run {
    pub job: bool,
    pub roller: bool,
    pub fan_on: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Flap {
    /// Not set up: the servo gets no signal.
    Off,
    Closed,
    Opening,
    Open,
    /// The print has ended, the roller still pushes the last sheet out.
    RunOn,
    /// Waiting for the customer to take the paper.
    Wait,
    Closing,
}

impl Flap {
    pub fn name(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Closed => "closed",
            Self::Opening => "opening",
            Self::Open => "open",
            Self::RunOn => "run_on",
            Self::Wait => "waiting",
            Self::Closing => "closing",
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Test {
    pub servo_us: Option<u32>,
    pub roller: Option<bool>,
    pub fan_on: Option<bool>,
}

#[derive(Clone, Copy, Default)]
pub struct Inputs {
    /// Raw sensor levels, already turned into meaning: true = paper, true = flap fully open.
    pub paper: bool,
    pub switch_open: bool,
    pub hottest_c100: Option<i32>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Outputs {
    /// None = no signal to the servo.
    pub servo_us: Option<u32>,
    pub roller_pct: u32,
    pub fan_on: bool,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Faults {
    pub flap_not_open: bool,
    pub flap_blocked: bool,
    pub no_paper_seen: bool,
    pub paper_left: bool,
    pub paper_sensor_stuck: bool,
}

pub struct Machine {
    pub cfg: Config,
    pub configured: bool,
    pub state: Flap,
    pub faults: Faults,
    pub paper: bool,
    paper_diff_since: Option<u64>,
    run: Run,
    run_at: Option<u64>,
    test: Test,
    test_at: Option<u64>,
    /// Servo position in 1/1000 microsecond, so that slow moves do not lose fractions.
    pos: Option<u64>,
    since: u64,
    arrived: Option<u64>,
    clear_since: Option<u64>,
    stuck_since: Option<u64>,
    saw: bool,
    lost: bool,
    reopened: u8,
    roller_want: bool,
    roller_since: Option<u64>,
    last: u64,
}

impl Default for Machine {
    fn default() -> Self {
        Self {
            cfg: Config::default(), configured: false, state: Flap::Off, faults: Faults::default(), paper: false,
            paper_diff_since: None, run: Run::default(), run_at: None, test: Test::default(), test_at: None, pos: None,
            since: 0, arrived: None, clear_since: None, stuck_since: None, saw: false, lost: false, reopened: 0,
            roller_want: false, roller_since: None, last: 0,
        }
    }
}

impl Machine {
    pub fn leased(&self, now: u64) -> bool {
        self.run_at.is_some_and(|t| now.saturating_sub(t) < LEASE_MS)
    }
    pub fn job(&self, now: u64) -> bool {
        self.leased(now) && self.run.job
    }
    pub fn testing(&self, now: u64) -> bool {
        self.test_at.is_some_and(|t| now.saturating_sub(t) < TEST_MS)
    }
    pub fn servo_us(&self) -> Option<u32> {
        self.pos.map(|p| (p / 1000) as u32)
    }
    /// True once the paper has a way out: the flap is open, or there is no flap to open.
    pub fn ready(&self) -> bool {
        match self.state {
            Flap::Off => !self.cfg.flap,
            Flap::Open | Flap::RunOn | Flap::Wait => !self.faults.flap_not_open,
            _ => false,
        }
    }

    pub fn configure(&mut self, cfg: Config, now: u64) -> bool {
        if !cfg.valid() {
            return false;
        }
        let first = !self.configured || (cfg.flap && !self.cfg.flap);
        self.cfg = cfg;
        self.configured = true;
        if !cfg.flap {
            self.go(Flap::Off, now);
            self.pos = None;
        } else if first {
            self.settle(now);
        }
        true
    }

    /// Where to start when the flap's real position is unknown: open if there is paper, else closed.
    fn settle(&mut self, now: u64) {
        self.saw = self.paper;
        if self.paper {
            self.go(Flap::Opening, now);
        } else {
            self.go(Flap::Closing, now);
        }
        if self.pos.is_none() {
            self.pos = Some(1000 * if self.paper { self.cfg.open_us } else { self.cfg.shut_us } as u64);
        }
    }

    pub fn run(&mut self, run: Run, now: u64) {
        self.run = run;
        self.run_at = Some(now);
    }

    /// Manual test. Refused while a print is running.
    pub fn test(&mut self, t: Test, now: u64) -> bool {
        if self.job(now) || matches!(self.state, Flap::Open | Flap::RunOn) {
            return false;
        }
        if t.servo_us.is_some_and(|u| !(SERVO_MIN_US..=SERVO_MAX_US).contains(&u)) {
            return false;
        }
        self.test = t;
        self.test_at = Some(now);
        true
    }

    pub fn end_test(&mut self, now: u64) {
        if self.test_at.take().is_none() {
            return;
        }
        let moved = self.test.servo_us.is_some();
        self.test = Test::default();
        if self.cfg.flap && self.configured {
            if moved {
                self.settle(now);
            }
        } else {
            self.pos = None;
        }
    }

    fn go(&mut self, s: Flap, now: u64) {
        self.state = s;
        self.since = now;
        self.arrived = None;
        self.clear_since = None;
    }

    fn debounce(&mut self, raw: bool, now: u64) {
        if raw == self.paper {
            self.paper_diff_since = None;
            return;
        }
        let t = *self.paper_diff_since.get_or_insert(now);
        if now - t >= if raw { PAPER_ON_MS } else { PAPER_OFF_MS } {
            self.paper = raw;
            self.paper_diff_since = None;
        }
    }

    /// Moves the servo signal towards `target`. True when it is there.
    fn slew(&mut self, target: u32, rate: u32, dt: u64) -> bool {
        let t = target as u64 * 1000;
        let p = self.pos.unwrap_or(t);
        let step = rate as u64 * dt;
        let n = if p < t { (p + step).min(t) } else { p.saturating_sub(step).max(t) };
        self.pos = Some(n);
        n == t
    }

    pub fn step(&mut self, inp: Inputs, now: u64) -> Outputs {
        let dt = now.saturating_sub(self.last).min(100);
        self.last = now;
        self.debounce(inp.paper, now);
        let job = self.job(now);

        if self.test_at.is_some() && (job || !self.testing(now)) {
            self.end_test(now);
        }

        let mut roller = false;
        if self.testing(now) {
            if let Some(us) = self.test.servo_us {
                self.slew(us, self.cfg.open_rate, dt);
            }
            roller = self.test.roller == Some(true);
        } else if self.configured {
            roller = self.flow(job, inp, now, dt) && self.cfg.roller;
        }

        let roller_pct = if roller {
            let t = *self.roller_since.get_or_insert(now);
            (self.cfg.roller_pct as u64 * (now - t + 40).min(ROLLER_RAMP_MS) / ROLLER_RAMP_MS) as u32
        } else {
            self.roller_since = None;
            0
        };

        let hot = inp.hottest_c100.is_some_and(|c| c >= FAN_FORCE_C100);
        let fan_on = if hot || job {
            true
        } else if self.testing(now) && self.test.fan_on.is_some() {
            self.test.fan_on == Some(true)
        } else {
            !(self.leased(now) && !self.run.fan_on)
        };
        Outputs { servo_us: self.servo_us(), roller_pct, fan_on }
    }

    /// The print cycle. Returns whether the roller should turn.
    fn flow(&mut self, job: bool, inp: Inputs, now: u64, dt: u64) -> bool {
        if job {
            self.roller_want = self.run.roller;
            self.lost = false;
        } else if self.run.job && !self.leased(now) {
            self.run.job = false;
            self.lost = true;
        }
        let runon = if self.lost { LOST_RUNON_MS } else { self.cfg.runon_ms as u64 };

        if !self.cfg.flap {
            // Roller only. `since` marks the moment the print was last active.
            if job {
                self.since = now;
                self.saw = true;
            }
            return self.saw && self.roller_want && now - self.since <= runon;
        }

        // The sensor can see nothing real while the flap is shut: a broken wire, or the flap itself.
        if self.state == Flap::Closed && self.paper {
            let t = *self.stuck_since.get_or_insert(now);
            self.faults.paper_sensor_stuck = now - t >= STUCK_MS;
        } else if !self.paper {
            self.stuck_since = None;
            self.faults.paper_sensor_stuck = false;
        }

        match self.state {
            Flap::Off => self.settle(now),
            Flap::Closed => {
                self.slew(self.cfg.shut_us, self.cfg.shut_rate, dt);
                if job {
                    self.new_job();
                    self.go(Flap::Opening, now);
                }
            }
            Flap::Opening => {
                if self.slew(self.cfg.open_us, self.cfg.open_rate, dt) {
                    let at = *self.arrived.get_or_insert(now);
                    let ok = !self.cfg.switch || inp.switch_open;
                    if ok || now - at >= SWITCH_WAIT_MS {
                        self.faults.flap_not_open = !ok;
                        self.go(if job { Flap::Open } else { Flap::Wait }, now);
                    }
                }
            }
            Flap::Open => {
                self.see_paper();
                if self.cfg.switch && inp.switch_open {
                    self.faults.flap_not_open = false;
                }
                if !job {
                    self.go(Flap::RunOn, now);
                }
                return self.roller_want;
            }
            Flap::RunOn => {
                self.see_paper();
                if job {
                    self.new_job();
                    self.go(Flap::Open, now);
                } else if now - self.since >= runon {
                    self.go(Flap::Wait, now);
                    return false;
                }
                return self.roller_want;
            }
            Flap::Wait => {
                self.see_paper();
                if job {
                    self.new_job();
                    self.go(Flap::Open, now);
                } else if self.paper {
                    self.clear_since = None;
                    self.faults.paper_left = now - self.since >= self.cfg.left_ms as u64;
                } else {
                    self.faults.paper_left = false;
                    let clear = now - *self.clear_since.get_or_insert(now);
                    let need = if self.reopened >= MAX_REOPEN { BLOCKED_CLEAR_MS } else { self.cfg.clear_ms as u64 };
                    if self.saw && clear >= need {
                        self.go(Flap::Closing, now);
                    } else if !self.saw && now - self.since >= self.cfg.unseen_ms as u64 {
                        self.faults.no_paper_seen = true;
                        self.go(Flap::Closing, now);
                    }
                }
            }
            Flap::Closing => {
                if job {
                    self.new_job();
                    self.go(Flap::Opening, now);
                } else if self.paper {
                    // A hand or paper is in the way.
                    self.saw = true;
                    self.reopened = self.reopened.saturating_add(1);
                    self.faults.flap_blocked = self.reopened >= MAX_REOPEN;
                    self.go(Flap::Opening, now);
                } else if self.slew(self.cfg.shut_us, self.cfg.shut_rate, dt) {
                    self.reopened = 0;
                    self.faults.flap_blocked = false;
                    self.faults.flap_not_open = false;
                    self.go(Flap::Closed, now);
                }
            }
        }
        false
    }

    fn new_job(&mut self) {
        self.saw = false;
        self.reopened = 0;
        self.faults.paper_left = false;
        self.faults.flap_blocked = false;
    }

    fn see_paper(&mut self) {
        if self.paper {
            self.saw = true;
            self.faults.no_paper_seen = false;
        }
    }
}
