---
title: "从零写一个 GPU Operator——案例贯通"
date: 2026-12-01
tags: [Kubernetes, 云原生, GPU, 容器]
keywords: [GPUNodeProfile, GPUNodeReport, Reconcile 七步, ObservedGeneration, Condition, finalizer, Cache 收窄, 字段索引, envtest, MIG, Leader Election]
aliases: []
---

# 06 从零写一个 GPU Operator——案例贯通

**摘要：**

假设不打算用现成 GPU Operator，而是为自建集群写一个只管一件事的控制器：让节点上的 GPU 按策略完成配置、把结果上报成可查询的状态、在节点变化时重新收敛。难度不在调和循环——脚手架四十几行就能跑通——而在十几个设计判断上：CR 放哪一级，状态放 spec 还是 status，用 Condition 还是 Phase，要不要写 ObservedGeneration，要不要开多版本，Cache 收窄到哪一步，期望状态在哪里算，清理怎么做到重复执行不出错。本文把这些判断串成可交付的案例：先定义 `GPUNodeProfile` 与 `GPUNodeReport` 的意图与边界，给出五个 API 决策点各自的选择与代价；再搭控制器骨架，说明为什么 Node 的缓存只能靠标签收窄、索引建在哪个对象上；然后给出 Reconcile 的七步骨架与每一步的理由，重头论证第 4 步为什么必须是纯函数；接着落地四个 Condition 与 Reason、finalizer 的三笔外部账、三类测试的分工、五个指标与两个告警；最后列出这个案例离生产还差哪七项的清单。

> [!info] 本篇的边界
> 现成的 NVIDIA GPU Operator 是怎么设计的、ClusterPolicy 的字段怎么用、驱动容器在内核升级后为什么会失效，属于交付侧的问题，见 [[03 集群交付——裸金属、驱动栈与 GPU Operator]]；Device Plugin 与 MIG 的隔离强度、切分的代价，见 [[04 GPU 调度——Device Plugin、MIG 与共享方案]]。本篇不介绍 GPU Operator，而是把"自己写一个类似的编排器"当作载体，走一遍前五篇的工程细节：Cache 与 Client 见 [[01 controller-runtime 深入——Manager、Cache 与 Client]]，幂等与条件见 [[02 Reconcile 的幂等设计——状态机、条件与终态]]，级联删除与回收见 [[03 Finalizer 与 OwnerReference——级联删除与资源回收]]，字段演进见 [[04 CRD 多版本与 Conversion Webhook]]，测试与指标见 [[05 Operator 的可观测性与测试——Metrics、Event、envtest 与 e2e]]。Operator 这种模式本身是什么、CRD 有哪些基础字段，见 [[12 CRD 与 Operator 模式：自定义控制器与扩展 K8s]]，这里不再重复。

---

## 第 1 章 先把案例收敛到能写完

### 1.1 一个不是从 NVIDIA 抄来的需求

自己写编排器的动机通常不体面，但很真实：集群里只有一种机型，驱动由系统镜像保证，唯一的变量是"这批卡要不要切成 MIG、切成什么几何"，而完整的 GPU Operator 会带来一整套 Dag 依赖、九个 DaemonSet 和一条很难跟外部系统对齐的升级状态机。你要的只是"把节点配成该有的样子，并且能看出哪台没配上"。

把这句话拆成可实现的语义，会得到三件事。检测：这台节点上有没有 GPU、几张、什么型号、支不支持 MIG、当前 MIG 模式是什么。配置：按某个策略把节点配成期望的形态，这个动作有副作用、可能耗时、可能需要先停掉 GPU 负载。上报：把"配好了没有、配成了什么、什么时候配的"变成 API 对象里的字段，让人能 `kubectl get` 到、让监控能采到、让调度器能依赖。

三件事里只有第二件是难的。检测由节点上的 agent 做，它跑在宿主机命名空间里，看得见设备；上报只要它会写对象；配置的难处不在"怎么改"——`nvidia-smi` 或 NVML 能做的事就那么几样——在于"什么时候允许改、改失败怎么办、有人手改了怎么发现"。

### 1.2 案例的两个对象与一条数据流

案例刻意收敛成两个自定义对象加一个内置对象。`GPUNodeProfile` 描述"某一类节点应该被配成什么样"，它是人写的意图，集群级，数量通常个位数。`GPUNodeReport` 是节点 agent 写的事实，与 Node 同名，集群级，数量等于 GPU 节点数。Node 本身既是输入（标签决定它属于哪个 Profile）也是输出（控制器往上写标签与注解，作为对外可见的收敛结果）。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    HUMAN[平台工程师] -->|kubectl apply| PROF["GPUNodeProfile<br/>期望：选哪些节点、配成什么样"]
    PROF -->|控制器读取| CTRL[gpuprep 控制器]
    NODE["Node<br/>标签决定归属"] -->|列出匹配节点| CTRL
    CTRL -->|"写 desired-config 注解<br/>写纳管标签"| NODE
    AGENT["节点 agent（DaemonSet）"] -->|读注解| NODE
    AGENT -->|改 MIG 几何| GPU["宿主机 GPU"]
    AGENT -->|写观测事实| REP["GPUNodeReport<br/>status：卡数、MIG 模式、已应用配置"]
    REP -->|控制器读取| CTRL
    CTRL -->|写聚合状态与条件| PROF
```

这条数据流的关键性质是**期望与观测分离**。控制器只写期望，从不直接改 GPU；agent 只写观测，从不决定策略。两边通过 Node 上的注解与 Report 上的 status 交换信息，中间没有 RPC，也没有共享内存，因此任何一方重启都不需要对方在线——这一点在案例里是刻意的，它让"期望状态计算"天然成为一个纯函数，第 4 章会用到。

不选"每个节点建一个 CR"是因为代价明确：一千台节点就是一千个对象，扩容要同步创建、下线要同步清理，而它们的 spec 全部一样、只由 Profile 决定，属于典型重复。把期望放在少数 Profile 上、事实放在与节点一一对应的 Report 上，对象数就与"人的意图数"和"机器数"各自对齐。

### 1.3 案例与真实产品的距离在哪里

需要提前说清楚，避免把案例当成简化版的 GPU Operator。真实产品要处理驱动版本矩阵、容器化驱动的内核模块编译、CDI 注入方式的迁移、validator 的四段校验、升级状态机与驱逐策略，这些在本文里一律不出现；案例只保留"节点级配置的收敛"这条主干。反过来，案例里有些真实产品反而没有显式处理的东西，譬如 finalizer 的三阶段清理与 ObservedGeneration 的短路判据。

## 第 2 章 API 设计：五个决策点与它们的代价

### 2.1 GPUNodeProfile 想说的一句话

一份 CR 应该能用一句自然语言说出来，说不出来就说明它承担了两个意图。本案例的一句话是：凡是带 `gpu.example.com/pool=training` 标签的节点，都应该是 MIG 单 profile `1g.10gb` 的形态，并且带上 `gpu.example.com/mig-profile=1g.10gb` 这个标签。

```yaml
apiVersion: gpu.example.com/v1alpha1
kind: GPUNodeProfile
metadata:
  name: training-a100
spec:
  # 归属靠标签，不靠机器名：节点扩容自动纳入，缩容自动移出
  nodeSelector:
    matchLabels:
      gpu.example.com/pool: training
  mig:
    mode: single          # off | single
    profile: 1g.10gb      # mode=single 时必填
  nodeLabels:
    gpu.example.com/mig-profile: 1g.10gb
  drain:
    enabled: true
    timeoutSeconds: 900
```

字段少是刻意的。每一个字段都带来三个成本：状态空间的一维、测试用例的倍增、以及未来改语义时的兼容负担。`drain` 之所以留下，是因为 MIG 重配在真实环境里必须先把 GPU 负载挪走——NVIDIA 自己的文档也写明 MIG Manager 在应用配置时会停掉节点上所有 GPU 负载、某些环境还需要重启节点——这个前提不能藏在 agent 里假装不存在。

### 2.2 决策一：owner 是集群还是命名空间

这是五个决策里改起来最贵的一个：它同时牵动 RBAC、可见性与清理语义。

判据不是"对象重要不重要"，而是**这个对象描述的东西属于谁**。命名空间是租户边界与配额边界的载体：`ResourceQuota` 只统计命名空间级对象，`LimitRange` 只作用于命名空间，`RoleBinding` 天然按命名空间切分，`ownerReference` 不允许跨命名空间指向。一个描述"这台机器的物理形态"的对象，如果挂在某个团队命名空间下，会立刻遇到三个问题：这台机器不属于这个团队；两个团队想引用同一台机器的配置时无法共享；命名空间被删除时这份配置跟着消失，而机器还在。

| 维度 | 集群级（本案例的选择） | 命名空间级 |
| :--- | :--- | :--- |
| 语义归属 | 基础设施，属于集群 | 应用或租户资源 |
| 谁能看见 | 有 cluster 级读权限的人 | 命名空间内成员 |
| RBAC 粒度 | 粗，通常要收得很紧 | 细，可按团队授予 |
| 配额与限制 | 不受 `ResourceQuota` 约束 | 受配额与 `LimitRange` 约束 |
| ownerReference | 可被集群级对象拥有，也可拥有集群级对象 | 不能跨命名空间 |
| 删除语义 | 与命名空间无关，需显式清理 | 随命名空间一起消失 |
| 同名冲突 | 全集群唯一，天然去重 | 不同命名空间可重名，可能描述同一台机器 |

代价要说清：选集群级，等于放弃命名空间级的权限隔离，任何能创建 `GPUNodeProfile` 的人都能影响一批节点，写权限必须收在平台团队；也等于放弃命名空间删除时的自动清理，Profile 删掉后节点上的残留只能靠 finalizer 处理。

如果场景换成"每个团队自己声明自己的推理池"，答案会翻转：`InferencePool` 这类对象按命名空间划分更合理，因为池的归属、配额、计费都跟着团队走，此时集群级的操作员对象只保留"节点池"这一层。判断的依据始终是"这个对象的生命周期跟着谁走"。

### 2.3 决策二：状态放 spec 还是 status

Kubernetes 的 API 约定把对象分成期望与观测两半：spec 是人（或其他控制器）写的意图，status 是控制器写的现状。这条约定在本案例里被推到两个对象上——Profile 的 spec 是意图、Profile 的 status 是聚合结论；Report 的 spec 是身份（节点名），Report 的 status 是 agent 观测到的事实。

把状态塞进 spec 的诱惑很具体：一个 `Update` 就能同时改意图和结论，不需要 status 子资源，也不需要额外的 RBAC。代价在三处显现：任何人 `kubectl apply` 完整 YAML 时会把 status 一起写回去，覆盖控制器的结论；没有子资源时，控制器与人的写要争同一个 `resourceVersion`，冲突率随对象活跃度上升；意图与结论混在一个字段集里，"spec 变了但还没处理"无法表达，只能靠时间戳猜。

本案例的划分是：Profile.spec 只由人写，Profile.status 只由控制器写，Report.status 只由 agent 写。三个写者各自的入口互不重叠，任何冲突都说明有第四个写者存在，这本身就是一个可观测信号。

### 2.4 决策三：Condition 还是 Phase

Phase 是一个字符串字段，表达"对象当前处在哪个阶段"；Condition 是一个数组，每个元素表达"某个维度上的一个布尔事实加原因"。两者的差别不是风格，而是能表达几个正交事实。

MIG 就绪这件事至少有两个互相独立的维度：配置是否已应用到硬件（`Configured`），以及应用之后 device plugin 是否把资源上报出来（`Ready`）。这两件事可以同时成立，也可以一个成立另一个不成立——MIG 几何改完了但插件还没重启，就是典型的 `Configured=True`、`Ready=False`。用 Phase 表达这种组合，只能枚举所有组合：`Configuring`、`Configured`、`Ready`、`ConfiguredButNotReported`……状态名会随维度数指数增长，而且每加一个维度就破坏一次向后兼容。

| 需求 | Phase 的表达力 | Condition 的表达力 |
| :--- | :--- | :--- |
| 单一推进阶段 | 直观，CLI 友好 | 需要额外聚合才能给出一个词 |
| 多维度正交状态 | 需要枚举组合 | 天然支持 |
| 长期演进 | 加一维就要加状态名 | 加一个 Condition 类型即可 |
| 排查定位 | 只知道阶段，不知道原因 | `Reason` 与 `Message` 直接给出原因 |
| 与生态工具对接 | 自定义语义，工具不认识 | `meta.SetStatusCondition` 与标准约定一致 |

结论是 Phase 留给"用一个词回答当前阶段"的场合，Condition 留给"解释为什么"的场合。案例只保留 Condition，另在 status 里放三个计数（匹配、就绪、降级），用计数承担"一眼看规模"的作用。这条取舍与 [[02 Reconcile 的幂等设计——状态机、条件与终态]] 对终态的定义一致：终态由条件的组合定义，而不是由一个阶段名定义。

### 2.5 决策四：要不要 ObservedGeneration

`metadata.generation` 只在 spec 变化时递增，控制器把处理过的 generation 写进 `status.observedGeneration`，就得到了一个廉价的判据："这份 spec 我处理过没有"。

不写它会发生什么，值得具体描述。每一轮 reconcile 都从头算一遍期望状态、都去比对一次现场，即使 spec 与现场都没变。在小集群上这只是浪费 CPU；在有大量节点事件的集群上，这是把"节点心跳"放大成"全量重算"的乘数。更糟的是可观测性：没有这个字段，外部无法区分"控制器已经确认了这份 spec"与"控制器还没看到这份 spec"，界面上只能显示最后一次结论，而这个结论属于哪个版本的 spec 无从判断。

写它的代价是需要在两个地方一致地维护：status 里的聚合字段，以及每个 Condition 里的 `ObservedGeneration`。后者常被漏掉，于是出现"整体结论已跟上新 spec，但某个 Condition 还停留在旧 spec 的解释"这种自相矛盾的状态。第 5 章的模板会把这个坑封住。

本案例还有一个额外的复杂性：节点事实变化不带 Profile 的 generation。agent 上报一次新的 Report，Profile 的 generation 一点没变，此时若只看 generation 就短路，会漏掉"spec 没变但现场变了"的事件。所以第 4 章的短路判据不是"generation 相等就返回"，而是"generation 相等且上一轮的结论仍然成立"。

### 2.6 决策五：起步就要不要多版本

kubebuilder 生成的 CRD 默认带 `v1alpha1`，很多人顺手就加上 `v1` 与 conversion webhook，理由是"以后总要改"。这个理由在案例里不成立：conversion webhook 是一个可用性单点，它挂掉时所有读写该 CRD 的请求都失败，而它带来的收益只在真正需要改变字段语义时才兑现。

判据可以写得很具体。当且仅当出现下面三种情况之一时，才值得引入第二个版本：要删除一个已被大量对象使用的字段；要改变一个字段的语义（同名不同义，这是最危险的）；要改变 status 的结构使得旧客户端无法解释。仅仅是"加字段"，同一版本内加即可；仅仅是"改注释"，不需要新版本。

案例只保留 `v1alpha1`，并使用 `apiextensions.k8s.io/v1` 的结构化 schema（该版本下 `preserveUnknownFields` 只能为 false），这样至少保证"加字段"这条路走得通。升级到 `v1` 的时机与 webhook 的代价见 [[04 CRD 多版本与 Conversion Webhook]]，这里只立一条规矩：多版本解决的是**不破坏存量对象**，变更本来就不破坏时引入它，等于给自己增加一个故障点。

### 2.7 一份 CR 与一份 Report 的完整样子

两个对象的骨架如下。Report 的 spec 里只有 `nodeName`，这不只是为了查询方便，也让对象名与节点名同构——一对一的映射写在数据模型里，比写在代码的约定里可靠。

```yaml
apiVersion: gpu.example.com/v1alpha1
kind: GPUNodeReport
metadata:
  name: node-17          # 与 Node 同名，一对一，不需要再查一次
spec:
  nodeName: node-17
status:
  observedAt: "2026-12-01T10:12:31Z"
  gpu:
    count: 8
    product: NVIDIA-H100-80GB-HBM3
    migCapable: true
    migMode: single
    migProfile: 1g.10gb
  agent:
    appliedConfigHash: "9f2c1a"   # 已应用的期望配置指纹，不是 spec 的 generation
  conditions:
    - type: ReportFresh
      status: "True"
      reason: HeartbeatWithinTTL
      lastTransitionTime: "2026-12-01T10:12:31Z"
```

`appliedConfigHash` 是本案例里一个容易被忽略但很要紧的字段。控制器的期望配置是由 Profile.spec 与节点事实算出来的，它的"版本"不是任何对象的 generation，而是内容本身的指纹。agent 上报"我应用了哪个指纹"，控制器才能判断"我的期望是否已经被应用"，而不需要假设"agent 一定在几秒内完成"。

## 第 3 章 控制器骨架：Manager、watch 什么、怎么查

### 3.1 Manager 初始化里只改三个值

脚手架生成的 `main.go` 大部分可以不动，本案例只显式设置三处：Scheme、Cache、LeaderElection。其余交给默认值，理由在 [[01 controller-runtime 深入——Manager、Cache 与 Client]] 里已经拆过——默认值是为小集群与单副本准备的，改动之前要知道自己在改什么。

```go
mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
    Scheme: scheme,
    // 只有被显式纳管的节点才进缓存
    Cache: cache.Options{
        ByObject: map[client.Object]cache.ByObject{
            &corev1.Node{}: {
                Label: labels.SelectorFromSet(labels.Set{labelManaged: "true"}),
            },
        },
    },
    // 控制器是集群级单例，生产必须开选举；单副本跑的时候它退化成一个租约写入
    LeaderElection:   true,
    LeaderElectionID: "gpuprep.gpu.example.com",
})
if err != nil {
    return err
}
```

`LeaderElectionID` 必须与其他 Operator 不同名，它对应一个 `coordination.k8s.io/v1` 的 Lease；重名会让两个不相关的控制器互相抢租约，两边都周期性重启。这个错误的现场很有欺骗性：Pod 起来了，进程没退出，但一次 reconcile 都没执行。

### 3.2 只 watch 带标签的 Node

Node 是集群里更新最频繁的对象之一，kubelet 按自己的节奏刷新它的 status，每次刷新都会产生一次 watch 事件。如果控制器的缓存里装着全集群的 Node，那么不仅内存要按节点数付费，事件队列也要按"节点数 × 事件频率"付费，而其中绝大多数事件与 GPU 配置毫无关系。

收窄的手段只有一个：**标签选择器**。不能指望字段选择器，因为 Node 的服务端字段选择器只覆盖少数内置字段（例如 `spec.unschedulable`），既不支持 `status.conditions`，也不支持按注解或自定义字段过滤。标签必须有明确的所有者：本案例约定 `gpu.example.com/managed=true` 由平台团队在纳管时打上，任何自动化都不自动给节点打这个标签——这条约定把"哪些节点归我管"变成人的显式决定，而不是探测结果。

```go
// 只缓存纳管节点：既省内存，也把「未纳管节点」的 NotFound 变成一种正常路径
Cache: cache.Options{
    ByObject: map[client.Object]cache.ByObject{
        &corev1.Node{}: {
            Label: labels.SelectorFromSet(labels.Set{"gpu.example.com/managed": "true"}),
        },
    },
},
```

### 3.3 收窄的四个连带后果

第一，`Get` 一个未纳管节点返回 `NotFound`，而不是返回一个"不符合选择器的对象"。第 4 章第 1 步的错误处理必须能区分"对象真的没了"与"对象不在我的视野里"，否则一条普通的标签变更事件会让控制器误判为删除。

第二，缓存是进程级共享的。同一个 Manager 下如果还有别的控制器需要 Node 全集（譬如一个统计节点容量的控制器），收窄会把它一起废掉。这个决定必须放在 Manager 的装配处统一评审，而不是在某个控制器的文件里悄悄改。

第三，`List` 结果的完整性依赖选择器。任何"清单类"的逻辑——例如"集群里还有多少台未纳管的 GPU 节点"——都不能用这个缓存算，必须用 `APIReader` 直读，代价是每次一个真实请求。

第四，周期同步（`SyncPeriod` 默认 10 小时，带 10% 抖动，以对应版本文档为准）会把缓存对象全量重放一遍，用来兜住漏掉的事件。收窄之后兜底只覆盖纳管节点，这正是想要的：没纳管的节点本来不该被调和。

### 3.4 watch 四个对象的分工

案例里控制器需要感知四类变化，各自的用途与映射方式不同。映射指的是"这个对象变了，该把哪个 CR 的 key 放进队列"。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    E1["GPUNodeProfile 变更"] -->|"自身 key"| Q["工作队列<br/>key 是 Profile 名"]
    E2["Node 变更<br/>只含纳管节点"] -->|"标签匹配 P 个 Profile"| Q
    E3["GPUNodeReport 变更"] -->|"spec.nodeName → Node → 命中的 Profile"| Q
    E4["ConfigMap 变更<br/>本案例不采用"] -.->|"引用它的 Profile"| Q
    Q --> W["Reconcile<br/>每轮只取一个 key"]
```

| 对象 | 为什么 watch | 事件到请求的映射 | 不用它行不行 |
| :--- | :--- | :--- | :--- |
| `GPUNodeProfile` | 主资源，spec 变化要重新收敛 | 一对一，自身 key | 不行，主资源 |
| `Node` | 节点新增、标签变化、被删除 | 标签匹配到的所有 Profile，可能 0 个或多个 | 不行，节点的存在本身就是输入 |
| `GPUNodeReport` | agent 上报了新事实 | 经 `spec.nodeName` 找到节点，再找命中的 Profile | 不行，否则只能靠轮询 |
| `ConfigMap`（agent 配置模板） | 模板内容变更要重算期望 | 引用它的所有 Profile | 行，但每次改模板都要手动触发一次 |

第四行的取舍值得说明。把 agent 的配置模板放在 ConfigMap 里，换来的是"改模板不用重新发版"，付出的是"多一个对象要 watch、多一处版本要管"。案例选择不用 ConfigMap，把模板的生成逻辑放进纯函数——因为模板只有十几行，且必须与 Profile 的字段严格对应，放在代码里反而更难写错。这条选择在第 9 章的缺口清单里会再出现一次。

### 3.5 Owns 与 Watches 的差别在哪里

`Owns` 与 `Watches` 都注册事件源，差别在"所有权"这个语义上。`Owns(&appsv1.DaemonSet{})` 声明"这些 DaemonSet 是我创建的"，框架据此做两件事：事件里的对象带 `ownerReference` 指向主资源时，它直接把事件对象上的 owner 翻成主资源的 key 入队，不查缓存也不 List，每个事件只做一次映射。`Watches` 不做所有权假设，必须自带映射函数。

```go
ctrl.NewControllerManagedBy(mgr).
    For(&gpuvi.GPUNodeProfile{}).
    // Report 不是控制器创建的，不能 Owns；但它与节点同名，
    // 所以映射函数只需读 spec.nodeName，不需要反查 ownerReference
    Watches(&gpuvi.GPUNodeReport{}, handler.EnqueueRequestsFromMapFunc(r.profilesForReport)).
    // Node 也不是我们创建的，同样不能 Owns
    Watches(&corev1.Node{}, handler.EnqueueRequestsFromMapFunc(r.profilesForNode),
        // 谓词只挂在这个事件源上：过滤 kubelet 的心跳刷写
        builder.WithPredicates(predicate.Funcs{UpdateFunc: r.labelChanged})).
    Complete(r)
```

这里有一个反直觉的地方：`Owns` 不是"watch 我拥有的对象"，而是"watch 这类对象并假设所有权关系"。对于 Report 这种与 Node 同名、由 agent 创建的对象，用 `Owns` 也能跑，但它的语义是错的——一旦未来有人给 Report 加上另一个 owner，`Owns` 会静默地不再入队，而 `Watches` 加显式映射函数不会。语义错的东西在正常路径上看不出问题，只在边界上出事，这是选择 `Watches` 的充分理由。

谓词用在这里是为了降噪：Node 的 status 由 kubelet 周期刷新，`generation` 不变但对象内容会变，每条事件都会触发一次映射，只放行标签真的变了的更新能把事件量压到与"配置变更"同阶。谓词必须挂在单个事件源上，用 `builder.WithPredicates` 而不是 `WithEventFilter`——后者对整个控制器的所有事件源生效，连 Profile 的 spec 更新与 Report 的上报都会被一起滤掉。也不能改用 `predicate.GenerationChangedPredicate`，Node 的 `generation` 只在 spec 变化时推进，标签变化不带 generation，用它会把关心的事件全部滤掉。

### 3.6 用索引把匹配成本压下来

案例里最频繁的一次查找是"这个节点的上报事实是什么"，也就是 Node 名 → Report。Report 的数量与节点数同阶，如果每次都 `List` 全量再线性过滤，处理 n 个节点的成本是 O(n²)。

索引建在 Report 上，键是 `spec.nodeName`，查询时用 `client.MatchingFields` 走缓存自带的二级索引：

```go
const reportNodeIndex = "spec.nodeName"

// 索引必须在控制器启动前注册，且只注册一次
if err := mgr.GetFieldIndexer().IndexField(ctx, &gpuvi.GPUNodeReport{}, reportNodeIndex,
    func(o client.Object) []string {
        rep := o.(*gpuvi.GPUNodeReport)
        if rep.Spec.NodeName == "" {
            // 返回 nil 表示这条对象不进索引，避免空键把一批对象聚在同一格
            return nil
        }
        return []string{rep.Spec.NodeName}
    }); err != nil {
    return err
}
```

反方向的查找——"这个节点命中哪些 Profile"——不需要建索引，但原因值得说清：Profile 的数量是个位数，逐个 `selector.Matches(node.Labels)` 是本地纯计算，成本可以忽略。真正需要索引的永远是"数量与节点同阶"的那一侧。

如果 Profile 数量涨到几十个、每次事件都要全量匹配，正确做法是把匹配关系落成索引：在节点上打一个"命中的 Profile 名"标签，再按这个标签给 Node 建字段索引，查询时一次等值查找即可。标签选择器本身表达不成等值索引，所以要先把它落成字段。这也是 `spec.nodeLabels` 允许增补标签的隐藏动机。

## 第 4 章 Reconcile 的七步

### 4.1 七步的骨架与各自的失败模式

七步不是流程仪式，每一步都对应一类特定的失败。把失败与步骤对上，才能在看日志时判断"卡在哪一步"。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S1["1 Get CR<br/>NotFound → 直接返回"] --> S2{"2 ObservedGeneration<br/>已处理且仍成立？"}
    S2 -->|是| S7["7 决定 Requeue"]
    S2 -->|否| S3{"3 deletionTimestamp<br/>非空？"}
    S3 -->|是| FIN["finalizer 清理<br/>不清完不删 finalizer"]
    FIN --> S7
    S3 -->|否| S4["4 计算期望状态<br/>纯函数"]
    S4 --> S5["5 对比期望与实际<br/>Patch 差异"]
    S5 --> S6["6 更新 status<br/>Conditions + observedGeneration"]
    S6 --> S7
    S7 --> R1["Done：不 requeue"]
    S7 --> R2["Retry：RequeueAfter 或返回 error"]
```

| 步骤 | 不做会怎样 | 典型失败现场 |
| :--- | :--- | :--- |
| 1 Get 与 NotFound | 删除后每轮都报 error，错误率虚高 | 日志刷 `not found`，指标里错误数涨 |
| 2 generation 短路 | 心跳事件放大成全量重算 | CPU 随节点数线性上涨 |
| 3 删除路径 | finalizer 永远不执行，CR 卡 Terminating | `kubectl delete` 挂住 |
| 4 纯函数 | 测试只能靠 fake 环境，重放会二次写 | 单测要搭一整套 client |
| 5 对比与 Patch | 整对象 `Update` 覆盖别人的字段 | 别人的标签被抹掉 |
| 6 status 与 conditions | 外部无法判断配置属于哪版 spec | 界面显示旧结论 |
| 7 requeue 决策 | 永久失败进入指数退避，污染错误率 | 队列里排着一堆注定失败的 key |

### 4.2 第一步：Get 与 NotFound

```go
var profile gpuvi.GPUNodeProfile
if err := r.Get(ctx, req.NamespacedName, &profile); err != nil {
    // NotFound 不是错误，是「这个对象已经不存在」这个事实的另一种写法
    return ctrl.Result{}, client.IgnoreNotFound(err)
}
orig := profile.DeepCopy()
```

`client.IgnoreNotFound` 把 `NotFound` 折成 `nil`，这一行的语义是"删掉的 CR 不该产生告警"。如果在这里返回 error，队列会按指数退避一直重试这个永远不可能成功的 key，期间错误率指标持续上涨，值班的人会收到一条"Operator 报错"的告警，而现场什么都没有发生。

`orig` 的拷贝必须放在这里、放在任何字段被修改之前。它是后面 status 补丁的基线：`client.MergeFrom(orig)` 算的是"从 orig 到现在改了什么"，如果基线取自修改之后的对象，补丁就是空的，写回成功但什么都没变，症状是"reconcile 一直说更新成功，条件却永远不动"。

### 4.3 第二步：ObservedGeneration 短路

短路条件必须同时满足三条，少一条都会引入错误。

```go
if profile.DeletionTimestamp.IsZero() &&
    profile.Status.ObservedGeneration == profile.Generation &&
    meta.IsStatusConditionTrue(profile.Status.Conditions, gpuvi.ConditionReady) {
    return ctrl.Result{}, nil
}
```

第一条是 `DeletionTimestamp` 为空。这条最容易被漏掉，后果却最严重：一个对象被删除时 spec 不会变，generation 与上一轮相同，如果上一轮结论是 `Ready=True`，短路成立，删除路径永远走不到，finalizer 永远不执行，CR 就卡在 Terminating。这个 bug 在无数 Operator 里重复出现过，修法就是在短路条件里显式排除删除中。

第二条是 generation 相等，理由在 2.5 节已经说过。

第三条是"上一轮的结论仍然成立"。这就是前面提到的那处额外复杂性：agent 上报新事实不带 Profile 的 generation，所以当一次 reconcile 是被 Report 事件触发时，条件二天然成立，只有条件三能拦住它。实现上，status 里要记下这一轮判断依据的输入指纹（Report 的 `appliedConfigHash` 与节点数量），短路时重新比对，不一致就继续往下走。这条判据的代价是多一次内存比对，收益是避免"现场变了但控制器按旧结论睡觉"。

### 4.4 第三步：deletionTimestamp 与清理路径

删除路径的全部逻辑只有一句：清理没做完，就不能删 finalizer。

```go
if !profile.DeletionTimestamp.IsZero() {
    if controllerutil.ContainsFinalizer(&profile, finalizerGPUPrep) {
        done, err := r.cleanup(ctx, &profile)
        if err != nil {
            // 清理失败要返回 error 让队列重试，但绝不能顺手把 finalizer 删掉
            return ctrl.Result{}, err
        }
        if !done {
            // 清理是个多阶段的异步过程：等 agent 回报，不能在这里阻塞
            return ctrl.Result{RequeueAfter: 10 * time.Second}, nil
        }
        if controllerutil.RemoveFinalizer(&profile, finalizerGPUPrep) {
            if err := r.Update(ctx, &profile); err != nil {
                return ctrl.Result{}, err
            }
        }
    }
    return ctrl.Result{}, nil
}
```

三个细节。其一，`done` 与 `err` 是两件事：`done=false, err=nil` 表示"还在进行，稍后再来"，`err!=nil` 表示"这一轮失败，退避重试"，混成一个返回值会把"清理慢"当成"清理错"。其二，`RemoveFinalizer` 返回 bool，只有真的删掉了才需要 `Update`，否则每轮都写一次对象，把 `resourceVersion` 打高。其三，`Update` 改不了 status——这一点在删除路径上恰好无害，但也提醒了 status 为什么要走子资源。

清理的具体三笔账见第 6 章。

### 4.5 第四步：期望状态必须是纯函数

这是七步里唯一一个"设计决定"而非"编码技巧"的步骤，值得单独论证。

期望状态函数的签名只有数据进、数据出：

```go
// ComputeDesired 不允许拿到 client、不允许读时钟、不允许写日志里的业务决策。
// 这三样一旦进来，这个函数就只能靠 fake 环境测，而不是靠一张表。
func ComputeDesired(p *gpuvi.GPUNodeProfile, nodes []corev1.Node,
    reports map[string]*gpuvi.GPUNodeReport) (DesiredState, error)
```

`DesiredState` 是纯数据：每个节点要写的标签、要写的注解、agent 要应用的配置、以及这个配置的指纹。它不描述"怎么改"，只描述"应该是什么"。

纯函数带来四件事，每一件都能对上生产里的具体问题。

**可单测**。一张表就能覆盖全部边界：节点没有 GPU、MIG 能力为假但 Profile 要求 MIG、Report 缺失、Report 过期、卡数与期望不符、注解已存在且内容相同（期望空变更）。这些用例在纯函数上各写十行，在有副作用的实现上每个都要搭一套 fake client 与假对象。

可重放。把历史上的 Profile、Node、Report 三份快照存下来，今天用新版本的函数跑一遍，得到的就是"如果当时用新逻辑会怎么配"。这条能力在排查"为什么三个月前这台机器被配成了这个几何"时价值极高，而它的前提是函数没有隐藏输入。

无副作用。计算到一半失败，不会留下半配置的节点。反过来，如果计算过程里夹了 `Patch`，那么失败重试时会二次写入，而二次写入的输入可能已经变了，于是出现"同一轮里前半段按旧输入、后半段按新输入"的撕裂状态。

它是幂等的前提。幂等的定义是"同样的输入重复执行得到同样的结果"，而"同样的输入"这句话只有期望状态是函数时才有意义——如果期望本身依赖外部可变状态，那么每轮期望都不同，"重复执行"就无从谈起。这条联系见 [[02 Reconcile 的幂等设计——状态机、条件与终态]]。

反例很具体：把计算写在 `apply` 函数里，边算边写。

```go
// 反例：计算与副作用交织
for _, n := range nodes {
    if p.Spec.MIG.Profile != "" && n.Labels[labelMIGConfig] != p.Spec.MIG.Profile {
        if err := r.Patch(ctx, &n, client.MergeFrom(base)); err != nil {   // 写在循环里
            return ctrl.Result{}, err                                      // 前面已写的节点留在半配置状态
        }
    }
}
```

这段代码在正常路径上能跑，在两种情况下出问题：中途失败后重试时，前面的节点被重复写一次（本轮无害，但如果写入的值依赖了可变的外部状态就有害）；以及单测无法覆盖"计算错了"这一类错误，因为计算与写入纠缠在一起，断言只能落在 API 对象上。

### 4.6 第五步：对比与 Patch

拿到 `DesiredState` 之后，动作变成"把每个节点的差异写上去"。三条纪律。

只写自己管的键。节点上有 kubelet、CNI、其他 Operator 写的标签，整对象 `Update` 会把它们一起覆盖成内存里的旧值。用 `Patch` 加 `client.MergeFrom`，或用服务端应用（Server-Side Apply）声明自己拥有的字段集，都能做到只写自己的键，区别在冲突处理：前者后写者胜，后者在冲突时报错。案例选 `Patch`，因为节点标签这个场景里后写者胜够用，而 SSA 要为每个字段集维护管理声明。

差异为空就不写。`Patch` 一个内容相同的对象仍然会推进 `resourceVersion`，触发一次 watch 事件，进而可能触发别人的 reconcile。所有 patch 前都要先比较。

一次失败就停。写第 i 个节点失败时不要继续写第 i+1 个，直接返回 error 让整轮重试。理由是"部分成功"会让下一轮的输入变成混合状态，而混合状态在条件聚合里很难解释。这一点与纯函数互补：计算保证每轮的期望一致，写入放弃部分成功，于是每一轮都是"从某个一致状态走向另一个一致状态"。

### 4.7 第六步：Status 与 Conditions

status 的写入有两个必须记住的点：走子资源、用 Patch。

```go
// 改的是内存里的 profile，不是从 API Server 读回来的副本
profile.Status.ObservedGeneration = profile.Generation
profile.Status.MatchedNodes = int32(len(nodes))
profile.Status.ReadyNodes = int32(ready)

// 只提交 status 的差异，且不会与别人改 spec 的写冲突
if err := r.Status().Patch(ctx, &profile, client.MergeFrom(orig)); err != nil {
    return ctrl.Result{}, err
}
```

为什么必须 Patch 而不是 `Update`：`Update` 提交整个对象，包括 spec。如果这一轮 reconcile 期间有人改了 spec，`Update` 会因为 `resourceVersion` 不匹配而失败（这是好的），但如果控制器读到的是缓存里的旧对象，失败会被误判成临时错误而反复重试。`Patch` 只提交变化的部分，元数据层面的冲突面小得多，而且天然不会把 spec 写回旧值。

`orig` 必须是第 1 步拷贝的那份。中间可能已经 `Update` 过一次对象（加 finalizer），`resourceVersion` 已经变了；只要 `orig` 仍指向最初的深拷贝，`MergeFrom` 算出来的就仍是"从最初到现在"的差异。

### 4.8 第七步：requeue 的三种结局

三种结局的判据不是"成功还是失败"，而是"重试有没有意义"。

| 结局 | 现场 | 返回什么 | 谁负责下一次 | 指标表现 |
| :--- | :--- | :--- | :--- | :--- |
| 收敛完成 | 期望已达成 | `ctrl.Result{}` | 事件驱动，等下一次变化 | `result=success` |
| 等外部状态 | agent 还没回报、清理还在进行 | `ctrl.Result{RequeueAfter: t}` | 定时器 | `result=requeue_after` |
| 可重试失败 | API 冲突、网络抖动 | 返回 `error` | 队列按指数退避 | `result=error`，错误数上涨 |
| 永久失败 | Profile 要求 MIG 但节点不支持 | `ctrl.Result{}` 加条件 | 等人改 spec | `result=success`，条件 `Degraded` |

第四行最容易写错：**永久失败却返回 error**。后果是：这个 key 会在队列里按指数退避反复重试，当前版本的默认退避从 5 毫秒起步、上限 1000 秒（具体以对应版本 controller-runtime 文档为准），于是队列里长期躺着几十个注定失败的 key，错误率指标永远降不下来，而真正需要告警的临时失败被淹没在噪声里。正确做法是把失败写进条件，返回成功，让人从 `Degraded` 上看到它。

`RequeueAfter` 的取值要按外部系统的响应时间来定，不能按"我觉得差不多"。本案例用 10 秒轮询 agent 回报，依据是 agent 的采集周期；如果 agent 的采集周期是 30 秒，用 10 秒轮询只是三倍浪费。参数的选择见第 8 章的代价表。

### 4.9 完整骨架

把七步串起来，去掉与主题无关的错误包装，骨架如下。

```go
const finalizerGPUPrep = "gpu.example.com/gpuprep-finalizer"

func (r *GPUNodeProfileReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    // 1
    var profile gpuvi.GPUNodeProfile
    if err := r.Get(ctx, req.NamespacedName, &profile); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }
    orig := profile.DeepCopy()

    // 2
    if profile.DeletionTimestamp.IsZero() &&
        profile.Status.ObservedGeneration == profile.Generation &&
        r.stillHolds(ctx, &profile) {
        return ctrl.Result{}, nil
    }

    // 3
    if !profile.DeletionTimestamp.IsZero() {
        return r.reconcileDelete(ctx, &profile)
    }
    if !controllerutil.ContainsFinalizer(&profile, finalizerGPUPrep) {
        controllerutil.AddFinalizer(&profile, finalizerGPUPrep)
        // Update 之后对象版本已变，交给下一轮更安全
        return ctrl.Result{}, r.Update(ctx, &profile)
    }

    // 4
    nodes, err := r.matchingNodes(ctx, &profile)
    if err != nil {
        return ctrl.Result{}, err
    }
    reports, err := r.reportsFor(ctx, nodes)
    if err != nil {
        return ctrl.Result{}, err
    }
    desired, err := gpuvi.ComputeDesired(&profile, nodes, reports)
    if err != nil {
        // 输入不合法是永久失败：写条件、不返回 error
        return r.writePermanent(ctx, &profile, orig, err)
    }

    // 5
    if err := r.applyDesired(ctx, desired); err != nil {
        return ctrl.Result{}, err
    }

    // 6
    ready, progressed := gpuvi.Aggregate(desired, reports)
    r.setConditions(&profile, ready, progressed)
    profile.Status.ObservedGeneration = profile.Generation
    if err := r.Status().Patch(ctx, &profile, client.MergeFrom(orig)); err != nil {
        return ctrl.Result{}, err
    }

    // 7
    if !ready {
        return ctrl.Result{RequeueAfter: r.PollInterval}, nil
    }
    return ctrl.Result{}, nil
}
```

第 6 步与第 7 步的顺序是先写 status 再决定 requeue："是否 ready"的输入就是刚算出的聚合结果，拆成两步是为了两者各自独立可测。

## 第 5 章 状态与条件

### 5.1 四个 Condition 与它们的 Reason

条件是给三拨人看的：写 CR 的平台工程师、值班的 SRE、以及做自动化的程序。三拨人需要的信息不同，所以每个条件都要有稳定的 `Reason` 枚举与一句能贴进工单的 `Message`。

| 条件 | 语义 | 状态为真说明 | 主要 Reason 枚举 |
| :--- | :--- | :--- | :--- |
| `Ready` | 该 Profile 匹配的节点是否全部达到期望形态 | 全部节点已配置且资源已上报 | `AllNodesReady`、`SomeNodesNotReady`、`AwaitingFirstReport` |
| `Configured` | agent 是否已应用当前期望配置 | 全部节点回报的 `appliedConfigHash` 与期望一致 | `Applied`、`PendingApply`、`HashMismatch` |
| `Progressing` | 是否正在推进中 | 有节点在应用配置、排水或等待重启 | `Draining`、`Applying`、`WaitingForAgent` |
| `Degraded` | 是否存在无法自动修复的问题 | 至少一个节点的事实与策略冲突 | `MIGIncapable`、`CardCountMismatch`、`NodeNotManaged`、`ProfileConflict` |

四个条件不是并列的四个布尔量，它们之间有推导关系：`Ready=True` 蕴含 `Configured=True` 且 `Degraded=False`；`Progressing=True` 蕴含 `Ready=False`。把这些约束写进文档而不是代码里，是因为实现上它们由同一个聚合函数一次算出来——条件的组合语义在第 5.3 节统一交代。

`Reason` 枚举必须稳定且有限。稳定的意思是"同一个原因永远用同一个字符串"，有限的意思是"不要出现 `ReasonError42` 这种把细节塞进枚举的写法"。细节属于 `Message`，它可以是自由文本，包括节点名与具体数值。

### 5.2 条件更新的模板

手写时间戳是这一节最常见的错误来源。规矩只有一条：**只有 Status 翻转才刷新时间戳**。做法是把构造 `metav1.Condition` 与刷新 `LastTransitionTime` 分开，后者交给标准库。

```go
// applied 为 true 表示这次调用真的改变了 conditions
func setCondition(conds *[]metav1.Condition, condType string, status metav1.ConditionStatus,
    reason, message string, generation int64) bool {

    return meta.SetStatusCondition(conds, metav1.Condition{
        Type:               condType,
        Status:             status,
        ObservedGeneration: generation,
        Reason:             reason,
        Message:            message,
        // LastTransitionTime 留空是刻意的，见下面的说明
    })
}
```

`meta.SetStatusCondition` 的行为值得完整交代，因为它直接决定了"什么时候会多一次对象写入"。该函数在条件不存在时追加一条并把 `LastTransitionTime` 设为当前时间；条件已存在时，只有当 `Status` 与旧值不同才刷新 `LastTransitionTime`，而 `Reason`、`Message`、`ObservedGeneration` 的变化只让返回值变成"已变更"，不动时间戳。这意味着"同一状态下消息措辞变了"不会被误记成一次状态翻转，而这正是 `LastTransitionTime` 的定义所要求的。

有两个坑与它相关。第一，不要在 `newCondition` 里自己填 `LastTransitionTime`——一旦填了非零值，函数会采用你给的时间，而不是"状态翻转的时刻"，手写的 `time.Now()` 会让每次调用都被记成一次翻转，监控上看到的"状态抖动"全是假的。第二，`SetStatusCondition` 返回的 changed 要真正用起来：它决定这一轮是否值得一次 `Status().Patch`，不用它就等于每轮都写一次 status。

### 5.3 四个条件的组合语义

四个条件理论上 16 种组合，合法的只有下面几种。把这几种写清楚，排查时就能从条件的组合反推现场。下面的状态机是同一件事的另一种写法：把条件的组合压成几个稳定状态，画的是节点从"未上报"走到"就绪"再被策略改动打回起点的路径。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> AwaitingReport: 首个 Report 未到
    AwaitingReport --> Applying: agent 读到 desired-config
    Applying --> Draining: 节点上还有 GPU 负载
    Applying --> Configuring: 无需排水，直接改几何
    Draining --> Configuring: 负载已让出
    Configuring --> Reporting: 几何已改，等插件重报资源
    Reporting --> Ready: allocatable 与实例数一致
    Applying --> Degraded: MIG 能力为假
    Configuring --> Degraded: 几何应用失败
    Reporting --> Degraded: 卡数长期不符
    Ready --> Applying: spec 变更
    Degraded --> Applying: 改 spec 或修硬件
    Ready --> [*]: Profile 删除，先清三笔账
```

| Ready | Configured | Progressing | Degraded | 含义 | 该看什么 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| True | True | False | False | 收敛完成 | 无需动作 |
| False | False | True | False | 首次配置进行中 | agent 日志、排水进度 |
| False | True | True | False | 配置已应用，等待资源上报 | device plugin 是否重启完成 |
| False | True | False | True | 配置已应用但事实不符 | Report 的卡数与实际卡数 |
| False | False | False | True | 无法自动修复，等人处理 | `Message` 里的具体冲突 |
| False | False | True | True | 非法组合 | 有第二条写路径在打架 |
| True | True | False | True | 非法组合 | 同上 |

最后两行在真实系统里出现过。`Ready=True` 与 `Degraded=True` 同时成立是语义矛盾：前者说"全部节点达到期望形态"，后者说"至少一个节点无法达到"，不可能同真。观测到这种组合，说明写条件的不是同一个聚合函数——典型原因是有人让 agent 直接改 Profile 的 status，或者另有一段脚本在写条件。要查的是 RBAC 与审计日志，而不是改条件。

`Progressing=True` 与 `Degraded=True` 的组合同理：正在推进与"永远推不动"互斥。

### 5.4 聚合状态放在哪里

Profile 的 status 只放三个计数与四个条件，节点级细节全在 Report 里，代价是 `kubectl describe` 看不到"哪台卡住了"。解法是在 `Message` 里写一句摘要（"3/12 节点未就绪：node-04 MIGIncapable，node-07 AwaitingFirstReport"）并设长度上限；不要在 status 里放节点列表，status 整体替换，列表越大写入越贵、冲突面越大。**聚合在少、细节在多**这个分工与 Deployment 只报副本数、细节留给 ReplicaSet 与 Pod 是同一个思路。

## 第 6 章 finalizer 清理外部副作用

### 6.1 这个案例欠下哪三笔外部账

finalizer 的存在是为了给"删除"这件事加一个钩子，而钩子里必须做的事情只有一类：清理对象之外的东西。本案例欠三笔账。

第一笔是 MIG 几何。Profile 删掉后，节点上仍然是 `1g.10gb` 的切分，如果不恢复，这些节点就变成"没人管的、按已删策略运行的"机器。恢复的目标态是 NVIDIA MIG Manager 使用的默认标签值 `all-disabled`，而不是一个中性值。

第二笔是节点上的纳管标记。控制器写上去的 `gpu.example.com/managed`、`gpu.example.com/profile`、以及期望配置注解，都要撤掉。撤掉之后节点重新变成"未纳管"，缓存收窄选择器会把它移出视野，这正是期望的结果。

第三笔是 agent 的配置。agent 是 DaemonSet，靠节点标签决定是否要工作；撤掉纳管标签后 agent 应当停止管理该节点，并且把它最后一次应用的配置状态清空——否则下一份 Profile 命中这台机器时，agent 会以为"我已经配好了"，而实际上配置属于上一份策略。

### 6.2 清理幂等的做法

清理必须能在"什么都没做"的情况下成功返回，而且第二次执行与第一次等价。三条具体做法。

**先查存在性，不存在即成功**。删除一个不存在的键、把已经是目标值的字段改成目标值、对一个已恢复默认的节点再恢复一次，都是成功。这条原则在 Kubernetes API 上天然成立（`Patch` 删除不存在的键不报错），但在外部系统上不一定：有些 HTTP 接口对不存在的资源返回 404，此时要显式把 404 折成成功，而不是把 404 当成错误往上抛。

把"清理到哪一步"记在外部，不记在内存。清理是多阶段的：撤标签让 agent 停止处理、下发"恢复默认"、等 agent 回报几何已恢复、删注解与 finalizer。这四个阶段跨多轮 reconcile，进度不能存在进程内存里——控制器可能重启，也可能换 leader。进度存在节点自身的标签与注解上：`gpu.example.com/cleanup=pending|restoring|done`，每一阶段都从对象读进度，天然可重入。

重复执行不改变结果。第三阶段"等 agent 回报"在第二轮会再查一次 Report，如果已经恢复就往下走，没恢复就继续等。这里不要写"如果已经等过三次就放弃"这类基于内存计数的逻辑，因为计数在重启后丢失，行为会变得不可预测。要放弃就写进条件里，让人看到。

```go
// cleanup 需要处理多轮执行：它是幂等的，不依赖任何进程内状态
func (r *GPUNodeProfileReconciler) cleanup(ctx context.Context, p *gpuvi.GPUNodeProfile) (bool, error) {
    nodes, err := r.matchingNodes(ctx, p)
    if err != nil {
        return false, err
    }
    allDone := true
    for i := range nodes {
        n := &nodes[i]

        // 阶段一：摘掉纳管标签，让 agent 停止把它当作自己的管理对象
        if n.Labels[labelManaged] == "" {
            continue // 已摘，幂等
        }

        // 阶段二：下发恢复默认的期望；已经恢复过的不再下发
        if n.Annotations[annoDesired] != "" {
            if err := r.clearDesired(ctx, n); err != nil {
                return false, err
            }
            allDone = false
            continue
        }

        // 阶段三：确认 agent 已把几何恢复为默认，才允许删注解
        rep, err := r.reportFor(ctx, n.Name)
        if err != nil {
            return false, err
        }
        if rep != nil && rep.Status.GPU.MIGMode != "off" {
            allDone = false // 硬件还没恢复，下一轮再看
            continue
        }

        if err := r.releaseNode(ctx, n); err != nil {
            return false, err
        }
    }
    return allDone, nil
}
```

注意 `allDone` 的语义是"这一轮之后是否全部完成"，而不是"这一轮有没有做事"。把它写成"有没有做事"，会导致一轮里既完成了清理又返回 `false`，白等一轮。

### 6.3 清理顺序与卡住的三种情形

顺序必须是"先让 agent 停，再改硬件，最后删标记"。反过来做的后果很具体：先删标记，agent 失去期望来源，节点停在半配置状态，而控制器已经在删 finalizer，没有人再收尾。

三种卡住的情形值得单独列，因为它们对应三种处置。

agent 已经不在：DaemonSet 被删、节点被下线、镜像拉不下来。此时 Report 永远不会更新，第三阶段永远等不到。处置是加一条"节点 NotReady 超过阈值则视为已完成"，并把这个判断写进条件 `Message`——放弃等待是一个决定，必须留下痕迹。

MIG 恢复需要停业务，而节点上还有训练任务。NVIDIA 文档明确写 MIG 重配要求节点上没有 GPU 负载，某些环境还需要重启。此时清理会被排水阻塞，正确做法是让清理进入 `Progressing=True`、`Reason=Draining` 并告警，而不是在 finalizer 里干等。这也是本案例把 `drain` 放进 spec 的原因——排水策略是策略的一部分，不该由清理逻辑临时决定。

finalizer 被别的控制器抢先删掉。这种情况在多个 Operator 管同一类节点时出现。症状是 Profile 消失了但节点上还有残留，而下一次有人建同名 Profile 时，控制器会认为"这些标签已经在了，不需要改"，残留就被固化。处置只有一个：让配置的期望里包含"标记版本"，节点上的标记带指纹，指纹不符就重写。

### 6.4 与 OwnerReference 的分工

Profile 是集群级的，节点是集群级的，理论上可以让 Profile 成为节点的 owner——绝对不能这么做。`ownerReference` 的语义是"所有者被删除时，被拥有者也被删除"，如果 Profile 拥有 Node，删一个 Profile 就会删掉一批节点。这条错误的严重性足以单独列出来：任何"控制器管理的对象包含内置资源"的场景，都要先问一句"这个 ownerReference 是级联删除的意思吗"。

本案例的关系是**引用而不是拥有**：Profile 通过标签选择器引用节点，节点上的标记是派生物，删除 Profile 时靠 finalizer 撤销派生物。这套关系与 ownerReference 的三条规则（同命名空间、控制器唯一、垃圾回收依赖 owner 存在）完全不同，详见 [[03 Finalizer 与 OwnerReference——级联删除与资源回收]]。Report 则确实由 agent 创建，它的 owner 可以指向 Node，这样节点被删除时 Report 会被垃圾回收——这是 ownerReference 的正确用法：所有者与派生物的生存期真的绑在一起。

## 第 7 章 测试策略

### 7.1 三类测试各管一段

Operator 的测试容易滑向两个极端：只写单测，于是永远不知道 API Server 会不会拒绝你的 Patch；或者只写 e2e，于是每次改一行逻辑要等十分钟。正确的分工是按"依赖了什么"切。

| 层级 | 依赖什么 | 单例耗时量级 | 应该覆盖 | 不应该覆盖 |
| :--- | :--- | :--- | :--- | :--- |
| 纯函数单测 | 无 | 微秒 | 期望状态计算的全部边界、条件聚合、Reason 选择 | API 交互、序列化 |
| envtest | 真 apiserver + etcd | 秒 | finalizer 生命周期、status 子资源写入、Patch 不覆盖他人字段、删除路径 | 真实硬件、kubelet、调度器 |
| e2e | 真集群 + 真 GPU | 分钟 | MIG 几何真的改变、agent 与控制器协同、重启后重建 | 逻辑分支（成本太高） |

三层的比例大致是多、少、极少，这个比例不是审美而是成本结构：纯函数一条用例十行，envtest 要先起环境，e2e 要先约机器。

### 7.2 纯函数怎么切

切的依据是"这个函数的正确性是否只依赖入参"。本案例有两个这样的函数：`ComputeDesired` 与 `Aggregate`。前者把"Profile + 节点列表 + Report 映射"变成"每个节点该有的标签、注解、agent 配置与指纹"，后者把期望与观测变成四个条件的取值与 Reason。

表驱动测试的结构本身很朴素，值得说的是用例怎么挑。挑用例的原则是"每个分支至少一条，每个非法输入至少一条，每个真实事故至少一条"。

```go
func TestComputeDesired(t *testing.T) {
    cases := []struct {
        name    string
        profile *gpuvi.GPUNodeProfile
        nodes   []corev1.Node
        reports map[string]*gpuvi.GPUNodeReport
        want    gpuvi.DesiredState
        wantErr string   // 非空表示期望返回这个 Reason
    }{
        {
            // 节点没有 GPU 标签：不该被纳管，期望值为空而不是报错
            name: "node-without-gpu-label-is-skipped",
        },
        {
            // Profile 要求 MIG，但节点 MIG 能力为假：永久失败，Reason=MIGIncapable
            name:    "mig-incapable-node-yields-degraded",
            wantErr: "MIGIncapable",
        },
        {
            // Report 缺失：期望里仍然要下发配置，聚合时标记 AwaitingFirstReport
            name: "missing-report-still-produces-desired",
        },
        {
            // 注解已存在且内容相同：期望指纹一致，apply 阶段不应产生写入
            name: "idempotent-when-annotation-matches",
        },
    }
    // ...
}
```

第四类用例是全篇最值得写的一条：它断言的不是"配置正确"，而是"重复执行不产生变更"。这类用例只有纯函数能廉价地写出来，因为它需要的输入是"已经收敛的现场"，而这个现场在有副作用的实现里很难构造。

### 7.3 envtest 里验什么

envtest 起的是真实的 `kube-apiserver` 与 `etcd`，没有 kubelet、没有 controller-manager、没有调度器。这个组合决定了它能验什么。

```go
testEnv := &envtest.Environment{
    CRDDirectoryPaths:     []string{filepath.Join("..", "config", "crd", "bases")},
    ErrorIfCRDPathMissing: true,
}
cfg, err := testEnv.Start()
```

它能验的：CRD 的 schema 是否接受了对象（OpenAPI 校验在 apiserver 侧执行，fake client 不执行）；status 子资源的写权限是否配好（没有子资源时 `Status().Patch` 会失败）；finalizer 的添加与移除；删除中的对象是否真的停在 Terminating；`Patch` 会不会覆盖别人写的字段。

最后一条要用一个专门的用例来验，因为它是最容易在 fake client 上"测过"而线上出错的点。做法是先用另一个 client 往节点上加一个无关标签，再让 reconciler 跑一轮，断言那个标签还在。

它不能验的：Controller 自动重试的行为（没有 controller-manager 的队列）；垃圾回收（没有 GC 控制器，ownerReference 不会真的级联删除）；kubelet 的行为（节点对象要手建，status 要手填）；调度与资源上报（没有调度器，也没有 device plugin）。不能验的这份清单比能验的清单更要紧，它划出了必须在 e2e 覆盖的部分。

**断言终态，不断言调用次数**。"reconciler 调了两次 Patch"这类断言极其脆弱，因为你随时可能优化掉一次写入；"最终 status 里 Ready=True 且 Reason=AllNodesReady"才是真正关心的性质。

### 7.4 e2e 只验跨不出 API Server 的那部分

e2e 的价值集中在"副作用跑到了 API Server 之外"的地方：MIG 几何是否真的改变（`nvidia-smi -L` 的输出从整卡变成几十个 MIG 实例，数量取决于卡型与 profile）、agent 重启后是否重新应用配置、节点重启后是否重建、删除 Profile 后几何是否恢复默认。

e2e 的用例要少，但每个都要有明确的清理步骤与超时。MIG 重配是重操作，一个没清理干净的 e2e 会让下一轮测试从一个奇怪的状态开始，随后失败的原因与真实缺陷无关——这种"测试互相污染"在 Operator 项目里非常常见，处置办法是每个用例开头先做一次"环境归零断言"。

真 GPU 资源紧张时，常见做法是用 kind 集群跑"无 GPU 的路径"，把真机测试留给发布前的冒烟。这个折中会让覆盖率出现一个空洞：MIG 相关的代码路径在 kind 上永远不执行。诚实的做法是在 CI 里把这个空洞显式记录成已知缺口，而不是假装覆盖了。

### 7.5 测试里最容易自欺的三处

第一处是用 fake client 代替 envtest。它对 status 子资源、`Patch` 语义、字段选择器的支持不完整，测出来的"通过"经常在真 apiserver 上失败；它适合测调用序列，不适合测 API 语义。

第二处是断言 `RequeueAfter` 的具体数值。这个数值是可调参数，断言它等于 10 秒只会让每次调参都要改测试。应该断言"需要 requeue"这个布尔性质，数值本身在配置里集中管理。

第三处是只测成功路径。finalizer 的清理逻辑几乎全部是失败路径：agent 不在、几何没恢复、节点 NotReady、Report 缺失。这些用例写起来麻烦，但它们是 finalizer 存在的唯一理由。

## 第 8 章 运维该盯的五个指标与两个告警

### 8.1 五个指标

控制器自带一批指标，不需要自己埋点就能用；真正要自己加的只有业务语义那几个。

| 指标 | 来源 | 异常时说明什么 | 处置方向 |
| :--- | :--- | :--- | :--- |
| `controller_runtime_reconcile_total{result}` | 自带 | error 占比上升说明有系统性失败 | 看日志里的 error 分类，区分 API 冲突与逻辑错误 |
| `controller_runtime_reconcile_time_seconds` | 自带 | 长尾变厚说明某轮 reconcile 在等外部 | 对比节点数是否增长、是否有阻塞调用 |
| `workqueue_depth` | 自带 | 持续增长说明消费速度跟不上事件 | 看事件是否被 predicate 过滤掉，或提高并发 |
| `workqueue_retries_total` | 自带 | 上涨说明有 key 在反复失败 | 结合 `result=error` 定位具体对象 |
| `gpuprep_nodes_not_ready{profile}` | 自定义 | 长期大于 0 说明有节点没收敛 | 看该 Profile 的 `Degraded` 与 `Message` |

自定义指标要带 `profile` 标签，但不要把 `node` 做成标签——节点数会随时变化，高基数标签会让时序库膨胀。节点级的细节应该通过事件的 `Message` 与 Report 对象查询，而不是指标。

Event 与 Lease 是两个不用额外搭建的观察面。Event 记"这一轮做了什么"（`Normal`）与"为什么没做成"（`Warning`），但必须限流，否则节点一多，Event 本身会成为 apiserver 的压力源。Leader 的持有者可以从 `coordination.k8s.io/v1` 的 Lease 对象的 `spec.holderIdentity` 读到，排查"为什么没有控制器在工作"时这是第一手证据。

### 8.2 两个必须的告警

第一个告警盯"控制器是否还在工作"，取错误率与队列积压的组合：`rate(controller_runtime_reconcile_errors_total[10m]) > 0` 持续 15 分钟，或 `workqueue_depth` 持续 30 分钟单调上升。前者说明每轮都在失败，后者说明事件进得来、出不去。两个信号要分开告警，处置完全不同：前者查逻辑与权限，后者查性能与并发。

第二个告警盯"终态是否达成"。表达式用自定义指标：`max_over_time(gpuprep_nodes_not_ready[30m]) > 0`，且该 Profile 的 `Ready=False` 已持续超过一个合理窗口。窗口取值取决于业务对节点可用的容忍度：训练池可以给到小时级，推理池要压到分钟级。

两个告警的关系是"内因与外因"：第一个是控制器自己的健康，第二个是它管理的对象是否达成终态。只有第一个告警，会漏掉"控制器活着但什么都做不成"；只有第二个告警，会漏掉"控制器已经死了但队列里还有残留对象"。

第三个容易想到的告警是 leader 失联，但它更适合放进集群级的基础设施告警，而不是由这个 Operator 自己产生——一个失联的控制器没有能力告警自己。

### 8.3 规模：Cache 内存与 Reconcile 频率的示例推算

以下全部是示例推算，只说明量级关系，不代表基准测试。

缓存内存取决于对象数与单对象大小。Node 带着 status 里的 conditions、images、volumes、addresses，序列化后通常在几十 KB 量级，一千台按每台 30 KB 估是 30 MB；Report 小得多，按每台 2 KB 估是 2 MB。这两项都不是控制器内存的主项，真正的大头通常是顺便缓存的 Pod，十万个按每个 5 KB 估就是 500 MB。结论很实用：收窄 Node 缓存是为了减少事件量，不是为了省那几十 MB。

**事件量才是规模的硬约束**。假设 kubelet 按 `--node-status-update-frequency` 的周期刷新 Node status（默认值以对应版本文档为准），每次刷新都产生一次 watch 事件，那么一千台纳管节点的 Node 事件量是"节点数 × 每秒刷新次数"这个量级，很容易到每秒几十到上百条。每条 Node 事件会经映射函数放大成"命中的 Profile 数"个 reconcile 请求；如果 Profile 是 5 个，放大倍数就是 5。于是每秒几百个 reconcile 请求进入队列，而默认的并发度是 `MaxConcurrentReconciles=1`，队列深度会稳步上涨。

三个可调参数各自的代价：

| 参数 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- |
| `Cache` 标签收窄范围 | 缓存节点变多，事件量与内存一起涨 | 缓存节点变少，未被纳管的节点在调和里变成 `NotFound`，需额外处理 |
| `MaxConcurrentReconciles` | 并发写冲突变多，Patch 冲突率上升，日志交错难读 | 队列积压，节点事件延迟处理 |
| `RequeueAfter` 轮询间隔 | 收敛变慢，"配置已下发但界面迟迟不变" | 空转变多，每轮多一次 List 与计算 |

这三者的组合存在一个可行区间：收窄到只缓存纳管节点、把并发从 1 提到几、把轮询间隔对齐 agent 的采集周期。超出区间的做法都有明确的坏处——例如靠调大并发去消化"每轮全量重算"的成本，等于用 CPU 换一个本可以用短路避免的问题。

### 8.4 三个反例

反例一：把期望状态计算写在有副作用的地方。现场是单测跑不起来，必须先起 fake client；有时还会出现"重试时同一节点被写两次，第二次写入了新输入算出的值"。根因是计算与写入共用一段流程，输入在流程中间发生了变化。修法是第 4.5 节的签名：函数只吃数据，只吐数据。

反例二：status 更新不写 `ObservedGeneration`。现场有两个：spec 刚改，界面立刻显示 `Ready=True`，而那个结论属于上一版 spec；控制器每轮全量重算，节点规模一上来 CPU 就满。根因是缺少"这份 spec 处理过没有"的判据。修法是在 status 顶层与每个 Condition 里都写 `ObservedGeneration`，并让短路条件检查它。

反例三：清理不幂等。现场是 `kubectl delete` 挂住，对象带着 `deletionTimestamp` 却不消失，日志里反复出现同一个错误。根因是清理逻辑把"要删的东西已经不存在"当成错误返回，于是 finalizer 永远删不掉。修法是 6.2 节的三条：先查存在性、进度存外部、重复执行不改结果。

三个反例的共同点是把"多轮执行"当成"一次执行"来写。Reconcile 的调用次数没有上限，任何依赖"这一轮一定从头开始"的假设都会在某个时刻失效。

## 第 9 章 这个案例离生产还差什么

### 9.1 单副本与重启窗口

案例开了 leader election，但只跑一个副本。实际含义是：控制器重启期间没有人在调和。对"配置节点"这类控制器，这个窗口通常可以接受，因为节点不会因为控制器不在而变坏；但它对两件事不友好——删除路径会停在半清理状态，以及节点事件会在重启后集中补处理（队列在内存里，重启即丢，缓存重新同步后按现有对象补一轮）。

生产要做的第一件事是把副本数提到 2 或 3，并确认三件事：leader 租约的时长与续约周期，它决定故障切换要多久；非 leader 副本是否也建缓存，controller-runtime 默认让所有副本都建，所以内存是副本数倍；滚动升级时 `maxUnavailable` 不要允许同时停两个。

### 9.2 事件风暴与分片

节点事件经映射放大后可以轻易超过单控制器的处理能力。案例的应对只有标签收窄与 predicate 过滤，生产还需要三招。

其一，按 Profile 分片，多个实例各管一部分 Profile（用 `LeaderElectionID` 加后缀区分），把放大倍数从"总 Profile 数"降到"本片数"。其二，把节点级的工作拆给第二个控制器：主控制器只写期望注解，第二个控制器以节点为 key 逐个收敛，每个节点事件只触发一个 key。其三，用 `WatchesMetadata` 只 watch 节点元数据，事件体积更小——代价是读不到 status，依赖 status 的逻辑必须直读。

### 9.3 与 device plugin 的顺序依赖

这是最容易被低估的一处。MIG 几何改变之后，device plugin 必须重启才能重新枚举设备并上报新数量的资源；而在它重启完成之前，节点上报的卡数还是旧的，调度器仍按旧资源分配。此时如果控制器认为"配置已完成、Ready=True"，就会有 Pod 被调度到一台资源数量已变但上报未更新的节点上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant C as gpuprep 控制器
    participant A as 节点 agent
    participant G as 宿主机 GPU
    participant P as device plugin
    participant K as kubelet
    participant S as 调度器
    C->>A: 下发 desired-config（1g.10gb）
    A->>G: 停 GPU 负载、应用 MIG 几何
    G-->>A: 几何已变
    A->>C: Report 回报 migMode=single
    Note over C: 若此时就置 Ready=True，<br/>资源数量仍是旧值
    P->>P: 重启后重新枚举设备
    P->>K: ListAndWatch 上报新设备列表
    K->>K: 更新 Node.status.allocatable
    S->>S: 感知到新的可分配数量
    C->>C: 只有看到 allocatable 变化才算真正就绪
```

正确的就绪判据**要跨两层**：agent 回报几何正确，且节点上 `nvidia.com/gpu`（或 MIG 对应的资源名）的可分配数量与期望的实例数一致。两者缺一不可，而第二个条件的读取受缓存收窄影响——缓存不含 Node 的 status 更新时（例如用了元数据 watch），必须直读一次。这个依赖在真实产品里表现为 validator 组件的存在，案例里收敛成一个条件判断。

这也是本案例故意留白的地方：它假设 device plugin 已经在跑，且会在一个合理的延迟内重启。生产里"谁负责重启插件"是一个策略问题，可能由 agent 做，也可能由另一个控制器做，无论如何控制器都必须能观察到"它重启完了"。

### 9.4 升级时的版本错位

三个组件版本的错位会同时存在：控制器的 CRD 版本、agent 的版本、以及节点上已经写下去的注解格式。

CRD 版本的问题由 API 设计解决，见 [[04 CRD 多版本与 Conversion Webhook]]，麻烦的是另外两个。控制器与 agent 之间用注解交换数据，注解格式是隐式契约，没有 schema 校验，升级先后会决定一段时间的兼容性：先升控制器，agent 可能收到不认识的字段；先升 agent，控制器可能收到不认识的字段，两边都应忽略而不是报错。这条规矩要写进代码，否则一次灰度就会把旧版本打挂。

节点上已写下去的注解是第三类。如果新版控制器改变了注解的语义（同名不同义，最危险的一类变化），旧注解会被新控制器按新语义解释，于是"看起来已经配好了"而实际不是。处置办法是给注解带版本前缀（`gpu.example.com/desired-config-v2`），让新旧格式并存一段时间，由控制器逐步迁移——这是"改名换字段"的通用手法，代价是一段时间内要同时维护两套读取逻辑。

### 9.5 缺口清单

把上面几节与前面各章的留白合起来，案例与生产之间的距离可以列成一张表。这张表是本篇最想留下的东西：它不描述"怎么做得更好"，只描述"差在哪里、差多少、补上的成本是什么"。

| 缺口 | 生产里的症状 | 补法 | 代价 |
| :--- | :--- | :--- | :--- |
| 只有单副本 | 重启窗口内无人推进 finalizer | 副本提到 2-3，配 PodDisruptionBudget | 内存按副本数增加 |
| 事件放大未处理 | 队列深度随节点数上涨 | 按 Profile 分片、拆分节点级控制器 | 架构复杂度上升 |
| 未观察 device plugin | 资源数量与 MIG 几何不一致 | 增加 allocatable 校验条件 | 需要直读节点 status |
| 清理依赖 agent 存活 | agent 不在时 finalizer 卡住 | 加节点 NotReady 超时放行 | 需要定义"放弃"的语义 |
| 注解契约无 schema | 升级期间格式错位 | 注解带版本前缀、双向忽略未知字段 | 一段时间的双读逻辑 |
| 无混沌演练 | 首次遇到故障靠临场发挥 | 造 MIG 失败、agent 崩溃、节点重启三类故障 | 需要可丢弃的测试节点 |
| 安全边界未收敛 | 控制器能改任意节点标签 | RBAC 收紧到特定资源与动作、准入校验 | 运维复杂度上升 |

还有一个不在表里但同样重要的缺口：案例没有处理"两个人同时想管同一批节点"的情况。两个 Profile 的选择器重叠时，本案例只是把 `ProfileConflict` 写进条件，并没有仲裁规则。生产里必须选一条：要么用准入 webhook 拒绝重叠的 Profile，要么定义优先级，要么让节点上的"命中的 Profile 名"标签成为唯一裁决者。三种做法都可行，唯一不可行的是"什么都不做、让最后写入者赢"——那会让节点的配置在两次调和之间来回摆动，而每一次摆动都伴随一次 MIG 重配，代价是节点上的训练任务被反复打断。

## 结语

这个案例真正教的不是"怎么写一个 GPU Operator"，而是"把意图、事实、副作用分开之后，控制循环就变成一件可以推理的事"。意图在少数几个 CR 的 spec 里，事实在与节点一一对应的 Report 里，副作用收敛到两个函数——一个只计算的纯函数、一个只写入的 apply——三段边界清晰，剩下的七个步骤各自对应一类失败模式。

代价也在边界上。分离意味着多一个对象、多一次写入、多一层聚合；纯函数意味着某些本可以在计算中顺手做的决定要挪到 apply 里；幂等清理意味着要把进度存到外部对象上。这些代价换来的是可测、可重放、可在多轮执行中保持正确，而这三件事恰好是"教学案例"与"生产 Operator"之间最容易被跳过、又最先在生产里反噬的部分。

从案例到生产的那张缺口清单，本质上是在问每一层边界要不要再加一层校验。加与不加没有统一答案，取决于节点规模、故障历史与团队能维护的复杂度；但至少应该知道每一处省略对应的现象是什么。

## 参考资料

1. controller-runtime 的 Cache 包文档，`ByObject`、`Label` 选择器与 `SyncPeriod` 语义：<https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/cache>
2. controller-runtime 的 Builder 文档，`For`、`Owns`、`Watches` 与事件谓词：<https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/builder>
3. controller-runtime 的 controllerutil 文档，`CreateOrUpdate`、finalizer 系列函数：<https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/controller/controllerutil>
4. controller-runtime 的 envtest 文档，`CRDDirectoryPaths` 与 `BinaryAssetsDirectory`：<https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/envtest>
5. apimachinery 的 meta 包文档，`SetStatusCondition` 与条件查询函数：<https://pkg.go.dev/k8s.io/apimachinery/pkg/api/meta>
6. controller-runtime 暴露的指标清单，包含 reconcile、workqueue 与 webhook 三组：<https://book.kubebuilder.io/reference/metrics-reference>
7. Kubernetes API 约定，spec 与 status 的划分、条件与 observedGeneration 的语义：<https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md>
8. Kubernetes 文档，Operator 模式的定位与适用场景：<https://kubernetes.io/docs/concepts/extend-kubernetes/operator/>
9. NVIDIA GPU Operator 文档，MIG 的标签、状态与重配前提（`nvidia.com/mig.config`、`nvidia.com/mig.config.state`）：<https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-operator-mig.html>
10. NVIDIA GPU Operator 文档，组件分工与 validator 的校验职责：<https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/overview.html>
11. Kubernetes Device Plugin 接口，`ListAndWatch` 与资源上报的时序：<https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/>
12. Node Feature Discovery 仓库，硬件探测与标准标签的来源：<https://github.com/kubernetes-sigs/node-feature-discovery>

---

> [!note] 思考题
> 1. 如果集群里有两个 Profile 的选择器指向同一批节点，仲裁应该放在准入层、调和层还是节点标签上，三种做法的运维代价分别落在谁身上？
> 2. 把"节点是否就绪"的判据从"agent 回报"扩展到"allocatable 数量一致"之后，控制器需要直读节点 status，这条直读会如何影响缓存的收窄策略？
> 3. 案例把"上一轮结论仍然成立"的判据压在输入指纹上，如果 agent 的上报延迟超过轮询间隔，这个判据会让 Ready 怎样抖动，该用什么办法把它稳住？
> 4. finalizer 清理里"节点 NotReady 超过阈值就放行"这条规则，是否会让一台真正需要人工介入的机器被静默放弃，怎么在放行的同时留下可追溯的证据？
> 5. 如果 agent 与控制器之间改用 CRD 而不是注解做契约，你会付出哪些新的版本管理成本，又换回了什么？