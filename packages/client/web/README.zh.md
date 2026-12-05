---
description: "面向用户与维护者的 web GUI 启动内核说明：客户端插件树的两阶段启动、无框架启动页与共享模块表，用于组合或排查浏览器应用。"
kind: "package-library"
---

# @deepseek-ai/dsh-client-web

[English](README.md) | 中文

## 概述

`dsh-client-web` 根据 Host 提供的启动图启动 web GUI。图中存在的必需插件及其服务依赖全部激活后 UI 即挂载，其他插件继续在后台激活。可选插件失败会显示在控制台和插件诊断中。无框架启动页让必需插件的失败保持可见，而不是白屏。本包还定义共享模块表（`PLATFORM_MODULES`），每个动态 bundle 都依据它解析 external。模型永远看不到本包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

组装浏览器应用时使用它：`apps/web` 的 Vite 入口对挂载点运行 `new AppWebEntry(container).run()`，启动页会在激活过程中向用户展示进度。普通浏览器调用方不传任何选项。默认使用预注入的页面传输，除非提供 `seams` 覆盖：当 `globalThis.__DSH_TRANSPORT__` 携带 `loadBundle` 时，模块阶段将其采纳为 bundle 传输，`immediately` 层级仍通过该载体预取；携带 `resolveAsset` 时，模块阶段将其采纳为解析器，把每个 `require.asset` 包资源引用映射为页面可加载的 URL；而显式 `seams` 仍然优先（例如外部 `<script>` 执行无法到达页面上下文的 jsdom 测试）。

静态应用页面在入口运行前安装 `__DSH_BOOT_READY__`。`run()` 等待期间会立即显示启动页；页面所有者通过 `applyIndexInjections`应用 Host 注入项，并在所有脚本完成后兑现延迟对象。延迟对象拒绝时显示启动失败；若调用方提供 `run(onFailure)`，则由外部呈现错误并保留加载页。Desktop 使用该回调请求原生恢复。Desktop 与 WebWorker 共享注入解释器；服务端 `tapIndex` HTML 转换仅适用于服务端提供的文档。

外壳基础样式会在移动浏览器旋转或展开屏幕时保持页面设定的字号，浏览器缩放和外观字号设置仍可使用。它还会在支持的浏览器中为普通内容自动添加中西文间距。语义化代码以及终端、diff、读取和搜索输出容器会保留源码中的原始间距和列对齐；不支持 `text-autospace` 的浏览器会忽略这两项声明。

外壳打包 React、Cordis、Zod、TanStack Virtual、自身的启动代码，以及静态客户端库 `client-store`，后者的 ESM 为最终 Web 构建保留其 Zustand 和 Immer import。`ui-slots`、`ui-primitives`、`ui-dockkit`（包括 `ui-primitives` 中的 Markdown、KaTeX 和 Shiki）以 `immediately` 动态插件 row 加载，它们的字体和语言 chunk 是这些 row 的包资源与 chunk。

### 启动过程是怎样的

启动分两个阶段：模块阶段接纳 parser 已加载的 bootstrap 批次，从 Host 提供的启动图构建模块系统，并通过只执行一次的共享 application 批次 URL 预取 `immediately` 层级。插件阶段启动图中的每个 entry，优先处理必需包及其声明的依赖闭包。必需 entry 激活后，内核将带标记的启动 DOM 交给 UI 渲染器；无关 entry 继续激活，之后仍可添加 UI。`run()` 在完整初始名册稳定后才兑现，因此需要所有初始注册均已完成的调用方仍可等待其返回。

### 启动页

启动页只使用原生 DOM 与本地 CSS，因此 bundle 与插件激活失败保持可见：它显示一个 spinner 节点，其 CSS 圆弧随 entry 激活而增长。spinner 及其动画相位会一直保留，直到应用替换启动页。达到必需项就绪之前，已确定的必需插件导入或激活失败会立即报告；完整初始名册审计还会诊断缺失服务。可选失败会输出一条控制台警告，并在初始名册稳定后显示在插件页面中，不会阻止应用启动。如果该初始审计发现必需 entry 未激活，内核会释放应用挂载并恢复启动页以报告失败。控制台保留原始导入错误。

<a id="the-shared-module-table"></a>
### 共享模块表

`PLATFORM_MODULES`（位于 `src/platform.ts`）列出每个动态 bundle 默认留给模块表的说明符——外壳预置的 React、Cordis、Zod（`zod`）、TanStack Virtual（`@tanstack/react-virtual`）和静态客户端库 `client/store`，以及由各自 `immediately` row 应答其名字的 `ui-slots`、`ui-primitives`、`ui-dockkit`——并与 `PRELOADED_CLIENT_EXTERNALS`（parser 预载的运行时行）一起定义每个动态 bundle 解析所依据的隐式 external 基座。`dsh.client.external` 只添加基座之外的精确请求；参见[共享模块与模块图](../AGENTS.md#shared-modules-and-the-module-graph)。

同一页面中的内置浏览器插件和已安装的浏览器插件获得相同的模块实例。外壳提供本包 `package.json` 声明的依赖版本，模块表不会为每个插件协商版本。使用这些模块的外部插件必须以提供所需模块标识符和 API 的宿主为目标，并在构建客户端 bundle 时将相应导入保留为 external。内联依赖仍归各自 bundle 私有；Host 代码与 Worker 单独解析其依赖。

工作区静态库 `client-store` 交付普通 ESM 的 `lib/index.js`，只多一个导出 `__$dsh_client_module_manifest`。外壳登记这份 manifest；其 factory 返回库自身的导出，不含 manifest，因此经模块加载器的业务 import 与原生 import 取得相同的值。`ui-slots`、`ui-primitives`、`ui-dockkit` 各是 Web 组合中的 `immediately` row，其 `lib/client.js` 以包名登记模块，因此按这个名字 require 的 bundle 取得该 row 的导出；`seed.ts` 只登记外壳预置的模块。`clientShell()` 将本启动包构建为普通 ESM，因此启动代码与加载页 CSS 不依赖模块 renderer。

### 配置

本包自身不接受任何插件配置；生成的[配置目录](../../../docs/config-catalog.zh.md)列出仓库中每个插件配置以供对照。

-----

<a id="understand-the-implementation"></a>
## 理解实现

菜单采用共享 `MenuSurface` 材质，包括用于背景模糊的 macOS 底层；自定义内容遵循[菜单规则](../../../docs/web-styling.zh.md#component-rules)。

在 macOS 上，原生窗口区域使用元素完整矩形，不考虑 overflow 裁剪。Shell 重置继承的区域，并将控件的自动排除限制在 `data-window-drag` 行或显式 `data-window-drag-controls` 范围内。范围外的滚动内容不会获得自动排除。不含嵌套拖动行的交互视口使用 `data-window-drag-exclude`，仅排除自身矩形；覆盖浮层和含自有拖动行的容器单独声明区域。Body portal 必须具有实际矩形，否则需在可见内容上显式声明排除。

<details>
<summary>实现细节——点击展开</summary>

本节解释启动内核的构建方式；可观察行为已在[使用本包](#use-this-package)中说明。

### 设计理念

内核拥有模块系统、Cordis Loader 与启动页。Graph、批次 preload 与 loader facade 归 Host 所有，因此 `AppWebEntry` 永不感知 bootstrap 包 id，也不解析协议格式（wire format）。必需 entry 的就绪状态决定何时交接渲染器；完整名册审计仍归同一个初始条目操作所有。

### 两阶段启动

`run()` 调用 Host 安装的 `window.__ModuleLoader__.create({ boot, staticModules, ...seams })`；facade 接纳 parser 已加载的 bootstrap 批次后返回构造好的模块系统与已解析 manifest（元数据清单）。模块阶段预取 `immediately` 层级。插件阶段挂载 Loader、把 `loader.internal` 赋为 `modules`，并启动图中的每个 entry。必需包和 immediate 包，以及它们的包级 `inject` 与 `external` 元数据的传递闭包，会优先调度。元数据决定导入优先级；Cordis 服务注入仍是激活依据，包括元数据边未列出的服务提供方。

`startClient()` 暴露两个 Promise。`ready` 在 [`src/boot-client.ts`](src/boot-client.ts) 的必需名单中所有实际存在的 entry 均激活后兑现。缺席的名称不产生影响；不含任何名单内名称的自定义名册仍等待完整名册。`settled` 等待每个初始导入及激活完成，再应用 [Host 启动严格性](../../../.agents/notes/implemented/architecture/2026-09-09-consumer-owned-startup-strictness.zh.md)：必需 entry 未激活时以聚合报告拒绝，可选 entry 未激活时输出一条警告。必需 entry 等待的服务不可用时仍属于致命失败，即使提供方本身是可选插件。没有 fiber 的 entry 按导入失败报告。面向完整名册的 `bootClient()` 包装保留测试载体原有的先审计、后返回行为。

初始审计在 Client Modules 的串行条目操作内运行，先于可能改变插件树的排队图更新和热替换。具有独立作用域的渲染器挂载保留 HMR（热模块替换）期间由服务驱动的重新挂载。重复调用 `run()` 共用一次启动；释放会取消就绪等待、防止延迟挂载，并等待其拥有的条目及传输工作结束。若在 Host 注入完成前关闭，则不等待该外部注入 Promise。

浏览器 User Timing 条目 `dsh:client-required-ready` 和 `dsh:client-settled` 分别记录从 `run()` 到两个时点的耗时。它们衡量插件就绪与稳定时间，不代表绘制或交互延迟。

### 启动页机制

启动页是原生 DOM 加本地 CSS，其回退字体与颜色匹配加载期间到达的主题 token。`internal/status` 事件在必需项就绪前驱动一个 spinner 节点。条目失败只有通过必需项策略才会进入启动页。hydrate 会保留该节点与动画相位直到应用提交，`fail()` 渲染抛出的原因。React 挂载、slot 渲染与应用组装位于 `ui-renderer`；`ui-layout` 拥有组装后的浏览器标题投影。

启动内核把清单条目创建交给 Client Modules，使启动后的动态图同步继续持有相同的条目身份。初始及后续页面本地失败均显示在插件页面顶部的同步提示中；只有初始必需项失败才会拒绝启动。

启动 DOM 在应用内容替换它之前保留 `data-dsh-boot` 标记；启动失败以该 DOM 内的 alert 报告。Web 入口遮罩观察这些状态，在插件加载期间保留慢启动场景，并在失败时立即让出错误报告。遮罩仅作装饰，对辅助技术隐藏；启动页保留其可访问内容。遮罩的唯一文字是耗时，使用浏览器默认数字 locale 格式化，并附 SI 符号 `s`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 库入口：`AppWebEntry`、`getStaticModules`、平台表 |
| [`src/boot.ts`](src/boot.ts) | `AppWebEntry`：模块阶段、启动页、immediately 层级预取、具有作用域的渲染器交接、计时与释放 |
| [`src/boot-client.ts`](src/boot-client.ts) | `startClient` / `bootClient` / `assertEntriesActive`：Loader 所有权、必需项就绪、完整激活审计 |
| [`src/mount.ts`](src/mount.ts) | `mountClient`：经 `uiRenderer` 依赖 fiber 完成渲染器交接 |
| [`src/boot-page.ts`](src/boot-page.ts) | 无框架启动页：spinner、逐 entry 状态、失败渲染 |
| [`src/platform.ts`](src/platform.ts) | `PLATFORM_MODULES` / `PRELOADED_CLIENT_EXTERNALS`：隐式 external 基座 |
| [`src/seed.ts`](src/seed.ts) | 启动时交给 loader 的静态模块表：外壳预置的 `PLATFORM_MODULES` 条目 |
| [`src/window-drag/regions.ts`](src/window-drag/regions.ts) | darwin app-region 组合模型，以及 `base.css` 减除的交互元素选择器 |
| [`src/base.css`](src/base.css) | 页面基础样式与原生窗口拖拽区域；inert 子树不参与拖拽区域计算 |
| [`src/window-drag/recall.ts`](src/window-drag/recall.ts) | 外壳唯一的窗口拖拽矩形 watcher（electron/electron#32341）：逐帧测量被打标行，并在它们移动期间脉冲 recall 标记 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当启动约定不够用时阅读以下页面：它所启动的模块系统、挂载应用的渲染器，以及基座背后的客户端编写规则。

- [客户端模块系统](../modules/README.zh.md)——本内核消费的惰性模块表与启动图。
- [UI 渲染器](../ui-renderer/README.zh.md)——接收挂载点并把 slot 数据绑定到 React。
- [客户端模块子系统](../../../docs/subsystems/client-modules.zh.md)——web 插件表、启动图协议与 bundle 路由。
- [客户端编写规则](../AGENTS.md#shared-modules-and-the-module-graph)——共享模块基座与 `dsh.client.external` 语义。
- [客户端组地图](../README.zh.md)——本包所属的浏览器半侧。

-----

<a id="model-experience"></a>
## 模型体验

无。启动内核属于浏览器侧 UI 插件层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明启动内核不支持什么。它们是当前包约束，不是任务积压。

- **后台激活仍会请求完整名册**——每个初始插件都会被导入，共享 application 批次也可能同时包含必需包和可选包。必需项提前就绪并不提供逐 entry 按需加载，也不减少下载字节；可选区域可能在应用首次挂载后才出现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
