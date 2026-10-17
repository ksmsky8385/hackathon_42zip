// Seat-to-seat chat: newline-delimited UTF-8 over TCP, compatible with chat.py.
// Pure Gio (no Shell imports) so it can also be exercised from a plain gjs script.
const {Gio, GLib} = imports.gi;
const Signals = imports.signals;
const ByteArray = imports.byteArray;

var PORT = 9000;
var DOMAIN = '42gyeongsan.kr';
var SEAT = /^c[0-9]+r[0-9]+s[0-9]+$/i;
const MAX_LINE = 4096;
const MAX_CONNECTIONS = 8;
const MAX_PER_IP = 2;
const FIRST_LINE_TIMEOUT = 10;
const IDLE_TIMEOUT = 600;
const CONNECT_TIMEOUT = 3;
const LINES_PER_SECOND = 5;
// Control lines start with RS and are never shown; HELLO and ACK do not count towards the rate limit.
const CONTROL = '\x1e';
const UNMETERED = /^\x1e(PINGOOSE\/|ACK )/;
const MAX_HISTORY = 200;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

// Conversation key for a host: "c2r3s4" for cluster seats, otherwise the host itself.
function peerKey(host) {
    host = host.toLowerCase().replace(/\.$/, '');
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return 'localhost';
    const label = host.split('.')[0];
    if (SEAT.test(label) && (host === label || host.endsWith(`.${DOMAIN}`))) return label;
    return host;
}

// "c2r3s4" -> {key: 'c2r3s4', host: 'c2r3s4.42gyeongsan.kr'}; null when unusable.
function normalizePeer(input) {
    const host = String(input ?? '').trim().toLowerCase().replace(/\.$/, '');
    if (!host || host.length > 253) return null;
    if (SEAT.test(host)) return {key: host.toLowerCase(), host: `${host}.${DOMAIN}`};
    if (!HOST.test(host) && !Gio.InetAddress.new_from_string(host)) return null;
    const key = peerKey(host);
    return {key, host: key === 'localhost' ? '127.0.0.1' : host};
}

function now() {
    return GLib.DateTime.new_now_local().format('%H:%M');
}

var ChatService = class ChatService {
    constructor(port = PORT) {
        this.port = port;
        this.state = 'stopped';
        this._peers = new Map();
        this._cancel = new Gio.Cancellable();
        this._connections = 0;
        this._perIp = new Map();
        this._open = new Set();
        this._destroyed = false;
    }

    start() {
        this._stopService();
        const service = new Gio.SocketService();
        try {
            service.add_inet_port(this.port, null);
        } catch (_) {
            service.close();
            this._setState('port-busy');
            return;
        }
        service.connect('incoming', (_service, connection) => {
            this._accept(connection);
            return true;
        });
        service.start();
        this._service = service;
        this._setState('listening');
    }

    get peers() {
        return [...this._peers.values()].sort((a, b) => b.activity - a.activity);
    }

    get unread() {
        let total = 0;
        for (const peer of this._peers.values()) total += peer.unread;
        return total;
    }

    peer(key) {
        return this._peers.get(key) ?? null;
    }

    // Starts (or reuses) a conversation; returns its key, or null for bad input.
    open(input) {
        const target = normalizePeer(input);
        if (!target) return null;
        const peer = this._peer(target.key, target.host);
        if (!peer.connections.length && !peer.connecting) this._connect(peer);
        this.emit('peer-changed', peer.key);
        return peer.key;
    }

    send(key, text) {
        const peer = this._peers.get(key);
        text = String(text ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_LINE);
        if (!peer || !text) return false;
        peer.queue.push(text);
        this._record(peer, 'out', text);
        if (peer.connections.length) this._flush(peer);
        else if (!peer.connecting) this._connect(peer);
        return true;
    }

    markRead(key) {
        const peer = this._peers.get(key);
        if (!peer?.unread) return;
        peer.unread = 0;
        this.emit('peer-changed', key);
    }

    close(key) {
        const peer = this._peers.get(key);
        if (!peer) return;
        this._peers.delete(key);
        for (const conn of [...peer.connections]) this._drop(peer, conn);
        this.emit('peer-changed', key);
    }

    destroy() {
        this._destroyed = true;
        this._cancel.cancel();
        for (const conn of [...this._open]) this._release(conn);
        this._peers.clear();
        this._stopService();
        this.disconnectAll();
    }

    _stopService() {
        if (!this._service) return;
        this._service.stop();
        this._service.close();
        this._service = null;
    }

    _setState(state) {
        this.state = state;
        this.emit('server-state', state);
    }

    _peer(key, host) {
        let peer = this._peers.get(key);
        if (!peer) {
            peer = {key, host, connections: [], queue: [], writing: false, connecting: false,
                history: [], unread: 0, activity: Date.now()};
            this._peers.set(key, peer);
        } else if (host && !peer.host) {
            peer.host = host;
        }
        return peer;
    }

    _alive(peer) {
        return !this._destroyed && this._peers.get(peer.key) === peer;
    }

    _record(peer, dir, text) {
        const entry = {dir, text, time: now()};
        peer.history.push(entry);
        if (peer.history.length > MAX_HISTORY) peer.history.splice(0, peer.history.length - MAX_HISTORY);
        peer.activity = Date.now();
        if (dir === 'in') peer.unread++;
        this.emit('message', peer.key, entry);
    }

    _connect(peer) {
        if (!peer.host || this._connections >= MAX_CONNECTIONS) return;
        peer.connecting = true;
        this.emit('peer-changed', peer.key);
        // Own deadline: SocketClient's timeout would also apply to every later read on the socket.
        const cancel = new Gio.Cancellable();
        const abort = this._cancel.connect(() => cancel.cancel());
        let deadline = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CONNECT_TIMEOUT, () => {
            deadline = 0;
            cancel.cancel();
            return GLib.SOURCE_REMOVE;
        });
        const client = new Gio.SocketClient();
        client.connect_to_host_async(peer.host, this.port, cancel, (_client, result) => {
            let socket = null, error = null;
            try { socket = client.connect_to_host_finish(result); } catch (e) { error = e; }
            if (deadline) GLib.source_remove(deadline);
            this._cancel.disconnect(abort);
            if (this._destroyed) return;
            peer.connecting = false;
            if (!this._alive(peer)) {
                if (socket) this._closeStream({socket});
                return;
            }
            if (!socket || this._connections >= MAX_CONNECTIONS) {
                if (socket) this._closeStream({socket});
                const lost = peer.queue.length;
                peer.queue = [];
                const reason = !socket && !deadline && cancel.is_cancelled() ? 'timed out' : error?.message ?? 'too many connections';
                this._record(peer, 'sys', `연결 실패: ${reason}${lost ? ` (${lost}개 전송 안 됨)` : ''}`);
                this.emit('peer-changed', peer.key);
                return;
            }
            this._connections++;
            this._record(peer, 'sys', `${peer.host} 연결됨`);
            this._attach(peer, this._wrap(socket, null));
        });
    }

    _wrap(socket, ip) {
        const conn = {socket, ip, buffer: new Uint8Array(0), timer: 0, started: ip === null,
            window: 0, lines: 0, closed: false};
        this._open.add(conn);
        return conn;
    }

    _accept(socket) {
        let address;
        try { address = socket.get_remote_address().get_address(); } catch (_) {
            this._closeStream({socket});
            return;
        }
        const ip = address.to_string();
        if (this._connections >= MAX_CONNECTIONS || (this._perIp.get(ip) ?? 0) >= MAX_PER_IP) {
            this._closeStream({socket});
            return;
        }
        this._connections++;
        this._perIp.set(ip, (this._perIp.get(ip) ?? 0) + 1);
        const conn = this._wrap(socket, ip);
        // The first line must arrive soon, even while the reverse lookup below is pending.
        this._arm(conn, FIRST_LINE_TIMEOUT);
        const admit = name => {
            const peer = this._peer(peerKey(name ?? ip), name ?? ip);
            this._record(peer, 'sys', `${name ?? ip} 에서 연결됨`);
            this._attach(peer, conn);
        };
        if (address.get_is_loopback()) {
            admit('localhost');
            return;
        }
        // Only cluster hosts (or the private network they sit on) may open a chat.
        Gio.Resolver.get_default().lookup_by_address_async(address, this._cancel, (resolver, result) => {
            let name = null;
            try { name = resolver.lookup_by_address_finish(result).toLowerCase().replace(/\.$/, ''); } catch (_) { /* No PTR. */ }
            if (this._destroyed || conn.closed) return;
            if (name?.endsWith(`.${DOMAIN}`)) admit(name);
            else if (address.get_is_site_local()) admit(null);
            else this._release(conn);
        });
    }

    // Closes the socket of a connection that is not (or no longer) attached to a peer.
    _release(conn) {
        if (conn.closed) return;
        conn.closed = true;
        this._open.delete(conn);
        if (conn.timer) GLib.source_remove(conn.timer);
        conn.timer = 0;
        this._connections--;
        if (conn.ip !== null) {
            const left = this._perIp.get(conn.ip) - 1;
            if (left) this._perIp.set(conn.ip, left);
            else this._perIp.delete(conn.ip);
        }
        this._closeStream(conn);
    }

    // (Re)starts the inactivity deadline; firing closes the connection.
    _arm(conn, seconds) {
        if (conn.timer) GLib.source_remove(conn.timer);
        conn.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            conn.timer = 0;
            if (conn.peer) this._drop(conn.peer, conn);
            else this._release(conn);
            return GLib.SOURCE_REMOVE;
        });
    }

    _attach(peer, conn) {
        conn.peer = peer;
        peer.connections.push(conn);
        if (conn.started) this._arm(conn, IDLE_TIMEOUT);
        this._read(peer, conn);
        this.emit('peer-changed', peer.key);
        this._flush(peer);
    }

    // Lines are split on raw bytes and decoded one by one, so a multibyte character split
    // across reads stays intact and an over-long line is caught before it is buffered.
    _read(peer, conn) {
        conn.socket.get_input_stream().read_bytes_async(MAX_LINE, GLib.PRIORITY_DEFAULT, this._cancel, (stream, result) => {
            let bytes = null;
            try {
                bytes = stream.read_bytes_finish(result);
            } catch (_) { /* Treated as end of stream. */ }
            if (this._destroyed || conn.closed) return;
            if (!bytes?.get_size()) {
                this._drop(peer, conn);
                return;
            }
            const chunk = bytes.get_data();
            const buffer = new Uint8Array(conn.buffer.length + chunk.length);
            buffer.set(conn.buffer);
            buffer.set(chunk, conn.buffer.length);
            let start = 0;
            for (let end = buffer.indexOf(10); end >= 0; end = buffer.indexOf(10, start)) {
                const line = buffer.subarray(start, end);
                start = end + 1;
                if (line.length > MAX_LINE || !this._line(peer, conn, line)) {
                    this._drop(peer, conn);
                    return;
                }
            }
            conn.buffer = buffer.slice(start);
            if (conn.buffer.length > MAX_LINE) {
                this._drop(peer, conn);
                return;
            }
            this._read(peer, conn);
        });
    }

    // Handles one received line; returns false when the connection must be closed.
    _line(peer, conn, bytes) {
        let text;
        try {
            text = new TextDecoder('utf-8', {fatal: true}).decode(bytes).replace(/\r$/, '');
        } catch (_) {
            return true;
        }
        conn.started = true;
        this._arm(conn, IDLE_TIMEOUT);
        if (!UNMETERED.test(text)) {
            const second = Math.floor(Date.now() / 1000);
            if (conn.window !== second) {
                conn.window = second;
                conn.lines = 0;
            }
            if (++conn.lines > LINES_PER_SECOND) return false;
        }
        if (!text.startsWith(CONTROL) && text.trim() && this._alive(peer)) this._record(peer, 'in', text);
        return true;
    }

    _flush(peer) {
        if (peer.writing || !peer.queue.length || !peer.connections.length) return;
        const conn = peer.connections[peer.connections.length - 1];
        const text = peer.queue.shift();
        peer.writing = true;
        this._arm(conn, IDLE_TIMEOUT);
        conn.socket.get_output_stream().write_all_async(ByteArray.fromString(`${text}\n`), GLib.PRIORITY_DEFAULT,
            this._cancel, (stream, result) => {
                let ok = true;
                try { stream.write_all_finish(result); } catch (_) { ok = false; }
                if (this._destroyed) return;
                peer.writing = false;
                if (!ok) {
                    this._record(peer, 'sys', `전송 실패: ${text}`);
                    this._drop(peer, conn);
                }
                this._flush(peer);
            });
    }

    _drop(peer, conn) {
        const index = peer.connections.indexOf(conn);
        if (index < 0) return;
        peer.connections.splice(index, 1);
        this._release(conn);
        if (!this._alive(peer)) return;
        if (!peer.connections.length) {
            this._record(peer, 'sys', '연결 끊김');
            // Messages typed while the link died go out over a fresh connection.
            if (peer.queue.length) this._connect(peer);
        }
        this.emit('peer-changed', peer.key);
    }

    _closeStream(conn) {
        try { conn.socket.close(null); } catch (_) { /* Already closed. */ }
    }
};
Signals.addSignalMethods(ChatService.prototype);
