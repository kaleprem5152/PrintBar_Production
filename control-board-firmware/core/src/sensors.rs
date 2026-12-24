//! Decoding of the two temperature sensors. Temperatures are in hundredths of a degree Celsius.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum SensorError {
    /// Nothing measured yet since power-on.
    Starting,
    /// No answer on the wire: unplugged, broken wire or no power.
    Missing,
    /// An answer arrived but its checksum is wrong.
    Checksum,
    /// The checksum is right but the value cannot be a real one.
    Range,
}

impl SensorError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Missing => "missing",
            Self::Checksum => "checksum",
            Self::Range => "range",
        }
    }
}

fn crc8(data: &[u8]) -> u8 {
    let mut crc = 0u8;
    for &b in data {
        crc ^= b;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0x8C } else { crc >> 1 };
        }
    }
    crc
}

/// The DS18B20's 9-byte scratchpad.
pub fn ds18b20(pad: &[u8; 9], previous: Option<i32>) -> Result<i32, SensorError> {
    if pad.iter().all(|&b| b == 0) || pad.iter().all(|&b| b == 0xFF) {
        return Err(SensorError::Missing);
    }
    if crc8(&pad[..8]) != pad[8] {
        return Err(SensorError::Checksum);
    }
    let raw = i16::from_le_bytes([pad[0], pad[1]]) as i32;
    let c = raw * 100 / 16;
    if !(-2000..=12500).contains(&c) {
        return Err(SensorError::Range);
    }
    // Exactly 85.00 is what the chip holds after power-on, before its first measurement.
    if c == 8500 && previous.map_or(true, |p| (p - c).abs() > 500) {
        return Err(SensorError::Range);
    }
    Ok(c)
}

/// The DHT11's 5 bytes. Returns (temperature, humidity in %).
pub fn dht11(b: &[u8; 5]) -> Result<(i32, u8), SensorError> {
    if b[0].wrapping_add(b[1]).wrapping_add(b[2]).wrapping_add(b[3]) != b[4] {
        return Err(SensorError::Checksum);
    }
    let mut c = b[2] as i32 * 100 + (b[3] & 0x7F) as i32 * 10;
    if b[3] & 0x80 != 0 {
        c = -c;
    }
    // All zeros passes the checksum but is a dead line, not 0 C at 0 %.
    if b[0] == 0 || b[0] > 100 || !(-2000..=6500).contains(&c) {
        return Err(SensorError::Range);
    }
    Ok((c, b[0]))
}

/// The last good value of a sensor. One failed reading is normal (above all on a DHT11), so the value is kept
/// for `HOLD_MS`; after that the sensor counts as failed.
#[derive(Clone, Copy)]
pub struct Held {
    value: Option<(i32, u64)>,
    pub last_error: Option<SensorError>,
}

pub const HOLD_MS: u64 = 30_000;

impl Default for Held {
    fn default() -> Self {
        Self { value: None, last_error: Some(SensorError::Starting) }
    }
}

impl Held {
    pub fn update(&mut self, r: Result<i32, SensorError>, now: u64) {
        match r {
            Ok(v) => {
                self.value = Some((v, now));
                self.last_error = None;
            }
            Err(e) => self.last_error = Some(e),
        }
    }
    pub fn get(&self, now: u64) -> Option<i32> {
        self.value.filter(|&(_, at)| now.saturating_sub(at) < HOLD_MS).map(|(v, _)| v)
    }
    /// The error to report: none while a held value is still fresh.
    pub fn error(&self, now: u64) -> Option<SensorError> {
        if self.get(now).is_some() { None } else { Some(self.last_error.unwrap_or(SensorError::Missing)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ds18b20_datasheet_values() {
        // The CRC example and the temperature table of the DS18B20 datasheet.
        let mut pad = [0x91, 0x01, 0x4B, 0x46, 0x7F, 0xFF, 0x0C, 0x10, 0];
        pad[8] = crc8(&pad[..8]);
        assert_eq!(ds18b20(&pad, None), Ok(2506));
        assert_eq!(crc8(&[0x02, 0x1C, 0xB8, 0x01, 0, 0, 0]), 0xA2);
        pad[0] ^= 1;
        assert_eq!(ds18b20(&pad, None), Err(SensorError::Checksum));
        assert_eq!(ds18b20(&[0xFF; 9], None), Err(SensorError::Missing));
        assert_eq!(ds18b20(&[0; 9], None), Err(SensorError::Missing));
    }

    #[test]
    fn ds18b20_power_on_value_is_not_a_temperature() {
        let mut pad = [0x50, 0x05, 0x4B, 0x46, 0x7F, 0xFF, 0x0C, 0x10, 0];
        pad[8] = crc8(&pad[..8]);
        assert_eq!(ds18b20(&pad, None), Err(SensorError::Range));
        assert_eq!(ds18b20(&pad, Some(3000)), Err(SensorError::Range));
        assert_eq!(ds18b20(&pad, Some(8400)), Ok(8500));
    }

    #[test]
    fn dht11_values() {
        assert_eq!(dht11(&[55, 0, 26, 8, 89]), Ok((2680, 55)));
        assert_eq!(dht11(&[55, 0, 26, 8, 88]), Err(SensorError::Checksum));
        assert_eq!(dht11(&[0; 5]), Err(SensorError::Range));
    }

    #[test]
    fn one_missed_reading_is_not_a_fault() {
        let mut h = Held::default();
        assert_eq!(h.error(0), Some(SensorError::Starting));
        h.update(Ok(2700), 1000);
        h.update(Err(SensorError::Checksum), 3000);
        assert_eq!((h.get(3000), h.error(3000)), (Some(2700), None));
        assert_eq!((h.get(31_000), h.error(31_000)), (None, Some(SensorError::Checksum)));
    }
}
