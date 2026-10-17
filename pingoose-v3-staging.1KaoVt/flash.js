/**
 * Screen edge flash animation manager for Pingoose.
 */

const {Clutter, GLib, St} = imports.gi;
const Main = imports.ui.main;

var FlashManager = class FlashManager {
    constructor(settings) {
        this._settings = settings;
        this._flashActors = [];
        this._flashTimer = 0;
        this._lastFlash = -Infinity;
    }

    flash(remaining = null) {
        const count = this._settings.get_int('flash-count');
        if (!count) return;

        const notifications = new GioSettings('org.gnome.desktop.notifications');
        const animated = St.Settings.get().enable_animations;
        const quiet = !notifications.get_boolean('show-banners') || !animated || Main.sessionMode.isLocked;
        if (quiet) {
            this.clear();
            return;
        }

        const passes = remaining ?? count;
        const nowTime = GLib.get_monotonic_time();
        if (remaining === null) {
            if (this._flashTimer || nowTime - this._lastFlash < 3000000) return;
            this._lastFlash = nowTime;
        }

        this.clear();
        const monitors = Main.layoutManager.monitors;
        if (!monitors || !monitors.length) return;

        for (const monitor of monitors) {
            const actor = new St.Widget({
                style_class: 'pingoose-flash',
                reactive: false,
                can_focus: false,
                opacity: 0,
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height,
            });
            Main.uiGroup.add_child(actor);
            this._flashActors.push(actor);
            actor.ease({
                opacity: 200,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    actor.ease({
                        opacity: 0,
                        duration: 720,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onComplete: () => {
                            actor.destroy();
                            this._flashActors = this._flashActors.filter(a => a !== actor);
                            if (!this._flashActors.length && passes > 1) {
                                this._flashTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2100, () => {
                                    this._flashTimer = 0;
                                    this.flash(passes - 1);
                                    return GLib.SOURCE_REMOVE;
                                });
                            }
                        },
                    });
                },
            });
        }
    }

    clear() {
        if (this._flashTimer) {
            GLib.source_remove(this._flashTimer);
            this._flashTimer = 0;
        }
        for (const actor of this._flashActors) {
            actor.remove_all_transitions();
            actor.destroy();
        }
        this._flashActors = [];
    }

    destroy() {
        this.clear();
    }
}

// Helper wrapper for notifications check
class GioSettings {
    constructor(schemaId) {
        const {Gio} = imports.gi;
        this._settings = new Gio.Settings({schema_id: schemaId});
    }
    get_boolean(key) {
        return this._settings.get_boolean(key);
    }
}
