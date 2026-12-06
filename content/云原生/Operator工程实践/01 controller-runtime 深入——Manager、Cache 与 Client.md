---
title: "01 controller-runtime 深入——Manager、Cache 与 Client"
date: 2026-12-01
tags: [Kubernetes, 云原生, 软件架构, 运维]
keywords: [controller-runtime, Manager, Informer Cache, LeaderElection, 字段索引, APIReader, status subresource, 乐观并发]
aliases: []
---

# 01 controller-runtime 深入——Manager、Cache 与 Client

**摘要：**

用 kubebuilder 起一个 Operator，`main.go` 只有四十几行，跑起来能创建、能协调、能删干净，于是很多人就此认为框架已经把工程问题解决了。真正上生产之后出问题的位置高度集中：要么是大集群上控制器的内存随对象数一起涨到 OOM，要么是两个副本同时协调同一个 CR，要么是协调里读到旧对象做了错误判断，要么是错误处理退避到十几分钟之后再也等不到下一次重试。这四类现象分别指向 controller-runtime 的三个核心抽象——Manager、Cache、Client——以及它们与 Reconcile 返回值之间的约定。本篇把三者拆开，先讲各自实际在做什么，再讲哪些行为与直觉相反：Cache 缓存的是某个类型的全集而不是你的关心子集；Client 的读默认走本地缓存而写直连 API Server，于是同一个对象在两条路径上可能不是同一个版本；`Reconcile` 返回 error 与返回 `RequeueAfter` 走的不是同一条重试通道，混用会让重试节奏彻底失控。全篇给出一套可以照着判断的判据：什么时候必须收窄缓存，什么时候必须建索引，什么时候必须绕过缓存直读，什么时候必须用 Patch 而不是 Update。

> [!info] 本列的定位
> Operator 是什么、CRD 有哪些基础字段、控制器的 For/Owns/Watches 事件源怎么组织，属于机制总览，见 [[12 CRD 与 Operator 模式：自定义控制器与扩展 K8s]]；Operator 这种模式在什么场景下值得引入、质量如何判定，见 [[06 Operator 模式与自定义控制器]]。本列不重讲这两块，只处理"把一个能跑通的控制循环做成能上生产、能被人运维的 Operator"这一步里的工程细节——幂等、条件、finalizer、多版本、测试、可观测。本篇是全列的地基，只讲框架层三个抽象的真实行为。

---

## 第 1 章 三个抽象，三条反直觉

### 1.1 框架替你做了什么

脚手架生成的 `main.go` 里，真正被显式写出来的只有几行：构造 Manager、把 Reconciler 挂到某个主资源上、`mgr.Start`。其余全部是默认行为。默认行为的好处是四十行代码就能跑起来一个控制器，代价是这四十行背后替你做了大量决定，而这些决定没有一条是以"你将来会在大集群上跑"为前提的。

三个抽象的分工并不复杂：Manager 管进程内的生命周期与共享依赖，Cache 管一份**按类型缓存的集群副本**，Client 管读写接口。复杂的是三者在边界上的行为，尤其是当你的规模、副本数、一致性要求超出默认假设的时候。

| 抽象 | 字面上的职责 | 实际行为 | 容易反直觉的地方 |
| :--- | :--- | :--- | :--- |
| Manager | 启动控制器 | 进程内所有长生命周期组件的编排器：Cache、Client、控制器、指标、健康检查、Webhook、Leader 选举 | 它替你决定的顺序、并发与退出节奏，几乎都不需要你确认 |
| Cache | 本地缓存 | 按 GVK 建立 informer，List 整个集群该类型的全部对象并持续 Watch | 缓存粒度是"类型全集"，不是"Reconcile 关心的那几条" |
| Client | 读写对象 | 读默认走 Cache，写直连 API Server | 读与写不是同一个事实源，两者之间存在时间差 |

controller-runtime 把三者组合起来的方式，是让 Manager 在创建时就构建好 Cache 与 Client，把 Client 的读指向 Cache，写则保留独立通道。这个结构决定了后面所有讨论：缓存收窄是进程级的决定，读一致性是读路径的属性，写冲突是 ResourceVersion 的事。

### 1.2 默认值是给小集群和单副本准备的

把常用默认值列出来，就能看出框架的隐含假设。**默认值面向小集群和单副本**，这些值单独看都合理，组合起来则明确指向开发与演示环境。

| 配置项 | 默认值 | 隐含假设 | 在什么情况下失效 |
| :--- | :--- | :--- | :--- |
| `LeaderElection` | 关闭 | 只有一个副本 | 副本数大于 1 且协调有写副作用 |
| `MaxConcurrentReconciles` | 1 | 单对象协调很快，队列不会积压 | 协调里有一次几百毫秒的外部调用或大量 List |
| Cache 范围 | 全集群全类型 | 集群规模不大，或控制器只碰少数类型 | 节点、Pod、Event 这类高频海量对象 |
| `CacheSyncTimeout` | 2 分钟 | 缓存能在两分钟内同步完 | 大集群首次 List 慢，或网络抖动 |
| `SyncPeriod` | 10 小时（带 10% 抖动） | 定时全量重放只为兜底 | 把 SyncPeriod 当成轮询周期来用 |
| `GracefulShutdownTimeout` | 30 秒 | 协调可以随时中断 | 协调里有不可中断的外部操作 |
| `Result.Requeue` | 可用但已废弃 | 无 | 想用它做"立即重试"（应改用 `RequeueAfter` 与 error） |

其中 `Result.Requeue` 的废弃值得单独说一句。框架在字段注释里写得很直白：它用工作队列的限速器做重入队，而这个限速器的设计目的是控制错误重试，不是控制业务节奏，于是"立即重入队"实际上变成了一次指数退避的重入队，语义与字面不符。较新版本已把它标记为废弃，正确做法只剩两条——要么返回 `RequeueAfter` 表达精确时间，要么返回 error 表达失败重试。

### 1.3 贯穿全篇的样本

后面每一章都回到同一个样本上，避免讨论悬空。设想一个 GPU 池 Operator，对外提供一个 `GPUNodePool` 自定义资源，用户在其中声明"在哪些节点上、按什么策略分配多少张卡"。控制器要做的事：

- 监听自己的 `GPUNodePool`，以及节点对象（节点上有没有 GPU、是不是可分配状态）；
- 监听带特定标签的 Pod，判断哪些 Pod 正在占用卡；
- 通过一个外部设备管理组件（以 ConfigMap 或它自己的 CR 交互）落实分配；
- 每隔一段时间对一次账，因为节点状态与外部组件状态都可能被绕过控制器改掉。

这个样本里同时存在大规模对象（节点、Pod）、需要收窄的缓存（只关心带标签的 Pod）、外部副作用（设备分配）、以及需要定时触发的协调（对账）。Manager、Cache、Client 三个抽象在这四条线上都会暴露行为边界。

---

## 第 2 章 Manager：进程内的生命周期编排器

### 2.1 三件事与两个附赠品

通常把 Manager 的职责概括成三件事：启动并管理控制器、提供共享缓存、提供 Client。这三件都成立，但都容易被理解得太窄。

启动并管理控制器，指的是控制器本身也是被 Manager 当作一个可运行组件（Runnable）来启动的。`ctrl.NewControllerManagedBy(mgr).For(...).Complete(...)` 这一步并没有立刻开始协调，它只是把一个控制器对象注册进 Manager 的组件列表；真正的 worker 协程要等 `mgr.Start` 之后才起来，而且默认还要等 Leader 选举结束、等缓存同步完成。

提供共享缓存，关键在"共享"两个字。一个进程里所有控制器共用同一批 informer 实例，同一个 `Pod` 类型只会有一份 List-Watch 和一份内存副本。这条设计节省了 API Server 的请求量和进程内存，但它同时意味着**收窄是全局决定**：控制器的 A 想按标签收窄 Pod 缓存，控制器 B 如果依赖全量 Pod 做事，B 就会读不到被过滤掉的对象，而且读不到的表现是 `NotFound`，不是"看到一个被过滤的列表"。

提供 Client，指的是 `mgr.GetClient()` 返回的那个 Client。它的读走缓存，写直连 API Server。同一个进程里还有另外两个读入口：`mgr.GetCache()` 直接拿缓存读，`mgr.GetAPIReader()` 拿一个完全绕过缓存的读客户端。三者的差别会在第 4、5 章展开。

两个常被忽略的附赠品是 Leader 选举和指标/健康检查/Webhook 服务的生命周期。后者看起来属于基础设施，实际上 Manager 会把这些 HTTP 服务作为非 Leader 组件在所有副本上启动——这一点在理解 Leader 选举时会用到：只有控制器受选举约束，指标端口和 Webhook 端口不受。

### 2.2 mgr.Start 的启动顺序

`mgr.Start(ctx)` 是阻塞调用，直到 ctx 被取消或内部组件报错才返回。它内部的顺序大致如下。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    A["mgr.Start(ctx)"] --> B["初始化内部 ctx<br/>Cache 与 APIReader 已就绪"]
    B --> C["启动 Cache<br/>各 informer 开始 List-Watch"]
    C --> D{"是否开启 LeaderElection"}
    D -- 是 --> E["竞争 Lease<br/>只有 Leader 继续"]
    D -- 否 --> F["启动 Controllers<br/>等缓存同步后开 worker"]
    E --> F
    F --> G["启动非 Leader 组件<br/>Metrics / Healthz / Webhook"]
    G --> H["阻塞等待 ctx.Done()"]
    H --> I["优雅退出<br/>默认等 30s"]
```

这个顺序里有两个细节值得记住。

其一，Controller 启动前必须等它依赖的事件源完成首次同步，超时时间由 Controller 的 `CacheSyncTimeout` 控制，默认 2 分钟。超过就返回错误，`Start` 随之返回，进程按错误退出。大集群上第一次把某个海量类型拉进缓存时，两分钟并不宽裕，这个值不是装饰品。

其二，退出阶段有一个默认 30 秒的优雅期，也就是 `GracefulShutdownTimeout`。框架的字段注释里写了一句容易被忽略的话：Leader 选举的租约丢失时，优雅关闭会被跳过——因为此时已经不能保证自己是唯一写入者，继续从容退出反而危险，直接停下更安全。

### 2.3 Runnable 的注册与等待语义

`mgr.Add(runnable)` 接受任意实现了 `Start(context.Context) error` 的组件。契约只有一条：**Start 必须阻塞到退出**，不能启动一个 goroutine 就返回。违反它的人不少，返回太早时 Manager 会认为该组件已经结束，整个进程可能因此进入退出流程。返回太早，Manager 会认为该组件已经结束，整个进程可能因此进入退出流程。

组件要不要在 Leader 上运行，由它是否实现 `LeaderElectionRunnable`（`NeedLeaderElection() bool`）决定。控制器的默认答案是"要"，因为协调有写副作用；Webhook、指标、健康检查的默认答案是"不要"，因为所有副本都应该能服务请求。自己写的 Runnable 如果不实现这个接口，会被当作非 Leader 组件，在所有副本上跑——一个"清理外部资源"的 Runnable 如果在所有副本上都跑，就回到了不开选举的那个坑里。

顺序依赖是另一个容易出错的地方。框架保证了缓存先于控制器启动，也保证了控制器在缓存同步后才开始处理队列，但它不保证你自定义的几个 Runnable 之间的启动顺序。如果一个 Runnable 依赖某个索引已经建好，正确做法不是祈祷顺序，而是在 `SetupWithManager` 阶段把索引建好（索引注册本身是同步的），或者在 Runnable 里自己做一次显式等待。

### 2.4 SetupSignalHandler 与 ctx 的传递链

`ctrl.SetupSignalHandler()` 是脚手架里最容易被当成仪式的一行。它做三件事：注册 SIGTERM 与 SIGINT，收到第一个信号时取消返回的 ctx，收到第二个信号时直接 `os.Exit(1)`。另外它会关闭一个包级 channel，所以同一个进程里调用两次会 panic——这算是一种保护，防止多个组件各自注册信号处理器导致行为不可预期。

取消信号沿着这条链往下传：`mgr.Start(ctx)` 的 ctx 派生出 Manager 的内部 ctx，内部 ctx 传给每个 Controller 的 `Start`，再传给每一个 `Reconcile` 的 ctx。换句话说，`Reconcile` 拿到的 ctx 会在收到 SIGTERM 时被取消，也会在 Leader 租约丢失时被取消。

为什么控制器必须响应这个取消，理由不在"优雅"这种审美层面，而在两件事上。

第一件事是时间预算。Pod 终止时 kubelet 给的宽限期由 `terminationGracePeriodSeconds` 决定，默认 30 秒；Manager 的优雅关闭默认也是 30 秒。两个数字相等意味着：收到 SIGTERM 的那一刻开始倒计时，Manager 打算从容地等 30 秒，而 kubelet 也在 30 秒时发 SIGKILL。任何在协调里不检查 ctx 的逻辑，最终都会在最后一刻被强杀，半完成状态留在集群里——最常见的就是 finalizer 已经加上、外部资源已经创建，但 status 没来得及写。

第二件事是写操作的非法性。Client 的写请求都带 ctx，ctx 已取消时请求不会发出或立即失败。也就是说，"不响应取消"并不能让写操作完成得更可靠，它只是把失败从"明确的错误"变成"进程被杀"。协调逻辑里凡是长循环、多步外部调用，都应在每步之间检查 `ctx.Err()`，把未完成的状态显式记录下来，让下一次协调可以从头再来——这正是水平触发（level-based）协调的价值：它假设每一轮都可能从任意中间状态重新开始。

这个值与宽限期怎么配，需要一起看。

| 配置 | 调大的代价 | 调小的代价 | 建议 |
| :--- | :--- | :--- | :--- |
| `terminationGracePeriodSeconds`（Pod 侧） | 滚动更新变慢，驱逐时占用节点时间长 | 协调被强杀，留下半完成状态 | 应大于等于优雅关闭时长，留出几秒余量 |
| `GracefulShutdownTimeout`（Manager 侧） | 退出变慢，滚动更新期间副本数不足 | 正在执行的协调被截断 | 按单个协调的最长耗时设定，通常 10 至 60 秒 |

合理的做法是让 Pod 宽限期比 Manager 的优雅关闭时长多出 5 至 10 秒，给进程留下真正退出的时间；**两个默认值相等是错的**，它把 Manager 的等待与 kubelet 的强杀安排在同一刻发生。

### 2.5 LeaderElection 的启用判据

判据可以写得很短：**多副本就必须开选举**，前提是协调有写副作用或外部副作用。反过来，单副本部署不需要开；协调纯只读的控制器也不需要开，因为不存在双写问题。

在多副本场景下不开选举，后果不是"性能变差"，而是两个写入者同时执行同一段协调逻辑。以 GPU 池样本为例，两个副本可能同时判定"这个节点还需要分配 4 张卡"，然后各自去调外部设备组件；一边成功一边冲突，冲突的一方重新入队重试，重试时又看到新状态，于是 status 在两个副本之间来回覆盖。表面上系统还在推进，实际上每一次外部调用都可能被重复执行一次，直到计费或配额报表暴露问题。

选举本身用的是 `coordination.k8s.io/v1` 的 Lease 对象，核心字段是 `holderIdentity`、`renewTime`、`leaseDurationSeconds`。Leader 周期性把 `renewTime` 改成当前时间；其他副本读 Lease，发现 `renewTime + leaseDurationSeconds` 已经过去，就尝试用乐观并发去抢同一个 Lease，只有写成功的那一个成为新 Leader。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant L as Leader
    participant A as API Server
    participant C as 候选副本
    L->>A: 每 RetryPeriod 续约 renewTime
    A-->>L: 更新成功
    Note over L: 进程挂起或网络中断
    Note over C: 发现 renewTime 已超 LeaseDuration
    C->>A: 携旧 resourceVersion 抢写 Lease
    A-->>C: 写成功，成为新 Leader
    Note over L: 恢复后发现租约已易主，取消自身 ctx
```

几个实现细节值得写下来。`LeaderElectionID` 是必填的，缺了直接报错；它决定 Lease 的名字，同一个命名空间里两个不同的 Operator 如果共用同一个 ID，就会互相抢锁，表现为其中一个永远处于待命状态、不干活也不报错。Lease 所在命名空间默认取进程所在命名空间（从 ServiceAccount 挂载的命名空间文件读取），也可以显式指定。持有者的身份标识由主机名加随机后缀组成，所以同一个 Pod 重启后是新身份，不会因为名字相同而误认为自己还是 Leader。

还有一个与运维直接相关的开关：`LeaderElectionReleaseOnCancel`。默认关闭时，Leader 收到 SIGTERM 后只是取消 ctx、停下控制器，但不会主动释放 Lease，接管方要等到租约过期才发现。把它打开，进程会在退出前主动放弃租约，滚动更新时的接管几乎是即时的。代价是退出流程必须保证控制器真的停下来了才能释放，否则接管方和正在退出的 Leader 会有一小段重叠——这正好又回到上一节：不响应 ctx 取消的协调逻辑，会让这个开关变得不安全。

### 2.6 租约三参数的关系

三个参数的关系不是"随便调"，client-go 在构造选举器时会做校验，不合规直接报错。

| 参数 | 默认值 | 含义 | 约束 |
| :--- | :--- | :--- | :--- |
| `LeaseDuration` | 15 秒 | 租约有效期，超过没有续约即视为持有者失效 | 必须大于 `RenewDeadline` |
| `RenewDeadline` | 10 秒 | 续约的总超时窗口，超时即认为自己已失去 Leader 身份 | 必须大于 `RetryPeriod × 1.2` |
| `RetryPeriod` | 2 秒 | 续约与抢锁的间隔 | 小于 `RenewDeadline` 的 1.2 分之一 |

那个 1.2 是 client-go 里的抖动系数（`JitterFactor`），用来避免所有副本在同一毫秒发起抢锁。校验逻辑写在选举器的构造函数里，错误信息也直白：租约时长必须大于续约截止时间，续约截止时间必须大于重试间隔乘以抖动系数。

三个值的组合决定了两件事：故障切换有多快，以及误判有多容易。

故障切换的下界来自 `LeaseDuration`：Leader 挂掉之后，其他副本至少要等一个租约周期才敢接管，加上一次 `RetryPeriod` 的检查间隔，实际接管时间大约在 15 到 17 秒之间。这是按默认值推算出的量级，也是很多人觉得"Operator 切换要十几秒"的原因。

误判概率取决于续约窗口与集群抖动的相对大小。`RenewDeadline` 是 Leader 用来判断自己还行的窗口，10 秒意味着 API Server 或 etcd 抖动超过 10 秒，Leader 会主动放弃身份；如果网络分区导致它其实还在运行，就会出现新旧 Leader 并存的短暂窗口。窗口里两个进程都可能写，所以协调逻辑的幂等性仍然是兜底。

| 参数 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- |
| `LeaseDuration` | 故障切换变慢，最长要等一个租约周期 | 网络抖动容易误判失效，出现双 Leader 窗口 |
| `RenewDeadline` | 失去身份的判定变迟钝，写冲突窗口变长 | 轻微抖动就放弃 Leader，切换频繁 |
| `RetryPeriod` | 抢锁变慢，接管时间变长 | API Server 上 Lease 写入变频繁，多副本时放大 |

默认的 15/10/2 对多数集群够用。真正需要调整的场景有两个：跨地域部署、控制面与工作节点之间 RTT 较大时，把三个值等比放大；滚动更新非常频繁时，打开 `LeaderElectionReleaseOnCancel` 比压缩 `LeaseDuration` 更划算。

### 2.7 反例：多副本不开选举

一个典型形态的故障：某 Operator 以 2 副本部署，`LeaderElection` 没开，理由是"我们的协调是幂等的"。幂等在单写者前提下是正确性的保障，在多写者前提下只保证"重复执行不产生错误结果"，不保证"不重复执行"。差别在外副作用的场景里立刻显形：两个副本同时看到"这个节点缺 4 张卡"，于是各自调用一次设备分配接口；接口本身是幂等的，但每次调用都会消耗一次配额请求，并在外部系统留下两条审计记录。更麻烦的是 status 覆盖——副本 A 写 `Allocated=4`，副本 B 基于旧视图写 `Allocated=0`，两个写入交替进行，`kubectl get` 出来的状态会在两者之间闪。

这类故障的排查成本很高，因为日志里看到的是大量 409 冲突与重试，看起来像"竞争激烈"，而不像"配置错了"。判据只有一条：副本数大于 1 就必须开，除非能证明这个控制器完全不写。至于"开了选举会不会变慢"，答案是会慢一点，但慢的是几秒的接管时间，换的是不会双写。

---

## 第 3 章 Cache：缓存的是类型全集

### 3.1 一次 List-Watch 的完整路径

缓存的建立过程并不神秘，但很多人对"缓存里有什么"没有准确的概念。第一次对某个 GVK 发起读操作时，Cache 会为该类型创建一个 informer，然后：

1. 向 API Server 发一次 List，把该类型的全部对象拉回来（服务端会分页，但语义上是全量）；
2. 把对象解码成 Go 结构体，逐条放进本地索引存储；
3. 以这次 List 得到的 `resourceVersion` 为起点建立 Watch，之后按增量事件更新本地副本；
4. 之后 `client.Get`、`client.List` 都只读这份本地副本，不再访问 API Server。

List-Watch 的协议细节、informer 内部的 DeltaFIFO 与 reflector 结构，见 [[06 List-Watch 与 Informer：K8s 的分布式神经系统]]，这里只关心缓存层暴露出来的可配置面。关键在第一步：**缓存的边界由配置决定**，List 请求携带的过滤条件来自缓存配置，而不来自你调用的 `Get`/`List`。你在协调逻辑里写 `client.List(ctx, &pods, client.MatchingLabels{...})`，这个标签选择器不会发给 API Server，它只是把本地已经缓存的全部 Pod 拉出来再在内存里过滤。查询阶段的选择器缩小的是结果集，缩不小缓存的体积。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph LR
    AS["API Server"] -->|"首次 List 全量"| INF["informer 本地存储<br/>该 GVK 全部对象"]
    AS -->|"增量 Watch"| INF
    RC["Reconcile"] -->|"Get / List 读缓存"| INF
    RC -->|"Create / Update / Patch 直连"| AS
    RC -->|"APIReader 直读"| AS
    AS -. "写后到缓存可见存在延迟" .-> INF
```

这里有两个配置项直接改变上面这条路径的形态。`ReaderFailOnMissingInformer` 默认为 false，意思是：遇到一个还没有 informer 的类型，缓存会顺手建一个。这个行为很方便，也很危险——协调逻辑里一句"顺手读一下 ConfigMap"就会把全集群的 ConfigMap 拉进内存。把它设为 true，缓存会返回 `ErrResourceNotCached`，让这类意外读在测试阶段就暴露成错误，而不是在生产里变成一次全量 List。

### 3.2 惰性 informer 与首次读的代价

不在 `For`/`Owns`/`Watches` 里声明过的类型，informer 是在第一次读的时候才创建的，而且读路径会等待首轮 List 完成。这一点在源码里是显式行为：informer 获取接口的 `BlockUntilSynced` 默认为 true，只有同步完成才返回，然后才把对象给你。

后果是：**首次读要等全量 List**，一次"顺手读"可能让某个 Reconcile 阻塞十几秒甚至更久。`MaxConcurrentReconciles` 默认为 1，意味着这一段时间里整个控制器的队列都停着；工作队列不会丢事件，但会积压，而且积压期间对 API Server 的写入也被拖慢。如果缓存对象还没启动，读操作会直接返回 `ErrCacheNotStarted`，这类错误通常只出现在初始化竞态里。

能落地的做法有两条：把确实要读的类型显式放进 `Watches`，让它在控制器启动时就同步完成；或者在进程启动阶段做一次预热读，把首轮 List 的代价移到 `Start` 之前（此时 `CacheSyncTimeout` 尚未生效，失败会直接暴露）。

### 3.3 内存账：从对象数到常驻内存

缓存占用的内存大致由三部分构成：解码后的 Go 对象；索引存储里为每个对象保存的键字符串（同名的字符串在多处出现时通常只是共享指针，但键本身有开销）；以及每个对象在 map 里的条目、`TypeMeta` 与 `resourceVersion` 等元数据。经验上，解码后的对象内存是序列化大小的 2 到 3 倍，具体倍率取决于字段数量和字符串长度。

下面这组数字是示例推算，不是任何具体集群的实测，只是用来建立量级感：假设一个 Pod 的序列化大小约 6 KB。

| 场景 | 节点数 | Pod 数 | Pod 缓存估算 | 是否可接受 |
| :--- | :--- | :--- | :--- | :--- |
| 小型集群 | 100 | 3 千 | 约 40 至 60 MB | 可接受 |
| 中型集群 | 1 千 | 3 万 | 约 400 至 600 MB | 需要看宿主规格 |
| 大型集群 | 5 千 | 15 万 | 约 2 至 3 GB | 单进程基本无法承受 |

这张表解释了一个常见的现象：同一个 Operator 在测试集群跑得很好，上了生产之后内存占用随节点扩容一路涨，最后触发 OOMKilled。控制器自己并没有泄漏，它只是忠实地缓存了整个集群的 Pod。更糟的是，如果这个 Operator 还 Watch 了 Event、EndpointSlice 这类高频对象，量级会再上一个台阶。

`managedFields` 是另一块常被低估的开销。它是服务端用于追踪字段管理者的元数据，长字符串、随对象变更持续累积，在某些工作负载下能占到对象序列化体积的相当比例。它通常对协调逻辑毫无用处，却实实在在占着内存。

### 3.4 第一级收窄：ByObject 的 Label 与 Field

controller-runtime 允许按对象类型配置 List-Watch 的过滤条件，字段名是 `cache.Options.ByObject`，值是 `cache.ByObject`，其中与收窄相关的是 `Label` 与 `Field` 两个选择器。

```go
mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
    Scheme: scheme,
    Cache: cache.Options{
        ByObject: map[client.Object]cache.ByObject{
            // 只缓存带 GPU 占用标签的 Pod
            &corev1.Pod{}: {
                Label: labels.SelectorFromSet(labels.Set{
                    "gpu.example.com/managed": "true",
                }),
                // 只缓存调度到 GPU 节点上的 Pod，服务端字段选择器
                Field: fields.OneTermEqualSelector("spec.nodeName", gpuNodeName),
            },
        },
    },
})
```

`Label` 直接成为 ListWatch 的标签选择器，过滤发生在 API Server 侧，缓存里根本不会有其他 Pod，内存与 watch 流量都省下来了。`Field` 走的是服务端字段选择器，能力受 API Server 支持范围限制，这一点必须讲清楚：

- 所有类型都支持 `metadata.name` 与 `metadata.namespace`；
- 内置类型只支持 kube-apiserver 显式实现过的字段，例如 Pod 的 `spec.nodeName`、`status.phase`、`status.podIP`、`spec.schedulerName`，Node 的 `spec.unschedulable`，Event 的 `involvedObject.*`、`reason`、`type`；
- 自定义资源（CRD）只支持 `metadata.name` 与 `metadata.namespace`，任何自定义字段都不支持。

不支持的表现不是"过滤不生效"，而是请求被 API Server 拒绝，或者选择器被当成无效条件。所以想按 `spec.pool` 这种自定义字段过滤 CR，唯一的办法是给它加标签，用标签做筛选。

收窄之后有两个连带效应。第一，被过滤掉的对象在缓存里不存在，`client.Get` 读到它时返回的是 `NotFound`，而不是"读到一个不符合选择器的对象"；这个差异在错误处理里很容易被误判成"对象真的被删了"。第二，如果协调逻辑里又用另一个字段选择器去 `List` 缓存，缓存会尝试用索引来满足这个查询，索引不存在时直接报错，错误信息形如 `index with name field:xxx does not exist`。

还有一个细节值得记住：如果 `Field` 选择器用的是 `metadata.namespace`，框架会识别出来并把它转成命名空间限制，也就是按命名空间建 informer，而不是在同一个 informer 上过滤。这属于实现上的优化，但对"我在哪个层面收窄"的理解有影响。

### 3.5 第二级收窄：命名空间

比选择器更粗一档的手段是限制缓存哪些命名空间，字段是 `DefaultNamespaces`，值是"命名空间到缓存配置"的映射。它的语义比字面上多一点：如果映射里出现 `cache.AllNamespaces` 这个特殊键，其余没有显式列出的命名空间会套用这份配置；如果不出现，就只有列出来的命名空间会被缓存。

```go
Cache: cache.Options{
    // 只缓存业务命名空间与系统命名空间，其余一律不缓存
    DefaultNamespaces: map[string]cache.Config{
        "gpu-workloads": {},
        "kube-system":   {},
    },
},
```

实现上，多命名空间缓存会为每个命名空间各建一套 informer，所以内存不是"按命名空间数分摊"，而是"按命名空间数累加"：缓存 3 个命名空间的 Pod，等于 3 份 Pod informer。命名空间数量增长时，这条成本是线性的。

这种收窄有明确的能力边界。集群级对象（Node、Namespace 本身、ClusterRole、CRD）没有命名空间，`ByObject.Namespaces` 的字段注释明确要求这类对象不要配置它，配了不会得到期望的隔离效果；更要紧的是控制器读不到其他命名空间的对象——一个"管理整个集群 GPU 池"的 CR 如果放在 `gpu-system` 命名空间，而缓存只覆盖了 `gpu-workloads`，那么它对其他命名空间的 Pod 一律 `NotFound`，协调逻辑会稳定地做出错误判断。这套收窄适合"租户级 Operator"（一个 Operator 只服务一个命名空间，通常配合多实例部署），不适合"集群级 Operator"。

### 3.6 第三级收窄：Transform

第三种手段不减少对象数量，而是减小每个对象。`DefaultTransform` 允许在对象进入缓存之前对它做一次变换，框架自带了 `cache.TransformStripManagedFields()`，作用就是剥掉 `managedFields`。

```go
Cache: cache.Options{
    DefaultTransform: cache.TransformStripManagedFields(),
},
```

示例推算：如果一个对象序列化后 6 KB，其中 `managedFields` 占 30%，剥掉之后单对象约省 1.8 KB；按前面那张表，3 万个 Pod 大约省 50 MB 左右，15 万个 Pod 省 250 MB 上下。这个比例在不同工作负载下差异很大，字段管理者越多、变更越频繁，占比越高。

变换函数有两个必须注意的约束。缓存里没有的字段，你也就读不到了——剥掉 `managedFields` 之后，任何依赖它的逻辑都会失效，包括某些 GitOps 冲突检测与字段归属分析。变换函数在每次对象新增或更新时都会执行，所以它必须是纯内存操作，不能在里面发请求或做重计算，否则等于给每条 watch 事件加了一道同步开销。

### 3.7 三级收窄的代价对照

三种手段作用在链路上的不同位置，彼此不可互相替代：选择器作用在 API Server 的请求上，命名空间作用在 informer 的划分上，变换作用在对象进缓存的那一刻，索引则完全在本地存储内部。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    S["某 GVK 的 List-Watch 请求"] --> L{"服务端过滤"}
    L --> L1["Label 选择器"]
    L --> L2["Field 选择器<br/>受服务端字段范围限制"]
    L1 --> N["按命名空间切分 informer"]
    L2 --> N
    N --> T["Transform<br/>对象进缓存前裁剪字段"]
    T --> ST["本地索引存储"]
    ST --> IX["IndexField<br/>按字段建二级索引"]
```

把三种手段放在一起，能看清一个容易被忽略的事实：它们影响的范围不一样。

| 手段 | 省下什么 | 影响范围 | 主要代价 | 什么情况下不能用 |
| :--- | :--- | :--- | :--- | :--- |
| `ByObject.Label` / `Field` | API Server 侧的 List 与 Watch 数据量、进程内存 | 该 GVK 的所有读路径，包括其他控制器 | 被过滤对象在缓存里变成 `NotFound`；字段选择器能力受服务端限制 | 有控制器需要该类型的全集时 |
| `DefaultNamespaces` | 非目标命名空间的对象 | 整个进程的所有命名空间级类型 | informer 数按命名空间累加；跨命名空间能力丢失 | 集群级控制器、需要跨命名空间判断时 |
| `DefaultTransform` | 单对象体积 | 该类型所有对象的读路径 | 被剥离字段不可读；每条事件都要跑一次变换 | 有逻辑依赖被剥离字段时 |

真正需要记住的是那句话：缓存是进程级共享的，收窄是一个全局决定。一个 Operator 里往往有好几个控制器，收窄之前要先回答"有没有别的控制器依赖这个类型的全集"。这个问题的答案通常藏在 `Owns`/`Watches` 的声明里，把事件源梳理一遍就能确认。

---

## 第 4 章 索引与读一致性

### 4.1 IndexField 的实现机制

缓存只能按"名字 + 命名空间"直接取对象，这是 `Get` 的语义决定的：它拿 `ObjectKey` 去本地存储里查，不涉及任何选择器。想在缓存里按别的字段筛，有两条路——把全部对象 List 出来在内存里过滤，或者给这个字段建二级索引。

索引的建立入口是 Manager 提供的 `GetFieldIndexer().IndexField`，签名要求传 ctx、对象类型、字段名和一个提取函数，提取函数返回该对象在这个字段上的取值列表。

```go
if err := mgr.GetFieldIndexer().IndexField(
    context.Background(),
    &corev1.Pod{},
    "spec.nodeName",
    func(rawObj client.Object) []string {
        pod := rawObj.(*corev1.Pod)
        if pod.Spec.NodeName == "" {
            return nil // 未调度的 Pod 不进任何节点索引
        }
        return []string{pod.Spec.NodeName}
    },
); err != nil {
    return err
}
```

建好之后，`client.List(ctx, &pods, client.MatchingFields{"spec.nodeName": nodeName})` 就走索引了。实现上，索引名是 `field:` 前缀加字段名，查询时把命名空间与取值拼成一个键去 `ByIndex`；多个字段条件时，第一个条件走索引，后面的条件在候选集上逐条过滤（框架的注释里明确写了这是当前的实现策略，后续可能换成更复杂的索引组合）。这也提示了一件事：多字段组合查询时，把选择性最高的字段放在第一个条件里。

索引只对缓存读有效，而且是精确匹配。缓存不支持"非精确字段匹配"，源码里对这种情况直接返回错误。所以 `spec.nodeName != x` 这种条件在缓存上无解，只能自己 List 再过滤，或者换个建模方式。

### 4.2 什么时候必须建索引

判据可以按三条来：协调逻辑里需要按"非 name 字段"找对象、该类型的对象规模超过几百、并且这个查询每轮协调都会发生。三条同时满足时，不建索引就是在用 CPU 换内存。

举个对账场景：GPU 池 Operator 每轮协调一个 `GPUNodePool`，需要找出"调度到本池节点上、且尚未被分配"的 Pod。如果不建索引，做法是 List 全部 Pod 再在内存里按 `spec.nodeName` 过滤，单次开销与集群 Pod 总数成正比。3 万个 Pod、每轮 5 毫秒的过滤开销，乘以每分钟上千次协调，就是只有 CPU 忙、业务没进展的典型形态。

| 查询方式 | 复杂度 | 内存额外开销 | 适用规模 |
| :--- | :--- | :--- | :--- |
| 直接 `Get` 按名字 | O(1) | 无 | 已知对象名 |
| `List` 加标签选择器 | O(候选集) | 无 | 能用标签表达的条件 |
| `List` 全量再内存过滤 | O(N) | 无 | 对象数在数百量级 |
| `List` 加字段选择器走索引 | O(命中数) | 每条索引一份键 | 数万对象以上、查询频繁 |

### 4.3 索引的代价

索引不是免费的。每个索引都要为每个对象存一份键，键里有命名空间与取值的拼接；提取函数在该对象的每一次新增与更新时都会执行，也就是说索引把成本从"读多"挪到了"写多"。对于变更极频繁的类型，这个成本会反过来变成瓶颈。

示例推算：单条索引键按 60 字节估算，3 万个对象约 1.8 MB，15 万个对象约 9 MB，看起来很小；但实际实现里键是字符串、还带索引 map 的条目开销，倍率通常在 2 到 3 倍，而且一旦建了多个字段的索引，成本按索引数累加。更要紧的是提取函数的执行次数：一个每天变更百万次的对象类型，多建一个索引就多执行一百万次提取。

还有一条边界必须说清楚：索引不改变 ListWatch 的全量。它只是让"按字段查"变快，缓存里仍然是该类型的全部对象。所以内存问题只能靠第 3 章的三种收窄解决，索引解决的是 CPU 与延迟问题。把两者混为一谈的人，往往在建完索引之后发现内存一点没降。

### 4.4 Cache 与 APIReader 的读一致性

`mgr.GetClient()` 的读走缓存，`mgr.GetAPIReader()` 的读直连 API Server。两者返回的对象类型一样，区别在于"看到的是哪个时刻的集群"。

缓存的滞后是结构性的，不是偶发故障。写操作直连 API Server，成功后 API Server 通过 watch 把事件推给订阅者，缓存收到事件、更新本地存储，这中间隔着一次网络往返、一次事件解码、一次索引更新。正常情况下是毫秒级，但 watch 连接重建、API Server 高负载、事件处理排队时，滞后会从毫秒级涨到秒级甚至更久。

所以判据可以归纳为一句话：**决策性读要直读**，如果读的结果会写回集群、或者会触发外部副作用，就用 `APIReader`。

| 场景 | 用哪个读 | 原因 |
| :--- | :--- | :--- |
| 判断对象大致状态、要不要创建子资源 | 缓存 | 对几百毫秒滞后不敏感，写冲突有乐观并发兜底 |
| 写完之后立刻校验写入结果 | `APIReader` 或直接用写返回的对象 | 缓存此刻必然还没更新 |
| 判断"别的控制器是否已经处理过" | `APIReader` | 缓存滞后会导致重复处理 |
| Finalizer 的最后一个、判断外部资源是否已清理 | `APIReader` | 误判的后果是资源泄漏或误删 |
| 读取被缓存收窄掉的对象 | `APIReader` | 缓存里根本不存在 |
| 每轮都对大批对象做全量 List | 都不行，应该建索引 | 直读会把 API Server 打穿 |

最后一行值得强调：`APIReader` 绕过了缓存，也绕过了缓存带来的保护。一次全量 List 就是一次真实的 API 请求，服务端要扫 etcd 并序列化全部对象，同时还要占用该 ServiceAccount 的请求配额（API Server 的优先级与公平性机制会限流）。把 `APIReader` 用在热路径上，等于用 Operator 的 QPS 换一致性，通常换不起。

---

## 第 5 章 Client：读缓存写直连

### 5.1 读到旧对象的三种情形

理解 Client 的第一件事，是接受**读写不是同一个事实源**。由此产生的现象有三类，性质完全不同，处置方式也不同。

| 情形 | 现象 | 成因 | 处置 |
| :--- | :--- | :--- | :--- |
| 刚写完立刻读 | 读到旧值，甚至读不到刚创建的对象 | 写直连 API Server，缓存要等 watch 事件才更新 | 用写操作返回的对象；或改用 `APIReader` |
| 别的写入者刚改完 | 读到旧值，导致基于旧状态做决策 | watch 事件还在队列里或被延迟 | 关键判定用 `APIReader`，非关键判定接受滞后 |
| 对象被缓存收窄过滤 | `NotFound`，而不是旧值 | 对象不在缓存的 ListWatch 范围内 | 确认缓存配置；必要时用 `APIReader` |

第一类最容易被误判成"创建失败"。协调逻辑里常见这样的写法：创建 ConfigMap，然后立刻 `Get` 一次确认它存在，`Get` 返回 `NotFound`，于是认为创建失败、返回 error 重试；重试时 `Create` 又返回 `AlreadyExists`，被当作错误继续重试。循环几轮之后，一个本来成功的操作被自己的校验逻辑判成了失败。

第二类的危害更大，因为它不产生错误，只产生错误决策。典型场景是"检查某个外部资源是否已经被其他协调者处理过"，读到旧对象后判断"还没处理"，于是又处理了一次。

### 5.2 Update 与 ResourceVersion

`client.Update` 发出的是整对象覆盖写，请求体里带着对象的 `resourceVersion`。API Server 会拿它和当前存储的版本比较：一致则写入并把版本加一，不一致则返回 409 冲突。这套机制叫乐观并发控制，前提是你确实把版本带上了。

乐观并发在协议层的完整语义（resourceVersion 的三种取值、watch 的版本语义、冲突的判定细节）见 [[08 ResourceVersion 与乐观并发控制]]。从缓存读出来的对象天然带着一个"旧"版本，所以从缓存读、改、`Update` 的路径，冲突是常态而不是异常。冲突本身不是问题，问题是处理方式：正确的处理是重新读、重新改、重新写，而不是把同一个旧对象反复提交。

还有一种更隐蔽的写法：手工构造对象、只填名字和要改的字段，然后 `Update`。如果这个对象的 `resourceVersion` 为空，API Server 会把它当作无条件覆盖，其他字段被清空、别的写入者的修改被抹掉，而且不报错。这种写法在"我以为我只改了 status"的场景里最常见。

### 5.3 Patch 的三种形态

Patch 不发送整个对象，只发送差异。controller-runtime 提供三种常用形态。

| 方式 | 冲突检测 | 语义 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `client.MergeFrom(old)` | 不检测 | 生成 JSON merge patch，只包含与 `old` 不同的字段 | 字段少、冲突概率低的修改 |
| `client.MergeFromWithOptions(old, client.MergeFromWithOptimisticLock{})` | 检测 | 在 patch 里带上 `resourceVersion`，版本不匹配返回冲突 | 需要"读到哪版改哪版"的修改 |
| `client.Apply`（服务端应用） | 按字段所有权 | 声明"这些字段归我管"，服务端合并 | 多方共同维护同一对象 |

关于 CRD 有一条硬约束：不支持 strategic merge patch。内置类型有 patch 策略元数据，能按 list 的合并键做合并；CRD 没有这份元数据，只能用 JSON merge patch、JSON patch 或服务端应用。这也解释了为什么对 CRD 做数组字段的部分更新总是出问题——JSON merge patch 对数组是整体替换，想追加一个元素，结果把整个数组换掉了。

选择判据可以简化成三条。字段少、只改自己知道的几个字段、能接受"别人同时改别的字段也没关系"，用 `MergeFrom`；需要防止覆盖别人刚做的修改，用带乐观锁的 `MergeFromWithOptions`；对象有多个管理者、要明确字段归属，用 `Apply`。

还有一条工程上的偏好：对 status 的更新优先用 Patch。status 字段通常只有控制器自己写，冲突概率低，而 Patch 不携带整个 spec，即使本地对象是旧版本也不会把 spec 覆盖回去。

### 5.4 Status 子资源

CRD 可以声明 status 子资源：

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: gpunodepools.example.com
spec:
  group: example.com
  names:
    kind: GPUNodePool
    plural: gpunodepools
  scope: Namespaced
  versions:
    - name: v1
      served: true
      storage: true
      subresources:
        status: {}   # 开启后 /status 成为独立端点
      schema:
        openAPIV3Schema:
          type: object
```

开启之后，写 status 走 `PUT .../status`，写 spec 走主资源端点。这个分离带来三个收益。

第一是 `generation` 的语义变干净。`metadata.generation` 只在 spec 变更时递增，`status.observedGeneration` 可以忠实表达"控制器已经处理到第几代 spec"。不开子资源时，status 与 spec 混在同一个对象里，generation 是否递增不再只取决于 spec，`observedGeneration` 这套判据就失真了。

第二是写路径不互相干扰。status 是控制器写的、spec 是用户写的，两者如果在同一个对象上竞争 `resourceVersion`，就会出现"用户改了 spec，控制器写 status 时报冲突"这种无意义的失败。分开之后，两条写路径各走各的，冲突只在真正并发修改同一部分时发生。

第三是权限可以分。RBAC 可以只授予 `gpunodepools/status` 的写权限而不授予主资源写权限，控制器就不可能误改用户的 spec。

代价是多一次请求，以及一个短暂的不一致窗口：spec 已更新、status 还没跟上，此时读到的对象是"新 spec 加旧 status"，协调逻辑必须能容忍这种组合——这本来也是水平触发协调的应有之义。另一个实践中的坑是：CRD 没有声明 `subresources.status` 时，`Status().Update` 会向一个并不存在的端点发请求，返回通常是一个 404。框架源码里对这一点留了注释，说这里应该给出更友好的错误，但至今没有。**404 先查子资源声明**，而不是怀疑对象被删了。

一句话判据：只要 status 会被控制器频繁更新，就开子资源；只有 status 几乎不变、或者 CRD 是临时用用的，才不必开。

### 5.5 冲突的正确处理模板

冲突处理的模板只有三行核心逻辑：重新读、基于新版本改、再写。包一层重试循环，把冲突当作可重试错误。

```go
import (
    "k8s.io/client-go/util/retry"
)

func (r *GPUNodePoolReconciler) updateStatus(ctx context.Context, key client.ObjectKey, mutate func(*v1.GPUNodePool)) error {
    return retry.RetryOnConflict(retry.DefaultRetry, func() error {
        var pool v1.GPUNodePool
        // 每一轮都重新读：这是重试成立的前提
        if err := r.Get(ctx, key, &pool); err != nil {
            return err
        }
        before := pool.DeepCopy()
        mutate(&pool)
        // MergeFrom 只发送改动，且带乐观锁版本
        return r.Status().Patch(ctx, &pool, client.MergeFromWithOptions(before, client.MergeFromWithOptimisticLock{}))
    })
}
```

这个模板有三个容易漏掉的点。

一是外部副作用不能放进重试体。调云 API 创建实例、写外部系统，这类操作放进去就会在冲突时重复执行。正确做法是把副作用做成幂等（用外部系统自己的幂等键或条件写），或者把副作用挪到重试循环之外，先保证本地状态推进，再由下一轮协调执行副作用。

二是重试必须有上限。`retry.DefaultRetry` 是 5 次、初始间隔 10 毫秒、固定倍数、10% 抖动，对 etcd 写冲突足够；如果用无限重试，一个持续冲突的路径会变成活锁，把 API Server 压住。

三是重试体内的读必须直读或至少重新读，不能复用循环外的旧对象。复用旧对象等于"用同一个版本号重试"，只是把冲突重演五次。

| 错误类型 | 是否可重试 | 处理方式 |
| :--- | :--- | :--- |
| `Conflict`（409） | 是 | 重读、重改、重写，有限次重试 |
| `TooManyRequests`（429） | 是 | 交给外层退避，通常是瞬时限流 |
| `ServerTimeout` / `Timeout` | 是 | 退避重试，注意幂等 |
| `Invalid`（422） | 否 | 数据问题，写进 status 的条件里，不要重试 |
| `Forbidden`（403） | 否 | 权限配置问题，重试永远不会成功 |
| `NotFound` | 视情况 | 删除路径上视为已完成，其余视为异常 |

### 5.6 反例：用缓存读刚写的对象

把上一节的判据落成一个具体场景：控制器创建外部资源后，把资源 ID 写进自己的 CR status，紧接着读回 CR 校验写入是否成功。读走缓存，缓存还没收到这条 update 事件，读到的是旧对象，`status.resourceID` 为空；控制器的校验逻辑判定"写入失败"，返回 error。下一轮协调重新执行，创建外部资源时因为幂等键相同而返回已存在，控制器认为这是异常状态，于是进入一个"反复校验、反复失败"的循环。

这类问题的诊断特征很明显：日志里失败与成功交替出现，对象最终状态是对的，但错误计数一直涨，告警一直响。修法不是加重试，而是不要用缓存读刚写的东西——写操作的返回值就是最新对象，直接用；需要强一致校验时用 `APIReader`。更根本的修法是重新审视这类"写完立刻校验"的必要性：协调循环本来就是反复对账的，把校验推迟到下一轮，让 level-based 的语义自然收敛，通常比在单轮里追求一致性更简单。

---

## 第 6 章 Reconcile 的返回值与两种时间尺度

### 6.1 签名里没有事件

`Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error)` 的入参只有命名空间与名字，没有对象内容，也没有"这次是什么事件触发的"。这个设计是水平触发协调的直接体现：控制器不关心事件是什么，只关心"当前这个对象对应的真实状态"。

同样的缺席也意味着事件会被合并与丢弃。工作队列对同一个 key 去重，一个对象在一秒内被改十次，队列里可能只有一个待处理项；处理这一项时读到的是最新状态，前面九次变更不会被逐一处理。这既是性能的来源，也要求协调逻辑必须"看状态、不看历史"——任何依赖"某个事件发生过"的逻辑，都应该转成对象上的状态（条件、注解、finalizer）。

### 6.2 四种组合

返回值的组合只有四种，但它们的队列行为完全不同。

| 返回值 | 队列行为 | 适用场景 |
| :--- | :--- | :--- |
| `ctrl.Result{}, nil` | 成功，清空失败计数，等下一个事件 | 本轮已收敛，不需要再次触发 |
| `ctrl.Result{RequeueAfter: d}, nil` | 清空失败计数，`d` 之后精确重入队 | 定时对账、等待外部状态变化、带超时的等待 |
| `ctrl.Result{Requeue: true}, nil` | 走限速器重入队（指数退避） | 已废弃，不应再用 |
| 任意 `Result` + 非 nil error | `Result` 被忽略，走限速器重试 | 本轮失败，需要重试 |

第四行有一个经常被忽略的细节：**error 会吞掉 Result**，error 非 nil 时框架还会打一条警告日志，明确写出返回结果会被忽略。所以写 `return ctrl.Result{RequeueAfter: 30 * time.Second}, err` 的人，以为自己表达了"30 秒后重试"，实际得到的是指数退避重试，30 秒这个数字没有生效。

### 6.3 精确延时与指数退避

两条通道的机制不同，理解机制才能理解为什么不能混用。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    R["Reconcile 返回"] --> E{"error 是否为 nil"}
    E -- 否 --> T{"是否 TerminalError"}
    T -- 是 --> X["清空计数<br/>不重试，只记日志与指标"]
    T -- 否 --> RT["加入限速队列<br/>5ms 起翻倍，单键上限 1000s"]
    E -- 是 --> A{"RequeueAfter 是否大于 0"}
    A -- 是 --> D["清空失败计数<br/>AddAfter 精确延时"]
    A -- 否 --> Q{"Requeue 是否为真"}
    Q -- 是 --> RT
    Q -- 否 --> F["清空失败计数<br/>等下一个事件"]
```

返回 error 时，该 key 被加入限速队列。默认限速器是两个限速器的组合：单键指数退避从 5 毫秒起步、逐次翻倍、单键上限 1000 秒；整体桶限速每秒 10 次、桶容量 100。这意味着一个持续失败的 key，重试间隔会从毫秒级一路涨到约 16 分钟一次；如果错误是永久性的（配置写错、权限缺失），它会以这个节奏一直重试下去，日志里出现的频率低到容易被忽略，看起来像"再也没重试过"。

返回 `RequeueAfter` 时，框架先把该 key 的失败计数清空，再用 `AddAfter` 放进延迟队列，到点精确执行。它不受限速器影响，也不消耗桶容量。这条通道表达的是"我知道什么时候该再来"，与"我失败了"是两种语义。

这个"清空失败计数"的行为有一个连带效应：如果一段逻辑先失败若干次（error 通道退避到很长），之后某一轮成功返回了 `RequeueAfter`，退避状态就被清零，下一次失败会从 5 毫秒重新开始。这在"状态机里既有失败重试又有定时等待"的协调逻辑里是有意义的，但也意味着不能依赖退避计数来观测失败频率，要观测就自己打指标。

### 6.4 用错的两个极端

两种用错的方式，造成的故障形态相反。

第一种是拿 error 当"稍后重试"。比如外部系统还没就绪，代码返回一个 error 表示"还没好"。前几次重试间隔是毫秒级，看起来没问题；随着失败次数增长，间隔翻倍到秒级、分钟级，最终稳定在十几分钟一次。运维看到的现象是"Operator 好像不工作了"，实际它还在重试，只是节奏被退避机制拉到了看不见的频率。这类场景应该返回 `RequeueAfter`，用一个明确的轮询间隔表达"我在等外部状态"。

第二种是拿 `RequeueAfter` 当"失败重试"。比如 API 调用失败，返回 `RequeueAfter: time.Second`。这确实会每秒重试一次，但它是无视错误性质的固定节奏：瞬时错误被过度重试，永久错误被无限重试，而且绕过了限速器的整体保护，几十个对象同时失败时就是对 API Server 的每秒几十次固定冲击。失败就该走 error 通道，让退避和整体限速器接管。

| 场景 | 正确返回 | 错误返回 | 错误返回的后果 |
| :--- | :--- | :--- | :--- |
| 等外部系统就绪（预期会好） | `RequeueAfter: 轮询间隔` | error | 退避到十几分钟，表现为停止工作 |
| 定时对账 | `RequeueAfter: 对账周期` | error | 同上 |
| API 调用瞬时失败 | error | `RequeueAfter: 1s` | 固定高频重试，绕过限速保护 |
| 配置错误、权限缺失 | error 或 `TerminalError` | `RequeueAfter` | 永远重试，日志噪音 |
| 本轮已收敛 | `Result{}, nil` | `RequeueAfter: 0` | 无实际差别，但语义含糊 |

表格最后一行说的是一个无害但应该避免的写法：`RequeueAfter` 为零值时框架会走默认分支，行为与空 `Result` 相同，但读代码的人会以为这里藏了一个定时逻辑。

### 6.5 TerminalError 与不可重试的失败

有些失败重试一万次也不会成功：用户填了非法的组合、CR 引用的 Secret 不存在且用户没打算创建、RBAC 缺了一条权限。这类情况如果返回普通 error，会进入退避重试，最终变成每十几分钟一次的日志噪音。

较新版本的 controller-runtime 在 `reconcile` 包里提供了 `TerminalError`，用它包装的错误不会被重新入队，但仍会记日志、计入错误指标。这让"不可恢复的失败"有了明确的表达方式。

```go
if pool.Spec.GPUCount < 0 {
    // 永久性错误：不重试，但要让运维看见
    r.Recorder.Event(&pool, corev1.EventTypeWarning, "InvalidSpec", "GPUCount 不能为负")
    return ctrl.Result{}, reconcile.TerminalError(fmt.Errorf("invalid GPUCount: %d", pool.Spec.GPUCount))
}
```

使用前提要核实版本：`TerminalError` 不是所有版本都有，旧版本里只能用"返回 nil 并把失败写进 status 条件"的方式模拟。以项目锁定的 controller-runtime 版本文档为准，不要在没确认的情况下直接引用。

另外，`TerminalError` 只影响"是否重新入队"，不影响"是否会被下一次事件唤醒"。用户改了 spec 之后，watch 事件仍然会触发协调，所以它不会让对象永久卡死——这一点很重要，它意味着可以放心地把不可恢复错误标成终止错误，而不用担心用户改配置之后没人处理。

---

## 第 7 章 三个高频误用

### 7.1 在 Reconcile 里做阻塞操作

协调函数运行在控制器的工作协程里，默认只有 1 个（`MaxConcurrentReconciles` 默认为 1）。任何一次阻塞，都会让整个控制器的队列停在原地。最常见的两种阻塞是 `time.Sleep` 和同步调用外部接口。

`time.Sleep` 的问题不在于"睡得久"，而在于**一条阻塞拖住整个队列**：它同时占着协程、不可取消、并拖住所有其他对象。有人用它来"等子资源就绪"，正确做法是返回 `RequeueAfter`，让出协程，到点再看。区别在负载下非常明显：一千个对象各睡 10 秒，串行执行接近三小时；改成 `RequeueAfter` 之后，队列里只有待唤醒的定时项，其他对象照常处理。

同步外部调用的问题在于缺少超时。外部 API 不响应时，HTTP 客户端默认可能等很久，这段时间里控制器完全停摆，健康检查却还是通过的——进程没死，只是不干活。所有外部调用都应该带独立的超时，并且把 ctx 传进去，让取消能生效。

对于确实耗时的任务，有三条路，按任务时长选。

| 任务时长 | 方案 | 关键点 |
| :--- | :--- | :--- |
| 几百毫秒到几秒 | 直接做，加超时 | 控制并发数，别把队列拖死 |
| 几秒到几分钟 | `RequeueAfter` + 状态机 | 每一步写一次 status，可中断可恢复 |
| 分钟级以上 | 创建 Job，控制器 Watch Job 状态 | 不要占协调协程，失败由 Job 自己重试 |

如果确实需要起 goroutine，必须注意两件事：不能复用 `Reconcile` 的 ctx，因为协调返回后这个 ctx 的生命周期并不保证；要用 `context.WithoutCancel` 或独立 ctx 派生，并自带超时。另外，goroutine 的结果不能直接靠返回值传递，需要通过更新对象状态、或往一个 channel 里投递事件让控制器重新入队。

### 7.2 每轮都 List 全量对象

这是最容易被低估的一类性能问题，因为单次 List 在开发环境里是微秒级的。到了生产，缓存里有几万个对象时，一次 List 加过滤可能是一到十毫秒；协调频率高的时候，CPU 全消耗在这上面。

典型的错误写法是"为了找一个子对象，List 全部再用 owner 过滤"。如果子对象的名字是确定的（比如 `pool.Name + "-config"`），直接 `Get` 就行；如果必须按 owner 找，那就该用标签选择器（创建子对象时打上 owner 标签），或者给 owner 字段建索引。

量化一下，**List 的代价与对象数成正比**，示例推算：3 万个 Pod、单次 List 加过滤 5 毫秒、每秒 200 次协调，光是这一项就占满一个核。换成索引查询，单次开销降到微秒级，差三个数量级。这个差距不是优化，而是能不能跑起来的分界。

### 7.3 把缓存当成强一致源

缓存是最终一致的本地副本，把它当强一致源用，会产生三类决策错误。

第一类是"写后读"：刚写完就读，读到旧值。第 5 章已经讲过。

第二类是"跨控制器的处理判定"：控制器 A 在对象上打了一个注解表示"已处理"，控制器 B 判断"如果没这个注解就处理"。B 读到的是缓存，缓存可能还没收到 A 的写入，于是 B 也处理了一遍。这类问题在多控制器协作的场景里很普遍，判据还是那句：读的结果会触发副作用，就必须用 `APIReader`。

第三类是"删除路径上的收敛判定"：finalizer 里判断外部资源是否已经清理干净，基于缓存判断"我是不是最后一个 finalizer"。缓存滞后会让控制器误以为还有别人持有，于是不释放；或者误以为已经没人持有，于是提前摘掉 finalizer 导致资源泄漏。删除路径是整个生命周期里最不能容忍误判的地方，应该一律直读。

需要强调的是，把这三类都改成 `APIReader` 也不是答案——直读的代价在第 4 章讲过。正确的做法是区分"决策性读"与"参考性读"：决策性读（结果会写回集群或产生外部副作用）用 `APIReader`，参考性读（用于生成期望状态、计算差异）用缓存。多数协调逻辑里，决策性读只有少数几处，把它们识别出来就够了。

---

## 第 8 章 上线前的判据清单

把前面各章的判据收敛成一张清单，作为骨架审查用。

| 检查项 | 默认行为 | 生产建议 | 判据 |
| :--- | :--- | :--- | :--- |
| Leader 选举 | 关闭 | 副本数大于 1 时必须开启 | 协调有写或外部副作用 |
| 选举 ID 与命名空间 | 必填，缺了报错 | 每个 Operator 独立 ID，与其他 Operator 隔离 | 同命名空间共存时 |
| 租约三参数 | 15 / 10 / 2 秒 | 跨地域或高 RTT 时等比放大 | 故障切换时间与误判率的权衡 |
| 退出方式 | 默认不主动释放租约 | 滚动更新频繁时打开 `LeaderElectionReleaseOnCancel` | 协调能可靠响应 ctx 取消 |
| 宽限期 | Pod 与 Manager 都 30 秒 | Pod 宽限期比优雅关闭多 5 至 10 秒 | 避免 SIGKILL 造成半完成状态 |
| 缓存范围 | 全集群全类型 | 按类型收窄，海量类型加命名空间或选择器 | 对象数量级与控制器真实需要 |
| 缓存变换 | 无 | 剥掉 `managedFields` | 没有逻辑依赖该字段 |
| 字段索引 | 无 | 按非 name 字段查且规模大时建索引 | 查询频率乘对象数 |
| 直读入口 | 少量使用 | 决策性读用 `APIReader` | 结果会写回或触发副作用 |
| 写方式 | Update | 优先 Patch，需要并发保护时带乐观锁 | 字段数量与多方写入概率 |
| status 子资源 | CRD 默认不开 | 频繁更新 status 就开 | `observedGeneration` 判据是否可信 |
| 返回值语义 | 容易混用 | 定时用 `RequeueAfter`，失败用 error | 重试节奏是否符合预期 |

**默认值是别人替你定的**，清单里没有一条需要特殊技巧，需要的只是把它们逐一重新审视。三个抽象的边界一旦清楚，后续的工程问题就都有了落点：本列 02 处理 Reconcile 的幂等设计，讲状态机、条件与终态怎么写；05 处理 Operator 自身的可观测性与测试，讲 Metrics、Event 与 envtest 怎么落地；06 用前五篇的知识从零写一个 GPU Operator，把缓存收窄、状态机、finalizer 与测试串成一条完整链路。这些问题的共同前提，是先承认框架只负责让控制循环转起来，不负责让它在规模、并发与一致性上都正确。

---

## 参考资料

1. controller-runtime 包文档：Manager 选项与生命周期，https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/manager
2. controller-runtime 包文档：Cache 与 `ByObject`、`DefaultNamespaces`、`DefaultTransform`，https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/cache
3. controller-runtime 包文档：Client 与 CacheOptions、Patch 类型，https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/client
4. controller-runtime 包文档：Reconciler 与 Result 字段语义，https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/reconcile
5. controller-runtime 仓库与版本说明，https://github.com/kubernetes-sigs/controller-runtime
6. Kubernetes 文档：字段选择器支持的字段范围，https://kubernetes.io/docs/concepts/overview/working-with-objects/field-selectors/
7. Kubernetes 文档：自定义资源的 status 子资源，https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/#status-subresource
8. Kubernetes 文档：Lease 对象与领导者选举，https://kubernetes.io/docs/concepts/architecture/leases/
9. Kubernetes 文档：resourceVersion 与乐观并发，https://kubernetes.io/docs/reference/using-api/api-concepts/#resource-versions
10. Kubernetes 文档：服务器端应用与字段所有权，https://kubernetes.io/docs/reference/using-api/server-side-apply/
11. client-go 包文档：工作队列限速器与重试退避，https://pkg.go.dev/k8s.io/client-go/util/workqueue
12. Kubernetes 文档：Operator 模式，https://kubernetes.io/docs/concepts/extend-kubernetes/operator/

---

> [!note] 思考题
> 1. 一个控制器同时管理集群级 CR 和命名空间级子资源，缓存收窄到哪一层才不会破坏它的跨命名空间判断？
> 2. 如果不允许使用 `APIReader`，哪些"写后读"的场景可以靠调整协调顺序消除，哪些只能靠外部系统幂等兜底？
> 3. `MaxConcurrentReconciles` 从 1 调到 5 之后，冲突率上升是必然的吗，还是取决于协调逻辑的分片方式？
> 4. `RequeueAfter` 会清空失败计数，这个行为在"定时对账 + 失败重试"混合的状态机里会掩盖什么问题？
> 5. 把 status 子资源关掉、只用 `Update` 写整个对象，在什么规模下还能接受，代价会从哪里先暴露出来？