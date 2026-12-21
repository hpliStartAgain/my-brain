---
title: "08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列"
date: 2026-12-16
tags: [Kubernetes, 云原生, API Server, 控制器模式, 分布式系统]
keywords: [List-Watch, Informer, Reflector, DeltaFIFO, Indexer, WorkQueue, SharedInformerFactory, Resync, Level-Triggered, 410 Gone]
aliases: [List-Watch与Informer架构, client-go Informer原理解析]
---

# 08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列

**摘要：**

理顺了 API Server 如何依靠 `etcd` 与 `Watch Cache` 持久化状态之后，控制面紧接着要回答的下一个核心问题就是：集群里几十个控制器与几百个节点上的 `kubelet`，究竟靠什么机制在毫秒级感知状态变化，同时又不会把中心存储压垮。本文顺着「全量轮询灾难 → List-Watch 长连接与断连续传 → client-go Informer 五大组件流水线 → 水平触发的本质分野 → SharedInformerFactory 内存共享 → Resync 真实边界 → 四层滞后归因」这条因果主线，为你彻底拆解 Kubernetes 控制平面的分布式神经系统。文章先用网络带宽、反序列化与延迟账本算清周期性全量轮询为何会在几分钟内压垮集群，剖析 `List-Watch` 如何借助 `resourceVersion` 分页快照、`Bookmark` 心跳书签推进与 `410 Gone` 重列恢复建立高可靠的增量数据流；随后深入 `tools/cache` 源码拆解 `Reflector`、`DeltaFIFO`、`Informer` 主循环、`Indexer` 与 `WorkQueue` 的严格协作顺序，讲透工作队列为何只存 `namespace/name` 键而非事件快照，确立「边沿唤醒、水平对账」的幂等收敛模型；最后揭示 `SharedInformerFactory` 的单连接多路复用、深拷贝只读约定与 `Resync` 本地重放的真实工程边界，并给出线上控制面滞后（Lag）的四层排查路径与客户端令牌桶限流判据。

## 为什么没有 List-Watch 的集群会在几分钟内崩溃

今天我和你分享的主题是：Kubernetes 的 `List-Watch` 协议与 `client-go` `Informer` 框架的底层架构。

在上一篇文章 [[云原生/Kubernetes核心原理与架构/07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache|状态存储与乐观并发]] 中，我为你详细讲解了 `kube-apiserver` 如何把集群状态写入 `etcd`，并通过 `ResourceVersion` 和服务端 `Watch Cache` 解决并发写入冲突与读放大问题。

而在今天这篇文章中，我们把视角从服务端翻转到客户端：在一条声明式命令落盘进 `etcd` 之后，运行在控制面里的几十个控制器、调度器以及分散在机房里的几百台节点上的 `kubelet`，究竟是如何及时得知「集群刚刚发生了变化」的呢？

要搞明白 Kubernetes 为什么要大费周章地设计一套 `List-Watch` 加上五层 `Informer` 框架，我们不妨先做一个最朴素的假设：如果没有 `List-Watch`，让所有控制器和节点都像传统监控脚本那样定时去轮询（Polling）API Server，会发生什么事情？

我们来算一笔非常直观的资源账。

假设线上有一个中等规模的生产集群，里面运行着 500 台宿主机节点、5,000 个 Pod，每个 Pod 的完整 API 对象序列化成 JSON 大约是 5 KB，同时集群里活跃着 20 个控制面控制器与调度组件。

如果这 20 个控制器为了保证状态同步延迟不超过 1 秒，每隔 1 秒就向 API Server 发起一次全量 `List` 请求拉取全集群的 Pod 列表，那么单单 Pod 这一种资源产生的瞬间流量账单就是：`20 次/秒 × (5,000 × 5 KB) = 500 MB/s`。

这还仅仅是 20 个控制面组件的开销。别忘了节点上还有 500 个 `kubelet`、各个节点的 `kube-proxy`、Ingress 网关控制器以及监控采集器，它们哪怕只拉取自己节点相关或全量的 EndpointSlice 和 Node 对象，总并发读流量也会瞬间冲上数 GB/s。

更致命的压力发生在 API Server 和 `etcd` 的序列化与内存分配上：API Server 每秒钟需要从缓存或存储层反复组装并序列化超过 10 万个 Pod 对象，Go 运行时的垃圾回收（GC）会持续占满 CPU；而一旦其中哪怕一小部分带过滤参数或无缓存的请求穿透到了 `etcd`，`etcd` 的单集群读吞吐与 Raft 心跳就会在几分钟内彻底窒息，紧接着节点心跳超时、Pod 误判驱逐、新调度停滞接踵而至，整座集群直接陷入雪崩。

更糟的是，轮询模型里存在一个结构性的死结，那就是延迟与带宽之间永远无法调和的矛盾。

如果为了省流量把轮询间隔调长到 30 秒，那么从用户执行 `kubectl apply` 到控制器感知并开始调度，最长要干等半分钟；如果为了追求实时性把间隔缩到 100 毫秒，刚才那笔 500 MB/s 的网络流量立刻暴涨 10 倍变成 5 GB/s，而且这 5 GB/s 里超过 99% 的数据都是上一次刚拉取过、没有任何变化的重复对象。

正因如此，Kubernetes 从一开始就彻底放弃了周期性全量轮询，而是选择了一套「基线快照加增量事件流」的通信协议，这就是大名鼎鼎的 `List-Watch` 机制。

**客户端在启动时先发一次 List 请求拿到全量资源快照与版本号锚点，随后立即建立一条 HTTP/2 长连接发起 Watch 请求，专门接收从那个版本号之后增量发生的变更事件。**

在这个模型下，假设刚才那个 5,000 Pod 的集群在一秒钟之内只有 2 个 Pod 的状态发生了更新，API Server 只需要通过长连接推送这 2 个 Pod 的变更事件，总传输量只有区区 10 KB，比轮询模型足足降低了五万倍，而且事件传播的延迟直接压进了毫秒级。

接下来，我们用 `kubectl` 的 `--raw` 调试模式模拟一次最底层的 `List-Watch` 协议握手，你就能亲眼看到它在线路上究竟传输了什么数据。

```bash
$ kubectl get --raw "/api/v1/pods?limit=2" | jq '{rv: .metadata.resourceVersion, continue: .metadata.continue, count: (.items | length)}'
{
  "rv": "482910",
  "continue": "eyJ2IjoibWV0YS5rOHMuaW8vdjEiLCJydiI6NDgyOTEwLCJzdGFydCI6ImRlZmF1bHQvbmdpbngtMSJ9",
  "count": 2
}

$ kubectl get --raw "/api/v1/pods?watch=1&resourceVersion=482910&allowWatchBookmarks=true"
{"type":"ADDED","object":{"kind":"Pod","apiVersion":"v1","metadata":{"name":"web-7d8f9","namespace":"default","resourceVersion":"482915"...}}}
{"type":"MODIFIED","object":{"kind":"Pod","apiVersion":"v1","metadata":{"name":"web-7d8f9","namespace":"default","resourceVersion":"482921"...}}}
{"type":"BOOKMARK","object":{"kind":"Pod","apiVersion":"v1","metadata":{"resourceVersion":"482990"}}}
```

请重点观察上面这两段交互输出里的四个细节。

第一，在第一条 `List` 请求里我们带上了 `limit=2` 分页参数，API Server 在返回前 2 个 Pod 快照的同时，在顶层返回了全局基线版本号 `rv: "482910"` 以及下一页游标 `continue`。在真实的大集群里，`client-go` 默认按 `limit=500` 分页拉取，并在后续页使用相同的 `continue` 令牌向服务端对齐同一个快照视图，避免单次 `List` 返回几百 MB 数据把客户端或服务端撑爆。

需要注意的是，`List` 请求其实隐藏着三种完全不同的 `resourceVersion` 读语义：不传 `resourceVersion` 时要求读取最新一致快照，部分场景会穿透服务端缓存落向 `etcd`（代价最高）；传入 `resourceVersion="0"` 表示允许陈旧读，直接由 API Server 内存里的 `Watch Cache` 服务（速度最快）；而分页 `List` 在多页翻页时为了避免中间写入触发冲突，往往配合 `resourceVersionMatch=NotOlderThan` 使用，确保每一页至少不旧于指定水位。

第二，在第二条 `Watch` 请求里，客户端把刚才拿到的 `"482910"` 作为起点传给服务端，API Server 便会从内存里的 `Watch Cache` 环形缓冲区找到这个版本之后的所有增量，通过流式 HTTP/2 响应把 `ADDED`、`MODIFIED` 和 `DELETED` 事件源源不断地推给客户端。在 HTTP/2 多路复用之下，像 `kube-controller-manager` 这样的组件只需要建立一条 TCP 连接，就能在上面复用几十条独立的 `Watch` 逻辑流（Stream），极大节省了 TLS 握手与连接开销。

第三，注意最后一行出现的 `BOOKMARK` 事件。这是 Kubernetes 从 v1.16 开始引入的一项关键优化：如果一个客户端只关注某个冷门命名空间或者低频变化的资源（比如 `StorageClass`），几个小时都没有任何增删改事件，它的本地 `resourceVersion` 就会一直停留在老旧的历史水位上；通过设置 `allowWatchBookmarks=true`，API Server 会周期性推送一条不携带完整对象体、只更新 `metadata.resourceVersion` 的轻量级 `BOOKMARK` 事件，帮客户端把断点书签悄悄往前推进，同时还能充当四层负载均衡器空闲连接超时的保活心跳。

第四，千万不要以为 `Watch` 长连接一旦连上就会永远不断。实际上，API Server 从来不允许任何一条 `Watch` 连接无限期挂着：如果客户端没有指定超时，服务端会在 `--min-request-timeout`（默认 1800 秒）之上取一个 30 到 60 分钟的随机值，到点后主动优雅断开连接，这是为了避免同一批启动的几百个客户端在同一秒集体失效重连。

连接正常到点断开之后，客户端只需要拿本地记录的最新 `resourceVersion`（例如 `"482990"`）重新发起 `Watch` 请求，就能把断连期间几百毫秒的空档完美续上。

不过，假如在断连期间集群里刚好爆发了大规模滚动发布，或者网络分区持续了十几分钟，当你拿着旧版本号 `"482910"` 重新请求 `Watch` 时，会发生什么呢？我们直接在终端里传一个已经过期很久的版本号 `"1"` 来触发一次真实的异常响应：

```bash
$ kubectl get --raw "/api/v1/pods?watch=1&resourceVersion=1"
{
  "kind": "Status",
  "apiVersion": "v1",
  "metadata": {},
  "status": "Failure",
  "message": "too old resource version: 1 (482995)",
  "reason": "Expired",
  "code": 410
}
```

可以看到，API Server 立刻返回了一个状态码为 `410`、`reason` 为 `Expired` 的错误对象，提示 `too old resource version: 1 (482995)`。

这个著名的 `410 Gone` 响应只有两个触发源头：要么是客户端请求的 `resourceVersion` 已经滑出了 API Server 内存中 `watchCache` 环形缓冲区的保留窗口，要么是该版本对应的历史修订已经被 `etcd` 的压缩周期（`--etcd-compaction-interval`，默认 5 分钟）彻底清理掉了。

在真实生产环境里，`watchCache` 的默认容量 `--default-watch-cache-size` 是 100 条事件。你可以做一道简单的除法：如果稳态集群每秒只有 10 个 Pod 事件，这 100 条缓冲能覆盖 10 秒断连窗口；但如果在发布高峰期，Pod 状态和 `Event` 事件率骤增到每秒 500 条，可续传窗口就会瞬间压缩到 0.2 秒。

更危险的是，如果当时有一批同一时刻滚动启动的控制面组件断点几乎一致，它们就会在同一时间一起撞上 `410 Gone`，随后几十个组件同时丢弃缓存、同时发起全量分页 `List`，瞬间把 API Server 的 `--max-requests-inflight` 并发槽位与 CPU 打满；`List` 变慢又进一步拖慢了正常 `Watch` 事件的处理，引发下一批客户端断连与 `410 Gone`——这就是线上最难缠的「`410` 重列风暴正反馈回路」。在生产运维中，除了调大热点资源的 `--watch-cache-sizes`（例如 `pods#5000,events#2000`），还要靠 API Server 的 APF（API 优先级与公平性）对大 `List` 客户端做并发隔离。

一旦收到 `410 Gone`，意味着服务端已经无从知晓「从版本 1 到当前版本 482995 之间究竟遗漏了哪些对象」，此时客户端唯一正确的恢复动作就是丢弃旧版本号，将重列的 `resourceVersion` 置为 `"0"`（用一次允许读缓存的快速 `List` 避免再把 `etcd` 压垮）刷新本地基线，再拿着新的 `resourceVersion` 重建 `Watch` 流。

我把 `List-Watch` 协议从建连、增量续传、书签推进到 `410 Gone` 重列的完整状态流转画成了下面这张流程图，你可以顺着箭头把正常路径与异常恢复路径对照着走一遍。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["客户端启动"] --> LIST["1. 发起分页 List<br/>获取全量快照与基准 RV"]
    LIST --> WATCH["2. 发起 Watch 长连接<br/>携带 resourceVersion 与 allowWatchBookmarks=true"]
    WATCH -->|"正常推送事件"| EVENT["接收 ADDED / MODIFIED / DELETED<br/>推进本地最新 RV"]
    EVENT --> WATCH
    WATCH -->|"空闲心跳"| BM["接收 BOOKMARK 事件<br/>仅更新本地 RV 书签"]
    BM --> WATCH
    WATCH -->|"超时或网络抖动断开"| REWATCH["3. 携带最新 RV 重连 Watch"]
    REWATCH -->|"RV 仍在缓存窗口内"| WATCH
    REWATCH -->|"服务端返回 410 Gone Expired"| RELIST["4. 丢弃旧 RV，以 resourceVersion=0 重新全量 List"]
    RELIST --> WATCH

    classDef init fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef stream fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class START,LIST init
    class WATCH,EVENT,BM stream
    class REWATCH warn
    class RELIST err
```

图 1 List-Watch 协议的基线建立、Bookmark 心跳推进与 410 Gone 重列恢复流程

如上图所示，正是靠着「分页 `List` 建基线、`Watch` 传增量、`Bookmark` 移断点、超时随机打散、`410 Gone` 全量兜底」这五步组合拳，`List-Watch` 才能在数千节点规模的集群里同时保证低带宽、低延迟与零数据丢失。

## 深入 client-go Informer：五大组件如何接力流转数据

搞清楚了线路上的 `List-Watch` 协议，紧接着一个工程问题就会摆在每一个控制器开发者面前：既然每次都要处理分页 `List`、解析 JSON 流、`410 Gone` 重试、指数退避、本地并发读写缓存和事件去重，难道我每写一个控制器都要自己手写这一堆繁琐的通信与容错代码吗？

答案显然是否定的。Kubernetes 官方 Go 客户端库 `client-go` 在 `tools/cache` 包里把这套复杂的机制封装成了一套极其经典的分层框架，这就是 `Informer`（通知器）。

在深入源码细节之前，你一定要先在脑海里建立起 `Informer` 全链路的数据流动全景图。整套链路一共由五个核心组件接力完成，分别是 `Reflector`（反射器）、`DeltaFIFO`（增量先入先出队列）、`Informer` 调度主循环（`controller.processLoop`）、`Indexer`（带索引的本地只读缓存）以及 `WorkQueue`（限速工作队列）。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    API["API Server<br/>Cacher Watch Cache"] -->|"1. List-Watch 长连接"| REF["Reflector<br/>全量拉取 + 增量监听 + 410 重试"]
    REF -->|"2. Add / Update / Delete / Replace"| FIFO["DeltaFIFO<br/>按 key 合并 Delta 列表"]
    FIFO -->|"3. Pop 弹出 Deltas"| CTRL["Informer processLoop<br/>串行协调分发"]
    CTRL -->|"4a. 先写本地缓存"| IDX["Indexer<br/>threadSafeMap + 二级索引"]
    CTRL -->|"4b. 再触发回调"| EH["ResourceEventHandler<br/>OnAdd / OnUpdate / OnDelete"]
    EH -->|"5. 仅入队 namespace/name"| WQ["WorkQueue<br/>去重 + 限速 + 退避"]
    WQ -->|"6. Worker 出队 Key"| REC["Controller Reconcile<br/>对账协调函数"]
    IDX -.->|"7. Get / List 零网络开销读取"| REC

    classDef server fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef pipe fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef cache fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef worker fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class API server
    class REF,FIFO,CTRL pipe
    class IDX cache
    class EH,WQ,REC worker
```

图 2 client-go Informer 五大组件接力流转与控制环路数据流

从上图中不难看出，这条流水线最核心的设计思想就是「分层解耦与内存换网络」。下面我们沿着数据流向，逐一拆开这五个组件的真实代码职责与隐藏在细节里的工程考量。

第一棒是 `Reflector`（源码位于 `k8s.io/client-go/tools/cache/reflector.go`）。

`Reflector` 是整个 `Informer` 体系里唯一直接跟 API Server 打交道的组件，你可以把它理解成一面架在本地进程里的「镜子」，负责把远端 API Server 里某一种资源的状态原原本本地「反射」到本地。

它的核心运行方法叫作 `ListAndWatch`。启动时，`Reflector` 先调用传入的 `ListerWatcher.List()`，按 `chunk-size`（默认 500）分页拉取全量对象并拿到统一的基准 `resourceVersion`，紧接着调用 `DeltaFIFO.Replace()` 把这批初始快照一次性灌进下游；随后进入 `watchHandler` 循环，拿着最新的 `resourceVersion` 发起 `Watch` 长连接，每收到一条 `ADDED`、`MODIFIED` 或 `DELETED` 事件，就封装成一个 `Delta` 追加进 `DeltaFIFO`，而遇到 `BOOKMARK` 事件时则只静默更新自己手里的 `lastSyncResourceVersion` 而不往下游推任何冗余通知。

这里有一个很容易被忽略的分页一致性细节：在 `Reflector` 执行多页 `List` 的间隙里，如果集群正好创建了新对象，这些新对象既可能出现在最后一页 `List` 结果里，又因为 `Watch` 从第一页拿到的 `resourceVersion` 起步，导致 `Watch` 紧接着又推送一遍它们的 `ADDED` 事件；不过这并不会破坏一致性，因为下游的 `DeltaFIFO` 和 `Indexer` 会自动把重复更新合并吸收掉。

需要注意的是，`Reflector` 内部把所有网络与服务端错误都当成常态来处理，并做了精细的错误分类与带抖动（Jitter）的指数退避：默认从几百毫秒一路退避到上限 30 秒，且只要某次连接连续健康运行超过 2 分钟重置窗口，退避计时器就会清零。如果它捕获到 `410 Expired`（`apierrors.IsResourceExpired`），就会立刻放弃当前版本号并从 `resourceVersion="0"` 发起快速重列；如果捕获到 `429 Too Many Requests`（`apierrors.IsTooManyRequests`），则会老老实实读取响应头里的 `Retry-After` 等待服务端恢复，同时提供 `watchErrorHandler` 钩子留给使用者接入监控告警，避免 `Watch` 反复失败却只留下一行无人察觉的日志。

第二棒是 `DeltaFIFO`（源码位于 `k8s.io/client-go/tools/cache/delta_fifo.go`）。

听到 FIFO（先进先出队列），你可能会以为它就是一个普通的 Go Channel 或者切片队列，其实不然。`DeltaFIFO` 是一个专门为「同一对象的连续高频变更」定制的带去重合并能力的增量队列，它的内部核心数据结构可以简化成下面这段 Go 结构：

```go
type DeltaType string

const (
    Added    DeltaType = "Added"
    Updated  DeltaType = "Updated"
    Deleted  DeltaType = "Deleted"
    Replaced DeltaType = "Replaced"
    Sync     DeltaType = "Sync"
)

type Delta struct {
    Type   DeltaType
    Object interface{}
}

type Deltas []Delta

type DeltaFIFO struct {
    lock         sync.RWMutex
    items        map[string]Deltas // 按 key 存储该对象累积的所有增量序列
    queue        []string          // 严格按首次入队顺序排列的 key 队列
    knownObjects KeyListerGetter   // 指向下游 Indexer，用于在 Replace 时推算已删除对象
}
```

读懂这段代码结构，你就抓住了 `DeltaFIFO` 设计的两处绝妙之处。

第一处是「按 Key 合并增量序列，既削峰又不丢历史」。它默认调用 `MetaNamespaceKeyFunc` 为对象生成唯一索引键：命名空间级资源生成 `<namespace>/<name>`（例如 `"default/web-0"`），集群级资源（如 `Node`）则生成 `<name>`。

假设一个名叫 `default/web-0` 的 Pod 刚创建好，几百毫秒内状态连续经历了 `Pending` → `ContainerCreating` → `Running` 三次状态更新。`Reflector` 会先后调用一次 `Add` 和两次 `Update` 写进 `DeltaFIFO`。因为 `default/web-0` 已经在 `queue` 队列里排队了，`DeltaFIFO` 不会在 `queue` 里塞进三个重复的 `"default/web-0"`，而是只保留一个排队的 Key，同时把三个事件依次追加进 `items["default/web-0"]` 对应的 `Deltas` 切片里，形成 `[Added, Updated, Updated]`。等到下游消费时，一次 `Pop` 弹出整个 `Deltas` 列表，既防止了高频状态更新淹没下游控制器，又让下游能够完整分辨出「一个刚创建又瞬间被删掉的对象（`[Added, Deleted]`）」这类瞬态变化。

第二处就是结构体末尾那个不起眼的字段 `knownObjects`，它直接指向下游的 `Indexer` 缓存。想象一下这个场景：在 `Watch` 断连重连触发 `410 Gone` 重新全量 `List` 的空档期里，某个 Pod 被别的运维人员删掉了，客户端根本没收到那条 `DELETED` 事件。

当 `Reflector` 拿着新 `List` 回来的快照调用 `DeltaFIFO.Replace(list)` 时，`DeltaFIFO` 会拿着新快照去跟 `knownObjects`（也就是本地 `Indexer` 里还存着的旧对象清单）做一次差集比对：凡是「本地缓存里有、但新全量列表里已经消失」的 Key，`DeltaFIFO` 就会在本地凭空补造一条 `Deleted` 类型的 `Delta` 放进队列，同时把最新对象以 `Replaced` 写入。正是这个差集推断机制，保证了哪怕断连窗口里错过了删除通知，本地缓存也能与服务端实现最终一致。

> [!note] 备注：为什么 DeltaFIFO 在 Pop 时要持有锁执行回调，而 WorkQueue 却不能阻塞
> 你在阅读 `k8s.io/client-go/tools/cache/delta_fifo.go` 源码时会看到一个有意思的细节：`DeltaFIFO.Pop(process)` 在弹出一个 Key 对应的 `Deltas` 并调用 `process` 函数（即写入 `Indexer` 并分发给 `ResourceEventHandler`）的整个期间，是持有着 `DeltaFIFO` 内部互斥锁的，这是为了保证在 `Indexer` 写完之前不会出现同一个 Key 的并发乱序弹出。也正因为这个锁的存在，下游的 `ResourceEventHandler` 绝对不能做耗时操作，否则不仅会卡住整个 `processLoop`，还会直接阻塞上游 `Reflector` 向 `DeltaFIFO` 写入新的 `Watch` 事件。

第三棒和第四棒，是 `Informer` 主循环（`controller.processLoop`）与 `Indexer` 本地索引缓存（源码位于 `k8s.io/client-go/tools/cache/controller.go` 与 `index.go`）。

`Informer` 内部启动了一个持续运行的消费循环，不断从 `DeltaFIFO` 里 `Pop` 出某个对象的 `Deltas` 切片，然后严格按照顺序遍历这组 `Delta` 并执行两个动作。

**Informer 在消费 DeltaFIFO 的事件时，必须先把对象的最新状态写进本地只读缓存 Indexer，然后再调用用户注册的 ResourceEventHandler 回调通知。**

这里千万不要弄反顺序，哪怕调换一行代码顺序都会引发严重 Bug。因为 `ResourceEventHandler` 紧接着就会把对象 Key 塞进工作队列唤醒 `Reconcile`，如果先触发了回调而此时 `Indexer` 还没来得及写入最新版本，那么跑在另一个 Goroutine 里的 `Reconcile` 函数立刻去 `Indexer` 查询对象时，读到的就还是旧快照甚至报错 `NotFound`。

再来看 `Indexer` 本身，它底层其实就是一层带读写锁（`sync.RWMutex`）的内存表 `threadSafeMap`，外加一套可自定义的二级倒排索引：

```go
type threadSafeMap struct {
    lock     sync.RWMutex
    items    map[string]interface{} // key ("namespace/name") -> 完整对象指针
    indexers Indexers               // indexName -> 提取索引键的 IndexFunc
    indices  Indices                // indexName -> (indexValue -> sets.String{objectKey})
}

// 控制器使用示例：O(1) 复杂度查出所有调度在 node-1 上的 Pod，零网络请求
pods, err := podInformer.GetIndexer().ByIndex("spec.nodeName", "node-1")
```

可以看到，`Indexer` 用极其朴素的二级 `map` 结构把原本需要全量遍历 `O(N)` 甚至跨网络查询 API Server 的操作，压缩成了纯内存 `O(1)` 哈希查找。比如 `ReplicaSet` 控制器需要找出属于自己的所有 Pod，`kube-scheduler` 需要查出某台节点上已绑定的所有 Pod，全部直接从本地 `Indexer` 内存里毫秒级返回。

第五棒，则是 `ResourceEventHandler` 与 `WorkQueue`（源码位于 `k8s.io/client-go/util/workqueue`）。

**在 ResourceEventHandler 回调函数（OnAdd、OnUpdate、OnDelete）里，绝对不允许直接编写耗时逻辑甚至同步调用 Reconcile、请求外部数据库或 API Server。**

原因很简单：`Informer` 的 `processLoop` 是按顺序 `Pop` `DeltaFIFO` 的，如果某个 `EventHandler` 在回调里阻塞了 5 秒，整条 `DeltaFIFO` 就会停滞，上游 `Reflector` 阻塞，API Server 端对应这个客户端的 `cacheWatcher` 缓冲区很快写满，最终 API Server 为了保护自身，直接掐断这条慢连接逼迫你重新全量 `List`。

因此，`EventHandler` 唯一的正确职责，就是像下面这几行标准模板一样，用极低的开销算出对象的字符串键（`namespace/name`），然后立刻丢进 `WorkQueue` 完事：

```go
podInformer.AddEventHandler(cache.ResourceEventHandlerFuncs{
    AddFunc: func(obj interface{}) {
        if key, err := cache.MetaNamespaceKeyFunc(obj); err == nil {
            workQueue.Add(key)
        }
    },
    UpdateFunc: func(oldObj, newObj interface{}) {
        if key, err := cache.MetaNamespaceKeyFunc(newObj); err == nil {
            workQueue.Add(key)
        }
    },
    DeleteFunc: func(obj interface{}) {
        // 注意：删除时可能收到 DeletedFinalStateUnknown 墓碑对象，需用 DeletionHandlingMetaNamespaceKeyFunc
        if key, err := cache.DeletionHandlingMetaNamespaceKeyFunc(obj); err == nil {
            workQueue.Add(key)
        }
    },
})
```

注意看 `DeleteFunc` 里的那句注释，这是真实生产代码里非常容易踩坑的一处细节：当一个对象在 `Watch` 断连期间被删除，随后由 `DeltaFIFO.Replace()` 差集推断出删除事件时，因为快照里已经没有这个对象的最新内容了，`DeltaFIFO` 会用旧缓存对象包一层 `cache.DeletedFinalStateUnknown` 结构体传递出来；如果你直接拿 `MetaNamespaceKeyFunc` 去强转成 `*corev1.Pod` 就会类型断言失败甚至 `panic`，必须使用专门兼容墓碑对象的 `cache.DeletionHandlingMetaNamespaceKeyFunc(obj)` 才能稳妥提取出 `namespace/name`。

而接住这些 Key 的 `WorkQueue`（`TypedRateLimitingInterface`），内部同时维护了三个精致的状态集合来解决并发控制难题：第一是 `queue` 有序切片保证先进先出；第二是 `dirty` 集合保证去重，如果 `"default/web-0"` 已经在队列里排队，后续再来十次 `Add("default/web-0")` 也只会合并成一次出队；第三是 `processing` 集合保证同一个 Key 永远不会被两个并发 Worker Goroutine 同时协调。

哪怕 `"default/web-0"` 正在被 Worker 1 处理时又收到了新事件，它也只会被记在 `dirty` 集合里耐心等待，直到 Worker 1 执行完 `queue.Done(key)`，队列发现它还在 `dirty` 里，才会把它重新放回队尾交给下一个空闲 Worker。

下面这段标准的 Worker 消费循环代码，展示了一个控制器是如何从 `WorkQueue` 取 Key、处理错误退避并释放 `processing` 锁定的：

```go
func (c *Controller) processNextWorkItem() bool {
    key, quit := c.workQueue.Get()
    if quit {
        return false
    }
    // 必须 defer Done：通知 WorkQueue 该 key 已离开 processing 集合；若 dirty 中有新变化则自动重新入队
    defer c.workQueue.Done(key)

    err := c.reconcile(key)
    if err == nil {
        // 协调成功：清空该 key 在限速器里的历史退避计数
        c.workQueue.Forget(key)
        return true
    }

    // 协调失败：按限速器指数退避延迟重试（如 5ms -> 10ms -> 20ms ... 上限 1000s）
    c.workQueue.AddRateLimited(key)
    return true
}
```

在这段短短十几行的循环里，有两处细节决定着控制器的健康度。第一处是 `defer c.workQueue.Done(key)` 绝对不能漏掉：一旦忘记调用 `Done`，这个 `key` 会永远卡在 `processing` 集合里，后续无论这个对象发生多少次修改都会被挡在 `dirty` 集合里再也出不来，表现为「单个对象彻底失去响应」。第二处是 `Forget(key)` 与 `AddRateLimited(key)` 的配合：内置的组合限速器 `MaxOfRateLimiter` 通常把单 Key 的指数退避（`ItemExponentialFailureRateLimiter`，5 毫秒起步、上限 1000 秒）与全局令牌桶（`BucketRateLimiter`，默认 10 QPS、突发容量 100）叠在一起，一旦协调成功却忘记调用 `Forget(key)`，这个 Key 下次哪怕正常触发变更也会背着上一次的几分钟惩罚延迟慢慢排队。

理解了这五层流水线之后，在真实线上集群里遇到「控制器看起来没跟上、状态迟迟不变」的故障时，你就能用三把尺子精准分诊到底卡在了哪一层：

先比对对象的 `metadata.generation` 与 `status.observedGeneration`——如果 `observedGeneration` 一直落后，说明控制器根本还没看到这一代变更，病灶在 `Reflector` 断连 `410` 重列、或者 `APF` 排队；如果 `observedGeneration` 已经追平但目标 Pod 还没出来，去查 `workqueue_depth` 和 `workqueue_adds_total` 指标，说明卡在 `WorkQueue` 堆积或 `Reconcile` 慢重试；如果以上两层都健康却发现写回 API Server 极慢，则去客户端日志里搜 `Waited for ... due to client-side throttling`，那往往是组件自身的 `--kube-api-qps`（如 `kube-controller-manager` 默认 20、`kubelet` 默认 5）和 `--kube-api-burst` 令牌桶被打满了，请求甚至根本还没发出去。

## 为什么工作队列只存 Key 而不存事件快照：水平触发的本质分野

顺着上面 `EventHandler` 的代码往下推演，我相信一个敏锐的工程师一定会产生这样一个疑惑：既然 `OnUpdate(oldObj, newObj)` 函数手里明明已经拿到了变更前后的完整对象快照，甚至知道这是一个 `Added` 还是 `Updated` 事件，为什么 `WorkQueue` 偏偏要把这些丰富的信息全部扔掉，只往队列里塞一个干瘪瘪的字符串 `"default/web-0"` 呢？

这个问题的答案，触及了整个 Kubernetes 架构最深层的第一性原理，那就是边沿触发（Edge-Triggered）与水平触发（Level-Triggered）的本质分野。

这两个术语借用自数字电路领域：在电路里，边沿触发指的是只在电压信号从 0 跳变到 1 的那一瞬间触发动作，一旦电路在这个上升沿瞬间正好处于忙态没接住，这个触发信号就永久丢失了；而水平触发指的是只要电压一直维持在高电平状态，系统随时检测都能感知到这个状态并持续采取动作，根本不关心信号是什么时候跳变上来的。

我们把这两种模型映射到 Kubernetes 控制器里，假如当年 `WorkQueue` 选择把完整的事件类型和对象快照（比如 `{Type: Updated, Object: Pod_RV101}`）存进队列，结果会怎样呢？

第一个立刻暴露的问题是内存爆炸。在一个 5 万 Pod 的大集群里，如果几千个对象在发布期间同时高频更新，把几十 KB 的完整结构体一份份复制进队列，工作队列自己就会变成内存黑洞。

第二个更致命的问题是「过期快照陷阱」与「事件丢失瘫痪」。假设 10:00:01 时 `Deployment-A` 的镜像从 `v1` 改成了 `v2`，`WorkQueue` 里存下了 `v2` 的事件快照；10:00:02 时运维发现发错了，立刻回滚改成了 `v1`；到了 10:00:03 时 Worker 才终于从堆积的队列里取出 10:00:01 的那条 `v2` 快照去执行协调，它拿着过时的 `v2` 快照去创建新 `ReplicaSet` 甚至回写状态，轻则撞上 `409 Conflict` 冲突失败，重则把系统往已经作废的 `v2` 方向推进一遍；更可怕的是，一旦控制器进程在 10:00:02 崩溃重启，队列里还没来得及消费的那批事件快照随内存灰飞烟灭，边沿触发模型就再也不知道自己漏掉了哪几次变更，集群状态从此永久偏离。

而 Kubernetes 的 `Informer + Key-only WorkQueue` 采用的是一套「边沿唤醒、水平对账」的混合架构。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant API as "API Server"
    participant EH as "EventHandler (边沿唤醒)"
    participant IDX as "Indexer 本地缓存"
    participant WQ as "WorkQueue (只存 Key)"
    participant REC as "Reconcile (水平对账)"

    API-->>EH: "t1: Pod-A 更新 (spec=v2)"
    EH->>IDX: "写入最新状态 v2"
    EH->>WQ: "Add('default/pod-a')"
    API-->>EH: "t2: Pod-A 更新 (spec=v3)"
    EH->>IDX: "覆盖为最新状态 v3"
    EH->>WQ: "Add('default/pod-a') -> dirty 去重合并"
    API-->>EH: "t3: Pod-A 更新 (spec=v4)"
    EH->>IDX: "覆盖为最新状态 v4"
    EH->>WQ: "dirty 中已存在，忽略重复入队"
    WQ->>REC: "t4: 出队 'default/pod-a'"
    REC->>IDX: "Get('default/pod-a') 读取全量终态 v4"
    REC->>REC: "比对实际状态与期望状态 v4，直接收敛到 v4"
```

图 3 基于 Key 去重与 Indexer 最新终态读取的水平触发（Level-Triggered）协调时序

从上图中不难看出，尽管 `Pod-A` 在短时间内经历了三次连续变更，哪怕中间这三次变更在网络里抖动合并、甚至控制器中途进程重启，`Reconcile` 函数根本不关心、也不需要知道刚才究竟发生了几次 `Updated` 事件。

**Watch 与 EventHandler 只负责用边沿事件把 Key 丢进队列「敲门唤醒」，而真正做决策的 Reconcile 永远只基于 Indexer 里最新的全量终态与期望状态做比对收敛。**

哪怕中间连续丢了三次事件通知，只要最后一次事件或者重新 `List` 把最新的全量对象刷进了 `Indexer`，下一轮 `Reconcile` 从 `Indexer` 读出当前最新状态，照样一步到位收敛到最终目标状态 `v4`，绝不会把中间作废的 `v2`、`v3` 再傻傻地执行一遍。

这也从根本上解释了为什么在编写控制器时 `Reconcile` 必须满足「无状态」和「幂等性」：因为它拿到的输入永远只是一个名字，而不是「刚才发生了什么动作」。只要期望状态和实际状态之间存在差异，无论这个差异是节点断电造成的、人为 `kubectl delete` 造成的还是控制器自己重启造成的，`Reconcile` 都会走完全相同的对账逻辑去消除差异。

为了方便你在设计自研控制器或判断架构选型时快速核对两者的工程差异，我把边沿触发与水平触发的核心机制区别整理成了下面这张对照表。

| 对比维度 | 边沿触发（队列存事件与快照） | 水平触发（队列只存 Key + 读缓存终态） |
| :--- | :--- | :--- |
| 队列载荷与去重 | 存完整 `Event` 与对象快照，难以去重，内存占用成倍放大 | 只存 `namespace/name` 字符串，天然通过 `dirty` 集合合并高频事件 |
| 中间事件丢失影响 | 错过一次跳变即永久状态不一致，必须持久化事件消费位点 | 只要本地缓存拥有最新对象状态，无论错过几次中间事件都能直接收敛 |
| 并发乱序风险 | 队列堆积时可能按过时快照执行，极易与最新状态冲突覆盖 | Worker 出队时总是现查 `Indexer` 最新快照，决策永远站在当前时间线上 |
| 崩溃重启恢复 | 必须重放历史日志或记录复杂的 Checkpoint 位点 | 重启后全量 `List` 填充 `Indexer`，把全部存量 Key 过一遍即可自然续跑 |
| 适用与不适用边界 | 适合严格审计流水、计费事件流（要求不丢任何一次中间变化） | 适合声明式终态收敛，但不适合统计「某对象历史上被改过多少次」 |

需要注意的是，表格最后一行的这条边界非常关键，也是许多初写 Operator 的工程师容易栽跟头的地方。因为水平触发与 `WorkQueue` 合并会把连续三次变更压成一次 `Reconcile`，如果你试图在控制器里统计「每次 `spec` 变更就给外部计费系统发一条账单」或者记录完整的操作审计流水，水平触发模型一定会漏掉中间次数——这类必须保留完整时序序列的需求，只能去对接 API Server 的 Audit Log（审计日志），而不是建在 `Reconcile` 控制循环之上。

## SharedInformerFactory：同一进程内如何共享一条 Watch 与一份缓存

理顺了单条 `Informer` 流水线的运转逻辑之后，我们把视角放大到一个真实的控制器进程内部。

在 Kubernetes 控制平面里，`kube-controller-manager` 是一个集大成的单体二进制进程，里面同时运行着超过三十个内置控制器：`Deployment` 控制器、`ReplicaSet` 控制器、`EndpointSlice` 控制器、`HPA` 弹性伸缩控制器、`NodeLifecycle` 节点生命周期控制器、`ServiceAccount` 控制器等等。

你可以想一想，这几十个控制器里面，至少有十几个都需要同时监听 `Pod`、`Node` 和 `ReplicaSet` 资源的变化。假如每个控制器都各自去创建一个独立的 `Informer`，把刚才那套 `Reflector → DeltaFIFO → Indexer` 流水线各自运行一遍，在线上集群里会造成多么恐怖的资源浪费。

还是拿 5 万个 Pod、平均每个对象 5 KB 的集群来算一笔账：如果 20 个控制器各自启动一个独立 `Pod Informer`，那么 `kube-controller-manager` 这一个进程就会向 API Server 发起 20 条全量 `List` 请求和 20 条独立的 `Watch` 长连接，并在自己的 Go 堆内存里存下 `20 × 250 MB = 5 GB` 完全一模一样的 Pod 对象副本，只要再来一轮发布高峰或者 `410` 重列，这 20 份 `Indexer` 并发反序列化瞬间就会把进程撑爆 OOM。

为了彻底消除这种进程内的重复连接与内存冗余，`client-go` 在 `Informer` 之上又包装了一层工厂单例模式，这就是 `SharedInformerFactory`。

**SharedInformerFactory 的核心理念是「底层共享，上层隔离」**：全进程对同一种资源只维持一条 `Watch` 连接与一份只读 `Indexer` 缓存，但为每个控制器分配独立的事件监听器与 `WorkQueue`。

在同一个控制器进程里，无论有多少个业务控制器调用 `factory.Core().V1().Pods().Informer()`，工厂内部维护的 `informers map[reflect.Type]cache.SharedIndexInformer` 都会保证：`Pod` 这种资源类型全局只会实例化唯一一个 `SharedIndexInformer` 对象，从而对 API Server 只维持一条 `List-Watch` 连接，在本地内存里只保留一份 `DeltaFIFO` 和一份 `Indexer` 只读缓存。

那么，不同控制器各自的业务回调互不相同，万一其中一个控制器的 `EventHandler` 写得比较慢，岂不是会把另外十几个共享同一个 `Informer` 的控制器全部拖死吗？

为了解决隔离性问题，`SharedIndexInformer` 内部专门设计了一套 `sharedProcessor` 多路扇出分发器：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    API["API Server"] -->|"唯一 1 条 List-Watch"| REF["共享 Reflector"]
    REF --> FIFO["共享 DeltaFIFO"]
    FIFO --> IDX["共享 Indexer 本地缓存<br/>（全进程仅 1 份内存副本）"]
    FIFO --> PROC["sharedProcessor 分发器"]
    PROC -->|"独立 RingBuffer + Goroutine"| L1["processorListener 1<br/>ReplicaSet 控制器 Handler"]
    PROC -->|"独立 RingBuffer + Goroutine"| L2["processorListener 2<br/>EndpointSlice 控制器 Handler"]
    PROC -->|"独立 RingBuffer + Goroutine"| L3["processorListener 3<br/>HPA 控制器 Handler"]
    L1 --> Q1["WorkQueue 1"]
    L2 --> Q2["WorkQueue 2"]
    L3 --> Q3["WorkQueue 3"]

    classDef api fill:#ff79c6,stroke:#282a36,color:#282a36
    classDef shared fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef proc fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef iso fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class API api
    class REF,FIFO,IDX shared
    class PROC proc
    class L1,L2,L3,Q1,Q2,Q3 iso
```

图 4 SharedInformerFactory 通过单条 Watch 连接与共享缓存向多控制器扇出事件

从上图中不难看出，每当一个控制器调用 `AddEventHandler` 时，`sharedProcessor` 都会为它单独创建一个 `processorListener` 实例。每个 `processorListener` 自带一个可动态扩容的环形缓冲队列（`buffer.RingGrowing`）和两套独立的 Goroutine（`run` 消费队列触发回调、`pop` 搬运事件），只负责把事件通知送进这个控制器自己的 `WorkQueue`。这样一来，哪怕某个控制器的 `EventHandler` 处理稍慢，也只会撑大它自己的内存环形队列，完全不会阻塞 `sharedProcessor` 向其他控制器分发事件。

在真实编写控制器启动代码时，使用 `SharedInformerFactory` 有一段不可颠倒的标准启动顺序：

```go
// 1. 创建进程级共享工厂，全局统一 Resync 周期
factory := informers.NewSharedInformerFactory(clientset, 10*time.Minute)

// 2. 多个控制器分别向工厂注册自己关心的资源 Informer 与 Lister
podInformer := factory.Core().V1().Pods()
rsInformer := factory.Apps().V1().ReplicaSets()
// ... 各控制器调用 AddEventHandler 注册回调 ...

// 3. 统一启动工厂，后台并发拉起所有已注册的 Reflector
factory.Start(stopCh)

// 4. 关键门禁：必须等待所有 Informer 完成首次 List 并填充好 Indexer，才能启动 Worker
if synced := factory.WaitForCacheSync(stopCh); !synced[reflect.TypeOf(&corev1.Pod{})] {
    log.Fatalf("Pod Informer 本地缓存同步失败")
}
```

请特别留意第 3 步和第 4 步之间的配合：`factory.Start(stopCh)` 只会启动那些在它调用之前已经通过 `Informer()` 或 `Lister()` 注册进工厂里的资源监听，如果你先调用了 `Start` 后又动态去拿一个新资源的 `Informer`，那个新 `Informer` 根本不会启动。

而第 4 步的 `WaitForCacheSync` 背后同样藏着精巧的状态判定：`HasSynced()` 返回 `true` 并不只是说 `Reflector` 刚做完一次 `List` 拿到数据，而是严格要求「`DeltaFIFO` 里的初始 `Replace` 全量快照批次已经被 `processLoop` 彻底弹出并写进了 `Indexer`」。如果不等这个门禁放行就急着启动 Worker 执行 `Reconcile`，Worker 会从空 `Indexer` 里读到「集群里一个 Pod 都没有」的假象，轻则跳过处理，重则误删外部资源或者把存量对象重复建一遍。

此外，共享缓存虽然大幅省下了内存，却同时带来了一条在编码时绝不能触碰的红线：**从 Indexer 或 Lister 里读取出来的任何对象指针，在逻辑上都是全局只读的。**

因为整个进程里的十几个控制器共享同一份 `Indexer` 里的对象指针，如果你在自己的控制器逻辑里拿到了一个 `*corev1.Pod` 指针，随手就地修改它的 `pod.Labels["foo"] = "bar"` 再去调用 `Update()`，你不仅会导致并发读写 `map` 触发 Go 运行时直接 `fatal error: concurrent map read and map write` 崩溃，还会悄悄污染其他控制器眼里同一个 Pod 的内存状态。正确的写法，永远是先调用一次 `podCopy := pod.DeepCopy()`，只在深拷贝出来的私有副本上做任何修改。

同样出于内存优化考虑，现代大规模集群上的控制器还经常给 `SharedInformerFactory` 配置以下两项关键裁剪手段：

第一项是用 `WithTransform`（例如 `cache.TransformStripManagedFields()`）在对象进入 `DeltaFIFO` 和 `Indexer` 之前直接剥离 `metadata.managedFields` 服务端应用追踪字段。在真实集群里，一个普通 Pod 的 `managedFields` 体积往往占到整个对象 JSON 的 30% 到 50%，对于 5 万 Pod 原本占用 250 MB 甚至 500 MB 的单份缓存，裁剪后能直接砍掉接近一半的堆内存开销；但需要注意的是，一旦缓存对象经过了裁剪，它就不再是 API Server 上那个对象的逐字节完整副本，绝对不能直接拿裁剪后的对象去调用全量 `Update()` 覆写，而应当使用 `Patch()` 或 `Server-Side Apply` 只提交自己关心的字段。

第二项是用 `WithTweakListOptions` 加上 `FieldSelector` 或命名空间范围限定（例如 `kubelet` 只监听 `spec.nodeName=<本节点名>` 的 Pod，多租户 Operator 只监听指定 Namespace 的资源）。在十万级 Pod 集群中，单个 `kubelet` 借助 `spec.nodeName` 字段选择器只把本机几十到上百个 Pod 装进本地缓存，把单节点内存占用从几百 MB 压到几百 KB，这正是 `kubelet` 能在超大规模集群下保持轻量的关键所在。

## Resync 定时重放到底在防什么，为什么不能靠它做业务定时轮询

聊到这里，我们还有最后一个几乎所有 Kubernetes 资料里都会提到、却也最容易被误解的机制没有彻底拔掉疑团，那就是 `Resync`（定时重同步）。

在前面 `NewSharedInformerFactory(clientset, 10*time.Minute)` 这行代码里，我们传入的第二个参数就是 `defaultResync` 周期。很多工程师刚看到这个名字时，脑海里会自然产生两个听起来非常顺理成章、但其实完全错误的直觉：

第一个误解是以为 `Resync` 周期一到，`Reflector` 就会每隔 10 分钟向 API Server 发一次全量 `List` 请求，用来「兜底修复漏掉的 `Watch` 事件」；第二个误解是以为既然控制器每隔 10 分钟就会收到全量触发，那我干脆利用 `Resync` 来做业务上的周期性定时巡检，比如定期检查证书是否到期、定期清理过期任务。

让我们先拨开表象，看看 `Resync` 在 `client-go` 源码里到底干了什么。

**Informer 的 Resync 机制自始至终不会向 API Server 发送哪怕一个 HTTP 请求，它只是把本地 Indexer 缓存里的存量对象重新放回处理流水线重放一遍。**

无论是 `Reflector` 内部的 `resyncHandler` 定时调用 `DeltaFIFO.Resync()`，还是 `SharedInformer` 里各个 `processorListener` 按照各自注册的 `resyncPeriod` 周期性触发，它做的事情全部发生在本地进程的内存里：

1. 遍历本地 `Indexer`（即 `knownObjects`）里当前已经缓存的所有对象；
2. 对于 `DeltaFIFO` 而言，源码里先执行一道关键检查 `if _, exists := f.items[id]; exists { continue }`——只要这个对象的 Key 此刻正在 `DeltaFIFO` 里排队等待处理，就直接跳过，绝不用旧缓存去覆盖排在队列里的更新 `Watch` 事件；只有当前队列里没有这个 Key 时，才往里补一条 `DeltaType = Sync` 的增量；而对于 `SharedIndexInformer` 而言，直接由对应监听器从本地缓存取出对象，调用用户注册的 `OnUpdate(obj, obj)` 回调（传进去的 `oldObj` 和 `newObj` 是同一个对象指针，连 `ResourceVersion` 都没有变）；
3. `OnUpdate` 回调把这个对象的 `namespace/name` 再次塞进 `WorkQueue`，唤醒 `Reconcile` 函数重新执行一遍。

看清了这个真实执行路径，你立刻就能戳破刚才那两个误解，也能明白 `Resync` 真正能防什么、又绝对防不住什么。

先看它绝对防不住的东西：假设因为某次极其罕见的客户端 Bug，本地根本没收到某个 Pod 在 API Server 端被修改成 `v2` 的 `Watch` 事件，此时本地 `Indexer` 里存的依然是旧的 `v1` 快照。当 10 分钟后 `Resync` 触发时，它从本地 `Indexer` 里掏出来的依然是那份过时的 `v1` 快照，再喂给 `Reconcile` 跑一万遍，也变不出 `v2` 来——真正解决 `Watch` 断连丢事件的，是前面讲的 `410 Gone` 重新全量 `List` 加 `DeltaFIFO.Replace()`，而不是 `Resync`。

既然 `Resync` 连丢掉的 `Watch` 事件都补不回来，那 Kubernetes 费这么大劲保留 `Resync` 到底在防什么呢？其实它防的是以下三类实实在在的工程故障：

第一类是本地多资源异步竞态导致的「跳过遗憾」。设想 `Pod` 和 `Service` 是两个独立的 `Informer`。在某一秒，`Pod-A` 刚刚被创建并触发了控制器的 `Reconcile`，但当时关联的 `Service` 对象恰巧晚了 50 毫秒才同步到 `Service Informer` 的本地缓存里，或者控制器在 `EventHandler` 过滤时恰好因为前置条件还没到齐而跳过了这次入队；等到 `Service` 终于到达后，如果恰好没配好反向映射监听，`Pod-A` 就孤零零地躺在 `Indexer` 里再也没有 `Watch` 事件去唤醒它。这时，`Resync` 把本地缓存里的所有对象定期重新塞回 `WorkQueue` 对账一遍，就能把这种漏掉的关联关系自动修复过来。

第二类是 Kubernetes 集群之外的外部世界发生「静默漂移」。这是很多基础设施控制器（例如 `Cloud Controller Manager`、CNI 网络插件、Ingress 网关控制器或存储挂载控制器）最核心的依赖场景。假设一个 `Service LoadBalancer` 控制器在公有云上建好了一台云负载均衡器，但半小时后云平台控制台里有人手工误删了一条转发规则，或者宿主机重启把内核里的一条 `iptables` 规则冲掉了。此时 Kubernetes `etcd` 里的 `Service` 对象一个字节都没有变，API Server 不会产生任何 `Watch` 事件；唯有依靠 `Resync` 定期重放，控制器才有机会重新跑一遍 `Reconcile`，去对比真实外部世界并把缺失的云规则或宿主机规则重新补齐。

第三类是本地处理失败后被业务代码意外吞掉的重试兜底。如果开发者在早期代码里不小心写漏了错误返回（没有把错误交回 `WorkQueue` 做指数退避），`Resync` 充当了一道最后的安全网，保证经过一个周期后它还能再被重新审视一次。

话虽如此，在现代 Kubernetes 生产集群里，我们绝不能把 `Resync` 当成业务定时轮询任务来用，甚至官方在大量现代控制器和 `controller-runtime` 里干脆建议把全局 `Resync` 设得极长（例如 10 小时）或直接设为 `0` 关闭。

为什么呢？这里面藏着三个在生产高负载集群里极其致命的副作用。

第一个副作用是全量重放带来的工作队列雪崩。想象一下一个有 5 万个 Pod 的生产集群，假如你为了「每 1 分钟定时检查一次业务状态」而把 `Resync` 设为 1 分钟。每到整分，`Informer` 会在一瞬间把 50,000 个 Key 全部倒进 `WorkQueue`；哪怕你的 `Reconcile` 函数平均只需要 50 毫秒、并发开到 10 个 Worker，消化完这 5 万个旧对象也需要整整 250 秒（超过 4 分钟）。还没等第一轮消化完，下一轮 1 分钟的 `Resync` 洪峰又砸了下来，真正需要立刻响应的线上新建 Pod 或扩容事件全部被堵在队尾干等，整个控制器的实时响应彻底瘫痪。

第二个副作用是全局粗粒度无法满足精细的个体业务节奏。`Resync` 是一刀切的「广播风暴」，每次把全缓存所有对象一起推入队列，不管这个对象此刻是否真的需要等待。如果业务上真的需要「30 秒后再来检查一次外部任务有没有建完」或者「证书离过期还有 7 天时自动续签」，你应该在 `Reconcile` 的返回值里针对这单个对象使用工作队列原生的定时器接口 `workQueue.AddAfter(key, 30*time.Second)`（在 `controller-runtime` 里直接返回 `ctrl.Result{RequeueAfter: ...}`），如下所示：

```go
func (r *CertReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    var cert certv1.Certificate
    if err := r.Get(ctx, req.NamespacedName, &cert); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }

    // 针对单个对象精准计算下一次唤醒间隔，绝不惊动缓存里的其他上万个对象
    if renewIn := time.Until(cert.Status.RenewAt.Time); renewIn > 0 {
        return ctrl.Result{RequeueAfter: renewIn}, nil
    }
    return r.renewCertificate(ctx, &cert)
}
```

可以看到，使用 `RequeueAfter` 之后，定时器只作用于当前这一个 `req.NamespacedName` 键，既不会占用 Goroutine 阻塞等待，也不会惊动缓存里的其他几万个无辜对象，精度可以精确到毫秒级。

第三个副作用是对 `Reconcile` 幂等性的严苛考验。因为 `Resync` 触发的 `OnUpdate` 中新旧对象完全一样，如果你的 `EventHandler` 没有在入口处比对 `oldObj.ResourceVersion == newObj.ResourceVersion` 去过滤掉无意义的重新同步，或者你的 `Reconcile` 逻辑没有做到严格幂等，每次 `Resync` 都会把全部存量资源无效地折腾一遍，甚至向 API Server 刷出大量无意义的空 `Update` 或重复触发外部系统的副作用。

> [!warning] 注意：Resync 触发的是 OnUpdate 而不是独立回调
> 很多初学者在阅读 `ResourceEventHandlerFuncs` 接口时会以为 `Resync` 会走一个单独的 `OnSync` 函数，实际上框架并没有这个回调方法。在 `SharedIndexInformer` 中，`Resync` 触发的正是常规的 `UpdateFunc(oldObj, newObj)`，唯一区别是传入的两个对象指针完全相同、连 `ResourceVersion` 都没有变化。因此，对于那些纯依赖 Kubernetes 内部对象状态而无需定期对账外部系统的控制器，在 `UpdateFunc` 入口加上 `oldMeta.GetResourceVersion() == newMeta.GetResourceVersion()` 的拦截判断，或者直接把 `ResyncPeriod` 设为 `0`，可以省掉大量无谓的队列唤醒。

也正因为 `client-go` 原生的 `SharedInformerFactory`、`Reflector`、`DeltaFIFO`、`Indexer` 和 `WorkQueue` 虽然威力强大，但手动组装整套启停顺序、跨资源索引关联和 `RequeueAfter` 依然有几十上百行样板代码，社区随后才在它们之上进一步抽象出了如今编写自定义 Operator 的事实标准框架 `controller-runtime`——它把 `SharedInformerFactory` 与 `Indexer` 封装进了 `Manager` 的 `Cache`，把 `For`、`Owns` 的 `OwnerReference` 事件映射和 `WorkQueue` 封装进了 `Controller`，让你只需要专心写好一个纯正的 `Reconcile` 函数即可；关于这套上层封装的详细机理，我们在 [[云原生/Operator与控制面扩展/01 从使用者到扩展者——CRD 扩展机制与 controller-runtime 的 Manager、Cache、Client|CRD 与 controller-runtime]] 一文中还会有更深入的剖析。

## 控制器「缓存不同步」的现场归因：四层链路到底卡在哪一层

在理解了 `List-Watch` 协议与 `Informer` 五大组件的协作之后，我想和你一起把这套理论拉回真实的运维排查现场。

线上值班时，你一定经常遇到这样一类报警或工单：「我刚刚 `kubectl apply` 修改了 `Deployment` 的镜像或者副本数，为什么过去两分钟了集群还纹丝不动？」或者「Pod 早就进入 `Terminating` 状态十分钟了，节点上的容器却还在继续收流量，是不是控制器缓存不同步了？」

其实，「控制器没跟上」这个表面一模一样的症状，背后的病灶可能分布在完全不同的四个层次：API Server `Watch` 缓存与重连层、控制器本地 `WorkQueue` 调度层、客户端限流层、以及底层 `etcd` 存储层。如果在没有分清层次之前就盲目重启 `kube-controller-manager` 或者一把梭把 `--kube-api-qps` 调大十倍，往往不仅治不了本，还会把原本处于临界状态的集群推向更严重的雪崩。

面对这种看似「缓存不同步」的故障，最可靠的排查顺序不是靠猜，而是顺着下面这棵四层归因决策树逐一排查证据。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["现象：集群状态长时间未按期望收敛"] --> Q1{"1. 比对 metadata.generation<br/>与 status.observedGeneration"}
    Q1 -->|"observedGeneration 长期落后"| Q2{"2. 查控制器日志是否有<br/>410 Gone 或 Watch 断连"}
    Q2 -->|"有大量 410 / re-list"| A["病灶在 Watch 缓存层：<br/>检查 --watch-cache-sizes 与事件率"]
    Q2 -->|"无 410，看指标连接倾斜"| B["病灶在长连接与 APF 层：<br/>查四层 LB 空闲超时与 HTTP/2 stream 分布"]
    Q1 -->|"observedGeneration 已追平"| Q3{"3. 查 workqueue_depth<br/>与最长处理耗时指标"}
    Q3 -->|"队列持续积压上升"| C["病灶在协调执行层：<br/>Reconcile 阻塞、外部依赖超时或频繁退避"]
    Q3 -->|"队列为空或深度极低"| D["病灶在客户端写入限流层：<br/>查 client-side throttling 日志与 API 429"]

    classDef start fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef check fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef fix fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class S start
    class Q1,Q2,Q3 check
    class A,B,C warn
    class D fix
```

图 5 控制器状态同步滞后（Lag）的四层归因与排查决策路径

如上图所示，整套排查链的第一把尺子就是 `metadata.generation` 与 `status.observedGeneration` 之间的差值。前者只要用户改动了对象的 `spec` 就会由 API Server 原子递增，后者则由控制器在真正从 `Indexer` 读到这一代对象并处理完一轮之后回写；因此，只要 `observedGeneration` 落后于 `generation`，就铁定说明 `Reflector → DeltaFIFO → Indexer → WorkQueue` 这条监听唤醒链路还没把这一代变更送到 `Reconcile` 手里；反之，如果两者已经相等却迟迟没有新 Pod 出来，问题就一定不在 `Informer` 身上，而是出在下游的执行或回写路径上。

在终端里，你可以直接结合几条标准 `PromQL` 指标和客户端日志把上面这四个层次的证据一次性钉死：

```promql
# 1. 观测各 API Server 实例承载的活跃 WATCH 长连接流（Stream）是否倾斜
sum by (instance) (apiserver_longrunning_requests{verb="WATCH"})

# 2. 观测被 410 Gone 版本淘汰打回的 Watch 占比，判断是否正在发生重列风暴
sum(rate(apiserver_request_total{verb="WATCH",code="410"}[5m]))
  / sum(rate(apiserver_request_total{verb="WATCH"}[5m]))

# 3. 观测控制器工作队列堆积深度与最长处理耗时，判断 Reconcile 是否卡死
max by (name) (workqueue_depth)
```

把上面三条查询放进 Grafana 面板或者临时用 `curl` 拉取指标接口时，你需要重点盯住三类关键信号。

第一类信号看 `apiserver_longrunning_requests{verb="WATCH"}` 在多个 API Server 实例之间的分布：如果三台 API Server 上的 `WATCH` 流数量相差一倍以上，往往是因为四层负载均衡按 TCP 长连接做了粘滞分发，某个实例刚重启恢复后新连接没有重新均匀打散，此时可以通过适当配置 `--goaway-chance` 让服务端按极小概率发送 HTTP/2 `GOAWAY` 帧引导客户端重连均衡。同时要区分连接数与流数：一个 `kube-controller-manager` 进程只占一条或几条 TCP 连接，却能在 HTTP/2 上复用几十条 `WATCH` 流（默认上限由 `--http2-max-streams-per-connection` 控制），千万不要为了「限制客户端连接」而把单连接最大流数调得很小，那只会逼着客户端建立更多 TCP 连接、反复执行昂贵的 TLS 握手和全量 `List`。

第二类信号看 `410` 占比与 `etcd_request_duration_seconds`：如果 `410` 占比在发布高峰突然抬头，同时伴随 `apiserver_current_inflight_requests{request_kind="readOnly"}` 顶到默认上限 400，这就印证了我们前面推演过的「`410` 触发全量 `List` 洪峰压垮读并发」正反馈回路，应当优先增大热点资源（`pods`、`events`）的 `--watch-cache-sizes` 并借助 APF 隔离大 `List` 采集器，而不是盲目放开 `--max-requests-inflight`。

第三类信号则最容易在排障时造成「灯下黑」：假如 API Server 的指标一片绿灯、既没有 `410` 也没有 `429`，而控制器或 `kubelet` 的状态上报却慢如蜗牛，你一定要立刻去翻客户端自己的日志，搜索下面这行标准警告：

```text
Waited for 1.048632587s due to client-side throttling, not priority and fairness, request: PUT:https://10.96.0.1:443/api/v1/namespaces/default/pods/web-0/status
```

看清这行日志后半句的提示：`due to client-side throttling, not priority and fairness`。它明确告诉你，这次超过 1 秒的等待跟服务端毫无关系，而是 `client-go` 内置的客户端令牌桶限流器把请求拦在了本地。在 Kubernetes 默认参数里，`kube-controller-manager` 的 `--kube-api-qps` 是 `20`、`--kube-api-burst` 是 `30`，而 `kubelet` 的默认值只有 `5` 和 `10`。当一台跑了上百个 Pod 的节点刚刚重启恢复，或者 `kube-controller-manager` 瞬间需要回写上千个状态更新时，客户端本地令牌桶会在一瞬间被耗光，而那些被拦截的请求根本没有发上网络，所以在 API Server 的任何监控面板上都看不到半点痕迹。

**调大客户端的 `--kube-api-qps` 只会把请求的排队位置从客户端本地搬到服务端 APF 队列，而无法凭空创造出集群的处理容量。**

如果在排障时没有先看 API Server 侧的 `apiserver_flowcontrol_rejected_requests_total` 与 `inflight` 水位，就一拍脑袋把控制器的 `--kube-api-qps` 从 `20` 调到 `1000`，只会让原本被客户端平稳限速的洪峰直接砸向 API Server，把本可以优雅排队的请求直接变成服务端 `429 Too Many Requests` 重试风暴。只有在确认「客户端频繁打出限流等待日志、且服务端并发与 `etcd` 写延迟仍有充裕余量」这一组合条件同时成立时，小步调高 `qps` 和 `burst` 才是真正对症的手段。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 控制平面的「分布式神经系统」——`List-Watch` 协议与 `client-go` `Informer` 框架的完整架构与运作原理。

回顾整条技术推演主线：我们首先通过带宽与序列化账本看清了「周期性全量轮询」为何会在大集群里引发雪崩，从而理解了 `List-Watch` 采用「分页 `List` 建基线 + HTTP/2 长连接 `Watch` 推增量 + `Bookmark` 移断点 + `410 Gone` 触发全量重列」的设计必然性；随后深入 `client-go` `Informer` 的五级流水线，拆解了 `Reflector` 如何断连续传、`DeltaFIFO` 如何按 Key 合并增量列表并通过 `knownObjects` 差集推断被漏掉的删除事件、`Informer` 主循环为何必须先更新 `Indexer` 缓存再触发 `EventHandler`、`WorkQueue` 如何靠只存 `namespace/name` 键加上 `dirty` 与 `processing` 状态集合实现「边沿唤醒、水平对账」的幂等收敛。

最后，我们剖析了 `SharedInformerFactory` 如何让 `kube-controller-manager` 内的几十个控制器共享单条 `Watch` 连接与只读内存缓存，阐明了从 `Indexer` 读取的对象必须先做深拷贝再修改、以及剥离 `managedFields` 裁剪缓存内存的实战准则；同时澄清了 `Resync` 仅重放本地缓存而不请求 API Server、不能替代 `Reconcile` 个体定时调度的工程边界，并建立了从 `observedGeneration` 到 `workqueue_depth` 再到客户端限流日志的四层排障直觉。

打通了 `List-Watch` 与 `Informer` 这条分布式神经系统之后，控制面的「眼睛和耳朵」就已经全部就位了。而在下一篇文章 [[云原生/Kubernetes核心原理与架构/09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制|控制器模型与 Deployment 滚动更新机制]] 中，我将带你正式走进控制器的「大脑与双手」，看 `kube-controller-manager` 如何利用这套神经系统驱动「控制循环」，并用 `Deployment` 与 `ReplicaSet` 的精妙分层把应用滚动更新与生产零停机发布落地到实处。

## 参考资料

1. Kubernetes Official Documentation, *Kubernetes API Concepts (Efficient detection of changes & Watch Bookmarks)*: https://kubernetes.io/docs/reference/using-api/api-concepts/
2. Kubernetes Community Design Doc, *Kubernetes API Conventions — Resource Versions & Watch*: https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md
3. Kubernetes `client-go` Source Code, `tools/cache` (`reflector.go`, `delta_fifo.go`, `index.go`, `shared_informer.go`): https://github.com/kubernetes/client-go/tree/master/tools/cache
4. Kubernetes `client-go` Source Code, `util/workqueue` (`rate_limiting_queue.go`, `default_rate_limiters.go`): https://github.com/kubernetes/client-go/tree/master/util/workqueue
5. Kubernetes Enhancement Proposal KEP-965, *Watch Bookmarks*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/965-watch-bookmarks
6. Kubernetes `apiserver` Source Code, `pkg/storage/cacher` (`cacher.go`, `watch_cache.go`): https://github.com/kubernetes/apiserver/tree/master/pkg/storage/cacher
