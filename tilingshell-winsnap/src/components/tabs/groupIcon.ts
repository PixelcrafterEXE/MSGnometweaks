import { GdkPixbuf, Gio, GLib, Shell, St } from '../../gi/ext';
import { logger } from '../../utils/logger';
import { getAppOf } from './nativeTabs';
import TabGroup from './tabGroup';

const debug = logger('GroupIcon');
const MAX_SLICES = 6;
const DIVIDER_WIDTH = 0.02;

/** The applications of a group, without duplicates, in the order of the tabs */
export function getApps(group: TabGroup): Shell.App[] {
    const apps = group.windows
        .map((window) => getAppOf(window))
        .filter((app) => app !== null);
    return [...new Set(apps)];
}

export const isMixed = (group: TabGroup) => getApps(group).length > 1;

function loadIcon(app: Shell.App, size: number): GdkPixbuf.Pixbuf | null {
    const theme = new St.IconTheme();
    for (const icon of [
        app.get_icon(),
        new Gio.ThemedIcon({ name: 'application-x-executable' }),
    ]) {
        try {
            const pixbuf = (icon
                ? theme
                      .lookup_by_gicon(icon as any, size, St.IconLookupFlags.FORCE_SIZE)
                      ?.load_icon()
                : null) as GdkPixbuf.Pixbuf | null;
            if (!pixbuf) continue;
            const scaled =
                pixbuf.width === size && pixbuf.height === size
                    ? pixbuf
                    : pixbuf.scale_simple(
                          size,
                          size,
                          GdkPixbuf.InterpType.BILINEAR,
                      );
            return scaled?.add_alpha(false, 0, 0, 0) ?? null;
        } catch (e) {
            debug(`unable to load the icon of ${app.get_id()}: ${e}`);
        }
    }
    return null;
}

/** A disc cut in equal slices, one for each application, with its icon */
export function buildSlicedIcon(apps: Shell.App[], size: number): Gio.Icon | null {
    const icons = apps
        .slice(0, MAX_SLICES)
        .map((app) => loadIcon(app, size))
        .filter((icon) => icon !== null);
    if (icons.length === 0) return null;

    const sources = icons.map((icon) => ({
        pixels: icon.get_pixels(),
        stride: icon.rowstride,
    }));
    const slice = (2 * Math.PI) / sources.length;
    const center = (size - 1) / 2;
    const radius = size / 2;
    const result = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const dx = x - center;
            const dy = y - center;
            const distance = Math.hypot(dx, dy);
            // smooth the border of the disc
            const coverage = Math.min(1, Math.max(0, radius - distance));
            if (coverage === 0) continue;

            // the first slice begins at the bottom and goes clockwise, so that
            // two applications are side by side
            const angle = (Math.atan2(-dx, dy) + 2 * Math.PI) % (2 * Math.PI);
            const index = Math.min(
                sources.length - 1,
                Math.floor(angle / slice),
            );
            const inside = angle - index * slice;
            const toEdge =
                sources.length > 1
                    ? distance * Math.sin(Math.min(inside, slice - inside, 1.57))
                    : size;
            const { pixels, stride } = sources[index];
            const from = y * stride + x * 4;
            const to = (y * size + x) * 4;
            const isDivider = toEdge < size * DIVIDER_WIDTH;
            const alpha = isDivider ? 0 : pixels[from + 3] / 255;
            const background = isDivider ? 255 : 70;
            for (let c = 0; c < 3; c++) {
                result[to + c] = Math.round(
                    pixels[from + c] * alpha + background * (1 - alpha),
                );
            }
            result[to + 3] = Math.round(255 * coverage);
        }
    }
    const pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(
        new GLib.Bytes(result) as any,
        GdkPixbuf.Colorspace.RGB,
        true,
        8,
        size,
        size,
        size * 4,
    );
    const [saved, png] = pixbuf.save_to_bufferv('png', [], []);
    return saved ? new Gio.BytesIcon({ bytes: new GLib.Bytes(png) as any }) : null;
}

/** The names of the applications of the group */
export const getGroupName = (group: TabGroup) =>
    getApps(group)
        .map((app) => app.get_name())
        .join(' + ');
