# Fan control (two AC fans, one relay, Raspberry Pi 5)

Status: software implemented and unit-tested against a fake GPIO. **Nothing in this document has been verified on real
hardware.** Real-hardware checks are the commissioning steps at the end and in `HARDWARE_COMMISSIONING.md`.

Code: `raspberry-pi-agent/thermal_controller.py` (policy), `gpio_manager.py` (relay/GPIO), `fan_config.py` (env
validation). It runs as a thread inside `agent.py`; there is no second service.

## 1. Behaviour

| Condition | Fan |
|---|---|
| Print job active (claimed or print thread alive) | ON |
| CPU temperature >= `FAN_ON_TEMP_C` (65 C) | ON |
| Temperature cannot be read, or reads outside -20..125 C | ON, fault `temp_read_failed` |
| 55 C <= temp < 65 C, no job | keep the current state (hysteresis) |
| No job, temp < `FAN_OFF_TEMP_C` (55 C) **and** `FAN_COOLDOWN_SECONDS` (120 s) have passed since the last moment any of the above ON conditions or the 55 C band held | OFF |

- The cooldown timer restarts every control tick in which a job is active, the temperature is >= 55 C, or the sensor
  fails. Startup also starts it, so a restart cannot produce an ON/OFF flap.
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
- An OFF override is cancelled immediately by: an active print job, CPU temp >= `FAN_ON_TEMP_C`, or a failed
  temperature read. An ON override simply forces ON until it expires.

## 2. Heartbeat telemetry
`thermal` object in both heartbeats; contract and fault codes are in `raspberry-pi-agent/README.md`.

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
   a CPU temperature trend; it cannot see airflow. Consider an independent hardware safeguard (thermal switch in series
   or parallel as the electrician designs, and CPU thermal throttling remains the last line of defence) and an
   alert on the backend for a high `cpuTempC` with `fanState: "on"`.
6. Provide a way to isolate mains locally (switch/plug) and label the enclosure. Earth/ground and enclosure rules are
   the electrician's responsibility.
7. Relay polarity: set `FAN_RELAY_ACTIVE_LOW=true` for boards that energise on a LOW input. Wrong polarity inverts the
   fans, which is why the commissioning test below is mandatory.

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

1. **Dead test, mains OFF:** with `FAN_CONTROL_ENABLED=true`, start the agent. Listen for relay click; measure the
   relay contacts with a continuity meter: with the agent just started (fan ON requested) the fan contact must be
   **closed**. Stop the agent: the contact state after release is written down (this is the fail-safe result).
2. Run `sudo systemctl restart printbar-agent` and confirm the journal shows `transition ... startup_safe_default` and the
   heartbeat shows `fanState: "on"`.
3. `fan_override off 120`: contact opens, `controlMode: override`. After 120 s it returns to `auto` and the contact closes
   if CPU is warm or a job is active. Confirm `fan_override off` is cancelled when you start a test print.
4. Set `FAN_TEMP_SENSOR_PATH` to a missing file and restart: expect fan ON and fault `temp_read_failed` in the
   heartbeat. Restore the path.
5. With mains isolated, set `FAN_GPIO_CHIP` to a wrong number and restart: expect fault `gpio_unavailable`, `fanState:
   "unknown"`, and a test print that still completes normally. Restore the chip number. (A merely disconnected control
   wire is usually undetectable by software: it produces no fault. That is another reason for NC wiring.)
6. Only now, with the electrician's written sign-off: apply mains and verify **both** fans spin when the contact is closed
   and both stop when `fan_override off` is applied (cool CPU, no job). Verify airflow direction and that both start.
7. Kill the agent hard (`sudo systemctl kill -s SIGKILL printbar-agent`, then before it restarts observe the fans): with NC
   wiring they must keep running. Reboot the Pi and observe the fans during boot. Record both.
8. Heat test: run a stress load (e.g. a long print job and `stress-ng` if installed) and confirm the fan stays ON, then
   after the load ends the fan stops only after temp < 55 C **and** about 2 minutes.

## 6. Not verified (no hardware in this repository's test environment)
lgpio calls on the Pi 5, correct gpiochip number, pin states after release/boot, relay polarity of the chosen board,
actual fan/relay ratings and switching life, any airflow or temperature result.
