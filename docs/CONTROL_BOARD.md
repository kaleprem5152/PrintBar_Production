# Control board (RP2040-Zero)

One custom PCB, on the Pi's USB port, reads the two temperature sensors and the paper sensor and drives the fan relay,
the flap servo and the Kyocera roller.

Status: the firmware file was run on an emulated RP2040 with simulated sensors, and the Pi agent was tested against the
same firmware logic. **Not yet run on the real board.** All temperatures, times and speeds below are starting values.

```text
print job -> Pi agent (board_link.py) --USB, once a second--> board --> flap, roller, fan relay
admin page <- heartbeat <- Pi agent <------- status --------- board <-- temperatures, paper, flap switch
```

## What it does

1. A print starts: the flap opens, and the files download meanwhile. The Pi waits at most 4 s for the flap, then prints
   in any case.
2. The flap is open: the roller starts, for Kyocera prints only (`BOARD_ROLLER_PRINTERS`). The flap opens for both
   printers (`BOARD_FLAP_PRINTERS`).
3. The print ends: the roller runs 8 s more, and the flap stays open.
4. The paper is taken: 5 s later the flap closes slowly. A hand or paper in the way opens it again.
5. If the sensor never saw the paper, the flap closes 3 minutes after the print and `no_paper_seen` is reported.

Fans run while a print is active, when the kiosk air reaches 35 C (off below 30), or when the printer probe reaches 45 C
(off below 40), and for 2 minutes after that. They also run when a sensor fails, and when the Pi, the agent, the USB
cable or the board fails (NC contact).

| If this happens | Then |
|---|---|
| Board missing or unplugged | Printing goes on. Fans run. Admin shows `control_board_offline` |
| Pi or agent stops during a print | Fans on; the roller runs 30 s more; the flap closes after the paper is taken |
| Paper sensor wire breaks | Reads as "paper": the flap stays open and `paper_sensor_stuck` is reported |
| The flap does not open (switch fitted) | `flap_not_open` is reported and printing goes on |

## Commands on the Pi

`sudo printbar board` lists them: `flash`, `status`, `watch`, `test`, `setup`, `cycle`, `on`, `off`. The agent is paused while
`flash`, `status`, `watch`, `test` or `setup` uses the board. Settings live in `/etc/printbar/printbar.env` (`BOARD_*`,
`FAN_*`; see `.env.example`); restart the agent after a change by hand.

## Pins and terminals

J numbers differ between board versions, so go by the printed name.

| Terminal | 1 | 2 | 3 | RP2040 pin |
|---|---|---|---|---|
| DS18B20 (printer) | 3.3V | data | GND | GP29 |
| DHT11 (air) | 3.3V | data | GND | GP28 |
| Relay | Vcc 5V | In1 | GND | GP3, HIGH = fans off |
| E18-D80NK | 5V | out | GND | GP6, LOW = paper |
| Flap switch | 3.3V | signal | | GP14, HIGH = open |
| Roller | motor + | motor - | | GP8 |
| Servo | signal | 5V | GND | GP15 |
| 5V 5A in | +5V | GND | | |

## Open points for the real hardware

- **Double-sided prints:** the printer pulls the sheet back in for side 2. If the roller already holds it by then, it
  jams. The roller must sit further out than the sheet comes on side 1. Measure before fixing the roller.
- The roller speed is not matched to the printer's.
- A new print starts even when the previous customer's paper is still in the tray.

## Firmware

Source: `control-board-firmware/`. `core/` holds all decisions and runs on any computer; `src/` is the hardware part.
`./build.sh` tests, builds and copies the file to `raspberry-pi-agent/board/printbar-board.uf2`. `cd emulator && npm ci &&
npm test` runs that file on an emulated chip. The USB text protocol is described in `core/src/proto.rs`.
