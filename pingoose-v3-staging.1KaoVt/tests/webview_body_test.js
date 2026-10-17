#!/usr/bin/gjs
// Regression test for webview.js readAll(): HTTP bodies must be read to the end, not with a
// single read_bytes (which returns only what has arrived). webview.js starts Gtk when imported,
// so the function source is taken from the file and evaluated here.
// Run: gjs tests/webview_body_test.js
imports.gi.versions.Soup = '2.4';
const {GLib, Gio, Soup} = imports.gi;
const ByteArray = imports.byteArray;
const System = imports.system;
const ROOT = GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.canonicalize_filename(System.programPath, GLib.get_current_dir())));
const source = ByteArray.toString(GLib.file_get_contents(`${ROOT}/webview.js`)[1]);
const match = /^function readAll\([\s\S]*?^}$/m.exec(source);
if (!match) {
    print('FAIL readAll not found in webview.js');
    System.exit(1);
}
const readAll = new Function('GLib', `${match[0]}\nreturn readAll;`)(GLib);

// Serves `body` in 16KB pieces with a pause between them, like a real network response.
function serve(port, body) {
    const service = new Gio.SocketService();
    service.add_inet_port(port, null);
    service.connect('incoming', (_service, conn) => {
        const out = conn.get_output_stream();
        out.write_all(ByteArray.fromString(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`), null);
        let offset = 0;
        const step = () => {
            out.write_all(ByteArray.fromString(body.slice(offset, offset + 16384)), null);
            offset += 16384;
            if (offset < body.length) GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => { step(); return GLib.SOURCE_REMOVE; });
            else conn.close(null);
        };
        step();
        return true;
    });
    service.start();
    return service;
}

function fetch(port, limit) {
    return new Promise(resolve => {
        const session = new Soup.Session();
        const message = Soup.Message.new('GET', `http://127.0.0.1:${port}/`);
        session.send_async(message, null, (s, result) => readAll(s.send_finish(result), limit, resolve));
    });
}

async function main() {
    const port = 20000 + GLib.random_int_range(0, 10000);
    const body = JSON.stringify({login: 'x', location: 'c2r3s4', displayname: 'X', pad: 'a'.repeat(120000)});
    const service = serve(port, body);
    let failed = 0;
    const check = (ok, name) => { print(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failed++; };
    const whole = await fetch(port, 1000000);
    check(whole && whole.length === body.length && JSON.parse(ByteArray.toString(whole)).location === 'c2r3s4',
        'readAll: a 120KB body sent in pieces is read whole and parses');
    const capped = await fetch(port, 50000);
    check(capped === null, 'readAll: a body over the limit gives null');
    service.stop();
    return failed;
}

const loop = new GLib.MainLoop(null, false);
let exitCode = 1;
main().then(failed => { exitCode = failed ? 1 : 0; }, e => print(`FAIL harness: ${e}`)).finally(() => loop.quit());
loop.run();
System.exit(exitCode);
