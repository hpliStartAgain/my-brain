---
title: "02 二层转发与网桥——MAC 表、泛洪与 STP"
date: 2026-12-21
tags: [Linux, 网络, 内核, 故障排查]
keywords: [bridge, FDB, MAC 表, 泛洪, STP, RSTP, br_handle_frame, br_forward, should_deliver, hairpin, ageing_time, fdb_max_learned, br_netfilter, mcast_snooping, vlan_filtering]
aliases: [Linux 网桥, 二层转发与网桥, MAC 表与 STP, Linux bridge]
---

# 02 二层转发与网桥——MAC 表、泛洪与 STP

**摘要：**

在上一篇文章中，我为你详细讲解了 `struct net_device` 如何把物理网卡、`veth`、`tun`、`vlan` 与 `bridge` 统一成同一种设备抽象，也看到了 `ndo_start_xmit` 是发送路径的最后一站，但网桥内部究竟怎样决定一帧的去留，我们还没有正面打开。今天这篇文章就从一块叫 `br0` 的设备说起，先把 IEEE 802.1D 定义的学习型网桥还原成三个动作——学习源 MAC、按目的 MAC 转发、查不到就泛洪，再沿着 `br_handle_frame` 与 `br_forward` 的判定顺序走完整条接收管线，把入向过滤、源地址学习、目的类型分流、出向 `should_deliver` 五条件以及「同端口命中就丢弃」这条常被讲错的分支逐条对齐源码。随后我们拆开 FDB 的键、标志位、迁移、粘性与老化机制，解释 `ageing_time` 设为 0 为什么等于关掉学习，并把 `bridge fdb show` 的输出按归属、状态词与标志拆开读。最后我们回到 STP 默认关闭这个事实，看端口从阻塞到转发要经过哪几段等待、三个定时器的单位与取值范围是什么，再把 `vlan_filtering`、`mcast_snooping` 与 `br_netfilter` 这三组挂在网桥上的开关讲清楚，并给出一条从端口状态、FDB、VLAN 到防火墙与性能的排障顺序。读完之后，你应当能够回答两个问题：一座 Linux 网桥在每一帧上究竟做了哪几步判断，以及「网桥起来了却不通」到底该先查什么。

## 从一块叫 br0 的设备说起：网桥在 netdev 里的两个身份

在上一篇文章 [[Linux/网络转发与虚拟网络/01 网络设备全景——netdev 抽象与你会遇到的设备类型|网络设备全景]] 中，我们已经知道内核用同一个 `struct net_device` 表示所有网络设备，而差异被压进各自的 `netdev_ops` 与接收钩子里；今天我们就沿着这套设备模型再往下走一层，看看当一块设备被创建成 `bridge` 时，它到底接管了哪些帧、又用什么状态做决定。

先看一条最常用的创建与挂载命令，它把网桥的两个身份直接摊在了 `ip -d link show` 的输出里。

```bash
$ sudo ip link add name br0 type bridge
$ sudo ip link set dev eth0 master br0
$ ip -d link show dev br0
3: br0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000
    link/ether 02:42:5f:11:00:02 brd ff:ff:ff:ff:ff:ff
    bridge forward_delay 1500 hello_time 200 max_age 2000 ageing_time 30000
           stp_state 0 priority 32768 vlan_filtering 0 mcast_snooping 1
```

这段输出里，`br0` 首先是一块普通的 `net_device`，有 MAC、有 MTU、有 `qdisc noqueue`，可以配 IP、进路由表、被 `tcpdump` 挂住；同时它又是 `eth0` 的 `master`，也就是网桥的成员口所依附的那台软交换机，而 `bridge` 那一行打印的正是 `struct net_bridge` 里与转发、生成树和 VLAN 有关的参数。

没有网桥之前，一台主机要把两块网卡、几个虚机网卡或者一堆容器接进同一个二层广播域，只能把每块设备配成同一个子网再打开三层转发，而三层转发要求每个网段有一个路由口，还会把同一网段内的通信强行抬到 IP 层；学习型网桥要解决的恰好是这个相反的问题：**它把多块二层网卡拼成一个广播域，让主机完全察觉不到自己连接的是一个软件交换机。**

这种「接上去就能用」的能力在标准里叫透明网桥，最早由 IEEE 802.1D 定义，而 802.1D 已经在 2022 年被撤销、功能并入了 802.1Q 系列，不过协议文本的归属变化并没有改变实现：Linux 网桥到今天仍然只做三件事，学到源 MAC 就记下来，知道目的 MAC 在哪个口就转发过去，不知道就往除入端口以外的所有口泛洪一份。

把这三个动作拆成数据结构，网桥内部至少需要三样东西：一张记录「MAC 在哪个端口后面」的单播转发表 FDB，一张为组播准备的组播转发表 MDB，以及每个端口当前的生成树状态；此外它还要维护每个端口上的 VLAN 表、组播侦听状态与若干泛洪开关，这些状态全部挂在一座网桥实例的 `struct net_bridge` 与每个成员口的 `struct net_bridge_port` 上。

从设备模型的角度看，网桥有两个完全不同的收发入口，理解这两个入口是后面所有判定的前提。

从成员口进来的帧走的是端口设备上的 `rx_handler`，网桥在把端口挂上来时注册了 `br_handle_frame`，从此 `eth0` 收到的每一帧都要先交给网桥判断去留；而本机自己从 `br0` 发出去的帧走的是 `br0` 的 `ndo_start_xmit`，也就是 `br_dev_xmit`，它拿目的 MAC 查同一张 FDB，再走同一套出向判定。

两条路径共用一张表和一套判定，这就是「网桥是一台交换机」在代码层面的依据；**网桥并没有在协议栈之外另造一套转发逻辑，它只是把二层判决从端口收包的钩子里接管了过来。**

这里有两个容易被忽略的细节，它们解释了很多现场现象，第一个是混杂模式。

端口被挂到网桥上时，内核会调用 `dev_set_promiscuity` 把该端口的混杂计数加一，同时把网桥设备自己设为接收全组播，因为网桥要先收下所有经过端口的帧再按 FDB 决定去留，如果网卡只接收目的 MAC 等于自己的帧，它根本没有机会替别的端口转发；所以你在宿主机上看到接进网桥的物理网卡带着 `PROMISC` 是正常形态，只有在一个不该跑网桥的设备上看到它才值得追问。

第二个细节是队列位置，网桥设备本身带 `IFF_NO_QUEUE` 标志，`ip link show br0` 里因此显示 `qdisc noqueue`，排队并不发生在网桥上，而是发生在它送出去的那块出端口设备上。

```bash
$ tc qdisc show dev br0
qdisc noqueue 0: root refcnt 2
$ tc qdisc show dev eth0
qdisc mq 0: root refcnt 2
```

上面这段输出说明，给网桥限速或者调队列参数通常不会生效，真正需要配置 qdisc 的地方是成员口；这也解释了一个常见现象：网桥上的丢包统计往往很小，而成员口的 `tx_dropped` 或者 qdisc 的 `drops` 在涨，因为拥塞与丢弃发生在出端口那一层。

还有一个由抓包点位置带来的困惑值得提前说清：AF_PACKET 的抓包点位于 `rx_handler` 之前，帧先被 packet socket 抄一份，然后才交给网桥判断，而被转发的帧此后直接通过出端口发送，根本不会再经过 `br0` 这块设备的接收路径。

所以在成员口上抓包能看到全部桥接流量，在 `br0` 上抓包只看到送进主机协议栈的那部分，也就是目的 MAC 是 `br0` 自己、广播或者组播的帧；「在桥上抓包就能看到一切」这句话是错的，具体要看抓包点，[[Linux/网络转发与虚拟网络/13 抓包与故障定位——抓不到包说明什么|抓包与故障定位]] 会把抓包点分成物理口、网桥与协议栈三层来比较。

再看一眼统计口径，`ip -s link show br0` 的接收计数只统计真正上送给本机协议栈的帧，转发给其他端口的帧会记在出端口的发送计数里，而不会出现在 `br0` 的接收计数中；排查「网桥到底有没有收到」时，把成员口的 `rx_packets` 与网桥 FDB 放在一起看，比只看 `br0` 的一行统计可靠得多。

把接收路径、上送路径与转发路径画在一起，就得到下面这张数据流图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    W["外部链路或 veth 对端"] --> P["成员口 eth0<br/>rx_handler = br_handle_frame"]
    P --> CAP1["物理口抓包点<br/>AF_PACKET 先抄一份"]
    CAP1 --> BR["bridge 判定<br/>FDB / MDB / 端口状态"]
    BR -->|"转发"| E["出端口队列<br/>tc qdisc 与驱动"]
    E --> W2["另一条链路或 veth 对端"]
    BR -->|"上送本机"| UP["br_pass_frame_up<br/>skb->dev 改为 br0"]
    UP --> CAP2["br0 抓包点"]
    UP --> STACK["协议栈与 netfilter"]
    BR -.->|"本机发送"| TX["br0 ndo_start_xmit<br/>br_dev_xmit"]
    TX --> BR

    classDef port fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef core fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef stack fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class P,E,CAP1,CAP2 port
    class BR,UP,TX core
    class STACK stack
```

如上图所示，一帧从成员口进来之后只可能在三条路里选一条，转发给另一个端口、上送给本机协议栈、或者被丢弃；而被转发的帧不会经过 `br0` 的接收路径，这也是两个抓包点看到的内容不同的根本原因。

需要明确的是，网桥只负责二层转发，它既不认识 IP 地址，也不做路由；如果你需要按流表匹配、隧道封装或者集中控制器编排，那是 Open vSwitch 这类可编程交换机的领域，而不是 `bridge` 模块的职责，本篇只讨论 Linux 通用网桥。

那么，一帧真正进入 `br_handle_frame` 之后，内核按什么顺序检查端口、VLAN、源 MAC 与目的 MAC 呢？接下来我们就沿着源码把这条管线完整走一遍。

## 一帧进来之后：三道判定与一张转发表

先从最外层的入口函数看起，`br_handle_frame` 在把帧交给 `br_handle_frame_finish` 之前，会先做几项与转发无关但经常导致静默丢包的检查。

第一项检查是源 MAC 是否合法，内核用 `is_valid_ether_addr` 判断源地址是不是全零、组播或者广播地址，不合法时直接以 `MAC_INVALID_SOURCE` 丢弃；第二项检查是链路本地目的地址，`01:80:C2:00:00:00` 这类保留组播地址会先走一条单独的分支，而不是像普通帧那样查 FDB。

这条保留地址分支值得展开，因为它是判断 STP 开关状态的一条直接证据：当网桥关闭 STP 时，目的地址为 `01:80:C2:00:00:00` 的 BPDU 会被当普通帧转发出去，内核注释写的是「If STP is turned off, then must forward to keep loop detection」，也就是保留环路探测能力；当 STP 打开后，这类帧改由本机处理，不再转发，除非端口上显式配置了 `group_fwd_mask` 把某一类保留地址放行。

接下来是端口状态检查，网桥只允许处于 `forwarding` 或 `learning` 状态的端口继续处理数据帧，其余 `disabled`、`listening`、`blocking` 三个状态一律丢弃，丢弃原因记为 `BRIDGE_INGRESS_STP_STATE`；如果启用了按 VLAN 的生成树，状态会改用该 VLAN 对应的 MST 状态来判断，所以同一个端口在不同 VLAN 里可能呈现出不同的阻塞状态。

通过了端口状态，第三道闸是 VLAN 入向过滤，函数是 `br_allowed_ingress`；当 `vlan_filtering` 为 0 时这道闸恒等于放行，内核只是把 `vlan_filtered` 标记置为假，后续出口也不再检查 VLAN，而当过滤打开时，帧的标签或者端口 PVID 必须落在该端口的 VLAN 成员表里，否则直接丢帧。

这一顺序有一个直接后果：端口状态不对时，帧在 VLAN 过滤之前就没了，而 VLAN 不通过时，帧又到不了学习那一步；**网桥的入向检查是一条拒绝优先的串联管线，前一闸不通过，后面的状态根本不会留下痕迹。**

四道入向检查全部通过之后，内核才做那件看起来与「转发」无关的事：用源 MAC 更新 FDB。

```c
/* net/bridge/br_input.c，br_handle_frame_finish() 节选简化 */
/* insert into forwarding database after filtering to avoid spoofing */
if (test_bit(BR_LEARNING_BIT, &p->flags))
    br_fdb_update(br, p, vlan, eth_hdr(skb)->h_source, 0);

if (state == BR_STATE_LEARNING) {
    reason = SKB_DROP_REASON_BRIDGE_INGRESS_STP_STATE;
    goto drop;
}
```

上面这段代码里有两个关键位置：学习发生在 VLAN 与端口过滤之后，所以被丢弃的帧不会污染 MAC 表，这正是注释里说的「avoid spoofing」；而学习发生在 `learning` 状态的数据帧丢弃之前，所以学习状态的定义就是「先学但不转发」，而不是「什么都不做」。

另外，较早的内核还在学习之前检查端口是否被锁定，锁定端口上源 MAC 查不到对应条目时只会在开启 MAB 的情况下学一条锁定条目然后丢帧，这是 802.1X 场景下「认证前只放行 EAPOL」的实现基础；普通网桥不会打开这个标志，但你在看源码或排 802.1X 问题时要知道这条分支的存在。

源地址学完之后，帧进入目的类型分流，这是一个按目的 MAC 展开的三岔口：广播、组播、单播。

广播帧的判定最简单，目的地址全为 `ff:ff:ff:ff:ff:ff` 的帧被标记为 `BR_PKT_BROADCAST`，内核把 `local_rcv` 置为真，既泛洪到除入端口以外的所有成员口，也上送一份给本机协议栈；所以你在 `br0` 上能抓到 ARP 广播，这不是配置错误，而是网桥按标准把广播送给本机的结果。

组播帧要复杂一些，内核先把帧交给 `br_multicast_rcv` 处理 IGMP/MLD 报告并查询 MDB，只有在 MDB 命中并且该组播域里存在有效 querier 时，才会按 MDB 的端口列表做定向泛洪。

这里「存在 querier」是一个不显眼但会咬人的条件，源码里用 `br_multicast_querier_exists` 判断，如果网段里没有任何设备承担 IGMP querier，而网桥自己也没有开启 querier，MDB 里即便有记录也不会被采信，组播就会退回全端口泛洪；排查组播问题时，`bridge -d mdb show` 里有没有 router 端口标记，往往比 MDB 里有没有组记录更能说明问题。

单播帧查 FDB，键是目的 MAC 加 VID（VLAN 过滤关闭时 VID 为 0），查到的结果有三种：命中 `BR_FDB_LOCAL` 条目，说明目的地址就是网桥自己，走 `br_pass_frame_up` 上送；命中某个端口条目，走 `br_forward` 尝试从那个端口发出去；完全没有命中，就走 `br_flood` 泛洪。

LOCAL 条目是网桥自己的 MAC 在 FDB 里的投影，`br0` 配了 IP 之后，它的地址会以一条带 `BR_FDB_LOCAL` 标志的记录存在，指向的「出端口」是网桥设备自身，这类条目不会老化，也解释了为什么主机能通过桥接收发给 `br0` 的帧。

```c
/* 简化示意：br_pass_frame_up 如何把帧交给本机协议栈 */
skb->dev = brdev;                    /* 把入方向设备改成 br0 */
if (!br_allowed_egress(vg, skb))     /* 过滤打开时要查网桥自身的 VLAN 表 */
    return NET_RX_DROP;
skb = br_handle_vlan(br, NULL, vg, NULL, skb); /* 按出口规则决定带不带标签 */
return NF_HOOK(NFPROTO_BRIDGE, NF_BR_LOCAL_IN, ..., br_netif_receive_skb);
```

这段简化代码里有两点值得记住：一是上送本机之前依然要过一次出口 VLAN 检查与 `br_handle_vlan`，所以开启 `vlan_filtering` 后，网桥自己的 VLAN 表里没有配置对应 VID 时，发往 `br0` 的帧也会被丢掉；二是上送路径走的是 `NF_BR_LOCAL_IN` 而不是 IP 层的 `LOCAL_IN`，桥接 netfilter 的钩子点与 IP 层是两套。

最后是真正发出去之前的决策三，函数是 `should_deliver`，它把五个条件串成一个与表达式。

```c
/* net/bridge/br_forward.c，简化节选 */
static bool should_deliver(const struct br_fwd_dst *fwd,
                           const struct sk_buff *skb)
{
    return (hairpin || skb->dev != p->dev) &&
           (mst_enabled || p->state == BR_STATE_FORWARDING) &&
           should_deliver_vlan(fwd, skb) &&
           nbp_switchdev_allowed_egress(p, skb) &&
           !br_skb_isolated(p, skb);
}
```

这五个条件依次是：出端口不能是入端口，除非该端口打开了 `hairpin` 模式；出端口必须处于 forwarding 状态，除非启用了 MST 并按 VLAN 状态判断；出向 VLAN 必须允许该帧通过；switchdev 的硬件转发域必须允许，普通软件网桥恒为真；端口不能处于隔离模式，或者帧的入端口与出端口不在同一个隔离域里。

这五个条件解释了绝大多数「FDB 里明明有条目却不转发」的现场，条目指向的端口可能已经被 STP 阻塞，可能 VLAN 出口没有放行，也可能帧本来就从那个端口进来。

最后一种情况最容易被讲错，很多资料把网桥的第二个决策写成「没命中，或者命中但出端口就是入端口，就泛洪」，但后半句在 Linux 上不成立。

当目的 MAC 的 FDB 条目正好指向入端口时，`br_forward` 依然会调用 `should_deliver`，而 `skb->dev != p->dev` 这个条件为假，于是 `br_forward` 走 `kfree_skb` 把帧丢掉；**同端口命中是丢弃，不是泛洪**，因为目的地址就在入端口那一侧，把帧原路送回去只会在同一个交换域里制造重复帧。

想改变这个行为只有一个口子，就是打开端口的 `hairpin` 模式，也叫反射中继，此时入端口被算作潜在出端口，帧可以从原路返回；这个模式是给 VEPA 与无线场景准备的，命令是 `bridge link set dev eth0 hairpin on`，它不是用来把「应该丢弃」改成「应该泛洪」的开关。

泛洪本身也不是简单地把帧复制到所有端口，内核会遍历除入端口以外的每个成员口，再对每个端口调用一次 `should_deliver`，并且除最后一个目标之外其余端口都要 `skb_clone` 一份副本。

泛洪时还有三类独立的端口开关在起作用，`flood` 控制未知单播是否朝该端口泛洪，`mcast_flood` 控制未命中 MDB 的组播是否朝该端口泛洪，`bcast_flood` 控制广播是否朝该端口泛洪；此外开启代理 ARP 的端口不参与泛洪，开启 `isolated` 的端口之间也不能互转，这就是为什么会出现「某些帧永远到不了某个端口」。

把上面的顺序压缩成一张判定图，三道闸与目的类型分流的关系就一目了然了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["端口收到以太帧"] --> B{"源 MAC 合法?"}
    B -->|"否"| X1["丢弃 MAC_INVALID_SOURCE"]
    B -->|"是"| C{"端口状态 forwarding/learning?"}
    C -->|"否"| X2["丢弃 BRIDGE_INGRESS_STP_STATE"]
    C -->|"是"| D{"VLAN 入向过滤通过?"}
    D -->|"否"| X3["丢弃"]
    D -->|"是"| E["学习源 MAC"]
    E --> F{"目的 MAC 类型"}
    F -->|"广播"| G["泛洪 + 上送本机"]
    F -->|"组播"| H{"MDB 命中且有 querier?"}
    H -->|"是"| I["按 MDB 定向泛洪"]
    H -->|"否"| G
    F -->|"单播"| J{"查 FDB"}
    J -->|"未命中"| G
    J -->|"LOCAL"| K["上送本机 br_pass_frame_up"]
    J -->|"端口"| L{"should_deliver 五条件"}
    L -->|"是"| M["出端口发送"]
    L -->|"否"| X4["丢弃，同端口命中即此分支"]
    G --> N["逐端口 clone 并检查 should_deliver"]

    classDef drop fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef key fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class X1,X2,X3,X4 drop
    class M,N ok
    class E,J,L key
```

如上图所示，一帧最终只有「发送」「上送」「丢弃」三种归宿，但丢弃的原因分散在四个不同的判定点上，定位时如果不能判断它停在哪一闸，就只能凭经验猜；源码里的丢弃原因枚举与 tracepoint 正是为了把这几条分支区分开。

需要补充的是，`learning` 状态在这张图里会先经过学习、再在后面的状态检查中被丢掉，所以你会在学习状态看到 FDB 条目在增长但数据帧不通，这不是图里漏画了分支，而是学习与转发的判定本来就不在同一个位置。

讲到这里，转发决策的主干已经清楚了，接下来要问的是：FDB 里的条目究竟是谁写进去的、什么时候会被删掉，以及它为什么会在虚机热迁移或者容器重建时剧烈抖动。

## FDB 怎么学、怎么老：源 MAC 学习与目的 MAC 转发

理解 FDB 的第一句话只有八个字：**学的是源，转的是目的。**

帧从端口 A 进来、源 MAC 是 M，内核就记下「M 在 A 后面」；等别的端口有帧要发给 M，内核查的却是目的 MAC，两者在方向上没有任何关系。

把这两个方向分开之后，很多伪问题会自动消失：对端能学到你的 MAC，只说明你的帧到过它，不说明回程有路；反过来，你查不到对端的 MAC，也不一定是对端没发过包，可能是它的帧在 VLAN 过滤或端口状态那一闸被丢了，根本没走到学习那一步。

FDB 的键与条目结构可以直接对照源码，键里除了 MAC 还带着 VLAN ID，这一点决定了它在 VLAN 感知网桥里的行为。

```c
/* net/bridge/br_private.h，节选简化 */
struct net_bridge_fdb_key {
    unsigned char addr[ETH_ALEN];   /* 6 字节 MAC */
    u16 vlan_id;                    /* VLAN 过滤打开时的 VID，关闭时为 0 */
};

struct net_bridge_fdb_entry {
    struct net_bridge_fdb_key key;
    struct net_bridge_port *dst;    /* 新内核用 br_fdb_dst 封装端口与 VLAN */
    unsigned long updated;          /* 最近一次刷新时间，jiffies */
    unsigned long used;             /* 最近一次被查到作为目的的时间 */
    unsigned long flags;            /* BR_FDB_* 标志位 */
    struct rhash_head rhnode;
};
```

FDB 的底层结构是一个会自动收缩的哈希表，内核用 `rhashtable` 实现，没有固定容量上限，条目数量受内存与哈希性能约束；由于键里带着 `vlan_id`，同一个 MAC 在不同 VLAN 里可以各有一条独立记录、指向不同端口，这正是 VLAN 感知网桥能在同一座桥上隔离多个广播域的前提。

条目的标志位决定了它的生命周期与迁移规则，常见的有 `BR_FDB_LOCAL`（本地地址，属于网桥或端口自己）、`BR_FDB_STATIC`（静态条目，不老化）、`BR_FDB_STICKY`（粘滞条目，拒绝迁移）、`BR_FDB_ADDED_BY_USER`（用户通过 netlink 添加）、`BR_FDB_ADDED_BY_EXT_LEARN`（外部控制器或硬件学习）、`BR_FDB_OFFLOADED`（已下发硬件）与 `BR_FDB_DYNAMIC_LEARNED`（动态学习条目，计入学习上限）。

学习路径在 `br_fdb_update` 里，它先按「MAC + VID」查表，查不到就调用 `fdb_create` 新建条目并把 `updated` 设为当前时间，查到了就刷新 `updated`，如果源端口变了还要决定是否把条目的出端口改到新端口。

这里有一个先决条件，`br_fdb_update` 一进函数就判断 `hold_time(br) == 0`，为真则直接返回，后面的查表与新建都不会发生，所以老化时间设成 0 的实际效果是「不学习」，而不是「条目永不老化」。

```c
/* net/bridge/br_fdb.c，br_fdb_update() 开头 */
/* some users want to always flood. */
if (hold_time(br) == 0)
    return;
```

这段代码里那句注释已经把设计意图说透了：把 `ageing_time` 设为 0 是一种「永远泛洪」的配置，在软件网桥上它意味着所有单播都变成未知单播、全部泛洪，而不是很多人以为的「把 MAC 表钉死不清」；想让条目固定下来，应该用静态条目而不是把老化时间清零。

同一 MAC 从另一个端口出现时，默认行为是迁移，也就是直接把条目的出端口改到新端口；虚机热迁移、容器重建、Kubernetes 里 Pod 换了节点，都会让同一个 MAC 在两处短暂同时出现，网桥就会在两端之间来回改条目，泛洪随之增加，两端都可能丢包。

如果希望条目钉死在一个端口，可以给它加 `sticky` 标志，带了这个标志的条目不会因为别处出现同源 MAC 而被改走出端口；它常用于安全场景，防止有人伪造 MAC 抢占流量，代价是被迁移方永远学不到正确位置，只能靠人工或控制器清理条目。

第三种情况是学到网桥自己的地址，`__fdb_update` 遇到带 `BR_FDB_LOCAL` 的条目不会覆盖它，而是直接返回并打印一条限速告警，内容大致是 `received packet on ethX with own address as source address`；这条日志几乎是环路的同义词，也可能是两台机器的 MAC 被配成了同一个。

除了条目状态，学习本身还有两个守卫，第一个是端口的 `learning` 开关。

端口的 `learning` 关掉之后，该端口收进来的帧不再触发 `br_fdb_update`，效果是「凡是学自这个端口的地址永远查不到条目，发往它们的帧永远泛洪」，排查时用 `bridge link show` 能看到端口的 flood 与 learning 标志。

第二个守卫是学习上限 `fdb_max_learned`，值为 0 表示不限制，达到上限后新的动态条目建不起来，帧照旧泛洪，表现为 MAC 表不再增长而泛洪量明显上升；这个上限只统计动态学习条目，用户手工添加的条目与静态条目不计入其中。

这里要顺带澄清一个流传很广的错话：「把 `hash_max` 调大能把 MAC 表容量做大」。

`hash_max` 限制的是组播 MDB 哈希表的桶数，与单播 FDB 无关，单播学习量要用 `fdb_max_learned` 控制；把这两个参数混在一起，会导致你既没有解决单播泛洪，又白白占用了组播表的空间。

再看老化，内核用一个延迟工作队列周期性地扫描 FDB，把「最后更新时间加保留时长」已经过期的条目删掉。

保留时长取的是 `hold_time`，它的定义是「拓扑变化中就用 `forward_delay`，否则用 `ageing_time`」，默认 `ageing_time` 为 300 秒、`forward_delay` 为 15 秒，所以在 STP 检测到拓扑变化时，表会以 15 秒的节奏快速老化，短时间内把旧位置清掉，这也是收敛期泛洪增多的原因之一。

```c
/* net/bridge/br_fdb.c，节选简化 */
static inline unsigned long hold_time(const struct net_bridge *br)
{
    return br->topology_change ? br->forward_delay : br->ageing_time;
}

static inline int has_expired(const struct net_bridge *br,
                              const struct net_bridge_fdb_entry *fdb)
{
    return !test_bit(BR_FDB_STATIC, &fdb->flags) &&
           !test_bit(BR_FDB_ADDED_BY_EXT_LEARN, &fdb->flags) &&
           time_before_eq(READ_ONCE(fdb->updated) + hold_time(br), jiffies);
}
```

上面这段代码说明了两件事：静态条目与外部学习条目不会过期，动态条目一旦超过 `hold_time` 就满足过期条件；而 `bridge fdb show` 里看到的 `stale` 状态并不需要另一次写操作去改标志，它只是 `fdb_to_nud` 在导出时调用 `has_expired` 算出来的显示结果，真正删除要等后台回收任务扫到它。

回收任务 `br_fdb_cleanup` 用 RCU 遍历条目，过期条目在哈希锁保护下删除并通过 `kfree_rcu` 延迟释放，这样转发路径上的读操作不需要停顿；所以从「条目过期」到「条目消失」之间存在一个最长受扫描间隔影响的窗口，你连续两次 `bridge fdb show` 看到同一条目仍在，不代表它没有过期。

调整老化时间是一个典型的取舍，两端的代价都很具体。

把 `ageing_time` 调大，表会更大、内存与查找压力上升，拓扑变化后旧条目存活更久，流量被送到错误端口的时间窗口变长；把 `ageing_time` 调小，空闲主机稍久不发包就要重新泛洪，泛洪量上升，同时条目抖动会让调试更难复现。

那为什么默认正好是 300 秒，而不是 30 秒或者 3000 秒呢？

这个数字来自早期以太网桥接的经验值，它要同时满足两个条件：比主机的活跃间隔长得多，避免正常通信的主机被反复清掉；又要在拓扑变化后的合理时间内清空旧位置；当 STP 检测到拓扑变化时，内核会改用 15 秒的 `forward_delay` 加速老化，所以 300 秒只在稳定拓扑下生效。

接下来看手工条目，`bridge fdb add` 接受的状态词与 `show` 打印出来的状态词并不是一一对应的，这一点最容易误读。

`static` 表示手工静态条目，不老化，内核还会把该 MAC 加进所有端口的单播地址表里，让硬件也认这个地址；它适合「固定设备接固定口」的场景，也适合在端口频繁抖动、学不到地址时先把转发路径钉住。

`local` 也可以写作 `permanent`，表示这条记录属于设备自己，它是一个「本地地址」而不是转发目标；当目标设备写的是网桥自己时，内核只接受这种状态，源码里对「没有源端口却不用 `NUD_PERMANENT`」的情况直接返回 `-EINVAL`，所以「给 `br0` 加一条指向某个端口的静态条目」这件事本身就不成立。

`dynamic` 表示手工加一条会老化的条目，转发行为与学到的条目一样，区别在于它带着「用户添加」标志，不计入动态学习条目的计数，也就不占 `fdb_max_learned` 的额度；它照样会老化、也照样会因为别处学到同一个 MAC 而被改走出端口，附加的 `norefresh` 选项让重复添加不再刷新时间戳，适合希望条目到点就过期、不要被反复续期的场景。

至于 `blackhole`，它不是 `bridge fdb` 的子命令，桥接 FDB 的内核标志里根本没有黑洞这一项，iproute2 的 `bridge fdb` 语法里也没有这个词；想「让某个 MAC 的流量直接丢掉」，实际可用的办法在别的层，比如在 nftables 里按目的 MAC 丢弃、在 tc 的 ingress 钩子上丢弃，或者把该 MAC 的静态条目指向一个已经 down 掉的端口，而最后这种做法的行为依赖端口状态，不推荐在生产里使用。

`ip neigh` 里确实有 `blackhole` 这个状态词，但那是三层邻居表，与二层 FDB 不是一回事，把两者混在一起正是这段话被传错的根源。

读懂 `bridge fdb show` 的输出，关键是把三类信息拆开：归属、状态词与标志位。

```bash
$ bridge fdb show br br0
02:42:5f:11:00:02 dev br0 master br0 permanent
8a:6f:11:22:33:44 dev veth1a9c3d7 master br0
8a:6f:11:22:33:55 dev veth7b2e4f01 master br0
aa:bb:cc:dd:ee:ff dev eth0 master br0 static
```

第一行是网桥自己的本地地址，状态词是 `permanent`；中间两行是动态学习条目，后面不带状态词，这是动态条目的正常表现，**`show` 的输出里不会出现 `dynamic` 这个词**；最后一行是手工静态条目，状态词是 `static`。

归属上看 `dev` 与 `master`，`dev` 是这条记录挂在哪块设备上，对 master 条目就是出端口，`master br0` 说明它属于 `br0` 的转发数据库；`self` 结尾的记录属于设备自己的地址过滤表，比如端口加入的组播组、下发的单播地址，它们不是转发条目，所以看到一堆 `self permanent` 不必紧张，那通常是每块设备自己的 MAC 与组播地址。

`stale` 表示条目已经过期但还没有被回收，是瞬态现象；加上 `-s` 会多出 `used` 与 `updated` 两列，单位是秒，它们才是判断「这条记录多久没刷新」时该看的字段，单看有没有状态词说明不了多少问题。

标志位上，`offload` 表示已下发到硬件，`extern_learn` 表示由外部学习或控制器写入，`sticky` 表示粘滞条目，`locked` 是 802.1X 场景的锁定条目，`router` 是 VXLAN 设备的组播路由端口标记；`via`、`dst`、`vni` 这类字段只会出现在隧道设备上，普通网桥的 FDB 里不会出现。

最后要记住 MDB 与 FDB 是两张表、两套命令、两种失败模式：单播不通查 `bridge fdb show`，组播不通查 `bridge mdb show`，用 `bridge fdb show` 去找组播组记录永远找不到线索。

讲了这么多表项与学习，我们一直默认端口能正常转发，但端口并不是天生就转发的，接下来要讲的 STP 正是决定端口何时从「不能转发」走到「可以转发」的那套协议。

## STP 默认关闭，打开之后的三段等待

Linux 网桥创建时，`br->stp_enabled` 被初始化为 `BR_NO_STP`，也就是**默认关闭**，端口直接进入 forwarding 状态，收到帧就转，没有任何协商。

```bash
# 查看当前值：stp_state 为 0 表示关闭
$ ip -d link show dev br0 | grep -o 'stp_state [0-9]*'
stp_state 0

# 打开 STP；关闭是 stp_state 0
$ sudo ip link set dev br0 type bridge stp_state 1

# 看当前值：输出里还有 stp_mode（auto、kernel、user）
$ ip -d link show dev br0 | grep -o 'stp_mode [a-z]*'
stp_mode auto
```

这个默认值不是偷懒，而是场景决定的：网桥最常出现在容器与虚机里，一个 Pod 的网络只有一对 `veth` 加一座桥，物理上不存在环路，开 STP 只会让每个端口白白等待三十秒。

前面提到过，STP 关闭时目的地址为 `01:80:C2:00:00:00` 的 BPDU 会被当作普通帧转发出去，这是内核刻意保留的环路探测能力；STP 打开后，BPDU 由本机处理，不再转发，所以「边上有一台真交换机在发 BPDU，我的网桥把它转发了」这个现象本身就是 STP 没开的证据。

打开 STP 之后，端口不能立刻转发，要走完标准规定的三跳：从 blocking 进入 listening，等待一个 `forward_delay` 后进入 learning，再等待一个 `forward_delay` 后进入 forwarding。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> Disabled
    Disabled --> Blocking: 端口挂上网桥且 STP 开启
    Blocking --> Listening: 被选为根端口或指定端口
    Listening --> Learning: 等待 forward_delay，默认 15 秒
    Learning --> Forwarding: 再等 forward_delay，默认 15 秒
    Forwarding --> Blocking: 拓扑变化，出现更优路径
    Listening --> Disabled: 管理员置 disabled

    note right of Learning
        能学习源 MAC
        数据帧仍然丢弃
    end note
```

如上图所示，默认 `forward_delay` 是 15 秒，两跳合计 30 秒，如果这台网桥不是根桥、还要等 BPDU 超时来判定上游，加上 `max_age` 的等待，时间会更长；这段等待就是「网桥起来了但 ping 不通」最常见的原因，`ip link show br0` 显示 UP、`bridge link show` 也看不到错误，但端口的 state 还停在 listening 或 learning，数据帧全部被丢。

五个状态对数据帧与学习的影响并不对称，除了 forwarding 之外，learning 状态是唯一还能学源 MAC 的状态，`disabled`、`listening`、`blocking` 三个状态既不能转发也不能学习。

这个不对称正是 STP 收敛期的设计意图：先把 MAC 表建起来，等拓扑确定后再开始转发，避免一段时间的泛洪风暴；**learning 状态能学不能发，它就是 STP 用几十秒断流换一份已经预热好的转发表的代价。**

判断端口到底停在哪个状态，不要靠 ping，直接看状态命令。

```bash
# 每个端口的 STP 状态一目了然；forwarding 之前的三个状态都不转发数据
$ bridge link show master br0
3: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state forwarding priority 32 cost 4
4: eth1: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state listening priority 32 cost 4

# 等价地看 sysfs（路径随网卡名变化）
$ cat /sys/class/net/br0/brif/eth0/state
3
```

上面这段输出里，`state` 列是判断转发的第一现场，`eth1` 停在 `listening` 就说明 STP 还在收敛或者被选成了阻塞端口，而 `priority` 与 `cost` 是 STP 选举用到的参数；sysfs 里的 `state` 是数字，0 到 4 依次对应 disabled、listening、learning、forwarding、blocking，看到 `forwarding` 之前的数字就不必再怀疑路由或防火墙。

STP 有三个定时器，都可以在网桥上调整，默认值与合法范围如下，超过范围内核会直接拒绝。

`hello_time` 默认 2 秒，合法范围 1 到 10 秒，决定根桥发 BPDU 的间隔，调大让拓扑变化被发现得更慢，调小则 BPDU 流量与 CPU 开销上升；`forward_delay` 默认 15 秒，合法范围 2 到 30 秒，决定状态迁移每一步的等待，调大让收敛更慢、断流时间成倍增加，调小则可能在学习不充分时就开始转发；`max_age` 默认 20 秒，合法范围 6 到 40 秒，决定 BPDU 多久没来就认为上游失效，调大让上游故障后切走更慢，调小则链路抖动时容易误判并引发反复重算。

写命令时有一个必须知道的单位问题，`ip link set ... type bridge` 的这些时间参数在 netlink 上以百分之一秒为单位，内核收到后自己换算成 jiffies。

```bash
# 三个定时器都以 1/100 秒为单位：200 是 2 秒，1500 是 15 秒，2000 是 20 秒
$ sudo ip link set dev br0 type bridge hello_time 200 forward_delay 1500 max_age 2000

# 老化时间同样是 1/100 秒：30000 才是默认的 300 秒
$ sudo ip link set dev br0 type bridge ageing_time 30000

# 注意 ip -d 打印的也是这个单位，看到 1500 不要以为是笔误
$ ip -d link show dev br0 | grep -o 'forward_delay [0-9]*'
forward_delay 1500
```

单位写错是网桥调参里最常见的事故，写 `forward_delay 15` 得到的是 0.15 秒，端口几乎立刻转发，看起来「STP 没起作用」；写 `ageing_time 300` 得到的是 3 秒，MAC 表会以极快的速度老化，泛洪随之暴涨。

另外还有一个较新的属性 `stp_mode`，取值 auto、kernel、user，默认的 auto 会去调用 `/sbin/bridge-stp` 这个用户态助手，助手存在且返回成功就用用户态 STP（通常是 `mstpd` 这类 RSTP 实现），否则用内核 STP。

这个机制在容器里会失效，内核调用用户态助手的接口只在初始网络命名空间可用，所以在非初始 netns 里打开 STP 时助手调用不可能成功，只能用内核 STP；想让行为确定，显式写 `stp_mode kernel` 更省事，而 `stp_mode` 只能在 STP 关闭时切换。

开启 STP 之后，谁当根桥决定了整棵树的形状，也决定了哪些端口会被阻塞。

选举规则是比较桥 ID，桥 ID 由两个字节的优先级与六个字节的 MAC 组成，数值最小者胜，Linux 网桥默认优先级是 32768（`0x8000`），所以默认情况下谁的 MAC 小谁当根桥，结果带有随机性；如果这一层有明确的出口，把出口那台设备的优先级调低（`ip link set dev br0 type bridge priority 4096`）比事后分析流量为什么绕远路要省事得多，优先级通常按 4096 的倍数调整。

那么，什么时候必须打开 STP 呢？

判据只有一条：这座网桥的两端有没有可能通过外部设备再连回来，具体到工程上，宿主机网桥接一块物理网卡且上游交换机有冗余链路、同一台机器上的多座网桥互相连接、网桥接多块物理网卡且其中两块接到同一台交换机，这些情况都必须开；容器网桥只有 `veth` 与 NAT，单机实验用的网桥端口全是 `veth`，可以不开，开了反而多等三十秒。

这里有一个容易被方案评审混过去的概念要辨析清楚：**STP 防环不是高可用。**

STP 的工作方式是「发现环路后主动阻塞一条路径」，它把一张有环的图变成一棵树，代价是被阻塞的那条链路在正常情况下完全不用，带宽闲置，故障切换时还要等重新收敛；它保证的是「不出现广播风暴」，不是「链路不中断」，收敛期间端口处于 listening 或 learning，数据帧被丢弃，业务是真的断了几十秒。

高可用关心的是另一件事，让业务在链路或设备故障时仍能继续，二层的高可用通常靠链路聚合 bond/LACP、堆叠或 MLAG，或者干脆把冗余做到三层，多路径路由与 VRRP 都属于这一类；这些方案在正常状态下所有链路都可用，故障时切换在毫秒到秒级，代价是配置复杂、需要两端配合。

两者的关系不是替代，而是分工，STP 是「没办法时的兜底」，用来防止误接出来的环路把网络打死，它不是设计出来的冗余方案，不该出现在「如何保证高可用」的答案里。

STP 关着却接出了环路，是实践中最惨的一类事故，现象通常从一根「临时」多接的网线开始。

因为 STP 默认关着，网桥没有任何机制去阻塞其中一条，广播帧从端口 A 出去、绕一圈从端口 B 回来、再被泛洪出去、再绕一圈回来，每一轮都把帧复制到所有端口，链路利用率在几秒内被打满，软中断占用飙升，`br0` 上的流量统计以指数级增长，紧接着整台机器的网络失去响应，同时 MAC 表开始剧烈抖动，日志里刷出 `received packet on ethX with own address as source address`。

判据有三条，出现任意一条就该怀疑环路：广播与组播流量在短时间内不自然地上升；同一 MAC 的出端口在连续两次 `bridge fdb show` 里反复变化；内核日志里出现「自己的地址作为源地址」的告警；这时最快的止血手段是断掉其中一条链路，或者先把端口置为 blocking（`bridge link set dev eth1 state 4`），事后再决定是开 STP、还是在上游交换机上做配置避免环路。

STP 讲完，我们其实还有一个问题没有回答：网桥除了转发与生成树，还挂着哪些会改变行为的开关，为什么配了 VLAN 却还是通、为什么桥接流量会被 iptables 拦住、为什么组播只到一部分主机，接下来我们就把这三组开关逐个翻开。

## 网桥还挂着哪些开关：VLAN 过滤、组播侦听与 br_netfilter

网桥本身只做转发，但它在 Linux 里不是孤立的，VLAN 过滤、组播侦听与 netfilter 都可以挂在它上面，这三组开关各自都有「默认值」，也都各自制造过一批「网桥行为不对」的误判。

先看 VLAN 过滤，`vlan_filtering` 默认为 0，关闭时网桥不区分 VLAN，所有帧按 VLAN 0 处理，一个广播域里所有端口互通。

打开之后，网桥变成 VLAN 感知设备，每个端口要显式加入 VLAN，入向帧的 VLAN 必须在端口上登记过，出向也要检查，同一个网桥内不同 VLAN 之间不再互通，FDB 的键也会带上 VID；这个开关最需要注意的是它的「破坏性」，在已经跑着业务的网桥上打开它，所有没配置 VLAN 的端口会立即失去入向放行，表现为「打开一个参数，整个网段不通了」，正确顺序是先给端口配好 VLAN，再打开开关。

关于 802.1Q 帧本身的格式、PVID 与成员资格的区别，以及 Linux 上的四种实现方式，我在 [[Linux/网络转发与虚拟网络/03 VLAN——802.1Q 标签与 Linux 上的四种实现|VLAN]] 那一篇里会完整展开，这里只记住它对网桥的两条影响：过滤打开后 FDB 按 MAC 加 VID 分开学习，而且网桥自己的 VLAN 表决定了上送本机的帧能不能通过。

VLAN 过滤还会连带改变混杂模式的设置，网桥默认要把所有端口置于混杂模式，因为不开过滤时它无法事先知道哪些帧该收，只能全收再判断；开启 `vlan_filtering` 之后，内核的 `br_manage_promisc` 会尝试把端口从混杂模式里解放出来，前提是端口支持单播过滤、且自动端口数量足够少，此时入口的 VLAN 表已经能挡住不该收的帧。

这个差别在规模上很实在，混杂模式意味着网卡把链路上的每一个帧都交给主机 CPU，软中断开销随链路流量线性上涨，而一个只为转发而存在的网桥本不该承担这份开销；卸载与混杂模式之间的关系，在 [[Linux/网络转发与虚拟网络/11 网卡特性与链路聚合——offload、bond 与 ethtool 读数|网卡特性与链路聚合]] 里有专门的展开。

再看组播侦听，`mcast_snooping` 默认为 1，也就是网桥一创建就在做 IGMP/MLD 侦听、维护 MDB。

关掉之后，组播不再查表，全部按广播的方式泛洪到所有端口；这个行为在排查组播问题时非常有价值，如果关掉侦听后就通了，问题一定出在侦听逻辑，比如 MDB 没建起来、querier 缺失或者 IGMP 版本不匹配，而不是路由或防火墙。

两个相关的端口级开关也会改变行为，`mcast_flood` 决定未命中 MDB 的组播是否朝这个端口泛洪，`mcast_router` 决定这个端口后面有没有组播路由器；组播流量「只到部分主机」几乎总是这两个开关之一在起作用，前面提到的「没有 querier 时 MDB 即使是命中记录也会退回全端口泛洪」也属于这一类问题。

```bash
# 看当前 MDB：如果这里没有任何组记录，先查主机有没有发 IGMP 报告
$ bridge mdb show
# 看每个端口的组播开关与路由器状态
$ bridge link show master br0
# 关掉侦听做一次对照实验：通了就说明问题在侦听逻辑
$ sudo ip link set dev br0 type bridge mcast_snooping 0
```

上面这三条命令的顺序本身就是排障顺序，先看表、再看端口标志、最后做一次开关对照，比一上来就抓包更容易判断问题是「表没建起来」还是「转发路径本身不通」。

最后是网桥上最容易造成困惑的一块，`br_netfilter`。

默认情况下，桥接转发是纯二层行为，帧在网桥内部从一个端口搬到另一个端口，根本不上三层，因此 iptables 的 `FORWARD` 链看不到它，因为 iptables 挂在 IP 层的钩子上，而帧没有进 IP 层；钩子点在 IP 层怎么组织，见 [[Linux/网络转发与虚拟网络/08 netfilter 与 nftables——五个钩子点与它们挂的东西|netfilter 与 nftables]]。

`br_netfilter` 模块改变了这件事，它把桥接的 IP 帧「假装成被路由的帧」，从桥接钩子里调用 IPv4/IPv6 的 netfilter 钩子，于是 iptables 的 `PREROUTING`、`FORWARD`、`POSTROUTING` 都能看到这些帧；这就是为什么容器场景里「容器之间互相访问被宿主机的 FORWARD 规则拦了」，不是规则写错了，是 `br_netfilter` 把本该绕开防火墙的二层流量送进了防火墙。

这个模块有几个必须知道的行为特征，其一，它是按网络命名空间生效的，而且钩子不是在 `modprobe` 时注册，而是在该命名空间里出现第一座网桥时才注册，所以「模块加载了但行为没变」是可能的，要先确认网桥存在；其二，它只处理 IPv4、IPv6 与 ARP 三类，且带 VLAN 标签的帧默认不处理（`bridge-nf-filter-vlan-tagged` 默认为 0），所以纯二层协议或者 VLAN 标记的流量不受影响。

其三，它已经进入退场流程，内核文档把它称为遗留特性，说明它计划被移除且不再支持用户命名空间，主线代码在加载时还会打印将被移除的警告；新方案应当用 nftables，而不是依赖它。

```bash
$ lsmod | grep br_netfilter
br_netfilter           28672  0
$ sysctl net.bridge.bridge-nf-call-iptables
net.bridge.bridge-nf-call-iptables = 1
$ sysctl net.bridge.bridge-nf-call-ip6tables net.bridge.bridge-nf-call-arptables
net.bridge.bridge-nf-call-ip6tables = 1
net.bridge.bridge-nf-call-arptables = 1
```

这三个全局 sysctl 位于 `/proc/sys/net/bridge/` 下，只在 `br_netfilter` 加载后才存在，默认值都是 1；除此之外，每座网桥还有一组同名但前缀不同的选项（`nf_call_iptables` 等，通过 `ip link set dev br0 type bridge nf_call_iptables 0` 设置），要特别注意的是两者的关系是「或」：只要全局 sysctl 或桥上的选项有一个为真，对应流量就会被送进防火墙，所以想在某一座桥上单独关掉，只设桥选项是不够的，必须两处都为 0。

```bash
# 全局开关与桥选项是或关系：两处都关才能让这座桥绕过 iptables
$ sudo ip link set dev br0 type bridge nf_call_iptables 0
$ sudo sysctl -w net.bridge.bridge-nf-call-iptables=0
```

该不该加载 `br_netfilter`，判据是「有没有 iptables 规则需要看到二层流量」；Kubernetes 场景通常需要，容器网络的访问控制、Service 的 DNAT 以及 `docker0` 上的隔离规则都写在 iptables 的 `FORWARD` 与 `nat` 表里，没有它这些规则看不到容器之间的帧；纯二层转发、不需要用 iptables 管容器互访的场景不需要加载，加载了反而多一层开销与一处误拦风险。

把网桥上这几组开关与它们的默认值放在一张表里，现场排查时可以一眼对上。

| 开关 | 默认值 | 打开或关闭后的变化 | 排查价值 |
| :--- | :--- | :--- | :--- |
| `stp_state` | 0 | 打开后端口要迁移三段，默认 30 秒不转发 | 「网桥起来了不通」的第一嫌疑 |
| `vlan_filtering` | 0 | 打开后按 VLAN 隔离，未登记 VLAN 的端口失联 | 「改了参数全断」的典型 |
| `mcast_snooping` | 1 | 关掉后组播全端口泛洪 | 区分组播表问题与转发路径问题 |
| `ageing_time` | 30000（1/100 秒） | 调到 0 等价于关闭学习，所有单播泛洪 | 表抖动、泛洪量异常 |
| `hash_max` | 4096 | 只影响组播 MDB 桶数，不影响单播 FDB | 误把组播参数当单播容量 |
| `vlan_default_pvid` | 1 | 端口加入时自动获得 vid 1 的 PVID 与 untagged | 删掉默认条目后新端口全不通 |
| `nf_call_iptables` | 随全局 sysctl | 与全局开关相或 | 「桥接流量被防火墙拦」 |

这张表里的默认值都能在 `ip -d link show dev br0` 或 `/sys/class/net/br0/bridge/` 下找到，改参数之前先读一遍当前值，比照着旧文档猜测可靠得多。

把一帧在网桥里的完整路径与这些开关叠在一起，就能看清每个开关到底卡在哪一步。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    F["帧进入成员口"] --> S1{"端口状态<br/>stp_state 与服务状态"}
    S1 -->|"非 forwarding/learning"| D1["丢弃"]
    S1 -->|"通过"| V1{"vlan_filtering 打开?"}
    V1 -->|"是"| V2{"PVID 或 VID 在成员表?"}
    V2 -->|"否"| D2["丢弃"]
    V2 -->|"是"| L["学习源 MAC"]
    V1 -->|"否"| L
    L --> T{"目的类型"}
    T -->|"组播"| M{"mcast_snooping 与 MDB?"}
    M -->|"未命中或无 querier"| FL["泛洪"]
    M -->|"命中"| SF["定向泛洪"]
    T -->|"广播或未知单播"| FL
    T -->|"已知单播"| U{"should_deliver 五条件"}
    U -->|"是"| OUT["出端口发送"]
    U -->|"否"| D3["丢弃"]
    FL --> OUT
    SF --> OUT
    OUT -.->|"模块加载且开关为真"| NF["桥接帧进入 IP netfilter 钩子"]
    NF -.-> OUT

    classDef drop fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef sw fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class D1,D2,D3 drop
    class OUT ok
    class S1,V1,V2,M,U sw
```

如上图所示，STP 与 VLAN 开关卡在入口，组播侦听卡在目的分流，泛洪开关卡在出口，`br_netfilter` 则是在转发路径上额外插入的一段 IP 层钩子；现场排查时只要能确定帧停在哪一段，剩下的就是查那一段对应的表和参数。

## 软件交换机的边界与现场判读

把一台物理交换机拆开看，它的功能清单与前面讲的完全重合，学习源 MAC、按目的 MAC 查表、未命中泛洪、老化、VLAN、生成树，连命令行的组织方式都在向交换机靠拢，`bridge vlan` 对应 VLAN 表，`bridge fdb` 对应 MAC 地址表，`bridge link set ... state` 对应端口状态；所以「Linux 网桥就是一台软件交换机」这个说法在功能层是准确的。

**差别全部在实现层**，而实现位置带来的第一件事是转发成本落在 CPU 上。

每一帧都要进软中断、分配或复制 `sk_buff`、查表、再走一遍发送路径，泛洪时除了最后一个目标之外其余每个出端口都要 clone 一份；这意味着软件网桥的吞吐与主机负载是同一条命，主机 CPU 被别的业务占满，网络转发就跟着掉，反过来网络打满也会把主机其他业务拖慢。

第二件事是没有独立的缓冲，交换机在拥塞时可以按端口丢弃、按优先级调度，网桥只能把帧送到出端口设备的队列上，拥塞直接影响整个主机的发送路径；这也解释了为什么在网桥上做限速要落在端口的 qdisc 上，而不是落在桥设备上，桥设备根本没有队列可排，[[Linux/网络转发与虚拟网络/12 qdisc 与带宽控制——报文在出口排队的三种结构|qdisc 与带宽控制]] 会把出口排队的三种结构展开。

第三件事是可观察性强，交换机要靠镜像口才能看到流量，网桥可以直接在端口抓包、可以挂 tc 做重定向、可以用 eBPF 在 `tc` 或 `XDP` 钩子上打点；这是软件实现的真正优势，也是排查复杂问题的底气所在，只要能证明帧到过哪个端口，问题范围就缩小了一半。

第四件事是表容量与老化策略可以调，物理交换机的 MAC 表是固定大小的硬件资源，超了就叫 MAC 表溢出，软件网桥的表在内存里，容量受限于内存与哈希表性能，老化时间也是参数；这带来灵活性，也带来「参数调错导致行为诡异」的风险，前面讲的 `ageing_time` 单位问题就是典型。

判断一座网桥是否成为瓶颈，不要凭感觉，按下面这条线索看。

先看软中断，`mpstat -P ALL 1` 与 `cat /proc/softirqs` 能看出网络的 `NET_RX` 与 `NET_TX` 是否吃满某个核，`ps -eo pid,comm,pcpu` 里找 `ksoftirqd`，长时间高占用说明软中断处理不过来；再看丢弃，`ip -s link show br0`、`ip -s link show eth0` 里 `tx_dropped`、`errors`、`missed` 的变化趋势比瞬时值更有意义；最后看队列，`tc -s qdisc show dev eth0` 与 `ethtool -S eth0` 能判断出端口队列是否在丢。

```bash
$ mpstat -P ALL 1 2 | grep -E 'CPU|soft'
$ cat /proc/softirqs | grep -E 'NET_RX|NET_TX'
$ ip -s link show dev eth0
$ tc -s qdisc show dev eth0
```

这组命令回答的是「瓶颈在每包开销、队列溢出还是 CPU 饱和」，注意这里是量级判断而不是基准测试：一台通用服务器上的软件网桥，转发能力受「每包一次软中断、一次查表、一次发送路径」这条固定开销约束，小包场景下通常由单个或少数几个核串行处理，转发能力与专用交换芯片相差一到两个数量级，大包场景下差距收窄；具体数字取决于机型、内核版本与流量特征，必须在目标机器上实测。

还有一个容易被忽略的成本来源，如果端口是 `veth`，收发两端都在同一台机器上，转发一次要经过两次软中断与两次内存拷贝，成本比接物理网卡更高；容器场景下「桥接性能不如预期」很多是这件事造成的，而不是网桥本身慢。

容器场景的完整数据面拼装在 [[云原生/容器运行时与镜像原理/05 单机容器网络——Network Namespace、veth pair 与 Linux 网桥数据面|单机容器网络]] 里，这里只强调网桥在其中的角色：它只是一个二层转发点，`veth` 对的两端各自属于不同的命名空间，转发成本与命名空间边界一起决定了性能上限。

接下来要回答的是，什么时候该用 Linux 网桥，什么时候该换成 Open vSwitch。

当需求超出「一台机器内部把几个口连起来」时，就会遇到 Open vSwitch，两者的差别不在二层转发算法，都在学的同一套，而在控制面：OVS 有流表与 OpenFlow，可以把转发策略从「按 MAC 学」变成「按任意字段匹配」，可以做隧道路由、可以做多级流表、可以被控制器统一编排；OVS 的内部结构在 [[云原生/云网络数据面与故障定位/02 OVS 的接口、端口、流表与 datapath|OVS 的接口、端口、流表与 datapath]] 那一篇里展开，这里只留下一句结论：网桥是交换机，OVS 是可编程交换机，前者够用时后者的复杂度全是负债。

网桥的部署形态不多，但每种形态的失败方式很不一样，下面四种覆盖了绝大多数现场。

第一种是宿主机网桥接物理网卡，`br0` 带 IP 承担三层出口，物理网卡 `eth0` 作为端口不带 IP，虚机或容器的网卡挂在同一个桥上；它的失败模式集中在「桥与上游的交互」，上游交换机的端口安全、STP 状态以及 `br0` 与 `eth0` 的 IP 配置冲突；注意 `eth0` 挂上桥之后应该把 IP 迁到 `br0` 上，内核不会自动迁移，继续让两者同时带地址会让路由行为变得难以解释。

第二种是容器网桥，`docker0` 一类的设备默认带一个私有网段，容器通过 `veth` 接入、出网靠 NAT，这种拓扑不需要 STP，因为端口都是 `veth`、物理上无环，也不需要 VLAN 过滤；它的失败模式是地址池耗尽、NAT 规则与 `br_netfilter` 的配合，以及 MTU 与封装的关系。

第三种是网桥嵌套，一座桥的端口是另一座桥的 `veth` 端，形成桥中有桥，Linux 支持这种堆叠，但转发路径变长、一次转发要过两层桥，性能下降；内核在把帧上送到上层桥时会清掉 `offload_fwd_mark`（`br_pass_frame_up` 里的 `br_switchdev_frame_unmark`），避免上层桥误以为硬件已经转发过，嵌套最常见的用途是把租户网络与宿主机管理网络分层，代价是排障要多追一层。

第四种是两桥互连，用一对 `veth` 把两座桥接起来或者用一根网线把两台机器上的桥接起来，**两桥互连是环路高发的形态**，两座桥各自认为自己是一个独立的二层域，如果没有 STP、或者两座桥的 STP 域没有连通，那么「接第二根线做冗余」这个动作会立刻造成环路；判据很直接，要么确保只有一条路径，要么确保两边的 STP 在同一个域里并且都开着。

现场排查时，我建议把顺序固定下来，先确认端口状态，再确认表，再确认过滤，最后才看性能。

```bash
# 1. 端口状态：是不是 STP 还在收敛，或者端口被阻塞
$ bridge link show master br0
# 2. 表：对端 MAC 有没有学到，出端口对不对
$ bridge fdb show br br0 | grep -i aa:bb:cc:dd:ee:ff
# 3. 过滤：VLAN 与防火墙是否放行
$ bridge vlan show dev eth0
$ sysctl net.bridge.bridge-nf-call-iptables
# 4. 环路证据：日志里有没有自己的地址作为源地址
$ dmesg | grep -i 'own address' | tail -5
```

这个顺序的价值在于每一步都能独立给出结论，端口状态不对就不用看表，表里没有条目就不用看防火墙，防火墙没开就不用怀疑性能；跳过前面直接怀疑性能，往往是在给一个静态配置错误找动态解释。

还有三个错误前提需要单独点破，第一个是把 STP 当成「默认开着的东西」，默认是关的，所以「我接了两根线做冗余，为什么网络挂了」的答案往往就是环路，而且因为 STP 关着，BPDU 会被当普通帧转发，边上真交换机发来的 BPDU 也帮不上忙。

第二个是没加载 `br_netfilter` 却期望 iptables 生效，规则写得再对，桥接帧不经过 IP 层，`FORWARD` 链就是看不到它；反过来也成立，加载了模块却没确认桥在同一命名空间里注册过钩子，或者全局 sysctl 与桥选项有一处为真、被误以为已经关掉，都会让「防火墙到底管不管桥接流量」的判断失真。

第三个是把 `state UNKNOWN` 当成故障，`ip link show br0` 输出里的 `state UNKNOWN`、`qdisc noqueue`、`link/ether` 都是虚拟设备的正常形态，桥设备不上报 `operstate`，内核对 `UNKNOWN` 与 `UP` 一视同仁；要判断网桥是否在工作，看端口状态与载体，而不是看这一列。

把上面的排查顺序画成一张判定树，就得到最后一张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["网桥不通或转发异常"] --> Q1{"成员口 state 是 forwarding?"}
    Q1 -->|"否"| A1["查 STP 状态、timer 与上游 BPDU"]
    Q1 -->|"是"| Q2{"对端 MAC 在 FDB 里?"}
    Q2 -->|"否"| A2["查端口 learning、VLAN 入向过滤与 fdb_max_learned"]
    Q2 -->|"是"| Q3{"出端口与条目一致且允许出向?"}
    Q3 -->|"否"| A3["查同端口命中、STP 阻塞、VLAN 出口与 hairpin"]
    Q3 -->|"是"| Q4{"iptables 是否拦桥接流量?"}
    Q4 -->|"是"| A4["查 br_netfilter、全局 sysctl 与桥选项"]
    Q4 -->|"否"| Q5{"软中断与出端口队列是否饱和?"}
    Q5 -->|"是"| A5["查 softirqs、qdisc、veth 拷贝成本"]
    Q5 -->|"否"| A6["查上层协议、抓包点与对端"]

    classDef ask fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef act fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class Q1,Q2,Q3,Q4,Q5 ask
    class A1,A2,A3,A4,A5,A6 act
```

从上图不难看出，这张树的前三层全部在回答「帧有没有被网桥正确处理」，只有最后两层才进入「主机性能与上层协议」，这个顺序与前面讲的源码判定顺序完全一致；**把排障顺序对齐到数据路径上的判定顺序，而不是对齐到经验里的常见原因，才不会在静态配置错误上浪费半天时间去调内核参数。**

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 网桥的二层转发数据路径、FDB 的学习与老化机制、STP 的默认状态与收敛过程，以及挂在网桥上的 VLAN 过滤、组播侦听与 `br_netfilter` 三组开关。

回顾整条主线，我们先从一块 `br0` 设备出发，看到网桥在 `struct net_device` 里同时扮演「可配 IP 的网桥设备」与「成员口的 master」两个角色，再从 `br_handle_frame` 走到 `br_forward`，把入向四道检查、源地址学习、目的类型分流与出向 `should_deliver` 五条件逐条对齐源码，并纠正了「同端口命中会泛洪」这个流传很广的错误说法；接着我们拆开 FDB 的键与标志，理解了源 MAC 学习、目的 MAC 转发、迁移与粘性、老化以及 `ageing_time` 设为 0 等于关闭学习这条反直觉的边界；然后我们把 STP 还原成一段用 30 秒断流换一份预热转发表的收敛过程，辨析了防环与高可用的分工，并说明了 `br_netfilter` 为什么能让 iptables 看见本该绕开防火墙的二层流量。

**网桥的全部行为，都可以归结为入向几道串联的过滤闸、一张按源 MAC 学习并按目的 MAC 查表的 FDB，以及出向五个必须同时成立的交付条件；所有看似玄妙的故障，最终都落在其中某一闸的判定上。**

理解了这台软件交换机的判定逻辑之后，下一个问题自然就来了：当一台交换机需要同时承载多个互相隔离的二层网络时，网桥与端口上的 VLAN 表又是怎样配合的，802.1Q 的四个字节到底插在帧的什么位置，Linux 上四种不同的实现方式又该怎样选；在下一篇文章中，我会为你讲解 VLAN 的标签格式、PVID 与成员资格的区别，以及 `vlan` 设备、`bridge vlan_filtering`、`macvlan` 与 `ipvlan` 这四种落地的边界。

## 参考资料

1. IEEE. *802.1Q-2022 — Bridges and Bridged Networks* 与 *802.1D-2004 — Media Access Control (MAC) Bridges*: https://standards.ieee.org/ieee/802.1Q/10323/
2. Linux Kernel Documentation, *Ethernet Bridging*（桥接模型、STP 状态、组播侦听默认行为与 `br_netfilter` 的定位）: https://docs.kernel.org/networking/bridge.html
3. Linux Kernel 源码, `net/bridge/br_input.c`（收帧路径、`br_handle_frame_finish` 与学习时机）: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/bridge/br_input.c
4. Linux Kernel 源码, `net/bridge/br_forward.c`（`should_deliver` 五条件、`br_forward` 与 `br_flood`）: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/bridge/br_forward.c
5. Linux Kernel 源码, `net/bridge/br_fdb.c`（FDB 学习、老化、`hold_time` 与静态条目）: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/bridge/br_fdb.c
6. Linux Kernel 源码, `net/bridge/br_stp.c`、`br_stp_timer.c` 与 `br_private.h`（STP 状态机、定时器与桥参数）: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/bridge/br_stp_timer.c
7. Linux man-pages, *bridge(8)*、*ip-link(8)*（`bridge fdb`、`bridge vlan`、`bridge link` 与桥参数单位）: https://man7.org/linux/man-pages/man8/bridge.8.html
8. iproute2 源码, `bridge/fdb.c` 与 `ip/iplink_bridge.c`（状态词映射与桥参数解析）: https://git.kernel.org/pub/scm/network/iproute2/iproute2.git/tree/bridge/fdb.c
