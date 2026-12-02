# Computer Use Guide (Linux Support & Queued Executor Architecture)

OpenKatsura supports desktop GUI inspection and control through a global **Computer Use** capability (off by default in **Settings → Experiments → Computer Use**) powered by platform-native providers:

- **macOS**: `macos:cua` (Accessibility + Screen Recording permissions)
- **Windows**: `windows:uia` (UI Automation + desktop capture)
- **Linux**: `linux:atspi` (AT-SPI2 accessibility tree + semantic actions, Wayland/X11 screenshots, and optional Wayland Portal / X11 keyboard input injection)

---

## 1. Architecture: Queued Dedicated Subagent & FIFO Lease Serialization

Computer Use controls a shared user desktop where concurrent sessions must never steal focus from each other or flood main conversation histories with raw desktop screenshots.

1. **Single-Instance Queued Executor (`ComputerUseExecutor`)**
   - Main conversation sessions do **not** call low-level GUI actions (`start`, `click_element`, `type_text`, `press_key`, `scroll`, etc.) directly (`requireExecutor: true` enforces `ACTION_BLOCKED_BY_POLICY` outside the executor context).
   - Instead, main sessions dispatch desktop goals with `computer({ action: "run_task", task: "..." })`.
   - `core/computer-use/computer-use-executor.ts` queues concurrent `run_task` requests strictly in FIFO order, runs one isolated subagent turn at a time (`isComputerUseExecutor: true`), keeps raw desktop screenshots/element trees inside the executor session, and returns only a clean summary (+ deferred task linkage) to the caller.
   - Interactive **app approval cards** (`session_confirmation` / `computer_app_approval`) and live **computer overlay events** (`computer_overlay`) forward automatically to the requesting parent session via `approvalSessionPath` and `overlayTargetSessionPath`.
   - Nested `run_task` calls inside the executor are blocked (`core/session-permission-mode.ts`), and standard subagents cannot invoke `computer` directly.

2. **FIFO Lease Queue (`ComputerUseQueue` & `ComputerHost`)**
   - `core/computer-use/computer-use-queue.ts` and `core/computer-use/computer-host.ts` serialize active leases across sessions without preemptive lease stealing.
   - Same-owner app switches reuse or cleanly tear down the active lease; competing sessions wait strictly in FIFO order with `AbortSignal`, per-session `abortSession()`, host disposal, and timeout (`QUEUE_TIMEOUT` / `QUEUE_ABORTED`) support.
   - **Settings → Experiments → Computer Use** displays live **Executor Mode** (`Disabled`, `Unavailable`, `Dedicated subagent · FIFO ready`, or `Running ({count} queued)`) and **Current Holder** queue depth.

---

## 2. Linux Requirements (`linux:atspi`)

### Required System Packages (Ubuntu / Debian)
OpenKatsura invokes system Python (`/usr/bin/python3`, overridable via `HANA_LINUX_PYTHON`) with PyGObject (`gi`), AT-SPI2 introspection, and Pillow:

```bash
sudo apt-get update
sudo apt-get install -y python3-gi gir1.2-atspi-2.0 python3-pil at-spi2-core
```

> **Python Path Note**: If Homebrew, Conda, or `pyenv` puts another `python3` without `gi` ahead on `PATH`, OpenKatsura prefers `/usr/bin/python3` by default on Linux. Set `HANA_LINUX_PYTHON=/path/to/python3` to override.

### Wayland vs. X11 Capabilities

| Capability | Wayland (GNOME / KDE / wlroots) | X11 |
| --- | --- | --- |
| App discovery & AT-SPI2 tree (`list_apps`, `get_app_state`) | `gi` + `Atspi 2.0` | `gi` + `Atspi 2.0` |
| Semantic actions (`click_element`, `perform_secondary_action`, semantic `type_text`) | AT-SPI2 Action / EditableText | AT-SPI2 Action / EditableText |
| Screenshots | `xdg-desktop-portal` (`org.freedesktop.portal.Screenshot`), fallback `grim` / `gnome-screenshot` / `spectacle` | GDK root window / `scrot` / `import` / `gnome-screenshot` |
| Keyboard shortcuts (`press_key`) & non-semantic typing fallback | `xdg-desktop-portal` (`org.freedesktop.portal.RemoteDesktop`), optional `wtype` / `ydotool` | `xdotool` |

---

## 3. Linux Wayland Security & Authorization UX

Because Wayland restricts synthetic keyboard injection (`org.freedesktop.portal.RemoteDesktop`), Linux Computer Use separates **AT-SPI2 observation/semantic actions** from **keyboard input injection**:

1. **First-Time Activation Modal**
   - The first time you turn on **Enable Computer Use** on Linux (`linux_input_prompted === false`), Settings opens a confirmation modal explaining the security boundary:
     - **Authorize & Enable**: Enables Computer Use, sets `allow_linux_input_injection: true`, and triggers the OS `RemoteDesktop` Portal authorization prompt (`requestInputInjection: true`).
     - **Enable Basic Control Only**: Enables Computer Use with AT-SPI2 observation + semantic element clicks/typing while keeping `allow_linux_input_injection: false`.
2. **Dedicated Linux Keyboard Injection Switch**
   - Displayed right below **Enable Computer Use** on Linux, showing live readiness (`Disabled`, `Needs OS authorization`, `Allowed (standby)`, or `Authorized`).
   - Turning **Linux Keyboard Input Injection** off revokes `allow_linux_input_injection` and clears any saved `linux_portal_restore_token` in preferences (`onRestoreTokenUpdate` in `core/engine.ts`).
3. **Runtime Guardrail**
   - If `press_key` (or non-semantic fallback typing) is attempted while `allow_linux_input_injection` is off, `ComputerHost` rejects the action with `ACTION_REQUIRES_INPUT_INJECTION_APPROVAL`.

---

## 4. Linux Troubleshooting

Check the **Linux Environment** diagnostics row in **Settings → Experiments → Computer Use**:

- **`AT-SPI:missing` or empty app list**
  - Ensure `python3-gi`, `gir1.2-atspi-2.0`, and `at-spi2-core` are installed and `DBUS_SESSION_BUS_ADDRESS` is set.
  - Some older GTK3 apps do not attach to AT-SPI2 unless desktop accessibility is enabled:
    ```bash
    gsettings set org.gnome.desktop.interface toolkit-accessibility true
    ```
    Or launch GTK3 processes with `ACCESSIBILITY_ENABLED=1` and `GTK_MODULES=gail:atk-bridge`.
- **`PortalScreenshot:missing`**
  - Install/enable the desktop portal backend (e.g. `xdg-desktop-portal` + `xdg-desktop-portal-gnome` or `xdg-desktop-portal-kde`), or install `grim` (wlroots compositors).
- **`PortalInput:missing` or `Needs OS authorization`**
  - Verify `org.freedesktop.portal.RemoteDesktop` is exposed on the session bus, toggle **Linux Keyboard Input Injection** on, and accept the compositor permission dialog (with persistent restore option if supported by your portal).
  - On X11 sessions, install `xdotool`:
    ```bash
    sudo apt-get install -y xdotool
    ```
- **`COMPUTER_USE_REQUIRES_VISION_MODEL`**
  - Computer Use requires a chat model whose capability profile includes `image` input (`input: ["text", "image"]`).
