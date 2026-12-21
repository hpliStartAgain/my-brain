---
title: "18 资源模型、QoS 与弹性伸缩——Requests-Limits、驱逐机制与 HPA、VPA、CA 协同"
date: 2026-12-16
tags: [Kubernetes, 云原生, cgroups, 控制器模式, 性能优化]
keywords: [Requests, Limits, QoS, Guaranteed, Burstable, BestEffort, oom_score_adj, Node-pressure Eviction, PodDisruptionBudget, HPA, VPA, KEP-1287, Cluster Autoscaler]
aliases: [资源模型与QoS, K8s弹性伸缩协同, HPA与VPA冲突解决]
---

# 18 资源模型、QoS 与弹性伸缩——Requests-Limits、驱逐机制与 HPA、VPA、CA 协同

**摘要：**

很多团队刚把微服务迁上 Kubernetes 时，都会遇到一个反直觉的现场：宿主机 CPU 平均使用率明明只有 30%，业务接口的 P99 延迟却每隔几秒就飙升一次，或者集群里明明还有空闲节点，新扩容出来的 Pod 却在半夜突然被整批杀掉重建。本文沿着「可压缩与不可压缩资源的物理本质 → Requests 与 Limits 双账本映射 → QoS 与节点压力驱逐生死排序 → PDB 自愿中断保护边界 → HPA、VPA、Cluster Autoscaler 三层协同伸缩」这条因果链，为你彻底讲透 Kubernetes 的资源治理与弹性体系。文章先从 Linux Cgroups v2 的 `cpu.weight` 按比例分配、`cpu.max` 周期强制冻结导致的尾部延迟、`memory.max` 组内强杀以及节点 `Allocatable` 容量扣减模型出发，彻底厘清 `Requests` 给调度器算账、`Limits` 给内核做硬顶的分工；接着逐级对比三类 QoS 等级在内核 `oom_score_adj` 打分与 `kubelet` 软硬驱逐阈值中的真实待遇，划清容器内 `OOMKilled`、节点级 `Evicted` 与 `PodDisruptionBudget` 预算契约的边界，阐明为什么 PDB 只拦截 `drain` 等自愿中断而不阻止节点压力驱逐或高优先级抢占；最后深入剖析 HPA 比例公式、时间平滑及 `behavior` 保守极值防抖窗口、VPA 与 HPA 共享 `requests` 分母引发的控制振荡及 KEP-1287 原地扩缩容协同解法，以及 Cluster Autoscaler 基于 `Pending` Pod 模拟调度扩容、占位缓冲抢占与安全缩容四条硬边界。

## 从「CPU 跑不满却 P99 飙升」说起：可压缩与不可压缩资源的物理本质

今天我和你分享的主题是：Kubernetes 的资源模型、QoS 服务质量分级、节点压力驱逐，以及 HPA、VPA、Cluster Autoscaler 这三层弹性伸缩机制究竟是如何协同运转的。

在前面几篇 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|网络模型]]、[[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|Service 负载均衡]] 和 [[云原生/Kubernetes核心原理与架构/17 集群 DNS、Ingress 与 Gateway API——服务发现与南北向流量模型演进|集群 DNS 与 Gateway API]] 的内容中，我们解决了外部流量如何穿过网关、DNS 与转发面精准送达 Pod 的问题。

不过，把流量顺畅地放进 Pod 之后，一个直接决定线上服务生死的资源问题立刻就会摆在面前：多个团队的工作负载混跑在同一批宿主机上，它们抢夺同一套物理 CPU、物理内存和本地磁盘，Kubernetes 到底靠什么账本把这些资源分清楚，又靠什么机制在流量暴涨或节点吃紧时自动加减资源呢？

要搞明白这个问题，我们不能直接去背 `spec.containers[*].resources` 的 YAML 写法，而必须先回到操作系统内核的物理规律上来。

在 Linux 内核和 Kubernetes 资源模型里，计算资源被严格划分为两大阵营：可压缩资源（Compressible Resources）与不可压缩资源（Incompressible Resources）。

CPU 是最典型的可压缩资源。当一个容器的 CPU 用量触及配额上限时，它并不会像断电一样立刻死掉，而是会被内核调度器强行挂起排队，代价仅仅是请求响应变慢，等下一个调度周期到来时它依然可以继续往前跑。

内存与本地临时存储（`ephemeral-storage`）则是典型的不可压缩资源。一旦一个进程申请的物理内存页面触及上限并且内核通过页回收再也腾不出哪怕 4 KB 空间时，操作系统没有任何「先让它慢一点凑合跑」的中间选项，唯一能做的就是直接启动 OOM Killer（Out-of-Memory Killer）杀掉进程强行回收内存，或者在节点磁盘写满时由 `kubelet` 直接驱逐整只 Pod。

正是这种物理性质上的根本不对称，决定了 Kubernetes 在 `Pod` 规范里同时设计了 `requests` 和 `limits` 这两套完全不同的数字。

**在 Kubernetes 的资源模型里，`requests` 是写给调度器与内核竞争权重看的「最低承诺底账」，而 `limits` 则是写给宿主机 Cgroups 看的「硬性资源天花板」。**

很多初学者最容易犯的错误，就是把 `requests` 和 `limits` 当成同一个维度的一对上下限。其实在系统内部，这两个字段走的是截然不同的执行路径，详细信息你也可以结合 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|资源约束与压力感知]] 中的 Cgroups v2 机制一起对照来看。

以我们在线上最常见的 Java 微服务容器为例，假设你为它声明了 `requests.cpu: "500m"`、`limits.cpu: "2"` 以及 `requests.memory: "2Gi"`、`limits.memory: "4Gi"`，当 Pod 被调度到启用了 Cgroups v2 的节点后，它们在宿主机上会变成四件互不相同的事：

- `requests.cpu: "500m"` 会被 `kube-scheduler` 从节点可分配 CPU 余量里划走 0.5 核记账；同时落到宿主机 Cgroups v2 目录里的 `cpu.weight` 文件上（`500m` 对应 512 份 `cpu.shares`，按 Linux 内核 `runc` 映射公式折算成约 20 的相对权重）。只要宿主机 CPU 还有空闲，哪怕只声明了 `500m` 权重，容器也可以跑满更高的核数；只有当多个容器同时争抢同一批物理核时，CFS 或新版 EEVDF 调度器才会按 `cpu.weight` 的比例切分时间片。
- `limits.cpu: "2"` 调度器压根不看它，它只会在节点侧落成 Cgroups v2 里的 `cpu.max` 文件，写入 `"200000 100000"`。这两个数字的意思是：在每 100 毫秒（`100000` 微秒）的调度周期内，这个容器内所有线程加起来最多只允许消耗 200 毫秒（`200000` 微秒）的 CPU 时间。
- `limits.memory: "4Gi"` 同样不参与调度器可用量扣减，而是直接写进容器控制组的 `memory.max`（值为 `4294967296` 字节），并在禁用 Swap 的默认生产节点上把 `memory.swap.max` 设为 `0`。一旦容器内匿名页、Page Cache 与内核对象的总用量越过这道硬墙，内核就会立刻触发组内 OOM。
- `requests.memory: "2Gi"` 则是调度器核算内存余量的唯一依据。如果节点未启用额外的 `MemoryQoS` 特性，这个数字通常不会写进内核内存硬上限，而是用来在宿主机整体内存告急时决定谁更容易被先牺牲。

说到这里，文章开头那个「CPU 平均使用率只有 30%，P99 延迟却周期性飙升」的悬案就已经有了答案。

假如一个 Java 应用配了 `limits.cpu: "2"`（即每 100 毫秒周期只有 200 毫秒预算），而它内部开着 8 条工作线程或并行 GC 线程。当某一刻突然涌入一批请求或者触发一次 Young GC 时，这 8 条线程在短短 25 毫秒内同时跑在 8 个物理核上，瞬间就把整整 `8 × 25 = 200` 毫秒的周期配额彻底烧光了。

接下来发生的事情非常残酷：在这一个 100 毫秒周期剩下的 75 毫秒里，哪怕宿主机上另外几十个物理核全都在闲逛，Linux 内核也会铁面无私地把这个控制组整体冻结停摆（Throttled），所有请求只能干等到下一个 100 毫秒周期重新注水才能继续响应。

在监控面板上，1 秒钟平均下来容器才用了 `0.6` 个核（平均利用率 30%），看起来风平浪静，可只要你登录节点查看容器控制组里的 `cpu.stat`，真相立刻就会暴露在眼前：

```bash
$ cat /sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod9a3f21c0.slice/cri-containerd-71b4e9a1.scope/cpu.stat
usage_usec 894210540
user_usec 742190200
system_usec 152020340
nr_periods 18400
nr_throttled 2614
throttled_usec 118420900
```

把目光停在最后三行输出上：`nr_periods` 是经历的总周期数，`nr_throttled` 是被限流冻结的周期数，两者相除你会发现有高达 14.2% 的调度周期都撞上了限流墙，累计停摆时间 `throttled_usec` 超过了 118 秒。这也是为什么排查容器尾延迟抖动时，绝对不能只看 CPU 使用率均值，而必须同时盯紧 cAdvisor 暴露的 `container_cpu_cfs_throttled_periods_total` 限流比。

遇到这种「利用率不高却频繁限流」的困局，工程上正确的调优动作是双向收敛，而不是简单拉大 `limits.cpu`。

一方面，你需要适当放宽 `limits.cpu` 给并发突发留出呼吸窗口（或者干脆对延迟极其敏感的核心业务撤掉 `limits.cpu` 上限、仅保留 `requests.cpu` 权重）；另一方面，更要控制应用线程并发度（例如在 JVM 中显式配置 `-XX:ParallelGCThreads=2` 或在 Go 服务中匹配容器配额设置 `GOMAXPROCS`），防止过多工作线程在短短几十毫秒内把 100 毫秒周期的预算一次性抽干。需要注意的是，尽管运行时支持调整 `cpu.max` 的周期（例如把 `100000` 微秒放宽到 `500000` 微秒），但这也意味着一旦预算耗尽，线程最坏停摆等待时间会直接拉长到半秒级别，对在线接口往往得不偿失。

除了 CPU 和内存，很多人还会漏掉 `ephemeral-storage`（本地临时存储）这第三类不可压缩资源。容器在运行过程中写进自身可写层的数据、写进默认 `emptyDir` 卷的临时文件，以及容器运行时写进 `/var/log/pods/` 的标准输出日志，全部记在这本账上。

如果不为业务容器设置 `limits.ephemeral-storage`，一旦某天应用误开了 `DEBUG` 日志，一个无限循环就能在几十分钟内把宿主机根分区打满，触发节点级 `DiskPressure` 并连带导致同节点所有无辜 Pod 被强行驱逐；相反，只要显式声明了 `limits.ephemeral-storage: "2Gi"`，`kubelet` 就会周期性统计该容器的临时存储增量，一旦越界立即单独驱逐这只肇事 Pod，把故障半径牢牢锁死在单个工作负载之内。

理解了单个 Pod 的 `requests` 与 `limits` 之后，还有一个最容易在容量规划时算漏的宿主机底账必须交代清楚，那就是节点的 `Capacity` 与 `Allocatable` 之间的差额。

当 `kubelet` 启动并向 API Server 注册节点时，它上报给 `kube-scheduler` 用来做调度的可用空间并不是节点的物理总容量 `status.capacity`，而是扣减了三笔保命预留之后剩下的 `status.allocatable`：

`Allocatable = Capacity - kubeReserved - systemReserved - evictionHard`

其中，`kubeReserved` 预留给 `kubelet`、`containerd` 和 `kube-proxy` 等节点基础设施组件，`systemReserved` 预留给 `sshd`、`systemd-journald` 和操作系统自身内核守护进程，而 `evictionHard` 则是最后一道硬驱逐缓冲垫（例如默认的 `memory.available<100Mi`）。

下面我们直接在集群里挑一台 8 核 32 GiB 的工作节点，用一条 `kubectl describe node` 命令把节点账本的真实数字拉出来核对一遍：

```bash
$ kubectl describe node worker-03
Capacity:
  cpu:                8
  ephemeral-storage:  104845312Ki
  memory:             32872448Ki
Allocatable:
  cpu:                7800m
  ephemeral-storage:  96625440Ki
  memory:             30676992Ki
Allocated resources:
  Resource           Requests     Limits
  --------           --------     ------
  cpu                5850m (75%)  12400m (158%)
  memory             22400Mi (73%) 41984Mi (136%)
```

请仔细对照上面输出里的三组关键数字：`Capacity` 原本有 `8` 核和大约 `31.35 GiB` 内存，但扣掉预留与硬驱逐缓冲后，调度器真正能拿去分账的 `Allocatable` 只剩 `7.8` 核与大约 `29.25 GiB`。而在最底部的 `Allocated resources` 里，所有已调度 Pod 的内存 `Requests` 占了 `73%`，内存 `Limits` 之和却达到了 `136%`（`41.98 GiB`）。

这个 `136%` 就是典型的内存超卖水位——调度器眼里节点依然有将近 7 GiB 的空闲额度可以继续往里放 Pod，可一旦运行期多个容器同时逼近自己的 `Limits`，宿主机物理内存就会在几秒内被击穿。

下面这张图完整勾勒出了从节点物理容量扣减、到调度器记账、再到宿主机 Cgroups v2 落地执行的全过程关系，你可以对照着上面的命令输出逐跳核对。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph NODE["宿主机物理容量 Capacity（例如 32 vCPU / 64 GiB）"]
        KR["kubeReserved<br/>预留给 kubelet / containerd"]
        SR["systemReserved<br/>预留给 sshd / OS 守护进程"]
        EV["evictionHard<br/>硬驱逐保留缓冲（如 100Mi）"]
        AL["Node.status.allocatable<br/>调度器唯一可见的可用总量"]
    end

    POD["Pod 声明资源<br/>requests（500m / 2Gi）<br/>limits（2 / 4Gi）"] -->|"调度阶段：仅按 requests 累加"| AL
    POD -->|"运行时 CPU 竞争：requests.cpu"| WEIGHT["Cgroups v2: cpu.weight<br/>空闲可借用，竞争按权重切分"]
    POD -->|"运行时 CPU 上限：limits.cpu"| CMAX["Cgroups v2: cpu.max<br/>周期用光即冻结限流（可压缩）"]
    POD -->|"运行时内存上限：limits.memory"| MMAX["Cgroups v2: memory.max<br/>触顶即触发组内 OOM（不可压缩）"]
    POD -->|"运行时临时存储上限：limits.ephemeral-storage"| ESTORE["kubelet 定时扫描<br/>超限直接 Evicted 驱逐整只 Pod"]

    classDef node fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef alloc fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef pod fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef cg fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class KR,SR,EV node
    class AL alloc
    class POD pod
    class WEIGHT,CMAX,MMAX,ESTORE cg
```

图 1 节点 `Allocatable` 容量扣减模型与 `Requests`、`Limits` 到 Cgroups v2 控制器的映射关系

从上图中不难看出，如果你在容量评审时拿物理规格 `Capacity` 直接除以单副本 `requests`，就会漏掉三类预留与 DaemonSet 占用的差额；同时 `limits` 之和往往远大于 `Allocatable`（即资源超卖），对于 CPU 来说超卖的代价只是高峰期互相排队限流，可一旦内存超卖过度，节点就会直接掉进下一节我们要剖析的 OOM 与压力驱逐修罗场。

## QoS 三级生死排序与节点压力驱逐：OOMKilled 与 Evicted 的双重防线

假设现在一台 64 GiB 内存的节点上开启了适度的内存超卖：上面运行着几十个业务容器，它们的 `requests.memory` 总和只有 48 GiB（满足调度条件），但它们的 `limits.memory` 总和却高达 96 GiB。

白天业务平稳时相安无事，可到了晚上大促峰值，好几个容器同时加载缓存把各自内存用量推向了自己的 `limits`，节点物理空闲内存以每秒几百 MB 的速度急剧见底。

在这个危急关头，如果没有一套明确的「牺牲顺序」，宿主机极有可能在全局内存耗尽时随机把 `kubelet`、`containerd` 或者最核心的交易数据库直接砍死。为了避免这种盲目踩踏，Kubernetes 在节点上构建了一套由 QoS 服务质量分级驱动的双重防线：第一道防线是 `kubelet` 在用户态执行的主动节点压力驱逐（Node-pressure Eviction），第二道防线则是内核在最后关头依据 `oom_score_adj` 执行的全局 OOM 斩杀。

首先来看 Kubernetes 是如何给每个 Pod 评定 QoS 等级的。**QoS 等级并不是由你在 YAML 里手工填写的字段，而是系统根据 Pod 内所有容器的 `requests` 与 `limits` 声明状态自动计算出来的只读分类**，具体共有三档：

- `Guaranteed`（最高保障级别）：必须同时满足严苛的等价条件，即 Pod 里的每一个容器（不仅包含 `spec.containers`，也包含普通 `initContainers` 与原生 Sidecar）都必须为 CPU 和内存同时显式声明 `requests` 与 `limits`，并且每个容器的 `requests.cpu == limits.cpu` 且 `requests.memory == limits.memory`。这里有一个非常容易忽略的机制细节：如果你在容器里只写了 `limits` 却故意省略了 `requests`，API Server 准入阶段会自动把 `requests` 补成等于 `limits`，从而让这个容器意外跨进了 `Guaranteed` 门槛。
- `Burstable`（弹性突发级别）：只要不满足 `Guaranteed` 的苛刻全等条件，同时 Pod 里至少有一个容器为任意资源（CPU 或内存）声明了 `requests` 或 `limits`，这个 Pod 就归属于 `Burstable`。这是生产环境里绝大多数微服务的默认画像，既能保证基础调度额度，又允许在节点空闲时借用突发余量。
- `BestEffort`（最低尽力级别）：Pod 里的所有容器均未声明任何 CPU 或内存的 `requests` 与 `limits`。这类 Pod 在调度器账本里占地为零，在运行时也没有任何隔离防护。

在实际线上环境里，不少团队明明给核心业务主容器配齐了 `requests == limits`，查看 `status.qosClass` 时却惊愕地发现 Pod 依然降级成了 `Burstable`。问题往往就出在「漏算了辅助容器」上——比如一个由服务网格自动注入了 `istio-proxy` 边车、或者开发者自己写了一个只声明了 `requests` 却没写 `limits` 的日志拉取 `initContainer`，只要这组容器里哪怕有任意一个没满足全等条件，整只 Pod 的 QoS 等级就会被一票拉低。

你可以自己对比一下下面这段最小示例，仅仅因为 `initContainers` 里的 `fetch-config` 漏填了 `limits`，整只 Pod 就丧失了 `Guaranteed` 的最高保护身份：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: payment-edge
spec:
  initContainers:
  - name: fetch-config
    image: busybox:1.36
    command: ["sh", "-c", "echo ready"]
    resources:
      requests:
        cpu: "100m"
        memory: "128Mi"
      # 未设置 limits，导致整个 Pod 降级为 Burstable
  containers:
  - name: app
    image: myrepo/payment:v2.1
    resources:
      requests:
        cpu: "2"
        memory: "4Gi"
      limits:
        cpu: "2"
        memory: "4Gi"
```

在上面这份配置中，即便主容器 `app` 工工整整地写好了 `2 核 / 4Gi` 的对等配额，而且 `fetch-config` 早就执行完毕退出，API Server 在准入计算 QoS 时依然会逐个扫描 `initContainers` 和 `containers` 列表，最终把 `status.qosClass` 判定为 `Burstable`。因此，确保初始化容器与原生 Sidecar 同样对等声明资源，是保障核心服务稳居 `Guaranteed` 的第一条前置纪律。

确定了 QoS 等级之后，这两道防线究竟怎么排定生死座次呢？我们先看内核层的 `oom_score_adj`。

在 Linux 内核里，每个进程都有一个动态变化的 `oom_score`（大致与当前进程占用的物理内存百分比成正比，范围 0 到 1000），再加上一个可由特权组件调整的偏移值 `/proc/<pid>/oom_score_adj`（范围 `-1000` 到 `+1000`）。两者相加后的总分越高，在节点全局内存耗尽时就越早被 OOM Killer 挑中处决。

`kubelet` 在通过 CRI 创建每个业务容器时，都会根据其所属 Pod 的 QoS 等级，往容器进程里注入截然不同的 `oom_score_adj` 基准值：

- 节点关键基础设施（如 `kubelet` 自身、`kube-proxy`）与 `pause` 沙箱容器被赋予 `-999` 或 `-998`（确保不会轻易在业务容器之前死掉）；
- `Guaranteed` 级别的业务容器（以及带有 `system-node-critical` 或 `system-cluster-critical` 关键优先级类的 Pod）被赋予 `-997`，几乎免疫全局 OOM 误杀；
- `BestEffort` 级别的容器一律被顶格设为 `1000`，永远站在全局 OOM 祭坛的最前排；
- `Burstable` 级别的容器则按内存申请量占节点物理总内存的比例做线性插值计算：`oom_score_adj = clamp(1000 - (1000 * memoryRequestBytes) / machineMemoryCapacityBytes, 2, 999)`。也就是说，`requests.memory` 申请得越大，`oom_score_adj` 就越低，被内核挑中的概率也就越小。

我们可以直接用 `kubectl describe pod` 结合宿主机 `/proc/<pid>/oom_score_adj` 验证这套分数分布是否真的落到了内核进程上：

```bash
$ kubectl get pod -n prod -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass
NAME                     QOS
payment-core-0           Guaranteed
order-api-7d9f8c-2xk9p   Burstable
log-cleaner-m4j2n        BestEffort

$ cat /proc/$(pgrep -f payment-core)/oom_score_adj
-997
$ cat /proc/$(pgrep -f order-api)/oom_score_adj
968
$ cat /proc/$(pgrep -f log-cleaner)/oom_score_adj
1000
```

从上面这组现场读数里可以清楚看到：`payment-core-0` 拿到了 `-997` 的强保护护身符，`order-api`（假设节点内存 64 GiB、申请 `2Gi` 内存，计算 `1000 - 1000 * 2 / 64 = 968`）稳稳落在中间区间，而没有申报任何资源的 `log-cleaner` 则被直接挂上了 `1000` 的最高风险牌。

不过，指望内核全局 OOM Killer 收场终究是被动的——等到内存真的滴水不剩触发内核 OOM 时，往往连内核态分配都已经卡顿甚至引发节点短暂失联。因此，`kubelet` 内部还运行着一个主动巡逻的 `EvictionManager`（驱逐管理器），默认每隔 10 秒检查一次节点水位，赶在内核彻底耗尽内存之前优雅驱逐部分 Pod 腾出空间。

在 `kubelet` 的配置里，节点压力信号涵盖内存（`memory.available`）、根磁盘（`nodefs.available`、`nodefs.inodesFree`）、镜像磁盘（`imagefs.available`、`imagefs.inodesFree`）以及进程号（`pid.available`），并且分成了硬阈值（`evictionHard`）与软阈值（`evictionSoft`）两档策略：

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
evictionHard:
  memory.available: "500Mi"
  nodefs.available: "10%"
  imagefs.available: "15%"
  nodefs.inodesFree: "5%"
evictionSoft:
  memory.available: "1.5Gi"
  nodefs.available: "15%"
evictionSoftGracePeriod:
  memory.available: "1m30s"
  nodefs.available: "2m"
evictionMinimumReclaim:
  memory.available: "1Gi"
  nodefs.available: "5%"
```

读懂这段 `KubeletConfiguration` 时，重点在于看清软硬两档的协作逻辑：当节点可用内存跌破 `1.5Gi` 这个软阈值时，`kubelet` 不会立刻动手杀 Pod，而是开启 `1m30s` 的宽限期观察；如果期间压力自己回落就相安无事，若持续越线超过 90 秒，`kubelet` 就会按照 Pod 的 `terminationGracePeriodSeconds`（受限于 `--eviction-max-pod-grace-period`）优雅驱逐 Pod，并且借助 `evictionMinimumReclaim: "1Gi"` 一次性回收到足够余量再停手，防止刚回收 50 MB 下一轮又立刻越线抖动。相反，一旦可用内存瞬间砸穿 `500Mi` 硬阈值，`kubelet` 会跳过宽限期、以零宽限直接强杀驱逐。

接下来还有一个极其关键的细节，很多人背了十遍 QoS 顺口溜却依然会在生产排障时算错：**`kubelet` 在内存压力下挑选被驱逐 Pod 时，排第一位的判据其实并不是纯粹的 QoS 等级，而是「实际内存用量是否超过了 `requests.memory`」**。

具体来说，在节点遭遇内存压力（`MemoryPressure`）时，`kubelet` 对非关键 Pod 的驱逐排序严格遵循两级规则：首先，优先驱逐实际工作集内存用量超过其 `requests` 的 Pod（注意，因为 `BestEffort` 的 `requests` 永远是 `0`，所以只要它使用了哪怕 1 KB 内存，就必然处于「超额使用」阵营的第一梯队），且在超额阵营内部按照「超出比例与绝对超额量」以及 `PriorityClass` 优先级排序；其次，只有当所有超额使用的 Pod 都被清理干净却依然不够腾出目标容量时，才会按优先级轮到那些用量仍在 `requests` 以内的 `Burstable` 和 `Guaranteed` Pod。

举个实际现场最常令人困惑的算账例子：假设节点上同时跑着两只 `Burstable` Pod，Pod A 申请了 `requests.memory: 1Gi` 但实际吃掉了 `5Gi`（超额 `4Gi`），Pod B 申请了 `requests.memory: 4Gi` 但只用了 `3.5Gi`（未超额）。当节点可用内存跌破 `evictionHard` 门槛时，虽然它们在账面上同属 `Burstable`，但 `kubelet` 会毫不犹豫地先把超额 `4Gi` 的 Pod A 踢出去，而让老实守在 `requests` 以内的 Pod B 安然留在节点上。

另外还需要留意一处可观测口径的差异：`kubelet` 计算 `memory.available` 时看的是节点 cgroup 统计出的物理总内存减去 `kubepods` 活跃工作集（即剔除掉可回收的 Inactive Page Cache 后真实不可回收的内存占用），这和你在宿主机上敲 `free -m` 看到的 `available` 并不完全一致。如果只盯着监控上的空闲百分比，很容易得出「机器明明还有内存，为什么 `kubelet` 已经开始驱逐 Pod」的错误判断。

为了在事故发生后快速确认到底是容器自己超限被杀、还是被节点压垮连坐驱逐，我们在排查时一定要把容器事件与宿主机内核日志拿出来交叉验证：

```bash
# 情况一：Pod 状态为 Failed，Reason 为 Evicted（节点级内存压力驱逐）
$ kubectl describe pod log-cleaner-m4j2n -n prod | grep -E "Status:|Reason:|Message:" -A 1
Status:         Failed
Reason:         Evicted
Message:        The node was low on resource: memory. Threshold quantity: 500Mi, available: 312Mi. Container cleaner was using 640Mi, which exceeds its request of 0.

# 情况二：容器因突破自身 memory.max 被组内 OOM Killer 击杀（容器级 OOMKilled）
$ dmesg -T | grep -i "Memory cgroup out of memory" | tail -n 1
[Wed Dec 16 22:14:09 2026] Memory cgroup out of memory: Killed process 29410 (java) total-vm:5240100kB, anon-rss:4194304kB, file-rss:10240kB, UID:1000
```

上面这两段真实输出给出了再清晰不过的诊断分界：第一段里的 `The node was low on resource: memory` 说明是 `kubelet` 驱逐器按可用内存阈值与超额账本出手把整只 Pod 标记为 `Evicted` 赶下节点；而第二段内核输出的 `Memory cgroup out of memory` 则证明是容器自己顶穿了 `memory.max`（`4194304kB` 即 `4Gi`），由组内 OOM Killer 直接发 `SIGKILL` 处决了 Java 进程（对应 Pod 状态里容器 `lastState.terminated.reason: OOMKilled`，退出码 `137`）。

为了避免你在现场把容器 `OOMKilled` 和节点 `Evicted` 混为一谈，我把三类 QoS 对照以及两种终止机制的本质差异整理成了下面这张对照表，并画出完整的节点压力决策流。

| QoS 等级 | 成立条件（覆盖所有容器及 Init） | 内核 `oom_score_adj` | 内存压力驱逐排序与待遇 | 磁盘压力 `DiskPressure` 排序 |
| :--- | :--- | :--- | :--- | :--- |
| `Guaranteed` | 全部容器都设 CPU 与内存的 `requests == limits` | `-997` | 最后被考虑（用量绝不会超 `requests`），仅高于系统关键 Pod 之下 | 不看 QoS，统一按节点临时存储用量（可写层 + 日志 + `emptyDir`）从高到低驱逐 |
| `Burstable` | 至少一个容器设了 `requests` 或 `limits`，但不满足 `Guaranteed` | `2` 至 `999`（按内存 `requests` 占比反比插值） | 若实际用量超过 `requests` 则与 `BestEffort` 同入超额梯队被优先驱逐；未超则排在 `Guaranteed` 前 | 同上，按实际占用临时存储量排序（`kubelet` 会先尝试触发镜像 GC 回收空间） |
| `BestEffort` | 全部容器均未设置任何 `requests` 与 `limits` | `1000` | `requests` 为 0 必然属于超额阵营，与高超额 `Burstable` 优先被驱逐 | 同上，按临时存储用量及 `PriorityClass` 排序 |

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    MON["kubelet EvictionManager<br/>每 10s 采样节点水位"] --> CHK{"是否跌破 evictionSoft<br/>或 evictionHard？"}
    CHK -->|"未越线"| OK["节点健康运行"]
    CHK -->|"仅跌破 Soft"| GRACE["等待 evictionSoftGracePeriod<br/>并标记节点 MemoryPressure / DiskPressure"]
    GRACE -->|"宽限期满仍越线"| TAINT["节点控制面打上 NoSchedule 污点<br/>禁止新 Pod 调度进入"]
    CHK -->|"瞬间跌破 Hard"| TAINT
    TAINT --> RANK["kubelet 驱逐排序引擎"]
    RANK -->|"内存压力"| R_MEM["1. 用量超出 requests 的 Pod（含 BestEffort）<br/>按超额量与 PriorityClass 排序<br/>2. 用量未超 requests 的 Burstable / Guaranteed"]
    RANK -->|"磁盘压力"| R_DISK["先执行 Container/Image GC<br/>不够再按临时存储用量从高到低驱逐"]
    R_MEM --> EVICT["置 Pod phase=Failed, reason=Evicted<br/>（注意：不检查 PDB）"]
    R_DISK --> EVICT
    EVICT -.->|"若资源暴涨过快，kubelet 来不及驱逐"| KERNEL["内核触发全局 OOM Killer<br/>按 oom_score + oom_score_adj 强杀进程"]

    classDef mon fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class MON,CHK,RANK,R_MEM,R_DISK mon
    class GRACE,TAINT warn
    class EVICT,KERNEL bad
    class OK ok
```

图 2 节点压力下 `kubelet` 软硬驱逐排序与内核全局 OOM 防线的协同触发路径

从上图中不难看出，容器级的 `OOMKilled` 与节点级的 `Evicted` 指向了两条截然不同的排障路径：如果 `kubectl describe pod` 里写着容器 `lastState.terminated.reason: OOMKilled`（退出码 `137`），那是容器自己撞碎了自己的 `limits.memory`（`memory.max`），说明该调大这个容器的 `limits` 或排查应用内存泄漏；而如果 `status.phase` 是 `Failed` 且 `status.reason: Evicted`，说明是整个节点可用水位告急，被驱逐的 Pod 自己可能一行内存泄漏都没有，真正的账要算在同节点超卖过高的「邻居」或者偏小的节点 `requests` 身上。

还必须补上一句极其重要的边界提醒：**`Guaranteed` 并不意味着「绝对不会被驱逐或 OOM」**。一方面，只要容器自己突破了自己的 `limits.memory`，无论它是 `Guaranteed` 还是 `BestEffort`，照样在组内当场被内核 `OOMKilled`；另一方面，如果整台节点全部塞满了 `Guaranteed` Pod 且系统预留不足、或者某个 Pod 往 `emptyDir` 里写爆了本地磁盘触发 `DiskPressure`，`kubelet` 照样会按照本地磁盘占用量和优先级顺序把 `Guaranteed` Pod 驱逐出场。

## PodDisruptionBudget 与自愿中断边界：保护滚动维护不保护抢占

讲完了节点资源吃紧时的「被动求生」，我们再来看另一种由管理员或编排系统主动发起的 Pod 下线场景。

设想这样一个场景：你维护着一个 100 台节点的生产集群，上面跑着一套 3 副本的交易核心服务（或者 3 副本的 ZooKeeper / Etcd 集群）。周末晚上集群例行做系统内核补丁升级，平台自动化脚本拿着一台台节点名并行执行 `kubectl drain node-01`、`kubectl drain node-02`。

如果没有任何保护，恰好这 3 个副本分散在 `node-01` 和 `node-02` 上，自动化运维脚本会在同一秒内把这 3 个 Pod 全部踢下线重建——结果本来旨在提升稳定性的节点维护操作，直接演变成了一场核心服务全站中断事故。

为了把「基础设施维护动作」与「应用层最小可用性契约」解耦开，Kubernetes 引入了 `PodDisruptionBudget`（简称 PDB，Pod 中断预算）。

在 Kubernetes 的工程语义里，集群中发生的所有 Pod 下线被严格拆分为两类：自愿中断（Voluntary Disruptions）与非自愿中断（Involuntary Disruptions）。所谓自愿中断，指的是由人或集群自动化运维组件可控发起的 Pod 删除或腾挪，比如节点维护 `kubectl drain`、集群自动缩容组件（Cluster Autoscaler）缩减空节点、或者 VPA `Updater` 重建 Pod；而非自愿中断，则是那些无法事先商量的物理或内核级意外，例如宿主机突然断电宕机、物理网卡故障、内核 OOM Killer 强杀进程，以及刚才我们刚讲过的 `kubelet` 节点压力驱逐。

PodDisruptionBudget 是在集群控制面与节点维护动作之间立下的一份可用性预算契约：**它只守卫调用 `Eviction` 子资源的自愿中断，绝不干涉节点故障或内存压力驱逐等非自愿中断。**

我们直接看一份标准生产环境里常用的 `policy/v1` PDB 声明配置：

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: payment-api-pdb
  namespace: prod
spec:
  minAvailable: 2
  unhealthyPodEvictionPolicy: IfHealthyBudget
  selector:
    matchLabels:
      app: payment-api
```

读懂这段 YAML 只需要把握三个字段：`minAvailable: 2`（也可以替换为互斥的 `maxUnavailable: 1`）定义了任意自愿中断窗口期内至少必须保持 `Ready` 状态的副本数；`selector` 圈定了受保护的 Pod 集合；而现代 Kubernetes（v1.27 Beta、v1.31 GA）新增的 `unhealthyPodEvictionPolicy: IfHealthyBudget` 字段，则修复了一个困扰运维多年的老坑——当某个卡死的未就绪 Pod 挡在待维护节点上时，只要其他健康副本数量依然满足最低预算，就允许直接驱逐这只坏掉的 Pod，防止节点永远卡在 `drain` 死锁里。

在控制面内部，API Server 和 `kube-controller-manager` 里的 `disruption` 控制器会持续维护这份预算的动态账本：`disruptionsAllowed = 当前健康 Ready Pod 数 - 期望保留最小健康数`。每当你敲下 `kubectl drain` 时，客户端并不是直接发送 `DELETE /pods/<name>`，而是先执行 `cordon` 标记节点不可调度，随后逐个向 `POST /api/v1/namespaces/<ns>/pods/<name>/eviction` 子资源接口发起驱逐请求。

API Server 收到 `eviction` 请求后，会原子校验目标 Pod 匹配的 PDB 账本：如果 `disruptionsAllowed >= 1`，它扣减 1 个预算额度并放行删除 Pod；如果 `disruptionsAllowed == 0`，API Server 会当场驳回请求，返回标准 HTTP 状态码 `429 Too Many Requests`，于是 `kubectl drain` 终端就会挂在原地周期性退避重试，直到旧 Pod 在其他节点重新拉起并通过 `readinessProbe` 恢复健康使 `disruptionsAllowed` 重新大于 0，才会放行下一台节点的驱逐。

在实际节点维护中，执行 `kubectl drain` 时通常还会配合下面这组观察命令和必要参数：

```bash
$ kubectl get pdb -n prod
NAME              MIN AVAILABLE   MAX UNAVAILABLE   ALLOWED DISRUPTIONS   AGE
payment-api-pdb   2               N/A               1                     42d

$ kubectl drain worker-03 --ignore-daemonsets --delete-emptydir-data --timeout=10m
node/worker-03 cordoned
evicting pod prod/payment-api-7f8b4c-k9x2p
error when evicting pods/"payment-api-7f8b4c-k9x2m" -n "prod" (will retry after 5s): Cannot evict pod as it would violate the pod's disruption budget.
```

请看清输出里的两处关键信息：首先是 `--ignore-daemonsets` 和 `--delete-emptydir-data`，因为 DaemonSet 本身由节点控制器绑定在每台机器上，不跳过它 `drain` 根本无法往下推进；而 `emptyDir` 数据会随着节点腾空永久消失，所以必须人工显式确认。其次是底部打印出来的 `will retry after 5s: Cannot evict pod as it would violate the pod's disruption budget`，它直观展示了第一只 Pod 刚被放行导致 `ALLOWED DISRUPTIONS` 从 `1` 归零后，紧跟着的第二只 Pod 立马被 PDB 挡了回来，直到新副本在别的节点就绪才放行。

特别需要提醒的是，`kubectl drain` 还提供了一个名叫 `--disable-eviction` 的危险开关，它会跳过 `/eviction` 接口直接调用原生 `DELETE` 删除 Pod，相当于把整条 PDB 保险丝直接拔掉。除非你明确接受业务全量停机或者面对一只无法调度且彻底卡死的单副本僵尸 Pod，否则在生产变更脚本里绝对禁止默认携带这个参数。

下面这张时序图清晰展示了一轮 `kubectl drain` 与 PDB 预算之间的协商与卡顿流程，你可以顺着请求流向核对为什么有些维护窗口会走得格外漫长。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant OP as "运维脚本 (kubectl drain)"
    participant API as "kube-apiserver (Eviction 子资源)"
    participant PDB as "DisruptionController (PDB 状态)"
    participant KL as "目标节点 kubelet"
    participant SCH as "kube-scheduler & 新节点"

    OP->>API: "1. PATCH Node spec.unschedulable=true (cordon)"
    OP->>API: "2. POST pods/payment-api-a/eviction"
    API->>PDB: "3. 校验 disruptionsAllowed (当前 Ready=3, min=2 -> 允许=1)"
    PDB-->>API: "放行并扣减预算 (Allowed -> 0)"
    API->>KL: "删除 payment-api-a，触发优雅停机"
    OP->>API: "4. 并行尝试 POST pods/payment-api-b/eviction"
    API->>PDB: "校验 disruptionsAllowed (当前 Allowed=0)"
    PDB-->>API: "拒绝！返回 HTTP 429 Too Many Requests"
    Note over OP,API: "drain 挂起等待退避重试，不破坏服务最小可用性"
    SCH->>SCH: "5. 新副本在健康节点拉起并通过 readinessProbe"
    PDB->>PDB: "健康副本回到 3 -> disruptionsAllowed 恢复为 1"
    OP->>API: "6. 重试 eviction 成功，继续下一批腾挪"
```

图 3 `kubectl drain` 通过 `Eviction` 子资源受 PDB 预算门控及 `429` 重试的交互时序

如上图所示，正因为 `kubectl drain` 在遇到 `429` 时会持续挂起等待重建，生产环境里关于 PDB 踩坑最深的两类边界一定要提前记住：

第一条边界是「自己把自己锁死」的零容忍配置。如果你给一个 3 副本服务配了 `minAvailable: 3` 或 `maxUnavailable: 0`（或者给了单副本本地盘服务任何大于 0 的 `minAvailable`），那么 `disruptionsAllowed` 永远等于 `0`，无论是人工 `drain` 升级节点还是自动化缩容，都会被永远堵死在 `429` 上；同样危险的是给一个 2 副本服务同时配 `minAvailable: 2`（实际上等于零容忍）却忘了先把 Deployment 扩到 3 副本。记住一个简单判据：多副本服务永远要为 `drain` 留出至少 `1` 个副本的冗余空间。

第二条边界是认清「哪些动作根本不经过 `Eviction` API，所以 PDB 一概拦不住」。除了前面提到的节点宕机 `NotReady` 和 `kubelet` 节点压力驱逐之外，还有两项高频操作同样绕过了 PDB 门禁：一个是 HPA 缩容和 Deployment 人工缩容（它们直接修改 `/scale` 子资源或 ReplicaSet 的 `replicas`，由控制器直接调用 `DELETE` 删除多余 Pod，哪怕配了 `minAvailable: 10` 照样被 HPA 缩到 `minReplicas`，因此务必保证 HPA 的 `minReplicas` 严格大于 PDB 的 `minAvailable`，否则一旦缩容到底线整个集群就彻底丧失维护能力）；另一个则是调度器抢占（Preemption），调度器在 `PostFilter` 阶段只是把「尽量少违反 PDB」作为优选打分偏好，在确实找不到不违规方案且高优先级 Pod 急需资源时，调度器依然有权直接删除低优先级受害者。

## HPA 与 VPA 的控制权之争：比例公式、防抖窗口与原地扩缩容协同

当我们在单节点上理清了 `Requests/Limits`、QoS 排序和 PDB 保护边界之后，就可以把视野抬高到整个集群的动态负载适应上：面对白天 QPS 暴涨十倍、夜里低谷几乎归零的业务波动，Kubernetes 提供了水平 Pod 自动扩缩器（HPA）、垂直 Pod 自动扩缩器（VPA）以及集群节点自动扩缩器（CA）三套控制循环。

先看最基础也最核心的水平伸缩控制器 HPA（Horizontal Pod Autoscaler，`autoscaling/v2`）。

HPA 本质上是运行在 `kube-controller-manager` 里的一个标准控制循环，默认每 15 秒（`--horizontal-pod-autoscaler-sync-period`）唤醒一次。它从聚合 API 路径（包括读自 `metrics-server` 的 `metrics.k8s.io` 资源指标、来自 Prometheus Adapter 的 `custom.metrics.k8s.io` Pod/Object 自定义指标，以及对接消息队列积压的 `external.metrics.k8s.io` 外部指标）拉取实时指标，套进下面这条朴素却极其关键的比例控制公式里，算出期望副本数后直接回写到 Deployment 或 StatefulSet 的 `/scale` 子资源上：

```text
desiredReplicas = ceil[ currentReplicas * ( currentMetricValue / desiredMetricValue ) ]
```

为了让你一眼看清这个公式背后的工程隐忧，我们来代入一组真实的数字走一遍：假设我们的 `order-api` 当前跑着 10 个副本，每个副本声明 `requests.cpu: "1"`（1 核），HPA 目标 CPU 利用率设为 `70%`。傍晚 6 点流量突然翻倍，每个 Pod 实际使用了 `1.05` 核（使用率 `105%`），代入公式得出 `ceil(10 * 105 / 70) = 15` 个副本。

不过，如果直接拿着这道纯比例公式去控制真实集群，只需要一次五分钟的晚高峰，整个集群就会陷入剧烈的相位滞后振荡（Thrashing）。

原因其实非常简单，它来自控制回路上三段躲不开的物理延迟：第一段是指标采样延迟（`metrics-server` 默认采集分辨率约 60 秒加上 HPA 的 15 秒轮询间隔，指标天然滞后）；第二段是冷启动延迟（新创建的 5 个 Pod 要经历调度、拉镜像、JVM 预热和 `readinessProbe` 就绪，往往 40 秒后才真正开始分担流量）；第三段则是采样样本失真——这 5 个刚启动或还没就绪的 Pod CPU 使用率几乎为 0，如果不做剔除就会把整体平均值瞬间拉低，导致 HPA 误判「负载已经降下来了」而立刻把刚建好的副本又删掉。

为此，现代 Kubernetes 在 HPA 控制环里内置了三道极其严谨的防抖闸门：

第一道闸门是 10% 容忍死区（`--horizontal-pod-autoscaler-tolerance`，默认 `0.1`）：只有当 `|currentMetricValue / desiredMetricValue - 1| > 0.1`（即偏离目标超过正负 10%）时，HPA 才触发计算；落在这个区间内按兵不动，直接抹掉正常业务毛刺引发的微调震荡。

第二道闸门是样本过滤与冷启动保护期：在汇总计算平均值时，HPA 会自动排除掉所有未就绪（`Ready=False`）的 Pod；更细腻的是，对于处于 `--horizontal-pod-autoscaler-cpu-initialization-period`（默认 5 分钟）初始化窗口内的 Pod，如果它还没就绪过或者当前指标还没超过目标值，不计入平均，防止刚起炉灶的 Pod 稀释均值或把冷启动 CPU 尖峰误判为流量暴涨。同时在缺少部分 Pod 指标时，HPA 采用不对称保守规则：计算扩容时把缺失指标的 Pod 当成 `0%` 使用率（避免盲目扩过头），计算缩容时把缺失指标的 Pod 当成 `100%`（绝不在观测瞎眼的时候贸然缩容）。

第三道闸门则是 `autoscaling/v2` 里真正好用的 `behavior` 扩缩容行为控制。我们直接来看一段遵循「扩容要果断、缩容要克制」原则的生产级 HPA YAML：

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: order-api-hpa
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  minReplicas: 6
  maxReplicas: 60
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 70
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 6
        periodSeconds: 15
      selectPolicy: Max
    scaleDown:
      stabilizationWindowSeconds: 300
      policies:
      - type: Percent
        value: 20
        periodSeconds: 60
      selectPolicy: Min
```

请仔细看清 `behavior` 下方 `stabilizationWindowSeconds` 的真实语义——很多文档把它误写成「对过去 N 秒的指标做滑动平均」，其实它真正做的事是**在过去 N 秒的所有历史期望副本数推荐值里「取最保守的那一个」**。

我们可以代一组具体样本算一遍：假设在过去 300 秒的 `scaleDown` 窗口内，HPA 每 15 秒计算出的原始期望副本数依次波动为 `[16, 20, 24, 19, 17]`。如果真的按「取平均值」计算，HPA 就会输出 `19` 而立刻动手砍掉 `5` 个副本；但按 Kubernetes 的真实算法，`scaleDown` 方向在窗口内取的是所有推荐值里的最大值 `24`（而在 `scaleUp` 方向则取最小值），所以副本数纹丝不动地稳住在峰值，直到整整 5 分钟内再也没有任何高推荐值残留时，才按每分钟不超过 20% 的速率平稳收缩（`selectPolicy: Min` 选多条策略里最保守的上限）。

这里再顺带点出 HPA 自身的两条选型边界：第一条是 HPA 里的 `minReplicas` 最小只能设为 `1`（无法缩到 `0`），如果队列消费者等批处理负载需要「无流量缩容至零、来消息瞬间拉起」，则需要由外围的 KEDA（Kubernetes Event-driven Autoscaling）控制器先接管 `0 ↔ 1` 的冷启动切换再交棒给受管 HPA；第二条是不要把 CPU 利用率当作万能指标——对于等待下游数据库或消息队列消费的 I/O 密集型服务，即便并发连接和消费积压（Lag）已经爆表，CPU 利用率依然可能低迷不前，此时必须切换到 `Pods` 或 `External` 自定义指标驱动扩容。

弄明白横向加减副本的 HPA 之后，一个自然而然的问题就来了：如果一个单体 Java 服务每启动一个副本就要加载 4 GB 基础缓存，加副本不仅慢而且浪费大量内存，或者我们压根不知道一开始给它填 `requests: 500m / 1Gi` 到底合不合适，能不能让平台自己帮我把每个 Pod 自己的 `requests` 和 `limits` 调准呢？

这就是垂直自动扩缩器 VPA（Vertical Pod Autoscaler）存在的意义。VPA 由三个独立组件组成：`Recommender` 长期监听历史用量分布（默认按 8 天滑窗里的 CPU/内存分位数推荐目标值）、`Admission Controller` 作为变更型准入 Webhook 在新建 Pod 入库时注入推荐的资源配额、而 `Updater` 控制器则持续巡检线上运行中的 Pod，一旦发现现有规格偏离推荐值过大就动手更新。

然而，在 KEP-1287 原地扩缩容（In-Place Pod Vertical Scaling）成熟之前，VPA 的落地一直背负着两个沉重的痛点。

第一个痛点是传统 `Recreate`（旧名 `Auto`）更新模式必须驱逐并销毁重建旧 Pod——因为旧版 Kubernetes 把 `Pod.spec.containers[*].resources` 锁死为不可变字段，想改 `requests` 就像想给正在高速行驶的汽车换引擎，只能先叫停乘客、走 `Eviction` 驱逐（受 PDB 约束）把老 Pod 拆掉，再重建一个带着新规格与新 IP 的 Pod。

第二个痛点则更为隐蔽且致命，那就是**当你把 HPA 和 VPA 同时挂在同一个 Deployment 的 CPU 或内存指标上时，两个控制器之间会爆发剧烈的控制权互搏**。

为什么会打架呢？原因就藏在一条极其简单的数学耦合里：HPA 计算使用率的分母，恰恰是 VPA 要去改写的 `requests`。

我们把这幕滑稽的「左右互搏」现场推演一遍：假设 `order-api` 当前每副本 `requests.cpu` 是 `1000m`，实测消耗 `800m`（利用率 `80%`），HPA 目标定在 `70%` 于是决定扩容副本；可就在同一天，VPA `Recommender` 看着过去几天的历史均值认为 `1000m` 给得太高了（或者刚好看到波谷用量只有 `500m`），决定把单副本 `requests.cpu` 下调为 `600m`。分母一缩，哪怕业务流量纹丝不动，HPA 下一秒看到的 CPU 利用率瞬间从 `80%` 暴涨到 `800 / 600 = 133%`，立刻惊慌失措地疯狂翻倍扩容；而到了波谷流量下降、VPA 还没来得及重新拉高或反过来把 `requests` 调大到 `1200m` 时，HPA 看到的分母突然膨胀，又手忙脚乱地把刚扩好的副本全部砍掉。如果此时 VPA 还开着 `Recreate` 模式驱逐重建 Pod，重建瞬间的容量缺口还会进一步把剩余副本 CPU 打满，彻底引爆死循环。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    REQ["Pod 声明的 requests.cpu<br/>（公共耦合分母）"] -->|"决定 HPA 利用率分母<br/>Usage / requests"| HPA["HPA 控制回路（15s 周期）<br/>按利用率比值增减副本数"]
    REQ -->|"作为 VPA 修改目标<br/>（历史分位推荐值）"| VPA["VPA 控制回路（天级历史窗口）<br/>调高或调低 requests"]
    VPA -.->|"错误配置：同指标调小 requests"| REQ
    REQ -.->|"分母骤降导致利用率虚高<br/>引发 HPA 狂扩，形成死循环"| HPA
    HPA -.->|"副本暴涨摊薄单副本用量<br/>诱使 VPA 继续下调 requests"| VPA

    SOL["工程解耦协同方案<br/>1. 指标正交：HPA 看 QPS/自定义指标，VPA 管 CPU/Mem<br/>2. 权责隔离：HPA 按 CPU 扩缩，VPA 设为 Off（仅输出建议）或仅改 Memory（RequestsOnly）<br/>3. 启用 KEP-1287 InPlaceOrRecreate 原地调配额，消除驱逐重启风暴"]

    classDef conflict fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef shared fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef sol fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class REQ shared
    class HPA,VPA conflict
    class SOL sol
```

图 4 HPA 与 VPA 共享 `requests` 分母引发的控制振荡回路及正交解耦方案

从上图中不难看出，要让 HPA 和 VPA 在生产集群里真正坐到同一张桌子上协同工作，必须依托以下三条机制协同发力：

第一条是指标正交分离：HPA 放弃使用 CPU/Memory 资源利用率，改用业务层真正与吞吐线性相关的自定义或外部指标（如每副本 QPS、HTTP 并发连接数、Kafka 消费 Lag），而 VPA 专心负责把单副本 CPU 与内存 `requests` 贴紧真实硬件开销；这样即使 VPA 修改了 `requests`，HPA 的计算输入依然纹丝不动。

第二条是权责与模式隔离：如果业务只能用原生 CPU 指标做 HPA，那么 VPA 必须切到 `updateMode: "Off"`（只由 `Recommender` 定期产出偏差体检报告，交给平台工程师每周评审合并到 GitOps 模板）或者通过 `resourcePolicy` 把 VPA 限制为仅管控内存（`controlledValues: RequestsOnly` 防止破坏 `Guaranteed` 或引爆 CPU 冲突）。

第三条则是现代 Kubernetes 带来的破冰利器——KEP-1287 原地垂直扩缩容（In-Place Pod Vertical Scaling，v1.27 Alpha、v1.33 起 Beta 默认开启并持续完善）配合 VPA `InPlaceOrRecreate` 更新模式。下面这段协同配置清晰展示了如何把 VPA 限定在安全边界内，并与 Pod 里的 `resizePolicy` 咬合起来：

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: order-api-vpa
  namespace: prod
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  updatePolicy:
    updateMode: "InPlaceOrRecreate"
  resourcePolicy:
    containerPolicies:
    - containerName: app
      controlledResources: ["memory"]
      controlledValues: RequestsOnly
      minAllowed:
        memory: "512Mi"
      maxAllowed:
        memory: "8Gi"
```

在上面这份 VPA 配置中，由于同服务的 HPA 已经接管了 CPU 利用率扩容，VPA 主动通过 `controlledResources: ["memory"]` 把自己限制在内存维度，并使用 `controlledValues: RequestsOnly` 只校准基础调度账本而不破坏现有 `limits` 保护墙；同时在对应的 Pod 模板里，配合我们在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|第 03 篇]] 中剖析过的 `resizePolicy`（例如对 CPU 设 `NotRequired`、对内存设 `RestartContainer`），当 VPA 通过 API Server 的 `/resize` 子资源发起变更时，只要节点当前有富余空间，`kubelet` 就能直接调用 CRI 的 `UpdateContainerResources` 改写宿主机 Cgroups v2 参数并更新 `status.containerStatuses[*].resources`，连 `pause` 沙箱与 Pod IP 都纹丝不动。

当然，KEP-1287 在协同 VPA 时也有两条必须交代的硬边界：其一，对于 `memory` 向下缩容，如果进程当前工作集已经高于目标上限，强行缩减 `memory.max` 会立刻触发组内 OOM，同时像 JVM（`-Xmx`）或 Go（`GOMEMLIMIT`）进程在启动时已经读死了内存边界，因此生产环境里对内存保留 `RestartContainer` 往往更稳妥；其二，原生原地调整目前不支持在运行时改变 Pod 的 QoS 分类（例如无法通过原地调整把一只 `Burstable` Pod 强行变成 `Guaranteed`），而且如果节点剩余空间不够原地扩容，状态会停留在 `PodResizePending`（原因 `Deferred` 或 `Infeasible`），此时 VPA 的 `InPlaceOrRecreate` 才会按需退回到受 PDB 约束的驱逐重建路径。

## Cluster Autoscaler 节点级弹性：模拟调度扩容与空节点缩容边界

现在我们把三层弹性的最后一块拼图补齐：当流量暴涨，HPA 把副本数从 10 个一口气扩到了 40 个，或者 VPA 原地调大了单个大内存 Pod 的申请量，可现有工作节点的 `Allocatable` 空间已经被完全塞满了，多出来的 20 个新 Pod 全部卡在了 `Pending` 状态上。

这时候，就轮到节点级弹性伸缩器 Cluster Autoscaler（CA）登场了。

和初学者直觉中「节点 CPU 平均利用率超过 80% 就加一台机器」完全不同，**Cluster Autoscaler 只凭资源不足的 `Pending` Pod 触发扩容，决策引擎则是内置调度器的模拟调度。** 它在扩容时压根不看任何节点的实时 CPU/内存监控利用率，只靠复制集群真实调度约束在内存里推演新节点能否装下待调度 Pod。

为什么要设计成这样，而不用监控百分比来扩容呢？举个例子你就明白了。假设集群里 10 台节点，每台都因为跑满了小 Pod 而只剩 1 核闲置（调度分配率 90% 但实时 CPU 利用率只有 25%）；此时进来一个需要 4 核 `requests` 的 Pod，监控利用率才 25%，如果靠利用率触发扩容，这个 Pod 到天荒地老都起不来。反过来，就算集群总体剩了 20 核，如果这个 Pod 声明了特定的 `nodeAffinity` 要去 GPU 节点池，CA 也绝不能瞎加一台普通 CPU 节点充数。

因此，CA 默认每隔 10 秒（`--scan-interval`）扫描一次集群里的 `Pending` Pod，过滤出因为资源不足而 `FailedScheduling` 的目标，然后拿出集群里每个云厂商节点池（Node Group / ASG）的虚拟模板节点，在内存里完整复刻 `kube-scheduler` 的所有 `Filter` 规则（包含资源、Taint、Affinity、TopologySpread、maxPods 上限等）跑一遍模拟调度：只有当某个节点组加出一台新虚拟节点后真能把这批 Pending Pod 装进去，CA 才会通过 `--expander` 策略（例如选扩容后碎片浪费最少的 `least-waste`、按权重/顺序挑廉价 Spot 池的 `priority`、或一次装最多 Pod 的 `most-pods`）挑出最合适的一个节点组，调用云厂商 API 扩容机器。

**从 HPA 触发扩容到新节点 Pod 真正接进流量，往往必须跨过四道耗时台阶，总窗口通常超过 3 到 5 分钟。** 这四道必须算进 SLA 账本的时间台阶依次是：云主机虚拟机创建交付（30 秒到 2 分钟）→ `kubelet` 启动并向 API Server 完成节点注册、Lease 续约与 CNI 网络就绪（15 到 60 秒）→ 调度器感知新节点并把 Pending Pod 绑定过去 → 新节点本地没有任何镜像缓存，拉取上 GB 业务镜像并跑通 `startupProbe` 与 `readinessProbe`（1 到 3 分钟）。

四步叠加下来，从 HPA 发起扩容到第一台新节点上的新 Pod 真正接进流量，往往要耗时 3 到 5 分钟以上。为了扛住秒级突发尖峰，生产上常见的一种高阶技巧是部署一组低优先级占位 Pod（Pause Overprovisioning）：用低于默认业务优先级的 `PriorityClass` 和极简 `pause` 镜像提前占住几台节点的容量，平时不干活却让 CA 提前买好热备机器。

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: overprovisioning-buffer
value: -10
globalDefault: false
description: "低优先级容量占位缓冲"
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: cluster-capacity-buffer
  namespace: kube-system
spec:
  replicas: 4
  selector:
    matchLabels:
      app: capacity-buffer
  template:
    metadata:
      labels:
        app: capacity-buffer
    spec:
      priorityClassName: overprovisioning-buffer
      terminationGracePeriodSeconds: 0
      containers:
      - name: pause
        image: registry.k8s.io/pause:3.10
        resources:
          requests:
            cpu: "2"
            memory: "8Gi"
```

注意看上面配置里的两处关键设计：`value: -10` 确保它在所有默认优先级为 `0` 的业务 Pod 面前永远处于最底端，而 `terminationGracePeriodSeconds: 0` 则确保一旦突发流量触发 HPA 扩出新 Pod 且现有空间不足时，调度器能在一秒钟之内强行抢占并消灭占位 Pod、让真实业务 Pod 瞬间补位上线；而此时被挤掉的占位 Pod 会转入 `Pending` 状态，正好悄无声息地触发 CA 在后台从容买入下一台热备机器。

扩容搞定了，CA 真正考验工程功力的反而是缩容（Scale-Down）——一台机器如果因为低负载要下线回收，不仅要算资源利用率，更要确保上面跑着的在线业务一个都不丢。

CA 默认每轮检查会盯住所有满足利用率门槛的工作节点：**节点缩容判定看的依然是运行中 Pod 的 `requests` 之和占 `Allocatable` 的比例，而不是实时监控利用率。** 如果某台节点上所有运行中 Pod 的 `requests` 之和低于节点 `Allocatable` 的 50%（`--scale-down-utilization-threshold=0.5`），并且持续保持这种低负载状态超过 10 分钟（`--scale-down-unneeded-time=10m`，刚扩容出来的新节点还要过额外的 `--scale-down-delay-after-add=10m` 冷却期），CA 才会把它列入候选下线名单，紧接着做一次模拟腾挪检查：确认把这台节点上的所有非 DaemonSet Pod 挪到其他现有节点上时全部能通过调度器 `Filter`。

如果模拟腾挪通过，CA 先给节点打上 `ToBeDeletedByClusterAutoscaler` Taint（防止缩容期间调度器又往上面放新 Pod），随后通过标准 `Eviction` API 逐个驱逐上面的业务 Pod，等全部优雅退出（受 `--max-graceful-termination-sec=600` 最长等待上限约束）后再调用云平台接口销毁虚拟机。

但在真实运维现场，运维人员最常遇到的抱怨却是「节点利用率都跌到 10% 了，CA 连续半天就是缩不掉这台机器」。其实每次 CA 放弃缩容都会在节点和 ConfigMap 状态里留下明确证词，你可以直接查看 `cluster-autoscaler-status` 里记录的跳过原因：

```bash
$ kubectl get cm cluster-autoscaler-status -n kube-system -o yaml | grep -A 8 "ScaleDown:"
    scaleDown:
      status: NoCandidates
      candidates:
      - nodeName: worker-08
        reason: pod prod/redis-cache-0 has local storage (not safe to evict)
      - nodeName: worker-09
        reason: pod kube-system/coredns-5d78c9-v9k2x blocks scale-down (non-DaemonSet)
```

上面这段状态输出几乎完美还原了线上最常见的两类「缩不掉」僵局，把它们连同其他限制条件合在一起，正好构成 CA 为了保命设下的四条缩容硬边界：

- 边界一：PodDisruptionBudget 拦截返回 `429`。节点上哪怕只剩 1 个受 PDB 保护的副本，如果当前集群里健康副本正好踩在 `minAvailable` 底线上，CA 发起 `Eviction` 被拒绝后就会立刻放弃本轮缩容并回滚节点状态，直到其他地方恢复出可用额度。
- 边界二：挂载了本地存储或 `emptyDir` 卷。由于 `--skip-nodes-with-local-storage` 默认值为 `true`，只要节点上跑着带 `local` PV、`hostPath` 甚至未加安全豁免注解的普通 `emptyDir` Pod，CA 会认为一旦删掉这台机器本地临时数据就彻底丢了，直接跳过该节点。对于确定不需要保留本地缓存的无状态 Pod，只有显式打上 `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` 注解才能放行。
- 边界三：`kube-system` 命名空间里的非 DaemonSet 系统组件。比如 CoreDNS、Metrics Server 或者某个 Ingress Controller 副本恰好调度在了这台工作节点上，只要节点上存在非 DaemonSet 托管且没有 `safe-to-evict: "true"` 注解的 `kube-system` Pod（`--skip-nodes-with-system-pods` 默认 `true`），CA 出于防断网和防控制面震荡的保守策略，绝对不会碰这台节点。
- 边界四：没有上层控制器托管的裸 Pod 与安全熔断阀。如果节点上躺着一个运维手工 `kubectl run` 出来的裸 Pod（无 ReplicaSet/StatefulSet 等 OwnerReference），驱逐它就等于永久杀死这个服务，CA 默认禁止缩掉所在节点；此外，如果集群当前处于不可用状态节点超过 3 台（`--ok-total-unready-count`）或比例超过 45%（`--max-total-unready-percentage`），CA 会全局熔断所有扩缩容操作，防止在机房网络抖动时误删大批节点造成雪崩。

为了让你在实际架构评审时能把三层弹性机制的参数、信号源与失效边界装进同一张全局坐标里，我整理了下面这张横向对照表，并把它们串联成端到端协作图。

| 维度 | HPA（`autoscaling/v2`） | VPA（垂直伸缩） | Cluster Autoscaler（节点伸缩） |
| :--- | :--- | :--- | :--- |
| 伸缩对象与接口 | 工作负载副本数（改写 `/scale` 子资源） | 单 Pod `requests` / `limits`（Webhook 注入、`/resize` 或驱逐重建） | 云节点池 / 节点数量（调云 API 增减机器，驱逐走 `Eviction`） |
| 决策核心信号 | 资源利用率、Pods/Object 自定义指标、外部队列指标 | 历史多日 CPU/内存用量分位数（如 P90） | 因资源不足导致的 `Pending` Pod（扩容）；`requests/Allocatable < 50%`（缩容） |
| 响应时间尺度 | 秒级至分钟级（默认 15s 轮询，受指标滞后与冷启动影响） | 天级统计收敛；原地调整秒级生效，`Recreate` 需重建窗口 | 分钟级（10s 扫描，虚拟机交付 + 注册 + 拉镜像通常 3–5 分钟） |
| 与 PDB 的交互 | 不受 PDB 保护（直接通过 ReplicaSet 删 Pod） | `Recreate` 模式走 `Eviction` 受 PDB 保护；`Off`/`Initial` 无关 | 缩容驱逐走 `Eviction` 严格受 PDB 保护 |
| 主要协同风险 | 与 VPA 共用 CPU 分母引发震荡；扩超节点容量导致大面积 `Pending` | 频繁 `Recreate` 破坏缓存；内存原地缩容触发 OOM | 被 `kube-system`、未加注解的 `emptyDir`、裸 Pod 或 PDB 死锁卡住无法缩容 |

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    TRAFFIC["1. 业务突发 QPS 上升"] --> HPA["2. HPA（15s 控制环）<br/>按比例公式计算并突破 behavior 扩容策略<br/>写入 Deployment /scale 增加副本"]
    VPA["VPA（低频基准校准）<br/>Off 模式输出建议 或 InPlaceOrRecreate<br/>（与 HPA 指标正交，避免修改同一分母）"] -.->|"调整单副本 requests 基准"| SCH["3. kube-scheduler 尝试调度新副本<br/>按 requests 与 node Allocatable 记账"]
    HPA --> SCH
    SCH -->|"节点余量充足"| RUN["Pod 启动并经过 readinessProbe 接流量"]
    SCH -->|"节点已满，Pod Pending<br/>Insufficient cpu / memory"| CA_UP["4. Cluster Autoscaler（10s 扫描）<br/>用虚拟节点模版跑模拟调度"]
    CA_UP -->|"模拟成功，expander 选组"| VM["调用云 API 扩容机器<br/>VM 交付 -> kubelet Ready -> CNI -> 拉镜像"]
    VM --> SCH
    RUN -->|"流量回落过 5m 稳定窗口"| HPA_DOWN["5. HPA 平稳缩减副本数<br/>节点 requests 占用跌破 50% 且持续 10m"]
    HPA_DOWN --> CA_DOWN["6. CA 模拟腾挪校验通过<br/>cordon + 走 Eviction API（严格受 PDB 保护）<br/>确认无 local storage/system-pod 阻挡后下线节点"]

    classDef trig fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef pod fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef node fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class TRAFFIC,VPA trig
    class HPA,SCH,HPA_DOWN pod
    class CA_UP,VM,CA_DOWN node
    class RUN ok
```

图 5 HPA、VPA 与 Cluster Autoscaler 从流量脉冲到节点扩缩容与 PDB 安全回收的三层协同链条

从上图中不难看出，Kubernetes 的三层弹性伸缩实际上是在不同时间尺度上分工接力：HPA 用数十秒的速度横向接住并发流量波峰，VPA 以天或小时为周期把单副本资源基线校准到贴近实测（或用 KEP-1287 原地稳妥微调），而当整池 `Allocatable` 账本见底时，由 Cluster Autoscaler 基于调度器语义精准扩容机器，并在潮水退去后顶着 PDB、本地盘和系统组件的保护门禁安全收回闲置节点。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 的资源模型、QoS 与节点压力驱逐排序、PDB 中断预算边界，以及 HPA、VPA 与 Cluster Autoscaler 三层弹性伸缩的协同原理。

回顾整篇的推演主线，你会发现所有看似琐碎的 YAML 字段和调参规律，其实都建立在几条极其坚硬的物理与控制论原则之上：

- CPU 是可压缩资源，错配 `limits.cpu` 换来的是 Cgroups `cpu.max` 周期性冻结导致的低使用率高尾延迟；内存和临时存储是不可压缩资源，超过 `limits.memory` 会当场触发容器组内 `OOMKilled`，而节点整体可用内存跌破阈值时，`kubelet` 会先按「实际用量超 `requests`」与 QoS 等级（`BestEffort` → `Burstable` → `Guaranteed`）实施优雅或强行驱逐，内核再以 `oom_score_adj` 做最后防线；
- `PodDisruptionBudget` 守护的是调用 `Eviction` 子资源的自愿中断（`drain` 维护与 CA 缩容），既拦截不了节点宕机或内存驱逐，也拦截不了 HPA 对 `/scale` 的直接缩容；
- 三层弹性协同的关键在于避开「同一控制信号耦合」与「错误模拟」：HPA 依赖 `behavior` 稳定窗口与死区抵消指标和冷启动的相位滞后，与 VPA 并存时必须拆开控制指标或启用 KEP-1287 原地扩缩容，而 Cluster Autoscaler 则放弃利用率猜测、坚持用调度器模拟演算来做节点扩缩决断。

不过，无论是计算 Pod 的 `requests` 之和、评估多维度亲和性与 `PodDisruptionBudget` 违规代价，还是在 Cluster Autoscaler 里做虚拟节点模拟调度，它们最终都要交到同一位核心大脑手上裁决。在下一篇 [[云原生/Kubernetes核心原理与架构/19 默认调度器与高级调度——Scheduling Framework、亲和性、抢占与 DRA 动态资源分配|默认调度器与高级调度]] 中，我们就一起钻进 `kube-scheduler` 内部，拆解它的三队列调度流水线、Scheduling Framework 全扩展点、抢占提名与现代 DRA 动态资源分配架构。

## 参考资料

1. Kubernetes Official Documentation, *Resource Management for Pods and Containers*: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/
2. Kubernetes Official Documentation, *Pod Quality of Service Classes* & *Node-pressure Eviction*: https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/
3. Kubernetes Official Documentation, *Specifying a Disruption Budget for your Application (PDB)*: https://kubernetes.io/docs/tasks/run-application/configure-pdb/
4. Kubernetes Official Documentation, *Horizontal Pod Autoscaling (Algorithm & Behavior)*: https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/
5. Kubernetes Autoscaler Repository, *Vertical Pod Autoscaler (VPA)* & *Cluster Autoscaler FAQ*: https://github.com/kubernetes/autoscaler
6. Kubernetes Enhancement Proposal KEP-1287, *In-Place Update of Pod Resources*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/1287-in-place-update-pod-resources
7. Kubernetes Source Code, `pkg/kubelet/qos/`, `pkg/kubelet/eviction/` & `pkg/controller/podautoscaler/`: https://github.com/kubernetes/kubernetes
