/**
 * Logtime data management and periodic refresh service for Pingoose.
 */

const {Gio, GLib, Soup} = imports.gi;
const ByteArray = imports.byteArray;

const LOGTIME_ENDPOINT = 'https://intrapy.intra.42.fr/api/v1/users/me/locations_stats';

var LogtimeService = class LogtimeService {
    constructor(session, stateDirectory) {
        this.session = session;
        this.stateDirectory = stateDirectory;
        this.logtimeFile = Gio.File.new_for_path(`${stateDirectory}/logtime-probe.json`);
        this.pending = false;
        this.nextRefresh = 0;
    }

    refresh(identity, summarizeLogtime, onResult) {
        if (!identity || this.pending) return;
        this.pending = true;

        const message = Soup.Message.new('GET', LOGTIME_ENDPOINT);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        message.request_headers.append('Authorization', identity.header);
        message.request_headers.append('Content-Type', 'application/json');
        message.request_headers.append('Origin', 'https://profile-v3.intra.42.fr');
        message.request_headers.append('Referer', 'https://profile-v3.intra.42.fr/');

        this.session.send_async(message, null, (session, result) => {
            this.pending = false;
            try {
                const stream = session.send_finish(result);
                if (message.status_code === 200) {
                    const bytes = stream.read_bytes(100000, null).get_data();
                    if (bytes && bytes.length) {
                        const body = JSON.parse(ByteArray.toString(bytes));
                        this.logtimeFile.replace_contents(
                            ByteArray.fromString(JSON.stringify({body})), null, false,
                            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null
                        );
                        const summary = summarizeLogtime(body);
                        onResult(200, summary);
                        return;
                    }
                }
                onResult(message.status_code, null);
            } catch (_) {
                onResult(0, null);
            }
        });
    }

    loadCached(summarizeLogtime) {
        try {
            if (!this.logtimeFile.query_exists(null)) return null;
            const [ok, bytes] = this.logtimeFile.load_contents(null);
            const data = JSON.parse(ByteArray.toString(bytes));
            if (data?.body) return summarizeLogtime(data.body);
        } catch (_) {}
        return null;
    }
}

if (typeof module !== 'undefined') {
    module.exports = {LogtimeService};
}
