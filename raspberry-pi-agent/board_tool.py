#!/usr/bin/env python3
"""
Hands-on tool for the control board. Normally started by `sudo printbar board ...`, which stops the agent first,
because only one program can use the board's USB port.

    board_tool.py status            one reading of everything
    board_tool.py watch             the same, live, until Ctrl+C
    board_tool.py test              step by step: sensors, paper sensor, fan relay, roller
    board_tool.py setup --out FILE  find the flap's open and closed angle; writes KEY=VALUE lines to FILE
    board_tool.py boot              restart the board into its USB update mode
"""
from __future__ import annotations

import argparse
import os
import select
import sys
import time
from typing import Any, Callable, Dict, List, Optional

from board_link import BoardError, BoardPort, deg_to_us, find_port


def show(s: Dict[str, Any]) -> str:
    def temp(key: str) -> str:
        v = s.get(f"{key}_c")
        return f"{v:.1f} C" if isinstance(v, (int, float)) else f"no reading ({s.get(f'{key}_c_err')})"
    rh = f", {s['air_rh']} %" if s.get("air_rh") is not None else ""
    return (f"printer {temp('printer')} | air {temp('air')}{rh} | paper {'YES' if s.get('paper') else 'no'} | "
            f"switch {'open' if s.get('switch') else '-'} | fans {'ON' if s.get('fan') else 'off'} | "
            f"roller {s.get('roller')}% | servo {s.get('servo') or 'no signal'}"
            + (f" | faults: {', '.join(s['faults'])}" if s.get("faults") else ""))


class Bench:
    def __init__(self, port: BoardPort, ask: Callable[[str], str] = input, say: Callable[[str], None] = print,
                 sleep: Callable[[float], None] = time.sleep):
        self.port, self.ask, self.say, self.sleep = port, ask, say, sleep
        self.results: List[tuple] = []

    def send(self, line: str) -> Dict[str, Any]:
        r = self.port.ask(line)
        if r.get("err"):
            raise BoardError(f"the board refused '{line}': {r['err']}")
        return r

    def yes(self, question: str) -> bool:
        return self.ask(f"  {question} [y/n] ").strip().lower().startswith("y")

    def result(self, name: str, ok: Optional[bool], hint: str = "") -> None:
        self.results.append((name, ok))
        self.say(f"  {'SKIP' if ok is None else 'PASS' if ok else 'FAIL'}  {name}" + (f"\n        {hint}" if hint and ok is False else ""))

    def wait_for(self, key: str, value: int, seconds: float) -> bool:
        for _ in range(int(seconds / 0.2)):
            if self.send("status").get(key) == value:
                return True
            self.sleep(0.2)
        return False

    # ------------------------------------------------------------ the guided test
    def sensors(self) -> None:
        self.say("\n1. Temperature sensors")
        s: Dict[str, Any] = {}
        for _ in range(16):                      # the DHT11 may miss a few readings
            s = self.send("status")
            if s.get("printer_c") is not None and s.get("air_c") is not None:
                break
            self.sleep(0.5)
        self.say("  " + show(s))
        for key, name, term in (("printer", "DS18B20 (printer)", "DS18B20"), ("air", "DHT11 (air)", "DHT11")):
            v = s.get(f"{key}_c")
            self.result(name, v is not None and 5 <= v <= 60,
                        f"Check the {term} terminal: 1 = 3.3V, 2 = data, 3 = GND. The board says: {s.get(f'{key}_c_err')}")

    def paper(self) -> None:
        self.say("\n2. Paper sensor (E18-D80NK)")
        if self.send("status").get("paper"):
            self.say("  It sees something now. Clear the space in front of it (10 s)...")
            if not self.wait_for("paper", 0, 10):
                self.result("Paper sensor", False, "Always 'paper': a loose wire also reads as paper. Check brown = 5V, black = OUT, "
                            "blue = GND, or turn the screw on the sensor to shorten its range.")
                return
        self.say("  Hold a sheet of paper in front of it (15 s)...")
        self.result("Paper sensor", self.wait_for("paper", 1, 15),
                    "It never saw the paper. Its own light must go on; turn the screw on the sensor to lengthen its range.")

    def relay(self) -> None:
        self.say("\n3. Fan relay")
        s = self.send("test fan=0")
        self.sleep(0.3)
        s = self.send("status")
        if s.get("fan"):
            self.result("Fan relay", False, "The board keeps the fans on because a sensor reads 55 C or more.")
            return
        ok = self.yes("Did the relay click (and the fans stop, if they are connected)?")
        self.send("test end")
        self.sleep(0.3)
        ok = ok and self.yes("Did it click back (fans running again)?")
        self.result("Fan relay", ok, "Check the relay terminal: 1 = Vcc, 2 = In1, 3 = Gnd. The fans go on COM and NC.")

    def roller(self) -> None:
        self.say("\n4. Roller (needs the 5V 5A supply on J8). Keep fingers and hair away.")
        if not self.yes("Is the roller motor connected and free to turn?"):
            self.result("Roller", None)
            return
        self.send("test roller=1")
        self.sleep(3)
        self.send("test end")
        if not self.yes("Did it turn for about 3 seconds?"):
            self.result("Roller", False, "Check the 5V 5A supply, its fuse, and the two motor wires on J7.")
            return
        self.result("Roller", self.yes("Did it push OUT of the printer, towards the flap?"),
                    "Swap the two motor wires on J7, then test again.")

    def run(self) -> bool:
        self.sensors()
        self.paper()
        self.relay()
        self.roller()
        bad = [n for n, ok in self.results if ok is False]
        self.say("\nResult: " + (f"{len(bad)} to fix: {', '.join(bad)}" if bad else "everything tested works."))
        return not bad

    # ------------------------------------------------------------ flap angles
    def flap(self, read_key: Callable[[float], Optional[str]]) -> Dict[str, str]:
        """Returns the settings, or {} when the user gives up."""
        self.say("\nFlap setup (needs the 5V 5A supply on J8)\n"
                 "  First take the servo arm OFF the servo, or take the flap off, so that nothing can break.")
        if not self.yes("Is the flap or the arm off?"):
            return {}
        deg = 90.0
        saved: Dict[str, float] = {}
        self.send(f"test servo={deg_to_us(deg)}")
        self.say("  The servo is now at its middle (90). Fit the arm and flap so that the flap is HALF OPEN.\n"
                 "  Then type a command and press Enter:\n"
                 "     +  -     move 2 degrees          ++  --   move 10 degrees\n"
                 "     o        save this as OPEN       c        save this as CLOSED\n"
                 "     d        done                    q        give up, change nothing\n"
                 "  Stop before the flap or the servo pushes against anything: a servo that hums is being forced.")
        moves = {"+": 2, "-": -2, "++": 10, "--": -10}
        while True:
            key = read_key(3.0)
            if key is not None:
                key = key.strip().lower()
                if key in moves:
                    deg = min(180.0, max(0.0, deg + moves[key]))
                elif key in ("o", "c"):
                    saved[key] = deg
                    self.say(f"  saved {'OPEN' if key == 'o' else 'CLOSED'} = {deg:.0f}")
                elif key == "q":
                    self.send("test end")
                    return {}
                elif key == "d":
                    if len(saved) < 2:
                        self.say("  Save both positions first (o and c).")
                    elif abs(saved["o"] - saved["c"]) < 10:
                        self.say("  Open and closed are nearly the same. Save them again.")
                    else:
                        break
                elif key:
                    self.say("  Use + - ++ -- o c d q")
                self.say(f"  angle {deg:.0f}")
            self.send(f"test servo={deg_to_us(deg)}")       # repeated, or the board ends the test after 10 s
        out = {"BOARD_FLAP_OPEN_DEG": f"{saved['o']:.0f}", "BOARD_FLAP_CLOSED_DEG": f"{saved['c']:.0f}", "BOARD_FLAP_SWITCH": "false"}
        self.send(f"test servo={deg_to_us(saved['o'])}")
        if self.yes("Is the small flap-open switch fitted?"):
            for _ in range(15):
                s = self.send(f"test servo={deg_to_us(saved['o'])}")
                if s.get("switch"):
                    out["BOARD_FLAP_SWITCH"] = "true"
                    break
                self.sleep(0.2)
            self.say("  The switch works." if out["BOARD_FLAP_SWITCH"] == "true"
                     else "  The switch does not close at this open position, so it stays unused. Adjust it and run setup again.")
        self.send("test end")
        return out


def read_line(timeout: float) -> Optional[str]:
    ready, _, _ = select.select([sys.stdin], [], [], timeout)
    if not ready:
        return None
    line = sys.stdin.readline()
    return line if line else "q"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=("status", "watch", "test", "setup", "boot"))
    ap.add_argument("--out")
    ap.add_argument("--port", default=os.getenv("BOARD_PORT", ""))
    a = ap.parse_args()
    port = None
    try:
        port = BoardPort(find_port(a.port))
        bench = Bench(port)
        first = bench.send("status")
        if a.action == "boot":
            try:
                port.ask("boot")
            except BoardError:
                pass                                        # it restarts instead of answering
            return 0
        print(f"Control board found, firmware {first.get('fw')}")
        if a.action == "status":
            time.sleep(0 if first.get("up", 0) > 8000 else 8)
            print(show(bench.send("status")))
        elif a.action == "watch":
            while True:
                print(show(bench.send("status")), flush=True)
                time.sleep(1)
        elif a.action == "test":
            return 0 if bench.run() else 1
        else:
            settings = bench.flap(read_line)
            if not settings:
                print("Nothing changed.")
                return 3
            with open(a.out, "w", encoding="ascii") as fh:
                fh.writelines(f"{k}={v}\n" for k, v in settings.items())
        return 0
    except BoardError as exc:
        print(f"Control board: {exc}")
        return 2
    except KeyboardInterrupt:
        print()
        return 130
    finally:
        if port is not None:
            if a.action in ("test", "setup"):
                try:
                    port.ask("test end")
                except BoardError:
                    pass
            port.close()


if __name__ == "__main__":
    sys.exit(main())
