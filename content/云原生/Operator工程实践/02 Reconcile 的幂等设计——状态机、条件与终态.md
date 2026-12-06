---
title: "Reconcile 的幂等设计——状态机、条件与终态"
date: 2026-12-01
tags: [Kubernetes, 云原生, 分布式系统, 软件架构]
keywords: [Reconcile, 幂等, ObservedGeneration, Conditions, Phase, 终态, AlreadyExists, CreateOrUpdate, Server-Side Apply, LastTransitionTime, MaxConcurrentReconciles, 部分创建, 状态机]
aliases: []
---

# 02 Reconcile 的幂等设计——状态机、条件与终态

**摘要：**

写 Operator 的第一版通常不难：注册一个 CRD，收到事件就把从属对象创建出来，一切正常。难的是上线半年之后，副本数莫名多出一个、重启一次多出六个孤儿 ConfigMap、某个配置写错的对象在日志里每十六分钟刷一次错误却永远不自愈。这些问题不来自业务逻辑，来自对 Reconcile 调用方式的误解。本文先把调用模型钉死成四个事实——任意次数、同一对象串行而不同对象并发、可能拿到过期数据、可能在任意步骤被中断——并由此推出"每一步都必须能从任何状态继续"这条硬约束，再用一张对照表列出第一版能跑、上生产就炸的八种写法。随后给出三个互相不可替代的幂等做法（查后创建并处理 `AlreadyExists`、用 `CreateOrUpdate` 或 `Patch` 而不是裸 `Update`、写期望状态而不是差量动作），并逐条说明各自防住的是哪一类失效。第四、五、六章处理状态本身：`Phase`、`Conditions`、`ObservedGeneration` 三者分别能回答什么问题，为什么 `ObservedGeneration` 是必需品而不是加分项，永久失败为什么不能返回 `error`，以及失败之后靠什么信号重新开始。第七、八章把视角抬到多对象协调与数量级：部分创建为什么必须是合法中间态、状态聚合如何避免自我触发的写放大，以及三百个 CR 的集群里 Reconcile 频率与 API 写入的实际账。结尾用三个反例收束：内存累加器、永久失败返回 error、`LastTransitionTime` 每轮刷新。

---

> [!info] 本列的边界
> 这一列讲的是"写一个能上生产的 Operator"的工程细节，不是 Operator 是什么、CRD 怎么写。Operator 模式与 CRD 的基础概念见 [[06 Operator 模式与自定义控制器]] 与 [[12 CRD 与 Operator 模式：自定义控制器与扩展 K8s]]，控制器模式的来龙去脉见 [[01 控制器模式与协调循环]] 与 [[09 控制器模式与协调循环：从 Deployment 到 Operator]]，声明式 API 的哲学见 [[02 声明式 API 与面向终态协调：K8s 的核心范式]]。本列内部：`Cache` 与 `Client` 的真实行为见 [[01 controller-runtime 深入——Manager、Cache 与 Client]]，finalizer 与级联删除见 [[03 Finalizer 与 OwnerReference——级联删除与资源回收]]，多版本转换见 [[04 CRD 多版本与 Conversion Webhook]]，Metrics、Event 与 envtest 见 [[05 Operator 的可观测性与测试——Metrics、Event、envtest 与 e2e]]；本篇只在必要处给结论并双链过去。

---

## 第 1 章 副本数自己在涨

### 1.1 一次扩容演练

一支平台团队给训练任务写了个 Operator：一个 `TrainingJob` 自定义资源管一个 Deployment，副本数取自 CR 的 `spec.replicas`。上线三个月没出事，直到季度扩容演练——演练要求把训练任务从 8 卡扩到 16 卡，操作是改 CR 再等状态变绿。操作完成后 Deployment 的副本数确实变成 2（每副本 8 卡），但十分钟后的巡检发现副本数是 3，再过十分钟是 4，直到节点资源耗尽，新 Pod 全部 Pending。

日志里没有一条 error，每一轮 Reconcile 都"正常返回"。出问题的代码只有十几行：先 `List` 当前 Pod，数出数量少于期望，就再创建一个。两件事同时作用才炸——`List` 走的是本地 Cache，Pod 刚创建、缓存还没同步时看到的是旧数量；而"再建一个"是差量动作，不是期望状态。**缓存滞后**一次就多建一个，多出来的 Pod 又触发一次事件，下一轮再数一次。开发阶段完全看不出问题：对象少、手动触发、缓存几乎总是同步的，这三个条件同时成立时，差量动作看起来和期望状态没有区别。

### 1.2 幂等的两层含义

多数人第一次听到"Reconcile 要幂等"，理解成"重复执行不要报错"。这个理解太弱。真正的约束是：Reconcile 可能在任意一个步骤之后被中断，下一次调用面对的是一个只完成了一半的世界，而它必须能从这个世界里继续收敛到目标状态。这句话包含两个方向——重复执行不能累积副作用，中断之后不能丢失判断依据。前者是**幂等**，后者是**可恢复**，两者合起来才构成控制器能上生产的条件。

在数据库世界里这两件事由事务保证。控制器没有事务：它的"写"是一个个独立的 API 调用，没有 commit 与 rollback，也没有隔离级别。Kubernetes 给出的替代方案是重放——把上一轮没做完的事情再做一遍，靠"期望状态不变"保证重复执行的结果相同。因此幂等不是可以事后补的优化项，而是这套机制能成立的地基：地基不牢，重放会放大错误而不是收敛错误。

一个具体的因果回路值得先画出来，见下图。回路的起点是用户改 spec，终点又回到 spec 被重新读取；中间每一次写入都会变成新的输入。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph LR
    U["用户改 spec"] --> E["API Server 写入<br/>resourceVersion 递增"]
    E --> W["Watch 事件进入队列<br/>按 namespace/name 去重"]
    W --> R["Reconcile<br/>读 spec 与集群事实"]
    R --> A["动作：创建 / 更新 / 写 status"]
    A --> E2["新的写入"]
    E2 --> W
    R -.->|"差量动作：结果依赖当前值"| X["回路变成放大器<br/>每转一圈偏一点"]
    R -.->|"期望状态：结果只依赖 spec"| Y["回路是收敛器<br/>每转一圈靠近一点"]

    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2;
    classDef bad fill:#44475a,stroke:#ff5555,stroke-width:2px,color:#ffb86c;
    classDef good fill:#44475a,stroke:#50fa7b,stroke-width:2px,color:#f8f8f2;
    class X bad;
    class Y good;
```

### 1.3 本篇要回答的三个问题

第一个问题是它会被怎么调用。第二个问题是单个步骤怎么做到可重复，也就是三个具体做法各自的适用面。第三个问题是多次调用之间、多个对象之间的状态放在哪里——这是本篇最费笔墨的部分，因为状态表达一旦设计错，幂等做得再好也无法让用户看懂发生了什么。

---

## 第 2 章 调用模型：四个必须接受的事实

设计幂等方案之前，先把"它会被怎么调用"钉死。下面四个事实不是某个框架的实现细节，而是所有"声明式存储 + 事件队列 + 本地缓存"结构的控制器共有的形状。接受它们之后，很多写法自然就被排除了，不需要逐条试错。

### 2.1 事实一：任意次数

触发 Reconcile 的入口比大多数人想象的多。本对象被修改、从属对象被修改、被引用对象被修改，都会产生事件；缓存层有自己的周期性重新同步；返回 `error` 之后有指数退避的重试；API Server 连接重建后的一次全量同步通常会把存量对象重新投递一遍；其他控制器回写同一个对象也会触发；用户用 `kubectl edit` 改一个 annotation 同样算一次。

把这几个入口的量级放在一起，一个对象在稳态下每小时被 Reconcile 几次到上百次都属正常。这个事实的推论很硬：任何"只做一次"的初始化逻辑都不能直接放在 Reconcile 里。常见的错误写法是在函数开头放一个包级布尔量表示"已经初始化过"，进程一重启这个量就归零，而集群里的对象还在，于是初始化被重复执行，第二次、第三次的行为取决于它做了什么——创建资源会撞 `AlreadyExists`，发通知会发三遍，改配置可能把用户手工改过的值覆盖掉。

正确的做法是把"初始化"本身写成幂等操作，或者把"已初始化"这个事实编码进 API 对象（一个 condition、一个 annotation），让下一轮能从集群里读到它。另一个推论是关于开销的：既然绝大多数调用都不会产生任何实际写入，Reconcile 的路径就必须足够便宜——读缓存、算期望、发现没有差异就立刻返回。把昂贵的计算或外部调用放在差异判断之前，等于让几十倍的无用调用去承担这些成本。

| 触发源 | 典型频率（示例量级） | 是否可预测 | 代码里可以假设什么 |
| :--- | :--- | :--- | :--- |
| 本对象 spec 变更 | 由用户与上游系统决定，分钟到天 | 否 | 不能假设"没有变更时不会被调用" |
| 从属对象状态写入 | 每秒到每分钟，与对象数和活跃度成正比 | 大致可估 | 从属对象的任何风吹草动都会叫醒你 |
| 被引用对象变更 | 与引用关系的广度成正比 | 否 | 引用的 ConfigMap、Secret、CR 都可能成为唤醒源 |
| 缓存周期性重新同步 | 十小时量级（带抖动，以对应版本文档为准） | 是 | 长时间没有变更的对象也会被翻出来 |
| 错误退避重试 | 从毫秒级起指数增长，上限千秒量级 | 是 | 只要返回 error，就一定会再来 |

### 2.2 事实二：并发

控制器把事件塞进一个工作队列（workqueue），队列的键是 `namespace/name`。同一个键在同一时刻只会被一个 worker 处理：处理期间来的新事件不会另起一个协程，而是把对象标记为脏，等当前这次结束之后再跑一轮。控制器选项里的最大并发数（`MaxConcurrentReconciles`）默认是 1，调大之后并发的是不同键，同一个对象的两次调用依然不会重叠。

这个设计带来两条必须记住的结论。第一条是同一对象的串行只保证"不重叠"，不保证"看到最新状态"——排队中的事件会被合并，处理过程中发生的多次变更最终只体现为一次重新入队，所以你不能指望"改三次就跑三次"。第二条更重要：不同对象之间**完全并发**。任何跨对象的假设都不成立，包括"对象 A 处理完了对象 B 才会开始"这种看起来无害的直觉。两个 CR 之间的顺序依赖没有语言层面的保证，只能靠条件表达，见第 7 章。

多副本部署时还有一层：同一时刻只有一个副本在真正工作，其余处于待命。这保护了外部副作用不被重复执行，但不改变进程内状态在切换后消失的事实——领导权转移之后，新副本对上一任内存里记过什么一无所知。

| 维度 | 默认行为 | 调大的收益 | 调大的代价 | 调小的代价 | 什么时候值得调 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 同一对象的并发度 | 恒为 1，队列按 key 保证 | 无，它不是性能开关 | 写冲突与重复副作用 | 无，1 已是正确值 | 永远不要试图绕过 |
| 不同对象的并发度 | `MaxConcurrentReconciles` 默认 1 | 互不相关对象的总吞吐线性上升 | API Server 与 etcd 写入压力上升、缓存过期窗口变多、日志交错难读 | 单个 worker 成瓶颈，事件积压推高延迟 | 单对象耗时稳定且对象数上百 |
| 工作副本数 | 领导者选举，单活 | 切换窗口更短 | 切换时的重复工作、外部副作用需额外防护 | 切换期间短暂不可用 | 有明确的高可用要求时 |

同一对象的串行与不同对象的并发，加上中断点，构成下面这张时序图。它解释了一个常见困惑：为什么"我只改了一次 spec，却看到好几次 Reconcile"。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant E as 事件源
    participant Q as 队列（按 key 去重）
    participant A as worker（对象 a）
    participant B as worker（对象 b）
    E->>Q: a 变更
    Q->>A: 投递 a
    E->>Q: a 再次变更（处理中）
    Note over Q: 同 key 只保留一个待处理项
    E->>Q: b 变更
    Q->>B: 投递 b（与 a 并发）
    B-->>Q: 处理完成
    A-->>Q: 处理中进程被驱逐，ctx 取消
    Q->>A: 新进程重新投递 a
    Note over A: 从集群实际状态重新推导
```

### 2.3 事实三：可能拿到过期数据

Reconcile 读对象走的是 Cache，写对象走的是 API Server。这中间隔着一个 informer 维护的本地副本，它通过 list-watch 与 etcd 保持最终一致，而不是强一致。换句话说，控制器不满足"**读到自己刚写的内容**"这条性质：上一轮 `Create` 返回成功，这一轮 `Get` 仍可能返回 `NotFound`；上一轮 `Update` 把副本数改成 4，这一轮读到的还是 2。

这个滞后会造成三类现象。第一类是重复创建：看到"不存在"就去创建，结果撞上 `AlreadyExists`——这不是异常，而是缓存与存储之间时间差的正常表现。第二类是覆盖：读到的 spec 是旧版本，基于旧值构造出一个完整对象再整体写回，等于把用户刚改的字段改了回去。第三类是对已删除对象动手：缓存里还有残留，你去给它建从属对象，结果造出一批没有归属的孤儿。

应对方式有三条，彼此不冲突。不要依赖"刚写的对象立刻能读到"，比如创建完立刻去读回来判断内容；用确定性名字而不是随机后缀，让重复创建变成覆盖或空操作而不是对象增殖；对少数必须强一致的判断，用直连 API Server 的读客户端（`mgr.GetAPIReader()`），代价是绕过了缓存的合并与限流，只适合关键判断，不适合放进每条路径。缓存的具体行为与 `Get`、`List` 在缓存与直连之间的差别，见 [[01 controller-runtime 深入——Manager、Cache 与 Client]]；resourceVersion 与乐观并发的机制见 [[08 ResourceVersion 与乐观并发控制]]，list-watch 的投递语义见 [[06 List-Watch 与 Informer：K8s 的分布式神经系统]]。

### 2.4 事实四：可能在任意步骤被中断

单次 Reconcile 不是事务。进程可能因为 OOM、滚动发布、节点驱逐而消失，`ctx` 可能因为管理器停止、领导权丢失、请求超时而取消，panic 也会让这一次调用半途而废。一个典型的中间态是：ConfigMap 创建成功，Deployment 创建时被 API Server 限流拒绝，进程正好在这一刻被驱逐。下一轮开始时，集群里躺着一个 ConfigMap，没有 Deployment，没有任何地方记录"上一轮做到哪了"。

常见的错误补偿有两类。一类是把补偿放在 `defer` 里——进程被杀时 `defer` 根本不执行，即便执行，补偿本身也可能中途失败，于是补偿逻辑又需要补偿。另一类是维护一个"已完成步骤"列表，问题回到 2.1：这个列表在内存里，进程一换就没了。控制器不追求**回滚**，它追求**收敛**。回滚要求知道"原来是什么样"，而声明式系统里这件事由用户定义的 spec 负责——spec 改了，目标就变了，回滚这个概念在控制器层面被"收敛到最新 spec"替代了。这也是 [[02 声明式 API 与面向终态协调：K8s 的核心范式]] 那套思路在控制器内部的具体投影。

### 2.5 推论：每一步都要能从任何状态继续

把四个事实合起来，得到本篇的中心约束：Reconcile 的每一次执行都必须能**从任意一个中间态继续**，不能依赖"上一次执行完了"。这条约束可以拆成三条可检查的性质。

一是输入只来自两处：`spec`（以及与之等价的声明，比如 annotation 上的配置）和集群的实际状态。任何来自"上一轮函数内部"的变量都不合法，因为它在中断后就消失了。二是输出必须可重放：同样的输入执行两次，集群应该收敛到同一个结果，第二次执行除了幂等的写（无变化的更新、或显式跳过）之外不产生新对象。三是每个外部副作用都要有幂等键或去重手段，发通知、调用云 API、写外部数据库都属于这一类，它们无法靠"再执行一次"变得无害。

一个实用的自检方法：把 Reconcile 里每一个 `return` 之前的最后一步当作进程的死亡点，逐个问两个问题——如果这一轮死在这里，下一轮会不会重复做同一件事？如果会，重复做有害吗？如果这两问的答案让人不安，那个位置就需要把中间态编码进 API 对象。可选的载体有四类：`status.conditions` 面向用户与机器、`annotations` 放私有状态、`ownerReferences` 表达归属以便级联删除、`finalizers` 表达删除闸门。它们的共同点是都能被下一轮读到，都不是执行日志的替代品。

### 2.6 第一版能用、上生产就炸的写法

下面这张表是全篇的引子。左边一列几乎都在第一版里出现过，中间一列解释了它为什么在开发环境看起来是对的，右边一列是它在生产环境里的失效方式。后面的章节会逐条给出替代写法，这张表本身可以当作评审清单使用。

| 写法 | 第一版为什么看起来对 | 生产上怎么炸 | 应该怎么写 |
| :--- | :--- | :--- | :--- |
| 用内存 map 记录"已创建了哪些对象" | 单进程、不重启、对象少 | 重启或领导权切换后全部重做，重复创建、重复通知 | 状态放进 API 对象，或每次从实际对象重新推导 |
| 用 `for i := 0; i < 3; i++` 在函数内重试创建 | 开发时重试总能成功 | 重试无法覆盖进程中断；重试成功的那次与下一轮的创建重复 | 失败就返回，让队列重试；创建用确定性名字加 `AlreadyExists` 分支 |
| 裸 `Update` 整个对象 | 对象由自己独占，没有并发写 | 覆盖其他控制器或用户改的字段；`409` 冲突后整轮失败 | 用 `Patch` 或服务端应用（Server-Side Apply）只声明自己拥有的字段 |
| 用 `GenerateName` 创建从属对象 | 名字不用想，创建即成功 | 每轮可能新建一个，对象无限增殖且无人回收 | 名字从 CR 名派生，保证确定性 |
| 依赖"上一轮结束时的状态"做分支 | 每次调用都紧接着上一次 | 两次之间可能插入无数次事件与中断，分支判断失去意义 | 每轮重新计算期望与实际，只对差异动手 |
| 在 Reconcile 里 `time.Sleep` 等资源就绪 | 等待时间短，看起来没影响 | 占住 worker；并发为 1 时其他对象全部排队 | 返回 `RequeueAfter`，把等待交还给队列 |
| 用 `List` 判断某个对象是否存在 | 对象少、缓存新鲜 | 缓存滞后导致误判；列表可能被分页截断 | 用 `Get` 读单个对象，处理 `IsNotFound` |
| 在 Reconcile 里直接发通知或计费 | 触发次数少，重复看不出来 | 事件风暴与重试导致重复副作用，用户收到多条通知 | 外部副作用加幂等键，或用 outbox 类的持久化中转 |

---

## 第 3 章 三个具体做法与它们的判据

三个做法经常被并列成一份清单，读起来像"任选一种即可"。它们防的不是同一类失效：查后创建防的是**对象增殖**，`Patch` 防的是**字段互踩**，期望状态防的是**重放放大**。三者同时具备才算完整，缺哪一个都会在特定路径上露出口子。

### 3.1 创建前先查，并接受 `AlreadyExists`

创建从属对象的标准路径是三步：`Get` 读一次，`IsNotFound` 说明需要创建，然后 `Create`。这条路径的简化写法漏掉了第三步的异常分支，而那个分支恰恰是生产环境的常态。

```go
cm := &corev1.ConfigMap{}
cm.Name = desiredConfigMapName(job) // 名字从 CR 派生，不用 GenerateName
cm.Namespace = job.Namespace

switch err := r.Get(ctx, client.ObjectKeyFromObject(cm), cm); {
case apierrors.IsNotFound(err):
    // 期望内容必须完全由 spec 推导，不能读 cm 的现有值
    desired := buildConfigMap(job)
    if err := r.Create(ctx, desired); err != nil {
        if apierrors.IsAlreadyExists(err) {
            // 缓存还没看见别人刚创建的对象，这不是错误：
            // 下一轮读到的就是真实内容，再比较差异
            return ctrl.Result{RequeueAfter: time.Second}, nil
        }
        return ctrl.Result{}, err
    }
case err != nil:
    return ctrl.Result{}, err
default:
    // 已存在：比较期望与实际，只对差异动手（见 3.3）
}
```

`IsAlreadyExists` 之所以是常态，有三个来源：缓存滞后于 etcd，上一轮自己创建成功但进程在读完缓存之前被杀，以及别人（运维、其他控制器、GitOps 工具）抢先创建。把这三者都当成"意外错误"去返回 `error`，等于给每一次缓存抖动都安排一次退避重试。

处理这个分支的正确姿势是承认"创建可能失败于已存在"，然后回到主流程的比较逻辑：重新读一次（必要时用直连读），比较内容，内容不同则改，内容相同则视为成功。这里有一个容易踩的坑——把 `AlreadyExists` 当作成功直接往下走，用自己构造的期望内容继续更新，结果把别人写进去的字段覆盖了。判断依据应该是"读到的东西"，不是"我打算写的东西"。

顺带排除一个常见变体：用 `List` 加前缀匹配判断对象是否存在。这个写法的问题不在逻辑，在一致性——`List` 同样走缓存，同样滞后，还要处理分页，并且在大命名空间里代价高得多。单个 `Get` 才是正确的存在性判断。

### 3.2 用 `CreateOrUpdate`/`Patch` 而不是裸 `Update`

裸 `Update` 提交的是整个对象。它的第一个问题在并发：对象被两个人同时改，后提交的人拿到 `409` 冲突，如果代码把 `409` 当作普通错误返回，整轮 Reconcile 白跑。第二个问题在字段所有权：你读到的对象可能已经落后，整对象写回等于把别人在这段时间做的修改抹掉——HPA 改的副本数、用户加的 annotation、准入 webhook 注入的 sidecar，全在覆盖范围里。第三个问题在 status：如果 CRD 没有开启 status 子资源，一次 `Update` 会同时写 spec 与 status，把两个独立的写入路径揉成一次竞争。

`controllerutil` 里的 `CreateOrUpdate` 与 `CreateOrPatch` 把"读—改—写"封装成一次操作，返回的结果（未变、已更新、已创建）可以直接用来发事件。它们适合你独占的对象，比如由这个 CR 派生、没有别人会碰的 ConfigMap。对共享对象，更稳的手段是服务端应用（Server-Side Apply）：客户端只提交自己拥有的字段，声明一个字段管理器（field manager），字段之间的归属由 API Server 记账，冲突变成显式的"字段所有权冲突"而不是静默覆盖。

```go
// 只声明自己拥有的字段：副本数由 HPA 管，这里不写 replicas
deploy := &appsv1.Deployment{
    TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
    ObjectMeta: metav1.ObjectMeta{Name: desiredName, Namespace: job.Namespace},
}
deploy.Spec.Template.Spec.Containers = []corev1.Container{desiredContainer(job)}
if err := r.Patch(ctx, deploy, client.Apply,
    client.FieldOwner("trainingjob-controller"), client.ForceOwnership); err != nil {
    return ctrl.Result{}, err
}
```

`ForceOwnership` 要慎用。它的语义是"这些字段归我，冲突时抢过来"，用在副本数上会导致控制器与 HPA 交替写入、互相打回，表现为副本数在两个值之间来回跳。字段所有权不是技术细节，它是一条组织约定：谁定义这个字段的真相，谁才有资格声明它。设计 CRD 时就该想清楚哪些字段交给控制器管、哪些交给别的组件管，冲突要在字段划分上解决，而不是靠抢。

### 3.3 用期望状态而不是差量动作

**差量动作**有三种典型形态：数值累加（副本数加一、计数加一）、列表追加（往一个列表里再加一条规则）、随机命名创建（`GenerateName`）。它们的共同点是"结果取决于执行时的当前值"，而这正是第 2 章四个事实要否定的东西——当前值可能过期，执行可能重复，次数不可控。

**期望状态**的写法是把目标完整写出来："这个 CR 对应的最终对象集合是什么样"，然后让写入操作去逼近它。它不关心当前有多少个，只关心最终应该是什么样。两者的区别在重放时立刻显现：差量动作重放 N 次偏 N 次，期望状态重放 N 次还是那个目标。

差量动作在有些地方无法避免，比如外部云平台只提供"增加一条规则"的接口。这时要把差量包成一个幂等的集合操作：先读出当前集合，算出差异，再决定加还是删，并给每次操作带上幂等键。外部副作用无法靠"再执行一次"变无害，这一点在第 8 章会算账，它也是 [[03 Finalizer 与 OwnerReference——级联删除与资源回收]] 讨论删除路径时的同一个问题。

还有一类特殊情况：不可变字段。Deployment 的 `spec.selector` 一旦创建就不能改，要变更只能删除重建。删除重建本身就是一个可中断的中间态——旧对象删了、新对象还没建好，进程死了，集群处于"什么都没有"的状态。这不是不能做，而是必须让下一轮能识别并继续：用确定性名字、先查后删、把"重建中"写进 condition，让用户看到系统正在做一件需要两步的事。

### 3.4 三者各防什么

把三个做法的防护面列在一张表里，可以看清它们为什么不能互相替代。判据列的"防不住"尤其重要，它指出了每个做法的边界，也指出了必须靠别的手段补的位置。

| 做法 | 防住的失效 | 防不住什么 | 代价 |
| :--- | :--- | :--- | :--- |
| 查后创建加 `AlreadyExists` 分支 | 对象增殖、孤儿对象、重复创建引发的配额浪费 | 内容漂移（对象在但不合期望）、字段互踩 | 每轮多一次读；需要处理缓存滞后 |
| `CreateOrUpdate` 与 `Patch`/服务端应用 | 覆盖他方字段、`409` 冲突导致的整轮失败、spec 与 status 混写 | 读旧值做决策（读改写之间存在时间窗）、语义错误 | 需要设计字段所有权；SSA 冲突调试成本高 |
| 期望状态而非差量动作 | 重放放大、顺序依赖、中断导致的半步状态 | 期望状态本身算错（依赖时间、随机数、外部未知量） | 需要把目标完整表达出来，部分场景写不出来 |

三者都没有覆盖的一类风险是外部副作用：给用户发通知、调用云 API 创建负载均衡、扣一次计费。这些动作不在 K8s 的存储里，重放它们不会自动收敛。处理方式无非两种，要么给动作本身加幂等键（同一 CR 的同一代只发一次），要么把"要做的动作"先持久化成集群对象再异步执行（outbox 模式）。这部分与可观测性、测试的配合见 [[05 Operator 的可观测性与测试——Metrics、Event、envtest 与 e2e]]，本篇只强调一点：外部副作用是幂等设计里唯一无法靠"重放"兜底的部分。

三个做法在代码里落成一条判断链，见下图。它的顺序是按"风险从高到低"排的：先确定字段所有权，再决定是创建还是更新，最后检查动作是不是差量。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["需要写一个从属对象"] --> Q1{"这个对象只由我独占吗"}
    Q1 -->|"是"| Q2{"对象可能已存在吗"}
    Q1 -->|"否"| SSA["服务端应用<br/>只声明自己拥有的字段"]
    Q2 -->|"可能"| G["Get 一次<br/>IsNotFound 才创建"]
    Q2 -->|"确定不存在"| C["直接 Create<br/>仍要处理 AlreadyExists"]
    G --> Q3{"读完发现有差异"}
    C --> Q3
    Q3 -->|"无差异"| N["什么都不写<br/>直接返回"]
    Q3 -->|"有差异"| Q4{"动作是差量还是期望"}
    Q4 -->|"差量：加一、追加、随机命名"| R["改写为完整期望状态"]
    Q4 -->|"期望"| P["Patch 或 Update"]
    SSA --> Q3
    R --> P

    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2;
    classDef warn fill:#44475a,stroke:#ffb86c,stroke-width:2px,color:#ffb86c;
    class R warn;
```

---

## 第 4 章 状态该用什么表达

`status` 是控制器的输出，也是用户唯一的观察窗口。它有两类读者：人要看原因，机器要可判定的谓词。这两类读者的需求常常被混在一起，于是 status 长成一个字段很多、语义模糊的大对象。Kubernetes 自己在这件事上给出一套相当成熟的三层分工，`Phase`、`Conditions`、`ObservedGeneration` 分别回答三个不同的问题，混用与替代都会出问题。

### 4.1 `Status.Phase`：单一枚举的适用范围

`Phase` 是一个字符串枚举，语义是"对象当前处于哪一个阶段"。它的表达力受限于一个前提：所有状态互斥，且构成一条线性的时间序列。备份任务是一个合适的例子——`Pending`、`InProgress`、`Completed`、`Failed`，任一时刻只可能处于其中一个，并且阶段之间只向前走。

一旦状态不再是线性的，`Phase` 就开始扭曲。三种典型场景：多维并存，比如"运行中且降级"，一个字符串塞不下两个正交事实；回退，比如从 `Failed` 回到 `Running`，这在自愈场景里很正常，但会让"阶段"这个词失去含义；聚合，比如一个 CR 管三个从属对象，每个对象各有自己的进度，单一枚举无法表达"两个好了、一个没好"。

常见的挽救方式是往枚举里拼字符串，`Running-Degraded`、`Running-Degraded-Partial`，一路加下去。这条路走到黑的结果是枚举变成自由文本，机器无法判定，用户无法记忆，代码里全是字符串比较。一旦发现自己在拼接枚举值，就说明这个状态不是一维的，应该换成条件数组。

`Phase` 也不是不能用。它适合作为粗粒度的生命周期标记，供人快速扫一眼，但前提是它是从 conditions 派生出来的投影，而不是唯一真相。Kubernetes 的 Pod 就是这样：`status.phase` 给出高层阶段，`status.conditions` 给出各维度的状态。

### 4.2 `Status.Conditions`：多维状态与时间语义

条件数组是表达多维状态的标准结构。`metav1.Condition` 的字段不多，但每个字段都有明确的读者与更新规则，写错任何一个都会让下游的自动化失效。

| 字段 | 类型 | 读者 | 更新规则 |
| :--- | :--- | :--- | :--- |
| `Type` | 字符串 | 机器 | 固定词表，PascalCase，例如 `Ready`、`Progressing`、`Degraded` |
| `Status` | 三值枚举 | 机器 | 只有 `True`、`False`、`Unknown`，`Unknown` 表示暂时无法判断 |
| `Reason` | 字符串 | 机器 | 稳定的 CamelCase 常量，用来区分同一 `Status` 下的不同原因 |
| `Message` | 字符串 | 人 | 给人看的说明，可以带细节，但不应成为唯一信息源 |
| `LastTransitionTime` | 时间戳 | 人、机器 | 只在 `Status` 真正变化时更新，`Reason` 与 `Message` 变化不算跃迁 |
| `ObservedGeneration` | 整数 | 机器 | 这条条件是基于哪一版 spec 计算出来的 |

几条规则的细节决定了条件能不能被机器可靠消费。

`Type` 必须来自固定词表。把变量拼进类型名（比如把节点名、从属对象名拼成 `NodeReady-xxx`）会让条件的数量随集群规模增长，用户与工具都无法枚举，写进 CRD 的 schema 里也无法约束。要让每个从属对象的状态可见，正确做法是一个聚合条件加一个明细字段，而不是动态生成 N 个条件类型。

`Status` 的三值不是装饰。`Unknown` 的语义是"控制器无法判断"，典型场景是从属对象尚未被观察到、外部依赖暂时不可达。用 `False` 代替 `Unknown` 会把"还不知道"报成"不满足"，依赖这个条件的自动化会提前做出错误决策。反过来，用 `Unknown` 逃避判断也不行——`Ready` 长期停在 `Unknown` 说明控制器根本没在工作。

`Reason` 与 `Message` 的分工是机器与人。`Reason` 属于有限集合，用来做分支判断与告警分组；`Message` 属于自由文本，用来给人解释。把动态内容（数量、时间戳、错误详情的完整堆栈）放进 `Message` 会带来一个隐蔽的副作用：对象内容每轮都变，写入就每轮都发生，watch 事件随之而来。第 7 章会把这条与状态聚合一起讲清楚。

`LastTransitionTime` 的规则是全篇**最容易被写错**的一条，也最值得单独说。它的定义是"状态上一次发生跃迁的时间"，不是"上一次被更新的时间"。只有当 `Status` 从 `True` 变成 `False`（或反之，或变成 `Unknown`）时才应该刷新它。原因与下游用法直接相关：所有基于时间的断言都拿它做分母——"降级持续超过十分钟告警"、"就绪时长占比"、"这次故障从什么时候开始"。如果 `Reason` 变化也刷新时间，那么"缺 Secret"变成"缺 ConfigMap"这种同一状态的换因，会把持续时长清零，告警永远不触发。标准库里的 `meta.SetStatusCondition` 已经实现了这条规则，手写更新逻辑是绝大多数抖动问题的来源。

```go
meta.SetStatusCondition(&job.Status.Conditions, metav1.Condition{
    Type:               "Ready",
    Status:             metav1.ConditionFalse,
    Reason:             "MissingConfigMap",
    Message:            fmt.Sprintf("configmap %q not found", cmName),
    ObservedGeneration: job.Generation,
})
```

正向条件与负向条件要分开。用一个 `Ready` 条件的 `True`/`False` 同时表达"已就绪"与"已降级"，会在需要同时表达"正在推进但已降级"时卡住。常见做法是 `Ready` 表示可用性、`Progressing` 表示是否还在做、`Degraded` 表示是否处于劣化状态，三者正交，各自的 `Reason` 承载细节，聚合工具按优先级取最严重的一条。

### 4.3 `Status.ObservedGeneration`：回答"这是哪一版 spec 的结果"

spec 与 status 是两条独立的写入路径，中间隔着队列与缓存。用户改完 spec，从这一刻到 status 反映新版本之间，存在一个长度不可控的窗口——队列可能积压，控制器可能被限流，进程可能正在重启。在这个窗口里，status 描述的是旧版本的执行结果，但它看起来和"当前"没有区别。

`ObservedGeneration` 就是为这个窗口存在的字段：它是一个整数，记录 status 里那些结果对应的是哪一版 `metadata.generation`。有了它，"status 是否最新"从一个需要猜测的问题变成一个可判定的比较：`status.observedGeneration == metadata.generation` 说明 status 描述的正是当前 spec，不等则说明还有未处理的变更。

它只回答这一个问题，不要拿它当处理进度用。它不表示"处理了百分之多少"，也不表示"从属对象已经就绪"，那两件事由条件承担。三类 generation 的关系与完整用法放在第 6 章。

### 4.4 三者该同时用还是选一个

这三者不是三选一的竞品，而是三个正交的问题。判据可以归结为一句：任何 CR 的 status 都必须有 `ObservedGeneration`；有多个维度的状态就必须有 `Conditions`；只有状态确实线性且互斥时才用 `Phase`，并且它必须是 conditions 的派生投影。

| 表达 | 能回答的问题 | 不能回答的问题 | 何时必须用 |
| :--- | :--- | :--- | :--- |
| `Status.Phase` | 对象整体在生命周期的哪个阶段 | 同时存在的多个维度、各从属对象的独立进度 | 状态确实线性互斥时，作为粗粒度投影 |
| `Status.Conditions` | 每个维度是否满足、为什么、从何时开始 | 这份判断基于哪一版 spec | 任何有多个正交状态或从属对象的控制器 |
| `Status.ObservedGeneration` | status 描述的是哪一版 spec | 处理进度、是否就绪、失败原因 | 任何会被用户修改 spec 的 CR |

下图是一条选择顺序。它从"状态是否互斥"开始问，最后落到"是否需要版本标记"，顺序按"缺了会立刻出错"的程度排列。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["要表达一个状态"] --> B{"状态线性且互斥吗"}
    B -->|"是"| C{"还需要解释原因与时间吗"}
    B -->|"否"| D["用 Conditions 表达多维状态"]
    C -->|"需要"| D
    C -->|"不需要"| E["Phase 够用<br/>但建议从条件派生"]
    D --> F{"用户会改 spec 吗"}
    E --> F
    F -->|"会"| G["必须加 ObservedGeneration"]
    F -->|"不会"| H["仍建议加<br/>成本极低 收益确定"]
    G --> I["status 可被机器判定"]
    H --> I

    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2;
    classDef key fill:#44475a,stroke:#50fa7b,stroke-width:2px,color:#f8f8f2;
    class D,G key;
```

---

## 第 5 章 终态：什么时候该停止重试

控制器的默认行为是"没成功就再来一次"。这个默认在多数场景下是对的，但它有一个隐含前提：再来一次有可能成功。当失败是确定性的，重试就不是耐心，而是噪声——它消耗 API 配额、刷满日志与事件、把真正的信号埋掉，并且给用户一个"系统还在努力"的错觉。

### 5.1 三种停止条件

第一种停止是达成。期望与实际一致，status 已经描述了当前的 `generation`，此时返回空的 `ctrl.Result` 与 `nil`。这里有两个容易忽略的纪律。一是不在成功路径上挂周期性轮询，除非集群之外存在会自行漂移的状态源（例如云上负载均衡被运维手工改过），那种情况下才对账，并且要能说清周期与成本。二是不把"没返回 error"当成成功——如果 status 没有写，机器看来这个对象仍然是未知状态，用户的自动化不会因此推进。

第二种停止是永久失败。判据是**确定性**：同样的输入、同样的集群状态，重复执行一万次结果相同。典型例子包括 spec 里的镜像名不存在且仓库不会自己出现、引用的 CRD 未安装且没有任何路径会安装它、互斥字段被同时设置、控制器的 RBAC 缺少必需权限、控制器二进制与 CRD schema 的版本不兼容。

第三种停止是需要人工介入。它和永久失败的区别在于"会变"，和瞬时失败的区别在于"不会自己变"：等待审批、等待配额提升、等待用户确认一次数据迁移、等待外部系统开通白名单。代码无法推进，但可以准确表达"在等什么"，让用户的动作有明确指向。

剩下的一类才交给重试：API 超时、连接重置、`409` 冲突、限流、临时不可达。这些失败的正确表达是返回 `error`，让工作队列按退避策略再来。

| 类别 | 判据 | 返回值 | 是否重试 | 用户在 status 里看到什么 |
| :--- | :--- | :--- | :--- | :--- |
| 达成 | 期望与实际一致，status 已描述当前 `generation` | 空结果、`nil` | 否，等下一次事件 | `Ready=True` |
| 瞬时失败 | 结果不确定，重放可能成功 | 空结果、`error` | 是，指数退避 | 状态不变（仍是上一轮的结果） |
| 永久失败 | 确定性失败，输入不变则结果不变 | 空结果、`nil` + 条件 | 否，等 `generation` 变化 | `Ready=False`，`Reason` 说明原因 |
| 等待人工 | 需要外部动作才能推进 | 空结果、`nil` + 条件 | 可选低频对账 | `Ready=False`，`Reason` 指出等待项 |

### 5.2 永久失败怎么表达

这一处是全篇最容易被写错的地方，因为它反直觉：**失败时不返回 error**。两种错误写法都很常见，后果不同。

第一种是返回 `error`。工作队列会把它当作"这次没成功"，按指数退避重新排队。退避从毫秒级起、每轮翻倍，十几轮之后撞到千秒量级的上限（以对应版本实现为准），此后每个对象每天大约重试一百次，永不停止。单看一个对象不算多，三百个配置写错的对象合计每天三万余次，每次都完整跑一遍读对象、算期望、失败、写日志；metrics 里的错误计数长期非零，告警阈值形同虚设，运维学会的第一件事是把这条告警静音。

第二种是返回 `nil` 但什么都不写。这比报错更隐蔽：用户在 `kubectl get` 里看到一片空白的 status，既不知道系统在做什么，也不知道自己做错了什么，支持成本全部转嫁给运维。控制器对用户的责任不止"不出错"，还包括"把判断依据写下来"。

正确的写法是把失败写进条件，然后正常返回。

```go
if reason, ok := validateSpec(&job); !ok {
    prev := meta.FindStatusCondition(job.Status.Conditions, "Ready")
    willTransition := prev == nil || prev.Status != metav1.ConditionFalse || prev.Reason != reason.Code
    meta.SetStatusCondition(&job.Status.Conditions, metav1.Condition{
        Type:               "Ready",
        Status:             metav1.ConditionFalse,
        Reason:             reason.Code, // 稳定的 CamelCase 常量，例如 InvalidSpecification
        Message:            reason.Text,
        ObservedGeneration: job.Generation,
    })
    // 只在状态跃迁时发一次事件，避免事件风暴
    if willTransition {
        r.Recorder.Eventf(&job, corev1.EventTypeWarning, reason.Code, "%s", reason.Text)
    }
    if err := r.Status().Update(ctx, &job); err != nil {
        return ctrl.Result{}, err // 写状态失败才需要重试
    }
    return ctrl.Result{}, nil
}
```

这段代码里有三个细节值得单独看。条件与事件都要写，但事件只在跃迁时发，否则用户会在事件列表里看到同一个错误刷屏——事件本身也会占用 API 存储并触发 watch。`ObservedGeneration` 要跟着填，这样用户能判断这条失败结论是不是基于自己刚改的那一版 spec。最后，写 status 失败要返回 `error`，因为那是真正的瞬时失败，与业务判断无关。

### 5.3 如何从永久失败恢复

永久失败的"永久"是有条件的：条件就是输入不变。只要输入变了，就应该重新开始。恢复的唤醒源有三类。

`spec` 变化是最自然的一类。用户改了配置，`metadata.generation` 递增，`status.observedGeneration` 不再相等，下一轮就会重新处理。这里有一个前提：这次变更必须能触发 Reconcile，默认谓词是放行的，但如果用了 `GenerationChangedPredicate`，annotation 与 label 的变化会被过滤掉，靠改 annotation 来恢复的方案就失效了。谓词的选择要和恢复方案一起设计。

依赖对象出现是第二类。如果失败原因是"引用的 ConfigMap 不存在"，那么当有人创建了这个 ConfigMap，控制器应该被叫醒。前提是它 watch 了这个类型，并且能把 ConfigMap 映射回依赖它的 CR——`Owns` 只覆盖自己创建的从属对象，被引用的外部对象需要显式的 `Watches` 加索引。没有 watch 的情况下，只能等下一次周期性同步，最长可能等十小时。

外部状态变化是第三类。云上的配额、证书签发、IP 分配都不会在 K8s 里产生事件，只能靠定时对账：在永久失败或等待状态上返回一个 `RequeueAfter`，周期按外部系统的变化速度定，几分钟到几十分钟都合理。这是唯一应该主动轮询的场景。

还有一个实用手段是重试标记：在 CR 上加一个 `operator.example.com/retry-token` 的 annotation，用户改它的值就能强制重试，不必找到一个语义上说得通的 spec 字段去改。这个手段要配合自定义谓词，否则 annotation 的变化会被过滤掉。

反过来有两个必须避免的写法。一是用条件做短路判断——"上次已经标记失败，这次直接返回"，这会把"等 spec 变化再重试"变成"永远不重试"，恢复路径被自己堵死。二是失败后清空 status，用户失去上下文，下一次失败又要重新收集证据。

### 5.4 返回语义与状态机

把三种停止条件与瞬时失败放在一起，控制器的状态集合可以用一张状态机描述。图中的每个终态都不是"程序结束"，而是"等待一个特定的唤醒信号"，这正是它与传统脚本的区别。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    state "收敛中" as Reconciling
    state "就绪" as Ready
    state "等待依赖" as Blocked
    state "永久失败" as Failed

    [*] --> Reconciling
    Reconciling --> Ready: 期望达成且 status 已写
    Reconciling --> Blocked: 依赖未就绪，写条件后返回 nil
    Reconciling --> Failed: 确定性失败，写条件后返回 nil
    Reconciling --> Reconciling: 返回 error，进入退避重试
    Blocked --> Reconciling: 依赖出现或 generation 变化
    Failed --> Reconciling: generation 变化或人工重试标记
    Ready --> Reconciling: spec 变更或从属对象漂移

    classDef good fill:#44475a,stroke:#50fa7b,stroke-width:2px,color:#f8f8f2
    classDef hold fill:#44475a,stroke:#ffb86c,stroke-width:2px,color:#ffb86c
    class Ready good
    class Blocked,Failed hold
```

---

## 第 6 章 `ObservedGeneration` 的完整三段逻辑

4.3 回答了为什么需要这个字段，这一章回答怎么用对。三段逻辑的顺序与位置比字段本身更重要：写早了一轮，用户会看到虚假的"已完成"；写漏了一处，下一轮会跳过本该做的事；写错了版本，整个判断链条从头到尾都是错的。

### 6.1 比对、处理、回写

```go
func (r *TrainingJobReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    var job v1alpha1.TrainingJob
    if err := r.Get(ctx, req.NamespacedName, &job); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }

    // 第一段：捕获这一轮实际处理的是哪一版 spec
    gen := job.Generation

    // 第二段：按 spec 收敛从属对象；任何未完成的动作都不允许推进版本标记
    if res, err := r.reconcileDependents(ctx, &job); err != nil || !res.IsZero() {
        return res, err
    }

    // 第三段：结果已经写进 status 之后，才把 observedGeneration 推到这一版
    if job.Status.ObservedGeneration != gen {
        job.Status.ObservedGeneration = gen
        if err := r.Status().Update(ctx, &job); err != nil {
            return ctrl.Result{}, err // 写失败就当作没处理完
        }
    }
    return ctrl.Result{}, nil
}
```

第一段的写法值得强调：`gen` 要在读到对象的那一刻捕获，而不是在写回时重新读 `job.Generation`。两者可能不同——Reconcile 执行期间用户完全可能再改一次 spec。如果写回时用的是新读到的值，你就在 status 里声称"这一版处理完了"，而实际上处理的是上一版，这比没有字段更糟。正确的语义是：我处理的是 `gen`，所以我把 `gen` 写进去。

第二段的判断也容易写错。`reconcileDependents` 返回的"有未完成动作"不一定是错误，可能是"等待依赖"（第 5 章的状态机里那条边）。只要还有未完成的动作，就不能推进版本标记，因为 status 里那些结果没有覆盖这一版 spec。

第三段的**顺序不能反**。先把结果写进 status，再推进 `observedGeneration`，两者最好在同一次写入里完成。分开写会出现一个短暂窗口，其中 `observedGeneration` 已经前进、条件还是旧的，任何在这个窗口里读到对象的自动化都会误判。

### 6.2 前提：status 子资源

这套逻辑成立的前提是 CRD 开启 status 子资源。不开的后果非常隐蔽：每次写 status 都会让 `metadata.generation` 递增，于是"status 描述哪一版 spec"这个判断永远为假——你写一次 status，`generation` 就加一，`observedGeneration` 又落后了，控制器只好再处理一次，形成自激的写入环。表现是 CPU 不高但 API 写入持续不断，日志里每轮都"发现新版本"，而用户看不到任何变化。

开启子资源之后还有两个附带变化要记住。`kubectl apply` 与 `kubectl replace` 不再会波及 status，因为 status 是独立子资源，对 spec 的写入不触碰它；status 的写入只能通过 `/status` 端点，controller-runtime 的 `Status().Update` 与 `Status().Patch` 走的就是这条路径。历史对象在开启子资源之前写入的 status 不会被迁移，升级时需要一次对账，把 `observedGeneration` 补成当前 `generation`，否则所有老对象都会被当作"有待处理的新版本"重新跑一轮。

### 6.3 不这么做的现场

用户把 spec 里的镜像 tag 改掉，然后在 CI 里跑 `kubectl wait --for=condition=Ready`，一秒就返回成功——因为 status 还是上一版的 `Ready=True`。用户的判断是"已经生效"，实际上控制器还在处理，几分钟后新 Pod 拉取失败，问题暴露在下游环境。rollout 工具也是同样的逻辑：看到 Ready 就推进下一步，把一个坏版本推到了下一个环境。

这个现场的关键不是用户粗心，而是 status 缺少一个可判定的"新鲜度"标记。Kubernetes 生态里的很多工具已经默认按这个字段判断，控制器不写它，等于让工具在旧数据上做决策。

更隐蔽的版本出现在部分处理。用户改了三个字段，控制器处理了两个，第三个因为依赖缺失没有处理，但 status 顶层整体前进了。此时 `observedGeneration == generation` 成立，所有基于这条比较的自动化都认为"最新 spec 已被完整处理"，而实际上有一条分支从未执行。避免它的办法是把"推进"的粒度做细：顶层只在全部处理完成时推进，每条条件各自带 `observedGeneration` 表示自己基于哪一版。

### 6.4 部分失败与推进边界

推进的语义只有一种：status 里描述的结果已经覆盖到这一版 spec。它不表示"我读到了这一版"，也不表示"我检查过了"。把握住这条语义，边界就清楚了：任何一步失败、任何一步在等待、任何一步只完成了一半，都不推进。

聚合多个从属对象时，有三种策略可选。全有或全无，最严格，适合强一致语义；条件级版本，顶层只表示"全部处理完"，每条条件表示自己的版本，适合需要精细解释的场景；什么都不推进，最保守，但会让 status 长期落后于实际，用户失去信心，不建议。

不要额外加一个布尔字段表示"已处理"。它和 `observedGeneration` 的语义重叠，而且更容易写错——spec 变更时忘了清零，下一轮就会跳过；多个字段之间的一致性还要靠额外的代码维护。一个整数能表达的事，不要用两个字段表达。

### 6.5 三级 `generation` 的关系

| 字段 | 由谁维护 | 何时变化 | 读者用它做什么 | 用错的后果 |
| :--- | :--- | :--- | :--- | :--- |
| `metadata.generation` | API Server | spec 变更时递增（status 子资源开启后，status 写入不递增） | 判断对象被改动过几次 | 把它当版本号发给用户会误导，它是单调计数不是语义版本 |
| `status.observedGeneration` | 控制器 | 处理完成并写入 status 之后 | 判断 status 是否覆盖当前 spec | 写早了变成虚假完成，写漏了永远不重试 |
| `conditions[].observedGeneration` | 控制器 | 设置该条件时 | 判断这条结论基于哪一版 spec | 不填会让工具把旧结论当新结论 |

---

## 第 7 章 多对象协调的幂等

一个 CR 管多个从属对象时，幂等的要求从"单个动作可重放"上升到"任何子集都能被识别并继续"。这是多对象协调里最容易被低估的一条，也是很多控制器在扩容演练、节点驱逐、滚动发布之后留下残留资源的根源。

### 7.1 部分创建是合法的中间态

三个从属对象（Deployment、Service、ConfigMap）在 API 层面互不依赖，任何时刻可能存在的组合有八种。除了全有与全无，其余六种都是系统正在收敛的合法状态。设计要求是：这六种状态都能被 status 描述、都能被下一轮继续推进、都不应该让用户看到"失败"。

实现上的含义很直接：每轮 Reconcile 重新计算期望集合与实际集合的差，而不是记录"这一轮创建第几个"。判断依据是实际集合，它的来源是 `Get` 与 `List`，可能滞后，所以"部分创建"的识别本身也可能晚一轮——这没有关系，下一轮会修正。真正要避免的是把"这一轮创建了哪些"写进内存或 annotation，那等于用执行日志代替状态。

一个常见的错误是提前返回。第一个对象创建失败就直接 `return err`，后面两个对象根本没机会落地，于是每一轮都在同一个位置失败，系统永远停在"只有一个对象"的状态。正确做法是尝试全部，最后聚合错误，让能成功的先成功。

### 7.2 创建顺序无关的设计要求

Kubernetes 的对象引用不做存在性校验：Pod 可以引用一个还不存在的 ConfigMap，结果是 Pod 起不来，而不是创建被拒绝；Service 的 selector 可以指向还不存在的 Pod，端点列表先为空，稍后自动补上。这个设计让创建顺序在 API 层面无关紧要，运行时依赖由 kubelet 与端点控制器在稍后解析。

有两个例外要提前想清楚。自建的准入 webhook 如果在创建时校验引用是否存在，就把顺序依赖重新引入了，并且这种校验在并发场景下必然会偶发失败；不可变字段与默认值也可能让"先创建的那个对象"决定后续对象的形状，比如 Deployment 的 selector 一旦创建就固定，模板必须按它来构造。

```go
var errs []error
for _, obj := range desiredObjects(job) {
    if err := r.apply(ctx, obj); err != nil {
        errs = append(errs, fmt.Errorf("apply %T %s: %w", obj, obj.GetName(), err))
    }
}
if len(errs) > 0 {
    return ctrl.Result{}, errors.Join(errs...) // 一个失败不拖住其他对象
}
```

聚合错误的写法和第 5 章的返回语义是配套的：本轮返回错误，因此不写 status，下一轮重新计算。宁可多算一次，也不要在信息不全时写一个"看起来正常"的 status。

### 7.3 依赖顺序的两种处理

隐式处理是创建完依赖对象就返回，靠事件在依赖就绪时把父对象唤醒。它的前提是事件一定会有：`Owns` 覆盖自己创建的从属对象，被引用的外部对象要用 `Watches` 加索引映射回 CR。如果依赖来自另一个系统——云厂商分配 IP、证书签发、外部 DNS 记录——K8s 里不会有事件，隐式方案不成立。

显式处理是把"在等什么"写成条件，例如 `Ready=False`、`Reason=DependencyNotReady`、`Message` 指出缺哪个对象，可选地加一个 `RequeueAfter` 作为兜底对账。显式方案的价值不在技术效率，在可解释性：用户 `kubectl describe` 能看到卡在哪一步、等了多久、缺什么。

两类反例都出在"等待"上。在 Reconcile 里用 `wait.Poll` 或 `time.Sleep` 等依赖就绪，会占住 worker 直到超时；并发为 1 时整个控制器被串行化，其他对象全部排队；如果依赖恰好要靠本控制器的另一条分支创建，还有死锁风险。只靠 `RequeueAfter` 轮询而不 watch，则把延迟固定成周期，浪费调用又慢一拍；作为外部依赖的兜底可以接受，作为内部依赖的主要机制不合适。

| 依赖类型 | 事件是否可得 | 推荐处理 | 代价 |
| :--- | :--- | :--- | :--- |
| 自己创建的从属对象 | 可得，`Owns` 即可 | 隐式，下一轮补齐 | 依赖 kind 注册与 RBAC |
| 被引用的 ConfigMap、Secret | 可得，需要 `Watches` 加索引 | 隐式，索引映射回依赖它的 CR | 索引设计成本，映射函数要处理一对多 |
| 另一个 CR 的就绪状态 | 可得，`Owns` 或 `Watches` | 显式条件加隐式唤醒，两者并用 | 条件设计成本 |
| 云资源、证书、DNS 等外部系统 | 不可得 | 显式条件加 `RequeueAfter` 对账 | 轮询的延迟与调用成本 |

### 7.4 状态聚合的稳定写法

多对象协调的输出是一组条件：每个从属对象一条，加一条聚合的 `Ready` 取最严重的那条。这个结构本身没有问题，问题出在写入的稳定性上。

`Message` 里放动态内容是最常见的坑。写一句"3 个从属对象中 2 个已就绪"，每次其中一个的进度变化，字符串就变，对象内容就变，status 就要写一次，watch 就投递一次事件，控制器就被叫醒一次。对象越多，这个自激回路的频率越高，而你从这些写入里得不到任何新信息——第 8 章会把这条回路算成具体的数字。

三种应对方式按成本从低到高排列。**写前比较**，用 `reflect.DeepEqual` 对比新旧 status，没变就不写，这是最通用的兜底；把动态信息放进一个不参与条件判断的明细字段，让它随条件一起更新但不影响条件的稳定性；条件里只放稳定信息，动态计数交给用户从明细里自己看，代价是可读性略差。

还有一个细节是条件数组的顺序。`meta.SetStatusCondition` 会保留已有顺序、把新条件追加到末尾，这比每轮重建整个数组稳定得多——重建会让顺序在序列化层面反复变化，同样造成无意义的写入。聚合条件的 `Reason` 应该取最严重或最先未满足的那一个，而不是把所有原因拼成一个字符串，拼接出来的值集合无限大，机器无法判定，用户也无法据此配置告警。

下面这张图把多对象协调的循环与状态聚合画在一起。要点是循环的每一轮都只看"当前实际集合"，而不看"上一轮做到哪"。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    R["Reconcile 开始"] --> L["读取 CR 与实际从属对象<br/>可能滞后一轮"]
    L --> D["计算期望集合与实际集合的差"]
    D --> Q{"有差异吗"}
    Q -->|"没有"| AGG["聚合条件：全部就绪"]
    Q -->|"有"| ACT["对每个差异分别动手<br/>收集错误 不提前返回"]
    ACT --> PAR{"部分成功"}
    PAR -->|"是"| MID["合法中间态<br/>写条件说明在等什么"]
    PAR -->|"否"| ERR["聚合错误返回<br/>本轮不写 status"]
    MID --> AGG2["聚合条件：未就绪<br/>Reason 取最严重的一条"]
    AGG --> W["写 status：observedGeneration 推进"]
    AGG2 --> W2["写 status：observedGeneration 不动"]
    ERR --> RE["队列重试<br/>下一轮重新计算"]
    W --> R2["等下一次事件"]
    W2 --> R2
    R2 --> R

    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2;
    classDef ok fill:#44475a,stroke:#50fa7b,stroke-width:2px,color:#f8f8f2;
    classDef wait fill:#44475a,stroke:#ffb86c,stroke-width:2px,color:#ffb86c;
    class W ok;
    class MID,W2 wait;
```

---

## 第 8 章 量化：调用频率与状态写入的压力

下面所有数字都是示例推算，用来比较相对量级与因果方向，不对应任何真实集群的测量结果，也不能用于容量规划。推算的假设会逐条写出来，读者可以按自己的规模替换参数重算。

### 8.1 频率账

设一个中等规模的集群：三百个 `TrainingJob`，每个管一个 Deployment，每个 Deployment 八个 Pod；控制器通过 `Owns` 监听 Deployment 与 Pod；单次 Reconcile 平均耗时二百毫秒；最大并发保持默认的一。

| 触发源 | 单个对象每小时次数 | 三百个对象合计每秒 | 说明 |
| :--- | :--- | :--- | :--- |
| 用户改 spec | 0.1 | 约 0.008 | 由人工操作与上游系统决定，通常极少 |
| Deployment 状态写入 | 120 | 约 10 | 按每三十秒一次估算，扩缩容与滚动发布时高得多 |
| Pod 状态写入 | 960 | 约 80 | 每个 Job 八个 Pod，每个 Pod 每三十秒一次 |
| 缓存周期性同步 | 0.1 | 约 0.008 | 十小时一次，可忽略 |
| 合计 | 约 1080 | 约 90 | 其中九成来自从属对象的状态变更 |

结论很直接：Reconcile 的主要触发源不是用户，而是从属对象的状态写入。一个控制器监听的 kind 越宽，被叫醒的次数越多，"用户改一次 spec 只跑一次"的直觉就越离谱。

### 8.2 状态写入的放大

在每秒九十次事件的前提下，如果每一轮 Reconcile 都写一次 status，就是每秒九十次写入，折合每天七百七十多万次。每一次写入都递增 `resourceVersion`，并向所有 watch 该类型的客户端投递一次事件——包括这个控制器自己。于是每一轮执行都会给下一轮制造一个新事件，形成反馈。

工作队列的吞吐是这条回路的上限。单 worker、每次二百毫秒，吞吐是每秒五次；输入是每秒九十次，按键去重之后队列里最多积压三百个对象，一轮完整扫过需要一分钟左右。积压意味着延迟：用户改完 spec，status 可能几分钟都不更新，而这段时间里 `observedGeneration` 恰好是"status 还没描述新版本"的证据。这条算术同时解释了 4.3 为什么需要那个字段，以及 2.3 的缓存滞后在生产规模下有多真实。

谓词能挡住一部分自激。`GenerationChangedPredicate` 会让"只有 status 变化"的更新事件被过滤，从而切断"写 status 触发自己"的回路。它的代价是同时过滤掉 annotation 与 label 的变化，依赖这些字段做配置的控制器会因此丢事件。谓词不是免费的加速开关，它改变的是"什么算一次有意义的变更"，这个定义必须与业务语义一致。

| 场景 | 每轮 status 写入次数 | 事件率（每秒） | 队列延迟 | 结果 |
| :--- | :--- | :--- | :--- | :--- |
| 写前比较，无变化不写 | 约 0.1 | 约 9 | 秒级 | 可接受 |
| 每轮都写一条条件 | 1 | 约 90 | 分钟级并持续恶化 | 状态可信度下降 |
| 每轮刷新 `LastTransitionTime` | 1 到 2，且自激 | 180 以上 | 永不收敛 | 控制器自己把自己打满 |

### 8.3 幂等设计同时是性能设计

把上面的账收拢，会得到一条与直觉相反的结论：为了性能该做的事，和为了幂等该做的事，是**同一批**。写前比较差异是幂等；只写自己拥有的字段是幂等；永久失败不重试是幂等；条件稳定不抖动也是幂等。它们同时把 API 写入量压到了必要的水平。

这也是控制器作者最容易忽略的一层。业务逻辑正确、单元测试通过、手工验证没问题，但上线之后写入量随对象数放大，最终在某个规模上把 API Server 与自己的队列一起拖垮。规模不是靠调大并发解决的，并发只提高处理速度，不减少事件量；减少事件量要靠谓词、写前比较与正确的返回语义。

---

## 第 9 章 三个反例

三个反例都来自真实项目的典型写法，它们的共同点是把"进程内的、瞬时的、每轮"的东西，当成了"集群里的、持久的、跨轮"的东西。判断一个字段该放在哪里，问一句"进程重启之后它还有效吗"通常就够了。

### 9.1 内存累加器

```go
// 记录每个 CR 已经创建过几个从属对象
var createdCount = map[types.NamespacedName]int{}
```

症状是滚动发布之后所有对象被"重新创建"一遍：计数器从零开始，代码认为一个对象都没建过，于是又建了一批，撞上 `AlreadyExists` 之后被当作错误返回，进入退避；或者更隐蔽的情况是创建成功但内容不同，版本被悄悄改回默认值。

根因是跨轮次的记忆放在了进程里。领导权切换、进程重启、扩副本都会让它消失，多副本时还会有两份互不一致的记忆。正确写法是**不记忆**——每轮从实际对象推导。确实需要记忆的场景（例如"这条外部通知已经发过"）要把记忆写进 API 对象，并且让幂等键来自 `generation`，这样 spec 一变就等于换了一个键，天然重新开始。

### 9.2 永久失败返回 `error`

症状是某个对象的 spec 写错之后，日志每十六分钟左右刷出一条完全相同的错误，metrics 里错误计数恒定非零，告警因为长期存在被静音，真正出故障时没人注意到。

根因是把确定性失败交给了不确定性重试。退避策略的存在是为了应对"再来一次可能成功"，它无法区分"网络抖了一下"与"这个镜像永远不存在"。正确写法见 5.2：写条件、发一次事件、返回 `nil`，把重试的触发条件交给 spec 变更或依赖对象出现。

### 9.3 `LastTransitionTime` 每轮刷新

症状是 `kubectl get -w` 里 status 每秒钟都在变；监控里"降级持续超过十分钟"的规则永远不触发；变更审计里能看到大量状态跃迁，其实同一状态从未变化；API Server 的写入量与 watch 流量随对象数上升，并且出现自激。

根因通常是一行手写的时间赋值：

```go
cond.LastTransitionTime = metav1.Now() // 每轮都执行
```

或者自己实现的 set 条件函数在合并时没有比较 `Status`。正确写法是用 `meta.SetStatusCondition`，它在 `Status` 未变化时保留原有的时间；再用写前比较兜住 `Message` 的动态内容。这条规则的价值在于它守护的是"时间"这个语义——所有基于持续时长的告警、SLO 与审计，都建立在"状态跃迁时才记录时间"这个前提上。

### 9.4 回到前提

回到开头那次扩容演练。副本数自己在涨，表面上是缓存滞后，实际上是一个更基本的错误：把"当前值"当成了决策依据。控制器能上生产的前提，是它的每一次执行都只依赖 spec 与集群事实，并且每个中间态都能被下一轮识别。

三样东西构成了这个前提。**状态必须在 API 里**，进程内的一切都不可信；动作必须可重放，差量的、随机的、依赖次数的写法都要改写；结果必须可判定，条件加 `observedGeneration` 让"是否处理完"从一个猜测变成一次比较。三者缺一个，系统就会以某种方式退化：缺状态会重复创建，缺重放会放大偏差，缺可判定则用户永远不知道发生了什么。

控制器写起来像脚本，跑起来像分布式系统。这两件事的落差，就是本篇反复强调幂等的原因。把 Reconcile 当纯函数写，把状态当数据建模，剩下的问题大多会自己消失。

---

## 参考资料

1. Kubernetes API Conventions：status、conditions 与 `observedGeneration` 的约定，[kubernetes/community](https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md)
2. 自定义资源与 status 子资源，[Kubernetes 文档](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/)
3. 服务端应用（Server-Side Apply）与字段所有权，[Kubernetes 文档](https://kubernetes.io/docs/reference/using-api/server-side-apply/)
4. API 概念：resourceVersion 与乐观并发，[Kubernetes 文档](https://kubernetes.io/docs/reference/using-api/api-concepts/)
5. Operator 模式，[Kubernetes 文档](https://kubernetes.io/docs/concepts/extend-kubernetes/operator/)
6. 控制器与声明式 API 的基本模型，[Kubernetes 文档](https://kubernetes.io/docs/concepts/architecture/controller/)
7. `sigs.k8s.io/controller-runtime/pkg/reconcile`，[包文档](https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/reconcile)
8. `sigs.k8s.io/controller-runtime/pkg/controller`：并发度与限速器，[包文档](https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/controller)
9. `k8s.io/client-go/util/workqueue`：按 key 去重与退避，[包文档](https://pkg.go.dev/k8s.io/client-go/util/workqueue)
10. `k8s.io/apimachinery/pkg/api/meta`：`SetStatusCondition`，[包文档](https://pkg.go.dev/k8s.io/apimachinery/pkg/api/meta#SetStatusCondition)
11. `k8s.io/apimachinery/pkg/apis/meta/v1`：`Condition` 类型定义，[包文档](https://pkg.go.dev/k8s.io/apimachinery/pkg/apis/meta/v1#Condition)
12. Kubebuilder 书：控制器实现，[book.kubebuilder.io](https://book.kubebuilder.io/cronjob-tutorial/controller-implementation)

---

> [!note] 思考题
> 1. 如果某个从属对象的创建需要三分钟（例如云上负载均衡），而 CR 的 spec 在这三分钟里被改了两次，你希望 status 如何表达这段历史，`observedGeneration` 够用吗？
> 2. 把"永久失败"与"瞬时失败"的判据写成代码时，哪些信息是控制器能拿到的，哪些必须由用户声明？能否让 CRD 自己带一个"失败是否可重试"的标记？
> 3. 条件里的 `Message` 带上"2/3 就绪"这类计数会引发写放大，但用户确实想看到进度。有没有既不抖动又能表达进度的字段设计？
> 4. 多对象协调中，如果用户手工删掉了 Service，控制器应该立即补回来，还是先确认用户意图？这条判断该由谁负责？
> 5. 假设控制器要管理一千个 CR，`MaxConcurrentReconciles` 调到 20 之后，你预期最先出问题的是 API Server 限流、缓存滞后，还是代码里的共享状态？