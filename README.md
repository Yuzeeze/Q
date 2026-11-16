# My Learning Workspace

在 Windows 11 上运行的个人学习工作台。课程、组件和学习记录保存在本机。默认启动会创建五门演示课程，并生成一份示例笔记和一份两页的示例教材。

## 启动

需要 Node.js 24 或更新版本和 npm。使用 PowerShell 进入本目录后运行

~~~powershell
npm.cmd ci
npm.cmd start
~~~

打开 [本机工作台](http://127.0.0.1:4173/)。Ctrl+C 停止。日常开发可运行 `npm.cmd run dev`，访问 [开发服务](http://127.0.0.1:5173/)。已有构建时，可运行 `npm.cmd run serve` 直接启动。服务只监听 `127.0.0.1`，请使用这个地址访问。

默认数据位置是项目内的 `data/`。可以在启动前通过 PowerShell 为当前窗口指定一个独立的绝对路径或端口：

~~~powershell
$env:MLW_DATA_DIR = 'C:\LearningWorkspaceData'
$env:MLW_PORT = '4173'
npm.cmd start
~~~

## 使用

- 首页包含本地时钟、可自定义习惯与打卡热图、番茄钟和学习待办。「继续学习」回到最后选中的课程。番茄钟支持三种模式，离开首页或刷新后按原截止时间恢复。
- 左栏分组可独立展开，切课自动打开当前路径。每门课程都有可直接打开的链接，支持浏览器前进和后退。按 Ctrl+K（macOS 为 Cmd+K）搜索课程名或分组，用方向键和 Enter 跳转。窄窗口用左上角按钮展开课程抽屉。
- 新建或编辑课程时可直接选择现有分组、根目录，或在选中的目录下新建子分组。新分组随课程保存。课程可以在同组内排序、归档或恢复。
- 在「设置 → 外观」切换纸白、暖沙、雾绿、夜读，或调整背景色、强调色、字号和字体。修改即时预览，保存后会随配置恢复。
- 在「设置 → 插件」启停内置模块、安装附带插件或导入工作台插件包。已安装插件可加入首页，也可以在课程布局中添加。开发方法见 [插件 SDK](PLUGIN_SDK.md)。
- 点「编辑布局」，在组件库搜索并添加已有组件。按住标题拖动。放到空位可移动，拖到另一张卡片上且两张卡片都放得下时会换位。用右下角手柄缩放，也可聚焦标题，用方向键移动或按住 Shift 调整尺寸。移除或隐藏组件后，剩余卡片立即按当前顺序补位。可撤销配置、移动、隐藏、移除等草稿操作。换课会保留当前会话的草稿，点「保存布局」才写入配置。恢复默认布局也先进入草稿，保留组件内容及显隐状态。
- 「快捷入口」支持网页、课程、Obsidian、VS Code、Markdown 和 PDF。网页直接开新标签。图标可选预设、自定义字符或无图标。Obsidian 可浏览 Vault 或笔记，VS Code 可浏览文件或项目目录。选择后自动填入字段，保存布局后可从快捷入口打开。系统协议被拦截或应用未注册时，可用链接旁的「复制」取出地址或路径。
- 在「设置 → 目录授权」输入显示名称、目录 ID，再浏览或填入绝对路径。默认只读，勾选允许保存后才可编辑 Markdown。添加 Markdown 或 PDF 入口时，点击「浏览文件…」打开 Windows 文件选择窗口，选择已授权目录中的文件即可填好目录和相对路径。手动填写时用 `/` 分隔目录。给「文件目录」组件设置授权目录和可选子目录，即可按文件名搜索；在快捷入口也可以关联单个文件。两个课程可以引用同一个文件，源文件保留在原目录。
- Markdown 使用 CodeMirror 编辑原文。可切换 GFM 和 KaTeX 预览。检测到磁盘版本更新时，会保留当前草稿并显示差异；复制或合并所需内容后，再重新加载磁盘版本。保存会备份上一版。PDF 支持分页、缩放与恢复每份文件的页码。
- 「作业与任务」可填标题、备注、截止日期、状态及当前课程的关联资源。「手动学习进度」保存当前章节、下一步和待巩固事项。

## 备份与恢复

**从界面迁移配置**。在设置里导出 JSON。新数据目录中启动工作台，再选取该 JSON，检查课程数量并确认导入。它包含课程、组件、资源引用、任务、学习进度、PDF 页码、外观、首页记录及已安装的插件包。目录授权记录和 Markdown、PDF 文件独立保存。迁移资料时，重新授权相同的目录 ID。快捷入口中人工填写的网页 URL、VS Code 路径和 Obsidian 目标会随配置导出。

**从磁盘恢复本机状态**。先停止使用该数据目录的服务，复制当前文件到保留位置。主配置损坏时，从保留的 `workspace.json.bak` 恢复为 `workspace.json`，再启动确认。目录授权 `roots.json` 对应的上一个副本是 `roots.json.bak`。磁盘备份包含服务用的 revision 或本机授权信息，界面的导入只接收界面导出的配置。若进程在写入中被强制结束并持续显示正在写入，确认所有实例已停止后检查残留的 `workspace.lock`、`roots.lock` 或 `note-locks/*.lock`，仅移走对应的残留锁。

**恢复单份 Markdown**。每次成功保存会在界面显示备份相对于数据目录的位置，备份每个文件保留一份上一版。先将备份打开或复制到独立位置，对照当前文件后手动恢复。`data/examples/` 是自动生成的示例资料，真实 Vault 由用户主动授权。

## 验证

~~~powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd run test:e2e
~~~

端到端测试需要本机已安装 Microsoft Edge，通过 Playwright 启动隔离的无头浏览器和临时数据服务。它验证课程与布局隔离、重启后恢复、真实新标签、目录授权、Markdown 原文写入与冲突、PDF 渲染与页码、任务与进度，以及向全新数据目录导入配置。端到端检查会验证桌面协议链接的格式，原生应用启动由 Windows 处理。

## 工程结构与范围

- `shared/` 定义版本化配置、动作类型和验证。
- `server/` 实现回环 HTTP 接口、原子存储、目录授权和资源读写。
- `src/widgets/` 定义组件注册与编辑，`src/features/` 实现课程、文件、任务和阅读功能。
- `src/services/` 统一处理动作、API 请求和保存反馈。
- `tests/` 覆盖数据、服务和浏览器端到端行为。

Markdown 限 UTF-8 和 1 MiB，PDF 限 128 MiB；目录列表每次最多显示 500 个结果。目录授权只处理本机普通文件，符号链接、目录联接和硬链接不支持。Markdown 预览显示图片替代文字，并保留 Obsidian 专用语法的原文。原子替换前会再次校验磁盘版本，应用内的写入通过锁串行化。其他应用仍可在最后一次检查和替换之间修改该文件，遇到同时保存时可用备份核对。受密码保护的 PDF、网页嵌入预览和 P1 AI、跨设备同步留待后续。

侧栏交互参考 [CS 自学指南](https://csdiy.wiki/)，首页参考 [Home Pages](https://github.com/jepicaju862-lab/home-pages/blob/main/README.zh-CN.md)。两者的功能在工作台中独立实现。

主要依赖采用 [React Grid Layout](https://github.com/react-grid-layout/react-grid-layout)、[Fastify](https://fastify.dev/docs/latest/)、[CodeMirror](https://codemirror.net/)、[PDF.js](https://mozilla.github.io/pdf.js/) 和 [react-markdown](https://github.com/remarkjs/react-markdown)。版本通过锁文件固定。桌面动作按 [Obsidian URI](https://obsidian.md/help/uri) 和 [VS Code URL](https://code.visualstudio.com/docs/configure/command-line#_opening-vs-code-with-urls) 生成。
