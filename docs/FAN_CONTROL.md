# Fan control (two AC fans, one relay, Raspberry Pi 5)

Status: software implemented and unit-tested against a fake GPIO. **Nothing in this document has been verified on real
hardware.** Real-hardware checks are the commissioning steps at the end and in `HARDWARE_COMMISSIONING.md`.

Code: `raspberry-pi-agent/thermal_controller.py` (policy), `temp_sensors.py` (DS18B20 cabinet probe),
`gpio_manager.py` (relay/GPIO), `fan_config.py` (env validation). It runs as a thread inside `agent.py`; there is no
second service.

## 0. System at a glance

```text
DS18B20 cabinet-air probe --1-Wire (GPIO4)--> Raspberry Pi 5 agent --GPIO17--> isolated relay --> both AC fans together
```

- **Control input (default `FAN_TEMP_SOURCE=ds18b20`): cabinet air** from one DS18B20 probe. The Pi CPU temperature is
  still read, reported separately as `cpuTempC`, and is a backup ON demand at `FAN_CPU_ON_TEMP_C` (70 C). The CPU value
  is never reported or used as the cabinet value.
- `FAN_TEMP_SOURCE=cpu` restores the older behaviour (CPU thermal zone, 65/55 C).
- `install.sh` enables the 1-Wire bus (`dtoverlay=w1-gpio,gpiopin=4` in `/boot/firmware/config.txt`, backup kept) and
  installs `python3-lgpio` and `gpiod`. A reboot is needed once after 1-Wire is first enabled.
  `sudo printbar diagnose`, section "Cooling", shows the probe, its reading and any fault.

### DS18B20 wiring (low voltage only; confirm the lead colours with the seller, clones differ)

| Probe lead | Pi 5 header |
|---|---|
| VDD | 3.3V, physical pin 1 |
| DATA | GPIO4, physical pin 7 |
| GND | GND, physical pin 9 |
| 4.7 kOhm resistor | between DATA and 3.3V |

### Using a DHT11 instead (`FAN_TEMP_SOURCE=dht11`)

Same three connections and the same 4.7 kOhm pull-up: VCC to pin 1 (3.3V, **never 5V**: DATA would then rise to 5V on
a 3.3V GPIO), DATA to pin 7, GND to pin 9. Pin order differs between DHT11 modules, so follow the printed labels.
Select it with `sudo bash install.sh --cabinet-sensor dht11`, then reboot. The installer switches the GPIO4 overlay from
`w1-gpio` to `dht11` (only one can own the pin); `--cabinet-sensor ds18b20` switches back.

| | DS18B20 | DHT11 |
|---|---|---|
| Accuracy | about +/-0.5 C | about +/-2 C |
| Default thresholds ON / OFF | 35 / 30 C | 33 / 28 C (2 C lower, so the fans still start by a true 35 C) |
| Range trusted by the agent | -10..80 C | 0..60 C (the part is specified for 0..50 C) |
| Failed reads | rare, each one is a fault | normal now and then: the last good value is reused for at most 30 s, then it is a fault and the fans run |

Keep the DHT11 cable short; its signal has no error correction. If `sudo printbar diagnose` reports only 1 or 2 good
reads out of 5, shorten the cable or use the DS18B20. An unplugged DHT11 is noticed after up to 30 s, not 5 s.
**The DHT11 path is unit-tested only; it has not been run on the kiosk's Pi 5.**

Mount the probe in the warm internal air, away from printer surfaces, fan exhaust and the cold intake stream. Never
connect mains to the probe or to any GPIO.

If more than one DS18B20 is ever on the bus, set `FAN_DS18B20_ID` (from `ls /sys/bus/w1/devices`); with no id and
several probes the controller refuses to guess (`cabinet_sensor_ambiguous`, fans ON).

## 1. Behaviour

"temp" is the control temperature: cabinet air (default) or CPU (`FAN_TEMP_SOURCE=cpu`). Thresholds below are the
cabinet defaults; cpu mode uses 65/55 C.

| Condition | Fan |
|---|---|
| Print job active (claimed or print thread alive) | ON |
| temp >= `FAN_ON_TEMP_C` (35 C cabinet) | ON |
| ds18b20 mode: CPU >= `FAN_CPU_ON_TEMP_C` (70 C) | ON, reason `cpu_temp_high` |
| Cabinet probe missing, ambiguous, CRC error, malformed, all-zero (open DATA wire), 85.000 C reset value, outside -10..80 C, or no answer in 3 s | ON, fault names the problem (`cabinet_sensor_*`) |
| cpu mode: temperature cannot be read, or reads outside -20..125 C | ON, fault `temp_read_failed` |
| 30 C <= temp < 35 C, no job | keep the current state (hysteresis) |
| No job, temp < `FAN_OFF_TEMP_C` (30 C) **and** `FAN_COOLDOWN_SECONDS` (120 s) have passed since the last moment any of the above ON conditions or the hysteresis band held | OFF |

**Thresholds are provisional.** 35/30 C are conservative starting values chosen because printers usually specify a low
maximum ambient temperature; they are not validated cabinet limits. Read both printers' operating ranges from their
manuals and set the final values after the sustained-printing heat test (section 5 step 8). The old 65/55 C values
were CPU-temperature defaults and are not meaningful for cabinet air.

- The cooldown timer restarts every control tick in which a job is active, the temperature is >= the OFF threshold, the
  CPU is within 5 C of `FAN_CPU_ON_TEMP_C`, or the sensor fails. Startup also starts it, so a restart cannot produce an
  ON/OFF flap.
- The probe is read on a helper thread with a 3 s timeout, outside the controller lock, so a hung 1-Wire bus becomes
  a `cabinet_sensor_timeout` fault (fans ON) and never blocks heartbeats or printing.
- A failed CPU read in ds18b20 mode is reported (`cpu_temp_read_failed`) but does not by itself force the fans on.
- A fan that is already OFF is not turned ON by the cooldown rule; it only turns ON for the conditions above.
- Control period: `FAN_CONTROL_INTERVAL_SECONDS` (5 s). The relay level is re-asserted every tick (idempotent).
- Every state change is logged as one JSON line (`fan {"event":"transition","from":"on","to":"off","reason":...}`) in the
  journal (`journalctl -u printbar-agent | grep ' fan '`).

### Startup, shutdown, restart
- **Startup:** the GPIO line is claimed already driving the fan ON (no glitch to the opposite state). The state is then
  confirmed by read-back where the backend supports it.
- **Shutdown (SIGTERM):** the controller keeps running while an active print finishes, then drives the fan ON and
  releases the line.
- **Crash / power loss / SIGKILL:** no code runs. What the pin does is hardware-defined (see section 3).
- **Restart:** a new process starts ON and re-evaluates. Overrides are in memory and do not survive a restart.

### Failure handling
- GPIO/relay unreachable (`gpio_unavailable`, `gpio_write_failed`, read-back mismatch): reported in telemetry, retried
  (re-open every 30 s), and **never** propagated to the print path. `fanState` is `unknown`.
  A read-back mismatch right after opening the line releases the line again and reports `gpio_write_failed`
  (the driver is never left "open" while the fault says otherwise). If the controller cannot even be constructed,
  the agent substitutes an inert stand-in that reports `controller_error`; printing is unaffected.
- A stalled control thread is reported as `controller_stalled` once no tick has run for max(30 s, 6 x interval).
- `FAN_CONTROL_ENABLED=false` (default) never touches the pin; telemetry reports `fault: fan_control_disabled`.

### Manual override
- Admin commands `fan_override` (`state` on/off, `seconds` or `minutes`) and `fan_auto`.
- The duration is capped by `FAN_OVERRIDE_MAX_SECONDS` (default 1800, hard maximum 3600) and **always expires**.
  There is no setting or command that keeps the fan off permanently.
- An OFF override is cancelled immediately by: an active print job, temp >= `FAN_ON_TEMP_C`, CPU >=
  `FAN_CPU_ON_TEMP_C` (ds18b20 mode), or a failed/untrusted temperature read. An ON override simply forces ON until it expires.

## 2. Heartbeat telemetry
`thermal` object in both heartbeats; contract and fault codes are in `raspberry-pi-agent/README.md`. `cabinetTempC`
(DS18B20) and `cpuTempC` (Pi CPU) are separate fields, and `tempSource` says which one the fans follow. The admin
kiosk page shows both. The backend raises `thermal_warning` on any fault, cabinet >= 45 C (provisional) or CPU >= 75 C.
`fanState` is the relay command, not measured airflow: there is no fan-speed feedback.

## 3. Wiring principles (read before any electrical work)

**All mains wiring must be designed, installed and signed off by a qualified electrician.** This document is not a wiring
diagram and does not make that work safe.

1. **Mains never touches the GPIO.** The Pi drives only the low-voltage control input of an **isolated** relay module
   (opto-isolated input, or a separate contactor whose coil is driven by such a relay). Power the relay board's coil
   supply from a supply rated for it; do not power a coil from a GPIO pin.
2. **Rate the switching device for the load actually switched.** Two AC fans are inductive (motor) loads with inrush.
   A generic "10 A resistive" figure on a hobby relay board does **not** establish that it can switch two fan motors
   for years. Read the fans' nameplate/datasheet (running and locked-rotor/inrush current, voltage, frequency) and select
   a motor-rated (AC-15 / inductive-rated) relay or a contactor with an adequate margin. *The fan's electrical ratings
   are not stated here because they have not been checked: the electrician reads them from the nameplate/datasheet.*
3. **One relay switches both fans together.** Fuse/protect the fan circuit for its own load, upstream of the relay,
   sized by the electrician. Both fans are on the same switched leg: confirm the combined load, not one fan.
4. **Fail-safe contact choice.** A de-energised relay must mean "fans run". Wire the fans through the relay's
   **normally-closed** contact and set `FAN_RELAY_WIRING=nc` (default). Then agent crash, Pi reboot, GPIO release, or loss
   of the relay's control supply leave the fans running. With `no` (normally-open) wiring those same events stop the fans.
   Pin state after the process exits is hardware-defined (pull resistors on the relay board, RP1 defaults): do not rely on
   it, verify it in commissioning.
5. **Software cannot guarantee ventilation after a hardware failure.** A welded or stuck relay, an open fan winding, a
   tripped fuse, a seized fan or a failed supply will stop airflow regardless of this software. The agent can only report
   a temperature trend; it cannot see airflow. Consider an independent hardware safeguard (thermal switch in series
   or parallel as the electrician designs, and CPU thermal throttling remains the last line of defence) and an
   alert on the backend for a high `cabinetTempC` with `fanState: "on"` (that is what the 45 C cabinet alert catches).
6. Provide a way to isolate mains locally (switch/plug) and label the enclosure. Earth/ground and enclosure rules are
   the electrician's responsibility.
7. Relay polarity: set `FAN_RELAY_ACTIVE_LOW=true` for boards that energise on a LOW input. Wrong polarity inverts the
   fans, which is why the commissioning test below is mandatory.

## 3a. The relay board in use

Identified from the owner's photo (2026-12-21): a generic **4-channel 5V relay module** with four Songle
`SRD-05VDC-SL-C` relays (contacts marked 10A 250VAC / 10A 125VAC / 10A 30VDC / 10A 28VDC), a 6-pin header
`Vcc In1 In2 In3 In4 Gnd`, one red LED per channel and a green power LED. The board maker is not printed. **No JD-VCC
jumper is visible**, so the input side and the relay coils share the one `Vcc` supply.

**Only channel 1 is used.** One relay switches both fans together. Leave `In2`-`In4` unconnected; their LEDs must stay dark.

### Low-voltage connections (Pi side only)

**Do not connect `In1` to GPIO17 until it has been tested.** The photo shows no optocouplers, so `In1` may sit near 5V (a Pi
GPIO allows 3.3V only) and the relay may not release at 3.3V. With `Vcc` and `Gnd` connected, and the Pi off and unplugged
between wire moves, note relay 1's LED and click with `In1` (a) free, (b) on GND pin 14, (c) on 3.3V pin 17. If it is
low-trigger, put an NPN transistor between GPIO17 and `In1` and set `FAN_RELAY_ACTIVE_LOW=false`.

| Relay board pin | Raspberry Pi 5 header |
|---|---|
| `Vcc` | 5V, physical pin 2 (the relay coils need 5V; never 3.3V) |
| `Gnd` | GND, physical pin 6 (pin 9 is the DS18B20's ground) |
| `In1` | GPIO17, physical pin 11 |

The DS18B20 uses pins 1, 7 and 9 (section 0). Nothing else is needed on the Pi side.

### Settings for this board
`FAN_RELAY_ACTIVE_LOW=true` (default) and `FAN_RELAY_WIRING=nc` (default), so:

| Fans should be | GPIO17 | Relay coil / red LED | COM-NC contact |
|---|---|---|---|
| ON (also: Pi off, agent stopped, startup) | HIGH 3.3V | de-energised / off | closed, fans run |
| OFF (cool, no job, cooldown done) | LOW 0V | energised / on | open, fans stop |

The coil is energised only while the fans are meant to be OFF. The Songle datasheet gives about 0.36 W coil power,
roughly 70 mA at 5V for one channel, which the Pi 5's 5V header pin normally supplies with the official PSU
(**unverified on this kiosk**).

### Points to check on the real board (not verifiable from a photo)
1. **Trigger level.** These boards are usually low-level trigger. Check it with mains disconnected and the board
   powered from the Pi: briefly touch `In1` to GND. The relay must click and the red LED must light. If it only reacts
   to 3.3V instead, set `FAN_RELAY_ACTIVE_LOW=false`.
2. **3.3V release.** The Pi drives `In1` with 3.3V, not 5V. With GPIO17 HIGH, the relay must be fully released, with the
   red LED completely dark and COM-NC closed. If the LED glows or the relay stays pulled in at 3.3V, **do not enable
   fan control**. The board then needs a small hardware change, such as a transistor driver or a board with a JD-VCC
   jumper, decided with the mentor or electrician. Never pull `In1` up to 5V or connect 5V to any GPIO.
3. **Terminals.** Each relay has three screw terminals, NO, COM and NC. The order is printed on the PCB. Confirm it with
   a continuity meter, board unpowered: COM-NC is closed and COM-NO is open. The fans' switched line goes through **COM
   and NC** of relay 1.
4. **Rating.** The two fans draw 0.36 A together while running, which is small against the 10A marking. However, the
   10A figure is a general/resistive rating, the fans' starting current is unknown, and cheap boards have little
   spacing between the mains terminals and the low-voltage side. The electrician confirms that the relay and board are
   suitable for this motor load and installs them in an insulated enclosure (section 3).

## 4. Software setup (Pi 5)
1. `sudo apt install python3-lgpio` (apt, not pip; the agent venv uses system site packages).
2. The installer adds the agent user to group `gpio` when that group exists (Pi OS). Verify: `id printbar` (or the
   configured service user). Restart the agent afterwards.
3. Identify the header chip: `gpiodetect` (install `gpiod` if missing). Set `FAN_GPIO_CHIP` to the chip that is the RP1
   `pinctrl-rp1` header (0 or 4 depending on kernel: **unverified**, check it).
4. Set `FAN_GPIO_PIN`, `FAN_RELAY_ACTIVE_LOW`, `FAN_RELAY_WIRING` in `/etc/printbar/printbar.env`; keep
   `FAN_CONTROL_ENABLED=false` until commissioning step 5.
5. The agent unit uses `ProtectSystem=strict`; lgpio's scratch directory is pointed at `/run/printbar`
   (`RUNTIME_DIRECTORY`). If lgpio still cannot open the chip the journal shows `gpio_open_failed` with the reason.

## 5. Commissioning test (with the electrician, panel isolated until told otherwise)
Do these in order; stop at the first failure. Record results in `HARDWARE_COMMISSIONING.md`.

0. **Cabinet sensor, no mains needed:** wire the DS18B20 (section 0), reboot, then `ls /sys/bus/w1/devices` shows one
   `28-...` entry and `sudo printbar diagnose` shows "cabinet NN.NN C". Warm the probe in your hand: the value rises
   within seconds. Unplug its DATA lead: the heartbeat fault becomes `cabinet_sensor_missing` or
   `cabinet_sensor_disconnected`. Plug it back: the fault clears.

1. **Dead test, mains OFF:** first do the four board checks in section 3a. Then, with `FAN_CONTROL_ENABLED=true`,
   start the agent. Listen for the relay click and measure the relay contacts with a continuity meter. With the agent
   just started (fan ON requested), relay 1's red LED must be off and COM-NC must be **closed**. Stop the agent: the contact state after release is written down (this is the fail-safe result).
2. Run `sudo systemctl restart printbar-agent` and confirm the journal shows `transition ... startup_safe_default` and the
   heartbeat shows `fanState: "on"`.
3. `fan_override off 120`: contact opens, `controlMode: override`. After 120 s it returns to `auto` and the contact closes
   if CPU is warm or a job is active. Confirm `fan_override off` is cancelled when you start a test print.
4. Unplug the DS18B20 DATA lead (fans idle and cool): expect fan ON within one control period and a
   `cabinet_sensor_*` fault in the heartbeat. Plug it back: fault clears, fan stops after the cooldown.
5. With mains isolated, set `FAN_GPIO_CHIP` to a wrong number and restart: expect fault `gpio_unavailable`, `fanState:
   "unknown"`, and a test print that still completes normally. Restore the chip number. (A merely disconnected control
   wire is usually undetectable by software: it produces no fault. That is another reason for NC wiring.)
6. Only now, with the electrician's written sign-off: apply mains and verify **both** fans spin when the contact is closed
   and both stop when `fan_override off` is applied (cool CPU, no job). Verify airflow direction and that both start.
7. Kill the agent hard (`sudo systemctl kill -s SIGKILL printbar-agent`, then before it restarts observe the fans): with NC
   wiring they must keep running. Reboot the Pi and observe the fans during boot. Record both.
8. Heat test: run sustained printing and record cabinet temperature over time. Confirm the fan stays ON during the job,
   switches ON when the cabinet reaches `FAN_ON_TEMP_C`, and stops only after the cabinet is below `FAN_OFF_TEMP_C`
   **and** about 2 minutes have passed. Use these readings to set the final cabinet thresholds.

## 6. Not verified (no hardware in this repository's test environment)
lgpio calls on the Pi 5, correct gpiochip number, pin states after release/boot, relay polarity of the chosen board,
actual fan/relay ratings and switching life, any airflow or temperature result, the 1-Wire overlay line on this Pi OS
image, the DS18B20 probe itself (model, lead colours, placement), and the provisional 35/30 C cabinet thresholds.
