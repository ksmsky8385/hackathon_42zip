#!/usr/bin/gjs
// Unit tests for chat.js. Run from anywhere: gjs tests/chat_test.js [name-filter]
// Uses random high ports and a temporary state directory; never touches port 9000.
const {Gio, GLib} = imports.gi;
const ByteArray = imports.byteArray;
const System = imports.system;
const ROOT = GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.canonicalize_filename(System.programPath, GLib.get_current_dir())));
imports.searchPath.unshift(ROOT);
const Chat = imports.chat;

let nextPort = 20000 + GLib.random_int_range(0, 20000);
const port = () => nextPort++;
const cleanups = [];
const later = fn => cleanups.push(fn);

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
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

// A raw line-based peer, standing in for chat.py or a hand-written attacker.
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
    return server;
}

function service(...args) {
    const chat = new Chat.ChatService(...args);
    later(() => chat.destroy());
    return chat;
}

const incoming = (chat, key) => (chat.peer(key)?.history ?? []).filter(entry => entry.dir === 'in').map(entry => entry.text);

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ① Transport safety
test('transport: 5KB without newline closes the connection', async () => {
    const listen = port();
    const chat = service(listen);
    chat.start();
    const client = await rawClient(listen);
    client.sendBytes(new Uint8Array(5000).fill(97));
    await until(() => client.closed, 'connection closed');
    assert(!incoming(chat, 'localhost').length, 'nothing recorded');
});

test('transport: Korean sent one byte at a time arrives as one line', async () => {
    const listen = port();
    const chat = service(listen);
    chat.start();
    const client = await rawClient(listen);
    for (const byte of ByteArray.fromString('안녕하세요\n')) {
        client.sendBytes(new Uint8Array([byte]));
        await sleep(5);
    }
    await until(() => incoming(chat, 'localhost').length, 'line received');
    assert(incoming(chat, 'localhost').join('|') === '안녕하세요', `got ${incoming(chat, 'localhost')}`);
});

test('transport: invalid UTF-8 line is dropped, connection kept', async () => {
    const listen = port();
    const chat = service(listen);
    chat.start();
    const client = await rawClient(listen);
    client.sendBytes(new Uint8Array([0xff, 0xfe, 10]));
    client.send('ok\n');
    await until(() => incoming(chat, 'localhost').length, 'line received');
    assert(incoming(chat, 'localhost').join('|') === 'ok' && !client.closed, `got ${incoming(chat, 'localhost')}`);
});

test('transport: third connection from the same IP is refused', async () => {
    const listen = port();
    const chat = service(listen);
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
    const chat = service(listen);
    chat.start();
    const client = await rawClient(listen);
    await sleep(9000);
    assert(!client.closed, 'still open at 9s');
    await until(() => client.closed, 'closed by 10s', 2500);
});

test('transport: HELLO and ACK are not rate limited, text is', async () => {
    const listen = port();
    const chat = service(listen);
    chat.start();
    const client = await rawClient(listen);
    let burst = '';
    for (let i = 0; i < 20; i++) burst += `\x1ePINGOOSE/1 {}\n\x1eACK id${i}\n`;
    client.send(`${burst}one\n`);
    await until(() => incoming(chat, 'localhost').length === 1, 'text after control burst');
    await sleep(200);
    assert(!client.closed, 'control lines do not trip the limit');
    assert(!incoming(chat, 'localhost').some(text => text.includes('\x1e')), 'control lines never shown');
    client.send('x\n'.repeat(12));
    await until(() => client.closed, 'text burst closes');
});

test('transport: regression A <-> B', async () => {
    const listen = port();
    const b = service(listen);
    b.start();
    const a = service(listen);   // Not listening: only dials B on the same port.
    assert(a.open('localhost') === 'localhost', 'open');
    a.send('localhost', 'hi from a');
    await until(() => incoming(b, 'localhost').includes('hi from a'), 'B got message');
    b.send('localhost', 'hi from b');
    await until(() => incoming(a, 'localhost').includes('hi from b'), 'A got reply');
});

test('transport: regression chat.py both directions', async () => {
    const listen = port();
    const chat = service(listen);
    chat.start();
    const client = await rawClient(listen);
    client.send('from chat.py\n');
    await until(() => incoming(chat, 'localhost').includes('from chat.py'), 'incoming plain line');
    chat.send('localhost', 'to chat.py');
    await until(() => client.lines.includes('to chat.py'), 'reply on same connection');

    const other = port();
    const server = rawServer(other);
    const dialer = service(other);
    dialer.open('localhost');
    dialer.send('localhost', 'dialed');
    await until(() => server.peers[0]?.lines.includes('dialed'), 'outgoing plain line');
});

test('transport: regression port busy', async () => {
    const listen = port();
    const first = service(listen);
    first.start();
    const second = service(listen);
    second.start();
    assert(first.state === 'listening' && second.state === 'port-busy', `${first.state}/${second.state}`);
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
