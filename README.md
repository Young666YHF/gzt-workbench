# gzt 个人工作台

跑在自己电脑上的工作台。它把企业微信、量子密信和邮箱三处消息归到一处，按会话看、按时间看、全文搜索，从消息里找出要办的事，再用看板和问答整理一天的工作。只监听本机，没有公网入口。

## 它做什么

- 三路通道。企业微信和量子密信各由一个采集器在本机只读采集；邮箱走 IMAP 只读收取。每一路都能单独关掉。
- 信息页。按会话、全部消息、邮件三个视角读，能标星、置顶、静音、分类，有联系人。
- 搜索。三路消息按文字和附件名找。
- 待办识别。规则先筛、模型再判、人来确认；有提醒和早报，也记着派给别人、要自己盯着的事。
- 看板。今天和本周到期的事、工作日历、近 30 天的数字。
- 问答。就三路消息问一件事，或者写一段工作总结；回答里说到的消息带出处。
- 口令登录，深色模式跟系统，手机宽度下能用，登录后自动启动，每 7 天备份一次。

## 需要什么

- Windows 10 及以上，64 位。
- Node.js 22.23.4（工作台用），Python 3.12 加 pycryptodome（企业微信与量子密信采集器共用）。两样都可以装在工作台目录里，不动系统。
- 接哪一路，就要那一路的客户端和账号：企业微信 PC 版（已登录）、量子密信桌面版（已在 3.18.1 及 3.17.2 格式上实测通过）、一个开了 IMAP 的邮箱。

## 安装

用 TeleAgent 的，装「个人工作台」技能，对它说「帮我装个人工作台」，它带你走完。技能会先讲清每一步做什么，哪些事要你自己在弹出的窗口里输入。

自己装，运行 `installer\setup.ps1`，一步一个子命令，每一步做完都答一行结果：

```
powershell -NoProfile -ExecutionPolicy Bypass -File installer\setup.ps1 -Step check
```

从 `-Step check` 开始，往后依次是 `runtime`、`deps`、`build`、`acl`、`configure`、`signin`、`start`、`autostart`、`doctor`；每一步的 `next` 写着下一步的名字。接各路通道的 `mail`、`wecom`、`qmx` 是可选的，顺序、每一步做什么、它们的命令，见 `installer\README.md`。运行时（Node.js 和 Python，不动系统里的）由 `runtime` 这一步按 `RELEASES.md` 下载并核对哈希，所以 `RELEASES.md` 要和 zip 一起取，放在安装目录的 `.gzt-setup\` 下。

## 接入三路通道

三路默认都关着，各走各的，接哪几路由你定。接邮箱用 `installer\setup.ps1 -Step mail -Server <邮箱服务器>`，接企业微信用 `-Step wecom`，接量子密信用 `-Step qmx`。账号和密码都在弹出的窗口里输入，不经过命令行。

- 邮箱：通过 IMAP 只读收取。不发信，不改服务器上的已读状态。
- 企业微信：`collectors\wecom` 里的采集器每 15 分钟一次，从运行中的企业微信进程里读出数据库密钥，在本机解开它的聊天库，写进一份归档库。解密后的明文副本和密钥都留在你的目录里，只有你的账号能读；占的地方随聊天记录增长。
- 量子密信：`collectors\qmx` 里的采集器每分钟一次，只读复制并离线解开量子密信在本机的消息库和通讯录库，增量写进一份归档库（联系人和群名一并补齐，不读手机号）。不启停、不注入也不改动量子密信客户端，不读进程内存，不联网，量子密信照常打开使用即可。解密后的归档库和快照留在 `collectors\qmx\archive\`，只有你的账号能读。

各路的做法，以及它们在你电脑上留下什么，见 `collectors\wecom\README.md`、`collectors\qmx\README.md` 和 `docs\privacy.md`。

## 配置大模型

待办识别和问答要用一个大模型。在系统页的「大模型」一节填三项：地址（https）、模型名、key。模型按你排的顺序问，前面的不行就换下一个。key 只写不读。不配也能用，这时待办只靠规则。

## 隐私

- 工作台只监听 127.0.0.1。
- 消息、邮件和附件都留在你自己的电脑上，目录只有你的账号能读。
- 待办识别和问答会把和你相关的消息原文发给你配置的模型服务商。不想这样，就不要开这两项。
- 怎么停、怎么卸载、备份在哪里，见 `docs\privacy.md`。

## 开发

```
npm install
npm test
npm run check:deps
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build.ps1
```

`npm test` 用 Node 内置的测试框架；运行时依赖都是纯 JS，不需要编译工具。采集器和安装脚本各有自己的测试，命令写在 `collectors\wecom\README.md`、`collectors\qmx\README.md` 和 `installer\README.md` 里。

## 许可证

MIT，见 `LICENSE`。
