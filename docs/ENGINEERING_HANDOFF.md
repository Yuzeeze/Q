# Q 工作台工程交接

更新：2026-12-20。本文只描述当前代码和仍然有效的约束；历史实现过程由 Git 保存。

## 当前事实来源

- 实际桌面代码位于 `studystudio_web_learning_space` worktree，分支 `stage-2.3-acceptance`。
- 架构清理前的完整现场保存在本地提交 `6b37216`。不要用主检出或其他 worktree 判断当前行为。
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
node --test --test-concurrency=1 tests/*.test.ts
node tests/workspace.e2e.ts
```

`workspace.e2e.ts` 是一条有共享状态的完整学习旅程，不是独立场景集合。修改局部模块时优先运行对应的独立测试，再运行完整旅程；不要把完整旅程通过等同于真实账号或真实外部网站授权完成。

## 本次架构清理验收

- 目标 worktree 的 `npm run build` 退出码 0，包含类型检查和 Vite 生产构建。
- 155 项非 GUI 测试通过；21 项桌面/浏览器行为测试通过。CDP 截图回退首次失败，单独复跑通过，仍按时序波动观察。
- `node tests/workspace.e2e.ts` 退出码 0。
- 真实生产首页、精读画布打开与返回正常；未对真实数据执行保存故障注入。
- 最终生产启动时 360 已重新运行，启动仍为 16728 ms。稳定低于 3 秒仍是未解决的环境目标，详见 `PERFORMANCE.md`。

## 长期维护规则

- 简化以状态所有权、依赖方向和异步顺序为指标，不以文件行数为目标。
- 不为了类型引用导入大型组件实现；优先共享契约。
- 不为了拆文件引入大型 props 包、隐式单例或第二套状态。
- 新 session、队列或控制器必须有明确销毁语义，并检查 StrictMode、快速切换和组件卸载。
- 纯解析器、安全校验和原子写入可以保留领域必要的复杂度，不因行数机械拆分。
- 新增跨层 IPC 必须同步更新契约和不可信发送者拒绝测试。
- 不越过 Stage 2.3 已定义的账号授权与真实外部服务验收门槛。
