/**
 * Evaluation Slots (Manage Slots) Service for Pingoose.
 * Checks open slots and safely deletes them before logout to prevent no-show penalties.
 */

const {Gio, GLib, Soup} = imports.gi;
const ByteArray = imports.byteArray;

const SLOTS_BASE_URL = 'https://profile.intra.42.fr';

var SlotsService = class SlotsService {
    constructor(session) {
        this.session = session || new Soup.Session({timeout: 10, ssl_strict: true, user_agent: 'Pingoose/4'});
    }

    /**
     * Reads the current intra session cookie string from cookies.sqlite or cookies.json
     */
    getCookieString() {
        // 1. Try ~/.local/share/pingoose/cookies.sqlite
        const sqlitePath = GLib.build_filenamev([GLib.get_user_data_dir(), 'pingoose', 'cookies.sqlite']);
        if (GLib.file_test(sqlitePath, GLib.FileTest.EXISTS)) {
            try {
                const pyScript = `
import sqlite3, sys
conn = sqlite3.connect('${sqlitePath}')
cookies = [f"{r[0]}={r[1]}" for r in conn.execute("SELECT name, value FROM moz_cookies WHERE host LIKE '%intra.42.fr'")]
print('; '.join(cookies))
`;
                const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE});
                const proc = launcher.spawnv(['/usr/bin/python3', '-c', pyScript]);
                const [ok, stdout] = proc.communicate_utf8(null, null);
                const res = (stdout || '').trim();
                if (res) return res;
            } catch (_) {}
        }
        return '';
    }

    /**
     * Fetches open available slots for the next 7 days.
     * onResult(statusCode, slotsArray)
     */
    fetchOpenSlots(onResult) {
        const cookie = this.getCookieString();
        if (!cookie) {
            onResult(401, []);
            return;
        }

        const today = new Date();
        const nextWeek = new Date(today.getTime() + 7 * 86400000);
        const fmt = d => d.toISOString().slice(0, 10);
        const url = `${SLOTS_BASE_URL}/slots.json?start=${fmt(today)}&end=${fmt(nextWeek)}`;

        const msg = Soup.Message.new('GET', url);
        msg.request_headers.append('Cookie', cookie);
        msg.request_headers.append('X-Requested-With', 'XMLHttpRequest');
        msg.request_headers.append('Referer', `${SLOTS_BASE_URL}/slots`);
        msg.request_headers.append('Accept', 'application/json, text/javascript, */*; q=0.01');

        this.session.send_async(msg, null, (s, res) => {
            try {
                const stream = s.send_finish(res);
                if (msg.status_code === 200) {
                    const bytes = stream.read_bytes(65536, null).get_data();
                    const json = JSON.parse(ByteArray.toString(bytes));
                    if (Array.isArray(json)) {
                        const available = json.filter(slot => slot && slot.title === 'Available').map(slot => ({
                            id: slot.id,
                            ids: slot.ids || String(slot.id),
                            start: slot.start,
                            end: slot.end,
                            timeText: `${slot.start.slice(5, 10)} ${slot.start.slice(11, 16)} ~ ${slot.end.slice(11, 16)}`,
                        }));
                        onResult(200, available);
                        return;
                    }
                }
                onResult(msg.status_code, []);
            } catch (_) {
                onResult(0, []);
            }
        });
    }

    /**
     * Extracts CSRF token from the slots HTML page.
     * onResult(csrfToken)
     */
    fetchCsrfToken(cookie, onResult) {
        const msg = Soup.Message.new('GET', `${SLOTS_BASE_URL}/slots`);
        msg.request_headers.append('Cookie', cookie);
        msg.request_headers.append('Referer', `${SLOTS_BASE_URL}/`);

        this.session.send_async(msg, null, (s, res) => {
            try {
                const stream = s.send_finish(res);
                const bytes = stream.read_bytes(200000, null).get_data();
                const html = ByteArray.toString(bytes);
                const match = html.match(/<meta\s+name=["']csrf-token["']\s+content=["']([^"']+)["']/i);
                onResult(match ? match[1] : null);
            } catch (_) {
                onResult(null);
            }
        });
    }

    /**
     * Deletes (closes) a specific slot.
     */
    closeSlot(cookie, csrfToken, slot, onResult) {
        const url = `${SLOTS_BASE_URL}/slots/${slot.id}.json`;
        const msg = Soup.Message.new('POST', url);
        msg.request_headers.append('Cookie', cookie);
        if (csrfToken) msg.request_headers.append('X-CSRF-Token', csrfToken);
        msg.request_headers.append('X-Requested-With', 'XMLHttpRequest');
        msg.request_headers.append('Content-Type', 'application/x-www-form-urlencoded; charset=UTF-8');
        msg.request_headers.append('Referer', `${SLOTS_BASE_URL}/slots`);
        msg.request_headers.append('Origin', SLOTS_BASE_URL);

        const body = `_method=delete&ids=${encodeURIComponent(slot.ids)}`;
        msg.set_request('application/x-www-form-urlencoded', Soup.MemoryUse.COPY, body, body.length);

        this.session.send_async(msg, null, (s, res) => {
            try {
                s.send_finish(res);
                onResult(msg.status_code === 200 || msg.status_code === 204);
            } catch (_) {
                onResult(false);
            }
        });
    }

    /**
     * Closes all provided slots sequentially.
     */
    closeAllSlots(slots, onComplete) {
        const cookie = this.getCookieString();
        if (!cookie || !slots || !slots.length) {
            onComplete(true, 0);
            return;
        }

        this.fetchCsrfToken(cookie, csrfToken => {
            let closedCount = 0;
            let index = 0;

            const next = () => {
                if (index >= slots.length) {
                    onComplete(true, closedCount);
                    return;
                }
                const slot = slots[index++];
                this.closeSlot(cookie, csrfToken, slot, success => {
                    if (success) closedCount++;
                    next();
                });
            };
            next();
        });
    }
};

if (typeof module !== 'undefined') {
    module.exports = {SlotsService};
}
