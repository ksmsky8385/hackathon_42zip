// Seat-to-seat chat: newline-delimited UTF-8 over TCP, compatible with chat.py.
// Pure Gio (no Shell imports) so it can also be exercised from a plain gjs script.
// Design: CHAT.md. What this guarantees is "the claimed login sits at this seat", not identity.
const {Gio, GLib} = imports.gi;
const Signals = imports.signals;
const ByteArray = imports.byteArray;

var PORT = 9000;
var DOMAIN = '42gyeongsan.kr';
// Tunable limits (tests override them; see CHAT.md §3).
var LIMITS = {
    linesPerSecond: 5,      // text, MSG and undecodable lines per connection
    ackPerSecond: 20,       // ACK lines per connection, counted separately
    maxIncoming: 6,         // accepted connections; the rest of the table is kept for dialling out
    outgoingReserve: 2,     // total table = maxIncoming + outgoingReserve
    perIp: 2,               // accepted connections per (normalised) source address
    unverifiedIdle: 60,     // s without traffic: chat.py/legacy, claimed or still checking
    trustedIdle: 600,       // s without traffic: seat match or local
    blockTtl: 24 * 3600 * 1000,  // ms a seat/IP block lasts; login blocks are permanent
};
const SEAT = /^c[0-9]+r[0-9]+s[0-9]+$/;
const SEAT_HOST = /^(c[0-9]+r[0-9]+s[0-9]+)\.42gyeongsan\.kr$/;
const LOGIN = /^[a-z0-9_-]{1,64}$/;
const MAX_LINE = 4096;
const MAX_TEXT = 1000;
const MAX_NAME = 128;
const FIRST_LINE_TIMEOUT = 10;
const CONNECT_TIMEOUT = 3;
const HELLO_TIMEOUT = 3;
const LOOKUP_TIMEOUT = 5;
const LOOKUP_FRESH = 60000;
const NOT_FOUND_TTL = 30000;
const LOOKUPS_PER_MINUTE = 10;
const INCOMING_LOOKUPS_PER_MINUTE = 5;
const WAITING_RETRY = 30;
const MAX_HISTORY = 200;
const ACK_TIMEOUT = 5;
const MAX_SEEN = 500;
const SAVE_DELAY = 1;
const KINDS = ['login', 'seat', 'local'];
const TRUSTS = ['checking', 'waiting', 'match', 'claimed', 'absent', 'local', 'seat'];
// Control lines start with RS and are never shown; HELLO and ACK do not count towards the rate limit.
const CONTROL = '\x1e';
const HELLO = '\x1ePINGOOSE/1 ';
const MSG = '\x1eMSG ';
const ACK = '\x1eACK ';
const MSG_LINE = /^\x1eMSG ([a-z0-9]{12}) (.*)$/;
const ACK_LINE = /^\x1eACK ([a-z0-9]{12})$/;
const REMOTE_ID = /^[a-z0-9]{12}$/;
const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

// Cluster seat of a host name ('C2R3S4.42gyeongsan.kr.' -> 'c2r3s4'), or null.
function seatOf(host) {
    const name = String(host ?? '').toLowerCase().replace(/\.$/, '');
    if (SEAT.test(name)) return name;
    return SEAT_HOST.exec(name)?.[1] ?? null;
}

function randomId() {
    let id = '';
    for (let i = 0; i < 12; i++) id += ID_CHARS[GLib.random_int_range(0, ID_CHARS.length)];
    return id;
}

// One spelling per address: IPv4-mapped IPv6 becomes IPv4, IPv6 is canonical (lowercase, compressed).
// Keys, per-IP limits, lookup sources, IP blocks and FCrDNS all compare this form.
function normalizeIp(value) {
    const address = Gio.InetAddress.new_from_string(String(value ?? ''));
    if (!address) return null;
    const text = address.to_string();
    return /^::ffff:([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$/.exec(text)?.[1] ?? text;
}

// Logins that could pass for another kind of key are never looked up or promoted.
function reservedLogin(login) {
    return SEAT.test(login) || login === 'local';
}

// File name for a conversation, prefixed by kind so keys of different kinds (and blocked.json)
// can never collide; the in-memory key stays as in §12. Null when it must not be stored.
function fileName(kind, key, seat) {
    if (kind === 'local') return key === 'local' ? 'local.json' : null;
    if (kind === 'login') return LOGIN.test(key) && !reservedLogin(key) ? `login-${key}.json` : null;
    if (kind !== 'seat') return null;
    if (seat) return key === seat && SEAT.test(key) ? `seat-${key}.json` : null;
    // ':' becomes '-' in the file name only; the key keeps the normalised address.
    return normalizeIp(key) === key ? `ip-${key.replace(/:/g, '-')}.json` : null;
}

function parseHello(text) {
    let hello;
    try { hello = JSON.parse(text.slice(HELLO.length)); } catch (_) { return null; }
    if (!hello || typeof hello !== 'object' || Array.isArray(hello)) return null;
    if (typeof hello.login !== 'string' || !LOGIN.test(hello.login)) return null;
    if (hello.name !== undefined && (typeof hello.name !== 'string' || hello.name.length > MAX_NAME)) return null;
    return {login: hello.login};
}

function systemDns(cancel) {
    return {
        reverse(ip, callback) {
            Gio.Resolver.get_default().lookup_by_address_async(Gio.InetAddress.new_from_string(ip), cancel, (resolver, result) => {
                let name = null;
                try { name = resolver.lookup_by_address_finish(result); } catch (_) { /* No PTR. */ }
                callback(name);
            });
        },
        forward(host, callback) {
            Gio.Resolver.get_default().lookup_by_name_async(host, cancel, (resolver, result) => {
                let addresses = [];
                try { addresses = resolver.lookup_by_name_finish(result).map(address => address.to_string()); } catch (_) { /* No address. */ }
                callback(addresses);
            });
        },
    };
}

var ChatService = class ChatService {
    // dns, clock and peerPort exist for tests; the extension passes only the §12 options.
    constructor({port = PORT, stateDir = null, identity = null, requestLookup = () => {},
        dns = null, clock = () => Date.now(), peerPort = null} = {}) {
        this.port = port;
        this.state = 'stopped';
        this.seat = seatOf(GLib.get_host_name());
        this._stateDir = stateDir;
        this._identity = identity;
        this._requestLookup = requestLookup;
        this._cancel = new Gio.Cancellable();
        this._dns = dns ?? systemDns(this._cancel);
        this._now = clock;
        this._peerPort = peerPort ?? port;
        this._avatarDir = GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose']);
        this._convs = new Map();
        this._open = new Set();
        this._perIp = new Map();
        this._timers = new Set();
        this._cache = new Map();
        this._inflight = new Map();
        this._budget = [];
        this._sources = new Map();
        this._acks = new Map();
        this._waiting = new Set();
        this._wake = 0;
        this._blocked = [];
        this._destroyed = false;
        this._load();
    }

    // --- §12.1 lifetime -------------------------------------------------------------------------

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

    retryListen() {
        this.start();
    }

    setIdentity(identity) {
        this._identity = identity;
    }

    // A {type: 'chat-user'} message from the helper, passed through untouched by the extension.
    lookupResult(message) {
        if (this._destroyed || message?.type !== 'chat-user' || typeof message.login !== 'string') return;
        const login = message.login;
        if (!LOGIN.test(login)) return;
        // Cached even when it arrives after the 5s timeout: the helper is slow, not wrong.
        const now = this._now();
        let result;
        if (message.error) {
            result = {login, error: ['not-found', 'login-needed', 'rate-limited'].includes(message.error) ? message.error : 'rate-limited'};
            if (result.error === 'not-found') this._cache.set(login, {result, fetched: now, expires: now + NOT_FOUND_TTL});
        } else {
            result = {login, seat: seatOf(message.seat), name: typeof message.name === 'string' ? message.name.slice(0, MAX_NAME) : null,
                avatar: message.avatar ? GLib.build_filenamev([this._avatarDir, `chat-avatar-${login}`]) : null};
            this._cache.set(login, {result, fetched: now, expires: now + LOOKUP_FRESH});
        }
        this._settleLookup(login, result);
    }

    destroy() {
        this._destroyed = true;
        this._cancel.cancel();
        // Only conversations with unsaved changes are written, synchronously.
        for (const conv of this._convs.values()) {
            if (conv._dirty || conv._writing) this._saveNow(conv);
        }
        for (const conn of [...this._open]) this._release(conn);
        for (const id of this._timers) GLib.source_remove(id);
        this._timers.clear();
        this._inflight.clear();
        this._stopService();
        this.disconnectAll();
    }

    // --- §12.2 state ----------------------------------------------------------------------------

    get unread() {
        let total = 0;
        for (const conv of this._convs.values()) if (!conv.request && !this._isBlocked(conv)) total += conv.unread;
        return total;
    }

    get conversations() {
        return [...this._convs.values()].filter(conv => !this._isBlocked(conv))
            .sort((a, b) => b.lastActivity - a.lastActivity);
    }

    // Blocked conversations are hidden like in the list; unblock() brings them back.
    conversation(key) {
        const conv = this._convs.get(key);
        return conv && !this._isBlocked(conv) ? conv : null;
    }

    // --- §12.3 commands -------------------------------------------------------------------------

    open(input) {
        const text = String(input ?? '').trim().toLowerCase();
        let conv;
        if (text === 'localhost' || text === 'local') {
            conv = this._conversation('local', 'local');
        } else if (seatOf(text)) {
            conv = this._conversation(seatOf(text), 'seat', {seat: seatOf(text)});
        } else if (LOGIN.test(text)) {
            conv = this._conversation(text, 'login');
        } else {
            this.emit('open-failed', input, 'invalid');
            return {error: 'invalid'};
        }
        conv.request = false;
        // Only the attempt started here reports open-failed, and never before open() returns.
        conv._opening = input;
        this._changed(conv);
        this._timeout(0, () => {
            if (this._alive(conv) && !this._sender(conv)) this._dial(conv);
        });
        return {key: conv.key};
    }

    send(key, text) {
        const conv = this._convs.get(key);
        // Control characters would let a message pose as a protocol line. The limit counts UTF-16
        // units (§12.3); a surrogate half left at the cut would go out as U+FFFD, so it is dropped.
        text = String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_TEXT)
            .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
        if (!conv || !text || this._isBlocked(conv)) return false;
        conv.request = false;
        const entry = this._entry(conv, 'out', text, null, 'sending');
        conv._outbox.push(entry);
        this._flush(conv);
        return true;
    }

    // Same id as before, so a receiver that already has it only ACKs again.
    resend(key, entryId) {
        const conv = this._convs.get(key);
        const entry = conv?.history.find(item => item.id === entryId && item.dir === 'out');
        if (!entry || entry.state !== 'unconfirmed') return;
        this._setEntry(conv, entry, 'sending');
        conv._outbox.push(entry);
        this._flush(conv);
    }

    markRead(key) {
        const conv = this._convs.get(key);
        if (!conv?.unread) return;
        conv.unread = 0;
        this._changed(conv);
    }

    remove(key) {
        const conv = this._convs.get(key);
        if (!conv) return;
        this._discard(conv);
        for (const conn of [...conv._conns]) this._drop(conn);
        this.emit('conversation-removed', key);
    }

    // Login rule for a seat match (or a conversation I opened by login), seat/IP otherwise:
    // a login that was only claimed never enters the list.
    block(key) {
        const conv = this._convs.get(key);
        if (!conv) return;
        // A seat or IP is someone else's tomorrow, so those rules expire.
        const expiresAt = this._now() + LIMITS.blockTtl;
        let rule;
        if (conv.kind === 'login') rule = this._rule('login', conv.key, null);
        else if (conv.kind === 'local') rule = this._rule('seat', 'local', expiresAt);
        else if (conv.seat) rule = this._rule('seat', conv.seat, expiresAt);
        else rule = this._rule('ip', conv.key, expiresAt);
        if (!this._rules().some(other => other.id === rule.id)) this._blocked.push(rule);
        this._saveBlocked();
        for (const conn of [...conv._conns]) this._drop(conn);
        this.emit('conversation-removed', key);
    }

    unblock(blockId) {
        const index = this._blocked.findIndex(rule => rule.id === blockId);
        if (index < 0) return;
        const [rule] = this._blocked.splice(index, 1);
        this._saveBlocked();
        for (const conv of this._convs.values()) {
            if (this._matches(rule, conv)) this._changed(conv);
        }
    }

    get blocked() {
        return this._rules().map(({id, label}) => ({id, label}));
    }

    // --- internals: conversations ---------------------------------------------------------------

    _setState(state) {
        this.state = state;
        this.emit('server-state', state);
    }

    _conversation(key, kind, fields = {}) {
        let conv = this._convs.get(key);
        if (conv) return conv;
        conv = {key, kind, trust: kind === 'login' ? 'checking' : kind === 'local' ? 'local' : 'seat',
            login: null, claimedLogin: null, name: null, avatar: null, seat: null, online: false, request: false,
            unread: 0, lastActivity: Date.now(), history: [],
            _conns: [], _outbox: [], _seen: [], _dialing: false, _retry: 0, _opening: null, ...fields};
        this._convs.set(key, conv);
        return conv;
    }

    _alive(conv) {
        return !this._destroyed && this._convs.get(conv.key) === conv;
    }

    // Every DNS, lookup and timer callback re-checks this: a result is only ever for the
    // connection it was started for, and only while that connection is still attached.
    _usable(conn) {
        return !this._destroyed && !conn.closed && !!conn.conv && this._alive(conn.conv) && conn.conv._conns.includes(conn);
    }

    _changed(conv) {
        conv.online = conv._conns.some(conn => conv.kind !== 'login' || conn.verified);
        if (!this._alive(conv)) return;
        this._dirty(conv);
        if (!this._isBlocked(conv)) this.emit('conversation-changed', conv.key);
    }

    _discard(conv) {
        if (this._convs.get(conv.key) === conv) this._convs.delete(conv.key);
        conv._deleted = true;
        this._waiting.delete(conv);
        this._clearTimer(conv._retry);
        this._clearTimer(conv._saveTimer);
        conv._saveTimer = 0;
        try { this._file(conv)?.delete(null); } catch (_) { /* Never saved. */ }
    }

    _matches(rule, conv) {
        if (rule.kind === 'login') return conv.kind === 'login' && conv.key === rule.value;
        if (rule.kind === 'seat') return conv.kind === 'local' ? rule.value === 'local' : conv.kind === 'seat' && conv.seat === rule.value;
        return conv.kind === 'seat' && !conv.seat && conv.key === rule.value;
    }

    _isBlocked(conv) {
        return this._rules().some(rule => this._matches(rule, conv));
    }

    _setTrust(conv, trust) {
        conv.trust = trust;
        if (trust !== 'match') conv.login = conv.name = conv.avatar = null;
        this._changed(conv);
    }

    _entry(conv, dir, text, conn, state = null) {
        const entry = {id: randomId(), connId: conn?.id ?? null, dir, text, ts: Date.now(), state};
        conv.history.push(entry);
        if (conv.history.length > MAX_HISTORY) conv.history.splice(0, conv.history.length - MAX_HISTORY);
        conv.lastActivity = entry.ts;
        if (dir === 'in') conv.unread++;
        this.emit('entry-added', conv.key, entry);
        if (dir === 'in' && !conv.request && ['match', 'local', 'seat'].includes(conv.trust))
            this.emit('notify', conv.key, entry);
        this._changed(conv);
        return entry;
    }

    _setEntry(conv, entry, state) {
        if (entry.state === state) return;
        entry.state = state;
        this._dirty(conv);
        this.emit('entry-changed', conv.key, entry.id);
    }

    _timeout(seconds, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, seconds * 1000, () => {
            this._timers.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(id);
        return id;
    }

    _clearTimer(id) {
        if (!id || !this._timers.delete(id)) return;
        GLib.source_remove(id);
    }

    // --- internals: lookups (§5) ----------------------------------------------------------------

    // callback({login, seat, name, avatar} | {login, error}); merged per login, cached, budgeted.
    _lookup(login, {incoming = false, source = null, force = false}, callback) {
        const now = this._now();
        if (force) this._cache.delete(login);
        const cached = this._cache.get(login);
        if (cached && now < cached.expires) {
            callback(cached.result);
            return;
        }
        const pending = this._inflight.get(login);
        if (pending) {
            pending.callbacks.push(callback);
            return;
        }
        this._budget = this._budget.filter(use => now - use.at < 60000);
        const incomingUsed = this._budget.filter(use => use.incoming).length;
        const lastFromSource = this._sources.get(source);
        if (this._budget.length >= LOOKUPS_PER_MINUTE ||
            (incoming && (incomingUsed >= INCOMING_LOOKUPS_PER_MINUTE || (lastFromSource !== undefined && now - lastFromSource < 60000)))) {
            callback({login, error: 'rate-limited'});
            return;
        }
        this._budget.push({at: now, incoming});
        if (incoming) this._sources.set(source, now);
        const timer = this._timeout(LOOKUP_TIMEOUT, () => this._settleLookup(login, {login, error: 'timeout'}));
        this._inflight.set(login, {callbacks: [callback], timer});
        this._requestLookup(login);
    }

    _settleLookup(login, result) {
        const pending = this._inflight.get(login);
        if (!pending) return;
        this._inflight.delete(login);
        this._clearTimer(pending.timer);
        for (const callback of pending.callbacks) {
            if (this._destroyed) return;
            callback(result);
        }
    }

    _fresh(login, seat) {
        const cached = this._cache.get(login);
        return !!cached && !cached.result.error && cached.result.seat === seat && this._now() - cached.fetched <= LOOKUP_FRESH;
    }

    // --- internals: dialing and the send gate (§4.4) --------------------------------------------

    _dial(conv) {
        if (this._destroyed || conv._dialing || this._isBlocked(conv)) return;
        if (conv.kind === 'login') {
            if (!this._waitForSlot(conv)) this._gate(conv);
            return;
        }
        const target = conv.kind === 'local' ? 'local' : conv.seat;
        if (!target) {
            // An unverified IP is never dialled back.
            this._undeliverable(conv);
            return;
        }
        if (this._waitForSlot(conv)) return;
        conv._dialing = true;
        this._connect(target, conn => {
            conv._dialing = false;
            if (!this._alive(conv)) {
                if (conn) this._release(conn);
                return;
            }
            if (!conn) {
                this._entry(conv, 'sys', '자리에 없거나 Pingoose가 꺼져 있어요', null);
                this._undeliverable(conv);
                return;
            }
            this._attach(conv, conn);
            this._write(conn, this._hello());
            this._entry(conv, 'sys', `${conv.key} 연결됨`, conn);
            // Give a Pingoose a moment to answer so messages carry ids; chat.py gets them plain afterwards.
            conn.greeting = this._timeout(HELLO_TIMEOUT, () => this._greeted(conn));
        });
    }

    _gate(conv) {
        conv._dialing = true;
        this._clearTimer(conv._retry);
        if (conv.trust !== 'match' || !conv.online) this._setTrust(conv, 'checking');
        let settled = false;
        const fail = reason => {
            if (settled || !this._alive(conv)) return;
            settled = true;
            conv._dialing = false;
            // Another (incoming) connection may have been verified meanwhile.
            if (this._sender(conv)) {
                this._flush(conv);
                return;
            }
            this._gateFailed(conv, reason);
        };
        const attempt = (seat, forced) => this._connect(seat, conn => {
            if (!this._alive(conv)) {
                if (conn) this._release(conn);
                return;
            }
            if (!conn) {
                fail('unreachable');
                return;
            }
            this._attach(conv, conn);
            const wait = this._timeout(HELLO_TIMEOUT, () => {
                // chat.py never answers; login conversations deliberately leave it out.
                this._drop(conn);
                fail('unreachable');
            });
            conn.onLost = () => {
                this._clearTimer(wait);
                fail('unreachable');
            };
            conn.onHello = hello => {
                this._clearTimer(wait);
                conn.onLost = null;
                const same = hello.login === conv.key;
                if (same && this._fresh(conv.key, seat)) {
                    settled = true;
                    conv._dialing = false;
                    this._verify(conn, this._cache.get(conv.key).result);
                    return;
                }
                if (!same) this._drop(conn);
                if (forced) {
                    if (same) this._drop(conn);
                    fail('mismatch');
                    return;
                }
                if (!same) this._entry(conv, 'sys', '그 자리에 다른 사람이 있어요. 다시 찾아볼게요', null);
                // One forced re-lookup per new connection, never per message.
                this._lookup(conv.key, {force: true}, result => {
                    if (!this._alive(conv) || settled) return;
                    if (same && !this._usable(conn)) {
                        fail('unreachable');
                        return;
                    }
                    if (same && !result.error && result.seat === seat) {
                        settled = true;
                        conv._dialing = false;
                        this._verify(conn, result);
                        return;
                    }
                    if (same) this._drop(conn);
                    if (result.error) fail(result.error);
                    else if (!result.seat) fail('absent');
                    else if (result.seat !== seat) attempt(result.seat, true);
                    else fail('mismatch');
                });
            };
            this._write(conn, this._hello());
        });
        this._lookup(conv.key, {}, result => {
            if (!this._alive(conv)) return;
            if (result.error) fail(result.error);
            else if (!result.seat) fail('absent');
            else attempt(result.seat, false);
        });
    }

    _gateFailed(conv, reason) {
        const login = conv.key;
        const opening = conv._opening;
        conv._opening = null;
        const report = why => {
            if (opening !== null) this.emit('open-failed', opening, why);
        };
        if (reason === 'rate-limited' || reason === 'timeout' || reason === 'login-needed') {
            this._setTrust(conv, 'waiting');
            for (const entry of conv._outbox) this._setEntry(conv, entry, 'waiting');
            if (reason === 'login-needed') this._entry(conv, 'sys', '인트라 로그인이 필요해요', null);
            if (reason !== 'timeout') report(reason);
            if (conv._outbox.length && reason !== 'login-needed')
                conv._retry = this._timeout(WAITING_RETRY, () => { conv._retry = 0; if (conv._outbox.length) this._dial(conv); });
            return;
        }
        this._setTrust(conv, 'absent');
        if (reason === 'absent') {
            // Messages stay queued until the next attempt.
            this._entry(conv, 'sys', `@${login} 님은 지금 클러스터에 없어요`, null);
            report('absent');
            return;
        }
        if (reason === 'not-found') {
            report('not-found');
            // A login that does not exist and was never talked to leaves nothing behind.
            if (!conv.history.some(entry => entry.dir !== 'sys')) {
                for (const conn of [...conv._conns]) this._drop(conn);
                this._discard(conv);
                this.emit('conversation-removed', conv.key);
                return;
            }
            this._entry(conv, 'sys', `@${login}를 찾을 수 없어요`, null);
        } else if (reason === 'unreachable') {
            this._entry(conv, 'sys', '자리에 없거나 Pingoose가 꺼져 있어요', null);
        }
        this._undeliverable(conv);
    }

    _undeliverable(conv) {
        for (const entry of conv._outbox.splice(0)) this._setEntry(conv, entry, 'unconfirmed');
    }

    _hello() {
        const {login = '', name} = this._identity ?? {};
        return `${HELLO}${JSON.stringify({login, name: typeof name === 'string' ? name.slice(0, MAX_NAME) : undefined})}`;
    }

    // Connects to a seat ('local' = this machine) with a 3s deadline; done(conn | null).
    _connect(seat, done) {
        if (!this._slotFree()) {
            done(null);
            return;
        }
        const dial = ip => {
            if (this._destroyed) return;
            if (!ip) {
                done(null);
                return;
            }
            // Own deadline: SocketClient's timeout would also apply to every later read on the socket.
            const cancel = new Gio.Cancellable();
            const abort = this._cancel.connect(() => cancel.cancel());
            const deadline = this._timeout(CONNECT_TIMEOUT, () => cancel.cancel());
            const client = new Gio.SocketClient();
            client.connect_to_host_async(ip, this._peerPort, cancel, (_client, result) => {
                let socket = null;
                try { socket = client.connect_to_host_finish(result); } catch (_) { /* Reported as null. */ }
                this._clearTimer(deadline);
                this._cancel.disconnect(abort);
                if (this._destroyed) return;
                if (socket && !this._slotFree()) {
                    this._release(this._wrap(socket, null));
                    socket = null;
                }
                if (!socket) {
                    done(null);
                    return;
                }
                const conn = this._wrap(socket, null);
                conn.seat = seat;
                done(conn);
            });
        };
        if (seat === 'local') dial('127.0.0.1');
        else this._dns.forward(`${seat}.${DOMAIN}`, addresses => dial(addresses[0]));
    }

    // --- internals: connections -----------------------------------------------------------------

    _wrap(socket, ip) {
        const conn = {id: randomId(), socket, ip, outgoing: ip === null, seat: null, conv: null,
            buffer: new Uint8Array(0), timer: 0, started: ip === null, window: 0, lines: 0, acks: 0, closed: false,
            hello: null, verified: false, greeting: 0, writes: [], writing: false, onHello: null, onLost: null};
        this._open.add(conn);
        return conn;
    }

    _accept(socket) {
        let address;
        try { address = socket.get_remote_address().get_address(); } catch (_) {
            try { socket.close(null); } catch (_e) { /* Already closed. */ }
            return;
        }
        const ip = normalizeIp(address.to_string());
        const accepted = [...this._open].filter(conn => !conn.outgoing).length;
        if (!ip || this._destroyed || accepted >= LIMITS.maxIncoming || !this._slotFree() ||
            (this._perIp.get(ip) ?? 0) >= LIMITS.perIp) {
            try { socket.close(null); } catch (_) { /* Already closed. */ }
            return;
        }
        this._perIp.set(ip, (this._perIp.get(ip) ?? 0) + 1);
        const conn = this._wrap(socket, ip);
        // The first line must arrive soon, even while the seat lookup below is pending.
        this._arm(conn, FIRST_LINE_TIMEOUT);
        if (Gio.InetAddress.new_from_string(ip).get_is_loopback()) {
            conn.seat = 'local';
            this._admit(conn);
            return;
        }
        // FCrDNS: the PTR name must be a cluster seat whose forward lookup contains this IP.
        this._dns.reverse(ip, name => {
            if (this._destroyed || conn.closed) return;
            const seat = seatOf(name);
            if (!seat) {
                this._admit(conn);
                return;
            }
            this._dns.forward(`${seat}.${DOMAIN}`, addresses => {
                if (this._destroyed || conn.closed) return;
                if (addresses.map(normalizeIp).includes(ip)) conn.seat = seat;
                this._admit(conn);
            });
        });
    }

    // Files an incoming connection under its seat, 'local', or (unverified) its IP.
    _admit(conn) {
        if (this._rules().some(rule => (rule.kind === 'seat' && rule.value === conn.seat) || (rule.kind === 'ip' && rule.value === conn.ip))) {
            this._release(conn);
            return;
        }
        let conv;
        if (conn.seat === 'local') conv = this._conversation('local', 'local');
        else if (conn.seat) conv = this._conversation(conn.seat, 'seat', {seat: conn.seat});
        else conv = this._conversation(conn.ip, 'seat', {trust: 'claimed', request: true});
        this._attach(conv, conn);
        this._entry(conv, 'sys', `${conn.seat && conn.seat !== 'local' ? conn.seat : conn.ip} 에서 연결됨`, conn);
    }

    _attach(conv, conn) {
        conn.conv = conv;
        conv._conns.push(conn);
        if (conn.started) this._arm(conn, this._idle(conn));
        this._read(conn);
        this._changed(conv);
    }

    // Closes the socket of a connection, attached or not.
    _release(conn) {
        if (conn.closed) return;
        conn.closed = true;
        this._open.delete(conn);
        if (conn.timer) GLib.source_remove(conn.timer);
        conn.timer = 0;
        if (conn.ip !== null) {
            const left = this._perIp.get(conn.ip) - 1;
            if (left) this._perIp.set(conn.ip, left);
            else this._perIp.delete(conn.ip);
        }
        try { conn.socket.close(null); } catch (_) { /* Already closed. */ }
        if (this._waiting.size && !this._wake) this._wake = this._timeout(0, () => {
            this._wake = 0;
            for (const conv of [...this._waiting]) {
                if (!this._slotFree()) break;
                this._waiting.delete(conv);
                if (this._alive(conv) && !this._sender(conv)) this._dial(conv);
            }
        });
    }

    // Accepted connections can take at most maxIncoming entries, so dialling out always has
    // outgoingReserve slots unless my own connections use them.
    _slotFree() {
        return this._open.size < LIMITS.maxIncoming + LIMITS.outgoingReserve;
    }

    // Without a free slot the conversation keeps its queue ('sending') until one is released.
    _waitForSlot(conv) {
        if (this._slotFree()) return false;
        this._waiting.add(conv);
        return true;
    }

    // Inactivity allowed before closing: the first line must come quickly; after that,
    // only seat-matched and local connections are kept for long.
    _idle(conn) {
        if (!conn.started) return FIRST_LINE_TIMEOUT;
        return conn.verified || conn.seat === 'local' ? LIMITS.trustedIdle : LIMITS.unverifiedIdle;
    }

    _drop(conn) {
        if (conn.closed) return;
        const conv = conn.conv;
        this._release(conn);
        if (!conv) return;
        const index = conv._conns.indexOf(conn);
        if (index >= 0) conv._conns.splice(index, 1);
        if (!this._alive(conv)) return;
        this._clearTimer(conn.greeting);
        // Whatever this connection was still waiting to have confirmed is now unconfirmed.
        for (const entry of conv.history) {
            if (entry.connId !== conn.id || !this._acks.has(entry.id)) continue;
            this._clearTimer(this._acks.get(entry.id));
            this._acks.delete(entry.id);
            this._setEntry(conv, entry, 'unconfirmed');
        }
        const wasOnline = conv.online;
        // A claim still being looked up dies with its connection.
        if (conv.kind === 'seat' && conv.trust === 'checking' && !conv._conns.some(other => other.hello))
            conv.trust = conv.seat ? 'seat' : 'claimed';
        this._changed(conv);
        if (wasOnline && !conv.online) this._entry(conv, 'sys', '연결 끊김', null);
        if (conn.onLost) {
            const lost = conn.onLost;
            conn.onLost = null;
            lost();
        }
    }

    // (Re)starts the inactivity deadline; firing closes the connection.
    _arm(conn, seconds) {
        if (conn.timer) GLib.source_remove(conn.timer);
        conn.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            conn.timer = 0;
            this._drop(conn);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Lines are split on raw bytes and decoded one by one, so a multibyte character split
    // across reads stays intact and an over-long line is caught before it is buffered.
    _read(conn) {
        conn.socket.get_input_stream().read_bytes_async(MAX_LINE, GLib.PRIORITY_DEFAULT, this._cancel, (stream, result) => {
            let bytes = null;
            try {
                bytes = stream.read_bytes_finish(result);
            } catch (_) { /* Treated as end of stream. */ }
            if (this._destroyed || conn.closed) return;
            if (!bytes?.get_size()) {
                this._drop(conn);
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
                if (line.length > MAX_LINE || !this._line(conn, line)) {
                    this._drop(conn);
                    return;
                }
                if (conn.closed) return;
            }
            conn.buffer = buffer.slice(start);
            if (conn.buffer.length > MAX_LINE) {
                this._drop(conn);
                return;
            }
            this._read(conn);
        });
    }

    // Handles one received line; returns false when the connection must be closed.
    _line(conn, bytes) {
        let text = null;
        try {
            text = new TextDecoder('utf-8', {fatal: true}).decode(bytes).replace(/\r$/, '');
        } catch (_) { /* Undecodable: still counted below, then dropped. */ }
        conn.started = true;
        this._arm(conn, this._idle(conn));
        // The single HELLO is not metered; ACKs have their own budget; everything else is a line.
        if (!text?.startsWith(HELLO) && !this._meter(conn, text?.startsWith(ACK) ? 'acks' : 'lines'))
            return false;
        if (text === null) return true;
        // MSG/ACK before the hello exchange is a protocol violation.
        if (!conn.hello && (text.startsWith(MSG) || text.startsWith(ACK))) return false;
        if (!this._usable(conn)) return true;
        if (text.startsWith(HELLO)) return this._receiveHello(conn, text);
        // Until the gate verifies it, whoever answered at that seat may not speak as the login.
        if (conn.conv.kind === 'login' && !conn.verified) return true;
        if (conn.hello && MSG_LINE.test(text)) this._receiveMessage(conn, ...MSG_LINE.exec(text).slice(1));
        else if (conn.hello && ACK_LINE.test(text)) this._receiveAck(conn, ACK_LINE.exec(text)[1]);
        if (text.startsWith(CONTROL)) return true;
        if (text.trim()) this._entry(conn.conv, 'in', text, conn);
        return true;
    }

    // Per-connection, per-second counters; false once a limit is exceeded.
    _meter(conn, kind) {
        const second = Math.floor(Date.now() / 1000);
        if (conn.window !== second) {
            conn.window = second;
            conn.lines = conn.acks = 0;
        }
        return ++conn[kind] <= (kind === 'acks' ? LIMITS.ackPerSecond : LIMITS.linesPerSecond);
    }

    // A hello is only ever a claim (§4.3); one per connection.
    _receiveHello(conn, text) {
        const hello = conn.hello ? null : parseHello(text);
        if (!hello) return false;
        conn.hello = hello;
        // The side that was dialled answers only a hello, so chat.py never sees control lines.
        if (!conn.outgoing) this._write(conn, this._hello());
        this._greeted(conn);
        if (conn.onHello) {
            const handler = conn.onHello;
            conn.onHello = null;
            handler(hello);
            return true;
        }
        const conv = conn.conv;
        if (conv.kind === 'local') return true;
        // claimedLogin is display-only: never a key, a block rule, a merge target or evidence.
        if (!conn.seat || reservedLogin(hello.login)) {
            this._claimed(conn, hello.login);
            return true;
        }
        if (conv.trust !== 'match') this._setTrust(conv, 'checking');
        this._lookup(hello.login, {incoming: !conn.outgoing, source: conn.seat}, result => {
            if (!this._usable(conn)) return;
            if (!result.error && result.seat === conn.seat) {
                this._verify(conn, result);
                return;
            }
            this._claimed(conn, hello.login);
        });
        return true;
    }

    _claimed(conn, login) {
        const conv = conn.conv;
        conv.claimedLogin = login;
        // A conversation I started myself is not a request, whoever answers.
        if (!conn.outgoing) conv.request = conv.request || !conv.history.some(entry => entry.dir === 'out');
        this._setTrust(conv, 'claimed');
    }

    _greeted(conn) {
        if (!conn.greeting) return;
        this._clearTimer(conn.greeting);
        conn.greeting = 0;
        if (this._usable(conn)) this._flush(conn.conv);
    }

    // ACKed once it is in the in-memory history (not when it is on screen), duplicates included.
    _receiveMessage(conn, remoteId, text) {
        const conv = conn.conv;
        if (!conv._seen.includes(remoteId)) {
            this._remember(conv, remoteId);
            if (text.trim()) this._entry(conv, 'in', text, conn).rid = remoteId;
        }
        this._write(conn, `\x1eACK ${remoteId}`);
    }

    _receiveAck(conn, id) {
        const entry = conn.conv.history.find(item => item.dir === 'out' && item.id === id && item.connId === conn.id);
        if (!entry || !this._acks.has(id)) return;
        this._clearTimer(this._acks.get(id));
        this._acks.delete(id);
        this._setEntry(conn.conv, entry, 'sent');
    }

    _remember(conv, remoteId) {
        conv._seen.push(remoteId);
        if (conv._seen.length > MAX_SEEN) conv._seen.splice(0, conv._seen.length - MAX_SEEN);
    }

    // Seat match for this live connection: file it (and only its own entries) under the login.
    _verify(conn, result) {
        const from = conn.conv;
        if (this._rules().some(rule => rule.kind === 'login' && rule.value === result.login)) {
            // Drop what this connection said before it was recognised, too.
            const own = from.history.filter(entry => entry.connId === conn.id && entry.dir === 'in').length;
            from.history = from.history.filter(entry => entry.connId !== conn.id);
            from.unread -= Math.min(from.unread, own);
            this._drop(conn);
            if (!from.history.length && !from._conns.length && from.kind !== 'login') {
                this._discard(from);
                this.emit('conversation-removed', from.key);
            } else {
                this._changed(from);
            }
            return;
        }
        conn.verified = true;
        this._arm(conn, this._idle(conn));
        const conv = this._conversation(result.login, 'login');
        conv._opening = null;
        conv.trust = 'match';
        conv.login = result.login;
        conv.name = result.name;
        conv.avatar = result.avatar;
        conv.seat = result.seat;
        conv.claimedLogin = null;
        conv.request = false;
        let banner = null;
        if (from !== conv) {
            from._conns.splice(from._conns.indexOf(conn), 1);
            conv._conns.push(conn);
            conn.conv = conv;
            // A resend that arrived before verification may already be in the login conversation.
            const moved = from.history.filter(entry => entry.connId === conn.id && !(entry.rid && conv._seen.includes(entry.rid)));
            from.history = from.history.filter(entry => entry.connId !== conn.id);
            for (const entry of moved) if (entry.rid) this._remember(conv, entry.rid);
            const movedIn = moved.filter(entry => entry.dir === 'in').length;
            const unread = Math.min(from.unread, movedIn);
            from.unread -= unread;
            conv.unread += unread;
            conv.history = [...conv.history, ...moved].sort((a, b) => a.ts - b.ts).slice(-MAX_HISTORY);
            conv.lastActivity = Math.max(conv.lastActivity, from.lastActivity);
            banner = moved.filter(entry => entry.dir === 'in').at(-1) ?? null;
            if (from.trust === 'checking') from.trust = from.seat ? 'seat' : 'claimed';
            const empty = !from.history.length && !from._conns.length;
            if (empty) this._discard(from);
            this._changed(conv);
            this.emit('conversation-moved', from.key, conv.key);
            if (empty) this.emit('conversation-removed', from.key);
            else this._changed(from);
        } else {
            this._entry(conv, 'sys', `${result.seat} 연결됨`, conn);
        }
        this._changed(conv);
        if (banner) this.emit('notify', conv.key, banner);
        this._flush(conv);
    }

    // Login conversations only ever send over a seat-matched connection (§4.4).
    _sender(conv) {
        const usable = conv._conns.filter(conn => !conn.closed && !conn.greeting && (conv.kind !== 'login' || conn.verified));
        return usable.at(-1) ?? null;
    }

    _flush(conv) {
        if (!conv._outbox.length) return;
        const conn = this._sender(conv);
        if (!conn) {
            if (!conv._dialing && !conv._conns.some(other => other.greeting)) this._dial(conv);
            return;
        }
        for (const entry of conv._outbox.splice(0)) {
            entry.connId = conn.id;
            if (!conn.hello) {
                // chat.py: delivered as far as we can tell, never shown as a failure.
                this._write(conn, entry.text);
                this._setEntry(conv, entry, 'legacy');
                continue;
            }
            this._write(conn, `\x1eMSG ${entry.id} ${entry.text}`);
            this._setEntry(conv, entry, 'sending');
            this._clearTimer(this._acks.get(entry.id));
            this._acks.set(entry.id, this._timeout(ACK_TIMEOUT, () => {
                this._acks.delete(entry.id);
                // conn.conv follows the entry if the connection was moved to a login conversation.
                if (entry.state === 'sending') this._setEntry(conn.conv, entry, 'unconfirmed');
            }));
        }
    }

    _write(conn, line) {
        conn.writes.push(line);
        this._pump(conn);
    }

    _pump(conn) {
        if (conn.writing || conn.closed || !conn.writes.length) return;
        conn.writing = true;
        this._arm(conn, this._idle(conn));
        conn.socket.get_output_stream().write_all_async(ByteArray.fromString(`${conn.writes.shift()}\n`),
            GLib.PRIORITY_DEFAULT, this._cancel, (stream, result) => {
                let ok = true;
                try { stream.write_all_finish(result); } catch (_) { ok = false; }
                conn.writing = false;
                if (this._destroyed || conn.closed) return;
                if (!ok) this._drop(conn);
                else this._pump(conn);
            });
    }

    // --- internals: history and block list (§6) -------------------------------------------------

    _file(conv) {
        const name = this._stateDir ? fileName(conv.kind, conv.key, conv.seat) : null;
        return name ? Gio.File.new_for_path(GLib.build_filenamev([this._stateDir, name])) : null;
    }

    _load() {
        if (!this._stateDir) return;
        if (this._stateDir.startsWith('~/')) this._stateDir = GLib.build_filenamev([GLib.get_home_dir(), this._stateDir.slice(2)]);
        const directory = Gio.File.new_for_path(this._stateDir);
        try {
            GLib.mkdir_with_parents(this._stateDir, 0o700);
            directory.set_attribute_uint32('unix::mode', 0o700, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        } catch (_) {
            this._stateDir = null;
            return;
        }
        const blocked = this._readJson(directory.get_child('blocked.json'));
        if (Array.isArray(blocked)) {
            // Login rules are permanent (expiresAt null); seat/IP rules must carry their expiry.
            this._blocked = blocked.filter(rule => ['login', 'seat', 'ip'].includes(rule?.kind) && typeof rule.value === 'string' &&
                (rule.kind === 'login' ? rule.expiresAt === null : Number.isFinite(rule.expiresAt)))
                .map(({kind, value, expiresAt}) => this._rule(kind, value, expiresAt));
        }
        let files = null;
        try {
            files = directory.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            let info;
            while ((info = files.next_file(null))) {
                // Pre-namespace files (<key>.json) never match their recomputed name and are ignored.
                const name = info.get_name();
                if (name.endsWith('.json') && name !== 'blocked.json') this._restore(name, this._readJson(directory.get_child(name)));
            }
        } catch (_) { /* Keep whatever loaded. */ } finally { files?.close(null); }
        this._rules();
    }

    _readJson(file) {
        try {
            return JSON.parse(ByteArray.toString(file.load_contents(null)[1]));
        } catch (_) {
            return null;
        }
    }

    // Invalid files are skipped, never rewritten until the conversation changes.
    _restore(name, data) {
        if (typeof data?.key !== 'string' || !KINDS.includes(data.kind) || !Array.isArray(data.history)) return;
        if (fileName(data.kind, data.key, seatOf(data.seat)) !== name) return;
        const key = data.key;
        const history = data.history.filter(entry => typeof entry?.id === 'string' && ['in', 'out', 'sys'].includes(entry.dir) &&
            typeof entry.text === 'string' && Number.isFinite(entry.ts)).slice(-MAX_HISTORY).map(entry => ({
            id: entry.id, connId: typeof entry.connId === 'string' ? entry.connId : null, dir: entry.dir, text: entry.text, ts: entry.ts,
            // Nothing is in flight after a restart.
            state: entry.dir !== 'out' ? null : ['sent', 'legacy', 'unconfirmed'].includes(entry.state) ? entry.state : 'unconfirmed',
            ...REMOTE_ID.test(entry.rid) ? {rid: entry.rid} : {},
        }));
        const str = value => typeof value === 'string' ? value : null;
        let trust = TRUSTS.includes(data.trust) ? data.trust : null;
        if (data.kind === 'login') trust = trust === 'match' ? 'match' : 'absent';
        else if (data.kind === 'local') trust = 'local';
        else if (trust !== 'claimed') trust = str(data.seat) ? 'seat' : 'claimed';
        const avatar = str(data.avatar);
        const conv = this._conversation(key, data.kind, {
            trust, seat: seatOf(data.seat), claimedLogin: trust === 'claimed' ? str(data.claimedLogin) : null,
            request: data.request === true, unread: Number.isInteger(data.unread) && data.unread > 0 ? data.unread : 0,
            lastActivity: Number.isFinite(data.lastActivity) ? data.lastActivity : history.at(-1)?.ts ?? 0, history,
            _seen: (Array.isArray(data.seen) ? data.seen : []).filter(id => REMOTE_ID.test(id)).slice(-MAX_SEEN),
        });
        if (trust === 'match') {
            conv.login = key;
            conv.name = str(data.name);
            conv.avatar = avatar && GLib.file_test(avatar, GLib.FileTest.EXISTS) ? avatar : null;
        }
    }

    _snapshot(conv) {
        const {key, kind, trust, login, claimedLogin, name, avatar, seat, request, unread, lastActivity, history} = conv;
        return ByteArray.fromString(JSON.stringify({key, kind, trust, login, claimedLogin, name, avatar, seat, request, unread,
            lastActivity, history, seen: conv._seen}));
    }

    _dirty(conv) {
        if (!this._file(conv) || conv._deleted || this._destroyed) return;
        conv._dirty = true;
        if (!conv._saveTimer) conv._saveTimer = this._timeout(SAVE_DELAY, () => {
            conv._saveTimer = 0;
            this._save(conv);
        });
    }

    // Atomic replace (temporary file, then rename) off the main loop.
    _save(conv) {
        const file = this._file(conv);
        if (!file || conv._deleted || this._destroyed) return;
        if (conv._writing) {
            conv._again = true;
            return;
        }
        conv._dirty = false;
        conv._writing = true;
        file.replace_contents_bytes_async(new GLib.Bytes(this._snapshot(conv)), null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, this._cancel, (_file, result) => {
                try { file.replace_contents_finish(result); } catch (_) { conv._dirty = true; }
                conv._writing = false;
                if (conv._deleted) {
                    // remove() ran while this write was in flight: it must not resurrect the file.
                    const current = this._convs.get(conv.key);
                    if (current) this._dirty(current);
                    else try { file.delete(null); } catch (_) { /* Already gone. */ }
                    return;
                }
                if (this._destroyed || !conv._again) return;
                conv._again = false;
                this._save(conv);
            });
    }

    _saveNow(conv) {
        try {
            this._file(conv)?.replace_contents(this._snapshot(conv), null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            conv._dirty = false;
        } catch (_) { /* Best effort at shutdown. */ }
    }

    _rule(kind, value, expiresAt) {
        let label = kind === 'login' ? `@${value}` : value;
        if (expiresAt !== null)
            label += ` · ${GLib.DateTime.new_from_unix_local(Math.floor(expiresAt / 1000)).format('%-m월 %-d일 %H:%M')}까지`;
        return {id: `${kind}:${value}`, kind, value, expiresAt, label};
    }

    // Live rules; expired ones are dropped here (and written back) whenever blocks are consulted.
    _rules() {
        const now = this._now();
        const expired = this._blocked.filter(rule => rule.expiresAt !== null && rule.expiresAt <= now);
        if (!expired.length) return this._blocked;
        this._blocked = this._blocked.filter(rule => !expired.includes(rule));
        this._saveBlocked();
        // Conversations that reappear are announced outside the call that noticed the expiry.
        if (!this._destroyed) this._timeout(0, () => {
            for (const conv of this._convs.values()) {
                if (expired.some(rule => this._matches(rule, conv))) this._changed(conv);
            }
        });
        return this._blocked;
    }

    _saveBlocked() {
        if (!this._stateDir) return;
        // The label is derived for display only and never stored or read back.
        const rules = this._blocked.map(({kind, value, expiresAt}) => ({kind, value, expiresAt}));
        try {
            Gio.File.new_for_path(GLib.build_filenamev([this._stateDir, 'blocked.json'])).replace_contents(
                ByteArray.fromString(JSON.stringify(rules)), null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (_) { /* Kept in memory. */ }
    }

    _stopService() {
        if (!this._service) return;
        this._service.stop();
        this._service.close();
        this._service = null;
    }
};
Signals.addSignalMethods(ChatService.prototype);
