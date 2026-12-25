// GNOME leaves pinned apps out of the app grid and its folders. There is no setting
// for that, so the grid gets the answer "not pinned" while it collects its apps.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {AppDisplay, FolderView} from 'resource:///org/gnome/shell/ui/appDisplay.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const NOTHING_PINNED = {isFavorite: () => false};

function isInGrid(actor) {
    for (let a = actor; a; a = a.get_parent?.()) {
        if (a instanceof AppDisplay || a instanceof FolderView)
            return true;
    }
    return false;
}

function callUnpinned(view, method, args) {
    const favorites = view._appFavorites;
    view._appFavorites = NOTHING_PINNED;
    try {
        return method.apply(view, args);
    } finally {
        view._appFavorites = favorites;
    }
}

export default class PinnedInGrid extends Extension {
    enable() {
        this._injections = new InjectionManager();
        for (const view of [AppDisplay, FolderView]) {
            this._injections.overrideMethod(view.prototype, '_loadApps', original =>
                function (...args) {
                    return callUnpinned(this, original, args);
                });
        }
        // The shell takes every pinned app that is dragged for an icon from the dock, and
        // unpins it when it is dropped in the grid. That must not happen to those that
        // are only moved inside of the grid.
        const isFromDock = (view, source) =>
            view._appFavorites.isFavorite(source?.id) && !isInGrid(source);
        this._injections.overrideMethod(AppDisplay.prototype, '_onDragBegin', original =>
            function (...args) {
                return callUnpinned(this, original, args);
            });
        // An icon from the dock has its place in the grid already
        this._injections.overrideMethod(AppDisplay.prototype, '_maybeMoveItem', original =>
            function (event) {
                if (!isFromDock(this, event.source))
                    original.call(this, event);
            });
        this._injections.overrideMethod(AppDisplay.prototype, 'acceptDrop', original =>
            function (source) {
                if (!isFromDock(this, source))
                    return callUnpinned(this, original, [source]);
                delete this._dropTarget;
                this._appFavorites.removeFavorite(source.id);
                return true;
            });
        this._redisplay();
    }

    disable() {
        this._injections.clear();
        this._injections = null;
        this._redisplay();
    }

    _redisplay() {
        const grid = Main.overview._overview?.controls?.appDisplay;
        if (!grid)
            return;
        grid._folderIcons?.forEach(icon => icon.view._redisplay());
        grid._redisplay();
    }
}
