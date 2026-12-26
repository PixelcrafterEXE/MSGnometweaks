/**
 * [winsnap fork] The extension that keeps the tabs of Chromium in windows of
 * their own, see appConfigurator.ts. The tab bar covers the tab strip, so the
 * windows that need several tabs get a button that lists them.
 */

const MANIFEST = `{
  "manifest_version": 3,
  "name": "No native tabs",
  "description": "Opens every new tab in its own window, so that Tiling Shell can group the windows into tabs.",
  "version": "1.1",
  "permissions": ["tabs"],
  "background": { "service_worker": "background.js" },
  "action": { "default_title": "Tabs of this window", "default_popup": "tabs.html" }
}
`;

const BACKGROUND = `// Move every new tab into its own window, unless it is the only one already.
// Popups become windows with a tab strip too: Tiling Shell covers the strips.
// The tabs of a tab group have to share a window: they stay, and the button
// lists them. Extensions such as Claude keep the tabs that they use in a group.
const NO_GROUP = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;
// an extension adds a tab to its group only after it was created
const GROUPING_MS = 400;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// one after the other, so that the last tab of a window stays in it
let queue = Promise.resolve();
function separate(tabId) {
    queue = queue.then(async () => {
        const tab = await chrome.tabs.get(tabId);
        if (tab.groupId !== NO_GROUP) return;
        const window = await chrome.windows.get(tab.windowId, { populate: true });
        const isPopup = window.type === 'popup';
        if (!isPopup && (window.type !== 'normal' || window.tabs.length < 2)) return;

        await chrome.windows.create({ tabId, focused: true });
    }).catch(() => {}); // the tab is gone
    return queue;
}

async function hasGroup(windowId) {
    const tabs = await chrome.tabs.query({ windowId });
    return tabs.some((tab) => tab.groupId !== NO_GROUP);
}

chrome.tabs.onCreated.addListener(async (tab) => {
    if (await hasGroup(tab.windowId)) await sleep(GROUPING_MS);
    await separate(tab.id);
    showCounts();
});
// moved into a window that has a tab
chrome.tabs.onAttached.addListener(async (tabId) => {
    await sleep(GROUPING_MS);
    await separate(tabId);
    showCounts();
});
chrome.tabs.onUpdated.addListener(async (tabId, changes) => {
    if (changes.groupId === NO_GROUP) {
        await sleep(GROUPING_MS);
        await separate(tabId);
    }
    // a new page removes the number
    if (changes.groupId !== undefined || changes.status) showCounts();
});
chrome.tabs.onRemoved.addListener(() => showCounts());
chrome.tabs.onDetached.addListener(() => showCounts());
chrome.runtime.onStartup.addListener(() => showCounts());
chrome.runtime.onInstalled.addListener(() => showCounts());

/** The number of tabs on the button, if there are several */
async function showCounts() {
    for (const window of await chrome.windows.getAll({ populate: true })) {
        const text = window.tabs.length > 1 ? String(window.tabs.length) : '';
        for (const tab of window.tabs)
            chrome.action.setBadgeText({ tabId: tab.id, text }).catch(() => {});
    }
}
`;

const POPUP = `<!doctype html>
<meta charset="utf-8">
<style>
    :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
    body { width: 360px; margin: 6px; }
    .tab { display: flex; align-items: center; border-radius: 8px; }
    .tab:hover, .tab:focus-within { background: color-mix(in srgb, currentColor 10%, transparent); }
    .active .title { font-weight: bold; }
    button { border: 0; background: none; color: inherit; font: inherit; border-radius: 8px; padding: 8px; cursor: pointer; }
    button:hover { background: color-mix(in srgb, currentColor 12%, transparent); }
    .title { flex: 1; min-width: 0; text-align: start; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
<div id="tabs"></div>
<script src="tabs.js"></script>
`;

const POPUP_SCRIPT = `const list = document.getElementById('tabs');

function addButton(row, text, label, action) {
    const button = document.createElement('button');
    button.textContent = text;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', action);
    row.append(button);
    return button;
}

async function show() {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    list.replaceChildren();
    for (const tab of tabs) {
        const row = document.createElement('div');
        row.className = tab.active ? 'tab active' : 'tab';
        const title = tab.title || tab.url || 'New Tab';
        addButton(row, title, title, async () => {
            await chrome.tabs.update(tab.id, { active: true });
            window.close();
        }).className = 'title';
        if (tabs.length > 1) {
            addButton(row, '\\u2197', 'Move to its own window', async () => {
                await chrome.windows.create({ tabId: tab.id, focused: true });
                window.close();
            });
        }
        addButton(row, '\\u00d7', 'Close', async () => {
            await chrome.tabs.remove(tab.id);
            show();
        });
        list.append(row);
    }
}
show();
`;

/** File name => contents */
export const CHROMIUM_EXTENSION: { [name: string]: string } = {
    'manifest.json': MANIFEST,
    'background.js': BACKGROUND,
    'tabs.html': POPUP,
    'tabs.js': POPUP_SCRIPT,
};
