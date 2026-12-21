---
title: "05 单机容器网络——Network Namespace、veth pair 与 Linux 网桥数据面"
date: 2026-12-16
tags: [云原生, 容器, Linux, 网络]
keywords: [NetworkNamespace, veth pair, Linux Bridge, iptables, MASQUERADE, DNAT, conntrack, br_netfilter, hairpin, CNI]
aliases: [单机容器网络, 容器网络数据面, veth与Linux网桥]
---

# 05 单机容器网络——Network Namespace、veth pair 与 Linux 网桥数据面

**摘要：**

拥有了独立进程空间、Cgroups 资源账本和 OverlayFS 分层文件系统之后，容器在计算与存储维度已经像一台独立的服务器了，唯独在网络上依然还是一座连 `127.0.0.1` 都发不出包的孤岛。本文沿着「Network Namespace 隔离空白 → `ip netns` 与 `veth pair`、`Linux Bridge` 徒手组网 → `iptables MASQUERADE`/`DNAT` 与 `conntrack` 接通宿主出口 → 同机与出网报文头逐跳追踪 → 容器网络模式与 CNI 链式插件映射」这条主线，带你彻底拆穿单机容器网络的数据面本质。文章先划清本篇与通用 Linux 内核转发专栏及跨节点编排专栏的边界，再用纯原生命令在零容器引擎的前提下，通过 `ip netns`、`veth`、`br0` 网桥、`ip_forward` 和 `iptables` 规则徒手搭出等价于 `docker0` 与 `cni0` 的双容器网络，验证网桥同时承担二层交换机与三层默认网关的双重职责。随后深入剖析 `conntrack` 连接跟踪与表满故障、发卡弯 Hairpin NAT、`route_localnet` 暴露风险、`rp_filter` 反向路径校验与 `br_netfilter` 把二层帧拉入三层钩子链的拦截逻辑，逐跳拆解同机二层直通、出网 SNAT 加回包还原、以及入向 DNAT 端口映射中二层 MAC、三层 IP 与四层端口的真实改写轨迹，最后对比 `bridge`、`host`、`none`、`container` 四种网络模式并落到多点 `tcpdump` 抓包断面定位法、`ip neigh` 与 `bridge fdb` 联合核验以及 CNI 无状态链式插件在单机组网与大规模演进中的自动化边界。

## 从「分家」到「通网」：Network Namespace 留下的空白与边界划分

今天我和你分享的主题是：单机容器网络的数据面原理，以及如何用 Linux 原生网络积木徒手拼出容器的网络连通链路。

[[云原生/容器运行时与镜像原理/04 现代容器运行时链路——CRI、containerd、shim v2 与 runc 进程模型|在上一篇文章中]]，我们拆解了 `kubelet`、`containerd`、`shim v2` 和 `runc` 的完整调用链，也特别注意到一个关键的时间窗口：当 `runc create` 把容器隔离环境建好并停在 `exec.fifo` 门前时，Cgroups 和 `rootfs` 都已经就位，但网络插件才正要介入为沙箱配置网卡和 IP 地址。

不过，很多工程师在排查容器网络故障时，脑海里往往把「容器网络」想象成一套由 Docker 或 Kubernetes 发明出来的神秘子系统。

其实不是这样。我们在宿主机上看到的 `veth`、`cni0` 网桥、`iptables` 规则以及连接跟踪表 `conntrack`，没有哪怕一个零件是专门为容器而写的，它们全都是 Linux 内核存在了十几年甚至二十几年的通用网络子系统组件，只是被容器运行时用固定的套路组装在了一起。

在正式动手组装之前，我先帮你把知识边界划清楚，免得你在不同专栏之间迷失主线。如果你希望从内核源码和协议栈子系统的维度，系统研读虚拟网卡抽象 `netdev`、路由表最长前缀匹配 `FIB`、策略路由 `ip rule`、`netfilter` 五个钩子点以及流量排队规则 `qdisc` 的通用机制，可以直接查阅 [[Linux/网络转发与虚拟网络/00 专栏导览|Linux 网络原理与转发]]；而在今天这篇文章里，我们不泛谈全盘内核转发理论，而是聚焦「单机容器组网的端到端实战链路」，也就是看清这些零件究竟是怎么被拼成一套可用的容器数据面的。

至于多个节点上的容器如何跨过物理机房交换机互相直连、Overlay 隧道与 BGP 路由又该如何选型，则属于跨主机编排的领地，我们会在 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|Kubernetes 网络模型与 CNI 跨主机通信]] 中专门展开。

把边界画定之后，我们不妨先回到一切容器网络的起点——`Network Namespace`，看看操作系统替我们做完「隔离」之后，究竟留下了一张怎样的白纸。

当 Linux 内核收到 `clone(CLONE_NEWNET)` 系统调用或者管理员执行 `ip netns add` 时，内核会在内存里分配一个全新的 `struct net` 实例。

这个 `struct net` 结构远不止「一块新网卡」那么简单，它打包了整套独立网络协议栈的状态：独立的网络设备链表 `dev_base_head`、独立的 IPv4 与 IPv6 路由表、独立的 `iptables`/`nftables` 防火墙规则表、独立的 `conntrack` 连接跟踪账本、独立的端口监听空间、独立的 `/proc/net` 与 `/sys/class/net` 视图，甚至连没有文件路径的抽象 UNIX 域套接字（Abstract UNIX Socket）也被收进了这座独立命名空间的围墙里。

正因为一整套协议栈都被完全隔开了，你在容器里执行 `ss -lntp` 看不到宿主机上正在监听的端口，你在容器里执行 `iptables -L` 也看不到宿主机上密密麻麻的转发规则。

不过，仅仅建出一份独立的 `struct net`，并不等于容器就能上网了。我们可以直接在宿主机上新建一个空白的 Network Namespace，敲几条命令看一看它刚诞生时的真实模样：

```bash
$ sudo ip netns add ns-empty
$ sudo ip netns exec ns-empty ip addr show
1: lo: <LOOPBACK> mtu 65536 qdisc noop state DOWN group default qlen 1000
    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00

$ sudo ip netns exec ns-empty ping -c 1 127.0.0.1
ping: connect: Network is unreachable
```

仔细看上面输出里的两个细节：第一，刚创建的 `ns-empty` 命名空间里除了一个孤零零的回环设备 `lo` 之外没有任何网卡；第二，连这个 `lo` 设备自身的状态都是刺眼的 `state DOWN`，所以你在里面哪怕去 `ping 127.0.0.1` 自己，内核都会直接报错 `Network is unreachable`。

这个现象直接揭穿了初学者在手工实验和编写轻量沙箱时最常踩的第一个坑：忘记把 `lo` 拉起来。一旦 `lo` 处于 `DOWN` 状态，容器内部进程连 `127.0.0.1` 上的本地监听服务都访问不了，而在 Kubernetes 的 Pod 模型里，同 Pod 内所有业务容器之所以能靠 `localhost` 零开销互相调用，依靠的正是它们共享着 `pause` 沙箱里的同一个已经启动的 `lo` 接口。

所以，我们必须先在脑海里钉牢今天的第一条核心认知：

**Network Namespace 只负责把进程的网络协议栈彻底「分家」，并不负责替孤立的网络栈接通外部世界；单机容器网络的全部工程实践，本质上都是在回答分家之后如何重新接线的问题。**

你可以把刚建好的 `Network Namespace` 想象成一间四面水泥墙砌得严严实实的毛坯房：水电管线全被切断，房间里面干干净净，可它既没有门，也没有窗，更没有接通楼道的网线。

要把这间毛坯房真正改造成一台能在单机上正常收发流量的「逻辑主机」，容器网络必须依次满足五类基础通信需求：

1. 容器访问宿主机：容器内的业务进程能够直接访问宿主机上的本地守护进程（例如节点 DNS 缓存或监控 Agent）。
2. 同机容器之间互访：同一台宿主机上的容器 A 和容器 B 能够直接通过各自的独立 IP 地址互相调用。
3. 容器主动访问外部网络：容器内的进程能够向外发起请求（例如拉取依赖包或调用第三方公网 API），并顺利收到回包。
4. 外部客户端访问容器服务：来自宿主机外部的流量访问宿主机某个端口时，能够被精准转发进容器内部监听的端口。
5. 容器回环访问自身发布的端口（Hairpin 流量）：容器通过宿主机 IP 和映射端口反向访问自己或同宿主机邻居暴露的服务。

接下来，我们就不用任何一行 Docker 或 `containerd` 代码，完全靠 Linux 自带的 `ip`、`bridge` 和 `iptables` 命令，亲手把这五类通路从零搭起来。

## 虚拟网线与虚拟交换机：用 ip netns、veth pair 和网桥徒手组网

要让毛坯房通网，第一步显然得先从墙上钻个洞，拉出一根网线。在 Linux 内核世界里，这根专门用来跨越不同 Network Namespace 边界的虚拟网线，就是大名鼎鼎的 `veth pair`（Virtual Ethernet Pair，虚拟以太网设备对）。

在深入操作之前，你可能会先想到另一个问题：既然物理机插物理网卡就能通网，如今很多高性能网卡还支持 SR-IOV 硬件虚拟化切分出多个虚拟功能接口（VF，Virtual Function），为什么容器不直接给每个实例分一块硬件虚拟网卡，偏偏要用软件模拟出来的 `veth pair` 呢？

答案其实很简单，是部署密度与调度弹性之间的算术题。

一张物理网卡能够切出来的 SR-IOV VF 数量通常只有几十个到上百个的硬件上限，而且一旦把 VF 直接塞进容器，容器就很难再无缝接入灵活的 CNI 软件策略链，也无法轻易迁移或快速批量销毁；相比之下，`veth pair` 完全是在内核内存里分配出来的纯软件数据结构，单台宿主机哪怕同时跑起数千个容器，也能在几毫秒内每人发到一对网线。只有面对 RDMA 分布式训练或超低延迟转发等极端场景时，我们才会动用硬件直通技术来绕开软件网线。

理解了为什么需要它，再来看 `veth pair` 最核心的三个设备特性，你就能明白为什么它成了整个容器网络世界无法替代的底板零件：

- 生命周期成对绑定：创建 `veth` 时内核必定一次性生成两个互相成对的接口，无论你删除其中哪一端，另一端都会被内核联动销毁。
- 跨命名空间迁移：两个接口最初都出生在宿主机默认的 Root Network Namespace 里，但管理员随时可以通过 `ip link set <dev> netns <ns>` 把其中一端挪进另一个孤立的网络命名空间，一旦迁移完成，另一端依然留在原地，两者之间的直通关系丝毫不受边界阻隔。
- 纯二层哑管道转发：`veth pair` 本身没有路由表，也不学习 MAC 地址，只要你往一端接口的发送队列里塞进一个以太网帧，内核驱动就会在几乎不经过任何策略判断的情况下，直接把这个帧投递到对端接口的接收队列里并触发软中断收包（具体源码路径与队列行为可对照 [[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 进一步印证）。

**归根结底，`veth pair` 只是一根跨越命名空间边界的纯二层哑管道；真正让多容器互联收敛的，是扮演二层交换机角色的 `Linux Bridge`。**

话不多说，我们立刻动手把实验环境清理干净，先拉起第一个网络命名空间 `ns1`，用一根 `veth pair` 把它和宿主机直接接通：

```bash
$ sudo ip netns del ns-empty
$ sudo ip netns add ns1
$ sudo ip link add veth-h1 type veth peer name veth-c1
$ sudo ip link set veth-c1 netns ns1

$ sudo ip netns exec ns1 ip link set veth-c1 name eth0
$ sudo ip netns exec ns1 ip link set lo up
$ sudo ip netns exec ns1 ip addr add 172.30.0.2/24 dev eth0
$ sudo ip netns exec ns1 ip link set eth0 up

$ sudo ip addr add 172.30.0.1/24 dev veth-h1
$ sudo ip link set veth-h1 up
$ sudo ip netns exec ns1 ping -c 2 172.30.0.1
PING 172.30.0.1 (172.30.0.1) 56(84) bytes of data.
64 bytes from 172.30.0.1: icmp_seq=1 ttl=64 time=0.042 ms
64 bytes from 172.30.0.1: icmp_seq=2 ttl=64 time=0.036 ms
```

上面这短短九条命令，已经把容器网络最核心的骨架演示出来了，请你特别盯紧其中的两个工程细节。

第一，我们把塞进 `ns1` 的那一端接口 `veth-c1` 重命名成了 `eth0`。平时你用 `docker exec` 或 `kubectl exec` 进到任何一个容器或 Pod 里面，执行 `ip addr` 看到的都是整整齐齐的 `eth0`，其实它背后并没有什么物理网卡，就是容器运行时把 `veth pair` 塞进目标 Network Namespace 之后顺手改了个名字，让容器里的业务程序以为自己正跑在一台标准主机上。

第二，在宿主机上执行 `ip link show` 时，你能看到宿主机侧的 `veth-h1`（而在真实 Docker 或 Kubernetes 节点上，它们通常叫作 `veth3a8c91d` 或 `cali8e2f1a0`），却再也看不到被挪进 `ns1` 的那一端；反过来，进到容器里面看 `eth0` 时，容器内进程对宿主机上有多少兄弟容器的网线也一无所知。这种「宿主机全知、容器单边盲视」的不对称结构，恰好成就了我们在生产环境下最重要的排障捷径：任何限速队列 `qdisc`、eBPF 流量探针或者 `tcpdump` 抓包，都可以直接挂在宿主机的 `veth` 端接口上无感生效，完全不用污染业务容器镜像。

当一台节点上跑着几十个甚至上百个容器时，运维排障最常遇到的问题就是：我在宿主机上 `ip link` 看见了五十根叫 `vethxxxx` 的网线，到底哪一根插在出故障的那个容器身上？其实不用挨个进容器猜，你只需要用 `ethtool -S` 或检查容器内接口的 `iflink` 索引号就能 10 秒锁死配对关系：

```bash
$ sudo ip netns exec ns1 cat /sys/class/net/eth0/iflink
14

$ ip -o link show | grep "^14:"
14: veth-h1@if13: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000
```

你可以看到，容器内部 `eth0` 的 `/sys/class/net/eth0/iflink` 返回的数字是 `14`，而在宿主机上编号正好为 `14` 的接口就是 `veth-h1@if13`（括号外面的 `@if13` 又反过来指向容器内编号为 `13` 的 `eth0`）。掌握这组双向索引指针之后，哪怕节点上同时跑着两百个 Pod，你也能在第一时间精准定位到任意一个容器在宿主机上的虚拟网线入口。

不过，只靠 `veth pair` 点对点直连很快就会撞上一堵扩展性的墙。

想象一下，如果同一台宿主机上跑了两个容器 `ns1` 和 `ns2`，甚至十个、五十个容器，你想让它们彼此直接互通，总不能每新增一个容器就给它跟其余所有容器两两拉一根 `veth pair` 吧。那样的话，N 个容器就需要 `N * (N - 1) / 2` 条网线，还要规划几十个点对点子网，整台宿主机的内核路由表立刻就会变成一团理不清的意大利面。

在物理机房里，几十台服务器之间不用两两拉网线是怎么组网的？答案大家都知道：搬来一台二层交换机，让所有服务器的网线统一插到这台交换机的不同网口上。

在 Linux 内核里，这台纯软件实现的虚拟二层交换机，就是 Linux Bridge（Linux 网桥）。

当我们在宿主机上创建一个叫 `br0`（对应 Docker 里的 `docker0` 或 Kubernetes CNI 默认插件里的 `cni0`）的网桥设备，并把 `ns1` 和 `ns2` 留在宿主机这一侧的 `veth` 接口全部绑定成为 `br0` 的从属端口（Slave Port）之后，一台拥有虚拟背板的单机交换机就成型了。

接下来，我们把刚才实验里的点对点 `veth-h1` 改造成标准的网桥拓扑，并亲手再拉起第二个容器命名空间 `ns2` 验证互通：

```bash
$ sudo ip addr flush dev veth-h1
$ sudo ip link add br0 type bridge
$ sudo ip addr add 172.30.0.1/24 dev br0
$ sudo ip link set br0 up

$ sudo ip link set veth-h1 master br0
$ sudo ip link set veth-h1 up

$ sudo ip netns add ns2
$ sudo ip link add veth-h2 type veth peer name veth-c2
$ sudo ip link set veth-c2 netns ns2
$ sudo ip netns exec ns2 ip link set veth-c2 name eth0
$ sudo ip netns exec ns2 ip link set lo up
$ sudo ip netns exec ns2 ip addr add 172.30.0.3/24 dev eth0
$ sudo ip netns exec ns2 ip link set eth0 up
$ sudo ip link set veth-h2 master br0
$ sudo ip link set veth-h2 up

$ sudo ip netns exec ns1 ip route add default via 172.30.0.1
$ sudo ip netns exec ns2 ip route add default via 172.30.0.1

$ sudo ip netns exec ns1 ping -c 2 172.30.0.3
PING 172.30.0.3 (172.30.0.3) 56(84) bytes of data.
64 bytes from 172.30.0.3: icmp_seq=1 ttl=64 time=0.068 ms
64 bytes from 172.30.0.3: icmp_seq=2 ttl=64 time=0.052 ms
```

请仔细看上面每一步操作里发生的变化：首先，我们把原本配在 `veth-h1` 上的 IP 地址 `172.30.0.1/24` 清空（因为一旦一个设备被设为网桥的从属端口，它就彻底退化成一根纯二层物理跳线，不再参与三层 IP 地址处理），转而把这个网关地址配在了网桥设备 `br0` 自己身上；接着，借助 `ip link set veth-h1 master br0` 和 `ip link set veth-h2 master br0`，把两个容器留在宿主机侧的网线插进了同一台交换机里；最后给两个容器各自配上一条默认网关指向 `172.30.0.1` 的路由。

我把此时宿主机内核与两个隔离命名空间之间的完整连接拓扑画成了下面这张图，你可以把刚才每一条命令的落点对应到图里的每个设备上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph NS1["Network Namespace: ns1"]
        LO1["lo 127.0.0.1/8"]
        ETH1["eth0（原 veth-c1）<br/>172.30.0.2/24<br/>default via 172.30.0.1"]
    end

    subgraph HOST["宿主机 Root Network Namespace"]
        direction TB
        V1["veth-h1（master br0）"]
        BR["Linux Bridge: br0<br/>172.30.0.1/24<br/>FDB MAC 学习表"]
        V2["veth-h2（master br0）"]
        NIC["物理网卡 eth0<br/>10.0.0.5/24"]
        V1 <-->|"L2 交换端口"| BR
        V2 <-->|"L2 交换端口"| BR
        BR -.->|"L3 上送宿主协议栈路由"| NIC
    end

    subgraph NS2["Network Namespace: ns2"]
        LO2["lo 127.0.0.1/8"]
        ETH2["eth0（原 veth-c2）<br/>172.30.0.3/24<br/>default via 172.30.0.1"]
    end

    ETH1 <==>|"veth pair 内核直通管道"| V1
    V2 <==>|"veth pair 内核直通管道"| ETH2

    classDef ns fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef host fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef br fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class LO1,ETH1,LO2,ETH2 ns
    class V1,V2,NIC host
    class BR br
```

图 1 基于 ip netns、veth pair 与 Linux 网桥 br0 的单机双容器组网拓扑

如上图所示，写完这套脚本之后，有一个在技术面试和线上排障里都被反复追问的关键问题浮出了水面：前面刚刚说网桥是一台纯二层交换机，既然是二层交换机，**为什么 `br0`（以及真实环境里的 `docker0` 和 `cni0`）自己还要配置一个三层的 IP 地址 `172.30.0.1/24` 呢？**

要彻底回答这个问题，你必须看清 `br0` 在 Linux 内核协议栈里同时扮演着的「双重人格」。

对于同一网段里的 `ns1` 访问 `ns2` 这种同机容器互访流量来说，`br0` 确实只是一台纯粹的二层交换机：它既不看 IP 包头，也不触发宿主机路由表，只是依靠内部的 FDB（Forwarding Database，MAC 转发表）把以太网帧从 `veth-h1` 端口直接桥接到 `veth-h2` 端口，这和机房里那台几百块钱的非网管交换机没有任何区别。

但是，当 `ns1` 想要访问外网或者宿主机其他网段的服务（比如 `8.8.8.8`）时，数据包必须离开 `172.30.0.0/24` 这个二层广播域，交给宿主机内核的三层路由引擎做跨网段转发。

此时，`br0` 这张虚拟网卡本身就是宿主机 Root Network Namespace 里一个合法的 `netdev` 网络接口，给 `br0` 配上的 `172.30.0.1/24` 正是整个容器子网的三层默认网关门牌。只要报文的目的 MAC 地址填的是 `br0` 自己的 MAC，网桥就会把帧直接「上送」给宿主机的三层协议栈，从而接通从二层交换域通往三层路由器的大门。

我们甚至可以直接用 `bridge` 命令工具窥探一下这台软件交换机内部当前学到的端口状态和 MAC 地址转发表：

```bash
$ bridge link show
14: veth-h1@if13: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state forwarding priority 32 cost 2
16: veth-h2@if15: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state forwarding priority 32 cost 2

$ bridge fdb show br br0 | grep -v permanent
02:42:ac:1e:00:02 dev veth-h1 master br0
02:42:ac:1e:00:03 dev veth-h2 master br0
```

观察上面的输出，你会看到两个在排障时极其有用的状态字段：在 `bridge link show` 里，两根虚拟网线都处于 `state forwarding`（正常转发）状态——因为单机容器网桥是一个严格的星型拓扑，不存在环路，所以无论是 Docker 还是 CNI 的 `bridge` 插件，默认都会把生成树协议 STP 关掉（`ip link set br0 type bridge stp_state 0`），省去端口从 `blocking` 到 `forwarding` 白白浪费几十秒的收敛延迟；而在 `bridge fdb show` 里，`ns1` 和 `ns2` 容器网卡的 MAC 地址已经被 `br0` 动态学习并绑定到了对应的 `veth-h1` 与 `veth-h2` 端口上。

以后只要遇到同机容器之间突然 `ping` 不通，除了检查网桥上的端口和 FDB 表之外，你还应该进到 `ns1` 内部核对路由表与 ARP 邻居表：

```bash
$ sudo ip netns exec ns1 ip route show
default via 172.30.0.1 dev eth0
172.30.0.0/24 dev eth0 proto kernel scope link src 172.30.0.2

$ sudo ip netns exec ns1 ip neigh show
172.30.0.3 dev eth0 lladdr 02:42:ac:1e:00:03 REACHABLE
172.30.0.1 dev eth0 lladdr aa:00:00:00:00:01 STALE
```

从这两条命令的结果里，你可以直观印证端系统视图与交换机视图的分工。

容器自己的 `ip neigh` 表记录的是「某个 IP 地址对应哪个 MAC 地址」（其中 `REACHABLE` 表示最近刚收到过对端流量确认可达，`STALE` 表示缓存超过有效期、下次发包前会先发一次单播探测确认），而网桥的 `bridge fdb` 记录的则是「这个 MAC 地址应该从哪一个物理或虚拟交换机端口送出去」。排障时只有把 `ip neigh` 和 `bridge fdb` 两张表放在一起核对，才能分清包究竟是卡在了 ARP 解析阶段，还是卡在了网桥端口转发阶段。

顺便提一句，网桥并不是组装 `veth` 或隔离命名空间的唯一套路。

在某些对性能极其挑剔或者要求容器必须直接顶着物理局域网 IP 暴露给传统交换机的场景下，社区还提供了 `macvlan` 和 `ipvlan` 两种无网桥模式：前者允许你在宿主机物理网卡上直接衍生出多个拥有独立 MAC 地址的子接口塞进不同容器的 Network Namespace，彻底省去 `veth` 和网桥的转发路径；后者则在物理交换机开启了端口安全绑定（不允许同一物理口背后冒出多个 MAC 地址）时，让多个容器共享父接口的同一个 MAC 地址，仅靠三层 IP 路由或二层标签区分流量。

不过代价也很明显，在默认的 `macvlan` 模式下，由于父物理网卡把流量直接绕过宿主机协议栈分流给了子接口，宿主机自己反而无法直接和本机上的 `macvlan` 容器互通（除非在宿主机上额外再建一个 `macvlan` 桥接接口做回环绕行），而且 IP 分配也必须跟机房物理网络规划深度绑定，所以在通用云原生集群和默认单机运行时里，稳定灵活的 `veth pair + Linux Bridge` 依然是绝对主流。

## 接通宿主机出口：iptables、MASQUERADE、conntrack 与端口映射

现在，`ns1` 和 `ns2` 在宿主机内部已经聊得热火朝天了，可如果我们此时在 `ns1` 里尝试去 `ping` 宿主机外部的公网 IP（例如 `8.8.8.8`）或者访问公司内网的另一台服务器，结果往往是命令行一直静静卡死，直到超时没有任何回音。

明明 `ns1` 里已经配好了 `default via 172.30.0.1`，数据包也确实顺着 `veth` 爬上了 `br0`，为什么出了网桥就仿佛掉进了黑洞呢？

仔细拆解下来，从容器发出一个外网包到成功收回一个响应包，中间横亘着三道内核关卡，缺一不可。

第一道关卡是宿主机的三层路由转发开关 `net.ipv4.ip_forward`。出于安全防御考虑，Linux 操作系统默认把自己当成一台「终端主机」而不是「路由器」：当宿主机从 `br0` 接口收到一个目的地址既不是 `172.30.0.1` 也不是本机物理网卡 IP `10.0.0.5` 的数据包时，如果 `/proc/sys/net/ipv4/ip_forward` 的值是 `0`，内核在路由判决阶段就会二话不说直接把包丢弃。

第二道关卡是私有 IP 地址的出站翻译，也就是 SNAT / MASQUERADE。

即便你打开了 `ip_forward=1`，数据包顺着宿主机物理网卡 `eth0` 飞出了机房，可这个 IP 包头上的源地址依然写着 `172.30.0.2`——这是一个只在当前宿主机内部自说自话的 RFC 1918 私有网段地址。对面的公网服务器或者外部路由器根本不知道 `172.30.0.2` 藏在哪台宿主机后面，回包发出去只会石沉大海（更常见的情况是沿途的网关直接按照反向路径过滤策略把它丢掉）。

因此，当数据包即将离开宿主机出口网卡时，宿主机必须把源地址悄悄改写成自己对外合法可见的物理网卡地址 `10.0.0.5`。

第三道关卡则是 `iptables` `filter` 表 `FORWARD` 链的放行纪律。很多人以为只要开了 `ip_forward` 就能转发，却忘了在安装了 Docker 或遵循加固基线的 Linux 节点上，`FORWARD` 链的默认策略常常被设成了 `-P FORWARD DROP`。一旦转发链默认丢弃，任何穿越网桥和物理网卡的跨接口转发流量都必须在 `FORWARD` 链里拿到显式通行证才能过关。

下面我们就用五条原生命令把这三道关卡全部接通，并加上一条外部访问容器内部 `80` 端口的入向 `DNAT` 端口映射规则：

```bash
$ sudo sysctl -w net.ipv4.ip_forward=1
net.ipv4.ip_forward = 1

$ sudo iptables -t nat -A POSTROUTING -s 172.30.0.0/24 ! -o br0 -j MASQUERADE
$ sudo iptables -A FORWARD -i br0 ! -o br0 -j ACCEPT
$ sudo iptables -A FORWARD -o br0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT

$ sudo iptables -t nat -A PREROUTING ! -i br0 -p tcp --dport 8080 -j DNAT --to-destination 172.30.0.2:80
$ sudo iptables -t nat -A OUTPUT -d 127.0.0.1/32 -p tcp --dport 8080 -j DNAT --to-destination 172.30.0.2:80
$ sudo iptables -A FORWARD -d 172.30.0.2 -p tcp --dport 80 -j ACCEPT
```

这一小段规则几乎浓缩了 Docker 引擎自动生成网络规则以及 CNI `portmap` 插件的全部核心逻辑，有四个容易在生产排查时产生困惑的机制必须逐一拆透。

第一个机制是 `MASQUERADE` 与普通 `SNAT` 的取舍，以及它背后真正的记忆器官 `conntrack`。`MASQUERADE` 本质上是动态源地址转换：每当匹配到一个从 `172.30.0.0/24` 发出、且出口网卡不是 `br0`（`! -o br0`）的新连接首包时，内核会自动查询最终选定出口网卡（比如 `eth0`）当前绑定的 IP 地址 `10.0.0.5`，把报文的源 IP 替换成这个地址。Docker 和 CNI 插件默认偏爱 `MASQUERADE` 而不是写死 `--to-source 10.0.0.5` 的静态 `SNAT`，原因在于宿主机物理口可能走 DHCP 租约或者存在多块上行网卡，用 `MASQUERADE` 可以免去静态规则随 IP 漂移而反复刷新的麻烦，当然代价是每次新建连接时多了一次查询出口设备首选地址的微小开销。

更关键的是，**`nat` 表里的无论是 `MASQUERADE` 还是 `DNAT` 规则，都只对每条连接的首包（状态为 `NEW`）求值一次，后续所有的正反向数据包全部依赖内核的 `conntrack` 连接跟踪表自动查表改写。**

当 `ns1` 向 `8.8.8.8` 发出第一个 TCP `SYN` 包在 `POSTROUTING` 链命中 `MASQUERADE` 时，`nf_conntrack` 子系统会在内存哈希表里建出一条双向账本记录，记下「原始五元组是 `172.30.0.2:41234 -> 8.8.8.8:443`，期望回包五元组是 `8.8.8.8:443 -> 10.0.0.5:41234`」。等到远端的回包到达宿主机 `eth0` 进入 `PREROUTING` 钩子点时，即便你从来没有手写过一条反向的还原规则，`conntrack` 也会顺着账本把目的地址从 `10.0.0.5` 悄无声息地改回 `172.30.0.2`，这正是前面那条 `-m conntrack --ctstate RELATED,ESTABLISHED` 放行规则得以生效的前提。

第二个机制是端口映射为什么需要同时写两条 `DNAT` 规则。你一定注意到了，上面配 `8080 -> 172.30.0.2:80` 时，我既在 `PREROUTING` 链写了一条 `! -i br0`，又特意在 `OUTPUT` 链补了一条 `-d 127.0.0.1/32`。

这是因为外部机器发来的请求从物理网卡 `eth0` 进来，经过 `PREROUTING` 链做路由前目标地址改写后就会被路由转发给 `br0`；但如果你自己在宿主机本地敲下 `curl 127.0.0.1:8080` 验证服务是否存活，本机进程发出的回环包根本不走物理口接收路径，也不会经过 `PREROUTING`，而是从协议栈的 `OUTPUT` 链直接出发，所以必须在 `OUTPUT` 链同样挂上一条 `DNAT`。

需要注意的是，在宿主机协议栈的默认防护策略下，源地址或目的地址为 `127.0.0.0/8` 的本地回环报文是不允许被路由到 `br0` 这类外部或网桥设备上的——只要不开启内核的 `route_localnet` 开关，上面那条挂在 `OUTPUT` 链上的 `DNAT` 就会在路由判决时静默失败（或者必须像早期 Docker 那样在宿主机上起一个用户态 `docker-proxy` 进程替 `127.0.0.1` 完成代理中转）。

不过这里有一个在安全审计中极具分量的小陷阱：开启这个开关时，务必只针对具体的网桥接口设置 `sysctl -w net.ipv4.conf.br0.route_localnet=1`，绝不可图省事去开启 `net.ipv4.conf.all.route_localnet=1`（历史上 Kubernetes `CVE-2020-8558` 正是因为全局开启 `route_localnet` 配合不当路由规则，导致邻居主机绕过隔离直接探测到节点本机 `127.0.0.1` 上原本只对本地监听的敏感管理接口）。

第三个机制是被称为「发卡弯」的 Hairpin NAT 边缘故障。试想一下，如果 `ns1` 自己通过宿主机发布了一个 `8080` 端口，紧接着同在 `br0` 下的容器（甚至是 `ns1` 自己）不去访问容器 IP，而是直接向宿主机的物理 IP `10.0.0.5:8080` 发起请求，数据包就会经历一条诡异的折返路线：报文从 `veth-h1` 进到 `br0`，被宿主机 `PREROUTING` 改写成 `172.30.0.2:80` 后，宿主机路由判断目的地址就在 `br0` 底下，于是又要把数据包从刚才进来的同一个网桥端口 `veth-h1` 原路踢回去。

然而按照 IEEE 802.1D 标准二层网桥的防环路铁律，交换机绝不允许把从某个端口收到的单播帧再从同一个端口发回去，因此内核默认会默默丢掉这种回环包。要接通这最后 1% 的折返场景，必须在网桥端口上显式开启 `hairpin_mode`：

```bash
$ sudo ip link set dev veth-h1 type bridge_slave hairpin on
$ cat /sys/class/net/veth-h1/brport/hairpin_mode
1
```

开启这个开关的同时，还必须配套一条针对网桥自身流量的 `MASQUERADE` 规则（例如 `-s 172.30.0.0/24 -d 172.30.0.0/24 -j MASQUERADE` 或者在早年 Docker 里依赖 `docker-proxy`）。

为什么光开 `hairpin_mode` 还不够呢？你可以试想一下如果 `ns1` 自己访问 `10.0.0.5:8080` 却不做源地址伪装会发生什么：`PREROUTING` 只改写了目的 IP，于是抵达 `ns1` 的包源 IP 依然是 `172.30.0.2`、目的 IP 也变成了 `172.30.0.2`；当 `ns1` 里的 Nginx 准备回发 `SYN+ACK` 时，它一看客户端 IP 就是自己，会直接走本地回环 `lo` 把包发给本机协议栈，彻底绕过了宿主机网桥和 `conntrack`。

而 `ns1` 里的客户端套接字当时连接的明明是 `10.0.0.5:8080`，结果突然收到一个源地址为 `172.30.0.2:80` 的包，TCP 协议栈当场就会回一个 `RST` 把连接掐断；加上 `MASQUERADE` 后，入向包的源 IP 会先被伪装成网关 `172.30.0.1`，迫使回包乖乖绕回 `br0` 让 `conntrack` 完成反向还原，整个发卡弯通信才能顺畅成环（在 Kubernetes CNI `bridge` 插件里，这对应的正是配置 JSON 中的 `"hairpinMode": true` 参数）。

第四个机制也是无数线上网络故障排查里最隐蔽的「十字路口」：内核模块 `br_netfilter` 与 `bridge-nf-call-iptables` 参数。

在前面我们曾得出过一个结论：同在 `br0` 下的 `ns1` 访问 `ns2`，走的是纯二层网桥交换。按理说，二层交换帧根本不会上升到三层 IP 协议栈，也就跟工作在三层的 `iptables` 毫无关系。

可是在真实生产集群里，`kubernetes` 的 `kube-proxy` 或者各种容器防火墙偏偏要求经过网桥转发的流量也能命中 `iptables` 规则（举个例子，同节点上 Pod A 访问一个 Service 的虚拟 `ClusterIP`，经过 `br0` 时必须被 `kube-proxy` 写进 `nat` 表的规则改写成后端 Pod B 的 IP；又或者宿主机管理员在 `FORWARD` 链写了拒绝某两个容器网桥间互访的安全规则）。为了填平「二层网桥」和「三层 netfilter」之间的鸿沟，Linux 内核专门提供了 `br_netfilter` 模块：只要加载了该模块且开启 `sysctl -w net.bridge.bridge-nf-call-iptables=1`，网桥在二层转发每一个 IP 帧的途中，就会硬生生拐个弯把包送进 `netfilter` 的 `PREROUTING`、`FORWARD` 和 `POSTROUTING` 钩子点走一遍，检查放行或做完地址改写后再还给网桥发出去。

我把 `iptables` 四表五链、`br_netfilter` 钩子桥梁以及容器出网、`DNAT` 入站和本地发卡弯流量在宿主机内核里的完整流向画成了下面这张结构图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    VETH_IN["容器包经 veth 进入 br0"] --> BR_NF{"br_netfilter 开启?<br/>bridge-nf-call-iptables=1"}
    BR_NF -->|"是（同桥 L2 流量拐入 L3 钩子）"| PRE["nat / filter PREROUTING<br/>（入向 DNAT 与 conntrack 还原）"]
    BR_NF -->|"否（纯二层直通同桥端口）"| VETH_OUT["直接经 FDB 转出目标 veth"]
    NIC_IN["物理网卡 eth0 入站包"] --> PRE

    PRE --> ROUTE_IN{"宿主机路由判决<br/>ip_forward=1?"}
    ROUTE_IN -->|"目的为宿主机本地"| LOCAL_IN["filter INPUT -> 本地进程"]
    ROUTE_IN -->|"目的为外部或容器"| FWD["filter FORWARD<br/>（DOCKER-USER / 显式放行链）"]

    HOST_OUT["宿主机本地进程发出"] --> OUTPUT["nat OUTPUT<br/>（127.0.0.1 DNAT 规则）"] --> ROUTE_OUT["宿主机路由判决"]
    FWD --> POST["nat POSTROUTING<br/>（出站 MASQUERADE 与 conntrack 建账）"]
    ROUTE_OUT --> POST

    POST -->|"出口为物理口 eth0"| NIC_OUT["物理网卡 eth0 发出到外网"]
    POST -->|"出口为网桥 br0"| HAIRPIN{"同端口进出?<br/>hairpin_mode=1"}
    HAIRPIN -->|"允许回环 / 正常发往目标端口"| VETH_OUT

    classDef hook fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef io fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class PRE,FWD,OUTPUT,POST,LOCAL_IN hook
    class BR_NF,ROUTE_IN,ROUTE_OUT,HAIRPIN gate
    class VETH_IN,NIC_IN,VETH_OUT,NIC_OUT,HOST_OUT io
```

图 2 iptables 四表五链与 br_netfilter 在容器出网及端口映射中的挂载位置

从上图中不难看出，在单机容器网络的所有表和链中，只有四条主干规则与四项内核开关决定了 90% 以上的连通性行为。为了方便你在日常节点排障时快速对照核验，我把这几个最关键控制点、默认行为和失效症状整理成了下面这张清单表。

| 内核参数 / 规则链 | 容器网络中的核心职责 | 缺失或异常时的典型临床症状 | 一键核验命令 |
| :--- | :--- | :--- | :--- |
| `net.ipv4.ip_forward` | 启用宿主机 L3 跨接口路由转发能力 | 同机容器互访正常，出网与端口映射全部静默丢包 | `sysctl net.ipv4.ip_forward` |
| `nat` 表 `POSTROUTING` | 执行 `MASQUERADE` 改写出网源 IP | tcpdump 见容器私有源 IP 飞出物理网卡，外网永不回包 | `iptables -t nat -S POSTROUTING` |
| `filter` 表 `FORWARD` | 管控跨网桥或跨物理口转发流量放行 | 宿主机收到容器出网包但直接丢弃，计数器 `DROP` 上涨 | `iptables -vnL FORWARD` |
| `DOCKER-USER` 自定义链 | Docker 环境下用户防火墙的持久化插槽 | 规则误写入 `DOCKER` 链，容器启停后规则被引擎覆盖清空 | `iptables -S DOCKER-USER` |
| `br_netfilter` 开关 | 让 L2 网桥内部帧进入 `iptables` 检查与改写 | 同宿主机 Pod 访问 Service `ClusterIP` 超时失效 | `sysctl net.bridge.bridge-nf-call-iptables` |
| `nf_conntrack_max` | 限制 `conntrack` 状态表总容量上限 | 已有长连接正常，新短连接随机超时，日志报 `table full` | `conntrack -S` 与 `dmesg` |
| `net.ipv4.conf.*.rp_filter` | 校验入站包的源 IP 逆向路由是否匹配入口设备 | 多网卡或策略路由节点上收到合法回包却被内核静默丢弃 | `sysctl -a \| grep rp_filter` |

在上面这张表里，最后一行的反向路径过滤开关 `rp_filter`（Reverse Path Filtering）也是多网卡生产节点里经常引发「数据包明明进了物理网卡，却诡异消失在路由判决阶段」的元凶。当 `rp_filter=1`（严格模式）时，宿主机收到一个数据包后，会反过来查一次路由表确认「如果我从本机往这个源 IP 发包，出口是不是正好也是刚才收包的那张网卡」；如果宿主机的默认路由和容器回包路由走了不同物理网卡，严格模式就会把包当成 IP 欺骗直接丢弃，这也是为什么在存在多张网卡或非对称路由的容器宿主机上，运维规范往往建议把非核心网卡或网桥对应的 `rp_filter` 调成 `2`（松散模式，只要源 IP 在路由表里可达即放行）或者 `0`。

这里还要多提醒一句运维高频踩坑点：在生产机器上，如果你还在用 Docker 引擎，千万不要直接往系统自动生成的 `DOCKER` 链里塞自定义的访问控制规则，也不要因为图省事顺手执行一条 `iptables -F` 清空规则——前者会在引擎重建网络或重启容器时被悄悄抹掉，后者则会因为 `FORWARD` 默认策略往往还是 `DROP` 而把整台机器上的容器流量瞬间掐断；所有自定义的拦截或放行规则，应当统一挂在优先级更高的 `DOCKER-USER` 链里，这才是容器防火墙运维的第一铁律。

同样地，对于高并发短连接场景（比如容器内跑着高频健康探活、密集 DNS 查询或微服务无连接池调用），`conntrack` 表的内存水位也需要重点盯着：一旦内核日志里跳出 `nf_conntrack: table full, dropping packet`，就说明连接跟踪表已经被打满，新建立的连接会在毫无预兆的情况下随机超时失败，此时除了调高 `net.netfilter.nf_conntrack_max`（配合适当放大哈希桶数量 `buckets`）之外，针对明确不需要做 NAT 和状态检测的内部高速数据流，还可以在 `raw` 表的 `PREROUTING`/`OUTPUT` 链打上 `-j NOTRACK` 豁免记账。

## 逐跳追踪：同机通信与出网路径上的 L2/L3 报文头变化全链路

前面把每一块积木的开关和规则都摆上了桌面，但真正到了线上故障排查现场，光记住名词是远远不够的。网络排障的本质，其实就是把脑海里的「预期逐跳报文变化」和用 `tcpdump` 在各个接口抓到的「实际报文内容」放在一起逐字节对账。

接下来，我带你把两个最核心的通信场景——同机容器互访和容器访问外网（含回包）——放在显微镜底下，沿着每个经过的网络接口，看看二层源目 MAC 地址、三层源目 IP 地址以及四层端口号到底在哪一跳原封不动、在哪一跳发生了改写。

先看第一个场景：容器 `ns1`（`172.30.0.2`，MAC `02:42:ac:1e:00:02`）去访问同宿主机上的邻居容器 `ns2`（`172.30.0.3`，MAC `02:42:ac:1e:00:03`）。

当 `ns1` 里的应用程序调用 `connect()` 向 `172.30.0.3:80` 发包时，首先介入的是 `ns1` 自己独立的路由表。内核查表发现 `172.30.0.0/24` 这条直连路由就挂在本地 `eth0` 上（`scope link`），说明目标地址和自己就在同一个二层广播域里，不需要经过默认网关 `172.30.0.1`。

既然是同网段直连，下一步就要封装以太网二层帧头，于是 `ns1` 先去查本地的 ARP 邻居表（`ip neigh show`）。

如果表里还没有 `172.30.0.3` 对应的 MAC 地址，`ns1` 会往自己的 `eth0` 发出一帧目标 MAC 为全 `ff:ff:ff:ff:ff:ff` 的 ARP 广播请求：「谁是 `172.30.0.3`？请告诉 `172.30.0.2`」。

这帧广播包穿过 `veth pair` 瞬间出现在宿主机的 `veth-h1` 口并进入 `br0` 网桥，`br0` 会顺手把请求帧里的源 MAC `02:42:ac:1e:00:02` 和入口 `veth-h1` 记进自己的 FDB 转发表，同时因为目标 MAC 是全 `F` 广播，网桥会把它向除了 `veth-h1` 之外的所有从属端口泛洪复制出去。

于是 `veth-h2` 收到广播并送进 `ns2`，`ns2` 核对目标 IP 正是自己后立刻回发一帧单播 ARP 应答，`br0` 趁机又学会了 `02:42:ac:1e:00:03` 位于 `veth-h2`，最后把应答包精准交还给 `ns1`。

两边的邻居缓存和网桥 FDB 表全部写好之后，真正的 IP 数据包才开始上路：`ns1` 从 `eth0` 发出一个二层帧，源 MAC 填自己 `02:42:ac:1e:00:02`，目的 MAC 直接填 `ns2` 的 `02:42:ac:1e:00:03`，三层源目 IP 分别是 `172.30.0.2` 和 `172.30.0.3`。

这个帧穿过 `veth-h1` 进到 `br0`，`br0` 在 FDB 里一查便知 `02:42:ac:1e:00:03` 在 `veth-h2` 后面，于是原封不动地把整个二层帧从 `veth-h2` 递进 `ns2` 的 `eth0`，全程不需要任何 MAC 替换，也不需要任何 IP 改写。

现在，把目光切到第二个更精彩也最容易混淆的场景：容器 `ns1`（`172.30.0.2:41234`）访问外部服务器 `8.8.8.8:443`，并等待回包返回容器。

假设我们这台宿主机的物理出口网卡 `eth0` 配置的 IP 是 `10.0.0.5`，MAC 地址是 `52:54:00:12:34:05`，机房上游默认网关路由器的 IP 是 `10.0.0.1`，MAC 地址是 `52:54:00:aa:bb:01`；宿主机网桥 `br0` 自己的 MAC 地址是 `aa:00:00:00:00:01`。

请注意看下面这五跳之间报文头发生的一连串「变身魔术」：

第一跳是在 `ns1` 内部构造以太网帧。`ns1` 查自己的路由表，发现目的地址 `8.8.8.8` 匹配不到 `172.30.0.0/24` 直连网段，只能命中默认路由 `default via 172.30.0.1 dev eth0`。

这里有一个极其关键的计算机网络铁律：**三层 IP 地址标示的是端到端的最终通信双方，而在封装二层以太网帧头时，目的 MAC 地址填的永远不是 `8.8.8.8`，而是下一跳网关 `172.30.0.1` 的 MAC 地址。**

于是 `ns1` 通过 ARP 解析出 `172.30.0.1` 对应 `br0` 的 MAC `aa:00:00:00:00:01`，构造出如下报文从 `eth0` 发出：源 MAC 为 `02:42:ac:1e:00:02`、目的 MAC 为 `aa:00:00:00:00:01`、源 IP 为 `172.30.0.2:41234`、目的 IP 为 `8.8.8.8:443`。

第二跳是网桥 `br0` 把帧上送给宿主机三层协议栈。报文穿过 `veth-h1` 进到 `br0` 后，网桥检查这帧的以太网头，发现目的 MAC `aa:00:00:00:00:01` 正好就是 `br0` 自己的本地 MAC 地址。

于是内核网桥模块不再在二层交换端口之间做转发，而是剥掉二层以太网头，把这个三层 IP 包直接递交给宿主机 Root Network Namespace 的三层协议栈入口（经过 `PREROUTING` 后进入路由判决）。宿主机路由表一查 `8.8.8.8`，命中宿主机自己的默认路由 `default via 10.0.0.1 dev eth0`，随后穿过 `filter` 表的 `FORWARD` 链放行，把包推向出口 `eth0`。

第三跳是 `POSTROUTING` `MASQUERADE` 与宿主机物理口发包。数据包在离开 `eth0` 前的最后一道关卡 `nat` 表 `POSTROUTING` 链，命中了 `-s 172.30.0.0/24 ! -o br0 -j MASQUERADE`。

宿主机内核把三层源 IP 从私有地址 `172.30.0.2` 改写为物理网卡 `eth0` 的合法地址 `10.0.0.5`（如果本机恰好也有别的应用占用了 `41234` 端口，还会同步重映射一个空闲源端口），同时把这笔映射记进 `conntrack` 账本。紧接着，宿主机 ARP 表查出机房网关 `10.0.0.1` 的 MAC 为 `52:54:00:aa:bb:01`，重新封上一层新的二层头后从物理网卡 `eth0` 飞出宿主机：此时在线路上跑着的报文变成了源 MAC 为 `52:54:00:12:34:05`、目的 MAC 为 `52:54:00:aa:bb:01`、源 IP 为 `10.0.0.5:41234`、目的 IP 为 `8.8.8.8:443`。

第四跳是外网回包到达宿主机并触发 `conntrack` 自动反向还原。远端服务器 `8.8.8.8:443` 收到包后，眼里看到的请求完全来自 `10.0.0.5:41234`，根本不知道容器的存在，于是它发回响应包：源 IP 为 `8.8.8.8:443`、目的 IP 为 `10.0.0.5:41234`。

当这个回包顺着物理口 `eth0` 回到宿主机时，刚一踏进 `PREROUTING` 钩子点，`conntrack` 就精准匹配上了刚才那条连接记录，直接触发隐式反向 DNAT，把目的 IP 从 `10.0.0.5` 改回容器的 `172.30.0.2`（如果先前改写过源端口，也会一并还原回原始端口）。

第五跳是宿主机路由回注 `br0` 并精准投递给 `ns1`。经历还原后的回包来到宿主机路由判决阶段，现在它的目的 IP 已经是 `172.30.0.2`，刚好命中直连路由 `172.30.0.0/24 dev br0`。

随后，宿主机经过 `FORWARD` 链的 `RELATED,ESTABLISHED` 放行后把包交回 `br0`，`br0` 用自己的 MAC 作源 MAC、`ns1` 的 `02:42:ac:1e:00:02` 作目的 MAC 封装二层帧，查 FDB 表从 `veth-h1` 推回 `ns1` 的 `eth0`，一次跨出宿主机的完整网络往返就此收束。

在上面这两条路径之外，还有第三个高频出现的方向值得你顺手在脑子里走完一遍，那就是外部客户端 `203.0.113.9:5501` 访问宿主机端口映射 `10.0.0.5:8080` 的入向 `DNAT` 链路。当请求包抵达宿主机物理网卡 `eth0` 时，它的目的地址还是 `10.0.0.5:8080`；刚一迈进 `nat` 表的 `PREROUTING` 链，端口映射规则就把目的地址改写成了 `172.30.0.2:80`，并在 `conntrack` 里记下这笔目标地址转换关系。

接着宿主机进入路由判决，因为目的 IP 已经变成了 `172.30.0.2`，包被导向 `br0` 并在通过 `filter` `FORWARD` 链的明确放行后从 `veth-h1` 进入 `ns1`；于是容器里的 Nginx 进程看到的是一个源 IP 为 `203.0.113.9:5501`、目的 IP 为 `172.30.0.2:80` 的标准直连请求，对宿主机的 `8080` 映射端口毫无察觉。等到 Nginx 发出响应包离开 `ns1` 回到宿主机时，包在经过网桥进入宿主路由并准备从 `eth0` 发出（如果开启了 `br_netfilter`，在 `POSTROUTING` 阶段即可命中）时，再次依靠 `conntrack` 账本自动把源地址从 `172.30.0.2:80` 反向改回 `10.0.0.5:8080` 交还给外部客户端。

下面这张时序图完整串起了上述同机通信与出网往返的全过程，你可以对照每一跳上标记的报文四元组核对改写发生的精准瞬间。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant C1 as "容器 ns1 eth0<br/>(172.30.0.2 / mac_c1)"
    participant BR as "宿主机网桥 br0<br/>(172.30.0.1 / mac_br0)"
    participant H as "宿主机路由与 NAT<br/>(eth0: 10.0.0.5 / mac_eth0)"
    participant C2 as "同机容器 ns2 eth0<br/>(172.30.0.3 / mac_c2)"
    participant EXT as "外部服务器<br/>(8.8.8.8:443)"

    Note over C1,C2: "路径一：同机容器通信（纯 L2 转发，IP 与 MAC 全程不变）"
    C1->>BR: "src_mac=mac_c1 dst_mac=mac_c2<br/>172.30.0.2 -> 172.30.0.3"
    BR->>C2: "查 FDB 直转 veth-h2<br/>包头保持原样"

    Note over C1,EXT: "路径二：容器出网与回包（L2 逐跳替换 + POSTROUTING SNAT）"
    C1->>BR: "src_mac=mac_c1 dst_mac=mac_br0<br/>172.30.0.2:41234 -> 8.8.8.8:443"
    BR->>H: "dst_mac 命中本机 br0，上送 L3 协议栈"
    Note over H: "FORWARD 放行 + POSTROUTING MASQUERADE<br/>源 IP 改写为 10.0.0.5，conntrack 建账"
    H->>EXT: "src_mac=mac_eth0 dst_mac=mac_gw<br/>10.0.0.5:41234 -> 8.8.8.8:443"
    EXT-->>H: "回包：8.8.8.8:443 -> 10.0.0.5:41234"
    Note over H: "PREROUTING 查 conntrack 反向还原<br/>目的 IP 改回 172.30.0.2:41234"
    H-->>BR: "路由命中 172.30.0.0/24 dev br0"
    BR-->>C1: "src_mac=mac_br0 dst_mac=mac_c1<br/>8.8.8.8:443 -> 172.30.0.2:41234"
```

图 3 同机容器通信与访问外网的 L2/L3 报文头逐跳变换时序

为了让上面的文本推演和时序图彻底变成排障现场可查的一张速查对账单，我把同机二层转发、出网加回包、以及外部访问宿主机映射端口 `8080 -> 172.30.0.2:80` 三条路径上每一跳的报文头变化汇总在了下面这张表里。

| 流量场景 | 当前所处链路节点 | 二层源 / 目的 MAC | 三层源 / 目的 IP 与端口 | 本跳触发的内核动作 |
| :--- | :--- | :--- | :--- | :--- |
| 同机互访 | `ns1` `eth0` → `br0` → `ns2` `eth0` | `mac_c1` → `mac_c2` | `172.30.0.2` → `172.30.0.3` | 仅 L2 查 FDB 表转发，L2/L3 头部全程零修改 |
| 出网请求 | `ns1` `eth0` → `veth-h1` → `br0` | `mac_c1` → `mac_br0` | `172.30.0.2:41234` → `8.8.8.8:443` | 命中容器默认网关，目的 MAC 指向 `br0` |
| 出网请求 | 宿主机 `eth0` → 上游网关 | `mac_eth0` → `mac_gw` | `10.0.0.5:41234` → `8.8.8.8:443` | `POSTROUTING` `MASQUERADE` 改源 IP，`conntrack` 建账 |
| 出网回包 | 上游网关 → 宿主机 `eth0` | `mac_gw` → `mac_eth0` | `8.8.8.8:443` → `10.0.0.5:41234` | `PREROUTING` 查 `conntrack` 把目的 IP 还原为 `172.30.0.2` |
| 出网回包 | 宿主机 `br0` → `veth-h1` → `ns1` | `mac_br0` → `mac_c1` | `8.8.8.8:443` → `172.30.0.2:41234` | 路由入桥后查 FDB 投递回容器 `eth0` |
| 入向映射 | 外部客户端 → 宿主机 `eth0` | `mac_gw` → `mac_eth0` | `203.0.113.9:5501` → `10.0.0.5:8080` | `PREROUTING` `DNAT` 把目的改为 `172.30.0.2:80` |
| 入向映射 | 宿主机 `br0` → `veth-h1` → `ns1` | `mac_br0` → `mac_c1` | `203.0.113.9:5501` → `172.30.0.2:80` | `FORWARD` 放行后投递容器，容器感知不到 `8080` 端口 |

看懂了这张表的逐跳轨迹，我们在真实生产环境下最强大的网络排障组合技——多点 `tcpdump` 抓包对照加上 `conntrack -L` 查账本——就已经水到渠成了。

很多同学排查网络不通时，一上来就在宿主机随便敲一句 `tcpdump -i any`，结果屏幕被海量流量刷满，也分不清包到底卡在了哪一层。其实，在理解了上面几跳的改写位置之后，你只需要沿着数据包流经的四个典型抓包断面分段抓包比对，任何断链问题都能立刻定位到具体哪一个内核子系统：

```bash
$ sudo ip netns exec ns1 tcpdump -nn -i eth0 icmp &
$ sudo tcpdump -nn -i veth-h1 icmp &
$ sudo tcpdump -nn -i eth0 host 8.8.8.8 and icmp

# 在宿主机 eth0 抓到的出站与回包（源地址已变成 10.0.0.5）
20:14:02.118421 IP 10.0.0.5 > 8.8.8.8: ICMP echo request, id 2190, seq 1, length 64
20:14:02.131904 IP 8.8.8.8 > 10.0.0.5: ICMP echo reply, id 2190, seq 1, length 64

$ sudo conntrack -L -s 172.30.0.2
icmp     1 29 src=172.30.0.2 dst=8.8.8.8 type=8 code=0 id=2190 src=8.8.8.8 dst=10.0.0.5 type=0 code=0 id=2190 mark=0 use=1
```

仔细对比上面的输出，这就是分段定位法最典型的现场铁证：在容器的 `eth0` 和宿主机的 `veth-h1` 上，你抓到的包源地址都是 `172.30.0.2`；而在宿主机的物理网卡 `eth0` 上抓到的包，源地址已经变成了 `10.0.0.5`，同时 `conntrack -L` 里把原始方向和期望回包方向的两个四元组清清楚楚地并排印了出来。

反过来想一想，如果某天线上故障时你在 `veth-h1` 上能抓到 `172.30.0.2 > 8.8.8.8`，而在宿主机物理口 `eth0` 上却连一个包都抓不到，问题必定出在宿主机 `ip_forward`、路由表或 `FORWARD` 过滤链上；如果在 `eth0` 上抓到了 `172.30.0.2 > 8.8.8.8` 飞出去却没有任何回包，那几乎可以当场拍板断定是 `POSTROUTING` 的 `MASQUERADE` 规则漏配或网段不匹配；而如果外部请求在 `eth0` 已经到达了宿主机，在 `veth-h1` 上却怎么也抓不到改写后的包，排查重点就立刻收窄到了 `PREROUTING` `DNAT` 规则与 `FORWARD` 放行链（更完整的内核抓包时序点位对照还可以结合 [[Linux/网络转发与虚拟网络/13 抓包与故障定位——抓不到包说明什么|抓不到包说明什么]] 深入对照）。

下面这张图展示了容器侧接口、宿主机 `veth` 端接口、网桥以及宿主机物理网卡四个关键观测点位各自看到的数据包地址状态，你可以把它当作排查单机容器网络时的标准取证地图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    P1["观测点 1：容器内部 eth0<br/>见到未改写私有地址<br/>src=172.30.0.2"] --> P2["观测点 2：宿主机 veth-h1<br/>见到出容器原始帧<br/>验证 veth 通路无丢包"]
    P2 --> P3["观测点 3：宿主机网桥 br0<br/>验证 FDB MAC 学习<br/>以及 br_netfilter 规则"]
    P3 --> P4["观测点 4：宿主机物理口 eth0<br/>见到 MASQUERADE 后地址<br/>src=10.0.0.5"]

    classDef p fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef nat fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class P1,P2,P3 p
    class P4 nat
```

图 4 报文从容器发出经过网桥与宿主协议栈的抓包点位对照

如上图所示，**永远先分清当前观测点站在地址改写的「前端」还是「后端」，然后再动手敲 `tcpdump` 命令**，能帮你避开绝大多数因为看到两个不同 IP 而产生的误判。

## 从手工脚本到自动化标准：容器网络模式与 CNI 插件的职责边界

走到这里，我们已经用纯手工命令把容器网络最核心的一套数据面从头到尾跑通了一遍。接下来我们把视角往上抬一层，看一看 Docker 等单机引擎以及 Kubernetes 集群，到底是怎么把刚才这套手工脚手架工程化、标准化的。

先看单机容器引擎最为人熟知的四种网络模式：`bridge`、`host`、`none` 和 `container:<name>`。其实只要跳出命令参数本身，站在刚才建起来的 `struct net` 视角去审视，这四种模式根本只是「要不要新建独立的 Network Namespace」以及「要不要由容器引擎自动帮你接线」这两个开关排列组合出来的四个象限：

- `bridge` 模式（默认）：就是我们前几节亲手搭建出来的完整模型——为容器分配独立的 Network Namespace、拉一对 `veth` 接入 `docker0`（或自定义网桥）、自动维护 `MASQUERADE` 出网与 `DNAT` 端口映射。需要特别注意的是，在 Docker 里默认 `docker0` 桥上的容器只能用 IP 互相访问，而通过 `docker network create` 建出来的自定义网桥网络，还会在容器的 `/etc/resolv.conf` 里注入一个嵌入式 DNS 地址 `127.0.0.11`，由守护进程自动完成同网络内的容器域名解析。
- `host` 模式：容器在创建时干脆不传 `CLONE_NEWNET` 标志，直接与宿主机共享同一套 Root Network Namespace。这样做彻底省去了 `veth pair`、网桥和 NAT 的所有转发成本，网络吞吐和延迟与宿主机裸机进程毫无二致，但也付出了一笔极其沉重的代价——**`host` 模式不仅销毁了网络端口隔离，还把宿主机本地网络栈里的所有高危监听接口一并暴露给了容器**（我们在下一篇文章就会看到，名噪一时的 `CVE-2020-15257` 正是利用 `host` 网络容器访问宿主机 `abstract` 命名空间 Unix Socket 的越权逃逸漏洞）。所以除非是运行网络监控探针或底层系统代理，业务容器应当严禁使用 `host` 模式。
- `none` 模式：内核老老实实替容器建好了独立的 Network Namespace，但引擎故意什么都不接，只留下一张孤零零的回环接口（或者仅拉起 `lo`）。表面上看它像一个什么都不能干的离线沙箱，其实这恰恰是最具扩展力的模式——它把「建房子」和「拉网线」彻底解耦，专门留给外部编排器或自定义网络插件去接管配置。
- `container:<id>` 模式：新容器在创建时既不自己建新网络栈，也不共享宿主机网络栈，而是通过 `setns()` 直接加入另一个已经跑起来的容器的 Network Namespace，两者共享完全同一块 `eth0`、同一个 IP 地址、同一套端口空间和同一个 `lo`。我们在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|为什么我们需要 Pod]] 一文中拆解过的 `pause` 沙箱与多容器共享网络栈，它的技术源头正是这个 `container` 模式。

再往 Kubernetes 集群和现代 `containerd` 生态往前迈一步，就会看到这套手工接线剧本最终演变成了一个全行业通用的插件标准——CNI（Container Network Interface，容器网络接口）。

前面讲 `none` 模式时我们刚刚提到过「把建沙箱和拉网线解耦」的思路。在 Kubernetes 里，`containerd` 的 CRI 插件只管把 `pause` 沙箱的空白 Network Namespace 建好，至于怎么往里面塞 `eth0`、分配什么 IP、插到哪座网桥上，运行时完全不管，而是直接去 `/etc/cni/net.d/` 目录里读取一份 JSON 配置，按顺序调用可执行二进制插件。

我们可以直接看一眼一台单机 Kubernetes 节点或 `containerd` 测试环境里最经典的一份标准 `bridge` CNI 配置文件：

```json
{
  "cniVersion": "1.0.0",
  "name": "k8s-pod-net",
  "plugins": [
    {
      "type": "bridge",
      "bridge": "cni0",
      "isGateway": true,
      "ipMasq": true,
      "hairpinMode": true,
      "ipam": {
        "type": "host-local",
        "ranges": [
          [{ "subnet": "10.244.0.0/24" }]
        ],
        "routes": [{ "dst": "0.0.0.0/0" }]
      }
    },
    {
      "type": "portmap",
      "capabilities": { "portMappings": true }
    }
  ]
}
```

请逐行对照上面这份 JSON 配置和我们前面手敲的命令，你会发现刚才的一切努力全部在这里严丝合缝地对上了号：配置里的 `"bridge": "cni0"` 就是我们建的 `br0`；`"isGateway": true` 负责给 `cni0` 配上网关地址 `10.244.0.1/24`；`"ipMasq": true` 自动安装我们在第三节写的那条 `MASQUERADE` 出网规则；`"hairpinMode": true` 负责给 `veth` 宿主机端打开发卡弯模式；内置的 `"type": "host-local"` IPAM（IP Address Management，IP 地址管理）插件则负责按位图顺序在 `/var/lib/cni/networks/` 里记录并分配不冲突的 `10.244.0.x` IP；最后串联在 `plugins` 数组第二个位置的 `portmap` 插件，则负责自动装上我们前面演示过的 `PREROUTING` 和 `OUTPUT` `DNAT` 端口映射规则。

而且 CNI 的接口设计秉承了与 `runc` 完全一致的 Unix 极简哲学：**没有常驻守护进程，只有用完即走的无状态短生命周期命令行工具**。

当沙箱启动时，运行时往插件的标准输入塞入上面那段 JSON，并通过环境变量传入 `CNI_COMMAND=ADD`、沙箱容器 ID 以及最核心的命名空间路径 `CNI_NETNS=/proc/<pause-pid>/ns/net`，`bridge` 二进制执行完创建 `veth`、拉起 `lo`、配置路由和规则后直接退出返回一段 JSON 结果。当 Pod 删除触发 `CNI_COMMAND=DEL` 时，即使对应的网卡或规则因为节点异常早就提前被清理过了，CNI 插件也必须保持严格的幂等性并静默返回成功，绝不卡死垃圾回收流程；此外，从 CNI v0.4.0 起还引入了 `CNI_COMMAND=CHECK`，允许 `kubelet` 定期检查沙箱里的网卡、IP 和路由有没有被人误删漂移。

我把今天手工演练的所有 Linux 原语、Docker 四大网络模式以及 Kubernetes CNI 链式插件之间的映射关系画在了下面这张对照图里，作为整套单机容器网络机制的总览收束。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph MANUAL["手工底层原语（本文实验）"]
        M1["ip netns add + lo up"]
        M2["veth pair + bridge br0"]
        M3["本地子网 IP 分配与路由"]
        M4["POSTROUTING MASQUERADE"]
        M5["PREROUTING/OUTPUT DNAT + hairpin"]
    end

    subgraph CNI["Kubernetes CNI 链式自动化"]
        C1["CRI RunPodSandbox + loopback 插件"]
        C2["CNI bridge 插件"]
        C3["IPAM host-local 插件"]
        C4["ipMasq: true 开关"]
        C5["CNI portmap 插件 + hairpinMode"]
    end

    M1 -.->|"自动化封装"| C1
    M2 -.->|"自动化封装"| C2
    M3 -.->|"自动化封装"| C3
    M4 -.->|"自动化封装"| C4
    M5 -.->|"自动化封装"| C5

    classDef m fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef c fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class M1,M2,M3,M4,M5 m
    class C1,C2,C3,C4,C5 c
```

图 5 从手工 ip netns 操作到 CNI 链式插件的自动化映射关系

从上图中不难看出，理解了手工版，任何上层容器网络插件的黑盒就都被撕开了。

**`iptables` 的线性查表与单机 NAT 边界，决定了它只适合小规模节点内转发；一旦进入大规模集群，容器网络就必须交给 IPVS、`nftables` 与 `eBPF` 数据面。**

当规模放大到成百上千台节点和数万个 Service 时，这套基于 `veth pair + Linux Bridge + iptables NAT` 的经典单机数据面就会立刻露出三道清晰的天花板。

第一，私有网桥段无法直接跨出宿主机，跨主机 Pod 通信必须叠加上像 VXLAN 这样的三层隧道封装（伴随 50 字节额外包头开销以及内层 MTU 从 `1500` 退化为 `1450` 的分片风险），或者借助 BGP 把容器子网注入底层物理路由，这部分跨节点机制会在 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|Kubernetes 网络模型与 CNI 跨主机通信]] 里完整展开。

第二，Kubernetes 里 `Pod` 之间讲究「无 NAT 扁平互通」，所有集群虚拟 IP（`Service ClusterIP`）的负载均衡虽然早期靠的也是 `iptables DNAT` 和 `conntrack`，但几万条规则线性匹配会让 CPU 消耗和规则下发延迟暴增，这正是后来业界陆续转向 `IPVS`、`nftables` 乃至直接用 `eBPF` 在 Socket 和 TC 钩子层绕过网桥与 `iptables` 链（见 [[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|Service、EndpointSlice 与 kube-proxy]]）的深层动因；第三，在服务网格场景下，[[云原生/服务网格/00 专栏导览|服务网格]] Sidecar 还会在同一 `Network Namespace` 内部再用 `iptables REDIRECT` 把流量劫持进 Envoy 代理。

不过无论上层 CNI 和数据面演进得多么炫酷，只要一台单机节点还在用标准虚拟网卡跑容器，这套用 `Network Namespace`、`veth pair`、`Linux Bridge` 与 `conntrack` 搭起来的经典路径，永远是你定位容器「断网、丢包、改错地址」时最可靠的第一性参照物。

## 总结

在今天这篇文章中，我为你详细讲解了单机容器网络的数据面原理，从一块空白的 `Network Namespace` 出发，一步步用 Linux 原生积木搭出了一套完整可验证的容器互联网络。

回顾整条推演主线，我们先看清了 `Network Namespace` 只是整套网络协议栈的静态隔离边界，刚建好时连 `lo` 都处于未激活状态，随后借助 `veth pair` 成对跨界虚拟网线、`ethtool`/`iflink` 双向索引定位以及充当二层软件交换机与三层默认网关双重角色的 `Linux Bridge`，解决了同机容器互相发现与通信的问题；接着我们亲手打开 `ip_forward`、配置 `POSTROUTING MASQUERADE` 与 `PREROUTING`/`OUTPUT DNAT`、开启 `hairpin_mode` 解决发卡弯回环并剖析了连接跟踪账本 `conntrack` 与跨界桥梁 `br_netfilter` 的工作机制；随后通过逐跳追踪同机二层转发和出网加回包路径上二层 MAC、三层 IP 与四层端口的真实变换，把多点 `tcpdump` 抓包排查方法论落在了实处；最后揭示了 Docker 四种网络模式与 CNI 无状态链式插件（`bridge`、`host-local`、`portmap`）的职责对应关系。

到这里，我们已经把容器运转所依赖的全部核心维度——进程视图（Namespace）、物理资源（Cgroups）、文件系统（rootfs/OverlayFS）、运行时链条（CRI/shim/runc）和网络数据面——全部拼齐。

不过，有一个从第一篇开始就悬在头顶的根本问题却始终没有解决：所有这些被隔离、限流、接上网线的容器进程，归根结底依然共享着同一颗宿主机 Linux 内核。当一个心怀恶意的进程开始利用内核系统调用漏洞或特权挂载路径发起反扑时，这些围墙究竟有多脆弱，我们又该如何搭建起真正可靠的纵深防御乃至跳出共享内核的沙箱容器呢？在下一篇文章中，我将带你一起直面容器安全的终极边界。

## 参考资料

1. Linux Programmer's Manual, `network_namespaces(7)`, `veth(4)`, `ip-link(8)`, `ip-netns(8)`, `bridge(8)`: https://man7.org/linux/man-pages/man7/network_namespaces.7.html
2. Linux Kernel Documentation, *Netfilter & Bridge-Netfilter (`br_netfilter`)*: https://docs.kernel.org/networking/bridge.html
3. Cloud Native Computing Foundation (CNCF), *Container Network Interface (CNI) Specification* & *Reference Plugins (`bridge`, `host-local`, `portmap`)*: https://github.com/containernetworking/cni/blob/main/SPEC.md
4. Docker Official Documentation, *Networking overview & Bridge network driver*: https://docs.docker.com/network/drivers/bridge/
5. Kubernetes Official Documentation, *Cluster Networking & Network Plugins*: https://kubernetes.io/docs/concepts/cluster-administration/networking/
6. Netfilter / iptables Project Documentation, *Connection Tracking (`conntrack`) & NAT HOWTO*: https://www.netfilter.org/documentation/
