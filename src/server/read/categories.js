import { listConversations } from './conversations.js';
import { feedPage } from './messages.js';

/**
 * The categories: what the owner sorts conversations into.
 *
 * The workbench comes with seven, and the owner may change every one of them
 * (the spec's 7.1): rename it, give it a colour, and add more. The seven it
 * came with are never deleted, and a category of the owner's that is deleted
 * leaves its conversations without a category, not without a home: the rest
 * of what the owner chose for them stands.
 *
 * A conversation is in one category at a time (`conversations.category_id`,
 * changed from its own page).
 */

/** What cannot be done, in two words: the name is taken, or it is one of the categories the workbench came with. */
export class CategoryError extends Error {
  /**
   * @param {'duplicate name' | 'builtin'} code
   */
  constructor(code) {
    super(code);
    this.name = 'CategoryError';
    this.code = code;
  }
}

/** A category with how many conversations are in it. `k` is the category. */
const SELECT = 'SELECT k.id, k.name, k.color, k.builtin, (SELECT count(*) FROM conversations c WHERE c.category_id = k.id) AS conversations FROM categories k';

/**
 * @param {object} row a category's own columns
 * @param {number} count how many conversations are in it
 */
export function categoryView(row, count) {
  return { id: Number(row.id), name: row.name, color: row.color, builtin: row.builtin, conversations: count };
}

/** The category with its count, or null when there is none. */
function categoryOf(db, id) {
  const row = db.prepare(`${SELECT} WHERE k.id = ?`).get(id);
  return row === undefined ? null : categoryView(row, Number(row.conversations));
}

const isThere = (db, id) => db.prepare('SELECT 1 FROM categories WHERE id = ?').get(id) !== undefined;

/** Whether a category has this name already, other than the one of `butNot`. */
const nameTaken = (db, name, butNot = 0) => db.prepare('SELECT 1 FROM categories WHERE name = ? AND id != ?').get(name, butNot) !== undefined;

/**
 * Every category, by its place and then by its id: the seven the workbench
 * came with first, then those of the owner in the order they were made.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {ReturnType<typeof categoryView>[]}
 */
export function listCategories(db) {
  return db.prepare(`${SELECT} ORDER BY k.position, k.id`).all().map((row) => categoryView(row, Number(row.conversations)));
}

/**
 * Adds a category of the owner's, after the last one there is.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ name: string, color?: string }} category the name as it is to be kept; the colour, or none
 * @returns {ReturnType<typeof categoryView>}
 * @throws {CategoryError} when another category has the name
 */
export function createCategory(db, { name, color = '' }) {
  if (nameTaken(db, name)) throw new CategoryError('duplicate name');
  // Asked of the database, not counted here: the place of the last one is wherever it is.
  const position = Number(db.prepare('SELECT COALESCE (max (position), 0) AS last FROM categories').get().last) + 1;
  const added = db.prepare('INSERT INTO categories (name, color, position, builtin) VALUES (?, ?, ?, 0)').run(name, color, position);
  return categoryOf(db, Number(added.lastInsertRowid));
}

/**
 * Changes what is named of a category: its name, its colour, or both. One of
 * the seven the workbench came with may be changed as any other, and stays
 * one of them.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{ name?: string, color?: string }} [changes] at least one
 * @returns {ReturnType<typeof categoryView> | null} null when there is no such category
 * @throws {CategoryError} when another category has the name
 */
export function patchCategory(db, id, { name, color } = {}) {
  if (!isThere(db, id)) return null;
  if (name !== undefined && nameTaken(db, name, id)) throw new CategoryError('duplicate name');
  const sets = [];
  const values = [];
  if (name !== undefined) {
    sets.push('name = ?');
    values.push(name);
  }
  if (color !== undefined) {
    sets.push('color = ?');
    values.push(color);
  }
  if (sets.length > 0) db.prepare(`UPDATE categories SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return categoryOf(db, id);
}

/**
 * Deletes a category of the owner's. The conversations in it are left
 * without a category first: the database would not let a category go while a
 * conversation is in it.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {true | null} null when there is no such category
 * @throws {CategoryError} for one of the seven the workbench came with
 */
export function deleteCategory(db, id) {
  const row = db.prepare('SELECT builtin FROM categories WHERE id = ?').get(id);
  if (row === undefined) return null;
  if (row.builtin === 1) throw new CategoryError('builtin');
  // The conversations in it are left without a category first: the database would not let a category go while a
  // conversation is in it. Both are one step, so that a category that cannot go is still there with all its conversations.
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE conversations SET category_id = NULL WHERE category_id = ?').run(id);
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return true;
}

/**
 * A category with the conversations in it, a page at a time as the list of
 * conversations has them (see `listConversations`).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{ limit?: number, cursor?: string }} [page]
 * @returns {{ category: ReturnType<typeof categoryView>, conversations: { items: object[], next: string | null } } | null}
 *   null when there is no such category
 * @throws {RangeError} when `cursor` is not one of the list's
 */
export function categoryDetail(db, id, { limit, cursor } = {}) {
  const category = categoryOf(db, id);
  if (category === null) return null;
  return { category, conversations: listConversations(db, { categoryId: id, limit, cursor }) };
}

/**
 * A page of the messages of a category: those of the conversations in it,
 * newest first, each with its conversation. The page of the feed, narrowed to
 * the category.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{ limit?: number, cursor?: string, hasFile: (file: string) => boolean }} page
 * @returns {ReturnType<typeof feedPage> | null} null when there is no such category
 * @throws {RangeError} when `cursor` is not one of the feed's
 */
export function categoryMessages(db, id, { limit, cursor, hasFile }) {
  if (!isThere(db, id)) return null;
  // The page of the feed, narrowed to the category; the feed starts it from the conversations of the category.
  return feedPage(db, { categoryId: id, limit, cursor, hasFile });
}
