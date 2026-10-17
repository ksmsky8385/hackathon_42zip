/**
 * Agenda / Events polling and parsing service for Pingoose.
 */

const {Gio, GLib, Soup} = imports.gi;
const ByteArray = imports.byteArray;

const AGENDA_ENDPOINT = 'https://profile.intra.42.fr/events/user_events.json';

var AgendaService = class AgendaService {
    constructor(session) {
        this.session = session;
        this.pending = false;
        this.nextPoll = 0;
    }

    poll(identity, onResult) {
        if (!identity || this.pending) return;
        this.pending = true;

        const message = Soup.Message.new('GET', AGENDA_ENDPOINT);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        message.request_headers.append('Accept', 'application/json, text/javascript, */*; q=0.01');
        message.request_headers.append('X-Requested-With', 'XMLHttpRequest');
        message.request_headers.append('Referer', 'https://profile.intra.42.fr/');

        this.session.send_async(message, null, (session, result) => {
            this.pending = false;
            try {
                const stream = session.send_finish(result);
                if (message.status_code === 200) {
                    const bytes = stream.read_bytes(200000, null).get_data();
                    if (bytes && bytes.length) {
                        const raw = JSON.parse(ByteArray.toString(bytes));
                        const items = this.parseEvents(raw);
                        onResult(200, items);
                        return;
                    }
                }
                onResult(message.status_code, null);
            } catch (_) {
                onResult(0, null);
            }
        });
    }

    parseEvents(data) {
        if (!Array.isArray(data)) return [];
        const result = [];
        for (const item of data.slice(0, 50)) {
            if (!item || typeof item !== 'object') continue;
            const title = typeof item.title === 'string' ? item.title.trim().slice(0, 100) : '';
            const start = item.start || item.begin_at;
            if (title && start) {
                result.push({
                    title,
                    start,
                    kind: item.kind || 'event',
                });
            }
        }
        return result;
    }
}

if (typeof module !== 'undefined') {
    module.exports = {AgendaService};
}
