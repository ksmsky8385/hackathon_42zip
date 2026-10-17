const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync('src/ui/chatPanel.js', 'utf8');
const children = [], notifications = [], sent = [], accepted = [];
const context = {
    Me: {path: '/extension'},
    Main: {notify: (...args) => notifications.push(args)},
    Gio: {SubprocessFlags: {STDOUT_PIPE: 1}, Subprocess: {new(argv) {
        const child = {
            argv, successful: true,
            communicate_utf8_async(_input, _cancel, callback) { this.callback = callback; },
            communicate_utf8_finish(output) { return [true, output]; },
            get_successful() { return this.successful; },
            force_exit() { this.killed = true; },
            finish(path) { this.callback(this, JSON.stringify(path)); },
        };
        children.push(child);
        return child;
    }}},
};
vm.createContext(context);
vm.runInContext('class Probe {' +
    source.slice(source.indexOf('    _stopFileChooser()'), source.indexOf('    _appendFileEntry(')) +
    source.slice(source.indexOf('    _updateFileEntry('), source.indexOf('    _renderChatStatus()')) +
    '}; globalThis.Probe = Probe;', context);
const first = {key: 'c2r1s1'}, second = {key: 'c2r1s2'};
const peers = new Map([[first.key, first], [second.key, second]]);
const chat = {
    peer: key => peers.get(key),
    sendFile: (key, path) => { sent.push([key, path]); return Promise.resolve(); },
    acceptFile: (id, path) => { accepted.push([id, path]); return Promise.resolve(); },
};
const panel = new context.Probe();
panel._chat = chat;
panel._chatActive = first.key;
panel._chatUi = {files: new Map()};
panel._indicator = {loginOnly: false, menu: {close() {}}};
panel._chooseChatFile();
panel._chooseChatFile();
assert.equal(children.length, 1, 'only one chooser at a time');
assert.deepEqual(Array.from(children[0].argv), ['/usr/bin/gjs', '/extension/worker/fileChooser.js', 'open', '']);
panel._chatActive = second.key;
children[0].finish('/tmp/source file');
assert.deepEqual(sent, [[first.key, '/tmp/source file']], 'chooser stays bound to original seat, not newly selected tab');

panel._chatActive = first.key;
panel._chooseChatFile();
peers.delete(first.key);
children[1].finish('/tmp/not-sent');
assert.equal(sent.length, 1, 'closed/blocked conversation cannot send a stale selection');
peers.set(first.key, first);
panel._chooseChatFile();
panel._stopFileChooser();
children[2].finish('/tmp/after-logout');
assert.equal(children[2].killed, true);
assert.equal(sent.length, 1, 'late chooser result after reset is ignored');
panel._chooseChatFile();
panel._chat = {...chat};
children[3].finish('/tmp/old-session');
assert.equal(sent.length, 1, 'old session cannot send in new session');
panel._chat = chat;

const transfer = {id: 'file-id', peer: first, name: '$(not a command).bin', dir: 'in', size: 100, done: 0, state: 'offered'};
panel._chooseChatFile(transfer);
assert.deepEqual(Array.from(children[4].argv).slice(2), ['save', transfer.name], 'file name is an argv value, never shell code');
children[4].finish('/tmp/selected-target');
assert.deepEqual(accepted, [[transfer.id, '/tmp/selected-target']]);
panel._chooseChatFile();
children[5].finish(null);
assert.equal(sent.length, 1, 'cancelled chooser sends nothing');
panel._chooseChatFile();
children[6].successful = false;
children[6].finish(null);
assert.equal(notifications.length, 1, 'chooser failures are reported');
console.log('PASS: chooser target binding, single dialog, cancellation/logout/block lifecycle, errors and safe argv');

const widgets = {transfer, status: {}, receive: {}, cancel: {}, actions: {}};
panel._chatUi.files.set(transfer.id, widgets);
panel._updateFileEntry(transfer.id);
assert.equal(widgets.receive.visible, true);
assert.equal(widgets.cancel.label, 'Decline');
transfer.state = 'receiving'; transfer.done = 42;
panel._updateFileEntry(transfer.id);
assert.equal(widgets.receive.visible, false);
assert.equal(widgets.cancel.label, 'Cancel');
assert.equal(widgets.status.text, 'Receiving · 42%');
transfer.state = 'complete'; transfer.path = '/tmp/<b>plain text</b>';
panel._updateFileEntry(transfer.id);
assert.equal(widgets.actions.visible, false);
assert.equal(widgets.status.text, 'Saved: /tmp/<b>plain text</b>');
transfer.state = 'failed'; transfer.error = 'Disk full';
panel._updateFileEntry(transfer.id);
assert.equal(widgets.status.text, 'Transfer failed · Disk full');
console.log('PASS: receive/decline/cancel actions, progress, saved path and failure state');
