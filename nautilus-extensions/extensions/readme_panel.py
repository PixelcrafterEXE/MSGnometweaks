"""Show a folder's README.md next to (or above) its files, like on GitHub.

The extension API has no place for this, so the file list inside each tab
(NautilusFilesView) is wrapped in a Gtk.Paned. Relies on Files internals; if
they change, the panel simply doesn't appear.

All file access is asynchronous, so slow network mounts don't block Files.
Images from the internet are not loaded: opening a folder must not contact
anyone. Needs python-mistune, without it the plain text is shown.
"""
import json
import os
import re
import weakref
from html.parser import HTMLParser

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw  # noqa: E402  the file list is an AdwBin, too
from gi.repository import Gdk, GdkPixbuf, Gio, GLib, GObject, Gtk, Nautilus, Pango  # noqa: E402

try:
    import mistune
except ImportError:
    mistune = None

README = re.compile(r"readme\.(md|markdown)$", re.IGNORECASE)
CONFIG = os.path.join(GLib.get_user_config_dir(), "nautilus-readme-panel.json")
MAX_README = 512 * 1024
MAX_IMAGE = 10 * 1024 * 1024
MAX_BLOCKS = 1500
MIN_FRACTION, MAX_FRACTION = 0.1, 0.9
MIN_SIZE = {"side": 160, "top": 90}  # pixels; dragged below that, it hides
SLIDE = 250  # milliseconds to hide or show it
SHORTCUT = "<Shift>F9"  # F9 is the sidebar

CSS = """
.readme-panel { background-color: @view_bg_color; color: @view_fg_color; }
.readme-bar { padding: 4px 6px 4px 14px; }
.readme-tab { padding: 0; min-width: 20px; min-height: 22px; border-radius: 0; font-weight: normal; }
.readme-tab.side { border-left: 1px solid alpha(currentColor, 0.15); }
.readme-tab.top { border-bottom: 1px solid alpha(currentColor, 0.15); }
.readme-body { padding: 6px 18px 24px 18px; }
.readme-code { padding: 10px 12px; border-radius: 8px; background-color: alpha(currentColor, 0.07); }
.readme-quote { padding-left: 12px; border-left: 3px solid alpha(currentColor, 0.25); }
.readme-table { border: 1px solid alpha(currentColor, 0.15); border-radius: 6px; }
.readme-table > label { padding: 6px 10px; }
.readme-table > label.head { font-weight: bold; background-color: alpha(currentColor, 0.07); }
"""


def _log(message):
    print("readme_panel:", message, flush=True)


# -- settings, shared by all tabs ---------------------------------------------


class Settings:
    def __init__(self):
        self.position = "side"  # or "top"
        self.visible = True
        self.fraction = {"side": 0.5, "top": 0.5}
        self._timer = 0
        try:
            with open(CONFIG) as fh:
                data = json.load(fh)
            if data.get("position") in ("side", "top"):
                self.position = data["position"]
            self.visible = bool(data.get("visible", True))
            for key in self.fraction:
                value = float(data.get("fraction", {}).get(key, 0.5))
                self.fraction[key] = min(max(value, MIN_FRACTION), MAX_FRACTION)
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError, AttributeError) as error:
            _log(f"settings ignored: {error}")

    def save(self):
        if not self._timer:
            self._timer = GLib.timeout_add(500, self._write)

    def _write(self):
        self._timer = 0
        try:
            os.makedirs(os.path.dirname(CONFIG), exist_ok=True)
            with open(CONFIG, "w") as fh:
                json.dump({"position": self.position, "visible": self.visible,
                           "fraction": self.fraction}, fh, indent=2)
        except OSError as error:
            _log(f"settings not saved: {error}")
        return False


settings = Settings()
panels = weakref.WeakSet()


# -- Markdown to widgets --------------------------------------------------------


def _slug(text):
    """The anchor GitHub gives a heading"""
    return re.sub(r"[^\w\- ]", "", text.strip().lower()).replace(" ", "-")


def _plain(tokens):
    out = []
    for token in tokens or []:
        if "children" in token:
            out.append(_plain(token["children"]))
        elif token["type"] in ("linebreak", "softbreak"):
            out.append(" ")
        elif token["type"] != "inline_html":
            out.append(token.get("raw", ""))
    return "".join(out)


class _Html(HTMLParser):
    """The bits of HTML that READMEs commonly use, as inline pieces"""

    TAGS = {"b": "b", "strong": "b", "i": "i", "em": "i", "code": "tt", "kbd": "tt",
            "s": "s", "del": "s", "sub": "sub", "sup": "sup", "u": "u"}
    BREAKS = {"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6",
              "summary", "details", "table", "ul", "ol"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.pieces = []  # ("text", markup) or ("image", src, alt)
        self.open = []
        self.skip = 0

    def _text(self, markup):
        self.pieces.append(("text", markup))

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ("script", "style"):
            self.skip += 1
        elif tag == "img":
            self.pieces.append(("image", attrs.get("src") or "", attrs.get("alt") or ""))
        elif tag == "a" and attrs.get("href"):
            self.open.append(("a", "a"))
            self._text(f'<a href="{GLib.markup_escape_text(attrs["href"])}">')
        elif tag in self.TAGS:
            self.open.append((tag, self.TAGS[tag]))
            self._text(f"<{self.TAGS[tag]}>")
        elif tag in self.BREAKS:
            self._text("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.skip = max(0, self.skip - 1)
        elif self.open and self.open[-1][0] == tag:
            self._text(f"</{self.open.pop()[1]}>")
        elif tag in self.BREAKS and tag != "br":
            self._text("\n")

    def handle_data(self, data):
        if not self.skip:
            self._text(GLib.markup_escape_text(re.sub(r"\s+", " ", data)))

    @classmethod
    def parse(cls, html):
        parser = cls()
        parser.feed(html)
        parser.close()
        while parser.open:
            parser._text(f"</{parser.open.pop()[1]}>")
        return parser.pieces


class Renderer:
    def __init__(self, folder, on_link, cancellable):
        self.folder = folder
        self.on_link = on_link
        self.cancellable = cancellable
        self.anchors = {}
        self.blocks = 0

    def render(self, text):
        text = re.sub(r"\A---\n.*?\n---\n", "", text, count=1, flags=re.DOTALL)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        box.add_css_class("readme-body")
        if mistune is None:
            box.append(self._label(GLib.markup_escape_text(text)))
            return box
        parse = mistune.create_markdown(
            renderer=None, plugins=["table", "strikethrough", "task_lists", "url"])
        self._fill(box, parse(text))
        if self.blocks > MAX_BLOCKS:
            note = self._label("<i>This README is very long, the rest is not shown.</i>")
            note.add_css_class("dim-label")
            box.append(note)
        return box

    # blocks

    def _fill(self, box, tokens):
        for token in tokens or []:
            self.blocks += 1
            if self.blocks > MAX_BLOCKS:
                return
            method = getattr(self, "_b_" + token["type"], None)
            if method:
                method(box, token)
            elif "children" in token:
                self._inline(box, token["children"])
            elif token.get("raw", "").strip():
                box.append(self._label(GLib.markup_escape_text(token["raw"])))

    def _b_blank_line(self, box, token):
        pass

    def _b_paragraph(self, box, token):
        self._inline(box, token["children"])

    _b_block_text = _b_paragraph

    def _b_heading(self, box, token):
        level = token["attrs"]["level"]
        css = {1: "title-1", 2: "title-2", 3: "title-3"}.get(level, "title-4")
        first = self._inline(box, token["children"], css)
        if first is not None:
            if box.get_first_child() is not first:
                first.set_margin_top(10 if level < 3 else 4)
            slug = base = _slug(_plain(token["children"]))
            number = 0
            while slug in self.anchors:
                number += 1
                slug = f"{base}-{number}"
            self.anchors[slug] = first

    def _b_thematic_break(self, box, token):
        box.append(Gtk.Separator())

    def _b_block_code(self, box, token):
        label = Gtk.Label(label=token["raw"].rstrip("\n"), xalign=0, yalign=0, selectable=True)
        label.add_css_class("monospace")
        box.append(self._sideways(label, "readme-code"))

    def _b_block_quote(self, box, token):
        quote = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        quote.add_css_class("readme-quote")
        self._fill(quote, token["children"])
        box.append(quote)

    def _b_block_html(self, box, token):
        self._add_pieces(box, _Html.parse(token["raw"]))

    def _b_list(self, box, token):
        attrs = token.get("attrs", {})
        rows = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        number = attrs.get("start") or 1
        for item in token["children"]:
            if item["type"] == "task_list_item":
                mark = "☑" if item["attrs"]["checked"] else "☐"
            elif attrs.get("ordered"):
                mark = f"{number}."
                number += 1
            else:
                mark = "•"
            row = Gtk.Box(spacing=8)
            row.append(Gtk.Label(label=mark, xalign=1, yalign=0, width_chars=2))
            content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4, hexpand=True)
            self._fill(content, item["children"])
            row.append(content)
            rows.append(row)
        box.append(rows)

    def _b_table(self, box, token):
        grid = Gtk.Grid()
        grid.add_css_class("readme-table")
        y = 0
        for part in token["children"]:
            head = part["type"] == "table_head"
            for row in [part] if head else part["children"]:
                for x, cell in enumerate(row["children"]):
                    markup = "".join(p[1] if p[0] == "text" else GLib.markup_escape_text(p[2])
                                     for p in self._pieces(cell["children"]))
                    label = self._label(markup)
                    # a fixed width, otherwise the table reserves height for the narrowest one
                    longest = max(map(len, label.get_text().split("\n")))
                    label.set_width_chars(min(longest, 45))
                    label.set_max_width_chars(45)
                    label.set_hexpand(True)
                    align = cell.get("attrs", {}).get("align")
                    label.set_xalign({"center": 0.5, "right": 1}.get(align, 0))
                    if head:
                        label.add_css_class("head")
                    grid.attach(label, x, y, 1, 1)
                y += 1
        box.append(self._sideways(grid))

    def _sideways(self, child, css=None):
        """Too wide things scroll on their own"""
        scroll = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.AUTOMATIC,
                                    vscrollbar_policy=Gtk.PolicyType.NEVER,
                                    propagate_natural_height=True)
        scroll.set_child(child)
        if css:
            scroll.add_css_class(css)
        return scroll

    # text inside of blocks

    def _pieces(self, tokens):
        out = []
        html = ""
        for token in tokens or []:
            kind = token["type"]
            if kind == "inline_html":
                # tags come one by one, collect them with the text in between
                html += token["raw"]
                continue
            if html:
                if kind == "text":
                    html += GLib.markup_escape_text(token["raw"])
                    continue
                out += _Html.parse(html)
                html = ""
            out += self._piece(kind, token)
        return out + (_Html.parse(html) if html else [])

    def _piece(self, kind, token):
        if kind == "text":
            return [("text", GLib.markup_escape_text(token["raw"]))]
        if kind == "codespan":
            return [("text", f"<tt>{GLib.markup_escape_text(token['raw'])}</tt>")]
        if kind == "linebreak":
            return [("text", "\n")]
        if kind == "softbreak":
            return [("text", " ")]
        if kind == "image":
            return [("image", token["attrs"]["url"], _plain(token["children"]))]
        inner = self._pieces(token.get("children"))
        tag = {"strong": "b", "emphasis": "i", "strikethrough": "s"}.get(kind)
        if kind == "link":
            # an image can't be inside of a label: use its description
            text = "".join(p[1] if p[0] == "text" else GLib.markup_escape_text(p[2] or "image")
                           for p in inner)
            text = re.sub(r"</?a\b[^>]*>", "", text)
            return [("text", f'<a href="{GLib.markup_escape_text(token["attrs"]["url"])}">{text}</a>')]
        if tag:
            if any(p[0] == "image" for p in inner):
                return inner
            return [("text", f"<{tag}>" + "".join(p[1] for p in inner) + f"</{tag}>")]
        return inner or [("text", GLib.markup_escape_text(token.get("raw", "")))]

    def _inline(self, box, tokens, css=None):
        return self._add_pieces(box, self._pieces(tokens), css)

    def _add_pieces(self, box, pieces, css=None):
        """Text becomes labels, images go between them. Returns the first widget."""
        first = None
        markup = ""
        for piece in pieces + [("end",)]:
            if piece[0] == "text":
                markup += piece[1]
                continue
            image = self._image(piece[1], piece[2]) if piece[0] == "image" else None
            if piece[0] == "image" and image is None:
                markup += self._image_link(piece[1], piece[2])
                continue
            text = re.sub(r" *\n *", "\n", re.sub(r"\n\s*\n\s*", "\n\n", markup)).strip()
            # a tag that is still open goes on after the image
            open_tags = []
            for tag in re.finditer(r"<(/?)(\w+)[^>]*>", text):
                if not tag[1]:
                    open_tags.append(tag)
                elif open_tags:
                    open_tags.pop()
            text += "".join(f"</{tag[2]}>" for tag in reversed(open_tags))
            if not re.sub(r"<[^>]+>", "", text).strip():
                text = ""
            markup = "".join(tag[0] for tag in open_tags)
            for widget in (self._label(text, css) if text else None, image):
                if widget is not None:
                    box.append(widget)
                    first = first or widget
        return first

    def _label(self, markup, css=None):
        label = Gtk.Label(xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, selectable=True)
        try:
            # Pango does not know links, GTK adds them
            Pango.parse_markup(re.sub(r"</?a\b[^>]*>", "", markup), -1, "\0")
            label.set_markup(markup)
        except GLib.Error:
            label.set_text(re.sub(r"<[^>]+>", "", markup))
        if css:
            label.add_css_class(css)
        label.connect("activate-link", lambda _l, uri: self.on_link(uri))
        return label

    # images

    def _image_link(self, src, alt):
        text = GLib.markup_escape_text(alt or "image")
        if re.match(r"https?:", src):
            return f'<a href="{GLib.markup_escape_text(src)}">{text}</a> '
        return text + " "

    def _image(self, src, alt):
        if not src or re.match(r"[a-zA-Z][\w+.-]*:|//", src):
            return None
        path = GLib.uri_unescape_string(re.split(r"[?#]", src)[0], None)
        if not path or path.startswith("/"):
            return None
        picture = Gtk.Picture(can_shrink=True, content_fit=Gtk.ContentFit.SCALE_DOWN,
                              halign=Gtk.Align.START, alternative_text=alt)
        if alt:
            picture.set_tooltip_text(alt)
        self.folder.resolve_relative_path(path).query_info_async(
            "standard::size,standard::type", Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW,
            self.cancellable, self._image_info, picture)
        return picture

    def _image_info(self, file, result, picture):
        try:
            info = file.query_info_finish(result)
            if info.get_file_type() == Gio.FileType.REGULAR and info.get_size() <= MAX_IMAGE:
                file.load_bytes_async(self.cancellable, self._image_loaded, picture)
        except GLib.Error:
            pass  # missing image

    def _image_loaded(self, file, result, picture):
        try:
            data, _etag = file.load_bytes_finish(result)
        except GLib.Error:
            return
        head = data.get_data()[:12]
        if head[:4] == b"GIF8" or head[8:] == b"WEBP":
            try:
                stream = Gio.MemoryInputStream.new_from_bytes(data)
                animation = GdkPixbuf.PixbufAnimation.new_from_stream(stream, None)
                if not animation.is_static_image():
                    _Player(picture, animation)
                    return
            except GLib.Error:
                pass  # try it as a still image
        try:
            texture = Gdk.Texture.new_from_bytes(data)
        except GLib.Error:
            try:  # for example SVG
                stream = Gio.MemoryInputStream.new_from_bytes(data)
                texture = Gdk.Texture.new_for_pixbuf(GdkPixbuf.Pixbuf.new_from_stream(stream, None))
            except GLib.Error as error:
                _log(f"{file.get_basename()}: {error.message}")
                return
        picture.set_paintable(texture)


class _Player:
    """Plays an animated image, only while it can be seen"""

    def __init__(self, picture, animation):
        self.frames = animation.get_iter(None)
        self.timer = 0
        self._draw(picture)
        # the picture owns the player (through its signals), not the reverse
        self.picture = picture.weak_ref()
        picture.connect("map", self._on_map)
        picture.connect("unmap", self._on_unmap)
        if picture.get_mapped():
            self._on_map(picture)

    def _draw(self, picture):
        # a copy: the next frame is drawn into the same memory
        picture.set_paintable(Gdk.Texture.new_for_pixbuf(self.frames.get_pixbuf().copy()))

    def _on_map(self, _picture):
        if not self.timer:
            self._wait()

    def _on_unmap(self, _picture):
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = 0

    def _wait(self):
        delay = self.frames.get_delay_time()  # -1: the last frame stays
        self.timer = GLib.timeout_add(max(delay, 20), self._on_time) if delay >= 0 else 0

    def _on_time(self):
        self.timer = 0
        picture = self.picture()
        if picture is None or not picture.get_mapped():
            return False
        if self._is_visible(picture):
            if self.frames.advance(None):
                self._draw(picture)
            self._wait()
        else:
            self.timer = GLib.timeout_add(300, self._on_time)
        return False

    @staticmethod
    def _is_visible(picture):
        window = picture.get_root()
        if not picture.get_settings().get_property("gtk-enable-animations") or window.is_suspended():
            return False
        scroller = picture.get_ancestor(Gtk.ScrolledWindow)
        if scroller is None:
            return True
        found, bounds = picture.compute_bounds(scroller)
        return not found or (bounds.get_y() < scroller.get_height()
                             and bounds.get_y() + bounds.get_height() > 0)


# -- the panel ------------------------------------------------------------------


def _button(icon, tooltip, callback):
    button = Gtk.Button(icon_name=icon, tooltip_text=tooltip, focus_on_click=False)
    button.add_css_class("flat")
    button.connect("clicked", lambda _b: callback())
    return button


def _find(widget, type_name):
    child = widget.get_first_child()
    while child is not None:
        if child.__gtype__.name == type_name:
            return child
        found = _find(child, type_name)
        if found is not None:
            return found
        child = child.get_next_sibling()
    return None


class Panel:
    """One per tab. The tab owns it (through its signals), not the reverse."""

    def __init__(self, slot):
        # not weakref.ref: Python wrappers of GObjects come and go
        self.slot = slot.weak_ref()
        self.folder = None
        self.readme = None
        self.monitor = None
        self.cancellable = None
        self.timer = 0
        self.settle_timer = 0
        self.last_max = 0
        self.placing = False
        self.outer = None
        self.paned = None
        self.files = None
        self.renderer = None

        self.title = Gtk.Label(xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END)
        self.title.add_css_class("heading")
        self.turn = _button("view-dual-symbolic", "", self._on_turn)
        bar = Gtk.Box(spacing=2)
        bar.add_css_class("readme-bar")
        bar.append(self.title)
        bar.append(_button("document-open-symbolic", "Open README", self._on_open))
        bar.append(self.turn)
        bar.append(_button("window-close-symbolic",
                           "Hide (Shift+F9)",
                           lambda: set_visible(False)))
        self.viewport = Gtk.Viewport(vscroll_policy=Gtk.ScrollablePolicy.NATURAL)
        self.scroll = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER, vexpand=True)
        self.scroll.set_child(self.viewport)
        self.box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, visible=False)
        self.box.add_css_class("readme-panel")
        self.box.append(bar)
        self.box.append(self.scroll)
        # stays at the edge while the panel is hidden
        self.tab_icon = Gtk.Image()
        self.tab_label = Gtk.Label()
        inside = Gtk.Box(spacing=6, halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER)
        inside.append(self.tab_icon)
        inside.append(self.tab_label)
        self.tab = Gtk.Button(child=inside, focus_on_click=False,
                              tooltip_text="Show README (Shift+F9)")
        self.tab.add_css_class("flat")
        self.tab.add_css_class("readme-tab")
        self.tab.connect("clicked", lambda _b: set_visible(True))
        self.edge = Gtk.Revealer(child=self.tab, visible=False)
        self.animation = None
        self.value = 0  # while it slides: 0 is hidden, 1 the remembered size

        slot.connect("notify::location", lambda *_: self.update())
        slot.connect("notify::loading", lambda *_: self.update())
        slot.connect("notify::search-visible", lambda *_: self.refresh())
        slot.weak_ref(self._gone)
        panels.add(self)
        self.update()

    # following the tab

    def update(self):
        slot = self.slot()
        if slot is None:
            return
        self._wrap(slot)
        folder = slot.get_property("location")
        if folder is not None and self.folder is not None and folder.equal(self.folder):
            return
        self._stop()
        self.folder = folder
        self._show(None)
        if folder is None or not folder.get_path():
            return
        try:
            self.monitor = folder.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, None)
            self.monitor.connect("changed", self._on_changed)
        except GLib.Error:
            self.monitor = None  # not every mount can do that
        self._search()

    def _gone(self, *_args):
        """The tab was closed: let go of everything"""
        self._stop()
        panels.discard(self)
        self.viewport.set_child(None)
        self.outer = self.paned = self.files = self.renderer = None

    def _stop(self):
        self._stop_sliding()
        if self.cancellable:
            self.cancellable.cancel()
            self.cancellable = None
        if self.monitor:
            self.monitor.cancel()
            self.monitor = None
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = 0
        if self.settle_timer:
            GLib.source_remove(self.settle_timer)
            self.settle_timer = 0

    def _wrap(self, slot):
        """Put the split around the file list"""
        view = _find(slot, "NautilusFilesView")
        if view is None or view.get_child() is None:
            return
        if self.outer is not None and view.get_child() is self.outer:
            return
        self._stop_sliding()
        if self.paned is not None:  # Files made a new list
            self.paned.set_start_child(None)
            self.paned.set_end_child(None)
            self.outer.remove(self.edge)
        files = view.get_child()
        view.set_child(None)
        self.files = files
        self.paned = Gtk.Paned(wide_handle=True, hexpand=True, vexpand=True)
        self.paned.connect("notify::max-position", self._on_max)
        self.paned.connect("notify::position", self._on_position)
        self.outer = Gtk.Box()
        self.outer.append(self.paned)
        self.outer.append(self.edge)
        view.set_child(self.outer)
        self.arrange()

    def arrange(self):
        """README on the right or on top"""
        if self.paned is None:
            return
        self._stop_sliding()
        side = settings.position == "side"
        self.paned.set_start_child(None)
        self.paned.set_end_child(None)
        self.last_max = 0
        self.paned.set_orientation(Gtk.Orientation.HORIZONTAL if side else Gtk.Orientation.VERTICAL)
        self.paned.set_start_child(self.files if side else self.box)
        self.paned.set_end_child(self.box if side else self.files)
        # the files keep their minimum size, the README can be pushed to the edge
        self.paned.set_shrink_start_child(not side)
        self.paned.set_shrink_end_child(side)
        self._set_minimum(MIN_SIZE[settings.position])
        self.edge.set_transition_type(Gtk.RevealerTransitionType.SLIDE_LEFT if side
                                      else Gtk.RevealerTransitionType.SLIDE_DOWN)
        self.outer.set_orientation(Gtk.Orientation.HORIZONTAL if side else Gtk.Orientation.VERTICAL)
        self.outer.reorder_child_after(self.edge, self.paned if side else None)
        self.tab.remove_css_class("top" if side else "side")
        self.tab.add_css_class("side" if side else "top")
        self.tab_icon.set_from_icon_name("pan-start-symbolic" if side else "pan-down-symbolic")
        self.tab_label.set_visible(not side)
        self.turn.set_tooltip_text("Show above the files" if side else "Show beside the files")
        self.refresh()

    # size: remember the share of the README, not pixels

    def _on_max(self, paned, _pspec):
        size = paned.get_property("max-position")
        if not self.box.get_visible() or size <= 0 or size > 100000:
            return
        self.last_max = size
        length = self._get_length()
        share = settings.fraction[settings.position] * (self.value if self.animation else 1)
        self.placing = True
        paned.set_position(round(length * ((1 - share) if settings.position == "side" else share)))
        self.placing = False

    def _on_position(self, paned, _pspec):
        if (self.placing or self.animation or not self.box.get_visible() or not self.last_max
                or paned.get_property("max-position") != self.last_max):
            return
        length = self._get_length()
        if length <= 0:
            return
        share = paned.get_position() / length
        if settings.position == "side":
            share = 1 - share
        # wait for the end of the drag: only then it is a size, or hidden
        if self.settle_timer:
            GLib.source_remove(self.settle_timer)
        self.settle_timer = GLib.timeout_add(250, self._settle, share, share * length)

    def _settle(self, share, size):
        self.settle_timer = 0
        if size < MIN_SIZE[settings.position]:
            set_visible(False)  # dragged to the edge, the size before that is kept
        else:
            settings.fraction[settings.position] = min(max(share, MIN_FRACTION), MAX_FRACTION)
            settings.save()
        return False

    # finding and reading the README

    def _on_changed(self, _monitor, file, other, _event):
        if any(f is not None and README.match(f.get_basename() or "") for f in (file, other)):
            if self.timer:
                GLib.source_remove(self.timer)
            self.timer = GLib.timeout_add(300, self._search)

    def _search(self):
        self.timer = 0
        if self.cancellable:
            self.cancellable.cancel()
        self.cancellable = Gio.Cancellable()
        self.folder.enumerate_children_async(
            "standard::name,standard::type,standard::size", Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW, self.cancellable, self._on_enumerate, (self.cancellable, []))
        return False

    def _on_enumerate(self, folder, result, data):
        try:
            children = folder.enumerate_children_finish(result)
        except GLib.Error:
            return
        children.next_files_async(200, GLib.PRIORITY_LOW, data[0], self._on_files, data)

    def _on_files(self, children, result, data):
        cancellable, found = data
        try:
            infos = children.next_files_finish(result)
        except GLib.Error:
            return
        found += [i for i in infos if README.match(i.get_name())
                  and i.get_file_type() == Gio.FileType.REGULAR]
        if infos:
            children.next_files_async(200, GLib.PRIORITY_LOW, cancellable, self._on_files, data)
            return
        children.close_async(GLib.PRIORITY_LOW, None, None)
        if cancellable.is_cancelled():
            return
        if not found:
            self._show(None)
            return
        info = min(found, key=lambda i: (not i.get_name().lower().endswith(".md"), i.get_name()))
        readme = self.folder.get_child(info.get_name())
        if info.get_size() > MAX_README:
            self._show(readme, "This README is too large to show here.")
            return
        readme.load_contents_async(cancellable, self._on_text)

    def _on_text(self, readme, result):
        try:
            _ok, data, _etag = readme.load_contents_finish(result)
        except GLib.Error as error:
            if not error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED):
                self._show(None)
            return
        self._show(readme, bytes(data).decode("utf-8", "replace").replace("\r\n", "\n"))

    def _show(self, readme, text=""):
        same = self.readme is not None and readme is not None and readme.equal(self.readme)
        offset = self.scroll.get_vadjustment().get_value() if same else 0
        self.readme = readme if text.strip() else None
        if self.readme is None:
            self.viewport.set_child(None)
            self.refresh()
            return
        self.title.set_text(readme.get_basename())
        self.tab_label.set_text(readme.get_basename())
        self.renderer = Renderer(self.folder, self._on_link, self.cancellable)
        try:
            body = self.renderer.render(text)
        except Exception as error:  # whatever is in there, show the text
            _log(f"{readme.get_path()}: {error!r}")
            body = Gtk.Label(label=text, xalign=0, yalign=0, wrap=True, selectable=True)
            body.add_css_class("readme-body")
        self.viewport.set_child(body)
        self.refresh()
        GLib.timeout_add(60, self._scroll_to, offset)

    def _scroll_to(self, offset):
        self.scroll.get_vadjustment().set_value(offset)
        return False

    def refresh(self, slide=False):
        slot = self.slot()
        searching = slot is not None and slot.get_property("search-visible")
        available = self.readme is not None and not searching
        show = settings.visible and available
        slide = slide and available and self.paned is not None and self.paned.get_mapped()
        value = self._get_value()
        self._stop_sliding()
        self.edge.set_transition_duration(SLIDE if slide else 0)
        self.edge.set_visible(available)
        self.edge.set_reveal_child(not settings.visible)
        if show and not self.box.get_visible():
            self.last_max = 0
        if slide:
            self._slide(value, 1 if show else 0)
        else:
            self.box.set_visible(show)
        if show and self.paned is not None:
            GLib.timeout_add(50, self._place)

    # sliding in and out

    def _get_length(self):
        return self.paned.get_width() if settings.position == "side" else self.paned.get_height()

    def _get_value(self):
        if self.animation:
            return self.value
        if self.paned is None or not self.box.get_visible() or self._get_length() <= 0:
            return 0
        share = self.paned.get_position() / self._get_length()
        return (1 - share if settings.position == "side" else share) / settings.fraction[settings.position]

    def _set_minimum(self, size):
        side = settings.position == "side"
        self.box.set_size_request(size if side else -1, -1 if side else size)

    def _slide(self, start, end):
        # it keeps its size and moves over the edge, instead of wrapping its text again and again
        size = round(self._get_length() * settings.fraction[settings.position])
        if start > 0:
            size = self.box.get_width() if settings.position == "side" else self.box.get_height()
        self._set_minimum(max(size, MIN_SIZE[settings.position]))
        self.value = start
        self.animation = Adw.TimedAnimation.new(
            self.paned, start, end, SLIDE, Adw.CallbackAnimationTarget.new(self._on_slide))
        self.animation.set_easing(Adw.Easing.EASE_OUT_CUBIC)
        self.animation.connect("done", self._on_slid, end)
        self.box.set_visible(True)
        self._on_slide(start)
        self.animation.play()  # at once at the end if animations are turned off

    def _on_slide(self, value, *_args):
        if self.animation:
            self.value = value
            self._on_max(self.paned, None)

    def _on_slid(self, animation, end):
        if animation is self.animation:
            self._stop_sliding()
            if end == 0:
                self.box.set_visible(False)
            else:
                self._on_max(self.paned, None)

    def _stop_sliding(self):
        if self.animation:
            animation, self.animation = self.animation, None
            animation.pause()
            self._set_minimum(MIN_SIZE[settings.position])

    def _place(self):
        """Back to the remembered size, also after it was dragged to the edge"""
        # the edge tab may have gone in the meantime
        if self.paned is not None and not self.animation:
            self._on_max(self.paned, None)
        return False

    # buttons and links

    def _on_turn(self):
        settings.position = "top" if settings.position == "side" else "side"
        settings.save()
        for panel in list(panels):
            panel.arrange()
            panel.box.set_visible(False)
            panel.refresh(slide=True)

    def _launch(self, uri):
        root = self.box.get_root()
        Gtk.UriLauncher.new(uri).launch(root if isinstance(root, Gtk.Window) else None, None, None)

    def _on_open(self):
        if self.readme is not None:
            root = self.box.get_root()
            Gtk.FileLauncher.new(self.readme).launch(root, None, None)

    def _on_link(self, uri):
        if uri.startswith("#"):
            target = self.renderer.anchors.get(GLib.uri_unescape_string(uri[1:], None) or "")
            if target is not None:
                ok, point = target.compute_point(self.viewport.get_child(), _origin())
                if ok:
                    self._scroll_to(point.y)
        elif re.match(r"(https?|mailto):", uri, re.IGNORECASE):
            self._launch(uri)
        elif not re.match(r"[a-zA-Z][\w+.-]*:|/", uri):
            path = GLib.uri_unescape_string(re.split(r"[?#]", uri)[0], None)
            if path:
                target = self.folder.resolve_relative_path(path)
                Gtk.FileLauncher.new(target).launch(self.box.get_root(), None, None)
        return True


def _origin():
    gi.require_version("Graphene", "1.0")
    from gi.repository import Graphene
    return Graphene.Point().init(0, 0)


def set_visible(visible):
    settings.visible = visible
    settings.save()
    for panel in list(panels):
        panel.refresh(slide=True)


# -- hooking into Files -----------------------------------------------------------


def _attach(window, *_args):
    slot = window.get_property("active-slot")
    if slot is not None and not hasattr(slot, "readme_panel_attached"):
        slot.readme_panel_attached = True
        try:
            Panel(slot)
        except Exception as error:  # Files must work in any case
            _log(repr(error))


def _on_shortcut(*_args):
    set_visible(not settings.visible)
    return True


def _add_to(window):
    # not in file dialogs, they have another type
    if window.__gtype__.name == "NautilusWindow" and not hasattr(window, "readme_panel_hooked"):
        window.readme_panel_hooked = True
        window.connect("notify::active-slot", _attach)
        keys = Gtk.ShortcutController(propagation_phase=Gtk.PropagationPhase.CAPTURE)
        keys.add_shortcut(Gtk.Shortcut.new(
            Gtk.ShortcutTrigger.parse_string(SHORTCUT), Gtk.CallbackAction.new(_on_shortcut)))
        window.add_controller(keys)
        _attach(window)
    return False


def _start():
    app = Gtk.Application.get_default()
    display = Gdk.Display.get_default()
    if app is None or display is None:
        return True  # not ready yet, try again
    provider = Gtk.CssProvider()
    provider.load_from_string(CSS)
    Gtk.StyleContext.add_provider_for_display(
        display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    app.connect("window-added", lambda _a, window: GLib.idle_add(_add_to, window))
    for window in app.get_windows():
        _add_to(window)
    return False


class ReadmePanel(GObject.GObject, Nautilus.MenuProvider):
    """Files only loads classes that provide something. This one adds no entries."""

    def __init__(self):
        super().__init__()
        GLib.timeout_add(100, _start)

    def get_file_items(self, *_args):
        return []

    def get_background_items(self, *_args):
        return []
