#!/usr/bin/gjs
imports.gi.versions.Gtk = '3.0';
imports.gi.versions.WebKit2 = '4.0';
imports.gi.versions.Soup = '2.4';
const {Gio, GLib, Gtk, Soup, WebKit2} = imports.gi;
const ByteArray = imports.byteArray;
const System = imports.system;
imports.searchPath.unshift(GLib.path_get_dirname(System.programPath));
const Model = imports.evaluations;
const {readProfileDOM, summarizeLogtime} = imports.profileParser;
const HOME = 'https://profile-v3.intra.42.fr/';
const ENDPOINT = 'https://intrapy.intra.42.fr/api/v1/users/me/scale_teams';
// Summary is also requested when the user hides the evaluations widget.
const AUTH_REQUESTS = [ENDPOINT, 'https://intrapy.intra.42.fr/api/v1/users/me/summary'];
const TEST = ARGV.includes('--self-test');
const UID = new Gio.Credentials().get_unix_user();
const now = () => GLib.get_monotonic_time() / 1000000;
let worker = null;
let owner = 0;
let stopped = false;
let exitCode = 0;
const testMessages = [];
let lastStatus = '';
function emit(message) {
    if (stopped) return;
    if (TEST) testMessages.push(message);
    else print(JSON.stringify(message));
}
function status(state, extra = {}) {
    const message = {type: 'status', state, ...extra};
    const key = JSON.stringify(message);
    if (state !== 'watching' && key === lastStatus) return;
    lastStatus = key;
    emit(message);
}
function stop(code = 0) {
    if (stopped) return;
    stopped = true;
    exitCode = code;
    worker?.close();
    if (owner) Gio.bus_unown_name(owner);
    Gtk.main_quit();
}
function privateDirectory(path) {
    if (GLib.mkdir_with_parents(path, 0o700) !== 0) throw new Error('storage-error');
    const file = Gio.File.new_for_path(path);
    const info = file.query_info('standard::type,unix::uid', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() !== Gio.FileType.DIRECTORY || info.get_attribute_uint32('unix::uid') !== UID)
        throw new Error('storage-error');
    file.set_attribute_uint32('unix::mode', 0o700, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
}
// Reads a whole HTTP body (null when it fails or exceeds limit). A single read_bytes returns
// only what has arrived so far, which truncates large API responses and images.
function readAll(stream, limit, done) {
    const chunks = [];
    let size = 0;
    const finish = bytes => {
        try { stream.close(null); } catch (_) {}
        done(bytes);
    };
    const next = () => stream.read_bytes_async(32768, GLib.PRIORITY_DEFAULT, null, (input, result) => {
        let bytes;
        try { bytes = input.read_bytes_finish(result).get_data() || new Uint8Array(0); } catch (_) { finish(null); return; }
        size += bytes.length;
        if (size > limit) { finish(null); return; }
        if (bytes.length) { chunks.push(bytes); next(); return; }
        const all = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
        finish(all);
    });
    next();
}
function profileURI(uri) {
    try {
        const parsed = GLib.Uri.parse(uri || '', GLib.UriFlags.NONE);
        return parsed.get_scheme() === 'https' && parsed.get_host() === 'profile-v3.intra.42.fr' &&
            !parsed.get_userinfo() && [-1, 443].includes(parsed.get_port());
    } catch (_) { return false; }
}
function allowedURI(uri) {
    if (uri === 'about:blank') return true;
    try {
        const parsed = GLib.Uri.parse(uri, GLib.UriFlags.NONE);
        const host = parsed.get_host() || '';
        return parsed.get_scheme() === 'https' && !parsed.get_userinfo() && [-1, 443].includes(parsed.get_port()) &&
            (host === 'auth.42.fr' || host === 'intra.42.fr' || host.endsWith('.intra.42.fr'));
    } catch (_) { return false; }
}

class Worker {
    constructor() {
        this.login = GLib.get_user_name();
        this.auth = null;
        this.loginWindow = false;
        this.nextProfileRead = 0;
        this.nextProfileReload = now() + 45;
        this.profileReading = false;
        this.avatarURL = null;
        this.avatarResources = new Map();
        this.profileDiagnostics = {};
        this.diagnosticUntil = TEST ? 0 : now() + 90;
        this.pending = null;
        this.nextPoll = Infinity;
        this.notBefore = 0;
        this.reloadAt = Infinity;
        this.backoff = 20;
        this.lastPageLoad = now();
        this.cancel = new Gio.Cancellable();
        this.session = new Soup.Session({timeout: 15, ssl_strict: true, user_agent: 'Pingoose/3'});
        this.stateDirectory = TEST ? GLib.dir_make_tmp('pingoose-view-check-XXXXXX') :
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose']);
        privateDirectory(this.stateDirectory);
        this.signedOutFile = Gio.File.new_for_path(`${this.stateDirectory}/signed-out`);
        this.webLoginOnlyFile = Gio.File.new_for_path(`${this.stateDirectory}/web-login-only`);
        this.signedOut = !TEST && this.signedOutFile.query_exists(null);
        this.clearingLogin = false;
        this.stateFile = Gio.File.new_for_path(`${this.stateDirectory}/intrapy-evaluations.json`);
        const directory = GLib.build_filenamev([GLib.get_user_data_dir(), 'pingoose']);
        if (!TEST) privateDirectory(directory);
        const manager = TEST ? WebKit2.WebsiteDataManager.new_ephemeral() : new WebKit2.WebsiteDataManager({
            base_data_directory: `${directory}/profile`, base_cache_directory: `${directory}/cache`,
        });
        this.dataManager = manager;
        this.context = WebKit2.WebContext.new_with_website_data_manager(manager);
        this.context.connect('download-started', (_context, download) => download.cancel());
        if (!TEST) this.context.get_cookie_manager().set_persistent_storage(
            `${directory}/cookies.sqlite`, WebKit2.CookiePersistentStorage.SQLITE);
        this.view = new WebKit2.WebView({web_context: this.context});
        this.view.get_settings().set_enable_write_console_messages_to_stdout(false);
        this.window = new Gtk.Window({title: 'Loading…', default_width: 1000, default_height: 750});
        const header = new Gtk.HeaderBar({title: 'Loading…', show_close_button: true});
        const syncPageTitle = () => {
            const title = (this.view.get_title() || '').trim() || 'Loading…';
            this.window.set_title(title);
            header.set_title(title);
        };
        this.view.connect('notify::title', syncPageTitle);
        const home = new Gtk.Button({label: 'Intra Home'});
        home.connect('clicked', () => this.view.load_uri(HOME));
        header.pack_start(home);
        this.window.set_titlebar(header);
        this.window.add(this.view);
        this.window.connect('delete-event', () => { this.window.hide(); return true; });
        this.view.connect('permission-request', (_view, request) => { request.deny(); return true; });
        this.view.connect('decide-policy', (_view, decision, type) => {
            if (type !== WebKit2.PolicyDecisionType.NAVIGATION_ACTION && type !== WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION)
                return false;
            if (type === WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION ||
                !allowedURI(decision.get_navigation_action().get_request().get_uri())) {
                decision.ignore(); return true;
            }
            return false;
        });
        this.view.connect('load-failed', () => {
            if (!this.auth) { status('network-error'); this.reloadAt = now() + 30; }
            return false;
        });
        this.view.connect('load-changed', (_view, event) => {
            if (event === WebKit2.LoadEvent.STARTED) this.lastPageLoad = now();
            if (event === WebKit2.LoadEvent.FINISHED && !TEST && !this.auth) {
                status(profileURI(this.view.get_uri()) ? 'loading' : 'login-needed');
            }
        });
        this.view.connect('resource-load-started', (_view, resource, request) => {
            const uri = request.get_uri() || '';
            if (/^https:\/\/cdn\.intra\.42\.fr\/users\//.test(uri)) {
                if (this.avatarResources.size >= 8) this.avatarResources.clear();
                this.avatarResources.set(uri, resource);
                resource.connect('finished', () => { this.nextProfileRead = 0; });
            }
            if (/logtime|locations/i.test(uri)) {
                resource.connect('finished', () => this.inspectLogtime(resource, uri, resource.get_response()));
            }
            if (!uri.startsWith('https://intrapy.intra.42.fr/') || request.get_http_method() !== 'GET') return;
            try {
                const header = request.get_http_headers()?.get_one('Authorization');
                if (header) {
                    this.acceptAuthorization(header);
                }
                resource.connect('finished', () => {
                    if (stopped) return;
                    const response = resource.get_response();
                    this.inspectLogtime(resource, uri, response);
                    this.inspectProfileResource(resource, uri, response);
                    this.nextProfileRead = 0;
                    if (response?.get_status_code() === 429)
                        this.fail('rate-limit', Model.retryAfter(response.get_http_headers()?.get_one('Retry-After')));
                });
            } catch (error) {
                if (error.message === 'account-error') this.logout('account-error');
                else { this.auth = null; status('auth-error'); }
            }
        });
        this.view.show();
        if (!TEST) {
            this.input = new Gio.DataInputStream({base_stream: new Gio.UnixInputStream({fd: 0, close_fd: false})});
            this.readCommand();
            this.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this.tick(); return GLib.SOURCE_CONTINUE;
            });
            // Try automatic background refresh first
            if (this.signedOut) status('login-needed');
            else {
                if (!this.tryPythonRefresh()) status('loading');
                this.view.load_uri(HOME);
            }
        }
    }

    readProfile() {
        if (this.profileReading || !profileURI(this.view.get_uri())) return;
        this.nextProfileRead = now() + 2;
        this.profileReading = true;
        const identity = this.auth;
        this.view.run_javascript_in_world(`(${readProfileDOM.toString()})(${JSON.stringify(identity.login)})`, 'pingoose-profile', this.cancel, (view, result) => {
            this.profileReading = false;
            if (stopped || this.auth !== identity) return;
            try {
                const profile = JSON.parse(view.run_javascript_in_world_finish(result).get_js_value().to_string());
                if (profile.profileLogin && profile.profileLogin !== identity.login) { this.logout('account-error'); return; }
                if (!profile.name && profile.level === null) { this.nextProfileRead = now() + 3; return; }
                const coreReady = profile.name && profile.level !== null && profile.progress !== null && profile.points !== null;
                if (Array.isArray(profile.projects) && !profile.projects.length) {
                    if (!coreReady || this.view.is_loading) this.emptyProjectsSince = null;
                    else if (!this.emptyProjectsSince) this.emptyProjectsSince = now();
                    if (!this.emptyProjectsSince || now() - this.emptyProjectsSince < 6) profile.projects = null;
                } else this.emptyProjectsSince = null;
                emit({type: 'profile', login: identity.login, ...profile, avatar: undefined});
                if (profile.avatar && profile.avatar !== this.avatarURL) this.loadAvatar(profile.avatar, identity);
                const resource = this.avatarResources.get(profile.avatar);
                const report = JSON.stringify({projects: profile.projects?.length ?? null, hasImage: !!profile.avatar, resources: this.avatarResources.size,
                    matched: !!resource, httpStatus: resource?.get_response()?.get_status_code() ?? null});
                if (report !== this.avatarReport) {
                    this.avatarReport = report;
                    Gio.File.new_for_path(`${this.stateDirectory}/profile-image-status.json`).replace_contents(
                        ByteArray.fromString(report), null, false,
                        Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                }
            } catch (_) { this.nextProfileRead = now() + 10; }
        });
    }

    loadAvatar(url, identity) {
        // Reuse the image loaded by the authenticated WebKit page. A separate
        // HTTP client can be refused by the CDN even for the same image URL.
        const resource = this.avatarResources.get(url);
        if (!resource || !/^https:\/\/cdn\.intra\.42\.fr\/users\//.test(url)) return;
        const response = resource.get_response();
        if (!response || response.get_status_code() !== 200 ||
            !/^image\//.test(response.get_mime_type() || '') || response.get_content_length() > 2000000) return;
        this.avatarURL = url;
        resource.get_data(this.cancel, (item, result) => {
            try {
                const image = item.get_data_finish(result);
                if (stopped || this.auth !== identity) { this.avatarURL = null; return; }
                if (!image || !image.length || image.length > 2000000) throw new Error('invalid-image');
                Gio.File.new_for_path(`${this.stateDirectory}/profile-avatar`).replace_contents(image, null, false,
                    Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                emit({type: 'profile-avatar', login: identity.login});
            } catch (_) { this.avatarURL = null; }
        });
    }

    inspectLogtime(resource, uri, response) {
        if (!this.auth || this.signedOut || !/^https:\/\/translate\.intra\.42\.fr\/users\/\d+\/locations_stats\//.test(uri) || response?.get_status_code() !== 200) return;
        this.logtimeURL = uri;
        this.refreshLogtime();
    }

    refreshLogtime() {
        if (!this.auth || !this.logtimeURL || this.logtimePending || now() < (this.nextLogtime || 0)) return;
        this.logtimePending = true;
        this.nextLogtime = now() + 60;
        const identity = this.auth;
        const message = Soup.Message.new('GET', this.logtimeURL);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        message.request_headers.append('Authorization', identity.header);
        this.session.queue_message(message, (_session, result) => {
            this.logtimePending = false;
            if (stopped || this.auth !== identity) return;
            try {
                if (result.status_code !== 200 || result.response_body.length > 1000000) throw new Error('logtime-unavailable');
                const summary = summarizeLogtime(JSON.parse(result.response_body.data));
                emit({type: 'study-time', login: identity.login, ...summary});
            } catch (_) { emit({type: 'study-time', login: identity.login, monthMinutes: null, todayMinutes: null}); }
        });
    }

    inspectProfileResource(resource, uri, response) {
        if (!this.auth || this.signedOut || TEST || now() > this.diagnosticUntil || response?.get_status_code() !== 200) return;
        const path = uri.split('?')[0].replace('https://intrapy.intra.42.fr', '');
        // Only the signed-in user's profile requests, never other users or evaluations.
        if (!/^\/api\/v1\/users\/me(?:\/|$)/.test(path) ||
            /scale_teams|events|logtime|projects|feedback/.test(path) ||
            Object.keys(this.profileDiagnostics).length >= 20 || this.profileDiagnostics[path]) return;
        if (!/json/i.test(response.get_mime_type() || '') || response.get_content_length() > 1000000) return;
        this.profileDiagnostics[path] = {pending: true};
        resource.get_data(this.cancel, (item, result) => {
            if (stopped || this.signedOut || !this.auth) return;
            try {
                const data = item.get_data_finish(result);
                if (data.length > 1000000) return;
                const body = JSON.parse(ByteArray.toString(data));
                const fields = [];
                const allowed = /^(login|preferred_username|display_name|first_name|last_name|level|correction_point|correction_points|evaluation_points|pace|deadline|milestone_deadline|begin_at|end_at|image_url|avatar_url|picture_url)$/;
                const walk = (value, prefix, depth) => {
                    if (depth > 7 || fields.length >= 300) return;
                    if (Array.isArray(value)) { value.slice(0, 3).forEach((v, i) => walk(v, `${prefix}[${i}]`, depth + 1)); return; }
                    if (!value || typeof value !== 'object') return;
                    for (const [key, v] of Object.entries(value)) {
                        if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key) ||
                            /token|secret|password|email|phone|address/i.test(key)) continue;
                        const field = {path: `${prefix}.${key}`, type: v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v};
                        if (allowed.test(key) && (typeof v === 'number' || typeof v === 'string'))
                            field.value = typeof v === 'string' ? v.slice(0, 300) : v;
                        fields.push(field);
                        walk(v, field.path, depth + 1);
                        if (fields.length >= 300) break;
                    }
                };
                walk(body, '$', 0);
                this.profileDiagnostics[path] = {fields};
                Gio.File.new_for_path(`${this.stateDirectory}/profile-diagnostics.json`).replace_contents(
                    ByteArray.fromString(JSON.stringify({checkedAt: new Date().toISOString(), endpoints: this.profileDiagnostics}, null, 2)),
                    null, false, Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            } catch (_) { this.profileDiagnostics[path] = {error: 'response-unavailable'}; }
        });
    }

    tryPythonRefresh() {
        if (this.signedOut || this.webLoginOnlyFile.query_exists(null)) return false;
        try {
            const extDir = GLib.path_get_dirname(System.programPath);
            const candidates = [
                GLib.build_filenamev([extDir, 'token_refresher.py']),
                GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'token_refresher.py']),
                GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'intra_pure.py']),
            ];
            let pyScript = null;
            for (const path of candidates) {
                if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
                    pyScript = path;
                    break;
                }
            }
            if (!pyScript) return false;

            const pyBin = GLib.find_program_in_path('python3') || '/usr/bin/python3';
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            });
            const proc = launcher.spawnv([pyBin, pyScript]);
            const [ok, stdout, stderr] = proc.communicate_utf8(null, null);
            proc.wait(null);
            const token = (stdout || '').trim();
            if (token && token.startsWith('eyJ')) {
                this.acceptAuthorization(`Bearer ${token}`);
                return true;
            }
        } catch (_) {}
        return false;
    }

    acceptAuthorization(header) {
        if (this.signedOut || this.clearingLogin) return;
        if (typeof header !== 'string' || header.length > 20000 ||
            !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(header)) throw new Error('auth-error');
        const payload = header.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const claims = JSON.parse(ByteArray.toString(GLib.base64_decode(payload + '='.repeat((4 - payload.length % 4) % 4))));
        let info;
        try { info = Model.claimsInfo(claims, this.login); }
        catch (error) {
            if (error.message === 'account-error' && !TEST) this.logout('account-error');
            throw error;
        }
        if (this.auth?.header === header) { this.finishLogin(); return; }
        this.auth = {...info, header}; // Only this helper's memory; never emit or persist headers/claims.
        try {
            const saved = this.readState();
            if (saved?.subject === info.subject) { this.evaluationState = saved; this.publishEvaluations(); }
        } catch (_) { /* receive() reports storage errors without replacing the file. */ }
        if (this.nextPoll === Infinity) this.nextPoll = now() + 1;
        this.reloadAt = Infinity;
        status('authenticated');
        this.finishLogin();
    }

    finishLogin() {
        // A validated login token is sufficient; do not wait for navigation.
        if (!this.loginWindow || !this.auth) return;
        this.loginWindow = false;
        this.window.hide();
    }

    readState() {
        let info;
        try {
            info = this.stateFile.query_info('standard::type,standard::size,unix::uid,unix::mode',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        } catch (error) {
            if (error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) return null;
            throw error;
        }
        if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() > 400000 ||
            info.get_attribute_uint32('unix::uid') !== UID || (info.get_attribute_uint32('unix::mode') & 0o077))
            throw new Error('storage-error');
        const stream = this.stateFile.read(null);
        try {
            const bytes = stream.read_bytes(400001, null).get_data();
            if (bytes.length > 400000) throw new Error('storage-error');
            return Model.storedState(ByteArray.toString(bytes));
        } finally { stream.close(null); }
    }

    writeState(state) {
        this.stateFile.replace_contents(ByteArray.fromString(JSON.stringify(state)), null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    }

    receive(text, identity) {
        let rows;
        try { rows = Model.parseRows(JSON.parse(text)); }
        catch (_) { this.fail('response-error'); return false; }
        let plan;
        let previousRows = new Map();
        try {
            const previous = this.readState();
            plan = Model.advanceSeen(previous, identity.subject, rows);
            const retained = new Map(plan.state.evaluations.map(row => [row.id, row]));
            previousRows = new Map(retained);
            for (const row of rows) if (!plan.state.dismissed.includes(row.id)) retained.set(row.id, {...retained.get(row.id), ...row});
            plan.state.evaluations = [...retained.values()].slice(-100);
            this.evaluationState = plan.state;
            if (JSON.stringify(previous) !== JSON.stringify(plan.state)) this.writeState(plan.state);
        } catch (_) { this.fail('storage-error'); return false; }
        // shortcut: a crash after saving can lose delivery; add acknowledgements if durable delivery is needed.
        for (const row of plan.added) emit(Model.notification(row));
        this.publishEvaluations();
        for (const row of rows) {
            const remaining = Date.parse(row.begin) - Date.now();
            const counterpart = row.users.length ? row.users.join(', ') : '';
            const seat = row.users.length && row.seats ? (row.seats[row.users[0]] || '확인 중…') : '미배정';

            // 1. [15분 전 알림]: 15분 이하이고 아직 발송 안 한 경우 딱 1번!
            const key15m = `15m:${row.id}`;
            if (remaining > 0 && remaining <= 900000 && !this.evaluationState.dismissed.includes(row.id) && !this.evaluationState.reminders.includes(key15m)) {
                this.evaluationState.reminders = [...this.evaluationState.reminders, key15m].slice(-2000);
                this.writeState(this.evaluationState);
                const userText = counterpart ? `${counterpart}님 (좌석: ${seat})` : '상대방 매칭 대기 중';
                emit({
                    type: 'notification',
                    id: key15m,
                    body: `[15분 전] 평가 매칭 · ${row.project}\n상대: ${userText}`
                });
            }

            // 2. [평가 시작 알림]: 시작 시각 도달 시 딱 1번!
            const keyStart = `start:${row.id}`;
            if (remaining <= 0 && remaining >= -300000 && !this.evaluationState.dismissed.includes(row.id) && !this.evaluationState.reminders.includes(keyStart)) {
                this.evaluationState.reminders = [...this.evaluationState.reminders, keyStart].slice(-2000);
                this.writeState(this.evaluationState);
                const userText = counterpart ? `${counterpart}님 (좌석: ${seat})` : '';
                emit({
                    type: 'notification',
                    id: keyStart,
                    body: `[평가 시작] ${row.project} 평가가 지금 시작됩니다!\n${userText}`.trim()
                });
            }
        }

        // 상대방 좌석 및 아바타 API 조회 (웹뷰 띄우지 않고 0.05초 만에 공식 API로 조회!)
        this.counterpartChecks ||= new Map();
        for (const row of rows.filter(row => !this.evaluationState.dismissed.includes(row.id))) for (const login of row.users) {
            const key = `${row.id}:${login}`;
            if (now() >= (this.counterpartChecks.get(key) || 0)) {
                this.counterpartChecks.set(key, now() + 60);
                this.lookupSeatViaAPI(row, login, identity);
            }
        }
        this.backoff = 20;
        this.nextPoll = Math.max(now() + 10, this.notBefore);
        if (this.notBefore > now() + 10)
            status('retry-wait', {retryAfter: Math.ceil(this.notBefore - now())});
        else
            status('watching', {login: identity.login, count: rows.length});
        return true;
    }

    publishEvaluations() {
        if (!this.evaluationState) return;
        emit({type: 'evaluations', rows: this.evaluationState.evaluations});
    }

    lookupSeatViaAPI(row, login, identity) {
        if (!login || !identity || stopped) return;
        const url = `https://intrapy.intra.42.fr/api/v1/users/${login}`;
        const message = Soup.Message.new('GET', url);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        message.request_headers.append('Authorization', identity.header);
        message.request_headers.append('Content-Type', 'application/json');
        message.request_headers.append('Origin', 'https://profile-v3.intra.42.fr');
        message.request_headers.append('Referer', 'https://profile-v3.intra.42.fr/');

        this.session.send_async(message, null, (session, result) => {
            if (stopped || this.auth !== identity) return;
            try {
                const stream = session.send_finish(result);
                if (message.status_code === 200) {
                    const bytes = stream.read_bytes(65536, null).get_data();
                    if (bytes && bytes.length) {
                        const u = JSON.parse(ByteArray.toString(bytes));
                        const seat = u.location || '미출석';
                        row.seats = {...row.seats, [login]: seat};
                        const stored = this.evaluationState?.evaluations.find(item => item.id === row.id);
                        if (stored) {
                            stored.seats = {...stored.seats, ...row.seats};
                            this.writeState(this.evaluationState);
                            this.publishEvaluations();
                        }
                        if (u.image && !stored?.avatars?.includes(login)) {
                            this.fetchCounterpartImage(u.image, login, row);
                        }
                    }
                }
            } catch (_) {}
        });
    }

    fetchCounterpartImage(imageName, login, row) {
        const url = `https://cdn.intra.42.fr/users/${imageName}`;
        const msg = Soup.Message.new('GET', url);
        msg.request_headers.append('User-Agent', 'Mozilla/5.0');
        msg.request_headers.append('Referer', 'https://profile-v3.intra.42.fr/');

        this.session.send_async(msg, null, (s, res) => {
            try {
                const stream = s.send_finish(res);
                if (msg.status_code === 200) {
                    const bytes = stream.read_bytes(2000000, null).get_data();
                    if (bytes && bytes.length > 500) {
                        Gio.File.new_for_path(`${this.stateDirectory}/counterpart-${login}`).replace_contents(
                            bytes, null, false, Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null
                        );
                        const stored = this.evaluationState?.evaluations.find(item => item.id === row.id);
                        if (stored) {
                            stored.avatars = [...new Set([...(stored.avatars || []), login])];
                            this.writeState(this.evaluationState);
                            this.publishEvaluations();
                        }
                    }
                }
            } catch (_) {}
        });
    }

    // chat-lookup:<login> → {type:'chat-user', login, seat, name, avatar} or {type:'chat-user', login, error}.
    // Caching, merging and budgets live in chat.js; this only respects the shared Retry-After window.
    chatLookup(login) {
        if (!/^[a-z0-9_-]{1,64}$/.test(login)) return;
        const reply = extra => emit({type: 'chat-user', login, ...extra});
        const identity = this.auth;
        if (!identity) { reply({error: 'login-needed'}); return; }
        if (now() < this.notBefore) { reply({error: 'rate-limited'}); return; }
        const message = Soup.Message.new('GET', `https://intrapy.intra.42.fr/api/v1/users/${login}`);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        message.request_headers.append('Authorization', identity.header);
        message.request_headers.append('Content-Type', 'application/json');
        message.request_headers.append('Origin', 'https://profile-v3.intra.42.fr');
        message.request_headers.append('Referer', 'https://profile-v3.intra.42.fr/');

        this.session.send_async(message, null, (session, result) => {
            if (stopped) return;
            let stream;
            try { stream = session.send_finish(result); } catch (_) { reply({error: 'rate-limited'}); return; }
            const code = message.status_code;
            if (code !== 200) {
                try { stream.close(null); } catch (_) {}
                if (code === 404) { reply({error: 'not-found'}); return; }
                if (code === 401) { reply({error: 'login-needed'}); return; }
                if (code === 429) {
                    const delay = Math.max(30, Model.retryAfter(message.response_headers.get_one('Retry-After')));
                    this.notBefore = Math.max(this.notBefore, now() + delay);
                }
                reply({error: 'rate-limited'});
                return;
            }
            readAll(stream, 1000000, bytes => {
                if (stopped) return;
                let user;
                try { user = JSON.parse(ByteArray.toString(bytes)); } catch (_) { reply({error: 'rate-limited'}); return; }
                const answer = {
                    seat: typeof user?.location === 'string' && user.location ? user.location.toLowerCase() : null,
                    name: typeof user?.displayname === 'string' ? user.displayname : login,
                };
                if (typeof user?.image !== 'string' || !user.image) { reply({...answer, avatar: false}); return; }
                this.fetchChatAvatar(user.image, login, saved => reply({...answer, avatar: saved}));
            });
        });
    }

    // Stored as chat-avatar-<login>: the counterpart- prefix is pruned by cleanupCounterpartImages.
    fetchChatAvatar(imageName, login, done) {
        const msg = Soup.Message.new('GET', `https://cdn.intra.42.fr/users/${imageName}`);
        msg.request_headers.append('User-Agent', 'Mozilla/5.0');
        msg.request_headers.append('Referer', 'https://profile-v3.intra.42.fr/');

        this.session.send_async(msg, null, (s, res) => {
            if (stopped) return;
            let stream;
            try { stream = s.send_finish(res); } catch (_) { done(false); return; }
            if (msg.status_code !== 200) {
                try { stream.close(null); } catch (_) {}
                done(false);
                return;
            }
            readAll(stream, 2000000, bytes => {
                if (stopped) return;
                let saved = false;
                try {
                    if (bytes && bytes.length > 500) {
                        Gio.File.new_for_path(`${this.stateDirectory}/chat-avatar-${login}`).replace_contents(
                            bytes, null, false, Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null
                        );
                        saved = true;
                    }
                } catch (_) {}
                done(saved);
            });
        });
    }

    fail(state, wait = 0) {
        const delay = Math.max(this.backoff, wait);
        if (wait > 0 || state === 'rate-limit') this.notBefore = Math.max(this.notBefore, now() + delay);
        this.nextPoll = Math.max(now() + delay, this.notBefore);
        if (Number.isFinite(this.reloadAt)) this.reloadAt = Math.max(this.reloadAt, this.notBefore);
        this.backoff = Math.min(300, this.backoff * 2);
        status(state, {retryAfter: Math.ceil(this.nextPoll - now())});
    }

    tick() {
        if (stopped || this.signedOut || this.clearingLogin) return;
        if (!TEST && this.auth && now() >= this.nextProfileReload && now() >= this.notBefore &&
            !this.window.get_visible() && !this.view.is_loading) {
            this.nextProfileReload = now() + 45;
            this.nextProfileRead = now() + 3;
            this.view.reload_bypass_cache();
        }
        if (!TEST && this.auth) { this.refreshLogtime(); this.pollAgenda(); this.pollProjects(); }
        if (!TEST && this.auth && now() >= this.nextProfileRead) this.readProfile();
        if (!this.auth && now() >= this.reloadAt) {
            this.reloadAt = Infinity;
            if (this.tryPythonRefresh()) {
                this.poll();
                return;
            }
            this.view.load_uri(HOME);
        }
        if (this.auth && !this.pending && now() >= this.nextPoll) this.poll();
        if (!this.auth && !this.view.is_loading && now() - this.lastPageLoad > 30 && this.reloadAt === Infinity) {
            if (!this.tryPythonRefresh()) {
                status('login-needed');
            }
        }
    }

    pollAgenda() {
        if (!this.auth || this.agendaPending || now() < (this.nextAgendaPoll || 0) || now() < this.notBefore) return;
        const identity = this.auth;
        this.agendaPending = true;
        this.nextAgendaPoll = now() + 30;
        const results = [];
        let completed = 0;
        const finish = (index, rows) => {
            results[index] = rows;
            if (++completed !== 2) return;
            this.agendaPending = false;
            if (stopped || this.auth !== identity || results.some(value => value === null)) return;
            try {
                // Replace only after both snapshots succeed; errors must not erase the list.
                const merged = new Map(results[0].map(row => [row.id, row]));
                for (const row of results[1]) merged.set(row.id, row);
                const rows = [...merged.values()].slice(0, 100);
                const state = Model.advanceSeen(this.readState(), identity.subject, []).state;
                const seen = new Set(state.agendaIds);
                state.agendaIds = [...new Set([...state.agendaIds, ...rows.map(row => row.id)])].slice(-2000);
                this.writeState(state);
                if (this.evaluationState?.subject === state.subject) this.evaluationState.agendaIds = state.agendaIds;
                emit({type: 'agenda', rows});
                for (const row of rows) if (!seen.has(row.id)) emit({type: 'notification', id: `agenda:${row.id}`,
                    category: 'agenda', body: `New agenda event · ${row.name}\n${new Date(row.begin).toLocaleString('en-GB')}${row.location ? ` · ${row.location}` : ''}`});
            } catch (_) { this.nextAgendaPoll = now() + 60; }
        };
        ['', '/unfeedbacked'].forEach((suffix, index) => {
            const message = Soup.Message.new('GET', `https://intrapy.intra.42.fr/api/v1/users/me/events${suffix}`);
            message.set_flags(Soup.MessageFlags.NO_REDIRECT);
            message.request_headers.append('Authorization', identity.header);
            message.request_headers.append('Accept', 'application/json');
            this.session.queue_message(message, (_session, response) => {
                let rows = null;
                if (!stopped && this.auth === identity) {
                    if (response.status_code === 429 || response.status_code === 503) {
                        const delay = Math.max(30, Model.retryAfter(response.response_headers.get_one('Retry-After')));
                        this.notBefore = Math.max(this.notBefore, now() + delay);
                        this.nextAgendaPoll = Math.max(this.nextAgendaPoll, this.notBefore);
                    }
                    try {
                        if (response.status_code === 200 && response.response_body.length <= 1000000)
                            rows = Model.parseAgenda(JSON.parse(response.response_body.data), index === 1);
                    } catch (_) { this.nextAgendaPoll = now() + 60; }
                }
                finish(index, rows);
            });
        });
    }

    pollProjects() {
        if (!this.auth || this.projectsPending || now() < (this.nextProjectsPoll || 0) || now() < this.notBefore) return;
        const identity = this.auth;
        this.projectsPending = true;
        this.nextProjectsPoll = now() + 20;

        const url = 'https://intrapy.intra.42.fr/api/v1/users/me/projects/ongoing?cursus_id=21';
        const message = Soup.Message.new('GET', url);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        message.request_headers.append('Authorization', identity.header);
        message.request_headers.append('Content-Type', 'application/json');
        message.request_headers.append('Origin', 'https://profile-v3.intra.42.fr');
        message.request_headers.append('Referer', 'https://profile-v3.intra.42.fr/');

        this.session.send_async(message, null, (session, result) => {
            this.projectsPending = false;
            if (stopped || this.auth !== identity) return;
            try {
                const stream = session.send_finish(result);
                if (message.status_code === 200) {
                    const bytes = stream.read_bytes(65536, null).get_data();
                    if (bytes && bytes.length) {
                        const json = JSON.parse(ByteArray.toString(bytes));
                        if (Array.isArray(json)) {
                            const projects = json.map(item => ({
                                name: item.project_name || item.name || '',
                                slug: item.project_slug || item.slug || ''
                            })).filter(p => p.name);
                            emit({
                                type: 'profile-projects',
                                login: identity.login,
                                projects: projects
                            });
                        }
                    }
                }
            } catch (_) {}
        });
    }

    poll() {
        const identity = this.auth;
        const message = Soup.Message.new('GET', ENDPOINT);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        message.request_headers.append('Authorization', identity.header);
        message.request_headers.append('Content-Type', 'application/json');
        const cancel = new Gio.Cancellable();
        this.pending = cancel;
        let stream = null;
        let done = false;
        let deadline = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            deadline = 0; cancel.cancel(); return GLib.SOURCE_REMOVE;
        });
        const finish = (text = null, state = null, wait = 0) => {
            if (done) return;
            done = true;
            if (deadline) GLib.source_remove(deadline);
            if (stream) { try { stream.close(null); } catch (_) {} }
            this.pending = null;
            if (stopped || this.auth !== identity) return;
            if (state === 'auth-error') {
                this.auth = null;
                // Immediate background token refresh
                if (this.tryPythonRefresh()) {
                    this.poll();
                    return;
                }
                this.reloadAt = now() + this.backoff;
            }
            if (state) this.fail(state, wait);
            else this.receive(text, identity);
        };
        this.session.send_async(message, cancel, (session, result) => {
            try {
                stream = session.send_finish(result);
                const code = message.status_code;
                if (code !== 200) {
                    finish(null, code === 401 ? 'auth-error' : code === 403 ? 'permission-error' :
                        code === 429 ? 'rate-limit' : 'api-error',
                    Model.retryAfter(message.response_headers.get_one('Retry-After')));
                    return;
                }
                const chunks = [];
                let size = 0;
                const read = () => stream.read_bytes_async(32768, GLib.PRIORITY_DEFAULT, cancel, (input, next) => {
                    try {
                        const bytes = input.read_bytes_finish(next).get_data() || new Uint8Array(0);
                        size += bytes.length;
                        if (size > 1000000) { finish(null, 'response-error'); return; }
                        if (bytes.length) { chunks.push(bytes); read(); return; }
                        const all = new Uint8Array(size);
                        let offset = 0;
                        for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
                        finish(ByteArray.toString(all));
                    } catch (_) { finish(null, 'network-error'); }
                });
                read();
            } catch (_) { finish(null, 'network-error'); }
        });
    }

    logout(state = 'login-needed') {
        if (this.clearingLogin) return;
        this.signedOut = true;
        this.clearingLogin = true;
        this.auth = null;
        this.evaluationState = null;
        this.cleanupCounterpartImages();
        this.pending?.cancel();
        this.session.abort();
        this.nextPoll = this.reloadAt = Infinity;
        this.avatarURL = null;
        this.avatarResources.clear();
        this.logtimeURL = null;
        this.nextLogtime = 0;
        this.view.stop_loading();
        this.window.hide();
        this.loginWindow = false;
        for (const marker of [this.signedOutFile, this.webLoginOnlyFile])
            marker.replace_contents(ByteArray.fromString('1'), null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        for (const name of ['profile-avatar', 'profile-diagnostics.json', 'profile-image-status.json']) {
            try { Gio.File.new_for_path(`${this.stateDirectory}/${name}`).delete(null); } catch (_) {}
        }
        emit({type: 'signed-out'});
        status(state);
        this.view.load_uri('about:blank');
        this.dataManager.clear(WebKit2.WebsiteDataTypes.ALL, 0, null, (manager, result) => {
            try { manager.clear_finish(result); }
            catch (_) { status('storage-error'); return; }
            this.clearingLogin = false;
        });
    }

    cleanupCounterpartImages() {
        const retained = new Set((this.evaluationState?.evaluations || []).flatMap(row => row.users));
        const directory = Gio.File.new_for_path(this.stateDirectory);
        let files;
        try {
            files = directory.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            let info;
            while ((info = files.next_file(null))) {
                const name = info.get_name();
                const match = name.match(/^counterpart-([a-zA-Z0-9_-]{1,64})$/);
                if (match && !retained.has(match[1])) directory.get_child(name).delete(null);
            }
        } catch (_) { /* Retry cleanup on subsequent acknowledgements or logout. */ }
        finally { files?.close(null); }
    }

    command(command) {
        if (command.startsWith('feedback:')) {
            const id = command.slice(9);
            if (!this.auth || !this.evaluationState) return;
            const row = this.evaluationState.evaluations.find(item => item.id === id);
            if (!row || Date.parse(row.begin) > Date.now()) return;
            this.evaluationState.dismissed = [...new Set([...this.evaluationState.dismissed, id])].slice(-2000);
            this.evaluationState.evaluations = this.evaluationState.evaluations.filter(item => item.id !== id);
            this.evaluationState.reminders = this.evaluationState.reminders.filter(key => !key.startsWith(`${id}:`));
            for (const key of this.counterpartChecks?.keys() || []) if (key.startsWith(`${id}:`)) this.counterpartChecks.delete(key);
            this.writeState(this.evaluationState);
            this.cleanupCounterpartImages();
            emit({type: 'evaluation-dismissed', id});
            this.publishEvaluations();
        }
        else if (command.startsWith('chat-lookup:')) this.chatLookup(command.slice(12));
        else if (command === 'quit') stop();
        else if (command === 'diagnose') {
            this.profileDiagnostics = {};
            this.diagnosticUntil = now() + 90;
            this.view.load_uri(HOME);
        }
        else if (command === 'logout') this.logout();
        else if (command === 'login') {
            if (this.clearingLogin) return;
            this.signedOut = false;
            try { this.signedOutFile.delete(null); } catch (_) {}
            this.loginWindow = true;
            this.window.show_all();
            this.window.present();
            if (!this.view.is_loading) this.view.load_uri(HOME);
        }
        else if (command === 'show') { this.window.show_all(); this.window.present(); }
        else if (command === 'hide') this.window.hide();
        else if (command === 'test' && (TEST || Gio.File.new_for_path(GLib.build_filenamev([GLib.path_get_dirname(System.programPath), 'devOptions.js'])).query_exists(null))) emit({type: 'notification', id: `test:${GLib.get_monotonic_time()}`,
            test: true, body: 'This is a test notification for banners, cards and screen flash. Your evaluations are unchanged.'});
    }

    readCommand() {
        this.input.read_line_async(GLib.PRIORITY_DEFAULT, this.cancel, (input, result) => {
            try {
                const [line] = input.read_line_finish_utf8(result);
                if (line === null) { stop(); return; }
                if (line.length <= 160) this.command(line.trim());
                if (!stopped) this.readCommand();
            } catch (_) { if (!stopped) stop(1); }
        });
    }

    close() {
        this.cancel.cancel();
        this.pending?.cancel();
        this.session.abort();
        if (this.timer) GLib.source_remove(this.timer);
        this.view.stop_loading();
        this.window.destroy();
        this.auth = null;
        if (TEST) {
            try { this.stateFile.delete(null); } catch (_) {}
            try { Gio.File.new_for_path(this.stateDirectory).delete(null); } catch (_) {}
        }
    }
}

function selfTest() {
    const assert = (condition, name) => { if (!condition) throw new Error(name); };
    assert(!profileURI('https://profile-v3.intra.42.fr.evil.example/') &&
        !profileURI('https://user@profile-v3.intra.42.fr/') && !allowedURI('http://auth.42.fr/') &&
        !allowedURI('https://auth.42.fr:444/'), 'origin boundary');
    worker = new Worker();
    const chatReplies = () => testMessages.filter(message => message.type === 'chat-user');
    worker.command('chat-lookup:Bad/Login');
    assert(!chatReplies().length, 'chat lookup ignores invalid logins');
    worker.command('chat-lookup:fixture-b');
    assert(chatReplies().at(-1)?.error === 'login-needed' && chatReplies().at(-1).login === 'fixture-b', 'chat lookup needs a token');
    const claims = {iss: 'https://auth.42.fr/auth/realms/students-42', sub: 'fixture-subject',
        preferred_username: GLib.get_user_name(), exp: Date.now() / 1000 + 600};
    const encoded = GLib.base64_encode(ByteArray.fromString(JSON.stringify(claims)))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    worker.acceptAuthorization(`Bearer e30.${encoded}.fixture-signature`);
    const identity = worker.auth;
    worker.acceptAuthorization(`Bearer e30.${encoded}.fixture-signature`);
    assert(worker.auth === identity, 'duplicate token does not invalidate an in-flight request');
    const row = {id: 123, kind: 'evaluator', begin_at: '2026-10-20T18:45:00+09:00', project_name: 'Fixture project'};
    assert(worker.receive('[]', identity), 'empty baseline');
    assert(worker.receive(JSON.stringify([row]), identity), 'new booking');
    assert(worker.receive(JSON.stringify([row]), identity), 'duplicate');
    assert(testMessages.filter(message => message.type === 'notification').length === 1, 'single notification');
    assert(worker.readState().ids[0] === '123', 'native state reload');
    worker.fail('rate-limit', 75);
    const notBefore = worker.notBefore;
    worker.command('chat-lookup:fixture-b');
    assert(chatReplies().at(-1)?.error === 'rate-limited', 'chat lookup respects Retry-After');
    assert(worker.receive(JSON.stringify([row]), identity) && worker.nextPoll >= notBefore,
        'a parallel successful request cannot bypass Retry-After');
    worker.notBefore = 0;
    assert((worker.stateFile.query_info('unix::mode', 0, null).get_attribute_uint32('unix::mode') & 0o777) === 0o600,
        'private state mode');
    assert(!worker.receive('{}', identity) && worker.readState().ids[0] === '123', 'bad response preserves state');
    const upcoming = {...row, id: 124, kind: 'evaluated', user: null,
        begin_at: new Date(Date.now() + 889000).toISOString()};
    worker.lookupSeat = (booking, login) => assert(login === 'fixture-user', 'actual user field');
    assert(worker.receive(JSON.stringify([upcoming]), identity), 'evaluatee accepted');
    const reminders = () => testMessages.filter(message => message.type === 'notification' && message.id.startsWith('reminder:'));
    assert(reminders().length === 1, '14m50s reminder');
    worker.receive(JSON.stringify([upcoming]), identity);
    assert(reminders().length === 1, 'reminder deduplicated');
    upcoming.user = 'fixture-user';
    worker.receive(JSON.stringify([upcoming]), identity);
    assert(reminders().length === 2 && reminders()[1].body.includes('fixture-user'), 'late identity revealed');
    worker.command('feedback:124');
    assert(worker.evaluationState.evaluations.some(item => item.id === '124'), 'cannot dismiss before start');
    upcoming.begin_at = new Date(Date.now() - 1000).toISOString();
    worker.receive(JSON.stringify([upcoming]), identity);
    worker.receive('[]', identity);
    assert(worker.evaluationState.evaluations.some(item => item.id === '124'), 'retain after server removes booking');
    const counterpart = Gio.File.new_for_path(`${worker.stateDirectory}/counterpart-fixture-user`);
    counterpart.replace_contents(ByteArray.fromString('fixture'), null, false, Gio.FileCreateFlags.PRIVATE, null);
    worker.command('feedback:124');
    assert(!counterpart.query_exists(null), 'acknowledgement removes counterpart image');
    assert(!worker.evaluationState.reminders.some(key => key.includes('fixture-user')), 'acknowledgement removes identity reminder metadata');
    worker.receive(JSON.stringify([upcoming]), identity);
    assert(!worker.readState().evaluations.some(item => item.id === '124'), 'feedback acknowledgement persists');
    worker.stateFile.replace_contents(ByteArray.fromString('broken fixture'), null, false,
        Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    assert(!worker.receive('[]', identity), 'corrupt state refused');
    assert(ByteArray.toString(worker.stateFile.load_contents(null)[1]) === 'broken fixture', 'corrupt state preserved');
    worker.command('test');
    assert(testMessages.at(-1).test === true, 'test command');
    worker.view.connect('load-changed', (_view, event) => {
        if (event !== WebKit2.LoadEvent.FINISHED) return;
        worker.view.run_javascript_in_world('2 + 2', 'pingoose-test', null, (view, result) => {
            try {
                assert(view.run_javascript_in_world_finish(result).get_js_value().to_int32() === 4, 'native WebKit');
                assert(!worker.window.get_visible(), 'hidden window');
                print('PASS: private native storage, restart/dedup, failed snapshots, JWT account selection, hidden ephemeral WebKit and cleanup');
                stop();
            } catch (_) { print('FAIL: native WebKit self-check'); stop(1); }
        });
    });
    worker.view.load_html('<!doctype html><title>Pingoose fixture</title>', 'about:blank');
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
        print('FAIL: native WebKit self-check timed out'); stop(1); return GLib.SOURCE_REMOVE;
    });
}

Gtk.init(null);
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, 15, () => { stop(); return GLib.SOURCE_REMOVE; });
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, 2, () => { stop(); return GLib.SOURCE_REMOVE; });
if (TEST) {
    try { selfTest(); }
    catch (error) { print(`FAIL: ${error.message}`); worker?.close(); System.exit(1); }
} else {
    // The session bus releases ownership on crashes; no stale PID file or shared profile writers.
    owner = Gio.bus_own_name(Gio.BusType.SESSION, 'org.gnome.Shell.Extensions.Pingoose.Worker',
        Gio.BusNameOwnerFlags.DO_NOT_QUEUE, null,
        () => { try { worker = new Worker(); } catch (_) { status('worker-error'); stop(1); } },
        () => { if (!stopped) { status('worker-busy'); stop(1); } });
}
Gtk.main();
System.exit(exitCode);
