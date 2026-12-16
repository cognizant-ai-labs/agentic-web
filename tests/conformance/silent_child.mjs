// A child process that loads and never says it is ready, for the HOCON parser's start limit.

/**
 * Stays alive for a while without sending anything to its parent, which then stops it.
 */
export class SilentChild {
  /**
   * Keep the process alive for a minute, unless the parent stops it first.
   */
  static stay() {
    setTimeout(SilentChild.done, 60000);
  }

  /**
   * Do nothing when the minute is up.
   */
  static done() {
  }
}

SilentChild.stay();
