#!/usr/bin/gjs
/**
 * Pingoose Clean Polling Worker (Pure libsoup 2.4 / GJS).
 * Completely decoupled from WebKit. Bulletproof timers.
 */

imports.gi.versions.Soup = '2.4';
const {Gio, GLib, Soup} = imports.gi;
const ByteArray = imports.byteArray;
const System = imports.system;

imports.searchPath.unshift(GLib.path_get_dirname(System.programPath));
const Model = imports.evaluations;

const SCALE_TEAMS_URL = 'https://intrapy.intra.42.fr/api/v1/users/me/scale_teams';
const USER_ME_URL = 'https://intrapy.intra.42.fr/api/v1/users/me';
const ORIGIN = 'https://profile-v3.intra.42.fr';

const now = () => GLib.get_monotonic_time() / 1000000;
let worker = null;
let stopped = false;

function emit(message) {
    if (stopped) return;
    print(JSON.stringify(message));
}

function status(state, extra = {}) {
    emit({type: 'status', state, ...extra});
}

function stop(code = 0) {
    if (stopped) return;
    stopped = true;
    worker?.close();
    System.exit(code);
}

class CleanWorker {
    constructor() {
        this.login = GLib.get_user_name();
        this.userId = '253333';
        this.auth = null;

        this.nextScaleTeamsPoll = 0; // 10초 주기
        this.nextProjectsPoll = 0;   // 20초 주기
        this.nextProfilePoll = 0;    // 30초 주기

        this.inFlightScaleTeams = false;
        this.inFlightProjects = false;
        this.inFlightProfile = false;

        this.stateDirectory = GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose']);
        GLib.mkdir_with_parents(this.stateDirectory, 0o700);
        this.stateFile = Gio.File.new_for_path(`${this.stateDirectory}/intrapy-evaluations.json`);

        this.session = new Soup.Session({timeout: 10, ssl_strict: true, user_agent: 'Pingoose/4'});
        this.cancel = new Gio.Cancellable();

        // Stdin IPC with extension.js
        this.input = new Gio.DataInputStream({base_stream: new Gio.UnixInputStream({fd: 0, close_fd: false})});
        this.readCommand();

        // 1-second main heartbeat ticker
        this.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this.tick();
            return GLib.SOURCE_CONTINUE;
        });

        // Initial launch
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
                GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'project', 'token_refresher.py']),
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
            const [ok, stdout] = proc.communicate_utf8(null, null);
            proc.wait(null);

            const token = (stdout || '').trim();
            if (token && token.startsWith('eyJ')) {
                this.setToken(token);
                return true;
            }
        } catch (_) {}
        return false;
    }

    setToken(tokenString) {
        const header = `Bearer ${tokenString}`;
        const payload = tokenString.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        let claims = {};
        try {
            claims = JSON.parse(ByteArray.toString(GLib.base64_decode(payload + '='.repeat((4 - payload.length % 4) % 4))));
        } catch (_) {}

        if (claims.user_id) this.userId = String(claims.user_id);
        const subject = claims.sub || '4fb02f8a-63cb-4550-aafa-cf705b3d5996';

        this.auth = {header, subject, login: this.login, userId: this.userId};
        this.nextScaleTeamsPoll = 0;
        this.nextProjectsPoll = 0;
        this.nextProfilePoll = 0;

        status('watching', {login: this.login, count: 0});
        this.tick();
    }

    tick() {
        if (stopped) return;

        if (!this.auth) {
            if (!this.tryTokenRefresh()) {
                status('login-needed');
            }
            return;
        }

        const current = now();

        // 1. 10초마다: 평가 감시 (Scale Teams)
        if (!this.inFlightScaleTeams && current >= this.nextScaleTeamsPoll) {
            this.pollScaleTeams();
        }

        // 2. 20초마다: 진행 중인 과제 (Ongoing Projects)
        if (!this.inFlightProjects && current >= this.nextProjectsPoll) {
            this.pollProjects();
        }

        // 3. 30초마다: 프로필 정보 및 아바타
        if (!this.inFlightProfile && current >= this.nextProfilePoll) {
            this.pollProfile();
        }
    }

    apiGet(url, callback) {
        if (!this.auth) {
            callback(0, null);
            return;
        }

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
                const bytes = stream.read_bytes(65536, null).get_data();
                if (bytes && bytes.length) {
                    const json = JSON.parse(ByteArray.toString(bytes));
                    callback(200, json);
                } else {
                    callback(200, null);
                }
            } catch (_) {
                callback(0, null);
            }
        });
    }

    // ------------------------------------------------------------------------
    // [10s] 평가 감시: 항상 상태를 갱신하여 상단 바 시간이 흐르도록 보장!
    // ------------------------------------------------------------------------
    pollScaleTeams() {
        this.inFlightScaleTeams = true;
        this.nextScaleTeamsPoll = now() + 10; // 다음 10초 스케줄

        this.apiGet(SCALE_TEAMS_URL, (code, data) => {
            this.inFlightScaleTeams = false;
            const items = Array.isArray(data) ? data : [];

            if (code === 200 && Array.isArray(data)) {
                try {
                    const previous = this.readState();
                    const plan = Model.advanceSeen(previous, this.auth.subject, Model.parseRows(items));
                    if (JSON.stringify(previous) !== JSON.stringify(plan.state)) {
                        this.writeState(plan.state);
                    }
                    for (const row of plan.added) {
                        emit(Model.notification(row));
                    }
                } catch (_) {}
            }

            // 요청이 완료되면 무조건 watching 상태를 보내어 상단 바의 시계(초)가 갱신되게 함!
            status('watching', {login: this.login, count: items.length});
        });
    }

    // ------------------------------------------------------------------------
    // [20s] 진행 중인 과제 (Ongoing Projects)
    // ------------------------------------------------------------------------
    pollProjects() {
        this.inFlightProjects = true;
        this.nextProjectsPoll = now() + 20;

        const userId = this.auth?.userId || this.userId || '253333';
        const url = `https://intrapy.intra.42.fr/api/v1/users/${userId}/projects/ongoing?cursus_id=21`;

        this.apiGet(url, (code, data) => {
            this.inFlightProjects = false;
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
    // [30s] 프로필 정보 및 아바타
    // ------------------------------------------------------------------------
    pollProfile() {
        this.inFlightProfile = true;
        this.nextProfilePoll = now() + 30;

        this.apiGet(USER_ME_URL, (code, u) => {
            this.inFlightProfile = false;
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
