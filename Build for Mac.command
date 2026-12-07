#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

if [[ "$(uname -s)" != Darwin ]]; then
  echo "Open this builder on a Mac."
  exit 1
fi
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! xcrun --sdk macosx --show-sdk-path >/dev/null 2>&1; then
  echo "Install Apple's Command Line Tools with xcode-select --install, then reopen this builder."
  exit 1
fi
if ! command -v npm >/dev/null || ! command -v rustup >/dev/null; then
  echo "Install Node.js LTS from https://nodejs.org and Rust from https://rustup.rs, then reopen this builder."
  exit 1
fi

rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm ci
npm run build:mac -- -- --locked

bundle="$(cargo metadata --manifest-path src-tauri/Cargo.toml --locked --no-deps --format-version 1 | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).target_directory')/universal-apple-darwin/release/bundle"
app="$bundle/macos/DCLScape.app"
executable="$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$app/Contents/Info.plist")"
lipo -verify_arch arm64 x86_64 "$app/Contents/MacOS/$executable"
codesign --verify --deep --strict "$app"
images=("$bundle"/dmg/*.dmg)
hdiutil verify "${images[0]}"
echo "Built ${images[0]}"
open -R "${images[0]}"
