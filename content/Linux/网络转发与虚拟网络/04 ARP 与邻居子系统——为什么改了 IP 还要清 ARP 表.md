---
title: "04 ARP 与邻居子系统——为什么改了 IP 还要清 ARP 表"
date: 2026-12-21
tags: [Linux, 网络, 故障排查, 运维]
keywords: [ARP, 邻居子系统, struct neighbour, NUD, arp_cache, gc_thresh, arp_ignore, arp_announce, arp_filter, proxy_arp, arp_accept, arp_notify, 免费 ARP, NDP]
aliases: [ARP 与邻居子系统, ARP 缓存, 邻居表, NDP 邻居发现]
---

# 04 ARP 与邻居子系统——为什么改了 IP 还要清 ARP 表

**摘要：**

在上一篇文章中，我为你详细讲解了 VLAN 标签怎样在以太网帧里插入四个字节、把一座物理网络切成多个广播域，也留下了二层转发里最后一个没有正面回答的问题：一个已经查好出接口的 IP 包，究竟怎样拿到下一跳的 MAC 地址。今天这篇文章就从这个问题出发，把 ARP 与 Linux 邻居子系统拆成一条完整链路：先说明 ARP 只负责「下一跳的 IP 到 MAC」这一次翻译，再拆开 `struct neighbour`、NUD 五态机与 `arp_queue`，解释为什么 Linux 要把缓存分成「可用」与「可信」两层，然后走完老化、GC、阈值与表满的异常路径，最后落到「改了 IP 为什么要清 ARP 表」这个现场问题，逐项辨析免费 ARP、静态表项、`arp_ignore`、`arp_announce`、代理 ARP 与 IPv6 NDP。文中的每条结论都尽量配上可执行的命令、源码路径或抓包输出，读完之后，你应当能够回答两个问题：邻居表里存的到底是谁的地址，以及当一条映射已经过期时，应该从发送方宣告还是从接收方清表。

## 以太网只认 MAC：ARP 要解决的问题比想象中窄

在上一篇文章 [[Linux/网络转发与虚拟网络/03 VLAN——802.1Q 标签与 Linux 上的四种实现|VLAN]] 中，我们看到一个带标签的以太网帧仍然以目的 MAC 和源 MAC 开头，交换机与网桥查的是 MAC 表，而不是 IP 地址；而在 IP 层，路由查找给出的结果只有下一跳 IP、出接口与源地址，里面没有任何一个字段能告诉网卡「这个帧的目的 MAC 该填谁」。

这两套地址体系各自完整，又各自不能替代对方，所以在它们交接的地方必须发生一次翻译；这次翻译的协议就是 ARP，全称 Address Resolution Protocol，规范由 RFC 826 在 1982 年定义，报文格式四十多年没有变过。

RFC 826 只规定了「怎么问、怎么答」，一个字都没有规定「答案要缓存多久、什么时候该重新问」；**ARP 协议本身很简单，真正复杂的是 Linux 在它周围建起来的邻居子系统，也就是缓存、状态机、定时器与回收策略。**

先把报文格式摆出来看，IPv4 over Ethernet 的 ARP 载荷固定 28 字节，封在以太网帧的类型字段 `0x0806` 之后。

```text
以太网帧（Ethernet II）
  6 字节   目的 MAC     请求时是 ff:ff:ff:ff:ff:ff，响应时是提问方的 MAC
  6 字节   源 MAC       发送方网卡的 MAC
  2 字节   类型         0x0806，表示载荷是 ARP
 28 字节   ARP 载荷     htype、ptype、hlen、plen、oper、sha、spa、tha、tpa
```

这 28 字节里真正决定语义的只有操作码与四个地址字段：`oper` 为 1 表示请求、为 2 表示应答，`sha` 与 `spa` 是发送方硬件地址与协议地址，`tha` 与 `tpa` 是目标硬件地址与协议地址，而 `htype=1`、`ptype=0x0800`、`hlen=6`、`plen=4` 只是在声明这是以太网上的 IPv4。

把这九个字段连起来看，ARP 报文是一个完全自描述的格式：`htype` 与 `ptype` 说明硬件与协议类型，`hlen` 与 `plen` 说明后面两个地址各占多少字节，`oper` 说明这次交互的意图，剩下的四个字段才是地址本身；也正因为地址长度是显式写出来的，同一套报文格式才能被以太网之外的其他链路层复用。

一次完整的解析可以抓包直接观察，下面这段输出来自一台地址为 `10.0.3.10` 的主机访问同网段 `10.0.3.9` 的瞬间。

```bash
$ sudo tcpdump -i eth0 -n -e arp
14:02:31.512331 00:0c:29:aa:bb:cc > ff:ff:ff:ff:ff:ff, ethertype ARP (0x0806), length 42:
    Request who-has 10.0.3.9 tell 10.0.3.10, length 28
14:02:31.512802 3c:52:82:11:22:33 > 00:0c:29:aa:bb:cc, ethertype ARP (0x0806), length 42:
    Reply 10.0.3.9 is-at 3c:52:82:11:22:33, length 28
```

第一行是广播请求，帧的目的 MAC 是 `ff:ff:ff:ff:ff:ff`，同广播域里的每一台主机都会把帧收进内核；第二行是单播应答，只有被问的那台机器会发出，帧的目的 MAC 正是提问方的地址，连帧长 42 字节也正好等于 14 字节以太网头加 28 字节载荷。

ARP 帧进入内核后由 `arp_rcv()` 交给 `arp_process()`，后者会先校验硬件类型、协议类型与操作码，丢弃目标地址为组播或回环地址的请求，再按请求的目标地址做一次入方向路由查找，决定是直接回复、代理回复还是只更新自己的缓存。

收到问本机的请求时，内核会调用 `neigh_event_ns()` 把请求方的地址与 MAC 记入邻居表并置为 `STALE`，因为对方既然主动来问，大概率马上要和本机通信；这也是为什么双向通信建立之后，两端的 `ip neigh` 里都会出现对方的表项。

**ARP 报文本身不带任何可信度，可信度是内核在收到报文时按「单播还是广播」另外标注上去的。**

在发包快路径上，邻居层把已经拼好的二层头缓存在 `hh_cache` 里，命中时直接拷贝到报文前面；只有缓存头不可用或者根本没有硬件地址时，才会走 `neigh_resolve_output()` 进入状态机与 `arp_queue`。

常量 `drop_gratuitous_arp` 可以在无线等场景里直接丢弃源与目标地址相同的免费 ARP，`route_localnet` 则控制 127/8 地址能不能出现在链路上；这些开关都在 `arp_process()` 的前置检查里生效，抓包能看到帧，但内核不会更新表项。

这个问答过程发生在一个广播域之内，因此 ARP 的边界天然就是广播域的边界；跨过路由器之后广播帧不会继续传播，远端地址也就无法被直接解析，[[Linux/网络转发与虚拟网络/02 二层转发与网桥——MAC 表、泛洪与 STP|二层转发与网桥]] 里讲过的泛洪规则会把一次 ARP 广播扩散到整个二层网络。

ARP 的另一个特点是它没有连接状态，也没有重传计数保存在协议里，一次没收到应答就只能由上层重新触发；内核把重传与超时放进了邻居状态机，这也是抓包时经常看到同一地址连续三个广播请求的原因。

所以，一个包在离开主机之前要依次经过路由查找与邻居查找，路由查找决定下一跳与出接口，邻居查找决定下一跳的 MAC，下面这张图把这条出门路径画了出来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["应用写入 socket"] --> B["IP 层组包：目的 IP 已知"]
    B --> C["查 FIB：得到下一跳、出接口与源地址"]
    C --> D["用下一跳地址查邻居表"]
    D --> E{"表项状态与 lladdr"}
    E -->|"NUD_VALID 且有 lladdr"| F["封装以太网帧并交给网卡"]
    E -->|"NUD_STALE"| G["先用旧 MAC 发包，转 DELAY 等确认"]
    E -->|"INCOMPLETE 或无表项"| H["报文进入 arp_queue，发 ARP 请求"]
    H --> I["收到单播应答：写入 MAC，转 REACHABLE"]
    I --> F
    G --> F
```

如上图所示，路由查找是邻居查找的前置条件，因为邻居表的主键是下一跳的地址，而下一跳只有路由查找才能给出；这也意味着一个包要先知道「交给谁」，才谈得上「用谁的 MAC 去交给它」。

## 主键是下一跳：一次路由判决怎样落到一条邻居表项

`ip route get` 是把路由查找结果直接打印出来的命令，它比看整张路由表更有用，因为面对某个具体目的地址时，内核真正生效的往往只有一条判决。

```bash
$ ip route get 10.0.3.9
10.0.3.9 dev eth0 src 10.0.3.10 uid 1000
    cache

$ ip route get 8.8.8.8
8.8.8.8 via 10.0.3.1 dev eth0 src 10.0.3.10 uid 1000
    cache
```

第一条输出里没有 `via`，说明 `10.0.3.9` 与本机处于同一个直连网段，下一跳就是目的地址本身；第二条输出多了 `via 10.0.3.1`，说明目的地址在别的网段，下一跳是网关 `10.0.3.1`，而 `dev eth0` 是承载这个下一跳的出接口，`src` 是内核挑出来的源地址。

判断一个包最终会向哪个地址发起 ARP，只需要看输出里有没有 `via`：有 `via` 就解析 `via` 后面的地址，没有 `via` 就解析目的地址本身；**邻居表保存的永远是链路下一跳的映射，而不是最终目的地的映射。**

这条规则解释了为什么一台普通主机访问过很多外网地址之后，`ip neigh show` 里只会出现网关和同网段的少数几台机器，而不会出现任何一个远端公网地址。

路由查找给出的下一跳必须本身可达，否则内核在路由阶段就会报网络不可达，报文连进入邻居解析的机会都没有；给静态路由指定网关时，网关地址要么落在某个直连网段里，要么用 `onlink` 显式声明它在链路上，这就是路由与邻居两张表之间最硬的一处耦合。

```bash
$ ip neigh show
10.0.3.1 dev eth0 lladdr 00:1b:21:aa:bb:cc REACHABLE
10.0.3.9 dev eth0 lladdr 3c:52:82:11:22:33 STALE
10.0.3.20 dev eth0  FAILED
fe80::1 dev eth0 lladdr 00:1b:21:aa:bb:cc router REACHABLE
```

每一行的第一列是协议地址，第二列是绑定在哪块设备上，`lladdr` 是缓存的链路层地址，最后一列是 NUD 状态；`FAILED` 那一行没有 `lladdr`，因为解析从来没有成功过，而 IPv6 条目多出来的 `router` 标记表示这个邻居曾经通告自己是路由器。

默认的 `ip neigh show` 会隐藏 `NOARP` 与 `none` 状态的条目，要看清全部表项需要显式加上 `nud all`；`ip neigh get` 则按设备与地址精确查询一条，适合在脚本里判断某个下一跳有没有缓存，而不必去解析整张表的输出。

较新的 `ip neigh` 还会打印 `router`、`extern_learn`、`offload` 等标志：`router` 表示 IPv6 邻居通告过自己是路由器，`extern_learn` 表示表项由外部控制面学习并免于本地回收，`offload` 表示表项被卸载到网卡或交换机，而 `ip neigh show proxy` 看到的是代理邻居表项。

还有一个反直觉的实现细节：对回环设备与点对点设备，`arp_constructor()` 会把主键改写成 `INADDR_ANY` 并把状态直接置为 `NOARP`；对组播与广播地址，它同样置为 `NOARP` 并把目标硬件地址直接映射成广播或组播 MAC，这些条目不需要也不可能走一遍 ARP 问答。

表项的主键并不是单独的协议地址，而是「设备加协议地址」这个二元组，源码里由 `arp_hashfn` 把地址与 `dev` 指针混在一起哈希，再把结果落到 `neigh_table` 的哈希桶里。

这意味着同一块网卡上的同一个 IP 只会有一条记录，但同一个 IP 同时出现在两块网卡上时会有两条彼此独立的缓存；多网卡同网段、VIP 同时配在两个接口上的场景里，很多看起来自相矛盾的 ARP 现象都源于这一点。

**邻居表不是一张「目的地址到 MAC」的映射，而是一张「出接口、下一跳到链路地址」的局部事实表。**

你可以直接查看内核里的原始表项，`/proc/net/arp` 给出的字段更少，排查老系统时很有用，但 `ip neigh` 能显示状态与设备，信息更完整。

```bash
$ cat /proc/net/arp
IP address       HW type     Flags       HW address            Mask     Device
10.0.3.1         0x1         0x2         00:1b:21:aa:bb:cc     *        eth0
10.0.3.9         0x1         0x2         3c:52:82:11:22:33     *        eth0
```

上面两行里 `Flags` 为 `0x2` 表示 `ATF_COM`，也就是完整表项，`Mask` 为 `*` 表示没有额外掩码；这个文件没有暴露 NUD 状态与探测计数，做状态判断时仍然应该回到 `ip neigh`。

还有一种容易被误读的情形，就是路由条目带了 `onlink` 属性，它告诉内核即使这个下一跳不落在任何直连子网里，也把它当成链路直连来处理。

```bash
$ ip route get 192.0.2.10
192.0.2.10 dev tun0 src 10.0.3.10 uid 1000
    cache
```

这条输出里没有 `via`，于是邻居表会直接对 `192.0.2.10` 做解析；隧道与点对点链路经常出现这种情形，而在一台路由器上，邻居表通常比主机上的长得多，因为它要为每个下游下一跳各存一条记录。

路由器转发时的查找顺序与本机发包完全一致：先按目的地址查 FIB 得到下一跳，再用下一跳地址与出接口去查邻居表；如果本机到网关的直连路由被误删，路由查找阶段就会报网络不可达，报文连进入邻居解析的机会都没有，这就是下一篇文章要拆开的判决链。

反过来，删除一条路由并不会自动删除邻居表里对应的条目，因为邻居表记录的是链路层可达性事实，这个事实不会因为三层判决消失而改变；路由判决没了，报文在进入二层封装之前就被拦下，而那条 MAC 映射会安静地留在表里直到被老化回收，这也是「路由删了但 `ip neigh` 里还能看到对端」的原因。

在多下一跳的场景里，同一个目的前缀可能挂着多条等价路由，每条下一跳都会各自拥有一条邻居表项；流量按哈希落到哪条路由，就由那条路由对应的下一跳去解析 MAC，因此 `ip neigh` 里可能同时出现两个网关地址，而 `ip route get` 一次只能告诉你其中一条。

## 五态机：缓存什么时候被信任，什么时候被怀疑

很多资料把 ARP 表讲成「查一次记一张表」，但 Linux 内核里承担这件事的其实是一个通用邻居层，`struct neighbour` 与 NUD 状态机最早是为了 IPv6 的邻居发现（RFC 2461，后来被 RFC 4861 取代）设计的，IPv4 的 ARP 只是复用了同一套框架。

把源码里最关键的字段裁出来，就能看清这个对象同时承担了「地址映射」与「可信度记录」两件事。

```c
/* include/net/neighbour.h 与 net/core/neighbour.c，节选简化 */
struct neighbour {
    struct neigh_table *tbl;      /* 属于 arp_tbl 还是 nd_tbl */
    struct neigh_parms *parms;    /* 该设备的定时器与探测参数 */
    unsigned char primary_key[ALIGN(MAX_ADDR_LEN)]; /* 下一跳协议地址 */
    unsigned char ha[MAX_ADDR_LEN];                 /* 缓存下来的 MAC */
    unsigned long confirmed;      /* 上次被上层确认的时间 */
    unsigned long updated;        /* 上次状态或 MAC 变化的时间 */
    unsigned long used;           /* 上次被用来发包的时间 */
    u8 nud_state;                 /* NUD_* 状态位 */
    atomic_t probes;              /* 已发出的探测次数 */
    struct sk_buff_head arp_queue;/* 等待解析完成的报文队列 */
    unsigned int arp_queue_len_bytes;
    struct timer_list timer;      /* 驱动状态迁移的定时器 */
    void (*output)(struct neighbour *, struct sk_buff *);
    const struct neigh_ops *ops;
    struct net_device *dev;
};
```

这里最需要记住的是 `confirmed`、`updated`、`used` 三个时间戳与 `arp_queue`：前三个时间戳分别记录「什么时候被确认过」「什么时候变过」「什么时候被用过」，队列则把解析期间到达的报文暂存起来，等 MAC 拿到之后再重新发送。

状态本身是一组位标记，`NUD_INCOMPLETE`、`NUD_REACHABLE`、`NUD_STALE`、`NUD_DELAY`、`NUD_PROBE` 构成主循环，`NUD_FAILED`、`NUD_NOARP`、`NUD_PERMANENT` 表示失败、无需解析与管理语义，`NUD_VALID` 则把可用 MAC 发帧的状态合并到一起。

把状态位展开来看，`NUD_CONNECTED` 只包含 `REACHABLE`、`PERMANENT` 与 `NOARP` 三种，只有这三种状态允许免探测直接发送；`STALE`、`DELAY`、`PROBE` 虽然都属于 `NUD_VALID`，发送前仍然要经过 `neigh_event_send()` 的状态检查，检查结果决定是立即输出还是把报文排进队列。

宏 `NUD_IN_TIMER` 把 `INCOMPLETE`、`REACHABLE`、`DELAY`、`PROBE` 四种需要定时器的状态归为一组，`NOARP` 与 `PERMANENT` 不在其中；这解释了为什么静态绑定既能立即使用，又不会在定时器里被自动改回 `STALE`。

`neigh_output()` 是发包路径上的分岔口：状态属于 `NUD_CONNECTED` 且 `hh_cache` 可用时直接走 `neigh_hh_output()`，否则交给 `neigh->output` 指向的慢速函数；`__neigh_event_send()` 在状态不可用时负责把报文挂进 `arp_queue`、切换状态并启动定时器，这两条路径共同构成了「缓存命中直接发、缓存可疑先验证」的行为。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> INCOMPLETE: 需要发包但无可用表项
    INCOMPLETE --> REACHABLE: 收到单播 ARP 应答
    INCOMPLETE --> FAILED: mcast_solicit 次广播无应答
    REACHABLE --> STALE: reachable_time 到期且近期未使用
    REACHABLE --> DELAY: reachable_time 到期但近期刚用过
    STALE --> DELAY: 第一次用旧 MAC 发包
    DELAY --> REACHABLE: 上层在 5 秒内确认
    DELAY --> PROBE: delay_first_probe_time 到期
    PROBE --> REACHABLE: 单播探测收到应答
    PROBE --> FAILED: ucast_solicit 次单播探测无应答
    FAILED --> INCOMPLETE: 下一次发包重新解析
    note right of DELAY: 等待 TCP ACK 等上层确认
```

如上图所示，`STALE` 与 `FAILED` 之间隔着 `DELAY` 与 `PROBE` 两个阶段，这两个阶段就是 Linux 为了减少广播而付出的等待成本；报文在 `STALE` 状态下照常发出，只是内核不再相信这个 MAC 一定属于对端。

**NUD 五态机真正优化的是「什么时候值得发一次广播」，而不是「MAC 对不对」。**

那么，为什么不把状态简化成「可达」与「不可达」两态呢？如果可达状态带固定过期时间，到期就删除，那么网关这种每条出网流量都要用的表项会在过期瞬间被大量主机同时重新解析，形成周期性的广播尖峰；如果可达状态永不过期，那么换网卡、换机器之后表项就会一直错下去。

五态模型的思路是把「怀疑」与「确认」拆开，并且把确认的成本尽量转嫁给上层协议：`REACHABLE` 到期时只是降级为 `STALE`，MAC 仍然可用；只有这个表项真的被用来发包时，内核才进入 `DELAY`，留出 `delay_first_probe_time` 默认 5 秒的窗口等待上层确认。

一次 TCP 三次握手、一次请求应答都会带来对端的报文，内核在收到这些报文时调用 `neigh_confirm()` 把表项重新置为 `REACHABLE`，于是根本不需要额外发一个 ARP。

如果 5 秒内没有任何上层确认，`DELAY` 才会转成 `PROBE`，此时内核按 `retrans_time_ms` 默认 1000 毫秒的间隔发送 `ucast_solicit` 默认 3 次单播探测，探测的目的 MAC 仍然是缓存里的旧地址。

探测次数的上限由 `neigh_max_probes()` 计算：`ucast_solicit` 加 `app_solicit`，再加 `mcast_resolicit`（`PROBE` 阶段）或 `mcast_solicit`（`INCOMPLETE` 阶段）；默认值下 `INCOMPLETE` 的 `probes` 从 `ucast_solicit` 的 3 开始计，还能发 3 次广播，`PROBE` 的 `probes` 从 0 开始计，正好发 3 次单播。

`app_solicit` 是一处历史遗留接口，它允许内核在放弃之前通过 netlink 把解析请求交给用户态 ARP 守护进程处理；现代系统几乎不再使用这个机制，但你在读源码或老文档时会看到它，默认值为 0 意味着内核完全按自己的 `ucast_solicit` 与 `mcast_solicit` 计数。

这里需要补一个实现细节：`neigh_confirm()` 本身只更新 `confirmed` 时间戳，并不会立即改写状态位；`DELAY` 状态的定时器到期时会检查 `confirmed` 是否落在最近的确认窗口内，落在窗口内就转回 `REACHABLE`，否则才进入 `PROBE`，所以 TCP ACK 这类确认信号的作用是「让定时器在检查时看到确认」。

`reachable_time` 由 `base_reachable_time` 在 0.5 到 1.5 倍之间随机生成，`neigh_periodic_work()` 每 300 秒重新随机一次，把不同主机的定时器打散；改小 `base_reachable_time_ms` 只会让 `STALE` 来得更早，不会让 `DELAY` 到 `FAILED` 的那几秒变短。

对端换了网卡、旧 MAC 失效时，这 3 次单播探测都不会得到应答，探测次数用尽之后表项转为 `FAILED`，排队报文被丢弃并向上层报告主机不可达；下一次再发包时，表项才会重新进入 `INCOMPLETE`，改发广播请求重新解析。

按默认参数估算，从第一次用旧 MAC 发包到广播重新解析成功，大约要经过 5 秒的 `DELAY` 加上 3 秒的单播探测，接近 8 秒；如果表项当时还处在 `REACHABLE`，还要先等 `reachable_time` 到期，而 `reachable_time` 在 `base_reachable_time_ms` 默认 30000 毫秒的 0.5 到 1.5 倍之间随机取值，最坏接近 45 秒再加 8 秒。

`arp_queue` 有字节上限 `unres_qlen_bytes`，队列超限时内核会从队首丢弃已有报文并计入 `unres_discards`，再把新报文挂到队尾，内核 6.x 里对应的丢弃原因标记为 `NEIGH_QUEUEFULL`；`neigh_invalidate()` 在探测失败时逐个从队列取出报文调用 `error_report`，本地发出的包会由 `dst_link_failure` 触发主机不可达错误。

```bash
$ ip -s neigh show dev eth0 nud stale
10.0.3.9 dev eth0 lladdr 3c:52:82:11:22:33 used 42/38/41 probes 0 STALE

$ ip -s neigh show 10.0.3.20 dev eth0
10.0.3.20 dev eth0 used 8/75/5 probes 3 FAILED
```

上面输出里 `used` 后面的三个数字依次是距当前时刻多久之前被使用、被确认、被更新，单位是秒，`probes` 是当前已经发出的探测次数；`FAILED` 那一行里确认时间 75 秒远大于使用时间 8 秒，说明这个表项已经很久没有被确认过，如果看到 `probes 2` 而状态还是 `PROBE`，按默认参数再过一两秒就会转入 `FAILED`。

还有一个细节决定了免费 ARP 的效力：`arp_process()` 只有在收到「发给本机的单播应答」时才把表项置为 `NUD_REACHABLE`，收到请求或广播形式的应答只会置为 `NUD_STALE`，所以主动送来的信息只能降低可信度，不能提升可信度。

同时，内核在更新表项时会比较 `updated` 与 `locktime`（默认 1 秒），如果距离上次更新不足 1 秒，非免费 ARP 的新 MAC 不会被采纳，目的是防止两个代理设备互相覆盖造成抖动；免费 ARP 会绕过这道闸门，这就是它能立刻改写缓存的原因。

源码注释里对这一点的解释很直白：如果连续收到几个不同代理的 ARP 应答，内核采用第一个应答，并在 `locktime` 窗口内忽略后续的 MAC 变更，这样既避免了表项抖动，也选择到了最快回应的那个网关。

收到免费 ARP 时是否新建表项由 `arp_accept` 决定：取值 0 不新建，1 允许新建，2 只在与入接口某个地址同子网时新建；但无论取哪个值，只要表项已经存在，内核都会按上面的规则更新它的 MAC 与状态。

## 老化、回收与表规模：一张邻居表能装多少

讲完单个表项的生命周期，我们再把视角拉到整张表；`struct neigh_table` 是每个协议族的邻居表，`arp_tbl` 与 `nd_tbl` 各自持有一组哈希桶、参数模板、GC 阈值与统计计数。

哈希桶的数量会随着规模增长而调整，表项按「设备加协议地址」散列到桶里，每个网络命名空间各有一份 `arp_tbl` 与 `nd_tbl` 实例，因此容器密集的宿主机上实际存在的表项数往往远多于 `ip neigh show` 在一台主机上看到的数量。

`struct neigh_table` 里挂着哈希桶数组、哈希位移、随机种子、条目计数、参数模板与统计指针，`arp_tbl` 与 `nd_tbl` 在初始化时各自注册一套 GC 工作与 sysctl；每个网络命名空间都有一份独立的表，容器之间不会共享邻居缓存，网卡状态变化时只清对应设备的表项。

哈希表本身也会扩容：`___neigh_create()` 在插入前检查 `entries` 是否超过 `1 << hash_shift`，超过就调用 `neigh_hash_grow()` 把桶数翻倍并重新散列，哈希随机种子由 `neigh_get_hash_rnd()` 生成；扩容会带来一次性的重哈希开销与内存峰值，这也是大规模表项增长时的隐性成本。

日常观察时除了 `ip neigh show` 的瞬时清单，还可以用 `ip ntable show` 读取表级统计：它通过 netlink 返回 `entries`、`reachable`、`base_reachable` 以及 `lookups`、`hits`、`allocs`、`destroyed`、`periodic_gc_runs`、`forced_gc_runs`、`table_fulls` 等计数，比反复 `flush` 更能判断表是不是长期贴着上限运行。

回收逻辑集中在 `neigh_periodic_work()`，它由延迟工作队列驱动，下一次调度间隔是 `base_reachable_time` 的一半，默认大约是 15 秒，下面这张图把周期回收与分配时的强制回收放在了一起。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["neigh_periodic_work 每 base_reachable_time/2 触发"] --> B{"entries 低于 gc_thresh1 ?"}
    B -->|"是"| C["跳过本轮扫描"]
    B -->|"否"| D["遍历 hash bucket 中的表项"]
    D --> E{"PERMANENT、NUD_IN_TIMER 或 NTF_EXT_LEARNED ?"}
    E -->|"是"| D
    E -->|"否"| F{"refcnt == 1 且 FAILED 或超过 gc_stale_time 未使用?"}
    F -->|"否"| D
    F -->|"是"| G["从 hash 链摘除并释放"]
    H["新建表项 neigh_alloc"] --> I{"entries 达到 gc_thresh2 或 gc_thresh3 ?"}
    I -->|"否"| J["直接分配"]
    I -->|"是"| K["neigh_forced_gc 强制回收"]
    K --> L{"回收后仍达到 gc_thresh3 ?"}
    L -->|"否"| J
    L -->|"是"| M["拒绝新建并打印 neighbor table overflow"]
```

如上图所示，周期回收的第一道闸门是表项总数是否达到 `gc_thresh1`，默认 128，低于这个值时整轮扫描直接跳过；这意味着小规模机器上的 `STALE` 表项可能躺很久都不被清理，因为回收根本没有启动。

真正开始扫描之后，`PERMANENT`、正在定时器中的状态以及 `NTF_EXT_LEARNED` 表项都会被跳过，剩下的表项只有在引用计数为 1 且「处于 `FAILED` 或超过 `gc_stale_time` 默认 60 秒没有被使用」时才会被删除。

分配路径上的压力控制分成两档：表项数达到 `gc_thresh2` 默认 512，并且距离上次刷新超过 5 秒时会先触发一次强制回收；表项数达到 `gc_thresh3` 默认 1024，强制回收一条也没清掉、表项数仍然卡在上限时，内核才会拒绝新建表项并打印溢出日志。

`neigh_forced_gc()` 的清理目标是 `gc_list` 上引用计数为 1、状态为 `FAILED` 或 `NOARP`、属于组播地址或超过 5 秒没有更新的表项，最多清到 `gc_entries` 与 `gc_thresh2` 的差额为止；`PERMANENT` 与 `NTF_EXT_LEARNED` 表项会被移出这条链表，不计入 `gc_entries`，所以静态绑定在较新内核上不再推高阈值，但它们仍然占用内存并且永远不会被回收。

`gc_stale_time` 与 `base_reachable_time` 的默认值分别是 60 秒与 30 秒，两者不是同一个时间尺度：后者决定表项什么时候从 `REACHABLE` 降为 `STALE`，前者决定一个已经不再被使用的表项还要在表里躺多久才会被周期回收，因此一个停止通信的邻居从最后一次确认到被删除，可能要经过可达时间到期、再等满 60 秒未使用，才会在下一轮 GC 里被扫到。

周期回收在判断「多久没被使用」之前还会先把 `used` 与 `confirmed` 对齐：如果 `confirmed` 比 `used` 更新，内核会把 `used` 提升到 `confirmed` 的时间，避免一个刚刚被上层确认过的表项因为很久没有发包而被误删。

```bash
$ dmesg | grep -i "table overflow"
[88213.475122] arp_cache: neighbor table overflow!

$ sysctl net.ipv4.neigh.default.gc_thresh1 \
         net.ipv4.neigh.default.gc_thresh2 \
         net.ipv4.neigh.default.gc_thresh3
net.ipv4.neigh.default.gc_thresh1 = 128
net.ipv4.neigh.default.gc_thresh2 = 512
net.ipv4.neigh.default.gc_thresh3 = 1024
```

日志里的表名 `arp_cache` 来自 `arp_tbl` 的 `id` 字段，IPv6 的邻居表溢出会打印 `ndisc_cache`；这个报错的现场表现往往不是「ARP 完全不通」，而是老连接照常工作、新连接建立时偶发超时，因为已缓存的邻居还能用，只有需要新建表项的那部分流量受影响。

**邻居表是一张有上限的缓存，表满时受影响的不是已建立的连接，而是需要新建表项的新流量。**

这里需要特别区分三类 sysctl 目录，它们的作用范围完全不同：`net.ipv4.neigh.default` 下的 `gc_thresh1/2/3` 是表级阈值，字典里只有 `default` 这一份；`net.ipv4.neigh.<dev>` 下才是每块设备可以单独覆盖的定时器与探测参数；`net.ipv4.conf.<dev>` 下的 `arp_ignore`、`arp_announce` 则是接口级 ARP 行为参数。

```bash
$ sysctl net.ipv4.neigh.eth0.base_reachable_time_ms \
         net.ipv4.neigh.eth0.delay_first_probe_time \
         net.ipv4.neigh.eth0.retrans_time_ms \
         net.ipv4.neigh.eth0.ucast_solicit \
         net.ipv4.neigh.eth0.mcast_solicit \
         net.ipv4.neigh.eth0.gc_stale_time
net.ipv4.neigh.eth0.base_reachable_time_ms = 30000
net.ipv4.neigh.eth0.delay_first_probe_time = 5
net.ipv4.neigh.eth0.retrans_time_ms = 1000
net.ipv4.neigh.eth0.ucast_solicit = 3
net.ipv4.neigh.eth0.mcast_solicit = 3
net.ipv4.neigh.eth0.gc_stale_time = 60
```

这些参数里最容易被误调的是 `base_reachable_time_ms`，很多人以为把它调小能让「对端换了 MAC」更快被发现，其实它只决定表项什么时候从 `REACHABLE` 降级为 `STALE`；真正的错误窗口由 `delay_first_probe_time` 加上 `retrans_time_ms` 乘以 `ucast_solicit` 决定，调小前者只会让更多表项更早进入可疑状态，并不会缩短那 8 秒的确认过程。

下面这张表把几个最常用参数、默认值与副作用放在一起，方便你在现场对照。

| 参数 | 默认值 | 作用与代价 |
| :--- | :--- | :--- |
| `gc_thresh1/2/3` | 128 / 512 / 1024 | 低于下限不回收、达到中限先强制回收、达到上限拒绝新建；调大只是装得更多 |
| `gc_stale_time` | 60 秒 | 表项多久未使用后可被回收；调小会加快长期不用邻居的清理 |
| `base_reachable_time_ms` | 30000 毫秒 | `REACHABLE` 基准时间，实际值在 15 到 45 秒间随机；调小只增加怀疑频率 |
| `delay_first_probe_time` | 5 秒 | `DELAY` 等上层确认的窗口；调小更早探测，调大错误窗口更长 |
| `retrans_time_ms` | 1000 毫秒 | 每轮探测间隔；决定从怀疑到确认失败的耗时 |
| `ucast_solicit` | 3 次 | `PROBE` 阶段单播探测次数；调大抗丢包但失败判定更慢 |
| `mcast_solicit` | 3 次 | `INCOMPLETE` 阶段广播探测次数；调大对不存在地址的解析更慢 |
| `locktime` | 1 秒 | 非免费 ARP 更新防抖窗口；对免费 ARP 无效 |
| `unres_qlen_bytes` | 约 208KB | `arp_queue` 队列上限；满了丢队首报文 |
| `proxy_qlen` | 64 | 代理 ARP 延迟回复队列长度；配合 `proxy_delay` 使用 |

这张表只列出与日常排查最相关的项，完整的默认值以目标内核的 `ip-sysctl.rst` 与现场读数为准，不同发行版也可能在启动时改写其中几项。

规模问题最终要回到广播域本身：一个 `/24` 最多 254 个邻居，默认 1024 的硬上限通常够用；不够的场景集中在大量容器命名空间做代理解析、几千台主机的二层域以及大规模静态绑定这三类，而正确解法是把广播域切小或减少代理解析，而不是把 `gc_thresh3` 调到一个很大的数字。

调大上限只是让表能装下更多条目，广播的量级一点没变；静态绑定虽然不计入 `gc_entries`，但它们永远不参与回收、持续占用内存，把阈值调大并不能替代拓扑治理。

**阈值只能把表满的时刻往后推，广播域的规模才是 ARP 成本的量级来源。**

要判断一台机器离上限还有多远，可以直接数一下当前表项并读一下队列上限，再结合 `dmesg` 里的溢出记录与 `ip neigh` 的状态分布一起看。

```bash
$ ip neigh show | wc -l
163

$ cat /proc/sys/net/ipv4/neigh/default/unres_qlen_bytes
212992
```

上面输出里表项数远低于 1024 说明普通缓存压力不大，`unres_qlen_bytes` 约 208KB 则意味着解析期间能排队的报文总量有限；真正需要警惕的是大量容器命名空间叠加后单个命名空间的表项数不高、宿主机整体内存与哈希表持续膨胀，这时 `ip neigh` 在宿主机命名空间里看到的数字并不能代表全局规模。

## 改了 IP 之后：免费 ARP、清表与 arp_* 参数

现在可以正面回答标题里的问题了，「改了 IP 要清 ARP 表」这句话把两件不同的事混在了一起：一件是对端的缓存里还存着我旧地址对应的旧 MAC，另一件是本机邻居表里存着别人旧地址对应的旧 MAC。

真正需要处理的是「谁的表项是旧的」：如果是本机换了 IP 或 MAC，旧映射在对端；如果是对端换了机器，旧映射在本机；如果是网关换了 MAC，受影响的是整个子网的主机；判断时先问这三个问题，再决定从发送方宣告还是从接收方清理。

网关换 MAC 是影响面最大的一种：本子网所有主机都存着旧网关 MAC，出子网流量全部受影响，而入向流量因为对端解析的是本机地址可能不受影响，于是现场常出现「能被动收到请求、主动发不出去」的单向症状。

最常见的场景是换网卡，服务器 IP 不变、MAC 变了，同广播域里与它通信过的主机缓存里还留着旧 MAC，报文会继续发给旧地址，直到邻居状态机走完 `DELAY` 与 `PROBE` 才重新解析。

**能改对方缓存的动作只有两种：对方自己重新解析，或者你主动发一次它愿意接受的 ARP；清表只是让前者提前发生。**

优先级更高的处置方式是从发送方宣告，一次广播就能把新 MAC 推给整个广播域。

```bash
# 主动广播免费 ARP，把新 MAC 推给同广播域的主机
$ sudo arping -U -I eth0 -c 3 10.0.3.50

# 地址冲突检测：源地址填 0.0.0.0，问有没有人占用
$ sudo arping -D -I eth0 -c 3 10.0.3.50
```

`-U` 是免费 ARP 模式，`-I` 指定从哪块网卡发出，换网卡后必须显式指定，否则可能从别的接口发出去；`-c 3` 发三次提高送达率，而 `-D` 用于地址冲突检测，发送方协议地址填 0.0.0.0。

如果希望内核在设备启用或硬件地址变化时自动发免费 ARP，可以打开 `arp_notify`，它的触发点在 `devinet.c` 的 `inetdev_event()` 里，对应 `NETDEV_UP` 与 `NETDEV_CHANGEADDR` 事件，换网卡恰好落在这个范围内。

```bash
$ sudo sysctl -w net.ipv4.conf.all.arp_notify=1
```

需要明确的是，`arp_notify` 不是通用的定期宣告开关，它只在设备启用、硬件地址变化以及显式通知对端时触发；本地 MAC 变化时内核还会调用 `neigh_changeaddr()` 清掉本机上该设备的邻居表项，但这一步只影响本机，不会替你对端更新。

免费 ARP 的两种形式在 RFC 5227 里有明确区分：ARP 通告把 `spa` 与 `tpa` 都填成自己的地址，用来告诉广播域「这个地址在我这里」；ARP 探测把 `spa` 填成 0.0.0.0，用来在配置地址前检测有没有人占用，`arping -D` 发出的就是探测。

免费 ARP 的效力也有边界：`arp_accept` 默认为 0，收到免费 ARP 时如果表项已经存在会更新 MAC，如果表项不存在则不会新建；因此换网卡时对端本来就有我的表项，免费 ARP 通常立竿见影，而对端从来没有我的表项时，免费 ARP 只会被丢掉。

从接收方清表是兜底手段，`ip neigh` 提供了几种粒度，用错粒度是现场最常见的问题。

```bash
# 精确删除一条，多网卡同地址时必须带 dev
$ sudo ip neigh del 10.0.3.50 dev eth0

# 清掉某块网卡上的所有动态表项
$ sudo ip neigh flush dev eth0

# 只清某块网卡上某个网段的动态表项，粒度最合适
$ sudo ip neigh flush dev eth0 to 10.0.3.0/24

# 清掉所有动态表项，等价于 to 0.0.0.0/0
$ sudo ip neigh flush all
```

`to` 参数接受一个前缀，最后一条命令里的 `all` 在实现上被当成 `0.0.0.0/0`，含义是清掉所有动态表项；它会把网关表项一起清掉，清完之后的第一个出网包要重新解析网关，并发高时会有一批报文短暂进入等待队列，同时每台被清掉的邻居都会触发一次广播解析。

更关键的一条边界是 `flush all` 不会清 `PERMANENT` 与 `NOARP` 表项，如果故障恰恰出在静态绑定写错了，`flush all` 之后一切照旧，很容易让人误判成「清表没用」；要连静态表项一起清，必须显式指定 `nud` 过滤条件。

```bash
# 连 PERMANENT 一起清，代价是静态防护也一并消失
$ sudo ip neigh flush nud permanent
$ sudo ip neigh flush nud all
```

这两条命令与 `flush all` 的区别就在状态过滤条件，显式指定 `nud` 会把条件放宽到包含 `PERMANENT` 与 `NOARP`；清完之后 ARP 欺骗的静态防护也不在了，清理与恢复静态表项应该在同一轮操作里完成。

`ip neigh` 的增删改还有 `change` 与 `replace` 两个动词，`change` 要求表项已经存在才更新，`replace` 在不存在时创建、存在时覆盖；静态绑定通常用 `replace`，脚本里想确认「只改已有表项」则用 `change`，两者都可能需要 root 权限并带 `dev` 指明设备。

至于地址漂移，这里要纠正一个流传很广的说法：VRRP 为了减少切换震荡，规定虚拟路由器使用虚拟 MAC `00-00-5E-00-01-<VRID>`，主机看到的目的 MAC 始终是这个虚拟 MAC，所以默认配置下 VRRP 切换并不换 MAC，对端的邻居表项也不需要更新。

不过 VRRP 仍会在切换时广播免费 ARP，这一动作的主要目的不是刷新主机的 ARP 缓存，而是刷新接入交换机与网桥的 FDB，让那个虚拟 MAC 指向新主备角色的端口；主机缓存不变与二层转发表更新是两件事，混在一起就容易把「VRRP 不需要清 ARP」误读成「VRRP 什么通告都不发」。

真正需要对端重新学习的是没有虚拟 MAC 的漂移方案，比如云上的浮动 IP、双机热备里手工搬地址，地址从 A 机搬到 B 机之后 B 机的物理 MAC 与 A 机不同，所有访问这个地址的主机缓存里都还是 A 的 MAC；处置顺序应该是切换完成后由新主机立刻广播免费 ARP，再考虑清表兜底。

静态表项 `PERMANENT` 适合「对端数量少、地址稳定、变更可控」的场景，它的收益是不会被免费 ARP 覆盖，也不会因为 `STALE` 进入那 8 秒的错误窗口。

```bash
# 静态绑定网关的 MAC，代价是网关换 MAC 后必须手工改
$ sudo ip neigh replace 10.0.3.1 lladdr 00:1b:21:aa:bb:cc nud permanent dev eth0
```

它不适合任何地址会漂移、会换网卡的机器，因为静态绑定是把缓存的瞬时结果写死成配置，而它要对抗的恰恰是「缓存本来就应该变化」这件事；在大规模环境里维护静态表项的团队最终都会遇到某次换机之后忘了改绑定，故障表现与 ARP 欺骗一模一样。

再来看多网卡同网段的问题，`arp_ignore`、`arp_announce` 与 `arp_filter` 三个参数经常被当成安全加固项无脑打开，但它们要解决的是一个很具体的前提：一台机器有多块网卡，并且这些网卡在同一个网段里。

默认配置下，ARP 请求从 `eth0` 进来问的是 `eth1` 上的地址，内核会应答，而且应答帧的源 MAC 填的是入接口的 `eth0` 的 MAC；对端于是把 `10.0.3.10` 缓存成 `eth0` 的 MAC，后续数据帧都从 `eth0` 进来，而回程路由可能从 `eth1` 出去，严格模式的反向路径过滤就会丢包。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    P["对端 10.0.3.9"] -->|"1 广播：谁有 10.0.3.10"| E0["eth0 上的 10.0.3.10/24"]
    E0 -->|"2 默认 arp_ignore=0：用入接口 MAC 应答"| P
    P -->|"3 缓存 10.0.3.10 对应 eth0 的 MAC"| E0
    E0 -->|"4 后续数据帧都从 eth0 进入"| R{"rp_filter 反查源地址"}
    R -->|"出接口为 eth1"| X["严格模式下丢弃并计数 IPReversePathFilter"]
    R -->|"出接口为 eth0"| OK["放行"]
```

如上图所示，ARP 层面的应答选择会一路影响到三层反向路径校验；`arp_ignore` 决定「收到问本机地址的请求时回不回」，取值 0 表示本机任意接口上的地址都应答，1 表示只有目标地址配置在入接口上才应答，2 在 1 的基础上还要求请求方与目标地址在入接口上属于同一子网，3 表示对 `scope host` 的地址不应答，8 表示对所有本地地址都不应答。

`arp_announce` 管的是出向请求，本机主动发 ARP 请求时用哪个本地地址填 `spa`：取值为 0 时只要 IP 包里的源地址是本地地址就直接采用，为 1 时先检查目标与源地址是否在同一子网、不在同一子网就清空重选，为 2 时直接忽略包里的源地址，由 `inet_select_addr()` 按出接口与目标网段挑一个最合适的地址。

这两个参数都在 `all` 与具体接口两处被读取，内核取两者中较大的那个，所以只改 `conf.all.arp_ignore` 而对某块网卡保留了更小的值时，最终生效的仍然是大值；同理，把某块网卡的 `arp_filter` 设回 0 也不能压过 `conf.all.arp_filter=1`。

`arp_filter` 是布尔值，它把「要不要应答」的判断改成先按源地址与目标地址做一次路由查找，只有内核会从这个入接口把包发出去时才应答；它比 `arp_ignore=1` 更贴近转发语义，但依赖源地址路由配合，把 ARP 行为与路由策略耦合在一起，排查时多一层不确定性。

文档里说得很清楚，`arp_filter` 需要基于源地址的路由配合才能按预期工作，多块网卡承载同一组地址、需要严格按路由决定由谁应答的负载均衡形态里它比 `arp_ignore` 更好用；而策略路由与多路由表的配置入口在 [[Linux/网络转发与虚拟网络/06 策略路由与多路由表——rule 与 table 什么时候才用得上|策略路由与多路由表]] 里展开，这里只需要记住 ARP 行为会跟着路由表一起变化。

最常见的收敛配置是 `arp_ignore=1` 与 `arp_announce=2`，也就是「只应答配置在入接口上的地址，发请求时选择对目标最合适的源地址」；这个组合真实的效果是把一部分原本「凑巧能通」的路径变成不通，所以正确的顺序是先理拓扑、再上参数，而不是把它们当成加固项无脑打开。

`arp_ignore=1` 与 `arp_announce=2` 经常被描述成「只增加一点点 ARP 延迟」，这个说法并不准确：如果对端只能从 `eth0` 到达，而被问地址只配在 `eth1` 上，默认配置下靠 `arp_ignore=0` 的宽松应答还能通信，配成 1 之后请求不再被应答，表现为解析重试、最终 `INCOMPLETE` 或 `FAILED`。

还有一层代价容易被忽略：这两个参数都作用于 ARP 层，而 VIP 漂移、容器网络、bond 这类场景里地址在哪个接口上是动态变化的；地址漂移到另一块网卡之后，如果旧网卡因为 `arp_ignore=1` 不再应答，对端要等自己的探测失败才能学会新位置，恢复时间会从毫秒级拉长到秒级。

```bash
$ sudo sysctl -w net.ipv4.conf.all.arp_ignore=1
$ sudo sysctl -w net.ipv4.conf.all.arp_announce=2
```

代理 ARP 则是另一条完全不同的路径，它让一台路由器代替同网段的主机回答 ARP 请求；`proxy_arp=1` 打开普通代理，`proxy_arp_pvlan=1` 允许在同一入接口上把请求代答回去，后者对应 RFC 3069 的私有 VLAN 场景。

源码里的条件相当严格：只有在接口开启转发、目标地址在路由表里属于单播路由，并且出接口与入接口不同（或者开启了 `proxy_arp_pvlan` 且出接口与入接口相同），或者表里存在显式的代理邻居表项时，内核才会回这个 ARP。

代理 ARP 的回复默认还要经过一个延迟队列，`proxy_delay` 默认 0.8 秒、`proxy_qlen` 默认 64，目的是把同一时刻多个请求的回复错开；这个机制适合虚拟化网关、私有 VLAN 与跨网段迁移，但它会把地址解析集中到代理设备上，配置不当会掩盖真实的拓扑问题。

针对单个地址的代理还可以直接写进代理邻居表，这类表项放在独立的 `pneigh` 表里，不参与普通邻居的 `arp_queue` 与 GC，代理队列的 `proxy_delay` 与 `proxy_qlen` 对它同样适用。

```bash
$ sudo ip neigh add proxy 10.0.3.9 dev eth0
$ ip neigh show proxy
10.0.3.9 dev eth0 proxy
```

上面命令为 `10.0.3.9` 添加了一条代理表项，让本机在 `eth0` 上替它回应 ARP；`ip neigh show proxy` 只列出这些代理条目，普通动态表项不会出现在这里，删除时用 `ip neigh del proxy`。

ARP 欺骗的原理几乎是协议设计的直接推论：ARP 没有认证、没有序号、没有请求与应答的绑定关系，任何一台在广播域里的主机都可以在任意时刻广播「这个地址在我这里」，而收到的主机只要表项不是 `PERMANENT` 就会更新它。

防御要分层看，交换机侧的端口安全、动态 ARP 检测与 DHCP 监听是最根本的一层；内核侧的 `arp_filter` 与 `arp_ignore` 能限制多网卡同网段时的越界应答，`arp_accept=0` 能挡住凭空造表项的路径，静态绑定是唯一能真正免疫覆盖的手段，但它维护成本高。

主机侧还可以用 nftables 的 `arp` 地址族做一层精确过滤，它只支持 input 与 output 两个钩子点，链类型为 filter，可以按 ARP 载荷里的发送方地址匹配。

```bash
$ sudo nft add table arp filter
$ sudo nft 'add chain arp filter input { type filter hook input priority 0; }'
$ sudo nft add rule arp filter input arp saddr ip 10.0.3.66 counter drop
```

上面第三条规则丢掉来自 `10.0.3.66` 的 ARP 报文，`arp saddr ip` 匹配的是 ARP 载荷里的发送方协议地址；这类规则适合做精确的点对点阻断，不适合当通用防护，要挡的地址一多规则量就上来了，而且它只能挡住已知的坏地址。

在容器环境里，每套网络命名空间都有自己的邻居表，veth 设备、网桥与物理网卡上的 ARP 流量会按各自所在的广播域分别学习；宿主机上看到的一条网关表项与容器里看到的同名地址表项互不相干，排查时如果只在一个命名空间里执行 `ip neigh`，很容易得出「对端没有缓存」的错误结论，命名空间与 veth 的结构在 [[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 里展开。

## IPv6 没有 ARP：NDP 是同一问题的另一套答案

IPv6 里没有 ARP 这个协议，地址解析被并入了邻居发现（Neighbor Discovery Protocol，NDP），它是一组 ICMPv6 消息：邻居请求 NS（类型 135）与邻居通告 NA（类型 136）负责地址解析，路由器请求与路由器通告 RS/RA 负责发现网关与前缀，重定向负责告知更优的下一跳。

这个设计上的合并带来了一个结构性差异：ARP 是直接封在以太网帧里的裸二层协议，而 NDP 要经过 IPv6 头，因此 NDP 报文有跳数限制、能被 ICMPv6 的限速机制约束，也能被基于 IPv6 的防火墙统一处理。

为了让接收方拿到链路层地址，NDP 把地址放在选项里而不是固定字段里：NS 带源链路层地址选项，NA 带目标链路层地址选项，路由器通告还可以携带前缀、MTU、跳数限制与路由偏好；这种 TLV 式扩展让同一套消息可以随着协议演进不断增加新选项。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant A as 节点 A
    participant M as 被请求节点组播组 ff02::1:ff00:0/104
    participant B as 持有目标地址的节点 B
    A->>M: NS 查询 2001:db8::b，源地址为本机链路本地地址
    M-->>B: 只有加入该组的节点收到
    B-->>A: NA 单播应答，携带目标链路层地址与 S 标志
    Note over A,B: DAD 阶段源地址为未指定地址，目标是该地址对应的被请求节点组播
```

如上图所示，NS 发往的不是广播地址，而是被请求节点组播地址 `ff02::1:ff00:0/104` 加上目标地址的低 24 位，对应以太网组播 MAC 是 `33:33:ff:` 加上目标地址最后 24 位；节点在配置每个 IPv6 地址时都会加入对应的组播组，因此一次查询只会唤醒持有者。

两套机制的骨架几乎一致，NS 对应 ARP 请求、NA 对应 ARP 应答、主动邻居通告对应免费 ARP、地址冲突检测用的 NS 对应 ARP 探测，`ip -6 neigh` 与 `ip neigh` 读的也是同一套邻居层代码，只是 `nd_tbl` 的键长变成 16 字节。

NA 报文里还有三个关键标志：S 标志表示这是对 NS 的应答，O 标志表示需要覆盖已有缓存，R 标志表示发送方是路由器；内核处理 NA 时根据 `icmp6_solicited` 决定置为 `REACHABLE` 还是 `STALE`，根据 `icmp6_override` 决定是否带 `NEIGH_UPDATE_F_OVERRIDE`，而 `icmp6_router` 对应的就是邻居表里那个 `router` 标记。

**IPv4 的 ARP 与 IPv6 的 NDP 共享同一套状态机，区别只在承载消息的协议与可调参数的命名空间。**

这种标志组合带来一个容易忽略的结果：路由器发来的 RA 与 NA 会让邻居表里出现 `router` 标记，但这个标记只表示对方宣称自己是路由器，并不代表它当前一定可达；`ip -6 neigh show` 里看到 `router STALE` 是正常的，真正的默认路由是否存在要看 `ip -6 route show default` 与路由条目本身。

差别集中在覆盖语义与主动通告上：主动邻居通告里的 Override 标志决定对端是否替换缓存的链路层地址，如果不置位，对端只会把表项置为 `STALE` 然后自己去探测原地址；按 RFC 4861 的规定，收到主动邻居通告后表项进入的是 `STALE`，而不是 `REACHABLE`。

在 IPv6 里做地址漂移的宣告，要留意 Override 标志，自研的宣告逻辑里这个字段最容易漏；另外内核 6.6 已经实现了 RFC 9131 的 `accept_untracked_na` 行为，路由器在转发且开启该选项时可以接受没有对应表项的 NA 并新建 `STALE` 表项，这条行为在更早的内核上并不存在。

地址冲突检测的差别也值得注意：IPv4 的冲突检测靠免费 ARP 手工做或者靠 DHCP 服务器保证，协议本身没有强制要求；IPv6 的 DAD 是地址配置流程的一部分，正式使用地址之前必须先从未指定地址发一次 NS，目的地址是该地址对应的被请求节点组播，没有收到应答才认为地址可用，`accept_dad` 控制这一行为。

DAD 期间地址处于 `tentative` 状态，如果收到针对同一地址的 NS 应答就会转为 `dadfailed`，`ip -6 addr show` 能直接看到这两个标记；内核 6.6 里 IPv6 邻居发现还保留了被动接收 NA 的边界，`drop_unsolicited_na` 可以在无线等场景丢弃未经请求的 NA，避免缓存被主动通告不断改写。

```bash
$ ip -6 addr show dev eth0
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP qlen 1000
    inet6 2001:db8::10/64 scope global tentative
       valid_lft 2591977sec preferred_lft 604777sec
    inet6 fe80::20c:29ff:feaa:bbcc/64 scope link
       valid_lft forever preferred_lft forever
```

上面第一条全局地址后面跟着 `tentative`，说明它还在 DAD 检测窗口里，此时它还不能用于正常通信；如果冲突检测失败，这个标记会变成 `dadfailed`，之后需要人工删除或重新配置地址，而不能只靠清邻居表解决。

排查思路与 IPv4 完全一致，只是命令要加 `-6`，参数要看 `net.ipv6` 那一棵树。

```bash
$ ip -6 neigh show
$ ip -6 neigh show dev eth0 nud stale
$ ip -6 route get 2001:db8::b
$ sysctl net.ipv6.neigh.eth0.base_reachable_time_ms
$ ndisc6 fe80::1 eth0
```

`ndisc6` 会主动向目标发送 NS 并把收到的 NA 内容打印出来，适合在邻居表里没有条目或者状态长期停在 `INCOMPLETE` 时手工验证对端是否在线、链路层地址到底是什么；`ip -6 route get` 则给出下一跳与出接口，读法与 IPv4 的 `ip route get` 一致，只是目的地址换成了 IPv6 前缀。

有一处必须提醒：`arp_ignore`、`arp_announce`、`arp_filter`、`arp_accept`、`arp_notify` 这些参数全部在 `net.ipv4` 下，只管 IPv4，对 IPv6 的邻居发现没有任何作用；IPv6 侧对应的概念是 `ndisc_notify`、`proxy_ndp`、`accept_dad`、`drop_unsolicited_na` 这些位于 `net.ipv6.conf.<dev>` 下的参数，两者不能混用。

`ip -6 neigh` 默认同样会隐藏 `NOARP` 条目，查看全量要加 `nud all`；IPv6 的 `FAILED` 与 IPv4 共用同一套探测计数与定时器，区别只在探测报文是 NS 而不是 ARP 请求，所以看到 `probes 3 FAILED` 时两边的解读方式完全一致。

IPv6 没有 `arp_ignore` 这一组参数，但代理能力由 `proxy_ndp` 与 `pneigh` 表提供，`ip -6 neigh add proxy` 可以显式添加代理条目，行为与 IPv4 的代理表项类似；`ndisc_notify` 则在设备启用或硬件地址变化时发主动 NA，角色与 `arp_notify` 对应。

在双栈机器上做「ARP 加固」时，经常出现 IPv4 侧配了一整套、IPv6 侧完全没配的情况，原因就是这些参数的命名让人误以为它们覆盖整个网络栈。

在 VXLAN、EVPN 或硬件卸载场景里，邻居表项可能由外部控制面直接写入并带上 `extern_learn` 或 `offload` 标志，这类表项不会按本地状态机老化；排查容器或隧道网络时如果看到 `extern_learn`，就应该去查对应的控制面，而不是在主机上反复清表，封装与 FDB 的配合在 [[Linux/网络转发与虚拟网络/10 隧道与封装——tun 与 tap 到 VXLAN 的共性模型|隧道与封装]] 里展开。

较新内核还支持 `arp_evict_nocarrier`，默认值为 1，在链路失去载波时清掉该设备的 ARP 缓存，无线漫游场景可以置 0 保留缓存；这个参数在早期内核里不存在，排查老系统时不要照搬。

把现场排查收束成一条路径：先 `ip route get` 确认下一跳，再 `ip neigh show` 看这个下一跳的状态，状态卡在 `INCOMPLETE` 就用抓包确认请求有没有发出、应答有没有被拦，状态反复 `PROBE` 之后 `FAILED` 就检查对端 MAC 是否已变或有地址冲突，表项 `REACHABLE` 但流量不通再去看路由与 `rp_filter`。

双栈机器上的排查要按协议族分别看：`ip neigh` 与 `ip -6 neigh` 是两张独立的表，`net.ipv4.neigh` 与 `net.ipv6.neigh` 是两套独立的参数，`arp_*` 与 `ndisc_*` 也是两套不同的开关；只在一个协议族里看到正常状态，并不能推断另一个协议族也没有问题。

回到广播域规模这个根本变量，ARP 的成本由三个乘数决定：广播域的规模、通信的活跃度与缓存的有效性；三个乘数里只有缓存有效性可以靠调参改善，前两个只能靠拓扑切分，[[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 与 [[Linux/网络转发与虚拟网络/13 抓包与故障定位——抓不到包说明什么|抓包与故障定位]] 里会看到容器网络如何改变这个过程的可观测性。

## 总结

在今天这篇文章中，我为你详细讲解了 ARP 与 Linux 邻居子系统的完整机制：ARP 只负责把下一跳 IP 翻译成 MAC，而 Linux 在它周围建了一套带状态、带定时器、带回收阈值的通用邻居层，IPv4 的 ARP 与 IPv6 的 NDP 共用同一套 `struct neighbour` 与 NUD 状态机。

这套设计的核心取舍是把「可用」与「可信」分开：`STALE` 表项仍然可以用来发帧，只在真正被使用时才进入 `DELAY` 等待上层确认，确认不到才发单播探测，探测失败才转成 `FAILED` 并重新广播；**缓存可能短暂地错，但内核用尽量少的广播换来了这份容错，这就是邻居子系统全部复杂度的来源。**

理解了这一点，「改了 IP 要不要清 ARP 表」就不再是一道靠经验的判断题：先判断旧表项在谁那里，能在发送方用免费 ARP 宣告就从发送方解决，必须清表时再按设备、网段与 `nud` 状态选择粒度，并记住 `flush all` 清不掉静态绑定；`arp_ignore` 管入向应答、`arp_announce` 管出向源地址、`arp_filter` 按路由决定是否应答，三者作用于不同方向，不能互相替代。

参数能改变的是确认的节奏，改变不了广播域的规模，规模问题最终只能靠拓扑解决；在下一篇文章 [[Linux/网络转发与虚拟网络/05 路由表与转发决策——FIB、最长前缀与 ip route get|路由表与转发决策]] 中，我会顺着邻居查找的上一步继续往前走，拆开 FIB、最长前缀匹配与 `ip route get`，看看内核究竟怎样决定一个包该交给哪个下一跳。

## 参考资料

1. RFC 826, *An Ethernet Address Resolution Protocol*, 1982. https://www.rfc-editor.org/rfc/rfc826.txt
2. RFC 4861, *Neighbor Discovery for IP version 6 (IPv6)*, 2007. https://www.rfc-editor.org/rfc/rfc4861.txt
3. RFC 5227, *IPv4 Address Conflict Detection*, 2008. https://www.rfc-editor.org/rfc/rfc5227.txt
4. RFC 5798, *Virtual Router Redundancy Protocol (VRRP) Version 3 for IPv4 and IPv6*, 2010. https://www.rfc-editor.org/rfc/rfc5798.txt
5. RFC 3069, *VLAN Aggregation for Efficient IP Address Allocation*, 2001. https://www.rfc-editor.org/rfc/rfc3069.txt
6. Linux Kernel Documentation, *IP Sysctl*（`arp_ignore`、`arp_announce`、`arp_filter`、`arp_accept`、`arp_notify`、`gc_thresh*` 等条目）. https://docs.kernel.org/networking/ip-sysctl.html
7. Linux Kernel v6.6 源码，`net/core/neighbour.c` 与 `include/net/neighbour.h`（状态机、定时器、GC 与 sysctl）. https://github.com/torvalds/linux/tree/v6.6/net/core
8. Linux Kernel v6.6 源码，`net/ipv4/arp.c` 与 `net/ipv6/ndisc.c`（ARP 处理、`arp_process` 与 NDP 状态更新）. https://github.com/torvalds/linux/tree/v6.6/net
