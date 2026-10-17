/**
 * Pingoose GNOME Extension (RunCat Pattern - Single Process In-Line Timers).
 * No subprocess pipe bottlenecks. Guaranteed GLib.timeout_add_seconds execution.
 */

const {Clutter, Gio, GLib, GObject, Pango, St, Soup} = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const ByteArray = imports.byteArray;

const SCALE_TEAMS_URL = 'https://intrapy.intra.42.fr/api/v1/users/me/scale_teams';
const USER_ME_URL = 'https://intrapy.intra.42.fr/api/v1/users/me';
const ORIGIN = 'https://profile-v3.intra.42.fr';

function formatLocalTime(isoString) {
    if (!isoString || typeof isoString !== 'string') return '';
    try {
        const hasTz = isoString.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(isoString);
        const parsedIso = hasTz ? isoString : `${isoString}Z`;
        const d = new Date(parsedIso);
        if (isNaN(d.getTime())) return isoString.replace('T', ' ').slice(5, 16);
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        const hours = String(d.getHours()).padStart(2, '0');
        const mins = String(d.getMinutes()).padStart(2, '0');
        return `${month}/${day} ${hours}:${mins}`;
    } catch (_) {
        return isoString.replace('T', ' ').slice(5, 16);
    }
}

const now = () => GLib.get_monotonic_time() / 1000000;

const Indicator = GObject.registerClass(class PingooseIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Pingoose');
        this.accessible_name = 'Pingoose';

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        box.add_child(new St.Icon({icon_name: 'preferences-system-notifications-symbolic', style_class: 'system-status-icon'}));
        this.count = new St.Label({text: '42', y_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-count'});
        box.add_child(this.count);
        this.add_child(box);

        // ====================================================================
        // Section A: Login Only View (로그인 풀렸을 때 오직 로그인 버튼 하나만 보임)
        // ====================================================================
        this.loginSection = new PopupMenu.PopupMenuSection();
        this.loginButton = new PopupMenu.PopupMenuItem('인트라 로그인');
        this.loginButton.label.add_style_class_name('pingoose-heading');
        this.loginButton.connect('activate', () => {
            if (this.onLogin) this.onLogin();
        });
        this.loginSection.addMenuItem(this.loginButton);
        this.menu.addMenuItem(this.loginSection);

        // ====================================================================
        // Section B: Main Authenticated Content (로그인되었을 때만 표시)
        // ====================================================================
        this.contentSection = new PopupMenu.PopupMenuSection();

        // 1. Title
        const title = new PopupMenu.PopupMenuItem('Pingoose · 42 Intra', {reactive: false});
        title.label.add_style_class_name('pingoose-heading');
        this.contentSection.addMenuItem(title);

        // 2. Profile Box (Avatar + Name / ID)
        const profileItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const profileBox = new St.BoxLayout({style_class: 'pingoose-profile-box'});
        this.avatar = new St.Bin({width: 48, height: 48, y_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-avatar'});
        this.avatar.set_child(new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: 36}));
        profileBox.add_child(this.avatar);

        const nameBox = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER});
        this.profileName = new St.Label({text: GLib.get_user_name(), style_class: 'pingoose-profile-name'});
        this.profileLogin = new St.Label({text: `@${GLib.get_user_name()}`, style_class: 'pingoose-profile-login'});
        nameBox.add_child(this.profileName);
        nameBox.add_child(this.profileLogin);
        profileBox.add_child(nameBox);
        profileItem.add_child(profileBox);
        this.contentSection.addMenuItem(profileItem);
        this.contentSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 3. My Projects Section
        const projectsTitle = new PopupMenu.PopupMenuItem('My Projects', {reactive: false});
        projectsTitle.label.add_style_class_name('pingoose-heading');
        this.contentSection.addMenuItem(projectsTitle);
        this.projects = new PopupMenu.PopupMenuSection();
        this.projects.addMenuItem(new PopupMenu.PopupMenuItem('Loading projects…', {reactive: false}));
        this.contentSection.addMenuItem(this.projects);
        this.contentSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 4. Status Bar (10초마다 시간이 흐르는 라벨)
        this.status = new PopupMenu.PopupMenuItem('감지 시작 중…', {reactive: false});
        this.status.label.add_style_class_name('pingoose-status');
        this.status.label.clutter_text.line_wrap = true;
        this.contentSection.addMenuItem(this.status);

        // 5. Evaluation Cards Section
        this.cards = new PopupMenu.PopupMenuSection();
        const list = new St.ScrollView({style_class: 'pingoose-list', overlay_scrollbars: true});
        list.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        list.add_actor(this.cards.actor);
        const listItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        listItem.add_child(list);
        this.contentSection.addMenuItem(listItem);
        this.contentSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.menu.addMenuItem(this.contentSection);

        // Action Section (점멸 설정, 알림 지우기, 로그아웃)
        this.actionSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this.actionSection);

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open) this.loadAvatarImage();
        });

        // 기본적으로 로그인 필요 상태로 초기화
        this.setLoggedIn(false);
    }

    setLoggedIn(loggedIn) {
        this.loggedIn = loggedIn;
        this.loginSection.actor.visible = !loggedIn;
        this.contentSection.actor.visible = loggedIn;
        this.actionSection.actor.visible = loggedIn;
        this.count.text = loggedIn ? (this.notifCount ? String(this.notifCount) : '42') : 'Login';
    }

    loadAvatarImage() {
        const candidates = [
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'profile-avatar.jpg']),
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'profile-avatar']),
        ];
        for (const path of candidates) {
            const avatarFile = Gio.File.new_for_path(path);
            if (avatarFile.query_exists(null)) {
                this.avatar.set_child(null);
                this.avatar.set_style(`background-image: url("${avatarFile.get_uri()}"); background-size: cover; border-radius: 24px;`);
                break;
            }
        }
    }

    updateProjects(projects) {
        this.projects.removeAll();
        if (!Array.isArray(projects) || !projects.length) {
            this.projects.addMenuItem(new PopupMenu.PopupMenuItem('No active projects.', {reactive: false}));
            return;
        }
        for (const project of projects) {
            const name = project.name || project.project_name || '';
            const slug = project.slug || project.project_slug || '';
            if (!name) continue;
            const item = new PopupMenu.PopupMenuItem(name);
            item.label.add_style_class_name('pingoose-project-item');
            item.connect('activate', () => {
                const login = GLib.get_user_name();
                const url = `https://projects.intra.42.fr/${slug}/${login}`;
                try { Gio.AppInfo.launch_default_for_uri(url, global.create_app_launch_context(0, -1)); }
                catch (_) {}
            });
            this.projects.addMenuItem(item);
        }
    }
});

class Pingoose {
    enable() {
        this._flashActors = [];
        this._flashTimer = 0;
        this._lastFlash = -Infinity;
        this._settings = imports.misc.extensionUtils.getSettings();
        this._indicator = new Indicator();
        this._indicator.onLogin = () => this._startLogin();
        Main.panel.addToStatusArea(Me.uuid, this._indicator);

        this._notifications = [];
        this._auth = null;
        this._loggedOut = false;
        this._userId = '253333';
        this._knownEvaluations = new Map();

        // HTTP Session
        this._session = new Soup.Session({timeout: 10, ssl_strict: true, user_agent: 'Pingoose/4'});

        // RunCat Pattern: GLib.timeout_add_seconds on GNOME Shell Main Loop
        this._pulseCounter = 0;
        this._pollTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._onTimerTick();
            return GLib.SOURCE_CONTINUE;
        });

        // Action Section 내부 메뉴 구성 (로그인 성공 시에만 보임)
        const addAction = (label, callback) => {
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect('activate', callback);
            this._indicator.actionSection.addMenuItem(item);
            return item;
        };

        addAction('새로고침 (토큰 갱신)', () => {
            this._loggedOut = false;
            this._refreshToken(() => {
                this._pollScaleTeams();
                this._pollProjects();
                this._pollProfile();
            });
        });
        addAction('테스트 알림 보내기', () => this._sendTestNotification());

        const flashMenu = new PopupMenu.PopupSubMenuMenuItem('');
        const choices = [];
        for (let count = 0; count <= 5; count++) {
            choices.push(flashMenu.menu.addAction(count ? `${count}회` : '끄기',
                () => this._settings.set_int('flash-count', count)));
        }
        const syncFlashCount = () => {
            this._clearFlash();
            const count = this._settings.get_int('flash-count');
            flashMenu.label.text = `화면 점멸: ${count ? `${count}회` : '끄기'}`;
            choices.forEach((item, value) => item.setOrnament(
                value === count ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE));
        };
        this._settingsChanged = this._settings.connect('changed::flash-count', syncFlashCount);
        syncFlashCount();
        this._indicator.actionSection.addMenuItem(flashMenu);

        addAction('알림 지우기', () => {
            this._notifications = [];
            this._renderCards();
        });
        addAction('로그아웃', () => {
            this._logout();
        });

        this._renderCards();

        // Initial token acquisition & immediate fetch
        this._refreshToken(() => {
            this._pollScaleTeams();
            this._pollProjects();
            this._pollProfile();
        });
    }

    _startLogin() {
        this._loggedOut = false;

        // 1단계: 무인(Headless) 갱신 시도 (세션이 살아있으면 창 띄울 필요도 없음)
        this._refreshToken(() => {
            this._pollScaleTeams();
            this._pollProjects();
            this._pollProfile();
        });

        // 2단계: 세션이 없어 갱신되지 않으면 1회성 WebKit 로그인 창 호출!
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            if (this._auth) return GLib.SOURCE_REMOVE;

            const candidates = [
                GLib.build_filenamev([Me.path, 'login_window.py']),
                GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'project', 'login_window.py']),
            ];
            let pyScript = null;
            for (const path of candidates) {
                if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
                    pyScript = path;
                    break;
                }
            }
            if (!pyScript) return GLib.SOURCE_REMOVE;

            const pyBin = '/usr/bin/python3';
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            });

            try {
                const proc = launcher.spawnv([pyBin, pyScript]);
                proc.communicate_utf8_async(null, null, (child, res) => {
                    try {
                        const [ok, stdout] = child.communicate_utf8_finish(res);
                        const outText = (stdout || '').trim();
                        if (outText.includes('"status": "success"') || outText.startsWith('{')) {
                            const data = JSON.parse(outText);
                            if (data.token) {
                                this._auth = `Bearer ${data.token}`;
                                this._extractUserId(data.token);
                                if (this._indicator) this._indicator.setLoggedIn(true);
                                this._pollScaleTeams();
                                this._pollProjects();
                                this._pollProfile();
                            }
                        }
                    } catch (_) {}
                });
            } catch (_) {}

            return GLib.SOURCE_REMOVE;
        });
    }

    _onTimerTick() {
        if (this._loggedOut || !this._auth) return;
        this._pulseCounter++;

        // 1. 매 10초마다: 평가 감시 및 상단 바 시계(초) 흐름 갱신!
        this._pollScaleTeams();

        // 2. 매 20초마다 (2주기마다): 진행 중인 과제 갱신!
        if (this._pulseCounter % 2 === 0) {
            this._pollProjects();
        }

        // 3. 매 30초마다 (3주기마다): 프로필 정보 갱신!
        if (this._pulseCounter % 3 === 0) {
            this._pollProfile();
        }
    }

    _refreshToken(callback) {
        const extDir = Me.path;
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
        if (!pyScript) {
            if (this._indicator) this._indicator.status.label.text = '토큰 갱신기 없음';
            return;
        }

        const pyBin = GLib.find_program_in_path('python3') || '/usr/bin/python3';
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
        });

        try {
            const proc = launcher.spawnv([pyBin, pyScript]);
            proc.communicate_utf8_async(null, null, (child, res) => {
                try {
                    const [ok, stdout] = child.communicate_utf8_finish(res);
                    const token = (stdout || '').trim();
                    if (token && token.startsWith('eyJ')) {
                        this._auth = `Bearer ${token}`;
                        this._extractUserId(token);
                        if (this._indicator) this._indicator.setLoggedIn(true);
                        if (callback) callback();
                    } else {
                        this._auth = null;
                        if (this._indicator) this._indicator.setLoggedIn(false);
                    }
                } catch (_) {}
            });
        } catch (_) {}
    }

    _extractUserId(token) {
        try {
            const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const claims = JSON.parse(ByteArray.toString(GLib.base64_decode(payload + '='.repeat((4 - payload.length % 4) % 4))));
            if (claims.user_id) this._userId = String(claims.user_id);
        } catch (_) {}
    }

    _apiGet(url, callback) {
        if (this._loggedOut || !this._auth) {
            callback(0, null);
            return;
        }

        const msg = Soup.Message.new('GET', url);
        msg.set_flags(Soup.MessageFlags.NO_REDIRECT);
        msg.request_headers.append('Authorization', this._auth);
        msg.request_headers.append('Content-Type', 'application/json');
        msg.request_headers.append('Origin', ORIGIN);
        msg.request_headers.append('Referer', `${ORIGIN}/`);

        this._session.send_async(msg, null, (session, result) => {
            try {
                const stream = session.send_finish(result);
                if (msg.status_code === 401) {
                    this._auth = null;
                    this._refreshToken();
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
    // [10s] 평가 감시 & 상단 바 시계(초) 실시간 갱신!
    // ------------------------------------------------------------------------
    _pollScaleTeams() {
        this._apiGet(SCALE_TEAMS_URL, (code, data) => {
            const nowTime = GLib.DateTime.new_now_local().format('%H:%M:%S');
            const count = Array.isArray(data) ? data.length : 0;

            if (this._indicator) {
                // 상단 바 시계 라벨이 10초마다 반드시 째깍째깍 흐름!
                this._indicator.status.label.text = `인트라 v3 · 10초마다 확인 중 · 대기 ${count}건 · 최근 ${nowTime}`;
            }

            if (code === 200 && Array.isArray(data)) {
                for (const item of data) {
                    const id = String(item.id);
                    const proj = item.project_name || '평가';
                    const time = formatLocalTime(item.begin_at);
                    const currentUser = typeof item.user === 'string' && item.user.trim() ? item.user.trim() : null;

                    const prev = this._knownEvaluations.get(id);

                    if (!prev) {
                        // 1. 완전히 새로 감지된 평가 예약
                        this._knownEvaluations.set(id, { user: currentUser, begin_at: item.begin_at });
                        const userSuffix = currentUser ? ` · 상대: ${currentUser}` : '';
                        this._addNotification(`새 평가 예약: ${proj} (${time})${userSuffix}`);
                    } else {
                        // 2. 데이터 갱신 감지!
                        // 2-1) 상대방 이름이 새로 공개되었을 때 (15분 전 매칭 완료!)
                        if (!prev.user && currentUser) {
                            prev.user = currentUser;
                            this._addNotification(`[15분 전] 평가 매칭: ${proj} (${time}) · 상대: ${currentUser}님`);
                        }
                        // 2-2) 평가 시작 시간이 변경되었을 때
                        if (prev.begin_at !== item.begin_at) {
                            prev.begin_at = item.begin_at;
                            this._addNotification(`[시간 변경] ${proj} (${time})`);
                        }
                    }
                }
            }
        });
    }

    // ------------------------------------------------------------------------
    // [20s] 진행 중인 과제 (Ongoing Projects)
    // ------------------------------------------------------------------------
    _pollProjects() {
        const url = `https://intrapy.intra.42.fr/api/v1/users/${this._userId}/projects/ongoing?cursus_id=21`;
        this._apiGet(url, (code, data) => {
            if (code === 200 && Array.isArray(data) && this._indicator) {
                const projects = data.map(item => ({
                    name: item.project_name || item.name || '',
                    slug: item.project_slug || item.slug || ''
                })).filter(p => p.name);
                this._indicator.updateProjects(projects);
            }
        });
    }

    // ------------------------------------------------------------------------
    // [30s] 프로필 정보 및 아바타
    // ------------------------------------------------------------------------
    _pollProfile() {
        this._apiGet(USER_ME_URL, (code, u) => {
            if (code === 200 && u && this._indicator) {
                const fullName = `${u.first_name || ''} ${u.last_name || ''}`.trim();
                this._indicator.profileName.text = fullName || GLib.get_user_name();
                this._indicator.profileLogin.text = `@${GLib.get_user_name()}`;
                this._indicator.loadAvatarImage();
            }
        });
    }

    _logout() {
        this._loggedOut = true;
        this._auth = null;
        this._notifications = [];
        this._knownEvaluations.clear();

        // 1. 모든 경로의 세션 / 토큰 / 쿠키 파일 완전 삭제!
        const deleteFiles = [
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'session.json']),
            GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'session.json']),
            GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'project', 'session.json']),
            GLib.build_filenamev([GLib.get_home_dir(), 'hack42', 'cookies.json']),
            GLib.build_filenamev([GLib.get_user_data_dir(), 'pingoose', 'cookies.sqlite']),
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'profile-avatar.jpg']),
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'profile-avatar']),
        ];

        for (const filePath of deleteFiles) {
            const f = Gio.File.new_for_path(filePath);
            try { f.delete(null); } catch (_) {}
        }

        // 2. UI 완전 초기화 (로그인 버튼 하나만 보이는 상태로 전환!)
        if (this._indicator) {
            this._indicator.setLoggedIn(false);
            this._indicator.updateProjects([]);
        }
        this._renderCards();
    }

    _sendTestNotification() {
        this._addNotification('테스트 알림입니다. 실제 평가는 변경되지 않습니다.', true);
    }

    _addNotification(body, isTest = false) {
        const nowTime = GLib.DateTime.new_now_local().format('%H:%M');
        const id = `notif-${GLib.get_monotonic_time()}`;
        this._notifications.unshift({id, body, time: nowTime, test: isTest});
        this._notifications = this._notifications.slice(0, 5);
        this._renderCards();

        Main.notify(isTest ? 'Pingoose · 테스트 알림' : 'Pingoose · 새 평가 예약!',
            '상단 패널에서 평가 상세 정보를 확인하세요.');
        this._flashScreen();
    }

    _flashScreen() {
        const count = this._settings.get_int('flash-count');
        if (!count || this._flashTimer || !Main.layoutManager.monitors.length)
            return;
        this._clearFlash();
        for (const monitor of Main.layoutManager.monitors) {
            const actor = new St.Widget({
                style_class: 'pingoose-flash',
                x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height,
                reactive: false, can_focus: false, opacity: 0
            });
            Main.uiGroup.add_child(actor);
            this._flashActors.push(actor);
            actor.ease({
                opacity: 220, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    actor.ease({
                        opacity: 0, duration: 720, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onComplete: () => this._clearFlash()
                    });
                }
            });
        }
    }

    _clearFlash() {
        if (this._flashTimer) { GLib.source_remove(this._flashTimer); this._flashTimer = 0; }
        for (const actor of this._flashActors) {
            actor.remove_all_transitions();
            actor.destroy();
        }
        this._flashActors = [];
    }

    _renderCards() {
        const indicator = this._indicator;
        indicator.cards.removeAll();
        indicator.notifCount = this._notifications.length;
        if (indicator.loggedIn) {
            indicator.count.text = this._notifications.length ? String(this._notifications.length) : '42';
        } else {
            indicator.count.text = 'Login';
        }
        if (!this._notifications.length) {
            indicator.cards.addMenuItem(new PopupMenu.PopupMenuItem('대기 중인 평가가 없습니다.', {reactive: false}));
            return;
        }
        for (const notification of this._notifications) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            const card = new St.BoxLayout({vertical: true, style_class: 'pingoose-card'});
            card.add_child(new St.Label({text: notification.test ? '테스트 알림' : '새 평가 예약', style_class: 'pingoose-card-title'}));
            const body = new St.Label({text: notification.body, style_class: 'pingoose-card-body'});
            body.clutter_text.line_wrap = true;
            card.add_child(body);
            card.add_child(new St.Label({text: `${notification.time} 수신`, style_class: 'pingoose-card-time'}));
            item.add_child(card);
            indicator.cards.addMenuItem(item);
        }
    }

    disable() {
        if (this._pollTimerId) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = 0;
        }
        if (this._settingsChanged) this._settings.disconnect(this._settingsChanged);
        this._settingsChanged = 0;
        this._clearFlash();
        if (this._indicator) { this._indicator.destroy(); this._indicator = null; }
    }
}

function init() {
    return new Pingoose();
}
