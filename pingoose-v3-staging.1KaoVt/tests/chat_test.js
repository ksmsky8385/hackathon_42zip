#!/usr/bin/gjs
// Unit tests for chat.js. Run from anywhere: gjs tests/chat_test.js [name-filter]
// Uses random high ports and temporary state directories; never touches port 9000.
// Lookups, DNS and the clock are fakes injected through the ChatService constructor.
const {Gio, GLib} = imports.gi;
const ByteArray = imports.byteArray;
const System = imports.system;
const ROOT = GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.canonicalize_filename(System.programPath, GLib.get_current_dir())));
imports.searchPath.unshift(ROOT);
const Chat = imports.chat;

// Below the kernel's ephemeral range (32768+), where client sockets could already hold a port.
let nextPort = 20000 + GLib.random_int_range(0, 10000);
const port = () => nextPort++;
const cleanups = [];
const later = fn => cleanups.push(fn);
const SEAT_HOST = seat => `${seat}.42gyeongsan.kr`;
// Incoming connections from 127.0.0.1 are always 'local'; FCrDNS tests dial from a non-loopback address.
const LAN = ByteArray.toString(GLib.spawn_command_line_sync('hostname -I')[1]).trim().split(/\s+/)
    .find(ip => /^[0-9.]+$/.test(ip) && !ip.startsWith('127.')) ?? null;

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

function idle(fn) {
    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        fn();
        return GLib.SOURCE_REMOVE;
    });
}

async function until(condition, label, ms = 3000) {
    const end = GLib.get_monotonic_time() + ms * 1000;
    while (!condition()) {
        if (GLib.get_monotonic_time() > end) throw new Error(`timed out: ${label}`);
        await sleep(10);
    }
}

function assert(condition, label) {
    if (!condition) throw new Error(label);
}

function tempDir() {
    const path = GLib.dir_make_tmp('pingoose-chat-test-XXXXXX');
    later(() => GLib.spawn_command_line_sync(`rm -rf -- ${GLib.shell_quote(path)}`));
    return path;
}

const hello = (login, name = login) => `\x1ePINGOOSE/1 ${JSON.stringify({login, name})}\n`;

// A raw line-based peer, standing in for chat.py, another Pingoose or a hand-written attacker.
function wrap(socket) {
    const peer = {socket, lines: [], closed: false};
    const input = new Gio.DataInputStream({base_stream: socket.get_input_stream(), close_base_stream: false});
    const read = () => input.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
        let line = null;
        try { [line] = stream.read_line_finish_utf8(result); } catch (_) { /* Closed. */ }
        if (line === null) {
            peer.closed = true;
            return;
        }
        peer.lines.push(line);
        peer.onLine?.(line);
        read();
    });
    read();
    peer.sendBytes = bytes => {
        try { socket.get_output_stream().write_all(bytes, null); } catch (_) { peer.closed = true; }
    };
    peer.send = text => peer.sendBytes(ByteArray.fromString(text));
    peer.close = () => { try { socket.close(null); } catch (_) { /* Already closed. */ } };
    peer.saw = text => peer.lines.some(line => line.includes(text));
    later(peer.close);
    return peer;
}

function rawClient(target, {host = '127.0.0.1', local = null} = {}) {
    return new Promise((resolve, reject) => {
        const client = new Gio.SocketClient();
        if (local) client.local_address = new Gio.InetSocketAddress({address: Gio.InetAddress.new_from_string(local), port: 0});
        client.connect_to_host_async(host, target, null, (_client, result) => {
            try { resolve(wrap(client.connect_to_host_finish(result))); } catch (e) { reject(e); }
        });
    });
}

// Connects from the LAN address so the service sees a non-loopback peer.
const lanClient = target => {
    assert(LAN, 'needs a non-loopback IPv4 address');
    return rawClient(target, {host: LAN, local: LAN});
};

function rawServer(listen, onPeer = () => {}) {
    const service = new Gio.SocketService();
    service.add_inet_port(listen, null);
    const server = {peers: []};
    service.connect('incoming', (_service, socket) => {
        const peer = wrap(socket);
        server.peers.push(peer);
        onPeer(peer);
        return true;
    });
    service.start();
    later(() => { service.stop(); service.close(); });
    server.saw = text => server.peers.some(peer => peer.saw(text));
    return server;
}

// A fake Pingoose that answers our hello with `login` (or runs onHello instead).
function pingooseServer(listen, login, {onHello = null, onMessage = null} = {}) {
    const server = rawServer(listen, peer => {
        peer.onLine = line => {
            const message = MSG.exec(line);
            if (message) onMessage?.(peer, message[1], server.peers.indexOf(peer));
            if (!line.startsWith('\x1ePINGOOSE/1 ') || peer.greeted) return;
            peer.greeted = true;
            if (onHello) onHello(peer);
            else peer.send(hello(login));
        };
    });
    return server;
}

// A real server-side connection whose remote address claims to be `ip`, for address normalisation.
function spoofedPair() {
    return new Promise((resolve, reject) => {
        const listen = port();
        const service = new Gio.SocketService();
        service.add_inet_port(listen, null);
        later(() => { service.stop(); service.close(); });
        let client = null, server = null;
        const done = () => client && server && resolve({client, accept: (chat, ip) => chat._accept({
            get_remote_address: () => new Gio.InetSocketAddress({address: Gio.InetAddress.new_from_string(ip), port: 40000}),
            get_input_stream: () => server.get_input_stream(),
            get_output_stream: () => server.get_output_stream(),
            close: cancellable => server.close(cancellable),
        })});
        service.connect('incoming', (_service, socket) => {
            server = socket;
            later(() => { try { socket.close(null); } catch (_) { /* Closed. */ } });
            done();
            return true;
        });
        service.start();
        rawClient(listen).then(peer => { client = peer; done(); }, reject);
    });
}

// Temporarily overrides Chat.LIMITS for one test.
function withLimits(values) {
    const saved = {...Chat.LIMITS};
    Object.assign(Chat.LIMITS, values);
    later(() => Object.assign(Chat.LIMITS, saved));
}

function service(options) {
    const chat = new Chat.ChatService(options);
    later(() => chat.destroy());
    return chat;
}

function plainService(listen) {
    return service({port: listen, stateDir: tempDir(), identity: {login: 'me', name: 'Me'}, requestLookup: () => {}});
}

// A ChatService with scripted lookups (`seats`), DNS (`reverse`, `forward`) and clock (`now`).
function fixture({login = 'a', listen = true, peerPort = null, stateDir = null, now = 1e12} = {}) {
    const f = {calls: [], seats: {}, reverse: {}, forward: {}, now, manual: false, pending: [], events: []};
    f.port = port();
    const table = (map, key, fallback) => typeof map === 'function' ? map(key) : map[key] ?? fallback;
    f.answer = name => {
        const seat = f.seats[name];
        const reply = seat === undefined ? {error: 'not-found'} : seat?.error ? {error: seat.error}
            : {seat, name: `Name ${name}`, avatar: false};
        f.chat.lookupResult({type: 'chat-user', login: name, ...reply});
    };
    f.chat = service({
        port: f.port,
        peerPort: peerPort ?? f.port,
        stateDir: stateDir ?? tempDir(),
        identity: {login, name: login.toUpperCase()},
        requestLookup: name => {
            f.calls.push(name);
            if (f.manual) f.pending.push(name);
            else idle(() => f.answer(name));
        },
        dns: {
            reverse: (ip, callback) => idle(() => callback(table(f.reverse, ip, null))),
            forward: (host, callback) => idle(() => callback(table(f.forward, host, []))),
        },
        clock: () => f.now,
    });
    for (const signal of ['conversation-changed', 'conversation-moved', 'conversation-removed', 'entry-added',
        'entry-changed', 'open-failed', 'notify'])
        f.chat.connect(signal, (_chat, ...args) => f.events.push([signal, ...args]));
    if (listen) {
        f.chat.start();
        assert(f.chat.state === 'listening', `test port ${f.port} unavailable`);
    }
    return f;
}

const history = (chat, key) => chat.conversation(key)?.history ?? [];
const incoming = (chat, key) => history(chat, key).filter(entry => entry.dir === 'in').map(entry => entry.text);
const outgoing = (chat, key) => history(chat, key).filter(entry => entry.dir === 'out');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ① Transport safety
test('transport: 5KB without newline closes the connection', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    client.sendBytes(new Uint8Array(5000).fill(97));
    await until(() => client.closed, 'connection closed');
    assert(!incoming(chat, 'local').length, 'nothing recorded');
});

test('transport: Korean sent one byte at a time arrives as one line', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    for (const byte of ByteArray.fromString('안녕하세요\n')) {
        client.sendBytes(new Uint8Array([byte]));
        await sleep(5);
    }
    await until(() => incoming(chat, 'local').length, 'line received');
    assert(incoming(chat, 'local').join('|') === '안녕하세요', `got ${incoming(chat, 'local')}`);
});

test('transport: invalid UTF-8 line is dropped, connection kept', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    client.sendBytes(new Uint8Array([0xff, 0xfe, 10]));
    client.send('ok\n');
    await until(() => incoming(chat, 'local').length, 'line received');
    assert(incoming(chat, 'local').join('|') === 'ok' && !client.closed, `got ${incoming(chat, 'local')}`);
});

test('transport: third connection from the same IP is refused', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const first = await rawClient(listen);
    const second = await rawClient(listen);
    const third = await rawClient(listen);
    await until(() => third.closed, 'third closed');
    await sleep(200);
    assert(!first.closed && !second.closed, 'first two kept');
});

test('transport: no input for 10 seconds closes the connection', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    await sleep(9000);
    assert(!client.closed, 'still open at 9s');
    await until(() => client.closed, 'closed by 10s', 2500);
});

test('transport: HELLO and ACKs within their own limit do not count as text, text does', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    let burst = hello('x');
    for (let i = 0; i < 15; i++) burst += `\x1eACK id${i}\n`;
    client.send(`${burst}one\n`);
    await until(() => incoming(chat, 'local').length === 1, 'text after control burst');
    await sleep(200);
    assert(!client.closed, 'control lines do not trip the limit');
    assert(!incoming(chat, 'local').some(text => text.includes('\x1e')), 'control lines never shown');
    client.send('x\n'.repeat(12));
    await until(() => client.closed, 'text burst closes');
});

test('transport: 1000-unit messages stay under 4096 bytes without broken characters', async () => {
    const listen = port();
    const b = plainService(listen);
    b.start();
    const a = plainService(listen);
    a.open('localhost');
    const inputs = [`a${'😀'.repeat(1000)}`, '😀'.repeat(1000), '가'.repeat(1000)];
    for (const text of inputs) a.send('local', text);
    await until(() => incoming(b, 'local').length === 3, 'all three received', 5000);
    const got = incoming(b, 'local');
    assert(got[0] === `a${'😀'.repeat(499)}`, `boundary emoji dropped whole (${got[0].length})`);
    assert(got[1] === '😀'.repeat(500), `emoji-filled 1000 units (${got[1].length})`);
    assert(got[2] === '가'.repeat(1000), 'Korean 1000 characters intact');
    for (const text of [...got, ...outgoing(a, 'local').map(entry => entry.text)]) {
        assert(!text.includes('\uFFFD') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text), 'no broken characters');
        assert(ByteArray.fromString(`\x1eMSG abcdefabcdef ${text}`).length <= 4096, 'wire line within 4096 bytes');
    }
});

test('transport: more than LIMITS.ackPerSecond ACKs closes the connection', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    let burst = hello('x');
    for (let i = 0; i < 40; i++) burst += `\x1eACK id${i}\n`;
    client.send(burst);
    await until(() => client.closed, 'default limit (20/s) trips');
    withLimits({ackPerSecond: 3});
    const small = await rawClient(listen);
    small.send(`${hello('y')}${'\x1eACK abcdefabcdef\n'.repeat(5)}`);
    await until(() => small.closed, 'lowered limit trips at 4');
});

test('transport: invalid UTF-8 lines count towards the line rate limit', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    const flood = new Uint8Array(24);
    for (let i = 0; i < 24; i += 2) flood.set([0xff, 10], i);
    client.sendBytes(flood);
    await until(() => client.closed, 'invalid-line flood closes');
});

test('slots: with 6 incoming connections a new outgoing connection still succeeds', async () => {
    // docker0 is NATed to the LAN address here, so the six come from loopback, LAN and virbr0.
    const pyPort = port();
    const py = rawServer(pyPort);
    const f = fixture({peerPort: pyPort});
    f.forward = () => ['127.0.0.1'];
    const sources = [null, null, LAN, LAN, '192.168.122.1', '192.168.122.1'];
    const clients = [];
    for (const ip of sources) {
        const client = ip ? await rawClient(f.port, {host: ip, local: ip}) : await rawClient(f.port);
        client.send('hi\n');
        clients.push(client);
    }
    await until(() => incoming(f.chat, 'local').length === 2 && incoming(f.chat, LAN).length === 2 &&
        incoming(f.chat, '192.168.122.1').length === 2, 'six incoming admitted');
    f.chat.open('c5r5s5');
    await until(() => py.peers.length === 1, 'outgoing connection made');
    assert(clients.every(client => !client.closed), 'nobody evicted');
});

test('slots: incoming connections beyond LIMITS.maxIncoming are refused', async () => {
    withLimits({maxIncoming: 1});
    const f = fixture();
    const first = await rawClient(f.port);
    first.send('one\n');
    await until(() => incoming(f.chat, 'local').length === 1, 'first admitted');
    const second = await lanClient(f.port);
    await until(() => second.closed, 'second refused');
    assert(!first.closed, 'first kept');
});

test('slots: with outgoing slots used up, a new peer waits as sending until a slot frees', async () => {
    withLimits({maxIncoming: 0, outgoingReserve: 2});
    const pyPort = port();
    const py = rawServer(pyPort);
    const f = fixture({listen: false, peerPort: pyPort});
    f.forward = () => ['127.0.0.1'];
    f.chat.open('c5r5s5');
    f.chat.open('c6r6s6');
    await until(() => py.peers.length === 2, 'both outgoing slots used');
    f.chat.open('c7r7s7');
    f.chat.send('c7r7s7', 'queued');
    f.chat.send('c5r5s5', 'existing link');
    await until(() => py.saw('existing link'), 'an existing connection is reused', 5000);
    await sleep(300);
    assert(py.peers.length === 2 && outgoing(f.chat, 'c7r7s7')[0].state === 'sending', 'third waits as sending');
    py.peers[1].close();
    await until(() => py.peers.length === 3, 'dialled once a slot freed');
    await until(() => py.peers[2].saw('queued'), 'queued message delivered', 5000);
});

test('idle: an unverified connection closes after LIMITS.unverifiedIdle', async () => {
    withLimits({unverifiedIdle: 1});
    const f = fixture();
    const client = await lanClient(f.port);
    client.send('hi\n');
    await until(() => client.closed, 'closed after 1s idle', 2500);
});

test('idle: a seat-matched connection outlives LIMITS.unverifiedIdle', async () => {
    withLimits({unverifiedIdle: 1});
    const f = fixture();
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}hi\n`);
    await until(() => f.chat.conversation('b')?.trust === 'match', 'match');
    await sleep(2500);
    assert(!client.closed && f.chat.conversation('b').online, 'still connected');
});

test('idle: a chat.py connection stays while it keeps talking', async () => {
    withLimits({unverifiedIdle: 1});
    const f = fixture();
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    for (let i = 0; i < 8; i++) {
        client.send(`line ${i}\n`);
        await sleep(400);
    }
    assert(!client.closed && incoming(f.chat, 'c2r3s4').length === 8, 'kept while talking');
    await until(() => client.closed, 'closed once quiet', 2500);
});

test('transport: regression A <-> B', async () => {
    const listen = port();
    const b = plainService(listen);
    b.start();
    const a = plainService(listen);   // Not listening: only dials B on the same port.
    assert(a.open('localhost').key === 'local', 'open');
    a.send('local', 'hi from a');
    await until(() => incoming(b, 'local').includes('hi from a'), 'B got message');
    b.send('local', 'hi from b');
    await until(() => incoming(a, 'local').includes('hi from b'), 'A got reply');
});

test('transport: regression chat.py both directions', async () => {
    const listen = port();
    const chat = plainService(listen);
    chat.start();
    const client = await rawClient(listen);
    client.send('from chat.py\n');
    await until(() => incoming(chat, 'local').includes('from chat.py'), 'incoming plain line');
    chat.send('local', 'to chat.py');
    await until(() => client.lines.includes('to chat.py'), 'reply on same connection');
    assert(!client.lines.some(line => line.startsWith('\x1e')), 'no control lines towards chat.py');

    const other = port();
    const server = rawServer(other);
    const dialer = plainService(other);
    dialer.open('localhost');
    dialer.send('local', 'dialed');
    await until(() => server.peers[0]?.lines.includes('dialed'), 'outgoing plain line', 5000);
});

test('transport: regression port busy', async () => {
    const listen = port();
    const first = plainService(listen);
    first.start();
    const second = plainService(listen);
    second.start();
    assert(first.state === 'listening' && second.state === 'port-busy', `${first.state}/${second.state}`);
});

// ②-a Lookup, verification and the send gate
test('verify 1: C at B\'s old seat answering login b never receives the message', async () => {
    const cPort = port();
    let f = null;
    const c = pingooseServer(cPort, 'b', {onHello: peer => {
        // By the time C answers, our lookup is stale and B has moved on.
        f.now += 61000;
        f.seats.b = 'c7r7s7';
        peer.send(hello('b'));
    }});
    f = fixture({listen: false, peerPort: cPort});
    f.seats.b = 'c2r3s4';
    f.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    assert(f.chat.open('b').key === 'b', 'open by login');
    assert(f.chat.send('b', 'secret for b'), 'queued');
    await until(() => c.peers[0]?.greeted, 'C contacted');
    await until(() => f.calls.length === 2, 'stale lookup refreshed');
    await sleep(300);
    assert(!c.saw('secret'), 'message not sent to C');
    assert(f.chat.conversation('b').trust !== 'match', 'not a seat match');
    assert(outgoing(f.chat, 'b')[0].state !== 'sent' && outgoing(f.chat, 'b')[0].state !== 'legacy', 'not reported as sent');
});

test('verify 1 (control): B at the looked-up seat answering b receives the message', async () => {
    const bPort = port();
    const b = pingooseServer(bPort, 'b');
    const f = fixture({listen: false, peerPort: bPort});
    f.seats.b = 'c2r3s4';
    f.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    f.chat.open('b');
    f.chat.send('b', 'hello b');
    await until(() => b.saw('hello b'), 'B got the message');
    const conv = f.chat.conversation('b');
    assert(conv.trust === 'match' && conv.login === 'b' && conv.name === 'Name b' && conv.online, 'seat match shown');
});

test('verify 2: C answering login c is dropped, re-looked up once, nothing sent', async () => {
    const cPort = port();
    const c = pingooseServer(cPort, 'c');
    const f = fixture({listen: false, peerPort: cPort});
    f.seats.b = 'c2r3s4';
    f.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    f.chat.open('b');
    f.chat.send('b', 'secret for b');
    await until(() => c.peers[0]?.closed, 'C disconnected');
    await until(() => f.calls.length === 2, 'forced re-lookup');
    await sleep(300);
    assert(f.calls.length === 2, 'only one re-lookup');
    assert(!c.saw('secret'), 'message not sent to C');
    assert(f.chat.conversation('b').trust !== 'match', 'not a seat match');
});

test('verify 3: reverse DNS outside the cluster domain stays unverified', async () => {
    const f = fixture();
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = 'c2r3s4.attacker.test';
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}hi\n`);
    await until(() => incoming(f.chat, LAN).includes('hi'), 'kept under the IP key');
    await sleep(200);
    assert(!f.chat.conversation('b'), 'not merged into b');
    assert(f.chat.conversation(LAN).trust === 'claimed' && f.chat.conversation(LAN).claimedLogin === 'b', 'shown as claimed');
    assert(f.chat.conversation(LAN).request, 'message request');
    assert(!f.events.some(([signal]) => signal === 'notify'), 'no banner');
});

test('verify 3: forward DNS not matching the source IP stays unverified', async () => {
    const f = fixture();
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = 'C2R3S4.42gyeongsan.kr.';
    f.forward[SEAT_HOST('c2r3s4')] = ['10.255.255.1'];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}hi\n`);
    await until(() => incoming(f.chat, LAN).includes('hi'), 'kept under the IP key');
    await sleep(200);
    assert(!f.chat.conversation('b') && !f.chat.conversation('c2r3s4'), 'neither login nor seat');
    assert(f.chat.conversation(LAN).trust === 'claimed', 'claimed');
});

test('verify 3 (control): FCrDNS and lookup agree -> moved to b with a banner', async () => {
    const f = fixture();
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = 'c2r3s4.42gyeongsan.kr';
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}hi\n`);
    await until(() => incoming(f.chat, 'b').includes('hi'), 'moved into b');
    const conv = f.chat.conversation('b');
    assert(conv.trust === 'match' && conv.seat === 'c2r3s4' && conv.online && !conv.request, 'seat match');
    assert(f.events.some(([signal, from, to]) => signal === 'conversation-moved' && from === 'c2r3s4' && to === 'b'), 'moved signal');
    assert(f.events.some(([signal, key, entry]) => signal === 'notify' && key === 'b' && entry.text === 'hi'), 'banner');
    await until(() => client.saw('PINGOOSE/1'), 'hello answered');
});

test('verify 4: localhost claiming b is not merged into b', async () => {
    const f = fixture();
    f.seats.b = 'c2r3s4';
    f.chat.open('b');   // An existing b conversation must stay untouched.
    const client = await rawClient(f.port);
    client.send(`${hello('b')}from localhost\n`);
    await until(() => incoming(f.chat, 'local').includes('from localhost'), 'kept under local');
    assert(!incoming(f.chat, 'b').length, 'b has no incoming entries');
    assert(f.chat.conversation('local').trust === 'local', 'local trust');
});

test('verify 5: a connection replaced during lookup is not verified by the old result', async () => {
    const f = fixture();
    f.manual = true;
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const first = await lanClient(f.port);
    first.send(`${hello('b')}one\n`);
    await until(() => f.pending.length === 1, 'lookup pending');
    first.close();
    await until(() => !f.chat.conversation('c2r3s4')?.online, 'first connection gone');
    const second = await lanClient(f.port);
    second.send('two\n');
    await until(() => incoming(f.chat, 'c2r3s4').includes('two'), 'second connection recorded');
    f.answer(f.pending.shift());
    await sleep(200);
    assert(!incoming(f.chat, 'b').length, 'nothing moved into b');
    assert(incoming(f.chat, 'c2r3s4').join('|') === 'one|two', 'both stay on the seat');
    assert(f.chat.conversation('c2r3s4').trust !== 'match', 'seat not matched');
});

test('verify 6: with a verified and an unverified connection, only the verified one is used', async () => {
    const xPort = port();
    const x = rawServer(xPort);   // Accepts but never answers hello: unverified.
    const f = fixture({peerPort: xPort});
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    f.manual = true;
    f.chat.open('b');
    f.chat.send('b', 'only for b');
    await until(() => f.pending.length === 1, 'gate lookup pending');
    // B's incoming hello shares the gate's lookup, so the gate's (unverified) connection
    // is attached after B's verified one: picking the latest connection would be wrong.
    const b = await lanClient(f.port);
    b.send(hello('b'));
    await until(() => f.chat.conversation('c2r3s4')?.trust === 'checking', 'incoming claim waiting on lookup');
    f.answer(f.pending.shift());
    await until(() => b.saw('only for b'), 'sent over the verified connection');
    await until(() => x.peers[0]?.saw('PINGOOSE/1'), 'unverified connection open');
    f.chat.send('b', 'second');
    await until(() => b.saw('second'), 'later messages too');
    await sleep(200);
    assert(!x.saw('only for b') && !x.saw('second'), 'nothing over the unverified one');
});

test('verify 7: lookup 429 sends nothing and shows waiting', async () => {
    const bPort = port();
    const b = pingooseServer(bPort, 'b');
    const f = fixture({listen: false, peerPort: bPort});
    f.seats.b = {error: 'rate-limited'};
    f.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    f.chat.open('b');
    f.chat.send('b', 'later');
    await until(() => f.chat.conversation('b').trust === 'waiting', 'waiting');
    await sleep(200);
    assert(!b.peers.length, 'no connection made');
    assert(outgoing(f.chat, 'b')[0].state === 'waiting', 'entry waiting');
    assert(f.events.some(([signal, input, reason]) => signal === 'open-failed' && input === 'b' && reason === 'rate-limited'), 'open-failed');
});

test('verify 8: 100 random hellos -> at most 5 incoming lookups per minute', async () => {
    const f = fixture();
    let seat = 0;
    f.reverse = () => SEAT_HOST(`c${++seat}r1s1`);   // Every connection looks like a new seat.
    f.forward = () => [LAN];
    for (let i = 0; i < 100; i++) {
        const client = await lanClient(f.port);
        client.send(hello(`spam${i}x${GLib.random_int_range(0, 1e6)}`));
        await sleep(15);
        client.close();
        await sleep(5);
    }
    await sleep(300);
    assert(f.calls.length === 5, `incoming lookups: ${f.calls.length}`);
    // Lookups for conversations I open still have their own share.
    f.seats.me2 = null;
    f.chat.open('me2');
    await until(() => f.calls.includes('me2'), 'own lookup not starved');
});

test('verify 8: the same seat gets at most 1 incoming lookup per minute', async () => {
    const f = fixture();
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    for (let i = 0; i < 20; i++) {
        const client = await lanClient(f.port);
        client.send(hello(`spam${i}`));
        await sleep(15);
        client.close();
        await sleep(5);
    }
    await sleep(300);
    assert(f.calls.length === 1, `same-seat lookups: ${f.calls.length}`);
});

test('verify 8: a second hello closes the connection', async () => {
    const f = fixture();
    const client = await rawClient(f.port);
    client.send(hello('x'));
    await until(() => client.saw('PINGOOSE/1'), 'first hello answered');
    client.send(hello('y'));
    await until(() => client.closed, 'second hello closes');
});

test('verify 9: seatOf', async () => {
    assert(Chat.seatOf('C2R3S4.42gyeongsan.kr.') === 'c2r3s4', 'fqdn with dot');
    assert(Chat.seatOf('c2r3s4') === 'c2r3s4', 'bare seat');
    assert(Chat.seatOf('c2r3s4.attacker.test') === null, 'other domain');
    assert(Chat.seatOf('c2r3s4.42gyeongsan.kr.evil') === null, 'suffix trick');
    assert(Chat.seatOf('x.c2r3s4.42gyeongsan.kr') === null, 'prefix trick');
    assert(Chat.seatOf(null) === null && Chat.seatOf('') === null, 'empty');
});

test('ip: normalizeIp', async () => {
    assert(Chat.normalizeIp('::ffff:10.12.3.4') === '10.12.3.4', 'v4-mapped');
    assert(Chat.normalizeIp('::FFFF:0A0C:0304') === '10.12.3.4', 'v4-mapped in hex');
    assert(Chat.normalizeIp('2001:DB8:0:0:0:0:0:1') === '2001:db8::1' && Chat.normalizeIp('2001:db8::0001') === '2001:db8::1', 'v6 canonical');
    assert(Chat.normalizeIp('::ffff:127.0.0.1') === '127.0.0.1' && Chat.normalizeIp('10.12.3.4') === '10.12.3.4', 'v4 unchanged');
    assert(Chat.normalizeIp('garbage') === null && Chat.normalizeIp(null) === null, 'invalid');
});

test('ip: ::ffff:10.12.3.4 and 10.12.3.4 share one key and one per-IP limit', async () => {
    const f = fixture();
    const pairs = [await spoofedPair(), await spoofedPair(), await spoofedPair()];
    pairs[0].accept(f.chat, '::ffff:10.12.3.4');
    pairs[1].accept(f.chat, '10.12.3.4');
    pairs[2].accept(f.chat, '::FFFF:0A0C:0304');
    pairs[0].client.send('one\n');
    pairs[1].client.send('two\n');
    await until(() => incoming(f.chat, '10.12.3.4').length === 2, 'both under the IPv4 key');
    await until(() => pairs[2].client.closed, 'third counted against the same IP');
    assert(!f.chat.conversations.some(conv => conv.key.includes(':')), 'no mapped key');
});

test('ip: FCrDNS and loopback compare normalised addresses', async () => {
    const f = fixture();
    f.reverse = ip => ip === '10.12.3.4' ? SEAT_HOST('c2r3s4') : null;
    f.forward = () => ['::ffff:10.12.3.4'];
    const seat = await spoofedPair();
    seat.accept(f.chat, '::ffff:10.12.3.4');
    seat.client.send('from the seat\n');
    await until(() => incoming(f.chat, 'c2r3s4').includes('from the seat'), 'seat recognised through the mapped forward record');
    const local = await spoofedPair();
    local.accept(f.chat, '::ffff:127.0.0.1');
    local.client.send('from here\n');
    await until(() => incoming(f.chat, 'local').includes('from here'), 'mapped loopback is local');
});

test('ip: IPv6 spellings share a key and IPv6 conversations survive a restart', async () => {
    const dir = tempDir();
    const f = fixture({stateDir: dir});
    const first = await spoofedPair();
    first.accept(f.chat, '2001:DB8:0:0::1');
    first.client.send('upper\n');
    const second = await spoofedPair();
    second.accept(f.chat, '2001:db8::0001');
    second.client.send('lower\n');
    await until(() => incoming(f.chat, '2001:db8::1').length === 2, 'one canonical key');
    f.chat.destroy();
    assert(GLib.file_test(`${dir}/ip-2001-db8--1.json`, GLib.FileTest.EXISTS), 'saved with ":" -> "-" in the file name only');
    const again = fixture({listen: false, stateDir: dir});
    assert(incoming(again.chat, '2001:db8::1').join('|') === 'upper|lower', 'restored under the original key');
});

test('open: input validation and kinds', async () => {
    const f = fixture({listen: false});
    assert(f.chat.open('Bad Login!').error === 'invalid', 'invalid');
    assert(f.events.some(([signal, input, reason]) => signal === 'open-failed' && input === 'Bad Login!' && reason === 'invalid'), 'open-failed invalid');
    assert(f.chat.open('C2R3S4').key === 'c2r3s4' && f.chat.conversation('c2r3s4').kind === 'seat', 'seat');
    assert(f.chat.open('B').key === 'b' && f.chat.conversation('b').kind === 'login', 'login lowercased');
    assert(f.chat.conversation('b').trust === 'checking', 'login starts checking');
    assert(f.chat.open('localhost').key === 'local' && f.chat.conversation('local').kind === 'local', 'local');
});

test('open: unknown login and absent login report open-failed', async () => {
    const f = fixture({listen: false});
    f.seats.away = null;
    f.chat.open('nobody');
    f.chat.open('away');
    await until(() => f.events.filter(([signal]) => signal === 'open-failed').length === 2, 'two failures');
    assert(f.events.some(([s, input, reason]) => s === 'open-failed' && input === 'nobody' && reason === 'not-found'), 'not-found');
    assert(f.events.some(([s, input, reason]) => s === 'open-failed' && input === 'away' && reason === 'absent'), 'absent');
    assert(f.chat.conversation('away').trust === 'absent', 'absent trust');
});

test('open: open-failed is never emitted inside open(), and only for open()', async () => {
    const f = fixture({listen: false});
    f.seats.away = null;
    const failures = () => f.events.filter(([signal]) => signal === 'open-failed').length;
    f.chat.open('away');
    assert(failures() === 0, 'not inside open()');
    await until(() => failures() === 1, 'first failure');
    f.chat.open('away');                // Cached now: still must not fire inside open().
    assert(failures() === 1, 'cached failure not inside open()');
    await until(() => failures() === 2, 'second failure');
    f.chat.send('away', 'queued');      // A send-triggered retry is not an open.
    await sleep(300);
    assert(failures() === 2, `send() does not report open-failed (${failures()})`);
});

test('open: an unknown login leaves no conversation behind', async () => {
    const f = fixture({listen: false});
    f.chat.open('nobody');
    await until(() => f.events.some(([signal, key]) => signal === 'conversation-removed' && key === 'nobody'), 'removed');
    assert(f.chat.conversation('nobody') === null, 'gone');
    const failed = f.events.findIndex(([signal, input, reason]) => signal === 'open-failed' && input === 'nobody' && reason === 'not-found');
    const removed = f.events.findIndex(([signal, key]) => signal === 'conversation-removed' && key === 'nobody');
    assert(failed >= 0 && failed < removed, 'open-failed first, then removed');
});

test('open: an unknown login with history keeps its conversation', async () => {
    const dir = tempDir();
    writeJson(`${dir}/login-gone.json`, {key: 'gone', kind: 'login', trust: 'match', unread: 0, lastActivity: 1,
        history: [{id: 'oldentry0001', connId: null, dir: 'in', text: 'old talk', ts: 1, state: null}]});
    const f = fixture({listen: false, stateDir: dir});
    f.chat.open('gone');
    await until(() => f.events.some(([signal]) => signal === 'open-failed'), 'reported');
    assert(incoming(f.chat, 'gone').includes('old talk'), 'history kept');
});

test('lookup: a reply arriving after the 5s timeout is still cached', async () => {
    const f = fixture({listen: false});
    f.manual = true;
    f.seats.b = null;
    f.chat.open('b');
    await until(() => f.chat.conversation('b')?.trust === 'waiting', 'timed out', 7000);
    f.answer(f.pending.shift());
    f.chat.send('b', 'x');
    await until(() => f.chat.conversation('b').trust === 'absent', 'cached reply used');
    assert(f.calls.length === 1, `no second request: ${f.calls.length}`);
});

test('lookup: waiting messages retry after login-needed and rate-limited', async () => {
    withLimits({waitingRetry: 1});
    for (const error of ['login-needed', 'rate-limited']) {
        const f = fixture({listen: false});
        f.seats.b = {error};
        f.chat.open('b');
        f.chat.send('b', 'later');
        await until(() => f.chat.conversation('b').trust === 'waiting' && f.calls.length === 1, `${error}: waiting`);
        assert(outgoing(f.chat, 'b')[0].state === 'waiting', `${error}: entry waiting`);
        f.seats.b = null;
        await until(() => f.calls.length === 2, `${error}: retried`, 2500);
    }
});

test('lookup: concurrent requests are merged and successes cached for 60s', async () => {
    const f = fixture({listen: false});
    f.manual = true;
    f.seats.b = null;
    f.chat.open('b');
    f.chat.send('b', 'x');
    await sleep(50);
    assert(f.calls.length === 1, `merged: ${f.calls.length}`);
    f.answer(f.pending.shift());
    await sleep(50);
    f.chat.send('b', 'y');
    await sleep(50);
    assert(f.calls.length === 1, 'cached');
    f.now += 61000;
    f.chat.send('b', 'z');
    await until(() => f.calls.length === 2, 'expired after 60s');
});

// ②-b History and blocking
const readJson = path => JSON.parse(ByteArray.toString(GLib.file_get_contents(path)[1]));
const mode = path => Gio.File.new_for_path(path).query_info('unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
    .get_attribute_uint32('unix::mode') & 0o777;
const writeJson = (path, value) => GLib.file_set_contents(path, JSON.stringify(value));

test('history: verifying moves only this connection\'s entries, not yesterday\'s', async () => {
    const dir = tempDir();
    const yesterday = Date.now() - 86400000;
    writeJson(`${dir}/seat-c2r3s4.json`, {key: 'c2r3s4', kind: 'seat', trust: 'seat', seat: 'c2r3s4', unread: 1, lastActivity: yesterday,
        history: [{id: 'oldentry0001', connId: 'oldconn00001', dir: 'in', text: 'from yesterday\'s person', ts: yesterday, state: null}]});
    const f = fixture({stateDir: dir});
    assert(incoming(f.chat, 'c2r3s4').join('|') === 'from yesterday\'s person', 'restored seat history');
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}today\n`);
    await until(() => incoming(f.chat, 'b').includes('today'), 'moved');
    assert(incoming(f.chat, 'b').join('|') === 'today', `b has only today: ${incoming(f.chat, 'b')}`);
    assert(incoming(f.chat, 'c2r3s4').join('|') === 'from yesterday\'s person', 'seat keeps yesterday');
});

test('history: order and unread of pre-verification messages are kept', async () => {
    const f = fixture();
    f.manual = true;
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}m1\nm2\nm3\n`);
    await until(() => incoming(f.chat, 'c2r3s4').length === 3 && f.pending.length, 'three waiting on the seat');
    assert(f.chat.conversation('c2r3s4').unread === 3, 'unread on the seat');
    f.answer(f.pending.shift());
    await until(() => incoming(f.chat, 'b').length === 3, 'moved');
    assert(incoming(f.chat, 'b').join('|') === 'm1|m2|m3', `order: ${incoming(f.chat, 'b')}`);
    assert(f.chat.conversation('b').unread === 3 && f.chat.unread === 3, 'unread moved');
    assert(!f.chat.conversation('c2r3s4'), 'empty seat conversation removed');
});

test('history: a save finishing after delete does not bring the file back', async () => {
    const dir = tempDir();
    const f = fixture({listen: false, stateDir: dir});
    f.chat.open('c9r9s9');
    f.chat.send('c9r9s9', 'to be deleted');
    const conv = f.chat.conversation('c9r9s9');
    f.chat._save(conv);              // A write is now in flight...
    f.chat.remove('c9r9s9');         // ...and the conversation is deleted before it completes.
    await sleep(1500);               // Past the debounce too.
    assert(!GLib.file_test(`${dir}/seat-c9r9s9.json`, GLib.FileTest.EXISTS), 'file stays deleted');
    assert(!f.chat.conversation('c9r9s9'), 'conversation gone');
    assert(f.events.some(([signal, key]) => signal === 'conversation-removed' && key === 'c9r9s9'), 'removed signal');
});

test('history: private files, 200-entry cap, restored after restart', async () => {
    const dir = `${tempDir()}/chat`;
    const f = fixture({listen: false, stateDir: dir});
    f.chat.open('c9r9s9');
    for (let i = 0; i < 205; i++) f.chat.send('c9r9s9', `m${i}`);
    await until(() => GLib.file_test(`${dir}/seat-c9r9s9.json`, GLib.FileTest.EXISTS), 'saved after debounce', 3000);
    assert(mode(dir) === 0o700 && mode(`${dir}/seat-c9r9s9.json`) === 0o600, `modes ${mode(dir).toString(8)}/${mode(`${dir}/seat-c9r9s9.json`).toString(8)}`);
    f.chat.send('c9r9s9', 'last words');
    f.chat.destroy();                // Flushes the unsaved change synchronously.
    const saved = readJson(`${dir}/seat-c9r9s9.json`);
    assert(saved.history.length === 200 && saved.history.at(-1).text === 'last words', 'cap and flush on destroy');

    const again = fixture({listen: false, stateDir: dir});
    const conv = again.chat.conversation('c9r9s9');
    assert(conv && conv.kind === 'seat' && conv.history.length === 200 && conv.history.at(-1).text === 'last words', 'restored');
    assert(!conv.online && conv.history.every(entry => entry.state !== 'sending' && entry.state !== 'waiting'), 'nothing left in flight');
});

test('history: unchanged conversations are not rewritten on destroy', async () => {
    const dir = tempDir();
    writeJson(`${dir}/seat-c2r3s4.json`, {key: 'c2r3s4', kind: 'seat', trust: 'seat', seat: 'c2r3s4', unread: 0, lastActivity: 1,
        history: [{id: 'oldentry0001', connId: null, dir: 'in', text: 'x', ts: 1, state: null}], marker: true});
    const f = fixture({listen: false, stateDir: dir});
    f.chat.destroy();
    assert(readJson(`${dir}/seat-c2r3s4.json`).marker === true, 'file untouched');
});

test('history: file names carry the conversation kind; old unprefixed files are ignored', async () => {
    const dir = tempDir();
    writeJson(`${dir}/b.json`, {key: 'b', kind: 'login', trust: 'match', history: [{id: 'oldentry0001', dir: 'in', text: 'old format', ts: 1}]});
    const f = fixture({stateDir: dir});
    assert(!f.chat.conversation('b'), 'old-format file not loaded');
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}hi\n`);
    await until(() => f.chat.conversation('b')?.trust === 'match', 'match');
    f.chat.open('c9r9s9');
    f.chat.send('c9r9s9', 'seat message');
    f.chat.open('localhost');
    f.chat.send('local', 'local message');
    f.chat.destroy();
    const files = name => GLib.file_test(`${dir}/${name}`, GLib.FileTest.EXISTS);
    assert(files('login-b.json') && files('seat-c9r9s9.json') && files('local.json'), 'prefixed files written');
    assert(readJson(`${dir}/b.json`).history[0].text === 'old format', 'old file left untouched');
    const again = fixture({listen: false, stateDir: dir});
    assert(incoming(again.chat, 'b').includes('hi') && outgoing(again.chat, 'c9r9s9').length === 1 &&
        outgoing(again.chat, 'local').length === 1, 'restored from prefixed files');
});

test('verify 10: lines from the gate\'s unverified connection never land in the login conversation', async () => {
    const cPort = port();
    let f = null;
    const c = pingooseServer(cPort, 'b', {onHello: peer => {
        peer.send('plain pretending to be b\n');
        f.now += 61000;               // Stale lookup: B is somewhere else by now.
        f.seats.b = 'c7r7s7';
        peer.send(hello('b'));
        peer.send('\x1eMSG abcdefabcdef msg pretending to be b\n');
    }});
    f = fixture({listen: false, peerPort: cPort});
    f.seats.b = 'c2r3s4';
    f.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    f.chat.open('b');
    await until(() => f.calls.length === 2, 'stale lookup refreshed');
    await sleep(300);
    assert(!incoming(f.chat, 'b').length, `nothing shown as b: ${incoming(f.chat, 'b')}`);
    assert(!c.saw('ACK'), 'no ACK for an unverified connection');
    assert(!f.events.some(([signal, key]) => signal === 'notify' && key === 'b'), 'no banner as b');
});

test('verify 11: reserved logins (seat-shaped, local) stay claimed, connected and unlooked-up', async () => {
    const f = fixture();
    f.seats.c2r3s4 = 'c2r3s4';
    f.seats.local = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    for (const login of ['c2r3s4', 'local']) {
        const client = await lanClient(f.port);
        client.send(`${hello(login)}as ${login}\n`);
        await until(() => incoming(f.chat, 'c2r3s4').includes(`as ${login}`), `${login} recorded on the seat`);
        await sleep(200);
        const conv = f.chat.conversation('c2r3s4');
        assert(!client.closed, `${login}: not disconnected`);
        assert(conv.kind === 'seat' && conv.trust === 'claimed' && conv.claimedLogin === login, `${login}: claimed on the seat key`);
        assert(!f.calls.length, `${login}: no lookup`);
        assert(f.chat.conversation('local')?.kind !== 'login', `${login}: no login conversation`);
        client.close();
        await until(() => !f.chat.conversation('c2r3s4').online, 'closed');
    }
});

test('verify 11: login "blocked" does not collide with blocked.json', async () => {
    const dir = tempDir();
    const f = fixture({stateDir: dir});
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const unknown = await lanClient(f.port);
    unknown.send(`${hello('blocked')}not found yet\n`);
    await until(() => f.chat.conversation('c2r3s4')?.trust === 'claimed', 'not-found claim stays claimed');
    assert(!f.chat.conversation('blocked') && !unknown.closed, 'not promoted, not disconnected');
    unknown.close();
    await until(() => !f.chat.conversation('c2r3s4').online, 'closed');
    f.now += 61000;
    f.seats.blocked = 'c2r3s4';
    const real = await lanClient(f.port);
    real.send(`${hello('blocked')}real one\n`);
    await until(() => incoming(f.chat, 'blocked').includes('real one'), 'a real login named blocked is verified');
    f.chat.open('c9r9s9');
    f.chat.block('c9r9s9');
    f.chat.destroy();
    assert(Array.isArray(readJson(`${dir}/blocked.json`)) && readJson(`${dir}/login-blocked.json`).key === 'blocked', 'separate files');
    const again = fixture({listen: false, stateDir: dir});
    assert(again.chat.blocked.length === 1 && again.chat.conversations.some(conv => conv.key === 'blocked'), 'both restored');
});

test('block: an unverified claim is blocked by IP, never by the claimed login', async () => {
    const dir = tempDir();
    const f = fixture({stateDir: dir});
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = 'c2r3s4.attacker.test';
    const client = await lanClient(f.port);
    client.send(`${hello('b')}spam\n`);
    await until(() => incoming(f.chat, LAN).includes('spam'), 'claimed conversation');
    f.chat.block(LAN);
    assert(f.chat.blocked.length === 1 && f.chat.blocked[0].label.startsWith(LAN) && f.chat.blocked[0].id === `ip:${LAN}`, `blocked: ${JSON.stringify(f.chat.blocked)}`);
    assert(!f.chat.blocked.some(item => item.label.includes('b') && !LAN.includes('b')), 'login b not blocked');
    assert(!f.chat.conversations.some(conv => conv.key === LAN), 'hidden from the list');
    await until(() => client.closed, 'connection closed');
    const retry = await lanClient(f.port);
    await until(() => retry.closed, 'blocked source refused');
    // The real b, verified from its seat, is unaffected.
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    f.chat.unblock(f.chat.blocked[0].id);
    assert(!f.chat.blocked.length && f.chat.conversations.some(conv => conv.key === LAN), 'unblocked and shown again');
    const real = await lanClient(f.port);
    real.send(`${hello('b')}real b\n`);
    await until(() => incoming(f.chat, 'b').includes('real b'), 'b still reachable');
});

test('block: a seat match is blocked by login and survives restart', async () => {
    const dir = tempDir();
    const f = fixture({stateDir: dir});
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}hi\n`);
    await until(() => f.chat.conversation('b')?.trust === 'match', 'match');
    f.chat.block('b');
    assert(f.chat.blocked.length === 1 && f.chat.blocked[0].label === '@b', `blocked: ${JSON.stringify(f.chat.blocked)}`);
    assert(f.events.some(([signal, key]) => signal === 'conversation-removed' && key === 'b'), 'row removed');
    await until(() => client.closed, 'connection closed');
    f.chat.destroy();
    assert(mode(`${dir}/blocked.json`) === 0o600, 'blocked list private');
    const again = fixture({stateDir: dir});
    assert(again.chat.blocked.length === 1 && again.chat.blocked[0].label === '@b', 'restored');
    again.seats.b = 'c2r3s4';
    again.reverse[LAN] = SEAT_HOST('c2r3s4');
    again.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const back = await lanClient(again.port);
    back.send(`${hello('b')}let me in\n`);
    await until(() => back.closed, 'blocked login dropped after verification');
    assert(!incoming(again.chat, 'b').includes('let me in') && !again.chat.unread, 'nothing shown');
});

// ③ Delivery confirmation
const MSG = /^\x1eMSG ([a-z0-9]{12}) (.*)$/;
const msgs = peer => peer.lines.map(line => MSG.exec(line)).filter(Boolean);

// Fake Pingoose B behind the login gate; behaviour(peer, id) decides what to do with each MSG.
function gatedPeer(behaviour) {
    const bPort = port();
    const server = pingooseServer(bPort, 'b', {onMessage: behaviour});
    const f = fixture({listen: false, peerPort: bPort});
    f.seats.b = 'c2r3s4';
    f.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    return {f, server};
}

test('ack: an ACK marks the message sent', async () => {
    const {f, server} = gatedPeer((peer, id) => peer.send(`\x1eACK ${id}\n`));
    f.chat.open('b');
    f.chat.send('b', 'with receipt');
    const entry = outgoing(f.chat, 'b')[0];
    assert(entry.state === 'sending', 'sending first');
    await until(() => entry.state === 'sent', 'sent after ACK');
    const [match] = msgs(server.peers[0]);
    assert(match[1] === entry.id && match[2] === 'with receipt', 'MSG carries the entry id');
    assert(f.events.some(([signal, key, id]) => signal === 'entry-changed' && key === 'b' && id === entry.id), 'entry-changed');
});

test('ack: dropped before ACK -> unconfirmed -> resend keeps the id', async () => {
    const {f, server} = gatedPeer((peer, id, index) => {
        if (index === 0) peer.close();                 // First connection dies without an ACK.
        else peer.send(`\x1eACK ${id}\n`);
    });
    f.chat.open('b');
    f.chat.send('b', 'try twice');
    const entry = outgoing(f.chat, 'b')[0];
    await until(() => entry.state === 'unconfirmed', 'unconfirmed after drop');
    f.chat.resend('b', entry.id);
    assert(entry.state === 'sending', 'sending again');
    await until(() => entry.state === 'sent', 'sent after resend', 5000);
    const ids = server.peers.flatMap(peer => msgs(peer).map(match => match[1]));
    assert(ids.length === 2 && ids.every(id => id === entry.id), `same id twice: ${ids}`);
});

test('ack: no ACK within 5 seconds -> unconfirmed', async () => {
    const {f} = gatedPeer(() => {});
    f.chat.open('b');
    f.chat.send('b', 'into the void');
    const entry = outgoing(f.chat, 'b')[0];
    await sleep(4000);
    assert(entry.state === 'sending', 'still sending at 4s');
    await until(() => entry.state === 'unconfirmed', 'unconfirmed by 5s', 2500);
});

test('ack: a resent message is shown once and ACKed every time', async () => {
    const f = fixture();
    const first = await rawClient(f.port);
    first.send(`${hello('x')}\x1eMSG abcdefabcdef once only\n\x1eMSG abcdefabcdef once only\n`);
    await until(() => first.lines.filter(line => line === '\x1eACK abcdefabcdef').length === 2, 'two ACKs');
    first.close();
    const second = await rawClient(f.port);
    second.send(`${hello('x')}\x1eMSG abcdefabcdef once only\n`);
    await until(() => second.lines.includes('\x1eACK abcdefabcdef'), 'ACK on the new connection');
    assert(incoming(f.chat, 'local').join('|') === 'once only', `shown once: ${incoming(f.chat, 'local')}`);
});

test('ack: MSG or ACK before the hello exchange closes the connection', async () => {
    const f = fixture();
    const client = await rawClient(f.port);
    client.send('\x1eMSG abcdefabcdef sneaky\n');
    await until(() => client.closed, 'MSG before hello closes');
    assert(!incoming(f.chat, 'local').includes('sneaky') && !client.lines.length, 'nothing recorded or sent back');
    const other = await rawClient(f.port);
    other.send('\x1eACK abcdefabcdef\n');
    await until(() => other.closed, 'ACK before hello closes');
});

test('ack: chat.py peer -> sent without confirmation (legacy)', async () => {
    const pyPort = port();
    const py = rawServer(pyPort);   // Never answers hello.
    const f = fixture({listen: false, peerPort: pyPort});
    f.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    f.chat.open('c2r3s4');
    f.chat.send('c2r3s4', 'hi chat.py');
    const entry = outgoing(f.chat, 'c2r3s4')[0];
    await until(() => py.peers[0]?.lines.includes('hi chat.py'), 'plain line after the hello wait', 5000);
    assert(entry.state === 'legacy', `state ${entry.state}`);
    await sleep(5500);
    assert(entry.state === 'legacy', 'never turns into a failure');
});

test('ack: two ChatServices confirm end to end', async () => {
    const b = fixture({login: 'b'});
    const a = fixture({login: 'a', listen: false, peerPort: b.port});
    a.seats.b = 'c2r3s4';
    a.forward[SEAT_HOST('c2r3s4')] = ['127.0.0.1'];
    a.chat.open('b');
    a.chat.send('b', 'hello real b');
    const entry = outgoing(a.chat, 'b')[0];
    await until(() => entry.state === 'sent', 'sent');
    assert(incoming(b.chat, 'local').join('|') === 'hello real b', 'B shows it once');
});

test('block: a blocked conversation is hidden and never dialled', async () => {
    const f = fixture();
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    const client = await lanClient(f.port);
    client.send(`${hello('b')}hi\n`);
    await until(() => f.chat.conversation('b')?.trust === 'match', 'match');
    f.chat.block('b');
    assert(f.chat.conversation('b') === null, 'conversation(key) hides it');
    const calls = f.calls.length;
    f.chat.open('b');
    assert(!f.chat.send('b', 'should not go out'), 'send refused');
    await sleep(300);
    assert(f.calls.length === calls && f.chat.conversation('b') === null, 'no lookup, still hidden');
    f.chat.unblock(f.chat.blocked[0].id);
    assert(f.chat.conversation('b')?.history.length, 'back after unblock with its history');
});

test('block: a blocked login\'s earlier lines stay in place, read, without a silent rewrite', async () => {
    const f = fixture();
    f.manual = true;
    f.seats.b = 'c2r3s4';
    f.reverse[LAN] = SEAT_HOST('c2r3s4');
    f.forward[SEAT_HOST('c2r3s4')] = [LAN];
    f.chat.open('b');
    f.chat.block('b');
    const client = await lanClient(f.port);
    client.send(`${hello('b')}let me in\n`);
    await until(() => incoming(f.chat, 'c2r3s4').includes('let me in') && f.pending.length, 'shown on the seat while checking');
    const shown = history(f.chat, 'c2r3s4').length;
    f.answer(f.pending.shift());
    await until(() => client.closed, 'blocked login dropped once recognised');
    assert(incoming(f.chat, 'c2r3s4').includes('let me in') && history(f.chat, 'c2r3s4').length >= shown,
        'what the UI already shows is not removed behind its back');
    assert(f.chat.conversation('c2r3s4').unread === 0 && f.chat.unread === 0, 'marked read');
});

const DAY = 24 * 3600 * 1000;

test('block: seat/IP blocks expire after LIMITS.blockTtl, login blocks stay', async () => {
    const dir = tempDir();
    const f = fixture({stateDir: dir});
    f.reverse[LAN] = 'c2r3s4.attacker.test';
    const client = await lanClient(f.port);
    client.send(`${hello('x')}spam\n`);
    await until(() => incoming(f.chat, LAN).includes('spam'), 'claimed conversation');
    f.chat.block(LAN);
    f.chat.open('b');
    f.chat.block('b');
    const rules = () => readJson(`${dir}/blocked.json`);
    assert(rules().find(rule => rule.kind === 'ip').expiresAt === 1e12 + DAY, 'IP block expires in 24h');
    assert(rules().find(rule => rule.kind === 'login').expiresAt === null, 'login block is permanent');
    assert(rules().every(rule => !('label' in rule)), 'label is not stored');
    f.now += DAY - 1;
    assert(f.chat.blocked.length === 2, 'still blocked just before expiry');
    f.now += 2;
    assert(f.chat.blocked.map(item => item.label).join('|') === '@b', `only the login block left: ${JSON.stringify(f.chat.blocked)}`);
    assert(f.chat.conversations.some(conv => conv.key === LAN), 'expired conversation shown again');
    assert(rules().length === 1 && rules()[0].kind === 'login', 'expired rule removed from the file');
    const back = await lanClient(f.port);
    back.send('hello again\n');
    await until(() => incoming(f.chat, LAN).includes('hello again'), 'expired source accepted again');
});

test('block: expiresAt survives a restart unchanged', async () => {
    const dir = tempDir();
    const f = fixture({listen: false, stateDir: dir});
    f.chat.open('c9r9s9');
    f.chat.block('c9r9s9');
    const expiresAt = readJson(`${dir}/blocked.json`)[0].expiresAt;
    assert(expiresAt === 1e12 + DAY, 'expires 24h after blocking');
    f.chat.destroy();
    const later23h = fixture({listen: false, stateDir: dir, now: 1e12 + 23 * 3600 * 1000});
    assert(later23h.chat.blocked.length === 1 && !later23h.chat.conversations.some(conv => conv.key === 'c9r9s9'), 'still blocked after restart');
    assert(readJson(`${dir}/blocked.json`)[0].expiresAt === expiresAt, 'not reset by the restart');
    assert(/c9r9s9/.test(later23h.chat.blocked[0].label), 'label shows the seat');
    later23h.chat.destroy();
    const later25h = fixture({listen: false, stateDir: dir, now: 1e12 + 25 * 3600 * 1000});
    assert(!later25h.chat.blocked.length && later25h.chat.conversations.some(conv => conv.key === 'c9r9s9'), 'expired on load');
    assert(readJson(`${dir}/blocked.json`).length === 0, 'pruned on load and written back');
});

async function main() {
    const filter = ARGV[0] ?? '';
    let failed = 0;
    for (const [name, fn] of tests) {
        if (!name.includes(filter)) continue;
        try {
            await fn();
            print(`PASS ${name}`);
        } catch (e) {
            failed++;
            print(`FAIL ${name}: ${e.message}`);
        }
        while (cleanups.length) {
            try { cleanups.pop()(); } catch (_) { /* Best effort. */ }
        }
        await sleep(20);
    }
    return failed;
}

const loop = new GLib.MainLoop(null, false);
let exitCode = 1;
main().then(failed => { exitCode = failed ? 1 : 0; }, e => print(`FAIL harness: ${e}`)).finally(() => loop.quit());
loop.run();
System.exit(exitCode);
