/**
 * The kinds of words in the book of rules, the first layer of finding what
 * the owner has to do (the spec's 8.1).
 */
export const TODO_RULE_KINDS = ['time', 'action', 'negation', 'ack'];

/**
 * The words the book of rules comes with, by kind: time words and action
 * words are what a candidate is made of, negations speak against it, and an
 * answer that is only an acknowledgement (收到 and the like) is nothing. They
 * are the seed of the seventh migration, so they live here and not in the
 * module of the rules: the threads of the sync load this file, and stamp
 * themselves by it, and need nothing of the rules. A word is changed after
 * that migration only by a later migration.
 */
export const TODO_RULE_SEED = Object.freeze({
  time: ['今天', '今日', '明天', '明日', '后天', '本周', '这周', '下周', '周一', '周二', '周三', '周四', '周五', '周六', '周日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日', '月底', '季度末', '年底', '下班前', '点前', '号前', '之前', '以前', '以内', '之内', '截止', '截至', '限期', '时限', '逾期'],
  action: ['请', '务必', '上报', '报送', '报备', '提交', '反馈', '回复', '回执', '填报', '填写', '报名', '参会', '参加', '出席', '值班', '值守', '签收', '签到', '确认', '核对', '核实', '整改', '办理', '落实', '统计', '汇总', '收集', '转发', '传达', '补充', '完善', '按时', '及时', '尽快', '回传', '交至', '报送至', '发至', '联系人'],
  negation: ['周报', '月报', '年报', '工作总结', '简报', '通报', '自动回复', '自动消息', '系统消息', '温馨提示', '宣传', '广告', '公众号', '知识分享', '放假通知', '节日快乐'],
  ack: ['收到', '知道了', '好的', '好', '嗯', '明白', '了解', '谢谢', '不客气', '没问题', 'ok', 'OK', '辛苦了', '感谢', '赞'],
});

/** The seed words as the statements that write them, built in. */
const TODO_RULE_SEED_SQL = Object.entries(TODO_RULE_SEED)
  .flatMap(([kind, words]) => words.map((word) => `INSERT INTO rules (kind, pattern, builtin, created_at) VALUES ('${kind}', '${word.replace(/'/g, "''")}', 1, 0);`))
  .join('\n      ');

/**
 * Schema migrations, applied in order by migrate().
 * Append only. Never edit a migration that has been applied anywhere.
 */
export const MIGRATIONS = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        salt BLOB NOT NULL,
        hash BLOB NOT NULL,
        scrypt_n INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        via TEXT NOT NULL,
        device TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    id: '002_message_base',
    sql: `
      CREATE TABLE categories (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL DEFAULT 0,
        builtin INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE conversations (
        id INTEGER PRIMARY KEY,
        channel TEXT NOT NULL,
        ext_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        category_id INTEGER REFERENCES categories(id),
        pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)),
        last_read_at INTEGER NOT NULL DEFAULT 0,
        last_msg_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        UNIQUE (channel, ext_id)
      );
      CREATE TABLE people (
        id INTEGER PRIMARY KEY,
        channel TEXT NOT NULL,
        ext_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        dept TEXT NOT NULL DEFAULT '',
        is_self INTEGER NOT NULL DEFAULT 0 CHECK (is_self IN (0, 1)),
        UNIQUE (channel, ext_id)
      );
      CREATE TABLE category_items (
        category_id INTEGER NOT NULL REFERENCES categories(id),
        conv_id INTEGER NOT NULL REFERENCES conversations(id),
        PRIMARY KEY (category_id, conv_id)
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        channel TEXT NOT NULL,
        conv_id INTEGER NOT NULL REFERENCES conversations(id),
        ext_uid TEXT NOT NULL,
        sender_id INTEGER REFERENCES people(id),
        sender_name TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL,
        type TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '',
        quote_json TEXT NOT NULL DEFAULT '',
        mentions_json TEXT NOT NULL DEFAULT '',
        at_me INTEGER NOT NULL DEFAULT 0 CHECK (at_me IN (0, 1)),
        is_self INTEGER NOT NULL DEFAULT 0 CHECK (is_self IN (0, 1)),
        is_revoked INTEGER NOT NULL DEFAULT 0 CHECK (is_revoked IN (0, 1)),
        html_sanitized TEXT NOT NULL DEFAULT '',
        archive_id INTEGER NOT NULL DEFAULT 0,
        synced_at INTEGER NOT NULL,
        UNIQUE (channel, ext_uid)
      );
      CREATE INDEX messages_by_conversation ON messages (conv_id, sent_at);
      CREATE INDEX messages_by_time ON messages (channel, sent_at);
      CREATE VIRTUAL TABLE messages_fts USING fts5(body, voice, ocr, quote_text, attach, person, conv, tokenize = 'unicode61', content = '', contentless_delete = 1);
      CREATE TABLE attachments (
        id INTEGER PRIMARY KEY,
        message_id INTEGER NOT NULL REFERENCES messages(id),
        kind TEXT NOT NULL,
        filename TEXT NOT NULL DEFAULT '',
        ext TEXT NOT NULL DEFAULT '',
        mime TEXT NOT NULL DEFAULT '',
        size INTEGER NOT NULL DEFAULT 0,
        md5 TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        local_path TEXT NOT NULL DEFAULT '',
        part_ref TEXT NOT NULL DEFAULT '',
        cid TEXT NOT NULL DEFAULT '',
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX attachments_by_message ON attachments (message_id);
      CREATE TABLE stars (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id),
        at INTEGER NOT NULL
      );
      CREATE TABLE sync_state (
        channel TEXT PRIMARY KEY,
        cursor TEXT NOT NULL DEFAULT '{}',
        last_run_at INTEGER NOT NULL DEFAULT 0,
        last_ok_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle',
        progress REAL NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO categories (id, name, position, builtin) VALUES
        (1, '上级与本部通知', 1, 1),
        (2, '需我办理', 2, 1),
        (3, '会议与培训', 3, 1),
        (4, '安全生产', 4, 1),
        (5, '报表与数据', 5, 1),
        (6, '人事与行政', 6, 1),
        (7, '日常沟通', 7, 1);
    `,
  },
  {
    id: '003_reading',
    sql: `
      -- Where the owner had read a conversation to, as an arrival number: a
      -- message that arrived after it is new. Zero is "nothing read yet", which
      -- is where a conversation that began after the installation starts.
      ALTER TABLE conversations ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0;
      -- The contact at the other end of a single chat.
      ALTER TABLE conversations ADD COLUMN peer_id INTEGER REFERENCES people(id);
      -- What counts a conversation's new messages: read by the arrival number
      -- alone, with the rest of the rule inside the index, so that no row of
      -- the message is opened for it.
      CREATE INDEX messages_by_arrival ON messages (conv_id, archive_id, is_self, type, at_me);
      CREATE INDEX messages_by_sender ON messages (sender_id, sent_at);
      CREATE INDEX conversations_by_peer ON conversations (peer_id);
    `,
  },
  {
    id: '004_feed_order',
    sql: `
      -- The feed of everything is read from the newest message on: by this
      -- index, in its order, and the reading stops at the end of the page.
      -- Without it every page of the feed sorted the whole table first.
      CREATE INDEX messages_by_sent ON messages (sent_at, id);
    `,
  },
  {
    id: '005_new_since',
    sql: `
      -- Where "new" begins in a conversation, as the moment it was sent, in
      -- milliseconds: a message sent before it is never new here, however
      -- late it arrived. A channel whose archive is still being filled with
      -- history gives its conversations the moment the channel was installed;
      -- those old rows come in with arrival numbers of their own, and would
      -- otherwise count as new for ever. Zero is no floor at all.
      ALTER TABLE conversations ADD COLUMN new_since INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: '006_arrival_floor',
    sql: `
      -- The index of the arrival number, made again with the moment the message
      -- was sent in it. What is new in a conversation is counted by this index
      -- from the mark the conversation was read to. The rule asks also whether
      -- the message was sent after the conversation's floor (new_since), and
      -- the moment was not in the index: every message after the mark was
      -- opened for that one question. In a conversation nobody had read on the
      -- workbench since it began, that is every message of it. The third
      -- migration said of its index that no row is opened for the count; from
      -- here that is so.
      DROP INDEX messages_by_arrival;
      CREATE INDEX messages_by_arrival ON messages (conv_id, archive_id, sent_at, is_self, type, at_me);
    `,
  },
  {
    id: '007_todos',
    sql: `
      -- What the workbench keeps of to-dos (the spec's eighth and ninth
      -- sections). A to-do is made from messages (todo_sources), changed by
      -- the owner (todo_events), and found by the rules and by the model
      -- (candidate_log of every message looked at; ai_jobs of every call).
      -- reminders says when a to-do is to be spoken of; todo_state, by
      -- channel, up to which message the rules have looked; todo_blacklist
      -- holds the fingerprints the owner said are never a to-do. The book of
      -- rules comes with its seed words, built in: they may be switched off,
      -- not deleted.
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'snoozed', 'done', 'cancelled', 'expired', 'merged')),
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        -- When it is due, and what the message said of that: the owner sees both.
        due_at INTEGER,
        due_text TEXT NOT NULL DEFAULT '',
        priority TEXT NOT NULL DEFAULT '',
        owner_is_me INTEGER NOT NULL DEFAULT 1 CHECK (owner_is_me IN (0, 1)),
        deliverable TEXT NOT NULL DEFAULT '',
        deliver_to TEXT NOT NULL DEFAULT '',
        confidence REAL NOT NULL DEFAULT 0,
        rule_score REAL NOT NULL DEFAULT 0,
        -- How sure the workbench is: by both the rules and the model, by one of them, by the rules alone, or by the owner's own hand.
        tier TEXT NOT NULL CHECK (tier IN ('high', 'medium', 'rule', 'manual')),
        reason TEXT NOT NULL DEFAULT '',
        basis TEXT NOT NULL DEFAULT '',
        fingerprint TEXT NOT NULL DEFAULT '',
        from_message_id INTEGER REFERENCES messages(id),
        merged_into INTEGER REFERENCES todos(id),
        snooze_until INTEGER,
        done_at INTEGER,
        dismissed_reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX todos_by_state ON todos (status, due_at, id);
      CREATE TABLE todo_sources (
        todo_id INTEGER NOT NULL REFERENCES todos(id),
        message_id INTEGER NOT NULL REFERENCES messages(id),
        role TEXT NOT NULL CHECK (role IN ('origin', 'duplicate', 'manual', 'done')),
        at INTEGER NOT NULL,
        PRIMARY KEY (todo_id, message_id)
      );
      CREATE INDEX todo_sources_by_message ON todo_sources (message_id);
      CREATE TABLE todo_events (
        id INTEGER PRIMARY KEY,
        todo_id INTEGER NOT NULL REFERENCES todos(id),
        action TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL
      );
      CREATE INDEX todo_events_by_todo ON todo_events (todo_id, id);
      CREATE TABLE candidate_log (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id),
        rule_score REAL NOT NULL,
        -- What became of the message: sent to the model (send), held for a quiet day (grey), or no candidate (none).
        tier TEXT NOT NULL CHECK (tier IN ('send', 'grey', 'none')),
        hits_json TEXT NOT NULL DEFAULT '[]',
        -- What the rules read of it: the due time in words, and the fingerprint of its words.
        due_at INTEGER,
        due_text TEXT NOT NULL DEFAULT '',
        fingerprint TEXT NOT NULL DEFAULT '',
        scored_at INTEGER NOT NULL,
        sent_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        model_json TEXT NOT NULL DEFAULT '',
        decided_at INTEGER,
        todo_id INTEGER REFERENCES todos(id)
      );
      CREATE INDEX candidate_log_waiting ON candidate_log (tier, sent_at, message_id);
      CREATE TABLE rules (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('time', 'action', 'negation', 'ack')),
        pattern TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
        hits INTEGER NOT NULL DEFAULT 0,
        confirmed INTEGER NOT NULL DEFAULT 0,
        false_alarms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX rules_by_word ON rules (kind, pattern);
      CREATE TABLE senders_stats (
        sender_id INTEGER PRIMARY KEY REFERENCES people(id),
        confirmed INTEGER NOT NULL DEFAULT 0,
        false_alarms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE ai_jobs (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'invalid')),
        model TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        items INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        took_ms INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL
      );
      CREATE INDEX ai_jobs_by_time ON ai_jobs (at);
      CREATE TABLE reminders (
        id INTEGER PRIMARY KEY,
        todo_id INTEGER REFERENCES todos(id),
        kind TEXT NOT NULL CHECK (kind IN ('pending', 'due_day', 'before_due', 'overdue', 'no_due', 'digest')),
        -- What is said: the morning report's sentence, or nothing of a single to-do.
        text TEXT NOT NULL DEFAULT '',
        notify_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent')),
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );
      CREATE INDEX reminders_waiting ON reminders (status, notify_at);
      CREATE TABLE todo_state (
        channel TEXT PRIMARY KEY,
        scored_to INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE todo_blacklist (
        fingerprint TEXT PRIMARY KEY,
        at INTEGER NOT NULL
      );
      ${TODO_RULE_SEED_SQL}
    `,
  },
  {
    id: '008_mail',
    sql: `
      -- One logical message is in messages; each folder copy has its own row here. The source key never names
      -- a person or a subject in a file path, and UIDVALIDITY stays text because the server may exceed 53 bits.
      CREATE TABLE mail_meta (
        id INTEGER PRIMARY KEY,
        message_id INTEGER NOT NULL REFERENCES messages(id),
        message_key TEXT NOT NULL,
        folder TEXT NOT NULL,
        uidvalidity TEXT NOT NULL,
        uid INTEGER NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        from_json TEXT NOT NULL DEFAULT '[]',
        to_json TEXT NOT NULL DEFAULT '[]',
        cc_json TEXT NOT NULL DEFAULT '[]',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_json TEXT NOT NULL DEFAULT '[]',
        to_type TEXT NOT NULL DEFAULT 'other',
        seen INTEGER NOT NULL DEFAULT 0 CHECK (seen IN (0, 1)),
        eml_path TEXT NOT NULL DEFAULT '',
        fetch_state TEXT NOT NULL DEFAULT 'headers' CHECK (fetch_state IN ('headers', 'stored', 'failed')),
        vanished_at INTEGER,
        size INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        UNIQUE (folder, uidvalidity, uid)
      );
      CREATE INDEX mail_meta_by_message ON mail_meta (message_id);
      CREATE INDEX mail_meta_by_key ON mail_meta (message_key);
    `,
  },
  {
    id: '009_delegated',
    sql: `
      -- Work the owner gives to others (2026-12-19). A to-do may name whom it was given to: it is
      -- then the owner's to keep track of, not to do; evidence_at is when the other side last
      -- said it was done, which is a prompt to the owner and never a closing. A candidate keeps
      -- whom the model gave a task to where a to-do was made of it (work the owner gave out), and
      -- where none was made because the model read the task as somebody else's: that one is marked
      -- so, whether or not anybody was named. An event may point at the message that caused it: the
      -- other side's word that the work is done.
      ALTER TABLE todos ADD COLUMN assignee TEXT NOT NULL DEFAULT '';
      ALTER TABLE todos ADD COLUMN evidence_at INTEGER;
      ALTER TABLE candidate_log ADD COLUMN assignee TEXT NOT NULL DEFAULT '';
      ALTER TABLE candidate_log ADD COLUMN others INTEGER NOT NULL DEFAULT 0 CHECK (others IN (0, 1));
      -- The record of tasks set aside is read on every load of the system page, newest first: through this, not by walking the candidates.
      CREATE INDEX candidate_log_others ON candidate_log (others, decided_at);
      ALTER TABLE todo_events ADD COLUMN message_id INTEGER REFERENCES messages(id);
    `,
  },
  {
    id: '010_ai_passes',
    sql: `
      -- A try of a model that was not used (2026-12-21): it is no call of the day and spends nothing, and it is what
      -- the page shows of a model that was passed over. The rows of a day are asked for: they are found by their time.
      CREATE TABLE ai_passes (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        purpose TEXT NOT NULL,
        model_id TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        kind TEXT NOT NULL,
        status INTEGER NOT NULL DEFAULT 0,
        took_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX ai_passes_by_time ON ai_passes (at);
      -- A call says too which model of the list was asked: the model the provider names in its answer is not always
      -- the one the list has. A call from before this migration names none, and is read by its model's name.
      ALTER TABLE ai_jobs ADD COLUMN model_id TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    id: '011_ask',
    sql: `
      -- What was asked of the asking page (2026-12-22): a question (a lookup, or a summary) and its turns. A turn keeps
      -- the sources it cites as numbers alone: what a message said is never copied into it, for the messages are read
      -- again before they are sent anywhere. The page asks for the newest questions, the turns of one question and the
      -- turns of a day: each is found through an index of its own. A turn goes when its question goes.
      CREATE TABLE ask_threads (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('lookup', 'summary')),
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX ask_threads_by_time ON ask_threads (updated_at);
      CREATE TABLE ask_turns (
        id INTEGER PRIMARY KEY,
        thread_id INTEGER NOT NULL REFERENCES ask_threads(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        question TEXT NOT NULL,
        request TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'working', 'done', 'failed')),
        answer TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        sources TEXT NOT NULL DEFAULT '',
        searched INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        took_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX ask_turns_by_thread ON ask_turns (thread_id, id);
      CREATE INDEX ask_turns_by_time ON ask_turns (at);
    `,
  },
];

