// Seat-to-seat chat: newline-delimited UTF-8 over TCP, compatible with chat.py.
// Pure Gio (no Shell imports) so it can also be exercised from a plain gjs script.
const {Gio, GLib} = imports.gi;
const Signals = imports.signals;
const ByteArray = imports.byteArray;

var PORT = 9000;
var DOMAIN = '42gyeongsan.kr';
var SEAT = /^c[0-9]+r[0-9]+s[0-9]+$/i;
const MAX_LINE = 4096;
const MAX_CONNECTIONS = 16;
const MAX_HISTORY = 200;
const MAX_WIRE_LINE = MAX_LINE * 4;
var MAX_FILE_SIZE = 10 * 1024 * 1024;
const FILE_PREFIX = '\x1ePINGOOSE_FILE_V1 ';
// shortcut: small files use base64 chunks on the chat socket; use a binary stream for larger transfers.
const FILE_CHUNK = 2048;
const MAX_FILES = 4;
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

function validFileName(name) {
    return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' &&
        !/[\/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) && ByteArray.fromString(name).length <= 255;
}

// Keep file and socket I/O asynchronous without globally changing Gio prototypes in Shell.
function io(object, method, args, cancel) {
    return new Promise((resolve, reject) => {
        object[`${method}_async`](...args, GLib.PRIORITY_DEFAULT, cancel, (source, result) => {
            try { resolve(source[`${method}_finish`](result)); } catch (error) { reject(error); }
        });
    });
}

async function writeAll(stream, bytes, cancel) {
    // GBytes owns the buffer for the lifetime of async native I/O, including partial writes.
    for (let offset = 0; offset < bytes.length;) {
        const written = await io(stream, 'write_bytes', [new GLib.Bytes(bytes.subarray(offset))], cancel);
        if (!written) throw new Error('Unable to write file data.');
        offset += written;
    }
}

var ChatService = class ChatService {
    constructor(port = PORT, blocked = []) {
        this.port = port;
        this._blocked = new Set(blocked.map(key => String(key).toLowerCase()));
        this.state = 'stopped';
        this._peers = new Map();
        this._files = new Map();
        this._cancel = new Gio.Cancellable();
        this._connections = 0;
        this._destroyed = false;
    }

    isBlocked(key) {
        const seat = peerKey(key);
        return [...this._blocked].some(rule => rule === seat ||
            (/^c[0-9]+$/.test(rule) && seat.startsWith(`${rule}r`)) ||
            (/^c[0-9]+r[0-9]+$/.test(rule) && seat.startsWith(`${rule}s`)));
    }

    setBlocked(keys) {
        this._blocked = new Set(keys.map(key => String(key).toLowerCase()));
        for (const peer of this.peers) if (this.isBlocked(peer.key)) this.close(peer.key);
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
        if (!SEAT.test(String(input ?? '').trim())) return null;
        const target = normalizePeer(input);
        if (!target || this.isBlocked(target.key)) return null;
        const peer = this._peer(target.key, target.host);
        if (!peer.connections.length && !peer.connecting) this._connect(peer);
        this.emit('peer-changed', peer.key);
        return peer.key;
    }

    send(key, text) {
        const peer = this._peers.get(key);
        text = String(text ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_LINE);
        if (!peer || !text || text.startsWith(FILE_PREFIX) || this.isBlocked(peer.key)) return false;
        peer.queue.push({text});
        this._record(peer, 'out', text);
        if (peer.connections.length) this._flush(peer);
        else if (!peer.connecting) this._connect(peer);
        return true;
    }

    async sendFile(key, path) {
        const peer = this._peers.get(key);
        if (!peer?.connections.length || this.isBlocked(key)) throw new Error('Connect to this seat before sending a file.');
        if (typeof path !== 'string' || !GLib.path_is_absolute(path)) throw new Error('Choose a local file.');
        const file = Gio.File.new_for_path(path);
        const name = file.get_basename();
        if (!validFileName(name)) throw new Error('Unsupported file name.');
        const transfer = this._newFile(peer, peer.connections[peer.connections.length - 1], 'out',
            {id: GLib.uuid_string_random(), name, size: 0});
        try {
            const info = await this._fileIO(transfer, file, 'query_info',
                ['standard::type,standard::size', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS]);
            if (info.get_file_type() !== Gio.FileType.REGULAR) throw new Error('Choose a regular file, not a folder or link.');
            transfer.size = info.get_size();
            if (transfer.size > MAX_FILE_SIZE) throw new Error('Files must be 10 MiB or smaller.');
            await this._fileIO(transfer, file, 'read', [], true);
            if (!this._fileActive(transfer)) return transfer;
            transfer.state = 'offered';
            this._record(peer, 'out', `File: ${name} (${GLib.format_size(transfer.size)})`, transfer);
            this._touchFile(transfer, 120);
            await this._sendFileFrame(peer, transfer.conn,
                {type: 'offer', id: transfer.id, name, size: transfer.size}, transfer);
            return transfer;
        } catch (error) {
            this._failFile(transfer, error);
            throw error;
        }
    }

    async acceptFile(id, path) {
        const transfer = this._files.get(id);
        if (!transfer || transfer.dir !== 'in' || transfer.state !== 'offered') throw new Error('This file offer is no longer available.');
        if (typeof path !== 'string' || !GLib.path_is_absolute(path)) throw new Error('Choose a local save location.');
        transfer.file = Gio.File.new_for_path(path);
        transfer.path = path;
        transfer.state = 'saving';
        this._fileChanged(transfer);
        this._touchFile(transfer);
        try {
            // Exclusive creation also rejects existing symlinks; never replace an existing file.
            await this._fileIO(transfer, transfer.file, 'create', [Gio.FileCreateFlags.PRIVATE], true);
            if (!this._fileActive(transfer)) return;
            transfer.state = 'receiving';
            this._fileChanged(transfer);
            await this._sendFileFrame(transfer.peer, transfer.conn, {type: 'accept', id}, transfer);
        } catch (error) {
            this._failFile(transfer, error);
            throw error;
        }
    }

    cancelFile(id) {
        const transfer = this._files.get(id);
        if (!transfer) return;
        const reject = transfer.dir === 'in' && transfer.state === 'offered';
        this._sendFileFrame(transfer.peer, transfer.conn, {type: reject ? 'reject' : 'cancel', id}).catch(() => {});
        this._finishFile(transfer, reject ? 'rejected' : 'cancelled');
    }

    _newFile(peer, conn, dir, offer) {
        if (this._files.size >= MAX_FILES || [...this._files.values()].some(file => file.peer === peer))
            throw new Error('Another file transfer is active. Wait or cancel it first.');
        const transfer = {...offer, peer, conn, dir, done: 0, state: 'preparing',
            cancel: new Gio.Cancellable(), hash: GLib.Checksum.new(GLib.ChecksumType.SHA256)};
        this._files.set(transfer.id, transfer);
        this._touchFile(transfer);
        return transfer;
    }

    _fileActive(transfer) {
        return this._files.get(transfer.id) === transfer && this._alive(transfer.peer);
    }

    _fileIO(transfer, object, method, args, open = false) {
        if (!this._fileActive(transfer)) return Promise.reject(new Error('Transfer cancelled.'));
        transfer.pending = io(object, method, args, transfer.cancel).then(result => {
            if (open) {
                transfer.stream = result;
                transfer.created = transfer.dir === 'in';
            }
            return result;
        });
        return transfer.pending;
    }

    _touchFile(transfer, seconds = 30) {
        if (!this._fileActive(transfer)) return;
        if (transfer.timer) GLib.source_remove(transfer.timer);
        transfer.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            transfer.timer = 0;
            this._failFile(transfer, new Error('Transfer timed out. Both peers need file-transfer support.'));
            return GLib.SOURCE_REMOVE;
        });
    }

    _fileChanged(transfer) {
        if (this._alive(transfer.peer)) this.emit('file-changed', transfer.peer.key, transfer.id);
    }

    _fileProgress(transfer) {
        this._touchFile(transfer);
        const percent = transfer.size ? Math.floor(transfer.done * 100 / transfer.size) : 100;
        if (percent === transfer.percent) return;
        transfer.percent = percent;
        this._fileChanged(transfer);
    }

    _failFile(transfer, error) {
        if (!this._fileActive(transfer)) return;
        this._sendFileFrame(transfer.peer, transfer.conn, {type: 'cancel', id: transfer.id}).catch(() => {});
        this._finishFile(transfer, 'failed', error.message);
    }

    _finishFile(transfer, state, error = '') {
        if (this._files.get(transfer.id) !== transfer) return;
        this._files.delete(transfer.id);
        if (transfer.timer) GLib.source_remove(transfer.timer);
        transfer.timer = 0;
        transfer.cancel.cancel();
        transfer.state = state;
        transfer.error = error;
        transfer.peer.queue = transfer.peer.queue.filter(item => {
            if (item.transfer !== transfer) return true;
            item.reject(new Error('Transfer cancelled.'));
            return false;
        });
        this._fileChanged(transfer);
        transfer.cleanup = this._cleanupFile(transfer);
    }

    async _cleanupFile(transfer) {
        // Cancellation must finish the current file operation before closing/unlinking its output.
        try { await transfer.pending; } catch (_) { /* The failure is already reported. */ }
        let cleanupError = null;
        if (transfer.stream) {
            try { await io(transfer.stream, 'close', [], null); } catch (error) { cleanupError = error; }
            transfer.stream = null;
        }
        if (transfer.created && transfer.state !== 'complete') {
            try { await io(transfer.file, 'delete', [], null); } catch (error) { cleanupError = error; }
        }
        if (cleanupError) {
            transfer.error += ` Cleanup failed; check ${transfer.path ?? transfer.name}: ${cleanupError.message}`;
            this._fileChanged(transfer);
        }
        transfer.pending = transfer.hash = transfer.conn = transfer.file = null;
    }

    _sendFileFrame(peer, conn, frame, transfer = null) {
        return new Promise((resolve, reject) => {
            if (!this._alive(peer) || this.isBlocked(peer.key) || !peer.connections.includes(conn) ||
                (transfer && !this._fileActive(transfer))) {
                reject(new Error('File connection closed.'));
                return;
            }
            peer.queue.push({text: FILE_PREFIX + JSON.stringify(frame), conn, transfer, resolve, reject});
            this._flush(peer);
        });
    }

    async _sendFileBytes(transfer) {
        try {
            while (this._fileActive(transfer)) {
                const bytes = (await this._fileIO(transfer, transfer.stream, 'read_bytes', [FILE_CHUNK])).toArray();
                if (!this._fileActive(transfer)) return;
                if (!bytes.length) break;
                if (transfer.done + bytes.length > transfer.size) throw new Error('The source file changed size.');
                transfer.hash.update(bytes);
                await this._sendFileFrame(transfer.peer, transfer.conn,
                    {type: 'data', id: transfer.id, data: GLib.base64_encode(bytes)}, transfer);
                if (!this._fileActive(transfer)) return;
                transfer.done += bytes.length;
                this._fileProgress(transfer);
            }
            if (!this._fileActive(transfer)) return;
            if (transfer.done !== transfer.size) throw new Error('The source file changed size.');
            transfer.state = 'confirming';
            this._fileChanged(transfer);
            await this._sendFileFrame(transfer.peer, transfer.conn,
                {type: 'end', id: transfer.id, sha256: transfer.hash.get_string()}, transfer);
        } catch (error) { this._failFile(transfer, error); }
    }

    async _fileFrame(peer, conn, text) {
        const frame = JSON.parse(text);
        if (!frame || typeof frame.id !== 'string' || !/^[a-f0-9-]{36}$/.test(frame.id) ||
            !['offer', 'accept', 'reject', 'cancel', 'data', 'end', 'done'].includes(frame.type))
            throw new Error('Invalid file protocol.');
        if (frame.type === 'offer') {
            if (this._files.has(frame.id)) throw new Error('Duplicate file offer.');
            if (!validFileName(frame.name) || !Number.isSafeInteger(frame.size) || frame.size < 0 || frame.size > MAX_FILE_SIZE) {
                await this._sendFileFrame(peer, conn, {type: 'reject', id: frame.id});
                return;
            }
            let transfer;
            try { transfer = this._newFile(peer, conn, 'in', {id: frame.id, name: frame.name, size: frame.size}); }
            catch (_) { await this._sendFileFrame(peer, conn, {type: 'reject', id: frame.id}); return; }
            transfer.state = 'offered';
            this._touchFile(transfer, 120);
            this._record(peer, 'in', `File: ${frame.name} (${GLib.format_size(frame.size)})`, transfer);
            return;
        }
        const transfer = this._files.get(frame.id);
        // Late frames after cancellation are harmless; never apply another peer's frames.
        if (!transfer || transfer.peer !== peer || transfer.conn !== conn) return;
        if (frame.type === 'reject' || frame.type === 'cancel') {
            this._finishFile(transfer, frame.type === 'reject' ? 'rejected' : 'cancelled');
            return;
        }
        try {
            if (frame.type === 'accept' && transfer.dir === 'out' && transfer.state === 'offered') {
                transfer.state = 'sending';
                this._touchFile(transfer);
                this._fileChanged(transfer);
                this._sendFileBytes(transfer);
            } else if (frame.type === 'data' && transfer.dir === 'in' && transfer.state === 'receiving') {
                if (typeof frame.data !== 'string' || !frame.data.length || frame.data.length > 2732 ||
                    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.data))
                    throw new Error('Invalid file chunk.');
                const bytes = GLib.base64_decode(frame.data);
                if (bytes.length > FILE_CHUNK || transfer.done + bytes.length > transfer.size || GLib.base64_encode(bytes) !== frame.data)
                    throw new Error('Invalid file size or encoding.');
                transfer.pending = writeAll(transfer.stream, bytes, transfer.cancel);
                await transfer.pending;
                if (!this._fileActive(transfer)) return;
                transfer.hash.update(bytes);
                transfer.done += bytes.length;
                this._fileProgress(transfer);
            } else if (frame.type === 'end' && transfer.dir === 'in' && transfer.state === 'receiving') {
                if (transfer.done !== transfer.size || frame.sha256 !== transfer.hash.get_string())
                    throw new Error('Incomplete or damaged file.');
                await this._fileIO(transfer, transfer.stream, 'close', []);
                transfer.stream = null;
                if (!this._fileActive(transfer)) return;
                this._finishFile(transfer, 'complete');
                await this._sendFileFrame(peer, conn, {type: 'done', id: frame.id});
            } else if (frame.type === 'done' && transfer.dir === 'out' && transfer.state === 'confirming') {
                this._finishFile(transfer, 'complete');
            } else throw new Error('Unexpected file message.');
        } catch (error) { this._failFile(transfer, error); }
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
        for (const transfer of this._files.values()) {
            if (transfer.peer === peer) this._finishFile(transfer, 'cancelled');
        }
        for (const item of peer.queue) item.reject?.(new Error('Chat closed.'));
        peer.queue = [];
        for (const conn of [...peer.connections]) this._drop(peer, conn);
        this.emit('peer-changed', key);
    }

    destroy() {
        this._destroyed = true;
        this._cancel.cancel();
        for (const transfer of this._files.values()) this._finishFile(transfer, 'cancelled');
        for (const peer of this._peers.values()) {
            for (const item of peer.queue) item.reject?.(new Error('Chat closed.'));
            peer.queue = [];
            for (const conn of peer.connections) this._closeStream(conn);
        }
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

    _record(peer, dir, text, file = null) {
        if (!this._alive(peer) || this.isBlocked(peer.key)) return;
        const entry = {dir, text, time: now(), file};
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
        const client = new Gio.SocketClient({timeout: 5});
        client.connect_to_host_async(peer.host, this.port, this._cancel, (_client, result) => {
            let conn = null, error = null;
            try { conn = client.connect_to_host_finish(result); } catch (e) { error = e; }
            if (this._destroyed) {
                if (conn) this._closeStream(conn);
                return;
            }
            peer.connecting = false;
            if (!this._alive(peer)) {
                if (conn) this._closeStream(conn);
                return;
            }
            if (!conn) {
                const lost = peer.queue.length;
                peer.queue = [];
                this._record(peer, 'sys', `Connection failed: ${error?.message ?? 'unknown'}${lost ? ` (${lost} messages not sent)` : ''}`);
                this.emit('peer-changed', peer.key);
                return;
            }
            this._connections++;
            this._record(peer, 'sys', `Connected to ${peer.host}`);
            this._attach(peer, conn);
        });
    }

    _accept(conn) {
        if (this._connections >= MAX_CONNECTIONS) {
            this._closeStream(conn);
            return;
        }
        this._connections++;
        let address;
        try { address = conn.get_remote_address().get_address(); } catch (_) {
            this._connections--;
            this._closeStream(conn);
            return;
        }
        const ip = address.to_string();
        const admit = name => {
            if (this._destroyed || this.isBlocked(name ?? ip)) {
                this._connections--;
                this._closeStream(conn);
                return;
            }
            const peer = this._peer(peerKey(name ?? ip), name ?? ip);
            this._record(peer, 'sys', `Connection from ${name ?? ip}`);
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
            if (this._destroyed) {
                this._closeStream(conn);
                return;
            }
            if (name?.endsWith(`.${DOMAIN}`)) admit(name);
            else if (address.get_is_site_local()) {
                // A missing PTR must not bypass a seat block: compare forward DNS addresses.
                const seats = [...this._blocked].filter(key => SEAT.test(key));
                let pending = seats.length;
                let blocked = this._blocked.has(ip) || [...this._blocked].some(rule => /^c[0-9]+(?:r[0-9]+)?$/.test(rule));
                const finish = () => {
                    if (blocked || this._destroyed) { this._connections--; this._closeStream(conn); }
                    else admit(null);
                };
                if (!pending) finish();
                for (const seat of seats) {
                    resolver.lookup_by_name_async(`${seat}.${DOMAIN}`, this._cancel, (dns, lookup) => {
                        try {
                            const addresses = dns.lookup_by_name_finish(lookup);
                            if (this._blocked.has(seat) && addresses.some(value => value.equal(address))) blocked = true;
                        } catch (_) {
                            // Cannot safely identify the sender while a blocked seat is unresolved.
                            if (this._blocked.has(seat)) blocked = true;
                        }
                        if (--pending === 0) finish();
                    });
                }
            }
            else {
                this._connections--;
                this._closeStream(conn);
            }
        });
    }

    _attach(peer, conn) {
        // The five-second SocketClient timeout is for dialing, not user approval or idle chats.
        conn.get_socket().set_timeout(0);
        peer.connections.push(conn);
        this._read(peer, conn, conn.get_input_stream());
        this.emit('peer-changed', peer.key);
        this._flush(peer);
    }

    async _read(peer, conn, input) {
        let pending = new Uint8Array(0);
        try {
            while (this._alive(peer) && peer.connections.includes(conn)) {
                const bytes = (await io(input, 'read_bytes', [4096], this._cancel)).toArray();
                if (!bytes.length) break;
                const buffer = new Uint8Array(pending.length + bytes.length);
                buffer.set(pending);
                buffer.set(bytes, pending.length);
                let start = 0;
                for (let end = 0; end < buffer.length; end++) {
                    if (buffer[end] !== 10) continue;
                    if (end - start > MAX_WIRE_LINE) throw new Error('Chat line too long.');
                    const line = buffer.subarray(start, end);
                    start = end + 1;
                    let text;
                    try { text = ByteArray.toString(line).replace(/\r$/, ''); } catch (_) { continue; }
                    if (!this._alive(peer) || !peer.connections.includes(conn)) return;
                    if (text.startsWith(FILE_PREFIX)) await this._fileFrame(peer, conn, text.slice(FILE_PREFIX.length));
                    else if (text.trim()) this._record(peer, 'in', text.slice(0, MAX_LINE));
                }
                pending = buffer.slice(start);
                if (pending.length > MAX_WIRE_LINE) throw new Error('Chat line too long.');
            }
        } catch (_) { /* EOF, cancellation or invalid framing ends only this connection. */ }
        this._drop(peer, conn);
    }

    _flush(peer) {
        if (peer.writing || !peer.queue.length || !peer.connections.length) return;
        const item = peer.queue.shift();
        const conn = item.conn ?? peer.connections[peer.connections.length - 1];
        peer.writing = true;
        const finish = error => {
            peer.writing = false;
            if (error) item.reject?.(error);
            else item.resolve?.();
            if (this._destroyed) return;
            if (error) {
                if (!item.reject) this._record(peer, 'sys', `Send failed: ${item.text}`);
                this._drop(peer, conn);
            }
            this._flush(peer);
        };
        writeAll(conn.get_output_stream(), ByteArray.fromString(`${item.text}\n`), item.transfer?.cancel ?? this._cancel)
            .then(() => finish(null), finish);
    }

    _drop(peer, conn) {
        const index = peer.connections.indexOf(conn);
        if (index < 0) return;
        peer.connections.splice(index, 1);
        this._connections--;
        for (const transfer of this._files.values()) {
            if (transfer.conn === conn) this._finishFile(transfer, 'failed', 'Connection closed.');
        }
        peer.queue = peer.queue.filter(item => {
            if (item.conn !== conn) return true;
            item.reject(new Error('File connection closed.'));
            return false;
        });
        this._closeStream(conn);
        if (!this._alive(peer)) return;
        if (!peer.connections.length) {
            this._record(peer, 'sys', 'Disconnected');
            // Messages typed while the link died go out over a fresh connection.
            if (peer.queue.length) this._connect(peer);
        }
        this.emit('peer-changed', peer.key);
    }

    _closeStream(conn) {
        try { conn.close(null); } catch (_) { /* Already closed. */ }
    }
};
Signals.addSignalMethods(ChatService.prototype);
