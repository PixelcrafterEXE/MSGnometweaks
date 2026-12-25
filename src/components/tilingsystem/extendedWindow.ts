import Tile from '../../components/layout/Tile';
import { Mtk, Meta } from '../../gi/ext';
import TabGroup from '../tabs/tabGroup';

interface ExtendedWindow extends Meta.Window {
    originalSize: Mtk.Rectangle | undefined;
    assignedTile: Tile | undefined;
    tabGroup: TabGroup | undefined;
}

export default ExtendedWindow;
