export const LINUX_ATSPI_HELPER_SCRIPT = String.raw`import argparse
import importlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid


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


def request_wayland_portal_input_auth(gio_mod, glib_mod, existing_restore_token=None, timeout_ms=45000):
    if not gio_mod or not glib_mod:
        return {"authorized": False, "reason": "gio-unavailable"}
    bus = gio_mod.bus_get_sync(gio_mod.BusType.SESSION, None)
    sender = bus.get_unique_name().lstrip(":").replace(".", "_")

    def call_and_wait_response(method_name, parameters, result_sig):
        token = f"katsura_{uuid.uuid4().hex[:12]}"
        expected_path = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"
        box = {"done": False, "code": None, "results": None}
        loop = glib_mod.MainLoop()

        def on_response(_conn, _sender_name, _obj_path, _iface, _signal, params):
            code, results = params.unpack()
            box["code"] = int(code)
            box["results"] = results or {}
            box["done"] = True
            loop.quit()

        sub_id = bus.signal_subscribe(
            "org.freedesktop.portal.Desktop",
            "org.freedesktop.portal.Request",
            "Response",
            expected_path,
            None,
            gio_mod.DBusSignalFlags.NONE,
            on_response,
        )
        timeout_id = glib_mod.timeout_add(timeout_ms, lambda: (loop.quit(), False)[1])
        try:
            call_args = parameters(token)
            bus.call_sync(
                "org.freedesktop.portal.Desktop",
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.RemoteDesktop",
                method_name,
                call_args,
                glib_mod.VariantType(result_sig),
                gio_mod.DBusCallFlags.NONE,
                5000,
                None,
            )
            if not box["done"]:
                loop.run()
        finally:
            bus.signal_unsubscribe(sub_id)
            glib_mod.source_remove(timeout_id)

        if not box["done"]:
            return 2, {"error": "portal-request-timeout"}
        return box["code"], box["results"]

    session_token = f"katsura_sess_{uuid.uuid4().hex[:12]}"
    code, res = call_and_wait_response(
        "CreateSession",
        lambda req_token: glib_mod.Variant(
            "(a{sv})",
            ({
                "handle_token": glib_mod.Variant("s", req_token),
                "session_handle_token": glib_mod.Variant("s", session_token),
            },),
        ),
        "(o)",
    )
    if code != 0:
        return {"authorized": False, "portalResponseCode": code, "reason": "create-session-denied"}

    session_handle = res.get("session_handle")
    if not session_handle:
        return {"authorized": False, "reason": "missing-session-handle"}

    def build_select_options(req_token):
        opts = {
            "handle_token": glib_mod.Variant("s", req_token),
            "types": glib_mod.Variant("u", 3),  # keyboard (1) | pointer (2)
            "persist_mode": glib_mod.Variant("u", 2),  # persist until explicitly revoked
        }
        if existing_restore_token:
            opts["restore_token"] = glib_mod.Variant("s", str(existing_restore_token))
        return glib_mod.Variant("(oa{sv})", (session_handle, opts))

    code, _ = call_and_wait_response("SelectDevices", build_select_options, "(o)")
    if code != 0:
        return {"authorized": False, "portalResponseCode": code, "reason": "select-devices-denied"}

    code, start_res = call_and_wait_response(
        "Start",
        lambda req_token: glib_mod.Variant(
            "(osa{sv})",
            (
                session_handle,
                "",
                {"handle_token": glib_mod.Variant("s", req_token)},
            ),
        ),
        "(o)",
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

        if cmd in ("list_apps", "get_app_state", "perform_action", "launch_app"):
            write_result(
                result_path,
                {
                    "ok": False,
                    "errorCode": "CAPABILITY_UNSUPPORTED",
                    "message": f"Linux AT-SPI helper command not yet enabled: {cmd}",
                    "details": {"command": cmd},
                },
            )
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
