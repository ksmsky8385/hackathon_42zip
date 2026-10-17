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
                    self.extract_tokens_and_quit(token)

    def extract_tokens_and_quit(self, token):
        # 1. Try extracting refresh_token from React sessionStorage
        js_code = """
        (function() {
            try {
                for (let i = 0; i < sessionStorage.length; i++) {
                    const k = sessionStorage.key(i);
                    const v = sessionStorage.getItem(k);
                    if (v && v.includes("refresh_token")) return v;
                }
            } catch (_) {}
            return "";
        })()
        """
        def on_js_done(view, result):
            refresh_tok = None
            try:
                js_val = view.run_javascript_finish(result)
                raw = js_val.get_js_value().to_string()
                if raw and "refresh_token" in raw:
                    parsed = json.loads(raw)
                    refresh_tok = parsed.get("refresh_token")
            except Exception:
                pass

            # 2. Fallback: acquire official refresh_token via session cookies PKCE
            if not refresh_tok:
                refresh_tok = self.fetch_refresh_token_via_cookies()

            self.save_and_quit(token, refresh_tok)

        self.view.run_javascript(js_code, None, on_js_done)

    def fetch_refresh_token_via_cookies(self):
        import sqlite3, shutil, tempfile, urllib.request, urllib.parse, http.cookiejar, secrets, hashlib, base64
        sqlite_file = self.data_dir / "cookies.sqlite"
        if not sqlite_file.exists():
            return None

        cj = http.cookiejar.CookieJar()
        try:
            tmp = tempfile.mktemp()
            shutil.copyfile(str(sqlite_file), tmp)
            conn = sqlite3.connect(tmp)
            for name, val, host, path, exp, sec in conn.execute(
                "SELECT name, value, host, path, expiry, isSecure FROM moz_cookies"
            ):
                cj.set_cookie(http.cookiejar.Cookie(
                    version=0, name=name, value=val, port=None, port_specified=False,
                    domain=host, domain_specified=True, domain_initial_dot=host.startswith("."),
                    path=path, path_specified=True, secure=bool(sec), expires=exp,
                    discard=False, comment=None, comment_url=None, rest={"HttpOnly": None}
                ))

            verifier = secrets.token_urlsafe(64)
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
            state = secrets.token_hex(16)
            redirect_uri = "https://profile-v3.intra.42.fr/login/student"

            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, req, fp, code, msg, headers, newurl):
                    return None

            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj), NoRedirect)
            params = urllib.parse.urlencode({
                "client_id": "frontend-react",
                "redirect_uri": redirect_uri,
                "response_type": "code",
                "scope": "openid",
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256"
            })
            auth_url = f"https://auth.42.fr/auth/realms/students-42/protocol/openid-connect/auth?{params}"
            req = urllib.request.Request(auth_url, headers={"User-Agent": "Mozilla/5.0"})

            loc = None
            try:
                resp = opener.open(req, timeout=5)
                loc = resp.headers.get("Location")
            except urllib.error.HTTPError as e:
                loc = e.headers.get("Location")

            if loc and "code=" in loc:
                code = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)["code"][0]
                tok_data = urllib.parse.urlencode({
                    "grant_type": "authorization_code",
                    "client_id": "frontend-react",
                    "code": code,
                    "redirect_uri": redirect_uri,
                    "code_verifier": verifier
                }).encode()
                tok_req = urllib.request.Request(
                    "https://auth.42.fr/auth/realms/students-42/protocol/openid-connect/token",
                    data=tok_data,
                    headers={
                        "User-Agent": "Mozilla/5.0",
                        "Content-Type": "application/x-www-form-urlencoded",
                        "Origin": "https://profile-v3.intra.42.fr",
                        "Referer": "https://profile-v3.intra.42.fr/"
                    }
                )
                with opener.open(tok_req, timeout=5) as tok_resp:
                    res = json.loads(tok_resp.read().decode())
                    return res.get("refresh_token")
        except Exception:
            pass
        return None

    def save_and_quit(self, token, refresh_token=None):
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
                "refresh_token": refresh_token,
                "expires_in": 300,
            },
            "claims": claims,
        }

        session_file = self.state_dir / "session.json"
        with open(session_file, "w", encoding="utf-8") as f:
            json.dump(session_data, f, indent=2)

        # Download avatar image before exiting
        login_name = claims.get("preferred_username", "slim")
        self.download_avatar(login_name)

        # Output to extension.js via stdout
        print(json.dumps({"status": "success", "token": token}), flush=True)
        GLib.idle_add(Gtk.main_quit)

    def download_avatar(self, login="slim"):
        dest_jpg = self.state_dir / "profile-avatar.jpg"
        dest_raw = self.state_dir / "profile-avatar"
        if dest_jpg.exists() and dest_jpg.stat().st_size > 1000:
            return

        import urllib.request, http.cookiejar, sqlite3, shutil, tempfile
        sqlite_file = self.data_dir / "cookies.sqlite"
        if not sqlite_file.exists():
            return

        cj = http.cookiejar.CookieJar()
        try:
            tmp = tempfile.mktemp()
            shutil.copyfile(str(sqlite_file), tmp)
            conn = sqlite3.connect(tmp)
            for name, val, host, path, exp, sec in conn.execute(
                "SELECT name, value, host, path, expiry, isSecure FROM moz_cookies"
            ):
                cj.set_cookie(http.cookiejar.Cookie(
                    version=0, name=name, value=val, port=None, port_specified=False,
                    domain=host, domain_specified=True, domain_initial_dot=host.startswith("."),
                    path=path, path_specified=True, secure=bool(sec), expires=exp,
                    discard=False, comment=None, comment_url=None, rest={}
                ))
            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
            avatar_url = f"https://cdn.intra.42.fr/users/a413760d6a5e654f33be49b54cfd824c/{login}.jpg"
            req = urllib.request.Request(avatar_url, headers={
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
                "Referer": "https://profile-v3.intra.42.fr/",
            })
            with opener.open(req, timeout=5) as resp:
                data = resp.read()
                if len(data) > 1000:
                    with open(dest_jpg, "wb") as f: f.write(data)
                    with open(dest_raw, "wb") as f: f.write(data)
        except Exception:
            pass

    def on_destroy(self, *args):
        Gtk.main_quit()


def main():
    Gtk.init(None)
    win = LoginWindow()
    Gtk.main()


if __name__ == "__main__":
    main()
