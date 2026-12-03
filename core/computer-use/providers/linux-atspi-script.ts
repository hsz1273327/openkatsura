export const LINUX_ATSPI_HELPER_SCRIPT = String.raw`import argparse
import base64
from collections import deque
import configparser
import importlib
import io
import json
import os
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.parse
import uuid
import warnings

warnings.filterwarnings("ignore", category=DeprecationWarning)

MAX_COLLECTED_ELEMENTS = 400
MAX_WALKED_NODES = 2000
MAX_SCREENSHOT_DIMENSION = 1568
PORTAL_SCREENSHOT_TIMEOUT_MS = 25000


def write_result(result_path, obj):
    payload = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    if result_path:
        result_dir = os.path.dirname(os.path.abspath(result_path))
        os.makedirs(result_dir, exist_ok=True)
        fd, temp_path = tempfile.mkstemp(
            prefix=f".{os.path.basename(result_path)}.tmp.",
            dir=result_dir,
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
            os.replace(temp_path, result_path)
        except Exception:
            try:
                if os.path.exists(temp_path):
                    os.unlink(temp_path)
            except Exception:
                pass
            raise
        return
    sys.stdout.write(payload)


def parse_args():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--request", dest="request_path", default="")
    parser.add_argument("--result", dest="result_path", default="")
    args, _ = parser.parse_known_args()
    return args


def load_request(request_path):
    if request_path:
        with open(request_path, "r", encoding="utf-8") as fh:
            raw = fh.read()
    else:
        raw = sys.stdin.read()
    if not raw or not raw.strip():
        raise ValueError("Missing helper request JSON.")
    return json.loads(raw)


def detect_session_type():
    xdg_type = (os.environ.get("XDG_SESSION_TYPE") or "").strip().lower()
    wayland_display = (os.environ.get("WAYLAND_DISPLAY") or "").strip()
    x11_display = (os.environ.get("DISPLAY") or "").strip()
    if xdg_type == "wayland" or wayland_display:
        return "wayland"
    if xdg_type == "x11" or x11_display:
        return "x11"
    return "headless"


def try_import(mod_name):
    try:
        importlib.import_module(mod_name)
        return True, None
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"


def try_gi_namespace(ns, version):
    try:
        import gi
        gi.require_version(ns, version)
        mod = importlib.import_module(f"gi.repository.{ns}")
        return mod, None
    except Exception as exc:
        return None, f"{type(exc).__name__}: {exc}"


def probe_dbus_portal_interfaces(gio_mod, glib_mod):
    if not gio_mod or not glib_mod:
        return {"connected": False, "portalPresent": False, "interfaces": []}
    try:
        bus = gio_mod.bus_get_sync(gio_mod.BusType.SESSION, None)
        owner = bus.call_sync(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameHasOwner",
            glib_mod.Variant("(s)", ("org.freedesktop.portal.Desktop",)),
            glib_mod.VariantType("(b)"),
            gio_mod.DBusCallFlags.NONE,
            1500,
            None,
        )
        portal_present = bool(owner.unpack()[0])
        if not portal_present:
            activatable = bus.call_sync(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "ListActivatableNames",
                None,
                glib_mod.VariantType("(as)"),
                gio_mod.DBusCallFlags.NONE,
                1500,
                None,
            )
            portal_present = "org.freedesktop.portal.Desktop" in (activatable.unpack()[0] or [])
        interfaces = []
        if portal_present:
            introspect = bus.call_sync(
                "org.freedesktop.portal.Desktop",
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.DBus.Introspectable",
                "Introspect",
                None,
                glib_mod.VariantType("(s)"),
                gio_mod.DBusCallFlags.NONE,
                2000,
                None,
            )
            xml_text = introspect.unpack()[0] or ""
            for iface in (
                "org.freedesktop.portal.Screenshot",
                "org.freedesktop.portal.RemoteDesktop",
                "org.freedesktop.portal.ScreenCast",
            ):
                if iface in xml_text:
                    interfaces.append(iface)
        return {"connected": True, "portalPresent": portal_present, "interfaces": interfaces}
    except Exception as exc:
        return {
            "connected": False,
            "portalPresent": False,
            "interfaces": [],
            "error": f"{type(exc).__name__}: {exc}",
        }


def probe_atspi(atspi_mod, gio_mod=None, glib_mod=None):
    if not atspi_mod:
        return False, "gi.repository.Atspi not available", 0
    if not (os.environ.get("DBUS_SESSION_BUS_ADDRESS") or os.environ.get("AT_SPI_BUS_ADDRESS")):
        return False, "D-Bus session address is not set", 0
    if gio_mod and glib_mod:
        try:
            bus = gio_mod.bus_get_sync(gio_mod.BusType.SESSION, None)
            addr_res = bus.call_sync(
                "org.a11y.Bus",
                "/org/a11y/bus",
                "org.a11y.Bus",
                "GetAddress",
                None,
                glib_mod.VariantType("(s)"),
                gio_mod.DBusCallFlags.NONE,
                1500,
                None,
            )
            a11y_addr = (addr_res.unpack()[0] or "").strip()
            if not a11y_addr:
                return False, "AT-SPI bus returned empty address", 0
        except Exception as exc:
            return False, f"AT-SPI D-Bus unavailable ({type(exc).__name__}: {exc})", 0
    try:
        desktop = atspi_mod.get_desktop(0)
        if desktop is None:
            return False, "Atspi.get_desktop(0) returned None", 0
        count = int(desktop.get_child_count())
        return True, None, count
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}", 0


def collect_diagnostics(req=None):
    req = req or {}
    session_type = detect_session_type()
    desktop = (os.environ.get("XDG_CURRENT_DESKTOP") or os.environ.get("DESKTOP_SESSION") or "").strip()
    display_present = bool(
        (os.environ.get("WAYLAND_DISPLAY") or "").strip()
        or (os.environ.get("DISPLAY") or "").strip()
    )

    gi_ok, gi_err = try_import("gi")
    pil_ok, pil_err = try_import("PIL.Image")
    atspi_mod, atspi_err = try_gi_namespace("Atspi", "2.0") if gi_ok else (None, gi_err)
    gio_mod, gio_err = try_gi_namespace("Gio", "2.0") if gi_ok else (None, gi_err)
    glib_mod, _ = try_gi_namespace("GLib", "2.0") if gi_ok else (None, gi_err)
    gdk_mod, gdk_err = try_gi_namespace("Gdk", "3.0") if gi_ok else (None, gi_err)

    atspi_ok, atspi_probe_err, atspi_app_count = probe_atspi(atspi_mod, gio_mod, glib_mod)
    portal_info = probe_dbus_portal_interfaces(gio_mod, glib_mod)
    portal_ifaces = set(portal_info.get("interfaces") or [])

    commands = {
        cmd: shutil.which(cmd)
        for cmd in (
            "grim",
            "gnome-screenshot",
            "spectacle",
            "scrot",
            "import",
            "xdotool",
            "wtype",
            "ydotool",
            "dotool",
            "gio",
            "gtk-launch",
            "gsettings",
        )
    }

    screenshot_backends = []
    if session_type == "wayland":
        if "org.freedesktop.portal.Screenshot" in portal_ifaces:
            screenshot_backends.append("portal-screenshot")
        for cmd in ("grim", "gnome-screenshot", "spectacle"):
            if commands.get(cmd):
                screenshot_backends.append(cmd)
    elif session_type == "x11":
        if gdk_mod is not None:
            screenshot_backends.append("gdk")
        for cmd in ("scrot", "import", "gnome-screenshot", "spectacle"):
            if commands.get(cmd):
                screenshot_backends.append(cmd)
        if "org.freedesktop.portal.Screenshot" in portal_ifaces:
            screenshot_backends.append("portal-screenshot")

    input_backends = []
    if session_type == "wayland":
        if "org.freedesktop.portal.RemoteDesktop" in portal_ifaces:
            input_backends.append("portal-remotedesktop")
        for cmd in ("wtype", "ydotool", "dotool"):
            if commands.get(cmd):
                input_backends.append(cmd)
    elif session_type == "x11":
        if commands.get("xdotool"):
            input_backends.append("xdotool")
        if atspi_ok:
            input_backends.append("atspi-keyboard")

    input_allowed = bool(req.get("inputInjectionAllowed"))
    has_restore_token = bool(req.get("hasPortalRestoreToken"))
    requires_portal_auth = (
        session_type == "wayland"
        and len(input_backends) > 0
        and input_backends[0] == "portal-remotedesktop"
    )
    input_authorized = bool(input_allowed and len(input_backends) > 0 and (
        not requires_portal_auth or has_restore_token
    ))

    reason = None
    if not display_present:
        reason = "display-unavailable"
    elif not gi_ok or atspi_mod is None:
        reason = "gi-atspi-missing"
    elif not atspi_ok:
        reason = "atspi-unavailable"
    elif not screenshot_backends:
        reason = "screenshot-backend-missing"

    permissions = [
        {
            "name": "atspi",
            "granted": bool(atspi_ok),
            "detail": (
                f"AT-SPI2 connected ({atspi_app_count} desktop apps)"
                if atspi_ok
                else (atspi_probe_err or atspi_err or "AT-SPI2 unavailable")
            ),
        },
        {
            "name": "screenshot",
            "granted": len(screenshot_backends) > 0,
            "backend": screenshot_backends[0] if screenshot_backends else None,
            "detail": (
                f"Backend ready: {', '.join(screenshot_backends)}"
                if screenshot_backends
                else "No Wayland Portal, grim, gnome-screenshot, spectacle, or X11 capture tool found"
            ),
        },
        {
            "name": "input-injection",
            "granted": input_authorized,
            "authorized": input_authorized,
            "requiresPortalAuth": requires_portal_auth,
            "backend": input_backends[0] if input_backends else None,
            "detail": (
                f"Authorized via {input_backends[0]}"
                if input_authorized
                else (
                    "Requires user confirmation & Wayland RemoteDesktop Portal authorization"
                    if requires_portal_auth
                    else (
                        "Disabled in settings (enable Linux keyboard input authorization toggle)"
                        if input_backends
                        else "No supported keyboard injection backend found"
                    )
                )
            ),
        },
    ]

    return {
        "available": reason is None,
        "reason": reason,
        "sessionType": session_type,
        "desktop": desktop or None,
        "permissions": permissions,
        "diagnostics": {
            "pythonVersion": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
            "sessionType": session_type,
            "desktop": desktop or None,
            "displayPresent": display_present,
            "gi": gi_ok,
            "pil": pil_ok,
            "pilError": pil_err,
            "gdk": gdk_mod is not None,
            "gdkError": gdk_err,
            "gio": gio_mod is not None,
            "gioError": gio_err,
            "atspi": atspi_ok,
            "atspiError": atspi_probe_err or atspi_err,
            "atspiAppCount": atspi_app_count,
            "portal": portal_info,
            "screenshotBackends": screenshot_backends,
            "inputBackends": input_backends,
            "commands": {k: bool(v) for k, v in commands.items()},
        },
    }


def enable_atspi_if_needed(atspi_ok):
    if atspi_ok:
        return True
    try:
        subprocess.run(
            ["gsettings", "set", "org.gnome.desktop.interface", "toolkit-accessibility", "true"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=2,
            check=False,
        )
    except Exception:
        pass
    atspi_mod, _ = try_gi_namespace("Atspi", "2.0")
    gio_mod, _ = try_gi_namespace("Gio", "2.0")
    glib_mod, _ = try_gi_namespace("GLib", "2.0")
    ok, _, _ = probe_atspi(atspi_mod, gio_mod, glib_mod)
    return ok


def call_portal_and_wait(bus, gio_mod, glib_mod, interface_name, method_name, build_variant, result_sig, timeout_ms=45000):
    sender = bus.get_unique_name().lstrip(":").replace(".", "_")
    token = f"katsura_{uuid.uuid4().hex[:12]}"
    expected_path = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"
    box = {"done": False, "code": None, "results": None, "timer_active": False}
    loop = glib_mod.MainLoop()

    def on_response(_conn, _sender_name, _obj_path, _iface, _signal, params):
        code, results = params.unpack()
        box["code"] = int(code)
        box["results"] = results or {}
        box["done"] = True
        loop.quit()

    def on_timeout():
        box["timer_active"] = False
        loop.quit()
        return False

    sub_id = bus.signal_subscribe(
        "org.freedesktop.portal.Desktop",
        "org.freedesktop.portal.Request",
        "Response",
        expected_path,
        None,
        gio_mod.DBusSignalFlags.NONE,
        on_response,
    )
    timeout_id = glib_mod.timeout_add(timeout_ms, on_timeout)
    box["timer_active"] = True
    try:
        bus.call_sync(
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            interface_name,
            method_name,
            build_variant(token),
            glib_mod.VariantType(result_sig),
            gio_mod.DBusCallFlags.NONE,
            5000,
            None,
        )
        if not box["done"]:
            loop.run()
    finally:
        bus.signal_unsubscribe(sub_id)
        if box["timer_active"]:
            glib_mod.source_remove(timeout_id)

    if not box["done"]:
        return 2, {"error": "portal-request-timeout"}
    return box["code"], box["results"]


def request_wayland_portal_input_auth(gio_mod, glib_mod, existing_restore_token=None, timeout_ms=45000):
    if not gio_mod or not glib_mod:
        return {"authorized": False, "reason": "gio-unavailable"}
    bus = gio_mod.bus_get_sync(gio_mod.BusType.SESSION, None)
    session_token = f"katsura_sess_{uuid.uuid4().hex[:12]}"
    code, res = call_portal_and_wait(
        bus,
        gio_mod,
        glib_mod,
        "org.freedesktop.portal.RemoteDesktop",
        "CreateSession",
        lambda req_token: glib_mod.Variant(
            "(a{sv})",
            ({
                "handle_token": glib_mod.Variant("s", req_token),
                "session_handle_token": glib_mod.Variant("s", session_token),
            },),
        ),
        "(o)",
        timeout_ms=timeout_ms,
    )
    if code != 0:
        return {"authorized": False, "portalResponseCode": code, "reason": "create-session-denied"}

    session_handle = res.get("session_handle")
    if not session_handle:
        return {"authorized": False, "reason": "missing-session-handle"}

    def build_select_options(req_token):
        opts = {
            "handle_token": glib_mod.Variant("s", req_token),
            "types": glib_mod.Variant("u", 3),
            "persist_mode": glib_mod.Variant("u", 2),
        }
        if existing_restore_token:
            opts["restore_token"] = glib_mod.Variant("s", str(existing_restore_token))
        return glib_mod.Variant("(oa{sv})", (session_handle, opts))

    code, _ = call_portal_and_wait(
        bus,
        gio_mod,
        glib_mod,
        "org.freedesktop.portal.RemoteDesktop",
        "SelectDevices",
        build_select_options,
        "(o)",
        timeout_ms=timeout_ms,
    )
    if code != 0:
        return {"authorized": False, "portalResponseCode": code, "reason": "select-devices-denied"}

    code, start_res = call_portal_and_wait(
        bus,
        gio_mod,
        glib_mod,
        "org.freedesktop.portal.RemoteDesktop",
        "Start",
        lambda req_token: glib_mod.Variant(
            "(osa{sv})",
            (session_handle, "", {"handle_token": glib_mod.Variant("s", req_token)}),
        ),
        "(o)",
        timeout_ms=timeout_ms,
    )
    try:
        bus.call_sync(
            "org.freedesktop.portal.Desktop",
            session_handle,
            "org.freedesktop.portal.Session",
            "Close",
            None,
            None,
            gio_mod.DBusCallFlags.NONE,
            1000,
            None,
        )
    except Exception:
        pass

    if code != 0:
        return {"authorized": False, "portalResponseCode": code, "reason": "user-cancelled-or-denied"}

    restore_token = start_res.get("restore_token")
    return {
        "authorized": True,
        "portalResponseCode": 0,
        "restoreToken": str(restore_token) if restore_token else None,
        "devices": start_res.get("devices"),
    }


def desktop_search_dirs():
    dirs = []
    xdg_data_home = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    dirs.append(os.path.join(xdg_data_home, "applications"))
    xdg_data_dirs = os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share"
    for entry in xdg_data_dirs.split(":"):
        entry = entry.strip()
        if entry:
            dirs.append(os.path.join(entry, "applications"))
    for extra in (
        "/var/lib/snapd/desktop/applications",
        "/var/lib/flatpak/exports/share/applications",
    ):
        if extra not in dirs:
            dirs.append(extra)
    seen = set()
    out = []
    for d in dirs:
        norm = os.path.abspath(d)
        if norm not in seen and os.path.isdir(norm):
            seen.add(norm)
            out.append(norm)
    return out


def strip_desktop_suffix(value):
    text = str(value or "")
    if text.lower().endswith(".desktop"):
        return text[:-8]
    return text


def strip_exec_field_codes(exec_cmd):
    if not exec_cmd:
        return []
    try:
        parts = shlex.split(exec_cmd)
    except ValueError:
        parts = str(exec_cmd).split()
    cleaned = []
    for part in parts:
        if part in ("%f", "%F", "%u", "%U", "%i", "%c", "%k", "%d", "%D", "%n", "%N", "%v", "%m"):
            continue
        if part.startswith("%"):
            continue
        cleaned.append(part)
    return cleaned


def scan_desktop_entries():
    entries = []
    seen_ids = set()
    for base_dir in desktop_search_dirs():
        for root_dir, _, filenames in os.walk(base_dir):
            for fname in filenames:
                if not fname.endswith(".desktop"):
                    continue
                full_path = os.path.join(root_dir, fname)
                rel = os.path.relpath(full_path, base_dir)
                desktop_id = rel.replace(os.sep, "-")
                if desktop_id in seen_ids:
                    continue
                parser = configparser.RawConfigParser(interpolation=None)
                try:
                    parser.read(full_path, encoding="utf-8")
                except Exception:
                    continue
                if not parser.has_section("Desktop Entry"):
                    continue
                sec = parser["Desktop Entry"]
                if sec.get("Type", "Application") != "Application":
                    continue
                if sec.get("NoDisplay", "").lower() == "true" or sec.get("Hidden", "").lower() == "true":
                    continue
                exec_raw = sec.get("Exec", "").strip()
                argv = strip_exec_field_codes(exec_raw)
                seen_ids.add(desktop_id)
                entries.append({
                    "desktopId": desktop_id,
                    "path": full_path,
                    "name": sec.get("Name", "").strip(),
                    "genericName": sec.get("GenericName", "").strip(),
                    "wmClass": sec.get("StartupWMClass", "").strip(),
                    "exec": exec_raw,
                    "execBin": os.path.basename(argv[0]) if argv else "",
                    "argv": argv,
                })
    return entries


def match_desktop_for_app(app_name, desktop_entries):
    query = (app_name or "").strip().lower()
    if not query:
        return None
    for entry in desktop_entries:
        if query in (
            entry["desktopId"].lower(),
            strip_desktop_suffix(entry["desktopId"]).lower(),
            entry["wmClass"].lower(),
            entry["name"].lower(),
            entry["execBin"].lower(),
        ):
            return entry
    for entry in desktop_entries:
        candidates = [
            entry["name"].lower(),
            entry["wmClass"].lower(),
            entry["desktopId"].lower(),
            entry["execBin"].lower(),
        ]
        if any(c and (query in c or c in query) for c in candidates):
            return entry
    return None


def match_desktop_target(target, desktop_entries):
    queries = [
        target.get("desktopId"),
        target.get("appId"),
        target.get("appName"),
        target.get("name"),
    ]
    for raw_q in queries:
        q = str(raw_q or "").strip().lower()
        if not q or q.startswith("pid:"):
            continue
        q_no_ext = strip_desktop_suffix(q).lower()
        for entry in desktop_entries:
            fields = [
                entry["desktopId"].lower(),
                strip_desktop_suffix(entry["desktopId"]).lower(),
                entry["name"].lower(),
                entry["genericName"].lower(),
                entry["wmClass"].lower(),
                entry["execBin"].lower(),
            ]
            if q in fields or q_no_ext in fields:
                return entry
    for raw_q in queries:
        q = str(raw_q or "").strip().lower()
        if not q or q.startswith("pid:"):
            continue
        for entry in desktop_entries:
            fields = [
                entry["desktopId"].lower(),
                entry["name"].lower(),
                entry["genericName"].lower(),
                entry["wmClass"].lower(),
                entry["execBin"].lower(),
            ]
            if any(f and (q in f or f in q) for f in fields):
                return entry
    return None


def safe_pid(node):
    try:
        pid = int(node.get_process_id())
        return pid if pid > 0 else None
    except Exception:
        return None


def safe_bounds(node, atspi_mod):
    try:
        ext = node.get_extents(atspi_mod.CoordType.SCREEN)
        x = int(ext.x)
        y = int(ext.y)
        w = int(ext.width)
        h = int(ext.height)
        return {"x": x, "y": y, "width": w, "height": h}
    except Exception:
        return None


def usable_bounds(bounds):
    if not bounds:
        return False
    return int(bounds.get("width") or 0) > 0 and int(bounds.get("height") or 0) > 0


def safe_state_names(node, atspi_mod):
    names = set()
    try:
        state_set = node.get_state_set()
        if state_set is None:
            return names
        for state in state_set.get_states():
            names.add(str(state.value_nick or state.value_name).lower())
    except Exception:
        pass
    return names


def list_apps(atspi_mod, include_desktop_entries=True):
    if not atspi_mod:
        return []
    desktop = atspi_mod.get_desktop(0)
    if desktop is None:
        return []
    desktop_entries = scan_desktop_entries() if include_desktop_entries else []
    apps = []
    app_count = int(desktop.get_child_count())
    for i in range(app_count):
        try:
            app = desktop.get_child_at_index(i)
        except Exception:
            app = None
        if app is None:
            continue
        app_name = (app.get_name() or "").strip()
        pid = safe_pid(app)
        if not pid:
            continue
        windows = []
        try:
            child_count = int(app.get_child_count())
        except Exception:
            child_count = 0
        for j in range(child_count):
            try:
                win = app.get_child_at_index(j)
            except Exception:
                win = None
            if win is None:
                continue
            try:
                role = (win.get_role_name() or "").strip().lower()
            except Exception:
                role = ""
            bounds = safe_bounds(win, atspi_mod)
            if not usable_bounds(bounds):
                continue
            if role and role not in ("frame", "window", "dialog", "alert", "panel"):
                continue
            try:
                title = (win.get_name() or "").strip()
            except Exception:
                title = ""
            windows.append({
                "windowId": f"atspi:{pid}:{j}",
                "title": title or app_name,
                "role": role or "frame",
                "bounds": bounds,
            })
        if not windows:
            continue
        desktop_match = match_desktop_for_app(app_name, desktop_entries)
        apps.append({
            "appId": f"pid:{pid}",
            "name": app_name or (desktop_match["name"] if desktop_match else f"pid:{pid}"),
            "processId": pid,
            "desktopId": desktop_match["desktopId"] if desktop_match else None,
            "windows": windows,
        })
    return apps


def find_window(atspi_mod, target):
    if not atspi_mod:
        return None, None, None
    desktop = atspi_mod.get_desktop(0)
    if desktop is None:
        return None, None, None

    target_win_id = str(target.get("windowId") or "").strip()
    target_pid = target.get("processId")
    if target_pid is not None:
        try:
            target_pid = int(target_pid)
        except Exception:
            target_pid = None
    if not target_pid and target_win_id.startswith("atspi:"):
        parts = target_win_id.split(":")
        if len(parts) == 3 and parts[1].isdigit():
            target_pid = int(parts[1])

    target_app_name = str(target.get("appName") or target.get("name") or "").strip().lower()
    target_desktop = strip_desktop_suffix(target.get("desktopId") or "").strip().lower()
    target_app_id = str(target.get("appId") or "").strip().lower()
    if not target_pid and target_app_id.startswith("pid:") and target_app_id[4:].isdigit():
        target_pid = int(target_app_id[4:])

    best = None
    best_score = -1
    app_count = int(desktop.get_child_count())
    for i in range(app_count):
        try:
            app = desktop.get_child_at_index(i)
        except Exception:
            continue
        if app is None:
            continue
        pid = safe_pid(app)
        app_name = (app.get_name() or "").strip()
        app_lower = app_name.lower()
        try:
            child_count = int(app.get_child_count())
        except Exception:
            child_count = 0

        for j in range(child_count):
            try:
                win = app.get_child_at_index(j)
            except Exception:
                continue
            if win is None:
                continue
            bounds = safe_bounds(win, atspi_mod)
            if not usable_bounds(bounds):
                continue
            win_id = f"atspi:{pid}:{j}" if pid else ""
            try:
                win_title = (win.get_name() or "").strip()
            except Exception:
                win_title = ""

            score = 0
            if target_win_id and win_id == target_win_id:
                score = 1000
            elif target_pid and pid == target_pid:
                score = 500 + (20 if win_title else 0)
            else:
                candidates = [app_lower, win_title.lower()]
                for query in (target_desktop, target_app_name, target_app_id):
                    if not query or query.startswith("pid:"):
                        continue
                    if any(c == query for c in candidates if c):
                        score = max(score, 300 + (20 if win_title else 0))
                    elif any(query in c or c in query for c in candidates if c):
                        score = max(score, 150 + (20 if win_title else 0))

            if score > best_score:
                best_score = score
                best = (app, win, win_id)

    if best and best_score > 0:
        return best
    return None, None, None


INTERACTIVE_ROLES = {
    "push button",
    "toggle button",
    "check box",
    "radio button",
    "text",
    "entry",
    "password text",
    "combo box",
    "menu item",
    "check menu item",
    "radio menu item",
    "menu",
    "link",
    "page tab",
    "slider",
    "spin button",
    "list item",
    "tree item",
    "table cell",
    "scroll bar",
    "frame",
    "window",
    "dialog",
}


def read_action_name(ai, index):
    for method_name in ("get_action_name", "get_name"):
        getter = getattr(ai, method_name, None)
        if not callable(getter):
            continue
        try:
            return (getter(index) or "").strip()
        except Exception:
            continue
    return ""


def element_patterns(node):
    patterns = []
    try:
        ai = node.get_action_iface()
        if ai:
            patterns.append("Action")
            n_actions = int(ai.get_n_actions())
            for k in range(n_actions):
                action_name = read_action_name(ai, k)
                if action_name:
                    patterns.append(f"action:{action_name}")
    except Exception:
        pass
    try:
        if node.get_editable_text_iface():
            patterns.append("EditableText")
    except Exception:
        pass
    try:
        if node.get_text_iface():
            patterns.append("Text")
    except Exception:
        pass
    try:
        if node.get_value_iface():
            patterns.append("Value")
    except Exception:
        pass
    try:
        if node.get_selection_iface():
            patterns.append("Selection")
    except Exception:
        pass
    return patterns


def element_value(node):
    try:
        ti = node.get_text_iface()
        if ti:
            count = int(ti.get_character_count())
            if count > 0:
                return ti.get_text(0, min(count, 500))
    except Exception:
        pass
    try:
        vi = node.get_value_iface()
        if vi:
            return vi.get_current_value()
    except Exception:
        pass
    return None


def safe_accessible_id(node):
    try:
        getter = getattr(node, "get_accessible_id", None)
        if callable(getter):
            return (getter() or "").strip()
    except Exception:
        pass
    return ""


def walk_elements(window, atspi_mod):
    queue = deque([(window, "0")])
    collected = []
    focused_id = None
    visited = 0

    while queue and len(collected) < MAX_COLLECTED_ELEMENTS and visited < MAX_WALKED_NODES:
        node, tree_path = queue.popleft()
        visited += 1
        if node is None:
            continue
        states = safe_state_names(node, atspi_mod)
        if "defunct" in states:
            continue

        try:
            role = (node.get_role_name() or "element").strip()
        except Exception:
            role = "element"
        try:
            label = (node.get_name() or "").strip()
        except Exception:
            label = ""

        patterns = element_patterns(node)
        value = element_value(node)
        bounds = safe_bounds(node, atspi_mod)
        accessible_id = safe_accessible_id(node)
        enabled = ("enabled" in states and "sensitive" in states) if states else True
        is_focused = "focused" in states

        is_root = tree_path == "0"
        has_actionable = any(
            p in patterns for p in ("Action", "EditableText", "Value")
        )
        should_collect = (
            is_root
            or is_focused
            or bool(label)
            or value is not None
            or has_actionable
            or role.lower() in INTERACTIVE_ROLES
        )

        if should_collect:
            element_id = f"atspi:{tree_path}"
            if is_focused and not focused_id:
                focused_id = element_id
            collected.append({
                "elementId": element_id,
                "role": role,
                "label": label,
                "value": value,
                "enabled": bool(enabled),
                "bounds": bounds,
                "patterns": patterns,
                "accessibleId": accessible_id,
            })

        try:
            child_count = int(node.get_child_count())
        except Exception:
            child_count = 0
        for idx in range(child_count):
            try:
                child = node.get_child_at_index(idx)
            except Exception:
                child = None
            if child is not None:
                queue.append((child, f"{tree_path}.{idx}"))

    return collected, focused_id


def capture_wayland_portal_screenshot(gio_mod, glib_mod):
    if not gio_mod or not glib_mod:
        return None, "gio-unavailable"
    bus = gio_mod.bus_get_sync(gio_mod.BusType.SESSION, None)
    code, res = call_portal_and_wait(
        bus,
        gio_mod,
        glib_mod,
        "org.freedesktop.portal.Screenshot",
        "Screenshot",
        lambda req_token: glib_mod.Variant(
            "(sa{sv})",
            ("", {
                "handle_token": glib_mod.Variant("s", req_token),
                "interactive": glib_mod.Variant("b", False),
            }),
        ),
        "(o)",
        timeout_ms=PORTAL_SCREENSHOT_TIMEOUT_MS,
    )
    if code != 0:
        return None, f"portal-screenshot-code-{code}"
    uri = res.get("uri")
    if not uri:
        return None, "portal-screenshot-missing-uri"
    parsed = urllib.parse.urlparse(str(uri))
    file_path = urllib.parse.unquote(parsed.path)
    return file_path, None


def png_dimensions(png_bytes):
    if len(png_bytes) >= 24 and png_bytes[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", png_bytes[16:24])
        if w > 0 and h > 0:
            return int(w), int(h)
    return 0, 0


def load_captured_png_bytes(png_bytes):
    try:
        from PIL import Image
        img = Image.open(io.BytesIO(png_bytes))
        img.load()
        return {"kind": "pil", "image": img, "width": img.size[0], "height": img.size[1]}
    except Exception:
        pass
    pixbuf_mod, _ = try_gi_namespace("GdkPixbuf", "2.0")
    if pixbuf_mod is not None:
        try:
            loader = pixbuf_mod.PixbufLoader.new_with_type("png")
            loader.write(png_bytes)
            loader.close()
            pixbuf = loader.get_pixbuf()
            if pixbuf is not None:
                return {
                    "kind": "pixbuf",
                    "pixbuf": pixbuf,
                    "pixbuf_mod": pixbuf_mod,
                    "width": int(pixbuf.get_width()),
                    "height": int(pixbuf.get_height()),
                }
        except Exception:
            pass
    w, h = png_dimensions(png_bytes)
    return {"kind": "raw_png", "bytes": png_bytes, "width": w, "height": h}


def load_captured_image_file(file_path):
    with open(file_path, "rb") as fh:
        png_bytes = fh.read()
    return load_captured_png_bytes(png_bytes)


def capture_full_desktop_image(session_type):
    gio_mod, _ = try_gi_namespace("Gio", "2.0")
    glib_mod, _ = try_gi_namespace("GLib", "2.0")
    gdk_mod, _ = try_gi_namespace("Gdk", "3.0")
    pixbuf_mod, _ = try_gi_namespace("GdkPixbuf", "2.0")

    temp_files = []
    try:
        if session_type == "x11" and gdk_mod is not None:
            try:
                root_win = gdk_mod.get_default_root_window()
                if root_win is not None:
                    w = root_win.get_width()
                    h = root_win.get_height()
                    pixbuf = gdk_mod.pixbuf_get_from_window(root_win, 0, 0, w, h)
                    if pixbuf is not None:
                        if pixbuf_mod is not None:
                            return {
                                "kind": "pixbuf",
                                "pixbuf": pixbuf,
                                "pixbuf_mod": pixbuf_mod,
                                "width": int(pixbuf.get_width()),
                                "height": int(pixbuf.get_height()),
                            }, "gdk", None
                        ok, buf = pixbuf.save_to_bufferv("png", [], [])
                        if ok and buf:
                            return load_captured_png_bytes(bytes(buf)), "gdk", None
            except Exception:
                pass

        if session_type == "wayland":
            portal_path, portal_err = capture_wayland_portal_screenshot(gio_mod, glib_mod)
            if portal_path and os.path.exists(portal_path):
                temp_files.append(portal_path)
                return load_captured_image_file(portal_path), "portal-screenshot", None
            last_error = portal_err
        else:
            last_error = None

        fd, tmp_png = tempfile.mkstemp(prefix="katsura-cu-shot-", suffix=".png")
        os.close(fd)
        temp_files.append(tmp_png)

        cli_candidates = (
            [
                ("grim", ["grim", "-t", "png", tmp_png]),
                ("gnome-screenshot", ["gnome-screenshot", "-f", tmp_png]),
                ("spectacle", ["spectacle", "-b", "-n", "-o", tmp_png]),
            ]
            if session_type == "wayland"
            else [
                ("scrot", ["scrot", "-o", tmp_png]),
                ("import", ["import", "-window", "root", tmp_png]),
                ("gnome-screenshot", ["gnome-screenshot", "-f", tmp_png]),
                ("spectacle", ["spectacle", "-b", "-n", "-o", tmp_png]),
            ]
        )

        for name, argv in cli_candidates:
            if not shutil.which(argv[0]):
                continue
            try:
                proc = subprocess.run(argv, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=15, check=False)
                if proc.returncode == 0 and os.path.exists(tmp_png) and os.path.getsize(tmp_png) > 0:
                    return load_captured_image_file(tmp_png), name, None
                last_error = f"{name}-exit-{proc.returncode}"
            except Exception as exc:
                last_error = f"{name}-{type(exc).__name__}"

        if session_type == "x11":
            portal_path, portal_err = capture_wayland_portal_screenshot(gio_mod, glib_mod)
            if portal_path and os.path.exists(portal_path):
                temp_files.append(portal_path)
                return load_captured_image_file(portal_path), "portal-screenshot", None
            last_error = portal_err or last_error

        return None, None, last_error or "no-screenshot-backend"
    finally:
        for path_item in temp_files:
            try:
                if path_item and os.path.exists(path_item):
                    os.unlink(path_item)
            except Exception:
                pass


def encode_window_screenshot(captured, window_bounds, session_type):
    img_w = int(captured.get("width") or 0)
    img_h = int(captured.get("height") or 0)
    screen_bounds = {"x": 0, "y": 0, "width": img_w, "height": img_h}

    crop_box = None
    if img_w > 0 and img_h > 0 and usable_bounds(window_bounds):
        wx = int(window_bounds["x"])
        wy = int(window_bounds["y"])
        ww = int(window_bounds["width"])
        wh = int(window_bounds["height"])
        # On Wayland, AT-SPI frequently reports window origin as (0, 0) regardless of compositor placement.
        # Only crop when origin is reliable (X11 or non-zero origin) and fits cleanly within the desktop capture.
        reliable_origin = session_type != "wayland" or wx > 0 or wy > 0
        if reliable_origin and (ww < img_w or wh < img_h):
            left = max(0, min(img_w - 1, wx))
            top = max(0, min(img_h - 1, wy))
            right = max(left + 1, min(img_w, wx + ww))
            bottom = max(top + 1, min(img_h, wy + wh))
            if right - left >= 8 and bottom - top >= 8:
                crop_box = (left, top, right, bottom)
                screen_bounds = {
                    "x": left,
                    "y": top,
                    "width": right - left,
                    "height": bottom - top,
                }

    kind = captured.get("kind")
    if kind == "pil":
        from PIL import Image
        img = captured["image"]
        if crop_box:
            img = img.crop(crop_box)
        src_w, src_h = img.size
        scale = min(1.0, float(MAX_SCREENSHOT_DIMENSION) / float(max(src_w, src_h, 1)))
        dst_w = max(1, int(round(src_w * scale)))
        dst_h = max(1, int(round(src_h * scale)))
        if dst_w != src_w or dst_h != src_h:
            resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)
            img = img.resize((dst_w, dst_h), resample)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        png_bytes = buf.getvalue()
        return {
            "data": base64.b64encode(png_bytes).decode("ascii"),
            "mimeType": "image/png",
            "width": dst_w,
            "height": dst_h,
            "scaleFactor": scale,
            "screenBounds": screen_bounds,
        }

    if kind == "pixbuf":
        pixbuf = captured["pixbuf"]
        pixbuf_mod = captured["pixbuf_mod"]
        if crop_box:
            left, top, right, bottom = crop_box
            pixbuf = pixbuf.new_subpixbuf(left, top, right - left, bottom - top)
        src_w = int(pixbuf.get_width())
        src_h = int(pixbuf.get_height())
        scale = min(1.0, float(MAX_SCREENSHOT_DIMENSION) / float(max(src_w, src_h, 1)))
        dst_w = max(1, int(round(src_w * scale)))
        dst_h = max(1, int(round(src_h * scale)))
        if dst_w != src_w or dst_h != src_h:
            interp = getattr(getattr(pixbuf_mod, "InterpType", None), "BILINEAR", 2)
            scaled = pixbuf.scale_simple(dst_w, dst_h, interp)
            if scaled is not None:
                pixbuf = scaled
        ok, buf = pixbuf.save_to_bufferv("png", [], [])
        if ok and buf:
            return {
                "data": base64.b64encode(bytes(buf)).decode("ascii"),
                "mimeType": "image/png",
                "width": dst_w,
                "height": dst_h,
                "scaleFactor": scale,
                "screenBounds": screen_bounds,
            }

    raw_bytes = captured.get("bytes") or b""
    return {
        "data": base64.b64encode(raw_bytes).decode("ascii"),
        "mimeType": "image/png",
        "width": img_w,
        "height": img_h,
        "scaleFactor": 1.0,
        "screenBounds": screen_bounds,
    }


def launch_target_app(target):
    entries = scan_desktop_entries()
    entry = match_desktop_target(target, entries)
    if not entry:
        return {
            "ok": False,
            "errorCode": "TARGET_NOT_FOUND",
            "message": "No matching Linux desktop application (.desktop entry) found.",
            "details": {"target": target},
        }

    gio_bin = shutil.which("gio")
    gtk_launch_bin = shutil.which("gtk-launch")
    argv = None
    method = None
    if gio_bin and os.path.exists(entry["path"]):
        argv = [gio_bin, "launch", entry["path"]]
        method = "gio-launch"
    elif gtk_launch_bin:
        argv = [gtk_launch_bin, entry["desktopId"]]
        method = "gtk-launch"
    elif entry["argv"]:
        argv = entry["argv"]
        method = "exec"
    else:
        return {
            "ok": False,
            "errorCode": "TARGET_NOT_FOUND",
            "message": "Matched desktop entry cannot be launched (no executable or gio/gtk-launch).",
            "details": {"desktopId": entry["desktopId"]},
        }

    subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    return {
        "ok": True,
        "data": {
            "launched": True,
            "method": method,
            "desktopId": entry["desktopId"],
            "appName": entry["name"] or entry["desktopId"],
        },
    }


PRIMARY_ACTION_NAMES = ("click", "press", "activate", "toggle", "open", "jump", "select")
SECONDARY_ACTION_NAMES = ("menu", "popup-menu", "context-menu", "right-click", "secondary")

XKB_MODIFIER_KEYSYMS = {
    "ctrl": 0xFFE3,       # Control_L
    "control": 0xFFE3,
    "shift": 0xFFE1,      # Shift_L
    "alt": 0xFFE9,        # Alt_L
    "super": 0xFFEB,      # Super_L
    "meta": 0xFFEB,
}

XKB_KEYSYMS = {
    "return": 0xFF0D,
    "enter": 0xFF0D,
    "tab": 0xFF09,
    "escape": 0xFF1B,
    "esc": 0xFF1B,
    "backspace": 0xFF08,
    "delete": 0xFFFF,
    "space": 0x0020,
    " ": 0x0020,
    "home": 0xFF50,
    "left": 0xFF51,
    "up": 0xFF52,
    "right": 0xFF53,
    "down": 0xFF54,
    "pageup": 0xFF55,
    "page_up": 0xFF55,
    "prior": 0xFF55,
    "pagedown": 0xFF56,
    "page_down": 0xFF56,
    "next": 0xFF56,
    "end": 0xFF57,
    "insert": 0xFF63,
    "f1": 0xFFBE,
    "f2": 0xFFBF,
    "f3": 0xFFC0,
    "f4": 0xFFC1,
    "f5": 0xFFC2,
    "f6": 0xFFC3,
    "f7": 0xFFC4,
    "f8": 0xFFC5,
    "f9": 0xFFC6,
    "f10": 0xFFC7,
    "f11": 0xFFC8,
    "f12": 0xFFC9,
}

XDOTOOL_KEY_MAP = {
    "ctrl": "ctrl",
    "control": "ctrl",
    "shift": "shift",
    "alt": "alt",
    "super": "super",
    "meta": "super",
    "return": "Return",
    "enter": "Return",
    "tab": "Tab",
    "escape": "Escape",
    "esc": "Escape",
    "backspace": "BackSpace",
    "delete": "Delete",
    "space": "space",
    "home": "Home",
    "left": "Left",
    "up": "Up",
    "right": "Right",
    "down": "Down",
    "pageup": "Prior",
    "page_up": "Prior",
    "pagedown": "Next",
    "page_down": "Next",
    "end": "End",
    "insert": "Insert",
}


def find_element_by_id(window, element_id):
    raw = str(element_id or "").strip()
    if raw.startswith("atspi:"):
        raw = raw[6:]
    parts = [p for p in raw.split(".") if p != ""]
    if not parts or parts[0] != "0":
        return None
    node = window
    for seg in parts[1:]:
        if not seg.isdigit():
            return None
        idx = int(seg)
        try:
            count = int(node.get_child_count())
            if idx < 0 or idx >= count:
                return None
            node = node.get_child_at_index(idx)
        except Exception:
            return None
        if node is None:
            return None
    return node


def bounds_are_usable(bounds):
    if not isinstance(bounds, dict):
        return False
    for k in ("x", "y", "width", "height"):
        val = bounds.get(k)
        if val is None:
            return False
        try:
            num = float(val)
        except Exception:
            return False
        if not (num == num):  # NaN check
            return False
    return True


def test_element_matches_snapshot(el, snapshot, atspi_mod):
    if not isinstance(snapshot, dict):
        return {"ok": False, "reason": "missing-snapshot-element"}
    try:
        role = (el.get_role_name() or "").strip()
    except Exception:
        role = ""
    try:
        label = (el.get_name() or "").strip()
    except Exception:
        label = ""
    accessible_id = safe_accessible_id(el)

    exp_role = str(snapshot.get("role") or "").strip()
    if exp_role and exp_role != role:
        return {"ok": False, "reason": "role-mismatch", "expected": exp_role, "actual": role}
    exp_acc_id = str(snapshot.get("accessibleId") or "").strip()
    if exp_acc_id and exp_acc_id != accessible_id:
        return {"ok": False, "reason": "accessible-id-mismatch", "expected": exp_acc_id, "actual": accessible_id}
    exp_label = str(snapshot.get("label") or "").strip()
    if exp_label and exp_label != label:
        return {"ok": False, "reason": "label-mismatch", "expected": exp_label, "actual": label}

    has_stable_text = bool(exp_acc_id or exp_label)
    exp_bounds = snapshot.get("bounds")
    if not has_stable_text and exp_bounds is not None:
        current = safe_bounds(el, atspi_mod)
        if not bounds_are_usable(exp_bounds) or not bounds_are_usable(current):
            return {"ok": False, "reason": "bounds-unavailable", "expected": exp_bounds, "actual": current}
        ex = float(exp_bounds["x"]) + float(exp_bounds["width"]) / 2.0
        ey = float(exp_bounds["y"]) + float(exp_bounds["height"]) / 2.0
        cx = float(current["x"]) + float(current["width"]) / 2.0
        cy = float(current["y"]) + float(current["height"]) / 2.0
        dist = ((ex - cx) ** 2 + (ey - cy) ** 2) ** 0.5
        tolerance = max(48.0, max(float(exp_bounds["width"]), float(exp_bounds["height"])) * 0.75)
        if dist > tolerance:
            return {"ok": False, "reason": "bounds-mismatch", "expected": exp_bounds, "actual": current}

    return {"ok": True}


def stale_snapshot_result(action, match):
    return {
        "ok": False,
        "errorCode": "STALE_SNAPSHOT",
        "message": "Element no longer matches the latest AT-SPI snapshot. Refresh app state before retrying.",
        "details": {
            "action": action.get("type"),
            "elementId": action.get("elementId"),
            "snapshotId": action.get("snapshotId"),
            "reason": match.get("reason"),
            "expected": match.get("expected"),
            "actual": match.get("actual"),
        },
    }


def invoke_element_action(el, preferred_names, allow_default_fallback=True):
    ai = el.get_action_iface()
    if not ai:
        return False, None
    n = int(ai.get_n_actions())
    if n <= 0:
        return False, None
    actions = []
    for k in range(n):
        actions.append((k, read_action_name(ai, k).lower()))
    for pref in preferred_names:
        for idx, name in actions:
            if name == pref or pref in name:
                if ai.do_action(idx):
                    return True, f"Action:{name or idx}"
    if allow_default_fallback:
        for idx, name in actions:
            if any(sec in name for sec in SECONDARY_ACTION_NAMES):
                continue
            if ai.do_action(idx):
                return True, f"Action:{name or idx}"
    return False, None


def set_element_value(el, text):
    et = None
    try:
        et = el.get_editable_text_iface()
    except Exception:
        et = None
    if et is not None:
        try:
            if hasattr(et, "set_text_contents") and et.set_text_contents(text):
                return True, "EditableText:set_text_contents"
        except Exception:
            pass
        try:
            ti = el.get_text_iface()
            if ti is not None:
                count = int(ti.get_character_count())
                if count > 0:
                    et.delete_text(0, count)
            et.insert_text(0, text, len(text.encode("utf-8")))
            return True, "EditableText:insert_text"
        except Exception:
            pass
    try:
        vi = el.get_value_iface()
    except Exception:
        vi = None
    if vi is not None:
        try:
            vi.set_current_value(float(text))
            return True, "Value:set_current_value"
        except Exception:
            pass
    return False, None


def scroll_element(el, atspi_mod, direction, amount):
    direction = str(direction or "").strip().lower()
    try:
        steps = max(1, min(50, int(float(amount if amount is not None else 3))))
    except (TypeError, ValueError):
        steps = 3
    try:
        vi = el.get_value_iface()
    except Exception:
        vi = None
    if vi is not None:
        try:
            cur = float(vi.get_current_value())
            min_v = float(vi.get_minimum_value())
            max_v = float(vi.get_maximum_value())
            inc = float(vi.get_minimum_increment() or 0) or max(1.0, (max_v - min_v) * 0.1)
            delta = inc * steps
            nxt = cur + delta if direction in ("down", "right") else cur - delta
            nxt = max(min_v, min(max_v, nxt))
            vi.set_current_value(nxt)
            return True, "Value:scroll"
        except Exception:
            pass
    dir_actions = {
        "down": ("scroll-down", "next", "page-down"),
        "up": ("scroll-up", "previous", "page-up"),
        "left": ("scroll-left",),
        "right": ("scroll-right",),
    }
    ok, pat = invoke_element_action(el, dir_actions.get(direction, ()), allow_default_fallback=False)
    if ok:
        return True, pat
    try:
        comp = el.get_component_iface()
        if comp is not None and hasattr(comp, "scroll_to"):
            scroll_type = getattr(getattr(atspi_mod, "ScrollType", None), "ANYWHERE", 4)
            if comp.scroll_to(scroll_type):
                return True, "Component:scroll_to"
    except Exception:
        pass
    return False, None


def normalize_key_combo(key_expr):
    tokens = [part.strip() for part in str(key_expr or "").split("+") if part.strip()]
    modifiers = []
    keys = []
    for tok in tokens:
        lower = tok.lower()
        if lower in XKB_MODIFIER_KEYSYMS:
            modifiers.append(lower)
        else:
            keys.append(tok)
    return modifiers, keys


def key_token_to_keysym(tok):
    lower = tok.lower()
    if lower in XKB_KEYSYMS:
        return XKB_KEYSYMS[lower]
    if len(tok) == 1:
        cp = ord(tok)
        if 0x20 <= cp <= 0x7E or 0xA0 <= cp <= 0xFF:
            return cp
        return 0x01000000 | cp
    if lower.startswith("f") and lower[1:].isdigit():
        num = int(lower[1:])
        if 1 <= num <= 12:
            return 0xFFBD + num
    return None


def send_wayland_portal_key(gio_mod, glib_mod, key_expr, restore_token=None):
    if not gio_mod or not glib_mod:
        return False, "gio-unavailable", None
    modifiers, keys = normalize_key_combo(key_expr)
    if not keys and not modifiers:
        return False, "empty-key", None
    mod_syms = [XKB_MODIFIER_KEYSYMS[m] for m in modifiers]
    key_syms = [key_token_to_keysym(k) for k in keys]
    if any(sym is None for sym in key_syms):
        return False, f"unsupported-keysym:{key_expr}", None

    bus = gio_mod.bus_get_sync(gio_mod.BusType.SESSION, None)
    session_token = f"katsura_key_{uuid.uuid4().hex[:12]}"
    code, res = call_portal_and_wait(
        bus,
        gio_mod,
        glib_mod,
        "org.freedesktop.portal.RemoteDesktop",
        "CreateSession",
        lambda req_token: glib_mod.Variant(
            "(a{sv})",
            ({
                "handle_token": glib_mod.Variant("s", req_token),
                "session_handle_token": glib_mod.Variant("s", session_token),
            },),
        ),
        "(o)",
        timeout_ms=10000,
    )
    if code != 0 or not res.get("session_handle"):
        return False, "portal-create-session-failed", None

    session_handle = res["session_handle"]
    try:
        def build_select(req_token):
            opts = {
                "handle_token": glib_mod.Variant("s", req_token),
                "types": glib_mod.Variant("u", 3),
                "persist_mode": glib_mod.Variant("u", 2),
            }
            if restore_token:
                opts["restore_token"] = glib_mod.Variant("s", str(restore_token))
            return glib_mod.Variant("(oa{sv})", (session_handle, opts))

        code, _ = call_portal_and_wait(
            bus, gio_mod, glib_mod, "org.freedesktop.portal.RemoteDesktop", "SelectDevices", build_select, "(o)", timeout_ms=10000
        )
        if code != 0:
            return False, "portal-select-devices-failed", None

        code, start_res = call_portal_and_wait(
            bus,
            gio_mod,
            glib_mod,
            "org.freedesktop.portal.RemoteDesktop",
            "Start",
            lambda req_token: glib_mod.Variant(
                "(osa{sv})",
                (session_handle, "", {"handle_token": glib_mod.Variant("s", req_token)}),
            ),
            "(o)",
            timeout_ms=15000,
        )
        if code != 0:
            return False, f"portal-start-denied-{code}", None

        for sym in mod_syms:
            bus.call_sync(
                "org.freedesktop.portal.Desktop",
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.RemoteDesktop",
                "NotifyKeyboardKeysym",
                glib_mod.Variant("(oa{sv}iu)", (session_handle, {}, int(sym), 1)),
                None,
                gio_mod.DBusCallFlags.NONE,
                2000,
                None,
            )
        for sym in key_syms:
            for state in (1, 0):
                bus.call_sync(
                    "org.freedesktop.portal.Desktop",
                    "/org/freedesktop/portal/desktop",
                    "org.freedesktop.portal.RemoteDesktop",
                    "NotifyKeyboardKeysym",
                    glib_mod.Variant("(oa{sv}iu)", (session_handle, {}, int(sym), state)),
                    None,
                    gio_mod.DBusCallFlags.NONE,
                    2000,
                    None,
                )
        for sym in reversed(mod_syms):
            bus.call_sync(
                "org.freedesktop.portal.Desktop",
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.RemoteDesktop",
                "NotifyKeyboardKeysym",
                glib_mod.Variant("(oa{sv}iu)", (session_handle, {}, int(sym), 0)),
                None,
                gio_mod.DBusCallFlags.NONE,
                2000,
                None,
            )
        new_token = start_res.get("restore_token")
        return True, "portal-remotedesktop", (str(new_token) if new_token else None)
    finally:
        try:
            bus.call_sync(
                "org.freedesktop.portal.Desktop",
                session_handle,
                "org.freedesktop.portal.Session",
                "Close",
                None,
                None,
                gio_mod.DBusCallFlags.NONE,
                1000,
                None,
            )
        except Exception:
            pass


def send_x11_key(atspi_mod, key_expr):
    xdotool_bin = shutil.which("xdotool")
    modifiers, keys = normalize_key_combo(key_expr)
    if xdotool_bin:
        combo_parts = [XDOTOOL_KEY_MAP.get(m, m) for m in modifiers] + [
            XDOTOOL_KEY_MAP.get(k.lower(), k) for k in keys
        ]
        combo = "+".join(combo_parts)
        proc = subprocess.run([xdotool_bin, "key", combo], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5, check=False)
        if proc.returncode == 0:
            return True, "xdotool"
    if atspi_mod and not modifiers and len(keys) == 1:
        sym = key_token_to_keysym(keys[0])
        if sym is not None:
            try:
                if atspi_mod.generate_keyboard_event(int(sym), None, atspi_mod.KeySynthType.SYM):
                    return True, "atspi-keyboard"
            except Exception:
                pass
    return False, "x11-key-failed"


def execute_press_key(key_expr, session_type, atspi_mod, restore_token=None):
    if session_type == "wayland":
        gio_mod, _ = try_gi_namespace("Gio", "2.0")
        glib_mod, _ = try_gi_namespace("GLib", "2.0")
        portal_info = probe_dbus_portal_interfaces(gio_mod, glib_mod)
        if "org.freedesktop.portal.RemoteDesktop" in (portal_info.get("interfaces") or []):
            ok, detail, new_token = send_wayland_portal_key(gio_mod, glib_mod, key_expr, restore_token=restore_token)
            if ok:
                return {"ok": True, "mode": "foreground-input", "backend": detail, "restoreToken": new_token}, None
            if detail == "portal-start-denied-1":
                return None, ("ACTION_REQUIRES_INPUT_INJECTION_APPROVAL", "Wayland RemoteDesktop Portal authorization was denied or cancelled.")
        wtype_bin = shutil.which("wtype")
        if wtype_bin:
            proc = subprocess.run([wtype_bin, "-k", str(key_expr)], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5, check=False)
            if proc.returncode == 0:
                return {"ok": True, "mode": "foreground-input", "backend": "wtype"}, None
        return None, ("ACTION_REQUIRES_INPUT_INJECTION_APPROVAL", "Wayland keyboard input requires RemoteDesktop Portal authorization.")

    ok, detail = send_x11_key(atspi_mod, key_expr)
    if ok:
        return {"ok": True, "mode": "foreground-input", "backend": detail}, None
    return None, ("PROVIDER_CRASHED", f"Linux X11 key injection failed ({detail}).")


def execute_perform_action(req, window, atspi_mod):
    action = req.get("action") or {}
    action_type = str(action.get("type") or "").strip()
    input_allowed = bool(req.get("inputInjectionAllowed"))
    restore_token = req.get("restoreToken")
    session_type = detect_session_type()

    if action_type == "stop":
        return {"ok": True, "data": {"ok": True, "action": "stop"}}

    if action_type == "press_key":
        if not input_allowed:
            return {
                "ok": False,
                "errorCode": "ACTION_REQUIRES_INPUT_INJECTION_APPROVAL",
                "message": "Linux keyboard input injection requires user authorization in settings.",
                "details": {"action": "press_key"},
            }
        data, err = execute_press_key(action.get("key"), session_type, atspi_mod, restore_token=restore_token)
        if err:
            return {"ok": False, "errorCode": err[0], "message": err[1], "details": {"action": "press_key"}}
        return {"ok": True, "data": data}

    element_id = action.get("elementId")
    if not element_id:
        if action_type == "type_text":
            if not input_allowed:
                return {
                    "ok": False,
                    "errorCode": "ACTION_REQUIRES_INPUT_INJECTION_APPROVAL",
                    "message": "Typing without a target element requires Linux input-injection authorization.",
                    "details": {"action": "type_text"},
                }
            for ch in str(action.get("text") or ""):
                res_data, err = execute_press_key(ch, session_type, atspi_mod, restore_token=restore_token)
                if err:
                    return {"ok": False, "errorCode": err[0], "message": err[1], "details": {"action": "type_text"}}
                if res_data and res_data.get("restoreToken"):
                    restore_token = res_data["restoreToken"]
            return {"ok": True, "data": {"ok": True, "mode": "foreground-input", "restoreToken": restore_token}}

        return {
            "ok": False,
            "errorCode": "TARGET_NOT_FOUND",
            "message": f"Linux action {action_type} requires an elementId.",
            "details": {"action": action_type},
        }

    el = find_element_by_id(window, element_id)
    if el is None:
        return {"ok": False, "errorCode": "TARGET_NOT_FOUND", "message": "Element not found.", "details": {"elementId": element_id}}

    match = test_element_matches_snapshot(el, action.get("snapshotElement"), atspi_mod)
    if not match.get("ok"):
        return stale_snapshot_result(action, match)

    if action_type == "click_element":
        ok, pattern = invoke_element_action(el, PRIMARY_ACTION_NAMES, allow_default_fallback=True)
        if ok:
            return {"ok": True, "data": {"ok": True, "mode": "background", "pattern": pattern}}
        return {
            "ok": False,
            "errorCode": "CAPABILITY_UNSUPPORTED",
            "message": "Element does not expose an invokable AT-SPI Action interface.",
            "details": {"elementId": element_id, "bounds": safe_bounds(el, atspi_mod)},
        }

    if action_type == "perform_secondary_action":
        ok, pattern = invoke_element_action(el, SECONDARY_ACTION_NAMES, allow_default_fallback=False)
        if ok:
            return {"ok": True, "data": {"ok": True, "mode": "background", "pattern": pattern}}
        if input_allowed:
            try:
                comp = el.get_component_iface()
                if comp is not None:
                    comp.grab_focus()
            except Exception:
                pass
            data, err = execute_press_key("Shift+F10", session_type, atspi_mod, restore_token=restore_token)
            if not err and data:
                return {"ok": True, "data": data}
        return {
            "ok": False,
            "errorCode": "ACTION_REQUIRES_INPUT_INJECTION_APPROVAL" if not input_allowed else "CAPABILITY_UNSUPPORTED",
            "message": "Element does not expose a secondary AT-SPI action.",
            "details": {"elementId": element_id, "bounds": safe_bounds(el, atspi_mod)},
        }

    if action_type == "type_text":
        ok, pattern = set_element_value(el, str(action.get("text") or ""))
        if ok:
            return {"ok": True, "data": {"ok": True, "mode": "background", "pattern": pattern}}
        return {
            "ok": False,
            "errorCode": "ACTION_REQUIRES_FOREGROUND",
            "message": "Element does not expose AT-SPI EditableText or Value interface.",
            "details": {"elementId": element_id, "bounds": safe_bounds(el, atspi_mod)},
        }

    if action_type == "scroll":
        ok, pattern = scroll_element(el, atspi_mod, action.get("direction"), action.get("amount"))
        if ok:
            return {"ok": True, "data": {"ok": True, "mode": "background", "pattern": pattern}}
        return {
            "ok": False,
            "errorCode": "ACTION_REQUIRES_FOREGROUND",
            "message": "Element does not expose a scrollable AT-SPI Value, Scroll Action, or Component.scroll_to interface.",
            "details": {"elementId": element_id, "bounds": safe_bounds(el, atspi_mod)},
        }

    return {
        "ok": False,
        "errorCode": "CAPABILITY_UNSUPPORTED",
        "message": f"Unsupported Linux AT-SPI action: {action_type}",
        "details": {"action": action_type},
    }


def main():
    args = parse_args()
    result_path = args.result_path
    try:
        req = load_request(args.request_path)
        cmd = req.get("command")
        if cmd == "status":
            write_result(result_path, {"ok": True, "data": collect_diagnostics(req)})
            return

        if cmd == "request_permissions":
            diag_before = collect_diagnostics(req)
            if not diag_before["diagnostics"]["atspi"]:
                enable_atspi_if_needed(False)
            portal_auth = None
            if req.get("prompt") and req.get("requestInputInjection"):
                if (
                    diag_before["sessionType"] == "wayland"
                    and "portal-remotedesktop" in diag_before["diagnostics"]["inputBackends"]
                ):
                    gio_mod, _ = try_gi_namespace("Gio", "2.0")
                    glib_mod, _ = try_gi_namespace("GLib", "2.0")
                    portal_auth = request_wayland_portal_input_auth(
                        gio_mod,
                        glib_mod,
                        existing_restore_token=req.get("restoreToken"),
                    )
            next_req = dict(req)
            if portal_auth and portal_auth.get("authorized"):
                next_req["inputInjectionAllowed"] = True
                if portal_auth.get("restoreToken"):
                    next_req["hasPortalRestoreToken"] = True
            diag_after = collect_diagnostics(next_req)
            data = {
                **diag_after,
                "inputAuthorized": bool(
                    (portal_auth and portal_auth.get("authorized"))
                    or (
                        diag_after["sessionType"] == "x11"
                        and bool(diag_after["diagnostics"]["inputBackends"])
                        and bool(req.get("requestInputInjection"))
                    )
                ),
            }
            if portal_auth is not None:
                data["portalAuth"] = portal_auth
                if portal_auth.get("restoreToken"):
                    data["restoreToken"] = portal_auth["restoreToken"]
            write_result(result_path, {"ok": True, "data": data})
            return

        if cmd == "list_apps":
            atspi_mod, err = try_gi_namespace("Atspi", "2.0")
            gio_mod, _ = try_gi_namespace("Gio", "2.0")
            glib_mod, _ = try_gi_namespace("GLib", "2.0")
            ok, probe_err, _ = probe_atspi(atspi_mod, gio_mod, glib_mod)
            if not ok:
                write_result(
                    result_path,
                    {
                        "ok": False,
                        "errorCode": "PROVIDER_UNAVAILABLE",
                        "message": probe_err or err or "AT-SPI2 is unavailable.",
                        "details": {},
                    },
                )
                return
            include_desktop = bool(req.get("includeDesktopEntries", True))
            write_result(result_path, {"ok": True, "data": {"apps": list_apps(atspi_mod, include_desktop_entries=include_desktop)}})
            return

        if cmd == "launch_app":
            write_result(result_path, launch_target_app(req.get("target") or {}))
            return

        if cmd == "get_app_state":
            atspi_mod, err = try_gi_namespace("Atspi", "2.0")
            gio_mod, _ = try_gi_namespace("Gio", "2.0")
            glib_mod, _ = try_gi_namespace("GLib", "2.0")
            ok, probe_err, _ = probe_atspi(atspi_mod, gio_mod, glib_mod)
            if not ok:
                write_result(
                    result_path,
                    {
                        "ok": False,
                        "errorCode": "PROVIDER_UNAVAILABLE",
                        "message": probe_err or err or "AT-SPI2 is unavailable.",
                        "details": {},
                    },
                )
                return
            target = req.get("target") or {}
            app, window, window_id = find_window(atspi_mod, target)
            if window is None:
                write_result(
                    result_path,
                    {
                        "ok": False,
                        "errorCode": "TARGET_NOT_FOUND",
                        "message": "Target Linux application window not found.",
                        "details": {"target": target},
                    },
                )
                return
            session_type = detect_session_type()
            win_bounds = safe_bounds(window, atspi_mod)
            elements, focused_id = walk_elements(window, atspi_mod)
            img, backend_name, shot_err = capture_full_desktop_image(session_type)
            if img is None:
                is_denied = isinstance(shot_err, str) and shot_err.startswith("portal-screenshot-code-")
                write_result(
                    result_path,
                    {
                        "ok": False,
                        "errorCode": "OS_PERMISSION_DENIED" if is_denied else "PROVIDER_CRASHED",
                        "message": f"Unable to capture target window screenshot ({shot_err}).",
                        "details": {"backendError": shot_err, "sessionType": session_type},
                    },
                )
                return
            screenshot = encode_window_screenshot(img, win_bounds, session_type)
            pid = safe_pid(app)
            app_name = (app.get_name() or "").strip()
            write_result(
                result_path,
                {
                    "ok": True,
                    "data": {
                        "appId": target.get("appId") or (f"pid:{pid}" if pid else app_name),
                        "windowId": window_id,
                        "screenshot": screenshot,
                        "display": {
                            "x": 0,
                            "y": 0,
                            "width": screenshot["width"],
                            "height": screenshot["height"],
                            "scaleFactor": screenshot["scaleFactor"],
                            "screenBounds": screenshot["screenBounds"],
                        },
                        "focusedElementId": focused_id,
                        "elements": elements,
                        "providerState": {
                            "processId": pid,
                            "windowId": window_id,
                            "appName": app_name,
                            "desktopId": target.get("desktopId"),
                            "screenshotBackend": backend_name,
                            "windowBounds": win_bounds,
                        },
                    },
                },
            )
            return

        if cmd == "perform_action":
            atspi_mod, err = try_gi_namespace("Atspi", "2.0")
            gio_mod, _ = try_gi_namespace("Gio", "2.0")
            glib_mod, _ = try_gi_namespace("GLib", "2.0")
            ok, probe_err, _ = probe_atspi(atspi_mod, gio_mod, glib_mod)
            if not ok:
                write_result(
                    result_path,
                    {
                        "ok": False,
                        "errorCode": "PROVIDER_UNAVAILABLE",
                        "message": probe_err or err or "AT-SPI2 is unavailable.",
                        "details": {},
                    },
                )
                return
            action = req.get("action") or {}
            if str(action.get("type") or "") == "stop":
                write_result(result_path, {"ok": True, "data": {"ok": True, "action": "stop"}})
                return
            target = req.get("target") or {}
            if str(action.get("type") or "") == "press_key" and not (target.get("windowId") or target.get("processId") or target.get("appName") or target.get("desktopId")):
                write_result(result_path, execute_perform_action(req, None, atspi_mod))
                return
            _, window, _ = find_window(atspi_mod, target)
            if window is None and str(action.get("type") or "") != "press_key":
                write_result(
                    result_path,
                    {
                        "ok": False,
                        "errorCode": "TARGET_NOT_FOUND",
                        "message": "Target Linux application window not found.",
                        "details": {"target": target},
                    },
                )
                return
            write_result(result_path, execute_perform_action(req, window, atspi_mod))
            return

        write_result(
            result_path,
            {
                "ok": False,
                "errorCode": "CAPABILITY_UNSUPPORTED",
                "message": "Unsupported Linux AT-SPI helper command.",
                "details": {"command": cmd},
            },
        )
    except Exception as exc:
        write_result(
            result_path,
            {
                "ok": False,
                "errorCode": "PROVIDER_CRASHED",
                "message": str(exc) or type(exc).__name__,
                "details": {"errorType": type(exc).__name__},
            },
        )


if __name__ == "__main__":
    main()
`;
