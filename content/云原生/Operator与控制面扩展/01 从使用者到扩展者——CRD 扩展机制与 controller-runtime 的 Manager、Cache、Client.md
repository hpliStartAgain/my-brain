---
title: "01 从使用者到扩展者——CRD 扩展机制与 controller-runtime 的 Manager、Cache、Client"
date: 2026-12-16
tags: [Kubernetes, 云原生, 控制器模式, API Server, 软件架构]
keywords: [CRD, Operator, controller-runtime, Manager, Cache, Client, APIReader, LeaderElection, ByObject, IndexField, StatusSubresource]
aliases: [CRD扩展机制与controller-runtime, Manager与Cache和Client深入]
---

# 01 从使用者到扩展者——CRD 扩展机制与 controller-runtime 的 Manager、Cache、Client

**摘要：**

当你掌握了 Pod、Deployment 以及 List-Watch 与 Informer 这套控制平面基础设施之后，很快就会撞上一道内置控制器跨不过去的边界：内置控制器只懂副本数、滚动更新与节点调度等通用编排，却读不懂数据库主从拓扑切换、消息队列分区再均衡或 GPU 节点池配额治理等特定领域的运维判断。本文沿着「范式跃迁 → CRD 零成本复用 API 平面 → Manager 生命周期编排与选主 → Cache 全量缓存 OOM 与三级收窄 → Client 读写分裂与乐观并发」这条因果主线，带你完成从 Kubernetes 使用者到控制平面扩展者的跨越。文章先辨析 Helm 一次性模板交付、Sidecar 代理与 CRD 控制器三层方案的视野边界，剖析 `apiextensions-apiserver` 如何让自定义资源零成本继承 RESTful API、Watch、OpenAPI Schema 裁剪、RBAC 与垃圾回收，并划定 CRD 与聚合 API 服务的取舍线；随后拆解 `controller-runtime` 脚手架背后最容易引爆线上故障的三组隐含默认行为——Manager 组件启停契约、`30s` 优雅退出碰撞与 Lease 选主参数，Cache 全集群全量缓存引发的内存账本、`ByObject`/`DefaultNamespaces`/`DefaultTransform` 三级收窄及字段索引边界，以及 Client 读缓存写直连造成的「读旧写冲突」、`APIReader` 与 `DisableFor` 绕过时机、`Patch` 策略与 `status` 子资源隔离。最后给出一套可直接用于生产评审的配置判据，帮助你在上线前一次性避开 OOM 崩溃、双写覆盖与并发冲突陷阱。

## 从使用者到扩展者：为什么我们需要把运维判断编进控制平面

今天我和你分享的主题是：Kubernetes 的 CRD 扩展机制，以及 `controller-runtime` 框架中 `Manager`、`Cache`、`Client` 三个核心抽象的真实工作边界。

在前面 [[云原生/Kubernetes核心原理与架构/08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列|08 List-Watch 与 Informer 架构]] 与 [[云原生/Kubernetes核心原理与架构/09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制|09 编排其实很简单]] 两篇文章中，我们已经把 Kubernetes 控制平面的核心构造摸清了：Pod 负责把紧密协作的容器打包成带「吊环」的最小调度单位，`Reflector`、`DeltaFIFO`、`Indexer` 和工作队列负责把集群变更实时投递到控制循环面前，而 `Deployment`、`StatefulSet` 这些内置控制器则依靠「观察—比较—行动」的持续调谐让实际状态向期望终态收敛。

不过，当你真正开始把数据库、分布式消息队列或者大规模 GPU 算力池往 Kubernetes 上搬迁时，很快就会撞上一堵内置控制器解决不了的墙。

拿一套生产级 MySQL 集群或者一个跨节点的 GPU 算力池来说，Kubernetes 内置的 `StatefulSet` 确实能替你按顺序拉起 `mysql-0` 和 `mysql-1`、为它们挂好持久卷、分配稳定的 DNS 域名，但它根本不知道谁是主库谁是从库，不知道主库失联之后应该先确认半同步复制位点再提升新主，也不知道怎样根据集群外设备管理服务的实时状态去回收和重分配物理显卡配额。

这并不是 Kubernetes 团队偷懒，而是由架构分工决定的：Kubernetes 本体只应该固化对任何应用都成立的通用编排知识，一旦把 MySQL、Kafka、Ceph 或私有 GPU 硬件的具体规则硬塞进 `kube-controller-manager`，整个上游内核就会迅速膨胀到无法维护。

在 Operator 模式出现之前，工程团队面对这类强绑定具体应用领域的运维需求，通常只有三种绕不过去的替代方案。

第一种做法是人工值班操作，每次主库挂掉或者节点需要切走 GPU 资源，都得由熟悉这套系统的资深工程师登录后台敲命令核对状态再做切换，不仅响应速度受限于人的反应时间，而且换一个人操作就可能漏掉某个前置检查。

第二种做法是把运维逻辑写成 Shell 或 Python 定时脚本，或者塞进 `Helm` Chart 的 `post-install` 安装钩子里。问题是脚本在跑完那一刻生命周期就结束了，它既没有常驻的 List-Watch 连接去实时感知集群里哪个 Pod 刚被驱逐，也无法在三个月后配置文件被人手工改歪时自动修回来；至于 `Helm`，它的本质永远是「把模板渲染成 YAML、提交给 API Server、然后退出」，模板一旦交出去，后续世界发生任何变化都跟 `Helm` 再无关系。

第三种做法是用 Ansible 或 SaltStack 之类的外部自动化工具去遥控集群，或者在业务 Pod 里塞一个 Sidecar 代理容器去感知本地状态。对于单 Pod 内部的状态监测（比如用 Patroni 代理监测本机 PostgreSQL 实例并通过外部共识存储选主），Sidecar 的视野深度确实够用；可一旦遇到需要统筹几十台服务器上的 `Node`、`Pod` 和外部云平台配额的全局决策，单个 Sidecar 看不到全集群拓扑，强行让每个副本各自判断只会引发脑裂。

正是在这样的背景下，CoreOS 团队的 Brandon Philips 在 2016 年正式提出了 Operator 模式：**Operator 的本质，就是把领域专家在具体事件发生时所做的持续判断，编码成一段运行在 Kubernetes 控制平面里的自主控制循环。**

为了让你在动手写第一行代码之前先建立清晰的架构图景，我把「Helm 一次性模板交付」与「CRD 加自定义控制器」的核心分工画成了下面这张对比图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    U1["运维人员执行 helm install"] --> H["Helm 渲染模板"]
    H -->|"一次性 POST / PATCH"| API1["API Server 创建基础对象"]
    API1 --> END1["任务结束，不再感知后续漂移"]

    U2["用户提交 GPUNodePool CR"] --> API2["API Server 持久化期望状态"]
    API2 -->|"List-Watch 增量唤醒"| OP["自定义控制器 Reconcile"]
    OP -->|"1. 读取集群与外部设备实况"| OBS["Pod / Node / 外部配额状态"]
    OBS -->|"2. 执行领域专家判断并修正偏差"| API2

    classDef trigger fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef proc fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef store fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef endnode fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class U1,U2 trigger
    class H,OP proc
    class API1,API2,OBS store
    class END1 endnode
```

图 1 一次性模板交付与基于 CRD 的持续协调控制器工作模式对比

从上图中不难看出，Helm 和 Operator 解决的根本不是同一类问题：前者解决的是「如何把一套固定拓扑的对象清单组装并下发出去」，而后者解决的是「对象提交之后，谁在无人值守的情况下持续盯着现场事实做决策」。

如果把判断归属说得更直白一点，写错一个一次性安装脚本最多只害那一次变更，写错一个常驻控制循环却会以代码的速度在集群里全年无休地反复执行。所以，在真正拍板为一个需求开发 Operator 之前，你必须先用四条正反判据守住选型底线：

- 只有当某类领域判断「反复发生、依据可从 API 或指标客观观测、存在多步前置顺序依赖、且动作支持中断后幂等重入」时，才值得引入 CRD 和自定义控制器；
- 如果需求只是把一组结构固定的无状态 `Deployment` 和 `Service` 批量创建出来，或者自定义资源里有超过八成的字段只是把下方 `StatefulSet` 模板原封不动抄了一遍、协调逻辑里没有任何基于运行期实况的分支决策，那它本质上只是穿了 CRD 外衣的 Helm Chart，退回 Helm 不仅更便宜，还能少维护一个常驻进程和一块需要长期版本化的 API 接口面。

为了把接下来所有抽象机制都落在同一个真实工程语境里，贯穿本专栏的样本对象我都将以一个 `GPUNodePool`（GPU 节点池）控制器为例来展开：用户通过提交 `GPUNodePool` 对象声明「需要在带特定硬件标签的节点池里分配多少张卡、使用什么型号与调度隔离策略」，控制器则要持续监听 `GPUNodePool` 本身、集群里的 `Node` 对象、带有特定占用标签的 `Pod`，还要和外部设备分配组件交互并定期对账。

这个样本里同时存在数万量级的海量内置对象（`Node`、`Pod`）、需要按条件过滤的局部缓存、外部副作用以及周期性对账需求，恰好能把从 CRD 到 `controller-runtime` 的每一处隐含边界全部照出来。

同时需要记住一条现实的代价账：往集群里安装一个 Operator 只需要一条 `kubectl apply`，但撤出来却往往很重——因为你向集群租借的并不只是多跑了一组 Pod，而是一整块扩展出来的 API 接口面以及这片 API 面上所有存量对象的 Schema 解释权。只要集群里还残留着没清理干净的自定义资源，它的 CRD 就不能轻易删掉，否则名下所有对象都会随 CRD 一起被级联抹除。

## CRD 如何让自定义资源零成本继承 Kubernetes 基础设施

想清楚了「为什么需要自己写控制器」，接下来面对的第一个技术难题就非常直接了：像 `Pod`、`Deployment` 这些内置资源，它们的 Golang 结构体、序列化编解码和 HTTP 路由都是硬编码在 `kube-apiserver` 二进制程序里的；如果我们想让集群认识一个全新的 `GPUNodePool` 对象，难道每次加新资源都得去修改 Kubernetes 上游源码、重新编译并重启整套控制平面吗？

显然不可能。Kubernetes 社区给出的答案，就是自 v1.7 引入、并在 v1.16 正式进入稳定版 `apiextensions.k8s.io/v1` 的 CRD（CustomResourceDefinition，自定义资源定义）。

如果把前面我们熟悉的控制器模式拆成两半，CRD 扮演的就是整个扩展体系里的「语法」角色，它负责向 API Server 宣告一种新资源长什么样、有哪些字段校验规则以及如何暴露访问路径；而后面要写的自定义控制器，则扮演负责具体运维行为的「语义」角色。

我们先来看一份真实可用的 `GPUNodePool` CRD YAML 定义片段，然后再扒开它提交进集群后到底发生了什么。

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: gpunodepools.compute.example.com
spec:
  group: compute.example.com
  names:
    kind: GPUNodePool
    listKind: GPUNodePoolList
    plural: gpunodepools
    singular: gpunodepool
    shortNames: ["gnp"]
  scope: Namespaced
  versions:
    - name: v1
      served: true
      storage: true
      subresources:
        status: {}
        scale:
          specReplicasPath: .spec.replicas
          statusReplicasPath: .status.availableGPUs
          labelSelectorPath: .status.labelSelector
      additionalPrinterColumns:
        - name: Model
          type: string
          jsonPath: .spec.gpuModel
        - name: Desired
          type: integer
          jsonPath: .spec.replicas
        - name: Available
          type: integer
          jsonPath: .status.availableGPUs
        - name: Ready
          type: string
          jsonPath: .status.conditions[?(@.type=="Ready")].status
        - name: Age
          type: date
          jsonPath: .metadata.creationTimestamp
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              required: ["gpuModel", "replicas"]
              properties:
                gpuModel:
                  type: string
                  enum: ["A100", "H100", "L40S"]
                replicas:
                  type: integer
                  minimum: 1
                  maximum: 512
                nodeSelector:
                  type: object
                  additionalProperties:
                    type: string
            status:
              type: object
              properties:
                observedGeneration:
                  type: integer
                availableGPUs:
                  type: integer
                labelSelector:
                  type: string
                conditions:
                  type: array
                  x-kubernetes-list-type: map
                  x-kubernetes-list-map-keys: ["type"]
                  items:
                    type: object
                    required: ["type", "status", "reason", "message", "lastTransitionTime"]
                    properties:
                      type: { type: string }
                      status: { type: string }
                      reason: { type: string }
                      message: { type: string }
                      lastTransitionTime: { type: string, format: date-time }
```

上面这段 YAML 看起来只是几十行静态声明，但当你敲下 `kubectl apply -f gpunodepool-crd.yaml` 把它交出去的那一瞬间，`kube-apiserver` 内部一个名叫 `apiextensions-apiserver` 的内置模块就会立刻接手，替你在运行时动态完成一整套控制面注册动作。

你可以把 `metadata.name` 的命名规则先记牢：在 `apiextensions.k8s.io/v1` 规范里，CRD 的名字必须严格等于 `<plural>.<group>`，比如这里的 `gpunodepools.compute.example.com`，否则服务端在创建阶段就会直接报错拒绝。

紧接着，`apiextensions-apiserver` 会对这段 `openAPIV3Schema` 做一次极其严格的「结构化校验（Structural Schema Check）」，确认树里的每一个节点都明确声明了 `type`（或者显式使用 `x-kubernetes-int-or-string`、`x-kubernetes-preserve-unknown-fields`），并且没有在同一层把 `properties` 和 `additionalProperties` 混用；只有通过了这关校验的 CRD 才会被允许写入存储，紧接着 API Server 就会动态挂载 `/apis/compute.example.com/v1/namespaces/<ns>/gpunodepools` 这条 RESTful 路径，并把该 CRD 写入服务端的 OpenAPI 发现文档。

从这一刻起，**仅仅靠一份 CRD 声明而无需编写任何服务端存储代码，自定义资源就零成本继承了 Kubernetes 控制面的全套核心基础设施。**

我们来实际提交一个 `GPUNodePool` 实例对象，并用 `kubectl` 验证一下刚才继承下来的这几项能力到底长什么样：

```bash
$ kubectl apply -f gpunodepool-crd.yaml
customresourcedefinition.apiextensions.k8s.io/gpunodepools.compute.example.com created

$ cat <<'EOF' | kubectl apply -f -
apiVersion: compute.example.com/v1
kind: GPUNodePool
metadata:
  name: train-pool-a
  namespace: gpu-workloads
spec:
  gpuModel: H100
  replicas: 16
EOF
gpunodepool.compute.example.com/train-pool-a created

$ kubectl get gnp -n gpu-workloads
NAME           MODEL   DESIRED   AVAILABLE   READY   AGE
train-pool-a   H100    16                            4s
```

可以看到，上面我们既没有写过一行 HTTP 路由代码，也没有安装过任何专属命令行插件，但 `kubectl get gnp` 已经能够准确识别短别名 `gnp`，并按照 `additionalPrinterColumns` 渲染出 `MODEL`、`DESIRED`、`AVAILABLE`、`READY` 和 `AGE` 五列运维视图。如果把 `priority: 0`（默认）和 `priority: 1` 配合使用，你还可以把关键状态留在常规终端输出里，把次要字段留到 `-o wide` 宽视图才展开，免去值班人员排查二十个池子要反复敲二十次 `kubectl describe` 的折腾。

顺着这个实验，我们再刻意在 YAML 里把 `replicas` 拼错成 `repicas`，或者把 `gpuModel` 填成不在枚举清单里的 `V100`，就能直观看到服务端 Structural Schema 到底是怎么保护控制器的：

```bash
$ kubectl apply -f bad-gnp.yaml
The GPUNodePool "train-pool-bad" is invalid:
* spec.replicas: Required value
* spec.gpuModel: Unsupported value: "V100": supported values: "A100", "H100", "L40S"
```

这段报错极其宝贵：原本会潜伏到控制器运行期才爆发的拼写错误与非法型号，在准入阶段就被直接挡在了 `422 Invalid` 门外；对于未声明在 `properties` 里但又不触发必填缺失的多余字段，`apiextensions-apiserver` 会自动执行裁剪（Pruning）把它们剥掉再存进 `etcd`，防止错误配置撑爆存储体积——除非你明确加上了 `x-kubernetes-preserve-unknown-fields: true` 开关去保留某段第三方原始结构，否则多余字段绝不会悄悄溜进数据库。

而在底层，你的自定义资源同时白拿了五样关键能力：

1. 标准 RESTful CRUD 与 `List-Watch` 协议：任何客户端都可以像操作 `Pod` 一样对 `gnp` 执行创建、更新、Server-Side Apply 合并，甚至直接通过 `Watch Cache` 建立带 `resourceVersion` 与 `BOOKMARK` 的增量长连接；
2. 基于 OpenAPI v3 Schema 的自动裁剪（Pruning）与校验：客户端写错字段名（比如把 `replicas` 拼成 `repicas`）会在准入阶段就被直接剪掉或拒绝，不会把脏数据放进 `etcd` 坑害控制器；配合 `x-kubernetes-list-type: map` 和 `x-kubernetes-list-map-keys: ["type"]` 声明后，连 `conditions` 数组都能支持按 `type` 键做 Server-Side Apply 细粒度合并；如果还有类似「当模型为 `H100` 时副本数不得低于 `8`」这类跨字段约束，Kubernetes 从 v1.25 引入、v1.29 转为 GA 的 CEL（Common Expression Language）表达式校验 `x-kubernetes-validations` 还能直接在 API Server 进程内求值拦截，避免为了简单校验规则去维护外部 Webhook；
3. 完整的 `RBAC` 权限治理：管理员可以通过 `Role` 或 `ClusterRole` 对 `compute.example.com` 组下的 `gpunodepools`、`gpunodepools/status`、`gpunodepools/scale` 分别授予精确到动词的读写权限；
4. 原生的 `kubectl` 文档化能力：敲一句 `kubectl explain gnp.spec` 就能直接基于 Schema 字段说明吐出结构化文档，无需额外维护脱节的手工说明页；
5. 开箱即用的 `OwnerReference` 级联垃圾回收与 `Finalizer` 保护机制，这一点我们会在本专栏第三篇专门拆解。

上面这段 YAML 中还有一处工程价值极大、却经常在初版 CRD 里被遗漏的声明，那就是 `subresources` 里的 `status: {}` 与 `scale`。

一旦打开了 `status: {}` 子资源，`GPUNodePool` 的写入接口就会分裂成两条相互独立的通道：用户提交期望配置走主资源路径 `PUT/PATCH .../gpunodepools/<name>`，而控制器回写状态则走专用路径 `PUT/PATCH .../gpunodepools/<name>/status`。

这个分离直接换来了三个不可替代的收益：第一，API Server 只在主资源 `spec` 发生变化时递增 `metadata.generation`，写 `/status` 端点绝不会改动 `generation`，从而保住了 `observedGeneration` 对账契约的纯净；第二，RBAC 可以只给控制器授予 `gpunodepools/status` 的修改权限（或在不需要改 `spec` 时收回主资源写权限），彻底杜绝控制器意外覆盖用户配置；第三，当业务修改 `spec` 的同时控制器恰巧在回写 `status`，未开启子资源时主资源写入会把整个 `status` 连带擦除或互相冲掉，开启子资源后主资源接口会直接忽略请求体里的 `status` 改动，`/status` 接口也会自动忽略请求体里的 `spec` 改动，两边各写各的互不干扰。

至于 `scale` 子资源，则是让 `GPUNodePool` 接入 `kubectl scale` 和 `HPA` 自动扩缩容的通行证。这里唯一容易写错的是 `statusReplicasPath`：它必须指向控制器实际观测到的可用数量（比如 `.status.availableGPUs`），如果图省事错写成期望副本路径，HPA 就会误以为副本数早已达标并反向把你的算力池不断缩容。

下面这张流程图把一份自定义资源从客户端发起请求、穿过 `apiextensions-apiserver` 管线到最终存入 `etcd` 并被下游复用的全过程串了起来，你可以把整个机制一次看清。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    CLI["用户或控制器客户端<br/>kubectl / client-go / controller-runtime"] -->|"RESTful CRUD / List-Watch"| APIS["kube-apiserver 聚合网关"]
    APIS -->|"匹配自定义 GVR"| EXT["apiextensions-apiserver<br/>内置 CRD 处理模块"]
    EXT -->|"1. OpenAPI v3 Schema 裁剪与 CEL 校验"| VAL["准入防线<br/>RBAC 与 Webhook 拦截"]
    VAL -->|"2. 路由分流：主资源 / /status / /scale"| ETCD[("etcd 键值存储<br/>单对象上限约 1.5 MiB")]
    ETCD -->|"3. 统一写入 Watch Cache"| INF["所有控制器的 Informer 与 GC"]

    classDef cli fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef check fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef store fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class CLI cli
    class APIS,EXT api
    class VAL check
    class ETCD,INF store
```

图 2 自定义资源通过 CRD 接入 apiextensions-apiserver 管线与集群基础设施的路径

如上图所示，正是因为 `apiextensions-apiserver` 把请求路由、Schema 裁剪、CEL 校验、`Watch Cache` 和 `etcd` 存储全部封装成了通用流水线，开发者才得以在零服务端代码的前提下直接把自己的领域模型挂进 Kubernetes。

不过，任何免费继承的能力都必然带着它的结构性边界，在把 CRD 推向大规模集群前，有三笔限制账必须提前认清楚：

第一，CRD 走的是通用存储实现，只提供标准的 CRUD 与 `Watch` 语义。你无法在 CRD 上像内置 `Pod` 那样追加 `/exec`、`/attach`、`/logs` 这类需要 HTTP 连接升级的流式自定义子资源，也无法把底层存储从 `etcd` 替换成外部的关系型数据库或时序数据库。

第二，单对象受制于 `etcd` 的 1.5 MiB 请求大小上限。千万不要把几百 KB 的监控仪表盘大 JSON、模型词表或完整配置文本直接内嵌进 CR 的 `spec` 字段，再加上 `managedFields` 体积膨胀，极易直接撞穿写入限制；正确做法是把大块配置文件放进独立的 `ConfigMap`，CR 里只保留引用名称。

第三，CRD 数量存在集群级 Discovery 税。集群里一旦累积了上百个 CRD，`kube-apiserver` 返回的 OpenAPI 与 API Discovery 文档体积会明显膨胀，`kubectl` 初次执行命令或 `kubectl api-resources` 拉取资源发现清单都会明显变慢。更现实的一条运维账是，删掉一个 CRD 会连带级联抹掉它名下的全部 CR 数据，因此 `customresourcedefinitions` 的 `delete` 权限必须严格收归平台管理员，普通业务账号只允许操作具体 CR 实例。

只有当你真正需要「非 `etcd` 存储」或者「流式子资源接口」（例如 `metrics-server` 实时汇总节点监控指标而不持久化到 `etcd`）时，才值得绕开 CRD 去开发独立的 Aggregated API Server（聚合 API 服务）并通过 `APIService` 接入聚合层；除此之外的绝大多数扩展需求，都应当优先选择 CRD——因为走聚合 API 意味着你要自己从零维护存储层、分页 `List`、带 `BOOKMARK` 的 `Watch`、TLS 证书与版本转换，长期运维代价高出不止一个数量级。关于多版本 Schema 裁剪、CEL 高级表达式与 `Conversion Webhook` 的详细用法，我们会在 [[云原生/Operator与控制面扩展/04 CRD 多版本演进——OpenAPI Schema、CEL 校验规则与 Conversion Webhook|04 CRD 多版本演进]] 中专题展开。

## Manager 的隐含契约：生命周期编排、优雅退出与 Leader 选举

理顺了 CRD 如何向集群注册新资源，接下来我们把视角拉回客户端代码：在 [[云原生/Kubernetes核心原理与架构/08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列|08 List-Watch 与 Informer 架构]] 里，我已经展示过如果直接拿底层 `client-go` 写一个控制器，光是组装 `SharedInformerFactory`、等待所有缓存同步、配置 `WorkQueue` 限速器、再把子资源事件通过 `OwnerReference` 映射回父对象，就要写上几百行极易出错的样板代码。

为了把开发者从这些重复的胶水代码里解放出来，Kubernetes SIG 推出了官方事实标准框架 `sigs.k8s.io/controller-runtime`（也就是 `kubebuilder` 与 `Operator SDK` 脚手架背后的引擎）。脚手架替你生成的 `main.go` 往往只有短短三四十行，看起来干净利落：

```go
func main() {
	mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
		Scheme: scheme,
	})
	if err != nil {
		os.Exit(1)
	}

	if err := (&GPUNodePoolReconciler{
		Client: mgr.GetClient(),
		Scheme: mgr.GetScheme(),
	}).SetupWithManager(mgr); err != nil {
		os.Exit(1)
	}

	if err := mgr.Start(ctrl.SetupSignalHandler()); err != nil {
		os.Exit(1)
	}
}
```

而在对应的 `SetupWithManager` 方法里，我们通常只需要链式声明清楚主资源、子资源和外部关联资源即可：

```go
func (r *GPUNodePoolReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&computev1.GPUNodePool{}).
		Owns(&corev1.ConfigMap{}).
		Watches(&corev1.Node{}, handler.EnqueueRequestsFromMapFunc(r.mapNodeToPools)).
		Complete(r)
}
```

在这段声明背后，框架帮我们把三种完全不同的事件路由自动接进了同一个工作队列：`For` 监听主资源 `GPUNodePool` 本身的增删改，把变更对象的 `namespace/name` 直接压入队列；`Owns` 监听由我们创建并带有 `OwnerReference` 指向的从属 `ConfigMap`，一旦从属对象状态发生变化或者被人误删，框架会自动顺着归属引用反查到所属 `GPUNodePool` 并触发重新协调；而 `Watches` 则专门用来对接像 `Node` 这种并非我们所创建、却直接影响调度决策的外部对象——当某台 GPU 节点刚被打上污点或硬件故障标签时，`mapNodeToPools` 映射函数负责查出所有受影响的节点池清单并批量塞进队列。

上面这两段代码在本地测试集群里跑得飞快：你提交一个 `GPUNodePool`，`Reconcile` 被触发，配置创建成功，一切看似完美无缺。

然而，脚手架这几十行代码之所以能直接跑通，是因为它在背后默默替你填满了一整套默认值，而**这套默认值全部是以「单副本、几十个对象的开发测试集群」为隐含前提的。**

一旦你把这份原封不动的 `main.go` 部署到几千个节点、跑着上万个 Pod、且要求双副本高可用的生产集群里，三大最常见的线上故障就会依次找上门来——进程 OOMKilled、双写撞车、以及读到过期状态做出错误决策。而这三类故障的根源，分别就藏在 `controller-runtime` 的三个核心抽象里：`Manager`、`Cache` 和 `Client`。

我们先来拆第一个抽象：`Manager`。

很多初学者以为 `Manager` 只是一个「负责把几个 Controller 启动起来的工厂类」。事实上，`Manager` 是整个 Operator 进程内部所有长生命周期组件的统一生命周期编排器——它手里攥着共享的 `Cache`、统一的 `Client`、所有注册进去的 `Controller`、指标 HTTP 服务、健康检查探针 `/healthz` 与 `/readyz`、准入 `Webhook` 服务、以及高可用选主器。

这里面最容易产生误解的是组件启动、选主和退出的先后契约。我把 `mgr.Start(ctx)` 内部的完整编排顺序画成了下面这张流程图，你可以顺着箭头看清每个阶段到底卡在哪里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["调用 mgr.Start(ctx)"] --> INIT["构建内部 ctx<br/>Cache 与 APIReader 就绪"]
    INIT --> NONLEADER["启动非 Leader 组件<br/>Metrics / Healthz / Webhook 服务"]
    INIT --> CACHE["启动共享 Cache<br/>各 Informer 发起全量 List-Watch"]
    CACHE --> LE{"是否开启 LeaderElection"}
    LE -->|"是"| LEASE["竞争 coordination.k8s.io/v1 Lease<br/>未抢到则阻塞待命"]
    LEASE -->|"成为 Leader"| SYNC["启动受选主约束的 Controllers 与 Runnable"]
    LE -->|"否"| SYNC
    SYNC --> WAIT["等待各 Controller 缓存同步<br/>受 CacheSyncTimeout 默认 2 分钟约束"]
    WAIT --> WORK["开启 WorkQueue 与 Reconcile Worker"]
    WORK --> DONE["收到 ctx.Done 信号或租约丢失"]
    DONE --> STOP["GracefulShutdownTimeout 默认 30s 优雅停机"]

    classDef entry fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef core fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class S,INIT,NONLEADER entry
    class LE,WAIT gate
    class CACHE,LEASE,SYNC,WORK core
    class DONE,STOP warn
```

图 3 controller-runtime Manager 内部编排顺序、非 Leader 组件与优雅停机边界

如上图所示，读懂 `Manager` 编排顺序的关键，在于盯紧三个在生产环境最常踩穿的隐含契约。

第一条隐含契约是 `Runnable` 的阻塞语义与 `NeedLeaderElection` 开关。

无论是你用 `Complete(r)` 注册的控制器，还是通过 `mgr.Add(runnable)` 挂载进去的自定义后台巡检任务，在 `Manager` 眼里都是一个实现了 `Start(context.Context) error` 接口的 `Runnable` 组件。这个接口有一条极其刚性的约束：`Start` 方法必须一直阻塞直到传入的 `ctx` 被取消或者发生致命错误；如果你在自定义 `Runnable` 里随手起了一个异步 goroutine 就立刻 `return nil`，`Manager` 会误以为该组件已经正常结束，进而把整个退出检查逻辑带偏甚至触发进程提前退出。

更隐蔽的坑在于 `LeaderElectionRunnable` 接口。如上图所示，`Manager` 把组件明确划分为两类：一类受 `LeaderElection` 保护，只有抢到租约的那一个主副本才会启动（默认所有 `Controller` 都实现 `NeedLeaderElection() bool` 返回 `true`）；另一类则作为非 Leader 组件，在所有副本上同时启动——`Metrics` 指标端口、`/healthz` 与 `/readyz` 探针以及准入 `Webhook` 之所以能在主备两个 Pod 里同时对外响应负载均衡流量，靠的正是这层区分。

多副本部署下还有一处容易被混淆的健康检查设计：备副本虽然阻塞在选主门前、暂时没有拉起 `Reconcile` 工作协程，但它的 `/readyz` 探针依然返回 `200 OK`。因为如果把选主状态绑定到 `/readyz` 上，`kubelet` 就会把所有备副本摘出 Service 端点之外，导致挂在同一个进程里的准入 Webhook 彻底变成单点不可用。

反过来，如果你自己写了一个负责「定时清理过期云端 GPU 账单」的自定义 `Runnable`，却忘了为它实现返回 `true` 的 `NeedLeaderElection()` 方法，框架默认会把它当成非 Leader 组件在每一个副本上同时运行，结果就是多副本各自并发去调用清理接口。同时还要记住，框架只保证 `Cache` 先于 `Controller` 启动，并不保证多个自定义 `Runnable` 之间的启动顺序；如果某个自定义任务依赖字段索引已经建好，最稳妥的做法是在 `SetupWithManager` 阶段就同步注册好索引，不要指望启动顺序碰运气。此外，`Manager` 在等待各控制器完成首轮缓存同步时受 `CacheSyncTimeout`（默认 `2 分钟`）约束，在大集群里第一次把海量类型拉进缓存时两分钟并不宽裕，一旦超时 `mgr.Start` 就会直接报错退出并触发 Pod 重启循环。

第二条隐含契约是 `SetupSignalHandler()` 与 `30s == 30s` 的优雅退出时间碰撞。

脚手架里的 `ctrl.SetupSignalHandler()` 同样不是一行无害的仪式代码：它在内部关闭一个包级全局变量 channel 来防止重复调用，因此同一个进程里调用两次会直接触发 panic。收到第一个 `SIGTERM` 或 `SIGINT` 时，它取消传给 `mgr.Start(ctx)` 的顶层 `ctx`，并顺着组件树一级级传递给每一个正在执行的 `Reconcile(ctx, req)` 函数；如果收到第二个信号，则直接 `os.Exit(1)` 强退。

真正危险的陷阱藏在默认超时时间的数值碰撞上：`Manager` 的优雅关闭等待期 `GracefulShutdownTimeout` 默认值恰好是 `30 秒`，而 Kubernetes Pod 模板里 `spec.terminationGracePeriodSeconds` 的默认值也恰好是 `30 秒`。

想象一下滚动更新发布那一刻的倒计时：第 `0.0` 秒，`kubelet` 向旧 Operator Pod 发送 `SIGTERM`，并启动 `30 秒` 的处决倒计时；与此同时，`Manager` 收到信号开始等待当前正在执行外部设备分配的 `Reconcile` 收尾，预算也是 `30 秒`。这意味着只要手头这次协调动作还没在第 `29.9` 秒前干脆利落地结束，第 `30.0` 秒一到，`kubelet` 就会毫无商量地直接发出一记 `SIGKILL` 强杀进程，把「外部 GPU 已分配、本地 `Status` 还没来得及回写」的半完成状态硬生生留在集群里。

正确的配置方式是让 Pod 的 `terminationGracePeriodSeconds` 始终比 `Manager` 的 `GracefulShutdownTimeout` 多出 `5` 到 `10 秒` 的退场余量（例如 `GracefulShutdownTimeout` 设 `20s`，Pod 宽限期设 `30s`），并且在 `Reconcile` 内部所有长循环或外部 API 调用前都把 `ctx` 传进去检查 `ctx.Err()`，让程序能体面地把状态留给下一任副本接管。

第三条隐含契约是多副本部署下的 `LeaderElection` 开关与 Lease 租约三参数。

`Manager` 默认把 `LeaderElection` 设为 `false`。**只要 Operator 以多副本部署且包含写入或外部副作用，就必须显式开启选主。** 幂等性在单写者前提下保的是重放正确性，在多写者并发时却防不住外部副作用的重复扣费。

原因很简单：幂等性在单写者前提下保证的是「同一个步骤重放多次结果一致」，在多写者同时并发运行的前提下，它挡不住两个副本同时读到「池子里还差 4 张卡」后并发调两次外部设备分配接口，更挡不住副本 A 写完 `Available=4` 下一秒被持有旧视图的副本 B 覆盖回 `Available=0`，让集群里的 `Status` 来回闪烁并在日志里疯狂刷出 `409 Conflict` 冲突。

`controller-runtime` 的选主底层直接复用 `coordination.k8s.io/v1` 的 `Lease` 对象，我们可以直接在集群里抓一条真实的选主 `Lease` 来看清它的内部字段：

```bash
$ kubectl get lease gpu-nodepool-operator-leader -n gpu-system -o yaml
apiVersion: coordination.k8s.io/v1
kind: Lease
metadata:
  name: gpu-nodepool-operator-leader
  namespace: gpu-system
spec:
  acquireTime: "2026-12-16T08:12:04.112890Z"
  holderIdentity: gpu-operator-7f9c8d6b4-x2k9m_8a31f4c0-9d21-4e7b-b122-0e4d9c82a101
  leaseDurationSeconds: 15
  leaseTransitions: 1
  renewTime: "2026-12-16T08:45:18.504211Z"
```

从上面这份 `Lease` 对象里，你可以看到主副本每隔固定间隔以乐观并发控制去刷新 `renewTime`，而 `holderIdentity` 由 Pod 主机名加上随机后缀拼成——这就保证了同一个 Pod 重启之后会变成新身份，绝不会因为名字没变而误以为自己还稳坐主位；备副本一旦发现当前时间已经超过 `renewTime + leaseDurationSeconds`，就会带上旧版本号抢写 `holderIdentity` 完成接管。

在这个机制里，除了 `LeaderElectionID` 必须保证同命名空间内每个 Operator 全局唯一之外（共用同一个 ID 会导致两套毫不相干的 Operator 互相抢锁，其中一套永远在后台干等），还有一组必须满足数学约束的租约三参数：

- `LeaseDuration`（默认 `15 秒`）：租约有效期，超过此时长未续约即被备副本认定主节点失效，它直接决定了主节点意外宕机后的故障切换下界（通常约 `15` 至 `17 秒`）；
- `RenewDeadline`（默认 `10 秒`）：主节点在连续续约超时多久后主动放弃租约并取消内部 `ctx`；
- `RetryPeriod`（默认 `2 秒`）：主节点正常续约以及备节点尝试抢锁的时间间隔。

底层 `client-go` 选主器构造时会强制校验 `LeaseDuration > RenewDeadline > RetryPeriod × 1.2`（`1.2` 是防止惊群的抖动系数），否则进程直接启动报错。如果遇到跨地域、控制面与节点 RTT 延迟较大的集群，可以把这三个值等比例放大减少因为网络抖动触发的误判切换；否则一旦 API Server 出现超过 `RenewDeadline` 的短暂抖动，主副本就会自认为失去身份而放弃租约，而备副本又可能恰好在边界时间抢锁，制造出几秒钟新旧两个 Leader 并存的短暂窗口，这恰恰是为什么我们依然需要后一篇要讲的幂等协调做底层防线。

反过来，如果想加速正常滚动更新时的平滑交接，与其盲目压小 `LeaseDuration` 招致频繁抖动，不如开启 `LeaderElectionReleaseOnCancel: true`——打开后进程在退出前会主动释放 Lease，新副本几乎瞬间就能接管；但前提是你的 `Reconcile` 真的能够快速响应 `ctx` 取消并停止写入，并且注意 `Manager` 在租约意外丢失时为了防脑裂会直接跳过 `GracefulShutdownTimeout` 立即退场。

## Cache 的 OOM 危机：全集群全量缓存与三级收窄、字段索引

解决了 `Manager` 的生命周期与选主问题，我们再来看生产环境里最让初学者百思不得其解的第二个坑：为什么同一个 Operator 在开发集群里内存稳如磐石只占几十 MB，一放到线上大集群里，内存就一路飙升直至被内核 OOMKilled？

翻遍代码，你可能找不到哪怕一处 Go 切片泄漏或 goroutine 泄漏。真正的元凶，正是 `Manager` 替你默认构建的 `Cache`。

我们在 [[云原生/Kubernetes核心原理与架构/08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列|08 List-Watch 与 Informer 架构]] 中拆解过 `SharedInformerFactory` 的原理：`controller-runtime` 的 `Cache` 就是把这套工厂类按 GVK（Group-Version-Kind）包装了一层。只要你的控制器在 `For`/`Owns`/`Watches` 里声明了某个类型，或者在 `Reconcile` 运行期间第一次调用 `r.Get` / `r.List` 去读某个之前没声明过的类型，`Cache` 就会立即在背后为这个 GVK 拉起一套完整的 `Reflector → DeltaFIFO → Indexer` 流水线。

这里藏着两个极度反直觉的默认事实。

第一个事实是：**Cache 缓存的粒度默认是「全集群、该类型的全量对象集合」，而不是「你的 Reconcile 逻辑关心的那几条对象」。**

举个最常见的例子。你在 `GPUNodePoolReconciler` 里需要找出当前有哪些 Pod 正在占用 GPU，于是随手写了一句 `r.List(ctx, &podList, client.MatchingLabels{"gpu.example.com/managed": "true"})`。很多工程师理所当然地认为，这句标签选择器已经发给了 API Server，所以我的进程里只存了那几百个带 GPU 标签的 Pod。

事实恰恰相反：`client.MatchingLabels` 只是一条在本地内存里过滤结果的客户端查询条件，它根本不会改变 `Reflector` 发起 `List-Watch` 请求的参数；在 `Cache` 默认配置下，你的控制器依然会向 API Server 发起一次覆盖全集群所有命名空间的无过滤全量 `List`，把集群里所有的 Pod（哪怕其中 99% 都是跟 GPU 毫不相干的业务 Web Pod）统统解码成 Go 结构体塞进本地内存里长期常驻。

我们来算一笔示例推算的内存账（以下数字用于建立量级认知，不对应某台特定机器的实测基准）：假设集群里单个 Pod 的序列化 JSON 大小为 `6 KB`，解码成带各种结构体指针和 map 元数据的 Go 对象后，内存占用通常膨胀到序列化体积的 `2` 至 `3 倍`，也就是每个对象约 `15 KB` 左右。在一个 `100` 节点、`3,000` 个 Pod 的测试集群里，全量缓存这批 Pod 只占 `40` 至 `60 MB`；可一旦上线到 `5,000` 节点、`150,000` 个 Pod 的生产大集群，单单 Pod 这一种类型的本地缓存就会一口气吞掉 `2` 至 `3 GB` 内存，如果控制器还顺手读过 `Event` 或 `EndpointSlice`，单容器内存配置稍微保守一点就会瞬间触发 OOMKilled。

第二个隐含陷阱则叫作「惰性 Informer 与阻塞同步」。只要你在 `Reconcile` 代码里临时调用了一次 `r.Get` 去读 `Secret` 或 `ConfigMap`（而它之前没写进 `SetupWithManager` 的 `Watches`），`Cache` 的默认行为（`ReaderFailOnMissingInformer: false`）会现场临时创建一个新的 Informer，并因为 `BlockUntilSynced` 默认为 `true` 而死死卡住当前调用，直到把全集群成千上万个 `Secret` 全部 `List` 同步完毕才放行返回。在 `MaxConcurrentReconciles` 默认值为 `1` 的情况下，这一次看似无害的「顺手一读」，就能把整条控制器的工作队列直接卡死十几秒甚至超出 `CacheSyncTimeout`（默认 `2 分钟`）导致进程启动崩溃。

在生产代码里，我强烈建议把 `cache.Options` 中的 `ReaderFailOnMissingInformer` 显式设为 `true`，让所有未在 `SetupWithManager` 阶段预先声明的意外读取在测试期就直接抛出 `ErrResourceNotCached` 报错暴露出来，绝不把全量同步炸弹带进线上环境。

想要彻底根治 `Cache` 的内存膨胀问题，必须在初始化 `Manager` 时按需组合使用 `controller-runtime` 提供的三级缓存收窄与本地字段索引。你可以先对照下面这张数据路径图，看清这四道开关分别卡在信号传递的哪一个环节上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    API["API Server 原始数据流"] -->|"1. 服务端过滤<br/>ByObject.Label / Field"| NET["网络传输与 Watch 事件流"]
    NET -->|"2. Informer 作用域划分<br/>DefaultNamespaces / ByObject.Namespaces"| INF["各独立 Informer 实例"]
    INF -->|"3. 入库前裁剪<br/>DefaultTransform / TransformStripManagedFields"| IDX["本地 Indexer 内存存储"]
    IDX -->|"4. 二级键值加速<br/>GetFieldIndexer.IndexField"| Q["client.List MatchingFields 精确查询"]

    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef pipe fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef store fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef query fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class API api
    class NET,INF pipe
    class IDX store
    class Q query
```

图 4 Cache 三级收窄与本地字段索引在 List-Watch 数据流中的作用位置

从上图中不难看出，前三级收窄真正改变的是「哪些对象、多大体积能进本地内存」，而第四步的字段索引解决的则是「进到内存之后怎么用 `O(1)` 速度找出来」。下面我们结合具体配置代码把每一级的能力边界逐一落死：

```go
mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
	Scheme: scheme,
	Cache: cache.Options{
		// 第一级按对象类型：只让带 GPU 管理标签且未处于 Succeeded 态的 Pod 跨越网络
		ByObject: map[client.Object]cache.ByObject{
			&corev1.Pod{}: {
				Label: labels.SelectorFromSet(labels.Set{
					"gpu.example.com/managed": "true",
				}),
				Field: fields.OneTermNotEqualSelector("status.phase", string(corev1.PodSucceeded)),
			},
			// 第二级按命名空间：只缓存特定租户命名空间（切勿用于 Node/CRD 等集群级对象）
			&corev1.ConfigMap{}: {
				Namespaces: map[string]cache.Config{
					"gpu-workloads": {},
					"gpu-system":    {},
				},
			},
		},
		// 如果希望其他未单独列出的类型仍旧缓存全命名空间，可保留 AllNamespaces 兜底键
		DefaultNamespaces: map[string]cache.Config{
			cache.AllNamespaces: {},
		},
		// 第三级入库裁剪：剥离体积庞大且协调逻辑不用的 managedFields
		DefaultTransform:            cache.TransformStripManagedFields(),
		ReaderFailOnMissingInformer: true,
	},
})
```

读懂上面这段 `cache.Options` 配置时，有四条硬性边界必须记在心里，否则收窄反而会引出更难排查的诡异 Bug。

第一条边界关于 `ByObject.Label` 与 `ByObject.Field`：只有标签和服务端字段选择器能真正把过滤动作推到 API Server 端，省下服务端序列化、网络带宽和客户端内存三笔账。但 `Field` 选择器的支持范围受 `kube-apiserver` 严格限制：内置对象只有极少数字段支持服务端筛选（例如 Pod 支持 `spec.nodeName`、`status.phase`、`status.podIP`、`spec.schedulerName`，Node 支持 `spec.unschedulable`，Event 支持 `involvedObject.*`、`reason`、`type`），而对于任意 CRD 对象，服务端字段选择器只支持 `metadata.name` 和 `metadata.namespace`，任何自定义的 `spec.pool` 字段都会被直接拒绝。更重要的是，任何被 `Cache` 收窄掉的对象在本地存储里都不存在——当你的 `Reconcile` 用 `r.Get` 去查一个未携带该标签的 Pod 时，返回的错误是 `NotFound`，很容易把业务判断误导成「对象已经被删掉了」。顺带提一个实现细节：如果 `ByObject.Field` 传入的是 `metadata.namespace`，框架会自动把它转成按命名空间建立 Informer，而不是在全集群 Informer 上挂字段筛选。

第二条边界关于 `DefaultNamespaces` 与 `ByObject.Namespaces`：多命名空间缓存不是「按总集合打折」，而是为每一个列出的命名空间单独拉起一套独立 Informer。如果不放 `cache.AllNamespaces` 这个特殊键，整个进程就只会缓存列出来的那几个命名空间；如果列了 `50` 个命名空间，控制面就会建立 `50` 份各自独立的 `List-Watch` 流，连接和内存成本随命名空间数量线性增长。同时，千万不要给 `Node`、`Namespace`、`ClusterRole` 或集群级 CRD 配置命名空间过滤（官方注释已明确禁止），否则行为异常且导致集群级控制器瞬间丧失全局视野。

第三条边界关于 `DefaultTransform`：`TransformStripManagedFields()` 能够把每个对象里动辄占序列化体积 `20%` 至 `30%` 的 `metadata.managedFields` 树直接剪掉，在 `15 万` Pod 规模下可立省约 `250 MB` 内存。但它有两条死命令：第一，它只在对象进本地 `Indexer` 的那一刻生效，并不能减少 API Server 端序列化与网络传输的开销，而且会在每一条 `ADDED` 和 `MODIFIED` 事件抵达时同步执行，内部只能做纯内存裁剪，绝不允许发网络请求；第二，被剪掉的字段在缓存里就彻底消失了，任何需要读取 `managedFields` 判断字段所有权的逻辑都会拿到空值。

第四条边界关于全局共享决策：**由于同一个 `Manager` 里的所有控制器共享同一份 `Cache`，任何缓存收窄都是一次进程级的全局决定。** 如果你在同一个进程里既跑了 `GPUNodePoolReconciler`（只关心带 GPU 标签的 Pod），又挂了另一个需要扫描全部 Pod 做配额统计的控制器，一旦给 Pod 加了 `ByObject.Label` 收窄，第二个控制器同样会读不到其余业务 Pod；遇到这种冲突时，正确的架构选择是拆分成两个独立的 `Manager` 进程，或者让读取全集需求少的那一方改用直读客户端。

聊完了怎么给缓存「瘦身」，再来看看怎么解决百万级调用里的 CPU 瓶颈——本地字段索引（`FieldIndexer`）。

`Cache` 底层的 `Indexer` 默认只支持通过 `namespace/name` 键值做 `O(1)` 精确查找；当你的 `GPUNodePool` 控制器在每轮协调里都需要回答「当前有哪些已缓存的 Pod 调度到了 `gpu-node-01` 这台节点上」时，如果你每次都 `r.List(ctx, &pods)` 再在 Go 循环里逐个比对 `pod.Spec.NodeName`，在 `3 万` 个 Pod、每秒几百次协调的集群里，光是遍历切片就会把一个 CPU 核心彻底打满。

在 `SetupWithManager` 阶段向管理器注册一个字段索引，只需要几行代码：

```go
if err := mgr.GetFieldIndexer().IndexField(
	context.Background(),
	&corev1.Pod{},
	"spec.nodeName",
	func(rawObj client.Object) []string {
		pod := rawObj.(*corev1.Pod)
		if pod.Spec.NodeName == "" {
			return nil
		}
		return []string{pod.Spec.NodeName}
	},
); err != nil {
	return err
}
```

注册完成后，我们在 `Reconcile` 里就可以使用 `r.List(ctx, &pods, client.MatchingFields{"spec.nodeName": nodeName})` 直接走底层的 `ByIndex("field:spec.nodeName", ...)` 哈希索引，将单次查询耗时从数毫秒直接压降到微秒级。你可以从这里把本地索引与服务端 `ByObject.Field` 彻底区分开：后者是发往 API Server 的真实过滤条件、只支持内置白名单字段，而前者完全发生在进程内部 `Indexer` 存储里、只要你在提取函数里写得出就能为任何自定义结构体字段建索引。

但对于索引，你必须明确两件容易混淆的事：第一，建索引不会减少哪怕 1 KB 的缓存内存，反而因为需要为每个对象额外保存字符串索引键并在每次对象更新时执行提取回调，把一部分读 CPU 成本转嫁到了写事件更新路径上（变更极频繁的对象不宜建过多索引）；第二，本地缓存只支持精确等值匹配，在缓存上查询 `!=` 之类的非精确字段条件会直接报错返回，如果查询时写了未注册的字段选择器，缓存还会立刻抛出 `index with name field:xxx does not exist` 错误；并且当多个 `MatchingFields` 条件同时传入时，当前实现只会对第一个字段走索引、其余条件在候选集里线性过滤，因此记得把区分度最高的字段写在第一个条件里。

为了方便你在项目评审时一眼拿准方案，我把三级缓存收窄与字段索引各自解决的问题、作用机制及适用禁区汇总到了下面这张对照表里。

| 优化手段 | 作用位置 | 真正省下什么 | 必须承担的代价与限制 | 哪些场景绝对不能用 |
| :--- | :--- | :--- | :--- | :--- |
| `ByObject.Label` / `Field` | API Server 端过滤 | 传输带宽、服务端负载、本地内存 | 过滤对象读成 `NotFound`；CRD 不支持自定义 `Field` | 同一 `Manager` 内有其他控制器需要全集时 |
| `DefaultNamespaces` / `Namespaces` | Informer 切分层面 | 非目标命名空间的对象内存 | 每个命名空间建一套 Informer，成本按数量线性累加 | 集群级对象（`Node` 等）或跨命名空间控制器 |
| `DefaultTransform` | 进 `Indexer` 前裁剪 | 单对象体积（如砍 `managedFields`） | 不省网络传输；被裁字段不可读；每次 Watch 事件同步触发 | 逻辑依赖 `managedFields` 或被裁剪大字段时 |
| `GetFieldIndexer().IndexField` | 本地 `Indexer` 内部 | 大幅降低高频查询 CPU 与延迟 | 内存反而微增；仅支持精确等值；增加更新事件开销 | 只有几十上百个对象或写入频次远高于查询频次时 |

## Client 的读写分裂真相：读旧写冲突、APIReader 与乐观并发

看清了 `Manager` 的编排和 `Cache` 的内存账本，终于轮到 `controller-runtime` 里最反直觉、也最容易引发生产级幽灵 Bug 的第三个抽象：`Client`。

很多人在写第一版 Operator 时，都会顺理成章地认为 `r.Get` 和 `r.Update` 对接的是同一个数据源——毕竟它们都是从同一个 `r.Client` 结构体里调出来的。然而，**`mgr.GetClient()` 在底层采用了彻底分裂的读写路由：所有的读操作（`Get`、`List`）默认全部打向本地异步缓存 `Cache`，而所有的写操作（`Create`、`Update`、`Delete`、`Patch`）则全部直连 `kube-apiserver`。**

这个「读缓存、写直连」的设计初衷是为了保护 API Server 不被成千上万次只读对账请求打穿，但它不可避免地在读端与写端之间撕开了一条结构性的时间差：当你成功执行完 `r.Create(ctx, cm)` 拿到 `nil` 返回时，对象只是写进了远端 `etcd`，还要经历一次网络往返、API Server `Watch Cache` 投递、本地 `Reflector` 解码和 `Indexer` 落库，本地 `Cache` 才能看见这个新对象。在集群高负载或网络抖动期间，这条延迟完全可能从几毫秒拉长到几秒钟。

如果不了解这层读写分裂，你的代码里就会立刻冒出三类令人抓狂的线上怪象：

第一种叫「写后立刻校验引发的自我打架」。有人习惯在 `Reconcile` 里创建完一个从属 `ConfigMap` 之后，顺手紧接着再调一次 `r.Get` 确认它确实创建成功了；由于 `Cache` 还没收到 Watch 事件，这句 `Get` 立刻吐出 `NotFound`，于是代码认为创建失败并返回 `err` 重试；等下一轮重试跑到 `Create` 时，API Server 又直接打回 `AlreadyExists` 报错，一次原本已经成功的操作就这样被自己的校验逻辑活活拖进错误死循环。

第二种叫「跨控制器读旧重复触发副作用」。比如控制器 A 往 CR 的注解里写入了一个 `allocated=true` 标记，随后另一个控制器或同一个控制器的另一条路径从 `Cache` 里读到还没刷新的旧副本，发现没有这个标记，于是再次向云平台申请分配了一批昂贵的 GPU 配额。

第三种则是误把 `Cache` 当成只读保护而不做防护，直接开启了 `UnsafeDisableDeepCopy` 优化选项试图省下每次 `Get` 的对象深拷贝开销。一旦你在某个角落顺手改写了返回指针里的某张 map 或标签切片，修改的可是直接指向本地 `Indexer` 内存的共享原件，整个控制器的缓存立刻遭到静默污染，集群里会出现「A 对象的配置莫名其妙出现在 B 对象身上」的极难复现故障。

那么，面对这种结构性的读写分裂，我们什么时候可以放心忍受缓存滞后，什么时候又必须强制绕过缓存直接向 `kube-apiserver` 读取最新真相呢？

框架提供了两条绕过缓存的路径：一是通过 `mgr.GetAPIReader()` 获取完全直连 API Server 的只读客户端，在关键判定点显式调用；二是在构建自定义 `Client` 时配置 `client.Options{Cache: &client.CacheOptions{DisableFor: []client.Object{&corev1.Secret{}}}}`，让某类体量大、极少读取或对一致性要求极高的资源类型彻底不进缓存。

要管好这两把钥匙，你只需要牢牢记住这条核心判据：**常规对账用 `Client` 读缓存，凡是触发不可逆外部副作用或决定是否放行删除的「决策性读」，必须使用 `APIReader` 直读。**

与此同时，还有一个最容易在排查时把人绕晕的组合场景：同一个对象，用 `mgr.GetClient()` 查不到返回 `NotFound`，改用 `mgr.GetAPIReader()` 却能读到完整数据；或者刚创建完又立刻报错 `AlreadyExists`。遇到这种表象分裂，第一件事不是去怀疑 etcd 数据丢了，而是核对你的查询入口到底来自本地异步 `Cache`、被 `ByObject` 过滤后的局部缓存，还是直连 API Server 的 `APIReader`。

我把日常开发中最容易混淆的读写选择场景整理在了下面这张判据表里，你在评审代码时可以逐条对号入座。

| 操作场景 | 推荐使用的读/写入口 | 核心工程依据与风险提示 |
| :--- | :--- | :--- |
| 常规对账检查从属 `Deployment` 是否存在 | `mgr.GetClient()` 走本地缓存 | 对百毫秒级滞后不敏感；就算写撞了也有 `AlreadyExists` 或 `409` 重入队修正 |
| 刚刚 `Create`/`Update` 完需要确认最新内容 | 直接使用写操作回填的对象指针，无需再读 | 写成功时 API Server 响应体已把最新服务端状态与 `resourceVersion` 写回原结构体 |
| 确认自身是否为最后一个 Finalizer 或外部资源已清 | `mgr.GetAPIReader()` 直读 API Server | 删除闸门一旦基于过期视图提前摘除 Finalizer，将直接导致外部云资源永久泄漏 |
| 读取刻意被 `ByObject` 或 `Namespaces` 收窄掉的对象 | `mgr.GetAPIReader()` 或 `DisableFor` | 该对象压根不在本地缓存里，走 `Client.Get` 永远只会得到 `NotFound` |
| 在每轮高频 `Reconcile` 中按条件查询批量对象 | 本地缓存配合 `FieldIndexer`，严禁 `APIReader` | 热路径调用 `APIReader.List` 会直接穿透到服务端并发队列与 `etcd`，极易触发 APF 限流 `429` |

除了读端的时间差，写端同样藏着一把双刃剑——`Update` 与 `Patch` 的选择。

我们在 [[云原生/Kubernetes核心原理与架构/07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache|07 状态存储与乐观并发]] 已经剖析过 `kube-apiserver` 的乐观并发控制原理：当你拿着从缓存里读出来的旧对象调用 `r.Update(ctx, &pool)` 时，请求体里携带的是缓存当时的 `metadata.resourceVersion`。如果在此期间用户或者别的控制器刚改过这个对象，`kube-apiserver` 就会立刻拒绝这次整对象覆盖写，抛出 `409 Conflict`。

更隐蔽的凶险在于另一种写法：有些开发者为了「只改几个字段」懒得先读对象，干脆在内存里 `new` 一个结构体只填上 `Name`、`Namespace` 和想改的 `Status`，直接塞给 `Update`。如果这个手工构造的结构体恰好漏填了 `resourceVersion`（为空字符串），在部分字段或未启用严格检查的路径下无版本号写入会变成无条件整对象覆盖，直接把其他组件挂上的注释、标签乃至整块字段静默清空。

而在面对 CRD 对象时，还有一条极容易踩中的协议差异：CRD 并不支持内置资源所使用的 Strategic Merge Patch（策略合并补丁），因为 CRD 的 OpenAPI Schema 里默认缺少 Go 源码里那套内置的 `patchMergeKey` 注解规则。如果你对 CRD 执行普通 JSON Merge Patch（如 `client.MergeFrom`）去往一个数组列表里追加元素，整个数组都会被直接替换掉；而如果对不同管理者共同维护的对象直接使用整对象 `Update`，又会频频撞上 `409` 或互相覆盖。关于 `Strategic Merge Patch` 与 `Server-Side Apply` 的完整协议对照，可以结合 [[云原生/Kubernetes核心原理与架构/04 声明式 API 的真正含义——从 kubectl apply、PATCH 合并到 Server-Side Apply|04 声明式 API 的真正含义]] 一起印证。

为了帮你一眼理清 `Update` 与三种常用 `Patch` 策略的边界，我们可以按控制权的归属来选：只改自己独占的几个字段且能接受别人同时改别的字段，用 `client.MergeFrom(old)`；需要确保「必须基于我刚读到的这一版修改、别人插手了就报错重算」，用 `client.MergeFromWithOptions(old, client.MergeFromWithOptimisticLock{})`；而当对象上同时存在用户、HPA、GitOps 和控制器多个写端时，就应该改用 Server-Side Apply（`client.Apply`）配合字段管理器声明只属于自己的那一块字段集合。

而在实际编码落地时，编写 `Status` 更新或局部字段修改最稳妥的做法，就是结合 `retry.RetryOnConflict` 与带乐观锁的局部 `Patch`（或在多方共管同一对象时直接声明字段所有权的 Server-Side Apply `client.Apply`）：

```go
func (r *GPUNodePoolReconciler) updatePoolStatus(
	ctx context.Context,
	key client.ObjectKey,
	mutate func(*computev1.GPUNodePoolStatus),
) error {
	return retry.RetryOnConflict(retry.DefaultRetry, func() error {
		var pool computev1.GPUNodePool
		// 每次冲突重试必须重新读取最新状态，绝不能复用循环外的旧对象
		if err := r.Get(ctx, key, &pool); err != nil {
			return err
		}
		before := pool.DeepCopy()
		mutate(&pool.Status)
		if reflect.DeepEqual(before.Status, pool.Status) {
			return nil
		}
		return r.Status().Patch(
			ctx,
			&pool,
			client.MergeFromWithOptions(before, client.MergeFromWithOptimisticLock{}),
		)
	})
}
```

请仔细看清上面这段不到二十行辅助函数里的三处设计细节。

第一处是把 `r.Get` 放进了 `retry.RetryOnConflict` 的回调内部：一旦遭遇 `409 Conflict`，`DefaultRetry`（默认最多退避重试 `5` 次，起始 `10 ms` 带 `10%` 抖动）会重新拉取最新的 `resourceVersion` 再算一次 `mutate`，如果把 `r.Get` 写在重试循环外面，那不过是拿着同一个过期版本号把 `409` 原地复读五遍而已。

第二处是写前 `reflect.DeepEqual` 短路判断：如果没有字段实质变化，连这笔 `/status` 的 HTTP 请求都直接省掉，避免产生无意义的 `Watch` 事件去反复唤醒自己或别的控制器。

第三处也是最重要的一条红线：绝对不要把调用云 API、扣减外部配额或者发送告警通知这类不可逆外部副作用塞进 `RetryOnConflict` 的重试体里，否则每一次 `409` 写冲突都会带着你的外部动作多跑一遍。

最后还要提醒一个让无数新手排查一整天的真实报错：如果你在本地调通了上面这段 `r.Status().Patch(...)` 或 `r.Status().Update(...)`，部署到测试环境却收到了一条令人摸不着头脑的 `404 Not Found` 报错，先别急着怀疑对象被谁删掉了或者 RBAC 没配对，第一反应请立刻打开你的 CRD YAML 文件，检查 `spec.versions[*].subresources` 下面到底有没有加上 `status: {}` 这一行——因为当 CRD 未启用 `status` 子资源时，`/status` 这个 HTTP 端点根本不存在，客户端向不存在的路由发请求，换回来的正是干脆利落的 `404`。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 通过 CRD 扩展控制平面 API 的底层机制，以及 `controller-runtime` 框架里 `Manager`、`Cache`、`Client` 三个核心抽象在生产环境下的真实行为与隐含边界。

回顾整条主线，我们首先辨析了从「部署资源」向「持续编码运维判断」的范式跃迁，看清了 `apiextensions-apiserver` 如何让自定义资源零成本继承 RESTful API、`List-Watch`、`OpenAPI v3 Schema` 裁剪、CEL 校验、`status/scale` 子资源、RBAC 与垃圾回收机制，同时也划清了它与聚合 API 服务的适用分界；随后，我们撕开了 `controller-runtime` 脚手架四十行代码的「温柔假象」，依次拆解了 `Manager` 的组件启停顺序、`30s == 30s` 优雅停机时间碰撞与 `Lease` 选主三参数，`Cache` 默认全集群全量拉取引发的 OOM 危机以及 `ByObject`/`DefaultNamespaces`/`DefaultTransform` 三级收窄与字段索引的取舍，以及 `Client` 读缓存写直连造成的时间差、`APIReader` 直读判据和 `RetryOnConflict` 局部 `Patch` 的工程规范。

框架替你把控制循环搭好、把集群对象稳稳接进进程内存之后，真正决定这个 Operator 能否在成百上千次并发唤醒、网络抖动与进程重启后依然保持正确且不把集群打瘫的，就全落在 `Reconcile` 函数内部的逻辑设计上了。在下一篇文章 [[云原生/Operator与控制面扩展/02 Reconcile 的幂等设计——状态机、Conditions、ObservedGeneration 与错误退避|02 Reconcile 的幂等设计]] 中，我将带你深入水平触发模型下的幂等控制状态机、`Conditions` 与 `ObservedGeneration` 对账契约，以及必须厘清的错误退避与 `Result.Requeue` 废弃陷阱。

## 参考资料

1. Kubernetes Official Documentation, *Custom Resources & Extending the Kubernetes API*: https://kubernetes.io/docs/concepts/extend-kubernetes/api-extension/custom-resources/
2. Kubernetes Official Documentation, *Operator Pattern*: https://kubernetes.io/docs/concepts/extend-kubernetes/operator/
3. CoreOS Blog (Brandon Philips), *Introducing Operators: Putting Operational Knowledge into Software*: https://coreos.com/blog/introducing-operators.html
4. `sigs.k8s.io/controller-runtime` Package Documentation (`pkg/manager`, `pkg/cache`, `pkg/client`): https://pkg.go.dev/sigs.k8s.io/controller-runtime
5. Kubernetes Official Documentation, *Field Selectors & Server-Side Apply*: https://kubernetes.io/docs/concepts/overview/working-with-objects/field-selectors/
6. Kubernetes Official Documentation, *Leases & Leader Election*: https://kubernetes.io/docs/concepts/architecture/leases/
7. Kubernetes Source Code, `k8s.io/apiextensions-apiserver` & `k8s.io/client-go/util/retry`: https://github.com/kubernetes/kubernetes/tree/master/staging/src/k8s.io/apiextensions-apiserver
