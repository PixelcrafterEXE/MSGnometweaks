#!/usr/bin/env python3
"""Finds the icons of web pages by the titles of the browser windows.

Reads the history and the icons that the browsers keep on this computer. Nothing is
written, and nothing is loaded from the internet. The titles come from the standard
input, so that they are not visible in the list of processes:

    {"size": 32, "pages": [{"browser": "firefox", "title": "Example"}]}

Prints a list with a PNG image (base64) for each page, an empty text if the page has no
icon, or null if there is no such page. The icon has the given
size, and a line in the colors of the browser around its shape.
"""

import base64
import configparser
import json
import math
import os
import sqlite3
import struct
import sys
from pathlib import Path
from urllib.parse import urlsplit

import gi

gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf, Gio, GLib  # noqa: E402

HOME = Path.home()
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME") or HOME / ".config")
FIREFOX = [CONFIG / "mozilla/firefox", HOME / ".mozilla/firefox"]
CHROMIUM = {
    "chromium": CONFIG / "chromium",
    "chrome": CONFIG / "google-chrome",
    "brave": CONFIG / "BraveSoftware/Brave-Browser",
    "vivaldi": CONFIG / "vivaldi",
}
# of the outline, from the bottom left to the top right
COLORS = {
    "firefox": [(255, 189, 47), (255, 90, 54), (184, 51, 225)],
    "chromium": [(138, 180, 248), (26, 115, 232)],
    "chrome": [(251, 188, 5), (52, 168, 83), (66, 133, 244)],
    "brave": [(255, 150, 60), (251, 84, 43)],
    "vivaldi": [(255, 120, 120), (239, 57, 57)],
}
# parts of the icon size: the shell uses the same number, see favicons.ts
OUTLINED = 22 / 16
# for an icon of 16 pixels
GAP = 1
LINE = 1.5
MAX_ICON_BYTES = 1 << 20
WAL_HEADER = 32
FRAME_HEADER = 24


def apply_wal(data, wal):
    """Put the pages of the write-ahead log, up to the last commit, into the database"""
    if len(wal) < WAL_HEADER:
        return
    size = struct.unpack_from(">I", wal, 8)[0]
    if size < 512:
        return
    salts = wal[16:24]
    pages, waiting, count = {}, {}, 0
    step = FRAME_HEADER + size
    for at in range(WAL_HEADER, len(wal) - step + 1, step):
        # what follows is left from before the log was started again
        if wal[at + 8 : at + 16] != salts:
            break
        number, committed = struct.unpack_from(">II", wal, at)
        waiting[number] = at + FRAME_HEADER
        if committed:
            pages.update(waiting)
            waiting.clear()
            count = committed
    if not count:
        return
    if len(data) < count * size:
        data.extend(bytes(count * size - len(data)))
    for number, at in pages.items():
        if number <= count:
            data[(number - 1) * size : number * size] = wal[at : at + size]
    del data[count * size :]


def open_copy(path):
    """
    A copy in memory: a running browser locks its databases, and this must neither
    wait for it nor get in its way.
    """
    # the log first: what is moved into the database meanwhile is then in both
    try:
        wal = Path(f"{path}-wal").read_bytes()
    except OSError:
        wal = b""
    data = bytearray(path.read_bytes())
    apply_wal(data, wal)
    data[18:20] = b"\x01\x01"  # it has no log anymore
    database = sqlite3.connect(":memory:")
    database.deserialize(data)
    database.text_factory = lambda raw: raw.decode("utf-8", "replace")
    return database


def firefox_profiles():
    for root in FIREFOX:
        ini = configparser.ConfigParser(interpolation=None, strict=False)
        try:
            ini.read(root / "profiles.ini", encoding="utf-8")
        except (configparser.Error, UnicodeDecodeError):
            continue
        for name in ini.sections():
            if path := ini[name].get("Path"):
                yield root / path  # an absolute path replaces the root


def firefox_icon(database, url, size):
    found = database.execute(
        """SELECT data FROM moz_icons
           JOIN moz_icons_to_pages ON icon_id = moz_icons.id
           JOIN moz_pages_w_icons ON page_id = moz_pages_w_icons.id
           WHERE page_url = ? AND data IS NOT NULL
           ORDER BY root, width >= ? DESC, abs(width - ?) LIMIT 1""",
        (url, size, size),
    ).fetchone()
    if found:
        return found[0]
    # the icon of the whole site
    parts = urlsplit(url)
    found = database.execute(
        """SELECT data FROM moz_icons
           WHERE root = 1 AND icon_url = ? AND data IS NOT NULL
           ORDER BY width >= ? DESC, abs(width - ?) LIMIT 1""",
        (f"{parts.scheme}://{parts.netloc}/favicon.ico", size, size),
    ).fetchone()
    return found and found[0]


def chromium_icon(database, url, size):
    found = database.execute(
        """SELECT image_data FROM favicon_bitmaps
           JOIN icon_mapping USING (icon_id)
           WHERE page_url = ? AND length(image_data) > 0
           ORDER BY width >= ? DESC, abs(width - ?) LIMIT 1""",
        (url, size, size),
    ).fetchone()
    return found and found[0]


def sources(browser):
    """(history, icons, query, function that finds the icon) of every profile"""
    if browser == "firefox":
        query = """SELECT url, last_visit_date FROM moz_places
                   WHERE title = ? AND last_visit_date IS NOT NULL
                   ORDER BY last_visit_date DESC LIMIT 1"""
        for profile in dict.fromkeys(firefox_profiles()):
            yield profile / "places.sqlite", profile / "favicons.sqlite", query, firefox_icon
    elif root := CHROMIUM.get(browser):
        query = """SELECT url, last_visit_time FROM urls WHERE title = ?
                   ORDER BY last_visit_time DESC LIMIT 1"""
        for history in root.glob("*/History"):
            yield history, history.with_name("Favicons"), query, chromium_icon


def find_icons(browser, titles, size):
    """Title => image. Of several pages with this title, the last one that was visited"""
    pages = {}
    for history, icons, query, find in sources(browser):
        try:
            database = open_copy(history)
            for title in titles:
                found = database.execute(query, (title,)).fetchone()
                if found and (title not in pages or found[1] > pages[title][1]):
                    pages[title] = (found[0], found[1], icons, find)
            database.close()
        except (OSError, sqlite3.Error):
            continue  # not there, or it was being written: the shell asks again
    result, databases = {}, {}
    for title, (url, _time, icons, find) in pages.items():
        try:
            if icons not in databases:
                databases[icons] = open_copy(icons)
            result[title] = find(databases[icons], url, size)
        except (OSError, sqlite3.Error):
            continue  # unknown, which is not the same as none
    return result


def mix(colors, position):
    """The color at this position, from 0 to 1, of a gradient"""
    at = max(0, min(1, position)) * (len(colors) - 1)
    index = min(int(at), len(colors) - 2)
    return [
        a + (b - a) * (at - index) for a, b in zip(colors[index], colors[index + 1])
    ]


def find_outside(alpha, width):
    """The empty pixels around the icon, without the holes in it"""
    outside, waiting = set(), [(0, 0)]
    while waiting:
        x, y = waiting.pop()
        if (x, y) in outside or not (0 <= x < width and 0 <= y < width):
            continue
        if alpha[y * width + x] >= 128:
            continue
        outside.add((x, y))
        waiting += (x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)
    return outside


def add_outline(pixbuf, size, colors):
    """The icon with a line around its shape, on a square of size * OUTLINED"""
    unit = size / 16
    width = round(size * OUTLINED)
    pixels, stride = pixbuf.get_pixels(), pixbuf.get_rowstride()
    left = (width - pixbuf.get_width()) // 2
    top = (width - pixbuf.get_height()) // 2
    result = bytearray(width * width * 4)
    for y in range(pixbuf.get_height()):
        at = ((y + top) * width + left) * 4
        row = pixels[y * stride : y * stride + pixbuf.get_width() * 4]
        result[at : at + len(row)] = row
    alpha = result[3::4]
    outside = find_outside(alpha, width)
    # only the edge of the shape matters for the distance to it
    edge = [
        (x, y, alpha[y * width + x] / 255)
        for y in range(1, width - 1)
        for x in range(1, width - 1)
        if alpha[y * width + x] >= 128
        and not outside.isdisjoint(((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)))
    ]
    if not edge:
        return None
    for x, y in outside:
        # the edge of the icon is smooth: a faint pixel is farther away
        distance = min(math.hypot(x - i, y - j) + 1 - a for i, j, a in edge) - 0.5
        ring = min(distance - GAP * unit, (GAP + LINE) * unit - distance) + 0.5
        ring = max(0, min(1, ring))
        at = (y * width + x) * 4
        own = result[at + 3] / 255
        total = ring + own * (1 - ring)
        if not ring:
            continue
        # from the bottom left to the top right
        color = mix(colors, (x + width - y) / (2 * width))
        for c in range(3):
            mixed = color[c] * ring + result[at + c] * own * (1 - ring)
            result[at + c] = round(mixed / total)
        result[at + 3] = round(255 * total)
    return GdkPixbuf.Pixbuf.new_from_bytes(
        GLib.Bytes.new(bytes(result)),
        GdkPixbuf.Colorspace.RGB, True, 8, width, width, width * 4,
    )  # fmt: skip


def convert(image, size, colors):
    """
    Decoded here and saved again: images from the internet do not get into the
    process of the shell.
    """
    if not image or len(image) > MAX_ICON_BYTES:
        return None
    try:
        stream = Gio.MemoryInputStream.new_from_bytes(GLib.Bytes.new(image))
        pixbuf = GdkPixbuf.Pixbuf.new_from_stream_at_scale(stream, size, size, True, None)
        if not pixbuf.get_has_alpha():
            pixbuf = pixbuf.add_alpha(False, 0, 0, 0)
        outlined = add_outline(pixbuf, size, colors)
        if not outlined:
            return None
        saved, png = outlined.save_to_bufferv("png", [], [])
    except GLib.Error:
        return None
    return base64.b64encode(png).decode() if saved else None


def main():
    request = json.load(sys.stdin)
    size = max(16, min(256, int(request["size"])))
    pages = [(page["browser"], page["title"]) for page in request["pages"]]
    icons = {}
    for browser in {browser for browser, _title in pages}:
        titles = {title for other, title in pages if other == browser}
        for title, image in find_icons(browser, titles, size).items():
            icons[browser, title] = convert(image, size, COLORS[browser]) or ""
    json.dump([icons.get(page) for page in pages], sys.stdout)


if __name__ == "__main__":
    main()
