#!/usr/bin/env python3
"""Seats: which monitors, keyboards, mice and sound output belong to which desktop.
  seats.py on|off|detach|toggle <number>     off also logs out whoever is logged in there, detach keeps it logged in
  seats.py status
The assignment is stored in ~/.config/zweisitzer/seats.json. Everything not listed there belongs to Desktop 1."""
import fcntl, filecmp, glob, json, os, re, shutil, signal, subprocess, sys, time
from gi.repository import Gio, GLib

DIR = os.path.dirname(os.path.realpath(__file__))
RUN = os.path.join(os.environ["XDG_RUNTIME_DIR"], "zweisitzer")
CONF = os.path.join(GLib.get_user_config_dir(), "zweisitzer")
FILE, ARGS, LAYOUT = f"{CONF}/seats.json", f"{CONF}/rdp.args", f"{RUN}/layout.json"
SYSTEM = "/usr/local/lib/zweisitzer"
# Keyboard layouts by GNOME's name, for the login screen. Others start as US and can be set in seats.json.
LAYOUTS = {"de": "0x00000407", "at": "0x00000407", "ch": "0x00000807", "us": "0x00000409", "gb": "0x00000809", "fr": "0x0000040C",
           "es": "0x0000040A", "it": "0x00000410", "nl": "0x00000413", "pl": "0x00000415", "pt": "0x00000816", "se": "0x0000041D"}
DC = "org.gnome.Mutter.DisplayConfig"

def read(path):
    try:
        with open(path, errors="replace") as f: return f.read().strip()
    except OSError: return ""

def write(path, text, mode=0o644):
    tmp = f"{path}.{os.getpid()}.new"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as f: f.write(text)
    os.replace(tmp, path)

def notify(text):
    subprocess.Popen(["notify-send", "-a", "Zweisitzer", "-i", "video-joined-displays-symbolic", "Zweisitzer", text])

# ---- stored assignment ----
def load():
    try:
        with open(FILE) as f: return json.load(f)["seats"]
    except FileNotFoundError: return []

def save(seats):
    os.makedirs(CONF, 0o700, exist_ok=True)
    write(FILE, json.dumps({"seats": seats}, indent=2, ensure_ascii=False) + "\n")
    for s in seats:                                     # running seats notice this within 0.2 seconds
        if os.path.isdir(run(s["n"])): write_devices(s)

def seat(n, seats=None): return next((s for s in (load() if seats is None else seats) if s["n"] == n), None)
def run(n): return f"{RUN}/seat-{n}"
def write_devices(s): write(f"{run(s['n'])}/devices", "".join(d + "\n" for d in s["devices"]))

def pid(n):
    """Process of a running seat, or 0."""
    p = read(f"{run(n)}/pid")
    if not p.isdigit(): return 0
    try: cmd = open(f"/proc/{p}/cmdline", "rb").read().split(b"\0")
    except OSError: return 0
    return int(p) if b"--run" in cmd and str(n).encode() in cmd else 0

def new_seat(n):
    sources = Gio.Settings.new("org.gnome.desktop.input-sources").get_value("sources").unpack()
    name = next((s[1].split("+")[0] for s in sources if s[0] == "xkb"), "us")
    return {"n": n, "monitors": [], "devices": [], "sound": "", "keyboard": LAYOUTS.get(name, LAYOUTS["us"])}

# ---- installation ----
def missing():
    """What has to be installed first, or ""."""
    if not shutil.which("sdl-freerdp3"): return "Das Programm sdl-freerdp3 fehlt (Paket freerdp)."
    if not os.path.exists(f"{DIR}/lease-shim.so"): return "lease-shim.so fehlt. Bitte mit „make install“ installieren."
    return ""

def needs_setup():
    """Whether the part with administrator rights is missing or older than this version."""
    same = lambda f: os.path.exists(f"{SYSTEM}/{f}") and filecmp.cmp(f"{DIR}/system/{f}", f"{SYSTEM}/{f}", False)
    return not os.access(ARGS, os.R_OK) or not all(same(f) for f in ("logout", "keep-screen", "shell-args"))

# ---- hardware ----
def devices():
    """Connected mice and keyboards: {key: (kind, name)}. The first interface decides the kind."""
    found = {}
    for e in glob.glob("/sys/class/input/event*"):
        vendor, product = read(e + "/device/id/vendor"), read(e + "/device/id/product")
        if vendor in ("", "0000"): continue
        phys = read(e + "/device/phys"); port = re.search(r"input(\d+)$", phys)
        order = (int(port[1]) if port else 0, int(e.rsplit("event", 1)[1]))
        props = read(f"/run/udev/data/c{read(e + '/dev')}")
        kind = "mouse" if "ID_INPUT_MOUSE=1" in props else "keyboard" if "ID_INPUT_KEYBOARD=1" in props else ""
        name = " ".join(dict.fromkeys(read(e + "/device/name").split()))
        key = (f"{vendor}:{product}", phys.split("/")[0])
        if key not in found or order < found[key][0]: found[key] = (order, kind, name)
    ids = [k[0] for k, v in found.items() if v[1]]
    # Two identical models are told apart by their USB port.
    return {k[0] if ids.count(k[0]) == 1 else "@".join(k): (kind, name)
            for k, (_, kind, name) in sorted(found.items(), key=lambda x: (x[1][1], x[1][2])) if kind}

def display(method, args=None):
    bus = Gio.bus_get_sync(Gio.BusType.SESSION)
    return bus.call_sync(DC, "/org/gnome/Mutter/DisplayConfig", DC, method, args, None, 0, 10000, None)

class Screens:
    def __init__(self, state=None):
        self.serial, self.monitors, self.logical, props = state or display("GetCurrentState").unpack()
        self.pixels = props.get("layout-mode", 1) == 2
        base = {m[0][0]: "|".join(m[0][1:]) for m in self.monitors}
        # Two monitors that report the same serial number are told apart by their connector.
        self.key = {c: k if list(base.values()).count(k) == 1 else f"{k}|{c}" for c, k in base.items()}
        self.spec = {m[0][0]: list(m[0]) for m in self.monitors}
        self.name = {m[0][0]: f"{m[0][2]} ({c})" for m in self.monitors for c in [m[0][0]]}
        self.leased = [m[0][0] for m in self.monitors if m[2].get("is-for-lease")]
        self.mode, self.size = {}, {}
        for m in self.monitors:
            best = next((x for x in m[1] if x[6].get("is-current")), None) or next((x for x in m[1] if x[6].get("is-preferred")), None) or (m[1] or [None])[0]
            if best: self.mode[m[0][0]], self.size[m[0][0]] = best[0], (best[1], best[2])
    def connectors(self, keys): return [c for c, k in self.key.items() if k in keys]
    def full(self):
        return [[x, y, s, t, p, [[c[0], self.mode[c[0]], {}] for c in mons]] for x, y, s, t, p, mons, _ in self.logical]

def arrange(layout, size, pixels=False):
    """Close gaps left by removed monitors. GNOME wants: starts at 0,0, no gaps, one primary."""
    out = [list(l) for l in layout]
    if not out: return out
    def box(l):
        w, h = size(l[5][0][0], l[5][0][1])
        if l[3] % 2: w, h = h, w
        return (l[0], l[1], w, h) if pixels else (l[0], l[1], round(w / l[2]), round(h / l[2]))
    def touch(a, b):
        (ax, ay, aw, ah), (bx, by, bw, bh) = a, b
        return ((ax + aw == bx or bx + bw == ax) and ay < by + bh and by < ay + ah) or \
               ((ay + ah == by or by + bh == ay) and ax < bx + bw and bx < ax + aw)
    seen, todo = {0}, [0]
    while todo:
        i = todo.pop()
        for j in range(len(out)):
            if j not in seen and touch(box(out[i]), box(out[j])): seen.add(j); todo.append(j)
    if len(seen) < len(out):
        out.sort(key=lambda l: (l[0], l[1])); x = 0
        for l in out: l[0], l[1] = x, 0; x += box(l)[2]
    left, top = min(l[0] for l in out), min(l[1] for l in out)
    for l in out: l[0] -= left; l[1] -= top
    if sum(bool(l[4]) for l in out) != 1:
        for i, l in enumerate(out): l[4] = i == 0
    return out

def set_leases(want):
    """Hand exactly these connectors to the seats and give the rest to Desktop 1. The change is
    temporary: GNOME's own saved layout stays as it is."""
    s = Screens()
    if sorted(want) == sorted(s.leased): return
    try: base = json.load(open(LAYOUT)) if s.leased else s.full()
    except (OSError, ValueError): base = s.full()
    connected = set(s.spec)
    base = [l for l in ([*l[:5], [m for m in l[5] if m[0] in connected]] for l in base) if l[5]]
    known = {m[0] for l in base for m in l[5]}
    base += [l for l in s.full() if not {m[0] for m in l[5]} & known]
    modes = {(m[0][0], x[0]): (x[1], x[2]) for m in s.monitors for x in m[1]}
    for l in base:                                       # a mode may have disappeared
        for m in l[5]:
            if (m[0], m[1]) not in modes: m[1] = s.mode[m[0]]
    rest = [l for l in ([*l[:5], [m for m in l[5] if m[0] not in want]] for l in base) if l[5]]
    if not rest: raise RuntimeError("Desktop 1 braucht mindestens einen Monitor.")
    rest = arrange(rest, lambda c, m: modes[c, m], s.pixels)
    if want: write(LAYOUT, json.dumps(base))
    props = {"monitors-for-lease": GLib.Variant("a(ssss)", [s.spec[c] for c in want])} if want else {}
    display("ApplyMonitorsConfig", GLib.Variant("(uua(iiduba(ssa{sv}))a{sv})", (s.serial, 1, rest, props)))

class Lock:
    """Only one change of the monitor layout at a time."""
    def __enter__(self):
        os.makedirs(RUN, 0o700, exist_ok=True); self.f = open(f"{RUN}/layout.lock", "w"); fcntl.flock(self.f, fcntl.LOCK_EX)
    def __exit__(self, *_): self.f.close()

def active_leases(without=None):
    """Connectors in use by running seats. Each running seat notes its own."""
    return [c for f in glob.glob(f"{RUN}/seat-*/connectors") if (n := int(re.search(r"seat-(\d+)", f)[1])) != without and pid(n) for c in read(f).split()]

# ---- checks ----
def problem(seats, screens, known):
    """Why this assignment isn't possible, or None."""
    given = [d for s in seats for d in s["devices"]]
    for kind, text in (("mouse", "eine Maus"), ("keyboard", "eine Tastatur")):
        have = [k for k, v in known.items() if v[0] == kind]
        if have and all(k in given for k in have): return f"Desktop 1 braucht mindestens {text}."
    taken = [m for s in seats for m in s["monitors"]]
    if screens and all(k in taken for k in screens.key.values()): return "Desktop 1 braucht mindestens einen Monitor."
    return None

# ---- running a seat ----
def client(s, connectors):
    n, d = s["n"], run(s["n"])
    size = re.compile(r"^(/(size|kbd|multimon|t):?|\+f)")
    args = [a for a in read(ARGS).splitlines() if a and not size.match(a)]
    args += ["+f", "/mouse:relative:on", f"/kbd:layout:{s.get('keyboard', '0x00000407')}", f"/t:Desktop {n}"]
    if len(connectors) > 1: args.append("/multimon")
    write(f"{d}/rdp.args", "\n".join(args) + "\n", 0o600)
    env = dict(os.environ, LD_PRELOAD=f"{DIR}/lease-shim.so", SDL_VIDEODRIVER="kmsdrm", SDL_KMSDRM_REQUIRE_DRM_MASTER="0",
               ZWEISITZER_DEVICES=f"{d}/devices", ZWEISITZER_CONNECTORS=" ".join(connectors))
    # Always named: without it the sound may go where an earlier stream of sdl-freerdp3 was moved to.
    sink = sound_of(seat(n) or s)
    if sink: env["PULSE_SINK"] = sink
    with open(f"{d}/client.log", "w") as log:
        return subprocess.Popen(["sdl-freerdp3", f"/args-from:file:{d}/rdp.args"], env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)

def run_seat(n):
    s, d, child = seat(n), run(n), None
    def stop(*_): raise SystemExit
    for x in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP): signal.signal(x, stop)
    write(f"{d}/pid", str(os.getpid()))
    try:
        with Lock():
            screens = Screens(); mine = screens.connectors(s["monitors"]); others = active_leases(n)
            x = {c: l[0] for l in screens.logical for c in [m[0] for m in l[5]]}
            mine.sort(key=lambda c: (x.get(c, 1 << 20), c))
            if not mine: return notify(f"Kein Monitor für Desktop {n} angeschlossen.")
            if set(mine) & set(others): return notify("Der Monitor wird gerade von einem anderen Desktop benutzt.")
            set_leases(others + mine); write(f"{d}/connectors", " ".join(mine))
        while not os.path.exists(f"{d}/stopping"):       # after a logout, show the login screen again
            began = time.monotonic(); child = client(s, mine); child.wait(); child = None
            if os.path.exists(f"{d}/stopping"): break
            if time.monotonic() - began < 10: return notify(f"Verbindung fehlgeschlagen. Details: {d}/client.log")
            time.sleep(1)
    except (RuntimeError, GLib.Error) as e: notify(f"Desktop {n}: {e}"); print(e, file=sys.stderr)
    finally:
        for x in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP): signal.signal(x, signal.SIG_IGN)
        if child:
            child.terminate()
            try: child.wait(3)
            except subprocess.TimeoutExpired: child.kill(); child.wait()
        with Lock():
            if os.path.exists(f"{d}/connectors"): os.remove(f"{d}/connectors")
            try: set_leases(active_leases(n))
            except (RuntimeError, GLib.Error) as e: notify(f"Monitor konnte nicht zurückgegeben werden: {e}")
        if os.path.exists(f"{d}/pid"): os.remove(f"{d}/pid")

def connection(n):
    """Local port of a running seat's connection to the login service, or ""."""
    for line in subprocess.run(["ss", "-Htnp", "state", "established", "dport", "=", ":3389"], capture_output=True, text=True).stdout.splitlines():
        p, port = re.search(r"pid=(\d+)", line), re.search(r":(\d+)\s+\S+:3389\b", line)
        if p and port and f"{run(n)}/rdp.args" in read(f"/proc/{p[1]}/cmdline"): return port[1]
    return ""

def switch(n, action):
    s = seat(n)
    if not s: sys.exit(f"There is no seat {n}")
    os.makedirs(run(n), 0o700, exist_ok=True)
    with open(f"{run(n)}/lock", "w") as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: return                   # ignore double clicks
        p = pid(n)
        if action == "toggle": action = "off" if p else "on"
        if action == "on" and not p:
            if not os.access(ARGS, os.R_OK): return notify(f"Die Verbindungsdaten fehlen: {ARGS}")
            write_devices(s)
            if os.path.exists(f"{run(n)}/stopping"): os.remove(f"{run(n)}/stopping")
            # No desktop may suspend the PC while others are in use.
            subprocess.Popen(["systemd-inhibit", "--what=sleep:idle", "--mode=block", f"--who=Desktop {n}", "--why=Another desktop is in use",
                              sys.executable, os.path.realpath(__file__), "--run", str(n)],
                             stdin=subprocess.DEVNULL, stdout=open(f"{run(n)}/run.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
            for _ in range(40):
                if pid(n): break
                time.sleep(0.05)
        if action == "off" and p:                        # log out while the connection still shows who is there
            write(f"{run(n)}/stopping", "")
            port = connection(n)
            if port:
                r = subprocess.run(["systemctl", "start", "--no-ask-password", f"zweisitzer-logout@{port}.service"], capture_output=True, text=True)
                if r.returncode: notify(f"Desktop {n} ist noch angemeldet. Bitte die Einrichtung im Fenster wiederholen."); print(r.stderr, file=sys.stderr)
        if action in ("off", "detach") and pid(n):
            try: os.kill(p, signal.SIGTERM)
            except ProcessLookupError: pass
            for _ in range(80):
                if not pid(n): break
                time.sleep(0.1)

def start(n, action):
    """Used by the menu and the window. Its own scope, so that a seat doesn't depend on them."""
    subprocess.Popen(["systemd-run", "--user", "--scope", "--quiet", "--collect", sys.executable, f"{DIR}/seats.py", action, str(n)],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def pactl(*args):
    try: return json.loads(subprocess.run(["pactl", "-f", "json", *args], capture_output=True, text=True, timeout=3).stdout)
    except (ValueError, OSError, subprocess.TimeoutExpired): return []

def sound_of(s, seats=None):
    """The output a seat plays on: its own, else the one Desktop 1 uses (the default, unless another desktop has that)."""
    sinks = [x["name"] for x in pactl("list", "sinks")]
    if s.get("sound") in sinks: return s["sound"]
    taken = {x.get("sound") for x in (load() if seats is None else seats)}
    try: default = subprocess.run(["pactl", "get-default-sink"], capture_output=True, text=True, timeout=3).stdout.strip()
    except (OSError, subprocess.TimeoutExpired): default = ""
    return next((k for k in [default] + sinks if k in sinks and k not in taken), None)

def move_sound(n, sink):
    """Move the sound of a running seat to another output."""
    for i in pactl("list", "sink-inputs"):
        p = i.get("properties", {}).get("application.process.id", "")
        if p and f"{run(n)}/rdp.args" in read(f"/proc/{p}/cmdline"):
            subprocess.run(["pactl", "move-sink-input", str(i["index"]), sink or "@DEFAULT_SINK@"], timeout=3)

def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--run": run_seat(int(sys.argv[2]))
    elif len(sys.argv) == 3 and sys.argv[1] in ("on", "off", "detach", "toggle"): switch(int(sys.argv[2]), sys.argv[1])
    elif sys.argv[1:] == ["status"]:
        s = Screens(); print("monitors:", {s.name[c]: k for c, k in s.key.items()}); print("leased:", s.leased); print("devices:", devices())
        for x in load(): print(x, "on" if pid(x["n"]) else "off")
    else: sys.exit(__doc__)

if __name__ == "__main__": main()
