"""Layout rules, safeguards, and two extra desktops at the same time (with stand-ins for GNOME and the RDP client)."""
import json, os, subprocess, sys, tempfile, time, unittest, warnings
EXT = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "extension")
sys.path.insert(0, EXT)
import seats as S

SIZE = {"A": (1920, 1200), "B": (1920, 1080), "C": (2560, 1440)}
def mon(x, y, c, primary=False, scale=1.0): return [x, y, scale, 0, primary, [[c, "m", {}]]]
def arrange(*l): return [(x[0], x[1], x[4], x[5][0][0]) for x in S.arrange(list(l), lambda c, m: SIZE[c])]

class Layout(unittest.TestCase):
    def test_remaining_monitor_moves_to_origin(self): self.assertEqual(arrange(mon(1920, 0, "B")), [(0, 0, True, "B")])
    def test_gap_is_closed(self): self.assertEqual(arrange(mon(0, 0, "A", True), mon(3840, 0, "C")), [(0, 0, True, "A"), (1920, 0, False, "C")])
    def test_stacked_stays(self): self.assertEqual(arrange(mon(0, 1080, "A", True), mon(0, 0, "B")), [(0, 1080, True, "A"), (0, 0, False, "B")])
    def test_touching_corners_is_not_enough(self): self.assertEqual(arrange(mon(0, 0, "A", True), mon(1920, 1200, "B"))[1][:2], (1920, 0))
    def test_scaled(self): self.assertEqual(arrange(mon(0, 0, "C", True, 2.0), mon(1280, 0, "B"))[1], (1280, 0, False, "B"))

class Safeguards(unittest.TestCase):
    class Screens: key = {"x": "a", "y": "b"}
    known = {"m1": ("mouse", ""), "m2": ("mouse", ""), "k1": ("keyboard", ""), "k2": ("keyboard", "")}
    def problem(self, **k): return S.problem([{"monitors": [], "devices": [], **k}], self.Screens, self.known)
    def test_allowed(self): self.assertIsNone(self.problem(monitors=["a"], devices=["m1", "k1"]))
    def test_last_mouse(self): self.assertIn("mouse", self.problem(devices=["m1", "m2"]))
    def test_last_keyboard(self): self.assertIn("keyboard", self.problem(devices=["k1", "k2"]))
    def test_last_monitor(self): self.assertIn("monitor", self.problem(monitors=["a", "b"]))

MOCK = '''
_ST = DIR + "/state.json"
def _m(c, st): return ((c, "V", c, "1"), [("m", 1920, 1080, 60.0, 1.0, [1.0], {"is-current": True})], {"is-for-lease": c in st["lease"]})
class _R:
    def __init__(self, v): self.v = v
    def unpack(self): return self.v
def display(method, args=None):
    st = json.load(open(_ST))
    if method == "GetCurrentState":
        return _R((st["serial"], [_m(c, st) for c in "ABC"], [(*l[:5], [(m[0], "V", m[0], "1") for m in l[5]], {}) for l in st["logical"]], {"layout-mode": 1}))
    serial, how, logical, props = args.unpack()
    xs = sorted((l[0], l[0] + 1920) for l in logical)
    assert serial == st["serial"] and how == 1 and sum(l[4] for l in logical) == 1
    assert xs[0][0] == 0 and all(a[1] == b[0] for a, b in zip(xs, xs[1:])), logical
    write(_ST, json.dumps({"serial": serial + 1, "lease": [x[0] for x in props.get("monitors-for-lease", [])], "logical": logical}))
if __name__ == "__main__": main()
'''
CLIENT = '''#!/usr/bin/python3
import os, sys, time
open(os.environ["CALLS"], "a").write("client " + os.environ["ZWEISITZER_CONNECTORS"] + "\\n"); open(os.environ["CALLS"] + ".pid", "w").write(str(os.getpid()))
time.sleep(30)
'''

class TwoDesktops(unittest.TestCase):
    def setUp(self):
        warnings.simplefilter("ignore", ResourceWarning)
        self.tmp = tempfile.TemporaryDirectory(); t = self.t = self.tmp.name
        for d in ("app", "bin", "run", "conf/zweisitzer"): os.makedirs(f"{t}/{d}", 0o700)
        code = open(f"{EXT}/seats.py").read(); main = 'if __name__ == "__main__": main()\n'; self.assertIn(main, code)
        self.write("app/seats.py", code.replace(main, MOCK)); self.write("conf/zweisitzer/rdp.args", "/p:x\n")
        self.first = [mon(0, 0, "A", True), mon(1920, 0, "B"), mon(3840, 0, "C")]
        self.write("app/state.json", json.dumps({"serial": 1, "lease": [], "logical": self.first}))
        self.write("conf/zweisitzer/seats.json", json.dumps({"seats": [{"n": n, "monitors": [f"V|{c}|1"], "devices": [], "sound": ""} for n, c in ((2, "B"), (3, "C"))]}))
        for name, code in {"notify-send": '#!/bin/sh\necho "notify $*" >>"$CALLS"\n', "systemctl": '#!/bin/sh\necho "systemctl $*" >>"$CALLS"\n',
                           "systemd-inhibit": '#!/bin/sh\nshift 4\nexec "$@"\n', "sdl-freerdp3": CLIENT, "pactl": "#!/bin/sh\necho '[]'\n",
                           "ss": '#!/bin/sh\necho "0 0 127.0.0.1:45678 127.0.0.1:3389 users:((\\"x\\",pid=$(cat "$CALLS.pid"),fd=3))"\n'}.items():
            self.write(f"bin/{name}", code); os.chmod(f"{t}/bin/{name}", 0o755)
        self.env = dict(os.environ, PATH=f"{t}/bin:{os.environ['PATH']}", XDG_RUNTIME_DIR=f"{t}/run", XDG_CONFIG_HOME=f"{t}/conf", CALLS=f"{t}/calls")
    def tearDown(self):
        for n in "23": self.seat("detach", n)
        self.tmp.cleanup()
    def write(self, path, text):
        with open(f"{self.t}/{path}", "w") as f: f.write(text)
    def seat(self, action, n):
        subprocess.run([sys.executable, "-B", f"{self.t}/app/seats.py", action, str(n)], env=self.env, check=True); time.sleep(0.8 if action == "on" else 0.1)
    def state(self):
        s = json.load(open(f"{self.t}/app/state.json")); return sorted(s["lease"]), [(l[0], l[5][0][0]) for l in s["logical"]]
    def test_independent(self):
        self.seat("on", 2); self.assertEqual(self.state(), (["B"], [(0, "A"), (1920, "C")]))
        self.seat("on", 3); self.assertEqual(self.state(), (["B", "C"], [(0, "A")]))
        self.seat("detach", 2); self.assertEqual(self.state(), (["C"], [(0, "A"), (1920, "B")]))
        self.seat("off", 3); self.assertEqual(self.state(), ([], [(0, "A"), (1920, "B"), (3840, "C")]))
        self.assertEqual(json.load(open(f"{self.t}/app/state.json"))["logical"], self.first)
        self.assertEqual(open(f"{self.t}/calls").read().splitlines(), ["client B", "client C", "systemctl start --no-ask-password zweisitzer-logout@45678.service"])

if __name__ == "__main__": unittest.main()
