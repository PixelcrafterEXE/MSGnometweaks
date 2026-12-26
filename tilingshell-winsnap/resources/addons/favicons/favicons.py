#!/usr/bin/env python3
"""Finds the icons of web pages by the titles of the browser windows.

Reads the history and the icons that the browsers keep on this computer. Nothing is
written, and nothing is loaded from the internet. The titles come from the standard
input, so that they are not visible in the list of processes:

    {"size": 32, "pages": [{"browser": "firefox", "title": "Example"}]}

Prints a list with {"png": base64, "tone": "dark" | "light" | ""} or null for each page.
"""

import base64
import configparser
import json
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
            continue
    return result


def get_tone(pixbuf):
    """If the whole icon is dark or light, it needs a background to be visible"""
    pixels, stride = pixbuf.get_pixels(), pixbuf.get_rowstride()
    total = weight = 0
    for y in range(pixbuf.get_height()):
        for x in range(pixbuf.get_width()):
            r, g, b, a = pixels[y * stride + x * 4 : y * stride + x * 4 + 4]
            total += a * (0.2126 * r + 0.7152 * g + 0.0722 * b)
            weight += a
    if not weight:
        return ""
    light = total / weight
    return "dark" if light < 70 else "light" if light > 215 else ""


def convert(image, size):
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
        saved, png = pixbuf.save_to_bufferv("png", [], [])
    except GLib.Error:
        return None
    if not saved:
        return None
    return {"png": base64.b64encode(png).decode(), "tone": get_tone(pixbuf)}


def main():
    request = json.load(sys.stdin)
    size = max(16, min(256, int(request["size"])))
    pages = [(page["browser"], page["title"]) for page in request["pages"]]
    icons = {}
    for browser in {browser for browser, _title in pages}:
        titles = {title for other, title in pages if other == browser}
        for title, image in find_icons(browser, titles, size).items():
            icons[browser, title] = convert(image, size)
    json.dump([icons.get(page) for page in pages], sys.stdout)


if __name__ == "__main__":
    main()
