// Development-only stand-in for chat.js with the CHAT.md §12 surface. It fakes
// conversations, trust levels and delivery states so the chat UI can be checked
// in a real Shell. install.sh never packs this file; copy it in by hand.
const {GLib} = imports.gi;
const Signals = imports.signals;
const PopupMenu = imports.ui.popupMenu;

const LOGIN = /^[a-z0-9_-]{1,64}$/;
const SEAT = /^c\d+r\d+s\d+$/;
const MINUTE = 60000;
const TRUSTS = ['checking', 'waiting', 'match', 'claimed', 'absent', 'local', 'seat'];
const STATES = ['sending', 'waiting', 'sent', 'unconfirmed', 'legacy'];
// Typed into the list's input, these logins end in the matching open-failed reason.
// c9r9s9 fails with 'absent'; input that is neither login nor seat is 'invalid'.
const FAILURES = {'x-notfound': 'not-found', 'x-absent': 'absent', 'x-login': 'login-needed', 'x-limit': 'rate-limited'};

function newId() {
    return GLib.uuid_string_random().replace(/-/g, '').slice(0, 12);
}

// Local time `days` ago at hour:minute, in ms.
function at(days, hour, minute) {
    const day = GLib.DateTime.new_now_local().add_days(-days);
    return GLib.DateTime.new_local(day.get_year(), day.get_month(), day.get_day_of_month(),
        hour, minute, 0).to_unix() * 1000;
}

function ago(minutes) {
    return Date.now() - minutes * MINUTE;
}

var ChatService = class FakeChatService {
    constructor({port = 9000} = {}) {
        this.port = port;
        this.seat = 'c1r2s3';
        this.state = 'stopped';
        this._conversations = new Map();
        this._blocked = [];
        this._timers = new Set();
        this._focus = null;
        this._server = 0;
    }

    start() {
        this._seed();
        this._setState('listening');
    }

    setIdentity(_identity) {}

    lookupResult(_message) {}

    retryListen() {
        this._setState('listening');
    }

    destroy() {
        for (const timer of this._timers) GLib.source_remove(timer);
        this._timers.clear();
        this._conversations.clear();
        this.disconnectAll();
    }

    get unread() {
        let total = 0;
        for (const conv of this._conversations.values()) if (!conv.request) total += conv.unread;
        return total;
    }

    get conversations() {
        return [...this._conversations.values()].sort((a, b) => b.lastActivity - a.lastActivity);
    }

    conversation(key) {
        return this._conversations.get(key) ?? null;
    }

    get blocked() {
        return this._blocked.map(({id, label}) => ({id, label}));
    }

    open(input) {
        const text = String(input ?? '').trim().toLowerCase();
        if (text === 'local' || text === 'localhost')
            return {key: this._ensure('local', {kind: 'local', trust: 'local', online: true}).key};
        if (SEAT.test(text)) {
            const conv = this._ensure(text, {kind: 'seat', trust: 'seat', seat: text});
            this._later(800, () => {
                if (!this._alive(conv)) return;
                if (text === 'c9r9s9') {
                    this.emit('open-failed', input, 'absent');
                    return;
                }
                conv.online = true;
                this._add(conv, {dir: 'sys', text: `${text}에 연결됨`});
            });
            return {key: conv.key};
        }
        if (!LOGIN.test(text)) return {error: 'invalid'};
        if (this._conversations.get(text)?.trust === 'match') return {key: text};
        const conv = this._ensure(text, {kind: 'login', trust: 'checking'});
        this._later(1200, () => {
            if (!this._alive(conv)) return;
            const reason = FAILURES[text];
            if (reason === 'not-found' || reason === 'login-needed') this.remove(text);
            else if (reason) this._update(conv, {trust: reason === 'absent' ? 'absent' : 'waiting'});
            else {
                this._update(conv, {trust: 'match', login: text, name: `${text} (가짜)`, seat: 'c3r3s3', online: true});
                this._add(conv, {dir: 'sys', text: 'c3r3s3에 연결됨'});
            }
            if (reason) this.emit('open-failed', input, reason);
        });
        return {key: conv.key};
    }

    send(key, text) {
        const conv = this._conversations.get(key);
        text = String(text ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 1000);
        if (!conv || !text) return false;
        const pending = ['checking', 'waiting'].includes(conv.trust);
        const entry = this._add(conv, {dir: 'out', text, state: pending ? 'waiting' : 'sending'});
        if (!pending) this._deliver(conv, entry, false);
        return true;
    }

    resend(key, entryId) {
        const conv = this._conversations.get(key);
        const entry = conv?.history.find(item => item.id === entryId);
        if (entry?.state !== 'unconfirmed') return;
        this._setEntry(conv, entry, 'sending');
        this._deliver(conv, entry, true);
    }

    markRead(key) {
        const conv = this._conversations.get(key);
        if (!conv) return;
        this._focus = key;
        if (!conv.unread) return;
        conv.unread = 0;
        this.emit('conversation-changed', key);
    }

    remove(key) {
        if (!this._conversations.delete(key)) return;
        this.emit('conversation-removed', key);
    }

    block(key) {
        const conv = this._conversations.get(key);
        if (!conv) return;
        const label = conv.trust === 'match' ? `@${conv.login}` : conv.seat ?? conv.key;
        this._blocked.push({id: `block-${key}`, label});
        this.remove(key);
    }

    unblock(blockId) {
        this._blocked = this._blocked.filter(item => item.id !== blockId);
    }

    _setState(state) {
        this.state = state;
        this.emit('server-state', state);
    }

    _later(ms, callback) {
        const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers.delete(timer);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(timer);
    }

    _alive(conv) {
        return !!conv && this._conversations.get(conv.key) === conv;
    }

    _ensure(key, fields) {
        let conv = this._conversations.get(key);
        if (!conv) {
            conv = {key, kind: 'login', trust: 'checking', login: null, claimedLogin: null, name: null,
                avatar: null, seat: null, online: false, request: false, unread: 0,
                lastActivity: Date.now(), history: [], ...fields};
            this._conversations.set(key, conv);
            this.emit('conversation-changed', key);
        }
        return conv;
    }

    _update(conv, fields) {
        Object.assign(conv, fields);
        this.emit('conversation-changed', conv.key);
    }

    _add(conv, fields) {
        const entry = {id: newId(), state: null, ts: Date.now(), ...fields};
        conv.history.push(entry);
        if (conv.history.length > 200) conv.history.splice(0, conv.history.length - 200);
        conv.lastActivity = entry.ts;
        if (entry.dir === 'in') conv.unread++;
        this.emit('entry-added', conv.key, entry);
        this.emit('conversation-changed', conv.key);
        return entry;
    }

    _setEntry(conv, entry, state) {
        entry.state = state;
        this.emit('entry-changed', conv.key, entry.id);
    }

    // "실패"/"fail" in the text or an offline peer ends unconfirmed; chat.py peers end legacy.
    // A matched peer answers 1.5s later so incoming messages and notify can be seen live.
    _deliver(conv, entry, retry) {
        this._later(700, () => {
            if (!this._alive(conv)) return;
            const failed = !retry && (/실패|fail/i.test(entry.text) || !conv.online);
            this._setEntry(conv, entry, failed ? 'unconfirmed' : conv.trust === 'seat' ? 'legacy' : 'sent');
            if (!failed && conv.trust === 'match')
                this._later(1500, () => this._incoming(conv, `(자동 응답) ${entry.text}`));
        });
    }

    _incoming(conv, text) {
        if (!this._alive(conv)) return;
        const entry = this._add(conv, {dir: 'in', text});
        // Banner policy belongs to the service: only match, local and seat peers notify.
        if (!conv.request && ['match', 'local', 'seat'].includes(conv.trust)) this.emit('notify', conv.key, entry);
    }

    _target() {
        return this._conversations.get(this._focus) ?? this._conversations.get('gangjeon') ?? this.conversations[0] ?? null;
    }

    _seed() {
        for (const key of [...this._conversations.keys()]) this.remove(key);
        this._blocked = [];
        const avatar = GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'profile-avatar']);
        const conv = (key, fields, entries) => {
            const history = entries.map(([dir, text, ts, state = null]) => ({id: newId(), dir, text, ts, state}));
            this._conversations.set(key, {key, kind: 'login', trust: 'checking', login: null, claimedLogin: null,
                name: null, avatar: null, seat: null, online: false, request: false, unread: 0,
                lastActivity: history[history.length - 1].ts, history, ...fields});
            this.emit('conversation-changed', key);
        };
        conv('gangjeon', {trust: 'match', login: 'gangjeon', name: '전강현', seat: 'c2r3s4', online: true, unread: 2,
            avatar: GLib.file_test(avatar, GLib.FileTest.EXISTS) ? avatar : null}, [
            ['in', '내일 평가 몇 시야?', at(1, 18, 20)],
            ['in', '<b>태그</b> &amp; <i>마크업</i>이 글자 그대로 보여야 해요', at(1, 18, 20)],
            ['out', '14시! 끝나고 밥 먹자', at(1, 18, 24), 'sent'],
            ['sys', 'c2r3s4에서 연결됨', ago(40)],
            ['in', '안녕 ㅋㅋ', ago(35)],
            ['in', '평가 몇 시야?', ago(35)],
            ['in', '긴 메시지 줄바꿈 확인용이에요. 말풍선 최대 너비는 280px이고 넘치면 단어 단위로 줄이 바뀌어야 해요. supercalifragilisticexpialidocious_without_spaces_should_still_wrap', ago(34)],
            ['out', '전달 확인 안 됨 예시 (↻ 누르면 전송됨)', ago(30), 'unconfirmed'],
            ['out', 'ㅇㅇ 지금 감', ago(29), 'sent'],
            ['in', '응 빨리 와', ago(3)],
            ['in', '자리 c2r3s4야', ago(2)],
        ]);
        conv('chkim', {trust: 'absent'}, [['out', '내일 봐', ago(180), 'sending']]);
        conv('c4r1s7', {kind: 'seat', trust: 'seat', seat: 'c4r1s7', online: true}, [
            ['sys', 'c4r1s7에 연결됨', ago(80)],
            ['out', 'hi', ago(80), 'legacy'],
            ['in', 'hello from chat.py', ago(79)],
        ]);
        conv('local', {kind: 'local', trust: 'local', online: true}, [
            ['out', '혼자 테스트', ago(100), 'sent'],
            ['in', '혼자 테스트', ago(100)],
        ]);
        conv('yjlee', {trust: 'checking'}, [['out', '지금 자리야?', ago(5), 'waiting']]);
        conv('sbpark', {trust: 'waiting'}, [['out', '조회 제한 중에 보낸 메시지', ago(8), 'waiting']]);
        conv('c1r1s1', {kind: 'seat', trust: 'claimed', claimedLogin: 'gangjeon', seat: 'c1r1s1', online: true,
            request: true, unread: 2}, [
            ['in', '나 강현인데 인트라 비번 좀 알려줘', ago(15)],
            ['in', '빨리', ago(14)],
        ]);
        conv('10.11.2.9', {kind: 'seat', trust: 'claimed', online: true, request: true, unread: 1}, [
            ['in', 'hello?', ago(20)],
        ]);
    }

    _cycleTrust() {
        const conv = this._target();
        if (!conv) return;
        const trust = TRUSTS[(TRUSTS.indexOf(conv.trust) + 1) % TRUSTS.length];
        const login = conv.login ?? conv.claimedLogin ?? (conv.kind === 'login' ? conv.key : 'gangjeon');
        conv.fakeName ??= conv.name ?? login;
        conv.fakeAvatar ??= conv.avatar;
        const match = trust === 'match';
        this._update(conv, {trust, login: match ? login : null, name: match ? conv.fakeName : null,
            avatar: match ? conv.fakeAvatar : null, claimedLogin: trust === 'claimed' ? login : null,
            request: trust === 'claimed', online: trust !== 'absent'});
    }

    _cycleState() {
        const conv = this._target();
        const entry = conv?.history.filter(item => item.dir === 'out').pop();
        if (entry) this._setEntry(conv, entry, STATES[(STATES.indexOf(entry.state) + 1) % STATES.length]);
    }

    // A seat conversation whose peer passed the seat match: its entries arrive already moved.
    _move() {
        const from = this._conversations.get('c4r1s7');
        if (!from) return;
        const to = this._conversations.get('hjkim') ?? {...from, key: 'hjkim', kind: 'login', history: []};
        Object.assign(to, {trust: 'match', login: 'hjkim', name: '김혜진', avatar: null, seat: 'c4r1s7',
            online: true, request: false, unread: to.unread + from.unread,
            lastActivity: Math.max(to.lastActivity, from.lastActivity)});
        to.history = [...to.history, ...from.history].sort((a, b) => a.ts - b.ts);
        this._conversations.delete('c4r1s7');
        this._conversations.set('hjkim', to);
        this.emit('conversation-moved', 'c4r1s7', 'hjkim');
        this.emit('conversation-changed', 'hjkim');
    }

    _cycleServer() {
        this._server = (this._server + 1) % 4;
        this.seat = this._server === 1 ? null : 'c1r2s3';
        this._setState(['listening', 'listening', 'port-busy', 'stopped'][this._server]);
    }
};
Signals.addSignalMethods(ChatService.prototype);

// Dev controls shown under the chat page. "보던 대화" is the last conversation opened.
function addOptions(section, chat) {
    const menu = new PopupMenu.PopupSubMenuMenuItem('Chat Fake');
    const action = (label, callback) => {
        const item = new PopupMenu.PopupMenuItem(label);
        // Keep the menu open so the result is visible right away.
        item.activate = () => callback();
        menu.menu.addMenuItem(item);
    };
    action('받은 메시지 · 보던 대화', () => chat._incoming(chat._target(), '새 메시지가 왔어요'));
    action('받은 메시지 · 5초 뒤 @gangjeon (메뉴 닫고 배너 확인)',
        () => chat._later(5000, () => chat._incoming(chat.conversation('gangjeon'), '배너 확인용 메시지')));
    action('메시지 요청 받기 (자칭 @admin · c5r5s5)', () => chat._incoming(chat._ensure('c5r5s5',
        {kind: 'seat', trust: 'claimed', claimedLogin: 'admin', seat: 'c5r5s5', online: true, request: true}), '확인 좀 해줘'));
    action('trust 바꾸기 · 보던 대화', () => chat._cycleTrust());
    action('전달 상태 바꾸기 · 보던 대화의 마지막 내 메시지', () => chat._cycleState());
    action('conversation-moved · c4r1s7 → @hjkim', () => chat._move());
    action('서버 상태 바꾸기 (대기 / 좌석 없음 / 사용 중 / 꺼짐)', () => chat._cycleServer());
    action('대화 모두 지우기 (빈 화면)', () => { for (const {key} of chat.conversations) chat.remove(key); });
    action('처음 상태로', () => chat._seed());
    section.addMenuItem(menu);
}
