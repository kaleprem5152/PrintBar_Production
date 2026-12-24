//! The two single-wire sensors. The pin only ever pulls the wire LOW or lets go; the board's 4.7k resistor
//! pulls it HIGH. The timed parts run from RAM, because fetching code from flash can cost microseconds.

const SIO: u32 = 0xD000_0000;
const GPIO_IN: *const u32 = (SIO + 0x004) as *const u32;
const GPIO_OUT_CLR: *mut u32 = (SIO + 0x018) as *mut u32;
const GPIO_OE_SET: *mut u32 = (SIO + 0x024) as *mut u32;
const GPIO_OE_CLR: *mut u32 = (SIO + 0x028) as *mut u32;
/// The timer's raw low word: microseconds.
const TIMERAWL: *const u32 = 0x4005_4028 as *const u32;

#[inline(always)]
fn us() -> u32 {
    unsafe { TIMERAWL.read_volatile() }
}

#[inline(always)]
fn wait_until(start: u32, after: u32) {
    while us().wrapping_sub(start) < after {}
}

pub struct Wire {
    mask: u32,
}

impl Wire {
    /// The pin must already be a plain input.
    pub fn new(pin: u8) -> Self {
        let mask = 1 << pin;
        unsafe {
            GPIO_OE_CLR.write_volatile(mask);
            GPIO_OUT_CLR.write_volatile(mask);
        }
        Self { mask }
    }

    #[inline(always)]
    pub fn low(&self) {
        unsafe { GPIO_OE_SET.write_volatile(self.mask) }
    }
    #[inline(always)]
    fn release(&self) {
        unsafe { GPIO_OE_CLR.write_volatile(self.mask) }
    }
    #[inline(always)]
    fn high(&self) -> bool {
        unsafe { GPIO_IN.read_volatile() & self.mask != 0 }
    }

    // ---- 1-Wire (DS18B20)

    /// True if a device answered.
    #[link_section = ".data.ram_func"]
    #[inline(never)]
    pub fn reset(&self) -> bool {
        let t = us();
        self.low();
        wait_until(t, 500);
        self.release();
        wait_until(t, 570);
        let present = !self.high();
        wait_until(t, 1000);
        // Still LOW now: a short circuit, not a device.
        present && self.high()
    }

    #[link_section = ".data.ram_func"]
    #[inline(never)]
    pub fn write(&self, byte: u8) {
        for i in 0..8 {
            let t = us();
            self.low();
            wait_until(t, if byte >> i & 1 != 0 { 5 } else { 62 });
            self.release();
            wait_until(t, 72);
        }
    }

    #[link_section = ".data.ram_func"]
    #[inline(never)]
    pub fn read(&self) -> u8 {
        let mut byte = 0;
        for i in 0..8 {
            let t = us();
            self.low();
            wait_until(t, 3);
            self.release();
            wait_until(t, 12);
            if self.high() {
                byte |= 1 << i;
            }
            wait_until(t, 72);
        }
        byte
    }

    // ---- DHT11

    /// Waits while the wire is at `level`. Returns how long, or None after `max` microseconds.
    #[inline(always)]
    fn while_level(&self, level: bool, max: u32) -> Option<u32> {
        let t = us();
        while self.high() == level {
            if us().wrapping_sub(t) > max {
                return None;
            }
        }
        Some(us().wrapping_sub(t))
    }

    /// Call after holding the wire LOW for about 20 ms. Takes at most about 5 ms.
    #[link_section = ".data.ram_func"]
    #[inline(never)]
    pub fn dht_read(&self) -> Option<[u8; 5]> {
        self.release();
        let t = us();
        wait_until(t, 5);
        self.while_level(true, 200)?; // the sensor takes over
        self.while_level(false, 200)?; // its 80 us LOW
        self.while_level(true, 200)?; // its 80 us HIGH
        let mut b = [0u8; 5];
        for i in 0..40 {
            self.while_level(false, 150)?;
            // 26 us HIGH is a 0, 70 us is a 1.
            if self.while_level(true, 150)? > 48 {
                b[i / 8] |= 0x80 >> (i % 8);
            }
        }
        Some(b)
    }
}
