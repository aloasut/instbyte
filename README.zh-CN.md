<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Instbyte" width="112" height="112">
</p>

<h1 align="center">Instbyte</h1>

<p align="center">
  <strong>一个本地 App：把文字、文件和屏幕共享给同一网络里的每一台设备。</strong><br>
  它运行在你的 Mac 上，所有内容都保存在你指定的文件夹里。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/macOS-11%2B%20%C2%B7%20Apple%20Silicon-1d1d21?style=flat-square" alt="macOS 11 或更高版本，Apple Silicon">
  <img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" alt="许可证：MIT">
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<img src="docs/screenshots/hero.webp" alt="Mac 上的 Instbyte 应用：左侧是按天排列的时间线，列表上方是一个输入框；下面一条记录被展开：一段文字、随它发来的图片和两个文件。">

## 这是一个本地 App

Instbyte 是一个双击就能打开的 Mac 应用。服务器是 App 的一部分，在你的 Mac 上后台运行——没有账号，中间也没有任何云服务。方便随手粘贴，方便查找，方便复制和查看。

- **数据就是一个文件夹。** 笔记、文件和索引都保存在你选的目录里，默认是 `~/Documents/Instbyte`。想备份就拷走，想清空就删掉，别处不留副本。每条笔记还会以 Markdown 文件的形式写到磁盘上，和上传的文件放在一起；随它发的文件，就是这个文件里的链接。
- **主窗口就是全部。** 打字、粘贴、拖进输入框，点了发送才共享。关掉窗口，服务仍在菜单栏里运行；按 `⌘Q` 才会停止。
- **其他设备只需要浏览器。** 不用安装，也不用配对。

## 局域网里的任何设备都能加入

<img src="docs/screenshots/lan.webp" alt="Instbyte 窗口打开了 Join 卡片，上面是二维码和地址 http://192.168.1.8:3000；列表上方的输入框里有两个文件等着发送；旁边的手机显示着同一份列表。">

在同一个网络里，任何设备用浏览器打开一个地址，或者扫一下 **Join** 里的二维码，就能使用。

1. 在 Mac 上打开 Instbyte。第一次运行时，macOS 可能会询问是否允许它访问本地网络、是否接受传入连接：都选**允许**。
2. 在另一台设备上扫码，或者打开显示的地址，比如 `http://192.168.1.8:3000`。
3. 在输入框里打字或粘贴点什么，发送后，所有打开的页面会同时出现。

手机和平板有自己的布局，也可以像 App 一样添加到主屏幕。前提是设备之间能互相访问：访客网络，或者打开了“客户端隔离”的路由器，会让设备彼此看不见。

## 能做什么

- **像聊天一样的输入框。** 写一段文字；在页面任何地方粘贴或拖入文件、图片，每一个都会变成输入框里的小标签。不点发送，什么都不会共享——有文件还在传入时，发送会等它一下。输入框里的内容在页面刷新后还在；拿掉一个标签，就是不要那个文件了。
- **每条一行。** 笔记显示第一行，文件显示名字和大小，再长的记录也一眼能扫完。点一下，整条内容展开。
- **一条笔记和随它发的文件是同一条记录。** 收起时是一行：笔记的第一行，加上每个文件的小图标。展开后是这条记录的全部：笔记（按 Markdown 写的就按 Markdown 显示）、图片，以及每个文件的一行，都能打开或预览。删除、置顶、移动，都是对整条记录。
- **按天排列的时间线。** 有内容的每一天都在，按月归组。点某一天，列表就切到那一整天的内容；点 **Latest** 回到最新。窄屏上，时间线收在标题栏时钟图标后面的抽屉里。
- **就地查看。** Markdown、带语法高亮的代码、图片、视频、音频、PDF 和文本文件都直接在页面里打开，不用先下载。
- **找得回来。** 跨频道的全文搜索；频道可以用任何语言命名，条目可以加标题。置顶的内容在“清空频道”和自动清理之后都会留下。
- **也能从终端分享。** 加上 `--server http://localhost:<端口>`，`instbyte send` 和 `instbyte watch` 就能发到 App 的服务器。
- **反悔得了。** 点删除图标，整条记录先进回收站，而不是直接没了：底部那行提示里几秒内可以撤销；也可以打开回收站——频道栏末尾那个带数字的按钮——看看里面有什么、复制，或者放回原处。笔记还能就地编辑。
- **广播你的屏幕**，所有打开页面的人都能实时看到。
- **看得到谁在。** 有多少台设备在线，有多少台看过某一条。

<img src="docs/screenshots/day.webp" alt="从时间线打开的某一天：2026 年 12 月 11 日，星期五，共 12 条；第一条被展开，显示带语法高亮的 TypeScript 代码。">

<img src="docs/screenshots/trash.webp" alt="打开的回收站，入口是频道栏末尾的按钮，上面带着数量：八条被删除的记录，各标着来自哪个频道；一条笔记被展开，每一行都有“复制”和“放回”。列表上方是“清空回收站”。">

## 深色模式

<img src="docs/screenshots/dark.webp" alt="深色模式下的 Instbyte 窗口，展开着同一条记录：文字、图片和文件。">

跟随系统设置，也可以用标题栏上的按钮手动切换。

## 设置

<img src="docs/screenshots/settings.webp" width="760" alt="设置窗口：服务运行中，地址 http://192.168.1.8:3000，端口 3000，数据目录 /Users/alex/Documents/Instbyte。">

点主窗口右上角的齿轮就能打开设置，菜单 **Instbyte → Settings…** 和快捷键 `⌘,` 也可以。

| 标签页 | 管什么 |
|---|---|
| 常规 | 服务的启停、局域网地址、端口、数据目录、登录时启动、关窗口后继续在后台运行 |
| 共享 | 访问密码、内容保留多久（默认 24 小时，最长 30 天，或永不清理）、单个文件的大小上限（2 GB） |
| 外观 | 名称、主色、Logo |
| 高级 | WebRTC 的 ICE 服务器，以及 JSON 格式的配置文件 |
| 关于 | 版本信息 |

## 获取 App

### 自己构建

需要一台 Apple Silicon 的 Mac，装有 [Node.js](https://nodejs.org) 18 或更高版本、Rust（`rustup`）和 Xcode 命令行工具。

```bash
npm ci
npm run desktop:build
```

第一次构建会下载指定版本的 Node 运行时并编译外壳。结束时它会给出 App 和安装镜像的位置：

```
…/bundle/macos/Instbyte.app
…/bundle/dmg/Instbyte_<版本>_aarch64.dmg
```

把 `Instbyte.app` 拖进“应用程序”即可。它只为构建它的那台 Mac 签名；换一台 Mac，系统会要求在*系统设置 → 隐私与安全性*里允许一次。要分发给别人的话，请先签名并公证。

### 第一次运行

<img src="docs/screenshots/welcome.webp" width="520" alt="首次运行的窗口：欢迎使用 Instbyte，数据目录 /Users/alex/Documents/Instbyte，端口 3000，以及“开始共享”按钮。">

1. 打开 **Instbyte**，选一个存放数据的文件夹和一个端口。端口被占用时，会自动改用下一个可用的，并记住它。
2. 点**开始共享**。
3. 之后每次打开 App，都会直接启动服务并进入主窗口。

### 不用 App 也可以

同一套服务器可以在任何装了 Node.js 18 或更高版本的机器上运行：

```bash
npx instbyte
```

数据和配置保存在运行命令的那个目录里。访问密码、保留时间、品牌定制、Docker 和反向代理，见[部署指南](docs/deployment.md)（英文）和[原项目 README](https://github.com/mohitgauniyal/instbyte#configuration)（英文）。

## 数据在哪里

```
~/Documents/Instbyte/
├── db.sqlite               所有条目的索引
├── instbyte.config.json    共享设置
├── .runtime.json           正在运行的服务器的地址
├── .tmp/                   输入框里的文件，等着发送
└── uploads/
    └── 2026/12/
        ├── 1765432101234-a1b2c3-report.pdf        上传的文件
        └── instbyte-20261211-101500-42-notes.md   一条笔记，带元信息头
```

文件按年、按月归档。`uploads/` 里不是 Instbyte 写入的文件，永远不会被动到。粘贴或拖进输入框的文件会立刻写进 `.tmp/`，发送时才移进 `uploads/`。

回收站里的记录仍然在这个目录里。删除时，它的笔记的 `.md` 会离开 `uploads/`——目录里留的是共享着的内容——放回时再写回去；文件原地不动，所以放回是转眼的事。

## 它是怎么工作的

```
Instbyte.app
├── Tauri 外壳（Rust）     窗口、菜单栏、设置；启动并看护服务器
├── Node 运行时            自带，无需另外安装
└── server/ + client/      与 npx instbyte 是同一份代码
```

主窗口显示的是来自 `http://localhost:<端口>` 的网页界面。其他每一台设备，通过网络拿到的也是这同一个页面：

```
        +------------------------------+
        |  Mac                         |
        |  Instbyte.app - server :3000 |
        +---------------+--------------+
                        |   你的网络
        +---------------+----------------+
        |               |                |
      手机           笔记本            平板
     浏览器          浏览器            浏览器
```

## 键盘快捷键

| 按键 | 作用 |
|---|---|
| `Enter` | 发送。`Shift + Enter` 换行 |
| `Ctrl/Cmd + Enter` | 发送 |
| `Ctrl/Cmd + K` | 跳到输入框 |
| `/` | 搜索（在文本框之外） |
| 在某一行上按 `Enter` 或空格 | 展开，或收起 |
| `Ctrl/Cmd + C` | 没有选中文字时，复制展开的那条笔记 |
| `Tab` | 切到下一个频道 |
| `Esc` | 收起展开的行；关闭预览、菜单或对话框 |

## 需要知道的

- **它是普通的 HTTP，适合你信任的网络。** 笔记和文件只在你自己的 Mac 和连上来的设备之间传输。要从外部访问，请放在反向代理后面——见[部署指南](docs/deployment.md#reverse-proxy)。
- **广播会打开浏览器。** App 自己的窗口无法捕获屏幕，所以点 **Broadcast** 会在默认浏览器里打开 `http://localhost:<端口>`，在那里可以广播。其他人在各自的浏览器里观看。
- **输入框里的文件已经在你 Mac 上了。** 浏览器不保存它：粘贴或拖入的文件立刻写进数据目录里的 `.tmp/`，发送时才移进 `uploads/`——不发送，就没有任何东西被共享。从输入框里拿掉的标签，文件随之删除。一直没发送的，会在下一次清理时按保留时间一起清掉。输入框由打字的那个浏览器记住：刷新不会丢，但草稿不会出现在别的设备上。
- **回收站由你来清，或者由时间来清。** “清空回收站”会先问一句，确认后把里面的东西永久删除。保留时间对回收站同样有效：一条记录到了保留时间的岁数就会被清掉，不管它是多久以前删的——默认 24 小时的设置下，可能删掉没多久就没了。“清空频道”不经过回收站：它直接删除，保留置顶的，回收站里原有的也留着。写脚本的话：`DELETE /item/<id>` 把记录送进回收站，`POST /item/<id>/restore` 放回；`DELETE /item/<id>?forever=1` 像以前一样直接删除。
- **广播默认使用一个公共的 STUN 服务器**，用来跨网段建立连接。在不通外网的网络里，在“高级”里把 ICE 服务器设成 `[]`。
- **在 macOS 26、Apple Silicon 上构建和测试。** 安装包声明支持 macOS 11 及以上。Intel 机器需要另外构建 `x86_64` 版的自带服务器。
- **网页界面没有直通 App 的桥。** 它会提供给网络上的每一台设备，所以不给它这种能力：它能做的只是跟随一个链接，比如 `instbyte://settings`，由 App 接住处理，页面本身不会跳过去。

## 开发

```bash
npm run desktop:dev      # 边改边重建的 App
npm run desktop:test     # 驱动真实 App 窗口的测试
npm test                 # 服务器
```

外壳的结构、测试方法，以及它做不到的事，见 [Desktop App Guide](docs/desktop-app.md)（英文）。终端用法见 [Terminal Usage](docs/terminal-usage.md)（英文）。

## 致谢

本仓库是 Mohit Gauniyal 的 [Instbyte](https://github.com/mohitgauniyal/instbyte) 的分支，在其之上加了 macOS App。MIT 许可证，见 [LICENSE](LICENSE)。