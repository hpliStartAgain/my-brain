---
title: "06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化"
date: 2026-12-21
tags: [Linux, 网络, 性能优化, 内核]
keywords: [TCP, 拥塞控制, CUBIC, BBR, 慢启动, 拥塞窗口, Nagle, 延迟 ACK, TCP_NODELAY, TCP_CORK, tcp_rmem, tcp_wmem, BDP, 窗口缩放, TIME_WAIT, 重传, qdisc, fq_codel, pacing]
aliases: [TCP 性能调优, TCP 拥塞控制与缓冲区优化, CUBIC 与 BBR, Nagle 与延迟 ACK]
---

# 06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化

**摘要：**

在上一篇文章中，我为你详细讲解了 `sendfile`、`splice` 与 `MSG_ZEROCOPY` 如何在数据面上省掉 CPU 拷贝，也说明了零拷贝只改变搬运次数，并不改变 TCP 在发送端必须遵守的节奏。今天这篇文章换一个视角，从「数据搬得少」转到「数据发得多快、等得多久」，把 TCP 性能调优拆成三道彼此耦合的闸门：拥塞控制决定 `cwnd`，接收窗口决定 `rwnd`，发送与接收缓冲区以及队列决定这两个窗口能不能真正装满，三者又共同受制于链路带宽与往返时延的乘积 `BDP`。我们先从 `ss -ti` 的一行输出和吞吐公式出发，走完慢启动、拥塞避免、快速恢复与 RTO 的窗口生命周期，再对比 CUBIC 的丢包驱动曲线与 BBR 的带宽、RTT 测量模型，然后进入 Nagle、延迟 ACK、`TCP_NODELAY` 与 `TCP_CORK` 的小包交互，最后把 `tcp_rmem`、`tcp_wmem`、窗口缩放、`qdisc` 与 bufferbloat 串成一条调优链，并给出按顺序排查的方法、三个常见反例以及 `TIME_WAIT`、重传参数这些容易越界的边界。读完之后，你应当能够判断一条连接当前卡在哪道闸门，以及每一项调整会同时改变哪个指标。

## 一条连接能跑多快：三道闸门与吞吐公式

在上一篇文章中，我们沿着 `sendfile`、`splice` 与 `MSG_ZEROCOPY` 看到内核如何减少数据搬运，但数据搬得再少，也需要发送端把它们一包一包放进网络，再由接收端一包一包收下来；今天我们就从这条发送决策链路的入口开始，看看一条 TCP 连接的速度究竟由谁决定。

如果你在机器上执行过一次 `ss`，大概见过下面这样一行连接详情。

```bash
$ ss -tinm dst 10.0.2.15:443
ESTAB 0 0 10.0.2.10:51234 10.0.2.15:443
	 cubic wmax:132000 rtt:31.482/2.113 mss:1448 pmtu:1500
	 cwnd:42 ssthresh:37 bytes_sent:1843200 bytes_acked:1829120
	 segs_out:1421 retrans:0/3 rwnd_limited:12.5% sndbuf_limited:0%
	 skmem:(r0,rb212992,t0,tb87040,f0,w0,o0,bl0,d0)
```

这行输出里，`cwnd:42` 表示当前拥塞窗口是 42 个 MSS，按 `mss:1448` 折算约 60 KB，`ssthresh:37` 是慢启动阈值，`rtt:31.482/2.113` 是平滑后的往返时延与偏差，`bytes_acked` 与 `segs_out` 记录了这条连接已经确认的数据量与发出的段数，`skmem` 里的 `rb` 与 `tb` 则分别是接收缓冲区与发送缓冲区的额度。

在这些字段里，真正决定「此刻能往路上放多少数据」的是 `cwnd`、对端通告的接收窗口 `rwnd`，以及 socket 队列里还没有发出去的数据量；把这三者和链路时延放在一起，就得到一条连接的吞吐近似式：吞吐约等于 `min(cwnd, rwnd) / RTT`。

这个式子看起来简单，却已经把 TCP 调优最主要的三道闸门摆在了桌面上。

第一道闸门是发送端自己的拥塞窗口 `cwnd`，它由拥塞控制算法根据 ACK、丢包、RTT 与 ECN 不断调整，代表发送端判断网络还能承受多少在途数据；第二道闸门是对端的接收窗口 `rwnd`，它由对端的 `sk_rcvbuf`、`tcp_rmem` 上限以及对端应用的读取速度决定，代表对端还能接住多少数据；第三道闸门是本端的发送缓冲区，它不直接出现在分子里，却决定了发送端能不能把 `cwnd` 允许的在途数据全部装住。

把这三道闸门放进一条控制回路，就能看到它们之间的耦合关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP["应用写入"] --> SBUF["发送缓冲区<br/>sk_sndbuf"]
    SBUF --> GATE{"在途数据上限<br/>min(cwnd, rwnd)"}
    GATE --> PATH["网络路径<br/>带宽 × RTT = BDP"]
    PATH --> PEER["对端接收缓冲区<br/>sk_rcvbuf"]
    PEER --> PEERAPP["对端应用读取"]
    PEER -.->|"ACK 与窗口通告"| GATE
    PATH -.->|"丢包、RTT、ECN"| CC["拥塞算法<br/>CUBIC 或 BBR"]
    CC -.-> CWND["拥塞窗口 cwnd"]
    CWND -.-> GATE

    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef gate fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef path fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class APP,PEERAPP app
    class SBUF,GATE,PEER,CWND,CC gate
    class PATH path
```

如上图所示，发送缓冲区、拥塞窗口、接收窗口与对端应用读取能力是串联在同一条流水线上的五级口径，任何一级的口径小于其他几级，整条连接的吞吐就会被那一级封顶，而 ACK 与窗口通告把后端的容量反馈回发送端，拥塞算法再根据路径反馈调整 `cwnd`；这也是为什么只改一个参数经常看不到效果，因为你动的那一级可能根本不是当前最紧的闸门。

**窗口与缓冲区不是同一件事：窗口决定发送端此刻能放多少数据，缓冲区决定它最多能攒多少数据。** 把这两个概念混在一起，就会出现「缓冲区明明很大，窗口却始终开不上去」或者「窗口开得很大，队列里却堆满了没发出去的数据」这类看似矛盾的现场。

接下来，我们把目光从单个字段移到两端对读上。

**调优的第一步不是背参数，而是判断当前最紧的那道闸门。** 这句话听起来像常识，但现场最常见的做法仍然是先改 `tcp_wmem`，再改 `tcp_rmem`，最后盯着一个没有变化的吞吐数字发愁。

比较可靠的方式是把发送端与接收端的 `ss -ti` 放在一起对读：发送端看 `cwnd`、`rtt`、`retrans`、`notsent` 与 `skmem`，接收端看 `rcv_space`、`rcv_ssthresh`、`Recv-Q` 与接收缓冲区的占用；如果发送端的 `rwnd_limited` 比例很高，说明它经常在等对端窗口，问题在对端缓冲区或对端应用的读取速度，而不是本端的拥塞算法。

如果发送端的 `sndbuf_limited` 比例很高，说明 `sk_sndbuf` 装不下 `cwnd` 允许的在途数据，发送端明明还有发送额度，却被自己的缓冲区卡住了；如果两者都不高而 `cwnd` 长期停在低位，才需要回到路径丢包、拥塞算法与 RTT 上找原因。

再看一眼 `skmem` 里的几个字段，它们是 socket 内存账本的直接投影，`rb` 是接收缓冲区额度，`tb` 是发送缓冲区额度，`r` 与 `t` 是当前排在接收队列与发送队列里的字节数，`w` 是已经分配但还挂在发送队列上的写内存，`bl` 是 backlog 队列的长度。

这些字段的完整定义与记账方式，我在 [[Linux/网络协议栈与套接字/03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区|Socket 内核深度解析]] 那一篇里已经拆开讲过，这里只强调它们在调优时的用法：把 `ss -ti` 的窗口读数与 `skmem` 的额度读数放在一起看，你才能分清「窗口没开上去」与「窗口开了但缓冲区装不下」这两种完全不同的症状。

TCP 的发送节奏由 ACK 时钟驱动，发送端每收到一个确认新数据的 ACK，就获得了继续向前推进的许可，因此窗口的增长、丢包的发现与恢复的完成都发生在 ACK 处理路径上；如果接收端因为应用不读、缓冲区满或者延迟确认而迟迟不回 ACK，发送端的 ACK 时钟就会停摆，`cwnd` 再大也只能停在原地等。

把 ACK 时钟与缓冲区放在一起看，就能理解为什么「窗口」和「吞吐」之间并不是简单的线性关系：窗口决定单位 RTT 内最多能有多少数据在途，而吞吐是窗口除以 RTT，如果 RTT 因为队列或延迟确认被拉长，同样的窗口也会换来更低的吞吐。

你在 `ss -ti` 里看到的 `rtt` 是平滑后的往返时延，它同时包含传播时延、传输时延、排队时延与处理时延；当 `rtt` 明显高于同路径的物理传播时延时，说明数据在某一层排队，此时继续放大窗口只会让队列更长、RTT 更高，吞吐的增量会被延迟的上升吃掉。

除了单条连接，主机层面还有一组计数器用来回答「这台机器的网络整体怎么样」。

```bash
$ nstat -az TcpRetransSegs TcpExtTCPTimeouts TcpExtTCPSlowStartRetrans TcpExtTCPFastRetrans
TcpRetransSegs                  142                 0.0
TcpExtTCPTimeouts                3                 0.0
TcpExtTCPSlowStartRetrans         0                 0.0
TcpExtTCPFastRetrans             18                 0.0
```

这段输出里的 `TcpRetransSegs` 是重传段总数，`TcpExtTCPTimeouts` 是 RTO 超时次数，`TcpExtTCPFastRetrans` 是快速重传次数，`TcpExtTCPSlowStartRetrans` 是慢启动阶段的重传次数；如果重传总数在涨而超时次数几乎不涨，说明大部分丢包是被重复 ACK 快速发现的，路径并没有进入长时间的超时退避，反过来则说明路径上存在明显的排队或突发丢包。

需要明确的是，计数器都是累计值，单看绝对值意义有限，正确的用法是在正常时段存一份基线，再在异常时段做差值；`nstat -az` 里的 `-a` 会让它打印绝对值，`-z` 会把零值一起显示，方便你对比前后两份快照。

现在我们已经知道该看哪几个数字，接下来就沿着窗口的生命周期，看看 `cwnd` 是怎样从连接建立的第一个 RTT 一路长到瓶颈附近的。

## 慢启动、拥塞避免与丢包信号：窗口怎样长起来

一条 TCP 连接刚建立时，发送端对路径一无所知，既不知道瓶颈带宽有多大，也不知道路上有没有别的流量，如果一上来就把整个发送缓冲区灌进网络，排队、丢包与重传会立刻把路径打崩；慢启动就是为解决这个「从零开始试探」的问题而设计的。

慢启动的规则很朴素：连接起步时把拥塞窗口设成初始窗口 `IW`，每收到一个确认新数据的 ACK，就把 `cwnd` 增加一个 MSS 左右，于是每经过一个 RTT，窗口大约翻一倍，发送端从一个 MSS 的试探开始，用指数增长快速逼近路径容量。

现代 Linux 的初始窗口默认是 10 个 MSS，这个值来自 RFC 6928 的推荐，内核里由 `tcp_init_cwnd()` 决定，也可以通过路由参数 `initcwnd` 覆盖；相比之下，早期的 RFC 2414 只推荐 2 到 4 个 MSS，起点提高的直接收益是每个新连接少花几个 RTT 才能跑满带宽。

初始窗口的取值并不是越大越好，如果路径的 BDP 很小或者中间设备缓冲很浅，一次性放出 10 个 MSS 就可能制造第一次排队甚至丢包；因此 `initcwnd` 的调整同样要看目标链路，而不是把「默认值提高」当成普遍正确的优化。

窗口从 10 个 MSS 开始翻倍的过程，本质上是在用最少的 RTT 数猜测路径容量，慢启动结束时窗口通常已经越过瓶颈，随后的一次丢包会把 `ssthresh` 拉到当前窗口的某个比例，连接从此进入线性增长；这也解释了为什么短连接往往来不及进入拥塞避免，它们的性能主要取决于初始窗口与 RTT。

当 `cwnd` 增长到慢启动阈值 `ssthresh` 时，连接进入拥塞避免阶段，窗口从每个 RTT 翻倍改为每个 RTT 大约增加一个 MSS，增长曲线从指数变成线性，发送端从「大胆试探」切换到「小心巡航」。

这两个阶段的切换点通常由上一次拥塞留下的 `ssthresh` 决定，连接刚建立时这个阈值很大，所以新连接几乎总是从慢启动开始；一旦路径出现丢包，内核会降低 `ssthresh` 并按算法规则调整 `cwnd`，下一次连接复用同一路径时，窗口就能在接近上次瓶颈的位置转入线性增长。

丢包信号有两种主要形态，发送端对它们的反应强度完全不同。

第一种是重复 ACK，当接收端收到失序的段时会重复发送对最后一个按序收到字节的 ACK，发送端连续收到三个重复 ACK 后，会认为某个段丢了但网络仍在工作，于是触发快速重传与快速恢复，把 `cwnd` 降到一个较低的水平后继续线性爬升；Linux 里这条路径由 `tcp_fastretrans_alert()`、`tcp_enter_recovery()` 以及各拥塞算法的 `ssthresh` 回调共同完成。

第二种是 RTO 超时，当发送端在一段退避时间之内没有收到任何确认，就会认为路径上出现了较严重的拥塞或对端失联，于是把 `cwnd` 直接压回 1 个 MSS 并重新进入慢启动，同时把 RTO 按指数退避；Linux 的初始 RTO 约为 1 秒，最小 RTO 通常在 200 毫秒量级，最大 RTO 为 120 秒，重传次数由 `tcp_retries2` 等参数约束。

快速恢复期间还有一层细节是「每一轮只发一个新段」，早期实现在降窗之后会有一段时间停止发送新数据，窗口被浪费在半空；PRR（Proportional Rate Reduction）按已确认的数据量与恢复目标的比例决定每一轮能发多少新数据，把恢复期的发送量拉到接近可用窗口的水平，减少等待与突发之间的摆幅。

拥塞窗口校验（Congestion Window Validation）则负责处理「连接还在，但长时间没有新数据」的场景，它会让窗口在空闲期间逐渐验证并收缩，避免一条很久没用的连接突然把旧窗口全部释放到网络上；`tcp_slow_start_after_idle` 是这套验证里更激进的一种形式，二者共同防止空闲连接制造突发。

把慢启动、拥塞避免、快速恢复与超时重传放在同一张状态图里，窗口的生命周期就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["连接建立<br/>cwnd = 10 MSS"] --> SS["慢启动<br/>每 RTT 约翻倍"]
    SS -->|"cwnd >= ssthresh"| CA["拥塞避免<br/>每 RTT 约增加 1 MSS"]
    CA -->|"3 个重复 ACK"| FR["快速重传与快速恢复<br/>降窗后继续爬升"]
    FR --> CA
    CA -->|"RTO 超时"| LOSS["cwnd 回到 1 MSS<br/>重新慢启动"]
    LOSS --> SS
    CA -->|"空闲超过 RTO<br/>slow_start_after_idle = 1"| IDLE["cwnd 重新初始化"]
    IDLE --> SS

    classDef start fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef grow fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef loss fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class START start
    class SS,CA,FR grow
    class LOSS,IDLE loss
```

如上图所示，慢启动与拥塞避免负责窗口的增长，快速恢复负责轻丢包之后的软着陆，RTO 超时负责最坏情况下的重来；同一个丢包事件从哪条路径被处理，决定了窗口是轻微回撤还是直接归零，这也是相同丢包率下不同连接吞吐能差出数倍的原因。

**慢启动与拥塞避免的差别，不是窗口大小，而是对路径反馈的假设强度。** 慢启动假设路径还很空，每个 ACK 都值得用来换取更大的窗口；拥塞避免假设路径已经接近瓶颈，每个 ACK 只换取很小的增量，时刻准备迎接下一次丢包信号。

窗口的增减最终由内核里的拥塞控制框架执行，我们来看这个框架如何把协议机制与算法策略分开。

内核把拥塞控制拆成「协议机制」与「算法策略」两层，`tcp_input.c` 负责 ACK 处理、丢包检测与恢复状态机，`tcp_output.c` 负责按窗口发送，`tcp_cong.c` 负责算法的注册与切换，而具体采用什么窗口增长曲线，则交给 `tcp_congestion_ops` 这张函数表。

```c
/* include/net/tcp.h，struct tcp_congestion_ops 节选并简化 */
struct tcp_congestion_ops {
    struct list_head list;
    u32 (*ssthresh)(struct sock *sk);          /* 丢包后返回新的 ssthresh */
    void (*cong_avoid)(struct sock *sk, u32 ack, u32 acked); /* 线性增长 */
    void (*cong_control)(struct sock *sk, const struct rate_sample *rs);
    void (*set_state)(struct sock *sk, u8 new_state);         /* 进入 loss、recovery 等状态 */
    u32 (*undo_cwnd)(struct sock *sk);         /* 撤销一次误判的降窗 */
    u32 (*cwnd_event)(struct sock *sk, enum tcp_cwnd_event ev);
    const char *name;
    u32 (*init)(struct sock *sk);
    void (*release)(struct sock *sk);
};
```

这段结构里，`ssthresh` 与 `cong_avoid` 是 Reno 系算法沿用的增长接口，`cong_control` 则给 BBR 这类完全自己接管窗口与 paced rate 的算法使用；协议栈在收到 ACK 后调用 `cong_avoid` 或 `cong_control`，在丢包时调用 `ssthresh` 与 `set_state`，而 `undo_cwnd` 用于处理重复 ACK 或 DSACK 证明先前丢包判断有误的场景。

**把机制与策略分开，是 Linux 能同时内置 Reno、CUBIC、BBR 等多种算法并让它们共享同一套状态机的原因。** 也就是说，丢包检测、重传、恢复状态这些协议义务由内核统一完成，而「窗口该长多快、该降多少」则交给 `tcp_congestion_ops` 上的具体实现，调优时换算法不会换掉整个 TCP 状态机。

在 `ss -ti` 里，各算法的内部状态也通过这些实现暴露出来，CUBIC 会显示 `wmax` 与 `rtt`，BBR 会显示 `bw`、`mrtt` 与 `pacing_gain`；把这些字段与 `cwnd`、`ssthresh` 放在一起看，你就能判断当前窗口是在慢启动、在拥塞避免，还是刚刚经历了一次丢包恢复。

**一次丢包事件由快速重传还是 RTO 处理，决定了这次拥塞要付出多少恢复时间。** 重复 ACK 说明接收端还在正常回包，路径只是丢了少量段，发送端可以快速重传并保持较高窗口；RTO 说明连 ACK 都断了，发送端只能把窗口压回起点，用几轮 RTT 重新试探路径。

内核在这两类信号之外还引入了更细的恢复工具，SACK 让接收端把收到的乱序块告诉发送端，发送端因此可以只重传真正缺失的段；DSACK 用来报告重复收到的段，让发送端纠正一次误判的快速重传；RACK 根据最近一次收到 ACK 的时间推断丢失，把「三个重复 ACK」的固定阈值换成时间维度的判断；TLP 则用一次尾部探测来触发快速重传，减少必须等 RTO 才恢复的概率。

这些恢复机制都建立在 `tcp_sock` 的序号与时间戳状态之上，`snd_una` 记录最早未确认的序号，`snd_nxt` 记录下一个要发送的序号，`high_seq` 记录进入恢复时的最高序号，`srtt_us` 与 `mdev_us` 记录 RTT 的均值与偏差；报文如何在这些序号之间推进、协议层如何维护连接状态机，我在 [[Linux/网络协议栈与套接字/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机|TCP、IP 协议栈内核实现]] 那一篇里已经详细拆过。

这些机制的共同目标是让发送端尽快区分「轻微丢包」与「路径断开」，从而避免把所有丢包都交给代价最高的超时路径处理；你在 `nstat` 里看到的 `TcpExtTCPFastRetrans`、`TcpExtTCPTimeouts`、`TcpExtTCPLostRetransmit` 与 `TcpExtTCPTLPProbesSent`，就是这条恢复体系在计数器上的投影。

窗口增长还有一个容易被忽略的细节：长时间空闲之后要不要重新慢启动。

Linux 的 `net.ipv4.tcp_slow_start_after_idle` 默认为 1，含义是一条连接空闲超过 RTO 之后，内核会把 `cwnd` 重新初始化，下一次发送重新从慢启动开始；这条规则的本意是防止连接在空闲期间经历了路由切换或链路变化，却仍然带着旧窗口突发发送。

```bash
$ sysctl net.ipv4.tcp_slow_start_after_idle net.ipv4.tcp_retries2 net.ipv4.tcp_syn_retries
net.ipv4.tcp_slow_start_after_idle = 1
net.ipv4.tcp_retries2 = 15
net.ipv4.tcp_syn_retries = 6
```

上面这三个参数分别控制空闲后的窗口重置、已建立连接的重传次数上限与 SYN 重传次数；`tcp_retries2` 决定了内核在放弃一条连接之前愿意等多久，`tcp_syn_retries` 决定了一个连不上的对端要让 `connect()` 阻塞多久，它们的默认值都偏保守，适合通用环境，但如果你有明确的业务超时，应该让应用层超时先于内核重传上限生效。

对于「空闲即失忆」的风险，一个常见的折中是只对确实突发、路径稳定的长连接关闭 `tcp_slow_start_after_idle`，同时保留应用层的预热或心跳；把全局开关设成 0 会让所有连接在空闲后都直接沿用旧窗口，一旦空闲期间路径发生变化，旧窗口反而可能制造一轮突发丢包。

到这里，窗口的增长与收缩规则已经齐全，接下来要回答的是：同样一条链路，为什么 CUBIC 和 BBR 会给出截然不同的窗口轨迹。

## CUBIC 与 BBR：丢包驱动和测量驱动的两条路线

Linux 的默认拥塞控制算法是 CUBIC，它从 2.6.19 起成为默认并沿用至今；CUBIC 的核心假设是丢包代表网络拥塞，窗口在丢包之后需要退让，然后在避免再次丢包的前提下重新逼近上次的瓶颈。

CUBIC 的名字来自它使用的三次函数，丢包发生时它记下当时的窗口 `W_max`，按一个固定比例降低窗口，再以时间为自变量计算新的窗口目标，使得窗口从降额后的位置缓慢爬升，经过 `W_max` 时加速度最大，越过之后再逐渐收敛。

```text
W_max = 丢包时的窗口
beta  = 0.7
K     = cbrt(W_max * (1 - beta) / C)
t     = 距离上次丢包的时间
W(t)  = C * (t - K)^3 + W_max
```

上面这段伪代码里的 `C` 通常取 0.4，`K` 是窗口重新回到 `W_max` 所需的时间；当 `t` 小于 `K` 时，窗口位于 `W_max` 下方并缓慢增长，当 `t` 等于 `K` 时窗口回到丢包前的水平，当 `t` 继续增大时三次项开始加速，让窗口在瓶颈附近更快地寻找新的平衡点。

从曲线形状可以看出 CUBIC 的设计意图，它在靠近 `W_max` 时把增长速度压得很低，因为上一次就是在附近丢包，说明那里已经接近瓶颈；一旦确认窗口重新越过 `W_max` 还没有丢包，就放开加速度去探索新的余量；这种「接近上次丢包点就谨慎、越过之后才加速」的节奏，比 Reno 的线性增长更容易在高 BDP 链路上快速恢复。

Linux 实现里的 `beta` 与 `C` 并不是随意写的常数，它们由内核参数与算法版本决定，默认采用与 RFC 8312 接近的取值；不同内核版本的 CUBIC 在慢启动退出、恢复阶段与 `undo_cwnd` 的行为上可能有细微差别，读源码或对照 `ss -ti` 时要以目标机器的内核版本为准。

以时间为自变量带来两个直接后果：第一，高带宽时延积链路上的窗口增长不再受「每个 RTT 才加一个 MSS」的慢节奏束缚，跨数据中心或跨洋链路的恢复时间明显缩短；第二，窗口曲线的形状与 RTT 的关系被削弱，低 RTT 与高 RTT 的流在同一瓶颈上竞争时，CUBIC 比 Reno 更接近公平，但它仍然以丢包作为降窗信号，因此并不是完全的 RTT 无关。

CUBIC 在 Linux 里还有一个实用优化叫 Hystart，它在慢启动阶段同时观察 RTT 增长与 ACK 到达间隔，一旦发现路径开始排队就提前结束慢启动，避免窗口一直翻倍到把浅缓冲交换机打满；源码在 `net/ipv4/tcp_cubic.c`，你用 `ss -ti` 看到的 `wmax` 就是它记住的上次丢包窗口。

CUBIC 的软肋也很清楚：它把丢包一律解释为拥塞，因此在无线、卫星、光模块误码等随机丢包环境里，丢包并不代表瓶颈饱和，窗口却照样下降；在浅缓冲设备之后，队列还没堆起来就开始丢包，CUBIC 会长期停在较低的窗口区间；在高 BDP 链路上，只要存在少量随机丢包，窗口恢复的速度也可能跟不上。

BBR 走的是另一条路，它由 Google 团队在 2016 年提出并随 Linux 4.9 合入主线，核心思想是不再把丢包当作拥塞信号，而是直接测量路径的两个物理量：瓶颈带宽 `BtlBw` 与最小往返时延 `RTprop`。

BBR 用滑动窗口里的最大带宽估计来跟踪瓶颈带宽，用一段较长时间窗口里的最小 RTT 来跟踪传播时延，二者相乘得到路径的 `BDP`，也就是链路在不形成持续排队的前提下能容纳的在途数据量；它的目标是把在途数据稳定在 `BDP` 附近，而不是等待丢包来告诉自己越界了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph CUBIC["CUBIC：丢包驱动"]
      A1["ACK 推进"] --> A2["按时间 t 计算 W(t)"]
      A2 --> A3["丢包时更新 W_max<br/>并按 beta 降窗"]
      A3 --> A4["以 W_max 为目标重新爬升"]
    end
    subgraph BBR["BBR：测量驱动"]
      B1["ACK 与发送速率采样"] --> B2["max filter 估计 BtlBw"]
      B1 --> B3["min filter 估计 RTprop"]
      B2 --> B4["pacing_rate 与 cwnd"]
      B3 --> B4
      B4 --> B5["Probe_BW 与 Probe_RTT<br/>周期性探测"]
    end

    classDef cubic fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef bbr fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A1,A2,A3,A4 cubic
    class B1,B2,B3,B4,B5 bbr
```

如上图所示，CUBIC 的反馈回路是「丢包、降窗、再爬升」，BBR 的反馈回路是「采样、估计、按估计值整形发送」；一个是在撞到墙之后才知道墙在哪里，另一个是先用测量值画出墙的位置再贴着走，二者对随机丢包、浅缓冲与多流共存的反应自然不同。

BBR 的源码在 `net/ipv4/tcp_bbr.c`，它用 `bbr_init()` 初始化状态，在 `bbr_main()` 里依次更新带宽估计、最小 RTT、状态机与 pacing rate，再通过 `bbr_set_pacing_rate()` 与 `bbr_set_cwnd()` 把估计值落成实际的发送节奏；它维护 `Startup`、`Drain`、`Probe_BW`、`Probe_RTT` 四个状态，启动时快速爬升，之后用周期性的带宽探测与 RTT 探测维持估计。

BBR 对两个估计量的处理方式并不对称，带宽估计取一段时间窗口内的最大值，因为瓶颈带宽在短时间内不会下降，只有持续低于估计值才说明路径变化；RTT 估计取一段时间窗口内的最小值，因为一旦某个包没有排队，它测到的就是路径的传播时延，队列只会让 RTT 变大而不会让它变小。

这个「带宽取最大、RTT 取最小」的组合决定了 BBR 的探测动作：当它认为当前带宽低于估计值时，会尝试用更高的 pacing gain 去探测更大的带宽；当它发现 RTT 长时间没有回到最小值时，会进入 `Probe_RTT` 主动排空队列，重新测一次传播时延；这些动作在单流上很有效，但在多流共享瓶颈时会产生额外的竞争与排队。

BBR 的代价同样明确：它不因丢包直接降窗，在多流共享的浅缓冲链路上可能与 CUBIC 流争夺不成比例的份额，BBR 自己也在持续改进公平性，BBRv2 与 BBRv3 尝试把丢包率与 ECN 纳入模型；它对 pacing 的依赖也意味着出口队列的行为会影响实际效果，如果 qdisc 把 pacing 的节拍重新抹平，测量模型带来的收益就会打折。

```bash
$ sudo modprobe tcp_bbr
$ sudo sysctl -w net.ipv4.tcp_congestion_control=bbr
$ sysctl net.ipv4.tcp_available_congestion_control
tcp_available_congestion_control = reno cubic bbr
$ tc qdisc show dev eth0
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn
$ ss -ti dst 10.0.2.15:443 | grep -E 'bbr|cwnd'
	 bbr:(bw:125Mbps,mrtt:31.2/30.1,pacing_gain:1.0,cwnd_gain:2.0)
	 cwnd:84 ssthresh:2147483647
```

这段命令做了三件事：加载 BBR 模块、把全局默认拥塞算法切换为 BBR、再确认可用算法列表与出口 qdisc；`ss` 输出里的 `bbr:` 字段说明这条连接确实切换成功，里面给出了带宽估计、最小 RTT 与 pacing、cwnd 增益。

需要明确的是，`tcp_congestion_control` 的修改只影响之后新建的连接，已经建立的连接会继续使用旧的拥塞算法直到关闭；如果你需要按连接粒度切换，可以在应用里通过 `setsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, "bbr", 3)` 指定，或者让代理按业务类型分别建立不同算法的连接池。

至于选型，下面这张表把两条路线的主要差异放在一起。

| 维度 | CUBIC | BBR |
| :--- | :--- | :--- |
| 拥塞信号 | 丢包 | 带宽与 RTT 测量 |
| 窗口轨迹 | 丢包后按三次曲线爬升 | 按 `BtlBw × RTprop` 设定 |
| 丢包反应 | 降窗后恢复 | 不直接因丢包降窗 |
| 公平性 | 通用默认，行为成熟 | 与 CUBIC 共存有争议 |
| 内核起点 | 2.6.19 起默认 | 4.9 起可用 |
| 典型场景 | 通用链路、低噪声环境 | 高 BDP、随机丢包链路 |

这张表最容易被忽略的一行是公平性：生产链路上几乎没有「只有一种算法」的世界，当 BBR 流与 CUBIC 流共享同一个浅缓冲瓶颈时，份额分配会偏离直觉，因此多租户网关、共享出口这类场景在切换之前应该先做共存实验，而不是只看单流吞吐。

对于大部分通用服务，CUBIC 仍然是稳妥的默认；对于跨洋备份、跨数据中心复制、存在随机丢包的长肥管道，BBR 往往能带来明显收益，但前提是你愿意接受 pacing 与公平性这两项附加成本。

**CUBIC 用丢包修正轨迹，BBR 用测量描述轨迹，两条路线的选型最终取决于链路画像。** 如果你的瓶颈是随机丢包或高 BDP 长肥管道，BBR 的测量模型更容易把带宽吃满；如果你的瓶颈是浅缓冲交换机、多租户共享出口或者对公平性极其敏感的队列，CUBIC 的保守退让反而更可控。

在真实部署里，算法切换通常还伴随着 ECN 与队列配置的调整，ECN 允许队列在溢出之前标记报文，让发送端提前降速而不是等到丢包，它需要两端都愿意协商，并且需要 `fq_codel`、RED 之类的队列配合标记；L4S 这类低延迟低损失的方案则试图在队列层为时延敏感流量建立独立通道，让拥塞信号从「丢包」进一步走向「显式标记」。

另一个容易被忽略的部署细节是回退路径：如果目标内核没有加载 BBR 模块，`sysctl -w net.ipv4.tcp_congestion_control=bbr` 会直接失败；如果模块加载成功但出口 qdisc 不支持 pacing，BBR 的吞吐可能达不到预期；如果多条流同时切换，混合算法的公平性又只能在真实流量里观察，所以灰度顺序应该是单机、单业务、再到共享链路。

算法决定的是窗口能长到多高，而数据什么时候真正离开 socket，还要经过 Nagle、延迟 ACK 与两个发送选项这一层「攒批与直发」的开关。

## Nagle、延迟 ACK 与两个发送选项：小包什么时候该走

1984 年的 RFC 896 描述了当时 ARPANET 上一个令人头疼的现象：应用一次只写一两个字节，每个字节都要被一个包含 IP 与 TCP 头的包封装，有效载荷与头部比例低到接近 1 比 40，网络被大量小包灌满；Nagle 算法的对策是，只要连接上还有一个已发出但未被确认的小段，新产生的小数据就暂存在发送缓冲区，直到收到 ACK 或者攒够一个 MSS 再发。

这个判定逻辑只依赖两个输入：有没有在途的未确认小段，以及新数据是否够一个 MSS；它不关心应用为什么一次只写两字节，只负责把碎字节聚合成更大的段，从而把包头的固定开销摊薄。

Nagle 的代价是把「等 ACK」这段时间加进了发送延迟，如果接收端迟迟不确认，发送端的小数据就会被按住；而接收端恰好也在攒确认，两个「攒」相互等待，就形成了经典的小包冻结。

接收端的延迟确认来自 RFC 1122 的优化：纯 ACK 包也要占用带宽与 CPU，接收端可以等一等，看看能不能把确认捎带在下一个数据段上，或者等收到第二个满段再确认；Linux 上延迟 ACK 的定时器上限常见在 40 毫秒量级，具体行为还会受到快速确认、乱序与接收端负载的影响。

当 Nagle 与延迟 ACK 相遇时，发送端发出第一个小段 A，第二个小段 B 因为 A 还没被确认而被 Nagle 按住；接收端收到 A 后启动延迟 ACK 定时器，想等 B 或第二个段再一起确认；A 的 ACK 迟迟不回，B 就迟迟不发，直到 40 毫秒左右的定时器到点，接收端才发出 ACK，发送端收到后才把 B 放出去。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant C as 客户端
    participant S as 服务端
    C->>S: 第一次 write 的小段 A
    Note over C: Nagle 判定：A 未确认<br/>第二次 write 的小段 B 暂存
    Note over S: 延迟 ACK 启动定时器<br/>等待第二个段或定时器到点
    Note over C,S: A 的 ACK 未回，B 也不发出
    S->>C: 定时器到点后发送 A 的 ACK
    C->>S: 收到 ACK 后发出 B
```

如上图所示，用户感知到的不是网络丢包，而是请求与响应之间平白多出的几十毫秒；这个空洞在抓包里的形态很有规律，往往表现为两个小包之间固定间隔 40 毫秒或它的整数倍，而不是随机抖动。

需要说明的是，Nagle 与延迟 ACK 单看都不是缺陷：Nagle 在 Telnet 这类逐字节输入的时代是必要的拥塞治理手段，延迟 ACK 在批量传输时代也能减少纯 ACK 的开销；问题出在两者的组合上，两个各自正确的优化叠加之后，请求响应式协议的延迟被它们共同拉长。

应用侧最直接的解法是给交互式连接设置 `TCP_NODELAY`，关闭 Nagle 的攒批，让每次写操作尽快成包发出。

```c
int one = 1;
setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
```

上面这行 `setsockopt` 只影响它所在的连接，不会改变系统默认值；它适合 Redis 客户端、数据库驱动、RPC 请求、SSH 这类「一次写一个小请求，然后等响应」的连接，对持续大块流式写入的收益则很小，因为大块数据本来就会填满 MSS。

与 `TCP_NODELAY` 方向相反的是 `TCP_CORK`，它把连接「塞住」，在内核里尽量凑满 MSS 再发，直到调用方显式取消 cork 或者发送缓冲区里的数据已经可以组成满段。

```c
int one = 1, zero = 0;
setsockopt(fd, IPPROTO_TCP, TCP_CORK, &one, sizeof(one));
write(fd, header, hlen);
write(fd, body, blen);
setsockopt(fd, IPPROTO_TCP, TCP_CORK, &zero, sizeof(zero));
```

这段代码把 HTTP 头与响应体拼在一次发送机会里，适合「应用知道报文边界在哪里」的场景；如果 cork 之后忘记取消，数据就可能一直留在缓冲区里，直到协议栈因为其他原因触发发送，因此工程上通常用 `TCP_CORK` 包住一段很短的构造过程，或者改用 `send()` 的 `MSG_MORE` 标志来按消息粒度控制。

`MSG_MORE` 与 `TCP_CORK` 的思路相同，但作用范围更窄，它只告诉内核「这次 send 之后还有数据」，适合一次调用链里连续拼接几段缓冲区；Linux 还有 `net.ipv4.tcp_autocorking` 这样的自动攒批机制，它会在检测到上一个 skb 还没发出去时把后续写合并起来，减少小包与中断开销。

下面把几种发送策略放在一起对照。

| 策略 | 何时发送 | 适用负载 | 主要风险 |
| :--- | :--- | :--- | :--- |
| 默认 Nagle | 无在途小段或攒够 MSS | 逐字节交互、遗留协议 | 与延迟 ACK 互等 |
| `TCP_NODELAY` | 每次写尽快发出 | 请求响应、交互式 | 小块流式写入包数变多 |
| `TCP_CORK` | 凑满 MSS 或显式取消 | 头体拼接、协议封装 | 忘记 uncork 导致滞留 |
| `MSG_MORE` | 同一次拼接的后续 send | 应用层拼报文 | 最后一次 send 必须去掉标志 |
| 用户态聚合 | 业务攒够一批再写 | 有延迟 SLA 的微批 | 需要超时刷新与背压 |

这张表里的 `TCP_NODELAY` 与 `TCP_CORK` 是两个方向相反的旋钮，不应该在同一连接上同时依赖；如果你的业务既有交互式请求又有大块上传，正确的做法是按连接或按请求拆分策略，而不是在一个连接上反复切换。

**Nagle 冻结不是网络问题，而是两个各自合理的攒批机制互相等待的结果。** 只关掉其中一端，或者只把应用层的两次写合并成一次写，冻结就会消失，这也是为什么修复它通常不需要动任何网络参数。

延迟 ACK 的行为在不同内核版本与不同路径上并不完全相同，Linux 会根据收到段的顺序、是否乱序、接收窗口大小与快速确认状态动态调整，`TCP_QUICKACK` 可以在应用明确知道要马上回包时提示接收端尽快确认；这些细节意味着抓包里看到的延迟不一定总是整齐的 40 毫秒，也可能是其整数倍，或者只在某一个方向、某一种报文大小上出现。

写-写-读是冻结的另一种常见变体，应用连续写两个小段然后等待响应，第一次写把 A 发出去，第二次写因为 A 未确认被 Nagle 按住，紧接着应用进入读等待；如果服务端只在收到 B 之后才回包，而 B 又在等 A 的 ACK，双方就会一直等到延迟 ACK 定时器到点；应用侧把两次写合并成一次 `writev()`，或者在两次写之间显式 flush，就能从源头消除这个等待。

另一个容易忽略的事实是，Nagle 只约束「小段」，当发送缓冲里已经攒够一个 MSS 时，即使前一个段还没被确认，新数据也会继续发出；因此大块流式写入基本不受 Nagle 影响，真正被它困扰的是那些每次只写几十到几百字节、又必须等待对端响应的协议。

在 TLS 与 HTTP/2 这类协议里，小包问题还会被记录层放大：一次应用写可能被切成一个 TLS record，再加一个 record 头，落到 TCP 时仍然是几个小段；如果客户端与服务端分别在不同方向做请求响应，Nagle 与延迟 ACK 的组合就会让每条消息都多等一轮定时器；把应用层的写合并、`writev()` 与 `TCP_NODELAY` 结合使用，往往比单纯在协议栈上反复调参数更彻底。

`writev()` 与 `TCP_CORK` 的分工也值得说明：`writev()` 只解决一次系统调用里拼接多个用户缓冲区，如果内核决定立刻发送，它仍然会把这次拼接当成一次写；`TCP_CORK` 则控制内核的发送时机，让多次 `write()` 的结果能被攒成一个满段，两者可以组合使用，但不要把 `writev()` 当成关闭 Nagle 的替代品。

还有两个容易混淆的选项值得提一句：`TCP_QUICKACK` 让接收端尽快确认，但它不是永久开关，内核会在后续处理中重新评估，需要反复设置；`SO_SNDBUF` 改变的是发送缓冲区额度，不是 Nagle 开关，把缓冲区调大并不能消除小包冻结，只能让发送端在窗口允许时容纳更多数据。

讲到这里，发送策略、窗口与丢包反应都已经清楚，但还有一个更物理的约束没有展开：窗口再大，如果缓冲区装不下、队列排不下，连接也跑不满链路。

## 缓冲区、窗口缩放与队列：BDP 算术和 bufferbloat

把带宽与 RTT 相乘，就得到路径的带宽时延积 `BDP`，它表示链路在「不形成持续排队」的前提下最多能容纳多少在途数据；一条 1 Gbps、RTT 80 毫秒的链路，BDP 约为 10 MB，一条 10 Gbps、RTT 100 毫秒的链路，BDP 约为 125 MB。

这个数字决定了两件事的上限：拥塞窗口能开到多大，以及接收端需要通告多大的窗口才能让发送端持续有数据在路上；如果接收窗口只有几百 KB，即使链路带宽很高、RTT 很短，发送端也只能在窗口耗尽后停下来等 ACK。

Linux 用两组三元组管理 TCP 的缓冲区额度，`tcp_rmem` 控制接收侧，`tcp_wmem` 控制发送侧，每个三元组依次是最小值、默认值与最大值，单位都是字节。

```bash
$ sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem \
    net.core.rmem_max net.core.wmem_max \
    net.ipv4.tcp_window_scaling net.ipv4.tcp_moderate_rcvbuf
net.ipv4.tcp_rmem = 4096 131072 6291456
net.ipv4.tcp_wmem = 4096 16384 4194304
net.core.rmem_max = 212992
net.core.wmem_max = 212992
net.ipv4.tcp_window_scaling = 1
net.ipv4.tcp_moderate_rcvbuf = 1
```

这组默认值说明了常见现象：接收缓冲区默认从 128 KB 起步，自动调优最多扩到 6 MB，发送缓冲区默认 16 KB、最多扩到 4 MB，普通应用的 `SO_RCVBUF` 与 `SO_SNDBUF` 则受 `net.core.rmem_max` 与 `wmem_max` 约 208 KB 的限制，除非应用有相应权限或系统调大了全局上限。

`tcp_moderate_rcvbuf` 控制接收侧的自动调优，内核会按照对端发送速率与接收应用的读取速度动态扩大 `sk_rcvbuf`，直到 `tcp_rmem` 的最大值；显式设置 `SO_RCVBUF` 会把接收额度锁在一个固定值，自动调优随之退场，这就是为什么有些服务「手动把缓冲区设成 1 MB」之后反而不如默认自动调优。

窗口缩放（Window Scaling）是另一个容易忽视的约束：TCP 头里的接收窗口字段只有 16 位，最大表示 65535 字节，不开启缩放时，任何接收缓冲区超过 64 KB 的部分都无法通告给对端；缩放选项在三次握手里协商，邻居字段给出一个 0 到 14 的移位值，实际窗口等于字段值左移这个位数，理论上限可以达到约 1 GB。

```text
Windows Scaling 协商示例：
SYN: window=64240, option kind=3 len=3 shift=7
实际通告窗口 = 64240 << 7 = 8222720 字节
```

上面这个例子说明的是缩放因子如何把 16 位字段放大；需要注意的是，缩放因子在连接建立时就固定下来，连接建立之后再修改 `tcp_window_scaling` 并不会改变已有连接，而修改 `tcp_rmem` 上限通常也只对之后建立的连接与后续自动调优生效。

把 BDP 与默认窗口放在一起算一笔账，你会更容易理解为什么长肥管道上的单连接总是跑不满：一条 1 Gbps、RTT 80 毫秒的链路，BDP 约为 10 MB，而默认 `tcp_rmem` 的最大值只有 6 MB，即使接收端自动调优到上限，通告窗口也覆盖不了整条管道，单连接的理论吞吐会被窗口除以 RTT 限制在 600 Mbps 左右。

如果把链路换成 10 Gbps、RTT 100 毫秒，BDP 会扩大到约 125 MB，单靠默认的 6 MB 接收窗口和 4 MB 发送窗口只能用到链路的一小部分；这时需要在接收端把 `tcp_rmem` 最大值、在发送端把 `tcp_wmem` 最大值调到与 BDP 相称的水平，同时确保两端的应用读取与写入速度跟得上，窗口才有意义。

但把上限调到与 BDP 相称，并不等于每条连接都会立刻占用这么多内存，自动调优的意义就在于让空闲连接占用较小的缓冲区、让高速长连接按需扩张；真正需要警惕的是把 `SO_RCVBUF` 或 `SO_SNDBUF` 写死成一个大值，这会让每条连接从一开始就按大额度记账，在连接数很多时迅速把内存推到 `tcp_mem` 的压力区。

缓冲区的大小与链路的延迟之间存在一笔交易：缓冲区太小，窗口开不大，带宽用不满；缓冲区太大，多余的数据会变成队列里的排队延迟，形成 bufferbloat，吞吐测试很好看，实际交互延迟却糟得难以接受。

队列本身由 qdisc 管理，`net.core.default_qdisc` 决定新网卡的默认排队规则，传统的 `pfifo_fast` 只有几条优先级队列，现代发行版更常用 `fq_codel`，它在队列里按流分离并在排队时间过长时主动丢弃或标记 ECN，把队列延迟压在毫秒级。

```bash
$ tc qdisc show dev eth0
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn
$ tc -s qdisc show dev eth0
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn
 Sent 184320000 bytes 128000 pkt (dropped 12, overlimits 0 requeues 0)
 backlog 0b 0p requeues 0
```

这段输出里，`target` 是 CoDel 的目标排队延迟，`interval` 是它观察队列的间隔，`ecn` 表示队列支持显式拥塞通知，`dropped` 与 `backlog` 则直接告诉你队列里是否有积压、是否在主动丢弃；如果 `backlog` 长时间很高，而链路的发送速率并没有打满，说明数据都堆在 qdisc 里等发送机会。

对于 BBR 这类依赖 pacing 的算法，`fq` 队列往往比 `fq_codel` 更合适，因为 `fq` 能按流调度并按 `sk_pacing_rate` 把发送节奏摊开；不过不同发行版与内核版本的默认队列并不相同，调优之前先用 `tc qdisc show` 确认现状，比照搬「BBR 必须配 fq」这句话更重要。

缓冲区膨胀的治理思路可以画成下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["应用持续写入"] --> SOCK["socket 发送队列<br/>tcp_notsent_lowat 与 TSQ"]
    SOCK --> QDISC["qdisc 队列<br/>fq、fq_codel 或 pfifo_fast"]
    QDISC --> TXQ["驱动 tx ring 与 BQL"]
    TXQ --> LINK["链路带宽 B"]
    LINK --> PIPE["传播时延 RTT"]
    PIPE --> PEER["对端接收窗口 rwnd"]
    PEER -.->|"ACK 与窗口通告"| APP
    QDISC -.->|"排队越深，延迟越高"| DELAY["bufferbloat"]

    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef queue fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef link fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class APP,PEER app
    class SOCK,QDISC,TXQ queue
    class LINK,PIPE,DELAY link
```

如上图所示，应用写入的数据要依次穿过 socket 发送队列、qdisc、驱动的 tx ring，最后才被网卡送上线；链路本身只能按带宽发送，多出来的数据只能在某一层排队，排队的地方越靠近应用，你能看到的延迟就越隐蔽。

内核为此提供了几道自律机制：`tcp_notsent_lowat` 限制每个 socket 里「还没发送」的数据量，避免大文件上传把发送队列堆成一座山；TSQ（TCP Small Queues）通过 `net.ipv4.tcp_limit_output_bytes` 限制单个 socket 在 qdisc 与驱动里的在途字节数，不让一条连接独占整条队列；驱动的 BQL（Byte Queue Limits）则根据链路排空速度动态调整 tx ring 允许积压的字节数，把延迟留在 qdisc 里而不是藏在硬件队列里。

关于 qdisc 的结构与 BQL 的细节，我在 [[Linux/网络转发与虚拟网络/12 qdisc 与带宽控制——报文在出口排队的三种结构|qdisc 与带宽控制]] 那一篇里会继续展开；这里你只需要记住，缓冲区调优不是把 `tcp_rmem`、`tcp_wmem` 与网卡 ring 一起调到最大，而是让窗口足够覆盖 BDP，同时让队列里的积压保持在可接受的范围。

**缓冲区调优的目标不是把额度调大，而是让窗口覆盖 BDP、让队列保持可承受的延迟。** 窗口覆盖不了 BDP，带宽就吃不满；队列积压超过链路能承受的范围，延迟就会失控，两个目标之间存在一个需要按业务延迟预算去选的工作点。

`tcp_mem` 是另一层容易被忽略的限制，它用三个以页为单位的阈值约束整个内核里所有 TCP socket 占用的内存，分别对应内存压力开始、压力加剧与拒绝新分配的位置；当系统里同时存在大量连接、每个连接又都申请了很大的缓冲区时，真正先撞上的往往不是单条连接的窗口，而是 `tcp_mem` 的全局上限，此时 `/proc/net/sockstat` 的 `TCP: mem` 会给出当前用量，`nstat` 里也可能出现内存压力相关的丢弃计数。

发送侧还有一个经常被误解的自动调优：`tcp_wmem` 的最大值只是发送缓冲区可以增长到的上限，内核会根据拥塞窗口、MSS 与在途数据量逐步扩大 `sk_sndbuf`，并不是连接一建立就按最大值分配；如果你在应用里显式调用 `SO_SNDBUF`，就等于把这个增长过程锁在一个固定值上，除非你非常清楚目标链路的 BDP，否则更稳妥的做法是调整 `tcp_wmem` 的上限，让内核自己决定每条连接用多少。

接收侧的自动调优与发送侧的方向相反，它根据对端发送速率与本地应用读取速度估算接收窗口需要多大，再由 `tcp_rmem` 的最大值封顶；如果接收应用的读取速度跟不上，`Recv-Q` 会持续增长，窗口通告会缩小，发送端的 `cwnd` 再高也只能等待，这就是为什么「网络调优的终点常常是应用调优的起点」。

`tcp_notsent_lowat` 是发送队列上的一把刹车，它限制每个 socket 里尚未发送的数据量，超过这个值之后 `write()` 可能被阻塞或者返回部分写入；对大文件上传、代理转发这类容易把发送队列堆满的负载，把它设成一个与 BDP 相称的值，可以显著降低数据在应用与内核之间积压带来的延迟。

TSQ 与 BQL 则把「每个 socket」与「每个队列」的积压分别约束住：TSQ 让单条连接不能把 qdisc 塞满，BQL 让驱动不能把 tx ring 塞满，二者配合的结果是积压被推回到 socket 层，而 socket 层的积压又会被 `tcp_notsent_lowat` 限制；这套分层自律机制正是现代内核对抗 bufferbloat 的主要手段，也是你看到「qdisc 没丢包、网卡没丢包，但应用写入变慢」时的合理解释。

## 调优顺序、反例与参数边界：先找最紧的那道闸门

把前面几节的机制合在一起，一条连接的性能问题可以按下面这条顺序排查，而不是从参数表的第一行开始改。

先在单连接上跑一次 `ss -ti`，确认 `cwnd`、`rtt`、`retrans`、`rwnd_limited`、`sndbuf_limited` 与 `skmem` 的现状；如果 `rwnd_limited` 高，转去查对端 `tcp_rmem`、接收缓冲区占用与应用读取速度；如果 `sndbuf_limited` 高，检查本端 `tcp_wmem`、`SO_SNDBUF` 与发送队列的 `notsent`。

如果窗口并没有被缓冲区卡住，再看路径：`nstat` 的重传与超时计数是否在涨，`tc -s qdisc` 的 `backlog`、`dropped`、`requeues` 是否异常，`ethtool -S` 的网卡丢弃与错误计数是否在涨；只有在确认窗口型瓶颈之后，才去考虑切换拥塞算法或调整 `tcp_slow_start_after_idle` 这类窗口相关参数。

然后看发送策略：抓包或应用日志里如果出现规律的几十毫秒延迟，先确认是不是 Nagle 与延迟 ACK 的互等，再决定给连接加 `TCP_NODELAY` 还是用 `TCP_CORK` 或用户态聚合；没有证据之前，不要给所有连接一律加 `TCP_NODELAY`。

最后才看主机级参数与算法选择，并在每次变更前记录基线、变更后记录对照，确保你知道改动影响的是哪条连接、哪个指标。

下面三种反例，是现场最常见的「越调越慢」。

第一种是只调发送端缓冲区，忽略接收端的窗口与应用的读取速度；某团队为了提升跨机房复制吞吐，把发送端 `tcp_wmem` 上限调到 16 MB，结果吞吐纹丝不动，两端对读 `ss -ti` 之后才发现接收端的 `tcp_rmem` 上限仍然是默认的 6 MB，发送端的 `cwnd` 再大也只能发到对端窗口允许的范围。

第二种是在多租户共享出口上全量切换 BBR，只看单流吞吐的收益，没有看共存流量的份额；某网关把默认算法切成 BBR 之后，自己的业务吞吐上去了，同链路上的 CUBIC 备份流量却出现明显抖动和份额下降，最终只能按链路或按租户重新分区，让共享链路保留 CUBIC，专用长肥管道使用 BBR。

第三种是把 `TCP_NODELAY` 当成通用加速开关，给所有连接都打开；对请求响应型业务它确实能消除小包冻结，但对持续小块追加写的日志投递或数据同步服务，每次写都独立成包会让包头开销与 ACK 次数显著上升，吞吐反而下降，这类负载更适合 `TCP_CORK`、`MSG_MORE` 或用户态攒批。

除了这三个反例，还有几组参数边界需要单独交代。

`TIME_WAIT` 是 TCP 保证旧连接残留报文不污染新连接的必要状态，Linux 上主动关闭方通常要等待 2 个 MSL，约 60 秒；它集中在发起大量短连接的一端，表现为 `ss -tan state time-wait` 数量很高，但这不是协议缺陷，而是连接频繁建立关闭的代价。

```bash
$ sysctl net.ipv4.tcp_tw_reuse net.ipv4.tcp_fin_timeout
net.ipv4.tcp_tw_reuse = 0
net.ipv4.tcp_fin_timeout = 60
$ ss -tan state time-wait | wc -l
18432
```

`tcp_tw_reuse` 允许在开启时间戳的前提下复用部分出方向的 TIME_WAIT 端口，但它只适用于客户端一侧，不能解决服务端 accept 队列里的连接问题；`tcp_tw_recycle` 因为与 NAT 环境不兼容，已经在 4.12 内核中被移除，老旧文档里「打开 `tcp_tw_recycle` 加速回收」的做法今天不再成立；`tcp_fin_timeout` 控制的是 FIN_WAIT_2 状态的超时，不是 TIME_WAIT。

监听侧的队列是另一个经常与 TIME_WAIT 混淆的边界，`listen(fd, backlog)` 传入的 backlog 与 `net.core.somaxconn` 共同决定全连接队列的长度，`net.ipv4.tcp_max_syn_backlog` 决定半连接队列的长度；当全连接队列溢出时，内核会根据 `tcp_abort_on_overflow` 的取值选择丢弃 ACK 或者直接发送 RST，前者的表现是客户端重试、后者是客户端看到连接被重置，两者的处理方式完全不同。

`tcp_syncookies` 则是在 SYN 队列溢出时用 SYN cookie 代替半连接状态的一种保护机制，它能让服务端在半连接队列被打满时仍然完成握手，代价是丢失部分 TCP 选项信息；这类参数属于可用性与语义之间的取舍，调优之前应该先确认到底是队列长度不足、应用 accept 太慢，还是确实遭遇了 SYN 洪泛。

真正减少 TIME_WAIT 压力的办法通常在上层：让客户端复用长连接，给监听 socket 设置 `SO_REUSEADDR`，扩大 `net.ipv4.ip_local_port_range` 的可用端口范围，避免在业务代码里用 `SO_LINGER` 置零强制 RST 关闭连接，因为那会跳过正常的四次挥手并把风险转嫁给对端。

重传参数也是同样的边界逻辑：`tcp_syn_retries` 决定主动建连重试几次，`tcp_synack_retries` 决定被动建连重试几次，`tcp_retries2` 决定已建立连接在无确认时坚持多久；把 `tcp_retries2` 调得很小能让失联连接更快被清理，但也会让网络短暂抖动直接上升为业务错误，通常应该让应用层超时先于或者说早于内核的最终放弃时间，而不是靠内核参数做业务超时。

最后还有参数有效性的边界：很多老攻略里的 `tcp_tw_recycle`、`tcp_timestamp` 相关组合、`tcp_sack` 关闭之类的建议，要么已经被内核移除，要么在当前版本的默认路径上收益很小；修改之前先看目标内核的 `Documentation/networking/ip-sysctl.rst` 与 `sysctl` 当前值，比照搬十年前的博客更可靠。

**没有基线、没有预期指标、没有回滚路径的参数变更，不是调优，只是把默认值换成了另一个猜测。** 窗口读数、重传计数与延迟形态分别指向缓冲区、路径与发送策略三类问题，调优的顺序应该沿着可观测的证据走向参数，而不是从参数表的第一行开始逐项尝试。

再往下一层，包真正离开 socket 之后如何穿过 qdisc、驱动与网卡，以及中断与软中断如何把接收到的包送回协议栈，我会在下一篇文章里继续拆开。

## 总结

在今天这篇文章中，我为你详细讲解了 TCP 性能调优的三道闸门，以及它们背后的窗口、算法、发送策略与缓冲区机制。

我们先把一条连接的吞吐写成 `min(cwnd, rwnd) / RTT`，看清了拥塞窗口、接收窗口与发送缓冲区构成的三级约束，也学会了用 `ss -ti` 的两端对读来判断当前最紧的闸门；接着沿着慢启动、拥塞避免、快速恢复与 RTO 走完窗口的生命周期，理解了为什么丢包处理路径的差异会让相同丢包率下的吞吐差出数倍；然后对比了 CUBIC 的丢包驱动曲线与 BBR 的带宽、RTT 测量模型，知道了两种算法各自的收益画像与公平性代价。

再往下，我们拆开了 Nagle 与延迟 ACK 的互等，把 `TCP_NODELAY`、`TCP_CORK`、`MSG_MORE` 与用户态聚合放回它们各自的负载语境；最后落到 `tcp_rmem`、`tcp_wmem`、窗口缩放、`qdisc` 与 bufferbloat 上，说明缓冲区调优的目标是覆盖 BDP 而不是把队列堆满，并用三个反例与 `TIME_WAIT`、重传参数交代了调优的边界。

**TCP 性能调优的本质，是在共享网络上为一条连接找到它此刻真正受制的那道闸门，并理解每一次松闸会同时改变吞吐、延迟与公平性。** 参数只是机制的外显，先读懂 `ss -ti` 里的窗口与队列，再决定要不要动它，比记住一份万能参数表更有用；当你把发送端与接收端、协议栈与队列层放在同一条链路上看，绝大多数「调了没效果」的问题都会变成可以定位的具体症状。

在下一篇文章中，我们会把视角从发送决策移到包的完整旅程，看看一个包从网卡 DMA 进入内存之后，如何经过硬中断、NAPI 与软中断回到协议栈，以及 XDP 如何把裁决点前移到 skb 诞生之前，相关的内容可以结合 [[Linux/网络协议栈与套接字/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP|Linux 网络包的完整收发路径]] 一起读；如果你希望把主机级参数与基准测试串成完整的方法论，还可以参考 [[Linux/性能工程/08 网络性能调优与基准测试——sysctl、iperf3 与协议栈观测|网络性能调优与基准测试]] 与 [[Linux/性能工程/09 系统调用与用户态优化——vDSO、seccomp 与零系统调用|系统调用与用户态优化]]。

## 参考资料

1. John Nagle, *Congestion Control in IP/TCP Internetworks*, RFC 896, 1984: https://www.rfc-editor.org/rfc/rfc896
2. Van Jacobson, *Congestion Avoidance and Control*, ACM SIGCOMM, 1988: https://www.cs.cornell.edu/courses/cs519/2004fa/papers/jacobson88.pdf
3. M. Allman, V. Paxson, E. Blanton, *TCP Congestion Control*, RFC 5681, 2009: https://www.rfc-editor.org/rfc/rfc5681
4. J. Chu 等, *Increasing TCP's Initial Window*, RFC 6928, 2013: https://www.rfc-editor.org/rfc/rfc6928
5. I. Rhee 等, *CUBIC for Fast Long-Distance Networks*, RFC 8312, 2018: https://www.rfc-editor.org/rfc/rfc8312
6. N. Cardwell 等, *BBR: Congestion-Based Congestion Control*, ACM Queue, 2016: https://queue.acm.org/detail.cfm?id=3022184
7. Kathleen Nichols, Van Jacobson, *Controlling Queue Delay*, ACM Queue, 2012: https://queue.acm.org/detail.cfm?id=2209336
8. Linux Kernel Documentation, *IP Sysctl* 与*TCP Sysctl*: https://docs.kernel.org/networking/ip-sysctl.html
9. Linux Kernel 源码, `net/ipv4/tcp_cong.c`、`net/ipv4/tcp_cubic.c`、`net/ipv4/tcp_bbr.c`、`net/ipv4/tcp_output.c`: https://github.com/torvalds/linux
10. Linux man-pages, *tcp(7)* 与 *socket(7)*: https://www.kernel.org/doc/man-pages/
