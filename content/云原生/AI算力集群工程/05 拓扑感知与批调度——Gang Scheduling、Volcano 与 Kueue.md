---
title: "**拓扑感知**与批调度——Gang Scheduling、Volcano 与 Kueue"
date: 2026-12-01
tags: [Kubernetes, 调度, 云原生, GPU]
keywords: [Gang Scheduling, PodGroup, minMember, Volcano, Kueue, ClusterQueue, ResourceFlavor, DRF, 拓扑感知, 批调度]
aliases: []
---

# 05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue

**摘要：**
kube-scheduler 的决策都建立在一个前提上：Pod 是自足的调度单位，可增量进入、可被任意替换，放进去几个就提供几份服务。在线服务确实如此，多机训练不是——一个 8 卡任务被放进去 7 个 Pod 之后，那 7 张卡不再产出任何有效算力，它们只是在等第 8 个。本文从这个前提错位出发，先拆解默认调度器跑不了训练的三种缺失：没有整组原子调度导致的占卡死锁、没有队列与配额导致提交顺序决定成败、没有拓扑感知导致通信路径退化，并用两个算例说明碎片如何把利用率打穿；随后对比 Gang Scheduling 的两条实现路径——调度器层的 PodGroup 原子绑定与准入层的 Workload 门控，给出对照表与 `minMember` 配错的三种后果；再拆开 Volcano 的会话式调度、队列四态、插件框架与 DRF 公平性算例，以及 Kueue 的三对象模型、配额预留两阶段与 ResourceFlavor 的节点标签绑定；最后落到拓扑感知的三条落地做法、硬绑定与软偏好的判据、队列划分的三种代价与双重约束问题，并列出五类把集群锁死的反例。

> [!info] 本篇的边界
> 本文只讨论"训练型批任务"与"在线服务"在调度语义上的差异，以及为弥补这种差异而叠加的两类组件。通用的调度器机制——Filter 与 Score、绑定周期、亲和与拓扑分布、优先级与抢占——见 [[05 Scheduler 调度流程与算法]] 与 [[11 Scheduler 调度算法：预选、优选与扩展机制]]，这里只保留与"整组任务"直接相关的部分。单卡切分、设备插件与 MIG 的行为见 [[04 GPU 调度——Device Plugin、MIG 与共享方案]]；节点间互联的带宽账见 [[02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账]]；跨团队的配额治理与隔离强度见 [[06 多租户隔离与配额治理]]。

---

## 第 1 章 一个 Pod 一个 Pod 地调度，为什么跑不了训练

### 1.1 两种负载的调度假设

kube-scheduler 的设计前提藏在它的数据结构里：调度缓存维护的是"每个节点已分配 requests 的总和"，待调度队列里排的是一个个互不相识的 Pod，Filter 与 Score 的输入是一个 Pod 加一批节点，输出是"这个 Pod 去哪"。整条链路上没有任何一处知道，某个 Pod 与另外七个 Pod 属于同一个训练任务，更不知道它们必须同时落地才有意义。

这个前提对在线服务成立，而且成立得很彻底：无状态副本之间没有契约，20 个副本能给多少请求，19 个副本给的比例上就是 95%，扩到 60 个就是三倍，中间任何时刻都不存在"部分副本有害"的状态。训练任务把这三条全部推翻：成员之间有角色分工与集合通信，第 8 个成员缺席意味着第 7 个成员的梯度无法完成一次 all-reduce，于是产出归零；成员不可增量替换，替换一个成员要整个任务重来（从 checkpoint 恢复）；成员之间的物理位置直接决定吞吐，跨一层交换机与同机 NVLink 之间的带宽差可以达到一个数量级。

把这两种负载的差异列成一张表，后文所有的机制都能在里面找到落点：

| 维度 | 在线服务 | 多机训练任务 |
| :--- | :--- | :--- |
| 最小可用单位 | 1 个副本 | 全部成员，或经过算法确认的 minMember |
| 成员之间 | 无契约、可异构 | 有角色、有集合通信、卡型与拓扑需等价 |
| 部分成功的价值 | 容量按比例下降 | 直接归零，且持有着资源 |
| 失败语义 | 摘掉单个 Pod 即可 | 整组重来，从 checkpoint 续 |
| 调度目标 | 填满、打散以容灾 | 成组、聚拢以省通信 |
| 关键约束 | cpu、memory 两个维度 | 卡型、卡间互联、节点间网络、拓扑域 |
| 时间尺度 | 秒到分钟 | 小时到天 |

### 1.2 没有 gang：7 张卡占着不干活

缺 gang 调度时最典型的现场，是一批任务同时"半启动"：日志里看不到报错，`kubectl get pods` 里每个任务都有几个 Running、几个 Pending，监控上集群的 GPU 分配率是满的，但没有任何一个任务在收敛。

原因不是调度器算错了，而是它太老实。它按顺序为每个 Pod 找节点，找到一个就绑一个，绑完就完事；它没有能力也不被期望去检查"这个 Pod 的七个兄弟还有没有地方去"。于是三个需要 8 个整节点的任务在某一个时间窗里交错提交，调度器挨个放行，甲拿到 6 个节点、乙拿到 5 个、丙拿到 5 个，16 个节点被分完，128 张卡全部被绑定，三个任务一个都没凑齐。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as 提交方
    participant S as kube-scheduler
    participant C as 集群(16节点/128卡)
    U->>S: 提交任务甲(8 Pod×8 卡)
    U->>S: 提交任务乙(8 Pod×8 卡)
    U->>S: 提交任务丙(8 Pod×8 卡)
    S->>C: 甲1 绑定成功(第1节点)
    S->>C: 乙1 绑定成功(第2节点)
    S->>C: 丙1 绑定成功(第3节点)
    S->>C: 甲2..甲6 绑定成功(第4-8节点)
    S->>C: 乙2..乙5 绑定成功(第9-13节点)
    S->>C: 丙2..丙5 绑定成功(第14-16节点)
    S-->>U: 甲7 Pending Insufficient nvidia.com/gpu
    S-->>U: 乙6 Pending Insufficient nvidia.com/gpu
    S-->>U: 丙6 Pending Insufficient nvidia.com/gpu
    Note over C: 16/16 节点被占<br/>128/128 卡被分配<br/>有效训练任务 0 个
```

用一版推算把损失写清楚。设三个任务各需 8 个节点、时长各 2 小时，集群 16 个节点。无 gang 时有效完成数 0，有效算力利用率为 0，因为 128 张卡全在做一件事：等待。有 gang 时前两个任务并行，第三个排队，三个任务在 4 小时内跑完，吞吐 0.75 个任务每小时，卡时利用率在两两并行的窗口里接近 100%。同一批任务、同一批机器，差别只在"是否成组原子地放行"，结论的方向比具体数字更重要，其中的时长与规格是示例推算，不代表任何基准测试。

### 1.3 没有队列与配额：提交顺序决定成败

第二处缺失更隐蔽，因为它不表现为"卡住"，而表现为"不公平"。所有任务进同一个池子，没有队列、没有配额、没有优先级分层，那么谁先提交谁先得，听起来像 FIFO 的公平，实际效果是"大任务一到，所有小任务停摆"。

具体现场是这样：一个 64 卡的预训练任务提交之后，整个待调度队列的头部被它占住，后面交上来的评测、微调、数据预处理任务全部排队。如果调度器策略是 StrictFIFO 一类的严格顺序，那些本来只需要 2 张卡、可以立刻塞进空隙的小任务会被大任务堵死；如果集群还有抢占能力，小任务会被反复驱逐，长尾延迟从分钟级涨到小时级。反过来也成立：一批 1 卡小任务如果被均匀铺开，会把整节点切碎，此后任何需要整节点的任务都要等一整轮，这个方向的代价在第 1.4 节单独算。

没有配额的集群还有一个更根本的问题：集群无法对任何人作出承诺。团队问"我们下周能不能跑完 200 张卡的实验"，平台方只能回答"看情况"，因为没有账本可以算这笔账，只有 FCFS 的偶然性。Volcano 的 Queue 与 Kueue 的 ClusterQueue 都是为回答这句话而存在的，它们把"集群的空闲"变成了"某个租户可预期的额度"。

把三种缺失各自的现场、可观测的判据和对应的机制并排放在一起，排查时可以按现象反查：

| 缺失 | 典型现场 | 可验证的判据 | 对应机制 |
| :--- | :--- | :--- | :--- |
| 无 gang 调度 | 任务永远凑不齐，部分成员 Running、部分 Pending，GPU 分配率满而任务无进展 | PodGroup 的 phase 长期为 Pending，condition 里写 `tasks in gang unschedulable` | `PodGroup.spec.minMember`、gang 插件、准入门控 |
| 无队列与配额 | 小任务长期排队，大任务一到全员停摆，平台无法承诺额度 | 按租户统计的排队时长分布、排队中 Workload 的数量 | Volcano Queue、Kueue ClusterQueue 与 Cohort |
| 无拓扑感知 | 8 个成员散落到 8 个节点，跨交换机通信，吞吐显著下降 | 集合通信带宽、节点分布直方图、交换机端口计数 | 节点标签与亲和、拓扑感知插件、TAS |

### 1.4 碎片化：同一份负载，排布方式决定吞吐

**碎片化**这个词常被用来描述"剩余资源不够大"，但更准确的描述是"剩余资源的位置不对"。Kubernetes 默认的节点打分偏好均衡（LeastAllocated 一类的打分把 Pod 往空闲比例高的节点上放），这个偏好对在线服务是优点——打散意味着单节点故障影响面小；对训练任务是缺点——打散会把整节点切成碎片，而训练任务往往需要整节点。

给一版算例。集群 32 个节点、每节点 8 卡，共 256 张卡；同一时间窗内有 24 个 1 卡的小任务（评测、数据清洗）和若干个 64 卡的任务（8 个整节点）。两种排布方式的差别如下：

| 排布方式 | 24 个 1 卡小任务的落点 | 剩余可整块分配的节点 | 可并行的 64 卡任务数 |
| :--- | :--- | :--- | :--- |
| 默认均衡打分（打散） | 24 个节点各占 1 卡 | 8 个 | 1 |
| 紧凑放置（binpack） | 3 个节点各占 8 卡 | 29 个 | 3 |

上表数字为示例推算，用来说明方向；真实环境还叠加节点规格差异、任务长短与抢占回收，但机制不随集群规模改变。

### 1.5 默认调度器为什么不能自己解决

逐 Pod 决策带来的是极高的并发度与简单的失败模型：每个 Pod 的调度是独立的，一个失败不影响其他，调度器可以水平扩展，缓存只需维护节点维度的账本。整组决策要求在一个决策里同时持有多个 Pod、对它们做联合试算、失败时整体回滚，这会把调度器的状态空间从"节点 × Pod"变成"节点 × 任务"，实现复杂度与性能代价都要重新算一遍。Kubernetes 直到较近的版本才通过 Workload 与 PodGroup 这一组 `scheduling.k8s.io` 对象把"组"引入调度器（Workload-Aware Scheduling），而且相关的特性门在默认配置下是关闭的，具体版本与门控名以对应版本文档为准。

所以在现网里，补上 gang 与队列有三条路：换一个面向整组任务的调度器（Volcano），保留 kube-scheduler 做节点选择、在它前面加一层决定"什么时候允许创建 Pod"的准入控制（Kueue），或者等上游原生的组调度成熟。三条路的原子性落点不同，代价也不同，这是第 2 章的主题。

---

## 第 2 章 Gang Scheduling 的两种实现路径

### 2.1 原子性落在哪一层

Gang Scheduling 的定义只有一句：一个任务的成员要么整体被允许启动，要么一个都不启动。把这句话翻译成实现语言，就要回答一个具体问题——"允许启动"这个动作发生在哪一层？

在 Kubernetes 里，Pod 从"被创建"到"跑起来"之间有两个天然分界点。第一个在调度器：Pod 已在 API Server 中但没有 `spec.nodeName`，调度器挑节点并绑定，绑不上就 Pending。第二个在准入控制器：Pod 还没被创建，上层工作负载被挂起，或者 Pod 带着调度门停在原地。

原子性落在第一个分界点上，就是调度器层的**整组绑定**：调度器同时持有这个任务的多个 Pod，做联合试算，放得下就一起绑，放不下就一起不绑。原子性落在第二个分界点上，就是准入层的门控：一个准入控制器先算账，账算得过才解除挂起，让工作负载去创建 Pod，之后每个 Pod 仍然由默认调度器逐个绑定。

前者是 Volcano 的路子，后者是 Kueue 的路子。两者的差别不在于谁更先进，而在于它们保证的东西不是同一件事：前者保证"节点放得下"，后者保证"额度够用"。把这两个保证混为一谈，是这一章之后大量配置错误的源头。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph A["路径一：调度器层原子绑定"]
        A1["工作负载控制器<br/>创建全部 Pod"] --> A2["Pod 无 nodeName<br/>进入调度队列"]
        A2 --> A3["vc-scheduler 按 PodGroup<br/>联合试算 minMember 个成员"]
        A3 -->|"全部放得下"| A4["整组绑定<br/>Commit 事务"]
        A3 -->|"任一放不下"| A5["整组不绑<br/>Discard 回滚"]
    end
    subgraph B["路径二：准入层门控"]
        B1["工作负载被挂起<br/>不创建任何 Pod"] --> B2["准入控制器算账<br/>配额 + 可选放置校验"]
        B2 -->|"账算得过来"| B3["解除挂起<br/>Pod 被创建"]
        B2 -->|"账算不过来"| B4["保持挂起<br/>Workload Pending"]
        B3 --> B5["kube-scheduler<br/>逐 Pod 绑定"]
    end
```

### 2.2 调度器层：Volcano 的 PodGroup

Volcano 把"组"做成了一个 CRD：PodGroup。它属于 `scheduling.volcano.sh/v1beta1`，关键字段有四个——`minMember` 表示最少多少个成员同时可调度才允许整体放行，`minResources` 表示整组的最低资源需求，`queue` 表示所属队列，`priorityClassName` 表示整组在队列内的排序依据。

Pod 与 PodGroup 之间靠注解关联：Pod 上的 `scheduling.k8s.io/group-name` 指向同命名空间下的 PodGroup 名字（较新的版本也接受 `scheduling.volcano.sh/group-name`）。VolcanoJob 会由控制器自动创建同名 PodGroup，所以用 VolcanoJob 时不需要手工写这个注解；用原生的 Job、Deployment 或裸 Pod 时就绕不开：要么由上层控制器在 Pod 模板里写好注解，要么接受火山控制器为裸 Pod 自动建一个 PodGroup。

调度真正发生的时候，`vc-scheduler`（部署里叫 `volcano-scheduler`）打开一个调度会话，把待调度的任务放进队列，依次执行 `enqueue`、`allocate`、`preempt`、`reclaim`、`backfill` 几个动作。`allocate` 阶段的每一次尝试都是一个事务：为任务挑节点、把成员逐个分配上去，全部成功就 `Commit`，任何一步失败就 `Discard`，把这次尝试里做的分配全部撤销。这就是**原子绑定**的实现形态——不是"先绑 7 个再等第 8 个"，而是"这一次会话里算不出 8 个的位置，就一个都不绑"。

### 2.3 准入层：Kueue 的 Workload

Kueue 的思路完全不同：它不碰节点选择，只决定"什么时候允许这个工作负载开始创建 Pod"。它的准入单位是 Workload 对象——一个由 Kueue 自动为 Job、JobSet、Kubeflow 任务等创建工作负载而生成的镜像对象，记录了这个工作负载包含哪几组 Pod（podSets）、每组多少个、每个请求多少资源。

当用户提交一个带 `kueue.x-k8s.io/queue-name` 标签的 Job 时，Kueue 的 webhook 把 Job 的 `spec.suspend` 置为 true，Job 控制器因此一个 Pod 都不创建；Kueue 随后为它创建 Workload，检查目标 ClusterQueue 的配额与资源类型是否够用，够了才把 Workload 标记为已准入，解除 Job 的挂起。整个过程里，"原子性"体现为一个整体判断：Kueue 默认不会只准入 Workload 的一部分，配额是整组一次性预留的。

### 2.4 两个对象的对照

`PodGroup` 与 `Workload` 经常被并列讨论，因为它们都叫"组"，但它们在对象模型里的位置、能保证的东西、失败时的动作都不一样：

| 维度 | PodGroup（Volcano） | Workload（Kueue） |
| :--- | :--- | :--- |
| 所属层次 | 调度器层，参与节点绑定 | 准入层，不参与节点绑定 |
| API 归属 | `scheduling.volcano.sh/v1beta1` | `kueue.x-k8s.io` 组，版本随发行版演进 |
| 谁来创建 | VolcanoJob 自动创建；原生 Pod 靠注解或控制器补齐 | Kueue 依据集成的工作负载类型自动创建 |
| 原子性覆盖 | 多个 Pod 的节点绑定动作 | 配额预留与"是否允许开始"的整体判断 |
| 最小成员语义 | `minMember`，直接参与 gang 判定 | 无对应字段，配额按 podSets 求和后整体预留 |
| 放不下时的动作 | 整组不绑，留在 Pending | 保持挂起或驱逐，配额释放后重排队 |
| 是否依赖默认调度器 | 不依赖，Pod 走 `schedulerName: volcano` | 依赖，解除挂起后仍由 kube-scheduler 绑节点 |
| 主要诊断面 | PodGroup 的 `phase` 与 `conditions` | Workload 的 `conditions` 与 ClusterQueue 的用量 |
| 典型误用 | 装了 Volcano 就以为有 gang，`minMember` 实为 1 | 以为准入通过就等于 Pod 能调度上 |

### 2.5 minMember：语义与配错的后果

`minMember` 是 PodGroup 里最容易被随手填错的字段，因为它的语义比字面意思窄：它是"最少多少个成员同时可调度"，不是"一共有多少个成员"，也不是"至少运行多久"。

三种典型取值对应三种完全不同的行为。等于成员总数，是教科书式的**全有或全无**，训练任务应该这么配；小于成员总数，语义变成"最小可用集"，只有算法本身支持弹性（允许部分 worker 缺席、或者按数据并行度动态调整）时才成立，否则凑到 minMember 个成员之后任务照样会因为等不齐而卡在集合通信里，白白多占资源；大于成员总数，永远不满足，任务永久 Pending。

还有一类更隐蔽的错配：`minMember` 没有设，或者被设成 1。设成 1 意味着每个成员自己就满足最小集，gang 约束退化成空约束，调度行为与没有 Volcano 完全一样；而 Volcano 的 podgroup 控制器在为裸 Pod 自动创建 PodGroup 时，`minMember` 的默认值就是 1，所以"装完 Volcano，裸 Pod 就自动有了 gang"是一种错觉。要真 gang，就必须让 PodGroup 的 `minMember` 等于成员数，并且确保 Pod 真的通过注解归到了这个组里。

笔者把取值、语义与代价排成一张表：

| minMember 取值 | 实际语义 | 生效前提 | 调大的代价 / 调小的代价 |
| :--- | :--- | :--- | :--- |
| 等于成员总数 | 全有或全无 | 成员数固定，任务不可弹性伸缩 | 调大超过成员数会永久 Pending；调小失去原子性 |
| 小于成员总数 | 最小可用集 | 算法支持弹性训练，缺员不影响收敛 | 调小会让任务在半数成员下开跑，通信与收敛风险上升；调大则退化为全有 |
| 等于 1 或未设置 | 无 gang 约束 | 无（这是误配） | 相当于关掉 gang，集群回到逐 Pod 调度 |
| 大于成员总数 | 永不满足 | 无（这是误配） | 任务永久 Pending，condition 报 `Not enough valid tasks for gang-scheduling` |

配错之后的现象要落到字段上：`minMember` 大于成员数时，condition 直接写出"有效任务数 / 最小需求"的对比；`minMember` 等于 1 时，现象与"什么都没装"一样，任务部分启动、部分 Pending。排查顺序因此是先看 PodGroup 在不在、`minMember` 是多少、Pod 注解指没指对，再看节点。

### 2.6 上游的第三条路径

Volcano 与 Kueue 都是社区项目，它们补的是 kube-scheduler 的空白，而空白正在被上游填上。较新的 Kubernetes 版本引入了 Workload 与 PodGroup 这一组 `scheduling.k8s.io` 对象，让 Job 可以声明"这一组 Pod 要成组调度"，由调度器按组放置；Kueue 的文档里专门有一页讲它与这套机制并存时的已知限制，其中几条对理解两条路径的边界很有价值：Kueue 不读 Job 的 `spec.scheduling`，因此不知道 gang 的 `minCount`；TAS 也不考虑上游的拓扑约束；两者同时启用时，如果约束的拓扑键不一致，调度器可能在准入选定的域里找不到落点。

这些限制说明整组调度在 Kubernetes 上还没有收敛成唯一答案，不同层的组件各自维护一份"组"的语义，叠加时就会出现两套语义对不上的缝隙。

---

## 第 3 章 Volcano：会话式调度与队列

### 3.1 三个组件与一次会话

Volcano 的部署体量不大，职责划分清楚。`volcano-scheduler` 是调度器本体，替代 kube-scheduler 为标注 `schedulerName: volcano` 的 Pod 做节点绑定；`volcano-controllers` 负责 Queue、PodGroup、VolcanoJob 的生命周期，也为裸 Pod 补建 PodGroup；`volcano-admission` 负责 CRD 校验与默认值填充，另有 `vcctl` 命令行与较新版本引入的 HyperNode 控制器。

调度器的工作方式是"会话"而不是"事件驱动地逐 Pod 处理"。它周期性地打开一个会话，把这个周期内新出现、尚未调度的任务放进会话的待调度队列，然后按配置里 `actions` 的顺序依次执行动作，最后关掉会话。会话内所有决策共享同一份缓存视图——这一点至关重要，因为整组调度的前提是"决策期间看到的空闲资源不变"，否则试算出来的 8 个位置在绑定第 3 个的时候就可能被别人抢走。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    OPEN["打开会话<br/>OpenSession"] --> SNAP["快照调度缓存<br/>节点、Pod、PodGroup、Queue"]
    SNAP --> ENQ["enqueue<br/>过滤掉不该进队的任务"]
    ENQ --> ALLOC["allocate<br/>按队列与任务顺序做整组试算"]
    ALLOC -->|"放得下"| COMMIT["Statement.Commit<br/>绑定这批 Pod"]
    ALLOC -->|"放不下"| DISCARD["Statement.Discard<br/>回滚本次分配的假账"]
    DISCARD --> PREEMPT["preempt<br/>同队列内高优先级抢占"]
    PREEMPT --> RECLAIM["reclaim<br/>按队列权重回收超额资源"]
    RECLAIM --> BACKFILL["backfill<br/>把 Pending 任务填进零散空位"]
    COMMIT --> CLOSE["关闭会话<br/>进入下一周期"]
    BACKFILL --> CLOSE
```

**会话模型**解释了三件事。其一，调度吞吐与任务粒度强相关：任务越多、成员越多，单次决策越重，会话时长是必须盯的指标。其二，`Statement` 记录了这次尝试里的每条分配或驱逐，失败按序撤销、成功一次性生效，"部分绑定"在机制上不会发生。其三，`enqueue` 是唯一把任务从 Pending 推进到 Inqueue 的动作，任务是否被接受在分配之前就已决定。

配置集中在 `volcano-scheduler-configmap` 的 `actions` 与 `tiers` 两段：前者决定动作及顺序，后者决定挂载哪些插件与参数。调度器不检查顺序是否合理，把 `preempt` 放到 `allocate` 之前这类错误只能靠人发现。

### 3.2 队列的四个状态

Volcano 的 Queue 是集群级对象，状态只有四个取值，含义都不难，难的是把它们用对：

| 状态 | 含义 | 实际用法 |
| :--- | :--- | :--- |
| `Open` | 队列可用，接受新的 PodGroup | 正常工作态 |
| `Closed` | 队列不可用，不再接受新 PodGroup，已在队列内的工作负载继续 | 维护窗口、临时冻结某个团队 |
| `Closing` | 过渡态，正在关闭，同样不接受新 PodGroup | 由控制器在关闭过程中短暂停留 |
| `Unknown` | 状态未知，通常是控制器与 API Server 之间异常 | 告警信号，不要当作正常态 |

`Closed` 与删除队列的差别值得单说。删掉队列，队列里的 PodGroup 会失去归属，有的任务直接失败；置为 `Closed` 只是不收新的，既有的继续跑完，所以冻结资源池的正确动作是置 `Closed` 并配合 `capability` 收紧额度。`Closing` 只出现在关闭的过渡过程，人工基本不需要设置；`Unknown` 应当作告警，因为它多半意味着控制器读不到队列状态，实际行为可能已与 spec 脱节。

### 3.3 队列权重与公平性

Volcano 的队列公平性有两套实现，不能混着理解。默认的 `proportion` 插件用 `weight` 计算每个队列"应得"的份额，公式是 `deserved = weight / 全部队列 weight 之和 × 集群总资源`；另一套 `capacity` 插件则要求直接写 `deserved`，不用权重推算。

关键认知是 weight 是相对值，且是**软约束**。它不保证队列拿不到超出份额的资源，恰恰相反：当其他队列用不满自己的份额时，这个队列可以借用，直到别人需要时再还回来。把它当硬配额用，就会出现"配了 4 却只跑出 2"或者"配了 4 跑出了 8"两种抱怨，前者是别的队列在用、后者是别的队列闲着，两种现象都不违反 proportion 的语义。

真正硬的字段是 `capability`，它是队列可用资源的上限；`guarantee` 则是反向的保留——这部分资源其他队列不能占，但要满足"guarantee 不大于 deserved"这类约束。四个字段放在一起，构成了"保底、上限、应得、可回收"的组合：

| 字段 | 语义 | 调大的代价 / 调小的代价 |
| :--- | :--- | :--- |
| `weight` | 相对权重，决定 deserved | 调大挤压其他队列的应得份额，且只在 proportion 插件下生效；调小会被其他队列长期借用而不易察觉 |
| `capability` | 队列资源**硬上限** | 调大等于放弃隔离，一个队列可以吃满集群；调小会让队列内部的正常任务也排队 |
| `guarantee` | 为队列保留的资源 | 调大压缩了可共享池，集群整体利用率下降；调小等于没有保底承诺 |
| `deserved` | 显式声明的应得额度（capacity 插件） | 调大同样挤压他人；调小会让队列在竞争时长期吃亏，且必须与 `capability` 自洽 |
| `reclaimable` | 超额部分是否允许被回收 | 设为 false 等于放弃回收，集群失去弹性；设为 true（默认）要求任务可被中断 |

权重设计的常见误区是把它当作 SLA 承诺：权重只决定竞争时的分配比例，不决定优先级，后者由 `priorityClassName` 与队列的 `priority` 负责。另一个误区是队列数量失控，每加一个队列就多一份权重与上限，最终没人算得清 deserved 的分母。

### 3.4 PodGroup 的生命周期

PodGroup 的相位比 Queue 的状态更能说明"任务为什么不动"，因为它把调度过程分成了可观测的几段：

| 相位 | 含义 | 对应现场 |
| :--- | :--- | :--- |
| `Pending` | 已被接受，但资源需求尚未满足 | 任务等在队列里，`kubectl get pg` 可见 |
| `Inqueue` | 通过校验，等待进入绑定 | 过渡态，通常停留极短 |
| `Running` | 已有至少 `minMember` 个成员在运行 | 任务真正开始 |
| `Unknown` | 部分成员在跑、部分调度不上 | 需要控制器或人工介入的中间态 |
| `Completed` | 成员全部结束 | 任务收尾 |

`conditions` 比相位的信息量更大。任务调度不上时，Volcano 会写一条 `Unschedulable` 条件，message 形如 `2/8 tasks in gang unschedulable: ...`，前半截是"还差几个"，后半截是聚合后的失败原因；调度成功时写 `Scheduled`。排查顺序因此可固定：先看相位判断卡在哪一段，再看 message 判断是资源不够、队列满还是 gang 本身不可满足，最后才看节点与设备。

### 3.5 插件框架：各管一段

Volcano 的默认配置里挂着七八个插件，每个插件只做一件事，组合起来才是完整的调度策略。把它们按"管什么"归类，比逐个背参数有用：

| 插件 | 解决什么 | 该开的判据 | 不建议开的场景 |
| :--- | :--- | :--- | :--- |
| `gang` | 整组原子放行，按 `minMember` 判定 | 有多机训练、MPI、HPC 类任务 | 只有单 Pod 任务时它退化为空约束，可留可去 |
| `proportion` | 按 `weight` 划分队列份额并支持回收 | 多团队共享集群 | 单一租户独占集群，开启只是多一层记账 |
| `capacity` | 用 `deserved` 显式声明份额 | 份额需要精确表达、不方便用比值推算 | 与 `proportion` 同时使用会语义冲突 |
| `drf` | 多资源维度的公平排序 | 队列内任务对 cpu、内存、卡的需求比例差异大 | 资源维度单一（纯 GPU）时收益有限 |
| `binpack` | 紧凑放置，保留整节点 | 需要给大任务留整块资源、或配合弹缩容 | 追求打散容灾的场景，它与均衡打分目标相反 |
| `nodeorder` | 节点打分（亲和、均衡、镜像本地性等） | 需要精细控制落点质量 | 与 `binpack` 的均衡维度同时满权重会互相拉锯 |
| `predicates` | 过滤掉不可行节点（含 GPU 共享类谓词） | 几乎所有场景都该开 | 无 |
| `network-topology-aware` | 按 HyperNode 层级选择落点 | 有明确的网络拓扑树、训练通信敏感 | 集群没有拓扑数据时开启只会增加无效计算 |

"该开哪几个"的判据可以压缩成三问：集群是否有整组任务（决定 `gang`）、是否多租户（决定 `proportion` 或 `capacity`）、是否要为通信与整节点保留位置（决定 `binpack` 与 `network-topology-aware`）。`nodeorder` 与 `predicates` 属于基础设施，默认保留即可，但要注意 `nodeorder` 里的均衡维度与 `binpack` 是方向相反的两股力，同时拉满会让落点在两种偏好之间摇摆，实际表现是"有时紧凑、有时分散"，难以解释。

### 3.6 DRF：为什么不按卡数公平

DRF（Dominant Resource Fairness）解决的是"多种资源同时稀缺时，什么叫公平"。按 GPU 数量分配看起来公平，实际只在一个前提下公平——卡是唯一的瓶颈。真实训练集群里，卡常常不是唯一瓶颈：数据加载吃掉大量 CPU，checkpoint 吃掉内存与存储带宽，通信库吃掉线程，某些任务还会用 CPU 做预处理或后处理。

DRF 的做法是把每个任务用掉的各类资源换算成"占集群总量的比例"，取最大值作为****主导资源**份额**，优先调度份额小的任务：CPU 需求极高的任务不会因为卡数看起来不多而被无限放行，纯 GPU 任务也不会被别人用得少的 CPU 挤死。

给一版算例说明它与"按卡数公平"的差别。设集群 64 卡、1024 vCPU、4096 GiB 内存，队列里有两个租户：甲的数据加载很重，每 Pod 要 1 卡 + 24 vCPU + 96 GiB；乙是纯训练，每 Pod 要 1 卡 + 4 vCPU + 24 GiB。两家都按"能跑多少跑多少"提任务：

| 分配口径 | 甲拿到的卡 | 乙拿到的卡 | vCPU 用量 | GPU 用量 | 观察 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 按 GPU 数 1:1 | 32 | 32 | 甲 768 + 乙 128 = 896 | 64 | vCPU 接近打满，乙的扩展空间被甲吃掉 |
| DRF 主导份额相等 | 约 26 | 约 38 | 甲 614 + 乙 154 = 768 | 64 | 卡的分配向乙倾斜，vCPU 留出余量 |

数字背后的算法很朴素：甲的主导资源是 vCPU（24/1024 ≈ 2.34%），乙的主导资源是 GPU（1/64 ≈ 1.56%），让两者主导份额相等，甲自然拿不到与乙同样多的卡。表里的数字是按这个比例推算的示例，实际会受碎片、队列上限与提交顺序影响。

DRF 的代价同样明显：它追求份额相等而非利用率最大，上例 vCPU 只用了约 75%，因为份额拉平之后甲的 CPU 需求已满足，GPU 先被打满，剩下的 CPU 没有任务去吃。另一层代价是可解释性——用户看到的是"我的卡比隔壁少"，而不是"我的主导份额与隔壁相等"。所以 DRF 通常只在队列内部或同质租户之间启用，跨租户公平交给 `proportion` 的权重。

---

## 第 4 章 Kueue：把"什么时候进来"抽出来

### 4.1 它不是调度器

Kueue 的官方文档里有一句话，把它的定位说得比任何解读都准确：配额预留有时也被称作工作负载调度或作业调度，但它不应该与 Pod 调度混淆。这句话是理解 Kueue 的全部起点——它做的是**准入**，即在什么时刻允许一个工作负载开始创建 Pod；它不做节点选择，Pod 落到哪个节点仍由 kube-scheduler 决定。

它的设计原则是"避免重复成熟组件的能力"：集群弹性交给 cluster-autoscaler，节点调度交给 kube-scheduler，工作负载生命周期交给相应控制器，Kueue 只补"排队与额度"这一层，因此在 Kueue 里找不到节点打分与设备分配的逻辑。

### 4.2 三个对象与一次准入

Kueue 的对象模型只有三个核心，加一个由控制器自动生成的对象：

| 对象 | 作用域 | 职责 | 常见误用 |
| :--- | :--- | :--- | :--- |
| `ResourceFlavor` | 集群级 | 描述一类同构资源，通过节点标签、污点与容忍把它绑到一组节点上 | 以为它直接分配资源，其实它只是"**资源等价类**" |
| `ClusterQueue` | 集群级 | 持有额度，定义资源组、flavor 顺序、借用与抢占策略 | 把它的 `nominalQuota` 当成硬上限，忽略借用语义 |
| `LocalQueue` | 命名空间级 | 租户提交入口，指向一个 ClusterQueue | 直接在 Job 里写 ClusterQueue 名字，绕过了租户抽象 |
| `Workload` | 命名空间级 | Kueue 自动生成，记录 podSets 与准入状态 | 手工创建或修改，导致与工作负载脱节 |

一次准入的过程可以拆成几步：用户提交带 `kueue.x-k8s.io/queue-name` 标签的工作负载，标签指向 LocalQueue；webhook 把它挂起，使其不产生任何 Pod；Kueue 创建 Workload，按 podSets 汇总需求；检查 ClusterQueue 的额度与 flavor，够了就预留（quota reservation）；最后解除挂起。关键是"预留"——额度一经预留，其他工作负载就不能再用，即使 Pod 还没落到节点上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    SUB["用户提交 Job<br/>带 kueue.x-k8s.io/queue-name 标签"] --> WH["webhook 挂起 Job<br/>spec.suspend=true，不建 Pod"]
    WH --> WL["生成 Workload<br/>汇总 podSets 资源需求"]
    WL --> LQ["LocalQueue<br/>指向租户的入口"]
    LQ --> CQ{"ClusterQueue 额度够用？<br/>flavor 是否可用？"}
    CQ -->|"不够"| WAIT["Workload 保持 Pending<br/>按排队策略等待"]
    CQ -->|"够"| RES["预留额度<br/>QuotaReserved=True"]
    RES --> AC{"AdmissionChecks<br/>全部 Ready？"}
    AC -->|"未就绪"| HOLD["保持预留<br/>等待外部条件"]
    AC -->|"就绪"| ADM["标记已准入<br/>解除挂起"]
    ADM --> KS["kube-scheduler 逐个绑定 Pod"]
```

这里有一处容易被忽略的语义：额度预留发生在 Pod 创建之前，Pod 的真实占用发生在绑定之后，两个时点之间就是"额度已占但节点未占"的窗口。窗口越长，"账面满、实际空"越明显，所以 Kueue 的准入速度与调度器的绑定速度必须一起看。

### 4.3 两阶段准入与三层兜底

Kueue 的准入不是一次判断，而是两段：先预留额度，再等 AdmissionChecks。第二段容纳"额度之外还要满足的条件"，最典型的是自动扩缩容场景的 ProvisioningRequest 与多集群场景的 MultiKueue。第二段未通过时额度保持预留而不释放，工作负载停在原地等，"不会被别人抢走"的代价是额度可能被长时间占着。

只有两段准入还不够。预留了额度、放行了 Pod，仍然可能因为节点碎片而卡住——这正是官方文档里那个 8 卡散落在两个 4 卡节点的例子。Kueue 为此提供了三层兜底，值得逐层记清：

- Topology-Aware Scheduling 在准入时就检查节点布局与拓扑域，把碎片问题挡在准入之前，这是最根本的一层；
- `waitForPodsReady` 在准入之后监控成员的就绪情况，超过时限就驱逐并重新排队，避免"部分成员长期占着额度"；
- `blockAdmission` 把准入串行化，前一个工作负载的 Pod 没全部就绪就不放行下一个，用吞吐换可控性。

三层兜底的强度是递减的：TAS 是预防，`waitForPodsReady` 是止损，`blockAdmission` 是牺牲效率换确定性。选择哪一层，取决于团队能接受多长的排队时间，而这三层参数的具体默认值随版本演进，配置前应核对对应版本文档。

### 4.4 ResourceFlavor：把节点分成等价类

ResourceFlavor 是 Kueue 里最像"配置"的对象，也是做 GPU 型号与拓扑分层的入口。它本身不持有任何资源，只描述"一类节点"：`spec.nodeLabels` 声明这类节点带哪些标签，`spec.tolerations` 声明这类节点的 Pod 应该带哪些容忍，`spec.nodeTaints` 则反过来限制只有显式容忍的工作负载才能用这个 flavor。

它真正起作用的机制在准入之后：Kueue 把 flavor 的 `nodeLabels` 注入 Pod 模板的 `nodeSelector`，把 `tolerations` 注入 `tolerations`。flavor 因此是一个"准入期决定、调度期生效"的间接约束——提交时看不到 `nodeSelector`，准入之后它才出现。

这里有一个非常具体的匹配语义，官方文档专门用一节警告过：Kueue 评估一个 flavor 时，只比较这个 flavor 自己在 `spec.nodeLabels` 里声明过的键，Pod 上其它键的 `nodeSelector` 会被忽略。这个行为的本意是让 Pod 可以在 flavor 内部再收窄落点（譬如用 `kubernetes.io/hostname` 指定具体节点），但它带来一个反直觉的后果：如果两个兄弟 flavor 用不同的键来区分（一个用 `spot: "true"`、一个用 `on-demand: "true"`），一个带 `spot: "true"` 的工作负载仍然会匹配到 `on-demand` 那个 flavor，因为后者没声明 `spot` 键，于是把它忽略了。稳妥的写法是让兄弟 flavor 共用同一个键、用不同的值区分，或者用 `nodeTaints` 把不该用的 flavor 挡掉。

这层语义决定了 GPU 集群里 flavor 怎么划：按型号分层写 `gpu-model: a100` 与 `gpu-model: h100`，按互联分层再加表示拓扑域或互联类型的键，按计费方式分层则用 `provisioning: on-demand` 与 `provisioning: spot` 这类共用键。

### 4.5 Cohort：借用、出借与排队策略

ClusterQueue 之间可以通过 `spec.cohortName` 组成一个组（字段名随 API 版本演进，以对应版本文档为准），组内的空闲额度可以互相借用。三个参数把借用的边界说清楚：`nominalQuota` 是每个队列的名义额度，`borrowingLimit` 是允许借入的上限，`lendingLimit` 是允许借出的上限。不写 `borrowingLimit` 时，一个队列最多能借到组内全部名义额度之和；不写 `lendingLimit` 时，一个队列可以把自己的额度全部借出去。

这套机制像银行：名义额度是存款，借用是放贷，`borrowingLimit` 是授信上限，`lendingLimit` 是准备金要求。好处是集群不会因为某个团队闲着而整体闲置，坏处是"名义额度"不再等于"可用额度"。

回收与抢占由 `preemption` 段的三个开关控制：`reclaimWithinCohort` 决定能否回收组内超额使用的额度，`borrowWithinCohort` 决定借用场景能否抢占，`withinClusterQueue` 决定队列内部能否抢占。三者默认都不抢占，需要显式打开；打开之后还要回答被抢占任务是否有 checkpoint 可恢复，没有的话抢占就等于杀任务。

排队策略是另一个常被忽略的旋钮。`StrictFIFO` 严格按优先级与创建时间排队，靠前的工作负载放不进去会挡住后面的；`BestEffortFIFO` 允许后面的工作负载插空，默认值是后者。严格排队适合"必须保证顺序"的场景，插空适合"吞吐优先"的场景；两者都解释了同一个现象：为什么一个明明放得进去的小任务还在等——在前一种策略下，它被前面的大任务挡住了。

### 4.6 与 Volcano 叠加时的注意事项

把 Kueue 与 Volcano 装在一起是可行的，分工也很自然：Kueue 管额度与放行，Volcano 管整组绑定。但两套系统各有一本账、各有一套状态，叠加之后会出现一些只在叠加时才有的现象。

第一是两本账的**等待环**：Kueue 预留额度并放行，Pod 被创建；Volcano 队列额度不够，整组不绑，PodGroup 停在 Pending。此时 Kueue 认为额度已占，其他工作负载进不来，Volcano 那边又跑不起来，直到 `waitForPodsReady` 一类超时驱逐才释放额度。环的长度取决于超时配置。

第二是抢占的两套逻辑：Kueue 按队列与优先级在准入层驱逐整个工作负载，Volcano 按 `priorityClassName` 在调度层驱逐 Pod，触发条件与受害者选择都不同，同时打开会出现"刚放行、立刻驱逐"的来回。稳妥的做法是只让一层拥有抢占权。

第三是诊断面的分裂：同一个任务可能 Kueue 侧已准入、PodGroup 侧 Pending 且差 3 个成员、节点侧有卡却被零散 Pod 占着，三处都要看。把检查顺序固定成 Workload、PodGroup、节点，是叠加方案能长期运维的前提。

第四是语义重复的部分要主动裁掉：两层都能表达组、优先级、配额，两边都配就会出现语义不一致时的优先级之争。做法是明确切分——额度只在 Kueue 定义，整组约束与落点只在 Volcano 定义，Volcano 的 Queue 只用 `capability` 做安全上限，Kueue 的 ClusterQueue 不做落点干预。

---

## 第 5 章 拓扑感知：从节点标签到落点约束

### 5.1 三条落地路径

"拓扑感知"在工程上不是一个功能，而是一组约束的表达能力。要让一个 8 卡任务落在同一台机器、让一个 64 卡任务落在同一个交换机下，约束必须逐层表达：节点标签描述位置，调度约束引用标签，调度器在决策时兑现约束。按兑现的位置，落地做法有三条。

第一条是节点亲和（nodeAffinity）硬绑定。给节点打上 `topology.example.com/rack=rack-1` 一类的标签，在 Pod 模板里用 `requiredDuringSchedulingIgnoredDuringExecution` 指定必须落在 `rack-1`，或用 `preferredDuringSchedulingIgnoredDuringExecution` 表达偏好。优点是零依赖、行为可预期；缺点是把位置写死在工作负载里，任务绑到一个域之后别的域再空也用不上，集群被切成一格一格。

第二条是设备侧的感知，也就是 device plugin 与 NRI。device plugin 提供卡"是否可用"的信息，较新的 API 还有 `GetPreferredAllocation`，允许插件在可用设备中推荐方案——但协议写明这只是"偏好"，最终分配仍由设备管理器决定。NRI 允许在容器创建前后修改资源。两者都只能在节点内、以单个 Pod 为单位作答，没有集群视野与组的概念，无法表达"这 8 个 Pod 落在同一个域"。

第三条是调度器插件。把拓扑信息交给调度器，让它在一个决策里同时考虑多个 Pod 的位置，这才是唯一能兑现"整组落在同一个域"的路径。Volcano 把拓扑做成了 HyperNode 树加 `network-topology-aware` 插件，Kueue 把拓扑做成了 Topology 对象加 TAS，两者都是这条路的不同实现。

三条路径不是替代关系，而是分工：节点标签是所有路径的前提，设备侧负责"节点内怎么分卡"，调度器负责"集群内放哪台机器"。把它们混为一谈，就会出现"我明明写了亲和，为什么还是散开"或者"我装了拓扑插件，为什么卡还是分到了不同 NUMA"这类各说各话的争论。

### 5.2 硬绑定与软偏好的判据

硬绑定与软偏好的选择，本质上是在确定性与利用率之间选一个。硬绑定给出确定性：满足就落进去，不满足就一直等。软偏好给出利用率：尽量满足，满足不了也放行，只是可能拿不到最优。

| 判据 | 适合硬绑定 | 适合软偏好 |
| :--- | :--- | :--- |
| 通信敏感度 | 跨域会让训练慢到不可接受 | 跨域只是慢一点，能接受 |
| 域的数量 | 同一规格的域足够多，总有空的 | 域数量少，硬绑容易饿死 |
| 任务时长 | 长任务，落点错误代价高 | 短任务，重试成本低 |
| 队列压力 | 队列里有等待任务、能接受排队 | 追求吞吐、不愿意让机器空着 |
| 碎片容忍度 | 能接受域内碎片长期存在 | 碎片必须被吃掉，否则整体利用率下降 |
| 诊断成本 | 落点异常时能快速定位到域 | 落点本身不构成故障，不需要精确定位 |

判据可以压缩成一句话：如果"落错地方"的代价大于"多等一会儿"的代价，选硬绑定，反之选软偏好。这句话很难直接照抄，因为它要求平台方先量出两个代价——一次跨域 all-reduce 慢多少、一次等待平均多久。量不出来的团队通常默认硬绑定，然后在排队变长时回头改，代价是几个月的碎片。

还有一种折中值得单独提：硬绑定在队列层做，软偏好在节点层做。也就是用队列把任务限制在一个资源池（池子本身是硬边界），池子内部再允许调度器自由选择节点。这样既保证了"不同型号的卡不会混用"，又避免了"绑定到具体机架导致池内碎片"。Volcano 的 nodegroup 一类的分组约束、Kueue 的 flavor 与 ClusterQueue 组合，都是这个思路的表达。

### 5.3 Volcano 的 HyperNode 与拓扑插件

Volcano 把网络拓扑建模成一棵树：`HyperNode` 是 `topology.volcano.sh/v1alpha1` 下的 CRD，`spec.tier` 表示层级（数字越小越靠近叶子、通信效率越高），`spec.members` 是子成员，可以是节点，也可以是更下层的 HyperNode，选择方式支持精确匹配、正则匹配与标签匹配。叶子层放真实节点，非叶子层表示交换机或机柜，一棵树就把"节点—机柜—交换机—集群"的层级关系表达完了。

有了这棵树，工作负载就可以声明拓扑约束：在 PodGroup 或 VolcanoJob 的 `networkTopology` 里写 `mode: hard` 表示整组必须落在同一个 HyperNode 内，`mode: soft` 表示尽量；`highestTierAllowed` 在 hard 模式下限定允许的最高层级，超出就排队等。`network-topology-aware` 插件的打分规则很简单：层级越低（越靠近叶子）得分越高，同层级内已放置成员越多的 HyperNode 得分越高——后一条是为了把同一任务的成员往同一个域里聚。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    J["任务声明 networkTopology"] --> M{"mode"}
    M -->|"hard"| T{"存在满足 highestTierAllowed 的域<br/>且容得下整组？"}
    T -->|"是"| OK["在该域内选点，绑定"]
    T -->|"否"| PEND["整组保持 Pending<br/>等待域释放或扩容"]
    M -->|"soft"| S1["优先同域打分"]
    S1 -->|"域内装得下"| OK
    S1 -->|"域内装不下"| SP["允许跨域分散，尽量聚拢"]
    SP --> OK
    OK --> OBS["观测：成员落点分布<br/>通信带宽、交换机计数"]
```

HyperNode 把"标签散落在各节点上"变成了"树有唯一语义"。标签方案的典型问题是同层键不一致：有人用 `rack`、有人用 `tor`、有人用 `zone`，调度器无法判断它们是否同属一棵树。代价是维护成本：树要有人建、要有工具发现与同步，Volcano 提供了基于 UFM、RoCE、标签的自动发现，但发现结果是否正确仍需人工核对。

### 5.4 Kueue 的 Topology 与 TAS

Kueue 的拓扑模型与 Volcano 类似但落在另一层。管理员创建一个 `Topology` 对象，用一组层级键描述数据中心结构（譬如先 zone 后 rack），然后在 ResourceFlavor 上用 `spec.topologyName` 引用它，这个 flavor 就成为"拓扑感知的资源池"。

用户侧的表达是 Pod 模板上的注解，三种粒度：`kueue.x-k8s.io/podset-required-topology` 要求整组落在指定层级的同一个域，`podset-preferred-topology` 表示尽量、装不下可向上升级，`podset-unconstrained-topology` 表示只要求装得下。较新的版本还提供按切片约束的能力，可以表达"每 16 个成员在同一机架"这类多级要求。

TAS 最有价值的一点是它把拓扑判断提前到了准入阶段：在预留额度时就按节点与域的空闲容量检查整组能否放下，放不下就不准入。这一步同时解决了两个问题——准入通过但调度不上的尴尬，以及"部分成员占着额度等节点"的浪费。它与 `waitForPodsReady` 是互补的：前者预防，后者止损。

TAS 也有自己的坑，最值得记住的是混合 flavor 的隐式语义：如果 ClusterQueue 引用的 flavor 全部声明了 `topologyName`，没写注解的 PodSet 会被隐式当作"TAS 但不约束域"；只要有一个 flavor 没声明，隐式 TAS 就失效，没注解的 PodSet 只能落到非 TAS 的 flavor 上。一半节点有拓扑、一半没有的集群，用户必须显式写注解。具体行为以对应版本文档为准。

### 5.5 两层拓扑叠加时的冲突

把 Volcano 的 HyperNode 与 Kueue 的 TAS 同时打开是很自然的想法，但两者对拓扑的理解是独立的：Kueue 在准入期按自己的 Topology 选域并把结果编码成节点选择器，Volcano 在调度期按自己的 HyperNode 树选落点。只要两棵树的层级键不一致，就会出现"Kueue 认为装得下、Volcano 认为不满足 hard 约束"的局面。

规避的办法只有两条：让两套拓扑用同一组节点标签与同一套层级语义，或者只让一层负责拓扑。前者要求平台方维护一份"拓扑单一事实来源"，后者的做法更常见——Kueue 只管额度与准入，拓扑约束交给 Volcano，或者反过来让 Kueue 的 TAS 做拓扑、Volcano 只做 gang。前文讲语义重复要裁掉，这里就是最需要裁的地方。

### 5.6 怎么证明"没拿到拓扑"

拓扑约束失效时最容易被误判成"训练代码慢"。可验证的证据有四类：**落点分布**，把成员的 `spec.nodeName` 取出来按机架或交换机标签做直方图；集合通信带宽，跨域时 NCCL bus bandwidth 会有台阶式下降；网络计数，交换机端口与 PFC 计数能反证实际路径；调度侧记录，PodGroup 与 Workload 的 condition 里通常留着"为什么没落在某域"。

---

## 第 6 章 配额与队列设计

### 6.1 三种划分法及其代价

队列怎么划，取决于组织想用配额表达什么。三种常见划法各有明确的适用面，也各有明确的代价：

| 划法 | 表达的东西 | 优点 | 代价 |
| :--- | :--- | :--- | :--- |
| 按团队 | 组织边界与预算归属 | 账单清晰、责任到队、便于做年度额度 | 团队内部任务类型差异大时，轻重负载互相挤占；跨团队协作任务无处安放 |
| 按优先级 | 抢占与保障强度 | 生产与实验分开、急任务能插队 | 队列数少时优先级粒度粗；同一优先级内不同团队仍需二次分配 |
| 按任务类型 | 资源形态与调度策略 | 训练、推理、评测、数据处理的约束差异可以被正确表达 | 与组织结构错位，账单难归属；同一团队要跨多个队列提任务 |

实践中很少只用一种。较常见的组合是"先按团队分池、池内再按任务类型分队列"，因为团队是预算与责任的自然单位，任务类型决定的是调度参数而不是归属；"先按优先级分、再按团队分"也成立，代价是每个优先级池都要再分一次团队，队列数量迅速膨胀。

队列数量是这份设计里最容易被低估的成本。每增加一个队列，就多一份权重、上限、保底与回收策略需要维护；权重是相对值，新增队列会改变所有既有队列的 deserved 分母，"只加一个队列"实际上是一次全局参数变更。因此队列规划的起点不应该是"组织架构有几个部门"，而应该是"有多少种需要被区别对待的资源承诺"。

### 6.2 双重约束：ResourceQuota 与队列

一个容易踩的坑是 Kubernetes 原生的 ResourceQuota 与 Volcano 的 Queue、Kueue 的 ClusterQueue 同时存在。它们看起来都在管额度，实际管的是不同层次的东西，叠加之后会出现"两边都通过却跑不起来"或者"两边互相锁死"的现象。

ResourceQuota 是命名空间级的准入检查：Pod 创建请求进来时，API Server 的准入链检查该命名空间的已用额度加上本次请求是否超过上限，超了就直接拒绝，Pod 根本不会被创建。它管的是"这个命名空间最多能声明多少资源"，不关心任务是不是整组、不关心节点在哪。

Queue 与 ClusterQueue 管的是"哪个租户在什么时候能拿到多少资源"，前者是调度器的资源池，后者是准入层的额度池。它们与 ResourceQuota 的判据不同、生效时机不同、失败表现也不同：

| 约束 | 作用域 | 生效时机 | 超限表现 | 主要风险 |
| :--- | :--- | :--- | :--- | :--- |
| `ResourceQuota` | 命名空间 | Pod 创建时，API Server 准入 | Pod 被拒绝创建，事件写明 `exceeded quota` | 与调度层额度不一致，任务被拒得莫名其妙 |
| Volcano `Queue` | 集群 | 调度会话的 enqueue 与 allocate | PodGroup 停在 Pending，condition 写资源不足 | 额度只是上限，不保证隔离；与 ResourceQuota 口径不一致时互相打架 |
| Kueue `ClusterQueue` | 集群 | 工作负载准入 | Workload 保持 Pending，任务不创建 Pod | 预留额度但节点放不下，需要 TAS 兜底 |

三种叠加时的锁死路径很具体：一个被挂起的 Job 不产生 Pod，因此不占 ResourceQuota，而 Kueue 已经把额度预留了；此时从 ResourceQuota 看还有空间，从 ClusterQueue 看额度已满，用户看到的是"两处都有余量、任务就是不动"。反过来，若 ResourceQuota 小于 ClusterQueue 额度，Kueue 放行后 Pod 创建会被 API Server 拒绝，排查方向被完全带偏。

规避原则只有一条：让一层的上限严格大于另一层且口径一致。常见做法是把 ResourceQuota 当"防误提交的安全阀"，设为比队列额度更大的值，真正的分配交给 Queue 或 ClusterQueue；或者不用 ResourceQuota 管 GPU，只限制 Pod 数量与 CPU 内存。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    REQ["用户提交工作负载"] --> GATE{"Kueue 准入<br/>ClusterQueue 额度够？"}
    GATE -->|"不够"| W1["Workload Pending<br/>不创建 Pod"]
    GATE -->|"够"| SUS["解除挂起，开始建 Pod"]
    SUS --> RQ{"ResourceQuota<br/>命名空间额度够？"}
    RQ -->|"不够"| W2["Pod 创建被拒<br/>exceeded quota"]
    RQ -->|"够"| SCH{"Volcano 调度<br/>Queue 额度与整组约束"}
    SCH -->|"整组放不下"| W3["PodGroup Pending<br/>condition 报差几个"]
    SCH -->|"放得下"| RUN["任务开始运行"]
    W1 --> OBS["三处诊断面：<br/>Workload / Pod 事件 / PodGroup"]
    W2 --> OBS
    W3 --> OBS
```

### 6.3 参数的量纲与稳定性

队列参数的稳定性问题，根源在于它们大多是相对量。`weight` 是相对权重，`deserved` 是推算值，`capability` 是绝对量，`guarantee` 也是绝对量——两种量纲混在同一个对象里，改一个就会牵动另一个。

最常见的错误是只改 `weight` 而不重算分母：四个队列权重 1:1:1:1 各得 25%，新增一个权重 1 的队列之后五个队列各得 20%，四个老团队同时"额度变少"，而这并不是他们提的变更。第二个错误是 `guarantee` 之和超过容量：四个队列各保底 30%、合计 120%，超额部分在竞争时无法兑现，但配置上完全合法。

第三个错误是把 `capability` 当作"给团队的上限"却不做聚合校验。上限的语义是单个队列最多能用多少，它不保证所有上限之和不超过集群。规划时应先算保底之和（必须小于容量、留出共享池），再算上限（可适度超卖以提升利用率），最后用权重表达竞争时的相对份额。

### 6.4 一份可落的配置

把前文的机制拼成一份最小可用的配置，比读十段说明更直观。下面这份示例表达的是"两个团队各有一个队列、训练任务整组调度、卡型号通过 flavor 区分"的最小集合，字段名与取值以对应版本文档为准：

```yaml
# 1) Volcano 侧：队列与整组约束
apiVersion: scheduling.volcano.sh/v1beta1
kind: Queue
metadata:
  name: team-a-gpu
spec:
  weight: 4                 # 相对权重，仅 proportion 插件使用
  capability:               # 硬上限，防止单队列吃满集群
    cpu: "512"
    memory: 4Ti
    nvidia.com/gpu: "64"
  reclaimable: true
---
apiVersion: scheduling.volcano.sh/v1beta1
kind: PodGroup
metadata:
  name: train-8x8
  namespace: team-a
spec:
  minMember: 8              # 8 个成员全部可调度才放行；设成 1 等于没有 gang
  queue: team-a-gpu
  priorityClassName: high
---
# 2) Pod 侧：把成员归到同一个 PodGroup（原生 Job 必须显式写）
apiVersion: batch/v1
kind: Job
metadata:
  name: train-8x8
  namespace: team-a
spec:
  parallelism: 8
  completions: 8
  template:
    metadata:
      annotations:
        scheduling.k8s.io/group-name: train-8x8
    spec:
      schedulerName: volcano
      containers:
      - name: trainer
        image: example/trainer:latest
        resources:
          limits:
            nvidia.com/gpu: "8"
```

```yaml
# 3) Kueue 侧：flavor 区分卡型，ClusterQueue 持有额度，LocalQueue 给租户
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata:
  name: a100
spec:
  nodeLabels:
    gpu-model: a100
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ClusterQueue
metadata:
  name: cq-team-a
spec:
  cohortName: gpu-pool
  resourceGroups:
  - coveredResources: ["cpu", "memory", "nvidia.com/gpu"]
    flavors:
    - name: a100
      resources:
      - name: "cpu"
        nominalQuota: 512
      - name: "memory"
        nominalQuota: 4Ti
      - name: "nvidia.com/gpu"
        nominalQuota: 64
        borrowingLimit: 16
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: LocalQueue
metadata:
  name: team-a
  namespace: team-a
spec:
  clusterQueue: cq-team-a
```

这份配置里有三处值得对照前文检查。第一处是 `minMember: 8` 与 Job 的 `parallelism: 8` 必须一致，任何一个改了另一个没改，gang 约束要么失效要么永不满足。第二处是 Pod 的注解 `scheduling.k8s.io/group-name` 必须指向存在的 PodGroup，指向不存在的名字等于没有组。第三处是 flavor 的 `nodeLabels` 与节点上真实标签必须一致，标签键写错不会报错，只会在准入之后 Pod 一个都调度不上——这一点在第 7 章的反例里会再出现。

### 6.5 治理：谁能改队列

队列参数是平台的核心配置，变更影响所有租户，因此需要与代码变更同等的约束。

可操作的做法有三条：队列对象的写权限收敛到平台管理员，租户只保留 LocalQueue 读权限与命名空间内提交权限；队列变更走与代码相同的评审与审计，记录里写明"为什么改、影响哪些队列的 deserved"；变更后按"租户排队时长与准入成功率"做前后对比，没有这两个指标，变更是否有效只能靠感觉。

治理的边界也要说清楚：队列能约束"谁用多少"，不能约束"用得好不好"。团队拿到额度却把卡空转，队列层面无法察觉，那是利用率与计量的问题，见 [[07 算力计量与成本管理]]。

---

## 第 7 章 反例与失效边界

### 7.1 反例一：用默认调度器跑多机训练

这是最常见也最容易被合理化的一步：默认调度器成熟稳定，训练任务也是 Pod，资源请求写清楚就该调度得上。确实能调度上，只是以"部分启动"的方式调度上。

现象是前面算过的那个形态：任务的部分成员 Running、部分 Pending，GPU 分配率满、训练无进展。它的恶性之处在时间尺度上——训练成员启动后通常不会立刻报错，集合通信库会进入重试或超时等待，表面上看是"任务在跑但很慢"，等到人发现时，几小时的卡已经白占。更麻烦的是它不会自愈：调度器的重试永远面对同一份账本，删 Pod 重建也没用，因为约束没变、空闲资源也没变，重建出来的 Pod 仍然找不到位置。

止损只有两个方向：杀掉部分任务把节点吐出来，或者给任务加 gang。前者是运维动作、不可持续，后者是配置动作、一次改完长期有效。判断标准很简单：集群里只要存在"成员数大于 1 且有集合通信"的任务就需要 gang，如果这类任务占用超过一半的卡，没有 gang 的集群等于把一半以上算力用在等待上。

### 7.2 反例二：minMember 配成 1

比"没有 gang"更隐蔽的是"看起来有 gang"。一份 PodGroup 对象安安静静地存在于命名空间里，注解也写对了，`kubectl get podgroup` 能看到它，但任务还是部分启动——因为 `minMember` 是 1。

造成这种配置的原因有两个。一是把 `minMember` 理解成了"至少有一个成员能跑就行"，这个理解在语义上并非完全错误，只是它描述的正是"没有 gang"。二是用了 Volcano 的自动建组：控制器为裸 Pod 自动创建的 PodGroup，`minMember` 默认就是 1，不写、不检查，就得到了一个形式上存在、实质上无效的组。排查时看到 PodGroup 存在就放心，是这类问题的典型误判路径。

判据要落到字段上：`kubectl get podgroup <name> -o yaml` 里 `spec.minMember` 必须等于成员数，且 Pod 上的 `scheduling.k8s.io/group-name` 必须指向它。两处都对，才叫有 gang；只有其中一处，等于买了一个空壳。

### 7.3 反例三：硬绑定拓扑，把集群切碎

第三个反例的方向与前一章相反：不是缺少拓扑约束，而是约束过强。典型写法是把任务硬绑到具体节点（`kubernetes.io/hostname`）或具体机架，理由是"这几个节点最快"。单任务看没问题，集群看是把资源切成了互不兼容的格子。

碎片是这样积累的：任务甲绑了 node-1 到 node-8，任务乙绑了 node-9 到 node-16，两个任务时长不同，先结束的那个留下 8 个空闲节点，但这 8 个节点对后来任何绑定了别的机架的任务都无用。表面上集群有 8 个空闲节点、64 张空闲卡，新任务却只能等它绑定的那 8 个节点空出来。

硬绑定还会与紧凑放置打架：如果调度策略以 binpack 为主、希望塞满已有节点保留整节点，而工作负载又用 hostname 硬绑到具体机器，binpack 的偏好就完全失效——Pod 只能去指定机器。这类冲突不报错，只在利用率报表上表现为"策略配了但没效果"。

较稳的做法是"池化"：把硬约束停在池的粒度，池内允许调度器自由选择。Kueue 用 flavor 表达池（一个 flavor 对应一组节点标签），Volcano 用队列的节点分组表达池，两者都比"绑到具体机器"有弹性得多。池的粒度也不能太细，池的数量乘以每个池的整节点需求，就是集群必须留出的最小碎片量。

### 7.4 反例四：两本账互相等

叠加 Kueue 与 Volcano 时最典型的故障，是两个组件各自都在等对方，而双方的状态看起来都正常。

链路是这样的：Kueue 的 ClusterQueue 有额度，放行了一个工作负载；Volcano 的 Queue 额度不足（或者整组约束在拓扑上不可满足），PodGroup 停在 Pending；Pod 已经创建出来了，Kueue 认为额度已经花掉，其他工作负载被挡在门外；Volcano 那边的任务没有进展，也不会主动释放 Pod；如果没有 `waitForPodsReady` 这样的超时驱逐，这个状态可以一直持续到有人手工介入。现象是"集群空闲、队列排队、任务不动"，而三处的状态各自自洽。

这类故障的判据是"三处对齐"：Workload 已准入、PodGroup 长时间 Pending、节点上有空闲卡。三者同时成立，基本可以确定是两本账的不一致。规避的做法在 4.6 节已经说过，这里补一条运维侧的：把"Workload 已准入但 PodGroup Pending 超过 N 分钟"做成一条独立的告警，比分别盯两个组件有效得多。

### 7.5 反例五：把权重当配额

最后一个反例是参数语义的误用：把 `weight` 或 `borrowingLimit` 当硬配额，再按硬配额的预期解释现象。权重是软约束，允许借用也允许被回收；`borrowingLimit` 是借入上限，不限制名义额度被别人借走（那由 `lendingLimit` 管）。两者都不承诺"这个队列随时能用这么多资源"。

现象会以两种相反的方式出现：资源紧张时队列拿不到配置的份额，资源空闲时又拿到远超配置的资源，两者都不违反规则，却都会引发"配置不生效"的质疑。要给出确定承诺只能靠 `guarantee` 与 `capability` 这类绝对量字段，并保证保底之和不超过集群容量。

### 7.6 能力的边界

把机制能解决什么、不解决什么列清楚，比给出"最佳实践"更有用：

| 机制 | 能解决 | 不解决 |
| :--- | :--- | :--- |
| Gang Scheduling | 成员不齐导致的占卡与死锁 | 成员齐了但通信慢（拓扑问题）、成员齐了但算力吃不饱（利用率问题） |
| 队列与配额 | 多租户之间的份额与顺序 | 租户内部的浪费、任务切分是否合理、跨队列的协作任务归属 |
| 拓扑感知 | 落点与通信路径 | 卡本身的健康、跨任务争抢带宽、训练代码的通信效率 |
| 优先级与抢占 | 急任务插队 | 被抢占任务的恢复成本（是否有 checkpoint）、任务的可中断性 |
| DRF | 多资源维度下的份额公平 | 集群整体利用率最大化、用户对"公平"的直观感受 |

---

## 第 8 章 结语

调度器为"一个 Pod 一个 Pod 地放行"而生，这不是缺陷，而是它面对在线服务时最经济的选择。训练任务把这条前提推翻之后，工程上要补的不是调度算法，而是三层语义：一是组，让成员整体进出；二是账，让租户的份额可预期；三是位置，让通信路径可控。Volcano 把三层都做在调度器里，Kueue 只做账与准入、把位置交给 flavor 与拓扑、把绑定留给默认调度器，上游则正在把组与位置一起收进 kube-scheduler 本身。

三种方案的选择因此不该以"哪个更先进"来判断，而该看平台愿意把复杂度放在哪一层：愿意换调度器、接受会话式调度的运维复杂度，就选 Volcano；想保留默认调度器、只补排队与额度，就选 Kueue 并配上 TAS 或拓扑插件；能等上游成熟、且能承担特性门控的风险，可以押注原生的组调度。三者叠加并非不可行，但必须裁掉重复的语义——同一件事只让一层负责，这是叠加方案能长期运维的唯一前提。

gang 与配额最终约束的都是"资源怎么分"，而集群的真实成本取决于"分到之后用了多少"。这条线索会把人带到利用率与计量的方向，也解释了为什么纯粹的调度配置永远无法回答"我们的集群为什么这么贵"。

---

## 参考资料

1. Volcano 架构：https://volcano.sh/docs/Home/Architecture
2. Volcano Queue 概念与字段：https://volcano.sh/docs/Concepts/Queue
3. Volcano PodGroup 概念与状态：https://volcano.sh/docs/Concepts/PodGroup
4. Volcano 调度器插件 gang：https://volcano.sh/docs/Scheduler/Plugins/gang
5. Volcano 调度器插件 DRF：https://volcano.sh/docs/Scheduler/Plugins/drf
6. Volcano 网络拓扑感知调度（HyperNode）：https://volcano.sh/docs/KeyFeatures/NetworkTopologyAware
7. Kueue 概览与设计原则：https://kueue.sigs.k8s.io/docs/overview/
8. Kueue ClusterQueue：https://kueue.sigs.k8s.io/docs/concepts/cluster_queue/
9. Kueue ResourceFlavor：https://kueue.sigs.k8s.io/docs/concepts/resource_flavor/
10. Kueue All-or-nothing 调度：https://kueue.sigs.k8s.io/docs/concepts/all_or_nothing/
11. Kueue 拓扑感知调度：https://kueue.sigs.k8s.io/docs/concepts/topology_aware_scheduling/
12. Kueue 与 Kubernetes Workload-Aware Scheduling 的已知限制：https://kueue.sigs.k8s.io/docs/concepts/workload_aware_scheduling/

---

> [!note] 思考题
> 1. 你的集群里有多少任务满足"成员数大于 1、且存在集合通信"？如果这个比例超过一半，当前的 gang 配置能保证它们真的整组启动吗？
> 2. 一个需要 8 个整节点的任务在队列里排了两小时，condition 写"差 3 个成员"，而集群里只有 12 张空闲卡分散在 7 台机器上。你会先改拓扑约束还是先改队列策略，判断依据是什么？
> 3. 如果 Kueue 已经预留额度、Volcano 的 PodGroup 却一直 Pending，你如何在不重启任何组件的前提下证明这是两本账的不一致？
> 4. 把 `minMember` 配成小于成员总数，只有在算法支持弹性时才成立。你所在的团队能验证这件事吗，验证成本由谁承担？
> 5. 集群的空闲卡数量与队列的排队长度同时上升，你会优先怀疑拓扑碎片、配额错配，还是两本账的等待环？为什么？
> 6. 如果上游的组调度特性在下一个版本转正并默认开启，你现有的 Volcano 与 Kueue 组合会怎么变，哪一层的职责最可能被替代？
