---
title: "03 Finalizer 与 OwnerReference——垃圾回收器原理、级联删除与 Terminating 卡死排查"
date: 2026-12-16
tags: [Kubernetes, 云原生, 控制器模式, 故障排查, 运维]
keywords: [Finalizer, OwnerReference, GarbageCollector, deletionTimestamp, propagationPolicy, foregroundDeletion, Terminating, blockOwnerDeletion]
aliases: [Finalizer与OwnerReference, 级联删除与Terminating排查]
---

# 03 Finalizer 与 OwnerReference——垃圾回收器原理、级联删除与 Terminating 卡死排查

**摘要：**

在控制面开发里，创建资源失败顶多是工作队列多退避重试几轮，而删除失败却往往留下一批既不消耗业务算力、又死死卡住同名重建与租户命名空间注销的「幽灵对象」。本文沿着「创建与删除的结构性不对称 → OwnerReference 与 GC 垃圾回收器依赖图 → Finalizer 删除拦截与四段式安全清理 → Terminating 卡死六类根因排查路径 → 安全止血与人工摘除边界」这条主线，为你彻底讲透 Kubernetes 资源回收机制。文章先拆解 `kube-controller-manager` 里的 Garbage Collector 如何建图、按 `UID` 绑定父子归属，并讲清 `Background`/`Foreground`/`Orphan` 三种策略、`blockOwnerDeletion` 权限约束与跨命名空间及跨作用域禁令的本质；随后还原 `DELETE` 写入 `deletionTimestamp` 返回 `202` 的协议过程，澄清删除态可写字段边界并给出先挂闸门、把 `404` 归为成功的四段式 Finalizer 模板；最后系统拆解控制器缺席或 RBAC 裂口、Webhook 拦截、外部依赖失联退避、清理 Panic 与递归互锁、前台删除阻塞及 `Namespace` 终结卡在 CRD 或失效 `APIService` 上的六类故障取证与安全止血规范。

## 删除为什么比创建更危险：没有自愈回路的异步清理难题

今天我和你分享的主题是：Kubernetes 里的 `OwnerReference` 与 `Finalizer` 机制、垃圾回收器（Garbage Collector）的工作原理，以及线上资源卡在 `Terminating` 状态的完整排查方法。

在上一篇文章 [[云原生/Operator与控制面扩展/02 Reconcile 的幂等设计——状态机、Conditions、ObservedGeneration 与错误退避|02 Reconcile 的幂等设计]] 中，我为你讲解了控制器如何在水平触发模型下靠 `Spec` 与集群实况的差值稳定收敛，以及如何用 `Conditions` 和 `ObservedGeneration` 向外报告当前进展。

不过，几乎每一个把 Operator 推向真实集群的团队，都会在上线几个月后撞上另一类完全不同性质的棘手事件。

设想一次季度集群资产盘点：你在某个承载多租户训练任务的生产集群里准备下线一套老旧的 GPU 节点池 Operator，先 `helm uninstall` 卸掉了控制器部署，接着顺手执行 `kubectl delete ns tenant-gpu-a` 准备收回整个测试租户命名空间。

结果第二天早上一看，命名空间还纹丝不动地挂在 `Terminating` 状态上，里面还有十几个 `GPUNodePool` CR 静静地躺在那里，最早的一个删除时间戳指向了几个月前。

更让人抓狂的是，底层的物理 GPU 节点早就释放归还了，控制器日志却空空如也，没有任何告警响起；而团队里新申请同名租户的流程规定「必须先删旧再建新」，旧命名空间一直不消失，整条交付流水线就这样被硬生生锁死了两周。

为什么在 Kubernetes 里把一个对象建起来往往顺风顺水，想把它干干净净删掉却常常这么费劲呢？

归根到底，是因为**创建和删除在控制论上存在着天然的结构性不对称：创建拥有不断向期望终态逼近的自愈回路，而删除却没有。**

我们可以把这种不对称拆成三笔实实在在的机制差异来看。

第一笔差异在重试语义与自愈能力。在正常创建路径上，只要用户的 `Spec` 写在那儿，控制器每一轮都在缩小「实际状态」与「期望状态」之间的距离；就算进程中途崩溃、网络抖动或者遭遇 `409 Conflict`，下一轮重放依然能够继续推进。

但删除正好相反——删除的期望终态是「对象从 `etcd` 里彻底消失」，而一旦对象进入 `Terminating` 状态，几乎所有控制器的正常协调分支都会在开头判断 `DeletionTimestamp` 非空后直接跳过，整个集群里没有任何一个通用自愈循环在持续把「它还在」推向「它不在」，只要清理动作本身不动，重试一万次也只是原地打转。

第二笔差异在分布式事务边界。对于纯集群内部的资源，删除一条对象有 `etcd` 单键事务做原子保障；可一旦你的 `GPUNodePool` 背后挂着云厂商的负载均衡器、弹性公网 IP、块存储卷、DNS 解析记录或者外部硬件设备系统的配额锁定，这些分属四五套系统的资源没有任何两阶段提交事务可以参与。

打个生活中的比方：注册一家公司时材料不齐被打回来，补齐一份再提交一次就行；而注销一家公司时却要清税、清社保、销银行对公账户、退租场地合同，任何一方没签字，这家公司在工商系统里就永远处于「停止营业但存续」的半死状态。Kubernetes 控制器唯一能拿出来的朴素办法，就是先拦截住删除请求别急着从 `etcd` 抹掉记录，等外部系统全都收拾干净了再回来签字放行。

第三笔差异在故障可见性与隐性成本。创建失败时信号震耳欲聋：Pod 会陷入 `CrashLoopBackOff`、`kubectl describe` 会刷出红色 Warning 事件、`Ready` 条件会变成 `False`；而删除失败时，大多数对象仅仅在 `STATUS` 列里安静地显示一个 `Terminating`，既没有事件也没有默认指标告警。

虽然卡在 `Terminating` 里的对象往往不再消耗 CPU 和内存算力，但它会持续产生三类让运维极为头疼的流程成本：一是名称与配额死锁，同名对象建不出来、命名空间和 CRD 卸载全被卡死；二是上下游交付中断，租户交付流水线全部阻断；三是资产账单失真，容量统计和成本分摊报表里依然显示已停用的节点池长期占位。

## OwnerReference 与垃圾回收器：集群内子资源是如何级联消失的

既然删除这么容易遗留垃圾，那在 Kubernetes 内部，我们平时用得最顺手的 `Deployment` 管 `ReplicaSet`、`ReplicaSet` 管 `Pod`、或者我们的 `GPUNodePool` 管下面派生出来的 `ConfigMap` 和 `Service`，为什么只需敲一句 `kubectl delete deploy`，所有下级子资源就能自动跟着一起消失呢？

把这套自动连坐清扫机制扛在肩上的，就是 `OwnerReference`（属主引用）和运行在 `kube-controller-manager` 内部的一个核心常驻组件——Garbage Collector（垃圾回收器，源码位于 `pkg/controller/garbagecollector`）。

注意我刚才点出的运行位置：很多初学者会下意识以为级联删除是 `kube-apiserver` 在收到 `DELETE` 请求时同步顺手干掉的。事实恰恰相反，`kube-apiserver` 本身并不负责去追杀成百上千个子对象，它只管改写被删对象的元数据并持久化进 `etcd`；真正顺藤摸瓜把子对象逐个删掉的，是 `kube-controller-manager` 里的垃圾回收控制器。

在源码架构（`pkg/controller/garbagecollector`）里，这套级联引擎内部主要由三大构件协作驱动：`GraphBuilder`（依赖图构建器）、负责动态发现的 `Monitor` 监视器集合，以及 `attemptToDelete` 与 `attemptToOrphan` 两条并发工作队列。

首先看 `GraphBuilder` 与虚拟监控探测（Monitor）机制的协同方式。垃圾回收器并没有把 `Pod`、`ReplicaSet` 这类资源类型写死在代码里，而是由 `resyncMonitors` 定时循环调用 API Server 的 `Discovery` 接口（大约每 `30` 秒刷新一轮），扫出集群里所有支持 `get`、`list`、`watch` 动词的内置资源与自定义 CRD，为每一种资源类型（GVR）动态拉起或下线一只独立的 Informer `Monitor`。不仅如此，当 `kube-controller-manager` 刚启动或者主备选主切换刚完成时，垃圾回收器还会严格等待所有初始 `Monitor` 的全量 `List` 同步栅栏就绪之后，才真正放开后台回收消费——否则一旦某几类父资源的 `List` 还没拉完、子资源的事件就已经涌入，工作线程就会瞬间向 API Server 发起成千上万次多余的实时 `GET` 探测甚至引发控制面震荡；而当某个老旧 CRD 被从集群卸载时，`resyncMonitors` 也能及时停掉对应 `Monitor` 协程防止 Watch 泄漏。这里还藏着两条直接关联线上故障的机制边界：第一，每当集群新装了一套 CRD 紧接着就跑前台删除，如果赶上 `resyncMonitors` 还没来得及把新 CRD 的 `Monitor` 挂载同步好，`GraphBuilder` 的内存图谱里就会暂时缺失这类子资源，导致前台阻塞提前放行；第二，只要集群里存在坏死的聚合 `APIService` 拖垮 Discovery，全盘 `Monitor` 刷新就会一直卡死，新安装资源的级联回收也会跟着失效。

`GraphBuilder` 把所有 `Monitor` 推送过来的 `ADD`、`UPDATE` 和 `DELETE` 变更事件，在内存里汇总维护成一张以 `metadata.uid` 为索引的有向依赖图（`uidToNode`）：每个节点除了记录资源身份（`APIversion`、`Kind`、`Namespace`、`Name`、`UID`）与正反向指针（`owners` 列表与 `dependents` 集合），还带有 `deletingDependents`（是否正处于前台删除）与 `virtual` 标记。特别需要注意的是当子对象通过 `UPDATE` 事件动态变更 `ownerReferences`（比如控制器被改写接管或者主动剥离旧属主）时，`GraphBuilder` 会精确比对新旧 `owners` 列表的差集：一方面把子对象挪进新属主的 `dependents`，另一方面把它从老属主的 `dependents` 里移除；一旦某个老的 `virtual` 虚拟节点因此失去了最后一个依赖方，内存图会顺手回收掉这枚空虚拟节点防止内存无限膨胀。

你可能会好奇：上百条不同资源的 `Monitor` Watch 流是完全异步并发到达的，万一控制器刚重启时，子对象 `Pod` 的 `ADD` 事件比父对象 `ReplicaSet` 的 `ADD` 事件早到几百毫秒，`GraphBuilder` 岂不是要以为父亲不存在而把健康 `Pod` 误杀掉吗？为了彻底消除这种乱序误判，`GraphBuilder` 设计了一套精巧的「虚拟节点（`virtual` node）+ 孤立节点实况确认」机制：当它在子对象的 `ownerReferences` 里读到一个 `uidToNode` 中尚未出现的父 `UID` 时，并不会立刻判定父亲已死，而是先在内存图里为这个未知父 `UID` 占好一个 `virtual: true` 的虚拟占位节点并把子对象挂进它的 `dependents`；只有当后续真正收到父对象的 `DELETE` 事件，或者该节点进入待清理检查时，工作线程才会先查一遍记录已确认死亡父 `UID` 的本地 `absentOwnerCache`（LRU 缓存），若缓存未命中，再直接向 `kube-apiserver` 发起一次实时 `GET` 请求核实父亲生死——如果 `GET` 返回了相同 `UID` 的存活对象，说明刚才纯粹是 Watch 延迟，系统立刻把虚拟节点转正并取消删除；反之如果返回 `404 NotFound`，或者返还了一个同名但 `UID` 已经换新的新对象，就正式确认老父节点属于真正的孤立缺失节点（`absent owner`），把老 `UID` 记入 `absentOwnerCache` 并推进清理流程。

拿稳了内存依赖图与 `absent owner` 确认结果之后，`attemptToDelete` 与 `attemptToOrphan` 两条并发工作队列就开始按状态机分流推进：

1. `attemptToDelete` 队列收到待处理节点后，先检查它身上是否挂着 `orphan` 终结器，如果挂着则直接转交 `attemptToOrphan` 队列接管，绝不误删下属；
2. 如果对象带有 `foregroundDeletion` 终结器（即 `deletingDependents` 为真，正在执行前台删除），`attemptToDelete` 就会遍历 `node.dependents` 里所有标了 `blockOwnerDeletion: true` 的阻塞型子对象，把尚未消失的子对象逐一压入 `attemptToDelete` 优先清理；对带有子节点的阻塞中间层（例如 `Deployment` 下面的 `ReplicaSet`），回收器还会用同样带有 `Foreground` 传播策略的 `DELETE` 请求顺着整棵子树往下压，直到整层子孙全部清零后才向 API Server 发起 `PATCH` 摘除父对象的 `foregroundDeletion`，放行 `etcd` 抹除父对象（至于那些 `blockOwnerDeletion` 为 `false` 的非阻塞从属对象，则不会拖住父对象，留到父对象消失后再按后台清理异步回收）；
3. 如果节点本身是一个普通从属子对象，工作线程会先调用 `classify` 逐个核验它所有的属主是仍存活（`solid`）还是已死（`dangling`）。只要哪怕还有一个存活属主（多属主共享子对象的常见场景），回收器就绝不删除子对象，而是直接 `PATCH` 子对象的 `metadata.ownerReferences` 仅剔除失效的 `dangling` 条目；只有当全部属主都确认死亡时，它才向 `kube-apiserver` 发送带 `Preconditions.UID` 前置校验和 `Background` 传播策略的 HTTP `DELETE` 请求（而像 `Deployment -> ReplicaSet -> Pod` 这种多层嵌套，只需 `ReplicaSet` 被删后触发 `GraphBuilder` 收到 `DELETE` 事件，就会自然把下一层 `Pod` 推入队列完成逐跳级联）。
4. 至于 `attemptToOrphan` 队列则专门服务于孤儿保留策略：它会遍历父节点的所有 `dependents`，逐个发送 `PATCH` 从子对象 `ownerReferences` 列表里剥离该父对象的 `UID`（遇 `409 Conflict` 自动退避重放、遇 `404` 直接跳过），等全部子对象都顺利断绝父子关系后，再动手摘除父对象上的 `orphan` 终结器。

在深入这两条并发队列时，还有两处决定大集群回收吞吐率的设计细节需要看清：第一处是前面提到的 `absentOwnerCache` 与 `--concurrent-gc-syncs`（默认 `20` 个并发工作协程）之间的配合——想象一个拥有五千个 `Pod` 的大型离线 `Job` 突然被删除，如果 `GraphBuilder` 刚好遇到 Watch 延迟或者重启重建图谱，这五千个子对象会在同一秒冲进二十条并发协程；全靠 `absentOwnerCache` 把第一轮向 API Server 确认已经死亡的父 `UID` 缓存下来，剩下四千九百多次检查就能在内存里直接命中，避免把控制面打成 `GET` 请求雪崩。第二处则是错误隔离与队列可观测性：`attemptToDelete` 与 `attemptToOrphan` 采用标准的指数退避工作队列，只要孤儿剥离过程中哪怕有一个子对象被准入 Webhook 挡住更新，父对象的 `orphan` 终结器就会一直留着不会误放行；值班排查大集群级联变慢时，可以直接盯住 `kube-controller-manager` 暴露的 `workqueue_depth{name="garbage_collector_attempt_to_delete"}` 与 `garbagecollector_attempt_to_delete_queue_latency` 指标，一眼分辨究竟是队列积压还是 API Server 限流导致回收迟滞。

正因为垃圾回收器本质上是作为一个普通后台控制器在集群里工作，它在实战中天然带有两重物理属性：第一，回收是有异步延迟的，从父对象被删到回收器顺着图谱删完子对象，在几秒到几十秒的尺度上都属于正常瞬态；第二，回收器删子资源的请求同样要穿过常规的 RBAC 鉴权和准入 Webhook 防线，没有任何特权豁免通道，同时一旦 `kube-controller-manager` 自身异常或缺少对应 `Controller`，整座集群的级联回收就会停止。

要让你的自定义控制器安全地借用这台全自动清扫机，必须先看清 `OwnerReference` 结构体里五个字段各自承担的硬性规则：

```yaml
metadata:
  name: train-pool-a-agent-cfg
  namespace: gpu-workloads
  ownerReferences:
    - apiVersion: compute.example.com/v1
      kind: GPUNodePool
      name: train-pool-a
      uid: 9c4f2b18-6d3a-41b2-8f12-7e91c4a08b22
      controller: true
      blockOwnerDeletion: true
```

或者在 Go 控制器代码里构造从属对象时，直接调用框架提供的辅助函数自动填满这些字段：

```go
if err := controllerutil.SetControllerReference(pool, cfg, r.Scheme); err != nil {
	return err
}
```

请重点盯紧这段配置与代码背后隐藏的四条极易踩坑的机制铁律。

第一条铁律：**垃圾回收器识别父子关系的唯一凭证是 `uid`，而不是 `name`。**

上面的 `name: train-pool-a` 只用作辅助定位和日志展示，真正决定父亲是否还活着的裁判是 `uid`。这个细节在生产重装 Operator 或手工重建同名字池子时非常致命：假如运维把 `train-pool-a` 删掉并紧接着用原 YAML 重建了一个一模一样名字的新 `GPUNodePool`，新对象的 `metadata.uid` 已经换成了全新的随机 UUID；垃圾回收器在依赖图里一比对，发现旧的 `ConfigMap` 或 `ReplicaSet` 指向的依然是死去的老 `UID-1`，哪怕此刻同名的新 `UID-2` 已经上线，`absent` 实况核验对比 `UID` 不一致后照样会把那批旧从属对象回收清零，绝不会误把上代孤儿嫁接给新对象；反过来，因为 `attemptToDelete` 下发的每笔 `DELETE` 请求都会在请求体里硬性绑定目标子对象的 `Preconditions.UID`，就算旧对象删到一半恰逢同名新子对象在同一毫秒重建出来，API Server 也会用 `409 Conflict` 挡回滞后的老删除指令，彻底杜绝「跨代误杀」。

第二条铁律：`controller: true` 在同一个子对象上最多只能出现一次。

一个子资源可以同时拥有多个普通的 `OwnerReference` 指向不同属主（只有当列表里所有属主全部消失时它才会被回收），但其中标记为 `controller: true` 的主控者最多只能有一个。这也是为什么你在代码里对一个已经归属某个 `Deployment` 的 `Pod` 强行调用 `controllerutil.SetControllerReference` 时，框架会直接抛出 `AlreadyOwnedError` 拒绝覆写——同时别忘了，前面讲过的 `Owns(...)` 事件自动反查机制，靠的正是这唯一一个 `controller: true` 的指针。

第三条铁律：`blockOwnerDeletion: true` 并不是一把通用的防删保护锁。

很多工程师以为只要在子对象上设了 `blockOwnerDeletion: true`，父对象就绝对删不掉。其实恰恰相反，这个开关只有在父对象执行「前台级联删除（`Foreground`）」、身上带着 `foregroundDeletion` 终结器时才真正生效；如果父对象走的是默认的后台删除（`Background`），`blockOwnerDeletion` 形同虚设。

而且出于安全防护，现代 Kubernetes 默认启用了 `OwnerReferencesPermissionEnforcement` 准入插件：只要某个子资源在创建或修改时把 `blockOwnerDeletion` 设为 `true`，等效于赋予了它在父资源前台删除期间往父对象写入并按住 `foregroundDeletion` 终结器的控制权——如果允许低权限用户随便建一个指向高权限父对象的测试 `ConfigMap` 并挂上阻塞位，就能反向把核心父对象锁死在 `Terminating` 状态。因此，`OwnerReferencesPermissionEnforcement` 检查的并不是父资源的 `delete` 权限，而是要求调用方必须对所指向父资源的 `finalizers` 子资源（即 `<parentResource>/finalizers`）拥有 `update` 权限，一旦缺少这项子资源权限，`kube-apiserver` 会当场拒绝写入并返回 `403 Forbidden`：

```text
configmaps "train-pool-a-agent-cfg" is forbidden: cannot set blockOwnerDeletion if an ownerReference refers to a resource you can't set finalizers on: gpunodepools.compute.example.com, <nil>
```

这是一个在 `controller-runtime` 开发里极其高频的权限暗坑，因为你平时最顺手调用的 `controllerutil.SetControllerReference` 函数在内部默认就会把 `BlockOwnerDeletion` 设为 `true`（对比之下，允许非唯一属主共存的 `controllerutil.SetOwnerReference` 则默认不开启 `controller` 也不主动启用 `blockOwnerDeletion`）。很多团队明明在 `ClusterRole` 里给了 `gpunodepools` 的全套增删改查和 `status` 权限，唯独忘了声明 `/finalizers` 子资源，结果控制器一部署到开启该准入插件的线上集群就全量报 `403` 卡死；不仅在新建子资源时会撞墙，哪怕后续仅修改已有子资源上的 `ownerReferences`（例如把 `blockOwnerDeletion` 从 `false` 翻成 `true`，或者删除一个原本带着阻塞位的旧属主引用），同样会触发这道准入校验。同样地，如果控制器创建的子资源指向的是内置对象（如 `Deployment` 或 `Namespace`），对应 `ClusterRole` 里也必须补齐 `apps` 组的 `deployments/finalizers` 或核心组的 `namespaces/finalizers` 的 `update` 权限。

工程上解决这个卡点只有两条标准写法：要么在不需要前台阻塞语义时显式传入 `controllerutil.WithBlockOwnerDeletion(false)` 关闭阻塞位；要么按最小权限原则，在控制器代码注释的 `kubebuilder:rbac` 标记与实际部署的 `ClusterRole` 里精确补齐父资源 `finalizers` 子资源的 `update` 权限，无需授予多余的父资源删改权限：

```yaml
# //+kubebuilder:rbac:groups=compute.example.com,resources=gpunodepools/finalizers,verbs=update
rules:
- apiGroups: ["compute.example.com"]
  resources: ["gpunodepools/finalizers"]
  verbs: ["update"]
```

补充完上面这段最小授权规则后，`OwnerReferencesPermissionEnforcement` 就会放行控制器替派生子资源写入 `blockOwnerDeletion: true`，同时又守住了不给控制器扩散全集群任意资源删除权的最小权限边界。排查线上这类写入失败时，只要执行 `kubectl auth can-i update gpunodepools.compute.example.com/finalizers --as=system:serviceaccount:<ns>:<sa> -n <target-ns>`，一秒之内就能确认究竟是不是缺了子资源授权。

还要顺带澄清两条在配置 RBAC 时极易混淆的边界：其一，在 Kubernetes 的 RBAC 授权模型里，单独写一条 `resources: ["gpunodepools"]` 的规则只覆盖主资源本身，完全不包含 `/status` 和 `/finalizers` 等子资源，必须显式写出 `gpunodepools/finalizers`（或者使用 `*/finalizers`）才能通过 `OwnerReferencesPermissionEnforcement` 的子资源检查；其二，这项检查瞄准的是「属主」而非「子对象」所在的作用域——假若某只跑在命名空间 `tenant-gpu-a` 里的控制器创建了一批命名空间级资源，并把它们的 `ownerReference` 指向上级集群级资源（比如 `Node` 或集群级 `ClusterGPUPool`）且开启了 `blockOwnerDeletion: true`，那么就算这只控制器在 `tenant-gpu-a` 里手握命名空间管理员 `Role` 也照样会吃 `403`，必须在集群作用域的 `ClusterRole` + `ClusterRoleBinding` 里授予对应集群级父对象 `finalizers` 子资源的 `update` 权限才能过关。

第四条铁律最为关键，它回答了很多跨团队多租户架构里必然撞上的报错：**为什么 Kubernetes 对跨命名空间和集群级 `OwnerReference` 施加了极其严格的硬性作用域限制？**

具体的校验规则非常清晰：一个命名空间级别的子资源（例如某个 `Pod` 或 `ConfigMap`），它的 `OwnerReference` 只能指向同一个命名空间里的父对象，或者集群级别的父对象（例如 `Node` 或 `ClusterRole`）；而一个集群级别的子资源，则只能指向同样是集群级别的父对象。

这意味着下面这两类引用在设计上被彻底禁止：第一类是跨命名空间引用，绝不允许位于 `ns-a` 的子对象去指向位于 `ns-b` 的父对象；第二类是集群级指向命名空间级，绝不允许一个集群级别的资源（如 `ClusterRole` 或集群级 `StorageClass`）去充当某一个特定命名空间内部资源（如 `GPUNodePool`）的从属对象。

之所以立下如此铁腕的隔离边界，背后有两重不可妥协的安全与架构考量：

1. RBAC 越权与租户隔离：在多租户集群里，一个命名空间的管理员无权干涉另一个命名空间的生命周期；如果允许 `ns-b` 的租户给自己的对象挂一个指向 `ns-a` 核心资源的 `OwnerReference` 并设 `blockOwnerDeletion: true`，低权限租户就能反向锁死甚至通过 GC 状态探测另一个租户关键对象的存亡；
2. 防止命名空间注销引发全局雪崩：假如一个跨全集群共用的集群级对象允许把某一个业务命名空间里的 CR 设为自己的属主，那么当有人顺手执行 `kubectl delete ns test` 注销测试命名空间时，垃圾回收器就会顺着依赖图把那份全集群公用的底层资源连根拔起。

一旦你在代码里不小心写出跨命名空间或者非法的属主引用，垃圾回收器根本不会去删那些从属对象，而是直接判定该引用无效、在事件流里抛出一条 `Reason` 为 `OwnerRefInvalidNamespace` 的异常事件。排查这类静默孤儿问题时，你可以在终端里直接按原因过滤全集群事件来抓现行：

```bash
$ kubectl get events -A --field-selector=reason=OwnerRefInvalidNamespace
NAMESPACE      LAST SEEN   TYPE      REASON                     OBJECT                          MESSAGE
tenant-gpu-a   2m14s       Warning   OwnerRefInvalidNamespace   configmap/cross-ns-config       ownerRef [compute.example.com/v1/GPUNodePool, namespace: gpu-system, name: shared-pool] does not exist in namespace "tenant-gpu-a"
```

看到上面这段报错时，结论就已经彻底明朗了：只要业务拓扑确实存在「跨命名空间管辖」或者「集群级对象向下管理多个租户资源」，就绝对不能再用 `OwnerReference`，必须切换成下一节要讲的 `Finalizer` 由控制器代码显式清理。

最后，顺着 `OwnerReference` 往下走，我们还需要彻底厘清垃圾回收器在执行级联清理时支持的三种删除传播策略（`DeleteOptions.propagationPolicy`），也就是 `kubectl delete` 命令行里的 `--cascade` 参数：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    DEL["客户端请求 DELETE 父对象 GPUNodePool"] --> POL{"选择 propagationPolicy 策略"}

    POL -->|"Background (默认)"| BG1["1. API Server 立即从 etcd 删除父对象"]
    BG1 --> BG2["2. GC 感知父对象消失<br/>在后台异步逐个 DELETE 子对象"]

    POL -->|"Foreground"| FG1["1. API Server 写 deletionTimestamp<br/>并向父对象注入 foregroundDeletion Finalizer"]
    FG1 --> FG2["2. GC 先删除所有带 blockOwnerDeletion=true 的子对象"]
    FG2 --> FG3["3. 子对象全清零后 GC 摘除 foregroundDeletion<br/>父对象最终从 etcd 消失"]

    POL -->|"Orphan"| OR1["1. API Server 写 deletionTimestamp<br/>并向父对象注入 orphan Finalizer"]
    OR1 --> OR2["2. GC 遍历子对象，剥离其 ownerReferences 中该父对象条目"]
    OR2 --> OR3["3. 摘除 orphan Finalizer 删掉父对象<br/>子对象保留下来继续独立运行"]

    classDef entry fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef bg fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef fg fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef orp fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class DEL entry
    class POL gate
    class BG1,BG2 bg
    class FG1,FG2,FG3 fg
    class OR1,OR2,OR3 orp
```

图 1 垃圾回收器依据 OwnerReference 执行三种级联删除传播策略的完整路径

从上图中不难看出，`Background`、`Foreground` 与 `Orphan` 并不是什么「删除力度大中小」的区别，而是三种截然不同的执行顺序与归属处置方案。我把它们对应的 API 参数、底层行为与线上的常见误判整理成了下面这张对照表。

| 传播策略与 CLI 参数 | 底层注入的 Finalizer | 父对象何时从 etcd 消失 | 真实适用场景 | 线上最容易出现的误判或代价 |
| :--- | :--- | :--- | :--- | :--- |
| `Background`（`--cascade=background`，默认） | 无 | 立即抹除（若无其他 Finalizer） | 绝大多数常规控制器资源清理 | 删完父对象后子 Pod 还会存活数秒到数十秒，属于 GC 异步队列的正常延迟 |
| `Foreground`（`--cascade=foreground`） | `foregroundDeletion` | 等全部带 `blockOwnerDeletion: true` 的子对象清零后 | 必须严格先清下游负载再移除父级占位或配额的场景 | 父对象会长期停在 `Terminating`；任何子对象删不掉都会反向锁死父对象 |
| `Orphan`（`--cascade=orphan`） | `orphan` | 摘完子对象 `ownerReferences` 后 | 卸载重建 Operator 或拆分控制权但保留正在跑的业务负载 | 子对象变成无主孤儿不再受级联管理，今后需手工清理；注意旧 `--cascade=false` 与 `orphanDependents` 已废弃 |

这里还要顺手点明两个老剧本和文档里容易把人带偏的历史细节：其一是 `DeleteOptions.orphanDependents` 字段早在 Kubernetes v1.7 起就被标记为废弃，它和 `propagationPolicy` 互斥不能同时设置；其二是在早期 `kubectl delete` 脚本里常见的 `--cascade=false` 等价于今天现代写法里的 `--cascade=orphan`，在编写新自动化脚本时请一律使用明确的 `--cascade=orphan` 表达孤儿保留意图。另外，由于垃圾回收器依赖自己的 Informer 缓存做图谱判定，在大集群里如果某个自定义 CRD 还没来得及被回收器缓存同步完成，前台删除的 `blockOwnerDeletion` 阻塞判定只会等待缓存里已知的从属类型。

## Finalizer 的拦截机制与四段式安全清理模型

搞清楚了集群内部对象怎么靠 `OwnerReference` 跟着父对象一起消失，接下来就轮到更棘手的那一半世界了：垃圾回收器只认识 Kubernetes API 里的资源对象，它的依赖图里根本没有云厂商的负载均衡器、对象存储桶、DNS 解析记录、或者集群外 GPU 管理平台的硬件配额锁定。

假如你的 `GPUNodePool` 在运行期间通过云 API 申请了一块专有安全组和两台挂载云盘的外部裸金属节点，而你又没有加任何删除保护，当用户敲下一句 `kubectl delete gnp train-pool-a` 时，API Server 会瞬间把这条 `GPUNodePool` 记录从 `etcd` 里抹得干干净净，连同上面记录的外部云资源 ID 和审计证据一起烟消云散——而云平台上的计费账单却会悄无声息地跑到明年冬天。

要让控制器有机会在对象真正消失之前先把外部资源收拾干净，Kubernetes 提供的唯一通用拦截机制就是 `metadata.finalizers`。

不要被名字迷惑，`metadata.finalizers` 的结构其实极简，它只是对象元数据里的一个字符串数组（现代 Kubernetes 要求自定义 Finalizer 必须符合带域名的合格名称格式，例如 `compute.example.com/gpu-cleanup`）。它本身不绑定任何代码回调，也不校验究竟是谁挂上去的，它只向 `kube-apiserver` 宣告一条死规则：**只要这个数组还没有清空，任何针对该对象的 `DELETE` 请求都绝不允许把数据从 `etcd` 里真正删除。**

下面这张时序图还原了一台携带 Finalizer 的对象从收到 `DELETE` 请求、进入 `Terminating` 中间态到最终被彻底从 `etcd` 抹除的完整过程。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as "kubectl / 客户端"
    participant A as "kube-apiserver"
    participant W as "ValidatingWebhook"
    participant E as "etcd 存储"
    participant C as "GPUNodePool 控制器"

    U->>A: "1. 发送 DELETE 请求"
    A->>W: "2. 触发 operation=DELETE 准入审查"
    W-->>A: "放行 (若拒绝则直接报错退出，不进 Terminating)"
    A->>A: "3. 校验 RBAC 与 preconditions"
    A->>E: "4. 发现 finalizers 非空：写入 deletionTimestamp 与 gracePeriod"
    A-->>U: "5. 返回 202 Accepted (对象仍留在 etcd 中)"
    A->>C: "6. Watch 推送 MODIFIED 事件 (DeletionTimestamp 非零)"
    C->>C: "7. 调外部 API 执行幂等清理 (可多次退避重试)"
    C->>A: "8. PATCH 移除自身的 finalizer 字符串"
    A->>E: "9. 检查 finalizers 已空，执行真实键值删除"
    A-->>U: "10. Watch 推送 DELETED 事件，kubectl delete 返回"
```

图 2 携带 Finalizer 对象的 DELETE 请求拦截、清理与真实抹除完整时序

请顺着上面图里的第 4 步到第 9 步仔细核对四个极容易在实战中误解的协议细节。

第一，API Server 收到合法的 `DELETE` 请求后返回的是 `202 Accepted`，并在对象上写好 `metadata.deletionTimestamp` 和 `metadata.deletionGracePeriodSeconds`；而平时你在终端里敲 `kubectl delete` 之所以看起来卡住了，是因为 `kubectl` 默认会开启阻塞等待直到收到第 10 步的 `DELETED` 事件才退出。记住，`kubectl delete` 默认没有携带 `resourceVersion` 前置检查，如果删除那一瞬间恰好有别人刚刚改过对象，改动会被直接带进删除流程；自动化脚本删除高危资源时最好显式传 `--resource-version` 或 UID preconditions。

第二，**一旦 `deletionTimestamp` 被写入，这个对象就踏上了一条单行道，在 Kubernetes 里不存在任何操作层面的撤销删除或复活机制。**

更硬的一条校验约束写在上游对象元数据校验代码里：处于删除中的对象，它的 `metadata.finalizers` 列表只允许删减条目，绝对禁止追加任何新的条目。如果你在终端或代码里尝试往一个已经处于 `Terminating` 状态的对象上补加一个新 Finalizer，API Server 会当场打出如下报错：

```bash
$ kubectl patch gnp train-pool-a -n tenant-gpu-a --type=merge \
  -p '{"metadata":{"finalizers":["compute.example.com/late-protect"]}}'
The gpunodepools "train-pool-a" is invalid: metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted, found new finalizers []string{"compute.example.com/late-protect"}
```

这条 `no new finalizers can be added if the object is being deleted` 的硬拒绝规则直接决定了一条不可动摇的编码顺序：控制器必须在对象还处于正常存活态、且在创建任何外部资源之前，就先把 Finalizer 稳稳挂上去；如果等到收到 `deletionTimestamp` 才想起来补闸门，早就来不及了。

第三，很多人流传「对象一旦变成 `Terminating`，除了 `finalizers` 和 `status` 以外什么都改不了」，这句话其实并不准确。按照上游校验规则，真正被锁死不可变的是 `deletionTimestamp`、`deletionGracePeriodSeconds` 以及禁止新增 `finalizers` 条目；至于 `labels`、`annotations` 和 `status`（尤其是 `status.conditions`）在删除期间完全是可以正常写入的，甚至 CRD 的 `spec` 在通用校验下大多也能写得进去（只是控制器此时走的是清理分支，改了 `spec` 也等于白改）。工程上一定要充分利用「删除期间 `status` 依然可写」这一特性，每清理完一个外部步骤就往 `Conditions` 里写清进度、外部资源 ID 与卡点原因，否则值班人员只能对着黑盒一样的 `Terminating` 干瞪眼。

第四，除了你自己写的自定义 Finalizer，集群里已经内置了一批系统级 Finalizer 负责保护核心存储与批处理账本：比如防止正在被 Pod 使用的存储卷被误删的 `kubernetes.io/pvc-protection` 和 `kubernetes.io/pv-protection`、保证离线作业 Pod 计数归档完毕的 `batch.kubernetes.io/job-tracking`、前面讲过的 `foregroundDeletion` 与 `orphan`、以及唯一把令牌放在 `spec.finalizers`（而非 `metadata.finalizers`）里的特殊对象 `Namespace` 默认值 `kubernetes`。认得这些内置字符串，排查时就能第一时间分清该找 Kubernetes 本体还是找业务控制器。

理解了底层协议之后，我们直接给出生产级 Operator 编写 Finalizer 的标准四段式安全清理代码模板：

```go
const gpuPoolFinalizer = "compute.example.com/gpu-cleanup"

func (r *GPUNodePoolReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var pool computev1.GPUNodePool
	if err := r.Get(ctx, req.NamespacedName, &pool); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	// 第一段：未处于删除中时，先挂好 Finalizer 闸门再创建任何外部云资源
	if pool.DeletionTimestamp.IsZero() {
		if controllerutil.AddFinalizer(&pool, gpuPoolFinalizer) {
			if err := r.Update(ctx, &pool); err != nil {
				return ctrl.Result{}, err
			}
			// 写成功后 Watch 会推回新事件驱动后续协调，绝不用已废弃的 Requeue: true
			return ctrl.Result{}, nil
		}
		return r.reconcileNormal(ctx, &pool)
	}

	// 第二段：进入删除路径，若本控制器关注的 Finalizer 已不在列表则直接退出
	if !controllerutil.ContainsFinalizer(&pool, gpuPoolFinalizer) {
		return ctrl.Result{}, nil
	}

	// 第三段：执行幂等、带明确超时的外部资源清理，并把 404/NotFound 视为清理成功
	cleanupCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	done, err := r.cleanupExternalGPUQuota(cleanupCtx, &pool)
	if err != nil {
		// 清理失败保留 Finalizer，写 Status 记录卡点原因并返回 err 进入指数退避重试
		setReadyCondition(&pool, metav1.ConditionFalse, "CleanupFailed", err.Error(), pool.Generation)
		_ = r.Status().Update(ctx, &pool)
		return ctrl.Result{}, err
	}
	if !done {
		// 外部系统异步销毁中，按预期业务节奏固定周期检查，不走失败退避
		return ctrl.Result{RequeueAfter: 15 * time.Second}, nil
	}

	// 第四段：借助 APIReader 直读确认最新版本后，再安全摘除 Finalizer 落回 Update
	var latest computev1.GPUNodePool
	if err := r.APIReader.Get(ctx, req.NamespacedName, &latest); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if controllerutil.RemoveFinalizer(&latest, gpuPoolFinalizer) {
		if err := r.Update(ctx, &latest); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, nil
}
```

请留意上面这段模板里专门替你堵上的四处经典漏洞。

第一，**先挂闸门、再建资源**：第一段把 `AddFinalizer` 放在 `reconcileNormal` 创建外部资源之前，注意 `controllerutil.AddFinalizer` 和 `RemoveFinalizer` 都只改了内存里的 Go 结构体，必须紧跟着调用 `r.Update` 才能真正持久化到 API Server；同时 `AddFinalizer` 会返回一个 `bool` 标志告诉你列表是否真的发生了增删，用来避免每轮协调都发送多余的 `Update`。而且写完之后直接返回空结果，靠 `Watch` 推回新事件驱动下一步，绝不混用已废弃的 `Result.Requeue`。

第二，明确区分「清理报错」与「异步删除等待」：外部云接口调用一律包上 `context.WithTimeout`（如 `20 秒`）防止单次连接挂死拖垮整个工作队列；真正报错（超时、限流、鉴权失效）返回 `err` 进退避重试并保留 Finalizer；如果云端返回「正在排空销毁中」则明确返回 `RequeueAfter` 定期复查。

第三，以真实外部状态为唯一判据，把 `404` 归为成功：千万不要靠在 CR 的注解里写一句 `cleaned=true` 来判断要不要跳过清理——万一上次外部删成功了、写注解时进程被杀，下一轮不读注解重删一次拿回 `404 NotFound`，若把 `404` 当作报错就会永久卡死在 Finalizer 上。清理函数必须把所有云厂商的「对象已不存在」等价响应（不管是 HTTP `404` 还是业务错误码 `ResourceNotFound`）统一判定成 `done=true, err=nil`。

第四，摘除 Finalizer 前结合 `APIReader` 复核并注意 RBAC 权限：由于移除 `metadata.finalizers` 修改的是主资源元数据而不是 `/status` 子资源，控制器的 `ClusterRole` 除了有 `gpunodepools/status` 权限外，必须拥有对主资源 `gpunodepools`（以及开启 `OwnerReferencesPermissionEnforcement` 时的 `gpunodepools/finalizers`）的 `update` 权限。

## 生产高频故障排查：对象永远卡在 Terminating 的六类根因与诊断路径

理解了 `OwnerReference` 和 `Finalizer` 的正反两套机制，我们终于可以直面线上运维值班时最让人头疼的高频故障：某批对象（甚至一整个租户命名空间）敲完删除命令后永远卡在 `Terminating` 状态纹丝不动，到底该怎么在几分钟内准确揪出真凶？

线上排查这类卡死故障最忌讳的动作，就是不看证据直接拿一条 `kubectl patch ... finalizers: null` 一刀切过去。因为在排查清楚之前，所有原因在 `kubectl get` 表面上看起来全是一模一样的静止——没有日志翻滚、没有报错事件，只有刺眼的 `Terminating`。

要想做到快速而精确地分流定位，第一步永远是敲下下面这三条固定取证命令，先把对象停在哪儿、谁挡在前面、以及周边有没有残留事件全部摊在桌面上：

```bash
# 1. 查清对象的删除时间戳与当前到底挂着哪些 Finalizer 闸门
kubectl get gpunodepools.compute.example.com train-pool-a -n tenant-gpu-a \
  -o jsonpath='{.metadata.deletionTimestamp}{"\n"}{.metadata.finalizers}{"\n"}'

# 2. 查清当前对象的 UID、是否还有上级 OwnerReference 或正在进行前台删除
kubectl get gpunodepools.compute.example.com train-pool-a -n tenant-gpu-a \
  -o jsonpath='{.metadata.uid}{"\n"}{.metadata.ownerReferences}{"\n"}'

# 3. 查清对象与所在命名空间上是否存在准入、GC 或控制器发出的告警事件
kubectl describe gnp train-pool-a -n tenant-gpu-a | sed -n '/Events/,$p'
kubectl get events -n tenant-gpu-a --field-selector involvedObject.name=train-pool-a
```

拿回这三条输出之后，顺着下面这棵分层排查决策树，你可以在几十秒内把全部生产级 `Terminating` 卡死问题精确锁定到六类根因中的某一条上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    STUCK["对象或 Namespace 长期停在 Terminating"] --> CHK_NS{"卡住的是 Namespace 本身吗?"}
    CHK_NS -->|"是"| R6["根因六：Namespace 终结卡在残留 CRD<br/>或失效聚合 APIService Discovery"]
    CHK_NS -->|"否，看 finalizers 列表"| CHK_FIN{"finalizers 里是什么?"}

    CHK_FIN -->|"只有 foregroundDeletion"| R5["根因五：前台级联删除被带<br/>blockOwnerDeletion=true 的子对象阻塞"]
    CHK_FIN -->|"有自定义 Finalizer"| CHK_CTRL{"负责该 Finalizer 的控制器<br/>是否在线且有权限看到并修改?"}

    CHK_CTRL -->|"进程不在 / 选主卡住 / Cache 漏看 / 缺 RBAC"| R1["根因一：控制器缺席、视野受限<br/>或缺少主资源 update 权限"]
    CHK_CTRL -->|"在线且有权限"| CHK_WH{"尝试 PATCH 或日志中是否报<br/>admission webhook denied 或超时?"}

    CHK_WH -->|"是"| R2["根因二：Webhook 拦截删除/修改<br/>或 failurePolicy=Fail 后端宕机冻结"]
    CHK_WH -->|"否"| CHK_EXT{"日志是否显示外部云 API 超时<br/>401/403 鉴权或 DNS 失联?"}

    CHK_EXT -->|"是"| R3["根因三：外部服务不可达与指数退避<br/>封顶 1000s 导致表象长时间静止"]
    CHK_EXT -->|"否"| R4["根因四：清理逻辑自身 Panic 空转<br/>误判 404 或与子对象递归互锁"]

    classDef start fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef cause fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef crit fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class STUCK start
    class CHK_NS,CHK_FIN,CHK_CTRL,CHK_WH,CHK_EXT gate
    class R1,R3,R4,R5 cause
    class R2,R6 crit
```

图 3 对象与命名空间永远卡在 Terminating 状态的六类根因分层排查决策树

如上图所示，这棵决策树把原本看似无头绪的「静默卡死」拆成了六类边界分明、取证方法完全确定的独立故障域。下面我带你把每一类根因的隐藏诱因、取证命令行和根本解法逐一走通。

第一类根因是控制器进程缺席、视野受限或缺少主资源 RBAC 写权限。

这是资产盘点里最常见的一类：要么整个 Operator 已经被 `helm uninstall` 卸掉、Deployment 副本被缩成 `0`、Pod 陷入 `CrashLoopBackOff`；要么多副本下选主 `Lease` 一直僵死；要么就是前一篇讲过的 `Cache` 三级收窄配置把目标命名空间或带特定标签的对象屏蔽在了本地缓存之外，导致控制器根本收不到这个 `Terminating` 对象的事件。

更隐蔽的一个分支藏在 RBAC 权限裂口里：有些安全审计要求严苛的集群，给控制器授予了 `gpunodepools` 的 `get/list/watch` 和 `gpunodepools/status` 的 `update`，却唯独漏掉了主资源 `gpunodepools`（及 `/finalizers`）的 `update/patch` 权限。此时控制器清理外部资源全都成功，甚至还能把 `Status` 写得清清楚楚，唯独走到最后一步摘 Finalizer 时被 API Server 拦在门外。用下面两条命令立刻就能查出这种权限错配：

```bash
$ kubectl auth can-i update gpunodepools.compute.example.com \
  --as=system:serviceaccount:gpu-system:gpu-operator -n tenant-gpu-a
no
$ kubectl auth can-i update gpunodepools.compute.example.com/status \
  --as=system:serviceaccount:gpu-system:gpu-operator -n tenant-gpu-a
yes
```

当第一条返回 `no` 而第二条返回 `yes` 时，元凶便水落石出，补齐对应 `Role` 或 `ClusterRole` 对主资源的 `update`/`patch` 权限，控制器在下一轮重试时就会自动摘除 Finalizer。

第二类根因是准入 Webhook 拦截写操作或后端宕机超时冻结。

很多人排查时只盯着控制器自己，却忘了**无论是用户的 `DELETE` 请求、GC 控制器清理子对象的 `DELETE` 请求、还是业务控制器摘除 Finalizer 发出的 `UPDATE`/`PATCH` 请求，全都要穿过集群里的准入 Webhook 审查链。**

线上最常见出事的两种 Webhook 形态，一种是某个安全策略团队下发了一条规则范围过宽的 `ValidatingWebhookConfiguration`（例如匹配了 `apiGroups: ["*"]`、拦截了 `DELETE` 或拦截了禁止修改旧版 CR 的 `UPDATE`），结果直接把控制器摘 Finalizer 的 `PATCH` 请求一并打回，报出 `admission webhook "..." denied the request`；另一种爆炸半径更大——Webhook 本身没有主动拒绝任何规则，但它配了默认的 `failurePolicy: Fail` 和 `10 秒` 超时，而承载这个 Webhook 的后端 Pod 恰好全挂掉了，导致全集群所有匹配规则对象的删除和更新通通卡死十秒后被强行拒绝。

用一条命令行就能扫出所有可能挡在删除或摘 Finalizer 路径上的 Webhook：

```bash
$ kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations -o json \
  | jq -r '.items[] | select([.webhooks[].rules[]?.operations[]?] | any(. == "DELETE" or . == "UPDATE" or . == "*")) | "\(.kind)/\(.metadata.name)"'
ValidatingWebhookConfiguration/gpu-policy-validator
```

如果还可以读取控制平面指标，顺手执行 `kubectl get --raw /metrics | grep apiserver_admission_webhook_rejection_count` 也能一眼看到准入拒绝计数是不是正在直线蹿升。查到元凶后，应当恢复 Webhook 后端可用副本、收窄 `namespaceSelector` / `objectSelector` 豁免范围（例如明确排除系统命名空间与仅变更 `finalizers` 的清理路径），或者按风险评估调整 `failurePolicy`，切忌在不修 Webhook 的前提下盲目跳过清理流程。

第三类根因是 Finalizer 逻辑依赖的外部服务不可达、凭据失效或指数退避假死。

当清理函数调用的云负载均衡 API、外部数据库接口或硬件管理服务恰好遇到网络隔离阻断、TLS 证书过期、STS Token 失效或目标域名 DNS 不可解析时，控制器每轮清理都会在外部请求上超时折返。

这类故障在线上最具有迷惑性的地方在于时间尺度：按前面讲过的默认指数退避公式计算，从 `5 ms` 起步经过约 `19` 次连续失败（累计耗时约 `22 分钟`）后，退避间隔会撞上 `1000 秒`（约 `16.7 分钟`）封顶，一天重试大约只剩 `86` 次。此时控制器日志每过十几分钟才淡淡地打印一行 `context deadline exceeded` 或 `401 Unauthorized`，如果只看最近几十行日志很容易误判成「控制器早就停了」。修通网络连通性、刷新过期凭据、并给外部 SDK 调用补全 `context.WithTimeout` 后，等待下一个退避周期到来，卡住的对象就会自动跑完释放。

第四类根因是 Finalizer 清理逻辑自身存在 Panic 空转、404 误判或子对象递归互锁。

在较新版本的 `controller-runtime` 里，控制器的 `RecoverPanic` 选项默认设为 `true`。这意味着当你的清理函数里因为空指针解引用（比如外部资源 ID 还没写进 `Status` 对象就进删除路径，代码直接对 `nil` 指针取值）触发 Panic 时，进程并不会崩溃重启，而是被框架捕获并把这轮任务扔回退避队列原地空转；现场表现为 Pod 存活健康、重启次数为 `0`，但 `controller_runtime_reconcile_errors_total` 指标和日志里的同一段 Panic 调用栈却在持续攀升。

另外两种常见代码缺陷同样会把清理锁死：一种是外部云资源其实早已被人工在云控制台删掉了，清理接口返回 `404` 或 `ResourceNotFound`，而代码却把它当成 `err != nil` 不断报错重试；另一种则是「递归卡死」——父对象的清理函数先发起了删除子对象请求，并原地死等「子对象彻底从集群消失后才肯摘掉自己的 Finalizer」，结果偏偏某个子对象自己也因为上述某条原因卡在了 `Terminating` 状态上。

面对递归卡死，千万不要倒过来先强摘父对象的 Finalizer，而应该顺着命名空间列出所有带 `deletionTimestamp` 的对象，从最末端的叶子对象开始先解开死结：

```bash
$ kubectl get all,configmaps,secrets,pvc -n tenant-gpu-a -o json \
  | jq -r '.items[] | select(.metadata.deletionTimestamp != null) | "\(.kind)/\(.metadata.name) -> \(.metadata.finalizers)"'
GPUNodePool/train-pool-a -> ["compute.example.com/gpu-cleanup"]
PersistentVolumeClaim/gpu-cache-pvc -> ["kubernetes.io/pvc-protection"]
Pod/train-worker-0 -> ["compute.example.com/device-lock"]
```

上面这条命令直接戳穿了一整条连锁死结：表面上是 `GPUNodePool` 卡住了，顺手往下一查才发现真正堵死在最末端的是挂载着 `gpu-cache-pvc` 的 `Pod/train-worker-0`，只要先解掉底层 Pod，上层 PVC 和 `GPUNodePool` 就会像多米诺骨牌一样依次清理干净。

第五类根因是前台级联删除（`Foreground`）被带 `blockOwnerDeletion: true` 的从属对象阻塞。

它的现场指纹极其清晰：当你执行完第一组取证命令后，发现对象的 `metadata.finalizers` 数组里根本没有任何自定义控制器字符串，孤零零只躺着一个 `foregroundDeletion`。这明确说明删除卡住的不是它自己，而是它名下某个挂载了 `blockOwnerDeletion: true` 的子对象还在 `Terminating`（或者子对象所在的 CRD 未被 GC 正确加载、甚至 GC 对子对象发出的删除请求被 Webhook 拦住了）。排查时只需要把该命名空间里所有 `ownerReferences` 指向当前父 `UID` 且 `blockOwnerDeletion == true` 的子对象捞出来，按前四类原因先把那个子对象删干净，`foregroundDeletion` 就会由 GC 控制器自动摘除；如果其中某个子对象属于必须保留的资产，那就先修改它的引用把 `blockOwnerDeletion` 置为 `false` 再做解除。

第六类根因则是生产集群上影响力最广、也最容易引发团队阻塞的 **`Namespace` 终结卡在某个 CRD 实例或失效聚合 `APIService` 上**。

先看清 `Namespace` 削除的两段式特例机制：当你删掉一个命名空间时，API Server 给它打上 `deletionTimestamp`，接着 `kube-controller-manager` 里的 `namespace` 控制器拿着写在 `spec.finalizers` 里的 `kubernetes` 令牌，通过 Discovery 枚举集群里所有命名空间级资源类型并逐一清扫。一旦命名空间处于 `Terminating`，所有往里新建资源的请求都会被 `NamespaceLifecycle` 准入控制器直接拒绝（提示 `NamespaceTerminating`），但允许对存量对象做删除或修改（正是靠这条放行规则，我们才能摘除里面对象的 Finalizer）。

只要命名空间里面还剩哪怕一个卡在自定义 Finalizer 上的 CRD 实例，或者集群里曾经装过一套 `metrics-server` 之类的自定义聚合 `APIService`（例如 `v1beta1.custom.metrics.k8s.io`）却忘了清理导致其处于 `Available=False` 状态（让 `namespace` 控制器在 Discovery 阶段根本列不全资源清单），整个命名空间就会无限期挂在 `Terminating`。更麻烦的是，集群里所有租户共用同一个 `namespace` 控制器，卡死的坏命名空间还会持续占用它的工作队列。

遇到命名空间卡死时，先别急着去删命名空间的 Finalizer，直接用下面三条命令读取命名空间控制器汇报的五条标准诊断 Condition 并查出残留物：

```bash
# 1. 读取命名空间控制器自带的五类结构化故障提示
$ kubectl get ns tenant-gpu-a -o jsonpath='{range .status.conditions[*]}{.type}{"\t"}{.status}{"\t"}{.reason}{"\t"}{.message}{"\n"}{end}'
NamespaceDeletionDiscoveryFailure     False   ResourcesDiscovered   All resources successfully discovered
NamespaceContentRemaining             True    SomeResourcesRemain   Some resources are remaining: gpunodepools.compute.example.com has 2 resource instances
NamespaceFinalizersRemaining          True    SomeFinalizersRemain  Some content in the namespace has finalizers remaining: compute.example.com/gpu-cleanup in 2 resource instances

# 2. 检查是否存在失效的 APIService 拖垮全集群 Discovery
$ kubectl get apiservices | grep -v "True"

# 3. 扫清命名空间内任何残余类型（含所有自定义 CRD 实例）
$ kubectl api-resources --verbs=list --namespaced -o name \
  | xargs -n 1 kubectl get --show-kind --ignore-not-found -n tenant-gpu-a
```

读完第一条命令的输出，真相几乎立刻就写在屏幕上了：`NamespaceContentRemaining` 和 `NamespaceFinalizersRemaining` 已经直接点名指出是 `gpunodepools.compute.example.com` 的 `2` 个实例带着 `compute.example.com/gpu-cleanup` 拖住了整个命名空间；而如果第一行 `NamespaceDeletionDiscoveryFailure` 显示为 `True`，就说明病灶不在命名空间里面，而在第二条命令里查出来的坏死聚合 `APIService` 身上。

为了方便你在深夜处理线上故障时拿来即用，我把上述六类 `Terminating` 卡死根因的核心特征、一步取证命令和正确处置方向汇总成了下面这张速查表。

| 根因类别 | 现场典型特征 | 最快的一步取证命令 | 正确处置方向 |
| :--- | :--- | :--- | :--- |
| 1. 控制器缺席、视野受限或无权限 | `finalizers` 含自定义项，日志无记录或报主资源 `403` | `kubectl auth can-i update <cr> --as=system:serviceaccount:<ns>:<sa>` | 恢复控制器 Pod、检查 Cache 范围收窄或补齐主资源 `update` 权限 |
| 2. Webhook 拦截或超时冻结 | `kubectl` 或控制器日志报 `admission webhook denied` 或等 `10s` 超时 | `kubectl get validatingwebhookconfigurations` 筛选 `DELETE`/`UPDATE` | 修复 Webhook 后端副本、用 `namespaceSelector` 豁免或调整 `failurePolicy` |
| 3. 外部服务失联与退避假死 | 外部接口超时、`401`/`403`、每 ~16.7 分钟仅尝试一次 | `kubectl logs` 检索 `timeout`、`401`、`403` 与退避时间线 | 修通网络或刷新云凭证，给外部调用加 `context.WithTimeout` |
| 4. 清理 Panic、404 误判或递归互锁 | Pod 未重启但报错指标猛涨，或等子对象消失形成环路 | 查 `/metrics` 错误增量，并列出同命名空间所有带 `deletionTimestamp` 对象 | 修复 `nil` 指针与 `404` 归为成功；从最末端叶子子对象先解环 |
| 5. 前台删除 `blockOwnerDeletion` 阻塞 | `finalizers` 仅剩 `foregroundDeletion` | 按父 UID 查所有子对象 `ownerReferences` 里的 `blockOwnerDeletion` | 先解卡住的子对象；若需保留子对象数据则先取消其阻塞位 |
| 6. `Namespace` 卡在 CRD 或坏 `APIService` | 命名空间整体 `Terminating`，无法新建对象但旧 CR 仍在 | 查 `ns.status.conditions`、`apiservices` 与 `api-resources` 全量遍历 | 先解卡住的内部 CR 或清理无效 `APIService`，严禁直接跳过清内容 |

## 止血与最后防线：什么时候以及如何安全地人工摘除 Finalizer

看完了六类根因和排查路径，最后我们还必须回答一个每位运维工程师迟早都要面临的现实抉择：如果那个 Operator 团队早已解散、代码仓库彻底找不到、或者底层依赖的外部老系统早就物理报废了，难道这批对象和命名空间就真的要永生永世挂在集群里吗？

当然不是。人工摘除 Finalizer 确实是最后一道止血防线，但你必须在制度和意识上钉死一条底线：**业务控制器的代码里绝对不能在清理连续失败后自己偷偷摘除 Finalizer，人工强摘只能作为经过核对外部资源清单并留存记录的受控运维决策。**

代码里一旦加上「连续报错 N 次就自动移除 Finalizer」的后门，就等于在系统层面把「外部云资源还在继续扣费泄漏」伪装成了「删除成功」，比挂在那里可见的 `Terminating` 危险十倍。而为了避免人工强摘时犯下「为了图省事把对象删掉了、云上账单却漏了一整年」的事故，你在不得不手动干预时，必须严格遵守下面这张四步安全操作流水线。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S1["1. 快照留证<br/>保存 CR 完整 YAML 与 status 里的外部资源 ID"] --> S2["2. 外部核销<br/>登录云平台或设备中心逐一确认并手动释放外部资源"]
    S2 --> S3["3. 摘除闸门<br/>执行 kubectl patch 置空 finalizers 或走 /finalize"]
    S3 --> S4["4. 复核孤儿<br/>确认基于该 UID 的集群内从属子对象也已清理完毕"]

    classDef step1 fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef step2 fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef step3 fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef step4 fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S1 step1
    class S2 step2
    class S3 step3
    class S4 step4
```

图 4 生产环境 Terminating 卡死后人工摘除 Finalizer 的安全止血操作流程

如上图所示，之所以把「快照留证与外部核销」死死卡在「摘除闸门」之前，是因为一旦你先摘掉了 Finalizer，API Server 会在几十毫秒内将整份 CR 对象和里面的 `status` 外部资源 ID、`annotation` 审计字段全部抹除，事后你再想找回究竟是哪一块云盘或弹性 IP 归属这个废弃节点池，已经连线索都找不回来了。

在最后落手敲终端命令时，还要严格区分三种常见强删手段的适用对象与隐藏雷区：

```bash
# 1. 安全摘除普通 CR 对象的 metadata.finalizers（务必先核销外部资源）
kubectl patch gpunodepools.compute.example.com train-pool-a -n tenant-gpu-a \
  --type=merge -p '{"metadata":{"finalizers":null}}'

# 2. 摘除 Namespace 的 spec.finalizers（必须走 /finalize 子资源，不可盲目跳过内部残留 CR）
kubectl get namespace tenant-gpu-a -o json \
  | jq '.spec.finalizers = []' \
  | kubectl replace --raw "/api/v1/namespaces/tenant-gpu-a/finalize" -f -

# 3. 高危警告：强制删除 Pod（不等 kubelet 确认，极易造成节点侧进程脑裂继续运行）
kubectl delete pod train-worker-0 -n tenant-gpu-a --force --grace-period=0
```

上面第一条命令用于解开孤儿 CR；第二条命令专门针对命名空间——因为命名空间的 `kubernetes` 令牌挂在 `spec.finalizers` 里，而 `kube-apiserver` 为删除中的命名空间单独开放了 `/finalize` 子资源接口，专门校验并只允许修改 `spec.finalizers`，比直接编辑整份命名空间规范安全得多。但前提依然是先核销清空命名空间里残余的带外部引用对象，否则强行让命名空间消失只会让里面原本受保护的云资源同时失去清理入口。

至于第三条命令 `kubectl delete pod ... --force --grace-period=0`，则是在一线运维中最容易被滥用的高危操作。按照 Kubernetes 官方文档的明确警告，带上这两个参数后，`kube-apiserver` 会立刻跳过正常等待直接从 `etcd` 抹掉 Pod 记录，而完全不等节点上的 `kubelet` 确认容器进程是否真的已经停止。

结果就是你的有状态工作负载可能依然在原来的失联节点上继续读写共享存储或持有分布式锁，而上层 `StatefulSet` 控制器看到原名 Pod 消失了又在另一台节点上立刻拉起一个同名的 `train-worker-0`，直接把单活身份劈成两半制造数据损坏。因此，不到已经确认目标宿主机彻底物理失联、进程绝无可能继续写入外部系统这一步，绝不要轻易对有状态 Pod 敲出 `--force --grace-period=0`。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 中 `OwnerReference` 级联回收与 `Finalizer` 清理保护的底层原理，以及对象卡在 `Terminating` 状态的系统化排查路径。

回顾整条推演主线，我们首先认清了「创建拥有自愈收敛回路、而删除却没有期望不存在自愈」这层根本不对称，进而把资源回收清晰地拆解成集群内与集群外两条路线：集群内部的从属对象交由 `kube-controller-manager` 里的 Garbage Collector 控制器基于 `OwnerReference` 的 `UID` 绑定、单 `controller: true` 归属、`blockOwnerDeletion` 权限约束以及严格的同命名空间和单向作用域限制，配合 `Background`、`Foreground`、`Orphan` 三种策略完成自动清理；而跨命名空间资源或外部云端硬件配额，则依靠 `metadata.finalizers` 在 `DELETE` 写入 `deletionTimestamp` 返回 `202` 时稳稳拦截住销毁动作，并通过「先挂闸门后建外部资源、带超时幂等清理把 `404` 视为成功、以 `APIReader` 复核终态后再摘除」的四段式模板守住资源不泄漏的底线。

在故障排查侧，我为你梳理了控制器缺席或 RBAC 裂口、Webhook 拦截冻结、外部服务失联与 `1000s` 退避假死、Panic 空转与递归互锁、前台删除阻塞以及 `Namespace` 终结卡在 CRD 或坏 `APIService` 这六类 `Terminating` 卡死根因及取证命令，并立下了「先快照留证并手动核销外部资源，最后才人工强摘 Finalizer」的运维红线。

解决了单个自定义资源「从创建、幂等协调到安全回收」的全生命周期工程难题之后，当你的 Operator 真正在线上稳定服务了半年，产品团队和业务方必然会不断提出新的配置字段甚至结构重构需求——如何在不停服、不破坏旧版客户端、更不静默丢弃存量字段的前提下，把 CRD 从 `v1alpha1` 平滑演进到 `v1`？在下一篇文章 [[云原生/Operator与控制面扩展/04 CRD 多版本演进——OpenAPI Schema、CEL 校验规则与 Conversion Webhook|04 CRD 多版本演进]] 中，我将带你一起拆解 CRD Structural Schema 裁剪边界、CEL 高级跨字段校验规则与 `Conversion Webhook` 双向无损转换的完整工程细节。

## 参考资料

1. Kubernetes Official Documentation, *Finalizers & Using Finalizers to Control Deletion*: https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/
2. Kubernetes Official Documentation, *Owners and Dependents & Garbage Collection*: https://kubernetes.io/docs/concepts/architecture/garbage-collection/
3. Kubernetes Official Documentation, *Configuring Cascading Deletion & Namespace Deletion*: https://kubernetes.io/docs/tasks/administer-cluster/use-cascading-deletion/
4. Kubernetes Official Documentation, *Termination of Pods*: https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/
5. Kubernetes Source Code, `pkg/controller/garbagecollector` & `k8s.io/apimachinery/pkg/apis/meta/v1/types.go`: https://github.com/kubernetes/kubernetes/tree/master/pkg/controller/garbagecollector
6. `sigs.k8s.io/controller-runtime` Package Documentation (`pkg/controller/controllerutil`): https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/controller/controllerutil
