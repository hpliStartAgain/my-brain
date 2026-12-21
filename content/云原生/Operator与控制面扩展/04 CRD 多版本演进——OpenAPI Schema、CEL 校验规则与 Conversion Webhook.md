---
title: "04 CRD 多版本演进——OpenAPI Schema、CEL 校验规则与 Conversion Webhook"
date: 2026-12-16
tags: [Kubernetes, 云原生, API Server, 控制器模式, 软件架构]
keywords: [CRD多版本, Structural Schema, CEL校验, x-kubernetes-validations, Conversion Webhook, ConversionReview, storedVersions, StorageVersionMigration, Hub, Convertible]
aliases: [CRD多版本演进, CEL校验与Conversion Webhook, CRD版本迁移]
---

# 04 CRD 多版本演进——OpenAPI Schema、CEL 校验规则与 Conversion Webhook

**摘要：**

当一个自定义资源成功提交进生产集群并运行半年之后，业务方几乎必然会提出新增字段、拆分嵌套结构甚至废弃老版本的演进需求，可此时集群里往往已经躺着成百上千份用户 YAML 清单与 `etcd` 存量对象，任何一次粗暴改名都会在毫无报错的前提下触发静默字段裁剪或配置丢失。本文沿着「版本契约与优先序陷阱 → OpenAPI v3 结构化裁剪与原生 CEL 校验 → `served`/`storage`/`deprecated`/`storedVersions` 状态机 → `None` 与 `Webhook` 双向转换及爆炸半径 → 六步无损迁移与下线旧版最后闸门」这条主线，带你彻底掌握 CRD 安全演进的全套工程方法。文章先拆解为什么删改字段本质上是跨三方持有者的数据迁移，并揭示新版本加入后 `kubectl` 默认版本自动切换的隐藏规则；随后深入剖析结构化 Schema 裁剪、`default` 不回填存量对象的特性，以及不写一行 Webhook 代码就能靠 `x-kubernetes-validations` 实现不可变字段校验与跨字段依赖检查的原生 CEL 机制；接着讲清 `ConversionReview` 协议、`Hub`/`Convertible` 转换模型与 Webhook 宕机锁死整个 CRD 读写的失效面；最后给出六步零停机升级流水线，并重点解释为什么在摘除旧版本前必须通过存储版本迁移彻底清空 `status.storedVersions` 里的历史残余版本号。

## 发布即契约：为什么 CRD 演进远不止改一个版本号

今天我和你分享的主题是：CRD 从 `v1alpha1` 到 `v1beta1` 再到 `v1` 的多版本演进难题，以及 `OpenAPI v3 Schema`、原生 CEL 校验规则和 `Conversion Webhook` 背后的完整控制面契约。

在上一篇文章 [[云原生/Operator与控制面扩展/03 Finalizer 与 OwnerReference——垃圾回收器原理、级联删除与 Terminating 卡死排查|03 Finalizer 与 OwnerReference]] 中，我为你讲解了自定义资源在删除阶段如何依靠 `OwnerReference` 清理集群内子对象，以及如何依靠 `Finalizer` 在退出前安全收回外部云资源和节点配置。

把单个对象的创建、幂等协调和安全删除全链路都铺平之后，你的 `GPUNodePool` Operator 终于顺利上线服务了半年，可就在业务高速扩张的第二个季度，一个几乎所有平台团队都会撞上的新难题很快就会摆在面前：API 要改结构了。

设想我们在第一篇文章里定义过的那张 `GPUNodePool`（`compute.example.com`）资源：在 `v1alpha1` 起步阶段，团队为了图省事，在 `spec` 里直接写了一个字符串字段 `spec.migConfig: "1g.10gb*7"` 来描述显卡切分形态，同时允许用户在 `spec.gpuModel` 里填上 `"A100"` 或 `"H100"`。

半年后随着集群接入混部推理场景，产品要求把单字符串 DSL 拆成结构化对象 `spec.mig: { mode: "single", profile: "1g.10gb", count: 7 }`，同时为了对齐公司内部统一的硬件资产台账，有开发者提议顺手把 `spec.gpuModel` 改名成 `spec.accelerator.model`，并且打算直接升级模板重新 `kubectl apply` 一份 CRD 上去。

这个看似平平无奇的「字段改名」，只要在没有版本过渡机制的情况下直接推向生产集群，往往会在几分钟之内把整片算力池打挂。

之所以杀伤力这么大，是因为 CRD 一旦发布上线，你的字段结构就已经同时交给了三个互不隶属的契约持有者，而你只能直接控制其中最后一个。

第一个持有者是散落在各业务方 Git 仓库、Helm Chart 和 CI/CD 流水线里的声明式 YAML 清单，以及外部团队用 `client-go` 写好的自动化调用脚本。

第二个持有者是已经静静躺在 `etcd` 数据库里的几百个存量 `GPUNodePool` 对象，它们依然按照半年前的 `v1alpha1` 形状序列化存储，里面清清楚楚带着老字段 `migConfig` 和 `gpuModel`。

第三个持有者，才是你自己刚刚发版重启的新控制器二进制程序里的 Go 结构体和 `Informer` 本地缓存。

如果此时你直接把 CRD 的 Schema 改成了新字段名却不保留兼容转换，三方持有者之间立刻会发生灾难性的语义撕裂：业务方 CI 流水线拿着老 Helm Chart 执行 `kubectl apply`，如果开了未知字段拒绝会直接报错中断发布，如果走了隐式裁剪则会把老字段悄无声息扔掉；更危险的是，新控制器升级拉起后按照新 Go 结构体反序列化 `etcd` 里的旧对象时，老字段落在结构体映射之外被当场丢弃，控制器会误以为所有节点池的 `mig.mode` 都是空的默认值，随即下发指令把正在跑线上推理任务的几百张 GPU 卡全部按默认值重切一遍，引发全集群掉卡事故，而整个过程在控制器日志里连一行报错都找不到。

除了存量对象丢数据，CRD 多版本机制里还藏着一个连很多资深平台工程师都会忽略的「版本优先序陷阱」。

当你兴致勃勃地给原本只有 `v1alpha1` 的 CRD 补上一个 `v1beta1` 或 `v1` 版本并放进 `spec.versions` 数组时，你可能会下意识以为：只要我把 `v1alpha1` 依然排在数组第一个位置，运维人员日常敲 `kubectl get gnp` 看到的就还是熟悉的 `v1alpha1` 视图吧？

事实恰恰相反。`kube-apiserver` 在计算一个 CRD 的默认首选版本（Preferred Version）时，根本不看 `spec.versions` 数组里的书写顺序，而是严格按照版本号的稳定级别和分段数字大小在内部排序：所有 GA 版本（如 `v1`、`v2`、`v10`）永远排在 Beta 版本（如 `v3beta1`）前面，Beta 版本永远排在 Alpha 版本前面，同级别再按主版本号与次版本号从大到小比较，只有不遵循规范的自定义字符串（如 `foo10`）才会落到最后，而且这个排序只覆盖 `served: true` 的激活版本。

我们可以通过一段命令行输出直观看到添加 `v1` 前后客户端默认解析出来的版本究竟发生了什么变化：

```bash
$ kubectl get --raw /apis/compute.example.com | jq '.versions'
[
  { "groupVersion": "compute.example.com/v1", "version": "v1" },
  { "groupVersion": "compute.example.com/v1beta1", "version": "v1beta1" },
  { "groupVersion": "compute.example.com/v1alpha1", "version": "v1alpha1" }
]

$ kubectl get gnp train-pool-a -n gpu-workloads -o jsonpath='{.apiVersion}{"\n"}'
compute.example.com/v1
```

可以看到，上面哪怕你在 YAML 里把 `v1alpha1` 写在最前面、哪怕集群里所有老对象当初都是用 `v1alpha1` 创建的，只要你在 CRD 里新加了一个 `v1` 并把 `served` 设为 `true`，Discovery 发现接口返回的 `preferredVersion` 就已经瞬间切换成了 `compute.example.com/v1`。

这意味着所有不带显式版本号的 `kubectl get`、`kubectl explain` 甚至动态客户端请求，从那一秒起都会自动改走 `v1` 视图。如果 `v1` 的校验比 `v1alpha1` 更严格，或者转换链路根本还没铺通，老用户的常规操作会在毫无心理准备的情况下立刻大面积撞墙。

如果你在切换过渡期里需要临时绕开默认首选版本、显式按老版本查看对象，必须在命令行里把全称写完整，借助 `<resource>.<version>.<group>` 格式指定精确路由：

```bash
$ kubectl get gpunodepools.v1alpha1.compute.example.com train-pool-a -n gpu-workloads -o yaml
apiVersion: compute.example.com/v1alpha1
kind: GPUNodePool
metadata:
  name: train-pool-a
  namespace: gpu-workloads
spec:
  gpuModel: A100
  replicas: 16
  migConfig: 1g.10gb*7
```

从这条输出里你还可以推导出一条非常关键的兼容性原则：Kubernetes 上游 SIG Architecture 在《API Changes》规范里要求，一旦某个资源进入 `v1beta1` 乃至 `v1`（GA）阶段，就不能随意删除字段或破坏已有语义，而且版本从宣布弃用到彻底移除必须留足跨度以保住下游客户端的升级窗口；哪怕是内部自研 Operator，只要向其他业务团队开放了 YAML 接入权，也应该遵守同样的版本稳定性契约。

也正因为 GA 版本的兼容性包袱如此沉重，工程团队在规划新特性时千万不要一上来就把处女版直接命名为 `v1`。正确的节奏是让新设计先以 `v1alpha1` 跑通核心概念验证，接着在接口结构趋于稳定但仍保留调整余地时晋升为 `v1beta1` 收集真实业务反馈，等到字段命名、子资源和校验规则经过一两个季度的生产考验后再正式挂上 `v1`——如果急着在第一天就打出 `v1` 标签，一旦三个月后发现某个顶层字段设计有硬伤，就只能被迫开到 `v2` 并承担高昂的长期兼容债务。

同样值得在架构阶段看清的是第三个持有者——控制器缓存、客户端持久化补丁与 `apiVersion` 之间的隐蔽耦合。我们在第一篇文章里拆解过，`controller-runtime` 的 `Informer` 缓存是严格按照 `GroupVersionKind`（GVK）切分存储桶的：当 CRD 多出一个 `v1` 版本之后，`v1alpha1.GPUNodePool` 和 `v1.GPUNodePool` 在 Go 类型系统和本地缓存眼里是两个完全不同的结构体，千万不能在同一个控制器里同时给两个版本分别挂一套 `Reconcile` 状态机，否则同一个池子会被两套逻辑来回撕扯。

除此之外，那些还在使用传统客户端 `kubectl apply`（而非 Server-Side Apply）的发布流水线，会在对象的 `metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"]` 里原样存下一整份当年提交的 `v1alpha1` JSON 快照；一旦集群升到 `v1` 且运维直接把流水线里的 YAML 改成 `v1` 继续跑客户端 `kubectl apply`，命令在本地拿新的 `v1` 配置去和注解里留存的老 `v1alpha1` 字段结构做三方合并计算补丁时，很容易因为字段路径改名而生成错误的删除补丁把关键字段抹掉，这也是演进多版本时推荐同步切向 Server-Side Apply 的深层原因。

## 结构化 Schema 裁剪与原生 CEL 校验：不写一行 Webhook 代码的防线

想稳稳接住后续的多版本演进，第一步必须先把单版本内的结构防线守住，这就是 `apiextensions.k8s.io/v1` 强制要求的「结构化 Schema（Structural Schema）」与原生 CEL 表达式校验。

我们在第一篇文章里已经看到，在现代 Kubernetes 中提交 CRD 时，`apiextensions-apiserver` 会强迫你提供一份符合严格规范的 `openAPIV3Schema`：树状结构里的每一个节点（除了少数特例）都必须明确给出 `type` 字段，绝不允许在同一层把 `properties` 和 `additionalProperties` 混用，更不允许使用模糊的 `anyOf` / `oneOf` 绕开类型检查。

之所以社区在 `v1` CRD 标准里立下看似刻板的规矩，就是为了换取两项保命能力：服务端自动裁剪（Pruning）与版本安全转换的前提保障。

所谓裁剪，指的是客户端提交 JSON 或 YAML 时如果携带了未在当前版本 `openAPIV3Schema` 中声明的字段，API Server 会直接将其剥离丢弃，绝不放行进 `etcd`；除非你在某一层子树上显式加上 `x-kubernetes-preserve-unknown-fields: true`，否则任何拼写错的字段（比如把 `replicas` 敲成 `repicas`）根本存不进去。

不过，裁剪机制是一把不折不扣的双刃剑，它同样会在跨版本读取或客户端「读改写」的瞬间悄无声息地吃掉配置。

举个例子：假设新版 `v1` CRD 增加了 `spec.drainPolicy.maxUnavailable` 字段，而某位运维人员手头还在用老脚本按 `v1alpha1` 读出对象、修改 `replicas` 后再 `apply` 回去；因为 `v1alpha1` 的 Schema 里并没有定义 `drainPolicy`，服务端在转换视图或处理写回时就会顺手把 `drainPolicy` 裁成空白，于是新功能配置莫名其妙就从集群里消失了。

顺着这个底层逻辑往下推，关于 Schema 演进还有两条几乎每年都有人踩中的硬坑，必须在这里一次立清楚规矩。

第一条规矩是：新增可选字段时，绝对不要在同一个版本周期里把它同时设为 `required`（必填）。

原因很直白：Schema 校验发生在写入路径上，而读取路径并不重新做 `required` 校验。当你把一个新字段设为 `required` 并成功更新 CRD 之后，集群里原本已经存在的老对象由于缺少这个字段，在平时 `kubectl get` 时看似风平浪静，可一旦业务方仅仅想调整一下无关的 `replicas` 或者给对象打个注解，整份对象的写校验就会因为缺少那个新必填字段而被当场拒绝。

第二条规矩更加反直觉：在 OpenAPI Schema 里给字段加上 `default` 默认值，并不会自动回填进 `etcd` 里的存量对象。

在 `apiextensions-apiserver` 的源码实现里，CRD 默认值只在三个时机在内存中即时填充：写请求进入服务端时按请求版本填充、从 `etcd` 读出老对象返回时按存储版本填充、以及 Mutating 准入插件改写对象后补充填充。注意第二处——读取老对象时你在 `kubectl get -o yaml` 屏幕上看到的默认值只是 API Server 临时在返回包里贴上去的视图，只要没有触发过一次真实的持久化写入，`etcd` 底层存储的字节流里压根就没有这个字段。

第三条规矩直接决定多人协同修改时数组和映射会不会互相抹除：在定义结构化嵌套对象列表和条件数组时，务必配套加上 `x-kubernetes-list-type: map` 和 `x-kubernetes-list-map-keys` 元数据注解（如 `status.conditions` 按 `type` 对齐），而在定义自由键值对映射（如 `spec.nodeSelector`）时也应明确声明 `x-kubernetes-map-type: granular` 或默认的原子合并语义。我们在 [[云原生/Kubernetes核心原理与架构/04 声明式 API 的真正含义——从 kubectl apply、PATCH 合并到 Server-Side Apply|04 声明式 API 的真正含义]] 里讲过，CRD 并不支持内置资源硬编码在 Go 结构体里的 Strategic Merge Patch，只有当 Schema 里通过这些结构化列表与映射注解指明了主键边界，Server-Side Apply（SSA）和 `client.Apply` 才能做到不同管理者各自只管自己的元素而不把对方整段覆盖抹光。

搞清了 Schema 的结构化基线与默认值陷阱，接下来就轮到现代 Kubernetes 扩展开发里最省事、也最值得大力普及的核心武器登场了：**CRD 原生 CEL（Common Expression Language）校验规则 `x-kubernetes-validations`。**

在 Kubernetes v1.25 引入、v1.29 正式进入 GA 稳定版之前，OpenAPI Schema 的表达能力非常有限：它只能管住单个字段的类型、正则、最大最小值和枚举集合，却根本表达不了下面这三类再常见不过的业务约束：

1. 跨字段依赖：比如在 `GPUNodePool` 里，当 `spec.mig.mode == "single"` 时，必须同时填写合法的 `spec.mig.profile`；当 `spec.gpuModel == "H100"` 时，`replicas` 不得小于 `8`；
2. 字段不可变性（Immutability）：比如节点池一旦创建，底层绑定的显卡型号 `spec.gpuModel` 就不允许用户中途原地修改，只能新建节点池迁移；
3. 状态转移约束：比如为了防止运维手滑把百卡训练池缩成零，规定单次更新不允许把 `replicas` 缩减到原值的 `50%` 以下。

在过去，为了拦住这三条规则，工程团队几乎别无选择，只能专门写一个 Go 语言服务，配齐 TLS 证书、Service、Deployment 和 `ValidatingWebhookConfiguration` 上线到集群里。可正如我们在 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|06 API Server 安全与准入防线]] 里剖析过的那样，外部 Webhook 在写入路径上多了一次同步 HTTPS 网络跳转，不仅运维成本极高，一旦 Webhook 自己宕机或证书过期还会引发控制面死锁。

而在现代 CRD 开发中，你只需要在 Schema 节点或 Go 结构体的 Kubebuilder 注释里写上几行 `x-kubernetes-validations` 规则，API Server 就会在加载 CRD 时把这些 CEL 表达式预编译为进程内字节码，并在每次写入准入阶段以微秒级的纯内存计算完成全部检查，真正做到**不写一行外部 Webhook 代码就能守住不可变字段校验与跨字段依赖检查**。

在实际项目代码里，我们通常不会去手写几十行嵌套的 OpenAPI YAML，而是直接在 Go 结构体上方用 `+kubebuilder:validation:XValidation` 标记声明，再交给 `controller-gen` 自动生成最终 CRD 清单：

```go
// +kubebuilder:validation:XValidation:rule="self.gpuModel == oldSelf.gpuModel",reason=FieldValueForbidden,fieldPath=".gpuModel",message="spec.gpuModel is immutable once GPUNodePool is created"
// +kubebuilder:validation:XValidation:rule="self.gpuModel != 'H100' || self.replicas >= 8",reason=FieldValueInvalid,fieldPath=".replicas",messageExpression="'H100 pool requires at least 8 replicas, got ' + string(self.replicas)"
// +kubebuilder:validation:XValidation:rule="self.replicas * 2 >= oldSelf.replicas",reason=FieldValueForbidden,fieldPath=".replicas",messageExpression="'cannot shrink replicas by more than 50% in one update (old=' + string(oldSelf.replicas) + ', new=' + string(self.replicas) + ')'"
type GPUNodePoolSpec struct {
	// +kubebuilder:validation:Enum=A100;H100;L40S
	GPUModel string `json:"gpuModel"`

	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=512
	Replicas int32 `json:"replicas"`

	// +optional
	// +kubebuilder:validation:Enum=dedicated;spot
	PoolTier string `json:"poolTier,omitempty"`

	MIG MIGConfig `json:"mig"`
}
```

经过 `make manifests`（底层调用 `controller-gen crd`）编译后，上面的 Go 结构体标记就会自动展开成下面这份包含完整 `x-kubernetes-validations` 的 `GPUNodePool` v1 CRD 片段：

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
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              required: ["gpuModel", "replicas", "mig"]
              x-kubernetes-validations:
                - rule: "self.gpuModel == oldSelf.gpuModel"
                  reason: "FieldValueForbidden"
                  fieldPath: ".gpuModel"
                  message: "spec.gpuModel is immutable once GPUNodePool is created"
                - rule: "self.gpuModel != 'H100' || self.replicas >= 8"
                  reason: "FieldValueInvalid"
                  fieldPath: ".replicas"
                  messageExpression: "'H100 pool requires at least 8 replicas, got ' + string(self.replicas)"
                - rule: "self.replicas * 2 >= oldSelf.replicas"
                  reason: "FieldValueForbidden"
                  fieldPath: ".replicas"
                  messageExpression: "'cannot shrink replicas by more than 50% in one update (old=' + string(oldSelf.replicas) + ', new=' + string(self.replicas) + ')'"
                - rule: "!oldSelf.hasValue() || !has(oldSelf.value().poolTier) || (has(self.poolTier) && self.poolTier == oldSelf.value().poolTier)"
                  optionalOldSelf: true
                  fieldPath: ".poolTier"
                  message: "spec.poolTier cannot be changed or removed once set"
              properties:
                gpuModel:
                  type: string
                  enum: ["A100", "H100", "L40S"]
                replicas:
                  type: integer
                  minimum: 1
                  maximum: 512
                poolTier:
                  type: string
                  enum: ["dedicated", "spot"]
                mig:
                  type: object
                  required: ["mode"]
                  x-kubernetes-validations:
                    - rule: "self.mode != 'single' || (has(self.profile) && size(self.profile) > 0)"
                      fieldPath: ".profile"
                      message: "spec.mig.profile must be specified when spec.mig.mode is single"
                  properties:
                    mode:
                      type: string
                      enum: ["off", "single"]
                    profile:
                      type: string
                      maxLength: 32
```

这段配置里藏着五处实战中极其好用的 CEL 精巧设计，值得逐行嚼透。

第一处是状态转移规则（Transition Rules）的默认跳过机制与 `optionalOldSelf: true` 的差异。上面第一条和第三条规则引用了 `oldSelf`，在默认情况下（未开启 `optionalOldSelf`），Kubernetes 会自动在 `CREATE` 请求时跳过包含 `oldSelf` 的规则，只在更新且新旧两版在该父节点上都存在值时才执行比较；而第四条针对可选字段 `poolTier`（可能在旧对象里不存在）的规则加上了 `optionalOldSelf: true`，这时 `oldSelf` 会变成 CEL 的可选类型（Optional Type），允许你在创建时或旧对象原本没配 `poolTier` 时安全地用 `oldSelf.hasValue()` 放行首次赋值，一旦赋值后再想修改或清空就会被立刻拦截。

第二处是 `fieldPath` 和 `reason` 的精准锚定。如果不写 `fieldPath`，整条 `spec` 规则报错时只会指着 `spec` 根节点让调用方一头雾水；加上 `fieldPath: ".replicas"` 和 `reason: "FieldValueForbidden"` 后，无论是 `kubectl` 终端还是前端平台表单，都能把红框直接定位到 `spec.replicas` 具体字段上，并且返回机器可识别的规范错误码。

第三处是 `messageExpression` 动态错误提示，它允许用 CEL 表达式直接把当前提交的值和旧值拼进错误文案里（注意在同一个规则里 `message` 和 `messageExpression` 不要同时混用）。

让我们用一次真实违例更新测试一下这套纯进程内 CEL 防线的拦截效果：

```bash
$ kubectl patch gnp train-pool-a -n gpu-workloads --type=merge -p '{"spec":{"replicas":2}}'
The GPUNodePool "train-pool-a" is invalid:
* spec.replicas: Forbidden: cannot shrink replicas by more than 50% in one update (old=16, new=2)
* spec.replicas: Invalid value: "integer": H100 pool requires at least 8 replicas, got 2
```

你可以看到，客户端根本不需要集群里运行任何 Webhook Pod，两条跨字段校验与状态转移约束就已经直接在 `kube-apiserver` 的 `422 Invalid` 响应里精准并排返回，把错误路径和动态新旧数值交代得清清楚楚。

为了把刚才讲过的 Schema 裁剪、默认值注入和原生 CEL 校验放进同一条请求管线里对齐时序，我画出了下面这张数据流图：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    REQ["1. 客户端提交 CREATE / UPDATE<br/>（经转换逻辑映射至目标版本视图）"] --> PRUNE["2. Structural Schema 未知字段裁剪<br/>（剔除未声明键，preserve-unknown 除外）"]
    PRUNE --> DEF["3. 内存默认值填充<br/>（仅作用于当前请求/返回视图）"]
    DEF --> TYPE["4. 基础 OpenAPI v3 校验<br/>（type / enum / required / min-max）"]
    TYPE --> CEL["5. 进程内 CEL x-kubernetes-validations<br/>（校验 self、oldSelf 转移约束与跨字段）"]
    CEL -->|"全部规则返回 true"| ETCD[("6. 序列化为 storage 版本写入 etcd")]
    CEL -->|"任一规则返回 false"| ERR["直接返回 422 Invalid<br/>附带 fieldPath / reason / messageExpression"]

    classDef in fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef pipe fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class REQ in
    class PRUNE,DEF,TYPE,CEL pipe
    class ETCD ok
    class ERR bad
```

图 1 CRD 请求穿过 Schema 裁剪、默认值填充与原生 CEL 校验管线

从上图中不难看出，CRD 内置的 CEL 校验在流程上紧紧贴在基础 OpenAPI 类型检查之后、写入 `etcd` 之前，整个求值过程完全不离开 `apiextensions-apiserver` 进程内存。

当然，免费的性能红利背后也立着三道清晰的边界，动笔写复杂规则前必须提前摸清。

第一道边界是「视野仅限单个对象内部」：CRD 里的 `x-kubernetes-validations` 只能访问 `self` 和 `oldSelf`，它看不见集群里的其他 `Node`、`ConfigMap` 或配额对象，也不能访问当前请求者身份 `request.userInfo`；如果你需要跨对象查引用、按用户角色豁免管理员或者注入复杂默认值，就必须交给集群级的 `ValidatingAdmissionPolicy`/`MutatingAdmissionPolicy`（见 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|06 API Server 安全与准入防线]]）或外部准入 Webhook。

第二道边界是「静态计算成本预算（Estimated Cost）」：`apiextensions-apiserver` 在加载 CRD 时会对每条 CEL 表达式执行一次最坏复杂度静态估算，单条规则与整张 CRD 都有严格的计算预算上限。如果你对着一个没有设置 `maxItems` 的数组、没有 `maxProperties` 的 Map 或者没有 `maxLength` 的字符串写 `all()`、`exists()` 或正则匹配，估算器会按超大默认上限乘出天文数字，直接导致你的 CRD 在 `kubectl apply` 阶段就被服务端拒绝：

```bash
$ kubectl apply -f unbounded-cel-crd.yaml
The CustomResourceDefinition "gpunodepools.compute.example.com" is invalid:
* spec.validation.openAPIV3Schema.properties[spec].x-kubernetes-validations[0].rule: Forbidden: rule exceeds budget, estimated cost 10485760 exceeds limit 1000000
```

因此，只要字段上挂了遍历或字符串运算型的 CEL 规则，就必须顺手给对应数组、Map 或字符串补上 `maxItems`、`maxProperties`、`maxLength` 明确封顶，既压低了静态估算分值，也保护了控制面内存不被恶意超大对象打穿。

第三道边界是「规则随 CRD 版本走，不会自动跨版本生效」：你在 `v1` Schema 里写下的 CEL 规则只会在通过 `v1` 创建或经过转换落地成 `v1` 视图写入时触发检查。如果 `v1alpha1` 的 Schema 里没加对应规则且走错了无转换透传，老版本入口照样可能放进不合规字段；所以一旦启用了新的 CEL 约束，记得同步评估老版本入口是否需要对齐或配合转换服务收敛。此外，在编写 CEL 时还必须留意内置的成本估算与空指针防护细节：所有用到 `oldSelf` 的状态转移规则，默认在 `CREATE` 创建阶段不会运行，唯有加上 `optionalOldSelf: true` 才会在创建和旧值缺失时触发求值，此时必须先写 `oldSelf.hasValue()` 判断再调用 `oldSelf.value()`，否则一旦在未赋值字段上直接解引用就会在服务端直接报错。

## 多版本并存的状态机：served、storage、deprecated 与 storedVersions

单版本内部的结构防护打牢之后，接下来就必须正面解决不可避免的「结构性重构」场景：当确实需要把 `v1alpha1` 的平铺字符串 `migConfig` 拆成 `v1` 的嵌套对象 `mig` 时，CRD 到底靠哪几个开关让新旧版本在集群里安全共存呢？

翻开 `apiextensions.k8s.io/v1` 的 `CustomResourceDefinition` 规范，负责控制多版本生命周期的核心状态位其实一共只有四个，其中三个写在 `spec.versions[]` 下，还有一个最容易被人忽略、却握着生杀大权的状态位藏在 `status` 里。

第一个开关是 `served`（布尔值）。它的语义极其单纯：决定 `kube-apiserver` 要不要为这一版注册对应的 HTTP REST 端点（例如 `/apis/compute.example.com/v1alpha1/namespaces/<ns>/gpunodepools`）。

一个 CRD 可以同时把多个版本的 `served` 设为 `true`，这意味着客户端可以同时用 `v1alpha1`、`v1beta1` 和 `v1` 来读写同一份池子资源；相反，一旦把某版的 `served` 置为 `false`，该版本的接口端点立刻注销，所有指向该版本的请求都会在毫秒内收到 `404 Not Found`。因为 `served: false` 不涉及任何底层数据改写且随时可以改回 `true`，它是版本退场阶段零副作用的「入口熔断闸门」——而且很有意思的一点是，当某个版本设为 `served: false` 时，CRD 甚至允许它暂时不挂 Schema，而所有 `served: true` 的版本必须拥有完整结构化 Schema，防止关闭检验后变成全字段裁剪。

第二个开关是 `storage`（布尔值）。它的语义和 `served` 完全正交，决定自定义对象真正落盘写入 `etcd` 时到底采用哪一版的 JSON/Protobuf 格式进行序列化。

**关于 `storage` 有一条服务端强制铁律和一条经常被误解的运行事实：全量 `spec.versions` 里有且仅有一个版本允许把 `storage` 设为 `true`；而切换 `storage` 这个动作本身，绝对不会自动把 `etcd` 里的存量对象迁移重写成新格式。**

也就是说，昨天你用 `v1alpha1` 创建的三百个 `GPUNodePool` 依然按照 `v1alpha1` 的字节结构躺在 `etcd` 里，今天你把 `storage: true` 切到了 `v1`，新建对象开始按 `v1` 格式写入 `etcd`，但那三百个老对象除非重新经历一次持久化写操作，否则还会继续保持 `v1alpha1` 的序列化形态。另外尽管服务端校验代码只硬性检查「恰好存在一个 `storage: true`」，在工程纪律上我们必须永远确保 `storage` 所在的版本同时开启了 `served: true`——否则存储在 `etcd` 里的真实表示连访问端点都没有，排障时连读出原貌都无从谈起。

第三个开关是 `deprecated`（布尔值）以及配套的 `deprecationWarning` 字符串。这是一个极其轻量的「告示牌」机制：把 `v1alpha1` 标为 `deprecated: true` 后，任何访问该版本的客户端都会在 HTTP 响应头里收到一条 `Warning` 信息，`kubectl` 也会在标准错误输出里打印这段自定义提示语，引导业务方迁往 `v1`。

需要明确的是，`deprecated: true` 不会拦截任何请求、不改变序列化格式，也不影响任何读写行为；千万不要把它当成「可以安全删版本」的依据，真正要看还有多少流量没迁走，得去查 API Server 的 `apiserver_request_total` 指标和审计日志里按版本拆分出来的请求分布：

```promql
sum(rate(apiserver_request_total{group="compute.example.com",resource="gpunodepools"}[5m])) by (version, verb)
```

只有当你连续观察这条按 `version` 分组的监控曲线，确认 `v1alpha1` 的 `GET`、`LIST`、`CREATE`、`UPDATE` 速率真正归零（或只剩下几个已知的待通知调用方），才能把下一步关闭入口的动作提上日程。

第四个字段，也是整个 CRD 多版本机制里最常被跳过、却卡住无数团队升级脚步的真正大闸门，就是 `status.storedVersions`。

`status.storedVersions` 是一个由 `apiextensions-apiserver` 自动维护的字符串切片，记录了这个 CRD 自创建以来，曾经有哪些版本被作为 `storage` 版本用来往 `etcd` 里写入过数据。只要你把 `storage: true` 从 `v1alpha1` 切换到了 `v1`，API Server 就会自动把 `v1` 追加到原先的列表里，使 `status.storedVersions` 变成 `["v1alpha1", "v1"]`。

它之所以能直接卡死你的升级操作，是因为服务端对 CRD 更新有一条写死在源码里的硬校验： **`status.storedVersions` 中列出的每一个版本，都必须依然出现在 `spec.versions` 列表里，否则修改 CRD 的请求会被直接拒绝。** 换句话说，只要 `v1alpha1` 还躺在这个状态列表里，哪怕你早已把所有代码升级到了 `v1`，你依然删不掉 `v1alpha1` 的版本定义。

为了把这四个状态位各自的位置、合法基数、即时效果与踩错后果一次摆明，我把它们整理成了下面这张对照表：

| 状态位或开关 | 所在位置 | 合法数量约束 | 修改后的即时效果 | 误操作引起的典型线上故障 |
| :--- | :--- | :--- | :--- | :--- |
| `served` | `spec.versions[]` | 允许多个为 `true` | 注册或注销该版本的 REST 路由与 Discovery 条目 | 在客户端未迁完前误置为 `false`，导致旧脚本全线报 `404 Not Found` |
| `storage` | `spec.versions[]` | 必须恰好一个为 `true` | 新写与更新对象按新版本落盘，存量对象不动 | 未配好双向转换就切换 `storage`，引发跨版本读取脏数据或直接失败 |
| `deprecated` | `spec.versions[]` | 允许多个为 `true` | 响应附带 HTTP `Warning` 告警头，零功能拦截 | 误以为已下线版本，未查指标直接删版本引起业务中断 |
| `storedVersions` | `status` | 随存储切换历史自动累积 | 标识 `etcd` 现存版本范围，充当删版本的硬闸门 | 未迁移存量对象清理该列表，直接删旧版本被 `kube-apiserver` 拒绝 |

搞定了四个状态位之后，还有一个让团队在评审方案时经常吵翻天的架构决策：面对具体的字段变更需求，究竟什么时候可以留在原版本里静悄悄加字段，什么时候必须咬牙开新版本、写转换服务、甚至干脆换一个 API Group 重起炉灶？

把真实工程里会遇到的全部五种变更形态摊开对比，每一种的代价账和判定线其实非常分明：

| 演进场景类别 | 是否新开版本 | 是否上转换 Webhook | 是否迁移存量对象 | 核心工程代价 | 适用与禁用判据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 仅新增可选字段 | 不必 | 不必（`None` 够用） | 不必（加字段别急着设 `required`） | 旧客户端「读改写」可能裁剪新字段 | 新旧语义与结构完全兼容；新增字段可接受缺省行为 |
| 升级稳定性等级且字段一致 | 必须（如 `v1beta1` 到 `v1`） | 不必（`strategy: None`） | 建议迁移（为将来摘除 beta 做准备） | `kubectl` 首选版本自动切换带来更严校验 | 字段名与结构树完全相同，仅移除实验标记或收紧规范 |
| 新增字段并重构嵌套结构 | 必须 | 必须（双向无损映射） | 必须，否则旧对象读写持续依赖 Webhook | 需维护双向转换服务、TLS 证书与往返单测 | 同一领域信息更换结构表达，如字符串 DSL 拆成结构化对象 |
| 彻底删除既有字段 | 必须（跨两个周期） | 迁移期必需 | 必须在正式移除 Schema 前完成 | 需先经过一个版本周期的 `deprecated` 与停用观测 | 确认旧字段已被新结构完全取代，防止裁剪引起静默失忆 |
| 同名改语义或彻底重构模型 | 强烈建议改名或换 Group | 转换服务无法识别「同名异义」 | 换 Group 需专门编写外部搬运控制器 | 两套 CRD 并存或新旧字段短暂共存 | 避免同名字段含义反转（如超时从整节点改成单卡） |

这张表里最需要格外警惕的其实是倒数第二行「同名改语义」和最后一行「跨 Group 整族重写」。如果结构完全没变却把一个超时字段的语义从「整节点排水超时」偷偷改成「单卡重配超时」，任何 Schema 校验和转换程序都看不出差异，上线后直接把八卡节点排空时间拉长八倍——碰到这种需求，最稳妥的解法不是复用旧字段名，而是直接新增两个清晰字段 `nodeDrainTimeoutSeconds` 与 `deviceResetTimeoutSeconds` 让它们平滑共存。

而当业务重构大到两个版本的领域模型彻底不兼容，甚至资源归属权从一个平台团队移交给另一个团队时，就只能走最后一行「更换 `spec.group` 重起炉灶」路线了。但这里有一条经常被误判的约束必须写死：CRD 的 `Conversion Webhook` 只在同一个 CRD 内部的不同版本之间生效，**`kube-apiserver` 永远不会在两个不同 `group` 的 CRD 之间做任何自动转换**。换组等于发布一套全新 API，必须配套开发一个同时监听旧组与新组对象的显式数据搬运控制器，才能完成零停机迁移。

除了 `spec` 字段演进，多版本并存时还有两处很容易遗漏的附属配置陷阱，分别是 `status.observedGeneration` 和子资源 `subresources`/`additionalPrinterColumns`。我们在 [[云原生/Operator与控制面扩展/02 Reconcile 的幂等设计——状态机、Conditions、ObservedGeneration 与错误退避|02 Reconcile 的幂等设计]] 里讲过，`metadata.generation` 由 API Server 维护且在转换期间不允许 Webhook 改动，但 `status.observedGeneration` 是写在 CRD Status Schema 里的自定义字段：如果你只在 `v1` 的 Schema 里定义了 `observedGeneration` 却忘了在 `v1alpha1` 加上它（或者转换函数里忘了拷贝 `Status` 字段），那么所有依然用 `v1alpha1` 观察池子的老客户端都会看到 `observedGeneration` 永远缺失，误以为控制器已经彻底停止协调。

同样地，在 `apiextensions.k8s.io/v1` 里，`subresources`（含 `status` 与 `scale`）和 `additionalPrinterColumns` 都是挂在 `spec.versions[]` 单个版本对象下面的局部配置，而不是整个 CRD 全局共享的字段：一旦你在新增 `v1` 版本时忘记把 `status: {}` 子资源开关一起复制进 `v1` 条目下，切过去之后控制器调 `r.Status().Patch` 就会立刻收到 `404 Not Found`，甚至连 `kubectl get` 默认展示出来的列也会随着首选版本切到 `v1` 而突然消失。

## Conversion None vs Webhook：ConversionReview 协议、Hub 模型与失效爆炸半径

只要同一个 CRD 里出现了一个以上 `served: true` 的版本，或者 `status.storedVersions` 里还残留着和当前 `storage` 不一致的历史版本，读写路径上就必然出现「请求版本不等于存储版本」的时刻，而站在中间完成形态翻译的，就是 `spec.conversion` 转换机制。

我们先顺着一次普通的 `GET` 读取和 `PUT` 写入请求，把 `kube-apiserver`、外部 `Conversion Webhook` 和 `etcd` 之间的按需转换流转看清楚。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    C_R["客户端用 v1alpha1 发起 GET / LIST / WATCH"] --> API["kube-apiserver"]
    C_W["客户端用 v1alpha1 发起 CREATE / UPDATE"] --> API
    API --> READ_E["从 etcd 读出字节流（假设存储版本为 v1）"]
    READ_E --> CHK_R{"读出对象的存储版本 == 客户端请求版本？"}
    CHK_R -->|"相等"| RET_R["直接反序列化返回给客户端"]
    CHK_R -->|"不等"| CONV_R{"检查 spec.conversion.strategy"}

    API --> CHK_W{"写入请求的请求版本 == 当前 storage 版本？"}
    CHK_W -->|"相等"| WRITE_E["经 Schema 与 CEL 校验后写入 etcd"]
    CHK_W -->|"不等"| CONV_W{"检查 spec.conversion.strategy"}

    CONV_R -->|"None"| NONE["仅原地改写 apiVersion 字符串<br/>字段不匹配时触发未知字段静默裁剪"]
    CONV_W -->|"None"| NONE
    CONV_R -->|"Webhook"| WH["发送 HTTPS POST ConversionReview<br/>按批次转换每个对象并严格保序"]
    CONV_W -->|"Webhook"| WH

    WH -->|"写路径转换至 v1"| WRITE_E
    WH -->|"读路径转换至 v1alpha1"| RET_R

    classDef client fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef danger fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef safe fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class C_R,C_W,API client
    class CHK_R,CHK_W,CONV_R,CONV_W gate
    class NONE danger
    class READ_E,RET_R,WRITE_E,WH safe
```

图 2 请求版本与存储版本不一致时的按需双向转换路径

从上图中不难看出，Kubernetes 官方提供的转换策略只有两种：`None` 和 `Webhook`。

当你在 CRD 里保留默认设置 `strategy: None` 时，API Server 不会联系任何外部服务，它能做的唯一动作就是把对象的 `apiVersion` 字符串原地改写成目标版本。如果 `v1beta1` 升级到 `v1` 时两版字段结构完全一模一样，`strategy: None` 确实是零延迟、零运维成本的最佳选择；可一旦两版字段名字哪怕差了一个嵌套层级，`None` 就不会报错，而是直接把 `apiVersion` 改完后把认不出来的旧字段静默裁光，把一个只有空字段的「残废对象」端到客户端和控制器面前。

这就意味着，**只要两个版本存在字段重命名或结构拆改，你就必须启用 `strategy: Webhook`，把一个独立的 HTTPS 转换服务接入 `kube-apiserver` 的核心请求链路上。**

我们来看一眼 `kube-apiserver` 实际向这个 Webhook 发起的 `ConversionReview`（`apiextensions.k8s.io/v1`）请求体和响应体到底长什么样：

```json
{
  "apiVersion": "apiextensions.k8s.io/v1",
  "kind": "ConversionReview",
  "request": {
    "uid": "7a9b4c2d-3e1f-48a2-9c5b-0d8e7f6a1b23",
    "desiredAPIVersion": "compute.example.com/v1",
    "objects": [
      {
        "apiVersion": "compute.example.com/v1alpha1",
        "kind": "GPUNodePool",
        "metadata": {
          "name": "train-pool-a",
          "namespace": "gpu-workloads",
          "uid": "9c4f2b18-6d3a-41b2-8f12-7e91c4a08b22",
          "resourceVersion": "81231"
        },
        "spec": {
          "gpuModel": "A100",
          "replicas": 16,
          "migConfig": "1g.10gb*7"
        }
      }
    ]
  }
}
```

拿到这份请求之后，转换服务必须把 `objects` 切片里的每一个对象逐个翻译成 `desiredAPIVersion` 要求的格式，并严格按如下 JSON 协议返回响应：

```json
{
  "apiVersion": "apiextensions.k8s.io/v1",
  "kind": "ConversionReview",
  "response": {
    "uid": "7a9b4c2d-3e1f-48a2-9c5b-0d8e7f6a1b23",
    "result": {
      "status": "Success"
    },
    "convertedObjects": [
      {
        "apiVersion": "compute.example.com/v1",
        "kind": "GPUNodePool",
        "metadata": {
          "name": "train-pool-a",
          "namespace": "gpu-workloads",
          "uid": "9c4f2b18-6d3a-41b2-8f12-7e91c4a08b22",
          "resourceVersion": "81231"
        },
        "spec": {
          "gpuModel": "A100",
          "replicas": 16,
          "mig": {
            "mode": "single",
            "profile": "1g.10gb",
            "count": 7
          }
        }
      }
    ]
  }
}
```

读懂这套 `ConversionReview` 契约时，有三条服务端硬规矩绝不能踩线：第一，`response.uid` 必须原封不动回填 `request.uid`，并且 `convertedObjects` 的数组长度和元素顺序必须与请求 `objects` 一一对应；第二，转换服务在改写对象时，对 `metadata` 只有 `labels` 和 `annotations` 的修改权限，绝对不能修改 `name`、`namespace`、`uid` 或 `generation` 等核心元数据，否则 API Server 会整批拒收；第三，如果某个对象解析失败（例如 `migConfig` 语法坏掉了），必须把 `result.status` 置为 `Failed` 并带上清晰错误信息，绝不能为了「保活」把没转换的原对象塞回去充数。

在编码侧，`controller-runtime` 并没有让开发者去徒手解析 `ConversionReview` 原始 JSON，而是提供了一套非常优雅的 **Hub-and-Spoke（星型中枢）** 接口模型，只靠两个接口就把 $N$ 个版本两两组合所需的 $N(N-1)$ 条转换路径直接压降成 $2(N-1)$ 条双向转换函数：

```go
// v1/gpunodepool_conversion.go —— 选定存储版本 v1 作为转换中枢 Hub
func (*GPUNodePool) Hub() {}

// v1alpha1/gpunodepool_conversion.go —— 实现向 Hub 的无损双向往返
func (src *GPUNodePool) ConvertTo(dstRaw conversion.Hub) error {
	dst := dstRaw.(*v1.GPUNodePool)
	dst.ObjectMeta = src.ObjectMeta
	dst.Spec.GPUModel = src.Spec.GPUModel
	dst.Spec.Replicas = src.Spec.Replicas
	if src.Spec.MIGConfig != "" {
		// 将 "1g.10gb*7" 解析为结构化 mig 字段，同时保留原始串防止往返失真
		parts, err := parseMIGSpec(src.Spec.MIGConfig)
		if err != nil {
			return fmt.Errorf("invalid v1alpha1 migConfig %q: %w", src.Spec.MIGConfig, err)
		}
		dst.Spec.MIG = parts
		if dst.Annotations == nil {
			dst.Annotations = map[string]string{}
		}
		dst.Annotations["compute.example.com/legacy-mig-config"] = src.Spec.MIGConfig
	}
	return nil
}

func (dst *GPUNodePool) ConvertFrom(srcRaw conversion.Hub) error {
	src := srcRaw.(*v1.GPUNodePool)
	dst.ObjectMeta = src.ObjectMeta
	dst.Spec.GPUModel = src.Spec.GPUModel
	dst.Spec.Replicas = src.Spec.Replicas
	if src.Spec.MIG.Mode == "single" {
		dst.Spec.MIGConfig = fmt.Sprintf("%s*%d", src.Spec.MIG.Profile, src.Spec.MIG.Count)
	}
	return nil
}
```

请重点看清上面 `ConvertTo` 和 `ConvertFrom` 里传递的 `Annotation`（以及结构化拆分字段里的顺序排序保证）。在真实的双向演进里，一旦某个版本新加了老版本里根本没有的字段（比如 `v1` 新增了 `spec.drainPolicy`，而 `v1alpha1` 里完全没有这个结构体），当你把一个带有 `drainPolicy` 的 `v1` 对象用 `v1alpha1` 读出来再写回去时，如果 `ConvertFrom` 没有把那些 `v1alpha1` 表达不了的字段以受控方式暂存进 `annotations` 并在 `ConvertTo` 里恢复回来，就会发生「有损转换」。

而有损转换在控制器世界里的后果极其隐蔽：每当有旧客户端读改写一次，丢失的字段就让 `etcd` 里的对象字节发生变化、递增一次 `metadata.generation`；控制器随后沿着存储版本重新协调发现配置退化、尝试修补或更新状态，如果中途又碰上旧版本视图就会再次丢字段，导致 `status.observedGeneration` 永远追不上不断上涨的 `metadata.generation`。这也是为什么社区在 `Ingress` 从 `v1beta1` 演进到 `v1` 时，宁愿保留 `kubernetes.io/ingress.class` 注解也要确保双向无损。

把代码写好之后，还必须在 CRD 的 `spec.conversion` 里正确挂载服务端点：

```yaml
  conversion:
    strategy: Webhook
    webhook:
      conversionReviewVersions: ["v1"]
      clientConfig:
        service:
          namespace: gpu-system
          name: gpunodepool-webhook-service
          path: /convert
          port: 443
        caBundle: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0t...
```

请盯牢这份 `clientConfig` 里的三处硬细节：第一，集群内部署的服务端口虽然在容器进程内可以监听 `9443`，但提交给 API Server 的 Service 端口映射在官方规范里要求指向 `443`，且 TLS 证书的 SAN（Subject Alternative Name）必须覆盖 `gpunodepool-webhook-service.gpu-system.svc`；第二，使用 `ctrl.NewWebhookManagedBy(mgr, &v1.GPUNodePool{}).Complete()` 注册转换端点时，框架默认挂在 `/convert` 路径上，CRD 里的 `path` 一旦拼错或者少写斜杠就会立刻变成 `404`；第三，在高可用集群里轮换 Webhook 的 TLS 证书时，绝不能直接一步替换掉服务端证书和 `caBundle`，而必须先往 `caBundle` 里同时并存写入新旧两张根证书等待所有 `kube-apiserver` 实例刷新缓存完毕，再平滑切换 Webhook Pod 挂载的新私钥与新证书，最后确认转换零报错后再把旧 CA 从 `caBundle` 摘掉——否则在轮换窗口内的几十秒里，集群对整个 CRD 的全部读取请求都会出现随机间歇性 TLS 校验失败。至于 `clientConfig.url`，它仅适用于在集群外本地调试或接入独立测试框架，生产集群内应当始终使用 `clientConfig.service` 走集群内加密服务发现。

不过，比起配错路径和端口，真正让架构师对 `Conversion Webhook` 心怀敬畏的，是它在集群拓扑中所处的致命位置和爆炸半径。

**`Conversion Webhook` 并不处于请求管线的边缘，而是横亘在 `kube-apiserver` 的 REST 接口与 `etcd` 序列化层正中间——它一旦不可用，瘫痪的不是某个附加校验，而是整个 CRD 的读、写、List-Watch 乃至删除能力。**

下面这张故障拓扑图清晰勾勒出了在「控制器管理了自家 Webhook」的反模式下，集群是如何跌入永久自锁死循环的：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    WH["Webhook Pod 崩溃 / 证书过期 / 网络不通"] -->|"HTTPS 转换请求全部失败"| CONV["kube-apiserver 转换节点阻断"]
    CONV -->|"GET / LIST / WATCH 失败"| CACHE["Operator Informer 缓存同步超时卡死"]
    CONV -->|"UPDATE / DELETE 失败"| REC["Reconcile 与 Finalizer 清理全面停摆"]
    CACHE --> CTRL["Operator 主进程一直阻塞在 WaitForCacheSync"]
    CTRL -.->|"反模式：由同一个 Operator 负责拉起或修复 Webhook Pod"| WH

    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef block fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef loop fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class WH,CONV bad
    class CACHE,REC block
    class CTRL loop
```

图 3 Conversion Webhook 故障与控制器自愈死锁闭环

从上图中不难看出，在设计 `Conversion Webhook` 架构时必须死守三条不可突破的避坑底线。

第一条底线是绝不制造自举死锁：承载 `Conversion Webhook` 的 Deployment、Service、TLS Secret（含 `cert-manager` 轮换）必须只用 Kubernetes 内置资源交付和管理，严禁把 Webhook 的启动参数写进它自己负责转换的 CRD 里，也绝不能由一个在启动阶段需要 List-Watch 该 CRD 才能跑起来的控制器来托管 Webhook 自身的生命周期。

第二条底线是性能、内存容量账与批量超时纪律。首先，转换请求是按对象数量而非 HTTP 请求次数计费的：当客户端发起一次包含 `5,000` 个 CR 对象的非存储版本 `LIST` 时，API Server 会拆分成多个批次（受请求体 `3 MB` 上限及批处理分片约束，单批可能塞入数十上百个对象）送往 Webhook。按示例推算，如果单对象 `ConvertTo` 耗时 `2 ms`，`5,000` 个对象就会在同步请求路径上硬生生烧掉 `10 秒` CPU 工时，直接把一次原本百毫秒级的 `LIST` 推到十秒开外导致 Informer 超时重连；反之如果把转换控制在 `200 微秒` 的纯内存结构体赋值级别，总工时就能压回 `1 秒` 以内。其次，与准入 Webhook 不同，CRD 的 `WebhookConversion` 配置里**没有提供 `timeoutSeconds` 字段**，超时兜底完全交由 API Server 全局配置控制，因此转换函数内部严禁访问外部数据库、严禁阻塞等待，必须逐个独立转换请求列表并严格保序。

为了防止手写 `ConvertTo` 和 `ConvertFrom` 时漏掉某个嵌套字段、弄乱数组顺序或者把零值与空指针混为一谈，上线多版本前最廉价也最有效的一道保险，是在纯单元测试里用 `Go Fuzz` 配合 `apiequality.Semantic.DeepEqual` 跑一遍双向往返等价测试：

```go
func FuzzGPUNodePoolRoundTrip(f *testing.F) {
	f.Add("A100", int32(8), "1g.10gb*7")
	f.Fuzz(func(t *testing.T, model string, replicas int32, mig string) {
		orig := &v1alpha1.GPUNodePool{
			ObjectMeta: metav1.ObjectMeta{Name: "fuzz-pool", Namespace: "gpu-workloads"},
			Spec:       v1alpha1.GPUNodePoolSpec{GPUModel: model, Replicas: replicas, MIGConfig: mig},
		}
		hub := &v1.GPUNodePool{}
		if err := orig.ConvertTo(hub); err != nil {
			return // 非法 DSL 字符串允许显式返回解析错误
		}
		roundTrip := &v1alpha1.GPUNodePool{}
		if err := roundTrip.ConvertFrom(hub); err != nil {
			t.Fatalf("ConvertFrom failed after valid ConvertTo: %v", err)
		}
		if !apiequality.Semantic.DeepEqual(orig.Spec, roundTrip.Spec) {
			t.Fatalf("lossy round-trip: got %+v, want %+v", roundTrip.Spec, orig.Spec)
		}
	})
}
```

上面这段不到二十行的模糊测试会在几秒钟内自动生成成千上万组随机字段组合，专抓「嵌套结构体漏拷贝」「`v1alpha1 -> v1 -> v1alpha1` 往返掉字段」和「非法输入没报错反而生成了默认脏数据」这三类最隐蔽的转换 Bug。至于如果确实存在某些格式化规范差异（比如字符串首尾空格整理），建议维护一份显式的白名单对比逻辑，绝对不要笼统放宽断言。

第三条底线是控制器本身的监听选型：业务控制器永远必须用当前的 `storage` 存储版本注册 `Informer` 和执行读写协调。在大集群里，业务控制器产生的 List-Watch 和状态回写流量往往比人工客户端高出两个数量级；只要控制器牢牢钉死在 `storage` 版本上，它的日常热路径读写就完全绕过了 `Conversion Webhook`，既压低了 P99 延迟，也把外部转换服务的负载限制在「仅历史未迁移对象或旧版客户端来访」的极小流量面上。

## 平滑演进六步流水线与下线旧版本的最后闸门

看懂了所有机制与风险之后，我们终于可以把从 `v1alpha1` 演进到 `v1` 并最终安全下线老版本的全部动作，收束成一条可灰度、可验证、且每一步都有明确回滚退路的六步操作流水线。

这套流水线的核心设计哲学只有一个：**每推进一个步骤，整个集群里最多只引入一种新的不确定性。** 千万不要在一个变更单里同时切 `storage`、改控制器代码又删老版本，否则一旦线上一片飘红，你连是转换写反了、控制器逻辑有 Bug 还是存量对象被裁掉了都分不清楚。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S1["1. 交付独立 Webhook<br/>仅依赖内置资源部署，确认 /convert 健康与证书就绪"] --> S2["2. 追加新版本 v1<br/>served=true, storage=false, strategy=Webhook"]
    S2 --> S3["3. 切换存储版本<br/>v1.storage=true（此时 storedVersions 变为 v1alpha1, v1）"]
    S3 --> S4["4. 存量对象迁移升级<br/>执行 StorageVersionMigration 或分页重写全部旧对象"]
    S4 --> S5["5. 验证闸门清零<br/>确认 status.storedVersions 仅剩 v1，切控制器镜像用 v1"]
    S5 --> S6["6. 渐进退场旧版本<br/>deprecated=true -> 指标归零后 served=false -> 移除 v1alpha1"]

    classDef prep fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef done fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S1,S2 prep
    class S3,S4 mid
    class S5 gate
    class S6 done
```

图 4 CRD 从 v1alpha1 到 v1 平滑迁移与 status.storedVersions 收敛状态机

让我们顺着上图这六个步骤，把每一步的具体操作、验收判据、以及最关键的**下线旧版本安全闸门**逐一推演清楚。

第一步，先独立交付 `Conversion Webhook` 服务并用多副本（至少 2 副本配 `PodDisruptionBudget`）跑稳，确认 TLS 证书和 `caBundle` 匹配且探测端口正常。注意此时 CRD 依然只保留 `v1alpha1` 和 `strategy: None`，任何异常都可以直接回退 Webhook 部署，零影响业务读写。

第二步，向 CRD 的 `spec.versions` 追加 `v1`（设为 `served: true`、`storage: false`），并把 `spec.conversion.strategy` 切为 `Webhook`。注意我们在第一章提过的优先级规则：一旦 `v1` 的 `served` 为 `true`，`kubectl` 默认视图就会切到 `v1`，所以切之前一定要先用测试对象验证 `v1alpha1` 写、`v1` 读与 `v1` 写、`v1alpha1` 读的往返字段等价性。

第三步，把 `storage: true` 从 `v1alpha1` 切到 `v1`。这一步之后，新创建或被更新的 `GPUNodePool` 将开始以 `v1` 形状落盘 `etcd`，同时如果你在此时查看 CRD 的状态字段，会看到 `status.storedVersions` 已经自动变成了 `["v1alpha1", "v1"]`。需要牢记的是，如果此时发现 `v1` 转换有问题需要紧急回滚 `storage: true` 回 `v1alpha1`，前提是 `v1 -> v1alpha1` 的反向转换也必须无损，否则回切期间新建的 `v1` 对象就会在回退后丢失新字段。

在评估这一步的存储容量冲击时，有必要先纠正一个流传很广的误解：多版本本身并不会在 `etcd` 里把同一个对象复制成多份。`etcd` 底层为每个自定义资源永远只保存一份字节流（按它最后一次写入时的 `storage` 版本序列化），真正的存储峰值放大其实发生在第四步存量迁移窗口——由于 `etcd` 基于 MVCC（多版本并发控制）保留历史版本直到定期压缩回收，一次性把全部存量对象重写一遍会让该前缀下的实际存储占用在压缩前接近翻倍（例如以 `10 万` 个对象、单对象 `4 KB` 做示例推算，稳态本体约 `400 MB`，迁移重写峰值会冲到 `800 MB` 左右），如果又为了无损往返往 `annotations` 里塞了冗余原始字符串，单对象还会额外膨胀 `20%` 至 `30%`。因此大集群执行存量迁移前，务必先核对 `etcd` 配额余量并用小批次限速推进，而不是一口气打满写入。

第四步和第五步，构成了**下线老版本前最危险、也最容易踩雷的核心闸门**：在把 `v1alpha1` 从 `spec.versions` 里删掉之前，必须先把所有历史存量对象重写升级到 `v1`，并清理收敛 `status.storedVersions`。

很多工程师以为把 `storage: true` 切到 `v1`、甚至把 `v1alpha1` 的 `served` 设为 `false` 之后，就可以直接把 `v1alpha1` 整段从 CRD YAML 里删掉了。让我们在终端里看看这么干会发生什么：

```bash
$ kubectl get crd gpunodepools.compute.example.com -o jsonpath='{.status.storedVersions}{"\n"}'
["v1alpha1","v1"]

$ kubectl apply -f crd-remove-v1alpha1.yaml
The CustomResourceDefinition "gpunodepools.compute.example.com" is invalid:
* status.storedVersions[0]: Invalid value: "v1alpha1": must appear in spec.versions
```

看到了吗，`kube-apiserver` 直接把这次删版本请求给挡了回来，原因清清楚楚地印在第二行报错里：只要 `status.storedVersions` 里还留着 `"v1alpha1"`，就意味着 `etcd` 里还极可能躺着当年按 `v1alpha1` 字节格式保存的存量对象；一旦允许你现在就把 `v1alpha1` 的 Schema 和转换入口删掉，将来有人或控制器再去读取那些老对象时，API Server 根本连怎么解码和转换它们都不知道，只能当场报损坏错误。

因此，在移除 `v1alpha1` 之前，你必须完成两次显式的收敛操作：首先，把集群里所有存量 `GPUNodePool` 对象按原样读出并原封不动写回一遍（只写一次空改动的更新或 `replace` 即可，触发 API Server 用当前最新的 `storage: true` 版本 `v1` 重新序列化落盘 `etcd`）。

在现代化集群里（Kubernetes v1.30 起引入 `storagemigration.k8s.io/v1alpha1`，v1.35 演进至 `v1beta1`），如果集群开启了内置的存储版本迁移控制器，你可以直接提交一份声明式的 `StorageVersionMigration` 对象，由控制面自动按分页安全重写全量存量对象，并在全部迁移成功后自动把 `v1alpha1` 从 `CRD.status.storedVersions` 里摘掉：

```yaml
apiVersion: storagemigration.k8s.io/v1beta1
kind: StorageVersionMigration
metadata:
  name: gpunodepools-to-v1
spec:
  resource:
    group: compute.example.com
    resource: gpunodepools
    version: v1
```

而在尚未开启内置迁移控制器的集群里，你则需要手动写一段分页（带 `--chunk-size` 或 `limit=200` 与限速，避免一次性写爆 `etcd` MVCC 压缩峰值）重写入脚本遍历所有命名空间重写对象，并在确认集群里已经没有任何遗留的 `v1alpha1` 序列化对象后，通过 `/status` 子资源显式将 CRD 的 `status.storedVersions` 收敛为只剩 `["v1"]`：

```bash
# 1. 分页列出全部存量对象并触发重新落盘（示例：以 v1 视图原样提交 replace 重写存储格式）
kubectl get gpunodepools.compute.example.com -A --chunk-size=200 -o json \
  | jq -c '.items[]' \
  | while read -r obj; do
      echo "$obj" | kubectl replace -f -
    done

# 2. 确认所有存量对象均已重写入新版本后，将 CRD status.storedVersions 收缩为 ["v1"]
kubectl patch crd gpunodepools.compute.example.com --subresource=status \
  --type=merge -p '{"status":{"storedVersions":["v1"]}}'
```

需要特别提醒一条保命纪律：上面第二条 `patch --subresource=status` 命令是一把没有二次校验的手术刀，API Server 并不会替你去扫描整个 `etcd` 核对是不是真的一个老对象都不剩了才放行修改 `storedVersions`。你必须先保证第一步的遍历重写在全集群所有命名空间 `100%` 执行成功、没有任何一条遗漏或报错对象，再去动手收缩 `storedVersions`；如果心存侥幸跳过了第一步直接篡改 `storedVersions`，哪怕 `v1alpha1` 表面上删成功了，日后控制器只要扫到那个漏网的老对象就会直接反序列化崩溃。

在把这整套六步变更推上真实生产环境之前，最稳妥的预演手段是在基于真实 `kube-apiserver` 与 `etcd` 的 `envtest` 集成测试里跑一遍全过程断言：先安装仅带 `v1alpha1`（`storage: true`）的 CRD 并写入存量测试对象，随后把本地测试进程内的 `WebhookServer` 监听 URL 挂进升级后的 CRD、切换 `storage: true` 至 `v1` 并断言 `v1` 读取与 `v1alpha1` 写入完全一致、显式验证未迁移前删除 `v1alpha1` 必然触发 `must appear in spec.versions` 拒绝报错，最后完成对象重写与 `/status` 收缩并成功移除旧版本。只要这套状态切换流在本地真实 `kube-apiserver` 上跑通了一遍，推向生产时的心理预期就已经稳了九成。

第五步是在确认 `status.storedVersions` 已经彻底收敛成 `["v1"]` 之后，正式发布新版 Operator 镜像，让控制器的 `Informer` 和 `Reconcile` 状态机整体切换到 `v1` Go 结构体上运行。由于我们在第一篇文章里配置了 `LeaderElection`，多副本控制器滚动更新时同一时刻只会有一个主实例在执行协调，因此发布过程对在线算力池是完全平滑的；哪怕上线后突然发现新版控制器的某条业务逻辑存在缺陷需要紧急回退老镜像，只要此时 `v1alpha1` 依然保持 `served: true` 且 `Conversion Webhook` 还在正常运行，老版本控制器镜像拉起后依然可以通过 `v1 -> v1alpha1` 的实时转换继续接管并协调这些已经被迁移成 `v1` 存储格式的存量对象，只不过这条「老代码读新数据」的回退路径在上线前必须经过交叉读写验证。

第六步，当存量对象全部重写入 `v1`、控制器镜像也已安全切换到监听和读写 `v1` 并稳跑过一个观察周期之后，旧版本便进入三段式优雅退场：先给 `v1alpha1` 打上 `deprecated: true` 和清晰的 `deprecationWarning` 观察几周；盯着 `apiserver_request_total` 确认再也没有来自旧版本客户端的流量后，先把 `v1alpha1` 的 `served` 设为 `false` 做一次可逆熔断（万一有冷门月度定时任务突然来找，几秒钟就能改回 `true` 救急）；最后再放心地把 `v1alpha1` 整块从 `spec.versions` 里移除，并下线不再需要的 `Conversion Webhook` 服务。最后再提醒一句绝对不可搞混的操作边界：修改 CRD 把某个版本条目从 `spec.versions` 里删掉，前提是对象已迁到新版本且安全无损；但如果你直接在终端里敲出了 `kubectl delete crd gpunodepools.compute.example.com`，API Server 会给整张 CRD 打上内部终结器并触发级联擦除，集群里所有命名空间下全部版本的 `GPUNodePool` 对象都会在几秒钟内连根抹光，这两者的破坏半径完全不是一个量级。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes CRD 从 `v1alpha1` 到 `v1` 的多版本演进工程体系，覆盖了版本契约、结构化 Schema 与原生 CEL 校验、`Conversion Webhook` 机制以及安全下线旧版本的完整流程。

回顾整条推演主线，我们先看清了为什么随便改一个字段名就能打挂三方持有者，以及添加 GA 版本后 `kubectl` 默认首选版本自动切换的优先序规则；接着借助 OpenAPI v3 裁剪规则、默认值不回填存储的真相，以及编译进 `apiextensions-apiserver` 进程内运行的原生 CEL `x-kubernetes-validations`（`self`/`oldSelf`、`optionalOldSelf`、`fieldPath`、`messageExpression` 与成本上限约束），让我们不写一行外部 Webhook 代码就能守住跨字段与不可变防线；随后我们拆解了 `served`、`storage`、`deprecated` 和 `status.storedVersions` 四个正交状态位，并沿着 `ConversionReview` 协议和 `Hub`/`Convertible` 星型模型划清了 `None` 与 `Webhook` 的适用界线以及自举死锁、按对象计费的爆炸半径；最终落实到「先部署独立 Webhook → 启用新 `served` → 切换 `storage` → 迁移存量并清空 `storedVersions` → 切控制器 → 渐进下线旧版」的六步安全演进流水线。

当你的 CRD 结构既守得住输入合法性、又能跨越多个大版本平滑迁移之后，另一个同样决定 Operator 能否长期在线上稳定运行的命题紧接着就来了：这个没有 HTTP 请求入口、在黑盒里默默执行调谐循环的控制器，出了问题我们到底该怎么第一时间察觉？而在没有真实生产集群的研发阶段，我们又该如何依靠单元测试、`envtest` 和 `kind` 全链路验证把 Bug 拦截在上线前？在下一篇文章 [[云原生/Operator与控制面扩展/05 Operator 可观测性与测试体系——自定义指标、Event 边界、envtest 与 e2e 验证|05 Operator 可观测性与测试体系]] 中，我将带你完整建立起控制平面的可观测性与三层测试防护体系。

## 参考资料

1. Kubernetes Official Documentation, *Versions in CustomResourceDefinitions*: https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/
2. Kubernetes Official Documentation, *Extend the Kubernetes API with CustomResourceDefinitions (Validation Rules / CEL & Structural Schema)*: https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/
3. Kubernetes Enhancement Proposal KEP-2876, *CRD Validation Expression Language (CEL)*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/2876-crd-validation-expression-language
4. Kubernetes Official Documentation, *Migrate Kubernetes Objects Using Storage Version Migration*: https://kubernetes.io/docs/tasks/administer-cluster/migrate-to-storage-version/
5. Kubernetes API Source Code, `k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1/types.go`: https://github.com/kubernetes/apiextensions-apiserver/blob/master/pkg/apis/apiextensions/v1/types.go
6. `sigs.k8s.io/controller-runtime` Package Documentation (`pkg/conversion`) & Kubebuilder Multiversion Tutorial: https://book.kubebuilder.io/multiversion-tutorial/conversion
7. Kubernetes Community Documentation, *Kubernetes API Changes & Conventions*: https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api_changes.md
