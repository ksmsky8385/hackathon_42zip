const {Clutter, Gio, GLib, GObject, Pango, St} = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const ByteArray = imports.byteArray;

const STATUS = {
    loading: '인트라 v3 연결 · 토큰 확인 중…',
    watching: '인트라 v3 · 10초마다 평가 조회 중',
    'login-needed': '인트라 로그인 필요',
    'auth-error': '인증 갱신 대기 중…',
    'permission-error': 'API 권한 오류',
    'rate-limit': 'API 호출 한도 도달',
    'network-error': '네트워크 연결 대기 중',
    'api-error': 'API 요청 오류',
};

const Indicator = GObject.registerClass(class PingooseIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Pingoose');
        this.accessible_name = 'Pingoose';

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        box.add_child(new St.Icon({icon_name: 'preferences-system-notifications-symbolic', style_class: 'system-status-icon'}));
        this.count = new St.Label({text: '42', y_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-count'});
        box.add_child(this.count);
        this.add_child(box);

        // 1. Title
        const title = new PopupMenu.PopupMenuItem('Pingoose · 42 Intra', {reactive: false});
        title.label.add_style_class_name('pingoose-heading');
        this.menu.addMenuItem(title);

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
        this.menu.addMenuItem(profileItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 3. My Projects Section
        const projectsTitle = new PopupMenu.PopupMenuItem('My Projects', {reactive: false});
        projectsTitle.label.add_style_class_name('pingoose-heading');
        this.menu.addMenuItem(projectsTitle);
        this.projects = new PopupMenu.PopupMenuSection();
        this.projects.addMenuItem(new PopupMenu.PopupMenuItem('Loading projects…', {reactive: false}));
        this.menu.addMenuItem(this.projects);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 4. Status Bar (시간이 흐르는 라벨)
        this.status = new PopupMenu.PopupMenuItem('감지 시작 중…', {reactive: false});
        this.status.label.add_style_class_name('pingoose-status');
        this.status.label.clutter_text.line_wrap = true;
        this.menu.addMenuItem(this.status);

        // 5. Evaluation Cards Section
        this.cards = new PopupMenu.PopupMenuSection();
        const list = new St.ScrollView({style_class: 'pingoose-list', overlay_scrollbars: true});
        list.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        list.add_actor(this.cards.actor);
        const listItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        listItem.add_child(list);
        this.menu.addMenuItem(listItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open) this.loadAvatarImage();
        });
        this.loadAvatarImage();
    }

    loadAvatarImage() {
        const candidates = [
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'profile-avatar']),
            GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'profile-avatar.jpg']),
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
        this._notificationSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._indicator = new Indicator();
        Main.panel.addToStatusArea(Me.uuid, this._indicator);

        this._cancel = new Gio.Cancellable();
        this._commands = [];
        this._writing = false;
        this._notifications = [];
        this._workerStatus = null;
        this._respawnTimer = 0;

        this._indicator.menu.addAction('새로고침 (토큰 재발급)', () => this._send('refresh'));
        this._indicator.menu.addAction('테스트 알림 보내기', () => this._send('test'));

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
        this._indicator.menu.addMenuItem(flashMenu);
        this._indicator.menu.addAction('알림 지우기', () => {
            this._notifications = [];
            this._renderCards();
        });

        this._renderCards();
        this._startWorker();
    }

    _startWorker() {
        if (this._respawnTimer) {
            GLib.source_remove(this._respawnTimer);
            this._respawnTimer = 0;
        }

        const workerScript = GLib.file_test(`${Me.path}/worker.js`, GLib.FileTest.EXISTS) ?
            `${Me.path}/worker.js` : `${Me.path}/webview.js`;

        try {
            this._process = Gio.Subprocess.new(['/usr/bin/gjs', workerScript],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
            const proc = this._process;
            const input = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
            this._read(proc, input, this._cancel);

            proc.wait_async(null, (child, result) => {
                try { child.wait_finish(result); } catch (_) {}
                if (this._process === child && this._indicator) {
                    this._process = null;
                    this._indicator.status.label.text = '워커 재시작 대기 중…';
                    // 3초 후 자동 복구 (Auto-Respawn)
                    this._respawnTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                        this._respawnTimer = 0;
                        this._startWorker();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
        } catch (e) {
            this._indicator.status.label.text = '워커 실행 실패: ' + e.message;
        }
    }

    _read(proc, input, cancel) {
        input.read_line_async(GLib.PRIORITY_DEFAULT, cancel, (stream, result) => {
            try {
                const [line] = stream.read_line_finish_utf8(result);
                if (this._process !== proc || cancel.is_cancelled() || line === null)
                    return;
                if (line.length <= 8192) {
                    try { this._message(JSON.parse(line)); } catch (_) {}
                }
                this._read(proc, stream, cancel);
            } catch (_) {}
        });
    }

    _send(command) {
        if (!this._process) return;
        this._commands.push(command);
        this._writeNext();
    }

    _writeNext() {
        if (this._writing || !this._process || !this._commands.length)
            return;
        const proc = this._process;
        const cancel = this._cancel;
        const bytes = ByteArray.fromString(`${this._commands.shift()}\n`);
        this._writing = true;
        proc.get_stdin_pipe().write_all_async(bytes, GLib.PRIORITY_DEFAULT, cancel, (stream, result) => {
            try { stream.write_all_finish(result); } catch (_) {}
            if (this._process === proc) {
                this._writing = false;
                this._writeNext();
            }
        });
    }

    _message(message) {
        if (!message || typeof message !== 'object') return;

        // 1. My Projects 갱신
        if (message.type === 'profile-projects') {
            this._indicator.updateProjects(message.projects);
            return;
        }

        // 2. 아바타 사진 갱신
        if (message.type === 'profile-avatar') {
            this._indicator.loadAvatarImage();
            return;
        }

        // 3. 프로필 정보 갱신
        if (message.type === 'profile') {
            if (message.name) this._indicator.profileName.text = message.name;
            if (message.login) this._indicator.profileLogin.text = `@${message.login}`;
            this._indicator.loadAvatarImage();
            return;
        }

        // 4. 상태 메시지: 시간이 째깍째깍 흐르는 곳!
        if (message.type === 'status') {
            this._workerStatus = message.state;
            let labelText = STATUS[message.state] || message.state;

            if (message.state === 'watching') {
                const nowTime = GLib.DateTime.new_now_local().format('%H:%M:%S');
                const count = Number.isInteger(message.count) ? message.count : 0;
                labelText = `인트라 v3 · 10초마다 확인 중 · 대기 ${count}건 · 최근 ${nowTime}`;
            }
            this._indicator.status.label.text = labelText;
            return;
        }

        // 5. 평가 알림
        if (message.type === 'notification' && typeof message.body === 'string') {
            if (this._notifications.some(n => n.id === message.id)) return;
            const nowTime = GLib.DateTime.new_now_local().format('%H:%M');
            this._notifications.unshift({id: message.id, body: message.body, time: nowTime, test: message.test});
            this._notifications = this._notifications.slice(0, 5);
            this._renderCards();

            Main.notify(message.test ? 'Pingoose · 테스트 알림' : 'Pingoose · 새 평가 예약!',
                '상단 패널에서 평가 상세 정보를 확인하세요.');
            this._flashScreen();
        }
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
        indicator.count.text = this._notifications.length ? String(this._notifications.length) : '42';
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
        if (this._respawnTimer) { GLib.source_remove(this._respawnTimer); this._respawnTimer = 0; }
        if (this._settingsChanged) this._settings.disconnect(this._settingsChanged);
        this._settingsChanged = 0;
        this._clearFlash();
        this._cancel.cancel();
        if (this._process) { this._send('quit'); this._process = null; }
        if (this._indicator) { this._indicator.destroy(); this._indicator = null; }
    }
}

function init() {
    return new Pingoose();
}
