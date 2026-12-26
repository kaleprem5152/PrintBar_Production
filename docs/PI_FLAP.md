# Flap moved by the Pi itself

For a kiosk without the control board ([CONTROL_BOARD.md](CONTROL_BOARD.md)): one 180-degree servo (MG90S) connected to
the Raspberry Pi 5. Code: `raspberry-pi-agent/pi_flap.py`.

Status: tested with a stand-in for the PWM files. **Not yet run by the agent on the real kiosk.** The servo, the wiring
and the same PWM method were tried there by hand with a script.

## Wiring

| Servo wire | Goes to |
|---|---|
| orange (signal) | Pi pin 32 (GPIO12) |
| red | external 5 V supply + only, never the Pi |
| brown | external supply GND **and** Pi pin 34 (GND) |

## What it does

1. The customer presses "Continue to print" on the kiosk (the PIN alone starts nothing). The job is claimed and its printer chosen (Kyocera or Canon): the flap opens in about 2 s, while the files download. Printing waits
   at most 5 s for it.
2. It stays open until the last file of the order is out, however long that takes. That includes a printer that has
   stopped for paper: the flap stays open until the job ends, or until the agent gives it up after 30 minutes.
3. `FLAP_CLOSE_SECONDS` (6) after that it closes. A job that comes in that time keeps it open; one that comes while it
   closes opens it again.
4. When it is closed the servo signal is switched off.

A servo that does not work never stops a print: the reason is in `printbar logs agent`. There is no paper sensor, so the
flap also closes on paper that is still in the tray, and it cannot notice a hand.

## Setting up

```bash
sudo python3 ~/flap2.py set      # only to choose the closed and open position again; saves ~/flap2.json
sudo printbar flap on            # takes the positions from there and restarts the agent
sudo printbar flap test          # opens, waits 5 s, closes, without printing
```

`sudo printbar flap off` stops using it. The settings are `FLAP_*` in `/etc/printbar/printbar.env`; restart the agent
after a change by hand. With `BOARD_ENABLED=true` they are ignored and the control board moves the flap.

The PWM overlay is loaded by a root step in `printbar-agent.service` at every start of the agent, so `config.txt` needs
no change.
