#!/usr/bin/gjs
/**
 * Pingoose Lightweight Background Worker (Clean Engine - No WebKitGTK).
 * Pure libsoup 2.4 / GJS HTTP client with automated token refresh.
 */

imports.gi.versions.Soup = '2.4';
const {Gio, GLib, Soup} = imports.gi;
const ByteArray = imports.byteArray;
const System = imports.system;

imports.searchPath.unshift(GLib.path_get_dirname(System.programPath));
const Model = imports.evaluations;

const SCALE_TEAMS_ENDPOINT = 'https://intrapy.intra.42.fr/api/v1/users/me/scale_teams';
const USER_ME_ENDPOINT = 'https://intrapy.intra.42.fr/api/v1/users/me';
const CURSUS_ENDPOINT = 'https://intrapy.intra.42.fr/api/v1/users/me/cursus';
const ORIGIN = 'https://profile-v3.intra.42.fr';

const now = () => GLib.get_monotonic_time() / 1000000;
let worker = null;
let stopped = false;
let lastStatus = '';

function emit(message) {
    if (stopped) return;
    print(JSON.stringify(message));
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
    worker?.close();
    System.exit(code);
}

function privateDirectory(path) {
    GLib.mkdir_with_parents(path, 0o700);
}

class CleanWorker {
    constructor() {
        this.login = GLib.get_user_name();
        this.userId = '253333';
        this.auth = null;
        this.backoff = 20;

        this.nextPoll = 0;          // 10s: Scale teams
        this.nextProjectsPoll = 0;  // 20s: Ongoing projects
        this.nextProfilePoll = 0;   // 30s: Profile info

        this.pendingScaleTeams = false;
        this.pendingProjects = false;
        this.pendingProfile = false;

        this.stateDirectory = GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose']);
        privateDirectory(this.stateDirectory);
        this.stateFile = Gio.File.new_for_path(`${this.stateDirectory}/intrapy-evaluations.json`);

        this.session = new Soup.Session({timeout: 10, ssl_strict: true, user_agent: 'Pingoose/3'});
        this.cancel = new Gio.Cancellable();

        // Stdin IPC with extension.js
        this.input = new Gio.DataInputStream({base_stream: new Gio.UnixInputStream({fd: 0, close_fd: false})});
        this.readCommand();

        // Background main ticker (1 second interval)
        this.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this.tick();
            return GLib.SOURCE_CONTINUE;
        });

        // Initial token refresh after mainLoop starts
        status('loading');
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.tryTokenRefresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    tryTokenRefresh() {
        try {
            const extDir = GLib.path_get_dirname(System.programPath);
            const candidates = [
                GLib.build_filenamev([extDir, 'token_refresher.py']),
                GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'token_refresher.py']),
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
        if (typeof header !== 'string' || !header.startsWith('Bearer eyJ')) return;
        const payload = header.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        let claims = {};
        try {
            claims = JSON.parse(ByteArray.toString(GLib.base64_decode(payload + '='.repeat((4 - payload.length % 4) % 4))));
        } catch (_) {}

        if (claims.user_id) this.userId = String(claims.user_id);
        const subject = claims.sub || '4fb02f8a-63cb-4550-aafa-cf705b3d5996';

        this.auth = {header, subject, login: this.login, userId: this.userId};
        this.nextPoll = now();
        this.nextProjectsPoll = now();
        this.nextProfilePoll = now();

        status('watching', {login: this.login, count: 0});
        this.pollScaleTeams();
        this.pollProjects();
        this.pollProfile();
    }

    tick() {
        if (stopped) return;

        // Auto recover if token is missing
        if (!this.auth) {
            if (!this.tryTokenRefresh()) {
                status('login-needed');
                return;
            }
        }

        // 10s: Scale Teams (Evaluations)
        if (!this.pendingScaleTeams && now() >= this.nextPoll) {
            this.pollScaleTeams();
        }

        // 20s: Ongoing Projects
        if (!this.pendingProjects && now() >= this.nextProjectsPoll) {
            this.pollProjects();
        }

        // 30s: User Profile & Avatar
        if (!this.pendingProfile && now() >= this.nextProfilePoll) {
            this.pollProfile();
        }
    }

    apiGet(url, callback) {
        if (!this.auth) return;
        const msg = Soup.Message.new('GET', url);
        msg.set_flags(Soup.MessageFlags.NO_REDIRECT);
        msg.request_headers.append('Authorization', this.auth.header);
        msg.request_headers.append('Content-Type', 'application/json');
        msg.request_headers.append('Origin', ORIGIN);
        msg.request_headers.append('Referer', `${ORIGIN}/`);

        this.session.send_async(msg, null, (session, result) => {
            if (stopped) return;
            try {
                const stream = session.send_finish(result);
                if (msg.status_code === 401) {
                    this.auth = null;
                    this.tryTokenRefresh();
                    callback(401, null);
                    return;
                }
                if (msg.status_code !== 200) {
                    callback(msg.status_code, null);
                    return;
                }
                const bytes = stream.read_bytes(100000, null).get_data();
                if (bytes && bytes.length) {
                    const json = JSON.parse(ByteArray.toString(bytes));
                    callback(200, json);
                } else {
                    callback(200, null);
                }
            } catch (e) {
                callback(0, null);
            }
        });
    }

    // ------------------------------------------------------------------------
    // 10s: Scale Teams (Evaluations)
    // ------------------------------------------------------------------------
    pollScaleTeams() {
        this.pendingScaleTeams = true;
        this.nextPoll = now() + 10;

        this.apiGet(SCALE_TEAMS_ENDPOINT, (code, data) => {
            this.pendingScaleTeams = false;
            if (code !== 200 || !Array.isArray(data)) return;

            let plan;
            try {
                const previous = this.readState();
                plan = Model.advanceSeen(previous, this.auth.subject, Model.parseRows(data));
                if (JSON.stringify(previous) !== JSON.stringify(plan.state)) this.writeState(plan.state);
            } catch (_) { return; }

            for (const row of plan.added) {
                emit(Model.notification(row));
            }
            status('watching', {login: this.login, count: data.length});
        });
    }

    // ------------------------------------------------------------------------
    // 20s: Ongoing Projects
    // ------------------------------------------------------------------------
    pollProjects() {
        this.pendingProjects = true;
        this.nextProjectsPoll = now() + 20;

        const userId = this.auth?.userId || this.userId || '253333';
        const url = `https://intrapy.intra.42.fr/api/v1/users/${userId}/projects/ongoing?cursus_id=21`;

        this.apiGet(url, (code, data) => {
            this.pendingProjects = false;
            if (code !== 200 || !Array.isArray(data)) return;

            const projects = data.map(item => ({
                name: item.project_name || item.name || '',
                slug: item.project_slug || item.slug || ''
            })).filter(p => p.name);

            emit({
                type: 'profile-projects',
                login: this.login,
                projects: projects
            });
        });
    }

    // ------------------------------------------------------------------------
    // 30s: User Profile & Avatar
    // ------------------------------------------------------------------------
    pollProfile() {
        this.pendingProfile = true;
        this.nextProfilePoll = now() + 30;

        this.apiGet(USER_ME_ENDPOINT, (code, u) => {
            this.pendingProfile = false;
            if (code !== 200 || !u) return;

            const fullName = `${u.first_name || ''} ${u.last_name || ''}`.trim();
            emit({
                type: 'profile',
                name: fullName || this.login,
                login: this.login,
                points: u.evaluation_points ?? null
            });
            emit({type: 'profile-avatar'});
        });
    }

    readState() {
        try {
            if (!this.stateFile.query_exists(null)) return null;
            const [ok, bytes] = this.stateFile.load_contents(null);
            return Model.storedState(ByteArray.toString(bytes));
        } catch (_) {
            return null;
        }
    }

    writeState(state) {
        try {
            this.stateFile.replace_contents(
                ByteArray.fromString(JSON.stringify(state)),
                null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        } catch (_) {}
    }

    command(command) {
        if (command === 'quit') stop();
        else if (command === 'test') {
            emit({
                type: 'notification',
                id: `test:${GLib.get_monotonic_time()}`,
                test: true,
                body: '테스트 알림입니다. 평가 일정이나 기준 목록은 변경되지 않습니다.'
            });
        } else if (command === 'refresh') {
            this.tryTokenRefresh();
        }
    }

    readCommand() {
        this.input.read_line_async(GLib.PRIORITY_DEFAULT, this.cancel, (input, result) => {
            try {
                const [line] = input.read_line_finish_utf8(result);
                if (line === null) { stop(); return; }
                if (line.length <= 32) this.command(line.trim());
                if (!stopped) this.readCommand();
            } catch (_) { if (!stopped) stop(1); }
        });
    }

    close() {
        this.cancel.cancel();
        this.session.abort();
        if (this.timer) GLib.source_remove(this.timer);
    }
}

// Start clean worker
worker = new CleanWorker();
const mainLoop = GLib.MainLoop.new(null, false);
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, 15, () => { stop(); return GLib.SOURCE_REMOVE; });
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, 2, () => { stop(); return GLib.SOURCE_REMOVE; });
mainLoop.run();
