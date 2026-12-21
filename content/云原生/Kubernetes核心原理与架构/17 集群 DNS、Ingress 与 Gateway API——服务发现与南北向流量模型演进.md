---
title: "17 集群 DNS、Ingress 与 Gateway API——服务发现与南北向流量模型演进"
date: 2026-12-16
tags: [Kubernetes, 云原生, 网络, 安全, 故障排查]
keywords: [CoreDNS, ndots, NodeLocalDNSCache, NetworkPolicy, Ingress, GatewayAPI, GatewayClass, HTTPRoute, ReferenceGrant]
aliases: [集群DNS与Ingress与GatewayAPI, Kubernetes服务发现与南北向流量]
---

# 17 集群 DNS、Ingress 与 Gateway API——服务发现与南北向流量模型演进

**摘要：**

拿到了 `Service` 分配的稳定 `ClusterIP` 之后，整个集群的通信模型其实还缺最后三块拼图：应用如何通过可读的服务名字自动找到这个 `ClusterIP`，集群内部默认全连通的网络怎样加上访问边界，以及集群外部的 HTTP/gRPC 请求如何按域名和路径准确分发到内部服务。本文沿着「CoreDNS 内存订阅与 Headless 解析 → `ndots:5` 放大陷阱与 `NodeLocal DNSCache` → `NetworkPolicy` 白名单语义与 CNI 落地边界 → 传统 `Ingress` 十年注解碎片化窘境 → `Gateway API` 三权分立与跨命名空间隔离」这条因果链，为你彻底讲透服务发现、东西向策略控制与南北向七层路由的演进脉络。文章先澄清 CoreDNS `plugin.cfg` 编译链序与 `Corefile` 的关系，推演 `StatefulSet` Headless 与 SRV 解析及 `ndots:5` 如何制造四到五倍无效 UDP 查询并冲垮 `conntrack`；随后拆穿 `NetworkPolicy` 在缩进、空选择器和 Flannel 静默不生效上的常见事故，剖析 `Ingress` 路径匹配边界与 `404`/`502`/`503`/`504` 根因定位，最后通过完整的 `GatewayClass`、`Gateway`、`HTTPRoute` 与 `ReferenceGrant` 声明剖析现代南北向入口如何替代私有注解，并界定其与服务网格的分工边界。

## CoreDNS 集群服务发现：从 Watch API 对象到 Headless 解析

今天我和你分享的主题是：Kubernetes 集群内的 DNS 服务发现机制、`NetworkPolicy` 安全隔离边界，以及南北向七层流量模型如何从传统 `Ingress` 演进到现代标准 `Gateway API`。

[[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|在上一篇文章中]]，我们费了很大力气才靠 `Service` 和 `EndpointSlice` 为易变的 Pod 群立起了一座稳定不动的 `ClusterIP` 虚拟门牌。

不过，对于每天写业务代码的开发者来说，如果在配置文件里直接写死 `10.96.7.21` 这串数字 IP，照样会遇上大麻烦：只要测试、预发、生产三套环境里的 Service 重建一遍，或者网段规划不同，这串地址就全变了。我们总不能让应用每次启动都自己猜 IP，而是必须有一套能把 `ordersvc` 这种可读名字自动翻译成 `10.96.7.21` 的集群内部地址簿。

这就是集群 DNS 存在的全部理由。**在 Kubernetes 体系里，DNS 并不是一个可有可无的外挂查询服务，而是整个 `Service` 抽象能够闭环落地的最后一块拼图。**

早在 Kubernetes 1.12 之前，负责这块拼图的组件名叫 KubeDNS，那是一个把 `kubedns`（Go 进程，负责 Watch API 生成记录）、`dnsmasq`（C 进程，负责缓存）和 `sidecar`（健康检查探针）硬塞进同一个 Pod 里的「三进程缝合方案」。在真实高并发集群里，因为 `dnsmasq` 的缓存与 `kubedns` 的内存更新之间隔着进程边界和缓存刷新延迟，经常出现新创建的 Service 刚上线、部分 Pod 却连续几十秒解析不到它的尴尬故障，外加三个进程各自独立的内存泄漏隐患，运维团队苦不堪言。

从 Kubernetes v1.12 起全面接棒成为官方标配的 CoreDNS，用一套极其优雅的 Go 语言单进程插件链架构彻底终结了这段历史：它不再在几个进程之间倒腾数据，而是把「监听集群状态」「本地内存缓存」「上游公网转发」「指标暴露」「防环路检测」统统做成了一个进程内的标准化插件。

我们可以直接看一眼线上集群 `kube-system` 命名空间里一份最经典的 `coredns` ConfigMap `Corefile` 配置：

```text
.:53 {
    errors
    health {
       lameduck 5s
    }
    ready
    kubernetes cluster.local in-addr.arpa ip6.arpa {
       pods insecure
       fallthrough in-addr.arpa ip6.arpa
       ttl 30
    }
    prometheus :9153
    forward . /etc/resolv.conf {
       max_concurrent 1000
    }
    cache 30
    loop
    reload
    loadbalance
}
```

读懂这份配置的时候，有一个几乎九成工程师都会猜错的隐藏坑点必须提前点破。**在 `Corefile` 里把 `kubernetes` 写在 `cache` 前面，绝对不代表运行时先查 `kubernetes` 再进 `cache`。**

与直觉相反，`Corefile` 里写出来的行顺序仅仅决定了「当前服务器块启用了哪些插件、分别传什么参数」，而所有插件真正在请求管道里从上到下执行的顺序，早在 CoreDNS 编译打包的那一刻就被源码根目录的 `plugin.cfg` 清单死死钉死了：在官方默认编译序里，`cache` 稳稳排在 `kubernetes` 和 `forward` 之前，`loop` 排在 `forward` 之前，`kubernetes` 排在 `forward` 之前。如果你想往链路里插一个自己编译的审计或过滤插件，只改 `Corefile` 的行位置毫无用处，必须调整 `plugin.cfg` 重新编译二进制。

而且这个插件链条采用的是双向嵌套中间件模型：每个插件收到查询后既可以直接就地应答并截断往后传递（比如 `kubernetes` 插件命中 `cluster.local` 后立即返回答案），也可以调用下一站 `ServeDNS` 并在回程路径上截获响应做后处理（比如 `cache` 在回程把答案写入缓存、`loadbalance` 在回程把多条 A 记录洗牌打乱）。

另外留意上面配置里的几个关键生产参数：`health { lameduck 5s }` 确保 CoreDNS Pod 收到终止信号后继续扛 5 秒完成在途查询再退出，防止滚动更新闪断；`pods insecure` 让 `<ip-连字符>.<ns>.pod.cluster.local` 格式的 Pod 域名免查 API 直接推算返回；`ttl 30` 控制集群记录默认下发给下游的缓存生存期；暴露在 `9153` 端口上的 `prometheus` 则是容量预警核心指标源；而 `kube-system` 下的 `kube-dns` Service 默认死死占住集群网段第二个地址 `10.96.0.10`，由于全集群每个 Pod 的配置都写死了这串 IP，因此切忌随意删改重建 `kube-dns` Service 对象（否则旧 Pod 挂载的 `/etc/resolv.conf` 瞬间失联）。

同样需要注意的是 CoreDNS 的容量弹性规律：它的请求压力并不只跟着业务 QPS 走，而是强烈跟着集群节点数和 Pod 数量线性增长，因此标准生产做法是配合 `PodDisruptionBudget` 保护至少一个副本存活，并由 `cluster-proportional-autoscaler` 按集群节点与核数自动横向扩缩（业界常见基线是每增加 `16` 个节点或 `256` 个核心增配一个副本），避免扩容节点后 DNS 默默变成单点瓶颈。

我把一次 DNS 查询进入 CoreDNS 之后，按 `plugin.cfg` 编译序穿过双向插件管道以及 `kubernetes` 插件内部订阅 API Server 的真实工作流画在了下面这张图里：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    API["kube-apiserver<br/>Service / EndpointSlice"] -->|"List-Watch 增量推送"| KP["kubernetes 插件<br/>内存维护 cluster.local 记录"]

    Q["Pod 发来 DNS UDP/TCP 请求"] --> C_IN["1. cache 插件入口<br/>命中缓存则直接返回"]
    C_IN -->|"缓存未命中"| K_IN{"2. 是否属于 cluster.local?"}
    K_IN -->|"是"| KP
    KP -->|"就地应答记录 / NXDOMAIN"| C_OUT["4. cache 在回程写缓存<br/>并经 loadbalance 洗牌"]
    K_IN -->|"否（外部域名）"| LOOP["3. loop 检测后转 forward<br/>发往宿主机 /etc/resolv.conf 上游"]
    LOOP --> C_OUT
    C_OUT --> RESP["返回应答报文给 Pod"]

    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef pipe fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class API,KP api
    class C_IN,K_IN,LOOP,C_OUT pipe
    class Q,RESP ok
```

图 1 CoreDNS 按 plugin.cfg 固定链序处理查询与 Watch API Server 数据流

从上图中不难看出 CoreDNS 高性能且无同步延时的核心设计：`kubernetes` 插件内部直接运行着我们在 [[云原生/Kubernetes核心原理与架构/08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列|List-Watch 与 Informer 架构]] 讲过的共享订阅器，持续 Watch 全集群的 `Service` 和 `EndpointSlice` 对象。当应用请求过来时，CoreDNS 根本不去现查 API Server，而是直接从本进程内存索引里毫秒级算出答案，从而彻底消除了 KubeDNS 时代的多进程缓存撕裂。

而取决于 `Service` 定义的不同形态，CoreDNS 内部给出的 DNS 解析答案会走上完全不同的分支：

| Service / 对象形态 | 标准集群 FQDN 格式 | CoreDNS 返回记录与解析行为 | 适用场景与关键注意边界 |
| :--- | :--- | :--- | :--- |
| 普通 `ClusterIP` Service | `<svc>.<ns>.svc.cluster.local` | 返回单条 `A` / `AAAA` 记录指向固定 `ClusterIP` | 绝大多数集群内部服务调用，配合 `kube-proxy` 负载均衡 |
| `Headless` Service（`clusterIP: None`） | `<svc>.<ns>.svc.cluster.local` | 返回当前全部就绪 Pod IP 的多条 `A` 记录 | 客户端自均衡（如 gRPC）或成员发现；受 `loadbalance` 打乱顺序 |
| `StatefulSet` + `Headless` Pod | `<pod>.<svc>.<ns>.svc.cluster.local` | 返回精确对应某只具体实例（如 `mysql-0`）的唯一 Pod IP | 有状态集群主从识别；需配 `publishNotReadyAddresses` 才解析未就绪态 |
| `ExternalName` Service | `<svc>.<ns>.svc.cluster.local` | 返回一条 `CNAME` 记录指向外部真实域名 | 将外部数据库纳入集群统一命名；不经过转发与健康检查 |
| 端口服务发现（SRV 记录） | `_<port>._<proto>.<svc>.<ns>.svc.cluster.local` | 返回目标主机名与真实端口号 | 客户端需从 DNS 读动态端口时使用；要求 Service 端口显式命名 |

在集群里用 `dig` 实际查询一条 Headless Service（例如 `mysql`）和它的 SRV 端口记录，你会直观看到它和普通 ClusterIP Service 返回结果的截然不同：

```bash
$ kubectl exec -n order debug-pod -- dig +short mysql.order.svc.cluster.local
10.244.1.11
10.244.2.15
10.244.3.22

$ kubectl exec -n order debug-pod -- dig +short SRV _mysql._tcp.mysql.order.svc.cluster.local
0 33 3306 mysql-0.mysql.order.svc.cluster.local.
0 33 3306 mysql-1.mysql.order.svc.cluster.local.
0 33 3306 mysql-2.mysql.order.svc.cluster.local.
```

结合我们在 [[云原生/Kubernetes核心原理与架构/10 深入理解 StatefulSet——拓扑状态、Headless Service 与存储状态持久化|深入理解 StatefulSet]] 中拆解的有状态实例稳定性，这里有两处 Headless 生产坑点必须盯紧：

第一，如果一个分布式集群（如 etcd 或主从数据库）在冷启动阶段互相等着对方的 `readinessProbe` 变绿才能加入选举，那就必须把 Headless Service 的 `spec.publishNotReadyAddresses` 设为 `true`，让还没通过探针的 `mysql-1.mysql` 也提前出现在 CoreDNS 的应答里，否则整组有状态副本会集体卡在引导死锁里；同时注意在普通 `Service` 上如果忘了给端口命名（`ports[].name`），CoreDNS 就不会为它生成上面第二条命令看到的 `SRV` 记录。

第二，CoreDNS 的 `loadbalance` 插件虽然会在返回多条 `A` 记录时贴心地做一次随机洗牌，可如果客户端使用的是历史版本的 Java JVM（早期默认把 `networkaddress.cache.ttl` 设为永久缓存直到重启）或者只会在进程启动时查一次 DNS 就死死盯住列表第一条 IP 的自研连接池，那么就算后端扩了十倍副本、旧 Pod 被杀掉，流量依然会死脑筋地一直砸向同一个失效老地址——因此使用 Headless 时必须确认客户端 SDK 内置了定期重解析（如 gRPC `dns:///` resolver）和单实例连接重试能力。

## ndots:5 的查询放大陷阱与 NodeLocal DNSCache 解法

明白了 CoreDNS 在服务器端怎么干活之后，我们再来看一次 DNS 查询在客户端 Pod 内部到底经历了什么——也正是在这看似不起眼的两步之间，隐藏着 Kubernetes 集群里造成「DNS 解析莫名变慢、CoreDNS CPU 莫名飙高、宿主机 `conntrack` 莫名被打爆」的头号元凶。

先打破一个常见误区：容器里的 `/etc/resolv.conf` 并不是你在打包镜像时塞进去的，而是 `kubelet` 在节点上创建容器的时候，根据 Pod `spec.dnsPolicy` 与 `spec.dnsConfig` 现算现生成再挂载进容器内部的（因此你在运行期进容器手改这个文件没有用，Pod 一重建就会还原）。

在默认策略 `dnsPolicy: ClusterFirst` 下，随便进到 `order` 命名空间的一只业务 Pod 里敲下 `cat /etc/resolv.conf`，你看到的几乎永远是下面这三行铁板配置：

```text
$ kubectl exec -n order order-api-7f8b -- cat /etc/resolv.conf
search order.svc.cluster.local svc.cluster.local cluster.local
nameserver 10.96.0.10
options ndots:5
```

看着平平无奇对吧，可魔鬼就藏在最后那三个字母加数字里——`options ndots:5`。

在拆解 `ndots:5` 之前，你先把 `spec.dnsPolicy` 四个取值的边界一次记牢，免得日后掉进另一个静音陷阱：`ClusterFirst`（默认）会把解析配置指给 CoreDNS；`Default` 让 Pod 直接复制所在宿主机的解析文件，压根不走集群 DNS（节点换操作系统发行版行为就会漂移）；`None` 则是完全留白，交给用户自己在 `dnsConfig` 里从零手写。

最容易踩坑的是 `ClusterFirstWithHostNet`：一旦你在日志收集或监控 Agent 的 `DaemonSet` 里开了 `hostNetwork: true` 共用宿主机网络栈，默认 `ClusterFirst` 会静默退化成 `Default`，导致容器里死活解析不到集群内部服务名，只有显式声明 `ClusterFirstWithHostNet` 才能让它指回 `10.96.0.10`。另外要注意 `dnsConfig` 对 `nameservers` 和 `searches` 是「追加合并并去重」而非覆盖替换（最多允许写 3 个 `nameservers`；在 v1.28 之前的旧集群里 `search` 行还有较紧的数量与字符上限，超出会被静默裁掉并在事件里留下 `Search Line limits were exceeded` 告警），也就是说哪怕你追加了 `1.1.1.1`，它也排在 CoreDNS 后面，只有 CoreDNS 超时或 `SERVFAIL` 时才会轮到它，拿到 `NXDOMAIN` 是不会转问第二台的。

言归正传，这个默认写死的 `ndots:5` 到底干了什么坏事呢？

按照 Linux `glibc`/`musl` 解析器手册的规范，`ndots` 是一个门槛数字，用来判定「你传给我的域名究竟算『局部相对短名』还是『全局绝对域名』」：只要一个名字里包含的点号 `.` 数量严格小于 5 个（且末尾不带点），操作系统解析器就二话不说认为它是一个「还没写全的集群内部短名」，于是必须老老实实拿 `search` 列表里的三段搜索后缀逐个拼接上去试一遍；只有把三轮全试完并且都拿到 `NXDOMAIN`（不存在）报错之后，才肯在第四轮把原封不动的名字拿去当绝对域名查。

为什么 Kubernetes 当年要拍脑袋定成 `5` 而不是 `2` 呢？因为一个标准集群完整域名 `ordersvc.order.svc.cluster.local` 一共有 `4` 个点；为了让开发者就算偷懒只写 `ordersvc.order.svc`（`3` 个点）或者 `ordersvc.order`（`1` 个点）也能在补上 `cluster.local` 或 `svc.cluster.local` 之后解析成功，设计者干脆把门槛抬到了「小于 5 个点统统先走搜索域」。

便利了内部短名写法，换来的代价却令人瞠目。**默认的 `ndots:5` 给集群里每一次访问外部域名的解析请求，硬生生套上了 4 到 5 倍的无效查询放大税。**

不信我们直接把 `api.example.com` 放进放大镜底下数一遍：它只有 `2` 个点，远远小于 `5`。当业务代码调用 `getaddrinfo("api.example.com")` 时，容器里的解析器首先会拼出下面三个注定不存在的荒诞名字发给 CoreDNS：

1. 第一轮查询：`api.example.com.order.svc.cluster.local`（CoreDNS 白忙一圈回 `NXDOMAIN`）。
2. 第二轮查询：`api.example.com.svc.cluster.local`（CoreDNS 再白忙一圈回 `NXDOMAIN`）。
3. 第三轮查询：`api.example.com.cluster.local`（CoreDNS 又白忙一圈回 `NXDOMAIN`）。
4. 第四轮查询：终于老老实实按绝对名查 `api.example.com`，由 CoreDNS 转发给上游公网 DNS 才拿到真实 IP。

而且这还远没有结束，更准确的账还在后头：如果集群同时还往 `dnsConfig.searches` 里追加了一两个企业内网域，或者现代容器镜像开启了双栈支持（Linux `glibc` 默认同时并发发出 `IPv4 A` 记录和 `IPv6 AAAA` 记录两条查询），那么一次简简单单的外部域名请求在抓包里就变成了 `(3 + 1) × 2 = 8` 条（含自定义搜索域甚至达 `10` 条，整整 `4` 至 `5` 倍放大）UDP 报文。

更致命的是，每一轮发出一个 UDP 数据包到 `10.96.0.10:53`，都会经过上篇讲过的 `kube-proxy` DNAT，在宿主机的 `nf_conntrack` 表里硬生生建出一张默认存活 `180` 秒（或至少 `30` 秒）的 UDP 伪流记录，在外部调用密集的集群里分分钟就能把 `conntrack` 表和 CoreDNS 副本一起拖入高延迟甚至表满丢包泥潭；同时在并发发送 A 与 AAAA 请求且复用同一个 UDP socket 时，一旦其中一条包在 `conntrack` 竞态中丢了，glibc 解析器就会触发默认的 `timeout: 5` 秒死等，表现成极具欺骗性的「偶尔慢整整 5 秒或 10 秒，随后又秒通」。还要记住的是，即使 CoreDNS 开了 `cache 30` 对 `NXDOMAIN` 做了否定缓存，那也只是省了往上游转发的请求，Pod 到 CoreDNS 的前三轮 UDP 往返与连接跟踪占用依然一分没少。

下面这张图完整对比了默认 `ndots:5` 的多轮无效查询泥潭，与在每节点旁挂缓存代理之后的清晰路径：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph OLD["默认路径：ndots=5 放大与 conntrack 拥堵"]
        APP1["Pod 查 api.example.com<br/>(2 个点 < 5)"] -->|"1-3 轮拼 search 后缀<br/>各发 A + AAAA (6 次无效往返)"| KP1["kube-proxy DNAT<br/>每条 UDP 占 conntrack 表项"]
        KP1 -->|"3 次 NXDOMAIN + 1 次转发"| CORE1["中心 CoreDNS<br/>CPU 与 QPS 放大 4-5 倍"]
    end

    subgraph NEW["优化路径：FQDN / 调小 ndots / NodeLocal DNSCache"]
        APP2["Pod 查 api.example.com.<br/>或设 ndots:2"] -->|"直奔本节点链路本地 IP<br/>169.254.20.10:53"| NLC["NodeLocal DNSCache<br/>(iptables raw NOTRACK 免记 conntrack)"]
        NLC -->|"本地缓存命中（亚毫秒直回）"| APP2
        NLC -->|"缓存未命中：升级走 TCP 长连接"| CORE2["中心 CoreDNS<br/>QPS 锐减且无 UDP 丢包超时"]
    end

    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class APP1,KP1,CORE1 bad
    class APP2,NLC,CORE2 ok
```

图 2 默认 ndots:5 查询放大链路与 NodeLocal DNSCache 节点本地缓存优化路径对照

针对这座隐形的性能黑洞，业界沉淀了四档层层递进的优化手段，但每一档都有绝对不能忽视的使用前提与副作用：

第一档最省钱的做法，是在业务配置或代码里对所有外部域名加上末尾句点写死成绝对 FQDN，比如把 `https://api.example.com` 写成 `https://api.example.com.`。按照 DNS 协议规范，末尾带点的名字会被解析器直接当作完整绝对名跳过全部搜索域，只发一轮查询；代价是部分老旧 HTTP 客户端库或 TLS 证书校验（SNI 携带尾点导致域名匹配失败）以及配置文件格式化脚本可能不买账。

第二档做法是通过 Pod 的 `spec.dnsConfig.options` 把 `ndots` 下调为 `"2"`：

```yaml
spec:
  dnsPolicy: ClusterFirst
  dnsConfig:
    options:
    - name: ndots
      value: "2"
    - name: single-request-reopen
    - name: timeout
      value: "2"
```

上面这段配置同时干了三件漂亮的事：把 `ndots` 压到 `2`，意味着像 `api.example.com`（`2` 个点）这种外部域名直接走绝对查询，而同一命名空间短名 `ordersvc`（`0` 个点）与跨命名空间短名 `ordersvc.order`（`1` 个点）依然可以顺利走 `search` 补全；同时借助 `single-request-reopen`（发现同 socket 丢包立刻重开新 socket 重发，或者改用 `single-request` 串行发 A/AAAA）避开并发竞态超时，并用 `timeout: "2"` 把异常等死时间从 5 秒压缩到 2 秒。

**绝对不要盲目把 `ndots` 调成 `"1"`，否则含单个点的跨命名空间短名会先去问公网，不仅多走一轮延迟还极易引发同名解析污染。**

试想在 `ndots: 1` 下，你调用同集群跨命名空间的 `ordersvc.order` 时，因为它恰好有 `1` 个点不小于阈值，解析器会先把它当绝对域名发给公网或企业上游 DNS 问一圈；在域名资产丰富的企业内网里一旦碰巧存在同名记录，应用就会安静地连向一台错误的机器而不报任何错。

第三档是在 CoreDNS 侧开启 `autopath` 插件，让客户端只发一次原始查询、由 CoreDNS 在本机内存里替它挨个试完搜索域，从而省掉反复穿越网络往返的延迟，代价则是 CoreDNS 自身每次查询需付出额外 CPU 查表且依赖相对苛刻的 `pods verified` 反向状态同步。

第四档则是中大型（百节点以上）生产集群几乎必配的终极架构武器——`NodeLocal DNSCache`。在拆解它如何破局之前，我们先要把那个困扰无数工程师的「5 秒 DNS 超时」内核现场还原出来：Linux `glibc` 解析器在默认模式下会用同一个 UDP 套接字（即相同的源 IP 与临时源端口）并发往 `10.96.0.10:53` 发出 `A` 和 `AAAA` 两条查询，这两个数据包几乎同时落到节点不同 CPU 核心的 Netfilter `PREROUTING` 链上，此时各自还没来得及写完 `conntrack` 状态标记（均处于 `!IPS_CONFIRMED` 未确认态）。两个核心各自跑完 `nf_conntrack_in` 与 `nf_nat_setup_info` 选好后端 CoreDNS 并准备通过 `__nf_conntrack_confirm` 写进全局连接跟踪哈希表时，一旦遇到相同五元组竞争冲突或 `nf_conntrack` 表满，内核就会在没有任何报错回包的情况下静默丢弃其中一条 UDP 报文（在 `conntrack -S` 里表现为 `insert_failed` 计数上涨）；由于 UDP 没有握手也没有 `RST`，应用只能白白等满 `glibc` 默认的 `timeout: 5` 秒后才触发重试。

面对这个并发竞态与表满双杀，`NodeLocal DNSCache` 选择以 `DaemonSet` 形式在每台工作节点上跑起一个 `hostNetwork: true` 的本地 CoreDNS 缓存代理，在宿主机网络命名空间里创建一张名叫 `nodelocaldns` 的虚拟 `dummy` 接口并绑定链路本地地址 `169.254.20.10/32`，同时在 `raw` 表下发跳过连接跟踪的规则：

```bash
[root@node1 ~]# iptables -t raw -S | grep 169.254.20.10
-A PREROUTING -d 169.254.20.10/32 -p udp -m udp --dport 53 -j NOTRACK
-A OUTPUT -s 169.254.20.10/32 -p udp -m udp --sport 53 -j NOTRACK
```

这组看似简单的配置背后其实嵌套着四层精密的内核设计考量。第一层是选址隔离：`169.254.20.10` 属于 RFC 3927 保留的链路本地网段（`169.254.0.0/16`），宿主机路由表绝不会把它转发到三层网关离开当前节点，也不会与任何集群 `ClusterIP` 或 Pod 网段冲突，任意容器经 `veth pair` 发往这个地址的数据包都能直接命中本机 `LOCAL_IN` 交付给本地代理进程；不过部署时要留意 `kube-proxy` 模式差异——在 `iptables` 模式下 `10.96.0.10` 不落在任何网卡上，`node-local-dns` 可以同时绑定 `169.254.20.10` 与 `10.96.0.10` 实现无感接管，而在 `IPVS` 模式下 `kube-ipvs0` 已经占用了 `10.96.0.10/32`，此时就必须通过 `kubelet --cluster-dns=169.254.20.10` 让新建 Pod 直接指向链路本地地址。

第二层是 Netfilter 钩子卡位：`raw` 表在内核里的执行优先级是 `-300`（`NF_IP_PRI_RAW`），严格排在 `conntrack`（`-200`）和 `nat`（`-100`）之前；当数据包在 `PREROUTING` 与 `OUTPUT` 命中 `-j NOTRACK`（现代内核等价于 `CT --notrack`）后，内核会直接给这个 `sk_buff` 挂上特殊的 `UNTRACKED` 占位模板，等到流水线往下走到 `-200` 优先级时，`nf_conntrack` 模块一看标志就直接放行，既不查哈希表、不分配内核内存，更不会触发 `__nf_conntrack_confirm` 写表竞态。另外要注意双向与双网络模式的对称覆盖：对于普通隔离命名空间的 Pod，请求通过 `veth` 进入宿主机 `PREROUTING`（匹配目的地址 `169.254.20.10` 的 UDP 与 TCP `53` 端口），回包从宿主机 `OUTPUT` 发出（匹配源地址 `169.254.20.10` 的 `53` 端口）；而对于配置了 `hostNetwork: true` 且采用 `ClusterFirstWithHostNet` 的宿主机网络 Pod，请求直接从宿主机 `OUTPUT` 发出并在回环接口返回，所以规则必须同时在 `PREROUTING` 与 `OUTPUT` 覆盖进出两个方向的 `169.254.20.10` 与 UDP/TCP `53` 端口，才能确保宿主机监控 Agent 也不会掉回 `conntrack` 池里。

第三层则是很多自建脚本容易遗漏的防火墙与路由伴生边界：正因为打上了 `NOTRACK` 的包压根不进 `nf_conntrack`，它的连接状态永远不会变成 `ESTABLISHED,RELATED`；如果宿主机默认的 `filter` 表 `INPUT` 或 `FORWARD` 链写了「只放行已建立连接、其余默认丢弃」的基线规则，DNS 回包就会被防火墙直接拦死，因此 `node-local-dns` 在写入 `raw` 表规则的同时，必然还要配套在 `filter` 表为 `169.254.20.10` 的 `53` 端口（以及 `UNTRACKED` 态）补上显式 `ACCEPT` 规则。此外，启用 `NodeLocal DNSCache` 后也不要急着把集群原先的 `kube-dns` Service 删掉——当本地缓存未命中需要回源中心 CoreDNS（`10.96.0.10`）时，它正是靠 `force_tcp` 参数把回源查询强制升级为面向中心 Service 的持久 TCP 长连接，用可靠字节流和毫秒级重传彻底根除高并发 UDP 丢包与五秒超时的顽疾（在 Cilium eBPF 替代 `kube-proxy` 的环境里，`169.254.20.10` 不属于服务 VIP 映射表而直接走本地路由交付，回源 `10.96.0.10` 的 TCP 连接则走 eBPF Socket 直连中心 CoreDNS）。

还有一处极容易在上线 `NodeLocal DNSCache` 后立刻引爆的联动暗礁：如果你的业务命名空间恰好启用了 `NetworkPolicy` 严格限制 `Egress` 出向流量，并且之前只写了「放行前往 `kube-system` 命名空间标签的 `53` 端口」，切换成 `169.254.20.10` 之后所有 Pod 的 DNS 解析会在一秒内集体瘫痪——原因在于 `169.254.20.10` 挂在宿主机网络命名空间的 `nodelocaldns` 虚拟接口上，而不是某个带标签的 `kube-system` Pod IP，因此出向策略里必须额外追加针对 `169.254.20.10/32` 的 `ipBlock` 放行条目，随后在节点上执行 `iptables -t raw -L -v` 核对 `NOTRACK` 规则命中报文计数持续增长、且 `conntrack -S` 的 `insert_failed` 归零，才算真正验证通过。

日常定位 DNS 故障时，按「Pod 内配置 → libc 补全 → 直连 CoreDNS → 指标与抓包」四段逐层排查最为精准：

```bash
# 1. 在故障 Pod 内分别核对 resolv.conf、libc 解析（getent）与直连 CoreDNS（dig/nslookup）差异
$ kubectl exec -n order order-api-7f8b -- cat /etc/resolv.conf
$ kubectl exec -n order order-api-7f8b -- getent hosts api.example.com
$ kubectl exec -n order order-api-7f8b -- nslookup ordersvc.order.svc.cluster.local 10.96.0.10

# 2. 在节点抓包观察是否出现大量带 search 后缀的无效放大包，或查看 CoreDNS NXDOMAIN 占比指标
[root@node1 ~]# tcpdump -i any -nn udp port 53
$ kubectl port-forward -n kube-system deploy/coredns 9153:9153 &
$ curl -s http://127.0.0.1:9153/metrics | grep -E "coredns_dns_responses_total|coredns_cache_hits_total"
```

如果 `nslookup` 直连 `10.96.0.10` 秒出结果而 `getent hosts` 慢，问题几乎铁定出在 `ndots:5` 搜索域放大或客户端配置上；如果 CoreDNS 指标显示 `NXDOMAIN` 占总响应比例居高不下且缓存命中率跌破五成，说明外部短域名正在狂轰 CoreDNS；而如果连直连 `10.96.0.10` 都超时，那就立刻转向下一节要讲的 `NetworkPolicy` 53 端口拦截与 `conntrack` 表满检查。

## NetworkPolicy 的白名单语义与 CNI 落地边界

解决完「找谁通信」的名字问题，我们立刻要面对集群安全防线上另一个核心命题：默认情况下，Kubernetes 集群是一个完全开放的扁平世界——哪怕财务系统 Pod 和前端静态页面 Pod 落在不同命名空间，它们照样能拿着对方 IP 长驱直入。在多租户或生产合规环境里，我们必须加上访问控制边界，这就是 `NetworkPolicy`（`networking.k8s.io/v1`）。

不过，相比于 `Service` 和 `DNS`，`NetworkPolicy` 是 Kubernetes 里最容易写反语义、也最容易产生「明明成功 `kubectl apply` 却一丁点流量都没拦住」幻觉的 API 对象。

要彻底避坑，你必须先把 `NetworkPolicy` 最核心的三态白名单逻辑刻进脑子里：

1. 未被任何策略选中的 Pod，处于「未设防默认放行」状态，该方向所有入站或出站流量全通。
2. 只要一个 Pod 在某个方向（`Ingress` 或 `Egress`）被至少一条 `NetworkPolicy` 的 `podSelector` 选中了，该 Pod 在那个方向上立刻切入「白名单拒绝模式」——系统里没有显式的 `Deny` 规则动词，除了规则明确放行的来源或去向，其余流量一律静默丢弃。
3. 当多条 `NetworkPolicy` 同时选中同一只 Pod 时，它们的生效结果既不覆盖也不比优先级，而是把所有允许集合直接取并集（OR），也就是说任何单条策略一旦放了口子，另一条策略根本收不回来。

**`NetworkPolicy` 的核心设计语义是按方向独立触发的「白名单并集模型」，没有显式拒绝动词，多条策略叠加只会越放越宽而无法相互收紧。**

围绕这套机制，日常运维中有四座极易踩穿的暗礁：

第一座暗礁是 YAML 列表短横线 `-` 缩进造成的 AND 与 OR 逻辑反转，外加两个长相相似却天差地别的「空对象 `{}`」。直接对照下面这段生产常用策略：

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: backend-isolation
  namespace: order
spec:
  podSelector:
    matchLabels:
      tier: backend
  policyTypes:
  - Ingress
  - Egress
  ingress:
  - from:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: shopfront
      podSelector:
        matchLabels:
          app: web
    ports:
    - protocol: TCP
      port: 8080
  egress:
  - to:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: kube-system
    ports:
    - protocol: UDP
      port: 53
    - protocol: TCP
      port: 53
```

请用放大镜盯紧 `ingress[0].from` 下面那两条选择器：注意 `podSelector` 前面没有加短横线 `-`，它跟上面的 `namespaceSelector` 同属于一个列表项，表达的是 AND（交集）语义——只允许来自 `shopfront` 命名空间里同时带着 `app: web` 标签的 Pod 访问我的 `8080` 端口（其中 `kubernetes.io/metadata.name` 是 Kubernetes v1.22 起自动为每个命名空间打上的官方名字标签）；要是你手滑在 `podSelector` 前面多敲了一个 `- ` 拆成了两项，它的语义瞬间变成 OR（并集）——允许「整个 `shopfront` 命名空间的所有 Pod，或者本命名空间 `order` 里带着 `app: web` 标签的 Pod」进来。同理，`spec.podSelector: {}` 选中的只是当前命名空间的所有 Pod，而 `from[].namespaceSelector: {}` 一旦写成空括号放开，允许的则是全集群所有命名空间的所有 Pod，一字之差隔离强度截然不同。

第二座暗礁则是上面示例特意演示的 `egress` 放行：一旦你在 `policyTypes` 里显式写上 `Egress` 却没有写下面那段放行 `kube-system` UDP/TCP `53` 端口的规则（或者写了一段限制只能访问数据库的 `egress` 规则却漏了 DNS 例外与监控指标端口放行），所有被选中的 Pod 就会在五秒内因为出向 DNS 查询被策略悄悄丢弃而出现全员解析超时，整个服务的错误日志看起来像极了 CoreDNS 挂掉，实际上 CoreDNS 自己健康得很。因此在落地零信任隔离基线时，工程上标准的起手式永远是把「先关门兜底，再单独放行同域、放行 Prometheus 抓取与 DNS 53 端口」拆成多条互为并集的独立策略组合：

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: order
spec:
  podSelector: {}
  policyTypes: [Ingress]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-prometheus-scrape
  namespace: order
spec:
  podSelector: {}
  policyTypes: [Ingress]
  ingress:
  - from:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: monitoring
      podSelector:
        matchLabels:
          app: prometheus
    ports:
    - protocol: TCP
      port: 9090
```

上面两段声明同时生效后，效果就是「`order` 命名空间默认拒绝一切外来入站，但精确放行 `monitoring` 命名空间里带 `app: prometheus` 标签的采集器来拉取 `9090` 端口指标」。

第三座暗礁是关于 `ipBlock` 与跨集群/出网 SNAT 的隐蔽互动：当你用 `ipBlock`（`cidr` + `except`）去限制来自集群外某个特定网段的入站访问时，如果外部流量通过 `NodePort` 加 `externalTrafficPolicy: Cluster` 跨节点走了 SNAT，Pod 侧看到的源 IP 早就变成了入口节点 IP，直接导致基于外部源 IP 段的白名单规则失效。

第四座、也是最根本的一座边界认知：**`NetworkPolicy` 是一份完全委托给 CNI 插件去落地的纯声明式契约，如果底层 CNI 不支持它，内核里一个字节的拦截规则都不会生成。**

为了让你在选型和排障时不至于对策略的生效前提产生错觉，我把三代 CNI 插件落地 `NetworkPolicy` 的差异与边界画在了下面这张图里：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    NP["用户提交 NetworkPolicy YAML<br/>(API Server 始终接受校验并存入 etcd)"] --> CNI{"集群底层运行的 CNI 类型?"}

    CNI -->|"Flannel 默认模式"| FL["无任何策略控制器消费<br/>静默不拦截任何流量（全集群依然裸奔）"]
    CNI -->|"Calico (Felix)"| CAL["翻译为 per-Pod iptables 链 cali-to/from-*<br/>+ ipset 动态 IP 集合（L3/L4 生效）"]
    CNI -->|"Cilium (eBPF)"| CIL["L3/L4 转为 Security Identity 查 cilium_policy<br/>若带 L7 HTTP 规则需借道节点级 Envoy"]

    CAL -.->|"原生语义豁免与盲区"| LIM["1. hostNetwork Pod 与所在节点直连流量不受约束<br/>2. 仅支持白名单并集，缺全局 Deny 与优先级<br/>（集群级治理需引入 AdminNetworkPolicy）"]
    CIL -.->|"原生语义豁免与盲区"| LIM

    classDef api fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class NP,CNI api
    class FL,LIM warn
    class CAL,CIL ok
```

图 3 NetworkPolicy 从 API 声明到不同 CNI 数据面的落地与豁免边界

如上图所示，用 Flannel 时下发一万条 `NetworkPolicy` 也拦截不住任何一个包，验证集群究竟有没有执行策略最诚实的动作不是跑 `kubectl describe`，而是拿两个 Pod 实测一条 `default-deny` 到底能不能拦住访问；而在 Calico 和 Cilium 上，也要注意原生 `NetworkPolicy` 的两道天花板：一是它只管受 CNI 管理的 Pod，使用 `hostNetwork: true` 的宿主网栈 Pod 以及来自所在宿主节点自身的健康探针流量在规范上通常不被拦截；二是由于缺乏优先级和全局强制拒绝，安全团队如果想要强制下发「全集群统一禁止访问管理网段，各命名空间在此之下再自己开白名单」的两级治理策略，就必须借助社区推出的集群作用域新标准 `AdminNetworkPolicy`（ANP，KEP-2091）与 `BaselineAdminNetworkPolicy`：

```yaml
apiVersion: policy.networking.k8s.io/v1alpha1
kind: AdminNetworkPolicy
metadata:
  name: cluster-baseline
spec:
  priority: 50
  subject:
    namespaces: {}
  ingress:
  - name: deny-untrusted-ns
    action: Deny
    from:
    - namespaces:
        matchLabels:
          security-zone: untrusted
```

上面这段 ANP 声明通过 `priority` 优先级和显式的 `Deny`/`Allow`/`Pass` 动作补上了平台管理员自上而下的硬边界（先评估 `AdminNetworkPolicy` 优先级规则，放行 `Pass` 后再进入命名空间级 `NetworkPolicy` 并集，最后兜底 `BaselineAdminNetworkPolicy`）。在实际生产集群推进隔离时，最稳妥的节奏也绝不是一上来全命名空间直接下发 `default-deny`，而是先开启 Calico 的 `StagedNetworkPolicy` 或 Cilium 的 Policy Audit Mode 审计模式观察真实流向，确认 DNS、监控和探针白名单齐备后，再按命名空间灰度切入强制拦截。

## 为什么说 Ingress 是「Service 的 Service」：十年注解碎片化窘境

看完了集群内部的 DNS 与东西向策略，现在我们终于可以把目光投向整个集群的大门——也就是外部用户请求跨越公网或企业内网进入 Kubernetes 集群的南北向流量入口。

在前面第 16 篇里，我们明明已经学过用 `type: NodePort` 或 `type: LoadBalancer` 把 `Service` 暴露给外部了，为什么 Kubernetes 偏偏还要在 `Service` 之上再叠出一层 `Ingress`（以及后来的 `Gateway API`）呢？

答案只需要用两个现实痛点就能讲死：

第一个痛点是账单与端口上限。`Service` 工作在传输层（四层 IP + 端口）：假设你的公司官网、订单中心、用户后台、支付网关总共对外暴露了 `50` 个微服务，如果全部走 `LoadBalancer` Service，云厂商就会老老实实为你创建 `50` 个昂贵的独立云负载均衡器、占用 `50` 个公网 IP 地址；如果走 `NodePort`，集群默认一共只有 `2,768` 个端口配额，还得让外部自己记哪家服务对应 `30124` 还是 `30889`。

第二个痛点则是协议能力天花板。四层转发根本看不懂应用层 HTTP 的 `Host` 请求头和 `URL Path` 路径：你没法在同一个 `443` HTTPS 端口后面，根据域名把 `shop.example.com/api` 交给订单服务、把 `pay.example.com/checkout` 交给支付服务，也没办法把全站的 TLS 证书统一集中在门口这一层终止管理。

于是，Kubernetes 的设计者给出了一个极为传神的定位。**所谓 `Ingress`，本质上就是「Service 的 Service」，扮演整个集群统一的七层反向代理，按域名和路径把请求分发给后端 `ClusterIP` Service。**

从架构落地形态来看，`Ingress` 由两半拼成：API 层面是一份声明路由规则的 `Ingress` 对象（`networking.k8s.io/v1`），它靠 `spec.ingressClassName` 绑定到一个 `IngressClass`；数据面则是一个真正运行在集群里（以 Deployment 或 DaemonSet 部署，前头挂一个统一对外公网 LoadBalancer）的 `Ingress Controller` 进程（例如 `ingress-nginx`、Traefik、Envoy 或云厂商 ALB 控制器）。`Ingress Controller` Watch API Server 里的 `Ingress` 与后端目标 `Service` 的 `EndpointSlice`，把规则动态翻译成自己的 `nginx.conf` 或 Envoy xDS 路由配置，然后通常直接拿着后端 Pod IP（跳过 `kube-proxy` 的额外转发）把七层请求打给目标 Pod。

哪怕在今天依然大量运行着 `Ingress` 的存量集群里，路径匹配语义和 HTTP 状态码归属也是值班排障的高频考点：

在匹配规则上，`pathType` 是必填字段，其中 `Prefix` 是按 `/` 切分路径元素做前缀匹配，也就是说 `/foo/bar` 可以匹配 `/foo/bar/baz` 却绝不匹配 `/foo/barbaz`（同时尾部斜杠 `/foo/bar/` 与 `/foo/bar` 相互等价）；`Exact` 则是严格逐字符且区分大小写（`/foo` 绝不匹配 `/foo/`）；当多条路径同时命中时，API 规定先取最长匹配路径，长度相同时 `Exact` 优先于 `Prefix`。

而在接到线上入口 `4xx`/`5xx` 告警时，分清「究竟是谁生成的报错响应」能瞬间砍掉一半无用功：拿到 `404` 先看响应头和 HTML 体有没有控制器默认后端特征（若没有业务框架痕迹，多半是 `ingressClassName` 类不匹配被控制器静默忽略，或者路径没命中落到了 `defaultBackend`）；拿到 `503` 立刻查后端 `EndpointSlice` 是否为空，或者核对 `Ingress` 的 `backend.service.port` 有没有把服务端口错写成容器 `targetPort`；拿到 `502` 往往是控制器拿到了死连接或后端协议错配（典型如 Nginx 上游 Keep-Alive 空闲超时设为 `60s` 而后端应用设为 `15s`，导致中间 45 秒窗口里低峰期频频复用已被后端关掉的 TCP 连接收到 `RST`；或者滚动发布时 `ingress-nginx` 默认配置 `proxy-next-upstream` 只重试 `GET` 幂等请求而不敢重试 `POST`，呈现「查询正常、下单偶发 502」的怪象）；拿到 `504` 则需要把客户端、云 LB、网关和应用的超时预算链拉通对齐。

然而，就是这个从 Kubernetes 1.1 时代沿用至今的 `Ingress` 对象，在真实生产环境里却演变成了一场持续整整十年的噩梦——原因只有一个：`Ingress` 的官方核心 API 接口设计得实在太窄、太简陋了。

不信你打开标准 `Ingress` v1 的字段清单看一看，它正儿八经支持的全部结构化字段几乎只有四样东西：`ingressClassName`、`tls`、`rules`（仅限按 `host` 和三种 `pathType` 路由到后端 `service`）外加一个兜底 `defaultBackend`。

可真实企业的七层网关每天都要干什么呢？他们要按比例做 `90% / 10%` 金丝雀灰度发布，要按请求头 `X-Canary: true` 分流，要重写请求路径（`rewrite-target`），要配上传体积上限、连接与读取超时时间、跨域 CORS、限流熔断、甚至要暴露原生的 gRPC 与 TCP/UDP 四层透传服务。

面对这一长串根本塞不进标准 `spec.rules` 里的刚性需求，各家 `Ingress Controller` 厂商被迫走上了同一条没有退路的野路子——往 `metadata.annotations` 注解字典里疯狂塞入上百条互不兼容的私有键值对。

你可以看一眼下面这段在传统生产集群里再真实不过的 `Ingress` 配置：

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: order-canary-ingress
  namespace: order
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /$2
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "10"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "30"
    nginx.ingress.kubernetes.io/ssl-redirect: "true"
spec:
  ingressClassName: nginx
  tls:
  - hosts: [api.example.com]
    secretName: api-tls-secret
  rules:
  - host: api.example.com
    http:
      paths:
      - path: /orders(/|$)(.*)
        pathType: ImplementationSpecific
        backend:
          service:
            name: ordersvc-v2
            port:
              number: 80
```

盯着上面这堆用字符串硬拼出来的配置，传统 `Ingress` 模式的三大结构性死结一下子全暴露在了阳光下：

第一个死结是可移植性彻底归零，写错静默失效。换一套控制器（比如从 `ingress-nginx` 迁往 Traefik、Contour 或云厂商 ALB），那堆 `nginx.ingress.kubernetes.io/*` 注解立刻变成废纸；更要命的是注解没有任何 OpenAPI Schema 校验——你把 `canary-weight` 拼错一个字母写成 `cannary-weight`，`kubectl apply` 照样返回成功，既不报错也不出事件，线上流量却静默地丝毫没有切过去。

第二个死结是职责高度耦合引发的权限灾难。仔细看上面那唯一一份 YAML：第一行 `ingressClassName` 决定底层基础设施选型（这是平台架构师的权力），中间的 `tls.secretName` 挂载全公司核心通配符证书（这是安全运维团队的命脉，而且受同命名空间限制经常被迫把密钥复制到十几个业务命名空间），底下的 `rules` 和灰度权重则是应用业务团队每天改动的路由配置（一个想改自己微服务的开发甚至有可能覆盖搞挂整个域名级别配置）。

第三个死结则是表达力枯竭与可观测黑盒。为了一个 `10%` 灰度切流，你不得不单独克隆出一整份靠 `canary: "true"` 魔术开关勾连的影子 `Ingress` 对象；一旦发生类不匹配、证书找不见或域名没接管，`Ingress` 的 `status` 里除了一个可能空着或者停留在旧值的 `loadBalancer.ingress` 地址之外，再没有任何规范化的诊断状态码告诉你究竟卡在了哪一步。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph ING["传统 Ingress 单对象全耦合困局"]
        direction TB
        OBJ["一份 Ingress YAML 塞进全部职责:<br/>1. ingressClassName（设施选择）<br/>2. spec.tls（证书与监听端口）<br/>3. spec.rules（业务路由）<br/>4. 几十条无 Schema 校验的私有 annotations"]
        OBJ -->|"注解语义碎片化"| C1["ingress-nginx 注解集"]
        OBJ -->|"互不兼容，无法迁移"| C2["Traefik / 云厂商 ALB 注解集"]
        OBJ -->|"多团队抢改同一对象"| RISK["权限无法拆分，证书被迫跨 ns 复制<br/>配错不报错，只能看到 ADDRESS 空或 404"]
    end

    classDef box fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class OBJ,C1,C2 box
    class RISK err
```

图 4 传统 Ingress 单对象职责全耦合与注解碎片化窘境示意图

从上图中不难看出，传统 `Ingress` 的失败并不是某一个控制器的工程实现不好，而是当年 API 抽象粒度定得太粗：它把三个原本属于不同角色、不同变更节奏的关注点硬生生焊死在了一张表里，逼着生态在十年间用越来越脆弱的注解补丁维持运转（随着社区明确将演进重心全部转向下一代标准，传统 `ingress-nginx` 等生态也正逐步走向维护收口）。

## Gateway API 演进：三权分立模型、ReferenceGrant 与灰度路由

彻底吸取了 `Ingress` 十年注解地狱的教训之后，Kubernetes SIG-Network 并没有在旧版 `Ingress` 上搞个 `v2` 补丁了事，而是从零设计了一套全新的、面向角色分离的下一代流量路由标准——Gateway API（目前其核心资源 `GatewayClass`、`Gateway`、`HTTPRoute` 与 `GRPCRoute` 均已进入 Stable GA 稳定通道，并成为现代 Envoy Gateway、Cilium、Istio 与 Nginx Gateway Fabric 的共同官方标准）。

要一次性吃透 Gateway API 的设计精髓，你只需要牢牢钉住它最重要的一句核心架构原则：

**Gateway API 按照云原生团队「三权分立」把入口拆成三层独立对象，并将高级能力升级为原生强类型字段。**

1. 基础设施提供商负责 `GatewayClass`（集群作用域）：它就像存储体系里的 `StorageClass` 一样，只声明集群底层安装了哪款网关实现控制器（例如 `gateway.envoyproxy.io/gatewayclass-controller` 或 `io.cilium/gateway-controller`）以及对应的控制器全局参数，应用团队完全不用关心也无权篡改。
2. 集群平台运维团队负责 `Gateway`（命名空间作用域）：平台团队在专门的基础设施命名空间（如 `infra-gateway`）里创建 `Gateway` 实例，引用上面选好的 `GatewayClass`，集中申请公网负载均衡器、绑定 `80`/`443` 监听器端口、指定统一 TLS 证书引用，并通过 `allowedRoutes`（支持 `Same` 仅同域、`All` 全集群、或 `Selector` 按命名空间标签放行）划定究竟允许哪些业务命名空间的路由挂载上来。
3. 应用业务研发团队负责 `HTTPRoute` / `GRPCRoute`（业务命名空间作用域）：应用开发者在自己的业务命名空间（如 `order`）里独立声明路径、Header、查询参数、HTTP 方法匹配、流量修改过滤器以及多版本后端权重拆分，通过 `parentRefs` 挂载到平台管辖的那个 `Gateway` 监听器上即可，互不干扰。

我把这套「基础设施提供方 → 平台运维团队 → 应用研发团队」的三权分立协作模型，连同跨命名空间安全隔离机制画在了下面这张图里：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    GC["1. 基础设施方: GatewayClass<br/>(Cluster 作用域)<br/>controllerName: cilium / envoy-gateway"]
    GW["2. 平台运维: Gateway (ns: infra-gateway)<br/>监听 443 HTTPS + allowedRoutes 白名单"]
    RG["显式跨命名空间授权: ReferenceGrant<br/>(位于被引用方 ns，放行跨 ns Secret / Service)"]
    SEC["证书 Secret<br/>(ns: cert-store)"]

    HR["3. 应用团队: HTTPRoute (ns: order)<br/>parentRefs 挂载 Gateway<br/>rules: Header/Path + 90/10 权重拆流"]
    S1["Service: ordersvc-v1<br/>(ns: order)"]
    S2["Service: ordersvc-v2<br/>(ns: order)"]

    GC -->|"实例化绑定"| GW
    GW -.->|"跨 ns 引用证书需授权"| RG
    RG -.->|"允许 Gateway 读取"| SEC
    HR -->|"parentRefs 挂载"| GW
    HR -->|"weight: 90"| S1
    HR -->|"weight: 10"| S2

    classDef infra fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ops fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef app fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef sec fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class GC infra
    class GW,RG ops
    class HR app
    class SEC,S1,S2 sec
```

图 5 Gateway API 三权分立资源关系与跨命名空间 ReferenceGrant 授权流

光看概念还不够过瘾，我们直接把一套生产级 Gateway API 的完整声明落到实处：平台上先声明底层网关类 `GatewayClass` 并创建统一对外 HTTPS 网关（放在 `infra-gateway` 命名空间，引用存放在独立安全命名空间 `cert-store` 里的 TLS 证书），业务团队则在 `order` 命名空间里用一份强类型的 `HTTPRoute` 实现 `90%` 对 `10%` 的金丝雀发布与针对特定测试 Header 的精准灰度分流。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: envoy-gw-class
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
---
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-public-gw
  namespace: infra-gateway
spec:
  gatewayClassName: envoy-gw-class
  listeners:
  - name: https
    protocol: HTTPS
    port: 443
    hostname: "api.example.com"
    tls:
      mode: Terminate
      certificateRefs:
      - kind: Secret
        name: wildcard-example-tls
        namespace: cert-store
    allowedRoutes:
      namespaces:
        from: Selector
        selector:
          matchLabels:
            gateway-access: "public"
---
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata:
  name: allow-gw-read-cert
  namespace: cert-store
spec:
  from:
  - group: gateway.networking.k8s.io
    kind: Gateway
    namespace: infra-gateway
  to:
  - group: ""
    kind: Secret
    name: wildcard-example-tls
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: ordersvc-route
  namespace: order
spec:
  parentRefs:
  - name: prod-public-gw
    namespace: infra-gateway
    sectionName: https
  hostnames:
  - "api.example.com"
  rules:
  - matches:
    - path:
        type: PathPrefix
        value: /orders
      headers:
      - name: X-Canary
        value: "always"
    backendRefs:
    - name: ordersvc-v2
      port: 80
  - matches:
    - path:
        type: PathPrefix
        value: /orders
    filters:
    - type: URLRewrite
      urlRewrite:
        path:
          type: ReplacePrefixMatch
          replacePrefixMatch: /v1/orders
    backendRefs:
    - name: ordersvc-v1
      port: 80
      weight: 90
    - name: ordersvc-v2
      port: 80
      weight: 10
```

请仔细逐段读透上面这四段 YAML 联合起来展现出的工程美感：

第一，看 `HTTPRoute` 里的 `rules` 部分：无论是带着 `X-Canary: always` 请求头直达 `ordersvc-v2` 的精准测试路由，还是用 `URLRewrite` 过滤器做路径前缀替换（此外标准里还支持 `RequestHeaderModifier` 增删请求头、`RequestMirror` 流量镜像暗发布以及专门针对 Protobuf/gRPC 服务的 `GRPCRoute`），乃至在同一个规则里通过 `weight: 90` 和 `weight: 10` 把流量按比例分发给两个版本的 Service，全都是由 Gateway API CRD 原生强校验的一等 Schema 字段，写错一个字段名立刻在 API Server 准入阶段被拦下来，彻底消灭了 `Ingress` 时代几百条私有注解的黑盒乱象。

第二，也是极易被忽略、但在多租户生产安全里极其关键的一层设计——`ReferenceGrant` 跨命名空间显式授权机制（注意在 Gateway API v1.0+ 起它已步入稳定成熟阶段）。

想一想，既然允许 `infra-gateway` 命名空间里的 `Gateway` 去引用 `cert-store` 里的核心私密证书 `Secret`，或者允许 `frontend` 命名空间里的 `HTTPRoute` 转发给 `order` 命名空间里的 `ordersvc` 后端，如果没有一道授权闸门会发生什么？只要某个租户自己建一条 `HTTPRoute`，把 `backendRefs` 指到隔壁团队命名空间里一个敏感内部服务，就能借着公共网关的肩膀越权把别人家的内部接口暴露到公网去。

**`ReferenceGrant` 要求被引用方命名空间显式签署准入白名单，从模型根部堵死了多租户共享网关下的越权暴露。**

这道双向奔赴的授权契约（路由方想挂上去得在 `Gateway.allowedRoutes` 里通过 `Same`/`All`/`Selector` 过审，跨命名空间引用后端或证书得在目标命名空间的 `ReferenceGrant` 里获批），彻底避免了传统 `Ingress` 为了共用证书被迫把 TLS Secret 复制到十几个业务命名空间的混乱局面。

第三，相比传统 `Ingress` 出错就玩「静默失踪」，Gateway API 在每个对象上都配备了高度标准化的 `status.conditions` 诊断状态字段。当某条路由不生效时，你只需要执行命令查看 `HTTPRoute` 的状态段落，就能读到下面这样一清二楚的机器可观测回执：

```yaml
status:
  parents:
  - parentRef:
      name: prod-public-gw
      namespace: infra-gateway
    controllerName: gateway.envoyproxy.io/gatewayclass-controller
    conditions:
    - type: Accepted
      status: "True"
      reason: Accepted
    - type: ResolvedRefs
      status: "False"
      reason: RefNotPermitted
      message: "Cross-namespace reference to Secret/Service requires ReferenceGrant"
```

盯紧上面输出的 `ResolvedRefs: False` 与 `RefNotPermitted` 原因码：`Accepted` 回答 `Gateway` 到底接不接受挂载（如果不接受会明确写 `NotAllowedByListeners` 还是域不匹配），`ResolvedRefs` 回答引用的后端 `Service` 或证书找没找到、跨命名空间是不是忘了建 `ReferenceGrant`，`Programmed` 则汇报底层网关数据面有没有真的下发成功，排障从此不再靠盲猜 404，而是直接按状态机对表查因。

除了面向常规 HTTP 流量的 `HTTPRoute`，真正把 Gateway API 推上企业统一南北向入口标准的，还有另外三项关键协议与端到端安全能力，它们分别补齐了 RPC 方法级治理、加密直通与跨层零信任校验这三块拼图。

第一块拼图是已经进入 Stable GA 通道的 `GRPCRoute`（`gateway.networking.k8s.io/v1`）。虽然 gRPC 本质上跑在 HTTP/2 的 `POST /<package>.<Service>/<Method>` 路径上，但让业务开发用 `HTTPRoute` 手拼路径正则既脆弱又丢失语义；`GRPCRoute` 直接把 `method.service`（例如 `order.v1.OrderService`）和 `method.method`（支持 `Exact` 与 `RegularExpression`）以及 gRPC 元数据 `headers` 做成强类型一等字段，让团队能够做到按单个 RPC 接口拆流（比如只把只读的 `GetOrder` 切 `10%` 去灰度集群，而写操作 `CreateOrder` 依然 `100%` 锁死在稳定版本），并且配套支持的 `RequestHeaderModifier` 与 `RequestMirror` 过滤器也能在保留 HTTP/2 帧结构与末尾 `grpc-status` 响应头的前提下安全注入灰度标记或复制测试流。部署 `GRPCRoute` 时有一条硬性前提容易被忽略：上游 `Service` 的端口必须显式声明 `appProtocol: kubernetes.io/h2c`（或对应 TLS HTTP/2 协议标识），同时 `Gateway` 监听器需能协商 HTTP/2（HTTPS ALPN `h2` 或明文 `h2c`），否则底层网关在转发给后端 Pod 时可能退化成 HTTP/1.1 协议，直接打碎 gRPC 的二进制长度帧与双向流控（而且 `GRPCRoute` 特意不提供 `URLRewrite`，防止误改服务方法路径引发服务端路由失效）。

第二块拼图是处于实验通道的 `TLSRoute`（`gateway.networking.k8s.io/v1alpha2`）以及它在边缘 `Terminate` 与 `Passthrough` 两种模式之间划下的严格界线。在前面演示的 `tls.mode: Terminate` 模式下，平台运维把 TLS 私钥和 `certificateRefs` 托管在 `Gateway` 边缘，网关先在门口终止加密握手、看穿解密后的明文载荷，才能交由 `HTTPRoute` 或 `GRPCRoute` 去匹配路径、改写请求头甚至做流量镜像；而在金融核心系统、传统双向 mTLS 认证或者合规禁止网关持有一线业务私钥的场景里，平台必须在监听器上声明 `protocol: TLS` 与 `tls.mode: Passthrough`（此时监听器禁止配置 `certificateRefs`），并改由 `TLSRoute` 挂载上来。在 `Passthrough` 模式下，网关对加密载荷完全保持盲态、绝对不执行解密，它仅仅读取客户端 `ClientHello` 握手首包里未加密的 SNI（Server Name Indication）扩展域名字段去匹配 `TLSRoute.spec.hostnames`，然后原封不动地把整条加密 TCP 字节流直接转发给目标 `Service` 后端 Pod，由业务容器自己出示叶子证书、校验证书吊销列表或完成客户端 mTLS 握手——这也决定了 `Passthrough` 监听器只能挂载 `TLSRoute`，绝不能绑定需要读懂 HTTP 路径和请求头的 `HTTPRoute` 与 `GRPCRoute`，同时 `TLSRoute` 也无法基于 URL 路径做切流，同一监听端口下只能按不同 SNI 域名或全流连接权重分发；在配置同一座 `Gateway` 的多个监听器时，还要切忌把使用 `Terminate` 和 `Passthrough` 的两个监听器绑定在同一个端口却没有互不重叠的域名隔离，否则控制面会在监听器的 `status.conditions` 里报出 `Conflicted` 冲突而拒绝生效。

从证书治理权限的角度再对比一次这两种模式，边界会更清晰：在 `Terminate` 模式下，所有证书生命周期和跨命名空间 `Secret` 读取都要借助 `cert-store` 里的 `ReferenceGrant` 授权给平台网关，业务容器本身甚至可以不持有 TLS 私钥；而在 `Passthrough` 模式下，平台网关既不碰任何证书 `Secret` 也无需为此签发证书 `ReferenceGrant`，所有私钥轮转、OCSP 装订与客户端身份双向校验全部下沉留在业务 Pod 内部自治，只有当 `TLSRoute` 需要跨命名空间指向其他团队的后端 `Service` 时才仍需目标命名空间的 `ReferenceGrant` 放行。

第三块拼图则是专门解决「边缘 `Terminate` 之后、网关到后端 Pod 这一跳如何做端到端可信加密」的 `BackendTLSPolicy`。过去在 `Terminate` 模式下，客户端到网关之间跑着 HTTPS，可网关回源直接拨号到集群内部动态漂移的 `Pod IP`（例如 `10.244.2.9:8443`）时，面临两难困境：要么干脆退回明文 HTTP 暴露内网嗅探风险，要么连到 Pod 的 HTTPS 端口却因证书 SAN 列表里根本不可能提前写死临时 Pod IP 而被迫开启不安全跳过校验，给内网中间人伪造后端留出缺口。`BackendTLSPolicy` 采用了 Gateway API 经典的策略附着（Policy Attachment）模式，直接挂在后端 `Service` 身上声明上游加密校验契约：

```yaml
apiVersion: gateway.networking.k8s.io/v1alpha3
kind: BackendTLSPolicy
metadata:
  name: ordersvc-upstream-tls
  namespace: order
spec:
  targetRefs:
  - group: ""
    kind: Service
    name: ordersvc-v1
    sectionName: https
  validation:
    hostname: ordersvc.order.svc.cluster.local
    caCertificateRefs:
    - group: ""
      kind: ConfigMap
      name: ordersvc-ca-bundle
```

结合上面这份契约，平台团队再也不需要把后端服务的校验逻辑硬塞进 `Gateway` 或应用 `HTTPRoute` 里：`targetRefs` 把策略精准绑定到 `ordersvc-v1` 的 `https` 端口，`validation.caCertificateRefs` 指向同命名空间里只存放公钥根证书的 `ConfigMap`（无需像私钥一样扩散 `Secret`，部分实现也支持直接引用系统信任库 `wellKnownCACertificates: System`），而 `validation.hostname` 则同时在网关向后端发起 TLS 握手时承担两重任务——一方面作为出向 SNI 发给后端 Pod 以匹配正确的服务端证书，另一方面强制网关数据面严格校验后端证书里的 SAN 主机名是否与该域名一致，从而在保留七层全功能路由的同时立起一条经得起密码学验证的「客户端 → 网关 → 后端 Pod」端到端加密链路。当同一个 `Service` 同时被多个 `Gateway` 引用、或者引用的 `ConfigMap` 缺失时，各个网关控制器会分别把 `Accepted` 与 `ResolvedRefs` 诊断结果写进 `BackendTLSPolicy.status.ancestors` 数组里，只要校验配置不通过，网关就会宁可返回上游建连失败也绝不静默降级回明文或跳过证书核验。

当然，落地 Gateway API 时的两处现实边界也必须提前交代清楚：

第一处是 CRD 版本独立于集群核心版本。Gateway API 的 CRD 并不随着你升级 Kubernetes `1.33`/`1.37` 而自动升级，而是由平台团队单独从标准通道（Standard Channel，含 `GatewayClass`/`Gateway`/`HTTPRoute`/`GRPCRoute` 等稳定 GA 资源）或实验通道（Experimental Channel，如仍在持续演进的 `TCPRoute`/`UDPRoute`/`TLSRoute`）安装维护；一旦集群里安装的 CRD 版本与网关控制器的支持版本产生错位，新字段就可能被静默丢弃或直接拒绝生效。

第二处是它与服务网格之间的分工边界。Gateway API 凭借极佳的通用抽象，甚至已经通过 GAMMA（Gateway API for Mesh Management and Administration）倡议把同一套 `HTTPRoute` 路由语法延伸到了集群东西向网格治理里——允许用 `HTTPRoute` 直接把 `parentRefs` 指向一个集群内部 `Service`，在不改语义的前提下做东西向灰度拆流；不过，真正围绕 Pod 间零信任 mTLS 证书签发轮换、Envoy 线程与过滤链机制、深度熔断限流以及 Ambient 无边车架构的演进，则属于我们在 [[云原生/服务网格/00 专栏导览|服务网格专栏]] 里专门探讨的疆域。

为了让你在实际架构选型与存量集群迁移时把两套入口规范拿捏准确，我把 `Ingress` 与 `Gateway API` 的核心维度汇总在了下面这张对照表里：

| 对比维度 | 传统 `Ingress`（`networking.k8s.io/v1`） | 现代 `Gateway API`（`gateway.networking.k8s.io/v1`） |
| :--- | :--- | :--- |
| 对象与权限模型 | 单一对象耦合设施选择、TLS 与路由，无法按团队拆分 | `GatewayClass`/`Gateway`/`HTTPRoute` 三权分立，按角色隔离 |
| 高级流量能力 | 极窄规范迫使使用上百条碎片化 `annotations`，不可移植 | 原生类型化字段支持权重拆分、Header 匹配、重写与镜像 |
| 多协议支持 | 仅聚焦 HTTP/HTTPS，四层扩展靠控制器私货 | 原生扩展至 `GRPCRoute`（GA）及通道内 TCP/UDP/TLS 路由 |
| 跨命名空间隔离 | TLS 证书与后端原则上限制同命名空间 | 原生支持跨命名空间引用，必须由被引用方 `ReferenceGrant` 授权 |
| 故障可观测性 | 常见静默不生效或只返回默认后端 `404` | 标准 `status.conditions`（`Accepted`、`ResolvedRefs`、`Programmed`） |
| 适用场景与迁移边界 | 单团队简单 HTTP 入口可保留；深度私有注解存量需分批重写 | 多团队共享网关、灰度发布、跨命名空间治理与新集群首选 |

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 集群内从 DNS 服务发现、`NetworkPolicy` 隔离边界，到南北向七层路由从 `Ingress` 演进到 `Gateway API` 的完整技术脉络。

回顾整条主线，我们首先看到了 CoreDNS 如何依靠单进程编译期 `plugin.cfg` 插件链和 Watch API Server 内存推送机制取代早年的 KubeDNS 缝合架构，厘清了 Headless 与 `StatefulSet` `SRV` 记录的解析语义及客户端缓存坑点；接着逐层推演了 `/etc/resolv.conf` 里默认 `ndots:5` 如何给外部域名解析带来四到五倍的无效 UDP 查询放大与 `conntrack` 压力，并对比了 FQDN 尾点、谨慎下调 `ndots:2`（避开 `ndots:1` 污染陷阱）与 `NodeLocal DNSCache` 旁路 `NOTRACK` 的落地边界；随后我们拆穿了 `NetworkPolicy` 在并集白名单、YAML 缩进与或逻辑反转、漏放 `53` 端口以及 Flannel 静默不拦截上的常见生产隐患，并引入了集群级 `AdminNetworkPolicy` 的分级治理补充；最后顺着「Service 的 Service」这句本质判断，剖析了传统 `Ingress` 单对象全耦合与注解碎片化困境，并完整演示了现代 `Gateway API` 如何借助 `GatewayClass`、`Gateway`、`HTTPRoute` 与 `ReferenceGrant` 实现面向角色的安全解耦与可移植流量治理。

至此，我们已经把 Kubernetes 核心体系里从 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|CNI 跨主机通信]]、[[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|Service 与 kube-proxy 负载均衡]] 到集群 DNS 与南北向入口的全部网络主干彻底贯通。而在下一篇文章中，当集群里的工作负载已经能够安全稳定地接入流量并协同运转之后，我们将把视角转回集群的算力账本与弹性防线，深入剖析 `Requests`/`Limits` 资源模型、QoS 服务质量分级、节点压力驱逐与 HPA、VPA、Cluster Autoscaler 之间的协同边界。

## 参考资料

1. Kubernetes Official Documentation, *DNS for Services and Pods* & *Debugging DNS Resolution*: https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/
2. CoreDNS Official Documentation, *Kubernetes Plugin & plugin.cfg Execution Order*: https://coredns.io/plugins/kubernetes/
3. Kubernetes Official Documentation, *Using NodeLocal DNSCache in Kubernetes Clusters*: https://kubernetes.io/docs/tasks/administer-cluster/nodelocaldns/
4. Kubernetes Official Documentation, *Network Policies* & KEP-2091 (*AdminNetworkPolicy*): https://kubernetes.io/docs/concepts/services-networking/network-policies/
5. Kubernetes Official Documentation, *Ingress* & *Gateway API*: https://kubernetes.io/docs/concepts/services-networking/gateway/
6. Kubernetes SIG-Network Gateway API Documentation (*Core Concepts, HTTPRoute & ReferenceGrant*): https://gateway-api.sigs.k8s.io/
