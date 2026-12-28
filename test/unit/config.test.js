import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sanitizeError } from '../../src/logging/log.js';
import { checkSecrets, ConfigError, isSecureAddress, loadConfig, MODEL_RANGES } from '../../src/server/config.js';
import { fixture } from '../helpers.js';

const APP = 'config/app.json';
const SECRETS = 'secrets/secrets.json';

/** A project root with files written under it, each a JSON value or raw text. */
function rootWith(name, files) {
  const root = fixture(name);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

/** What a refusal looks like: the workbench's own error, saying what the test expects. */
const refused = (words) => (err) => err instanceof ConfigError && words.test(err.message);
const escaped = (name) => name.replace('.', '\\.');

test('defaults pin the loopback address, the port and the values from the spec', () => {
  const cfg = loadConfig(fixture('cfg-default'));
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 17800);
  assert.equal(cfg.session.ttlDays, 30);
  // Ten characters: the owner chose that over the sixteen the spec first named.
  assert.equal(cfg.password.minLength, 10);
  assert.deepEqual(cfg.memwatch, { warnMb: 150, exitMb: 250, consecutive: 3, intervalMs: 60000 });
  assert.equal(cfg.uptime.maxDays, 7);
  assert.deepEqual(cfg.backup, { dir: path.join(cfg.rootDir, 'data', 'backup'), slots: 4, intervalDays: 7 });
  assert.deepEqual(cfg.logs, { dir: path.join(cfg.rootDir, 'logs'), maxBytes: 5 * 1024 * 1024, slots: 5 });
  // Off until it is switched on, and where the collector beside the workbench writes it; a run a minute, the rows written again every five.
  assert.deepEqual(cfg.wecom, {
    enabled: false,
    archivePath: path.join(cfg.rootDir, 'collectors', 'wecom', 'archive', 'wxwork_chat_archive.db'),
    pollMs: 60000,
    latePollMs: 300000,
  });
  // Nothing in the defaults names the owner: the address from elsewhere is the loopback one until one is given, and the mailbox has no server and no account.
  assert.equal(cfg.publicUrl, 'http://127.0.0.1:17800');
  assert.deepEqual([cfg.qmx.enabled, cfg.mail.enabled, cfg.mail.host, cfg.mail.user], [false, false, '', '']);
  assert.equal(cfg.publicEntrance.enabled, false);
  assert.equal(cfg.allowLocalUntil, null);
});

test('the server and the account are wanted only of a mailbox that is switched on', () => {
  // Off: the two may stay empty, and nothing is asked for.
  const off = loadConfig(rootWith('cfg-mail-word-off', { [APP]: { mail: { host: '', user: '  ' } } }));
  assert.deepEqual([off.mail.enabled, off.mail.host, off.mail.user], [false, '', '  ']);
  // On: each is named, and the workbench does not start until it is.
  const given = { host: 'mail.example.com', user: 'me@example.com' };
  for (const key of ['host', 'user']) {
    for (const value of ['', ' ']) {
      assert.throws(() => loadConfig(rootWith('cfg-mail-word-on', { [APP]: { mail: { enabled: true, ...given, [key]: value } } })), refused(new RegExp(`^mail\\.${key} must be a non-empty string when mail\\.enabled is true, got `)), `${key} ${String(value)}`);
    }
  }
  // Of a wrong kind they are refused either way.
  for (const enabled of [false, true]) {
    for (const key of ['host', 'user']) for (const value of [4, null]) {
      assert.throws(() => loadConfig(rootWith('cfg-mail-word-kind', { [APP]: { mail: { enabled, [key]: value } } })), refused(new RegExp(`^mail\\.${key} must be a string, got `)), `${key} ${String(value)}`);
    }
  }
  const on = loadConfig(rootWith('cfg-mail-word-given', { [APP]: { mail: { enabled: true, host: 'mail.example.com', user: 'me@example.com' } } }));
  assert.deepEqual([on.mail.enabled, on.mail.host, on.mail.user], [true, 'mail.example.com', 'me@example.com']);
});

test('the example settings load as they are, with every channel off and nothing named', () => {
  // The installer copies the example to config\app.json; what it gets must start the workbench.
  const example = readFileSync(new URL('../../config/app.example.json', import.meta.url), 'utf8');
  const cfg = loadConfig(rootWith('cfg-example', { [APP]: example }));
  assert.deepEqual([cfg.wecom.enabled, cfg.qmx.enabled, cfg.mail.enabled], [false, false, false]);
  // It holds the three channels and nothing else: no address, no account, no path.
  assert.deepEqual(JSON.parse(example), { wecom: { enabled: false }, qmx: { enabled: false }, mail: { enabled: false, host: '', user: '' } });
});

test('the rows written again are not looked for more often than the new ones', () => {
  const root = rootWith('cfg-wecom-order', { [APP]: { wecom: { pollMs: 120000, latePollMs: 60000 } } });
  assert.throws(() => loadConfig(root), refused(/^wecom\.latePollMs must be at least wecom\.pollMs \(120000\), got 60000$/));
  assert.equal(loadConfig(rootWith('cfg-wecom-order', { [APP]: { wecom: { pollMs: 60000, latePollMs: 60000 } } })).wecom.latePollMs, 60000);
});

test('the archive of WeCom can be named elsewhere, relative to the project or in full', () => {
  assert.equal(loadConfig(rootWith('cfg-wecom-path', { [APP]: { wecom: { archivePath: 'data/another-archive.db' } } })).wecom.archivePath, path.join(path.resolve('data/tmp/test/cfg-wecom-path'), 'data', 'another-archive.db'));
  assert.equal(loadConfig(rootWith('cfg-wecom-path', { [APP]: { wecom: { archivePath: 'E:/archives/wxwork.db' } } })).wecom.archivePath, path.resolve('E:/archives/wxwork.db'));
});

test('a port that is not a whole number from 1 to 65535 is refused', () => {
  for (const port of [0, -1, 65536, 17800.5, '17800', null, true]) {
    assert.throws(() => loadConfig(rootWith('cfg-badport', { [APP]: { port } })), refused(/^port must be a whole number from 1 to 65535, got /), `port ${String(port)}`);
  }
});

test('a setting that counts something must be a whole number in the range the workbench can use', () => {
  const counted = [
    ['session.ttlDays', { session: { ttlDays: 0 } }],
    // Ten years of sessions is all a cookie's clock can hold exactly.
    ['session.ttlDays', { session: { ttlDays: 3651 } }],
    // Ten is the floor of the spec: app.json may ask for more, never for less.
    ['password.minLength', { password: { minLength: 9 } }],
    ['password.minLength', { password: { minLength: 12.5 } }],
    ['password.minLength', { password: null }],
    ['password.minLength', { password: { minLength: 1025 } }],
    ['memwatch.warnMb', { memwatch: { warnMb: '150' } }],
    ['memwatch.exitMb', { memwatch: { exitMb: -1 } }],
    ['memwatch.consecutive', { memwatch: { consecutive: 0 } }],
    ['memwatch.intervalMs', { memwatch: { intervalMs: null } }],
    // Node holds a timer of at most 2147483647 ms; a longer one fires every millisecond.
    ['memwatch.intervalMs', { memwatch: { intervalMs: 2_147_483_648 } }],
    ['uptime.maxDays', { uptime: { maxDays: 0 } }],
    ['uptime.maxDays', { uptime: { maxDays: 25 } }],
    ['backup.slots', { backup: { slots: 0 } }],
    ['backup.intervalDays', { backup: { intervalDays: 0 } }],
    ['backup.intervalDays', { backup: { intervalDays: 25 } }],
    ['logs.maxBytes', { logs: { maxBytes: 'big' } }],
    // One slot leaves nothing to rotate to: the log would grow without end.
    ['logs.slots', { logs: { slots: 1 } }],
    ['logs.slots', { logs: { slots: 101 } }],
    // A run of the WeCom sync no oftener than once a second, and never past what a timer can be given.
    ['wecom.pollMs', { wecom: { pollMs: 999 } }],
    ['wecom.pollMs', { wecom: { pollMs: 2_147_483_648 } }],
    ['wecom.latePollMs', { wecom: { latePollMs: 0 } }],
  ];
  for (const [name, setting] of counted) {
    assert.throws(() => loadConfig(rootWith('cfg-badcount', { [APP]: setting })), refused(new RegExp(`^${escaped(name)} must be a whole number`)), `${name}: ${JSON.stringify(setting)}`);
  }
});

test('the edges of each range are taken', () => {
  const cfg = loadConfig(rootWith('cfg-edges', { [APP]: {
    port: 65535,
    session: { ttlDays: 3650 },
    password: { minLength: 1024 },
    memwatch: { intervalMs: 2_147_483_647 },
    uptime: { maxDays: 24 },
    backup: { intervalDays: 24 },
    logs: { slots: 100 },
    wecom: { pollMs: 1000, latePollMs: 2_147_483_647 },
  } }));
  assert.equal(cfg.port, 65535);
  assert.equal(cfg.session.ttlDays, 3650);
  assert.equal(cfg.password.minLength, 1024);
  assert.equal(cfg.memwatch.intervalMs, 2_147_483_647);
  assert.equal(cfg.uptime.maxDays, 24);
  assert.equal(cfg.logs.slots, 100);
  assert.equal(cfg.wecom.pollMs, 1000);
  assert.equal(cfg.wecom.latePollMs, 2_147_483_647);
});

test('the exit line of the memory watch must be above its warning line', () => {
  assert.throws(() => loadConfig(rootWith('cfg-memwatch-lines', { [APP]: { memwatch: { warnMb: 200, exitMb: 200 } } })), refused(/^memwatch\.exitMb must be greater than memwatch\.warnMb \(200\), got 200$/));
});

test('the shortest passphrase the workbench takes can be raised in app.json, but not below ten', () => {
  assert.equal(loadConfig(rootWith('cfg-minlength', { [APP]: { password: { minLength: 20 } } })).password.minLength, 20);
});

test('any host other than 127.0.0.1 is rejected', () => {
  assert.throws(() => loadConfig(rootWith('cfg-badhost', { [APP]: { host: '0.0.0.0' } })), /127\.0\.0\.1/);
});

// Read loosely, a file that is not an object was skipped whole, a switch that
// read "false" in quotes counted as on, a path that read nothing at all was the
// project directory itself, and the log showed a wrong value as "".

test('a configuration file that is not an object, or not JSON at all, is refused by name', () => {
  const files = [
    [APP, '{ not json', /^config\/app\.json is not valid JSON/],
    [APP, 'null', /^config\/app\.json must hold an object with settings, got null/],
    [APP, '[{"port":1}]', /must hold an object with settings, got an array/],
    [APP, '"hello"', /must hold an object with settings, got the string hello/],
    [APP, '123', /must hold an object with settings, got 123/],
    [SECRETS, 'null', /^secrets\/secrets\.json must hold an object with settings, got null/],
  ];
  for (const [file, text, words] of files) {
    // The other file is put back to nothing, so that the one under test is the first thing refused.
    const other = file === APP ? SECRETS : APP;
    assert.throws(() => loadConfig(rootWith('cfg-shape', { [file]: text, [other]: {} })), refused(words), `${file}: ${text}`);
  }
});

test('the switch of the public entrance is read strictly: false in quotes is not false', () => {
  const entrance = { teamDomain: 'https://team.example.com', aud: 'gzt', email: 'me@example.com' };
  for (const enabled of ['false', 'true', 1]) {
    assert.throws(() => loadConfig(rootWith('cfg-strict', { [SECRETS]: { publicEntrance: { ...entrance, enabled } } })), refused(/^publicEntrance\.enabled must be true or false, got /), `enabled ${String(enabled)}`);
  }
  for (const teamDomain of [123, 'team.example.com', 'ftp://team.example.com']) {
    assert.throws(() => loadConfig(rootWith('cfg-strict', { [SECRETS]: { publicEntrance: { ...entrance, enabled: true, teamDomain } } })), refused(/^publicEntrance\.teamDomain must be an http or https address, got /), `teamDomain ${String(teamDomain)}`);
  }
  for (const [name, value] of [['aud', 7], ['email', false]]) {
    assert.throws(() => loadConfig(rootWith('cfg-strict', { [SECRETS]: { publicEntrance: { ...entrance, [name]: value } } })), refused(new RegExp(`^publicEntrance\\.${name} must be a string, got `)), `${name} ${String(value)}`);
  }
  assert.throws(() => loadConfig(rootWith('cfg-strict', { [SECRETS]: { publicEntrance: 'on' } })), refused(/^publicEntrance must hold an object with the entrance settings, got /));
  // Written the right way, on is on and off is off.
  assert.equal(loadConfig(rootWith('cfg-strict', { [SECRETS]: { publicEntrance: { ...entrance, enabled: true } } })).publicEntrance.enabled, true);
  assert.equal(loadConfig(rootWith('cfg-strict', { [SECRETS]: { publicEntrance: { ...entrance, enabled: false } } })).publicEntrance.enabled, false);
});

test('a setting that names a place or an address must name one', () => {
  const places = [
    ['db.path', { db: null }],
    ['db.path', { db: 'data/gzt.db' }],
    ['db.path', { db: { path: '' } }],
    ['db.path', { db: { path: '   ' } }],
    ['db.path', { db: { path: 42 } }],
    ['backup.dir', { backup: { dir: [] } }],
    ['backup.dir', { backup: { dir: null } }],
    ['logs.dir', { logs: { dir: '' } }],
    ['audit.dir', { audit: 7 }],
    ['web.distDir', { web: { distDir: ' ' } }],
    ['wecom.archivePath', { wecom: { archivePath: '' } }],
    ['wecom.archivePath', { wecom: { archivePath: 42 } }],
  ];
  for (const [name, setting] of places) {
    // An empty path used to resolve to the project directory itself.
    assert.throws(() => loadConfig(rootWith('cfg-places', { [APP]: setting })), refused(new RegExp(`^${escaped(name)} must be a non-empty path, got `)), `${name}: ${JSON.stringify(setting)}`);
  }
  for (const publicUrl of ['', 'workbench.example', 'ftp://workbench.example', 42, null]) {
    assert.throws(() => loadConfig(rootWith('cfg-places', { [APP]: { publicUrl } })), refused(/^publicUrl must be an http or https address, got /), `publicUrl ${String(publicUrl)}`);
  }
});

test('a wrong value survives the log, which drops whatever stands in quotes', () => {
  const wrong = [
    [{ port: '17800' }, /port must be a whole number from 1 to 65535, got the string 17800$/],
    [{ logs: { maxBytes: 'big' } }, /logs\.maxBytes must be a whole number of at least 1, got the string big$/],
    [{ host: '' }, /host must be 127\.0\.0\.1, got an empty string/],
  ];
  for (const [setting, words] of wrong) {
    let caught;
    try {
      loadConfig(rootWith('cfg-shown', { [APP]: setting }));
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ConfigError, JSON.stringify(setting));
    assert.match(caught.message, words);
    assert.equal(sanitizeError(caught), caught.message, `once in the log it reads: ${sanitizeError(caught)}`);
  }
});

test('--allow-local turns on maintenance mode for 30 minutes', () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const cfg = loadConfig(fixture('cfg-default'), { argv: ['--allow-local'], now: () => now });
  assert.equal(cfg.allowLocalUntil, now + 30 * 60 * 1000);
});

test('the public entrance stays off unless team domain, aud and email are all present', () => {
  const cfg = loadConfig(rootWith('cfg-secrets', { [SECRETS]: { publicEntrance: { enabled: true, teamDomain: 'https://team.example.com', aud: '' } } }));
  assert.equal(cfg.publicEntrance.enabled, false);
});

// Read as it first was, the file written ahead of the day the entrance opens,
// its switch off and its three settings empty, kept the workbench from starting.

test('an empty team domain is the public entrance not configured yet, and is taken', () => {
  const unconfigured = { enabled: false, teamDomain: '', aud: '', email: '' };
  const cfg = loadConfig(rootWith('cfg-unconfigured', { [SECRETS]: { publicEntrance: unconfigured } }));
  assert.deepEqual(cfg.publicEntrance, unconfigured);
  // The switch on and the team domain still empty: off, as before.
  assert.equal(loadConfig(rootWith('cfg-unconfigured', { [SECRETS]: { publicEntrance: { ...unconfigured, enabled: true } } })).publicEntrance.enabled, false);
});

test('an address with whitespace in it or around it is not taken for one', () => {
  // The URL parser drops such whitespace without a word, so the check passed and the padded string was kept.
  const padded = [' https://team.example.com', 'https://team.example.com ', 'https://team.\nexample.com', 'https://team.\texample.com', '   '];
  for (const teamDomain of padded) {
    assert.throws(() => loadConfig(rootWith('cfg-padded-domain', { [SECRETS]: { publicEntrance: { enabled: true, teamDomain, aud: 'gzt', email: 'me@example.com' } } })), refused(/^publicEntrance\.teamDomain must be an http or https address, got /), JSON.stringify(teamDomain));
  }
  for (const publicUrl of [' https://workbench.example', 'https://workbench.example\n', '   ']) {
    // Its own folder: one left over from the loop above would be read first.
    assert.throws(() => loadConfig(rootWith('cfg-padded-url', { [APP]: { publicUrl } })), refused(/^publicUrl must be an http or https address, got /), JSON.stringify(publicUrl));
  }
});

test('the public entrance does not turn on for settings that hold nothing but whitespace', () => {
  const cfg = loadConfig(rootWith('cfg-blank', { [SECRETS]: { publicEntrance: { enabled: true, teamDomain: 'https://team.example.com', aud: '   ', email: ' \n' } } }));
  assert.equal(cfg.publicEntrance.enabled, false);
});

test('nothing written in the secrets file is repeated in an error, where the log would keep it', () => {
  // A token pasted into the wrong place used to stand in the error in full, and so in logs\app.log.
  const token = 'eyJhbGciOiJSUzI1NiJ9.secret-token';
  const entrance = { teamDomain: 'https://team.example.com', aud: 'gzt', email: 'me@example.com' };
  const cases = [
    [JSON.stringify(token), /^secrets\/secrets\.json must hold an object with settings, got a string$/],
    [{ publicEntrance: token }, /^publicEntrance must hold an object with the entrance settings, got a string$/],
    [{ publicEntrance: { ...entrance, enabled: token } }, /^publicEntrance\.enabled must be true or false, got a string$/],
    [{ publicEntrance: { ...entrance, teamDomain: token } }, /^publicEntrance\.teamDomain must be an http or https address, got a string$/],
    [{ publicEntrance: { ...entrance, aud: 7 } }, /^publicEntrance\.aud must be a string, got a number$/],
    // The file itself broken: the parser's own words quote what it read.
    [`{"tunnel": "${token}", broken}`, /^secrets\/secrets\.json is not valid JSON \(line 1, column \d+\)$/],
    [`{"tunnel": ${token}}`, /^secrets\/secrets\.json is not valid JSON$/],
  ];
  for (const [content, words] of cases) {
    let caught;
    try {
      loadConfig(rootWith('cfg-secrets-quiet', { [APP]: {}, [SECRETS]: content }));
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ConfigError, String(content));
    assert.match(caught.message, words);
    assert.ok(!caught.message.includes(token), `the token is in the error: ${caught.message}`);
    assert.equal(sanitizeError(caught), caught.message, `once in the log it reads: ${sanitizeError(caught)}`);
  }
});

test('a file that is not JSON is refused by where the parser gave up, never in the parser\'s words', () => {
  const cases = [
    ['{ not json', /^config\/app\.json is not valid JSON \(line 1, column 3\)$/],
    ['{\n  "port": 17800,\n  "logs": { "slots": 5, }\n}', /^config\/app\.json is not valid JSON \(line 3, column 25\)$/],
    // Where the parser names no spot, nothing more can be said: its message quotes the file.
    ['{"port": bad}', /^config\/app\.json is not valid JSON$/],
    ['{\n  "port": bad\n}', /^config\/app\.json is not valid JSON$/],
  ];
  for (const [content, words] of cases) {
    assert.throws(() => loadConfig(rootWith('cfg-json', { [APP]: content, [SECRETS]: {} })), refused(words), content);
  }
});

test('a configuration file that cannot be read is reported as that, not as broken JSON', () => {
  const root = fixture('cfg-unreadable');
  // A folder where the file should be: reading it fails before there is anything to parse.
  mkdirSync(path.join(root, APP), { recursive: true });
  assert.throws(() => loadConfig(root), (err) => !(err instanceof ConfigError) && err.code === 'EISDIR');
});

const MB = 1024 * 1024;

test('attachments: two folders may be read, a preview is at most twenty megabytes, a remote request at most two hundred', () => {
  const cfg = loadConfig(fixture('cfg-default'));
  assert.deepEqual(cfg.attach, {
    // Not the whole of data/: the database, with the passphrase and the sessions, and the backups are in there.
    // Until the WeCom channel is switched on, its folder is one of the workbench's own that holds nothing: an empty
    // path would resolve to the project directory itself, and every file in it could be asked for.
    roots: [path.join(cfg.rootDir, 'data', 'attachments', 'wxwork'), path.join(cfg.rootDir, 'data', 'attachments')],
    previewMaxBytes: 20 * MB,
    remoteMaxBytes: 200 * MB,
  });
  const other = loadConfig(rootWith('cfg-attach', { [APP]: { attachments: { wxworkDir: 'E:/wxwork-files', dataDir: 'files', previewMaxMb: 5, remoteMaxMb: 50 } } }));
  assert.deepEqual(other.attach, {
    roots: [path.resolve('E:/wxwork-files'), path.join(path.resolve('data/tmp/test/cfg-attach'), 'files')],
    previewMaxBytes: 5 * MB,
    remoteMaxBytes: 50 * MB,
  });
});

test('a megabyte of the attachments that is not a whole number of at least one is refused, and a remote request may not be allowed less than a preview', () => {
  for (const [name, value] of [
    ['attachments.previewMaxMb', 0],
    ['attachments.previewMaxMb', 2.5],
    ['attachments.previewMaxMb', '20'],
    ['attachments.previewMaxMb', null],
    ['attachments.remoteMaxMb', 0],
    ['attachments.remoteMaxMb', -5],
  ]) {
    const key = name.split('.')[1];
    assert.throws(() => loadConfig(rootWith('cfg-attach-bad', { [APP]: { attachments: { [key]: value } } })), refused(new RegExp(`^${escaped(name)} must be a whole number of at least 1, got `)), `${name} ${String(value)}`);
  }
  assert.throws(
    () => loadConfig(rootWith('cfg-attach-order', { [APP]: { attachments: { previewMaxMb: 30, remoteMaxMb: 20 } } })),
    refused(/^attachments\.remoteMaxMb must be at least attachments\.previewMaxMb \(30\), got 20$/),
  );
  assert.equal(loadConfig(rootWith('cfg-attach-order', { [APP]: { attachments: { previewMaxMb: 30, remoteMaxMb: 30 } } })).attach.remoteMaxBytes, 30 * MB);
});

test('the folders of the attachments must be named by a non-empty path', () => {
  for (const name of ['attachments.wxworkDir', 'attachments.dataDir']) {
    for (const value of ['', '   ', 5, null]) {
      const key = name.split('.')[1];
      assert.throws(() => loadConfig(rootWith('cfg-attach-folder', { [APP]: { attachments: { [key]: value } } })), refused(new RegExp(`^${escaped(name)} must be a non-empty path, got `)), `${name} ${String(value)}`);
    }
  }
});

test('the archive of Quantum Secret Message and its two intervals are read like the WeCom ones', () => {
  const cfg = loadConfig(fixture('cfg-qmx-default'));
  // Off until it is switched on; the archive is where the collector beside the workbench writes it, asked as often as the WeCom one.
  assert.deepEqual(cfg.qmx, {
    enabled: false,
    archivePath: path.join(cfg.rootDir, 'collectors', 'qmx', 'archive', 'zdxlz_chat_archive.db'),
    pollMs: 60000,
    latePollMs: 300000,
  });
  assert.equal(loadConfig(rootWith('cfg-qmx-path', { [APP]: { qmx: { archivePath: 'data/another-qmx.db' } } })).qmx.archivePath, path.join(path.resolve('data/tmp/test/cfg-qmx-path'), 'data', 'another-qmx.db'));
  assert.equal(loadConfig(rootWith('cfg-qmx-path', { [APP]: { qmx: { archivePath: 'E:/archives/qmx.db', pollMs: 5000, latePollMs: 900000 } } })).qmx.latePollMs, 900000);
  for (const [setting, words] of [
    [{ qmx: { archivePath: ' ' } }, /^qmx\.archivePath must be a non-empty path, got an empty string$/],
    [{ qmx: { archivePath: null } }, /^qmx\.archivePath must be a non-empty path, got null$/],
    [{ qmx: { pollMs: 999 } }, /^qmx\.pollMs must be a whole number from 1000 to 2147483647, got 999$/],
    [{ qmx: { pollMs: 2_147_483_648 } }, /^qmx\.pollMs must be a whole number from 1000 to 2147483647, got 2147483648$/],
    [{ qmx: { latePollMs: 0 } }, /^qmx\.latePollMs must be a whole number from 1000 to 2147483647, got 0$/],
    [{ qmx: { latePollMs: 'soon' } }, /^qmx\.latePollMs must be a whole number from 1000 to 2147483647, got the string soon$/],
    [{ qmx: { pollMs: 120000, latePollMs: 60000 } }, /^qmx\.latePollMs must be at least qmx\.pollMs \(120000\), got 60000$/],
  ]) {
    assert.throws(() => loadConfig(rootWith('cfg-qmx-bad', { [APP]: setting })), refused(words), JSON.stringify(setting));
  }
  assert.equal(loadConfig(rootWith('cfg-qmx-order', { [APP]: { qmx: { pollMs: 60000, latePollMs: 60000 } } })).qmx.latePollMs, 60000);
});
test('a channel can be switched on and off in the configuration, only by true or false, and the other is not touched', () => {
  // Both are off until the owner switches them on; what the file says is what the configuration holds.
  const on = loadConfig(rootWith('cfg-channel-on', { [APP]: { qmx: { enabled: true } } }));
  assert.deepEqual([on.qmx.enabled, on.wecom.enabled], [true, false], 'the other channel is not touched');
  const onToo = loadConfig(rootWith('cfg-channel-on-wecom', { [APP]: { wecom: { enabled: true } } }));
  assert.deepEqual([onToo.wecom.enabled, onToo.qmx.enabled], [true, false]);
  const offAgain = loadConfig(rootWith('cfg-channel-off-again', { [APP]: { qmx: { enabled: false }, wecom: { enabled: false } } }));
  assert.deepEqual([offAgain.qmx.enabled, offAgain.wecom.enabled], [false, false]);
  for (const [setting, words] of [
    [{ qmx: { enabled: 'false' } }, /^qmx\.enabled must be true or false, got the string false$/],
    [{ wecom: { enabled: null } }, /^wecom\.enabled must be true or false, got null$/],
    [{ wecom: { enabled: 1 } }, /^wecom\.enabled must be true or false, got 1$/],
    [{ qmx: 'on' }, /^qmx must hold an object with the settings of the channel, got the string on$/],
  ]) {
    assert.throws(() => loadConfig(rootWith('cfg-channel-switch', { [APP]: setting })), refused(words), JSON.stringify(setting));
  }
});

test('files have a quota of their own in the configuration: nine hundred a minute, and a whole number from one', () => {
  assert.equal(loadConfig(fixture('cfg-file-quota')).rateLimit.attachPerMinute, 900);
  assert.equal(loadConfig(rootWith('cfg-file-quota-more', { [APP]: { rateLimit: { attachPerMinute: 1800 } } })).rateLimit.attachPerMinute, 1800);
  for (const [setting, words] of [
    [{ attachPerMinute: 0 }, /^rateLimit\.attachPerMinute must be a whole number from 1 to 2147483647, got 0$/],
    [{ attachPerMinute: 'many' }, /^rateLimit\.attachPerMinute must be a whole number from 1 to 2147483647, got the string many$/],
    [{ attachPerMinute: 2.5 }, /^rateLimit\.attachPerMinute must be a whole number from 1 to 2147483647, got 2\.5$/],
    [{ attachPerMinute: null }, /^rateLimit\.attachPerMinute must be a whole number from 1 to 2147483647, got null$/],
  ]) {
    assert.throws(() => loadConfig(rootWith('cfg-file-quota-bad', { [APP]: { rateLimit: setting } })), refused(words), JSON.stringify(setting));
  }
});
test('the model’s settings are read as given, and its key as whether there is one', () => {
  const bare = loadConfig(fixture('cfg-ai-default'));
  // The model the owner chose on 2026-12-09, by the Anthropic-compatible way. Since 2026-12-28 how long it may answer is not said (the workbench limits it to nothing), and no calls or tokens of a day are counted.
  assert.deepEqual(bare.ai, {
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    model: 'glm-5.4',
    apiStyle: 'anthropic',
    apiKey: '',
    timeoutMs: 60000,
    maxTokens: null,
    batchTokens: 6000,
    batchItems: 10,
    intervalMinutes: 10,
    // None asked first: the one model is asked alone, as before 2026-12-17.
    askedFirst: [],
    // The keys of the other addresses, handed over whole, for the page that keeps the list (2026-12-21). The one key belongs to the one model, wherever its address says it is asked.
    apiKeys: new Map(),
  });
  // A configuration written before 2026-12-28, still naming the caps of a day: it is read, says nothing of them, and holds the size it gives.
  const given = loadConfig(rootWith('cfg-ai-given', { [APP]: { ai: { model: 'glm-4.9', dailyCallCap: 50, dailyTokenCap: 900000, maxTokens: 8192, intervalMinutes: 5 } }, [SECRETS]: { ai: { apiKey: ' a-made-up-key ' } } }));
  assert.deepEqual([given.ai.model, given.ai.intervalMinutes, given.ai.timeoutMs, given.ai.maxTokens, 'dailyCallCap' in given.ai, 'dailyTokenCap' in given.ai], ['glm-4.9', 5, 60000, 8192, false, false]);
  assert.equal(given.ai.apiKey, 'a-made-up-key', 'the key is there for the one that calls the model, without the room left around it');
  // A key that says nothing is no key.
  assert.equal(loadConfig(rootWith('cfg-ai-blank', { [SECRETS]: { ai: { apiKey: '   ' } } })).ai.apiKey, '');
  for (const [setting, words] of [
    [{ timeoutMs: 999 }, /^ai\.timeoutMs must be a whole number from 1000 to 2147483647, got 999$/],
    [{ maxTokens: 1023 }, /^ai\.maxTokens must be a whole number from 1024 to 2147483647, got 1023$/],
    [{ batchTokens: 99 }, /^ai\.batchTokens must be a whole number from 100 to 2147483647, got 99$/],
    [{ batchItems: 0 }, /^ai\.batchItems must be a whole number from 1 to 50, got 0$/],
    [{ batchItems: 51 }, /^ai\.batchItems must be a whole number from 1 to 50, got 51$/],
    [{ intervalMinutes: 0 }, /^ai\.intervalMinutes must be a whole number from 1 to 2147483647, got 0$/],
    [{ baseUrl: 'http://open.bigmodel.cn/api/anthropic' }, /^ai\.baseUrl must be an https address, got the string http:\/\/open\.bigmodel\.cn\/api\/anthropic$/],
    [{ baseUrl: 'https://open.bigmodel.cn/api/anthropic x' }, /^ai\.baseUrl must be an https address, got the string https:\/\/open\.bigmodel\.cn\/api\/anthropic x$/],
    [{ baseUrl: 'https://open.bigmodel.cn/api/anthropic#x' }, /^ai\.baseUrl must be an https address, got the string https:\/\/open\.bigmodel\.cn\/api\/anthropic#x$/],
    [{ baseUrl: 'https://a-name:a-word!@open.bigmodel.cn/api/anthropic' }, /^ai\.baseUrl must be an https address, got the string https:\/\/a-name:a-word!@open\.bigmodel\.cn\/api\/anthropic$/],
    [{ baseUrl: 42 }, /^ai\.baseUrl must be an https address, got 42$/],
    [{ model: '' }, /^ai\.model must be a non-empty string, got an empty string$/],
    [{ model: 5 }, /^ai\.model must be a non-empty string, got 5$/],
  ]) {
    assert.throws(() => loadConfig(rootWith('cfg-ai-bad', { [APP]: { ai: setting } })), refused(words), JSON.stringify(setting));
  }
});

test('an explicitly OpenAI model API style is kept', () => {
  const cfg = loadConfig(rootWith('cfg-ai-openai', { [APP]: { ai: { apiStyle: 'openai' } } }));
  assert.equal(cfg.ai.apiStyle, 'openai');
});

test('the model API style accepts only anthropic or openai, without exposing a key', () => {
  const madeUpKey = 'a-key-that-must-not-be-repeated';
  for (const apiStyle of [42, null, true, [], {}, '', 'OpenAI', 'qwen']) {
    const failure = (() => {
      try {
        loadConfig(rootWith('cfg-ai-style-bad', { [APP]: { ai: { apiStyle } }, [SECRETS]: { ai: { apiKey: madeUpKey } } }));
        return null;
      } catch (err) {
        return err;
      }
    })();
    assert.ok(failure instanceof ConfigError, `apiStyle ${JSON.stringify(apiStyle)}`);
    assert.match(failure.message, /^ai\.apiStyle must be anthropic or openai, got /);
    assert.equal(sanitizeError(failure), failure.message);
    assert.equal(failure.message.includes(madeUpKey), false);
  }
});

const HOME_MODEL = { model: 'Qwen4-made-up', baseUrl: 'https://home.example', apiStyle: 'openai', maxTokens: 4096, timeoutMs: 60000 };

test('the models asked first are read as listed, before the one model, and each takes what it does not say from it', () => {
  const listed = loadConfig(rootWith('cfg-ai-first', { [APP]: { ai: { askedFirst: [HOME_MODEL, { model: 'glm-4.9' }] } } }));
  assert.deepEqual(listed.ai.askedFirst, [
    { model: 'Qwen4-made-up', baseUrl: 'https://home.example', apiStyle: 'openai', timeoutMs: 60000, maxTokens: 4096, apiKey: '' },
    { model: 'glm-4.9', baseUrl: 'https://open.bigmodel.cn/api/anthropic', apiStyle: 'anthropic', timeoutMs: 60000, maxTokens: null, apiKey: '' },
  ]);
  // The one model is unchanged: it is the one asked last, with the one key, and (as nothing is said) limited to nothing.
  assert.deepEqual([listed.ai.model, listed.ai.baseUrl, listed.ai.maxTokens, listed.ai.apiKey], ['glm-5.4', 'https://open.bigmodel.cn/api/anthropic', null, '']);
});

test('how long a model may answer is said by the configuration or not at all (2026-12-28): a model asked first takes the word of the one model where it says nothing itself', () => {
  const askedFirst = [HOME_MODEL, { model: 'glm-4.9' }, { model: 'q', baseUrl: 'https://third.example', maxTokens: 1024 }];
  const nothing = loadConfig(rootWith('cfg-ai-size-nothing', { [APP]: { ai: { askedFirst } } }));
  assert.deepEqual([nothing.ai.maxTokens, ...nothing.ai.askedFirst.map((one) => one.maxTokens)], [null, 4096, null, 1024]);
  const said = loadConfig(rootWith('cfg-ai-size-said', { [APP]: { ai: { maxTokens: 8192, askedFirst } } }));
  assert.deepEqual([said.ai.maxTokens, ...said.ai.askedFirst.map((one) => one.maxTokens)], [8192, 4096, 8192, 1024]);
});

test('a model asked first uses the key of its own address: the one key stays with the one address, and another address brings its own', () => {
  const mainKey = 'a-made-up-key-of-the-one-model';
  const homeKey = 'a-made-up-key-of-home';
  const app = { ai: { askedFirst: [HOME_MODEL, { model: 'glm-4.9' }, { model: 'Qwen4-made-up', baseUrl: 'https://second.example' }] } };
  const both = loadConfig(rootWith('cfg-ai-first-keys', { [APP]: app, [SECRETS]: { ai: { apiKey: ` ${mainKey} `, apiKeys: { 'HOME.example': ` ${homeKey} ` } } } }));
  assert.deepEqual(both.ai.askedFirst.map((one) => one.apiKey), [homeKey, mainKey, ''], 'the key of one address is never sent to another');
  assert.equal(both.ai.apiKey, mainKey);
});

test('the models asked first take only well-formed models, and never say a key', () => {
  const madeUpKey = 'a-key-that-must-not-be-repeated';
  for (const [askedFirst, words] of [
    ['glm-5.4', /^ai\.askedFirst must be an array, got the string glm-5\.4$/],
    [['glm-5.4'], /^ai\.askedFirst\[0\] must hold an object with a model, got the string glm-5\.4$/],
    [[null], /^ai\.askedFirst\[0\] must hold an object with a model, got null$/],
    [[{ baseUrl: 'https://home.example' }], /^ai\.askedFirst\[0\]\.model must be a non-empty string, got nothing$/],
    [[{ model: 'q', baseUrl: 'http://home.example' }], /^ai\.askedFirst\[0\]\.baseUrl must be an https address, got the string http:\/\/home\.example$/],
    // An address with a fragment, a query or a name and word in it would send the key somewhere it was not meant for, or nowhere.
    [[{ model: 'q', baseUrl: 'https://home.example#x' }], /^ai\.askedFirst\[0\]\.baseUrl must be an https address, got the string https:\/\/home\.example#x$/],
    [[{ model: 'q', baseUrl: 'https://home.example?v=1' }], /^ai\.askedFirst\[0\]\.baseUrl must be an https address, got the string https:\/\/home\.example\?v=1$/],
    [[{ model: 'q', baseUrl: 'https://a-name:a-word!@home.example' }], /^ai\.askedFirst\[0\]\.baseUrl must be an https address, got the string https:\/\/a-name:a-word!@home\.example$/],
    [[{ model: 'q', apiStyle: 'grpc' }], /^ai\.askedFirst\[0\]\.apiStyle must be anthropic or openai, got the string grpc$/],
    [[{ model: 'q', timeoutMs: 999 }], /^ai\.askedFirst\[0\]\.timeoutMs must be a whole number from 1000 to 2147483647, got 999$/],
    [[{ model: 'q', maxTokens: 1023 }], /^ai\.askedFirst\[0\]\.maxTokens must be a whole number from 1024 to 2147483647, got 1023$/],
    [[{ model: 'q', timeoutMs: '6000' }], /^ai\.askedFirst\[0\]\.timeoutMs must be a whole number from 1000 to 2147483647, got the string 6000$/],
    [[{ model: 'q', baseUrl: 'https://home.example', timeoutMs: 1000 }, { model: 'q', baseUrl: 'https://home.example', maxTokens: 1024 }], /^ai\.askedFirst\[1\] says the same model at the same address as ai\.askedFirst\[0\]$/],
    // The one model is asked last anyway: named here, it would be asked twice.
    [[{ model: 'glm-5.4' }], /^ai\.askedFirst\[0\] is the one model \(ai\.model at ai\.baseUrl\), which is asked last$/],
    // A key belongs in the secrets file: one written here is refused by its name, whatever its value.
    [[{ model: 'q', apiKey: madeUpKey }], /^ai\.askedFirst\[0\] holds what is not read here: apiKey$/],
  ]) {
    const failure = (() => {
      try {
        loadConfig(rootWith('cfg-ai-first-bad', { [APP]: { ai: { askedFirst } }, [SECRETS]: { ai: { apiKey: madeUpKey } } }));
        return null;
      } catch (err) {
        return err;
      }
    })();
    assert.ok(failure instanceof ConfigError, JSON.stringify(askedFirst));
    assert.match(failure.message, words);
    assert.equal(sanitizeError(failure), failure.message);
    assert.equal(failure.message.includes(madeUpKey), false);
  }
});

test('the keys of other addresses are read by address, each a string; a wrong one is named by its position and its kind alone, never by what stands in the file', () => {
  const withKey = loadConfig(rootWith('cfg-ai-api-keys', { [APP]: { ai: { askedFirst: [HOME_MODEL] } }, [SECRETS]: { ai: { apiKeys: { 'home.example': ' a-made-up-home-key ' } } } }));
  assert.equal(withKey.ai.askedFirst[0].apiKey, 'a-made-up-home-key');
  // An address is a name in that file, and a key pasted where the address goes would be one: neither is repeated.
  const pasted = 'a-key-pasted-where-the-address-goes';
  const failure = (() => {
    try {
      loadConfig(rootWith('cfg-ai-api-keys-kind', { [SECRETS]: { ai: { apiKeys: { 'home.example': 'a-made-up-home-key', [pasted]: null } } } }));
      return null;
    } catch (err) {
      return err;
    }
  })();
  assert.ok(failure instanceof ConfigError);
  assert.equal(failure.message, 'ai.apiKeys entry 2 must be a string, got null');
  assert.equal(sanitizeError(failure), failure.message);
  assert.equal(failure.message.includes(pasted), false);
  assert.throws(() => loadConfig(rootWith('cfg-ai-api-keys-shape', { [SECRETS]: { ai: { apiKeys: ['home.example'] } } })), refused(/^ai\.apiKeys must hold an object with a key for each address, got an array$/));
});

test('the keys of every address are handed over whole with the one address the one key belongs to, for the page that keeps the list of models', () => {
  const loaded = loadConfig(rootWith('cfg-ai-keys-handed-over', { [APP]: { ai: { askedFirst: [HOME_MODEL] } }, [SECRETS]: { ai: { apiKey: ' a-made-up-main-key ', apiKeys: { 'HOME.example': ' a-made-up-home-key ' } } } }));
  assert.deepEqual([...loaded.ai.apiKeys], [['home.example', 'a-made-up-home-key']], 'by host, in lower case, without the room around the key');
  assert.equal(loaded.ai.apiKey, 'a-made-up-main-key');
  // An address whose key the page is to hold to the start's own rule: https, and nothing with room around it.
  assert.equal(isSecureAddress('https://home.example/v1'), true);
  for (const bad of ['http://home.example', 'https://a-name:a-word!@home.example', 'https://home.example#x', 'https://home.example?v=1', 'https://home.example x', 'home.example', 42, undefined]) {
    assert.equal(isSecureAddress(bad), false, String(bad));
  }
  // The wait and the size a model may be given are the ones the start holds the configuration file to.
  for (const [setting, [least, most]] of Object.entries(MODEL_RANGES)) {
    assert.doesNotThrow(() => loadConfig(rootWith(`cfg-ai-range-${setting}-edges`, { [APP]: { ai: { [setting]: least }, ...{} } })));
    assert.ok(least < most && Number.isSafeInteger(most), setting);
  }
  assert.throws(() => loadConfig(rootWith('cfg-ai-range-timeout-under', { [APP]: { ai: { timeoutMs: MODEL_RANGES.timeoutMs[0] - 1 } } })), ConfigError);
  assert.throws(() => loadConfig(rootWith('cfg-ai-range-tokens-under', { [APP]: { ai: { maxTokens: MODEL_RANGES.maxTokens[0] - 1 } } })), ConfigError);
});

test('a secrets file is checked as the start would read it: what the start refuses it refuses, saying only the kind of what is wrong', () => {
  const good = { publicEntrance: { enabled: false, teamDomain: '', aud: '', email: '' }, ai: { apiKey: 'a-made-up-main-key', apiKeys: { 'home.example': 'a-made-up-home-key' } }, mail: { clientPassword: 'a-made-up-mail-password' } };
  assert.doesNotThrow(() => checkSecrets(good));
  assert.doesNotThrow(() => checkSecrets({}));
  const pasted = 'a-key-pasted-where-an-address-goes';
  for (const [secrets, words] of [
    [{ ai: { apiKey: null } }, /^ai\.apiKey must be a string, got null$/],
    [{ ai: { apiKeys: { 'home.example': 'a-made-up-home-key', [pasted]: null } } }, /^ai\.apiKeys entry 2 must be a string, got null$/],
    // A number: its kind and what it reads as are not one word, and only the kind is said.
    [{ ai: { apiKeys: { 'home.example': 'a-made-up-home-key', [pasted]: 12345678901 } } }, /^ai\.apiKeys entry 2 must be a string, got a number$/],
    [{ ai: { apiKeys: ['home.example'] } }, /^ai\.apiKeys must hold an object with a key for each address, got an array$/],
    [{ mail: { clientPassword: 5 } }, /^mail\.clientPassword must be a string, got a number$/],
    [{ publicEntrance: { enabled: 'false' } }, /^publicEntrance\.enabled must be true or false, got a string$/],
  ]) {
    const failure = (() => { try { checkSecrets(secrets); return null; } catch (err) { return err; } })();
    assert.equal(failure instanceof ConfigError, true, JSON.stringify(Object.keys(secrets)));
    assert.match(failure.message, words);
    assert.equal(failure.message.includes(pasted) || failure.message.includes('a-made-up'), false);
  }
});

test('nothing of the model’s key reaches an error: a wrong key is named by its kind, and a right one is in no message', () => {
  assert.throws(() => loadConfig(rootWith('cfg-ai-key-kind', { [SECRETS]: { ai: { apiKey: 42 } } })), refused(/^ai\.apiKey must be a string, got a number$/));
  assert.throws(() => loadConfig(rootWith('cfg-ai-key-kind', { [SECRETS]: { ai: { apiKey: { key: 'x' } } } })), refused(/^ai\.apiKey must be a string, got an object$/));
  // A fault elsewhere in the configuration, with a key in the secrets file: the reason names the fault and nothing else.
  const failure = (() => { try { loadConfig(rootWith('cfg-ai-key-quiet', { [APP]: { port: 0 }, [SECRETS]: { ai: { apiKey: 'a-made-up-key' } } })); return null; } catch (err) { return err; } })();
  assert.equal(failure instanceof ConfigError, true);
  assert.match(failure.message, /^port must be a whole number/);
  assert.equal(JSON.stringify(sanitizeError(failure)).includes('a-made-up-key'), false);
});

test('corporate mail has its measured defaults, resolves its own folders, and reads only the client password from secrets', () => {
  const cfg = loadConfig(rootWith('cfg-mail-default', { [SECRETS]: { mail: { clientPassword: ' a-made-up-mail-password ' } } }));
  // Off, with no server and no account: both are the owner's to give. The rest is measured.
  assert.deepEqual([cfg.mail.enabled, cfg.mail.host, cfg.mail.user], [false, '', '']);
  assert.equal(cfg.mail.port, 993);
  assert.equal(cfg.mail.secure, true, 'TLS is the default');
  assert.equal(loadConfig(rootWith('cfg-mail-loopback-plain', { [APP]: { mail: { host: '127.0.0.1', port: 19993, secure: false } } })).mail.secure, false, 'a local plaintext fixture can be configured without TLS');
  assert.deepEqual(cfg.mail.folders, []);
  assert.deepEqual([cfg.mail.inboxPollMs, cfg.mail.otherPollMs], [300000, 1800000]);
  assert.deepEqual([cfg.mail.largeBytes, cfg.mail.dailyBytes], [26214400, 524288000]);
  assert.deepEqual([cfg.mail.externalImageBytes, cfg.mail.externalImageDailyBytes, cfg.mail.externalImageTimeoutMs], [5242880, 52428800, 10000]);
  assert.equal(cfg.mail.dataDir, path.join(cfg.rootDir, 'data', 'mail'));
  assert.equal(cfg.mail.tmpDir, path.join(cfg.rootDir, 'data', 'tmp', 'mail'));
  assert.equal(cfg.mail.cacheDir, path.join(cfg.rootDir, 'data', 'attachments', 'mail'), 'inside the folder attachments may be read from');
  assert.equal(cfg.mail.attachmentCacheMaxBytes, 512 * 1024 * 1024);
  assert.equal(loadConfig(rootWith('cfg-mail-cache', { [APP]: { mail: { cacheDir: 'elsewhere/mail-cache', attachmentCacheMaxBytes: 0 } } })).mail.attachmentCacheMaxBytes, 0, 'zero is a limit of its own: nothing more is cached');
  assert.equal(cfg.mail.clientPassword, 'a-made-up-mail-password');
  assert.equal(loadConfig(fixture('cfg-mail-no-password')).mail.clientPassword, '');
  assert.equal(loadConfig(rootWith('cfg-mail-off', { [APP]: { mail: { enabled: false, folders: ['INBOX', 'Custom'] } } })).mail.enabled, false);
});

test('every mail count, path, switch and folder name is checked before the workbench runs', () => {
  const counts = ['port', 'inboxPollMs', 'otherPollMs', 'largeBytes', 'dailyBytes', 'externalImageBytes', 'externalImageDailyBytes', 'externalImageTimeoutMs'];
  for (const key of counts) {
    for (const value of [0, 2.5, 'many', null]) {
      assert.throws(() => loadConfig(rootWith('cfg-mail-count', { [APP]: { mail: { [key]: value } } })), refused(new RegExp(`^mail\\.${key} must be a whole number `)), `${key} ${String(value)}`);
    }
  }
  for (const key of ['dataDir', 'tmpDir', 'cacheDir']) {
    for (const value of ['', '   ', 5, null]) {
      assert.throws(() => loadConfig(rootWith('cfg-mail-place', { [APP]: { mail: { [key]: value } } })), refused(new RegExp(`^mail\\.${key} must be a non-empty path, got `)), `${key} ${String(value)}`);
    }
  }
  for (const key of ['enabled', 'secure']) for (const value of ['false', 1, null]) assert.throws(() => loadConfig(rootWith('cfg-mail-switch', { [APP]: { mail: { [key]: value } } })), refused(new RegExp(`^mail\\.${key} must be true or false, got `)));
  // The server and the account of a switched-off mailbox may be empty (the test above); of one that is switched on they are wanted.
  const mailbox = { host: 'mail.example.com', user: 'me@example.com' };
  for (const key of ['host', 'user']) for (const value of ['', ' ']) assert.throws(() => loadConfig(rootWith('cfg-mail-word', { [APP]: { mail: { enabled: true, ...mailbox, [key]: value } } })), refused(new RegExp(`^mail\\.${key} must be a non-empty string when mail\\.enabled is true, got `)));
  for (const key of ['host', 'user']) for (const value of [4, null]) assert.throws(() => loadConfig(rootWith('cfg-mail-word-kind', { [APP]: { mail: { [key]: value } } })), refused(new RegExp(`^mail\\.${key} must be a string, got `)));
  for (const folders of ['INBOX', [1], [''], {}]) assert.throws(() => loadConfig(rootWith('cfg-mail-folders', { [APP]: { mail: { folders } } })), refused(/^mail\.folders must be an array of non-empty strings, got /));
});

test('plaintext mail is limited to a loopback fixture, never a remote mailbox', () => {
  assert.throws(
    () => loadConfig(rootWith('cfg-mail-remote-plain', { [APP]: { mail: { host: 'mail.example.com', secure: false } } })),
    refused(/^mail\.secure must stay true unless mail\.host is 127\.0\.0\.1$/),
  );
});

test('a mail password of the wrong kind is named by its kind alone, and a fault elsewhere never repeats it', () => {
  for (const [value, kind] of [[42, 'a number'], [{ password: 'made-up' }, 'an object'], [null, 'null']]) {
    assert.throws(() => loadConfig(rootWith('cfg-mail-password-kind', { [SECRETS]: { mail: { clientPassword: value } } })), refused(new RegExp(`^mail\\.clientPassword must be a string, got ${kind}$`)));
  }
  assert.throws(() => loadConfig(rootWith('cfg-mail-password-shape', { [SECRETS]: { mail: 'made-up' } })), refused(/^mail must hold an object with the client password, got a string$/));
  const failure = (() => { try { loadConfig(rootWith('cfg-mail-password-quiet', { [APP]: { port: 0 }, [SECRETS]: { mail: { clientPassword: 'a-made-up-mail-password' } } })); return null; } catch (err) { return err; } })();
  assert.equal(failure instanceof ConfigError, true);
  assert.equal(JSON.stringify(sanitizeError(failure)).includes('a-made-up-mail-password'), false);
});
