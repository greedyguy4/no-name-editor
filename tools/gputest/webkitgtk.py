#!/usr/bin/env python3
"""Open a page in WebKitGTK, the web view the Linux app uses.  Usage: xvfb-run -a python3 webkitgtk.py URL [seconds]"""
import sys
import gi

gi.require_version('Gtk', '3.0')
gi.require_version('WebKit2', '4.1')
from gi.repository import Gtk, WebKit2, GLib  # noqa: E402

view = WebKit2.WebView()
settings = view.get_settings()
settings.set_enable_webgl(True)
settings.set_hardware_acceleration_policy(WebKit2.HardwareAccelerationPolicy.ALWAYS)
settings.set_enable_write_console_messages_to_stdout(True)
window = Gtk.Window()
window.set_default_size(640, 480)
window.add(view)
window.show_all()
view.load_uri(sys.argv[1])
GLib.timeout_add_seconds(int(sys.argv[2]) if len(sys.argv) > 2 else 600, Gtk.main_quit)
view.connect('notify::title', lambda *_: None)
Gtk.main()
