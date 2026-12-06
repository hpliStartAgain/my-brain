---
title: "Crossplane——用 K8s 管云资源"
date: 2026-12-01
tags: [Kubernetes, 云原生, 运维, 软件架构]
keywords: [Crossplane, Composition, Managed Resource, Composite Resource, XRD, 持续协调, 控制回路, IaC, GitOps, 平台工程]
aliases: []
---

# 03 Crossplane——用 K8s 管云资源

**摘要：**

把云资源交给 Kubernetes 管，最常见的误读是把它当成"用 YAML 写 Terraform"：换一层壳子，行为不变，只是配置语言从 HCL 换成了 CRD。本文要论证的恰恰相反——Crossplane 改变的不是写配置的语法，而是资源供应的时间结构。它把一次性的 apply 换成永不停歇的 reconcile，于是状态从文件搬进了 etcd，触发者从人换成了控制器，漂移处理从"plan 时发现"变成"下一次循环自动纠回"，不可变字段的处理从"删除重建"变成"停下报错"。这条范式差别决定了它能做什么、不能做什么，也决定了它的成本落在哪里。全文先用四个核心抽象（Provider、Managed Resource、Composite Resource、Composition）解释一条展开链路：用户写 XR，Composition 把它展开成一组 MR，Provider 控制器再把 MR 变成真实的云资源；随后给出与 Terraform 的六维对照表与选用判据，讨论平台能力该怎么设计、Ready 条件怎么算出来、与 GitOps 叠加时的几个坑，最后诚实列出上 Crossplane 之前必须接受的五件事：Provider 与云 API 耦合、分钟级调谐延迟、四层调试链路、CRD 数量爆炸，以及集群本身变成控制面。

---

> [!info] 本列的边界与阅读顺序
> 本列讲 IaC（Infrastructure as Code）与交付流水线：三代演进、Terraform、Crossplane、GitOps、渐进式交付、基础设施 CI/CD。Crossplane 是什么、CRD 与控制器如何工作不在本篇重讲，机制底色见 [[12 CRD 与 Operator 模式：自定义控制器与扩展 K8s]]；控制器的幂等设计与条件用法见 [[02 Reconcile 的幂等设计——状态机、条件与终态]]；Helm/Kustomize 的基础见 [[05 应用交付——Helm Kustomize 与 GitOps]]。
>
> 本列内部的分工也说清楚：三代演进的失效模式见 [[01 IaC 的三代——脚本、声明式与控制器]]，Terraform 的状态文件与 plan 的假阴性见 [[02 Terraform 深度——状态、Provider 与模块化]]，GitOps 的拉模式收益与漂移检测见本列 04《GitOps 深度——ArgoCD、Flux 与漂移检测》。本篇只处理一个问题——当资源供应变成持续协调之后，工程的取舍在哪几处变了，代价又落在谁身上。

---

## 第 1 章 两种"声明式"

### 1.1 一次 apply 与永远在场

2025 年 11 月 6 日，Cloud Native Computing Foundation 宣布 Crossplane 毕业（graduated）。从 2020 年 7 月以 Sandbox 级别进入基金会，到 2021 年升为 Incubating，再到这一步，它走完了 CNCF 项目的完整阶梯。毕业公告把它描述成从控制面框架演化为平台工程与云操作的地基，这个说法对做基础设施的人来说需要翻译一下：它改变的不是工具清单，而是"谁在什么时候对资源负责"这件事。

不妨从一个具体的下午说起。假设有人为了排查慢查询，在云控制台把生产数据库的参数组从一个值改成了另一个值。两种工具管这套环境，下一幕完全不同。

用 Terraform 管这套环境的团队，要等到下一次 `plan`，甚至要等到下一个人记得跑 `plan`，才会在 diff 里看到这一行。在此之前，线上真实状态与 Git 里的声明已经分叉，而分叉期间没有任何东西在阻止它继续走偏：备份策略可能被顺手改掉，告警阈值可能被顺手关掉，没有人知道。

用 Crossplane 管这套环境的团队，控制器在下一次协调（reconcile）里读到外部资源的实际参数，发现它与 `spec.forProvider` 里写的不一致，然后把它改回去。改回去这件事不需要任何人记得，也不需要任何流水线被触发。

差别不在谁更先进，而在谁在看着。Terraform 的工作模型是人发起、工具执行、结果落盘，然后人离开；Crossplane 的工作模型是控制器常驻、循环读取、持续对齐，没有"离开"这个动作。前者由**事件驱动**，后者由**状态驱动**；前者关心这次变更做完没有，后者关心现在是不是还是我要的样子。

把这两个词分开会省掉很多争论。供应（provisioning）是把不存在的东西创建出来，协调（reconciliation）是让存在的东西持续符合期望。IaC 的第三代之所以被叫作控制器，正是因为它的主语从"变更"换成了"状态"。

### 1.2 从 2018 到毕业：它想解决的原始问题

Crossplane 由 Upbound 在 2018 年创建并开源，最初的动机并不是替代 Terraform，而是回答平台团队的一个问题：如果 Kubernetes 已经是所有工作负载的控制面，基础设施的控制面为什么要另建一套。

这个问题在当时并不显得急迫，因为云厂商的 API 千差万别：AWS 的 CloudFormation 与 SDK、Azure 的 ARM 模板、GCP 的 Deployment Manager，各自的模型、认证、错误语义都不一样，跨云统一体验的成本高得离谱。Kubernetes 恰好提供了一套被大规模验证过的机制：CRD 声明资源形状、控制器负责协调、RBAC 负责授权、etcd 负责状态、审计日志负责追溯。把这套机制套在云 API 上，等于免费继承了一整条控制面的基础设施，不必重新发明权限、队列、重试与审计。

项目的成长轨迹可以查证：2020 年 7 月进入 CNCF Sandbox，2021 年升为 Incubating，2025 年 11 月 6 日毕业。版本的演进同样关键——v2 把复合资源（Composite Resource，XR）与托管资源（Managed Resource，MR）都改成了命名空间作用域，取消了 v1 时代作为命名空间代理的 Claim，并把组合逻辑统一到组合函数（Composition Function）的管线上。

版本这件事必须说清楚，否则读旧文章会踩坑。v1 的 XR 是集群作用域对象，业务团队要在命名空间里申请资源，还得再包一层 Claim；v2 里 XR 直接就是命名空间对象，Claim 这个概念不存在了。本篇的字段示例以 v2 为准，遇到 v1 的写法会注明差异；具体到某个小版本的行为细节，以对应版本文档为准。

### 1.3 本篇要回答的两个问题

第一个问题是结构性的：Terraform 与 Crossplane 的差别，究竟在语法层还是模型层。如果只是"用 YAML 替代 HCL"，换工具的理由就非常弱，任何一次团队抵触都足以让迁移停下来；如果差别在模型层，那么选型就会牵动组织分工、值班安排与对外 SLA 的表述。

第二个问题是代价。一个把变更触发权交给控制器的系统，必然要接受控制器的节奏、控制器的故障模式，以及控制器所在集群的可用性。这些代价不会出现在功能列表里，但会出现在第一次故障复盘里，而且往往是以"原来它是这样工作的"这种句式出现。

行文至此，先把四个抽象立起来。没有它们，后面所有的对照都会退化成"两个云工具的比较"，而工具比较是最没有信息量的一类比较。

---

## 第 2 章 四个抽象：谁写意图，谁做展开

### 2.1 Provider：把云 API 翻译成一组 API 端点

Provider 是一个以容器镜像形式分发的包。安装一个 Provider，集群里会发生两件事：注册一批 CRD，并起一个控制器 Pod 负责把 CRD 对象翻译成云 API 调用。Crossplane 官方对它的定义很直接——Provider 负责所有与 Kubernetes 之外的资源打交道的部分，包括认证、调用外部 API，以及为外部资源提供控制器逻辑。

包管理有自己的对象层次。`Provider` 的 `spec.package` 指向包镜像，安装后生成 `ProviderRevision`；`revisionActivationPolicy` 默认是 `Automatic`，即新装版本自动激活；`revisionHistoryLimit` 默认是 `1`，即保留一个非激活版本以便回退。这三个默认值在第 7 章讲升级负担时会重新出现，先记住它们的存在。

认证不在 Provider 里，而在 `ProviderConfig`（命名空间作用域）或 `ClusterProviderConfig`（集群作用域）里，MR 用 `spec.providerConfigRef` 指定用哪一份。完全不写这个字段时，Provider 用名为 `default` 的配置。这条默认值经常成为"为什么这个 MR 用的是生产凭据"的最终答案，而且是排查权限问题时最容易被跳过的一步。

生态里还有一层分工：Upjet 是把 Terraform Provider 转成 Crossplane Provider 的生成器。这条技术路线解释了为什么 Crossplane 的 Provider 会一次性带出几百个 CRD，也解释了为什么它的资源覆盖能追上 Terraform 的速度——代价则集中体现在第 7 章的 CRD 数量一节。

### 2.2 MR：一个云资源对应一个对象

托管资源（Managed Resource，MR）是外部服务在 Kubernetes 里的代表对象。它的字段分工相当稳定，值得逐条记住。

`spec.forProvider` 映射到外部资源的参数，是 MR 的主体；`spec.initProvider` 只在创建时生效，之后云侧自动改动的值不再被纠正，适合伸缩组这类会被其他系统调整的资源；`spec.managementPolicies` 决定 Crossplane 对它有哪几种权力，取值在 `Create`、`Update`、`Delete`、`Observe`、`LateInitialize` 之间组合，默认全给；`spec.writeConnectionSecretToRef` 把连接信息写进一个 Secret；`metadata.annotations` 里的 `crossplane.io/external-name` 记录外部资源名，导入存量资源时靠它对齐。

有一个设计选择必须提前记住：`forProvider` 是**事实来源**。官方文档写得很直白——Crossplane 会把外部资源上被改动的字段改回 `forProvider` 的样子，谁在控制台改过都一样。这既是漂移自动修复的机制，也是"为什么手工改云控制台会被覆盖"的答案。它不是 bug，是这条范式的地基。

另一个默认行为叫**延迟初始化**（late initialization）：用户没填的可选字段，Provider 会把云侧分配的值回填进 `spec.forProvider`。这条行为在 GitOps 场景里会制造持续的 diff，第 6 章展开。

不可变字段的处理则与 Terraform 截然不同。官方文档写得很明确：Terraform 会删除并重建资源来修改不可变字段，Crossplane 只在删除 MR 对象时才删除外部资源，改不动的字段它就停在那里报错。这不是功能缺失，而是控制回路的安全取向——宁可停下来让人决定，也不自动销毁一个可能是生产库的东西。

### 2.3 XR 与 XRD：用户写的意图

复合资源（Composite Resource，XR）是一个自定义 API 对象，它的形状由复合资源定义（CompositeResourceDefinition，XRD）声明：`group`、`names.kind`、`versions`，以及每个版本里的 `schema`。XRD 是平台的 API 设计文档，写完之后它就变成了业务团队能 `kubectl apply` 的东西。

v2 的 XRD 多了 `spec.scope`，默认 `Namespaced`，也可以设成 `Cluster`。用 v1 的 XRD API 时 `scope` 默认走 `LegacyCluster` 兼容模式，那个模式下的 XR 还支持 Claim。这条兼容设计保证了存量集群能平滑升级，但也意味着同一个集群里可能同时存在两种风格的 XR，排查时先看清楚 `apiVersion`。

XR 的 `spec` 里，业务字段与机制字段是分开的。v2 把所有机制字段收进 `spec.crossplane` 子树，包括 `compositionRef`、`compositionSelector`、`compositionUpdatePolicy`、`compositionRevisionRef`、`resourceRefs` 等；v1 则把这些字段直接摊在 `spec` 下。这个整理看起来只是布局问题，实际影响的是 GitOps 的 diff 面。

真正的判断在这句话里：XR 的 schema 就是平台对业务团队暴露的 API，它的字段数量决定了这套抽象是"能力"还是"转发"。第 4 章会把这条判断拆成一份清单和三个反模式。

### 2.4 Composition：把意图展开成资源的规则

Composition 描述的是"当有人创建这个 XR 时，要造哪些东西、按什么规则造"。它用 `spec.compositeTypeRef` 声明自己服务哪个 XR 类型，用 `mode: Pipeline` 加上 `pipeline` 列表声明处理步骤，每一步通过 `functionRef` 引用一个组合函数。

组合函数在 v2 里是唯一路径。v2 移除了内置的 patch-and-transform，而这个写法早在 v1.17 就被弃用；不想重写模板的团队可以安装 `function-patch-and-transform`，让旧写法以函数的形式继续工作。这条演进路径值得注意：它说明 Crossplane 把"模板怎么写"从核心代码里挪了出去，交给可替换的函数，代价是每个 Composition 都要显式声明自己的管线。

Composition 还有自己的版本机制：每次修改生成一个 `CompositionRevision`，XR 用 `compositionUpdatePolicy` 决定自动跟随还是手动锁定，默认 `Automatic`；也能用 `compositionRevisionRef` 精确指定某一版。这是一条常被忽略的发布控制线，第 4 章会把它和参数表放在一起。

`environment`（EnvironmentConfig）是 Composition 的外部数据源，用来把区域映射、账号清单这类与具体 XR 无关的数据从模板里抽出去。它的价值在规模化之后才显现：当二十个 Composition 都要写一份"生产环境对应哪个区域"的映射时，重复就变成了错误来源。

### 2.5 展开链路与真正的分工

把四个抽象串起来，链路是这样的：用户写 XR，Composition 把它展开成一组 MR，Provider 控制器把 MR 变成真实的云资源，最后把就绪状态逐层聚合回去。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph LR
    U["业务团队"] -->|"kubectl apply / GitOps"| XR["XR 对象<br/>只写意图"]
    XR -->|"按 compositeTypeRef 选中"| C["Composition<br/>展开规则与管线"]
    C -->|"组合函数展开"| M1["MR：网络"]
    C --> M2["MR：计算"]
    C --> M3["MR：存储"]
    M1 --> P["Provider 控制器"]
    M2 --> P
    M3 --> P
    P -->|"云 API 调用"| CL["真实云资源"]
    CL -.->|"观测到的实际状态"| P
    P -.->|"写回 status.conditions"| M1
    M1 -.->|"就绪状态逐层聚合"| XR
    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2
    classDef hot fill:#44475a,stroke:#ff5555,stroke-width:2px,color:#ffb86c
    class XR,C hot
```

这张图里真正的分工在于"谁被允许想什么"。平台团队想的是网络怎么切、权限怎么给、监控怎么接、标签怎么统一，这些是他们反复做、必须做对的事；业务团队想的是"我要一个能存 500GB、能在三个可用区里活下来的数据库"，这是他们真正关心的意图。两者之间用一个 API 隔开，而不是用一份八百行的 Terraform 模块加三十个变量文件隔开。

四个抽象各自的职责可以压成一张表。

| 对象 | 作用域 | 谁写 | 谁读 | 回答什么问题 |
| :--- | :--- | :--- | :--- | :--- |
| Provider | 集群级包 | 平台团队 | Provider 控制器 | 这个云有哪些资源类型可以声明 |
| MR | 命名空间（v2） | 控制器或平台团队 | Provider 控制器 | 这一个云资源应该长什么样 |
| XR | 命名空间或集群 | 业务团队 | Composition 管线 | 我要的这套能力包含哪些约束 |
| XRD | 集群级 | 平台团队 | API Server、用户、ArgoCD | 业务团队能填哪些字段 |
| Composition | 集群级 | 平台团队 | XR 控制器 | 这些字段如何变成一组 MR |

这也是 Crossplane 真正的卖点：它把"平台团队提供能力、业务团队只写意图"变成了一条可以被 Kubernetes 的 RBAC、准入控制与审计日志完整覆盖的链路。用 K8s 管资源只是手段，**抽象边界**落在 API 上才是目的。

对照一下就清楚了。Terraform 的模块也能封装，但模块的调用者拿到的是一个参数集合，模块作者无法阻止调用者绕过模块直接调 provider、直接写一份平铺的 HCL；而 Composition 的调用者根本看不到 `forProvider`，他只能填 XRD 里声明过的字段，越界的字段会被 API Server 直接拒绝。这个差异不是风格问题，是权限模型问题，也是后面第 6 章 GitOps 能安全叠加的前提。

---

## 第 3 章 与 Terraform 的六维对照

### 3.1 先给结论

把两者的差别拆成六个维度之后，结论会比"各有千秋"具体得多。

| 维度 | Terraform | Crossplane |
| :--- | :--- | :--- |
| 执行模型 | 一次性 apply | 持续 reconcile |
| 状态 | 状态文件 | 集群里的 CR（etcd） |
| 漂移处理 | 检测（plan 时） | 自动修复（控制器） |
| 谁触发 | 人（CI/CD 流水线） | 控制器（无人） |
| 抽象层次 | 模块 | Composition + XR |
| 适用范围 | 什么都能管（不限于 K8s） | 有 K8s 集群才行 |

一句话概括：Terraform 是**供应工具**，Crossplane 是**控制回路**。前者擅长一次性把东西建出来，后者擅长持续保证它是对的。这句话看起来像口号，但它在六个维度上都能落地成具体的工程后果，下面逐条拆。

### 3.2 执行模型：事件与状态

Terraform 的执行是"计划—执行—记账"的三段式：`plan` 读状态与真实资源做比对，`apply` 执行差异并更新状态。整个过程有明确的开始与结束，结束之后工具退出，剩下的时间没有任何进程关心这些资源。

Crossplane 的执行是循环：读取 MR 的期望状态，读取云侧的实际状态，比较，收敛，然后回到起点。官方把 MR 的 `forProvider` 定义为事实来源，这句话在循环里意味着一个持续的义务——只要实际状态偏离，控制器每一轮都会把它拉回来。循环没有结束，退出这个词不适用。

两种模型对"失败"的定义也不同。Terraform 里，`apply` 中途失败意味着状态文件与真实资源可能不一致，需要人工 `import` 或手工修状态；Crossplane 里，一轮协调失败只是条件里的一个 `False`，下一轮会重试，重试间隔由轮询与退避决定。失败从"事故"降级成"状态"，这是控制回路最值钱的地方。

### 3.3 状态：文件与 etcd

状态文件是"上次我们做了什么"的记账，etcd 里的对象是"现在应该是什么"的实时声明。记账会过期，声明不会，这是两者的根本区别。

但换成 etcd 不是免费升级。Terraform 的状态文件丢了，理论上还能靠着资源命名与 `import` 一块一块把资源找回来；etcd 丢了，所有 MR 与 XR 的关联关系、`resourceRefs`、`external-name` 注解一起消失，恢复难度高一个量级。换句话说，Terraform 把风险放在一个可以备份、可以版本化的文件里，Crossplane 把风险放在一个有状态服务的可用性与备份策略里。

顺带说清一个常见误解：Crossplane 并没有"没有状态"。它只是把状态存进了 etcd，而 etcd 的容量、快照、恢复、碎片整理、跨区部署全都要纳入运维范围。第 7 章会把这件事作为第五件负担展开。

### 3.4 漂移处理：报告与纠回

Terraform 在 `plan` 时刷新并报告漂移，然后把决定权交给人：这次差异是意外的还是预期的，要不要纳入。它的安全边界是"人看懂 diff"，所以 diff 的可读性是 Terraform 工程实践里最被重视的部分。

Crossplane 在协调时发现漂移就**直接纠回**，没有"等人确认"这一步。它的安全边界变成了"`forProvider` 写得对不对"，也就是第 4 章那套设计约束的重要性所在。

反事实地想一想：如果 `forProvider` 里某个参数写错了，Terraform 的下一轮 `plan` 会把它显示成一次变更，人有机会在 diff 里拦住；Crossplane 会忠实地把它同步到云上，而且是持续的、对所有资源都同步。一个写错的 Composition 造成的破坏，比一个写错的 Terraform 模块更快、更广，因为它不需要任何人再跑一次命令。

不可变字段的分歧也在这一维。Terraform 的处理是删了重建，代价是中断；Crossplane 的处理是停住报错，代价是"改了没生效"的困惑与一个长期 `False` 的条件。两种都不理想，选哪种取决于你更怕哪一种失败：怕中断就选后者，怕配置漂移就选前者。

### 3.5 触发者：人的窗口与机器的节奏

谁触发决定了变更窗口归谁。CI/CD 流水线的世界里，变更窗口是流水线跑的那几分钟，其余时间基础设施是静止的；控制回路的世界里，变更窗口是每时每刻，静止这个词不成立。

这条差别会直接撞上组织制度。如果安全团队要求"生产变更必须经过审批"，那么一个每分钟都可能修改云资源的控制器，算不算未审批变更？这个问题没有标准答案，但必须在制度里显式写清楚：**审批的对象是声明**（Git 提交与合并请求），执行由控制器承担，控制器在授权范围内做的是收敛而不是变更。把这句话写进变更管理制度，比在每次审计时解释一遍要省事。

时间锚点上，两套模型的年纪其实差不多：Terraform 的 `plan/apply` 模型在 2014 年前后就定型，Kubernetes 的控制器模式同样来自 2014 至 2015 年间从 Borg 继承的经验。它们不是谁抄谁，而是同一时期对"声明式"给出的两种不同答案。

### 3.6 抽象层次：模块与 API 契约

模块是参数化的模板，Composition 是 API 契约加展开规则。前者靠约定与代码评审维持边界，后者靠 CRD schema 强制边界。

模块的复用单位是一份 HCL 代码，Composition 的复用单位是一个可以被 RBAC 授权的对象类型。这个差别在组织变大之后会放大：模块的复用靠文档与示例，一旦有人复制走了改一改，平台团队就失去了对结果的控制；XR 的复用靠 API，字段越界会被拒绝，资源组合被 Composition 固定住，平台团队对"最终会造出什么"有确定性。

组合能力也不在同一层。Composition 可以组合任意 Kubernetes 资源，v2 明确支持把 Deployment、Service 乃至第三方 CRD 一起放进一个 XR，这意味着"应用加它的云依赖"可以用一个对象表达；Terraform 的边界落在 provider 的 API 上，要表达"应用"，还得再借一层 Kubernetes provider 或者 Helm provider，绕一圈回来。

### 3.7 适用范围：边界与引导问题

Terraform 的覆盖面几乎无边界：公有云、SaaS、DNS、CDN、监控系统、on-prem 的虚拟化平台，甚至代码仓库的配置。Crossplane 的前提是有 Kubernetes 集群，而且它自己就住在这个集群里。

于是必然出现引导问题（bootstrap）：管理集群自己是怎么建出来的？实践中的分工很固定——用 Terraform 建集群、网络与身份底座，用 Crossplane 管集群之内以及挂在集群上的资源。这个分工解释了为什么两者长期是互补而不是替代。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    subgraph TF["Terraform：一次供应，结束即离场"]
        T1["人发起 apply"] --> T2["读状态文件<br/>调用云 API"]
        T2 --> T3["写回状态文件"]
        T3 --> T4["工具退出<br/>无人持续关注"]
    end
    subgraph CP["Crossplane：控制回路，永不结束"]
        C1["控制器开始一轮协调"] --> C2["读 MR 期望状态"]
        C2 --> C3["读云侧实际状态"]
        C3 --> C4{"一致?"}
        C4 -->|"是"| C5["更新条件为 Ready"]
        C4 -->|"否"| C6["纠回期望状态"]
        C5 --> C1
        C6 --> C1
    end
    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2
    classDef hot fill:#44475a,stroke:#ff5555,stroke-width:2px,color:#ffb86c
    class T4,C1 hot
```

### 3.8 什么时候该用哪个

把六个维度压成三个问题，判断会快很多。第一个问题是这套资源需不需要持续收敛：一次建好就不再变的（域名解析、静态桶、长期不动的网络），Terraform 足够；会被别的系统改、会被人工误改、需要长期对齐的（实例规格、参数组、权限策略），Crossplane 的价值才兑现。

第二个问题是团队有没有 Kubernetes 的运维能力，以及愿不愿意把控制面交给它。没有 K8s 就没有 Crossplane，这条是硬约束，不存在"先上再补"的路径。

第三个问题是资源有多少落在 K8s 生态之外。大量跨出 K8s 的资源（多云账户、SaaS、CDN、on-prem 网络设备）仍然应该留在 Terraform 里，因为把每一类都做成 Provider 的 CRD 并不经济。

| 判据 | 偏向 Terraform | 偏向 Crossplane |
| :--- | :--- | :--- |
| 是否需要持续收敛 | 一次建成，之后基本不动 | 需要长期对齐与自动纠偏 |
| 团队与 K8s 的关系 | 没有集群，或不打算运维 | 已有生产集群且熟练 |
| 资源是否跨出 K8s 之外 | 大量跨出，类型杂 | 主要在 K8s 生态内 |
| 变更频率与自助程度 | 低频，集中审批 | 高频，业务团队自助 |
| 谁写声明 | 基础设施团队集中写 | 平台团队写能力，业务团队写意图 |
| 失败容忍度 | 不能接受"改了没生效" | 不能接受擅自重建 |

现实里最常见的形态是**混合**：Terraform 负责引导与跨域底座，Crossplane 负责集群内外的持续对齐，GitOps 负责把声明送进集群。三者叠在一起时，各自的失效模式必须分清楚，否则一次故障会在三套系统之间来回甩锅。这也引出第 4 章的问题：既然业务团队只写 XR，那 XR 该长什么样，才不会把平台变成转发层。

---

## 第 4 章 平台能力怎么设计

### 4.1 一个 Composition 该包含什么

设计 Composition 的起点不是"能造哪些资源"，而是"平台团队承诺保证哪些事"。承诺一旦列清楚，资源清单基本就是自然结果。按经验，一个面向业务团队的能力单元通常要覆盖六类东西。

| 类别 | 典型对象 | 为什么必须在能力单元里 | 最常被漏掉的部分 |
| :--- | :--- | :--- | :--- |
| 网络 | VPC、子网、安全组、负载均衡 | 网络是最容易被业务团队写错、也最难事后补救的一层 | 出方向规则与私网互通 |
| 计算 | 实例、节点组、运行时配置 | 规格与镜像策略决定容量与合规 | 实例代际的升级路径 |
| 存储 | 卷、桶、备份与保留策略 | 数据层的错误不可逆 | 删除保护与保留期 |
| 权限 | IAM 角色、服务账号、密钥 | 权限一旦给宽，收回成本极高 | 权限收敛与轮转 |
| 监控 | 告警规则、日志投递、仪表盘 | 出问题时才发现没接监控，代价最大 | 告警接收人与升级路径 |
| 标签规范 | 成本中心、环境、负责人、项目 | 账单与资产归属全靠它 | 事后人工补标签 |

这张表还有一层用法：每一行都对应一个"如果不放进 XR，业务团队就得自己写"的判断。凡是业务团队自己写不好的，就必须进 XR；凡是业务团队比我更清楚的（比如副本数、连接超时），就该暴露成字段。这条**分界线**比任何设计原则都实用。

### 4.2 三个反模式

第一种反模式是**暴露太多参数**。XR 的 schema 逐渐膨胀成 `forProvider` 的镜像，几十个字段一个个透传上去，看起来"灵活"，实际上是把 Provider 的 API 直接卖给了业务团队。后果很直接：平台团队不再保证任何东西，只是转发请求；一旦云 API 版本变化，XR 也要跟着改；而业务团队面对的复杂度与直接写 MR 没有区别，只是多绕了一层。

第二种反模式是把一切塞进一个 XR。一个 XR 造四十个资源，覆盖数据库、缓存、消息队列、对象存储、CDN。它的 Ready 粒度太粗——任何一个资源没就绪，整个 XR 就是 `False`；它的失败定位太难——四十个资源里找一个出错的需要翻半天；它的变更影响面太大——改一个缓存参数会让整棵树的协调都重跑一遍。合理的切法是按生命周期拆：数据库活三年，缓存活三个月，CDN 配置每周都改，它们不该共用一个 XR。

第三种反模式是用 Composition 做条件分支。模板里写"如果环境是生产就再加三个资源"，或者"如果区域是 A 就用这组子网"。逻辑进了模板之后，Composition 变长、变难读，diff 里看不出行为变化，测试也没法覆盖所有分支。正确的做法是把分支留在 API 层：不同的环境用不同的 Composition，或者定义不同的 XR 类型，让"选择"发生在字段与类型上，而不是发生在模板的 if 里。

| 反模式 | 表现 | 后果 | 改法 |
| :--- | :--- | :--- | :--- |
| 暴露太多参数 | XR 字段与 `forProvider` 一一对应 | 平台退化为转发层 | 只暴露语义字段，其余由 Composition 固定 |
| 一个 XR 装一切 | 单 XR 展开数十个资源 | Ready 粒度过粗、定位困难 | 按生命周期与故障域拆分 |
| 模板里做条件分支 | Composition 里大量 if/else 与可选资源 | 不可读、不可测、diff 巨大 | 用不同 XR 类型或不同 Composition 表达分支 |

### 4.3 三个机制：patchSets、transforms、readinessChecks

Composition 的可维护性，很大程度上取决于这三个机制用得对不对。

`patchSets` 解决重复。把一组重复的 patch 抽成命名集合，资源里用 `type: PatchSet` 加 `patchSetName` 引用。它的约束要记住：PatchSet 不能嵌套另一个 PatchSet，而且集合内的 transforms 与 policy 会被忽略。所以它适合放"把标签从 XR 抄到每个资源"这类规则，不适合放需要变换逻辑的东西。

`transforms` 解决取值规则。它挂在单个 patch 上，类型分三类：`string`（Convert、Format、Join、Regexp、TrimPrefix、TrimSuffix、Replace）、`math`（clampMin、clampMax、multiply）、`match`（按 literal 或 regexp 匹配并给结果）。它的价值在于把命名规范这类规则**写成声明而不是脚本**，譬如把 XR 里的区域名转成资源名前缀，或者按环境给标签加后缀。

`readinessChecks` 解决"什么叫就绪"。默认规则是所有被组合的资源 `Ready` 条件为 `True`；但有些资源没有 status（ProviderConfig 是典型例子），它永远等不到 Ready，XR 就会永远卡住。这时需要自定义检查：`MatchString`、`MatchInteger`、`NonEmpty`、`None`、`MatchCondition`、`MatchTrue`、`MatchFalse`，用 `fieldPath` 指向要比较的字段。

一段最小的写法如下，字段名以 v2 文档为准，不同小版本可能有增补。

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

### 4.4 参数怎么调：代价在哪一侧

平台能力一旦开始调参，几乎每个参数都有两个方向的代价。这张表是按经验整理的，数值范围只是量级参考，实际取值以对应版本与云厂商文档为准。

| 参数 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- |
| `crossplane.io/poll-interval` 注解 | 漂移发现变慢，对账周期拉长 | 云 API 调用变多，触碰限流的风险上升 |
| `--min-poll-interval`（默认 1s） | 允许更激进的轮询，云侧压力大 | 关键资源无法做快速对账 |
| `revisionHistoryLimit`（默认 1） | 保留更多旧版本 CRD，API Server 负担上升 | 回滚能力下降 |
| `readinessChecks` 严格度 | 就绪变慢，XR 长期 `False` | 假就绪，故障漏报 |
| `compositionUpdatePolicy` | 自动跟随修订，风险扩散快 | 需人工推进版本，容易积压 |
| `managementPolicies` 覆盖范围 | 权力大，误删风险上升 | 漂移无法纠正 |

### 4.5 字段与默认值的设计

XR 的字段设计有一条经验法则：字段数控制在个位数到十几之间，字段的语义必须高于云资源的参数语义。"三个可用区"是好字段，"子网列表加路由表加 NAT 网关"是坏字段。

默认值要尽量给。平台团队能替业务团队做的决定，就不要变成必填项；业务团队真正要表达的选择，才留在 schema 里。

状态输出要显式声明。连接串、端点、实例标识这些信息，业务团队迟早要用，与其让他们去翻 MR 的 status，不如在 XRD 里声明对应字段，用 `ToCompositeFieldPath` 把它们聚到 XR 的 status 上。这条做得好不好，直接决定了业务团队愿不愿意用这个 API。

---

## 第 5 章 健康与就绪：Ready 是怎么算出来的

### 5.1 两个条件，两件事

Crossplane 的每个 XR 与 MR 都带 `status.conditions`，其中最重要的两个是 `Synced` 与 `Ready`。它们回答的不是同一个问题，混用会直接导致误判与错误的告警。

| 条件 | 回答的问题 | 为真的含义 | 为假时说明什么 |
| :--- | :--- | :--- | :--- |
| `Synced` | 控制器处理完了吗 | 本轮协调成功，没有报错 | 协调本身失败：权限、字段、函数报错、被暂停 |
| `Ready` | 资源真的就绪了吗 | 所有被组合的资源都已就绪 | 控制器没出错，但资源还没到期望状态 |

官方文档对 XR 的两个条件写得清楚：能成功协调 XR 时把 `Synced` 置为 `True`，协调不了就在 `Synced` 里报错；当组合函数管线报告所有被组合资源都已就绪时把 `Ready` 置为 `True`，否则在 `Ready` 里指明是哪个没就绪。

MR 侧的条件名称相同，但语义落到了单个云资源上。`Ready` 的常见 reason 有 `Available`（已创建且可用）、`Creating`（正在创建）、`Deleting`（正在删除）、`Unavailable`（期望可用但 Provider 报告不健康）、`Unknown`（意外错误）；`Synced` 的常见 reason 有 `ReconcileSuccess`、`ReconcileError`、`ReconcilePaused`（被 `crossplane.io/paused` 注解暂停）。

基于 Upjet 的 Provider 还会额外提供 `AsyncOperation` 与 `LastAsyncOperation` 两个条件。云上有些资源创建要跑几分钟，Provider 会用异步操作承接，于是排障时除了看 Ready，还要看最近一次异步操作是 `Success` 还是 `ApplyFailure`、`DestroyFailure`。这几个 reason 是排障时的第一手线索，比翻日志快得多。

### 5.2 Ready 的算法

XR 的 `Ready` 不是自己算出来的，是聚合出来的。默认规则是所有被组合资源都 `Ready` 才算 `Ready`，任何一个是 `False`，XR 就停在 `False`，并在 message 里指出没就绪的那一个。第 4 章讲的 `readinessChecks` 就是在这条默认规则上开的口子：把某个资源的就绪判据改成"某个字段等于某个值"，或者干脆用 `None` 宣布"创建出来就算就绪"。

`None` 要慎用。它会让 XR 在云资源还处在创建中时就变成 `Ready=True`，业务团队的上层自动化可能立刻开始用这个资源，然后拿到连接失败。它适合那些确实没有状态可等的对象，不适合用来"让流水线快一点"。

聚合的传递方向也值得记住：Provider 把 MR 的 `status.conditions` 写好，XR 控制器从 `resourceRefs` 找到这些 MR 并读取，再写回 XR 的 `status.conditions`。这条链路里每一层都是用条件表达状态，没有隐藏的控制通道，所以整条链路都能用 `kubectl describe` 看见。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    XR["XR<br/>Synced=True<br/>Ready=False"]
    C["Composition 管线<br/>展开并聚合"]
    M1["MR 网络<br/>Synced=True<br/>Ready=True"]
    M2["MR 数据库<br/>Synced=True<br/>Ready=False<br/>reason=Creating"]
    M3["MR 存储<br/>Synced=True<br/>Ready=True"]
    CL["云 API<br/>创建中"]
    XR --> C
    C --> M1
    C --> M2
    C --> M3
    M2 --> CL
    M2 -.->|"未就绪会写进 XR 的 message"| XR
    M1 -.->|"就绪"| XR
    M3 -.->|"就绪"| XR
    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,stroke-width:2px,color:#ffb86c
    class M2,XR bad
```

### 5.3 部分成功：一个失败拖住全部

控制回路里最常见的状态不是全绿也不是全红，而是"一部分成了、一部分没成"。这时 XR 的表现是 `Synced=True` 加 `Ready=False`。这个组合经常被误读成"系统坏了"，其实它恰恰说明系统在正常工作：控制器处理完了，只是资源还没到。

反过来，`Synced=False` 才是需要立刻看的组合，它意味着**协调本身失败**了——Composition 里的字段路径写错、函数报错、权限不足、Provider 没装好，这类问题每一轮重试都会得到同样的错误，等下去不会自愈。

| `Synced` | `Ready` | 含义 | 处置方向 |
| :--- | :--- | :--- | :--- |
| `True` | `True` | 全部就绪 | 无 |
| `True` | `False` | 协调正常，资源未就绪或部分失败 | 看 XR 的 message 指向哪个 MR，再查该 MR 的 reason；多数随云侧操作完成而自愈 |
| `False` | `True` | 协调报错但资源当前仍就绪 | 可能是暂停注解或临时错误，先看 `Synced` 的 reason 与 message |
| `False` | `False` | 协调失败且资源不就绪 | 从 Composition 管线与权限查起，重试不会自愈 |

第四种组合里要特别当心"暂停"这一类原因。`crossplane.io/paused` 注解会让控制器停手，此时条件会显示为 `ReconcilePaused`，资源本身可能完全正常，所以看到 `False` 先确认不是因为有人在做维护。

### 5.4 排障的顺序

排 XR 的问题有一个稳定的顺序，从聚合信息往具体信息走，避免一上来就翻 Provider 日志。

第一步看 XR 的 `Ready` 条件与 message，它会直接告诉你哪个资源没就绪。第二步用 `kubectl describe composite` 或对应自定义资源看 `resourceRefs`，确认被组合对象的名字与命名空间。第三步看那个 MR 的 `conditions`，先看 `Synced` 的 reason 排除协调失败，再看 `Ready` 的 reason，最后看 Upjet 的 `LastAsyncOperation`。第四步还不行，再看 Provider 的 Pod 日志与云 API 侧的错误码。

这个顺序的价值在于每一步都在缩小范围。直接从日志开始的人，往往要在几万行里找一个字段名；而从条件开始的人，通常三步之内就能定位到具体资源。第 7 章会把这条链路作为一项负担重新审视，因为它的长度本身就是成本。

### 5.5 删除也是一条就绪路径

删除时 XR 的 `Ready` 条件会带上 `Deleting` 这个 reason，message 会说明它在等什么。这个设计经常被忽略，直到有一天有人发现一个 XR 卡在删除状态半小时。

卡住的原因通常有三个方向：云侧资源本身删不掉（依赖未清、保护策略开着）、某个函数不返回完成、被组合资源上有 finalizer 没人处理。v2 文档给出的兜底手段是移除 XR 上的 `composite.apiextensions.crossplane.io` finalizer，但这一步要看清后果——它会绕过等待，直接让 Kubernetes 删掉 XR 对象。

还有一个跨工具的坑：用 `kubectl delete --cascade=orphan` 时，Kubernetes 会接管被组合资源的去留，Crossplane 的删除策略不再生效。第 6 章会讲 Argo CD 默认的删除传播策略如何触发同一类问题，这也是 GitOps 叠加时最容易被忽略的一处。

---

## 第 6 章 与 GitOps 叠加：谁声明，谁实现

### 6.1 为什么天然可以叠加

XR 就是 Kubernetes 对象，这条事实让 Crossplane 与 GitOps 工具的关系变得非常简单：Argo CD 或 Flux 只要能同步任意 CRD 对象，就能同步 XR、MR、Composition 与 XRD。同步机制不需要重新发明，普通 Application 就能把整个平台声明送进集群；需要额外配置的是健康判断，6.3 会讲。

叠加之后的分工可以用一句话说清：GitOps 管"声明什么"，Crossplane 管"怎么实现"。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph LR
    G["Git 仓库<br/>XRD / Composition / XR"] -->|"Argo CD 或 Flux 同步"| K["Kubernetes 集群"]
    K -->|"XR 落在集群里"| X["XR 控制器"]
    X -->|"展开并协调"| MR["MR"]
    MR -->|"Provider 调用云 API"| CL["云资源"]
    CL -.->|"实际状态"| MR
    MR -.->|"条件"| X
    X -.->|"Ready / Synced"| K
    K -.->|"健康状态回读"| G
    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2
    classDef hot fill:#44475a,stroke:#ff5555,stroke-width:2px,color:#ffb86c
    class G,X hot
```

这条分工的价值在于责任边界清楚：谁想改基础设施，改 Git；谁负责让它变成现实，控制器；谁负责发现它偏离了，还是控制器。Git 历史提供审计，条件提供健康，两者互不替代。

### 6.2 第一个坑：回写导致的 diff 循环

Crossplane 会往对象的 `spec` 里写东西，这一点在 GitOps 场景下会立刻变成麻烦。

XR 上，控制器会写 `spec.crossplane` 子树：选中了哪个 Composition、跟随到哪个修订、展开了哪些 `resourceRefs`。MR 上，延迟初始化会把云侧分配的默认值回填进 `spec.forProvider`。这两个行为都不是错误，它们是控制回路正常工作的一部分。

但 Argo CD 的比较逻辑是"Git 里的期望状态"与"集群里的实际状态"，它看到 Git 里没有的字段被写进 live 对象，就会把 Application 标成 OutOfSync；如果开了自动同步，它还会尝试用 Git 的版本覆盖回去，控制器再写一遍，于是形成一个来回拉锯的循环。这个循环不会崩，但会把同步状态变成噪音，让真正的漂移淹没在里面。

status 那一侧的情况依工具而定。有的 GitOps 工具默认忽略 status 子资源，XR 上不断变化的 `Ready` 与展开出来的引用字段不会被算进 diff；也有的工具会把它们一并比对，于是每次协调完就出现一次"变更"。判断自己属于哪一种，看一次同步记录就够；如果是后者，忽略 `/status` 子树是常规处置。

处置方式在实践中有几种，选择取决于团队对"Git 是不是唯一真相"的要求。常见做法是用 Argo CD 的 `ignoreDifferences` 忽略 `spec.crossplane` 与 `spec.forProvider` 里由 Provider 回填的路径，只比对用户真正声明的字段；另一种是改用服务端 diff，让比较基准变成"服务端会接受的结果"而不是"Git 的原文"。具体的字段路径与配置项名，以对应版本的 Argo CD 与 Crossplane 文档为准。

这里有一条设计层面的判断：如果一个团队无法接受"集群里有 Git 没写的字段"，那就不该选 Crossplane，因为回写是这条范式的组成部分，不是可以关掉的开关。

### 6.3 第二个坑：健康判断是错的

Argo CD 对 Kubernetes 内置类型有健康判断规则，对 Crossplane 的自定义类型没有。默认情况下，一个刚创建、还没就绪的 XR 可能被判定为 Healthy，也可能一直停在 Progressing，两种都会误导人：前者让人以为交付完成，后者让人以为系统卡死。

官方指南给出的解法是配置 `resource.customizations` 里的 `health.lua`，按 `Synced`、`Ready`、`LastAsyncOperation` 这几个条件自己写判断：`Synced=False` 或 `LastAsyncOperation=False` 判为 Degraded，`Ready=True` 判为 Healthy，其余判为 Progressing。这段脚本不长，但它决定了 Argo CD 的界面是不是可信。

同一份指南里还有几条容易被跳过的配置。资源跟踪方式要改成注解式，因为 Crossplane 会改名、会创建带随机后缀的对象，标签式跟踪容易跟丢。`ProviderConfigUsage` 这类对象要从界面上排除，否则资源数量会膨胀，界面响应变慢。CRD 数量多了之后要把 Argo CD 的 Kubernetes 客户端 QPS 调高，官方给的参考是从默认 50 调到 300。指南还建议使用 Argo CD 2.4.8 或更高版本。

### 6.4 第三个坑：删除传播策略

这一条是 v2 文档明确写出来的：Argo CD 在 prune 资源与删除 Application 时默认使用前台（foreground）传播，而 Crossplane 的删除策略在这种情况下会被忽略，同时在 XR 上发一条告警事件。

后果是删除行为与平台团队的预期不一致：本来配了 `Background` 策略，希望父对象先走、子资源随后被删，结果 Argo CD 让 Kubernetes 按前台方式等子资源删完，父对象一直卡在 `Deleting`。文档给的解法是把 Argo CD 的 `PrunePropagationPolicy` 设为 `background`，并给 Application 加上 `resources-finalizer.argocd.argoproj.io/background` 这个 finalizer。

这条坑的教训比它本身更重要：两个都以"声明式"自居的系统叠在一起时，**默认值会打架**，而且打架的地方往往在删除路径上，平时测不到。

### 6.5 分工的边界要说清

叠加之后，三件事必须分开归属，否则出事时没人认领。

重试归控制器。GitOps 工具的重试是"重新 apply 一次声明"，它不理解云 API 的退避与异步，真正的收敛靠 Crossplane 的协调循环。审计归 Git 与 API Server：Git 记录谁在什么时候改了声明，Kubernetes 的审计日志记录谁在什么时候改了对象，两者合起来才是完整证据链。告警归条件：`Ready` 与 `Synced` 是最好的告警信号源，Crossplane 也暴露了 Prometheus 指标可以把这些条件转成数值，具体指标名以对应版本文档为准。

把这三件事分清楚之后，还有一个反直觉的结论：在 Crossplane 加 GitOps 的组合里，**Git 保存的是意图**，集群里的 status 与机制字段不是真相来源，也不需要被 Git 保存。这一点与 Terraform 的状态文件角色正好相反——那边状态必须被保存和加密，这边状态是被不断重算出来的。

---

## 第 7 章 上 Crossplane 之前要接受的五件事

### 7.1 Provider 的版本与云 API 演进耦合

云厂商持续在推出新的资源类型与参数，Provider 必须跟着发版；Provider 发版往往带着 CRD 变更，集群就必须跟着升。这条链条没有尽头，而且节奏不由平台团队掌握。

升级机制本身是完备的。安装新版本会生成新的 `ProviderRevision`，由 `revisionActivationPolicy` 决定是否自动激活；`revisionHistoryLimit` 默认保留一个非激活版本，用来看旧 CRD、做回退。但完备不等于无风险，官方文档专门列了自动依赖降级的三种后果：新版本可能缺 CRD，导致孤儿 MR 没有控制器管理；降级版本可能丢字段，造成数据损失；CRD 的存储版本可能变化，反而让后续升级被卡住。

缓解手段有四条，都是工程纪律而非银弹。第一，用镜像摘要固定 Provider 版本，不用浮动标签。第二，把 `revisionActivationPolicy` 设为 `Manual`，让升级成为一个明确动作，而不是部署流水线的副作用。第三，先在预发控制面里把新版本装一遍，观察 `providerrevision` 的 `HEALTHY` 条件与事件。第四，把"Provider 升级"写进季度维护窗口，与云 API 的弃用公告对齐。

### 7.2 调谐延迟：分钟级而非秒级

控制回路的响应时间由四段组成：发现漂移、调用云 API、云侧完成、状态回写。任何一段都不是零。

发现漂移的时间由轮询间隔决定。MR 的轮询由 `--poll-interval` 控制，单个资源可以用 `crossplane.io/poll-interval` 注解覆盖；`--min-poll-interval` 默认 1s，是下限而不是目标。假设轮询间隔取 1 分钟、漂移在周期内随机发生，那么平均发现时间是 30 秒，最坏接近 60 秒。这一段是可控的，但它是"上限由配置决定、下限由云侧决定"的那一种可控。

调用与完成这两段几乎完全由云厂商决定：改参数组可能几十秒，建数据库可能几分钟到十几分钟，删负载均衡要等连接排空。下面给一个示例推算，假设轮询 1 分钟、云 API 调用 30 秒、云侧完成 2 分钟，则漂移从发生到纠回的总延迟中位数约 3 分钟，尾部接近 5 分钟；如果涉及异步资源创建，尾部会到十几分钟。这是推算，不是任何版本或云厂商的承诺，真实数值必须在自己环境里测。

| 阶段 | 典型量级 | 由谁决定 | 可否压缩 |
| :--- | :--- | :--- | :--- |
| 发现漂移 | 轮询间隔的一半到全量 | 平台团队配置 | 可以，但要付出云 API 调用量 |
| 调用云 API | 秒级到分钟级 | 云厂商的接口与限流 | 几乎不可 |
| 云侧完成 | 秒级到十几分钟 | 云厂商的资源语义 | 不可 |
| 状态回写与聚合 | 秒级 | 控制器与 API Server | 可以，靠 watch 传播 |

缓解的关键是把承诺说对。对外应该承诺"**最终一致**，N 分钟内"，而不是"提交后立即可用"。此外可以用 `crossplane.io/reconcile-requested-at` 注解触发一次立即协调，把关键变更的发现延迟压到几秒，但它只解决第一段，解决不了云侧那段。做秒级交付承诺的团队，最后通常是靠前端轮询 XR 的 `Ready` 来"看起来很快"，而真实资源还没好。

### 7.3 调试链路有四层

出问题时，因果链是 XR 到 Composition 到 MR 再到云 API，四层各有各的失败方式，也各有各的证据位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
graph TD
    S1["第一层 XR<br/>Ready 条件的 message"] --> S2["第二层 Composition<br/>管线步骤与修订版本"]
    S2 --> S3["第三层 MR<br/>Synced / Ready / LastAsyncOperation"]
    S3 --> S4["第四层 云 API<br/>错误码、配额、依赖状态"]
    S4 -.->|"回填到 MR 条件"| S3
    S3 -.->|"聚合到 XR 条件"| S1
    classDef default fill:#282a36,stroke:#6272a4,stroke-width:1px,color:#f8f8f2
    classDef hot fill:#44475a,stroke:#ff5555,stroke-width:2px,color:#ffb86c
    class S1,S4 hot
```

这条链路长，是控制回路的固有结构，因为每一层都在做翻译：意图翻译成资源、资源翻译成 API 调用、调用结果翻译回条件。它的代价是排障时的上下文切换，缓解手段只有三样：一是把条件用起来，按第 5 章的顺序走；二是用 Crossplane CLI 的追踪类命令把四层串成一条视图，具体子命令以对应版本 CLI 文档为准；三是提前把"哪一层的问题该找谁"写进值班手册，避免把云厂商的配额问题当成平台 bug 查一整天。

### 7.4 CRD 数量会压到 API Server

Crossplane 官方文档承认这件事：部分 Provider 会安装几百个 CRD，这对规格不足的 API Server 会造成明显压力，也会拖慢 Provider 的安装时间。

公开的设计文档里有一组 2022 年的测量数据，可以作为量级参考，但它描述的是当时版本的 Provider 与 Kubernetes v1.23，不能当作当前版本的承诺。在一个装了 780 个 CRD 的集群里，`kube-apiserver` 的常驻内存从约 600MB 涨到峰值约 3.8GB，稳定在约 3.2GB；常驻堆约 1.4GB，其中日志库的计数器分配就占了约 356MB，接近三成。文档还测了另一种极端情况：190 个各含 5000 个 schema 属性的 CRD，就能吃掉约 5GB 堆内存。

客户端侧的压力更直观。冷缓存下执行 `kubectl get pods`，192 个 API GroupVersion 时约 10 秒（kubectl 1.24 的限流参数），368 个时约 30 秒；用 1.23 的旧限流参数会退化到 20 秒与 50 秒。发现缓存的有效期是 10 分钟，过期后这笔开销要重付一次。

按这个比例做示例推算：一个平台装三个 Provider 家族、每个家族 150 到 300 个 CRD，总量落在 500 到 900 个之间；对应的 API Server 内存增量在 1 到 3GB 量级，同时 Argo CD 这类需要 watch 全量资源的工具，客户端 QPS 会先撞上限流（官方建议从 50 调到 300）。这些数字只用于判断量级，具体环境必须自己压测。

缓解有四条。选用按资源族拆分的 Provider，只装需要的族，不装全家桶；v2 提供的 `ManagedResourceDefinitions` 让平台可以只激活实际使用的资源类型，减少常驻 CRD；把 Crossplane 放在独立的管理集群里，让它与业务负载争抢 API Server 的问题彻底分开；把 `ProviderConfigUsage` 这类对象从 GitOps 与 UI 工具里排除掉，减少无效的 watch 与渲染。

### 7.5 集群本身成了控制面

前四条都还是工程问题，这一条是架构问题：Crossplane 住在集群里，**集群就是控制面**。集群挂了，云上的资源还在跑，但没人纠偏、没人重建、没人处理删除；更麻烦的是，此时任何手工操作都会在集群恢复后被纠回，冲突排查会非常痛苦。

恢复顺序必须事先定义：先恢复 etcd 与 API Server，再确认 Crossplane 与 Provider 的 Pod 起来，然后观察 XR 与 MR 的 `Synced` 是否回到 `True`，最后才允许业务变更。这个顺序反过来做，就会出现"集群恢复后大批资源被重建"的事故。

缓解手段是把控制面当生产系统对待：管理集群与业务集群分离；etcd 定期快照并做恢复演练；Crossplane 与 Provider 的多副本与 PodDisruptionBudget 配齐；跨可用区部署；在灾备手册里写一条硬规则——控制面不可用期间禁止手工修改云资源，必须改的要记录并在恢复后核对。

### 7.6 五件事与各自的缓解

| 负担 | 具体表现 | 缓解手段 |
| :--- | :--- | :--- |
| Provider 与云 API 耦合 | 云 API 更新驱动 Provider 发版，CRD 随之变化 | 摘要固定版本、手动激活、预发验证、与云厂商弃用公告对齐 |
| 调谐延迟 | 分钟级收敛，异步资源更久 | 承诺改为"最终一致"，关键变更用注解触发立即协调 |
| 调试链路长 | 四层翻译，证据分散 | 按条件顺序排障、用追踪命令、值班手册写明分层归属 |
| CRD 数量 | API Server 内存上升、客户端限流、安装变慢 | 按族装 Provider、只激活需要的 MRD、独立管理集群、调高客户端 QPS |
| 集群即控制面 | 集群不可用则无人纠偏，手工改会被纠回 | 管理集群分离、etcd 备份演练、多副本跨区、灾备期禁改规则 |

这五件事都不是缺陷，而是控制回路的**固有成本**。愿意付，换来的是持续收敛与自助式平台能力；不愿意付，Terraform 加流水线依然是更划算的选择。

---

## 第 8 章 三个反例与不该用的场景

### 8.1 把 Crossplane 当 Terraform 用

第一个反例最常见：装好 Crossplane，把 MR 写进 Git，`kubectl apply` 一次，看到资源建出来了，然后所有人再也不看它。

这个用法在功能上"能跑"，但它把 Crossplane 唯一比 Terraform 强的东西扔掉了。没有人在看 `Ready`，没有人处理 `Synced=False`，漂移纠正变成了一个无人知晓的后台行为——它可能每五分钟就把别人手工做的紧急修复改回去，而平台团队完全不知道发生过这件事。

更隐蔽的后果是告警缺失。Terraform 的失败至少有流水线红灯，而 Crossplane 的失败只是对象上的一个条件，没有人订阅它，它就不存在。要么把条件接到告警系统，要么定期巡检所有 XR 的 `Ready`，这两件事只要缺一件，"持续协调"就退化成了"持续失控"。

### 8.2 暴露全部参数的 Composition

第二个反例是把 Composition 写成转发层：XR 的字段与 `forProvider` 一一对应，业务团队想填什么就填什么。

短期看这很"灵活"，长期看它让平台团队失去了所有承诺。业务团队填错一个安全组规则，责任在谁？字段是平台暴露的，值是业务填的，出事后两边都能说自己没错。更现实的问题是维护成本：Provider 升级带来的字段变化会全部传导到 XR，XR 变成 API 的镜像，抽象的价值归零。

判断标准很简单：如果一个 XR 的字段数超过二十，且其中一半是直译云参数，它就大概率已经退化成**转发层**了。

### 8.3 忽略调谐延迟的交付承诺

第三个反例是把 Crossplane 的响应速度按 Terraform 的节奏理解，然后对业务团队承诺"提交后马上可用"。

前面算过，漂移纠正的尾部延迟在分钟到十几分钟量级。如果上层平台把这个当秒级，就会连续出现三类问题：业务侧自动化在资源没好时开始使用，拿到连接失败；SRE 收到大量"创建失败"的误报；平台团队被迫加轮询、加延时、加重试，把复杂度又搬回业务侧。

正确的做法是把 `Ready` 条件作为唯一的交付信号，接口设计成"提交—等待就绪—回调"，而不是"提交—假定成功"。这条改造看起来是接口问题，实质上是把控制回路的时间观传递给了上层。

### 8.4 不该用的场景

有些场景下 Crossplane 是明确的错配，列出来可以省掉很多试错。

没有 Kubernetes 集群，或者不打算运维生产级集群的团队，不该选它，因为控制面本身就是一份需要长期值守的资产。

资源大量落在 Kubernetes 生态之外的团队，也不该把它当唯一工具：多云账户、SaaS、CDN、边缘网络设备仍然适合留在 Terraform 里。

一次性迁移项目同样不适合：把一个存量环境迁进 Crossplane，收益要等很久才出现，而迁移期的双写与对账成本立刻就到。

变更审批极其严格、审批对象必须是"每一次执行"的组织，也不适合直接上控制器，除非先把制度改成"审批声明"。

规模很小、变更很少的环境，用 Terraform 加一条流水线就够了，控制回路的固定成本摊不平。

### 8.5 结语

回到本文的命题：Crossplane 与 Terraform 的差别不在包装层，而在时间结构。一次性供应把"正确"当成一个可以达到的终点，控制回路把"正确"当成一个需要持续维持的状态。前者把复杂度留在流水线与人的判断里，后者把复杂度搬进集群与控制器里，两者都要有人值守，只是值守的对象不同。

由此可以给出一个不那么绝对的落点：需要持续收敛、团队有集群能力、资源主要落在 Kubernetes 生态内的场景，Crossplane 的收益能覆盖它的五件负担；反过来，一次性交付、跨域资源多、审批驱动更强的场景，Terraform 依然是更合算的选择。两者长期共存，引导用 Terraform，持续对齐用 Crossplane，声明用 GitOps 送进集群，这个组合在可预见的几年里仍然是主流形态。

---

## 参考资料

1. Cloud Native Computing Foundation. Cloud Native Computing Foundation Announces Graduation of Crossplane. 2025-11-06. https://www.cncf.io/announcements/2025/11/06/cloud-native-computing-foundation-announces-graduation-of-crossplane/
2. Crossplane Blog. Announcing Crossplane's CNCF Graduation. 2025-11-06. https://blog.crossplane.io/crossplane-cncf-graduation/
3. Crossplane Docs. What's New in v2?（命名空间作用域、Claim 移除、组合函数）. https://docs.crossplane.io/v2.5/whats-new/
4. Crossplane Docs. Composite Resources（XR 的 Synced 与 Ready 条件定义）. https://docs.crossplane.io/v2.5/composition/composite-resources/
5. Crossplane Docs. Compositions（compositeTypeRef、管线、修订与删除策略）. https://docs.crossplane.io/v2.5/composition/compositions/
6. Crossplane Docs. Managed Resources（forProvider、managementPolicies、延迟初始化、条件与注解）. https://docs.crossplane.io/v2.5/managed-resources/managed-resources/
7. Crossplane Docs. Providers（安装、修订、依赖、CRD 数量与 API Server 压力）. https://docs.crossplane.io/v2.5/packages/providers/
8. Crossplane Docs. Function Patch and Transform（patchSets、transforms、readinessChecks）. https://docs.crossplane.io/v2.5/guides/function-patch-and-transform/
9. Crossplane Docs. Configuring Crossplane with Argo CD（资源跟踪、health.lua、QPS、删除传播）. https://docs.crossplane.io/v2.5/guides/crossplane-with-argo-cd/
10. Crossplane Community. Performance Issues of Deploying Thousands of CRDs（2022 年测量数据）. https://github.com/crossplane/crossplane/blob/main/design/one-pager-crd-scaling.md
11. HashiCorp. Terraform Documentation: State. https://developer.hashicorp.com/terraform/language/state
12. Kubernetes. Extend the Kubernetes API with CustomResourceDefinitions. https://kubernetes.io/docs/concepts/extend-kubernetes/api-extension/custom-resources/

---

> [!note] 思考题
> 1. 如果 forProvider 是事实来源，那么"紧急情况下直接改云控制台"这个动作在你的组织里还成立吗？需要什么样的配套机制才能让它成立？
> 2. 你们的交付承诺是按"提交成功"还是按"Ready 为 True"定义的？如果改成后者，接口与前端要动多少处？
> 3. 一个 XR 展开的资源越多，Ready 的粒度越粗。你会用哪个信号来决定什么时候该把一个大 XR 拆开？
> 4. 控制面集群不可用期间，运维同学手工改了云资源。集群恢复后控制器会把它纠回，这个冲突应该由流程解决还是由工具解决？
> 5. 如果 Provider 的 CRD 数量是平台成本的固定项，那么在"装全家桶"与"按族安装"之间，你会用什么指标来做取舍？