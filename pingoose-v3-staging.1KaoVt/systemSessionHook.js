/**
 * System EndSessionDialog hook for Pingoose.
 * Intercepts Ubuntu system logout / poweroff to detect open evaluation slots
 * and safely close them to prevent no-show penalties.
 */

const {GLib, Gio} = imports.gi;
let EndSessionDialog = null;
try {
    EndSessionDialog = imports.ui.endSessionDialog;
} catch (_) {}

var SystemSessionHook = class SystemSessionHook {
    constructor(slotsService) {
        this._slotsService = slotsService;
        this._origConfirm = null;
        this._origOpenAsync = null;
        this._hooked = false;
    }

    enable() {
        if (this._hooked || !EndSessionDialog?.EndSessionDialog?.prototype) return;
        this._hooked = true;

        const that = this;
        const proto = EndSessionDialog.EndSessionDialog.prototype;

        this._origConfirm = proto._confirm;
        this._origOpenAsync = proto.OpenAsync;

        // 1. Hook OpenAsync: When system logout dialog appears, check open slots & show warning
        proto.OpenAsync = function (parameters, invocation) {
            try {
                that._slotsService.fetchOpenSlots((code, slots) => {
                    if (slots && slots.length && this._dialog?.contentLayout) {
                        if (!this._pingooseSlotWarning) {
                            const St = imports.gi.St;
                            const box = new St.BoxLayout({
                                vertical: true,
                                style: 'background-color: rgba(255,100,100,0.18); border: 2px solid #ff6464; border-radius: 8px; padding: 10px; margin-top: 10px; spacing: 4px;'
                            });
                            box.add_child(new St.Label({
                                text: `⚠️ 42 Intra: 열려 있는 평가 슬롯 ${slots.length}개 감지!`,
                                style: 'color: #ff6464; font-weight: bold; font-size: 1.05em;'
                            }));
                            box.add_child(new St.Label({
                                text: '퇴실 시 노쇼(No-show) 방지를 위해 로그아웃할 때 슬롯을 자동으로 닫습니다.',
                                style: 'font-size: 0.85em;'
                            }));
                            for (const s of slots.slice(0, 3)) {
                                box.add_child(new St.Label({
                                    text: `• ${s.timeText}`,
                                    style: 'color: #85d6cb; font-size: 0.8em; font-weight: bold;'
                                }));
                            }
                            this._dialog.contentLayout.add_child(box);
                            this._pingooseSlotWarning = box;
                        }
                    }
                });
            } catch (_) {}

            return that._origOpenAsync.call(this, parameters, invocation);
        };

        // 2. Hook _confirm: When user clicks "Log Out" or "Power Off" on the system dialog
        proto._confirm = function (signal) {
            const self = this;
            const originalConfirm = that._origConfirm;

            try {
                that._slotsService.fetchOpenSlots((code, slots) => {
                    if (slots && slots.length) {
                        // Close all open slots first before proceeding with system logout
                        that._slotsService.closeAllSlots(slots, (ok, count) => {
                            originalConfirm.call(self, signal);
                        });
                    } else {
                        originalConfirm.call(self, signal);
                    }
                });
            } catch (_) {
                originalConfirm.call(self, signal);
            }
        };
    }

    disable() {
        if (!this._hooked || !EndSessionDialog?.EndSessionDialog?.prototype) return;
        const proto = EndSessionDialog.EndSessionDialog.prototype;
        if (this._origConfirm) proto._confirm = this._origConfirm;
        if (this._origOpenAsync) proto.OpenAsync = this._origOpenAsync;
        this._hooked = false;
    }
};

if (typeof module !== 'undefined') {
    module.exports = {SystemSessionHook};
}
