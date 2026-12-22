# Hardware commissioning checklist (kiosk)

Everything here is **unverified until someone ticks it on the real unit**. Software tests in this repository use fakes and
mocks only. Fill in the Result column; keep a copy per kiosk (device id).

Kiosk: ______  Device id: ______  Date: ______  Commissioned by: ______  Electrician: ______

## A. Electrical (electrician, before any software step that applies mains)
| # | Check | Result |
|---|---|---|
| A1 | Fan relay/contactor is isolated from the GPIO (opto/contactor) and rated for **motor (inductive) load** of both fans combined; rating read from the actual nameplates/datasheets, not assumed | |
| A2 | Fan circuit fused/protected for its own load, upstream of the relay | |
| A3 | Fans wired on the relay's normally-closed contact (fail-safe) or the deviation is documented and accepted | |
| A4 | Enclosure earthing, strain relief, insulation and labelling checked; local mains isolator present | |
| A5 | Written sign-off by the electrician | |

## B. Pi and OS
| # | Check | Result |
|---|---|---|
| B1 | Raspberry Pi OS (Bookworm) 64-bit, updated, `printbar status` healthy, paired | |
| B1a | DS18B20 model and lead colours confirmed with the seller; wired 3.3V pin 1, DATA GPIO4 pin 7, GND pin 9, 4.7 kOhm DATA-3.3V | |
| B1b | After reboot `ls /sys/bus/w1/devices` shows exactly one `28-...`; `printbar diagnose` Cooling section shows a plausible cabinet temperature that changes when the probe is warmed | |
| B1c | Probe position chosen (warm internal air, not on a printer surface, not in fan exhaust or intake) and recorded | |
| B1d | Probe DATA lead unplugged: fans forced ON and `cabinet_sensor_*` fault visible on the dashboard; replugged: clears | |
| B1e | Final cabinet `FAN_ON_TEMP_C` / `FAN_OFF_TEMP_C` chosen from the printers' operating ranges and the heat test (defaults 35/30 are provisional) | |
| B2 | `python3-lgpio` installed; service user is in group `gpio`; `gpiodetect` shows the header chip; `FAN_GPIO_CHIP` set accordingly | |
| B3 | Relay board polarity determined; `FAN_RELAY_ACTIVE_LOW` set; wiring `FAN_RELAY_WIRING` set | |
| B3a | 4-channel Songle board wired Vcc to pin 2 (5V), Gnd to pin 6, In1 to the NPN transistor's collector (base from GPIO17, pin 11, through 1k; never In1 straight to the GPIO); In2-In4 unconnected and dark | |
| B3b | GPIO17 HIGH clicks relay 1 on and LOW releases it fully (red LED dark), through the NPN transistor, `FAN_RELAY_ACTIVE_LOW=false` | |
| B3c | With relay 1 released (GPIO17 LOW), COM-NC is closed. If not, STOP and change the driver hardware | |
| B3d | NO/COM/NC terminal order confirmed with a meter; fans wired on COM + NC of relay 1 | |
| B4 | Fan commissioning steps 1-8 of `FAN_CONTROL.md` completed and recorded | |
| B5 | Heartbeat shows `thermal` in the dashboard/backend (once the backend stores it) | |

## C. Display and input
| # | Check | Result |
|---|---|---|
| C1 | 10" panel at 1280x800 native; no overscan; kiosk fills the screen with no scrollbars | |
| C2 | Keyboard works for every kiosk screen without a pointer; pointer hidden (non-touch panel) | |
| C3 | Browser zoom keys (Ctrl +/-/0), Ctrl+W, Alt+F4, F11, F5, Ctrl+L, Ctrl+Shift+I, the Menu/context-menu key and Ctrl+Alt+T / Ctrl+Alt+F-keys were tried: results recorded (see `KIOSK_OPERATIONS.md` section 6) | |
| C4 | Pull the network cable: offline page appears within ~1 minute after a browser restart; reconnect: kiosk returns on its own | |
| C5 | Kill Chromium (`pkill chromium`): it is back in about 15 s | |

## D. Printers and payment
| # | Check | Result |
|---|---|---|
| D1 | Both printers online in CUPS; test page printed from each queue | |
| D2 | One real print order end to end (small), including power-cycle of the Pi mid-job: the order lands in manual review, nothing is reprinted automatically | |
| D3 | Payment screen loads inside the kiosk URL allowlist (sdk/payments origins); one test payment completes | |

## E. Power and recovery
| # | Check | Result |
|---|---|---|
| E1 | Pull power and restore: kiosk, agent and fan return without anyone touching the unit | |
| E2 | SSH access works (admin key only) and the maintenance procedure in `KIOSK_OPERATIONS.md` works | |
| E3 | Time sync works (the agent's request signatures depend on the clock) | |
