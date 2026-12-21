---
title: "19 默认调度器与高级调度——Scheduling Framework、亲和性、抢占与 DRA 动态资源分配"
date: 2026-12-16
tags: [Kubernetes, 云原生, 调度, GPU, 软件架构]
keywords: [kube-scheduler, Scheduling Framework, activeQ, backoffQ, unschedulablePods, Binding Cycle, NodeAffinity, PodTopologySpread, Preemption, PriorityClass, DRA, KEP-3063, ResourceClaim, ResourceSlice, DeviceClass]
aliases: [默认调度器与高级调度, Scheduling Framework与DRA, Kubernetes调度机制]
---

# 19 默认调度器与高级调度——Scheduling Framework、亲和性、抢占与 DRA 动态资源分配

**摘要：**

在资源账本、QoS 与三层弹性伸缩机制协同运转之后，所有新生成的 `Pending` Pod 都会汇总到 `kube-scheduler` 门前排队等待落脚点。本文沿着「三队列与双周期并发架构 → Scheduling Framework 插件流水线 → 亲和性与拓扑分布性能账 → 优先级抢占与 PDB 软约束 → DRA 动态资源分配破局异构硬件」这条因果链，为你彻底讲透默认调度器的底层工程实现。文章先阐明调度器只写 `pods/binding` 的决策与执行解耦设计，拆解活跃队列 `activeQ`、退避队列 `backoffQ` 与不可调度池 `unschedulablePods` 的指数退避和事件唤醒条件，剖析单线程串行调度周期配合内存快照 `Snapshot`、节点假设缓存 `Assume` 与异步绑定周期实现高吞吐及依靠节点乐观并发校验防超卖的原理；随后贯通前置入队到绑后全部插件扩展点，揭示 `CycleState` 状态共享与 `Permit` 门禁对成组调度的意义，对比节点亲和 `NodeAffinity`、Pod 间亲和拓扑域扫描性能账、拓扑分布单侧偏差公式、`minDomains` 空域陷阱及污点容忍机制，还原抢占中 `nominatedNodeName` 提名、`GracefulTermination` 宽限与 PDB 最小违反排序细节；最后深入剖析传统扩展资源模型与 Device Plugin 为何无法表达 GPU 型号、显存切分与卡间互联拓扑，完整拆解引入设备类 `DeviceClass`、设备切片 `ResourceSlice`、资源声明 `ResourceClaim` 与容器设备接口 CDI 实现结构化参数动态资源分配及跨容器设备共享的完整架构。

## 调度器只做决策不做执行：三队列、缓存快照与双周期并发架构

今天我和你分享的主题是：Kubernetes 默认调度器 `kube-scheduler` 的核心运行架构、Scheduling Framework 插件化流水线、高阶拓扑约束与抢占，以及面向现代异构算力的 DRA 动态资源分配机制。

在上一篇 [[云原生/Kubernetes核心原理与架构/18 资源模型、QoS 与弹性伸缩——Requests-Limits、驱逐机制与 HPA、VPA、CA 协同|资源模型、QoS 与弹性伸缩]] 中，我为你梳理了 `requests` 作为调度底账与节点 `Allocatable` 容量扣减的规则，也看到了无论 HPA 扩出多少新副本，它们在一开始都只是一个个 `spec.nodeName` 为空的 `Pending` 对象。

把这些光有理想、没有着落的 Pod 精准匹配到最合适的宿主机上，正是 `kube-scheduler` 的全部使命。

不过，在钻进调度算法之前，你必须先牢记一条贯穿 Kubernetes 架构设计的根本原则：**默认调度器只做决策，绝不碰任何执行动作，** 它唯一修改的只是通过 `pods/binding` 子资源把节点名字写进 `Pod.spec.nodeName`，至于拉镜像、建沙箱和挂载存储卷，全部由节点上的 `kubelet` 通过 List-Watch 自己领回去落地。

这种「决策与执行彻底解耦」的思路承袭自 Google Borg 与 Omega 系统的十年经验，带来了两个极佳的工程收益：一方面，调度器是一个完全无状态的控制面决策引擎，即便进程短暂重启也不会影响已经在节点上跑着的任何容器；另一方面，只要它手里攥着一份足够快的全集群节点和 Pod 内存视图，就能以极高的并发吞吐处理成千上万个待调度 Pod。

那么问题来了：`kube-scheduler` 是如何组织待调度队列、又如何在「保持内存视图绝对一致」与「避免网络 I/O 拖慢调度吞吐」之间取得平衡的呢？

如果你打开 Kubernetes 源码树里的 `pkg/scheduler/internal/queue/scheduling_queue.go`，就会看到调度器并不是把所有 Pending Pod 塞进一个普通的先进先出队列里死等，而是精心设计了三座彼此接力的内部队列：`activeQ`（活跃队列）、`backoffQ`（退避队列）和 `unschedulablePods`（不可调度队列）。

当控制器刚创建一个新 Pod 且 `spec.nodeName` 为空时，Informer 监听到事件，首先会经过一个名叫 `PreEnqueue` 的入队前守门检查——例如如果 Pod 上挂着外部控制器尚未移除的 `spec.schedulingGates`（调度门，v1.30 起 Beta 默认启用），`SchedulingGates` 插件会直接把它拦在门外，让它连 `activeQ` 都进不去。

我们可以直观对照一下带调度门的 Pod 在集群里的真实表现：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: gated-train-job
spec:
  schedulingGates:
  - name: example.com/wait-dataset-warmup
  containers:
  - name: trainer
    image: myrepo/pytorch:v2.5
```

```bash
$ kubectl get pod gated-train-job -o jsonpath='{.status.conditions[?(@.type=="PodScheduled")]}'
{"lastTransitionTime":"2026-12-16T10:12:04Z","message":"Scheduling blocked by schedulingGates","reason":"SchedulingGated","status":"False","type":"PodScheduled"}
```

看到上面的 `reason: SchedulingGated` 之后，你就能瞬间避开线上排障最常踩的一个误区：虽然这个 Pod 同样显示为 `Pending`，但它根本没有被 `kube-scheduler` 放进队列执行过 `Filter`，`Events` 里也不会有任何 `Insufficient cpu` 提示；如果你在没检查 `schedulingGates` 的前提下直接去扩容节点池，扩再多机器它也不会动弹半分，必须等待负责数据预热的外部控制器通过 PATCH 移除 `spec.schedulingGates` 之后才会放行入队。

只要通过了 `PreEnqueue` 检查，Pod 就会立即进入 `activeQ`，等待调度器主循环按优先级（由 `QueueSort` 插件排序）依次出队调度。

如果某一次出队后把所有节点都筛了一遍还是找不到落脚点，这个 Pod 就不会继续霸占 `activeQ` 浪费 CPU，而是根据这次调度失败的轮次进入 `backoffQ`（遵循默认初始 `1` 秒、指数翻倍封顶 `10` 秒的退避定时器），或者直接打入冷宫存进 `unschedulablePods` 队列。

在日常观测调度器健康度时，你不需要翻看冗长的 `-v=4` 日志，直接读出 `kube-scheduler` 暴露的三队列深度指标就能立刻定界：

```bash
$ kubectl get --raw /metrics | grep '^scheduler_pending_pods'
scheduler_pending_pods{queue="active"} 2
scheduler_pending_pods{queue="backoff"} 4
scheduler_pending_pods{queue="unschedulable"} 19
```

对照这三行指标就能一眼看穿队列堵在哪里：如果 `active` 持续居高不下，说明单位时间创建速率超过了调度器吞吐上限；如果 `backoff` 跳高，说明一批 Pod 刚刚经历临时调度失败或绑定冲突正在指数退避等待重试；而一旦 `unschedulable` 出现非零堆积，就说明集群已经实打实地卡在了资源配额不足或硬约束冲突上，必须等待 `ClusterEvent` 唤醒或者人工干预。

这里藏着一个很多运维在扩容节点时经常产生误解的关键机制：掉进 `unschedulablePods` 的 Pod 什么时候才能重见天日呢？

调度器绝不会傻乎乎地每秒把几千个无解的 Pod 重新拿出来空跑一遍 `Filter`，它只在监听到对应的 `ClusterEvent`（集群状态变化事件，比如新节点加入、节点 Taint 被摘除、同节点已有 Pod 删除释放出资源、PVC 完成绑定或者新 `ResourceSlice` 上报）时，才把真正有可能被这次事件解锁的 Pod 从 `unschedulablePods` 唤醒搬回 `backoffQ` 或 `activeQ`；同时配有一轮周期性的保底清扫（默认每 5 分钟把停留过久的 Pod 移入 `backoffQ` 重试一次）。

看明白了三队列的排队逻辑，接下来我们再看调度器内部真正精妙的一刀切分——调度周期（Scheduling Cycle）与绑定周期（Binding Cycle）的双阶段并发模型。

为了彻底看懂这一刀为什么要这么切，我们先设想一个反例：假如调度器开 16 条 goroutine 同时并行从 `activeQ` 里抓出 16 个 Pod 一起跑 `Filter` 和 `Score`，会发生什么？

Pod A 刚在 `Filter` 里看到 `node-1` 还剩 4 GiB 内存决定选它，就在它准备打分的这一微秒，隔壁 goroutine 里的 Pod B 已经顺手把 `node-1` 仅剩的 4 GiB 内存占走了，结果两条并发流同时认定 `node-1` 放得下自己，最后造成节点资源严重超卖。

反过来，如果把整个流程——包括向 `kube-apiserver` 发起 HTTP 请求更新 `pods/binding` 以及等待 CSI 存储卷完成预处理挂载——全部锁在同一条单线程里串行执行，那么一次跨机房网络抖动或慢存储绑定耗时 500 毫秒，整个集群的调度吞吐量就会瞬间跌到每秒 2 个 Pod。

于是 Kubernetes 源码（`pkg/scheduler/schedule_one.go`）用了一种极其干脆的架构拆分破除了这个两难困局：

- 调度周期（Scheduling Cycle）严格单 goroutine 串行执行：调度器从 `activeQ` 队首取出一个 Pod，在周期开始时对本地 `SchedulerCache` 拍摄一份只读内存快照 `Snapshot`，然后基于同一份冻结的快照依次运行 `Filter → Score → Reserve → Assume`。因为整个决策期没有任何并发写干扰、且 `AssumePod` 会在结束瞬间把这只 Pod 占用的资源提前写入内存账本，所以紧接着下一个出队的 Pod 立马就能看到「`node-1` 刚才已经被 Pod A 预订了 4 GiB」，天然消除了单调度器内的并发撞车。
- 绑定周期（Binding Cycle）剥离到独立 goroutine 异步并行执行：一旦调度周期在内存里算好了结果并完成了 `Assume`，主线程立刻撒手去调度队列里的下一个 Pod，而把最耗时的 `Permit`（等待外部审批）、`PreBind`（例如等待 CSI 准备卷）、`Bind`（向 API Server 写入 `pods/binding` 对象）以及 `PostBind` 丢进并发池（并发度默认 `16`）异步完成。

当然，异步绑定依然存在「先记账、后写库」的乐观风险。万一在异步 `PreBind` 或 `Bind` 阶段网络超时、目标节点恰好在同一时刻被管理员 `cordon`、或者与另一个自定义调度器发生了跨实例并发碰撞，该怎么办呢？

此时调度器会立即执行两条对称的清理动作：调用 `Unreserve` 扩展点清理插件里的临时占位，再调用 `ForgetPod` 把刚才提前记进 `SchedulerCache` 的幽灵账本擦除干净，最后把这只倒霉的 Pod 送回退避队列等待下一轮重来。如果极端异常下某第三方自定义插件在 `PreBind` 报错却忘记释放占位，就会在缓存里残留「幽灵占位」——节点明明还空着，调度器却坚持报 `Insufficient memory`，通常在观察到 `kubectl describe node` 的 `Allocated resources` 与实际运行 Pod 求和对不上时，滚动重启调度器重建缓存即可立即校验并消除。

不仅如此，哪怕调度周期完美通过、异步 `Bind` 也已经成功把 `spec.nodeName` 写入了 `etcd`，如果因为 Informer `List-Watch` 几百毫秒的同步延迟导致调度器缓存滞后于节点真实状态（或者存在多调度器并发竞争同一台节点），宿主机上的 `kubelet` 在收到 Pod 后还会运行最后一道铁闸 `admitPod` 执行本地资源二次校验——装得下就创建容器，装不下就直接以 `UnexpectedAdmissionError` 拒收 Pod（置为 `Failed`），由上层控制器重建新 Pod 重入调度队列。这就是 Kubernetes 用「单机缓存快照串行 + 异步绑定回滚 + 节点最终防线」拼出来的完整乐观并发体系。

还有一处大集群必须知道的调优参数叫 `percentageOfNodesToScore`。在拥有 5000 台节点的超大规模集群里，哪怕用多核并发打分，给每个 Pod 遍历 5000 台节点跑一遍复杂 `Score` 插件也是巨大的浪费。因此调度器默认采用动态采样比例：小集群几乎评估 `100%` 节点，节点越多比例逐步线性下降，直到 5000 节点规模时默认只评估 `5%` 至 `10%` 满足 `Filter` 的可行节点就会提前收手选出高分节点（下一次则从上次停下的节点索引位置顺延轮转扫描，避免总是打分同一批节点）。

下面这张架构图完整串联了 `kube-scheduler` 内部的三队列状态流转、缓存快照以及串行调度周期与异步绑定周期之间的回滚接口，你可以顺着实线与虚线把整个调度循环走一遍。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    IN["Informer 监听新 Pending Pod"] --> PE{"PreEnqueue 检查<br/>如 SchedulingGates"}
    PE -->|"存在 Gate"| GATE["拦截在队列外<br/>不触发 FailedScheduling"]
    PE -->|"通过"| AQ["activeQ<br/>按 QueueSort 优先级排序"]

    UNSCHED["unschedulablePods<br/>不可调度暂存池"] -->|"监听 ClusterEvent 唤醒<br/>如节点/Pod/PVC/ResourceSlice 变更"| BQ["backoffQ<br/>1s -> 10s 指数退避"]
    BQ -->|"退避到期"| AQ

    AQ -->|"单 goroutine 串行出队"| SNAP["拍摄 SchedulerCache 只读 Snapshot"]
    SNAP --> SC["Scheduling Cycle（串行）<br/>PreFilter -> Filter -> PreScore -> Score -> Reserve -> Assume"]
    SC -->|"Filter 全灭"| PF["PostFilter 抢占或失败<br/>写入 FailedScheduling 事件"]
    PF --> UNSCHED

    SC -->|"选定节点并 Assume 入内存账本"| BC["Binding Cycle（独立 goroutine 异步并发）<br/>Permit -> PreBind -> Bind (pods/binding) -> PostBind"]
    BC -->|"绑定成功"| KL["kubelet Watch 认领<br/>admitPod 最终资源兜底检验"]
    BC -->|"Bind 失败或超时"| ROLL["触发 Unreserve + ForgetPod<br/>抹除内存幽灵占位"]
    ROLL --> BQ

    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef serial fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef async fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class PE,GATE,AQ,BQ,UNSCHED q
    class SNAP,SC,PF serial
    class BC,ROLL async
    class KL ok
```

图 1 `kube-scheduler` 内部三队列机制与串行调度周期、异步绑定周期分离架构

从上图中不难看出，下一次当线上出现大规模 Pending 故障时，你只要先查两样东西就能瞬间定界：查看 `kubectl describe pod` 里的 `Events` 和 `status.conditions` 中的 `PodScheduled`，如果 `spec.nodeName` 为空且有 `0/N nodes are available` 事件，说明停在串行 `Filter` 阶段；如果 `PodScheduled` 为 `False` 且 reason 是 `SchedulingGated`，说明还被挡在 `PreEnqueue` 之外；而如果 `spec.nodeName` 已经写上却迟迟没跑容器，调度器其实早已交卷，排障方向必须立刻转到绑定周期或节点 `kubelet` 一侧。

我们来看一眼真实线上排障时最典型的一段 `FailedScheduling` 事件输出，学会把这一段文本机械拆解成可验证线索：

```bash
$ kubectl describe pod ml-worker-84f9b -n ai-prod | grep -A 6 "Events:"
Events:
  Type     Reason            Age    From               Message
  ----     ------            ----   ----               -------
  Warning  FailedScheduling  18s    default-scheduler  0/24 nodes are available: 8 Insufficient nvidia.com/gpu, 12 node(s) had untolerated taint {dedicated: train}, 4 node(s) didn't match Pod's node affinity/selector. preemption: 0/24 nodes are available: 24 Preemption is not helpful for scheduling.
```

请把目光停在 `Message` 里的两段核心统计上：前半段 `0/24 nodes are available` 说明调度器本地缓存一共看见了 `24` 台节点，其中 `8` 台卡在缺少扩展资源 `nvidia.com/gpu`、`12` 台因为节点污点 `{dedicated: train}` 未被容忍直接被 `PodToleratesNodeTaints` 排除、剩下 `4` 台没过 `NodeAffinity` 检查，`8 + 12 + 4 = 24` 刚好严丝合缝覆盖全集群；后半段 `preemption: ... 24 Preemption is not helpful for scheduling` 则明确告诉你，就算把这 24 台节点上所有低优先级 Pod 全清光，依然因为硬约束或物理资源上限过不了 `Filter`，此时再调高 `PriorityClass` 也毫无意义，唯一的出路是扩容对应节点池或修改约束声明。

## Scheduling Framework 插件化流水线：从 QueueSort 到 PostBind 的全生命周期扩展

搞懂了队列与双周期的骨架之后，接下来我们就可以掀开调度周期和绑定周期的「血肉」——这就是自 Kubernetes v1.19 正式定型并支撑起所有现代高级调度能力的 Scheduling Framework（调度框架）。

在 Scheduling Framework 诞生之前，如果你想给默认调度器加一点定制逻辑（比如 GPU 拓扑偏好或自定义配额校验），社区只给你留了两条极其别扭的出路：要么直接把整份 `kube-scheduler` 源码 fork 下来改完自己编译，每次上游发版合并代码痛不欲生；要么使用早期的 Scheduler Extender，在调度器进程外面另起一个独立的 HTTP 服务，让 `kube-scheduler` 每次做 Filter 或 Score 时通过网络 HTTP POST 把庞大的节点列表和 Pod 对象序列化发给外部服务。

Extender 虽然在语言选择上自由（可以用 Python 或 Java 写），但在真实大规模集群里很快暴露出了硬伤：每次调度都要做一轮 JSON 序列化和 HTTP 往返，不仅延迟高达几十毫秒直接拖垮调度吞吐，而且它只支持 `Filter`、`Prioritize(Score)`、`Preempt` 和 `Bind` 这四个粗粒度阶段，完全插不进队列排序、内存预留或延迟绑定等核心流程。

为了同时拿下「零序列化开销的高性能」和「全生命周期任意扩展的灵活性」，Kubernetes 社区借鉴编译器流水线思路重构了调度器：**将原有的内置预选优选逻辑全部拆散重构为一个个标准 Go 插件（Plugin），通过 `KubeSchedulerConfiguration` Profile 声明式编排，编译进同一进程通过函数调用串联运行。**

我们顺着一个 Pod 的生命足迹，把 Scheduling Framework 提供的全部核心扩展点依次串起来：

1. `PreEnqueue`：决定 Pod 能否进入 `activeQ` 的前置门禁，典型实现如 `SchedulingGates`（存在未就绪门禁直接拦截）。
2. `QueueSort`：决定 `activeQ` 队列出队顺序，全局仅允许激活一个插件（默认按 `PriorityClass` 优先级数值降序、同优先级按入队时间戳升序）。
3. `PreFilter`：在正式逐节点运行 `Filter` 之前对当前待调度 Pod 做一次周期级预计算，或者提前检查全局前置条件（若 `PreFilter` 返回 `Unschedulable`，直接短路跳过全部节点的遍历）；计算出的中间索引数据会塞进周期上下文 `*framework.CycleState` 供后续插件零重复计算地直接读取。
4. `Filter`：逐节点并发执行硬约束筛选（对应早期概念里的「预选」），任何插件返回非 `Success` 状态即刻短路退出、直接淘汰该节点，默认把计算极快的插件（如节点可调度状态、资源余量 `NodeResourcesFit`）排在慢插件（如 `VolumeBinding`、`InterPodAffinity`）前面执行。
5. `PostFilter`：仅当所有节点都在 `Filter` 阶段被全军覆没时才会触发的补救入口，内置的 `DefaultPreemption` 抢占插件就挂载在这里。
6. `PreScore` & `Score` & `NormalizeScore`：进入「优选」打分阶段，`PreScore` 先做好共享上下文预计算；`Score` 并发给每个通过筛选的节点打出一个整型分数；接着 `NormalizeScore` 将不同插件量纲各异的原始分统一映射到 `[0, 100]` 标准化区间，再乘以配置文件里的插件权重加权求和（同分节点按集群配置或确定性策略决断）。
7. `Reserve` & `Unreserve`：在调度周期收尾、选定最高分节点后同步调用，用于让有状态插件（如卷绑定占位、DRA 设备内存占位）在调度器内存里完成资源预留；如果后面的绑定阶段出了任何差错，调度器保证调用成对的 `Unreserve` 把刚才预留的状态全部吐回来。
8. `Permit`：进入异步绑定周期后的第一道控制闸门，这是整个框架实现成组批调度（Gang Scheduling / Coscheduling）最核心的支点——插件可以返回 `Approve`（立即放行绑定）、`Deny`（直接驳回并触发 `Unreserve`）或者 `Wait(timeout)`（把当前 Pod 的异步 goroutine 挂起阻塞等待，直到整组 8 个分布式训练 Pod 全部通过调度周期抵达 `Permit` 门前，再一齐通知放行进入实际绑定，或者超时后集体回滚释放所有占位）。
9. `PreBind` & `Bind` & `PostBind`：异步绑定的落地收尾阶段——`PreBind` 负责在绑定前执行必要的远程准备工作（例如 PVC 提前绑定 PV、通过控制面通知存储/网络系统就位）；`Bind` 真正向 API Server 写入 `Binding` 对象（通常只有默认 `DefaultBinder` 生效）；`PostBind` 则是绑定落定后的只读收尾通知（如清理监控审计缓存）。

为了让你直观感受到「同一个插件横跨多个扩展点接力」是怎么运作的，我们不妨拿内置的 `VolumeBinding` 存储绑定插件走一遍。当一个 Pod 引用了 `WaitForFirstConsumer`（延迟绑定）模式的 PVC 时，调度周期里的 `Filter` 阶段只负责确认候选节点所在的可用区是否能匹配现有或待创建 PV 的拓扑约束；选定节点后，调度周期末尾的 `Reserve` 阶段在内存中抢先占住一块尚未绑定的空闲 PV 避免并发抢同一块盘；直到进入异步绑定周期的 `PreBind` 阶段，`VolumeBinding` 才会真正去 API Server 里更新 PVC 与 PV 的 `spec.volumeName` 及绑定注解，确认存储卷就绪后再把接力棒交给 `DefaultBinder` 写入 `spec.nodeName`。如果这期间存储控制器建盘超时失败，`Unreserve` 同步释放内存里的 PV 占位，保证整个账本一丝不乱。

为了把这些扩展点所处的同步/异步边界以及失败回退路径印在脑海里，我画出了下面这张完整流水线图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph QUEUE["队列准入与排序"]
        PE["PreEnqueue"] --> QS["QueueSort"]
    end

    subgraph SYNC["Scheduling Cycle（单 goroutine 同步串行）"]
        PREF["PreFilter<br/>(写入 CycleState)"] --> FIL["Filter<br/>(并发筛节点，失败即短路)"]
        FIL -->|"全部节点被淘汰"| POSTF["PostFilter<br/>(DefaultPreemption 抢占)"]
        FIL -->|"存在可行节点"| PRES["PreScore"]
        PRES --> SCO["Score & NormalizeScore<br/>(归一化 0-100 加权求和)"]
        SCO --> RES["Reserve<br/>(内存预留占位)"]
    end

    subgraph ASYNC["Binding Cycle（多 goroutine 异步并发）"]
        PERM["Permit<br/>(Approve / Wait / Deny)"] --> PREB["PreBind<br/>(如 PVC/DRA 前置绑定)"]
        PREB --> BIND["Bind<br/>(写 pods/binding 子资源)"]
        BIND --> POSTB["PostBind<br/>(通知收尾)"]
    end

    QS --> PREF
    RES -->|"Assume 缓存生效"| PERM
    PERM -.->|"Deny / 超时"| UNRES["Unreserve + ForgetPod"]
    PREB -.->|"失败"| UNRES
    BIND -.->|"失败"| UNRES

    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef sync fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef async fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class PE,QS q
    class PREF,FIL,POSTF,PRES,SCO,RES sync
    class PERM,PREB,BIND,POSTB async
    class UNRES err
```

图 2 Scheduling Framework 全生命周期扩展点与同步/异步回滚流水线

从上图中不难看出，正是凭借 `CycleState`（单次调度周期内跨 `PreFilter → Filter → Score → Reserve` 传递预计算状态）与 `Reserve/Unreserve + Permit` 的组合，现代云原生批量调度引擎（如上游调度器扩展 `scheduler-plugins` 里的 `Coscheduling` 插件）才得以在不魔改调度器主干逻辑的情况下，用标准插件把「全有或全无」的分布式成组调度 cleanly 嵌进默认调度器里，相关批调度生态对比也可以结合 [[云原生/AI算力集群工程/05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue|拓扑感知与批调度]] 进一步延伸对照。

而在真正开发或调优一个生产集群的调度器时，你不需要把所有扩展逻辑都硬写死，很多时候只需要用几行 Go 代码实现对应的 `FilterPlugin` / `ScorePlugin` 接口并在 `KubeSchedulerConfiguration` 里调整权重与启停列表即可：

```go
// pkg/scheduler/framework/interface.go 核心扩展插件签名示意
type FilterPlugin interface {
    Plugin
    Filter(ctx context.Context, state *CycleState, pod *v1.Pod, nodeInfo *NodeInfo) *Status
}

type ReservePlugin interface {
    Plugin
    Reserve(ctx context.Context, state *CycleState, pod *v1.Pod, nodeName string) *Status
    Unreserve(ctx context.Context, state *CycleState, pod *v1.Pod, nodeName string)
}
```

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
percentageOfNodesToScore: 50
profiles:
- schedulerName: default-scheduler
  pluginConfig:
  - name: NodeResourcesFit
    args:
      scoringStrategy:
        type: MostAllocated # 装箱优先（默认 LeastAllocated 均衡优先）
  - name: PodTopologySpread
    args:
      defaultingType: System
```

上面两段材料把编译期接口与运行期配置拼在了一起：Go 代码里的 `CycleState` 和 `NodeInfo` 快照保证了所有自定义插件共享同一份内存只读视图，而 `KubeSchedulerConfiguration` 里的 `NodeResourcesFit.scoringStrategy` 则决定整个集群的装箱性格——默认 `LeastAllocated` 倾向于把 Pod 均匀摊开到最空闲节点以换取单点缓冲，而成本敏感或大规模弹性节点池则会切换为 `MostAllocated`（Bin-packing 装箱模式）优先填满既有机器，配合 Cluster Autoscaler 更快腾空并缩容闲置节点。

需要留意的是，在 `Score` 阶段有多个插件同时参与打分时，调度器还必须解决「量纲统一」的问题：例如 `NodeResourcesFit` 算出的是百分比剩余率，`ImageLocality` 算出的却是镜像字节体积，两者根本不能直接相加。因此每个 `Score` 插件算完原始分之后，`NormalizeScore` 扩展点会统一把所有候选节点的得分按线性比例归一化到 `[0, 100]` 整数区间，随后再乘以配置文件中各插件的权重系数 `weight`（例如将 `PodTopologySpread` 权重从默认 `2` 调高到 `5`）加权求和；如果最终有多个节点并列最高分，调度器会采用确定性策略（如随机挑一个但按预设种子或节点序列均衡轮换）决出胜者，避免每次都挤爆字典序排第一的节点。

此外，在需要多套调度性格共存的集群里，你甚至不需要起两个进程，只需在同一个 `KubeSchedulerConfiguration` 的 `profiles` 数组里定义多个 `schedulerName`（比如一个叫 `default-scheduler` 用均衡打分，另一个叫 `binpack-scheduler` 用装箱打分且挂载自定义插件），就能在一个调度器进程内通过共享同一份 `SchedulerCache` 服务不同工作负载。不过需要记住一个前提：如果确实部署了两个互相独立的外部自定义调度器（例如自研 GPU 调度器与默认调度器并行），它们之间并不共享内存 `Assume` 账本，如果不做好节点池物理隔离（Node Sharding，用 Taint 隔离专用节点），两个调度器就可能在并发窗口内同时选中同一台节点，最终由节点 `kubelet` 的 `admitPod` 拒收其中一个来收场。

## 亲和性、拓扑分布与污点容忍：调度约束的表达力与性能代价

弄清楚了插件流水线的骨架，接下来我们来看最贴近日常业务 YAML 编排的四大内置调度约束插件：`NodeAffinity`、`PodAffinity/PodAntiAffinity`、`PodTopologySpread` 以及 `Taints/Tolerations`。

很多工程师写这些规则时只关心「语法能不能跑通」，却忽略了它们在集群达到数千节点、数万 Pod 规模时截然不同的计算复杂度和语义陷阱。

先看最基础的 `NodeAffinity`（节点亲和性）。相比早期的简单键值字典 `nodeSelector`，`NodeAffinity` 不仅支持 `In`、`NotIn`、`Exists`、`DoesNotExist`、`Gt`、`Lt` 六种灵活操作符，还明确切分出两档约束：硬约束 `requiredDuringSchedulingIgnoredDuringExecution` 挂载在 `Filter` 扩展点（不满足直接淘汰节点），软约束 `preferredDuringSchedulingIgnoredDuringExecution` 挂载在 `Score` 扩展点（每条规则带 1 到 100 权重打分）。

关于 `NodeAffinity` 有两处实战高频陷阱必须牢记：第一处是布尔逻辑，`nodeSelectorTerms` 数组下的多个 term 之间是「或（OR）」关系，而单个 term 内部的多个 `matchExpressions` 之间才是「与（AND）」关系，很多新手把两款允许交替混用的 GPU 机型写进同一个 term 的两条 `matchExpressions` 里，等同于要求一台物理机「同时是 A100 又是 H100」，结果导致 Pod 永久 Pending；第二处是 `NotIn` 与 `DoesNotExist` 对缺失标签节点的默认放行语义——假如一条规则想用 `NotIn: ["spot"]` 排除竞价实例节点，结果批处理池里老旧节点根本没打过 `instance-type` 标签，`NodeAffinity` 依然会判它满足条件并把核心业务放过去。至于字段后缀 `IgnoredDuringExecution`，则表明它只管调度那一瞬间的节点标签匹配，一旦 Pod 已经调度上去，哪怕运维事后修改或删掉了节点标签，`kube-scheduler` 也绝不会回头把运行中的 Pod 赶走。

再来看真正容易在大型集群里把调度器 CPU 打满的 `PodAffinity`（Pod 亲和性）与 `PodAntiAffinity`（Pod 反亲和性）。

与只比对节点静态 Label 的 `NodeAffinity` 不同，`PodAffinity` 和 `PodAntiAffinity` 评估的是「这台节点所在的拓扑域（由 `topologyKey` 节点标签定义，如 `kubernetes.io/hostname` 或 `topology.kubernetes.io/zone`）里当前已经运行了哪些匹配 `labelSelector` 的其他 Pod」。

**正是这个「查看邻居是谁」的语义，直接决定了它的性能账单比 `NodeAffinity` 贵出好几个数量级。**设想一个拥有 3,000 台节点、60,000 个运行中 Pod 的集群，如果大量工作负载都配置了硬约束 `requiredDuringSchedulingIgnoredDuringExecution` 的 `PodAntiAffinity`：每当集群里调度哪怕 1 只新 Pod，调度器都必须核对目标节点所在拓扑域内的存量 Pod 标签；不仅如此，在集群状态变化时维护并扫描全集群 Pod 与拓扑域的映射关系（即使现代版本在 `PreFilter` 阶段预先扫描存量匹配 Pod 建好了按 `topologyKey` 聚合的拓扑域映射哈希表，把原本逐节点 O(N×M) 扫描降到预计算查表），当数百个部署频繁变动且使用了跨命名空间全局亲和（`namespaces: []`）或大量精细 `matchExpressions` 时，`InterPodAffinity` 插件依然是整个 `kube-scheduler` 调度流程里 CPU 与内存开销最沉重的一环。

除此之外，`PodAffinity` 还有两个绕不开的逻辑死角：

- 默认命名空间边界：如果不写 `namespaces` 或 `namespaceSelector` 字段，`PodAffinity/AntiAffinity` 默认只匹配与当前待调度 Pod 属于同一个 Namespace 的邻居，一旦你把主库和缓存拆进两个 Namespace，默认反亲和规则根本不会跨边界生效。
- 硬约束双双死锁与数量封顶：如果服务 A 的 `required` `PodAffinity` 要求必须跟随服务 B，而服务 B 又配置了 `required` `PodAffinity` 要求跟随服务 A，两只 Pod 在刚起步时互等对方先落地，就会陷入永久互锁 Pending；同样地，如果 3 台节点的集群里部署了一个 5 副本且带 `hostname` 级硬反亲和的 Deployment，第 4 和第 5 个副本永远没有容身之处。

正因为 `PodAntiAffinity` 要么太严（副本多于拓扑域数量就永远 Pending）、要么太弱（软反亲和在资源紧张时退化成随机堆砌），Kubernetes 从 v1.19 正式稳定了高可用分布的首选武器——`PodTopologySpread`（Pod 拓扑分布约束，对应 `topologySpreadConstraints`）。

`PodTopologySpread` 用 `maxSkew`（最大不均匀度）取代了非黑即白的互斥逻辑，但它的判定公式却和绝大多数人的直觉「任意两个域的副本数之差不超过 `maxSkew`」有微妙却致命的差别。

**在调度器源码里，`PodTopologySpread` 只按「假定放入后的数量减去各合格域全局最小值」做单侧偏差校验。** 也就是说，候选节点所在域在「假定放入当前 Pod（`count + 1`）」之后的数量，减去所有合格拓扑域当前匹配 Pod 数的全局最小值（`globalMin`），只要差值不超过 `maxSkew` 即判定通过。

我们用一组实际数字算一遍就豁然开朗了：假设 `zone-a`、`zone-b`、`zone-c` 三个可用区当前已有匹配 Pod 数量分别为 `3`、`1`、`1`，设定 `maxSkew: 1`、`whenUnsatisfiable: DoNotSchedule`。当新 Pod 尝试评估 `zone-a` 节点时，假定放入后的数量是 `3 + 1 = 4`，全局最小值是 `1`，`4 - 1 = 3 > 1`，因此 `zone-a` 被 `Filter` 直接剔除；而评估 `zone-b` 或 `zone-c` 时，`1 + 1 - 1 = 1 <= 1`，放行调度。

然而，一旦遇到「空域（0 副本的新可用区）」或者设置了 `minDomains` 时，这套公式就会演变成生产集群里最经典的 Pending 谜案之一。

设想运维刚刚在云上扩出第四个空可用区 `zone-d`（上面当前匹配 Pod 数为 `0`），于是所有合格拓扑域的 `globalMin` 瞬间跌成了 `0`。只要之前三个老可用区里分别跑着 `1` 个副本，此时新来的第 4 个 Pod 若想进 `zone-a` 就必须算 `1 + 1 - 0 = 2 > maxSkew(1)`，结果全部老区被一刀切拒，新 Pod 只准飞往新开的 `zone-d`——如果 `zone-d` 此时正好打着专用污点或资源还未就绪，整个业务扩容瞬间全员卡死。而为了缓解可用区不足而引入的 `minDomains` 参数（例如设定 `minDomains: 3`），如果集群真实具备的可用区总数只有 `2` 个（小于 `minDomains`），调度器就会人为将 `globalMin` 退化当成 `0` 宽松处理，如果反过来 `minDomains` 设得比集群物理域总数还大，整条硬约束就会悄悄失效。

下面这份现代高可用无状态服务的双维度拓扑分布配置，把线上最容易踩坑的几个配套参数都补齐了：

```yaml
spec:
  topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule
    minDomains: 3
    nodeTaintsPolicy: Honor
    nodeAffinityPolicy: Honor
    matchLabelKeys:
    - pod-template-hash
    labelSelector:
      matchLabels:
        app: checkout-api
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    matchLabelKeys:
    - pod-template-hash
    labelSelector:
      matchLabels:
        app: checkout-api
```

请看清上面配置里的三个细节：`nodeTaintsPolicy: Honor` 确保如果某个可用区全部节点被打上了维护污点，调度器不会再把那个不可用区域计入分母而拉低 `globalMin`；`matchLabelKeys: ["pod-template-hash"]` 则让滚动更新期间新旧两个版本的 ReplicaSet 各算各的分布账，防止旧版本退场拖累新版本的均匀度计算；而跨可用区采用硬约束 `DoNotSchedule`、跨单机采用软约束 `ScheduleAnyway` 的分层组合，既死死守住了跨区容灾底线，又避免了因为某天单台宿主机数量刚好少于副本数而引发全站 Pending。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    CAND["候选节点所在拓扑域（例如 zone-b）<br/>当前匹配 Pod 计数为 count"] --> ADD["假定放入当前 Pod<br/>新计数 = count + 1"]
    ADD --> MIN{"集群内具备对应标签的<br/>合格域总数是否 >= minDomains？"}
    MIN -->|"是"| GMIN1["globalMin = 所有合格域的最小匹配计数<br/>（注意：空域会让 globalMin 归零）"]
    MIN -->|"否"| GMIN0["globalMin = 0（约束触发松弛保护）"]
    GMIN1 --> CALC{"检验单侧偏差：<br/>(count + 1) - globalMin <= maxSkew ?"}
    GMIN0 --> CALC
    CALC -->|"成立"| PASS["DoNotSchedule: Filter 通过<br/>ScheduleAnyway: Score 得高分"]
    CALC -->|"超标"| FAIL["DoNotSchedule: Filter 淘汰节点<br/>ScheduleAnyway: Score 得低分但保留候选"]

    classDef node fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef judge fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class CAND,ADD,GMIN1,GMIN0 node
    class MIN,CALC judge
    class PASS ok
    class FAIL bad
```

图 3 `PodTopologySpread` 的单侧 `maxSkew` 计算与 `minDomains` 空域判定逻辑

从上图中不难看出，`PodTopologySpread` 的单侧公式加 `minDomains` 虽然极其精巧，却要求你在上线前必须核对三项前置条件：全部合格节点是否都打齐了 `topologyKey` 标签、是否设置了合理的 `nodeTaintsPolicy: Honor`（避免把维护中带污点节点的区域继续算进可用域拉低全局最小值），以及滚动更新期间是否通过 `matchLabelKeys` 隔离开了新旧版本。

最后再看专门负责「排斥」的 `Taints`（污点）与 `Tolerations`（容忍度）。亲和性站在 Pod 视角说「我想去哪里」，而 Taint 站在节点视角说「谁不满足钥匙不准进门」。三种 `effect` 语义截然不同：`NoSchedule` 只挡新 Pod 调度、不碰节点上已跑着的旧 Pod；`PreferNoSchedule` 仅在 `Score` 阶段扣分避让，实在没处去还是能落进去；而 `NoExecute` 则不仅挡新来的，还会由节点生命周期控制器（`TaintEvictionController`）立刻把节点上所有不容忍该污点（或超出了 `tolerationSeconds` 容忍宽限时间）的既有 Pod 全部驱逐重建。

Kubernetes 控制面默认给普通 Pod 注入了针对 `node.kubernetes.io/not-ready:NoExecute` 和 `node.kubernetes.io/unreachable:NoExecute` 的 `tolerationSeconds: 300` 容忍度（5 分钟防网络抖动雪崩迁移），同时对内存/磁盘/PID 压力打上 `NoSchedule` 内置污点。这里特别注意区分节点管理员手工执行的 `kubectl cordon <node>`：它置位的是 `Node.spec.unschedulable=true`，虽然调度器 `NodeUnschedulable` 插件在 Filter 阶段同样会将其排除并触发 `NoSchedule` 效果，但它和显式打上去的自定义 Taint 是两条独立的检查路径。

为了方便你在不同集群规模和容灾诉求下快速做调度策略选型，我把上述四类约束插件的核心语义、生效扩展点与大集群性能成本总结在下面这张横向对比表里。

| 约束机制 | 生效扩展点 | 匹配基准与拓扑粒度 | 大集群扫描性能成本 | 核心工程陷阱与边界 |
| :--- | :--- | :--- | :--- | :--- |
| `NodeAffinity` | `Filter`（required）/ `Score`（preferred） | 节点自身标签，单节点无跨节点关联 | 极低，按单节点标签哈希直接比对 | `nodeSelectorTerms` 间 OR、内层 `matchExpressions` 间 AND；运行时改标签不驱逐已跑 Pod |
| `PodAffinity` / `PodAntiAffinity` | `PreFilter` + `Filter` / `PreScore` + `Score` | 已调度 Pod 标签 × `topologyKey` 域 | 极高，需维护全集群 Pod 位置与拓扑域映射，数千节点硬约束易拖慢吞吐 | 默认仅匹配同 Namespace；硬反亲和下副本数不可超拓扑域数；互相跟随导致双 Pending 死锁 |
| `PodTopologySpread` | `PreFilter` + `Filter` / `PreScore` + `Score` | 按 `topologyKey` 统计域内 Pod 计数 | 中等，基于域计数器维护比 `PodAntiAffinity` 轻量得多 | 空域导致 `globalMin=0` 阻塞老区；滚动更新不配 `matchLabelKeys` 会污染分布统计 |
| `Taints` & `Tolerations` | `Filter`（`NoSchedule`）/ `Score`（`Prefer`）/ 节点控制器（`NoExecute`） | 节点排斥键与 Pod 豁免声明匹配 | 极低，逐节点直接遍历少量污点条目 | `effect` 漏配或写错最常见；任何可创建 Pod 者都能加通配容忍，须配合准入策略收紧 |

## 优先级与抢占机制：nominatedNodeName 提名与 PDB 软约束边界

看懂了正常路径上的调度与打分，如果集群在生产高峰期确实出现了「所有节点全部满载、`Filter` 全军覆没，但刚推进来一个核心交易服务急着扩容」的局面，调度器难道只能干等着别的任务慢慢退出吗？

显然不行。早在 Google Borg 年代，混部集群能够把资源利用率推到六七成而不误事的杀手锏之一，就是优先级（PriorityClass）与抢占（Preemption）机制。

用户可以通过集群级对象 `PriorityClass` 为不同重要程度的工作负载划分清晰的层级梯度：自定义数值上限为十亿（`1000000000`），而 `2000000000`（`system-cluster-critical`）和 `2000001000`（`system-node-critical`）则专门留给 CoreDNS、kube-proxy、CNI 等节点与集群生命线组件。当 Pod 创建时，准入插件会把 `priorityClassName` 翻译成一个具体的整型值 `spec.priority` 固化下来（此后直接修改 PriorityClass 的 `value` 不会回溯影响存量运行中 Pod）。

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: high-priority-non-preempting
value: 50000
preemptionPolicy: Never
globalDefault: false
description: "高排队优先级但不驱逐运行中的低优作业"
```

像上面这份带 `preemptionPolicy: Never` 的配置在多租户混部和批处理集群里尤为好用：带上它的 Pod 在 `activeQ` 里依然能插到普通任务前面优先出队，可一旦整个集群确实挤满，它不会去强行踢掉别人正在跑的长耗时任务，而是老老实实排队等待空位释放。

有了这套整数优先级标尺后，`Priority` 在调度器里立刻会在两个完全不同的阶段发力：第一是在 `QueueSort` 阶段让高优先级 Pod 插队排在 `activeQ` 最前方优先调度；第二则是在所有节点都在 `Filter` 阶段宣告失败时，激活挂载在 `PostFilter` 扩展点上的默认抢占插件 `DefaultPreemption`。

下面我们把 `DefaultPreemption` 源码里的决策过程一步步拆开，看清它是如何既帮高优先级 Pod 杀出血路，又尽可能把集群振荡代价压到最低的。

第一步是节点预筛与受害者模拟移除。并不是节点上随便删几只低优先级 Pod 就一定能放得下高优先级 Pod（比如高优 Pod 需要 GPU 而该节点压根没有 GPU，或者该节点带有高优 Pod 无法容忍的 Taint）。因此抢占插件先挑出那些「只要把比当前 Pod 优先级严格更低的 Pod 拿掉之后，重新运行 `Filter` 就能放行」的候选节点；如果全集群没有任何节点符合这条假设，就直接放弃抢占，在 `FailedScheduling` 事件末尾打出一句我们在第一节见过的结论：`Preemption is not helpful for scheduling`。

第二步是代价最小的受害者组合打分。如果一台节点上有多种删法都能凑出足够资源，调度器会尽量挑出「最不痛」的那组牺牲品（Victims），排序权重依次为：

1. 违反 `PodDisruptionBudget`（PDB）的数量最少（优先挑那些没有任何 PDB 保护、或者删掉之后依然不击穿 PDB 底线的候选方案）；
2. 最高牺牲品优先级最低（先删 `priority` 最小的低优 Pod，尽量不动中优先级服务）；
3. 跨优先级的累计牺牲品数量与加权代价最小（能删 1 只 4 核 Pod 绝不删 4 只 1 核 Pod，并且偏好牺牲启动时间更短、已运行时间更短的 Pod）。

这里隐藏着一个极其重要、却在无数生产事故里被误读的契约真相：**与 `kubectl drain` 和 Cluster Autoscaler 缩容走 `Eviction` 接口遭遇 `429` 硬拦截完全不同，调度器抢占对 PDB 仅仅是「尽力少违反的软偏好排序」，而非硬性禁令。** 换句话说，哪怕低优先级服务配了极其严苛的 PDB `minAvailable`，只要节点资源被逼到别无选择、只有通过违反 PDB 才能让出资源给高优先级 Pod 时，抢占插件依然会毫不留情地把它选中并执行驱逐，只不过在候选节点对比打分时，不违反 PDB 的节点方案会排在违反 PDB 的方案前面罢了。

第三步是 `status.nominatedNodeName` 提名与非锁定等待。选定最终受害者和目标节点 `node-X` 之后，调度器并不会在同一个调度周期里立刻把高优先级 Pod 直接塞上去，因为那些低优先级受害者还需要经历 `SIGTERM` 和 `terminationGracePeriodSeconds`（默认 30 秒）的优雅停机过程才能真正释放资源。

于是调度器向 API Server 发起两次写操作：一方面将受害者 Pod 逐个调用正常删除接口令其进入 `Terminating` 流程；另一方面，将目标节点名写入高优先级 Pod 的 `status.nominatedNodeName: node-X` 字段里，同时把它放回退避队列等待，并在后续其他普通 Pod 调度到 `node-X` 计算剩余资源时，提前把这位「准房客」的 `requests` 预算计入账本里防住普通小 Pod 趁虚而入抢先占位。

我们在生产排障时，经常能通过查看被提名 Pod 的 `status.nominatedNodeName` 来判断「为什么高优先级 Pod 还没调度上去」：

```bash
$ kubectl get pod critical-gateway-9x4k2 -n prod -o jsonpath='{.status.nominatedNodeName}{"\n"}{.status.conditions[?(@.type=="PodScheduled")].message}{"\n"}'
worker-11
0/24 nodes are available: 1 node(s) didn't have enough resource yet (waiting for victims to terminate), 23 Insufficient cpu.
```

看到上面的 `worker-11` 输出后，千万不要再去乱调调度策略或强删节点——这说明抢占其实已经决策完毕，只是 `worker-11` 上的旧受害者还在 `Terminating` 优雅退出的 30 秒倒计时里；只有当受害者因为挂载卷卡死或 `Finalizer` 遗留而迟迟删不掉时，才需要介入清理受害者 Pod。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    FAIL["高优先级 Pod H<br/>在所有节点 Filter 阶段失败"] --> POSTF["进入 PostFilter: DefaultPreemption"]
    POSTF --> CAND["遍历节点：假设移除所有 priority < H 的 Pod<br/>重跑 Filter 验证能否放下 H"]
    CAND -->|"没有任何节点可行"| NOHELP["输出 Preemption is not helpful<br/>放弃抢占，进入 unschedulablePods"]
    CAND -->|"存在可行候选节点"| RANK["计算最小代价受害者组合：<br/>1. PDB 违反数最少（软约束，非硬禁止）<br/>2. 最高受害者优先级最低<br/>3. 受害者数量与运行代价最小"]
    RANK -->|"无严格更低优先级受害者"| NOVIC["输出 No preemption victims found"]
    RANK -->|"选中节点 N 与受害者集合 V"| ACT["并行两动作：<br/>1. 写 H.status.nominatedNodeName = N<br/>2. 删除受害者 V（触发优雅停机）"]
    ACT --> WAIT["H 退回队列等待 V 释放资源<br/>（注意：nominatedNodeName 不硬锁节点）"]
    WAIT -->|"正常：V 退出，资源释放"| OK["H 在下一轮直接调度绑定至 N"]
    WAIT -->|"异常：更大优先级 Pod 截胡，或 V 卡在 Terminating"| CLEAR["清除 nominatedNodeName<br/>重新排队走新一轮调度或抢占"]

    classDef start fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef calc fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef act fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef fail fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class FAIL start
    class POSTF,CAND,RANK calc
    class ACT,WAIT act
    class OK ok
    class NOHELP,NOVIC,CLEAR fail
```

图 4 `PostFilter` 抢占决策、PDB 违反最小化与 `nominatedNodeName` 非锁定提名机制

从上图中不难看出，抢占其实是一种带有「异步时间窗」的妥协：从触发抢占到高优先级 Pod 真正跑起来，其等待耗时直接等于被选中受害者群体的实际优雅停机耗时；而且 `nominatedNodeName` 只是调度器的意向声明而非节点强锁，在受害者缓慢退出的几十秒空档里，如果有另一只优先级比 `H` 还要高的 Pod 冲进队列，或者受害者被一个卡死的 `Finalizer` 挂在 `Terminating` 状态上，原有提名就会失效作废，`H` 只好清空提名重入调度队列。

## 超越 Device Plugin：DRA（动态资源分配）如何重构异构算力调度

前面四节讨论的所有资源与调度策略，其实都有一个隐藏的前提条件：无论是 CPU、内存还是临时存储，它们都是同质化、可线性切分的「标量数字」。只要一台节点上的 `Allocatable` 减去已分配 `requests` 大于 Pod 申请量，调度器就不需要关心具体把物理机上的第几号 CPU 核分给了谁（至于单机内部的 NUMA 绑核细节，那是下一篇节点 `kubelet` 拓扑管理器的工作）。

可一旦我们把 GPU、NPU、FPGA、RDMA 高性能网卡或者本地高速 NVMe 切分设备接入 Kubernetes 时，这套运行了近十年的「扩展资源 + Device Plugin」架构立刻在算力集群里撞上了南墙。

我们在另一篇专门讲算力底层的 [[云原生/AI算力集群工程/04 GPU 调度——Device Plugin、MIG 与共享方案|GPU 调度]] 中详细剖析过 `Device Plugin` 的三段式机理：节点上的设备插件通过 `/var/lib/kubelet/device-plugins/kubelet.sock` 向 `kubelet` 上报设备数量和 ID，而 `kubelet` 转手在 Node 对象的 `status.allocatable` 上记下一行冷冰冰的整数资源，譬如 `nvidia.com/gpu: 8`。

**在传统 Extended Resources 与 Device Plugin 模型下，调度器对异构硬件的认知被彻底压扁成了一个没有属性、没有拓扑、只能做整数加减的计数器。**

这不仅是一点「不方便」，而是在大规模 AI 与高性能计算落地时引爆了四重无法在现有框架里修补的结构性硬伤：

- 第一重硬伤是只有整数语义，无法直接表达切分与按需参数。API Server 硬性校验所有扩展资源数量必须为整数且 `requests == limits`，导致 `0.5` 张卡直接被拒；如果想按显存容量或算力百分比切分一张物理卡，运维人员只能自己另起炉灶发明 `nvidia.com/gpumem` 和 `nvidia.com/gpucores` 等一堆互不相通的扩展资源名，结果调度器根本不知道这 16 GiB 显存到底是来自卡 0 还是分散在卡 0 和卡 1 各凑出 8 GiB。
- 第二重硬伤是调度器不知道型号、显存档位与硬件特性。只要同一节点池里混插着 40 GB 老卡和 80 GB 新卡，在 `nvidia.com/gpu: 8` 的账本里它们是完全等价的整数，一个需要 80 GB 显存的推理 Pod 极有可能被调度过去并在容器启动后直接 `CUDA_ERROR_OUT_OF_MEMORY` 崩溃退出；如果强行用不同资源名区分每一种 MIG 切分几何（如 `nvidia.com/mig-1g.10gb`、`mig-3g.40gb`），集群里的资源名清单和节点标签立刻发生组合爆炸，切换一次 MIG 还要清空整台节点。
- 第三重硬伤是调度器完全看不见卡间 NVLink 与 PCIe 拓扑。当你为一个分布式训练 Pod 申请 `nvidia.com/gpu: 4` 时，调度器只看到节点还剩 4 个整数，至于这 4 张卡是连在同一个高带宽 NVLink 域内、还是分布在跨两颗 CPU Socket 的两条独立 PCIe Switch 上，调度器两眼一抹黑，最终只能等绑定完成之后靠 `kubelet` 本地选卡去碰运气。
- 第四重硬伤是设备无法原生跨容器或跨 Pod 共享及携带运行时配置。传统 Device Plugin 铁律规定「一个设备 ID 在释放前绝对不能分给两个容器」，既无法原生让同一 Pod 里的监控边车容器安全共享 GPU 指标访问权，也没办法在 Pod 声明里直接把驱动初始化参数（例如启用 MPS、指定计算模式或显存配额）作为一等资源契约随请求一起传递给节点驱动。

为了彻底推倒这堵阻碍异构计算发展的「整数计数器高墙」，Kubernetes 社区发起了革命性的 KEP-3063：DRA（Dynamic Resource Allocation，动态资源分配），并在随后通过 KEP-4381（Structured Parameters，结构化参数）完成架构定型，最终在 Kubernetes v1.34 将 `resource.k8s.io/v1` API 正式推进至 GA 稳定可用。

理解 DRA 最快捷的心智锚点，就是回想你在 [[云原生/Kubernetes核心原理与架构/13 PV、PVC 与 StorageClass——存储解耦设计、两阶段处理与延迟拓扑绑定|第 13 篇]] 里学过的持久化存储抽象：**DRA 本质上是把 `StorageClass`、`PV` 与 `PVC` 这套「能力目录 + 供给清单 + 消费声明」的解耦模型，直接搬进了 GPU、网卡与异构加速器领域。**

在现代 DRA（`resource.k8s.io/v1`）体系里，核心由三大 API 对象与结构化参数机制构成：

1. `DeviceClass`（对应 `StorageClass`，集群级资源目录）：由集群管理员预先定义，用来把底层特定驱动提供的硬件抽象成可复用的产品目录（例如 `nvidia-h100-nvlink`），内部可以通过 `selectors` 携带 CEL（Common Expression Language）表达式，规定属于这个 Class 的设备必须满足哪些结构化属性（例如驱动名匹配 `gpu.nvidia.com`、显存不小于 `80Gi`），同时附带管理员默认的设备配置参数 `config`。
2. `ResourceSlice`（替代原有节点 `status.allocatable` 整数上报）：由节点上的 DRA Driver（设备驱动 DaemonSet）直接向 API Server 发布维护。每张 `ResourceSlice` 不再只上报一个总数，而是像一份精美的硬件拓扑清单，用结构化的 `attributes`（字符串、布尔值、版本号）与 `capacity`（如精确字节数显存、带宽）逐一登记这台节点上每一块物理设备乃至同一组可共享子设备的真实身份、显存大小、PCIe Bus ID 和所属 NVLink 互联域。
3. `ResourceClaim` 与 `ResourceClaimTemplate`（对应 `PVC` 与动态卷模板）：由应用开发者提交声明，详细描述「我需要几台什么规格的设备、满足什么 CEL 筛选条件、设备之间要满足什么同域匹配约束（`matchAttribute`）以及驱动初始化需要传入什么配置」。如果是普通多副本 Deployment，通常只需引用 `ResourceClaimTemplate`，系统就会自动为每个 Pod 派生出生命周期绑定的专属 `ResourceClaim`；而如果需要同一个 Pod 里的多个容器、甚至同一节点上的多个协作 Pod 共同访问同一份硬件设备，只需在 `spec.resourceClaims` 里引用同一个 `ResourceClaim` 名字即可原生实现安全共享。

这里一定要特别强调 KEP-4381 引入「结构化参数」带来的质变。早期 DRA（v1alpha2 阶段）在每次调度时都要让 `kube-scheduler` 通过网络去向第三方的外部控制器发 gRPC 请求询问「这批节点哪个合适」，不仅慢而且极易把外部驱动打挂成为调度器单点瓶颈；而现代结构化参数架构下，节点驱动只负责把硬件事实以 `ResourceSlice` 对象写进集群控制面，**`kube-scheduler` 内部自带的 `DynamicResources` 插件直接在进程内存中拿着 `ResourceClaim` 的 CEL 表达式与约束条件去比对节点上报的 `ResourceSlice` 快照**。

我们直接看一套现代生产集群里典型的 DRA 清单组合，感受一下这种表达力究竟比 `nvidia.com/gpu: 2` 丰富多少：

```yaml
apiVersion: resource.k8s.io/v1
kind: DeviceClass
metadata:
  name: nvidia-h100-nvlink
spec:
  selectors:
  - cel:
      expression: 'device.driver == "gpu.nvidia.com" && device.attributes["gpu.nvidia.com"].productName == "NVIDIA-H100-80GB-HBM3"'
---
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: two-gpus-same-nvlink
  namespace: ai-train
spec:
  spec:
    devices:
      requests:
      - name: train-gpus
        exactly:
          deviceClassName: nvidia-h100-nvlink
          allocationMode: ExactCount
          count: 2
          selectors:
          - cel:
              expression: 'device.capacity["gpu.nvidia.com"].memory.compareTo(quantity("80Gi")) >= 0'
      constraints:
      - requests: ["train-gpus"]
        matchAttribute: "gpu.nvidia.com/nvlinkDomain"
---
apiVersion: v1
kind: Pod
metadata:
  name: llm-worker-0
  namespace: ai-train
spec:
  resourceClaims:
  - name: gpu-allocation
    resourceClaimTemplateName: two-gpus-same-nvlink
  containers:
  - name: trainer
    image: myrepo/pytorch-train:v2.5
    resources:
      claims:
      - name: gpu-allocation
  - name: dcgm-sidecar
    image: myrepo/gpu-profiler:v1.2
    resources:
      claims:
      - name: gpu-allocation
```

把目光停在上面那几段核心配置上：`ResourceClaimTemplate` 不仅用 CEL 精确筛选了产品名与 `>= 80Gi` 显存，更利用 `constraints[].matchAttribute: "gpu.nvidia.com/nvlinkDomain"` 一行声明了「我要的这 2 张卡必须连在同一个 NVLink 域内」；而在底部的 Pod 配置里，`trainer` 主容器和 `dcgm-sidecar` 边车容器各自在 `resources.claims` 中引用了同一个 `gpu-allocation` 声明名，终于在不绕弯、不写黑客注解的情况下，用原生 API 实现了同 Pod 跨容器设备共享。

现在，我们顺着 `kube-scheduler` 内部把一次完整的 DRA 调度与设备绑定流转画成图，看看它如何完美嵌进前面刚讲过的 Scheduling Framework 扩展点里：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    DRV["节点 DRA Driver DaemonSet"] -->|"1. 发布本地设备属性与拓扑"| SLICE["API Server: ResourceSlice<br/>（型号 / 显存 / NVLink Domain）"]
    DEV["用户提交 Pod + ResourceClaimTemplate"] -->|"2. Claim Controller 派生专属 Claim"| CLAIM["API Server: ResourceClaim"]

    subgraph SCHED["kube-scheduler: DynamicResources 插件"]
        PF["3. PreFilter / Filter<br/>内存比对 ResourceSlice 与 CEL 条件<br/>验证 matchAttribute 拓扑同域"] --> RES["4. Reserve / Unreserve<br/>在内存中临时锁定已选物理设备 ID"]
        RES --> PB["5. PreBind<br/>将具体分配设备写入 Claim.status.allocation"]
    end

    SLICE --> PF
    CLAIM --> PF
    PB -->|"6. 绑定完成，Pod nodeName 就绪"| KL["节点 kubelet DRA Manager"]
    KL -->|"7. 调本地驱动 NodePrepareResources<br/>生成 CDI (Container Device Interface) 规范"| CRI["containerd 拉起容器<br/>精准注入目标设备节点与驱动参数"]

    classDef drv fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef api fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef sch fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef node fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class DRV,KL drv
    class SLICE,CLAIM api
    class PF,RES,PB sch
    class CRI node
```

图 5 DRA（KEP-3063 / 结构化参数）从 `ResourceSlice` 上报到调度器设备级绑定及 CDI 容器注入全流程

从上图中不难看出，**DRA 之所以彻底破局，在于它贯通了调度器设备级 PreBind 绑定、Claim 持久化到节点 CDI 注入的全流程标准接口。** 在实际执行中，调度周期内的 `DynamicResources` 插件会在 `Filter` 阶段完成精细的跨卡属性和域匹配，在 `Reserve` 阶段在内存里锁死选中的具体设备索引防止并发分配给其他 Pod，在 `PreBind` 阶段把分配结果写进 `ResourceClaim.status.allocation` 持久化到 `etcd`，最后在节点侧由 `kubelet` 调用节点驱动的 `NodePrepareResources` gRPC 接口产出标准 CDI（Container Device Interface）文件并交给 `containerd` 与 `runc` 注入容器命名空间。

当这个 Pod 成功调度绑定到节点之后，你可以直接在集群里查到节点 DRA Driver 发布上来的物理拓扑切片 `ResourceSlice`，以及调度器最终写下的设备级绑定凭证：

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceSlice
metadata:
  name: gpu-node-04-nvidia
spec:
  driver: gpu.nvidia.com
  nodeName: gpu-node-04
  pool:
    name: gpu-node-04
    generation: 1
    resourceSliceCount: 1
  devices:
  - name: gpu-0
    attributes:
      productName:
        stringValue: "NVIDIA-H100-80GB-HBM3"
      nvlinkDomain:
        stringValue: "domain-0"
    capacity:
      memory:
        value: "80Gi"
```

```bash
$ kubectl get resourceclaim -n ai-train llm-worker-0-gpu-allocation -o jsonpath='{.status.allocation.devices.results}'
[{"device":"gpu-0","driver":"gpu.nvidia.com","pool":"gpu-node-04","request":"train-gpus"},{"device":"gpu-1","driver":"gpu.nvidia.com","pool":"gpu-node-04","request":"train-gpus"}]
```

把上面这段 `ResourceSlice` 结构化清单和下面的分配结果对照起来看，DRA 带来的设计飞跃就彻底一目了然了：和过去只知道「在 `gpu-node-04` 上扣了 2 个整数」截然不同，如今从设备入库时的产品型号、NVLink 拓扑域和精确显存容量，到 `etcd` 里白纸黑字固化的「`llm-worker-0` 独占绑定了 `gpu-node-04` 资源池里的 `gpu-0` 和 `gpu-1` 两块精确设备」，全流程完全声明式、结构化且可审计；同时在节点上的 `/var/run/cdi/` 目录下，`kubelet` 协调驱动生成的 CDI JSON 规范会自动把对应的 `/dev/nvidia0`、`/dev/nvidia1` 与环境变量分别挂载进 `trainer` 和 `dcgm-sidecar` 两个容器里。

下面我把传统 Extended Resources / Device Plugin 与现代 DRA（`resource.k8s.io/v1`）的核心差异整理成了一张对照表，帮助你判断什么时候还能靠老方案过渡、什么时候必须上 DRA。

| 对比维度 | 传统 Extended Resources + Device Plugin | 现代 DRA（KEP-3063 / `resource.k8s.io/v1`） |
| :--- | :--- | :--- |
| 资源抽象与上报 | 节点 `status.allocatable` 整数计数（如 `nvidia.com/gpu: 8`） | `ResourceSlice` 结构化声明每块物理或切分设备的属性、容量与拓扑域 |
| 调度器决策深度 | 仅校验整数余额，完全不懂型号、显存大小与卡间拓扑 | 内置 `DynamicResources` 插件直接运行 CEL 过滤与跨设备 `matchAttribute` 拓扑匹配 |
| 设备分配与参数传递 | `kube-scheduler` 只选节点，由 `kubelet` 本地随机挑卡调 `Allocate` | 调度器在 `PreBind` 直接完成设备级绑定并持久化 `Claim.status.allocation` |
| 跨容器/跨 Pod 共享 | 规范禁止跨容器共享同一设备 ID，只能靠时间片/库层拦截绕行 | 原生支持多个容器甚至多个 Pod 绑定同一份 `ResourceClaim` 与自定义访问配置 |
| 适用规模与落地前提 | 简单同构整卡集群、存量旧版本集群与老牌三方插件过渡期 | 混装异构芯片、多卡 NVLink 拓扑敏感训练、动态设备切分（要求驱动与 CRI 支持 CDI） |

需要注意的是，DRA 并不是在所有存量老集群里都能一夜之间替换掉全部 Device Plugin 的银弹：它要求节点容器运行时（如 `containerd`）开启 CDI 支持、硬件厂商提供适配 `resource.k8s.io/v1` 的 DRA Driver（例如 NVIDIA DRA Driver for GPUs），并且控制面、调度器、节点 `kubelet` 版本齐备；**同时，DRA 只负责解决单台节点内部的异构设备精细匹配与共享，跨节点多 Pod 成组调度仍需交给批调度框架协同完成。** 换句话说，如果你需要把一个分布式大模型作业拆成 64 只 Pod 分布在 8 台机器上实现整体成组分配与跨队列算力公平借还，依然需要和上一节提到的 `Permit` 插件以及 Volcano / Kueue 等队列编排层相互配合。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 默认调度器 `kube-scheduler` 的核心运行架构、Scheduling Framework 插件化流水线、高阶调度约束与抢占，以及面向现代异构算力的 DRA 动态资源分配机制。

回顾整篇的推演主线，你会发现调度器之所以能在数千台节点规模上依然保持清晰的边界与高吞吐，靠的是四层环环相扣的设计哲学：

- 在并发与一致性模型上，通过「只写 `spec.nodeName` 的决策/执行解耦」加上「三队列唤醒机制 + 串行 `Scheduling Cycle` 内存快照记账 + 异步 `Binding Cycle` 与节点 `admitPod` 最终校验」，把全局分布式锁转换成了高吞吐乐观并发模型；
- 在可扩展性上，Scheduling Framework 用进程内零序列化函数调用彻底取代了缓慢的 HTTP Extender，并借助 `CycleState` 与 `Reserve/Permit` 支撑了复杂有状态和批调度场景；
- 在约束与抢占语义上，读懂 `PodAffinity` 的全局扫描代价、`PodTopologySpread` 的单侧 `maxSkew` 与空域触发陷阱，以及 `DefaultPreemption` 对 PDB 仅作「最少违反偏好」而非硬性禁令的真相，是避免大规模集群出现莫名 Pending 或服务误杀的核心防线；
- 在异构算力演进上，DRA（KEP-3063 与 KEP-4381）依托 `DeviceClass`、`ResourceSlice`、`ResourceClaim` 与 CDI，正式把调度器的视野从粗糙的「整数计数器」升级到了带属性、带拓扑、可结构化配置的「设备级精细匹配」。

不过，正如我们在开篇和乐观并发那一节反复提到的：当 `kube-scheduler` 在 `Bind` 阶段敲下 `spec.nodeName` 的那一刻，控制平面的调度工作就已经画上句号了，真正的硬件落地、容器拉起、持续健康探活乃至单节点上的多租户物理隔离重担，全部压在了宿主机上的核心引擎身上。在下一篇 [[云原生/Kubernetes核心原理与架构/20 kubelet 节点深潜与软多租户边界——SyncLoop、PLEG、拓扑管理器与集群隔离治理|kubelet 节点深潜与软多租户边界]] 中，我们就一起钻进节点内部，全面剖析 `kubelet` 的状态机与集群软多租户的安全边界。

## 参考资料

1. Kubernetes Official Documentation, *Kubernetes Scheduler* & *Scheduling Framework*: https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/
2. Kubernetes Official Documentation, *Assigning Pods to Nodes* & *Pod Topology Spread Constraints*: https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/
3. Kubernetes Official Documentation, *Pod Priority and Preemption*: https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/
4. Kubernetes Official Documentation, *Dynamic Resource Allocation (DRA)*: https://kubernetes.io/docs/concepts/scheduling-eviction/dynamic-resource-allocation/
5. Kubernetes Enhancement Proposal KEP-3063, *Dynamic Resource Allocation*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/3063-dynamic-resource-allocation
6. Kubernetes Enhancement Proposal KEP-4381, *DRA Structured Parameters*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/4381-dra-structured-parameters
7. Kubernetes Source Code, `pkg/scheduler/schedule_one.go`, `pkg/scheduler/internal/queue/` & `pkg/scheduler/framework/plugins/`: https://github.com/kubernetes/kubernetes/tree/master/pkg/scheduler
