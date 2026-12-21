---
title: "07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP"
date: 2026-12-21
tags: [Linux, 网络, 内核, 性能优化, eBPF]
keywords: [NAPI, 软中断, 硬中断, ksoftirqd, RPS, RFS, RSS, XPS, GRO, GSO, TSO, ring buffer, XDP, AF_XDP, sk_buff, netdev_queue, BQL, TSQ, softnet_stat]
aliases: [Linux 网络包收发路径, NAPI 与软中断, XDP 原理, 网络收包路径, 网卡 ring 与中断]
---

# 07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP

**摘要：**

在上一篇文章中，我为你详细讲解了 [[Linux/网络协议栈与套接字/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化|TCP 性能调优]] 中的拥塞窗口、Nagle、延迟 ACK 与缓冲区，也说明了发送端决定「发多快、发多少」之后，数据还要经过 qdisc、驱动与网卡才能真正离开主机。今天这篇文章把镜头下沉到整个网络子系统的最前沿，沿着一个包从网卡 DMA 进入内存、再被送到 socket，以及从 socket 出发、最终被网卡发上链路的完整往返，拆开硬中断、软中断、NAPI、ksoftirqd、GRO、GSO、RPS、RFS、ring buffer 与 XDP 这些机制之间的分工。我们会先从 10 Gbps 线速下的包到达率算起，说明为什么「一包一中断」必然走向接收活锁，再沿着中断上半部、软中断、NAPI 轮询与预算、多队列与亲和性一步步展开，然后走一遍发送路径上的 qdisc、BQL、TSQ 与 tx ring，最后进入 XDP 的挂载点、三种模式与 AF_XDP 的内核旁路，并给出一条用 `mpstat`、`/proc/net/softnet_stat`、`ethtool -S` 与 `perf` 定位收包饱和的排查链。读完之后，你应当能够说清一个包在收发路径上经过了哪些队列与中断，以及当 `si` 打满、延迟毛刺或静默丢包出现时，应该先看哪一层。

## 一个包的旅程：从网卡 DMA 到 socket，再从 socket 回到网卡

在上一篇文章中，我们停在发送端的 qdisc 前面，讨论了拥塞窗口、发送策略与缓冲区如何决定一条连接的速度；但数据离开 qdisc 之后还要穿过驱动与网卡，接收端也要从网卡一路把它送回协议栈，今天我们就从这段最贴近硬件的路径开始。

先算一笔账：一块 10 Gbps 网卡在 64 字节最小以太网帧的线速下，每秒大约要处理 1488 万个包，折算下来平均每 67 纳秒就有一个包到达；如果每个包都触发一次硬件中断，而一次中断从响应、保存上下文到驱动处理要花几微秒，单核在一秒内能处理的中断次数远远跟不上这个到达率。

这个数量级的差距说明，现代网络路径首先是一个「如何把固定开销摊薄」的问题，而不是一个「如何把循环写得更快」的问题；摊薄的手段贯穿整条路径：中断合并把多个包攒成一次通知，NAPI 用一轮轮询批量收割接收环，GRO 把同一流的连续段合并成更大的 skb，GSO 与 TSO 把发送方向的大块数据延迟到网卡前再切分，XDP 则把完全不需要进入协议栈的包在 skb 分配之前就裁决掉。

把接收与发送两条路径放在一张图里，它们共享网卡、驱动与中断，但在队列结构上并不对称。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph RX["接收方向"]
      NICR["网卡 DMA<br/>写入物理页"] --> RXR["rx ring 描述符<br/>page_pool 复用"]
      RXR --> IRQ["MSI-X 硬中断<br/>只做确认与调度"]
      IRQ --> NAPI["NAPI poll<br/>按预算收割 rx ring"]
      NAPI --> GRO["GRO 聚合<br/>同流连续段合并"]
      GRO --> RPS["RPS 与 RFS<br/>可选的多核分发"]
      RPS --> STACK["协议栈<br/>IP 与 TCP 处理"]
      STACK --> SKQ["socket 接收队列<br/>sk_receive_queue"]
      SKQ --> APP["应用 recv 或 epoll 唤醒"]
    end
    subgraph TX["发送方向"]
      APP2["应用 send"] --> TCP["TCP 发送队列<br/>tcp_write_xmit"]
      TCP --> IP["IP 层与路由"]
      IP --> QD["qdisc 排队<br/>fq、fq_codel 或 pfifo_fast"]
      QD --> DRV["驱动 ndo_start_xmit<br/>BQL 与 xmit_more"]
      DRV --> TXR["tx ring 描述符"]
      TXR --> NICT["网卡 DMA 发送"]
      NICT -.->|"发送完成"| COMP["NAPI 或 NET_TX 软中断<br/>回收 skb"]
      COMP -.->|"sock_wfree 释放写内存"| TCP
    end

```

如上图所示，接收方向的主线是「DMA 写入、硬中断唤醒、NAPI 收割、GRO 聚合、协议栈处理、socket 排队」，发送方向的主线是「TCP 排队、qdisc 排队、驱动取包、tx ring 发送、完成回收」，两个方向在驱动与 NAPI 处汇合；**接收方向没有与 qdisc 对称的排队层，它的排队发生在硬件 rx ring 与 socket 接收缓冲区两端，中间是协议栈的直接处理。**

沿着接收方向走一遍，第一步发生在网卡与内存之间：驱动初始化时分配一批接收缓冲区，把每块缓冲区的 DMA 地址写进 rx ring 的描述符，网卡收到帧后通过 DMA 把数据写进缓冲区，再更新描述符的完成状态并触发一个 MSI-X 中断。

这个中断之所以只负责「通知」而不是「搬运」，是因为搬运已经由网卡 DMA 完成了；中断处理程序要做的事情可以压到很少：确认中断、关闭当前队列的后续中断、把对应的 NAPI 实例挂进当前 CPU 的轮询链表、唤醒 `NET_RX_SOFTIRQ`，然后立刻退出。

接下来，软中断里的 `net_rx_action()` 会遍历轮询链表，调用驱动注册的 `poll` 方法；驱动在 `poll` 里按照描述符的完成状态批量收割数据包，为每个包构建或者复用 `sk_buff`，把包交给 `napi_gro_receive()` 尝试聚合，最后把聚合后的 skb 送进 `netif_receive_skb()` 进入协议栈。

协议栈的入口 `netif_receive_skb_core()` 会处理 VLAN、bridge 与 `rx_handler` 等钩子，然后把包交给协议处理器，IP 层在 `ip_rcv()` 里做校验与路由判断，TCP 层在 `tcp_v4_rcv()` 里根据四元组找到对应的 `struct sock`，再在 `tcp_rcv_established()` 或慢路径里处理序号、窗口与数据入队；关于 `sk_buff` 如何穿过协议层，可以回看 [[Linux/网络协议栈与套接字/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机|TCP、IP 协议栈内核实现]]，关于 `struct sock` 与接收队列的记账，可以回看 [[Linux/网络协议栈与套接字/03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区|Socket 内核深度解析]]。

数据最终进入 socket 的 `sk_receive_queue`，当接收队列从空变为非空时，`sk_data_ready` 指向的 `sock_def_readable()` 会唤醒等在 socket 等待队列上的进程；如果应用用的是 `epoll`，这条唤醒会沿着 epoll 注册的回调把就绪事件放进就绪链表，`epoll_wait()` 因此返回，应用才能调用 `recv()` 把数据从内核缓冲区复制到用户空间，关于等待队列与事件通知的细节，可以回看 [[Linux/网络协议栈与套接字/04 epoll 深度解析——事件驱动 IO 的内核实现|epoll 深度解析]]。

发送方向的路径正好反过来，应用调用 `send()` 或 `sendmsg()` 之后，`tcp_sendmsg_locked()` 把用户数据复制或引用进 skb 并挂到 `sk_write_queue`，`tcp_write_xmit()` 在拥塞窗口、接收窗口与发送队列额度的约束下决定哪些段可以发出去，`tcp_transmit_skb()` 加上 TCP 头，IP 层再加上 IP 头并完成路由，随后 `dev_queue_xmit()` 把 skb 交给 qdisc。

qdisc 按照自己的排队规则决定哪个包先出队，驱动在 `ndo_start_xmit` 里把 skb 映射成 tx ring 上的描述符，网卡的 DMA 引擎从内存读出数据并发送到链路上；包发完之后，网卡通过发送完成中断或者 NAPI 轮询把描述符归还，驱动释放 skb，`sock_wfree()` 减少 `sk_wmem_alloc` 并在写内存降到阈值以下时调用 `sk_write_space()` 唤醒等待发送空间的进程。

接收与发送的很多数据结构是共用的，但它们的职责边界需要分清。

在真正落入环形缓冲区之前，驱动还要处理 DMA 的顺序与可见性：网卡把帧写进内存并更新描述符，CPU 在读取描述符与帧数据之间需要合适的内存屏障，否则可能看到「描述符已完成但数据还没写完」的假象；驱动里的 `dma_rmb()` 与描述符状态位配合，保证 CPU 读到完成状态时帧数据已经可见。

接收缓冲区的复用同样有成本，高包率下如果每个包都重新分配页面再释放，页分配器会成为瓶颈；现代驱动普遍使用 `page_pool` 缓存一批页面，在收包与发送完成之间循环复用，减少分配与 DMA 映射的开销，页池的大小与 NUMA 节点归属会直接影响收包路径的缓存命中。

```c
/* include/linux/netdevice.h 与 include/linux/skbuff.h，节选并简化 */
struct napi_struct {
    struct list_head poll_list;     /* 挂进每 CPU 的 softnet_data.poll_list */
    unsigned long state;            /* NAPI_STATE_SCHED 等状态位 */
    int weight;                     /* 本轮 poll 的预算参考值 */
    int (*poll)(struct napi_struct *, int budget); /* 驱动注册的收割函数 */
    struct net_device *dev;
};

struct sk_buff {
    struct sock *sk;                /* 归属的 socket，发送完成时用于释放写内存 */
    struct net_device *dev;         /* 收发的网络设备 */
    char *data;                     /* 当前协议头起点 */
    unsigned int len, data_len;     /* 总长度与页片段长度 */
    unsigned int truesize;          /* 实际占用的内存记账值 */
};
```

这段结构里，`napi_struct` 把「哪个设备、用哪个函数收割、本轮预算多少」打包在一起，`sk_buff` 则把数据在内存里的分布与归属关系记下来，`head` 到 `end` 之间是线性区，`data` 到 `tail` 之间是当前协议层看到的有效数据，超出线性区的数据通过 `skb_shared_info` 里的页片段引用。

理解了这两个对象，路径上的绝大多数分配与释放就能对上号：接收方向由驱动分配 skb 或从 `page_pool` 取出页面，经过 GRO、RPS 与协议栈，最后挂进 socket 队列；发送方向由 TCP 分配 skb，经过 qdisc 与驱动，最后由发送完成路径释放；每一次 `skb_clone()` 或引用计数变化，都在决定这块内存什么时候能回到页池或 slab。

协议栈入口之前还有一层协议分发与抓包钩子，`netif_receive_skb_core()` 会把包交给注册在设备上的 `rx_handler`，例如网桥会通过它接管需要转发的帧；同时内核会把包复制或引用一份交给 `ptype_all` 上的抓包程序，`tcpdump` 之所以能看到进入协议栈的帧，就是因为它通过 `AF_PACKET` 挂在了这条路径上，抓包本身也会消耗 CPU 与内存，排障时不要长期开着全量抓包。

实际机器上，你可以用几条命令看清自己面对的是哪一种网卡与哪一种队列配置。

```bash
$ ethtool -i eth0 | grep -E 'driver|version|firmware'
driver: ixgbe
version: 5.15.0-91-generic
firmware-version: 0x80000a1c
$ ip -s link show dev eth0
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc fq_codel state UP mode DEFAULT group default qlen 1000
    link/ether 52:54:00:12:34:56 brd ff:ff:ff:ff:ff:ff
    RX:  bytes packets errors dropped  missed   mcast
    9843201442 8123456 0 12 3 0
    TX:  bytes packets errors dropped carrier collsns
    4123009987 5234567 0 0 0 0
```

这段输出里，`driver` 告诉你用的是哪一家驱动，`qdisc` 显示 eth0 当前挂着 `fq_codel`，`RX` 里的 `errors`、`dropped`、`missed` 与 `TX` 里的 `dropped`、`carrier` 分别是接口层的错误与丢弃计数；这些数字粒度很粗，只能回答「网卡有没有在丢」，具体丢在 ring、软中断还是 socket，还需要后面几节的计数器。

**路径上的每一个队列都有自己的容量与消费速度：rx ring 由驱动收割，qdisc 由发送路径排空，socket 接收缓冲区由应用读取，任何一处消费变慢，压力都会向上游传导。** 这也是为什么排障时不能只看一个计数器，必须沿着路径把每一层的「到达速率、处理速率与丢弃计数」放在同一条时间线上。

接下来我们先回答一个最基础的问题：既然硬中断能第一时间知道包到了，为什么不让硬中断直接把包处理完，而要绕到软中断与 NAPI 上。

## 硬中断、软中断与 ksoftirqd：上半部为什么必须短

硬中断运行在中断上下文里，它可以打断任何正在执行的代码，既没有自己的进程上下文，也不能睡眠或者等待锁；内核因此形成了一条铁律：硬中断处理程序只做必须立刻完成的事情，把可能耗时、可能睡眠的工作推迟到稍后执行，这就是中断上半部与下半部的分工。

对网络收包来说，「必须立刻完成的事情」比想象中更少：确认中断、关闭当前队列的后续中断、把 NAPI 实例挂进轮询链表、唤醒软中断，这些动作只需要几百纳秒到几微秒；真正耗时的 skb 分配、协议解析、GRO 聚合与 socket 入队，都被留给了下半部。

下半部的载体就是软中断，网络相关的两个软中断是 `NET_RX_SOFTIRQ` 与 `NET_TX_SOFTIRQ`，前者负责接收路径的 `net_rx_action()`，后者负责发送完成与 qdisc 回收相关的 `net_tx_action()`；它们在 `net_dev_init()` 里通过 `open_softirq()` 注册，和定时器、RCU 等软中断一起排在每个 CPU 的软中断向量里。

```c
/* include/linux/interrupt.h，软中断向量节选 */
enum {
    HI_SOFTIRQ = 0,
    TIMER_SOFTIRQ,
    NET_TX_SOFTIRQ,
    NET_RX_SOFTIRQ,
    /* 省略 BLOCK、IRQ_POLL、TASKLET、SCHED、HRTIMER、RCU 等项 */
    NR_SOFTIRQS
};
```

这段枚举说明了 `NET_RX_SOFTIRQ` 与 `NET_TX_SOFTIRQ` 在整个软中断体系里的位置，它们和定时器、调度、RCU 共享同一条软中断执行通道，所以网络负载过高时，受到影响的往往不只是网络，还包括定时器精度与调度延迟。

软中断的执行有两个出口，一个在硬中断返回路径上，一个由每个 CPU 的内核线程 `ksoftirqd/N` 承担。

当硬中断处理完、准备返回时，内核会检查当前 CPU 是否有挂起的软中断，如果有就调用 `do_softirq()` 在中断退出路径上顺手执行一轮；这种方式延迟最低，但只适合轻负载，因为如果软中断里不断有新的包到达，执行时间会被拉长，硬中断返回被拖延，其他中断也会受影响。

于是内核给软中断执行加上了预算，`__do_softirq()` 会限制一轮处理的时间与重试次数，一旦超过阈值就把剩余工作交给 `ksoftirqd/N`；`ksoftirqd` 是普通的内核线程，受调度器管理，可以和业务进程一起竞争 CPU，从而避免网络软中断无限期地霸占一个核。

`netdev_budget_usecs` 控制的是 `net_rx_action()` 一轮最多运行多少微秒，`netdev_budget` 控制一轮最多处理多少个包，`__do_softirq()` 还有自己的时间与重试上限；这些预算之间是层层嵌套的关系，调大任何一层都会让单次软中断持续更久，虽然可能提高吞吐，但会推迟同核上的定时器、调度与其他软中断，延迟敏感场景需要谨慎。

软中断与内核线程都在当前 CPU 上执行，因此收包工作在哪个 CPU 上被唤醒，就会优先占用哪个 CPU 的软中断时间；MSI-X 的中断亲和性与 NAPI 实例的 CPU 归属共同决定了收包的 CPU 分布，这也是为什么单队列网卡的收包能力往往被一个核封顶。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["网卡收包<br/>MSI-X 硬中断"] --> B["硬中断处理<br/>确认、关中断、调度 NAPI"]
    B --> C{"中断退出路径<br/>有挂起软中断？"}
    C -->|"是，预算之内"| D["do_softirq<br/>执行 net_rx_action"]
    C -->|"否"| E["返回被中断的代码"]
    D --> F{"预算用尽或<br/>还有挂起软中断？"}
    F -->|"否"| E
    F -->|"是"| G["wakeup_softirqd<br/>唤醒 ksoftirqd/N"]
    G --> H["ksoftirqd/N<br/>以普通线程参与调度"]
    H --> I["继续执行 net_rx_action<br/>按预算收割并退出"]
    I --> J["time_squeeze 增加<br/>等待下一次调度"]

```

如上图所示，包到达之后先在硬中断里被「签收」，真正的处理由软中断完成；软中断可以在中断退出时顺手执行，也可以在预算耗尽后交给 `ksoftirqd` 继续，**硬中断负责最短的通知路径，软中断负责可延后、可预算、可被调度器约束的处理路径。**

这套分工在低流量时非常高效，因为包到达之后几乎立刻在中断退出路径上被处理完，延迟只有几微秒；但在高流量下，硬中断的固定开销会成为瓶颈，如果每个包都触发一次中断，CPU 的时间会被中断响应与上下文保存吃掉，真正用于协议栈处理的算力反而越来越少。

中断合并不是把中断关掉，而是让网卡在「攒够若干个包」或「等了若干个微秒」之后再触发一次中断，`ethtool -c` 里的 `rx-usecs` 与 `rx-frames` 就是这两个阈值；合并参数需要与流量形态匹配，小流量下过大的 `rx-usecs` 会让每个包都等一次定时器，反而把延迟抬高，自适应合并正是为了缓解这个矛盾。

极端情况下会出现接收活锁：包到达率超过 CPU 的处理能力，硬中断不断抢占，软中断永远排不上队，接收环被新包覆盖，丢包又触发对端重传，重传让流量进一步上升；CPU 看起来 100% 忙碌，有效收包率却趋近于零，系统不是被饿死，而是被打死。

```text
接收活锁的正反馈：
链路饱和 -> 排队延迟上升 -> 中断与软中断繁忙 -> rx ring 溢出丢包
        -> 发送端重传 -> 到达流量继续上升 -> 链路更饱和
```

这段正反馈与 TCP 的拥塞崩溃在结构上同源：每个环节的局部行为都是合理的，中断应该尽快响应，接收端应该确认并请求重传，发送端应该按协议重传，但叠加起来，额外的流量反过来压垮了处理能力；打破这个循环的办法不是把 CPU 换得更快，而是改变「每个包都要 CPU 亲自迎接」的结构。

硬件层的补丁是中断合并，网卡可以攒若干个包或者等待若干个微秒再触发一次中断，把中断频率从「每包一次」降到「每批一次」；`ethtool -c` 可以查看和设置 `rx-usecs`、`rx-frames` 与 `adaptive-rx`，代价是第一个包要等更久才被通知，延迟会上升。

软件层的结构重构就是 NAPI，它把「一个包一次中断」翻转为「中断唤醒一轮轮询」，让高流量时中断次数随着批量增大而被摊薄；在进入 NAPI 之前，你可以先用几条命令观察当前中断与软中断的分布。

```bash
$ grep -E 'eth0|eth0-TxRx' /proc/interrupts
 64: 12893401 0 0 0 0 0 0 0  eth0-TxRx-0
 65: 0 8923401 0 0 0 0 0 0  eth0-TxRx-1
...
$ cat /proc/softirqs | grep -E 'CPU|NET_RX|NET_TX'
        CPU0     CPU1     CPU2     CPU3
NET_TX:  124890   98342   110233   92111
NET_RX: 8923410 7612033 8432100 7200112
$ mpstat -P ALL 1 1
Linux 6.6.0 (node-1)  12/21/2026  _x86_64_ (8 CPU)
14:02:11 CPU %usr %nice %sys %iowait %irq %soft %steal %idle
14:02:12 all  8.20  0.00  4.10    0.00 0.20 22.30   0.00 65.20
14:02:12   0  3.10  0.00  1.20    0.00 0.10 89.40   0.00  6.20
14:02:12   1  4.20  0.00  1.50    0.00 0.10  2.30   0.00 91.90
```

这段输出里，`/proc/interrupts` 按中断号列出每个 CPU 收到的硬中断次数，`/proc/softirqs` 列出每个 CPU 上各类软中断的执行次数，`mpstat` 的 `%soft` 列则是软中断占用的 CPU 比例；如果某一个 CPU 的 `%soft` 接近 100% 而其他 CPU 大量空闲，说明收包工作没有被分出去，问题的性质是分布不均衡，而不是整机算力不足。

需要区分的是，`/proc/interrupts` 里的硬中断次数与 `/proc/softirqs` 里的 `NET_RX` 次数并不总是一一对应，因为一次硬中断可能唤醒多轮轮询，也可能多个包共享一次中断；观察它们的比例关系，可以判断中断合并与 NAPI 批量收割是否在工作。

`ksoftirqd` 的负载也需要单独看，它虽然以普通线程运行，但在网络洪峰时可能长时间占用 CPU，与同核上的业务线程竞争。

```bash
$ ps -eo pid,psr,pcpu,comm | grep -E 'ksoftirqd|PID'
PID PSR %CPU COMMAND
  12   2 62.3 ksoftirqd/2
  19   5  1.1 ksoftirqd/5
```

这段输出里的 `PSR` 是线程上一次运行的 CPU，`%CPU` 持续偏高说明该 CPU 的软中断已经挤到内核线程里执行；如果没有启用线程化 NAPI，`ksoftirqd` 与业务线程共享 CPU，延迟敏感业务就可能被软中断的长批量处理打扰，这也是后面讨论线程化 NAPI 的动机。

到这里，硬中断与软中断的分工已经清楚了，但把包从 rx ring 里批量取出来的工作还需要一个具体的执行者，这就是下一节要拆开的 NAPI 轮询。

## NAPI、GRO 与多核分发：中断唤醒之后如何批量收割

NAPI 的全称是 New API，它由 Alexey Kuznetsov 与 Jamal Hadi Salim 在 2003 年前后设计并随 Linux 2.6 进入主线，核心思路可以压缩成一句话：流量小时用中断保延迟，流量大时用轮询保吞吐，两者的切换由第一个包的中断触发。

NAPI 的状态机只有几个关键动作，设备驱动的 `poll` 方法、每 CPU 的轮询链表与一个 `budget` 参数构成了全部骨架。

```c
/* 简化示意：NAPI 调度与完成的核心动作 */
bool napi_schedule_prep(struct napi_struct *n);   /* 检查并置位 NAPI_STATE_SCHED */
void __napi_schedule(struct napi_struct *n);      /* 把 n 挂进当前 CPU 的 poll_list */
void ____napi_schedule(struct softnet_data *sd, struct napi_struct *napi);

static int net_rx_action(struct softirq_action *h)
{
    struct softnet_data *sd = this_cpu_ptr(&softnet_data);
    int budget = READ_ONCE(netdev_budget);

    while (!list_empty(&sd->poll_list)) {
        struct napi_struct *n = list_first_entry(&sd->poll_list,
                                                 struct napi_struct, poll_list);
        int quota = min(n->weight, budget);
        int ret = n->poll(n, quota);   /* 驱动收割 rx ring 并处理完成 */
        budget -= ret;
        if (budget <= 0)
            break;
    }
    return 0;
}
```

这段代码省略了时间上限、权重调整与锁保护，但保留了 NAPI 最核心的三个动作：`napi_schedule_prep()` 通过 `NAPI_STATE_SCHED` 保证同一个 NAPI 实例不会重复挂进链表，`__napi_schedule()` 把它加入当前 CPU 的 `softnet_data.poll_list`，`net_rx_action()` 则按 `budget` 逐个调用驱动的 `poll`。

驱动的 `poll` 方法通常长成类似下面的形状，它既收割接收包，也回收已发送完成的 tx ring 描述符。

```c
/* 驱动 poll 的典型结构，简化示意 */
static int ixgbe_poll(struct napi_struct *napi, int budget)
{
    struct ixgbe_q_vector *q_vector = container_of(napi, ...);
    int cleaned = 0;

    cleaned += ixgbe_clean_tx_irq(q_vector);   /* 回收发送完成，释放 skb */
    while (cleaned < budget) {
        struct sk_buff *skb = ixgbe_fetch_rx_buffer(rx_ring, &skb);
        if (!skb)
            break;
        napi_gro_receive(napi, skb);           /* 尝试 GRO 聚合后上送 */
        cleaned++;
    }
    if (cleaned < budget)
        napi_complete_done(napi, cleaned);      /* 重新打开中断 */
    return cleaned;
}
```

上面这段代码说明了 NAPI 的两个关键边界：一轮 `poll` 最多处理 `budget` 个包，处理不完就返回，把剩余工作留给下一次调度；只有当驱动确认 rx ring 已经清空、没有新包挂起时，才会调用 `napi_complete_done()` 重新打开中断，回到「新包敲门」的状态。

如果一轮预算用尽但环里还有包，`net_rx_action()` 会增加 `time_squeeze` 计数并退出，软中断会在稍后被重新调度；这个计数器是判断收包路径是否饱和的直接证据，后面讲排查时会反复用到。

每 CPU 的 `softnet_data` 里不仅有 `poll_list`，还有一个 `input_pkt_queue` 与与之配套的 `process_backlog()`；当包通过 RPS、`netif_rx()` 或者某些虚拟设备进入 backlog 路径时，会先进入这个队列，再由 `process_backlog()` 以 NAPI 的形式处理，队列的最大长度由 `net.core.netdev_max_backlog` 控制，默认值只有 1000 左右，高包率下如果软中断处理不及时，这里会先溢出并增加 `softnet_stat` 的 `dropped`。

NAPI 的预算有两个层次，一个是驱动 poll 的 `weight`，默认 `NAPI_POLL_WEIGHT` 为 64，另一个是 `net_rx_action()` 一整轮的 `netdev_budget`，默认 300 个包，同时还有 `netdev_budget_usecs` 的时间上限，默认约 2000 微秒；这两个层次共同限制了一次软中断最多占用 CPU 多久。

单队列网卡只能把全部收包压在一个中断、一个 NAPI 实例上，多队列网卡则把流量分散到多个硬件队列，每个队列有自己的 MSI-X 中断与 NAPI 实例，这是从硬件层面解决「一核打满、众核围观」的第一层手段。

```bash
$ ethtool -l eth0
Channel parameters for eth0:
Pre-set maximums:
RX:             8
TX:             8
Other:          1
Combined:       8
Current hardware settings:
RX:             0
TX:             0
Other:          1
Combined:       8
$ ethtool -x eth0 | head -8
RX flow hash indirection table for eth0 with 8 RX ring(s):
    0:      0     1     2     3     4     5     6     7
```

`ethtool -l` 显示了网卡支持的队列数量与当前启用的队列数量，`ethtool -x` 则显示 RSS 的哈希间接表，也就是「同一个哈希值会被分到哪个接收队列」；现代多队列网卡用 Toeplitz 哈希把不同流的包分散到多个队列，每个队列的中断可以绑到不同的 CPU 上，从而把软中断负载横向摊开。

如果网卡只有单队列，或者中断亲和性配置不当，内核还提供了软件层的分流机制 RPS 与 RFS。

RPS（Receive Packet Steering）在协议栈入口之前按包的哈希选择一个目标 CPU，把包放进目标 CPU 的 backlog 队列，由目标 CPU 的 `process_backlog()` 继续处理；它本质上是用一次跨核入队与 IPI 换取多核并行，在单队列网卡上能显著提高收包吞吐，但会损失缓存局部性。

```bash
$ echo f > /sys/class/net/eth0/queues/rx-0/rps_cpus
$ cat /sys/class/net/eth0/queues/rx-0/rps_flow_cnt
0
$ sysctl net.core.rps_sock_flow_entries
net.core.rps_sock_flow_entries = 0
```

这些 sysfs 文件控制 RPS 的 CPU 位图与 RFS 的流表大小，`rps_cpus` 是一个十六进制位图，`f` 表示把该队列的包分发给 CPU 0 到 CPU 3；`rps_flow_cnt` 是每个接收队列的流表条目数，`rps_sock_flow_entries` 是全局的流表条目数。

RFS（Receive Flow Steering）在 RPS 的基础上加入了「流亲和性」，它记录每条流当前由哪个 CPU 上的进程在读，把包分发给那个 CPU，让协议栈处理与应用读取尽量落在同一个缓存域里；RFS 的代价是流表需要内存与查找，而且流数很多时哈希碰撞会让包在不同 CPU 之间抖动。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    NIC["网卡多队列 RSS<br/>硬件哈希分流"] --> Q0["rx queue 0<br/>中断与 NAPI 0"]
    NIC --> Q1["rx queue 1<br/>中断与 NAPI 1"]
    Q0 --> P0["CPU 0 软中断<br/>poll 收割"]
    Q1 --> P1["CPU 1 软中断<br/>poll 收割"]
    P0 --> G0["napi_gro_receive<br/>GRO 判断与合并"]
    P1 --> G1["napi_gro_receive<br/>GRO 判断与合并"]
    G0 --> RPS{"RPS 或 RFS<br/>是否需要软件分发？"}
    G1 --> RPS
    RPS -->|"未启用"| S0["本核协议栈<br/>netif_receive_skb"]
    RPS -->|"启用"| S1["目标 CPU backlog<br/>process_backlog"]
    S0 --> SOCK["协议栈与 socket 队列"]
    S1 --> SOCK

```

如上图所示，硬件 RSS 把不同的流分散到多个队列，每个队列在自己的 CPU 上通过 NAPI 收割，之后可以选择在本地协议栈处理，也可以通过 RPS 或 RFS 把包搬到另一个 CPU；**从硬件分流到软件分发，每一层都在回答同一个问题：这个包应该由哪个 CPU 来处理。**

多核分发之后紧接着是 GRO，它解决的是「多少个包算一次协议栈处理」的问题。

GRO（Generic Receive Offload）在驱动的 `poll` 阶段把同一流、相邻到达、能拼成一个逻辑大包的小段合并成一个更大的 skb，再交给协议栈；它的合并条件很严格，需要协议相同、四元组相同、TCP 序号连续、IP 与 TCP 头部字段一致、校验和状态允许，任何一条不满足都会终止合并序列。

GRO 的收益来自协议栈的逐包处理开销被摊薄：64 个 1500 字节的段如果分别上送，IP 层与 TCP 层要执行 64 次解析、路由查找与 socket 定位，合并成一个约 96 KB 的逻辑段之后，很多处理只需要做一次；合并后的 skb 通过页片段挂载数据，线性区只保留协议头，这与零拷贝路径使用的 skb 结构是同一套机制，关于页片段的细节可以回看 [[Linux/网络协议栈与套接字/05 零拷贝技术全景——sendfile、splice 与 DMA gather|零拷贝技术全景]]。

GRO 与硬件 LRO（Large Receive Offload）经常被放在一起比较，LRO 由网卡直接把多个段合并成一个大段，性能收益相近，但它可能抹掉部分协议信息，导致桥接、路由或转发场景下的语义出错；因此在启用转发功能的机器上通常关闭 LRO、保留 GRO，GRO 的开关可以用 `ethtool -k eth0 gro` 查看。

```bash
$ ethtool -k eth0 | grep -E '^(gro|gso|tso|lro):'
gro: on
gso: on
tso: on
lro: off
```

这四行分别表示接收侧 GRO、发送侧 GSO、网卡 TSO 与硬件 LRO 的当前状态；接收方向的合并与发送方向的切分是一对镜像操作，GRO 把多个小段合成一个逻辑大段交给协议栈，GSO 与 TSO 则把协议栈提交的大段延迟切分，前者减少上送次数，后者减少驱动与网卡的处理次数。

GRO 的合并依赖校验和与协议头信息，如果网卡没有报告校验和正确、或者包经过了隧道封装、或者 TCP 选项在段之间发生变化，GRO 就会停止合并并把已有的聚合包刷出去；这种保守设计保证了协议栈看到的序号与窗口语义不被破坏，也解释了为什么隧道与加密流量上的 GRO 收益往往低于普通 TCP 流量。

接收环本身的大小与中断合并参数也是这条路径上的重要旋钮。

```bash
$ ethtool -g eth0
Ring parameters for eth0:
Pre-set maximums:
RX:             4096
TX:             4096
Current hardware settings:
RX:             1024
TX:             1024
$ ethtool -c eth0 | grep -E 'rx-usecs|rx-frames|adaptive-rx'
rx-usecs: 8
rx-frames: 16
adaptive-rx: on
```

`ethtool -g` 显示 rx ring 与 tx ring 的描述符数量，`ethtool -c` 显示中断合并的微秒数与帧数阈值；增大 ring 能吸收更大的突发，减少环溢出丢包，但会占用更多内存并增加包在环里的等待时间，增大 `rx-usecs` 能减少中断次数，但会增加小流量延迟，这些参数需要按业务对延迟与吞吐的要求一起选择。

还有一个在延迟敏感场景里越来越常用的选项是线程化 NAPI，它把驱动 `poll` 从软中断上下文挪到独立的内核线程里执行，内核 5.9 之后可以通过 `/sys/class/net/eth0/threaded` 开启。

```bash
$ echo 1 > /sys/class/net/eth0/threaded
$ ps -eo pid,psr,pcpu,comm | grep -E 'napi/eth0'
  128  2 18.4 napi/eth0-0
```

线程化之后，收包轮询变成可被 CFS 调度的普通线程，与业务线程按同样的规则竞争 CPU，延迟毛刺通常会更可控；代价是线程切换与调度延迟会略微增加，追求极限吞吐的场景一般还是保留默认的软中断执行方式。

中断亲和性决定了每个队列的中断落在哪个 CPU 上，`/proc/irq/<irq>/smp_affinity` 与 `smp_affinity_list` 可以设置，`irqbalance` 服务会自动调整；高性能场景常见的做法是把每个接收队列的中断固定到不同的核，并让这些核避开业务线程，必要时关闭 `irqbalance` 对网卡中断的接管。

NAPI 把「怎么收」的批量机制解决了，GRO 把「收多少算一次」的聚合机制解决了，接下来要看发送方向如何把数据从 socket 送到 tx ring。

## 发送路径与队列：qdisc、GSO、BQL 与 tx ring

发送路径的起点是应用的一次 `send()`，但它真正离开主机之前要经过 TCP 发送队列、qdisc、驱动队列与 tx ring 四层队列，其中任何一层的积压都会表现为延迟上升或吞吐下降。

`tcp_sendmsg_locked()` 在把数据放入 `sk_write_queue` 之后，会根据拥塞窗口、接收窗口与发送队列的剩余空间决定是否立刻调用 `tcp_write_xmit()`；`tcp_write_xmit()` 按照拥塞窗口与 Nagle 规则从队列里取出可以发送的段，调用 `tcp_transmit_skb()` 依次加上 TCP 头与 IP 头，然后交给 `ip_queue_xmit()` 与 `dev_queue_xmit()`。

在进入驱动之前，`dev_queue_xmit()` 会先把 skb 交给 qdisc，qdisc 是 Linux 网络栈的出口排队层，它决定包的出队顺序、是否整形、是否丢弃；`qdisc` 的注册与运行由 `net/sched/sch_generic.c` 管理，队列规则本身则在 `net/sched/` 目录下的各个 `sch_*.c` 里实现。

`__dev_queue_xmit()` 在进入 qdisc 之前会先尝试获取发送队列的锁，如果队列上没有 qdisc 或者 qdisc 处于 bypass 状态，包可以直接交给驱动发送；有 qdisc 时，包先经过 `enqueue` 入队，再由 `__qdisc_run()` 调用 `dequeue` 与 `sch_direct_xmit()` 把可发送的包交给驱动，驱动返回忙时 qdisc 会重新排队并稍后再试。

驱动一次发送多个 skb 时可以通过 `netdev_xmit_more()` 告诉上层「我还有下一个包」，让前一包的描述符更新推迟到本轮最后一起写回，减少对网卡寄存器的写入次数；这个 `xmit_more` 优化与 BQL、qdisc 的批量出队配合，能在大流量下显著降低 MMIO 开销。

```text
send() -> tcp_sendmsg_locked() -> tcp_write_xmit() -> tcp_transmit_skb()
  -> ip_queue_xmit() -> __dev_queue_xmit() -> qdisc -> sch_direct_xmit()
  -> dev_hard_start_xmit() -> ndo_start_xmit() -> tx ring -> DMA
```

这段调用链把发送路径上的控制点标了出来：`tcp_write_xmit()` 受拥塞窗口与 TSQ 约束，`__dev_queue_xmit()` 受 qdisc 排队规则约束，`ndo_start_xmit()` 之前的驱动受 BQL 约束；每一层都在限制上一轮留下的积压，避免某一条连接或某一个队列把内存和延迟吃光。

qdisc 的默认选择在不同发行版与不同内核版本上并不一致，传统默认是 `pfifo_fast`，现代发行版常用 `fq_codel`，需要按流 pacing 的场景则会使用 `fq`。

```bash
$ tc qdisc show dev eth0
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn
$ tc -s qdisc show dev eth0
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn
 Sent 184320000 bytes 128000 pkt (dropped 12, overlimits 0 requeues 0)
 backlog 0b 0p requeues 0
```

这段输出里，`dropped` 是 qdisc 因为队列满或 AQM 主动丢弃而丢掉的包，`overlimits` 是触发限速或整形阈值的次数，`requeues` 是出队失败后被重新放回队列的次数，`backlog` 是当前队列里等待发送的字节数与包数；如果 `backlog` 持续很高而链路利用率并不高，说明发送侧被其他层卡住了，或者队列规则本身在制造积压。

`fq_codel` 用 CoDel 算法观察包在队列里的驻留时间，超过目标时间就主动丢弃或标记 ECN，它的 `target` 与 `interval` 是队列延迟治理的核心参数；`fq` 则按流做公平排队并支持按 socket 的 pacing rate 调度，适合与 BBR 这类测量驱动算法配合；`pfifo_fast` 只有几个优先级先入先出的队列，没有主动管理延迟的能力，高负载下容易形成 bufferbloat。

发送方向还有两个容易被忽略的自律机制，一个是 TSQ，一个是 BQL。

TSQ（TCP Small Queues）在 TCP 发送路径上限制单个 socket 在 qdisc 与驱动里尚未发送完成的字节数，内核用 `net.ipv4.tcp_limit_output_bytes` 设定默认阈值；当某个 socket 的发送队列已经超过阈值时，`tcp_write_xmit()` 会暂停继续发送，让 qdisc 有机会把之前的包送出去，从而避免一条大流量连接把整个队列填满。

BQL（Byte Queue Limits）则在驱动与 tx ring 之间动态调整允许排队的字节数，驱动每发送一个 skb 调用 `netdev_tx_sent_queue()` 记账，每完成一个发送调用 `netdev_tx_completed_queue()` 归还，BQL 根据链路实际排空速度计算一个上限，把驱动层的积压压到刚好喂饱链路；它的实现位于 `lib/dynamic_queue_limits.c`，字段与回调由 `include/linux/dynamic_queue_limits.h` 定义。

**每一层队列都在用「允许积压多少」换取「吞吐与延迟的平衡」，调优的本质是决定把积压放在哪一层。** 把积压留在应用层，内存占用最小但写入可能被阻塞；留在 socket 发送队列，能吸收突发但会增加应用延迟；留在 qdisc，可以按流调度与整形，但队列太长会制造延迟；留在驱动与 tx ring，最接近硬件但可观测性最差，BQL 正是为了不让积压藏在这一层。

```c
/* include/linux/dynamic_queue_limits.h 与驱动调用点，简化示意 */
struct dql {
    unsigned int num_queued;      /* 已入队但未完成的字节数 */
    unsigned int adj_limit;       /* 当前允许的最大积压 */
    unsigned int limit;
};

netdev_tx_sent_queue(txq, skb->len);      /* 驱动发送时记账 */
netdev_tx_completed_queue(txq, pkts, bytes); /* 发送完成时归还 */
```

这段结构说明了 BQL 的基本输入输出：入队时增加 `num_queued`，完成时扣减，`adj_limit` 根据队列排空速度动态调整；BQL 的目标不是限制吞吐，而是让 tx ring 保持在「刚好有包可发」的水位，把可能造成延迟的积压推回 qdisc 或 socket 层。

发送方向上还有一个把大包延迟切分的机制，GSO 与 TSO。

协议栈在发送时会把一个大块数据组织成带有 `gso_size` 的 skb，`skb_shinfo(skb)->gso_size` 表示这个逻辑大包应该被切成多大的段；如果网卡支持 TSO，驱动可以把整个大 skb 交给网卡，由硬件完成切分与校验和计算；如果网卡不支持，软件会在 `validate_xmit_skb()` 路径里调用 `tcp_gso_segment()` 完成切分。

这些函数解释了为什么 `ethtool -k` 里的 `gso` 与 `tso` 会同时出现：GSO 是协议栈与驱动之间的通用分段框架，TSO 是网卡硬件对 TCP 分段的卸载能力；关闭 TSO 会让软件承担分段，CPU 开销上升，但某些虚拟化或隧道场景下可能因为兼容性而需要关闭它。

发送完成的路径是接收路径的镜像，但它的触发方式有两种：网卡可以通过发送完成中断通知 CPU，也可以在 NAPI 轮询里顺带回收已发送的描述符；驱动回收 skb 之后，`sock_wfree()` 会减少 socket 的写内存占用，并在额度降到阈值以下时调用 `sk_write_space()` 唤醒等待发送的进程。

发送方向的多核分流由 XPS（Transmit Packet Steering）负责，它决定某个 CPU 上产生的发送流量使用哪个 tx 队列，`/sys/class/net/eth0/queues/tx-0/xps_cpus` 可以配置 CPU 与发送队列的映射；与接收侧的 RPS 相比，XPS 不是把包搬到别的 CPU，而是让本 CPU 固定使用某个 tx 队列，减少队列锁竞争与描述符缓存弹跳。

发送完成的回收既可能发生在硬件中断里，也可能发生在 NAPI 轮询里，驱动在 `poll` 中顺带清理 tx ring 是一种常见做法，因为它能把接收与发送完成合并到同一次轮询；而 `NET_TX_SOFTIRQ` 上的 `net_tx_action()` 更多负责 qdisc 完成队列与需要软中断上下文释放的 skb，这两种完成路径的分工取决于驱动实现与内核对锁的约束。

把收发两个方向的结构放在一起看，很多看似不对称的现象就能解释清楚。

| 环节 | 接收方向 | 发送方向 |
| :--- | :--- | :--- |
| 触发 | 网卡收包并触发中断 | 应用 send 触发发送 |
| 硬件队列 | rx ring，由 NAPI 收割 | tx ring，由驱动填充 |
| 批量机制 | GRO 合并小段 | GSO 与 TSO 延迟切分 |
| 多核机制 | RSS、RPS 与 RFS | XPS |
| 排队层 | 无对称 qdisc | qdisc 与 BQL |
| 完成路径 | 协议栈与 socket 唤醒 | 发送完成中断与 skb 回收 |

这张表里最有信息量的一行是排队层：接收方向没有 qdisc 这样的可配置排队层，包到达之后要么在 rx ring 里等驱动收割，要么被协议栈处理后放进 socket 接收缓冲区，中间没有可以按流整形和调度的队列；发送方向则可以把包留在 qdisc 里，按优先级、流或延迟目标排队。

理解了发送路径上的队列，我们再回到接收路径的最前端，看看 XDP 如何把裁决点放到 skb 分配之前。

## XDP 与 AF_XDP：把裁决点前移到 skb 之前

NAPI 与 GRO 把每个包的平均处理成本摊薄了，但每个包仍然要经过 skb 分配、协议栈解析与 socket 查找；有没有可能在某些场景下，连 skb 都不分配，直接在网卡收包的最前端决定这个包的命运，这就是 XDP 要回答的问题。

XDP（eXpress Data Path）从 Linux 4.8 开始提供，它的挂载点在驱动收包路径的 NAPI 轮询里，位置在描述符被收割、原始帧数据已经可读、skb 还没有分配之前；eBPF 程序拿到的是一个 `struct xdp_buff`，里面记录帧在内存里的起始地址、结束地址、元数据位置与接收队列信息。

```c
/* include/net/xdp.h，struct xdp_buff 节选并简化 */
struct xdp_buff {
    void *data;            /* 当前帧起始位置 */
    void *data_end;        /* 当前帧结束位置 */
    void *data_meta;       /* 可选的元数据区 */
    struct xdp_rxq_info *rxq;
    u32 frame_sz;
};
```

这段结构说明了 XDP 程序为什么跑得快：它不需要构造 skb，也不需要经过 IP 与 TCP 层，程序直接操作一块连续的帧缓冲区；代价是它看到的只是裸的以太网帧，协议头要自己解析，连接状态要自己维护，校验和与分片语义也要自己确认。

XDP 程序通过返回值决定包的去向，常见的返回值包括放行、丢弃、从原网卡发回、重定向到其他网卡或 CPU 与 socket，以及主动中止。

这些返回值里，`XDP_DROP` 是成本最低的一条路径，它不分配 skb、不进入协议栈、也不触发 GRO；`XDP_PASS` 则把帧重新交回正常收包路径，通常由驱动把 `xdp_buff` 转成 skb，再经过 NAPI 与 GRO 进入协议栈；`XDP_TX` 从接收该帧的网卡发回，`XDP_REDIRECT` 把帧交给另一个 `bpf_map` 里指定的目标，可以用于负载均衡、转发或 AF_XDP，`XDP_ABORTED` 则是程序主动终止的调试路径。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    NIC["网卡 DMA<br/>rx ring"] --> XDP{"XDP 程序<br/>skb 分配之前"}
    XDP -->|"XDP_DROP"| DROP["就地丢弃<br/>不进入协议栈"]
    XDP -->|"XDP_TX"| TX["原网卡发回"]
    XDP -->|"XDP_REDIRECT"| RED["重定向<br/>devmap、cpumap 或 xskmap"]
    XDP -->|"XDP_PASS"| SKB["构建 skb<br/>NAPI 与 GRO"]
    SKB --> STACK["IP 与 TCP 协议栈"]
    STACK --> SOCK["socket 队列"]
    TC["TC 与 netfilter<br/>skb 已存在"] -.-> STACK
    DROP -.->|"对比：协议栈内丢弃<br/>要走完 skb 与钩子"| TC

```

如上图所示，XDP 的位置在 NAPI 轮询的驱动层，处于 skb 构造之前，而 TC、netfilter 与协议栈的处理都发生在 skb 已经存在之后；位置越靠前，能省掉的分配与解析就越多，但能用到的内核服务与状态也越少。

XDP 的挂载方式有三种模式，它们的处理位置与性能依次不同。

第一种是原生模式，也被称为驱动模式，eBPF 程序直接运行在驱动的 NAPI 轮询内部，操作的是 DMA 写入的帧缓冲区，性能最好；它需要驱动实现 XDP 支持，常见的高速网卡驱动大多已经支持。

第二种是通用模式，程序运行在 `do_xdp_generic()` 里，此时内核已经把帧封装成了 skb，程序操作的是 skb 的线性数据区；通用模式几乎可以在任何网卡上使用，但因为 skb 已经分配、数据可能被复制或线性化，性能明显低于原生模式。

第三种是卸载模式，eBPF 程序被编译或加载到支持可编程数据面的网卡上，由网卡硬件执行，CPU 完全不参与每个包的裁决；它要求网卡硬件与驱动同时支持，且可用的 eBPF 助手与 Map 能力受硬件限制，目前主要集中在少数智能网卡与可编程交换芯片上。

```bash
$ ip link set dev eth0 xdpdrv obj xdp_drop.o sec xdp
$ ip link show dev eth0 | grep -o 'xdp[a-z]*'
xdp
$ ip link set dev eth0 xdp off
$ bpftool net show
xdp:
eth0(2) driver id 12
```

这段命令演示了原生模式的挂载、查看与卸载，`xdpdrv` 表示驱动模式，`xdpgeneric` 表示通用模式，`xdpoffload` 表示卸载模式；`ip link show` 的输出会显示当前挂载的是 `xdp`、`xdpgeneric` 还是 `xdpoffload`，`bpftool net show` 能看到挂载点、网卡与程序 id。

原生模式下，XDP 程序在软中断上下文的驱动轮询里执行，不能睡眠，不能调用可能阻塞的助手，栈空间只有 512 字节；验证器要求所有循环有界、所有内存访问在边界内，程序指令数也有上限；它看到的是原始帧，不能依赖 GRO 之后的聚合结果，也不能直接访问 socket 或 conntrack 状态，需要跨包状态时只能放在 BPF Map 里。

XDP 的助手函数比普通 eBPF 程序少得多，常见的操作集中在修改帧头尾、读取元数据、查询与更新 Map、计算校验和、重定向与查找路由；程序如果要改包，必须自己维护 IP 与 TCP 头的偏移与长度，必要时用 `bpf_xdp_adjust_head()` 腾出或去掉头部空间，改完之后通常还要重新计算校验和，或者把校验和交给后续路径处理。

**XDP 的收益来自去掉 skb 与协议栈的固定成本，它的代价也来自同一个位置：内核曾经替你做的解析、状态维护与生态兼容，现在要由程序自己完成。** 因此 XDP 适合规则稳定、性能敏感、状态可以放进 Map 的场景，比如 DDoS 丢弃、四层负载均衡、简单转发与采样；需要完整 TCP 状态、连接追踪、复杂策略或频繁变更的逻辑，仍然更适合留在协议栈、netfilter 或 TC 层。

```c
/* 省略头文件，仅保留程序骨架 */
SEC("xdp")
int xdp_drop_all(struct xdp_md *ctx)
{
    return XDP_DROP;
}
```

这段程序只是把所有帧直接丢弃，它的价值在于说明 XDP 的最小形态：一个 `SEC("xdp")` 段、一个接收 `struct xdp_md *` 的函数、一个返回值；真实程序会在其中解析以太网头、IP 头与 TCP 或 UDP 头，查 Map，更新计数，再按规则返回动作。

用 XDP 做拒绝服务清洗是它最典型的应用，传统做法是在 iptables 里匹配攻击特征并丢弃，但每个包仍然要经过 skb 分配、协议栈遍历与 netfilter 钩子，攻击流量一大，CPU 会先被这些固定开销打满；XDP 把「查表并丢弃」放到 skb 之前，单核每秒可以处理千万级的小包裁决，再多队列并行就能把数十 Gbps 的攻击流量压住。

不过，XDP 的收益要从整条路径算：攻击流量仍然要经过网卡 DMA、rx ring 与 NAPI 轮询，XDP 省掉的是 skb 分配、协议栈解析与钩子匹配；如果攻击流量大到连 DMA 与描述符收割都跟不上，XDP 也不能凭空增加网卡的收包能力；此外，XDP 丢弃之后不会触发 GRO 与 TCP 确认，正常流量与攻击流量混在同一个队列里时，队列调度与缓存污染仍然会影响正常业务。

XDP 程序的状态通常放在 BPF Map 里，Map 的类型选择会影响跨核共享的成本：数组 Map 适合固定键位的配置与计数，哈希 Map 适合流表与黑名单，per-CPU Map 适合高频统计，用户态控制程序通过 `bpf_map_update_elem()` 或 `bpftool map update` 热更新规则，数据面与控制面因此分离。

```bash
$ bpftool prog list type xdp
12: xdp  name xdp_drop_all  tag 8f2c...  gpl
$ bpftool map show
3: percpu_array  name drop_stats  flags 0x0
	key 4B  value 16B  max_entries 64
```

这段输出里，`bpftool prog list type xdp` 找到已加载的 XDP 程序，`bpftool map show` 列出程序使用的 Map；生产环境下建议给 Map 设置合理的 `max_entries`，并关注哈希 Map 的冲突与 per-CPU 聚合成本。

XDP 的下一步是把重定向目标延伸到用户态，这就是 AF_XDP。

AF_XDP 从 Linux 4.18 开始提供，它让用户态程序创建一个 `AF_XDP` socket，与内核共享一块 UMEM 内存区域；XDP 程序把帧重定向到目标 socket 的 RX 环，用户态程序从环里直接取帧，发送时把帧放进 TX 环，由内核或网卡发出。

```c
/* AF_XDP 的基本调用顺序，简化示意 */
int fd = socket(AF_XDP, SOCK_RAW, 0);
setsockopt(fd, SOL_XDP, XDP_UMEM_REG, &umem_reg, sizeof(umem_reg));
setsockopt(fd, SOL_XDP, XDP_RX_RING, &rx_ring_cfg, sizeof(rx_ring_cfg));
```

这段调用顺序展示了 AF_XDP 的三个核心对象：UMEM 是用户态与内核共享的帧缓冲区，RX 环与 TX 环是用户态与内核之间传递帧描述符的队列，FILL 与 COMPLETION 环则用于回收与补充缓冲区；用户态程序通过 `mmap()` 把环映射进自己的地址空间，然后像使用普通环形队列一样读写描述符。

AF_XDP 支持拷贝模式与零拷贝模式，零拷贝模式需要驱动支持 `XDP_ZEROCOPY`，帧在 UMEM 与网卡之间直接 DMA，用户态拿到的是原始帧；拷贝模式不要求驱动支持，内核会在 skb 与 UMEM 之间复制数据，性能低于零拷贝但部署门槛更低。

AF_XDP 的四个环各司其职，FILL 环由用户态把空闲 UMEM 帧交给内核使用，RX 环由内核把收到的帧描述符交给用户态，TX 环由用户态提交待发送帧，COMPLETION 环由内核归还已经发送完的帧；用户态程序必须及时补充 FILL 环并回收 COMPLETION 环，否则内核会因为没有可用缓冲区而丢包，或因为环满而停止重定向。

AF_XDP 的零拷贝能力还依赖驱动对 UMEM 与 DMA 映射的支持，开启时要确认网卡队列与 UMEM 的对齐关系，并处理 `XDP_USE_NEED_WAKEUP` 这类唤醒模式的选择；在共享网卡上，把部分队列交给 AF_XDP、其余队列留给内核协议栈，是它相比 DPDK 最实际的工程价值。

与 DPDK 相比，AF_XDP 是共享式的内核旁路，它只接管指定的队列，同一张网卡的其他队列仍然可以走内核协议栈；DPDK 则是独占式的用户态驱动，性能极限更高，但网卡从内核协议栈里消失，SSH、监控与常规服务都需要另寻通路；选型时要看的不是单核每秒多少包，而是整个系统是否愿意为极限性能放弃内核生态。

```text
AF_XDP 的队列与内存关系：
UMEM（用户态与内核共享）<-> FILL 环（用户态补给缓冲区）
                         <-> COMPLETION 环（内核归还缓冲区）
                         <-> RX 环（XDP 重定向进来的帧）
                         <-> TX 环（用户态准备发出的帧）
```

这段关系图说明 AF_XDP 把「内存所有权」和「帧描述符」分开管理：UMEM 是数据本身，四个环是数据在用户态与内核之间的流转凭证；用户态要自己维护帧的回收与补给，否则环会耗尽，帧会丢失。

选择 XDP、TC、netfilter 还是 AF_XDP，可以用一张表按处理位置与能力边界来对照。

| 机制 | 处理位置 | 每包成本 | 可用语义 | 典型用途 |
| :--- | :--- | :--- | :--- | :--- |
| netfilter | 协议栈内，skb 已存在 | 微秒级 | 完整协议栈与 conntrack | 通用防火墙 |
| TC/eBPF | 链路层入口与出口 | 亚微秒级 | skb 可用，能力较完整 | 策略路由、QoS |
| XDP | 驱动轮询，skb 之前 | 纳秒到亚微秒 | 裸帧，需自行解析 | DDoS 清洗、L4 负载均衡 |
| AF_XDP | 用户态共享内存旁路 | 纳秒级 | 用户态自建协议处理 | 专用转发、自定义协议栈 |

这张表的读法是从上往下花预算：能用 netfilter 表达的策略不要轻易下沉到 TC，能用 TC 表达的不要轻易下沉到 XDP，每往下一层，你都会放弃一部分内核语义，换取更低的每包成本；XDP 不是要取代协议栈，而是给协议栈一个在 skb 之前提前拒绝或分流的窗口。

到这里，收发路径上的机制已经铺完，剩下的问题是：当这条路径真的饱和时，怎么用计数器把它定位出来。

## 收包路径饱和的观测与排查：从 si 到 ring 的计数器链

收包路径出问题时的症状通常收敛成三类：吞吐到顶、延迟毛刺与静默丢包；吞吐到顶表现为无论怎么加压每秒收包数都不再增长，延迟毛刺表现为平均延迟正常但偶发毫秒级尖峰，静默丢包则表现为应用没有明显报错但重传率与超时计数在上升。

第一步永远是看软中断在 CPU 上的分布。

```bash
$ mpstat -P ALL 1 1
Linux 6.6.0 (node-1)  12/21/2026  _x86_64_  (8 CPU)
14:02:11 CPU %usr %nice %sys %iowait %irq %soft %steal %idle
14:02:12 all 12.10  0.00  5.20    0.00 0.20 34.60   0.00 47.90
14:02:12   0  4.00  0.00  1.50    0.00 0.10 96.20   0.00  0.00
14:02:12   1  5.20  0.00  1.80    0.00 0.10  2.10   0.00 90.80
```

这段输出里，CPU 0 的 `%soft` 已经到 96.2%，而其他 CPU 大量空闲，说明收包工作集中在少数核上；下一步要确认是单队列网卡只能用一个中断，还是多队列网卡的中断亲和性与 RSS 没有把队列分散到其他 CPU。

第二步是看每 CPU 的软中断统计。

```bash
$ cat /proc/net/softnet_stat
0071d20e 00000000 0000001f 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000
00641a03 00000000 00000a2c 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000
```

这段十六进制输出每一行对应一个 CPU，前三列分别是 `processed`、`dropped` 与 `time_squeeze`：`processed` 是该 CPU 累计处理的包数，`dropped` 是 backlog 队列溢出的包数，`time_squeeze` 是预算用尽被迫退出的次数；后面还有 RPS 流表等版本相关的列，排查时通常只看前三列。

这里有一个常见的误读需要澄清：`softnet_stat` 的 `dropped` 统计的是 `input_pkt_queue` 的溢出，也就是通过 RPS、`netif_rx()` 或 backlogs 进入协议栈的包在入队时被丢弃，不等同于网卡 rx ring 的溢出；rx ring 的溢出要看驱动计数，`ethtool -S` 里的 `rx_no_buffer`、`rx_missed_errors` 或 `rx_over_errors` 才是网卡与驱动侧的丢弃。

第三步是看驱动与接口计数。

```bash
$ ethtool -S eth0 | grep -iE 'drop|err|miss|no_buffer' | awk '$2 != 0'
rx_missed_errors: 3
rx_no_buffer_count: 0
rx_queue_0_drops: 12
$ cat /proc/net/dev | grep -E 'face|eth0'
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
  eth0: 9843201442 8123456 0 12 0 0 0 0 4123009987 5234567 0 0 0 0 0 0
```

这段输出里的驱动计数与接口计数可以互相印证，`rx_missed_errors` 是网卡收到包但主机没有足够缓冲或驱动来不及取走的计数，`rx_queue_0_drops` 指向队列 0 的丢弃；如果这些计数增长，说明压力在 rx ring 或驱动收割，而不是纯软件层的 backlog。

第四步是看协议栈与 socket 层的丢弃。

```bash
$ nstat -az TcpExtTCPRcvQDrop TcpExtPruneCalled TcpExtTCPBacklogDrop TcpExtTCPTimeouts
TcpExtTCPRcvQDrop                0                 0.0
TcpExtPruneCalled                0                 0.0
TcpExtTCPBacklogDrop             0                 0.0
TcpExtTCPTimeouts                3                 0.0
$ ss -tinm dst 10.0.2.15:443 | grep -E 'skmem|cwnd|rwnd_limited'
	 cwnd:42 ssthresh:37 ... rwnd_limited:12.5% sndbuf_limited:0%
	 skmem:(r0,rb212992,t0,tb87040,f0,w0,o0,bl0,d0)
```

`TcpExtTCPRcvQDrop` 与 `TcpExtPruneCalled` 反映的是 TCP 接收队列因为 `sk_rcvbuf` 不足而丢包或裁剪的情况，`TcpExtTCPBacklogDrop` 反映的是 socket backlog 的丢弃；如果这些计数在涨，而 `softnet_stat` 与网卡计数都很干净，问题就在 socket 缓冲区或者应用读取速度上，而不是收包路径的前半段。

把收包路径上的丢包点与计数器放在一起，排查地图就出来了。

| 环节 | 典型现象 | 观测入口 |
| :--- | :--- | :--- |
| 网卡与驱动 | rx ring 溢出、描述符不足 | `ethtool -S` 的 `rx_no_buffer`、`rx_missed_errors` |
| NAPI 轮询 | 预算耗尽、软中断打满 | `/proc/net/softnet_stat` 的 `time_squeeze` |
| RPS backlog | 入队溢出 | `/proc/net/softnet_stat` 的 `dropped` |
| 协议栈与 socket | 接收队列满、窗口收缩 | `nstat` 的 `TcpExtTCPRcvQDrop`、`TcpExtPruneCalled` |
| 应用层 | 不读导致队列堆积 | `ss -tinm` 的 `Recv-Q`、`skmem` |
| 队列配置 | backlog 高、延迟尖峰 | `tc -s qdisc show` |

这张表的用法是从入口往出口找第一个出现非零增量的环节，而不是直接跳到最显眼的 `si`；`si` 高只是结果，它可能来自单核收包、也可能来自 RPS 分发不均、还可能来自某一种包型触发了昂贵的协议栈路径。

一个典型的单核饱和案例在网关类机器上很常见：某台 10 Gbps 网关在流量到 3 Gbps 左右时吞吐封顶，整机 CPU 占用只有 30%，看起来算力还很富余；`mpstat -P ALL` 显示 CPU 2 的 `%soft` 达到 97%，`ethtool -l` 显示网卡支持 8 个 combined 队列，但当前只启用了 1 个，所有中断都落在 CPU 2 上。

处置分两步：先把队列数调到 8，再把每个队列的 MSI-X 中断绑定到不同的 CPU，同时确认 RSS 间接表把流分散到了各个队列；压测之后吞吐随着队列数线性上升，CPU 2 的 `%soft` 降到 10% 左右，整机 CPU 占用也随之抬升，说明原先的空闲核只是没被用上，而不是没有能力。

另一个案例的形态是延迟毛刺：某套低延迟服务的平均处理时间只有几十微秒，但每秒会出现几次两毫秒级的尖峰；`perf` 与 `ftrace` 显示尖峰时刻 `ksoftirqd/3` 正在执行大批量 NAPI 收割，背景备份流量的突发把软中断线程推到了与业务线程相同的核上。

处置有三条路：把 `ksoftirqd` 与业务的 CPU 亲和性分开，给收包准备专用核；启用线程化 NAPI，把驱动轮询放到可调度的独立线程并绑定到隔离核；或者对背景流量做限速与分级，避免它把接收队列和软中断一起打满；选择哪条路取决于业务对延迟的容忍度、机器核数与是否愿意牺牲一部分吞吐。

再往深一层，性能分析工具可以回答「包在内核的哪个函数上花了时间」。

```bash
$ perf record -g -a -F 99 -- sleep 5
$ perf report --stdio --sort symbol | head -20
$ echo function_graph > /sys/kernel/tracing/current_tracer
$ echo net_rx_action > /sys/kernel/tracing/set_graph_function
```

这段命令先用 `perf` 对全系统采样并保留调用栈，再在 `tracefs` 里打开函数图追踪，把 `net_rx_action` 作为入口查看它调用了哪些函数、每个函数耗时多少；常见的耗时点包括 `napi_gro_receive`、`netif_receive_skb`、`ip_rcv`、`tcp_v4_rcv`、`skb_copy_bits` 与驱动里的描述符处理，具体符号会随内核版本与驱动不同而变化。

观测工具的选择要与问题层次对齐：判断 CPU 分布看 `mpstat` 与 `/proc/softirqs`，判断软中断预算看 `softnet_stat`，判断驱动丢弃看 `ethtool -S`，判断协议栈与 socket 丢弃看 `nstat` 与 `ss`，判断某个函数的热点看 `perf` 与 `ftrace`；把这几层放在同一时间线上，绝大多数「网络慢」都能落到一个具体的环节。

最后要交代几个边界：`ksoftirqd` 不是敌人，它是在软中断负载过高时保护普通任务的机制，把它彻底关掉只会让硬中断退出路径被拖长；RPS 与 RFS 是硬件多队列缺失或分布不均时的软件补丁，会付出跨核缓存与 IPI 的代价；线程化 NAPI 能改善调度干扰，但会增加线程切换与调度延迟；XDP 与 AF_XDP 把处理点前移或旁路，代价是放弃协议栈语义与内核生态，越靠近硬件的优化越需要按业务画像付账。

**收包路径的调优不是把某一个计数器压到零，而是让每一层的到达速率、处理速率与队列容量彼此匹配。** 当 `si`、`time_squeeze`、`rx_missed_errors` 与 `TcpExtTCPRcvQDrop` 能在一条时间线上对上号时，你就能判断压力究竟卡在网卡、软中断、协议栈还是应用读取，而不是在几个孤立的指标之间反复猜测。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 网络包从网卡 DMA 进入内存、再被送到 socket，以及从 socket 出发、经过 qdisc 与驱动发上链路的完整往返，也拆开了这条路径上的中断、软中断、NAPI、GRO、GSO、多核分发与 XDP 机制。

我们先从 10 Gbps 线速下的包到达率算起，理解了为什么一包一中断会被固定开销拖垮，以及接收活锁是如何由中断风暴、软中断饥饿与重传正反馈共同形成的；接着沿着硬中断、软中断与 `ksoftirqd` 的分工，看到硬中断只做「确认与调度」，软中断在预算内处理，预算耗尽后由每个 CPU 的内核线程接手；然后进入 NAPI 的轮询、预算与 GRO 聚合，以及 RSS、RPS、RFS、XPS 这些多核分发机制，理解了接收方向与发送方向在队列结构上的不对称。

在发送路径上，我们走过了 TCP 发送队列、qdisc、BQL、TSQ、GSO 与 tx ring，看到每一个队列都在限制上一层的积压；在接收路径的最前端，我们拆开了 XDP 的挂载点、`XDP_DROP`、`XDP_PASS`、`XDP_TX`、`XDP_REDIRECT` 四个动作、原生、通用、卸载三种模式以及 AF_XDP 的共享内存旁路；最后用 `mpstat`、`softnet_stat`、`ethtool -S`、`nstat` 与 `perf` 串起了一条从 `si` 到 ring 的排查链，并区分了 backlog 丢弃、ring 丢弃与 socket 丢弃。

**现代网络收发路径的设计核心，是在「延迟、吞吐与语义」之间做分层取舍：硬中断保通知，软中断保调度，NAPI 保批量，GRO 与 GSO 保聚合，XDP 保极致的提前裁决。** 每一层都只解决上一层的固定开销问题，同时把新的代价留给下一层；当你在现场看到收包瓶颈时，先判断它来自分布不均、预算耗尽、队列溢出还是应用读取，再决定是调队列、调亲和性、上线程化 NAPI，还是把逻辑下沉到 XDP，这样的顺序比直接改一个 sysctl 参数可靠得多。

在下一篇文章中，我们会把本篇的多队列、RSS、RPS 与发送侧的 XPS 接到应用层，讨论 `io_uring` 网络、`SO_REUSEPORT` 与多队列网卡如何共同组成一套高性能网络编程体系，你可以继续阅读 [[Linux/网络协议栈与套接字/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC|高性能网络编程]]；如果想把本篇的观测面扩展成完整的诊断工具链，可以结合 [[Linux/网络协议栈与套接字/09 网络性能诊断——从 ss 到 perf 与 eBPF 的全套工具链|网络性能诊断]] 与 [[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析|eBPF 与动态追踪]] 一起看。

## 参考资料

1. Linux Kernel Documentation, *NAPI*: https://docs.kernel.org/networking/napi.html
2. Linux Kernel Documentation, *AF_XDP*: https://docs.kernel.org/networking/af_xdp.html
3. Linux Kernel Documentation, *XDP*: https://docs.kernel.org/networking/xdp.html
4. Linux Kernel 源码, `net/core/dev.c`、`net/core/skbuff.c`、`net/ipv4/tcp_input.c`、`net/sched/sch_generic.c`、`kernel/softirq.c`: https://github.com/torvalds/linux
5. Linux Kernel 源码, `include/linux/netdevice.h`、`include/linux/skbuff.h`、`include/linux/interrupt.h`: https://github.com/torvalds/linux
6. Toke Høiland-Jørgensen 等, *The eXpress Data Path: Fast Programmable Packet Processing in the Operating System Kernel*, CoNEXT, 2018: https://arxiv.org/abs/1808.05925
7. XDP Project, *XDP Tutorial* 与 *AF_XDP* 文档: https://github.com/xdp-project/xdp-tutorial
8. Brendan Gregg, *Systems Performance*, 2nd Edition, Chapter 10 "Network", Addison-Wesley, 2020.
9. Linux man-pages, *ethtool(8)*、*tc(8)*、*ip-link(8)*、*bpf(2)*: https://www.kernel.org/doc/man-pages/
