#!/usr/bin/env python3
"""
Lightweight standalone token refresher and avatar fetcher for Pingoose.
Uses standard Python library (no external dependencies required).
"""

import os
import sys
import json
import sqlite3
import urllib.parse
import urllib.request
import http.cookiejar
from pathlib import Path

AUTH_TOKEN_URL = "https://auth.42.fr/auth/realms/students-42/protocol/openid-connect/token"
CLIENT_ID = "frontend-react"
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0"
DEFAULT_AVATAR = "https://cdn.intra.42.fr/users/a413760d6a5e654f33be49b54cfd824c/slim.jpg"


def find_session_file() -> Path:
    candidates = [
        Path.home() / ".local/state/pingoose/session.json",
        Path(__file__).parent / "session.json",
        Path.home() / "hack42/session.json",
        Path.home() / ".local/share/pingoose/session.json",
    ]
    for p in candidates:
        if p.exists():
            return p
    return candidates[0]


def ensure_avatar_downloaded(avatar_url: str = DEFAULT_AVATAR) -> None:
    avatar_dest = Path.home() / ".local/state/pingoose/profile-avatar"
    if avatar_dest.exists() and avatar_dest.stat().st_size > 1000:
        return

    cj = http.cookiejar.CookieJar()
    # 1. cookies.json
    cookie_file = Path.home() / "hack42/cookies.json"
    if cookie_file.exists():
        try:
            with open(cookie_file) as f:
                for c in json.load(f):
                    cj.set_cookie(http.cookiejar.Cookie(
                        version=0, name=c["name"], value=c["value"], port=None, port_specified=False,
                        domain=c.get("domain", ""), domain_specified=True,
                        domain_initial_dot=c.get("domain", "").startswith("."),
                        path=c.get("path", "/"), path_specified=True,
                        secure=c.get("secure", False), expires=c.get("expires"),
                        discard=False, comment=None, comment_url=None, rest={}
                    ))
        except Exception:
            pass

    # 2. cookies.sqlite
    sqlite_file = Path.home() / ".local/share/pingoose/cookies.sqlite"
    if sqlite_file.exists():
        try:
            conn = sqlite3.connect(sqlite_file)
            for name, val, host, path, exp, sec in conn.execute(
                "SELECT name, value, host, path, expiry, isSecure FROM moz_cookies"
            ):
                cj.set_cookie(http.cookiejar.Cookie(
                    version=0, name=name, value=val, port=None, port_specified=False,
                    domain=host, domain_specified=True, domain_initial_dot=host.startswith("."),
                    path=path, path_specified=True, secure=bool(sec), expires=exp,
                    discard=False, comment=None, comment_url=None, rest={}
                ))
        except Exception:
            pass

    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    req = urllib.request.Request(avatar_url, headers={
        "User-Agent": USER_AGENT,
        "Referer": "https://profile-v3.intra.42.fr/",
    })

    try:
        with opener.open(req, timeout=10) as resp:
            data = resp.read()
            if len(data) > 1000:
                avatar_dest.parent.mkdir(parents=True, exist_ok=True)
                with open(avatar_dest, "wb") as f:
                    f.write(data)
    except Exception:
        pass


def refresh_token(session_path: Path) -> str:
    if not session_path.exists():
        sys.exit(1)

    with open(session_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    token_data = data.get("token_data", {})
    rf = token_data.get("refresh_token")
    if not rf:
        sys.exit(1)

    payload = urllib.parse.urlencode({
        "grant_type": "refresh_token",
        "client_id": CLIENT_ID,
        "refresh_token": rf,
    }).encode("utf-8")

    req = urllib.request.Request(
        AUTH_TOKEN_URL,
        data=payload,
        headers={
            "User-Agent": USER_AGENT,
            "Content-Type": "application/x-www-form-urlencoded",
            "Origin": "https://profile-v3.intra.42.fr",
            "Referer": "https://profile-v3.intra.42.fr/",
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            res = json.loads(resp.read().decode("utf-8"))
            new_acc = res.get("access_token")
            new_rf = res.get("refresh_token")

            if new_acc:
                data["access_token"] = new_acc
                if new_rf:
                    data["token_data"]["refresh_token"] = new_rf
                data["token_data"]["expires_in"] = res.get("expires_in", 300)

                # Persist updated tokens
                try:
                    session_path.parent.mkdir(parents=True, exist_ok=True)
                    with open(session_path, "w", encoding="utf-8") as f:
                        json.dump(data, f, indent=2)
                except Exception:
                    pass

                # Also ensure avatar is downloaded
                ensure_avatar_downloaded()
                return new_acc
    except Exception:
        sys.exit(1)

    sys.exit(1)


def main():
    session_file = find_session_file()
    token = refresh_token(session_file)
    print(token)


if __name__ == "__main__":
    main()
