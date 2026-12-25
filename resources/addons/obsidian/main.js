const { Plugin } = require('obsidian');

const BODY_CLASS = 'tilingshell-no-tabs';
const NEW_TAB = 'workspace:new-tab';

/** The vault may be synchronized with computers that don't have the extension */
function isTilingShellHere() {
    try {
        const { env } = process;
        const data = env.XDG_DATA_HOME || `${env.HOME}/.local/share`;
        return require('fs').existsSync(`${data}/tilingshell/obsidian-no-tabs`);
    } catch (_unused) {
        return false;
    }
}

module.exports = class NoTabsPlugin extends Plugin {
    onload() {
        if (!isTilingShellHere()) return;

        const { workspace } = this.app;
        document.body.classList.add(BODY_CLASS);
        this.register(() => {
            document.body.classList.remove(BODY_CLASS);
            this.forEachPopout((win) =>
                win.document.body.classList.remove(BODY_CLASS),
            );
        });
        this.registerEvent(
            workspace.on('window-open', (_container, win) =>
                win.document.body.classList.add(BODY_CLASS),
            ),
        );
        this.registerObsidianProtocolHandler('tilingshell-new-tab', () =>
            this.openWindow(),
        );
        // its button is in the bar that is hidden
        this.addRibbonIcon('panel-right', 'Toggle right sidebar', () =>
            workspace.rightSplit.toggle(),
        );

        workspace.onLayoutReady(() => {
            this.forEachPopout((win) =>
                win.document.body.classList.add(BODY_CLASS),
            );
            this.replaceTabs();
            this.registerEvent(
                workspace.on('layout-change', () => this.separate()),
            );
            this.separate();
        });
    }

    forEachPopout(callback) {
        const { floatingSplit } = this.app.workspace;
        (floatingSplit?.children ?? []).forEach(
            (popout) => popout.win && callback(popout.win),
        );
    }

    openWindow() {
        const leaf = this.app.workspace.openPopoutLeaf();
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
        return leaf;
    }

    isInSidebar(item) {
        const root = item.getRoot();
        const { leftSplit, rightSplit } = this.app.workspace;
        return root === leftSplit || root === rightSplit;
    }

    /** Open windows right away, instead of tabs that are moved afterwards */
    replaceTabs() {
        const { workspace, commands } = this.app;
        const original = workspace.createLeafInTabGroup;
        if (original) {
            const plugin = this;
            const replaced = function (group) {
                const target = group ?? workspace.getMostRecentLeaf()?.parent;
                const isUsed =
                    target?.children?.length > 0 &&
                    !plugin.isInSidebar(target) &&
                    target.children.every(
                        (leaf) => leaf.view?.getViewType() !== 'empty',
                    );
                return isUsed
                    ? workspace.openPopoutLeaf()
                    : original.call(this, group);
            };
            const wasOwn = Object.hasOwn(workspace, 'createLeafInTabGroup');
            workspace.createLeafInTabGroup = replaced;
            this.register(() => {
                if (workspace.createLeafInTabGroup !== replaced) return;
                if (wasOwn) workspace.createLeafInTabGroup = original;
                else delete workspace.createLeafInTabGroup;
            });
        }

        const command = commands?.commands?.[NEW_TAB];
        if (command?.checkCallback) {
            const { checkCallback } = command;
            command.checkCallback = (checking) => {
                if (!checking) this.openWindow();
                return true;
            };
            this.register(() => (command.checkCallback = checkCallback));
        }
    }

    /** Whatever else opened a tab: give all but one their own window */
    separate() {
        if (this.isSeparating) return;
        this.isSeparating = true;
        // not while the layout is being changed
        window.setTimeout(() => {
            try {
                const { workspace } = this.app;
                const groups = new Set();
                workspace.iterateAllLeaves((leaf) => {
                    if (leaf.parent?.children && !this.isInSidebar(leaf))
                        groups.add(leaf.parent);
                });
                groups.forEach((group) => {
                    // the first one stays, for a new tab is added after it
                    [...group.children].slice(1).forEach((leaf) => {
                        if (leaf.view?.getViewType() === 'empty') {
                            leaf.detach();
                            this.openWindow();
                        } else {
                            workspace.moveLeafToPopout(leaf);
                        }
                    });
                });
            } catch (error) {
                console.error('Tiling Shell: unable to move a tab', error);
            } finally {
                this.isSeparating = false;
            }
        }, 0);
    }
};
