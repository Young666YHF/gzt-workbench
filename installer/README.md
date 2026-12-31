# 安装脚本

`installer\setup.ps1` 在用户自己的 Windows 电脑上安装、更新、体检、停止和卸载个人工作台。TeleAgent 技能只调这一个程序，每一步调一次；文件名、路径和提示语都由脚本自己打印。

## 运行

```
powershell -NoProfile -ExecutionPolicy Bypass -File <安装根>\installer\setup.ps1 -Step <名字> [-参数]
```

- 安装根是解开的仓库，也就是 `installer\` 的上一级目录。脚本从自己所在的位置推算安装根，不依赖当前目录，路径里有空格或中文也能用。
- 用系统自带的 Windows PowerShell 5.1，不需要 PowerShell 7，不需要管理员权限。
- 每一步都可以重跑。进度记在 `<安装根>\.gzt-setup\state.json`，这个文件缺失或损坏时按空的算。

| 参数 | 给哪一步 | 作用 |
|---|---|---|
| `-Step <名字>` | 全部 | 要跑的那一步，见下表 |
| `-Done` | `signin`、`mail`、`wecom`、`qmx` | 人做完事以后再跑一次 |
| `-Server <地址>` | `mail` | 邮箱的 IMAP 服务器；不带 `-Done` 时必须给 |
| `-Port <端口>` | `configure` | 把工作台换到另一个端口，1 到 65535 |
| `-TaskSuffix <后缀>` | 全部 | 加在计划任务名后面，默认不加，见「计划任务」 |
| `-ClientExe <路径>` | `qmx` | 可选，量子密信的程序文件（`量子密信.exe`）、所在文件夹或快捷方式，只用于读取版本号，不启动客户端 |
| `-WithQmx` | `stop`、`start` | 连量子密信的归档任务一起停，或者一起重新启用并校验；这一路登记过计划任务或采集器在运行时可用 |

## 步骤

| 名字 | 做什么 | 做完以后的 `next` |
|---|---|---|
| `check` | 预检。只读：压缩包解压得全不全、清单读不读得出来、系统版本、空闲内存和磁盘、工作台的端口有没有被别的程序占着 | `runtime` |
| `runtime` | 按清单下载 Node、嵌入版 Python 和 pycryptodome 到 `runtime\`，核对 SHA-256 以后才解开，再检查能不能运行 | `deps` |
| `deps` | 把 `runtime\node` 放到本进程 PATH 的最前面，跑 `npm install`，再跑 `scripts\check-native.js`。空闲内存不到 1 GB 时答 `needs_user` | `build` |
| `build` | `scripts\build.ps1`。空闲内存不到 1 GB 时答 `needs_user` | `acl` |
| `acl` | `scripts\lock-acl.ps1`，整棵安装目录只留本人、SYSTEM 和 Administrators | `configure` |
| `configure` | 没有 `config\app.json` 时由示例生成一份；已有的不动，只按 `-Port` 改端口和 `publicUrl`（跟着改成 `http://127.0.0.1:<端口>`） | `signin` |
| `signin` | 打开一个窗口跑 `scripts\reset-password.cmd`，人在里面把口令输两遍 | `start` |
| `start` | `scripts\ensure.ps1`，看 `/api/health`，在浏览器里打开工作台。带 `-WithQmx` 时接着启用量子密信归档任务并跑一次校验 | `mail` |
| `mail` | 把服务器写进 `mail.host`，打开一个窗口跑 `scripts\set-mail.cmd`；`-Done` 时工作台在运行就重启一次 | `wecom` |
| `wecom` | 登记采集器的计划任务，跑一次采集器，按它写出的结果决定打不打开这一路 | `autostart` |
| `qmx` | 接量子密信（可选）。登记 `GztQmxArchive` 计划任务（如有旧版 `GztQmxWatchdog` 一并撤掉），只读跑一次本地库归档，按状态文件决定打不打开这一路；不启动、不关闭也不改动量子密信客户端 | `autostart` |
| `autostart` | `scripts\register-tasks.ps1 -Action install` | `doctor` |
| `doctor` | 体检。只读，不联网 | 空 |
| `stop` | 停用工作台和企业微信采集器的计划任务，结束这个安装根自己的工作台和企业微信采集器进程。带 `-WithQmx` 时一并停用量子密信归档任务并结束正在跑的归档脚本，不影响量子密信客户端本身 | 空 |
| `update` | 读 GitHub 上的清单、比版本、下载核对、停任务和自身进程、换代码、重装依赖、构建、恢复任务和工作台；不碰量子密信客户端 | `doctor` |
| `uninstall` | 撤掉所有计划任务（含量子密信归档任务及旧版看护任务），停掉工作台和采集器。程序和数据都不动，也不碰量子密信客户端 | 空 |

## 输出

给人看的行以 `[gzt] ` 开头，是中文，句子都在 `installer\lib\messages.json` 里。一次运行的最后一行给智能体读：

```
gzt-result: {"step":"check","status":"ok","message":"…","next":"runtime"}
```

`status` 有三种：`ok`、`fail`、`needs_user`。`needs_user` 是要人在本机做一件事：`signin`、`mail`、`wecom`、`qmx` 是在弹出的窗口里输入，或打开并登录企业微信、量子密信，做完再跑这一步的 `-Done`（`start` 不用 `-Done`，照原样再跑一次）；`deps`、`build` 是空闲内存不到 1 GB，关掉一些程序再跑这一步。`next` 是 `ok` 以后该跑的下一步，没有就是空串。退出码相应是 0、1、2。

输出被重定向时（智能体把它当子进程跑，通常是这样），脚本自己往标准输出写 UTF-8 字节，不看控制台的代码页；在真实的控制台里照常打印。脚本自己出了错，也以同一格式的 `gzt-result:` 行结束，原因写在 `message` 里，标准错误流里不放解释。

输出里不出现个人的东西：

- `secrets\secrets.json` 不读。`config\app.json` 只读端口、各路的开关、归档库的路径，以及邮箱账号填了没有（只判断是不是空的）；邮箱账号和模型设置不打印。
- 企业微信与量子密信两个采集器的标准输出都不打印，只写进 `.gzt-setup\wecom-run.log` 和 `.gzt-setup\qmx-run.log`；结果取自各归档目录里的 `collector-status.json`。
- 用户目录下的路径写成 `%USERPROFILE%`，不出现 Windows 账号名。

## 脚本不做的事

- 不删文件。旧文件挪到旁边：换运行时的旧份在 `.gzt-setup\left-<时间>\`，更新时换下来的在 `.gzt-setup\update-<时间>\old\`。
- 不改系统的 PATH，不装任何东西到安装根以外。
- 只结束这个安装根自己的工作台进程和采集器 Python 进程（`wxwork_archive_sync.py`、`archiver\sync.py`）。结束前按进程名和命令行再核对一遍；别的安装根和客户端本身（`WXWork.exe`、`量子密信.exe`）一概不碰。
- 装依赖只用 `npm install`，不用会先删掉 `node_modules` 的 `npm ci`。
- 空闲内存不到 1 GB 时不开始 `npm install`，答 `needs_user`，请人先关掉一些程序。
- 清单只从 GitHub 自己的两个地址读：`raw.githubusercontent.com`，不通再试 `api.github.com`。镜像站只用来下载大文件，下载来的文件认的是清单里的哈希。

## 计划任务

三个任务：`GztWorkbench`（登录 30 秒后启动，之后每 5 分钟看护一次）、`GztWecomArchive`（每 15 分钟采一次），接了量子密信的话还有 `GztQmxArchive`（每分钟一次）。如果机器上留有旧版 `GztQmxWatchdog`，登记或卸载量子密信任务时会一并撤掉。

`-TaskSuffix` 用来在一台已经装着工作台的电脑上试装另一份：后缀加在这些任务名后面，登记、停用、启用、撤销、查询都带着它。一个安装根从做完第一步起只认一个后缀，以后换一个后缀来会被拒绝，免得动到另一套安装的任务。进度文件里记着这个后缀。

## 更新

1. 从本地清单里工作台的地址认出仓库。
2. 读 GitHub 上的新清单，比较版本。一样或更低就答「已经是最新版本」。
3. 下载新版压缩包，核对哈希，解开到 `.gzt-setup\update-<时间>\new\`，看版本号对不对、有没有 `installer\setup.ps1`。
4. 记下各个任务原来是不是启用着，停用它们，停掉工作台和正在运行的采集器进程。
5. 换代码。根目录下 `config`、`data`、`logs`、`runtime`、`secrets`、`node_modules`、`collectors` 和 `.gzt-setup` 不动，其余同名的新旧对换，新版本没有的旧文件也挪进 `old\`。`collectors` 往下一层照样处理，只保留 `wecom\archive`、`wecom\logs`、`qmx\archive`、`qmx\config.json`、`qmx\tap`、`qmx\logs`。
6. 新清单盖掉本地的，然后依次跑运行时、依赖、构建。
7. 把原来启用着的任务启用回来；工作台原来在运行就重新启动，看健康检查。

每一次挪动都先写进 `.gzt-setup\update-<时间>\moved.txt` 再动手。从第 4 步起任何一处失败，都按 `moved.txt` 倒序挪回去，依赖和运行时恢复成原来版本清单上的样子，任务和工作台也恢复，然后答 `fail`，说明旧版本已经放回去了。运行中途被掐断的更新，下一次 `update` 先把它退回去再做别的；`check` 和 `doctor` 会指出有这样一次没做完的更新。

## 文件

```
installer\setup.ps1          入口：参数、分发、最后一行
installer\lib\common.ps1     安装根、输出、进度文件、运行子进程、找自己的进程、任务、向系统和网络提的问题
installer\lib\manifest.ps1   Read-Manifest：读 RELEASES.md
installer\lib\download.ps1   下载、核对哈希、解开
installer\lib\runtime.ps1    运行时的三样
installer\lib\install.ps1    分发，以及 check、deps、build、acl、configure、autostart
installer\lib\windows.ps1    signin、mail：弹窗口的两步
installer\lib\running.ps1    start、stop、uninstall
installer\lib\wecom.ps1      wecom
installer\lib\qmx.ps1        qmx，以及 stop、start 里和量子密信归档任务有关的部分
installer\lib\doctor.ps1     doctor
installer\lib\update.ps1     update
installer\lib\messages.json  给人看的每一句话
installer\lib\clients.json   各路客户端的程序文件名（不是 ASCII，所以不写在脚本里）
installer\lib\config.mjs     改 JSON 设置：get 和 set，合并写回，UTF-8 不带 BOM
installer\lib\has-passphrase.mjs  只读地问数据库：口令设了没有
installer\test\              测试
```

`.ps1` 文件是纯 ASCII、CRLF 换行，因为 Windows PowerShell 5.1 会读错不带 BOM 的非 ASCII 文本。

`.gzt-setup\` 里除了进度文件，还有 `installed.json`（三样运行时装好并检查过以后的哈希）、`downloads\`（下载来的文件）、`deps.log`、`wecom-run.log`、`qmx-run.log`。

## 测试

在仓库根目录运行：

```
node --test "installer/test/*.test.js"
```

内存紧的电脑上一次跑一个文件：`node --test --test-concurrency=1 "installer/test/*.test.js"`。

测试一律带 `-TaskSuffix _installer-test`，使用替身脚本和 `rehearsal.json` 回答系统查询，不碰真实的客户端和计划任务；夹具放在 `data\tmp\test\installer\` 下，不删除。可选环境变量 `GZT_INSTALLER_RUNTIME_DIR`、`GZT_INSTALLER_REAL_BUILD`、`GZT_INSTALLER_REAL_WATCHDOG`、`GZT_INSTALLER_REAL_TASKS` 用于对着真实脚本演练。
