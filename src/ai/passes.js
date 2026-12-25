/**
 * What is kept of the models that were passed over (2026-12-21): one line for each, the page's account of a model
 * that was of no use. It is no call of the day and spends nothing: nothing here is counted anywhere but on the page.
 * What is kept for some days is taken out at a start; a line is never changed.
 */

/** How long a passed-over try is kept, in days. */
export const PASSES_KEPT_DAYS = 90;

export function createPasses(db) {
  const put = db.prepare('INSERT INTO ai_passes (at, purpose, model_id, model, kind, status, took_ms) VALUES (?, ?, ?, ?, ?, ?, ?)');
  return {
    /**
     * Writes one passed-over try down as what it was: when, for what, which model of the list, the kind of the failure
     * and how long it took. Nothing else of what the chain says of it is kept.
     * @param {{ purpose: string, modelId: string, model: string, kind: string, status: number, tookMs: number }} note
     * @param {number} at
     * @returns {number} the id of the line
     */
    record: (note, at) => Number(put.run(at, note.purpose, note.modelId, note.model, note.kind, note.status, note.tookMs).lastInsertRowid),
    /** Takes out what was written before `before`. */
    prune: (before) => Number(db.prepare('DELETE FROM ai_passes WHERE at < ?').run(before).changes),
  };
}
