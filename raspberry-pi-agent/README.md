# PrintBar Raspberry Pi agent

Print daemon, installer, CLI and update/rollback tooling for a PrintBar kiosk (Raspberry Pi 5,
Raspberry Pi OS 64-bit Bookworm, one Kyocera B&W printer and one Canon colour printer).

Everything marked **UNVERIFIED** depends on real hardware (CUPS, printers, raspi-config, Chromium on
the Pi desktop, polkit) and has only been checked statically (`bash -n`) and with mock-based unit
tests. Run the checklist at the end on a real Pi before relying on it.

## Layout on the Pi

| Path | Purpose |
|---|---|
| `/opt/printbar/releases/<ver>/` | one directory per release, each with its own venv |
| `/opt/printbar/current`, `previous` | atomic symlinks; `previous` is the rollback target |
| `/etc/printbar/printbar.env` | secrets and agent settings, **0600 root:root** (read by systemd as root) |
| `/etc/printbar/kiosk.env` | non-secret kiosk settings (readable by the kiosk user) |
| `/etc/printbar/update.env` | `PRINTBAR_RELEASE_BASE_URL` for `printbar update` |
| `/var/lib/printbar/` | `agent.db` (SQLite), `agent.state.json`, `drain` flag |
| `/run/printbar/jobs/` | customer documents (tmpfs, gone on stop/reboot) |
| `/var/log/printbar/`, `/var/backups/printbar/` | install/update logs, update backups |

Queue names are `PRINTBAR_KYOCERA` and `PRINTBAR_CANON`. Legacy `printbar-kyocera` / `printbar-canon`
queues are still accepted by the agent.

## Fresh install

1. An admin creates a device in the dashboard and issues a **pairing code** (single use).
2. Flash Raspberry Pi OS (64-bit, desktop), log in as the kiosk user, connect network and printers.
3. Obtain the release (`printbar-pi-<ver>.tar.gz` from your release host, or copy it by USB) and unpack:
   `tar -xzf printbar-pi-<ver>.tar.gz && cd printbar-pi-<ver>`
4. Run:
   ```bash
   sudo ./install.sh --server https://YOUR-PRINTBAR-HOST --pairing-code ABCD-EFGH-JKLM \
        --kyocera-ip 192.168.1.101 --canon-ip 192.168.1.102
   ```
   `sudo` strips exported variables: to use the environment, write `sudo PRINTBAR_PAIRING_CODE=... ./install.sh ...`.
   The printer IPs are optional (discovery is attempted; a missing printer is a warning). The pairing
   code can also come from `PRINTBAR_PAIRING_CODE` or an interactive prompt. If pairing fails the
   installer stops with the reason. It never invents a secret.
5. `printbar status` and `sudo printbar diagnose`. Reboot once and confirm the kiosk comes back.

   Printers that accept secure IPP only (Kyocera PA3500x: port 631 redirects to https) are set up as
   `ipps://IP:443/ipp/print` automatically. If the printer hangs with TLS 1.3, setup adds
   `SSLOptions MaxTLS1.2` to `/etc/cups/client.conf` and `/etc/cups/cupsd.conf`. The Kyocera queue takes
   paper from the main tray. On the printer, keep IPP, IPP over TLS and HTTPS on.

The installer is idempotent: re-running it keeps credentials, config and the database. Known limitation:
re-running `install.sh` or `printbar repair` does not drain first (CUPS restart, queue changes and the agent
restart can interrupt an active print): run them when no job is printing. On a legacy install
(`/opt/printbar/agent`) run the new `install.sh` with a pairing code; the old `/opt/printbar/agent` and
`/opt/printbar/venv` are left behind and can be deleted after a healthy start.

## Environment variables

### Agent (`/etc/printbar/printbar.env`)

| Name | Purpose | Required | Example |
|---|---|---|---|
| `CLOUD_API_URL` | backend URL (written by pairing) | yes | `https://printbar.example.com` |
| `DEVICE_ID` | device id chosen by the admin (written by pairing) | yes | `PB-K01` |
| `DEVICE_AUTH_SECRET` | per-device secret (written by pairing, never by hand) | yes | (hidden) |
| `PRINTBAR_AUTH_VERSION` | `2` = per-device pairing auth | yes | `2` |
| `KYOCERA_QUEUE`, `CANON_QUEUE` | CUPS queue names | no | `PRINTBAR_KYOCERA` |
| `KYOCERA_IP`, `CANON_IP` | printer addresses used by setup; at run time the address in the CUPS queue counts | no | `192.168.1.101` |
| `KYOCERA_PORT`, `CANON_PORT` | raw port for reachability checks | no | `9100` |
| `POLL_INTERVAL_SECONDS`, `HEARTBEAT_INTERVAL_SECONDS`, `COMMAND_POLL_INTERVAL` | loop timing | no | `3`, `30`, `10` |
| `JOB_WAIT_SECONDS` | how long the cloud may hold the job request open; it answers at once when a PIN is accepted (1-25). `POLL_INTERVAL_SECONDS` only applies while that is unavailable | no | `20` |
| `SHUTDOWN_JOB_WAIT_SECONDS` | wait for an active print on SIGTERM | no | `600` |
| `OUTBOX_PARK_AFTER` | tries before a backend-rejected outbox event is parked | no | `5` |
| `HISTORY_RETENTION_DAYS` | SQLite history retention | no | `30` |
| `LOCAL_DATA_DIR`, `DOCUMENT_STORAGE_DIR` | data and job directories | no | `/var/lib/printbar`, `/run/printbar/jobs` |
| `PRODUCTION_MODE` | strict validation; missing printers/pairing run DEGRADED, never crash-loop | no | `true` |
| `LOG_LEVEL` | logging level | no | `INFO` |

### Fan automation (`/etc/printbar/printbar.env`, all optional; details in `docs/FAN_CONTROL.md`)

Invalid values never stop the agent: the default is used and a `config_warning` line is logged.

| Name | Purpose | Default | Valid range |
|---|---|---|---|
| `FAN_CONTROL_ENABLED` | drive the relay (off until commissioned; telemetry still reports `fan_control_disabled`) | `false` | true/false |
| `FAN_GPIO_BACKEND` | `lgpio` (Pi 5) or `fake` (tests; refused in `PRODUCTION_MODE`) | `lgpio` | lgpio, fake |
| `FAN_GPIO_CHIP` | gpiochip of the 40-pin header (UNVERIFIED: `0` on current kernels, `4` on some Pi 5 kernels) | `0` | 0-15 |
| `FAN_GPIO_PIN` | BCM pin of the relay input | `17` | 2-27 |
| `FAN_RELAY_ACTIVE_LOW` | relay board energises on a LOW input (the kiosk's 4-channel Songle board is low-level trigger; verify in commissioning) | `true` | true/false |
| `FAN_RELAY_WIRING` | `nc` = fans run when relay de-energised (fail-safe), `no` = fans run when energised | `nc` | nc, no |
| `FAN_TEMP_SOURCE` | control input: `ds18b20` = cabinet-air probe on GPIO4 (install.sh enables 1-Wire), `cpu` = Pi CPU thermal zone (old behaviour) | `ds18b20` | ds18b20, cpu |
| `FAN_DS18B20_ID` | id of the cabinet probe (`ls /sys/bus/w1/devices`); empty = auto-detect, which requires exactly one probe | empty | `28-` + 12 hex |
| `FAN_ON_TEMP_C` / `FAN_OFF_TEMP_C` | ON at/above, OFF only below; ON must exceed OFF by 2 C or both reset. Cabinet defaults are PROVISIONAL, tune after the heat test | `35` / `30` (ds18b20), `65` / `55` (cpu) | 20-85 |
| `FAN_CPU_ON_TEMP_C` | ds18b20 mode only: fans also run at/above this CPU temperature (backup demand) | `70` | 50-85 |
| `FAN_COOLDOWN_SECONDS` | minimum time with no ON-demand before the fan may stop | `120` | 0-3600 |
| `FAN_CONTROL_INTERVAL_SECONDS` | control loop period | `5` | 1-60 |
| `FAN_OVERRIDE_MAX_SECONDS` | cap for a manual override (it always expires) | `1800` | 30-3600 |
| `FAN_TEMP_SENSOR_PATH` | CPU sysfs thermal zone (control input in cpu mode, reported as `cpuTempC` in both) | `/sys/class/thermal/thermal_zone0/temp` | path |

Remote commands (admin command channel): `fan_override` with payload `{"state":"on"|"off","seconds":N}` (or `"minutes"`),
and `fan_auto`. An OFF override is cancelled at once by an active print job, a control temperature at or above
`FAN_ON_TEMP_C`, a CPU at or above `FAN_CPU_ON_TEMP_C` (ds18b20 mode) or a failed/untrusted temperature read.

#### Heartbeat `thermal` object

Sent as a top-level `thermal` key in both `POST /api/device/heartbeat` and `POST /api/agent/heartbeat`
(existing keys are unchanged):

```json
"thermal": {
  "cpuTempC": 48.3,               // number | null: ALWAYS the Pi CPU (null when unreadable)
  "cabinetTempC": 29.4,           // number | null: ALWAYS the DS18B20 cabinet probe (null in cpu mode or on a probe fault)
  "tempSource": "cabinet_ds18b20",// "cabinet_ds18b20" | "cpu": which input the fans follow
  "fanState": "on",               // "on" | "off" | "unknown" (unknown: relay unreachable, disabled, or released)
  "controlMode": "auto",          // "auto" | "override"
  "lastTransitionAt": "2026-01-01T00:03:20.000Z",  // ISO UTC | null
  "lastTransitionReason": "temp_high",             // string | null
  "activeJob": false,             // boolean (not the order id; the top-level `activeJob` string is unchanged)
  "fault": null,                  // null or comma-joined codes, see below
  "telemetryAt": "2026-01-01T00:03:25.000Z"
}
```

Fault codes: `temp_read_failed` (cpu mode, fan forced ON); cabinet probe faults, each forcing the fan ON:
`cabinet_sensor_missing` (no probe / 1-Wire off / configured id absent), `cabinet_sensor_ambiguous` (several probes and no
`FAN_DS18B20_ID`), `cabinet_sensor_crc`, `cabinet_sensor_malformed`, `cabinet_sensor_disconnected` (all-zero scratchpad),
`cabinet_sensor_power_on_value` (85.000 C reset value), `cabinet_sensor_out_of_range` (outside -10..80 C),
`cabinet_sensor_timeout` (no answer in 3 s), `cabinet_sensor_read_error`; `cpu_temp_read_failed` (ds18b20 mode, reported
only); `gpio_unavailable`, `gpio_write_failed` (relay unreachable or read-back
mismatch; print path unaffected), `fan_control_disabled`, `fake_backend_in_production`, `controller_stalled`,
`controller_error`, `telemetry_error`. Transition reasons: `startup_safe_default`, `print_job_active`, `temp_high`,
`cpu_temp_high`, `temp_read_failed`, `idle_and_cool`, `override_on`, `override_off`, `gpio_recovered`, `shutdown_safe_on`.
The same object is written to the local state file (`agent.state.json`) so a fault is visible even while DEGRADED.

### Kiosk browser (`/etc/printbar/kiosk.env`, installer environment)

| Name | Purpose | Default |
|---|---|---|
| `KIOSK_OFFLINE_RETRY_SECONDS` | how long the offline page shows before the kiosk re-mints and retries | `30` |
| `KIOSK_WAIT_DISPLAY_SECONDS`, `KIOSK_MAX_TOKEN_AGE_SECONDS` | display wait / token staleness | `180`, `25` |
| `KIOSK_EXTRA_FLAGS` | extra Chromium flags (admin only; file is root-owned) | empty |
| `PB_KIOSK_EXTRA_ORIGINS` (installer env) | extra `https://host[:port]` origins added to the Chromium URL allowlist | empty |

Screen: `sudo printbar screen desktop` opens the Pi desktop for maintenance, `sudo printbar screen kiosk` goes back.

Maintenance flag: `/etc/printbar/kiosk-maintenance` (see `docs/KIOSK_OPERATIONS.md`).

### Installer (`install.sh` flags or environment)

| Name / flag | Purpose | Required | Example |
|---|---|---|---|
| `--server` / `PRINTBAR_SERVER_URL` | backend URL, no default | yes (unless already paired) | `https://printbar.example.com` |
| `--pairing-code` / `PRINTBAR_PAIRING_CODE` | admin-issued single-use code (prompted if absent) | yes (unless already paired or `--skip-pairing`) | `ABCD-EFGH-JKLM` |
| `--kiosk-user` / `KIOSK_USER` | desktop user running the kiosk (default: `$SUDO_USER`, else `pi`) | no | `pi` |
| `--kyocera-ip`, `--canon-ip` | printer addresses | no | `192.168.1.101` |
| `--skip-kiosk`, `--skip-printers`, `--skip-pairing` | skip a stage | no | |
| `--allow-insecure` | pair over plain http (LAN test only) | no | |
| `PRINTBAR_RELEASE_BASE_URL` | stored in `update.env` for updates | no | `https://releases.example.com/printbar` |

### Updater (`upgrade.sh` / `printbar update`)

`PRINTBAR_RELEASE_BASE_URL` (required, no default; or `--base-url`), `PRINTBAR_DRAIN_WAIT_SECONDS`
(default 900), `PRINTBAR_ALLOW_INSECURE_UPDATE=1` (LAN test only).

## CLI (`/usr/local/bin/printbar`)

`status [--json]`, `diagnose [--raw]`, `printers [--json|--raw]`, `restart`, `logs [agent|kiosk|cups|update|install] [-f] [-n N]`,
`update`, `repair [--requeue-parked]`, `test-print`, `flap on|off|test` (`docs/PI_FLAP.md`), `pair CODE --server URL`, `version`.

## Updating and rolling back

```bash
sudo printbar update --check          # compare installed and latest
sudo printbar update                  # latest;  --version 4.3.0 for a specific one
sudo printbar update --local-tarball ./printbar-pi-4.3.0.tar.gz --sha256 <hex>   # offline
```

Sequence: download, **SHA-256 verify (mismatch aborts)**, archive safety check, build the new venv
beside the running one, back up config and SQLite, **drain** (stop claiming; wait for the active job,
abandon the update untouched if it does not finish), stop the agent (outbox flushed), migrate the
database, flip `current`, re-render units, start, **health check**. Any failure rolls back to the
previous release automatically; the database is restored only if the migration itself failed.
Credentials and unacknowledged outbox events are never deleted. `SHA256SUMS` from the same host proves
integrity, not authenticity: use HTTPS and a host you control.

Build a release (maintainers): `release/build-release.sh` creates `printbar-pi-<ver>.tar.gz`,
`SHA256SUMS` and `LATEST` in `release/out/`. Bump `VERSION` first.

## Print safety rules (agent)

- While a job prints, the agent also asks the printer itself (`printer_job.py`, IPP printers only). A clean finish of
  every page there completes the order at once; CUPS notices the same thing up to 8 s later and stays the fallback.
  The log line `Timing <order>: ... out after ...s (told by the printer|CUPS)` shows which one answered.
- Progress is reported only from measured CUPS/IPP counters; no invented percentages. Completion
  needs either the printer's own clean finish (above) or the CUPS job reaching `completed`. CUPS
  impression counters count pages sent through the filter, not paper physically ejected (documented limit).
- B&W goes to Kyocera, colour to Canon. B&W may fall back to Canon only **before** printing started.
  An uncertain or partly printed job is never resubmitted: it goes to manual review.
- Failures before any print command was accepted use the pre-print refund contract below.
- Printer status uses lpstat, IPP (ipptool or raw), TCP 631/9100 and lsusb. A queue that exists is not
  "ready". Measured paper and estimated paper are reported separately.
- When a printer gets a new IP address, the agent finds it again within about a minute and updates its queue
  (`printer_finder.py`): first by mDNS, then by trying every address of the kiosk's own /24 network. It
  recognises the machine by its UUID or serial number and never moves a queue whose job has
  already reached the printer. When the other
  printer answers at the address, the queue is `offline`, never `ready`. Log:
  `printbar logs agent | grep moved`. A DHCP reservation in the router
  is still recommended.
- CUPS pauses a queue for good when the certificate at an `ipps://` address changes. The agent opens it again when its own
  printer answers there; `cups-printbar.conf` makes CUPS forget stored certificates at each start.

### Pre-print failure event (auto-refund contract)

`POST /api/device/jobs/{orderId}?action=fail` with `manualReview:false`, `pagesPrinted:0`,
`reason:"PRE_PRINT_FAILURE:<code>: <detail>"`, `failureStage:"pre_print"`, `failureCode:<code>` and
`attemptId` only when it is a real backend attempt (never an `ATT-LOC-` id). Codes: `invalid_settings`,
`printers_unavailable`, `printer_unavailable`, `download_failed`, `attempt_unavailable`,
`submit_rejected`. The reason never contains "uncertain" or "manual_review". The backend's existing
fail handler already refunds this case; the extra fields are optional.

## Real-Pi verification checklist (all UNVERIFIED until done)

1. `sudo ./install.sh ...` completes on a clean Bookworm image; re-run it: no errors, same credentials.
2. `printbar status` shows agent active, version, both printers with a state (not just "queue exists").
3. Unplug a printer: state becomes offline/unavailable within about 2 minutes; agent stays running.
4. Open the Canon paper tray / remove paper: `paper-out`/`low-paper` appears, or "unknown" if the
   printer does not report trays (then only the estimate is shown).
5. Print a multi-page job: dashboard progress follows `job-impressions-completed`; check what these
   printers actually report with `printbar printers --raw`.
6. Cancel a job mid-print from the dashboard; stop the agent mid-print (`systemctl stop`): job is
   flagged, CUPS job cancelled, no duplicate print after restart.
7. Pull the network cable during a print; plug back: outbox drains, no duplicate completion.
8. Power-cycle the Pi mid-print: on boot, leftover `/run/printbar/jobs` is empty, job goes to manual review.
9. Kill Chromium (`pkill chromium`): kiosk returns within about 15 s. Reboot: kiosk returns by itself
   (needs desktop autologin: `raspi-config` B4).
10. `sudo -u printbar systemctl restart cups` works (polkit rule); dashboard "restart print service" works.
11. `sudo printbar update` to a newer test release; then a deliberately broken release must roll back.
12. Print a 2-up job and a portrait file set to Landscape: both must come out whole (nothing cut off). The server sends
    finished upright A4 sheets, so the agent always prints "portrait" (see `src/lib/server/imposition.ts`).
13. `systemctl show printbar-agent -p WatchdogUSec`; freeze the main loop in a test and confirm restart.
14. Cooling: after the reboot that follows install, `sudo printbar diagnose` section "Cooling" shows one DS18B20 and a
    plausible cabinet temperature. Then follow `docs/FAN_CONTROL.md` section 5 before setting `FAN_CONTROL_ENABLED=true`.

## Tests

Install dev dependencies (`pip install -r requirements-dev.txt`) and run `pytest tests`. The stdlib-only
suites run without pytest: `python -m unittest tests.test_hardening tests.test_scripts tests.test_pair`
(run from `raspberry-pi-agent/`), plus the fan/kiosk suites `test_thermal_controller`, `test_cabinet_sensor`, `test_lane_a_agent`
and `test_lane_a_kiosk` (run from inside `tests/`, e.g. `python -m unittest test_thermal_controller`).
`tests/test_scripts.py` runs the real shell scripts with bash (SHA mismatch, missing URL,
unsafe archive, syntax). Systemd, CUPS and hardware paths are not covered by tests.
