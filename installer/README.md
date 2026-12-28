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
| `-ClientExe <路径>` | `qmx` | 量子密信的程序文件（`量子密信.exe`）、它所在的文件夹，或者指向它的快捷方式；不带时在这一台电脑上找 |
| `-WithQmx` | `stop`、`start` | 连量子密信的采集一起停，或者一起再用；这一路登记过计划任务，或者采集器在运行 |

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
| `start` | `scripts\ensure.ps1`，看 `/api/health`，在浏览器里打开工作台。带 `-WithQmx` 时接着启用量子密信采集的两个任务，经采集器的启动器把采集恢复起来 | `mail` |
| `mail` | 把服务器写进 `mail.host`，打开一个窗口跑 `scripts\set-mail.cmd`；`-Done` 时工作台在运行就重启一次 | `wecom` |
| `wecom` | 登记采集器的计划任务，跑一次采集器，按它写出的结果决定打不打开这一路 | `autostart` |
| `qmx` | 接量子密信（可选）。找到量子密信的程序文件，生成采集器的配置，登记它的两个计划任务，经采集器的启动器启动采集（量子密信由采集器打开），按采集器写出的状态决定打不打开这一路 | `autostart` |
| `autostart` | `scripts\register-tasks.ps1 -Action install` | `doctor` |
| `doctor` | 体检。只读，不联网 | 空 |
| `stop` | 停用两个计划任务，结束这个安装根自己的工作台进程和采集器进程。带 `-WithQmx` 时先用采集器的启动器暂停量子密信的采集，再停用它的两个任务；量子密信的窗口跟着关上，登录状态还在，窗口没有自己关掉、或者本来就没有在采集时，答话里照实说。不带 `-WithQmx` 而这一路的采集器在运行，或者它的两个任务还在，答话里也会说。暂停没有成功时这一步失败，它的任务不动 | 空 |
| `update` | 读 GitHub 上的清单、比版本、下载核对、换代码、重装依赖、构建、启动；接了量子密信且采集在运行时，换代码前先暂停，最后再恢复 | `doctor` |
| `uninstall` | 撤掉计划任务，停掉工作台和采集器。程序和数据都不动。登记过量子密信的两个任务时，先暂停它的采集，再撤掉它们 | 空 |

## 输出

给人看的行以 `[gzt] ` 开头，是中文，句子都在 `installer\lib\messages.json` 里。一次运行的最后一行给智能体读：

```
gzt-result: {"step":"check","status":"ok","message":"…","next":"runtime"}
```

`status` 有三种：`ok`、`fail`、`needs_user`。`needs_user` 是要人在本机做一件事：`signin`、`mail`、`wecom`、`qmx` 是在弹出的窗口里输入，或打开企业微信，或在量子密信里登录、退出自己打开的量子密信，做完再跑这一步的 `-Done`（`start` 不用 `-Done`，照原样再跑一次）；`deps`、`build` 是空闲内存不到 1 GB，关掉一些程序再跑这一步。`next` 是 `ok` 以后该跑的下一步，没有就是空串。退出码相应是 0、1、2。

输出被重定向时（智能体把它当子进程跑，通常是这样），脚本自己往标准输出写 UTF-8 字节，不看控制台的代码页；在真实的控制台里照常打印。脚本自己出了错，也以同一格式的 `gzt-result:` 行结束，原因写在 `message` 里，标准错误流里不放解释。

输出里不出现个人的东西：

- `secrets\secrets.json` 不读。`collectors\qmx\config.json` 里有一个本机凭据，`qmx` 这一步只取归档目录和端口两个字段，不打印。`config\app.json` 只读端口、各路的开关、归档库的路径，以及邮箱账号填了没有（只判断是不是空的）；邮箱账号和模型设置不打印。
- 企业微信采集器的标准输出不打印（成功时里面有账号号，失败时是带本机路径的 traceback），只写进 `.gzt-setup\wecom-run.log`；结果取自 `collectors\wecom\archive\collector-status.json`。
- 量子密信采集器的启动器只打印固定的英文短句，出错时把最后一行放进 `message`；结果取自它写在归档目录里的 `collector-status.json`。量子密信装在哪里会打印出来，用户目录下的部分写成 `%USERPROFILE%`。
- 用户目录下的路径写成 `%USERPROFILE%`，不出现 Windows 账号名。

## 脚本不做的事

- 不删文件。旧文件挪到旁边：换运行时的旧份在 `.gzt-setup\left-<时间>\`，更新时换下来的在 `.gzt-setup\update-<时间>\old\`。
- 不改系统的 PATH，不装任何东西到安装根以外。
- 只结束这个安装根自己的工作台进程和企业微信采集器进程。找的时候看命令行里有没有这个安装根的 `src\boot.js`，结束以前按进程自己的名字和命令行再看一遍；别的 node.exe、别的安装根的工作台都不碰。
- 量子密信采集器的进程和量子密信本身，安装脚本从不自己结束：它只调采集器自己的启动器（`-Pause`），由启动器和采集器去关。
- 找量子密信的程序文件时，只读三处：正在运行的进程、开始菜单和桌面上的快捷方式、注册表里已安装程序的清单。快捷方式只读它指向哪里，不去运行。
- 装依赖只用 `npm install`，不用会先删掉 `node_modules` 的 `npm ci`。
- 空闲内存不到 1 GB 时不开始 `npm install`，答 `needs_user`，请人先关掉一些程序。
- 清单只从 GitHub 自己的两个地址读：`raw.githubusercontent.com`，不通再试 `api.github.com`。镜像站只用来下载大文件，下载来的文件认的是清单里的哈希。

## 计划任务

四个任务：`GztWorkbench`（登录 30 秒后启动，之后每 5 分钟看护一次）、`GztWecomArchive`（每 15 分钟采一次），接了量子密信的话还有 `GztQmxArchive`（每分钟一次）和 `GztQmxWatchdog`（每 5 分钟一次）。

`-TaskSuffix` 用来在一台已经装着工作台的电脑上试装另一份：后缀加在这些任务名后面，登记、停用、启用、撤销、查询都带着它。一个安装根从做完第一步起只认一个后缀，以后换一个后缀来会被拒绝，免得动到另一套安装的任务。进度文件里记着这个后缀。

## 更新

1. 从本地清单里工作台的地址认出仓库。
2. 读 GitHub 上的新清单，比较版本。一样或更低就答「已经是最新版本」。
3. 下载新版压缩包，核对哈希，解开到 `.gzt-setup\update-<时间>\new\`，看版本号对不对、有没有 `installer\setup.ps1`。
4. 记下各个任务原来是不是启用着，停用它们，停掉工作台；量子密信的采集在运行的话，先暂停它（采集器和量子密信一起退出）。这一步做不成，更新不做，按原样留下。
5. 换代码。根目录下 `config`、`data`、`logs`、`runtime`、`secrets`、`node_modules`、`collectors` 和 `.gzt-setup` 不动，其余同名的新旧对换，新版本没有的旧文件也挪进 `old\`。`collectors` 往下一层照样处理，只保留 `wecom\archive`、`wecom\logs`、`qmx\archive`、`qmx\config.json`、`qmx\tap`、`qmx\logs`。
6. 新清单盖掉本地的，然后依次跑运行时、依赖、构建。
7. 把原来启用着的任务启用回来；工作台原来在运行就重新启动，看健康检查；量子密信的采集原来在运行就再恢复起来。恢复不起来时更新照常算做完，没恢复的原因写进结果。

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
installer\lib\qmx.ps1        qmx，以及 stop、start、update、uninstall 里和量子密信采集有关的部分
installer\lib\doctor.ps1     doctor
installer\lib\update.ps1     update
installer\lib\messages.json  给人看的每一句话
installer\lib\clients.json   各路客户端的程序文件名（不是 ASCII，所以不写在脚本里）
installer\lib\config.mjs     改 JSON 设置：get 和 set，合并写回，UTF-8 不带 BOM
installer\lib\has-passphrase.mjs  只读地问数据库：口令设了没有
installer\test\              测试
```

`.ps1` 文件是纯 ASCII、CRLF 换行，因为 Windows PowerShell 5.1 会读错不带 BOM 的非 ASCII 文本。

`.gzt-setup\` 里除了进度文件，还有 `installed.json`（三样运行时装好并检查过以后的哈希）、`downloads\`（下载来的文件）、`deps.log`、`wecom-run.log`。

## 测试

在仓库根目录运行：

```
node --test "installer/test/*.test.js"
```

Node 22.23.4 不把不带通配符的目录当作测试目录，`node --test installer/test` 会报找不到模块，所以要写成上面的样子。

测试把 `installer\` 复制到 `data\tmp\test\installer\` 下的夹具根里，用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <夹具根>\installer\setup.ps1` 来跑。工作台自己的脚本用替身；向系统提的问题（谁占着端口、任务的状态、空闲内存、打开哪个浏览器、某个地址给什么文件、量子密信装在哪里）由夹具的 `rehearsal.json` 回答。进程是真的：替身的工作台是一个命令行里带着夹具根 `src\boot.js` 的 node.exe，安装脚本照它平时的办法找它、结束它。`signin` 和 `mail` 弹出的窗口在演练里是隐藏的，进程和命令行照旧，桌面上不出现窗口。夹具不删除，下一轮把上一轮的挪到旁边的 `-left` 文件夹。

测试一律带 `-TaskSuffix _installer-test`。每个测试文件各起几次 PowerShell；内存紧的电脑上一次跑一个文件：`node --test --test-concurrency=1 "installer/test/*.test.js"`。

量子密信这一路用三个替身：配置脚本、任务脚本和启动器。启动器的替身在测试要它启动采集器时，真的起一个命令行里带着夹具根 `collectors\qmx\collector\sidecar.js` 的 node.exe；`-Pause` 时先问进程表，确认那个号码还是这个夹具的进程才结束它，再像真的启动器那样留下暂停记号、写出「已暂停」的状态；`-Resume` 把记号改名。量子密信本身从不启动。

`installer\test\real.test.js` 里有一个测试不用设变量就用工作台自己的脚本：`acl` 这一步对着真的 `scripts\lock-acl.ps1` 跑，锁的是夹具根。其余几个要设环境变量才跑：

| 变量 | 作用 |
|---|---|
| `GZT_INSTALLER_RUNTIME_DIR` | 指向放着三个真实运行时文件的文件夹，`runtime` 这一步对着它们真跑一遍，下到 `data\tmp\test\installer\runtime-real\`（从本机的测试服务器下，不走外网） |
| `GZT_INSTALLER_RUNTIME_FRESH` | 和上面一起给：先把那里原有的运行时挪开，重新下载、解开 |
| `GZT_INSTALLER_REAL_BUILD` | `build` 这一步对着真的 `scripts\build.ps1` 跑，前端是 `web\` 的一份拷贝，依赖经联接用这个仓库自己的 `node_modules` |
| `GZT_INSTALLER_REAL_WATCHDOG` | `start` 和 `stop` 对着真的 `scripts\ensure.ps1` 跑：看护脚本照它平时的办法问系统、在 `config\app.json` 写的端口上启动一个替身工作台，`stop` 再结束它。端口是测试自己挑的空闲端口，不是 17800 |
| `GZT_INSTALLER_REAL_TASKS` | 用工作台自己的登记脚本和两个采集器的登记脚本真的登记带后缀的四个计划任务，再停用、撤销。企业微信那一路的任务跑的脚本是替身；量子密信的看护任务跑的是采集器自己的启动器，配置里没有客户端，所以它什么也不启动。测试开始和结束时都会把这些任务撤掉 |

夹具里的 `runtime\node\node.exe` 是 `data\tmp\test\installer-executable\node.exe` 一份拷贝的硬链接，不是这台电脑自己那份 node.exe 的硬链接：硬链接是同一个文件，权限也是同一份。
