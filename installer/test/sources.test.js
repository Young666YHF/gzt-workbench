// The installer's own files, read as texts and parsed by PowerShell: what a mistake in them would break at run time
// is looked for here first, so that it cannot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALLER, HERE, WINDOW_LINE, filesUnder, powerShell, put, stage, text } from './helpers.js';

const source = (file) => readFileSync(path.join(INSTALLER, file), 'utf8');
const scripts = filesUnder(INSTALLER).filter((file) => file.endsWith('.ps1'));
const ACCOUNT = os.userInfo().username;
/** The lines of a script with its comments gone: what is left is what runs. */
const withoutComments = (text) => text.replace(/^\s*#.*$/gmu, '');
/** Every `Msg 'name'` of a script. */
const asked = (text) => [...withoutComments(text).matchAll(/\bMsg\s+'([^']+)'/gu)].map((match) => match[1]);

test('every PowerShell file of the installer is ASCII, with CRLF line endings, and has no line of another language', () => {
  assert.ok(scripts.length >= 12, `expected the installer's scripts, found ${scripts.join(', ')}`);
  for (const file of scripts) {
    const bytes = source(file);
    assert.equal(/[^\x00-\x7f]/u.test(bytes), false, `${file} has a character outside ASCII`);
    let bare = 0;
    for (let i = 0; i < bytes.length; i += 1) if (bytes[i] === '\n' && (i === 0 || bytes[i - 1] !== '\r')) bare += 1;
    assert.equal(bare, 0, `${file}: ${bare} line feed(s) not preceded by a carriage return`);
    assert.equal(/^\s*\/\//mu.test(bytes), false, `${file} begins a line with //, which PowerShell runs as a command`);
  }
  // The sentences are the one text that is not ASCII: UTF-8, without a byte-order mark.
  assert.equal(source('lib/messages.json').charCodeAt(0) === 0xfeff, false, 'messages.json starts with a byte-order mark');
});

test('the window the installer opens for a person to type in is opened to be seen', () => {
  // A rehearsal may hide it in its own copy (test\helpers\hideWindows); the installer's own line is the one without a window style.
  const windows = source('lib/windows.ps1');
  assert.equal(windows.split(WINDOW_LINE).length, 2, 'the line that opens the window is in lib\\windows.ps1 once, as the rehearsal expects it');
  assert.equal(/WindowStyle/iu.test(windows), false, 'the window of the installer is not hidden, minimized or maximized');
});

test('every PowerShell file parses with no error, and no function gives a value to its own parameter', { timeout: 120000 }, async () => {
  const report = await inspect();
  assert.equal(report.Parses.length, scripts.length, 'every file was parsed');
  for (const one of report.Parses) {
    assert.deepEqual(one.Errors, [], `${one.File}: ${one.Errors.join('; ')}`);
    // PowerShell does not tell `$file` from the parameter `$File`: a local variable that looks like one is one.
    assert.deepEqual(one.Overwritten, [], `${one.File}: a variable takes the place of a parameter`);
  }
});

test('no function is defined twice, and the system is asked in lib\\common.ps1 alone', { timeout: 120000 }, async () => {
  const report = await inspect();
  const owners = new Map();
  for (const one of report.Parses) {
    for (const name of one.Functions) {
      assert.equal(owners.has(name), false, `${name} is defined in both ${owners.get(name)} and ${one.File}`);
      owners.set(name, one.File.replaceAll('\\', '/'));
    }
  }
  // A rehearsal answers the questions to the system by appending functions of the same names to its copy of
  // lib\common.ps1. That reaches the installer only if each of them is defined there, and nowhere after it.
  const questions = ['Get-MachineFacts', 'Get-FreeMemoryBytes', 'Get-PortOwner', 'Get-TaskState', 'Enable-Task', 'Disable-Task', 'Open-WorkbenchPage', 'Get-PythonCommand', 'Save-WebFile', 'Get-HealthAnswer', 'Get-ProcessesNamed', 'End-Process', 'Find-ChannelClient', 'Get-ClientFromProcesses', 'Get-ClientFromShortcuts', 'Get-InstalledPrograms'];
  for (const name of questions) assert.equal(owners.get(name), 'lib/common.ps1', `${name} is asked of the system in ${owners.get(name)}`);
  // The names of the tasks of this root carry the suffix, whichever of them is asked for.
  for (const which of ['workbench', 'wecom', 'qmxArchive', 'qmxWatchdog']) assert.match(source('lib/common.ps1'), new RegExp(`\\[ValidateSet\\([^\\]]*'${which}'`, 'u'), `Get-TaskName does not know ${which}`);
});

test('nothing in the installer removes a file, wants administrator rights, or installs with npm ci', () => {
  const forbidden = [
    [/Remove-Item/iu, 'Remove-Item'],
    [/\.Delete\s*\(/iu, 'Delete()'],
    [/DeleteDirectory|DeleteFile/u, 'the delete of VisualBasic'],
    [/\brmdir\b|\bRemoveDirectory\b/iu, 'rmdir'],
    [/\brm\s+-|\brmSync\b|\brmdirSync\b|\bunlinkSync\b/iu, 'rm'],
    [/\bdel\s+\S/iu, 'del'],
    [/Clear-Content/iu, 'Clear-Content'],
    [/\bRunAs\b|-Verb\s/iu, 'running as administrator'],
    [/\bnpm(\.cmd)?\s+ci\b|['"]ci['"]/iu, 'npm ci'],
  ];
  const files = filesUnder(INSTALLER).filter((file) => /\.(ps1|mjs)$/u.test(file) && !file.startsWith('test/'));
  assert.ok(files.length >= 12, `expected the installer's scripts, found ${files.join(', ')}`);
  for (const file of files) {
    const body = withoutComments(source(file));
    for (const [pattern, what] of forbidden) assert.equal(pattern.test(body), false, `${file}: ${what}`);
  }
});

test('every sentence the scripts ask for is in messages.json, asked for by its name, and every sentence there is asked for', () => {
  const raw = source('lib/messages.json');
  const keys = [...raw.matchAll(/^\s*"([^"]+)"\s*:/gmu)].map((match) => match[1]);
  assert.equal(new Set(keys).size, keys.length, 'a sentence is in messages.json twice');
  const table = JSON.parse(raw);
  assert.deepEqual(Object.keys(table).sort(), [...keys].sort(), 'messages.json holds sentences and nothing else');
  const wanted = new Set();
  for (const file of filesUnder(INSTALLER).filter((one) => one.startsWith('lib/') || one === 'setup.ps1')) {
    if (!file.endsWith('.ps1')) continue;
    const body = withoutComments(source(file));
    // Every Msg has a name in single quotes: a name put together at run time could not be looked for here.
    assert.equal(/(?<!function )\bMsg\b(?!\s*')/u.test(body), false, `${file} asks for a sentence by something other than a quoted name`);
    for (const key of asked(body)) wanted.add(key);
  }
  assert.ok(wanted.size >= 30, 'the scripts ask for sentences');
  assert.deepEqual([...wanted].filter((key) => !(key in table)), [], 'asked for, not there');
  assert.deepEqual(Object.keys(table).filter((key) => !wanted.has(key)), [], 'there, asked for by nobody');
  // The words the skill knows a client version that is not supported by are a sentence of the table: no script holds them.
  const words = Object.values(table).filter((sentence) => sentence.includes('\u6682\u4e0d\u652f\u6301'));
  assert.equal(words.length, 1, 'one sentence says that a version is not supported yet');
  for (const file of filesUnder(INSTALLER).filter((one) => one.endsWith('.ps1'))) {
    assert.equal(source(file).includes(JSON.parse(`"\\u6682\\u4e0d\\u652f\\u6301"`)), false, `${file} holds the words itself`);
  }
});

test('every sentence formats with its places filled, and the room under a profile and an account name are hidden in a line', { timeout: 120000 }, async () => {
  const report = await inspect();
  const table = JSON.parse(source('lib/messages.json'));
  assert.deepEqual(Object.keys(report.Messages).sort(), Object.keys(table).sort());
  for (const [key, sentence] of Object.entries(report.Messages)) {
    assert.equal(sentence.startsWith('ERROR:'), false, `${key}: ${sentence}`);
    assert.equal(/\{\d+\}/u.test(sentence), false, `${key}: a place is left as it was`);
    for (const words of table[key].split(/\{\d+\}/gu)) assert.equal(sentence.includes(words), true, `${key}: formatted away its own words`);
  }
  assert.equal(report.Hidden.length, 2);
  assert.ok(report.Hidden[0].includes('%USERPROFILE%'), report.Hidden[0]);
  assert.ok(report.Hidden[1].includes('%USERPROFILE%') || report.Hidden[1].includes('%USERNAME%'), report.Hidden[1]);
  for (const line of report.Hidden) {
    assert.equal(line.toLowerCase().includes(ACCOUNT.toLowerCase()), false, 'the account name stands in the line');
    assert.equal(line.toLowerCase().includes(os.homedir().slice(3).toLowerCase()), false, 'the room under the profile stands in the line');
  }
});

/** What drivers\inspect.ps1 answered of the installer's files the first time it was asked. */
let seen;
async function inspect() {
  if (seen !== undefined) return seen;
  const out = path.join(stage('inspect'), 'report.json');
  const domain = process.env.USERDOMAIN ?? 'MACHINE';
  const run = powerShell(['-File', path.join(HERE, 'drivers', 'inspect.ps1'), '-Installer', INSTALLER, '-Out', out], {
    env: { GZT_INSPECT_PRIVATE: path.join(os.homedir(), 'AppData', 'Local', 'Temp', 'one.txt'), GZT_INSPECT_ACCOUNT: `${domain}${path.sep}${ACCOUNT} ${['C:', 'Users', ACCOUNT, 'two.txt'].join(path.sep)}` },
  });
  assert.equal(run.stderr, '', run.stderr);
  seen = JSON.parse(text(out));
  return seen;
}
