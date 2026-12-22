# Q 开发指南

[项目首页](../README.md) · [核心调用链](ENGINEERING.md) · [性能验证](PERFORMANCE.md) · [插件开发](PLUGIN_SDK.md)

## 本地开发

安装 Node.js 24 或更高版本，在仓库根目录运行 `npm.cmd ci`。开发时使用 `npm.cmd run dev`。需要验证桌面端时，先停止开发服务，再运行 `npm.cmd run desktop`。

## 源码导航

| 功能 | 主要入口 | 数据流 |
| --- | --- | --- |
| 课程与工作台 | `src/App.tsx`、`src/services/useWorkspace.ts` | React 管理草稿，Fastify 校验版本，`server/store.ts` 写入工作区 JSON |
| 精读与问答 | `src/features/studio/`、`src/features/ai/` | 按课程管理卡片与流式回答，通过本机服务连接模型 |
| 桌面网页 | `src/platform/adapter.ts`、`electron/` | 预加载脚本提供限定的 IPC 接口，主进程管理网页视图 |
| 共享数据结构 | `shared/` | 前端和本机服务共用类型与校验规则 |

- `shared/` 定义版本化配置、动作类型和验证。
- `server/` 实现回环 HTTP 接口、原子存储、目录授权和资源读写。
- `src/widgets/` 定义组件注册与编辑，`src/features/` 实现课程、文件、任务和阅读功能。
- `src/services/` 统一处理动作、API 请求和保存反馈。
- `tests/` 覆盖数据、服务和浏览器端到端行为。

## 验证

~~~powershell
npm.cmd test
npm.cmd run test:e2e
~~~

`npm test` 会先构建当前源码，再串行运行单元、服务和桌面行为测试，避免使用陈旧 `dist`。Pages 子路径与插件沙箱可分别运行 `npm.cmd run test:e2e:pages` 和 `npm.cmd run test:e2e:plugins`；后者使用有头浏览器。

端到端测试需要本机已安装 Microsoft Edge，通过 Playwright 启动隔离的无头浏览器和临时数据服务。它验证课程与布局隔离、重启后恢复、真实新标签、目录授权、Markdown 原文写入与冲突、PDF 渲染与页码、任务与进度，以及向全新数据目录导入配置。端到端检查会验证桌面协议链接的格式，原生应用启动由 Windows 处理。

## GitHub Pages 在线体验

在线版从示例课程开始。课程、任务、首页布局和外观的更改只保存在当前浏览器，可以在设置里下载备份。示例笔记和 PDF 可查看。访问电脑上的资料、自定义插件和实时文章抓取请使用本机完整版。

仓库附带的 [Pages 工作流](../.github/workflows/pages.yml) 会在推送到 `main` 时触发。实际发布取决于仓库配置与权限。本机可运行 `npm.cmd run build:pages` 生成独立的 `dist-pages` 目录。

部署产物只包含体验版。请将个人资料和备份保存在仓库之外。提交前用 `git diff --cached --name-only` 核对文件范围。

## 依赖与设计参考

侧栏交互参考 [CS 自学指南](https://csdiy.wiki/)，首页参考 [Home Pages](https://github.com/jepicaju862-lab/home-pages/blob/main/README.zh-CN.md)。两者的功能在工作台中独立实现。

主要依赖采用 [React Grid Layout](https://github.com/react-grid-layout/react-grid-layout)、[Fastify](https://fastify.dev/docs/latest/)、[CodeMirror](https://codemirror.net/)、[PDF.js](https://mozilla.github.io/pdf.js/) 和 [react-markdown](https://github.com/remarkjs/react-markdown)。版本通过锁文件固定。桌面动作按 [Obsidian URI](https://obsidian.md/help/uri) 和 [VS Code URL](https://code.visualstudio.com/docs/configure/command-line#_opening-vs-code-with-urls) 生成。
