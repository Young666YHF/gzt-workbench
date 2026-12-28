// Where the installer looks for the program file of a channel's client (lib\common.ps1): which source wins, and how a
// shortcut and an entry of the installed programs are read. Run through a driver that loads lib\common.ps1 as it is;
// the process table and the registry are never asked (the driver replaces the three sources where a case needs them
// fixed, and gives the two readers a folder and a list of its own).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { INSTALLER, HERE, powerShell, stage } from './helpers.js';

/** The program file of the chat client as the installer's own list names it: a name that is not ASCII, which is why it
 * is not written in a script. */
const LISTED = JSON.parse(fs.readFileSync(path.join(INSTALLER, 'lib', 'clients.json'), 'utf8')).qmx.image;
const driver = path.join(HERE, 'drivers', 'client.ps1');

function folder(name) {
  const dir = stage(path.join('client', name));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ask(mode, dir, { image = '', env } = {}) {
  const out = path.join(dir, `out-${mode}.json`);
  const run = powerShell(['-File', driver, '-Mode', mode, '-Installer', INSTALLER, '-Folder', dir, '-Image', image, '-Out', out], { timeout: 120000, env });
  assert.equal(run.stderr, '', run.stderr);
  return JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/u, ''));
}

/** A real shortcut, made the way Windows makes one. */
function link(file, target) {
  const made = powerShell(['-NoProfile', '-Command', [
    '$shell = New-Object -ComObject WScript.Shell',
    '$shortcut = $shell.CreateShortcut($env:GZT_TEST_LINK)',
    '$shortcut.TargetPath = $env:GZT_TEST_TARGET',
    '$shortcut.Save()',
  ].join('\r\n')], { timeout: 60000, env: { GZT_TEST_LINK: file, GZT_TEST_TARGET: target } });
  assert.equal(made.stderr, '', made.stderr);
}

const sameFile = (one, other) => typeof one === 'string' && one.trim() !== '' && path.resolve(one).toLowerCase() === path.resolve(other).toLowerCase();

test('the name of the program file comes from clients.json, and a channel that is not listed has none', () => {
  const answer = ask('names', folder('names'));
  assert.equal(answer.listed, LISTED);
  assert.equal(/[^\x00-\x7f]/u.test(LISTED), true, 'the name is not one a script of the installer could hold');
  assert.equal(answer.endsWithExe, true);
  assert.equal(answer.other, '');
});

test('the client that runs wins, then a shortcut, then the list of installed programs; each is asked only where the ones before said nothing', () => {
  const dir = folder('find');
  const cases = [
    [{}, ''],
    [{ processes: 'C:\\fixture\\running\\chat.exe' }, 'C:\\fixture\\running\\chat.exe', ['processes']],
    [{ shortcuts: 'C:\\fixture\\linked\\chat.exe' }, 'C:\\fixture\\linked\\chat.exe', ['processes', 'shortcuts']],
    [{ installed: 'C:\\fixture\\listed\\chat.exe' }, 'C:\\fixture\\listed\\chat.exe', ['processes', 'shortcuts', 'installed']],
    [{ shortcuts: 'C:\\fixture\\linked\\chat.exe', installed: 'C:\\fixture\\listed\\chat.exe' }, 'C:\\fixture\\linked\\chat.exe', ['processes', 'shortcuts']],
    [{ processes: 'C:\\fixture\\running\\chat.exe', shortcuts: 'C:\\fixture\\linked\\chat.exe', installed: 'C:\\fixture\\listed\\chat.exe' }, 'C:\\fixture\\running\\chat.exe', ['processes']],
  ];
  for (const [answers, found, asked] of cases) {
    fs.writeFileSync(path.join(dir, 'case.json'), `${JSON.stringify({ image: LISTED, ...answers })}\n`);
    const answer = ask('find', dir);
    assert.equal(answer.found, found, JSON.stringify(answers));
    assert.deepEqual(answer.asked, asked ?? ['processes', 'shortcuts', 'installed'], JSON.stringify(answers));
  }
});

test('a shortcut is read where it points, never followed: one that points at the client names it, and the rest are passed over', () => {
  const dir = folder('shortcuts');
  const links = path.join(dir, 'links');
  const theClient = path.join(dir, 'chat with spaces', LISTED);
  for (const file of [theClient, path.join(dir, 'apps', 'other.exe')]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'a stand-in, not a program\n');
  }
  fs.mkdirSync(path.join(links, 'programs', 'deeper'), { recursive: true });
  link(path.join(links, 'other.lnk'), path.join(dir, 'apps', 'other.exe'));
  link(path.join(links, 'dangling.lnk'), path.join(dir, 'nowhere', LISTED));
  link(path.join(links, 'to-a-folder.lnk'), path.join(dir, 'apps'));
  link(path.join(links, 'programs', 'deeper', 'the client.lnk'), theClient);
  assert.equal(sameFile(ask('shortcuts', dir, { image: LISTED }).found, theClient), true, 'the shortcut to the client, deep in the folder, was not found');

  // A name nothing points at: nothing is found, and a folder that is not there is passed over.
  assert.equal(ask('shortcuts', dir, { image: 'another-client.exe' }).found, '');
});

test('the list of installed programs is read by the folder it names and by the icon of its entry, and by nothing else', () => {
  const dir = folder('installed');
  const theClient = path.join(dir, 'chat with spaces', 'chat.exe');
  fs.mkdirSync(path.dirname(theClient), { recursive: true });
  fs.writeFileSync(theClient, 'a stand-in, not a program\n');
  const another = path.join(dir, 'elsewhere', 'other.exe');
  fs.mkdirSync(path.dirname(another), { recursive: true });
  fs.writeFileSync(another, 'a stand-in, not a program\n');
  const entry = (fields) => ({ DisplayName: 'a program made up for the test', Publisher: '', ...fields });
  const cases = [
    [[], ''],
    [[entry({ InstallLocation: path.join(dir, 'not-there'), DisplayIcon: '' })], ''],
    // The folder of the installation, as it is written and as it is written with quotation marks around it.
    [[entry({ InstallLocation: path.dirname(theClient) })], theClient],
    [[entry({ InstallLocation: `"${path.dirname(theClient)}"` })], theClient],
    // The icon of the entry: the program file itself, with the number of its icon after a comma.
    [[entry({ InstallLocation: '', DisplayIcon: `${theClient},0` })], theClient],
    [[entry({ InstallLocation: '', DisplayIcon: `"${theClient}",0` })], theClient],
    // An entry that names another program says nothing of the client, wherever it stands in the list.
    [[entry({ InstallLocation: path.dirname(another), DisplayIcon: `${another},0` }), entry({ InstallLocation: '', DisplayIcon: `${another}` })], ''],
    [[entry({ InstallLocation: path.dirname(another) }), entry({ InstallLocation: '', DisplayIcon: `${another},0` }), entry({ InstallLocation: path.dirname(theClient) })], theClient],
  ];
  for (const [entries, found] of cases) {
    fs.writeFileSync(path.join(dir, 'case.json'), `${JSON.stringify(entries)}\n`);
    const answer = ask('installed', dir).found;
    if (found === '') assert.equal(answer, '', JSON.stringify(entries));
    else assert.equal(sameFile(answer, found), true, `${answer} is not ${found}`);
  }
});

test('-ClientExe given a shortcut to the client names the program it points to; a shortcut to nowhere, or a file of that name that is no shortcut, names nothing (2026-12-28, found in review)', () => {
  const dir = folder('given');
  const exe = path.join(dir, 'apps', 'chat', LISTED);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'a stand-in, not a program\n');
  fs.mkdirSync(path.join(dir, 'Programs'), { recursive: true });
  // What "open file location" gives for an icon of the Start menu: the shortcut itself, in its own folder.
  const toTheClient = path.join(dir, 'Programs', 'the client.lnk');
  link(toTheClient, exe);
  const toNowhere = path.join(dir, 'Programs', 'old.lnk');
  link(toNowhere, path.join(dir, 'gone', LISTED));
  // A shortcut to the folder of the client, and one to the shortcut (2026-12-28, found in review). As Windows makes one, a
  // shortcut to a shortcut points at the program itself: there is no making, here, one whose target reads back as a shortcut.
  const toTheFolder = path.join(dir, 'Programs', 'the group.lnk');
  link(toTheFolder, path.dirname(exe));
  const toTheShortcut = path.join(dir, 'Programs', 'again.lnk');
  link(toTheShortcut, toTheClient);
  const notAShortcut = path.join(dir, 'Programs', 'notes.lnk');
  fs.writeFileSync(notAShortcut, 'a text file that carries the name of a shortcut\n');
  // What the person says is in given.txt, as a "copy as path" gives it.
  const given = (what) => {
    fs.writeFileSync(path.join(dir, 'given.txt'), what, 'utf8');
    return ask('given', dir).given;
  };
  assert.equal(sameFile(given(`"${toTheClient}"`), exe), true, 'the shortcut to the client');
  assert.equal(sameFile(given(toTheFolder), exe), true, 'the shortcut to the folder of the client');
  assert.equal(sameFile(given(toTheShortcut), exe), true, 'a shortcut to a shortcut, as Windows makes it');
  assert.deepEqual([given(toNowhere), given(notAShortcut), given(path.join(dir, 'Programs'))], ['', '', '']);
});
