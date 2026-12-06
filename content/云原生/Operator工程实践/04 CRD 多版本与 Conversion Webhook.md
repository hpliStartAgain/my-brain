---
title: "CRD 多版本与 Conversion Webhook"
date: 2026-12-01
tags: [Kubernetes, 云原生, 软件架构, 运维]
keywords: [CRD 多版本, served, storage, deprecated, storedVersions, Conversion Webhook, ConversionReview, StorageVersionMigration, ObservedGeneration, API 契约, controller-runtime]
aliases: [CRD 多版本, Conversion Webhook, CRD 版本转换, 存储版本切换]
---

# 04 CRD 多版本与 Conversion Webhook

**摘要：**

CRD 一旦 `kubectl apply` 成功，它的字段名就同时进入了别人的 Git 仓库、etcd 里的存量对象、以及你自己控制器里那组 Go 类型。**改字段等于改契约**，而契约的签约方你一个都管不着——这条约束把 CRD 的版本设计从"写个版本号"变成一项要分步实施的工程。本文围绕五个骨架展开。第一，`served`、`storage`、`deprecated` 是三个正交的开关，apiserver 只强制"有且仅有一个 storage"，其余靠工程纪律；而 `status.storedVersions` 才是删版本的真正闸门。第二，把五种演进策略摊开对照：只加字段、加字段并改结构、删字段、改语义不变结构、整族重写，给出每种该不该开新版本、该不该上 webhook、要不要迁移存量对象的判据表。第三，拆开 Conversion Webhook 的调用时机、`ConversionReview` 的请求响应结构、`strategy: None` 与 `Webhook` 的差别、`caBundle` 与 service 配置，并把"webhook 挂掉等于整个 CRD 读失败"这条失效面讲透，附三个必须绕开的坑。第四，讨论控制器该处理哪个版本的三条路线，以及有损转换怎样把 `ObservedGeneration` 变成永远追不上的数字。第五，给出从 v1 到 v2 的六步操作顺序与每一步的回滚方式，并说清一个被反复问错的问题：切 `storage` 不会写回存量对象。所有延迟与容量的数字均标注为示例推算，配置项以对应版本文档为准。

---

## 第 1 章 发布即契约

### 1.1 一次改名要付的账

设想一个已经跑了两年的 GPU 池控制器，它的 CRD 叫 `acceleratorpools.accelerator.example.com`，第一版里有一个字段叫 `spec.gpuType`，值是 `A100-80G` 这样的字符串。某天团队决定把它统一改成 `spec.accelerator.model`，理由是命名要跟硬件目录对齐。这次改名在代码评审里通常会被当作"小重构"通过，然后把集群打挂。

打挂的方式不止一种。客户端的 Helm chart 里还写着 `gpuType`，`kubectl apply` 会因为 unknown field 被拒绝（服务端开了裁剪则被静默丢弃，更糟）；集群里已有的三百多个对象在 etcd 里仍然带着 `gpuType`，而新版的 schema 不认识这个字段，任何一次读改写都会把它裁掉；控制器升级后用的新 Go 类型反序列化旧对象，`gpuType` 落在结构体外面被丢弃，于是它以为所有池子都没指定型号，开始按默认值重建——这正是最恶劣的一类事故，配置被静默改写，而不是报错。

内置 API 有自己的保护：社区维护的 API 变更文档规定了哪些改动可以跨版本做、哪些必须开新版本、旧版本至少保留多久。CRD 把同一套机制的钥匙交给了使用者，却没有把社区那套评审流程一起交过来。于是"能不能改"这个问题，在 CRD 上退化成一个纯工程问题：你有没有本事让新旧两种表示同时活着。

### 1.2 契约的三个持有者

把 CRD 的消费者数清楚，版本设计的目标就清楚了。持有者有三个，风险各不相同。

第一个是写 YAML 的人，包括运维的 manifest、平台的 Helm chart、CI 流水线里的模板、以及别人用 client-go 写的工具。这一层最容易察觉，因为改名会让他们的提交失败，失败就会来找你。

第二个是 etcd 里的存量对象。这一层不会报错，只会沉默地丢数据，前面说的一堆场景都属于此类。它的特点是不可枚举：你不知道集群里有多少对象、多少字段还停在旧形状上，除非你去统计。

第三个是你自己控制器里的 Go 类型。它看起来最可控，实际上是耦合最深的——控制器把 CR 当作内部状态机来用，字段名一改，整个 reconcile 逻辑的语义都跟着漂。这一层还牵扯到缓存：[[01 controller-runtime 深入——Manager、Cache 与 Client]] 里讲过 informer 缓存是按 GVK 分的，换版本等于换了一份缓存。

多版本机制只解决第一个持有者，也就是让旧客户端还能读写；第二个持有者要靠转换与迁移；第三个持有者靠你在代码里选对内部表示。三者不是同一件事，任何一个没安排，多版本就成了摆设。

### 1.3 版本优先级：一加 v2，kubectl 就换了默认版本

有一个几乎没人预料到的行为，值得先摆在开头。apiserver 为每个 CRD 计算一个"首选版本"，规则是解析版本名，把数字部分、稳定级别（GA、Beta、Alpha）、同级序号依次比较，然后取优先级最高的 served 版本。官方文档给出的排序示例是 `v10`、`v2`、`v1`、`v11beta2`、`v10beta3`、`v3beta1`、`v12alpha1`、`v11alpha2`，最后才是 `foo1`、`foo10` 这类不遵循 Kubernetes 版本命名习惯的字符串。

这意味着三件事。第一，版本列表里的书写顺序不影响默认版本，别指望把 v1 写在前面就能"保住默认"。第二，数字是逐段比较的，`v10` 排在 `v2` 前面，所以"从 v9 升到 v10"的默认版本变化与"v1 升到 v2"是同一套逻辑，没有特殊照顾。第三，也是最要紧的一条：**任何 GA 版本都排在 Beta 与 Alpha 之前**，所以你在 CRD 里加上 `v2` 并置 `served: true` 的那一刻，`kubectl get acceleratorpool` 的默认版本就从 `v1` 变成了 `v2`，即使用户一个字的 YAML 都没改。

这条行为有两面。好的一面是渐进暴露变得自然：用户不用改任何脚本就能看到新版本的输出、新的 printer columns。坏的一面是它把"用户迁移"这一步变成了被动发生的事，而 v2 的 schema 如果比 v1 更严（比如加了必填、加了 CEL 校验），那些直接 `kubectl apply -f` 老 manifest 的人会在毫无准备的情况下撞上新的校验错误。所以加 v2 之前要先假设"明天所有 kubectl 用户都在用 v2"，能接受这个假设再往下走。

### 1.4 本篇的边界

> [!info] 本篇的边界
> 本篇只讲 CRD 的版本维度：`served`、`storage`、`deprecated` 三个开关的语义与约束，五种演进策略的代价，Conversion Webhook 的机制与失效面，控制器该处理哪个版本，以及从 v1 到 v2 的操作顺序与回滚。CRD 的基本结构（group、names、scope、结构化的 OpenAPI v3 schema、subresources、`additionalPrinterColumns`、CEL 校验）见 [[12 CRD 与 Operator 模式：自定义控制器与扩展 K8s]]，本文不重讲。控制器的缓存与客户端行为见 [[01 controller-runtime 深入——Manager、Cache 与 Client]]，重复执行的安全边界见 [[02 Reconcile 的幂等设计——状态机、条件与终态]]，版本的验证与回归测试见 [[05 Operator 的可观测性与测试——Metrics、Event、envtest 与 e2e]]。ResourceVersion 与乐观并发见 [[08 ResourceVersion 与乐观并发控制]]，etcd 的 MVCC 与压缩见 [[07 etcd 深度剖析：Raft 共识、MVCC 与 Watch 机制]]。

---

## 第 2 章 三个开关与一个被忽略的字段

### 2.1 served：能被访问，不等于能写进去

`served` 的语义**窄得惊人**：它决定 apiserver 是否为这一版注册 REST 端点，也就是 `/apis/<group>/<version>/<plural>` 这条路径存不存在。置为 `true`，客户端就能对这一版发起 GET、LIST、WATCH、POST、PUT、PATCH、DELETE；置为 `false`，这些请求直接返回 not found，与资源不存在没有区别。

它不管的事情同样多。它不管 etcd 里存的是什么形状，不管转换怎么发生，也不管旧客户端会不会因此报错。它甚至不管这一版的 schema 是否还在——`served: false` 的版本允许没有 schema，而 `served: true` 的版本必须带 schema，缺失时 CRD 校验会以"否则所有字段都会被裁剪"为由直接拒绝。这条不对称是有道理的：端点开着就一定要有形状可校验、可裁剪；端点关了，形状就只剩下历史意义。

所以 `served: false` 是一个非常好的临时熔断手段。它立即生效、立即回滚、不涉及数据迁移，是"先把入口关掉，别让新请求继续进来"的标准动作。它的问题是关不住已经存在的对象：存量对象仍然可以通过其他 served 版本读到，只是没人能从这一版写入了。

### 2.2 storage：唯一，且要与 served 对齐

`storage` 决定这个 CRD 的对象在 etcd 里用哪一版的 schema 序列化。它有两个硬性特征：**有且仅有一个版本可以置 `true`**，其余都不行；切换之后，新建与更新的对象按新版本写入，而存量对象不会自动改写。

第二条几乎所有人都知道，但它真正的后果常常被低估。切换 `storage` 之后，同一个 CRD 的对象在 etcd 里会处于混合状态：老对象是 v1 序列化的，新对象是 v2 序列化的。apiserver 必须为每个对象记住它是以哪一版存进去的，这个信息就记在 `status.storedVersions` 里（下一节展开）。读请求落在哪一版，就从存储版本转成请求版本；写请求落在哪一版，就转成存储版本再落盘。混合期里每一次跨版本的读写，都要经过转换。

关于 `storage` 与 `served` 的关系，需要说一句容易说错的话。apiserver 的校验只强制"恰好一个 storage"，并没有强制"storage 版本必须 `served: true`"——笔者核对的 v1.31 校验代码里只有 `must have exactly one version marked as storage version` 这条错误信息，没有反向的 `served` 断言。但从工程上说，把 `storage` 与 `served` 对齐是硬约束，理由是三条：存储版本不 served，etcd 里那份表示就没有对应的端点可访问，排障时连"把它读出来看一眼"都做不到；`served: false` 的版本不要求 schema，而没有 schema 的存储版本会让默认值应用与字段裁剪失去依据（默认值是"读 etcd 时按存储版本的默认值应用"的）；最后，kubectl 的默认版本永远轮不到它，运维的日常视图与存储的真实形状长期错位。

### 2.3 deprecated：只是个警告头

`deprecated` 从 Kubernetes 1.19 起是稳定特性，行为极其轻：把某一版标为 `deprecated: true` 之后，对该版本的 API 请求会在响应里带一个 Warning 头，kubectl 会在 stderr 打印一行警告。可选的 `deprecationWarning` 可以自定义这段文案，用于告诉客户端该迁到哪一版。

**它不改变任何读写行为**，不拦截请求，不影响存储，也不影响 discovery。换句话说，它不是"弃用开关"，而是一张贴在门上的告示。真正让旧版本退场的动作是 `served: false`，`deprecated` 只是给客户端一个体面的提前量。

这条区分很重要，因为它经常被当成"已经弃用了"的验收证据。团队把 `deprecated: true` 打上，观察两周没出事，就把版本删了，结果立刻出现大面积 404。警告头的出现次数才是证据，而那需要去 apiserver 的指标与审计日志里统计，不是靠"没人反馈"。

### 2.4 storedVersions：被忽略的第四个状态位

`status.storedVersions` 是一个字符串列表，记录这个 CRD 曾经把哪些版本当作存储版本。apiserver 在创建与更新 CRD 时自动把当前的 storage 版本追加进去，所以切换 storage 的动作本身就会让这个列表变成 `[v1, v2]`——不需要谁手工填。

它有三个用处，每一个都关键。

第一，它告诉 apiserver 存量对象可能以哪些版本序列化。读一个对象时，如果它的存储版本与请求版本不同，就要转换；而"可能是哪些版本"的答案只能从 `storedVersions` 里来。

第二，**它是删除版本的闸门**。CRD 的 `spec.versions` 必须包含 `storedVersions` 里的所有条目，否则更新会被校验拒绝，错误信息是"must appear in spec.versions"。也就是说，只要 `storedVersions` 里还有 `v1`，你就删不掉 v1——这不是文档建议，是硬校验。

第三，它是迁移完成的标志。把所有存量对象重写一遍之后，`storedVersions` 会自动缩成只剩当前存储版本（用 Storage Version Migration 由完成时自动移除，用手工方式则由你自己 patch status 子资源）。所以"迁移做完了没有"这个问题，答案是去看这个字段，而不是去数对象。

下表把四个状态位放在一起对照。

| 开关或字段 | 位置 | 能否有多个 | 改动的即时效果 | 弄错的后果 |
| :--- | :--- | :--- | :--- | :--- |
| `served` | `spec.versions[]` | 可以多个为 `true` | 端点立即注册或注销 | 关错版本，客户端立刻 404 |
| `storage` | `spec.versions[]` | 恰好一个 | 新写入按新版本落盘，存量对象不动 | 缺转换时读到错形状数据，且不可逆 |
| `deprecated` | `spec.versions[]` | 可以多个 | 响应多一个 Warning 头 | 误当弃用证据，提前删版本 |
| `storedVersions` | `status` | 随历史累积 | 决定转换来源与能否删版本 | 提前删版本被拒，或误判迁移完成 |

### 2.5 为什么多版本一定需要转换

把上面几条拼起来，结论几乎是自动的。`served` 允许多个版本同时对外，所以客户端可以随时用 v1 或 v2 读写；`storage` 只允许一个版本，etcd 里每个对象只有一种表示。两个前提同时成立，读写路径上就必然出现"请求版本不等于存储版本"的时刻，而这个时刻必须有人把对象从一种形状改成另一种。

下图是这条链路的形状，以及转换发生的三个位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    C1["客户端用 v1 读写"] --> API["kube-apiserver"]
    C2["客户端用 v2 读写"] --> API
    API --> DEC{"请求版本 == 存储版本?"}
    DEC -->|"相等"| STORE["etcd: 只存 storage 版本"]
    DEC -->|"不等"| CONV["按 spec.conversion 转换"]
    CONV -->|"strategy: None"| NONE["仅改写 apiVersion"]
    CONV -->|"strategy: Webhook"| WH["外部 HTTPS 服务"]
    NONE --> STORE
    WH --> STORE
    STORE --> DEC2{"读取时是否需要转换"}
    DEC2 -->|"是"| CONV
    DEC2 -->|"否"| C3["返回给客户端"]
```

如果没有转换（也就是 `strategy: None`），apiserver 只会把 `apiVersion` 字符串改掉，其余字段原样透传。这在两个版本形状完全一致时是对的，在两个版本形状不一致时就是在制造脏数据：用 v1 的名字去读 v2 的字段，读出来的是空，而空不代表没配。

---

## 第 3 章 五种演进策略与它们的代价

### 3.1 只加字段：最安全，但有一个隐形成本

只增加可选字段、不删除、不改类型、不改语义，是唯一可以完全不动版本机制的做法。理由很直白：旧客户端不认识新字段，读的时候忽略它，写的时候不带它；新客户端多写一个字段，旧客户端读不到但不报错。CRD 层面只需要在 schema 里补上这一项，`served`、`storage`、`conversion` 全都不用碰。

麻烦在于"写的时候不带它"这半句。CRD 默认会对所有版本未在 schema 中声明的字段做裁剪，而裁剪发生在请求进入与对象返回两条路径上；`x-kubernetes-preserve-unknown-fields: true` 只能按子树关闭。于是会出现这种事故：新客户端用 v2 写入了 `spec.scheduling.gangPolicy: strict`，运维用 `kubectl get -o yaml`（默认版本如果是 v1，或者显式指定了 v1）读出来看不到这个字段，改个副本数再 apply 回去，`gangPolicy` 就被裁掉了——用户会认为"设了没生效"，而控制器看到的是配置真的消失了。

这个成本只有两个解法。一是让写路径统一走 storage 版本，或者至少让所有会做"读改写"的客户端使用能表达全部字段的版本；二是把跨版本需要保留的字段放进 `x-kubernetes-preserve-unknown-fields` 的子树里，用牺牲该子树的 schema 校验换取保真。两者的共同点是：只加字段**并不等于什么都不用想**，它只是把成本从版本机制转移到了写路径的纪律上。

关于加字段时 `required` 与默认值怎么设，有两条经验值得写成硬规矩。

第一条，加字段的那一版不要同时把它设为 `required`。schema 校验发生在写路径上，存量对象缺这个字段，下一次经过任何写操作都会被拒——包括用户改一个无关字段、包括控制器更新 status 触发的整对象写回。读路径不校验，所以故障不会立刻出现，而是在某次看似无关的变更里爆发，排查成本极高。正确顺序是先加可选字段，靠转换或迁移把存量对象补齐，确认统计上已经没有缺字段的对象，再在更后的一版里加 `required`。

第二条，**默认值回填不了存量对象**。CRD 的默认值在三个地方应用：请求进入时按请求版本的默认值、从 etcd 读取时按存储版本的默认值、以及准入插件产生非空 patch 之后。注意第二处的措辞——从 etcd 读出来的默认值不会写回 etcd，必须有一次显式更新才会持久化。所以在 v1 里给新字段加 `default`，你会在 `kubectl get` 的输出里看到默认值，误以为存量对象已经补齐；实际上 etcd 里没有，其他按存储版本读的路径也可能给出不同结果。默认值让读视图好看，不改变存储事实。

### 3.2 加字段并改结构：需要新版本与转换

真正需要版本机制的，是形状变了。同一个信息原来用一个字符串表达，现在要用结构化字段表达，这中间没有"兼容"可谈：转换函数必须写，而且必须双向都写。

用本篇的贯穿案例说明。v1alpha1 里，MIG 切分配置是一个字符串 DSL：

```yaml
apiVersion: accelerator.example.com/v1alpha1
kind: AcceleratorPool
metadata:
  name: train-a
spec:
  nodePool: gpu-a
  gpuType: A100-80G
  migConfig: "1g.5gb*7"
```

v2 把它拆成结构化列表，顺带把型号从 spec 移到由节点发现填充的位置：

```yaml
apiVersion: accelerator.example.com/v2
kind: AcceleratorPool
metadata:
  name: train-a
spec:
  nodePool: gpu-a
  mig:
    parts:
      - profile: 1g.5gb
        count: 7
```

这两个形状之间要做四件转换：v1 的 `migConfig` 字符串解析成 `mig.parts`；v2 的 `mig.parts` 序列化回字符串（顺序必须稳定，否则往返不自洽）；`gpuType` 在 v2 里没有对应位置，只能落到一个兼容字段或 annotation 里；解析失败的字符串要有明确出口，不能静默变成空列表。

第三条尤其值得展开。v2 里如果完全不留 `gpuType` 的位置，那么 v2 → v1 的转换就是有损的，而"有损"在 Kubernetes 的语义里不是小瑕疵：任何一次"用 v2 读、用 v1 写"的往返都会改掉对象内容，而改内容会递增 `metadata.generation`，进而让控制器认为 spec 变了。工程上的稳妥解法是保留原始表示：在 v2 里留一个 `spec.mig.legacyConfig`（或一条 annotation），把 v1 的字符串原样存一份，v2 → v1 的转换直接用它。代价是数据里出现两个真相，谁改谁、谁是权威必须在文档与控制器里写死。Kubernetes 自己在 Ingress 从 v1beta1 到 v1 的迁移里就是这么做的：新增 `spec.ingressClassName`，同时保留 `kubernetes.io/ingress.class` 注解，让两个版本在一段时间内都能表达同一个意思。

### 3.3 删字段：必须走完两个版本周期

删字段是五种策略里最容易出事的一种，因为它被当成 schema 修改，实际上是**数据迁移**。字段从 schema 里消失之后，etcd 里对象上的旧值并不会一起消失，而是在下一次写回时被裁剪掉；如果那个字段承载的信息没有被搬到别处，裁剪就是不可逆的数据丢失。

所以删字段至少要横跨两个版本周期。第一个周期做"停读"：新版本里保留字段但标为弃用（CRD 没有字段级的弃用机制，只能靠版本级的 `deprecationWarning` 加上 schema 里的 `description` 表达），同时转换函数把旧字段的内容映射到新结构里，让所有读路径都能看到等价信息；这个周期里观察谁还在用旧字段，靠 apiserver 的审计日志与指标，而不是靠问。第二个周期做"删写入"：把旧字段从 schema 里去掉，让写入路径拒绝它；此时读存量对象仍然可能看到它（因为裁剪发生在写回时），要等迁移重写跑过一遍。第三个动作才是从所有版本的 schema 里彻底移除。

跳过第一个周期的典型后果是控制器"失忆"。曾经见过这样的现场：v2 删掉了 `spec.migConfig`，控制器启动后按新结构解析，发现所有池子都没有切分配置，于是按默认值重切 MIG；节点的 GPU 被重新分区，跑在上面的推理服务全部掉卡。故障链条里没有一行报错日志，因为对控制器来说，配置就是空的。

### 3.4 改语义不变结构：最危险的一种

如果 v1 的 `spec.drainTimeoutSeconds` 表示"整台节点排空的超时"，v2 里同一个字段名、同一个整数类型、同一个取值范围，但含义变成了"单张卡排空的超时"，那么从 schema 上看这是一次零变更：类型没变、必填没变、校验没变，转换 webhook 也没有任何依据去发现它——转换函数**只看得见结构，看不见含义**。

这类变更的危险在于它绕过了一整条防线。`kubectl diff` 看不出来，schema 校验看不出来，转换 webhook 看不出来，客户端的反序列化更看不出来。唯一能发现它的是人读文档，而文档恰恰是最容易被跳过的一环。等到有人把 300 秒的整节点超时当成单卡超时用，一台 8 卡节点上的排空会被拉长到 40 分钟，而所有配置看起来都"没变过"。

处理这类变更，笔者的建议是把名字也改掉。名字是最便宜的版本号：`drainTimeoutSeconds` 改成 `nodeDrainTimeoutSeconds` 与 `deviceDrainTimeoutSeconds` 两个字段，让旧名字与新名字在同一个版本里短暂共存，转换函数只做机械映射，含义的变化由不同的名字承担。这样做的成本是一次字段新增，收益是"读代码的人不需要查文档就知道自己用的是哪个语义"。

如果因为 API 表面不能膨胀而必须复用名字，那就要把补偿手段补齐：版本级 `deprecationWarning` 明说语义变化；schema 里用 CEL 把取值范围收紧到旧语义下不可能出现、新语义下才有意义的那一段，让错误的值直接拒绝；再加一层准入 webhook 校验那些"值合法但含义可疑"的输入；最后在发布说明里把这条列在第一位。四件事做完仍然不如改名字可靠，这就是为什么"改语义不改结构"应该被列为最后手段。

### 3.5 整族重写：换 group 等于换 API

当变化大到连字段名都想换掉，或者所有权从一个团队转到另一个团队，或者两个版本之间无法用函数表达映射，剩下的选择是把 `spec.group` 换掉：从 `accelerator.example.com` 换到 `infra.example.io`，kind 也可以一并改掉。这等于发布一个全新的 API。

它的好处是干净。旧 API 可以原地冻结、只读、不再演进；新 API 从 v1 开始，没有历史包袱，也不需要写双向转换函数。它的代价是"什么都要重来一遍"：新的 CRD、新的 RBAC、新的 informer 缓存、新旧两套控制器在一段时间内并存、以及一个必须写的迁移器（它不是转换 webhook，而是一个读旧写新的程序，跑完之后才能下线旧控制器）。运维的清单、监控的指标、告警的规则、客户的 SDK，都要各自过一遍。

有一个约束必须写清楚：Conversion Webhook 只在同一个 CRD 的版本之间生效，**跨 group 之间 apiserver 不做任何转换**。所以"换 group 之后靠 webhook 兼容旧对象"这条路不存在，迁移只能靠显式的搬运程序。这也解释了为什么整族重写通常发生在有明确迁移窗口的场景（比如平台整体换名、或者对外 API 要重新计费），而不是日常演进手段。

### 3.6 判据表：每种该配什么动作

把五种策略的动作对照列出来，选择就变成查表。

| 演进类型 | 是否开新版本 | 是否要 webhook | 是否迁移存量 | 主要代价 | 适用判据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 只加可选字段 | 不必 | 不必（`None` 够用） | 不必，但建议观察字段保真 | 写路径可能丢新字段 | 新旧形状兼容，旧客户端无需感知 |
| 加字段并改结构 | 必须 | 必须（双向） | 必须，否则旧对象读不全 | 转换函数与往返测试 | 同一信息换了表达方式 |
| 删字段 | 必须（至少跨两版） | 迁移时需要 | 必须，且必须在删除前完成 | 两个版本周期的观察期 | 字段已被新结构完全取代 |
| 改语义不改结构 | 强烈建议 | 帮不上忙 | 不必 | 只能靠文档与校验兜底 | 结构无变化但含义变化 |
| 整族重写（换 group） | 是新 API | 不适用（跨 group 不转换） | 必须，用搬运程序 | 全部周边重做 | 无法用函数表达映射，或所有权转移 |

把这张表压成一条判定流程，问的顺序很重要：先问形状，再问含义，最后才问迁移方式。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    Q1{"新旧形状一致?"} -->|"是"| Q2{"含义也一致?"}
    Q1 -->|"否"| Q3{"能用函数双向映射?"}
    Q2 -->|"是"| A1["只加可选字段，不起版本"]
    Q2 -->|"否"| A2["先改字段名，别复用旧名字"]
    Q3 -->|"能"| A3["开新版本 + 双向 webhook"]
    Q3 -->|"不能"| A4["换 group，另写搬运程序"]
    A3 --> Q4{"旧字段还要留吗?"}
    Q4 -->|"要"| A5["跨两个版本周期，先停读再删写"]
    Q4 -->|"不要"| A6["迁移完成后从 schema 移除"]
```

---

## 第 4 章 Conversion Webhook 的机制

### 4.1 什么时候被调用

官方文档把触发点列得很克制，只有三类：请求的版本与存储版本不同（读）；以某一版建立的 watch，其事件对象存储在另一版（watch）；PUT 请求的版本与存储版本不同（写）。三类之外没有隐藏的第四类，所以 DELETE 通常不涉及转换，除非需要在响应里回显被删对象。

把这三类翻译成频率，就是这一章最重要的一句话：转换是**按对象计费**，不是按请求计费。

一次 LIST 拿 5000 个对象，如果请求的是非存储版本，apiserver 会把这些对象分批打包给 webhook，每批可能包含多个对象——文档给出的理由是要减少外部调用。这意味着一个 LIST 可能只发几十个 HTTP 请求，但每个请求里躺着一百个对象，webhook 的 CPU 工时会随对象数线性增长。一次 watch 断线重连触发的全量 relist，同样会把所有对象过一遍转换。更隐蔽的是 watch 的稳态：如果控制器用非存储版本建立 watch，那么每一条变更事件都要转换一次——控制器自己的热路径被绑在了 webhook 上。

下图是这三条路径的关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant K as 客户端
    participant A as kube-apiserver
    participant W as conversion webhook
    participant E as etcd
    K->>A: GET /apis/g/v1/pools?limit=500
    A->>E: 读取 storage 版本对象
    E-->>A: 对象批次（v2 序列化）
    A->>W: ConversionReview(desiredAPIVersion=v1, objects=[...])
    W-->>A: convertedObjects（顺序一致）
    A-->>K: v1 视图
    Note over A,W: 同一批对象若被多次读取，每次都会重新转换
    K->>A: PUT /apis/g/v1/pools/name
    A->>W: ConversionReview(desiredAPIVersion=v2, objects=[...])
    W-->>A: v2 对象
    A->>E: 以 storage 版本写入
```

### 4.2 ConversionReview 的请求与响应

转换走的是 `apiextensions.k8s.io/v1` 组的 `ConversionReview` 对象，POST 到 webhook，Content-Type 是 `application/json`。请求侧只有三个字段：`uid`（本次调用的随机标识）、`desiredAPIVersion`（要转成哪一版，形如 `group/version`）、`objects`（对象列表，可能跨多个版本）。响应侧同样只有三个：`uid`（必须回抄）、`result`（`status` 为 `Success` 或 `Failed`，可带 `message`）、`convertedObjects`（顺序必须与请求一致，每项的 `apiVersion` 必须等于 `desiredAPIVersion`）。

下面是一次请求的最小形状，用的是本篇的案例。

```json
{
  "apiVersion": "apiextensions.k8s.io/v1",
  "kind": "ConversionReview",
  "request": {
    "uid": "1f0c9c2e-0b7a-41c9-9d3d-6f1c2b8a5e01",
    "desiredAPIVersion": "accelerator.example.com/v2",
    "objects": [
      {
        "apiVersion": "accelerator.example.com/v1alpha1",
        "kind": "AcceleratorPool",
        "metadata": {"name": "train-a", "namespace": "default", "uid": "6c1b...", "resourceVersion": "81231"},
        "spec": {"nodePool": "gpu-a", "gpuType": "A100-80G", "migConfig": "1g.5gb*7"}
      }
    ]
  }
}
```

响应必须把 `uid` 原样带回，把对象转成目标版本，并且只动允许动的字段。

```json
{
  "apiVersion": "apiextensions.k8s.io/v1",
  "kind": "ConversionReview",
  "response": {
    "uid": "1f0c9c2e-0b7a-41c9-9d3d-6f1c2b8a5e01",
    "result": {"status": "Success"},
    "convertedObjects": [
      {
        "apiVersion": "accelerator.example.com/v2",
        "kind": "AcceleratorPool",
        "metadata": {"name": "train-a", "namespace": "default", "uid": "6c1b...", "resourceVersion": "81231"},
        "spec": {
          "nodePool": "gpu-a",
          "mig": {
            "parts": [{"profile": "1g.5gb", "count": 7}],
            "legacyConfig": "1g.5gb*7"
          }
        }
      }
    ]
  }
}
```

关于 `metadata`，规则比多数人以为的严。webhook **只能改 `labels` 与 `annotations`**；`name`、`uid`、`namespace` 一旦被改，整个请求失败；其他 metadata 字段的修改会被忽略。这一条把"顺手在转换里给对象加个 ownerReference"之类的想法直接堵死了，也保证了 `generation`、`resourceVersion` 这类并发控制字段在转换前后一致。

失败的处理同样有规矩。如果某个对象转不了，正确做法是把 `result.status` 置为 `Failed` 并给出 `message`，让整个请求失败；不能返回原对象当作"转换失败但有兜底"，那等于把错误形状的数据交给 apiserver，它会顺着写路径落盘。官方文档在这一点上有明确警告：转换失败会中断读写，包括更新与删除，所以不要用转换来做校验，校验应该交给 schema 与准入 webhook。

### 4.3 None 与 Webhook 的差别

`spec.conversion.strategy` 只有两个取值。`None` 的语义是"不做转换"，apiserver 只把 `apiVersion` 改写成请求的版本，其余字段原样透传，附带可能的字段裁剪。`Webhook` 的语义是把对象交给外部服务，由它返回目标版本。

`None` 什么时候够用，判据只有一条：两个版本的形状必须能靠"改个名字"对上。最常见的场景是稳定性级别的提升而 schema 不变——v1beta1 到 v1 只是去掉 beta 标记，字段一个没动，这种时候 `None` 完全正确。另一种是同一份数据在两个版本里字段名一致、只是校验严格程度不同，也可以接受。

但 `None` 的风险被官方文档点得很直白：如果 schema 不同，尤其是同一份数据在不同版本里落在不同字段上，`None` 不会给出好结果，而且它不会报错。读 v1 拿到的是 `apiVersion` 改过的 v2 对象，字段名对不上，值全是空的。这类问题在测试环境很难暴露，因为测试用的对象往往是新写的，两个版本的形状碰巧一致。

`Webhook` 的代价则集中在一个地方：可用性。只要还有存量对象停在非存储版本，任何需要转换的读写都要依赖这个外部服务，而它是个 Deployment、是个 Service、是一张证书、是一组 Pod。这些组件里任何一个出问题，CRD 的 API 就半瘫。

| 维度 | `strategy: None` | `strategy: Webhook` |
| :--- | :--- | :--- |
| 转换内容 | 只改 `apiVersion`，可能裁剪未知字段 | 由外部服务返回完整目标对象 |
| 适用判据 | 版本间 schema 一致 | 结构变化、同一信息换了表达 |
| 附加组件 | 无 | Service、证书、`caBundle`、可用的 Pod |
| 失效模式 | 读到错字段的脏数据，无告警 | 读写直接失败，告警明显 |
| 延迟影响 | 近似为零 | 每次跨版本请求增加一次网络与计算 |
| 回滚难度 | 改一行 YAML | 涉及 CRD、证书、Deployment 三者 |

### 4.4 clientConfig、caBundle 与端口

`Webhook` 的配置写在 `spec.conversion.webhook` 下，两块内容：`conversionReviewVersions`（必填，声明 webhook 认识哪些 `ConversionReview` 版本，apiserver 会取双方都支持的第一个）与 `clientConfig`（怎么连）。

`clientConfig` 有两种形态。集群内部署用 `service`，指明 namespace、name、path、port，apiserver 通过集群网络访问 `https://<service>.<namespace>.svc:<port><path>`；集群外或测试用 `url`，直连一个地址。无论哪种，都可以给 `caBundle` 指定 PEM 编码的 CA，用于校验 webhook 的证书；留空则使用 apiserver 的系统信任根。

两个细节容易踩。第一，**Service 必须把端口映射到 443**。官方文档写得很清楚：webhook 容器自己监听什么端口随意，但 Service 对象要映射到 443，否则 apiserver 与 webhook 的通信可能失败。第二，`path` 必须与 webhook 服务实际注册的路径一致。用 controller-runtime 时默认路径是 `/convert`，builder 注册时也是这个值，两边不对齐就是 404，而 404 在 apiserver 侧表现为转换失败，报错信息只告诉你调用失败。

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: acceleratorpools.accelerator.example.com
spec:
  group: accelerator.example.com
  names:
    plural: acceleratorpools
    singular: acceleratorpool
    kind: AcceleratorPool
    listKind: AcceleratorPoolList
  scope: Namespaced
  versions:
    - name: v1alpha1
      served: true
      storage: false
      deprecated: true
      deprecationWarning: "accelerator.example.com/v1alpha1 已弃用，请迁移到 accelerator.example.com/v2"
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                nodePool: {type: string}
                gpuType: {type: string}
                migConfig: {type: string}
    - name: v2
      served: true
      storage: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                nodePool: {type: string}
                mig:
                  type: object
                  properties:
                    parts:
                      type: array
                      items:
                        type: object
                        properties:
                          profile: {type: string}
                          count: {type: integer}
                    legacyConfig: {type: string}
  conversion:
    strategy: Webhook
    webhook:
      conversionReviewVersions: ["v1"]
      clientConfig:
        service:
          namespace: accelerator-system
          name: accelerator-webhook
          path: /convert
          port: 443
        caBundle: "LS0tLS1CRUdJTi...（base64 编码的 PEM）"
```

### 4.5 失效面：整个 CRD 的读都可能失败

这一节要讲的是本篇最严重的后果。转换 webhook 不在请求路径的边缘，而在请求路径的中间：它前面是 apiserver 的 REST handler，后面是 etcd 的序列化。它挂掉的时候，失败不是"某个功能不可用"，而是"**这个 CRD 的 API 不可用**"。

具体的表现分三层。第一层，读失败。任何需要转换的 GET 与 LIST 返回错误，非存储版本的读全部不可用；如果 `storedVersions` 里还有旧版本（也就是迁移没做完），那么连存储版本的读也会失败，因为那些旧对象仍然要转换。第二层，写失败。用非存储版本提交的创建与更新会失败；用存储版本提交的更新，如果对象本身是以旧版本存储的，同样要转换，同样失败。第三层，也是最难处理的一层：控制器停摆。控制器通常 watch 这个 CRD，watch 的事件要转换，转换失败会让 informer 无法完成同步，缓存起不来，reconcile 根本不进入——而修复 webhook 的 Deployment 往往正是这个控制器在管的事。

下图把这条链路画出来，注意闭环的那条边。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph LR
    WH["conversion webhook Pod"] -->|"不可用"| CONV["apiserver 转换失败"]
    CONV -->|"读失败"| API["CRD 的 GET/LIST/WATCH"]
    CONV -->|"写失败"| WRI["CRD 的 POST/PUT/PATCH"]
    API --> CACHE["控制器 informer 同步失败"]
    WRI --> CTRL["控制器 reconcile 无法写入"]
    CACHE --> CTRL
    CTRL -->|"本该由它拉起"| WH
    CTRL -->|"本该由它修复"| WH
```

闭环的意思是：如果 webhook 的 Deployment 由同一个 Operator 管理，那么 webhook 挂掉之后，Operator 因为读不到 CR 而无法 reconcile，于是没人去把 Deployment 拉起来，故障永久化。这不是理论上的可能，是把"控制器管理自己依赖的组件"这个常见设计放在 CRD 转换这个位置上的必然结果。

官方文档在这一点上的措辞很重：转换失败会中断对自定义资源的读写，包括更新与删除的能力。删不掉这一点特别难受——你想清理一个坏对象，删除请求可能因为要先读出对象而失败。

### 4.6 必须避开的三个坑

第一个坑是自举死锁：webhook 自己要能启动，不能依赖它转换的 CRD。这句话听上去像废话，但踩进去的方式很朴素。比如把 webhook 的部署参数写在一个自定义资源里，Operator 启动时先读这个资源再决定怎么部署 webhook；比如用 cert-manager 的 `Issuer` 来签发 webhook 证书，而 `Issuer` 的配置来自一个 CR；比如用同一个 CRD 描述"平台组件"的拓扑。三种形态的共同点是：启动链路上有一个环节需要读这个 CRD，而读这个 CRD 需要 webhook 已经在跑。

规避的原则是把启动链路收窄到内置资源。webhook 的 Deployment、Service、Secret、证书用内置对象表达，由普通的 YAML 或 Helm 交付，与 CRD 的 `spec.conversion` 在同一个变更里 apply；控制器只在 webhook 已经健康之后才开始管理它的生命周期。安装顺序也要设计：先建 CRD 且只 served 一个版本（此时任何读写都不需要转换），再部署 webhook，最后加第二个版本并把 `strategy` 切到 `Webhook`。

第二个坑是超时。准入 webhook 有 `timeoutSeconds` 可以配，CRD 的转换配置里没有这个字段——`WebhookConversion` 只有 `clientConfig` 与 `conversionReviewVersions`。也就是说**超时兜底完全在 apiserver 侧**，具体行为以对应版本的实现与文档为准，你无法通过配置把某次转换限制在 200 毫秒内。能做的是在 webhook 自己这一侧管住时间：处理函数带 deadline、内部转换是纯内存计算不查外部存储、并发有上限、超过预算就快速失败而不是拖住连接。为什么要这么谨慎？因为 LIST 转 5000 个对象时，单个对象慢 10 毫秒，整个请求就多出 50 秒的转换工时；apiserver 的工作协程被占着，等待的客户端会重试，重试又产生新的转换请求，形成正反馈。

第三个坑是批量与顺序。一次 `ConversionReview` 里可能躺着几十上百个对象，且可能来自不同版本。处理时必须逐个独立转换、严格保持顺序、不在对象之间共享可变状态；返回的 `convertedObjects` 数量与顺序必须完全对应请求。曾经见过把整批对象直接丢进一个 `[]unstructured.Unstructured` 转完按 map 遍历输出的实现，顺序错乱之后 apiserver 把 A 对象的内容写到了 B 对象的 key 上，这是最难排查的一类数据损坏。另外注意请求体有大小上限（controller-runtime 的实现注释给出的上限是 3MB，具体以对应版本为准），大批量的大对象可能撞上它，客户端侧用 `limit` 分页可以降低单次批量的规模。

### 4.7 controller-runtime 侧的落点

用 controller-runtime 写这一层，接口只有两个：`conversion.Hub` 与 `conversion.Convertible`。Hub 是一个标记接口，选一个类型作为"中转站"（通常就是存储版本的类型），实现一个 `Hub()` 方法即可；其余类型实现 `ConvertTo(dst Hub) error` 与 `ConvertFrom(src Hub) error`，所有转换都先转到 Hub 再转出去。这套设计的用途是让 N 个版本之间只需要 2N 个转换函数，而不是 N² 个。

注册走 builder：`ctrl.NewWebhookManagedBy(mgr).For(&v2.AcceleratorPool{}).Complete()`，它会在 manager 的 webhook server 上注册 `/convert` 路径，并把编解码器与 scheme 接好。要注意两点：一是 CRD 里的 `clientConfig.service.path` 必须是 `/convert`，二是 manager 的证书必须覆盖 Service 名（`<name>.<namespace>.svc`），否则 apiserver 校验失败。证书的轮换与 `caBundle` 的同步是运维面的事，把它当成一个必须自动化、必须有告警的流程，因为证书过期的效果和 webhook 挂掉是一样的。

---

## 第 5 章 多版本下的控制器

### 5.1 三条路线

控制器要处理哪个版本，是一个必须显式做的决定，因为它同时影响性能、代码量与用户看到的语义。

| 路线 | 监听与读写的版本 | 每次 reconcile 是否经 webhook | 用户看到的字段状态 | 主要代价 |
| :--- | :--- | :--- | :--- | :--- |
| 只处理存储版本 | storage 版本 | 不经过 | 转换后可能缺新字段 | 旧版本视图与控制器认知不一致 |
| 每个版本各写一套逻辑 | 全部 served 版本 | 视客户端而定 | 各版本各自完整 | N 套逻辑、N 倍缺陷面 |
| 存储版本作内部表示 | storage 版本 | 不经过 | 转换后可能缺新字段 | 需要在边界处保证转换无损 |

第一条路线最常见，也最容易上手：只有一个 Go 类型（存储版本），informer 监听存储版本，reconcile 里读写的都是它，转换完全交给 apiserver 与 webhook。它的短板在于"用户看到的"与"控制器看到的"不是同一份东西——用户用 v1 读到的对象是转换出来的视图，如果转换有损，用户看到的字段可能已经被裁掉了，而控制器基于存储版本做的决策与用户的理解对不上。

第二条路线在真实项目里几乎总以悲剧收场。**两套逻辑意味着两个状态机**，两份条件（Condition）语义，两倍的测试矩阵，以及最难受的一点：两个版本的对象可能在同一时刻被同一批控制器看到，任何一个逻辑分支的差异都会变成"同一个池子被两套规则拉扯"。

第三条路线是把第一条路线做扎实：控制器只认存储版本，但把"存储版本是内部表示"这件事当成架构约定写下来，包括转换函数必须无损、必须有往返测试、必须覆盖所有会写回的路径。这样用户视图与控制器视图的差异就被压缩到"旧版本没有的字段"这一种可解释的情况。

### 5.2 为什么路由到存储版本

除了代码量，还有一个更硬的理由：转换的成本**应该落在用户请求上**，而不是落在控制器的热路径上。

控制器的事件量通常远大于用户请求量。一个大集群里，一个 CRD 可能每秒产生几十个变更事件，而用户的手动操作一天也就几十次。如果控制器用非存储版本 watch，那么每个事件都要过一次转换，转换的延迟直接变成 reconcile 的吞吐上限；webhook 抖动会让整个控制器跟着抖动。反过来，把控制器钉在存储版本上，转换只发生在"用户用旧版本读写"和"旧对象被读出"这两个场合，量级小一个数量级。

代价是这个选择把转换的正确性要求提高了。控制器写回的对象是以存储版本写入的，不会再经过转换，所以转换函数里的任何有损逻辑只会在用户侧显形；而一旦有用户用旧版本读改写，控制器下一次读到的就是被裁剪过的对象。这条链路要在测试里覆盖，具体做法见本篇第 7 章与 [[05 Operator 的可观测性与测试——Metrics、Event、envtest 与 e2e]]。

### 5.3 ObservedGeneration 与版本的关系

`metadata.generation` 是 apiserver 维护的版本标记，规则是"除 metadata 之外的任何内容变化都让 generation 加一"。这条规则在自定义资源上有一个容易被忽略的推论：如果没有开启 status 子资源，控制器写 status 也算"内容变化"，generation 会加一，于是 `status.observedGeneration` 永远是旧值，你在监控面板上会看到它永远追不上 generation，判断"控制器卡住了"从而误报。

开启 status 子资源之后不会这样：状态更新走 `/status` 端点，`PrepareForUpdate` 会先把旧对象的 spec 拷回来，只替换 status，generation 保持不变。所以"用 status 子资源"这件事，不只是权限与并发上的讲究，它直接决定了 `observedGeneration` 这个指标是否可信。

版本维度上还有两处要留意。

第一处，`generation` 是 metadata 字段，转换 webhook 不许改它（只能改 labels 与 annotations），所以它是跨版本一致的，可以放心拿来做"控制器是否处理过这份 spec"的判据。但 `status.observedGeneration` 是你自己在 CRD 的 status schema 里定义的字段，不是 apiserver 提供的语义。如果只在 v2 的 status schema 里定义它，那么用 v1 读的用户看不到任何进度，会以为控制器没动；如果两个版本都要暴露，就要在两个版本的 schema 里都定义，并保证转换函数把它原样带过去。

第二处，有损转换会把 `observedGeneration` 变成**永远追不上**的数字。链条是这样的：用户用旧版本读改写，转换把某个字段丢掉或改值；写回后对象内容变了，generation 加一；控制器（存储版本）看到 spec 与上次处理的不一样，重新 reconcile；如果控制器也用旧版本写回（比如把 status 写在一个以旧版本类型构造的对象上），往返再丢一次，generation 再加一。此时 reconcile 的次数不收敛，`observedGeneration` 与 `generation` 之间的差距持续存在，而控制器自以为在追一个不断移动的目标。判据很直接：看 generation 的增长速率，如果它等于 reconcile 的触发速率，就是有损转换在工作。至于为什么这类抖动最终会表现为重复动作而不是错误，见 [[02 Reconcile 的幂等设计——状态机、条件与终态]] 里对终态与条件收敛的讨论。

---

## 第 6 章 从 v1 到 v2 的六步操作

### 6.1 六步与每步的回滚

这一节把前面所有机制收成一份可执行顺序。每一步都给出动作、判据与回滚方式，回滚方式才是这一节的价值所在——版本演进出问题的时候，人最需要的是"退到哪一步"。

第一步，先部署 webhook，再开 v2。顺序不能颠倒，因为 webhook 没起来的时候，任何用 v2 提交的写入都会失败；而 v2 一旦 served，用户与自动化脚本就可能开始用它。webhook 的 Deployment、Service、证书先用内置资源交付并确认就绪，然后在 CRD 里加 v2（`served: true`、`storage: false`）并把 `conversion.strategy` 设为 `Webhook`。回滚方式：把 v2 从 `spec.versions` 里删掉、`strategy` 改回 `None`，因为还没有任何对象以 v2 存储，删除是安全的。

第二步，观察 webhook 的健康。看的不是 Pod 是否 Running，而是三组数：webhook 自己的请求量、延迟分位、错误率；`kubectl get` 分别用 v1 与 v2 各取一次，逐字段比对；apiserver 侧是否出现转换错误日志。判据建议定成一条可执行的线：连续若干分钟错误率为零、p99 低于设定阈值、抽样比对无字段差异。回滚方式：同第一步。

第三步，把 `storage` 切到 v2。这一步是全文最需要准确回答的地方：**切 `storage` 不会触发存量对象的写回**。存量对象仍然以 v1 序列化躺在 etcd 里，只有新建对象与更新对象按 v2 写入；apiserver 会把 v2 追加进 `status.storedVersions`，列表变成 `[v1, v2]`，从此"哪些版本可能在存储里"这个问题有了两个答案。回滚方式：把 `storage` 改回 v1，合法且立即生效，因为 v1 仍然 served。但要注意回滚的隐患：已经以 v2 写入的对象在切回后成了"以非存储版本存储的对象"，读它要靠 v2 → v1 的转换，如果那个方向有损，这些对象在 v1 视图下就是被改过的。所以切 storage 之前必须先验证 v2 → v1 无损，而不是只验证 v1 → v2。

第四步，迁移存量对象。两种做法：用 `StorageVersionMigration`（`storagemigration.k8s.io/v1`，Kubernetes 1.30 起默认启用，迁移完成后会自动把旧版本从 `storedVersions` 移除），或者手工用脚本列出所有对象再原内容写回一遍，然后手工 patch `status.storedVersions`。两种做法本质上都是"制造一次写入"，让 etcd 用新的存储版本重新序列化。回滚方式：迁移是幂等的原内容重写，失败可以重跑；真正的回滚点是"不要在没有确认 `storedVersions` 只剩 v2 的情况下删 v1"。

第五步，把控制器切到 v2 类型。发布新镜像，注意 leader election 保证同一时刻只有一个实例在 reconcile，所以这是一个可以分批次推进的动作。回滚方式：回退镜像。旧控制器仍然能读写，因为 webhook 还在，v1 仍然 served；但如果此时存量对象已经全部迁移到 v2，旧控制器用的是 v1 类型，它读到的对象要靠 v2 → v1 的转换，这条路径必须有测试覆盖。

第六步，让用户迁移，然后收尾。先给 v1 打上 `deprecated: true` 与自定义的 `deprecationWarning`；再用 apiserver 的指标（`apiserver_request_total` 带 `version` 标签）与审计日志统计还有谁在用 v1；确认调用量归零或只剩已知的少数调用者之后，把 v1 的 `served` 置为 `false`——请求立刻变成 not found，可观察、可立即回滚；观察一段时间，最后才把 v1 从 `spec.versions` 里删掉（前提是 `storedVersions` 已经只剩 v2，否则 CRD 更新会被校验拒绝）。回滚方式：`served: false` 改回 `true` 是一个立即生效、零副作用的回滚；删除版本这一步不可逆，删掉之后旧客户端全部 404，只能重新加回版本，而重新加回还需要 `storedVersions` 配合。

| 步骤 | 动作 | 完成判据 | 回滚方式 | 回滚代价 |
| :--- | :--- | :--- | :--- | :--- |
| 1 部署 webhook 并加 v2 | 内置资源交付 webhook，CRD 加 v2 | webhook 就绪、两个版本都能读写 | 删 v2、`strategy` 回 `None` | 低，无存量对象受影响 |
| 2 观察 | 看请求量、p99、错误率、抽样比对 | 错误率为零、p99 达标、无字段差异 | 同上 | 低 |
| 3 切 `storage` | 把 v2 的 `storage` 置 `true` | `storedVersions` 含 v2，新建对象按 v2 存 | `storage` 改回 v1 | 中，需验证 v2→v1 无损 |
| 4 迁移存量 | StorageVersionMigration 或手工重写 | `storedVersions` 只剩 v2 | 重跑迁移 | 中，注意 etcd 写入压力 |
| 5 控制器切版本 | 发布用 v2 类型的镜像 | 控制器指标正常、`observedGeneration` 收敛 | 回退镜像 | 中，旧镜像依赖 v2→v1 转换 |
| 6 用户迁移并收尾 | `deprecated` → `served: false` → 删版本 | v1 调用量归零、`storedVersions` 只有 v2 | `served` 改回 `true` | 删除版本不可逆 |

### 6.2 为什么是这六步而不是别的顺序

这套顺序的内在逻辑是"**只引入一种新的不确定性**"。第一步引入的是"多了一个端点"，第三步引入的是"存储形状开始混合"，第四步消除混合，第五步引入"控制器的表示变了"，第六步消除最后一个 served 版本。任何把两种不确定性叠在一起的做法都会让排障变难，比如"同时切 storage 与升级控制器"——出事的时候你分不清是转换有损还是控制器有 bug。

一个常见的错误顺序是把"关入口"与"删版本"当成同一个动作：先把 v1 从 `spec.versions` 里整条删掉，再去迁移存量对象，理由是"入口都关了，迁移更安全"。这个 CRD 更新会被校验直接拒绝，因为 `storedVersions` 里的每个版本都必须出现在 `spec.versions` 中，于是变更在第一步就卡住，而且错误信息只说版本必须在 `spec.versions` 里，不解释缘由。正确的做法是把两件事拆开：`served: false` 是关入口，可以放在迁移之前也可以放在之后，随时能改回来；从 `spec.versions` 移除是删版本，必须在迁移完成、`storedVersions` 只剩当前存储版本之后才能做。

下图把六步的状态变化画出来，重点看 `storedVersions` 的两处变化。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> S1: 只有 v1，storage=v1
    S1 --> S2: 部署 webhook + 加 v2 served
    S2 --> S3: storage 切到 v2
    note right of S3
        storedVersions = [v1, v2]
        存量对象仍是 v1，不会自动写回
    end note
    S3 --> S4: 迁移存量对象
    S4 --> S5: storedVersions = [v2]
    S5 --> S6: 控制器切到 v2 类型
    S6 --> S7: v1 标 deprecated
    S7 --> S8: v1 served=false
    S8 --> [*]: 从 versions 移除 v1
```

### 6.3 量化：延迟与存储的两个账

所有的数字都只是量级示意，用来说明账该怎么算，不是基准。

先说 webhook 延迟对 API 的影响。转换的工时可以按"对象数 × 单对象耗时"估算，而不是按请求数。如果单对象转换耗时 2 毫秒、webhook 内部串行处理，那么一次转换 5000 个对象的 LIST 至少需要 10 秒的转换工时（示例推算），与批次大小无关——批次只是减少了 HTTP 往返，不改变 CPU 总时间。apiserver 把这个时间加在请求路径上，于是这个 CRD 在非存储版本上的 LIST p99 从百毫秒级被推到十秒级。此时任何对客户端超时的乐观假设都不成立，控制器的 informer 会先超时、再重试、再超时。反过来说，如果转换做到 200 微秒一个，同样的 LIST 只要 1 秒，勉强可用。这就是为什么"webhook 必须快"不是风格建议，而是容量设计的前提。

再说 etcd 的存储放大。这里要纠正一个流传很广的误解：多版本本身不复制对象。etcd 里每个对象只有一份，按当时的存储版本序列化，`served` 有多少个版本都不影响这份数据的大小。真正的放大来自三处。第一处是迁移重写：把 N 个对象各写一次，etcd 的 MVCC 会保留新旧两个 revision，直到压缩把它们回收，所以迁移期间该前缀的数据量峰值接近翻倍。按 10 万个对象、单对象 4KB 估算，数据本体约 400MB，迁移峰值约 800MB（示例推算），再加上 WAL 与快照的开销。第二处是兼容双写：为了转换无损而在对象里同时保留两套字段（譬如同时有 `migConfig` 与 `mig.parts`），单对象体积按字段占比增加，二三十个百分点的膨胀是常见的（示例推算），具体倍数取决于冗余字段的规模。第三处是标注与注解：为了保留原始表示塞进去的 JSON 片段，如果写得不克制，也会稳定地占体积。

这三处的共同点是：放大来自**过渡期的冗余**，而不是"版本数量"。迁移完成、冗余字段清理之后，存储会回到单份。所以容量评估要按过渡窗口的峰值做，而不是按稳态做。

下表是几个真正可调的量，两向的代价差别很大，调之前要清楚自己在买什么。

| 可调量 | 调大的代价 | 调小的代价 | 建议判据 |
| :--- | :--- | :--- | :--- |
| 客户端 LIST 的 `limit` | 单次转换的对象变多，webhook 请求体逼近上限，超时风险集中 | 请求数变多，总体延迟与 apiserver 压力上升 | 以单批转换能在 webhook 的 deadline 内完成为准 |
| webhook 内部并发上限 | 单个大 LIST 会吃满所有副本，其他 CRD 的转换排不上 | 请求排队，p99 抬升，重试进一步放大流量 | 以队列长度与 p99 的关系反推，不按 CPU 使用率调 |
| 手工迁移脚本的批大小 | etcd 写入峰值高，影响同集群其他写入，压缩压力集中 | 迁移窗口拉长，`storedVersions` 长期处于双值状态 | 以 etcd 的写延迟与磁盘余量为准，宁可慢不要抖 |
| webhook 副本数 | 资源成本上升，但每个副本的排队概率下降 | 单副本故障直接等于全量读失败 | 至少两副本，且与控制器不在同一故障域 |

---

## 第 7 章 验证与测试

### 7.1 多版本该测什么

多版本的测试矩阵有一个通用的骨架：把"写入版本"与"读取版本"做成笛卡尔积，把"存储版本"作为第三个变量，再叠加"存量对象"这个时间维度。下面四类用例覆盖了绝大多数事故。

| 用例类别 | 具体做法 | 期望结果 | 失败意味着什么 |
| :--- | :--- | :--- | :--- |
| 交叉读写 | 用 v1 写、用 v2 读，再反过来 | 字段一一对应，无丢失 | 转换函数有方向没实现或映射错 |
| 往返一致 | v1 → v2 → v1，比较首尾对象 | 语义等价（允许列出的白名单差异） | 有损转换，会在写回时改数据 |
| 存量对象 | 切换 `storage` 后读旧对象 | 两个版本都能读，字段齐全 | 存储版本与 `storedVersions` 不一致 |
| 故障路径 | 把 webhook 副本数设为 0 | 明确的失败而不是脏数据 | 错误处理把失败当成功 |

第二类值得多说一句。**"往返一致"不是"字节相等"**，因为转换过程中允许出现格式规范化（比如字符串的空格、列表顺序、时间格式）。工程上的做法是维护一份显式的"容忍差异清单"，每一条都要写明为什么可以容忍；清单之外出现任何差异都算失败。这份清单的价值在于它会强迫你想清楚"到底哪些字段是有损的"，而有损字段是后面所有事故的源头。

第三类是版本切换测试，也是最容易被跳过的一类。做法是：先以 v1 存储若干对象，切 `storage` 到 v2，再验证这些对象在 v1 与 v2 两个视图下都可读、字段齐全、`storedVersions` 符合预期。这条用例能抓住的是"切换之前没有验证旧对象的可读性"；至于"忘记迁移就删版本"，它不会在这条用例里暴露，而是在 CRD 更新时被校验拒绝，表现为 apply 失败，所以两个断言要一起写。

第四类是把故障当功能测。把 webhook 的副本数缩到零，然后观察：`kubectl get` 是不是明确报错而不是返回空对象；控制器是不是停在缓存同步阶段而不是带着空缓存开始 reconcile；恢复 webhook 之后系统是不是自己回到正常。最后这一条尤其重要，因为"能自动恢复"是这类架构**唯一的兜底**。

### 7.2 envtest 能测到哪一层

`envtest` 起的是真实的 `kube-apiserver` 与 `etcd`，不跑 kubelet 与网络插件，所以它对 CRD 的行为是"真"的：schema 校验、裁剪、默认值、多版本、`storedVersions` 都会按真实逻辑工作。这意味着它能测的东西比很多人以为的多——切换 `storage` 之后存量对象的表现、`served: false` 之后请求的报错、`observedGeneration` 是否收敛，都可以在 envtest 里断言。

但转换 webhook 这一层需要额外的搭建。envtest 会加载 CRD 的 YAML，CRD 里的 `clientConfig` 如果指向一个不存在的东西，转换就会失败；它默认的 webhook 支持（`WebhookInstallOptions`）主要服务于准入 webhook 的证书注入，转换路径要自己安排：把 webhook server 起在测试进程里（controller-runtime 的 manager 自带 webhook server），监听一个本地端口，然后在 CRD 的 `clientConfig` 里用 `url` 指向 `127.0.0.1:<port>/convert` 并塞入测试用的 `caBundle`。这套搭建是可行的，成本在于证书与端口的管理，所以多数项目的分工是：转换函数用纯单元测试覆盖（含 fuzz 往返），envtest 覆盖控制器与 CRD 行为，完整链路放到 kind 上做 e2e。

单元测试这一层值得写细一点。转换函数是纯函数，输入输出都是对象，所以最适合用 fuzz 做往返验证：随机生成 v1 对象，转到 v2 再转回 v1，断言等价。Go 的 fuzz 与 `apiequality.Semantic.DeepEqual` 组合起来只需要几十行，能抓出的问题包括"某个嵌套字段忘了映射""列表顺序不稳定""零值与缺省值混淆"这三类最常见的手写 bug。

### 7.3 演练与观测

上线之前的演练清单可以很短，但每一项都要做。

把 webhook 的副本缩到零，观察三件事：控制器是否停止工作、报错信息是否可读、恢复副本之后是否自动回到正常。记录从故障注入到恢复的时间，这个数字就是这套架构的恢复预算；如果它不可接受，说明需要在架构上做隔离（比如让 webhook 与控制器分属不同的故障域，并且不把 webhook 的部署交给依赖它的那个控制器）。

故意提交一个转换会失败的对象（比如一个无法解析的 `migConfig` 字符串），确认失败是显式的、有 `message` 的、并且没有留下半转换的脏对象。

在 Grafana 上准备好三张图：转换请求的 QPS 与错误率、转换延迟分位、按 `version` 标签拆分的 `apiserver_request_total`。最后一张图是回答"还有谁在用 v1"的唯一可靠依据，比"发邮件问一下"可靠得多。

---

## 第 8 章 反例与边界

### 8.1 三个典型反例

| 反例 | 现象 | 根因 | 替代做法 |
| :--- | :--- | :--- | :--- |
| 直接改 `storage` 不部署 webhook | 切换后部分对象读到空字段，控制器按默认值重建了配置 | 存储里两版并存，`None` 只改 `apiVersion`，不做字段映射 | 先部署 webhook，再切 `storage`，并按第 6 章顺序推进 |
| webhook 自己也用同一 CRD | 一次发布后全站不可恢复，Pod 一直起不来 | 启动链路要读这个 CRD，读它需要 webhook，形成闭环 | webhook 的交付只用内置资源，启动链路上不出现自家 CR |
| 删字段不留弃用期 | 控制器看不到配置，把生产环境按默认值重切 | schema 删字段后裁剪在写回时生效，数据不可逆丢失 | 至少跨两个版本周期，先停读再删写入 |

三条反例的共同点是"**在测试环境看起来是对的**"。第一条在只有新对象的集群里完全正常，第二条在 webhook 与 CRD 同时新建的空集群里也正常，第三条在对象都是新建的、字段都齐全时同样正常。它们都要等"存量对象"或"故障恢复"这两个条件出现才显形，而这两个条件在生产环境里天天都在。

### 8.2 不足与争议

多版本这套机制不是没有争议，有三条值得摆出来。

第一条争议是"要不要允许多版本"。有一派观点认为 CRD 就该一个版本到底，靠只加字段演进，永远不删、不改结构；代价是 API 表面无限膨胀，字段越来越多、越来越难理解，而且旧字段的语义腐烂没人清理。另一派主张每一到两个大版本就换 group 重来，代价是迁移成本与生态碎片。笔者的判断取决于一个变量：这个 CRD 是不是对外承诺了兼容性。内部的、只被自家控制器使用的 CRD，只加字段往往够用；对外发布的、要给别人写 SDK 的 CRD，就必须有多版本。

第二条争议是可用性预算。把一个 CRD 的读可用性交给一个 Deployment，等于把一个 API 的可用性绑定在一组 Pod、一个 Service、一张证书上。有人主张用 `strategy: None` 加严格的形状纪律来规避这个依赖，这在只加字段的场景里确实可行；但一旦结构真的变了，`None` 给出的就是脏数据而不是失败，**脏数据比失败更难处理**。风险的选择题不是"要不要依赖"，而是"要一个显式的失败还是一个沉默的错误"。

第三条是转换该不该承担校验。文档明确说不要用转换失败来做校验，但工程上很难完全避免——解析不了的字符串、无法映射的枚举值，转换函数里总要有分支。折中的做法是把"解析失败"与"不合规"分开：解析失败返回 `Failed` 让请求失败（因为没有正确的表示可以产出），不合规则交给 schema 的 CEL 或准入 webhook 在更早的位置拒绝。两者的边界要在设计文档里写清楚，否则转换函数会慢慢长成一个隐形的校验器，而它的失败面是整个 CRD。

### 8.3 结语

CRD 的版本机制看起来是一组开关，实际上是一份成本的分配方案。`served` 决定谁能访问，`storage` 决定数据以什么形状躺着，`storedVersions` 记住历史，转换 webhook 在两者之间搬东西。四个部件里任何一个缺失，演进就会退化成"停机改结构"。

真正的难点不在配置，而在把"存量对象"当成一等公民。存量对象**不会出现在代码评审里**，不会有测试覆盖，也不会有告警；它只是安静地躺在 etcd 里，等着某一次写回把字段裁掉。所以第 6 章那六步顺序的价值不在步骤本身，而在于每一步只引入一种新的不确定性，并且在每一步都留了回退的路。

如果只能记住一句话：转换是把存量对象带过版本边界的唯一手段，而它同时把整个 CRD 的可用性绑在了一个外部服务上。这笔交易划不划算，取决于这个 CRD 值不值得为兼容性付出一个服务的运维成本——这个问题没有标准答案，只有因地制宜。

---

## 参考资料

1. Kubernetes 文档，Versions in CustomResourceDefinitions（多版本、转换策略、版本移除与 `storedVersions` 的权威描述）：<https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/>
2. Kubernetes 文档，Extend the Kubernetes API with CustomResourceDefinitions（schema、裁剪、默认值、多版本的关系）：<https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/>
3. Kubernetes 文档，Migrate Kubernetes Objects Using Storage Version Migration（`StorageVersionMigration` 与 CRD 存储版本迁移）：<https://kubernetes.io/docs/tasks/manage-kubernetes-objects/storage-version-migration/>
4. Kubernetes 文档，Storage Versions（存储版本的一般概念）：<https://kubernetes.io/docs/concepts/overview/working-with-objects/storage-version/>
5. Kubernetes 文档，Custom Resources（CRD 与自定义资源的概念边界）：<https://kubernetes.io/docs/concepts/extend-kubernetes/api-extension/custom-resources/>
6. Kubernetes API 参考，CustomResourceDefinition v1（`versions`、`conversion`、`deprecationWarning` 字段定义）：<https://kubernetes.io/docs/reference/generated/kubernetes-api/v1.31/#customresourcedefinition-v1-apiextensions-k8s-io>
7. Kubernetes 社区文档，API Changes（哪些改动必须开新版本、兼容性规则）：<https://github.com/kubernetes/community/blob/main/contributors/devel/sig-architecture/api_changes.md>
8. Kubernetes 社区文档，API Conventions（字段命名、默认值、必填的约定）：<https://github.com/kubernetes/community/blob/main/contributors/devel/sig-architecture/api-conventions.md>
9. apiextensions-apiserver 源码，`pkg/apis/apiextensions/v1/types.go`（`WebhookConversion` 与 `WebhookClientConfig` 字段注释）：<https://github.com/kubernetes/apiextensions-apiserver/blob/master/pkg/apis/apiextensions/v1/types.go>
10. controller-runtime 包文档，`pkg/conversion`（`Hub` 与 `Convertible` 接口）：<https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/conversion>
11. KubeBuilder 文档，Multiversion tutorial: conversion（多版本与 hub 类型的实践指南）：<https://book.kubebuilder.io/multiversion-tutorial/conversion>
12. Kubernetes 仓库，CRD conversion webhook 参考实现（`test/images/agnhost/crd-conversion-webhook`）：<https://github.com/kubernetes/kubernetes/tree/master/test/images/agnhost/crd-conversion-webhook>

---

> [!note] 思考题
> 1. 如果版本优先级自动把 GA 版本变成 kubectl 的默认版本，那么"加 v2"这个动作是否应该被拆成"先加 beta、再加 GA"两步，以争取观察期？
> 2. 有人认为"只加字段、永不删"是唯一安全的演进方式。当字段积累到几十个、语义开始互相矛盾时，这个策略的边界在哪里？
> 3. 把 CRD 的读可用性绑在转换 webhook 上，与把可用性绑在 apiserver 自身相比，多出来的是哪一种风险？你会用什么方式给它设预算？
> 4. 有损转换造成的 `generation` 抖动最终表现为控制器空转。除了修转换函数，还有哪些结构性的手段可以收敛它？
> 5. 换 group 等于新 API，无法靠 webhook 平滑。如果业务要求零停机迁移，你会把迁移器设计成一个控制器还是一段一次性脚本，判据是什么？
> 6. 如果集群里已经存在"版本无法安全删除"的状态（`storedVersions` 长期残留旧版本），你会按什么顺序排查并收敛？
