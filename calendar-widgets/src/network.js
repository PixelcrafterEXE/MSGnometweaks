// Whether the computer is in a network, such as "192.168.1.0/24"
import Gio from 'gi://Gio';

// "192.168.1" and "192.168.1.*" mean the same as "192.168.1.0/24"
function toMask(text) {
    const parts = text.replace(/(\.\*)+$|\.$/, '').split('.');
    if (/^\d+(\.\d+){0,2}$/.test(parts.join('.')))
        text = `${[...parts, 0, 0, 0].slice(0, 4).join('.')}/${parts.length * 8}`;
    return Gio.InetAddressMask.new_from_string(text);
}

// Several are separated by commas. Throws when one can't be read.
export const toMasks = text => text.split(',').map(t => t.trim()).filter(t => t).map(toMask);

// The address of this computer in the direction of the network. Nothing is sent for that, and over
// a VPN it is an address of the VPN.
function isIn(mask) {
    const network = mask.get_address();
    const socket = Gio.Socket.new(network.get_family(), Gio.SocketType.DATAGRAM, Gio.SocketProtocol.UDP);
    try {
        const bytes = network.to_string().split('.');
        const other = bytes.length === 4 ? `${bytes.slice(0, 3).join('.')}.${Number(bytes[3]) | 1}` : network.to_string();
        socket.connect(Gio.InetSocketAddress.new_from_string(other, 9), null);
        return mask.matches(socket.get_local_address().get_address());
    } catch {
        return false; // no way there
    } finally {
        socket.close();
    }
}

export function inNetworks(text) {
    try {
        return toMasks(text).some(isIn);
    } catch (e) {
        console.warn(`[calendar-widgets] The network “${text}”: ${e.message}`);
        return false;
    }
}
