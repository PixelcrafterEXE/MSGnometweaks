// Rain of the DWD from Bright Sky, an hour back and two hours ahead. It comes as numbers for squares
// of a kilometer, in the projection of the DWD, which are painted for the map here.
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {query} from './util.js';

const STEP = 15 * 60; // seconds
const BACK = 60 * 60;
const AHEAD = 2 * 60 * 60;
const LATTICE = 16; // pixels between two exact places, those between are close to a line
const AT_ONCE = 24; // rows
const FARTHEST = 600000; // meters
const HOURLY = 0.12; // millimeters in an hour for 1, which is 0.01 in 5 minutes
// From millimeters in an hour: red, green, blue, opacity
const COLORS = [
    [0.1, 150, 215, 255, 90], [0.5, 80, 170, 255, 150], [1, 40, 110, 245, 175], [2.5, 40, 190, 90, 185],
    [5, 250, 220, 50, 200], [10, 255, 140, 30, 210], [25, 235, 40, 40, 220], [50, 200, 30, 200, 230],
];

const RAD = Math.PI / 180;
const A = 6378137, B = 6356752.3142451802;
const E = Math.sqrt(1 - (B / A) ** 2);
const narrow = lat => Math.tan(Math.PI / 4 - lat / 2) / ((1 - E * Math.sin(lat)) / (1 + E * Math.sin(lat))) ** (E / 2);
const TRUE = 60 * RAD;
const SCALE = A * Math.cos(TRUE) / Math.sqrt(1 - (E * Math.sin(TRUE)) ** 2) / narrow(TRUE);

// Column and row in the grid of the DWD, whose middle meridian is 10° east. A whole number is the
// middle of a square.
export function toGrid(lat, lon) {
    const rho = SCALE * narrow(lat * RAD), angle = (lon - 10) * RAD;
    return [(rho * Math.sin(angle) + 543196.83521776402) / 1000, (rho * Math.cos(angle) - 3622588.8619310018) / 1000];
}

let colors = null;

function table() {
    if (colors)
        return colors;
    colors = new Uint8Array(1024 * 4);
    for (let value = 1; value < 1024; value++) {
        const rain = Math.max(COLORS[0][0], Math.min(COLORS.at(-1)[0], value * HOURLY));
        const next = Math.max(1, COLORS.findIndex(c => c[0] >= rain));
        const [low, high] = [COLORS[next - 1], COLORS[next]];
        const part = Math.log(rain / low[0]) / Math.log(high[0] / low[0]);
        for (let i = 0; i < 4; i++)
            colors[value * 4 + i] = Math.round(low[i + 1] + (high[i + 1] - low[i + 1]) * part);
    }
    return colors;
}

// Where the crossings of the lattice are in the grid
function places({left, top, width, height, world}) {
    const columns = Math.ceil(width / LATTICE) + 1, rows = Math.ceil(height / LATTICE) + 1;
    const points = new Float64Array(columns * rows * 2);
    for (let row = 0; row < rows; row++) {
        const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (top + row * LATTICE + 0.5) / world))) / RAD;
        for (let column = 0; column < columns; column++)
            points.set(toGrid(lat, (left + column * LATTICE + 0.5) / world * 360 - 180), (row * columns + column) * 2);
    }
    return {points, columns};
}

const idle = () => new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

async function paint(values, [top, left, bottom, right], {width, height}, {points, columns}) {
    const wide = right - left + 1, high = bottom - top + 1;
    const palette = table();
    const pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        // The shell can't draw anything else in the meantime
        if (y % AT_ONCE === 0)
            await idle();
        const row = Math.floor(y / LATTICE), v = (y % LATTICE) / LATTICE;
        for (let x = 0; x < width; x++) {
            const p = (row * columns + Math.floor(x / LATTICE)) * 2, u = (x % LATTICE) / LATTICE;
            const q = p + columns * 2;
            const a = (1 - u) * (1 - v), b = u * (1 - v), c = (1 - u) * v, d = u * v;
            const gx = points[p] * a + points[p + 2] * b + points[q] * c + points[q + 2] * d - left;
            const gy = points[p + 1] * a + points[p + 3] * b + points[q + 1] * c + points[q + 3] * d - top;
            const x0 = Math.floor(gx), y0 = Math.floor(gy);
            if (x0 < 0 || y0 < 0 || x0 >= wide - 1 || y0 >= high - 1)
                continue;
            const i = y0 * wide + x0, fx = gx - x0, fy = gy - y0;
            const rain = (values[i] * (1 - fx) + values[i + 1] * fx) * (1 - fy) + (values[i + wide] * (1 - fx) + values[i + wide + 1] * fx) * fy;
            if (rain < 0.5)
                continue;
            const color = Math.min(1023, Math.round(rain)) * 4, to = (y * width + x) * 4;
            pixels[to] = palette[color];
            pixels[to + 1] = palette[color + 1];
            pixels[to + 2] = palette[color + 2];
            pixels[to + 3] = palette[color + 3];
        }
    }
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(pixels), GdkPixbuf.Colorspace.RGB, true, 8, width, height, width * 4);
}

function unpack(text) {
    const bytes = new Gio.ZlibDecompressor({format: Gio.ZlibCompressorFormat.ZLIB}).convert_bytes(new GLib.Bytes(GLib.base64_decode(text)));
    return new Uint16Array(bytes.toArray().slice().buffer);
}

// One picture for each time
export async function brightSky(http, lat, lon, view) {
    const meters = 40075017 * Math.cos(lat * RAD) / view.world;
    const now = Math.floor(Date.now() / 1000);
    const iso = time => GLib.DateTime.new_from_unix_utc(time).format('%Y-%m-%dT%H:%M:%SZ');
    const {radar, bbox} = await http.json(query('https://api.brightsky.dev/radar', {
        // Some more, as its grid is turned against the map
        lat: lat.toFixed(2), lon: lon.toFixed(2),
        distance: Math.min(FARTHEST, Math.ceil(Math.hypot(view.width, view.height) / 2 * meters / 1000 + 5) * 1000),
        date: iso(now - BACK - 600), last_date: iso(now + AHEAD), format: 'compressed',
    }));
    const known = radar.map(r => ({time: Math.floor(Date.parse(r.timestamp) / 1000), packed: r.precipitation_5}));
    const present = known.findLast(r => r.time <= now);
    if (!present || known.at(-1).time < now + AHEAD / 2)
        throw new Error('Bright Sky has no forecast');
    const lattice = places(view);
    return known.filter(r => (r.time - present.time) % STEP === 0 && r.time >= present.time - BACK).map(({time, packed}) => ({
        time,
        load: () => paint(unpack(packed), bbox, view, lattice),
    }));
}
