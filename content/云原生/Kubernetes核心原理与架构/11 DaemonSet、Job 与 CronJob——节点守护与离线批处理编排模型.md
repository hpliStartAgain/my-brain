---
title: "11 DaemonSet、Job 与 CronJob——节点守护与离线批处理编排模型"
date: 2026-12-16
tags: [Kubernetes, 云原生, 控制器模式, 调度, 运维]
keywords: [DaemonSet, Job, CronJob, NodeAffinity, ControllerRevision, IndexedJob, podFailurePolicy, ttlSecondsAfterFinished, concurrencyPolicy, startingDeadlineSeconds]
aliases: [DaemonSet与Job和CronJob, 节点守护与离线批处理编排模型]
---

# 11 DaemonSet、Job 与 CronJob——节点守护与离线批处理编排模型

**摘要：**

在掌握了 Deployment 对无状态副本集的编排以及 StatefulSet 对有状态拓扑与持久化存储的治理之后，容器编排还有两块同样关键的业务拼图无法靠「固定数量 `replicas`」表达：一类是必须覆盖集群每一台合格宿主机的节点级守护进程，另一类是算完即止或按时刻表触发的离线批处理任务。本文沿着「在线服务与离线/守护负载的语义分界 → DaemonSet 调度权移交与滚动更新 → Job 计数与 Indexed 分片模型 → Pod Failure Policy 与 TTL 自动回收 → CronJob 并发与时区陷阱」这条主线，系统拆解三大内置工作负载控制器的核心机制。文章重点剖析 Kubernetes v1.12 将 DaemonSet Pod 从直接写 `nodeName` 改由注入 `NodeAffinity` 交还默认调度器统一算账的历史动因、七条默认容忍的边界、`hostNetwork` 端口冲突与 `ControllerRevision` 滚动更新限制；随后结合控制流与生产配置推演 `Indexed Job` 静态分片、`podFailurePolicy` 对基础设施抢占与业务逻辑错误的隔离、`ttlSecondsAfterFinished` 与记账 Finalizer 的对象清理机制，以及 CronJob 在 `concurrencyPolicy`、`startingDeadlineSeconds` 与 `timeZone` 上引发静默失效、补跑风暴与时区漂移的完整排查判据和治理基线。

## 先划清一条边界：在线长驻、节点守护与离线批处理的本质区别

今天我和你分享的主题是：DaemonSet、Job 与 CronJob，以及 Kubernetes 究竟是如何把「节点守护」和「离线批处理」这两类截然不同的工作负载纳入同一套控制器模型的。

在前面的 [[云原生/Kubernetes核心原理与架构/09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制|编排其实很简单]] 和 [[云原生/Kubernetes核心原理与架构/10 深入理解 StatefulSet——拓扑状态、Headless Service 与存储状态持久化|深入理解 StatefulSet]] 两篇文章里，我们讨论的对象无论是无状态的 Web 集群还是有状态的数据库，它们在底层其实都守着同一条默认假设：**在长期在线服务模型里，容器退出就是故障，必须无限重启恢复。**

只要你用的是 Deployment 或者 StatefulSet，kubelet 眼里的唯一正确状态就是容器进程一直活着；哪怕业务容器是因为自己跑完了某段逻辑而体面地执行了 `exit 0` 正常退出，kubelet 也会毫不犹豫地认为它「挂了」，立刻按照 `restartPolicy: Always` 把它一遍又一遍地重新拉起来，甚至很快因为重启间隔触发 `CrashLoopBackOff`。

对于长期在线的服务型应用来说，这种机制保证了高可用；可一旦你手里拿到的是一个「离线数据清洗脚本」「深度学习模型训练任务」或者「数据库 Schema 迁移脚本」，这种机制就会瞬间变成一场灾难——任务明明在五分钟内算完了全部数据并 `exit 0` 退出了，结果集群却把同一个迁移脚本反复重跑了一整夜。

因此，在动笔写任何一份 YAML 之前，我们必须先在认知上划清三条核心边界，看懂为什么 Kubernetes 要在 Deployment 和 StatefulSet 之外再专门设计出 DaemonSet、Job 和 CronJob：

第一条边界，在于期望态的锚点不同。Deployment 和 StatefulSet 承诺的是「始终保持 N 个副本」，它们的输入是一组固定的数字 `spec.replicas`；而 DaemonSet 承诺的不是数字，而是「集合覆盖率」——集群里每台符合条件的工作节点上必须有且仅有一个我的实例，集群扩容 10 台机器就自动多出 10 只 Pod，缩掉 5 台机器就自动少掉 5 只 Pod。

第二条边界，在于对「容器退出」的语义截然相反。在在线服务眼里，`exit 0` 是异常退出，需要重启恢复；而在 **Job 控制器眼里，容器以 `exit 0` 退出不再是故障，而是目标达成的成功信号**，非零退出码才是需要重试的异常，当成功完成的次数达到预期后，Job 就会进入明确的终态并彻底停止调度。

第三条边界，在于时间维度的派生关系和故障可见度的差异。CronJob 甚至压根不直接管理任何 Pod，它只守着一张 cron 时刻表，在每一个到点的时刻派生出一份全新的 Job 对象，再由那份 Job 去拉起 Pod 跑完任务。

而且期望态的锚点不同，直接决定了三者出故障时的「报警姿态」完全不同：假设一个 120 节点的集群里有 3 台机器的 CNI DaemonSet 起不来，`kubectl get ds` 只会静悄悄地显示 `117/120`，这 3 台机器上的业务 Pod 因为配不通网络全部卡在 `ContainerCreating`，业务团队往往误以为是自己的服务坏了；Job 在耗尽重试次数后会显眼地变成 `Failed`，但随后没有任何下文，需要上游报表系统自己发现少了一批数据；而 CronJob 在遇到并发阻塞或跳过调度时往往连一条红色状态都没有，控制台上甚至一切正常。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph DS["DaemonSet 控制循环"]
        N["Watch Node 集合变化"] --> D1{"节点满足亲和与污点容忍?"}
        D1 -->|"是且无 Pod"| P1["注入 NodeAffinity 创建 Pod"]
        D1 -->|"否且有多余 Pod"| D2["删除该节点 Pod"]
    end

    subgraph JB["Job 控制循环"]
        C["对比 completions 与成功数"] --> J1{"已成功数是否达标?"}
        J1 -->|"未达标"| P2["按 parallelism 补齐或退避重试"]
        J1 -->|"已达标"| J2["停止新建并进入 Complete 终态"]
    end

    subgraph CJ["CronJob 控制循环（约每 10s 扫一次）"]
        S["核对 schedule 与 lastScheduleTime"] --> K1{"已到点且符合并发策略?"}
        K1 -->|"是"| P3["派生一个新 Job 对象"]
        K1 -->|"否"| K2["跳过调度或替换旧 Job"]
    end

    P1 --> API[("Kubernetes API Server")]
    P2 --> API
    P3 --> API

    classDef loop fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef act fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class N,D1,C,J1,S,K1 loop
    class P1,D2,P2,J2,P3,K2 act
    class API api
```

图 1 DaemonSet、Job 与 CronJob 三类控制器截然不同的期望态输入与协调流向

从上图中不难看出，尽管三类控制器在 `pkg/controller/` 下遵循着完全一致的 Informer 事件驱动与调谐循环骨架，但各自对账的参照物已经彻底分道扬镳。为了让你在选型时一眼看清四类工作负载的差异，我把 Deployment 与今天这三位主角的核心契约整理在了下面这张对照表里：

| 工作负载对象 | 期望态的基准锚点 | 容器 `exit 0` 含义 | 支持的 `restartPolicy` | 是否存在运行终态 | 模板变更后的更新模型 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Deployment | 固定整数 `spec.replicas` | 进程异常退出，触发重建 | 仅 `Always` | 无终态，长期常驻 | 新旧 ReplicaSet 交替滚动 |
| DaemonSet | 合格节点集合，每节点 1 个 | 进程异常退出，触发重建 | 仅 `Always` | 无终态，随节点共存 | `ControllerRevision` 逐节点替换或 `OnDelete` |
| Job | 累计 `completions` 次成功退出 | 单个子任务成功完成 | 仅 `Never` 或 `OnFailure` | 有终态（`Complete` / `Failed`） | 不支持原地滚动，失败按策略重建 |
| CronJob | cron 表达式与调度时刻表 | 由派生出的 Job 决定 | 由 `jobTemplate` 决定 | 自身常驻，派生 Job 有终态 | 修改模板仅作用于后续新派生的 Job |

## DaemonSet 如何守护每个节点：从绕过调度器到交还 NodeAffinity 算账

搞清楚了顶层语义边界之后，我们先把目光聚焦到第一个角色：DaemonSet。

在一个真实的 Kubernetes 集群里，总有一批组件天生就属于宿主机级别的基础设施，比如收集整台机器所有容器标准输出日志的 Fluent Bit 或 Grafana Alloy、监控节点 CPU 与磁盘指标的 `node-exporter`、负责搭建容器跨主机网络的 CNI 插件（如 Calico、Cilium Agent），以及 CSI 存储插件运行在每个节点上的 Node 组件。

这些组件的共同特点在于：它们必须覆盖每一台合格宿主机，既不能少一台留下监控盲区，也不能在同一节点多跑一份引发端口冲突。

刚接触 Kubernetes 时，有些工程师会觉得：「如果我集群里有 10 台机器，那我直接写一个 `replicas: 10` 的 Deployment，再加上按主机名打散的 `podAntiAffinity`，不也能凑出每台机器一个的效果吗？」

试一下你就会发现，这条路在两个层面上完全走不通：一方面，`replicas: 10` 是计数语义而不是节点集合覆盖语义，只要明天运维把集群扩到 12 台机器，第 11 和第 12 台新机器上就会出现监控和网络真空；另一方面，当新加入的节点带了维护污点，或者某台大规格机器被业务 Pod 抢占填满时，基于固定数量的 Deployment 根本无法表达「只要有一台合格节点存在，就必须把守护进程落上去」的强绑定关系。

真正理解 DaemonSet 底层原理的关键，在于看清它历史上一次极其重要的调度架构演进：**从直接填 `nodeName` 绕过调度器，到注入 `NodeAffinity` 交还默认调度器统一算账**。

在 Kubernetes v1.12 之前的早期版本里，DaemonSet 控制器的实现非常直接：它列出所有满足选择器条件的节点，一旦发现某个节点 `worker-17` 上还没有自己的 Pod，控制器就直接创建一个 `spec.nodeName: "worker-17"` 已经写死的 Pod 发给 API Server。

根据我们在调度流程里建立的认知，只要一个 Pod 的 `spec.nodeName` 字段不为空，默认的 `kube-scheduler` 就会直接跳过它，节点上的 kubelet 看到归属于自己的 `nodeName` 后直接动手拉起容器。

可是这种绕开调度器的直通做法，在生产集群规模做大之后立刻暴露出了三个难以收拾的隐患：

第一个隐患是资源账本彻底算不准。默认调度器判断一台宿主机还能不能塞下新业务 Pod 时，依据的是由自己调度或节点上已记录的所有 Pod 的 `resources.requests` 总和；而早期由 DaemonSet 控制器直接写死 `nodeName` 塞进来的 Pod，在抢占逻辑、高密度竞态调度以及全局资源视图里脱离了调度器的统一管理，非常容易在已经接近满载的节点上引发大家一起被宿主机内核 OOM Killer 干掉的连环事故。

第二个隐患是可观测性完全割裂。普通 Pod 放不上去时会老老实实停在 `Pending` 状态并吐出明确的 `FailedScheduling` 事件告诉你缺内存还是端口冲突，而直接写 `nodeName` 的 DaemonSet Pod 永远不会处于 `Pending`，一旦资源不足或端口冲突，它会直接在 kubelet 侧报错退回，甚至让整台节点卡死在无法定位的异常循环里。

第三个隐患是无法参与统一的优先级与抢占（Preemption）。假如节点已经被低优先级的离线测试任务塞满，当一个标注了 `system-node-critical` 最高优先级的 CNI 或日志 DaemonSet 需要部署上去时，如果它根本不进调度器队列，调度器就永远不会触发「驱逐低优先级业务 Pod、给高优先级系统守护进程腾位置」的抢占动作。

于是，Kubernetes 社区通过 KEP-548（`ScheduleDaemonSetPods`，v1.11 Alpha，v1.12 Beta 默认开启并随后转正）彻底重构了这一机制，直接删掉了 DaemonSet 控制器里写 `nodeName` 的旧代码。

如果把源码树里 `pkg/controller/daemon/daemon_controller.go` 的调谐主逻辑拆解成伪代码，你会清楚地看到 DaemonSet 控制器在每一轮循环里究竟是怎样把「节点集合」翻译成调度请求的：

```go
func syncDaemonSet(ds *appsv1.DaemonSet) error {
    nodes, _ := nodeLister.List(labels.Everything())
    for _, node := range nodes {
        // 1. 检查节点标签、nodeAffinity 以及污点与容忍是否匹配（不检查节点实时资源余量）
        wantToRun, shouldSchedule := nodeShouldRunDaemonPod(node, ds)
        currentPods := getDaemonPodsOnNode(node, ds)

        if wantToRun && shouldSchedule && len(currentPods) == 0 {
            // 2. 缺失守护 Pod：动态生成 Pod，自动注入 NodeAffinity(metadata.name=node.Name) 与 7 条默认容忍
            pod := newPodWithNodeAffinityAndDefaultTolerations(ds.Spec.Template, node.Name)
            podsToCreate = append(podsToCreate, pod)
        } else if !wantToRun && len(currentPods) > 0 {
            // 3. 节点不再符合条件（如节点标签被摘除）：将多余 Pod 纳入删除列表（即 numberMisscheduled）
            podsToDelete = append(podsToDelete, currentPods...)
        }
    }
    // 4. 并发执行创建与删除，随后按 ControllerRevision 推进滚动更新
    return manageAndRollingUpdate(ds, podsToCreate, podsToDelete)
}
```

把上面这四步顺一遍，有两个平时极易被忽视的细节就会立刻浮出水面：第一，控制器自己只检查标签、亲和性与污点，压根不核算宿主机还剩多少 CPU 和内存，资源可行性全权交给后端的默认调度器算账；第二，如果某台节点的标签后来被运维修改导致不再符合筛选条件，控制器会在第 3 步识别出 `numberMisscheduled`（错误调度数）大于 0，并把这只不再该待在这台机器上的守护 Pod 自动删掉。

而在现代 Kubernetes 集群里，当 DaemonSet 控制器决定必须在 `worker-17` 节点上运行一个副本时，它不再自己动手写 `nodeName`，而是巧妙地在创建 Pod 时动态往 `spec.affinity.nodeAffinity` 里注入了一段只匹配特定主机名的硬亲和性规则，随后把这只 `spec.nodeName` 依然为空的 Pod 正常放进 `kube-scheduler` 的待调度队列里。

我们可以用 `kubectl get pod <ds-pod> -o yaml` 把一个真实运行中的 DaemonSet Pod 导出来，亲眼看一看控制器替它注入的那段亲和性声明与默认容忍：

```yaml
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
        - matchFields:
          - key: metadata.name
            operator: In
            values:
            - worker-17
  tolerations:
  - effect: NoExecute
    key: node.kubernetes.io/not-ready
    operator: Exists
  - effect: NoExecute
    key: node.kubernetes.io/unreachable
    operator: Exists
  - effect: NoSchedule
    key: node.kubernetes.io/disk-pressure
    operator: Exists
  - effect: NoSchedule
    key: node.kubernetes.io/memory-pressure
    operator: Exists
  - effect: NoSchedule
    key: node.kubernetes.io/pid-pressure
    operator: Exists
  - effect: NoSchedule
    key: node.kubernetes.io/unschedulable
    operator: Exists
  - effect: NoSchedule
    key: node.kubernetes.io/network-unavailable
    operator: Exists
```

把目光停在上面的 `affinity` 和 `tolerations` 两段输出上，你会立刻看懂这套设计是如何把节点锁定与调度器通用规则严丝合缝地拧在一起的：

在 `nodeAffinity` 部分，控制器通过 `matchFields` 精确锁死了 `metadata.name In ["worker-17"]`，这就意味着调度器在 `PreFilter` 阶段一秒之内就会把全集群上千台机器的候选列表直接缩窄成 `worker-17` 这一台唯一节点，随后照常运行 `NodeResourcesFit`、`NodePorts`、`TaintToleration` 等全部标准过滤器——如果 `worker-17` 资源真不够，这只 Pod 就会老老实实变成 `Pending` 并记录 `FailedScheduling` 事件；如果这只 DaemonSet 配了 `priorityClassName: system-node-critical`，调度器就会触发标准抢占逻辑把低优先级业务 Pod 踢走给它腾空间（注意你在 DaemonSet 模板里自己写的 `preferredDuringScheduling` 软亲和在单个目标节点场景下是没有比较意义的，真正筛选哪些节点该跑 DaemonSet 靠的是 `nodeSelector` 与硬亲和）。

而下面的 `tolerations` 部分则揭示了 DaemonSet 能够「穿透节点故障与压力」的秘密。除了需要你手工在模板里显式声明对控制面节点污点 `node-role.kubernetes.io/control-plane:NoSchedule`（或早期版本的 `node-role.kubernetes.io/master`）的容忍以便在 Master 节点也覆盖监控与网络组件之外，DaemonSet 控制器还会为每一个 Pod 自动补齐上面展示的七条默认容忍：

两条针对 `not-ready` 和 `unreachable` 的无限期 `NoExecute` 容忍，确保节点短暂网络波动或处于未就绪状态时，已经跑在节点上的 CNI 网络插件和日志采集器不会被节点控制器驱逐掉——因为一旦把 CNI 也赶走了，这台节点就彻底失去了自愈通信的可能；三条针对磁盘、内存和 PID 压力的 `NoSchedule` 容忍，外加一条针对人工执行 `kubectl cordon` 标记为 `unschedulable` 不可调度的 `NoSchedule` 容忍，保证哪怕一台机器已经禁调业务 Pod 或正面临内存压力，守护进程依然能部署上去收集排障证据；以及当 Pod 声明了 `hostNetwork: true` 时额外附带的 `network-unavailable:NoSchedule` 容忍，专门解决「节点刚启动网络还没通，而恰恰需要 CNI Pod 调度上去才能配通网络」的死锁悖论。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant K as "新节点 kubelet"
    participant API as "API Server"
    participant NC as "节点控制器"
    participant DS as "DaemonSet 控制器"
    participant SCH as "默认调度器 kube-scheduler"

    K->>API: "1. 注册 Node（初始 Ready=False）"
    NC->>API: "2. 打上 not-ready:NoSchedule 污点"
    DS->>API: "3. Watch 到新 Node，创建 Pod 并注入 NodeAffinity + 7 条默认容忍"
    SCH->>SCH: "4. 过滤节点：若无 not-ready:NoSchedule 容忍（如普通采集器），暂留 Pending"
    Note over DS,SCH: "若是带 network-unavailable 容忍且显式容忍 not-ready 的 CNI，此时直接调度拉起"
    K->>API: "5. CNI 就绪，Node 上报 Ready=True"
    NC->>API: "6. 摘除 not-ready 污点"
    SCH->>API: "7. 重新过滤通过，将 nodeName 绑定至该节点"
    K->>K: "8. kubelet 拉起监控与日志 DaemonSet Pod"
```

图 2 新节点加入集群时 DaemonSet Pod 通过 NodeAffinity 与默认调度器配合落地的完整时序

如上图所示，这里面藏着一个在写 DaemonSet 清单时极易犯错的语义陷阱：很多人看到默认容忍里已经有了 `node.kubernetes.io/not-ready:NoExecute`，便误以为「在 NotReady 的节点上也一定能调度新的普通 DaemonSet Pod」，或者反过来在模板里随手抄了一段带有 `tolerationSeconds: 300` 的 `not-ready` 容忍配置。

实际上，`NoExecute` 容忍管的是「已经在运行的 Pod 不被驱逐」，并不等价于允许在带有 `not-ready:NoSchedule` 污点的新节点上调度；而一旦你在模板里显式写了一个带 `tolerationSeconds: 300` 的同名条目，就会把控制器原本送给你的「无限期容忍」覆盖成「5 分钟后照样驱逐」，导致节点稍微失联五分钟，上面的日志与网络组件就被连根拔起。

接下来，我们看一份真正经得起生产环境考验的节点级日志采集或网络守护 DaemonSet 清单：

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: node-log-agent
  namespace: kube-system
spec:
  selector:
    matchLabels:
      app: node-log-agent
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 1
      maxSurge: 0
  template:
    metadata:
      labels:
        app: node-log-agent
    spec:
      hostNetwork: true
      dnsPolicy: ClusterFirstWithHostNet
      priorityClassName: system-node-critical
      tolerations:
        - key: node-role.kubernetes.io/control-plane
          effect: NoSchedule
      containers:
        - name: agent
          image: registry.example.com/log-agent:v2.1.4
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              memory: 256Mi
          volumeMounts:
            - name: pod-logs
              mountPath: /var/log/pods
              readOnly: true
      volumes:
        - name: pod-logs
          hostPath:
            path: /var/log/pods
            type: Directory
```

这段配置里浓缩了 DaemonSet 运维中最重要的四条经验法则，每一条背后都踩过真实生产故障：

第一条法则是如实申报 `resources.requests` 与 `priorityClassName: system-node-critical`。记住 DaemonSet 会在全集群每台节点上固定划走一笔资源账（假如你有 120 个节点，每台上的 CNI、监控、日志加起来申请 256MiB 内存，那么全集群就有 30GiB 内存被永久预留给了守护层）；如果为了省配额把 `requests` 写成 `10Mi` 而实际吃 200Mi，且不配高优先级类，当宿主机发生 `MemoryPressure` 时，kubelet 按 QoS 驱逐顺序会优先把「超用最狠的 `Burstable` 守护进程」先杀掉，让你在节点最需要排障数据时瞬间失去日志和监控视野。更稳妥的容量治理做法，是把节点上的「系统守护层」与「业务负载层」分开算账：除了为关键 DaemonSet 绑定 `system-node-critical` 或 `system-cluster-critical` 优先级类之外，还应当在 kubelet 配置好 `system-reserved` 与 `kube-reserved` 资源预留，并按生产实测的 P95 内存水位如实填写 `requests`，从源头避免节点内存超卖引发的守护进程与业务 Pod 互相挤兑。

第二条法则是收窄 `hostPath` 的权限边界。由于 DaemonSet 往往要读宿主机的 `/var/log/pods` 或 CRI Socket，而 `hostPath` 完全绕过了 PV/PVC 的配额与生命周期管控且会被 Pod Security Admission 的 `restricted` 基线拦截，因此不仅应当将此类组件部署在 `kube-system` 等受控命名空间，还必须做到能只读就设 `readOnly: true`、尽量挂载最小子目录（挂 `/var/log/pods` 而不是 `/`），并显式声明 `type: Directory` 防止路径拼错时 kubelet 悄悄建出一个空目录掩盖故障。

第三条法则是 `hostNetwork: true` 下的 DNS 与端口盲区。一旦开启 `hostNetwork: true` 直接接入宿主机网络栈，一方面容器不再声明 `hostPort`，调度器的 `NodePorts` 过滤器根本不知道它占用了宿主机上的 `:9100` 端口，若两个 `hostNetwork` 组件抢了同一端口就会在节点上直接报 `Address already in use` 崩溃；另一方面 Pod 的 DNS 解析策略会被默认退化为宿主机的 `/etc/resolv.conf`，如果容器需要解析 `loki-gateway.logging.svc.cluster.local` 等集群内服务域名，就必须显式写上 `dnsPolicy: ClusterFirstWithHostNet`。

第四条法则是 DaemonSet 的滚动更新与 `ControllerRevision` 回滚机制。和 StatefulSet 一样，DaemonSet 也借用了 `ControllerRevision` 对象（带有 `controller-revision-hash` 标签）来记录每一次 PodTemplate 的修订历史，支持用 `kubectl rollout history ds/node-log-agent -n kube-system` 查看变更记录并用 `kubectl rollout undo` 回退上一版；同时我们可以用 `kubectl get ds` 实时观察它的五个关键数字：

```bash
$ kubectl get ds -n kube-system node-log-agent -o wide
NAME             DESIRED   CURRENT   READY   UP-TO-DATE   AVAILABLE   NODE SELECTOR   AGE
node-log-agent   120       120       118     95           118         <none>          45d
```

在上面这行输出里，`DESIRED`（120）代表符合规则的节点总数，`UP-TO-DATE`（95）代表已经换成新模板的节点数，而 `READY`（118）小于 `DESIRED` 则说明有两台节点上的守护 Pod 没就绪（此时如果默认 `maxUnavailable: 1`，整批滚动更新就会被这两台坏节点死死卡住不再推进）。

尤其容易踩坑的一种情况是节点故障变为 `NotReady` 而节点对象本身尚未从集群删掉：此时失联节点上的旧 DaemonSet Pod 对象依然挂在 API Server 里，导致 `numberUnavailable` 持续大于 0，DaemonSet 控制器却因为看到该节点上已经有一个 Pod 对象存在而既不替补、也不放行其他健康节点的滚动更新——想要解锁停滞，必须先确认节点真实状态并将其从集群摘除。

**DaemonSet 的 `maxUnavailable` 计数单位是节点，且使用 `hostNetwork` 时绝不能把 `maxSurge` 设为大于 0。**

为什么会这样呢？我们可以直接对比一下下面这张图里的两条路径：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph S0["maxSurge=0（默认：先删后建）"]
        A1["1. 删除节点上的旧守护 Pod"] --> A2["2. 短暂监控/网络真空期"]
        A2 --> A3["3. 在同节点创建新版本 Pod"]
        A3 --> A4{"新 Pod Ready?"}
        A4 -->|"是"| A5["推进下一个节点"]
        A4 -->|"否"| A6["停在该节点，爆炸半径可控"]
    end

    subgraph S1["maxSurge=1（先建后删）"]
        B1["1. 在同节点并发创建新 Pod"] --> B2{"是否绑定固定宿主端口?"}
        B2 -->|"无端口争用"| B3["2. 新 Pod Ready 后再删旧 Pod"]
        B3 --> B4["全程无守护能力真空"]
        B2 -->|"hostNetwork / hostPort 撞车"| B5["新 Pod 绑定端口失败卡死更新"]
    end

    classDef safe fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class A1,A3,A4,A5,B1,B2,B3,B4 safe
    class A2,A6 warn
    class B5 bad
```

图 3 DaemonSet 滚动更新时 `maxSurge=0` 与 `maxSurge=1` 在同节点替换阶段的路径对比

从上图中不难看出，在 `maxSurge=1` 下控制器为了消除节点的短暂守护空白，会先在同一台宿主机上拉起新 Pod、等它就绪后再删旧 Pod；如果你的组件用到了 `hostNetwork` 且监听固定端口（比如 CNI 的健康检查端口或 `node-exporter` 的 `:9100`），新旧两只容器同时站在同一套宿主机网络命名空间里一定会撞端口死锁。只有不绑固定宿主端口的采集组件才适合开 `maxSurge: 1`；而像 CNI 这类组件不仅要老实保持 `maxSurge: 0`、`maxUnavailable: 1`，在需要严格人工分批验证或线上应急止损时，还可以把更新策略切换成 `updateStrategy.type: OnDelete`。切换成 `OnDelete` 之后，控制器会立刻停止自动替换余下节点的旧 Pod，只有当你手工删掉某台机器上的旧 Pod 时才会按新模板重建；不过这种人工节奏也有明显代价，后续必须靠比较 `status.updatedNumberScheduled` 与 `status.desiredNumberScheduled` 的差值来核对究竟还有多少台机器留在旧版本上，否则很容易因为漏删而长期处于多版本混跑状态。此外还需格外小心一点——DaemonSet 回滚只回滚容器模板，并不会自动清理旧版 CNI 已经在宿主机磁盘 `/etc/cni/net.d` 或 `iptables` 里写下的副作用，容器启动脚本自身必须具备幂等修复能力。

同时我们也要看清 DaemonSet 自身的能力边界：第一，它只能表达「每个合格节点运行一个」，既无法表达「每个节点两个」，也无法在同一个 DaemonSet 里对不同硬件机型下发差异化参数，遇到这种需求只能拆成带不同 `nodeSelector` 的多个 DaemonSet；第二，在集群刚自举引导的最初阶段（正如我们在第 2 篇介绍 `kubeadm` 时看到的），连 `kube-apiserver` 和控制面本身都还没跑起来，自然没法靠 DaemonSet 去拉起控制面组件，所以 `kube-apiserver`、`etcd` 以及部分引导阶段的基础进程必须依赖宿主机 `systemd` 或 `Static Pod` 静态清单启动。

## Job 编排模型：completions、parallelism 与 Indexed Job 的静态分片

讲完了与节点共进退的 DaemonSet，现在我们转向另一大类截然不同的需求：运行至完成（Run-to-Completion）的离线批处理任务。

在现代云原生集群里，跑批处理的场景比比皆是——每天凌晨的数据清洗与报表汇总、上线前的数据库表结构迁移、或者动辄调用成百上千张 GPU 卡进行模型断点微调与批量推理。这类任务全部交由 `batch/v1` API 组下的 `Job` 控制器来掌舵。

为了彻底接住「成功退出即终点」这套契约，Job 在 Pod 模板的校验上立下了第一条铁律：**在 Job 管理的 Pod 模板里，`spec.restartPolicy` 只能填 `Never` 或 `OnFailure`，填 `Always` 会被 API Server 直接拒绝。**

虽然 `Never` 和 `OnFailure` 都能用来表达批处理重试，但两者在调度行为与故障排查体验上却有着截然不同的表现：

当你选择 `restartPolicy: OnFailure` 时，如果业务脚本因为连不上远端数据库而返回了非零退出码，kubelet 会直接在原宿主机上原地重启同一个容器，Pod 对象还是那一个，只是 `RESTARTS` 计数不断往上涨。在现代 Kubernetes 实现里，不仅 `Failed` 相位的 Pod 数量会消耗 `backoffLimit`，处于 `Pending`/`Running` 的 Pod 内部容器原地重启次数同样会被计入 `backoffLimit`——这意味着一台节点里连一个 `Failed` Pod 都看不到，Job 却突然因为 `RESTARTS` 触顶被直接判死，而且连续崩溃覆盖现场后，`kubectl logs` 默认只看得到最后一次日志（必须加 `--previous` 才看得到上一轮），排障线索极易丢失。

而当你选择 `restartPolicy: Never` 时，容器只要非零退出，这只 Pod 就立刻锁定在 `Failed` 终态再也不动，Job 控制器看到失败 Pod 后会重新创建出一只全新的 Pod（甚至调度到另一台健康节点上），原来的那只 `Failed` Pod 和它完整的工作现场、标准输出日志全都原封不动地留在集群里等你慢慢查验。因此，除非有极其特殊的本地磁盘缓存复用需求，在生产环境编写 Job 模板时，优先使用 `restartPolicy: Never` 往往是保留故障现场最稳妥的选择。

搞清楚单只 Pod 失败时怎么办之后，接下来就要看 Job 控制器如何通过两个核心旋钮——`completions`（期望成功总次数）和 `parallelism`（最大并发 Pod 数）——编排大规模并行批处理任务。根据这两个字段的不同组合，Job 可以演化出三种截然不同的执行模型：

第一种是单实例任务（`completions: 1`、`parallelism: 1`，也是不填时的默认值），常用于数据库迁移脚本或一次性环境检查，拉起一个 Pod 跑出 `exit 0` 即告收工。

第二种是固定完成数的非索引并发任务（比如 `completions: 10`、`parallelism: 3`），控制器最多同时维持 3 只并行运行的 Pod，每当有 Pod 退出 0 就给成功计数器加一并再补一只，直到累计凑够 10 次 `exit 0` 为止；如果你把 `completions` 留空（`null`）只设置 `parallelism: 3`，则会进入「工作队列模式」——三个 Worker 并发从外部 Redis 或 RabbitMQ 队列领任务，一旦有任何一个 Worker 看到队列空了并 `exit 0` 退出，控制器就立刻停止新建 Pod，等剩余活跃 Worker 收尾后宣告整个 Job 完成（注意这种模式下，如果某台 Worker 因为队列服务端短暂网络抖动误以为队列为空而退出 0，整个 Job 就会提前收工丢掉剩余数据，所以外部队列客户端必须严格区分「队列真为空」与「队列连接失败」）。

不过，上面这种「所有 Worker 长得一模一样」的 NonIndexed 模型，在面对「100 万行数据按分片号切片处理」或者「分布式训练需要 0 号到 7 号 Worker 各司其职」的场景时却显得非常笨重：如果不用外部队列服务分发任务编号，8 个同时启动的 Pod 压根不知道自己到底该算第几片数据。

为此，Kubernetes 在 v1.21 引入、并在 v1.24 正式进入 GA 的 Indexed Job（索引化作业）机制（设置 `completionMode: Indexed`）彻底填平了这个短板。

我们直接来看一段结合了静态分片和 Headless Service 成员发现的真实 Indexed Job YAML：

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: shard-reindex
spec:
  completions: 8
  parallelism: 4
  completionMode: Indexed
  backoffLimit: 4
  template:
    spec:
      restartPolicy: Never
      subdomain: shard-svc
      containers:
        - name: worker
          image: registry.example.com/reindexer:v2.4
          command:
            - "/bin/sh"
            - "-c"
            - "reindexer --shard=${JOB_COMPLETION_INDEX} --total=8"
```

提交上面这份 YAML 后，我们可以用 `kubectl get pods` 和 `kubectl describe` 观察一下 Indexed Job 给每个并行 Worker 注入的确定性身份：

```bash
$ kubectl get pods -l job-name=shard-reindex -o custom-columns='NAME:.metadata.name,INDEX:.metadata.annotations.batch\.kubernetes\.io/job-completion-index,STATUS:.status.phase'
NAME                    INDEX   STATUS
shard-reindex-0-k8x2p   0       Succeeded
shard-reindex-1-m9v4t   1       Running
shard-reindex-2-p3n7w   2       Running
shard-reindex-3-r5q1z   3       Running
shard-reindex-4-v2h6n   4       Running
```

从上面的输出可以清晰看到，控制器不再仅仅维护一个干巴巴的「成功次数整数」，而是维护了一个从 `0` 到 `completions - 1`（即 `0..7`）的索引完成集合。

当控制器拉起每个 Worker 时，会同时通过四条通道把它的专属编号传递进去：Pod 注解 `batch.kubernetes.io/job-completion-index`、同名标签（Kubernetes v1.28+ `PodIndexLabel` 默认开启）、Pod 主机名 `shard-reindex-<index>`（配合同命名空间的 Headless Service `shard-svc`，彼此直接用 `shard-reindex-0.shard-svc` 互相建立 MPI 或参数服务器通信），以及容器内最直接好用的环境变量 `JOB_COMPLETION_INDEX`。

等到 `0` 号分片顺利跑完 `exit 0`，控制器立刻释放并发名额并补起 `4` 号分片；如果 `2` 号分片中途因为某台节点被抢占而失败了，控制器只会按指数退避重新拉起一只同样带着 `JOB_COMPLETION_INDEX=2` 的新 Pod 补算第 2 号分片，绝不会错乱其他已经算完的索引。只有当 `0` 到 `7` 这八个索引中的每一个都至少拿到了一个成功退出的 Pod，整个 Job 才会宣告进入 `Complete` 终态。

不过，这里有一条写在官方文档字缝里、却直接关系到账务与数据准确性的核心边界必须牢记：**无论是 NonIndexed 还是 Indexed Job，Kubernetes 提供的都只是「至少一次（At-Least-Once）」的执行语义，而不是「恰好一次（Exactly-Once）」。**

为什么控制器明明认真记了数，还是可能把同一个索引跑两遍呢？原因就出在分布式系统的经典通信裂隙上：设想 `JOB_COMPLETION_INDEX=2` 的 Pod 其实已经算完了全部逻辑并且正准备退出，偏偏就在容器退出前上报状态的那一秒，这台宿主机突然和 API Server 断网失联（或者节点内核瞬间宕机、控制器在更新完 Job 状态前发生主备切换重启）。在控制器眼里，它并没有收到 `2` 号分片的成功确认，于是在判定旧 Pod 失联后，果断在另一台健康机器上又拉起了一只全新的 `JOB_COMPLETION_INDEX=2` Pod 把第 2 号分片重算了一遍。

**这意味着，任何跑在 Kubernetes Job 里的业务逻辑都必须保证幂等性**——例如写数据库时利用唯一索引做 Upsert 覆盖、写对象存储时输出到按 `JOB_COMPLETION_INDEX` 命名的确定性对象键做覆盖写，而绝对不能把 `completions: 1` 的 Job 当成分布式互斥锁来用。

在下面这张 Job 状态机流转图里，你可以把挂起（`suspend`）、重试、`SuccessCriteriaMet` 与 `Complete` 终态清理的完整转换关系梳理清楚：

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> Active: "创建 Job（默认 suspend=false）"
    Active --> Suspended: "spec.suspend 设为 true，终止活跃 Pod"
    Suspended --> Active: "恢复为 false，重置 startTime 计时"
    Active --> Active: "Pod 失败未触顶（10s 起指数退避重建，上限 6min）"
    Active --> SuccessCriteriaMet: "所有目标或全部 Index 成功"
    Active --> FailureTarget: "耗尽 backoffLimit / 超出 activeDeadlineSeconds / 命中 FailJob"
    SuccessCriteriaMet --> Complete: "全部运行中 Pod 终止且清掉 Finalizer"
    FailureTarget --> Failed: "全部运行中 Pod 终止且清掉 Finalizer"
    Complete --> [*]: "ttlSecondsAfterFinished 到期级联清理"
    Failed --> [*]: "ttlSecondsAfterFinished 到期级联清理"
```

图 4 Job 控制器从 Active、挂起恢复到 SuccessCriteriaMet/FailureTarget 终态的完整状态机

值得一提的是状态机里 `SuccessCriteriaMet` 到 `Complete`（以及 `FailureTarget` 到 `Failed`）之间的短暂过渡窗口：控制器会先把 `SuccessCriteriaMet` 条件写上并着手终止还在收尾或滞留的 Pod，直到所有相关 Pod 真正进入终态、退出宽限期走完之后，才最终把 `Complete` 条件写上去。如果你的外层工作流引擎需要第一时间感知成功以触发下游任务，盯住 `SuccessCriteriaMet` 会比死等 `Complete` 更早收到信号，但如果要立刻读取必须由所有 Pod 完全退出刷完的文件输出，则应当以 `Complete` 为准。

## 精细化失败治理与对象回收：Pod Failure Policy、TTL 与 Finalizer

顺着图 4 里的 `FailureTarget` 分支往下走，我们马上就会碰到一个在大型批处理和 AI 算力集群里价值极高、却在早期长期困扰运维工程师的痛点。

在早期的 Kubernetes 版本里，控制 Job 容错的手段极其粗糙，手里只有两根大棒：一根是 `spec.backoffLimit`（默认 `6` 次），每次失败后按 `10s → 20s → 40s ...` 指数退避，单次退避上限 6 分钟，只要累计失败达到 6 次就把整个 Job 判死；另一根是 `spec.activeDeadlineSeconds`，给整个 Job 设定一条从 `status.startTime` 起算的绝对存活时间红线，只要超时无论成功多少直接强杀所有 Pod 并把 Job 标为 `DeadlineExceeded` 失败。

说到 `activeDeadlineSeconds`，顺带提醒一个非常隐蔽的 YAML 书写错位：这个字段在 `Job.spec` 和 `PodTemplate.spec` 下面同时存在。如果你把它写在了 `Job.spec` 下，它管的是整个批处理作业的最长存活时间（且优先级高于 `backoffLimit`）；而如果你不小心多缩进了两层把它写进了 `spec.template.spec` 下面，它就变成了「单个 Pod 最多跑这么久」，一旦超时 Pod 会被 kubelet 干掉，紧接着 Job 控制器把它当成一次失败再重新起一只新 Pod，让长任务陷入「每次刚跑到一半就被杀、杀完又重头再跑」的死循环。而且就算没配错位置，只要 Job 中途遇到过 `spec.suspend: true` 挂起再恢复，它的 `status.startTime` 也会被重新刷新，从而重置超时计时器。

同时还要注意两种不会消耗 `backoffLimit` 的隐蔽卡顿：当 Pod 因为集群资源不足停在 `Pending` 无法调度，或者因为镜像 tag 拼错卡在 `ImagePullBackOff` 时，容器压根没有运行退出过，所以 `backoffLimit` 一点都不会被消耗；如果这样的 Job 没有配置 `activeDeadlineSeconds` 给出硬超时限制，它就会以看似正常的 `Active` 状态在集群里静悄悄地挂上好几个星期。

不过，比超时和卡顿更让平台团队头疼的，是 `backoffLimit` 对所有失败「一视同仁」带来的两难困境。

假设你正在用 Indexed Job 跑一个需要占用 32 张 GPU 的百小时训练任务：一方面，底层低成本的竞价抢占实例（Spot Node）经常因为云厂商回收或者节点维护 `drain` 把某个 Worker 驱逐掉，这种外部基础设施抖动其实只要原地重建重试就能跑通，你希望系统能宽容地无限次重拉；另一方面，万一这次提交的 Python 代码里写错了命令行参数或者配置文件语法报错，容器一启动 2 秒钟就以 `exit 2` 或 `exit 78` 退出，这种确定性的业务代码 Bug 哪怕重试 100 次也绝不可能成功，你希望系统立刻失败并把昂贵的 GPU 释放出来通知工程师介入，而不是在那里傻等指数退避耗掉半个小时。

为了把「可重试的基础设施故障」与「不可重试的应用逻辑错误」彻底拆开，Kubernetes 借由 KEP-3329 在 v1.31 正式转正了 **`podFailurePolicy`**，让我们能够像写防火墙规则一样精准定义不同退出码与异常条件对应的处置动作。

我们直接看一份在生产批处理平台里标准落地的 `podFailurePolicy` YAML 配置：

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: gpu-train-batch
spec:
  completions: 16
  parallelism: 8
  completionMode: Indexed
  backoffLimit: 6
  activeDeadlineSeconds: 7200
  ttlSecondsAfterFinished: 3600
  podFailurePolicy:
    rules:
      - action: FailJob
        onExitCodes:
          containerName: trainer
          operator: In
          values: [2, 78]
      - action: Ignore
        onPodConditions:
          - type: DisruptionTarget
      - action: Count
        onExitCodes:
          operator: NotIn
          values: [0]
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: trainer
          image: registry.example.com/trainer:v3.2
          command: ["python3", "train.py", "--shard=$(JOB_COMPLETION_INDEX)"]
```

读懂这段配置时，你要把握它的匹配原则：控制器从上到下按顺序扫描 `rules` 数组，只要命中第一条符合条件的规则就立即执行对应动作并忽略后续规则。

第一条规则使用 `onExitCodes` 盯住 `trainer` 容器的退出码：只要业务进程吐出代表参数错误或配置非法的 `2` 或 `78` 号退出码，动作设为 `FailJob`——控制器连一次重试机会都不给，立刻把整个 Job 推进 `FailureTarget` 并终止所有还在运行的并行 Pod，及时止损。

第二条规则使用 `onPodConditions` 盯住集群组件打在 Pod 上的 `DisruptionTarget` 状态条件：无论是因为高优先级任务抢占、节点维护 `kubectl drain` 驱逐还是竞价节点回收，被中断的 Pod 都会带上这个条件，此时动作设为 `Ignore`——控制器立刻重建替补 Pod，却完全不消耗 `backoffLimit: 6` 的重试预算，从而让长任务从容扛过频繁的节点震荡。

第三条规则则是最后的安全垫，所有其他非零退出码一律走 `Count` 计入 `backoffLimit`。如果你还启用了较新版本的 `backoffLimitPerIndex`（允许为每个索引独立计算失败次数）配合 `maxFailedIndexes`，甚至还能在规则里使用第四种动作 `FailIndex`——试想一个拆成了 1000 个分片的批量数据回填任务，如果其中有 2 个分片正好撞上历史脏数据必定退出失败，传统全局 `backoffLimit` 要么会因为一个分片重试 6 次把整批 1000 个分片全部连坐判死，要么白白跑完之后依然返回整体失败；而借助 `backoffLimitPerIndex: 2` 和 `maxFailedIndexes: 5`，系统就能孤立并跳过少数坏分片，让其余 998 个分片顺利算完并保留清晰的失败索引列表供人工补算。而在只需要部分分片成功即可收工的蒙特卡洛模拟或 Leader-Worker 作业场景里，现代版本还提供了 `successPolicy` 允许按指定索引集合提前宣告整个 Job 成功。

在使用 `podFailurePolicy` 时，有三条非常硬的约束前提必须同时记住：

第一，Pod 模板里的 `restartPolicy` 必须严格设为 `Never`，因为如果设成 `OnFailure`，容器崩溃后会在原 Pod 内部原地重启，根本不会产生 `Failed` 相位的 Pod 对象供规则检查。

第二，只有当 Pod 真正进入 `Failed` 终态后规则才会生效（还在 `Terminating` 中的 Pod 会等待退出完成）。

第三，一旦你配置了 `podFailurePolicy`，Job 控制器的 `podReplacementPolicy` 默认值会自动从 `TerminatingOrFailed` 切换成 `Failed`——这条差异在 GPU 等稀缺资源集群里非常关键：假设你的 Job 配了 `parallelism: 2`、每个 Pod 申请 8 张 GPU，如果是传统的 `TerminatingOrFailed`，当其中一只 Pod 被驱逐进入 `Terminating` 优雅退出（还没有释放节点上的 GPU 卡）的瞬间，控制器就会迫不及待地拉起第 3 只替补 Pod，导致作业瞬间向调度器索要 `3 * 8 = 24` 张 GPU 进而撞破命名空间配额；而自动切换成 `Failed` 之后，控制器会老老实实等旧 Pod 彻底释放完宿主机资源变成 `Failed` 再拉替补，从而把并发资源峰值严格锁死在配额红线以内。

除了失败治理，批处理任务在跑完之后留下的「身后事」同样是大规模集群极易爆雷的盲区。

如果你什么清理参数都不写，一个 `Job` 在成功变成 `Complete` 或者失败变成 `Failed` 之后，Job 对象本身以及它创建出来的几十上百只 `Completed` / `Failed` 状态的 Pod 会永久留在 etcd 和节点视角里。

我曾见过一个生产集群，因为业务脚本每分钟创建一个不带自动清理的 Job，两周下来在集群里攒出了两万多个已终止的僵尸 Pod 对象：不仅每次执行 `kubectl get pods -A` 卡死十几秒、把 etcd 快照撑得巨大，而且处于终止态尚未被删除的 Pod 对象在很多节点配额核算口径下依然计入节点的 `maxPods` 名额，最终导致节点 CPU 和内存还空着一半、新 Pod 却报 `Too many pods` 死活调度不上去。

解决这个问题的标准答案，就是上面 YAML 里写上的 `ttlSecondsAfterFinished: 3600`（在 Kubernetes v1.23 正式 GA）。

这个字段由运行在 `kube-controller-manager` 里的 TTL-after-finished 控制器负责监控：无论 Job 最终落入 `Complete` 还是 `Failed`，控制器都会从它进入终态的那一刻开始倒计时；到期（例如 3600 秒即 1 小时）后自动删除这个 Job 对象，并通过垃圾回收器级联删光它名下的全部 Pod。如果在 CI/CD 场景下你已经把日志实时外送到了中心日志系统，甚至可以把它设为 `0` 实现「跑完即删」；反之，需要留给值班同学几个小时现场排查日志的批处理任务，则可以把 TTL 设成一个覆盖排查窗口的合理数值（比如 `3600` 或 `86400`），同时注意检查集群控制面的 `--controllers` 参数没有把 TTL 控制器误关掉，否则这个字段会静默不生效。

与此同时，在排查「为什么删掉一个 Job 时它的 Pod 却死活卡在 `Terminating` 删不掉」的问题时，你一定要认识从 Kubernetes v1.26 起全面铺开的 `batch.kubernetes.io/job-tracking` Finalizer。

早期 Job 控制器没有用 Finalizer 记账，万一某只 Pod 刚跑完还没来得及写进 Job 的 `status.succeeded` 就被人删了，或者控制器恰好重启了，计账就会彻底算乱；于是现代 Job 控制器在创建每只 Pod 时都会挂上一枚 `batch.kubernetes.io/job-tracking` Finalizer，必须等自己亲手把这只 Pod 的成功或失败账目核销并写回 Job Status 之后，才会移除这枚 Finalizer 放行 Pod 删除。

当你在终端里看到 Job 名下的 Pod 卡在 `Terminating` 状态迟迟不退时，可以用下面这条命令快速核验是不是卡在了记账 Finalizer 上：

```bash
$ kubectl get pod -l job-name=gpu-train-batch -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.deletionTimestamp}{"\t"}{.metadata.finalizers}{"\n"}{end}'
gpu-train-batch-0-9a4k2   2026-12-16T10:12:04Z   ["batch.kubernetes.io/job-tracking"]
```

如果输出里清清楚楚地挂着 `["batch.kubernetes.io/job-tracking"]` 而节点和容器运行时侧早已没有报错，那就说明容器本身其实早已退出，真正卡住删除流程的是 `kube-controller-manager` 里的 Job 控制器此刻选主异常、RBAC 权限被误改或正处于宕机状态，此时千万不要盲目用 `--force` 强杀 Pod，先把控制器恢复上线，它会自动完成核销并清理掉这些滞留对象。此外还要留意人工执行 `kubectl delete job` 时的级联删除习惯：直接用 `ttlSecondsAfterFinished` 触发删除或使用默认前景/后台级联策略可以一并带走所有 Pod，若在老旧脚本里误传了 `--cascade=orphan`，就会在集群里留下一批失去主人的僵尸 Pod 继续占着节点 `maxPods` 名额。

## CronJob 定时调度：并发策略、错过的补偿与时区陷阱

弄通了单次与并行批处理的 Job 模型，最后一个主角 CronJob 的设计就水到渠成了。如果说 Deployment 是长期在岗的保安，Job 是干完即走的工程队，那么 CronJob 就是挂在墙上的一张自动排班表：它自己完全不知道容器镜像是什么，也不直接管理任何一只 Pod，它唯一的职责就是在每个 cron 表达式命中的时刻，照着 `spec.jobTemplate` 模板向 API Server 提交一份全新的 `Job` 对象。

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: nightly-billing-reconcile
spec:
  schedule: "0 2 * * *"
  timeZone: "Asia/Shanghai"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 600
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      backoffLimit: 2
      activeDeadlineSeconds: 1800
      ttlSecondsAfterFinished: 86400
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: reconcile
              image: registry.example.com/billing:v1.9
```

上面这份清单看似只有三十几行，但在真实生产集群里，关于 CronJob 的静默事故几乎全集中在四个极其隐蔽的细节上。

第一个细节，是调度周期的精度与名称长度限制。运行在 `kube-controller-manager` 里的 CronJob 控制器并不是为全集群成千上万个任务各开一个精确到毫秒的定时器，而是每隔大约 10 秒轮询扫一遍全量 CronJob 对象，核对当前时间与 `status.lastScheduleTime` 之间有没有跨过新的调度时刻。这意味着 CronJob 天生允许几秒到十来秒的触发抖动，最小粒度也只有分钟，绝不要用它去卡「必须 00:00:00 整点抢跑」的硬实时窗口；此外，因为控制器要在 CronJob 名称后面拼接时间戳后缀生成 Job 名（而 Kubernetes 对象名上限为 63 个字符），所以 CronJob 自己的 `metadata.name` 长度被硬性限制在 52 个字符以内。

第二个细节，是 `concurrencyPolicy` 并发策略在长任务下的三种病理。当上一个周期创建的 Job 还没跑完，而时钟已经走到了下一个调度时刻，CronJob 提供了三种应对策略：

- `Allow`（默认值）：不管上一个任务有没有结束，到点就再创建一个新 Job 并发运行；
- `Forbid`：只要当前还有活跃的旧 Job 没结束，直接跳过本次调度（并计入一次错过）；
- `Replace`：毫不留情地向正在跑的旧 Job 发起删除（给里面的容器发 `SIGTERM` 走优雅停机），然后用新 Job 取而代之。

看起来选择很明确，可一旦集群数据量膨胀，导致单次任务的执行耗时超过了调度间隔（比如每 5 分钟调度一次，以前跑 2 分钟，最近数据量涨了 4 倍要跑 12 分钟），这三种策略会分别把系统推向三条截然不同的故障深渊：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    TRIG["任务真实耗时 > 调度间隔"] --> POL{"spec.concurrencyPolicy"}
    POL -->|"Allow（默认）"| ALW["每到间隔新增一只 Job<br/>并发数持续膨胀吃光节点配额"]
    ALW --> ALW2["后续 Job 堵在 Pending 形成积压雪崩"]

    POL -->|"Forbid"| FRB["到点发现旧 Job 未完即跳过本次"]
    FRB --> FRB2{"旧 Job 最终是否能结束?"}
    FRB2 -->|"能结束"| FRB3["旧 Job 结束瞬间补跑一次<br/>实际频率被悄悄拉稀一倍"]
    FRB2 -->|"永远卡死"| FRB4["后续全部周期永久静默跳过<br/>无红色告警但业务早已断档"]

    POL -->|"Replace"| RPL["到点即删除仍在跑的旧 Job<br/>启动新一轮 Job"]
    RPL --> RPL2["每一轮都在跑完前被下一轮杀死<br/>status.active 看似一直健康但从未成功过"]

    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef node fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class TRIG,POL,FRB2 warn
    class ALW,FRB,RPL node
    class ALW2,FRB3,FRB4,RPL2 bad
```

图 5 当任务耗时超过调度间隔时三种 `concurrencyPolicy` 引发的典型生产故障形态

从上图中不难看出，最阴险的莫过于 `Forbid` 和 `Replace` 制造的「静默失效」：`Forbid` 下如果任务彻底卡死，CronJob 对象自身没有任何红色状态字段表示「我正在跳过调度」；`Replace` 下每次轮换都显示有 Job 正在活跃运行，由于实现上 `Replace` 并不是取消未来任务，而是直接给旧 Job 的 Pod 发送 `SIGTERM` 强制中断正在跑的进程，如果任务本身不是幂等的（比如向外部系统发送了一半通知、或正在追加写对账流水），这种腰斩式替换不仅会留下难以清理的半成品脏数据，而且永远没有哪怕一轮真正跑出过 `Complete`。换句话说，对于不可并发且不能中途打断的任务，正确组合是选用 `Forbid` 搭配严格小于调度间隔的 `activeDeadlineSeconds` 超时控制，而不是图省事去开启 `Replace`。

所以，给周期性 CronJob 的 `jobTemplate.spec.activeDeadlineSeconds` 配上一个严格小于调度间隔的硬超时上限，并且同时用 `kubectl get cronjob` 或监控指标盯紧 `status.lastSuccessfulTime` 与当前时间的差值（一旦超过两个调度周期没推进立刻告警），是防止 CronJob 无声停摆的必备防线。

在实际排障时，只要把 `kubectl get cronjob` 的输出和事件拉出来对照一眼，就能立刻分辨任务是不是已经陷入了「看似在调度、实则早就停摆」的僵局：

```bash
$ kubectl get cronjob nightly-billing-reconcile
NAME                        SCHEDULE    TIMEZONE        SUSPEND   ACTIVE   LAST SCHEDULE   AGE
nightly-billing-reconcile   0 2 * * *   Asia/Shanghai   False     1        25h             14d

$ kubectl describe cronjob nightly-billing-reconcile | grep -E "Last|Events" -A 4
Last Schedule Time:     Tue, 15 Dec 2026 02:00:00 +0800
Last Successful Time:   Fri, 11 Dec 2026 02:14:22 +0800
Events:
  Type     Reason              Age   From                Message
  ----     ------              ----  ----                -------
  Warning  TooManyMissedTimes  12m   cronjob-controller  too many missed start times. Set or decrease .spec.startingDeadlineSeconds or check clock skew
```

把目光停在上面输出的 `Last Schedule Time`、`Last Successful Time` 以及底部的 `TooManyMissedTimes` 事件上：`ACTIVE` 依然显示有 `1` 个任务在跑、`Last Schedule Time` 也停在昨天凌晨，可 `Last Successful Time` 却已经冻结在四天之前，这就说明旧任务一直卡死未退导致 `Forbid` 连续跳过调度。如果巡检中发现某轮任务确实因为并发冲突或控制面故障被跳过了，需要手工补跑一次验证，直接执行一条 `kubectl create job manual-reconcile-01 --from=cronjob/nightly-billing-reconcile` 即可从现有模板一键派生出一次性 Job。

第三个细节，是 `startingDeadlineSeconds` 的双向开关作用与「错过 100 次」的历史分水岭。

假如控制面因为集群升级或故障停摆了两个小时，恢复之后，这段时间里错过的调度要不要补跑呢？`startingDeadlineSeconds` 管的就是这件事：如果设了 `600`，意味着「错过了计划时间超过 600 秒就别补了，直接跳过」；如果不设，控制器就会尝试去补跑错过的那一次。

**设置 `startingDeadlineSeconds` 还会把统计「错过多少次调度」的回溯窗口收缩为过去 `startingDeadlineSeconds` 秒之内。** 举个例子，如果控制面意外宕机了 30 分钟，一个每分钟执行一次的 CronJob 若没有设置 `startingDeadlineSeconds`，在控制面恢复瞬间控制器就会顺着历史账本补跑一大串过期请求压向 API Server；而设置了略大于调度间隔的值（但务必记住不要小于 10 秒，因为控制器每 10 秒才扫一次，设成 1 秒会导致作业永远赶不上窗口而被跳过），就能把历史旧账一笔勾销。

为什么要关心「统计错过了多少次调度」呢？因为 CronJob 控制器对单次计算允许错过的调度次数设了一个硬上限——100 次。在 Kubernetes v1.22 彻底切换为新版 `CronJobControllerV2` 之后，哪怕因为长任务阻塞或者长时间停机导致连续错过了超过 100 次调度，控制器会发出一条 `TooManyMissedTimes` 警告事件，丢弃更早的过期账单，但依然会为最近一次错过的时刻创建一个新 Job 让业务继续跑下去（从 Kubernetes v1.32 起还会在生成的 Job 上附上 `batch.kubernetes.io/cronjob-scheduled-timestamp` 注解标明它原本对应的计划时刻）；而在 v1.22 之前的旧实现里，一旦错过超过 100 次，控制器会抛出 `FailedNeedsStart` 并直接彻底罢工，一个 Job 都不再创建。

第四个细节，也是跨地域集群迁移时最容易中招的 `timeZone` 时区与夏令时陷阱。

**在未显式设置 `spec.timeZone` 时，CronJob 的调度时刻完全按 `kube-controller-manager` 所在宿主机或容器镜像的本地时区解释。** 很多云厂商托管的 Kubernetes 控制面默认运行在 UTC 时区，而你自己机房里部署的物理机节点却跑在东八区（`Asia/Shanghai`），同一份没有显式写 `timeZone` 的 CronJob YAML，今天发在托管集群上跑在早上 10 点，明天迁到自建机房就跑在了凌晨 2 点；更糟糕的是，有些同学照着 Linux `crontab` 的老习惯在 `schedule` 字符串第一行硬塞 `CRON_TZ=Asia/Shanghai`，这在 Kubernetes 里从未被支持过，API Server 会直接报错拒绝。

因此，自 Kubernetes v1.27 将 `spec.timeZone` 正式推进 GA 之后，在生产级清单里永远显式写上一行 `timeZone: "Asia/Shanghai"`（遵循 IANA 时区数据库标准名称）是唯一的稳妥做法；同时如果你的作业跑在启用了夏令时（DST）的欧美时区且恰好定在凌晨切换跳变点，春季跳表会导致那天消失的那一小时调度直接跳过、秋季回拨则会让重复出现的那一小时只触发一次，对财务与对账任务而言，这类日期边界必须提前避开。

最后再提醒两个与 CronJob 边界相关的工程收尾点：第一，CronJob 自带 `successfulJobsHistoryLimit`（默认保留最近 3 个成功 Job）和 `failedJobsHistoryLimit`（默认保留最近 1 个失败 Job），用来控制「最多留几条历史记录」；如果你同时又在 `jobTemplate.spec` 里写了 `ttlSecondsAfterFinished`，那么两条清理路径之间是谁先到期谁就动手删掉这个 Job——倘若你的作业每 6 小时跑一次、却给它设了一个 `ttlSecondsAfterFinished: 300`（5 分钟），那么每次任务刚跑完 5 分钟整条 Job 连同 Pod 日志就被 TTL 控制器抹得干干净净，`successfulJobsHistoryLimit: 3` 根本留不住任何供次日回溯的现场，这两者的时间尺度一定要搭配得当。第二，如果你需要的是多阶段有向无环图（DAG）编排、跨任务参数传递或者像分布式训练那样必须保证全局严格互斥的任务流，千万不要硬塞进一个 CronJob 里用 `sleep` 轮询拼凑调度逻辑，那已经超出了内置工作负载控制器的边界，应当交由 Argo Workflows、JobSet 或专业工作流引擎去编排执行。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 中除 Deployment 和 StatefulSet 之外的三类核心工作负载编排模型——DaemonSet、Job 与 CronJob，以及它们背后围绕「集合覆盖」和「运行至完成」演化出的机制与工程边界。

回顾整篇的推演脉络，你会发现尽管这三个对象的适用场景大相径庭，但它们的设计依然牢牢咬合在 Kubernetes 声明式控制器范式之上：

- 针对节点级守护进程，DaemonSet 将期望态锚定在「合格节点集合」而非固定数量，并在 v1.12 之后放弃直接写 `nodeName` 的做法，转而通过注入 `NodeAffinity` 与七条默认容忍将调度权交还 `kube-scheduler` 统一核算资源与优先级抢占，同时以 `ControllerRevision` 支撑按节点粒度的受控滚动更新；
- 针对一次性批处理作业，Job 将容器的 `exit 0` 退出重新定义为成功信号，通过 `completions` 与 `parallelism` 覆盖单实例、工作队列与 `Indexed` 静态分片模型，并以 `podFailurePolicy` 精细剥离基础设施抢占与业务代码错误，再用 `ttlSecondsAfterFinished` 与记账 Finalizer 收尾生命周期；
- 针对周期性批处理任务，CronJob 借助大约 10 秒一轮的轮询引擎定时派生 Job，并在 `concurrencyPolicy`、`startingDeadlineSeconds` 与 `timeZone` 之间划出了清晰的幂等性、超时与时区治理红线。

走到这里，我们已经把 Kubernetes 最核心的五种工作负载控制器（Deployment、StatefulSet、DaemonSet、Job、CronJob）从原理到边界全部拆解完毕。而在下一篇 [[云原生/Kubernetes核心原理与架构/12 配置与密文管理——ConfigMap、Secret、Projected Volume 与热更新机制|配置与密文管理]] 中，我们将进一步去探究一个容器镜像在被这些控制器拉起之后，它的配置文件、环境变量和敏感凭据究竟是如何通过 `ConfigMap`、`Secret` 与投影卷安全地注入并在运行期完成热更新的。

## 参考资料

1. Kubernetes Official Documentation, *DaemonSet*: https://kubernetes.io/docs/concepts/workloads/controllers/daemonset/
2. Kubernetes Enhancement Proposal KEP-548, *ScheduleDaemonSetPods*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-scheduling/548-schedule-daemonset-pods
3. Kubernetes Official Documentation, *Jobs & Indexed Job*: https://kubernetes.io/docs/concepts/workloads/controllers/job/
4. Kubernetes Enhancement Proposal KEP-3329, *Retriable and non-retriable Pod failures for Jobs (Pod Failure Policy)*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-apps/3329-retriable-and-non-retriable-pod-failures
5. Kubernetes Official Documentation, *Automatic Cleanup for Finished Jobs (TTL-after-finished)*: https://kubernetes.io/docs/concepts/workloads/controllers/ttlafterfinished/
6. Kubernetes Official Documentation, *CronJob*: https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/
7. Kubernetes Source Code, `pkg/controller/daemon/`, `pkg/controller/job/` & `pkg/controller/cronjob/`: https://github.com/kubernetes/kubernetes/tree/master/pkg/controller
