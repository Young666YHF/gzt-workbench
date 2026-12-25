/**
 * Watches the resident memory of this process.
 *
 * `check()` is called once per interval. A reading strictly above `warnMb`
 * moves the watch into the warning state and calls `onWarn(mb)` once, on
 * entering it. A reading strictly above `exitMb` counts; `consecutive` such
 * readings in a row call `onExit()` once, after which the state stays
 * `exiting` whatever later readings are.
 *
 * @param {{ warnMb: number, exitMb: number, consecutive: number,
 *           onWarn: (mb: number) => void, onExit: () => void, readRssMb: () => number }} options
 */
export function createMemWatch({ warnMb, exitMb, consecutive, onWarn, onExit, readRssMb }) {
  let state = 'ok';
  let overExit = 0;

  return {
    check() {
      if (state === 'exiting') return 'exit';
      const mb = readRssMb();
      if (mb > warnMb) {
        if (state === 'ok') {
          state = 'warn';
          onWarn(mb);
        }
      } else if (state === 'warn') {
        state = 'ok';
      }
      overExit = mb > exitMb ? overExit + 1 : 0;
      if (overExit >= consecutive) {
        state = 'exiting';
        onExit();
        return 'exit';
      }
      return state;
    },
    state() {
      return state;
    },
  };
}
