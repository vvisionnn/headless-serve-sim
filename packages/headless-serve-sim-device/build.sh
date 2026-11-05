#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

echo "Building headless-serve-sim-device (arm64)..."
cargo build --release --target aarch64-apple-darwin

mkdir -p bin
cp target/aarch64-apple-darwin/release/headless-serve-sim-device bin/headless-serve-sim-device
# Re-sign after copy so the kernel will exec the relocated binary.
codesign -s - -f bin/headless-serve-sim-device 2>/dev/null

echo "Built: bin/headless-serve-sim-device"
file bin/headless-serve-sim-device
