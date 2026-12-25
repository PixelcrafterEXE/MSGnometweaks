"""Made by Tiling Shell, for Files.

Swipe sideways with two fingers to go back, like in a browser: it works where there
is nothing to scroll in that direction.

New tabs, e.g. from a middle click, become windows, which Tiling Shell shows as tabs.
Files hides its own tab bar in narrow windows: its tabs would be invisible there.
"""
import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gdk, GLib, GObject, Gtk, Nautilus  # noqa: E402

THRESHOLD = 100  # how far to swipe, in pixels
DECIDE = 12  # it is a swipe or a scroll after this many pixels
ARROW = 44
BACK, FORWARD = "slot.back", "slot.forward"

CSS = b"""
.tilingshell-swipe {
    border-radius: 9999px;
    background-color: alpha(black, 0.55);
    color: white;
    min-width: 44px;
    min-height: 44px;
}
.tilingshell-swipe.ready { background-color: @accent_bg_color; }
"""


def _find_button(widget, action):
    if isinstance(widget, Gtk.Actionable) and widget.get_action_name() == action:
        return widget
    child = widget.get_first_child()
    while child:
        found = _find_button(child, action)
        if found:
            return found
        child = child.get_next_sibling()
    return None


class Swipe:
    def __init__(self, window):
        self.window = window
        self.arrow = None
        self._reset()
        scroll = Gtk.EventControllerScroll.new(
            Gtk.EventControllerScrollFlags.BOTH_AXES
        )
        scroll.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        scroll.connect("scroll-begin", lambda _c: self._reset())
        scroll.connect("scroll", self._on_scroll)
        scroll.connect("scroll-end", lambda _c: self._on_end())
        motion = Gtk.EventControllerMotion.new()
        motion.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        motion.connect("motion", self._on_motion)
        window.add_controller(scroll)
        window.add_controller(motion)

    def _reset(self):
        self.x = self.y = 0
        self.state = "unknown"
        self._hide_arrow()

    def _on_motion(self, _controller, x, y):
        self.pointer = (x, y)

    def _can_scroll(self, dx):
        """Something below the pointer can move in that direction"""
        x, y = getattr(self, "pointer", (0, 0))
        widget = self.window.pick(x, y, Gtk.PickFlags.DEFAULT)
        while widget:
            if isinstance(widget, Gtk.ScrolledWindow):
                adj = widget.get_hadjustment()
                last = adj.get_upper() - adj.get_page_size()
                if dx < 0 and adj.get_value() > adj.get_lower() + 1:
                    return True
                if dx > 0 and adj.get_value() < last - 1:
                    return True
            widget = widget.get_parent()
        return False

    def _on_scroll(self, controller, dx, dy):
        # only fingers on a touchpad, not a wheel
        if controller.get_unit() != Gdk.ScrollUnit.SURFACE:
            return False
        if self.state == "scroll":
            return False
        self.x += dx
        self.y += dy
        if self.state == "unknown":
            if max(abs(self.x), abs(self.y)) < DECIDE:
                return False
            action = BACK if self.x < 0 else FORWARD
            button = _find_button(self.window, action)
            if (
                abs(self.x) < 2 * abs(self.y)
                or self._can_scroll(self.x)
                or button is None
                or not button.is_sensitive()
            ):
                self.state = "scroll"
                return False
            self.state = "swipe"
            self.action = action
        self._show_arrow()
        return True

    def _progress(self):
        moved = -self.x if self.action == BACK else self.x
        return min(max(moved / THRESHOLD, 0), 1)

    def _on_end(self):
        done = self.state == "swipe" and self._progress() >= 1
        self._reset()
        if done:
            self.window.activate_action(self.action, None)

    def _get_overlay(self):
        """Files has no place to draw on: put one around its content"""
        if not isinstance(self.window, Adw.ApplicationWindow):
            return None
        content = self.window.get_content()
        if isinstance(content, Gtk.Overlay) and content.has_css_class(
            "tilingshell-overlay"
        ):
            return content
        return None

    def install_overlay(self):
        if not isinstance(self.window, Adw.ApplicationWindow):
            return
        if self._get_overlay():
            return
        content = self.window.get_content()
        overlay = Gtk.Overlay()
        overlay.add_css_class("tilingshell-overlay")
        self.window.set_content(None)
        overlay.set_child(content)
        self.window.set_content(overlay)

    def _show_arrow(self):
        overlay = self._get_overlay()
        if overlay is None:
            return
        is_back = self.action == BACK
        if self.arrow is None:
            name = "go-previous-symbolic" if is_back else "go-next-symbolic"
            self.arrow = Gtk.Image.new_from_icon_name(name)
            self.arrow.add_css_class("tilingshell-swipe")
            self.arrow.set_can_target(False)
            self.arrow.set_valign(Gtk.Align.CENTER)
            self.arrow.set_halign(Gtk.Align.START if is_back else Gtk.Align.END)
            overlay.add_overlay(self.arrow)
        progress = self._progress()
        self.arrow.set_opacity(progress)
        margin = round(ARROW * 0.6 * progress)
        if is_back:
            self.arrow.set_margin_start(margin)
        else:
            self.arrow.set_margin_end(margin)
        if progress >= 1:
            self.arrow.add_css_class("ready")
        else:
            self.arrow.remove_css_class("ready")

    def _hide_arrow(self):
        if self.arrow is None:
            return
        overlay = self.arrow.get_parent()
        if overlay:
            overlay.remove_overlay(self.arrow)
        self.arrow = None


def _find(widget, kind):
    if isinstance(widget, kind):
        return widget
    child = widget.get_first_child()
    while child:
        found = _find(child, kind)
        if found:
            return found
        child = child.get_next_sibling()
    return None


def _move_to_window(view, page):
    """The same as dragging the tab out of the window"""
    if view.get_n_pages() < 2 or page not in list(view.get_pages()):
        return False
    target = view.emit("create-window")
    if target:
        view.transfer_page(page, target, 0)
    return False


def _watch_tabs(window):
    view = _find(window, Adw.TabView)
    if view is None:
        return
    # Files is still busy with the new tab
    view.connect(
        "page-attached",
        lambda v, page, _i: v.get_n_pages() > 1
        and GLib.idle_add(_move_to_window, v, page),
    )


def _add_to(window):
    if type(window).__gtype__.name != "NautilusWindow":
        return
    if hasattr(window, "tilingshell_swipe"):
        return
    window.tilingshell_swipe = Swipe(window)
    window.tilingshell_swipe.install_overlay()
    _watch_tabs(window)


def _start():
    app = Gtk.Application.get_default()
    if app is None:
        return True  # not ready yet, try again
    provider = Gtk.CssProvider()
    provider.load_from_data(CSS)
    Gtk.StyleContext.add_provider_for_display(
        Gdk.Display.get_default(),
        provider,
        Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
    )
    # its content is not there yet when it is added
    app.connect("window-added", lambda _a, w: GLib.idle_add(_add_to, w))
    for window in app.get_windows():
        _add_to(window)
    return False


class TilingShellSwipe(GObject.GObject, Nautilus.MenuProvider):
    def __init__(self):
        super().__init__()
        GLib.timeout_add(100, _start)
