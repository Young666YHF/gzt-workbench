# 量子密信只读采集器（QMX）

把这台电脑上量子密信（QMX）PC 客户端本地数据库里的聊天记录、联系人和群名，只读地增量抄进一个本地 SQLite 归档库，工作台从归档库读。

**2026-12-31 在量子密信 3.18.1.1（及 3.17.2.x 格式）上实测通过。** 整个过程不启动、关闭或改动客户端，不挂调试管道，不注入脚本，不读进程内存，不联网，也不要管理员权限。量子密信平时怎么开、怎么用，照旧即可。

## 它做什么，不做什么

每分钟跑一次，每次做这几件事：

1. 只读查看 `%APPDATA%\zdxlz-app` 下的 `config.json` 与 `RongCloud\<appkey>\<userId>\storage.db`（含 `-wal`）、`im\<userId>\im_v2.db`（或旧版 `im.db`），找出当前账号的本地库。
2. 比对源库和 WAL 的大小与修改时间；都没变化时直接刷新状态文件和心跳后退出，不重复解密。
3. 有变化时把源库和 WAL 只读复制到本目录 `archive\snapshots\current\`（先将目录权限收紧为当前用户独占），离线解密副本：
   - 消息库 `storage.db`（及已提交的 WAL 帧）：按 `appkey` 与 `userId` 派生的 32 字节页级 XOR 解密；
   - 通讯录与群名库 `im_v2.db`：按标准 SQLCipher 4 参数离线解密并逐页校验 HMAC，校验不过即拒绝。
4. 只读提取联系人（仅姓名、部门、岗位，不读手机号）、群名，以及新增或被原地撤回的消息，幂等写入 `archive\zdxlz_chat_archive.db`。
5. 原子写出 `archive\collector-status.json`，供工作台系统页和诊断脚本读取。

它不做的事：不发消息，不打开或修改在线文档，不改客户端安装目录或 `%APPDATA%\zdxlz-app` 里的任何文件，不启动或结束 `量子密信.exe`，不读凭据保险库（`vault.json`），不读进程内存，不联网。`test/test_forbidden.py` 对源码和导入模块清单做自动核查，命中任何越界调用即失败。

## 一件要先知道的事

**它在归档目录里留了一份解密后的明文。** 消息正文、联系人、群名都在 `archive\zdxlz_chat_archive.db` 和 `archive\snapshots\current\` 的临时解密副本里，没有再加密。每次运行前，`sync.py` 会把归档目录与快照目录按当前用户的安全标识符收紧为本人独占；收紧失败时直接中止，不在宽权限下写副本。本机其他普通账户读不到，但管理员可以夺取所有权，这一层挡不住管理员。

想彻底清掉，停掉任务后把 `collectors\qmx\archive` 移进回收站即可，别处没有副本。

## 文件

```
archiver/sync.py              入口：单实例锁、权限收紧、变更检测、增量归档、写状态文件
archiver/qmx_decrypt.py       本地库发现、只读快照、storage.db/im_v2.db 离线解密与消息映射
archiver/archive_db.py        归档库结构、FTS5 中文全文检索、幂等合并、单实例锁与目录权限
archiver/collector_status.py  collector-status.json 原子读写
register-task.ps1             登记、撤销、立即运行或查看计划任务 GztQmxArchive
launcher.ps1                  0.1.x 升级兼容垫片（支持 -Status/-Pause/-Resume，不碰客户端进程）
status-reasons.json           状态文件里给用户看的一句话
```

`archive\` 由脚本在运行时写入，里面不放代码：

| 路径 | 内容 |
|---|---|
| `archive\zdxlz_chat_archive.db` | 归档库，工作台读的就是它 |
| `archive\snapshots\current\` | 源库加密副本及离线解密副本 |
| `archive\sync.log` | 运行日志（轮转 5 MB × 3） |
| `archive\sync.lock` | 防止两次运行重叠 |
| `archive\collector-status.json` | 最近一次运行的结果 |

## 怎么跑一次

在安装根目录下：

```
runtime\python\python.exe -X utf8 collectors\qmx\archiver\sync.py --verbose
```

跑完看 `collectors\qmx\archive\collector-status.json`。常用参数：

| 参数 | 作用 |
|---|---|
| `--verbose` | 把本轮统计摘要（不含正文、人名或账号）打到屏幕上 |
| `--archive-dir <目录>` | 归档输出目录，默认 `collectors\qmx\archive` |
| `--data-root <目录>` | 量子密信数据根目录，默认 `%APPDATA%\zdxlz-app` |
| `--client-exe <路径>` | 可选，仅用于读取客户端文件版本号 |
| `--config <文件>` | 可选，兼容旧版配置里的 `archiveDir`、`dataRoot`、`clientExe` |
| `--force` | 源库修改时间没变也重新解密同步一遍 |

## 计划任务

在安装根目录下，用当前用户身份（不要用管理员）：

```
powershell -NoProfile -ExecutionPolicy Bypass -File collectors\qmx\register-task.ps1 -Action install
```

登记的任务名是 `GztQmxArchive`：每分钟以 `runtime\python\pythonw.exe -X utf8 collectors\qmx\archiver\sync.py` 静默运行一次，当前用户交互会话、权限受限、不限电池、两次运行不重叠、单次上限 10 分钟。若本机留有旧版 `GztQmxWatchdog` 任务，`install` 和 `uninstall` 会一并撤掉。

| `-Action` | 做什么 |
|---|---|
| `status` | 查看任务状态（默认） |
| `install` | 登记任务（并清理旧版 `GztQmxWatchdog`） |
| `run-now` | 立即跑一次 |
| `uninstall` | 撤掉任务，归档数据不动 |

还支持 `-PythonW`、`-Root`、`-IntervalMinutes` 和 `-TaskSuffix`（给旁边试装的另一份加后缀，最长 64 字符）。

## 状态文件

`archive\collector-status.json` 是一行 UTF-8 JSON：

```json
{"schema": 1, "channel": "qmx", "state": "ok", "reason": "", "clientVersion": "3.18.1.1", "at": "2026-12-31T12:00:00+08:00"}
```

| `state` | 含义 | 怎么办 |
|---|---|---|
| `ok` | 已同步 | 不用管 |
| `no_account` | 在本地数据目录找不到账号库 | 打开并登录一次量子密信 |
| `unsupported_version` | 源库文件头或校验与已知格式不符 | 多半是客户端升级改变了库格式，停下来等适配 |
| `error` | 运行出错 | 查看 `archive\sync.log` |

`reason` 不含消息正文、人名或账号。`sync.log` 同样不记消息正文、人名、账号和密钥。

## 环境和依赖

- Windows，Python 3.12，第三方库只有 `pycryptodome`（与企业微信采集器共用工作台自带的 `runtime\python`）。

## 测试

```
python -X utf8 -m unittest discover -s collectors\qmx\test -v
node --test collectors\qmx\test\scripts.test.js
```

测试不碰真实的量子密信数据、客户端或任务计划程序：消息库、SQLCipher 4 通讯录库、ACL 系统调用和任务计划程序都使用现造的测试替身。测试临时文件写在仓库 `data\tmp\test\qmx\` 下，可设 `GZT_QMX_TEST_TMP` 改路径。
