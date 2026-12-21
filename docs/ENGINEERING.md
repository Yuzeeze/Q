# Q 工作台工程说明

更新：2026-12-21。本文描述当前代码和仍然有效的约束。

## M0 保存与回退（2026-12-20）

- 当时验收使用生产工作树 `studystudio_web_learning_space`、`stage-2.3-acceptance`、`Documents/Q/data` 和默认 Electron 用户配置。启动前确认正在运行的实例和压测状态。已有压测在启动时复制了当时的 dist，不能将其结果归于后来重建的版本。
- 工作区保存必须在执行同步校验和空更新前登记正在进行的 Promise。两种 PDF 阅读器均保留编辑保存期间的翻页。某批写入失败时，所有等待中的调用都应得到失败结果，保留每份文档的最新页码供重试。关闭时等待工作区和 PDF 保存完成。超时应报告失败，保留现场供检查，禁止强杀或手工删除锁。
- 代码回退只撤销本次代码差异并重新构建。不要用旧 data 目录覆盖当前数据，旧备份可能缺少后续课程、卡片和阅读进度。若确需恢复数据，先正常关闭 Q，备份最新数据，核对版本和差异，再取得用户对具体恢复范围的明确确认。不能保证用历史快照恢复会零损失。

## 当前事实来源

- 2026-12-21 核对时，主检出 `main` 已包含 `stage-2.3-acceptance` 和 `save_model_config`。验收前用 `git worktree list` 核对检出目录，并对照 Electron 进程路径与构建时间。已打开的窗口可能仍在运行旧资源。
- `npm run desktop` 会先执行类型检查和前端构建，再启动 Electron；已有最新 `dist/` 时使用 `npm run desktop:run`。
- 当前没有安装包/asar 发布路径。Electron 直接运行 `electron/main.cjs`，加载 `dist/`、`server/` 和 `shared/`。
- 真实桌面通过 `MLW_DATA_DIR` 指定真实工作区，并使用默认 Electron 用户配置。不要用同一真实数据目录并行启动多个实例。

## 四条核心链路

### 工作台加载与保存

`src/main.tsx` → `src/App.tsx` → `src/services/useWorkspace.ts` → `src/services/api.ts` → `server/app.ts` → `server/store.ts`。

- 服务端 `Snapshot.revision` 是并发写入的权威版本。
- `useWorkspace` 中的保存基线、显示草稿和串行保存任务不是同一份状态。
- `ClientWorkspaceSnapshot` 只增加浏览器端外观能力和回退状态，不改变持久化格式。
- 保存失败或版本冲突时不得静默丢弃显示草稿。

### 精读画布

`src/App.tsx` → `StudyStudio.tsx` → 阅读器/卡片组件。

- 跨组件 AI 契约位于 `src/features/ai/contracts.ts`；阅读器不得为了类型依赖 `Assistant.tsx` 实现。
- 资料身份和文档引用位于 `studioDocuments.ts`。
- `studioSession.ts` 拥有课程身份和流式响应有效代次。
- 课程切换先使旧响应失效，等待旧课程保存完成，再提交新课程并清理旧请求。
- 保存失败时不提交目标课程；界面提供“重试保存并继续”。A→B→A 不得复活旧 A 的闭包。
- `useStudioPersistence` 负责待保存快照与写队列，`useCardStreams` 负责请求与中止；不要另建并行课程切换逻辑。

### 桌面网页

`StudioWebPane.tsx` → `src/platform/adapter.ts` → `electron/preload.cjs` → `studyWebIpc.cjs` → `studyWebManager.cjs`。

- React 负责选区、裁剪框和交互；主进程负责原生视图、LRU、媒体状态与导航。
- `webMedia.cjs`、`webSelection.cjs`、`webCapture.cjs` 是技术辅助模块，不是独立产品状态所有者。
- 所有 IPC 保留显式通道白名单、可信主框架和 Origin 校验；不要改成任意通道代理。
- 媒体代次、操作串行队列和关闭前清理用于阻止过期事件写回。

### 本地服务与锁

`server/app.ts` 是 Fastify 组合根；安全钩子、路由和后台服务共享同一个实例。

- `dataDirectoryLock.ts` 负责数据目录实例所有权、PID 复用检查和陈旧锁恢复。
- Electron `app.requestSingleInstanceLock()` 是桌面进程锁，不是数据目录锁。
- `workspace.lock` 是工作区写入锁；`server.lock` 是数据目录实例锁。两者不可互换。
- `instance_already_running` 错误码和锁文件 JSON 是兼容边界，重命名代码标识符时不得改变它们。

## 生产与验收边界

- `electron/main.cjs` 只保留生产启动、session、IPC、关闭和数值启动计时。
- `--verify-stage1` 是保留的兼容 CLI；实现仅在验收分支动态加载 `tests/desktopSecurityVerification.cjs`。正常生产启动不加载它。
- `MLW_BOOT_PROFILE=1` 只让正常生产启动输出一次 `BOOT_TIMINGS` 数值日志，窗口保持打开。
- `--measure-boot` 是测量后自动退出的测试路径，不能替代正常生产验收。
- 启动日志不得记录正文、令牌或外部 URL。

## 验证入口

轻量检查：

```bash
npm run typecheck
node --test --test-concurrency=1 tests/studioDocuments.test.ts tests/studioSession.test.ts
node --test --test-concurrency=1 tests/data-directory-lock.test.ts
node --test --test-concurrency=1 tests/studyWebIpc.test.ts tests/webCapture.test.ts
node --check electron/main.cjs
node --check tests/desktopSecurityVerification.cjs
```

行为回归按领域命名：

- `tests/desktop-security.test.ts`
- `tests/web-view-lifecycle.test.ts`
- `tests/web-ask-and-layout.test.ts`
- `tests/web-video-adapters.test.ts`

完整回归：

```bash
npm test
npm run test:e2e
```

`npm test` 先构建当前源码，避免桌面行为测试读取陈旧 `dist`。Pages 子路径与插件沙箱分别使用 `npm run test:e2e:pages` 和 `npm run test:e2e:plugins`；后者需要有头浏览器环境。

`workspace.e2e.ts` 是一条有共享状态的完整学习旅程，不是独立场景集合。修改局部模块时优先运行对应的独立测试，再运行完整旅程；不要把完整旅程通过等同于真实账号或真实外部网站授权完成。

## 长期维护规则

- 简化以状态所有权、依赖方向和异步顺序为指标，不以文件行数为目标。
- 不为了类型引用导入大型组件实现；优先共享契约。
- 不为了拆文件引入大型 props 包、隐式单例或第二套状态。
- 新 session、队列或控制器必须有明确销毁语义，并检查 StrictMode、快速切换和组件卸载。
- 纯解析器、安全校验和原子写入可以保留领域必要的复杂度，不因行数机械拆分。
- 新增跨层 IPC 必须同步更新契约和不可信发送者拒绝测试。
- 不绕过账号授权与真实外部服务验收门槛。
