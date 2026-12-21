---
title: "09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制"
date: 2026-12-16
tags: [Kubernetes, 云原生, 控制器模式, 高可用, 软件架构]
keywords: [Controller, Reconcile, PodTemplate, Deployment, ReplicaSet, pod-template-hash, maxSurge, maxUnavailable, 滚动更新, 零停机]
aliases: [控制器模型与Deployment滚动更新, 编排其实很简单]
---

# 09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制

**摘要：**

拥有了 Pod 这只最小调度单位以及 List-Watch 这套分布式神经系统之后，Kubernetes 接下来就要正式回答最核心的编排命题：究竟是谁在驱动成千上万个 Pod 按照期望状态自动化运转。本文顺着「集装箱与吊环类比 → 控制器统一控制循环 → 用控制器对象管理模板对象 → Deployment 与 ReplicaSet 双层分离与哈希隔离 → maxSurge 与 maxUnavailable 精确步长账本 → 滚动卡顿分诊与生产零停机发布全链路」这条因果主线，为你彻底讲透 Kubernetes 容器编排的底层原理。文章先揭秘 `kube-controller-manager` 里「观察-比较-行动」的协调循环、多副本领导者选举与 `ownerReferences` 级联删除垃圾回收机制；再拆解为何 `Deployment` 不直接操作 `Pod` 而是插入 `ReplicaSet` 配合 `pod-template-hash` 实现声明式版本切换、暂停合并、金丝雀发布边界与秒级回滚；随后通过具体的 10 副本滚动推演表算清 `maxSurge` 与 `maxUnavailable` 的反向取整法则与步长扣减，解析 `Available`、`Progressing`、`ReplicaFailure` 三大状态条件与 HPA 冲突的分诊图谱；最后把 `readinessProbe`、`minReadySeconds`、`preStop`、`EndpointSlice` 摘流、`SIGTERM` 优雅连接排空与 `terminationGracePeriodSeconds` 串成一条闭环链路，用真实时间差反例剖析缺少 `preStop` 延迟如何必然引发滚动期 502 报错，并给出可实测的宽限期与缓冲时长算账方法。

## 从集装箱与吊环说起：控制循环与「对象管理对象」的统一哲学

今天我和你分享的主题是：Kubernetes 的控制器模型、`PodTemplate` 抽象，以及 `Deployment` 滚动更新与生产零停机发布的完整机制。

在前面的 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|为什么我们需要 Pod]] 一文中，我曾把容器比作标准的「集装箱」，而 Pod 则是给这只光秃秃的集装箱四面装上了「吊环」——有了 `PodSandbox`、`labels`、探针和共享卷这些吊环，编排系统才能真正抓得住它。

紧接着在上一篇文章 [[云原生/Kubernetes核心原理与架构/08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列|List-Watch 与 Informer 架构]] 中，我们又一起打通了集群控制面的神经系统，搞清楚了 `Reflector`、`DeltaFIFO`、`Indexer` 和 `WorkQueue` 如何把集群状态的每一次风吹草动实时送到控制器门前。

今天，吊环已经焊好了，神经系统也已经接通，真正站在码头上操作这架巨大「吊车」的驾驶员终于要登场了，它就是运行在控制平面里的 `kube-controller-manager`。

如果我们在本地翻开 Kubernetes 源码仓库里的 `pkg/controller/` 目录，你会立刻看到这个「吊车驾驶室」里究竟坐着哪些角色：

```bash
$ ls -d pkg/controller/*/
pkg/controller/cronjob/             pkg/controller/daemon/
pkg/controller/deployment/          pkg/controller/disruption/
pkg/controller/endpointslicemirroring/ pkg/controller/garbagecollector/
pkg/controller/job/                 pkg/controller/namespace/
pkg/controller/nodelifecycle/       pkg/controller/replicaset/
pkg/controller/serviceaccount/      pkg/controller/statefulset/
```

从上面这行简单的目录输出里，你可以看到十几个各司其职的目录：`deployment/`、`replicaset/`、`statefulset/`、`daemon/`、`job/`、`cronjob/`、`garbagecollector/`、`nodelifecycle/` 等等。

它们虽然负责着截然不同的编排业务，但之所以能够被打包在同一个 `kube-controller-manager` 二进制进程里、共用同一套 `SharedInformerFactory` 缓存基础设施运行，是因为它们骨子里遵循着完全同一套编排方法论，也就是源自 Google Borg 十余年大规模运维经验提炼出来的「控制器模式（Controller Pattern）」。

早在 Borg 的运维实践里，Google 工程师就已经总结出一条铁律：在大规模集群里，机器宕机、网络分区和进程崩溃不是偶尔发生的意外，而是每天都在发生的常态。如果把每次故障都当作一次性脚本去修补，系统迟早会在中断恢复时彻底失控；唯一稳健的办法，是不关心差异是如何产生的，只关心「当前实际状态」和「期望终态」之间的差值还在不在。

我们可以用一段极简的 Go 风格伪代码，把这套通用编排骨架里的核心机制——控制循环（Control Loop，也常称为调谐循环 Reconcile Loop 或同步循环 Sync Loop）精确描述出来：

```go
for {
    // 1. 观察（Observe）：从 Informer 本地 Indexer 缓存读取实际状态，零网络查询
    actualState := getActualStateFromInformerCache(key)
    // 2. 期望（Desired）：读取用户提交并持久化在 etcd 中的期望状态 spec
    desiredState := getDesiredStateFromSpec(key)

    // 3. 比较（Diff）并行动（Act）：只要存在差异，就发出 API 写操作推向终态
    if actualState == desiredState {
        continue
    }
    reconcileDiff(desiredState, actualState)
}
```

请看清上面这段代码里的每一个细节。它像极了我们家里墙上的空调恒温器：恒温器从不关心房间里「五分钟前谁打开过窗户」，它只是一遍又一遍地读取温度传感器汇报的当前室温（Actual State），拿它跟遥控器设定的目标温度（Desired State）作比较，只要两者不相等，就驱动压缩机制冷或停机，直到实际室温收敛到目标值。

对应到 Kubernetes 集群里，实际状态往往来自节点上 `kubelet` 通过心跳上报的 Pod 与容器实况，或者由各个控制器实时汇聚的子资源统计数据；而期望状态，则来自用户通过 `kubectl apply` 提交并保存在 `etcd` 里的 YAML 声明。

也正因为每次循环都是基于本地缓存里的「当前全量终态」重新计算差异，而非记录「上一步我做到了哪里」，控制器天然具备了极强的自愈能力：哪怕 `kube-controller-manager` 进程突然崩溃重启、或者在多副本高可用部署下由 `Lease` 租约抢占切换了新的 Leader（领导者）实例，新接手的控制器只需要在启动时通过 `SharedInformerFactory` 同步一次全量本地缓存，就能立刻基于最新状态接棒继续对账，完全不需要交接任何历史执行断点。

在历史演进上，你可能偶尔还听说过一个早期名词叫作 `ReplicationController`（简称 `RC`）。它正是现代 `ReplicaSet` 的前身：早期的 `ReplicationController` 只支持简单的等值标签匹配（例如 `app=order-api`），而 `ReplicaSet` 则在此基础上补齐了基于集合的 `matchExpressions` 选择器（支持 `In`、`NotIn`、`Exists` 等表达式），成为了今天几乎所有无状态工作负载的底层副本基石。

需要注意的是，这套看似万能的控制循环其实隐含着三个成立前提：期望状态 `spec` 必须能表达成可观察的终态而不是过程指令、实际状态 `status` 必须能被准确观测、以及每一次收敛动作都必须幂等。这也是为什么你在 `Deployment` 里写不出「发布过程中每毫秒必须至少有 8 个实例可用」这种纯过程约束，而只能把它近似翻译成 `maxSurge`、`maxUnavailable` 和 `minReadySeconds` 这类可观察的数值门槛。

接下来，我们再往下看一层：具体到 YAML 对象的设计上，Kubernetes 究竟是怎么把「控制循环」和「被控制的 Pod」这两样东西粘合在一起的呢？

**Kubernetes 编排世界最核心的架构哲学，就是「用一种控制器对象，去管理另一种模板对象」。**

我们直接打开一个最常见的 `Deployment` YAML 声明，把它的字段上下剖成两半来看，一切就豁然开朗了：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
spec:
  replicas: 3
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      containers:
      - name: order-api
        image: myrepo/order-api:v1.0.0
        ports:
        - containerPort: 8080
```

你可以把这段配置从第 10 行的 `template:` 处画一条横线，分成上下两个职责完全不同的部分。

上半部分属于控制器自己的控制语义，负责定义「期望状态」与「识别范围」：比如 `spec.replicas: 3` 告诉控制器集群里必须永远维持 3 个副本，而 `spec.selector.matchLabels` 则像一张捕鱼的渔网，规定控制器只统计带有 `app: order-api` 标签的 Pod 数量。

需要注意的是，从 `apps/v1` API 版本开始，`spec.selector` 在对象创建之后就被锁定为不可变字段（Immutable），而且必须严格匹配 `spec.template.metadata.labels` 里的标签子集。如果你试图在线原地修改 `Deployment` 的 `spec.selector`，API Server 准入校验会直接拒绝——因为一旦选择器变了，控制器与既有的下属对象就会瞬间脱钩，正确做法永远是新建一个控制器再逐步迁移流量。

下半部分的 `spec.template` 字段，在 Kubernetes 里有一个专有名称叫作 `PodTemplate`（Pod 模板）。如果你把 `template:` 下面的内容单独拎出来看，会发现它跟一个标准的 Pod 对象的 `metadata` 和 `spec` 几乎丝毫不差——控制器每次发现实际副本数不够时，就照着这份 `PodTemplate` 模具批量压制出新的 Pod 对象提交给 API Server。

为了让你把这两层结构与底层控制环路严丝合缝地对应起来，我画了下面这张结构映射图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph CTRL["控制器对象（如 Deployment / ReplicaSet）"]
        direction TB
        UP["上半部分：控制器定义<br/>spec.replicas=3 / spec.selector / strategy"]
        DOWN["下半部分：PodTemplate 模板<br/>spec.template.metadata + spec.template.spec"]
    end
    CACHE["Informer Indexer 缓存<br/>实际 Pod 状态统计"] -->|"Observe 观察"| LOOP["Reconcile 控制循环<br/>比较 Desired vs Actual"]
    UP -->|"Desired 期望"| LOOP
    LOOP -->|"Act 照模板创建 Pod<br/>并写入 OwnerReference"| API["API Server -> etcd"]
    DOWN -.->|"提供 Pod 模具"| LOOP

    classDef spec fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef tpl fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef loop fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef cache fill:#44475a,stroke:#f1fa8c,color:#f8f8f2

    class UP spec
    class DOWN tpl
    class LOOP,API loop
    class CACHE cache
```

图 1 控制器对象的上下分层结构与 Reconcile 控制循环驱动机制

如上图所示，正是这套「上半部分定规矩、下半部分做模具」的统一设计，贯穿了 `Deployment`、`ReplicaSet`、`StatefulSet`、`DaemonSet` 乃至 `Job` 等所有工作负载控制器；甚至连 `StatefulSet` 里的 `volumeClaimTemplates`，也是沿着同一个思路把 `PVC` 做成了可复制的模板。

不过，光靠 `Label Selector` 认领子对象还不够严谨。如果一个命名空间里恰好有人手工建了一个带着相同 `app: order-api` 标签的独立 Pod，控制器如何处理认领（Adopt）与释放（Orphan），又如何在将来一键删除整个应用时自动清理掉它派生出的全部下属对象呢？

答案就在每个被控制对象的 `metadata.ownerReferences` 字段里：

```yaml
metadata:
  name: order-api-6f8c9d7b5-xk9p2
  ownerReferences:
  - apiVersion: apps/v1
    kind: ReplicaSet
    name: order-api-6f8c9d7b5
    uid: 8a1b2c3d-4e5f-6789-abcd-ef0123456789
    controller: true
    blockOwnerDeletion: true
```

请留意这段字段里的四条关键工程规则：

第一，判断父对象是否依然存在依赖的是全局唯一的 `uid` 而不是 `name`。因为你删掉一个叫 `order-api` 的对象后再重名建一个，新对象的 `uid` 已经完全不同，用 `uid` 才能避免旧遗产被同名新对象误认领。

第二，`controller: true` 声明了谁是这个子对象的直接主控者，一个对象同一时刻最多只能有一个 `controller: true` 的属主。控制器在协调时会检查同一命名空间内匹配自己 `selector` 的对象：若对方没有主控属主则写入 `ownerReferences` 完成认领，若原本归自己管但标签不再匹配则移除引用予以释放。

第三，Kubernetes 严格禁止跨命名空间的 `ownerReference`，同一对象只能由同命名空间内的属主或集群级对象拥有；同时 `blockOwnerDeletion: true` 必须由具备父对象 `finalizers` 更新权限的身份才能设置，否则 `OwnerReferencesPermissionEnforcement` 准入插件会直接拦下，防止普通用户利用依赖关系恶意拖死别人对父对象的删除。

第四，当你执行 `kubectl delete` 删掉父对象时，`kube-controller-manager` 里的 `Garbage Collector`（垃圾回收器）内部的 `GraphBuilder` 会持续通过 `Watch` 维护一张 `owner -> dependents` 内存依赖图，按以下三种传播策略执行级联清理：

```bash
# 1. Background 后台级联删除（默认）：立即从 etcd 删掉父对象，GC 异步清理子对象
$ kubectl delete deployment order-api --cascade=background

# 2. Foreground 前台级联删除：父对象先进入 Terminating 并挂上 foregroundDeletion finalizer，
#    阻塞等待所有 blockOwnerDeletion=true 的子对象全部删干净后再真正抹掉父对象
$ kubectl delete deployment order-api --cascade=foreground

# 3. Orphan 孤儿保留：立即删掉父对象，并清空子对象的 ownerReferences 让其独立存活
$ kubectl delete deployment order-api --cascade=orphan
```

可以看到，正是把血缘关系显式写进了 `ownerReferences`，控制面才不需要把上下级对象硬编码成紧耦合的数据库事务，而是靠垃圾回收器按依赖图异步收敛清理，关于这套级联删除与 `Finalizer` 卡死的排查细节，还可以延伸对照 [[云原生/Operator与控制面扩展/03 Finalizer 与 OwnerReference——垃圾回收器原理、级联删除与 Terminating 卡死排查|Finalizer 与 OwnerReference]]。

## 为什么 Deployment 不直接管 Pod，而要多插一层 ReplicaSet

讲到这里，如果你仔细看一眼刚才那段 `ownerReferences` 的 YAML 示例，一定已经察觉到了一个耐人寻味的地方：上面那个 `order-api-6f8c9d7b5-xk9p2` Pod 的 `ownerReferences` 指向的并不是 `Deployment`，而是一个名叫 `order-api-6f8c9d7b5` 的 `ReplicaSet`。

这就引出了几乎所有学习者都会追问的一个设计问题：既然 `Deployment` 对象里自己就已经写明了 `spec.replicas` 和 `spec.template`，为什么 Kubernetes 不干脆让 `Deployment` 控制器直接去创建和删除 Pod，非要在中间多插一层 `ReplicaSet` 呢？这不是平白无故多出一层 API 对象增加复杂度吗？

其实，这绝不是过度设计，而是声明式滚动更新与多版本回滚在数据模型上的必然要求。

我们不妨顺着「如果 `Deployment` 直接管 `Pod` 会发生什么」反推一下就明白了。

假设你线上有一个 `order-api` 服务，现在正用 `v1` 镜像稳稳跑着 10 个 Pod。今天你要把它升级成 `v2` 镜像，并且业务要求不能一口气全部停机重建，必须一边慢慢拉起 `v2` 的新 Pod，一边逐步下线 `v1` 的旧 Pod。

如果 `Deployment` 直接管理 `Pod`，请问在这个升级进行到一半的时刻，你的集群里同时躺着「7 个 `v1` 版本的 Pod」和「3 个 `v2` 版本的 Pod」，而整个 `Deployment` 对象身上却只有一个标量字段 `spec.replicas: 10` 和一份最新的 `spec.template: v2`。

此时 `Deployment` 控制器立刻就会陷入三重困境：第一，它用同一个 `spec.selector` 去捞 Pod，既捞出 `v1` 又捞出 `v2`，该如何精确表达并控制「`v1` 要维持 7 个、`v2` 要扩到 4 个」？第二，万一此时有个 `v1` 的旧 Pod 所在节点突然宕机，谁来负责按旧模板补齐一个 `v1` 副本而不是错补成 `v2`？第三，如果 `v2` 上线五分钟后发现有严重 Bug 需要立刻回滚到 `v1`，原本 `Deployment` 身上的旧 `v1` 模板早就被覆盖丢掉了，控制器又去哪里找回上一代的完整配置呢？

为了把「维持单一版本固定副本数」和「跨版本协调演进」这两件完全正交的事情彻底拆开，Kubernetes 引入了极其优雅的三层分级模型：`Deployment → ReplicaSet → Pod`。

**ReplicaSet 的唯一职责是盯死「某一个不可变版本」的 Pod 副本数，而 Deployment 则是站在 ReplicaSet 之上的版本编排器，通过一升一降两套 ReplicaSet 的副本数来完成声明式的升级与回滚。**

我们直接在真实的集群终端里执行一次镜像升级，看一眼这三层对象究竟是如何配合的：

```bash
$ kubectl set image deployment/order-api order-api=myrepo/order-api:v2.0.0
deployment.apps/order-api image updated

$ kubectl get rs -l app=order-api
NAME                   DESIRED   CURRENT   READY   AGE
order-api-5c7b9f8d4    0         0         0       42m
order-api-6f8c9d7b5    3         3         3       1m

$ kubectl get pods -l app=order-api --show-labels
NAME                         READY   STATUS    RESTARTS   AGE   LABELS
order-api-6f8c9d7b5-k4m2p    1/1     Running   0          1m    app=order-api,pod-template-hash=6f8c9d7b5
order-api-6f8c9d7b5-q9x7n    1/1     Running   0          52s   app=order-api,pod-template-hash=6f8c9d7b5
order-api-6f8c9d7b5-z2v8w    1/1     Running   0          45s   app=order-api,pod-template-hash=6f8c9d7b5
```

把目光停在上面输出里那一串看似随机的后缀 `5c7b9f8d4` 和 `6f8c9d7b5` 上，以及 Pod 标签里多出来的那个 `pod-template-hash=6f8c9d7b5`——这串字符，正是两个 `ReplicaSet` 能够同处一个命名空间、共享相同的业务标签 `app=order-api`、却永远不会互相抢夺对方 Pod 的隔离密码。

在 `Deployment` 控制器源码内部，每当它收到一次对象变更并发现用户改了 `spec.template` 里的任何内容，控制器就会对整份 `spec.template` 执行一次确定性序列化（字段排序后的深打印），随后喂进 `FNV-32a` 哈希算法算出一个 32 位无符号整数，再通过一套特意剔除了元音字母和易混淆字符 `0/1/o/l` 的安全字母表 `bcdfghjklmnpqrstvwxz2456789` 编码成这个最长十位的字符串（万一遇到极小概率的哈希碰撞，控制器还会把 `status.collisionCount` 加一并混入输入重新计算）。

紧接着，`Deployment` 控制器把这个算出来的 `pod-template-hash` 同时注入到三个地方：新建 `ReplicaSet` 的名字后缀、该 `ReplicaSet` 的 `spec.selector.matchLabels` 选择器、以及它旗下所有 Pod 模板的 `labels`。

这样一来，哪怕新旧两个版本的 Pod 都带着相同的业务标签 `app=order-api` 以便继续被同一个 `Service` 选中承接流量，但在控制器视野里，`order-api-5c7b9f8d4` 只认 `app=order-api, pod-template-hash=5c7b9f8d4`，而 `order-api-6f8c9d7b5` 只认 `app=order-api, pod-template-hash=6f8c9d7b5`，两者的选择器在集合上严格互斥、绝不重叠。

同时请留意一个高频实操疑问：在修改 `Deployment` 时，到底哪些字段变动会触发生成新 `ReplicaSet` 并发起一轮滚动更新，哪些字段变动只会就地缩放而不换版呢？

判据其实非常唯一：只要改动落在 `spec.template` 大括号里面（例如镜像标签 `image`、环境变量 `env`、资源配额 `resources`、挂载卷 `volumes`、或者 `spec.template.metadata` 里的业务标签和注解），都会改变 `pod-template-hash` 并分裂出新的 `ReplicaSet`；相反，改动落在 `spec.template` 外面（例如 `spec.replicas`、滚动策略 `maxSurge`、`minReadySeconds`、`revisionHistoryLimit`）时，控制器只会调整现有 `ReplicaSet` 的目标副本数或协调行为，绝不会重建 Pod。

> [!note] 备注：Pod 命名长度限制与 ConfigMap 触发滚动的常见套路
> 由于 Pod 的名称由 `<Deployment 名>-<10 位哈希>-<5 位随机后缀>` 拼成，如果你的业务需要把 Pod 主机名注册进旧版服务发现或遵循 RFC 1123 的 63 字符 DNS 标签上限，建议把 Deployment 名称控制在 40 个字符以内。另外，很多团队用 Helm 或 Kustomize 在 `spec.template.metadata.annotations` 里塞入一个 `ConfigMap` 内容的 SHA256 校验和，正是利用了「模板注解变动也会触发哈希更新」这一机制，让业务配置变更顺带触发滚动发布。

我把 `Deployment`、新旧两代 `ReplicaSet`、`PodTemplate` 哈希隔离以及 `revisionHistoryLimit` 清理边界画成了下面这张架构关系图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    DEP["Deployment order-api<br/>spec.replicas=3 / revision=2"]
    DEP -->|"OwnerReference + 缩容至 0"| RS1["旧 ReplicaSet order-api-5c7b9f8d4<br/>selector: app=order-api, pod-template-hash=5c7b9f8d4<br/>annotation revision=1"]
    DEP -->|"OwnerReference + 扩容至 3"| RS2["新 ReplicaSet order-api-6f8c9d7b5<br/>selector: app=order-api, pod-template-hash=6f8c9d7b5<br/>annotation revision=2"]
    RS1 -.->|"保留快照，超出 revisionHistoryLimit 后清理"| HIST["历史版本槽位（默认保留 10 个）"]
    RS2 -->|"OwnerReference"| P1["Pod v2<br/>hash=6f8c9d7b5"]
    RS2 -->|"OwnerReference"| P2["Pod v2<br/>hash=6f8c9d7b5"]
    RS2 -->|"OwnerReference"| P3["Pod v2<br/>hash=6f8c9d7b5"]

    classDef dep fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef rsold fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef rsnew fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef pod fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class DEP dep
    class RS1,HIST rsold
    class RS2 rsnew
    class P1,P2,P3 pod
```

图 2 Deployment 通过双 ReplicaSet 与 pod-template-hash 实现版本隔离与历史保留

从上图中不难看出，正是因为升级完成之后，旧的 `ReplicaSet` `order-api-5c7b9f8d4` 只是被缩容成了 `replicas: 0` 而没有被立刻删除，Kubernetes 的多版本历史与秒级声明式回滚才会变得如此优雅而简单。

我们可以用一条 `kubectl rollout history` 和 `kubectl rollout undo` 命令来验证这个机制的真实运作方式：

```bash
$ kubectl rollout history deployment/order-api
REVISION  CHANGE-CAUSE
1         kubectl apply --filename=order-api-v1.yaml
2         kubectl set image deployment/order-api order-api=myrepo/order-api:v2.0.0

$ kubectl rollout undo deployment/order-api --to-revision=1
deployment.apps/order-api rolled back

$ kubectl rollout history deployment/order-api
REVISION  CHANGE-CAUSE
2         kubectl set image deployment/order-api order-api=myrepo/order-api:v2.0.0
3         kubectl apply --filename=order-api-v1.yaml
```

注意看上面最后一次 `rollout history` 的输出里一个非常反直觉的编号变化：原本的 `REVISION 1` 并没有停留在 `1`，而是变成了 `REVISION 3`。

原因其实一点也不神秘：Kubernetes 的 `revision`（保存在对象注解 `deployment.kubernetes.io/revision` 上）本质上是一个只增不减的单调计数器，而不是静态版本号。当你执行 `kubectl rollout undo --to-revision=1` 时，`kubectl` 并不是在服务端按下「时光倒流键」，而是先查出注解 `revision=1` 的那个旧 `ReplicaSet` 对象，把它的 `spec.template`（剔除 `pod-template-hash`）重新 `PATCH` 回 `Deployment` 的 `spec.template` 上。

紧接着，`Deployment` 控制器收到 `template` 变更通知，在既有的 `ReplicaSet` 列表里做一次忽略哈希标签的深比较，一眼认出了原来已经缩容到 `0` 的 `order-api-5c7b9f8d4`，于是把它重新唤醒复活、将它的 `revision` 注解改写为当前最大值加一（即 `3`，并把曾用过的 `1` 记入 `revision-history` 注解），然后像一次普通发布那样把它从 `0` 扩容到 `3`，同时把 `v2` 的 `ReplicaSet` 从 `3` 缩容回 `0`。

同样地，当你在线上执行 `kubectl rollout restart deployment/order-api` 时，底层走的也是完全一样的套路——`kubectl` 往 `spec.template.metadata.annotations` 里写入了一个 `kubectl.kubernetes.io/restartedAt` 时间戳，借此故意改变 `pod-template-hash`，骗出一个新的 `ReplicaSet` 跑完一轮标准滚动替换；这也就意味着 `rollout restart` 绝不是原地重启容器进程，它会完整新建一批拥有新 IP 的 Pod，同时也会消耗一个 `revisionHistoryLimit` 历史槽位。另外顺带提一句，`rollout history` 输出里的 `CHANGE-CAUSE` 列其实来源于对象上的 `kubernetes.io/change-cause` 注解；早期教程里常见的 `kubectl apply --record` 参数早已被社区正式废弃，现在规范的做法是由 CI/CD 发布流水线在提交 YAML 或 `annotate` 时显式把发布说明或 Git 提交号写入 `kubernetes.io/change-cause` 注解，控制器在创建新 `ReplicaSet` 时会自动把这条注解复制并留档下来。

同时别忘了，回滚刚完成后的头几十秒往往是线上服务最脆弱的窗口期。因为旧的 `ReplicaSet` 在上一轮发布缩容归零时，它底下的所有旧 Pod 早就被彻底销毁了，`rollout undo` 并不是把原本运行着的旧进程找回来，而是照着旧模板重新拉起一批全新的冷启动 Pod——它们的本地缓存是空的、数据库连接池需要重新握手、JVM 热点代码也需要重新预热，如果此时直接承受全量高峰流量，延迟反而可能比平时更高，需要留出充足的观察与预热时间。

此外，如果你需要把「改镜像」「改环境变量」和「改资源配额」三次分开的操作合并成一次滚动发布，而不是触发三次版本分裂吞掉三个历史槽位，还可以借助 `kubectl rollout pause`（将 `spec.paused` 设为 `true`）先把控制器切进「只允许缩放副本数、冻结版本模板推进」的暂停分支；等全部字段修改提交完毕后再执行 `kubectl rollout resume`，控制器就会基于最终模板一次性拉起唯一一个新 `ReplicaSet`。但切记一点：处于暂停状态的 `Deployment` 会把 `Progressing` 置为 `Unknown` 且拒绝执行 `kubectl rollout undo`，线上千万别暂停后忘记恢复导致集群长期停在老旧版本。

顺带多提一个工程师常在灰度发布里踩中的操作误区。因为 `Deployment` 原生并没有内置金丝雀比例字段，有些团队会尝试在发布到一半时执行 `rollout pause`，然后手工 `kubectl scale rs` 去直接改新 `ReplicaSet` 的副本数来微调灰度流量占比；这在实际上几乎总是徒劳的，因为只要后面发生任何一次扩缩容事件，`Deployment` 控制器就会按照既定比例重新折算所有活跃 `ReplicaSet` 的副本数，瞬间把你手工改出来的数字抹平。真正可控的金丝雀做法只有两条路：要么部署两套共享业务标签（或配合网关权重）的独立 `Deployment`，要么容忍单 `Deployment` 在 `maxSurge` 粗粒度窗口下暂停观察，再整体放量恢复。

这里顺便提一个生产配置红线：`spec.revisionHistoryLimit` 的默认值是 `10`，它只统计副本数为 `0` 的旧历史 `ReplicaSet`（当前正在运行的 `ReplicaSet` 不计入配额）。在线上集群里千万不要为了「看着干净」而把它设成 `0`——一旦设为 `0`，每次滚动完成旧的 `ReplicaSet` 就会立刻被清掉，故障时执行 `rollout undo` 只会收到冷冰冰的 `unable to find specified revision in history` 报错；甚至设为 `1` 也存在二次回滚风险（回滚一次后，原本出问题的版本变成唯一历史，万一老版本也有问题想再退或切回就无对象可用），建议生产环境保留在 `5` 到 `10` 个之间。另外也要记住，`rollout undo` 只回滚 `spec.template` 模板，不会回滚 `spec.replicas`、滚动策略或 `minReadySeconds`，这对接入了 HPA 自动扩缩容的服务来说反而是保护性的设计，避免回滚版本时连带把高峰期已经扩出来的副本数一刀砍回老配置。

## 算清滚动更新的精确步长账本：maxSurge 与 maxUnavailable

搞明白了 `Deployment` 如何用两个 `ReplicaSet` 一升一降切换版本之后，接下来一个经常让线上发布团队算糊涂的问题就来了：新 `ReplicaSet` 到底每次多扩几个，旧 `ReplicaSet` 到底每次少缩几个，为什么我明明按网上教程配了默认的 `25%`，实际发布时看到的 Pod 数量变化却跟直觉完全不一样？

要彻底算清这笔账，我们必须翻开 `Deployment` 控制器源码（`pkg/controller/deployment/sync.go` 与 `rolling.go`）里的两把尺子，也就是 `spec.strategy.rollingUpdate` 下那两个鼎鼎大名的栅栏参数：`maxSurge` 和 `maxUnavailable`。

先看它们的精确数学定义：

- `maxSurge`（最大超额数，默认 `25%`）：滚动更新期间，集群里允许同时存在的总 Pod 数量（新版本加上旧版本，含未就绪与创建中）超出 `spec.replicas` 的上限，即 `总 Pod 上限 = spec.replicas + maxSurge`。
- `maxUnavailable`（最大不可用数，默认 `25%`）：滚动更新期间，允许处于不可用状态的 Pod 数量上限，换言之整个过程必须守住的最低可用服务底线，即 `最低可用数 = spec.replicas - maxUnavailable`。

这里藏着第一个反直觉的算术规则：**当这两个参数写成百分比时，Kubernetes 在 ResolveFenceposts 函数里采用的是「方向完全相反的取整策略」——maxSurge 永远向上取整，而 maxUnavailable 永远向下取整。**

为什么社区要把取整方向故意写反呢？你可以代入一个 `replicas: 1` 或 `replicas: 3` 的小服务试算一下就懂了：`25%` 乘以 `1` 是 `0.25`，如果两者都向下取整，算出来的 `maxSurge` 和 `maxUnavailable` 就会双双变成 `0`，导致既不允许超建一个新 Pod、也不允许先删一个旧 Pod，整个滚动更新从第一秒起彻底死锁动弹不得。通过让 `maxSurge` 向上取整变成 `1`、`maxUnavailable` 向下取整变成 `0`，小副本数的默认配置反而自动退化成了最稳妥的「先建 1 个新 Pod 就绪，再删 1 个旧 Pod」零可用性损失模式。

顺便提一下两个边界兜底：如果你在 YAML 里显式把 `maxSurge: 0` 和 `maxUnavailable: 0` 一起写死，API Server 准入校验会直接报错拒绝提交；但如果因为百分比向下取整导致计算结果恰好碰巧双双归零（例如 `replicas: 3`、`maxSurge: 0`、`maxUnavailable: 25%`），控制器内部会触发安全兜底，自动把 `maxUnavailable` 强行拉起为 `1`（而不是改 `maxSurge`，因为配额或节点空间可能本来就不允许超建）。

理清了上限和下限的算术之后，我们还要看清 `Deployment` 控制器在每一轮 `Reconcile` 里的两个核心动作规则：

1. 单轮只朝一个方向推进（先尝试扩新，扩不动再缩旧）：每轮进入 `rolloutRolling` 时，控制器先调 `reconcileNewReplicaSet`。只要新版本副本数还没达标且总 Pod 数低于 `replicas + maxSurge`，它就直接一口气把新 `ReplicaSet` 补齐到上限并立刻结束本轮协调；只有当总 Pod 数已经顶到 `replicas + maxSurge` 天花板、新版本一步也扩不了时，才会往下走进 `reconcileOldReplicaSet` 去缩减旧版本。
2. 缩旧额度必须先扣除「新版本里还没就绪的 Pod 数」：这是整套步长计算里最精妙、也最容易算错的一步。缩旧公式为 `可缩减旧 Pod 数 = 当前总 Pod 数 - 最低可用数 - 新 ReplicaSet 中尚未可用的 Pod 数`。之所以要扣除新版本里尚未可用的 Pod，是因为那些正在拉镜像、还没通过健康检查的新 Pod 已经实打实占用了「不可用名额」，如果不扣掉它们就把旧 Pod 砍光，集群的真实可用服务能力就会瞬间跌穿 `minAvailable` 底线。

接下来，我们拿一个 **10 副本（`spec.replicas: 10`）** 的线上服务，用默认的 `maxSurge: 25%`（向上取整得 `3`）和 `maxUnavailable: 25%`（向下取整得 `2`）亲自走一遍每一轮的精确账本。此时，总 Pod 天花板是 `10 + 3 = 13`，最低可用底线是 `10 - 2 = 8`。

| 协调轮次 | 触发事件与阶段判断 | 旧 RS 期望/可用 | 新 RS 期望/可用 | 当前总 Pod 数 | 本轮动作与步长计算依据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 第 0 轮 | 初始稳态，镜像更新触发发布 | `10 / 10` | `0 / 0` | `10` | 创建新 RS，准备开始推进 |
| 第 1 轮 | `总 Pod (10) < 上限 (13)`，优先扩新 | `10 / 10` | `0 → 3 (0 可用)` | `13` | 一次补齐 `13 - 10 = 3` 个新 Pod，本轮结束 |
| 第 2 轮 | `总 Pod (13)` 顶满上限，转入缩旧 | `10 → 8 (8 可用)` | `3 / 0` | `11` | `13 - 8 - (3 - 0) = 2`，立即先缩 2 个旧 Pod |
| 第 3 轮 | 缩旧后 `总 Pod (11) < 上限 (13)`，继续扩新 | `8 / 8` | `3 → 5 (0 可用)` | `13` | 腾出 2 个空位，再补 `13 - 11 = 2` 个新 Pod |
| 第 4 轮 | 2 个新 Pod 就绪且满足 `minReadySeconds` | `8 → 6 (6 可用)` | `5 / 2` | `11` | 新未可用数为 `5 - 2 = 3`，再缩 `13 - 8 - 3 = 2` 个旧 Pod |
| 第 5 轮 | `总 Pod (11) < 上限 (13)`，继续扩新 | `6 / 6` | `5 → 7 (2 可用)` | `13` | 再补 `13 - 11 = 2` 个新 Pod，新未可用数变为 `5` |
| 第 6 轮 | 又一批 3 个新 Pod 变为可用（新可用达 `5`） | `6 → 3 (3 可用)` | `7 / 5` | `10` | 新未可用数为 `7 - 5 = 2`，缩减 `13 - 8 - 2 = 3` 个旧 Pod |
| 后续轮次 | 交替推进直至新 RS 达到 `10` | `0 / 0` | `10 / 10` | `10` | 旧 RS 副本归零并作为历史版本保留，发布完成 |

请对照着上面这张账本里的第 2 轮仔细看一眼，很多人都会在这一行产生顿悟：哪怕 3 个新 Pod 一个都还没启动起来，控制器在第 2 轮就已经把旧的 `ReplicaSet` 从 10 个直接删掉了 2 个。因为从数学账本上看，旧的 10 个只要留 8 个就已经守住了 `minAvailable = 8` 的底线，那 2 个允许不可用的额度正好用来提前换出 2 个新槽位。

现在，我们再把同一份 10 副本配置改成线上关键业务最常采用的「零可用性折损」参数：`maxSurge: 1`、`maxUnavailable: 0`（总 Pod 上限 `11`，最低可用底线 `10`）。同样套用这条公式你就会看到截然不同的节奏：第 1 轮新 `ReplicaSet` 扩出 `1` 个（总数 `11`）；第 2 轮只要这个新 Pod 还没变成 `Available`，`11 - 10 - (1 - 0) = 0`，可缩旧额度精确等于 `0`，控制器寸步不让，绝不杀任何一个旧 Pod；直到第 1 个新 Pod 彻底就绪，可缩旧额度变成 `11 - 10 - 0 = 1`，旧 `ReplicaSet` 才稳稳撤掉 `1` 个，从而严格走成「上一换一」的台阶。

需要注意的是，在真实滚动过程中集群里瞬时存在的总 Pod 数有时甚至还会略微超过 `replicas + maxSurge`（尤其是宽限期很长时）。原因在于 `Deployment` 控制器缩容旧 Pod 后，被删掉的旧 Pod 一旦打上 `deletionTimestamp` 处于 `Terminating` 状态，就不再计入可用副本，控制器为了继续往前推进就会创建新的 Pod；而旧 Pod 占用的节点内存与 CPU 资源要等到 `preStop` 和排空走完才会真正释放。因此容量规划时一定要给节点池和命名空间配额多留出一点缓冲空间。

我把 `Deployment` 控制器在每一轮滚动更新里的完整决策树画成了下面这张流程图，你可以结合刚才的公式逐个分支核对。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["进入 rolloutRolling 协调"] --> CHECK_NEW{"1. 新 RS 副本数 < spec.replicas<br/>且 总 Pod < replicas + maxSurge？"}
    CHECK_NEW -->|"是（先扩新）"| SCALE_UP["按差额扩容新 RS 至总上限<br/>更新 status 后结束本轮"]
    CHECK_NEW -->|"否（总 Pod 已达上限或新 RS 已满）"| CALC["2. 计算可缩旧额度：<br/>allPods - minAvailable - newRSUnavail"]
    CALC --> CHECK_OLD{"可缩旧额度 > 0<br/>且 存在可用/未终止旧 Pod？"}
    CHECK_OLD -->|"是（再缩旧）"| SCALE_DOWN["按从旧到新顺序缩容旧 RS<br/>更新 status 后结束本轮"]
    CHECK_OLD -->|"否（等待新 Pod 就绪）"| UPDATE_ST["仅刷新 Deployment status 与 conditions<br/>等待下一轮 Watch 唤醒"]

    classDef start fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef dec fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef act fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef wait fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class START start
    class CHECK_NEW,CHECK_OLD dec
    class SCALE_UP,SCALE_DOWN act
    class CALC,UPDATE_ST wait
```

图 3 Deployment 控制器滚动更新的单轮扩新与缩旧决策流程图

从上图中不难看出，发布速度卡不卡、卡在哪一步，全都写在了 `Deployment` 的 `status` 数字与 `conditions` 体检报告里。

在线上执行 `kubectl rollout status deployment/order-api` 卡住不动时，切忌上来就盲目重启或强制删除 Pod。实际上 `rollout status` 内部只是按固定顺序检查几组数字和条件，我们可以直接看 `Deployment` 的五个核心 `status` 字段和三大 `conditions` 来做分层分诊：

```bash
$ kubectl get deployment order-api -o jsonpath='{.metadata.generation}{" / "}{.status.observedGeneration}{"\n"}'
12 / 12

$ kubectl get deployment order-api -o jsonpath='{range .status.conditions[*]}{.type}{"\t"}{.status}{"\t"}{.reason}{"\n"}{end}'
Available       True    MinimumReplicasAvailable
Progressing     False   ProgressDeadlineExceeded
```

上面这两条命令的输出就是最精准的体检报告。先核对 `status.observedGeneration` 是否等于 `metadata.generation`——不相等说明控制面压根没看到本次变更；若已追平，再去比对 `updatedReplicas`（新版本到底创建了多少）、`readyReplicas`（多少已经通过就绪探针）和 `availableReplicas`（多少通过探针且熬过了 `minReadySeconds` 观察窗）。日常执行 `kubectl get deploy` 时看到的 `READY`、`UP-TO-DATE`、`AVAILABLE` 三列展示值，背后正是一一映射自这几个状态字段；如果看到 `UP-TO-DATE` 已经追平目标副本数但 `READY` 迟迟上不去，多半是新 Pod 的就绪探针过不去或者正在等旧 Pod 退场。

更进一步，哪怕你连一条 `jsonpath` 都不敲，直接盯着 `kubectl rollout status` 卡死时打印出来的那句提示语，也能反推出它卡在哪条不等式上：`Waiting for deployment spec update to be observed...` 对应控制面还没处理这一代变更；`N out of M new replicas have been updated...` 对应新版本还没扩满；`N old replicas are pending termination...` 对应旧版本 Pod 卡在终止清理里退不下去；`N of M updated replicas are available...` 则说明新 Pod 已经就绪但还没走完 `minReadySeconds` 观察窗（顺带提醒，在 CI 流水线里调用 `kubectl rollout status` 时务必加上 `--timeout` 参数，因为它的默认超时是零，含义是永久挂起等待，一次发布卡死就会把整个构建执行器死死占住）。

把这几个状态组合串成一棵分诊树，就是你在生产值班时最快的定位路径：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["rollout status 长时间停滞"] --> B{"1. generation 等于<br/>observedGeneration？"}
    B -->|"否"| C["控制面滞后：<br/>查 controller-manager 状态与 Watch"]
    B -->|"是"| D{"2. updatedReplicas 小于<br/>spec.replicas？"}
    D -->|"是（新版本扩不满）"| E{"ReplicaFailure=True？"}
    E -->|"是（FailedCreate）"| F["API 层拒绝创建：<br/>查 ResourceQuota 配额与准入 Webhook"]
    E -->|"否（看新 Pod 状态）"| G["查新 Pod 事件：<br/>Pending 调度受阻 / ImagePullBackOff"]
    D -->|"否（新 Pod 已建满）"| H{"3. availableReplicas 小于<br/>updatedReplicas？"}
    H -->|"是"| I["就绪或观察窗未过：<br/>查 readinessProbe 与 minReadySeconds"]
    H -->|"否（新版本已全就绪）"| J["旧版本退不掉：<br/>查 Terminating Pod 宽限期、钩子与卷卸载"]

    classDef q fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef r fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef w fill:#44475a,stroke:#f1fa8c,color:#f8f8f2

    class A,B,D,E,H q
    class C,F,G,I,J r
```

图 4 Deployment 滚动发布卡顿的四步分诊决策路径

如上图所示，这里面有两处在线上最容易误判的盲区需要额外点破。

第一处是准确读懂三大条件 `Available`、`Progressing` 和 `ReplicaFailure` 的真实语义边界。很多监控告警脚本把 `Available=True` 当成「发布成功」，其实大错特错：`Available` 衡量的仅仅是「当前可用副本数是否守住了 `replicas - maxUnavailable` 下限」，在发布进行到一半、新旧混跑但最低下限达标时，`Available` 同样是 `True`；反过来，真正说明发布已经跌破 SLA 赔付服务可用性的，是 `Available=False (MinimumReplicasUnavailable)`。

而 `Progressing` 衡量的是「这次发布还在不在往前走」：新版本刚建 `ReplicaSet` 时 `reason` 是 `NewReplicaSetCreated`，找到已有版本回滚时是 `FoundNewReplicaSet`，正常推进时每有一批新副本可用就刷新 `ReplicaSetUpdated`，全部铺满可用时转为 `NewReplicaSetAvailable`；人工暂停或恢复时则刻意采用 `Unknown`（`DeploymentPaused` / `DeploymentResumed`）而不是 `False`，避免把运维主动暂停误报成发布失败告警；只有当超过 `progressDeadlineSeconds`（默认 600 秒）仍无进展时才会变成 `False (ProgressDeadlineExceeded)`。需要注意的是，**超时后的 Deployment 控制器只会把 Progressing 标成 False 让流水线报错，它绝对不会自动触发回滚**，真正止损依然要人工或发布平台执行 `rollout undo`。

至于 `ReplicaFailure`，它只反映 `ReplicaSet` 创建或删除 Pod 被 API Server 拒绝（`FailedCreate` / `FailedDelete`），比如撞上了命名空间配额上限 `exceeded quota` 或被准入 Webhook 策略拦截，你可以直接用 `kubectl describe rs` 在 Events 里抓到原话：

```bash
$ kubectl describe rs order-api-6f8c9d7b5
Events:
  Type     Reason        Age                From                   Message
  ----     ------        ----               ----                   -------
  Warning  FailedCreate  12s (x8 over 45s)  replicaset-controller  Error creating: pods "order-api-6f8c9d7b5-9x2kp" is forbidden: exceeded quota: compute-quota, requested: cpu=500m, used: cpu=12, limited: cpu=12
```

相反，如果 Pod 已经通过了 API Server 校验并建了出来，只是因为节点 CPU/内存不足处于 `Pending`，或者因为三节点三副本搭配了硬反亲和却配着默认 `maxSurge: 25%`（需要第四个位置才能扩出第 4 个 Pod）导致新 Pod 调度不出去，此时 `ReplicaFailure` 根本不会变成 `True`，必须去 `kubectl describe pod` 里查看调度器留下的失败事件。

第二处是与 HPA（Horizontal Pod Autoscaler）和 GitOps 共存时的字段所有权冲突。HPA 通过 `scale` 子资源持续改写 `Deployment` 的 `spec.replicas`，而 `Deployment` 控制器在扩缩容期间会按比例折算所有活跃 `ReplicaSet` 的副本数；如果你在 GitOps 仓库的 YAML 里死死写着 `replicas: 10`，而 HPA 在业务高峰期刚把副本拉到 `18`，下一次 GitOps 同步就会把副本数强行抹回 `10`，制造出剧烈的锯齿抖动。因此接入了 HPA 的服务，在声明式 YAML 清单里应当彻底省略 `spec.replicas` 字段（或在 GitOps 工具里配置忽略 `spec.replicas` 差异），并把 HPA 的 `maxReplicas` 压在命名空间配额天花板减去 `maxSurge` 之后的安全水位以下，防止流量高峰把 `maxSurge` 所需的发布溢出空间彻底吃光。

另外，还需要明确三条极易踩错的编排边界：第一，如果新旧两个版本的业务在逻辑上彻底不兼容（比如新版本改了共享文件锁协议或者数据库不兼容变更，同一时刻集群里绝对不能同时跑两个版本），那就不能用 `RollingUpdate`，必须把 `spec.strategy.type` 显式设为 `Recreate`——控制器会先把全部旧 Pod 彻底杀光删除，确认一个不剩后再创建新 Pod，以一次完整的服务中断换取版本绝对纯净（同时注意把 `progressDeadlineSeconds` 调大到足以容纳「旧 Pod 全部退出 + 新 Pod 全部就绪」的总耗时）。第二，很多人以为 `PodDisruptionBudget`（PDB）能在滚动发布时保护服务可用性，其实这是一个普遍的误解：PDB 只约束通过 Eviction API 发起的自愿驱逐动作（比如 `kubectl drain` 排空节点或 Cluster Autoscaler 缩容节点），而 `Deployment` 缩容旧 `ReplicaSet` 时直接调用的是 Pod 的 `Delete` 接口，因此 PDB 根本不会拦截滚动更新，但滚动更新消耗掉的不可用配额却会占满 PDB 预算，导致发布期间节点 `drain` 维护被堵住。第三，千万不要把需要稳定网络身份、有序启停或者独立持久化磁盘的有状态数据库硬塞进 `Deployment` 里——因为 `Deployment` 旗下所有 Pod 的名字后缀全靠随机生成、创建与销毁完全无序，且所有副本共享同一份 `PodTemplate` 里的 PVC 声明，一旦多副本同时挂载 `ReadWriteOnce` 块存储就会瞬间爆发 `Multi-Attach` 冲突。

## 生产零停机发布全链路：从 readinessProbe、EndpointSlice 到 preStop 与 SIGTERM

把上面这笔 `maxSurge` 与 `maxUnavailable` 的容量账算清楚之后，很多工程团队就会自信地拍胸脯：「我已经配了 `maxUnavailable: 0`，也配了 HTTP 健康检查探针，这下滚动发布总该真正做到零停机了吧？」

遗憾的是，只要流量稍微大一点，你在真实生产环境里几乎必然会在每一次发布窗口的网关日志里，看到零星飘过的几十个 `502 Bad Gateway` 或 `Connection Reset` 报错。量不大，持续一两秒就自动消失，人工去复现又死活复现不出来。

为什么守住了 `maxUnavailable: 0`、旧 Pod 也确实在新 Pod 就绪之后才开始删除，流量还是会掉进黑洞里呢？

原因就在于，很多团队只管住了控制面的「副本数量账」，却忽略了在删除一个旧 Pod 的那短短一两秒钟里，**控制面摘流与节点侧杀进程这两条完全独立的异步链路之间，存在着一条结构性的时序竞态。**

让我们把时钟拨回到某个旧 Pod 被 `ReplicaSet` 控制器调用 `Delete` 的那一毫秒（记作 `T0`），看一看 API Server 往这个 Pod 的 `metadata.deletionTimestamp` 写下删除时间戳之后，集群里到底同时发生了哪两件事。

第一条链路叫作「终止链路」，它从 API Server 出发，只需要经过短短两跳：API Server 通过 `Watch` 事件通知这个 Pod 所在宿主机上的 `kubelet`（通常只需要几十毫秒），`kubelet` 立刻停止对该 Pod 的 `liveness` / `readiness` 探针，并直接调用 `containerd` CRI 接口向业务容器的 `PID=1` 进程发送 `SIGTERM` 信号。绝大多数 Web 框架在没有做特殊信号处理的默认配置下，收到 `SIGTERM` 后的第一反应就是立刻执行 `close(listener)` 关掉监听端口并退出进程——整个过程在 `T0 + 50ms` 左右就已经结束。

第二条链路叫作「摘流链路」，它走的路径却漫长得多，至少要跳四道而且要在集群里广播给所有转发节点：API Server 同样通过 `Watch` 通知 `EndpointSlice` 控制器；`EndpointSlice` 控制器把该 Pod 在切片里的状态标为 `terminating: true, ready: false` 再写回 API Server（完成控制面「语义摘除」，约 `T0 + 100ms`）；紧接着 API Server 再把这个变更通过 `Watch` 扇出推送给集群里几百台机器上的 `kube-proxy` 以及入口处的 `Ingress` 控制器或外部网关；各节点的 `kube-proxy` 受默认 1 秒聚合窗口（`minSyncPeriod`）和内核 `iptables`/`IPVS`/`eBPF` 规则编程耗时影响，真正把这条转发规则从内核数据面里抹掉，往往已经到了 `T0 + 1.2s` 甚至数秒之后（详见 [[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|Service、EndpointSlice 与 kube-proxy]]）。

**在没有配置 preStop 延迟等待的情况下，只有两跳的进程终止链路几乎必然跑赢至少四跳的全集群摘流收敛链路，这中间暴露出来的一两秒空窗期，就是滚动更新期间必然爆发 502 错误的结构性根因。**

也就是说，在 `T0 + 50ms` 到 `T0 + 1.8s` 这段死亡交叉窗口里，旧 Pod 的进程已经干脆利落地关掉了监听端口，可远端节点上的 `kube-proxy` 或网关本地缓存表还蒙在鼓里，继续把源源不断的新建 TCP 请求 DNAT 转发到这个已经死掉的 Pod IP 上，于是客户端当场收到冷冰冰的 `Connection refused` 和网关 `502`。

不仅如此，即使我们靠延迟手段盖住了「新连接」的窗口，别忘了还有第二批更顽固的流量：在 `T0` 之前早已经建立起来的 HTTP Keep-Alive 空闲连接池、HTTP/2 多路复用连接以及 gRPC 长连接。因为底层的四层 DNAT 决策或网关上游连接早在几分钟前就已经建好了（例如 Go 的 `http.Transport` 默认保留空闲连接 90 秒，Ingress Nginx 默认保留 75 秒且可复用 1000 个请求），后续哪怕全集群的 `EndpointSlice` 和 `kube-proxy` 全部摘除干净，既有长连接上依然在源源不断地复用发送新请求，摘流机制对这些存量连接几乎毫无约束力。

要真正跑通一条经得起千级 QPS 压测的「生产零停机发布全链路」，你必须把从新 Pod 进场到旧 Pod 退场的五个关键组件严丝合缝地咬合在一起。我把这条全链路的并发时序画在了下面这张图里，你可以顺着时间轴从上往下逐跳核对。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant DC as "Deployment / RS 控制器"
    participant API as "API Server"
    participant EC as "EndpointSlice & kube-proxy / 网关"
    participant KL as "节点 kubelet"
    participant OLD as "旧 Pod 进程"
    participant NEW as "新 Pod 进程"

    Note over DC,NEW: "阶段一：新版本上线门禁（readinessProbe + minReadySeconds）"
    DC->>NEW: "按 maxSurge 拉起新 Pod"
    loop "启动与就绪检查"
        KL->>NEW: "执行 readinessProbe"
    end
    NEW-->>API: "探针通过，EndpointSlice 加入新 Pod 承接流量"
    Note over DC: "等待满 minReadySeconds 确认稳定，计入 availableReplicas"

    Note over DC,OLD: "阶段二：旧版本退场双轨竞态（T0 落下 deletionTimestamp）"
    DC->>API: "缩容旧 RS，删除旧 Pod（T0 写入 deletionTimestamp）"
    par "终止链路（2 跳，受 preStop 人工延后）"
        API-->>KL: "T0+50ms Watch 感知删除，开始计时宽限期"
        KL->>OLD: "执行 preStop（如 sleep 10s），期间继续正常服务存量与漏网新连接"
    and "摘流链路（4 跳，全集群并行收敛）"
        API-->>EC: "T0+100ms EndpointSlice 标为 terminating / ready=false"
        EC->>EC: "T0+1.8s 全节点 kube-proxy 与网关数据面完成摘流"
    end

    Note over KL,OLD: "阶段三：摘流收敛完成后优雅排空（SIGTERM + 共享预算）"
    KL->>OLD: "T0+10s preStop 返回，向 PID=1 发送 SIGTERM"
    OLD->>OLD: "停止新监听 -> 发 GOAWAY/Connection:close -> 排空在途请求 -> 关闭 DB 连接池"
    OLD-->>KL: "exit 0 优雅退出（必须在 terminationGracePeriodSeconds 到期前完成）"
```

图 5 涵盖上线门禁、preStop 摘流覆盖与优雅排空的生产零停机发布全链路时序

从上图中不难看出，这条零停机全链路实际上是由五道相互接力的防线共同撑起来的：

第一道防线是新 Pod 上线前的 `readinessProbe` 与 `minReadySeconds`。`readinessProbe` 负责把守「流量入口门禁」：新 Pod 进程刚刚拉起还在预热数据库连接池或加载本地缓存时，绝对不能被放进 `EndpointSlice`，只有探针返回 200 OK 才允许接入真实流量。而紧跟在后的 `minReadySeconds`（例如设为 `15` 或 `30` 秒）则负责把守「控制面推进门禁」：如果一个有 Bug 的新镜像刚启动能通过一两次探针、跑了十秒钟就 OOM 崩溃，没有 `minReadySeconds` 的话，`Deployment` 控制器在探针第一次通过的瞬间就会认定它已可用并继续火速删光全部旧 Pod；加上 `minReadySeconds` 后，控制器必须亲眼看到新 Pod 连续稳定健康跑满 30 秒，才把它计入 `availableReplicas` 并放行下一批缩容。

第二道防线是卡在 `SIGTERM` 之前的 `lifecycle.preStop` 延迟窗口。它的唯一使命，就是人为在只有两跳的「终止链路」上踩一脚刹车，把 `SIGTERM` 强行推迟到全集群 `EndpointSlice` → `kube-proxy` → Ingress 网关四跳摘流彻底收敛之后（通常只经过服务网关和 `kube-proxy` 时取 8 到 10 秒已经足够）。

需要注意的是，`preStop` 的写法直接决定它在精简镜像里能不能生效：传统的 `exec: ["sleep", "10"]` 在现代无 Shell 的 `distroless` 或 `scratch` 镜像里会因为找不到 `/bin/sleep` 二进制而以退出码 127 报错 `FailedPreStopHook`，而一旦 hook 失败，`kubelet` 会直接跳过等待立刻杀掉容器——你以为买了 10 秒缓冲，实际一秒都没有买到。从 Kubernetes v1.30 默认启用并在 v1.32 正式 GA 的版本开始，已经原生支持免镜像依赖的 `lifecycle.preStop.sleep.seconds: 10`，由 `kubelet` 自己负责计时等待。

至于线上集群里的 `preStop` 到底该写 5 秒、10 秒还是 15 秒，千万不要直接从别人的博客里照抄一个数字，而是可以用三步法在自己的测试集群里实测出来：第一步，在业务进程收到 `SIGTERM` 时打印精确到毫秒的日志时间戳；第二步，在另一个终端里打开 `kubectl get endpointslice -l kubernetes.io/service-name=order-api -w` 持续观测，记录目标 Pod 地址被标记为 `terminating: true` 的控制面时刻；第三步，调开 Ingress 网关或本地 `kube-proxy` 的后端刷新日志，记录节点数据面真正把该 Pod IP 从转发规则表里抹掉的完成时刻。把数据面完成摘流的时刻减去 `deletionTimestamp` 落盘时刻，再乘以两到三倍的安全余量应对发布高峰期的队列积压，就是你这套集群环境最扎实的 `preStop` 下限值。同时也要留意它的上界代价：`preStop` 每多加 1 秒，滚动发布和节点 `kubectl drain` 维护时每个旧 Pod 就要多站着占 1 秒资源；遇到 60 个 Pod 串行排水时，多出 10 秒就是整整 10 分钟的维护窗口拉长。

第三道防线是业务进程收到 `SIGTERM` 之后的主动连接排空（Graceful Shutdown）。在 `preStop` 等待结束、全集群再无新连接落到这台 Pod 身上之后，`kubelet` 才会发出 `SIGTERM`。我们以一段标准 Go HTTP 服务的优雅关闭代码为例，看清排空动作为什么绝不能写反顺序：

```go
sig := make(chan os.Signal, 1)
signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
<-sig

// 排空超时上限必须小于 (terminationGracePeriodSeconds - preStop)
ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
defer cancel()

// Shutdown 按固定顺序执行：1. 关监听 -> 2. 立即关空闲 Keep-Alive 连接 -> 3. 等在途请求处理完
if err := srv.Shutdown(ctx); err != nil {
    log.Printf("在途连接未能按期排空: %v", err)
}

// 必须在 srv.Shutdown 返回之后才能关闭数据库/Redis 连接池，否则在途请求会集体报错
db.Close()
```

看清上面代码里的两处顺序逻辑：第一处是 `srv.Shutdown` 在内部会先关闭监听端口并立即掐断所有空闲 Keep-Alive 连接，如果一条空闲连接正好在被关闭的那一微秒被网关写入新请求，客户端就会撞上 Connection Reset——这恰好从另一个侧面印证了为什么 `preStop` 必须挡在 `SIGTERM` 之前，确保在 `Shutdown` 关连接时全集群早就不再往这条空闲连接上发新请求。第二处是 `db.Close()` 必须排在 `srv.Shutdown(ctx)` 之后：如果把出口连接池先关掉了，正在处理中的在途请求立刻就会全部撞上「数据库连接已关闭」，错误率瞬间冲上 100%。

如果是 gRPC 或 HTTP/2 多路复用流式服务，应用在收到 `SIGTERM` 时还需要调用类似 `grpcServer.GracefulStop()` 主动向客户端发出一帧 `GOAWAY`，通知客户端「这条连接别再开新流了，请重连去别的 Pod」，同时配合服务端配置 `MaxConnectionAge` 定期打散超长寿命的连接；而对于根本不经过 Service 摘流的流量形态（例如 Headless Service 直连 Pod IP、或者根本没有入口流量的 Kafka 消息队列消费者），`EndpointSlice` 摘除对它们完全无效，必须靠应用自己停止拉取消息、处理完当前批次并提交消费位点后再退出。

同样需要注意的是入口流量策略与 `preStop` 自身的两条工程细节：第一，对于开启了 `externalTrafficPolicy: Local` 的负载均衡型 `Service`，如果某台节点上的最后一个本地 Pod 进入 `Terminating` 状态而外部云负载均衡器的健康检查周期（往往长达 10 到 30 秒）还没来得及把这台节点踢出后端池，从 Kubernetes v1.28 稳定版开始，`kube-proxy` 会刻意继续把到达该节点的流量转发给这个处于 `Terminating` 状态的本地端点，而不是直接丢包——这条规则从另一个角度印证了，如果这个 `Terminating` Pod 没配 `preStop` 就立刻关掉了端口，整台机器的本地流量就会瞬间全军覆没。第二，`kubelet` 对 `lifecycle.preStop` 钩子的调用语义同样是「至少一次」（比如 `kubelet` 刚好在等待期间重启），所以对 `sleep` 来说重复执行完全无害，但如果你在 `preStop` 里通过 `httpGet` 调用了诸如「通知外部网关下线」之类带副作用的接口，就必须把该接口设计成幂等操作。

第四道防线则是算死 `terminationGracePeriodSeconds`（默认 30 秒）的总时间预算。很多工程师会误以为 `preStop` 的 10 秒是「额外赠送」的，实际上 `kubelet` 从 `T0` 落下 `deletionTimestamp` 开始就在倒计时这笔总账了：**preStop 消耗的等待时间与应用程序处理 SIGTERM 排空存量请求的时间，共同消耗同一份 terminationGracePeriodSeconds 总预算。**

这就引出了一条在生产环境配置发布参数时必须遵守的黄金不等式，以及不同预算组合下的真实效果对照：

| `terminationGracePeriodSeconds` | `preStop` 等待 | 留给应用排空的剩余时间 | 线上真实效果与隐患 |
| :--- | :--- | :--- | :--- |
| `45` 秒 | `10` 秒 | `35` 秒 | 既完整覆盖全集群摘流窗口，又留足了在途与长连接排空时间 |
| `30` 秒（默认） | `25` 秒 | `5` 秒 | 摘流绰绰有余，但慢请求刚处理一半就被强行 `SIGKILL` 腰斩 |
| `30` 秒（默认） | `35` 秒 | `-5` 秒 | `preStop` 超时触发一次性的 2 秒延展后立刻被 `SIGKILL`，应用零排空机会 |
| `0` 秒 | 任意值 | `0` 秒 | 文档明确规定宽限期为 0 时直接跳过 `preStop`，进程即刻被强制清理 |

从上面这张对照表里不难看出，设定宽限期时必须严格满足 `terminationGracePeriodSeconds >= preStop 延迟 + 应用排空上限 + 节点调度抖动余量(3~5s)`。此外，如果某个 Pod 里还挂了负责日志采集或流量代理的边车容器，强烈建议使用我们在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|为什么我们需要 Pod]] 中讲过的原生 Sidecar（`initContainers` 加 `restartPolicy: Always`），让 `kubelet` 先等业务主容器排空退出之后再逆序终止 Sidecar，防止代理比主程序早死导致最后几秒请求断网。

最后，我把这五道防线和合理的滚动栅栏参数汇总成一份可直接作为生产参考模板的 `Deployment` 完整 YAML 配置，你可以逐行对照上面的推演验证每一个字段之间的联动关系：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
spec:
  replicas: 10
  revisionHistoryLimit: 8
  minReadySeconds: 15
  progressDeadlineSeconds: 600
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 2
      maxUnavailable: 0
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 45
      containers:
      - name: order-api
        image: myrepo/order-api:v2.0.0
        ports:
        - containerPort: 8080
        readinessProbe:
          httpGet:
            path: /readyz
            port: 8080
          periodSeconds: 2
          failureThreshold: 3
        lifecycle:
          preStop:
            sleep:
              seconds: 10
```

在这份配置里，`maxUnavailable: 0` 加上 `maxSurge: 2` 守住了服务容量零波动并保持双并发推进；`readinessProbe` 与 `minReadySeconds: 15` 挡住了未预热或启动即崩的伪就绪版本；`lifecycle.preStop.sleep.seconds: 10` 无需镜像自带二进制就能优雅覆盖全集群 `EndpointSlice` 与网关摘流窗口；而 `terminationGracePeriodSeconds: 45` 则稳稳兜住了 10 秒摘流缓冲加上约 30 秒的存量长连接排空时间，真正把「声明式滚动更新」和「生产零停机」在控制面与数据面之间严密地闭环了起来。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 容器编排的核心模型——控制器模式、`PodTemplate` 抽象，以及 `Deployment` 从双层 `ReplicaSet` 调度到生产零停机发布的完整原理。

回顾整条技术推演主线：我们首先承接「集装箱与吊环」的类比，看清了 `kube-controller-manager` 里所有控制器遵循同一套「观察-比较-行动」的无状态控制循环，以及「上半部分声明期望状态、下半部分嵌套 `PodTemplate`、子对象通过 `uid` 与 `ownerReferences` 绑定血缘关系并交由垃圾回收器按 `Background`/`Foreground`/`Orphan` 清理」的统一对象设计哲学；随后揭秘了 `Deployment` 不直接管 `Pod` 而是中间插一层 `ReplicaSet` 的本质原因——靠 `pod-template-hash` 实现新旧版本 Pod 标签隔离，靠保留缩容归零的旧 `ReplicaSet` 支撑多版本历史、暂停合并与秒级声明式回滚；接着通过 10 副本滚动账本算清了 `maxSurge` 向上取整、`maxUnavailable` 向下取整以及扣除未就绪新副本的精确步长公式，并给出了发布卡顿与 HPA 共存的排查路径。

最后，我们跳出纯控制面视角，把 `readinessProbe`、`minReadySeconds`、`preStop`（含无 Shell 镜像专用的原生 `sleep` 动作与实测算账方法）、`EndpointSlice` 摘流、`SIGTERM` 连接排空与 `terminationGracePeriodSeconds` 共享总预算串成一条闭环，彻底搞明白了为什么缺少 `preStop` 延迟必然导致滚动期间 502，以及先关监听器后关下游连接池的排空黄金次序。掌握了无状态副本集编排、版本迭代与零停机发布的全套机械原理之后，在下一篇文章 [[云原生/Kubernetes核心原理与架构/10 深入理解 StatefulSet——拓扑状态、Headless Service 与存储状态持久化|深入理解 StatefulSet]] 中，我将带你走进有状态应用的世界，看 Kubernetes 如何攻克拓扑顺序、稳定网络标识与独立持久化存储这三道更棘手的编排难题。

## 参考资料

1. Kubernetes Official Documentation, *Deployments & Rolling Updates*: https://kubernetes.io/docs/concepts/workloads/controllers/deployment/
2. Kubernetes Official Documentation, *Pod Lifecycle & Termination of Pods*: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/
3. Kubernetes Official Documentation, *Disruptions & PodDisruptionBudget*: https://kubernetes.io/docs/concepts/workloads/pods/disruptions/
4. Kubernetes Source Code, `pkg/controller/deployment` (`sync.go`, `rolling.go`, `util/deployment_util.go`): https://github.com/kubernetes/kubernetes/tree/master/pkg/controller/deployment
5. Kubernetes Source Code, `pkg/controller/garbagecollector`: https://github.com/kubernetes/kubernetes/tree/master/pkg/controller/garbagecollector
6. Kubernetes Enhancement Proposal KEP-3960, *Sleep Action for PreStop Lifecycle Hook*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/3960-pod-lifecycle-sleep-action
