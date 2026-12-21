---
title: "12 qdisc 与带宽控制——报文在出口排队的三种结构"
date: 2026-12-21
tags: [Linux, 网络, 性能优化, 故障排查]
keywords: [qdisc, tc, classless, classful, ingress, clsact, pfifo_fast, fq_codel, fq, htb, tbf, netem, ifb, mirred, txqueuelen, bufferbloat, CoDel, ECN, dev_queue_xmit, root qdisc]
aliases: ["qdisc 与带宽控制", "tc 限速", "HTB 配置", "出口排队", "ifb 入向限速"]
---

# 12 qdisc 与带宽控制——报文在出口排队的三种结构

**摘要：**

在上一篇文章中，我们沿着网卡的 offload、ethtool 读数与链路聚合，看完了报文在离开协议栈之前会被硬件接管的那些处理，而在今天这篇文章中，我们要把目光停在硬件之前的一个环节，也就是报文在出口排队的地方。只要你在 Linux 上给一块网卡配过限速，就一定见过 `tc qdisc` 这组命令，但很多人配完之后只知道带宽好像变了，却说不清报文究竟在哪一步进了队列、队列又按什么规则决定谁先走。本文从 `dev_queue_xmit()` 到 `ndo_start_xmit()` 的发送路径讲起，先说明 qdisc 只作用于出口、入口侧为什么只有钩子没有队列，再把无类、有类与入口钩子这三种结构摊开，沿着 `pfifo_fast`、`fq_codel`、`fq` 与 `htb` 的参数和统计一路走到 `ifb` 重定向与 TCP 拥塞控制的反馈回路。读完之后，你应当能够看懂 `tc -s qdisc show` 的每一行输出，知道一次限速失败究竟失败在令牌桶、队列深度还是反馈环路上，也能判断限速应该放在应用、主机、交换机还是云平台。

## 一个报文在出口要过哪几道关

在上一篇文章中，我为你详细讲解了网卡的 offload、ethtool 读数与链路聚合，也就是报文从协议栈交到硬件之前的那些接管动作，而在今天这篇文章中，我们要把镜头往回拉一格，看看报文在交给硬件之前，是如何在一个可以被配置的队列里等待或者被丢掉的。

你在服务器上敲下 `ip link show dev eth0` 时，输出里除了 MAC 地址与 `state UP`，还会看到两项很容易被扫过去的信息，一项是 `qlen 1000`，另一项是 `qdisc fq_codel`。

这两项分别回答了两个不同的问题，`qlen` 说的是这个发送队列最多能排多少，`qdisc` 说的是它按照什么规则排队，而我们在这一篇里要拆开的主线，正是后一项所代表的排队规则（queueing discipline，简称 qdisc）。

把这个环节放到整条发送路径上看，它的位置其实非常靠后，你可以把它想象成机场安检之后的登机口，路由与邻居子系统已经决定了你的航班，报文要在这里排队，等人放行之后才会真正走向机位。

先看一条本地发出的 TCP 报文会怎么走，应用把数据写进 socket 之后，TCP 加上头部交给 IP 层，路由查找决定出口设备与下一跳，`ip_output()` 跑完 netfilter 的 `POSTROUTING`，最后调用 `dev_queue_xmit()` 把报文交给设备。

`dev_queue_xmit()` 内部的主干是 `__dev_queue_xmit()`，它会先跑一遍出口侧的 tc 钩子 `sch_handle_egress()`，再通过 `netdev_core_pick_tx()` 选中一个发送队列，然后把这个队列上的 qdisc 取出来准备入队。

如果这个 qdisc 实现了 `enqueue` 与 `dequeue`，报文就先进入它的队列，由 `__qdisc_run()` 内部的循环把报文取出来，交给 `dev_hard_start_xmit()` 一路走到驱动的 `ndo_start_xmit()`，整个过程可以用下面这张图串起来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["路由与邻居子系统<br/>决定出口设备与下一跳"] --> B["netfilter POSTROUTING"]
    B --> C["dev_queue_xmit()<br/>__dev_queue_xmit()"]
    C --> D["出口 tc 钩子<br/>sch_handle_egress()"]
    D --> E["选择发送队列<br/>netdev_core_pick_tx()"]
    E --> F{"该队列的 qdisc<br/>有 enqueue 实现吗"}
    F -->|"有"| G["入队 enqueue"]
    G --> H["出队 dequeue<br/>__qdisc_run()"]
    H --> I["dev_hard_start_xmit()"]
    F -->|"没有（noqueue）"| I
    I --> J["validate_xmit_skb()<br/>软件分段与校验和"]
    J --> K["xmit_one()<br/>dev_queue_xmit_nit()"]
    K --> L["驱动 ndo_start_xmit()<br/>DMA 与硬件队列"]
    L -.->|"设备忙或队列停住"| G
    classDef path fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    class A,B,C,D,E,F,G,H,I,J,K,L path
```

如上图所示，从 `dev_queue_xmit()` 到驱动发送之间，真正掌握「什么时候发」的并不是网卡驱动，而是挂在发送队列上的 qdisc，它可以让报文在队列里等，也可以按规则挑一个报文先发，还可以在队列满时直接丢弃。

图里有一条容易被忽略的虚线，当 `ndo_start_xmit()` 返回忙、或者硬件发送队列被 `netif_stop_queue()` 停住时，报文不会被丢掉，而是被重新塞回 qdisc 等待下一轮，这就是 `tc -s qdisc` 输出里 `requeues` 计数的来源。

另一条短路同样值得记住，源码里有一个 `TCQ_F_CAN_BYPASS` 标志，当队列为空且能拿到无锁路径的执行权时，报文根本不入队，直接走 `sch_direct_xmit()` 下发，所以轻载时队列只是一个判断，重载时它才成为真正的排队点。

你可能会问，那是不是每块网卡、每个报文都一定要经过 qdisc 呢，答案是否定的，`lo`、`veth` 以及不少隧道设备带有 `IFF_NO_QUEUE` 标志，`ip link` 里显示的 `qdisc noqueue` 就是这个意思，报文会跳过队列直接进入发送函数。

知道这一点之后，后面的很多现象就顺理成章了，比如你在容器里的 `veth` 上看到的默认 qdisc 是 `noqueue`，比如你在一个没有队列的设备上改 `txqueuelen` 什么也不会发生。

那么，到底谁决定了报文进不进队列、以什么样的规则出队列呢，这就必须先把 qdisc 的管理方式讲清楚：每块网络设备在内核里有一到多个发送队列（`struct netdev_queue`），每个发送队列上挂一个根 qdisc。

设备注册或者 up 起来的时候，内核通过 `attach_default_qdiscs()` 给每个发送队列挂默认 qdisc，选择依据是 sysctl 参数 `net.core.default_qdisc`，取不到就退回编译期默认值 `pfifo_fast`。

很多现代发行版会在 systemd 的 `sysctl.d/50-default.conf` 里把 `net.core.default_qdisc` 设成 `fq_codel`，所以你在一台新机器上看到 `qdisc fq_codel`，十有八九是发行版替你做的选择，而不是有人手工配过限速。

多队列网卡的根 qdisc 往往是 `mq`，它本身不做排队，只把每个硬件发送队列映射成一个子 qdisc，子 qdisc 再按默认值选择，所以在这样的设备上，一台机器同时存在多个 qdisc 对象其实是常态。

在真实机器上执行 `tc qdisc show` 时你会看到，物理设备的根 qdisc 下面可能跟着好几行子 qdisc，而 `lo` 与几块虚拟设备显示的是 `noqueue`，读输出时要先把设备类型与队列表结构对上，再谈某个队列的参数。

如果设备挂的是 `pfifo_fast` 或者 `fq_codel`，说明没有人为干预，如果挂的是 `htb`、`tbf`、`netem`，说明有人配过一套策略，此时所有关于带宽与延迟的观测都要先把这套策略算进去，否则会把人工整形造成的丢包与延迟当成链路故障。

这里还要把 `txqueuelen` 与 qdisc 的关系钉死，`ip link set dev eth0 txqueuelen 1000` 改的是设备属性 `IFLA_TXQLEN`，它只是某些 qdisc 参数的一次性默认来源，并不是队列规则本身。

具体来说，`pfifo` 的 `limit` 默认取接口的 `txqueuelen`，`bfifo` 的 `limit` 默认取 `txqueuelen` 乘以 MTU，而 `fq_codel` 的 `limit` 默认是 10240 个包，`fq` 的 `limit` 默认是 10000 个包，它们都跟 `txqueuelen` 没关系。

所以在已经挂好 `fq_codel` 的设备上再改 `txqueuelen`，你改的是一个没人读的数字，而 `ip link` 里的 `qlen 1000` 也只是设定值，当前队列里究竟堆了多少包，要看 `tc -s qdisc show dev eth0` 里的 `backlog`。

**`txqueuelen` 只提供队列长度的默认值，真正决定报文按什么规则排队的是挂在发送队列上的 qdisc。**

接下来，我们必须把 qdisc 的边界说透，因为这是后面所有入向限速误判的起点，`tc(8)` 的 man 页把三件事分得很清楚：整形（shaping）发生在出口，因为只有出口才可能让报文等；限速判定（policing）针对的是进来的流量，因为进来时你能做的只有放行、标记或丢弃；丢弃两个方向都能做。

这句话背后的实现差异比措辞更大，`ingress` 与它的后继者 `clsact` 这两个 qdisc，在 `Qdisc_ops` 里注册了 `init`、`destroy`、`dump`，却既没有 `.enqueue` 也没有 `.dequeue`，它们的 `static_flags` 是 `TCQ_F_INGRESS`。

没有入队与出队函数，意味着没有任何「存下来等一等」的能力，也就没有队列长度可配、没有排队规则可写，它们能做的只有在收包路径上被调用一次，让过滤器给出放行、丢弃或者重定向的判决。

**入口侧的 `ingress` 与 `clsact` 没有入队和出队函数，它们能做的只有过滤与判决。**

需要明确的是，收包路径上确实存在会让报文等待的地方，比如 NAPI 的轮询预算、每 CPU 的 backlog 队列、协议层的接收缓冲区，但这些队列不归 `tc` 管，也没有 qdisc 那样的排队规则可配。

把「收包路径上有队列」与「入向有 qdisc 队列」混为一谈，就会得出一个错误结论：只要在 `eth0` 上挂一个 `htb` 就能限制别人发给我的流量，而实际上这个命令要么报错，要么悄悄挂到了出口根上，方向完全反了。

关于接收路径、软中断与 NAPI 的完整机制，我在 [[Linux/网络协议栈与套接字/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP|Linux 网络包的完整收发路径]] 那一篇里已经拆过；关于 netfilter 的五个钩子点，你可以回看 [[Linux/网络转发与虚拟网络/08 netfilter 与 nftables——五个钩子点与它们挂的东西|netfilter 与 nftables]]。

```bash
$ sysctl net.core.default_qdisc
net.core.default_qdisc = fq_codel

$ ip link show dev eth0
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc fq_codel state UP mode DEFAULT group default qlen 1000
    link/ether 52:54:00:12:34:56 brd ff:ff:ff:ff:ff:ff

$ tc qdisc show dev eth0
qdisc fq_codel 0: dev eth0 root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn
```

上面三段输出分别对应三层信息，`sysctl` 告诉你此后新建的 qdisc 会选什么类型，`ip link` 告诉你当前设备根 qdisc 的类型与 `qlen` 设定值，`tc qdisc show` 则把 `handle`、`parent`、`refcnt`、`limit` 这些细节补齐。

需要提醒一句，`net.core.default_qdisc` 只影响此后新建的 qdisc，已经挂好的队列不会因为改它而变化，要让新值生效得让设备重新挂一次，通常是 down 再 up，或者用 `tc qdisc replace` 显式替换。

你读这三段输出时要按顺序看，先看 `default_qdisc` 判断新设备会挂什么，再看 `ip link` 确认当前根 qdisc 的类型与 `qlen`，最后用 `tc qdisc show` 补齐细节，容器多的机器上加设备名可以避免输出被别的命名空间塞满。

容器场景里，每套网络命名空间都有自己的一张小设备图，容器里的 `eth0` 通常是 veth 的一端，默认也是 `noqueue`，你在宿主机上执行 `tc qdisc show` 看不到容器命名空间里的配置，必须 `ip netns exec` 或者 `nsenter` 进去才看得到。

容器里的 veth 默认是 `noqueue`，这不代表它不能限速，只代表你看到的是默认配置而不是最终配置。

你可以在容器内替换 `eth0` 的根 qdisc，也可以在宿主机侧 veth 的另一端上做，但这两个位置看到的方向正好相反：容器发出、宿主机收到的流量在宿主机 veth 上是入向，而宿主机发给容器的流量在宿主机 veth 上是出向，方向选错是容器限速最常见的错误。

至于 `veth` 与网络命名空间的完整关系，我在 [[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 里已经讲过，这里先记住结论：先确认自己在哪个命名空间、站在 veth 的哪一端，再讨论限速。

讲到这里，报文在出口的那几步已经清楚了，接下来我们就按照「无类、有类、入口钩子」这三种结构，把 qdisc 的排队模型一个一个拆开。

## 三种结构：无类、有类与入口钩子

在具体看某个 qdisc 之前，我们先给它们分个类，`tc(8)` 把 qdisc 分成无类（classless）与有类（classful）两大类，再把 `ingress` 与 `clsact` 单列成入口侧的特殊结构。

要判断一个 qdisc 属于哪一类，你只需要看三条：它能不能给报文分类、它的每个类里能不能再挂子 qdisc、以及它是「一条管道」还是「一组成比例的管道」。

无类 qdisc 只有一个处理路径，所有报文一视同仁，可能有一组内部哈希出来的流队列，但没有对外暴露的类；有类 qdisc 有若干个 class，报文必须先被判进某个类，每个 class 可以有自己的参数与子 qdisc。

第三条判据说的是带宽的决定方式，无类里的整形器（比如 `tbf`）对所有报文做同样的令牌桶计量，有类里的调度器（比如 `htb`）在不同 class 之间分配带宽并允许借用，前者是隔离，后者是共享。

换句话说，无类决定「一条管道怎么排队」，有类决定「一组成比例的管道怎么分」，入口钩子只决定「这个包要不要放行」。

三种结构在形状上的差异，可以放在一张图里对照，左边是一条处理路径，中间是一棵 qdisc 与 class 交替的树，右边是只有过滤器判决的入口钩子。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph CLASSLESS["无类：一条处理路径"]
        C1["所有报文"] --> C2["单一 qdisc<br/>pfifo / fq_codel / tbf"]
        C2 --> C3["dequeue"]
    end
    subgraph CLASSFUL["有类：qdisc 与 class 交替的树"]
        F1["所有报文"] --> F2["root qdisc<br/>htb / prio"]
        F2 --> F3["class 1:1<br/>rate 与 ceil"]
        F3 --> F4["class 1:10<br/>叶子 qdisc"]
        F3 --> F5["class 1:20<br/>叶子 qdisc"]
        F4 --> F6["按额度出队"]
        F5 --> F6
    end
    subgraph ING["入口钩子：只有过滤器"]
        I1["收到的报文"] --> I2["ingress 或 clsact<br/>无 enqueue 无 dequeue"]
        I2 --> I3["过滤器判决<br/>放行 / 丢弃 / 重定向"]
    end
    classDef classless fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef classful fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef ing fill:#ff79c6,stroke:#ff79c6,color:#282a36
    class C1,C2,C3 classless
    class F1,F2,F3,F4,F5,F6 classful
    class I1,I2,I3 ing
```

如上图所示，无类 qdisc 只有一个入口与一个出口，所有报文走同一条处理路径；有类 qdisc 的每个类里还能再挂一个子 qdisc，形成 qdisc 与 class 交替的树；入口侧的 `ingress` 与 `clsact` 连入队与出队函数都没有，只挂得住过滤器。

无类里最朴素的成员是 `pfifo` 与 `bfifo`，它们就是一个 FIFO，区别只在队列容量按包数算还是按字节算，默认容量都来自 `txqueuelen`，行为只有尾丢。

`pfifo_fast` 是无类里更老也更常见的一个，它把队列分成三个波段，按 TOS 位经 `priomap` 映射到某个波段，band 0 服务完才轮到 band 1 与 band 2，默认情况下 TOS 为 0 的普通流量落在 band 1。

**尾丢的代价不是丢包本身，而是丢包之前那一段越堆越长的排队延迟。**

一条链路的缓冲区如果比带宽乘以往返时延大很多，那么队列在被填满之前会先积压出可观的延迟，填满之前谁也不会丢包，发送端就不知道要减速，于是延迟一直堆到缓冲区见底才突然大量丢包。

这就是 2010 年前后被 Jim Gettys 等人命名为 bufferbloat 的现象，家用路由器与运营商的深缓冲设备是重灾区，而传统的 `pfifo` 与 `pfifo_fast` 在队列满之前什么都不做，正好是这个问题的放大器。

社区的回答方向很明确：不要等队列填满再丢，要在延迟刚开始堆积时就给发送端信号，这就是主动队列管理（AQM，Active Queue Management），而 `fq_codel` 是它在 Linux 上最成功的落地。

`fq_codel` 由两部分拼成，前半部分是流公平队列，把报文按哈希分散到 1024 个流槽（`flows` 默认 1024），出队时在各条流之间轮转，一条大流无法把整个出口的队列占满，新来的流也能较快拿到一次服务。

后半部分才是 CoDel，每个包入队时打一个时间戳，出队时算出它在队列里待了多久（sojourn time），如果这个停留时间持续超过 `target`（默认 5ms），并且已经持续了 `interval`（默认 100ms），就进入丢弃状态。

**CoDel 的判断依据是报文在队列里待了多久，而不是队列里已经堆了多少。**

进入丢弃状态之后，它按一定节奏继续丢包，直到停留时间回落到目标以下，这个节奏让丢包分散在不同流、不同时刻，而不是在队列满的一瞬间把所有连接一起打懵，算法的定义在 RFC 8289，整套 `fq_codel` 的行为在 RFC 8290。

`fq_codel` 在 Linux 3.5 就已经进入内核，默认开启 `ecn`，对端支持 ECN 时用标记代替丢弃，发送端提前减速而不用承受重传，这是它比单纯尾丢更适合现代链路的原因之一。

我们来看一眼它在统计输出里的样子，下面这段来自 `tc -s qdisc show dev eth0`，字段名与顺序以本机 iproute2 版本为准。

```text
qdisc fq_codel 0: dev eth0 root refcnt 2 limit 10240p flows 1024 quantum 1514
 target 5.00ms interval 100.0ms memory_limit 32Mb ecn
  Sent 428514 bytes 2269 pkt (dropped 0, overlimits 0 requeues 0)
  backlog 0b 0p requeues 0
   maxpacket 256 drop_overlimit 0 new_flow_count 0 ecn_mark 0
   new_flows_len 0 old_flows_len 0
```

这段输出里最需要分清的是 `dropped` 与 `drop_overlimit`，前者是队列层面丢掉的包，后者是因为超过 `limit` 而丢的包，后者在涨说明容量不够，前者在涨而后者不涨才更可能是 AQM 在工作。

`ecn_mark` 涨而 `dropped` 很小，说明队列在用标记代替丢弃，`backlog` 长期大于零说明队列持续被填满，`maxpacket` 能帮助你判断 MTU 与 GSO 是否有异常，`new_flows_len` 与 `old_flows_len` 则反映新流与旧流当前的队列深度。

`requeues` 增长则说明报文反复被塞回队列，通常是硬件发送队列被驱动停住，问题在网卡队列、中断与 NAPI，而不在 qdisc 参数，排查方向要转回收发路径。

`fq_codel` 的代价也要提前知道，它每个包都要做哈希、查流槽、记时间戳，比 `pfifo` 重，在纯转发的大流量设备上这笔开销会体现在软中断占用上；另外它对突发敏感，无线、共享上行与虚拟化时间片调度这类本身带突发的链路可能被它提前判丢。

`fq` 与 `fq_codel` 同源但取向不同，它不做主动队列管理，专注按流排队与发送节流（pacing），每个 socket 的包算一条流，出队时轮转，每条流有自己的信用额度 `quantum`，新流初始额度更大。

在 4.20 之后，`fq` 与 TCP 的配合演变成了 EDT（earliest departure time），TCP 直接把期望的出队时间写在 skb 上，`fq` 按时间排序出队，应用还可以通过 `SO_MAX_PACING_RATE` 告诉内核这条连接想要的发送速率。

`fq` 不靠丢包做拥塞判断，队列满了（`limit` 默认 10000 包，每流 `flow_limit` 默认 100 包）就是尾丢，所以它适合给本机发出的流量做平滑，更适合服务器而不是纯转发的网关。

`tbf` 是限速的经典工具，令牌桶滤波的模型很直白：桶里按 `rate` 匀速进令牌，报文按长度消耗令牌，令牌不够就排队等，再用 `burst` 限制瞬时能用掉的令牌量。

`tbf` 的 `burst` 是必填项，漏写会直接报错，`limit` 与 `latency` 必须给一个，这两个参数决定令牌不够时最多排多久、排多少，`burst` 设小了令牌还没攒够就被浪费，实际速率反而低于设定值。

iproute2 的 `tc-tbf(8)` 给了一条判据：桶容量至少要覆盖一个时钟节拍能进的令牌，量级是 `rate` 除以 HZ，再按业务能容忍的突发往上加；在 HZ=100 的老机器上，逐包精确整形的下限大约在 1mbit/s 附近，速率越高越接近「平均正确、毫秒级有突发」。

```bash
$ tc qdisc add dev eth0 root handle 1: tbf rate 100mbit \
      burst 32k latency 50ms
$ tc -s qdisc show dev eth0
qdisc tbf 1: dev eth0 root refcnt 2 rate 100Mbit burst 32Kb lat 50ms
 Sent 102400 bytes 200 pkt (dropped 0, overlimits 0 requeues 0)
 backlog 0b 0p requeues 0
```

上面这条命令创建的是一个每秒 100mbit、桶容量 32KB、最多排队 50ms 的令牌桶，输出里的 `overlimits` 表示报文因为令牌不够而被延迟或调度受限的次数，`dropped` 才是真正的丢包。

`tbf` 还有一个内层队列，不挂内层时它自己的队列行为接近 `bfifo`，挂了 `sfq` 之类的内层 qdisc 之后，`limit` 与 `latency` 就不再生效，排队空间由内层 qdisc 决定，这是配完发现延迟不受控的常见原因。

`netem` 不是用来限速的，而是在队列层人为制造延迟、抖动、丢包、重复、乱序与包损坏，让实验室复现弱网环境，`delay` 支持抖动与相关性，`loss` 支持随机丢包与马尔可夫链，`seed` 让随机事件可复现。

它的边界同样明确：不要在生产出口上挂 `netem` 做优化，不要用它替代交换机做长期带宽管理，也不要把它叠在同一个 qdisc 上制造复杂重排。

做 TCP 性能测试时，man 页专门建议把 `netem` 挂在接收侧的入向或者接收端 `ifb` 上，因为发送侧的 TCP Small Queues 会掩盖它想模拟的排队效果。

我们把视线从限速挪到测试上，下面这条命令在 `eth0` 的出口上制造 50ms 到 100ms 的延迟、1% 的随机丢包与 0.1% 的损坏，`seed` 让每次实验的结果可以复现。

```bash
$ tc qdisc add dev eth0 root netem delay 50ms 50ms 25% \
      loss 1% corrupt 0.1% seed 42
```

这条命令的输出里 `delay` 会带一个均匀或正态分布，`loss` 与 `corrupt` 各自按百分比作用于通过队列的报文，`seed` 固定之后同样的输入会得到同样的损伤模式，便于对比不同内核参数下的协议行为。

`netem` 的参数保存在 skb 的控制块里，与其他 qdisc 组合时可能不工作，而且按包长计算的速率精度受内核时钟粒度影响，所以它只适合做实验，不适合拿来当生产带宽管理工具。

还有一个常被忽略的选型问题，`fq_codel` 的 `target` 与 `interval` 是按常见互联网 RTT 量级选的，如果这条链路本身的基线 RTT 是几百毫秒，保持默认的 5ms 与 100ms 可能过于激进，表现为吞吐上不去，此时应先把链路特性量出来再决定是调参数还是换队列。

同样地，`fq` 在纯转发场景里拿不到本地 socket 的流信息，只能用哈希兜底，`orphan_mask` 用来防止伪造流占满槽位，所以它在网关上做流公平的价值会打折。

无类 qdisc 到这里就覆盖得差不多了，它们解决的是「一条管道怎么排队、要不要主动丢、要不要故意弄坏」，而一旦你的问题是「几条业务共享一条出口、各自保底多少、空闲带宽怎么借」，就必须进入有类的树结构。

## 一棵树分带宽：htb 的类、rate 与 ceil

有类 qdisc 的代表是 `htb`（Hierarchical Token Bucket，层次令牌桶），它把出口带宽切成一棵可以嵌套的树，树上只有三种对象：根 qdisc、类（class）与类里的叶子 qdisc。

先看它的形状，下面这张图里根 qdisc 挂在设备上，根类承载整棵树的总额度，子类各自声明自己的保底与上限，真正决定报文怎么排队的叶子 qdisc 挂在类的下面。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    R["root qdisc<br/>handle 1: default 10"] --> G["根类 1:1<br/>rate 1gbit ceil 1gbit"]
    G --> A["类 1:10<br/>rate 500mbit ceil 1gbit prio 2"]
    G --> B["类 1:20<br/>rate 300mbit ceil 1gbit prio 1"]
    G --> C["类 1:30<br/>rate 100mbit ceil 200mbit prio 3"]
    A --> A1["叶子 qdisc 110:<br/>fq_codel"]
    B --> B1["叶子 qdisc 120:<br/>fq_codel"]
    C --> C1["叶子 qdisc 130:<br/>fq_codel"]
    FLT["过滤器<br/>按端口或 fwmark 指向某个类"] -.->|"命中则跳过 default"| B
    G -.->|"空闲带宽借给子类，上限是 ceil"| C
    classDef q fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef c fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef leaf fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class R,G,FLT q
    class A,B,C c
    class A1,B1,C1 leaf
```

从上图不难看出，根 qdisc 决定未分类流量默认进哪个类，类决定保底与可借用的上限，叶子 qdisc 决定进入这个类的报文怎么排队，三层各司其职，缺一层都会让配置出现难以解释的行为。

第一层是根 qdisc，类型 `htb`，带一个 `handle`（通常写 `1:`）与一个 `default`，`default` 指定没有被任何过滤器命中的流量默认进哪个类。

第二层是类，每个类有自己的 `classid`、`rate`、`ceil`、`prio`、`quantum`、`burst`、`cburst`，它既可以从父类那里分到带宽，也可以把自己的空闲带宽借给兄弟类。

**`rate` 描述的是保底，`ceil` 描述的是上限，两者之间的差额就是允许借用的空间。**

第三层是类里的叶子 qdisc，默认是 `pfifo`，可以换成 `fq_codel`、`sfq` 或者 `netem`，这也是把带宽分配与队列算法分开配置的地方。

HTB 的树负责分配带宽，叶子 qdisc 负责排队，这两件事必须分开配置。

理解了形状，我们来看一份可以直接照抄的配置，它把一块千兆出口切成三类：443 端口的业务保底 500mbit 并且可以借到满，8080 端口的内部调用保底 300mbit 也可以借，其余流量兜底保底 100mbit、最多 200mbit。

```bash
# 1. 根 qdisc：1: 是 handle，default 10 表示没被过滤器命中的包进 1:10
tc qdisc add dev eth0 root handle 1: htb default 10

# 2. 根类：把物理出口的总量写进来，所有子类的 rate 之和不应超过它
tc class add dev eth0 parent 1: classid 1:1 htb rate 1gbit ceil 1gbit

# 3. 三个子类：rate 是保底，ceil 是借用上限，prio 是同层轮转的先后
tc class add dev eth0 parent 1:1 classid 1:10 htb rate 500mbit ceil 1gbit prio 2
tc class add dev eth0 parent 1:1 classid 1:20 htb rate 300mbit ceil 1gbit prio 1
tc class add dev eth0 parent 1:1 classid 1:30 htb rate 100mbit ceil 200mbit prio 3

# 4. 叶子 qdisc：htb 只管分配，排队算法交给 fq_codel
tc qdisc add dev eth0 parent 1:10 handle 110: fq_codel
tc qdisc add dev eth0 parent 1:20 handle 120: fq_codel
tc qdisc add dev eth0 parent 1:30 handle 130: fq_codel

# 5. 过滤器：把命中条件的包指向具体类，没命中就走 default
tc filter add dev eth0 parent 1: protocol ip prio 1 u32 match ip dport 443 0xffff flowid 1:10
tc filter add dev eth0 parent 1: protocol ip prio 2 u32 match ip dport 8080 0xffff flowid 1:20
```

第一步建根，`default 10` 是兜底类的编号，这里最常见的错误是把兜底类编号写成了一个不存在的类，后果是所有未分类流量找不到去处而被丢弃，配完立刻断网的现象多半出在这一步。

第二步建根类，`parent 1:` 指根 qdisc 本身，`classid 1:1` 是给它起名，根类的 `rate` 应当等于物理出口带宽，写小了会让整棵树的总量被压住，写大了则会让借用关系失真。

第三步建子类，`prio` 只在同一层竞争时才起作用，数字小的先被服务，它并不是严格优先；这里故意不写 `burst`，因为 iproute2 会按 `rate` 除以 HZ 再加 MTU 算出一个默认值，手工写一个比它还小的数是最常见的自伤。

`ceil` 决定借用上限，`quantum` 不写时按 `rate` 除以 `r2q` 推算，`rate` 之和留出的余量让父类有余地应对突发，这份配置的三条 `rate` 加起来是 900mbit，给根类留了 100mbit 的余量。

第四步给每个类挂叶子 qdisc，这一步必须做，因为默认的叶子是 `pfifo`，它在每个类内部仍会堆延迟，换成 `fq_codel` 才能让每个类内部也享受主动队列管理。

第五步挂过滤器，`u32` 的匹配写法以 `tc-u32(8)` 为准，`0xffff` 是掩码，表示十六位全比；工程上更常见的做法是用 nftables 或 iptables 打 `fwmark`，再用 `fw` 分类器匹配标记，这样规则集中在一处管理。

如果走 `fwmark` 路线，过滤器会写成 `tc filter add dev eth0 parent 1: protocol ip prio 1 handle 10 fw flowid 1:10`，前面的 `nft` 规则负责给不同业务打上不同的 mark，`tc` 只负责按 mark 分类。

配置完成后可以用下面三条命令验证，第一条看根 qdisc 与各叶子 qdisc，第二条看每个类的分配、借用与丢弃，第三条看过滤器是否命中了预期的类。

```bash
$ tc -s qdisc show dev eth0
$ tc -s class show dev eth0
$ tc filter show dev eth0 parent 1:
```

`tc -s class show` 在 `htb` 上的输出，除了 `rate`、`ceil`、`prio`、`quantum` 这些配置值，还有几个只在 `htb` 上出现的统计：`lended` 是借给别人的量，`borrowed` 是从别人那里借来的量，`tokens` 与 `ctokens` 是两个令牌桶的当前余量。

判读方式是横着比：某个类的 `borrowed` 长期为正、`tokens` 经常见底，说明它在靠借用跑；某个类的 `overlimits` 持续增长而 `borrowed` 为零，说明它被自己的 `rate` 卡住，要么调大 `rate`，要么把不该进这个类的流量分出去。

我们来看一眼 `htb` 类统计的实际形态，下面这段输出经过删减，只保留与借用相关的字段，数值与字段顺序以本机 iproute2 为准。

```text
$ tc -s class show dev eth0
class htb 1:10 parent 1:1 leaf 110: prio 2 rate 500Mbit ceil 1Gbit
 Sent 734003200 bytes 512000 pkt (dropped 0, overlimits 0 requeues 0)
 rate 410Mbit 82000pps backlog 0b 0p requeues 0
 lended: 0 borrowed: 0 giants: 0
 tokens: 16384 ctokens: -32768
```

这段输出里的 `lended` 为零而 `borrowed` 也为零，说明这个类此刻主要吃自己的 `rate`，`tokens` 与 `ctokens` 则分别反映 `rate` 与 `ceil` 两个令牌桶的余额，余额长期贴着零而 `overlimits` 增长，就是在告诉你这个类的额度已经用完。

配置 `htb` 过滤器的优先级有一个实用原则，越具体的匹配放越靠前，越宽泛的匹配放越靠后，最后留一个 `default` 类兜底；如果多条过滤器都命中同一批流量，最终进入哪个类取决于优先级顺序，而不是你在命令行里写的先后。

还有一个容易忽略的细节，`htb` 的类可以继续嵌套，子类从父类的额度里再分，这种层次适合做「租户—业务—连接」的多级配额，但每多一层就多一层令牌桶计算与调度开销，层数不要贴着 8 层上限去设计。

`rate` 与 `ceil` 这组参数描述的是分配规则而不是限速规则，用 `tbf` 给某个业务限速 100mbit，你得到的是一条硬管道；用 `htb` 给同一个业务 `rate 100mbit ceil 1gbit`，你得到的是「保底 100mbit、空闲时可以跑满出口」的待遇。

前者是隔离，后者是共享，业务形态不同选法就不同，要严格封顶的租户与备份流用 `rate` 等于 `ceil`，绝大多数在线业务用 `ceil` 大于 `rate`，忙时保底、闲时抢跑。

这里还有一个容易混淆的名字：`htb` 的类有一个 `prio` 参数，而 `prio` 本身又是一个 qdisc 类型，两者含义相差很远。

`htb` 的 `prio` 只在同一层的多个类之间决定轮转次序，数字小的先被尝试出队，但 `htb` 带令牌桶与保底，优先级低的类不会因为优先级高的一直有包而彻底饿死；`prio` qdisc 则是把队列固定分成若干波段，出队时严格按波段序号试，高波段没包才看低波段，它自己从不延迟报文。

所以选型依据是「要不要保底」，要保底又要优先，用 `htb` 的 `prio` 参数；只要严格优先、不需要保底，用 `prio` qdisc；两者的组合也常见，把外层 `htb` 用于分配带宽，类里挂一个 `prio` 叶子做严格优先。

`htb` 的层数也有上限，源码里 `TC_HTB_MAXDEPTH` 是 8，每一层可选择的优先级位是 8 个，配深层嵌套之前心里要有数，叶子 qdisc 再往下嵌套也会受到这些结构约束。

讲到多队列网卡，就必须提醒一个常见的坑：现代网卡的发送队列数往往等于 CPU 核数或中断向量数，根 qdisc 因此是 `mq`，它把每个硬件队列映射成一个子 qdisc。

`mq` 本身不做排队，也不跨队列共享令牌桶，在它上面直接写一份 `htb` 根，报文会按哈希分散到各个硬件队列，每个子 qdisc 各自计数，结果就是「限速看起来生效但不准」。

要让总带宽被一个树结构管住，要么把发送队列收敛到一个，要么用 `mqprio` 之类的结构把策略下沉到队列映射上，具体怎么选取决于网卡驱动与交换机是否支持对应的硬件队列配置。

`htb` 还支持把整形算法下推到硬件（`offload` 选项），但这需要驱动与设备都支持，不支持时这个选项会直接失败而不是静默降级，软件 `htb` 在极高包率下的每包开销会成为瓶颈，万兆以上出口要把这一点提前算进 CPU 预算。

`htb` 的精度同样受时钟节拍约束，`tc-htb(8)` 的注解给了与 `tbf` 同源的分析：`ceil` 速率的上限取决于每个节拍能发多少 `burst` 字节，默认 `burst` 随 `rate` 一起缩放，所以单纯把 `rate` 调高不会被这条限制卡住。

会踩坑的是手工指定了一个固定的小 `burst` 再去调高 `rate`，速率越高越不达标，这也是我把 `burst` 交给默认值的原因。

HTB 并没有让链路变快或者变慢，它做的是在报文离开主机之前，按一棵树上的额度决定谁先走、谁可以多走。

关于网卡侧的多队列、offload 与 `ethtool` 读数，我在 [[Linux/网络转发与虚拟网络/11 网卡特性与链路聚合——offload、bond 与 ethtool 读数|网卡特性与链路聚合]] 里已经讲过，这里只强调它与 `htb` 的配合：先看清 `tc qdisc show dev eth0` 里是不是一棵 `mq` 树，再决定你的限速挂在哪一层。

最后补一条边界，`htb` 挂在 `root` 上改的永远是发送方向，这一点与所有 qdisc 相同，而当你需要限制的是进来的流量时，就绕不开 `ingress`、`clsact` 与 `ifb` 这一套结构。

## 入向没有队列：ifb 与重定向的代价

既然入向没有队列，那为什么我们仍然能在很多方案里看到「入向限速」这个词呢，答案是先把入向流量变成另一块设备的出口流量，让它在那个设备的队列里排队。

**入向没有队列，想把入向流量排进队列，唯一的办法是先把它重定向到一块虚拟设备的出口。**

先说清楚为什么不能直接给 `eth0` 的 `ingress` 挂 `htb`，`htb` 是需要出队循环的调度器，它的 `enqueue` 把包放进某个类的队列，它的 `dequeue` 从树上挑一个类取出一个包，而驱动这个循环的 `__qdisc_run()` 绑定在设备的发送队列上。

入口侧没有这个循环，`ingress` 与 `clsact` 的 `Qdisc_ops` 里既没有 `enqueue` 也没有 `dequeue`，它们的初始化函数还会直接拒绝一切不是挂在 `TC_H_INGRESS`（`0xFFFFFFF1`，也就是 `parent ffff:fff1`）位置上的挂载。

所以在命令层面，「在入口上挂 `htb`」通常有两种失败方式，第一种是显式指定入口父节点，命令直接报错，因为入口位置只接受过滤器，不接受有类 qdisc。

第二种更隐蔽：漏写了父节点，敲成 `tc qdisc add dev eth0 root handle 1: htb`，命令成功，但改的是出口根 qdisc，你以为在限制进来的流量，实际限制的是发出去的流量，方向反了现象自然对不上。

这类配置在排查时表现为「限速配了，入向带宽没变，出口业务却慢了」，看到这个组合就该去 `tc qdisc show dev eth0` 确认 `htb` 到底挂在哪儿。

绕道的办法是把入向报文重定向到一块虚拟设备的发送路径上，这个虚拟设备是 `ifb`（Intermediate Functional Block），它有自己的发送队列，因此可以挂 `htb` 与叶子 qdisc。

```bash
# 第 1 步：准备一块 ifb 设备
modprobe ifb numifbs=1
ip link set dev ifb0 up

# 第 2 步：在 ifb0 的出口上挂真正做限速的 qdisc
tc qdisc add dev ifb0 root handle 1: htb default 10
tc class add dev ifb0 parent 1: classid 1:1 htb rate 100mbit ceil 100mbit
tc class add dev ifb0 parent 1:1 classid 1:10 htb rate 100mbit ceil 100mbit
tc qdisc add dev ifb0 parent 1:10 handle 110: fq_codel

# 第 3 步：在 eth0 上挂入口钩子，clsact 同时提供 ingress 与 egress 两个钩子
tc qdisc add dev eth0 handle ffff: clsact

# 第 4 步：把 eth0 的入向流量重定向到 ifb0 的出口
tc filter add dev eth0 ingress matchall action mirred egress redirect dev ifb0
```

这四步的顺序有讲究，前两步准备设备与真正做限速的 qdisc，第三步挂入口钩子，第四步才让流量改道，写成别的顺序会让过滤器找不到目标设备或者把策略挂在不存在的树上。

第四步里的 `matchall` 是「匹配所有报文」的分类器，老版本 iproute2 里等价写法是 `u32 match u32 0 0`；`mirred` 的 `egress` 指的是报文出现在目标设备的哪个方向，这里要求它出现在 `ifb0` 的出口方向，才会经过 `ifb0` 的出口 qdisc。

方向参数必须对齐，写成 `ingress redirect dev ifb0` 就绕过了 `ifb0` 的出口队列，限速不会生效；要按源地址或端口区分不同来源，就在 `ifb0` 的类树上加类与过滤器，`eth0` 上的过滤器只负责「要不要重定向」的判断。

把这几步在内核里发生的事情画出来，你就能看清这条绕道路径的全貌。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["eth0 收到报文<br/>__netif_receive_skb_core()"] --> B["ingress 钩子<br/>sch_handle_ingress()"]
    B -->|"判决 redirect"| C["mirred 动作<br/>tcf_mirred_forward() 调 dev_queue_xmit()"]
    C --> D["报文进入 ifb0 的出口<br/>经过 ifb0 的 htb 与叶子 qdisc"]
    D --> E["ifb0 的 ndo_start_xmit<br/>ifb_xmit()"]
    E --> F["塞进每队列的 backlog<br/>调度 tasklet"]
    F --> G["tasklet 里 netif_receive_skb()<br/>报文重新进入收包路径"]
    G --> H["此时它以 ifb0 为入口<br/>继续走协议栈"]
    B -->|"判决放行"| H
    B -->|"判决丢弃"| I["kfree_skb()"]
    classDef in fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef q fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef out fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A,B,C,I in
    class D,E,F q
    class G,H out
```

如上图所示，报文在 `eth0` 的入口钩子上被判决重定向之后，并没有直接进入协议栈，而是先走了一遍 `ifb0` 的出口队列，再从 `ifb0` 的“发送”函数绕回收包路径，这正是入向流量能排队的原因。

关键在最后一跳，`ifb_xmit` 并不把报文交给硬件，而是塞进每个队列的接收队列，由一个 tasklet 调用 `netif_receive_skb()` 把它重新送回收包路径，所以 `ifb` 的「发送」在效果上等价于「从这块虚拟设备收进来」。

这个设计让重定向后的报文既能先经过 `ifb` 的出口队列，又能以「收到了一个包」的身份继续走协议栈，本机转发与本地投递都不受影响，代价是路径变长。

`ifb` 还有两处保护，它的发送函数只接受确实被重定向过来的报文，检查 skb 的重定向标记与入口设备号，否则直接丢弃并计数；它的队列长度是 32 而不是常见的 1000，这个数字来自驱动源码里的 `TX_Q_LIMIT`，队列满了就停住发送队列，把压力回传给上游。

`mirror` 复制，`redirect` 偷走，写错一个词，限速就会作用在一份不存在的副本上。

`mirred` 的两个动作词经常被混：`egress` 与 `ingress` 指报文出现在目标设备的哪个方向，`mirror` 与 `redirect` 指对原报文的处理，前者让原报文继续走自己的路，后者让原路径上不再有它。

用 `mirror` 接到 `ifb` 上，你会得到「原流量照常通过，`ifb` 上还多一份副本」的效果，限速只作用在副本上，对真实流量毫无影响；反过来 `mirror` 的正确用途是把流量复制到一块 `dummy` 设备或专门的镜像口做分析。

两条限制要记住，内核把重定向的嵌套层数限制在 4 层以内以防止环路，不要把流量从一个 `ifb` 再重定向到另一个 `ifb`，`tc-mirred(8)` 明确写了这样做会导致报文全部被丢，同设备同方向的重定向也会被内核直接拒绝。

讲完怎么做，接下来要算代价，第一层代价是路径变长，原本一个包从 `eth0` 收进来直接走协议栈，现在多了一次 `dev_queue_xmit()`、一次 tasklet 调度、一次 `netif_receive_skb()`，包率越高这笔开销越明显。

这条路径上还有 `ifb0` 的 qdisc 入队出队，万兆线速下只用软件 `ifb` 做入向限速很容易先把 CPU 吃满，而不是先把带宽限住，规划容量时要把这部分开销算进去。

第二层代价是有效性，限的是「别人发给你的流量」，当这些包到达 `eth0` 时它们已经在路上了，发送端的拥塞窗口已经按它以为的带宽涨过，链路上的设备也把突发放了出来。

入向限速只能丢，不能挡，它通过丢包让上游 TCP 间接降速。

对 TCP 来说，入向限速生效需要几个往返时延，因为发送端要先看到丢包才减窗；对 UDP 来说这就是纯丢包，没有反馈回路，速率由发送端决定，你这边只能丢。

第三层代价是诊断变复杂，抓包位置、统计口径都会因为多了一次重定向而改变，`eth0` 上的计数与 `ifb0` 上的计数不再对应同一批包，排查时需要三个位置一起看：`eth0` 的入口过滤器统计、`ifb0` 的 qdisc 统计、两端设备的 `ip -s link`。

抓包看到的是重定向之前还是之后，属于下一篇 [[Linux/网络转发与虚拟网络/13 抓包与故障定位——抓不到包说明什么|抓包与故障定位]] 的范围；这里先记住，入口重定向会改变报文的路径与统计位置，却不会改变它的方向。

回到容器场景，Pod 的流量在宿主机上通常经过 veth、网桥或路由，Pod 发给外面的报文在宿主机侧 veth 上是入向，要限制它就绕不开 `ifb`；外面发给 Pod 的报文在宿主机侧 veth 上是出向，可以直接在那一端挂 qdisc。

这也解释了为什么云原生网络插件里经常看到 `ifb` 设备，很多 CNI 的带宽插件就是在这个方向上用 `ingress` 重定向加 `ifb` 的出口 qdisc 来实现 Pod 出向限速的，具体实现随版本与插件而异，判断时以 `tc qdisc show` 与 `tc filter show` 的实际输出为准。

很多人在容器里看到 `noqueue` 就认为「内核不让容器限速」，其实只是默认配置如此，你可以在容器内替换根 qdisc，也可以在宿主机侧另一端配置，关键是先分清方向与命名空间。

如果你在排查容器网络，`ip -d link` 与 `ip netns` 可以帮你确认设备归属，veth 的两端关系我在 [[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 里已经拆过，这里不再重复。

清理这些配置时要倒着来，先删过滤器与入口钩子，再删 `ifb` 上的 qdisc 与设备，否则残留的过滤器和类会让下一次配置出现「父节点不存在」的报错。

```bash
$ tc qdisc del dev eth0 clsact
$ tc qdisc del dev ifb0 root
$ ip link set dev ifb0 down
```

删除 `clsact` 会把它挂着的所有 ingress 与 egress 过滤器一起清掉，只删某一条过滤器时要用 `tc filter del dev eth0 parent ffff: protocol all pref ...`，操作前先用 `tc filter show dev eth0 ingress` 确认自己删的是哪一条。

更稳妥的做法是在宿主机侧 veth 上只做入向重定向，把分业务的类树统一放在 `ifb` 上，这样容器的网络命名空间即使重建，策略树还在宿主机侧，只需要在 veth 重新创建后补一条重定向规则即可。

不过这样做要留意一个前提，veth 在创建时通常会继承 `txqueuelen` 的默认值，但 `ifb` 设备的队列长度由驱动决定，重定向路径上的这两段容量与丢包点是分开的，限速不生效时要逐段看 `tc -s qdisc` 与 `ip -s link` 的计数。

## 限速改变了什么：排队、丢包与拥塞控制

讲到这里，命令与结构都已经齐了，最后我们要回答一个更根本的问题：用 `tc` 限速，到底改变了什么，为什么很多时候限速之后吞吐反而比设定值更低。

**`tc` 限速并没有把链路变慢，它只是让报文等待或者消失，然后把这个结果交给 TCP 的反馈回路。**

先区分两个动作，整形（shaping）让包等，代价是延迟；丢弃（dropping）或限速判定（policing）让包消失，代价是重传与拥塞控制，`tbf`、`htb` 是整形器，`ingress` 过滤器上的 `police` 是丢弃型。

很多人把「限速到 10mbit」理解成链路带宽变成了 10mbit，但站在 TCP 的角度，它看到的不是带宽变小，而是发出去的一部分包消失了。

TCP 的拥塞控制把丢包解释为拥塞信号，于是减小拥塞窗口、降低发送速率、触发重传，最终吞吐稳定在某个低于 10mbit 的水平上，因为丢包本身也在消耗带宽。

用 UDP 传同样的流量，你看到的是直接的丢包率，应用要么自己实现重传与速率自适应，要么接受数据缺失，所以评估限速效果时不能只看「带宽有没有降下来」，还要看丢包率、重传率与延迟。

限速之后吞吐低于设定值，先查令牌桶与队列长度，再查丢包与拥塞控制的相互作用。

第一是令牌桶容量不足，`tbf` 的 `burst` 与 `htb` 类的 `burst` 小于一个节拍能进的令牌量时，令牌被浪费，可用速率低于设定值，同时排队的包因为凑不满令牌而超时被丢，证据是 `dropped` 在涨而平均速率明显低于 `rate`。

第二是队列长度不足，令牌桶后面那段队列（`latency` 或 `limit`，或者内层 qdisc 的 `limit`）如果只够装几毫秒的流量，任何突发都会立刻溢出，`tbf` 于是变成「丢包器」，证据是 `backlog` 长期贴着上限、`dropped` 与突发同步增长。

第三是丢包与拥塞控制的相互作用，上面两条造成的丢包会被 TCP 当成拥塞，窗口一降吞吐下降，窗口恢复需要时间，而限速本身又把恢复速度压得更慢，三者叠加就是「限得越狠，实际跑得越低，丢包还越多」。

反过来，如果 `dropped` 几乎为零、`overlimits` 在涨、`backlog` 稳定在低位，说明队列在正常工作，此时吞吐不达标的原因在别处，不该继续在 qdisc 上调。

这里还要提一下 ECN，它的思路是不丢包、改在 IP 头里打一个标记，让接收端把信号回传给发送端，发送端据此减窗，`fq_codel` 默认开启 `ecn`，`netem` 的 `loss` 也支持 `ecn` 变体。

ECN 的收益是明显的，没有重传，没有重传造成的额外带宽消耗，延迟控制的效果与丢包版本相当；它的前提是对端也支持并把标记回传，路径上任何一跳把带标记的包丢掉或清掉标记，这套机制就退化回丢包。

所以在混合环境里 ECN 的实际效果因路径而异，`ecn_mark` 计数在涨但吞吐没有变化，往往说明标记没有走完一个往返，发送端根本没收到反馈。

接下来看观测，`tc -s qdisc show dev eth0` 回答的是队列层面发生了什么，输出分成配置与统计两段，配置里有 `limit`、`target`、`interval`、`flows`，统计里有 `Sent`、`dropped`、`overlimits`、`requeues`、`backlog`。

读这段输出的顺序是先看「丢还是等」，也就是 `dropped` 与 `overlimits` 的比例；再看 `backlog` 是否长期大于零，判断队列是否持续被填满；最后看 `requeues` 与 `maxpacket`，判断瓶颈是在驱动侧还是在队列侧。

需要明确的是，`pfifo(8)` 的 man 页专门说明被丢弃、未被发送的包只出现在括号里，不计入 `Sent`，所以 `Sent` 与 `dropped` 是两套独立计数，不能相减得出「应该发出多少」。

第二个观测点是 `tc -s class show dev eth0`，它只在有类 qdisc 上有意义，回答的是「哪个类在借用、哪个类被自己的配额卡住」，`htb` 的每个类会打印 `lended`、`borrowed`、`tokens`、`ctokens` 以及该类范围的 `Sent`、`dropped`、`overlimits`。

第三个观测点是 `ip -s link show eth0`，它给出设备层的收发计数，TX 段的 `dropped` 聚合了出口链路上被丢弃的包，包含队列放不下而被丢的部分，但它的口径随内核版本与统计位置有差异，不能与 `tc` 的 `dropped` 一一对应。

把整形、丢包、拥塞控制与业务观测放在一条环路上，你会看到吞吐与延迟并不是由 qdisc 单方面决定的，而是发送端、队列与接收端三者反复调整的结果。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S["发送端 TCP<br/>拥塞窗口 cwnd"] --> Q["出口 qdisc<br/>排队 / 整形 / AQM"]
    Q -->|"队列满或停留超时"| D["丢弃或 ECN 标记"]
    D --> R["接收端<br/>回 ACK 或回显 ECN"]
    R -->|"一个往返之后"| S
    Q -->|"排队深度决定延迟"| L["业务观测到的 RTT 与吞吐"]
    L -.->|"窗口调整改变发送速率"| S
    classDef sender fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef queue fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef recv fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class S sender
    class Q,D queue
    class R,L recv
```

如上图所示，qdisc 处在这个反馈环路的中间，它做的每一次延迟与丢弃都会在一个往返之后回到发送端，而发送端按窗口与拥塞算法做出的反应又会改变队列的深度，这就是为什么单独盯住 `tc -s qdisc` 的一个瞬时数字往往得不出结论。

如果要把这个环路的反应看清楚，可以配合 `ss -ti` 观察 `retrans`、`rtt`、`cwnd` 与 `bytes_acked` 的变化，用 `iperf3` 做对照吞吐，再回到 `tc -s qdisc` 确认队列侧的丢包与延迟，三份证据落在同一时间窗里，才能判断瓶颈是在发送端、队列还是接收窗口。

不同内核版本的默认 qdisc、`fq_codel` 的默认参数、`htb` 的统计字段与 `tc` 的打印格式都可能略有差异，文章里的默认值以 iproute2 与内核文档为准，落地前请在目标机器上用 `tc -s qdisc show`、`tc -s class show` 与 `man` 页核一遍。

下面这张表把四个计数的常见组合与下一步动作放在一起，现场可以按行对照，表格只做判读提示，真正的结论仍然要回到代码路径与配置里确认。

| 现象组合 | 说明什么 | 下一步看什么 |
| :--- | :--- | :--- |
| `dropped` 涨，`overlimits` 不涨 | 超过队列容量被尾丢，qdisc 没有在做整形 | `limit`、`txqueuelen`、突发是否超出预期 |
| `overlimits` 涨，`dropped` 很少 | 超配额被整形延迟，不是丢包 | 属正常工作状态，改看延迟与 `backlog` |
| `backlog` 长期大于零 | 队列持续被填满，瓶颈在出口 | 队列是否过深、是否需要 AQM、上游是否真限住了 |
| `requeues` 涨 | 报文被反复塞回，设备侧来不及取 | 网卡队列、中断与 NAPI、offload 设置 |
| `drop_overlimit` 涨，`ecn_mark` 为零 | 是容量不足的尾丢，不是 AQM 起作用 | 调 `limit` 或查出流量突发的来源 |
| `ecn_mark` 涨，`dropped` 很小 | AQM 在用标记代替丢弃 | 对端是否回传 ECN，否则标记无效 |
| `tc` 无丢弃，`ip -s link` 的 TX `dropped` 涨 | 丢在 qdisc 之前或之外 | 出口钩子的 netfilter 规则、设备状态 |
| 所有计数都干净但速率不达标 | 瓶颈不在本机 qdisc | 上行链路、交换机、云平台带宽限制 |

这张表的用法是先看丢包在谁的账上，再决定往哪个方向查；如果所有计数都很干净而速率不达标，瓶颈往往不在本机 qdisc，而在上行链路、交换机或云平台的带宽限制上。

再说一个容易忽略的位置问题，限速可以放在四个完全不同的层次上：应用自己控速、主机 qdisc、交换机与路由器、云平台带宽控制，它们的覆盖面、CPU 代价与可见性差得很远。

应用层最准，因为发送速率的决定权就在发送方，没有任何排队与丢包，但它只对自有应用有效，第三方组件、系统调用、协议栈自身的流量一概管不住。

主机 qdisc 覆盖面完整，能管住这台机器的所有出口流量，代价是每包都要过一遍队列逻辑，而且只在这台机器上是权威，多台机器同时发包时瓶颈可能在交换机上，主机的限速只是把问题挪了个位置。

交换机与路由器上做最有效，既不占主机 CPU，又能按端口与队列真限，但需要网络设备的控制权，排障时主机侧看不到丢包发生在哪里；云平台的带宽控制最省事，代价是完全不可见，你只能看到带宽被压住了，看不到包在哪一层被丢。

**限速的位置越靠近发送源，反馈越直接；越靠近链路中间，能看到的证据越少。**

选型可以从四个问题出发：要限谁、精度要求多高、CPU 预算多少、有没有网络设备的控制权，答案基本就定了；其中「精度要求到单连接」这一行最容易被用错，主机 qdisc 的流级精度取决于它能否按流分流。

`fq` 与 `fq_codel` 按哈希分流，哈希碰撞会让两条流共用一个槽；`htb` 只能按过滤器命中的类区分，同一类里的连接共享配额，要真做到单连接限速，只有应用层自己控速最可靠。

最后把几个常见误区收拢一下：在 `ingress` 上直接挂 `htb`，改的可能是出口根；把需要限速的流量 `mirror` 到 `ifb`，限速作用在副本上；`burst` 设得太小，实际速率远低于设定；把 `tc` 限速当成平滑降速，忽略了丢包与拥塞控制的反馈。

还有一个工程上的边界，`tc` 的配置是内核态对象，重启后不会自动恢复，生产上要靠 systemd unit、网络配置脚本或 CNI 插件把它落到启动流程里，容器场景下还要考虑 Pod 重建后 veth 名字变化，策略能不能跟着设备重建。

关于主机出口的限速如何与 TCP 拥塞控制、缓冲区参数一起调，我在 [[Linux/网络协议栈与套接字/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化|TCP 性能调优]] 那一篇里已经讲过；关于 `ss`、`perf` 与 eBPF 如何进一步验证延迟与丢包位置，可以配合 [[Linux/性能工程/08 网络性能调优与基准测试——sysctl、iperf3 与协议栈观测|网络性能调优与基准测试]] 一起看。

讲到这里，一条报文在出口从进入到离开的完整旅程，以及它可能等待、被丢弃或者被重定向的几种命运，我已经为你铺开了。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 网络出口的排队规则 qdisc，以及无类、有类与入口钩子这三种结构的工作方式与边界。

回顾整条主线，我们先沿着 `dev_queue_xmit()` 到 `ndo_start_xmit()` 的发送路径，找到了 qdisc 在协议栈与驱动之间的确切位置，说明了 `txqueuelen` 只是队列长度的默认来源，也解释了入口侧为什么只有过滤器而没有队列。

随后我们把 qdisc 分成无类、有类与入口钩子三类，沿着 `pfifo_fast`、`fq_codel`、`fq`、`tbf` 与 `netem` 看清了尾丢、主动队列管理、按流排队与人为损伤各自的取舍。

接着我们把 `htb` 拆成根 qdisc、类与叶子 qdisc 三层，讲清了 `rate` 与 `ceil` 的保底与借用关系，也指出了多队列设备上 `mq` 根带来的分账问题；然后我们绕进 `ifb`，用四步命令把入向流量重定向成虚拟设备的出口流量，并交代了 `mirror` 与 `redirect` 的差别与路径变长的代价。

**qdisc 的本质，是内核在报文离开主机之前给它安排的一段可编程的等待，限速、优先级与公平性都是这段等待的副产品。**

最后我们把它与 TCP 拥塞控制接上，理解了 `tc` 限速不是把带宽变小，而是通过排队、丢包与 ECN 标记参与发送端的反馈回路，也说明了吞吐低于设定值时应该先查令牌桶、队列长度还是拥塞控制。

在下一篇文章中，我会把视角转到抓包，看看当报文真正消失时，我们怎样沿着抓包点一层层判断它丢在了哪里，以及为什么「抓不到包」本身就是一条重要的证据。

## 参考资料

- `tc(8)` man 页（iproute2）：整形、限速判定与丢弃的划分，`ingress` 与 `clsact` 的定义，<https://man7.org/linux/man-pages/man8/tc.8.html>
- `tc-htb(8)` man 页：`rate`、`ceil`、`burst`、`cburst`、`quantum`、`r2q`、`default` 的语义与借用关系，<https://man7.org/linux/man-pages/man8/tc-htb.8.html>
- `tc-tbf(8)` man 页：`rate`、`burst`、`latency`、`limit` 的语义与令牌桶容量的下限判据，<https://man7.org/linux/man-pages/man8/tc-tbf.8.html>
- `tc-fq_codel(8)` 与 `tc-fq(8)` man 页：`limit`、`flows`、`target`、`interval`、`ecn`、`pacing` 的默认值，<https://man7.org/linux/man-pages/man8/tc-fq_codel.8.html>
- `tc-netem(8)`、`tc-pfifo(8)`、`tc-mirred(8)` man 页：延迟与丢包模型、`txqueuelen` 与 `limit` 的关系、`mirror` 与 `redirect` 的方向参数
- RFC 8289（CoDel）与 RFC 8290（The Flow Queue CoDel Packet Scheduler and Active Queue Management Algorithm），<https://www.rfc-editor.org/rfc/rfc8290>
- Linux 内核源码：`net/sched/sch_generic.c`、`net/sched/sch_htb.c`、`net/sched/sch_ingress.c`、`net/sched/sch_fq_codel.c`、`net/sched/act_mirred.c`、`drivers/net/ifb.c`、`net/core/dev.c`
- iproute2 源码：`tc/q_htb.c` 与 `tc/q_tbf.c`（未指定 `burst` 时的默认算法），<https://git.kernel.org/pub/scm/network/iproute2/iproute2.git>
