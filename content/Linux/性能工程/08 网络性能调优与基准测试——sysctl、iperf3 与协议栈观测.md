---
title: "08 网络性能调优与基准测试——sysctl、iperf3 与协议栈观测"
date: 2026-12-21
tags: [Linux, 性能优化, 网络, 运维]
keywords: [sysctl, tcp_rmem, tcp_wmem, BDP, BBR, fq_codel, Ring Buffer, RPS, RFS, ethtool, GRO, TSO, iperf3, netperf, TCP_RR, softnet_stat, qdisc, RPC 尾延迟, 虚拟化网络]
aliases: [网络性能调优与基准测试, Linux 网络调优, sysctl 网络参数, iperf3 压测, 协议栈观测]
---

# 08 网络性能调优与基准测试——sysctl、iperf3 与协议栈观测

**摘要：**

在上一篇文章里，我们用 fio 把存储 IO 拆成了可复现的负载实验，也看清了页缓存、块层队列与设备延迟如何叠加；今天我们把视线从磁盘移到网卡，讨论另一个同样容易被一句「网络慢」掩盖的问题。本文沿着分层定位、延迟拆解、参数取舍、基准测试与虚拟化偏差这条主线展开，先说明为什么底层硬丢包必须优先排除，再把一次 RPC 的端到端时间拆成固定成本与排队成本，接着逐组解释缓冲区、拥塞控制、连接队列与软中断预算在改什么、代价是什么，然后用 iperf3 与 netperf 给出可复现的压测方法，最后落到容器、隧道与中间设备的观测边界以及一份带反例的调优清单。协议栈内部的分段、拥塞窗口与收包路径不在本文重讲，它们在网络协议栈专栏里已经拆得足够细，这里只保留它们对调优与定位真正有用的观测口径。

## 先把「网络慢」定位到一层

在上一篇文章中，我为你详细讲解了如何用 fio 把存储 IO 拆成可以复现的负载实验，也看清了页缓存、块层队列与设备之间的延迟如何叠加；今天我们把视线从磁盘移到网卡，讨论一个同样容易被一句「网络慢」掩盖的问题。

你大概遇到过这样的现场：`ping` 对端只有 0.2 毫秒，RPC 的 P99 却要 20 毫秒；万兆网卡的链路速率显示正常，`iperf3` 只跑出两成带宽；或者 `ss` 里几乎看不到重传，业务延迟却在高峰时段成片抬升。

这些现象并不是同一个问题，把它们都叫作「网络慢」，就像把存储里的设备慢、队列满与日志提交慢混在一起，最后只能在一堆无关参数里碰运气。

那么在改动任何一个 `sysctl` 之前，我们首先要做的，是把「慢」落到协议栈与硬件路径的某一层；常说的分层调优，真正有用的部分不是背下四层模型，而是知道每一层该看哪几个计数器，以及哪些计数器一旦涨起来就足以否定上层的调参。

从最底下往上数，第一层是网卡与驱动，包含 DMA 环形缓冲区、收发描述符、队列数量、中断合并与各种 offload；第二层是中断与软中断，包含硬中断、NAPI 轮询、`NET_RX_SOFTIRQ`、每 CPU 的 backlog 队列与 RPS/RFS；第三层是 TCP 与 socket，包含收发缓冲区、拥塞窗口、接收窗口、重传与连接队列；最上面才是应用与 RPC 协议，包含序列化、连接复用、请求批量与反向代理。

把这个顺序倒过来写并不是为了好看，而是因为越靠下的丢包越「硬」：Ring Buffer 满了之后，网卡直接把新包丢掉，TCP 甚至不知道曾经来过这个包，只能靠上层的超时重传去猜；而越靠上的问题越「软」，重传、窗口收缩、排队与唤醒延迟都能在计数器里留下痕迹。

**底层硬丢包必须优先排除，因为上层所有重传都在为一个已经在网卡入口消失的包做补救。**

我平时排查网络问题，会先把下面这张路径与工具对照图摆在脑子里，再按「先否定底层」的顺序逐层核对，而不是一上来就改缓冲区大小。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["应用与 RPC<br/>序列化、连接池、P99"] --> SOCK["TCP 与 socket<br/>ss -tin、nstat"]
    SOCK --> QDISC["IP 与 qdisc<br/>tc -s qdisc、conntrack"]
    QDISC --> SOFT["软中断与 NAPI<br/>softnet_stat、/proc/softirqs"]
    SOFT --> RING["驱动与 Ring Buffer<br/>ethtool -g、ethtool -S"]
    RING --> NIC["网卡与物理链路<br/>ethtool、ip -s link"]
    NIC --> PEER["对端主机与中间设备"]

    classDef layer fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef endn fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class APP,SOCK,QDISC,SOFT,RING,NIC layer
    class PEER endn
```

如上图所示，每一层都有自己的计数器与观测入口，应用层的分位数只回答「用户有没有受影响」，并不能告诉你时间花在了哪一段；反过来，网卡计数器的绝对值也不能直接说明业务受损，它只说明这一层有没有发生丢弃。

我们先看最底层的两个命令，`ethtool -S` 给出驱动与硬件的细粒度计数，`ethtool -g` 与 `ethtool -k` 分别给出环形缓冲区大小和 offload 状态；不同驱动导出的名字差异很大，所以更稳的做法是按关键字过滤，而不是背字段名。

```bash
$ ethtool -S eth0 | grep -iE 'drop|miss|fifo|err|overrun'
     rx_missed_errors: 0
     rx_fifo_errors: 0
     rx_dropped: 0
     tx_dropped: 0
     rx_crc_errors: 0

$ ethtool -g eth0 | sed -n '1,12p'
Ring parameters for eth0:
Pre-set maximums:
RX:		4096
TX:		4096
Current hardware settings:
RX:		512
TX:		512

$ ethtool -k eth0 | grep -E 'generic-receive|tcp-segmentation|large-receive'
tcp-segmentation-offload: on
generic-receive-offload: on
large-receive-offload: off [fixed]
```

这段输出里最需要盯住的是 `rx_missed_errors` 与 `rx_fifo_errors` 这一类计数，前者通常来自驱动侧环形缓冲区来不及收包，后者更多指向网卡 FIFO 与硬件缓冲，两者含义不同，处置也不同。

不过只看名称容易被驱动文档误导，真正可靠的方法是在业务高峰前后各读一次，观察计数是否持续增长，因为有些字段是所有驱动都有的总和计数，有些则是厂商自定义的瞬时值，名字相同也可能语义不同。

如果你看到 `rx_missed_errors` 一直在涨，那么无论 `tcp_rmem` 调多大都不可能改善吞吐，因为包在进入协议栈之前就没了；这时正确的动作是查队列数量与软中断处理能力，必要时再增大 Ring Buffer 争取突发缓冲，但不要把「调大 Ring Buffer」当成终点。

第二层的证据在 `/proc/interrupts`、`/proc/softirqs`、`/proc/net/softnet_stat` 与 `mpstat -I SUM -P ALL 1` 里，`/proc/net/softnet_stat` 的每一行对应一个 CPU，前三个十六进制列依次是处理过的包数、因 backlog 满而丢弃的包数、以及因预算耗尽而被迫让出 CPU 的次数。

```bash
$ head -4 /proc/net/softnet_stat
000012a4 00000000 00000000 00000000 00000000 00000000 ...
00000f31 00000000 00000000 00000000 00000000 00000000 ...
00001008 00000000 00000000 00000000 00000000 00000000 ...
00000e77 00000000 00000000 00000000 00000000 00000000 ...

$ mpstat -I SUM -P ALL 1 3 | tail -8
Linux 6.6.0 (node-1)  12/21/2026  _x86_64_  (8 CPU)
Average:   CPU   intr/s   soft/s
Average:     0    1024     512
Average:     1    2048    1024
```

这段输出里的十六进制数字换算成十进制才是包数，`dropped` 持续增长说明每 CPU backlog 不够或处理太慢，`time_squeezed` 持续增长说明 NAPI 在一次软中断预算内没把队列清空，需要先核对核数、队列数与 `netdev_budget` 的配合。

软中断预算只能调节单核的处理时长，真正决定高流量下能不能处理过来的是队列与中断的分布；多队列网卡通过 RSS 按五元组哈希把包分到多个接收队列，每个队列对应一个中断，需要确认 `ethtool -l` 里的队列数没有被限制在 1，并且 `/proc/interrupts` 中各队列的中断分散在多个核上。

如果没有多队列网卡或队列数量不足，可以用 RPS 在软件层把包分发到其它核，RFS 再按流亲和把同一流的包留在处理该 socket 的核上以减少缓存未命中；RPS 会引入跨核 IPI 开销，RFS 需要配置 `rps_sock_flow_entries` 与每队列的 `rps_flow_cnt`，它们都是 CPU 换处理能力的交易。

中断绑核还有一个常被忽略的 NUMA 维度：网卡插在某个 NUMA 节点的 PCIe 槽上，如果中断被绑到另一个节点的 CPU，收包时访问的描述符与内存都在远端，延迟与带宽都会受影响；排查时可以用 `cat /sys/class/net/eth0/device/numa_node` 看网卡归属，再核对中断亲和性。

中断合并是另一个吞吐与延迟的旋钮，`ethtool -c` 查看 `rx-usecs` 与 `rx-frames`，调大后一次中断处理更多包、CPU 开销下降，但最坏情况会多等一个合并周期；`ethtool -C` 的 adaptive 模式让驱动按流量自动调整，低延迟服务则要确认合并阈值没有把尾延迟抬高。

发送与接收路径上的 offload 同样需要分清，TSO/GSO 把分段工作交给网卡或稍后批量处理，GRO 把同一流的多个小包聚合成大包再交给协议栈，LRO 在硬件层做类似的事但可能破坏转发与隧道场景的语义；`ethtool -k` 里显示 on 并不等于一定由硬件完成，虚拟化与转发路径上可能回退为软件实现。

累计计数器还需要按时间看变化率，`ethtool -S` 与 `nstat` 给出的都是开机以来的累计值，短时间的两次读数相减才能得到当前速率；如果只是看到某个计数非零就下结论，很容易把几周前的一次偶发丢包当成正在发生的故障。

第三层的证据在 `ss -tin` 与 `nstat -az` 里，`ss -tin` 展示每个连接的拥塞窗口、平滑 RTT、重传计数、发送队列与内存占用，`nstat -az` 则把 `/proc/net/netstat` 里的协议栈累计计数翻译成可读的名字。

```bash
$ ss -tin dst 10.0.0.12 | sed -n '1,5p'
State  Recv-Q Send-Q Local Address:Port Peer Address:Port
ESTAB  0      0      10.0.0.5:43122   10.0.0.12:8080
	 cubic wscale:7,7 rto:204 rtt:0.28/0.07 mss:1448 cwnd:10
	 send 14500000 pacing_rate 29000000 delivery_rate 9800000
	 bytes_acked:12034 bytes_received:8721 segs_out:120 segs_in:90
	 data_segs_out:88 retrans:0/0 send:0 recv:0

$ nstat -az TcpExtListenOverflows TcpExtListenDrops TcpExtTCPTimeouts
TcpExtListenOverflows           0                  0.0
TcpExtListenDrops               0                  0.0
TcpExtTCPTimeouts               0                  0.0
```

这里要分清两个计数器，`retrans:0/0` 的前后两个数字分别表示当前重传与总重传计数，长期不为零说明链路或接收端有丢包；`rtt` 是内核平滑后的往返时间，如果它远低于你在应用层看到的延迟，那么时间更可能花在 socket 排队、线程唤醒或应用处理上。

连接建立阶段的失败则要看 `nstat -az TcpExtListenOverflows TcpExtListenDrops` 这类计数，它们比 `netstat -s` 的整段文本更容易放进监控，也更容易在调参前后做差分；如果溢出计数增长，而 `somaxconn` 与应用的 `listen()` backlog 都没配好，那么连接队列就是首要嫌疑。

**分层定位的价值，在于用一条能证伪的顺序排除掉那些「调了也不会有用」的层。**

做完这一步，你手里应该已经有一份「哪几层有异常、哪几层比较干净」的记录；接下来我们把重点放到协议栈内部，看看一次 RPC 的延迟如何在缓冲区、队列与重传之间被拆开。

## 从一次 RPC 拆延迟：Buffer、队列与尾延迟

在讨论拥塞控制和缓冲区之前，我们先建立一个最小的时间账本：一次同步 RPC 从客户端应用调用发送开始，到客户端拿到响应为止，究竟经过了哪些可能排队的地方。

以同机房的一次 RPC 为例，路径可以拆成客户端序列化、`write` 或 `sendmsg` 进入内核、发送 socket 缓冲区排队、TCP 分段与拥塞窗口约束、qdisc 排队、驱动 TX Ring 与 DMA、物理链路传播、对端 RX Ring 与硬中断、NAPI 轮询与软中断、协议栈处理后进入接收 socket 队列、唤醒等待线程、服务端反序列化与处理，再把响应沿相反方向走一遍。

这条链路上除了物理传播与两端应用处理，其余每一段本质上都是一个排队系统：到达率接近服务能力时，队列长度会非线性上升，尾延迟因此比平均延迟高得多；这也是为什么只观察平均 RPC 延迟往往会漏掉最痛的那部分。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["序列化<br/>应用成本"] --> B["发送 socket 缓冲区<br/>ss Send-Q"]
    B --> C["TCP 分段与窗口<br/>cwnd、rwnd"]
    C --> D["qdisc 排队<br/>tc -s qdisc"]
    D --> E["TX Ring 与 DMA<br/>ethtool -S"]
    E --> F["物理传播<br/>距离与介质"]
    F --> G["RX Ring 与 NAPI<br/>softnet_stat"]
    G --> H["接收 socket 队列<br/>Recv-Q"]
    H --> I["唤醒与反序列化<br/>runqlat、应用指标"]

    classDef path fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef net fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    class A,B,C,D,E,G,H,I path
    class F net
```

如上图所示，把延迟拆成「固定成本」与「排队成本」之后，很多调优方向就自然分开了：序列化和系统调用属于固定成本，缓冲区、qdisc 与拥塞窗口属于排队成本，而物理传播只受距离支配。

物理传播这一段经常被忽略，但它的量级决定了其他优化是否值得做：光在光纤中的传播速度大约是每微秒 200 米，同机房往返通常只有零点几毫秒，而跨越一千公里的往返光程就要十毫秒左右。

这也就意味着，同机房 RPC 的延迟预算主要花在协议栈、排队与应用处理上，优化缓冲区或减少系统调用可能有明显收益；跨地域 RPC 的预算里物理传播占了大头，真正有效的动作是减少往返次数、批量请求或者把计算放到离数据更近的地方。

在这条路径上，TCP 分段、重传与窗口更新的完整机制，以及 socket 收发缓冲区的内核结构，我在 [[Linux/网络协议栈与套接字/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机|TCP 与 IP 协议栈内核实现]] 和 [[Linux/网络协议栈与套接字/03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区|Socket 内核深度解析]] 两篇里已经拆过，这里只保留它们对延迟拆解有用的结论。

接下来看缓冲区这一层，发送 socket 缓冲区、接收 socket 缓冲区、qdisc 队列、TX Ring 与 RX Ring 都可以看成弹性队列，容量太小会在高峰丢包或阻塞生产者，容量太大则把丢包换成了排队延迟。

这个现象叫 Bufferbloat，它之所以危险，是因为延迟上升时系统看起来一切正常：没有丢包、没有重传、CPU 也不高，只是每个请求都在队列里多等了几十毫秒，队列占用还会随着流量增长而自我强化。

在 Linux 上，入口处的第一道延迟控制是 qdisc，多数现代发行版把默认队列设为 `fq_codel`，它按流分队列并内嵌 CoDel 算法，当排队时间持续超过目标值时就主动丢包，把延迟压回可控范围。

```bash
$ tc qdisc show dev eth0
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514
  target 5ms interval 100ms memory_limit 32Mb ecn

$ tc -s qdisc show dev eth0 | sed -n '1,6p'
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514
  target 5ms interval 100ms memory_limit 32Mb ecn
 Sent 123456789 bytes 456789 pkt (dropped 12, overlimits 0 requeues 3)
 backlog 0b 0p requeues 3
```

上面输出里的 `target 5ms` 与 `interval 100ms` 是 CoDel 的两个经典默认值，`dropped` 与 `backlog` 直接告诉你排队是否发生在上行出口；需要注意的是 qdisc 只约束发送方向，接收方向的排队发生在接收 socket 缓冲区与协议栈 backlog 里。

发送侧是否填满，可以通过 `ss -ti` 的 `send` 队列、`cwnd`、`rwnd_limited` 与 `sndbuf_limited` 判断，如果连接长期受接收窗口限制，那么瓶颈可能不在本机发送缓冲区，而在对端读取速度或接收缓冲区；如果长期受发送缓冲区限制，才轮到检查本机的 `tcp_wmem` 与应用写入节奏。

接收侧的排队常常发生在应用来不及读的时候，`Recv-Q` 非零表示数据已经到达 socket 队列但还没被应用取走，这时调大 `tcp_rmem` 只会让更多数据提前进入内存，不会让应用处理更快；你要么提升消费线程的并行度，要么减少每次请求的拷贝与反序列化成本。

再看拥塞控制，它只负责一件事：决定在收到 ACK 之前能向网络里注入多少数据，具体窗口增长、慢启动、快速恢复与 ECN 的机制，我在 [[Linux/网络协议栈与套接字/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化|TCP 性能调优]] 那一篇里已经拆过，这里只保留它对吞吐与尾延迟真正有影响的部分。

慢启动阶段每经过一个 RTT 窗口近似翻倍，Linux 的初始拥塞窗口通常是 10 个 MSS 左右，所以一条新连接或空闲后重新启动的连接，往往要经过几个 RTT 才能把窗口撑到链路容量；对于大量短连接 RPC，连接池复用比调大初始窗口更重要。

应用层的发送行为也会改变这条链路的延迟，Nagle 算法会把小写入攒到前一个包被确认后再发，延迟 ACK 又会推迟确认，两者叠加时小请求 RPC 可能凭空多等几十毫秒；对延迟敏感的小包服务通常设置 `TCP_NODELAY`，但代价是小包数量增加、CPU 与网络开销上升。

另一种把延迟责任归错层的方式是只看两端抓包时间：在客户端与服务端同时用 `tcpdump -ttt` 记录，对比请求离开本机网卡与到达对端网卡的时间差，可以把链路与中间设备的时间单独量出来；如果两端网卡时间差很小而应用延迟很大，问题就在主机协议栈或应用内部。

不过抓包本身会带来开销，时间戳精度也受网卡与内核时钟源影响，高流量下抓包丢包会让结论失真；做精确测量时优先用 `SO_TIMESTAMPING` 或内核 tracepoint，把抓包留给结构确认与关键包分析。

丢包后的代价分两种：收到三个重复 ACK 时会进入快速恢复，窗口减半并且通常在一个 RTT 左右恢复；如果发生超时重传，最小 RTO 是 200 毫秒量级，这一次超时就会把 P999 直接抬到几百毫秒，即使同机房 RTT 只有零点几毫秒。

这也是为什么在微秒级同机房服务里，极低的丢包率仍然值得追查，因为每一次触发 RTO 的丢包都会在长尾上留下一个远高于正常值的尖刺；而 BBR 这类不把丢包当作唯一拥塞信号的算法，在有随机丢包的链路上更稳，但它并不能消除队列，也不保证与所有流公平共存。

ECN 提供的是另一条路径：交换机或路由器在队列即将溢出时标记 CE 位，接收端在 ACK 里回传，发送端据此降速而不必等包被丢掉，`net.ipv4.tcp_ecn` 的默认值 2 表示接受对端的 ECN 请求，1 则同时在主动连接里请求启用；新内核还扩展了 Accurate ECN 的取值，跨设备部署时要确认两端与中间设备都支持。

如果你想确认延迟到底在 TCP 之下还是在 TCP 之上，可以先用 `tcprtt` 这类 BCC 工具看内核记录的 RTT 分布，再用 `runqlat` 看线程被唤醒后的调度等待；如果 RTT 很低、调度等待也正常，而应用延迟依然高，那么线索就在 socket 队列、应用处理或下游依赖上。

```bash
$ sudo tcprtt -i 5
     usecs               : count     distribution
         0 -> 1          : 12034    |********************************|
         2 -> 3          : 89       |                                |
         4 -> 7          : 12       |                                |
        16 -> 31         : 1        |                                |

$ ss -tin dst 10.0.0.12 | grep -o 'rtt:[^ ]*'
rtt:0.27/0.05
```

这里的 `tcprtt` 读的是内核侧记录的往返时间，它能帮你排除链路与 TCP 重传层面的问题，却不会把 socket 排队与应用处理时间算进去；`ss` 的 `rtt` 是单个连接的平滑值，两者差一个量级时，不要把责任继续归给网络。

`ss -ti` 里的 `pacing_rate` 与 `delivery_rate` 还能区分发送节奏被 pacing 限制还是被接收窗口限制，`delivery_rate` 长期低于 `pacing_rate` 说明实际交付受对端或路径影响，而不是本机发得不够快；把它们与 `rwnd_limited`、`sndbuf_limited` 一起看，比只盯 `cwnd` 更容易找到真正的约束点。

协议栈里还有一个常被忽略的固定成本来源，那就是 netfilter 与 conntrack 的逐包处理，规则链按包遍历，规则越多每条包经过的钩子点开销越大，转发、NAT 或大量短连接场景下还会叠加连接跟踪表的创建与查找成本。

规则数量增加带来的通常是近似线性的匹配成本，而不是什么指数爆炸；真正的办法是用 nftables 的 set/map 或 ipset 把逐条匹配换成集合查找，或者把不需要的钩子点剪掉，具体机制可以回看 [[Linux/网络转发与虚拟网络/08 netfilter 与 nftables——五个钩子点与它们挂的东西|netfilter 与 nftables]] 与 [[Linux/网络转发与虚拟网络/09 conntrack——连接跟踪、NAT 与表满|conntrack]]。

**协议栈调优能改变的，是每一层队列的长度、调度方式与丢失策略；它改不了物理距离，也改不了两端应用的处理速度。**

理解了延迟如何被拆开，我们就可以回头看那些散发着「万能参数」气质的 `sysctl` 项了，看看每一个参数究竟在改哪一段队列，以及它的代价是什么。

## sysctl 调的是什么：缓冲区、拥塞控制与连接管理

很多人把 `/etc/sysctl.d/99-network.conf` 当成一份从线上机器抄来的咒语，改完参数就算完成调优，但如果你不知道每个参数改的是哪一层，那么它既可能没生效，也可能在另一种链路或另一种负载下变成负担。

先明确一个前提，`sysctl` 修改的是内核的默认值与上限，不是网卡的物理带宽，也不是应用的逻辑；许多参数只对新连接或新分配的对象生效，已有连接往往继续沿用建立时的值，修改后必须重新建立连接并用 `ss -ti` 核对实际状态。

另外，网络相关的很多 sysctl 是按 network namespace 隔离的，容器里的修改只影响容器自己的视图，宿主机的 `ethtool` 配置也不会跟着进去；在生产环境里，改配置前先确认自己所在的 netns，改完用 `sysctl -p` 或重启对应单元加载，并准备回滚。

第一组参数是 socket 缓冲区，理解它们的钥匙是带宽延迟积 BDP，即在途数据量等于带宽乘以 RTT；以 1Gbps、RTT 50 毫秒的链路为例，BDP 约 6.25MB，发送窗口至少要到这个量级才能填满管道。

不过实际的发送窗口还要受接收窗口 `rwnd` 约束，而接收窗口又与接收缓冲区自动调优相关，所以只调大发送缓冲区而不让对端接收缓冲区跟上，吞吐仍然上不去。

`tcp_rmem` 与 `tcp_wmem` 都是三元组，依次是最小值、默认值与最大值，自动调优会在范围内根据实测的带宽延迟积调整接收缓冲区，`tcp_moderate_rcvbuf=1` 控制是否开启接收侧自动调优；很多低吞吐场景根本不需要把最大值抬到百兆字节。

```bash
$ sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem \
         net.core.rmem_max net.core.wmem_max net.ipv4.tcp_moderate_rcvbuf
net.ipv4.tcp_rmem = 4096	131072	6291456
net.ipv4.tcp_wmem = 4096	16384	4194304
net.core.rmem_max = 212992
net.core.wmem_max = 212992
net.ipv4.tcp_moderate_rcvbuf = 1
```

这组输出里最容易混淆的是 `net.core.rmem_max` 与 `tcp_rmem` 的最大值，前者约束应用显式 `setsockopt(SO_RCVBUF)` 能设到多大，后者约束自动调优能长到多大；应用一旦显式设置 `SO_RCVBUF`，接收侧自动调优会被关闭，缓冲区被固定住，压测时 iperf3 的 `-w` 参数也会造成同样效果。

这意味着在调优场景里，如果你用 `iperf3 -w 4M` 测出了一个数，又用不带 `-w` 的 iperf3 测出另一个数，两者比较的其实是「固定缓冲区」与「自动调优」两种不同的路径，不能直接把差异算到某个 sysctl 头上。

第二组参数是拥塞控制与队列规则，Linux 默认的拥塞控制通常是 CUBIC，`net.ipv4.tcp_congestion_control` 可以切换，`net.core.default_qdisc` 决定新接口的默认 qdisc；BBR 依赖 pacing 发送，配合 `fq` 调度器能获得更平稳的发送节奏，没有 `fq` 时新内核会用内部 pacing 兜底，但实际效果仍要以测试为准。

BBR 的价值主要在高 BDP、存在随机丢包的链路上，它用瓶颈带宽与最小 RTT 估计发送速率，而不是把丢包当成唯一信号；在同机房短 RTT 场景里，CUBIC 往往已经够用，切换到 BBR 未必带来收益，还可能与其它流产生公平性争议。

数据中心内部还可以考虑 DCTCP 这类基于 ECN 的算法，前提是交换机与接收端都支持相应标记，否则算法退化回丢包反馈，调参就失去了意义；因此选择拥塞控制时，要同时看链路特征、对端能力与混跑流的情况。

应用侧的 socket 选项常常比 sysctl 更直接，`TCP_NODELAY` 关闭 Nagle、`TCP_QUICKACK` 让内核尽快回复 ACK、`SO_REUSEPORT` 让多个进程分担监听队列、`SO_BUSY_POLL` 让线程主动轮询网卡而不是等中断；这些选项都针对单个连接，改动前要确认应用与库是否已经设置，不能只看系统级默认值。

`SO_RCVBUF` 与 `SO_SNDBUF` 一旦显式设置就固定了缓冲区，并且会改变自动调优行为；很多框架在连接池里默认调用 `setsockopt`，导致你在 sysctl 里调大的上限根本没有被用到，排查时可以用 `ss -tm` 或 `getsockopt` 核对每个连接的 `skmem` 上限。

第三组参数与连接建立和回收有关，应用调用 `listen(fd, backlog)` 时，完整连接队列的上限取 `backlog` 与 `net.core.somaxconn` 的较小值，5.4 之后 `somaxconn` 的默认值从 128 提高到了 4096，但很多应用仍然硬编码一个很小的 backlog，只改内核参数并不能解决问题。

半连接队列由 `tcp_max_syn_backlog` 约束，其默认值会随内存规模与哈希表大小计算，直接在目标机器上读出来比背一个固定数字更可靠；当 SYN 队列打满而 `tcp_syncookies` 开启时，内核会用 SYN Cookie 继续完成握手，避免直接丢弃。

```bash
$ sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog \
         net.ipv4.tcp_syncookies
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
net.ipv4.tcp_syncookies = 1

$ ss -lnt 'sport = :8080'
State  Recv-Q Send-Q Local Address:Port Peer Address:Port
LISTEN 0      4096   0.0.0.0:8080       0.0.0.0:*

$ nstat -az TcpExtListenOverflows TcpExtListenDrops
TcpExtListenOverflows           0                  0.0
TcpExtListenDrops               0                  0.0
```

对监听套接字来说，`ss -lnt` 的 `Send-Q` 列显示的是当前 backlog 上限，`Recv-Q` 是已经完成握手但还没被应用 `accept()` 取走的连接数，当它长期接近 `Send-Q` 且 `ListenOverflows` 在涨时，说明应用 accept 的速度跟不上连接到达的速度。

把 `somaxconn` 与 backlog 都调大只是给突发连接一个缓冲窗口，并没有提高应用 accept 的吞吐；如果是客户端侧大量短连接导致端口与 TIME_WAIT 堆积，更根本的解法是连接池复用，而不是不断缩短 TIME_WAIT 或扩大端口范围。

TIME_WAIT 持续 2MSL，Linux 上通常约 60 秒，它保护的是旧连接的延迟包不会污染新连接；`tcp_tw_reuse` 允许客户端在时间戳可靠的前提下复用处于 TIME_WAIT 的端口，只适用于主动发起连接的一侧，并且要求 `tcp_timestamps` 开启。

曾经流行过的 `tcp_tw_recycle` 在 4.12 内核里已经被删除，它在 NAT 环境下会因为不同客户端时间戳不可比而误拒连接，任何还在依赖它的旧配置都应该清理；`tcp_fin_timeout` 只影响 FIN_WAIT_2 的停留时间，并不能缩短 TIME_WAIT。

如果客户端确实需要更多端口，可以先看 `net.ipv4.ip_local_port_range` 的默认范围，再把范围扩大并核对防火墙与对端端口限制；但这只是缓解手段，真正的目标是减少短连接数量、复用五元组之外的连接资源，或者在压力大时使用连接池与长连接。

```bash
$ sysctl net.ipv4.ip_local_port_range net.ipv4.tcp_tw_reuse \
         net.ipv4.tcp_timestamps net.ipv4.tcp_fin_timeout
net.ipv4.ip_local_port_range = 32768	60999
net.ipv4.tcp_tw_reuse = 0
net.ipv4.tcp_timestamps = 1
net.ipv4.tcp_fin_timeout = 60

$ ss -ant | awk 'NR>1 {print $1}' | sort | uniq -c | sort -rn
  12034 ESTAB
    812 TIME-WAIT
     42 LISTEN
```

上面这段统计里 TIME_WAIT 的数量本身不是故障，要看它是否集中在某台短连接客户端、是否接近端口范围上限，以及服务端是否错误地主动关闭了大量连接。

还有一组参数常被用来「防僵尸连接」，即 `tcp_keepalive_time`、`tcp_keepalive_intvl` 与 `tcp_keepalive_probes`，它们的默认值是空闲 7200 秒后开始探测、每 75 秒一次、连续 9 次失败后断开；把探测调激进一些可以帮助清理中间设备静默断开的连接，但内核 Keepalive 只能发现传输层失活，发现不了应用层死锁。

因此生产上的长连接通常要叠加应用层心跳，TCP Keepalive 负责兜底，应用心跳负责暴露进程卡死；两者的间隔要与负载均衡、NAT 与防火墙的空闲超时对齐，否则连接会在中间设备上先一步被回收。

第四组参数是软中断预算，`net.core.netdev_budget` 限制一次软中断轮询最多处理多少包，`net.core.netdev_budget_usecs` 限制一次处理的最长时间，`net.core.netdev_max_backlog` 限制每 CPU 的接收 backlog 长度；调大这些值能让高流量下少丢包，但也会延长软中断占用 CPU 的时间。

```bash
$ sysctl net.core.netdev_budget net.core.netdev_budget_usecs \
         net.core.netdev_max_backlog
net.core.netdev_budget = 300
net.core.netdev_budget_usecs = 2000
net.core.netdev_max_backlog = 1000
```

软中断的优先级高于普通进程，预算过大会让应用线程在高流量时更难获得 CPU，表现为应用延迟上升而网络吞吐没有明显改善；预算过小又会频繁出现 `time_squeezed`，让 NAPI 提前退出轮询，所以这三个参数必须与队列数量、核数和业务延迟预算一起看。

至于 `net.core.rmem_default` 与 `wmem_default`，它们只影响未显式设置缓冲区的 socket 初始值，盲目调大只会让大量空闲连接各自占用更多内存；把默认值保持克制，用 `tcp_rmem` 与 `tcp_wmem` 的自动调优去适应高 BDP 链路，通常是更稳妥的起点。

下面这张表把三类常见场景的主旋钮与代价放在一起，你可以把它当作讨论起点，而不是可以直接复制的配方。

| 场景 | 主要调节点 | 代价与边界 |
| :--- | :--- | :--- |
| 高吞吐长链路 | 提高 `tcp_rmem` 与 `tcp_wmem` 上限，启用自动调优，评估 BBR 与 `fq` | 高 BDP 才需要大窗口，内存随并发增长 |
| 同机房低延迟 RPC | 控制缓冲区上限，评估 ECN 或 DCTCP，关注 qdisc 排队与连接建立 | 过大缓冲区制造排队，BBR 收益有限 |
| 高并发短连接 | 连接池复用，核对 `somaxconn` 与应用 backlog，观察 `ListenOverflows` | 调大队列只缓冲突发，不提升 accept 吞吐 |
| 丢包型接收瓶颈 | 查 `rx_missed` 与 `softnet_stat`，增加队列、绑核、调预算 | 调大预算挤占应用 CPU，不解决单核瓶颈 |

从这张表不难看出，同一个参数在不同场景里可能方向相反，所以「生产环境通用调优模板」这种说法本身就不成立；更可靠的做法是先确定延迟预算与瓶颈层，再挑选一到两个参数做单变量实验。

把这些参数写进 `/etc/sysctl.d/` 只是持久化手段，真正生效还要确认 initramfs、容器运行时或 cloud-init 没有在后面覆盖它们；改完可以用 `sysctl -p` 加载指定文件再复查一遍，重启后也再读一次，避免出现配置文件存在但值被其它片段覆盖的情况。

**sysctl 调优的本质，是在内存、排队延迟、CPU 时间与突发吸收能力之间做显式交换。**

## 用 iperf3 与 netperf 做可复现的压测

知道了参数在做什么，接下来就要解决「怎么知道改完有没有用」的问题，网络基准测试的难点不在于敲出 iperf3 命令，而在于让前后两次测量只在你想验证的那个变量上不同。

我习惯把一次有效的压测分成五步：记录基线环境与参数、明确假设、一次只改一个量、用同一组负载复测多次、再把结果与现场计数器对齐；缺少任何一步，漂亮的数字都可能是噪声或环境差异。

基线环境至少要记录内核版本、网卡型号与驱动版本、协商速率与双工、offload 开关、qdisc、拥塞控制、socket 缓冲区配置、CPU 频率策略以及是否经过虚拟化或隧道；这些信息不写进报告，几周后没人能复现同一组数字。

```bash
$ uname -r; ethtool -i eth0 | grep -E 'driver|version|firmware'
$ ethtool eth0 | grep -E 'Speed|Duplex|Link detected'
$ ethtool -k eth0 | grep -E 'offload|segmentation|receive-offload'
$ tc qdisc show dev eth0
$ sysctl net.ipv4.tcp_congestion_control net.core.default_qdisc \
         net.ipv4.tcp_rmem net.ipv4.tcp_wmem
$ cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor
```

这段命令不会产生吞吐数字，却是压测报告里最值钱的部分；把内核、驱动、offload、qdisc、拥塞控制与频率策略固定下来，后面的差分才有解释力。

iperf3 的基本用法很直接，服务端执行 `iperf3 -s`，客户端执行 `iperf3 -c <server>` 启动一条 TCP 流，`-t` 指定持续秒数，`-O` 跳过前几秒的预热，`-P` 指定并发流数，`-w` 指定 socket 缓冲区，`-R` 测试服务端到客户端的反向路径。

```bash
# 服务端
$ iperf3 -s -p 5201

# 客户端：60 秒、4 流、跳过前 10 秒预热、输出 JSON
$ iperf3 -c 10.0.0.12 -p 5201 -t 60 -O 10 -P 4 -J > after.json

# 反向测试：由服务端向客户端发送
$ iperf3 -c 10.0.0.12 -p 5201 -t 60 -R

# UDP 测试：指定发送速率与包长，观察丢包率与抖动
$ iperf3 -c 10.0.0.12 -p 5201 -u -b 1G -l 1400 -t 30
```

这几个参数里最容易被误用的是 `-w` 与 `-P`，`-w` 会显式设置 socket 缓冲区并可能关闭自动调优，`-P` 则让多条流分摊到不同 CPU 与队列上，所以单流跑不满万兆不代表链路有问题，可能只是单核处理能力先到顶了。

观察 iperf3 输出时，除了 `sender` 与 `receiver` 两行的比特率，还要看 `Retr` 列与 CPU 占用，`Retr` 持续增加说明路径上存在丢包或发送端被窗口限制，而 `sender` 与 `receiver` 差异大时通常是接收端来不及处理或接收缓冲区不够。

```bash
$ iperf3 -c 10.0.0.12 -t 60 -P 4
[ ID] Interval           Transfer     Bitrate         Retr
[  5]   0.00-60.00 sec  6.10 GBytes   873 Mbits/sec    0
[  7]   0.00-60.00 sec  6.08 GBytes   870 Mbits/sec    0
[  9]   0.00-60.00 sec  6.11 GBytes   874 Mbits/sec    2
[ 11]   0.00-60.00 sec  6.09 GBytes   871 Mbits/sec    0
[SUM]   0.00-60.00 sec 24.38 GBytes  3.49 Gbits/sec    2
```

这段输出里 `[SUM]` 行才是多流聚合结果，单看某一条流的瞬时比特率没有意义；如果 `[SUM]` 远低于链路速率但各核软中断已经饱和，那么瓶颈在接收处理而不是带宽。

一个常见误区是在同一台机器上用 loopback 地址测 iperf3，然后拿这个数字去证明网卡或交换机的调优有效；loopback 走的是内核内部的软件路径，没有物理链路、没有 DMA 与真实的中断分布，它只能验证协议栈本身的粗略吞吐。

测试时长也不能太短，TCP 慢启动、接收缓冲区自动调优与 BBR 的状态机都需要时间进入稳态，30 到 60 秒是比较实用的窗口，长链路或高 BDP 场景还要更长；但测试过长又会让背景流量与性能波动混进来，所以最好重复三次看离散程度。

```bash
$ iperf3 -c 10.0.0.12 -t 30 -J | python3 -c '
import json, sys
d = json.load(sys.stdin)
r = d["end"]["sum_received"]
s = d["end"]["sum_sent"]
print("throughput_gbps=%.3f retransmits=%d" % (
    r["bits_per_second"] / 1e9, s["retransmits"]))
'
throughput_gbps=9.412 retransmits=0
```

压测期间一定要同步看 CPU 与中断分布，`mpstat -P ALL 1` 看每核的软中断与用户态占用，`cat /proc/interrupts` 看网卡中断是否集中在某一核，`ss -ti` 看实际连接的 `cwnd`、`rtt` 与重传，否则你无法区分「链路只有这么多」与「接收端单核跑满了」。

```bash
$ mpstat -P ALL 1 5 | grep -E 'CPU|%usr|%sys|%soft'
$ cat /proc/interrupts | grep -E 'eth0|ens'
$ ss -tin dst 10.0.0.12 | grep -E 'cwnd|rtt|retrans|send'
```

这段观察里如果某一核的软中断占比长期接近满载而其它核空闲，说明问题在中断与队列分布，不在 TCP 窗口；如果 `ss` 显示 `cwnd` 很小、`rtt` 正常且重传很少，说明接收窗口或发送缓冲区限制了吞吐，这时候再去调 `tcp_rmem`/`tcp_wmem` 才有针对性。

吞吐型测试用 iperf3 比较合适，请求响应型负载则更适合 netperf，`TCP_RR` 测的是长连接上一次请求一次响应的速率，`TCP_CRR` 每次事务都重新建立连接，`TCP_STREAM` 与 `UDP_RR` 分别覆盖流式吞吐与无连接回应场景。

```bash
$ netserver -p 12865
$ netperf -H 10.0.0.12 -p 12865 -t TCP_RR -l 30 -- -r 100,100
$ netperf -H 10.0.0.12 -p 12865 -t TCP_CRR -l 30 -- -r 100,100
$ netperf -H 10.0.0.12 -p 12865 -t TCP_STREAM -l 30
```

`TCP_RR` 输出里的 `Trans. Rate per sec` 是每秒事务数，取倒数再乘以事务次数可以得到平均往返延迟，但这个平均值掩盖了尾延迟；如果服务关注 P99，必须同时采集应用侧直方图或用 eBPF 记录单次请求时间，不能只看 netperf 的一行汇总。

`TCP_RR` 与 `TCP_CRR` 的差距反映的就是连接建立成本，短连接服务拿长连接的 `TCP_RR` 数字做容量规划会明显高估；同样，`UDP_RR` 没有重传与拥塞控制，不能用来推断可靠传输协议的延迟。

用 netperf 做请求响应测试时，`-r` 的请求与响应大小要贴近业务，`64,64` 与 `1024,1024` 得到的事务速率不可比，因为小包更容易受 Nagle、延迟 ACK 与每包处理开销影响；测试前还要确认连接是否复用、是否启用 TCP_NODELAY、是否经过 TLS 与代理，否则得到的只是裸 TCP 的乐观上限。

测试拥塞控制时还要记得，BBR 与 CUBIC 的稳态行为不同，BBR 需要经历带宽探测周期，短时间测试可能只测到它的爬坡或探测阶段；要比较两者，至少要让测试持续到窗口与速率进入稳态，并分别观察重传、RTT 与 P99，而不是只看总吞吐。

UDP 测试没有重传兜底，`-b` 指定的速率超过路径能力后，接收端会直接出现丢包与抖动，`iperf3` 的 `Lost/Total Datagrams` 比 TCP 的 `Retr` 更接近网络真实丢包；但 UDP 结果受应用发包节奏与接收缓冲区影响，不能简单等同于链路的绝对能力。

无论用哪个工具，测试场景都要尽量匹配生产：请求大小、并发连接数、读写比例、连接复用方式、TLS 是否开启、代理是否在路径上，都会改变结果；拿裸 TCP 的万兆线速去论证一个经过七层代理的 HTTP 服务性能，是没有意义的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["记录基线与环境"] --> B["提出单变量假设"]
    B --> C["运行同一组压测负载"]
    C --> D["同步采集 CPU、软中断与 ss 状态"]
    D --> E{"结果可复现且指标改善?"}
    E -- "否" --> F["回退改动并保留记录"]
    E -- "是" --> G["固化配置与复测条件"]

    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ask fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    classDef endn fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class A,B,C,D,G step
    class E,F ask
```

如上图所示，基准测试是一个闭环而不是一次性的命令执行：你提出假设、改一个变量、运行同一负载、核对现场计数、重复验证，再决定是否固化配置；如果结果无法在相同条件下复现，正确的结论是「不知道」，而不是「有效」。

做差分对比时，JSON 输出比肉眼读表可靠，`iperf3 -J` 把结果写成结构化字段，你可以用脚本提取 `sum_received.bits_per_second`、`sum_sent.retransmits` 等值并连同环境信息存档；时间戳、内核版本与命令参数一起保存，才能组成一份可复现的实验记录。

还有一种容易被忽略的干扰是频率与功耗策略，CPU 在节能与性能模式之间切换会让同一命令测出不同的软中断吞吐；压测前要固定频率策略、关闭无关后台任务，并确认没有其它流量共享同一张网卡或同一队列。

如果测试经过虚拟化环境，就更要注意虚拟网卡的队列数、host 侧的 vhost 线程、虚拟机 steal time 与宿主机邻居的干扰，这些因素会在下一节展开；在没有排除它们之前，把吞吐差异归因到 guest 内部某个 sysctl 上，往往会得出错误结论。

**基准测试的产出不是一个绝对值，而是一组可复现的差分证据与它成立的前提条件。**

## 虚拟化、隧道与中间设备的偏差

在物理机上跑出来的调优结论，放到容器、虚拟机或经过隧道与负载均衡的路径上经常会失效，原因不是参数错了，而是数据包实际经过的路径与观测点已经变了。

容器网络是最常见的一层偏差，容器通常拥有独立的 network namespace 与 veth 对，容器内的 `sysctl` 只作用于它自己的 netns，容器里也看不到宿主机的物理网卡；真正决定出口排队与带宽的，往往是宿主机侧的网桥、veth、qdisc，或者云平台的虚拟网卡。

veth 对的一端在容器内、另一端在宿主机网桥上，数据包从一个 netns 进入另一个 netns 要经过交叉设备与协议栈处理，如果中间还有 OVS、netfilter、conntrack 与隧道封装，每一跳都会增加处理成本与排队点；在容器里跑 iperf3 测出的吞吐，可能同时受容器内 qdisc、宿主机桥、宿主机网卡与云平台流控四层约束。

隧道与 overlay 带来的另一个问题是 MTU，VXLAN 或 Geneve 封装会额外占用几十字节，若没有相应缩小内层 MTU 与 MSS，大包要么被分片、要么在 PMTU 发现失败时被黑洞悄悄丢掉，表现是「小包正常、带宽测试上不去」。

处理这类问题的常见做法是把内层 MTU 设到 1400 到 1450 之间，并在边界设备上配合 TCP MSS clamping，让三次握手时协商出的 MSS 与路径实际容量一致；调整后要用 `ping -M do -s` 或 `tracepath` 验证大包路径，而不是只看接口状态。

```bash
$ ip link show eth0 | grep -o 'mtu [0-9]*'
mtu 1500

$ ping -M do -s 1472 -c 2 10.0.0.12
# 1472 字节负载加 28 字节 IP/ICMP 头正好 1500，超过路径 MTU 会失败

$ ip link set dev eth0 mtu 1450
$ ping -M do -s 1422 -c 2 10.0.0.12
```

虚拟化网络还有一层 offload 偏差，guest 里的 `ethtool -k` 可能显示 TSO/GSO/GRO 这些特性为 on，但实际能否由硬件完成取决于 virtio 队列、host 的 vhost 实现与底层网卡；某些特性会以软件方式回退，表面上功能正常，CPU 开销却显著上升。

因此在虚拟机或容器里做网络调优，先看 `ethtool -k` 里的 `[fixed]` 与 `[requested on]` 标记，再用 `ethtool -S` 观察驱动计数，并结合 `mpstat` 的软中断占比确认卸载是否真的生效；只看 guest 里的一个 `ethtool` 输出，无法判断卸载最终由谁完成。

虚拟化平台通常还提供 SR-IOV 或直通网卡，把虚拟功能直接分配给虚拟机以减少 vhost 与虚拟交换机这一跳，它的代价是宿主机侧失去部分可见性与管理能力；普通 virtio 网卡则依赖 host 侧的 vhost 线程与队列调度，宿主机 CPU 饱和会直接表现为 guest 的收包延迟与吞吐下降。

云平台的限速往往按实例规格与网络包速率共同计算，小包到达包速率上限时，即使字节带宽远未用满，吞吐也会被压住；这类限制在 guest 里看起来像丢包或延迟，只能通过平台监控与跨实例压测确认，调大 guest 的缓冲区无法改变配额。

如果使用了 bond 或 team，单流哈希不均会让监控看到总带宽还有余量而某一成员链路已经打满；核对 `/proc/net/bonding/bond0` 中各成员的流量与错误计数，再结合 `ethtool -S` 判断是否需要调整哈希策略或拆分连接。

```bash
$ ethtool -k eth0 | grep -E 'segmentation|receive-offload|checksum'
tcp-segmentation-offload: on
generic-segmentation-offload: on
generic-receive-offload: on
tx-checksum-ip-generic: on
$ ethtool -k eth0 | grep fixed | head -4
large-receive-offload: off [fixed]
```

云环境的带宽与延迟通常还受实例规格、突发积分、网卡队列数与平台流控影响，虚拟机看到的链路速率只是上限描述，实际可用带宽可能在平台侧被整形；跨可用区与跨地域的延迟也主要由物理拓扑决定，不可能靠 guest 内的 sysctl 缩短。

链路聚合、多路径与 ECMP 还引入了一个常被误解的现象：单个 TCP 流经过哈希后往往只走一条成员链路或一个队列，因此单流吞吐可能远低于聚合带宽，而多流测试才接近总容量；测试时要用 `-P` 多流对比单流，并结合交换机的哈希策略理解结果。

防火墙、负载均衡与 NAT 网关处在路径中间时，会把一次端到端连接拆成两段甚至三段，延迟预算是各段之和，而中间设备的空闲超时会静默回收长连接，这就是为什么 Keepalive 与应用心跳必须早于中间超时。

连接跟踪表满也会造成看似随机的丢包，`dmesg` 里会出现 `nf_conntrack: table full, dropping packet` 之类的提示，`conntrack -S` 或 `nf_conntrack_count` 能看出表项数量；当丢包发生在中间设备而不是两端主机时，主机侧的 `ss` 与 TCP 重传计数往往只能看到结果，看不到原因。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["容器内 socket<br/>netns 内 sysctl"] --> B["veth 对<br/>容器内 qdisc"]
    B --> C["网桥或 OVS<br/>宿主机 netfilter"]
    C --> D["virtio 与 vhost<br/>guest offload"]
    D --> E["隧道封装<br/>MTU 与 MSS"]
    E --> F["宿主机物理网卡<br/>平台流控与开关计数"]

    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef edge fill:#282a36,stroke:#ff79c6,color:#f8f8f2
    class A,B,C,D,E step
    class F edge
```

如上图所示，容器到物理网卡之间可能同时存在 veth、网桥或 OVS、vhost/virtio 与隧道等节点，任何一段的 qdisc 或队列打满都会在端到端测量里表现为「网络慢」；定位时要能说出包经过了哪些设备，以及每个设备的计数器归谁采集。

在抓包与路径确认上，[[Linux/网络转发与虚拟网络/13 抓包与故障定位——抓不到包说明什么|抓包与故障定位]] 那一篇给出了更完整的取舍方法，这里只需要记住，当路径上存在你看不到的中间设备时，只基于两端主机的调参结论必须打折。

对这类环境，最有效的办法通常不是继续叠加 sysctl，而是先画清拓扑与责任边界：主机侧的问题交给主机侧团队查 qdisc、软中断与物理网卡，云平台侧的流控与限速用平台指标确认，容器内只负责校验自己的 netns 配置与 socket 行为。

**当路径上存在你观察不到的中间设备时，只基于两端主机的调参结论都必须打折。**

还需要注意可观测性的变化：经过隧道或代理后，`tcpdump` 抓到的包可能已经在两端被改写或分片，`ss` 看到的只是本机 socket 的状态，中间设备的排队与丢弃要靠交换机计数器、云监控或 eBPF 在转发路径上采集。

## 调优清单与反例

把前面几节收拢起来，网络调优的顺序可以写成一条很朴素的路线：先冻结基线并确认业务指标，再从网卡与软中断排除硬丢包，接着根据路径距离设置缓冲区与拥塞控制，最后处理连接队列、中间设备与容器边界，每改一项都用同一负载复测。

我通常会把这份顺序与每一步的验证点画成一张决策图，现场遇到问题时按图中的否定出口走，避免在已经证明正常的层上反复调参。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["确认业务 P99 与吞吐异常"] --> B{"rx_missed 或 rx_fifo 是否增长?"}
    B -- "是" --> C["查多队列、绑核、Ring Buffer 与软中断预算"]
    B -- "否" --> D{"softnet dropped 或 squeezed 是否增长?"}
    D -- "是" --> E["查队列分布与 netdev_budget"]
    D -- "否" --> F{"ss 中 cwnd 是否受限于 rwnd 或缓冲区?"}
    F -- "是" --> G["按 BDP 调整 tcp_rmem 或 tcp_wmem"]
    F -- "否" --> H{"ListenOverflows 或 TIME_WAIT 是否异常?"}
    H -- "是" --> I["查 backlog、连接池与 tw_reuse"]
    H -- "否" --> J["查 qdisc 排队、容器与中间设备"]
    C --> K["同一负载复测并记录回滚点"]
    E --> K
    G --> K
    I --> K
    J --> K

    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ask fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    class A,C,E,G,I,J,K step
    class B,D,F,H ask
```

从上图不难看出，调优的每一步都要求一个可验证的信号：`rx_missed` 是否停止增长、`time_squeezed` 是否消失、`cwnd` 是否能撑到 BDP、`ListenOverflows` 是否归零、应用 P99 是否下降；没有这些信号，参数改了也只是换了一种不确定性。

调优顺序里还有一个容易被跳过的动作，是先确认业务指标与测试指标的相关性：应用 P99 的抬升究竟发生在哪个时间窗口、与哪台机器的哪个计数器同步变化，只有把日志、指标与压测时间轴对齐，才能知道改动的效果是不是被背景流量掩盖或者冒充。

下面这些反例是现场最容易踩到的，它们大多不是参数值算错了，而是把某一层的手段当成了跨层通用的解药。

第一个反例是底层丢包还没解决就开始调 TCP 缓冲区，`ethtool -S` 里 `rx_missed` 持续增长，说明包在进入协议栈之前就丢了，此时把 `tcp_rmem` 调到 128MB 只会让幸存连接吃掉更多内存，吞吐不会改善。

第二个反例是看到丢包就把 Ring Buffer 和中断合并参数一起拉满，队列变大确实能吸收突发，但它也增加了包在驱动层的排队时间，并且更多描述符会降低缓存局部性；正确顺序是先用多队列与绑核提升处理能力，再在吞吐与延迟之间选择适度的 Ring Buffer。

第三个反例是把同机房 RPC 的缓冲区也照搬成跨地域链路的百兆级上限，数据中心内 BDP 很小，过大的缓冲区只会让队列变长，遇到突发流量时 P99 明显恶化；同机房服务更需要控制排队，而不是扩大管道。

第四个反例是关闭 GRO、TSO 等 offload 来「降低延迟」，却没有先确认延迟来自哪里，offload 关闭后 CPU 开销上升、吞吐下降，而省下的那点聚合等待在整体 RPC 延迟里可能根本看不出来；只有当你已经证明聚合等待是瓶颈，并且愿意用 CPU 换微秒时，这个动作才成立。

第五个反例是在跨地域 RPC 上花大量时间关 netfilter、减规则，物理传播已经占了绝大部分延迟，省下的几十微秒连测量噪声都不一定压得住；跨地域优化的重点应该是减少往返次数、批量请求与就近部署。

第六个反例是改完 sysctl 后用旧连接或旧测试参数验证，`tcp_rmem` 的变化不会自动改写已有连接的缓冲区，iperf3 的 `-w` 也会绕开自动调优；若不用同一套参数重建连接并复测，你看到的「提升」可能只是换了测试方法。

第七个反例是沿用已经过时或不存在的参数，比如 `tcp_tw_recycle` 在 4.12 已经从内核删除，`tcp_quickack` 并不是 sysctl 项而只是 socket 选项，照抄旧文章里的配置只会在加载时报错或被静默忽略。

第八个反例是在 loopback 或同一台宿主机上测出漂亮数字，然后把它当成物理网络的能力；loopback 没有真实链路、网卡与中断路径，经过虚拟化与隧道的真实路径还可能有额外封装与队列，测试必须跨过你想验证的那段物理或虚拟路径。

第九个反例是忽略容器与宿主机的归属，在容器里改了 `net.core.rmem_max` 就以为宿主机也生效，或者以为容器里的 `ethtool` 能看到物理网卡；先确认 netns、设备归属与流量实际经过的 qdisc，再决定在哪一层修改。

第十个反例是把极端的零丢包当成唯一目标，适度丢包是 TCP 拥塞控制获得反馈的正常方式，真正要控制的是丢包发生在哪里、是否触发超时重传以及是否集中在尾延迟上；把队列堆到永不丢包，往往只是把丢包换成了更长的排队。

反例之外，还有几条边界需要写进调优记录：调优无法突破物理带宽，任何参数都无法让 10Gbps 网卡超过线速；调优收益会随瓶颈转移而递减，解决一层后要重新测量；容器与多租户环境下很多动作属于平台职责，业务侧只能通过规格、配额与拓扑选择间接改善。

```bash
# 一份用于核对是否真正生效的复查命令，而不是一次性调参脚本
$ sysctl net.ipv4.tcp_congestion_control net.core.default_qdisc
$ ss -tin src 10.0.0.5 | grep -E 'bbr|cubic|cwnd|rtt|retrans'
$ ethtool -S eth0 | grep -iE 'miss|drop|fifo'
$ tc -s qdisc show dev eth0
$ nstat -az TcpExtListenOverflows TcpExtTCPTimeouts
```

这组复查命令的价值在于把「参数写进配置文件」与「连接真的用上参数」分开验证，只有 `ss` 里出现新的拥塞控制、`ethtool` 的丢弃计数不再增长、业务分位数同步下降，才能说这次调优产生了效果。

如果你维护的是基础设施团队，建议把可验证的基线配置与回滚步骤做成节点级模板，而不是让每个业务方在容器里各自修改网络参数；对于延迟敏感服务，优先提供明确的网络路径说明、队列与中断隔离方案，以及可观测的中间设备计数。

每次调优都要保存改动前的配置、改动后的配置、压测命令、原始 JSON 或日志，以及现场计数器的截图或导出的指标；当业务负载变化或内核升级后，这些记录就是判断旧配置是否仍然成立、以及是否需要回滚的依据。

配置变更本身也要纳入变更管理，一次突发的参数修改可能让连接批量重建或缓冲区集体扩张；在生产上按节点灰度、保留旧文件与回滚命令，观察至少一个业务高峰后再扩大范围，比在全部机器上同时执行安全得多。

还需要明确的是，网络调优只是性能工程的一环，它无法弥补应用层的低效序列化、锁争用或错误的超时重试策略；如果火焰图显示时间主要耗在业务代码或下游服务，优先级应该在那里，而不是继续在网络参数里寻找安慰。

**网络调优的终点不是一份参数清单，而是对负载、路径与延迟预算的清晰认识，以及一套能证明改动有效、也能证明改动该回滚的方法。**

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 网络性能的分层定位、RPC 延迟拆解、sysctl 参数取舍、iperf3 与 netperf 基准测试方法，以及虚拟化与中间设备带来的偏差。我们先从「网络慢」这句模糊的描述出发，把问题落回网卡与 Ring Buffer、软中断与 NAPI、TCP 与 socket、应用与 RPC 四层，并用 `ethtool`、`softnet_stat`、`ss` 与 `nstat` 建立了一条可以逐层否定的证据链；接着把一次 RPC 的延迟拆成固定成本与排队成本，看清了 Bufferbloat、qdisc、拥塞窗口与 RTO 如何共同塑造尾延迟；然后逐组解释了缓冲区、拥塞控制、连接队列与软中断预算各自在改什么，以及为什么同一个参数在不同场景里方向相反；最后用 iperf3 与 netperf 给出了可复现的单变量压测闭环，并补充了容器、virtio、隧道、云平台流控与中间设备带来的观测偏差。

**网络性能调优的本质，是在受物理距离约束的路径上管理队列、窗口与丢失策略，让延迟与吞吐落在业务预算之内，而基准测试把这个判断变成可复现、可回滚的证据。**

在下一篇文章中，我们会顺着 RPC 路径继续往下，进入 [[Linux/性能工程/09 系统调用与用户态优化——vDSO、seccomp 与零系统调用|系统调用与用户态优化]]，看看每次进入内核的固定成本如何积累，以及 vDSO、seccomp、批处理与用户态协议栈各自能省下什么、又要付出什么。

## 参考资料

1. Linux Kernel Documentation, *IP Sysctl*（`tcp_rmem`、`tcp_wmem`、`tcp_ecn`、`somaxconn` 等参数语义）: https://docs.kernel.org/networking/ip-sysctl.html
2. Linux Kernel Documentation, *Segmentation Offloads*（TSO、GSO、GRO 与 LRO）: https://docs.kernel.org/networking/segmentation-offloads.html
3. Kathleen Nichols, Van Jacobson, *Controlling Queue Delay*, ACM Queue, 2012: https://queue.acm.org/detail.cfm?id=2209336
4. Neal Cardwell 等, *BBR: Congestion-Based Congestion Control*, ACM Queue, 2016: https://queue.acm.org/detail.cfm?id=3022184
5. RFC 7323, *TCP Extensions for High Performance*（窗口缩放与时间戳）: https://www.rfc-editor.org/rfc/rfc7323
6. RFC 3168, *The Addition of Explicit Congestion Notification (ECN) to IP*: https://www.rfc-editor.org/rfc/rfc3168
7. Brendan Gregg, *Systems Performance*, 2nd Edition, Chapter 10 "Networking", Addison-Wesley, 2020.
8. Linux man-pages, *tcp(7)*、*sysctl(8)*、*ethtool(8)*、*ss(8)*、*iperf3(1)*、*netperf(1)*: https://man7.org/linux/man-pages/
