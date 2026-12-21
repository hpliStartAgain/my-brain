---
title: "01 网络设备全景——netdev 抽象与你会遇到的设备类型"
date: 2026-12-21
tags: [Linux, 网络, 虚拟化, 内核, 故障排查]
keywords: [netdev, net_device, ifindex, iflink, ndo_start_xmit, rtnl_link_ops, veth, bridge, bond, vlan, macvlan, ipvlan, tun, tap, vxlan, wireguard, netns, operstate, LOWER_UP, promisc, tx_queue_len]
aliases: ["netdev 抽象", "Linux 网络设备类型", "ip link 输出解读", "ifindex 与设备名"]
---

# 01 网络设备全景——netdev 抽象与你会遇到的设备类型

**摘要：**

在前面几篇文章里，我们沿着 socket、协议栈和收发路径，走完了一个报文从应用到网卡的旅程，也看到了软中断、NAPI 与队列在背后如何协作，但有一层设施始终没有被正面打开，那就是 Linux 到底用什么对象表示一块网络设备。你在机器上敲下 `ip link`，会看到 `lo`、`eth0`、`docker0`、`veth*`、`cali*`、`flannel.1`、`tunl0`、`bond0`、`wg0` 这些名字，它们有的接硬件，有的是软件开关，有的通到用户态进程，但在内核里都收敛成同一个 `struct net_device`，发送动作则收敛成同一个 `ndo_start_xmit`。本文沿着这条主线展开，先拆开 `net_device` 的身份、队列与操作表，再走一遍 `dev_queue_xmit` 到 `ndo_start_xmit` 的发送路径，然后把物理网卡、`lo`、`veth`、`bridge`、`bond`、`vlan`、`macvlan`/`ipvlan`、`tun`/`tap`、`dummy`、`vxlan`/`gre`/`ipip` 与 `wireguard` 这十一类设备的收发行为逐一摊开，接着讲清类型的两层含义、`kind` 与 `netns` 归属、`ifindex` 与名字的区别，最后回到 `ip link` 的每一列，解释 `UP`、`LOWER_UP`、`state UNKNOWN`、`MTU`、`qlen` 与 `promisc` 这些最容易被读错的状态字段。文章的重点不在背下十一种设备的参数，而在于理解它们共享同一套骨架之后，差异究竟发生在哪一步。读完你应当能回答两个问题：一块陌生设备在转发时究竟做什么，以及一串看似正常或异常的状态位到底说明了什么。

## 从一条 `ip link` 输出说起：内核为什么需要 net_device

在上一篇文章 [[Linux/网络转发与虚拟网络/00 专栏导览|专栏导览]] 中，我为你梳理了这条专栏的主线，也说明了后面的文章要沿着转发、封装、策略与观测一层层展开；而在 [[Linux/网络协议栈与套接字/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP|网络包的完整收发路径]] 那一篇里，我们已经从 NAPI 和软中断的角度看过报文进入协议栈的过程。

今天这篇文章，我们就把镜头再拉近一层，落到那个在协议栈最下方、承上启下的对象上，也就是 Linux 的网络设备。

在接手一台运行着 Docker 或 Kubernetes 的宿主机时，我通常先敲 `ip link`，因为这一屏输出几乎把整台机器的网络结构都摊开了。

```text
1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000
    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT group default qlen 1000
    link/ether 3c:ec:ef:1a:2b:3c brd ff:ff:ff:ff:ff:ff
3: docker0: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue state DOWN mode DEFAULT group default qlen 1000
    link/ether 02:42:5f:11:00:01 brd ff:ff:ff:ff:ff:ff
4: veth1a9c3d7@if3: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000
    link/ether 8a:6f:11:22:33:44 brd ff:ff:ff:ff:ff:ff link-netnsid 0
```

第一次看这份输出，问题会成串冒出来：为什么 `lo` 的 MTU 是 65536 而 `eth0` 是 1500，为什么 `docker0` 明明显示了 `UP` 却又写着 `state DOWN`，`veth1a9c3d7@if3` 里的 `@if3` 到底指向谁，`qdisc noqueue` 和 `qdisc mq` 的差别要不要紧，`state UNKNOWN` 是不是说明设备坏了。

这些问题看起来零散，实际上各自落在三个不同层面上：这块设备是什么类型，它此刻处于什么状态，以及一个报文从它进来或出去时会被怎么处理。

本文就按这三个层面组织，不过在此之前，我需要先回答一个更根本的问题：内核为什么要把物理网卡、软件交换机和用户态隧道都抽象成同一个东西？

你可以先做一个思想实验：如果内核不为设备设一层统一抽象，而是让以太网、回环、隧道、网桥各自实现一套收发接口，会发生什么。

路由表在选出口时要判断设备类型，邻居子系统在解析下一跳时要判断设备类型，netfilter 在五个钩子点上要判断设备类型，qdisc 在排队时还要判断设备类型，任何一层只要出现一次 `switch (dev->type)`，后面每增加一种设备就要把所有这些分支重新改一遍。

有了 `struct net_device`，这些上层模块只需要面对一组固定的字段和回调表，设备之间的差异被压进驱动自己的实现里，协议栈不必知道对面是 DMA 环、一段内存里的对端，还是一个正在等待用户态 `read()` 的字符设备队列。

**netdev 抽象要解决的，不是让设备长得一样，而是让上层只面对一种对象。**

这句话听起来简单，但正是它支撑了后面几乎所有的转发能力：网桥可以挂在 `veth` 上，也可以挂在物理网卡上；`VLAN` 可以叠在 `bond` 上，也可以叠在 `vxlan` 上；`tcpdump` 可以挂在任何一块设备上，而协议栈并不觉得这些挂载对象有什么本质不同。

把机器上常见的设备按「报文最终去了哪里」分成几族，再放回统一抽象之上，就会得到下面这张关系图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph U["统一层：struct net_device"]
        ND["身份、队列、统计、netns 归属"]
        XMIT["ndo_start_xmit：唯一的发送入口"]
        ND --> XMIT
    end

    subgraph H["硬件一族"]
        ETH["eth0 / ens3：DMA 环与 NAPI"]
    end

    subgraph S["纯软件一族"]
        LO["lo / veth / bridge"]
        AGG["bond / vlan / macvlan / ipvlan / dummy"]
    end

    subgraph P["用户态一族"]
        TUN["tun / tap：/dev/net/tun"]
    end

    subgraph T["封装一族"]
        ENC["vxlan / gre / ipip / wireguard"]
    end

    U --> H
    U --> S
    U --> P
    U --> T
    ETH -->|"DMA 与中断"| WIRE["物理链路"]
    TUN -->|"read / write"| APP["用户态程序"]
    ENC -->|"封装后重新查路由"| U

    classDef core fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef group fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef edge fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class ND,XMIT core
    class ETH,LO,AGG,TUN,ENC group
    class WIRE,APP edge
```

如上图所示，无论设备属于哪一族，它对上层暴露的都只有「接收一个报文」和「发送一个报文」两个方向，至于背后是 DMA、一次函数调用，还是一次字符设备读写，协议栈并不关心；这正是 netdev 抽象的价值，也是后面所有设备能拼装在一起的前提。

把 `struct net_device` 的作用拆开看，它统一的第一件事是身份，每块设备在所属命名空间里有一个名字和一个 `ifindex`，netlink、sysfs、`/proc/net/dev` 与 ethtool 都靠这两个字段找到它。

统一的第二件事是发送入口，所有设备的出方向最终都要经过 `ndo_start_xmit` 这一个回调，物理网卡在这里写 DMA 描述符环，`veth` 在这里把 skb 推给对端，`tun` 在这里把 skb 排进字符设备队列，`dummy` 在这里把报文释放掉。

统一的第三件事是统计，`ip -s link` 与 `/proc/net/dev` 里的收发计数对所有设备都成立，`lo` 的 rx 与 tx 包数永远相等，就是因为它的发送最终变成了自己的接收。

统一的第四件事是归属，每块设备属于且只属于一个网络命名空间，这条规则决定了你在宿主机里为什么看不到容器里的 `eth0`，也决定了 `ip link set dev X netns Y` 做的到底是移动还是复制。

有意没有统一的是另一类东西：这块设备有没有物理端口，有没有 MAC 地址，能不能承载二层广播，这些差异被留在 `type`、`features` 与各驱动自己的行为里，没有上升成统一抽象；如果把「物理端口」也硬塞进 `net_device`，`lo` 和 `veth` 就没法用同一套代码表示。

理解了这层抽象存在的理由，我们就可以拆开它的数据结构，看看到底是哪几个字段和回调让上述四件事成立的。

## 十一种设备如何转发：从 ndo_start_xmit 到接收路径

在 `include/linux/netdevice.h` 里，`struct net_device` 是一个上千行的大结构体，逐字段罗列没有意义，我把它和转发相关、最值得你记住的部分摘出来，放在下面这段简化代码里。

```c
struct net_device {
    char name[IFNAMSIZ];                    /* 设备名，最长 15 字节 */
    int ifindex;                            /* 本命名空间内的设备编号 */
    unsigned int flags;                     /* IFF_UP、IFF_PROMISC 等标志 */
    unsigned int mtu;                       /* 三层报文最大长度 */
    unsigned short type;                    /* ARPHRD_ETHER、ARPHRD_NONE 等 */
    unsigned short addr_len;                /* 链路层地址长度 */
    unsigned int tx_queue_len;              /* 出口队列长度参数 */
    unsigned int num_tx_queues;             /* 发送队列数量 */
    const struct net_device_ops *netdev_ops;/* 打开、关闭、发送等回调 */
    const struct ethtool_ops *ethtool_ops;  /* ethtool 查询与配置回调 */
    possible_net_t nd_net;                  /* 所属网络命名空间 */
    unsigned long features;                 /* 校验和、分段、聚合等能力位 */
    /* 省略队列、统计、邻居、sysfs 等大量字段 */
};
```

这段代码里，`name` 与 `ifindex` 是身份，`mtu`、`type` 与 `addr_len` 是链路参数，`tx_queue_len` 与 `num_tx_queues` 是队列参数，`netdev_ops` 与 `ethtool_ops` 是两张回调表，`nd_net` 是归属，`features` 是设备能力位；真正需要你记住的不是字段名，而是它把协议栈关心的所有设备信息都收进了同一个对象。

操作表里的 `netdev_ops` 是设备与协议栈之间的合同，发送、打开、关闭、改 MTU、改 MAC 都在这张表里，其中 `ndo_start_xmit` 是报文出口的最后一站。

```c
struct net_device_ops {
    int (*ndo_init)(struct net_device *dev);
    void (*ndo_uninit)(struct net_device *dev);
    int (*ndo_open)(struct net_device *dev);
    int (*ndo_stop)(struct net_device *dev);
    netdev_tx_t (*ndo_start_xmit)(struct sk_buff *skb,
                                  struct net_device *dev);
    int (*ndo_set_mac_address)(struct net_device *dev, void *addr);
    int (*ndo_change_mtu)(struct net_device *dev, int new_mtu);
    /* 省略几十个可选回调 */
};
```

`ndo_start_xmit` 的签名非常克制，它只接收一个 skb 和一个设备指针，返回 `netdev_tx_t`，也就是 `NETDEV_TX_OK` 或 `NETDEV_TX_BUSY`；所有设备在出口处的差异，最后都被压缩成了这个函数的不同实现。

**所有设备的发送动作，最终都收敛到 `ndo_start_xmit` 这一个函数指针上。**

从路由或邻居子系统选定出口设备之后，报文会进入 `dev_queue_xmit()`，然后沿出口队列、`dev_hard_start_xmit()` 一路走到 `ndo_start_xmit()`，这条主干可以用下面这张图表示。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["路由与邻居子系统<br/>选定出口设备"] --> B["dev_queue_xmit()"]
    B --> C{"设备是否 noqueue"}
    C -->|"是"| D["dev_hard_start_xmit()"]
    C -->|"否"| E["qdisc 入队与出队"]
    E --> D
    D --> F["ndo_start_xmit(skb, dev)"]
    F --> G1["物理网卡：写 DMA 描述符环"]
    F --> G2["veth：交给对端接收路径"]
    F --> G3["tun / tap：排入字符设备读队列"]
    F --> G4["bridge / bond：选端口后再次发送"]
    F --> G5["隧道：封装后重新查路由"]

    classDef path fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef key fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class A,B,C,D,E path
    class F key
```

从上图不难看出，`ndo_start_xmit` 只是整条出口链路的最后一公里，在它之前还有 qdisc 的排队与出队，而这一步决定了报文什么时候被交给设备、以什么节奏被交给设备。

`dev_queue_xmit()` 会先根据设备是否带队列选择路径，对于 `lo`、`veth`、`bridge` 这类被标记为 `IFF_NO_QUEUE` 的设备，`qdisc` 显示为 `noqueue`，报文直接进入 `dev_hard_start_xmit()`；对于物理网卡，报文先要经过 `mq`、`fq_codel` 之类的排队规则，排队长度由 `tx_queue_len` 或 qdisc 自己的限制决定。

**发送函数只负责把 skb 交出去，不负责决定下一跳是谁。**

`veth` 只把报文交给对端，`bridge` 只决定从哪个端口发出，`vxlan` 只负责封装后重新走一遍出口路由，至于下一跳该是哪个 IP、该用哪块网卡，那是路由表与邻居子系统在上一步已经决定好的事情。

还有一个容易忽略的细节是 `ndo_start_xmit` 的返回值，`NETDEV_TX_OK` 表示报文已经交给硬件或对端，`NETDEV_TX_BUSY` 则表示设备暂时没有能力接收；前者不保证报文已经送达，后者也不等于报文丢失，具体怎么重试取决于 qdisc 和驱动的队列停止逻辑，关于排队与队列结构，我在 [[Linux/网络转发与虚拟网络/12 qdisc 与带宽控制——报文在出口排队的三种结构|qdisc 与带宽控制]] 一篇里还会展开。

接收方向则没有这么统一的入口，硬件收包走 NAPI 轮询，软件设备通过 `netif_rx()` 或 `__netif_rx()` 注入，隧道解封装后把内层报文重新送进接收路径，最终都会汇入 `__netif_receive_skb_core()` 这一层分发逻辑，按协议类型交给 IP 层或网桥的接收钩子。

理解了这条主干，我们就可以把机器上常见的十一种设备逐个放进同一个框架里看：它们的差别不在「能不能收发包」，而在发送时把报文交给谁、接收时从哪里拿到报文、以及有没有自己的 MAC 与协议栈。

物理网卡是 `eth0`、`ens3`、`enp3s0`、`eno1` 这类设备，也是唯一有真实硬件对端的一族。

发送时驱动把 skb 映射成 DMA 地址写进描述符环，硬件异步发完后回写完成状态并触发中断清理，接收时硬件把帧 DMA 到预分配的缓冲区，驱动在 NAPI 轮询里把它包装成 skb 上送。

它的 `qdisc` 通常是 `mq` 或多队列实现，因为现代网卡有多组硬件发送队列与中断，队列与 CPU 的对应关系直接影响多核利用率，这部分细节属于前面提到的完整收发路径那一篇。

物理网卡也是唯一会受物理链路状态影响的设备族，`ip link set dev eth0 up` 只会让 `UP` 出现，`LOWER_UP` 要等网线插好、对端端口协商完成才会出现，而对端交换机端口被关掉时，先消失的是 `LOWER_UP`，`UP` 仍然留在那一行里。

`lo` 经常被当成一个虚拟设备一笔带过，但它其实是内核为每个网络命名空间创建的一等公民。

`drivers/net/loopback.c` 里注册了按命名空间初始化的钩子，每建一个网络命名空间就分配并注册一个 `lo`，它的 `ifindex` 固定为 1，MTU 写死为 64 KiB。

这个 64 KiB 的选择很直接：IPv4 数据报最大 65535 字节，二层再留一点头部余量，取 65536 就让任何合法的 IP 报文都不需要在 `lo` 上分片，本地闭环测试不会因为 MTU 出现意外。

`loopback_xmit()` 做的事情比物理网卡少得多：清掉时间戳、脱钩 socket、设置协议号，然后调用 `__netif_rx()` 把 skb 直接送进接收路径，所以 `ip -s link show lo` 的 rx 与 tx 计数永远相等。

它的 `qdisc` 是 `noqueue`，因为发送根本没有走到排队等硬件那一步，给它调 `tx_queue_len` 或套限速规则都不会改变什么。

需要纠正一个流传很广的说法：`lo` 并不是天生就 UP 的，内核注册它时只设了 `IFF_LOOPBACK`，没有设 `IFF_UP`，新建网络命名空间里的 `lo` 默认是 `DOWN`，`127.0.0.0/8` 这条本地路由也要等它起来才出现。

所以 `ip netns add lab` 之后直接 `ip netns exec lab ping 127.0.0.1` 会得到 `Network is unreachable`，容器里的 `lo` 也需要 CNI 插件或运行时执行 `ip link set lo up`，这条在现场排查里非常常见，[[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 会把这一步当作排障第一步。

`lo` 拉起之后，标志位会长期保持 `UP` 和 `LOWER_UP`，但 `state` 却显示 `UNKNOWN`，原因不是故障，而是它从未上报过 carrier 变化，这一点我们在状态一节还会细讲。

最后，`lo` 被标记为不可迁移，老内核用 `NETIF_F_NETNS_LOCAL` 特性位表达，6.12 时代短暂改成 `netns_local` 字段，6.15 起统一叫 `netns_immutable`，`dev_change_net_namespace()` 一进来就检查它并直接拒绝。

`veth` 是一对成对创建的设备，命令是 `ip link add veth0 type veth peer name veth1`，两端各自是独立的 `net_device`，各有自己的 MAC、`ifindex` 与统计，也可以分别放进不同的网络命名空间。

但从转发行为看，它们不是两张网卡，而是一根管子的两个口：从一头进去的报文会从另一头的接收路径出来，中间没有物理介质、没有协商、也没有冲突检测。

**veth 不是两张网卡，而是一根管子的两个口。**

所以 `veth` 两端之间不存在「链路速率」这个概念，`ethtool` 报出来的速率没有实际意义，拿它去评估吞吐或者做带宽告警，只会得到误导人的数字。

三个推论经常被忽略：第一，`veth` 没有自己的外部端口，它只连接两个协议栈实例，只有把一端放进容器、另一端留在宿主机并挂到网桥上，才算把容器接进了网络；第二，删除任意一端，另一端会一起消失，容器退出后宿主机上残留一个 `NO-CARRIER` 的 `veth*`，通常说明对端已经销毁而这一端没清理干净；第三，它的链路状态由对端决定，对端打开了，这一端才会出现 `LOWER_UP`。

与物理网卡相比，`veth` 没有 `ndo_open` 里那一套硬件初始化，它的发送函数拿到 skb 后把设备指针改成对端，再交给对端的接收路径；较新内核还为 `veth` 引入了 NAPI 模式与批量收包，把原来纯粹同步的函数调用改成了可以聚合的接收路径，但「一头进、另一头出」这个语义没有变。

在宿主机上看到 `veth*` 处于 `NO-CARRIER` 时，第一反应应该是容器那头没了或还没起来，而不是宿主机网卡坏了；`veth` 的 `type` 是 `ARPHRD_ETHER`，所以它在 `ip link` 里显示 `link/ether`，和物理网卡长得一样。

`bridge` 设备就是一台软交换机，它有一张 MAC 转发表，也就是 FDB，会学习、会转发、会在未知目的时泛洪。

**网桥是宿主机上的软交换机，容器网卡只是插在它上面的端口。**

报文从成员口进来时，如果目的 MAC 是网桥自己的地址、广播地址或组播地址，报文会上送本机协议栈；否则查 FDB 决定从哪个端口发出，未命中就泛洪到除入口以外的所有端口。

网桥自己配了 IP 时，它发出的报文走自己的 `ndo_start_xmit`，按同样的 FDB 与泛洪规则选择一个端口发出去；所以 `docker0` 既是容器的网关，也是一台交换机，只是它的成员口是 `veth`，不是物理网线。

`ip -d link show br0` 里能看到三个最关键的默认值：`stp_state` 默认是 0，表示生成树协议默认关闭；`ageing_time` 默认是 30000，单位是百分之一秒，也就是 300 秒；`vlan_filtering` 默认是 0，表示网桥把成员口放在同一个广播域里，不做 VLAN 过滤。

这三个默认值解释了两类最常见的网桥事故：接错线形成环路时没有 STP 兜底，广播会迅速放大成风暴；以为网桥会自动隔离 VLAN，结果不同网段的流量在同一个广播域里串了。

网桥还会把所有成员口设为混杂模式，`br_add_if()` 里对成员口调用 `dev_set_promiscuity(dev, 1)`，同时把网桥设备自身设为全组播，所以宿主机上接了网桥的物理网卡出现 `PROMISC` 是正常现象，不是有人在抓包。

这里要把两个 netdev 分清：`br0` 是网桥设备本身，成员口 `eth0` 或 `veth*` 才是端口，成员口在 `ip link` 里带 `master br0`，这个 `master` 与 bond 的主从关系共用同一个属性，但语义完全不同。

网桥的转发细节、FDB 学习、泛洪与 STP，我在下一篇《二层转发与网桥》里会完整展开，这里先记住它在设备层的位置。

把容器里最常见的设备拓扑画在一张图上，你就能看清 `eth0`、`veth`、网桥与物理网卡之间的关系，以及抓包点为什么决定了你看到的是哪一段。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph C["容器命名空间"]
        CETH["eth0@if3"]
        CTAP["容器内抓包点"]
    end
    subgraph H["宿主机命名空间"]
        HVETH["veth1a9c3d7@if4"]
        BR["br-3f2a1c9d：查 FDB 转发或泛洪"]
        PETH["eth0：物理网卡"]
        VX["flannel.1：VXLAN 设备"]
    end
    CETH <-->|"同一对 veth 的两端"| HVETH
    HVETH --> BR
    BR --> PETH
    BR --> VX
    VX --> PETH
    CETH -.-> CTAP
    HVETH -.-> CTAP
    BR -.-> CTAP
    PETH -.-> CTAP

    classDef container fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef host fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef wire fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class CETH container
    class HVETH,BR,PETH,VX host
    class CTAP wire
```

如上图所示，容器里的 `eth0` 与宿主机上的 `veth` 是同一根管子的两头，网桥只出现在宿主机侧，物理网卡才是真正接外部链路的那一段；在容器里抓包看到的是进容器之前的帧，在网桥上抓包看到的是二层转发中的帧，在物理网卡上抓包看到的还要加上封装或剥离之后的样子。

`bond` 把多张物理网卡聚合成一个逻辑设备，对外表现为一个有 MAC、有 MTU、有队列的 netdev，上层把 IP 与路由配在 `bond0` 上，成员口只负责转发，不参与三层配置。

它最值得注意的不对称在收发两端：接收侧是并集，哪个成员口收到都算 `bond` 收到，全部交给上层；发送侧是策略，`bond` 按模式从成员口里挑一个，把 skb 交给那个成员口的发送函数。

常见的模式有七种，`balance-rr` 逐包轮转，`active-backup` 只用一个口、其余待命，`802.3ad` 按 LACP 协商出的聚合组分配，`balance-xor` 按哈希选口，`broadcast` 每个口都发一份，另外还有 `balance-tlb` 与 `balance-alb` 两种把发送或收发负载都纳入算法的方式。

`team` 是同一目标的后继实现，它把策略逻辑挪到了用户态守护进程 `teamd`，内核侧只保留数据通道；两者的设备模型一致，排查方式也相似，只是 `team` 的策略配置不在 `/proc/net/bonding/` 里。

`ip -d link show bond0` 会打印 `bond mode ...` 与 `active_slave`，成员口上会出现 `bond_slave` 加上 MII 状态，真正排查 bond 问题时，入口不在 `bond0` 设备上，而在 `/proc/net/bonding/bond0` 里的每个 slave 状态、`MII Status`、`Link Failure Count` 与 LACP 协商结果。

七种模式的取舍、`miimon` 与 `updelay` 的配合、offload 与聚合的冲突，[[Linux/网络转发与虚拟网络/11 网卡特性与链路聚合——offload、bond 与 ethtool 读数|网卡特性与链路聚合]] 会逐条处理。

`vlan` 设备来自 `ip link add link eth0 name eth0.100 type vlan id 100`，它做的事很单纯：在二层帧的源 MAC 之后插入 4 字节的 802.1Q 头，写入 VLAN ID，再把帧交给父设备发出。

接收方向相反，父设备收到带标签帧后按 VLAN ID 匹配到对应的 `vlan` 设备，剥掉标签，再当作该设备收到一个普通以太网帧。

它的 `dev->type` 是以太网，所以 `ip link` 里显示 `link/ether`，MAC 通常与父设备相同，也可以配置成独立地址；它自己没有队列，`qdisc` 显示 `noqueue`，因为排队发生在父设备上。

`ip -d link show eth0.100` 会打印 `vlan protocol 802.1Q id 100 <REORDER_HDR>`，其中 `REORDER_HDR` 允许在出队时重排头部，同族标志还有 `GVRP`、`MVRP`、`LOOSE_BINDING` 与 `BRIDGE_BINDING`。

这里有一个高频误区：以为 `vlan` 设备是给网卡加了标签能力，其实它是纯软件实现，标签由内核在 skb 里插入，网卡本身不需要支持 802.1Q；这也解释了为什么在父设备上抓包能看到带标签的帧，而在 `vlan` 设备上抓包看到的是已经剥掉标签的帧。

标签与过滤的完整语义，包括 PVID、access 与 trunk、`vlan` 设备与 `bridge vlan_filtering` 的区别，我在 VLAN 那一篇里展开。

`macvlan` 与 `ipvlan` 解决同一个问题：让一个容器或一个命名空间拿到「看起来独立、实际共用一张物理网卡」的网络身份，做法都是往父设备上挂一个接收钩子，父设备收到的帧先进钩子，由钩子决定交给哪个子接口。

`macvlan` 的取法是给每个子接口一个独立 MAC，报文出去时把源 MAC 换成子接口的 MAC，进来时父设备按目的 MAC 分发；它的模式有 `private`、`vepa`、`bridge`、`passthru`、`source` 五种，`ip -d link show` 会打印 `macvlan mode bridge` 这样的字样。

`ipvlan` 的取法相反，子接口共享父设备 MAC，改用三层地址做区分，模式有 `l3`、`l3s`、`l2` 三种，还可以带 `bridge`、`private`、`vepa` 三个标志。

L3 模式下父设备的钩子按目的 IP 判断报文属于哪个子接口，L3S 在 L3 之上补齐了对称性，让依赖双向流表的 conntrack 能正常工作，代价是一点性能；L2 模式按 MAC 走二层语义，允许广播与组播，而内核对 L3 模式的限制很明确：子接口收发不了组播与广播流量，依赖广播的协议会失效。

两者最实用的差别在交换机那一侧：`macvlan` 让上游交换机在一个端口后看到多个 MAC，可能触发端口安全或 MAC 学习上限，父设备的单播过滤表也要为每个子接口增加表项；`ipvlan` 对外仍是一个端口一个 MAC，更像一台普通主机，适合交换机限制单端口单 MAC 的环境。

还有一个流传很广的说法需要纠正：`macvlan` 并不必然把物理网卡设成混杂模式，正常模式下它做的是把子接口 MAC 加入父设备的单播过滤表，`macvlan_open()` 里调用 `dev_uc_add(lowerdev, dev->dev_addr)`，只有 `passthru` 模式才会把父设备设为混杂，除非显式加了 `nopromisc` 标志。

同样容易踩的坑是宿主机与 `macvlan` 子接口通信：子接口与父设备所在的协议栈之间不构成二层环路，宿主机发往子接口 MAC 的帧不会被父设备收回来，所以宿主机默认 ping 不通子接口，要在宿主机上也建一个同父设备的 `macvlan` 接口，或者改用网桥方案。

这里也把 `macvlan` 与 `ipvlan` 的一个核心差异放在一起说清楚：前者用 MAC 隔离、把压力转给交换机与父设备的过滤表，后者用 IP 隔离、把灵活性让位于对称性与协议的完整性，选择之前先看交换机允许一个端口后出现多少 MAC。

`tun` 与 `tap` 和前八种都不同，它们有用户态对端，设备对应 `/dev/net/tun` 这个字符设备，用户态程序打开它、通过 `TUNSETIFF` 绑定到一个 netdev，之后内核发出的报文会出现在字符设备的读队列里，用户态写进去的报文会出现在内核的接收路径上。

两者的差别只有一层：`tun` 面向 IP 报文，`dev->type` 是 `ARPHRD_NONE`，`ip link` 里显示 `link/none`；`tap` 面向以太网帧，显示 `link/ether`。

`tun` 没有链路层头部，MTU 与 IP 报文长度直接对应；`tap` 有以太网头，MTU 语义与普通网卡一致；用户态读写时是否带 4 字节的包信息头，由 `ip tuntap add ... pi` 或 `TUNSETIFF` 的标志决定，这个头里携带了 IP 版本、协议与标志位。

生命周期有一处很容易踩：程序自己 `open("/dev/net/tun")` 创建的设备不是持久的，进程一关文件描述符，设备与相关配置就消失；`ip tuntap add dev tun0 mode tun` 创建的设备是持久的，因为该命令设置了 `TUNSETPERSIST`，进程退出后设备还在。

在 netdev 层面，它保留了真实队列，`qlen` 默认是 500，因为用户态可能来不及读，报文需要在这里等待，堆积的表现就是队列被占满后丢包；所以 `tun` 的瓶颈经常不在内核而在用户态的读取速度，这一点与 `veth` 完全不同。

再往上走，VPN、容器网络插件与虚拟机网络都会用到 `tun`/`tap`，它们在封装模型上的共性与差异，[[Linux/网络转发与虚拟网络/10 隧道与封装——tun 与 tap 到 VXLAN 的共性模型|隧道与封装]] 会单独讲。

`dummy` 是最简单的实现，`ip link add dummy0 type dummy` 创建出来的设备用 `ether_setup()` 初始化，所以有以太网类型的 MAC 与广播地址，同时被设成 `NOARP`，因为它对面没有东西会回应 ARP。

它的发送函数只做一件事：把报文计数后释放，所以从 `dummy` 发出的报文永远到不了任何地方，也不会有报文从外面进来。

它的用途不是网络，而是占位：需要一个稳定的 IP 或稳定的设备名来承载路由、探测、keepalived 的 VIP，或者某些软件对「必须有一块网卡」有硬性要求时，挂一个 `dummy` 是最省事的做法。

它还可以通过 `ip link set dev dummy0 carrier on|off` 人为制造链路状态变化，用来测试上层对 carrier 的反应，这也是它少数能主动影响状态的入口。

`vxlan`、`gre`、`ipip` 的共同点是「一个报文出去之前先被加一层头，再从某块真实设备发出去」，差别在封装层次与内层有没有链路头。

`ipip` 把整个 IP 包塞进另一个 IP 包，只多一层外层 IP 头，`ip link` 里显示 `link/ipip`；`gre` 在 IP 之上再加一层 GRE 头，可以承载更多协议，显示 `link/gre`；`vxlan` 把整个以太网帧塞进 UDP，多出 UDP、外层 IP 与 VXLAN 头，内层是二层帧，所以它有 `link/ether` 的 MAC 地址。

在 netdev 层面它们都是设备：`ip link add vxlan0 type vxlan id 42 dev eth0 dstport 4789`，VXLAN 头里的 VNI 是 VTEP 识别某个帧该不该归自己处理的标识，`vxlan` 设备往往还会保存 `local`、`remote`、`dstport` 等参数。

接收方向的路径是「真实设备收到外层报文，隧道设备解封装，内层报文被重新注入接收路径」，解封装后的内层包会完整地再走一遍接收流程，包括可能再次被转发、被 netfilter 处理、被 conntrack 记录；所以一条隧道前后抓包，同一个报文在 Wireshark 里出现两次并不奇怪，一次外层一次内层。

它们的 MTU 都比底层设备小，差值就是封装开销，`ipip` 是 20 字节，`gre` 至少 24 字节，`vxlan` 按 IPv4 外层算至少 36 字节、按 IPv6 外层算至少 56 字节；这个开销不算清，就会出现「小包通、大包不通」的典型现象。

它们在机器上的设备名通常带线索，`flannel.1` 与 `vxlan.calico` 是 CNI 插件建的 `vxlan` 设备，`flannel.1` 里的 1 就是默认 VNI，`tunl0` 是 `ipip` 模块加载后默认创建的 fallback 设备，`gre0` 与 `gretap0` 同理。

`wireguard` 也是一类隧道设备，但它与 `vxlan`、`gre` 有一个结构性的差别：它没有「下联设备」这个概念。

`vlan`、`macvlan`、`vxlan` 这类设备都记录着自己依赖哪块设备，`ip link` 里的 `@eth0` 或 `ip -d` 里的参数就是它；`wireguard` 不记录依赖，`ip -d link show wg0` 只有 `wireguard` 这一个词，没有下层设备，也没有 `@X`。

它发出的报文是把载荷加密后再封装成 UDP，然后按普通 IP 路由查表发出，对端地址由路由决定，而不是由某个 `dev` 参数钉死在某张网卡上；代码里在 socket 发送路径上会再做一次独立的路由查询，所以 `wg0` 的出口与它「挂在哪张网卡上」无关。

它的设备属性也印证了这一点：`dev->type` 是 `ARPHRD_NONE`，`ip link` 显示 `link/none`，标志位是 `POINTOPOINT` 与 `NOARP`，默认 MTU 是 1420。

1420 这个数字不是随手写的，它是 `wg_setup()` 里硬编码的最坏情况预留，按外层 IPv6 40 字节、UDP 8 字节、WireGuard 头部与认证标签 32 字节合计 80 字节，从 1500 里减去后正好是 1420；改 MTU 时要按实际外层协议自己算清楚。

把 `wireguard` 与 `vxlan` 放在一起对照，能看清一条设计分歧：`vxlan` 显式声明底层设备，因此可以借助底层设备的 offload 能力分摊开销；`wireguard` 不声明底层设备，因此对路由变化更敏感，但也不需要为每一条底层链路各建一个设备。

把上面十一种设备的转发行为压缩到一张表里，先记住轮廓，再回到正文补细节，会比死记名字轻松得多。

| 设备 | 发送时做什么 | 接收时做什么 | 独立 MAC / 独立栈 |
| :--- | :--- | :--- | :--- |
| 物理网卡 | 写 DMA 描述符环，交给硬件发出 | 驱动从 DMA 环取帧，经 NAPI 上送 | 独立 MAC，共用宿主协议栈 |
| `lo` | `loopback_xmit()` 直接把 skb 送回接收路径 | 由软件注入接收路径 | 全零 loopback 地址，无队列 |
| `veth` | 把 skb 交给对端的接收路径 | 从对端接收路径拿到 skb | 两端各自有 MAC，无速率概念 |
| `bridge` | 本机发出的帧按 FDB 选择端口或泛洪 | 成员口上来后按 FDB 转发或上送 | 网桥自身有 MAC，有 FDB |
| `bond` | 按模式选成员口再调用其发送函数 | 任一成员口收到都算 bond 收到 | 继承首个成员 MAC，成员不进协议栈 |
| `vlan` | 插入 802.1Q 头后交给父设备 | 父设备按 VID 分发并剥标签 | 通常与父设备同 MAC，无队列 |
| `macvlan` / `ipvlan` | macvlan 换子接口 MAC，ipvlan 按 L2/L3 规则经父设备发出 | 父设备按目的 MAC 或目的 IP 分发 | macvlan 独立 MAC，ipvlan 共享父设备 MAC |
| `tun` / `tap` | 排进字符设备读队列等待用户态读取 | 用户态写入字符设备后注入 | `tap` 有 MAC，`tun` 无链路头 |
| `dummy` | 计数后释放 skb | 没有真实来源 | 有以太网 MAC，`NOARP` |
| `vxlan` / `gre` / `ipip` | 加外层封装后重新走出口路由 | 解封装后把内层包注入接收路径 | `vxlan` 有 MAC，`gre`/`ipip` 无以太网头 |
| `wireguard` | 加密并封装成 UDP 后按路由发出 | 解密后注入 `wg0` | 无链路层地址，无下联设备 |

这张表只列了主干行为，真实实现里还有 offload、校验和、GSO/GRO、多队列与 NAPI 等一层优化，它们不改变「交给谁」这个核心问题，只改变效率与可观测性。

看清了每种设备做什么，接下来要解决的是：面对一个陌生名字，怎么判断它到底是哪一种，以及它属于哪个命名空间。

## 类型、归属与身份：kind、netns 与 ifindex 的关系

回到最开始那份 `ip link` 输出，你会发现问题往往不是「不知道有哪些设备」，而是「不知道眼前这个设备属于哪一类」；要回答这个问题，必须先分清设备类型的两层含义。

第一层是链路层地址类型，也就是内核里的 `dev->type`，取值是 `ARPHRD_*` 常量：以太网是 1，`lo` 是 772（`ARPHRD_LOOPBACK`），无链路层地址的设备是 65534（`ARPHRD_NONE`），它决定 `ip link` 里 `link/ether`、`link/loopback`、`link/none`、`link/ipip`、`link/gre` 那一段，也决定地址用什么格式解析。

第二层是设备实现类型，也就是 netlink 里的设备种类 `kind`，取值是 `veth`、`bridge`、`vlan`、`vxlan`、`wireguard` 这类字符串，它在内核里对应一个 `rtnl_link_ops` 对象，决定内核用哪套代码创建、销毁和配置设备。

两层不是一一对应的：`veth` 与 `vlan` 的 `dev->type` 都是以太网，显示 `link/ether`，靠 `kind` 区分；`tun` 与 `wireguard` 的 `dev->type` 都是 `ARPHRD_NONE`，显示 `link/none`，也靠 `kind` 区分；只看 `link/ether` 会把 `veth`、`vlan`、`macvlan`、`vxlan` 与物理网卡混成一类。

**判断一个设备，要先分清 `dev->type` 表示链路层地址类型，`kind` 表示设备实现类型。**

`kind` 的来源是 `ip link add` 这类命令携带的 `IFLA_LINKINFO` 属性，内核在 `rtnl_newlink()` 里解析出 `IFLA_INFO_KIND` 字符串，再查到对应的 `rtnl_link_ops`，调用它的 `setup()` 与 `newlink()` 完成设备初始化；`veth` 的 `newlink()` 会同时创建对端，`vlan` 的 `newlink()` 会检查并绑定父设备，`vxlan` 的 `newlink()` 会解析 VNI 与底层设备。

`ip -d link show` 的原理，是把 `IFLA_LINKINFO` 里的 `kind` 与它自己的参数打印出来，iproute2 为一些 kind 写了专门的打印器，输出就带参数，比如 `vlan protocol 802.1Q id 100 <REORDER_HDR>`、`bridge forward_delay 1500 ...`、`vxlan id 42 ...`、`bond mode 802.3ad ...`；对没有写打印器的 kind，它只打印这个词本身，`veth` 与 `wireguard` 通常就是单独一行。

所以「`ip -d` 看不到参数」不代表设备没有参数，只代表当前 iproute2 版本没为它写打印器，这时应该回到 sysfs 或 ethtool 查原始属性。

```bash
$ ip -d link show dev veth1a9c3d7
4: veth1a9c3d7@if3: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP ...
    link/ether 8a:6f:11:22:33:44 brd ff:ff:ff:ff:ff:ff link-netnsid 0
    veth

$ ip -d link show dev eth0.100
5: eth0.100@eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP ...
    link/ether 3c:ec:ef:1a:2b:3c brd ff:ff:ff:ff:ff:ff
    vlan protocol 802.1Q id 100 <REORDER_HDR>

$ ip -d link show dev br-3f2a1c9d
6: br-3f2a1c9d: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue state DOWN ...
    link/ether 02:42:5f:11:00:02 brd ff:ff:ff:ff:ff:ff
    bridge forward_delay 1500 hello_time 200 max_age 2000 ageing_time 30000 stp_state 0 priority 32768 vlan_filtering 0

$ cat /sys/class/net/veth1a9c3d7/type
1

$ cat /sys/class/net/veth1a9c3d7/iflink
3
```

上面这段输出把两种查询方式放在了一起：`ip -d` 的细节行给出 `kind` 与 iproute2 能打印的参数，`sysfs` 里的 `type` 给出 `ARPHRD` 数字，`iflink` 给出关联设备的 `ifindex`；不同版本的 iproute2 在细节行的字段上会有出入，但 `kind` 那一行与 `sysfs` 的数字是稳定的。

落到操作上，判断一个设备只需要三步：先用 `ip -d link show dev X` 直接问内核这个设备的 `kind` 与参数，再用 `ip link show type <kind>` 做全机盘点，最后在 kind 不在 iproute2 认识清单里时退回 `cat /sys/class/net/X/type` 与 `/sys/class/net/X/iflink` 看原始属性。

`ip link show type <kind>` 的过滤本质上是按 kind 字符串比对，即使某个 kind 不在 iproute2 自带的类型清单里，这条命令通常也能用，具体行为以机器上的 iproute2 版本为准。

对物理网卡，还可以用 `ethtool -i ens3` 看驱动与固件版本，用 `ethtool -S` 看驱动统计，物理设备的很多能力与问题都在这些扩展信息里，而不是在 `ip link` 那一行。

名字的规则有三条：长度上限是 15 个字节，因为 `IFNAMSIZ` 为 16 且包含结尾的 `\0`，有些网卡名会被截断成 `enp175s0f1np` 这种看起来很怪的样子；作用域是命名空间内唯一，不是全机唯一，所以几十个容器里各有一个 `eth0` 完全正常；一块设备除了主名，还能挂多个替代名，`ip link property add dev eth0 altname web0`，替代名上限是 128 个字节。

`ifindex` 的规则更简单，它由内核分配、外部只读，现代内核在 `net/core/dev.c` 的 `dev_index_reserve()` 里用 `xa_alloc_cyclic(..., xa_limit_31b, &net->ifindex, ...)` 分配，空间是 31 位、循环分配并跳过已占用值。

这意味着编号在耗尽后会回绕，2 的 31 次方大约是 21 亿，常规机器上永远碰不到，但在大规模反复创建销毁设备的测试环境里，`ifindex` 确实可能在不同时间段重复出现，所以「靠 `ifindex` 做永久标识」也不是绝对安全，只是比名字安全得多。

**`ifindex` 是设备存活期内的身份，名字只是可变的标签。**

实践含义有三条：脚本里不要用名字做 key，网卡改名、kubelet 重建 `veth`、CNI 插件重启都会让名字变化，`ifindex` 至少在设备存活期内稳定；监控采集按接口名打标签会在某次改名后断图，按 `ifindex` 采集又会在设备重建后继承错的历史，通常在名字之外再打一个别名标签更稳妥；跨命名空间对号时不要比较名字，名字在不同空间里互相无关，只有 `ifindex` 与 `link-netnsid` 能连起来。

每块 netdev 的归属写在一个字段里，`dev_net(dev)` 返回它所在的命名空间，一条硬规则是设备属于且只属于一个命名空间，不存在「共享设备」这种形态。

你在宿主机里 `ip link` 看不到容器里的 `eth0`，不是被隐藏了，而是它确实在另一个命名空间的设备链表里；`ip`、`ethtool`、`tc`、`ss` 这些命令都只对当前命名空间生效，在错误的命名空间里查设备，得到的往往不是报错而是空。

为什么要进到正确的命名空间？因为容器运行时创建的命名空间通常只在 `/proc/<PID>/ns/net` 里有入口，没有绑定到 `/run/netns/<名字>`，`ip -n <名字>` 依赖那个绑定挂载，所以对容器一般用 `nsenter -t <PID> -n`。

盘点机器上到底有几个网络命名空间，用 `lsns -t net`；反查某个进程在哪个命名空间，用 `ip netns identify <PID>`；容器排查的标准动作是先用 `docker inspect` 或 `crictl inspect` 拿到主进程 PID，再 `nsenter -t <PID> -n` 进去看 `ip link`、`ip addr`、`ip route`。

```bash
$ lsns -t net
        NS TYPE NPROCS   PID USER   COMMAND
4026531840 net     120     1 root   /sbin/init
4026532156 net       4  18432 root   /usr/bin/containerd-shim-runc-v2 -namespace k8s.io ...

$ nsenter -t 18432 -n ip -o link show
1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00
3: eth0@if7: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000\    link/ether 8a:6f:11:22:33:44 brd ff:ff:ff:ff:ff:ff link-netnsid 0
```

`nsenter` 之后看到的 `eth0@if7` 就是容器侧的那一头，括号里的编号 3 是容器内看到的 `ifindex`，`@if7` 指向宿主机侧 `veth` 的编号 7；`lsns` 只给命名空间编号与持有进程，不给里面的设备，所以它适合回答「这台机器上到底有几个网络命名空间」，不适合替代进去看配置。

`ip link set dev X netns Y` 做的是移动，不是复制，内核里的核心路径是 `dev_change_net_namespace()`，它先要求设备可迁移，再检查目标空间的命名冲突，然后关闭设备、关闭它的 qdisc、把它从旧空间的设备链表摘下，最后挂进新空间并登记编号。

编号的规则是优先保留原值，目标空间里已被占用时才由分配器给一个新的，也可以在同一个操作里显式指定；失败方式有三种：设备本身不可迁移，`lo`、`bridge`、`team`、`vrf` 这类 `netns_immutable` 设备会被直接拒绝；目标空间有同名设备，除非在同一操作里给了新名字，否则返回已存在错误；主名不冲突但替代名冲突，内核在扩展错误信息里会指出是哪个替代名。

迁移还有一个副作用：内核通过 `NETDEV_UNREGISTER` 通知各协议「这块设备要走了」，邻居表项、路由与地址都要重新建立，队列与 qdisc 被关闭后重建；所以生产里很少把 `eth0` 这种物理设备搬来搬去，常规做法是创建一对 `veth`，两头各放一个空间，再按需要移动 `veth` 的一端。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["ip link set dev X netns Y"] --> B{"设备可迁移吗<br/>netns_immutable 是否置位"}
    B -->|"否"| F1["拒绝：参数错误"]
    B -->|"是"| C{"目标空间有同名设备<br/>或同名 altname 吗"}
    C -->|"有且没给新名字"| F2["拒绝：已存在"]
    C -->|"没有"| D["关闭设备与 qdisc<br/>从旧空间链表摘下"]
    D --> E{"目标空间里<br/>原 ifindex 空着吗"}
    E -->|"空着"| G["保留原编号"]
    E -->|"被占用"| H["分配新编号"]
    G --> I["挂进新空间链表<br/>重建路由与邻居"]
    H --> I

    classDef fail fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef step fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class A,B,C,D,E step
    class F1,F2 fail
    class G,H,I ok
```

上图把一次迁移的决策路径拆开了，你在现场遇到的失败基本都落在某一条拒绝分支上；需要说明的是，报错文案在不同 iproute2 版本里并不统一，有的只给一句 `RTNETLINK answers: Invalid argument`，真正的原因要回到设备类型、目标空间重名或替代名冲突这三处去找。

类型、归属与身份理清之后，还剩下一类更容易误判的东西：设备的状态字段。

## 读懂状态：UP、LOWER_UP、MTU 与 promisc 的边界

在 `ip link` 的每一行里，最容易被读错的是尖括号里的标志与后面的 `state`，因为它们看起来都像「通不通」，实际却分属管理意图、链路信号与协议状态三个层次。

`UP` 是管理状态，来源是 `ip link set dev X up`，对应内核的 `IFF_UP`，它只表达「管理员把它打开了」这个意图，不表达链路有没有信号。

`LOWER_UP` 是链路状态，内核在驱动上报 `netif_carrier_on()` 后把它点亮，对物理网卡意味着网线插着、对端端口是通的，对 `veth` 意味着对端还活着，对 `lo` 与 `dummy` 这类没有真实链路的设备，它从一开始就成立。

`state` 是第三层，它不是标志位，而是 `linkwatch` 根据标志位推算出来的 RFC 2863 运行状态（`IFLA_OPERSTATE`），一共七个取值。

| `state` | 含义 | 典型现场 |
| :--- | :--- | :--- |
| `UNKNOWN` | 从未发生过 carrier 或 dormant 变化 | `lo`、`wireguard`、`dummy` 默认在这里 |
| `NOTPRESENT` | 保留值，当前内核不使用 | 设备通常直接消失 |
| `DOWN` | 管理员关了，或底层不可用 | 看同一行 `UP` 在不在 |
| `LOWERLAYERDOWN` | 自己依赖的下层是 down | `vlan` 等栈叠设备的下层断开 |
| `TESTING` | 驱动自检或线缆测试 | 不能用于正常流量 |
| `DORMANT` | 链路通但等外部事件 | 典型是 802.1X 认证未完成 |
| `UP` | 链路通且无阻塞 | 可以正常转发 |

这张表里最容易被误读的是 `UNKNOWN`，它的官方定义是「驱动与用户态都没有设置过运行状态」，成因在代码里很清楚：设备分配时 `NOCARRIER` 与 `DORMANT` 两个状态位都是清零的，等效于链路正常，只有驱动改变这两个位时内核才会触发一次计算。

`lo`、`wireguard`、没被设置过 carrier 的 `dummy` 从不改变它们，于是运行状态永远停在初始值 0，也就是 `UNKNOWN`；`veth` 会显式设置 carrier，所以它有明确的运行状态，这就是为什么同一台机器上 `lo` 是 `UNKNOWN` 而容器里的 `eth0` 是 `UP`。

**`UP` 是管理意图，`LOWER_UP` 是链路信号，`state` 只是前两者推算出来的结果。**

**`state UNKNOWN` 多数时候只是没人上报，不等于设备故障。**

实践判据可以压成三句话：看管理员开没开认 `UP`，看链路通没通认 `LOWER_UP`，看能不能放流量认 `state` 是 `UP` 或 `UNKNOWN` 且 `LOWER_UP` 成立；三者结合才能得出可靠结论，任何单独一项都可能骗人。

顺带说明三个由此派生的操作：`ip link set dev X carrier on|off` 可以人为设置软设备的 carrier，测试上层逻辑；`ip link set dev X state <某状态>` 可以直接覆盖运行状态；`ip link set dev X mode default|dormant` 改的是 RFC 2863 的链路策略位，`mode` 这一列既不是设备类型，也不是速率双工，绝大多数机器上它永远是 `DEFAULT`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["ip link set dev X up<br/>IFF_UP 置位"] --> B{"驱动上报过<br/>carrier 变化吗"}
    B -->|"从未上报<br/>lo / wireguard / dummy"| C["LOWER_UP 成立<br/>state UNKNOWN"]
    B -->|"上报为 carrier on"| D{"是否有更下层设备<br/>且它 down"}
    D -->|"否"| E["LOWER_UP 成立<br/>state UP"]
    D -->|"是"| F["carrier off<br/>state LOWERLAYERDOWN"]
    B -->|"上报为 carrier off"| G["NO-CARRIER 出现<br/>state DOWN"]

    classDef warn fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class C warn
    class E ok
    class F,G bad
```

上图把 `UP`、`LOWER_UP` 与 `state` 三者的推导关系画在了一起，把它和上面那张表对照着看，你会发现 `state DOWN` 与 `NO-CARRIER` 并不是同一种故障，一个可能是管理员关的，另一个是链路真的断了。

还有一个显示细节是 `permaddr`，它只在当前 MAC 与出厂永久地址不同时出现，虚拟机热迁移、云主机更换网卡、MAC 被 `ip link set dev X address` 改过，都会让它出现；看到 `permaddr` 就说明这块设备的 MAC 已经不是出厂值，排查 ARP 异常与安全策略匹配时要注意这一点。

**Linux 的 MTU 是三层报文的最大长度，不是以太网帧的长度。**

`mtu` 这一列是设备一次能承载的三层报文最大长度，以太网默认 1500，这个数字不包含 14 字节的以太网头，所以一个 1500 字节的 IP 包加上以太网头与 FCS 才会变成线上 1518 字节左右的帧。

这个口径直接决定 IP 层的可用载荷：IPv4 的载荷上限是 MTU 减去 IP 头，通常 20 字节，所以是 1480；IPv6 的基础头是 40 字节，所以载荷上限是 1460，同样的 MTU 下 IPv6 能装的净数据更少。

与分片的关系一句话带过：超过出口 MTU 的报文，IPv4 在允许分片时会分片，设了 DF 位则丢弃并回 ICMP 不可达；IPv6 路由器一律不分片，只回 ICMPv6 报文过大，这条路径的细节属于前面提到的 TCP 与 IP 协议栈实现那一篇。

`lo` 的 MTU 65536 是特意留出的余量，隧道与聚合场景下 MTU 则是头等大事：`vxlan` 要减掉封装开销，`wireguard` 默认 1420，`bond` 与网桥的 MTU 还要与成员口保持一致；出现「ping 通但 ssh 卡住」「小文件能传大文件传不动」这类现象，第一件事就是比对路径上每一跳的 MTU。

路径 MTU 不是靠猜的，可以用 `ip route get` 看当前出口与缓存的路径 MTU，用 `tracepath` 或带 DF 的 ping 探测；遇到隧道场景，记得把内层 MTU 调到能装下外层封装后的长度，而不是只改外层。

```bash
$ ip route get 10.16.0.5
10.16.0.5 dev flannel.1 src 10.16.1.0 uid 0
    cache expires 592sec mtu 1450

$ tracepath -n 10.16.0.5
 1?: [LOCALHOST]                      pmtu 1450
 1:  10.16.1.1                                          0.512ms
 2:  10.16.0.5                                          0.833ms reached
     Resume: pmtu 1450 hops 2 back 2
```

这段输出里的 `mtu 1450` 是内核根据路径探测缓存的路径 MTU，`tracepath` 输出的 `pmtu 1450` 是同一件事的另一种观测；如果内层设备 MTU 还是 1500 而外层路径只放 1450，大包会在外层被丢弃或触发分片，所以隧道两侧的 MTU 必须一起算。

`qlen` 是出口队列长度，也就是内核属性 `IFLA_TXQLEN`，默认是 1000，它不是「当前排队多少」，而是「这个队列参数允许排多少」。

真正的当前排队情况要看 `tc -s qdisc show dev X` 的 backlog 与 drops，或者 `ip -s link` 的 dropped 计数；按 1500 字节估算，1000 个报文大约是 1.5 MB 的缓冲，实际值还会随队列实现与 skb 结构变化。

队列不是越大越好：调大能吸收突发，但排在队尾的报文等得更久，缓冲膨胀会让带宽看起来够用而延迟变差；调小则突发吸收能力下降，丢包提前出现在突发窗口；更需要注意的是，`noqueue` 的设备上 `qlen` 只是占位，改它不会有实际作用。

所以 `qlen` 与 `mtu` 这两个最常被随手调整的参数，代价方向正好相反：MTU 调大只在本机生效，路径上任何一跳更小就会丢大包，隧道与封装的开销也要重新算；MTU 调小则每包载荷变小、头部占比上升，可能触发更多分片；两者都只在确认端到端一致时改，并要连同对端一起改。

队列的组织方式、无类与有类 qdisc 的取舍，我在前面提到的 qdisc 与带宽控制那一篇里展开，这里只记住一个判断：出口丢包但链路空闲时先看 backlog 是否长期接近上限，而不是先怀疑网卡。

混杂模式让设备接收所有经过它的帧，而不仅是发给自己的、广播的以及它加入的组播组，标志位是 `IFF_PROMISC`，在 `ip link` 里显示为尖括号内的 `PROMISC`。

什么时候必须开：抓包时要看到不经过本机的报文，就得让网卡收下它；网桥要把所有帧收下来再查表转发，所以网桥会主动把成员口设为混杂；虚拟化与容器场景里，一些旁路与安全组件也依赖混杂收全量帧。

开了为什么危险，理由有三层：网卡不再按 MAC 过滤，驱动要把所有帧搬进内存再由软件筛，流量大时 CPU 与内存带宽消耗明显上升；混杂模式下的帧会进入本机协议栈，上层若开了转发或有嗅探程序，本不该看到的流量会在这里被处理；生产网段上长期开着混杂模式的机器等价于一个抓包点，安全审计里必须能解释清楚。

所以看到 `PROMISC` 要做因果判断而不是直接清掉：它是被网桥自动设上的，是 `tcpdump` 临时打开的，还是被某人手工开的、某个安全组件设的；宿主机上接了网桥的物理网卡长期处于 `PROMISC` 是常态，而一台不跑容器的数据库服务器上出现 `PROMISC` 就值得追一下。

顺带提一句，`tcpdump` 默认会把抓包设备设为混杂模式，`-p` 参数可以关闭这个行为，很多「网卡怎么突然变成混杂模式」的现场，其实就是某个排障同事忘了关抓包进程。

## 现场判读与边界：命名前缀、误判现场与规模代价

讲完设备类型、状态与四个最容易看错的属性，最后我们回到现场：当一台机器上出现几十个陌生名字时，怎么用最短的时间判断它们是干什么的，以及哪些判读结论在边界上会失效。

名字只是标签，但标签习惯有规律：`lo` 是内核按命名空间创建的回环设备；`eth0`、`eth1` 是传统命名或容器内网卡；`ens3`、`enp3s0`、`eno1` 是可预测命名的物理网卡；`docker0`、`br-3f2a1c9d`、`cni0` 是宿主机侧网桥；`veth*` 是容器管道在宿主机侧的一端；`cali*` 通常是 Calico 创建的 `veth` 端；`flannel.1`、`vxlan.calico` 是 `vxlan` 设备；`tunl0`、`gre0`、`gretap0` 是加载对应隧道模块时创建的默认设备；`tun*`、`tap*` 是用户态隧道；`wg0` 是 WireGuard；`bond0`、`team0` 是链路聚合；`eth0.100` 是 VLAN 子接口；`dummy0` 是占位设备；`ifb0` 是入向限流用的中间设备。

**名字告诉你它是谁创建的，kind 告诉你它到底是什么。**

这张清单的用法是「先猜后验」，猜只为了缩小范围，确认一律走 `ip -d link show`；名字可以被任意改，所以它只是线索不是证据，但反过来，名字的异常往往就是问题的线索，一台本该干净的宿主机上出现 `cni0` 却没有任何容器，或者 `flannel.1` 还在而 flanneld 已经停了，这些都值得顺着名字追下去。

第一个高频误判是把 `docker0` 与 `cni0` 当成容器的网卡，这两个名字最容易被理解反：它们都是 dockerd 或 CNI bridge 插件在宿主机上创建的网桥，角色完全一样，都是宿主机侧的二层交换机，容器的 `veth` 一端插在它上面。

所以「`docker0` 是某个容器的网卡」错在两层：它不是网卡而是网桥，它不在容器里而在宿主机上；容器里对应的设备是 `eth0`，而 `eth0` 在宿主机上的另一半是某个 `veth*`。

这个误解会带来具体的排查错误：怀疑容器网络不通时去 `docker0` 上配 IP、去 `docker0` 上看路由、去 `docker0` 上抓包却抓不到容器之间的流量；正确的做法是按层次看，容器内的 `eth0` 看地址与路由，宿主机上的 `veth*` 看它与容器的对应关系，网桥上 `bridge fdb show` 看 MAC 学习，网桥的 IP 是容器访问外网时的网关地址。

还有一个形态差异值得记住：`docker0` 在没有容器时会显示 `NO-CARRIER` 与 `state DOWN`，因为它没有任何端口是通的，接上容器后变成 `UP`；所以用它的 `state` 判断有没有容器在跑是可行的，但用它的 `UP` 判断容器网络正常就过头了。

第二个高频误判是 `veth` 的两头对不上，容器里 `eth0` 的 `@ifN` 与宿主机上 `veth*` 的 `@ifN` 互相指向，`N` 就是对方的 `ifindex`，把两头对上只需要读几处属性。

```bash
$ cat /sys/class/net/veth1a9c3d7/iflink
3

$ ip -d link show dev veth1a9c3d7
4: veth1a9c3d7@if3: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP ...
    link/ether 8a:6f:11:22:33:44 brd ff:ff:ff:ff:ff:ff link-netnsid 0
    veth

$ nsenter -t 18432 -n ip -o link show
1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00
3: eth0@if4: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000\    link/ether 8a:6f:11:22:33:44 brd ff:ff:ff:ff:ff:ff link-netnsid 0
```

上面这段输出里，宿主机侧 `veth1a9c3d7` 的 `ifindex` 是 4，`iflink` 是 3，`@if3` 指向容器里的 `eth0`；容器侧 `eth0` 的 `ifindex` 是 3，`@if4` 指向宿主机侧，两个方向正好互相指向，而 `link-netnsid 0` 说明对端在另一个网络命名空间里。

较新内核的 `ethtool -S veth1a9c3d7` 会给出 `peer_ifindex`，它是同一份信息的另一种来源，物理网卡没有这一项，因此在物理网卡上查 `peer_ifindex` 会一无所获，这时候该用的是 `ip -d link` 与 sysfs。

反过来查也成立：已知容器 `eth0` 的 `ifindex`，在宿主机上按编号找设备比比对名字更可靠，这在容器频繁重建、`veth` 名字随机生成的机器上几乎是唯一可用的方法。

第三个高频误判是看到 `cali*` 与 `flannel*` 就以为遇到了某种「特殊网络技术」，其实它们只代表某个 CNI 插件的实现细节。

`cali8e77f2c1a3d` 这类名字是 Calico 起的，通常是 `veth` 的宿主机侧端点，它的 kind 就是 `veth`，与 Docker 的 `veth*` 没有本质区别，差别只在谁创建、命名规则如何；`flannel.1` 是 flannel 的 VXLAN 设备，kind 是 `vxlan`，宿主机上它的 MTU 通常比物理网卡小一截。

误判的代价在于排查方向：看到 `cali*` 以为「这是 Calico 的某种特殊网络」，去找 Calico 的隧道配置，而实际上它可能只是一根普通的 `veth`；看到 `flannel.1` 以为「这是 flannel 的网卡」，去上面找 IP，而它可能根本没有 IP，flannel 的转发靠路由与 FDB 配合。

判断方式永远是回到 kind：`ip -d link show` 看它是 `veth` 还是 `vxlan`，再根据 kind 决定用哪套判据，名字只告诉你谁创建的，kind 才告诉你它是什么。

讲到这里，设备层的几个硬边界也需要交代清楚：名字长度上限 15 字节，来自 `IFNAMSIZ` 为 16 且包含结尾的 `\0`；`ifindex` 空间 31 位，循环分配、跳过占用，用尽后回绕；替代名上限 128 字节，来自 `ALTIFNAMSIZ`。

命名空间内设备数没有单一硬上限，受内存与编号空间约束，但每块 `net_device` 是一个 KB 级别的对象，加上队列、统计、名字节点等，单设备开销通常在几 KB 到几十 KB 量级，具体随版本与队列数变化；一台 1000 容器的宿主机就对应 1000 个以上的 `veth` 端与相应队列，这也是为什么大规模节点上 `ip link` 会明显变慢，因为它要 dump 全部设备。

软约束是工具链：很多脚本、监控与代理按 `ip link` 全量扫描做发现，设备上千之后扫描成本与锁竞争都会显现，直到某天 `ip link` 要跑好几秒才被发现；遇到大节点，可以考虑 `ip -o link`、`ip link show type veth` 或直接查 sysfs 收敛范围，但要注意这些命令仍然要经过 netlink dump，只是省掉了部分格式化与过滤成本。

再列四条反例，它们对应最容易下的错误结论：看 `state UNKNOWN` 就以为网卡坏了，`lo` 与很多 `wireguard` 设备永远停在 `UNKNOWN`，它们完全正常工作；以为 `veth` 是两张独立网卡，于是给宿主机侧的 `veth` 配 IP 让它通外网，结果它根本没有出口；在错误的命名空间里查设备，宿主机上找不到容器里的 `eth0` 不是故障；以为 `macvlan` 必然让物理网卡进混杂模式，正常模式走的是单播过滤表，只有 `passthru` 才设混杂，看到 `PROMISC` 就先归因 `macvlan` 多半会找错方向。

还有两条与生命周期相关的边界：删除 `veth` 任意一端另一端会一起消失，容器退出后宿主机上留下 `NO-CARRIER` 的 `veth*` 通常说明对端已经销毁；`tun` 设备是否持久取决于创建方式，程序 `open()` 的设备在进程退出后会消失，`ip tuntap add` 设置了 `TUNSETPERSIST` 才会保留。

现在再看本文开头那份 `ip link` 输出，每一行都可以读成一句话：`lo` 是命名空间自带的回环设备，MTU 65536、不排队、管理上开着、运行状态因为从不上报所以停在 `UNKNOWN`；`eth0` 是唯一接硬件的设备，`mq` 说明它有多个硬件发送队列，`UP` 加 `LOWER_UP` 说明管理开了且链路通了；`docker0` 是宿主机侧的网桥，没有成员口所以 `NO-CARRIER`，`noqueue` 是因为网桥自己的报文直接交给端口；`veth1a9c3d7@if3` 是一根管子的宿主机端，对端在编号为 3 的设备上，`link-netnsid 0` 说明对端不在本命名空间，那个 0 是它所在的命名空间在本机的登记编号，编号与实际命名空间的对应关系用 `ip netns list-id` 查。

这套读法可以推广到任何一台机器：先按名字归类，再用 `ip -d link show` 确认 kind，然后用标志位判断健康，最后用 `@X`、`iflink`、`link-netnsid` 理清拓扑，四步走完，一台陌生机器的网络结构就清楚了。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 网络设备的统一抽象、`struct net_device` 的关键字段与发送路径，以及物理网卡、`lo`、`veth`、`bridge`、`bond`、`vlan`、`macvlan`/`ipvlan`、`tun`/`tap`、`dummy`、`vxlan`/`gre`/`ipip` 与 `wireguard` 这十一类设备的转发行为。

我们看到了所有设备对上层暴露的都只有「接收一个报文」和「发送一个报文」两个方向，差异被压进 `ndo_start_xmit` 与接收钩子的不同实现里，而上层协议栈、路由、netfilter 与抓包工具只需要面对同一个对象。

随后我们把设备类型拆成 `dev->type` 与 `kind` 两层，把身份拆成名字与 `ifindex`，把归属落到每个设备唯一的命名空间上，又逐项辨析了 `UP`、`LOWER_UP`、`state`、MTU、`qlen` 与 `promisc` 这几组最容易被读错的字段。

最后我们回到现场，把名字前缀、`docker0`/`cni0`、`veth` 两头对号、`cali*`/`flannel*` 归属这三个误判现场走了一遍，也交代了设备数量、`ifindex` 回绕、`veth` 生命周期与 `tun` 持久化这些边界，所有这些判据最终都指向同一件事：先看清设备处在哪一层，再谈它通不通。

**一套 `struct net_device` 加上一组 `net_device_ops`，就是 Linux 网络设备层的全部骨架。**

**抽象层的克制，才让物理网卡、回环、网桥与隧道能用同一套代码接入协议栈。**

下一次你在机器上敲下 `ip link`，我希望你先看到的不再是一串名字，而是每块设备属于哪一族、发送时会把 skb 交给谁、状态位又处在哪一层。

在下一篇文章中，我们会沿着这套设备模型继续往下走，走进网桥内部，看看 MAC 表如何学习、泛洪如何发生、STP 又如何避免环路，也就是 [[Linux/网络转发与虚拟网络/02 二层转发与网桥——MAC 表、泛洪与 STP|二层转发与网桥]] 这一篇。

## 参考资料

1. Linux Kernel Documentation, *Operational States*（`operstates.rst`，`UP`、`LOWER_UP` 与 RFC 2863 状态的定义）: https://docs.kernel.org/networking/operstates.html
2. Linux Kernel Documentation, *Netdev features*（`netdev-features.rst`，设备特性位与 `netns_local` 的演变）: https://docs.kernel.org/networking/netdev-features.html
3. Linux Kernel Documentation, *ipvlan*（`ipvlan.rst`，L2/L3/L3S 模式与广播组播限制）: https://docs.kernel.org/networking/ipvlan.html
4. Linux Kernel Documentation, *Universal TUN/TAP device driver*（`tuntap.rst`，字符设备模型与持久化标志）: https://docs.kernel.org/networking/tuntap.html
5. Linux man-pages, *ip-link(8)*、*ip-netns(8)*、*ip-tunnel(8)*、*bridge(8)*: https://man7.org/linux/man-pages/
6. Linux Kernel 源码, `include/linux/netdevice.h`、`net/core/dev.c`、`net/core/rtnetlink.c`、`net/core/link_watch.c`: https://github.com/torvalds/linux
7. Linux Kernel 源码, `drivers/net/loopback.c`、`drivers/net/veth.c`、`drivers/net/dummy.c`、`drivers/net/tun.c`、`net/bridge/br_device.c`、`net/bridge/br_if.c`、`drivers/net/macvlan.c`、`drivers/net/ipvlan/`、`drivers/net/wireguard/`: https://github.com/torvalds/linux
8. Alexander Lobakin 与 Nicolas Dichtel, *netdev_features: convert NETIF_F_NETNS_LOCAL to dev->netns_local* 及 *net: rename netns_local to netns_immutable*, Linux kernel patches, 2024-2025: https://www.openwall.com/lists/linux-kernel/2024/08/21/1034
