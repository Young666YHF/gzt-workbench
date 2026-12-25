import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const WEB = path.resolve('web/src');

/**
 * The whole of every `className={`…`}` template of a file, with the templates
 * nested in it. What is still to be closed is kept in a stack: the template
 * itself, an interpolation of a template, a brace or a quote inside an
 * interpolation; a template is closed by the backtick that finds it on top.
 *
 * A template may be given through a function of the router's state
 * (`className={({ isActive }) => `…`}`): that one is read as well.
 */
const OPENS = /className=\{(?:(?:\(\) =>|\(\{[^}\n]*\}\) =>)\s*)?`/g;
function classTemplates(text) {
  const out = [];
  for (const found of text.matchAll(OPENS)) {
    const open = ['template'];
    let at = found.index + found[0].length;
    while (at < text.length && open.length > 0) {
      const ch = text[at];
      if (ch === '\\') {
        at += 2;
        continue;
      }
      const top = open.at(-1);
      if (top === "'" || top === '"') {
        if (ch === top) open.pop();
      } else if (ch === '`') {
        if (top === 'template') open.pop();
        else open.push('template');
      } else if (top === 'template' && ch === '$' && text[at + 1] === '{') {
        open.push('${');
        at += 1;
      } else if ((top === '${' || top === '{') && ch === '{') open.push('{');
      else if (top === '${' && ch === '}') open.pop();
      else if (top === '{' && ch === '}') open.pop();
      else if (top === '${' && (ch === "'" || ch === '"')) open.push(ch);
      at += 1;
    }
    // The backtick that closed the template is part of it.
    if (open.length === 0 && text[at] === '`') at += 1;
    out.push(text.slice(found.index, at));
  }
  return out;
}

test('a whole class name is never written straight before ${ in a template of class names', () => {
  // The build reads class names out of the sources as they are written. A name that runs on into `${` is read as a longer name that nobody made,
  // and its style is never written: for one build the place of a conversation stood over the list (2026-12-08). A space may stand there, and
  // the hyphen of a name that is put together from a known fixed part (tint-0 … tint-5).
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
        continue;
      }
      if (!/\.(tsx|ts)$/.test(entry.name)) continue;
      for (const body of classTemplates(readFileSync(file, 'utf8'))) {
        if (/[\w\])]\$\{/.test(body)) offenders.push(`${path.relative(WEB, file)}: ${body.slice(0, 120)}`);
      }
    }
  };
  walk(WEB);
  assert.deepEqual(offenders, []);
});

test('the reading of a template of class names goes on through the templates nested in it', () => {
  // The build that lost a class had it in a template nested twice: a reading that stopped at the first backtick never saw it.
  const nested = 'className={`col-start-1 ${stream ? `mx-auto ${talkAside}` : noTalk ? `${talkAside} md:col-start-2 min-[90rem]:col-span-2` : `${talkAside} md:col-start-2`}`}';
  const [whole] = classTemplates(nested);
  // Whole, but for the brace that closes the attribute: it is not part of the template.
  assert.equal(whole, nested.slice(0, -1));
  assert.equal(/[\w\])]\$\{/.test(whole), false);
  // The name that ran on into the value, in the template nested twice, is seen.
  const broken = nested.replace('md:col-start-2 min-[90rem]', 'md:col-start-2${noTalk ? " min-[90rem]:col-span-2" : ""}');
  assert.equal(/[\w\])]\$\{/.test(classTemplates(broken).join('\n')), true);
  // Put together from a known fixed part, or with a space before the value: right as they are.
  for (const sound of ['className={`inline-flex tint-${tint} ${where}`}', 'className={`flex ${on ? "bg-primary" : "bg-control"}`}']) {
    assert.equal(/[\w\])]\$\{/.test(classTemplates(sound)[0]), false, sound);
  }
});

test('a template of class names given through a function is read as a plain one is', () => {
  // The items of the navigation take their classes from the router's state: `className={({ isActive }) => `…`}`. A reading that began only where a backtick follows the brace at once never saw them.
  const given = (body) => `className={({ isActive }) => \`${body}\`}`;
  const sound = given('${ITEM} ${isActive ? ITEM_ACTIVE : ITEM_IDLE}');
  assert.equal(classTemplates(sound).length, 1);
  assert.equal(/[\w\])]\$\{/.test(classTemplates(sound)[0]), false);
  const broken = given('flex h-8${isActive ? ITEM_ACTIVE : ITEM_IDLE}');
  assert.equal(classTemplates(broken).length, 1);
  assert.equal(/[\w\])]\$\{/.test(classTemplates(broken)[0]), true);
  // Two on one line are two readings, each from its own attribute.
  const twice = 'className={`a ${one}`} className={({ isActive }) => `flex h-8${isActive}`}';
  const read = classTemplates(twice);
  assert.equal(read.length, 2);
  assert.deepEqual(read.map((one) => /[\w\])]\$\{/.test(one)), [false, true]);
});
