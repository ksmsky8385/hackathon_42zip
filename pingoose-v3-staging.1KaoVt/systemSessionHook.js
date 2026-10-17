/**
 * System EndSessionDialog hook for Pingoose.
 * Intercepts Ubuntu system logout / poweroff to detect open evaluation slots
 * and prompts the cadet to close them to prevent no-show penalties.
 */

const {Gio, GLib, GObject} = imports.gi;
let Clutter = null;
let St = null;
let EndSessionDialog = null;
let ModalDialog = null;

try {
    Clutter = imports.gi.Clutter;
    St = imports.gi.St;
    EndSessionDialog = imports.ui.endSessionDialog;
    ModalDialog = imports.ui.modalDialog;
} catch (_) {}

var SlotConfirmDialog = ModalDialog ? GObject.registerClass(
class SlotConfirmDialog extends ModalDialog.ModalDialog {
    _init(openSlots, onAction) {
        super._init({styleClass: 'pingoose-modal-dialog'});

        const box = new St.BoxLayout({
            vertical: true,
            style: 'spacing: 12px; padding: 18px 24px; min-width: 380px; max-width: 480px;'
        });

        // 1. Icon & Title
        const header = new St.BoxLayout({vertical: false, style: 'spacing: 10px;'});
        const icon = new St.Icon({
            icon_name: 'dialog-warning-symbolic',
            icon_size: 28,
            style: 'color: #ff6464;'
        });
        const title = new St.Label({
            text: `⚠️ 42 Intra: 열려 있는 슬롯 ${openSlots.length}개 감지!`,
            style: 'font-size: 1.15em; font-weight: bold; color: #ff6464; y-align: center;'
        });
        header.add_child(icon);
        header.add_child(title);
        box.add_child(header);

        // 2. Description
        const desc = new St.Label({
            text: '퇴실 후 평가가 매칭되어 발생하는 노쇼(No-show) 패널티를 방지하기 위해 슬롯을 닫으시겠습니까?',
            style: 'font-size: 0.95em; line-height: 1.4;'
        });
        box.add_child(desc);

        // 3. Slot Times List
        const listCard = new St.BoxLayout({
            vertical: true,
            style: 'background-color: rgba(127,127,127,0.12); border-radius: 8px; padding: 10px 14px; spacing: 4px;'
        });
        for (const slot of openSlots.slice(0, 5)) {
            listCard.add_child(new St.Label({
                text: `• ${slot.timeText}`,
                style: 'color: #85d6cb; font-size: 0.9em; font-weight: bold;'
            }));
        }
        box.add_child(listCard);

        this.contentLayout.add_child(box);

        // 4. Action Buttons
        this.setButtons([
            {
                label: '모든 슬롯 닫고 로그아웃',
                action: () => {
                    this.close();
                    onAction('close-and-logout');
                },
                default: true,
            },
            {
                label: '슬롯 유지하고 로그아웃',
                action: () => {
                    this.close();
                    onAction('keep-and-logout');
                },
            },
            {
                label: '취소 (돌아가기)',
                action: () => {
                    this.close();
                    onAction('cancel');
                },
                key: Clutter.KEY_Escape,
            }
        ]);
    }
}) : null;

var SystemSessionHook = class SystemSessionHook {
    constructor(slotsService) {
        this._slotsService = slotsService;
        this._origConfirm = null;
        this._hooked = false;
        this._activeDialog = null;
    }

    enable() {
        if (this._hooked || !EndSessionDialog?.EndSessionDialog?.prototype) return;
        this._hooked = true;

        const that = this;
        const proto = EndSessionDialog.EndSessionDialog.prototype;
        this._origConfirm = proto._confirm;

        // Intercept system dialog confirmation ('Log out' or 'Power off' button clicked)
        proto._confirm = function (signal) {
            const self = this;
            const originalConfirm = that._origConfirm;

            // Fetch open slots in background
            that._slotsService.fetchOpenSlots((code, openSlots) => {
                if (!openSlots || !openSlots.length || !SlotConfirmDialog) {
                    // No open slots: proceed immediately with normal system logout
                    originalConfirm.call(self, signal);
                    return;
                }

                // Open slots detected: Close the native dialog and open our custom confirmation modal!
                self.close();

                that._activeDialog = new SlotConfirmDialog(openSlots, action => {
                    that._activeDialog = null;
                    if (action === 'close-and-logout') {
                        that._slotsService.closeAllSlots(openSlots, () => {
                            originalConfirm.call(self, signal);
                        });
                    } else if (action === 'keep-and-logout') {
                        originalConfirm.call(self, signal);
                    } else if (action === 'cancel') {
                        self.cancel();
                    }
                });

                that._activeDialog.open();
            });
        };
    }

    disable() {
        if (!this._hooked || !EndSessionDialog?.EndSessionDialog?.prototype) return;
        const proto = EndSessionDialog.EndSessionDialog.prototype;
        if (this._origConfirm) proto._confirm = this._origConfirm;
        this._activeDialog?.close();
        this._activeDialog = null;
        this._hooked = false;
    }
};

if (typeof module !== 'undefined') {
    module.exports = {SystemSessionHook, SlotConfirmDialog};
}
