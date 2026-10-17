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
        try {
            const pyScript = `
import glob, shutil, sqlite3, os, sys

cookie_dict = {}
home = os.path.expanduser('~')
paths = (
    glob.glob(f'{home}/.var/app/org.mozilla.firefox/.mozilla/firefox/*.default*/cookies.sqlite') +
    glob.glob(f'{home}/.mozilla/firefox/*.default*/cookies.sqlite') +
    glob.glob(f'{home}/snap/firefox/common/.mozilla/firefox/*.default*/cookies.sqlite') +
    [f'{home}/.local/share/pingoose/cookies.sqlite']
)

for p in paths:
    if not os.path.exists(p): continue
    tmp = f'/tmp/pingoose_c_{os.getpid()}_{abs(hash(p))}.sqlite'
    try:
        shutil.copyfile(p, tmp)
        conn = sqlite3.connect(tmp)
        for name, val in conn.execute("SELECT name, value FROM moz_cookies WHERE host LIKE '%intra.42.fr'"):
            cookie_dict[name] = val
        conn.close()
    except Exception:
        pass
    finally:
        if os.path.exists(tmp):
            try: os.remove(tmp)
            except Exception: pass

print('; '.join(f'{k}={v}' for k, v in cookie_dict.items()))
`;
            const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE});
            const proc = launcher.spawnv(['/usr/bin/python3', '-c', pyScript]);
            const [ok, stdout] = proc.communicate_utf8(null, null);
            const res = (stdout || '').trim();
            if (res) return res;
        } catch (_) {}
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
                    let chunks = [];
                    while (true) {
                        const b = stream.read_bytes(65536, null).get_data();
                        if (!b || !b.length) break;
                        chunks.push(ByteArray.toString(b));
                    }
                    const json = JSON.parse(chunks.join(''));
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
        msg.request_headers.append('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0');

        this.session.send_async(msg, null, (s, res) => {
            try {
                const stream = s.send_finish(res);
                let chunks = [];
                while (true) {
                    const b = stream.read_bytes(65536, null).get_data();
                    if (!b || !b.length) break;
                    chunks.push(ByteArray.toString(b));
                }
                const html = chunks.join('');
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
        msg.request_headers.append('Accept', 'application/json, text/javascript, */*; q=0.01');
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
