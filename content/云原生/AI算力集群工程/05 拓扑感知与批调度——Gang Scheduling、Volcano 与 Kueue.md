---
title: "05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue"
date: 2026-12-16
tags: [GPU, Kubernetes, 调度, 分布式系统, 云原生]
keywords: [Gang Scheduling, PodGroup, minMember, Volcano, Kueue, ClusterQueue, ResourceFlavor, DRF, HyperNode, TAS, DRA]
aliases: [拓扑感知与批调度, Gang Scheduling, Volcano与Kueue]
---

# 05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue

**摘要：**

在单卡切分与节点内设备选择理顺之后，把目光放回几十上百台服务器组成的 AI 集群，你很快会撞上一道更根本的架构错位：`kube-scheduler` 的全部数据结构都建立在「Pod 是自足调度单位、可增量运行」的在线服务假设之上，而多机分布式训练恰恰相反——一个 8 节点任务只起来 7 个 Pod 时，那 7 组卡产出的有效算力为零。本文沿着「逐 Pod 调度死锁与碎片算账 → Gang Scheduling 两条原子路径 → Volcano 会话式调度与 DRF/HyperNode → Kueue 三对象模型与 TAS/ResourceFlavor 陷阱 → 双栈叠加、配置落地与五类反例」这条因果链，为你彻底讲透批调度与跨机拓扑感知的工程机制。文章通过 16 节点死锁推演、32 节点碎片对比与 64 卡 DRF 主导资源公平性算例，配合完整的 `volcano-scheduler-configmap`、`HyperNode`、`Topology` 与双栈最小配置，拆开 `PodGroup`（调度器层原子绑定）与 `Workload`（准入层挂起门控）的本质区别，深入分析 `Queue` 参数权衡、`StrictFIFO` 与 `BestEffortFIFO` 排队策略、硬软拓扑判据与双栈三层闸门失配，逐一揭示 `minMember: 1`、Flavor 忽略未声明标签键、混合 TAS 失配与等待环等高频踩坑点，并结合具体命令给出四类落点核验证据，最后厘清它们与 Kubernetes DRA 动态资源分配及上游 Workload-Aware Scheduling 之间的分工边界。

## 逐 Pod 调度为什么跑不了训练：成组死锁、队列缺失与碎片算账

今天我和你分享的主题是：当 AI 算力集群从单机迈向多机分布式训练时，为什么原生 `kube-scheduler` 逐个放行 Pod 的模型会彻底失灵，以及社区主流的 Volcano 与 Kueue 究竟是怎么靠 Gang Scheduling（成组调度）、多租户队列和拓扑感知补齐这块拼图的。

在上一篇文章 [[云原生/AI算力集群工程/04 GPU 调度——Device Plugin、MIG 与共享方案|GPU 调度与共享方案]] 中，我们已经解决了「单台机器上的一张 GPU 怎么切、怎么分给容器」的问题，也看到了 Kubernetes DRA 是如何把节点内的设备属性与 NVLink 域直接纳管进默认调度器内存的。

不过，一旦我们跳出单个 Pod 的视角，去提交一个跨越 8 台甚至 64 台物理机的预训练任务，问题立刻就升维了。

**原生 `kube-scheduler` 的设计前提藏在它的数据结构里：待调度队列里排着的是一个个互不相识的 Pod，调度器每次只拿「一个 Pod 加一批节点快照」算出一份绑定决定，整条代码路径上没有任何一处知道这个 Pod 的另外七个兄弟是谁。**

这个假设对于无状态在线服务来说不仅成立，而且非常经济：20 个 Nginx 副本挂掉 1 个还能提供 95% 的吞吐，扩容到 60 个就是三倍容量，而且每个副本只需要关心 CPU 与内存这两个可线性切分的维度。

各副本之间没有强契约，还可以接受异构节点混布，失败了摘掉单个 Pod 就行，把它们打散分布到不同机架甚至还能提高容灾能力，整个生命周期多在秒到分钟级内快速完成。

可大模型分布式训练任务几乎把在线服务的全部假设逐条推翻了：最小可用单位不再是 1 个副本，而是全部成员（或者经算法确认支持容缺的 `minMember`）；成员之间有严格的 Rank 角色分工、同构卡型要求与集合通信（all-reduce），缺席第 8 个成员意味着前 7 个成员的梯度同步会永远卡死等待，部分启动产生的有效算力直接归零，但它们却依然牢牢占着昂贵的物理卡。

其次，成员绝不能随意单独替换，任意一个 Pod 崩溃往往意味着整组任务停下来从 checkpoint 整体重启，调度优化目标也从在线服务的「填满与打散容灾」彻底倒转为「成组与聚拢省通信」。

再次，成员之间的物理位置直接决定吞吐，卡间 NVLink、节点间 RoCEv2 或 InfiniBand 网络以及所属拓扑域都成了强约束；落在同一台交换机底下还是跨了核心层交换机，集合通信带宽都会差出一个量级，任务时间尺度更是从秒级拉长到了几小时乃至数天。

正是由于这层前提错位，直接拿默认调度器跑多机训练会同时暴露出三处结构性缺失。

第一处缺失最为致命，就是没有 Gang Scheduling 导致的「全占卡死锁」。

我们可以把下面这个经典的交错提交现场完整推演一遍：假设集群里有 16 台 8 卡节点（共 128 张 GPU），甲、乙、丙三个团队几乎在同一时间窗口各提交了一个需要 8 个整节点（64 张卡）的训练任务，而 `kube-scheduler` 只是老老实实地从待调度队列里逐个取 Pod 找节点。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as "甲 / 乙 / 丙三个提交方"
    participant S as "默认 kube-scheduler"
    participant C as "16 节点集群（128 张卡）"

    U->>S: "交错提交任务甲、乙、丙（各需 8 Pod x 8 卡）"
    S->>C: "甲-1 绑定第 1 节点"
    S->>C: "乙-1 绑定第 2 节点"
    S->>C: "丙-1 绑定第 3 节点"
    S->>C: "甲-2..甲-6 绑定第 4-8 节点"
    S->>C: "乙-2..乙-5 绑定第 9-12 节点"
    S->>C: "丙-2..丙-5 绑定第 13-16 节点"
    S-->>U: "甲-7 Pending (Insufficient nvidia.com/gpu)"
    S-->>U: "乙-6 Pending (Insufficient nvidia.com/gpu)"
    S-->>U: "丙-6 Pending (Insufficient nvidia.com/gpu)"
    Note over C: "16/16 节点已占满，128/128 卡全被绑定<br/>有效推进中的训练任务数为 0"
```

图 1 无 Gang Scheduling 时三个 8 节点任务交错绑定导致 128 卡死锁的时序

如上图所示，整座集群的 GPU 分配率监控曲线此时已经顶到了耀眼的 100%，但三个任务一个都没凑齐。

此时如果你登到控制面执行 `kubectl get pods`，看到的会是下面这样一片既没有报错退出、又毫无实际进展的僵持状态。

```bash
$ kubectl get pods -A | grep -E "job-a|job-b|job-c"
team-a   job-a-5   1/1   Running   0   42m
team-a   job-a-6   0/1   Pending   0   42m
team-b   job-b-4   1/1   Running   0   42m
team-b   job-b-5   0/1   Pending   0   42m
team-c   job-c-4   1/1   Running   0   42m
team-c   job-c-5   0/1   Pending   0   42m
```

把目光停在 `42m` 这列时长上，甲占着 6 个节点干等第 7 个，乙和丙各占着 5 个节点干等另外 3 个，所有已启动的训练进程都卡在初始化通信建链超时里空转。

我们可以用一笔简明示例推算把损失量化出来（仅说明方向差异，不代表基准实测）：假设每个任务需要运行时长 2 小时，没有 Gang 时 128 张卡全在做无意义的等待，有效完成任务数为 0、有效算力利用率为 0。

而引入 Gang Scheduling 之后，前两个任务整组拿到资源并行开跑、第三个在队列里老老实实排队，三个任务会在 4 小时内全部收工，吞吐达到 0.75 个任务/小时，运行窗口里的卡时利用率接近满载。同一批任务、同一批机器，从零产出变成持续收敛的唯一差别，仅仅在于调度器有没有把这 8 个成员当作一个原子整体来放行。

第二处缺失是没有队列与配额机制，导致「提交顺序决定成败」，表面看像是 FIFO 的天然公平，真实结果却是大任务一到、小任务集体停摆。

当所有任务都扔进同一个平铺队列里，如果采用 StrictFIFO 策略，一个卡住队头的 64 卡预训练任务就会把后面所有只需要 2 张卡的评测、微调和数据预处理小作业全部堵死，因为它们就算放得进节点空隙也轮不到出队。

反过来要是放任抢占，低优小任务又会被反复驱逐重来，长尾排队延迟从分钟级暴涨到小时级；而如果大量 1 卡小任务抢先均匀铺开，又会把整节点彻底切碎，此后任何需要整节点的大任务都只能干等一整轮。

更麻烦的是平台方手里没有账本，根本没办法向任何业务部门承诺「下周能不能稳定跑完 200 卡的实验」，只能无奈回答「看运气」；于是 Volcano 的 `Queue` 和 Kueue 的 `ClusterQueue` 应运而生，专门把「集群空闲」转化成可预期的租户额度。

第三处缺失则是打分策略与拓扑盲区造成的「资源碎片化」。

其实集群运维里说的碎片化，更准确的定义并不是「空闲卡的总数不够」，而是「空闲卡所在的位置不对」。

默认调度器偏好 `LeastAllocated` 这种把 Pod 均衡打散的打分策略，对在线服务是容灾优点，对需要整节点的分布式训练却是一场灾难。

举个示例算例来感受一下差距：假设集群一共有 32 台 8 卡节点（共 256 张卡），同一时间窗口里先来了 24 个各需 1 张卡的数据清洗与评测小任务，后面紧跟着一批需要 64 卡（即 8 个整节点）的大训练任务。

如果沿用默认的均衡打散策略，这 24 个单卡小任务会被均匀撒到 24 台不同节点上，整座集群立刻只剩下 `32 - 24 = 8` 台完全空闲的整节点，勉强只能并行跑起 1 个 64 卡任务。

而只要切到紧凑放置（`binpack`）策略，同样 24 个小任务会被严严实实地塞进区区 3 台节点里，剩下整整 29 台完好无损的整节点，立刻就能同时并行拉起 3 个 64 卡大任务。你别小看从 1 个并行任务到 3 个并行任务的差别，在实际集群里还经常叠加节点型号混杂、长短任务交错和抢占回收，但只要碎片化打散的底层机制还在，任何扩容都只会被零散空隙白白稀释掉。

说到这里，你可能会忍不住反问一句：既然逐 Pod 调度在训练场景里有这么明显的硬伤，为什么 Kubernetes 官方不早点把 `kube-scheduler` 改成原生支持整组调度呢？

原因其实就在于吞吐复杂度与状态空间的取舍。

逐 Pod 决策换来的是极其简单的失败模型和极高的调度并发度，每个 Pod 独立评估、缓存只需记录「节点 × 已分配资源」；一旦改成整组联合决策，调度器就必须在一个周期里同时持有几十上百个 Pod 做试算与回滚，状态空间瞬间膨胀为「节点 × 任务」。

直到较近的 Kubernetes 版本，上游社区才开始以特性门控（默认关闭）的方式引入 `scheduling.k8s.io` 组下的 `Workload` 与 `PodGroup`（Workload-Aware Scheduling）。

而在现网里，工程团队真正用来补齐「组、账、位置」这三层语义的主力方案，就是我们今天要重点拆解的 Volcano 与 Kueue；三条路径并非简单的谁替代谁，因为它们的原子性落点和运维代价各不相同，有的团队直接换上 Volcano 接管调度，有的保留默认 `kube-scheduler` 在前加一层 Kueue 准入控制，还有的在过渡期谨慎评估上游原生的组调度特性。

另外也需要顺手划清与上一篇的边界：[[云原生/Kubernetes核心原理与架构/19 默认调度器与高级调度——Scheduling Framework、亲和性、抢占与 DRA 动态资源分配|DRA 动态资源分配]] 解决的是「单个 Pod 如何用结构化属性和 CEL 挑选出本机同 NVLink 域的那几张卡」，它管辖的对象仍是单个 Pod 与本机设备切片。

而 Volcano 与 Kueue 解决的是「跨几十台节点的整组 Pod 要不要一起进场、跨租户额度怎么算、以及整组该落在哪个机架交换机下面」——两者其实处于完全不同的编排层级，在现代化算力集群里完全可以各司其职、叠加协作。

## Gang Scheduling 的两条路径：调度器原子绑定与准入层门控

既然 Gang Scheduling 的定义只有一句——「一个任务的成员要么全部被允许启动，要么一个都不启动」——那要把这句话翻译成 Kubernetes 里的真实代码，你首先得想清楚一个核心问题：「允许启动」这道闸门，到底应该架在哪一层？

回顾一个 Pod 从被提交到真正跑起来的全链路，中间恰好存在两个天然的分界点。

第一个分界点在调度器里：工作负载控制器已经把全部 Pod 创建进了 `etcd`，它们此时都没有 `spec.nodeName`，正在调度队列里等待绑定。

把原子性落在这个分界点上，就是调度器层的整组绑定——调度器同时取出这一组 Pod 在同一份内存快照上联合试算，全部节点都能放下就一次性提交绑定，但凡有一个成员找不到位置，就把本次试算里的假账全部回滚，一个都不绑，这正是 Volcano 的路线。

第二个分界点在更靠前的准入控制器里：Pod 压根还没被创建出来，上层 Job 对象先被 Webhook 挂起停在原地。

把原子性落在这个分界点上，就是准入层的门控——准入控制器先核对目标队列的剩余额度够不够这一整组用，额度够了才一次性预留并解除挂起，让 Job 控制器去创建 Pod，随后每个 Pod 依然交回给默认 `kube-scheduler` 逐个绑定，这正是 Kueue 的路线。

**这两条路线的本质区别不在于谁更先进，而在于它们给出的保证根本不是同一件事：Volcano 保证的是「此刻物理节点确实放得下整组 Pod」，而 Kueue 保证的是「此刻配额账本里的额度确实够用」。**

我把这两条原子性落点完全不同的流程并排画进了同一张结构图里，你可以顺着箭头比对它们各自拦在什么位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph V["路径一：调度器层原子绑定（Volcano）"]
        V1["提交 VolcanoJob 或带注解的 Pod"] --> V2["全部 Pod 已创建<br/>无 nodeName 进入调度队列"]
        V2 --> V3["vc-scheduler 按 PodGroup<br/>联合试算 minMember 个成员"]
        V3 -->|"全部放得下"| V4["Statement.Commit<br/>整组绑定节点"]
        V3 -->|"任一放不下"| V5["Statement.Discard<br/>整体回滚，维持 Pending"]
    end

    subgraph K["路径二：准入层配额门控（Kueue）"]
        K1["提交带 queue-name 标签的 Job"] --> K2["Webhook 设为 spec.suspend=true<br/>暂不创建任何 Pod"]
        K2 --> K3["生成 Workload 汇总 podSets<br/>核对 ClusterQueue 额度与 flavor"]
        K3 -->|"额度不够"| K4["保持挂起<br/>Workload 留在 Pending"]
        K3 -->|"额度够用"| K5["预留额度并解除挂起<br/>交回 kube-scheduler 逐 Pod 绑定"]
    end

    classDef vol fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef kue fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class V1,V2,V3,V5 vol
    class K1,K2,K3,K4 kue
    class V4,K5 ok
```

图 2 调度器层原子绑定（Volcano）与准入层门控（Kueue）两条路径对比

如上图所示，正是因为它们切入的位置不同，对应的核心 CRD 对象——Volcano 的 `PodGroup` 与 Kueue 的 `Workload`——虽然经常被拿来并列统称「组对象」，但从 API 归属、最小成员语义到排查诊断面其实处处不同。

我把它们之间的核心差异梳理成了下面这张全景对照表。

| 对比维度 | Volcano（`PodGroup` + `Queue`） | Kueue（`Workload` + `ClusterQueue`） |
| :--- | :--- | :--- |
| 所在控制层次 | 调度器层，直接替代 `kube-scheduler` 绑节点 | 准入控制层，不参与具体节点打分与绑定 |
| 核心组 API 归属 | `scheduling.volcano.sh/v1beta1` `PodGroup` | `kueue.x-k8s.io` 组 `Workload`（由控制器生成） |
| 原子性保障范围 | 一组 Pod 的联合试算与节点绑定动作 | 整组 `podSets` 的配额预留与解除挂起放行 |
| 最小成员数语义 | `spec.minMember`，直接控制 gang 门槛 | 无独立 `minMember`，按 `podSets` 求和整组预留 |
| 资源放不下时的动作 | `Statement.Discard` 整组不绑，停留 `Pending` | 保持 `suspend: true` 挂起，释放后重排队 |
| 与默认调度器关系 | 解耦替代，Pod 需指定 `schedulerName: volcano` | 高度复用，解除挂起后仍走 `kube-scheduler` |
| 拓扑感知实现 | `HyperNode` 树 + `network-topology-aware` 插件 | `Topology` 对象 + 准入期 TAS 检查 |
| 核心诊断入口 | `PodGroup` 的 `phase`、`conditions` 与会话日志 | `Workload` 的 `conditions` 与 `ClusterQueue` 用量 |
| 高频隐蔽误用 | 以为装了 Volcano 就有 gang，实则 `minMember: 1` | 以为准入放行就一定等于物理节点能调度上 |

表中最后一行提到的 `minMember` 字段，几乎是 Volcano 线上排障里最常被人随手填错的地方。

你一定要准确理解它的语义：它表示「最少需要多少个成员同时可调度才放行」，而不是「一共多少个成员」，更不是「至少运行多久」。在对象归属上，使用 `VolcanoJob` 提交时控制器会自动帮你建出同名 `PodGroup` 并填好关联字段；但如果你继续沿用原生的 `Job`、`Deployment` 或裸 Pod，就必须自己创建 `PodGroup` 并在 Pod 模板上显式补写关联注解。

具体到取值上，四种典型填法会产生截然不同的结果与参数调节代价：

- 等于成员总数时，是训练任务最需要的「全有或全无」硬约束，只要缺一个节点就整组不绑；代价是一旦不小心把数值调大超过真实成员数，整个作业就会立刻永久卡死在 `Pending` 里，而调小则直接失去原子性；
- 小于成员总数时，它退化成了「最小可用集」，只有在训练框架本身支持弹性容缺（允许少几个 Worker 依然正常收敛）的前提下才成立，否则凑齐门槛启动后照样会卡在集合通信里白烧显卡，调得越低，作业在半数成员下带病开跑的收敛风险就越高；
- 大于成员总数时，门槛永远无法满足，任务会永久卡在 `Pending` 并会在 `conditions` 里明确报出 `Not enough valid tasks for gang-scheduling` 以及有效任务数与最小需求的差值；
- 干脆没填或等于 `1` 时，最容易让人麻痹大意——Volcano 控制器为没有声明组的裸 Pod 自动创建 `PodGroup` 时，默认的 `minMember` 就是 `1`，相当于亲手关掉了整组约束，调度行为会立刻退化回逐 Pod 调度。

这就意味着哪怕你集群里已经装好了全套 Volcano、`kubectl get podgroup` 也能看到对象安安静静躺在那里，只要 `minMember` 是 `1`，每个 Pod 自己就独自满足了门槛，Gang 约束完全退化成了一纸空文。

排查时千万别只看「PodGroup 在不在」，一定要同时核对两件事：`spec.minMember` 是否等于成员总数，以及每个 Pod 上是否真带着 `scheduling.k8s.io/group-name`（较新版本也接受 `scheduling.volcano.sh/group-name`）注解指向它。

顺便提一句，对于上游 `scheduling.k8s.io` 的 Workload-Aware Scheduling，目前 Kueue 官方也专门列出了已知限制：Kueue 暂不读取原生 Job 的 `spec.scheduling` 与 `minCount`，TAS 也不考虑上游约束，且两者若各自维护不一致的拓扑键，准入选定的域里调度器反而找不到落点；这说明整个生态在「组」语义上的统一还需要时间，现网选型必须先锁定某一套主控语义。

## Volcano 深潜：会话式调度、队列四态、DRF 公平算例与 HyperNode

理清了两条路线的分水岭，我们先钻进 Volcano 内部，看清它究竟是怎么在一个调度周期里同时把 gang、队列公平性和拓扑感知运转起来的。

Volcano 的部署架构相当紧凑，核心包括四个角色：`volcano-scheduler`（常称 `vc-scheduler`，负责替代默认调度器绑定 `schedulerName: volcano` 的 Pod）、`volcano-controllers`（管理 `Queue`、`PodGroup`、`VolcanoJob` 生命周期并为裸 Pod 自动补建组）、`volcano-admission`（CRD 准入校验与默认值填充），以及较新版本里引入的 `HyperNode` 控制器和运维命令行 `vcctl`。

与事件驱动、一次只嚼一个 Pod 的 `kube-scheduler` 不同，`vc-scheduler` 采用的是极具批处理色彩的「会话式（Session）」调度模型。

它在每个调度周期开始时先调用 `OpenSession` 打开一个新会话，对当前集群里的节点、Pod、`PodGroup` 与 `Queue` 拉取一份一致的内存快照——**正是这份会话内冻结的一致性快照，才保证了联合试算出来的 8 个空节点位置在绑定第 3 个 Pod 时不会被别人中途抢走。**

随后，会话严格按照 `volcano-scheduler-configmap` 里 `actions` 字段书写的顺序依次推进各个动作，最后关闭会话进入下一轮循环。

你可以顺着下面这张流程图走一遍完整的单周期执行链。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    O["OpenSession<br/>打开本轮调度会话"] --> SN["快照内存视图<br/>节点 / Pod / PodGroup / Queue"]
    SN --> E["enqueue<br/>核对队列配额与条件，放行进入 Inqueue"]
    E --> A["allocate<br/>按队列与任务优先级联合试算整组 Pod"]
    A -->|"minMember 全部放得下"| C["Statement.Commit<br/>整组一次性写入绑定"]
    A -->|"任一成员放不下"| D["Statement.Discard<br/>按序撤销本次会话假账"]
    D --> PR["preempt<br/>同队列内高优抢占低优"]
    PR --> RC["reclaim<br/>跨队列按份额回收超额占用"]
    RC --> BF["backfill<br/>把 Pending 小任务塞进零散空位"]
    C --> CL["CloseSession<br/>结束周期等待下一轮"]
    BF --> CL

    classDef init fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef core fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class O,SN,CL init
    class E,A,D,PR,RC,BF core
    class C ok
```

图 3 Volcano 单周期会话调度流水线与 `Statement` 事务提交/回滚流程

从上图中不难看出，`Statement` 就是 Volcano 实现原子绑定的核心数据结构：试算阶段往里塞的每一条节点分配或抢占决定都只是内存里的暂存动作，只有整组达标才会触发 `Commit` 真正生效，但凡中途受阻就调用 `Discard` 全部撤销。

这里有一份典型的 `volcano-scheduler-configmap` 配置骨架，你可以对照上面流程图核对动作顺序和插件分层。

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: volcano-scheduler-configmap
  namespace: volcano-system
data:
  volcano-scheduler.conf: |
    actions: "enqueue, allocate, backfill, reclaim, preempt"
    tiers:
    - plugins:
      - name: priority
      - name: gang
      - name: conformance
    - plugins:
      - name: drf
      - name: predicates
      - name: proportion
      - name: nodeorder
      - name: binpack
      - name: network-topology-aware
```

读懂这份配置时一定要留心两处暗坑。

第一，`actions` 顺序由管理员手工编写，调度器本身不会帮你检查先后合理性——假如你不小心把 `preempt` 写在了 `allocate` 前面，程序照样启动，但实际行为就会彻底乱套。

第二，`tiers` 里的 `nodeorder`（包含均衡打分维度）与 `binpack`（强调紧凑塞满整节点）是方向完全相反的两股力量，如果两边同时拉满权重，调度落点就会在「打散」和「紧凑」之间反复摇摆，最终报表里显得毫无规律。把其余插件的取舍判据也一口气摸清很关键：`gang` 只要集群存在成员大于 1 的集合通信任务就必须开启（纯单 Pod 集群可留可去）；`predicates` 负责过滤不可行节点及 GPU 共享谓词，几乎所有场景都应常开；`proportion` 与 `capacity` 二选一，分别服务多团队弹性权重与精确份额声明，切忌同时启用引发语义冲突；`drf` 仅在队列内 CPU、内存与卡配比悬殊时打开，纯同质 GPU 场景收益很有限；`network-topology-aware` 则必须等到你确实建好了可靠的 `HyperNode` 拓扑树再启用，否则空跑只会徒增每轮会话的计算开销。

说到会话开销，这里也顺手记下一条容量评估经验：由于单轮会话内需要对所有排队任务做整组联合试算，任务总数越多、单作业成员规模越大，单次会话时长就会显著拉长，因此 `volcano-scheduler` 的会话耗时指标必须纳入平台常规监控。同时也要记得，`enqueue` 是把任务从 `Pending` 推进到 `Inqueue` 的唯一关卡——如果队列 `capability` 已满或条件未过，任务压根连试算绑定的 `allocate` 阶段都进不去。

同时也要学会看 `Queue` 的四个状态和 `PodGroup` 的五个相位。

Volcano 的 `Queue` 是集群级对象，状态只有四种取值：`Open` 表示正常接收新 `PodGroup`；`Closed` 表示停止接收新任务，但队列里已在跑的作业继续完成；`Closing` 是控制器关闭队列时的短暂过渡态；`Unknown` 则是控制器与 API Server 失联之类的异常告警信号。

维护窗口需要冻结某个团队的新作业提交时，千万别直接 `kubectl delete queue`，那样会让存量 `PodGroup` 瞬间失去归属甚至失败，正确的姿势是通过下面的命令安全关阀。

```bash
$ vcctl queue operate --name team-a-gpu --action close
$ kubectl get queue team-a-gpu
NAME         WEIGHT   STATE    INQUEUE   PENDING   RUNNING
team-a-gpu   4        Closed   0         0         2
```

可以看到，状态切换为 `Closed` 之后，原本正在运行的 `2` 个作业安然无恙，只是不再放行新作业进入队列。

而 `PodGroup` 则依次经历 `Pending`（等待资源满足）、`Inqueue`（通过 `enqueue` 校验等待绑定）、`Running`（至少 `minMember` 个成员跑起来了）、`Unknown`（部分在跑部分调度不上的异常中间态）和 `Completed`。

日常排查直接敲 `kubectl get pg` 看相位，再跑 `kubectl describe pg` 盯住 `conditions` 里类似 `Unschedulable: 2/8 tasks in gang unschedulable` 的消息——前半截告诉你差几个成员，后半截告诉你聚合后的失败原因，定位速度比挨个翻 Pod 日志快得多。

```bash
$ kubectl describe podgroup train-8x8 -n team-a | grep -A 5 "Conditions:"
Conditions:
  Last Transition Time:  2026-12-16T08:12:04Z
  Message:               2/8 tasks in gang unschedulable: 6 nodes ready, 2 nodes insufficient nvidia.com/gpu
  Reason:                NotEnoughResources
  Status:                "True"
  Type:                  Unschedulable
```

看到 `2/8` 和 `insufficient nvidia.com/gpu`，你一秒就能判断出这是整组卡在了最后两个节点上，而不是镜像拉取或配置写错。

接下来我们看 Volcano 的队列公平性机制，这里最容易混淆的是两套并行插件：`proportion` 与 `capacity`。

默认启用的 `proportion` 插件靠相对权重 `weight` 推算每个队列的应得份额，公式很直观：`deserved = (weight / 全部队列 weight 之和) × 集群总资源`。

一定要记牢，`weight` 是纯相对值且属于软约束：别的队列闲着时，你可以突破自己的应得份额去借用空闲算力；别的队列忙起来时，超额部分又会被 `reclaim` 动作收回来。

如果你非要把 `weight` 当成硬上限理解，那么看到「配了权重 4 却只跑出 2」或者「跑出了 8」时，就会误以为调度器出 Bug 了——前者说明别的队列正在用满自己份额，后者说明别的队列正闲着允许你借用，两种现象都完全符合 `proportion` 插件的设计语义。同时更不要把 `weight` 误当成 SLA 承诺或任务优先级，后者由 `priorityClassName` 和队列自身 `priority` 共同决定。

真正硬性的绝对量字段是 `capability`（队列总用量硬上限，调大等于放弃隔离让单队列吃满全盘，调小会让正常作业长期排队）和 `guarantee`（为本队列物理保留、绝不允许他人占用的保底资源，调大虽稳住了保底却严重压缩共享池拉低整体利用率，调小则丧失确定承诺）；如果你切到 `capacity` 插件（切忌与 `proportion` 同时混用造成语义冲突），就可以直接显式填写 `deserved` 而不用权重推算。

无论怎么配，这三个字段必须满足 `guarantee <= deserved <= capability` 的单调约束，同时 `reclaimable`（默认 `true`）控制超额占用部分是否允许被其他队列回收——一旦设为 `false` 就等于放弃回收弹性，设回 `true` 则反过来要求队列里的任务具备中断恢复能力。

在多资源维度竞争的场景里，最值得单独拎出来算清楚的是 `drf`（Dominant Resource Fairness，主导资源公平性）插件。

为什么多租户队列里不能简单地「按 GPU 卡数 1:1 公平分配」呢？因为真实训练集群里 GPU 未必是唯一的瓶颈：数据加载重度依赖 CPU，checkpoint 缓存吃掉海量内存，通信线程也在抢 CPU 核。

DRF 的核心思路是，把每个任务消耗的每类资源都除以集群对应总量折算出百分比，取其中最大的那个比例作为「主导资源份额」，调度时优先把机会让给主导份额最小的一方。

我们用一组具体的手算示例把 DRF 与按卡数 1:1 拉开差距：假设集群一共有 `64` 张 GPU、`1024` 核 vCPU 和 `4096 GiB` 内存，队列里同时有两个租户源源不断提任务。

甲是数据加载极重的视觉/多模态预处理任务，每 Pod 申请 `1 卡 + 24 vCPU + 96 GiB`；乙是纯计算密集型训练任务，每 Pod 申请 `1 卡 + 4 vCPU + 24 GiB`。

先算各自单 Pod 占集群总量的主导资源比例：甲的 GPU 占比是 `1/64 ≈ 1.56%`，而 vCPU 占比高达 `24/1024 ≈ 2.34%`，所以甲的主导资源是 vCPU（`2.34%`）；乙的 GPU 占比是 `1/64 ≈ 1.56%`，vCPU 占比只有 `4/1024 ≈ 0.39%`，所以乙的主导资源是 GPU（`1.56%`）。

假如按 GPU 数量 1:1 硬切，甲乙各拿 `32` 张卡，此时甲吃掉 `768` vCPU、乙吃掉 `128` vCPU，合计 `896 / 1024` vCPU 接近打满，乙想多用 CPU 都没空间了。

而如果启用 DRF 让两者的总主导份额拉平，即令 `x × (24/1024) = y × (1/64)` 且 `x + y = 64`，解出来 `x ≈ 25.6`（约 `26` 张卡，消耗约 `614` vCPU）、`y ≈ 38.4`（约 `38` 张卡，消耗约 `154` vCPU），vCPU 总占用降到约 `768` 核（约 75%）。

你看，DRF 既遏制了重 CPU 租户靠「卡数不多」无限侵占集群，也顺带暴露出它的两项真实代价：第一，公平不等于整体资源利用率最大化（这里就闲置了约 25% 的 vCPU）；第二，可解释性偏弱，租户甲很容易跑来抱怨「为什么我的卡比隔壁少」。

因此实践里往往只在队列内部或同质租户间开 DRF，跨租户大盘依然靠 `proportion` 权重统筹。

至于跨节点网络拓扑感知，Volcano 在 `topology.volcano.sh/v1alpha1` 下引入了 `HyperNode` CRD，直接把机房网络建成一棵显式树状结构：叶子节点对应真实物理服务器，`spec.tier` 数字越小表示越靠近叶子、通信带宽越高。

下面是一份两层 `HyperNode` 的简化定义，你可以直观看到节点是如何按机柜/ToR 交换机逐层汇聚成集群树的。

```yaml
apiVersion: topology.volcano.sh/v1alpha1
kind: HyperNode
metadata:
  name: rack-tor-01
spec:
  tier: 1
  members:
  - type: Node
    selector:
      labelMatch:
        matchLabels:
          rack: tor-01
---
apiVersion: topology.volcano.sh/v1alpha1
kind: HyperNode
metadata:
  name: spine-pod-a
spec:
  tier: 2
  members:
  - type: HyperNode
    selector:
      exactMatch:
        name: rack-tor-01
  - type: HyperNode
    selector:
      exactMatch:
        name: rack-tor-02
```

相比散落在节点上的裸标签（有人叫 `rack`、有人叫 `tor`、还有人叫 `zone`，调度器根本没法判断它们是不是同一棵拓扑树），`HyperNode` 终于把网络拓扑变成了全集群唯一事实来源（Volcano 也支持对接 UFM、RoCE 或标签自动发现，但生成结果仍需人工核对端口与实际物理连线）。

`network-topology-aware` 插件的打分规则其实非常直观：在满足整组放得下的前提下，所属 `HyperNode` 的层级越低（越靠近叶子交换机）得分越高，同时同一层级内已经放置了越多同任务成员的 `HyperNode` 得分越高——后者专门负责把一个作业的几十个成员紧紧往同一个域里聚拢。业务侧只需在 `PodGroup` 或 `VolcanoJob` 里写上 `networkTopology` 字段：`mode: hard` 配合 `highestTierAllowed: 2` 限定整组必须挤在同一个不超过 Tier 2 的 `HyperNode` 内，装不下就整组 `Pending`；`mode: soft` 则在同域优先打分的基础上允许跨域放宽，尽量把成员往同一个域里聚拢。

## Kueue 深潜：三对象模型、两阶段准入、ResourceFlavor 陷阱与 TAS

讲完大包大揽的 Volcano，我们把镜头切向近年来在社区势头极猛的 Kueue。

Kueue 官方文档开篇就用一句非常克制的话划清了自己的定位：「配额预留有时也叫作业调度，但它绝不应该与 Pod 调度混淆。」

**Kueue 根本不是调度器，它的设计信条是绝不重复造轮子——弹性扩容交给 Cluster Autoscaler，节点打分与绑定交给原生 `kube-scheduler`，Kueue 只专心接管「准入排队与配额账本」这一层。**

这套极简克制的模型由三个核心配置对象加上一个自动生成的运行时对象构成。

`ResourceFlavor` 是集群级对象，通过 `nodeLabels`、`tolerations` 和 `nodeTaints` 把一批同构硬件绑定成一个「资源等价类」；`ClusterQueue` 也是集群级对象，真正持有额度并定义 `resourceGroups`、借用与抢占规则；`LocalQueue` 是命名空间级入口，租户往里提交作业并指向后端的 `ClusterQueue`；而 `Workload` 则由 Kueue 为每个受管 Job 自动创建并跟踪状态，记录 `podSets` 资源汇总和准入条件。

我们顺着一个训练 Job 提交后的完整生命周期走一遍两阶段准入流程。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["用户提交带 queue-name 标签的 Job"] --> WH["Kueue Webhook 自动挂起<br/>spec.suspend=true（不建 Pod）"]
    WH --> WL["控制器生成 Workload<br/>汇总 podSets 总资源需求"]
    WL --> LQ["LocalQueue 映射至目标 ClusterQueue"]
    LQ --> CQ{"ClusterQueue 额度与<br/>flavor 是否够用？"}
    CQ -->|"不够"| WAIT["Workload 留在 Pending<br/>按 StrictFIFO / BestEffortFIFO 排队"]
    CQ -->|"够用"| RES["阶段一：QuotaReserved=True<br/>预留额度（此时仍无 Pod）"]
    RES --> AC{"阶段二：AdmissionChecks<br/>（ProvisioningRequest / MultiKueue 等）"}
    AC -->|"未就绪"| HOLD["占住预留额度等待外部条件"]
    AC -->|"全部 Ready"| ADM["Admitted=True，解除挂起"]
    ADM --> KS["Job 控制器建 Pod<br/>交由 kube-scheduler 逐个绑定"]

    classDef enter fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef run fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef info fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class S,WH,WL,LQ enter
    class CQ,AC,WAIT,HOLD gate
    class RES,ADM info
    class KS run
```

图 4 Kueue 两阶段准入（QuotaReserved 与 AdmissionChecks）及交回默认调度器流程

从上图中不难看出两处非常关键的语义细节。

第一，Kueue 把准入拆成了两段：先做额度预留（`QuotaReserved=True`），再等可选的 `AdmissionChecks`（比如配合云上弹性伸缩的 `ProvisioningRequest` 或者多集群分发的 `MultiKueue`）全部就绪。

在第二段等待期间，配额已经被死死预留下来不会被人抢走，代价则是如果外部扩节点失败卡住，这部分账面额度也会被长时间冻住——排查时只需跑一眼 `kubectl get workloads` 就能看清到底停在哪一段。

```bash
$ kubectl get workloads -n team-a
NAME                      QUEUE    RESERVED IN   ADMITTED   FINISHED   AGE
job-train-8x8-f3a1c       team-a   cq-team-a     False      False      18m
```

看到 `RESERVED IN` 已经有值而 `ADMITTED` 还是 `False`，说明额度已经锁住了，下一步直接 `describe workload` 去看哪个 `AdmissionCheck` 没返回 `Ready` 即可。

第二，由于「额度预留」发生在 Pod 创建之前，而「节点真实占用」发生在 `kube-scheduler` 绑定之后，两个时间点之间天然存在一段「账面已满、节点还空着」的窗口。

如果集群节点已经被零散小任务打碎，甚至会出现 Kueue 爽快放行、解除挂起后 `kube-scheduler` 却绑不上的尴尬局面（比如需要 8 张整机卡，集群里虽然有 8 张空闲卡却分散在两台 4 卡节点上）。

为了堵住这个缝隙，Kueue 准备了强度逐级递减的三层防护机制。

最强的一层是 TAS（Topology-Aware Scheduling，预防），直接在准入阶段就核查节点与机架拓扑的真实剩余布局，装不下根本不放行；中间一层是 `waitForPodsReady`（止损），放行后盯着所有成员是不是在超时时限内全部就绪，超时直接驱逐整个 `Workload` 重排，防止半截任务长期霸占额度；最保守的一层是 `blockAdmission`（串行化），前一个 `Workload` 的 Pod 没全部就绪就绝不放行下一个，用整体吞吐换取准入顺序的可控确定性。三层机制强度依次递减，各自的参数默认值也会随 Kueue 版本演进，落地前务必结合目标发行版核对文档并评估团队能承受的最长排队时间。

接下来，我必须专门为你揭开 Kueue `ResourceFlavor`（API `kueue.x-k8s.io/v1beta2`，注意由早期 `v1beta1` 演进时字段如 `cohortName` 和 `nodeTaints` 已做规范化，配置前务必核对当前版本文档）里一个官方文档专门加警告的反直觉陷阱。

当 Kueue 在准入后选中某个 `ResourceFlavor` 时，它会把该 flavor 的 `spec.nodeLabels` 自动注入 Pod 模板的 `nodeSelector`，把 `spec.tolerations` 注入容忍列表，而 `spec.nodeTaints` 则确保只有显式容忍该污点的作业才能消费这份额度；需要明确的是，这些 `nodeSelector` 在你最初提交 Job YAML 时根本看不见，只有等 Kueue 准入放行之后才会被悄然写进对象里。这种「准入期决定、调度期生效」的间接注入机制非常巧妙，但它也把排查入口一分为二——提交前看原始模板什么都正常，准入后出现 `Pending` 必须检查被注入的最终 Pod 规范。

坑就出在匹配规则上：**Kueue 评估一个 `ResourceFlavor` 是否匹配某个工作负载时，只会比较这个 flavor 自己声明过的标签键，Pod 上带着的其他无关标签键会被直接忽略。**

下面这组「错误写法 vs 正确写法」的对比，建议你直接收藏到团队评审清单里。

```yaml
# 错误：两个兄弟 flavor 使用不同标签键，spot 任务会误匹配到 on-demand
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata:
  name: on-demand-bad
spec:
  nodeLabels:
    on-demand: "true"   # 没声明 spot 键，所以会忽略 Pod 上的 spot: "true"
---
# 正确：共用同一个标签键，靠不同取值严格互斥
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata:
  name: on-demand-good
spec:
  nodeLabels:
    provisioning: on-demand
```

你可以看到，错误写法里 `on-demand-bad` 压根没写 `spot` 这个键，于是当一个声明了 `nodeSelector: {spot: "true"}` 的低成本任务进来评估时，`on-demand-bad` 会把 `spot: "true"` 当空气忽略掉并愉快匹配，结果便宜任务直接吃光了昂贵的按需池。

改为共用 `provisioning` 键（分别取值 `spot` 与 `on-demand`），或者配上对应的 `nodeTaints`，才能把边界彻底焊牢。

在额度流动方面，Kueue 用 `spec.cohortName` 把多个 `ClusterQueue` 编进同一个共享借贷池（Cohort），并靠 `nominalQuota`（名义存款）、`borrowingLimit`（借入授信上限）和 `lendingLimit`（允许借出准备金上限）画出清晰的借贷边界。这里有两个最容易被忽略的缺省行为：不填写 `borrowingLimit` 时，一个队列最多可以把同一 Cohort 里其他队列的全部闲置名义额度借个精光；不填写 `lendingLimit` 时，它也可以把自己的全部名义额度一股脑借给别人，因此「名义额度」和「可用额度」在借贷池里从来不是一回事。

至于借出去之后原租户要回收怎么办，则交由 `preemption` 段里的三个开关决定：`reclaimWithinCohort`（能否回收组内超额额度）、`borrowWithinCohort`（我方借用时能否抢占他人超额部分）与 `withinClusterQueue`（本队列内部能否按优先级抢占）——三者默认全部是 `Never`，不显式打开就绝不抢占，而一旦打开就必须确保被抢占任务具备 checkpoint 恢复能力，否则抢占就等价于白杀任务。

另外队列排队策略也支持 `StrictFIFO`（严格按优先级与创建时间，排在队头的大任务放不进去就会死堵后面所有明明能插进空隙的小任务）和默认的 `BestEffortFIFO`（允许后面的小作业插空提升吞吐），这正好解释了线上为什么明明还有几张空卡、小任务却依然不动——多半是被设成了 `StrictFIFO` 卡在前面大任务身后了。

说到 Kueue 的拓扑感知能力（TAS），它的核心建模与 Volcano 的 `HyperNode` 异曲同工：管理员先创建一个 `Topology` 对象，按从宽到细的顺序定义层级标签键，然后在 `ResourceFlavor` 里用 `spec.topologyName` 引用它。

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: Topology
metadata:
  name: default-ib-topology
spec:
  levels:
  - nodeLabel: "cloud.provider.com/topology-block"
  - nodeLabel: "cloud.provider.com/topology-rack"
  - nodeLabel: "kubernetes.io/hostname"
```

用户提交任务时只需在 Pod 模板上打注解声明三种约束粒度：`kueue.x-k8s.io/podset-required-topology`（硬要求整组落入同一层级域）、`podset-preferred-topology`（软偏好，放不下允许向上升一层放宽）、`podset-unconstrained-topology`（不约束域，只要整体装得下）；较新的 Kueue 版本还补上了按切片约束的能力，可以精细表达类似「每 16 个成员必须同处一个机架」的多级要求，并且 TAS 与 `waitForPodsReady` 天然互补，一个负责准入期预防碎片、一个负责准入后超时止损。

不过 TAS 也有一个极容易让人踩空眼的混合 flavor 规则：只有当某个 `ClusterQueue` 引用的全部 flavor 都声明了 `topologyName` 时，没写拓扑注解的 PodSet 才会被隐式视作开启 TAS（不限域）。

只要清单里混进哪怕一个没声明 `topologyName` 的 flavor，隐式 TAS 就会瞬间失效，没写注解的作业会被默默塞进非 TAS 池里。

因此在一半节点配了拓扑、一半没有的过渡集群里，务必让所有相关模板显式携带拓扑注解。

## 双栈叠加、配置落地与五类锁死集群的反例

讲到这里，一个工程团队在选型会上一定会提出这样的问题：我想用 Kueue 做多部门借贷配额，又想用 Volcano 做整组原子绑定和 `HyperNode` 拓扑调度，能不能把这两套系统叠在一起跑？

答案是可以，但前提是你必须清醒地认识三层闸门叠加后隐藏的两本账风险，并且主动裁掉所有重复语义。

当你把 Kueue、`ResourceQuota` 和 Volcano 同时装进一个集群后，一个训练作业从提交到运行实际上要连过三道彼此独立的关卡：先在准入前过 Kueue 的 `ClusterQueue` 额度校验（不通过则 `Workload` 挂在 `Pending`、根本不建 Pod），解除挂起建 Pod 时再过 API Server 的命名空间级 `ResourceQuota` 校验（注意被挂起的 Job 不占 `ResourceQuota` 却占着 Kueue 预留额度，一旦 `ResourceQuota` 配得比 `ClusterQueue` 还小，Kueue 爽快放行后建 Pod 反而会被 API Server 抛 `exceeded quota` 拒绝，直接把排查方向带偏），最后在调度绑定阶段再过 Volcano 的 `Queue` 与 `PodGroup` 整组校验。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    REQ["用户提交训练 Job"] --> G1{"第一关：Kueue 准入<br/>ClusterQueue 额度"}
    G1 -->|"不足"| W1["Workload Pending<br/>不产生任何 Pod"]
    G1 -->|"放行并解除挂起"| G2{"第二关：API Server<br/>Namespace ResourceQuota"}
    G2 -->|"超限"| W2["Pod 创建被拒<br/>exceeded quota 403"]
    G2 -->|"放行建出 Pod"| G3{"第三关：Volcano 调度<br/>Queue 与 PodGroup 整组"}
    G3 -->|"放不下或额度不足"| W3["PodGroup Pending<br/>Kueue 额度已被冻住"]
    G3 -->|"整组 Commit"| RUN["训练任务正常运行"]

    W1 --> OBS["三处诊断面逐跳核对：<br/>Workload → Pod 事件 → PodGroup"]
    W2 --> OBS
    W3 --> OBS

    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef diag fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class REQ,G1,G2,G3 gate
    class W1,W2,W3 err
    class RUN ok
    class OBS diag
```

图 5 Kueue、ResourceQuota 与 Volcano 三层闸门叠加及等待环诊断链路

如上图所示，双栈乃至三层叠加最危险的故障就是「两本账互相干等」。

Kueue 认为额度够用并解除了挂起，Pod 被建了出来，但此时 Volcano 侧的 `Queue` 上限卡住或者拓扑域凑不齐，于是 `PodGroup` 死死停在 `Pending`；可另一边的 Kueue 却坚信这份额度已经顺利花出去了，死活不肯放行后面排队的其他任务。

如果没有配置 `waitForPodsReady` 超时驱逐止损，整座队列就会彻底停摆在「节点空着、队列排着、三处状态各自自洽」的僵局里。

同样致命的叠加冲突还有另外两类，都会在没有任何报错的前提下悄悄拖垮整个训练平台。

第一类是抢占逻辑打架：Kueue 在准入层按优先级驱逐整组 `Workload`，Volcano 在调度层按 `priorityClassName` 驱逐 Pod，两者的触发条件与受害者挑选启发式完全不同，同时打开就会出现「刚放行、立刻被另一层踢掉」的来回震荡。

第二类是双层拓扑树冲突：Kueue 的 `Topology` 与 Volcano 的 `HyperNode` 一旦节点标签或层级键定义有丝毫偏差，就会上演「Kueue 选好了域、Volcano 却说不满足硬约束」的死局，而且这种不一致并不会在配置提交阶段报错。

因此，叠加方案能长期稳定运维的唯一铁律只有一条：同一件事只允许一层当家。

具体切分通常是让 Kueue 独占配额账本、借贷与唯一抢占权，让 `ResourceQuota` 只充当数值明显放大的防误提交安全阀（比如设为比队列上限更大，避免反咬一口），让 Volcano 专心负责 `PodGroup` 整组绑定与 `HyperNode` 落点（它的 `Queue` 只设合理 `capability` 防止单队吃满，而不再另配冲突抢占），并且把「Workload 已准入但 PodGroup 停留 `Pending` 超过 N 分钟」配成一条独立的跨层告警。

落地队列规划时，还有一个容易忽略的数学细节：不管你是按团队分（组织与预算账单清晰，但队内轻重任务混杂容易互挤，跨团队协作任务无处安放）、按优先级分（生产与实验抢占隔离直观，但同一优先级池里不同团队仍需二次分配，甚至造成队列数成倍膨胀），还是按任务类型分（训练、推理、评测各自匹配最贴合的调度约束，但与组织账本错位导致成本难归集），实践中最稳妥的组合往往是「先按团队分池、池内再按任务类型分队列」，因为预算责任归团队，调度参数归任务形态。

而且务必严控队列数量，不要看到组织架构里多一个小组就顺手新建一个队列，因为每多新增一个队列就会同时改变所有既有队列的 `weight` 分母——原本 4 个权重均为 1 的队列各得 25%，随便多加一个权重 1 的队列，四个老团队会在自己毫无察觉的情况下同时降到 20%，「只加一个队列」实质上是一次波及全集群的全局参数变更。

与此同时，配置校验也不会替你拦住「所有 `guarantee` 之和超过集群容量（比如 4 个队列各保底 30% 合计 120%）」或者「所有 `capability` 之和失控」这种问题，规划时必须先守住「保底之和小于物理总容量、留出公共共享池」，再按错峰特征适当放开 `capability`，最后才用 `weight` 表达竞争时的相对份额。

下面我给出一份最小可落地的双栈示例配置，把前文所有的关键核对点集中展示在一处（实际部署前请结合目标版本核对字段名）。

```yaml
# 1) Volcano 侧：Queue 上限 + PodGroup 显式设 minMember=8
apiVersion: scheduling.volcano.sh/v1beta1
kind: Queue
metadata:
  name: team-a-gpu
spec:
  weight: 4
  capability:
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
  minMember: 8                # 必须与 Job parallelism 相等，设为 1 等于无 gang
  queue: team-a-gpu
  priorityClassName: high
---
apiVersion: batch/v1
kind: Job
metadata:
  name: train-8x8
  namespace: team-a
  labels:
    kueue.x-k8s.io/queue-name: team-a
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

这段配置里最需要你核对三处：`PodGroup.spec.minMember: 8` 必须与 `Job.spec.parallelism: 8` 完全一致（否则只要改了一侧没改另一侧，gang 约束要么当场失效要么永远卡死）；Pod 模板注解 `scheduling.k8s.io/group-name` 必须精确指向已存在的 `PodGroup` 名字（写错一个字符就会被当作无组裸 Pod 放行）；而 `Job` 元数据标签 `kueue.x-k8s.io/queue-name: team-a` 则把它接进了下面的 Kueue 准入队列里。

```yaml
# 2) Kueue 侧：共用标签键区分卡型 flavor，持有配额与借用上限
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

请看清上面 `ResourceFlavor` 里的 `gpu-model: a100`：以后新增 H100 时务必继续沿用同一个键写 `gpu-model: h100`，千万不要改成 `is-h100: "true"`；同时务必确保 `nodeLabels` 与物理节点真实标签严格一致，因为标签漂移不会报语法错，只会在 Kueue 准入放行后让 Pod 永远卡在 `Pending`。

另外在治理权限上，队列对象（`Queue`、`ClusterQueue`、`ResourceFlavor`）的写权限必须严格收敛到平台管理员手里，业务租户只保留 `LocalQueue` 只读与命名空间内提交作业权限；每次调权重或保底额都要走代码评审，记录清楚它影响了哪些老队列的 `deserved` 分母，并在变更前后对比排队时长与准入成功率。

最后，关于「拓扑约束到底该选硬绑定还是软偏好」，其实判据可以压成一句极其朴素的话：**如果「落错域带来的通信减速代价」大于「多等一会儿的排队代价」，就果断选硬绑定，反之就选软偏好。**具体评审时可以对着六项事实逐条核对：通信极敏感、同规格域数量充足、任务时长以小时至天计、队列可接受一定排队且容忍域内碎片时，偏硬绑定；相反，域数量本身很少怕饿死、任务短小重试便宜、碎片必须吃掉来保整体利用率时，偏软偏好。量不出通信损失与等待时长这两个数就默认全上硬绑定的团队，往往会在几个月后被满屏的域间碎片逼着回头重构。

在真实现网里最稳妥的折中往往是「在资源池层做硬绑定，在池内节点层做软偏好」——靠 `ResourceFlavor` 或 `Queue` 把同型号、同大域的节点硬性圈成一个池子，池子内部放手让调度器自由择优，避免任务硬绑死到具体的 `hostname` 或某个机架把集群切成一格一格的孤岛。

而当线上真有人怀疑「我的任务是不是没拿到好拓扑」时，别光听研发凭感觉说训练慢，立刻跑一条命令导出所有成员的节点与机架分布，再交叉核对 NCCL bus bandwidth 台阶、交换机端口与 PFC 计数以及 `PodGroup`/`Workload` 的 `conditions`。

```bash
$ kubectl get pods -l job-name=train-8x8 -n team-a -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.nodeName}{"\n"}{end}' | sort -k2
train-8x8-0	gpu-r1-n01
train-8x8-1	gpu-r1-n02
train-8x8-6	gpu-r1-n07
train-8x8-7	gpu-r4-n03
```

一眼就能看到第 7 号成员单独掉进了 `gpu-r4` 机架，整组原本能在 `r1` 同交换机下跑满的 all-reduce 瞬间被拖进跨 Spine 路径——这种客观落点证据比口头争论「是不是代码变慢」有效得多。顺带还要核验 `PodGroup` 与 `Workload` 的 `conditions` 里是否留有无法落入指定域的记录，以及交换机端口的拥塞和 PFC 计数器是否出现异常抬升，把四类证据串在一起才能彻底定性是不是拓扑失效。

为了帮你一口气排掉日常巡检里最常见的五颗雷，我把拓扑感知三条落地路径以及五类把集群锁死的典型反例汇成了一张速查表。

| 分类 | 对象 / 典型反例 | 现场表征与可验证判据 | 根因定位与正确处置 |
| :--- | :--- | :--- | :--- |
| 拓扑路径一 | `nodeAffinity` 节点标签硬绑 | 零依赖易审计，但节点间利用率失衡 | 适合整机静态属性，避免绑死具体 `hostname` 切碎集群 |
| 拓扑路径二 | 设备插件 `GetPreferredAllocation` / NRI | 只对节点内单 Pod 生效，不参与选节点 | 仅作本机 NUMA 与卡间偏好，多卡拓扑与跨机交给调度层或 DRA |
| 拓扑路径三 | `HyperNode` / Kueue TAS 调度插件 | 按树层级聚拢整组 Pod，预防碎片 | 需维护单一拓扑事实源，两套同时开启时严禁层级键不一致 |
| 反例一 | 默认调度器直接跑多机训练 | 部分 Pod Running、部分 Pending，分配率满但无进展 | 集合通信干等超时不自愈；凡成员 >1 且有集合通信必上 gang |
| 反例二 | `PodGroup` 的 `minMember` 配成 `1` | `kubectl get pg` 看得见对象，但依然部分启动 | 自动建组默认 `minMember=1`；核验必须等于成员总数且注解正确 |
| 反例三 | 硬绑具体机架或节点名 | 空闲卡 64 张却全堵着排队，binpack 完全失效 | 改为池化约束（flavor/nodegroup），池内放开自由选点 |
| 反例四 | Kueue + Volcano 两本账等待环 | Workload 已准入、PodGroup Pending、节点有空卡 | 统一 `Queue` 额度与拓扑单一归属，配跨层告警与 `waitForPodsReady` |
| 反例五 | 把 `weight` 或 `borrowingLimit` 当硬配额 | 紧张时拿不满、空闲时超额跑，引发误报 | 权重是软比例且可借出；确定承诺只能靠 `guarantee` 与 `capability` |

还要记得补上一句关于能力边界的清醒认知：Gang Scheduling 解决的是成员不齐的死锁，队列解决的是多租户的份额与顺序，拓扑感知解决的是落点通信路径，DRF 解决的是多维度份额公平。

但它们统统管不了「租户拿到卡之后是不是在空转浪费」以及「训练代码本身写得慢不慢」——在多租户共享集群里，甚至经常出现所有队列指标一切健康、资源分配率满格，而真实训练吞吐却停滞不前的情况。同时，当你在集群里划分好了不同层级的池子之后，更细的节点内多卡切分、NVLink 选卡与显存配额约束依然要回到底层 [[云原生/AI算力集群工程/04 GPU 调度——Device Plugin、MIG 与共享方案|GPU 调度与共享方案]] 或 DRA 去落地，至于资源分配后的利用率核算与异常慢节点排查，则会直接把我们引向后面的 [[云原生/AI算力集群工程/07 算力计量与成本管理|算力计量与成本管理]] 与 [[云原生/AI算力集群工程/08 xPU 可观测——DCGM、XID 与慢节点检测|xPU 可观测]]。

## 总结

在今天这篇文章中，我为你详细讲解了为什么原生 `kube-scheduler` 逐 Pod 绑定的假设在多机训练面前会引发占卡死锁、队列堵塞与碎片浪费，并沿着调度器层原子绑定和准入层门控两条路线，彻底拆解了 Volcano（会话式流水线、`Statement` 事务、`PodGroup`、`Queue` 四态与四类额度字段、DRF 主导资源公平与 `HyperNode`）和 Kueue（三对象模型、两阶段准入、`ResourceFlavor` 标签键陷阱、Cohort 借贷、`StrictFIFO`/`BestEffortFIFO` 与 TAS）的实现原理、典型配置与叠加边界。

说到底，大规模训练调度要补的并不是什么高深的数学技巧，而是「组、账、位置」这三层语义：用 Gang 保证整组共进退，用队列与配额让租户拿到可预期的算力承诺，用拓扑感知把密集通信收敛在最短物理路径上，同时在双栈叠加时坚持「同一件事只由一层负责」。如果你正准备在现网落地这套体系，别忘了先用 `kubectl describe podgroup`、`kubectl get workloads` 和落点分布直方图建立统一诊断面，再一步步收紧拓扑约束，并核清它们与 DRA 动态资源分配以及上游组调度特性的边界分工。

不过，当我们把资源池切进一个个 `Queue`、`ClusterQueue` 和 `Namespace` 之后，更棘手的治理问题马上就会浮出水面：Kubernetes 的 `Namespace` 到底能不能挡住恶意租户？GPU 为什么绝不能像 CPU 一样做超卖？额度借给别的团队之后原租户要回收该走哪条时序？在下一篇文章 [[云原生/AI算力集群工程/06 多租户隔离与配额治理|多租户隔离与配额治理]] 中，我们就一起来彻底拆解多租户隔离、借贷回收与审计归属的完整治理体系。

## 参考资料

1. Volcano Official Documentation, *Architecture, Queue & PodGroup*: https://volcano.sh/docs/Concepts/Queue
2. Volcano Official Documentation, *Scheduler Plugins (gang / drf / binpack)*: https://volcano.sh/docs/Scheduler/Plugins/gang
3. Volcano Official Documentation, *Network Topology Aware Scheduling (HyperNode)*: https://volcano.sh/docs/KeyFeatures/NetworkTopologyAware
4. Kueue Official Documentation, *Overview & All-or-nothing Scheduling*: https://kueue.sigs.k8s.io/docs/overview/
5. Kueue Official Documentation, *ClusterQueue & ResourceFlavor*: https://kueue.sigs.k8s.io/docs/concepts/cluster_queue/
6. Kueue Official Documentation, *Topology-Aware Scheduling (TAS)*: https://kueue.sigs.k8s.io/docs/concepts/topology_aware_scheduling/
7. Kueue Official Documentation, *Workload-Aware Scheduling Integration Limits*: https://kueue.sigs.k8s.io/docs/concepts/workload_aware_scheduling/
