---
title: "03 Crossplane——用 K8s 管云资源"
date: 2026-12-16
tags: [Kubernetes, 云原生, 运维, 软件架构, 控制器模式]
keywords: [Crossplane, ManagedResource, CompositeResource, XRD, Composition, 持续协调, 调谐延迟, Upjet, GitOps]
aliases: [Crossplane用K8s管云资源, Crossplane深度, 供应与控制回路]
---

# 03 Crossplane——用 K8s 管云资源

**摘要：**

把公有云资源交给 Kubernetes 管，业界最流行的误解就是把 Crossplane 当成「用 YAML 写 Terraform」——换一层声明语言，底层行为不变。本文恰恰要打破这种表面相似的幻觉：Crossplane 真正改变的不是语法，而是基础设施供应的时间结构。它把「人触发、执行完即离场」的一次性 `apply`，彻底改造成了「控制器常驻、无休止对账」的持续控制回路；状态随之从本地或对象存储里的 `tfstate` 搬进了 `etcd`，漂移处置从「等下次 `plan` 才发现」变成了「下一轮循环自动纠回」，不可变字段修改也从「删除重建」变成了「停住报错」。本文先沿着「四个核心抽象 → 与 Terraform 六维对照 → 平台 API 设计与 `Ready` 聚合 → GitOps 叠加三个暗坑 → 上生产前的五本账」这条因果链，为你完整拆透 Crossplane v2 的运转机制。文章不仅还原 Provider、托管资源（MR）、复合资源（XR/XRD）与组合（Composition）的展开链路，辨析 v2 取消 `Claim` 改用命名空间作用域与组合函数管线的演进，结合 Kubernetes v1.23 时代的 CRD 内存基准数据与分钟级调谐延迟算账，还拆解 Argo CD 回写死循环、`health.lua` 定制与前台删除传播冲突的完整配置解法，并列出三个常见反例与五类错配场景，帮你准确判断什么时候该拥抱控制回路、什么时候该继续留在 Terraform 里。

## 为什么 Crossplane 不是「用 YAML 写 Terraform」：供应与控制回路的分野

今天我和你分享的主题是：Crossplane 如何在 Kubernetes 之上构建云资源控制面，以及它和 Terraform 在供应与控制回路上的本质分野。

在前面两篇文章 [[云原生/平台工程与IaC/01 IaC 的三代——脚本、声明式与控制器|IaC 的三代]] 和 [[云原生/平台工程与IaC/02 Terraform 深度——状态、Provider 与模块化|Terraform 深度]] 里，我们已经看透了以 Terraform 为代表的第二代工具是怎么靠状态账本与两段式 `plan/apply` 管理云资源的。

而当你把目光转向 Crossplane 时，很多人第一眼看到 `apiVersion`、`kind` 和 `spec.forProvider`，会本能地嘀咕一句：这不就是把 HCL 换成了 YAML 吗，何必多折腾一套 Kubernetes 控制面呢？

其实只要推演一个最普通的线上下午，你就会立刻看出两者根本不是同一种生物。

假设今天下午有人为了排查一条慢查询，直接登录云控制台把生产数据库参数组里的超时阈值临时改成了另一个值，而且改完忘了提单报备。

在 Terraform 托管的环境里，下一幕完全取决于人的记忆。

直到下一次有人想起运行 `plan`，或者等定时巡检流水线触发，团队才会在 diff 列表里看到这一行改动；而在没人跑 `plan` 的那段时间里，线上真实状态和 Git 仓库早已悄悄分叉，备份策略甚至告警阈值可能也在同一窗口里被顺手改偏，却没有任何进程出来喊停。

但在 Crossplane 托管的环境里，下一幕完全不需要任何人记得。

控制器会在下一轮协调（reconcile）里主动读回云上数据库的实际参数，发现它与 `spec.forProvider` 里声明的值不一致，然后立刻调用云 API 把它改回去，整条纠偏过程压根不依赖任何一条外部流水线被触发。

差别根本不在谁的语法更时髦，而在「谁在一直盯着资源」。Terraform 由事件触发，执行完一轮就退出离场，关心的是「这次变更做完没有」；Crossplane 由状态驱动，永远在场、永不退出，关心的是「此刻是不是还是我要的样子」。

**Crossplane 改变的不是写配置的语法，而是基础设施供应的时间结构：供应（provisioning）负责把东西造出来，协调（reconciliation）负责让它一直是对的。**

回顾这个项目的来龙去脉，时间线非常清楚：2018 年 Upbound 发起开源 Crossplane，最初的动机压根不是要取代 Terraform，而是回答一个朴素的架构问题——既然 Kubernetes 已经成了所有应用工作负载的控制面，为什么云基础设施还要另造一套权限、队列、重试和审计体系呢？

公有云各自的 API 语义、认证模型和报错规范千差万别，而 Kubernetes 恰好提供了一套经过大规模验证的底座：CRD 负责定义资源形状、控制器负责持续协调、RBAC 负责精细授权、etcd 负责状态持久化、审计日志负责操作追溯。把这套机制套在云 API 上，相当于直接继承了整条控制面地基，关于控制器和 CRD 本身的开发机制，你可以随时对照 [[云原生/Operator与控制面扩展/00 专栏导览|Operator 与控制面扩展]]。

2020 年 7 月 Crossplane 进入 CNCF Sandbox，2021 年晋升 Incubating，到了 2025 年 11 月 6 日，CNCF 正式宣布 Crossplane 毕业（Graduated）。

在动手拆解对象之前，还有一处关键的版本演进必须提前交代清楚，否则你去翻网上的旧教程一定会踩坑。

Crossplane v2 做出了一项极其重要的模型调整：把复合资源（XR）和托管资源（MR）默认都改成了命名空间作用域（`Namespaced`），取消了 v1 时代为了给业务团队隔离而额外套出来的 `Claim` 代理对象，同时把组合逻辑彻底统一到了组合函数（Composition Function）管线上。

需要注意的是，为了照顾存量集群平滑升级，使用旧版 v1 API 定义的 XRD 仍会走 `LegacyCluster` 兼容模式并保留 `Claim`。这也就意味着在过渡期的生产集群里，可能同时跑着 v1 和 v2 两种作用域的对象，每次排障动手前先看清 `apiVersion`，能帮你省掉一半冤枉路。

如果把 v1 和 v2 这两条变化往深里想一步，就会明白社区为什么宁可打破旧习惯也要动这一刀。在 v1 时代，平台团队每定义一个新资源，都得同时维护集群级的 XR 和命名空间级的 `Claim` 两层对象，排查一个故障要在两个名字、两份 `status` 和两次绑定之间反复跳来跳去，RBAC 授权规则也格外冗长。

到了 v2，XR 直接落在业务团队自己的命名空间里，天然继承命名空间级别的权限隔离、配额限制和资源归属，不再需要中间多一层代理传话；同时把所有模板渲染逻辑搬出核心进程交给独立的组合函数容器，也让 Crossplane 核心自身变得更轻、更稳定，升级模板引擎再也不用跟着重启核心控制器。

本篇的所有字段讲解和 YAML 示例默认以 Crossplane v2 为基准；遇到与 v1 兼容模式不同的地方，我会专门为你点出差异，具体到某个小版本的字段增补则请以对应版本官方文档为准。

## 四个核心抽象与展开链：Provider、MR、XR/XRD 与 Composition

要理解 Crossplane 的全部运作机制，不需要背几十个名词，只要把四个核心抽象——Provider、Managed Resource（MR）、Composite Resource（XR 与 XRD）以及 Composition——串成一条展开链就够了。

我先把这条从「业务团队提交意图」一直到「云 API 落地真实资源」再「回写健康条件」的完整双向链路画了下来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    U["业务团队"] -->|"kubectl apply / GitOps"| XR["XR 复合资源<br/>只写高层业务意图"]
    XR -->|"按 compositeTypeRef 选中"| C["Composition<br/>组合函数管线与展开规则"]
    C -->|"动态渲染展开"| M1["MR：网络与安全组"]
    C --> M2["MR：数据库实例"]
    C --> M3["MR：对象存储与备份"]
    M1 --> P["Provider 控制器"]
    M2 --> P
    M3 --> P
    P -->|"调用云厂商 SDK/HTTP"| CL["真实云资源"]
    CL -.->|"Observe 读回现状"| P
    P -.->|"更新 status.conditions"| M2
    M2 -.->|"Ready 状态逐层聚合"| XR

    classDef user fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef core fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef mr fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef cloud fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class U user
    class XR,C core
    class M1,M2,M3,P mr
    class CL cloud
```

图 1 Crossplane 从 XR 展开到 MR 并经由 Provider 调用云 API 的完整链路

如上图所示，真正被切开的是「谁被允许思考什么」。平台团队负责想清楚网络怎么划分、加密怎么开、监控怎么接、成本标签怎么统一；业务团队只需要表达「我要一个容灾跨可用区、容量 500 GB 的数据库」。接下来我们把图上的四个节点逐个扒开来看。

第一个抽象是 Provider，它以 OCI 容器镜像包的形态分发。

当你往集群里安装一个 Provider 时，背后会同时发生两件事：注册一批代表云资源的 CRD，以及拉起一个控制器 Pod 负责把这些 CRD 对象翻译成云厂商 API 调用。

包管理层面，`Provider` 对象的 `spec.package` 指向镜像地址，安装后会自动创建 `ProviderRevision` 对象。这里有两个默认参数必须记住：`revisionActivationPolicy` 默认是 `Automatic`（新版本装上立刻激活），`revisionHistoryLimit` 默认是 `1`（只留一个旧修订版供排查和回退）。在生产环境里，我建议显式把激活策略改成 `Manual`，避免升级成为流水线部署时的意外副作用。

```yaml
apiVersion: pkg.crossplane.io/v1
kind: Provider
metadata:
  name: provider-aws-rds
spec:
  package: xpkg.upbound.io/upbound/provider-aws-rds:v1.18.0
  revisionActivationPolicy: Manual
  revisionHistoryLimit: 1
```

上面这段配置安装的只是按资源族拆开的 `rds` 子 Provider，而不是囊括数百个资源类型的全家桶。把 `revisionActivationPolicy` 锁成 `Manual` 之后，新镜像拉下来会先停在非激活修订态，等你确认健康检查通过再切流激活。

注意，访问公有云的认证凭据并不写在 `Provider` 里，而是单独放在 `ProviderConfig`（命名空间作用域）或 `ClusterProviderConfig`（集群作用域）中，每个 MR 用 `spec.providerConfigRef` 指明自己借用哪一份凭据。

这里藏着一个排障时经常漏掉的默认陷阱：如果某个 MR 忘了写 `spec.providerConfigRef`，Provider 就会悄悄去拿名为 `default` 的配置。很多「明明是测试资源却误连了生产账号」的离奇故障，查到最后答案就躺在这一行默认回退里。

生态里还有一个非常关键的工具叫 Upjet，它能直接把既有的 Terraform Provider 自动翻译生成 Crossplane Provider。这解释了为什么 Crossplane 的云资源覆盖速度能紧紧咬住 Terraform，但也解释了为什么安装一个 Provider 动辄就会往你的 Kubernetes 集群里塞进几百个 CRD——这笔沉重的内存账我们会在最后一节详细核算。

第二个抽象是托管资源（Managed Resource，MR），也就是公有云上某一个真实资源在 Kubernetes 里的镜像对象。我们直接看一份典型的 v2 命名空间作用域 MR 配置片段：

```yaml
apiVersion: rds.aws.m.upbound.io/v1beta1
kind: Instance
metadata:
  name: orders-db-mr
  namespace: team-orders
  annotations:
    crossplane.io/external-name: orders-prod-instance
spec:
  managementPolicies: ["Observe", "Create", "Update"]
  forProvider:
    region: us-east-1
    engine: postgres
    instanceClass: db.r6g.large
  initProvider:
    allocatedStorage: 100
  providerConfigRef:
    name: aws-orders-nonprod
  writeConnectionSecretToRef:
    name: orders-db-conn
```

仔细读懂上面这五处字段分工，你就摸清了 MR 的全部骨架。`spec.forProvider` 存放映射到云资源的期望参数；`spec.initProvider` 里的字段（如示例里的初始存储 `100` GB）只在首次创建时生效，之后云侧如果开启了自动扩盘或由其他系统调整了数值，Crossplane 绝不再把它强行改回小容量，因此非常适合自动扩缩容组这类动态资源。

`spec.managementPolicies` 精确限定控制器拥有的权力集合，取值在 `Create`、`Update`、`Delete`、`Observe`、`LateInitialize` 之间自由组合，默认全给。注意我在示例里刻意去掉了 `Delete`——对于存着核心业务数据的生产库，只赋予观测、创建和更新权力而不赋予自动删除权，是一条非常实用的防误删安全带。

`spec.writeConnectionSecretToRef` 负责把数据库端点、端口和初始密码写进同命名空间的 Kubernetes Secret 供业务 Pod 挂载；注解 `crossplane.io/external-name` 则用来记住云端真实实例名 `orders-prod-instance`，当你打算把既有的存量云资源导入 Crossplane 接管时，全靠这个注解和云端对象确认身份一致。

**`spec.forProvider` 是托管资源的单一事实来源：谁在云控制台改动了其中的字段，控制器下一轮就会毫不留情地改回去。**

此外还有两个默认行为和 Terraform 大相径庭，极容易让老手翻车。

第一个行为叫延迟初始化（Late Initialization）：凡是你没填的可选字段，Provider 在创建或观察时会把云厂商自动分配的默认值回填进 `spec.forProvider`。单看没毛病，但只要你叠加了 Argo CD 做 GitOps，这个自动回填立刻就会引发没完没了的 diff 拉锯战，下一节专门拆解。

第二个行为关乎不可变字段。在 Terraform 里，如果你改了一个不可原地更新的参数（例如换了数据库所在子网），工具的默认选择是先删后建（或先建后删）直接替换资源；而在 Crossplane 里，控制器只有在 MR 对象本身被删除时才会调用云端删除接口，遇到改不动的不可变字段，它会老老实实停在那里报错拒绝。

一旦生产库真需要变更这类不可变参数，标准做法并不是硬改原 MR 字段等它自愈，而是新申请一台指向目标子网的数据库对象，完成数据迁移和流量切换后再受控下线旧对象。

这不是功能偷懒，而是控制回路刻意选择的保守安全取向——对于一个无人值守、每分钟都在运转的循环来说，宁可停住响告警让人来拍板，也绝不擅自毁掉一台线上生产数据库。

第三个抽象是复合资源（Composite Resource，XR）及其定义（XRD，CompositeResourceDefinition）。

XRD 就是平台团队对外发布的 API 契约文档，里面写明了 `group`、`names.kind`、`versions` 和每个版本的 OpenAPI `schema`。一旦创建生效，业务团队就能用标准的 `kubectl apply` 提交 XR 对象。

在 v2 里，XRD 新增了 `spec.scope`，默认值为 `Namespaced`（也可显式改为 `Cluster`）；只有继续使用旧版 v1 API 定义的 XRD 才会走 `LegacyCluster` 兼容模式并保留 `Claim`。同时 v2 非常整齐地把所有机制字段收进了 `spec.crossplane` 子树（包括 `compositionRef`、`compositionSelector`、`compositionUpdatePolicy`、`compositionRevisionRef`、`resourceRefs` 等），不像 v1 那样全部摊平在 `spec` 顶层，这也直接影响了后续的 GitOps 比对路径。

下面是一份经过精简的 v2 命名空间级 XR 对象示例，你可以直观感受一下业务字段和机制字段是怎么彻底分家的：

```yaml
apiVersion: platform.example.org/v1alpha1
kind: AppDatabase
metadata:
  name: orders-db
  namespace: team-orders
spec:
  environment: prod
  storageGB: 500
  multiAZ: true
  crossplane:
    compositionRef:
      name: postgres-ha
    compositionUpdatePolicy: Manual
```

把目光停在 `spec` 下面那两块区域。上面三行 `environment`、`storageGB` 和 `multiAZ` 是业务团队真正关心的语义意图；而缩进在 `spec.crossplane` 下面的字段全归平台机制所有，未来哪怕你要在 Argo CD 里忽略控制器自动回写的 `resourceRefs` 或选中的修订号，只需要一条规则直接跳过 `/spec/crossplane` 整棵子树，再也不用把机制字段和业务字段混在同一层逐个排除。

**XR 的核心价值是把平台边界钉死在 API Server 上：业务团队根本看不见 `forProvider`，任何越界字段都会被 API Server 直接拒绝。**

对比之下，Terraform 模块虽然也能封装参数，但调用者完全可以绕开模块自己写一份平铺的 HCL 调 Provider，平台团队只能靠代码评审肉眼拦截；而 Crossplane 把这种约束从「人治约定」升级成了受 RBAC、准入策略与审计日志完整保护的强接口边界。

第四个抽象是组合（Composition），它回答的问题是「当业务提交了一个 XR 对象，平台究竟该把它展开成哪一组资源」。

Composition 通过 `spec.compositeTypeRef` 绑定自己服务的 XR 类型，并用 `mode: Pipeline` 列出按序执行的组合函数步骤（`functionRef`）。注意 v2 已经彻底移除了早在 v1.17 就被弃用的内置 patch-and-transform，组合函数成了唯一路径；存量团队不想重写逻辑时，可以安装 `function-patch-and-transform` 以函数形式平稳承接。

每次修改 Composition 还会自动生成一个不可变的 `CompositionRevision`，XR 靠 `compositionUpdatePolicy` 决定自动跟随最新版本（默认 `Automatic`）还是手动锁定（`Manual`），也能用 `compositionRevisionRef` 精确钉死某一版。

这条修订发布线在规模化之后极为关键。假设平台团队给数据库 Composition 新增了一条强制开启审计日志的变更，你可以先把 `compositionUpdatePolicy` 设为 `Manual` 的两个金丝雀测试 XR 切到新修订版观察一整天，确认不会触发云端实例重启或意外参数震荡之后，再按命名空间分批推进到生产集群。

另外，当二十个 Composition 都需要共享「哪个环境映射到哪个云区域、使用哪一组默认子网」这类全局数据时，应该把它抽进 `EnvironmentConfig` 对象里集中管理。这样既避免了同一份区域映射被拷贝二十遍后漏改出错，也把「平台环境事实」和「资源展开模板」彻底分开了。

在具体的 `function-patch-and-transform` 配置里，三个机制决定了你的 Composition 好不好维护。

第一是 `patchSets`，用来抽取跨多个子资源的重复字段拷贝（例如把 `env` 和成本中心标签统一贴到 VPC、子网和数据库上）。不过它有两条硬限制：PatchSet 不能嵌套引用另一个 PatchSet，而且写在集合内部的 `transforms` 与 `policy` 会被直接忽略，所以它只适合做原样复制。

第二是 `transforms`，专门用来以声明式替代胶水脚本，支持三类变换：`string`（包括 `Convert`、`Format`、`Join`、`Regexp`、`TrimPrefix`、`TrimSuffix`、`Replace`）、`math`（包括 `clampMin`、`clampMax`、`multiply`）和 `match`（按字面量或正则匹配映射结果）。

第三是 `readinessChecks`，用来定义「展开出来的子资源满足什么条件才算就绪」。默认规则要求全部子资源 `Ready=True`，但像 `ProviderConfig` 这类根本没有 `status` 的对象永远等不到 `Ready`，会让整个 XR 永久卡死，这时就必须按 `fieldPath` 指定 `MatchCondition`、`MatchString`、`MatchInteger`、`NonEmpty`、`MatchTrue`、`MatchFalse` 或 `None`。举个例子，如果某个自定义辅助资源只在 `status.phase` 写入字符串 `Active`，你就应该写一条 `MatchString` 精确盯住该路径；需要特别克制的是 `None`——它等于宣布「创建出来就算好」，滥用它只会让上层业务在云资源尚未真正可用时就急着连库报错。

下面是一段遵循 Crossplane v2 写法的最小组合函数片段，展示了这三者怎么配合工作：

```yaml
apiVersion: pt.fn.crossplane.io/v1beta1
kind: Resources
patchSets:
- name: common-labels
  patches:
  - type: FromCompositeFieldPath
    fromFieldPath: spec.environment
    toFieldPath: metadata.labels["env"]
resources:
- name: database
  base:
    apiVersion: rds.aws.m.upbound.io/v1beta1
    kind: Instance
    spec:
      forProvider:
        region: us-east-1
  patches:
  - type: PatchSet
    patchSetName: common-labels
  readinessChecks:
  - type: MatchCondition
    matchCondition:
      type: Ready
      status: "True"
```

把目光停在 `resources[0].base.apiVersion` 这行上，你会注意到 `rds.aws.m.upbound.io` 里多了一个 `.m.` 标识——这正是 v2 命名空间作用域托管资源的典型 API 组命名习惯。通过 `patchSets` 复用 `env` 标签、通过 `readinessChecks` 显式盯住 `Ready=True`，这份配置把重复逻辑和就绪判据都写成了清晰的声明。

顺带提一下 `function` 的生态边界：一旦你的平台组合逻辑复杂到需要从外部查网段、循环生成动态数量的子资源，除了 `function-patch-and-transform` 之外，v2 的管线模式也允许你直接串入自定义 Go/Python 组合函数镜像，真正做到把模板渲染逻辑从 Crossplane 核心进程里解耦出去。

## 与 Terraform 的六维对照：时间结构如何重塑架构边界

立起四个核心抽象之后，我们终于可以跳出表面语法，在六个硬核维度上把 Terraform 和 Crossplane 彻底摊开比一次。

| 维度 | Terraform | Crossplane |
| :--- | :--- | :--- |
| 执行模型 | 一次性 `plan/apply`（跑完即退出） | 持续 Reconcile 控制循环（永不退出） |
| 状态存放 | 外部状态文件（`tfstate`） | Kubernetes 集群内的 CR 对象（`etcd`） |
| 漂移处置 | `plan` 时检测报告，交人拍板 | 控制器发现即自动纠回期望状态 |
| 谁来触发 | 人或 CI/CD 流水线 | 控制器本身（事件加周期重放） |
| 抽象层次 | HCL 模块（靠评审守边界） | XR/XRD 加 Composition（靠 API Schema 强约束） |
| 适用范围 | 几乎无边界（公有云、SaaS、CDN、本地） | 必须依赖运行中的 Kubernetes 控制面集群 |

概括成一句话就是：**Terraform 是供应工具，Crossplane 是控制回路；前者擅长把不存在的东西按评审差异建出来，后者擅长持续保证已经存在的东西永远没跑偏。**

为了让你更直观地感受两者在时间轴上的结构差异，我把它们的生命周期画成了并排对照图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph TF["Terraform：一次供应，结束即离场"]
        T1["人或 CI 发起 apply"] --> T2["读 tfstate 并调用云 API"]
        T2 --> T3["写回新 tfstate"]
        T3 --> T4["进程退出，窗口内无人值守"]
    end
    subgraph CP["Crossplane：控制回路，永不结束"]
        C1["控制器开启一轮 Reconcile"] --> C2["读 MR 期望状态 spec.forProvider"]
        C2 --> C3["读云侧实际状态"]
        C3 --> C4{"期望与实际一致？"}
        C4 -->|"一致"| C5["更新 Ready 条件"]
        C4 -->|"不一致"| C6["立即调用写 API 纠回"]
        C5 --> C1
        C6 --> C1
    end

    classDef exit fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef loop fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef norm fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class T1,T2,T3,C2,C3,C4,C5,C6 norm
    class T4 exit
    class C1 loop
```

图 2 Terraform 一次性供应退出模型与 Crossplane 持续控制回路模型对比

从上图中不难看出，这两套诞生在差不多同一时期（2014 至 2015 年）的声明式方案，对「失败、状态、漂移和安全审批」给出了截然相反却各自自洽的工程回答。

先看对「失败」的定义。在 Terraform 里，`apply` 中途崩掉意味着状态账本记录了半成品，往往得人工介入查状态甚至 `import` 收拾残局；而在 Crossplane 里，单轮协调失败只是 `status.conditions` 里亮起一个 `False`，下一轮循环会自动按退避间隔重试——失败从「发布事故」降级成了「收敛中的临时状态」。

再看对「状态」的保管。很多介绍文章爱吹嘘 Crossplane「无状态」，这其实是个误导：它只是把原本放在 S3 桶里的 `tfstate` 搬进了 Kubernetes 的 `etcd`。

**Crossplane 并没有消灭状态，而是把状态文件换成了 `etcd`，把文件备份风险换成了有状态控制面集群的容灾风险。**

你想一下恢复难度就明白了：S3 上的 `tfstate` 丢了，哪怕没有版本化备份，理论上还能对着资源命名规则一个一个 `terraform import` 拼回来；可如果 `etcd` 彻底损坏且没有快照，集群里所有 MR 和 XR 的关联关系、`resourceRefs` 以及 `crossplane.io/external-name` 注解会瞬间灰飞烟灭，重建映射表的难度高出整整一个数量级。关于 `etcd` 的底层状态模型与备份边界，你可以结合 [[云原生/Kubernetes核心原理与架构/07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache|状态存储与乐观并发]] 进一步印证。

接着看抽象层次与组合能力的分野。Terraform 的复用单位是 HCL 模块，本质上靠约定与代码评审维持边界，而且它的视野止步于 Provider API；如果想把「一个业务 Deployment 加上它依赖的云数据库」打包成同一个交付单元，Terraform 得再绕道 Kubernetes Provider 或 Helm Provider。

而在 Crossplane v2 里，Composition 可以把任意 Kubernetes 原生对象（`Deployment`、`Service` 乃至第三方 CRD）和公有云 MR 装进同一个 XR 里统一展开和聚合就绪。举个例子，业务团队申请一套带后端数据库的内部服务时，一份 XR 就能同时展开托管数据库实例、挂载数据库凭据的 Kubernetes `Secret` 以及连接该凭据的应用 `Deployment`；对于想要建设内部开发者平台（IDP）的团队来说，这意味着业务开发者只需要提交一份声明，应用和它依赖的云资源就会一起收敛。

不仅如此，如果把视野再拉回日常变更对比上，你还会看到「失败」的语义在这两套系统里完全不在同一个维度。在 Terraform 里，一次 `apply` 执行到一半撞上配额不足退出，留下来的是「部分成功、需要人工核对账本」的半成品现场；而在 Crossplane 里，这一轮失败只会把对应 MR 的 `Synced` 条件标成 `False` 并把原因写进 `message`，一旦管理员提完配额，下一轮退避重试就会自动接着往前收敛，无需任何人手工修状态文件。

至于不可变字段的分歧，也完全折射出两种模型的风险偏好：Terraform 选择删了重建，用短暂中断换取配置严格一致；Crossplane 选择停下报错，用「改了没生效、Condition 长期 `False`」的困惑换取绝不误删生产对象。选哪一种，归根结底看你更怕服务中断还是更怕配置滞后。

再看安全边界的挪移。Terraform 的安全防线是「人看懂 `plan` diff」；Crossplane 自动纠偏没有「等人点确认」这一步，它的安全防线前移成了「Git 里的 `forProvider` 和 Composition 写得对不对」。

反过来推演一下破坏速度：假如一个工程师把某项安全参数写错了，Terraform 在下次 `plan` 时会把改动亮出来让人拦下；Crossplane 则会极其忠诚且迅速地把那个错误参数同步到全量云资源上，波及速度比人工跑命令快得多。这也直接碰撞到了大公司的变更审批制度——如果审计部门要求「每一次修改云资源都必须人工审批」，那一个每分钟都可能调 API 的控制器就会立刻违规。你必须在流程制度里白纸黑字写清楚：审批的对象是声明（Git PR 合并），执行与纠偏由控制器在授权范围内自动完成。

最后是绕不过去的引导（Bootstrap）难题。Crossplane 自己就住在一个 Kubernetes 集群里，那么用来托管 Crossplane 的这只管理集群、底层 VPC 网络以及最初的 IAM 角色到底由谁来创建呢？

答案几乎毫无悬念：还是由 Terraform 来建。正因如此，业界最成熟、最主流的架构从来不是谁消灭谁，而是清晰的三段式互补——用 Terraform 供应引导集群、多云账户、SaaS、CDN 和本地网络设备这些底座，用 Crossplane 接管集群内外需要长期维持一致与自助申领的云资源，再配合 GitOps 工具把所有声明持续送进集群。

但这里必须提前提醒一句：三套工具叠在一起时，各自的故障域边界一定要画清楚。否则一旦某个数据库连不上，Terraform 组说自己只建了 VPC、Crossplane 组说 MR 显示 `Synced=True`、GitOps 组说 Argo CD 全绿，一次本来十分钟能定位的问题就会在三套系统之间来回踢皮球。

快速决策时，你只需要连问自己三个问题：这套资源建好后需不需要持续自动纠偏？团队有没有能力长期值守一个生产级 Kubernetes 控制面？资源是不是主要集中在 Kubernetes 生态范围内？只要有两项回答「否」，继续用 Terraform 配合 CI 流水线往往更省心、更划算。

## 设计平台 API 与读懂健康信号：从 Composition 反模式到 Ready 聚合算法

当你真下定决心用 Crossplane 搭建自助基础设施平台时，遇到的第一个设计大考就是：给业务团队暴露的 XR schema 到底该长什么样？

判断一个 Composition 该包进哪些东西，最实用的出发点不是「我能调多少云 API」，而是「平台团队向业务承诺兜住哪些底线」。实践里一个完整的业务能力单元通常覆盖六大块，而且每一块都有最容易被漏掉的暗角。

- 网络：包含 VPC、子网、安全组和负载均衡，最常漏掉的是出方向规则与私网互通约束——一旦出向默认放开，安全合规审查往往直接打回。
- 计算：包含实例规格、节点组和运行时参数，最常漏掉的是实例代际升级路径，两年后老规格停售时业务根本没法平滑迁移。
- 存储：包含块卷、对象桶和备份保留策略，最常漏掉的是删除保护与快照保留周期，而数据层面的误删几乎永远不可逆。
- 权限：包含 IAM 角色、服务账号与访问密钥，最常漏掉的是权限回收与密钥定期轮转，一旦开宽后面极难收紧。
- 监控：包含告警规则、日志投递与指标仪表盘，最常漏掉的是告警接收人与值班升级路径，等真出故障才发现没人收到通知。
- 标签规范：包含成本中心、环境等级、项目归属和负责人，最常漏掉的是强制校验，事后靠人工补齐账单归属基本是不可能完成的任务。

划定字段的黄金标尺非常朴素：凡是业务团队容易写错、一旦出错平台要背锅的东西，全部封装死在 Composition 内部；凡是业务团队比平台更清楚的选择（比如副本数、容量档位、环境等级），才暴露成 XR 字段，并且尽量给足合理默认值，把字段总数克制在个位数到十几之间。

反观落地失败的团队，几乎无一例外踩进了下面三个 Composition 反模式。

- 反模式一：把全部 `forProvider` 参数原样暴露上去。一个 XR 堆出三四十个字段，和底层云 API 一一对应，看起来很「灵活」，其实平台已经退化成了毫无保障能力的转发层——业务填错参数互相甩锅，底层云 API 一改版，上层 XR 也得跟着大改。
- 反模式二：把所有依赖塞进同一个巨型 XR。一个对象同时展开数据库、缓存、消息队列、对象存储和 CDN 四十个资源，结果只要任何一个边缘组件没就绪，整个 XR 的 `Ready` 就永远卡在 `False`，改一个缓存超时还被迫把整棵树重新协调一遍。合理切法是按生命周期与故障域拆开，活三年的数据库和每周变的 CDN 不该绑死在一起。
- 反模式三：在 Composition 模板里堆满 `if/else` 条件分支。写着「如果环境是生产就多造三个资源」，模板越来越难读也根本没法全分支测试。真正干净的做法是把选择留在 API 层——用不同的 XR 类型或不同的 Composition 来表达差异。

同时，在设计 XR 字段命名时有一条非常管用的判断标准：字段的语义层次必须高于底层云资源的参数层次。举个例子，「开启三个可用区容灾（`multiAZ: true`）」就是好字段，因为业务团队确实知道自己的可用性等级；而把「子网 ID 列表、路由表数组和 NAT 网关配置」原封不动摆进 XR 要求业务手填，那就是坏字段，因为它把平台团队本该承担的网络架构责任又推了回去。

另外，别忘了用 `ToCompositeFieldPath` 把连接端点、实例标识和状态摘要显式聚合回 XR 的 `status` 上，否则业务团队每次想拿个地址还得钻进底层翻 MR，很快就会厌弃你设计的这套平台 API。对于真正高频使用的敏感连接信息（如账号密码），则应继续通过 `writeConnectionSecretToRef` 投递进同命名空间的 `Secret` 对象，绝不要明文放进 XR 的 `status` 里对外展示。

平台接口搭好了，调参时也得记住每个旋钮的两面账，没有哪个默认值可以闭着眼睛改。

`crossplane.io/poll-interval` 调大之后漂移发现变慢、对账周期拉长；调小则会把云 API 调用量成倍推高，随时撞上限流。`--min-poll-interval` 默认是 `1s`，记住它是允许设置的下限，绝不是推荐给全量资源的轮询目标。

`revisionHistoryLimit` 默认为 `1`，调大会留存更多旧版修订和 CRD 定义，持续抬高 API Server 内存消耗；调小则削弱了故障时的回退余地。`compositionUpdatePolicy` 默认 `Automatic` 会让模板变更瞬间波及所有存量 XR，风险扩散极快；改成 `Manual` 虽然安全，却容易在几百个应用间积累出版本债务。至于 `readinessChecks` 设太松会制造假就绪让下游连库报错，设太严则 XR 长期停在 `False`；`managementPolicies` 权限放太宽则误删风险大，收太窄则漂移修不回来。

接下来进入日常值班最硬核的一课：看懂 Crossplane 的健康条件。

每一个 XR 和 MR 的 `status.conditions` 里，都躺着两面最核心的旗帜——`Synced` 和 `Ready`。它们回答的是两件完全不同的事情，混用会立刻导致告警噪音爆炸。

| `Synced` 状态 | `Ready` 状态 | 真实含义 | 值班排查方向 |
| :--- | :--- | :--- | :--- |
| `True` | `True` | 协调成功且云资源完全就绪 | 正常状态，无需介入 |
| `True` | `False` | 本轮协调没有报错，但资源仍在创建或部分未就绪 | 查看 XR 的 message 定位具体卡住的 MR，多数会随云侧完成自动转绿 |
| `False` | `True` | 协调过程出错，但既有的底层云资源当前仍可用 | 重点检查 `Synced` 的 reason（如权限过期、字段报错或 `ReconcilePaused` 维护暂停） |
| `False` | `False` | 协调本身失败且资源不可用 | 立即排查 Composition 管线报错、函数异常或云凭据权限，空等重试绝不会自愈 |

**`Synced=True` 但 `Ready=False` 代表控制器仍在正常工作，只有 `Synced=False` 才是必须立刻介入的协调故障。**

在 MR 层面，除了常见的 `Ready` reason（`Available`、`Creating`、`Deleting`、`Unavailable`、`Unknown`）和 `Synced` reason（`ReconcileSuccess`、`ReconcileError`、`ReconcilePaused`）之外，基于 Upjet 生成的 Provider 还会多出 `AsyncOperation` 和 `LastAsyncOperation` 两个极宝贵的条件。当一个云数据库创建动辄要跑十分钟时，直接看 `LastAsyncOperation` 是 `Success`、`ApplyFailure` 还是 `DestroyFailure`，比去捞几万行容器日志快得多。

XR 的 `Ready` 并不是凭空生成的，而是沿树形结构一层层向上聚合上来的。我把这种「局部未就绪拖住全局、消息逐级向上汇总」的机制画成了下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    XR["XR 复合资源<br/>Synced=True / Ready=False"] --> PIPE["Composition 管线<br/>展开并聚合子资源状态"]
    PIPE --> M1["MR 网络<br/>Synced=True / Ready=True"]
    PIPE --> M2["MR 数据库<br/>Synced=True / Ready=False<br/>reason = Creating"]
    PIPE --> M3["MR 存储<br/>Synced=True / Ready=True"]
    M2 --> CL["云端 API：实例创建中"]
    M1 -.->|"就绪"| XR
    M3 -.->|"就绪"| XR
    M2 -.->|"未就绪名称写入 XR message"| XR

    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class M1,M3 ok
    class XR,M2 bad
    class PIPE,CL mid
```

图 3 XR 通过聚合各托管资源状态计算 `Ready` 条件的传递路径

如上图所示，顺着聚合反向往下查，就能得到一套百试百灵的四步排障顺序：第一步看 XR 的 `Ready` 条件和 `message`，直接锁定卡在哪个子资源上；第二步看 `resourceRefs`，查清对应的 MR 名字和所在命名空间；第三步查那个 MR 的 `Synced`、`Ready` 以及 Upjet 的 `LastAsyncOperation`；第四步前几步还定位不出，再去翻 Provider Pod 日志和云 API 的具体错误码。

我们不妨直接模拟一次真实的 `kubectl describe` 排查现场，看看这套顺序有多省时间。

```text
# 1. 查看 XR 状态，先看 Ready message 锁定子资源
Status:
  Conditions:
    - Type: Synced
      Status: "True"
      Reason: ReconcileSuccess
    - Type: Ready
      Status: "False"
      Reason: Creating
      Message: "Unready resources: database"
  Resource Refs:
    - apiVersion: rds.aws.m.upbound.io/v1beta1
      kind: Instance
      name: orders-db-mr

# 2. 顺着引用查 orders-db-mr，直接命中 Upjet 异步操作失败原因
Status:
  Conditions:
    - Type: Ready
      Status: "False"
      Reason: Unavailable
    - Type: LastAsyncOperation
      Status: "False"
      Reason: ApplyFailure
      Message: "InvalidParameterCombination: instance class not supported in AZ"
```

把目光停在最后那行 `InvalidParameterCombination`，从发现问题到定位根因前后不到三十秒，甚至连 Provider Pod 的一行日志都没打开过。

另外，记住 `Ready` 和 `Synced` 的另一层用法是把故障定位从日志检索变成结构化分诊。当平台同时托管上百个业务 XR 时，直接按 `Synced=False` 聚合告警就能在几秒内挑出真正卡住的声明，而不会因为十几个新创建的数据库还在正常初始化（`Synced=True, Ready=False`）就半夜把值班工程师吵醒。

对于平时需要追踪单个 XR 到底展开了哪一串下层对象的场景，也可以直接借助 Crossplane CLI 提供的追踪类命令（具体子命令名随版本略有变化，以对应版本官方文档为准）把四层对象关系一次性打印成树状视图，大幅减少反复切命令查 `resourceRefs` 的手工动作。同时还要提醒你警惕第四种组合（`Synced=False`）里一个极其容易虚惊一场的原因：`crossplane.io/paused` 维护暂停注解会让控制器主动停手并把 reason 置为 `ReconcilePaused`，此时底层云资源往往完全健康，看到红灯前先排除是不是同事正在做变更暂停。

另外，记住删除同样是一条就绪路径。删除时 XR 的 `Ready` 条件 reason 会变为 `Deleting`；一旦发现 XR 卡在删除态半小时不动，通常只有三个方向——云端资源本身删不掉（存在依赖或开了删除保护）、某个组合函数未返回完成信号、或者子资源挂着无人处理的 Finalizer。在 v2 文档里，最后手段是手动摘除 `composite.apiextensions.crossplane.io` 这个 Finalizer，但务必看清代价：这会直接跳过等待删掉 K8s 对象，遗留云端孤儿资源继续计费。同时还要留神 `kubectl delete --cascade=orphan`，一旦用了它，Kubernetes 会接管子对象去留，Crossplane 原定的删除策略便不再生效。关于 Finalizer 卡死的完整排查，你可以直接对照 [[云原生/Operator与控制面扩展/03 Finalizer 与 OwnerReference——垃圾回收器原理、级联删除与 Terminating 卡死排查|Finalizer 与 OwnerReference]]。

## 和 GitOps 叠加时的三个暗坑：回写循环、健康误判与删除打架

因为 XR、Composition 和 XRD 本质上都是标准的 Kubernetes API 对象，把 Crossplane 和 Argo CD 或 Flux 叠在一起看起来顺理成章——GitOps 负责把声明稳稳送进集群，Crossplane 负责把声明稳稳变成云资源。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    GIT["Git 仓库<br/>存放 XRD / Composition / XR"] -->|"Argo CD 或 Flux 同步"| K8S["Kubernetes API Server"]
    K8S -->|"触发协调"| XC["XR 控制器"]
    XC -->|"展开并更新"| MR["托管资源 MR"]
    MR -->|"Provider 调云 API"| CL["真实云资源"]
    CL -.->|"现状回读"| MR
    MR -.->|"Conditions 汇总"| XC
    XC -.->|"Ready / Synced"| K8S
    K8S -.->|"health.lua 回读状态"| GIT

    classDef git fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef cloud fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class GIT git
    class K8S,XC,MR ctrl
    class CL cloud
```

图 4 GitOps 与 Crossplane 叠加时的声明同步与健康状态回读分工

但正如上图所示，当你把两个都自称「面向终态的声明式系统」叠在同一个集群里时，它们的默认假设会在三个地方正面打架。

第一个暗坑是控制面回写引发的 diff 拉锯循环。

Crossplane 在正常运转时会主动往对象的 `spec` 里写东西：在 XR 上，控制器会往 `spec.crossplane` 子树回写选中的 Composition 名称、修订号以及展开后的 `resourceRefs`；在 MR 上，延迟初始化会把云侧分配的默认参数回填进 `spec.forProvider`。

Argo CD 拿 Git 里的极简 YAML 去和集群里的 live 对象一比对，立刻就会报警 `OutOfSync`；要是你又开了自动同步，Argo CD 就会试着用 Git 版本把这些字段抹掉，控制器下一秒又写一遍，两个系统原地拔河，把真正有价值的漂移告警彻底淹没在噪音里。

解决办法是在 Argo CD 里配好 `ignoreDifferences` 忽略 `spec.crossplane` 以及由 Provider 回填的 `spec.forProvider` 路径（或者启用服务端 diff 对比）。关于 `status` 子资源则视工具而定：有些 GitOps 工具默认自动忽略 `status`，另一些则会把它算进差异导致每次协调完就闪一次「待同步」，如果是后者，同样需要显式忽略 `/status` 子树。

**在 Crossplane 加 GitOps 的组合里，Git 保存的是声明意图，而不是包含回写字段与 status 的集群完整快照。**

这恰恰与 Terraform 的状态文件角色完全相反——那边状态必须严密保存和加密，这边状态则是由控制面持续重算出来的。如果你们团队在制度上接受不了「集群里有 Git 没写过的字段」，那就说明不适合上 Crossplane。

第二个暗坑是健康判断默认失真。

Argo CD 内置了 Deployment、StatefulSet 的健康规则，但对 Crossplane 的自定义资源一无所知。不加定制的话，刚提交上去、云数据库其实还在建着的 XR，在界面上很可能显示成刺眼的错误 `Healthy` 或者一直卡在 `Progressing`。

官方文档给出的解法是在 `argocd-cm` 的 `resource.customizations` 里加上针对 `Synced`、`Ready` 与 `LastAsyncOperation` 的自定义 `health.lua` 脚本：

```lua
hs = {}
hs.status = "Progressing"
hs.message = ""
if obj.status ~= nil and obj.status.conditions ~= nil then
  for _, condition in ipairs(obj.status.conditions) do
    if condition.type == "Synced" and condition.status == "False" then
      hs.status = "Degraded"
      hs.message = condition.message
      return hs
    end
    if condition.type == "LastAsyncOperation" and condition.status == "False" then
      hs.status = "Degraded"
      hs.message = condition.message
      return hs
    end
    if condition.type == "Ready" and condition.status == "True" then
      hs.status = "Healthy"
      hs.message = condition.message
      return hs
    end
  end
end
return hs
```

这段脚本把 `Synced=False` 和 `LastAsyncOperation=False` 精准映射成 `Degraded`，只有 `Ready=True` 才亮起 `Healthy`，其余中间态老老实实标为 `Progressing`，界面信号立刻变得可信。

同一份官方指南里还有三条极容易漏掉的配套调优（建议搭配 Argo CD 2.4.8 及以上版本）。第一条是把资源跟踪方式从标签式改成注解式，原因是 Crossplane 在展开复合资源时经常会生成带随机后缀的子对象或改写元数据，传统标签式跟踪很容易把这些动态生成的对象跟丢。

第二条是在资源排除列表里屏蔽海量的 `ProviderConfigUsage` 对象——每建一个 MR 都会伴生一条用法引用记录，如果不排除，几百上千条辅助记录会把 Argo CD 界面撑得异常卡顿。第三条是随着 CRD 数量暴增，把 Argo CD 访问 Kubernetes API Server 的客户端 QPS 从默认的 `50` 调高到 `300`，否则光是在集群里 list/watch 自定义资源就会先把同步队列卡在限流上。

第三个暗坑藏在平时几乎测不到的删除路径上。Crossplane v2 文档明确提醒：Argo CD 在清理（prune）资源和删除 Application 时默认采用前台（`foreground`）传播策略，而这会导致 Crossplane 自己的删除策略直接被忽略，并在 XR 上抛出告警事件——父对象会被死死卡在 `Deleting` 等所有子资源先走。

解法是把 Application 的删除传播和终结器改成后台模式，下面是一个可直接对照的 Argo CD `Application` 关键配置片段：

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: platform-databases
  namespace: argocd
  finalizers:
  - resources-finalizer.argocd.argoproj.io/background
spec:
  syncPolicy:
    syncOptions:
    - PrunePropagationPolicy=background
  ignoreDifferences:
  - group: "*"
    kind: "*"
    jsonPointers:
    - /spec/crossplane
```

这段配置同时解决了两大冲突：既通过 `background` 终结器与 `PrunePropagationPolicy=background` 让 Crossplane 重新掌握删除顺序，又用 `ignoreDifferences` 排除了控制器回写进 `spec.crossplane` 的机制字段。当然，叠加完毕后别忘了把三件事的归属彻底划清：协调重试归 Crossplane（GitOps 重试只是重发一次 YAML，不懂云 API 异步退避）；审计链归 Git 提交历史加 Kubernetes API Server 审计日志；告警信号归 Prometheus 采集的 `Synced` 与 `Ready` 指标。

**两个都自称「声明式」的系统叠在一起时，默认值往往会在平时测不到的删除路径上正面打架。**

## 上生产之前必须接受的五本账：调谐延迟、CRD 压力与反例边界

聊完亮点和集成方法，现在到了整篇文章最诚实的一节——把 Crossplane 光鲜功能表背后的五本硬账全部摊开算清楚。

第一本账是 Provider 版本与云 API 演进的强耦合。云厂商天天在加字段、弃接口，Provider 就得跟着不断发版并改动 CRD，升级节奏根本不由你说了算。官方文档甚至专门警告过自动依赖降级的三种严重后果：新版缺失 CRD 导致既有的 MR 沦为无人管理的孤儿、降级版本丢字段导致数据损失、CRD 存储版本切换卡死后续升级。

守住这条防线需要四条硬纪律：用镜像 digest 摘要固定 Provider 版本绝不用浮动 Tag；把 `revisionActivationPolicy` 改设为 `Manual`，让升级变成受控的独立变更而不是流水线的副作用；先在预发控制面观察 `ProviderRevision` 的 `HEALTHY` 条件；以及把 Provider 升级纳入季度维护窗口，和云厂商 API 弃用公告保持同步。

第二本账是调谐延迟——它是分钟级，绝不是秒级。

很多团队习惯了「接口提交即完成」，却忘了控制回路的响应时间是四段相加而成的：第一段是发现漂移，由平台配置的轮询间隔决定，可控但需要拿云 API 调用量去换；第二段是调用云 API，取决于云厂商接口耗时与限流配额，几乎压不动；第三段是云端真正完成创建或变更，数据库动辄几分钟到十几分钟，完全不可压缩；第四段是状态回写与向上聚合，依靠 Watch 推送，通常只需秒级。

我们先拿发现漂移来说，MR 轮询由 `--poll-interval` 控制（单个资源可用 `crossplane.io/poll-interval` 注解覆盖，`--min-poll-interval` 默认 `1s`）。假设轮询间隔设成 1 分钟、漂移随机发生在周期内，平均发现延迟就是 30 秒，最坏接近 60 秒。

再做一次完整的示例推算（非特定云厂商承诺，真实环境务必实测）：轮询 1 分钟、云 API 调用 30 秒、云端执行完成 2 分钟，那么一次漂移从发生到彻底纠回，中位数大约需要 3 分钟，尾部接近 5 分钟；要是赶上创建托管数据库这类异步任务，尾部延迟会直接飙到十几分钟。

> [!note] 备注：`crossplane.io/reconcile-requested-at` 的真实作用范围
> 给对象打上 `crossplane.io/reconcile-requested-at` 注解确实能跳过轮询等待、把第一段「发现延迟」压到几秒钟，但它压根缩短不了云厂商创建数据库和排空连接的那两段物理时间。对外承诺 SLA 时，务必写成「最终一致，N 分钟内完成」，并把 `Ready=True` 作为唯一交付信号。

**控制回路把变更时间压进了分钟级，但也要求上层系统把交付承诺改写成「最终一致、以 `Ready=True` 为准」。**

第三本账是拉长到四层的排障调用链。每次排查「为什么我的库还没好」，你都要沿着下图所示的四层翻译关系一路追下去。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    L1["第一层：XR 复合资源<br/>看 Ready 条件的 message"] --> L2["第二层：Composition 管线<br/>看修订版本与函数渲染结果"]
    L2 --> L3["第三层：MR 托管资源<br/>看 Synced / Ready / LastAsyncOperation"]
    L3 --> L4["第四层：公有云 API<br/>看错误码、配额上限与依赖占用"]
    L4 -.->|"错误摘要回写"| L3
    L3 -.->|"状态向上聚合"| L1

    classDef top fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef bot fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class L1 top
    class L2,L3 mid
    class L4 bot
```

图 5 Crossplane 排障的四层翻译链与证据回溯方向

如上图所示，要压低值班时的上下文切换成本，只有三条路：老老实实遵循上一节的四步条件排查法、善用 Crossplane CLI 的追踪子命令把四层串成一张树状视图，以及提前在值班手册里划清楚「哪一层报错归哪个团队认领」，免得把云账号配额用光当成平台 Bug 查一整天。

第四本账是海量 CRD 压向 API Server 的内存与限流账单。

Crossplane 官方文档坦诚承认，装几个基于 Upjet 的全家桶 Provider 就会往集群里塞进几百个 CRD。参考社区公开设计文档里那组 2022 年的测量数据（特别注明：测于当时版本的 Provider 与 Kubernetes v1.23，不可直接视作当前版本承诺）：装满 780 个 CRD 后，`kube-apiserver` 的常驻内存从约 600 MB 飙升到峰值约 3.8 GB、稳定在约 3.2 GB，常驻堆约 1.4 GB，其中光是日志库计数器分配就吃掉了约 356 MB。另一种极端情形下，190 个各含 5,000 个 schema 属性的 CRD，就能吃掉约 5 GB 堆内存。

客户端发现缓存同样遭殃：冷缓存下敲一条普通的 `kubectl get pods`，当集群有 192 个 API GroupVersion 时耗时约 10 秒（kubectl 1.24 限流参数；1.23 旧参数约 20 秒），368 个时拖到约 30 秒（旧参数约 50 秒）；而发现缓存每隔 10 分钟就过期一次，这意味着你每 10 分钟就得重付一次这笔账。

按这个量级做一次示例推算：假如你的平台装了三个云 Provider 家族、每家 150 至 300 个 CRD，总量落在 500 至 900 个区间，API Server 内存增量大约在 1 至 3 GB，Argo CD 的客户端 QPS 也会率先撞上默认的 `50` 上限（这正是前文建议调到 `300` 的由来）。

缓解这笔账的手段有四条，每一条都直击内存和发现缓存的痛点。第一条是尽量安装按资源族拆开的轻量 Provider，只装业务真的会用到的族（比如仅装 RDS 和 S3），绝不顺手装全家桶。

第二条是利用 Crossplane v2 提供的 `ManagedResourceDefinitions` 机制，把安装好的 Provider 里的 CRD 变成「按需激活」——哪怕包镜像里打包了两百种云资源定义，只要你的平台只用到其中二十种，就可以只激活那二十个 CRD，直接把 API Server 的常驻内存和 schema 解析开销砍掉一大半。

第三条是物理隔离：把 Crossplane 独立部署在专门的基础设施管理集群里，绝不让它和线上核心微服务争抢同一台 `kube-apiserver` 的内存与 QPS。第四条则是在 Argo CD 和各类 Web 控制台里排除 `ProviderConfigUsage` 等内部关联对象，减少无效的 watch 连接和前端渲染负载。

至于具体环境中多大规模会触发 API Server 内存告警、客户端 discovery 缓存到底要花几秒，务必在预发集群里按实际要安装的 Provider 组合亲自压测一次，切忌直接拿 2022 年的旧测量值当作当前版本的 SLA 保证。

第五本账最沉重——集群本身成了全公司的基础设施控制面。

集群一旦瘫痪，云上正在跑的数据库和负载均衡并不会立刻断流，但再也没人发现漂移、处理删除或响应新申请；更棘手的是，故障期间运维同事在控制台做的任何紧急修改，都会在集群恢复后的第一轮协调里被无情纠回，冲突排查极其痛苦。

平时就要把这座管理集群当成一级核心生产系统对待：与业务工作负载物理分离、`etcd` 定时快照并定期演练恢复、Crossplane 核心和 Provider 配齐多副本与 PodDisruptionBudget 并跨可用区部署。

同时你必须提前把恢复顺序写死进灾备手册：第一步先恢复 `etcd` 与 API Server；第二步确认 Crossplane 核心和各 Provider Pod 全部健康就绪；第三步观察既有 XR 与 MR 的 `Synced` 条件是否重新回到 `True`；第四步确认全部稳住后，才放行新的业务变更。绝对不能把顺序反过来做，否则很可能在集群半恢复状态触发大面积错误重建；并且还要立下一条硬规矩——控制面不可用期间原则上禁止手工改云资源，确需紧急变更必须全量登记并在恢复后同步核对声明。

收束之前，把三个最常见的失败反例摆在你面前当提醒。

第一个反例是「把 Crossplane 当 Terraform 用」：`apply` 完看到资源建出来了，就再也没人盯 `Synced` 和 `Ready` 告警，结果控制面在后台悄悄把救火操作改回去却无人知晓。要知道 Terraform 失败至少还有流水线红灯，而 Crossplane 失败只是对象上的一个 `False` 条件——没人订阅告警，故障就等于不存在。

第二个反例是把 Composition 写成暴露几十个底层字段的转发层，平台彻底丧失抽象与责任边界——只要某个 XR 的字段数超过二十且一半以上是直译云参数，它基本就已经退化成转发层了。

第三个反例是按秒级交付对业务承诺「提交马上可用」，逼得业务代码自己包一层超时轮询重试，不仅制造大量误报，还把控制回路的复杂度又退回给了业务方。

最后列清五个明确不该强上 Crossplane 的错配场景：第一是没有生产级 Kubernetes 运维能力、也不打算养专职集群值守团队的组织；第二是资源大量散落在 K8s 生态之外（多云账号、CDN、边缘网络、SaaS）的公司，把每类资源都转成 CRD 极不经济；第三是一次性存量迁移项目，迁移期双写对账成本立刻到来而收益遥遥无期；第四是审计制度要求「每一次执行动作都必须逐次人工审批」却不愿改成「审批声明」的组织；第五是规模极小、一年变不了几次的环境，用 Terraform 配合一条流水线远比维护整套控制面划算。

**愿意付清控制面的五本账，你换来的是持续收敛与 API 级自助平台；不愿意付清，Terraform 配合干净的流水线依然是更划算的选择。**

## 总结

在今天这篇文章中，我为你详细讲解了 Crossplane 如何通过持续控制回路重塑云资源管理范式，以及它与 Terraform 的本质分野和生产落地代价。

回顾整条主线，Crossplane 绝不是「用 YAML 写 Terraform」，而是把基础设施的时间结构从「人触发、执行完即退出」改造成了「控制器常驻、无休止对账」。通过 Provider、托管资源（MR）、复合资源（XR/XRD）与 Composition 这四个抽象，Crossplane v2 不仅把资源默认收归命名空间作用域、取消了 `Claim` 并用组合函数取代内置模板，还借助 API Server 的 schema 和 RBAC 把平台能力边界变成了不可绕过的强契约。与此同时，我们也没有回避控制回路的另一面：除了与 Terraform 在状态介质（`etcd` 对比 `tfstate`）、不可变字段（停下报错对比删除重建）与漂移纠偏上的六维取舍之外，在 Argo CD 叠加场景里还必须填平回写 diff 循环、`health.lua` 定制和前台删除传播冲突这三个暗坑，并坦然接受 Provider 强耦合、分钟级调谐延迟、四层排障调用链、海量 CRD 压迫 API Server 以及集群即控制面这五本硬账。对于绝大多数生产平台而言，用 Terraform 建集群与跨域底座、用 Crossplane 持续维持云资源一致、再用 GitOps 输送声明，依然是未来几年最务实的组合。记住在接通告警、划清 `Synced` 与 `Ready` 语义之前，不要急着把生产资源交给无值守的控制循环。如果你对自定义控制器的代码级幂等与状态机设计感兴趣，可以结合 [[云原生/Operator与控制面扩展/00 专栏导览|Operator 与控制面扩展]] 进一步深挖；而在下一篇文章中，我将带你走进交付流水线的核心环节——深入拆解 [[云原生/平台工程与IaC/04 GitOps 与应用交付——Helm、Kustomize、ArgoCD 与漂移检测|GitOps 与应用交付]]。

## 参考资料

1. Cloud Native Computing Foundation, *Cloud Native Computing Foundation Announces Graduation of Crossplane* (2025-11-06): https://www.cncf.io/announcements/2025/11/06/cloud-native-computing-foundation-announces-graduation-of-crossplane/
2. Crossplane Documentation, *What's New in v2?* (Namespaced Scope, Claim Removal, Composition Functions): https://docs.crossplane.io/v2.5/whats-new/
3. Crossplane Documentation, *Composite Resources* (`Synced` & `Ready` Conditions): https://docs.crossplane.io/v2.5/composition/composite-resources/
4. Crossplane Documentation, *Compositions* (`compositeTypeRef`, Pipeline Mode, Revisions & Deletion Policies): https://docs.crossplane.io/v2.5/composition/compositions/
5. Crossplane Documentation, *Managed Resources* (`forProvider`, `managementPolicies`, Late Initialization): https://docs.crossplane.io/v2.5/managed-resources/managed-resources/
6. Crossplane Documentation, *Providers* (Installation, Revisions, Dependencies & CRD Pressure): https://docs.crossplane.io/v2.5/packages/providers/
7. Crossplane Documentation, *Configuring Crossplane with Argo CD* (`health.lua`, QPS & Deletion Propagation): https://docs.crossplane.io/v2.5/guides/crossplane-with-argo-cd/
8. Crossplane Design Document, *Performance Issues of Deploying Thousands of CRDs* (2022 Benchmarks): https://github.com/crossplane/crossplane/blob/main/design/one-pager-crd-scaling.md
