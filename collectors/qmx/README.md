# 量子密信只读采集器（QMX）

这个目录里是一个采集器和一组归档脚本。采集器把量子密信（QMX）桌面客户端的消息写到本地文件，归档脚本把这些文件汇成一个 SQLite 归档库，工作台读的是这个库。

**2026-12-25 在真实的量子密信 3.17.2.1 上跑通了。** 采集器认出了账号，采到了消息，归档库的完整性检查通过。在那以前这份代码只在测试的替身上跑过。工作台的安装脚本用 `-Step qmx` 接这一路，做法见仓库的 `installer\README.md`；要自己动手，先读完这一页。客户端升到别的版本以后行不行，要重新试。

它只能在 Windows 上运行。采集器用 Node 22，只用内置模块，和仓库里其余代码一样写成 ES 模块，所以自己不带 package 文件，也没有东西要安装；归档脚本用 Python 3.12，只用标准库。

## 它做什么，不能做什么

采集器接收两类消息并写下来：

- 用户收到的消息，所有会话都收；
- 用户在这台电脑上发出的消息。

别人分享的在线文档只记一张卡片，卡片上是文档名。

除此之外它什么都做不了。里面没有能发消息、打开或修改在线文档、调用 AI 模型、记录已读回执、显示控制页面或查找联系人详细资料的代码。`test/forbidden.test.js` 在四个采集器源码文件里出现上述任何一项的名字时失败，在它们加载清单以外的模块时也失败。

## 客户端怎样被启动

客户端由采集器启动，不由它自己的快捷方式启动。采集器带着一条调试管道启动客户端，自己握着管道的另一端，找到主窗口，往页面里放进一小段脚本。这段脚本把页面收到的东西报给采集器进程里的一个本地服务，地址是 `127.0.0.1:<port>`。

这意味着：

- 采集器进程结束时，客户端自己关闭。登录态还在，再次启动不用重新扫码。
- 强行结束客户端（不是采集器）会丢登录态。要关客户端，用下面说的暂停。
- 客户端只有两种启动方式：经采集器，或者自己启动。自己启动时不采集：看护任务看到客户端在自己的运行，就不启动采集器，状态文件里写 `not_managed`。要回到采集，退出客户端，下一次看护（间隔 5 分钟）会经采集器把它重新打开。
- 客户端退出后，它启动的辅助进程有时不跟着退出。在一台电脑上找到过三个旧实例留下的崩溃处理进程和渲染进程，放了几天。所以客户端一退出，采集器就运行 `leftovers.ps1`，结束那一个实例名下、程序文件相同的辅助进程。它只按进程号结束，每个进程结束前再问一遍进程表；主进程还在时什么都不动。

## 文件

```
collector/sidecar.js     入口：启动本地服务和客户端，与页面通话
collector/server.js      本地服务：页面的连接、三个只读查询、状态文件
collector/agent.js       放进客户端页面的那段脚本
collector/tap.js         把每条记录写进转交目录
collector/status.js      写 collector-status.json
collector/provision.js   生成或补全 config.json 和本机凭据
archiver/sync.py         每分钟一次：把转交目录写进归档库
archiver/archive_db.py   归档库：表、搜索索引、写入、单实例锁、目录权限
archiver/backfill.py     历史回填（默认关闭）和对本地服务的调用
launcher.ps1             客户端的启动方式；另有暂停、恢复、查看状态
leftovers.ps1            客户端退出后，结束那个实例留下的辅助进程
start-hidden.vbs         不开窗口地运行启动器（看护任务用）
register-task.ps1        登记、撤销或查看两个计划任务
supported-clients.json   允许采集的客户端版本
status-reasons.json      状态文件里给用户看的句子
config.example.json      config.json 的样子
```

`archive/` 和 `tap/` 由脚本在运行时写入，里面不放代码。

`config.json` 不随仓库分发，由 `provision.js` 生成：

```
runtime\node\node.exe collectors\qmx\collector\provision.js --config collectors\qmx\config.json [--client-exe <path>] [--port <number>]
```

它打印 `provisioned` 或 `kept`。缺什么补什么：转交目录、归档目录、端口（17931）、客户端的路径（给了参数才填），以及一个本机凭据，即一个 43 个字符的随机值，每次调用本地服务都必须带上。带了 `--port` 就把给的端口写进去，顶掉原来的：默认端口被别的程序占着时用它。配置里写相对路径时，相对的是本目录。文件按不带 BOM 的 UTF-8 写入，权限收紧到当前用户。

## 什么写到哪里

| 目录 | 内容 |
|---|---|
| `tap` | 每天一个明文文件，装采到的记录；另有 `seq.json`、`me.json`、`health.json` |
| `archive` | 归档库 `zdxlz_chat_archive.db` 及其索引、`sync.lock`、`logs\sync.log`、`collector.log`、`collector-status.json`、暂停记号 |
| `config.json` | 本机凭据和路径 |

`tap` 里的记录有消息正文和人名，是明文；归档库里也有。这两个目录都收紧到当前用户：采集器启动时收紧自己的目录，`sync.py` 每次运行都收紧归档目录。日志里没有这些内容：没有消息正文、人名、页面标题和凭据。

## 状态文件

`archive\collector-status.json` 告诉工作台采集是否正常，不正常时原因是什么：

```json
{ "schema": 1, "channel": "qmx", "state": "ok", "reason": "", "clientVersion": "3.17.2.1", "at": "2026-12-24T15:04:05+08:00" }
```

| `state` | 含义 |
|---|---|
| `ok` | 页面已连接，用户已认出 |
| `degraded` | 消息收得到，但加密会话没有正文（客户端内部结构与支持的那一版不同） |
| `waiting_login` | 还没认出用户，登录后开始采集 |
| `not_managed` | 客户端是自己启动的；退出客户端，下一次看护时恢复采集 |
| `unsupported_version` | 客户端版本不在名单里，客户端照常启动了，但不采集 |
| `paused` | 用户暂停了采集 |
| `error` | 采集器没能启动，或者连不上客户端、连不上客户端页面 |

采集器运行期间每 30 秒重写一次这个文件；启动器决定不启动采集器时，由启动器写。`reason` 是给用户看的一句话。

认出用户之前不采集。采集器只从两处读用户是谁：客户端主进程的登录配置，和页面的账号仓库。两处都答不上来，状态就是 `waiting_login`。

## 客户端版本

采集器绑在客户端的一个构建上：它用的是客户端内部的名字和一个模块号。`supported-clients.json` 列出这一份代码照着写的客户端版本：

```json
{ "clients": [{ "fileVersionPrefix": "3.17.2" }] }
```

启动器每次启动都读客户端的文件版本，按前缀比较：`3.17.2.1` 对 `3.17.2` 算通过，`3.17.20.0` 不算。不在名单里的版本照常启动、不采集，状态文件里写明。客户端升级后，先等新版本在某台电脑上试过，再把它加进名单。

## 暂停与恢复

看护任务每隔 5 分钟把采集器重新拉起来，不暂停的话客户端关不掉：在量子密信里点了退出，客户端关掉，采集器跟着结束，下一次看护又把两者拉起来。要让量子密信一直关着，先暂停。

```
powershell -NoProfile -ExecutionPolicy Bypass -File collectors\qmx\launcher.ps1 -Pause
```

这条命令留下一个记号文件 `archive\collector-state.paused`，采集器每秒看一眼有没有它；启动时记号已经在，它什么都不启动就退出。看到了，采集器只请一次，请客户端按它自己菜单里的方式关闭；客户端不答应，就关掉调试管道，客户端随后自己退出。登录态还在。然后采集器收拾客户端留下的辅助进程，结束自己。启动器最多等 40 秒：采集器到时还没结束，就结束采集器进程，等客户端自己退出，再代它收拾辅助进程。记号存在期间看护任务不碰客户端；这时手动运行启动器，客户端不经采集器启动。

启动器的退出码说明暂停的结果。`0`：采集暂停了，采集器启动的客户端已经关掉；本来就没有采集器在运行时，客户端没有动。`3`：采集暂停了，但客户端没有自己关掉，窗口还开着，可以直接关掉它，登录状态还在。`2`：采集器停不下来，采集没有暂停；记号已经在了，采集器自己结束以后看护任务不会再拉起它。

```
powershell -NoProfile -ExecutionPolicy Bypass -File collectors\qmx\launcher.ps1 -Resume
```

这条命令把记号改名为 `collector-state.resumed`，然后按普通启动处理。过程中不删除任何东西。记号一直留到调用恢复为止，重新登录不会清掉它。

`launcher.ps1 -Status` 打印状态文件的内容，没有文件时打印 `none`。

## 计划任务

```
powershell -NoProfile -ExecutionPolicy Bypass -File collectors\qmx\register-task.ps1 -Action install -PythonW <pythonw.exe> -Node <node.exe> -Root <install root> [-TaskSuffix <suffix>]
```

| 任务 | 间隔 | 运行 |
|---|---|---|
| `GztQmxArchive` | 每分钟 | `pythonw.exe -X utf8 archiver\sync.py --config config.json` |
| `GztQmxWatchdog` | 每 5 分钟 | `start-hidden.vbs`，它以看护身份运行启动器 |

两个任务都在当前用户的交互会话里运行，权限受限，不受电池限制，同一任务不会同时跑两份。`-Action status` 和 `-Action uninstall` 按名字做事。

`-TaskSuffix` 给两个任务名加后缀（字母、数字、下划线、点和横线，最长 64 个字符），用在旁边试装的另一份上，两份各管各的任务。安装脚本会把它收到的 `-TaskSuffix` 原样传过来。

## 历史回填：默认关闭

默认只采新消息，不取更早的。采集器第一次启动之前收到的消息不在归档库里。

`backfill.py` 可以通过一个只读查询，一页一页往前翻每个会话的历史。打开它意味着：**用用户自己的账号，按限定的节奏，向客户端的服务器索取更早的消息。** 打开之前把这句话再读一遍。要打开，把 `config.json` 里的 `backfill.enabled` 设为 `true`：

```json
"backfill": { "enabled": true, "maxPagesPerDay": 200, "cooldownSec": 900, "maxPagesPerRun": 10, "pageDelaySec": 2.0 }
```

节奏就是默认值：每天最多 200 页，每 15 分钟最多一轮，每轮换着会话来，所有会话都会轮到。没有排除的会话都会翻。

这一版去掉了在客户端模块里搜索的那一段，翻历史的第一条路也一起去掉了；查询只走引擎桥。在客户端里翻历史的那个模块认出来、试过之前，回填可能什么都取不到。

## 运行脚本

```
node collectors\qmx\collector\sidecar.js --config collectors\qmx\config.json
runtime\python\python.exe -X utf8 collectors\qmx\archiver\sync.py --config collectors\qmx\config.json
runtime\python\python.exe -X utf8 collectors\qmx\archiver\backfill.py --config collectors\qmx\config.json --status
```

`sidecar.js` 平时由启动器启动，不用手动运行。

## 测试

```
node --test collectors\qmx\test
python -X utf8 -m unittest discover -s collectors\qmx\test -v
```

没有测试会启动客户端、采集器或计划任务：客户端页面、调试管道、进程表和任务计划程序都换成了替身，本地服务监听一个空闲端口。测试把临时文件写在仓库的 `data\tmp\test\qmx\` 下，每个测试文件一个文件夹，下次运行时覆盖上一次的；环境变量 `GZT_QMX_TEST_TMP` 可以把它指到别处。

第一条命令大约要一分半钟，每个测试文件在各自的进程里依次运行。
