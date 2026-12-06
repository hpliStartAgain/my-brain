---
title: "qdisc 与带宽控制——报文在出口排队的三种结构"
date: 2026-12-02
tags: [Linux, 网络, 性能优化, 故障排查]
keywords: [qdisc, tc, classless, classful, ingress, clsact, fq_codel, fq, tbf, netem, htb, ifb, mirred, txqueuelen, bufferbloat, CoDel, AQM, backlog, overlimits]
aliases: ["qdisc", "tc 限速", "HTB 配置示例", "ifb 入向限速", "tc qdisc show 解读"]
---

# 12 qdisc 与带宽控制——报文在出口排队的三种结构

**摘要：**

一台机器要把报文送上网卡，中间卡着一个可以被人为配置的环节：出口排队规则（queueing discipline，下称 qdisc）。内核在 `dev_queue_xmit` 里选好设备的发送队列，把报文交给该队列的 qdisc 入队，再由内核自己或驱动把报文取走交给 `ndo_start_xmit`。这一个环节决定了三件在日常排障里反复出现的事：报文要不要等、等多久、等不下的丢还是标。本篇先把这个生效点钉死，指出 qdisc 只作用于出口，入向在内核里没有可配置的队列，`ingress` 与 `clsact` 连入队出队函数都没有实现，只挂得住过滤器；随后辨析一对最常被混用的概念，`txqueuelen` 是队列能装多少，qdisc 是队列按什么规则装。中段给出全篇的主干分类：无类、有类、ingress 三类结构的形状差异与适用判据。接着逐个展开无类里真正值得用的四个（`fq_codel`、`fq`、`tbf`、`netem`），再把有类的 `htb` 拆成根 qdisc、类、叶子 qdisc 三层，讲清 `rate` 与 `ceil` 的保证与借用关系，并给出一份可直接照抄的配置与逐行解读。入向限速单独成章，用 `ifb` 的四步命令说明为什么不能直接给入向挂 `htb`，以及这条路要多付什么代价。最后落到两个判断：限速应该放在应用、主机、交换机还是云平台，以及 `tc` 限速并不等于带宽变小，它只是让包排队或丢弃，在 TCP 眼里是一次丢包。全篇的命令与参数以对应版本的 iproute2 man 页和内核源码为准，读数值时以本机输出为准。

---

## 第 1 章 一个包在出门前被谁拦下

### 1.1 三列的分工与本篇的位置

站内三条专栏的视角是错开的。`Linux/网络协议栈与IO` 讲 socket 编程与协议栈实现，也就是 `socket()` 到 DMA、`sk_buff`、`struct sock`、epoll、零拷贝与 TCP 调优；`云原生/云网络数据面与故障定位` 讲云上虚拟网络的数据面，OVS 与 OVN、VXLAN 与 Geneve、安全组与 metadata。本列站的是中间那一层：设备、转发与内核子系统。qdisc 正好在这一层的出口处，往上接路由与邻居的决定，往下接驱动的发送函数，往侧面接 netfilter 的出口钩子。

不重讲的部分只用一句话带过。TCP 状态机与拥塞控制的具体算法在 [[Linux/网络协议栈与IO/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化]]，软中断、NAPI 与 XDP 的实现细节在 [[Linux/网络协议栈与IO/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP]]，netfilter 钩子点在 [[Linux/网络原理与转发/08 netfilter 与 nftables——五个钩子点与它们挂的东西]]。本篇只回答两个问题：报文在哪一步进了队列，以及队列可以被配成哪几种结构。

### 1.2 从 dev_queue_xmit 到 ndo_start_xmit

内核里"发一个报文"这个动作，从协议栈出口收敛到一个函数 `dev_queue_xmit`（内部是 `__dev_queue_xmit`）。这个函数做四件事：先跑一遍出口侧的钩子（`sch_handle_egress` 与 netfilter 的 egress 钩子），再选发送队列（`netdev_core_pick_tx`，多队列网卡上按哈希或 XPS 决定用哪个硬件队列），然后取出该队列的 qdisc 并把报文交给它入队，最后由 qdisc 决定何时出队、出队后交给 `dev_hard_start_xmit`，再到驱动的 `ndo_start_xmit`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["路由 / 邻居子系统<br/>决定出口设备与下一跳"] --> B["dev_queue_xmit<br/>__dev_queue_xmit"]
    B --> C["出口钩子<br/>sch_handle_egress 与 netfilter egress"]
    C --> D["选发送队列<br/>netdev_core_pick_tx"]
    D --> E{"该队列有 qdisc 的<br/>enqueue 实现吗"}
    E -->|"有"| F["入队 enqueue<br/>q->enqueue"]
    F --> G["出队 dequeue<br/>__qdisc_run 内循环"]
    G --> H["dev_hard_start_xmit"]
    E -->|"没有（noqueue）"| H
    H --> I["xmit_one 逐个调用<br/>ndo_start_xmit"]
    I --> J["驱动 / DMA / 硬件队列"]
    G -.->|"设备忙或锁冲突时塞回队列"| F
```

这张图里有两条容易被忽略的分支。一条是虚线：`ndo_start_xmit` 返回忙、或者硬件队列被 `netif_stop_queue` 停住时，报文不会被丢弃，而是被塞回 qdisc 等待下一轮，这就是 `tc -s qdisc` 输出里 `requeues` 的来源。另一条是右侧的短路：设备的 qdisc 没有 `enqueue` 实现时，`__dev_queue_xmit` 直接跳到发送函数，报文压根不进队列。`lo`、`veth`、各类隧道设备都属于这一类，它们的 `ip link` 输出里 `qdisc` 一列显示 `noqueue`，正是这个短路的标记。

还有一个细节会推翻"每个包都要排一次队"的直觉。源码里有一条旁路（`TCQ_F_CAN_BYPASS`）：队列当前是空的、且能拿到无锁路径的执行权时，报文不入队，直接进 `sch_direct_xmit` 下发。也就是说，轻载时的发送路径上队列只是一个判断，重载时它才成为真正的排队点。

### 1.3 qdisc 只管出口，入向没有队列

`tc(8)` 的 man 页把三件事分得很清楚：整形（shaping）发生在出口，因为只有出口才可能让报文等；限速判定（policing）针对的是进来的流量，因为进来时你能做的只有放行、标记或丢弃；丢弃（dropping）两个方向都能做。这句话背后的实现差异比措辞更大。

看内核源码就明白了。`ingress` 与它的后继者 `clsact` 这两个 qdisc，在 `Qdisc_ops` 里注册了 `init`、`destroy`、`dump`，却既没有 `.enqueue` 也没有 `.dequeue`；它们的 `static_flags` 是 `TCQ_F_INGRESS`，全部功能就是一个过滤器块（`tcf_block`）。没有入队出队函数，意味着没有"存下来等一等"的能力，也就没有队列可以配长度、配规则。它们能做的只有一件事：在收包路径上被调用一次，让过滤器给出判决，判决结果是放行、丢弃，或者重定向到别的设备。

顺带说一句，收包路径上确实有排队的地方：NAPI 的轮询预算、每 CPU 的 backlog 队列、协议层的接收缓冲区，都会让报文等。但这些队列不归 `tc` 管，也没有"排队规则"可配，它们属于协议栈实现，细节在 [[Linux/网络协议栈与IO/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP]]。把"收包路径上有队列"和"入向有 qdisc 队列"混为一谈，是后面所有入向限速误判的起点。

所以 **qdisc 只管出口**，入向要限速，唯一的办法是把入向流量改造成出口流量：把包重定向到一个虚拟设备的出口，在那个出口上排队。这个虚拟设备就是 `ifb`，第 6 章整章讲它。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph EGRESS["出口侧：有队列，可以配规则"]
        Q1["root qdisc<br/>pfifo_fast / fq_codel / htb"] --> Q2["dequeue"]
        Q2 --> Q3["ndo_start_xmit"]
    end
    subgraph INGRESS["入口侧：只有钩子，没有队列"]
        R1["ingress 或 clsact"] --> R2["过滤器判决"]
        R2 -->|"放行"| R3["继续走收包路径"]
        R2 -->|"丢弃"| R4["kfree_skb"]
        R2 -->|"redirect"| R5["转给 ifb 的出口"]
    end
    R5 -.-> Q1
```

### 1.4 txqueuelen 与 qdisc 是两样东西

`ip link` 输出里 `eth0` 那一行通常带 `qlen 1000`，这个数字来自 `ip link set dev eth0 txqueuelen N`（内核属性 `IFLA_TXQLEN`），它是队列能装多少，不是队列按什么规则装。两者的关系可以用一句话概括：`txqueuelen` 只是 qdisc 某个参数的默认来源，**qdisc 才是规则本身**。

这个"来源"关系有明确的边界。`pfifo` 的 `limit` 默认值就是接口的 `txqueuelen`，`bfifo` 的 `limit` 默认是 `txqueuelen` 乘以 MTU，这两个 qdisc 的 man 页写得很直白。但换个 qdisc 这条关系就断了：`fq_codel` 的 `limit` 默认 10240 个包，`fq` 的 `limit` 默认 10000 个包，都由自己的参数决定，与 `txqueuelen` 无关。所以在挂 `fq_codel` 的设备上敲 `ip link set txqueuelen`，什么也不会发生——改的是一个没人读的数字。

还有一处更常被读错。`ip link` 的 `qlen` 列是设定值，不是当前占用；当前队列里堆了多少包、多少字节，要看 `tc -s qdisc show dev eth0` 输出里的 `backlog`。把 `qlen 1000` 当成"现在排了 1000 个包"，是读输出的第一类误判。

| 概念 | 来源 | 管什么 | 常见误读 | 怎么核实 |
| :--- | :--- | :--- | :--- | :--- |
| `txqueuelen` | `ip link` 属性 `IFLA_TXQLEN`，默认 1000 | 队列长度上限的默认来源，只对读它的 qdisc 生效 | 以为它等效于整个 qdisc 配置 | `ip link show dev eth0` 与 `tc qdisc show dev eth0` 对照 |
| qdisc | `tc qdisc` 挂在 `txq->qdisc` 上的对象 | 排队与调度规则，决定报文何时出队、丢还是等 | 以为它是长度参数 | `tc -s qdisc show dev eth0` |
| `qlen` 列 | 同 `txqueuelen` | 设定值，静态 | 当成当前占用量 | 与 `backlog` 对照 |
| `backlog` | `tc -s qdisc` 统计 | 当前队列占用的字节数与包数 | 与 `qlen` 混用 | `tc -s qdisc show` 输出 |

这四行的差别值得单独记一句：`qlen` 是上限的设定，`backlog` 是当前占用，`limit` 是某个具体 qdisc 自己的上限参数，三者可以互不相等。

---

## 第 2 章 一台设备上到底有几个 qdisc

### 2.1 一个出口根，一对可选钩子

每块网络设备在内核里有一到多个发送队列（`struct netdev_queue`），每个发送队列上挂一个根 qdisc；接收方向上没有 qdisc，只有一个可选的入口钩子。设备注册或 up 起来的时候，内核会给每个发送队列挂一个默认 qdisc（`attach_default_qdiscs`），选择的依据是 `net.core.default_qdisc`，取不到再用编译期默认值 `pfifo_fast`；设备若带 `IFF_NO_QUEUE` 标记，则挂 `noqueue`，报文不进队列。

所以"一个网卡一个 qdisc"是个简化说法，准确的说法是：一个发送队列一个根 qdisc，多队列网卡的根 qdisc 是 `mq`，`mq` 下面每个硬件队列再挂一个子 qdisc，子 qdisc 同样按默认值选。加上入口侧那个可选的 `ingress` 或 `clsact`，一台设备上同时存在多个 qdisc 对象是常态。

### 2.2 ip link 里 qdisc 那一列怎么读

`ip link` 每个设备一行的 `qdisc` 字段来自内核属性 `IFLA_QDISC`，它显示的是根 qdisc 的类型名，不是完整配置。这一列能提供的信息量其实不小：

| `ip link` 显示 | 含义 | 读到之后该做什么 |
| :--- | :--- | :--- |
| `qdisc noqueue` | 设备被标记为无队列，报文不进 qdisc 直接下发 | 不要在这里调 `txqueuelen`，改不动任何行为 |
| `qdisc pfifo_fast` | 三波段 FIFO，按 TOS 位分波段，内核编译期默认值 | 常见于没跑 systemd 调优脚本、或系统启动早期的环境 |
| `qdisc fq_codel` | 现代发行版的常见默认值 | 已在用主动队列管理，无需再挂一层 |
| `qdisc mq` | 多队列设备的根，下面每个硬件队列一个子 qdisc | 要限速得挂到子 qdisc 或换成 `mqprio`，直接改根不生效 |
| `qdisc htb` / `qdisc tbf` / `qdisc netem` | 有人手工配过 | `tc qdisc show dev eth0` 看完整参数与 handle |
| `qdisc ingress` / `qdisc clsact` | 入口侧有过滤器 | `tc filter show dev eth0 ingress` 看挂了什么动作 |

读这一列的目的是判断"这台机器上**有没有人在管出口**"。如果显示 `fq_codel` 或 `pfifo_fast`，说明是默认配置，没有人为干预；如果显示 `htb`、`tbf`、`netem`，说明有一套配置存在，此时所有关于带宽与延迟的观测都要先把这套配置算进去，否则会把人工整形造成的丢包与延迟当成链路故障。

### 2.3 多队列与 mq

现代网卡的发送队列数往往等于 CPU 核数或中断向量数，根 qdisc 因此是 `mq`——源码里的模块注释称它为多队列的占位调度器（classful multiqueue dummy scheduler）：它自己不做排队，只把每个硬件队列对应成一个子 qdisc，并在需要时把统计汇总上来。`tc qdisc show dev eth0` 在这种情况下会打印一行 `mq` 根，后面跟若干行子 qdisc。

这个结构解释了一个常见的困惑：在 `mq` 设备上给根挂 `htb`，限速往往"看起来生效但不准"。原因在于报文是按哈希分散到各个硬件队列的，每个子 qdisc 各自计数，而硬件队列之间没有共享的令牌桶；要让限速准确，要么把根换成一个能跨队列调度的 qdisc（需要设备只用一个发送队列），要么用 `mqprio` 之类的结构把带宽分配下沉到硬件队列的映射上。`mqprio` 的具体参数与硬件配合方式以对应内核与驱动文档为准，本篇不展开。

### 2.4 默认值从哪来，怎么在本机核准

默认 qdisc 有两层来源。编译期由内核配置决定，源码里 `default_qdisc_ops` 指向 `pfifo_fast`；运行期由 `net.core.default_qdisc` 这个 sysctl 覆盖，多数现代发行版的 systemd 会在 `sysctl.d/50-default.conf` 里把它设成 `fq_codel`。这个 sysctl 只影响此后新建的 qdisc，已经挂好的队列不会因为改它而变化，要生效得让设备重新挂一次（通常是 down 再 up，或者 `tc qdisc replace`）。

在本机核准的顺序是这样的：

```bash
# 1. 当前内核配置的默认值，以及发行版是否覆盖过
sysctl net.core.default_qdisc

# 2. 每块设备的根 qdisc 与入口钩子
ip link show
tc qdisc show

# 3. 某块设备的完整 qdisc 列表，含 mq 的子队列
tc qdisc show dev eth0
```

输出里的 `refcnt` 是该 qdisc 的引用计数，`parent` 是它在树里的位置，`handle` 是它的编号（形如 `1:` 或 `8002:`），这三项在配 `htb` 与写过滤器时都要用到。`tc qdisc show` 不带设备参数时会列出当前网络命名空间内的全部 qdisc，容器多的机器上输出很长，加设备名收窄。

---

## 第 3 章 三类结构：无类、有类、ingress

### 3.1 三条判据

`tc(8)` 把 qdisc 分成无类（classless）与有类（classful）两大类，再把 `ingress` 单列成特殊设备。要判断一个 qdisc 属于哪类，**看三条就够**，不必背名单。

第一条，能不能给报文分类。无类 qdisc 只有一个队列（或者一组内部哈希出来的流队列，但没有对外暴露的类），所有报文走同一条处理路径；有类 qdisc 有若干个 class，每个 class 可以有不同的参数，报文必须先被判定进哪个 class。

第二条，有没有子 qdisc。有类 qdisc 的每个 class 里还能再挂一个 qdisc，形成 qdisc 与 class 交替的树；无类 qdisc 里没有这个位置。

第三条，谁决定带宽。无类里的整形器（如 `tbf`）对所有报文一视同仁地令牌桶计量；有类里的调度器（如 `htb`）在不同 class 之间分配带宽与借用关系。这一条决定了你配的是"一条管道"还是"一组成比例的管道"。

### 3.2 三类的形状与代表

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph CLASSLESS["无类：一条处理路径"]
        C1["所有报文"] --> C2["单一 qdisc<br/>pfifo / fq_codel / tbf / netem"]
        C2 --> C3["dequeue"]
    end
    subgraph CLASSFUL["有类：qdisc 与 class 交替的树"]
        F1["所有报文"] --> F2["root qdisc<br/>htb / prio"]
        F2 --> F3["class 1:1<br/>rate 与 ceil"]
        F3 --> F4["class 1:10<br/>叶子 qdisc"]
        F3 --> F5["class 1:20<br/>叶子 qdisc"]
        F4 --> F6["dequeue 从某个类取"]
        F5 --> F6
    end
    subgraph ING["ingress：只有钩子"]
        I1["收到的报文"] --> I2["ingress 或 clsact<br/>无 enqueue 无 dequeue"]
        I2 --> I3["过滤器判决<br/>放行 / 丢弃 / redirect"]
    end
```

把三类的代表、能力与适用场景摊平，得到一张总表。表中的"能不能限速"指的是能不能让报文等，而不是能不能丢——三类都能丢。

| 类别 | 代表 qdisc | 能否分类 | 是否有子 qdisc | 主要能力 | 典型用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 无类 | `pfifo`、`bfifo`、`pfifo_fast`、`sfq` | 否 | 否 | 无状态 FIFO 或简单哈希分流 | 兜底、最小开销、无调优需求 |
| 无类 | `fq_codel`、`fq`、`codel`、`hhf` | 否 | 否 | 流公平 + 主动队列管理 | 默认出口队列，治 bufferbloat |
| 无类 | `tbf`、`netem` | 否 | 只有一个内层队列的位置 | 令牌桶整形、人为损伤 | 单条管道限速、测试注入延迟丢包 |
| 有类 | `htb`、`hfsc`、`prio`、`drr`、`qfq` | 是 | 是 | 分层带宽保证与借用、严格优先级 | 多业务共享出口、区分保障与尽力而为 |
| 有类 | `cbq` | 是 | 是 | 历史实现，已被 `htb` 取代 | 不建议新配置使用 |
| 特殊 | `ingress`、`clsact` | 否（过滤器可以分类） | 否 | 过滤、限速判定、重定向 | 入向过滤与把流量转给 `ifb` |

`tbf` 这一行需要额外说明。它的 man 页自己把它写作有类 qdisc，理由是它内部确实有一个子队列的位置（`10:1`），可以往里挂 `sfq` 之类的内层队列；但它只有一个这样的位置，不能按报文特征分流，所以工程上都当无类用。这个**分类只分一条**的性质，正是它和 `htb` 的分界线。

### 3.3 什么时候用哪类

判据落在"要不要按流量区分待遇"这一个问题上。答案是否定，就在无类里挑；答案是肯定，才需要树。

| 需求 | 该选的结构 | 不该选的结构 | 原因 |
| :--- | :--- | :--- | :--- |
| 只把出口速率压到某个值 | 无类的 `tbf`，或 `fq_codel` 配合上游限速 | 有类的 `htb` 只配一个类 | `htb` 单类等于一个更重的 `tbf`，多了树的开销没有收益 |
| 治延迟抖动与 bufferbloat | 无类的 `fq_codel` | `pfifo`、`pfifo_fast` | 后两者只做尾丢，队列满了才丢，延迟已经堆起来了 |
| 多业务共享一条出口，要保证各自下限 | 有类的 `htb` | `tbf` | `tbf` 无法表达"空闲带宽可以借给别人" |
| 严格优先级，谁高谁先走 | 有类的 `prio`，或 `htb` 加优先级参数 | `fq_codel` | 无类 qdisc 不认识业务优先级 |
| 测试弱网表现 | 无类的 `netem` | 抓包改包、应用层 sleep | `netem` 在队列层统一施加，覆盖面完整 |
| 限制进来的流量 | `ingress` 或 `clsact` 加 `ifb` | 任何挂到 `root` 的有类 qdisc | 出口 qdisc 改不了入向，见第 6 章 |

这张表的用法是先从行出发，不要从"我听说 htb 很强"出发。选错结构的代价不是性能，而是配置能挂上、现象却对不上：比如用单类 `htb` 去治延迟，配完发现延迟没降，因为问题不在带宽分配而在队列算法。

---

## 第 4 章 无类里值得用的四个

### 4.1 fq_codel：现代默认首选

要理解 `fq_codel` 为什么会成为默认值，得先说清它要解决的问题。一条链路的缓冲区如果比带宽乘以往返时延大很多，那么队列在被填满之前会先积压出可观的延迟；填满之前谁也不会丢包，发送端就不知道要减速，于是延迟一直堆到缓冲区见底才突然大量丢包。这个现象在 2010 年前后被 Jim Gettys 等人命名为 bufferbloat，家用路由器与运营商的深缓冲设备是重灾区。传统的 `pfifo` 与 `pfifo_fast` 在队列满之前什么都不做，正是这个问题的放大器。

`fq_codel` 由两部分拼成。前半是流公平队列：把报文按哈希分散到 1024 个流槽（`flows` 默认 1024），出队时在各流之间轮转，一条流占不满整个出口，新流优先于旧流；后半是 CoDel 主动队列管理：每个包入队时打一个时间戳，出队时算出它在队列里待了多久（sojourn time），如果这个停留时间持续超过 `target`（默认 5ms），并且已经持续了 `interval`（默认 100ms）这么久，就进入丢弃状态，按随后的节奏丢包，直到停留时间回落到 `target` 以下。CoDel 的目标不是把队列填满再丢，而是**在队列还浅时就丢**，给出减速信号，把延迟控制在一个往返时延量级的水平上。CoDel 的算法定义在 RFC 8289，`fq_codel` 的整体行为在 RFC 8290，两者都在 2018 年成为 RFC；而它在内核里落地要早得多，Linux 3.5 就有，作者是 Eric Dumazet。

它比 `pfifo` 好在三处，这三处也是"该不该换"的判据。第一，队列满之前就开始丢，延迟不会堆到几百毫秒。第二，丢包分散在不同流上，一条大流不会把整个出口的延迟拖起来。第三，默认开启 ECN 标记（`ecn` 是默认值），对端支持 ECN 时用标记代替丢弃，发送端提前减速而不用承受重传。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["报文入队"] --> B["打时间戳<br/>按哈希进流槽"]
    B --> C["出队时算 sojourn time<br/>当前时间减去入队时间"]
    C --> D{"持续超过 target<br/>且已过 interval"}
    D -->|"否"| E["正常出队"]
    D -->|"是"| F["进入丢弃状态<br/>按节奏丢包"]
    F --> G["发送端收到丢包信号<br/>拥塞窗口下降"]
    G --> H["到达速率下降<br/>sojourn time 回落"]
    H --> E
```

它的代价也要说清。`fq_codel` 是每个包都要做一次哈希与流查找、一次时间戳计算，比 `pfifo` 重；在纯转发的大流量设备上，这个开销会体现在软中断占用上。它的丢包策略对突发敏感：链路本身有突发（无线、共享上行、虚拟化环境的时间片调度）时，`target` 与 `interval` 的默认值可能过早触发丢包，表现为吞吐上不去。对这种链路，调大 `target` 或改用 `fq` 的 pacing 更合适，而不是简单地换回 `pfifo`。

`tc -s qdisc show dev eth0` 在 `fq_codel` 上的输出字段值得逐一看懂。下面这段是 man 页里的示例，字段名与顺序以本机 iproute2 版本为准：

```text
qdisc fq_codel 8002: dev eth0 root refcnt 2 limit 10240p flows 1024 quantum 1514
 target 5.0ms interval 100.0ms ecn
   Sent 428514 bytes 2269 pkt (dropped 0, overlimits 0 requeues 0)
   backlog 0b 0p requeues 0
    maxpacket 256 drop_overlimit 0 new_flow_count 0 ecn_mark 0
    new_flows_len 0 old_flows_len 0
```

| 字段 | 含义 | 读到它意味着什么 |
| :--- | :--- | :--- |
| `limit 10240p` | 硬上限，单位是包 | 超了就是尾丢，与 AQM 无关 |
| `flows 1024` | 哈希流槽数 | 流数超过它会撞槽，公平性下降 |
| `target` / `interval` | CoDel 的两个参数 | 延迟目标的量级由它们决定 |
| `dropped` | 真丢掉的包数 | 与 `ecn_mark` 一起看才准确 |
| `overlimits` | 超配额被整形的次数 | `fq_codel` 一般不动这个计数 |
| `requeues` | 因设备忙被塞回的包数 | 增长说明瓶颈在驱动或硬件队列 |
| `backlog` | 当前队列占用的字节与包数 | 长期大于零说明队列在被填满 |
| `maxpacket` | 见过的最大包长 | 判断 MTU 与 GSO 是否有异常 |
| `drop_overlimit` | 因超过 `limit` 而丢的包数 | 与 `dropped` 分开看，是容量问题 |
| `ecn_mark` | 被标记 ECN 而非丢弃的包数 | 非零说明对端支持 ECN，链路在配合 |
| `new_flows_len` / `old_flows_len` | 新流与旧流的当前队列长度 | 新流长期压过旧流说明哈希分布有问题 |

### 4.2 fq：按流排队，配合 pacing

`fq` 与 `fq_codel` 同源，取向不同：它不做主动队列管理，专注做按流排队与发送节流（pacing）。每个 socket 的包算一条流，出队时轮转，每条流有一个信用额度（`quantum` 默认 2 倍 MTU），新流初始额度更大（`initial_quantum` 默认 10 倍 MTU，为了让 TCP 的初始窗口能一次发完而不被延迟）。它还允许应用通过 `SO_MAX_PACING_RATE` 告诉内核这条连接想要的发送速率，内核据此给每个包算出队时间，从而在发送侧就把包间隔拉开。

这个机制在 Linux 4.20 之后演变成了 EDT（earliest departure time）：TCP 直接把出队时间写在 skb 上，`fq` 只按时间排序出队。所以 `fq` 的定位是"给本机发出的流量做平滑"，`maxrate` 可以给单条流设上限，`pacing` 默认开启。它不做丢包判定，队列满了（`limit` 默认 10000 包，`flow_limit` 默认每条流 100 包）就是丢。

它的适用面比 `fq_codel` 窄：纯转发场景的包不属于任何本地 socket，只能按哈希兜底（`orphan_mask` 默认 1023，用来防止伪造流的攻击把槽占满），此时流公平的价值打折。所以"默认队列该用谁"的答案在服务端是本机发送多，`fq` 也常见；在网关与路由器上则是 `fq_codel` 更通用。

### 4.3 tbf：限速的经典工具

令牌桶滤波（Token Bucket Filter）是最直白的整形器：桶里按 `rate` 匀速进令牌，报文按长度消耗令牌，令牌不够就排队等。它的三个参数构成一条完整的判据链，缺一个都配不对。

| 参数 | 含义 | 单位 | 设大了会怎样 | 设小了会怎样 |
| :--- | :--- | :--- | :--- | :--- |
| `rate` | 令牌进桶的速度，也就是目标速率 | 比特每秒等 `tc` 单位 | 限不住速，实际速率高于预期 | 限得过狠，业务跑不满 |
| `burst` | 桶的容量，瞬时可以用掉的字节数 | 字节 | 允许很大的突发，短时间超过 `rate` 很多 | 令牌攒不下，包被丢，反而限不住设计速率 |
| `latency` | 包在队列里最多等多久，与 `limit` 二选一 | 毫秒 | 队列变长，延迟变大 | 排队空间不足，突发时丢包 |

这三个参数的必填性又不一样。iproute2 里 `tbf` 的 `burst` 是必填项，漏写会直接报 `the "burst" parameter is mandatory`，并且 `limit` 与 `latency` 必须给一个；而 `htb` 的 `burst` 是可选的，不写时由 iproute2 按 `rate` 除以 HZ 加 MTU 算出来（见 5.3）。也就是说，`tbf` 把桶该多大的决定权完全交给使用者，这正是它最容易配错的地方；`htb` 给了个随速率缩放的默认值，容错空间更大。

`burst` 为什么设小了会"限不住速"，值得单独讲。桶容量决定了两次出队之间能攒多少令牌，而这个下限由内核的调度粒度决定：一个时钟节拍（jiffy，取决于 HZ）到来时能进的令牌数是 `rate` 除以 HZ，桶至少要装得下**一个节拍能进的令牌**。如果 `burst` 小于这个数，那么每节拍进来的令牌超过桶容量，多出来的部分被浪费，实际可用速率反而低于 `rate`，同时那些因为凑不满令牌而排队的包会在队列满后被丢。man 页给的判据是"最小缓冲区按 `rate` 除以 HZ 估算"（`htb` 的 `burst` 默认值也是这么算的，见 5.3），并给了两个具体量级：10mbit/s 的速率至少需要 10KB 量级的桶，才能在 Pentium 级机器上跑到设定值；`tc-htb(8)` 的注解里另有一组 10mbit 需要 12KB `burst` 的算法示例。这两个数字都来自具体硬件的年代，今天的机器 HZ 更高，需要的桶更小，但"桶容量要覆盖一个节拍能进的令牌"这个判据没有变。

`tbf` 的整形精度也受这个节拍约束。man 页的说法是：内核最小只能节流一个 jiffy，因此在 HZ=100 的机器上，逐包精确的整形上限大约在 1mbit/s 量级——一个节拍只能放一个包。现在的内核与时序设施让这个上限高得多，但机制仍在：速率越高，整形越接近"平均速率正确、毫秒级仍有突发"。所以拿 `tbf` 跑万兆出口并期待逐包精确，是预期设错了。

它的队列与内层队列还有一个细节：不挂内层 qdisc 时，`tbf` 的队列行为等同 `bfifo`；一旦挂了内层 qdisc，`limit` 与 `latency` 就失效，排队空间由内层 qdisc 决定。这个"挂了内层，参数就不管了"的特性，是配置完发现延迟不受控的常见原因。

### 4.4 netem：人为制造损伤

网络模拟器（Network Emulator）在队列层施加延迟、抖动、丢包、重复、乱序、限速与包损坏，用来在实验室复现真实链路。它的参数覆盖面很宽：`delay` 支持抖动与相关性，还能选 `uniform`、`normal`、`pareto`、`paretonormal` 几种分布；`loss` 支持独立随机丢包、四状态马尔可夫链（按突发刻画丢包）与 Gilbert-Elliot 模型，还能用 `ecn` 改成标记而不是丢弃；`corrupt`、`duplicate`、`reorder` 各有百分比与相关性参数；`rate` 按包长延迟来模拟固定带宽链路，可以附加每包开销；`seed` 让随机事件可复现。

它的典型用途是三类：验证超时与重传逻辑（加几百毫秒延迟、丢百分之一）、验证应用在弱网下的表现（抖动加乱序）、给压测制造不同网络条件。不该用的场景同样明确。第一，不要在生产出口上挂 `netem` 做"优化"——它只会让链路更差。第二，不要用 `netem` 代替交换机或链路的真实限速去做长期带宽管理，它按包长计算的速率精度受内核时钟粒度影响，man 页自己也提到会出现人为的突发压缩。第三，不要在同一个 qdisc 上叠加多种重排手段，man 页提示混合重排会导致意外结果；而且重排要生效必须已有延迟，延迟小于包间隔时看不到乱序。第四，它的参数存在 skb 的控制块里，与其他 qdisc 组合时可能不工作。

对 TCP 性能测试还有一条硬约束，man 页专门提了一句：由于 TCP Small Queues 之类的机制，想让 TCP 的测试结果接近真实，`netem` 应该挂在接收主机的入向侧（或接收端的 `ifb` 上），挂在纯发送侧时发送路径上的排队会掩盖它想模拟的效果。

---

## 第 5 章 有类：htb 的三层结构

### 5.1 三层：根 qdisc、类、叶子 qdisc

层次令牌桶（Hierarchical Token Bucket）把出口带宽切成一棵可嵌套的树。树上只有三种对象，理解它们的分工，配置就不会写错。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    R["root qdisc<br/>handle 1: default 10"] --> G["根类 1:1<br/>rate 1gbit ceil 1gbit"]
    G --> A["类 1:10<br/>rate 500mbit ceil 1gbit prio 2"]
    G --> B["类 1:20<br/>rate 300mbit ceil 1gbit prio 1"]
    G --> C["类 1:30<br/>rate 100mbit ceil 200mbit prio 3"]
    A --> A1["叶子 qdisc 110: fq_codel"]
    B --> B1["叶子 qdisc 120: fq_codel"]
    C --> C1["叶子 qdisc 130: pfifo"]
    F["过滤器<br/>按端口或标记指向某个类"] -.->|"命中则跳过 default"| B
    G -.->|"空闲带宽可借给子类，上限是 ceil"| C
```

第一层是挂在设备上的根 qdisc，类型 `htb`，带一个 `handle`（通常写 `1:`）与一个 `default`（未分类流量默认进哪个类）。第二层是类（class），每个类有自己的 `classid`、`rate`、`ceil`、`prio`、`quantum`、`burst`、`cburst`。第三层是类里的叶子 qdisc，默认是 `pfifo`，可以换成 `fq_codel`、`sfq`、`netem`，这也是把带宽分配与队列算法分开配置的地方——`htb` 负责"谁分到多少"，叶子 qdisc 负责"分到的这部分怎么排队"。

报文进来时，`htb` 从根开始逐层判定：先看挂在类上的过滤器有没有判决，有就按判决走；没有就留在当前节点入队；找到的若是没有子类的叶子，就进它的叶子 qdisc。源码里对层数设了上限，`TC_HTB_MAXDEPTH` 是 8，每层可供选择的优先级位是 8 个（`TC_HTB_NUMPRIO`），这两条限制在配深层嵌套前要心里有数。

### 5.2 rate 与 ceil：保证与上限

`rate` 是这个类及其子树"保证"能拿到的带宽，`ceil` 是它最多能拿到多少。两者的区别不是"下限与上限"这么简单，**关键在借用**：未指定 `ceil` 时它默认等于 `rate`，意味着这个类不参与借用，只用自己的配额；一旦把 `ceil` 设成大于 `rate`，当父类还有空闲带宽时，这个类就能超出 `rate` 往上借，借到 `ceil` 为止。

这一对概念的价值在于它描述的是"分配规则"而不是"限速规则"。用 `tbf` 给某个业务限速 100mbit，得到一条硬管道；用 `htb` 给同一个业务 `rate 100mbit ceil 1gbit`，得到的是"保底 100mbit，空的时候可以跑满出口"的待遇。前者是隔离，后者是共享，业务形态不同，选法不同。

| 配法 | 语义 | 适用业务 | 代价 |
| :--- | :--- | :--- | :--- |
| `rate` 等于 `ceil` | 硬隔离，只用自己配额 | 必须严格封顶的租户、要防挤占的备份流 | 出口有空闲也用不上，浪费带宽 |
| `ceil` 大于 `rate` | 保底加借用 | 绝大多数在线业务，忙时保底、闲时抢跑 | 借用在竞争时不可控，延迟可能抖动 |
| 所有子类 `rate` 之和小于出口 | 有预留 | 有明确的保障等级划分 | 出口有无法分配的碎片带宽 |
| 所有子类 `rate` 之和等于出口 | 无预留 | 简单、可预测 | 任何一类突发都会挤压其它类，靠 `ceil` 抑制 |

### 5.3 一份完整配置与逐行解读

下面这份配置把一块千兆出口切成三类：443 端口的业务保底 500mbit、可以借到满；8080 端口给内部调用保底 300mbit、可以借；剩余流量（`default 10` 兜底）保底 100mbit、最多 200mbit。三条 `rate` 之和是 900mbit，给根类留了 100mbit 的余量。命令按"根 qdisc、根类、子类、叶子 qdisc、过滤器"的顺序写，删的时候要倒着删。

```bash
# 1. 根 qdisc：1: 是 handle，default 10 表示没被过滤器命中的包进 1:10
tc qdisc add dev eth0 root handle 1: htb default 10

# 2. 根类：把物理出口的总量写进来，所有子类的 rate 之和不应超过它
tc class add dev eth0 parent 1: classid 1:1 htb rate 1gbit ceil 1gbit

# 3. 三个子类：rate 是保底，ceil 是借用上限，prio 是同层轮转的先后；burst 不写，用默认值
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

逐行读一遍。第一步建根，`default 10` 是兜底类的编号，**兜底类编号写错**的后果是所有未分类流量掉进一个不存在的类而被丢，配完立刻"断网"的现象多半出在这里。第二步建根类，写法上 `parent 1:` 指根 qdisc 本身，`classid 1:1` 是给它起名；根类的 `rate` 应等于物理出口带宽，写小了会让整棵树的总量被压住。第三步建子类，`prio` 只在同一层竞争时才起作用，数字小先被服务，它不是"严格优先"；这里故意不写 `burst`，因为 iproute2 会按 `rate` 除以 HZ 再加 MTU 算出一个默认值，量级与 `tbf` 的判据一致，手工写一个比它还小的数是最常见的自伤。`ceil` 决定借用上限，`quantum` 不写时按 `rate` 除以 `r2q` 推算。第四步给每个类挂叶子 qdisc，这一步必须做，因为默认的叶子是 `pfifo`，它在每个类内部仍会堆延迟；换成 `fq_codel` 才能让每个类内部也享受主动队列管理。第五步挂过滤器，`u32` 的匹配写法以 `tc-u32(8)` 为准，`0xffff` 是掩码，表示十六位全比；工程上更常见的做法是用 nftables 或 iptables 打 `fwmark`，再用 `fw` 分类器匹配标记，这样规则集中在一处管理。

不写 `burst` 而用默认值，是有依据的选择。iproute2 在解析 `class ... htb` 时，若没有显式给 `burst`，会按 `rate` 除以 HZ 再加上 MTU 计算（`cbuffer` 同理由 `ceil` 推出），源码里的注释说明这个算法就是为了保证桶不小于一个节拍能进的令牌、并且大于一个 MTU。这条默认与 `tc-tbf(8)` 给的判据同源，所以除非业务确实需要更大的突发，让它自己算比手写更稳；反过来说，手写一个远小于默认值的 `burst`（比如千兆出口写 `burst 10k`）会直接触发第 9 章那个反例。

验证的三条命令：

```bash
# 看根 qdisc 与各叶子 qdisc
tc -s qdisc show dev eth0

# 看每个类的分配、借用与丢弃
tc -s class show dev eth0

# 看过滤器是否命中了预期的类
tc filter show dev eth0 parent 1:
```

`tc -s class show` 在 `htb` 上的输出里，除了 `rate`、`ceil`、`prio`、`quantum` 这些配置值，还有几个只在 `htb` 上出现的统计：`lended` 是借给别人的量，`borrowed` 是从别人那里借来的量，`tokens` 与 `ctokens` 是两个令牌桶的当前余量（分别对应 `rate` 与 `ceil`）。这几个数合起来看，才能判断某条流是否在借用、是否被自己的配额卡住。字段名与顺序以本机 iproute2 版本为准。

### 5.4 htb 的 prio 与 prio qdisc 不是一回事

`htb` 的类有一个 `prio` 参数，`prio` 本身又是一个 qdisc 类型，两个名字撞在一起，含义差得很远。`htb` 的 `prio` 只在同一层的多个类之间决定轮转次序，数字小的先被尝试出队；由于 `htb` 本身是带令牌桶的轮转调度，优先级低的类不会因为优先级高的一直有包而彻底饿死——它仍有自己的 `rate` 保底。`prio` qdisc 则是另一种东西：它把队列固定分成若干波段（`bands` 默认 3），出队时严格按波段序号从 0 开始试，只有高波段没包时才看低波段，而它自己从不延迟报文，是一个纯调度器。

所以选型依据是"要不要保底"。要保底又要优先，用 `htb` 的 `prio` 参数；只要严格优先、不需要保底，用 `prio` qdisc；两者的组合也常见——`htb` 的类里挂一个 `prio` qdisc 作为叶子，用外层分配带宽、内层做严格优先。`prio` 的波段与 `priomap` 的关系（TOS 位映射到波段）在 `tc-prio(8)` 里有完整说明，映射表随版本可能不同，以本机 man 页为准。

### 5.5 htb 的边界

三条边界要提前知道。第一，`htb` 只作用于出口。挂在 `root` 上改的永远是发送方向，这一点与所有 qdisc 相同，第 6 章会讲清为什么入向必须绕道。第二，`htb` 支持把整形算法下推到硬件（`offload` 选项），但需要驱动与设备都支持；不支持时这个选项会失败，而不会静默降级——这一点对万兆以上的出口有意义，软件 `htb` 在极高包率下的每包开销会成为瓶颈。第三，`htb` 的精度同样受节拍约束，`tc-htb(8)` 的注解给了与 `tbf` 同源的分析：`ceil` 速率的上限取决于每个节拍能发多少 `burst` 字节。默认 `burst` 随 `rate` 一起缩放，所以单纯把 `rate` 调高不会被这条限制卡住；会踩坑的是手工指定了固定的小 `burst` 再去调 `rate`，速率越高越不达标。

---

## 第 6 章 入向限速：ifb 的四步

### 6.1 为什么不能在 eth0 的 ingress 上直接挂 htb

这个问题的答案在内核源码里，不在文档的口径里。`htb` 是一个有类的、需要出队循环的调度器：它的 `enqueue` 把包放进某个类的队列，它的 `dequeue` 从树上挑一个类取出一个包。要让这套逻辑运转，必须有人反复调用 `dequeue`，也就是 `__qdisc_run` 那个循环，而这个循环绑定在设备的发送队列上。

入口侧没有这个循环。`ingress` 与 `clsact` 的 `Qdisc_ops` 里既没有 `enqueue` 也没有 `dequeue`，它们的初始化函数甚至直接拒绝一切不是挂在 `TC_H_INGRESS`（`0xFFFFFFF1`，也就是 `parent ffff:fff1`）位置上的挂载。换句话说，这个位置上不存在可供有类 qdisc 接管的结构：没有类可挂，**没有队列可排**，也没有出队循环可驱动。

于是"在 ingress 上挂 htb"在命令层面有两种失败方式，两种都很常见。第一种是显式指定了入口父节点，命令直接报错，因为入口位置只接受过滤器，不接受有类 qdisc。第二种更隐蔽：漏写了父节点，敲成 `tc qdisc add dev eth0 root handle 1: htb`，命令成功，但改的是出口根 qdisc——你以为在限制进来的流量，实际限制的是发出去的流量，方向反了，现象自然对不上。这类配置在排查时表现为"限速配了，入向带宽没变，出口业务却慢了"，看到这个组合就该去 `tc qdisc show dev eth0` 确认 `htb` 挂在哪儿。

### 6.2 四步：把入向流量改造成出口流量

办法只有一个：把入向的报文重定向到一个虚拟设备的发送路径上，在那个设备的出口排队。这个虚拟设备是 `ifb`（Intermediate Functional Block）。四步命令如下，前两步准备设备与规则，后两步才让流量真正改道。

```bash
# 第 1 步：准备设备。ifb 模块默认建 2 个设备；也可以按需新建
modprobe ifb
# 新内核上也支持直接建：ip link add ifb0 numtxqueues 8 type ifb
ip link set dev ifb0 up

# 第 2 步：在 ifb 的出口上挂真正做限速的 qdisc
tc qdisc add dev ifb0 root handle 1: htb default 10
tc class add dev ifb0 parent 1: classid 1:1 htb rate 100mbit ceil 100mbit
tc class add dev ifb0 parent 1:1 classid 1:10 htb rate 100mbit ceil 100mbit
tc qdisc add dev ifb0 parent 1:10 handle 110: fq_codel

# 第 3 步：在 eth0 上挂入口钩子。clsact 同时提供 ingress 与 egress 两个钩子
tc qdisc add dev eth0 handle ffff: clsact

# 第 4 步：把 eth0 的入向流量重定向到 ifb0 的出口
tc filter add dev eth0 ingress u32 match u32 0 0 action mirred egress redirect dev ifb0
```

第四步里的 `u32 match u32 0 0` 是"匹配所有报文"的写法，等价于无条件命中；较新的 iproute2 也可以写成 `matchall` 分类器。`mirred` 的 `egress` 指的是报文出现在目标设备的哪个方向：这里要求它出现在 `ifb0` 的出口方向，于是它必须经过 `ifb0` 的出口 qdisc，第 1 步挂的 `htb` 才有机会让它排队。**方向参数必须对齐**，写成 `ingress redirect dev ifb0` 就绕过了 `ifb0` 的出口队列，限速不会生效。

要按源地址、端口区分不同来源，就在第 1 步之后加更多类与过滤器，把它们挂在 `ifb0` 的类树上，匹配条件写在 `eth0` 的入口过滤器里只做"要不要重定向"的判断。还有一种更常见的分工：`eth0` 上的过滤器只负责把流量整批重定向，所有细分策略都在 `ifb0` 的树上做，这样策略集中、好维护。

### 6.3 机制的真相：包被"伪装"成 ifb 的入向

看一眼这几步在内核里到底发生了什么，才能解释清楚代价从哪来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["eth0 收到报文<br/>收包路径 __netif_receive_skb_core"] --> B["ingress 钩子<br/>sch_handle_ingress 跑过滤器"]
    B -->|"判决 redirect"| C["mirred 动作<br/>tcf_mirred_forward 调 dev_queue_xmit"]
    C --> D["报文进入 ifb0 的出口<br/>走 ifb0 的 htb 与叶子 qdisc"]
    D --> E["ifb0 的 ndo_start_xmit<br/>ifb_xmit"]
    E --> F["塞进每队列的 rq 队列<br/>调度 tasklet"]
    F --> G["tasklet 里 netif_receive_skb<br/>报文重新进入收包路径"]
    G --> H["此时它是以 ifb0 为入口<br/>收到的报文，继续走协议栈"]
    B -->|"判决放行"| H
    B -->|"判决丢弃"| I["kfree_skb"]
```

关键在最后一跳：`ifb_xmit` 并不把报文交给硬件，而是塞进每个队列的接收队列，由一个 tasklet 调用 `netif_receive_skb` 把它重新送回收包路径。所以 `ifb` 的"发送"在效果上等价于"从这块虚拟设备收进来"。这个设计让重定向后的报文既能先经过 `ifb` 的出口队列，又能以"收到了一个包"的身份继续走协议栈，本机转发与本地投递都不受影响。

`ifb` 还做了两处保护。它的发送函数只接受确实被重定向过来的包（检查 skb 的重定向标记与入口设备号），否则直接丢弃并计数，避免有人把它当普通网卡用；它的队列长度是 32 而不是常见的 1000，这个数字来自驱动源码里的 `TX_Q_LIMIT`，队列满了就停住发送队列，压力回传给上游。

### 6.4 mirror 与 redirect 的区别

`mirred` 动作的两个方向词容易混：`egress` 与 `ingress` 指报文出现在目标设备的哪个方向，`mirror` 与 `redirect` 指对原报文的处理。**`mirror` 是复制，`redirect` 是偷走**：前者让原报文继续走自己的路，后者让原路径上不再有它。用 `mirror` 接到 `ifb` 上，你会得到"原流量照常通过，`ifb` 上还多一份副本"的效果，限速只作用在副本上，对真实流量毫无影响——这是最典型的配置失效方式，配置全对、命令全成功、现象就是没有。

`mirror` 也有正确用途：把流量复制到一块 `dummy` 设备或专门的镜像口做分析，man 页里的示例就是把 icmp 复制到 `dummy0` 上抓包。判断该用哪个，问一句"原报文还要不要继续走"就够了。

两条限制要记住。内核把重定向的嵌套层数限制在 4 层以内，防止环路；不要把流量从一个 `ifb` 再重定向到另一个 `ifb`，`tc-mirred(8)` 明确写了这样做会导致报文全部被丢。同设备同方向的重定向会被内核直接拒绝，这是环路保护的一部分。

### 6.5 入向限速的代价

第一层代价是路径变长。原本一个包从 `eth0` 收进来直接走协议栈，现在多了一次 `dev_queue_xmit`（含 `ifb0` 的 qdisc 入队出队）、一次 tasklet 调度、一次 `netif_receive_skb`，也就是收发路径各多走一遍的量级。包率越高这笔开销越明显，万兆线速下只用软件 `ifb` 做入向限速很容易先把 CPU 吃满，而不是先把带宽限住。

第二层代价是有效性问题。限的是"别人发给你的流量"，当这些包到达 `eth0` 时，它们已经在路上了：发送端的拥塞窗口已经按它以为的带宽涨过了，链路上的设备也把突发放出来了。你能做的只有当它们到得比配置快时丢包，**只能丢，不能挡**，让上游的 TCP 通过丢包感知到降速。这意味着入向限速对 TCP 是"丢包驱动的间接限速"，生效需要几个往返时延；对 UDP 则纯粹是丢包，没有反馈回路，速率由发送端决定，你这边只能丢。

第三层代价是诊断变复杂。抓包的位置、统计的口径都会因为多了一次重定向而改变，`eth0` 上的计数与 `ifb0` 上的计数不再对应同一批包。排查时需要三个位置一起看：`eth0` 的入口过滤器统计、`ifb0` 的 qdisc 统计、以及两端设备的 `ip -s link`。抓包看到的是重定向之前还是之后，属于 [[13 抓包与故障定位——抓不到包说明什么]] 的范围；抓不到包的原因里，入口重定向是最常见的一类。

---

## 第 7 章 限速该在哪做

### 7.1 四个层次

限速这件事可以在四个完全不同的位置上做，做到的效果与代价差得很远。

| 层次 | 由谁执行 | 能管住的范围 | 主机侧可见性 |
| :--- | :--- | :--- | :--- |
| 应用层 | 应用自己 sleep、令牌桶或分块发送 | 只有这条应用自己的流量 | 完全可见，能精确到单连接 |
| 主机 qdisc | 本机内核的出口队列或 `ifb` | 这台机器进出两个方向的全部流量 | 完全可见，有 `tc` 计数器 |
| 交换机与路由器 | 网络设备的队列与策略 | 一条链路或一个端口上的全部流量 | 只能看设备计数，主机侧看不到 |
| 云平台带宽控制 | 平台实现，用户不接触队列 | 实例或网卡的整体带宽 | 只能看到结果，看不到丢包点 |

应用层最准，因为发送速率的决定权就在发送方，没有任何排队与丢包；但它只对自有应用有效，第三方组件、系统调用、协议栈自身的流量一概管不住。主机 qdisc 覆盖面完整，能管住这台机器的所有出口流量，代价是每包都要过一遍队列逻辑，而且只在这台机器上是权威——多台机器同时发包时，瓶颈可能在交换机上，主机的限速只是把问题挪了个位置。交换机与路由器上做是最有效的，既不占主机 CPU，又能按端口与队列真限，但需要网络设备的控制权，且排障时主机侧看不到丢包发生在哪里。云平台的带宽控制最省事，代价是完全不可见：你只能看到带宽被压住了，看不到包在哪一层被丢，也没有 `tc` 的计数器可看。

### 7.2 怎么选

从四个问题出发，答案基本就定了：要限谁、精度要求多高、CPU 预算多少、有没有网络设备的控制权。

| 判据 | 应用层 | 主机 qdisc | 交换机与路由器 | 云平台带宽控制 |
| :--- | :--- | :--- | :--- | :--- |
| 要限的流量是自己的应用 | 首选 | 可用 | 不必要 | 不必要 |
| 要限的流量混杂、来源不明 | 管不住 | 首选 | 可用 | 可用 |
| 精度要求到单连接 | 可以 | 类级可以，流级靠哈希 | 通常不行 | 不行 |
| 主机 CPU 紧张、包率很高 | 开销最小 | 开销最大 | 开销在设备上 | 开销不可见 |
| 有网络设备控制权 | 不需要 | 不需要 | 首选 | 不需要 |
| 需要看到丢包发生在哪一层 | 完全可见 | 完全可见 | 只能看设备计数 | 不可见 |
| 多租户或跨机器统一策略 | 逐应用改 | 逐机改 | 一处生效 | 平台侧配置 |

这张表最常被用错的一行是"精度要求到单连接"。主机 qdisc 的流级精度取决于 qdisc 能否按流分流：`fq`、`fq_codel` 按哈希分流，哈希碰撞会让两条流共用一个槽；`htb` 只能按过滤器命中的类区分，同一类里的连接共享配额。要真做到单连接限速，只有应用层自己控速最可靠。

### 7.3 用 tc 限速不等于带宽变小

**限速不等于带宽变小**，这是本篇最需要纠正的直觉。`tc` 做的事情是让报文等或者丢，它不改变链路的物理能力，也不改变内核协议栈的发包逻辑。区别在于对端的感受：一个 100mbit 的链路被 `tbf` 限到 10mbit，TCP 连接看到的不是"带宽变成 10mbit"，而是"发出去的包有一部分消失了"。TCP 的拥塞控制把丢包解释为拥塞信号，于是减小拥塞窗口、降低发送速率、触发重传；最终吞吐会稳定在某个低于 10mbit 的水平上，因为丢包本身也消耗带宽。用 UDP 传同样的流量，你看到的是直接的丢包率，应用要么自己实现重传与速率自适应，要么就接受数据缺失。

理解这一点的实际价值有两处。第一，评估限速效果时不要只看"带宽有没有降下来"，要看丢包率、重传率与延迟，否则限速限出了业务超时还找不到原因。第二，选择限速手段时要区分"整形"与"丢弃"：整形（`tbf`、`htb`）让包等，代价是延迟；丢弃（`police`、`ingress` 上的过滤器）让包消失，代价是重传。前者适合对延迟不敏感但对完整性敏感的流量，后者适合本来就允许丢的流量。

---

## 第 8 章 qdisc 与拥塞控制的交互

### 8.1 丢包是一个信号

TCP 的拥塞控制靠丢包与延迟变化来判断链路状态，具体算法在 [[Linux/网络协议栈与IO/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化]]。qdisc 处在丢包的产生端，于是它直接参与了这个反馈回路。

最朴素的做法是尾丢（tail drop）：队列满了，新来的包丢。问题是队列什么时候满由缓冲区大小决定，而深缓冲区意味着延迟先堆起来、堆到几百毫秒之后才丢。这段时间里发送端以为链路畅通，继续加窗，接收端看到的是越来越迟到的数据。等丢包终于发生，所有共享这条队列的连接会同时看到丢包、同时减窗，链路上出现一段空闲，然后同时加窗——这就是全局同步。

主动队列管理（AQM）的取向是反过来：不等队列满，在延迟还没堆起来时就丢，让发送端早点减速。CoDel 用停留时间做判据，`red` 用平均队列长度做判据，`pie` 用排队延迟的积分做判据，目标都一样。

| 对比项 | 尾丢（`pfifo`、`pfifo_fast`） | 主动丢（`fq_codel`、`codel`） |
| :--- | :--- | :--- |
| 丢弃时机 | 队列满 | 停留时间持续超过目标 |
| 队列深度 | 会被填满，延迟高 | 维持在目标附近，延迟低 |
| 丢包是否集中 | 集中在队列满的时刻 | 分散在不同流、不同时刻 |
| 对突发流量的容忍 | 高，靠缓冲区吸收 | 低，突发可能被误判 |
| 多流竞争时的公平性 | 无，先来的占满队列 | 有，按流轮转 |
| 调参需求 | 只需调队列长度 | 需要按链路特性调 `target` 与 `interval` |

### 8.2 为什么限速之后吞吐反而更低

这个现象在限速配置里极其常见：配了 100mbit，实际只能跑到 40mbit。原因通常是**三件事叠加**，而且都能从 qdisc 的参数里找到证据。

第一是令牌桶容量不足。`tbf` 的 `burst` 与 `htb` 类的 `burst` 小于一个节拍能进的令牌量时，令牌被浪费，可用速率低于设定值，同时排队的包因为凑不满令牌而超时被丢。证据是 `tc -s qdisc` 或 `tc -s class` 里的 `dropped` 在涨，而平均速率明显低于 `rate`。

第二是队列长度不足。令牌桶后面那段队列（`latency` 或 `limit`，或内层 qdisc 的 `limit`）如果只够装几毫秒的流量，任何突发都会立刻溢出，`tbf` 于是变成"丢包器"。证据是 `backlog` 长期贴着上限、`dropped` 与突发同步增长。加大 `latency` 会好一些，代价是延迟。

第三是丢包与拥塞控制的相互作用。上面两条造成的丢包会被 TCP 当成拥塞，窗口一降，吞吐下降；窗口恢复需要时间，而限速本身又把恢复速度压得更慢。三者叠加，结果就是"限得越狠，实际跑得越低，丢包还越多"。反过来看，如果 `dropped` 几乎为零、`overlimits` 在涨、`backlog` 稳定在低位，说明队列在正常工作，此时吞吐不达标的原因在别处，不该继续在 qdisc 上调。

### 8.3 ECN：不丢包也能减速

ECN 的思路是不丢包，改在 IP 头里打一个标记，让接收端把这个信号回传给发送端，发送端据此减窗。`fq_codel` 默认开启 `ecn`，`netem` 的 `loss` 也支持 `ecn` 变体。它的收益很明显：没有重传，没有因为重传造成的额外带宽消耗，延迟控制的效果与丢包版本相当。

它的前提是对端也支持并把标记回传，路径上任何一跳把带 ECN 标记的包丢掉或清掉标记，这套机制就退化回丢包。所以在混合环境里，ECN 的实际效果因路径而异，`ecn_mark` 计数在涨但吞吐没有变化，往往说明标记没有走完一个往返，发送端根本没收到反馈。

---

## 第 9 章 排查：三个观测点与反推表

### 9.1 第一个观测点：tc -s qdisc show dev eth0

这个命令回答"队列层面发生了什么"。输出分成两段：一段是配置（`limit`、`target`、`interval`、`flows` 等），一段是统计（`Sent`、`dropped`、`overlimits`、`requeues`、`backlog` 以及各 qdisc 特有的字段）。`pfifo(8)` 的 man 页对通用格式有一句关键说明：被丢弃、未被发送的包只出现在括号里，不计入 `Sent`，所以 `Sent` 与 `dropped` 是两套独立的计数，不能相减得出"应该发出多少"。

读这一段的顺序是：**先看丢还是等**，也就是 `dropped` 与 `overlimits` 的比例，判断是丢还是等；再看 `backlog` 是否长期大于零，判断队列是否在被填满；最后看 `requeues` 与 `maxpacket`，判断瓶颈是在驱动侧还是在队列侧。`requeues` 持续增长意味着报文反复被塞回队列，通常是硬件发送队列被停住（驱动来不及取包），这时问题不在 qdisc 配置，而在网卡队列、中断与 NAPI，方向要转到 [[Linux/网络协议栈与IO/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP]] 与 [[11 网卡特性与链路聚合——offload、bond 与 ethtool 读数]]。

### 9.2 第二个观测点：tc -s class show dev eth0

这个命令只在有类 qdisc 上有意义。它回答"哪个类在借用、哪个类被自己的配额卡住"。`htb` 的每个类会打印 `lended`（借出去的量）、`borrowed`（借进来的量）、`tokens` 与 `ctokens`（`rate` 与 `ceil` 两个令牌桶的余量），以及该类范围的 `Sent`、`dropped`、`overlimits`。

判读方式是横着比：如果某个类的 `borrowed` 长期为正、`tokens` 经常见底，说明它在靠借用跑；如果 `overlimits` 在该类上持续增长而 `borrowed` 为零，说明它被自己的 `rate` 卡住了，要么调大 `rate`，要么把不该进这个类的流量分出去。如果某个类的 `dropped` 在涨而其它类不动，先看它的叶子 qdisc 的 `limit`，再看它的 `burst` 是否过小。

### 9.3 第三个观测点：ip -s link show eth0

这个命令给出设备层的收发计数，其中 TX 段的 `dropped` 是排查限速时最该看的一列。它聚合了出口链路上被丢弃的包，包含队列放不下而被丢的部分。它的口径随内核版本与统计位置有差异，不能与 `tc` 的 `dropped` 一一对应，两者对照着看才有意义：`tc` 的 `dropped` 在涨而 `ip -s link` 的 TX `dropped` 不动，说明丢包发生在 qdisc 里且未被计入设备统计；反过来只有设备统计在涨，说明丢包发生在 qdisc 之前，比如出口钩子里的 netfilter 规则或设备本身没准备好。

各版本 `iproute2` 打印的列名与顺序略有差别，典型形状是 `RX: bytes packets errors dropped missed mcast` 与 `TX: bytes packets errors dropped carrier collsns` 两组，字段含义以本机输出与 `ip-link(8)` 为准。

### 9.4 从计数反推问题

**四个计数的组合**能覆盖大部分现场。把 `dropped`、`overlimits`、`backlog`、`requeues` 放在一起，问题基本能被定位到某一层。

| 现象组合 | 说明什么 | 下一步看什么 |
| :--- | :--- | :--- |
| `dropped` 涨，`overlimits` 不涨 | 超过队列容量被尾丢，qdisc 没有在做整形 | `limit`、`txqueuelen`、突发是否超出预期 |
| `overlimits` 涨，`dropped` 很少 | 超配额被整形延迟，不是丢包 | 属正常工作状态，改看延迟与 `backlog` |
| `backlog` 长期大于零 | 队列持续被填满，瓶颈在出口 | 队列是否过深、是否需要 AQM、上游是否真限住了 |
| `requeues` 涨 | 报文被反复塞回，设备侧来不及取 | 网卡队列、中断与 NAPI、offload 设置 |
| `drop_overlimit` 涨，`ecn_mark` 为零 | 是容量不足的尾丢，不是 AQM 起作用 | 调 `limit` 或查出流量突发的来源 |
| `ecn_mark` 涨，`dropped` 很小 | AQM 在用标记代替丢弃 | 对端是否回传了 ECN，否则标记无效 |
| `tc` 无丢弃，`ip -s link` 的 TX `dropped` 涨 | 丢在 qdisc 之前或之外 | 出口钩子的 netfilter 规则、设备状态 |
| 所有计数都干净但速率不达标 | 瓶颈不在本机 qdisc | 上行链路、交换机、云平台带宽限制 |

### 9.5 三个反例

第一个反例是在 ingress 上直接挂 `htb`。命令要么报错，要么悄悄改成了出口根 qdisc，配置全对、现象全错。判据很简单：`tc qdisc show dev eth0` 里如果 `htb` 挂在 `root` 上而不是 `parent ffff:fff1` 上，它一定作用在出口；要作用在入口，必须有 `clsact` 或 `ingress` 加 `mirred` 重定向到 `ifb`，再在 `ifb` 的出口上做整形。

第二个反例是把 `tbf` 的 `burst` 设得太小。典型配置是 `rate 1gbit burst 10k`：按 man 页给的判据，1gbit 在 HZ=100 的机器上每个节拍要进 10mbit 也就是约 1.25MB 的令牌，10KB 的桶只能覆盖其中一小部分，实际速率远低于设定值，而且丢包不断。判据是先按 `rate` 除以 HZ 估一个下限，再按业务能容忍的突发量往上加，通常落在 MTU 的几倍到几十倍之间，具体值以实测为准。

第三个反例是把 `tc` 限速理解成"平滑降速"。它不是把 100mbit 变成 10mbit，而是让包等或者丢：整形器的效果是延迟增加，丢弃型限速的效果是丢包与重传。对 TCP 表现为吞吐下降加上延迟抖动，对 UDP 表现为丢包率上升。如果业务对丢包敏感而对延迟宽容（比如文件传输），选整形；如果对延迟敏感而对少量丢包容忍（比如实时音视频），选丢弃并让它自己降码率；如果两者都敏感，那么限速这个手段本身就不合适，该换容量或换链路。

---

## 参考资料

1. `tc(8)` man 页（iproute2）：qdisc、class、filter 三段式语法，整形在出口、限速判定在入口的划分，`ingress` 的定义
2. `tc-htb(8)` man 页：`rate`、`ceil`、`burst`、`cburst`、`quantum`、`r2q`、`default` 的语义与借用关系，以及节拍对 `ceil` 的约束
3. `tc-tbf(8)` man 页：`rate`、`burst`、`latency`、`limit`、`peakrate`、`mpu` 的语义，"`burst` 至少为 `rate` 除以 HZ"的判据与 1mbit/s 整形上限的来历
4. `tc-fq_codel(8)` man 页与 RFC 8289、RFC 8290：`limit`、`flows`、`target`、`interval`、`ecn`、`memory_limit` 的默认值，`tc -s qdisc` 输出字段，以及 `target` 与 `interval` 取值的推导
5. `tc-fq(8)` man 页：`limit`、`flow_limit`、`initial_quantum`、`maxrate`、`pacing`、`orphan_mask` 与 EDT 的关系
6. `tc-netem(8)` man 页：`delay`、`loss`、`corrupt`、`duplicate`、`reorder`、`rate`、`slot`、`seed` 的参数，以及关于 TCP 测试应挂在接收侧的说明
7. `tc-pfifo(8)` man 页：`pfifo` 与 `bfifo` 的 `limit` 与 `txqueuelen` 的关系，`tc -s qdisc` 输出中 `Sent` 与 `dropped` 的计数口径
8. `tc-prio(8)` man 页：`bands`、`priomap` 与波段优先的出队规则，强调它不延迟报文
9. `tc-mirred(8)` 与 `tc-actions(8)` man 页：`mirror` 与 `redirect` 的语义，`ingress` 与 `egress` 两个方向参数，`ifb` 重定向的完整示例与"不要从 `ifb` 重定向到 `ifb`"的限制
10. iproute2 源码：`tc/q_htb.c`（未指定 `burst` 时按 `rate` 除以 HZ 加 MTU 计算默认值）、`tc/q_tbf.c`
11. 内核源码：`net/sched/sch_generic.c`（默认 qdisc、`attach_default_qdiscs`、`sch_direct_xmit`）、`net/core/dev.c`（`__dev_queue_xmit`、`__dev_xmit_skb`、`sch_handle_ingress`）、`net/sched/sch_ingress.c`（`ingress` 与 `clsact` 的 `Qdisc_ops` 没有 `enqueue`/`dequeue`）、`net/sched/sch_htb.c`、`net/sched/sch_mq.c`、`net/sched/act_mirred.c`、`drivers/net/ifb.c`
12. `include/uapi/linux/pkt_sched.h`（`TC_H_INGRESS`、`TC_H_MIN_INGRESS`、`TC_H_MIN_EGRESS`、`TC_HTB_MAXDEPTH`、`TC_HTB_NUMPRIO` 的取值）与 systemd `sysctl.d/50-default.conf`（`net.core.default_qdisc` 的发行版覆盖）

---

> [!note] 思考题
> 1. `mq` 根 qdisc 下每个硬件队列各有一个子 qdisc，那么"给这块网卡限速 1gbit"这件事，挂在哪个位置才能让八个硬件队列共享同一个上限？
> 2. `ifb` 的队列长度是 32，而 `eth0` 是 1000。把入向流量重定向到 `ifb` 时，这个 32 会不会成为新的丢包点，它和你配的 `htb` 参数谁先起作用？
> 3. `fq_codel` 的 `target` 默认 5ms 是按往返时延量级选的。如果这条链路的基线 RTT 是 200ms，把 `interval` 保持在 100ms 会发生什么？
> 4. `mirror` 到 `ifb` 的配置能完整跑通、所有计数器都在涨，但入向速率毫无变化。如果只看 `tc -s qdisc show dev ifb0`，能不能发现这是一份无效配置？
> 5. 一台机器出口限速 100mbit，`tc -s qdisc` 显示 `dropped` 与 `overlimits` 都很小，但业务侧观测到的吞吐只有 40mbit。除了 qdisc，还有哪些位置可能已经在限速？