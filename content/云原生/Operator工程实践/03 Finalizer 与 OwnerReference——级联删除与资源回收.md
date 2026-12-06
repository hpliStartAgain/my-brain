---
title: "Finalizer 与 OwnerReference——级联删除与资源回收"
date: 2026-12-01
tags: [Kubernetes, 云原生, 故障排查, 运维]
keywords: [Finalizer, OwnerReference, 级联删除, 垃圾回收, deletionTimestamp, propagationPolicy, Terminating, blockOwnerDeletion, controller-runtime]
aliases: []
---

# 03 Finalizer 与 OwnerReference——级联删除与资源回收

**摘要：**

创建失败最多是重试一次，删除失败会留下一批删不掉的垃圾。一次集群资产盘点里翻出十一个卡在 Terminating 的自定义资源，最早的一个已经躺了三个月，它们来自一套早已卸载的 Operator：控制器没了，它当年挂在 CR 上的 finalizer 还在，于是这批对象连同所在的租户命名空间一起成了死结。本篇从这处不对称讲起，先把两种"级联"拆开：OwnerReference 是向垃圾回收器声明归属，由 kube-controller-manager 里的回收器负责删从属对象；Finalizer 是给删除请求装一道闸门，对象被写上 deletionTimestamp 之后停在 etcd 里，直到列表被清空。两者解决的不是同一个问题，判据也不同。接着给出一次删除请求的完整时序，追问 deletionTimestamp 写入之后对象还能改什么，并用一整章拆解卡在 Terminating 的七种原因，逐条给取证命令与处置路径。再落到工程侧：finalizer 的四段式写法、清理逻辑的三个要求、什么时候该放弃清理、propagationPolicy 三种行为的真实差别，以及集群外资源与命名空间删除这两个回收盲区。

---

> [!info] 本列的定位
> Operator 是什么、CRD 有哪些基础字段、控制循环的整体结构，见 [[12 CRD 与 Operator 模式：自定义控制器与扩展 K8s]]；一个 Operator 值不值得写、质量怎么判定，见 [[06 Operator 模式与自定义控制器]]。本列只处理工程细节，本篇只处理删除这一条路径：归属怎么表达、请求怎么走、卡住了怎么查、清理怎么写。Cache 与 Client 在删除路径上的额外行为，见 [[01 controller-runtime 深入——Manager、Cache 与 Client]]。

---

## 第 1 章 删除为什么比创建难

### 1.1 一次资产盘点翻出的十一个对象

某次集群资产盘点，运维同学在一个中等规模的集群里翻出十一个自定义资源，状态全部是 Terminating，`metadata.deletionTimestamp` 最早的一个指向三个月前。这批对象来自一套已经下线的 GPU 池 Operator，下线时只做了常规的卸载：删掉 Deployment、清掉 RBAC、删掉 CRD 之前先尝试删 CR。问题出在最后一步——那个控制器在创建 CR 时给它挂了一个自己的 finalizer，卸载之后再也没有任何进程负责把它摘下来，而 CRD 又因为下面还有对象实例而删不掉，整个卸载流程就停在了中间。

现场的症状很安静。`kubectl delete` 打出去，命令一直挂着，等到默认的 `--timeout` 生效才返回，对象依旧是那个 Terminating。`kubectl describe` 里 finalizers 一栏列着那个已经没有任何代码对应的字符串，事件列表空空如也，因为没有任何控制器在处理它。更麻烦的是这套 CR 所在的租户命名空间同样删不掉：命名空间里的对象清不干净，命名空间自己就永远停在 Terminating，而这个团队申请新租户的流程是"删旧建新"，旧的不消失，新的建不出来，流程卡了两周。

这十一个对象占用的资源其实早就释放了，节点归还给了池子，云上的实例也停掉了。真正卡住的只是 etcd 里的几条记录，以及围绕着这几条记录的一整套流程。这就是删除问题的典型形态：**删除不消耗资源，只消耗流程**。

### 1.2 创建是收敛，删除是回滚

创建与删除在控制论上不对称，这一点决定了工程投入的分配。协调循环的设计前提是"期望状态写在那里，现实会朝它收敛"：对象不存在就创建，Pod 挂了就重建，配置漂移了就纠正。只要期望状态不变，重试次数不设上限，多试几次总能成功。删除是反过来的，期望状态是"不存在"，而"不存在"这件事没有办法通过反复协调来达成——对象在 etcd 里，协调循环读到的就是一个 Terminating 的对象，多数控制器在读到 `deletionTimestamp` 非空时会直接返回，跳过所有正向逻辑——**删除这条路径没有自愈**，没有任何角色在持续地把"它还在"推向"它不在"。

三处结构性差异值得摊开看。

第一处是重试语义。创建的每一次重试都在缩短现实与期望的差距，删除的每一次失败都只是在原地打转：finalizer 还在，外部资源可能还在，下一次删除请求得到的还是同一个 202。**重试本身不带进展**，进展只能来自清理逻辑。

第二处是事务边界。集群内的删除有 etcd 的单对象写入事务兜底，删一个对象是一次原子的键值删除；集群外的资源**没有共同事务**可以参与。一个 GPU 池 CR 背后往往是云上的实例、挂载的块存储、绑定的弹性 IP、DNS 记录、监控侧的告警规则，这些东西分属五六套系统，各自有各自的删除接口和失败模式。finalizer 是做不出分布式事务的人能想到的最朴素的办法：先别删，等我把外面收拾干净再回来签字。它的代价是把"事务"的完成时点交给了一个可能永远不出现的回调。

第三处是可见性。创建失败的信号很响：Pod 起不来、事件刷屏、Condition 变成 False、告警飞出来。删除失败只有 STATUS 列里的一个 Terminating，`kubectl get` 的输出和正常删除中的对象一模一样，**没有事件，没有告警**，也没有任何指标。它不会被发现，直到某天有人要删命名空间，或者要做资产盘点，或者要重装那个 CRD。

用一句生活里的类比收一下：注册一家公司，材料不齐被打回来，补一份再交一次就行；注销一家公司，要清税、清社保、清银行账户、清租赁合同，任何一环卡住，公司就永远处于"存续但无经营"的状态，工商系统里它一直在。后者的难点不在审批，在于每一个外部依赖都要有人签字。

### 1.3 垃圾的三种成本

卡住的对象不是"没删掉"这么简单，它会持续产生成本，而且这三类成本都不在资源账单上。

| 成本类型 | 具体表现 | 触发场景 |
| :--- | :--- | :--- |
| 占位 | 名字被占用，同名对象建不出来；配额计数不释放；Namespace 无法删除 | 重装 Operator 后旧 CR 挡住同名新建 |
| 阻塞 | 上层对象跟着卡住：命名空间、CRD、整个租户的交付流程 | 命名空间里有对象卡在 Terminating |
| 误导 | 资产盘点、成本分摊、容量规划读到的都是过期状态 | 报表里仍显示已停用的池子占用配额 |

这三类成本叠在一起，就解释了为什么删除逻辑的投入产出比常常被低估：它的收益不体现在功能上，只体现在"下一次变更能不能顺利做完"。

### 1.4 本篇的路线

后面按"是什么、怎么做、卡住了怎么办、什么时候该放弃"推进。第 2 章把 OwnerReference 与 Finalizer 这两套机制拆开对照，给出必须使用 finalizer 的判据；第 3 章跟一次删除请求走完整条链路，顺带澄清 deletionTimestamp 写入之后对象还能改什么；第 4 章是篇幅最重的一章，把卡在 Terminating 的原因归成七类，每一类给取证命令与处置路径；第 5 章写 finalizer 的四段式模板与清理逻辑的三个硬要求；第 6 章讨论什么情况下应该放弃清理并强制移除，以及强制移除的代价；第 7 章讲 propagationPolicy 的三种行为在集群里的真实差别；第 8 章收在两个回收盲区上。

## 第 2 章 两种级联：声明归属与拦截删除

### 2.1 OwnerReference 是一份声明

`metadata.ownerReferences` 是一串引用，每个元素回答一个很窄的问题：这个对象属于谁。它不表达"应该怎么删"、"删除时要做什么"，只表达身份关系。回收器读到这份声明，在 owner 消失之后替你把从属对象删掉，如此而已。

| 字段 | 含义 | 容易踩的地方 |
| :--- | :--- | :--- |
| `apiVersion` / `kind` | owner 的类型 | 类型写错时引用无法解析，回收器按"owner 不存在"处理 |
| `name` | owner 的名字 | 只用作查找，判定同一性靠 UID |
| `uid` | owner 的 UID | 同名重建的对象 UID 不同，旧从属不会被新对象接管 |
| `controller` | 是否是该从属的 managing controller | 一个从属最多一个 true，`SetControllerReference` 撞上会返回 AlreadyOwnedError |
| `blockOwnerDeletion` | 是否阻塞 owner 的删除 | 只有 owner 带 `foregroundDeletion` finalizer 时才起作用；设置它需要对 owner 有 delete 权限，否则返回 422 |

字段表里有两处值得多说一句。

`uid` 的存在意味着归属关系是**按 UID 绑定**的，而不是绑定到名字。这个细节在重装 Operator 时经常咬人：删掉旧 Deployment 再 apply 一份同名的，新 Deployment 的 UID 变了，旧 ReplicaSet 的 ownerReference 指向的是旧 UID，回收器判定 owner 已不存在，把这些 ReplicaSet 连同它们的滚动历史一并回收。从回收器的角度看这是正确行为，从运维的角度看就是"重装之后历史的 ReplicaSet 全没了"。

`blockOwnerDeletion` 是最容易被误读的字段。它的注释写得很明确：只有在 owner 自身带着 `foregroundDeletion` finalizer 时，这个 true 才会阻止 owner 从存储里被删除。也就是说，它不是一个**独立的删除保护开关**，而是前台级联删除这套机制的一个零件。单独给从属对象设上 `blockOwnerDeletion: true`，而 owner 走的是后台删除，什么都不会发生。

跨命名空间的归属是被设计禁止的：命名空间级的从属只能指向同命名空间或集群级的 owner，集群级的从属只能指向集群级的 owner。违反这个规则的引用会被当作无法解析，回收器会发一条 reason 为 `OwnerRefInvalidNamespace` 的事件，可以用 `kubectl get events -A --field-selector=reason=OwnerRefInvalidNamespace` 找出来。这条规则经常在聚合场景里被撞上，譬如想把某个命名空间里的 Secret 挂到集群级的自定义资源下面，这种结构从一开始就不成立。

### 2.2 回收器在哪儿跑

一个常见的误解是把垃圾回收算在 API Server 头上。实际情况是：API Server 只做两件事，在删除请求到来时给对象写上 `deletionTimestamp`，以及在前台删除时往 `metadata.finalizers` 里塞一个 `foregroundDeletion`；真正的回收逻辑跑在 kube-controller-manager 里的 garbage collector 控制器中。它通过 discovery 找出集群里所有可列举的资源类型，为每种类型建立 informer，把带 ownerReference 的对象连成一张所有者图，然后反复检查：某个 owner 还在不在，不在的话它的从属该不该删。

这条实现路径带来三个后果，都会在故障现场出现。

其一，回收器删从属对象的请求同样要经过准入链与 RBAC，它不是特权通道。一个拒绝 DELETE 的 ValidatingWebhookConfiguration，拦得住用户的手动删除，也拦得住回收器。现场表现是 owner 删了、从属还在，而从属对象上通常看不到任何痕迹——删除失败只留在回收器的日志里，这也是这类问题难查的原因。

其二，回收有延迟。所有者图靠 informer 维护，事件进队列到实际发出删除请求之间有可观测的间隔，集群越大、对象类型越多，这个间隔越长。所以"删了 owner 之后从属还活着"在几秒到几十秒的尺度上属于正常瞬态，不必立刻动手。

其三，kube-controller-manager 是整个集群共用的组件，它的领导者选举、组件健康、以及 `--controllers` 启动参数决定了回收器在不在岗。关掉或挂掉之后，owner 被删、从属原地变成孤儿，且不会自愈——孤儿在回收器的语义里是"没有 owner 的对象"，除非有人重新给它挂上归属，否则它会一直存在。

### 2.3 Finalizer 是一道闸门

`metadata.finalizers` 是一串字符串，形态上和 annotations 的键很像，但它不携带任何值，也不指定要执行的代码。它只声明一件事：在删除完成之前，必须有人来确认某个清理动作已经做完。API Server 看到这个字段非空，就把删除请求挂起——写 `deletionTimestamp`、返回 202，对象留在 etcd 里，直到列表被清空。

这个设计的好处是极简，代价也来自同一处：字符串本身不自证归属，也不校验是谁挂的。任何对该对象有 update 权限的主体都能往上加，也能往下摘，中间没有任何握手。于是一方面它成了控制器实现"删除前清理"的唯一通用手段，另一方面它也是集群里最容易变成死结的字段——只要挂上去的那一方消失了，闸门就永远合不上。

几处容易忽略的细节：

- 自定义 finalizer 名在新版本里被要求是合格名（形如 `example.com/finalizer-name`），API Server 会拒绝不合规的写入，具体从哪个版本开始强制以对应版本文档为准。
- 删除请求被接受之后，finalizers **只许删不许加**。给一个 Terminating 的对象追加 finalizer 会得到 `no new finalizers can be added if the object is being deleted`。
- Namespace 是特例：它的 finalizer 在 `spec.finalizers` 里，默认值是 `kubernetes`，由命名空间控制器在清空内容后摘掉，`metadata.finalizers` 对它不起这个作用。
- 集群里已经有一批内置 finalizer 在替你工作，认得出它们能省很多排查时间：`kubernetes.io/pv-protection`、`kubernetes.io/pvc-protection`、`batch.kubernetes.io/job-tracking`、`foregroundDeletion`、`orphan`。

### 2.4 两种机制的对照

把两套机制放在一张表里，边界的形状就出来了。这张表是本章的核心，后面所有判据都由它推出来。

| 维度 | OwnerReference | Finalizer |
| :--- | :--- | :--- |
| 谁执行 | kube-controller-manager 里的垃圾回收器 | 挂 finalizer 的那个控制器自己 |
| 依赖什么 | ownerReferences 里的类型、名字、UID | metadata.finalizers 里的字符串 |
| 触发时机 | owner 被删除之后（或前台删除进行中） | 对象被写 deletionTimestamp 之后 |
| 作用对象 | 从属对象 | 被删除的对象自己 |
| 失败模式 | 回收器不在岗、准入拒绝、引用解析不了 | 控制器不在、清理逻辑报错、外部系统不可达 |
| 跨命名空间 | 被设计禁止 | 无此概念，字符串没有作用域 |
| 是否阻塞对象消失 | 前台删除时会阻塞 owner | 始终阻塞自己 |
| 解决的工程问题 | 归属清理：省掉"记住有哪些从属" | 删除前清理：外部资源、注册、顺序、留证 |
| 典型误用 | 用 label 代替归属，靠定时任务扫垃圾 | 给不需要外部清理的对象加闸门 |

从表里能读出一条更凝练的分工：OwnerReference 管"从属跟着 owner 一起走"，Finalizer 管"走之前先把外面收拾干净"。前者是**声明式的批量清理**，后者是**命令式的单点阻塞**。两者互补但不重叠，一个对象可以同时具备两者：它是某个 owner 的从属，同时自带 finalizer 处理它自己的外部资源。

### 2.5 什么时候必须用 finalizer

判据只有一条主问题：**集群之外有没有东西要动**。只要答案是"有"，就必须用 finalizer，因为集群外的资源不在回收器的视野里，ownerReference 对它没有任何约束力。

四条正向判据：

1. 对象背后有云资源。负载均衡、弹性 IP、块存储、对象存储桶、KMS 密钥、托管数据库实例，这些东西的生命周期必须挂在 CR 的删除路径上。
2. 在外部系统里注册过自己。服务网格的控制面、API 网关、证书签发系统、监控采集目标、注册中心，删除时要撤销注册，否则外部系统会持续向一个已经不存在的目标投递。
3. 删除有顺序要求，而顺序无法用归属表达。典型的是"先摘流量、再停实例、再删数据、最后删凭据"，这四步之间不是父子关系，回收器的所有者图表达不了。
4. 删除前要留证据或搬数据。导出配置快照、备份到对象存储、写审计记录，这些动作必须发生在对象消失之前。

三条反向判据，用来避免把闸门加在不该加的地方：

- 纯集群内对象、归属关系本来就能用 ownerReference 表达时，用 ownerReference，不要加 finalizer。每多一个 finalizer，就多一个可能合不上的闸门。
- 只想"阻止误删"时，用 RBAC 与准入策略，不要用 finalizer。finalizer 拦的是删除的完成，不是删除的发起，被拦住的对象会进入 Terminating 这种半死不活的状态，比直接拒绝更难运维。
- 不要往别人的对象上挂 finalizer。给 Pod、PVC、Namespace 追加自定义 finalizer 属于越权，而且这些对象的生命周期归 kubelet、存储控制器、命名空间控制器管，冲突的后果由使用方承担。

## 第 3 章 一次删除请求的完整时序

### 3.1 时序图

删除不是一次调用，而是一条从准入到真删的长链路。下面这张图把参与者与顺序画全，后面几章的现象都能在图上定位到具体一格。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as kubectl 或客户端
    participant A as API Server
    participant W as 准入 Webhook
    participant E as etcd
    participant G as GC 控制器
    participant C as 业务控制器

    U->>A: DELETE 请求，带 DeleteOptions
    A->>W: AdmissionReview，operation=DELETE
    W-->>A: 放行或拒绝
    A->>A: RBAC 与 precondition 校验
    A->>E: 写入 deletionTimestamp 与 gracePeriod
    A-->>U: 202 Accepted
    A->>C: Watch 事件，对象带 deletionTimestamp
    A->>G: 所有者图更新
    G->>G: 按 ownerReferences 找出从属
    G->>A: DELETE 从属对象
    C->>C: 执行清理逻辑，可多次重试
    C->>A: PATCH，移除自己的 finalizer
    A->>E: finalizers 为空，删除该键
    A-->>U: Watch 事件 DELETED
```

图里有一个容易被忽略的顺序问题：API Server 在写 `deletionTimestamp` 的同时就把 finalizers 的写入限制成了"只许删不许加"，而控制器收到事件时对象已经处于删除中。这意味着控制器如果想在删除路径上补一个 finalizer 保护自己，已经来不及了——它必须在对象还在正常状态时就把 finalizer 挂好。

### 3.2 五个阶段各自会出什么事

把图拆成五段看，每一段的失败方式不同。

准入阶段是第一个可能被拦的地方。DELETE 请求会带上 DeleteOptions，ValidatingWebhookConfiguration 的规则里 operations 包含 DELETE 时就会收到这次审查。拒绝的表现是 `kubectl delete` 直接返回错误，错误信息里带着 webhook 的名字，对象根本没进入删除流程——这是好事，因为它不会留下 Terminating。

RBAC 与 precondition 阶段决定这次删除有没有资格执行。`kubectl delete` 不做 resourceVersion 检查，官方文档明确写了这一点，于是"删除时正好有人改了对象"会导致那次更新的效果一起消失。需要精确删除时得自己带上 precondition（UID 或 resourceVersion），这也是为什么自动化脚本删关键对象时最好用带 precondition 的方式，而不是 `kubectl delete`。

时间戳阶段写三样东西：`deletionTimestamp`、`deletionGracePeriodSeconds`（如果调用方传了 `gracePeriodSeconds`）、以及前台删除时的 `foregroundDeletion` finalizer。注意宽限期与 finalizer 是两套并行的等待机制：宽限期管的是"工作负载还有多久被真正杀掉"，finalizer 管的是"对象还有多久从 etcd 消失"。Pod 的默认宽限期是 30 秒，`--grace-period=0 --force` 把前者归零，但归零并不会绕过后者。

清理阶段是耗时最长也最容易卡住的一段，第 4 章整章处理。

真删阶段只在 finalizers 为空时发生。`202 Accepted` 只表示请求被接收，不表示对象已消失；`kubectl delete` 默认会等到对象消失，所以命令挂住这件事本身就是一个信号：finalizer 还在。

### 3.3 deletionTimestamp 写入之后还能改什么

这一节要澄清一个流传很广的说法。常见的表述是"对象进入 Terminating 之后除了 finalizers 和 status 都改不了"，这句话的方向对，边界却不精确，照着它去写代码会得出错误结论。

按上游 API 的通用对象元数据校验，对象进入删除流程后真正被锁住的是这几项：

| 字段 | 能否写 | 依据 |
| :--- | :--- | :--- |
| `metadata.finalizers` | 只能删除条目，不能新增 | 校验里比对 old 与 new 的差集，新增项直接 Forbidden |
| `metadata.deletionTimestamp` | 不可变 | 更新校验按不可变字段处理 |
| `metadata.deletionGracePeriodSeconds` | 不可变 | 同上 |
| `metadata.labels` / `annotations` | 通用校验不拦 | 写了通常也没人消费 |
| `metadata.ownerReferences` | 通用校验不拦 | 前台删除中改动它属于自找麻烦 |
| `spec` | 由各资源自己的更新校验决定 | Pod 这类本就近乎不可变的资源会被拒；CR 的 spec 多半写得进去 |
| `status` 与 status 子资源 | 可写 | 清理进度应该写在这里 |

这张表里最需要盯住的是最后两行。`spec` 能不能写，取决于该资源自己的校验策略与准入链，不是一条全局规则；即便写得进去，大多数控制器在 `deletionTimestamp` 非空时已经跳过了正向协调，写进去的期望状态也不会被落实。所以实际结论是"能写，但写了等于没写"，这一点与"改不了"在运维体感上相似，在代码行为上完全不同——如果一个清理逻辑依赖"删除期间 spec 不会被改"这个假设，它就会在某个 CR 上栽跟头。

`status` 可写是设计上留出的口子，应该用足，但要记住**能写不等于该写**：清理逻辑每推进一步就更新一次 Condition，写清当前卡在哪一步、外部资源的标识是什么、上次尝试的错误是什么。第 4 章的取证之所以能做得快，靠的就是这一层信息，而不是靠人肉读控制器日志。

`deletionTimestamp` 写入之后对象不能被"复活"，这一点没有例外。想留住配置只能新建一个对象，把关键字段抄过去。这条约束顺手解释了为什么"误删之后撤销"在 Kubernetes 里不存在操作层面的解，只有重建。

### 3.4 取证的三条命令

排查删除问题，先固定三个事实：对象停在哪、被什么拦着、上游还差什么。三条命令覆盖这三件事。

```bash
# 1. 对象是否在删除中，谁在拦
kubectl get gpunodepools.example.com gpu-pool-a -n tenant-a \
  -o jsonpath='{.metadata.deletionTimestamp}{"\n"}{.metadata.finalizers}{"\n"}'

# 2. 所有者关系与从属对象（看 ownerReferences 的 uid 是否对得上）
kubectl get gpunodepools.example.com gpu-pool-a -n tenant-a \
  -o jsonpath='{.metadata.uid}{"\n"}{.metadata.ownerReferences}{"\n"}'

# 3. 有没有事件、有没有人后来动过它
kubectl describe gpunodepool gpu-pool-a -n tenant-a | sed -n '/Events/,$p'
kubectl get events -n tenant-a --field-selector involvedObject.name=gpu-pool-a
```

三条命令的输出组合起来，能立刻把第 4 章的七种原因砍掉一半：finalizers 里是内置字符串还是自定义字符串，决定问题出在 Kubernetes 自己还是出在你的控制器；有没有事件，区分"有人在处理但失败了"与"根本没人处理"；ownerReferences 是否存在，决定要不要去看 `blockOwnerDeletion`。

## 第 4 章 卡在 Terminating 的七种原因

### 4.1 先分流，再深挖

卡在 Terminating 的对象看起来都一样，背后的原因分布在四个层次：没人来处理、处理了但失败、处理被别人卡住、以及这次删除本来就不该由 finalizer 来收尾。七种原因按这四个层次排开，先用一张决策图把范围缩小，再逐条深挖。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["对象停在 Terminating"] --> B{"finalizers 里是什么"}
    B -->|"只有 foregroundDeletion"| C["前台删除被从属对象阻塞"]
    B -->|"内置保护类 finalizer"| D["等对应控制器自行摘除"]
    B -->|"自定义 finalizer"| E{"挂 finalizer 的控制器在运行吗"}
    E -->|"不在"| F["第一种 清理逻辑跑不到"]
    E -->|"在"| G{"日志里有 panic 或原地打转"}
    G -->|"有"| H["第二种 panic 或死循环"]
    G -->|"没有"| I{"外部调用是否持续报错"}
    I -->|"是"| J["第三种 外部系统不可达"]
    I -->|"否"| K{"它要删的子对象也在 Terminating"}
    K -->|"是"| L["第四种 递归卡住"]
    K -->|"否"| M{"删除或 PATCH 是否被准入拒绝"}
    M -->|"是"| N["第七种 准入拦截"]
    M -->|"否"| O["第六种 回头看命名空间"]
```

七种原因的速查表，按取证成本从低到高排列。左侧三列是取证动作，找到匹配行之后看最右列进入对应小节。

| 原因 | 现场特征 | 一条取证命令 | 处置方向 |
| :--- | :--- | :--- | :--- |
| 清理逻辑跑不到 | finalizers 有自定义项，日志里没有任何对应记录 | `kubectl get deploy -n operator-system` | 恢复控制器与 RBAC |
| panic 或死循环 | 日志重复同一段栈或同一行，reconcile 次数暴涨 | `kubectl logs -l app=gpu-operator --tail=200` | 修代码，必要时先止血 |
| 外部系统不可达 | 日志里外部 API 超时或鉴权失败，时间戳很旧 | 看日志错误码与最后成功时间 | 修连通性与凭据，补超时策略 |
| 递归卡住 | finalizer 要删的对象自己也是 Terminating | 顺着 finalizer 的清理对象逐个查 | 先解末端，禁止从上层强摘 |
| blockOwnerDeletion 阻塞 | finalizers 只有 `foregroundDeletion` | 查从属对象的 ownerReferences | 清掉那个从属，或改它的引用 |
| 命名空间在删除 | `kubectl get ns` 显示 Terminating | 看 ns 的 conditions 与内容清单 | 先清内容，再让 ns 自己收尾 |
| 准入拒绝 | 错误信息里带 webhook 名字 | `kubectl get validatingwebhookconfigurations` | 调整策略或加豁免 |

### 4.2 第一种：清理逻辑永远跑不到

最常见的一种，也是处置起来最直接的一种。finalizer 挂上去了，但负责摘它的那段代码从来没有被执行过。分支有三个。

控制器进程不在。可能是 Deployment 副本被缩到 0、Pod 因为镜像拉不下来 CrashLoopBackOff、选主一直失败（多副本下 Lease 拿不到）、或者整个 Operator 已经被卸载。判断方法很直白：`kubectl get pods -n operator-system` 看副本与重启次数，`kubectl logs` 看有没有启动日志与选主记录。如果 Operator 已经被卸载，那这段清理逻辑永远不会再跑，只能走第 6 章的强摘流程。

控制器在跑，但看不到这个对象。多副本场景下选主失败会让所有副本都认为自己是 backup，于是没有任何副本在协调。另一种情况是控制器只 Watch 了某个特定命名空间，或者用了 label selector 收窄缓存范围，而卡住的对象不在范围里。controller-runtime 的 Cache 默认是全集群全类型，一旦被收窄过（`Cache.ByObject` 配了 `Namespaces` 或 `LabelSelector`），范围外的对象就不会触发协调。这类问题在日志里不会报错，只会表现为"对象静静躺着"，需要读 `main.go` 里的缓存配置才能确认。

控制器在跑也能看到对象，但没有权限改它。这是最隐蔽的一个分支，因为失败是"每轮都失败"而不是"一次都不跑"。摘除 finalizer 需要对对象本身有 update 权限，而在启用了 status 子资源的 CRD 上，只授予 `gpunodepools/status` 的写权限是不够的——手改 Role 时很容易把 verbs 全收在 status 那一条上，于是协调里改 status 成功、摘 finalizer 失败。验证方式是把控制器的 ServiceAccount 借给 `kubectl auth can-i`：

```bash
# 摘 finalizer 要的是对主资源的 update，不是对 status 子资源的 update
kubectl auth can-i update gpunodepools.example.com \
  --as=system:serviceaccount:operator-system:gpu-operator -n tenant-a
kubectl auth can-i update gpunodepools.example.com/status \
  --as=system:serviceaccount:operator-system:gpu-operator -n tenant-a
```

两条命令的答案不一样时，问题就定位了。还要留意用了 `resourceNames` 限制的 Role，那种授权下新对象永远不在白名单里，表现和完全没授权一样。

### 4.3 第二种：清理逻辑 panic 或原地打转

框架层面的一个事实先摆出来：controller-runtime 的控制器选项里有 `RecoverPanic`，较新版本的默认值是 true，协调函数里的 panic 会被框架捕获，进程不会退出，这一轮协调记为失败并重新入队。所以"清理逻辑 panic"的现场通常不是崩溃，而是同一个对象被反复重试、日志里同一段栈反复出现、`controller_runtime_reconcile_total` 与 `controller_runtime_reconcile_errors_total` 同步上涨，而对象始终不动。

如果 panic 发生在框架保护不到的位置——独立起的 goroutine、informer 事件回调、webhook handler 里——进程会真崩，表现是 CrashLoopBackOff，重启次数持续增长。这两种形态的处置方向不同：前者修清理逻辑，后者还要确认崩溃点不在别的路径上。

原地打转比 panic 更难认。三种典型写法：

- 清理函数在失败时返回 `RequeueAfter` 一个很短的时间，形成高频空转，日志看起来一切正常，只是永远不成功。
- 清理函数在等待一个永远不会满足的条件，譬如"等到子对象彻底消失再摘 finalizer"，而子对象自己也卡在别的原因上，于是两个对象互相等。
- 清理函数把"是否已经清理过"记在内存里，进程重启后状态丢失，重复执行清理动作，每次都因为资源已删而报错，报错又让它认为清理没完成。

判断是否需要看日志，取决于有没有指标。用 `controller_runtime_reconcile_total{controller="gpunodepool"}` 的增长率能看出是不是在空转；没有指标时只能看日志的时间戳分布，同一对象在几十秒内出现十几次同名日志，基本可以确认。两种证据都可以这样取：

```bash
# 栈与空转的证据
kubectl logs -n operator-system deploy/gpu-operator --tail=500 | grep -n -i "panic\|reconcile"

# 协调次数与失败次数的增长率（需要能读 apiserver 的代理指标）
kubectl get --raw /metrics | grep -E 'controller_runtime_reconcile_(total|errors_total)'
```

### 4.4 第三种：依赖的外部系统不可达

云厂商的 API 超时、鉴权 token 过期、跨地域调用的路由不通、被安全组挡住、DNS 解析失败，都会让清理逻辑卡在"调用外部接口"这一步。现场特征是对象时间戳很旧（几小时到几天），控制器日志里每轮都是同一个错误码，而对象的所有元数据都正常。

这类原因的危害在于它会把退避节奏拉长到看起来"没在动"。client-go 的默认限速器是每个对象 5 毫秒起步、1000 秒封顶的指数退避，配一个全局令牌桶。按 5 毫秒为基数逐次翻倍，第 19 次重试的退避才会被 1000 秒的上限截住，此时累计已等约 22 分钟；此后每十几分钟才重试一次，日志里看不出规律，人就容易误判成"控制器已经不处理了"。取证时把错误码与时间线一起看：

```bash
# 最近一轮在调什么外部接口、报什么错
kubectl logs -n operator-system deploy/gpu-operator --tail=200 \
  | grep -n -i "timeout\|deadline\|401\|403\|404\|throttl"
```

处置分两层。第一层是修连通性：恢复网络、续期凭据、修 DNS，重试会自己接上，不需要重启控制器。第二层是补代码里的超时与放弃策略，这一层不做，下一次同样的故障还会以同样的方式卡住。外部调用的超时应该显式设置（`context.WithTimeout` 给到 10 到 30 秒量级），云 SDK 自带的重试要显式收敛，清理逻辑还要能区分"暂时不可达"与"资源确实不存在"——后者在云 API 里通常表现为 404，应该当作清理成功。

### 4.5 第四种：要删的子对象自己卡住

清理逻辑往往不是删除自己，而是先删一堆子对象：Release 掉的服务、绑定的 PVC、命名空间里的 ConfigMap、云上的负载均衡。如果其中一个自己也是 Terminating，上层的清理就会一直等下去，形成递归卡住。这种形态的特点是 finalizers 列表里只有自己的字符串，日志里每轮都在报"等待子对象消失"，而真正的原因要看下一层。

判断方法是顺着清理逻辑的代码读它删了哪些对象，然后逐个查 `deletionTimestamp`。更省事的做法是先扫一遍命名空间里所有处于删除中的对象，再对着清理逻辑的清单点名：

```bash
kubectl get all,configmaps,secrets,pvc -n tenant-a -o json \
  | jq -r '.items[] | select(.metadata.deletionTimestamp) | "\(.kind)/\(.metadata.name)"'
```

工程上更快的做法是给清理逻辑的每一小步都写 status，第 3 章说过 status 在删除期间是可写的，这一步的收益在这里体现：`kubectl get cr -o jsonpath='{.status.conditions}'` 直接告诉你卡在第几步，不用读代码。

处置原则是先解末端、再让上层自己走完。反过来做，也就是在上层对象上强摘 finalizer，会让下层的资源彻底失去引用，从"卡住"变成"泄漏"，而且更难发现。

### 4.6 第五种：blockOwnerDeletion 阻止了删除

现场形态很有辨识度：`kubectl delete` 之后最终 finalizers 列表里只剩下一个 `foregroundDeletion`，describe 里看不到任何自定义 finalizer，事件也没有，对象就是不走。这是前台级联删除的中间态，不是故障。

机制在 2.1 与 2.2 里已经铺过：前台删除时 API Server 给 owner 塞上 `foregroundDeletion`，回收器遍历从属，把带 `blockOwnerDeletion: true` 的从属删掉，全部删完之后再摘掉这个 finalizer，owner 才消失。所以只要有一个带 `blockOwnerDeletion: true` 的从属删不掉，owner 就永久停在 Terminating。

这里有个容易误判的细节：按上游文档的说明，前台删除真正会阻塞 owner 的只有那些 `blockOwnerDeletion: true` 且在回收器缓存里的从属；缓存里没有的类型不阻塞，只会让流程慢。所以同一个集群里会出现"另一套环境删得掉、这一套删不掉"的差异，原因可能只是某个 CRD 的类型没被回收器成功 list 或 watch。

取证要顺着从属对象查：

```bash
# 从属对象一侧：看 blockOwnerDeletion 与引用的 uid
kubectl get replicasets -n tenant-a -l app=gpu-pool-a -o json \
  | jq '.items[] | {name: .metadata.name, owners: .metadata.ownerReferences}'

# owner 一侧：确认 finalizers 只剩 foregroundDeletion
kubectl get gpunodepools.example.com gpu-pool-a -n tenant-a \
  -o jsonpath='{.metadata.finalizers}'
```

处置有两种。正路是先把那个从属删掉，它自己卡住的原因再按本章其它小节查；如果从属是必须保留的（譬如想留住它的数据卷），那就改从属的引用，把 `blockOwnerDeletion` 置为 false，再摘除 owner 的 `foregroundDeletion`。修改这个字段需要对 owner 有 delete 权限，否则 API Server 返回 422，这条限制写在字段注释里。

### 4.7 第六种：命名空间正在删除

这是生产环境里最经典的一幕：某个租户的命名空间删了两天还挂在 Terminating，里面所有的对象都不响应，`kubectl get pods` 还能看到它们，新建对象则被拒绝。很多人第一次遇到时会以为是集群坏了，其实是命名空间删除的机制在按设计工作。

命名空间删除是两段式。第一步，API Server 给命名空间写 `deletionTimestamp`；第二步，命名空间控制器把 `spec.finalizers` 里的 `kubernetes` 当作自己的令牌，逐个遍历发现出来的所有资源类型，把里面的对象删掉，全部清空后再去掉这个令牌。任何一个对象卡住，整个命名空间就停在第一步，而命名空间处于 Terminating 状态时，新建对象会被准入拒绝（错误里带 `NamespaceTerminating` 的 cause），但已有对象的更新与删除照常放行——finalizer 能被摘掉，靠的正是这条。

命名空间控制器会把每个阶段的失败写进 `status.conditions`，这是最省时间的取证入口：

```bash
# 五个 condition 类型：DiscoveryFailure、GVParsingFailure、ContentFailure、ContentRemaining、FinalizersRemaining
kubectl get namespace tenant-a -o jsonpath='{range .status.conditions[*]}{.type}{" "}{.status}{" "}{.reason}{"\n"}{end}'

# 一把列出命名空间里所有残留对象，包括那些平时不会想到的类型
kubectl api-resources --verbs=list --namespaced -o name \
  | xargs -n 1 kubectl get --show-kind --ignore-not-found -n tenant-a
```

`NamespaceContentRemaining` 与 `NamespaceFinalizersRemaining` 两条 condition 的 message 里会直接写出残留对象的类型，照着它去查为什么删不掉即可，通常就落到本章的其它六种原因上。`NamespaceDeletionDiscoveryFailure` 指向另一类问题：集群的 discovery 不完整，典型诱因是某个聚合 API（APIService）不可用，命名空间控制器列不出全部资源类型，于是内容永远清不完。查法是 `kubectl get apiservices`，看有没有 `False` 的 Available。

处置顺序很关键：先解掉里面卡住的对象，让命名空间控制器自己走完。有的人图快，直接去掉命名空间的 `kubernetes` finalizer，命名空间立刻消失，但里面那些对象——尤其是带云资源引用的——就彻底失去了被清理的机会，云上的计费项会一直挂到下一轮资产盘点。`kubernetes` 这个令牌存在的意义正是防止这件事。

### 4.8 第七种：准入 webhook 拒绝删除

准入链上的 webhook 可以拒绝 DELETE，也可以拒绝控制器用来摘 finalizer 的 PATCH。这一层拦截发生在 API Server 内部，控制器看到的只是一个普通的写入失败，所以现象和"RBAC 不够"很像，区别在错误信息里会带 webhook 名字：`admission webhook "policy.example.com" denied the request`。

三种配置会让它变成集群级问题。第一种是 ValidatingWebhookConfiguration 的 rules 里 operations 包含 DELETE，且针对的资源范围写得很宽（`resources: ["*"]`，`apiGroups: ["*"]`），于是一次策略误配之后，全集群所有删除都被拒。第二种是 `failurePolicy: Fail` 而 webhook 后端没有可用副本——策略本身没问题，但审查请求送不出去，按失败即拒绝处理，整个集群的删除同时被冻结，这是最危险的一种。第三种是 webhook 只拦了主资源的更新却没考虑 finalizer 摘除，控制器清理成功、摘 finalizer 被拒，对象照样卡住。

```bash
# 哪些 webhook 会看到 DELETE
kubectl get validatingwebhookconfigurations -o json \
  | jq '.items[] | select([.webhooks[].rules[]?.operations[]?] | index("DELETE")) | .metadata.name'

# 拒绝次数（需要能访问 apiserver 指标）
kubectl get --raw /metrics | grep apiserver_admission_webhook_rejection_count
```

处置要看授权：能改策略就修规则，把豁免范围写窄（用 namespaceSelector 或 objectSelector 精确限定），或者把 `failurePolicy` 改成 Ignore 并接受"审查宕机时放行"的风险；不能改策略就走流程找策略负责人，不要用强摘 finalizer 去绕，因为那只绕过了 finalizer 这一层，下一次同样的删除还是会被拒。

### 4.9 从证据到动作

七种原因的共同点是：它们都**不产生错误，只产生静止**。判断的顺序应该是先看谁应该来处理它（finalizer 归谁），再看那个人是否在场（控制器与 RBAC），再看它在等什么（外部系统、子对象、准入、命名空间），最后才考虑放弃。把这个顺序倒过来，直接从"强摘 finalizer"开始，得到的往往是一个看起来正常、实际上漏了外部资源的对象。

## 第 5 章 finalizer 的正确写法

### 5.1 四段式模板

清理逻辑是协调循环的一部分，不是一次性的删除回调。这个定位决定了写法：它会被调用很多次，可能跨越进程重启，可能和别的协调并发，必须在任何一次调用中都能从任意中间状态继续。四段式模板把这件事拆成四个步骤。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["Reconcile 收到对象"] --> B{"deletionTimestamp 非空"}
    B -->|"否"| C["正常协调：确保 finalizer 已挂上"]
    C --> C2["创建或更新外部资源"]
    C2 --> Z["返回，等待下一次事件"]
    B -->|"是"| D["执行幂等清理，带超时"]
    D --> E{"清理结果"}
    E -->|"成功或外部资源确认不存在"| F["移除自己的 finalizer"]
    F --> G["返回成功，对象随之消失"]
    E -->|"失败"| H["返回 error，保持 finalizer"]
    H --> I["按退避重新入队，下一轮重试"]
```

对应到代码，骨架是这样：

```go
func (r *GPUNodePoolReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    var pool v1alpha1.GPUNodePool
    if err := r.Get(ctx, req.NamespacedName, &pool); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }

    // 第一段：先挂闸门。必须在创建任何外部资源之前完成，否则进程在两步之间崩溃就会漏删。
    if pool.DeletionTimestamp.IsZero() {
        if controllerutil.AddFinalizer(&pool, finalizerName) {
            if err := r.Update(ctx, &pool); err != nil {
                return ctrl.Result{}, err
            }
        }
        return r.reconcileNormal(ctx, &pool)
    }

    // 第二段：幂等清理。每一步都可以重复执行，结果只取决于外部系统的真实状态。
    done, err := r.cleanupExternal(ctx, &pool)
    if err != nil {
        // 第四段：失败就退回，finalizer 保留，等下一轮重试。
        r.recordCondition(&pool, "CleanupFailed", err.Error())
        _ = r.Status().Update(ctx, &pool)
        return ctrl.Result{}, err
    }
    if !done {
        // 清理还没走完但不构成错误，按固定节奏回来看。
        return ctrl.Result{RequeueAfter: 30 * time.Second}, nil
    }

    // 第三段：清理完成才摘闸门。摘之前再确认一次外部状态，避免和并发删除打架。
    if controllerutil.ContainsFinalizer(&pool, finalizerName) {
        controllerutil.RemoveFinalizer(&pool, finalizerName)
        if err := r.Update(ctx, &pool); err != nil {
            return ctrl.Result{}, err
        }
    }
    return ctrl.Result{}, nil
}
```

代码里有三处设计是有意为之，值得逐条解释。

第一段的位置。**先挂闸门再建资源**，顺序反了就会留下一个窗口：进程在"创建外部资源成功"与"挂 finalizer"之间崩溃，外部资源就再也没有人认领。这个窗口很窄，但在长跑的系统里一定会被命中。挂 finalizer 用 `AddFinalizer`，它会在已有列表上追加并返回是否发生了变更，只有真正变更时才需要 `Update`，避免每轮协调都写一次对象。

第二段与第四段的分工。清理失败返回 error，框架按限速器退避重试；清理"还在进行中"返回 `RequeueAfter`，按业务节奏重试。两者不要混用，混用会让退避节奏被业务逻辑改写；返回值与重试通道的约定见 [[01 controller-runtime 深入——Manager、Cache 与 Client]]。

第三段的二次确认。摘 finalizer 之前再看一眼外部状态，是防御"两个删除请求同时到来"与"清理逻辑与外部系统状态不一致"这两种情况。`RemoveFinalizer` 同样是先判断再改，配合 `ContainsFinalizer` 可以避免无意义的写入。

### 5.2 清理逻辑的三个要求

模板只解决形状，清理本身还得满足三条硬性要求。这三条缺任何一条，卡住都只是时间问题。

| 要求 | 具体做法 | 不做的后果 |
| :--- | :--- | :--- |
| 幂等 | 每一步先查外部状态再决定动作；删除不存在的资源视为成功 | 重试或进程重启后重复删除，报错让清理永远不完成 |
| 有超时 | 外部调用一律带 deadline，整体清理有总预算 | 一次调用挂住十分钟，协调堆积，队列阻塞 |
| 能判断"已不存在" | 把 404 与 NotFound 归为成功；把"永久性错误"与"暂时性错误"分开 | 资源早就删了，逻辑还在等它变成另一种形态 |

幂等值得展开一句。清理逻辑里最常见的非幂等写法是"先记一个 annotation 表示已清理，再执行删除"，然后判断 annotation 决定要不要执行。这个写法在重试时是安全的，但在"删除成功、写 annotation 失败"的窗口里会把清理重复一遍，第二遍删除拿到 404 就报错。正确的顺序是反过来：**以外部状态为唯一判据**，annotation 只用来记录进度供人查看，不作为控制流的分支条件。幂等这件事的完整设计——条件该怎么组织、终态怎么表达——见 [[02 Reconcile 的幂等设计——状态机、条件与终态]]。

超时的第二层含义是给整个清理设预算。第 4 章说过，退避到上限之后重试间隔是十几分钟；如果一次清理自己就要跑五分钟，实际节奏会变成"每二十分钟试一次、每次占用五分钟"，那么一次云 API 抖动就可能让对象卡上半天。把清理压到秒级（分几步、每步都有自己的 deadline），是对可运维性的直接投资。

"能判断已不存在"这条最容易被漏。云厂商的删除接口对"已经不存在"的返回码不统一：有的返回 404，有的返回 200 但状态是 NotFound，有的抛一个业务错误码。清理逻辑必须把这些都收敛成"成功"，否则"用户手动删了云资源"这种正常操作反而会让 CR 永久卡住。

### 5.3 controllerutil 的四个函数

`controllerutil` 提供了四个与删除相关的函数，用法简单，但每个都有值得注意的点。

| 函数 | 作用 | 注意 |
| :--- | :--- | :--- |
| `AddFinalizer(o, f)` | 追加 finalizer，返回是否变更 | 返回 bool 的语义是"是否需要落盘"，早期版本无返回值，以对应版本文档为准 |
| `RemoveFinalizer(o, f)` | 移除 finalizer，返回是否变更 | 只改内存对象，仍需 `Update` 落盘 |
| `ContainsFinalizer(o, f)` | 判断是否已挂 | 用于避免重复 `AddFinalizer` 与无意义写入 |
| `SetControllerReference(owner, obj, scheme)` | 建立归属关系，附带 `controller: true` | 一个对象只能有一个 controller owner，重复设置返回 AlreadyOwnedError |

`SetControllerReference` 还有一个选项值得知道：`WithBlockOwnerDeletion(true)`，给生成出来的 ownerReference 打开 `blockOwnerDeletion`。默认是 false。什么时候该打开，取决于你是否希望 owner 的删除要等这个从属真正消失，第 7 章会结合 propagationPolicy 一起说。

## 第 6 章 清理失败的边界：什么时候该放弃

### 6.1 放弃的判据

"永远不放弃"听起来负责，实际是把一个对象的故障转嫁成整个流程的故障。清理逻辑需要一个明确的放弃边界，边界要写在代码里，而不是留给值班的人临场判断。

| 情形 | 判据 | 动作 |
| :--- | :--- | :--- |
| 外部资源确认不存在 | 查询接口返回 NotFound 或等价状态 | 视为清理成功，摘 finalizer |
| 外部资源已由人工删除 | 有变更单或操作记录，且查询确认不存在 | 视为清理成功，摘 finalizer，记事件 |
| 外部系统暂时不可达 | 连续失败且错误类型为超时、限流、鉴权过期 | 保持 finalizer，退避重试，不放弃 |
| 外部系统长期不可达 | 超过预设窗口（譬如 24 小时）仍不可达 | 保持 finalizer，升级告警，进人工流程 |
| 清理动作本身不合法 | 外部返回 4xx 且重试无法改变 | 记录原因，进人工流程，不由代码强摘 |
| 控制器已被永久替换 | 新版本不再认识这个 finalizer | 由人工确认外部状态后强摘 |

这张表最重要的一行是倒数第二行：**代码不应强摘**。强行移除等于宣布"外部资源不重要"，这个判断需要人来做，而且需要留下记录。

### 6.2 强制移除的三种方式与区别

人工兜底的手段有三种，作用范围和风险完全不同。

```bash
# 1. 摘掉普通对象（CR、ConfigMap、Pod 等）的 finalizer
kubectl patch gpunodepools.example.com gpu-pool-a -n tenant-a \
  --type merge -p '{"metadata":{"finalizers":null}}'

# 2. 摘掉命名空间的 spec.finalizers（走 finalize 子资源，不要直接改 spec）
kubectl get namespace tenant-a -o json \
  | jq '.spec.finalizers = []' \
  | kubectl replace --raw "/api/v1/namespaces/tenant-a/finalize" -f -

# 3. 强制删除 Pod：API 侧立刻移除，不等 kubelet 确认
kubectl delete pod gpu-trainer-0 -n tenant-a --force --grace-period=0
```

第一种最常用，也最危险，因为它只清掉闸门，不碰任何外部资源。第二种是命名空间的专用通道，`finalize` 子资源只接受 finalizers 的变更，比直接 patch spec 安全，但同样不清理内容。第三种只对 Pod 有意义：官方文档明确写了强制删除不会等 kubelet 确认容器已终止，节点上的进程可能继续跑，如果这些进程依赖 Pod 名字做身份识别，会出现两个进程用同一个身份访问外部系统的情况。

三种方式的共同点是"只看 API 侧"，它们都不会替你去删云上的东西。这一点决定了强制移除必须配一份人工核对清单。

### 6.3 强制移除的风险与补删清单

| 风险 | 机制 | 后果 |
| :--- | :--- | :--- |
| 外部资源泄漏 | finalizer 是唯一知道外部资源标识的地方 | 云上实例、存储、EIP 继续计费，直到资产盘点 |
| 归属关系断裂 | 对象消失后 ownerReferences 不再有意义 | 残留的子对象成为孤儿，无人回收 |
| 数据丢失 | 备份、导出、快照动作在清理里 | 强摘之后这些动作永远不会执行 |
| 审计断链 | 事件与条件随对象一起消失 | 事后无法还原"谁在什么时候决定放弃" |

补删清单应该跟着强制移除一起执行，顺序是：先读对象里记录外部资源标识的字段（`status` 最可靠，其次是 annotation），逐个到对应云平台或外部系统删除并截图或留回执，然后确认这些资源的状态是已释放，最后再摘 finalizer。顺序反了，标识就随对象一起消失了。

流程上建议把强摘做成一次受控变更而不是一条随手命令：记录对象 YAML、记录外部核对结果、记录执行人与时间、在变更单里留下补删清单的完成情况。这一步的收益在半年后的审计里体现。

### 6.4 量级与影响（示例推算）

下面这组数字按公开的默认参数与常见接口耗时推算，不是某次实测采样，只用来回答"为什么卡住总是以天为单位暴露"。

| 项目 | 推算口径 | 量级 |
| :--- | :--- | :--- |
| 一次清理的正常耗时 | 五个外部调用，每个 200 毫秒 | 约 1 秒 |
| 退避触到上限 | 每对象 5 毫秒起、1000 秒封顶的指数退避 | 约 22 分钟 |
| 卡住一天的重试次数 | 触顶后每 1000 秒一次 | 约 86 次 |
| 卡住一周的日志量 | 每次两行错误加若干行栈 | 数百行，不足以触发日志告警 |
| 命名空间卡住的影响面 | 该租户的创建与交付流水线 | 全部失败，且不产生资源告警 |
| 人工逐个核对 200 个对象 | 每对象 1 分钟 | 约 3.5 小时 |

这张表能回答"要不要现在处理"：卡住一小时的对象可以放到白天处理，卡住一天的对象已经在消耗排查预算，卡住一周的对象基本等于从资产账上消失。

## 第 7 章 propagationPolicy 的三种行为

### 7.1 三种策略在集群里的实际表现

删除 owner 时，从属对象怎么处理由 `DeleteOptions.propagationPolicy` 决定，取值三个。它们不是三个"删除力度"，而是**三种执行顺序**与归属处置。

| 策略 | 机制 | 对象何时从 API 消失 | 适用场景 | 代价 |
| :--- | :--- | :--- | :--- | :--- |
| `Background` | API Server 立即删 owner，回收器随后异步删从属 | owner 立刻消失，从属滞后 | 默认选择，绝大多数场景 | 中间态里从属短暂失去 owner 仍可用 |
| `Foreground` | 给 owner 加上 `foregroundDeletion`，回收器先删从属，全部删完后 owner 才消失 | owner 要等从属全清 | 要求"先清干净再删"的场合 | 从属卡住则 owner 永久 Terminating |
| `Orphan` | 给 owner 加上 `orphan`，回收器把从属的 ownerReferences 摘掉 | owner 立刻消失，从属留下 | 迁移、拆分、换 controller 归属 | 从属成为无人管理的孤儿 |

三者的实现细节值得对照着看，因为它们解释了现场的不同表现。

`Background` 是最省事的：API Server 删掉 owner 就返回，回收器在后台按所有者图找从属。所以"owner 已经没了，从属还活着几秒到几十秒"是正常现象，不需要干预。

`Foreground` 会把 owner 变成一个长期存在的中间态。这个中间态在 `kubectl get` 里就是一个 Terminating，容易被误判成卡死。判断的关键只有一条：finalizers 里是不是只剩 `foregroundDeletion`。是的话，问题不在 owner 自己，而在某个带 `blockOwnerDeletion: true` 的从属。

`Orphan` 的机制最容易被误解。它不是"把从属删掉"，而是把从属的 ownerReferences 摘掉，让它们变成没有归属的对象。摘掉之后，这些从属就再也不受回收器管理了，将来删它们要一个个手动来。如果从属本身又带 finalizer，摘 ownerReferences 之后它们仍然会按自己的逻辑走完删除，但没人再替它们做级联。

### 7.2 kubectl 参数与 API 字段的对应关系

`kubectl` 把这三个策略暴露成 `--cascade` 参数，默认值是 `background`，取值 `background`、`foreground`、`orphan`。它对应到 API 请求体里的 `DeleteOptions.propagationPolicy`，值是首字母大写的 `Background`、`Foreground`、`Orphan`。用 `kubectl delete --cascade=foreground` 和在 curl 里写 `propagationPolicy: "Foreground"` 是同一件事。

两个过时的东西需要知道，避免在老脚本里被误导：`DeleteOptions.orphanDependents` 从 1.7 起就标记为废弃，它与 `propagationPolicy` 互斥，设了后者就不能再设前者；`kubectl delete` 的 `--cascade=false` 在旧版本里等价于 `orphan`，新版本里应该直接写 `--cascade=orphan`。以对应版本的 kubectl 文档为准。

### 7.3 时间参数与代价

与删除相关的还有一组时间参数，它们的量级选择会直接影响"卡住"的观感。

| 参数 | 默认值 | 作用 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- | :--- | :--- |
| Pod 宽限期 | 30 秒 | kubelet 等进程退出的时间 | 删除慢，发布变慢 | 进程被强杀，连接与数据未落盘 |
| `--timeout`（kubectl） | 客户端按资源类型给出 | 客户端等多久 | 卡住时占用终端与人 | 误报失败，实际还在删 |
| 清理总预算 | 由代码设定 | 一次清理最多花多久 | 队列被单个对象长期占用 | 大资源来不及清完就判定失败 |
| 外部调用 deadline | 由代码设定 | 单次外部请求上限 | 一次抖动就让整轮协调超时 | 慢接口永远来不及返回 |

这张表里的取舍方向是明确的：宽限期与清理总预算都可以调大，因为它们只影响单次删除的时长；外部调用 deadline 要调小，因为它影响的是整轮协调的可预测性。把这两类混在一起调，得到的通常是"删除又慢又不成功"。

## 第 8 章 资源回收的两个盲区

### 8.1 集群外的资源不在回收器的视野里

回收器只认识 API 对象，它看到的所有者图里没有云上的负载均衡、没有 DNS 记录、没有对象存储桶。这意味着凡是"CR 存在即云资源存在"的设计，其删除路径完全依赖 finalizer，回收器一点忙都帮不上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    CR["GPUNodePool CR"] --> P["Pod 与 Service<br/>集群内，回收器可管"]
    CR --> SEC["Secret 与 ConfigMap<br/>集群内，回收器可管"]
    CR --> LB["云负载均衡<br/>集群外，finalizer 唯一负责"]
    CR --> EIP["弹性 IP<br/>集群外，finalizer 唯一负责"]
    CR --> DNS["DNS 记录<br/>集群外，finalizer 唯一负责"]
    CR --> BUCKET["对象存储桶<br/>集群外，finalizer 唯一负责"]
    LB -.->|"漏删后果"| M1["持续计费"]
    EIP -.->|"漏删后果"| M1
    DNS -.->|"漏删后果"| M2["流量指向不存在的后端"]
    BUCKET -.->|"漏删后果"| M3["数据长期裸露"]
```

| 资源类型 | 谁负责回收 | 漏删的后果 | 补救方式 |
| :--- | :--- | :--- | :--- |
| 云负载均衡 | Operator 的 finalizer | 持续计费，配额占用 | 按 status 记录的 ID 手工删除 |
| 弹性 IP | Operator 的 finalizer | 持续计费，IP 池耗尽 | 按地址段排查未绑定 IP |
| 块存储卷 | CSI 或 Operator 的 finalizer | 持续计费，容量泄漏 | 按 PV 与云盘 ID 对账 |
| DNS 记录 | Operator 的 finalizer | 流量指向幽灵后端 | 定期与集群 Service 清单比对 |
| 外部数据库与证书 | Operator 的 finalizer | 凭据残留，审计不通过 | 按命名空间与过期时间清单排查 |

这张表可以从两个方向用：设计时逐行确认"这一行的回收由谁负责、在哪个函数里"，运维时逐行做对账。两件事都不做，就会有资源在集群与云之间长期悬空。

### 8.2 命名空间删除不是一次事务

第二个盲区是把"删命名空间"当成一次原子操作，其实**命名空间删除不是事务**。实际过程是：API Server 给命名空间打时间戳，命名空间控制器按类型逐个删内容，中间任何一个对象卡住，整个命名空间就停在 Terminating，且它内部不能再新建对象，已有对象的更新与删除仍然放行。集群里所有租户共用同一个命名空间控制器，所以一个坏掉的命名空间不会只影响自己，它会占住控制器的协调队列。

对这一点的误解会引出危险操作。用 `--force --grace-period=0` 强删 Pod 是最常见的一种：它让 API 侧立刻移除 Pod，看起来"通了"，但节点上的进程可能还在跑，官方文档对此的措辞是强制删除不等确认、资源可能继续运行。用强摘 `spec.finalizers` 让命名空间消失是另一种：命名空间确实没了，里面那些带云资源引用的对象却失去了被清理的机会。两种操作都改变了"卡在哪里"的形态，没有改变"有没有漏东西"的事实。

合理的做法是把命名空间删除当成一次需要观测的流程：删之前先确认里面没有带自定义 finalizer 的长期对象，删之后盯住 conditions，等内容清空后让它自己收尾。命名空间带着一堆必须人工确认的删除路径，本身就是设计上应当避免的形态——这也回到了第 2 章的判据：finalizer 只加在自己真正需要清理外部资源的对象上，加得越少，卡住的面越小。

## 第 9 章 反例与判据汇编

### 9.1 四个反例

反例一：在 Terminating 的对象上改 spec 想让它恢复。代码里读到 `deletionTimestamp` 非空就该走清理分支，改 spec 既不会被拒绝（多数 CRD 如此），也不会被协调，最后得到的是一个"配置看起来对、状态还是 Terminating"的对象，排查的人会以为控制器漏了事件。

反例二：清理逻辑只在第一次执行。把"是否已清理"记在内存或只在首轮调用外部删除接口，进程重启后状态丢失，清理动作重复执行，第二次拿到 404 报错，却把"报错"当成"清理未完成"，finalizer 永远不摘。第 5 章的三条要求就是为这种情况准备的。

反例三：卡住了就直接强摘 finalizer。强摘只解决"对象不消失"，不解决"外部资源还在"。在没有核对清单的情况下强摘，等于把故障从"可见的 Terminating"转移到"不可见的泄漏"。

反例四：把 finalizer 当锁用。finalizer 的语义是"删除前的最后一步"，不是"防止删除"。想阻止误删应该用 RBAC 与准入，用 finalizer 实现的保护会表现为对象可以被请求删除、但永远停在中间，运维体验比直接拒绝差得多。

### 9.2 判据汇编

把全篇的判据收成一张清单，可以直接拿去评审一个 Operator 的删除路径：

- 每个 CR 的 finalizer 是否在创建任何外部资源之前挂上。
- 清理函数是否幂等，重复执行是否只以外部系统的真实状态为准。
- 外部调用是否都带 deadline，整体清理是否有总预算。
- 外部返回 NotFound 时是否当作成功。
- 清理失败是否返回 error（而不是静默返回成功）。
- 是否在 status 里记录了清理进度与外部资源标识。
- 是否有明确的放弃判据与人工兜底流程。
- 是否在文档里写清了强制移除的方法与补删清单。
- 删除策略（`Background` 还是 `Foreground`）是否与归属关系的复杂度匹配。
- 集群外的每一类资源是否都能在代码里找到对应的回收位置。

这张清单上的十项，任何一项缺失都对应着一种可以复现的故障形态。删除路径的质量不体现在正常流程里，只体现在出故障那天需要多久恢复。一份把这十项落在同一个控制器里的实现，见 [[06 从零写一个 GPU Operator——案例贯通]]。

---

## 参考资料

1. Kubernetes 文档. Finalizers. https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/
2. Kubernetes 文档. Owners and Dependents. https://kubernetes.io/docs/concepts/overview/working-with-objects/owners-dependents/
3. Kubernetes 文档. Garbage Collection. https://kubernetes.io/docs/concepts/architecture/garbage-collection/
4. Kubernetes 文档. Configuring cascading deletion. https://kubernetes.io/docs/tasks/administer-cluster/use-cascading-deletion/
5. Kubernetes 文档. Termination of Pods. https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/
6. Kubernetes 文档. Namespaces. https://kubernetes.io/docs/tasks/administer-cluster/namespaces/
7. Kubernetes 文档. Persistent Volumes（PVC 与 PV 保护 finalizer）. https://kubernetes.io/docs/concepts/storage/persistent-volumes/
8. Kubernetes 文档. Jobs（job-tracking finalizer）. https://kubernetes.io/docs/concepts/workloads/controllers/job/
9. Kubernetes API 源码. metav1 中 OwnerReference 与 DeleteOptions 的字段注释. https://github.com/kubernetes/apimachinery/blob/master/pkg/apis/meta/v1/types.go
10. Kubernetes 博客. Using Finalizers to Control Deletion. https://kubernetes.io/blog/2021/05/14/using-finalizers-to-control-deletion/
11. controller-runtime 文档. controllerutil 包. https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/controller/controllerutil
12. client-go 源码. workqueue 默认限速器. https://github.com/kubernetes/client-go/blob/master/util/workqueue/default_rate_limiters.go

---

> [!note] 思考题
> 1. 如果一个 CR 的 finalizer 由外部团队维护的控制器负责，而那个控制器在本集群里没有部署，应该由谁、依据什么流程决定强摘？
> 2. 前台删除会让 owner 长时间停在 Terminating，后台删除则让从属短暂失去 owner，两种中间态哪个更容易引发线上误判？
> 3. 命名空间进入 Terminating 之后，集群里其他命名空间的对象删除是否也会受影响，影响面由什么决定？
> 4. 清理逻辑把"外部资源已不存在"当作成功，是否会掩盖"有人绕过 Operator 手工删除了资源"这类问题？
> 5. 如果把 finalizer 的移除权限收窄到只允许特定 ServiceAccount，运维的强摘流程应该如何配套改造？