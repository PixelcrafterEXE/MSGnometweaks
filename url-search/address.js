// Tells whether a text is a web address. Without imports of the shell, so that it runs in tests.
import GLib from 'gi://GLib';

const SCHEME = /^https?:\/\/[^\s/]+\S*$/i;
// Host, port, and what follows
const PLAIN = /^([^\s/:?#@]+)(:\d{1,5})?([/?#]\S*)?$/;
const LABEL = /^[a-z\d]([a-z\d-]*[a-z\d])?$/;
const IPV4 = /^((25[0-5]|2[0-4]\d|1?\d?\d)(\.(?!$)|$)){4}$/;

// text is the list of IANA, one in each line
export const readTlds = text => new Set(text.split('\n').filter(line => line && !line.startsWith('#')));

// The address with its scheme, or null
export function toAddress(text, tlds) {
    if (SCHEME.test(text))
        return text;
    const [, host, port] = PLAIN.exec(text) ?? [];
    if (!host)
        return null;
    // Mostly something on this computer or in its network
    if (host.toLowerCase() === 'localhost' || IPV4.test(host))
        return `http://${text}`;
    const labels = GLib.hostname_to_ascii(host)?.toLowerCase().replace(/\.$/, '').split('.') ?? [];
    if (labels.length < 2 || !labels.every(label => LABEL.test(label)) || !tlds.has(labels.at(-1)))
        return null;
    return `https://${text}`;
}
