#!/usr/bin/env python3
"""Window for the seats: drag monitors, keyboards, mice and sound outputs between desktops.
It opens from the top bar icon and hides when something else is clicked. It stays loaded, so it opens at once."""
import sys
import gi
gi.require_version("Gtk", "4.0"); gi.require_version("Adw", "1")
from gi.repository import Adw, Gdk, Gio, GLib, GObject, Gtk
import seats as S

ICON = {"monitor": "video-display-symbolic", "keyboard": "input-keyboard-symbolic", "mouse": "input-mouse-symbolic", "sound": "audio-speakers-symbolic"}
CSS = """.seat { padding: 12px; border-radius: 14px; background: alpha(currentColor, .05); }
.seat.target { background: alpha(@accent_bg_color, .25); } .hw { padding: 10px; } .hw.gone { opacity: .5; }"""

class Window(Adw.ApplicationWindow):
    def __init__(self, app):
        super().__init__(application=app, title="Zweisitzer", default_width=880, default_height=560)
        # Plain boxes instead of Adw.HeaderBar and Adw.ToolbarView, whose bars move the window when dragged:
        # it is a popup, without window buttons.
        add = Gtk.Button(label="Neuer Desktop"); add.connect("clicked", self.add_seat)
        header = Gtk.CenterBox(css_classes=["toolbar"], start_widget=add, center_widget=Gtk.Label(label="Zweisitzer", css_classes=["heading"]))
        self.row = Gtk.Box(spacing=12, margin_top=12, margin_bottom=12, margin_start=12, margin_end=12, homogeneous=True)
        self.banner = Adw.Banner(); self.banner.connect("button-clicked", self.setup)
        view = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        for w in (header, self.banner, Gtk.ScrolledWindow(child=self.row, vexpand=True)): view.append(w)
        self.hint = Gtk.Label(label="Geräte mit der Maus auf einen anderen Desktop ziehen. Tastaturen, Mäuse und Ton wechseln sofort, Monitore beim nächsten Einschalten.",
                              wrap=True, margin_bottom=12, margin_start=12, margin_end=12, css_classes=["dim-label"])
        view.append(self.hint)
        self.toasts = Adw.ToastOverlay(child=view); self.set_content(self.toasts)
        self.before, self.dragging, self.busy = None, False, False
        self.leaving, self.used = 0, False; self.refresh()
        GLib.timeout_add_seconds(1, lambda: self.get_visible() and self.refresh() or True)
        self.set_hide_on_close(True)
        self.connect("notify::is-active", self.active_changed)
        keys = Gtk.EventControllerKey(propagation_phase=Gtk.PropagationPhase.CAPTURE); keys.connect("key-pressed", lambda _k, v, *_: v == Gdk.KEY_Escape and not self.get_visible_dialog() and (self.leave() or True)); self.add_controller(keys)

    def active_changed(self, *_):
        """Hide shortly after a click on something else. Coming back in time cancels that."""
        if self.leaving: GLib.source_remove(self.leaving); self.leaving = 0
        def gone(): self.leaving = 0; self.leave(); return False
        if self.is_active(): self.used = True
        elif self.used: self.leaving = GLib.timeout_add(150, gone)       # not before it had the focus once

    def leave(self):
        if not self.dragging and not self.busy: self.used = False; self.set_visible(False)

    def setup(self, *_):
        self.busy = True; self.banner.set_revealed(False)            # stay open while the system asks for the password
        p = Gio.Subprocess.new(["pkexec", "/usr/bin/bash", f"{S.DIR}/system/setup"], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE)
        def done(p, res):
            self.busy = False
            try: _ok, out, _ = p.communicate_utf8_finish(res)
            except GLib.Error as e: out = str(e)
            warn = [l for l in (out or "").splitlines() if l.startswith("WARNING")]
            if not p.get_successful(): self.confirm("Die Einrichtung hat nicht geklappt", (out or "Abgebrochen.")[-600:], "OK", lambda: None)
            elif warn: self.confirm("Eingerichtet, mit Hinweis", "\n".join(warn), "OK", lambda: None)
            else: self.toast("Eingerichtet.")
            self.before = None; self.refresh()
        p.communicate_utf8_async(None, None, done)

    def toast(self, text): self.toasts.add_toast(Adw.Toast(title=text))

    def snapshot(self):
        try: self.screens = S.Screens()
        except GLib.Error: self.screens = None
        self.known, self.seats = S.devices(), S.load()
        self.sinks = {x["name"]: x.get("description") or x["name"] for x in S.pactl("list", "sinks")}
        items = {}                                       # (type, key): (name, connected)
        if self.screens:
            for c, k in self.screens.key.items(): items["monitor", k] = (self.screens.name[c], True)
        for k, (kind, name) in self.known.items(): items[kind, k] = (name, True)
        for k, name in self.sinks.items(): items["sound", k] = (name, True)
        owner = {}
        for s in self.seats:
            for t, keys in (("monitor", s["monitors"]), ("device", s["devices"]), ("sound", [s["sound"]] if s.get("sound") else [])):
                for k in keys:
                    i = next((i for i in items if i[1] == k and (i[0] == t or t == "device" and i[0] in ("mouse", "keyboard"))), None)
                    if not i: i = ("keyboard" if t == "device" else t, k); items[i] = (f"{k.replace('|', ' ')} (nicht angeschlossen)", False)
                    owner[i] = s["n"]
        return items, owner, {s["n"]: bool(S.pid(s["n"])) for s in self.seats}

    def refresh(self):
        if self.dragging: return True
        gone = S.missing(); setup = not gone and S.needs_setup()
        self.banner.set_title(gone or "Einmalige Einrichtung nötig: Anmeldebildschirm für weitere Desktops"); self.banner.set_button_label("Einrichten" if setup else None)
        self.banner.set_revealed(bool(gone or setup) and not self.busy)
        now = self.snapshot()
        if (now, self.seats) == self.before: return True
        self.before = (now, self.seats); items, owner, on = now
        while c := self.row.get_first_child(): self.row.remove(c)
        for n in [1] + [s["n"] for s in self.seats]:
            self.row.append(self.column(n, [(i, v) for i, v in items.items() if owner.get(i, 1) == n], on.get(n)))
        return True

    def column(self, n, mine, on):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, css_classes=["seat"], width_request=240)
        box.append(Gtk.Label(label=f"Desktop {n}", css_classes=["title-3"], xalign=0))
        state = "Dieser Desktop" if n == 1 else "An" if on else "Aus"
        box.append(Gtk.Label(label=state, css_classes=["dim-label"], xalign=0))
        order = list(ICON)
        for (kind, key), (name, there) in sorted(mine, key=lambda x: (order.index(x[0][0]), x[1][0])): box.append(self.card(kind, key, name, there))
        if not mine: box.append(Gtk.Label(label="Geräte hierher ziehen", css_classes=["dim-label"], margin_top=24, margin_bottom=24))
        box.append(Gtk.Box(vexpand=True))
        if n != 1:
            def button(text, action, *css):
                b = Gtk.Button(label=text, css_classes=list(css)); b.connect("clicked", lambda *_: action()); box.append(b)
            if on:
                button("Nur Monitor zurückholen", lambda: S.start(n, "detach"))
                button("Ausschalten und abmelden", lambda: self.ask_off(n), "destructive-action")
            else:
                button("Einschalten", lambda: S.start(n, "on"), "suggested-action")
                button("Desktop entfernen", lambda: self.remove_seat(n), "flat")
        drop = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.MOVE)
        drop.connect("enter", lambda *_: box.add_css_class("target") or Gdk.DragAction.MOVE)
        drop.connect("leave", lambda *_: box.remove_css_class("target"))
        drop.connect("drop", lambda _d, value, *_: box.remove_css_class("target") or self.move(*value.split("\n"), n))
        box.add_controller(drop)
        return box

    def card(self, kind, key, name, there):
        c = Gtk.Box(spacing=10, css_classes=["card", "hw"] + ([] if there else ["gone"]), tooltip_text=name)
        c.append(Gtk.Image(icon_name=ICON[kind])); c.append(Gtk.Label(label=name, xalign=0, wrap=True, max_width_chars=22, hexpand=True))
        drag = Gtk.DragSource(actions=Gdk.DragAction.MOVE)
        def begin(d, _drag): self.dragging = True; d.set_icon(Gtk.WidgetPaintable.new(c), 20, 20)
        def end(*_): self.dragging = False; self.before = None; GLib.idle_add(lambda: self.refresh() and False)
        drag.connect("prepare", lambda *_: Gdk.ContentProvider.new_for_value(f"{kind}\n{key}"))
        drag.connect("drag-begin", begin); drag.connect("drag-end", end)
        c.add_controller(drag)
        # The same without dragging: right click or long press
        menu = Gio.Menu(); group = Gio.SimpleActionGroup()
        for n in [1] + [s["n"] for s in self.seats]:
            menu.append(f"Zu Desktop {n}", f"card.to{n}"); a = Gio.SimpleAction.new(f"to{n}", None)
            a.connect("activate", lambda *_, n=n: self.move(kind, key, n)); group.add_action(a)
        c.insert_action_group("card", group); pop = Gtk.PopoverMenu.new_from_model(menu); pop.set_parent(c)
        c.connect("destroy", lambda *_: pop.unparent())
        click = Gtk.GestureClick(button=3); click.connect("pressed", lambda *_: pop.popup()); c.add_controller(click)
        return c

    def move(self, kind, key, n):
        seats = S.load(); field = "monitors" if kind == "monitor" else "devices"
        for s in seats:
            if kind == "sound":
                if s.get("sound") == key and s["n"] != n: s["sound"] = ""
                if s["n"] == n: s["sound"] = key
            else:
                s[field] = [k for k in s[field] if k != key] + ([key] if s["n"] == n else [])
        why = S.problem(seats, self.screens, self.known)
        if why: self.toast(why); return False
        S.save(seats)
        if kind == "sound":
            for s in seats: S.move_sound(s["n"], S.sound_of(s, seats))
        elif kind == "monitor" and any(S.pid(s["n"]) for s in seats): self.toast("Der Monitor wechselt beim nächsten Einschalten.")
        self.before = None; GLib.idle_add(lambda: self.refresh() and False)
        return True

    def confirm(self, title, text, label, action, danger=False, extra=None):
        d = Adw.AlertDialog(heading=title, body=text, extra_child=extra)
        d.add_response("no", "Abbrechen"); d.add_response("yes", label); d.set_close_response("no")
        d.set_response_appearance("yes", Adw.ResponseAppearance.DESTRUCTIVE if danger else Adw.ResponseAppearance.SUGGESTED)
        d.connect("response", lambda _d, r: r == "yes" and action()); d.present(self); return d

    def ask_off(self, n):
        self.confirm(f"Desktop {n} ausschalten?", "Alle Programme und Spiele dort werden beendet. Nicht Gespeichertes geht verloren.",
                     "Ausschalten und abmelden", lambda: S.start(n, "off"), danger=True)

    def remove_seat(self, n):
        S.save([s for s in S.load() if s["n"] != n]); self.toast(f"Desktop {n} entfernt.")
        self.before = None; self.refresh()

    def add_seat(self, *_):
        seats = S.load(); n = next(i for i in range(2, 100) if not S.seat(i, seats))
        S.save(sorted(seats + [S.new_seat(n)], key=lambda s: s["n"]))
        self.before = None; self.refresh(); self.toast(f"Desktop {n} angelegt. Jetzt einen Monitor, eine Tastatur und eine Maus dorthin ziehen.")

class App(Adw.Application):
    win = None
    def __init__(self): super().__init__(application_id="local.zweisitzer.Window")
    def do_startup(self):
        Adw.Application.do_startup(self); css = Gtk.CssProvider(); css.load_from_string(CSS)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        hide = Gio.SimpleAction.new("hide", None); hide.connect("activate", lambda *_: self.win and self.win.leave()); self.add_action(hide)
    def do_activate(self):
        if not self.win: self.win = Window(self)
        if self.win.leaving: GLib.source_remove(self.win.leaving); self.win.leaving = 0
        if not self.win.get_visible(): self.win.refresh()
        self.win.present()

if __name__ == "__main__": sys.exit(App().run(sys.argv))
