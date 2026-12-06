---
title: "网卡特性与链路聚合——offload、bond 与 ethtool 读数"
date: 2026-12-02
tags: [Linux, 网络, 故障排查, 运维]
keywords: [offload, TSO, GSO, GRO, LRO, 校验和卸载, VLAN offload, scatter-gather, RSS, ntuple, ethtool, ring buffer, bond, 802.3ad, LACP, xmit_hash_policy, miimon, fail_over_mac, team]
aliases: ["网卡 offload", "bond 七种模式", "ethtool 读数", "网卡卸载与链路聚合"]
---

# 11 网卡特性与链路聚合——offload、bond 与 ethtool 读数

**摘要：**

网卡不是一根只会搬字节的管子。它在硬件里算校验和、切分 TCP 段、合并入向小包、插入或剥掉 VLAN 标签、按哈希把报文分到不同队列，这些动作统称卸载（offload）。它们让 CPU 少干活，代价是你在本机抓到的包与线缆上真实经过的包不再是同一份东西：tcpdump 报校验和错误、抓到超过 MTU 的大段、看不到 VLAN 标签，多数时候都是这个错位造成的观感，而不是网络故障。本篇先把 offload 家族逐项拆开，给出每项"硬件做了什么、抓包会看到什么、关掉要付出什么"，再讲 ethtool 六个常用开关各自在回答什么问题，以及 ring buffer 与队列数的取舍。后半部分转向链路聚合：bond 七种模式哪些必须交换机配合、为什么没有任何一种模式能提高单条流的带宽、active-backup 的切换时间由什么决定、VLAN 与网桥该叠在 bond 之上还是之下，最后辨析 bond 与 team、VLAN 与 bond 叠放顺序、冗余与带宽聚合这几对容易混的概念。文中给四类诡异现象的验证步骤，以及链路层三个最该看的信号。

---

凌晨的排障现场，经常是这样开始的。一台机器往对象存储上传文件，业务侧报超时，运维在机器上抓包，屏幕上滚出两行字：

```text
# 在物理口上抓本机发出的 HTTPS 流量
tcpdump -nn -i eth0 -vv 'tcp port 443'
14:02:11.512631 IP (tos 0x0, ttl 64, id 0, offset 0, flags [DF], proto TCP (6), length 65500)
    10.0.0.11.49152 > 10.0.0.80.443: Flags [.], cksum 0x3b21 (incorrect -> 0x8e04),
    seq 1:65461, ack 1, win 501, options [nop,nop,TS val 1 ecr 1], length 65460
```

两处看起来都不正常。长度 65500 的 TCP 报文，远超这条链路的 MTU 1500；校验和标着 incorrect。顺着这两条线索去查 MTU、去查链路质量、去比对两端网卡，折腾一圈，结论往往是"网络没问题"。这两行输出确实异常，但异常发生在观测环节：这个 64KB 的"包"是网卡还没切的段，这个"错的校验和"是网卡还没算的字段。抓包工具没有骗人，它只是站在了硬件动手之前。

这一篇要处理的问题比"网卡有哪些高级功能"更基本：你以为你在看报文，其实你在看报文经过某个观测点时的样子。观测点之前网卡做过什么，决定了你看到的是完整、残缺还是被加工过的包。

## 第 1 章 网卡在软件看不见的地方动了手

### 1.1 三条专栏的分工与本篇的位置

站内三条专栏的视角是错开的，混着读容易把概念搅在一起：

| 专栏 | 视角 | 主要内容 |
| :--- | :--- | :--- |
| `Linux/网络协议栈与IO` | socket 编程与协议栈实现 | `socket()` 到 DMA、`sk_buff`、`struct sock`、epoll、零拷贝、TCP 调优、NAPI 与 XDP |
| `Linux/网络原理与转发`（本列） | 设备、转发与内核子系统 | netdev 模型、网桥、VLAN、ARP 与邻居、路由表、策略路由、netns 与 veth、netfilter、conntrack、隧道、offload 与 bond、qdisc、抓包 |
| `云原生/云网络数据面与故障定位` | 云上虚拟网络数据面 | OVS 与 OVN、VXLAN 与 Geneve、安全组、DHCP 与 metadata |

本篇站在设备这一层的下沿：往下是驱动、描述符与中断，收发路径的整体结构在 [[Linux/网络协议栈与IO/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP]] 里，多队列网卡在协议栈一侧的组织方式在 [[Linux/网络协议栈与IO/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC]] 里，`sk_buff` 本身的结构在 [[Linux/网络协议栈与IO/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机]] 里。这些都不重讲。本篇只回答三个问题：网卡替内核做掉了哪些活、`ethtool` 的读数各自在说什么、把多条链路绑成一条（bond）时判据是什么。

设备类型与 `ip link` 的通用读法在 [[Linux/网络原理与转发/01 网络设备全景——netdev 抽象与你会遇到的设备类型]]，VLAN 标签的语义与四种实现方式在 [[Linux/网络原理与转发/03 VLAN——802.1Q 标签与 Linux 上的四种实现]]，抓包点与"抓不到包"的四种含义在 [[Linux/网络原理与转发/13 抓包与故障定位——抓不到包说明什么]]，出口排队与 qdisc 的关系在 [[Linux/网络原理与转发/12 qdisc 与带宽控制——报文在出口排队的三种结构]]。本篇与这几篇的接缝都点一句话，不展开。

### 1.2 卸载的本质：把确定性工作交给不确定的硬件

内核的发送路径上，有一批工作是可以被推迟的：算 TCP 校验和、把一段 64KB 的数据切成若干 MSS 大小的段、给每个段填上递增的 IP ID、把 VLAN 标签插进帧头。这些动作的输入输出都定义得很清楚，软件做和硬件做结果一样，差别只在谁来做、什么时候做。把这类工作交给网卡，就是卸载（offload）。

这个"推迟"的动作，正是观测错位的来源。内核里每个报文都带一个标记，说明它的校验和是否已经算完、它是不是一个待切分的超长段、它的 VLAN 标签是否已经被硬件摘走。抓包工具从 AF_PACKET 拿到的是这个阶段的 `sk_buff` 内容的副本，它能读到的只有内存里的字节，读不到"网卡稍后会补上"这个承诺。于是它按帧内字节重算校验和，算出来当然对不上；它把 64KB 的数据当成一个以太网帧打印，看起来当然超长。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP["应用 write()"] --> TCP["TCP 组装<br/>可能生成一个 64KB 的 GSO 段<br/>校验和字段留占位值"]
    TCP --> Q["qdisc 排队"]
    Q --> V["validate_xmit_skb<br/>设备不支持才在软件里切"]
    V --> TAP["抓包点 AF_PACKET<br/>看见的是这一步的字节"]
    TAP --> NIC["网卡<br/>按 MSS 切段、补校验和、插 VLAN 标签"]
    NIC --> WIRE["线缆上真实的帧<br/>长度不超过 MTU"]
```

这张图里最重要的一个事实是：**抓包点在网卡之前**。凡是在抓包点之后才被补上的字段，你看到的都是半成品。

### 1.3 三个必须分清的对象

后面所有的讨论都建立在这三个对象的区分上，混起来就会得出错误结论。

第一个是**硬件能力**。网卡固件与驱动报告它支持哪些特性，源码里对应 `netdev->hw_features`。这一层用户改不了，`ethtool -k` 里标 `[fixed]` 的项就是它。

第二个是**内核当前想让设备做什么**。这是可以被 `ethtool -K` 修改的一层，对应 `netdev->features`。改的是"内核的意图"，不是硬件本身的能力。

第三个是**线上真实经过的帧**。它由硬件最终执行的结果决定，与你在本机抓到的字节之间隔着上面两层。

多数误判都发生在把第三个当成第一个：抓包看到校验和错，就认为链路坏了；看到 64KB 的包，就认为 MTU 配置错了。实际上前两个对象都没有问题，出问题的是观测点。

## 第 2 章 offload 家族：每种卸载改写了什么

### 2.1 一张总表

`ethtool -K` 能开关的特性有二十多项，真正会改变你抓包观感的是下面八组。表中第三列是排障时最该记住的一列，第四列是关掉它要付的账。

| 特性（`-K` 短名） | 硬件与内核各做了什么 | 抓包会看到什么 | 关掉的代价 |
| :--- | :--- | :--- | :--- |
| `rx` / `tx` 校验和 | `tx`：内核只把伪头部和偏移写进 skb，硬件在发出前算出 TCP/UDP 校验和并填入；`rx`：硬件验算后给 skb 打上"已校验"标记。IP 头校验和始终由软件算 | 发送方向：校验和字段是占位值，tcpdump 重算后报 `incorrect`。接收方向：线上值是正确的，只有被合并的大包会算错 | 每包多一次软件求和，包越小代价越明显；`tx` 关掉还会连带关掉 TSO |
| `tso` TCP 分段 | 内核交给网卡一个最长数十 KB 的段，附上 `gso_size`（即 MSS），网卡自己按 MSS 切开并补齐每个段的头部与校验和 | 抓到超过 MTU 的"TCP 包"，长度常是 64KB 量级，序号跨度等于整段长度 | 内核在 `validate_xmit_skb` 里软件切分，包数变成原来的数十倍，CPU 占用上升 |
| `gso` 通用分段 | 软件侧的"延迟分段"开关，让不支持硬件分段的设备也能享受一次组包多次发送的收益 | 对 TCP 基本无感：TCP 的 GSO 组包并不依赖这个开关，抓到大包要靠关 `tso` | UDP 等协议失去大段发送能力，包数变多；TCP 不受影响 |
| `gro` 通用接收合并 | 收包时在 NAPI 里把同一流、序号连续、大小接近的多个段合并成一个 skb 再交给协议栈 | 抓到的入向包变长、包数变少；合并后的校验和字段只覆盖第一段，重算必错 | 协议栈处理次数变多，小包场景 CPU 上升；对转发性流量收益本就有限 |
| `lro` 大接收卸载 | 硬件版本的合并，直接在网卡里把多个段拼成一个 | 与 `gro` 类似，但更激进；与 `rx-gro-hw` 互斥 | 关掉只是失去硬件合并，功能上由 GRO 兜底 |
| `sg` 分散聚集 | 允许一个帧由多块不连续内存拼成，网卡用 DMA 直接聚集成帧，免去内核线性化拷贝 | 通常没有可见差异 | 许多驱动不允许关；关掉会让 TSO/GSO 一并失效，因为它们依赖 SG |
| `rxvlan` / `txvlan` | 接收方向硬件解析 802.1Q 头，把 VID 与 PCP 写进 skb 元数据后从帧里摘掉 4 字节；发送方向硬件在最后一步插入标签 | 接收方向可能看不到标签（新版 libpcap 会把元数据里的标签补回）；发送方向抓到的帧没有标签，但线上有 | 标签回到软件处理，VLAN 设备路径变长；部分驱动在关闭后校验和与 TSO 会退化 |
| `ntuple` / `rxhash` | 按五元组做流分类、按 Toeplitz 哈希把流分到不同接收队列（RSS），可编程过滤器把指定流量送到指定队列 | 抓包本身没差异，但 `-S` 里每队列计数会变化，`/proc/interrupts` 的中断分布会变化 | 关闭后所有流量落到同一个队列，多核并行度下降 |

最后两行的差异不在帧的内容上，而在"报文去哪了"上，排障时它们解释的是"为什么只有一个 CPU 在跑软中断"，而不是"为什么包长这样"。

### 2.2 校验和：算在哪个点，决定你看到什么

TCP 与 UDP 的校验和覆盖伪头部（源地址、目的地址、协议号、长度）加整个载荷。内核在发送时并不总是把它算完，而是走一条叫 `CHECKSUM_PARTIAL` 的路径：它把头部长度、校验和字段的偏移记进 skb（`csum_start`、`csum_offset`），把伪头部和已有的部分和留在校验和字段里，等网卡在 DMA 发出之前一次性补完。内核文档把这个约定写得很直白：设备应当从 `csum_start` 到报文末尾计算 16 位反码和，把结果填在 `csum_start + csum_offset` 处。

同一份文档里还有一句常被忽略的话：IP 头部的校验和从来不做卸载，永远由软件计算。原因是构造 IP 头的时候它本来就在 CPU 缓存里，求和很便宜，而它又太短。所以一个开启了 `tx-checksumming` 的网卡，并不是"所有校验和都交给硬件"，只交 TCP、UDP、SCTP 的。

抓包工具的判断逻辑很简单：按帧内字节从头重算一遍，与字段里写的值比较。对于 `CHECKSUM_PARTIAL` 的帧，字段里放的是伪头部的部分和而不是最终值，所以必然不一致。网卡没有算错；tcpdump 在错误的时刻做了一次正确的计算。

接收方向的情况不同。线缆上的帧校验和是正确的，硬件验完只在 skb 上打一个标记，帧内字节没有被改写。所以在物理口上抓入向流量，校验和通常是对的。会算错的只有一种情况：这个帧被 GRO 合并过，合并后的 skb 保留了第一段的校验和字段，而 tcpdump 拿合并后的整个载荷去重算，覆盖范围变了，结果自然不对。这条机制解释了为什么同一个连接，出向的包校验和错得离谱，入向的包只在某些时刻"错"。

### 2.3 TSO 与 GSO：那个 64KB 的"包"

TCP 发送时，内核并不是每凑够一个 MSS 就交给网卡一次，而是尽可能攒成一个更大的 skb，在 `skb_shinfo(skb)->gso_size` 里记下每段应当多大，然后一次交给驱动。这就是 TCP 分段卸载（TCP Segmentation Offload，TSO）。网卡拿到这个 skb，按 `gso_size` 切成若干段，每段补上自己的头部、递增 IP ID、计算校验和，再发出去。

这个"大段"究竟能多大，有两个数字要说清。内核里描述设备 GSO 上限的常量 `GSO_LEGACY_MAX_SIZE` 是 65536 字节，绝大多数设备的上限就停在这里，这也是为什么抓到的超大包通常是 64KB 量级；而 `GSO_MAX_SIZE` 是 `8 * 65535`，约 512KB，驱动可以在自己支持的范围内把上限调高。实际生效的值可以在设备详情里看到，判据是本机 `ip -d link show` 的 `gso_max_size` 字段与驱动报告的能力，不同驱动不一样。

抓包看到大段还有一个前提：抓包点必须在软件分段之前。发送路径的顺序是先在 `validate_xmit_skb` 里判断设备能不能做分段，不能就在软件里切，切完才进 `dev_hard_start_xmit`，而 AF_PACKET 的投递发生在后者里的 `xmit_one`。所以只要 TSO 生效，抓包点看到的就是切之前的样子。

这里有一处极易被说反的地方：TCP 的大包**跟 `gso` 开关关系不大**。内核在给 TCP socket 设置路由能力时，会直接给自己补上 `NETIF_F_GSO` 位，再补上软件分段的能力位，所以哪怕执行了 `ethtool -K eth0 gso off`，TCP 依然会组出大段，抓包依然看到 64KB。要让抓包恢复成普通段，要关的是 `tso`（对 UDP 分段卸载则还要看 `tx-udp-segmentation`）。这一条在排障里很实用：有人关掉 `gso` 之后发现"没变化"，就以为 offload 不是原因，其实判断错了对象。

### 2.4 GRO 与 LRO：接收方向的逆向操作

接收方向有一个与 TSO 对称的机制。内核在 NAPI 轮询里收包时，会把属于同一个流、序号连续、大小相近的若干段合并成一个 skb，再走后面的协议栈处理，这叫通用接收合并（Generic Receive Offload，GRO）。它的收益与 TSO 同源：协议栈处理一个 64KB 的 skb，比处理四十多个 1500 字节的 skb 便宜得多。

区别在于观测位置。GRO 发生在 NAPI 里，而 AF_PACKET 的 tap 注册在 `netif_receive_skb` 之后，所以抓包点**看到的是合并后的结果**：包变长、包数变少、序号跨度变大。设备侧还有一个上限参数 `gro_max_size`，内核给设备的默认值同样是 65536。

LRO（Large Receive Offload）是同一件事的硬件版本，在网卡里完成合并。它比 GRO 更激进，历史上因为会破坏转发场景（合并后 TTL、校验和等字段语义发生变化，软转发会把合并过的包原样转出去）而默认关闭。新一点的网卡改用 `rx-gro-hw`（硬件 GRO），在语义上更保守。内核在特性修正环节明确规定：请求了硬件 GRO 就丢弃 LRO，二者互斥。

关掉 GRO 的收益与代价要分开看。收益是抓包所见即所得，每段独立，校验和正确；代价是协议栈要处理的包数变多。对于本机消费流量的服务（Web、RPC），关 GRO 会让 CPU 明显上升；对于转发设备，GRO 的收益本来就有限，反而可能干扰转发语义。

### 2.5 scatter-gather 与那些"看不见"的卸载

分散聚集（scatter-gather，简称 SG）解决的是内存不连续的问题。一个要发出的帧，载荷可能散落在多个页里，如果没有 SG，内核得先分配一块连续内存把它们拷到一起（线性化），网卡才能发；有了 SG，内核只需把若干"内存块 + 长度"的描述符交给网卡，由 DMA 引擎自己读。它改变的是数据搬运的次数，不改变帧的内容，所以抓包看不出差别。

但它是一个底座。内核的特性修正逻辑里写得很清楚：没有 SG 就丢掉全部 TSO 特性；没有 SG 就丢掉 GSO。这也是为什么排障时单独关某个卸载经常"关不干净"，依赖项会连带失效，`dmesg` 里能看到丢特性的调试信息（默认日志级别下未必打印）。想知道最终生效的是什么，只能回读 `ethtool -k`，而不能只看自己敲了哪条命令。

与它同族的还有一项老特性 UFO（UDP 分片卸载），它把超长 UDP 数据报的分片工作交给硬件。内核文档已经明确它被废弃：新内核不再生成 UFO 的 skb，但还能接收来自 tun/tap 之类的这种 skb。看到老资料还在教人调 `ufo`，可以跳过了。

### 2.6 VLAN 标签的插入与剥离

VLAN 标签是二层头的一部分，理论上应该由软件在组帧时插入、在解帧时剥掉。但网卡可以代劳：接收方向解析 802.1Q 头，把 VID 与 PCP 写进 skb 的元数据（`vlan_tci`），然后把 4 个字节从帧里摘掉；发送方向在最后一步把标签插进去。对应 `ethtool -k` 里的 `rx-vlan-hw-parse` 与 `tx-vlan-hw-insert`。

这件事对抓包的影响有两层，值得说细一点，因为流传的说法比实际机制要绝对。

第一层是硬件确实剥了标签。抓包点拿到的帧里，`0x8100` 那个位置已经不存在了，换成原本的内层类型字段。第二层是抓包库会把标签补回来：Linux 的 AF_PACKET 在把帧交给用户态时，会附带 VLAN 元数据（tpacket 头里的 `tp_vlan_tci`、辅助数据的 `PACKET_AUXDATA`），libpcap 在 `pcap-linux.c` 里会据此在帧中重新插入 4 字节标签，然后再打印。所以在新版 tcpdump 上，物理口抓包经常仍然能看到 `vlan 100`，看不到标签反而更可能是抓包点选在了 vlan 设备或网桥之上，那两层协议栈已经把标签消费掉了。

因此正确的判据顺序是：先用 `tcpdump -e` 看实际输出，确认标签在不在；再看 `ethtool -k` 的 `rx-vlan-hw-parse`；最后才考虑临时 `ethtool -K eth0 rxvlan off` 让标签以原始字节出现。抓包点与标签可见性的完整链路在 [[Linux/网络原理与转发/03 VLAN——802.1Q 标签与 Linux 上的四种实现]] 里，本篇只补 offload 这一环。

### 2.7 RSS 与 ntuple：报文去哪了

接收端扩展（Receive Side Scaling，RSS）解决的是"一个 CPU 收不过来"的问题。网卡对每个包算一个哈希（典型是 IP 地址加端口的四元组，常用 Toeplitz 算法），用哈希的低位去查一张间接表（indirection table），表项里存的是队列号。同一张表把不同的流分到不同队列，每个队列有自己的中断，可以绑到不同 CPU 上。

这里有一个排障时常被忽略的推论：分到哪个队列只由哈希决定，与"这条流重不重要"无关。某些场景需要把特定流量固定到特定队列或 CPU，那就要用 ntuple 过滤器（`ethtool -N` 配置流规则），或者更通用的 tc/XDP 手段。间接表本身可以读可以改（`ethtool -x` 与 `-X`），队列数可以调（`ethtool -l` 与 `-L`）。多队列在协议栈一侧如何配合 RPS、RFS 与中断亲和，在 [[Linux/网络协议栈与IO/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC]] 里有完整叙述。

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

这张图解释了为什么"逐个关掉想关的项"往往不奏效：关的是上游，下游跟着一起变；反过来，想开一个下游特性，上游没开也开不起来。

### 2.8 一个总判断

把所有 offload 放在一起看，可以得到一句可以直接拿去用的判断：卸载造成的差异只存在于本机观测这一个平面上，它**不改变线上的报文**。

这句话有两个必须补上的限定。其一，卸载确实可能因为驱动缺陷、固件缺陷或与隧道封装的组合问题，真的把包发错、发漏，那是另一类故障，判据是换一台机器、在链路的另一端抓，两边对不上才说明真有问题。其二，卸载造成的观测差异会掩盖线索：如果你要核对的正是"校验和对不对""VLAN 标签在不在""这一段有没有被切"，那就必须把对应的卸载关掉再抓，否则你验证的是自己的假设，不是线上的事实。

## 第 3 章 ethtool 在看什么

### 3.1 六个开关各自回答什么问题

`ethtool` 的参数很多，日常排障真正用的是六个。它们的分工很清楚，混用会导致"查了但没查到点上"。

| 命令 | 回答什么问题 | 关键读数 | 误读风险 |
| :--- | :--- | :--- | :--- |
| `ethtool <dev>` | 物理链路协商成什么样了 | `Speed`、`Duplex`、`Link detected`、`Advertised link modes` | 把协商结果当成"实际吞吐能力"，忽略对端与线缆 |
| `ethtool -k <dev>` | 内核让网卡做哪些卸载 | 每项的 `on`、`off`、`on [fixed]` | 只看到达状态，不去分辨分组头与子特性 |
| `ethtool -S <dev>` | 网卡与驱动侧的计数器在说什么 | `rx_*_errors`、`rx_missed_errors`、`rx_dropped`、`tx_*` | 只看绝对值不看增长速率，把累计值当瞬时故障 |
| `ethtool -i <dev>` | 这块网卡跑的是哪个驱动、哪个固件 | `driver`、`version`、`firmware-version`、`bus-info` | 换驱动前后不记录，出问题无法回退对比 |
| `ethtool -g <dev>` | 收发环有多深 | `Pre-set maximums` 与 `Current hardware settings` 里的 `RX`、`TX` | 以为调大只有好处，忽略延迟与内存 |
| `ethtool -l <dev>` | 有几个收发队列 | `Combined`、`RX`、`TX` 的当前值与上限 | 队列数超过核数还以为能提速 |

另外三个按需使用：`-m` 看光模块，`-T` 看时间戳能力，`-x` 看 RSS 间接表。

### 3.2 `ethtool <dev>`：链路协商的结果

不带参数时它打印的是物理层与协商状态，典型输出如下（示意，实际值随硬件变化）：

```text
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

要读的是三处。`Link detected` 回答"物理层起来了没有"，为 `no` 时一切上层配置都无从谈起。`Speed` 与 `Duplex` 是协商结果，不是网卡的能力上限；能力看 `Supported link modes`，协商范围看 `Advertised link modes`。`Duplex: Half` 在现代交换网络里几乎必然是故障信号，半双工意味着两端协商不一致或者中间有老式集线器，后果是冲突与重传。

一个常见误区是把 `Speed: 10000Mb/s` 当成"业务能跑到 10G"。这只说明链路速率，业务吞吐还要过 TCP 窗口、磁盘、CPU、对端处理能力这几关。反过来，看到 `Speed: 1000Mb/s` 而预期是万兆，就要去看 `Advertised link modes` 是不是只通告了千兆，以及光模块与线缆类别是否支持更高档位。

### 3.3 `ethtool -k`：卸载开关表

这一屏输出是所有 offload 讨论的入口。它的名字有两套并存，先认清结构再读值。外层是旧式的能力分组名（`tx-checksumming`、`scatter-gather`、`tcp-segmentation-offload`、`generic-segmentation-offload`、`generic-receive-offload`、`rx-vlan-offload`、`ntuple-filters`），内层是对应的内核特性名（`tx-checksum-ip-generic`、`tx-tcp-segmentation`、`tx-generic-segmentation`、`rx-gro`、`rx-vlan-hw-parse`、`rx-ntuple-filter`）。

分组头不是每项都出现。内核向上暴露一张特性名表，用户态按名字前缀把特性归到旧分组下，只有当一个分组对应多个内核特性时才打印分组头，再把子项缩进列出：`tx-checksumming` 下面挂若干 `tx-checksum-*`，`scatter-gather` 下面挂两个 `tx-scatter-gather*`，`tcp-segmentation-offload` 下面挂一串 `tx-tcp*-segmentation`。只对应一个特性的项直接以特性名出现，例如 `rx-checksum`、`tx-generic-segmentation`、`rx-gro`、`rx-lro`、`rx-vlan-hw-parse`、`rx-hashing`。所以同一屏里会同时出现 `tx-checksumming` 与 `rx-checksum` 两种写法，前者是分组、后者是单项，不必觉得矛盾。老内核或老版本工具链没有这张名字表，只能按旧分组一行一项地显示，这正是 `rx-checksumming: on`、`scatter-gather: on` 这类老截图的来历；拿它去核对新机器的输出会对不上，原因不在配置。

`-K` 的入参三种写法都认：短名（`rx`、`tx`、`sg`、`tso`、`gso`、`gro`、`lro`、`rxvlan`、`txvlan`、`ntuple`、`rxhash`）、旧分组长名（`tcp-segmentation-offload` 这类）、以及内核特性名（`tx-tcp-segmentation` 这类）。写短名或分组长名时，改动会落到该分组下所有可改的子特性上；写内核特性名时只动那一项。碰到不可改的项，工具会直接打印 `Cannot change` 加上分组名，这也是判断某项是不是 `[fixed]` 的另一个办法。

值的三种形态要分清。`on` 表示当前生效；`off` 表示未生效；`on [fixed]` 表示这一项不可改——要么硬件不支持（`available` 为空），要么驱动声明它从不变化。看到 `[fixed]` 就别再敲 `-K` 了，命令会失败或者静默无效。另外，分组头为 `on`、子项里却有 `off` 是正常的：`tx-checksumming: on` 下面 `tx-checksum-ipv4: off [fixed]`，说明这块卡走的是 `tx-checksum-ip-generic` 这条通用路径，不是没开校验和。

### 3.4 `ethtool -S`：计数器该怎么读

`ethtool -S` 的手册里有一句话，大意是厂商私有的计数器命名之间几乎没有共性。把它当使用说明读就对了：不同驱动的私有计数器名字不统一，能对照的只有标准统计。标准部分用 `ip -s -s link` 看更稳，它直接摊开 rtnl 标准计数字段：

```text
# 两级 -s 才会展开错误细分（以下为示意输出）
ip -s -s link show eth0
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 ...
    RX:  bytes packets errors dropped  missed   mcast
    918273645  712034      0       0       0       0
    RX errors:  length   crc   frame    fifo  overrun
                      0     0       0       0        0
    TX:  bytes packets errors dropped carrier collsns
    182736455  612034      0       0       0       0
```

最后那列表头在 iproute2 里确实拼成了 `collsns`，不是本文写错；认这一列按冲突计数读即可。

错误细分的五行分别指向不同层：`crc` 是帧校验失败，指向物理层；`frame` 是对齐错误，同样偏物理层；`length` 是帧长不合法，常与 MTU、巨帧配置不匹配相关；`fifo` 与 `overrun` 是接收侧缓冲溢出，属于主机侧来不及收。`missed` 是网卡因缺少缓冲区丢掉的包，`dropped` 是内核在协议栈或队列层丢掉的包，两者不是一回事，后者要去查 qdisc 与 socket 缓冲。

`rx_nohandler` 这一项的含义更窄：帧被精确投递到某个设备，却没有任何上层协议处理函数接手。它出现时先怀疑设备叠放关系（VLAN、macvlan、隧道）配错了，而不是链路质量。

`ethtool -S` 里驱动私有的那部分，值得盯的是几类：以 `rx_errors`、`tx_errors` 开头的聚合项，以 `_crc`、`_frame`、`_length` 结尾的物理层细分，`rx_missed_errors`、`rx_fifo_errors` 这类主机侧丢包，以及 `rx_queue_*_drops` 这样的单队列计数。判据是看增长速率而不是绝对值：一块跑了一个月的网卡有几百个 CRC 错误可能是历史遗留，一分钟涨几百个就是正在劣化。

### 3.5 `ethtool -i`：换驱动之前先记录

它打印驱动名、驱动版本、固件版本、总线位置。排障价值在于建立基线：升级驱动或固件前后各跑一次，把输出存下来，出问题才知道拿什么回退。`bus-info` 在有多块同型号网卡、需要确认哪块对应哪个 PCI 槽位时也用得上。

### 3.6 `ethtool -g`：环有多深，账怎么算

收发环（ring buffer）是网卡与内核之间的一圈描述符。输出分两段：`Pre-set maximums` 是硬件与驱动允许的上限，`Current hardware settings` 是当前值。

| 方向 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- |
| `RX` 环 | 报文在环里排队更久，接收侧观察到的延迟上升；占用的描述符内存变多 | 突发流量时环满，网卡直接丢包，计数体现在 `rx_missed_errors` 与单队列 drops 上 |
| `TX` 环 | 排队更久，尾延迟变大；对端窗口小、链路慢时尤其明显 | 发送侧突发时出现 `NETDEV_TX_BUSY` 或队列停等，吞吐上不去 |
| 队列数（`-l`） | 每个队列各自占环内存，中断数量上升，小包场景可能出现中断开销大于收益 | 单队列成为瓶颈，软中断集中在一个 CPU 上 |

判断环够不够，不看绝对值，看"丢包是否随流量上升"。一个可复现的判据：把接收环从当前值调大一倍再压测，如果 `rx_missed_errors` 明显下降，说明原来卡在环深；如果几乎不变，瓶颈在别处（中断合并、CPU、协议栈）。改环深不需要重启业务，但部分驱动要求先把接口 down 掉，以驱动行为为准。

环深的另一个视角是带宽时延积。万兆链路、几十毫秒的 RTT，在途数据量是 MB 量级；接收环只要几百个描述符，遇到对端一次突发就只能丢。这也是长肥管道（long fat network）上调环深最见效的原因。

### 3.7 `-m` 与 `-T`：光模块与时间戳

`ethtool -m` 读的是光模块的 EEPROM，能给出厂商、型号、温度、电压、收发光功率、告警阈值。它在排障里的位置是"区分链路质量问题的责任方"：`rx_crc_errors` 持续增长的同时，如果收光功率贴近下限或温度超阈值，问题就在模块或光纤；如果光功率正常，才去怀疑对端端口、线缆或速率档位。字段布局随模块类型不同，具体项以模块规范与驱动输出为准。

`ethtool -T` 打印时间戳能力：支持硬件收、硬件发、软件收、软件发哪几种，以及 PTP 硬件时钟编号。做精度敏感的排障（PTP 同步、跨机时序对齐）时先看这一屏，能避免在根本不支持硬件时间戳的网卡上反复调 PTP 配置。

### 3.8 `-l` 与 `-L`：队列数与 CPU 核数

通道（channel）参数分 `RX`、`TX`、`Other`、`Combined` 四类。绝大多数现代网卡用 `Combined`，一个队列同时收发。配多少合适，判据是"与处理这些中断的 CPU 数匹配"：一个队列对应一个中断，中断绑到一个 CPU，队列数超过可用核数不会带来额外并行度，只会让中断分布更碎。

要确认实际分布，看两处：`/proc/interrupts` 里每个队列的中断计数是否均匀，`ethtool -x` 的间接表是否把队列均匀铺开。RSS 的哈希是固定的，如果间接表配得偏，某些队列就是会热，这跟网卡好坏无关。

## 第 4 章 四个诡异现象

### 4.1 tcpdump 报 checksum incorrect

现象：`tcpdump -vv` 或 Wireshark 里，本机发出的 TCP/UDP 包几乎全部标红，提示校验和错误；而业务并没有因此失败。

机制：发送方向的抓包点**在硬件补算之前**，字段里是 `CHECKSUM_PARTIAL` 留下的部分和。tcpdump 按帧内字节重算，必然对不上。

验证分三步。先看方向：只有出向错、入向正常，基本就是这个原因。再关掉校验和卸载重抓：`ethtool -K eth0 tx off`，重新抓一小段，如果校验和全部正确，机制确认。最后回读 `ethtool -k eth0`，确认 `tx-checksum-*` 确实已经关了，因为依赖关系可能让命令部分失效。

该不该关：只在排障期间临时关，抓完立刻恢复。生产上常关的代价是每包多一次软件求和，小包密集时 CPU 会明显上升，而且 `tx` 关掉会连带关掉 TSO，抓出来的包会从 64KB 变回普通段，两条线索一起消失，反而更难对照。

### 4.2 抓到超过 MTU 的 TCP 包

现象：`tcpdump` 打印 `length 65500` 之类的行，`ip link` 的 MTU 明明是 1500。

机制：TSO 让内核把待切分的大段直接交给抓包点，网卡在之后才切。也可能来自接收方向的 GRO 合并。

验证：先看方向。出向的大包是 TSO，`ethtool -K eth0 tso off` 之后重新抓，包长应回到 MSS 附近；入向的大包是 GRO 或硬件合并，`ethtool -K eth0 gro off` 之后观察，如果长度回落到 MTU 以内但与真实段数仍对不上，再看 `lro` 与 `rx-gro-hw`。注意别只关 `gso`，TCP 的大段不依赖它。

该不该关：如果排障目标就是"数清线上到底发了多少包、每包多大"，必须关；如果只是看应用层交互，可以不关，但要在心里把包长折回 MSS 再理解。

### 4.3 抓不到 VLAN 标签

现象：`tcpdump -e` 输出里没有 `802.1Q`，但 `bridge vlan show` 与交换机配置都表明这个口是 trunk。

机制：可能是接收方向硬件剥了标签（`rx-vlan-hw-parse`），也可能是抓包点已经在 vlan 设备或网桥上，标签在那层被消费。新版 libpcap 会把硬件剥掉的标签补回，所以"关掉 rxvlan 才能看到标签"这条老经验未必还成立。

验证：先在物理口用 `-e` 抓，看有没有 `vlan` 段；再把抓包点换到 vlan 设备上对比，如果物理口有、vlan 设备没有，说明标签边界就在那里；最后看 `ethtool -k eth0` 里 `rx-vlan-hw-parse` 与 `tx-vlan-hw-insert` 的状态。

该不该关：需要核对线上原始字节时临时关 `rxvlan`，代价是标签回到软件处理，VLAN 设备路径变长，部分组合下 TSO 与校验和卸载会退化。抓包点选对往往比关卸载更省事。

### 4.4 `ss` 显示有重传，抓包看不到重传

现象：`ss -ti` 的输出里有 `retrans:3/7`，但同时间段的抓包里找不到任何重传段。

机制：这里有三个原因叠在一起，核心是**计数口径不同**。`ss` 读的是发送端内核的 TCP 统计（`tcpi_retrans` 与累计值），它记录"内核决定重传了几次"，不等于"链路上出现了几个重复段"。抓包点如果选在接收端，看到的只是又收到一段数据，看不出这是重传；如果抓包过滤按端口或长度写得过窄，重传段会被过滤掉。再加上 GRO 把入向多个段合并成一个，包数本来就和内核计数对不上。

验证：在发送端抓，按序列号比对而不是按包数比对（Wireshark 的 `tcp.analysis.retransmission` 过滤器就是干这个的）；同时关掉 GRO 再抓一次，看包数是否恢复到能对上的量级。

该不该关：核对重传行为时必须关 GRO，否则包数永远对不上。这一步与"看应用层交互"是两种抓法，不能混用。

| 现象 | 机制 | 一条验证命令 | 该不该关 offload |
| :--- | :--- | :--- | :--- |
| 校验和 incorrect | 抓包点在硬件补算之前 | `ethtool -K eth0 tx off` 后重抓 | 排障期临时关，事后恢复 |
| 抓到超过 MTU 的包 | TSO 未切分，或 GRO 已合并 | `ethtool -K eth0 tso off` 或 `gro off` | 数包时关，看交互时不必 |
| 看不到 VLAN 标签 | 硬件剥标签，或抓包点越过了标签边界 | `tcpdump -e` 换抓包点对比 | 只在核对原始字节时关 rxvlan |
| 有重传但抓不到 | 计数口径不同、GRO 合并、抓包点或过滤器 | 发送端按序列号比对 | 核对重传时关 GRO |

## 第 5 章 bond：把多条链路绑成一条

### 5.1 bond 是什么，不是什么

bond 是一个虚拟网络设备。它把若干物理设备收为自己的从设备（slave），自己作为一个 netdev 参与路由、网桥、地址配置；发送时它从成员里挑一个（或全部）把帧交出去，接收时帧从哪个成员进来就由那个成员收下。

这句话里藏着链路聚合最容易误解的一点：**发送策略由本机决定**，**接收路径由对端决定**。本机可以把不同的流哈希到不同成员上，但对端回程的包走哪条链路，取决于对端交换机的聚合哈希，本机无法控制。所以聚合是否对称、是否真的用满了所有链路，是两端配置共同决定的，单看本机 `bonding` 目录看不出来。

### 5.2 七种模式各自的行为

Linux bonding 驱动提供七种模式，编号与名字在 `ip link`、sysfs 与文档里是统一的。

| 编号 | 模式 | 行为 | 是否需要交换机配合 | 单条流能否跨成员 |
| :--- | :--- | :--- | :--- | :--- |
| 0 | `balance-rr` | 逐包轮转，从第一个可用成员发到最后一个 | 通常需要把端口分组（etherchannel、trunk group） | 会跨，但乱序严重 |
| 1 | `active-backup` | 只有一个成员活动，活动成员失败才切到另一个 | 完全不需要 | 不跨，同一时刻只有一条链路可用 |
| 2 | `balance-xor` | 按哈希选成员，默认是源 MAC 异或目的 MAC 再异或类型字段 | 通常需要分组 | 不跨，同一流哈希固定 |
| 3 | `broadcast` | 每个帧在所有成员上各发一份 | 通常需要分组，否则交换机看到 MAC 漂移 | 全跨，但那是冗余不是聚合 |
| 4 | `802.3ad` | 动态链路聚合，用 LACP 与对端协商出聚合组 | 必须，且交换机侧要配成 LACP 聚合组 | 不跨，按哈希选成员 |
| 5 | `balance-tlb` | 出向按各成员当前负载分配，入向只走当前成员 | 不需要 | 不跨 |
| 6 | `balance-alb` | 在 tlb 基础上加入向负载均衡，靠 ARP 协商让不同对端用不同成员 | 不需要 | 不跨 |

`broadcast` 一行的"全跨"需要解释：它不是把一条流的带宽叠加起来，而是同一个帧发两遍，收端只认其中一份，多余的那份既浪费带宽也可能造成重复。它的用途是极端冗余（比如某些金融场景要求任何时刻所有链路都携带流量），不是性能。

### 5.3 第一判据是交换机配合

选模式时第一件要问的是"交换机侧能不能配合"，"哪个性能好"排在它后面。内核文档把话说得很直接：`active-backup`、`balance-tlb`、`balance-alb` 不需要交换机做任何特定配置；`802.3ad` 要求交换机把相应端口配置成 802.3ad 聚合；`balance-rr`、`balance-xor`、`broadcast` 通常要求把端口分组（Cisco 叫 etherchannel，其他厂商可能叫 trunk group）。

为什么这三种只到"通常需要"、说不上"必须"：这三种模式在协议上没有协商过程，本机单方面认为自己在做聚合，交换机却把两个口当成两条独立链路。后果是交换机在两个口之间学到同一个 MAC，产生 MAC 漂移告警，回程流量只走其中一条，甚至触发端口保护。所以它们能用，但需要人工在两端对齐配置。

这直接决定了三种现实选择：能改交换机、且要带宽与标准互通，选 `802.3ad`；不能动交换机、只要冗余，选 `active-backup`；既不能动交换机又想要一些带宽分摊，只能在 `balance-tlb` 与 `balance-alb` 之间选，并接受它们的副作用。

### 5.4 没有任何一种模式能提高单条流的带宽

这是链路聚合被误解最多的一条。七个模式里，能改变"单条 TCP 流走哪条链路"的只有 `balance-rr` 与 `broadcast`，而这两个都不可用于提升单流吞吐：`balance-rr` 逐包轮转，同一个连接的不同段从不同物理链路发出，到达时间不一致，接收端看到乱序，TCP 会把乱序当拥塞信号，重传与降窗一起发生，实测吞吐往往比单链路更差；`broadcast` 是重复发送，不增加有效带宽。

其余模式全部按流选成员。内核文档在 `layer3+4` 哈希的说明里写得很清楚：这个策略让去往同一对端的流量分散到多个成员，但**单个连接不会跨成员**。`layer2` 与 `layer2+3` 同理，它们连"同一对端"都固定在一个成员上。

所以聚合的正确期待是：总吞吐随流数增长，单流吞吐**不超过单成员链路速率**，故障时业务不中断。要把单流做快，办法不在链路层，而在多队列、在协议栈参数、在应用侧拆流（多连接并发），这几件事分别属于 [[Linux/网络协议栈与IO/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC]] 与协议栈调优的范畴。

### 5.5 active-backup 为什么最常用

一是它完全不需要交换机配合，两端各自配置即可上线。二是行为可预测：任何时刻只有一条链路在转发，不会出现乱序、不会出现哈希不均。三是故障切换的路径短，检测到活动成员失效就把 MAC 与流量挪到备用成员。

它的代价也明确：备用链路平时闲置，带宽只用一条。所以它适合"要冗余不要带宽"的场景，比如管理网、带外链路、跨机柜上联。

切换时间由几个参数决定。链路检测间隔是 `miimon`（毫秒），检测到失效后还要等 `downdelay` 才真正标记为 down，因此从断链到切换的大致量级是 `miimon` 加 `downdelay`，在 `miimon=100`、`downdelay=0` 的常见配置下是**百毫秒级**。`updelay` 管的是反方向：成员恢复后要稳定多久才允许它变成活动成员，用来防止链路抖动导致来回切。`primary` 指定优先使用的成员，`primary_reselect`（取值 `always`、`better`、`failure`）决定主成员恢复后是否切回去；默认 `always` 会在主链路抖动时反复切换，对时延敏感的业务通常改成 `better` 或 `failure`。

这里有一个必须点明的配置陷阱。`miimon` 作为模块参数的默认值是 0，也就是**默认不做 MII 监控**。内核对使用 802.3ad、tlb、alb 的模式会在 `miimon` 为 0 时强制把它设成 100 毫秒，但对 `active-backup` 不会。也就是说，一个只写了 `mode=active-backup`、没写 `miimon` 的 bond，链路断开时**可能根本不会切换**。判断方法很直接：读 `/proc/net/bonding/bond0`，看 `MII Polling Interval (ms)` 是不是 0。

### 5.6 xmit_hash_policy 决定流怎么分布

哈希策略只在 `balance-xor`、`802.3ad` 与 `balance-tlb` 里有意义，取值有 `layer2`、`layer2+3`、`layer3+4`、`encap2+3`、`encap3+4`、`vlan+srcmac`。

`layer2` 只用源 MAC、目的 MAC 与以太类型做异或再取模。它的性质是"去往同一对端的所有流量落在同一成员"，在典型的三层网络里，这意味着所有跨网段流量都经过同一个网关 MAC，于是**全部压在一个成员上**，聚合形同虚设。

`layer2+3` 把 IP 地址也掺进哈希，缓解了网关单点的问题，但同一对主机之间的多条连接仍然固定在同一成员。`layer3+4` 再加上端口，同一对主机之间的不同连接可以分散到不同成员，这是把聚合用满的常用选择。代价是内核文档明确指出它不完全符合 802.3ad 对乱序的要求：一条同时包含分片与非分片报文的连接可能被分到两个成员上，产生乱序；多数 TCP 流量不满足这个条件，但隧道与分片场景要留意。

`encap2+3` 与 `encap3+4` 是给隧道场景准备的：它们用流解析器取头部字段，可能取到内层头部，于是按内层流分布，而不是所有隧道流量挤在外层同一个五元组上。这一条对 VXLAN、GRE 环境很关键，封装报文的细节在 [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片]] 里。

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

### 5.7 两套链路检测机制

bond 的链路检测只有两套机制，参数不多，但不在同一时刻启用。

| 机制 | 参数 | 检测什么 | 盲区 |
| :--- | :--- | :--- | :--- |
| MII 监控 | `miimon`、`updelay`、`downdelay` | 本地网卡的载波状态，通过驱动的 `netif_carrier`、MII 寄存器或 ethtool 查询获得 | 只看本地链路，看不到"链路通但对端不回包"；中间交换机端口挂死而本地载波不掉的故障抓不到 |
| ARP 监控 | `arp_interval`、`arp_ip_target`、`arp_validate`、`arp_all_targets`、`arp_missed_max` | 周期性向指定对端发 ARP 请求，按回应判断链路是否真的能通 | 需要目标地址真实可达；`arp_ip_target` 最多 16 个；广播域被过滤时会误判 |

两者不能同时启用。内核的初始化逻辑里写得很清楚：`miimon` 与 `arp_interval` 同时非零时会打印告警并禁用 ARP 监控。这一点与很多旧文档的说法不同，配置时不要指望"双保险"。

ARP 监控的参数值得单独说三个。`arp_ip_target` 至少要有一个可达的对端地址，多个地址用逗号分隔，上限 16 个；`arp_missed_max` 默认 2，表示连续几次探测失败才判定成员失效，因此从断链到判定的量级是 `arp_interval` 乘以这个次数（备用成员还多给一次机会），配成 1 秒间隔、2 次失败就是秒级；`arp_validate` 决定收到回应后是否进一步校验，取值 `none`、`active`、`backup`、`all`、`filter`。

检测方式的选择判据是"你要防的是哪种故障"。物理链路断开、光模块失锁这类故障，MII 监控足够且开销最低；交换机端口挂死、VLAN 配置错位、对端主机宕机这类"本地载波还在但流量不通"的故障，只有 ARP 监控能发现。代价有两处：一是 ARP 监控会持续产生 ARP 广播；二是在 `balance-rr`、`balance-xor` 这类 EtherChannel 兼容模式里，如果交换机按 XOR 把回应固定送到一个成员，其他成员可能被误判为失效，内核文档对这一点有明确提醒。另外，802.3ad、balance-tlb、balance-alb 三种模式不支持 ARP 监控，切到这些模式时内核会把 `arp_interval` 清零并退回 MII 监控，配置时不要以为写了就生效。

### 5.8 读 bond 的两处现场

配置命令有两条路：sysfs 与 `ip link`。sysfs 的路径是 `/sys/class/net/bond0/bonding/` 下的各个文件，`mode`、`miimon`、`xmit_hash_policy`、`slaves` 都是普通文件，写字符串即可；创建 bond 用 `/sys/class/net/bonding_masters`。`ip link` 的写法更紧凑：

```bash
# 建 bond 并设参数，mode 可用名字或编号
ip link add bond0 type bond mode 802.3ad miimon 100 xmit_hash_policy layer3+4 lacp_rate fast

# 把两个物理口加进去，再启用 bond
ip link set eth0 master bond0
ip link set eth1 master bond0
ip link set bond0 up
```

参数名与 sysfs 文件名一致，包括 `miimon`、`updelay`、`downdelay`、`arp_interval`、`arp_ip_target`、`primary`、`primary_reselect`、`fail_over_mac`、`xmit_hash_policy`、`lacp_rate`、`ad_select`。`lacp_rate` 的取值是 `slow` 与 `fast`，分别对应让对端每 30 秒、每 1 秒发一次 LACPDU。

读状态看 `/proc/net/bonding/bond0`，这个文件是只读的，字段随内核版本略有差异，但结构稳定：

```text
Ethernet Channel Bonding Driver: v6.8.0

Bonding Mode: IEEE 802.3ad Dynamic link aggregation
Transmit Hash Policy: layer3+4 (1)
MII Status: up
MII Polling Interval (ms): 100
Up Delay (ms): 0
Down Delay (ms): 0

802.3ad info
LACP rate: slow
Min links: 0
Aggregator selection policy (ad_select): stable

Slave Interface: eth0
MII Status: up
Speed: 10000 Mbps
Duplex: full
Link Failure Count: 0
Permanent HW addr: 3c:ec:ef:1a:2b:3c
Slave queue ID: 0
Aggregator ID: 1
```

要读的几处：`Bonding Mode` 是模式，`MII Polling Interval` 是检测间隔（为 0 就是没开监控），`Transmit Hash Policy` 是哈希策略，`MII Status` 是对链路的判断，`Link Failure Count` 是该成员历史失败次数。`802.3ad info` 段里，`Aggregator ID` 相同说明这些成员被认为属于同一个聚合组，`LACP rate` 与 `ad_select` 影响聚合组的选择与故障切换行为。`Slave queue ID` 是成员占用的发送队列，多队列场景下要留意两个成员是否抢同一个队列。

## 第 6 章 bond 与 team，以及 bond 与其他层的叠放

### 6.1 辨析之一：bond 与 team

bond 与 team 解决的问题高度重叠，实现路线却相反。bond 是纯内核实现，配置与状态都在内核里，用户态工具只是往 sysfs 或 netlink 写参数。team 由一个小内核模块加一个用户态守护进程（`teamd`，基于 `libteam`）组成，策略逻辑跑在用户态，配置用 JSON 描述。

这种分裂带来两种风格。team 的好处是策略可扩展：抓包、日志、自定义检测都能在用户态做，配置结构也比 bonding 的一堆散参数整齐。代价是数据面的转发决策要跨用户态与内核的边界，配置生效依赖守护进程活着，排障时要多看一层"`teamd` 还在不在"。bond 的好处是路径短、无外部依赖、所有状态在一个 `/proc` 文件里能读完。

现实中的判据已经被发行版给出了答案。Red Hat 在 RHEL 9 的发行说明里把网络 team 标记为弃用，说明 `teamd` 服务与 `libteam` 库将在下个大版本移除，建议改用 bond；到 RHEL 10 的移除清单里，这两者已经不在系统里了。其余发行版也普遍把 bond 当作事实标准，NetworkManager、systemd-networkd、各种网络角色都优先支持 bond。team 仍然存在，但它是历史选项，新部署没有理由选它。

### 6.2 辨析之二：VLAN 建在 bond 上，还是建在成员口上

两种顺序都能配出来，行为不同：

| 顺序 | 命令形态 | 线上帧 | LACP 可行性 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| VLAN 在 bond 之上 | `bond0` 上建 `bond0.100` | 标签由 bond 或其成员网卡插入，成员口的物理帧带标签 | 可行，LACPDU 走 bond 本层，不带标签 | 绝大多数场景 |
| VLAN 在成员口之上 | `eth0.100` 与 `eth1.100` 再组 bond | 标签由 vlan 设备插入，bond 处理的是已带标签的帧 | 不可行，LACPDU 会带上 VLAN 标签，交换机通常不认 | 成员口分属不同上游、需要按口划 VLAN 的特殊拓扑 |

判据的核心在 LACP。802.3ad 的 LACPDU 是慢协议帧，**按标准不带 VLAN 标签**；如果 bond 建在 vlan 设备上，bond 生成的 LACPDU 要穿过 vlan 设备，会被打上标签发出去，多数交换机会忽略或丢弃这种帧，聚合协商不起来。所以只要用 `802.3ad`，VLAN 就应当建在 bond 之上；带标签的 LACPDU 能不能被接受，取决于具体交换机，但把聚合建立在这种未定义行为上没有意义。

内核文档里还记着两个容易踩的细节。其一，bond 必须至少有一个成员之后才能在上面建 VLAN：bond 设备在第一个成员加入之前的硬件地址是全零，此时建的 vlan 设备会继承这个全零地址。其二，如果所有成员都被移走再重新加入，bond 会从新的第一个成员取硬件地址，而上面已有的 vlan 设备可能还留着旧地址，此时要么删掉 vlan 设备重建，要么把 bond 的硬件地址改成与之一致。这两条都属于"配置顺序错了，现象像链路故障"的类型。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph A["顺序一：VLAN 在 bond 之上"]
        A1["eth0 与 eth1<br/>无标签"] --> A2["bond0<br/>LACPDU 无标签"]
        A2 --> A3["bond0.100<br/>标签在这里加"]
        A3 --> A4["IP 地址"]
    end
    subgraph B["顺序二：VLAN 在成员口之上"]
        B1["eth0 与 eth1"] --> B2["eth0.100 与 eth1.100<br/>标签在这里加"]
        B2 --> B3["bond0<br/>LACPDU 带标签"]
        B3 --> B4["IP 地址"]
    end
```

### 6.3 bond 与网桥

bond 可以作为网桥的端口，这时它是桥的一条上联。常见的形态是 `br0` 下挂 `bond0`，`bond0` 再下挂两块物理网卡；虚拟机或容器通过桥接入，物理链路做冗余。

与 VLAN 的组合有两种布置。一种是把 VLAN 过滤开在网桥上（`bridge vlan_filtering 1`），bond 作为 trunk 端口承载所有 VLAN，标签由桥的端口表管理，具体机制在 [[Linux/网络原理与转发/03 VLAN——802.1Q 标签与 Linux 上的四种实现]] 与 [[Linux/网络原理与转发/02 二层转发与网桥——MAC 表、泛洪与 STP]] 里。另一种是桥只承载单个 VLAN，VLAN 设备建在 bond 之上，再把 vlan 设备接进桥。前者设备少、配置集中，后者边界清晰、排障简单。

还有一个交互点值得记：当 bond 作为桥端口时，桥的 FDB 学习的是 bond 的 MAC，而 bond 内部换成员不影响桥看到的东西。也就是说，链路故障切换在桥这一层是透明的，`bridge fdb show` 里不会体现出来。要确认切换发生过，得看 `/proc/net/bonding/` 的 `Link Failure Count` 或 `ethtool -S` 的成员计数。

### 6.4 辨析之三：bond 的 MAC 与 fail_over_mac

bond 默认取第一个加入的成员的 MAC 作为自己的地址，并把这个地址写到所有成员上，这叫 `fail_over_mac=none`。这样做的结果是：从交换机看，同一个 MAC 出现在多条链路中的一条上，切换时 MAC 从旧口"搬"到新口。搬运的触发靠发送免费 ARP：bond 驱动在切换后会在新成员上发若干免费 ARP，交换机收到源 MAC 后更新 FDB。

问题就出在这一步。默认只发一到几个免费 ARP（`num_grat_arp` 默认 1，间隔由 sysfs 的 `peer_notif_delay` 控制，`ip link` 里写作 `peer_notify_delay`），如果这些帧丢了，或者被上游的端口安全、ARP 防护、风暴抑制拦下，交换机的 **FDB 仍然指向旧端口**。此时入向流量继续被送到已经失效的口上，形成黑洞，直到 FDB 老化（交换机厂商的常见默认值在 300 秒量级）或某个从新口发出的帧让交换机重新学习。这就是"切换成功但业务短暂不通"的机制，而不是切换慢。

`fail_over_mac` 的另外两个取值针对不同约束。`active` 让 bond 的 MAC 始终等于当前活动成员的 MAC，成员自己的 MAC 不改；切换时 bond 的 MAC 变了，必须靠免费 ARP 更新所有对端与交换机的认知，好处是避免了"同一 MAC 出现在两个口"的问题。`follow` 让 bond 保持首个成员的 MAC，但只在切换发生时把该 MAC 写到新成员上，适合多端口设备不能同时被编程为同一 MAC 的场景。

什么时候必须改，判据是上游交换机的策略。如果交换机配了端口安全、按端口绑定 MAC、或者有 MAC 漂移检测触发保护，默认的 `none` 会因为"同一 MAC 在两个口出现"触发违规，此时应改成 `active`，让每个口保留自己的地址；代价是每次切换都要靠免费 ARP 通知所有通信对端，丢一个 ARP 就可能短时不通，所以 `num_grat_arp` 要调大。`follow` 则用于多端口网卡这类"同一 MAC 写到两个口会出问题"的硬件。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    F1["t0 成员口失效<br/>miimon 检出"] --> F2["t0 加 downdelay<br/>标记 down"]
    F2 --> F3["活动成员切换到备用口<br/>MAC 随之搬移"]
    F3 --> F4["新口发免费 ARP<br/>num_grat_arp 次"]
    F4 --> F5{"交换机是否收到<br/>并更新 FDB"}
    F5 -->|"是"| OK["入向流量改走新口"]
    F5 -->|"否"| BH["入向仍发往旧口<br/>黑洞直到 FDB 老化"]
    BH --> RT["老化时间常见 300 秒量级<br/>或以新口流量触发重学"]
```

## 第 7 章 链路层的三个信号

### 7.1 三个信号

链路层故障不需要一上来就抓包，`ethtool` 的输出里已经给了三个信号。

第一个是 `Link detected: no`。它说明**物理层没起来**，上层配置全部无从谈起。要查的方向是光模块、线缆、对端端口状态、双工与速率协商。判据顺序是先看 `ip link` 的 `LOWER_UP` 是否在，再看 `dmesg` 里这段链路最近的报错，最后用 `ethtool -m` 看光功率是否在范围内。

第二个是速率协商到了低档。预期万兆、实际千兆，或者 `Duplex: Half`。这类问题的原因通常是三处：`Advertised link modes` 没通告目标速率、线缆类别不够（比如万兆跑在超五类线上）、光模块与端口不匹配。判据是先看本机通告了哪些档位，再看交换机侧的对应配置，最后核对模块型号。

第三个是 `-S` 里的错误计数在涨。这里的判据是归因：`rx_crc_errors` 与 `rx_frame_errors` 指向物理层，通常是线缆、模块、连接器问题；`rx_length_errors` 指向帧长不合法，常见于两端 MTU 或巨帧配置不一致；`rx_fifo_errors`、`rx_over_errors`、`rx_missed_errors` 指向主机侧来不及时，去查环深、中断合并、CPU 与 PCIe 带宽；`rx_dropped` 是内核丢的，去查协议栈与 qdisc，细节在 [[Linux/网络原理与转发/12 qdisc 与带宽控制——报文在出口排队的三种结构]]。

### 7.2 现象到命令的判据表

| 现象 | 先看什么 | 判据与常见原因 |
| :--- | :--- | :--- |
| 链路完全不通 | `ethtool <dev>`、`ip link` | `Link detected: no` 或缺少 `LOWER_UP`，问题在物理层或对端 |
| 通但吞吐只有千兆 | `ethtool <dev>`、交换机侧 | 协商档位、线缆类别、模块型号三者之一不匹配 |
| 偶发丢包且延迟抖动 | `ethtool -S`、`-g` | `rx_missed_errors` 或单队列 drops 随流量上升，环深不够 |
| 大量 CRC 错误 | `ethtool -S`、`ethtool -m` | 收光功率异常或线缆劣化，先归因物理层 |
| 校验和全错 | `tcpdump -vv`、`ethtool -k` | 发送方向抓包点在硬件补算前，属于观测错位 |
| 抓到超大包 | `tcpdump`、`ethtool -k` | TSO 未切分或 GRO 已合并，按方向区分 |
| 聚合后单流还是慢 | `cat /proc/net/bonding/<bond>`、交换机 | 哈希策略与流数，单流不会跨成员 |
| 切换后短暂不通 | `dmesg`、交换机 FDB、`fail_over_mac` | 免费 ARP 未更新 FDB，或端口安全拦了 MAC 搬移 |
| bond 不切换 | `/proc/net/bonding/<bond>` 的 `MII Polling Interval` | 为 0 说明没配监控，链路断了也不会切 |
| 只有一个 CPU 收包 | `ethtool -l`、`-x`、`/proc/interrupts` | 队列数太少、间接表偏斜或中断亲和没配 |

## 第 8 章 反例、量级与落点

### 8.1 三个反例

第一个反例是认为 bond 能提高单条流的带宽。用四个万兆口做 `802.3ad`，跑 `iperf3 -c` 单流，测出来还是接近万兆，于是怀疑聚合没生效，开始查 LACP 状态、换哈希策略、换交换机端口。聚合是生效的，问题在于对方只有一个 TCP 连接。哈希把这一条连接固定在一个成员上，这是设计使然，不是缺陷。要验证聚合生效，应该跑多流（`iperf3 -P 8`）并观察各成员的计数是否都有增长。

第二个反例是看到 tcpdump 报校验和错误就认为网络坏了。发送方向这一屏几乎必然全红，因为它站在硬件动手之前。正确的做法是先确认方向与卸载状态，再看有没有真的重传、丢包、超时。把观测现象当成链路事实，会把人带到完全错误的方向。

第三个反例是在生产上把所有 offload 关掉"以防万一"。关掉之后 CPU 软中断占用上升、单包处理成本变高、吞吐下降，遇到小包密集的业务会直接表现为性能劣化。卸载带来的观测差异只在排障时需要消除，日常运行没有理由付这份代价。合理的做法是准备一段可复用的临时命令，抓完立刻恢复，并在变更记录里写清改了哪几项。

### 8.2 六对概念的判据

| 概念对 | 一句话判据 |
| :--- | :--- |
| 抓包所见与线上真实报文 | 抓包点之前硬件做过的事不会出现在抓包里，校验和、分段、标签三项最典型 |
| 硬件能力与内核意图 | `[fixed]` 是能力，`on`/`off` 是意图，`-K` 改的是后者 |
| bond 与 team | bond 纯内核、状态集中在 `/proc`；team 靠用户态守护进程，RHEL 10 已移除 |
| 冗余与带宽聚合 | 冗余看故障切换，聚合看多流总吞吐，单流速率永远不超过单成员 |
| VLAN 在 bond 之上与在成员口之上 | 用 LACP 只能建在 bond 之上，因为 LACPDU 不带标签 |
| MII 监控与 ARP 监控 | MII 看本地载波，ARP 看端到端可达，二者不能同时启用 |

### 8.3 量级判断

以下数字都是量级，不是承诺值，具体取决于硬件、驱动与内核版本。

| 项 | 量级 | 决定因素 |
| :--- | :--- | :--- |
| 关闭 TSO 后的 CPU 代价 | 与包数成正比上升 | 每个段都要过一次软件分段与协议栈处理，MSS 越小涨得越多 |
| active-backup 切换时间 | 百毫秒级 | `miimon` 加 `downdelay`，`miimon` 从 100 调到 1000 就变成秒级 |
| ARP 监控的故障判定 | 秒级 | `arp_interval` 乘以 `arp_missed_max`，默认 2 次 |
| 交换机 FDB 老化 | 数百秒量级 | 厂商默认值，常见 300 秒 |
| 环深调整的收益 | 突发丢包显著下降 | 带宽时延积与流量突发程度 |

### 8.4 落点

回到最初那个现场。tcpdump 说校验和错、说包有 64KB，两句话都是真的，但结论都落在观测点上，不在网络上。卸载把一部分协议栈工作挪到了硬件里，抓包点固定在硬件之前，于是"你看到的"与"线上发生的"之间出现了一道缝。这道缝不会因为换抓包工具而消失，只能通过关掉对应卸载、换抓包点、或者在心里按机制把差异折回去来消除。

链路聚合的落点类似。bond 提供的是一组取舍：要标准互通就选 `802.3ad` 并接受交换机配置成本，要零依赖就选 `active-backup` 并接受带宽只用一条，要在不能动交换机的前提下分摊一点带宽就接受 `balance-alb` 的 ARP 改写与 MAC 依赖。七种模式没有优劣排序，只有约束匹配。把"我要冗余"与"我要聚合带宽"当成同一件事，是这套机制被误用最普遍的起点。

## 参考资料

1. Linux 内核文档 *Linux Ethernet Bonding Driver HOWTO*（bonding.rst）— 七种模式的语义、交换机配合要求、`xmit_hash_policy` 的哈希公式、`fail_over_mac` 的三个取值、VLAN 支持与硬件地址的注意事项. https://www.kernel.org/doc/html/latest/networking/bonding.html
2. Linux 内核文档 *Team* — team 设备由用户态通过 libteam 驱动的一句话定义. https://www.kernel.org/doc/html/latest/networking/team.html
3. Linux 内核文档 *Segmentation Offloads* — TSO、GSO、GRO、UFO 废弃状态与 GSO 类型. https://www.kernel.org/doc/html/latest/networking/segmentation-offloads.html
4. Linux 内核文档 *Checksum Offloads* — `CHECKSUM_PARTIAL` 的约定，以及 IP 头校验和始终由软件计算. https://www.kernel.org/doc/html/latest/networking/checksum-offloads.html
5. Linux 内核文档 *Scaling in the Linux Networking Stack* — RSS、间接表、Toeplitz 哈希与 ntuple 过滤器. https://www.kernel.org/doc/html/latest/networking/scaling.html
6. Linux 内核文档 *Netdev features and how to get out from it alive* — 特性修正与依赖关系. https://www.kernel.org/doc/html/latest/networking/netdev-features.html
7. `ethtool(8)` — `-k`/`-K` 的特性名、`-S` 的标准统计分组、`-g`/`-G`、`-l`/`-L`、`-m`、`-T` 的官方定义. https://man7.org/linux/man-pages/man8/ethtool.8.html
8. `ip-link(8)` — `type bond` 与 `type bond_slave` 的参数. https://man7.org/linux/man-pages/man8/ip-link.8.html
9. Linux 内核源码 `include/linux/netdevice.h` — `GSO_MAX_SIZE`、`GSO_LEGACY_MAX_SIZE`、`GRO_LEGACY_MAX_SIZE` 与 `skb_gso_ok`、`netif_needs_gso`. https://github.com/torvalds/linux/blob/master/include/linux/netdevice.h
10. Linux 内核源码 `net/core/dev.c` — `validate_xmit_skb` 的软件分段顺序、`xmit_one` 中的抓包投递点、`netdev_fix_features` 的特性依赖. https://github.com/torvalds/linux/blob/master/net/core/dev.c
11. libpcap 源码 `pcap-linux.c` — 依据 tpacket 元数据重新插入 VLAN 标签的逻辑. https://github.com/the-tcpdump-group/libpcap/blob/master/pcap-linux.c
12. Red Hat 发行说明 *Deprecated functionality: Networking*（RHEL 9，teamd 与 libteam 弃用）与 *Removed features: Networking*（RHEL 10，二者移除）. https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/9/html/9.5_release_notes/deprecated-functionalities-networking ; https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/10/html/10.0_release_notes/removed-features-networking

---

> [!note] 思考题
> 1. 一台机器上 `tcpdump` 出向报文全部报校验和错误，但入向正常，最可能的三个原因是什么，验证顺序怎样安排？
> 2. 为什么关掉 `gso` 之后 TCP 大包依然存在，而关掉 `tso` 就恢复了？这两个开关在内核里的位置有什么不同？
> 3. 四个万兆口做 `802.3ad`，单条 TCP 流只能跑到万兆，这个结果能说明聚合配置有问题吗？
> 4. bond 切换成功后业务短暂不通，从免费 ARP、交换机 FDB 与老化时间三个角度解释这条链路。
> 5. 在不能修改交换机配置的前提下，你会在 `active-backup`、`balance-tlb`、`balance-alb` 之间怎么选，判据是什么？
> 6. 如果要把一条 VLAN 100 的链路同时做成双口冗余与带宽聚合，VLAN 设备与 bond 的叠放顺序该怎么定，为什么反过来不行？