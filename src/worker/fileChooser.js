// A separate GTK process: importing GTK in GNOME Shell is not supported.
imports.gi.versions.Gtk = '3.0';
const {GLib, Gtk} = imports.gi;
Gtk.init(null);
const save = ARGV[0] === 'save';
const dialog = new Gtk.FileChooserDialog({
    title: save ? 'Save received file (existing files are never overwritten)' : 'Send a file · up to 10 MiB',
    action: save ? Gtk.FileChooserAction.SAVE : Gtk.FileChooserAction.OPEN,
    local_only: true, select_multiple: false,
});
dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
dialog.add_button(save ? 'Save' : 'Send', Gtk.ResponseType.ACCEPT);
dialog.set_default_response(Gtk.ResponseType.ACCEPT);
if (save) {
    dialog.set_current_name(ARGV[1] || 'received-file');
    dialog.set_current_folder(GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) || GLib.get_home_dir());
}
const response = dialog.run();
print(JSON.stringify(response === Gtk.ResponseType.ACCEPT ? dialog.get_filename() : null));
dialog.destroy();
