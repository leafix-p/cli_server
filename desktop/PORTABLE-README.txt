cli server 桌面端 v0.2.0 · Windows x64 便携版
================================================================

一、启动
  双击 cli-server-desktop.exe。
  不需要打开浏览器，不需要输入 IP、端口或 token，也不需要另装 Node.js。
  首次启动会自动拉起内嵌的 cli server 引擎并登录为本机 operator；
  显示「本地引擎」且右上角状态为「已登录: operator」即可开始使用。

二、这文件夹里哪些东西不能删
  cli-server-desktop.exe   入口启动器（不要把真实运行时单独移走）
  cli-server-runtime.exe   Electron 运行时（必须与启动器同目录）
  resources\broker\        内嵌 cli server 引擎、Web 控制台资源、自带 node.exe 与依赖
  locales / *.dll / *.pak / *.bin 等是 Electron 运行所需文件，请整体保留或整体复制。

三、连接与界面
  · 标题栏左侧的「本地引擎」胶囊：点击打开「连接」窗口，可切换到远程 cli server 或删除已保存连接。
  · 标题栏汉堡按钮：打开应用菜单（新建会话 Ctrl+N、连接管理 Ctrl+Shift+O、全屏 F11、关于、退出等）。
  · 标题栏太阳/月亮图标：切换深浅色，原生窗口按钮颜色会跟随。
  · 本地引擎默认只监听 127.0.0.1（仅本机）。在「连接」里打开「允许局域网访问内嵌引擎」后
    会改为监听 0.0.0.0，并重启由桌面端启动的引擎（内存中的会话会结束）。
  · 使用方式与浏览器控制台一致：左侧「添加会话」可建本地终端或串口会话；「智能体接入」管理 MCP 连接。
  · 浏览器控制台、CLI、MCP 客户端仍可同时接入同一个引擎；桌面端只是更直接的入口。

四、本地数据放在哪里
  首选：%APPDATA%\cli-server-desktop
  若该目录不可写，会依次回退到：系统临时目录\cli-server-desktop、程序目录\portable-data
  可写目录里包含：desktop-prefs.json（窗口位置、主题、上次连接；远程 token 用系统安全存储加密）、
  logs\engine.log（引擎日志，token 已打码）、ttyhub\config.json（内嵌引擎配置）。
  回退数据目录时，内嵌引擎使用自己的配置与会话数据目录，不会写用户主目录下的 .ttyhub。
  关闭窗口即退出桌面端；由桌面端启动的引擎与其会话会一起关闭。复用的本机已有 broker 不会被关闭。

五、启动兼容性
  部分远程桌面或受限终端环境里，Electron 的沙箱/软件光栅化初始化可能让进程提前退出。
  入口启动器会先常规启动；若 2.5 秒内异常退出，会自动追加 --no-sandbox 再试一次。
  若仍无法启动，可在本目录打开命令行运行：
      cli-server-runtime.exe --no-sandbox --disable-gpu --disable-software-rasterizer
  排查时请勿只复制其中一个 exe；必须保留整个文件夹结构。

六、许可与源码参照
  本桌面端是 cli server 项目的一部分，不是 Tabby 的分支，也没有打包 Tabby 的代码或插件。
  桌面外壳的 Electron 进程托管、标题栏拖拽区、主题令牌与启动占位页做法参照了
  Eugeny/tabby（MIT License，https://github.com/Eugeny/tabby，参照提交 4f0654d）。
  Tabby 的 MIT 许可全文见桌面端源码 desktop\licenses\Tabby-LICENSE.txt。
  Electron / Chromium / Node.js 的许可文件分别随程序目录的 LICENSE、LICENSES.chromium.html
  以及 resources\broker\licenses\Node.js-LICENSE.txt 提供。
  完整说明、架构与开发方式：仓库 docs\desktop.md。
