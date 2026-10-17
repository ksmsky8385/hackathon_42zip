#!/usr/bin/env python3
"""
One-Time WebKit Login Window for Pingoose (Hybrid Mode).
Spawns a clean GTK/WebKit window for manual 42 Intra authentication.
Captures the Bearer token upon login, saves session, and closes immediately.
"""

import os
import sys
import json
import base64
from pathlib import Path

import gi
gi.require_version('Gtk', '3.0')
gi.require_version('WebKit2', '4.0')
from gi.repository import Gtk, WebKit2, GLib, Gio

HOME_URL = "https://profile-v3.intra.42.fr/"


class LoginWindow:
    def __init__(self):
        self.state_dir = Path.home() / ".local/state/pingoose"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.data_dir = Path.home() / ".local/share/pingoose"
        self.data_dir.mkdir(parents=True, exist_ok=True)

        self.captured_token = None

        # Persistent WebKit context for remembering cookies
        data_manager = WebKit2.WebsiteDataManager(
            base_data_directory=str(self.data_dir / "profile"),
            base_cache_directory=str(self.data_dir / "cache"),
        )
        self.context = WebKit2.WebContext.new_with_website_data_manager(data_manager)
        cookie_manager = self.context.get_cookie_manager()
        cookie_manager.set_persistent_storage(
            str(self.data_dir / "cookies.sqlite"),
            WebKit2.CookiePersistentStorage.SQLITE,
        )

        self.view = WebKit2.WebView(web_context=self.context)
        self.window = Gtk.Window(title="Pingoose · 42 Intra Login", default_width=960, default_height=700)
        self.window.set_position(Gtk.WindowPosition.CENTER)

        header = Gtk.HeaderBar(title="Pingoose · Intra Login", subtitle="This window closes automatically after login", show_close_button=True)
        self.window.set_titlebar(header)
        self.window.add(self.view)

        self.window.connect("destroy", self.on_destroy)
        self.view.connect("resource-load-started", self.on_resource_load_started)

        self.view.load_uri(HOME_URL)
        self.window.show_all()

    def on_resource_load_started(self, webview, resource, request):
        uri = request.get_uri() or ""
        if "intrapy.intra.42.fr" in uri and request.get_http_method() == "GET":
            headers = request.get_http_headers()
            auth = headers.get_one("Authorization") if headers else None
            if auth and auth.startswith("Bearer eyJ"):
                token = auth.split("Bearer ", 1)[1].strip()
                if not self.captured_token:
                    self.captured_token = token
                    self.save_and_quit(token)

    def save_and_quit(self, token):
        # Save token to session.json
        try:
            payload = token.split(".")[1]
            payload += "=" * ((4 - len(payload) % 4) % 4)
            claims = json.loads(base64.urlsafe_b64decode(payload.encode()))
        except Exception:
            claims = {}

        session_data = {
            "access_token": token,
            "token_data": {
                "access_token": token,
                "expires_in": 300,
            },
            "claims": claims,
        }

        session_file = self.state_dir / "session.json"
        with open(session_file, "w", encoding="utf-8") as f:
            json.dump(session_data, f, indent=2)

        # Output to extension.js via stdout
        print(json.dumps({"status": "success", "token": token}), flush=True)
        GLib.idle_add(Gtk.main_quit)

    def on_destroy(self, *args):
        Gtk.main_quit()


def main():
    Gtk.init(None)
    win = LoginWindow()
    Gtk.main()


if __name__ == "__main__":
    main()
