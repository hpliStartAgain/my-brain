---
title: "07 服务网格的性能开销与Ambient Mesh"
date: 2026-12-16
tags: [云原生, 服务网格, Istio, 性能优化, eBPF]
keywords: [Ambient Mesh, ztunnel, HBONE, Waypoint, Sidecar开销, gRPC Proxyless, Cilium]
aliases: [服务网格性能开销与Ambient Mesh, Istio Ambient Mesh原理]
---

# 07 服务网格的性能开销与Ambient Mesh

**摘要：**

把服务治理能力全部塞进每个业务 Pod 旁边的 Sidecar 代理之后，开发团队固然获得了跨语言一致的流量控制、零信任加密和可观测能力，但基础设施部门紧接着就收到了一份并不轻巧的资源账单。本文先从真实的内核报文路径和调度账本出发，逐笔清算 Sidecar 模式收取的延迟、内存与 CPU 乘法税、多 Worker 连接数放大以及代理升级必须重启业务 Pod 这四项硬性代价；接着依据「路径冗余 vs 模型约束」的第一性原理，区分哪些损耗能靠 `Sidecar` CRD 裁剪与 `eBPF` 内核转发压榨掉，哪些损耗只能靠架构重排解绑；随后深入拆解 Istio 1.24 正式 GA 的 Ambient Mesh，讲透 `istio-cni` 抛弃早期节点级 `geneve` 转向 In-Pod 流量重定向的原理与 ZDS 移交网络命名空间机制、Rust `ztunnel` 异步多线程共享连接池与节点级 `Workload` API 大幅压低每节点内存的结构原因及推算模型、基于 HTTP/2 `CONNECT` 的 HBONE 加密隧道、按需部署且可独立扩缩容的 `Waypoint` 代理与 `targetRefs` 绑定方式，以及 Sidecar 与 Ambient 双栈混部、无 Waypoint 七层规则、StatefulSet/Headless Service 旁路和命名空间回退边界；最后将 Sidecar、Ambient Mesh、gRPC Proxyless 与 Cilium eBPF 放进同一套选型坐标系，给出可落地的五维决策路径与混合共存判据。

## Sidecar 并不免费：逐项清算服务网格的四笔真实账单

今天我和你分享的主题是：Sidecar 服务网格在真实生产集群里究竟会向你的基础设施收取哪四笔硬性账单，以及业界为什么会围绕「把代理挪出业务 Pod」演化出以 Ambient Mesh 为代表的新一代架构。

在前面的六篇文章里，我们一步步拆解了服务网格从控制面 `istiod`、数据面 Envoy 线程模型、流量灰度、mTLS 安全防线到三支柱可观测性的完整机理；在上一篇文章 [[云原生/服务网格/06 可观测性——分布式追踪、指标与访问日志|06 可观测性——分布式追踪、指标与访问日志]] 结尾，我专门留下了一个关乎架构生死的问题：把治理引擎装进每只业务 Pod 旁边，到底划算不划算？

要想客观回答这个问题，我们必须先把「服务网格开销」这个经常被厂商基准测试揉成一团的黑箱拆开，算清里面的四笔真实账单。

第一笔账单，是每跨过一次服务调用就必须缴纳的延迟开销。

很多人评估 Sidecar 延迟时习惯看 P50 中位数，测试完之后往往拍拍胸脯说「每次调用也就多了一毫秒不到，业务根本没感觉」。其实，只要你钻进 Linux 内核的网络协议栈顺着报文走一圈，就会明白事情并没有那么简单。

在没有服务网格的原生 Kubernetes 网络里（如 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|15 Kubernetes 网络模型与 CNI 跨主机通信]] 所剖析的直连路径），Pod A 的进程调用 Pod B 时，数据包从 A 的 socket 发出，经过 `veth pair` 进入宿主机内核转发，跨越物理网线后通过另一端 `veth pair` 直接交给 Pod B 的 socket，全程只走一次完整的 TCP 状态机，没有任何用户态代理插手。

可一旦开启了 Sidecar 透明劫持，同样一次 Pod A 到 Pod B 的调用，数据包在内核与用户态之间就被硬生生折腾出了双倍旅程：

首先，Pod A 发出的请求在离开网卡之前被出向 `iptables`（或者 eBPF `connect` 钩子）劫持进发送端 Envoy 的 `15001` 端口，这要求内核执行一次规则匹配并让数据经由本地回环接口 `lo` 跨进发送端 Envoy 进程；接着发送端 Envoy 在用户态解析 HTTP、匹配路由、加上 mTLS 加密封装，再通过一条全新的 TCP 连接穿过宿主机网络栈发往目标节点；到了 Pod B 所在的网络命名空间后，报文再次被入向 `iptables` 拦进接收端 Envoy 的 `15006` 端口解密并执行 RBAC 鉴权，最后还得再穿一次本地 `lo` 回环协议栈，才真正抵达业务容器 B 的监听端口。

下面这张路径对照图直观展示了从「Pod 直连」变成「双 Sidecar 接力」之后，内核态与用户态之间多出来的全部往返关卡。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph DIRECT["原生 Pod 直连路径（1 次 TCP 状态机）"]
        DA["Pod A 应用"] -->|"经 CNI 跨节点转发"| DB["Pod B 应用"]
    end

    subgraph SIDECAR["Sidecar 接力路径（2 次劫持 + 4 次 lo 往返 + 2 次完整 TCP/TLS）"]
        SA["Pod A 应用"] -->|"1. 出向 iptables 劫持（lo）"| EA["发送端 Envoy<br/>HTTP 解析 + 路由 + mTLS 加密"]
        EA -->|"2. 跨主机加密 TCP 传输"| EB["接收端 Envoy<br/>mTLS 解密 + 鉴权 + 遥测打点"]
        EB -->|"3. 入向 iptables 劫持（lo）"| SB["Pod B 应用"]
    end

    classDef app fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef proxy fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class DA,DB,SA,SB app
    class EA,EB proxy
```

图 1 原生 Pod 直连与 Sidecar 双代理路径在内核协议栈与用户态转发上的增量对比

如上图所示，响应报文返回时还要沿原路再倒走一遍：算下来，单跳微服务调用就凭空多出了两次 `iptables`/`netfilter` 规则与 `conntrack` 查找、四次本地 `lo` 回环协议栈穿越、两套完整的内核 TCP/IP 协议栈序列化与收发、两次 Envoy 用户态线程调度以及两轮对称加解密和遥测打点。

在高并发业务高峰期，这几段耗时叠加在一起最可怕的地方不在 P50，而在于 P99 尾延迟与长链路乘法效应：如果某条核心下单路径深达十跳，单跳在重负载连接池排队下哪怕只多出 `2 ms` 的 P99 抖动，十跳累计起来就会把终端用户的尾延迟硬生生抬高超过 `20 ms`。

算完时间账，我们再来看第二笔更让财务和容量团队肉疼的账单——集群级内存与 CPU 乘法税。

在 Sidecar 架构下，业务容器和 Envoy 是一对一绑死的共生关系。我们在 [[云原生/服务网格/03 Envoy代理——线程模型、Filter链与连接管理|03 Envoy代理]] 里已经算过单只 `istio-proxy` 进程的内存底座，主要由全网格 xDS 配置快照、per-worker 线程私有连接池与读写缓冲区、mTLS 会话凭证缓存，以及按服务标签增长的 Prometheus 指标统计这四块组成。

在真实中等规模的生产集群里，即便经过初步裁剪，平均每只 `istio-proxy` 依然需要占用 `100 MiB` 到 `150 MiB` 内存和 `0.1` 到 `0.3` 逻辑核 CPU 的预算。

单看一个 Pod 好像微不足道，可一旦把它乘上集群的 Pod 总数，数字立刻变得触目惊心：如果一座生产集群里跑着 `5,000` 个注入了边车的业务 Pod，那么哪怕在凌晨三点半全站 QPS 接近于零、业务容器都在安安静静打盹的时候，光是为了把这 `5,000` 只 Envoy 活活养在内存里，集群也必须硬性划出大约 `500 GiB` 到 `750 GiB` 内存以及上千核的 CPU 固定底盘。

这笔底盘开销还有一个容易被忽视的隐蔽二阶效应：集群节点装箱密度下降。因为 kubelet 调度时算的是 Pod 内所有容器 `requests` 之和，业务容器明明只申请了 `256 MiB` 内存的轻量微服务，加上 `128 MiB` 的 Sidecar 预算后资源占位直接膨胀一半；更麻烦的是 Envoy Worker 线程数与 CPU 配额挂钩，大流量 Pod 必须给代理容器分配足够的 CPU `limits`，这就进一步挤占了宿主机原本可以调度更多业务副本的碎片空间。

紧跟着资源账而来的第三笔账单，是大集群里最容易在半夜突然爆雷的连接数放大效应。

还记得我们在 [[云原生/服务网格/03 Envoy代理——线程模型、Filter链与连接管理|03 Envoy代理]] 里拆解过的连接池模型吗？由于 Envoy 严禁 Worker 线程之间共享 TCP 连接，单只 Sidecar 对外维持的连接池上限等于 `Worker 线程数 × 可见上游服务数 × 每服务连接数`。

当这套乘法被推到整个网格尺度上时，全集群所有 Sidecar 维护的 TCP 长连接总量理论上会向 `O(N²)` 平方曲线攀升：假设一台 32 核节点上运行的网关或聚合服务开到 `8` 个 Worker、需要对接 `60` 个下游服务且每个上游保持 `4` 条连接，仅这一个 Pod 就可能同时张开接近 `2,000` 条连接；而如果全网有 `2,000` 个 Pod 彼此网格状互调，整个数据面稳态持有的 socket 和内核连接追踪表项就会轻松突破百万量级。

更致命的爆发点往往不在稳态内存，而在扩容与滚动发布引发的「EDS 连接池重建风暴」：只要某个拥有几十个副本的核心下游服务触发一次滚动更新，控制面 `istiod` 就会在几秒内向几百上千个上游调用方的 Sidecar 广播更新后的 EndpointSlice 列表，迫使全集群成百上千个 Worker 线程在极短窗口内同时拆掉旧连接、对新 Pod 发起 TLS 握手；而在极高并发下，指向同一个热点服务 VIP 或少数几个上游端点 IP 的短时并发建连，甚至可能把单台 Pod 网络命名空间里的 `65,535` 个可用临时端口（受限于内核 `net.ipv4.ip_local_port_range` 参数，默认只有约 `28,232` 个端口）瞬间耗尽。

如果说前面三笔账单还主要花在硬件预算和性能余量上，那么第四笔账单则直接压在平台工程师和 SRE 的脊梁上——Sidecar 升级必须重启全部业务 Pod 的运维重负。

我们可以用几条极其平常的 `kubectl` 命令，把这笔运维重负的物理根源在现场看得清清楚楚：

```bash
# 查看业务 Pod 内注入的 Sidecar 容器镜像与状态，代理与业务强绑定在同一 Pod Spec 生命周期内
$ kubectl get pod -n prod -l app=orders -o jsonpath='{range .items[0].spec.initContainers[*]}{.name}{"\t"}{.image}{"\n"}{end}'
istio-init      docker.io/istio/proxyv2:1.24.0
istio-proxy     docker.io/istio/proxyv2:1.24.0

# 仅为了将 Envoy 升级到修复 CVE 漏洞的 1.24.2，必须触发业务 Deployment 的全量滚动重建
$ kubectl rollout restart deployment -n prod
```

上面两段输出把 Sidecar 架构最难啃的一块硬骨头摆在了明面上：在传统和原生 Sidecar 模式下，Envoy 二进制文件被静态写死在每一只业务 Pod 的容器列表里；根据 Kubernetes Pod 对象核心容器镜像变更必须重建沙箱的铁律，**每当 Envoy 爆出一个高危 TLS 解析漏洞需要紧急升级补丁时，哪怕你的业务代码一行都没改，平台团队也必须协调成百上千个业务方推进全集群几千个 Pod 的滚动重启。**

在一个稍微保守一点的金融或大型互联网公司里，全集群业务 Pod 走完一轮安全滚动发布窗口动辄以天甚至以周计算；在这漫长的滚动窗口期里，集群中同时混跑着新老两三个版本的 Envoy，不仅安全漏洞暴露期被拉长，不同版本代理在默认值和指标口径上的细微差异还会持续制造幽灵故障。

## 优化的第一性原理：哪些成本可以压榨，哪些只能重构

看清了延迟、资源、连接和运维这四笔硬账之后，许多架构师的第一反应往往是「Sidecar 模式太重了，我们赶紧换新架构吧」。

先别急。在工程世界里，直接因为默认配置太重而推翻一套久经考验的架构，通常和盲目忍受高昂成本一样危险；在做任何架构迁移之前，我们必须先用第一性原理把刚才那四笔账单拆成性质截然不同的两类：路径冗余（Implementation Redundancy）与模型约束（Architectural Constraint）。

区分这两类成本的判别标准只有一句话：如果把当前架构在理论物理极限内重新实现到极致，这笔开销还会不会存在？

答案如果是「不需要存在」，那它就是纯粹的路径冗余，你完全不用换架构，直接在现有 Sidecar 体系内压榨掉就行；答案如果是「只要采用这种职责摆放方式就必然存在」，那它才是只能通过换模型才能消除的模型约束。

比如，传统 Sidecar 模式靠 `iptables` 劫持数据包后，明明发送方业务进程和本地 Envoy 进程躺在同一台 Linux 宿主机的同一颗内核里，数据却非得走完一整遍 TCP 三次握手校验、IP 路由查找和 `lo` 回环协议栈序列才能把字节从用户态 A 递给用户态 B——这在理论上是完全冗余的拷贝，完全可以通过 `eBPF` 的 `sockops` 与 `sockmap` 程序在内核 `socket` 层直接把两个共处同机的套接字对焊在一起，彻底跳过多余的 TCP/IP 协议栈往返。

同样属于路径冗余的，还有全集群无差别广播带来的内存虚胖。默认情况下，就算你的 `orders` 服务只调用 `inventory` 和 `payments` 两个下游，控制面 `istiod` 也会一股脑把集群里 `800` 个毫不相干服务的 CDS 和 EDS 全塞进 `orders` 旁边那只 Envoy 的内存里；你只需要加上一份标准的作用域裁剪清单，把可见范围锁死在本命名空间和实际依赖的服务上，就能不花一分架构改造成本把单 Pod 代理内存直接砍掉一半以上：

```yaml
apiVersion: networking.istio.io/v1
kind: Sidecar
metadata:
  name: orders-scope
  namespace: prod
spec:
  workloadSelector:
    labels:
      app: orders
  egress:
  - hosts:
    - "./*"
    - "istio-system/*"
    - "payments/payments.payments.svc.cluster.local"
```

在把上面这段 `Sidecar` CRD 下发给集群之后，我们马上可以通过 `istioctl` 对比前后每只边车加载的 Envoy Cluster 数量与实时内存账本变化：

```bash
# 裁剪前查看可见 Cluster 数与代理 RSS 内存（假设可见全集群 800 个服务）
$ istioctl proxy-config clusters deploy/orders -n prod | wc -l
842
$ kubectl exec deploy/orders -n prod -c istio-proxy -- curl -s localhost:15000/memory
{"allocated": "138412032", "heap_size": "159383552"}

# 应用 Sidecar 作用域裁剪并等待快照生效后复测
$ istioctl proxy-config clusters deploy/orders -n prod | wc -l
18
$ kubectl exec deploy/orders -n prod -c istio-proxy -- curl -s localhost:15000/memory
{"allocated": "31457280", "heap_size": "46137344"}
```

盯紧上面两次查询输出的 `heap_size` 数值变化：仅仅靠 `Sidecar` CRD 把 Envoy 可见集群数量从 `842` 个收窄到真实依赖的 `18` 个，单只边车的堆内存占用就从 `152 MiB` 断崖式跌落到 `44 MiB`，配合上一篇文章 [[云原生/服务网格/06 可观测性——分布式追踪、指标与访问日志|06 可观测性]] 讲过的 `proxyStatsMatcher` 指标裁剪、`--concurrency` 对齐容器 CPU 配额以及 TLS 1.3 会话票据复用，很多千级以下 Pod 集群的 Sidecar 账单其实当场就能砍掉四成到五成。

但是，哪怕你把调优手册上的所有开关都拧到了极限，Sidecar 模式依然有三块死死钉在原地、无论怎么调优也绕不过去的模型约束。

第一块模型约束是「L4 与 L7 强制捆绑」：在集群里那些只需要传输层 mTLS 加密、根本不需要复杂 HTTP 灰度路由的纯 TCP 中间件或长尾内部服务，在 Sidecar 模式下照样被迫背着一台完整的 C++ 七层 HTTP 代理进程跑完整个生命周期。

第二块模型约束是「每跳双代理常驻」：只要出站治理逻辑和入站零信任保护都必须贴在每一个 Pod 边界上，每次调用就必定穿过两个独立的用户态代理进程。

第三块模型约束则是「代理与业务共享 Pod 沙箱」：只要 Envoy 依然作为容器驻扎在业务 Pod 的容器列表里，代理进程的任何镜像漏洞升级、资源限额变更或者动态插拔，就永远摆脱不了触发业务 Pod 滚动重建的宿命。

也正因为路径冗余的压榨终有天花板，而这三块模型约束在万级 Pod 的大规模集群上越卡越紧，云原生社区才会把目光重新投向那道贯穿整个专栏的核心拷问：既然每 Pod 一只全功能边车太沉，我们能不能把原本揉在一起的数据面能力彻底拆开，按需放到更合适的位置上？

## Ambient Mesh 的架构重排：ztunnel、HBONE 与按需 Waypoint

2022 年 9 月，Istio 社区正式发布 Ambient Mesh（环境网格）架构提案，并在历经两年多生产淬炼与重定向机制重构后，于 2024 年 11 月随 Istio 1.24 版本宣布正式进入 GA（General Availability）生产可用阶段。

要把 Ambient Mesh 彻底读懂，千万不要一上来就死背它引入的几个新组件名字，而是先看清它背后极其凝练的一条架构拆分原则：把「所有流量都必须具备的 L4 零信任底座」和「只有部分服务才需要的 L7 高级治理能力」彻底剥离开来，从「每 Pod 全量预埋」重排为「节点共享 L4 + 按需挂载 L7」。

仔细琢磨一下真实生产集群的流量分布画像，你就会发现这个拆分有多合理：一个跑着上千个服务的集群里，安全团队要求百分之百的东西向连接都必须拥有 SPIFFE 身份和 mTLS 加密（这是刚性的安全地板，L4 即可完成）；可真正需要用到按 HTTP Header 分流、流量镜像、复杂重试或者七层 JWT 鉴权的服务，往往只占全集群服务总数的两三成（这是弹性的治理需求，属于 L7 范畴）。

传统 Sidecar 的问题恰恰在于把这两个需求焊进了同一块铁板，让剩下七八成只跑普通 RPC 或数据库转发的服务白白为用不上的 L7 解析器买单。

而 Ambient Mesh 用两层完全解耦的新组件，彻底重排了数据面的物理拓扑：

第一层，是驻扎在每台 Kubernetes 工作节点上的节点级共享代理——`ztunnel`（Zero Trust Tunnel，零信任隧道）。

`ztunnel` 以 `DaemonSet` 形态每节点只跑一个实例，而且特意放弃了笨重的 C++ Envoy，改用内存安全、启动快、开销极低的 Rust 语言从头编写。与全功能 Envoy 相比，`ztunnel` 在设计上做到了极致克制：它只管 L4 传输层，负责工作负载身份管理、基于 mTLS 的加密隧道建立、L4 级 `AuthorizationPolicy`（基于源/目的 SPIFFE 身份或端口放行）以及 L4 连接与字节流遥测指标；它的代码里压根没有 HTTP/1.1 或 HTTP/2 状态机、没有 Wasm 插件引擎、也不解析任何七层应用载荷。

听到「每节点只跑一个共享 `ztunnel` 进程」，熟悉容器网络的你一定会立刻冒出一个极关键的工程追问：业务 Pod 不改一行 YAML、里面也没有注入任何容器或 `istio-init`，宿主机上的 `ztunnel` 究竟是怎么把跑在隔离 Network Namespace 里的业务流量神不知鬼不觉地拦进自己手里的？

在早期的 Alpha 实验版（2022 至 2023 年）里，Istio 曾试图采用节点级 `geneve` 隧道与宿主机 `TPROXY` 策略路由路线：让宿主机根网络命名空间里的新建虚拟接口（`istioin`/`istioout`）把业务 Pod 发出的报文通过 `ip rule` 拐进 `ztunnel` 自己所在的独立网络命名空间，处理完再跨命名空间送出去。

这套早期方案听起来很直观，可一进真实生产环境就立刻暴露了四处硬伤：第一是额外的跨命名空间跳转与 `geneve` 隧道封装开销，既增加了包转发路径，又缩减了有效 MTU，稍不留神就引发分片丢包或「小包通大包不通」；第二是宿主机策略路由冲突，大量存量集群运行着 Calico、Cilium 或云厂商 VPC CNI，它们自己也在宿主机维护着复杂的 `ip rule` 与 eBPF 映射，再叠加一层网格策略路由经常导致流量打环；第三是内核反向路径过滤（`rp_filter`）在严格模式下会把看似源地址不匹配的跨命名空间重定向包直接静默丢弃；第四是多 Pod 共享宿主机转发态时的端口与 `conntrack` 状态归属歧义，排障难度成倍飙升。

于是，在迈向 Istio 1.24 GA 的关键重构中，社区彻底推翻了节点级 `geneve` 方案，转而落地了今天生产环境标配的 `istio-cni` In-Pod 流量重定向架构。

它的精妙之处在于把拦截与监听边界严格收拢进了业务 Pod 自己的 Network Namespace 内部，整个建立过程可以拆成清晰的三步：

第一步，当某个命名空间打上 `istio.io/dataplane-mode=ambient` 标签或新 Pod 触发 CNI 挂载时，运行在每台节点上的 `istio-cni` 守护进程会通过本地 Unix Domain Socket 接口（ZDS，ztunnel Discovery Service）向同节点的 `ztunnel` 发送 `AddWorkload` 注册消息，并利用 Linux `SCM_RIGHTS` 辅助消息机制，把目标业务 Pod 网络命名空间的文件描述符（FD，对应 `/proc/<pid>/ns/net`）安全移交给 `ztunnel` 进程。

第二步，收到网络命名空间 FD 后，`ztunnel` 自身并不需要申请遍布整个宿主机的 `NET_ADMIN` 特权，它只需在一个独立协程上下文里调用 `setns()` 临时切进该业务 Pod 的 Network Namespace，直接在 Pod 的本地网络栈里绑定监听套接字——包括用于出向透明劫持的 `:15001`、用于接收非 HBONE 明文或旧协议入向流量的 `:15006`，以及用于接收标准 HBONE 加密隧道的 `:15008`；套接字建好后立刻把 FD 注册进 `ztunnel` 主进程的共享异步 `epoll` 事件循环里。因为不同 Pod 的 Network Namespace 彼此隔离，五十个 Pod 同时各自绑定 `:15001` 和 `:15008` 端口根本不会发生任何端口冲突。

第三步，与此同时，`istio-cni` 在同一个业务 Pod 的 Network Namespace 内部下发几条极简的本地策略路由与 `iptables`（`mangle`/`nat` 表 `TPROXY` 与包标记）规则：业务容器发起的普通出向 TCP 报文在离开 `eth0` 前就被打上标记并经本地策略路由（类似 `ip rule fwmark` 指向包含 `local 0.0.0.0/0 dev lo` 的局部路由表）就地导流给已经蹲在同命名空间里的 `:15001` 套接字；而 `ztunnel` 自己向外发出的 HBONE 加密包则打上专门的豁免 `SO_MARK` 标记以跳过劫持规则，防止形成死循环。需要说明的是，具体的 `fwmark` 数值和路由表编号属于内部实现参数，可能随版本调整，排障时应以现场 `ip rule` 与 `iptables-save` 输出为准。

下面这组只读诊断命令展示了如何站在宿主机视角钻进一个已纳入 Ambient 的业务 Pod 网络命名空间，亲眼核验这组本地策略路由与 `TPROXY` 规则：

```bash
# 获取业务 Pod 主进程 PID，并进入其 Network Namespace 查看本地策略路由与 iptables mangle 规则
$ POD_PID=$(crictl inspect <container-id> | jq -r '.info.pid')
$ nsenter -t "$POD_PID" -n ip rule show
0:      from all lookup local
100:    from all fwmark 0x200/0x200 goto 32766
101:    from all fwmark 0x100/0x100 lookup 100
...
$ nsenter -t "$POD_PID" -n iptables -t mangle -S ISTIO_OUTPUT
-N ISTIO_OUTPUT
-A ISTIO_OUTPUT -m mark --mark 0x111/0xfff -j ACCEPT
-A ISTIO_OUTPUT -p tcp -j MARK --set-xmark 0x100/0xfff
```

盯紧上面输出里的两条关键标记逻辑：带有豁免标记的数据包（如 `ztunnel` 自己封装完毕准备跨机发出的 HBONE 密文）在 `ISTIO_OUTPUT` 链里直接 `ACCEPT` 放行，连策略路由表都不会进；而业务应用容器发出的普通出向 TCP 包被打上 `0x100` 标记后，命中优先级 `101` 的 `ip rule` 跳转至本地表 `100`，零额外跨命名空间跳转就被 `ztunnel` 稳稳接进内存。

为了让你直观看出这次重定向重构到底砍掉了多少冗余环节，我把早期节点级 `geneve` 跨命名空间方案与现代 In-Pod 重定向画在了下面这张对照图里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph OLD["早期 Alpha：节点级 geneve / TPROXY 路线"]
        OA["Pod A 净命名空间"] -->|"跨 veth 进宿主机"| OH["宿主机 root netns<br/>ip rule + geneve 封装（缩小 MTU）"]
        OH -->|"再次跨 netns（易撞 rp_filter）"| OZ["ztunnel 独立 netns"]
    end

    subgraph NEW["现代 GA：istio-cni In-Pod 重定向"]
        NA["Pod A 业务进程"] -->|"Pod 内 mangle/TPROXY 本地递送"| NSOCK["ztunnel 监听套接字<br/>(:15001 / :15006 / :15008)"]
        CNI["istio-cni 守护进程"] -.->|"ZDS 经 UDS 传递 netns FD<br/>(SCM_RIGHTS)"| NSOCK
        NSOCK -->|"注册至共享 tokio epoll 循环"| ZT["节点共享 ztunnel 进程<br/>带豁免 SO_MARK 直接发往 eth0"]
    end

    classDef old fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef app fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef zt fill:#44475a,stroke:#bd93f9,color:#f8f8f2

    class OA,OH,OZ old
    class NA app
    class CNI ctrl
    class NSOCK,ZT zt
```

图 2 早期节点级 geneve 跨命名空间方案与现代 istio-cni In-Pod 重定向架构对比

从上图中不难看出，**In-Pod 重定向通过 ZDS 交接网络命名空间 FD 让 `ztunnel` 直接在业务 Pod 内监听，消灭了跨命名空间跃点与策略路由冲突。**

不过，在真实节点运维中还有两个常被问到的运行期细节必须补齐：第一是 `istio-cni` 怎么确保新启动的业务 Pod 不出现「业务先发明文包、劫持规则后下发」的冷启动竞态？答案是它利用了标准 CNI 插件链路里的 `ADD` 同步钩子（与节点代理配合维护 `ambient.istio.io/redirection: enabled` 注解），只有在本地 `iptables` 规则和 `ztunnel` 的 Pod 内监听套接字全部建立完成后，Pod 沙箱才正式宣告网络就绪并进入业务容器启动阶段。

第二是 `ztunnel` 自身作为节点级 `DaemonSet` 滚动升级或异常重启时，对同节点上的业务 Pod 有什么影响？一旦旧 `ztunnel` 进程退出，它持有的用户态套接字和存量 HBONE 长连接会随之断开，短时间内受影响 Pod 的新出向连接会等待新 `ztunnel` 进程拉起并通过 ZDS 协议重新接收全部存量 Pod 的网络命名空间 FD 与重建监听套接字（通常控制在秒级恢复窗口内）；而整个过程中业务容器本身的 PID 与根文件系统完全纹丝不动，也不触发任何 `Pod` 重建。为了尽可能压缩影响面，生产上通常会把 `ztunnel` 的 `DaemonSet` 滚动策略设为分批低并发（`maxUnavailable: 1`），并配合节点级就绪探针与连接异常告警一起看护。

在日常巡检时，你可以直接用下面这组只读命令快速核验某个 Pod 是否已经正确完成 In-Pod 重定向接线，以及同节点 `ztunnel` 内部当前的活跃连接与配置状态：

```bash
# 1. 检查业务 Pod 是否带有 istio-cni 写入的重定向就绪注解
$ kubectl get pod -n prod -l app=orders -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.annotations.ambient\.istio\.io/redirection}{"\n"}{end}'
orders-7c9d4f-x8k2m     enabled

# 2. 查看节点 ztunnel 接收到的 HBONE/TCP 服务与工作负载摘要，排查连接堆积或缺失目标
$ istioctl ztunnel-config connections -n istio-system
NAMESPACE   WORKLOAD                SRC IP       DST IP       PROTOCOL  STATE
prod        orders-7c9d4f-x8k2m     10.244.1.15  10.244.2.18  HBONE     Established

# 3. 检查 ztunnel 自身暴露的节点级工作负载与证书统计端口，核实没有持续的 ZDS/CA 同步失败
$ kubectl exec -n istio-system ds/ztunnel -- curl -s localhost:15020/stats/prometheus | grep -E "istio_tcp_connections_opened_total|workload_manager_active_proxy_count"
```

把目光停在上面三步输出上：如果第一条注解为空或缺失，问题出在 `istio-cni` 尚未纳管该命名空间或 Pod 早于插件就绪而创建，此时通常需要核对节点 `istio-cni-node` 日志；如果注解已为 `enabled` 但业务调用报错，则顺着第二条 `connections` 与第三条 `workload_manager_active_proxy_count` 指标核对 `ztunnel` 是否已从 `istiod` 收到对端 `Workload` 记录并完成 mTLS 证书签发。

在弄明白流量如何进出 `ztunnel` 之后，还有一个最常被工程师追问的定量问题：同样是在一台跑着几十个业务 Pod 的宿主机上做代理转发，凭什么 `ztunnel` 的每节点内存占用能比 Sidecar 模式低出一个数量级？

很多技术分享习惯笼统地把功劳全归结为「Rust 比 C++ 省内存」，其实这只摸到了表皮。**`ztunnel` 压低每节点内存的根本原因不在换语言本身，而在它把「每 Pod 一份进程与全网配置」的结构彻底压缩成了「每节点一份共享运行时与扁平 `Workload` 索引」。** 具体拆解下来，这笔节省来自三层叠加的架构改造：

第一层是运行时与线程模型的高度集约。Sidecar 模式下，一台宿主机跑 `N` 个业务 Pod 就要同时养活 `N` 个独立 Envoy 进程、`N` 套 C++ 内存分配器缓存、`N` 组 TLS 运行时上下文以及 `N × Worker` 个 OS 工作线程；而在 Ambient 模式下，整台宿主机只有一只基于 Rust `tokio` 异步多线程引擎驱动的 `ztunnel` 进程，通过少量固定核数的工作线程多路复用所有本地 Pod 的监听套接字 FD，消除了按 Pod 数量成倍复制的固定底座。

第二层是按身份复用的 HBONE 共享连接池。还记得前面清算 Sidecar 第三笔账单时的 `O(Worker × 上游服务 × 每服务连接)` 乘法吗？在 `ztunnel` 里，多路复用的 HTTP/2 `CONNECT` 隧道连接池是按源/目的工作负载身份维度在节点级共享复用的，同一节点上多个相同 ServiceAccount 的副本访问同一个远端服务节点时，成百上千条逻辑业务流被无缝交织进少数几条常驻的 `15008` TLS 长连接中，大幅压低了内核 socket 缓冲队列与用户态 TLS 会话状态的存量占用。

第三层是控制面推送协议从臃肿的 Envoy xDS 树全面瘦身为面向节点的 `Workload` API（即 `istio.workload.Address` 流）。在 Sidecar 模式下，`istiod` 必须把全网格的 `Listener`、`FilterChain`、`RouteConfiguration`、`Cluster` 和 `ClusterLoadAssignment` 展开成庞大的 Protobuf 结构，向同一台节点上的 `N` 只 Envoy 各推一份；而在 Ambient 模式下，`istiod` 面向每台节点上的 `ztunnel` 只推送一次极度扁平的 `Workload` 与 `Service` 元数据记录（仅包含 Pod IP、UID、命名空间、ServiceAccount、所在节点、Waypoint 地址及是否支持 HBONE 等少量核心字段），既没有复杂的 HTTP 路由正则树，也没有按服务标签爆炸的 Prometheus 统计哈希表。

为了让你建立严谨的量级直觉，我们在下面构造一个明确标注假设条件的推算模型（注意：以下数值为基于架构结构的理论量级推算，并非特定压测环境的实测基准）：假设一座集群共运行 `2,000` 个服务、`10,000` 个 Pod，单台工作节点平均混部 `50` 个业务 Pod 且处于中等并发稳态。在 Sidecar 模式下，即便完成 `Sidecar` CRD 裁剪后每只 Envoy 仍需占用约 `50 MiB` 至 `120 MiB` RSS，那么仅单台节点养活这 `50` 只边车就要吃掉大约 `2.5 GiB` 至 `6 GiB` 的固定代理内存，且 `istiod` 每次拓扑变更都要向该节点重复投递 `50` 份配置快照；而在 Ambient 模式下，单个 Rust `ztunnel` 进程只需在节点内存里保存 **1 份**共享运行时和 **1 份**扁平的 `10,000` 条 `Workload` 索引（每条记录经紧凑结构表示仅占用数百字节至数 KB，整体全网索引不过数 MiB 至十余 MiB 量级），再加上随实际活跃 TCP/HBONE 并发流线性波动的传输缓冲内存。也就是说，空闲或低并发长尾 Pod 的边际内存增量几乎趋近于零。真实生产集群的具体水位仍取决于并发 QPS、TLS 缓冲区大小、L4 授权规则规模和内核 `rmem`/`wmem` 配置，上线前必须依托目标环境自身的 `container_memory_working_set_bytes` 与压测曲线校准。

在上面这个推算模型里，还有一个常被忽略的控制面收益：不仅是每节点数据面内存大幅收缩，`istiod` 自身的 CPU 与下发带宽压力同样会显著回落。原因很简单，过去一万个 Pod 意味着 `istiod` 要维护一万条独立的 Envoy ADS 长连接并把同一份集群拓扑序列化推送一万遍；而改用面向节点的 `Workload` API 后，假设这 `10,000` 个 Pod 分布在 `200` 台工作节点上，`istiod` 面对的 `ztunnel` 订阅流瞬间从 `10,000` 条骤降为 `200` 条，拓扑变更广播扇出整整缩减了五十倍。当然，如果集群内大量命名空间又各自独立拉起了数十套 `Waypoint` 代理，`Waypoint` 作为标准 Envoy 依然会订阅 xDS 并消耗相应控制面算力，因此控制面减负的实际幅度取决于「纯 L4 命名空间」在全集群中的占比。

接下来，源节点 `ztunnel` 拿到业务 Pod 发出的明文 TCP 字节流后，究竟用什么协议把它加密送到目标节点的 `ztunnel` 手里呢？

这就引出了 Ambient Mesh 的另一根核心支柱——HBONE（HTTP-Based Overlay Network Environment）协议，固定监听在 TCP `15008` 端口之上。

本质上，HBONE 并没有另起炉灶发明什么私有二进制协议，而是巧妙地把三个久经考验的互联网开放标准捏在了一起：mTLS 双向身份加密 + HTTP/2 多路复用 + HTTP `CONNECT` 隧道语义。

当源节点 `ztunnel` 代理 Pod A 访问目标节点上的 Pod B 时，它会在后台用 Pod A 的 SPIFFE 证书和目标 `ztunnel`（代表 Pod B）建立一条运行在 `15008` 端口上的持久化 mTLS HTTP/2 长连接，然后往这条通道里发出一帧标准的多路复用 HTTP/2 `CONNECT` 请求头（目标指向 Pod B 的 IP 与业务端口，比如 `CONNECT 10.244.2.18:8080 HTTP/2`），随即将 Pod A 发出来的原始加密载荷字节流像装进管道一样原封不动地推送过去。

选定 HTTP/2 `CONNECT` 作为底层隧道载体，一下子帮服务网格顺手解决了 Sidecar 时代最头疼的两大顽疾：一方面，由于 HTTP/2 天生支持在单条底层 TCP 连接上并发交织几百上千个独立的逻辑 Stream（流），原本在 Sidecar 模式下呈 `O(N²)` 爆炸的节点间 Pod-to-Pod TCP 连接数被结构性压缩成了节点之间少数几条共享持久化隧道，彻底平息了端口耗尽和建连风暴；另一方面，HBONE 把真实的源/目的工作负载信息封装在标准 HTTP/2 头部与 mTLS 证书里，即便中间穿越任何节点代理或四层负载均衡，业务载荷自身的源 IP 语义与加密身份也丝毫不会丢失。

讲透了承担 L4 基线的 `ztunnel` 与 HBONE，现在我们可以把目光移向 Ambient Mesh 的第二层——当某个命名空间里的微服务确实需要金丝雀权重分流、HTTP 路径重写、重试熔断或者基于 JWT 声明的七层细粒度鉴权时，谁来接管这些重活呢？

答案就是按需独立部署的无状态七层代理：`Waypoint`（航点代理）。

在 Ambient Mesh 里，`Waypoint` 底层跑的依然是我们最熟悉的 C++ Envoy 引擎，但它再也不寄宿在业务 Pod 内部了，而是作为一个由标准 Kubernetes Gateway API 驱动的独立 `Deployment` 运行在命名空间里，由平台团队按需声明启用：

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-waypoint
  namespace: prod
  labels:
    istio.io/waypoint-for: service
spec:
  gatewayClassName: istio-waypoint
  listeners:
  - name: mesh
    port: 15008
    protocol: HBONE
```

提交上面这份标准 `Gateway` 对象后，`istiod` 会立刻在 `prod` 命名空间里拉起一套只监听 `15008` HBONE 端口的无状态 Envoy `Deployment`；紧接着你只需要给对应命名空间或特定 `Service` 打上一行标签，就完成了七层能力的动态挂载，业务 Pod 从头到尾连一次重启都不需要经历：

```bash
# 让整个 prod 命名空间接入 Ambient L4 模式（纯由 ztunnel 接管，零业务 Pod 重启）
$ kubectl label namespace prod istio.io/dataplane-mode=ambient

# 仅在需要 L7 路由与策略治理时，为该命名空间或特定服务挂载 Waypoint 代理
$ kubectl label namespace prod istio.io/use-waypoint=prod-waypoint

# 使用 istioctl 查看节点 ztunnel 当前托管的本地工作负载与 HBONE 隧道连接
$ istioctl ztunnel-config workloads -n istio-system
NAMESPACE   POD NAME             IP           NODE        WAYPOINT        PROTOCOL
prod        orders-7c9d4f-x8k2m  10.244.1.15  worker-01   prod-waypoint   HBONE
prod        redis-0              10.244.1.22  worker-01   None            HBONE
```

你看上面 `istioctl ztunnel-config workloads` 输出里的最后两行对照：`redis-0` 所在的环境没有挂载 Waypoint（`WAYPOINT` 为 `None`），它的流量经过节点 `ztunnel` 用 HBONE 直接加密跨机直达对端，连一个字节的 Envoy 内存都不占；而 `orders` 挂载了 `prod-waypoint`，所有打往它的流量都会被源端 `ztunnel` 先经由 HBONE 送往 `prod-waypoint` 执行 HTTP 路由与七层授权检查，然后再经 HBONE 转交目标节点的 `ztunnel` 递进业务容器。

在 Ambient 模式下，如果你要为挂载了 `prod-waypoint` 的服务声明一条七层金丝雀分流或七层 `AuthorizationPolicy`，绑定方式也从传统 Sidecar 的 `selector` 悄然演进为面向 Gateway API 的 `targetRefs` 写法：

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: orders-l7-waypoint
  namespace: prod
spec:
  targetRefs:
  - kind: Service
    group: ""
    name: orders
  action: ALLOW
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/prod/sa/gateway"]
    to:
    - operation:
        methods: ["GET"]
        paths: ["/api/orders/*"]
```

请留意上面这份 YAML 里的 `targetRefs` 字段：过去在 Sidecar 模式下，你习惯用 `selector.matchLabels` 直接瞄准一组业务 Pod；而在 Ambient 模式下，七层授权策略真正下发执行的位置是共享的 `prod-waypoint` 代理，因此 `targetRefs` 指向的是受 `Waypoint` 管辖的 Kubernetes `Service` 对象（`group: ""`, `kind: Service`），由 `istiod` 把这条规则精准编译进 `prod-waypoint` 的 Envoy `rbac` 过滤链里。

同样地，七层 HTTP 路由既可以沿用既有的 `VirtualService`，也可以直接采用与 `Waypoint` 同源的 Gateway API `HTTPRoute` 将 `parentRefs` 指向目标 `Service`（`group: ""`, `kind: Service`），这样一来 `Waypoint` 的生命周期管理、七层路由和七层鉴权就全部收敛在了同一套声明式语义下面，既不再需要业务团队关心边车注入顺序，也方便平台按服务维度精细拆分治理范围。

为了让你把 Ambient Mesh 这条「纯 L4 直达」与「按需绕道 L7 Waypoint」的双轨转发链路和组件分层彻底印进脑子里，我把整套数据面路径画在了下面这张结构图里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph NA["节点 A（共享 ztunnel DaemonSet）"]
        PA["业务 Pod A<br/>无 Sidecar 容器"] -->|"istio-cni pod 内重定向"| ZTA["ztunnel A（Rust）<br/>L4 身份 / mTLS / L4 策略"]
    end

    subgraph WP_AREA["按需部署的无状态 L7 层（仅需七层治理时经过）"]
        WP["Waypoint Proxy（Envoy Deployment）<br/>HTTPRoute / VirtualService / L7 Authz / L7 遥测"]
    end

    subgraph NB["节点 B（共享 ztunnel DaemonSet）"]
        ZTB["ztunnel B（Rust）<br/>解封 HBONE 并核对 L4 策略"] -->|"pod 内套接字递送"| PB["业务 Pod B<br/>无 Sidecar 容器"]
    end

    ZTA -->|"纯 L4 场景：HBONE 15008 直连隧道"| ZTB
    ZTA -.->|"开启 use-waypoint 时：HBONE 15008 引流"| WP
    WP -.->|"完成 L7 策略与路由后：HBONE 15008 下发"| ZTB

    classDef app fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef zt fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef wp fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class PA,PB app
    class ZTA,ZTB zt
    class WP wp
```

图 3 Istio Ambient Mesh 下节点级 ztunnel、HBONE 15008 隧道与按需 Waypoint 双轨流转路径

从上图中不难看出，Ambient Mesh 绝不是把 Sidecar 简单换了个地方藏起来，而是彻底改写了服务网格的算力与运维经济学：**L4 安全基线的内存成本从随 Pod 数量线性膨胀降级为随物理节点数量缓慢增长**，而昂贵的 L7 Envoy 不仅只为真正需要它的命名空间买单，还第一次获得了通过 Kubernetes HPA 独立弹性扩缩容、以及在不重启任何业务 Pod 前提下单独滚动升级 CVE 补丁的能力。

不过，正如我们在前面文章一直坚持的工程原则——任何架构演进都不是只赚不赔的免费午餐。在把 Sidecar 拆成 `ztunnel + Waypoint` 之后，Ambient Mesh 也实实在在地交出了两项不可忽略的架构让渡：

第一项让渡是信任边界从「每 Pod」上移到了「每节点」。

在 Sidecar 架构里，每个工作负载的 SPIFFE 私钥严格关在自己的 Pod 沙箱内，一台节点上即便有某个边缘业务容器连带自己的边车被攻破，攻击者最多拿到那一个服务的证书；而在 Ambient 模式下，节点上的所有入网 Pod 共用同一只 `ztunnel` 进程，它代替整台节点上的全部工作负载向 `istiod` 申请并持有全部 X.509 身份证书。虽然 `ztunnel` 在握手时会严格按具体工作负载身份隔离求值，绝不会拿 A 的证书去冒充 B，但如果 `ztunnel` 自身或宿主机权限被彻底攻陷，影响半径就是整台宿主机上所有工作负载的通信身份。

对于单租户企业内网来说，这完全可以接受（毕竟宿主机上的 `kubelet` 和 `containerd` 本来就是节点级共享信任根）；但如果是多租户强隔离集群，就必须用节点池污点（Taints）和亲和性把高敏业务和低信任租户打散在不同节点上，或者干脆让高敏核心链路继续保留 Sidecar。

第二项让渡则是需要 L7 治理的流量在物理拓扑上多出了一跳网络转发。

仔细对照图 1 和图 3 就能算明白这笔账：对于纯 L4 流量，Ambient 跳过了厚重的 Envoy HTTP 状态机，整体延迟与内存全面占优；可一旦一个命名空间挂载了独立部署在集群某台节点上的 `Waypoint` 代理，请求路径就变成了 `源 Pod -> 源节点 ztunnel -> 跨节点转发至 Waypoint -> 跨节点转发至目的节点 ztunnel -> 目的 Pod`，相当于在 L7 处理阶段相比 Sidecar 多穿了一次额外跨机网络跳数与一次 HBONE 封装解封，同时三段式的日志与指标分布也要求运维团队把原本熟悉的一跳排查剧本迁移到 `ztunnel + Waypoint` 的分段观测视角上来。

好在 Istio 在同一套控制面之下原生支持 Sidecar 与 Ambient 按命名空间混合运行，因此生产团队迁移时完全不必搞全盘一刀切的冒险。不过，在真正把存量 Sidecar 命名空间切入 Ambient 之前，有几条双栈混部与无 Waypoint 场景的兼容边界一旦漏看，上线当天就会触发流量黑洞或策略失配。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    SC["Sidecar 命名空间 Pod<br/>(Envoy 支持协商 HBONE)"] -->|"HBONE 15008"| WP["Service Waypoint<br/>(waypoint-for: service)"]
    AMB["Ambient Pod<br/>(经源节点 ztunnel)"] -->|"访问 Service VIP"| WP
    WP -->|"完成 L7 路由与授权"| ZT["目的节点 ztunnel"]
    AMB -->|"直连 Pod IP / Headless Service"| ZT_STS["StatefulSet 节点 ztunnel<br/>(绕过 Service 级 Waypoint)"]
    ZT --> APP["无状态业务 Pod"]
    ZT_STS --> STS["StatefulSet 副本<br/>(需 waypoint-for: workload 才能拦截)"]

    classDef sc fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef zt fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef app fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class SC,WP sc
    class AMB,ZT zt
    class APP,STS app
    class ZT_STS warn
```

图 4 Sidecar 与 Ambient 双栈共存路径及 Service 级 Waypoint 在 StatefulSet 直连场景下的旁路行为

如上图所示，双栈混部与渐进迁入过程中最容易踩中的四类兼容差异可以收束为下面这张对照表，迁移前建议逐项对照 `istioctl analyze` 输出核清：

| 混部或迁入场景 | Sidecar 模式既有行为 | Ambient（无 Waypoint）行为 | 推荐迁入与兜底处置 |
| :--- | :--- | :--- | :--- |
| L7 `AuthorizationPolicy` 与 JWT | 由目标 Pod Sidecar 完整评估方法、路径与 JWT | `ztunnel` 不解析 L7 字段；混入不支持的 L7 规则会按安全策略拒绝或报警 | 迁移前先部署并绑定 `Waypoint`，再去除旧 Sidecar 注入 |
| Sidecar 与 Ambient 跨栈互调 | Envoy 之间走标准 Istio mTLS | 现代 Sidecar 支持经控制面探测协商 HBONE `15008` 与 `ztunnel` 互通 | 确认存量 Sidecar 版本与 Ambient 控制面兼容后再开双栈 |
| StatefulSet / Headless 直连 | Sidecar 入站规则按 Pod 全端口生效 | 默认 `waypoint-for: service` 仅拦 Service VIP，直连 Pod IP 会绕过 | 有直连 L7 策略需求时改用 `waypoint-for: workload` 或 `all` |
| 服务端先发包协议（如 MySQL） | 依赖 `appProtocol` 或端口命名识别 | 挂载 `Waypoint` 后若未显式声明协议可能触发嗅探阻塞 | 提前为 TCP 端口补齐 `tcp-*` 命名或 `appProtocol: tcp` |

如上表所示，**双栈混部迁入 Ambient 时，没有挂载 Waypoint 的目标工作负载只执行 L4 策略。** 尤其是第一行与第三行这两个线上高频盲区：第一行提醒你，如果某个存量服务原本挂着一条带 `paths`、`methods` 或 `requestPrincipals` 的授权策略，千万不要在没挂 `Waypoint` 的情况下直接去掉 Sidecar 注入——要么先在对应命名空间通过 Gateway API 拉起 `Waypoint` 把七层策略平稳接过去，要么把纯四层可表达的条件精简到 `principals` 与 `ports` 之内；第三行则直接关系到 Kafka、etcd、Redis Cluster 以及所有依赖 Headless Service DNS 直接解析单个 Pod IP 通信的有状态集群——只要你给它们挂的是默认 `istio.io/waypoint-for: service`，业务客户端绕开 ClusterIP 直打 Pod IP 时根本不会经过 `Waypoint`，相关七层策略和路由统计都会安静地失效，唯有将范围明确调整为 `workload`（或保留它们在纯 L4 `ztunnel` 保护下）才能消除预期差。

在实际推进平滑迁移与生产运维时，还有三个直接决定「能不能扛住高峰、出事能不能秒回退」的工程细节需要提前落进变更 Runbook 里：

第一是 `Waypoint` 自身的容量规划与挂载优先级。你可以把 `istio.io/use-waypoint` 标签同时贴在命名空间上作为默认七层网关，也可以只贴在某一个热点 `Service` 或单个 `Deployment` Pod 上做局部覆写，优先级遵循「工作负载/服务级标签覆盖命名空间级标签」。如果某个命名空间里混杂着大量高吞吐无状态微服务和极少数低 QPS 管理后台，更聪明的做法是只给需要灰度或七层鉴权的那几个 `Service` 绑定 `Waypoint`，避免无谓的流量全部绕道多走一跳。同时，既然 `Waypoint` 已经变成独立的 `Deployment`，就应该像对待核心入口网关一样为它单独配置多副本反亲和性、`PodDisruptionBudget`（PDB）和基于 CPU/连接数的 `HorizontalPodAutoscaler`（HPA），防止某个业务突发促销流量把整命名空间的共享 `Waypoint` 打成瓶颈。

第二是观测排障与可回退演练。在 Sidecar 时代，值班同学习惯了「出了 `503` 就去查业务 Pod 的 `istio-proxy` 日志」；切到 Ambient 之后，一次经过七层治理的请求横跨源端 `ztunnel`、`Waypoint` 与目的端 `ztunnel` 三段，排查时需要先在 `ztunnel` 日志确认 HBONE 建连与 L4 授权有没有拦截，再到 `Waypoint` 的 Envoy 访问日志里定位 HTTP 状态码和 `RESPONSE_FLAGS`。

第三是清晰的无损回退出口。万一某个老旧中间件在迁入 Ambient 后暴露出罕见的协议兼容性问题，平台团队必须能在几分钟内退回纯原生网络或传统 Sidecar，下面这组命令展示了针对单个命名空间或单个工作负载的最小回退动作：

```bash
# 1. 将异常命名空间快速移出 Ambient L4 接管（仅摘除标签并由 istio-cni 清理 Pod 内劫持规则，无需重启 Pod）
$ kubectl label namespace legacy-app istio.io/dataplane-mode-
$ kubectl label namespace legacy-app istio.io/use-waypoint-

# 2. 若需将该个别工作负载切回传统 Sidecar，重新开启注入标签并触发滚动重建
$ kubectl label namespace legacy-app istio-injection=enabled
$ kubectl rollout restart deployment -n legacy-app

# 3. 确认 ztunnel 已从本地监听队列摘除该命名空间工作负载，且无残留重定向注解
$ istioctl ztunnel-config workloads -n istio-system | grep legacy-app || echo "already removed"
```

把上面这套回退动作提前放进演练清单里走一遍，团队才有底气从低风险无状态命名空间起步，按「纯 L4 试水 → 挂 `Waypoint` 回归七层 → 摘除旧 Sidecar 注入」的稳健节奏完成存量演进，而不至于在深夜变更时陷入进退两难。

## 四条数据面路线的坐标系：Sidecar、Ambient、gRPC Proxyless 与 Cilium eBPF 选型判据

把传统 Sidecar 和新兴的 Ambient Mesh 放到一起讲透之后，如果你把视野放宽到整个现代云原生网络生态，其实在服务网格数据面究竟该摆在哪里这个问题上，业界前后一共跑出了四条主流技术路线。

除了我们已经熟悉的 Istio/Linkerd Sidecar 模式和 Istio Ambient Mesh 之外，还有两条同样在特定大规模生产场景里大放异彩的路线不容忽视：

第三条路线是 gRPC Proxyless（无代理 xDS 直连模式）。

如果说 Sidecar 把治理逻辑从应用移到旁路容器，那么 gRPC Proxyless 则是让治理逻辑沿着钟摆再次摆回应用库内部——但这一次不再是各家各自发明私有协议的胖客户端 SDK，而是由 gRPC 官方库（覆盖 Go、Java、C++ 等主流栈）直接内置一套标准 xDS 客户端。

当你给 Pod 打上特定注解并把服务调用地址写成 `xds:///inventory.prod.svc.cluster.local:8080` 时，业务进程里的 gRPC 运行时直接跟 `istiod` 建立 ADS 连接拉取 CDS/EDS/RDS 与 SDS 证书，并在内存里直接完成客户端负载均衡、权重分流、超时熔断与原生 mTLS 握手——数据包离开业务进程后直达对端业务进程，代理进程数彻底降为零，代理延迟和代理内存也一并归零。

听起来像是完美银弹？代价同样摆在明面上：首先，它死死绑定在 gRPC over HTTP/2 协议以及拥有完善 xDS 实现的那几种语言上，一旦系统里混进了普通 HTTP/1.1 REST 服务、Python 脚本或者第三方二进制组件就立刻失灵；其次，当需要修复漏洞或支持新 xDS 特性时，老熟人「升级所有业务依赖库并重新发版」的 SDK 升级螺旋又回来了；最后，它天然只支持基础均衡、路由与有限容错，像复杂的 HTTP 镜像、Wasm 插件或统一边车级指标依然得靠业务自行集成 OpenTelemetry 库来补齐。

第四条路线则是近年来声势极盛的 Cilium eBPF 路线（内核态数据面 + 节点 Envoy）。

如果说 Ambient Mesh 靠 `istio-cni` 加 Rust 进程 `ztunnel` 把四层底座留在用户态，Cilium 则更激进地选择直接利用 Linux 内核里的 eBPF 字节码程序（结合我们在 [[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|16 Service、EndpointSlice 与 kube-proxy]] 剖析过的 eBPF 负载均衡原理）：在 L3/L4 层完全跳过臃肿的 `iptables` 与多次网络协议栈折返，直接在内核 `sockops`/`tc` 挂载点上完成极速连接负载均衡、L4 网络策略校验以及基于 WireGuard 或内核 IPsec 的透明传输加密；只有当某条规则明确声明需要七层 HTTP/gRPC 解析或深度限流重试时，Cilium 才把数据包通过内核重定向递交给每台节点上常驻的一只共享 Envoy 代理实例处理。

这条路线把四层转发路径压榨到了物理学意义上的极致，但它的约束同样非常刚性：第一，它与集群底层 CNI 网络插件强绑定，已经稳定跑着 Calico 或云厂商原生 VPC CNI 的大规模存量集群，为了上服务网格而整网替换底层 CNI 的风险和迁移成本极高；第二，它对宿主机 Linux 内核版本和 BPF 特性矩阵有硬要求（通常需要 5.10 以上现代内核才能发挥全部 socket 直通威力），而且所有七层复杂流量规则的生态厚实度与 Istio CRD 工具链相比仍有各自侧重；第三，一旦内核态 eBPF 映射表出现异常，传统靠 `iptables-save` 和普通抓包的排障习惯就会失效，要求团队具备 `cilium monitor`、`bpftool` 等内核级排障技能。

顺便提一句经常被问到的 Linkerd 路线：Linkerd 依然坚定站在「每 Pod Sidecar」阵营里，但它选择用极致克制的 Rust 编写专属微代理 `linkerd2-proxy`（单 Pod 仅占十几 MiB 内存、舍弃通用扩展换取极致简单与低延迟）。这其实点明了选型时的一个重要认知区分：Ambient 改变的是代理的物理摆放形态，而 Linkerd 优化的是代理自身的进程重量，两者回应的是同一笔账单里的不同科目；至于曾经试图靠 SMI 规范标准另起炉灶的 Open Service Mesh（OSM）在 2023 年宣布退役的历史，则向所有基础设施选型者证明了一个冷酷事实：决定服务网格存活的壁垒从来不是规范文档写得多漂亮，而是真实生产踩坑案例与生态兼容的复利厚度。

为了方便你在架构评审会上做横向对比，我把 Sidecar、Ambient Mesh、gRPC Proxyless 与 Cilium eBPF 这四条主流数据面路线的核心特征和边界全部收进了下面这张对比矩阵里。

| 评估维度 | Sidecar（Istio / Linkerd） | Ambient Mesh（Istio 1.24+ GA） | gRPC Proxyless（xDS 直连） | Cilium eBPF 路线 |
| :--- | :--- | :--- | :--- | :--- |
| 治理逻辑物理位置 | 每个业务 Pod 旁独立代理容器 | 每节点共享 `ztunnel` + 按需 `Waypoint` | 直接嵌入业务进程的 gRPC 运行时库 | Linux 内核态 eBPF + 每节点共享 Envoy |
| L4 与 L7 处理路径 | 全流量经每跳双代理，L4/L7 捆绑 | L4 走 `ztunnel`（HBONE），L7 按需绕 `Waypoint` | L4/L7 均在应用库内部直连完成 | L4 在内核态直转，L7 递交节点 Envoy |
| 延迟与资源开销模型 | 资源 `O(Pod)` 线性，L7 稳定两跳 | L4 资源 `O(Node)` 集约，L7 多经 `Waypoint` 一跳 | 零代理内存与延迟增量（最优性能） | L4 内核直转性能极高，无每 Pod 边车 |
| 加密与安全信任边界 | 细粒度 Pod 级私钥与 SPIFFE 边界 | 节点级共享 `ztunnel` 代理持有工作负载证书 | 应用进程各自持有 TLS 证书 | 基于节点 WireGuard/IPsec（偏传输非工作负载签名）或 SPIFFE |
| 协议与语言限制 | 完全协议与语言无关（通用覆盖） | 完全语言无关，透明适配 TCP/HTTP/gRPC | 强绑定 gRPC/HTTP2 与有限语言栈（Go/Java/C++） | 协议无关，但强绑定 Cilium 作为集群 CNI |
| 代理升级运维半径 | 需滚动重启全集群业务 Pod | `ztunnel` 与 `Waypoint` 独立无感升级 | 需推动全部业务升级 SDK 并重新发布 | 升级节点 DaemonSet 与内核特性（需关注长连接保持） |

对照上面这张横向表，**没有哪一条技术路线能够同时把「隔离细粒度」「转发零开销」「全语言无侵入」和「运维零成本」全部占全**；架构选型的本质，是在你集群规模、延迟预算、安全合规和团队承接力这几个维度里挑出最不疼的那组代价。

为了让这套判断直接落地成你的团队可执行动作，我们可以用下面这张涵盖五个硬约束与筛选维度的决策流程图来走一遍真实选型路径。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    Q0["评估引入或重构服务网格"] --> Q1{"核心多语言治理或零信任诉求是否真实存在"}
    Q1 -->|"否"| R0["暂不上网格：使用 K8s Service / Gateway API 与轻量应用库"]
    Q1 -->|"是"| Q2{"强合规要求 Pod 级私钥隔离或依赖定制 Envoy Wasm"}
    Q2 -->|"是"| R1["采用 Sidecar 模式<br/>先落实 Sidecar CRD 裁剪与原生 Sidecar"]
    Q2 -->|"否"| Q3{"是否纯 gRPC 同构栈且极度厌恶任何额外延迟"}
    Q3 -->|"是"| R2["评估 gRPC Proxyless xDS 直连<br/>其余少量边缘流量走网关"]
    Q3 -->|"否"| Q4{"集群底层 CNI 是否已是稳定运行的 Cilium"}
    Q4 -->|"是"| R3["对比评估 Cilium Mesh 与 Istio Ambient<br/>看重 L4 极致性能可优先 Cilium"]
    Q4 -->|"否"| Q5{"集群规模是否达到千级以上或饱受 Sidecar 升级重负"}
    Q5 -->|"是"| R4["优先试点 Istio Ambient Mesh<br/>按命名空间先开 L4 ztunnel 再按需挂 Waypoint"]
    Q5 -->|"否"| R1

    classDef judge fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef act fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef stop fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class Q0,Q1,Q2,Q3,Q4,Q5 judge
    class R1,R2,R3,R4 act
    class R0 stop
```

图 5 服务网格四条数据面技术路线的五维决策判断流程

从上图中不难看出，选型决策一定要把硬约束摆在最前面，千万别把「新架构看起来很酷」当成推翻稳定环境的理由：

如果你们团队是初次引入服务网格、Pod 总量在几百到一两千规模、或者业务合规明文要求私钥材料绝不能跨工作负载节点共享，老老实实采用经过 KEP-753 原生 Sidecar 和作用域调优后的传统 Sidecar 依然是最稳妥的答案；相反，如果你的集群已经迈向千级甚至万级 Pod 规模、每个月都在为全网滚动重启修补 Envoy CVE 焦头烂额、且业务大部分只需要东西向 L4 零信任加密，那么先挑非核心命名空间试点部署 Istio Ambient Mesh 几乎能带来立竿见影的成本下降。

更务实的一点在于，在现代 Istio 控制面之下，**这几条路线根本不是非此即彼的站队，完全可以按命名空间甚至工作负载粒度在同一座集群里和平共存。**

你可以把最核心、多租户隔离要求最苛刻的支付与账务命名空间继续留在 Sidecar 模式；把占据集群数量八成的长尾微服务和纯 TCP 中间件全部迁入 Ambient 模式只开启 `ztunnel`（其中有灰度发布需求的再额外挂上一只 `Waypoint`）；甚至把少数几条对延迟苛刻到微秒级的高频内部 Go gRPC 链路切换到 Proxyless 直连模式——控制面 `istiod` 会统一替这几类形态签发同一信任域下的 SPIFFE 证书并做无缝互通，唯一需要平台团队守住的工程纪律，是在面板层把不同模式吐出的监控指标统一映射成相同的黄金口径，并定期组织跨模式混合链路的故障演练。

## 总结

在今天这篇文章中，我为你详细讲解了传统 Sidecar 服务网格在真实生产环境下的四笔性能与运维账单，并沿着第一性原理拆解了以 Istio Ambient Mesh、gRPC Proxyless 和 Cilium eBPF 为代表的多条下一代数据面演化路线。

回顾全文推演主线，我们先替 Sidecar 模式算清了四笔避不开的硬账：每次调用多穿两次 `iptables` 劫持、四次回环栈和两轮完整 TCP/TLS 的尾延迟账，按 Pod 数线性增长的百 MiB 级内存与装箱密度资源账，按 `Worker × 上游服务` 呈平方膨胀的百万级连接与 EDS 重建风暴账，以及每一次 Envoy CVE 补丁都必须滚动重建全网业务 Pod 的运维重负；接着我们用「路径冗余 vs 模型约束」拆解了优化边界，先通过 `Sidecar` CRD 作用域收窄与统计裁剪压榨出一半存量红利，随后把目光转向真正打破模型约束的 Ambient Mesh——用节点级 Rust 守护进程 `ztunnel` 配合 `istio-cni` Pod 内重定向与 `15008` 端口上的 HTTP/2 `CONNECT` HBONE 加密隧道接管全网 L4 零信任底座，再通过标准 Gateway API 按需拉起独立扩缩与无感升级的 `Waypoint` 代理承接 L7 治理，同时也客观算清了「信任边界从 Pod 上移到节点」以及「L7 路径多一跳」这两项必须付出的架构让渡；最后，我们把 Sidecar、Ambient、gRPC Proxyless 与 Cilium eBPF 放进同一张选型坐标系，明确了按规模、语言栈、安全合规和 CNI 存量做混合分治的落地准则。

到此为止，整套《服务网格》专栏的七篇主体内容已经全部走完：从治理逻辑为何走出业务代码，到控制面编译、Envoy 转发引擎、流量发布、零信任安全、可观测体系，再到今天这笔成本账单与数据面演进路线，服务网格的技术版图已经完全拼齐。工程世界从来不存在一劳永逸的免费架构，复杂性也不会凭空消失，它只是沿着硬件、内核、边车与控制面之间的物理约束不断寻找当下最划算的安放位置；而看懂了这些账单与边界的你，已经具备了在自己的生产集群里做出冷静、可验证技术决策的全部底气。

## 参考资料

1. Istio Official Documentation, *Ambient Mode Architecture (`ztunnel`, `waypoint`, `HBONE`)*: https://istio.io/latest/docs/ambient/architecture/
2. Istio Official Blog, *Istio 1.24 Release Announcement & Ambient Mesh General Availability* (2024-11): https://istio.io/latest/blog/2024/ambient-reaches-ga/
3. Istio Official Documentation, *HBONE Protocol Specification & In-Pod Redirection*: https://istio.io/latest/docs/ambient/architecture/hbone/
4. Istio Official Documentation, *Sidecar Resource Configuration & Performance Best Practices*: https://istio.io/latest/docs/ops/best-practices/traffic-management/
5. Istio Official Documentation, *Proxyless gRPC Service Mesh with xDS*: https://istio.io/latest/docs/ops/deployment/proxyless/
6. Cilium Official Documentation, *Cilium Service Mesh & eBPF Datapath*: https://docs.cilium.io/en/stable/network/servicemesh/
7. Linkerd Official Documentation, *Why Rust & `linkerd2-proxy` Architecture*: https://linkerd.io/2020/12/03/why-linkerd-doesnt-use-envoy/
