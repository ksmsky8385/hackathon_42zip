const {Clutter, Gio, GLib, GObject, Pango, St} = imports.gi;
const Main = imports.ui.main;
const MessageTray = imports.ui.messageTray;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const {FlashManager} = Me.imports.flash;
const ByteArray = imports.byteArray;

// Notification cards kept in the menu; older ones are dropped. The list scrolls.
const MAX_CARDS = 100;

const STATUS = Object.fromEntries([
    'authenticated', 'loading', 'watching', 'login-needed', 'auth-error',
    'permission-error', 'account-error', 'rate-limit', 'retry-wait', 'network-error',
    'api-error', 'response-error', 'storage-error', 'worker-error', 'worker-busy',
].map(state => [state, state]));

function deadlineText(deadline, today = new Date()) {
    if (typeof deadline !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return '—';
    const [year, month, day] = deadline.split('-').map(Number);
    const target = Date.UTC(year, month - 1, day);
    if (new Date(target).toISOString().slice(0, 10) !== deadline) return '—';
    const parts = new Intl.DateTimeFormat('en', {timeZone: 'Asia/Seoul',
        year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(today);
    const get = type => Number(parts.find(part => part.type === type).value);
    const current = Date.UTC(get('year'), get('month') - 1, get('day'));
    const remaining = Math.round((target - current) / 86400000);
    const suffix = remaining < 0 ? `${-remaining} days overdue` : `${remaining} days remain`;
    return `${year}. ${month}. ${day}. (${suffix})`;
}

function releasePointerHighlight(item) {
    item.connect('leave-event', () => {
        item.active = false;
        if (global.stage.get_key_focus() === item) global.stage.set_key_focus(null);
        return Clutter.EVENT_PROPAGATE;
    });
    return item;
}

function wrapLabel(label) {
    label.clutter_text.line_wrap = true;
    label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return label;
}

// Delivery captions under my latest message; 'unconfirmed' is shown on every failed one.
const CHAT_DELIVERY = {sending: '보내는 중…', waiting: '상대 확인 중…', sent: '전송됨', legacy: '보냄'};

// How a conversation reads in the list, header and banner for each trust (CHAT_UI.md §5).
// Only a seat match may show the API name; everything else shows @login or the seat.
function chatDisplay(conv) {
    const login = conv.login ?? (conv.kind === 'login' ? conv.key : null);
    const place = conv.seat ?? (conv.kind === 'login' ? null : conv.key);
    const handle = login ? `@${login}` : place;
    const join = (...parts) => parts.filter(Boolean).join(' · ');
    switch (conv.trust) {
    case 'match':
        return {title: conv.name || handle, dot: 'on', mark: '✓', sub: join(handle, conv.seat),
            status: join('✓ 좌석 일치', handle, conv.seat), tone: 'ok'};
    case 'claimed': {
        const claim = conv.claimedLogin ? `⚠ 자칭 @${conv.claimedLogin}` : '⚠ 확인되지 않은 상대';
        return {title: join(claim, place), name: place, sub: '확인되지 않은 상대', status: join(claim, place), tone: 'warn'};
    }
    case 'absent':
        return {title: handle, dot: 'off', sub: join(handle, '자리에 없음'), status: join(handle, '자리에 없음')};
    case 'local':
        return {title: '로컬', dot: 'local', sub: '로컬 테스트', status: '로컬 테스트'};
    case 'seat':
        return {title: place, sub: '좌석 연결', status: join(place, '좌석 연결')};
    default: // checking, waiting
        return {title: handle, dot: 'wait', sub: '확인 중…', status: '확인 중…', tone: 'wait'};
    }
}

// Same St.Bin + background-image pattern as the evaluation cards; seats show their row ("c4").
function chatAvatar(conv, size) {
    const center = Clutter.ActorAlign.CENTER;
    const avatar = new St.Bin({width: size, height: size, y_align: center,
        style_class: `pingoose-chat-avatar pingoose-chat-avatar-${size}`});
    const file = conv.trust === 'match' && conv.avatar ? Gio.File.new_for_path(conv.avatar) : null;
    if (file?.query_exists(null)) {
        avatar.set_style(`background-image: url("${file.get_uri()}"); background-size: cover;`);
    } else if (conv.kind === 'seat' && conv.seat) {
        avatar.add_style_class_name('pingoose-chat-avatar-seat');
        avatar.set_child(new St.Label({text: conv.seat.match(/^c\d+/)[0], x_align: center, y_align: center}));
    } else {
        avatar.set_child(new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: Math.round(size * 0.7)}));
    }
    return avatar;
}

function chatDate(ts) {
    return GLib.DateTime.new_from_unix_local(Math.floor(ts / 1000));
}

function chatDay(date) {
    const day = `${date.get_month()}월 ${date.get_day_of_month()}일`;
    return date.get_year() === GLib.DateTime.new_now_local().get_year() ? day : `${date.get_year()}년 ${day}`;
}

function chatListTime(ts) {
    const date = chatDate(ts);
    const now = GLib.DateTime.new_now_local();
    const day = value => value.format('%Y-%m-%d');
    if (day(date) === day(now)) return date.format('%H:%M');
    if (day(date) === day(now.add_days(-1))) return '어제';
    return chatDay(date);
}

const Indicator = GObject.registerClass(class PingooseIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Pingoose');
        this.accessible_name = 'Pingoose Notifications';
        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this.icon = new St.Icon({icon_name: 'preferences-system-notifications-symbolic', style_class: 'system-status-icon'});
        box.add_child(this.icon);
        this.count = new St.Label({text: '42', y_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-count'});
        box.add_child(this.count);
        this.add_child(box);
        const profileItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        profileItem.remove_all_children();
        this.profileItem = profileItem;
        profileItem.add_style_class_name('pingoose-overview-item');
        profileItem.add_style_class_name('pingoose-profile-container');
        const profile = new St.BoxLayout({vertical: true, style_class: 'pingoose-profile'});
        const identity = new St.BoxLayout({style_class: 'pingoose-identity'});
        this.avatar = new St.Bin({width: 64, height: 64, y_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-avatar'});
        this.avatar.set_child(new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: 40}));
        identity.add_child(this.avatar);
        const names = new St.BoxLayout({vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this.profileHeader = new St.BoxLayout({x_expand: true, style_class: 'pingoose-profile-header'});
        this.profileName = new St.Label({text: 'Loading profile…', style_class: 'pingoose-profile-name'});
        this.profileLogin = new St.Label({text: '', style_class: 'pingoose-profile-login'});
        this.profileName.x_expand = true;
        this.profileName.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.profileHeader.add_child(this.profileName);
        names.add_child(this.profileHeader);

        identity.add_child(names);
        profile.add_child(identity);
        const stats = new St.BoxLayout({style_class: 'pingoose-profile-stats'});
        stats.add_child(this.profileLogin);
        this.profileLevel = new St.Label({text: 'Lv.—', style_class: 'pingoose-profile-level', y_align: Clutter.ActorAlign.CENTER});
        stats.add_child(this.profileLevel);
        const track = new St.Widget({style_class: 'pingoose-progress-track', height: 5, width: 90, y_align: Clutter.ActorAlign.CENTER});
        this.profileProgress = new St.Widget({style_class: 'pingoose-progress-fill', height: 5, width: 0});
        track.add_child(this.profileProgress);
        stats.add_child(track);
        this.profilePercent = new St.Label({text: '(—%)', y_align: Clutter.ActorAlign.CENTER});
        stats.add_child(this.profilePercent);
        this.profilePoints = new St.Label({text: 'Ev.P —', y_align: Clutter.ActorAlign.CENTER});
        stats.add_child(this.profilePoints);
        names.add_child(stats);
        const deadline = new St.BoxLayout({style_class: 'pingoose-deadline-row'});
        this.profilePace = new St.Label({text: 'Pace — ·', style_class: 'pingoose-profile-pace'});
        deadline.add_child(this.profilePace);
        this.deadlineCaption = new St.Label({text: 'Milestone Deadline :', style_class: 'pingoose-profile-caption'});
        deadline.add_child(this.deadlineCaption);
        this.profileDeadline = new St.Label({text: '—', style_class: 'pingoose-profile-deadline'});
        deadline.add_child(this.profileDeadline);
        profile.add_child(deadline);
        this.profileContent = profile;
        this.profileLoading = new St.Label({text: '◌ Loading profile…', style_class: 'pingoose-loading', x_expand: true});
        profileItem.add_child(this.profileLoading);
        profileItem.add_child(profile);
        profile.hide();
        this.profileReady = false;
        this.avatarReady = false;
        this.studyReady = false;
        let frame = 0;
        this.loadingTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            const glyph = ['◐', '◓', '◑', '◒'][frame++ % 4];
            this.checkProfileReady();
            if (!this.profileReady) {
                this.profileLoading.text = `${glyph} Loading profile…`;
                if (!this.loginOnly) this.count.text = glyph;
            }
            this.onCountChanged?.();
            return GLib.SOURCE_CONTINUE;
        });
        this.connect('destroy', () => {
            if (this.loadingTimer) GLib.source_remove(this.loadingTimer);
            this.loadingTimer = 0;
        });
        this.menu.addMenuItem(profileItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const overviewItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        overviewItem.remove_all_children();
        const overview = new St.BoxLayout({style_class: 'pingoose-overview', x_expand: true});
        const projectsColumn = new St.BoxLayout({vertical: true, style_class: 'pingoose-overview-column'});
        projectsColumn.add_child(new St.Label({text: 'My Projects', style_class: 'pingoose-heading'}));
        this.projects = new PopupMenu.PopupMenuSection();
        this.projects.addMenuItem(new PopupMenu.PopupMenuItem('Loading projects…', {reactive: false}));
        const projectScroll = new St.ScrollView({style_class: 'pingoose-project-scroll', overlay_scrollbars: false});
        projectScroll.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        projectScroll.add_actor(this.projects.actor);
        projectsColumn.add_child(projectScroll);
        overview.add_child(projectsColumn);
        const study = new St.BoxLayout({vertical: true, style_class: 'pingoose-overview-column pingoose-logtime-column'});
        this.logtimeTitle = new St.Label({text: '', style_class: 'pingoose-heading'});
        this.monthTime = new St.Label({text: '—', style_class: 'pingoose-study-value'});
        this.todayTime = new St.Label({text: 'Today: —', style_class: 'pingoose-study-value'});
        study.add_child(this.logtimeTitle);
        const studyRows = new PopupMenu.PopupMenuSection();
        for (const value of [this.monthTime, this.todayTime]) {
            const row = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            row.add_style_class_name('pingoose-project-item');
            row.add_child(value);
            studyRows.addMenuItem(row);
        }
        study.add_child(studyRows.actor);
        overview.add_child(study);
        overviewItem.add_style_class_name('pingoose-overview-item');
        overviewItem.add_child(overview);
        this.menu.addMenuItem(overviewItem);
        const visitItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        visitItem.remove_all_children();
        // Use the same outer menu-item inset as the overview above.
        visitItem.add_style_class_name('pingoose-overview-item');
        visitItem.add_style_class_name('pingoose-visit-row');
        this.visitIntra = new St.Button({can_focus: true,
            x_expand: true, x_align: Clutter.ActorAlign.FILL, style_class: 'pingoose-visit-intra'});
        this.visitIntra.set_child(new St.Label({text: 'Visit 42 Intra', x_expand: true,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
        visitItem.add_child(this.visitIntra);
        this.menu.addMenuItem(visitItem);
        this.refreshLogtimeTitle();
        this.overviewSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this.overviewSeparator);
        // Keep worker diagnostics internal; the notifications area only shows cards.
        this.status = {label: {text: ''}};
        this.evaluations = new PopupMenu.PopupMenuSection();
        const evaluationScroll = new St.ScrollView({style_class: 'pingoose-evaluation-scroll', overlay_scrollbars: false});
        evaluationScroll.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        evaluationScroll.add_actor(this.evaluations.actor);
        const evaluationItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        evaluationItem.remove_all_children();
        evaluationItem.add_style_class_name('pingoose-scroll-container');
        evaluationItem.add_child(evaluationScroll);
        this.evaluationItem = evaluationItem;
        this.menu.addMenuItem(evaluationItem);
        this.evaluationSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this.evaluationSeparator);
        this.agenda = new PopupMenu.PopupMenuSection();
        const agendaScroll = new St.ScrollView({style_class: 'pingoose-evaluation-scroll', overlay_scrollbars: false});
        agendaScroll.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        agendaScroll.add_actor(this.agenda.actor);
        this.agendaItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this.agendaItem.remove_all_children();
        this.agendaItem.add_style_class_name('pingoose-scroll-container');
        this.agendaItem.add_child(agendaScroll);
        this.menu.addMenuItem(this.agendaItem);
        this.agendaSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this.agendaSeparator);
        this.cards = new PopupMenu.PopupMenuSection();
        const list = new St.ScrollView({style_class: 'pingoose-list', overlay_scrollbars: false, x_expand: true});
        list.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        list.add_actor(this.cards.actor);
        const listItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        listItem.remove_all_children();
        listItem.add_style_class_name('pingoose-list-container');
        listItem.add_child(list);
        this.notificationItem = listItem;
        this.menu.addMenuItem(listItem);
        this.notificationSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this.notificationSeparator);
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open) this.refreshLogtimeTitle();
            if (open && this.lastProfile) this.updateProfile(this.lastProfile);
        });
        this.setLoginOnly(true);
    }

    checkProfileReady() {
        const data = this.lastProfile;
        if (!data || this.profileReady) return;
        const ready = data.name && Number.isFinite(data.level) && Number.isFinite(data.progress) &&
            Number.isFinite(data.points) && Number.isFinite(data.pace) && data.deadline &&
            Array.isArray(data.projects) && this.avatarReady && this.studyReady;
        // A missing/failed optional resource must not conceal the whole profile forever.
        const timedOut = this.profileLoadStarted && GLib.get_monotonic_time() - this.profileLoadStarted >= 30000000;
        if (!ready && !timedOut) return;
        this.profileReady = true;
        this.profileLoading.hide();
        this.profileContent.show();
        this.count.text = '42';
    }

    refreshLogtimeTitle() {
        const month = new Intl.DateTimeFormat('en-US', {month: 'short'}).format(new Date());
        this.logtimeTitle.text = `Logtime: ${month}`;
    }

    updateProfile(data) {
        if (!this.profileLoadStarted) this.profileLoadStarted = GLib.get_monotonic_time();
        const previous = this.lastProfile?.login === data.login ? this.lastProfile : {};
        const merged = {...previous};
        for (const [key, value] of Object.entries(data)) {
            if (value !== null && value !== undefined && value !== '') merged[key] = value;
        }
        data = merged;
        this.lastProfile = data;
        this.checkProfileReady();
        const renderKey = JSON.stringify([data, deadlineText(data.deadline)]);
        if (renderKey === this.profileRenderKey) return;
        this.profileRenderKey = renderKey;
        if (Array.isArray(data.projects)) this.updateProjects(data);
        const number = (value, max) => Number.isFinite(value) && value >= 0 && value <= max ? value : null;
        const level = number(data.level, 1000);
        const progress = number(data.progress, 100);
        this.profileName.text = typeof data.name === 'string' && data.name.trim() ? data.name.slice(0, 100) : data.login;
        this.profileLogin.text = `@${data.login}`;
        if (level !== null) this.profileLevel.text = `Lv.${level}`;
        if (progress !== null) {
            this.profilePercent.text = `(${progress}%)`;
            this.profileProgress.width = 90 * progress / 100;
        }
        const pts = number(data.points, 1000000);
        if (pts !== null) this.profilePoints.text = `Ev.P ${pts}`;
        const pc = number(data.pace, 1000);
        if (pc !== null) this.profilePace.text = `Pace ${pc} ·`;
        if (data.deadline) {
            this.deadlineCaption.text = ({milestone: 'Milestone Deadline :', ultimate: 'Ultimate Deadline :',
                blackhole: 'Blackholed at :', alumnization: 'Alumnization :'})[data.deadlineKind] || 'Milestone Deadline :';
            this.profileDeadline.text = deadlineText(data.deadline);
        }
        if (number(data.pace, 1000) === 24 && this.profileDeadline.text !== '—')
            this.profileDeadline.add_style_class_name('pingoose-deadline-danger');
        else
            this.profileDeadline.remove_style_class_name('pingoose-deadline-danger');
    }

    updateProjects(data) {
        if (!Array.isArray(data.projects) || !/^[a-zA-Z0-9_-]{1,64}$/.test(data.login)) return;
        const projects = data.projects.slice(0, 20).filter(project => project &&
            typeof project.name === 'string' && project.name.trim() &&
            typeof project.slug === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(project.slug));
        if (this.lastProfile) {
            this.lastProfile.projects = projects;
        }
        const key = JSON.stringify([data.login, projects]);
        if (key === this.projectsKey) return;
        this.projectsKey = key;
        this.projects.removeAll();
        if (!projects.length) {
            this.projects.addMenuItem(new PopupMenu.PopupMenuItem('No active projects.', {reactive: false}));
            return;
        }
        for (const project of projects) {
            const item = releasePointerHighlight(new PopupMenu.PopupMenuItem(project.name.slice(0, 80)));
            item.add_style_class_name('pingoose-project-item');
            item.label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            item.connect('activate', () => {
                const url = `https://projects.intra.42.fr/${project.slug}/${data.login}`;
                try { Gio.AppInfo.launch_default_for_uri(url, global.create_app_launch_context(0, -1)); }
                catch (_) { Main.notify('Pingoose', 'Unable to open the project. Check your default browser settings.'); }
            });
            this.projects.addMenuItem(item);
        }
    }

    setLoginOnly(loginOnly) {
        this.loginOnly = loginOnly;
        this.icon.visible = true;
        this.accessible_name = 'Pingoose 42 Info';
        if (loginOnly) this.count.text = 'Login Required';
        this.onLoginStateChanged?.();
    }

});

class Pingoose {
    enable() {
        this._settings = imports.misc.extensionUtils.getSettings();
        this._notificationSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._flashManager = new FlashManager(this._settings);
        this._indicator = new Indicator();
        this._indicator.onLogin = () => this._send('login');
        this._indicator.onCountChanged = () => this._updatePanelLabel();
        Main.panel.addToStatusArea(Me.uuid, this._indicator);
        this._profileClock = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this._indicator?.refreshLogtimeTitle();
            if (this._indicator?.lastProfile) this._indicator.updateProfile(this._indicator.lastProfile);
            return GLib.SOURCE_CONTINUE;
        });
        this._cancel = new Gio.Cancellable();
        this._commands = [];
        this._writing = false;
        this._notifications = [];
        this._unreadIds = new Set();
        this._agenda = [];
        this._evaluations = [];
        this._feedback = {};
        this._renderEvaluations();
        this._evaluationClock = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => { this._renderEvaluations(); return GLib.SOURCE_CONTINUE; });
        this._workerStatus = null;
        this._indicator.visitIntra.connect('clicked', () => this._send('show'));

        const flashMenu = new PopupMenu.PopupSubMenuMenuItem('');
        const choices = [];
        for (let count = 0; count <= 5; count++) {
            const choice = new PopupMenu.PopupMenuItem(count ? `${count}` : 'Off');
            choice.activate = () => this._settings.set_int('flash-count', count);
            flashMenu.menu.addMenuItem(choice);
            choices.push(choice);
        }
        const syncFlashCount = () => {
            this._clearFlash();
            const count = this._settings.get_int('flash-count');
            flashMenu.label.text = `Screen Flash: ${count ? `${count}` : 'Off'}`;
            choices.forEach((item, value) => item.setOrnament(
                value === count ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE));
        };
        this._settingsChanged = this._settings.connect('changed::flash-count', syncFlashCount);
        syncFlashCount();
        this._flashMenu = flashMenu;
        this._renderCards();
        this._buildSettings();
        this._buildChat();
        try {
            this._process = Gio.Subprocess.new(['/usr/bin/gjs', `${Me.path}/webview.js`],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
            const proc = this._process;
            const input = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
            this._read(proc, input, this._cancel);
            proc.wait_async(null, (child, result) => {
                try { child.wait_finish(result); } catch (_) { /* Already stopping. */ }
                if (this._process === child && this._indicator) {
                    this._process = null;
                    if (!['worker-busy', 'worker-error'].includes(this._workerStatus))
                        this._indicator.status.label.text = 'Intra monitoring stopped. Restart the extension.';
                }
            });
        } catch (_) {
            this._indicator.status.label.text = 'Unable to start Intra monitoring. Check your GJS installation.';
        }
    }

    _buildSettings() {
        const indicator = this._indicator;
        const toolbar = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        toolbar.remove_all_children();
        toolbar.add_style_class_name('pingoose-toolbar');
        indicator.menu.addMenuItem(toolbar, 0);
        const mainItems = indicator.menu._getMenuItems();
        const settings = new PopupMenu.PopupMenuSection();
        indicator.menu.addMenuItem(settings);
        const gear = new St.Button({style_class: 'pingoose-settings-button', can_focus: true,
            x_expand: false, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START, accessible_name: 'Settings'});
        gear.set_child(new St.Icon({icon_name: 'emblem-system-symbolic', icon_size: 18}));
        const toolbarSpace = new St.Widget({x_expand: true});
        toolbar.add_child(toolbarSpace);
        toolbar.add_child(gear);
        this._toolbar = toolbar;
        this._gear = gear;
        const welcome = new PopupMenu.PopupMenuSection();
        indicator.menu.addMenuItem(welcome);
        // A plain full-width container avoids menu-item ornament/indent columns.
        const welcomeContent = new St.BoxLayout({vertical: true, x_expand: true,
            style_class: 'pingoose-welcome-content'});
        welcomeContent.add_child(new St.Label({text: 'Pingoose 42 Info', x_expand: true,
            x_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-welcome-title'}));
        const loginButton = new St.Button({can_focus: true, x_expand: true,
            x_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-login-button'});
        loginButton.set_child(new St.Label({text: 'Log in to 42 Intra',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
        loginButton.connect('clicked', () => { indicator.menu.close(); this._send('login'); });
        welcomeContent.add_child(loginButton);
        welcome.actor.add_child(welcomeContent);
        // Pages: 'home' (main items), 'settings' or 'chat'. Only one is shown at a time.
        const showPage = page => {
            if (indicator.loginOnly) page = 'home';
            for (const item of mainItems) item.actor.visible = page === 'home' && !indicator.loginOnly;
            welcome.actor.visible = indicator.loginOnly;
            this._settingsVisible = page === 'settings';
            this._chatPageVisible = page === 'chat';
            this._syncOptionalSections();
            settings.actor.visible = this._settingsVisible;
            gear.visible = page === 'home' && !indicator.loginOnly;
        };
        const showSettings = visible => showPage(visible ? 'settings' : 'home');
        this._showPage = showPage;
        const keepOpenAction = (label, action) => {
            const item = new PopupMenu.PopupMenuItem(label);
            // Normal PopupMenuItem activation closes the parent menu. These
            // controls switch pages in place, including keyboard activation.
            item.activate = () => action();
            settings.addMenuItem(item);
            return item;
        };
        keepOpenAction('‹ Back', () => showSettings(false));
        settings.addMenuItem(new PopupMenu.PopupMenuItem('Settings', {reactive: false}));
        const dark = keepOpenAction('Dark Mode', () => { this._settings.set_string('theme', 'dark'); });
        const light = keepOpenAction('Light Mode', () => { this._settings.set_string('theme', 'light'); });
        settings.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        settings.addMenuItem(this._flashMenu);
        const blocked = new PopupMenu.PopupSubMenuMenuItem('채팅 차단 목록');
        const fillBlocked = () => {
            blocked.menu.removeAll();
            const rows = this._chat?.blocked ?? [];
            if (!rows.length) blocked.menu.addMenuItem(new PopupMenu.PopupMenuItem('차단한 상대가 없어요', {reactive: false}));
            for (const row of rows) {
                const item = new PopupMenu.PopupMenuItem(`${row.label} · 차단 해제`);
                item.activate = () => { this._chat.unblock(row.id); fillBlocked(); };
                blocked.menu.addMenuItem(item);
            }
        };
        blocked.menu.connect('open-state-changed', (_menu, open) => { if (open) fillBlocked(); });
        settings.addMenuItem(blocked);
        const devFile = Gio.File.new_for_path(`${Me.path}/devOptions.js`);
        if (devFile.query_exists(null)) Me.imports.devOptions.addOptions(settings, () => this._send('test'));
        settings.addAction('Logout Intra', () => { this._send('logout'); showSettings(false); });
        const sync = () => {
            const theme = this._settings.get_string('theme');
            indicator.menu.actor.remove_style_class_name('pingoose-dark');
            indicator.menu.actor.remove_style_class_name('pingoose-light');
            indicator.menu.actor.add_style_class_name(`pingoose-${theme}`);
            dark.setOrnament(theme === 'dark' ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            light.setOrnament(theme === 'light' ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        };
        this._themeChanged = this._settings.connect('changed::theme', sync);
        sync();
        indicator.menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                // Reopening keeps the chat page (list or conversation) but leaves settings.
                this._flashMenu.menu.close(); showPage(this._chatPageVisible ? 'chat' : 'home');
                this._unreadIds.clear();
                for (const notification of this._notifications) notification.unread = false;
                this._updatePanelLabel();
            }
        });
        // Status updates arrive every poll; they must not pull the user out of a chat.
        indicator.onLoginStateChanged = () => showPage(this._chatPageVisible ? 'chat' : 'home');
        gear.connect('clicked', () => showSettings(true));
        showSettings(false);
    }

    _buildChat() {
        const indicator = this._indicator;
        const center = Clutter.ActorAlign.CENTER;
        // chatFake.js exists only in hand-copied development installs (install.sh omits it).
        const fake = Gio.File.new_for_path(`${Me.path}/chatFake.js`).query_exists(null);
        const {ChatService} = fake ? Me.imports.chatFake : Me.imports.chat;
        const chat = this._chat = new ChatService({
            port: 9000,
            stateDir: GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', 'chat']),
            identity: {login: GLib.get_user_name(), name: indicator.lastProfile?.name ?? null},
            requestLookup: login => this._send(`chat-lookup:${login}`),
        });
        const ui = this._chatUi = {view: null, rows: new Map(), outs: new Map(), requestsOpen: false, stick: true};

        const open = new St.Button({can_focus: true, y_align: Clutter.ActorAlign.START,
            accessible_name: '채팅', style_class: 'pingoose-chat-open'});
        const openBox = new St.BoxLayout({style_class: 'pingoose-chat-open-box'});
        openBox.add_child(new St.Label({text: '💬', y_align: center}));
        ui.badge = new St.Label({visible: false, y_align: center, style_class: 'pingoose-chat-badge'});
        openBox.add_child(ui.badge);
        open.set_child(openBox);
        open.connect('clicked', () => this._showChat(null));
        this._toolbar.insert_child_below(open, this._gear);

        ui.page = new PopupMenu.PopupMenuSection();
        indicator.menu.addMenuItem(ui.page);
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        item.remove_all_children();
        item.add_style_class_name('pingoose-chat-container');
        // Fixed height: switching between list and conversation never resizes the menu.
        const root = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'pingoose-chat'});
        root.add_child(this._buildChatList());
        root.add_child(this._buildChatConversation());
        item.add_child(root);
        ui.page.addMenuItem(item);
        if (fake) Me.imports.chatFake.addOptions(ui.page, chat);

        chat.connect('server-state', () => this._renderChatStatus());
        chat.connect('conversation-changed', (_chat, key) => {
            // Marking read emits conversation-changed again, which redraws the row.
            if (this._chatReading(key) && chat.conversation(key)?.unread) {
                chat.markRead(key);
                return;
            }
            this._renderChatRow(key);
            this._renderChatMeta();
            if (key === ui.view) this._renderChatHeader();
        });
        chat.connect('conversation-moved', (_chat, oldKey, newKey) => {
            this._renderChatList();
            if (ui.view === oldKey) this._showChatView(newKey);
        });
        chat.connect('conversation-removed', (_chat, key) => {
            this._renderChatRow(key);
            this._renderChatMeta();
            if (ui.view === key) this._showChatView(null);
        });
        chat.connect('entry-added', (_chat, key, entry) => {
            if (key !== ui.view) return;
            if (entry.dir === 'out') ui.stick = true;
            this._appendChatEntry(entry);
        });
        chat.connect('entry-changed', (_chat, key, entryId) => {
            const out = key === ui.view ? ui.outs.get(entryId) : null;
            if (out) this._renderChatDelivery(out);
        });
        chat.connect('notify', (_chat, key, entry) => this._chatNotify(key, entry));
        chat.connect('open-failed', (_chat, input, reason) => this._chatOpenFailed(input, reason));
        indicator.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen && this._chatReading(ui.view)) chat.markRead(ui.view);
        });
        chat.start();
        this._renderChatStatus();
        this._renderChatList();
        this._syncOptionalSections();
    }

    _buildChatList() {
        const ui = this._chatUi;
        const center = Clutter.ActorAlign.CENTER;
        const view = ui.list = new St.BoxLayout({vertical: true, y_expand: true, style_class: 'pingoose-chat-view'});
        const header = new St.BoxLayout({style_class: 'pingoose-chat-header'});
        const back = new St.Button({label: '‹', can_focus: true, y_align: center,
            accessible_name: '홈으로', style_class: 'pingoose-chat-icon-button'});
        back.connect('clicked', () => this._showPage('home'));
        header.add_child(back);
        header.add_child(new St.Label({text: '채팅', x_expand: true, y_align: center, style_class: 'pingoose-heading'}));
        ui.status = new St.Button({can_focus: true, y_align: center, style_class: 'pingoose-chat-status'});
        ui.status.connect('clicked', () => { if (this._chat.state === 'port-busy') this._chat.retryListen(); });
        header.add_child(ui.status);
        view.add_child(header);

        const openRow = new St.BoxLayout({style_class: 'pingoose-chat-input-row'});
        ui.openEntry = new St.Entry({hint_text: '로그인 또는 좌석 (gangjeon, c2r3s4)', can_focus: true,
            x_expand: true, style_class: 'pingoose-chat-entry'});
        ui.openEntry.clutter_text.max_length = 64;
        const openButton = new St.Button({label: '열기', can_focus: true, style_class: 'pingoose-chat-send'});
        openRow.add_child(ui.openEntry);
        openRow.add_child(openButton);
        view.add_child(openRow);
        ui.openError = new St.Label({visible: false, style_class: 'pingoose-chat-open-error'});
        view.add_child(ui.openError);
        const submit = () => {
            const input = ui.openEntry.text.trim();
            if (!input) return;
            const result = this._chat.open(input);
            if (!result?.key) {
                this._chatOpenFailed(input, result?.error ?? 'invalid');
                return;
            }
            ui.openEntry.text = '';
            this._showChatView(result.key);
        };
        ui.openEntry.clutter_text.connect('activate', submit);
        openButton.connect('clicked', submit);
        ui.openEntry.clutter_text.connect('text-changed', () => {
            ui.openEntry.remove_style_class_name('pingoose-chat-entry-error');
            ui.openError.hide();
            // Logins are lowercase; fix them while typing.
            const text = ui.openEntry.text;
            if (text !== text.toLowerCase()) ui.openEntry.text = text.toLowerCase();
        });

        const scroll = new St.ScrollView({x_expand: true, y_expand: true, overlay_scrollbars: false,
            style_class: 'pingoose-chat-list-scroll'});
        scroll.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        const content = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'pingoose-chat-list-content'});
        ui.empty = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'pingoose-chat-empty'});
        ui.empty.add_child(wrapLabel(new St.Label({text: '로그인이나 좌석(예: c2r3s4)을 입력하면 대화가 시작돼요.\n상대도 Pingoose를 켜두면 바로 받아요.'})));
        ui.empty.add_child(wrapLabel(new St.Label({text: '최근 200개 보관 · 같은 네트워크에서 내용이 보일 수 있어요',
            style_class: 'pingoose-chat-empty-note'})));
        content.add_child(ui.empty);
        ui.rowsBox = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'pingoose-chat-rows'});
        content.add_child(ui.rowsBox);
        ui.requestToggle = new St.Button({can_focus: true, x_expand: true, style_class: 'pingoose-chat-request-toggle'});
        const toggleBox = new St.BoxLayout({x_expand: true, style_class: 'pingoose-chat-request-box'});
        ui.requestLabel = new St.Label({y_align: center, style_class: 'pingoose-chat-request-label'});
        toggleBox.add_child(ui.requestLabel);
        toggleBox.add_child(new St.Label({text: '확인되지 않은 상대', y_align: center, style_class: 'pingoose-chat-row-sub'}));
        ui.requestToggle.set_child(toggleBox);
        ui.requestToggle.connect('clicked', () => {
            ui.requestsOpen = !ui.requestsOpen;
            this._renderChatMeta();
        });
        content.add_child(ui.requestToggle);
        ui.requestBox = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'pingoose-chat-rows'});
        content.add_child(ui.requestBox);
        scroll.add_actor(content);
        view.add_child(scroll);
        return view;
    }

    _buildChatConversation() {
        const ui = this._chatUi;
        const center = Clutter.ActorAlign.CENTER;
        const view = ui.conv = new St.BoxLayout({vertical: true, y_expand: true, visible: false, style_class: 'pingoose-chat-view'});
        const header = new St.BoxLayout({style_class: 'pingoose-chat-header'});
        const back = new St.Button({label: '‹', can_focus: true, y_align: center,
            accessible_name: '목록으로', style_class: 'pingoose-chat-icon-button'});
        back.connect('clicked', () => this._showChatView(null));
        header.add_child(back);
        ui.convAvatar = new St.Bin({y_align: center});
        header.add_child(ui.convAvatar);
        const names = new St.BoxLayout({vertical: true, x_expand: true, y_align: center, style_class: 'pingoose-chat-conv-names'});
        ui.convName = new St.Label({style_class: 'pingoose-chat-conv-name'});
        ui.convStatus = new St.Label({style_class: 'pingoose-chat-conv-status'});
        names.add_child(ui.convName);
        names.add_child(ui.convStatus);
        header.add_child(names);
        const more = new St.Button({label: '⋯', can_focus: true, y_align: center,
            accessible_name: '대화 메뉴', style_class: 'pingoose-chat-icon-button'});
        more.connect('clicked', () => {
            ui.confirm.hide();
            ui.actions.visible = !ui.actions.visible;
        });
        header.add_child(more);
        view.add_child(header);

        const button = (label, action, danger = false) => {
            const control = new St.Button({label, can_focus: true, y_align: center,
                style_class: danger ? 'pingoose-chat-action pingoose-chat-action-danger' : 'pingoose-chat-action'});
            control.connect('clicked', action);
            return control;
        };
        const block = () => {
            this._chat.block(ui.view);
            this._showChatView(null);
        };
        // An inline row instead of a submenu: a menu opening inside the menu misbehaves.
        ui.actions = new St.BoxLayout({visible: false, style_class: 'pingoose-chat-actions'});
        ui.actions.add_child(new St.Widget({x_expand: true}));
        ui.actions.add_child(button('차단', block));
        ui.actions.add_child(button('대화 삭제', () => { ui.actions.hide(); ui.confirm.show(); }, true));
        view.add_child(ui.actions);
        ui.confirm = new St.BoxLayout({visible: false, style_class: 'pingoose-chat-actions'});
        ui.confirm.add_child(new St.Label({text: '기록도 지워져요. 삭제할까요?', x_expand: true, y_align: center}));
        ui.confirm.add_child(button('취소', () => ui.confirm.hide()));
        ui.confirm.add_child(button('삭제', () => {
            this._chat.remove(ui.view);
            this._showChatView(null);
        }, true));
        view.add_child(ui.confirm);
        // Not dismissible: a small badge is too easy to miss for an unverified peer.
        ui.warning = new St.BoxLayout({visible: false, style_class: 'pingoose-chat-warning'});
        ui.warningText = wrapLabel(new St.Label({x_expand: true, y_align: center, style_class: 'pingoose-chat-warning-text'}));
        ui.warning.add_child(ui.warningText);
        ui.warning.add_child(button('차단', block, true));
        view.add_child(ui.warning);

        const scroll = new St.ScrollView({x_expand: true, y_expand: true, overlay_scrollbars: false, style_class: 'pingoose-chat-scroll'});
        scroll.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        ui.log = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'pingoose-chat-log'});
        scroll.add_actor(ui.log);
        view.add_child(scroll);
        // Follow new messages only while the view is already at the bottom.
        const adjustment = scroll.vscroll.adjustment;
        adjustment.connect('notify::value', () => {
            ui.stick = adjustment.value + adjustment.page_size >= adjustment.upper - 4;
        });
        adjustment.connect('changed', () => {
            if (ui.stick) adjustment.value = adjustment.upper - adjustment.page_size;
        });

        const inputRow = new St.BoxLayout({style_class: 'pingoose-chat-input-row'});
        ui.entry = new St.Entry({hint_text: '메시지 입력… (여러 줄은 한 줄로 보내져요)', can_focus: true,
            x_expand: true, style_class: 'pingoose-chat-entry'});
        ui.entry.clutter_text.max_length = 1000;
        const send = new St.Button({can_focus: true, accessible_name: '보내기', style_class: 'pingoose-chat-send'});
        send.set_child(new St.Icon({icon_name: 'mail-send-symbolic', icon_size: 16}));
        inputRow.add_child(ui.entry);
        inputRow.add_child(send);
        view.add_child(inputRow);
        const submit = () => {
            if (ui.view === null || !this._chat.send(ui.view, ui.entry.text)) return;
            ui.entry.text = '';
        };
        ui.entry.clutter_text.connect('activate', submit);
        send.connect('clicked', submit);
        return view;
    }

    // Opens the chat page on the list (null) or on one conversation.
    _showChat(key) {
        this._showPage('chat');
        this._showChatView(key);
    }

    _showChatView(key) {
        const ui = this._chatUi;
        if (key !== null && !this._chat.conversation(key)) key = null;
        ui.view = key;
        ui.list.visible = key === null;
        ui.conv.visible = key !== null;
        ui.actions.hide();
        ui.confirm.hide();
        if (key === null) return;
        this._renderChatConversation();
        if (this._chatReading(key)) this._chat.markRead(key);
        if (this._chatPageVisible) global.stage.set_key_focus(ui.entry);
    }

    _chatReading(key) {
        return key !== null && !!this._indicator?.menu.isOpen && !!this._chatPageVisible && this._chatUi?.view === key;
    }

    _renderChatStatus() {
        const ui = this._chatUi;
        const chat = this._chat;
        const state = chat.state;
        ui.status.label = state === 'listening' ? `● ${[chat.seat, `:${chat.port}`].filter(Boolean).join(' · ')}`
            : state === 'port-busy' ? `● :${chat.port} 사용 중 · 다시 시도` : '● 꺼짐';
        ui.status.style_class = `pingoose-chat-status pingoose-chat-status-${
            state === 'listening' ? 'ok' : state === 'port-busy' ? 'err' : 'off'}`;
    }

    _renderChatList() {
        const ui = this._chatUi;
        ui.rowsBox.destroy_all_children();
        ui.requestBox.destroy_all_children();
        ui.rows.clear();
        for (const conv of this._chat.conversations) this._renderChatRow(conv.key);
        this._renderChatMeta();
    }

    // Rebuilds one row and puts it back in last-activity order within its group.
    _renderChatRow(key) {
        const ui = this._chatUi;
        ui.rows.get(key)?.destroy();
        ui.rows.delete(key);
        const conv = this._chat.conversation(key);
        if (!conv) return;
        const center = Clutter.ActorAlign.CENTER;
        const display = chatDisplay(conv);
        const row = new St.Button({can_focus: true, x_expand: true, style_class: 'pingoose-chat-row'});
        const box = new St.BoxLayout({x_expand: true, style_class: 'pingoose-chat-row-box'});
        box.add_child(chatAvatar(conv, 36));
        const text = new St.BoxLayout({vertical: true, x_expand: true, y_align: center, style_class: 'pingoose-chat-row-text'});
        const top = new St.BoxLayout({style_class: 'pingoose-chat-row-line'});
        if (display.dot) top.add_child(new St.Label({text: '●', y_align: center, style_class: `pingoose-chat-dot pingoose-chat-dot-${display.dot}`}));
        top.add_child(new St.Label({text: display.title, y_align: center,
            style_class: display.tone === 'warn' ? 'pingoose-chat-row-name pingoose-chat-warn' : 'pingoose-chat-row-name'}));
        if (display.mark) top.add_child(new St.Label({text: display.mark, y_align: center, style_class: 'pingoose-chat-mark'}));
        const last = conv.history.filter(entry => entry.dir !== 'sys').pop();
        top.add_child(new St.Label({text: last?.text ?? '', x_expand: true, y_align: center, style_class: 'pingoose-chat-row-preview'}));
        top.add_child(new St.Label({text: conv.history.length ? chatListTime(conv.lastActivity) : '', y_align: center,
            style_class: 'pingoose-chat-row-time'}));
        text.add_child(top);
        const bottom = new St.BoxLayout({style_class: 'pingoose-chat-row-line'});
        bottom.add_child(new St.Label({text: display.sub, x_expand: true, y_align: center, style_class: 'pingoose-chat-row-sub'}));
        if (conv.unread) {
            bottom.add_child(new St.Label({text: conv.unread > 99 ? '99+' : String(conv.unread), y_align: center,
                style_class: 'pingoose-chat-badge'}));
        }
        text.add_child(bottom);
        box.add_child(text);
        row.set_child(box);
        row.accessible_name = `${display.title}, ${display.sub}${conv.unread ? `, 안읽음 ${conv.unread}` : ''}`;
        row.connect('clicked', () => this._showChatView(key));
        const order = this._chat.conversations.filter(item =>
            !!item.request === !!conv.request && (item.key === key || ui.rows.has(item.key)));
        (conv.request ? ui.requestBox : ui.rowsBox).insert_child_at_index(row, order.findIndex(item => item.key === key));
        ui.rows.set(key, row);
    }

    // Empty screen, the folded "메시지 요청" group, the toolbar badge and the panel label.
    _renderChatMeta() {
        const ui = this._chatUi;
        const conversations = this._chat.conversations;
        const requests = conversations.filter(conv => conv.request).length;
        ui.empty.visible = !conversations.length;
        ui.requestToggle.visible = requests > 0;
        ui.requestLabel.text = `${ui.requestsOpen ? '▾' : '▸'} 메시지 요청 ${requests}`;
        ui.requestBox.visible = ui.requestsOpen && requests > 0;
        const unread = this._chat.unread;
        ui.badge.text = unread > 9 ? '9+' : String(unread);
        ui.badge.visible = unread > 0;
        this._updatePanelLabel();
    }

    _renderChatHeader() {
        const ui = this._chatUi;
        const conv = this._chat.conversation(ui.view);
        if (!conv) return;
        const display = chatDisplay(conv);
        ui.convAvatar.set_child(chatAvatar(conv, 32));
        ui.convName.text = display.name ?? display.title;
        ui.convStatus.text = display.status;
        ui.convStatus.style_class = display.tone ? `pingoose-chat-conv-status pingoose-chat-${display.tone}` : 'pingoose-chat-conv-status';
        ui.warning.visible = conv.trust === 'claimed' || !!conv.request;
        ui.warningText.text = conv.claimedLogin
            ? `⚠ 좌석 일치 확인이 안 됐어요. @${conv.claimedLogin}라고 주장하지만 그 사람이라는 보장이 없어요.`
            : '⚠ 좌석 일치 확인이 안 됐어요. 누구인지 알 수 없어요.';
    }

    // Full redraw happens only when switching conversations; new entries are appended.
    _renderChatConversation() {
        const ui = this._chatUi;
        const conv = this._chat.conversation(ui.view);
        ui.log.destroy_all_children();
        ui.outs = new Map();
        ui.lastOut = null;
        ui.last = null;
        ui.stick = true;
        this._renderChatHeader();
        for (const entry of conv.history) this._appendChatEntry(entry);
    }

    _appendChatEntry(entry) {
        const ui = this._chatUi;
        const center = Clutter.ActorAlign.CENTER;
        const date = chatDate(entry.ts);
        const day = date.format('%Y-%m-%d');
        const minute = date.format('%H:%M');
        const previous = ui.last;
        if (previous?.day !== day) {
            const separator = new St.BoxLayout({x_expand: true, style_class: 'pingoose-chat-date'});
            const line = () => new St.Widget({x_expand: true, height: 1, y_align: center, style_class: 'pingoose-chat-date-line'});
            separator.add_child(line());
            separator.add_child(new St.Label({text: chatDay(date), y_align: center, style_class: 'pingoose-chat-date-label'}));
            separator.add_child(line());
            ui.log.add_child(separator);
        }
        if (entry.dir === 'sys') {
            ui.log.add_child(wrapLabel(new St.Label({text: `· ${entry.text} ${minute} ·`, x_align: center,
                style_class: 'pingoose-chat-system'})));
            ui.last = {dir: 'sys', day};
            return;
        }
        const out = entry.dir === 'out';
        const align = out ? Clutter.ActorAlign.END : Clutter.ActorAlign.START;
        // Consecutive messages from the same side form a group with tighter spacing.
        const grouped = previous?.day === day && previous.dir === entry.dir;
        const message = new St.BoxLayout({vertical: true, x_expand: true,
            style_class: grouped ? 'pingoose-chat-message pingoose-chat-message-grouped' : 'pingoose-chat-message'});
        if (!out && !grouped) {
            const conv = this._chat.conversation(ui.view);
            const head = new St.BoxLayout({style_class: 'pingoose-chat-message-head'});
            head.add_child(chatAvatar(conv, 20));
            const display = chatDisplay(conv);
            head.add_child(new St.Label({text: display.name ?? display.title, y_align: center, style_class: 'pingoose-chat-message-name'}));
            message.add_child(head);
        }
        const line = new St.BoxLayout({x_align: align, style_class: 'pingoose-chat-message-line'});
        const bubble = new St.Bin({style_class: `pingoose-chat-bubble pingoose-chat-bubble-${out ? 'out' : 'in'}`});
        // Plain text only: peer input must never be parsed as Pango markup.
        bubble.set_child(wrapLabel(new St.Label({text: entry.text, style_class: 'pingoose-chat-text'})));
        const time = new St.Label({text: minute, y_align: Clutter.ActorAlign.END, style_class: 'pingoose-chat-time'});
        // Within one minute of a group only the last bubble keeps its time.
        if (grouped && previous.minute === minute) previous.time.hide();
        if (out) {
            const retry = new St.Button({label: '↻', can_focus: true, visible: false, y_align: center,
                accessible_name: '다시 보내기', style_class: 'pingoose-chat-retry'});
            const key = ui.view;
            retry.connect('clicked', () => this._chat.resend(key, entry.id));
            line.add_child(retry);
            line.add_child(time);
            line.add_child(bubble);
            message.add_child(line);
            const status = new St.Label({visible: false, x_align: align, style_class: 'pingoose-chat-delivery'});
            message.add_child(status);
            const widgets = {id: entry.id, retry, status};
            const before = ui.lastOut;
            ui.outs.set(entry.id, widgets);
            ui.lastOut = widgets;
            if (before) this._renderChatDelivery(before);
            this._renderChatDelivery(widgets);
        } else {
            line.add_child(bubble);
            line.add_child(time);
            message.add_child(line);
        }
        ui.log.add_child(message);
        ui.last = {dir: entry.dir, day, minute, time};
    }

    // Normal states show only under my latest message; a failure shows on each message.
    _renderChatDelivery(widgets) {
        const ui = this._chatUi;
        const state = this._chat.conversation(ui.view)?.history.find(entry => entry.id === widgets.id)?.state;
        const failed = state === 'unconfirmed';
        widgets.retry.visible = failed;
        widgets.status.text = failed ? '전달 확인 안 됨' : CHAT_DELIVERY[state] ?? '';
        widgets.status.visible = !!widgets.status.text && (failed || widgets === ui.lastOut);
        widgets.status.style_class = failed ? 'pingoose-chat-delivery pingoose-chat-delivery-fail'
            : state === 'waiting' ? 'pingoose-chat-delivery pingoose-chat-delivery-wait' : 'pingoose-chat-delivery';
    }

    // The service decides who may notify; the UI only skips a banner for the open conversation.
    _chatNotify(key, entry) {
        const conv = this._chat.conversation(key);
        if (!conv || this._chatReading(key)) return;
        const title = conv.trust === 'match' && conv.name ? `${conv.name} (@${conv.login})` : chatDisplay(conv).title;
        this._showBanner({id: `chat:${key}`, peer: key, title, body: entry.text});
        this._flashScreen();
    }

    _chatOpenFailed(input, reason) {
        const ui = this._chatUi;
        const text = String(input ?? '').trim().toLowerCase();
        const seat = /^c\d+r\d+s\d+$/.test(text);
        if (ui.view === text) this._showChatView(null);
        // Restore the input first: editing it clears the error.
        ui.openEntry.text = text;
        ui.openEntry.add_style_class_name('pingoose-chat-entry-error');
        ui.openError.text = {
            'not-found': `@${text}를 찾을 수 없어요`,
            absent: seat ? '자리에 없거나 Pingoose가 꺼져 있어요' : `@${text} 님은 지금 클러스터에 없어요`,
            'login-needed': '인트라 로그인이 필요해요',
            'rate-limited': '잠시 후 다시 확인할게요',
        }[reason] ?? '로그인이나 좌석(c2r3s4) 형식으로 입력해 주세요';
        ui.openError.show();
    }

    _clearProfile() {
        const indicator = this._indicator;
        this._agenda = [];
        this._evaluations = [];
        this._feedback = {};
        this._renderEvaluations();
        indicator.lastProfile = null;
        indicator.profileRenderKey = null;
        indicator.profileLoadStarted = 0;
        indicator.profileReady = indicator.avatarReady = indicator.studyReady = false;
        indicator.profileContent.hide();
        indicator.profileLoading.show();
        indicator.projectsKey = null;
        indicator.profileName.text = 'Loading profile…';
        indicator.profileLogin.text = '';
        indicator.monthTime.text = '—';
        indicator.todayTime.text = 'Today: —';
        indicator.profileLevel.text = 'Lv.—';
        indicator.profilePercent.text = '(—%)';
        indicator.profileProgress.width = 0;
        indicator.profilePoints.text = 'Ev.P —';
        indicator.profilePace.text = 'Pace — ·';
        indicator.profileDeadline.text = '—';
        indicator.avatar.set_style('');
        indicator.avatar.set_child(new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: 40}));
        indicator.projects.removeAll();
        indicator.projects.addMenuItem(new PopupMenu.PopupMenuItem('Loading projects…', {reactive: false}));
        this._notifications = [];
        this._unreadIds = new Set();
        indicator.setLoginOnly(true);
        this._renderCards();
    }

    _read(proc, input, cancel) {
        input.read_line_async(GLib.PRIORITY_DEFAULT, cancel, (stream, result) => {
            try {
                const [line] = stream.read_line_finish_utf8(result);
                if (this._process !== proc || cancel.is_cancelled() || line === null)
                    return;
                if (line.length <= 131072) {
                    try { this._message(JSON.parse(line)); }
                    catch (_) {
                        if (this._indicator)
                            this._indicator.status.label.text = 'Unable to display the notification. Restart the extension.';
                    }
                }
                this._read(proc, stream, cancel);
            } catch (_) {
                if (!cancel.is_cancelled() && this._indicator)
                    this._indicator.status.label.text = 'Unable to read from the Intra helper.';
            }
        });
    }

    _send(command) {
        if (!this._process) {
            this._indicator.status.label.text = 'Intra monitoring is stopped. Restart the extension.';
            return;
        }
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
            try { stream.write_all_finish(result); }
            catch (_) {
                if (this._process === proc && this._indicator)
                    this._indicator.status.label.text = 'Unable to send a command to the Intra helper.';
            }
            if (this._process === proc) {
                this._writing = false;
                this._writeNext();
            }
        });
    }

    _message(message) {
        if (!message || typeof message !== 'object')
            return;
        if (message.type === 'evaluation-dismissed' && typeof message.id === 'string') {
            const id = message.id;
            this._notifications = this._notifications.filter(item => item.id !== `intrapy:${id}` &&
                !['seat', 'reminder', 'rescheduled'].some(prefix => item.id.startsWith(`${prefix}:${id}:`)));
            for (const key of this._unreadIds || []) {
                if (key === `intrapy:${id}` || ['seat', 'reminder', 'rescheduled'].some(prefix => key.startsWith(`${prefix}:${id}:`)))
                    this._unreadIds.delete(key);
            }
            delete this._feedback[id];
            this._renderCards();
            return;
        }
        if (message.type === 'agenda' && Array.isArray(message.rows) && message.rows.length <= 100) {
            this._agenda = message.rows;
            this._renderAgenda();
            return;
        }
        if (message.type === 'evaluations' && Array.isArray(message.rows) && message.rows.length <= 100) {
            this._evaluations = message.rows;
            this._renderEvaluations();
            return;
        }
        if (message.type === 'study-time') {
            if (message.login !== GLib.get_user_name()) return;
            const format = minutes => Number.isInteger(minutes) && minutes >= 0 && minutes <= 44640
                ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : '—';
            this._indicator.refreshLogtimeTitle();
            this._indicator.monthTime.text = format(message.monthMinutes);
            this._indicator.todayTime.text = `Today: ${format(message.todayMinutes)}`;
            this._indicator.studyReady = Number.isInteger(message.monthMinutes) && Number.isInteger(message.todayMinutes);
            this._indicator.checkProfileReady();
            return;
        }
        if (message.type === 'profile-projects') {
            if (message.login !== GLib.get_user_name()) return;
            this._indicator.updateProjects({ login: message.login, projects: message.projects });
            return;
        }
        // Lookups are the service's business (cache, limits, seat match); pass them through as-is.
        if (message.type === 'chat-user') { this._chat?.lookupResult(message); return; }
        if (message.type === 'signed-out') { this._clearProfile(); return; }
        if (['profile', 'profile-avatar'].includes(message.type)) {
            if (message.login !== GLib.get_user_name()) return;
            if (message.type === 'profile') {
                this._indicator.updateProfile(message);
                this._chat?.setIdentity({login: message.login, name: this._indicator.lastProfile?.name ?? null});
            } else {
                const image = Gio.File.new_for_path(GLib.build_filenamev([
                    GLib.get_user_state_dir(), 'pingoose', 'profile-avatar']));
                this._indicator.avatarReady = true;
                this._indicator.checkProfileReady();
                this._indicator.avatar.set_child(null);
                this._indicator.avatar.set_style(`background-image: url("${image.get_uri()}"); background-size: cover;`);
            }
            return;
        }
        if (message.type === 'status' && Object.prototype.hasOwnProperty.call(STATUS, message.state)) {
            this._workerStatus = message.state;
            if (message.state === 'account-error') {
                this._clearProfile();
                Main.notify('Pingoose', 'Your Intra ID must match the current PC username. Information from another account cannot be loaded.');
            }
            if (message.state === 'login-needed') this._indicator.setLoginOnly(true);
            else if (['authenticated', 'watching'].includes(message.state)) {
                const wasLoginOnly = this._indicator.loginOnly;
                this._indicator.setLoginOnly(false);
                if (wasLoginOnly) this._renderCards();
            }
            this._indicator.status.label.text = message.state;
            return;
        }
        if (message.type !== 'notification' || typeof message.body !== 'string' ||
            !message.body.trim() || message.body.length > 1000 ||
            typeof message.id !== 'string' || message.id.length > 1200)
            return;
        if (this._notifications.some(item => item.id === message.id))
            return;
        this._unreadIds ||= new Set();
        const hidden = !this._indicator.menu.isOpen || this._settingsVisible || this._chatPageVisible;
        if (hidden) this._unreadIds.add(message.id);
        this._notifications.unshift({id: message.id, body: message.body,
            test: message.test === true, category: message.category,
            unread: hidden, time: GLib.DateTime.new_now_local().format('%H:%M')});
        this._notifications.length = Math.min(this._notifications.length, MAX_CARDS);
        this._renderCards();
        this._showBanner(message);
        this._flashScreen();
    }

    _showBanner(message) {
        if (!this._bannerSource) {
            this._bannerSource = new MessageTray.Source('Pingoose', 'preferences-system-notifications-symbolic');
            this._bannerSource.connect('destroy', () => { this._bannerSource = null; });
            Main.messageTray.add(this._bannerSource);
        }
        const chat = message.id.startsWith('chat:');
        const title = chat ? `💬 ${message.title}` : message.test ? 'Test notification' : message.category === 'agenda' ? 'New agenda event' :
            message.id.startsWith('reminder:') ? 'Evaluation reminder' :
            message.id.startsWith('seat:') ? 'Evaluation location' :
            message.id.startsWith('rescheduled:') ? 'Evaluation rescheduled' : 'Evaluation matched';
        const banner = new MessageTray.Notification(this._bannerSource, title,
            chat ? message.body.slice(0, 200) : 'Open Pingoose to view details.');
        banner.setTransient(true);
        banner.connect('activated', () => {
            if (!this._indicator) return;
            this._indicator.menu.open();
            if (chat && this._chat) this._showChat(message.peer);
        });
        this._bannerSource.showNotification(banner);
    }

    _flashScreen(remaining = null) {
        this._flashManager.flash(remaining);
    }

    _clearFlash() {
        this._flashManager.clear();
    }

    _renderEvaluations() {
        const rows = this._evaluations || [];
        this._syncOptionalSections();
        const key = JSON.stringify([rows, this._feedback, rows.map(row => Date.parse(row.begin) <= Date.now())]);
        if (key === this._evaluationKey) return;
        this._evaluationKey = key;
        const section = this._indicator.evaluations;
        section.removeAll();
        if (!rows.length) return;
        // A plain label avoids PopupMenuItem's reserved ornament/indent column.
        const title = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        title.remove_all_children();
        title.set_style('padding-left: 0; padding-right: 0;');
        title.add_child(new St.Label({text: 'Evaluation Info', style_class: 'pingoose-heading'}));
        section.addMenuItem(title);
        for (const row of rows) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            item.remove_all_children();
            item.set_style('padding: 6px 0; spacing: 0;');
            const box = new St.BoxLayout({vertical: true, x_expand: false, x_align: Clutter.ActorAlign.START, style_class: 'pingoose-evaluation-card'});
            const label = (text, style_class = '') => {
                const actor = new St.Label({text, style_class});
                actor.clutter_text.line_wrap = true;
                actor.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                box.add_child(actor);
            };
            label(`${row.project || 'Evaluation'}: ${['evaluator', 'corrector'].includes(row.kind) ? 'Evaluator' : 'Evaluatee'}`, 'pingoose-evaluation-title');
            for (const login of row.users?.length ? row.users : [null]) {
                const person = new St.BoxLayout({style_class: 'pingoose-evaluation-person'});
                const avatar = new St.Bin({width: 44, height: 44, style_class: 'pingoose-avatar pingoose-counterpart-avatar', y_align: Clutter.ActorAlign.CENTER});
                let image = new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: 34});
                if (login && row.avatars?.includes(login) && /^[a-zA-Z0-9_-]{1,64}$/.test(login)) {
                    const file = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_state_dir(), 'pingoose', `counterpart-${login}`]));
                    if (file.query_exists(null)) {
                        avatar.set_style(`background-image: url("${file.get_uri()}"); background-size: cover;`);
                        image = null;
                    }
                }
                avatar.set_child(image);
                person.add_child(avatar);
                const details = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-person-details'});
                details.add_child(new St.Label({text: login ? `@${login}` : 'Awaiting match', style_class: 'pingoose-person-login'}));
                const seat = login ? row.seats?.[login] || 'Unavailable' : 'Unavailable';
                const seatRow = new St.BoxLayout({style_class: 'pingoose-person-seat-row'});
                seatRow.add_child(new St.Label({text: `Seat · ${seat}`, y_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-person-seat'}));
                // Open by login, not seat, so the history follows the person.
                if (login) {
                    const chat = new St.Button({label: 'Chat', can_focus: true, y_align: Clutter.ActorAlign.CENTER,
                        accessible_name: `Chat with @${login}`, style_class: 'pingoose-chat-seat-button'});
                    chat.connect('clicked', () => {
                        const result = this._chat?.open(login);
                        if (result?.key) this._showChat(result.key);
                    });
                    seatRow.add_child(chat);
                }
                details.add_child(seatRow);
                person.add_child(details);
                box.add_child(person);
            }
            label(`Starts · ${new Date(row.begin).toLocaleString('en-GB')}`, 'pingoose-evaluation-time');
            const button = (text, action) => {
                const control = new St.Button({can_focus: true, x_expand: true, style_class: 'pingoose-feedback-button'});
                const caption = new St.Label({text});
                caption.clutter_text.line_wrap = true;
                caption.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                caption.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                control.set_child(caption);
                control.connect('clicked', action);
                box.add_child(control);
            };
            const step = value => { this._feedback[row.id] = value; this._renderEvaluations(); };
            if (Date.parse(row.begin) <= Date.now()) {
                if (this._feedback[row.id] === 'confirm') {
                    label('Have you submitted your evaluation feedback?');
                    button('Yes', () => this._send(`feedback:${row.id}`));
                    button('Not yet', () => step('later'));
                } else if (this._feedback[row.id] === 'later') {
                    button('Open Project', () => {
                        const profile = this._indicator.lastProfile;
                        const slug = row.slug || profile?.projects?.find(project => project.name.toLowerCase() === row.project.toLowerCase())?.slug;
                        if (!slug || !profile?.login) { Main.notify('Pingoose', 'Project link unavailable. Open Intra to submit your feedback.'); return; }
                        try { Gio.AppInfo.launch_default_for_uri(`https://projects.intra.42.fr/${encodeURIComponent(slug)}/${encodeURIComponent(profile.login)}`, global.create_app_launch_context(0, -1)); }
                        catch (_) { Main.notify('Pingoose', 'Unable to open the project.'); }
                    });
                    button('Later', () => step(null));
                } else button('Have you submitted your evaluation feedback?', () => step('confirm'));
            }
            item.add_child(box);
            section.addMenuItem(item);
        }
    }

    _renderAgenda() {
        this._syncOptionalSections();
        const section = this._indicator.agenda;
        section.removeAll();
        if (!this._agenda?.length) return;
        const title = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        title.remove_all_children();
        title.set_style('padding-left: 0;');
        title.add_child(new St.Label({text: 'Agenda', style_class: 'pingoose-heading'}));
        section.addMenuItem(title);
        for (const row of this._agenda) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            item.remove_all_children();
            item.set_style('padding: 6px 0; spacing: 0;');
            const box = new St.BoxLayout({vertical: true, x_expand: false, x_align: Clutter.ActorAlign.START, style_class: 'pingoose-evaluation-card'});
            for (const text of [row.name, `${new Date(row.begin).toLocaleString('en-GB')} – ${new Date(row.end).toLocaleString('en-GB')}`, row.location,
                row.feedback ? 'Feedback pending' : ''].filter(Boolean)) {
                const label = new St.Label({text});
                label.clutter_text.line_wrap = true;
                label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                box.add_child(label);
            }
            item.add_child(box);
            section.addMenuItem(item);
        }
    }

    _updatePanelLabel() {
        const indicator = this._indicator;
        if (!indicator) return;
        if (indicator.loginOnly) { indicator.count.text = 'Login Required'; return; }
        const feedback = (this._evaluations || []).filter(row => Date.parse(row.begin) <= Date.now()).length +
            (this._agenda || []).filter(row => row.feedback).length;
        const unread = this._unreadIds?.size ?? (this._notifications || []).filter(row => row.unread).length;
        const badge = count => count > 5 ? '5+' : String(count);
        const chat = this._chat?.unread ?? 0;
        if (chat) indicator.count.text = `Chat ${badge(chat)}`;
        else if (feedback) indicator.count.text = `Feedback ${badge(feedback)}`;
        else if (unread) indicator.count.text = `New ${badge(unread)}`;
        else if (indicator.profileReady) indicator.count.text = '42';
    }

    _syncOptionalSections() {
        this._updatePanelLabel();
        const indicator = this._indicator;
        const home = !indicator.loginOnly && !this._settingsVisible && !this._chatPageVisible;
        const evaluationsVisible = home && !!this._evaluations?.length;
        const notificationsVisible = home && !!this._notifications?.length;
        const agendaVisible = home && !!this._agenda?.length;
        indicator.agendaItem.actor.visible = agendaVisible;
        indicator.agendaSeparator.actor.visible = agendaVisible && notificationsVisible;
        indicator.evaluationItem.actor.visible = evaluationsVisible;
        indicator.evaluationSeparator.actor.visible = evaluationsVisible && (agendaVisible || notificationsVisible);
        indicator.notificationItem.actor.visible = notificationsVisible;
        indicator.notificationSeparator.actor.visible = false;
        if (this._chatUi) this._chatUi.page.actor.visible = !indicator.loginOnly && !!this._chatPageVisible;
        if (indicator.overviewSeparator) indicator.overviewSeparator.actor.visible = evaluationsVisible || agendaVisible || notificationsVisible;
    }

    _renderCards() {
        this._syncOptionalSections();
        const indicator = this._indicator;
        indicator.cards.removeAll();
        indicator.count.text = indicator.loginOnly ? 'Login Required' :
            (indicator.profileReady ? '42' : '◌');
        this._updatePanelLabel();
        if (!this._notifications.length) return;
        for (const notification of this._notifications) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            item.remove_all_children();
            item.add_style_class_name('pingoose-card-row');
            const card = new St.BoxLayout({vertical: true, reactive: true, x_expand: false, x_align: Clutter.ActorAlign.CENTER, style_class: 'pingoose-card'});
            const dismiss = new St.Button({label: '×', accessible_name: 'Dismiss notification',
                can_focus: true, style_class: 'pingoose-dismiss', y_align: Clutter.ActorAlign.CENTER});
            dismiss.connect('clicked', () => {
                this._unreadIds?.delete(notification.id);
                this._notifications = this._notifications.filter(entry => entry.id !== notification.id);
                this._renderCards();
            });
            item.add_child(dismiss);
            card.add_child(new St.Label({text: notification.test ? 'Test Notification' : notification.category === 'agenda' ? '42 · New Agenda Event' : '42 · New Evaluation',
                style_class: 'pingoose-card-title'}));
            const body = new St.Label({text: notification.body, style_class: 'pingoose-card-body'});
            body.clutter_text.line_wrap = true;
            body.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            body.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            card.add_child(body);
            card.add_child(new St.Label({text: `Received at ${notification.time}`, style_class: 'pingoose-card-time'}));
            item.add_child(card);
            indicator.cards.addMenuItem(item);
        }
        const footer = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        footer.remove_all_children();
        footer.set_style('padding: 6px 16px 6px 0; spacing: 0;');
        const clear = new St.Button({label: 'Clear All', can_focus: true,
            x_expand: true, x_align: Clutter.ActorAlign.END, style_class: 'pingoose-clear-button'});
        clear.connect('clicked', () => {
            this._notifications = [];
            this._unreadIds = new Set();
            this._renderCards();
        });
        footer.add_child(clear);
        indicator.cards.addMenuItem(footer);
    }

    disable() {
        this._bannerSource?.destroy();
        this._bannerSource = null;
        if (this._evaluationClock) GLib.source_remove(this._evaluationClock);
        this._evaluationClock = 0;
        if (this._themeChanged) this._settings.disconnect(this._themeChanged);
        this._themeChanged = 0;
        if (this._profileClock) GLib.source_remove(this._profileClock);
        this._profileClock = 0;
        if (this._settingsChanged)
            this._settings.disconnect(this._settingsChanged);
        this._settingsChanged = 0;
        this._clearFlash();
        this._settings = null;
        this._notificationSettings = null;
        const proc = this._process;
        this._process = null;
        this._cancel?.cancel();
        this._cancel = null;
        this._commands = [];
        // Stop the helper's HTTP requests and private WebKit view together.
        if (proc) {
            try { proc.send_signal(15); } catch (_) { /* It already exited. */ }
        }
        // Close the listener and every peer socket before the UI goes away.
        this._chat?.destroy();
        this._chat = null;
        this._chatUi = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._notifications = [];
        this._unreadIds = new Set();
    }
}

function init() {
    return new Pingoose();
}
