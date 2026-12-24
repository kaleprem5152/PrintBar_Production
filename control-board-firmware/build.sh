#!/usr/bin/env bash
# Tests the logic, builds the firmware and puts it where the Pi agent ships it.
# Needs Rust (https://rustup.rs) with: rustup target add thumbv6m-none-eabi
set -euo pipefail
cd "$(dirname "$0")"
cargo test --locked -q -p board-core
cargo build --locked --release --target thumbv6m-none-eabi
mkdir -p ../raspberry-pi-agent/board
python3 uf2.py target/thumbv6m-none-eabi/release/printbar-board ../raspberry-pi-agent/board/printbar-board.uf2
