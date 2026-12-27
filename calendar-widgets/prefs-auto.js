// The auto-entities card: a list that Home Assistant puts together. Its filters become a template,
// so that Home Assistant tells the widget which devices fit, and again whenever that changes.

// Jinja reads the same strings, but not these escapes
const quote = value => JSON.stringify(String(value));
const escaped = value => value.replace(/[.+?^${}()|[\]\\/]/g, '\\$&').replace(/\*/g, '.*');

// Whether an expression fits to what a filter says: "on", "light.*", "/kitchen|bath/" or "> 20"
function fits(expression, wanted) {
    if (Array.isArray(wanted))
        return `(${wanted.map(w => fits(expression, w)).join(' or ')})`;
    const plain = `(${expression})|string`;
    if (typeof wanted === 'boolean')
        return `(${plain})|lower == ${quote(wanted)}`;
    if (typeof wanted === 'number')
        return `(${expression})|float(none) == ${wanted}`;
    if (typeof wanted !== 'string')
        throw new Error('a filter that is not known');
    if (/^\/.*\/$/.test(wanted))
        return `(${plain}) is search(${quote(wanted.slice(1, -1))})`;
    const compared = wanted.match(/^(<=|>=|==|!=|<|>|=|!)\s*(.+)$/);
    if (compared) {
        const sign = {'=': '==', '!': '!='}[compared[1]] ?? compared[1];
        const number = Number(compared[2]);
        if (!Number.isNaN(number))
            return `((${expression})|float(none) is not none and (${expression})|float(0) ${sign} ${number})`;
        if (['==', '!='].includes(sign))
            return `(${plain}) ${sign} ${quote(compared[2])}`;
        throw new Error('a comparison that is not known');
    }
    return wanted.includes('*') ? `(${plain}) is match(${quote(`${escaped(wanted)}$`)})` : `(${plain}) == ${quote(wanted)}`;
}

const either = (expressions, wanted) => `(${expressions.map(e => fits(e, wanted)).join(' or ')})`;
const list = value => Array.isArray(value) ? value : [value];

const TESTS = {
    domain: v => fits('s.domain', v),
    entity_id: v => fits('s.entity_id', v),
    state: v => fits('s.state', v),
    name: v => fits('s.name', v),
    area: v => either(["area_name(s.entity_id) or ''", "area_id(s.entity_id) or ''"], v),
    floor: v => either(["floor_name(s.entity_id) or ''", "floor_id(s.entity_id) or ''"], v),
    device: v => either([`device_attr(s.entity_id, 'name_by_user') or ''`, `device_attr(s.entity_id, 'name') or ''`, "device_id(s.entity_id) or ''"], v),
    device_manufacturer: v => fits(`device_attr(s.entity_id, 'manufacturer') or ''`, v),
    device_model: v => fits(`device_attr(s.entity_id, 'model') or ''`, v),
    integration: v => `(${list(v).map(i => `s.entity_id in integration_entities(${quote(i)})`).join(' or ')})`,
    label: v => `(${list(v).map(l => `${quote(l)} in labels(s.entity_id) or ${quote(l)} in labels(s.entity_id)|map('label_name')|list`).join(' or ')})`,
    group: v => `(${list(v).map(g => `s.entity_id in (state_attr(${quote(g)}, 'entity_id') or [])`).join(' or ')})`,
    attributes: v => all(Object.entries(v).map(([path, wanted]) =>
        fits(path.split(':').reduce((from, key) => `(${from}).get(${quote(key.trim())}, {})`, 's.attributes'), wanted))),
    not: v => `not ${rule(v)}`,
    or: v => `(${list(v).map(rule).join(' or ')})`,
    and: v => all(list(v).map(rule)),
};
// They change how the row looks or its place, not whether it is there
const NO_TESTS = ['options', 'sort'];

const all = tests => tests.length ? `(${tests.join(' and ')})` : 'true';

function rule(filter) {
    return all(Object.entries(filter).filter(([key]) => !NO_TESTS.includes(key)).map(([key, value]) => {
        const test = TESTS[key.split(' ')[0]];
        if (!test)
            throw new Error(`the filter “${key}”`);
        return test(value);
    }));
}

function found(filters, without = []) {
    const loops = filters.map(filter => {
        // Home Assistant looks at a single domain far more often than at the whole house
        const domain = /^\w+$/.test(filter.domain ?? '') ? `states.${filter.domain}` : 'states';
        const name = typeof filter.options?.name === 'string' ? filter.options.name : '';
        return `{% for s in ${domain} if ${rule(filter)}${without.map(w => ` and not ${rule(w)}`).join('')} %}` +
            `{% set ns.found = ns.found + [{'entity': s.entity_id, 'name': ${quote(name)}}] %}{% endfor %}`;
    });
    return `{% set ns = namespace(found=[]) %}${loops.join('')}{{ ns.found }}`;
}

const SORTS = ['none', 'domain', 'entity_id', 'friendly_name', 'name', 'state', 'attribute', 'last_changed'];
const LISTS = ['entities', 'glance'];
const TILES = ['grid', 'vertical-stack', 'horizontal-stack'];

// What src/home.js draws. Throws with the part that it doesn't know.
export function autoCard(config) {
    const {card = {type: 'entities'}, filter = {}, sort, entities = [], show_empty: empty = true} = config;
    if (![...LISTS, ...TILES].includes(card.type))
        throw new Error(`a card of the kind “${card.type}” in it`);
    if (sort?.method && !SORTS.includes(sort.method))
        throw new Error(`the order “${sort.method}”`);
    const exclude = filter.exclude ?? [];
    const include = (filter.include ?? []).filter(f => !f.type);
    const templates = [];
    if (filter.template)
        templates.push(filter.template);
    if (include.length)
        templates.push(found(include, exclude));
    return {
        kind: 'auto', look: TILES.includes(card.type) ? 'tiles' : 'list',
        title: typeof card.title === 'string' ? card.title : '', empty, templates,
        without: filter.template && exclude.length ? found(exclude) : '',
        first: entities.map(e => typeof e === 'string' ? {entity: e, name: ''} : {entity: e?.entity, name: e?.name ?? ''}).filter(e => e.entity),
        sort: sort ? {
            method: sort.method ?? 'none', attribute: sort.attribute ?? '', reverse: !!sort.reverse, numeric: !!sort.numeric,
            first: sort.first ?? 0, count: sort.count ?? 0,
        } : null,
    };
}
