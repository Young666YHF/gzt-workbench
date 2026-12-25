# 企业微信采集器

把这台电脑上企业微信 PC 客户端的聊天记录，只读地抄进一个本地 SQLite 归档库，工作台从归档库读。

读完这一页你就知道它会碰什么、往哪里写、出了问题去哪看。不想让它读企业微信进程的内存，就不要装它。

## 它做什么

每 15 分钟跑一次，每次做这几件事：

1. 找企业微信的数据目录。先读注册表 `HKCU\Software\Tencent\WXWork\DataLocationPath`，读不到就用「文档\WXWork」，再列出里面的账号目录。
2. 从运行中的 `WXWork.exe` 进程的内存里，只读地找出数据库密钥（16 字节）。先按已知版本的对象结构找，找不到再按通用结构找一遍。
3. 把 `message.db`、`session.db`、`user.db`、`file.db` 四个库复制一份，离线解密。
4. 把消息、联系人、会话、群成员写进归档库。第一次是全量，以后只补新的。
5. 写一份 `collector-status.json`，说明这一次的结果。

它不做的事：不发消息，不改企业微信数据目录里的任何文件，不联网，不要管理员权限。

## 两件要先知道的事

**它读企业微信进程的内存。** 权限只有查询信息和读内存两种，不写入、不注入、不暂停对方线程。只有企业微信在当前这个登录会话里运行并且已经登录时才读得到。找到的每个密钥都要用数据库文件第 1 页的指纹和文件头核对一遍，对不上就不用，所以不会认错密钥。

**它在归档目录里留了一份解密后的明文。** 消息正文、联系人、会话都在里面，没有再加密。密钥本身也存在同一个目录下。整个归档目录（包括密钥目录、快照目录和密钥文件）会收紧到只有当前用户能读，按用户的安全标识符设置。本机的其它账户读不到；管理员可以夺取所有权，这一层挡不住管理员。

## 写到哪里

默认都在 `collectors/wecom/archive/` 下面，可以用 `--archive-dir` 改：

| 路径 | 内容 |
|---|---|
| `wxwork_chat_archive.db` | 归档库，工作台读的就是它 |
| `keys/<账号>.rawkey` | 每个账号的数据库密钥，十六进制一行 |
| `snapshots/<账号>/raw/` | 四个库的加密副本 |
| `snapshots/<账号>/base/`、`snapshots/<账号>/dec/` | 解密后的明文 |
| `state.json` | 增量进度和缓存 |
| `sync.log` | 运行日志 |
| `sync.lock` | 防止两次运行重叠 |
| `collector-status.json` | 最近一次运行的结果 |

快照目录默认在归档目录里面（`--snapshot-dir` 可以改），这样明文始终留在受限的目录下。

想彻底清掉，停掉任务以后把 `archive` 目录移进回收站即可，别处没有副本。

## 怎么跑一次

在安装根目录下：

```
runtime\python\python.exe -X utf8 collectors\wecom\wxwork_archive_sync.py --verbose
```

企业微信要先开着并已登录。跑完看 `collectors\wecom\archive\collector-status.json`。

| 参数 | 作用 |
|---|---|
| `--verbose` | 把日志同时打到屏幕上 |
| `--archive-dir <目录>` | 归档目录 |
| `--snapshot-dir <目录>` | 快照目录，默认在归档目录下 |
| `--data-root <目录>` | 企业微信数据目录，默认自己找 |
| `--rescan-keys` | 强制重新读一次进程内存找密钥 |
| `--force` | 源库没变也跑一遍增量 |

## 登记计划任务

在安装根目录下，用当前用户身份（不要用管理员）：

```
powershell -NoProfile -ExecutionPolicy Bypass -File collectors\wecom\register-task.ps1 -Action install
```

登记的任务名是 `GztWecomArchive`：登录时启动一次，之后每 15 分钟一次，没有窗口，不用管理员权限，用电池也照常跑，两次运行不重叠，单次最多 10 分钟。解释器默认用 `runtime\python\pythonw.exe`，也可以用 `-PythonW` 指定。解释器或同步脚本不在，它会拒绝登记。

| `-Action` | 做什么 |
|---|---|
| `status` | 看任务的状态（默认） |
| `install` | 登记 |
| `run-now` | 立即跑一次 |
| `uninstall` | 撤掉任务，数据不删 |

还有 `-TaskName` 和 `-IntervalMinutes` 两个参数。

## 状态文件

`collector-status.json` 是一行 JSON：

```
{"schema": 1, "channel": "wecom", "state": "ok", "reason": "", "clientVersion": "5.0.16.6016", "at": "2026-12-24T15:04:05+08:00"}
```

| `state` | 意思 | 怎么办 |
|---|---|---|
| `ok` | 采到了 | 不用管 |
| `waiting_client` | 企业微信没有运行 | 打开并登录，15 分钟内自动接上 |
| `no_account` | 找不到账号数据 | 在企业微信里登录一次 |
| `key_not_found` | 企业微信在运行，但没找到密钥 | 多半是客户端版本变了，`reason` 里写着版本号，`clientVersion` 也是 |
| `error` | 出错了 | 看 `sync.log` 里的 `SYNC FAILED` |

`reason` 是给用户看的一句话，里面没有消息正文、人名或账号。`at` 是带时区的本地时间。

客户端升级后如果变成 `key_not_found`，采集不会出错也不会采错，只是停下来等这一版被支持。

## 日志

`sync.log` 里没有密钥明文、消息正文、联系人和群名。每次成功会记账号号和密钥哈希的前 8 位。出错时记异常原文，里面可能带本机路径。

## 环境和依赖

- Windows，Python 3.12，第三方库只有 `pycryptodome`。
- 按企业微信 PC 版 5.x 的库格式解密，客户端是 32 位进程。
- 在企业微信所在的同一个登录会话里运行；别的会话里读不到它的内存。

## 测试

```
python -X utf8 -m unittest discover -s collectors/wecom/test -v
```

测试不碰真实的企业微信：同步测试里的进程列表、密钥查找和版本读取都是替身，数据目录是现造的。有三处真实调用：读系统自带的一个程序的文件版本；对自己新建的目录和文件收紧权限；跑一次 `register-task.ps1` 的 `status` 和两种拒绝登记的情形，不会登记任何任务。

测试新建的目录不会自动删除，默认在系统临时目录下；设置环境变量 `GZT_WECOM_TEST_TMP` 可以换地方。
