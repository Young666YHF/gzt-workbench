import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * What the pages put together, as the style sheet writes it: the contrast of
 * a colour on its ground, the way WCAG counts it. The style sheet says of
 * its own colours that they read (a tint's ink at 4.5:1 or better, and at
 * 8:1 in the dark); these tests hold it to that, and to 4.5:1 for words in
 * each role on every ground they stand on, and under the pointer.
 */
const css = readFileSync(new URL('../../web/src/styles.css', import.meta.url), 'utf8');

/** The luminance of a colour written as #rrggbb. */
const luminance = (hex) => {
  const channels = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((one) => (one <= 0.04045 ? one / 12.92 : ((one + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};

/** How much a colour stands out of another: from 1 (the same) up. */
const contrast = (one, other) => {
  const [high, low] = [luminance(one), luminance(other)].sort((first, second) => second - first);
  return (high + 0.05) / (low + 0.05);
};

/** `part` of one colour over another, as a background written with an opacity shows. */
const mix = (one, other, part) => {
  const channels = [1, 3, 5].map((at) => Math.round(part * parseInt(one.slice(at, at + 2), 16) + (1 - part) * parseInt(other.slice(at, at + 2), 16)));
  return `#${channels.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
};

const tokens = (text) => Object.fromEntries([...text.matchAll(/--color-([a-z-]+): (#[0-9a-f]{6});/g)].map(([, name, value]) => [name, value]));
// Where the three parts of the style sheet begin: the tokens, the layer of the tints as read in the light, and the base layer with the block that turns them over.
const atTheme = css.indexOf('@theme {');
const atComponents = css.indexOf('\n@layer components {');
const atBase = css.indexOf('\n@layer base {');
const dark = css.indexOf(':root {', atBase);
const theme = css.slice(atTheme, css.indexOf('}', atTheme));
const turned = tokens(css.slice(dark, css.indexOf('}', dark)));
const lightRoles = tokens(theme);
const darkRoles = { ...lightRoles, ...turned };

// The six tints as written in a part of the style sheet: a ground and an ink for each. Both modes are in the layer of the components: the six in the light, and under them the six they are turned over into.
const tints = (text) => [...text.matchAll(/\.tint-\d \{ background-color: (#[0-9a-f]{6}); color: (#[0-9a-f]{6}); \}/g)].map(([, ground, ink]) => ({ ground, ink }));
const written = tints(css.slice(atComponents, atBase));
const lightTints = written.slice(0, 6);
const darkTints = written.slice(6);

/** The roles that turn over with the mode. */
const ROLES = ['ground', 'surface', 'raised', 'active', 'border', 'rule', 'control', 'ink', 'muted', 'primary', 'primary-hover', 'data', 'negative', 'shade'];
/** The two that do not: what stands on the shade, which is dark in both modes. */
const STANDING = ['on-shade', 'shade-hover'];

test('the style sheet has its tokens in both modes, and six tints in each', () => {
  for (const name of ROLES) {
    assert.match(lightRoles[name] ?? '', /^#[0-9a-f]{6}$/, `light ${name}`);
    // Read from the dark block alone: a role that block does not turn over is not had in the dark, whatever the light one says of it.
    assert.match(turned[name] ?? '', /^#[0-9a-f]{6}$/, `dark ${name}`);
  }
  for (const name of STANDING) {
    assert.match(lightRoles[name] ?? '', /^#[0-9a-f]{6}$/, name);
    assert.equal(turned[name], undefined, `${name} does not turn over in the dark`);
  }
  assert.equal(lightTints.length, 6);
  assert.equal(darkTints.length, 6);
  // The dark ones are the others, not the same written twice.
  assert.notDeepEqual(darkTints, lightTints);
});

test('the ink of a tint reads on its ground: at 4.5:1 in the light, and at 8:1 in the dark', () => {
  lightTints.forEach(({ ground, ink }, at) => assert.ok(contrast(ink, ground) >= 4.5, `tint ${at} in the light: ${contrast(ink, ground).toFixed(2)}`));
  darkTints.forEach(({ ground, ink }, at) => assert.ok(contrast(ink, ground) >= 8, `tint ${at} in the dark: ${contrast(ink, ground).toFixed(2)}`));
});

test('words in each role read on every ground they stand on, in both modes', () => {
  // Small words in the muted colour stand on all four grounds (a line under a title, the time of a message, a row that is chosen); the ink on all four;
  // the two colours on all four (a count that is data, a line that says something went wrong).
  const grounds = ['surface', 'raised', 'active', 'ground'];
  const pairs = [
    ['muted', grounds],
    ['ink', grounds],
    ['data', grounds],
    ['negative', grounds],
  ];
  for (const [mode, roles] of [['light', lightRoles], ['dark', darkRoles]]) {
    const reads = (ink, ground, what) => assert.ok(contrast(roles[ink], roles[ground]) >= 4.5, `${mode}: ${what} is ${contrast(roles[ink], roles[ground]).toFixed(2)}`);
    for (const [ink, on] of pairs) for (const ground of on) reads(ink, ground, `${ink} on ${ground}`);
    // The primary button, and under the pointer: its words on it both times.
    reads('surface', 'primary', 'the words of the primary button on it');
    reads('surface', 'primary-hover', 'the words of the primary button under the pointer');
    // The danger button under the pointer: its words, in the colour of trouble, on a tenth of that colour over a card, and over the page (it stands on both).
    for (const card of ['surface', 'ground']) {
      const hovered = mix(roles.negative, roles[card], 0.1);
      assert.ok(contrast(roles.negative, hovered) >= 4.5, `${mode}: the colour of trouble on the danger button's hover over the ${card} is ${contrast(roles.negative, hovered).toFixed(2)}`);
    }
    // The way to close a picture stands on the shade: on its own ground under the pointer, and on the veil over a white picture, the lightest thing it can cover.
    reads('on-shade', 'shade-hover', 'the way to close under the pointer');
    assert.ok(contrast(roles['on-shade'], mix(roles.shade, '#ffffff', 0.8)) >= 4.5, `${mode}: the way to close over a white picture is ${contrast(roles['on-shade'], mix(roles.shade, '#ffffff', 0.8)).toFixed(2)}`);
  }
});
