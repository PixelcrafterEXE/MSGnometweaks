// Reads the events and to-dos for helper.js and writes to-dos, as a process of its own:
// Evolution Data Server can crash its process when objects are released, which must not
// be the shell. Requests and answers are lines of JSON. A line {"changed": "todos"} or
// {"changed": "events"} tells that a list or calendar that was slow to open is there now.
import ECal from 'gi://ECal?version=2.0';
import EDataServer from 'gi://EDataServer?version=1.2';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import ICalGLib from 'gi://ICalGLib';

const FRESH = 5 * 60 * 1000; // milliseconds until the servers are asked again
const LOOKS = [1000, 4000, 10000]; // after that, as what is new comes in later
const PATIENCE = 700; // milliseconds that an answer waits for slow lists
const DO_NOT_WAIT = 0xffffffff; // for the server, GNOME has a copy of the lists

const registry = EDataServer.SourceRegistry.new_sync(null);
const clients = new Map();
const todos = new Map();
const asked = new Map(); // when each list was last loaded from its server
const announced = new Set(); // slow lists, each is only announced once

const local = ECal.util_get_system_timezone() ?? ICalGLib.Timezone.get_utc_timezone();

function lists(hidden) {
    return registry.list_sources(EDataServer.SOURCE_EXTENSION_TASK_LIST)
        .filter(s => registry.check_enabled(s) && !hidden.includes(s.get_uid()));
}

// Those that are switched on in the calendar app, like the shell does
function calendars() {
    return registry.list_sources(EDataServer.SOURCE_EXTENSION_CALENDAR)
        .filter(s => registry.check_enabled(s) &&
            s.get_extension(EDataServer.SOURCE_EXTENSION_CALENDAR).get_selected());
}

const later = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve(null);
    return GLib.SOURCE_REMOVE;
}));

function connect(source, type = ECal.ClientSourceType.TASKS) {
    const uid = source.get_uid();
    if (!clients.has(uid)) {
        const client = new Promise((resolve, reject) => {
            ECal.Client.connect(source, type, DO_NOT_WAIT, null, (_o, result) => {
                try {
                    resolve(ECal.Client.connect_finish(result));
                } catch (e) {
                    clients.delete(uid); // try again next time
                    reject(e);
                }
            });
        });
        clients.set(uid, client);
    }
    return clients.get(uid);
}

function openTodos(client) {
    return new Promise((resolve, reject) => {
        client.get_object_list_as_comps('(not (is-completed?))', null, (_o, result) => {
            try {
                resolve({client, components: client.get_object_list_as_comps_finish(result)[1].map(c => c.get_icalcomponent())});
            } catch (e) {
                reject(e);
            }
        });
    });
}

// GNOME doesn't load all lists by itself. Those of Google can stay empty until someone asks.
async function renew(uid, client, components) {
    if (Date.now() - (asked.get(uid) ?? 0) < FRESH || !client.check_refresh_supported())
        return;
    asked.set(uid, Date.now());
    const text = list => list.map(c => c.as_ical_string()).sort().join();
    let before = text(components);
    await new Promise((resolve, reject) => client.refresh(null, (_o, result) => {
        try {
            resolve(client.refresh_finish(result));
        } catch (e) {
            reject(e);
        }
    }));
    for (const wait of LOOKS) {
        await later(wait);
        const now = text((await openTodos(client)).components);
        if (now !== before)
            print(JSON.stringify({changed: 'todos'}));
        before = now;
    }
}

async function open(source) {
    const client = await connect(source);
    const opened = await openTodos(client);
    renew(source.get_uid(), client, opened.components).catch(e => {
        asked.delete(source.get_uid());
        printerr(`todos can't be loaded: ${e.message}`);
    });
    return opened;
}

function dueDate(component) {
    const time = component.get_due();
    if (!time || time.is_null_time())
        return null;
    if (time.is_utc())
        return GLib.DateTime.new_from_unix_local(time.as_timet()).format('%Y-%m-%d');
    return [time.get_year(), time.get_month(), time.get_day()].map(n => String(n).padStart(2, '0')).join('-');
}

// Opens the sources at the same time, and leaves out those that fail or take too long
async function gather(kind, sources, read) {
    let failed = 0;
    const results = await Promise.all(sources.map(async source => {
        const uid = source.get_uid();
        const opened = read(source).catch(e => {
            printerr(`${kind} can't be read: ${e.message}`);
            return 'failed';
        });
        const result = await Promise.race([opened, later(announced.has(uid) ? 5 * PATIENCE : PATIENCE)]);
        if (!result && !announced.has(uid)) {
            opened.then(late => {
                if (late === 'failed' || announced.has(uid))
                    return;
                announced.add(uid);
                print(JSON.stringify({changed: kind}));
            });
        }
        if (!result || result === 'failed') {
            failed++;
            return null;
        }
        return result;
    }));
    return {failed, results: results.filter(r => r)};
}

function property(component, kind) {
    return component.get_first_property(ICalGLib.PropertyKind[kind]);
}

function categories(component) {
    const names = [];
    const kind = ICalGLib.PropertyKind.CATEGORIES_PROPERTY;
    for (let p = component.get_first_property(kind); p; p = component.get_next_property(kind))
        names.push(...(p.get_categories() ?? '').split(','));
    return names.map(n => n.trim()).filter(n => n);
}

// Seconds. A whole day starts at midnight here, wherever the event was made.
function seconds(time) {
    if (time.is_date())
        return GLib.DateTime.new_local(time.get_year(), time.get_month(), time.get_day(), 0, 0, 0).to_unix();
    return time.as_timet_with_zone(time.is_utc() ? null : time.get_timezone() ?? local);
}

function organizer(component) {
    const found = property(component, 'ORGANIZER_PROPERTY');
    const name = found?.get_first_parameter(ICalGLib.ParameterKind.CN_PARAMETER)?.get_cn();
    return name || (found?.get_organizer() ?? '').replace(/^mailto:/i, '');
}

async function occurrences(source, from, to) {
    const client = await connect(source, ECal.ClientSourceType.EVENTS);
    client.set_default_timezone(local);
    const color = source.get_extension(EDataServer.SOURCE_EXTENSION_CALENDAR).dup_color();
    const calendar = source.get_display_name();
    const events = [];
    client.generate_instances_sync(from, to, null, (component, start, end) => {
        if (component.get_status() === ICalGLib.PropertyStatus.CANCELLED)
            return true;
        const priority = property(component, 'PRIORITY_PROPERTY')?.get_priority() ?? 0;
        events.push({
            uid: component.get_uid(),
            title: component.get_summary() ?? '',
            place: component.get_location() ?? '',
            start: seconds(start),
            end: seconds(end),
            allDay: start.is_date(),
            color: property(component, 'COLOR_PROPERTY')?.get_color() ?? null,
            calendarColor: color,
            important: priority >= 1 && priority <= 4,
            categories: categories(component),
            calendar,
            notes: (component.get_description() ?? '').slice(0, 3000),
            url: property(component, 'URL_PROPERTY')?.get_url() ?? '',
            organizer: organizer(component),
            guests: component.count_properties(ICalGLib.PropertyKind.ATTENDEE_PROPERTY),
            repeats: component.count_properties(ICalGLib.PropertyKind.RRULE_PROPERTY) > 0,
        });
        return true;
    });
    return events;
}

const commands = {
    // Every occurrence that touches the time between from and to, in seconds
    async events({from, to}) {
        const sources = calendars();
        const {failed, results} = await gather('events', sources, s => occurrences(s, from, to));
        const events = new Map();
        // The same calendar can be there twice, when a server was added in two accounts
        results.flat().forEach(e => events.set(`${e.uid} ${e.start}`, e));
        return {calendars: sources.length, failed, events: [...events.values()]};
    },

    async list({hidden}) {
        const sources = lists(hidden);
        const {failed, results} = await gather('todos', sources, open);
        todos.clear();
        for (const {client, components} of results) {
            for (const component of components) {
                // The same list can be there twice, when a server was added in two accounts
                if (!todos.has(component.get_uid()) && component.get_status() !== ICalGLib.PropertyStatus.CANCELLED)
                    todos.set(component.get_uid(), {client, component});
            }
        }
        return {
            lists: sources.length, failed,
            todos: [...todos].map(([uid, {component}]) => ({uid, title: component.get_summary() ?? '', due: dueDate(component)})),
        };
    },

    // Undo writes back what was there before, which also works for repeating to-dos
    done({uid, done}) {
        const {client, component} = todos.get(uid);
        const changed = component.clone();
        if (done)
            ECal.util_mark_task_complete_sync(changed, Math.floor(Date.now() / 1000), client, null);
        client.modify_object_sync(changed, ECal.ObjModType.ALL, ECal.OperationFlags.NONE, null);
    },

    async add({title, hidden, wanted}) {
        const sources = lists(hidden);
        const first = wanted || registry.ref_default_task_list()?.get_uid();
        let client = null;
        for (const source of [...sources.filter(s => s.get_uid() === first), ...sources]) {
            client = await Promise.race([connect(source).catch(() => null), later(5 * PATIENCE)]);
            // Rather fail than put it into another list than the chosen one
            if (client?.is_readonly() === false || source.get_uid() === wanted)
                break;
        }
        if (!client || client.is_readonly())
            throw new Error('the list can\'t be written to');
        const component = ICalGLib.Component.new_vtodo();
        component.set_uid(GLib.uuid_string_random());
        component.set_summary(title);
        client.create_object_sync(component, ECal.OperationFlags.NONE, null);
    },
};

async function answer(id, command, args) {
    try {
        print(JSON.stringify({id, result: await commands[command](args) ?? null}));
    } catch (e) {
        print(JSON.stringify({id, error: e.message}));
    }
}

const input = new Gio.DataInputStream({base_stream: new GioUnix.InputStream({fd: 0})});
const loop = new GLib.MainLoop(null, false);
const read = () => input.read_line_async(GLib.PRIORITY_DEFAULT, null, (_s, result) => {
    const [line] = input.read_line_finish_utf8(result);
    if (line === null) {
        loop.quit();
        return;
    }
    const {id, command, ...args} = JSON.parse(line);
    answer(id, command, args);
    read();
});
read();
loop.run();
// It crashes when it is only freed at the end of the program
registry.run_dispose();
