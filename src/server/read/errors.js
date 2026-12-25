/**
 * Refused by a reading module to a caller that hands back something the
 * pages never gave it: a cursor that is not one. The routes answer 400 to it.
 */
export class RefusedError extends RangeError {
  constructor(what) {
    super(`not ${what} of this page`);
    this.name = 'RefusedError';
  }
}
