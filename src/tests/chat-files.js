// Local-only integration tests: real Gio sockets and files, no campus hosts or Shell UI.
const {Gio, GLib} = imports.gi;
const ByteArray = imports.byteArray;
imports.searchPath.unshift(GLib.build_filenamev([GLib.get_current_dir(), 'src']));
const Chat = imports.services.chat;
function assert(ok, message) { if (!ok) throw new Error(message); }
const pause = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve(); return GLib.SOURCE_REMOVE;
}));
async function until(check, message) {
    for (let n = 0; n < 500; n++) {
        if (check()) return;
        await pause(10);
    }
    throw new Error(`Timed out: ${message}`);
}
async function rejects(promise, message) {
    let failed = false;
    try { await promise; } catch (_) { failed = true; }
    assert(failed, message);
}
const root = GLib.dir_make_tmp('pingoose-chat-files-XXXXXX');
const path = name => GLib.build_filenamev([root, name]);
const file = name => Gio.File.new_for_path(path(name));
function put(name, bytes) {
    const output = file(name).create(Gio.FileCreateFlags.PRIVATE, null);
    if (bytes.length) output.write_all(bytes, null);
    output.close(null);
}
function contents(name) { return file(name).load_contents(null)[1]; }
function equalBytes(left, right) { return left.length === right.length && left.every((byte, i) => byte === right[i]); }
const reserve = new Gio.SocketListener();
const port = reserve.add_any_inet_port(null);
reserve.close();
const sender = new Chat.ChatService(port);
const receiver = new Chat.ChatService(port);
const transfers = [];
for (const service of [sender, receiver]) service.connect('message', (_service, _key, entry) => {
    if (entry.file) transfers.push(entry.file);
});
const receivedText = [];
receiver.connect('message', (_service, _key, entry) => {
    if (entry.dir === 'in' && !entry.file) receivedText.push(entry.text);
});
let sendingPeer;
async function connect() {
    sendingPeer = sender._peer('localhost', '127.0.0.1');
    sender.send(sendingPeer.key, 'Connected for local file tests');
    await until(() => sendingPeer.connections.length && receiver.peer('localhost')?.connections.length, 'local connection');
}
async function offer(source = '테스트 <b> 원본.bin') {
    const sent = await sender.sendFile(sendingPeer.key, path(source));
    await until(() => receiver._files.has(sent.id), 'file offer');
    return [sent, receiver._files.get(sent.id)];
}
async function settled(...items) {
    await until(() => items.every(item => !['preparing', 'offered', 'saving', 'sending', 'receiving', 'confirming'].includes(item.state)), 'transfer termination');
    await Promise.all(items.map(item => item.cleanup));
}
async function frame(payload) {
    await sender._sendFileFrame(sendingPeer, sendingPeer.connections[0], payload);
}
async function forgedOffer(size = 1) {
    const id = GLib.uuid_string_random();
    await frame({type: 'offer', id, name: 'untrusted.bin', size});
    await until(() => receiver._files.has(id), 'untrusted offer');
    return receiver._files.get(id);
}

async function main() {
    const payload = Uint8Array.from({length: 128 * 1024 + 7}, (_, i) => (i * 31) % 256);
    put('테스트 <b> 원본.bin', payload);
    put('empty', new Uint8Array(0));
    const original = ByteArray.fromString('Never replace or remove this file.');
    put('existing', original);
    file('link').make_symbolic_link(path('existing'), null);
    receiver.start();
    assert(receiver.state === 'listening', 'test listener starts');
    await connect();

    for (const name of ['../escape', '..', '.', '/absolute', 'a\\b', 'a\nb', 'a\0b', 'x'.repeat(256), '\u202eevil'])
        assert(!Chat.validFileName(name), `unsafe filename rejected: ${JSON.stringify(name)}`);
    assert(Chat.validFileName('한글 <b>.bin'), 'plain unicode filename allowed');
    const partialWrites = [];
    const shortWriter = {
        write_bytes_async(bytes, _priority, _cancel, callback) {
            const part = bytes.toArray().slice(0, 2);
            partialWrites.push(...part);
            callback(this, part.length);
        },
        write_bytes_finish(count) { return count; },
    };
    await Chat.writeAll(shortWriter, new Uint8Array([1, 2, 3, 4, 5]), null);
    assert(equalBytes(partialWrites, [1, 2, 3, 4, 5]), 'short writes preserve all bytes');
    const [sent, received] = await offer();
    await receiver._fileFrame(received.peer, {}, JSON.stringify({type: 'cancel', id: received.id}));
    assert(received.state === 'offered', 'another connection cannot control this transfer');
    // Approval can take longer than the old five-second dialing timeout.
    await pause(5500);
    assert(sent.state === 'offered' && received.state === 'offered' && sent.done === 0 && !received.stream,
        'no payload or output before approval; idle connection stays open');
    await rejects(sender.sendFile(sendingPeer.key, path('empty')), 'one transfer per peer');
    await receiver.acceptFile(received.id, path('received.bin'));
    sender.send(sendingPeer.key, 'Text during file transfer <b>plain</b>');
    await settled(sent, received);
    assert(sent.state === 'complete' && received.state === 'complete', `binary transfer completes: ${sent.error} / ${received.error}`);
    const actual = contents('received.bin');
    assert(equalBytes(actual, payload), `binary file is byte-identical (${actual.length}/${payload.length}; first difference ${actual.findIndex((byte, i) => byte !== payload[i])})`);
    assert(receivedText.includes('Text during file transfer <b>plain</b>'), 'text still works during transfer');
    const mode = file('received.bin').query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::mode');
    assert((mode & 0o077) === 0 && (mode & 0o111) === 0, 'received file is private and not executable');
    print('PASS: explicit approval, idle connections, binary integrity, progress, private files, concurrent text');

    const [emptyOut, emptyIn] = await offer('empty');
    await receiver.acceptFile(emptyIn.id, path('received-empty'));
    await settled(emptyOut, emptyIn);
    assert(emptyOut.state === 'complete' && contents('received-empty').length === 0, 'empty file supported');
    const [declinedOut, declinedIn] = await offer();
    receiver.cancelFile(declinedIn.id);
    await settled(declinedOut, declinedIn);
    assert(declinedOut.state === 'rejected' && declinedOut.done === 0, 'decline sends no data');

    for (const name of ['existing', 'link']) {
        const [outgoing, incoming] = await offer();
        await rejects(receiver.acceptFile(incoming.id, path(name)), 'existing target must fail');
        await settled(outgoing, incoming);
        assert(incoming.state === 'failed' && equalBytes(contents('existing'), original), 'existing target and symlink target preserved');
        assert(file(name).query_exists(null), 'existing path never deleted during cleanup');
    }
    await rejects(sender.sendFile(sendingPeer.key, root), 'directory rejected');
    await rejects(sender.sendFile(sendingPeer.key, path('link')), 'source symlink rejected');
    const large = file('too-large').create(Gio.FileCreateFlags.PRIVATE, null);
    large.truncate(Chat.MAX_FILE_SIZE + 1, null);
    large.close(null);
    await rejects(sender.sendFile(sendingPeer.key, path('too-large')), 'oversized source rejected');
    const boundary = file('at-limit').create(Gio.FileCreateFlags.PRIVATE, null);
    boundary.truncate(Chat.MAX_FILE_SIZE, null);
    boundary.close(null);
    const [limitOut, limitIn] = await offer('at-limit');
    await receiver.acceptFile(limitIn.id, path('received-limit'));
    await settled(limitOut, limitIn);
    const limitBytes = contents('received-limit');
    assert(limitOut.state === 'complete' && limitBytes.length === Chat.MAX_FILE_SIZE && limitBytes.every(byte => byte === 0), '10 MiB boundary transfers without corruption');
    print('PASS: empty file, decline, 10 MiB boundary/type limits, no overwrite or symlink clobber');

    for (const bad of [{name: '../escape', size: 1}, {name: 'huge', size: Chat.MAX_FILE_SIZE + 1},
        {name: 'negative', size: -1}, {name: 'fraction', size: 1.5}])
        await frame({type: 'offer', id: GLib.uuid_string_random(), ...bad});
    sender.send(sendingPeer.key, 'After invalid metadata');
    await until(() => receivedText.includes('After invalid metadata'), 'invalid metadata processed');
    assert(receiver._files.size === 0, 'invalid metadata creates no transfers');

    const unapproved = await forgedOffer();
    await frame({type: 'data', id: unapproved.id, data: 'YQ=='});
    await settled(unapproved);
    assert(unapproved.state === 'failed' && !unapproved.created, 'data without approval never touches disk');
    for (const [name, size, data, hash] of [
        ['bad-base64', 1, '!!!!', null], ['too-many-bytes', 1, 'YWI=', null],
        ['bad-hash', 1, 'YQ==', '0'.repeat(64)], ['truncated', 2, 'YQ==', '0'.repeat(64)],
    ]) {
        const incoming = await forgedOffer(size);
        await receiver.acceptFile(incoming.id, path(name));
        await frame({type: 'data', id: incoming.id, data});
        if (hash) await frame({type: 'end', id: incoming.id, sha256: hash});
        await settled(incoming);
        assert(incoming.state === 'failed' && !file(name).query_exists(null), `${name}: invalid partial output removed`);
    }
    print('PASS: untrusted metadata, unsolicited data, invalid base64/size/hash and truncated-file cleanup');

    const [cancelledOut, cancelledIn] = await offer();
    const cancelSignal = receiver.connect('file-changed', (_service, _key, id) => {
        if (id === cancelledIn.id && cancelledIn.state === 'receiving' && cancelledIn.done > 0) receiver.cancelFile(id);
    });
    await receiver.acceptFile(cancelledIn.id, path('cancelled-partial'));
    await settled(cancelledOut, cancelledIn);
    receiver.disconnect(cancelSignal);
    assert(cancelledIn.done > 0 && cancelledIn.state === 'cancelled' && !file('cancelled-partial').query_exists(null), 'cancel removes a partially written file');
    const [timeoutOut, timeoutIn] = await offer();
    receiver._touchFile(timeoutIn, 1);
    await settled(timeoutOut, timeoutIn);
    assert(timeoutIn.state === 'failed' && timeoutIn.error.includes('timed out'), 'unanswered offer times out');

    // Split a UTF-8 character across reads and coalesce multiple lines into the next read.
    await until(() => !sendingPeer.writing && !sendingPeer.queue.length, 'idle writer');
    const utf8 = ByteArray.fromString('분할 UTF-8\n두 번째\n');
    await Chat.writeAll(sendingPeer.connections[0].get_output_stream(), utf8.slice(0, 1), null);
    await pause(20);
    await Chat.writeAll(sendingPeer.connections[0].get_output_stream(), utf8.slice(1), null);
    await until(() => receivedText.includes('두 번째'), 'split UTF-8 text');
    assert(receivedText.includes('분할 UTF-8'), 'UTF-8 decoder waits for a whole line');
    print('PASS: cancellation cleanup, offer timeout, fragmented UTF-8 and coalesced lines');

    const [blockedOut, blockedIn] = await offer();
    const blockSignal = receiver.connect('file-changed', (_service, _key, id) => {
        if (id === blockedIn.id && blockedIn.state === 'receiving' && blockedIn.done > 0) receiver.setBlocked(['localhost']);
    });
    await receiver.acceptFile(blockedIn.id, path('blocked-partial'));
    await settled(blockedOut, blockedIn);
    receiver.disconnect(blockSignal);
    assert(!receiver.peer('localhost') && !file('blocked-partial').query_exists(null), 'block cancels transfer and removes partial file');
    receiver.setBlocked([]);
    await until(() => !sendingPeer.connections.length, 'blocked connection closes');
    await connect();

    const [disconnectedOut, disconnectedIn] = await offer();
    await receiver.acceptFile(disconnectedIn.id, path('disconnected-partial'));
    sender.close('localhost');
    await settled(disconnectedOut, disconnectedIn);
    assert(disconnectedIn.state === 'failed' && !file('disconnected-partial').query_exists(null), 'disconnect removes partial output');
    await connect();

    // A peer cannot make read_line_async allocate an unbounded newline-free message.
    await until(() => !sendingPeer.writing, 'idle writer before oversized line');
    await Chat.writeAll(sendingPeer.connections[0].get_output_stream(), new Uint8Array(20000).fill(65), null);
    await until(() => !sendingPeer.connections.length, 'oversized line disconnect');
    await connect();

    const [logoutOut, logoutIn] = await offer();
    await receiver.acceptFile(logoutIn.id, path('logout-partial'));
    receiver.destroy();
    await settled(logoutOut, logoutIn);
    assert(logoutIn.state === 'cancelled' && !file('logout-partial').query_exists(null), 'logout/destroy cleans active output');
    assert(sender._files.size === 0 && receiver._files.size === 0, 'no active transfers remain');
    print('PASS: blocking, disconnect, bounded network input, logout cleanup');
}

const loop = new GLib.MainLoop(null, false);
let failed = false;
main().catch(error => { failed = true; printerr(`${error}\n${error.stack}`); }).finally(async () => {
    sender.destroy();
    receiver.destroy();
    await Promise.all(transfers.map(transfer => transfer.cleanup));
    const directory = Gio.File.new_for_path(root);
    const names = directory.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    let info;
    while ((info = names.next_file(null))) directory.get_child(info.get_name()).delete(null);
    names.close(null);
    directory.delete(null);
    loop.quit();
});
loop.run();
if (failed) imports.system.exit(1);
