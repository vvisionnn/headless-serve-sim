# Real iPhones and iPads

A connected device is driven like a simulator. Its helper is a Rust binary embedded in the CLI; it talks to the device over CoreDevice's tunnel and serves the same endpoints as a simulator's helper.

## Requirements

- The device is paired with this Mac (trusted), has Developer Mode on, and is unlocked.
- USB is preferred. A device paired over the network is used when no cable is attached (untested).
- Xcode is installed: apps, settings, location, the clipboard and crash logs go through `xcrun devicectl`.
- Nothing is installed on the device.

## Starting

```sh
headless-serve-sim "Andy’s iPad"          # preview + helper, by name or UDID
headless-serve-sim --detach <UDID>        # helper only
```

A physical UDID looks like `00008112-0001193E21FB401E`, unlike a simulator's five-group UUID. The state file is the same: `$TMPDIR/headless-serve-sim/server-<UDID>.json`; its `streamUrl` is `/stream.avcc` (HEVC only).

## What works

| Command or endpoint | On a device |
|---|---|
| `tap`, `gesture`, `button`, `type`, `rotate` | Yes, through the helper's `/ws`. |
| `screenshot` | PNG only (no `--type`, `--display`, `--mask`), from the helper's `/screenshot`, about 2.5 s. |
| `<helper>/ax` | Yes, same shape as a simulator's, plus `pid` on the root. Frames are in interface points. |
| `<helper>/config` | `orientation`, `interfaceOrientation`, `contentRotation` (the turn that shows the stream upright) and `physical: true`. |
| `<helper>/record/start?path=…`, `/record/stop` | MP4 (HEVC) of the screen, upright. |
| `ui`, `permissions`, `status-bar`, `defaults`, `app-actions`, `document`, `camera`, `motion`, `ca-debug`, `memory-warning` | No: these are simulator tools. Use the MCP tools for appearance, text size, VoiceOver, location, the clipboard and apps. |

## The MCP server

`headless-serve-sim mcp` is the easiest way for an agent to use a device. Its tools take coordinates in screen points, as in `list_elements` and `take_screenshot`, and it picks the device when only one is in use.

`build_and_run` signs with an Apple development team. If none is set it returns the teams signed in to Xcode: **ask the user which one to use**, then call it again with `team`. The team is remembered in `~/.config/headless-serve-sim/config.json`.

## Timing

- `take_screenshot` and taps at points need only the screen size, which is kept after the first tree and turned with the interface: a screenshot takes about 1.3 s whatever accessibility is doing.
- Accessibility is slow on a device: about 1–2 s for a first read, 2–7 s after input changes the screen, instant when nothing changed. Prefer one `list_elements` per screen and act on its refs.
- After a tap that opens an app, the device's accessibility service sometimes stops answering. The helper notices (silence for 1.5 s) and restarts the service, which costs about 1.5 s. `[ax] the accessibility service is not answering; restarting it` in the helper log is expected.
- The screen stream sends nothing while the screen is still; a viewer sees the last frame.
- Rotation through `rotate` takes about 0.1 s. The helper follows rotations made any other way within a second while the device is in use.

## Agent habits

- After `press_button` home (or lock, Siri, the app switcher) the tool waits for the system transition; other actions settle for 250 ms. Read the screen with `wait_for` before acting on something an action just opened.
- `get_foreground_app` reports SpringBoard when the home screen or a system alert covers the app; it says so, and `list_elements` shows which.
- Element names match exactly, then by prefix, then as whole words in short labels, never as a word inside a sentence of text.
- `scroll_to` scrolls the column the element is in; in a split view (Settings on iPad) it tries each column in turn and stops when scrolling changes nothing.

## Limitations

- The iOS 27 simulator does not let home-screen icons be rearranged: not with `drag`, and not with a mouse in Device Hub. Drags inside apps work.
- `get_clipboard` cannot read something copied on another device (Universal Clipboard); iOS refuses, and the tool says so.

- Accessibility text sizes need *Larger Accessibility Sizes* switched on on the device.
- No camera injection, status-bar override, push simulation or Duo hinge.
- Do not send requests to the device's accessibility service yourself (`processDataFromHost:`): asking it for a tree crashes `axauditd`.
