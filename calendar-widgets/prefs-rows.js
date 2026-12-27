// Shared by the pages of the preferences
import Secret from 'gi://Secret';

const run = (object, method, ...args) => new Promise((resolve, reject) => {
    object[method](...args, null, (source, result) => {
        try {
            resolve((typeof object[`${method}_finish`] === 'function' ? object : source)[`${method}_finish`](result));
        } catch (e) {
            reject(e);
        }
    });
});

// After a restart of the keyring, the connection that this process still has is of no use
export async function keyring(use) {
    try {
        return await use();
    } catch {
        Secret.Service.disconnect();
        return use();
    }
}

// The keyring that is locked, or null. It stays locked after a login with a fingerprint, for example
async function lockedKeyring() {
    // Not the shared connection, which may be from before a restart of the keyring
    const service = await run(Secret.Service, 'open', Secret.Service.$gtype, null, Secret.ServiceFlags.LOAD_COLLECTIONS);
    const keyring = service.get_collections().find(c => c.get_object_path().endsWith('/login'));
    return keyring?.get_locked() ? {service, keyring} : null;
}

export const isLocked = async () => await lockedKeyring() !== null;

// GNOME asks for the password
export async function unlock() {
    const found = await lockedKeyring();
    if (found)
        await run(found.service, 'unlock', [found.keyring]);
    if (await isLocked())
        throw new Error('locked');
}

// What went wrong while a key was saved
export function saveProblem(error) {
    return /locked|dismissed|cancel/i.test(error.message)
        ? 'Not saved, because your keyring is locked. Apply it again, and enter your login password when asked' : error.message;
}

// Entry rows take a new text for one that is not applied yet, and would keep their button
export function setText(row, text) {
    row.show_apply_button = false;
    row.text = text;
    row.show_apply_button = true;
}
