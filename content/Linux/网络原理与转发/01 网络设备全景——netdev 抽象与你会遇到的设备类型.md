---
title: "网络设备全景——netdev 抽象与你会遇到的设备类型"
date: 2026-12-02
tags: [Linux, 网络, 故障排查, 云原生]
keywords: [netdev, net_device, ifindex, ndo_start_xmit, veth, bridge, vlan, macvlan, ipvlan, tun, tap, dummy, vxlan, wireguard, netns, operstate, LOWER_UP, promisc, txqueuelen]
aliases: ["netdev 抽象", "Linux 网络设备类型", "ip link 输出解读", "ifindex 与设备名"]
---

# 01 网络设备全景——netdev 抽象与你会遇到的设备类型

**摘要：**

在一台生产机器上敲一次 `ip link`，会滚出十几个名字：`lo`、`eth0`、`docker0`、`br-3f2a`、`veth1a9c`、`cali8e77`、`tunl0`、`flannel.1`，偶尔还有 `bond0` 与 `wg0`。这些名字背后是同一种内核对象 `struct net_device`：内核把所有网络接口收敛成它，并把"发送一个报文"这个动作收敛成一个函数指针 `ndo_start_xmit`，物理网卡写 DMA 环、`veth` 推给对端、`tun` 排进字符设备队列、`dummy` 直接释放，全都藏在这一个入口之后。本篇先把这层抽象讲透，包括 `ifindex` 与设备名的身份关系、`ip link` 每一列对应的内核属性、判断设备类型的两层含义；再把十一类设备逐个摊开，说清报文进来怎样、出去怎样、有没有独立的 MAC 与栈，并给出一张从设备名前缀反推类型的对照表；随后处理 netns 归属，以及 `UP`、`LOWER_UP`、`mtu`、`qlen`、`promisc` 这五个最容易被读错的位置。最后落到三个真实误判现场：`docker0` 与 `cni0` 被当成容器网卡、`veth` 两头对不上、`cali*` 与 `flannel*` 被当成某种技术。另附设备数量的量级判断与四条反例，用来纠正把状态字段直接当健康结论的读法——大量"网卡坏了"的初判，最后都收敛到标志位组合与命名空间归属这两个问题上。本篇是本列地基，后面的网桥、VLAN、netns、隧道与聚合，讨论的都是同一套骨架上的不同实现。

---

## 第 1 章 一台机器上到底有哪些网络设备

### 1.1 从一个 ip link 的现场说起

设想接手一台跑了 Kubernetes 与 Docker 的宿主机，第一件事通常是看网络。敲下 `ip link`，屏幕上会出现类似这样的内容：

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

第一次看这份输出，问题会成串冒出来：为什么 `lo` 的 `mtu` 是 65536 而 `eth0` 是 1500；为什么 `docker0` 明明 `UP` 却又是 `state DOWN`；`veth1a9c3d7@if3` 里的 `@if3` 指向谁；`qdisc noqueue` 与 `qdisc mq` 的差别要不要管；`state UNKNOWN` 是不是坏了。

这些问题问的其实是三件不同的事：这个设备是**什么类型**、它此刻处在**什么状态**、它收到和发出一个报文时会做什么。本篇按这三件事组织，并把最容易混淆的那部分——状态字段——单独拿出来做辨析。

有一点需要先说明：本列刻意不写 socket 接口、`struct sock`、epoll 与零拷贝，那些属于协议栈与 IO 编程；也不写 TCP 状态机与拥塞控制；更不写 OVS 流表、安全组语义这类云上数据面的内容。本列只关心一件事：报文在一台 Linux 机器内部，从一块设备到另一块设备，是怎么被搬运、被判断、被送出去的。

### 1.2 三条专栏的分工与本篇的位置

站内三条专栏的视角是错开的，混着读容易把概念搅在一起：

| 专栏 | 视角 | 主要内容 |
| :--- | :--- | :--- |
| `Linux/网络协议栈与IO` | socket 编程与协议栈实现 | `socket()` 到 DMA、`sk_buff`、`struct sock`、epoll、零拷贝、TCP 调优、NAPI 与 XDP |
| `Linux/网络原理与转发`（本列） | 设备、转发与内核子系统 | netdev 模型、网桥、VLAN、ARP 与邻居、路由表、策略路由、netns 与 veth、netfilter、conntrack、隧道、offload 与 bond、qdisc、抓包 |
| `云原生/云网络数据面与故障定位` | 云上虚拟网络数据面 | OVS 与 OVN、VXLAN 与 Geneve、安全组、DHCP 与 metadata |

本篇站在第一层与第二层的交界处：往下，报文的真实收发路径由驱动与 NAPI 负责，细节在 [[Linux/网络协议栈与IO/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP]]；往右，容器网络怎么把这些设备组装成可用网络，在 [[Linux/网络协议栈与IO/09 容器网络原理——veth、bridge、iptables 与 eBPF]]；往上，封装字段与 MTU 算术的细节留给云网络那一列。本篇只回答两个问题：内核用什么统一表示"一块网络设备"，以及常见的十一类设备在这套统一表示下各自怎么转发。

### 1.3 全景：统一抽象、三族实现

把机器上的设备按"报文最终去了哪里"归类，会得到三族：接真实硬件的一族、纯软件的一族、有用户态对端的一族。隧道类设备横跨后两族，它的出方向是"再封装一层后重新走一遍发送路径"，本质是软件设备。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph UNIFIED["统一层：struct net_device + ndo_start_xmit"]
        ND["netdev 抽象<br/>ifindex / 名字 / 统计 / netns 归属"]
    end

    subgraph REAL["接硬件一族"]
        ETH["物理网卡<br/>eth0 ens3 enp3s0"]
    end

    subgraph SOFT["纯软件一族"]
        LO["lo"]
        VETH["veth pair"]
        BR["bridge"]
        BOND["bond / team"]
        VLAN["vlan"]
        MV["macvlan / ipvlan"]
        DUMMY["dummy"]
    end

    subgraph USER["有用户态对端一族"]
        TUN["tun / tap<br/>字符设备"]
    end

    subgraph ENCAP["封装一族：发出去之前再加一层头"]
        VX["vxlan"]
        GRE["gre / ipip"]
        WG["wireguard"]
    end

    ND --> REAL
    ND --> SOFT
    ND --> USER
    ND --> ENCAP
    ETH -->|"DMA 环"| WIRE["物理链路"]
    VETH -->|"直接推给对端接收路径"| ND
    BR -->|"查 FDB 后转发或泛洪"| ND
    TUN -->|"read / write 字符设备"| APP["用户态程序"]
    ENCAP -->|"重新走一遍出口路由"| ND
    style ND fill:#44475a,stroke:#ff79c6
    style WIRE fill:#44475a,stroke:#50fa7b
    style APP fill:#44475a,stroke:#8be9fd
```

这张图想说明的是：无论哪一族，设备对上层暴露的只有"接收一个报文"和"发送一个报文"两个方向。至于这两个方向背后是 DMA、是一次函数调用、还是一次字符设备的读写，上层不需要知道。这正是 netdev 抽象的价值所在，也是它唯一需要被说清的地方。

---

## 第 2 章 netdev：内核把"发一个报文"收敛成一个动作

### 2.1 struct net_device 统一了什么

`struct net_device` 定义在 `include/linux/netdevice.h` 里，是一个体量很大的结构体，字段按用途大致分成几组：身份（`name`、`ifindex`）、链路参数（`mtu`、`type`、`addr_len`、`dev_addr`）、操作表（`netdev_ops`、`ethtool_ops`）、队列（`num_tx_queues`、`tx_queue_len`）、统计（各 CPU 计数器或 `tstats`）、命名空间归属（`nd_net`）以及大量特性位（`features`、`priv_flags`）。

把字段罗列一遍没有意义，有价值的是看清它统一了哪几件事，以及刻意没有统一哪几件事。

统一的第一件事是身份：每块设备有唯一的名字和 `ifindex`，这两个字段让所有工具链——netlink、sysfs、`/proc/net/dev`、`ethtool`——能用同一套方式找到任何设备，包括那块根本没有硬件的 `lo`。

统一的第二件事是发送入口：所有设备的出方向都要经过 `ndo_start_xmit` 这一个操作。物理网卡在这里把 skb 的地址写进 DMA 描述符环；veth 在这里把 skb 直接推给对端的接收路径；tun 在这里把 skb 排进字符设备的读队列；dummy 在这里把 skb 释放掉。四件完全不同的事，对上层是同一个签名。

统一的第三件事是统计：`ip -s link` 与 `/proc/net/dev` 的收发计数对所有设备都成立。`lo` 的 rx 与 tx 计数永远相等，因为它的发送就是自己的接收，这一点只有透过统一统计才能看出来。

统一的第四件事是归属：每块设备属于且只属于一个网络命名空间，这一点在第 4 章展开。

刻意没有统一的，是"这块设备有没有物理端口""有没有 MAC 地址""能不能承载二层广播"。这些差异被压在 `type`（链路层地址类型）、`features`（硬件能力位）和各驱动自己的行为里，没有上升成抽象。抽象层的克制是对的：如果把"物理端口"这种概念也塞进 net_device，`lo` 与 `veth` 就没法用**同一套代码**表示。

### 2.2 ndo_start_xmit：唯一的出口

从协议栈出口到驱动入口，路径是这样一段：路由或邻居子系统决定下一跳后，报文落到 `ip_finish_output` 一类函数，接着进入 `dev_queue_xmit`；`dev_queue_xmit` 把 skb 交给设备出口的 qdisc 排队；qdisc 决定何时出队，出队时调用 `dev_hard_start_xmit`；`dev_hard_start_xmit` 最终调用 `ndo_start_xmit(skb, dev)`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["路由 / 邻居子系统<br/>选定出口设备"] --> B["dev_queue_xmit<br/>交给出口 qdisc"]
    B --> C["qdisc 排队<br/>qlen 决定能排多少"]
    C --> D["dev_hard_start_xmit"]
    D --> E["ndo_start_xmit<br/>每类设备自己的实现"]
    E --> F1["物理网卡<br/>写 DMA 描述符环"]
    E --> F2["veth<br/>推给对端接收路径"]
    E --> F3["tun / tap<br/>排进字符设备读队列"]
    E --> F4["dummy<br/>释放 skb"]
    E --> F5["vxlan / gre / wg<br/>封装后重新走出口路由"]
    style E fill:#44475a,stroke:#ff79c6
    style C fill:#44475a,stroke:#f1fa8c
```

这张图解释了一个常见疑问：为什么 `tc qdisc show dev lo` 总是 `noqueue`。`lo` 在初始化时把自己标记为无队列（`IFF_NO_QUEUE`），它不需要排队——它的"发送"是把 skb 立刻塞回接收路径（`loopback_xmit` 里调用 `__netif_rx()`），排队只会增加延迟而不带来任何收益。反过来说，凡是显示 `qdisc noqueue` 的设备，其出口队列长度 `qlen` 这一列就只是占位，改它不会有实际作用。

还有一个推论值得记住：`ndo_start_xmit` 只负责"把 skb 交出去"，不负责"把 skb 送到正确的下一跳"。veth 只把它交给对端，从不关心报文的目的 IP；bridge 的发送函数是转发决策的一部分，但它决策的是"从哪个端口出去"，不是"下一跳是谁"。判断下一跳是路由与邻居子系统的事。

### 2.3 ifindex 是身份，名字是标签

设备名与 `ifindex` 的关系，最容易用一条内核注释说明。`net/core/net-sysfs.c` 里往 uevent 塞编号的那段代码写得很直白：

```c
/* pass ifindex to uevent.
 * ifindex is useful as it won't change (interface name may change)
 * and is what RtNetlink uses natively.
 */
retval = add_uevent_var(env, "IFINDEX=%d", dev->ifindex);
```

**编号不会变，名字会变**。这一句话就是全部答案，剩下的都是细节。

名字的规则有三条。其一是长度：`IFNAMSIZ` 为 16，包含结尾的 `\0`，所以可用名字最长 15 个字节。这也是为什么有些网卡名会被截断成 `enp175s0f1np` 这种看起来很怪的样子。其二是作用域：名字在命名空间内唯一，不是全机唯一，所以几十个容器里各有一个 `eth0` 完全正常。其三是可附加：一块设备除了主名，还能挂多个替代名（`ip link property add dev eth0 altname web0`，替代名上限 `ALTIFNAMSIZ` 为 128），工具链可以按任一个名字找到它。

`ifindex` 的规则要简单得多，因为它由内核分配、外部只读。现代内核在 `net/core/dev.c` 的 `dev_index_reserve()` 里用 `xa_alloc_cyclic(..., xa_limit_31b, &net->ifindex, ...)` 分配编号：31 位空间、循环分配、跳过已占用值。这意味着编号在耗尽后会回绕——2 的 31 次方约 21 亿，回绕点与回绕行为属于量级判断，在常规机器上永远碰不到，但在大规模反复创建销毁设备的测试环境里，`ifindex` 确实可能重复出现在不同时间段上。所以"靠 `ifindex` 做永久标识"也不是绝对安全，只是比名字安全得多。

实践含义有三条。第一，自动化脚本里**不要用名字做 key**：网卡改名、kubelet 重建 veth、CNI 插件重启，名字都会变，`ifindex` 至少在设备存活期内稳定。第二，监控采集如果是按接口名打标签的，等某次改名就会断图，而按 `ifindex` 采集又会在设备重建后继承错的历史——两害相权，通常在名字之外再打一个别名标签，比只留一种更稳妥。第三，跨命名空间对号时不要试图比较名字，名字在不同空间里互相无关，只有 `ifindex` 与 `link-netnsid` 能连起来。

### 2.4 ip link 的每一列在说什么

`ip link show` 的输出来自 `RTM_GETLINK` 的 netlink 应答，每一列都对应一个属性。把列名和内核属性对上，误读会少一大半：

| 列 | 来源属性 | 在说什么 | 常见误读 |
| :--- | :--- | :--- | :--- |
| `1:` 开头的数字 | `ifi_index` | `ifindex`，设备在本命名空间内的编号 | 当成序号，以为会按顺序递增 |
| 名字 | `IFLA_IFNAME` | 设备名，最长 15 字节，命名空间内唯一 | 当成全局唯一标识 |
| `名字@X` | `IFLA_LINK` | 关联设备的编号；同空间有名字就显示名字，否则显示 `ifN`，`0` 显示 `NONE` | 把 `@if3` 当成"接在第 3 号网卡上" |
| 尖括号内的大写词 | `ifi_flags` | 接口标志位：`UP`、`LOWER_UP`、`BROADCAST`、`PROMISC`、`NO-CARRIER` 等 | 把 `UP` 当成链路可用，把 `LOWER_UP` 忽略掉 |
| `mtu` | `IFLA_MTU` | 二层最大传输单元，含链路头 | 当成 IP 层可发长度，忘了减去头部 |
| `qdisc` | `IFLA_QDISC` | 出口排队规则；`noqueue` 表示不排队 | 以为所有设备都有队列可调 |
| `state` | `IFLA_OPERSTATE` | RFC 2863 运行状态，七个取值 | 把 `UNKNOWN` 当故障，把 `DOWN` 当断线 |
| `mode` | `IFLA_LINKMODE` | 链路模式，取值 `DEFAULT` 或 `DORMANT`，与设备类型无关 | 当成"设备的工作模式"或"双工模式" |
| `group` | `IFLA_GROUP` | 接口分组号，默认显示 `default`（即 0），可用 `ip link set dev X group N` 归组 | 当成 VLAN 或安全组 |
| `qlen` | `IFLA_TXQLEN` | 出口队列可容纳的报文数，默认 1000 | 当成当前队列里已有的报文数 |
| `link/ether` 或 `link/none` | `ifi_type` | 链路层地址类型，决定后面那串地址怎么解析 | 当成设备类型 |
| `brd` | `IFLA_BROADCAST` | 链路层广播地址 | 无 |
| `permaddr` | `IFLA_PERM_ADDRESS` | 出厂永久地址，仅在当前 MAC 与它不同时打印 | 以为网卡的 MAC 只有一个 |
| `link-netnsid` | `IFLA_LINK_NETNSID` | 关联设备所在命名空间的编号，编号已被登记时会显示名字 | 以为关联设备就在本命名空间 |

有两个细节与"以为的"不同，值得单独指出。

`mode` 这一列不是设备类型，也不是速率双工，它是 RFC 2863 的链路策略位。内核文档 `Documentation/networking/operstates.rst` 解释得很清楚：把 `IFLA_LINKMODE` 设成 `DORMANT` 是给 802.1X 认证客户端用的——设备物理链路已通，但要等认证完成才能放流量，于是内核先把运行状态停在 `DORMANT`，由用户态在认证通过后推到 `UP`。它出现在 `ip link` 而不出现在 `ip addr`，是因为 iproute2 只在 `ip link` 这条命令上打印这个属性。绝大多数机器上它永远是 `DEFAULT`，看到 `DORMANT` 说明有程序在管认证或链路策略。

`permaddr` 只在当前 MAC 与永久地址不同时出现。虚拟机热迁移、云主机更换网卡、MAC 被 `ip link set dev X address` 改过，都会让它出现。它是一个很实用的信号：看到 `permaddr`，就说明这块设备的 MAC 已经不是出厂值，排查 ARP 异常与安全策略匹配时要注意这一点。

### 2.5 怎么看一个设备是什么类型

设备类型有**两层含义**，混用会让判断失准。第一层是链路层地址类型，也就是内核里的 `dev->type`，取值是 `ARPHRD_*` 常量：以太网是 `1`，`lo` 是 `772`（`ARPHRD_LOOPBACK`），无链路层地址的设备是 `65534`（`ARPHRD_NONE`）。它决定 `ip link` 里 `link/ether`、`link/loopback`、`link/none` 那一段，也决定地址用什么格式解析。第二层是设备实现类型，也就是 netlink 里的设备种类（kind），取值是 `veth`、`bridge`、`vlan`、`vxlan`、`wireguard` 这类字符串，它决定内核用哪个 `rtnl_link_ops` 创建和销毁设备。

两层不是一一对应的：`veth` 与 `vlan` 的 `dev->type` 都是以太网（`link/ether`），靠 kind 区分；`tun` 与 `wireguard` 的 `dev->type` 都是 `ARPHRD_NONE`（`link/none`），也靠 kind 区分。只认 `link/ether` 会把上面四类混成一种。

弄清两层之后，判断设备类型的操作只有三步：

```bash
# 第一步：直接问内核这个设备的 kind，细节行的第一个词就是它
ip -d link show dev veth1a9c3d7

# 第二步：按 kind 做全机盘点，比逐个看名字快得多
ip link show type bridge
ip link show type vxlan

# 第三步：kind 不在 iproute2 认识的清单里时，退回 sysfs 看原始属性
cat /sys/class/net/veth1a9c3d7/type     # ARPHRD 数字，1 是以太网
cat /sys/class/net/veth1a9c3d7/iflink   # 关联设备的 ifindex
```

`ip -d` 的原理是把 `IFLA_LINKINFO` 里的 kind 与它自己的参数打印出来。iproute2 为一些 kind 写了专门的打印器，输出就带参数，比如 `vlan protocol 802.1Q id 100 <REORDER_HDR>`、`bridge forward_delay 1500 hello_time 200 max_age 2000 ageing_time 30000 stp_state 0 priority 32768 vlan_filtering 0`、`vxlan id 42 ...`、`bond mode 802.3ad ...`、`macvlan mode bridge`、`ipvlan mode l3 bridge`；对没有写打印器的 kind，只打印这个词本身，`veth` 与 `wireguard` 通常就是单独一行。所以"`ip -d` 看不到参数"不代表设备没有参数，只代表 iproute2 这个版本没为它写打印器。桥的时间单位是百分之一秒，`forward_delay 1500` 是 15 秒，`ageing_time 30000` 是 300 秒，这一条在 [[02 二层转发与网桥——MAC 表、泛洪与 STP]] 里会用到。

`ip link show type <kind>` 的过滤本质是一次 kind 字符串比对：iproute2 会把 kind 写进请求让内核侧先筛一遍，自己拿到结果后再本地筛一遍。所以即使某个 kind 不在 iproute2 自带的类型清单里（比如 `wireguard`），这条命令一般也能用；具体行为以机器上的 iproute2 版本为准。

---

## 第 3 章 十一种设备与它们的转发行为

### 3.1 一张总表

先给全景，再逐个摊开。这张表的三个问法与本章的组织方式一致：报文进来会怎样、报文出去会怎样、有没有独立的 MAC 与协议栈。

| 设备 | 报文进来会怎样 | 报文出去会怎样 | 独立 MAC / 独立栈 |
| :--- | :--- | :--- | :--- |
| 物理网卡 | 驱动从 DMA 环取出 skb，交给 NAPI 轮询上送协议栈 | 写入 DMA 描述符环，由硬件发到线上 | 有独立 MAC；同一命名空间共用一份协议栈 |
| `lo` | 由软件注入，走 `__netif_rx` 进接收路径 | 自己的发送函数直接把 skb 塞回接收路径 | MAC 全零的 loopback 地址；无队列，MTU 65536 |
| `veth` pair | 对端发送时直接把 skb 推进本端接收路径，不经过任何链路 | 交给 pair 的另一端，由对端当作"收到"处理 | 各自有 MAC；无队列；没有"端口"概念 |
| `bridge` | 本机作为收包方时正常上送；作为转发方时查 FDB 决定去向 | 查 FDB 后从某个端口发出，未命中或广播则泛洪到其余端口 | 桥自身有 MAC；FDB 是它的转发表 |
| `bond` / `team` | 从任一成员口收到，都算 bond 收到，交给上层 | 按模式选一个成员口，再调用成员口的发送函数 | bond 有 MAC（常见是继承首个成员）；成员口不进协议栈 |
| `vlan` | 从父设备收到带标签帧，剥掉标签后当作本设备收到 | 在帧里插入 802.1Q 头，交给父设备发出 | 独立 MAC（常与父设备相同）；无队列 |
| `macvlan` / `ipvlan` | 父设备收到帧后按目的 MAC（macvlan 与 ipvlan L2）或目的 IP（ipvlan L3）分发给某个子接口 | macvlan 换子接口 MAC 经父设备发出；ipvlan L3 先查目的 IP 决定本地交付还是从父设备发出 | macvlan 每子接口独立 MAC；ipvlan 共享父设备 MAC 但有独立 IP |
| `tun` / `tap` | 用户态向字符设备写入，内核侧表现为收到一个报文 | 排进字符设备读队列，等用户态 `read()` 取走 | `tap` 有 MAC，`tun` 无链路头；有队列，`qlen` 默认 500 |
| `dummy` | 没有真实来源，可从本机注入 | 统计后直接释放，报文不出机 | 有 MAC（以太网类型）；`NOARP` |
| `vxlan` / `gre` / `ipip` | 外层报文经真实设备收到，解封装后把内层包注入接收路径 | 加一层外层头，再走一遍出口路由 | `vxlan` 与 `gretap` 有 MAC；`gre`/`ipip` 无；MTU 体现开销 |
| `wireguard` | UDP 收到加密包，解密后注入 `wg` 设备 | 加密并封装成 UDP，按外层路由发出，不绑定某张网卡 | 无链路层地址；无下联设备指针 |

### 3.2 物理网卡：唯一的真收发

`eth0`、`ens3`、`enp3s0` 这类设备是唯一有真实硬件对端的。它的收发路径由驱动与硬件协作完成：发送侧把 skb 映射成 DMA 地址写进描述符环，硬件异步发出，发完回写完成状态触发中断清理；接收侧硬件 DMA 写入预分配的缓冲区，驱动通过 NAPI 轮询把缓冲区包装成 skb 上送。这条路径的实现细节属于协议栈与 IO 那一列，本篇只需要记住一点：它是唯一会受物理链路状态影响的设备族。

物理网卡的 `state` 因此最有意义。管理员 `ip link set dev eth0 up` 之后，`UP` 立刻出现，但 `LOWER_UP` 要等网线插上、对端端口协商完成才出现；对端交换机端口被关掉时，`LOWER_UP` 先消失，`state` 变成 `DOWN` 或 `LOWERLAYERDOWN`，而 `UP` 仍然在。这个组合是判断"是配置问题还是链路问题"的第一手证据，第 5 章展开。

物理网卡还有两个与其他设备不同的地方。它的 `qdisc` 通常是 `mq` 或多队列的某个实现，因为现代网卡有多个硬件发送队列，队列与中断的对应关系直接决定多核利用率；它的 offload 能力（校验和、分段、聚合）会让抓包看到的东西与线上的东西不一致。这两点分别在 [[12 qdisc 与带宽控制——报文在出口排队的三种结构]] 与 [[11 网卡特性与链路聚合——offload、bond 与 ethtool 读数]] 里处理。

### 3.3 lo：内核按命名空间造出来的真实设备

`lo` 经常被当成"虚拟设备"一笔带过，这个说法容易引出错误的直觉。它确实没有硬件，但它不是谁的假接口，而是内核在创建每个网络命名空间时注册的**一等公民**：`drivers/net/loopback.c` 里注册了按命名空间初始化的钩子，每建一个 ns 就 `alloc_netdev` 一个 `lo` 并注册，代码里还有一处断言，要求它的 `ifindex` 必须等于 `LOOPBACK_IFINDEX`（也就是 1）。

它的 MTU 65536 是写死在初始化里的（`gen_lo_setup(dev, 64 * 1024, ...)`）。理由不难推：IP 数据报最大 65535 字节，二层再留一点头部余量，取 64 KiB 正好让"任何合法 IP 报文都不需要在 lo 上分片"。`lo` 也因此是最安全的本地闭环测试点——不会因为 MTU 造成意外分片。

它的发送函数做的事情比物理网卡少得多：清掉时间戳、脱钩 socket、确保 `dst` 引用计数、按链路类型设置协议号，然后调用 `__netif_rx()` 把 skb 直接送进接收路径。所以 `ip -s link show lo` 里 rx 与 tx 的包数、字节数永远相等——发出去的那一份，就是收到的那一份。这也是 `lo` 的 `qdisc` 是 `noqueue` 的原因：发送根本没有到"排队等硬件"那一步。

关于"`lo` 永远 UP"的说法需要纠正。内核注册 `lo` 时只设了 `IFF_LOOPBACK` 这一个标志，没有设 `IFF_UP`；新建的命名空间里 `lo` 就是 `state DOWN`，收发都不通。实践中最典型的现场是：`ip netns add lab` 之后直接 `ip netns exec lab ping 127.0.0.1`，返回 `Network is unreachable`——因为 `127.0.0.0/8` 这条本地路由要等 `lo` 起来才会出现。容器里的 `lo` 也不是天生就 UP，是 CNI 插件或容器运行时执行了 `ip link set lo up`。这一条在 [[07 网络命名空间与 veth——造网络的最小零件]] 里会作为排障第一步出现。

`lo` 一旦被拉起来，确实会一直保持"看起来很正常"的样子：设备初始化时 `__LINK_STATE_NOCARRIER` 是清零的，`lo` 的 `ethtool` 链路查询函数恒返回 1，于是 `LOWER_UP` 一直在。但它的 `state` 会显示 `UNKNOWN` 而不是 `UP`，原因在第 5 章解释——这不是故障，是"驱动从来没有上报过 carrier 变化"的自然结果。

`lo` 还有一条与 netns 相关的特殊属性：它被标记为不可迁移。老内核用 `NETIF_F_NETNS_LOCAL` 标志表达这件事，新内核改成了 `netns_immutable` 字段，`__dev_change_net_namespace()` 一进来就检查它并直接拒绝。所以 `ip link set lo netns 1` 一定失败，这不是权限问题。具体字段名与报错文案以对应内核版本文档为准。

### 3.4 veth pair：一根管子，两个名字

`veth` 是成对创建的设备：`ip link add veth0 type veth peer name veth1`。两端各自是独立的 netdev，各自有 MAC、有 `ifindex`、可以分别放进不同的命名空间，但从转发行为看它们**不是两张网卡**，而是一根管子的两个口：从一头进去的报文，会从另一头的接收路径出来。

这个行为体现在发送函数上——`veth` 的 `ndo_start_xmit` 不做任何链路层的事，它把 skb 直接交给对端，对端当作"刚从线上收到一个报文"处理。中间没有物理介质，没有协商，没有冲突检测。所以 veth 的两端之间不存在"链路速率"这个概念，`ethtool` 报出来的速率是假的。

三个推论经常被忽略。

第一，`veth` 没有"自己的端口"。它不连接外部世界，只连接两个协议栈实例。把 veth 的一端放进容器、另一端留在宿主机并把宿主机这端挂到网桥上，才构成"容器接进了网络"；如果只创建 veth 而不接任何东西，这根本就是一根两头都插在自己肚子上的管子。

第二，删除任意一端，另一端会一起消失。这是 veth 与物理网卡最本质的差异：物理网卡压根没有删除操作，`ip link del eth0` 会被内核直接拒绝，最多只能 down 掉；veth 的一端被删，整根管子就没了。容器退出后宿主机上留下一个 `NO-CARRIER` 的 `veth*`，通常说明对端已经销毁而这一端没被清理干净。

第三，`veth` 的链路状态由对端决定。veth 的打开与关闭路径里会显式设置 carrier，对端开了这一端才有 `LOWER_UP`。所以看到宿主机上的 `veth*` 是 `NO-CARRIER`，第一反应应该是"容器那头没了或者还没起来"，而不是"宿主机网卡坏了"。

关于"`veth` 显示 `UNKNOWN`"的说法需要修正：veth 驱动在对端打开时会设置 carrier，内核随即计算运行状态，因此容器里的 `eth0`、宿主机侧的 `veth*` 多数时候显示 `state UP`；只有对端不在时才是 `NO-CARRIER` 加 `DOWN`。真正长期停在 `UNKNOWN` 的是 `lo`、`wireguard`、按需创建的 `tun` 这类从未上报过 carrier 变化的设备。判据依然不是 `state` 这个词，而是上一行的标志位组合。

### 3.5 bridge：软交换机

`bridge` 设备就是一台**软交换机**：它有一张 MAC 转发表（FDB，转发数据库），会学习、会转发、会在未知目的时泛洪。

报文进来时，若目的 MAC 是网桥自己的地址或广播、组播，报文会上送本机协议栈；否则查 FDB 决定从哪个端口发出。报文出去时，如果是网桥自身发出的报文（比如网桥上配了 IP），会按正常二层转发流程从某个端口出去。

网桥的关键属性有三个，都在 `ip -d link show br0` 里能看到。`stp_state` 默认是 0，也就是生成树协议默认关闭，关闭时不做环路检测，接错线就会广播风暴；`ageing_time` 默认 300 秒，是 FDB 表项的老化时间；`vlan_filtering` 默认是 0，表示网桥不做 VLAN 过滤，所有端口同一广播域。这三个默认值解释了最常见的两类网桥事故：误接环路导致广播风暴，以及以为网桥会自动隔离 VLAN 却发现流量串了。

网桥会把它所有成员口设为混杂模式。`br_add_if()` 里对成员口调用了 `dev_set_promiscuity(dev, 1)`，同时网桥设备自身被设为全组播（`dev_set_allmulti`）。这意味着宿主机上一块接了网桥的物理网卡，`ip link` 里出现 `PROMISC` 是正常现象，不是有人在抓包。反过来说，如果一块物理网卡莫名处于混杂模式，先看它是不是被某个网桥吃掉了。

把容器、veth、网桥、物理网卡串起来看，一个报文从容器里发出去的完整路径是这样的——注意同一根 veth 管子在两侧各有一个名字，而网桥只出现在宿主机侧：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph C["容器命名空间"]
        CETH["eth0<br/>ifindex 3"]
    end
    subgraph H["宿主机命名空间"]
        HVETH["veth1a9c3d7<br/>@if3"]
        BR["br-3f2a1c9d<br/>查 FDB 后转发或泛洪"]
        PETH["eth0<br/>物理网卡"]
    end
    CETH <-->|"同一根管子<br/>两头各一个名字"| HVETH
    HVETH --> BR
    BR --> PETH
    PETH --> WIRE["物理链路"]
    style CETH fill:#44475a,stroke:#8be9fd
    style BR fill:#44475a,stroke:#ff79c6
    style WIRE fill:#44475a,stroke:#50fa7b
```

这也解释了为什么在容器里 `tcpdump -i eth0` 与在宿主机上 `tcpdump -i veth1a9c3d7` 看到的是同一批报文，而在宿主机 `tcpdump -i eth0` 上看到的还要加上二层转发之后的样子——抓包点所在的设备，决定了你看到的是哪一段。

`bridge` 还有一层容易混淆的结构：网桥设备（`br0`）与网桥端口（`eth0`）是两个不同的 netdev，前者是三层配置的对象，后者是二层成员。在 `ip link` 里，成员口会显示 `master br0`，这个 `master` 列名与 bonding 的主从关系共用同一个属性，但语义不同——bond 的 master 是聚合器，bridge 的 master 是交换机。网桥的转发决策、FDB 学习与泛洪规则，[[02 二层转发与网桥——MAC 表、泛洪与 STP]] 会完整展开。

### 3.6 bond 与 team：把多张当一个

`bond` 把多张物理网卡聚合成一个逻辑设备。它对外表现为一个 netdev：有 MAC、有 MTU、有队列，上层配 IP、配路由都配在 bond 上，成员口（slave）不参与三层配置。`team` 是同一目标的后继实现，把策略逻辑挪到了用户态守护进程，内核侧只保留数据通道。

bond 的发送行为取决于模式：`balance-rr` 逐包轮转，`active-backup` 只用一个口、其余待命，`802.3ad` 按 LACP 协商出的链路聚合组分配，`balance-xor` 按哈希选口，`broadcast` 每包发所有口。接收侧则简单得多：哪个成员口收到都算 bond 收到。这个不对称是理解 bond 的关键——发送策略复杂，接收是所有口的并集。

`ip -d link show bond0` 会打印 `bond mode ...` 与 `active_slave`；成员口上会出现一行 `bond_slave` 加上它自己的状态与 MII 信息。排查 bond 问题的入口不在 bond 设备上，而在成员口与 `/proc/net/bonding/bond0` 里的每个 slave 状态——`MII Status`、`Link Failure Count`、LACP 协商结果都在那里。七种模式的取舍、`miimon` 与 `updelay` 的配合、offload 与聚合的冲突，[[11 网卡特性与链路聚合——offload、bond 与 ethtool 读数]] 里逐条处理。

### 3.7 vlan：标签的进与出

`vlan` 设备来自 `ip link add link eth0 name eth0.100 type vlan id 100`。它在二层帧的源 MAC 之后插入 4 字节的 802.1Q 头，写入 VLAN ID，然后把帧交给父设备发出；接收方向相反——父设备收到的带标签帧，按 ID 匹配到对应的 vlan 设备，剥掉标签后当作该设备收到的报文。

它的 `dev->type` 是以太网，所以 `ip link` 里显示 `link/ether`，MAC 通常与父设备相同（也有配置成独立的做法）。它没有自己的队列，`qdisc` 显示 `noqueue`，因为排队发生在父设备上。`ip -d link show eth0.100` 会打印 `vlan protocol 802.1Q id 100 <REORDER_HDR>`，`REORDER_HDR` 表示允许在出队时重排头部，这个标志还有 `GVRP`、`MVRP`、`LOOSE_BINDING`、`BRIDGE_BINDING` 几个同族。

一个高频误区是把 vlan 设备当成"给网卡加了标签能力"。vlan 设备是纯软件实现：标签是内核在 skb 里插入的，网卡本身不需要支持 802.1Q。这也解释了为什么在宿主机上 `tcpdump -i eth0` 能看到带标签的帧，而在容器里 `tcpdump -i eth0` 看到的是已经剥掉标签的帧——抓包点在不同的设备上。

标签与过滤的完整语义（PVID、access 与 trunk、vlan 设备与 `bridge vlan_filtering` 的区别）在 [[03 VLAN——802.1Q 标签与 Linux 上的四种实现]] 里展开。

### 3.8 macvlan 与 ipvlan：一张网卡上造多个网卡

这两类设备解决同一个问题：让一个容器或一个命名空间拿到"看起来独立、实际共用一张物理网卡"的网络身份。做法都是往父设备上挂一个接收钩子（`netdev_rx_handler_register`），父设备收到的帧先进钩子，由钩子决定交给哪个子接口。

`macvlan` 的取法是给每个子接口一个独立 MAC。报文出去时把源 MAC 换成子接口的 MAC，进来时父设备按目的 MAC 分发。子接口的模式有 `private`、`vepa`、`bridge`、`passthru`、`source` 五种，`ip -d link show` 会打印 `macvlan mode bridge` 这样的字样。

`ipvlan` 的取法相反：子接口**共享父设备 MAC**，改用三层地址做区分。它的模式只有三种：`l3`（默认）、`l3s`、`l2`，还可以带 `bridge`、`private`、`vepa` 三个标志。L3 模式下，父设备的钩子按目的 IP 判断这个报文属于哪个子接口；L3S 模式在 L3 之上补齐了对称性，让 conntrack 能正常工作，代价是一点性能。L2 模式下按 MAC 走二层语义，允许广播与组播。内核文档 `Documentation/networking/ipvlan.rst` 明确写了 L3 模式下子接口收发不了组播与广播流量，这也意味着依赖广播的协议在纯 L3 模式下会失效。

两者最实用的差别在交换机那一侧：

| 维度 | macvlan | ipvlan |
| :--- | :--- | :--- |
| MAC 地址 | 每个子接口独立 | 共享父设备 MAC |
| 上游交换机看到的 | 一个端口后挂多个 MAC，可能触发端口安全或 MAC 学习上限 | 一个端口一个 MAC，与普通主机无异 |
| 父设备过滤表压力 | 子接口 MAC 被加入父设备的单播过滤表，量大时压力大 | 无额外 MAC 表项 |
| 与宿主机通信 | 默认不通，需要另建路径 | L3 模式下由三层转发解决 |
| 典型适用 | 需要独立 MAC 的场景，如部分负载均衡与安全产品 | 交换机限制单端口单 MAC，或子接口要放进不可信命名空间 |

表里"与宿主机通信"那一行值得展开：macvlan 的子接口与父设备所在的协议栈之间不构成二层环路，宿主机发往子接口 MAC 的帧不会被父设备收回来，所以宿主机默认 ping 不通子接口。要让宿主机与子接口通信，通常是在宿主机上也建一个同父设备的 macvlan 接口，或者干脆改用网桥方案。这类"看着配好了但就是不通"的现场，根源都在这里。

另有一个流传很广的说法需要纠正：macvlan 并不必然把物理网卡设成混杂模式。正常模式下它做的是把子接口的 MAC 加入父设备的单播地址过滤表（`macvlan_open()` 里的 `dev_uc_add(lowerdev, dev->dev_addr)`），只有 `passthru` 模式才会把父设备设为混杂（除非显式加了 `nopromisc` 标志）。所以"宿主机网卡因为 macvlan 变成混杂"这种因果链，只有在 passthru 或子接口自己进了混杂时才成立。

### 3.9 tun 与 tap：报文进出用户态

`tun` 与 `tap` 与前八种都不同：它们有**用户态对端**。设备对应 `/dev/net/tun` 这个字符设备，用户态程序打开它、通过 `TUNSETIFF` 绑定到一个 netdev，之后内核发出的报文会出现在字符设备的读队列里，用户态写进去的报文会出现在内核的接收路径上。

`tun` 与 `tap` 的差别只有一层：`tun` 面向 IP 报文（`dev->type` 是 `ARPHRD_NONE`，`ip link` 显示 `link/none`），`tap` 面向以太网帧（显示 `link/ether`）。`tun` 没有链路层头部，因此它的 MTU 与 IP 报文长度直接对应；`tap` 有以太网头，MTU 语义与普通网卡一致。用户态读写时是否带 4 字节的包信息头（`pi`）也影响解析方式，`ip tuntap add ... pi` 就是打开它。

生命周期有一处容易踩：程序自己 `open("/dev/net/tun")` 创建的设备不是持久的，进程一关文件描述符，设备与相关路由一起消失；`ip tuntap add dev tun0 mode tun` 创建的设备是持久的（该命令会设置 `TUNSETPERSIST`），进程退出后设备还在。排查 VPN 或隧道相关故障时，先确认设备是怎么建的，能省掉一轮猜测。

它在 netdev 层面的另一个特点是保留真实队列：`tun` 的 `qlen` 默认是 500，`qdisc` 通常是默认的排队规则。这不是笔误——用户态可能来不及读，报文需要在这里等待，堆积的表现就是 `qlen` 被占满后丢包。所以 `tun` 的瓶颈经常不在内核而在用户态的读取速度，这一点与 `veth` 完全不同。它的完整模型（为什么只有它是一个字符设备、与其他隧道的共性）在 [[10 隧道与封装——tun 与 tap 到 VXLAN 的共性模型]] 里展开。

### 3.10 dummy：什么都收，什么都不发

`dummy` 是最简单的实现：`ip link add dummy0 type dummy`。它用 `ether_setup()` 初始化，所以有以太网类型的 MAC、有广播地址，同时被设成 `NOARP`（不发 ARP，因为对面没有东西会回）。发送函数只做一件事——把报文计数后释放。所以 `dummy` 上发出的报文永远到不了任何地方。

它的用途不是网络，而是"占位"：需要一个稳定的 IP 或一个稳定的设备名来承载路由、探测、keepalived 的 VIP、或某些软件对"必须有一块网卡"的硬性要求时，挂一个 dummy 是最省事的做法。它也有一个不多见的操作：`ip link set dev dummy0 carrier on|off`，因为它实现了修改 carrier 的接口，可以人为制造链路状态变化来测试上层逻辑。

dummy 的 `state` 在没有报文时同样是 `UNKNOWN`，原因与 `lo` 相同：它从不主动上报 carrier 变化，除非被手动设置。

### 3.11 隧道三件套：vxlan、gre、ipip

`vxlan`、`gre`、`ipip` 的共同点是"一个报文出去之前先被加一层头，再从某块真实设备发出去"。差别在封装层次与是否有内层链路头：`ipip` 把整个 IP 包塞进另一个 IP 包，只多一层 IP 头；`gre` 在 IP 之上再加一层 GRE 头，可以承载更多协议；`vxlan` 则把整个以太网帧塞进 UDP，多出 UDP、外层 IP 与 VXLAN 头三层，因此可以承载二层流量。

在 netdev 层面，它们都是设备：`ip link add vxlan0 type vxlan id 42 dev eth0 remote ... local ...`。`vxlan` 有 MAC（显示 `link/ether`），因为它的内层是以太网帧；`ipip` 与 `gre` 没有链路层地址（显示 `link/none`），因为内层是 IP 包。它们的 MTU 都比底层设备小，差值就是封装开销，这个开销不算清就会在跨节点通信时出现"小包通、大包不通"。

接收方向的路径是"真实设备收到外层报文，隧道设备解封装，内层包被重新注入接收路径"。这一步很重要：解封装后的内层包会完整地再走一遍接收流程，包括可能再次被转发、被 netfilter 处理、被 conntrack 记录。所以一条隧道的抓包现场经常是"同一个报文在 Wireshark 里出现两次"，一次外层一次内层，这不是重复包。

它们出现的设备名通常带线索：`flannel.1`、`vxlan.calico`、`tunl0`、`gre0`、`vti0`。前两个是 CNI 插件建的 vxlan 设备，`tunl0` 是 `ipip` 模块加载后默认创建的设备（名字里的 `l` 表示 local），`gre0` 同理。看到这些名字，说明机器上至少有一层覆盖网络在跑。封装的通用代价与四种隧道的层次差异在 [[10 隧道与封装——tun 与 tap 到 VXLAN 的共性模型]]，VXLAN 的字段与 MTU 算术在云网络那一列。

### 3.12 wireguard：没有下联设备的加密隧道

`wireguard` 也是一类隧道设备，但它与 `vxlan`、`gre` 有一个结构性的差别：它没有"下联设备"这个概念。

`vlan`、`macvlan`、`vxlan` 这类设备都记录着自己依赖哪块设备——`ip link` 里那个 `@eth0`、`@NONE` 就是它，`ip -d link` 里也能看到相关字段。`wireguard` **不记录依赖**：`ip -d link show wg0` 只有 `wireguard` 这一个词，没有下层设备，也没有 `@X`。它发出的报文，是把载荷加密后再封装成 UDP，然后按普通 IP 路由查表发出——对端地址由路由决定，而不是由某个 `dev` 参数钉死在某张网卡上。

这一点在代码里有直接证据：`wg` 的发送路径在 socket 部分会做一次独立的路由查询（`ip_route_output_flow`），再走 UDP 发送函数。也就是说，`wg0` 的出口与它"挂在哪张网卡上"无关，出口完全由当时的转发表决定。这正是它在多路径、双栈、路由切换场景下表现与其他隧道不同的原因。

它的设备属性也印证了这一点：`dev->type` 是 `ARPHRD_NONE`，所以 `ip link` 显示 `link/none`；标志位是 `POINTOPOINT` 与 `NOARP`，因为它不是以太网、也不需要 ARP；默认 MTU 是 `1500 - (32 + 8 + 40)` 算出来的 1420（32 字节的消息头、8 字节 UDP 头、40 字节 IPv6 头），这个数字是硬编码在 `wg_setup()` 里的，改 MTU 要自己上心算清楚。

把 `wireguard` 与 `vxlan` 放在一起对照，能看清一条设计分歧：`vxlan` 显式声明底层设备，因此可以借助底层设备的 offload 能力分摊开销；`wireguard` 不声明底层设备，因此对路由变化更敏感，但也不需要为每一条底层链路各建一个设备。两种取法没有高下，取决于部署形态。

### 3.13 设备名里的可读线索

名字只是标签，但标签习惯有规律。熟悉这些前缀，能在看到陌生设备的十秒内完成初判断：

| 名字形态 | 大概率是什么 | 谁创建的 | 快速确认 |
| :--- | :--- | :--- | :--- |
| `lo` | 回环设备 | 内核按命名空间创建 | `ip -d link show lo` |
| `eth0`、`eth1` | 传统命名或容器内网卡 | 内核命名或运行时改名 | `ip -d link show eth0` |
| `ens3`、`enp3s0`、`eno1` | 可预测命名的物理网卡 | 内核按固件位置命名 | `ethtool -i ens3` 看驱动 |
| `br-3f2a1c9d` | Docker 用户自定义网络的网桥 | dockerd | `ip -d link show br-3f2a1c9d` 看 `bridge` |
| `docker0` | Docker 默认网桥 | dockerd | 同上，是宿主机侧网桥 |
| `cni0` | CNI bridge 插件建的网桥 | kubelet 调用的 CNI 插件 | 同上，是宿主机侧网桥 |
| `veth1a9c3d7` | 宿主机侧的容器管道端 | 容器运行时或 CNI 插件 | `cat /sys/class/net/veth*/iflink` |
| `cali8e77f2c1a3d` | Calico 的管道端 | Calico CNI | `ip -d link show` 的 kind 是 `veth` |
| `flannel.1` | flannel 的 VXLAN 设备 | flanneld | `ip -d link show flannel.1` 看 `vxlan id` |
| `vxlan.calico` | Calico 的 VXLAN 设备 | Calico | 同上 |
| `tunl0`、`gre0` | IPIP 或 GRE 的默认设备 | 加载 `ipip`/`gre` 模块时创建 | `ip -d link show tunl0` |
| `tun*`、`tap*` | 用户态隧道设备 | VPN 程序或 `ip tuntap add` | `ip tuntap show` |
| `wg0` | WireGuard | `ip link add wg0 type wireguard` | `ip -d link show wg0` |
| `bond0`、`team0` | 链路聚合 | 运维或发行版网络配置 | `ip -d link show bond0` 看 `bond mode` |
| `.` 后缀如 `eth0.100` | VLAN 子接口 | 手工或网络配置工具 | `ip -d link show eth0.100` 看 `id` |
| `dummy0` | 占位设备 | 手工 | `ip -d link show dummy0` |
| `ifb0` | 入向限流的中间设备 | `tc` 相关模块 | 见 [[12 qdisc 与带宽控制——报文在出口排队的三种结构]] |

这张表的用法是"先猜后验"：猜只为了缩小范围，确认一律走 `ip -d link show`。名字可以被任意改（`ip link set dev X name Y`），所以它只是线索不是证据；但反过来，名字的异常往往就是问题的线索——比如一台本该干净的宿主机上出现了 `cni0` 却没有任何容器，或者 `flannel.1` 还在而 flanneld 已经停了。

---

## 第 4 章 netns：设备只属于一个命名空间

### 4.1 归属与可见性

每块 netdev 的归属写在一个字段里（`dev_net(dev)` 返回它所在的命名空间）。一条硬规则：一块设备属于且只属于一个命名空间，不存在"共享设备"这种形态。你在宿主机里 `ip link` 看不到容器里的 `eth0`，不是被隐藏了，而是它确实在另一个命名空间的设备链表里。

这条规则带来一个非常具体的后果：所有 `ip`、`ethtool`、`tc`、`ss` 命令都只对"当前命名空间"生效。在错误的 ns 里查设备，得到的不是错误而是空——你会看到宿主机上一堆 `veth*`，却找不到容器里那个 `eth0`，因为容器里的 `eth0` 与宿主机上的 `veth*` 是同一根管子的两头，名字与编号在各自空间里独立。

### 4.2 移动不是复制

`ip link set dev X netns Y` 做的是移动，不是复制。内核里的实现路径是 `__dev_change_net_namespace()`：先要求设备可迁移，再检查目标空间的命名冲突，然后关闭设备、关闭它的 qdisc、把它从旧空间的设备链表摘下，最后挂进新空间并登记编号。编号的规则是优先保留原值，目标空间里已被占用时才由分配器给一个新的；也可以在同一个操作里显式指定（`ip link set dev X index N`）。

把它拆成决策流程，失败点会一目了然：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["ip link set dev X netns Y"] --> B{"设备可迁移吗<br/>netns_immutable 是否置位"}
    B -->|"否"| F1["内核拒绝<br/>参数错误"]
    B -->|"是"| C{"目标空间有同名设备<br/>或同名 altname 吗"}
    C -->|"有且没给新名字"| F2["拒绝<br/>已存在错误"]
    C -->|"没有"| D["关设备、关 qdisc<br/>摘出旧空间链表"]
    D --> E{"目标空间里<br/>原 ifindex 空着吗"}
    E -->|"空着"| G["保留原编号"]
    E -->|"被占用"| H["分配新编号"]
    G --> I["挂进新空间链表<br/>通知协议清理旧状态"]
    H --> I
    style F1 fill:#44475a,stroke:#ff5555
    style F2 fill:#44475a,stroke:#ff5555
    style I fill:#44475a,stroke:#50fa7b
```

它的失败方式有三种，都值得记住：

第一种是设备本身不可迁移。`lo` 就是典型（新内核用 `netns_immutable`、老内核用 `NETIF_F_NETNS_LOCAL` 表达），内核直接返回参数错误；某些绑定了本空间资源的设备（比如带 XDP 程序或某些 offload 状态的设备）也可能被拒绝。报错文案在不同 iproute2 版本里不一样，有的会给出内核的扩展错误信息，有的只有一句 `RTNETLINK answers`。

第二种是目标空间重名。`__dev_change_net_namespace()` 里有一步检查目标空间是否已有同名设备，有的话返回已存在错误，除非在同一个操作里给了新名字。这意味着批量迁移设备的脚本必须处理重名，而不能假设"搬过去就没事"。

第三种失败藏得比较深：替代名（altname）冲突。内核在检查完主名之后会再遍历一遍设备的替代名，只要目标空间里已存在同名的替代名就拒绝，并在扩展错误信息里指出是哪个替代名。用替代名做过兼容命名的机器，迁移时会遇到这一类失败。

移动还有一个必须知道的副作用：内核在迁移时通过 `NETDEV_UNREGISTER` 通知各协议"这块设备要走了"，邻居表项、路由、地址都要重新建立；队列与 qdisc 被关闭后重建，offload 状态也可能被重置。有意思的是内核特意让设备的注册状态保持"已注册"，目的是让 802.1Q 与 macvlan 这类叠在它上面的子设备明白"只是搬家"而不是"设备没了"，从而不被连带拆掉。即便如此，"把 eth0 搬进 ns X"这种做法在生产里依然很少用，常规做法是创建一对 veth，两头各放一个空间。

### 4.3 设备在哪个 ns 的四种查法

| 查法 | 命令 | 适用场景 | 局限 |
| :--- | :--- | :--- | :--- |
| 进命名空间看 | `ip -n <名字> link` | 命名空间已用 `ip netns add` 建过、在 `/run/netns` 下有绑定挂载 | 只能用于命名过或被绑定过的空间 |
| 按进程身份看 | `nsenter -t <PID> -n ip link` | 容器里的网络、某个进程所在的网络 | 需要能访问该进程，且有权限 |
| 列出所有命名空间 | `lsns -t net` | 盘点机器上到底有几个网络命名空间 | 只给编号与 PID，不给内容，需再进一层 |
| 反查名字 | `ip netns identify <PID>` | 已知进程，问它在哪个命名空间 | 只对命名过的空间返回名字 |

`ip -n` 之所以限制严格，是因为它靠 `/run/netns/<名字>` 这个绑定挂载找到命名空间句柄。`ip netns add` 会创建它，`ip netns attach` 也能挂上已有的，但容器运行时创建的命名空间通常只在 `/proc/<PID>/ns/net` 里，没有 `/run/netns` 下的入口，所以 `ip -n` 对它无效。

容器排查的标准动作因此是三步：先 `docker inspect` 或 `crictl inspect` 拿到容器主进程 PID，再 `nsenter -t <PID> -n` 进入它的网络命名空间，最后在里侧 `ip link`、`ip addr`、`ip route`。宿主机侧看到的 `veth*` 与容器内的 `eth0` 是同一根管子的两头，怎么把两头对上，是第 6 章的一节。

`lsns -t net` 输出的是命名空间编号（inode）与持有它的进程，它能回答一个很多人忽略的问题：这台机器上到底有几个网络命名空间。生产上常见的现象是重启后残留了几十个孤立的 netns，每个还带着 veth 与路由表，占用 `ifindex` 与内存，而 `ip netns list` 因为没被绑到 `/run/netns` 一个都看不到。

---

## 第 5 章 四个最容易看错的属性

### 5.1 UP 与 LOWER_UP

这是本列第一个必须辨析的概念对。`UP` 与 `LOWER_UP` 不是同义词，也不是"一个比另一个更强"。

`UP` 是**管理状态**：管理员把它打开了吗。来源是 `ip link set dev X up`，对应内核标志位 `IFF_UP`。它只表达意图，不表达能力。

`LOWER_UP` 是**链路状态**：底层信号通了吗。内核文档 `Documentation/networking/operstates.rst` 对它的定义只有一句——驱动上报了 `netif_carrier_on()`。对物理网卡，这意味着网线插着、对端端口是通的；对 `veth`，这意味着对端还活着；对 `lo` 与 `wireguard`，这个标志从一开始就成立，因为它们根本没有链路可断。

`state` 这一列是第三层概念：它不是标志位，而是由标志位推算出来的 **RFC 2863 运行状态**（`IFLA_OPERSTATE`）。内核在设备标志位发生变化时，通过一个工作队列把组合翻译成状态值。七个取值的含义可以直接从内核代码与文档对上：

| `state` | 编号 | 谁造成的 | 看到它意味着什么 |
| :--- | :--- | :--- | :--- |
| `UNKNOWN` | 0 | 从未发生过 carrier 或 dormant 变化 | 驱动没实现运行状态上报，不代表故障 |
| `NOTPRESENT` | 1 | 保留值 | 当前内核不使用，设备通常直接消失 |
| `DOWN` | 2 | 管理员关了，或底层不可用 | 真正不可用，要看 `UP` 在不在 |
| `LOWERLAYERDOWN` | 3 | 自己挂着的那层是 down | 栈叠设备（如 VLAN）下层断了 |
| `TESTING` | 4 | 驱动自检或线缆测试 | 不能用于正常流量 |
| `DORMANT` | 5 | 链路通但等外部事件 | 典型是 802.1X 认证未完成 |
| `UP` | 6 | 链路通且无阻塞 | 可用 |

`UNKNOWN` 是误判高发区。它的官方定义是"驱动与用户态都没有设置过运行状态"，成因在代码里很清楚：设备分配时 `__LINK_STATE_NOCARRIER` 与 `__LINK_STATE_DORMANT` 都是清零的，等效于"链路正常"；只有驱动改变这两个标志位时，内核才会触发一次计算。`lo`、`wireguard` 这类设备从不改变它们，于是运行状态永远停在初始值 0，也就是 `UNKNOWN`。所以 `lo` 的 `<LOOPBACK,UP,LOWER_UP> state UNKNOWN` 是自洽的：管理上开了、链路在（因为没有链路可断）、但驱动没有上报运行状态。

反过来，`veth` 会显式设置 carrier，所以它有明确的运行状态。这解释了为什么同一台机器上 `lo` 是 `UNKNOWN`、容器 `eth0` 是 `UP`——差别不在好坏，而在驱动是否参与状态上报。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["ip link set dev X up<br/>IFF_UP 置位"] --> B{"驱动上报过<br/>carrier 变化吗"}
    B -->|"从未上报<br/>lo / wireguard / dummy"| C["LOWER_UP 成立<br/>state UNKNOWN"]
    B -->|"上报为 carrier on"| D{"是否有更下层设备<br/>且它 down"}
    D -->|"否"| E["LOWER_UP 成立<br/>state UP"]
    D -->|"是"| F["carrier off<br/>state LOWERLAYERDOWN"]
    B -->|"上报为 carrier off"| G["NO-CARRIER 出现<br/>state DOWN"]
    style C fill:#44475a,stroke:#f1fa8c
    style E fill:#44475a,stroke:#50fa7b
    style F fill:#44475a,stroke:#ff79c6
    style G fill:#44475a,stroke:#ff5555
```

实践判据可以压成三句话。看"管理员开没开"，认 `UP`；看"链路通没通"，认 `LOWER_UP`；看"能不能放流量"，认 `state` 是 `UP` 或 `UNKNOWN` 加 `LOWER_UP` 成立。三者结合起来才能得出可靠结论，任何单独一项都可能骗人。

顺带说明三个由此派生的操作。`ip link set dev X carrier on|off` 可以人为设置软设备的 carrier，这是测试上层逻辑的好工具，因为它在不改管理状态的前提下改变链路状态。`ip link set dev X state <某状态>` 可以直接覆盖运行状态，`ip link set dev X mode default|dormant` 改的是链路策略位。三个操作改的是三个不同的东西，改错一个会得到"看起来正常但不通"的现场。

### 5.2 mtu

`mtu` 是二层最大传输单元，含链路层头部。以太网默认 1500，这个数字决定了 IP 层单个报文能有多大：IPv4 可发载荷上限是 MTU 减去 IP 头（通常 20 字节），IPv6 的基础头是 40 字节，同样的 MTU 下载荷上限更小。

与 IP 分片的关系一句话带过：超过出口 MTU 的报文，IPv4 在允许分片时会分片，设了 DF 位则丢弃并回 ICMP 不可达；IPv6 路由器一律不分片，只回 ICMPv6 报文过大。这条路径上的细节在 [[Linux/网络协议栈与IO/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机]]。

隧道与聚合场景下 MTU 是头等大事：vxlan 要减掉 50 字节左右，wireguard 默认减到 1420，bond 与网桥的 MTU 还要与成员口保持一致。出现"ping 通但 ssh 卡住""小文件能传大文件传不动"这类现象，第一件事就是比对路径上每一跳的 MTU。

### 5.3 qlen

`qlen` 是出口队列长度（`IFLA_TXQLEN`），内核默认 1000。它不是"当前排队多少"，而是"最多能排多少"。真正的当前排队情况要看 `tc -s qdisc show dev X` 的 backlog、或 `ip -s link` 的 dropped。

按 1500 字节估算，一个队列满时能缓冲约 1.5 MB 数据，这是量级判断，实际值随队列实现与 skb 结构变化。这个数字解释了两件事：为什么大流量下 `qlen` 调大能吸收突发，以及为什么调大之后延迟会变差——缓冲越多，排在队尾的报文等得越久。队列的组织方式、无类与有类 qdisc 的取舍在 [[12 qdisc 与带宽控制——报文在出口排队的三种结构]]。

`noqueue` 的设备上这一列没有实际意义，改它不会有作用。这是一个不花钱就能避免的调优误区。

两个最常被随手调整的参数，代价方向正好相反：

| 参数 | 调大的代价 | 调小的代价 | 该不该动 |
| :--- | :--- | :--- | :--- |
| `mtu` | 只在本机生效，路径上任何一跳更小就会丢大包；隧道与封装的开销要重新算 | 每包载荷变小、头部占比上升，可能触发更多分片 | 只在确认端到端一致时改，且要连同对端一起改 |
| `qlen` | 排队时延上升，队尾报文等得久，缓冲膨胀后表现为"带宽够但慢" | 突发吸收能力下降，丢包提前出现在突发窗口 | 有明确突发画像再改，日常保持默认 |
| `promisc` | 收全量帧，软硬件开销都上升，安全面扩大 | 不适用（它是开关而非数值） | 只在网桥成员口与抓包场景保持开启 |

### 5.4 promisc

混杂模式（promiscuous mode）让设备接收所有经过它的帧，而不仅是发给自己的、广播的、以及它加入的组播组的。标志位是 `IFF_PROMISC`，`ip link` 里显示为尖括号内的 `PROMISC`。

什么时候必须开：抓包。一个不经过本机的报文（比如两个主机之间的流量从交换机镜像口过来）要能被抓包工具看到，就得让网卡收下它；网桥要把所有帧都收下来再查表转发，所以网桥会主动把成员口设为混杂；虚拟化与容器场景里，一些旁路与安全组件也依赖混杂收全量帧。

开了为什么危险，理由有三层。第一层是性能：网卡不再按 MAC 过滤，驱动要把所有帧都搬进内存再由软件筛，流量大时 CPU 与内存带宽的消耗会明显上升。第二层是数据面：混杂模式下的帧会进入本机协议栈，若上层开了转发或有嗅探程序，本不该看到的流量会在这里被处理。第三层是合规与安全：一台在生产网段上悄悄开着混杂模式的机器，等价于一个抓包点，安全审计里这属于必须解释清楚的状态。

因此看到 `PROMISC` 要做因果判断而不是直接清掉：它是被网桥自动设上的（正常）、还是被某人手工开的（需要问清楚）、还是容器运行时与安全组件设的（需要确认预期）。宿主机上接了网桥的物理网卡长期处于 `PROMISC` 是常态，而一台不跑容器的数据库服务器上出现 `PROMISC` 就值得追一下。

---

## 第 6 章 三个"看到设备名猜错了"的现场

### 6.1 docker0 与 cni0 不是容器的网卡

这两个名字最容易被理解反。`docker0` 是 dockerd 在宿主机上创建的默认网桥，`cni0` 是 kubelet 调用 CNI bridge 插件时创建的网桥，两者的角色完全一样：**宿主机侧的二层交换机**，容器的 `veth` 一端插在它上面。

所以「`docker0` 是某个容器的网卡」这个理解错在两层：它不是网卡是网桥；它不在容器里，在宿主机上。容器里对应的设备是 `eth0`，而 `eth0` 在宿主机上的另一半是某个 `veth*`。

这个误解会带来具体的排查错误：怀疑容器网络不通时去 `docker0` 上配 IP、去 `docker0` 上看路由、去 `docker0` 上抓包却抓不到容器之间的流量。正确的做法是按层次看：容器内的 `eth0` 看地址与路由，宿主机上的 `veth*` 看它与容器的对应关系，网桥上 `bridge fdb show` 看 MAC 学习，网桥的 IP 是容器访问外网时的网关地址。

还有一个形态差异值得记住：`docker0` 在没有容器时会显示 `NO-CARRIER` 与 `state DOWN`，因为它没有任何端口是通的；接上容器后变成 `UP`。所以用 `docker0` 的 `state` 判断"docker 有没有容器在跑"是可行的，但用它的 `UP` 判断"容器网络正常"就过头了。

### 6.2 veth 的两头怎么对上

容器里 `eth0` 的 `@ifN` 与宿主机上 `veth*` 的 `@ifN` 互相指向，`N` 就是对方的 `ifindex`。把两头对上只有几步：

```bash
# 宿主机侧：读关联设备的 ifindex，这是对端的身份
cat /sys/class/net/veth1a9c3d7/iflink
# 假设输出 3

# 宿主机侧：确认本端的编号与关联信息
ip -d link show dev veth1a9c3d7

# 容器侧：本端 eth0 的 ifindex 就是上一步读到的 3，@ifN 指向宿主机的 veth 编号
nsenter -t <容器PID> -n ip -o link show
```

`/sys/class/net/<dev>/iflink` 就是 `IFLA_LINK` 的值，对 `veth` 而言它就是对端的 `ifindex`。同一命名空间内的两头在 `ip link` 里还能直接看到名字（`veth0@veth1`），跨命名空间时对方没有可见的名字，于是显示成 `@ifN`。

`ethtool -S` 在 veth 上有一个特殊统计项 `peer_ifindex`，是同一份信息的另一种来源；物理网卡没有这一项，因此在物理网卡上查 `peer_ifindex` 会一无所获，这时候该用的是 `ip -d link` 与 `sysfs`。`ip -d link` 还会打印 `link-netnsid`，若该编号已被登记过命名空间名，会显示成 `link-netns <名字>`，这是判断"对端在哪"的最快线索。

反过来查也成立：已知容器的 `eth0` 的 `ifindex`，在宿主机上按编号找设备比对名字更可靠。这在容器频繁重建、`veth` 名字随机生成的机器上几乎是唯一可用的方法。

### 6.3 cali* 与 flannel* 的归属

`cali8e77f2c1a3d` 这类名字是 Calico 起的，`flannel.1` 是 flannel 起的。它们代表"某个 CNI 插件的实现细节"，不代表某种网络技术本身。

具体到这两个：`cali*` 通常是 veth 的宿主机侧端点（Calico 的 veth 命名习惯），它的 kind 就是 `veth`，与 Docker 的 `veth*` 没有本质区别，差别只在谁创建、命名规则如何。`flannel.1` 是 flannel 的 VXLAN 设备，kind 是 `vxlan`，宿主机上它的 MTU 通常比物理网卡小一截。

误判的代价在于排查方向。看到 `cali*` 以为"这是 Calico 的某种特殊网络"，去找 Calico 的隧道配置，而实际上它可能只是一根普通的 veth；看到 `flannel.1` 以为"这是 flannel 的网卡"，去上面找 IP，而它可能根本没有 IP（flannel 的转发靠路由与 FDB 配合）。

正确的判断方式是永远回到 kind：`ip -d link show` 看它是 `veth` 还是 `vxlan`，再根据 kind 决定用哪套判据。名字告诉你**谁创建的**，kind 告诉你**它是什么**。

### 6.4 现象到字段的判据表

把本篇能用上的判断压成一张现场表：

| 现象 | 先看什么 | 判据 | 下一步 |
| :--- | :--- | :--- | :--- |
| 网卡不通，怀疑坏了 | `ip link` 的 `UP` 与 `LOWER_UP` | 有 `UP` 无 `LOWER_UP` 是链路问题；`NO-CARRIER` 是物理层 | 查网线、对端端口、光模块 |
| 显示 `state UNKNOWN` | 同一行的标志位 | 有 `UP` 加 `LOWER_UP` 就正常 | 不用处理，若要精确判断看 `ip -s link` 计数 |
| 显示 `state DOWN` 但有 `UP` | `NO-CARRIER` 在不在 | 在则是链路断了 | 链路排查 |
| 容器网络不通 | 容器内 `ip link` | `eth0` 是否存在、是否 `UP`、`@ifN` 指向谁 | 进容器看地址与路由 |
| 找不到容器里的 `eth0` | `lsns -t net`、容器 PID | 是否在错误的命名空间里查 | `nsenter -t PID -n` |
| 宿主机有残留 `veth` | `/sys/class/net/<dev>/iflink` | 对端 `ifindex` 是否还存在 | 清理残留或重启容器 |
| 网卡莫名 `PROMISC` | `bridge link show` | 是否为网桥成员 | 是则正常，否则追查来源 |
| 大包不通小包通 | 沿途 `mtu` | 出口 MTU 与封装开销是否算对 | 调 MTU 或改 MSS |
| 出口丢包但链路空闲 | `qlen`、`tc -s qdisc` | backlog 是否长期接近上限 | 调整队列或限速策略 |
| 同一报文抓到两次 | 抓包设备 | 是否一外层一内层 | 区分隧道前后，不是重复包 |

---

## 第 7 章 边界、量级与反例

### 7.1 设备数量的上限在哪里

有三条硬约束与一条软约束，都值得按量级记住。

名字长度：15 字节可用（`IFNAMSIZ` 为 16，含结尾）。这不是建议，是内核数组大小，超了直接报名字无效。

`ifindex` 空间：31 位，约 21 亿，循环分配、跳过占用，用尽后回绕。这是量级判断：常规机器不可能碰到，但"创建-销毁"循环数百万次之后，编号会被复用，任何把 `ifindex` 当永久唯一键的设计都要考虑这一点。

命名空间内设备数：没有单一硬上限，受内存与编号空间约束。每块 `net_device` 是一个 KB 级别的对象，加上队列、统计、名字节点等，单设备开销通常在几 KB 到几十 KB 量级（具体随版本与队列数变化）。一台 1000 容器的宿主机就对应 1000 个以上的 `veth` 端与相应队列，这也是为什么大规模节点上 `ip link` 会明显变慢——它要 dump 全部设备。

软约束是工具链：很多脚本、监控与代理按 `ip link` 全量扫描做发现，设备上千之后扫描成本与锁竞争都会显现。这条约束常被忽略，直到某天 `ip link` 要跑好几秒才发现。

### 7.2 四条反例

第一条反例：看 `state UNKNOWN` 就以为网卡坏了。`lo` 永远是 `UNKNOWN`，很多 `wireguard` 与 `tun` 设备也是，它们**完全正常工作**。正确做法是看标志位组合：`UP` 与 `LOWER_UP` 都在、`ip -s link` 的计数在增长，就说明链路是通的。

第二条反例：以为 `veth` 是两张独立网卡。它们是一根管子的两个口，删一端另一端消失，链路状态互相决定，速率没有意义。把这当成两张独立网卡，就会做出"给宿主机侧的 veth 配 IP 让它通外网"这种无效操作——它没有出口。

第三条反例：在错误的命名空间里查设备。宿主机上 `ip link` 找不到容器里的 `eth0`，不是故障；`nsenter` 进去再查才是正解。反过来，在容器里查不到宿主机的 `eth0` 也一样正常。

第四条反例：以为 `macvlan` 必然让物理网卡进混杂模式。正常模式走的是单播过滤表（`dev_uc_add`），只有 `passthru` 才设混杂；看到物理网卡是 `PROMISC` 就去归因 macvlan，多半会找错方向，真正的来源可能是同机上某个网桥。

### 7.3 回到那个 ip link 的现场

现在再看第 1 章那份输出，每一行都可以读成一句话：`lo` 是命名空间自带的回环设备，MTU 65536、不排队、管理上开着、运行状态因为从不上报所以停在 `UNKNOWN`；`eth0` 是唯一接硬件的设备，`mq` 说明它有多个硬件发送队列，`UP` 加 `LOWER_UP` 说明管理开了且链路通了；`docker0` 是宿主机侧的网桥，没有成员口所以 `NO-CARRIER`，`noqueue` 是因为网桥自己的报文直接交给端口；`veth1a9c3d7@if3` 是一根管子的宿主机端，对端在编号为 3 的设备上，`link-netnsid 0` 说明对端不在本命名空间，那个 0 是它所在的命名空间在本机的登记编号，编号与实际命名空间的对应关系用 `ip netns list-id` 查。

这套读法可以推广到任何一台机器：先按名字归类，再用 `ip -d link show` 确认 kind，然后用标志位判断健康，最后用 `@X`、`iflink`、`link-netnsid` 理清拓扑。四步走完，一台陌生机器的网络结构就清楚了。

## 小结

本篇的落点有三个。netdev 抽象把"所有网络接口"收敛成 `struct net_device`，并把"发送一个报文"收敛成 **`ndo_start_xmit`**——十一类设备的差异全部压在这个函数的不同实现里，这是理解本列其余所有内容的骨架。设备类型要分两层看：链路层地址类型（`ARPHRD`，决定 `link/ether` 与 `link/none`）与设备实现类型（kind，决定 `ip -d` 细节行的第一个词），混用两层会把 `veth`、`vlan`、`tun`、`wireguard` 读成同一类。状态要分三层看：**`UP` 是管理意图**、**`LOWER_UP` 是链路信号**、`state` 是推算出的运行状态，`UNKNOWN` 通常只是"驱动没上报过"而不是故障。三者结合，再叠上 netns 归属与 `ifindex` 这条身份线，陌生设备名就不再是噪声。

---

## 参考资料

1. Linux 内核文档：`Documentation/networking/operstates.rst`（`UP`、`LOWER_UP`、七种运行状态的权威定义）
2. Linux 内核文档：`Documentation/networking/ipvlan.rst`（ipvlan 的 L2/L3/L3S 模式与 macvlan 的取舍理由）
3. Linux 内核文档：`Documentation/networking/tuntap.rst`（tun/tap 的字符设备模型与生命周期）
4. 内核源码：`include/linux/netdevice.h`（`struct net_device` 与 `struct net_device_ops`，`ndo_start_xmit` 的定义处）
5. 内核源码：`net/core/dev.c`（`ndo_start_xmit` 调用链、`__dev_change_net_namespace()`、`dev_index_reserve()` 的 31 位循环分配）
6. 内核源码：`net/core/link_watch.c`（标志位到 `IFLA_OPERSTATE` 的翻译逻辑）
7. 内核源码：`drivers/net/loopback.c`、`drivers/net/veth.c`、`drivers/net/dummy.c`、`drivers/net/tun.c`（各类设备的最小实现）
8. 内核源码：`drivers/net/wireguard/device.c` 与 `socket.c`（无下联设备、默认 MTU 1420 的来源）
9. 内核源码：`net/bridge/br_device.c`、`br_if.c`（网桥默认关闭 STP、成员口设为混杂）
10. 内核源码：`drivers/net/macvlan.c`、`drivers/net/ipvlan/`（接收钩子、单播过滤与 MAC 共享）
11. man-pages：`ip-link(8)`、`ip-netns(8)`、`bridge(8)`、`lsns(8)`（命令语法与参数，以机器上的版本为准）
12. iproute2 源码：`ip/ipaddress.c`、`ip/iplink.c`（`ip link` 每一列与 `-d` 细节行的打印逻辑）

---

> [!note] 思考题
> 1. `ndo_start_xmit` 统一了发送动作，却没有统一"发送失败"的语义。`NETDEV_TX_BUSY`、`NETDEV_TX_OK` 与队列停止（`netif_stop_queue`）三者在 veth 与物理网卡上的表现会有什么差别？
> 2. 如果 `ifindex` 在设备销毁后可以被复用，那么"按 `ifindex` 采集指标"和"按名字采集指标"哪个更容易在容器频繁重建的环境里产生错误的历史拼接？
> 3. `lo` 的 `state` 是 `UNKNOWN` 而不是 `UP`，若某些监控把 `state != UP` 视为异常，应该改监控还是改内核行为？两种选择各自的代价是什么？
> 4. 一台机器上有 2000 个 `veth`，`ip link` 变得很慢。这个开销发生在内核 dump 阶段还是用户的输出阶段，能否用 `ip -o link` 或只看 `type veth` 来缓解？
> 5. 把 `eth0` 移进另一个命名空间后，原先基于 `eth0` 的邻居表项与路由会怎样？这解释了为什么生产上更倾向用 veth 而不是搬物理网卡。