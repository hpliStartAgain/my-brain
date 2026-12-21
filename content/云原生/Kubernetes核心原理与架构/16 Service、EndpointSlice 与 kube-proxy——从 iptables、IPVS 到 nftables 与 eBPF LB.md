---
title: "16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB"
date: 2026-12-16
tags: [Kubernetes, 云原生, 网络, eBPF, 性能优化]
keywords: [Service, ClusterIP, EndpointSlice, kube-proxy, iptables, IPVS, nftables, Cilium, externalTrafficPolicy, conntrack]
aliases: [Service与EndpointSlice与kube-proxy, kube-proxy数据面演进]
---

# 16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB

**摘要：**

通过 CNI 解决跨主机 Pod 互通之后，微服务调用立刻会遇上一道新的障碍：Pod 天生是易失品，每次滚动更新、节点宕机或弹性缩容都会让它的 IP 地址彻底漂移，上层调用方根本无法依赖一个随时作废的 IP 列表。本文沿着「稳定 VIP 抽象的由来与入口光谱 → `EndpointSlice` 百级分片与拓扑感知 → `kube-proxy` 四代数据面演进（`userspace` / `iptables` / `IPVS` / `nftables`） → Cilium Socket-level eBPF LB → `externalTrafficPolicy` 源 IP 保留与倾斜代价」这条因果链，为你彻底拆透 Kubernetes 四层服务发现与负载均衡的数据面底座。文章先揭示 `ClusterIP` 不落任何真实网卡的虚拟本质与 `kube-proxy` 作为规则编译器的定位，剖析 `enableServiceLinks`、`ExternalName` 与无 `selector` 手工后端的边界；随后通过量化账本对比单对象 `Endpoints` 全量推送风暴与 `EndpointSlice` 增量同步及 `ready`/`serving`/`terminating` 三态机制和拓扑过载退避护栏；接着深入 `KUBE-SERVICES` 概率链、UDP `conntrack` 死条目竞态与长连接粘滞、`kube-ipvs0` 认领与 `iptables` 伴生链、v1.33 起正式稳定的 `nftables` `vmap` 原子事务以及 eBPF 在 `connect()` 阶段直接改写目的地址的零 DNAT 路径与排障盲区，最后落地 `Local` 与 `Cluster` 策略权衡及三步排障方法论。

## 为什么 Pod IP 之上必须再架一层「不存在」的 ClusterIP

今天我和你分享的主题是：Kubernetes 的 `Service` 抽象、`EndpointSlice` 增量切片，以及负责把服务声明变成内核转发规则的 `kube-proxy` 四代数据面演进。

[[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|在上一篇文章中]]，我们已经把整个集群变成了一张扁平三层大网，任意两个 Pod 之间不用 NAT 就能直接拿着对方的 Pod IP 互通。

不过，把所有 Pod 接通只是第一步，当你真正把一组 `ordersvc` 订单微服务部署到生产集群里时，很快就会发现只靠 Pod IP 根本跑不通业务逻辑。

原因我们在前面讲解 [[云原生/Kubernetes核心原理与架构/09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制|控制器模型]] 时已经见过无数次了：在 Kubernetes 的世界里，Pod 本质上是一个随时可能被销毁重建的「一次性进程沙箱」。

一次普通的应用版本滚动更新、一次节点内存吃紧引发的驱逐、甚至一次普通的探针失败重建，都会让旧 Pod 彻底消失，新拉起来的 Pod 会分到一张全新的 IP。

假设前端 `shopfront` 需要调用后端五副本的 `ordersvc`，如果没有更高一层的抽象，你只能在业务代码里把访问 API Server 的 SDK 硬编码进去，自己写一套 `List-Watch` 拉取 Pod IP 列表、过滤 `Ready` 状态、处理连接失败剔除，再为 Java、Go、Python、Node.js 每种语言团队分别维护一份复杂的服务发现库。

显然，把这摊基础设施复杂度摊派给每一行业务代码的做法违背了云原生平台的设计初衷。于是 Kubernetes 选择由集群基础设施统一扛下这口锅，为一组动态变化的 Pod 提供一个十年不变的稳定虚拟入口，这就是 Service 与它分配的 ClusterIP（Virtual IP，虚拟 IP）。

先看一眼一个最小生产可用的 ClusterIP Service YAML 长什么样，后面全部内核动作都是在翻译这里面的几行字段：

```yaml
apiVersion: v1
kind: Service
metadata:
  name: ordersvc
  namespace: order
spec:
  type: ClusterIP
  selector:
    app: ordersvc
  ports:
  - name: http
    protocol: TCP
    port: 80
    targetPort: 8080
```

在上面这份声明里，`selector` 决定了究竟哪些同命名空间 Pod 够格进入后端集合，而 `ports` 里则故意把外部调用的入口端口 `port: 80` 和容器真正监听的后端端口 `targetPort: 8080` 分离开来。

这里需要留心三处极高频的线上踩坑细节：第一，`targetPort` 既可以写数字也可以写 Pod 容器端口的名字，写成数字时即使 Pod Spec 里忘了声明 `containerPort` 照样能通，可一旦写成端口名而 Pod 里拼错了名字，或者跨命名空间指错了 `selector`，就会导致端点没有端口或根本选不到后端；第二，当 `spec.selector` 故意留空时，控制面不会自动生成任何后端，而是允许你人工维护一份与 Service 同名同命名空间的手工 `Endpoints` 或带 `kubernetes.io/service-name` 标签的 `EndpointSlice`，以此把集群外物理数据库或跨集群迁移服务纳进统一虚拟入口（代价是后端换 IP 时不会自动纠正，一旦遗忘维护就会造成部分请求超时）；第三则是关于古老环境变量注入的隐蔽干扰——为了兼容早期没有 DNS 的年代，`kubelet` 启动容器时默认会把同命名空间所有已存在 Service 塞进 `ORDERSVC_SERVICE_HOST` 这类环境变量里，但后建的服务不会热补进旧容器，且当单个命名空间建了上千个 Service 时，光是注入海量环境变量就能撑爆应用启动参数缓冲区甚至引发镜像入口脚本崩溃，因此大规模集群通常必须在 Pod 模板里显式关掉 `enableServiceLinks: false`。

接下来，刚接触 Kubernetes 的工程师几乎人人都踩过同一个经典实验现象的坑：在集群某台节点或调试 Pod 里执行 `curl http://10.96.7.21:80` 请求刚才建好的 `ordersvc` 时，接口毫秒级返回了正常的 JSON 数据；可你转手敲下一条 `ping 10.96.7.21` 检查网络连通性时，屏幕却一直死死卡在超时没有任何回包。

为什么同一个 IP 地址，`curl` 畅通无阻而 `ping` 却石沉大海呢？

揭开谜底其实只需要看一眼 `ClusterIP` 在系统里的真实存在形态。**在默认的 `iptables` 模式下，`ClusterIP` 是一个完全不存在于任何真实物理或虚拟网卡上的虚拟匹配条件。**

当你在 API Server 里创建一条 `Service` 时，控制平面只是从 `--service-cluster-ip-range`（默认如 `10.96.0.0/12`）划定的保留网段里挑出一个空闲地址写进 `spec.clusterIP` 字段并锁死（想换地址只能删掉重建，这跟多数可以原地改动的字段不同，而且规划网段时必须确保不与公司内网和 VPN 地址重叠）。

节点上的操作系统既没有为这个地址创建任何网络接口，路由表里也查不到它的归属，ARP 缓存里更没有任何 MAC 绑定。它之所以能把 TCP 或 UDP 流量送进后端 Pod，纯粹是因为每台工作节点上的 `kube-proxy` 在内核防火墙规则里埋下了一条类似「凡是目的地址等于 `10.96.7.21` 且目的端口等于 `80` 的 TCP 报文，立刻原地 DNAT 改写成某只后端 Pod 的真实地址」的匹配规则。

而 `ping` 发送的是 ICMP 协议报文，根本命中不了只匹配 TCP/UDP 的转发条件，自然就会在路由判决处被内核安静地丢进黑洞。

也正是在这里，你必须立刻破除关于 `kube-proxy` 这个名字带来的最大误解。**自 Kubernetes v1.2 淘汰 `userspace` 模式后，`kube-proxy` 就不再站在数据路径上收发字节，而是节点上的规则编译器。**

它既不监听业务 Service 的端口，也不终结客户端的 TCP 连接，它的真实职责是通过 Informer 持续 Watch API Server 里的 `Service` 与 `EndpointSlice` 对象变化，然后在本地把它编译成内核能够直接执行的 `iptables` 规则链、`IPVS` 虚拟服务、`nftables` 集合映射表或者交由 CNI 插件写进 eBPF Map（唯一的端口监听例外，是后文要讲的 `healthCheckNodePort` 健康探测口）。

理解这一定位能帮你避开线上排障最常犯的错误：哪怕节点上的 `kube-proxy` Pod 因为 OOM 突然崩掉了，只要内核里已经写进去的转发规则还在，这台节点上所有存量和新建的已有 Service 访问照样畅通无阻；真正失效的只是「在它挂掉期间新创建或扩缩容变更的端点不再被同步下来」。而且从分层职责上看，Service 与 CNI 是垂直叠加的两个平面：`kube-proxy` 负责把目的地址从 `ClusterIP` 翻译成 `PodIP`，而接下来怎么把包送到那台宿主机上的 `PodIP` 依然全靠 Flannel、Calico 或 Cilium 兑现。

为了让你一次理清日常看到的五种 Service 形态究竟是怎样协作的，我把 `ClusterIP`、`NodePort`、`LoadBalancer`、`ExternalName` 与 `Headless` 的位置关系整理成了下面这张光谱流向图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    IN["集群内部 Pod 客户端"] -->|"解析服务名得 VIP"| CIP["ClusterIP<br/>(10.96.7.21:80)<br/>纯内核规则匹配"]
    IN -->|"Headless: clusterIP=None"| HL["不经过 kube-proxy<br/>DNS 直返全部后端 Pod IP"]
    IN -->|"ExternalName"| EN["不经过 kube-proxy<br/>DNS 返回外部域名 CNAME"]

    OUT["集群外部客户端"] -->|"访问节点固定端口"| NP["NodePort<br/>(任意节点 IP:30080)<br/>默认范围 30000-32767"]
    OUT -->|"访问云厂商公网入口"| LB["LoadBalancer<br/>云 LB 指向各节点 NodePort<br/>或直连 Pod IP"]

    LB --> NP --> CIP
    CIP -->|"节点内核数据面<br/>选后端并执行 DNAT"| POD["后端 Pod 集合<br/>10.244.1.7:8080 / 10.244.2.9:8080"]

    classDef client fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef entry fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef bypass fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef pod fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class IN,OUT client
    class CIP,NP,LB entry
    class HL,EN bypass
    class POD pod
```

图 1 五种 Service 形态的同心圆入口位置与数据面绕行分界

从上图中不难看出，`ClusterIP`、`NodePort` 和 `LoadBalancer` 并不是三套互不相关的实现，而是一组层层嵌套的同心圆：它们在抵达节点之后共享完全同一套四层数据面转发规则，差别仅仅在于谁把流量领进这扇门。

需要注意的是，`NodePort` 默认只开放 `30000–32767` 共 `2,768` 个端口（由 `kube-apiserver` 的 `--service-node-port-range` 决定），如果某个宿主进程恰好通过 `hostNetwork` 监听了同一个端口就会在节点侧引发时断时续的静默冲突（多网卡节点需用 `--nodeport-addresses` 收敛绑定网段）；而 `LoadBalancer` 由 `cloud-controller-manager` 按实例向云厂商申请外部负载均衡器，不仅有按实例计费的账单压力，默认后端也是指到节点 `NodePort` 多一跳且依赖各家私有注解（只有部分支持 IP 模式的云网关配合 VPC 路由才能直连 Pod IP）。至于 `ExternalName` 只在 DNS 层返回 `CNAME` 别名、`Headless`（`clusterIP: None`）则彻底退出 `kube-proxy` 的转发视界，由客户端拿着全部 Pod IP 自行挑选连接，这两者根本不进节点数据面——顺带一提，使用 `ExternalName` 对接外部 HTTPS 服务时最常撞上一个意想不到的报错：因为整个过程只发生在 DNS 解析层而非七层反向代理，客户端发出去的 HTTP `Host` 请求头与 TLS SNI 依然写着内部服务名而非对端外网域名，一旦对端网关启用了严格域名校验或 SNI 证书匹配，握手会当场被拒。

## EndpointSlice：用百级分片与拓扑感知终结推送风暴

清楚了 `kube-proxy` 是把 Service 声明编译成内核规则的翻译器之后，我们立刻把镜头推向它的上游输入原料——究竟是谁告诉全集群上千个节点「当前哪些 Pod 活着并且可以接流量」的？

在早期的 Kubernetes 架构里，这份后端地址清单全靠一个名叫 `Endpoints` 的单一 API 对象来承载。每当你创建一个带 `selector` 的 Service，`kube-controller-manager` 里的 Endpoints 控制器就会同时 Watch 这个 Service 与集群里的 Pod，把所有标签匹配且通过了 `readinessProbe` 就绪检查的 Pod IP 和端口一股脑儿全塞进那一个同名 `Endpoints` 对象里。

当集群只有几十个节点、每个服务只有三五个副本时，这套模型显得极其直观；可一旦集群迈向数千个节点、单服务背后站着几千个后端 Pod 时，单一 `Endpoints` 对象立刻引爆了一场可怕的控制面序列化雪崩。

不妨直接算一笔清晰的工程账：假设一个名为 `ordersvc` 的核心服务挂着 `5,000` 个 Pod 后端，运行在 `1,000` 台节点的集群里。这 `5,000` 个 IP、目标端口、所在节点名和目标引用（`targetRef`）全挤在同一个 `Endpoints` 对象里，整份对象的序列化体积轻松膨胀到 `600 KB` 乃至上 `MB`。现在假设业务高峰期触发一次滚动发布，每秒有 `50` 个 Pod 的就绪状态发生翻转。

这个看似微小的翻动会同时引发三重雪崩效应：每一次单个 Pod 就绪状态的翻动，控制器都要把整份 `600 KB` 的 `Endpoints` 对象重新全量写回 `etcd`，逼近 `etcd` 默认 `1.5 MB` 的单键值大小硬上限（早期大对象甚至直接写入失败或者把尾部地址静默截断）；更致命的是，API Server 必须把这整份 `600 KB` 的全量对象同时推送给全集群 Watch 它的 `1,000` 台 `kube-proxy`、所有的 CoreDNS 实例、Ingress Controller 以及服务网格控制面——每秒 `50` 次 × `600 KB` × `1,000` 节点，仅仅为了这一个服务的变更，API Server 每秒钟就要往外吐出高达 `30 GB` 级别的全量 JSON 序列化风暴，每一台节点的 `kube-proxy` 还要在本地把这几百 KB 文本反复反序列化再全量比对一遍。

而且所有并发更新全挤在同一个 `etcd` 键上，根据我们在 [[云原生/Kubernetes核心原理与架构/07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache|状态存储与乐观并发]] 讨论过的乐观并发控制机制，密集的状态修改还会诱发大量 `409 Conflict` 写冲突和重试放大。

为了彻底治好这个「变更粒度与传输粒度严重错配」的大对象病，Kubernetes 在 v1.17 引入、并从 v1.21 起正式将默认消费对象升级为 `EndpointSlice`（`discovery.k8s.io/v1`）。

**`EndpointSlice` 把原来绑死在一个大对象里的后端按每片最多 100 个端点横向分片，把单点变更的传播半径压缩了两个数量级。**

我们可以看一段真实集群里由 `EndpointSlice` 控制器生成出来的 YAML 片段，里面藏着远比「分片」丰富得多的现代流量治理元数据：

```yaml
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: ordersvc-k9x2p
  namespace: order
  labels:
    kubernetes.io/service-name: ordersvc
    endpointslice.kubernetes.io/managed-by: endpointslice-controller.k8s.io
addressType: IPv4
ports:
- name: http
  protocol: TCP
  port: 8080
endpoints:
- addresses: ["10.244.1.7"]
  conditions:
    ready: true
    serving: true
    terminating: false
  nodeName: node-1
  zone: cn-east-1a
  hints:
    forZones:
    - name: cn-east-1a
```

同时我们在日常排障里执行 `kubectl get endpointslice` 时，一眼就能核对出整个服务的分片、地址族和可用端点数：

```bash
$ kubectl get endpointslice -n order -l kubernetes.io/service-name=ordersvc
NAME             ADDRESSTYPE   PORTS   ENDPOINTS                        AGE
ordersvc-k9x2p   IPv4          8080    10.244.1.7,10.244.2.9,10.244.3.4 14d
```

读懂上面这份 `EndpointSlice` 配置与输出时，有三组关键字段决定了现代 Kubernetes 服务发现的精细行为：

第一组是切片回链与地址族标签：`kubernetes.io/service-name: ordersvc` 把属于同一个 Service 的几十张切片精准串联在一起，而且控制器在拆分切片时还会刻意按节点和可用区聚拢尽量平衡每片大小（这就导致 Pod 密度越高的节点所在切片更新也更集中，因此在高并发集群里常会打开 `--endpointslice-updates-batching-period` 把短时间内的多次切片变更加以合并）；独立字段 `addressType` 则让同一个 Service 能够干净地同时挂上 `IPv4` 与 `IPv6` 两组切片以支持双栈网络。

第二组是 `endpoints[].conditions` 里的三态生命周期标志：早年只有一个非黑即白的「就绪与否」，导致 Pod 在滚动更新刚进入 `Terminating` 时既不敢立刻断掉老连接又怕被塞进新流量；如今拆成了 `ready`、`serving` 与 `terminating` 三个正交状态。当一个 Pod 收到删除请求进入终止窗口时，控制面第一时间把它的 `ready` 置为 `false` 而 `terminating` 置为 `true`，同时继续保持 `serving: true`，这样上层普通负载均衡不再往它身上派发新连接，而需要优雅排空或接管在途请求的代理却能清晰识别出它「虽在退场但仍可服务既有请求」。

把这三个布尔值拼成四组运行状态，你就能看透优雅摘流在控制面与数据面之间的精确交接逻辑：正常服务的 Pod 处于 `ready: true, serving: true, terminating: false`；运行期就绪探针失败的实例会跌成 `ready: false, serving: false, terminating: false`；进入删除宽限期、但进程尚未停止监听且探针依然通过的实例处于 `ready: false, serving: true, terminating: true`；而到了宽限期后半段探针也转败时，才彻底收敛成 `ready: false, serving: false, terminating: true`。

在标准 `Cluster` 流量策略下，`kube-proxy` 只把 `ready: true` 的后端放进 `KUBE-SVC-*` 链表或 IPVS 权重表，确保 `Terminating` 瞬间立刻切断新流量的分配，而已经建好的存量连接依靠内核 `conntrack` 既有表项继续把剩余包送到老 Pod 完成收尾。到了 `externalTrafficPolicy: Local` 或 `internalTrafficPolicy: Local` 场景下，KEP-1669（v1.28 起正式稳定）进一步激活了 `serving` 与 `terminating` 的过渡期保底机制：只要本节点上还剩哪怕一个 `ready: true` 的本地副本，`kube-proxy` 就绝不把新流量送往退场中的 Pod；可一旦本节点最后一个健康副本也转入 `Terminating`，而外部云 LB 往往还要等 `healthCheckNodePort` 连续几次探测失败（耗时十几秒）才会真正把这台节点摘出转发表，此时如果直接清空规则就会制造十几秒的硬丢包黑洞。因此，`kube-proxy` 在发现本节点 `ready` 端点数归零时，会自动回退挑选满足 `terminating: true` 且 `serving: true` 的本地副本继续承接这段摘除窗口里的在途连接，直到该 Pod 连 `serving` 也转为 `false` 或彻底销毁才撤下转发规则。

第三组则是多可用区生产集群里能直接省下巨额跨区带宽账单的 Topology Aware Routing（拓扑感知路由）——即配置里的 `zone` 和 `hints.forZones` 字段。

当你给 Service 加上 `service.kubernetes.io/topology-mode: Auto` 注解（v1.27 起取代旧版 `topology-aware-hints: auto`），或者在 v1.31+ 现代版本里直接在 Service Spec 声明 `trafficDistribution: PreferClose`（以及后续细分的 `PreferSameZone` / `PreferSameNode` 语义）时，EndpointSlice 控制器会结合各个可用区里的节点 CPU 核数比例与健康 Pod 分布，给同一片里的后端贴上 `hints.forZones: [{name: "cn-east-1a"}]` 提示。下游的 `kube-proxy` 在编译本节点转发规则时，只要看到当前节点也在 `cn-east-1a`，就会优先挑出带有本可用区提示的后端放进转发表，把流量死死留在本机房、本可用区内部。

不过，这里必须交代清楚拓扑感知路由的一条重要安全护栏：拓扑提示遵循的是「负载均衡优先、拓扑就近尽力而为」的原则。EndpointSlice 控制器会持续对比各个可用区的节点可分配 CPU 核数占比与该区健康端点数量的占比，只要发现某一可用区扛着 `40%` 节点算力却只调度了 `10%` 后端 Pod、可能因为强行锁死本区转发而让单个副本承受数倍超额过载，或者发现哪怕只有一个可用区当前健康端点数归零，控制器就会毫不犹豫地触发保护性回退，主动清空整组 `hints.forZones` 字段让流量重新在全集群均匀打散，确保不因追求省跨区费用而引爆局部雪崩（而在 v1.31+ 引进 `trafficDistribution: PreferClose` 之后，节点侧对同一可用区提示的消费变得更加显式可预期）。

下面这张图串起了从用户提交 Service 声明、Pod 就绪状态变化到 `EndpointSlice` 分片下发，再到各节点 `kube-proxy` 同步规则之间的完整异步传播过程。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant API as "kube-apiserver / etcd"
    participant ESC as "EndpointSlice 控制器"
    participant KP as "各节点 kube-proxy"
    participant KNL as "节点内核规则集 / Map"
    participant POD as "滚动更新中的 Pod"

    POD->>API: "1. readinessProbe 失败或进入 Terminating"
    API-->>ESC: "Watch 推送 Pod 状态变更事件"
    ESC->>API: "2. 仅更新所属那 1 片 EndpointSlice<br/>(ready=false, terminating=true)"
    API-->>KP: "3. List-Watch 增量推送该切片给全集群节点"
    Note over POD,KP: "异步传播窗口：新规则尚未写入内核<br/>此时若应用直接关闭监听，新连接会撞上 Connection Refused"
    KP->>KNL: "4. 攒批后重新渲染 / 增量移除旧 Pod 后端"
```

图 2 EndpointSlice 分片增量同步与节点规则刷新的异步传播竞态窗口

从上图中不难看出为什么线上滚动更新时经常出现「`kubectl get pods` 明明看到旧 Pod 还没死、监控却冒出零星几秒钟连接被拒或重置」：从 `EndpointSlice` 把 `ready` 改成 `false`，到几百台节点的 `kube-proxy` 各自收到 Watch、熬过本地节流参数（如默认 1 秒的 `--iptables-min-sync-period` 与默认 30 秒的兜底全量同步 `--iptables-sync-period`）、把新规则写进内核之间，永远存在几百毫秒到数秒的物理延迟窗口；这正是我们在业务容器里配置 `preStop: { exec: { command: ["sleep", "5"] } }` 让进程收到 `SIGTERM` 后先扛过摘流延迟窗口再停监听的底层依据。

## 从 userspace 到 iptables 与 IPVS：kube-proxy 的三代内核账本

拿到了全集群分片同步下来的 `Service` 和 `EndpointSlice` 原料之后，各节点上的 `kube-proxy` 究竟在内核里写下了怎样的东西，才让发往 `10.96.7.21:80` 的数据包神不知鬼不觉地落到某个具体 Pod 身上的呢？

要吃透这件事，我们需要沿着 `kube-proxy` 的历史足迹，依次剥开它前三代数据面的演进账本。

第一代是早就被丢进历史博物馆的 `userspace` 模式（Kubernetes v1.0–v1.1 默认，现已彻底移除）。在那个洪荒年代，`kube-proxy` 是名副其实的「用户态代理」：数据包进到节点后先被 `iptables` 重定向到 `kube-proxy` 进程自己监听的某个随机端口，再由这个 Go 进程读进用户态缓冲区、挑一个后端 Pod IP，接着由 `kube-proxy` 自己向后端 Pod 发起第二条 TCP 连接转发出去。每传一个字节都要反复穿越内核态与用户态、维护两套 socket 缓冲区，并发一高 CPU 和内存直接起飞，于是社区仅仅过了两个小版本就痛定思痛，确立了「把代理本身彻底踢出数据路径、让转发热路径留在内核」的铁律。

于是就诞生了统治 Kubernetes 长达近十年的第二代数据面——`iptables` 模式。

在 `iptables` 模式下，`kube-proxy` 把每一次请求拦截拆成了挂载在内核 `nat` 表 `PREROUTING`（接收来自本机 Pod 和外部网络的数据包）与 `OUTPUT`（截获宿主机本机进程发出的请求）两条钩子上的三级链式跳转结构。

我们可以直接登录一台跑着 `iptables` 模式集群的工作节点，用一条命令把 `ordersvc`（ClusterIP `10.96.7.21:80` 对应三个后端 Pod）在内核里生成的真实规则完整抠出来：

```bash
[root@node1 ~]# iptables-save -t nat | grep -E "10.96.7.21|KUBE-SVC-ORD|KUBE-SEP-P"
-A KUBE-SERVICES -d 10.96.7.21/32 -p tcp -m comment --comment "order/ordersvc:http cluster IP" -m tcp --dport 80 -j KUBE-SVC-ORD7X9K2M
-A KUBE-SVC-ORD7X9K2M -m comment --comment "order/ordersvc:http" -m statistic --mode random --probability 0.33333333349 -j KUBE-SEP-P1AAAAA
-A KUBE-SVC-ORD7X9K2M -m comment --comment "order/ordersvc:http" -m statistic --mode random --probability 0.50000000000 -j KUBE-SEP-P2BBBBB
-A KUBE-SVC-ORD7X9K2M -m comment --comment "order/ordersvc:http" -j KUBE-SEP-P3CCCCC
-A KUBE-SEP-P1AAAAA -s 10.244.1.7/32 -m comment --comment "order/ordersvc:http" -j KUBE-MARK-MASQ
-A KUBE-SEP-P1AAAAA -p tcp -m comment --comment "order/ordersvc:http" -m tcp -j DNAT --to-destination 10.244.1.7:8080
```

盯着上面这六行规则，你一眼就能看透 `iptables` 模式运转的全部机关：

第一层 `KUBE-SERVICES` 链是全局入口索引，它按目的地址 `-d 10.96.7.21/32` 和目标端口 `--dport 80` 把包导流进专属于该服务的二级链 `KUBE-SVC-ORD7X9K2M`（链后缀哈希在全集群确定一致，方便跨节点对比）。

第二层 `KUBE-SVC-*` 链负责等概率选后端。由于 `iptables` 本身没有负载均衡模块，工程师借用了 `statistic` 随机概率模块构造出了一条条件概率递减链：面对 `3` 个后端时，第一条设置命中概率 `0.3333...`（`1/3`）；如果没命中继续往下走，剩下的流量占 `2/3`，于是第二条设置命中概率 `0.5`（`2/3 × 1/2 = 1/3`）；最后一条不写概率直接兜底吃下剩下的 `1/3`。要是有 `N` 个后端，第 `i` 条的局部概率必须严格写成 `1 / (N - i + 1)`。

第三层 `KUBE-SEP-*` 链则是最终的动刀点：第一行先检查是不是「源 IP 恰好也是自己」（即 Pod 通过 Service 反向访问自己时被挑中自己的 Hairpin 发卡弯自环场景），如果是就打上 `KUBE-MARK-MASQ` 标记以便后续在 `POSTROUTING` 链补做一次 SNAT——否则回程包发现源目的都在自己网卡内就直接走本地回环绕过了宿主机网桥与 `conntrack`，客户端收到源 IP 为后端 Pod 而不是 ClusterIP 的包会当场回复 `RST` 掐断连接（部分老旧网桥插件不支持发卡弯时不得不退而开启全局 `--masquerade-all`，代价是后端全员丢失客户端 Pod IP）；紧接着第二行执行核心指令 `-j DNAT --to-destination 10.244.1.7:8080`，直接把包头的目的 IP 和端口换成真后端 Pod 的地址。

那么问题来了：去程包的头被改成了 `10.244.1.7:8080`，等到 `Node 2` 上的后端 Pod 处理完业务把 `SYN-ACK` 回程包直接发回 `10.244.1.2`（客户端 Pod）时，为什么回包的源 IP 能变回 `10.96.7.21:80`，而客户端不会因为收到一个陌生 IP 的回复而当场发送 `RST` 断开连接呢？

答案就躺在 Linux 内核连接跟踪账本 `conntrack`（`nf_conntrack`）里。

下面这张时序图完整还原了首包去程查链建账、后续报文直通以及跨节点回程在客户端节点上逆向还原的全过程：

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant C as "客户端 Pod A<br/>(Node 1: 10.244.1.2:53210)"
    participant N1 as "Node 1 内核 Netfilter<br/>(PREROUTING + conntrack)"
    participant N2 as "Node 2 CNI 路由与转交"
    participant S as "后端 Pod B<br/>(Node 2: 10.244.2.9:8080)"

    C->>N1: "1. 发送 SYN 首包<br/>src=10.244.1.2:53210 dst=10.96.7.21:80"
    Note over N1: "2. 查 conntrack 未命中，顺序过 KUBE-SERVICES 链<br/>在 KUBE-SEP 执行 DNAT -> 10.244.2.9:8080<br/>同时将双向映射写进 nf_conntrack 账本"
    N1->>N2: "3. 路由判决送往 Node 2 (dst 已变为 10.244.2.9)"
    N2->>S: "4. 交付 Pod B (Pod B 看到源地址仍为 10.244.1.2)"
    S-->>N2: "5. 回发 SYN-ACK<br/>src=10.244.2.9:8080 dst=10.244.1.2:53210"
    N2-->>N1: "6. 路由回到客户端所在 Node 1"
    Note over N1: "7. 在 PREROUTING 命中 conntrack 账本<br/>自动执行反向 NAT，将源还原为 10.96.7.21:80"
    N1-->>C: "8. Pod A 收到看似来自 ClusterIP 的响应"
```

图 3 iptables 模式下首包 DNAT、conntrack 建账与客户端节点回程还原时序

如上图所示，用 `conntrack -L -p tcp --dport 8080` 在 `Node 1` 上拉出这笔流水，能把去程和回程双方向映射看得清清楚楚：

```bash
[root@node1 ~]# conntrack -L -p tcp --dport 8080
tcp      6 431997 ESTABLISHED src=10.244.1.2 dst=10.96.7.21 sport=53210 dport=80 src=10.244.2.9 dst=10.244.1.2 sport=8080 dport=53210 [ASSURED] mark=0 use=1
```

读懂这行输出就能把握整个四层均衡的本质：前面一组四元组是「客户端眼里的连接」，后面一组四元组是「物理网络上实际跑的连接」。**因此，无论是 `iptables` 还是后面的 `IPVS`，Kubernetes Service 的负载均衡粒度永远是连接级别而非请求级别。** 概率跳转的骰子只在新建一条 TCP 连接的第一个 `SYN` 包时掷一次；一旦 `conntrack` 把这笔账记死，这条连接接下来跑一百万个 HTTP/1.1 Keep-Alive 或 gRPC HTTP/2 多路复用请求，都会毫不动摇地全部砸在同一个后端 Pod 上，哪怕你中途把副本数扩到一百个，老连接也丝毫不会分流过去（直到客户端重建连接或者引入七层代理）。

随着集群迈向千级节点和数万个 Service，这套统治多年的 `iptables` 模式暴露出了两宗绕不过去的结构性困局：

第一宗困局是链表顺序匹配的 `O(N)` 建连开销与全量重编译风暴。每一个 Service 和 Endpoint 都要往规则表里塞进好几条规则，一个拥有 `10,000` 个 Service 的集群很容易堆出五六万条以上规则；这不仅让每个新连接首包平均都要顺序扫描几千条 `KUBE-SERVICES` 规则，更可怕的是前面那个条件概率链决定了规则彼此顺序强耦合——哪怕只有一个 Pod 上下线，整条概率链都必须全部重算，然后用 `iptables-restore` 拿下一把叫 `xtables` 的内核全局互斥大锁把几万行整表一次性原子替换掉。规则一多，单次提交动辄卡顿数百毫秒甚至数秒，不仅直接拉宽了服务滚动更新时的规则同步黑洞窗口，还会把同一台节点上也急着改防火墙规则的 CNI 插件和监控组件统统阻塞在锁队列外面。

第二宗困局是隐藏在内核内存里的 `nf_conntrack` 容量炸弹与 UDP 死条目黑洞。默认情况下 `kube-proxy` 会按 `--conntrack-max-per-core`（`32,768`）乘以 CPU 核数（并与 `--conntrack-min` `131,072` 取大值）写进系统 `sysctl`（排查时留意一个常见冲突：如果宿主机同时配了安全基线服务 `systemd-sysctl` 修改同一个键，重启后两边会互相覆盖导致参数回退），每条条目大约占掉三百字节内核内存；更危险的是 `nf_conntrack_tcp_timeout_established` 默认高达 `24` 小时（`432,000` 秒级量级），大量异常断开未经历四次挥手的僵尸 TCP 流会长时间赖在表里，高并发节点上一旦表项打满，内核日志就开始刷 `nf_conntrack: table full, dropping packet`，表现出极富欺骗性的症状：**所有已经建好的长连接一切正常，唯独新建立的短连接间歇性超时丢包。**

与此同时，无连接状态的 UDP 服务（尤其是 DNS、StatsD 指标上报、NTP 与音视频流）在后端 Pod 重建或缩容后，还会引爆一类比表满更隐蔽的陈旧表项黑洞。TCP 在后端挂掉时会收到对端内核回发的 `RST` 或因套接字关闭更换新的源端口，而不少 UDP 客户端会在启动时调用一次 `connect()` 长期复用同一个固定源端口发包，这就让后续成百上千次请求的五元组 `(ClientIP, ClientPort, ClusterIP, ServicePort, UDP)` 永远一模一样。

顺着内核 `nf_conntrack` 状态机往下追，你会发现为什么一次秒级 Pod 重建能演变成永久黑洞：刚发出的 UDP 首包在未见回包前处于 `UNREPLIED` 状态，默认超时只有 `30` 秒（`nf_conntrack_udp_timeout`）；只要老 Pod 回过哪怕一个字节，条目就会升级为 `[ASSURED]` 流状态，超时立刻拉长到 `120` 或 `180` 秒（`nf_conntrack_udp_timeout_stream`）。更糟糕的是，客户端每间隔几秒往同一端口发一次心跳或业务包，包一进入 `PREROUTING` 就命中这条旧表项并顺手把倒计时重新刷新回 `180` 秒，压根走不到负责新建连接的 `nat` 链，哪怕 `kube-proxy` 早把死 Pod 的 `KUBE-SEP-*` 链删得干干净净，内核照样把源源不断的 UDP 报文精准送进已经销毁的旧 Pod IP。

为了切断这条无限续命链条，`kube-proxy` 在每次同步 `EndpointSlice` 时都会对 UDP 协议（及 SCTP）后端做前后快照比对，一旦发现某只旧 Pod 从服务就绪集合里移除或整个 Service 被删，就会直接调用内核 Netlink `NFNL_SUBSYS_CTNETLINK`（`IPCTNL_MSG_CT_DELETE`）清理陈旧映射。需要注意的是，这笔清理调用必须同时卡死双方向精准过滤条件，绝对不能按单个 IP 一刀切：对于 `ClusterIP` 流量，过滤器会同时限定协议为 `UDP`、原始方向（`ORIGINAL`）目的地址为 `ServiceIP:Port`、且应答方向（`REPLY`）源地址为已下线旧副本的 `PodIP:TargetPort`；对于 `NodePort` 流量，则匹配原始目的端口为 `NodePort` 且应答源地址为旧 `PodIP`。这样既能精准抹掉卡死在 VIP 上的旧映射，又不会误伤直连同一 IP 的其他非 NAT 通信或同一服务里仍在服役的存活副本。

不过，`kube-proxy` 的主动清表也有三条工程边界在排查时必须心中有数：第一，在 `IPVS` 模式下，`ip_vs` 自身另有一张默认 UDP 超时高达 `300` 秒的连接调度表，如果内核忘了配置 `net.ipv4.vs.expire_nodest_conn=1`，即便清了 `conntrack`，IPVS 照样会把包扔给已删后端直到五分钟超时；第二，如果某台节点的 `kube-proxy` 恰好在端点下线那一刻崩溃重启、或者缺少 `CAP_NET_ADMIN` 权限，就会永久错过那轮快照差分事件留下死条目；第三，当高并发节点的 `conntrack` 表项高达几十万条、又遇上大型 UDP 服务批量缩容几百个副本时，Netlink 按过滤条件全表转储扫桶会带来显著的 CPU 飙升与内核自旋锁争用，而且运行在集群外部、没有部署 `kube-proxy` 的客户端宿主机网关同样不会触发自动清表。

为了解决 `iptables` 链表线性扫描和全表锁阻塞的死结，Kubernetes 在 v1.8 引入 Alpha、v1.11 正式 GA 了第三代数据面——`IPVS` 模式（IP Virtual Server，脱胎自章文嵩在 1998 年发起并合入 Linux 内核主线的 LVS 四层负载均衡引擎）。

切换到 `IPVS` 模式后，`kube-proxy` 不再在 `nat` 表里拼那条长长的 `KUBE-SERVICES` 链表，而是直接在节点内核的 LVS 子系统里建起一张基于哈希表的虚拟服务映射表，同时在节点上创建出一张名叫 `kube-ipvs0` 的 `dummy` 哑网卡，把全集群所有的 `ClusterIP` 以 `/32` 掩码统统挂到这张网卡上：

```bash
[root@node1 ~]# ip addr show dev kube-ipvs0 | head -n 6
5: kube-ipvs0: <BROADCAST,NOARP> mtu 1500 qdisc noop state DOWN group default
    inet 10.96.0.1/32 scope global kube-ipvs0
    inet 10.96.7.21/32 scope global kube-ipvs0

[root@node1 ~]# ipvsadm -Ln -t 10.96.7.21:80
Prot LocalAddress:Port Scheduler Flags
  -> RemoteAddress:Port           Forward Weight ActiveConn InActConn
TCP  10.96.7.21:80 wlc
  -> 10.244.1.7:8080              Masq    1      12         3
  -> 10.244.2.9:8080              Masq    1      14         1
```

仔细核对上面这两段输出里藏着的内核机制：之所以非得建一张 `kube-ipvs0` 虚拟网卡把所有 `ClusterIP` 全绑上去，是因为 LVS 的钩子挂在 `LOCAL_IN` 路径上——只有内核觉得这个目的 IP 属于本机本地地址，数据包才不会被路由模块丢走，而是乖乖走进 `INPUT` 方向交给 IPVS 接管（同时也就强迫节点必须在 `kube-proxy` 里打开 `ipvs.strictARP: true`，把 `arp_ignore` 设为 `1`、`arp_announce` 设为 `2`，防止同一集群成百台机器争抢同一个 VIP 的 ARP 应答引发交换机 MAC 表翻动的 ARP flux 故障）。

借助哈希表结构，`IPVS` 不仅把一万个 Service 的查找延迟从 `O(N)` 压成了恒定的 `O(1)`，还支持按单个虚拟服务调用 Netlink 增量增删 Real Server 后端而彻底免除了整表重编译（注意把 `--ipvs-min-sync-period` 设为非零值以防高频变更导致过度比对 CPU 抖动），并把调度算法从死板的概率随机扩充到了轮询 `rr`、最小连接 `lc`、加权最小连接 `wlc`、源地址哈希 `sh`、最短预期延迟 `sed` 乃至一致性哈希 `mh` 等多种策略。

同样值得横向拆开对比的，是生产集群里经常打开的会话亲和配置 `sessionAffinity: ClientIP`（默认粘滞窗口 `timeoutSeconds` 为 `10800` 秒即三小时）在两代数据面上的截然不同的内核代价。在 `iptables` 模式下，`kube-proxy` 会依赖内核 `xt_recent` 模块，在 `KUBE-SVC-*` 概率跳转链的前面为每个后端塞一条 `--rcheck` 命中规则，并在 `KUBE-SEP-*` 链末尾补一条 `--set` 刷新记录：

```bash
-A KUBE-SVC-ORD7X9K2M -m recent --name KUBE-SEP-P1AAAAA --rcheck --seconds 10800 --reap -j KUBE-SEP-P1AAAAA
-A KUBE-SEP-P1AAAAA -p tcp -m recent --name KUBE-SEP-P1AAAAA --set -j DNAT --to-destination 10.244.1.7:8080
```

盯着上面这两条规则，其实里面藏着一道很容易撞上的内核容量天花板：`xt_recent` 模块在多数 Linux 发行版里默认的单列表上限 `ip_list_tot` 只有 `100` 个源 IP（且每次 `--reap` 都要加自旋锁清理过期时间戳），一旦某个后端 Pod 在三小时内接入超过 `100` 个不同客户端 IP，早期客户端就会被 LRU 静默挤出列表而突然失去会话粘性。

而到了 `IPVS` 模式下，`kube-proxy` 不使用 `xt_recent`，而是直接在虚拟服务上启用持久化标志（对应 `ipvsadm -p 10800`，内核标志 `IP_VS_SVC_F_PERSISTENT`）。当某个客户端首次连向该 VIP 时，IPVS 会在全局 `ip_vs_conn` 哈希表里额外建出一条不限制端口的「持久化模板（`IP_VS_CONN_F_TEMPLATE`）」，以 `(ClientIP, ClusterIP, port=0)` 为键锁死到选中的 Real Server 上，后续只要三小时内同一源 IP 再发新连接就直接继承同一后端并刷新计时。这种做法虽然消除了 `100` 个 IP 的数量墙，却带来了显著的内存与负载倾斜代价：首先，百万级独立公网或移动终端源 IP 会在内核 `slab` 分配器里长期钉死大量模板结构体直到超时淘汰，持续消耗不可换出的内核内存；其次，遇到企业出口 NAT 时成千上万名用户的连接会被彻底焊死在同一只 Pod 上，后续扩容十倍新副本也无法分流旧源 IP；更隐蔽的是在内核默认参数 `net.ipv4.vs.expire_quiescent_template=0` 下，哪怕某个后端 Pod 因探针失败变成静默态（权重降零），只要模板还在有效期内，IPVS 依然会继续把粘滞客户端的新建连接送进这台不可用后端里（而现代 `nftables` 后端则直接在内核用自带超时的动态 `nft set` 存放源 IP 判决映射，既打破了 `xt_recent` 的百条上限，也无需承担额外 `ip_vs_conn` 模板的长期包袱）。

不过，很多工程师至今对 `IPVS` 模式存有一个天大的误解，以为「切了 IPVS 就能彻底告别 `iptables` 和 `conntrack`」。

真相绝非如此：仔细看上面 `ipvsadm` 输出里的 `Forward` 那一列，写着清清楚楚的 `Masq`（即 NAT 伪装转发模式；kube-proxy 故意不选要求修改后端主机网关或网卡的 LVS DR/TUN 模式，所以包转发跳数跟 `iptables` 完全一致，只是选后端更快）。**IPVS 只负责选出后端 Pod，既不管 `NodePort` 跨节点 `MASQUERADE` 也不管过滤，仍绕不开 `iptables` 与 `conntrack` 负担。** 打开工作节点的 `iptables-save` 你依然能看到一堆由 IPVS 模式自动托管的 `ipset` 集合（例如兜底集群地址的 `KUBE-CLUSTER-IP`、兜底节点端口的 `KUBE-NODE-PORT-TCP` 与 `KUBE-LOAD-BALANCER`）以及配合它们给数据包打上 `0x4000` 标记以触发 `MASQUERADE` 源地址改写的 `iptables` 规则；虽然剩余规则数已经被压到常数级，可一旦上万个 Service 地址全挂在 `kube-ipvs0` 上，连带节点上普通的 `ip addr` 遍历和部分监控采集工具都会明显变慢，同时它强绑定的 `ip_vs` 系列内核模块（老节点漏加载直接启动报错）和日益沉重的维护状态，也促使 Kubernetes 社区近年来开始寻找更轻、更原生的继任者。

## 现代数据面演进：K8s nftables 后端与 Cilium Socket-level eBPF LB

带着 `iptables` 的全表重建僵局和 `IPVS` 无法摆脱 `iptables` 杂交包袱的现实难题，Kubernetes 社区与云原生网络生态在最近几年里沿着两条截然不同的路线完成了第四代数据面进化：一条是在 Kubernetes 上游核心稳步推进、全面接棒的 `nftables` 后端，另一条则是以 Cilium 为代表的 Socket-level eBPF LB。

先看 Kubernetes 官方自身交出的答卷——KEP-3866 `nftables` 代理后端（Kubernetes v1.29 引入 Alpha、v1.31 升级为默认可用的 Beta 特性，并在 v1.33 起正式进入 GA 稳定阶段）。

很多人初听 `nftables` 时，会误以为它是像 IPVS 那样在内核里另起炉灶搞出来的全新负载均衡引擎；其实正好相反，`nftables` 本身就是 Linux 内核 Netfilter 团队为了取代服役了二十多年的旧版 `iptables` 框架而推出的正统继任者（早自 Linux 3.13 起就合入主线，现代 Ubuntu、Debian、RHEL 发行版底层的 `iptables` 命令实际上大多早已只是跑在 `nftables` 内核后端上的兼容翻译层）。

那么，以前用 `iptables` 会遇到线性扫描和全表阻塞，为什么换上原生的 `nftables` 后端就一下子彻底消除了这两大障碍呢？秘密全部落在内核级原生数据结构（Set 与 Verdict Map）和原子事务局部更新这两大设计跃迁上：

在旧的 `iptables` 时代，内核根本不理解「键值对字典」，`kube-proxy` 只能傻傻地生成五万条顺序 `if-else` 链表规则让数据包从头扫到尾；而在原生 `nftables` 后端里，`kube-proxy` 直接利用内核自带的哈希 `verdict map`（即 `vmap` 判决映射表）和内建 `numgen random` 伪随机数映射原语，把成千上万条线性的 `KUBE-SERVICES` 和概率链压缩成了下面这样紧凑的 `O(1)` 查表指令：

```text
table ip kube-proxy {
    map service-ips {
        type ipv4_addr . inet_proto . inet_service : verdict
        elements = {
            10.96.7.21 . tcp . 80 : goto service-ORD7X9K2M,
            10.96.0.10 . udp . 53 : goto service-KUBEDNS
        }
    }
    chain services {
        ip daddr . meta l4proto . th dport vmap @service-ips
    }
    chain service-ORD7X9K2M {
        numgen random mod 3 vmap { 0 : goto endpoint-P1A, 1 : goto endpoint-P2B, 2 : goto endpoint-P3C }
    }
}
```

盯紧上面的 `services` 与 `service-ORD7X9K2M` 两条核心映射：无论集群里建了 `100` 个还是 `20,000` 个 Service，挂载在 Netfilter `prerouting` 与 `output`（`priority -100`，相当于 `nat` 表原始卡位）钩子上的入口链里永远只有唯一一行匹配指令，数据包进来直接提取「目的 IP + 四层协议 + 目的端口」三元组在哈希表里做一次 `O(1)` 查表跳转；到了选后端时也不用像以前那样算条件递减概率，直接用 `numgen random mod 3` 配合 `vmap` 一步跳进端点链，需要做源地址伪装时同样只需给报文贴上标记由后置链按位执行 `masquerade` 即可。更痛快的是，更新规则时再也不必像 `iptables-restore` 那样每次连带整张表的几万条规则一起重刷，而是借助内核 `nfnetlink` 事务机制把变更元素打包成一次增量原子事务局部提交，既不抢 `xtables` 大锁也不必维护什么 `kube-ipvs0` 虚拟网卡，避免了千级服务下 `ip addr` 列举卡顿，一套原生框架就把 Service DNAT、NodePort 映射和 `MASQUERADE` 全包了（正因这种既保留 Netfilter 全部语义又毫无双系统包袱的优雅设计，Kubernetes SIG-Network 已在社区规划中明确以 `nftables` 作为后续核心演进标准，逐步收敛并计划淘汰历史包袱沉重的 IPVS 模式）。

而另一条更加激进、直接跳出 Netfilter 五个钩子圈子的演化路线，则是以 Cilium `kubeProxyReplacement` 为代表的 Socket-level eBPF 负载均衡。

前面我们已经明白，无论是 `iptables`、`IPVS` 还是 `nftables`，它们再怎么快，本质上都还是等应用进程把网络数据包从 Socket 吐进 IP 协议栈之后，才在网络层靠截获数据包、篡改目的地址、再塞进连接跟踪账本里兜圈子。

Cilium 工程师们于是反问了一句：既然源头 Pod 本身就跑在同一颗宿主机 Linux 内核上，当应用调用 `connect()` 发起连向 `10.96.7.21:80` 的那一毫秒，系统调用连数据包都还没组装出来，我干嘛不直接在 Socket 层把连接目的地址一步到位换成 `10.244.2.9:8080` 呢？

**Cilium Socket-level eBPF LB 把负载均衡从网络层的逐包 DNAT 提前到了 `connect()` 系统调用阶段，彻底绕开了 DNAT 与内核 `conntrack`。**

我把传统的 Netfilter `PREROUTING` 改包路径，与现代 `nftables` `vmap` 以及 Cilium `Socket-level eBPF LB` 的拦截时机画在了下面这张对照图里，让你把这四代演进的卡位差看得一清二楚：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["Pod 内业务进程调用 connect(10.96.7.21:80)"] --> SOCK{"1. Socket / cgroup 钩子<br/>(Cilium Socket-level LB)"}
    SOCK -->|"eBPF 直接改写 sockaddr<br/>查 cilium_lb4_services_v2 / backends_v3"| DIRECT["TCP 连接自始至终直连 10.244.2.9:8080<br/>零 DNAT，零内核 conntrack 记录"]
    SOCK -->|"传统路径：构造 IP 数据包发出"| VETH["穿过 veth 进入宿主机协议栈"]

    VETH --> TC["2. TC / XDP 钩子<br/>(Cilium 跨节点 / NodePort / DSR)"]
    TC -->|"非 eBPF 接管流量"| NF["3. Netfilter 钩子链<br/>(PREROUTING / OUTPUT)"]

    NF -->|"iptables 模式"| IPT["顺序遍历 KUBE-SERVICES 链 O(N)<br/>+ 整表 restore 持锁"]
    NF -->|"nftables 模式"| NFT["哈希 vmap O(1) 一次查找<br/>+ Netlink 原子局部事务更新"]
    NF -->|"IPVS 模式"| IPVS["kube-ipvs0 认领 + LOCAL_IN 哈希表<br/>+ 仍需 iptables/ipset 处理 SNAT"]

    DIRECT --> TGT["直达目标 Pod 10.244.2.9:8080"]
    IPT --> TGT
    NFT --> TGT
    IPVS --> TGT
    TC --> TGT

    classDef sock fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef hook fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef nf fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef old fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class APP,SOCK,DIRECT,TGT sock
    class TC,NF hook
    class NFT,IPVS nf
    class IPT old
```

图 4 四代 Service 数据面在 Socket、TC/XDP 与 Netfilter 层级的拦截卡位对照

从上图中不难看出 Cilium Socket-level eBPF LB 的架构革新之处：当业务进程调用 `connect()` 准备连向 ClusterIP 时，挂载在 `cgroup` 上的 eBPF 程序瞬间从内核哈希表 `cilium_lb4_services_v2` 和 `cilium_lb4_backends_v3` 里用 Maglev 一致性哈希（Maglev 通过预建定长查找表，在某个后端上下线重算时仅调整极小比例桶位，从而最大程度保留存量连接映射稳定性，避免全局洗牌）挑出后端 `10.244.2.9:8080`，然后直接在内核态就地替换掉 `sockaddr` 的目的地址与端口。

这带来的直接收益是震撼性的：在接下来的整个 TCP 握手、成千上万次收发包以及回程通信过程里，数据包在网络上跑的干脆就是 `Pod A -> Pod B` 的原生 IP 地址，`ClusterIP` 自始至终没有出现在任何物理网络帧头里——既不需要对每个数据包做逐包 DNAT，也不需要往内核 `nf_conntrack` 表里塞进任何 NAT 还原账本（连接关闭、收包还原也全免了），甚至同节点 Pod 互访还能直接借助 `sockops`/`SOCKHASH` 完成内核态 socket 零路径直投。而当面对来自集群外部的 NodePort 流量或无法在客户端 `connect()` 阶段拦截的跨主机入向请求时，Cilium 依然在网卡驱动层 XDP 与 TC 钩子上配套了借助自有 `cilium_ct4_global` Map 的快速路径，完美接管全场景 Service 转发。

不过工程世界向来没有只赚不赔的魔法，Socket-level LB 在提前把 `ClusterIP` 改写成 `PodIP` 之后，也会顺带改变两条日常可观测与治理假设：第一，既然发往 `veth` 的网络包从第一帧起就只写着后端 Pod IP，你在宿主机物理口或 veth 上敲 `tcpdump host 10.96.7.21` 几乎抓不到任何字节（只能改抓后端 Pod 网段并配合 `hubble observe`），而且依赖 `iptables` 匹配 ClusterIP 的老旧安全或流量镜像组件也会全部失效；第二，即使选用了高性能的 Socket-level eBPF LB，本质上它依然是在建连那一毫秒掷一次骰子，对于使用 HTTP/2 或 gRPC 多路复用的单条长连接，后端扩缩容后流量照样不会自动打散到新副本身上，请求级均衡最终仍需上层 Envoy 或服务网格接管。

> [!warning] 注意：开启 Cilium 替代 kube-proxy 时的双写冲突与工具链切换
> 在生产集群从 `kube-proxy` 往 Cilium `kubeProxyReplacement=true` 迁移时，切忌让两套组件同时接管同一批节点上的 ClusterIP：否则两边各自往 `iptables` 和 BPF Map 写规则，不仅同一条连接可能一半走内核 `nf_conntrack` 一半走 `cilium_ct4_global` 导致回包还原断链，还会引发 `hostPort` 抢占冲突。标准做法是先用节点池灰度迁移并显式停掉目标节点上的 `kube-proxy` 与清理遗留规则；此外，切换后在节点上执行 `iptables -t nat -L` 将是一片空白，排障必须改用 `cilium bpf lb list` 与 `hubble observe`，并且提前清查宿主机上是否还有依赖解析 `KUBE-*` 链的老旧监控或安全 Agent。

为了让你对四代数据面的核心差异一目了然，我把它们的架构特征、瓶颈拐点与运维代价汇总在下面这张表里：

| 对比维度 | `iptables` 模式 | `IPVS` 模式 | `nftables` 后端（v1.33+ GA） | Cilium eBPF LB |
| :--- | :--- | :--- | :--- | :--- |
| 核心数据结构 | Netfilter 顺序规则链表 | 内核 `ip_vs` 哈希表 + `kube-ipvs0` | 原生 `nft` 哈希 `vmap` 与集合 | `cilium_lb4_*` BPF Hash Map |
| 单连接查找复杂度 | `O(N)`（随 Service×Endpoint 膨胀） | `O(1)` 哈希查找 | `O(1)` 哈希 `vmap` 查找 | `O(1)` 哈希 / Maglev 一致性哈希 |
| 规则更新与锁模型 | `iptables-restore` 全表重建持大锁 | Netlink 增量调虚拟服务 + 少量 ipset | `nfnetlink` 原子增量事务更新 | `cilium-agent` 增量原子写 BPF Map |
| NAT 与 `conntrack` 依赖 | 强依赖 `nf_conntrack` 做 DNAT 还原 | 仍依赖 `nf_conntrack` 与 `iptables` 做 SNAT | 依赖 `nf_conntrack`，语义全兼容 | Socket LB 零 DNAT；TC/XDP 走自有 `ct4` Map |
| 适用场景与主要局限 | 千级 Service 内稳妥直观，超大规模遇瓶颈 | 适合万级服务存量过渡，内核依赖与地址多 | 现代 Linux 首选标准 `kube-proxy` 后端 | 超大规模低延迟集群，要求 Linux 5.4/5.10+ |

## externalTrafficPolicy 的生死取舍：源 IP 保留、负载倾斜与排查路径

讲完集群内部的 `ClusterIP` 数据面，我们把视线再往集群大门挪一步，直面所有暴露对外入口的 `NodePort` 与 `LoadBalancer` Service 上最常引发线上故障的一道配置开关：`spec.externalTrafficPolicy`。

这个字段只有两个取值：默认的 `Cluster`，以及为了保住客户端真实 IP 而设的 `Local`。但在真实生产环境里，选错或者误解这一个词的代价往往就是一边丢失全部风控审计能力，另一边直接制造局部流量黑洞甚至把某台节点上的业务 Pod 生生压垮。

我们先看默认模式 `externalTrafficPolicy: Cluster` 到底在数据包上动了什么手脚。

假设你的 `ordersvc` 有三个 Pod 分布在 `Node 2` 和 `Node 3` 上，而 `Node 1` 上一个 `ordersvc` 的 Pod 都没有。现在外部用户（公网 IP `203.0.113.55`）通过云负载均衡器访问到了 `Node 1:30080` 这个 `NodePort` 入口。

在 `Cluster` 策略下，`Node 1` 的转发候选池是全集群全部三个就绪 Pod，于是 `Node 1` 的规则选中了远在 `Node 2` 上的 `Pod B`（`10.244.2.9:8080`）。此时请想一想，如果 `Node 1` 只做一次 DNAT 把目的 IP 改成 `10.244.2.9` 就直接把包转发给 `Node 2`，会发生什么？

当 `Node 2` 上的 `Pod B` 收到包准备回发响应时，它会看到包头的源 IP 是外部客户端 `203.0.113.55`，于是 `Pod B` 回发的 `SYN-ACK` 包会直接顺着 `Node 2` 的默认路由走公网直飞回给 `203.0.113.55`，彻底绕开了当初做 DNAT 的 `Node 1`。而外部客户端在收到一个源地址为 `10.244.2.9`（甚至经出口 NAT 变成了 `Node 2` 公网地址）的陌生响应包后，会当场判定连接非法并回复 `RST` 掐断握手。

为了强迫回程包老老实实走原路回到 `Node 1` 以便 `Node 1` 的 `conntrack` 把源地址还原回 `Node 1:30080`，`Node 1` 不得不在报文跨节点离开自己之前的 `POSTROUTING` 链上额外补一刀 `MASQUERADE`（SNAT）——把源 IP 从客户端真实的 `203.0.113.55` 硬生生改写成 `Node 1` 自己的内网 IP `10.168.0.2`。

**`externalTrafficPolicy: Cluster` 用跨节点 `MASQUERADE` 换取全局高可用，却让后端看到的客户端源 IP 全部塌缩成入口节点 IP。**

这一步悄悄丢失源 IP 的做法，对于靠客户端 IP 做限流防刷、地域风控或者合规审计的业务来说几乎是致命的：成千上万个公网用户的请求在业务日志里全写着 `10.168.0.2`，一旦某个恶意爬虫触发了按 IP 限流阈值，整台节点转进来的所有正常用户都会被瞬间误杀。顺便提一句，同样的源 IP 陷阱也会反过来打翻 `sessionAffinity: ClientIP`——如果客户端原本就已经隔着公司出口 NAT 或移动网关，千万不要以为开了默认三小时的粘性就能保住会话，结果只会把整家公司几千个员工全部钉死到同一台后端 Pod 上。

于是，工程师们把目光投向了另一个选项——`externalTrafficPolicy: Local`。

切成 `Local` 后，每台节点上的 `kube-proxy` 在编译该 Service 的转发规则时，会把候选池严格裁剪成「仅保留调度在本节点本地的就绪 Pod」：因为目标 Pod 就在本节点内部，回包天生必经本机协议栈和 `conntrack` 还原，再也不需要做跨节点 `MASQUERADE`，客户端的真实源 IP `203.0.113.55` 原封不动地抵达了后端业务容器，同时顺便省掉了跨节点的第二跳网络延迟与跨可用区流量费。

下面这张对比图揭示了 `Local` 策略背后隐藏的「空节点黑洞」与「两层负载倾斜」陷阱：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    EXT["外部客户端 (203.0.113.55)"] --> LB["云厂商外部 LB<br/>按节点均分连接"]

    LB --> N1["Node 1 (0 个 ordersvc Pod)"]
    LB --> N2["Node 2 (1 个 ordersvc Pod)"]
    LB --> N3["Node 3 (3 个 ordersvc Pod)"]

    N1 -->|"Cluster: 允许跨节点"| XN["SNAT 源 IP 变为 10.168.0.2<br/>跨节点转发至 Node 2/3"]
    N1 -->|"Local: 本节点无端点"| DROP["无规则可转发，流量就地丢弃<br/>必须依赖 LB 探测 healthCheckNodePort 摘除 Node 1"]
    N2 -->|"Local: 均分到 1/2 节点流量"| S2["Node 2 单个 Pod 扛走 50% 总流量<br/>源 IP 保持 203.0.113.55"]
    N3 -->|"Local: 均分到 1/2 节点流量"| S3["Node 3 三个 Pod 各分约 16.7% 流量<br/>单 Pod 负载悬殊差 3 倍"]

    classDef client fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef node fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class EXT,LB client
    class N1,N2,N3,XN node
    class DROP err
    class S2,S3 ok
```

图 5 externalTrafficPolicy Cluster 与 Local 的源 IP、黑洞摘除与两层倾斜算术对照

顺着上面这张图里的数字算一笔简单的算术账，你就能立刻明白为什么很多团队盲目切完 `Local` 后集群反而崩得更快：

第一层风险是「空节点黑洞」。刚才假设 `Node 1` 上没有 Pod，如果外部云负载均衡器傻乎乎地去探测业务端口或者干脆配错了健康检查，把连接往 `Node 1:30080` 送，流量抵达 `Node 1` 后会就地撞墙丢弃。为了防止黑洞，开启 `Local` 时 Kubernetes 会专门分配一个 `spec.healthCheckNodePort` 端口，由 `kube-proxy` 亲自在上面挂 HTTP 服务汇报本地端点状态：

```yaml
apiVersion: v1
kind: Service
metadata:
  name: ordersvc-ext
  namespace: order
spec:
  type: LoadBalancer
  externalTrafficPolicy: Local
  healthCheckNodePort: 31234
  selector:
    app: ordersvc
  ports:
  - port: 80
    targetPort: 8080
    nodePort: 30080
```

配置好上面这段 YAML 后，云 LB 必须把健康探测指到 `31234` 端口，节点上有健康本地后端时它会返回 `200 OK` 与 `localEndpoints` 计数，一旦本地端点归零立刻变成 `503 Service Unavailable`，云 LB 据此把空节点摘掉（同时节点缩容或排水窗口内，`intervalSeconds × unhealthyThreshold` 这几十秒摘除延时仍会丢弃在途请求）。

第二层风险则是更加隐蔽的「两层负载不均倾斜」。即便云 LB 成功摘除了空的 `Node 1`，把流量 50% 对 50% 均分给了有后端的 `Node 2` 和 `Node 3`，但因为 `Node 2` 上只调度了 `1` 个 Pod 而 `Node 3` 上调度了 `3` 个 Pod，最终的结果是 `Node 2` 上的那一只孤零零的 Pod 要独自扛起全站 `50%` 的流量，而 `Node 3` 上的每只 Pod 却只分到了 `16.7%`——单实例压力直接拉开了 `3` 倍悬殊差距（如果再叠加长连接固化，局部直接被打到 OOM）。

因此，生产中采用 `externalTrafficPolicy: Local` 往往伴随着一条沉重的容量代价：要么后端本身是每台节点必有一个的 `DaemonSet`（例如 Ingress Controller 或网关代理，让它统一承接四层入口后再走内部七层透传 `X-Forwarded-For` 给后端普通 ClusterIP 服务），要么必须配合反亲和性约束保证后端均匀铺满所有参与入口分发的节点；在集群内部对应还有一个 `spec.internalTrafficPolicy: Local`（v1.26 起 GA），专门让本机监控或日志采集代理访问 Service 时死守本节点避免无谓跨机跳转，两者可正交组合（比如外网 `Cluster` 均分流量加上内网 `Local` 极致就近）。如果你跑在支持 Cilium eBPF 数据面的现代集群上，还可以开启 DSR（Direct Server Return，直接服务器返回）模式——入口节点借助 Geneve 或 IPIP 外层选项把客户端真实 IP 捎带给跨节点后端所在节点，让后端所在节点直接按真实源 IP 回包给外部客户端而不必折返入口节点，从而在原理上同时拿到「全局均衡」与「源 IP 保留 + 少一跳」。

把 `Cluster` 和 `Local` 两侧的工程取舍收束成一张速查表，供你架构评审时对照拍板：

| 评估维度 | `externalTrafficPolicy: Cluster`（默认） | `externalTrafficPolicy: Local` |
| :--- | :--- | :--- |
| 转发候选集合 | 全集群所有节点上的全部就绪端点 | 严格限定为当前入口节点本地的就绪端点 |
| 客户端真实源 IP | 跨节点转发时被 `MASQUERADE` 改写为入口节点 IP | 完整保留客户端原始源 IP（除非前端还有七层代理） |
| 跨节点网络跳数 | 可能跨节点多走一跳（且需入口节点承担 `conntrack`） | 零跨节点转发跳数 |
| 单 Pod 负载均匀度 | 按全局后端列表均分，各 Pod 压力基本一致 | 按节点入口量均分后再摊给本地 Pod，密度不均即倾斜 |
| 核心运维前提与风险 | 对接任意外部 LB 零门槛；仅按 IP 限流/审计会失真 | 外部 LB 必须探测 `healthCheckNodePort`，建议搭配 `DaemonSet` |

最后给你留下一条在凌晨三点排障时最好用的 Service 断流隔离动作链，顺序严格按照「证据离问题最近、操作成本最低」排列，千万不要一上来就在节点上抓包瞎猜：

```bash
# 1. 先核对控制面后端清单：是否有 ready: true 端点？端口是否与容器端口对应？
$ kubectl get endpointslice -n order -l kubernetes.io/service-name=ordersvc -o wide

# 2. 绕过 Service VIP 直连后端 Pod IP，一刀切开是「Service 规则问题」还是「CNI / 应用问题」
$ kubectl exec -it debug-pod -n order -- curl -i http://10.244.2.9:8080/healthz

# 3. 若直连 Pod IP 通而访问 ClusterIP 不通，再登录节点查规则表或 conntrack 水位
[root@node1 ~]# nft list table ip kube-proxy | grep -A3 10.96.7.21   # 或 iptables-save -t nat / ipvsadm -Ln
[root@node1 ~]# conntrack -S && cat /proc/sys/net/netfilter/nf_conntrack_count /proc/sys/net/netfilter/nf_conntrack_max
```

按照上面这三步走一遍：第一步确认 `EndpointSlice` 有健康端点排除了 `selector` 写错、命名空间跨界、`targetPort` 名字对不上和探针失败；第二步直接 `curl` Pod IP 成功，立刻把嫌疑死死锁进 `kube-proxy` 数据面而非 Flannel/Calico 跨机网络；第三步分别检查节点规则是否同步以及 `conntrack -S` 里的 `insert_failed` 是否正在飙升。此外如果在某一步需要动用 `tcpdump` 抓包，切记客户端节点抓到的是还没还原或者正准备 DNAT 的视图，而后端 Pod 所在节点抓到的早就是改写后的 `PodIP` 流量，找错节点抓包往往会把「规则压根没生成」误判成「后端没有回包」。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes `Service` 稳定抽象背后的虚拟地址机制、`EndpointSlice` 增量切片设计、`kube-proxy` 四代数据面的演化轨迹，以及 `externalTrafficPolicy` 在源 IP 保留与负载均匀性之间的核心取舍。

回顾整条脉络，我们先看穿了 `ClusterIP` 只是一段写在规则或映射表里的匹配契约（`ping` 不通而 `curl` 通），并明确了 `kube-proxy` 并非数据面代理、而是把声明编译进内核的规则编译器，同时辨析了无 `selector` 手工后端、`enableServiceLinks` 变量膨胀与 `NodePort` 端口冲突边界；随后通过五千后端服务每秒数万次事件放大的算术账，理解了 `EndpointSlice` 靠百级分片、`ready`/`serving`/`terminating` 三态生命周期条件以及 `Topology Aware Routing` 过载保护收缩变化半径的设计智慧；接着沿着 `userspace` → `iptables` 链表概率跳转、`conntrack` 表满与 UDP 死条目黑洞 → `IPVS` 哈希与 `kube-ipvs0`/`iptables` 双层依赖 → 现代 `nftables` 原生 `vmap` 原子事务与 Cilium `connect()` 阶段零 DNAT 的 Socket-level eBPF LB 这条演进主线，看清了每一代技术换掉最贵瓶颈的方式与留下的观测、排障新边界；最后彻底厘清了 `externalTrafficPolicy: Local` 如何依靠 `healthCheckNodePort` 避免黑洞与应对两层倾斜代价，并把排查动作收敛到清单检查、直连 Pod 与节点规则三步诊断序列。

归根结底，`Service` 只是集群内部面向四层连接的一本「地址翻译账本」——它不认识 HTTP 域名与路径，也不负责应用层的请求级分发、TLS 证书卸载与跨团队公网入口治理。而在下一篇文章中，我们将顺着流量入口继续往上走，深入拆解负责把服务名字翻译成地址的 CoreDNS 解析与 `ndots:5` 放大坑点、`NetworkPolicy` 的落地边界，以及南北向流量模型如何从传统 `Ingress` 演进到现代三权分立的 `Gateway API`。

## 参考资料

1. Kubernetes Official Documentation, *Service & Virtual IPs and Service Proxies*: https://kubernetes.io/docs/concepts/services-networking/service/
2. Kubernetes Official Documentation, *EndpointSlices & Topology Aware Routing*: https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/
3. Kubernetes Enhancement Proposal KEP-752 (*EndpointSlice*) & KEP-3866 (*nftables kube-proxy backend*): https://github.com/kubernetes/enhancements/tree/master/keps/sig-network/3866-nftables-proxy
4. Kubernetes Source Code (`pkg/proxy/iptables/`, `pkg/proxy/ipvs/`, `pkg/proxy/nftables/`): https://github.com/kubernetes/kubernetes/tree/master/pkg/proxy
5. Cilium Official Documentation, *kube-proxy Replacement & Socket-Level Load Balancing*: https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/
6. Kubernetes Official Documentation, *Source IP Preservation & externalTrafficPolicy*: https://kubernetes.io/docs/tasks/access-application-cluster/create-external-load-balancer/
