---
title: "01 从 Borg 到 Kubernetes——为什么容器编排的本质是云原生操作系统"
date: 2026-12-16
tags: [Kubernetes, 云原生, 软件架构, 分布式系统, 控制器模式]
keywords: [Borg, Omega, Alloc, Level-Triggered, Hub-and-Spoke, 声明式API, 编排原语]
aliases: [从Borg到Kubernetes, 云原生操作系统, Kubernetes设计哲学]
---

# 01 从 Borg 到 Kubernetes——为什么容器编排的本质是云原生操作系统

**摘要：**

很多工程师初学云原生时容易陷入一个误区：以为把应用塞进容器镜像、敲通 `docker run` 或 `ctr run` 就已经完成了云原生转型。事实上，单机容器只解决了进程隔离与打包交付的问题，一旦业务跨过单机边界进入成百上千台节点的集群规模，硬件故障成为每小时都在发生的常态，真正决定系统生死的是集群层的调度、状态收敛与故障自愈能力。本文沿着 Google 从 Borg、Omega 到 Kubernetes 的三代演进脉络，剖析为什么 Borg 的全静态配置与集中调度在开源世界必须进化为 Pod 与标签松耦合模型；随后将 API Server、etcd、Scheduler、Controller Manager 与 kubelet 逐一映射回操作系统的系统调用、状态账本、进程调度、守护线程与设备驱动子系统，讲透「云原生操作系统」的真实结构；接着深入拆解声明式 API、Spec/Status 契约与水平触发（Level-Triggered）控制循环的设计哲学及收敛代价；最后通过一个 Deployment 从提交到运行和故障自愈的全景数据流串联全局，为下一篇集群自举原理铺平道路。

## 从「容器没有价值」说起：编排战争到底在争什么

今天我和你分享的主题是：从 Google Borg 到 Kubernetes 的演进逻辑，以及为什么说容器编排的本质，其实是一套面向数据中心的云原生操作系统。

在 [[云原生/容器运行时与镜像原理/00 专栏导览|容器运行时与镜像原理专栏]] 里，我们已经把单机容器的底裤扒得干干净净：无论是 `runc` 还是 `containerd`，容器在宿主机内核里本质上就是一个特殊的 Linux 进程，靠 Namespace 修改视图，靠 Cgroups 限制资源，再靠 OverlayFS 拼出独立的根文件系统 `rootfs`。

然而，当你真正走进大规模生产集群时，却会撞上一句在云原生领域流传最广、也最容易刺痛初学者直觉的判断：**容器本身没有价值，有价值的是「容器编排」。**

为什么这句话说得如此绝对呢？我们可以直接对比两套完全断裂的工程假设。

在单机时代，服务器只有一两台，硬件故障是按月甚至按年计算的偶发事件，部署一次应用可以申请半夜停机窗口，应用独占整台机器哪怕资源利用率只有 25% 也没人在意；而在数千乃至上万台服务器的数据中心规模里，哪怕按照千分之二的日硬件故障率估算，集群里每天都有十几到几十台机器发生宕机或磁盘损坏，成百上千个微服务每天都在滚动发布，如果资源利用率还停留在三成，等于把七成机房预算直接扔进水里。

更棘手的是，当应用规模从几个进程膨胀到上万个容器实例时，哪怕你已经把所有业务都打包成了标准 OCI 镜像，如果依然靠运维人员登录一台台机器手工执行 `docker run` 或编写 SSH 批处理脚本来拉起进程，只要某台宿主机在凌晨三点掉电、或者某个核心接口需要在五分钟内从 3 个副本紧急扩容到 50 个副本、又或者有状态数据库的主从节点必须打散到不同机架甚至不同可用区，单机容器引擎本身对此是完全无能为力的。

不仅如此，命令式脚本还存在一个致命的「中间态陷阱」：假设你的发布脚本顺序写着「先停节点 A 上的旧容器，再拉节点 B 上的新容器，最后修改负载均衡权重」，只要第二步因为镜像仓库抖动失败了，整个系统就会卡在一个「旧实例少了一半、新实例还没起来、没人知道该继续往前走还是回滚」的撕裂状态里。

> [!note] 备注：为什么「容器本身没有价值，有价值的是容器编排」
> 单机容器技术解决的是应用打包、环境一致性与单机资源隔离的问题，但它只把应用变成了标准的「集装箱」；真正让集装箱产生全球物流效率的，是港口里的吊车、货轮航线调度、堆场规划与通关规则。在数据中心里，Kubernetes 扮演的正是这套自动化调度与编排枢纽的角色，它让工程师第一次可以把成千上万台物理机当成同一个资源池来编程。

正是为了填平「单机运行容器」与「跨数千台节点自动化调度、自愈、组网和治理」之间的巨大鸿沟，容器技术生态在 2014 年到 2017 年之间爆发了一场激烈的「容器编排之战」。

当时的牌桌上主要有三家风格截然不同的竞争者：Docker 公司亲生的 Docker Swarm、源于 UC Berkeley AMPLab 并在 Twitter 等大厂落地的 Apache Mesos 加上 Marathon 框架，以及 Google 牵头开源并捐赠给 CNCF 的 Kubernetes。

Docker Swarm 最初凭借极低的学习成本跑得最快，一条 `docker swarm init` 就能把几台机器拉成集群，对外暴露的也是跟单机 `docker` 命令高度相似的命令式接口；不过它的致命短板在于抽象层次过窄且绑定单一厂商商业节奏——它把一切抽象成简单「服务（Service）」，缺乏统一的 API 对象模型与可扩展的控制循环，一旦遇到有状态集群拓扑、自定义调度约束或企业级插件扩展，用户只能干等 Docker 官方发版。

Apache Mesos 走的则是另一个极端，它的两级调度架构（Mesos Master 向各 Framework 推送 Resource Offer，Framework Scheduler 自行决定接收与否）在学术上极其优雅，能够让 Hadoop、Spark 与容器框架 Marathon 共享同一池硬件资源；但在真实业务里，这种「大而全的通用资源报价框架」反而把编排复杂度全部推给了每个上层框架，光是理解两阶段资源协商协议并维护独立的 Marathon、Chronos 等框架就足以劝退绝大多数团队，更缺乏统一的对象扩展契约。

Kubernetes 在刚开源的 2014 年反而是三者里最啰嗦、门槛看似最高的一个，用户想跑个 Nginx 都得先学一堆 YAML 字段和 REST 接口概念，可它最终却在 2017 年赢得了整场战争，连 Docker 公司自己也不得不在企业版里宣布原生集成 Kubernetes。

事后复盘，Kubernetes 的胜出靠的绝不是某一个单点性能比对手快多少，而是它在同一时间踩准了三块互相咬合的底座：第一是它选对了「声明式 API 对象 + 控制器模式」这层既能表达通用编排语义、又能靠 CRD 低门槛外挂生态扩展的抽象粒度；第二是它借助 CNCF（Cloud Native Computing Foundation）建立起了厂商中立的治理机制，消除了 AWS、Azure、阿里云等巨头「帮 Google 打工或被单一商业公司卡脖子」的疑虑；第三，则是它背后站在一位真正经历过十余年超大规模生产炮火洗礼的巨人——Google Borg。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    B["Borg (2003)<br/>Cell / Borgmaster / Borglet<br/>BCL 声明式与 Alloc 资源槽"] -->|"继承：声明式终态、优先级抢占<br/>扬弃：集中单体主控、静态索引"| K["Kubernetes (2014)<br/>Pod 与 Label 松耦合<br/>RESTful API + CRD 可扩展"]
    B -->|"暴露集中调度瓶颈"| O["Omega (2010)<br/>共享状态存储 + 多调度器<br/>乐观并发控制 OCC"]
    O -->|"继承：独立调度器、中心事务存储、OCC<br/>扬弃：多调度器直接并发写冲突"| K

    classDef borg fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef omega fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef k8s fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class B borg
    class O omega
    class K k8s
```

图 1 从 Borg、Omega 到 Kubernetes 的三代演进与核心取舍

如上图所示，Kubernetes 绝不是把 Borg 源码直接洗白开源的产物，两者的代码库几乎没有任何交集，它真正继承并再造的，是 Google 工程师在 Borg 与 Omega 两代系统上反复踩坑换来的系统级认知。

## 从 Borg、Omega 到 Kubernetes：十年大规模实践沉淀了什么

想要看懂为什么今天的 Kubernetes 长成这副模样，我们必须把时钟拨回 2003 年前后，去看看那篇直到 2015 年才发表在 EuroSys 上的经典论文《Large-scale cluster management at Google with Borg》究竟揭示了哪些工程教训。

在 Google 内部，一个由 Borg 管理的物理服务器集群被称为一个 Cell，论文给出的典型 Cell 规模中位数大约是一万台机器；每个 Cell 由一个逻辑上集中、物理上借助 Paxos 协议做成 5 副本高可用的 Borgmaster 统管，每台宿主机上则运行着一个名叫 Borglet 的本地守护进程，负责接收指令并操纵宿主机进程启停、挂载本地磁盘以及上报资源监控数据。

Borg 在十余年运行中沉淀出的几项核心设计，后来几乎被原封不动地翻译进了 Kubernetes 的骨架里：

- 把整个数据中心当成一台巨型计算机：用户在提交应用时不用指定物理机 IP，只需要向 Borg 声明资源需求与约束条件，由调度器在海量异构机器上自动寻找落点，屏蔽底层硬件与磁盘型号差异；
- 在线与离线工作负载混部（prod vs non-prod）与资源超卖：Borg 把延迟敏感的搜索、Gmail 等生产服务划为不可轻易驱逐的高优先级，把 MapReduce 等离线批处理划为可随时被抢占的低优先级，甚至会根据任务的历史真实用量动态回收「申请了却长期闲置」的内存与 CPU 额度再超卖给其他负载，硬生生把集群平均利用率推高了 20 到 30 个百分点；不过到了面向外部多租户的 Kubernetes 里，因为平台无法信任陌生业务不会突发内存尖刺，调度器把资源账本收紧为按保守的 `requests` 预留，再配合 `PriorityClass` 抢占与 `VPA`（垂直自动扩缩容）按需调优；
- 先过滤后打分的两阶段调度管线：Borg 调度器先把一万台节点里不满足硬约束的机器踢掉（Feasibility Checking），再对剩下的候选节点按资源均衡、反亲和打散与镜像包本地缓存等维度加权打分（Scoring），这正是今天 `kube-scheduler` 内部 `Filter` 与 `Score` 阶段以及整个 Scheduling Framework 扩展点的直接蓝本。

不过，比「继承了什么」更有价值的，是看清 Kubernetes 团队亲手「扬弃了什么」。

在 Borg 论文第 6 节里，Google 工程师极为坦诚地列出了一系列在内部运转多年后越背越沉的架构包袱，其中有两条直接重塑了 Kubernetes 的最核心抽象。

第一条教训，是从 `Alloc` 与 `Task` 两层割裂进化为统一的 `Pod`。在 Borg 早期，单机上的任务叫 `Task`，后来为了把必须共享网络和存储的辅助进程塞到一起，又硬生生发明出了一块预留资源槽位叫 `Alloc`，用户不得不同时理解「先申请 Alloc 槽位、再往槽位里放 Task」两套概念和权限边界；于是到了 Kubernetes，设计团队干脆把两层合并为一个原子调度单位 `Pod`，同时把每个容器各自封装进独立的镜像与 IP 视图，既解决了超亲密协作，又免除了两套抽象的心智负担。

第二条教训尤为深刻，也是很多工程师只知道概念却说不清来龙去脉的地方：**为什么 Borg 长期依赖全静态配置与固定命名索引，到了 Kubernetes 却坚决进化成基于 Label 与 Selector 的动态松耦合模型？**

在 Borg 里，用户通过一种名叫 BCL（Borg Configuration Language）的专用语言编写作业配置，任务之间的关联高度依赖静态命名与任务下标——比如一个作业有 10 个任务，它们的名字和身份就死死绑在 `task_0` 到 `task_9` 这套固定序号以及提前配置好的 BNS（Borg Naming Service）路径和静态端口分配上。

这种全静态绑定在 Google 内部单一组织、统一工具链的环境里勉强能跑通，一旦放进现代动态弹性集群里就会立刻撞墙：假设你今天想临时从正在服务的 10 个实例里挑出 2 个打上「金丝雀」标记只承接灰度流量，或者想把一个故障实例从负载均衡摘除却保留它的容器现场做在线抓包分析，又或者监控系统、安全策略引擎、副本控制器三方想从完全不同的维度各自圈选同一批进程——在全静态索引和硬编码名称体系里，每多一个维度都意味着要去修改核心配置列表甚至重新定义作业分组。

Kubernetes 的破局之道异常干脆：它彻底抛弃了用静态数组或固定下标绑定上下游对象的思路，转而在每个 API 对象的 `metadata.labels` 上挂一组自由的键值对标签，并让所有的上层消费者——无论是 `ReplicaSet`、`Service`、`NetworkPolicy` 还是 Prometheus 服务发现——统一通过 `selector`（标签选择器）动态圈选目标。

下面这组对比 YAML 就能直观看出这种松耦合带来的统治力。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-canary
spec:
  replicas: 1
  selector:
    matchLabels:
      app: checkout
      track: canary
  template:
    metadata:
      labels:
        app: checkout
        track: canary
        tier: frontend
    spec:
      containers:
      - name: app
        image: myrepo/checkout:v2.1.0
---
apiVersion: v1
kind: Service
metadata:
  name: checkout-svc
spec:
  selector:
    app: checkout
  ports:
  - port: 80
    targetPort: 8080
```

读懂这段配置里的标签交集，你就看清了 Kubernetes 编排模型之所以如此灵活的秘密：`Deployment` 用 `app: checkout, track: canary` 精确锁住只归自己管辖的灰度副本集，而 `Service` 只用更宽泛的 `app: checkout` 就能把稳定版与灰度版的所有 Pod 自动收进同一套后端负载均衡池里；假如某天其中一个 Pod 出现死锁，运维人员甚至不需要重启或删除它，只需要敲一条 `kubectl label pod <pod-name> app-` 把标签摘掉，`Service` 立刻就会把它从流量入口摘除，同时 `Deployment` 发现带齐双标签的副本少了一个，马上在另一台节点上补出新 Pod，旧 Pod 则安安静静地留在原地等你登录排障。

> [!warning] 注意：使用 Label/Selector 松耦合时必须守住的防线
> 正因为上下游仅靠标签动态匹配，如果两个不同的 `Deployment` 或者 `ReplicaSet` 不小心写出了相互重叠的 `spec.selector`（譬如都只写了 `app: checkout` 却忘了区分版本或归属标签），两个控制器就会疯狂争抢甚至误删对方的 Pod。Kubernetes 要求每个 Pod 只应被一个控制器声明 `ownerReference` 托管，在设计生产模板时务必确保 `selector` 具备唯一区分度。

说完 Borg，我们再看承上启下的第二代实验系统 Omega（EuroSys '13）。

当年 Borg 遇到最大性能天花板时，瓶颈出在 Borgmaster 内部那颗大包大揽的集中式调度器上：所有调度请求、状态存储与多副本 Paxos 逻辑全揉在一个庞大的 C++ 单体组件里，面对每分钟数千次调度决策时，单点串行锁与有限单机算力让吞吐捉襟见肘。

于是 Omega 团队做了一个极其大胆的架构拆解：把整个集群的状态全部放进一个中心化的、支持多版本事务的 Paxos 存储底座（Cell State）里，然后彻底取消单一调度器，允许多个完全对等、各自持有完整状态副本的调度器并行读取快照、并行算分，最后谁先修改状态谁就通过乐观并发控制（OCC，Optimistic Concurrency Control）提交事务。

我们可以顺着下面这条冲突推演过程看清 Omega 撞上的那堵墙：假设调度器 A 和调度器 B 在同一毫秒都读到了版本为 `100` 的集群快照，发现 `node-7` 刚好还剩 `4 GiB` 内存；于是 A 算完决定把 `Pod-X`（需要 `4 GiB`）放进 `node-7`，B 算完决定把 `Pod-Y`（也需要 `4 GiB`）放进 `node-7`；结果 A 抢先一步提交把快照推到了版本 `101`，B 紧接着提交时收到版本冲突拒绝，B 前面耗费几十毫秒扫描全集群节点做出的计算全部作废，只能拉取 `101` 新快照重头再来。当集群资源宽松时冲突很少、吞吐惊人；可一旦集群进入高负载水位、多个调度器同时盯上最后几台有空余内存的宿主机时，事务冲突率会瞬间飙升，系统把大量 CPU 全浪费在「读快照 → 算打分 → 提交冲突 → 整轮作废重试」的活锁边缘，最终 Omega 并未在 Google 内部替代 Borg。

不过，Omega 的失败实验却为一年后诞生的 Kubernetes 送来了三份无价的架构遗产，我在下面这张三代横向对比表里把它们逐项标了出来。

| 演进维度 | Google Borg（2003） | Google Omega（2010） | Kubernetes（2014 至今） |
| :--- | :--- | :--- | :--- |
| 主控架构与存储 | 单体 Borgmaster 内嵌 Paxos 状态存储 | 中心化 Paxos 事务存储与多组件直连 | 无状态 API Server 作为唯一门卫，隔离外部 etcd |
| 调度器并发策略 | 单一集中式调度器，串行决策 | 多调度器共享状态并行提交（OCC） | 默认单活跃调度器（Leader Election）+ 插件化并行算分 |
| 并发冲突控制 | 主控内存锁串行保护 | 事务型乐观并发控制 | API 对象 `resourceVersion` 乐观并发（`409 Conflict`） |
| 单机容器组模型 | `Alloc` 资源槽位 + `Task` 两层分离 | 沿用 `Alloc` 槽位语义 | 合二为一抽象为单层原子对象 `Pod` |
| 对象关联方式 | BCL 静态配置与固定任务下标命名 | 静态作业配置为主 | `Label` + `Selector` 多维动态松耦合 |
| 扩展与二次开发 | 直接修改 Google 内部主干代码 | 修改内部调度器框架代码 | CRD + Admission Webhook + Operator 零改内核扩展 |

从这张表不难看出，Kubernetes 对 Borg 和 Omega 既不是照单全收，也不是另起炉灶的空想，它把 Omega 「中心化事务存储 + 乐观并发 + 独立调度器」的精髓全部接过来，落地成了今天 `etcd` + `resourceVersion` + 独立可替换的 `kube-scheduler` 进程；同时吸取 Omega 活锁教训，在生产默认配置里用 Leader Election 保证同一时刻只有一个调度器写 `spec.nodeName`，避免无意义的全局踩踏。

## 云原生时代的操作系统：控制平面与数据平面的内核映射

理解了三代系统的来龙去脉之后，现在我们就可以正面拆解一个在架构讨论里经常被当作比喻、实则具备严格结构同构的命题：**为什么说 Kubernetes 本质上就是「云原生时代的操作系统」？**

这绝不是营销话术，我们完全可以把单机 Linux 操作系统的内核子系统拆开，与 Kubernetes 集群里的控制平面（Control Plane）和数据平面（Data Plane）组件一一摆在天平上对照。

在单机 Linux 里，无论硬盘上有多少可执行文件、内存里跑着多少进程，真正统筹全局的是操作系统内核；而用户的应用程序哪怕本事再大，也绝对不允许直接去写磁盘扇区或操作网卡寄存器，它必须老老实实穿过系统调用（Syscall）大门，把需求递交给内核的进程调度器、内存管理子系统、虚拟文件系统（VFS）以及设备驱动层去执行。

Kubernetes 把单台机器的边界放大到了整个成百上千节点的集群，它用完全相同的分层逻辑划出了控制平面与数据平面的职责红线，具体结构你可以顺着下面这张架构映射图从上往下看。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph USER["用户与外部生态（对应应用层与 CLI）"]
        CLI["kubectl / Helm / GitOps / 自定义 Operator"]
    end

    subgraph CP["控制平面 Control Plane（对应 OS 内核态决策层）"]
        API["kube-apiserver<br/>对应 Syscall 入口与 IPC 总线"]
        ETCD[("etcd<br/>对应内核全局状态树与持久化账本")]
        SCHED["kube-scheduler<br/>对应 OS 进程调度器"]
        CM["kube-controller-manager<br/>对应内核守护线程与回收子系统"]
    end

    subgraph DP["数据平面 Data Plane（对应设备驱动与硬件执行层）"]
        KL["kubelet<br/>对应宿主机代理与驱动总管"]
        KP["kube-proxy / eBPF<br/>对应网络协议栈规则引擎"]
        CRI["containerd + runc (CRI)<br/>对应进程加载与 Namespace/Cgroups 执行"]
        CSI["CNI / CSI 插件<br/>对应网卡与块设备驱动"]
    end

    CLI -->|"HTTPS REST"| API
    API <-->|"gRPC 唯一客户端读写"| ETCD
    SCHED -->|"List-Watch + pods/binding"| API
    CM -->|"List-Watch + 状态回写"| API
    KL -->|"List-Watch + Node Lease / Status"| API
    KP -->|"List-Watch Service/EndpointSlice"| API
    KL -->|"CRI gRPC"| CRI
    KL -->|"CSI gRPC"| CSI
    CRI -->|"调用 CNI 配置沙箱网络"| CSI

    classDef user fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef store fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef dp fill:#44475a,stroke:#f1fa8c,color:#f8f8f2

    class CLI user
    class API api
    class ETCD store
    class SCHED,CM ctrl
    class KL,KP,CRI,CSI dp
```

图 2 Kubernetes 控制平面、数据平面与操作系统内核子系统的同构架构

从上图中不难看出，整个 Kubernetes 架构里最震撼人心的设计，其实不在于图上画出来的那几条线，而在于那几条刻意**没有画出来**的线——`kube-scheduler` 跟 `kubelet` 之间没有任何网络连接，`kube-controller-manager` 跟 `containerd` 之间没有任何 RPC 调用，甚至连 `etcd` 都不允许除 `kube-apiserver` 以外的任何组件直接访问。

这就是分布式架构里极其纯粹的 **Hub-and-Spoke（轮毂-辐条）微内核架构**：`kube-apiserver` 是整个集群唯一的通信枢纽与状态入口，其余所有控制组件与节点代理全都是挂载在轮毂周围的独立辐条。

为了让这份映射彻底落地而不流于空谈，我把每个核心组件在操作系统里的对应物、读写契约与故障影响半径整理成了下面这张对照表。

| K8s 核心组件 | 操作系统内核映射 | 核心职责与唯一写权限边界 | 高可用部署策略与单点故障影响 |
| :--- | :--- | :--- | :--- |
| `etcd` | 内核全局状态树与持久化注册表 | 集群唯一真相源，基于 Raft 协议存所有 API 对象 | 3 或 5 节点集群；失去多数派则全集群只读，不可写 |
| `kube-apiserver` | Syscall 系统调用门卫与 VFS 总线 | 唯一访问 `etcd` 的组件，承担认证、授权、准入与 Watch Cache | 无状态多活水平扩展；全挂则无法变更状态，既有容器照跑 |
| `kube-scheduler` | 进程调度器（Process Scheduler） | 监听未调度 Pod，经 Filter/Score 后只写 `spec.nodeName` | 多副本 Leader Election；全挂则新 Pod 停在 `Pending` |
| `kube-controller-manager` | 内核守护线程（如 `kthreadd`/`kswapd`） | 运行数十个独立控制循环，负责副本收敛、节点监控与 GC | 多副本 Leader Election；全挂则自愈与扩缩容暂停 |
| `kubelet` | 宿主机设备驱动总管与进程执行器 | 仅消费 `spec.nodeName` 归属本节点的 PodSpec，调 CRI/CNI/CSI | 每节点单实例由 `systemd` 托管；挂掉仅本机停止同步新状态 |
| `Pod` 与容器 | 进程组 / 逻辑虚拟机与用户进程 | `Pod` 负责原子调度与网络/卷共享，容器承载单一业务进程 | 单容器崩溃原地重启；节点宕机由控制器异地重建 Pod |

把这张表里的每一个格子串联起来，很多初学者过去觉得神秘的「为什么」瞬间就通了。

为什么哪怕集群里有 5,000 个节点、每个节点上都有 `kubelet`，却绝不允许 `kubelet` 直接去连 `etcd`？

道理再明白不过：一方面，`etcd` 只懂二进制键和字节串，不懂 Kubernetes 的 RBAC 权限、Schema 校验和 `MutatingWebhook`，只有让所有读写强行穿过 `kube-apiserver` 这道统一的系统调用大门，集群才具备了「谁在什么时候改了什么」的审计防线，以及对不合法输入的拦截能力；另一方面，如果 5,000 个节点的 `kubelet` 直接跟 `etcd` 建立几万条 Watch 长连接，Raft 日志复制与连接广播开销会立刻把存储引擎拖垮，经由无状态、可水平扩容的 `kube-apiserver` 内存 Watch Cache 挡在前面，才把扇出压力稳稳接了下来。

不仅如此，我们可以直接看一眼 `etcd` 内部实际保存的键前缀布局，体会 API Server 这层「文件系统映射」到底藏了多少细节：

```bash
$ etcdctl get --prefix --keys-only /registry/ | head -n 8
/registry/apiregistration.k8s.io/apiservices/v1.
/registry/configmaps/kube-system/kubeadm-config
/registry/deployments/default/web-canary
/registry/leases/kube-node-lease/worker-01
/registry/minions/worker-01
/registry/pods/default/web-canary-7c9f4b5-x8k2m
/registry/secrets/default/db-secret
/registry/services/specs/default/checkout-svc
```

顺着上面的输出看两行极具启发性的细节：第一，API Server 把几乎所有资源按 `/registry/<资源复数名>/<namespace>/<name>` 的统一层次组织起来，而存储的 Value 默认采用紧凑的 Protobuf 格式并加上 4 字节 `k8s\0` 魔数（体积通常只有 JSON 的三分之一到一半，大幅减轻 `etcd` 写入磁盘时的 `fsync` IO 放大）；第二，哪怕节点资源在 API 层早就统一改名成了 `Node`，你在 `etcd` 里看到的键前缀依然保留着 Kubernetes v0.x 远古时代的 `/registry/minions/worker-01`——为了保护存量集群的平滑升级路径，底层存储布局一旦定型就极少轻易改动，全靠 `kube-apiserver` 这层「VFS 翻译官」把这些历史包袱完美遮蔽在统一 REST 接口之后。关于 `etcd` 的 MVCC、Watch 缓存与持久化机制，我们在 [[云原生/Kubernetes核心原理与架构/07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache|第 07 篇]] 与 [[中间件/ETCD/00 专栏导览|ETCD 专栏]] 中会进一步拆解。

同样地，为什么 `kube-scheduler` 费尽心思算完一轮全集群节点拓扑之后，不直接给目标节点上的 `kubelet` 发一条指令说「快把这个容器拉起来」，而是仅仅往 API Server 的 `pods/binding` 子资源里填上一个 `spec.nodeName` 字段就撒手不管？

因为这正是「决策权与执行权分离」的底线所在。控制平面永远只输出对 API 对象的声明式修改，这些修改只要成功写入 `etcd` 账本，决策就成了可重放、可审计的持久事实；随后 `kubelet` 只需要通过 List-Watch 看到「有个归属本节点的 Pod 写入了账本」，便在本机通过 CRI（`containerd`）、CNI（网络插件）和 CSI（存储插件）把它翻译成真实的 Linux 进程、网卡与磁盘挂载点，最后再通过 `/status` 子资源把执行结果汇报回来。

还有一个在评估集群高可用时极易搞混的架构边界：`kube-apiserver` 本身是无状态的，可以同时挂在四层或七层负载均衡器后面做 `Active-Active` 多实例水平扩容（因为单次对象读写之间彼此独立，跨请求的线性一致交由 `etcd` 的 Raft 保证）；可为什么 `kube-scheduler` 和 `kube-controller-manager` 哪怕启动了 3 个副本，同一时刻却只能有 1 个 Leader 在真正干活呢？

道理并不复杂，因为调度器与控制器的决策依赖「全局状态快照」，如果 3 个调度器各自拿着相差几毫秒的内存缓存同时去抢同一批节点余量，就会立刻重演 Omega 的并发踩踏。于是两者都借助 `kube-system` 命名空间下的 `Lease` 对象执行 Leader Election（默认参数为租期 `15s`、续约超时 `10s`、重试间隔 `2s`）：只有抢到 `Lease` 的活跃实例负责决策，其余两个副本处于热备待命状态。

不过需要明确的是，基于超时租约的 Leader Election 在分布式理论里并不是一把强一致互斥锁，网络分区瞬间仍然可能存在十几秒的短暂双主交叠窗口，这也反过来倒逼每一个控制器的 `Reconcile` 逻辑必须天生具备幂等性。

更进一步，当我们沿着「云原生操作系统」的视角去推演整个控制平面极端故障时，会发现一个常让运维人员感到惊讶的现象：如果 `etcd` 集群因为失去了多数派节点（比如 3 节点挂了 2 台）而陷入不可写状态，整个集群并不是瞬间黑屏崩溃，而是按调用链精确地退化成五层行为：

- 既有工作负载继续正常运行：宿主机上的业务容器完全不依赖 `etcd` 活着，因为 `kubelet` 本地保存着 Pod Checkpoint 与静态清单文件，容器探针和原地重启照常工作；
- 东西向网络流量继续转发：节点内核里的 `iptables`、`IPVS`、`nftables` 或 eBPF 转发规则只要 Endpoints 没有变动就继续生效；
- 允许读旧快照的查询勉强存活：当客户端请求 `List` 时如果传入 `resourceVersion="0"`，API Server 可以直接从内存 Watch Cache 返回最近一次快照，这也是为什么 `etcd` 挂掉时有些 `kubectl get pods` 命令看起来还能出结果；但只要客户端要求强一致读（默认不带或传空 `resourceVersion=""`），API Server 必须向 `etcd` 发起线性一致读，随即返回 `500` 或 `503`；
- 全部写请求立即失败：创建、更新、删除与 `PATCH` 操作全部卡死，API Server 的 `/readyz` 探针随即标记不健康并将实例从负载均衡器摘除；
- 决策组件集体停摆：`kube-scheduler` 和 `kube-controller-manager` 因为写不进 `Lease` 续约请求而被迫释放领导权，新的调度与自愈全部暂停，整座集群就像一台只保留了小脑反射与肌肉记忆、暂时失去大脑皮层思考能力的机器，安静等待存储多数派恢复后继续向前收敛。

> [!info] 备注：API Server 为什么必须保留 `resourceVersion` 读语义开关
> 在多实例无状态 `kube-apiserver` 集群背后，每个实例各自维护自己的内存 Watch Cache，并且彼此通过 `etcd` 的 Watch 流同步增量。由于不同实例收到同一个变更的时间可能相差几毫秒，客户端在请求 `List` 时可以用 `resourceVersion=""` 牺牲一次 Raft 往返延迟换取绝对最新数据，或者用 `resourceVersion="0"` 换取本地内存直出响应，这是把一致性级别显式交给调用方按需选择的典型接口设计。

## 声明式与水平触发：Kubernetes 为什么能在故障常态下自愈

聊清楚了组件分层，接下来我们要钻进整套操作系统最核心的运行引擎里，去看看究竟是什么机制，让这些互不直接通话的组件凑在一起，竟然能驱动数万个容器在每天都在坏硬件的集群里自动活下去。

答案就藏在两个经常被挂在嘴边、却又经常被误解得最深的概念里：**声明式 API（Declarative API）** 与 **水平触发（Level-Triggered）控制循环**。

先来打破第一个常见误区：是不是只要我把命令写进了 YAML 文件里，再提交给 Kubernetes，就叫使用了「声明式 API」呢？

**并不是。**我们可以拿两段极简命令做个对照，真相一眼就能看穿。假设你先写了一份包含 `replicas: 2`、`image: nginx:1.26` 的 Deployment YAML 文件，然后敲下 `kubectl create -f web.yaml`；过了一会儿，你修改了这份本地 YAML 里的镜像版本到 `nginx:1.27`，接着敲下 `kubectl replace -f web.yaml`。

虽然全程都在改 YAML 文件，但这种 `create` 加 `replace` 的做法本质上依然属于**命令式配置文件操作**——它跟在 Docker Swarm 里敲 `docker service create` 再敲 `docker service update` 没有任何原理差异，因为 `replace` 的语义是拿着本地整份新对象直接粗暴覆盖掉集群里的原有对象。只要在你的本地操作期间，HPA 自动扩缩容器或者 Istio 准入代理刚刚在线上往这个对象里补过副本数或 Sidecar 配置，`replace` 就会面临要么直接覆盖丢失他人修改、要么触发版本号冲突报错的两难境地。

而真正的声明式操作，靠的是 `kubectl apply -f web.yaml` 以及现代 Kubernetes 默认主推的 **Server-Side Apply（SSA）** 机制。在早期的客户端 `apply` 里，工具会把上一次提交的内容塞进 `kubectl.kubernetes.io/last-applied-configuration` 注解里，用本地 YAML、注解快照与线上对象做三方合并计算补丁；而到了现代 Server-Side Apply（通过 `kubectl apply --server-side` 或控制器客户端直接发送 `application/apply-patch+yaml`），合并逻辑彻底上移到了 API Server 内部，服务端通过对象 `metadata.managedFields` 精确追踪每一个字段当前归属哪个管理者（譬如 `kubectl` 管 `containers[name=nginx].image`，而 HPA 控制器只管 `spec.replicas`），一旦出现两个管理者试图覆盖同一个字段，API Server 会直接返回 `409 Conflict` 显式报错，而不是静默覆盖彼此的意图。

为了让多方协同改写不至于把「用户想干什么」和「系统跑成什么样」搅成一锅粥，Kubernetes 在几乎所有核心编排对象里都强制划出了一条结构分割线：**`spec` 与 `status` 的分离**。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-portal
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web-portal
  template:
    metadata:
      labels:
        app: web-portal
    spec:
      containers:
      - name: nginx
        image: nginx:1.27
status:
  observedGeneration: 1
  replicas: 2
  readyReplicas: 2
  updatedReplicas: 2
```

在这份对象结构里，`spec` 代表用户与平台之间签下的静态契约，只能由用户或授权上层工具通过主资源路径（如 `PUT /apis/apps/v1/namespaces/default/deployments/web-portal`）修改，用来表达「期望终态」；而 `status` 代表各路控制器和 `kubelet` 对现实世界的观测汇报，走的是完全独立的子资源接口（`PUT /apis/apps/v1/namespaces/default/deployments/web-portal/status`）。这种物理隔离非常实用：你通过普通 `kubectl apply` 根本改不动 `status`（主资源写入会直接忽略请求体里的 `status`），而控制器高频刷写 `status` 时也不会触发针对主资源的重型 Mutating Webhook 或误伤用户刚刚提交的 `spec`——正是有了这把「参照尺」，系统才具备了自我纠偏的起跑线。

那么，是谁拿着这把尺子不停地去量、去改呢？答案就是运行在 `kube-controller-manager` 里的几十个控制器，以及它们共同遵守的**控制器模式（Controller Pattern）**。

如果把控制器剥掉所有复杂的数据结构外衣，它其实就像你家里那台空调的恒温器：你在遥控器上设定了期望温度 25°C，温度传感器实时读到当前室温是 28°C，温控芯片发现差了 3°C，于是启动压缩机吹冷风，直到室温降回 25°C 才停机；最关键的是，这台恒温器从来不靠翻看「五分钟前我是不是刚启动过压缩机」的历史日记来做判断，它永远只看「此刻室温是多少、目标是多少」。

把这套逻辑翻译成 Kubernetes 里任何内置控制器（例如 `ReplicaSet Controller`）的代码骨架，就是下面这段不到十行的控制循环（Reconcile Loop）：

```go
func reconcile(rs *appsv1.ReplicaSet) error {
	desired := *rs.Spec.Replicas
	actualPods := listMatchingPods(rs.Spec.Selector)
	diff := desired - int32(len(actualPods))

	if diff > 0 {
		return createPodsFromTemplate(rs, diff)
	}
	if diff < 0 {
		return deleteExtraPods(actualPods, -diff)
	}
	return nil
}
```

在这段伪代码里，没有任何一步去查「刚刚是哪个管理员改了 YAML」或者「上一秒是哪台物理机断电了」。不管系统前面经历过多少次中间态崩溃、网络分区或者控制器自己半路重启，只要下一次循环醒来一读，发现 `spec.replicas` 是 3 而实际活着的匹配 Pod 只有 2 个，它就干脆地补齐 1 个；如果多出 1 个，就删掉 1 个。

说到这里，就必须引出整篇文章最精微、也是编写任何生产级 Operator 时最容易踩破的一条设计铁律：**Kubernetes 控制器遵循的是水平触发（Level-Triggered），而不是边缘触发（Edge-Triggered）。**

这两个术语源于电子工程里的中断触发电路。所谓边缘触发，是指电路只在电平信号发生跳变的那一瞬间（比如温度从 24°C 越过 25°C 阈值线的那一毫秒）发出一次脉冲中断，之后就算温度一直停在 30°C 也不再触发；而水平触发则是只要电平持续处在高于 25°C 的状态区间内，触发条件就始终成立。

我们可以直接用一段故障时间线对比，看清为什么在网络不可靠、进程随时会崩溃的分布式集群里，边缘触发必然走向死路。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as "用户 / API Server"
    participant E as "Edge-Triggered 控制器"
    participant L as "Level-Triggered 控制器"

    U->>E: "T1: 创建 Deployment (replicas=3)"
    U->>L: "T1: 创建 Deployment (replicas=3)"
    Note over E: "T2: 收到 ADD 事件，创建了 2 个 Pod"
    Note over L: "T2: Watch 唤醒，读现状 0->3，创建了 2 个 Pod"
    Note over E,L: "T3: 两个控制器同时发生 OOM 崩溃重启"
    Note over E: "T4: 重启后 ADD 事件已丢失或消费完毕<br/>永远卡在 2 个 Pod，自愈失败"
    L->>U: "T4: 重启后 List 全量现状<br/>发现 spec=3 实际=2，补齐第 3 个 Pod"
```

图 3 边缘触发与水平触发控制器在组件崩溃重启时的收敛差异

从上图中不难看出，在分布式的真实物理世界里，丢消息、Watch 断流和组件 OOM 重启不是小概率黑天鹅，而是每天都在发生的基本事实。如果控制器的逻辑写成「收到 `ADDED` 事件就去建 3 个 Pod，收到 `DELETED` 事件就去删 1 个」，那么只要控制器在 `T3` 时刻半路挂掉，等它重新爬起来时，「建副本」的历史事件早就随风飘散，集群就会永久停在少了一个副本的残缺状态里。

而在 Kubernetes 的水平触发架构里，List-Watch 事件流从来就不是唯一真相，它只是一个用来「提前叫醒协调协程」的高效门铃。在真实的 Go 控制器实现中，这套机制通过 `Informer + WorkQueue + Reconcile` 三段式流水线完成：`Reflector` 负责建立 List-Watch 长连接把增量变更塞进 `DeltaFIFO` 队列，更新本地只读内存缓存 `Indexer`，随后事件回调只做一件极轻的事——把受影响对象的 `<namespace>/<name>` 键放进具备去重与指数退避限速能力的 `WorkQueue` 中，由工作协程取出键后在 `Reconcile` 里对照本地缓存做全量现状核对。

下面这张结构图完整展示了一条水平触发控制器内部的数据流转与并发合并机制，你可以把它当作阅读后续所有控制器源码的总地图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    API["kube-apiserver<br/>List-Watch 事件流"] -->|"增量 Delta"| REF["Reflector<br/>断点续传 resourceVersion"]
    REF -->|"Push"| FIFO["DeltaFIFO<br/>对象增量队列"]
    FIFO -->|"Pop 并更新索引"| IDX["Indexer<br/>本地内存只读缓存"]
    FIFO -->|"触发回调"| EH["EventHandler<br/>只提取 ns/name 键"]
    EH -->|"Add / 去重限速"| WQ["WorkQueue<br/>合并短时多次变更"]
    WQ -->|"Worker 出队"| REC["Reconcile 循环<br/>对比期望与现状"]
    IDX -->|"只读现状"| REC
    REC -->|"写回期望或 status"| API
    REC -.->|"失败指数退避重入队"| WQ

    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef inf fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef rec fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class API api
    class REF,FIFO,IDX,EH,WQ inf
    class REC rec
```

图 4 水平触发控制器内部的 Informer、WorkQueue 与 Reconcile 协同管线

如上图所示，这套三段式管线同时解决了一致性与吞吐两道难题：一方面，`Indexer` 把成千上万次读请求全挡在控制器本地内存里，绝不会让 `Reconcile` 循环反复去轮询压垮 API Server；另一方面，`WorkQueue` 会自动合并同一秒内对同一个对象触发的十几次连续修改事件，并在更新失败时按指数退避策略重新排队，直到乐观并发版本号 `resourceVersion` 对齐或依赖条件就绪为止。

哪怕门铃响的时候控制器正好昏迷了、或者事件在半路彻底丢掉了，控制器重启之后第一件事就是通过 List 全量重建本地缓存，而且还会每隔固定的 Resync 周期（在 `kube-controller-manager` 里基础保证周期为 12 小时级）把本地缓存里的对象全量重新丢进 `WorkQueue` 对一次账（注意 Resync 只遍历本地缓存而并不重新向 API Server 发起网络全量 List）。只要对象本身安安静静地躺在 `etcd` 里，最终状态就一定会收敛。

此外，在多控制器并行更新同一组对象时，Kubernetes 用两条轻量机制替代了传统分布式数据库的跨表锁与 ACID 事务：第一条是借助 `metadata.resourceVersion` 实现乐观并发更新，如果两个控制器基于同一个旧版本同时修改对象，后写者必定收到 HTTP `409 Conflict`，被迫重新读取最新版本再计算；第二条则是依托 `metadata.ownerReference` 与垃圾回收器（Garbage Collector）替代关系型数据库的外键级联约束——当用户删除 Deployment 时，控制平面并不需要把 Deployment、ReplicaSet 和 Pod 锁进同一个分布式大事务里原子删掉，而是由垃圾回收器顺着属主指针异步清理孤儿对象，或者借由 `metadata.finalizers` 钩子确保外部云盘或负载均衡器卸载干净后再彻底抹除记录。

同时，当声明式模型遇到确实需要「强顺序」或者「立刻生效」的业务诉求时，Kubernetes 也没有教条地死守纯最终一致，而是开出了几扇受控的工程边界门：例如必须先完成数据库迁移才能启动主应用的顺序约束，交给串行执行的 `Init Container` 或一次性运行至退出的 `Job`；而紧急下线故障实例的即时语义，则通过 `kubectl delete` 立即写入 `metadata.deletionTimestamp` 触发优雅终止与 `Finalizer` 清理，在保持状态机可对账的前提下把响应窗口压到最短。

当然，没有任何架构选择是没有代价的，Kubernetes 这套「声明式 + 水平触发 + Hub-and-Spoke」组合拳同样带着三笔绕不过去的工程账单，我们在设计生产系统时必须心里有数：

- 第一笔账是**端到端的收敛延迟**：用户执行 `kubectl apply` 返回 `created` 只代表期望状态写入了 `etcd`，后面还要依次穿过至少两到三个控制器的异步 Watch、调度器排队以及镜像拉取耗时，整个链路天然是秒级甚至分钟级的最终一致性，绝不能当作同步阻塞接口来写业务强依赖；
- 第二笔账是**无效重算与自激震荡风险**：如果开发者在编写自定义 Operator 时违反水平触发原则，譬如在每次 `Reconcile` 函数里都顺手往 `status` 里写一个当前时间戳，就会人为制造出无限触发自己下一次 `Watch` 回调的自激死循环，瞬间把 `kube-apiserver` QPS 和 `etcd` 写入磁盘打满；
- 第三笔账则是**刻意克制的「非目标（Non-goals）」边界**：Kubernetes 官方文档早早就明确画出了边界——它只提供容器编排原语，既不管你怎么编译源码打包镜像（那是 CI/CD 的事），也不内置数据库、消息队列、监控或服务网格。把这些能力以 CRD 和外部控制器的方式留给生态去自由生长，确实大幅提高了初学者的组合认知成本，但也正因为内核保持了极度克制，Prometheus、Istio、Argo CD 和各类存储/AI 调度插件才得以在同一套标准对象体系上蓬勃长出。

## 一个 Pod 的全景数据流：从 kubectl apply 到容器启动与自愈

讲完了演进历史、内核映射与水平触发哲学，如果只停留在概念层面，这些原理依然是飘在半空中的。接下来，我们把整台「云原生操作系统」通上电，沿着一条真实的生产操作指令，从头到尾追踪一个 Pod 是如何穿越重重边界最终在节点上跑起来、又是如何在节点突然宕机后自己爬起来的。

假设你现在坐在终端前，准备发布一个 3 副本的 Web 服务 `web-demo`，先检查一下它对应的 YAML 并执行提交：

```bash
$ kubectl apply -f web-deploy.yaml
deployment.apps/web-demo created

$ kubectl get deploy,rs,pods -l app=web-demo -o wide
NAME                       READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/web-demo   3/3     3            3           18s

NAME                                 DESIRED   CURRENT   READY   AGE
replicaset.apps/web-demo-6b8d9f4c7   3         3         3       18s

NAME                                      READY   STATUS    RESTARTS   AGE   IP            NODE
pod/web-demo-6b8d9f4c7-4xk92              1/1     Running   0          18s   10.244.1.14   worker-01
pod/web-demo-6b8d9f4c7-9m2vt              1/1     Running   0          18s   10.244.2.21   worker-02
pod/web-demo-6b8d9f4c7-p7q8n              1/1     Running   0          18s   10.244.3.19   worker-03
```

表面上看，不过 18 秒功夫，三个分布在不同节点上的容器就已经拿到了集群内唯一 IP 并且就绪对外服务；可在这短短 18 秒的幕后，整个集群的五大核心组件其实完成了一场极其精密的五段式异步接力。

我把这五段接力画在了下面这张时序图里，你可以顺着编号自上而下核对每一次跨边界调用与持久化动作。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant K as "kubectl"
    participant A as "kube-apiserver"
    participant E as "etcd"
    participant DC as "Deployment Controller"
    participant RC as "ReplicaSet Controller"
    participant S as "kube-scheduler"
    participant KL as "kubelet (worker-01)"
    participant CD as "containerd + CNI"

    K->>A: "1. PATCH/POST Deployment (SSA)"
    A->>A: "认证 -> RBAC -> Mutating -> Schema -> Validating"
    A->>E: "2. 写入 /registry/deployments/default/web-demo"
    A-->>K: "201 Created (提交即返回)"

    A-->>DC: "3. Watch ADDED Deployment"
    DC->>A: "POST ReplicaSet (ownerReference -> Deployment)"
    A->>E: "持久化 ReplicaSet"

    A-->>RC: "4. Watch ADDED ReplicaSet"
    RC->>A: "POST 3 个 Pod (spec.nodeName 为空)"
    A->>E: "持久化 Pod 对象"

    A-->>S: "5. Watch 未调度 Pod"
    S->>S: "PreFilter -> Filter -> Score -> Reserve"
    S->>A: "POST pods/binding (写入 spec.nodeName=worker-01)"
    A->>E: "持久化绑定结果"

    A-->>KL: "6. Watch 到绑定至本机的 Pod"
    KL->>CD: "CRI RunPodSandbox -> CNI ADD -> Create/StartContainer"
    CD-->>KL: "容器进程启动且 IP 就绪"
    KL->>A: "7. PATCH Pod /status (phase=Running)"
```

图 5 一个 Pod 从 kubectl apply 提交到容器运行的全景数据流

顺着图中的 7 个步骤，我们把每一跳背后的关键细节与排障切入点交代清楚：

- 第一跳是用户入口校验：`kubectl apply` 把 YAML 转成 HTTP 请求发给 `kube-apiserver` 后，请求必须连续闯过认证（我是谁）、授权（能不能操作）、变更准入（补齐默认字段或注入 Sidecar）、OpenAPI/CEL Schema 校验以及校验准入（检查配额或安全策略）五道关卡，全部过关后由 API Server 序列化成带 `k8s\0` 魔数的 Protobuf 字节流写进 `etcd` 的 `/registry/deployments/default/web-demo` 键下，随即返回 `201 Created`；
- 第二跳和第三跳是两级控制器的派生接力：`Deployment Controller` 通过本地 Informer Watch 到新的 Deployment，计算 Pod 模板哈希后创建一个携带 `ownerReference` 的 `ReplicaSet`（注意 Deployment 控制器永远不直接创建 Pod，因为副本数收敛的解释权属于 ReplicaSet）；紧接着 `ReplicaSet Controller` 发现期望 3 个、现实 0 个，于是创建 3 个 `spec.nodeName` 为空的 Pod 对象；
- 第四跳是调度器的单字段绑定：`kube-scheduler` 监听到未绑定节点的 Pod，结合节点可用资源（只核算 `resources.requests` 账本而非实时利用率）、污点容忍、亲和性与卷拓扑完成 `Filter` 与 `Score` 算分，最终只向 `/api/v1/namespaces/default/pods/<name>/binding` 子资源提交一次写入，把 `spec.nodeName` 定格为 `worker-01`（注意 `spec.nodeName` 一旦绑定不可再直接修改，所以绑定前必须在缓存里通过 `Reserve` 预先占位）；
- 第五跳则是唯一真正触碰宿主机内核的执行阶段：`worker-01` 节点上的 `kubelet` 通过 Watch 发现有一个属于自己的 Pod，唤醒 `SyncPod` 同步循环，依次通过 CRI 接口命令 `containerd` 拉起 `pause` 沙箱并调用 CNI 插件配好 Pod IP、通过 CSI 挂载持久化卷、拉取业务镜像并启动容器，再把探针检测结果通过 `/status` 子资源异步汇报回 API Server，随后逐级唤醒 `ReplicaSet` 和 `Deployment` 更新各自的 `status.readyReplicas`。

理解了这条正常路径后，你顺手就能看透线上故障排查的黄金法门，用下面这行 `kubectl describe pod` 返回的关键事件就能一眼判断到底卡在了哪两个边界之间：

```bash
$ kubectl describe pod web-demo-6b8d9f4c7-4xk92 | tail -n 8
Events:
  Type    Reason     Age   From               Message
  ----    ------     ----  ----               -------
  Normal  Scheduled  20s   default-scheduler  Successfully assigned default/web-demo-6b8d9f4c7-4xk92 to worker-01
  Normal  Pulling    19s   kubelet            Pulling image "nginx:1.27"
  Normal  Pulled     12s   kubelet            Successfully pulled image "nginx:1.27" in 7.12s
  Normal  Created    12s   kubelet            Created container: nginx
  Normal  Started    12s   kubelet            Started container nginx
```

可以看到，上面这 5 行事件精准划开了控制平面与数据平面的分水岭：`Scheduled` 来自 `default-scheduler`，一旦它缺失且 Pod 停在 `Pending`，说明第三跳到第四跳之间的调度阶段出了问题；如果 `Scheduled` 已经成功出现，Pod 却一直停在 `ContainerCreating` 甚至报错 `FailedCreatePodSandBox`、`FailedMount`，那就说明调度早就完成了交接，故障点在第五跳 `kubelet` 与 `containerd`、CNI 或 CSI 的本地协同环节。

更进一步，我们可以把场景切换到异常故障路径：假如运行 1 小时后，`worker-02` 节点突然整机断电失联，整个集群又是如何不靠人工值守完成自愈的呢？

`worker-02` 上的 `kubelet` 每 10 秒向 `kube-node-lease` 命名空间续约一次只有几十字节的轻量级 `Lease` 心跳对象；一旦断电超过 `--node-monitor-grace-period`（默认 40 秒），`Node Controller` 就会把 `worker-02` 的 `Ready` 条件改为 `Unknown` 并自动给节点打上 `node.kubernetes.io/unreachable:NoExecute` 污点；再等待 Pod 默认携带的 300 秒容忍期（`tolerationSeconds: 300`）超时后，Taint Eviction 控制器便会把 `worker-02` 上的 `web-demo-6b8d9f4c7-9m2vt` 标记为待删除驱逐；紧接着 `ReplicaSet Controller` 立刻在本地缓存里观察到健康副本数从 3 跌成 2，毫不犹豫地新建一个不带 `nodeName` 的新 Pod，交由 `kube-scheduler` 重新调度到健康的节点上拉起恢复——整条链路依然完全靠状态差与标准契约自发完成，没有一行硬编码的「节点宕机应急脚本」。

不过，这条自动恢复链路也有三条必须提前认清的失效边界，绝不能把「自愈」神化成万能保险：第一，如果集群剩余节点资源已经吃紧，新创建的替代 Pod 只会一直停在 `Pending`，自愈在资源瓶颈面前同样会停滞；第二，如果原 Pod 挂载了一块 `ReadWriteOnce` 访问模式的单节点独占块存储卷，在云盘尚未强制解挂（Detach）之前，新 Pod 调度到别的节点上也会反复卡在卷挂载冲突阶段；第三，如果 `worker-02` 并非真死机而只是与控制面之间发生单向网络分区，长达 40 秒到 5 分钟的超时窗口虽然能防止短时网络抖动引发大规模误驱逐，却也可能在极端分区场景下引发新旧副本短暂并存的「双写窗口」，关键有状态业务必须配合 `PodDisruptionBudget` 与业务层幂等或选主协议做好保护。

不过，把上面这套流畅运转的图景回放到起点时，一个极具挑战性的「先有鸡还是先有蛋」的工程问题立刻就摆在了我们面前：

你看，不管是控制器 Watch API Server，还是 `kubelet` 去向 API Server 领取属于自己的 Pod，甚至连刚才说的 `kube-apiserver`、`kube-scheduler` 和 `kube-controller-manager` 这些控制平面核心组件本身，在现代集群里全都是以容器和 Pod 的形式跑起来的——**那么在一台刚刚装好 Linux 系统的裸机上，在 Kubernetes 集群还没有诞生、API Server 还没有启动、节点还没有身份凭证的零号时刻，整座集群究竟是怎么靠自己「自举（Bootstrap）」启动起来的呢？**

这就是我们在下一篇文章里要彻底扒开的底层机制：`kubeadm`、Static Pod 与 TLS Bootstrap。

## 总结

在今天这篇文章中，我为你详细讲解了容器编排为什么才是云原生落地的关键瓶颈，以及 Kubernetes 是如何从 Google Borg 和 Omega 两代系统的成功经验与架构包袱中脱胎而出，最终演化成一套云原生时代操作系统的。

回顾整条脉络，Borg 教会了我们「把数据中心视为一台计算机、混部提高利用率、先过滤再打分」的编排规律，同时用静态配置与 `Alloc/Task` 分层的包袱提醒 Kubernetes 必须转向统一的 `Pod` 抽象与 `Label/Selector` 动态松耦合模型；Omega 用并行共享状态调度撞出的高冲突活锁教训，则让 Kubernetes 坚定地选择了「单点强一致状态存储 `etcd` + 无状态门卫 `kube-apiserver` + 单活跃调度器 Leader Election」的 Hub-and-Spoke 微内核架构。

在运行范式上，Kubernetes 通过 `spec` 与 `status` 契约将用户意图与现实观测解耦，再依靠基于状态差而非瞬时事件的水平触发控制循环，让集群即使面对网络抖动、Watch 断流与组件重启，依然能够稳稳地向期望终态收敛；同时凭借「只提供编排原语、不包办上层应用」的克制边界，把可组合性与扩展权留给了整个云原生生态。而在下一篇文章 [[云原生/Kubernetes核心原理与架构/02 集群是怎么自举起来的——kubeadm、Static Pod 与 TLS Bootstrap 机制|02 集群是怎么自举起来的]] 中，我将带你走进裸机零号时刻，拆解在集群还不存在时 `kubelet` 如何借助 Static Pod 拉起控制平面，以及新节点如何靠 Bootstrap Token 安全拿到属于自己的客户端证书。

## 参考资料

1. Abhishek Verma, Luis Pedrosa, Madhukar Korupolu, David Oppenheimer, Eric Tune, John Wilkes, *Large-scale cluster management at Google with Borg* (EuroSys '15): https://research.google/pubs/large-scale-cluster-management-at-google-with-borg/
2. Malte Schwarzkopf, Andy Konwinski, Michael Abd-El-Malek, John Wilkes, *Omega: flexible, scalable schedulers for large compute clusters* (EuroSys '13): https://research.google/pubs/omega-flexible-scalable-schedulers-for-large-compute-clusters/
3. Brendan Burns, Brian Grant, David Oppenheimer, Eric Brewer, John Wilkes, *Borg, Omega, and Kubernetes* (ACM Queue, 2016): https://queue.acm.org/detail.cfm?id=2898444
4. Kubernetes Official Documentation, *Kubernetes Components* & *Cluster Architecture*: https://kubernetes.io/docs/concepts/overview/components/
5. Kubernetes Official Documentation, *Controllers* & *Labels and Selectors*: https://kubernetes.io/docs/concepts/architecture/controller/
6. Kubernetes Design Proposals Archive, *Architectural Roadmap & Design Principles*: https://github.com/kubernetes/design-proposals-archive
7. Kubernetes Source Code, `pkg/controller/` & `pkg/scheduler/`: https://github.com/kubernetes/kubernetes
