---
title: "netfilter 与 nftables——五个钩子点与它们挂的东西"
date: 2026-12-02
tags: [Linux, 网络, 故障排查]
keywords: [netfilter, nftables, iptables, NF_INET_PRE_ROUTING, 钩子点, 表与链, NF_IP_PRI, conntrack, iptables-nft, br_netfilter]
aliases: ["netfilter", "nftables", "五钩子点", "iptables 表与链", "iptables-nft"]
---

# 08 netfilter 与 nftables——五个钩子点与它们挂的东西

**摘要：**

一台 Linux 机器上，报文能走的路只有三条：进本机、经过本机、从本机发出。netfilter 在每条路上埋了几个固定的检查点，iptables 与 nftables 只是往这些点上挂规则的两种方式，把框架和工具分开，一半的困惑就没了。本文先画出一条报文从进来到出去的完整路径，标出五个钩子点，说明 `PRE_ROUTING` 之所以能改路由、`POST_ROUTING` 之所以改不了路由，原因都在于它们相对路由判决的位置；再给出 iptables 五张表与五个钩子的完整映射、同一钩子上多张表按优先级数值排队的机制，以及 nat 表只对连接首包生效的原因与后果。这两条物理规律决定了 DNAT 与 SNAT 各自能做什么、不能做什么，也决定了"改了规则不生效"的一多半现象。第三部分讲 nftables 真正改变了什么：一套工具管所有协议族、链的类型与钩子由使用者自己定义、规则可以用集合表达，随后辨析 `jump` 与 `goto`、`accept` 是不是终局，以及兼容层 `iptables-nft` 与 `iptables-legacy` 并存时的两个坑。末尾是"包被谁拦了"的四步定位法、四种顺序错误的典型，以及规则规模与匹配代价之间的量级判断。

---

## 第 1 章 五个固定的检查点

### 1.1 先分清框架与工具

1998 年，Rusty Russell 与几位内核开发者提出一个通用包处理框架的构想，项目起名 netfilter，两年多后随 Linux 2.4（2001 年）进入主线。这个框架要做的事只有一件：在协议栈的若干关键位置预埋回调，让后注册的模块能在这些位置看到包、改包、决定包的生死。框架只规定"在哪儿拦"，不规定"拦下来用什么规则"。

iptables 是第一批使用者，它把"表加链加规则"这套模型架在框架上；nftables 是十几年后的第二批，换了一套模型（Linux 3.13，2014 年合入）。两代工具共用同一个框架：钩子基础设施、连接跟踪、NAT 引擎、日志与用户态队列都是框架的组件，换掉的只是包的分类框架。所以今天在一台机器上同时看到 `iptable_nat` 加载和 `nft list ruleset` 有输出，并不矛盾，它们各自往同一批钩子上注册了自己的处理函数。

真正属于内核、属于框架的东西，是钩子点本身。对 IPv4 与 IPv6 来说，这样的点有五个，名字由内核头文件定义，顺序固定：

- `NF_INET_PRE_ROUTING`：包刚进协议栈，还没做路由判决
- `NF_INET_LOCAL_IN`：判决结果是"发给本机"
- `NF_INET_FORWARD`：判决结果是"转发出去"
- `NF_INET_LOCAL_OUT`：本机进程发出的包
- `NF_INET_POST_ROUTING`：马上要离开本机

`raw`、`mangle`、`nat`、`filter`、`security` 这五张表则是 iptables 引入的软件抽象，它们不是内核里的"点"，而是若干规则的集合，注册时各自挑一个或几个钩子挂上去。nft(8) 手册在讲规则集求值时有一句话把这个区别说得很干脆：表只是 nftables 用来组织规则集的概念，与规则集的求值无关。换句话说，包在钩子上被求值的是链，表只是把链分了个组。**钩子点属于内核，表属于工具**，先把这两层分开，后面的映射关系才不会读成一团。

这一列关注的是设备、转发与内核子系统这一层。同一个网络问题，三个专栏的切入点不同：`Linux/网络协议栈与IO` 从 socket 编程与协议栈实现往下挖，讲 `sk_buff`、`struct sock`、epoll 与零拷贝，以及 NAPI、软中断、XDP 的实现；本列从设备与转发往下挖，讲 netdev、网桥、邻居、路由、netfilter、命名空间这一整套子系统；`云原生/云网络数据面与故障定位` 站在云上虚拟网络的数据面，讲 OVS、VXLAN、安全组这些上层组装。

| 专栏 | 视角 | 本篇涉及的部分 |
| :--- | :--- | :--- |
| `Linux/网络协议栈与IO` | socket 编程与协议栈实现 | 只借用"包从 NAPI 上来"这个前提，不展开实现 |
| `Linux/网络原理与转发` | 设备、转发与内核子系统 | 五个钩子点、表链映射、nftables 模型、规则排查 |
| `云原生/云网络数据面与故障定位` | 云上虚拟网络数据面 | 安全组与 Service 的 DNAT 如何落在这些钩子上，不展开语义 |

### 1.2 一条报文的三条路

理解五个钩子点最快的办法是先把报文分成三类，而不是从背名字开始。第一类，目的地是本机某个地址：包从网卡上来，进 `PRE_ROUTING`，路由判决发现目的地址落在本机的 `local` 表里，于是走 `LOCAL_IN`，交给 socket。第二类，目的地是别的机器，本机充当路由器：同样先进 `PRE_ROUTING`，判决发现目的地址不在本机，且 `ip_forward` 为 1，于是走 `FORWARD`，最后从 `POST_ROUTING` 出去。第三类，本机进程自己发的包：从 `LOCAL_OUT` 出发，路由判决在 `LOCAL_OUT` 钩子返回之后才做，然后走 `POST_ROUTING` 出网卡。

还有第四类，容易被忽略：本机发给本机。一个进程连自己的地址，包从 `LOCAL_OUT` 出去，`POST_ROUTING` 之后发现目的地在本地，于是从 `lo` 设备回环，重新进一次 `PRE_ROUTING` 与 `LOCAL_IN`。iptables(8) 在讲与 ipchains 的差别时专门点了这件事：每个包只经过 `INPUT`、`FORWARD`、`OUTPUT` 三个链中的一个，但 lo 上的回环流量会同时经过 `INPUT` 与 `OUTPUT`。这句话的意义超出命令手册，它解释了一类常见误判——`PREROUTING` 的计数器莫名其妙地涨，而外面并没有流量进来。

| 报文去向 | 依次经过的钩子 | 典型场景 |
| :--- | :--- | :--- |
| 发往本机 | `PRE_ROUTING` → `LOCAL_IN` | ssh 登录、本机端口探测 |
| 经过本机转发 | `PRE_ROUTING` → `FORWARD` → `POST_ROUTING` | 路由网关、容器跨主机、NAT 出口 |
| 由本机发出 | `LOCAL_OUT` → `POST_ROUTING` | `curl` 外网、本机服务回包 |
| 本机发给本机 | `LOCAL_OUT` → `POST_ROUTING` → lo → `PRE_ROUTING` → `LOCAL_IN` | 本机访问自身地址、回环 Service |

### 1.3 五个点上的判断

把三条路合到一张图上，五个点的位置和各点的分叉就清楚了。图中标注的是判定发生在钩子之后还是之前，这是全篇最需要看清的一处细节。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["网卡收包<br/>ip_rcv"] --> P["PRE_ROUTING<br/>路由判决之前"]
    P --> D{"查 FIB<br/>目的地址归谁"}
    D -->|"本机地址"| L["LOCAL_IN"]
    D -->|"他机地址<br/>ip_forward=1"| F["FORWARD"]
    D -->|"他机地址<br/>ip_forward=0 或查不到路由"| X["丢弃<br/>IpInAddrErrors / NoRoute"]
    L --> S["上送 socket"]
    O["本机进程<br/>socket 发送"] --> LO["LOCAL_OUT"]
    LO --> R{"查 FIB"}
    R --> Q
    F --> Q["POST_ROUTING<br/>路由已定，即将出网卡"]
    Q --> W["出网卡"]
    Q -.->|"目的地址在本机：lo 回环"| P
    style P fill:#44475a,stroke:#ff79c6
    style Q fill:#44475a,stroke:#ff79c6
    style L fill:#44475a,stroke:#50fa7b
    style F fill:#44475a,stroke:#50fa7b
    style LO fill:#44475a,stroke:#50fa7b
```

这张图有一个容易看漏的地方：`PRE_ROUTING` 与 `LOCAL_OUT` 都在路由判决之前，`FORWARD`、`LOCAL_IN`、`POST_ROUTING` 都在判决之后。内核的实现与这个顺序是严格对应的——`ip_rcv` 把包挂到 `PRE_ROUTING` 上，钩子链跑完才调用 `ip_rcv_finish` 做路由查找；本机发出的包先过 `LOCAL_OUT` 钩子，`ip_local_out` 之后才由 `ip_output` 与路由结果继续往下走。判断一个规则能不能改路由，看的就是它挂在**判决之前还是之后**。

### 1.4 PRE_ROUTING 在判决之前，所以 DNAT 能改路由

这是五个点里最有实际价值的一条。DNAT 做的是改目的地址，而路由判决依赖目的地址，所以 DNAT 必须发生在判决之前，否则改完地址之后内核还按老地址转发，包就废了。`PRE_ROUTING` 正好在这个位置：一个发往 `203.0.113.5:80` 的包进来，在 `PRE_ROUTING` 上被 DNAT 成 `10.0.0.10:80`，接下来的路由查找（这条判决链的细节见 [[Linux/网络原理与转发/05 路由表与转发决策——FIB、最长前缀与 ip route get]]）按 `10.0.0.10` 进行，查到内网网卡，包被送进 `FORWARD` 链，`FORWARD` 里看到的目的地址已经是 `10.0.0.10`。

这个机制解释了两件事。其一，为什么 `FORWARD` 链里的规则要按"DNAT 之后的地址"写，而不是按外部看到的地址写；其二，为什么 DNAT 目标不可达时，现象是"包进来了但出不去"，而不是"DNAT 没生效"。计数器上也分得清：`nat` 表 `PREROUTING` 链的计数涨，说明 DNAT 匹配了；`FORWARD` 链对应规则不涨，说明新目的地址没有匹配到放行规则，包在 `FORWARD` 的默认策略上被丢。

反过来，如果一条 DNAT 规则挂在 `FORWARD` 上，它不会改变路由。内核在 `FORWARD` 之后不再重新查路由（除非规则本身要求重路由），改掉的目的地址只会让包带着新的目的地址出去，下一跳和出网卡还是按旧地址选的，到了二层很可能直接没人应答。这是 iptables 里"DNAT 只能写在 `PREROUTING`、`OUTPUT` 与 nat 表的 `INPUT`"的原因，不是约定，是位置决定的。

### 1.5 POST_ROUTING 是最后一道，所以 SNAT 不影响路由

`POST_ROUTING` 在路由判决之后、出网卡之前。SNAT 改的是源地址，而源地址在路由判决里只用于选源地址（`src` 字段），选完之后就固定下来了，所以 **SNAT 不改路由**，它只改回程地址。这正是 SNAT 应该放的位置：先按目的地址把路选好，最后再把"回信的地址"换成出口地址。

这里有一个容易含糊的地方。SNAT 之后，回程包的目的地址是 NAT 后的外部地址，本机得能把它改回去，靠的是 conntrack 里记下的映射，而不是"反过来的 SNAT 规则"。也就是说，SNAT 的正确性依赖连接跟踪，而连接跟踪的确认动作恰好也发生在 `POST_ROUTING` 的最后一刻（优先级 `INT_MAX`）。顺序是：`POST_ROUTING` 上先过 `mangle`，再过 `nat` 的 SNAT，最后连接跟踪把这条新连接写进表里。写进表之后，这条连接的地址映射就固定了，后续包不再查 `nat` 表的规则。

`POST_ROUTING` 之后内核还会做分片、neighbor 解析、qdisc 排队，这些都不再是 netfilter 的职责。`tc` 的 egress 与 netfilter 的 `POST_ROUTING` 谁先谁后，nft(8) 手册给过一个对称的说法：ingress 方向 netfilter 在 `tc` 之上，egress 方向 netfilter 在 `tc` 之前，这样两侧的顺序互为镜像，NAT 与其他改包操作才不会打架。

### 1.6 本机发出与本机接收各自经过哪几个点

把两条最常见的单机路径单独列出来，是因为排查时最容易把它们的顺序记错。

本机收：`PRE_ROUTING` → `LOCAL_IN`。只经过两个点。`FORWARD` 与它无关，`POST_ROUTING` 也无关。所以"我在 `FORWARD` 里加了放行规则，为什么本机端口还是不通"这个问题本身就不成立——本机收的包压根不走 `FORWARD`。

本机发：`LOCAL_OUT` → `POST_ROUTING`。同样两个点。发出去的包不走 `PREROUTING`、不走 `LOCAL_IN`（除非目的地在本地，走了 lo 回环那一次）。这条路径的坑在 1.4 节的反面：只把 DNAT 写在 `PRE_ROUTING`，本机进程发起的连接根本碰不到它，因为它第一次做路由判决时只经过 `LOCAL_OUT`。第 5 章会把这个现象单独拆开讲。

### 1.7 五个之外的两个入口

五个钩子是 IP 层的入口，但内核后来还加了两个更早或更晚的入口，值得知道名字，不至于看到陌生的 `hook` 关键字就慌。

一个是 `ingress` 钩子，挂在设备收包之后、`PRE_ROUTING` 之前。`netdev` 家族从 Linux 4.2 起支持它，`inet` 家族从 Linux 5.10 起支持它（nftables 侧对应 0.9.7）。它的价值在于"早"：包还没做分片重组、还没进 IP 层就能被处理，适合做 DDoS 清洗或负载均衡的前置过滤。它的代价同样是"早"：分片包在这里还没重组，匹配 `udp dport` 这类四层字段只对未分片包或首片有效。

另一个是 `egress` 钩子，方向对称，挂在三层处理之后、`tc` egress 之前，`netdev` 家族从 Linux 5.16 起支持（nftables 侧 1.0.1）。它和前者的共同点是必须绑定具体设备——`ingress` 与 `egress` 的链配置里少 `device` 参数，`nft` 会直接报错。

`ingress` 钩子的编号在内核里是 `NF_INET_INGRESS`，排在五个经典钩子之后；`egress` 是后来单独加的回调，它的常量定义与挂载位置以对应内核版本的头文件为准。它们不改变"五个固定检查点"这个心智模型，但改变了"最早能在哪里拦"的答案。具体支持情况随内核与 nftables 版本变化，落地前以对应版本文档为准。

---

## 第 2 章 iptables：五张表挂在五个点上

### 2.1 五张表的来历

iptables 的表不是一次设计齐的，而是逐个长出来的，知道这个顺序，就能明白每张表的定位为什么不同。

`filter` 是最早也最主要的一张，管放行与丢弃，对应 `INPUT`、`FORWARD`、`OUTPUT` 三条内建链。`nat` 紧随其后，它的出现把"地址改写"从包过滤里拆了出来——iptables 之前那一代工具把伪装与过滤混在一个链里，规则写起来互相干扰，拆开之后职责清楚：`nat` 只在连接的第一个包上被查一次。`mangle` 更晚一点，用来做专门的包头改写（TOS、TTL、mark），它在 2.4.17 时只有 `PREROUTING` 与 `OUTPUT` 两条链，2.4.18 之后补齐到五个点。mark 这一项单独值得留意：它不改报文的任何字段，只是给包贴一个标签，供策略路由与 `tc` 后续使用，`ip rule` 按 `fwmark` 分流的具体写法见 [[Linux/网络原理与转发/06 策略路由与多路由表——rule 与 table 什么时候才用得上]]。

`raw` 是为了给连接跟踪开一个"豁免窗口"而加的，它注册的优先级比 conntrack 更高，因此能在连跟踪都还没开始的时候决定"这个包不要跟踪"。`security` 服务于 SELinux 一类的强制访问控制，它排在 `filter` 之后，先让自主访问控制的规则生效，再让强制访问控制的规则生效。

这个来历说明了一件事：表是按"功能"切分的，不是按"位置"切分的；而钩子点是按"位置"切分的，不是按功能切分的。两套切法交叉，才有了映射关系。第 1 章说的那对概念，落到工程上就是这个交叉表。

### 2.2 完整的映射表

下面这张表把 iptables 官方手册里的信息收拢成一张矩阵。行是表，列是钩子，格子里写的是该表在该钩子上的链名与该表在这一段注册的优先级。

| 表 | PRE_ROUTING | LOCAL_IN | FORWARD | LOCAL_OUT | POST_ROUTING | 优先级 | 主要用途 |
| :--- | :--- | :--- | :--- | :--- | :--- | ---: | :--- |
| `raw` | `PREROUTING` | — | — | `OUTPUT` | — | −300 | 连接跟踪豁免 |
| `mangle` | `PREROUTING` | `INPUT` | `FORWARD` | `OUTPUT` | `POSTROUTING` | −150 | 改 TTL、TOS、mark |
| `nat`（目的改写） | `PREROUTING` | `INPUT` | — | `OUTPUT` | — | −100 | DNAT、REDIRECT |
| `filter` | — | `INPUT` | `FORWARD` | `OUTPUT` | — | 0 | 放行与丢弃 |
| `security` | — | `INPUT` | `FORWARD` | `OUTPUT` | — | 50 | SELinux 安全标记 |
| `nat`（源改写） | — | — | — | — | `POSTROUTING` | 100 | SNAT、MASQUERADE |

这张表里有两个容易被读漏的信息。

第一个是 `nat` 出现了两行，**同一张表注册了两次**：`PREROUTING`、`INPUT`、`OUTPUT` 三条链挂在 −100（改目的地址），`POSTROUTING` 挂在 100（改源地址）。所以"nat 表在第几优先级"这个问题没有单一答案，取决于问的是哪条链。`INPUT` 链是较晚加入的，只处理"发往本机且是连接首包"的包，用途是把外部地址改成本机内部的某个地址。

第二个是 `filter` 只有三条链。它不挂在 `PRE_ROUTING` 与 `POST_ROUTING` 上，所以任何"在 `PREROUTING` 里写 filter 规则"的想法都不成立——`PREROUTING` 上根本没有 `filter` 的链。想在 `PREROUTING` 拦包，只能用 `raw`、`mangle`、`nat` 三个表里的 `DROP`，而这三个表的主职都不是过滤，语义上不干净，维护上也容易被后来者忽略。

### 2.3 同一钩子上多张表的执行顺序

一个钩子上可以挂多张表，它们按注册时给出的优先级数值从小到大执行。数值来源是内核头文件 `include/uapi/linux/netfilter_ipv4.h` 里的 `NF_IP_PRI_*` 常量，iptables 各表在注册时用的就是这批常量，所以看到 −300、−150、−100、0、50、100 这组数，就知道是谁在用。

| 钩子 | 执行顺序（从左到右） | 说明 |
| :--- | :--- | :--- |
| `PRE_ROUTING` | 分片重组 −400 → `raw` −300 → conntrack −200 → `mangle` −150 → `nat` DNAT −100 | 先决定是否跟踪，再改包，最后做目的地址改写 |
| `LOCAL_IN` | `mangle` −150 → `nat` INPUT −100 → `filter` 0 → `security` 50 → conntrack 确认 | 过滤在 NAT 之后，所以看到的是改写后的地址 |
| `FORWARD` | `mangle` −150 → `filter` 0 → `security` 50 | 三个表，顺序即优先级 |
| `LOCAL_OUT` | `raw` −300 → conntrack −200 → `mangle` −150 → `nat` OUTPUT −100 → `filter` 0 → `security` 50 | 本机发出的包在 DNAT 之后再过滤 |
| `POST_ROUTING` | `mangle` −150 → `nat` SNAT 100 → SELinux 225 → conntrack 确认 | 先改包，再改源地址，最后确认连接 |

有个流传很广的简化说法把顺序记成"raw → mangle → nat → filter → security"。这句话在 `PREROUTING` 与 `LOCAL_OUT` 这两个钩子上是对的，但它会让人误以为这就是全局规律。真实规律是**按数值升序**，所以 `POST_ROUTING` 上 `mangle`（−150）在 `nat` 的 SNAT（100）之前，`LOCAL_IN` 上 `nat` 的 INPUT（−100）在 `filter`（0）之前。记数值比记口诀可靠，因为数值是内核里的常量，口诀是人的转述。

需要强调的是，表之间没有"谁覆盖谁"的关系。`mangle` 在 −150 改了一个字段，`filter` 在 0 看到的就是改过的值；`nat` 在 −100 改了地址，`filter` 在 0 就按新地址匹配。这是流水线，不是投票。

### 2.4 内建链、自定义链与策略

链有两种。内建链由表的模块在加载时创建，名字固定（`INPUT`、`FORWARD` 之类），每条内建链都挂在某个钩子上，并且有一个策略。自定义链用 `iptables -N` 创建，名字随意，**自定义链没有钩子**，也没有策略——它只能被其他链用 `-j` 跳进去，或者用 `-g` 跳过去。

这个区别带来一个高频错误：建了一条自定义链，往里写了几条规则，然后忘了在其他链里跳它。这条链永远看不到包，计数器永远是 0，而 `iptables -L` 会把它照常列出来，看起来一切正常。判断方法很直接：`iptables -L` 的自定义链段落如果所有规则的 `pkts` 都是 0，先怀疑没有被引用，而不是怀疑规则写错。

`RETURN` 的行为也值得单独说清楚。在内建链里命中 `RETURN`，等价于"这条链到此为止，回到调用它的地方"；如果内建链本身没有调用者，`RETURN` 就落到链尾，由策略决定命运。在自定义链里命中 `RETURN`，回到调用它的那条规则之后的下一行继续。策略则只属于内建链，取值只有 `ACCEPT` 与 `DROP` 两种，执行时机是"链里所有规则都走完且没有命中终止动作"。第 5 章会把策略与 `-j DROP` 的差别单独拆开。

### 2.5 nat 表只对首包生效

`iptables(8)` 对 `nat` 表有一句关键的描述：这张表在一个"创建新连接"的包经过时被查询。nft(8) 手册说得更白：`nat` 类型的链只有连接的第一个包会真正走一遍，它的规则通常用来定义新建的那条 conntrack 条目的细节。

机制上是这样：一个包进 `PRE_ROUTING`，conntrack 先于 `nat` 在 −200 运行，为它创建一条连接条目并把状态标成 `NEW`；`nat` 的钩子在 −100 运行，只在条目还未确认、属于首包的时候才去遍历 `nat` 表的规则，命中后把"要改成什么"写进连接条目里；后续属于同一条连接的包进到同一个钩子时，`nat` 的钩子直接按条目里记着的映射做地址转换，**首包之后不再查规则**。所以第 2、第 3、第 N 个包也经过了那个钩子，但没有查你的规则。下图把首包与后续包的差别画在一起，两个分支在同一个钩子处分叉：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["首包到达 PREROUTING"] --> B["conntrack -200<br/>建条目，状态 NEW"]
    B --> C["nat -100<br/>遍历 nat 表规则"]
    C --> D["映射写进连接条目"]
    D --> E["路由判决<br/>按改写后地址"]
    E --> F["后续包到达同一钩子"]
    F --> G["按条目直接改写<br/>不遍历规则"]
    G --> H["nat 计数不增长"]
    style C fill:#44475a,stroke:#ff79c6
    style G fill:#44475a,stroke:#50fa7b
    style H fill:#44475a,stroke:#ff5555
```

这个机制有四个可以直接观察到的后果。

其一，`nat` 表的计数器统计的是首包，它反映的是新建连接的多少，而不是包数。拿它和 `filter` 表里同样的包计数去比，是不成立的比较。

其二，改了 `nat` 规则，已经建立的连接不受影响。原因不在"规则没生效"上：这些连接的映射早就写死在 conntrack 条目里了。要让新规则对旧连接生效，得删掉旧条目，让连接重建。定向删除用 `conntrack -D` 加上匹配条件，整表清空用 `conntrack -F`，后者会打断机器上所有跟踪中的连接，属于生产事故级别的操作。

其三，把流量 `NOTRACK` 掉之后，`nat` 对它失效。没有连接条目，就没有地方记映射，也就无从改写。

其四，`nat` 表的规则只能看到首包，所以拿它做"每个包的过滤"必然错。`nat` 是改写引擎，不是过滤器。

连接跟踪本身的状态机、表项结构与表满丢包，见 [[Linux/网络原理与转发/09 conntrack——连接跟踪、NAT 与表满]]，这里只用到"映射记在条目里"这一个事实。

### 2.6 在机器上看见这些结构

结构看不见就只能靠猜，所以先把三条命令的输出读法固定下来。第一条看规则与命中计数：

```bash
iptables -t filter -L INPUT -n -v --line-numbers
```

输出分两段。第一段是链头，形如 `Chain INPUT (policy ACCEPT 1234 packets, 98765 bytes)`，括号里是策略与"落到策略上的计数"。第二段是规则表，六列的含义依次是：`pkts` 与 `bytes` 是这条规则匹配到的包数与字节数，`target` 是动作，`prot` 是协议，`opt` 是选项标记，`in` 与 `out` 是进出接口（`*` 表示任意），最后两列是源与目的。数值默认带 `K`/`M`/`G` 后缀，要看精确值加 `-x`。

这里有个真实的坑：**不加 `-v` 就看不到匹配条件**。手册里的原话是"确切的规则在你使用 `-v` 或 `iptables-save` 之前是被抑制的"。所以 `iptables -L` 打出来一屏 `ACCEPT all -- 0.0.0.0/0 0.0.0.0/0`，看起来每条都长得一样，因为端口、状态这些条件根本没显示。

第二条看顺序：

```bash
iptables -t filter -S INPUT
```

`-S` 输出的是 save 格式，也就是"能把这条规则原样加回去"的形式，顺序就是链里的真实顺序。`-P INPUT DROP` 是策略，`-A INPUT ...` 是规则，从上往下读就是匹配顺序。想知道"为什么这条规则没命中"，先看它在 `-S` 输出里的位置，比看 `-L` 的表格快得多。

第三条看整张表的全貌：

```bash
iptables-save -t nat
```

输出以 `*nat` 开头、`COMMIT` 结尾，链名前的 `:` 后面跟的是策略与计数器初值。这份输出可以喂给 `iptables-restore`，也是排查"规则是不是被别的系统重写"最好的快照——`docker`、`kube-proxy`、`firewalld` 都会改这张表，比对两次 `iptables-save` 的差异，比读规则本身更快定位是谁动的手。

---

## 第 3 章 nftables 变了什么

### 3.1 换掉的是分类框架

nftables 在 Linux 3.13（2014 年）合入主线。它的定位从一开始就不是"给 iptables 换个语法"，而是换掉 netfilter 的包分类框架：钩子基础设施、连接跟踪、NAT 引擎、日志与用户态队列全部保留，被替换的是"规则怎么存、怎么匹配、怎么下发给内核"这一层。

旧模型的问题出在四个地方。其一，每个协议族一套工具：`iptables` 管 IPv4、`ip6tables` 管 IPv6、`arptables` 管 ARP、`ebtables` 管网桥，四套规则各写一遍，双栈机器上两边的规则集很容易漂移成两个不同的世界。其二，表与链的绑定写死在每个表的独立内核模块里，`filter` 表一定有三条链、一定挂在三个点上，用不上也要付代价，想自定义结构只能靠跳来跳去的自定义链。其三，规则是纯线性的，一条规则匹配一个值，几百个 IP 要写成几百条规则。其四，更新规则是"读全表、改一行、写回全表"，并发写的窗口里存在不一致，`iptables` 为此要靠 `/run/xtables.lock` 加锁。

nftables 的应对是把规则集变成一个可编程的虚拟机：规则被编译成字节码在内核里执行，表是一个纯粹的组织概念，链由使用者显式创建并指定类型、钩子、优先级，表达式与集合让一条规则可以匹配多个值，整份规则集通过一次 netlink 事务原子替换。

### 3.2 表、链、规则：链才有类型与钩子

nftables 的层级是三层：地址族下的表（`table`）是容器，里面放链、集合、映射与有状态对象；链（`chain`）是规则的容器，分两类；规则（`rule`）由表达式（匹配）与语句（动作）组成。

关键在链的分类上，**只有基链带类型与钩子**。基链（base chain）带类型、钩子与优先级，是包进入规则集的入口，`nft` 的语法把它写在一对花括号里；常规链（regular chain）不带这些属性，自己不接收任何流量，只能被 `jump` 或 `goto` 调用。这与 iptables 正好相反：iptables 是"先有表，表自带链，链自带钩子"，nftables 是"先有表，你自己造链，造的时候指定挂在哪"。

```bash
nft add table inet filter

# 基链：类型 filter、挂 input 钩子、优先级 filter（0）、默认策略 drop
nft 'add chain inet filter input { type filter hook input priority filter; policy drop; }'

# 常规链：没有花括号里的属性，自己不看包
nft add chain inet filter tcp_checks

# 本机回环、已建立连接、SSH 放行，用跳转到常规链做分类
nft add rule inet filter input iifname lo accept
nft add rule inet filter input ct state established,related accept
nft add rule inet filter input tcp dport 22 jump tcp_checks
```

下图是这套对象模型与包的关系。注意 `type` 与 `hook` 只出现在基链上，`policy` 也只属于基链。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    F["地址族<br/>ip / ip6 / inet / arp / bridge / netdev"] --> T["表 table<br/>规则集的组织容器"]
    T --> B["基链 base chain<br/>type + hook + priority + policy"]
    T --> R["常规链 regular chain<br/>无钩子，只能被调用"]
    T --> S["集合 set / 映射 map / vmap<br/>规则可以按集合匹配"]
    B --> RU["规则 rule<br/>表达式 + 语句"]
    R --> RU
    H["内核钩子<br/>prerouting / input / forward<br/>output / postrouting"] --> B
    RU --> V{"verdict<br/>accept / drop / jump<br/>goto / return / queue / continue"}
    V -->|"jump"| R
    V -->|"goto"| R2["调用后不回跳"]
    style T fill:#44475a,stroke:#6272a4
    style B fill:#44475a,stroke:#ff79c6
    style R fill:#44475a,stroke:#50fa7b
    style V fill:#44475a,stroke:#f1fa8c
```

这套模型带来三个可操作的结构性差别。

第一个差别，一套工具管所有协议族。`inet` 家族的表同时承载 IPv4 与 IPv6 的包，一条 `ct state established,related accept` 对两种协议同时生效，不用写两遍。代价是匹配字段要分清作用域：`ip saddr` 只匹配 IPv4 包，`ip6 saddr` 只匹配 IPv6 包，什么都不带的条件（譬如 `udp dport 53`）对两者都生效。要按协议类型分流，用 `meta nfproto` 或 `meta l4proto`。另外几个家族各有边界：`arp` 只有 `input` 与 `output` 两个钩子；`bridge` 有五个钩子但没有 conntrack 集成，不能用 `ct` 匹配；`netdev` 只有 `ingress` 与 `egress`，且必须绑定设备。

| 家族 | 可用钩子 | 可用链类型 | 边界 |
| :--- | :--- | :--- | :--- |
| `ip` / `ip6` | `prerouting`、`input`、`forward`、`output`、`postrouting` | `filter`、`nat`、`route` | `nat` 不支持 `forward`；`route` 只支持 `output` |
| `inet` | 同上，另加 `ingress`（5.10 起） | `filter`、`nat`、`route` | 一条规则可同时管双栈，字段要注意作用域 |
| `arp` | `input`、`output` | `filter` | 只看 ARP 报文 |
| `bridge` | 五个点 | `filter` | 无 conntrack 集成，不能匹配 `ct` |
| `netdev` | `ingress`、`egress`（5.16 起） | `filter` | 必须绑定 `device`，分片未重组 |

第二个差别，链没有预设的表链绑定。第 2 章那张映射表在 nftables 里不再是"内核规定"，而是"惯例"：你可以造一条 `type filter hook forward priority 0` 的链，叫什么名字都行；也可以造十条链挂在同一个钩子上，用优先级排出先后；还可以造一条 `type nat hook prerouting priority dstnat` 的链只做 NAT，同时另造一条 `type filter hook prerouting priority filter` 的链做过滤。iptables 里"`filter` 表管过滤、`nat` 表管改写"的强行绑定被解开了，剩下的是"类型说明语义、优先级说明位置"。

第三个差别，规则是集合式的：**规则可以按集合匹配**，同一条规则能匹配多个值，甚至能做分支：

```bash
# 匿名集合：一条规则覆盖三个端口，写进内核后仍是一条规则
nft add rule inet filter input tcp dport { 22, 443, 8443 } accept

# 命名集合：IP 名单可以随时增删元素，不用重写规则
nft add set inet filter trusted { type ipv4_addr; flags interval; }
nft add element inet filter trusted { 10.0.0.0/8, 192.168.0.0/16 }
nft add rule inet filter input ip saddr @trusted accept

# verdict map：一条规则按源地址分支到不同动作
nft add rule inet filter input ip saddr vmap { 10.1.1.1 : accept, 10.1.1.2 : drop }
```

这些集合在内核里用哈希表或红黑树存储，查找代价不随元素个数线性增长；而 iptables 里等价的写法是 N 条规则，或者引入 `ipset` 这个外挂模块。集合的代价在后面第 7 章展开。

### 3.3 priority 决定同一钩子上的执行顺序

iptables 里同一钩子上多张表的顺序由内核常量决定，使用者改不了；nftables 里同一钩子上多条链的顺序由每条链自己声明的 `priority` 决定，**优先级由使用者决定**，规则是数值升序执行，数值相同时顺序未定义。`priority` 既可以给整数，也可以给关键字，关键字是 nftables 0.9.6 之后提供的便利，数值就是 iptables 那批常量。

| 关键字 | 数值 | 适用钩子 | 与 iptables 的对应 | 调大的代价 | 调小的代价 |
| :--- | ---: | :--- | :--- | :--- | :--- |
| `raw` | −300 | 全部 | `raw` 表 | 晚于 conntrack（−200）执行，`NOTRACK` 语义失效 | 早于分片重组（−400）时看到的是分片，四层字段不可靠 |
| `mangle` | −150 | 全部 | `mangle` 表 | 晚于 NAT 才改包，NAT 已按旧值算过 | 早于 conntrack 时看不到 `ct` 状态 |
| `dstnat` | −100 | `prerouting`、`input`、`output` | `nat` 目的改写 | 调到 0 以后，过滤链先看到未改写的地址，日志会误导 | 低于 −200 会被拒，`nat` 链必须排在 conntrack 之后 |
| `filter` | 0 | 全部 | `filter` 表 | 晚于 `security`，越过安全标记再过滤，审计顺序反了 | 早于 `nat` 时看到的是改写前地址，规则得按外部地址写 |
| `security` | 50 | 全部 | `security` 表 | 晚于源地址改写，看到的是 NAT 后的五元组 | 早于过滤时，未经筛选的包先进入强制访问控制 |
| `srcnat` | 100 | `postrouting` | `nat` 源改写 | 接近连接跟踪确认点（`INT_MAX`）时映射可能来不及落表 | 早于过滤时，出方向日志记的是内网地址 |

`bridge` 家族的关键字数值与其他家族不同（`dstnat` 是 −300、`filter` 是 −200、`srcnat` 是 300），同一个关键字在不同家族里映射到不同的数值，这一点在跨家族比对优先级时尤其要注意。nft(8) 手册另外给了一条硬约束：`nat` 类型链的优先级不能低于 −200，因为 conntrack 就注册在 −200，NAT 必须在它之后。

关键字还可以带偏移，`mangle - 5` 等价于 −155，用来在相邻两条表语义的链之间插队。`nft list ruleset` 打印时会把接近标准值的数值还原成关键字加减法的形式，所以看到 `priority filter - 10` 不要以为是写错了，那是一个合法且常见的写法。

### 3.4 verdict：七种动作与 jump / goto 的差别

nftables 文档里被列为 verdict 的有七种：`accept`、`drop`、`queue`、`continue`、`return`、`jump`、`goto`。另有 `reject` 属于带副作用的语句，语义上是"丢弃并回一个 ICMP 或 TCP RST"，与 `drop` 的静默丢弃不同。

| verdict | 语义 | 是否终止当前链 | 备注 |
| :--- | :--- | :--- | :--- |
| `accept` | 接受这个包 | 结束当前链的求值 | 同一钩子后续链仍可 `drop`，见 3.5 |
| `drop` | 静默丢弃 | 立即终止，后续链不再执行 | 不回任何报文，对端表现为超时 |
| `reject` | 丢弃并回错误 | 终止 | 回 ICMP 不可达或 TCP RST，对端快速失败 |
| `queue` | 交给用户态处理 | 终止内核侧求值 | 需用户态程序消费（NFQUEUE），否则包被丢弃 |
| `continue` | 继续执行下一条规则 | 不终止 | 常用于先 `counter` 或 `log` 再判断 |
| `return` | 返回调用链 | 返回 | 在基链里等价于走完链，落到 `policy` |
| `jump` | 跳到常规链 | 返回后继续 | 只允许跳常规链，调用返回后接着往下 |
| `goto` | 跳到常规链 | 不返回 | 结束后应用的是原始基链的策略 |

`jump` 与 `goto` 的差别只有一句话，但配出来的行为完全不同：`jump` 进链处理完会回到调用的那条规则之后，`goto` 进链之后就不回来了，也就是 **goto 不回跳**，链走完直接落到最外层基链的策略上。下面的图把两条路径分开画：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph JUMP["jump 路径"]
        direction LR
        J1["基链第 1 条规则<br/>jump X"] --> J2["X 链处理"] --> J3["回到基链<br/>继续第 2 条规则"]
    end
    subgraph GOTO["goto 路径"]
        direction LR
        G1["基链第 1 条规则<br/>goto X"] --> G2["X 链处理"] --> G3["不回到基链<br/>直接落到基链 policy"]
    end
    style J1 fill:#44475a,stroke:#50fa7b
    style J2 fill:#44475a,stroke:#50fa7b
    style J3 fill:#44475a,stroke:#50fa7b
    style G1 fill:#44475a,stroke:#ff5555
    style G2 fill:#44475a,stroke:#ff5555
    style G3 fill:#44475a,stroke:#ff5555
```

这个差别在写"默认拒绝"的规则集时最要命。基链策略是 `drop` 的情况下，目标链处理完没有给出任何 verdict，`jump` 的行为是回到调用点继续匹配，`goto` 的行为是直接吃基链的 `drop`。同一套规则，把 `jump` 换成 `goto`，可能从"正常放行"变成"全部丢弃"，而规则文本只改了这一个关键字。`continue` 与它们都不同：它既不跳转也不返回，只是结束当前规则的语句，继续匹配下一条规则，适合在 `counter`、`log` 之后不改变判决。

### 3.5 accept 不是终局

同一钩子上可以挂多条基链，这是 nftables 里最容易出错的一处语义。**accept 只结束当前链**，包还会继续进入同钩子上下一条优先级的链；`drop` 则立即生效，后面的链不再看到这个包。

手册给的例子很直白：一条 `priority 0` 的链里放行 SSH，一条 `priority 1` 的链策略是 `drop`，最终所有入站包都会在第二条链上被丢，第一条链的 `accept` 只是让包"通过了第一关"。反过来，如果后一条链什么都不匹配而策略是 `accept`，前面的 `drop` 依然有效。结论是：`accept` 的保证只在"后面没有同钩子的链"时成立。

这与 iptables 的语义是同构的，只是换了个位置。iptables 里 `filter` 表 `ACCEPT` 之后，`security` 表仍然可以 `DROP`，因为它们是同一个钩子上的两张表；nftables 里同钩子的多条链就是同一个意思，只不过在 nft 里是你自己造的，在 iptables 里是内核规定好的。

### 3.6 兼容层 iptables-nft

从 iptables 1.8（2018 年）起，发行版同时提供两套二进制：`iptables-legacy` 走老的 `getsockopt`/`setsockopt` 接口，每个表一个内核模块；`iptables-nft` 走 nftables 的 netlink 接口，通过 `nft_compat` 模块把自己的规则翻译成 nftables 的表达式。`xtables-nft(8)` 手册把定位说得很清楚：这套工具的用途是让管理员用 iptables 的原生语法管理 nf_tables 后端。

它带来几个真实的好处：规则增删是原子的（不需要"读全表、改一行、写回"），`-w` 等待锁的选项变成空操作，规则集变更可以用 `xtables-monitor` 监控。`iptables -V` 的输出末尾会显示 `(legacy)` 或 `(nf_tables)`，这是判断当前二进制走哪套后端最直接的办法。

但它也带来两个必须知道的坑。

第一个坑是两套后端混用。`iptables-legacy` 与 `iptables-nft` 管理的是内核里**两套后端互不可见**的规则集：前者用传统接口注册表，后者用 nft_compat 生成 nft 链。`iptables-legacy -L` 看不到 nft 建的规则，`nft list ruleset` 也看不到 legacy 的表（部分版本会显示，但内容对不上）。两套规则又都真实生效，而它们在同一个钩子上往往落在同一优先级，同优先级的顺序未定义。结果是"规则明明写了却不生效"或者"删了规则还在拦"，而且两套工具都显示自己那片世界是干净的。排查的第一步是确认自己在跟哪套打交道：

```bash
readlink -f "$(command -v iptables)"
iptables -V
ls -l /usr/sbin/iptables* /sbin/iptables* 2>/dev/null
```

Debian 系还可以用 `update-alternatives --display iptables` 看当前指向。确认之后，整台机器只保留一套写规则的习惯，另一套不要碰。

第二个坑是 `nft list ruleset` 里那些看起来"自己没建过"的表。在一台全新机器上第一次跑 `iptables-nft -L`，内核里就会出现 `table ip filter`，里面是 `INPUT`、`FORWARD`、`OUTPUT` 三条链，类型 `filter`、优先级 0、策略 `accept`。它们不是你建的，是兼容层为了承载 iptables 语义按需创建的。`xtables-nft(8)` 手册的示例正是这份输出，连链名的大写形式都一一对应。

后果是：用 `nft` 直接往 `table ip filter` 里加规则，会让兼容层的视图错乱——`iptables -L` 可能看不到你加的规则，`iptables -F` 也清不掉它；反过来，用 `iptables` 删链也可能删掉 nft 侧的规则。部分 iptables 版本会在表头打印一行注释，说明这张表由 iptables-nft 管理、不要手工改动。看到这行注释，正确的做法是换用 `iptables` 命令操作这张表，而不是继续用 `nft` 往里塞。

那到底该用哪个？判据不在"新一定好"，而在"谁在管这台机器的规则"。以 nftables 为主、自己写规则集的机器，直接用 `nft`，享受原子更新与集合匹配；被 docker、老版本 kube-proxy、firewalld 这些仍然按 iptables 接口写规则的组件管着的机器，继续用 iptables 接口，但要把后端统一成一套（全部 legacy 或全部 nft），不要把两套混在一个钩子上手工叠规则。迁移时可以用 `iptables-legacy-save | iptables-restore-translate` 把整份规则集转成 nft 语法，也可以用 `iptables-translate` 逐条看单条规则的翻译结果，再人工核对一遍，尤其是带 `-m comment`、`-m set`、`-m physdev` 这些在 nft 里没有一一对应物的模块。

---

## 第 4 章 包被谁拦了：四步定位

四步的次序不是随意的：先用计数把"有没有发生"这件事定下来，再用顺序把"在哪一步发生"缩小范围，然后才用日志或额外计数做二分，最后用协议栈计数器判断包有没有进到协议栈。跳过前两步直接打日志，是最常见的低效做法——日志会告诉你很多事，但没有计数做对照，你无法判断某条日志"没有出现"是因为包没来还是因为规则没走到。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["现象：某个方向不通"] --> B["1 计数<br/>规则 pkts 与链头 policy 计数"]
    B --> C{"规则计数在涨"}
    C -->|"不涨"| D["2 顺序<br/>iptables -S / nft -a"]
    C -->|"在涨"| E["命中且给判决<br/>查 verdict 是否过严"]
    D --> F["3 二分<br/>插 LOG 或 counter"]
    E --> F
    F --> G["4 排除<br/>nstat 看包有没有进协议栈"]
    G --> H["落点：路由 / netfilter / 上层协议"]
    style B fill:#44475a,stroke:#ff79c6
    style D fill:#44475a,stroke:#8be9fd
    style F fill:#44475a,stroke:#f1fa8c
    style G fill:#44475a,stroke:#50fa7b
```

### 4.1 第一步：规则与命中计数

排查"包被谁拦了"，第一个动作永远是看计数，而不是看规则文本，**计数比规则文本更可信**。规则文本告诉你"可能会发生什么"，计数告诉你"实际上发生了什么"。两条命令：

```bash
iptables -t filter -L -n -v --line-numbers
iptables -t nat -L -n -v
nft -a list ruleset
```

iptables 侧输出的读法在 2.6 节讲过，重点是三处：链头的 `policy` 后面的计数、每条规则的 `pkts`、以及 `--line-numbers` 给的行号。`nft` 侧要看的是规则后面的 `counter packets N bytes M`、链的 `policy`，以及 `-a` 打出的 `# handle`，后面改规则要用。

计数最值钱的地方在于它能区分三种完全不同的失败。规则计数为 0，说明包根本没走到这条规则：可能被更前面的规则截走了，可能走的是别的链，也可能压根没进这台机器。规则计数在涨而链头策略的计数不涨，说明这条规则命中了并且给了 verdict，后面没机会再执行。规则计数为 0 但链头策略计数在涨，说明包走到了链尾，被策略处理，问题在"没写放行规则"，而不是"写错了拒绝规则"。

### 4.2 第二步：顺序

计数涨了但结果不对，第二个动作是看顺序。一条 `DROP` 排在 `ACCEPT` 前面时，后面的 `ACCEPT` 永远等不到包，而 `iptables -L` 的输出里两条规则看起来都"存在"，很容易被当成"规则没错"。

```bash
iptables -t filter -S INPUT
iptables -t filter -S FORWARD
```

`-S` 输出的是从上到下的真实匹配顺序，`-P` 是策略，`-A` 是追加，`-I` 会出现在最前面。`nft` 侧对应的是 `nft -s list chain inet filter input`（`-s` 省略计数等有状态信息，只看规则本身）与 `nft -a list chain inet filter input`（带 `# handle`），两者的行序都是执行顺序。

### 4.3 第三步：加日志或计数做二分

前两步看不出问题，就要在链中间插一个观察点，把"包到哪一步为止还活着"这件事变成可观测的。最省事的做法是插一条只记录、不改判决的规则：

```bash
# 观察点：-I 插到最前，LOG 不终止，包继续往下走
iptables -t filter -I INPUT 1 -p tcp --dport 8080 \
  -m limit --limit 10/min -j LOG --log-prefix "probe8080: "

# 二分用的临时放行：确认是不是被前面的 DROP 截走了
iptables -t filter -I INPUT 1 -p tcp --dport 8080 -j ACCEPT

# nftables 侧最轻的观察点，只加计数
nft insert rule inet filter input tcp dport 8080 counter
```

`LOG` 是 iptables 里最常用的"不终止"动作：命中它之后包继续往下走，所以它可以插在任何位置观察，不改判决。`counter` 是 nftables 里最轻的观察点，定位完直接删掉规则即可。

`LOG` 的代价必须提前想清楚。每条命中都会写一次内核日志，走 `printk` 到环形缓冲区，再由 `rsyslog`、`journald` 落到磁盘；一个每秒几千包的接口上不加限速地打日志，几分钟就能把 `/var/log` 撑满，同时把 CPU 吃掉一大截。所以它必须配 `-m limit`（格式是 `--limit 10/min`，可用的单位是 second、minute、hour、day）或者 nftables 的 `limit rate`。即便限速，日志也会污染宿主机日志，在容器里更要小心——容器内的 `LOG` 打在宿主机内核日志里，从容器里看不到。更细粒度的追踪用 `TRACE`：iptables-nft 配合 `xtables-monitor --trace`，legacy 的 `-j TRACE` 输出到内核日志，nftables 则是 `meta nftrace set 1` 配合 `nft monitor trace`。

> [!warning] 别把 LOG 当长期监控
> `LOG` 是排查手段，不是监控手段。任何留在生产规则集里的 `LOG` 都应该带 `-m limit`，并且明确记在变更记录里；定位结束就删掉。容器里打的日志进的是宿主机内核日志，容器内部看不到，这一点在多租户机器上尤其容易被忽略。

### 4.4 第四步：协议栈计数器只能排除，不能定罪

前三步都在 netfilter 内部。第四步要回答的是"这个包到底有没有进这台机器的协议栈、有没有被转发、有没有被本地交付"，这要看 IP 层的 MIB 计数器：

```bash
nstat -az IpInReceives IpInHdrErrors IpInAddrErrors IpInDelivers IpForwDatagrams IpInDiscards IpOutRequests IpOutNoRoutes IpOutDiscards
```

`nstat` 读的是 `/proc/net/snmp` 与 `/proc/net/netstat`，输出三列：计数器名、累计值、每秒速率。这几个计数器的含义在 Linux 内核文档 `Documentation/networking/snmp_counter.rst` 里有逐条解释：`IpInReceives` 在 `ip_rcv` 开头就加一，**包被丢弃也照样加**；`IpInAddrErrors` 在"目的地址无效"或"目的地址不是本机且未开转发"两种情况下加；`IpExtInNoRoutes` 是转发时查不到路由；`IpInDiscards` 是"IP 接收路径上因内核内部原因（譬如内存不足）丢弃"；`IpOutNoRoutes` 与 `IpOutDiscards` 是发送方向的两类丢弃。

这里要点出一个流传很广的错误说法：**IP MIB 不能给 netfilter 定罪**。这些计数器证明不了"包是被 netfilter 丢的"。netfilter 的 `DROP` 发生在 IP 层的钩子上，走的是"主动丢弃"路径，不会给 `IpInDiscards` 加一，也不存在一个叫 `IPPdropped` 的通用计数器。`IpInDiscards` 的语义是"内核内部原因"，不是"防火墙规则"。

所以正确的用法是把它当排除法：`IpInReceives` 不涨，说明包根本没到协议栈，问题在网卡、驱动、上游交换机或 VLAN；`IpInReceives` 涨而 `IpInDelivers` 与 `IpForwDatagrams` 都不涨，说明包进了 IP 层但没有被本地交付也没有被转发，这时才轮到怀疑路由与 netfilter；`IpInAddrErrors` 涨，说明转发开关没开或目的地址本机不认。要真正给 netfilter 定罪，证据只能是规则计数器、conntrack 的统计（`conntrack -S` 里的 `invalid`、`insert_failed`、`drop`、`early_drop`），或者丢包追踪——较新内核的 `skb:kfree_skb` 跟踪点在 `reason` 字段里会给出类似 `NETFILTER_DROP` 的枚举，`dropwatch` 一类工具就是读这条路径，具体枚举名以对应内核版本为准。

### 4.5 四种"顺序错了"的典型

**第一种，`DROP` 排在 `ACCEPT` 之前。** 最常见的成因是用 `-A` 一条条追加，先写了拒绝再写放行。排查时 `-S` 一看就知道，修法是 `-I` 插到前面，或者干脆重排整条链。

**第二种，自定义链没被引用。** 链和规则都在，计数器全 0。`iptables -L` 会把自定义链单独列一段，很容易被当成"已经生效"。判据是"这条自定义链有没有在任何地方被 `-j` 或 `-g` 提到"，用 `iptables -S | grep 链名` 能一次看清。

**第三种，`-I` 与 `-A` 混用。** 配置脚本里一半用 `-A`、一半用 `-I`，第二次执行脚本时顺序就变了：`-I` 每次插到最前，`-A` 每次追加到末尾，脚本跑三遍，规则顺序与预期完全不同。幂等配置不要用一堆 `-A` 拼，用 `iptables-restore` 整份下发，或者每次先 `-F` 再按固定顺序 `-A`。

**第四种，`FORWARD` 策略是 `DROP` 却忘了放行。** 装了 docker 的机器上 `FORWARD` 链的策略通常被改成 `DROP`，再由 docker 自己插放行规则；如果后来又叠了别的软件（VPN、容器运行时、手动规则），新流量没人给它放行，就静默卡在 `FORWARD` 上。现象是"宿主机自己一切正常，容器之间或容器出网不通"。

### 4.6 现象到命令的判据表

| 现象 | 该看什么 | 怎么读 |
| :--- | :--- | :--- |
| 外部访问本机端口不通，本机自己访问正常 | `iptables -t filter -L INPUT -n -v` | `INPUT` 某条 `DROP` 计数在涨，或策略计数在涨 |
| 能收不能回、单向不通 | `iptables -t filter -L FORWARD -n -v`、`nstat IpForwDatagrams` | 回程方向的 `FORWARD` 规则没放行 |
| 容器之间不通，宿主机正常 | `sysctl net.bridge.bridge-nf-call-iptables`、`ip link show type bridge` | `FORWARD` 策略或 `br_netfilter` 开关 |
| 规则写了不生效 | `iptables -S`、`readlink -f $(command -v iptables)` | 顺序在前被截走，或后端是另一套 |
| 改了 `nat` 规则，老连接照旧 | `iptables -t nat -L -n -v`、`conntrack -L` | `nat` 计数只涨新连接，旧映射在 conntrack 里 |
| 本机进程访问本机 Service IP 不生效 | `iptables -t nat -L OUTPUT -n -v` | DNAT 只写在 `PREROUTING`，`OUTPUT` 链没规则 |
| 包像没进来一样 | `nstat IpInReceives`、`ethtool -S <dev>` | `IpInReceives` 不涨，问题在协议栈之前 |
| 明明没规则却丢包 | `nft list ruleset`、`iptables-legacy-save`、`sysctl net.ipv4.conf.all.rp_filter` | 另一套后端的规则，或反向路径过滤 |

---

## 第 5 章 四个必须分清的概念

### 5.1 policy DROP 与 -j DROP

这两个东西经常被混为一谈，因为现象都是"包被丢了"，但它们的机制完全不同。

`-j DROP` 是一条规则，参与匹配、参与排序、有计数器，位置在链里，可以由 `-I` 插到任何地方，也可以被 `-D` 删掉。`policy DROP` 是链的一个属性，只属于内建链，不参与匹配也不参与排序，只在"链里所有规则都走完、没有任何规则给出终止动作"时才生效。

由此可以推出几个直接可用的结论。第一，只要链里有一条 `ACCEPT` 命中，策略就没机会生效，所以"`INPUT` 策略是 `DROP`"不等于"所有包都被丢"。第二，策略的计数在链头（`Chain INPUT (policy DROP 123 packets...)`），规则的计数在行内，排查时这两处要分开看，把策略计数当成某条规则的计数是最常见的读数错误。第三，`policy` 只能取 `ACCEPT` 或 `DROP`，改它用 `-P`，不能用 `-j`；反过来，`-j DROP` 也不能通过 `-P` 实现。第四，`policy` 拦不住"不走这条链的包"——本机发出的包不经过 `INPUT`，`INPUT` 策略再严也没用，该管的是 `OUTPUT`。

nftables 里同一组概念仍然成立，只是名字更直白：`policy` 写在基链的花括号里，默认值是 `accept`，同样只在链走到尽头时生效；常规链没有 `policy`，因为它根本不接收流量。

### 5.2 -I 插入与 -A 追加

`iptables -A` 追加到链尾，`iptables -I` 默认插到链首（`-I 链 序号` 可以插到任意位置）。这两个动作在"链是一个按顺序匹配的列表"这个模型下含义完全不同：`-A` 的结果取决于此前的历史，`-I` 的结果不取决于历史但会覆盖后来者。

差别在两类场景里被放大。一是脚本重跑：一份用 `-A` 写的脚本跑两次就有了两份规则，虽然幂等性差但不影响顺序；一份混了 `-I` 的脚本跑两次，第二条规则会跑到第一条前面去。二是"临时救火"：为了验证某条放行规则是否有效，用 `-I` 插到最前面立刻见效，验证完忘了删，这条规则就永久压在所有规则之前，后面的人怎么改都改不动它。

判断方法很朴素：`-S` 看真实顺序，`-v` 看谁的计数在涨。如果一条规则的计数一直为 0，而它的位置在一条高计数规则之后，那它永远等不到包；如果一条规则的计数比后面所有规则加起来还高，它就是在截胡。

### 5.3 PREROUTING 的 DNAT 与 OUTPUT 的 DNAT

两者的差别从 1.3 节的图就能读出来，可以压成一句话：**DNAT 只在第一次判决前有效**。`PREROUTING` 的 DNAT 处理"从网卡进来"的包，`OUTPUT` 的 DNAT 处理"本机进程发出"的包。同一个目的地址，从外面访问与从本机访问，走的是两条不同的路径，匹配的是两张不同的链。

这就是"本机访问自己的 Service IP 不生效"的成因。如果规则只写在 `nat` 表的 `PREROUTING` 链上，本机进程发起的连接只经过 `LOCAL_OUT`，在 `nat` 表的 `OUTPUT` 链上找不到规则，DNAT 不会发生，连接直接打到"本机没有进程监听这个地址"的端口上。kube-proxy 的 iptables 模式之所以要同时往 `nat` 的 `PREROUTING` 与 `OUTPUT` 挂规则，原因就在这里：前者服务外部与 Pod 的流量，后者服务本机进程。

这里要补一个容易把结论说过头的细节。本机发给本机的包在 `lo` 上回环时会再走一遍 `PRE_ROUTING` 与 `LOCAL_IN`，所以"`PREROUTING` 只看外部流量"这句话严格讲不成立。但在第一次路由判决时，这个包已经按原始目的地址选好了路，`PREROUTING` 的 DNAT 在回环那一趟才生效，改完之后还要再做一次路由查找，整个过程绕了一大圈，而且在某些配置下会绕成回环不通。工程上的正确做法不是依赖这趟回环，而是直接把规则写进 `OUTPUT`。

### 5.4 FORWARD 管转发，不管本机进出

`FORWARD` 链只处理"从一块网卡进来、从另一块网卡出去"的包。它不看本机进程的收发，也不看目的地是本机的包。反过来，`INPUT` 与本机进程的入向流量有关，`OUTPUT` 与本机进程的出向流量有关，两者都不经过 `FORWARD`。

在容器与 Kubernetes 环境里，这条边界是最容易踩的。Pod 与 Pod 之间的流量，在宿主机视角下是从一个 veth 进来、从另一个 veth 出去的转发流量，走的是 `FORWARD`；宿主机自己的进程访问 Pod IP 时，包由宿主机发出，走的是 `OUTPUT`。所以"在 `INPUT` 里加规则拦住容器互访"注定无效，"给宿主机放行了却忘了给 `FORWARD` 放行"则会让容器之间静默不通。

还有一层：桥接的二层流量默认根本不上 IP 层，`FORWARD` 链看不到它，除非加载了 `br_netfilter`。这一点在第 6 章展开。

---

## 第 6 章 网桥与命名空间带来的边界

### 6.1 br_netfilter：桥接流量为什么进了 FORWARD

默认情况下，网桥转发是纯二层行为：帧从一块网卡进来，查 FDB，从另一块网卡出去，全程不碰 IP 层，因此五个钩子点一个都没有经过，`FORWARD` 链自然也看不到它。

`br_netfilter` 模块改变了这件事。它把桥接的 IP 帧"假装成被路由的帧"，从桥接钩子里调用 IPv4、IPv6 的 netfilter 钩子，于是 `PREROUTING`、`FORWARD`、`POSTROUTING` 都能看到这些帧。容器场景里"容器之间互相访问被宿主机的 `FORWARD` 规则拦了"就是它的直接后果——不是规则写错了，是本该绕开防火墙的二层流量被送进了防火墙。

控制这件事的开关是三个 sysctl，它们只在模块加载后才存在，路径都在 `/proc/sys/net/bridge/` 下：

| sysctl | 作用 | 默认 |
| :--- | :--- | :--- |
| `bridge-nf-call-iptables` | 桥接的 IPv4 帧经 iptables 钩子 | 1 |
| `bridge-nf-call-ip6tables` | 桥接的 IPv6 帧经 ip6tables 钩子 | 1 |
| `bridge-nf-call-arptables` | 桥接的 ARP 帧经 arptables 钩子 | 1 |

另有 `bridge-nf-filter-vlan-tagged` 控制带 VLAN 标签的帧是否被送进去。每座网桥还有一组同名但前缀不同的选项（`nf_call_iptables` 等，用 `ip link set dev br0 type bridge nf_call_iptables 0` 修改），全局开关与桥选项之间是"或"的关系：只要有一处为真，流量就会被送进防火墙。所以想在某座桥上单独关掉，必须两处都设为 0。网桥本身的转发细节，包括 FDB 的建立与 `br_netfilter` 的完整辨析，见 [[Linux/网络原理与转发/02 二层转发与网桥——MAC 表、泛洪与 STP]]，这里不重复。

### 6.2 命名空间：规则跟着 netns 走

钩子点本身是每个网络命名空间一套。iptables 与 nftables 的规则集、conntrack 表、`ip_forward` 这类 sysctl 全部是逐命名空间隔离的，这也是容器能拥有独立防火墙的原因。

由此产生一个高频误判：在宿主机上 `iptables -L` 看到一切正常，进入容器后网络不通，于是认定"规则没问题"。实际上容器有自己的 `netns`，宿主机上那套规则对它不适用，容器里那套可能是空的、也可能有一条默认拒绝。反过来，容器里 `iptables -L` 看不到宿主机规则，不代表宿主机没在拦——容器发出的包进出宿主机时，会在宿主机对应的命名空间里过一次钩子。

排查时先确认命名空间：

```bash
nsenter -t "$(pidof containerd-shim)" -n iptables -t filter -L -n -v
lsns -t net
```

第一条命令进目标进程的网络命名空间执行同一条命令，第二条列出所有网络命名空间，配合 `ip netns list` 与 `/proc/<pid>/ns/net` 的 inode 号可以确认自己到底在哪一层。命名空间与 veth 的内部结构属于 [[Linux/网络原理与转发/07 网络命名空间与 veth——造网络的最小零件]] 的内容。

### 6.3 钩子与抓包点的相对位置

抓包看到的是不是 netfilter 处理之后的包，取决于抓包点挂在哪里。收方向上，`tcpdump` 依赖的 AF_PACKET 在 IP 层处理之前就拷走一份，nft(8) 手册说 `ingress` 钩子是在 network taps（也就是抓包点）之后、`tc` ingress 之后才触发的，所以抓包看到的是 netfilter 之前的包；发方向上，抓包点在 qdisc 之后，看到的是 netfilter 之后的包。方向不同，抓到的包与 netfilter 看到的包之间的先后关系就不同。再叠上 offload 会改写抓到的内容（校验和、分段、VLAN 标签都可能与网线上的实际内容不一致），就会出现"抓到了包但规则没命中"或者"规则分明丢了包但没抓到"的怪现象。三处抓包点各自落在哪一层、抓不到包时怎么判断，是另一篇要展开的题目；本篇只需要记住一条：抓包点与钩子点不重合，且 offload 会让抓到的内容与线上的内容不一致。

---

## 第 7 章 性能与规模

### 7.1 线性匹配的代价

iptables 的匹配模型很直白：一条链上的规则从前往后逐个比较，命中即执行动作，不命中就继续下一条。每个包都要从链头开始走，最坏情况下要比较完整条链。一个钩子上如果有三张表，就要走三遍。

nftables 在这一点上经常被说成"非线性、查表 O(1)"，这个说法只对了一半。nft(8) 手册说得很清楚：一条规则里的多个表达式仍然从左到右线性求值；同一个链里的规则仍然按顺序逐条求值。真正变快的是三件事：一条规则可以用集合一次匹配多个值，几百个 IP 从几百条规则变成一条规则；集合内部用哈希表或红黑树，元素查找不随规模线性增长；规则被编译成字节码在内核里执行，减少了每条规则的解析开销。

换一个说法：iptables 的规模问题不在"比较一次很贵"，而在**比较次数随规则数增长**。从几十条涨到几百条，单个包多出的是几十到几百次字段比较；单次比较在纳秒量级，累计到百纳秒量级。这是量级判断，精确值随 CPU 型号、规则复杂度、命中位置变化很大，不能当基准数字引用。要拿自己机器上的数，只能自己测：同一份流量在规则集前后各跑一遍，看 `perf top` 里 `ipt_do_table` 或 nftables 相关符号的占比，或者用 `iperf3` 比较吞吐与 CPU 占用。

### 7.2 集合：把 N 条规则压成一次查找

规模问题的正解是把"逐条比较"换成"一次查找"。iptables 侧的答案是 `ipset`：把地址或端口放进内核里的集合，规则用 `-m set --match-set <名字> src` 一次匹配，集合元素增删不影响规则本体。nftables 侧把这件事内建了，集合与映射都是原生对象，还有三种用法层层递进：

- 匿名集合：`tcp dport { 22, 443, 8443 }`，写死在规则里，适合固定的小名单
- 命名集合：`ip saddr @trusted`，元素随时增删，支持 `timeout`（元素到期自动删除）与 `interval`（存网段区间）
- 映射与 verdict map：`ip saddr vmap { ... }`，一条规则按值直接分支到不同 verdict 或不同链，避免为了分流写一长串 `jump`

集合不是免费的。`interval` 与 `dynamic` 两个标志互斥：前者要求元素是区间、不能从包路径插入，后者要求能从包路径增删、不能存区间。带 `timeout` 的集合需要垃圾回收，`gc-interval` 决定回收频率，调大内存回收不及时，调小回收开销上升。`nft -c -o` 可以在下发前检查并给出优化建议，值得在规则集变大之后跑一遍。

### 7.3 flowtable 与 eBPF 的位置

如果目标不是"规则多"而是"转发量大"，还有两条路。

一条是 nftables 的 flowtable。它把已建立转发流的五元组与"出接口、下一跳、二层头改写方式"缓存起来，后续包在 `ingress` 钩子（在 `PREROUTING` 之前）直接走加速路径，绕过完整的转发流程。它只加速"转发流"，本机收发的流量不在此列；缓存条目与 conntrack 的生命周期是两套东西，改规则后旧流不一定立刻失效。

另一条是 eBPF 与 XDP。XDP 挂在驱动收包的最早位置，可以在分配 `sk_buff` 之前就丢弃或重定向，代价是处理能力受限于"单包、无状态"的模型；`tc` 层的 eBPF 能做更复杂的事，代价是要自己维护程序与 map。它们与 netfilter 的关系是并存而非替代：Cilium 这类方案用 eBPF 承担主要数据面，同时仍保留 netfilter 处理部分兼容场景。协议栈收包路径与 XDP 的实现细节在 [[Linux/网络协议栈与IO/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP]]。

### 7.4 大规模规则该怎么做

判断标准不是"规则条数"，而是"这个规则集的变化频率与匹配频率"。

| 场景 | 建议手段 | 边界 |
| :--- | :--- | :--- |
| 几十条静态规则 | 直接用 iptables 或 nftables 链 | 别为这点规模引入 ipset 或 eBPF |
| 几百到几千个 IP 或端口 | nftables 命名集合，或 iptables 配 `ipset` | `interval` 与 `dynamic` 不能同时用 |
| 上万条且频繁增删 | nftables 集合配 `timeout` 与动态更新，或 eBPF map | 规则集整体重载有成本，要按事务下发 |
| 转发吞吐是瓶颈 | flowtable，或 XDP 卸载到驱动 | 只加速已建立的转发流 |
| 需要七层或应用层语义 | 用户态代理（Envoy、OVS），或用 `queue` 交给用户态 | 每包进出用户态，代价最高 |

几个可调旋钮的取舍如下。

| 旋钮 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- |
| 集合的 `size` | 内存占用上升，内核按上限预分配时会浪费 | 元素满了插入失败，新元素进不来 |
| 集合元素的 `timeout` | 过期元素驻留久，内存与无效匹配上升 | 元素频繁过期重加，表项抖动 |
| `LOG` 的 `--limit` | 日志量放大，可能写满磁盘并拖慢处理 | 采样太稀，关键包漏记 |
| `nf_conntrack_max` | 表项占用内存上升，回收变慢 | 表满后新连接被丢，现象是随机不通 |

最后一行属于 conntrack 的范畴，具体机制与调参判据见 [[Linux/网络原理与转发/09 conntrack——连接跟踪、NAT 与表满]]。

---

## 第 8 章 反例与边界

### 8.1 把 -A 加在 DROP 之后

一份防火墙初始化脚本，前半段写了"默认拒绝"的几条 `-A` 规则，后半段补放行，也全用 `-A`。脚本本身是线性的，顺序看起来没问题；但运维中途手工插了一条放行规则用 `-I`，后来者再跑脚本时，新增的 `-A` 规则全部落在手工规则之后。这个场景里没有一条规则写错了，错的是"规则的顺序由执行历史决定"这件事本身。可靠的做法是整份下发：iptables 用 `iptables-restore`，nftables 用 `nft -f`，文件里的顺序就是最终顺序。

### 8.2 FORWARD 默认 DROP 却忘了放行

`docker` 会把 `FORWARD` 链策略改成 `DROP`，然后插入自己的放行规则。这个套装在只跑 docker 的机器上工作得很好，一旦再叠加 VPN、第二个容器运行时或手工规则，新流量就没有人放行。表现出来的现象很有迷惑性：宿主机自己的网络一切正常，容器出网偶尔失败，容器之间时通时不通；`iptables -L FORWARD` 的链头策略计数在缓慢上涨，而链里每条规则看起来都是"合理的放行"。判据是链头那一行：**链头策略计数在涨**，说明有流量走到了链尾没被放行。

### 8.3 iptables-legacy 与 nft 混配

同一台机器上，一半规则用 `iptables-legacy` 写，一半用 `nft` 写，两套规则各自生效，互相看不见。排查时会出现"删了规则还在拦"或者"规则明明在却不生效"，因为两套规则在同一个钩子、同一优先级上叠着，顺序未定义。更麻烦的是自动配置：某个组件用 `iptables` 命令写规则，某个组件用 `nft` 写规则，升级组件之后后端发生变化，原来那套规则就"失联"了。判据只有一条：先确认 `iptables` 指向哪套后端，再确认规则写在哪套里，两侧都对一遍。

### 8.4 改了 nat 规则不清理 conntrack

把 DNAT 目标从一个地址改成另一个地址，测试时发现"新规则不生效"，于是反复改规则、反复重启服务，还是不通。原因不在规则，在连接跟踪：旧连接的映射已经写进 conntrack 条目，`nat` 表根本不会再被查。要验证这个判断，看 `iptables -t nat -L -n -v` 的计数是否只在新建连接时增长，再看 `conntrack -L` 里旧连接的回程地址是不是仍指向旧目标。处理方式是定向删除旧条目（`conntrack -D` 加匹配条件），而不是整表清空。

### 8.5 在错误的命名空间里排查

容器网络问题的第一现场往往在宿主机，而规则可能在容器自己的命名空间里。反过来也成立：容器里看到的 `iptables -L` 是容器的世界，宿主机上的 `FORWARD` 与 `nat` 规则它看不见。一个包到底在哪个命名空间里过钩子，决定了上面那些命令的输出该怎么读。确认命名空间这步不能省，否则后面所有命令都是在自己骗自己。

---

## 小结

netfilter 提供的是五个固定的检查点，iptables 与 nftables 提供的是往这些点上挂规则的两种方式。判断一条规则能不能改路由，看它挂在判决之前还是之后；判断一个包该走哪条链，看它是进本机、过本机还是出本机；判断一次丢包该怀疑谁，先看计数排除了谁。**钩子是物理结构，表是工具**，把这两层分开，iptables 的五张表就不会再被当成"五个防火墙开关"，nftables 的 `type`、`hook`、`priority` 也不会再显得多余。

nftables 改变了规则的表达能力与下发方式，但没有改变钩子的位置，也没有改变"第一个包才查 NAT"这条物理规律。真正需要记住的取舍是：iptables 的模型更贴近"按功能分表"的直觉，代价是结构写死、更新不原子、规模一上来就靠外挂；nftables 的模型更贴近内核的真实结构，代价是使用者要自己为每条链想清楚类型、钩子与优先级。哪套更合适，取决于这台机器上的规则由谁生成、规模多大、要不要双栈统一，而不是取决于哪套更新。

---

## 参考资料

1. `iptables(8)`，iptables 1.8.13 手册页：五张表的定义、内建链、`-I`/`-A`/`-S`/`-P` 语义，<https://man7.org/linux/man-pages/man8/iptables.8.html>
2. `iptables-extensions(8)`：`LOG`、`limit`、`TRACE`、`CT`、`set` 等扩展的选项与语义，<https://man7.org/linux/man-pages/man8/iptables-extensions.8.html>
3. `xtables-nft(8)`：iptables-nft 的定位、`nft_compat` 后端、`table ip filter` 的生成示例与迁移命令，<https://man7.org/linux/man-pages/man8/xtables-nft.8.html>
4. `nft(8)` 手册页：地址族与钩子表、链类型、`priority` 名称与数值、`nat` 链优先级下限、规则 `handle` 与 flowtable，<https://man.archlinux.org/man/nft.8.en>
5. nftables wiki，Configuring chains：基链与常规链、链类型、钩子、优先级、策略与 `accept` 非终局的示例，<https://wiki.nftables.org/wiki-nftables/index.php/Configuring_chains>
6. nftables wiki，Netfilter hooks：钩子与家族/链类型对照表、`NF_IP_PRI_*` 与关键字数值、ingress 钩子的分片限制，<https://wiki.nftables.org/wiki-nftables/index.php/Netfilter_hooks>
7. nftables wiki，Sets：匿名集合、命名集合、`interval`/`dynamic`/`timeout` 标志互斥关系，<https://wiki.nftables.org/wiki-nftables/index.php/Sets>
8. nftables wiki，Verdict Maps (vmaps)：七种 verdict 与 `vmap` 用法，<https://wiki.nftables.org/wiki-nftables/index.php/Verdict_Maps_(vmaps)>
9. nftables wiki，Jumping to chain：`jump` 与 `goto` 的行为差异与基链策略的作用，<https://wiki.nftables.org/wiki-nftables/index.php/Jumping_to_chain>
10. Linux 内核文档 `Documentation/networking/snmp_counter.rst`：`IpInReceives`、`IpInAddrErrors`、`IpInDiscards` 等计数器的精确定义，<https://docs.kernel.org/networking/snmp_counter.html>
11. Linux 内核文档 `Documentation/networking/bridge.rst`：网桥模型与 `br_netfilter` 的定位，<https://docs.kernel.org/networking/bridge.html>
12. Linux 内核头文件 `include/uapi/linux/netfilter_ipv4.h`：`NF_IP_PRI_RAW`、`NF_IP_PRI_MANGLE`、`NF_IP_PRI_NAT_DST`、`NF_IP_PRI_FILTER`、`NF_IP_PRI_SECURITY`、`NF_IP_PRI_NAT_SRC` 常量，<https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/include/uapi/linux/netfilter_ipv4.h>

---

> [!note] 思考题
> 1. 如果 `PRE_ROUTING` 被挪到路由判决之后，最直接失效的功能是哪一个，为什么不是过滤？
> 2. `nat` 表只对首包生效，这个设计在"连接跟踪表被清空但连接还在"时会制造什么现象？
> 3. 同一个钩子上挂两条 `nft` 基链，优先级相同、一条 `accept` 一条 `drop`，结果为什么是"不确定"，而不是"后写的赢"？
> 4. 为什么 `nft` 的 `bridge` 家族不能用 `ct` 匹配，而这恰恰不影响大多数容器场景？
> 5. 用 `nstat` 的计数器证明"包被 netfilter 丢了"为什么不成立，什么样的证据链才能成立？