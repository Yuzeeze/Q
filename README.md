<p align="center">
  <img src="docs/images/q.png" width="68" alt="Q">
</p>

<h1 align="center">Q · 个人学习工作台</h1>

<p align="center">从首页接着上次的课，在原文旁提问，复习时回到那一页或那一秒。</p>

<p align="center">
  <a href="#学习首页">学习首页</a> ·
  <a href="#画布演示">画布演示</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/GUIDE.md">使用指南</a> ·
  <a href="docs/DEVELOPMENT.md">开发指南</a> ·
  <a href="docs/ENGINEERING.md">架构</a> ·
  <a href="docs/PLUGIN_SDK.md">插件 SDK</a>
</p>

Q 是一款面向 Windows 11 的本地学习工具。把一门课的 PDF、Markdown 笔记和课程视频放在一起，边读边写便签，或把问题交给 AI。笔记和教材可以留在原来的文件夹里。可以导入obsidian仓库并直接跳转。

## 学习首页

[![Q 学习首页，左侧为课程树，右侧为欢迎横幅、继续学习入口和年度打卡热力图](docs/images/home.png)](docs/images/home.png)

<p align="center"><sub>桌面版实拍 · 半透明卡片叠在浅色渐变上，深绿色标出当前课程与打卡记录。点击图片查看原图。</sub></p>

**接着上次的课。** 左侧课程树保留了「数学基础 → 线性代数 → NJU 线性代数」的层级。第二天打开 Q，点欢迎横幅里的「继续学习」就能直接回到这门课。

**从一年看到一天。** 热力图用颜色深浅表示每天完成的习惯数量。可以在近 7 天、近 30 天和近一年之间切换，点开某一天补记打卡，或写下当天学到了什么。

**按自己的节奏排版。** 在「编辑首页」里拖动卡片、调整宽度。备考时可以把倒计时和任务看板放到最上面，平时则让最近笔记和番茄钟并排。移出卡片后，已有的打卡和计时记录仍会保留。

## 快速开始

需要 **Node.js 24 或更高版本**、npm 和仓库读取权限。在 PowerShell 中运行以下命令启动桌面版。已有源码时，直接在项目根目录执行最后两行。

```powershell
git clone https://github.com/Yuzeeze/Q.git
cd Q
npm.cmd ci
npm.cmd run desktop
```

如果只看本地文档，也可以用 `npm.cmd start` 启动浏览器版，打开 [127.0.0.1:5173](http://127.0.0.1:5173/)。切换版本前先退出当前实例，同一数据目录一次只能由一个实例写入。

## 画布演示

[![Q 桌面版精读画布，左侧为章节目录，中间是特征值与特征向量，右侧展开谱定理问答](docs/images/studio.png)](docs/images/studio.png)

<p align="center"><sub>线性代数 · 第六章　｜　左侧切换章节，中间读教材，右侧对照问答。点击图片查看原图。</sub></p>

读到特征向量时，想回顾实对称矩阵为什么可以正交对角化？展开右侧的「谱定理」卡片，放大查看证明思路，再点「返回画布」。原文仍停在刚才读到的位置。

![展开谱定理卡片，放大阅读后回到原文旁](docs/images/study.gif)

<sub>Q 桌面版实录  [查看静态画面](docs/images/studio.png)</sub>

<details>
<summary>查看课程页 · 一门课的教材、笔记、视频和试题</summary>

[![NJU 线性代数课程页，教材、笔记、课程入口和试题汇总分成四张卡片](docs/images/course.png)](docs/images/course.png)

</details>

## 第一次精读

首次启动时，打开「线性代数 → 课程资源 → 示例笔记」。下面三步无需配置 AI。

1. **找到原文**　点击「精读画布」，在「向量与矩阵」下选中「复习线性变换」。
2. **留下问题**　选择「复习」保存摘录。看到下方的 `Ax=b` 时，可以在旁边写一张便签，记下「什么样的 b 能让方程有解？」
3. **回到原处**　按 `Ctrl+K` 打开「复习与错题库」，搜索「线性变换」，从记录跳回笔记原文。

连接 AI 后，还可以在自己的 PDF 里框选推导过程，问「从第二行到第三行用了什么条件？」回答会留在课程的问答卡片里，方便继续追问。

| 学习材料 | 在 Q 里可以做什么 |
| --- | --- |
| PDF 教材 | 跨页选文、框选图表、恢复阅读页码 |
| Markdown 笔记 | 编辑原文、预览公式、对比外部修改 |
| 课程网页与视频 | 在桌面版中截取画面，按来源和时间戳回看 |

## 数据与隐私

工作台默认把课程和进度写入本机 `data/`。通过「设置 → 资料文件夹」授权读取自己的资料，编辑原笔记需要另行开启写入权限。换电脑时请同时备份工作台配置和原始资料，详见[备份与恢复](docs/GUIDE.md#备份与恢复)。

AI 为可选功能。发送提问时，所选文本、图片和相关上下文会交给当前服务商处理。支持 ChatGPT、DeepSeek 和 Gemini，使用前请查看[连接与使用说明](docs/GUIDE.md#精读画布)及 [ChatGPT 组件许可说明](vendor/siwc.md)。

## 参与开发

前端使用 React 与 TypeScript，本地服务使用 Fastify，桌面端由 Electron 承载。可从[源码导航](docs/DEVELOPMENT.md#源码导航)了解各模块职责，或直接查看[测试命令](docs/DEVELOPMENT.md#验证)、[性能测量](docs/PERFORMANCE.md)和[开发记录](docs/TASKS.md)。
