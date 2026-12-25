type ObjectWithSignals = {
    connect: (..._args: any[]) => number;
    disconnect: (_id: number) => void;
};

export default class SignalHandling {
    // a list, since the same signal may be connected on many objects
    private _signals: { id: number; obj: ObjectWithSignals }[] = [];

    public connect(
        obj: ObjectWithSignals,
        key: string,
        fun: (..._args: never[]) => void,
    ) {
        const id = obj.connect(key, fun);
        this._signals.push({ id, obj });
        return id;
    }

    /** Disconnect everything, or only what was connected on an object */
    public disconnect(obj?: ObjectWithSignals): boolean {
        const removed = this._signals.filter(
            (signal) => !obj || signal.obj === obj,
        );
        this._signals = this._signals.filter(
            (signal) => !removed.includes(signal),
        );
        removed.forEach((signal) => {
            try {
                signal.obj.disconnect(signal.id);
            } catch (_unused) {
                // the object is gone, and its signals with it
            }
        });
        return removed.length > 0;
    }
}
