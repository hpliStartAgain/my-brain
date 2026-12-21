---
title: "20 kubelet 节点深潜与软多租户边界——SyncLoop、PLEG、拓扑管理器与集群隔离治理"
date: 2026-12-16
tags: [Kubernetes, 云原生, 安全, 故障排查]
keywords: [kubelet, syncLoop, admitPod, PodWorker, PLEG, KEP-3386, livenessProbe, readinessProbe, CPU Manager, Memory Manager, Topology Manager, Soft Multi-Tenancy, PSA, NetworkPolicy, RuntimeClass, 多租户]
aliases: [kubelet节点深潜与软多租户边界, kubelet与Topology Manager, Kubernetes软多租户]
---

# 20 kubelet 节点深潜与软多租户边界——SyncLoop、PLEG、拓扑管理器与集群隔离治理

**摘要：**

当 `kube-scheduler` 把目标节点写进 `Pod.spec.nodeName` 后，真正的容器落地与节点生死大权才刚刚移交给宿主机上的 `kubelet`。本文沿着「`syncLoop` 与 `admitPod` 节点入口 → `PLEG` 与三类探针雪崩防线 → `CPU`/`Memory`/`Topology Manager` NUMA 同域协同 → 软多租户四条穿透路径与防御矩阵 → `RuntimeClass` 沙箱与独立集群转进判据」这条因果链，为你彻底讲透 Kubernetes 数据平面的最后一块基石。文章先拆解 `syncLoop` 四路输入信号、`admitPod` 节点准入拒收直接置为 `Failed` 终态并制造 `UnexpectedAdmissionError` 控制器重建风暴的机理，以及 `PodWorker` 按唯一 Pod UID 串行折叠重复状态更新与轻量节点租约心跳、全量状态上报的双向分工；接着还原 `PLEG` 定期全量 Relist 为何会在容器运行时卡死或系统盘拥堵时触发 `PLEG is not healthy` 节点失联、社区如何借力事件流式 `Evented PLEG` 减负，并给出三类健康探针的最坏判定公式、独立端口隔离与同步重启雪崩防线；随后剖析拓扑管理器如何协调独占绑核、静态内存页与外设管理器汇集位掩码实现单 NUMA 节点全资源共置，讲透容器与 Pod 作用域差异及状态检查点迁移避坑；最后直面「为什么原生系统只有软多租户」这一架构拷问，拆解控制面共享、宿主机内核、平坦网络与核心服务噪音四条穿透路径，划清声明式六件套防御边界及向沙箱容器、`vCluster` 和独立物理集群转进的工程判据。

## syncLoop、admitPod 与 PodWorker：kubelet 如何把声明式指令落到节点

今天我和你分享的主题是：工作节点中枢 `kubelet` 的内部运行机制、精细化 NUMA 拓扑治理，以及为什么说 Kubernetes 原生只提供软多租户（Soft Multi-Tenancy）隔离边界。

在上一篇 [[云原生/Kubernetes核心原理与架构/19 默认调度器与高级调度——Scheduling Framework、亲和性、抢占与 DRA 动态资源分配|默认调度器与高级调度]] 中，我为你拆解了 `kube-scheduler` 如何历经重重插件筛选与打分，最终通过 `pods/binding` 把 `spec.nodeName` 写进 `etcd`。

从那一刻起，控制平面就交出了接力棒，接下来真正负责把一堆冷冰冰的 JSON 变成宿主机上活生生的网络命名空间、挂载卷和容器进程的，正是一直守护在每台服务器上的节点代理 `kubelet`。

要看清 `kubelet` 在节点内部到底是怎么运转的，我们首先得纠正一个非常普遍的直觉误解：很多人以为 `kubelet` 只是一个被动接收 API Server 命令的 HTTP 服务端，控制面发个 `CreatePod` 指令它就执行一次。

恰恰相反，**`kubelet` 自己就是一台水平触发本地状态机引擎，它的主循环 `syncLoop` 从四路通道汇聚变更信号并拉平 Pod 期望状态。**

如果你翻开 Kubernetes 源码树里的 `pkg/kubelet/kubelet.go`，会看到 `syncLoopIteration` 在一个无限循环里通过 Go 的 `select` 语句同时监听四条主信号输入通道（外加探针管理器驱动的状态更新通道）：

- `configCh`（Pod 配置通道）：把控制面 `apiserver` 的 List-Watch 流、宿主机本地 `/etc/kubernetes/manifests/` 目录下的 Static Pod 文件监听流，以及节点本地调试 HTTP 端点这三条配置源头，统一汇聚成一条 Pod 增删改事件流。
- `plegCh`（Pod 生命周期事件通道）：接收来自内部 `PLEG` 模块的容器状态变更事件（比如某个业务容器刚刚因为退出码 `1` 崩溃，或者沙箱意外退出）。
- `syncCh`（全量定期对账定时器，默认每 `1` 分钟触发一次）：哪怕没有任何外部事件或容器崩溃，到点后依然强制把节点上的全部 Pod 过一遍对账，防止遗漏任何边缘通知。
- `housekeepingCh`（清理维护定时器，默认每 `10` 秒触发一次）：驱动 `kubelet` 定期执行容器垃圾回收、孤儿 Pod 卷目录清理与磁盘余量检查。

四路信号汇进 `syncLoop` 之后，并不是直接调用 `containerd` 创建容器，而是必须先撞过一道极容易在现场制造谜案的节点门禁——`admitPod`（节点入场校验）。

为什么调度器明明已经跑过一遍 `Filter` 把 Pod 绑到这台节点了，`kubelet` 偏偏还要自己再验一次呢？原因就在于我们在上一篇提到的「乐观并发与视图延迟」：从调度器基于缓存快照拍板选中这台节点、到节点 `kubelet` Watch 到这个 Pod 对象之间，可能相隔了几百毫秒甚至几秒钟。在这段时间窗口里，节点上另一个 `Burstable` 容器可能突然吃光了剩余内存触发 `MemoryPressure`，或者有本地 Static Pod 刚占满了可用端口和 NUMA 资源，调度器缓存还没来得及同步这些最新变化。

一旦 `admitPod` 核对节点当前实时状态发现放不下（比如内存压力、磁盘压力、PID 超限、主机端口冲突或者待会儿要讲的 `TopologyAffinityError`），`kubelet` 会毫不客气地拒收这只 Pod。

**被 `admitPod` 拒收的 Pod 绝对不会退回 `Pending` 状态等待重调度，而是直接被 `kubelet` 写死成终态 `Failed` 并标记为 `UnexpectedAdmissionError`。**

```bash
$ kubectl get pods -n prod | grep UnexpectedAdmissionError
NAME                         READY   STATUS                     RESTARTS   AGE
report-worker-6f8b9c-2x4k1   0/1     UnexpectedAdmissionError   0          4s
report-worker-6f8b9c-8m9n2   0/1     UnexpectedAdmissionError   0          2s
report-worker-6f8b9c-9q1p5   0/1     UnexpectedAdmissionError   0          1s
```

请看清上面输出里那一串年龄只有 1 到 4 秒的 `Failed` Pod——这正是线上非常险恶的「`UnexpectedAdmissionError` 控制器雪崩」现场：当 Deployment 或 ReplicaSet 控制器发现自己名下的 Pod 变成了 `Failed` 终态，它会立刻再建一只全新 UID 的 Pod 试图补足副本数；结果调度器手里滞后的缓存（或者某类仅在节点侧可见的拓扑约束）又把它分到同一台节点上，`kubelet` 再次一脚踢回 `UnexpectedAdmissionError`，短短几分钟就能在集群里刷出几千只尸体 Pod 甚至把 `etcd` 写满。排查时只要看到 `UnexpectedAdmissionError`，第一反应绝对不是看容器日志（容器根本没建出来），而是立即 `kubectl describe pod` 读 `Message` 里的节点拒绝原文并排查节点容量与状态。

当 Pod 顺利通过 `admitPod` 入场校验之后，`kubelet` 并不会用几条全局大线程去混着同步所有 Pod，而是为每一个唯一的 Pod UID 分配一个独立的 `PodWorker` 协程队列。

`PodWorker` 的并发模型非常干净：**跨 Pod 完全并发执行，同一 Pod 内部严格按 UID 串行更新并做状态折叠（Coalescing）。**

这是什么意思呢？打个比方，假如某个挂载慢存储卷的 Pod A 卡在 `VolumeManager` 挂载阶段耗时 3 分钟，它只会堵住 Pod A 自己的 `PodWorker`，节点上其他几十个 Pod 的启停与探活完全不受半点影响；而如果在 Pod A 的这一次同步还没结束前，管理员又连续两次 `kubectl apply` 修改了它的探针和注解参数，`PodWorker` 不会笨拙地排队执行三次同步，而是把中间态直接折叠丢弃，等当前这轮执行完毕后再直接读取 `PodManager` 里最新版本的期望对象补跑一轮。

接下来，在每次 `PodWorker` 唤醒执行核心函数 `SyncPod`（位于源码 `pkg/kubelet/kubelet_pods.go`）时，它会严格按照「算差值 → 准备目录与秘密数据 → 挂卷 → 判定沙箱 → 配网 → 拉镜像 → 启容器」的顺序推进，下面这张架构图把从四路入口到 CRI 执行的完整节点控制流清晰串了起来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph SRC["configCh 三路配置汇流"]
        API["apiserver List-Watch"] --> CFG["configCh"]
        FILE["manifests 静态 Pod 文件"] --> CFG
        HTTP["本地 HTTP 端点"] --> CFG
    end

    CFG --> LOOP["kubelet syncLoop 主循环"]
    PLEG["plegCh (容器生命周期事件)"] --> LOOP
    SYNC["syncCh (1m 全量对账)"] --> LOOP
    HK["housekeepingCh (10s 垃圾清理)"] --> LOOP

    LOOP --> ADMIT{"admitPod 入场校验<br/>内存/磁盘压力、端口、Topology"}
    ADMIT -->|"拒收"| FAIL["直接置 phase=Failed<br/>reason=UnexpectedAdmissionError<br/>(注意：不回 Pending，易引发 RS 重建风暴)"]
    ADMIT -->|"通过"| WORKER["PodWorker (按 Pod UID 串行 + 状态折叠)"]
    WORKER --> SYNCPOD["SyncPod: computePodActions 算差值"]
    SYNCPOD --> VOL["准备数据目录 + VolumeManager WaitForAttachAndMount"]
    VOL --> SBX{"podSandboxChanged?<br/>pause 与 IP 是否有效"}
    SBX -->|"需要新建或重建"| CRI_SBX["CRI RunPodSandbox + CNI ADD"]
    SBX -->|"复用现有沙箱"| CRI_CNT
    CRI_SBX --> CRI_CNT["CRI PullImage -> CreateContainer -> StartContainer"]
    CRI_CNT --> STATUS["StatusManager 异步批量 PATCH 回报状态"]

    classDef src fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef core fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class API,FILE,HTTP,CFG,PLEG,SYNC,HK src
    class LOOP,WORKER,SYNCPOD,VOL,SBX core
    class ADMIT warn
    class FAIL bad
    class CRI_SBX,CRI_CNT,STATUS ok
```

图 1 `kubelet` `syncLoop` 四路信号、`admitPod` 入场拒收与 `PodWorker` 按 UID 串行执行流

从上图中不难看出，`SyncPod` 每次重跑的第一步都是调用 `computePodActions` 对比「期望 Pod 定义」与「容器运行时真实回报的 `PodStatus`」，并且优先检查 `podSandboxChanged`。如果发现 `pause` 沙箱不存在、不健康或者非 `hostNetwork` Pod 丢失了 IP，`kubelet` 会先彻底杀光旧业务容器，重跑 `RunPodSandbox` 建好新的网络命名空间并重跑所有普通 `initContainers`（这也是为什么千万不能把非幂等脚本放进 `initContainers` 里）。而在正常容器重启时只要沙箱健在，`kubelet` 就会保留 `pause` 沙箱与 Pod IP，只精确重建挂掉的那一个业务容器。

日常在宿主机上追查某只 Pod 到底卡在 `SyncPod` 的哪一步时，直接靠 Pod 名字去 `grep` 日志往往会被同名重建的旧日志干扰，最稳的排障姿势永远是先取出精确 UID 再去检索 `kubelet` 日志并配合 `crictl` 交叉核验：

```bash
$ POD_UID=$(kubectl get pod payment-api-7f8c -n prod -o jsonpath='{.metadata.uid}')
$ journalctl -u kubelet --since "10 minutes ago" | grep "${POD_UID:0:8}"
Dec 16 14:18:22 worker-04 kubelet[1942]: E1216 14:18:22.104912    1942 pod_workers.go:1298] "Error syncing pod, skipping" err="failed to \"CreatePodSandbox\" for \"payment-api-7f8c_prod(9a4e12b8...)\" with CreatePodSandboxError: \"Failed to create sandbox for pod: rpc error: code = Unknown desc = failed to setup network for sandbox: plugin type=\\\"calico\\\" failed (add): no IP addresses available in range\"" pod="prod/payment-api-7f8c"

$ crictl pods --name payment-api-7f8c
POD ID              CREATED             STATE               NAME                NAMESPACE           ATTEMPT
3e8a109c41f2d       8 minutes ago       NotReady            payment-api-7f8c    prod                4
```

上面这两段输出展示了运行时现场的交叉排查方法：`journalctl` 里明确指出了失败卡在 `CreatePodSandboxError` 调用 Calico CNI `ADD` 分配 IP 耗尽这一环，而 `crictl pods` 里的 `STATE: NotReady` 与 `ATTEMPT: 4` 则印证了沙箱在宿主机上已经连续拉起了四次且全部残留着。

除了驱动单个 Pod 落地之外，`kubelet` 还肩负着定期向控制面汇报节点存活状态的职责，并且专门把「轻量租约心跳」和「全量状态快照」拆成了两条频率完全不同的通道：由节点上的 `NodeLease` 控制器每隔 `10` 秒向 `kube-node-lease` 命名空间续约一次极轻量的 `Lease` 对象（只改时间戳字段，写放大极小），而包含全量容量、镜像列表与 Conditions 的完整 `Node.status` 则仅在状态发生变化或每隔 `5` 分钟通过 `StatusManager` 上报一次。控制面里的 `NodeController` 默认以 `--node-monitor-grace-period=40s` 作为宽限底线，一旦某个节点连续 40 秒未续约 `Lease`，控制面就会先将 `Ready` 条件改为 `Unknown` 并自动打上 `node.kubernetes.io/unreachable:NoExecute` 污点（默认容忍 `300` 秒后触发驱逐）。

这里还有一个在排查控制面组件（例如 `kube-apiserver`、`etcd`）本身异常时必须认清的 `configCh` 机制：节点上 `/etc/kubernetes/manifests/` 目录里的静态 Pod 根本不经过调度器，而是由 `kubelet` 通过 `inotify` 本地文件监听直接放进 `configCh` 拉起的，随后 `kubelet` 会顺手向 API Server 注册一个只读的镜像 Pod（Mirror Pod）供管理员通过 `kubectl get pods` 观测。这也就解释了为什么当你尝试 `kubectl delete pod kube-apiserver-master01 -n kube-system` 时，控制面里立刻会再生出一模一样的新镜像对象——因为真正的声明源头在节点本地的清单文件，要下线静态 Pod 只能去宿主机上移走对应的 YAML 文件。

```bash
$ kubectl get lease -n kube-node-lease worker-04
NAME        HOLDER      AGE   RENEWTIME
worker-04   worker-04   42d   2026-12-16T06:21:14Z
$ kubectl get pod -n kube-system kube-apiserver-control-01 -o jsonpath='{.metadata.annotations.kubernetes\.io/config\.source}{"\n"}'
file
```

从上面的 `RENEWTIME` 和 `config.source: file` 注解就能直接确认两件事：节点级租约心跳仍然以 10 秒节奏刷新，而控制面静态组件由本地文件源直接托管。与此同时，刚才在 `crictl pods` 里看到的那些 `NotReady` 残留沙箱不仅浪费 IPAM 地址池，一旦在节点上越积越多，还会直接拖垮我们下一节马上要深挖的核心守护模块——`PLEG`。

## PLEG 与运行时健康探测：PLEG is not healthy 与探针雪崩的因果链

理解了 `syncLoop` 如何驱动 Pod 同步，紧接着一个问题就会浮出来：`kubelet` 并不会在容器主进程崩溃时去截获 Linux 内核信号，那它是怎么在容器突然退出或被 OOM 杀死后的 1 秒钟之内就收到消息、并通过 `plegCh` 触发重启的呢？

负责充当 `kubelet` 与底层容器运行时之间「状态雷达」的组件，就是 PLEG（Pod Lifecycle Event Generator，Pod 生命周期事件生成器）。

在传统通用的 `GenericPLEG` 实现里，它走的是一套极其简单粗暴、却也藏着隐患的定期拉取对比（Relist）模式：默认每隔 `1` 秒钟，`PLEG` 唤醒一次 `relist()` 函数，通过 CRI gRPC 接口向 `containerd` 发起全量 `ListPodSandbox` 与 `ListContainers` 请求，把节点上当前全部沙箱和容器的运行状态拉回来拼成一份新快照 `pods`，再逐一与自己内存里上一秒保存的旧 `podRecords` 对比。

只要发现某个容器的状态发生了跃迁（比如从 `Running` 变成了 `Exited`，或者新出现了某个容器 ID），`PLEG` 就会立刻生成对应的 `PodLifecycleEvent`（如 `ContainerDied`、`ContainerStarted`、`SandboxChanged`），塞进 `plegCh` 管道唤醒 `syncLoop` 对这只 Pod 重新对账。

不过，正如你在系统设计里见过无数次的规律一样，这种「每 1 秒全量拉取一次」的轮询模式在遇到两种极端工况时会迅速反噬整个节点：

第一种工况叫「两次轮询之间的隐身闪断」，如果容器重启极快，在两次 1 秒轮询间隔内刚退出又被外部拉起，轮询可能漏抓事件。第二种工况则致命得多，那就是全集群运维最忌惮的节点级告警——`PLEG is not healthy`。

`kubelet` 的健康检查器一直在后台盯着 `PLEG` 上一次成功完成 `relist()` 的时间戳。**一旦单次全量 `ListContainers` 耗时暴涨并让 `relist` 超过 `3` 分钟硬阈值，节点就会因为 `PLEG is not healthy` 被标记为 `NotReady`。** 具体来说，当容器运行时卡死、节点磁盘 I/O 塌陷或者单机堆积了成百上千个 `NotReady` 残留沙箱时，`relist` 在规定时间内迟迟无法返回，`kubelet` 就会立刻向 API Server 汇报 `Node.status.conditions` 为 `Ready=False`（reason 为 `KubeletNotReady`，message 写明 `PLEG is not healthy: pleg was last seen active 3m0s ago; threshold is 3m0s`）。

最让人在故障现场困惑的是，`PLEG` 报不健康引发节点 `NotReady` 之后，节点上会出现一种极其诡异的「分裂假象」：如果你 SSH 登录到这台节点执行 `crictl ps`（或者观察业务监控面板），可能会发现上面跑着的业务容器其实还在正常响应请求（因为容器进程归 `containerd-shim` 和内核托管，`kubelet` 卡住根本不影响已存活的业务进程）。

但千万不要被这种假象麻痹。由于 `PLEG` 和 `syncLoop` 已经停摆，节点上正在发生三件极其危险的连锁反应：首先，调度器看到节点打上 `not-ready` 污点，立刻停止向它分配新 Pod；其次，哪怕这台节点上某个业务进程已经死锁导致 `readinessProbe` 失败，`kubelet` 却再也算不出最新状态写回 API Server，导致网关依然往这台僵尸副本里持续打流量；最后，一旦超出控制面 `tolerationSeconds`（默认 `300` 秒）宽限期，NodeController 就会把整台节点上的所有 Pod 强制删除并在其他节点重建，原本只是一次 `containerd` 卡顿，最终演变成了有状态服务失去本地卷甚至全集群容量踩踏的大故障。

正因为轮询模型在大规模密度节点上天生存在 `ListContainers` 性能放大和 3 分钟卡死隐患，Kubernetes 社区从 v1.26 起推出了 KEP-3386（Evented PLEG）：让 `containerd` 主动沿着 CRI 的 `GetContainerEvents` gRPC 长连接流把容器启停事件实时推送给 `kubelet`，从而把原本每 1 秒一次的重型全量 `GenericPLEG` 轮询拉长成每 `5` 分钟一次的保底对账（一旦事件流断链则自动退回 1 秒轮询模式）。不过在生产排障现场，只要看到节点触发 `PLEG is not healthy`，第一原则依然是先查运行底座再动进程，不要一上来就盲目重启 `kubelet` 掩盖现场：

```bash
$ time crictl ps -a >/dev/null
real    0m14.821s
$ crictl pods --state NotReady | wc -l
842
$ iostat -xz 1 2 | awk 'NR==1 || /nvme|sda/'
Device            r/s     w/s   rkB/s   wkB/s  await  %util
nvme0n1         18.00  4210.00  256.0  98420.0 185.40 100.00
```

上面三行现场检测非常直观地拆解出了两类常见元凶：如果 `time crictl ps -a` 直接卡住十几秒甚至超时，而同时 `crictl pods --state NotReady` 数量高达几百上千个，或者 `iostat` 显示系统盘 `await` 飙升到百毫秒、`%util` 打满 `100%`，那病根就在 `containerd` 元数据锁、大量残留沙箱或宿主磁盘 I/O 塌陷（只有确认运行时返回毫秒级且磁盘 `%util` 健康时，才应重启 `kubelet`，因为重启 `kubelet` 不会杀掉运行中容器，而直接重启 `containerd` 若未启用 `live-restore` 则会打断业务连接）。

说完了节点对容器生命周期的宏观感知，我们把镜头再推进一层，看看直接决定每个应用进程「何时能接流量、何时必须重启」的精细化裁判——三种健康探针（`startupProbe`、`livenessProbe`、`readinessProbe`）。

很多工程师习惯把这三者统称为「健康检查」，甚至随便复制一段探针配置同时贴给三个字段。其实在 `kubelet` 的 `ProbeManager` 里，它们是三份判决对象、执行时机与惩罚代价完全不同的「司法裁决书」：

- `startupProbe` 回答「这个慢启动进程出生完成了没有」：在容器启动初期，只有 `startupProbe` 独占执行权，`livenessProbe` 和 `readinessProbe` 全部被强行挂起静默。只要 `startupProbe` 首次返回成功一次，它就会永久自我禁用交出控制权；相反，如果耗尽整个启动窗口依然没成功，则触发杀容器重启，从而彻底替代了早年靠死猜 `initialDelaySeconds` 硬扛 JVM 预热或大模型加载的老办法。
- `livenessProbe` 回答「这个进程是不是已经陷入内部死锁、不杀掉重启就再也好不了」：它针对的是「进程还活着没退出（不触发退出码），但内部主循环卡死、线程死锁或频繁 Full GC 假死」的僵局。一旦连续失败达到阈值，`kubelet` 会果断向容器发送终止信号并按 `restartPolicy` 重启它。
- `readinessProbe` 回答「这个容器当前是否准备好接收外部新流量」：它不杀任何进程，失败后唯一做的动作是把容器的 `ready` 状态置为 `false`，进而推动 `EndpointSlice` 控制器将其 IP 从 Service 转发列表里安全摘除；等依赖恢复、探针重新连续通过 `successThreshold` 次后，Pod 会毫发无损地重新挂回负载均衡池里。

在生产环境调优探针时，光懂语义还不够，你必须把最坏判定耗时与优雅终止窗口之间的算术关系核对清楚。设第一次探测起始于 `initialDelaySeconds` 之后，每 `periodSeconds` 探测一次、单次超时上限为 `timeoutSeconds`，那么从应用出现故障（最不利相位：刚好踩在一次成功探测之后出事）到第 `failureThreshold` 次判定彻底失败的最坏判定时间精确公式如下：

```text
T_detect = initialDelaySeconds + (failureThreshold - 1) * periodSeconds + timeoutSeconds
```

特别要留意公式里的 `(failureThreshold - 1)` 和末尾加上的 `timeoutSeconds`：很多人习惯粗略用 `failureThreshold * periodSeconds` 估算，实际上最后一次失败往往耗尽整整一个 `timeoutSeconds` 才会下判决。举例来说，配置 `periodSeconds: 10`、`timeoutSeconds: 3`、`failureThreshold: 3` 且进程已过了初始启动期，那么最坏判定时间就是 `10 + (3 - 1) * 10 + 3 = 33` 秒；一旦加上容器被杀后走 `preStop` 与 `terminationGracePeriodSeconds`（默认 30 秒，v1.28 GA 后支持为探针单独配置探针级短宽限期）的时间，再加上 `CrashLoopBackOff` 的指数退避等待（`10s → 20s → 40s ... 300s`），一次误杀导致的服务不可用窗口往往长达数分钟。

正是由于 `livenessProbe` 拥有「直接杀进程」的不可逆破坏力，一旦配置踩中了以下三条经典误区，整个集群就会瞬间被引爆成自制的全站级级联雪崩：

第一大误区是把外部共享依赖（例如 MySQL 数据库连通性、Redis 响应、下游微服务接口）塞进了 `livenessProbe` 检查接口里。假设某天主库发生主从切换抖动了 15 秒，而你的 30 个微服务 Pod 的 `livenessProbe` 刚好在 10 秒内全部探测失败，于是 30 个副本会在同一分钟内被 `kubelet` 集体同步判死重启。数据库刚恢复正常，30 个冷启动中的 Pod 一拥而上重建连接池和预热缓存，瞬间把刚刚切好的主库再次打死，形成永不收敛的同步重启风暴。**`livenessProbe` 只允许检测「重启本进程能否治好」的纯内部状态，所有外部共享依赖检查一律交给 `readinessProbe`。**

第二大误区是 `timeoutSeconds: 1` 遇上 CPU CFS 节流或 JVM GC 停顿。正如我们在 [[云原生/Kubernetes核心原理与架构/18 资源模型、QoS 与弹性伸缩——Requests-Limits、驱逐机制与 HPA、VPA、CA 协同|第 18 篇]] 所拆解的，当容器因为 `limits.cpu` 吃紧发生 100 毫秒周期冻结、或者 JVM 触发了一次 2.5 秒 Full GC 停顿时，`timeoutSeconds` 若被粗暴设为默认的 `1` 秒且 `failureThreshold` 偏小，健康的业务容器就会在高峰期被探针误杀重启，越忙越杀、越杀越忙。

第三大误区则是 `readinessProbe` 过严触发「摘除级联」与反向欺骗 HPA。在流量高峰期（比如集群水位已经达到 75%），如果 `readinessProbe` 的接口耗时阈值定得过于苛刻，一旦 10 个副本里有 2 个因为轻微抖动被判定 `Ready=False` 摘出 `EndpointSlice`，剩下的 8 个副本立刻被迫承接 `100%` 的存量流量，延迟瞬间抬升并接连超时，几秒钟内导致全部 10 个副本被陆续摘空返回全站 `503`。更雪上加霜的是，HPA 在计算平均 CPU 利用率时会剔除所有未就绪 Pod，当大量副本在负载压力下反复被 `readinessProbe` 踢出再拉回时，样本集剧烈震荡甚至诱导 HPA 误判停止扩容。

把上面的原则落地为一份可用于生产环境的慢启动 Java 或大模型推理服务配置，就会得到下面这样「启动窗口隔离 + 独立管理端口 + 探针级短宽限期」的标准模板：

```yaml
containers:
- name: order-service
  image: registry.internal/prod/order-service:v2.4.1
  startupProbe:
    httpGet:
      path: /internal/health/startup
      port: 8081
    periodSeconds: 5
    timeoutSeconds: 2
    failureThreshold: 36          # 最多容忍 180 秒慢启动，期间挂起另外两个探针
  livenessProbe:
    httpGet:
      path: /internal/health/live     # 仅检查内部协程池与死锁标记，绝不碰 DB/Redis
      port: 8081
    periodSeconds: 10
    timeoutSeconds: 3
    failureThreshold: 4
    terminationGracePeriodSeconds: 5 # 内部真死锁时绕过长优雅下线，5 秒内强杀自愈
  readinessProbe:
    httpGet:
      path: /internal/health/ready    # 可核验核心依赖与本地缓存预热状态
      port: 8081
    periodSeconds: 5
    timeoutSeconds: 2
    failureThreshold: 3
    successThreshold: 2             # 摘流相对果断，恢复放行多验一次稳住抖动
```

请注意这里把三类探针全部指向独立的 `8081` 管理端口，避免业务工作线程池打满后阻塞了健康检查请求，同时在 `livenessProbe` 上专门加上 `terminationGracePeriodSeconds: 5`：既然存活探针已经判定进程陷入了内部不可恢复死锁，就没有必要再在优雅停机环节白白干等 60 秒的请求排空，直接 5 秒收尾并重启拉起反而能大幅缩短单实例自愈时间。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph PLEG_CHAIN["故障链路 A：PLEG 阻塞引发节点失联风暴"]
        R_HANG["containerd 卡死 / 磁盘 IO 塌陷<br/>或大量 NotReady 沙箱堆积"] --> RELIST["PLEG 1s relist 超时超过 3 分钟"]
        RELIST --> NOTREADY["Node 状态转为 Ready=False<br/>(PLEG is not healthy)"]
        NOTREADY --> STALE["容器进程仍在跑，但探针与状态停写回<br/>（僵尸副本无法摘流）"]
        NOTREADY --> EVICT_5M["5 分钟后 NodeController 删除节点全部 Pod<br/>触发大规模跨节点重建"]
    end

    subgraph PROBE_CHAIN["故障链路 B：探针误配引发同步雪崩"]
        DB_SLOW["共享 DB 短暂抖动 15 秒"] --> LIVE["错误：livenessProbe 校验了 DB<br/>30 个副本同时超时被杀"]
        LIVE --> STORM["冷启动并发重连把刚恢复的 DB 再次打垮"]
        LOAD_HIGH["集群水位 75% + 过严 readinessProbe"] --> EJECT["少数副本超时被从 EndpointSlice 摘除"]
        EJECT --> CASCADE["剩余副本承接全部流量相继超时<br/>直至全站无可用端点 (503)"]
    end

    classDef cause fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class R_HANG,DB_SLOW,LOAD_HIGH cause
    class RELIST,NOTREADY,LIVE,EJECT mid
    class STALE,EVICT_5M,STORM,CASCADE bad
```

图 2 `PLEG is not healthy` 节点级传导链与 `liveness`/`readiness` 探针雪崩回路对比

从上图中不难看出，节点侧的运维稳定性就像两条互相咬合的齿轮：`PLEG` 守住了运行时到控制面的状态同步通道，而三类探针则守住了进程内部存活与外部服务摘流之间的精确闸门，任何一环越界都会把局部抖动放大成全局震荡。

## CPU Manager、Memory Manager 与 Topology Manager：节点内 NUMA 同域绑定机制

把 `syncLoop` 和探针稳定住之后，我们再把视野往下沉到现代高性能服务器（特别是多路 NUMA 物理机、GPU 推理与高频交易节点）最核心的硬件细节上来。

设想这样一台真实的物理服务器：它配备了两颗物理 CPU 插槽（NUMA Node 0 和 NUMA Node 1），每颗 CPU 自带 64 GiB 本地内存和一条直连的 PCIe Root Complex——其中 GPU 卡 0 和 100G RDMA 网卡插在 NUMA Node 0 下，而 GPU 卡 1 插在 NUMA Node 1 下。

假如现在一个追求极致延迟的大模型推理 Pod 上线了，它声明了 `Guaranteed` QoS（`4` 核 CPU、`16Gi` 内存和 `1` 张 GPU）。调度器只管确认这台节点整体账本装得下，于是把 Pod 派了过来；而在默认配置下，`kubelet` 会干出什么事呢？

在默认的 `CPU Manager`（`none` 策略）下，这 4 核 CPU 并没有固定物理核，而只是写进了一个 `cpu.max` 时间片预算里，于是这几个推理线程每秒钟被 Linux CFS 调度器在 NUMA Node 0 和 NUMA Node 1 的几十个物理核之间来回迁移，CPU L1/L2 硬件缓存频繁失效；更糟糕的是，默认 `Device Manager` 随手把插在 NUMA Node 0 上的 `GPU 0` 分给了它，而操作系统缺省给它分配的物理内存页和 CPU 线程却落在了 NUMA Node 1 上——每次从内存往 GPU 显存拷数据时，都要跨过两颗 CPU 之间带宽受限、延迟翻倍的 UPI/QPI 跨核总线。

对于普通 Web 微服务来说，这种跨 NUMA 损耗几乎感觉不到；但对于高频交易网关、DPDK 网络转发或大吞吐 AI 训练/推理负载，跨 NUMA 访存和核间上下文切换带来的性能跌落往往高达 20% 到 40% 以上。

为了彻底消除宿主机内部这种「CPU、内存与外设各自为政、跨 NUMA 撕裂」的隐性折损，`kubelet` 在节点本地构建了三大协同资源管理器：CPU Manager、Memory Manager 与统领全局裁决的 Topology Manager。

先看 `CPU Manager`（控制核心独占绑核）。当我们在 `KubeletConfiguration` 中把 `cpuManagerPolicy` 从默认的 `none` 切换为 `static` 时，`kubelet` 会在节点上划出一块「共享核池（Shared Pool）」和若干可独占分配的物理核心（必须先通过 `reservedSystemCPUs` 或 `kubeReserved`/`systemReserved` 扣除给系统进程与 `kubelet` 留出的核数）。

但要注意，`static` 策略的独占绑核并不是来者不拒的，它有两条极其苛刻的硬门槛：**只有 QoS 等级为 `Guaranteed`、且容器声明了正整数 CPU 的容器，才有资格从共享核池里独占划走物理核心写进 `cpuset.cpus`。** 换句话说，哪怕是 `1500m` 或 `500m` 这种带小数的 CPU 声明，或者只是 `Burstable` QoS，一律会被继续扔进共享核池里靠 `cpu.weight` 分时复用；只有满足正整数 `requests.cpu == limits.cpu` 的 `Guaranteed` 容器，它的工作线程才能独占物理核心，彻底告别与邻居抢时间片或被调度器随机跨核迁移洗掉 L1/L2 缓存的问题。

再看 `Memory Manager`（控制 NUMA 内存域与大页预留）。当启用 `memoryManagerPolicy: Static`（v1.22 Beta、v1.32 GA）时，它同样专门服务于 `Guaranteed` 容器，通过结合 `cpuset.mems` 将容器使用的物理内存与大页内存（`hugepages-2Mi`/`1Gi`）死死锁定在特定一个或多个 NUMA 节点的本地内存控制器上，绝不跨过互联总线去借用远端内存。

最后登场的，就是把 CPU、内存以及 GPU/网卡外设拧成同一股绳的总指挥——`Topology Manager`。

`Topology Manager` 自己并不直接操作任何 `cpuset` 或 PCIe 设备文件，它在 `kubelet` 内部定义了一套精巧的协调接口叫作 `HintProvider`。在 Pod 刚进入节点 `admitPod` 阶段准备准入时，`Topology Manager` 会依次向三位下属（`CPU Manager`、`Memory Manager` 以及管理 GPU 与 SR-IOV 网卡的 `Device Manager`）发起 `GetTopologyHints` 询问：「就当前这台节点剩下的物理资源来说，你觉得把这只 Pod 放在哪几个 NUMA 节点上最合适？」

三位管理者各自算出一组带偏好的 `NUMANodeAffinity` 位掩码（例如 CPU Manager 说 `NUMA 0` 或 `NUMA 1` 都行，Memory Manager 说 `NUMA 0` 或 `NUMA 1` 内存都够，而 `Device Manager` 看了眼空着的 GPU 0 回答只有 `NUMA 0` 有卡），随后 `Topology Manager` 会把这三张位掩码放到一起按预设策略求交集，选出最佳亲和掩码后再通过 `Allocate` 下发给三者统一执行。

根据业务对性能的容忍底线不同，`Topology Manager` 提供了四档由松到紧的策略开关（由 `--topology-manager-policy` 控制）：

1. `none`（默认）：完全不协调，各管理器各自独立随便选。
2. `best-effort`：尽力寻找能同时涵盖 CPU、内存和设备的单个 NUMA 节点；哪怕找不到完美交集（比如卡在 `NUMA 0` 但整颗 CPU 核全在 `NUMA 1`），依然放行允许跨 NUMA 混合运行。
3. `restricted`：要求比 `best-effort` 更严一步，只有当设备无法在当前节点「最小可行 NUMA 数量」内合拢时（例如单张卡只需要 1 个 NUMA，却被迫跨 2 个 NUMA 拼核），`admitPod` 会直接拒绝放行。
4. `single-numa-node`（最严苛约束）：强迫容器（或整个 Pod）所需的全部独占 CPU 核、本地内存与 PCIe 设备（GPU/RDMA 网卡）必须全部落在同一个单独的 NUMA 节点之内。如果节点总量够、但拆开在两个 NUMA 节点上导致单个 NUMA 装不下，在 `admitPod` 入场阶段就会立刻一票否决，把 Pod 置为 `Failed` 并报出著名的 `TopologyAffinityError`。

除了策略严苛度之外，还有一个在多容器 Pod（特别是主容器配合高性能网络或推理边车场景）里经常被忽略的开关：`--topology-manager-scope`，它决定求交集的粒度究竟是 `container` 还是 `pod`。如果配成默认的 `container`，`Topology Manager` 只保证单个容器内部的 CPU、内存和设备落在同一 NUMA 节点——完全可能出现「主应用容器绑在 NUMA 0，而同 Pod 里的共享内存数据代理边车被绑到了 NUMA 1」的割裂局面；而当你明确切换到 `pod` 作用域后，`Topology Manager` 会先把 Pod 内所有常规业务容器的资源需求合并成一份整体清单去求解 NUMA 交集，从而强迫同 Pod 的全套容器、内存与 PCIe 外设整体落进同一个物理 NUMA 域里。

同样需要牢记一条生产变更踩坑规则：`CPU Manager` 与 `Memory Manager` 的已分配核/内存账本会在节点磁盘 `/var/lib/kubelet/cpu_manager_state` 和 `memory_manager_state` 中持久化。一旦你在存量节点上调整 `KubeletConfiguration`（比如新加 `reservedSystemCPUs` 或把策略从 `none` 改成 `static`），必须先 `kubectl drain` 排空节点、停掉 `kubelet` 并手工删掉这两个状态检查点文件后再重启，否则 `kubelet` 会直接因为状态检查点与新配置不自洽而启动报错退出。

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
kubeReserved:
  cpu: "500m"
  memory: "1Gi"
systemReserved:
  cpu: "500m"
  memory: "1Gi"
cpuManagerPolicy: static
cpuManagerPolicyOptions:
  full-pcpus-only: "true"
memoryManagerPolicy: Static
reservedMemory:
- numaNode: 0
  limits:
    memory: "2Gi"
topologyManagerPolicy: single-numa-node
topologyManagerScope: pod
```

上面这段生产级高性能节点配置中，除了将 `cpuManagerPolicy` 与 `memoryManagerPolicy` 同时置为静态模式外，还有两处实战极其关键的配置项：`full-pcpus-only: "true"` 保证了启用超线程（SMT）的机器在分配独占核时必须成对分配同一物理核上的逻辑兄弟线程，避免跨线程 L1 缓存泄密与争抢；而 `reservedMemory` 则明确把给 `kubeReserved` 与 `systemReserved` 预留的那 2 GiB 内存钉死在 `numaNode: 0` 上（否则 `Static` Memory Manager 启动时会直接校验报错拒绝运行）。不仅如此，实际生产部署里 `reservedMemory` 的声明总量还必须同时把节点配置里的 `evictionHard["memory.available"]` 硬驱逐阈值一并算进去并覆盖到位，因为 `Memory Manager` 在初始化核验 `Allocatable` 内存余额时会自动扣除这套硬驱逐保留区，哪怕只差几十 MiB 也会直接卡死在启动自检阶段并报出 `invalid reserved memory` 错误导致 `kubelet` 反复重启。

当带有 `Guaranteed` 且整数核配置的 Pod 在这台节点上拉起后，你可以直接在节点 Cgroups 目录里看到被精准锁定在单 NUMA 下的物理核与内存域编号：

```bash
$ cat /sys/fs/cgroup/kubepods.slice/kubepods-pod7c21a9e.slice/cri-containerd-infer.scope/cpuset.cpus.effective
2-5
$ cat /sys/fs/cgroup/kubepods.slice/kubepods-pod7c21a9e.slice/cri-containerd-infer.scope/cpuset.mems.effective
0
```

看到上面的 `2-5` 与 `0`，就证明这个容器的 4 个独占核（均属于 `NUMA Node 0`）、物理内存控制器 `0` 与插在 `NUMA 0` 下的 GPU 卡已经完全完成了单域绑定。反之，一旦节点里某个 NUMA 域剩余独占核不够、交集为空，你就会在控制面看到类似下面这条由 `admitPod` 直接拒绝写入的事件线索：

```bash
$ kubectl describe pod vllm-infer-worker -n ai-prod | grep -E "Status:|Reason:|Message:" -A1
Status:       Failed
Reason:       TopologyAffinityError
Message:      Resources cannot be allocated with Topology locality
```

下面这张流程图清晰展示了 `Topology Manager` 汇集三位 `HintProvider` 掩码做交集裁决的完整机制。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    ADMIT["admitPod 准入触发<br/>(Pod: Guaranteed + 4 CPU + 16Gi + 1 GPU)"] --> TM["Topology Manager<br/>(Policy: single-numa-node, Scope: pod)"]

    TM -->|"1. GetTopologyHints"| CPU["CPU Manager (static)<br/>可行核在 NUMA 0 / NUMA 1"]
    TM -->|"1. GetTopologyHints"| MEM["Memory Manager (Static)<br/>本地内存充裕于 NUMA 0 / NUMA 1"]
    TM -->|"1. GetTopologyHints"| DEV["Device Manager (GPU/NIC)<br/>空闲 GPU 仅挂载于 NUMA 0"]

    CPU -->|"掩码: 11"| MERGE["2. 位掩码交集与策略裁决<br/>(11 & 11 & 01 = 01 -> NUMA 0)"]
    MEM -->|"掩码: 11"| MERGE
    DEV -->|"掩码: 01"| MERGE

    MERGE -->|"交集非空（满足单 NUMA 对齐）"| ALLOC["3. 统一指派 Allocation 至 NUMA 0<br/>写 cpuset.cpus 与 cpuset.mems，挂载同侧 GPU"]
    MERGE -->|"交集为空（如 NUMA 0 核不足）"| ERR["4. admitPod 拒绝接收<br/>Pod phase=Failed (TopologyAffinityError)"]

    classDef tm fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef mgr fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class ADMIT,TM,MERGE tm
    class CPU,MEM,DEV mgr
    class ALLOC ok
    class ERR bad
```

图 3 `Topology Manager` 通过 `HintProvider` 协调 `CPU`、`Memory` 与 `Device Manager` 实现单 NUMA 同域绑定

最后照例要交代一句绝对不能混淆的边界：**`Topology Manager` 只管辖单机内部的 NUMA 协同，既不参与跨节点选型，也不感知 GPU 卡间 NVLink 互联。** 默认调度器根本不知道节点内部的 NUMA 碎片状态，一旦节点碎片化严重导致反复报出 `TopologyAffinityError`，往往还需要配合上游节点资源拓扑感知调度插件来缓解，而跨卡互联拓扑则是上一篇拆解的 DRA 结构化参数以及专门算力调度器的舞台。

## 为什么 Kubernetes 原生只有 Soft Multi-Tenancy：四条穿透路径与防御矩阵

讲完了 `kubelet` 对单台物理机的极致资源调度之后，我们终于来到了本专栏二十篇知识拼图的最后一块核心架构拷问，这也是当年张磊在《深入剖析 Kubernetes》中专门立篇直面的灵魂问题：

**为什么说 Kubernetes 原生设计天生只具备 Soft Multi-Tenancy（软多租户）能力，而算不上真正安全的硬多租户隔离系统？**

很多公司在做技术选型或安全评审时，一听 Kubernetes 有 `Namespace`、有 `RBAC`、有 `ResourceQuota`、有 `Pod Security Admission` 还有 `NetworkPolicy`，就放心地把内部研发、外包团队甚至第三方 SaaS 客户的不受信任代码统统塞进了同一套生产集群里，还自信地认为「各租户隔在各自的 Namespace 里互不打扰」。

可只要你在内核与控制平面视角下把这套「软多租户」底座剖开，就会看清四个几乎无法靠默认开关彻底消除的结构性穿透路径：

1. 穿透路径一：控制面共享与集群级对象无租户边界。整座集群所有租户共享同一套 `kube-apiserver`、`kube-scheduler`、`kube-controller-manager` 和 `etcd`。不仅如此，在 Kubernetes 对象模型里，`Node`、`PV`、`StorageClass`、`CRD`、`ClusterRole`、`PriorityClass` 以及全局 `Mutating/ValidatingWebhook` 全部属于集群级无命名空间资源。哪怕一个租户自己 Namespace 的权限配得滴水不漏，只要控制面某个组件因为别的租户错配了激进 Webhook 卡死、或者某个特权研发误操作改坏了集群级资源，影响面瞬间波及全集群所有业务团队。
2. 穿透路径二：节点操作系统内核共享与硬件侧信道。正如我们在容器基础篇反复确立的事实：同一台工作节点上哪怕跑着分属 10 个不同 Namespace 的容器，它们底层全部直接向同一颗宿主机 Linux 内核发系统调用。超过 300 个内核系统调用界面、共用的内核页缓存（Page Cache）、CPU 末级缓存（LLC）与超线程兄弟核都暴露在彼此面前——一旦出现类似 Dirty Pipe（CVE-2022-0847）这样的内核级提权漏洞，或者某个容器打开了高危宿主权限与 `hostPath`，攻击者只需要一次逃逸成功就能当场接管整台宿主机，进而顺着节点上的 `kubelet` 客户端证书把同节点上所有其他租户的 `Secret` 与容器流量一网打尽。
3. 穿透路径三：原生网络模型默认平坦且存在逃逸旁路。Kubernetes 网络设计的第一条公理就是「任意两个 Pod 之间无需 NAT 即可直接通信」。如果运维没有为每一个租户命名空间显式下发并由支持策略的 CNI 强制执行 `NetworkPolicy`，A 团队的测试容器不仅可以直接连上 B 团队的核心数据库端口，还能顺着 CoreDNS 枚举跨命名空间的服务域名（`<svc>.<ns>.svc.cluster.local`），甚至在公有云集群里直接访问宿主机元数据服务 `http://169.254.169.254/` 窃取宿主机云账号的临时 IAM 凭据；而一旦某个 Pod 获准开启 `hostNetwork: true`，它的流量更是直接走宿主网络栈，轻松绕过大多数常规 Pod 级网络策略。
4. 穿透路径四：`etcd` 与 CoreDNS 的「噪音邻居（Noisy Neighbor）」放大。即便各团队老老实实只用合法 API 绝不攻击内核，共享基础设施依然会互相拖垮：假设租户 A 写坏了一个控制器，在自己的 Namespace 里疯狂批量创建与删除成千上万个 `ConfigMap` 或 `Event`，很快就能触发控制面 APF 队列排队甚至把 `etcd` 默认 `2 GiB` 的后端空间配额写爆（触发 `NOSPACE` 锁死全集群所有写入）；或者租户 A 上线了一批带着默认 `ndots: 5` 解析配置且疯狂调用外部域名的脚本，将一次外网访问放大成四五次内网搜索域解析请求，瞬间打满 `kube-system` 里由全体租户共用的 CoreDNS 副本。

**原生软多租户防误操作不防主动内核逃逸，无法替代跨组织边界的强隔离方案。** 当然，「软多租户」绝不等于「什么都不配直接裸奔」。在一个标准的企业内部共享生产集群里，平台工程团队依然必须依托以下六道声明式防线组合（Six-Layer Defense）把绝大部分常见误操作与横向越界锁死在萌芽状态：

- `Namespace`：划分资源命名与策略挂载的逻辑域（配合 `kubernetes.io/metadata.name` 自动标签防漂移）。
- `RBAC` 最小权限：只授予 Namespace 级 `Role` 而非 `ClusterRole`，严厉审计并剥离等效于集群接管的高危子资源与动词——如 `nodes/proxy`（直接绕过 API Server 调 `kubelet` 执行命令）、`pods/exec`/`attach`、`serviceaccounts/token`、`bind`/`escalate` 以及全库读 `secrets` 权限，并为无需访问集群 API 的业务 Pod 关闭默认令牌自动挂载（`automountServiceAccountToken: false`）。
- `ResourceQuota` + `LimitRange`：两者必须成对启用。`LimitRange` 在准入变更阶段给未声明资源的容器注入 `defaultRequest` 与 `default`（切记两者成对，防止只设 `default` 导致 `request` 被顶成 `limit` 虚占调度容量），再用 `maxLimitRequestRatio` 限制超卖倍数；紧接着 `ResourceQuota` 不仅要限制 `requests.cpu`/`memory` 和 `ephemeral-storage` 总量，更要叠加 `pods` 与 `configmaps` 数量上限以及 `scopeName: BestEffort` 的专属配额作为最后一道限制，防止有人靠不写 `requests` 无限扩副本写爆节点与 `etcd`。
- `PSA`（Pod Security Admission）：直接把 `pod-security.kubernetes.io/enforce: restricted`（配合 `-version: v1.35` 钉住校验标准版本避免集群升级误伤业务）挂上租户 Namespace，在准入阶段彻底封死 `privileged: true`、`hostPath`、`hostNetwork`、`hostPID`、root 运行以及危险 Capabilities 提权路径。
- `NetworkPolicy` 默认拒绝加 DNS 放行：先下发 `podSelector: {}` 的 `Ingress`/`Egress` 全拒基线策略，再按白名单放行跨租户必需端口与 `kube-system` 的 `53` 端口（切记同时放行 `UDP` 和 `TCP` 53，同时限制出站拒绝云元数据 `169.254.169.254/32`）。

下面我们把这套在生产环境中可直接作为租户初始化基线模板的 `Namespace + LimitRange + ResourceQuota + NetworkPolicy` 组合配置拿出来看一眼（其中特意用第二份 `BestEffort` 作用域配额彻底封死不声明资源请求的工作负载）：

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: tenant-checkout
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.35
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
---
apiVersion: v1
kind: LimitRange
metadata:
  name: tenant-defaults
  namespace: tenant-checkout
spec:
  limits:
  - type: Container
    default:
      cpu: "1"
      memory: "1Gi"
    defaultRequest:
      cpu: "200m"
      memory: "256Mi"
    maxLimitRequestRatio:
      cpu: "5"
      memory: "2"
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: tenant-compute-quota
  namespace: tenant-checkout
spec:
  hard:
    requests.cpu: "32"
    requests.memory: "64Gi"
    limits.cpu: "64"
    limits.memory: "128Gi"
    pods: "80"
    configmaps: "120"
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: deny-besteffort-pods
  namespace: tenant-checkout
spec:
  hard:
    pods: "0"
  scopeSelector:
    matchExpressions:
    - operator: In
      scopeName: BestEffort
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-with-dns
  namespace: tenant-checkout
spec:
  podSelector: {}
  policyTypes:
  - Ingress
  - Egress
  egress:
  - to:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: kube-system
    ports:
    - protocol: UDP
      port: 53
    - protocol: TCP
      port: 53
```

在把这套基线模版推上生产之前，还有两处最容易令人产生「虚假安全感」的失效缝隙必须点透：第一处是 `PSA restricted` 档位并不强制开启 `readOnlyRootFilesystem: true`，如果业务需要不可变只读根文件系统防止容器内写入木马，必须靠业务自身安全上下文或自定义准入 CEL 策略补齐；第二处则是 `NetworkPolicy` 的静默失效陷阱——API Server 只管把网络策略对象存进 `etcd`，真正把它翻译成防火墙或 eBPF 规则的是 CNI 插件。如果集群跑在纯原生 Flannel（未叠加策略控制器）之上，哪怕你把上面的 `default-deny` 应用得一字不差，系统既不会报错也不会拦截哪怕一个跨租户数据包，每次租户初始化后都应该跑一遍真实越权与断网回归校验：

```bash
$ kubectl auth can-i --as=system:serviceaccount:tenant-checkout:app-sa get secrets -n tenant-billing
no
$ kubectl exec -n tenant-checkout deploy/checkout-api -- curl -m 2 -sS http://169.254.169.254/latest/meta-data/
curl: (28) Connection timed out after 2001 milliseconds
```

只有亲眼验证了跨命名空间鉴权返回 `no`、同时元数据地址与未放行跨区端口明确超时阻断，才能证明这套声明式策略在当前集群里真正生效，而不是只在 `etcd` 里存了几张空头支票。为了让你把六件套各自的防御边界装在同一张索引表里，我整理了下面这张对照矩阵，并把四条穿透路径与防御位点画成全景结构图。

| 治理组件 | 核心防御目标与生效阶段 | 能拦住什么 | 绝对拦不住的失效缺口 |
| :--- | :--- | :--- | :--- |
| `Namespace` | 对象命名域、配额/策略/SA 挂载作用域（API 模型层） | 同名对象冲突、限定租户策略挂载点 | 不隔离网络连通性、不隔离节点与内核、不管集群级对象（CRD/PV/Node） |
| `RBAC` | 授权验证主体对资源动词的调用权限（API Server 鉴权阶段） | 未授权用户增删改查 API 对象或越界读写他人 Namespace | 拿到 `pods create` 即可挂载本 Namespace 内所有 Secret/PVC；不拦 `nodes/proxy` 等高危子资源误授 |
| `ResourceQuota` + `LimitRange` | 准入期结算总账与补齐个体默认上下限（API Server 准入阶段） | 账面超额创建（返回 `403`）、未写 `requests` 漏洞及畸形超卖比 | 不约束运行时实际用量、不限制宿主机磁盘 IO/网络带宽/conntrack/PID、不挡运行中扩容抖动 |
| `PSA (restricted)` | 阻断已知容器提权配置（API Server 准入阶段） | `privileged`、`hostPath`、`hostNetwork`、root 用户、未丢弃 Capabilities | 无法拦截宿主机内核系统调用零日漏洞；不强制 `readOnlyRootFilesystem`；不追溯已运行旧 Pod |
| `NetworkPolicy` | L3/L4 层 Pod 进出流量白名单控制（CNI 数据面执行） | 未授权跨 Namespace 访问、未放行出网路径与元数据探测 | CNI 不支持时静默放行；无法管控 L7 HTTP 路径；被 `hostNetwork` 流量轻松绕过 |

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    TENANT["租户工作负载提交与运行"] --> P1["穿透路径 1: 控制面与集群对象共享<br/>CRD / ClusterRole / Webhook / PriorityClass"]
    TENANT --> P2["穿透路径 2: 节点内核共享与侧信道<br/>300+ Syscalls / Page Cache / CPU LLC / Dirty Pipe"]
    TENANT --> P3["穿透路径 3: 平坦网络与元数据旁路<br/>默认全通 / 169.254.169.254 / hostNetwork"]
    TENANT --> P4["穿透路径 4: etcd 与 CoreDNS 噪音邻居<br/>海量对象写爆 2GiB / 高 ndots 放大"]

    D1["防御层 A: RBAC + PSA restricted + Webhook/CEL<br/>收紧 ClusterRole / 禁 hostPath 与特权 / 禁通配容忍"] -.->|"仅收紧 API 入口，仍共享同一 apiserver"| P1
    D2["防御层 B: ResourceQuota + LimitRange + QoS<br/>限制对象数与账面，配合 pids.max 与本地预留"] -.->|"管住账面与进程数，拦不住共享内核漏洞与 IO 争抢"| P2
    D3["防御层 C: NetworkPolicy (default-deny + DNS 53)<br/>配 Cilium / Calico 数据面阻断元数据与跨区流量"] -.->|"拦住标准 Pod 流量，仍需节点/云侧封堵 IMDS"| P3
    D4["防御层 D: APF 优先级流控 + 对象计数配额 + 独立 DNS"] -.->|"缓解写放大，仍处于同一控制面与故障域"| P4

    classDef path fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef def fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef start fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class TENANT start
    class P1,P2,P3,P4 path
    class D1,D2,D3,D4 def
```

图 4 Kubernetes 原生软多租户四条穿透路径与声明式防御矩阵的真实边界

从上图中不难看出，哪怕你把左半边那四套防御手段一丝不苟地全部落地，Kubernetes 原生体系的极限依然只是把「有组织、可信任团队之间的误操作和局部滥用」挡在门外；一旦面临真正的恶意代码对抗或者控制面级隔离诉求，就必须果断跨越软多租户的边界。

## 从软多租户走向硬隔离：RuntimeClass、vCluster 与独立集群的转进判据

走到这一步，最后一道架构决策题自然而然就摆在了你的面前：在真实的云原生生产平台里，一旦我们遇到「必须运行外部不可信代码（比如 SaaS 插件脚本、AI Agent 动态代码沙箱）」、或者「金融医疗强合规要求不同客户的控制面与物理硬件彻底隔离」时，到底该怎么越过软多租户的极限，又该在哪个层次切换技术路线呢？

顺着「成本最低改动最小 → 隔离最彻底」的光谱往上走，**切 `RuntimeClass` 沙箱解决内核逃逸，用 `vCluster` 隔离控制面，金融级强合规只能交给独立集群。**

第一条路线是保持控制面共享、在节点侧切入 `RuntimeClass` 沙箱容器（例如 Kata Containers 或 gVisor）。

如果业务场景的痛点集中在前文的第二条穿透路径——「租户之间可以通过同一套集群控制面管理，但容器里运行的是不可信的第三方代码、在线评测程序或者 AI Agent 执行器，绝对不能容忍共享宿主机 Linux 内核逃逸」——你完全不需要推倒 Kubernetes 编排模型，只需要在节点上部署好 Kata Containers 或 gVisor 运行时，再通过集群级 `RuntimeClass` 对象完成无缝切换。

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: kata-microvm
handler: kata
overhead:
  podFixed:
    memory: "160Mi"
    cpu: "250m"
scheduling:
  nodeSelector:
    katacontainers.io/kata-runtime: "true"
```

请看清上面配置里的核心字段 `overhead.podFixed`（Pod 资源开销）：当某个租户 Pod 声明了 `runtimeClassName: kata-microvm` 之后，`kubelet` 不再把容器交给共享内核的 `runc`，而是通知 `containerd` 拉起一只配备独立精简 Linux 内核和虚拟化硬件边界（VT-x / EPT 二级页表）的轻量级微虚拟机（MicroVM）来充当 `PodSandbox`。而 `overhead` 里写明的 `250m` CPU 与 `160Mi` 内存固定开销会被直接加进调度器账本和 Pod 的 `ResourceQuota` 结算中，防止微虚拟机自身的 VMM（如 QEMU / Cloud Hypervisor）内存把节点挤爆。不过走这条沙箱路线之前，也有两笔真实的工程折损必须提前算清：如果选中了靠 `Sentry` 用户态拦截系统调用的 gVisor，遇到频繁发起短小文件 I/O、密集网卡发包或依赖 `io_uring` 等冷门系统调用的重存储/数据库负载时，往往会出现 20% 到 50% 的吞吐折损甚至接口兼容报错；而如果要在 Kata MicroVM 里直接跑 GPU 推理，常规宿主机 NVIDIA 驱动设备文件映射并不可行，必须搭配 IOMMU 与 VFIO-PCI 整卡硬件直通（或启用支持虚拟化切分的 vGPU/MIG 实例）。至于这两类沙箱的底层隔离权衡与落地细则，你可以直接结合 [[云原生/容器运行时与镜像原理/06 容器安全边界与沙箱容器——Capabilities、Seccomp 与 Kata、gVisor 架构对比|容器安全边界与沙箱容器]] 进一步对照选型。

第二条路线是控制面虚拟化隔离（如 vCluster 等虚拟集群方案）。

有些平台团队遇到的不是内核逃逸威胁，而是第一条和第四条穿透路径带来的管理冲突：比如公司内部三个独立研发部门都想自己装不同版本的 Istio、自己定义同名的 CRD、或者给自己的团队管理员下放 `ClusterRole` 和测试 Webhook。在传统软多租户下，这会立刻污染全集群甚至把整个控制面搞崩；而利用 vCluster 在宿主集群的某个租户 Namespace 内部以 Pod 形式跑起一套轻量独立的虚拟 `kube-apiserver` 和独立存储（SQLite 或独立 etcd），就能让每个部门拥有完全独占的控制面视图和 API 权限，却依然可以复用底层同一套宿主机池和 CNI 数据面来分摊算力成本。但务必清醒记住它的边界：默认形态下的 vCluster 隔离的只是控制面，底层工作节点与内核依然是共享的——除非你把 vCluster 的虚拟调度同时指向独占节点池或叠加 `RuntimeClass` 沙箱，否则节点内核与 I/O 噪音邻居问题依然存在。

第三条路线则是终极的完全隔离多租户（Complete Multi-Tenancy）：每租户独立物理节点池与独立 Kubernetes 集群。

当你面对的是外部商业付费客户、严格的行业数据合规审计（要求故障域、版本升级节奏、`etcd` 加密密钥与网络边界百分百物理拆离）、或者连控制面 APF 和共享节点盘 I/O 抖动都无法容忍的核心交易业务时，任何单集群内的逻辑策略与虚拟化叠加都会显得捉襟见肘且维护复杂。此时最稳妥也最干净的工程抉择，就是用 Cluster API 或云托管集群平台为每个租户拉起一套物理独立、生命周期完全解耦的专属集群。

为了避免你在「过度设计堆成本」和「裸奔软隔离埋隐患」之间左右摇摆，我把四档隔离路线的共享范围、隔离强度与切换判据归纳在了下面这张选型对比表和决策树里。

| 隔离路线 | 隔离层次与核心手段 | 共享的基础设施部分 | 额外资源与运维代价 | 触发切换的明确工程判据 |
| :--- | :--- | :--- | :--- | :--- |
| 原生软多租户（`Namespace` + 六件套） | 控制面对象命名、RBAC、配额、PSA、L3/L4 网络策略 | 同一套控制面、`etcd`、工作节点、宿主机内核、CoreDNS | 策略代码随微服务数量同步维护，CNI 排障变复杂 | 组织内部互信团队、成本敏感、无不可信任意代码执行需求 |
| 节点沙箱加固（叠加 `RuntimeClass` Kata/gVisor） | 在原生控制面下通过 MicroVM 或用户态内核切断共享内核面 | 同一套控制面、`etcd`、宿主机硬件与物理网络 | 每个 Pod 增加固定 `PodOverhead`（百 MB 内存/百 m CPU）及系统调用折损 | 运行外部第三方代码、AI Agent 沙箱、有强防内核 CVE 逃逸硬要求 |
| 虚拟控制面（vCluster） | 为每租户在 Pod 内拉起独立虚拟 `apiserver` 与状态库 | 宿主集群节点、宿主机内核、物理网络与底层 CNI/CSI | 需维护宿主与虚拟控制面同步器（Syncer）的跨层排障 | 租户需要独立安装不兼容 CRD、自定义 Webhook 或独立集群管理员权限 |
| 完全多租户（独立集群 / 独立云账号） | 独立控制面、独立 `etcd`、独立节点池、独立 VPC 网络 | 仅物理机房基础设施或底层云平台 | 每租户固定承担控制面节点开销与多集群升级、观测维护成本 | 金融医疗强合规边界、不可承受控制面连坐故障、要求独立 K8s 升级节奏 |

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["评估多租户隔离诉求"] --> Q1{"租户间是否互信<br/>且能接受控制面共享故障域？"}
    Q1 -->|"否（外部强合规 / 独立故障域与升级节奏）"| COMP["Complete Multi-Tenancy<br/>每租户独立 Kubernetes 集群（Cluster API / 托管集群）"]
    Q1 -->|"是"| Q2{"是否运行不可信代码<br/>或严防共享内核零日逃逸？"}
    Q2 -->|"是（AI 沙箱 / 第三方代码）"| KATA["叠加 RuntimeClass (Kata / gVisor)<br/>配合独占节点池与 PodOverhead 记账"]
    Q2 -->|"否"| Q3{"租户是否强依赖独立 CRD、<br/>ClusterRole 与控制面版本？"}
    Q3 -->|"是"| VC["部署 vCluster 虚拟控制面<br/>隔离 API 权限并共用底层算力池"]
    Q3 -->|"否"| SOFT["原生 Soft Multi-Tenancy<br/>Namespace + RBAC + Quota/LimitRange + PSA restricted + NetworkPolicy"]

    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef low fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef high fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class START,Q1,Q2,Q3 q
    class SOFT low
    class VC,KATA mid
    class COMP high
```

图 5 多租户隔离强度光谱与从软多租户向沙箱、虚拟及独立集群转进的工程决策树

从上图中不难看出，Kubernetes 的多租户安全设计其实遵循着一条极其务实的成本与风险换算律：不要迷信某一种机制能靠加参数把软隔离变成硬隔离，先诚实评估租户的信任模型与故障损失上限——内部协作靠 `Namespace` 六件套守住日常护栏，不可信代码靠 `RuntimeClass` 切断共享内核，独立管理面诉求交给 `vCluster`，而真正不容有失的合规与故障域底线，则坦然地交由独立集群来承接。

## 总结

在今天这篇文章中，我为你详细讲解了工作节点核心 `kubelet` 的底层状态机与心跳分工、`PLEG` 与健康探针稳定性边界、面向高性能节点的 NUMA 同域绑定机制，以及原生软多租户的隔离边界与硬隔离转进路径。

回顾整篇的推演主线，核心脉络可以收束在以下四层边界上：

- 运行状态机层：`syncLoop` 四路汇流驱动状态收敛，`admitPod` 拒收直接产生 `UnexpectedAdmissionError` 终态，而 `PodWorker` 的按 UID 串行与状态折叠配合 `kube-node-lease` 轻量租约兼顾了单机并发度与控制面心跳压力；
- 自愈观测层：`PLEG` 定期 Relist 或 Evented PLEG 维持着运行时与控制面之间的状态桥接，而严守 `startupProbe`、`livenessProbe` 与 `readinessProbe` 的检测对象边界，是避免同步重启风暴与摘除雪崩的生死开关；
- 硬件亲和层：`Topology Manager` 通过 `HintProvider` 协调 `CPU Manager`、`Memory Manager` 与 `Device Manager` 实现单 NUMA 节点内全资源共置，消除跨总线访存折损；
- 多租户治理层：正视共享控制面、共享内核、平坦网络与共享服务噪音这四条穿透路径，用 `Namespace + RBAC + ResourceQuota + LimitRange + PSA + NetworkPolicy` 守住内部协作底线，并在面对不可信代码或强合规边界时果断转向 `RuntimeClass`、`vCluster` 或独立物理集群。

随着这篇节点治理与多租户边界篇的收官，我们这套共二十篇的 [[云原生/Kubernetes核心原理与架构/00 专栏导览|Kubernetes 核心原理与架构]] 专栏也就全部构建完成了。从最底层单机的「进程与容器」，到控制平面的「声明式 API、etcd、Informer 与控制器」，再到贯穿存储、网络、资源、调度与节点的全套运行机制，这套完整的知识骨架现在已经交到了你的手里；如果你想进一步深潜容器底层引擎、控制面扩展或算力集群调度，不妨继续前往 [[云原生/容器运行时与镜像原理/00 专栏导览|容器运行时与镜像原理]]、[[云原生/Operator与控制面扩展/00 专栏导览|Operator 与控制面扩展]] 以及 [[云原生/AI算力集群工程/00 专栏导览|AI 算力集群工程]] 专栏接续阅读。

## 参考资料

1. Kubernetes Official Documentation, *kubelet* & *Node-pressure Eviction*: https://kubernetes.io/docs/reference/command-line-tools-reference/kubelet/
2. Kubernetes Enhancement Proposal KEP-3386, *Kubelet Evented PLEG*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/3386-kubelet-evented-pleg
3. Kubernetes Official Documentation, *Configure Liveness, Readiness and Startup Probes*: https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/
4. Kubernetes Official Documentation, *CPU Management Policies*, *Memory Manager* & *Topology Management Policies*: https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/
5. Kubernetes Official Documentation, *Multi-tenancy* & *Pod Security Admission*: https://kubernetes.io/docs/concepts/security/multi-tenancy/
6. Kubernetes Official Documentation, *Network Policies* & *Runtime Class*: https://kubernetes.io/docs/concepts/containers/runtime-class/
7. Kubernetes Source Code, `pkg/kubelet/kubelet.go`, `pkg/kubelet/pleg/` & `pkg/kubelet/cm/topologymanager/`: https://github.com/kubernetes/kubernetes/tree/master/pkg/kubelet
