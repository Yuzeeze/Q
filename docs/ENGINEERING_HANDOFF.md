# Q 工作台接手评估与交接 · 2026-12-17

## Latest Handoff · ChatGPT 推理档位

精读画布与助手的 ReasoningControl 按当前界面和模型保存临时选择，默认不发送参数。目录声明可选范围时只显示匹配档位，否则明确提示手动尝试。shared/ai.ts 限定 ChatGPT 使用，server/ai.ts 转交 Q3 客户端。重启桌面程序加载新后端。类型检查、生产构建、精读专项和 tests/reasoning.test.ts 通过。测试使用模拟账号和请求，真实套餐能力未测。

## 大型组件第二轮拆分

本轮在 stage-2.3-acceptance 原工作树上继续。下表按换行切分，含末尾空行。行数仅用于定位文件，未实测性能收益。

| 入口 | 拆分前 → 后 | 保留的职责 |
|---|---|---|
| src/features/studio/StudyStudio.tsx | 2231 → 1138 | 课程切换、阅读器与卡片联动、跨面板事件 |
| electron/studyWebManager.cjs | 1950 → 1049 | 原生视图池、生命周期、操作队列、检查点与导航 |
| src/features/home/HomePage.tsx | 1234 → 750 | 首页内容、布局、组件调度 |
| src/features/ai/Assistant.tsx | 1317 → 1208 | 对话和请求流程，记录列表移入 ConversationHistory |

### 修改入口

- **资料和布局**。StudioSidebar 持有标签和搜索状态，收起目录仍保留状态。StudioLibrary 管理授权资料查询、树形目录及展开状态。useStudioLayout 管理场景偏好与视频专注模式，StudioPaneResizer 统一处理键盘和拖动。StudioCanvas 处理平移和空白引导。
- **提问与保存**。StudioConnectionMenu 管理账号轮询和模型选择，StudioTemplateMenu 管理模板。useCardStreams 按卡片管理请求、临时图片和中止。useStudioPersistence 持有保存计时器、序号与写入保护。课程切换仍在 StudyStudio 先提交上一课程的待保存状态，再更新课程标识并中止旧请求。studioDocuments.ts 统一资料标识、引用去重与复习来源，原入口仍导出 StudioDocumentRef 和 studioDocKey。
- **桌面网页**。webFrames.cjs 枚举存活框架并识别分集。webMedia.cjs 负责播放器选择、媒体探测、恢复和跳转。webSelection.cjs 负责原文定位、跨框架划词和清除选择，读取选区后再取最新窗口位置。webCapture.cjs 每个管理器独立持有截图调试器状态，只对池内视图操作。没有更改 IPC 通道和第三方网页授权。
- **首页与助手**。HomeForm.tsx 管理设置表单，WeatherSkyEffects.tsx 负责天气效果。ConversationHistory.tsx 负责历史记录筛选、列表和重命名界面。网络请求、课程归属和本地加密存储方式保持原样。

### 本轮验证

1. 桌面模块拆分后执行 `node --test --test-concurrency=1 tests/stage2*.test.ts`，12 项通过。覆盖视频与 iframe、切页、LRU、截图、选区及来源回跳。
2. 通过类型检查和生产构建。中途执行 `node --test --test-concurrency=1 tests/*.test.ts`，163 项全通过，包含新增的 webCapture.test.ts。该用例验证调试器隔离、池归属及失败清理。
3. 最后拆出画布平移与复习锚点后，单独通过 studioDocuments.test.ts，重建后复跑 StudyStudio 专项。stage2-1-web-studio.test.ts 增加分栏键盘调整、收起与恢复搜索、菜单互斥和实际鼠标平移检查。

4. 最终生产构建通过，仍有分包大小和依赖中 use client 指令警告。运行 `node tests/workspace.e2e.ts` 完整 Edge 流程退出码 0。再执行 `node --test --test-concurrency=1 tests/*.test.ts`，164 项通过，0 失败、0 跳过，耗时约 167 秒。

未改动持久化格式、真实资料或账号。验证使用临时目录和测试数据，未用真实账号发送付费请求。既有未提交工作与新增文件需一起保留。

## 第一轮分阶段重构

以下为重构后的入口。文末保留审查时的行号、成本估算与插件故障记录，定位新代码请按函数名搜索。

| 要改的行为 | 现在先读 | 保留的约束 |
|---|---|---|
| 保存、重试、冲突 | src/services/useWorkspace.ts 的 savedSnapshotRef 和 drain | 保存基线与显示草稿分开，沿用 revision 和原有串行队列 |
| 首页多页布局 | src/features/home/useHomeLayoutDrafts.ts | 按页面保留草稿，保存中或存在工作区草稿时不清理。App 仍合并课程与首页的离开提示 |
| 模型增删与默认选择 | src/features/ai/modelPreferences.ts | 保留 q.ai.customModels.v1、供应商隔离和默认顺序 |
| AI 流式文本 | src/features/ai/readChatStream.ts | 每 50 ms 合并累计文本，最终值取完成事件。两个界面保留各自的 HTTP 错误处理 |
| 网页截图与视频 | src/features/studio/StudioWebPane.tsx 的 resetCropUi、finishCrop | 空闲 → 捕获 → 框选 → 清理。取消时尝试恢复播放，提交时不主动恢复。切页只重置界面，媒体状态仍由主进程管理 |
| 桌面桥接 | electron/preload.cjs → electron/studyWebIpc.cjs → electron/studyWebManager.cjs | 显式注册 15 个调用，每次调用验证当前主框架和来源。事件订阅仍在 preload |
| 网页引文高亮 | electron/webAnchors.cjs | 负责过滤、匹配和绘制。视图池与锚点缓存留在 manager，超时工具在 electron/withTimeout.cjs |
| RSS | server/rssProxy.ts → rssParser.ts，剪藏在 clipArticle.ts | 原入口继续导出原有 API。请求、重定向防护和缓存保留在网络层 |

### 验证与复现

在本工作树执行。桌面与 Edge 测试宜依次运行，避免多个浏览器竞争启动资源。测试使用隔离目录和模拟输入。不要将个人工作区或账号令牌用作测试夹具。

1. `npm run typecheck` 检查类型。使用 `node_modules/.bin/vite.cmd build --emptyOutDir false` 构建并保留已打开页面可能引用的旧资源。
2. `node --test --test-concurrency=1 tests/*.test.ts` 验证保存、授权、桌面、AI 和内容处理。重构前默认并发 156 通过，进程锁和视频加载两例失败，分别复跑通过。重构后串行 162 全通过，包含 tests/chatStream.test.ts 和 tests/studyWebIpc.test.ts 的四个新用例。
3. `node tests/pluginSandbox.e2e.ts` 可独立复现慢加载，Edge 两卡返回 2、3 个节点。隔离 Electron 实例再次返回同样的节点数。
4. `node tests/workspace.e2e.ts` 跑完整学习流程。覆盖首页跨页草稿、写入失败、冲突、资料、插件、RSS 与重启。两次完整通过，其中一次为最终构建独立运行（退出码 0）。另一次与其他测试并发时在服务重启等待处超时，未修改超时或断言。

本轮没有迁移数据、改动工作区格式或切换账号。没有使用真实会员额度验证服务。工作树原有修改与本轮修改共存，交接时需一并保留新增文件。不要整文件回退已有修改。大组件仍有编排职责，审查前的时间估算未经新人实测。

## 先确认运行的是哪一份代码

本次检查的桌面程序来自 Git 工作树 `studystudio_web_learning_space`，分支 `stage-2.3-acceptance`，基线 `40896e5` 加本地未提交改动。另一个目录 `Documents/Q` 停在 `feat/electron-desktop-studio` 的 `e89e517`。两者会显示相似首页。先用 `git worktree list`、`git status -sb` 和桌面进程的入口路径核对。仅检出提交无法还原这次现场。桌面由 electron/main.cjs 启动 Fastify，使用动态回环端口并读取 dist。开发网页的 5173 与桌面实例分开。不要用同一份真实数据并行启动。

## 接手成本

按熟悉 React、TypeScript、Electron 的工程师估计，半天能跑通隔离环境并定位单点 UI，一到两天可独立处理跨层缺陷，约四到七个工作日可解释主要模块、修改保存与桌面流程并设计回归。各档累计，未经新人计时。若要逐一审计外部站点兼容性、账户授权和数据迁移，需另估。主要成本在辨认状态归属、跨进程约束和异步失败顺序。

静态统计口径为目录内 ts、tsx、cjs、css 按换行切分，含空行、注释、内嵌代码。src 120 文件约 3.12 万行，server 33 文件约 1.03 万行，shared 17 文件约 0.39 万行，electron 5 文件约 0.38 万行，tests 28 文件约 1.06 万行。此次抽查关键路径，未逐行审计所有文件。

## 新人按这四条路径读

1. 打开首页。src/main.tsx → src/App.tsx → services 下的 useWorkspaceRoute、useWorkspace → features/home/HomePage.tsx。App 同时持有首页布局草稿、课程布局、资料查看器和撤销操作。先分清当前显示的页面和已保存的工作区。
2. 保存一次修改。src/services/useWorkspace.ts 的 drain 取最新基线并顺序应用变换 → src/services/api.ts → server/app.ts 的 PUT /api/workspace → server/store.ts。对照 shared/workspace.ts 的 Workspace 与 Snapshot。关注 revision 冲突、失败草稿、浏览器临时外观设置。
3. 打开精读网页。src/features/studio/StudioWebPane.tsx → src/platform/adapter.ts → electron/preload.cjs → electron/main.cjs → electron/studyWebManager.cjs。React 负责交互，原生网页视图由主进程持有。先跟一次 freezeFrame，再跟取消截图和恢复显示。
4. 首页插件。src/features/plugins/bundled.ts 定义包 → runPlugin.ts 排队、建立共享 iframe → server/app.ts 提供 /plugin-runtime → server/pluginRunner.ts 桥接一次性 Worker → shared/plugins.ts 校验返回的 view。两张卡片同时失败时先查共享连接。

## 按收益排序的简化建议

| 顺序 | 证据与接手障碍 | 最小改法和验收 |
|---|---|---|
| 1 命名 | src/services/useWorkspace.ts:21–74 出现 current.current。snapshot、draft 和保存基线同时存在。src/services/api.ts 的 WorkspaceSnapshot 又扩展 shared 的 Snapshot。 | 将 ref 改名 savedSnapshotRef，给客户端扩展类型写明仅在浏览器保留的字段。保留串行队列。用连续编辑、第二次保存失败、版本冲突三例证明不丢草稿。 |
| 2 反向依赖 | Assistant.tsx:31–38 为五个模型工具导入 2341 行的 StudyStudio.tsx。两处又分别在 Assistant:128、StudyStudio:225 读取流。onDelta 实际传递累计全文。 | 先把模型读写、合并和默认选择移到 features/ai/modelPreferences.ts，保留存储键。再用相同分片、取消、错误样本比较两套读取器，仅合并相同行为。累计回调叫 onTextSoFar。 |
| 3 状态归属 | StudioWebPane.tsx:170–173 同时维护 cropping、cropBusy、cropCapture、cropBox。:563 的冻结和 :293 的裁剪是两条操作。studyWebManager.cjs 共 2291 行，媒体探测、视图和截图共享生命周期。 | 先列出空闲、取图、框选、清理及切页取消的合法转移。把裁剪资源清理收进同一函数。保留媒体 epoch 防止过期事件写回。用切页、Esc、截图失败后重试验证。 |
| 4 多层转发 | adapter 类型、preload 通道、main 处理器、manager 方法分散。preload 有 17 行涉及 study-web-，改一个名称容易漏层。 | 加一张通道到处理器的契约测试表，校验参数、返回值和不可信发送者拒绝。保留显式 IPC 白名单和主进程身份检查，避免为减少行数引入任意通道代理。 |
| 5 页面职责 | App.tsx 1051 行、49 条行首 import。首页按页面保存 homeDrafts，课程另有 useLayoutDrafts。HomePage.tsx 1234 行。 | 先把首页草稿管理提成 useHomeLayoutDrafts，保留跨页未保存提示在 App。切换两张首页、编辑课程、撤销、刷新分别验收。不要预先统一两类布局的数据结构。 |
| 6 服务职责 | server/rssProxy.ts:1508、1629、1720、1820 同时处理 Atom、RSS、网络抓取与 Markdown 剪藏。文件名只提示网络代理。 | 先单独移动 clipArticleMarkdown 并用固定样本对照输出，再划分解析和请求。保留现有网络检查和重定向约束。 |
| 7 测试依赖 | tests/workspace.e2e.ts 1977 行，约 614 行导入自定义插件，917 行再配置它。后段失败要求理解前面创建的状态。 | 逐步引入独立临时数据与按场景启动的测试，保留一条完整学习旅程。单独运行插件场景应能稳定复现冷启动。 |

先做 1、2 和独立测试，分开提交。涉及状态模型、持久化或安全边界的调整另行评审。以上均为建议，本轮没有实施这些重构。

## 历史记录 · 插件故障修复

本轮修复首页“今日学习脉搏”和“护眼与饮水节律”。在独立用户目录与数据目录的 Electron 中，主页面完成后发起的沙箱加载约 3.1 秒，超过旧版从创建 iframe 起算的 3 秒。src/features/plugins/runPlugin.ts 改为加载最多 15 秒，load 后另计 3 秒握手。加载超时与握手失败分别提示。原有来源检查、沙箱权限和插件执行时限保留。server/pluginRunner.ts 已有他人修改，本轮未编辑。

- 通过。npm run typecheck、Vite 生产构建（保留旧资源）、node tests/pluginSandbox.e2e.ts。Edge 回归人为延迟 3500 ms，断言两插件只加载一次沙箱且均有内容。
- 通过。独立 Electron 实例加载本轮打包的运行器和两份真实内置插件，空设置、空状态下分别返回 2、3 个视图节点。运行中的桌面服务返回的首页与新 dist/index.html 一致。
- 未测。用户原窗口刷新后的实际布局、完整工作区端到端套件及全部单测。未操作用户真实学习记录。下一步先保存未完成编辑，再刷新桌面首页检查两张卡片。若仍失败，按加载、握手、执行三阶段分别定位。
