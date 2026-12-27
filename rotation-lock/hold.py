#!/usr/bin/env python3
"""Holds the switch that tells whether a convertible is folded, until it is terminated.

When it is folded, libinput turns the keyboard and the touchpad off, and the screen may rotate. While this
runs, folding isn't told to anybody. Unfolding is, so that the keyboard is never left off.
"""
import fcntl, glob, os, select, signal, struct, sys

EV_SYN, EV_SW, TABLET = 0, 5, 1
EVIOCGRAB, EVIOCGSW = 0x40044590, 0x8008451B
EVENT = struct.Struct("llHHi")


class Switch:
    """One input device. told is what the others know of it, folded how it really is."""

    def __init__(self, fd, has_keys):
        self.fd, self.has_keys = fd, has_keys
        self.folded = self.told = self.state()
        self.echo = []      # what was written here comes back
        self.grab(True)

    def state(self):
        return struct.unpack("Q", fcntl.ioctl(self.fd, EVIOCGSW, bytes(8)))[0] >> TABLET & 1

    # A device with keys would lose them, so there folding is taken back right away instead
    def grab(self, on):
        if not self.has_keys:
            fcntl.ioctl(self.fd, EVIOCGRAB, int(on))

    def write(self, value):
        self.echo.append(value)
        os.write(self.fd, EVENT.pack(0, 0, EV_SW, TABLET, value) + EVENT.pack(0, 0, EV_SYN, 0, 0))

    def tell(self, value):
        """Lets the others know. The kernel only passes changes on, so it is changed back unseen first."""
        if self.told == value:
            return
        if not self.has_keys and self.state() == value:
            self.write(1 - value)
        self.grab(False)
        self.write(value)
        self.told = value

    def on_event(self, value):
        if self.echo and self.echo[0] == value:
            self.echo.pop(0)
            return
        self.folded = value
        if self.has_keys:
            self.told = value
            if value:
                self.tell(0)
        elif not value and self.told:
            self.tell(0)
            self.grab(True)

    def read(self):
        data = os.read(self.fd, EVENT.size * 64)
        for _s, _us, kind, code, value in EVENT.iter_unpack(data):
            if kind == EV_SW and code == TABLET:
                self.on_event(value)

    def release(self):
        # Where folding was taken back, the kernel didn't tell of unfolding any more. So nothing is known
        # there, and the keyboard is better left on.
        if not self.has_keys:
            self.tell(self.folded)
        self.grab(False)


def find():
    for path in sorted(glob.glob("/sys/class/input/event*")):
        def bits(name):
            with open(f"{path}/device/capabilities/{name}") as f:
                return int(f.read().split()[-1], 16) if name == "sw" else any(int(x, 16) for x in f.read().split())
        if bits("sw") >> TABLET & 1:
            yield f"/dev/input/{os.path.basename(path)}", bits("key")


def main():
    switches, denied = [], False
    for path, has_keys in find():
        try:
            switches.append(Switch(os.open(path, os.O_RDWR | os.O_NONBLOCK | os.O_CLOEXEC), has_keys))
        except OSError as e:
            print(f"{path}: {e.strerror}", file=sys.stderr)
            denied = True
    print("denied" if denied else "holding" if switches else "none", flush=True)
    if not switches:
        return
    stop, wake = os.pipe()
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, lambda *_: os.write(wake, b"x"))
    poll = select.poll()
    # Ends together with the shell too, which holds the other end of the input
    for fd in (stop, 0, *(s.fd for s in switches)):
        poll.register(fd, select.POLLIN)
    by_fd = {s.fd: s for s in switches}
    while True:
        for fd, _event in poll.poll():
            if fd not in by_fd:
                for s in by_fd.values():
                    s.release()
                return
            try:
                by_fd[fd].read()
            except BlockingIOError:
                pass
            except OSError:     # the device is gone
                poll.unregister(fd)
                del by_fd[fd]


if __name__ == "__main__":
    main()
