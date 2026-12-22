// Preloaded into the RDP client of one desktop.
// - Leases that desktop's monitors from GNOME and hands them to SDL as if they were the graphics card.
//   $ZWEISITZER_CONNECTORS lists them from left to right, e.g. "HDMI-2 DP-1".
// - Input devices only deliver events while they are listed in the file $ZWEISITZER_DEVICES,
//   one per line: "30fa:1140", or with the USB port "30fa:1140@usb-0000:00:14.0-6".
// - Keeps input responsive, and draws the pointer itself when there are several monitors.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include <SDL3/SDL.h>
#include "drm-lease-v1.h"

static int lease_fd = -1, finished;
static struct wl_display *dpy;
static void *watch(void *), *redraw(void *);
static struct wp_drm_lease_device_v1 *dev;
static struct offer { struct wp_drm_lease_connector_v1 *c; char name[32]; } offers[16];
static int noffers;
static int (*real_open)(const char *, int, ...);
#define LOG(...) fprintf(stderr, "[zweisitzer] " __VA_ARGS__)

static void c_name(void *d, struct wp_drm_lease_connector_v1 *c, const char *n) { snprintf(((struct offer *)d)->name, 32, "%s", n); }
static void c_desc(void *d, struct wp_drm_lease_connector_v1 *c, const char *n) {}
static void c_id(void *d, struct wp_drm_lease_connector_v1 *c, uint32_t i) {}
static void c_nop(void *d, struct wp_drm_lease_connector_v1 *c) {}
static const struct wp_drm_lease_connector_v1_listener cl = {c_name, c_desc, c_id, c_nop, c_nop};
static void d_fd(void *d, struct wp_drm_lease_device_v1 *v, int fd) { close(fd); }
static void d_conn(void *d, struct wp_drm_lease_device_v1 *v, struct wp_drm_lease_connector_v1 *c) {
    if (noffers == 16) return;
    offers[noffers].c = c; wp_drm_lease_connector_v1_add_listener(c, &cl, &offers[noffers++]); }
// Position of a connector in $ZWEISITZER_CONNECTORS, or -1. SDL calls HDMI-2 "HDMI-A-2".
static int place(const char *name) {
    const char *list = getenv("ZWEISITZER_CONNECTORS"); char n[32], w[32]; int i = 0, len;
    if (!list || !name) return -1;
    snprintf(n, sizeof n, "%s", name);
    if (!strncmp(n, "HDMI-A-", 7)) memmove(n + 5, n + 7, strlen(n + 7) + 1);
    for (; sscanf(list, "%31s%n", w, &len) == 1; list += len, i++) if (!strcmp(w, n)) return i;
    return -1;
}
static void d_nop(void *d, struct wp_drm_lease_device_v1 *v) {}
static const struct wp_drm_lease_device_v1_listener dl = {d_fd, d_conn, d_nop, d_nop};
static void l_fd(void *d, struct wp_drm_lease_v1 *l, int fd) { lease_fd = fd; }
static void l_fin(void *d, struct wp_drm_lease_v1 *l) { finished = 1; }
static const struct wp_drm_lease_v1_listener ll = {l_fd, l_fin};
static void r_add(void *d, struct wl_registry *r, uint32_t n, const char *i, uint32_t v) {
    if (!dev && !strcmp(i, wp_drm_lease_device_v1_interface.name)) {
        dev = wl_registry_bind(r, n, &wp_drm_lease_device_v1_interface, 1);
        wp_drm_lease_device_v1_add_listener(dev, &dl, NULL); } }
static void r_del(void *d, struct wl_registry *r, uint32_t n) {}
static const struct wl_registry_listener rl = {r_add, r_del};

__attribute__((constructor)) static void init(void) {
    real_open = dlsym(RTLD_NEXT, "open");
    unsetenv("LD_PRELOAD");
    pthread_t t; pthread_create(&t, NULL, watch, NULL); pthread_detach(t);
    pthread_create(&t, NULL, redraw, NULL); pthread_detach(t);
#ifdef TEST_NO_LEASE
    return;
#endif
    if (!(dpy = wl_display_connect(NULL))) { LOG("no wayland\n"); _exit(70); }
    wl_registry_add_listener(wl_display_get_registry(dpy), &rl, NULL);
    for (int i = 0; i < 3; i++) wl_display_roundtrip(dpy);
    int wanted = 0;
    for (int i = 0; i < noffers; i++) wanted += offers[i].name[0] && (!getenv("ZWEISITZER_CONNECTORS") || place(offers[i].name) >= 0);
    if (!dev || !wanted) { LOG("none of the monitors is available (%d offered)\n", noffers); _exit(71); }
    struct wp_drm_lease_request_v1 *q = wp_drm_lease_device_v1_create_lease_request(dev);
    for (int i = 0; i < noffers; i++)
        if (offers[i].name[0] && (!getenv("ZWEISITZER_CONNECTORS") || place(offers[i].name) >= 0)) {
            LOG("monitor %s\n", offers[i].name); wp_drm_lease_request_v1_request_connector(q, offers[i].c); }
    struct wp_drm_lease_v1 *l = wp_drm_lease_request_v1_submit(q);
    wp_drm_lease_v1_add_listener(l, &ll, NULL);
    while (lease_fd < 0 && !finished && wl_display_dispatch(dpy) >= 0);
    if (lease_fd < 0) { LOG("lease refused\n"); _exit(72); }
    fcntl(lease_fd, F_SETFD, FD_CLOEXEC);
    LOG("lease ok, fd %d\n", lease_fd);
}

enum { BLOCKED, ACTIVE };
static struct slot { int used, fd, state; dev_t rdev; char id[10], port[64]; } slots[64];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

static ssize_t slurp(const char *file, char *buf, size_t n) {
    int fd = real_open(file, O_RDONLY | O_CLOEXEC);
    ssize_t r = fd < 0 ? -1 : read(fd, buf, n - 1);
    if (fd >= 0) close(fd);
    buf[r > 0 ? r : 0] = 0;
    return r;
}
static int assigned(const char *list, const char *id, const char *port) {
    char line[96]; int len;
    for (; sscanf(list, "%95s%n", line, &len) == 1; list += len) {
        char *at = strchr(line, '@'); if (at) *at++ = 0;
        if (!strcmp(line, id) && (!at || !strcmp(at, port))) return 1;
    }
    return 0;
}
// An empty mask for "event types" stops the kernel from delivering anything to this fd.
static int mask(int fd, int on) {
    unsigned char bits[8]; /* EV_CNT bits; the kernel wants a multiple of 8 bytes */ memset(bits, on ? 0xff : 0, sizeof bits);
    struct input_mask m = {.type = EV_SYN, .codes_size = sizeof bits, .codes_ptr = (uintptr_t)bits};
    return ioctl(fd, EVIOCSMASK, &m);
}
static int key_down(int fd) {   // never switch in the middle of a key press or click
    unsigned char k[(KEY_CNT + 7) / 8] = {0};
    if (ioctl(fd, EVIOCGKEY(sizeof k), k) < 0) return 0;
    for (size_t i = 0; i < sizeof k; i++) if (k[i]) return 1;
    return 0;
}
static void apply(struct slot *s, const char *list) {
    struct stat st;
    if (fstat(s->fd, &st) || !S_ISCHR(st.st_mode) || st.st_rdev != s->rdev) { s->used = 0; return; }  // closed
    int want = assigned(list, s->id, s->port) ? ACTIVE : BLOCKED;
    if (want == s->state || key_down(s->fd)) return;
    if (want == ACTIVE) { if (ioctl(s->fd, EVIOCGRAB, 1)) return; mask(s->fd, 1); }
    else { mask(s->fd, 0); ioctl(s->fd, EVIOCGRAB, 0); }
    s->state = want;
    LOG("input %s %s\n", s->id, want == ACTIVE ? "assigned" : "released");
}
static void *watch(void *arg) {
    char list[4096]; const char *file = getenv("ZWEISITZER_DEVICES");
    for (;;) {
        nanosleep(&(struct timespec){.tv_nsec = 200000000}, NULL);
        if (!file || slurp(file, list, sizeof list) < 0) continue;   // keep the current state
        pthread_mutex_lock(&lock);
        for (int i = 0; i < 64; i++) if (slots[i].used) apply(&slots[i], list);
        pthread_mutex_unlock(&lock);
    }
    return arg;
}
static int open_input(const char *path, int flags) {
    const char *n = strrchr(path, '/') + 1; char id[2][8], file[160], list[4096]; struct stat st;
    if (strncmp(n, "event", 5)) goto deny;
    for (int i = 0; i < 2; i++) {
        snprintf(file, sizeof file, "/sys/class/input/%s/device/id/%s", n, i ? "product" : "vendor");
        if (slurp(file, id[i], 5) != 4) goto deny;
    }
    if (!strcmp(id[0], "0000")) goto deny;                           // power button and similar
    int fd = real_open(path, flags, 0);
    if (fd < 0) return fd;
    if (mask(fd, 0) || fstat(fd, &st)) { close(fd); goto deny; }
    pthread_mutex_lock(&lock);
    struct slot *s = NULL;
    for (int i = 0; i < 64; i++) if (slots[i].used && slots[i].fd == fd) slots[i].used = 0;
    for (int i = 0; i < 64 && !s; i++) if (!slots[i].used) s = &slots[i];
    if (s) {
        *s = (struct slot){.used = 1, .fd = fd, .state = BLOCKED, .rdev = st.st_rdev};
        snprintf(s->id, sizeof s->id, "%.4s:%.4s", id[0], id[1]);
        snprintf(file, sizeof file, "/sys/class/input/%s/device/phys", n);
        slurp(file, s->port, sizeof s->port); s->port[strcspn(s->port, "/\n")] = 0;
        file[0] = 0; const char *f = getenv("ZWEISITZER_DEVICES");
        if (f && slurp(f, list, sizeof list) >= 0) apply(s, list);
    }
    pthread_mutex_unlock(&lock);
    return fd;
deny: errno = EACCES; return -1;
}
static int hook(const char *p, int flags, mode_t m) {
    if (!real_open) real_open = dlsym(RTLD_NEXT, "open");
    if (lease_fd >= 0 && !strncmp(p, "/dev/dri/card", 13)) return fcntl(lease_fd, F_DUPFD_CLOEXEC, 3);
    if (!strncmp(p, "/dev/tty", 8)) { errno = EACCES; return -1; }
    if (!strncmp(p, "/dev/input/", 11)) return open_input(p, flags);
    return real_open(p, flags, m);
}
int open(const char *p, int f, ...) { va_list a; va_start(a, f); mode_t m = (f & (O_CREAT | O_TMPFILE)) ? va_arg(a, mode_t) : 0; va_end(a); return hook(p, f, m); }
int open64(const char *p, int f, ...) { va_list a; va_start(a, f); mode_t m = (f & (O_CREAT | O_TMPFILE)) ? va_arg(a, mode_t) : 0; va_end(a); return hook(p, f, m); }
int __open_2(const char *p, int f) { return hook(p, f, 0); }
int __open64_2(const char *p, int f) { return hook(p, f, 0); }

#define REAL(name) ({ static __typeof__(&name) f; if (!f) f = (__typeof__(&name))dlsym(RTLD_NEXT, #name); f; })
static long now_us(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000 + t.tv_nsec / 1000; }

// ---- monitor arrangement: left to right as in $ZWEISITZER_CONNECTORS
static SDL_DisplayID *displays(int *n) {
    SDL_DisplayID *d = REAL(SDL_GetDisplays)(n);
    for (int i = 1; d && i < *n; i++)
        for (int j = i; j > 0 && place(REAL(SDL_GetDisplayName)(d[j])) < place(REAL(SDL_GetDisplayName)(d[j - 1])); j--) {
            SDL_DisplayID t = d[j]; d[j] = d[j - 1]; d[j - 1] = t; }
    return d;
}
SDL_DisplayID *SDL_GetDisplays(int *count) { int n = 0; SDL_DisplayID *d = displays(&n); if (count) *count = n; return d; }
bool SDL_GetDisplayBounds(SDL_DisplayID id, SDL_Rect *out) {
    int n = 0, x = 0; bool found = false; SDL_Rect r;
    SDL_DisplayID *d = displays(&n);
    if (n < 2) { SDL_free(d); return REAL(SDL_GetDisplayBounds)(id, out); }
    for (int i = 0; i < n && !found; i++) {
        if (!REAL(SDL_GetDisplayBounds)(d[i], &r)) continue;
        if (d[i] == id) { *out = (SDL_Rect){x, 0, r.w, r.h}; found = true; }
        x += r.w;
    }
    SDL_free(d); return found;
}
bool SDL_GetDisplayUsableBounds(SDL_DisplayID id, SDL_Rect *out) { return SDL_GetDisplayBounds(id, out); }

// ---- drawing
#define AGAIN 0xd2
// 1. Every present waits for the monitor. The client draws all waiting pictures before it looks at
//    the keyboard and mouse, so a game at full speed would block all input. Presents that come too
//    quickly are therefore skipped. Nothing is lost: each present shows the complete picture.
// 2. The last picture only becomes visible with the next one, so it is drawn twice more at the end.
static pthread_mutex_t rlock = PTHREAD_MUTEX_INITIALIZER;
static struct win { SDL_WindowID id; SDL_Rect r; int todo, asked, dirty; long began, ended, asked_at; } wins[16];
static int nwins;
static struct win *win_for(SDL_WindowID id) {              // call with rlock held
    for (int i = 0; i < nwins; i++) if (wins[i].id == id) return &wins[i];
    if (!id || nwins == 16) return NULL;
    wins[nwins] = (struct win){.id = id}; return &wins[nwins++];
}
static void touch(SDL_WindowID id) { pthread_mutex_lock(&rlock); struct win *w = win_for(id); if (w) { w->todo = 2; w->dirty = 1; } pthread_mutex_unlock(&rlock); }

// The client ignores requests to draw again, so the finished picture is remembered and shown again from here.
static struct shown { SDL_Renderer *r; SDL_Texture *t; } shown[16];
bool SDL_RenderTexture(SDL_Renderer *r, SDL_Texture *t, const SDL_FRect *src, const SDL_FRect *dst) {
    if (!src && !dst && !REAL(SDL_GetRenderTarget)(r)) {
        struct shown *p = NULL;
        for (int i = 0; i < 16 && !p; i++) if (shown[i].r == r) p = &shown[i];
        for (int i = 0; i < 16 && !p; i++) if (!shown[i].r) p = &shown[i];
        if (p) *p = (struct shown){r, t};
    }
    return REAL(SDL_RenderTexture)(r, t, src, dst);
}
void SDL_DestroyTexture(SDL_Texture *t) {
    for (int i = 0; i < 16; i++) if (t && shown[i].t == t) shown[i] = (struct shown){0};
    REAL(SDL_DestroyTexture)(t);
}

// ---- own pointer: with several monitors SDL can only show one on a single monitor
static int own = -1, visible = 1; static float px, py; static SDL_WindowID on;
static struct cur { SDL_Cursor *c; SDL_Surface *s; int hx, hy; } curs[64], *cur; static unsigned generation = 1;
static struct tex { SDL_Renderer *r; SDL_Texture *t; unsigned gen; int w, h; } texs[16];
static SDL_Surface *arrow(void) {
    static SDL_Surface *s;
    if (!s && (s = SDL_CreateSurface(14, 20, SDL_PIXELFORMAT_ARGB8888)))
        for (int y = 0; y < 18; y++) for (int x = 0; x <= y * 2 / 3; x++) {
            int edge = x == 0 || x >= y * 2 / 3 - 1 || y > 15; SDL_WriteSurfacePixel(s, x, y, edge ? 0 : 255, edge ? 0 : 255, edge ? 0 : 255, 255); }
    return s;
}
static void arrange(void) {                                // main thread: where are the windows?
    static long last; long now = now_us(); int n = 0;
    if (own >= 0 && now - last < 300000) return;
    last = now;
    SDL_Window **w = SDL_GetWindows(&n); int wanted = n > 1;
    pthread_mutex_lock(&rlock);
    for (int i = 0; i < nwins; i++) { int keep = 0; for (int j = 0; j < n; j++) keep |= SDL_GetWindowID(w[j]) == wins[i].id; if (!keep) wins[i--] = wins[--nwins]; }
    for (int i = 0; i < n; i++) {
        struct win *x = win_for(SDL_GetWindowID(w[i])); if (!x) continue;
#ifdef TEST_NO_LEASE
        SDL_GetWindowSize(w[i], &x->r.w, &x->r.h); x->r.x = 0; for (int j = 0; j < n; j++) if (SDL_GetWindowID(w[j]) < x->id) x->r.x += x->r.w;
#else
        SDL_GetDisplayBounds(SDL_GetDisplayForWindow(w[i]), &x->r);
#endif
    }
    if (wanted && own != 1 && nwins) { px = wins[0].r.x + wins[0].r.w / 2; py = wins[0].r.y + wins[0].r.h / 2; on = wins[0].id; }
    pthread_mutex_unlock(&rlock);
    if (wanted) for (int i = 0; i < n; i++) if (!SDL_GetWindowRelativeMouseMode(w[i])) SDL_SetWindowRelativeMouseMode(w[i], true);
    if (own == 1 && !wanted) for (int i = 0; i < n; i++) SDL_SetWindowRelativeMouseMode(w[i], !visible);
    if (own != wanted) { own = wanted; if (own) LOG("%d monitors, drawing the pointer\n", n); }
    SDL_free(w);
}
static struct win *move_to(float x, float y) {             // nearest point on any monitor; rlock held
    struct win *best = NULL; float bx = 0, by = 0, bd = 0;
    for (int i = 0; i < nwins; i++) {
        SDL_Rect r = wins[i].r; if (!r.w) continue;
        float cx = SDL_clamp(x, r.x, r.x + r.w - 1), cy = SDL_clamp(y, r.y, r.y + r.h - 1), d = (cx - x) * (cx - x) + (cy - y) * (cy - y);
        if (!best || d < bd) { best = &wins[i]; bx = cx; by = cy; bd = d; }
    }
    if (best) { px = bx; py = by; }
    return best;
}
static void show_again(SDL_WindowID id);
int SDL_PeepEvents(SDL_Event *e, int n, SDL_EventAction action, Uint32 min, Uint32 max) {
    int got = REAL(SDL_PeepEvents)(e, n, action, min, max);
    if (action != SDL_GETEVENT || got < 1 || !e) return got;
    arrange();
    for (int i = 0; i < got; i++) if (e[i].type == SDL_EVENT_WINDOW_EXPOSED && e[i].window.data1 == AGAIN) show_again(e[i].window.windowID);
    if (own != 1) return got;
    for (int i = 0; i < got; i++) {
        Uint32 t = e[i].type; int motion = t == SDL_EVENT_MOUSE_MOTION;
        if (!motion && t != SDL_EVENT_MOUSE_BUTTON_DOWN && t != SDL_EVENT_MOUSE_BUTTON_UP && t != SDL_EVENT_MOUSE_WHEEL) continue;
        pthread_mutex_lock(&rlock);
        SDL_WindowID before = on;
        struct win *w = motion && visible ? move_to(px + e[i].motion.xrel, py + e[i].motion.yrel) : win_for(on);
        if (!w && nwins) w = &wins[0];
        float x = 0, y = 0;
        if (w) { on = w->id; x = px - w->r.x; y = py - w->r.y; if (motion && visible) { w->dirty = 1; w->todo = 2; } }
        pthread_mutex_unlock(&rlock);
        if (before != on) touch(before);
        if (motion) { e[i].motion.windowID = on; e[i].motion.x = x; e[i].motion.y = y; }
        else if (t == SDL_EVENT_MOUSE_WHEEL) { e[i].wheel.windowID = on; e[i].wheel.mouse_x = x; e[i].wheel.mouse_y = y; }
        else { e[i].button.windowID = on; e[i].button.x = x; e[i].button.y = y; }
    }
    return got;
}
SDL_Cursor *SDL_CreateColorCursor(SDL_Surface *s, int hx, int hy) {
    SDL_Cursor *c = REAL(SDL_CreateColorCursor)(s, hx, hy);
    for (int i = 0; c && i < 64; i++) if (!curs[i].c) { curs[i] = (struct cur){c, SDL_DuplicateSurface(s), hx, hy}; break; }
    return c;
}
void SDL_DestroyCursor(SDL_Cursor *c) {
    for (int i = 0; c && i < 64; i++) if (curs[i].c == c) {
        if (cur == &curs[i]) { cur = NULL; generation++; }
        SDL_DestroySurface(curs[i].s); curs[i] = (struct cur){0}; }
    REAL(SDL_DestroyCursor)(c);
}
bool SDL_SetCursor(SDL_Cursor *c) {
    struct cur *now = NULL;
    for (int i = 0; c && i < 64; i++) if (curs[i].c == c) now = &curs[i];
    if (c && now != cur) { cur = now; generation++; touch(on); }
    return REAL(SDL_SetCursor)(c);
}
void SDL_WarpMouseInWindow(SDL_Window *w, float x, float y) { if (own != 1) REAL(SDL_WarpMouseInWindow)(w, x, y); }
// Games hide the pointer and need movement instead of positions, or the view stops at the screen edge.
static void relative(bool yes) {
    pthread_mutex_lock(&rlock); SDL_WindowID id = nwins ? wins[0].id : 0; pthread_mutex_unlock(&rlock);
    SDL_Window *w = id ? SDL_GetWindowFromID(id) : NULL;
    if (w) SDL_SetWindowRelativeMouseMode(w, yes);
}
bool SDL_HideCursor(void) { visible = 0; if (own == 1) { touch(on); return true; } relative(true); return REAL(SDL_HideCursor)(); }
bool SDL_ShowCursor(void) { visible = 1; if (own == 1) { touch(on); return true; } relative(false); return REAL(SDL_ShowCursor)(); }

static void draw_pointer(SDL_Renderer *r, SDL_Rect area) {
    struct tex *t = NULL; SDL_Surface *s = cur && cur->s ? cur->s : arrow();
    for (int i = 0; i < 16 && !t; i++) if (texs[i].r == r) t = &texs[i];
    for (int i = 0; i < 16 && !t; i++) if (!texs[i].r) t = &texs[i];
    if (!t || !s) return;
    if (t->r != r || t->gen != generation) {
        if (t->r == r && t->t) SDL_DestroyTexture(t->t);
        *t = (struct tex){r, REAL(SDL_CreateTextureFromSurface)(r, s), generation, s->w, s->h};
        if (t->t) SDL_SetTextureBlendMode(t->t, SDL_BLENDMODE_BLEND);
    }
    SDL_FRect d = {(int)px - area.x - (cur ? cur->hx : 0), (int)py - area.y - (cur ? cur->hy : 0), t->w, t->h};
    if (t->t) REAL(SDL_RenderTexture)(r, t->t, NULL, &d);
}
void SDL_DestroyRenderer(SDL_Renderer *r) {
    for (int i = 0; i < 16; i++) if (shown[i].r == r) shown[i] = (struct shown){0};
    for (int i = 0; i < 16; i++) if (texs[i].r == r) texs[i] = (struct tex){0};   // SDL frees the texture
    REAL(SDL_DestroyRenderer)(r);
}
bool SDL_RenderPresent(SDL_Renderer *r) {
    SDL_WindowID id = SDL_GetWindowID(SDL_GetRenderWindow(r));
    pthread_mutex_lock(&rlock);
    struct win *w = win_for(id); long now = now_us(); int skip = 0; SDL_Rect area = {0};
    if (w) {
        skip = now - w->began < 14000 || now - w->ended < 5000;
        if (!w->asked) w->todo = 2; else if (!skip) w->todo--;
        w->asked = 0; w->dirty = skip; area = w->r;
        if (!skip) w->began = now;
    }
    pthread_mutex_unlock(&rlock);
    if (skip) return true;
    if (own == 1 && visible && on == id) draw_pointer(r, area);
    bool ok = REAL(SDL_RenderPresent)(r);
    long end = now_us();
    pthread_mutex_lock(&rlock); if ((w = win_for(id))) w->ended = end; pthread_mutex_unlock(&rlock);
    if (end - now > 300000) LOG("slow picture: %ld ms\n", (end - now) / 1000);
    return ok;
}
static void show_again(SDL_WindowID id) {                  // main thread
    SDL_Window *w = REAL(SDL_GetWindowFromID)(id); SDL_Renderer *r = w ? REAL(SDL_GetRenderer)(w) : NULL;
    for (int i = 0; r && i < 16; i++) if (shown[i].r == r) {
        SDL_Texture *before = REAL(SDL_GetRenderTarget)(r);
        REAL(SDL_SetRenderTarget)(r, NULL); REAL(SDL_RenderTexture)(r, shown[i].t, NULL, NULL);
        SDL_RenderPresent(r); REAL(SDL_SetRenderTarget)(r, before); return;
    }
}
static void *redraw(void *arg) {
    for (;;) {
        nanosleep(&(struct timespec){.tv_nsec = 5000000}, NULL);
        SDL_WindowID send[16]; int n = 0;
        pthread_mutex_lock(&rlock);
        long now = now_us();
        for (int i = 0; i < nwins; i++) {
            struct win *w = &wins[i];
            if (w->asked && now - w->asked_at > 500000) w->asked = 0;      // the client ignored it
            if (w->todo > 0 && !w->asked && now - w->began > 16000 && now - w->ended > (w->dirty ? 6000 : 30000)) {
                w->asked = 1; w->asked_at = now; send[n++] = w->id; }
        }
        pthread_mutex_unlock(&rlock);
        for (int i = 0; i < n; i++) { SDL_Event e = {0}; e.window.type = SDL_EVENT_WINDOW_EXPOSED; e.window.windowID = send[i]; e.window.data1 = AGAIN; REAL(SDL_PushEvent)(&e); }
    }
    return arg;
}
