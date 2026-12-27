// Cards of the dashboards of Home Assistant. They are read once, when the button is pressed. The
// menu draws them itself, because a browser for the real ones would use a lot of battery.
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {HomeLink} from './homelink.js';
import {toMasks} from './network.js';
import {autoCard} from './prefs-auto.js';

const STACKS = ['vertical-stack', 'horizontal-stack', 'grid', 'conditional'];
const SINGLE = ['tile', 'button', 'light', 'entity', 'sensor', 'gauge'];
const KINDS = {tile: 'Button', media: 'Player', climate: 'Thermostat', entities: 'List', auto: 'Automatic list', wall: 'Covers of Music Assistant'};

const escape = text => GLib.markup_escape_text(text, -1);
const text = value => typeof value === 'string' ? value : '';

// Views have cards, or sections with cards, and stacks have cards again
function leaves(view) {
    const found = [];
    const walk = card => {
        if (!card || typeof card !== 'object')
            return;
        if (STACKS.includes(card.type))
            [...card.cards ?? [], card.card].forEach(walk);
        else if (card.type)
            found.push(card);
    };
    [...view.cards ?? [], ...(view.sections ?? []).flatMap(s => s.cards ?? [])].forEach(walk);
    return found;
}

// What src/home.js draws, or null
function toOwn(card) {
    const {entity} = card;
    const name = text(card.name);
    if (card.type === 'media-control' && entity)
        return {kind: 'media', entity, name};
    if (card.type === 'thermostat' && entity)
        return {kind: 'climate', entity, name};
    if (SINGLE.includes(card.type) && entity) {
        const brightness = card.type === 'light' || (card.features ?? []).some(f => f.type === 'light-brightness');
        return {kind: 'tile', entity, name, brightness};
    }
    if (['entities', 'glance'].includes(card.type)) {
        const items = (card.entities ?? []).map(e => typeof e === 'string' ? {entity: e, name: ''} : {entity: e?.entity, name: text(e?.name)})
            .filter(e => typeof e.entity === 'string');
        return items.length ? {kind: 'entities', title: text(card.title), items} : null;
    }
    if (card.type === 'custom:auto-entities')
        return autoCard(card);
    if (card.type === 'custom:mass-coverwall-card')
        return wallCard(card);
    return null;
}

const keyOf = card => `${card.kind} ${card.media ? `${card.media} ${card.order} ` : ''}${card.entity ?? (card.items ? card.items.map(i => i.entity).join(' ') : JSON.stringify([card.templates, card.first]))}`;

// Covers that play with a click
function wallCard(card) {
    const entities = [card.entity_id ?? []].flat().filter(e => typeof e === 'string');
    if (!entities.length)
        throw new Error('it has no player, or a template for it');
    return {
        kind: 'wall', entity: entities[0], entities, name: '', media: card.media_type ?? 'playlist', order: card.order_by ?? 'timestamp_added_desc',
        // Widths are given in twelfths
        columns: Math.min(6, Math.max(1, Math.round(12 / (Number(card.item_size) || 3)))), rows: Math.min(4, Number(card.rows) || 2),
        manual: (card.manual_items ?? []).map(i => typeof i === 'string' ? {uri: i} : {uri: i?.uri, name: text(i?.label), image: text(i?.image)}).filter(i => i.uri),
        enqueue: card.enqueue ?? 'play', shuffle: !!card.shuffle,
    };
}

export function networkGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Only at home', description: 'Hides the widget outside of a network, such as 192.168.1.0/24. A VPN to it doesn’t count.',
    });
    const entry = new Adw.EntryRow({
        title: 'Network (empty: shown everywhere)', show_apply_button: true, text: settings.get_string('home-network'),
    });
    entry.connect('changed', () => entry.remove_css_class('error'));
    entry.connect('apply', () => {
        try {
            // Written the way it is understood
            entry.text = toMasks(entry.text).map(m => m.to_string()).join(', ');
            settings.set_string('home-network', entry.text);
        } catch {
            entry.add_css_class('error');
        }
    });
    group.add(entry);
    return group;
}

export function cardsGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Cards', description: 'Fetch the dashboards of Home Assistant and choose cards. Each page of a dashboard becomes a tab.',
    });
    const button = new Gtk.Button({label: 'Fetch', valign: Gtk.Align.CENTER, sensitive: false});
    group.header_suffix = button;
    let pages = [];
    try {
        pages = JSON.parse(settings.get_string('home-pages'));
    } catch {
        // Start again
    }
    let rows = [];
    let names = new Map();
    const title = card => card.name || card.title || names.get(card.entity) ||
        (card.items ? card.items.map(i => i.name || names.get(i.entity) || i.entity).join(', ') : card.entity ?? 'Automatic list');

    const show = found => {
        rows.forEach(r => group.remove(r));
        rows = found.map(({id, name, about, cards}) => {
            const row = new Adw.ExpanderRow({title: escape(name)});
            const chosen = new Set(pages.find(p => p.id === id)?.cards.map(keyOf) ?? []);
            const usable = cards.filter(c => c.own);
            const sync = () => {
                const part = chosen.size ? `${chosen.size} of ${usable.length} cards` : usable.length ? 'Not shown' : 'No cards that can be shown';
                row.subtitle = escape(about ? `${about} · ${part}` : part);
            };
            usable.forEach(({own}) => {
                const line = new Adw.SwitchRow({title: escape(title(own)), subtitle: KINDS[own.kind], active: chosen.has(keyOf(own))});
                line.connect('notify::active', () => {
                    if (line.active)
                        chosen.add(keyOf(own));
                    else
                        chosen.delete(keyOf(own));
                    const page = {id, name, cards: usable.map(c => c.own).filter(c => chosen.has(keyOf(c)))};
                    // In the order of the dashboards. Pages that are not listed now stay.
                    const others = pages.filter(p => !found.some(f => f.id === p.id));
                    pages = [...others, ...found.map(f => f.id === id ? page : pages.find(p => p.id === f.id))].filter(p => p?.cards.length);
                    settings.set_string('home-pages', JSON.stringify(pages));
                    sync();
                });
                row.add_row(line);
            });
            const foreign = [...new Set(cards.filter(c => !c.own).map(c => c.type.replace(/^custom:/, '') + (c.why ? `: ${c.why}` : '')))];
            if (foreign.length)
                row.add_row(new Adw.ActionRow({title: 'Only in Home Assistant itself', subtitle: escape(foreign.join(', ')), sensitive: false}));
            sync();
            group.add(row);
            return row;
        });
    };
    // Until they are fetched, those that were chosen
    const saved = () => pages.map(p => ({id: p.id, name: p.name, about: '', cards: p.cards.map(own => ({own}))}));
    show(saved());

    let server = null;
    const fetch = async () => {
        const link = new HomeLink(server.url, server.token, [], {onStates() {}, onLost() {}});
        try {
            const [boards, states] = await Promise.all([link.ask({type: 'lovelace/dashboards/list'}), link.ask({type: 'get_states'})]);
            names = new Map(states.map(s => [s.entity_id, s.attributes.friendly_name]));
            const found = [];
            const seen = new Set();
            for (const {url_path: path, title: board} of [{url_path: null, title: 'Overview'}, ...boards]) {
                let config = null;
                try {
                    config = await link.ask({type: 'lovelace/config', url_path: path, force: false});
                } catch {
                    // One that Home Assistant makes by itself has none
                }
                // The main dashboard can be in the list a second time
                const content = JSON.stringify(config);
                if (seen.has(content))
                    continue;
                seen.add(content);
                (config?.views ?? []).forEach((view, i) => found.push({
                    id: `${path ?? ''}/${view.path ?? i}`, name: text(view.title) || `Page ${i + 1}`, about: board,
                    cards: leaves(view).map(card => {
                        try {
                            return {own: toOwn(card), type: card.type};
                        } catch (e) {
                            return {own: null, type: card.type, why: e.message};
                        }
                    }),
                }));
            }
            // The same button can be on a page twice
            found.forEach(page => (page.cards = page.cards.filter((c, i, all) =>
                !c.own || all.findIndex(o => o.own && keyOf(o.own) === keyOf(c.own)) === i)));
            show(found);
            group.description = found.length ? 'Choose cards. Each page of a dashboard becomes a tab.'
                : 'There is no dashboard with cards of its own. Edit one in Home Assistant first.';
        } finally {
            link.close();
        }
    };
    button.connect('clicked', () => {
        button.sensitive = false;
        button.label = 'Fetching…';
        fetch().catch(e => (group.description = `That didn’t work: ${escape(e.message)}`)).then(() => {
            button.sensitive = true;
            button.label = 'Fetch again';
        });
    });
    return {
        group,
        connected(url, token) {
            server = {url, token};
            button.sensitive = true;
        },
    };
}
