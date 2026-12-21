---
title: "11 网卡特性与链路聚合——offload、bond 与 ethtool 读数"
date: 2026-12-21
tags: [Linux, 网络, 故障排查, 运维, 性能优化]
keywords: [offload, TSO, GSO, GRO, LRO, 校验和卸载, VLAN offload, RSS, RPS, RFS, ntuple, ethtool, ring buffer, bond, 802.3ad, LACP, xmit_hash_policy, miimon, fail_over_mac, team]
aliases: [网卡 offload 与 ethtool 读数, bond 七种模式, 链路聚合与 LACP]
---

# 11 网卡特性与链路聚合——offload、bond 与 ethtool 读数

**摘要：**

在上一篇文章中，我们沿着隧道的内外两层地址走到 MTU、MSS 与抓包观测点，看到物理口抓到的大包与错误校验和往往来自网卡卸载，而今天这篇文章就把观察点前移到那块网卡本身：它在硬件里算校验和、切分 TCP 段、合并入向小包、插入或剥离 VLAN 标签、按流哈希把报文分到不同队列，这些动作统称 offload。本文先区分硬件能力、内核意图与线上真实报文这三个对象，再逐项拆开校验和卸载、TSO、GSO、GRO、LRO、SG、VLAN offload 与 RSS，说明每一项改写了哪段字节、抓包会看到什么、关掉要付什么代价；然后回到 ethtool 的六个常用读数，把链路协商、卸载开关、计数器、驱动信息、环深与队列数讲清楚，并串起网卡队列、NAPI、软中断与中断亲和；最后辨析四个抓包误判，再进入 bond 的七种模式、LACP 协商、哈希策略、链路检测、VLAN 与 bond 的叠放顺序以及 bond 与 team 的取舍，读完后你应当能把抓包异常、吞吐瓶颈与链路切换问题分别落到正确的层次上。

## 抓包为什么会对不上：网卡在观测点之前动了手

在上一篇文章中，我为你详细讲解了 [[Linux/网络转发与虚拟网络/10 隧道与封装——tun 与 tap 到 VXLAN 的共性模型|隧道与封装的共性模型]] 如何在端点之间搬运报文，也说明了物理口抓到的是外层封装而隧道口抓到的是内层内容，而今天这篇文章要再往前追一步，看看报文离开内核、真正上线路之前，网卡究竟替你做了哪些事。

凌晨排障现场常常是这样开始的，一台机器往对象存储上传文件，业务侧报超时，运维在物理口上抓 HTTPS 流量，屏幕滚出几行看起来很不正常的内容。

```text
$ tcpdump -nn -i eth0 -vv 'tcp port 443'
14:02:11.512631 IP (tos 0x0, ttl 64, id 0, offset 0, flags [DF], proto TCP (6), length 65500)
    10.0.0.11.49152 > 10.0.0.80.443: Flags [.], cksum 0x3b21 (incorrect -> 0x8e04),
    seq 1:65461, ack 1, win 501, options [nop,nop,TS val 1 ecr 1], length 65460
```

两处看起来都不正常，TCP 长度 65500 远超链路 MTU 1500，校验和又标着 incorrect，于是有人去查 MTU、去查链路质量、去比对两端网卡，折腾一圈之后结论往往是网络没有问题。

**抓包工具没有骗人，它只是站在了硬件动手之前，把内存里的半成品当成了线路上真实经过的报文。**

这一篇要处理的问题比网卡有哪些高级功能更基本：你以为你在看报文，其实你在看报文经过某个观测点时的样子，观测点之前网卡做过什么，决定了你看到的是完整、残缺还是被加工过的包。

先看三个必须分清的对象。第一个是硬件能力，网卡固件与驱动报告自己支持哪些特性，源码里对应 `netdev->hw_features`，这一层用户改不了，`ethtool -k` 里标 `[fixed]` 的项就是它。

第二个是内核当前想让设备做什么，这一层对应 `netdev->features`，可以被 `ethtool -K` 修改，改的是内核的意图，不是硬件本身的能力。

第三个是线上真实经过的帧，它由硬件最终执行的结果决定，与你在本机抓到的字节之间隔着硬件能力与内核意图这两层，多数误判都发生在把第三层当成了第一层。

抓住校验和错就认为链路坏了，看到 64KB 的包就认为 MTU 配错了，其实前两个对象都没有问题，出问题的只是观测点选在了硬件补全字段之前。

那么，报文从应用 `write()` 到真正上线路，中间到底经过哪些环节呢？把它与抓包点的位置画在同一条时间线上，答案就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP["应用 write()"] --> TCP["TCP 组包<br/>可能生成 64KB 的 GSO 段<br/>校验和字段留占位值"]
    TCP --> V["validate_xmit_skb<br/>设备不支持才软件分段"]
    V --> Q["qdisc 排队"]
    Q --> TAP["xmit_one 中的<br/>AF_PACKET 抓包点"]
    TAP --> NIC["网卡硬件<br/>按 MSS 切段、补校验和、插 VLAN 标签"]
    NIC --> WIRE["线缆上真实的帧<br/>长度不超过 MTU"]
```

图 1 把应用的写入、TCP 组包、内核的软件分段、qdisc 排队、AF_PACKET 抓包点与网卡硬件处理串成一条线，如上图所示，抓包点位于网卡之前，凡是在它之后才被补上的字段，你在抓包里看到的都是半成品。

这里有两个内核函数名值得记住，`validate_xmit_skb()` 会在发送前按设备特性判断是否需要软件分段，`xmit_one()` 里会把报文副本交给 AF_PACKET，随后才调用网卡的 `ndo_start_xmit`，抓包点就夹在这两步之间。

所以 `tcpdump` 或 Wireshark 读到的不是网卡最终发出的帧，而是内核在这个时刻交给 AF_PACKET 的 `sk_buff` 内容，`sk_buff` 上的校验和状态、GSO 信息与 VLAN 元数据都还留在内存里，没有变成线路上的字节。

`sk_buff` 本身的结构与协议层处理在 [[Linux/网络协议栈与套接字/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机|sk_buff 与协议层实现]] 那一篇里已经拆过，这里只关心两个字段：`ip_summed` 说明校验和是否已经算完，`skb_shinfo(skb)->gso_size` 说明这个 skb 是否还要分段。

**卸载的本质是把协议栈里确定性很高的工作推迟到硬件里完成，换 CPU 更少的每包处理成本，代价是软件视角与线路视角出现一道缝。**

把确定性工作交给硬件这个动作本身没有问题，问题出在观测上，因为抓包点固定在硬件之前，你看到的字节是否完整，取决于哪些工作被推迟了以及推迟到了什么程度。

**抓包看到的是观测点上的字节，不是线路上最终经过的报文，理解这一点之后，所有看起来诡异的包长与校验和都能被还原成正常的机制。**

接下来我们按 offload 家族逐项拆开，看看每一类卸载到底改写了哪一段字节、它为什么会让抓包结果变成你眼前的样子，以及关掉它要付出什么代价。

## offload 家族：每一项改写了哪一段字节

`ethtool -K` 能开关的特性有二十多项，真正会改变抓包观感、影响排障判断并且值得记住的主要是八组：校验和、TSO、GSO、GRO、LRO、SG、VLAN offload 与 RSS/ntuple。

先看校验和卸载。TCP 与 UDP 的校验和覆盖伪头部与整个载荷，内核在发送时并不总是把它算完，而是走一条叫 `CHECKSUM_PARTIAL` 的路径。

它把头部长度与校验和字段的偏移记进 skb 的 `csum_start` 与 `csum_offset`，把伪头部与已有部分的和留在校验和字段里，等网卡在 DMA 发出之前一次性补完。

内核文档对这个约定的描述很直白：设备应当从 `csum_start` 到报文末尾计算 16 位反码和，把结果填在 `csum_start + csum_offset` 处，网卡与驱动都按同一套约定实现。

同一份文档里还有一句常被忽略的话，IP 头部的校验和从来不做卸载，永远由软件计算，因为构造 IP 头时它本来就在 CPU 缓存里，求和很便宜，而它又太短。

所以一个开启了 `tx-checksumming` 的网卡并不是把所有校验和都交给硬件，它只交 TCP、UDP、SCTP 这些传输层校验和，IPv4 头部的校验和仍然由内核填好。

抓包工具的判断逻辑很简单，按帧内字节从头重算一遍再与字段里写的值比较；对于 `CHECKSUM_PARTIAL` 的帧，字段里放的是伪头部的部分和而不是最终值，所以必然不一致。

接收方向的情况不同，线缆上的帧校验和是正确的，硬件验完只在 skb 上打一个标记，帧内字节没有被改写，所以在物理口抓入向流量校验和通常是对的。

会算错的只有一种情况，这个帧被 GRO 合并过，合并后的 skb 保留了第一段的校验和字段，而 tcpdump 拿合并后的整个载荷去重算，覆盖范围变了，结果自然不对。

接下来是 TSO 与 GSO。TCP 发送时内核并不是每凑够一个 MSS 就交给网卡一次，而是尽可能攒成一个更大的 skb，在 `skb_shinfo(skb)->gso_size` 里记下每段应当多大，然后一次交给驱动。

网卡拿到这个 skb 后按 `gso_size` 切成若干段，每段补上自己的头部、递增 IP ID、计算校验和再发出去，这就是 TCP 分段卸载（TCP Segmentation Offload，TSO）。

这个「大段」究竟能有多大有两个数字要说清，内核里描述设备 GSO 上限的 `GSO_LEGACY_MAX_SIZE` 是 65536 字节，绝大多数设备停在这里，而 `GSO_MAX_SIZE` 是 `8 * 65535`，约 512KB。

实际生效的值可以在设备详情里看到，判据是本机 `ip -d link show` 的 `gso_max_size` 字段与驱动报告的能力，不同驱动不一样，抓到的超大包通常停在 64KB 量级，就是因为这个历史上限。

抓包看到大段还有一个前提，抓包点必须在软件分段之前，发送路径在 `validate_xmit_skb` 里判断设备能不能做分段，不能就在软件里切，切完才进 `xmit_one`，而 AF_PACKET 的投递就发生在这里。

这里有一处极易被说反的地方，TCP 的大包跟 `gso` 开关关系不大，内核给 TCP socket 设置路由能力时会补上 `NETIF_F_GSO` 位，真正决定这段报文会不会被软件切开的是 `tso` 与具体分段类型开关。

也就是说，执行 `ethtool -K eth0 gso off` 之后 TCP 依然可能组出大段，抓包依然看到 64KB，要让抓包恢复成普通段，要关的是 `tso`，对 UDP 分段卸载则还要看 `tx-udp-segmentation`。

这一条在排障里很实用，有人关掉 `gso` 之后发现没有变化，就以为 offload 不是原因，其实判断错了对象，正确做法是回读 `ethtool -k` 里 `tx-tcp-segmentation` 与 `tx-udp-segmentation` 的真实状态。

GSO 是软件侧的延迟分段开关，让不支持硬件分段的设备也能享受一次组包多次发送的收益，它的代价是 CPU 要在发送路径上多做一次分段，收益是协议栈少处理几个小包。

接收方向有与 TSO 对称的机制，内核在 NAPI 轮询里收包时，把属于同一个流、序号连续、大小相近的若干段合并成一个 skb，再交给后面的协议栈处理，这就是通用接收合并（Generic Receive Offload，GRO）。

GRO 的收益与 TSO 同源，协议栈处理一个 64KB 的 skb 比处理四十多个 1500 字节的 skb 便宜得多，区别在于观测位置，GRO 发生在 NAPI 里，而 AF_PACKET 的 tap 注册在 `netif_receive_skb` 之后。

所以抓包点看到的是合并后的结果，包变长、包数变少、序号跨度变大，合并后的校验和字段只覆盖第一段，tcpdump 按整个载荷重算必然出错；设备侧还有一个上限参数 `gro_max_size`，内核给设备的默认值同样是 65536。

LRO（Large Receive Offload）是同一件事的硬件版本，在网卡里完成合并，它比 GRO 更激进，历史上因为会破坏转发场景而默认关闭，合并后的 TTL 与校验和等字段语义会变化，软转发会把合并过的包原样转出去。

新一点的网卡改用 `rx-gro-hw`（硬件 GRO），在语义上更保守，内核在特性修正环节明确规定请求了硬件 GRO 就丢弃 LRO，二者互斥，看到 `lro` 与 `rx-gro-hw` 同时承诺支持时要以实际生效的 `ethtool -k` 为准。

关掉 GRO 的收益与代价要分开看，收益是抓包所见即所得，每段独立、校验和正确；代价是协议栈要处理的包数变多，对消费本机流量的 Web 与 RPC 服务，关 GRO 会让 CPU 明显上升。

对于转发设备，GRO 的收益本来就有限，反而可能干扰转发语义，这就是为什么很多软路由与负载均衡节点在调优时会强调按角色决定 GRO 的开关，而不是一律抄一份通用配置。

卸载与虚拟化也有交互，`veth`、`tun/tap` 与 virtio-net 都会把 GSO、校验和与 VLAN 元数据带进另一端的协议栈，抓包看到的大段可能来自发送侧的 `tun`，也可能来自虚拟交换层。

在容器里抓包尤其要注意这一点，从 `veth` 或网桥抓到的帧可能仍带着 GSO 状态，而容器里的 `ethtool -k` 看到的又是另一套虚拟设备能力，两层视图不能混用。

分散聚集（scatter-gather，简称 SG）解决的是内存不连续的问题，一个要发出的帧载荷可能散落在多个页里，没有 SG 时内核得先分配一块连续内存把它们拷到一起，网卡才能发。

有了 SG，内核只需把若干「内存块加长度」的描述符交给网卡，由 DMA 引擎自己读，它改变的是数据搬运的次数，不改变帧的内容，所以抓包通常看不出差别。

但 SG 是一个底座，内核的特性修正逻辑里写得很清楚，没有 SG 就丢掉全部 TSO 特性，没有 SG 就丢掉 GSO，这也是为什么排障时单独关某个卸载经常关不干净，依赖项会连带失效。

想知道最终生效的是什么只能回读 `ethtool -k`，而不能只看自己敲了哪条命令，`dmesg` 里有时能看到丢特性的调试信息，但默认日志级别下未必打印，这一点在驱动升级之后尤其重要。

与它同族的还有一项老特性 UFO（UDP 分片卸载），它把超长 UDP 数据报的分片工作交给硬件，内核文档已经明确它被废弃，新内核不再生成 UFO 的 skb，但还能接收来自 `tun/tap` 之类的这种 skb。

VLAN 标签是二层头的一部分，理论上应该由软件在组帧时插入、在解帧时剥掉，但网卡可以代劳，接收方向解析 802.1Q 头把 VID 与 PCP 写进 skb 的 `vlan_tci` 元数据，再把 4 个字节从帧里摘掉。

发送方向在最后一步把标签插进去，对应 `ethtool -k` 里的 `rx-vlan-hw-parse` 与 `tx-vlan-hw-insert`，这两项对抓包的影响有两层，值得说细一点，因为流传的说法比实际机制要绝对。

第一层是硬件确实剥了标签，抓包点拿到的帧里 `0x8100` 那个位置已经不存在了，换成原本的内层类型字段；第二层是抓包库会把标签补回来，Linux 的 AF_PACKET 在把帧交给用户态时会附带 VLAN 元数据。

这些元数据放在 tpacket 头里的 `tp_vlan_tci` 与辅助数据 `PACKET_AUXDATA` 里，libpcap 在 `pcap-linux.c` 里会据此在帧中重新插入 4 字节标签再打印，所以新版 tcpdump 在物理口抓包经常仍然能看到 `vlan 100`。

因此正确的判据顺序是先用 `tcpdump -e` 看实际输出，确认标签在不在，再看 `ethtool -k` 的 `rx-vlan-hw-parse`，最后才考虑临时关掉 rxvlan 让标签以原始字节出现，抓包点选对往往比关卸载更省事。

标签可见性的完整链路在 [[Linux/网络转发与虚拟网络/03 VLAN——802.1Q 标签与 Linux 上的四种实现|VLAN 与 Linux 上的四种实现]] 里讲过，本篇只补 offload 这一环，物理口、VLAN 设备与网桥三个抓包点看到的标签本来就不一样。

最后是 RSS、RPS 与 RFS。接收端扩展（Receive Side Scaling，RSS）解决的是一个 CPU 收不过来的问题，网卡对每个包算一个哈希，典型是 IP 地址加端口，常用 Toeplitz 算法。

它用哈希的低位去查一张间接表（indirection table），表项里存的是队列号，同一张表把不同的流分到不同队列，每个队列有自己的中断，可以绑到不同 CPU 上。

这里有一个排障时常被忽略的推论，分到哪个队列只由哈希决定，与这条流重不重要无关，某些场景需要把特定流量固定到特定队列或 CPU，那就要用 ntuple 过滤器或更通用的 tc 与 XDP 手段。

间接表本身可以读可以改，`ethtool -x` 看当前映射，`ethtool -X` 改映射，队列数可以调，`ethtool -l` 看当前值与上限，`ethtool -L` 改；这些命令控制的是报文去哪，不改变帧的内容。

RPS（Receive Packet Steering）是软件版本的分发，把软中断处理从接收队列所在的 CPU 扩展到其他 CPU 上，配置入口是 `/sys/class/net/eth0/queues/rx-0/rps_cpus`，它不改变网卡硬件队列，只改变内核里的处理者。

RFS（Receive Flow Steering）在 RPS 的基础上按流把报文送到处理该流的应用所在 CPU，配置入口是 `/proc/sys/net/core/rps_sock_flow_entries` 与每个队列的 `rps_flow_cnt`，aRFS 则让网卡硬件直接按这些提示分发。

多队列网卡在协议栈一侧如何配合中断亲和、RPS 与 RFS，[[Linux/网络协议栈与套接字/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC|多队列与高性能网络]] 那一篇有完整叙述，这里先把 offload 家族压成一张表。

| 特性 | 硬件与内核各做了什么 | 抓包会看到什么 | 关掉的代价 |
| :--- | :--- | :--- | :--- |
| `rx` / `tx` 校验和 | `tx`：内核写入伪头部与偏移，硬件在发出前补算；`rx`：硬件验算后给 skb 打标记，IP 头校验和始终由软件算 | 发送方向字段是占位值，tcpdump 报 `incorrect`；接收方向只有合并大包会算错 | 每包多一次软件求和，小包更明显；`tx` 关掉还可能连带关掉 TSO |
| `tso` | 内核交出数十 KB 的大段并附上 `gso_size`，网卡按 MSS 切开、补头与校验和 | 抓到超过 MTU 的「TCP 包」，长度常是 64KB 量级 | 软件在 `validate_xmit_skb` 里切分，包数变成数十倍 |
| `gso` | 软件侧的延迟分段开关，让无硬件分段能力的设备也能一次组包多次发送 | 对 TCP 基本无感，TCP 的大段要靠关 `tso` 才能消失 | UDP 等协议失去大段发送能力，包数变多 |
| `gro` | 收包时在 NAPI 里把同流、序号连续、大小接近的段合并成一个 skb | 入向包变长、包数变少，合并后校验和重算必错 | 协议栈处理次数变多，本机消费型服务 CPU 上升 |
| `lro` / `rx-gro-hw` | 硬件合并入向段，`rx-gro-hw` 比 LRO 语义更保守，二者互斥 | 与 GRO 类似，但更激进 | 失去硬件合并，功能上由 GRO 兜底 |
| `sg` | 允许一个帧由多块不连续内存拼成，由 DMA 直接聚集 | 通常没有可见差异 | 许多驱动不允许关；关掉会让 TSO/GSO 一并失效 |
| `rxvlan` / `txvlan` | 接收方向硬件摘掉 802.1Q 标签写入元数据；发送方向硬件在最后插标签 | 接收方向可能看不到标签，新版 libpcap 会补回；发送方向抓到的帧没有标签 | 标签回到软件处理，部分组合下校验和与 TSO 退化 |
| `ntuple` / `rxhash` | 按五元组做流分类、按 Toeplitz 哈希把流分到不同接收队列 | 帧内容无差异，但 `-S` 每队列计数与 `/proc/interrupts` 分布变化 | 流量落到同一队列，多核并行度下降 |

读这张表要抓住第三列与第四列，第三列告诉你抓包为什么会看到异常，第四列告诉你关掉它要付什么代价，两者合起来才是「该不该关、关哪一项」的完整依据。

把所有 offload 放在一起看，可以得到一句可以直接拿去用的判断：**卸载造成的差异只存在于本机观测这一个平面上，它不改变线上的报文。**

这句话有两个必须补上的限定，其一，卸载确实可能因为驱动缺陷、固件缺陷或与隧道封装的组合问题真的把包发错、发漏，那是另一类故障，判据是换一台机器、在链路另一端抓，两边对不上才说明真有问题。

其二，卸载造成的观测差异会掩盖线索，如果你要核对的正是「校验和对不对」「VLAN 标签在不在」「这一段有没有被切」，那就必须把对应的卸载关掉再抓，否则你验证的是自己的假设，不是线上的事实。

特性之间并不是彼此独立的开关，SG、校验和、TSO、GSO、LRO 与硬件 GRO 之间存在依赖与互斥，把它们画成一张关系图更容易记住为什么「关不干净」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph DEP["特性之间的依赖与互斥"]
        SG["sg 分散聚集"] --> TSO["tso 与各协议分段<br/>缺 SG 一律丢弃"]
        CSUM["tx 校验和"] --> TSO
        SG --> GSO["gso 软件分段"]
        RXC["rx 校验和"] --> GHW["rx-gro-hw 硬件合并"]
        GHW -.->|"互斥"| LRO["lro 大接收卸载"]
    end
```

图 2 把特性之间的依赖与互斥画在一起，如上图所示，SG 是 TSO 与 GSO 的底座，TX 校验和又支撑 TSO，硬件 GRO 与 LRO 互斥，这就是为什么逐个关掉想关的项往往不奏效。

## ethtool 的读数：链路、卸载、计数与队列

`ethtool` 的参数很多，日常排障真正用的是六类：不带参数的链路协商、`-k` 卸载开关、`-S` 计数器、`-i` 驱动信息、`-g` 环深、`-l` 队列数，另外 `-m` 看光模块、`-T` 看时间戳、`-x` 看 RSS 间接表。

不带参数时它打印物理层与协商状态，读的是三处：`Link detected` 回答物理层起来了没有，`Speed` 与 `Duplex` 是协商结果而不是网卡能力上限，能力要看 `Supported link modes`，协商范围要看 `Advertised link modes`。

```text
$ ethtool eth0
Settings for eth0:
	Supported ports: [ FIBRE ]
	Supported link modes:   1000baseT/Full
	                        10000baseT/Full
	Supported pause frame use: Symmetric
	Supports auto-negotiation: Yes
	Advertised link modes:  10000baseT/Full
	Speed: 10000Mb/s
	Duplex: Full
	Auto-negotiation: on
	Link detected: yes
```

上面输出里 `Link detected: yes` 只说明物理层与对端协商成功，`Speed: 10000Mb/s` 也只说明链路速率，业务吞吐还要过 TCP 窗口、磁盘、CPU、对端处理能力这几关，反过来看到千兆就要查通告档位、线缆类别与光模块。

`Duplex: Half` 在现代交换网络里几乎必然是故障信号，半双工意味着两端协商不一致或者中间有老式集线器，后果是冲突与重传，看到这一项不要先去调 TCP 参数。

`ethtool -k` 是卸载开关表，它的名字有两套并存，外层是旧式的能力分组名，如 `tx-checksumming`、`scatter-gather`、`tcp-segmentation-offload`，内层是对应的内核特性名，如 `tx-checksum-ip-generic`、`tx-tcp-segmentation`。

分组头不是每项都出现，内核向上暴露一张特性名表，用户态按名字前缀把特性归到旧分组下，只有当一个分组对应多个内核特性时才打印分组头，再把子项缩进列出。

只对应一个特性或只有一个开关的项直接以单行名字出现，例如 `rx-checksumming`、`generic-segmentation-offload`、`generic-receive-offload`、`large-receive-offload`、`rx-vlan-stag-hw-parse`，而一个分组对应多个内核特性时才会打印分组头并缩进子项。

老版本 ethtool 的输出没有子项缩进，只按旧分组一行一项地显示，所以老截图里只有 `rx-checksumming: on`、`scatter-gather: on` 这样的行，拿它去核对新机器的分组与子项层级会对不上，原因不在配置。

`-K` 的入参三种写法都认，短名、旧分组长名与内核特性名，写短名或分组长名时改动会落到该分组下所有可改的子特性上，写内核特性名时只动那一项，碰到不可改的项工具会直接打印 `Cannot change` 加分组名。

值的三种形态要分清，`on` 表示当前生效，`off` 表示未生效，`on [fixed]` 表示这一项不可改，要么硬件不支持、要么驱动声明它从不变化；看到 `[fixed]` 就别再敲 `-K`，命令会失败或者静默无效。

**硬件能力与内核意图是两回事，`ethtool -K` 改的只是后者**，所以改完之后要回读 `ethtool -k`，把工具报告的最终生效状态当成事实。

另外分组头为 `on`、子项里却有 `off` 是正常的，`tx-checksumming: on` 下面 `tx-checksum-ipv4: off [fixed]`，说明这块卡走的是 `tx-checksum-ip-generic` 这条通用路径，不是没开校验和。

```text
$ ethtool -k eth0 | grep -E 'checksum|segmentation|receive|scatter|vlan|hashing|ntuple'
rx-checksumming: on
tx-checksumming: on
	tx-checksum-ipv4: off [fixed]
	tx-checksum-ip-generic: on
	tx-checksum-sctp: off [fixed]
scatter-gather: on
	tx-scatter-gather: on
	tx-scatter-gather-fraglist: off [fixed]
tcp-segmentation-offload: on
	tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on
rx-vlan-offload: on
	tx-vlan-offload: off [fixed]
	rx-vlan-hw-parse: on
	rx-vlan-filter: on
ntuple-filters: off
rx-vlan-stag-hw-parse: off [fixed]
```

上面这段输出里可以看到分组与子项的层级，也可以看到 `[fixed]` 标记落在哪些项上，判断依赖关系是否生效要看子项而不是只看分组头。

`ethtool -S` 读的是网卡与驱动侧的计数器，手册里有一句话，厂商私有计数器命名之间几乎没有共性，把它当使用说明读就对了，不同驱动的私有计数器名字不统一，能对照的只有标准统计。

标准部分用 `ip -s -s link` 看更稳，它直接摊开 rtnl 标准计数字段，并且两级 `-s` 才会展开错误细分，`ethtool -S` 里则以 `rx_errors`、`tx_errors`、`_crc`、`_frame`、`_length`、`rx_missed_errors`、`rx_queue_*_drops` 这类名字为主。

```text
$ ip -s -s link show eth0
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT
    RX:  bytes packets errors dropped  missed   mcast
    918273645  712034      0       0       0       0
    RX errors:  length   crc   frame    fifo  overrun
                      0     0       0       0        0
    TX:  bytes packets errors dropped carrier collsns
    182736455  612034      0       0       0       0
```

最后那列表头在 iproute2 里确实拼成了 `collsns`，不是本文写错，认这一列按冲突计数读即可；错误细分的五行分别指向不同层，`crc` 是帧校验失败指向物理层，`frame` 是对齐错误同样偏物理层。

`length` 是帧长不合法，常与 MTU、巨帧配置不匹配相关；`fifo` 与 `overrun` 是接收侧缓冲溢出，属于主机侧来不及收；`missed` 是网卡因缺少缓冲区丢掉的包，`dropped` 是内核在协议栈或队列层丢掉的包，两者不是一回事。

`rx_nohandler` 这一项的含义更窄，帧被精确投递到某个设备却没有任何上层协议处理函数接手，它出现时先怀疑设备叠放关系（VLAN、macvlan、隧道）配错了，而不是链路质量。

`ethtool -S` 里驱动私有的那部分值得盯几类：以 `rx_errors`、`tx_errors` 开头的聚合项，以 `_crc`、`_frame`、`_length` 结尾的物理层细分，`rx_missed_errors`、`rx_fifo_errors` 这类主机侧丢包，以及 `rx_queue_*_drops` 这样的单队列计数。

判据是看增长速率而不是绝对值，一块跑了一个月的网卡有几百个 CRC 错误可能是历史遗留，一分钟涨几百个就是正在劣化，把累计值当瞬时故障是读计数器最常见的错误。

NAPI 的预算参数也会影响丢包位置，`net.core.netdev_budget` 默认 300、`netdev_budget_usecs` 默认 2000，单次软中断预算用完就把剩余处理交给 `ksoftirqd`，预算太小会表现为软中断延迟与丢包。

如果 `ethtool -S` 显示 `rx_queue_*_drops` 只集中在某一个队列，通常要查 RSS 间接表是否偏斜、该队列的中断是否绑到同一颗 CPU，或 CPU 是否被 `ksoftirqd` 与业务线程抢占。

中断亲和的配置在 `/proc/irq/<irq>/smp_affinity` 与 `smp_affinity_list` 里，`irqbalance` 会动态调整，手工绑核前要确认它是否在运行，否则两套策略会互相覆盖。

`ethtool -g` 的环深与 `ethtool -l` 的队列数会共同占用内核内存，队列数乘环深就是描述符总量，在大量小队列的配置里这笔内存与中断开销并不小。

`ethtool -i` 打印驱动名、驱动版本、固件版本与总线位置，排障价值在于建立基线，升级驱动或固件前后各跑一次把输出存下来，出问题才知道拿什么回退，`bus-info` 在有多块同型号网卡时也能帮你确认哪块对应哪个 PCI 槽位。

`ethtool -g` 看收发环有多深，输出分两段，`Pre-set maximums` 是硬件与驱动允许的上限，`Current hardware settings` 是当前值，RX 环调大让报文在环里排队更久、接收侧观察到的延迟上升，调小则突发流量时环满直接丢包。

TX 环调大意味着排队更久、尾延迟变大，对端窗口小或链路慢时尤其明显；调小则在发送侧突发时出现 `NETDEV_TX_BUSY` 或队列停等，吞吐上不去，环深从来不是越大越好。

判断环够不够不看绝对值，看丢包是否随流量上升，一个可复现的判据是把接收环从当前值调大一倍再压测，如果 `rx_missed_errors` 明显下降说明原来卡在环深，如果几乎不变瓶颈在别处。

环深的另一个视角是带宽时延积，万兆链路、几十毫秒的 RTT，在途数据量是 MB 量级，接收环只要几百个描述符，遇到对端一次突发就只能丢，这也是长肥管道上调环深最见效的原因。

`-l` 与 `-L` 看通道与队列数，通道参数分 RX、TX、Other、Combined 四类，绝大多数现代网卡用 `Combined`，一个队列同时收发，配多少合适，判据是与处理这些中断的 CPU 数匹配。

一个队列对应一个中断，中断绑到一个 CPU，队列数超过可用核数不会带来额外并行度，只会让中断分布更碎，要确认实际分布就看 `/proc/interrupts` 里每个队列的中断计数是否均匀，以及 `ethtool -x` 的间接表是否把队列均匀铺开。

RSS 的哈希是固定的，如果间接表配得偏，某些队列就是会热，这跟网卡好坏无关；`ethtool -x` 能打印间接表，`ethtool -X` 可以把它设成均匀分布，`ntuple` 规则则用 `ethtool -N` 配置把特定流固定到特定队列。

队列、中断与 NAPI 的关系可以画成一条数据流，网卡按 RSS 哈希把帧放进队列，队列触发中断，NAPI 轮询收包，软中断在 CPU 上处理，RPS 与 RFS 再把处理分到其他核或应用所在的核。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    N["网卡收包"] --> R{"RSS 哈希与间接表"}
    R --> Q0["队列 0"] --> I0["中断向量 0"] --> C0["CPU 0<br/>NAPI 与软中断"]
    R --> Q1["队列 1"] --> I1["中断向量 1"] --> C1["CPU 1<br/>NAPI 与软中断"]
    C0 --> APP0["本机协议栈或应用"]
    C1 --> APP1["本机协议栈或应用"]
    C0 -.->|"RPS 跨核分发"| C1
    C1 -.->|"RFS 按流定向"| APP0
```

图 3 把网卡队列、中断、NAPI 与 CPU 的关系画了出来，如上图所示，RSS 决定报文进哪个队列，中断决定哪个 CPU 被唤醒，RPS 与 RFS 决定后续处理在哪个 CPU 上发生，三者不在同一个层次上。

`-m` 读光模块的 EEPROM，能给出厂商、型号、温度、电压、收发光功率与告警阈值，它在排障里的位置是区分链路质量问题的责任方，`rx_crc_errors` 持续增长而收光功率贴近下限或温度超阈值时问题在模块或光纤。

`-T` 打印时间戳能力，支持硬件收、硬件发、软件收、软件发哪几种以及 PTP 硬件时钟编号，做精度敏感的排障时先看这一屏，能避免在根本不支持硬件时间戳的网卡上反复调 PTP 配置。

这些工具的边界也要说清楚，`ethtool` 看到的是设备与驱动报告的状态，不是所有层的问题都能在它这里找到答案，协议栈丢包要去 `ip -s link` 与 qdisc，连接问题要去 `ss` 与 conntrack。

链路层的故障不需要一上来就抓包，`Link detected: no` 表示物理层没起来，`Advertised link modes` 与线缆、模块不匹配会导致速率协商到低档，`-S` 里的错误计数在涨则要按 `crc`、`length`、`fifo`、`missed` 逐项归因。

三个信号之外还有一个排查顺序，先看 `ethtool` 的物理状态，再看 `ip link` 的 `LOWER_UP` 与 `dmesg` 的链路报错，最后才看 `ethtool -S` 的错误细分，顺序错了很容易在协议栈里找一个不存在的问题。

关于出口排队、qdisc 与设备队列之间的衔接，qdisc 与带宽控制那一篇讲得更完整，这里只强调 `ethtool` 的环深与队列数属于设备侧，和内核 qdisc 的队列不是同一个东西。

## 四个抓包误判：把观测点与线上分开

把前面几节的机制收拢，生产上最常撞见的抓包异常有四类：校验和错误、抓到超过 MTU 的大包、看不到 VLAN 标签、`ss` 说有重传但抓包找不到，它们有共同点，都是观测点与线上事实错位。

第一类是 tcpdump 报 checksum incorrect，现象是本机发出的 TCP 与 UDP 包几乎全部标红，提示校验和错误，而业务并没有因此失败。

机制就是发送方向的抓包点在硬件补算之前，字段里是 `CHECKSUM_PARTIAL` 留下的部分和，tcpdump 按帧内字节重算必然对不上，验证分三步，先看方向，只有出向错入向正常基本就是这个原因。

再关掉校验和卸载重抓，`ethtool -K eth0 tx off` 后重新抓一小段，如果校验和全部正确机制确认，最后回读 `ethtool -k eth0`，确认 `tx-checksum-*` 确实已经关了，因为依赖关系可能让命令部分失效。

该不该关要看排障目标，只在排障期间临时关、抓完立刻恢复，生产上常关的代价是每包多一次软件求和、小包密集时 CPU 明显上升，而且 `tx` 关掉会连带关掉 TSO，抓出来的包会从 64KB 变回普通段，两条线索一起消失。

第二类是抓到超过 MTU 的 TCP 包，`tcpdump` 打印 `length 65500` 之类的行，`ip link` 的 MTU 明明是 1500，机制是 TSO 让内核把待切分的大段直接交给抓包点，网卡在之后才切，也可能来自接收方向的 GRO 合并。

验证同样先看方向，出向的大包是 TSO，`ethtool -K eth0 tso off` 之后重新抓包，包长应回到 MSS 附近；入向的大包是 GRO 或硬件合并，`ethtool -K eth0 gro off` 之后观察，如果长度回落到 MTU 以内但与真实段数仍对不上，再看 `lro` 与 `rx-gro-hw`。

注意别只关 `gso`，TCP 的大段不依赖它，如果排障目标就是数清线上到底发了多少包、每包多大，必须关掉对应的分段与合并；如果只是看应用层交互，可以不关，但要在心里把包长折回 MSS 再理解。

还有一个常见场景是抓包点选在 `any` 设备上，`tcpdump -i any` 会看到所有接口的报文副本，同一流量可能同时出现在物理口、网桥与 veth 上，包数翻倍而线上只发了一份。

如果只想知道线上真实发了多少包，最好在离网卡最近的物理口抓，并关掉会导致合并或分段的卸载；如果想看协议栈视角，再换到网桥或容器接口上对比。

**关掉 `gso` 不一定能让 TCP 大包消失，真正要关的是 `tso`**，而 UDP 的大段还要看 `tx-udp-segmentation` 这一项。

第三类是抓不到 VLAN 标签，现象是 `tcpdump -e` 输出里没有 `802.1Q`，但 `bridge vlan show` 与交换机配置都表明这个口是 trunk，机制可能是接收方向硬件剥了标签，也可能是抓包点已经在 vlan 设备或网桥上，标签在那层被消费。

新版 libpcap 会把硬件剥掉的标签补回，所以「关掉 rxvlan 才能看到标签」这条老经验未必还成立，验证时先在物理口用 `-e` 抓看有没有 `vlan` 段，再把抓包点换到 vlan 设备上对比。

如果物理口有、vlan 设备没有，说明标签边界就在那里，最后看 `ethtool -k eth0` 里 `rx-vlan-hw-parse` 与 `tx-vlan-hw-insert` 的状态，需要核对线上原始字节时临时关 `rxvlan`，抓包点选对往往比关卸载更省事。

第四类是 `ss` 显示有重传，抓包看不到重传，现象是 `ss -ti` 的输出里有 `retrans:3/7`，但同时间段的抓包里找不到任何重传段，这里有三个原因叠在一起，核心是计数口径不同。

`ss` 读的是发送端内核的 TCP 统计，`tcpi_retrans` 与累计值记录的是内核决定重传了几次，不等于链路上出现了几个重复段；抓包点如果选在接收端，看到的只是又收到一段数据，看不出这是重传。

如果抓包过滤按端口或长度写得过窄，重传段会被过滤掉，再加上 GRO 把入向多个段合并成一个，包数本来就和内核计数对不上，所以这类问题的核对方法是在发送端抓、按序列号比对而不是按包数比对。

Wireshark 的 `tcp.analysis.retransmission` 过滤器就是按序列号与载荷长度判断重传的，核对时同时关掉 GRO 再抓一次，看包数是否恢复到能对上的量级，这一步与「看应用层交互」是两种抓法，不能混用。

把四类现象压成一张判决图，遇到抓包异常时可以按方向、字段与卸载状态逐层往下问，而不是一上来就怀疑链路质量或者 MTU 配置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["抓包出现异常"] --> B{"异常类型"}
    B -->|"校验和 incorrect"| C{"是否出向为主"}
    C -->|"是"| C1["查 tx 校验和与 CHECKSUM_PARTIAL"]
    C -->|"否"| C2["查 GRO 合并与 rx 校验和"]
    B -->|"包长超过 MTU"| D{"出向还是入向"}
    D -->|"出向"| D1["关 tso 后重抓回读"]
    D -->|"入向"| D2["关 gro 后重抓，再看 lro"]
    B -->|"看不到 VLAN"| E{"抓包点在哪一层"}
    E -->|"物理口"| E1["查 rx-vlan-hw-parse 与 libpcap 补标签"]
    E -->|"vlan 或网桥"| E2["标签已被上层消费"]
    B -->|"ss 有重传但抓不到"| F["在发送端按序列号比对<br/>核对时关 GRO"]
```

图 4 把四个误判的验证路径画在一起，如上图所示，先看方向与字段，再查卸载状态，最后回读配置确认，绝大多数「网络坏了」的结论都会停在前两步之前。

这里还要补一个与计数器有关的误判，`ethtool -S` 显示 `rx_missed_errors` 增长时有人直接归因于物理链路丢包，其实它更常指向主机侧接收环满或中断来不及处理，物理层丢包通常先在 `crc` 与 `frame` 上留下痕迹。

反过来，`ip -s link` 里的 `dropped` 增长也不一定是网卡丢的，qdisc、socket 缓冲与 netfilter 都可能丢包，要结合 `ethtool -S` 的单队列计数与 `/proc/net/softnet_stat` 一起判断。

还有一种误判是看到 tcpdump 里有大量重传就断定链路质量差，其实接收端 GRO、发送端 TSO 与抓包点位置都会影响你看到的包数，`ss` 的统计与抓包的包数本来就不是同一个口径。

排查这类问题有一个通用原则，**先确定观测点在协议栈的哪个位置，再确认这个位置之前有哪些卸载会改写字节，最后才去解释你看到的异常。**

关于抓包点、过滤表达式与抓不到包的更多含义，[[Linux/网络转发与虚拟网络/13 抓包与故障定位——抓不到包说明什么|抓包与故障定位]] 那一篇有系统性讲解，本篇的重点始终是网卡卸载如何改变这个观测点。

## bond 与 LACP：七种模式和它们的边界

链路聚合解决的是把多条物理链路绑成一个逻辑设备的问题，Linux 的 bond 就是一个虚拟网络设备，它把若干物理设备收为自己的从设备，自己作为一个 netdev 参与路由、网桥与地址配置，netdev 的通用读法可以回看 [[Linux/网络转发与虚拟网络/01 网络设备全景——netdev 抽象与你会遇到的设备类型|网络设备全景]]。

发送时它从成员里挑一个或全部把帧交出去，接收时帧从哪个成员进来就由那个成员收下，这句话里藏着链路聚合最容易误解的一点：发送策略由本机决定，接收路径由对端决定。

本机可以把不同的流哈希到不同成员上，但对端回程的包走哪条链路取决于对端交换机的聚合哈希，本机无法控制，所以聚合是否对称、是否真的用满了所有链路，是两端配置共同决定的，单看本机 `bonding` 目录看不出来。

Linux bonding 提供七种模式，编号与名字在 `ip link`、sysfs 与文档里是统一的，先把行为、交换机配合与单流能否跨成员放在一张表里，再逐个展开边界。

| 编号 | 模式 | 行为 | 是否需要交换机配合 | 单流能否跨成员 |
| :--- | :--- | :--- | :--- | :--- |
| 0 | `balance-rr` | 逐包轮转，从第一个可用成员发到最后一个 | 通常需要端口分组 | 会跨，但乱序严重 |
| 1 | `active-backup` | 只有一个成员活动，活动成员失败才切换 | 完全不需要 | 不跨，同一时刻只有一条链路可用 |
| 2 | `balance-xor` | 按哈希选成员，默认是源 MAC 异或目的 MAC 再异或类型 | 通常需要端口分组 | 不跨，同一流哈希固定 |
| 3 | `broadcast` | 每个帧在所有成员上各发一份 | 通常需要端口分组 | 全跨，但那是冗余不是聚合 |
| 4 | `802.3ad` | 动态链路聚合，用 LACP 与对端协商出聚合组 | 必须，交换机侧配成 LACP 聚合组 | 不跨，按哈希选成员 |
| 5 | `balance-tlb` | 出向按各成员当前负载分配，入向只走当前成员 | 不需要 | 不跨 |
| 6 | `balance-alb` | 在 tlb 基础上加入向负载均衡，靠 ARP 协商分配 | 不需要 | 不跨 |

读表先看「是否需要交换机配合」这一列，内核文档把话说得很直接，`active-backup`、`balance-tlb`、`balance-alb` 不需要交换机做任何特定配置，`802.3ad` 要求交换机把相应端口配置成 LACP 聚合组，`balance-rr`、`balance-xor`、`broadcast` 通常要求把端口分组。

为什么这三种只到「通常需要」、说不上「必须」？因为它们在协议上没有协商过程，本机单方面认为自己在做聚合，交换机却把两个口当成两条独立链路。

后果是交换机在两个口之间学到同一个 MAC，产生 MAC 漂移告警，回程流量只走其中一条，甚至触发端口保护，所以它们能用，但需要人工在两端对齐配置，这种配置漂移是排障时最难查的一类。

**`active-backup` 最常用的原因是零交换机依赖，代价是带宽只用一条链路**，这句话可以当作所有冗余方案选型时的起点。

这直接决定了三种现实选择，能改交换机且要带宽与标准互通选 `802.3ad`，不能动交换机只要冗余选 `active-backup`，既不能动交换机又想要一些带宽分摊只能在 `balance-tlb` 与 `balance-alb` 之间选，并接受它们的副作用。

**没有任何一种 bond 模式能提高单条流的带宽，聚合的正确期待是总吞吐随流数增长、单流不超过单成员链路速率、故障时业务不中断。**

七个模式里能改变单条 TCP 流走哪条链路的只有 `balance-rr` 与 `broadcast`，而这两个都不可用于提升单流吞吐，`balance-rr` 逐包轮转，同一连接的不同段从不同物理链路发出，到达时间不一致，接收端看到乱序。

TCP 会把乱序当拥塞信号，重传与降窗一起发生，实测吞吐往往比单链路更差；`broadcast` 是重复发送，同一个帧发两遍，收端只认其中一份，多余的那份既浪费带宽也可能造成重复，它的用途是极端冗余而不是性能。

其余模式全部按流选成员，内核文档在 `layer3+4` 哈希的说明里写得很清楚，这个策略让去往同一对端的流量分散到多个成员，但单个连接不会跨成员，`layer2` 与 `layer2+3` 同理，它们连「同一对端」都固定在一个成员上。

所以要把单流做快，办法不在链路层，而在多队列、在协议栈参数、在应用侧拆流，这几件事分别属于多队列网卡与协议栈调优的范畴，bond 只负责把多条链路合成一个逻辑口。

`active-backup` 为什么最常用？一是它完全不需要交换机配合，两端各自配置即可上线；二是行为可预测，任何时刻只有一条链路在转发，不会出现乱序、不会出现哈希不均；三是故障切换路径短。

它的代价也明确，备用链路平时闲置，带宽只用一条，所以它适合「要冗余不要带宽」的场景，比如管理网、带外链路、跨机柜上联，选它之前要先接受带宽只有单成员这一条。

切换时间由几个参数决定，链路检测间隔是 `miimon`（毫秒），检测到失效后还要等 `downdelay` 才真正标记为 down，因此从断链到切换的大致量级是 `miimon` 加 `downdelay`，在 `miimon=100`、`downdelay=0` 的常见配置下是百毫秒级。

`updelay` 管的是反方向，成员恢复后要稳定多久才允许它变成活动成员，用来防止链路抖动导致来回切换；`primary` 指定优先使用的成员，`primary_reselect` 取值 `always`、`better`、`failure`，决定主成员恢复后是否切回去。

这里有一个必须点明的配置陷阱，`miimon` 作为模块参数的默认值是 0，也就是默认不做 MII 监控，内核对使用 `802.3ad`、`balance-tlb`、`balance-alb` 的模式会在 `miimon` 为 0 时强制把它设成 100 毫秒，但对 `active-backup` 不会。

也就是说，一个只写了 `mode=active-backup`、没写 `miimon` 的 bond，链路断开时可能根本不会切换，判断方法很直接，读 `/proc/net/bonding/bond0`，看 `MII Polling Interval (ms)` 是不是 0。

bond 的链路检测只有两套机制，MII 监控与 ARP 监控，参数不多，但不在同一时刻启用，MII 看本地网卡的载波状态，通过 `netif_carrier`、MII 寄存器或 ethtool 查询获得，盲区是看不到「链路通但对端不回包」的故障。

ARP 监控周期性向指定对端发 ARP 请求，按回应判断链路是否真的能通，需要目标地址真实可达，`arp_ip_target` 最多 16 个，`arp_missed_max` 默认 2，表示连续几次探测失败才判定成员失效。

两者不能同时启用，内核的初始化逻辑在处理 `miimon` 与 `arp_interval` 同时非零时会给出告警并让 ARP 监控失效，配置时不要指望双保险；另外 `802.3ad`、`balance-tlb`、`balance-alb` 不支持 ARP 监控，切到这些模式时不要以为写了就生效。

检测方式的选择判据是你要防哪种故障，物理链路断开、光模块失锁这类故障 MII 监控足够且开销最低，交换机端口挂死、VLAN 配置错位、对端主机宕机这类「本地载波还在但流量不通」的故障只有 ARP 监控能发现。

ARP 监控的代价有两处，一是会持续产生 ARP 广播，二是在 `balance-rr`、`balance-xor` 这类 EtherChannel 兼容模式里，如果交换机按 XOR 把回应固定送到一个成员，其他成员可能被误判为失效，内核文档对这一点有明确提醒。

`xmit_hash_policy` 决定流怎么分布，只在 `balance-xor`、`802.3ad` 与 `balance-tlb` 里有意义，取值有 `layer2`、`layer2+3`、`layer3+4`、`encap2+3`、`encap3+4`、`vlan+srcmac`。

`layer2` 只用源 MAC、目的 MAC 与以太类型做异或再取模，它的性质是去往同一对端的所有流量落在同一成员，在典型的三层网络里这意味着所有跨网段流量都经过同一个网关 MAC，于是全部压在一个成员上，聚合形同虚设。

`layer2+3` 把 IP 地址也掺进哈希，缓解了网关单点的问题，但同一对主机之间的多条连接仍然固定在同一成员；`layer3+4` 再加上端口，同一对主机之间的不同连接可以分散到不同成员，这是把聚合用满的常用选择。

代价是内核文档明确指出它不完全符合 802.3ad 对乱序的要求，一条同时包含分片与非分片报文的连接可能被分到两个成员上产生乱序，多数 TCP 流量不满足这个条件，但隧道与分片场景要留意。

`encap2+3` 与 `encap3+4` 是给隧道场景准备的，它们用流解析器取头部字段，可能取到内层头部，于是按内层流分布而不是所有隧道流量挤在外层同一个五元组上，封装报文的细节在 [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|Overlay 网络]] 里。

`vlan+srcmac` 则把 VLAN ID 与源 MAC 纳入哈希，适合源地址少、VLAN 区分明显的场景，选哪一个策略要先看流量模型，再去网关、隧道与分片条件下验证，不要只看配置项名字。

`802.3ad` 是动态链路聚合，用 LACP 与对端协商出聚合组，`lacp_rate` 取 `slow` 与 `fast`，分别对应让对端每 30 秒、每 1 秒发一次 LACPDU，`ad_select` 决定聚合组的选择策略，常见取值是 `stable`、`bandwidth`、`count`。

LACPDU 是慢协议帧，按标准不带 VLAN 标签，所以 VLAN 设备与 bond 的叠放顺序有硬约束：应当把 VLAN 建在 bond 之上，如 `bond0.100`，让标签由 bond 或其成员网卡插入，LACPDU 走 bond 本层不带标签。

反过来把 `eth0.100` 与 `eth1.100` 再组 bond，标签由 VLAN 设备插入，bond 处理的是已带标签的帧，LACPDU 也会带上 VLAN 标签，多数交换机会忽略或丢弃这种帧，聚合协商不起来。

内核文档还记着两个容易踩的细节，bond 必须至少有一个成员之后才能在上面建 VLAN，bond 设备在第一个成员加入之前的硬件地址是全零，此时建的 VLAN 设备会继承这个全零地址。

如果所有成员都被移走再重新加入，bond 会从新的第一个成员取硬件地址，而上面已有的 VLAN 设备可能还留着旧地址，此时要么删掉 VLAN 设备重建，要么把 bond 的硬件地址改成与之一致。

bond 默认取第一个加入的成员的 MAC 作为自己的地址，并把这个地址写到所有成员上，这叫 `fail_over_mac=none`，从交换机看同一个 MAC 出现在多条链路中的一条上，切换时 MAC 从旧口搬到新口。

搬运的触发靠发送免费 ARP，bond 驱动在切换后会在新成员上发若干免费 ARP，交换机收到源 MAC 后更新 FDB，`num_grat_arp` 默认只发 1 个，间隔由 `peer_notif_delay` 控制。

问题就出在这一步，如果这些免费 ARP 丢了，或者被上游的端口安全、ARP 防护、风暴抑制拦下，交换机的 FDB 仍然指向旧端口，入向流量继续被送到已经失效的口上，形成黑洞，直到 FDB 老化或以新口流量触发重学。

交换机厂商常见默认老化值在 300 秒量级，所以「切换成功但业务短暂不通」的机制不是切换慢，而是 FDB 没更新，`fail_over_mac` 的 `active` 与 `follow` 就是为不同上游策略准备的替代方案。

`active` 让 bond 的 MAC 始终等于当前活动成员的 MAC，成员自己的 MAC 不改，切换时 bond 的 MAC 变了，必须靠免费 ARP 更新所有对端与交换机的认知，好处是避免同一 MAC 出现在两个口。

`follow` 让 bond 保持首个成员的 MAC，但只在切换发生时把该 MAC 写到新成员上，适合多端口设备不能同时被编程为同一 MAC 的场景，选哪个取值取决于上游交换机是否配置了端口安全与 MAC 漂移检测。

如果交换机配了端口安全、按端口绑定 MAC 或有 MAC 漂移检测触发保护，默认的 `none` 会因为同一 MAC 在两个口出现触发违规，此时应改成 `active`，让每个口保留自己的地址，代价是每次切换都要靠免费 ARP 通知，`num_grat_arp` 要调大。

bond 的配置还受 `fail_over_mac` 与交换机端口安全的联合约束，如果上游交换机不知道你在做聚合，最常见的现象就是切换时出现 MAC 漂移告警，回程流量被送往旧口。

冗余与带宽聚合是两件事，`active-backup` 与 `broadcast` 提供的是冗余，`802.3ad`、`balance-xor`、`balance-tlb`、`balance-alb` 提供的是多流带宽分摊，选型前先明确业务要的是故障时不中断还是多连接时更快。

bond 与 VLAN 的顺序也影响故障切换时的 FDB 学习，VLAN 建在 bond 之上时 LACPDU 不带标签，交换机看到的聚合协商与数据帧同属一条逻辑链路，排查时不要只看 `bond0.100` 而忘了看物理成员口。

`fail_over_mac` 的三个取值在 `ip link` 与 sysfs 里都能设，配置命令并不复杂，把 bond 建起来、加成员、开 VLAN、再看 `/proc/net/bonding` 的状态，是现场最常用的四步。

```bash
# 建 bond 并设参数，mode 可用名字或编号
ip link add bond0 type bond mode 802.3ad miimon 100 xmit_hash_policy layer3+4 lacp_rate fast
ip link set eth0 master bond0
ip link set eth1 master bond0
ip link set bond0 up
ip link add link bond0 name bond0.100 type vlan id 100

$ cat /proc/net/bonding/bond0
Ethernet Channel Bonding Driver: v6.8.0
Bonding Mode: IEEE 802.3ad Dynamic link aggregation
Transmit Hash Policy: layer3+4 (1)
MII Status: up
MII Polling Interval (ms): 100
802.3ad info
LACP rate: fast
Aggregator selection policy (ad_select): stable
Slave Interface: eth0
MII Status: up
Aggregator ID: 1
```

上面这组命令里 `mode 802.3ad`、`miimon 100`、`xmit_hash_policy layer3+4`、`lacp_rate fast` 是最常见的组合，读状态时重点看 `Bonding Mode`、`MII Polling Interval`、`Transmit Hash Policy`、`MII Status`、`Link Failure Count` 与 `Aggregator ID`。

`Aggregator ID` 相同说明这些成员被认为属于同一个聚合组，`LACP rate` 与 `ad_select` 影响聚合组的选择与故障切换行为，`Slave queue ID` 是成员占用的发送队列，多队列场景下要留意两个成员是否抢同一个队列。

bond 与 team 解决的问题高度重叠，实现路线却相反，bond 是纯内核实现，配置与状态都在内核里，用户态工具只是往 sysfs 或 netlink 写参数；team 由一个小内核模块加一个用户态守护进程 `teamd` 组成，策略逻辑跑在用户态。

team 的好处是策略可扩展，抓包、日志、自定义检测都能在用户态做，配置结构也更整齐；代价是数据面的转发决策要跨用户态与内核的边界，配置生效依赖守护进程活着，排障时要多看一层 `teamd` 还在不在。

现实中的判据已经被发行版给出了答案，Red Hat 在 RHEL 9 的发行说明里把网络 team 标记为弃用，说明 `teamd` 服务与 `libteam` 库将在下个大版本移除，建议改用 bond；到 RHEL 10 的移除清单里，这两者已经不在系统里了。

其余发行版也普遍把 bond 当作事实标准，NetworkManager、systemd-networkd 与各种网络角色都优先支持 bond，team 仍然存在，但它是历史选项，新部署没有理由选它。

bond 与网桥的叠放也要讲清楚，bond 可以作为网桥的端口，常见的形态是 `br0` 下挂 `bond0`，`bond0` 再下挂两块物理网卡，虚拟机或容器通过桥接入，物理链路做冗余。

当 bond 作为桥端口时，桥的 FDB 学习的是 bond 的 MAC，而 bond 内部换成员不影响桥看到的东西，链路故障切换在桥这一层是透明的，`bridge fdb show` 里不会体现出来，要确认切换发生过得看 `/proc/net/bonding/` 的 `Link Failure Count` 或 `ethtool -S` 的成员计数。

把选模式的判据画成一张决策树，先问交换机能不能配 LACP，再问要带宽还是只要冗余，最后问能否接受 ARP 协商与 MAC 改写，答案会落到某个具体模式上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    S["要选 bond 模式"] --> Q1{"交换机侧能配 LACP 吗"}
    Q1 -->|"能"| M4["802.3ad<br/>标准、按流分摊、可互通"]
    Q1 -->|"不能"| Q2{"需要带宽还是只要冗余"}
    Q2 -->|"只要冗余"| M1["active-backup<br/>行为最可预测"]
    Q2 -->|"想要带宽"| Q3{"能接受 ARP 协商与 MAC 改写吗"}
    Q3 -->|"能"| M6["balance-alb<br/>出向与入向都尝试分摊"]
    Q3 -->|"不能"| M5["balance-tlb<br/>只分摊出向"]
    M4 --> H["配 xmit_hash_policy<br/>三层以上环境用 layer3+4"]
```

图 5 把七种模式的选择路径收拢成四个问题，如上图所示，能配 LACP 时 `802.3ad` 是标准答案，不能配时按冗余与带宽需求在 `active-backup`、`balance-tlb`、`balance-alb` 之间选，选完再定 `xmit_hash_policy`。

最后回到链路层的三个信号，`Link detected: no` 说明物理层没起来，`Advertised link modes` 与线缆、模块不匹配会导致速率协商到低档，`-S` 里的错误计数在涨则要按 `crc`、`length`、`fifo`、`missed` 逐项归因，这些判据与 bond 的配置检查要分两套做。

## 总结

在今天这篇文章中，我为你详细讲解了网卡 offload 的家族、ethtool 的读数体系以及 bond 与 LACP 的七种模式与边界。

我们先把硬件能力、内核意图与线上真实报文这三个对象分开，沿着发送路径与 AF_PACKET 抓包点解释了为什么抓包看到的是半成品，再逐项拆开校验和卸载、TSO、GSO、GRO、LRO、SG、VLAN offload 与 RSS，说明每一项改了哪段字节、抓包会看到什么、关掉要付什么代价。

接着回到 `ethtool` 的六个常用读数，把链路协商、卸载开关表、标准计数器与驱动私有计数器、环深、队列数与中断亲和串起来，指出读数的关键字不是绝对值而是增长速率与层次对应关系。

然后我们用四个抓包误判把观测点与线上事实分开，最后进入 bond 的七种模式、LACP 协商、哈希策略、MII 与 ARP 检测、免费 ARP 与 FDB 更新以及 VLAN 与 bond 的叠放顺序，给出按交换机配合能力与业务目标选模式的判据。

**网卡卸载改变的是你观察报文的位置，bond 改变的是你把报文交给哪条链路，两者都不改变报文本身的语义，却决定了你能否解释眼前的现象。**

在下一篇文章中，我们会沿着报文离开设备之后的路径继续往下走，进入 [[Linux/网络转发与虚拟网络/12 qdisc 与带宽控制——报文在出口排队的三种结构|qdisc 与带宽控制]]，看看出口队列如何决定报文的延迟、突发与丢弃。

## 参考资料

1. Linux Kernel Documentation, *Linux Ethernet Bonding Driver HOWTO*（七种模式、`xmit_hash_policy`、`fail_over_mac`、VLAN 与硬件地址注意事项）: https://docs.kernel.org/networking/bonding.html
2. Linux Kernel Documentation, *Team*（team 设备与用户态 `teamd` 的关系）: https://docs.kernel.org/networking/team.html
3. Linux Kernel Documentation, *Segmentation Offloads*（TSO、GSO、GRO、UFO 废弃状态与 GSO 类型）: https://docs.kernel.org/networking/segmentation-offloads.html
4. Linux Kernel Documentation, *Checksum Offloads*（`CHECKSUM_PARTIAL` 约定与 IP 头校验和始终由软件计算）: https://docs.kernel.org/networking/checksum-offloads.html
5. Linux Kernel Documentation, *Scaling in the Linux Networking Stack*（RSS、间接表、Toeplitz 哈希、RPS、RFS 与 ntuple）: https://docs.kernel.org/networking/scaling.html
6. Linux Kernel Documentation, *Netdev features and how to get out from it alive*（特性修正与依赖关系）: https://docs.kernel.org/networking/netdev-features.html
7. `ethtool(8)` 手册页（`-k`/`-K`、`-S`、`-g`/`-G`、`-l`/`-L`、`-m`、`-T`、`-x`/`-X` 与 `-N`）: https://man7.org/linux/man-pages/man8/ethtool.8.html
8. Linux 内核源码 `include/linux/netdevice.h`、`net/core/dev.c` 与 libpcap 源码 `pcap-linux.c`（GSO 上限、特性依赖、`validate_xmit_skb`、`xmit_one` 与 VLAN 元数据补标签）: https://github.com/torvalds/linux
