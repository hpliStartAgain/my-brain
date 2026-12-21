---
title: "02 InfiniBand 与 RoCEv2——两套生态的技术分野"
date: 2026-12-16
tags: [RDMA, 网络, 分布式系统, 运维]
keywords: [InfiniBand, RoCEv2, RoCEv1, Subnet Manager, opensm, LID, GID, GID Index, show_gids, BTH, RETH, LRH, GRH, mlxconfig, rdma-core, LMC, P_Key]
aliases: [IB 与 RoCEv2, InfiniBand 与 RoCEv2 对比, Subnet Manager 与 GID Index]
---

# 02 InfiniBand 与 RoCEv2——两套生态的技术分野

**摘要：**

在 AI 训练集群的网络选型评审会上，最常听到的一句话往往是「这次我们到底上 IB 还是 RoCEv2」，听起来仿佛只是在同一个货架上挑两款速率接近、价签不同的交换机型号。其实真实世界里的分野远比价格深刻：InfiniBand 是一套由 IBTA 规范从物理层一路管到子网管理软件的原生网络，买它等于整套买下「一张网」；而 RoCEv2 则是把 IB 的传输层抠下来架在以太网的 IP 和 UDP 之上，本质是在既有网络里外挂了「一条不能丢包的特殊流量」。这篇文章用一张从物理层到传输层的并排栈图作骨架，逐跳追踪一颗 RDMA Write 报文穿过 LRH、GRH、UDP 4791、BTH 和 RETH 的封装差异，从性能确定性、可路由性、无损责任归属、运维形态与多路径生态五个维度给出可核对判据；随后深入解剖 IB 独有的控制平面 Subnet Manager 如何算路与为何会「静默宕机」，并用 `show_gids`、sysfs 自动探测脚本与 `ibv_query_gid()` 源码拆解 RoCEv2 最经典的 GID Index 翻车陷阱。文末补齐 `ibstat`/`ibv_devinfo` 输出对照、固件/驱动/用户态三层版本对齐、排障工具分叉以及三个真实反例，帮你真正看清选择 IB 还是 RoCEv2，本质上是在为「谁负责不丢包」以及组织愿意养哪一种运维制度做长期押注。

## 两种出身与两种交付边界：为什么 IB 卖的是「一张网」而 RoCEv2 加的是「一条流量」

在上一篇文章 [[云原生/RDMA与高性能网络/01 从 TCP 到 RDMA——大规模训练为什么必须换网络|从 TCP 到 RDMA]] 中，我为你详细讲解了大规模训练为什么必须把传输协议栈搬进网卡硅片，以及为什么同一套 `ibverbs` 接口下面最终留下了 InfiniBand 和 RoCEv2 两条真正活跃的路线。

而在今天这篇文章中，我们就把这两条路线并排摆在工作台上，顺着协议栈、控制平面、地址体系和运维工具一路拆到底，彻底回答一个在架构决策里绕不开的问题：InfiniBand 与 RoCEv2 到底差在哪儿？

要看懂它们今天的一切分歧，我们不妨先往前翻二十多年，看看这两套技术究竟是从什么土壤里长出来的。

1999 年，原本打算各自制定下一代服务器内部总线的两家阵营坐到了同一张桌子上：Intel 牵头的 NGIO 与 Compaq、IBM、HP 牵头的 Future I/O 合并成立了 IBTA（InfiniBand Trade Association，InfiniBand 贸易协会），并在次年前后发布了第一版体系结构规范。

这段出身非常关键，因为它决定了 IB 骨子里的设计基因：IB 最初并不是为了跑互联网网页而发明的，它想替代的是机箱内部那条让 CPU、内存和 I/O 设备直接对话的 PCI 总线。

因此，从诞生第一天起，IB 的目标就是极低延迟、极高可靠性，以及把寻址、路由、拥塞控制和逐跳流控一次性全写进硬件规范里。

尽管当年替代机箱内部总线的商业梦想没能成真，但这套为「机器间高速直连」打磨出来的体系，却在二十年后精准命中了万卡大模型训练的痛点。

反观以太网这一侧，故事走的是完全相反的路线。

2010 年前后，业界开始琢磨能不能把 IB 好用的 `verbs` 语义搬到存量庞大的以太网交换机上，让那些早就建好以太网机房的团队也能享受到 RDMA。

第一次尝试是 RoCEv1，它把 IB 的传输层报文直接塞进以太网帧，靠一个专用的以太网类型字段 `0x8915` 识别；四年之后的 2014 年，行业又推出了 RoCEv2，把同一个 IB 传输层装进了标准 UDP/IP 报文，终于获得了跨越三层路由器的能力。

看清了这两段身世，你就会立刻明白两者在交付边界上的根本错位。

**买 InfiniBand 实质上是买下一整张自治的网，而上 RoCEv2 则是在既有以太网上多加了一种不能丢包的流量。**

在 IB 体系里，网卡（HCA）、光模块、线缆、交换机芯片、固件、子网管理软件和诊断工具全部来自同一套规范和供应商生态。

甚至连插上线之后物理链路怎么训练、速率怎么协商、全局地址怎么分配、转发路径怎么算出来，统统都由规范与内置软件替你包办了。

这就带来一个常被低估的工程红利：整张网的全局状态有人兜底，你拿到手的是一张插上线就能收敛好的网，而不必像搭积木一样自己把不同厂商的开关拼出无损契约。

代价同样直白——这套设备和管理软件高度集中在单一供应商体系里，价格弹性、供货节奏和未来技术演进的话语权都不全掌握在你自己手里。

而在 RoCEv2 的世界里，交换机还是你机房里那些以太网交换机，光纤布线和监控平台还是熟悉的那一套，甚至连原本管业务网的网络工程师都可以直接上岗，扩容时也不用为了「训练专网」单独重建一套采购和供应链流程。

不过，天下没有免费的午餐：原生以太网在设计之初就坦然接受「拥塞时丢包」，而搬过来的 IB 可靠连接（RC）传输层在丢包之后使用的是回退 N 帧（Go-Back-N）重传策略，只要漏掉一个包，窗口里后面已经飞出去的报文就得全部返工。

> [!note] 备注：一句话看穿 IB 与 RoCEv2 的分野
> InfiniBand 把「不丢包」做进了交换机硬件和链路层协议里，而 RoCEv2 把「不丢包」做成了一套必须覆盖全网每台交换机和每台主机的配置制度。设备是花钱一次买来的，制度则是要靠团队日复一日去维护的。

正是这条「设备 vs 制度」的分界线，一路向下决定了我们接下来要看的报文封装、控制平面、地址体系和排障方式。

## 逐跳拆解报文封装：从物理层到 BTH、RETH 的并排对比

很多人讨论 IB 和 RoCEv2 时，很容易滑向「我觉得 IB 延迟 1 微秒、RoCE 延迟 2 微秒」这种缺少上下文的印象对比。

要想让讨论真正落地，我们必须把两套协议栈从物理层一直排到传输层，像解剖标本一样，把一颗 RDMA Write 报文在两种网络里穿的「衣服」一层层剥开对比。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph IB_STACK["InfiniBand 协议栈（IBTA 一贯到底）"]
        direction TB
        IT["IB 传输层：BTH + RETH<br/>携带目标 QP、PSN、远端虚拟地址与 rkey"]
        IN["IB 网络层：GRH<br/>仅跨子网或多播场景出现"]
        IL["IB 链路层：LRH（8 字节）<br/>16 位 LID 转发 + 信用流控 + VL 虚拟通道"]
        IP["IB 物理层：专用线缆与光模块编码"]
        IT --> IN --> IL --> IP
    end

    subgraph ROCE_STACK["RoCEv2 协议栈（IB 传输层骑在 UDP 上）"]
        direction TB
        RT["IB 传输层：BTH + RETH<br/>完全复用，ibverbs 接口零改动"]
        RU["UDP 头（8 字节）<br/>固定目的端口 4791"]
        RI["IP 头（20 字节）<br/>IPv4 或 IPv6，支持三层路由"]
        RE["以太网头（14 字节）<br/>MAC、VLAN 与 802.1p 优先级"]
        RP["以太网物理层 PHY 与光模块"]
        RT --> RU --> RI --> RE --> RP
    end

    IT -.->|"同一套 verbs 与 BTH/RETH 语义"| RT
    IL -.->|"无损由硬件信用内建"| RE
    RE -.->|"无损须靠 PFC / ECN 外挂补齐"| RU

    classDef ib fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef roce fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef trans fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class IT,RT trans
    class IN,IL,IP ib
    class RU,RI,RE,RP roce
```

图 1 InfiniBand 与 RoCEv2 从物理层到传输层的协议栈并排封装对照

如上图所示，两套协议栈最顶部那一层其实完全长着同一副面孔，里面装着两个决定 RDMA 零 CPU 介入的核心报文头：一个是 BTH（Base Transport Header，基础传输头），记录着目标队列对编号（QPN）、操作码和报文序列号（PSN）；另一个是 RETH（RDMA Extended Transport Header，扩展传输头），直接装着远端内存的虚拟地址、远端访问密钥（`rkey`）以及这次要写入的 DMA 长度。

当接收端网卡收到一颗数据包、拆开看到 BTH 和 RETH 时，它根本不需要打扰主机 CPU，自己就知道该查哪一个 QP 的页表、把这段数据直接 DMA 写进对端用户进程的哪个虚拟地址。

接下来，我们跟着这颗 RDMA Write 报文真正走出主机网卡，逐跳看清它在两套网络里的转发轨迹差异。

先看左侧的 InfiniBand 旅程：在同一个集群子网内部，报文根本不需要所谓「网络层」的 GRH（Global Routing Header，全局路由头），它直接套上一层只有 8 字节的 LRH（Local Routing Header，本地路由头），里面装着 16 位的目的 LID、4 位的服务级别 SL 以及当前跳选用的虚拟通道 VL，末尾再补上用于校验完整性的 VCRC 与 ICRC 字段。

当这颗报文冲进第一台 IB 交换机时，交换机的数据面极度干净——它既不需要懂 IP 子网，也不需要查复杂的邻居 ARP 表或递减 TTL，只需拿那 16 位的目的 LID 去查一张由管理软件预先算好并灌入硬件的线性转发表，确认对面端口还握有足够的信用额度，然后顺着出端口转发出去就完事了。

这里的信用流控单位是 `64` 字节：对端接收缓冲每腾出额度就逐跳归还信用，手里没有额度时本端硬件绝不强行发包，因此整个单子网内的转发既短又稳。

再看右侧的 RoCEv2 旅程：BTH 和 RETH 原封不动照搬过来，可是底下硬生生多穿了三层以太网的外衣——14 字节以太网帧头（不含 4 字节 VLAN 标签时）、20 字节 IPv4 头部（携带着决定 QoS 的 DSCP 和决定拥塞通知的 ECN 字段）以及 8 字节 UDP 头部（固定目的端口 `4791`）。

这颗报文离开主机 A 的网卡后，先进入接入层 Leaf 交换机：Leaf 剥开二层以太网帧头、查 IP 路由表做三层转发、递减 TTL、按五元组做 ECMP 哈希选中一条上行 Spine 链路，再重新封装上一跳 Spine 的 MAC 地址发出；到了 Spine 重复一遍三层查表和转发，再落到对端 Leaf，最后送到主机 B 网卡剥离全部外层头，把 BTH 和 RETH 交给硬件 RDMA 引擎落盘。

不妨把这两条路径的头部开销算成一笔清晰的算术账：RoCEv2 外层多出 `14 + 20 + 8 = 42` 字节，而 IB 单子网只有 `8` 字节 LRH，每颗包整整多出 `34` 字节固定开销。

如果算上 12 字节 BTH、16 字节 RETH 和 4 字节 ICRC 校验（合计 32 字节传输层固定头，外加 14 字节以太网前导等不计入 L2 载荷时）：当业务载荷是 `64` 字节极小同步包时，IB 总包长约为 `104` 字节，而 RoCEv2 高达 `138` 字节，额外开销占比多了将近三分之一；当载荷扩大到 `4,096` 字节满 MTU 分段时，34 字节差异已经稀释到不足 `1%`；到了几百 KB 的大梯度块时，更是微乎其微。

这也从字节层面解释了一个常被观察到的现象：为什么在极小消息密集的张量并行同步里，IB 相比 RoCEv2 的效率优势会明显高于大块带宽测试。

顺带提一下固定目的端口 `4791` 的作用：以太网交换机的 ACL、防火墙规则以及你在主机上敲下的 `tcpdump` 抓包命令，全都是靠识别 `UDP dst port 4791` 来把 RoCEv2 流量从海量的普通 HTTP、SSH 和监控流量里一眼认出来的。

说到这里，不妨把早年被淘汰的 RoCEv1 也拉出来跑一趟，看看少了一个 UDP/IP 头究竟会带来怎样的组网绝境。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph V1["RoCEv1：二层专用以太网类型，无法跨越三层"]
        A1["主机 A"] -->|"Eth（0x8915）+ BTH"| S1["接入交换机<br/>仅按 MAC 地址转发"]
        S1 -->|"仅限同一二层广播域"| A2["主机 B"]
        S1 -.->|"遇到三层路由器直接丢弃"| DEAD["广播域边界中断"]
    end

    subgraph V2["RoCEv2：标准 UDP/IP 封装，支持多级 CLOS"]
        B1["主机 A"] -->|"Eth + IP + UDP:4791 + BTH"| L1["Leaf 交换机"]
        L1 -->|"ECMP 哈希选路"| SP["Spine 交换机"]
        SP --> L2["Leaf 交换机"]
        L2 --> B2["主机 B"]
    end

    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef good fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef node fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class DEAD bad
    class L1,SP,L2 good
    class A1,A2,S1,B1,B2 node
```

图 2 RoCEv1（二层 `0x8915`）与 RoCEv2（三层 UDP `4791`）在多级拓扑下的转发边界对照

从上图中不难看出，RoCEv1 用专用 EtherType `0x8915` 直接承载 IB 传输层，报文里压根没有 IP 地址，所有交换机只能老老实实按 MAC 地址在同一个二层广播域里转发，既过不了三层路由器，也用不上 ECMP（等价多路径）来分摊上行链路流量。

一旦训练集群规模超过单台接入交换机的端口容量，必须搭起 Leaf-Spine 多级 CLOS 网络时，RoCEv1 当场就出局了；而 RoCEv2 靠套上一张 UDP/IP 身份证，顺利跨过了三层边界，可以自由穿越 VLAN、子网和多级 Spine 交换机。

不过，这枚三层可路由的勋章也立刻带来了一个硬币反面的难题：在 RoCEv1 的小二层域里，你只要盯住一台交换机配对队列就行；可到了 RoCEv2 的多级三层网络里，PFC 暂停帧依然只能工作在二层相邻两跳之间，这就逼着运维团队把路径上的每一台 Leaf、每一台 Spine、每一个上行端口的队列映射和流控策略统统配成同一套契约，漏配任何一跳都会在那里裂开一个静默丢包点。

至于写代码的人最关心的 `ibverbs` 接口兼容性，确实如前所说，`ibv_open_device`、`ibv_alloc_pd`、`ibv_reg_mr`、`ibv_create_qp` 和 `ibv_post_send` 这些 API 函数在两套网络上几乎一模一样。

但是，需要明确的是，**这种等价只停留在函数签名层面，往下藏着三处实打实的不等价，漏改一处就会「建链成功却无完成事件」。**

第一处是地址句柄（Address Handle）的填法：在原生 IB 里，你在单子网内只需要填对端的 16 位 `dlid` 就够了；到了 RoCEv2 里根本没有 LID 的概念，你必须改填对端 128 位 GID，同时显式把 `ah_attr.is_global` 标志置为 `1`，否则网卡不会携带 GRH/IP 头信息，发出去的包连路由都出不去。

第二处是服务等级到硬件队列的映射：IB 用 4 位 SL（Service Level）映射虚拟通道 VL，整张映射表由子网管理器统一下发到全网；而 RoCEv2 则要靠 IP 头里的 DSCP 字段与以太网帧的 802.1p PCP 优先级共同完成，必须靠主机网卡和每一跳交换机人工对齐。

一旦映射表歪了一格，就会发生「PFC 明明开在了队列 3 上，业务报文却悄悄跑进了没开保护的队列 0」这种极其折磨人的事故。

第三处是路径 MTU 的协商逻辑：IB 的 Path MTU 是子网管理器在算路时自动取路径上所有设备的最小值并下发的；RoCEv2 没有中央大脑，必须靠两端手动配置对齐。

而且更绕人的是，IB 语义里的 RDMA MTU（`256`、`512`、`1024`、`2048`、`4096` 字节）描述的是单个 RDMA 报文载荷分段大小，跟以太网口常见的 `1500` 或巨帧 `9000` 字节根本不是同一个口径——主机网口配了 `9000`，如果 RDMA 设备 `active_mtu` 停在 `1024` 甚至交换机中间某一段没开巨帧，大块传输立刻就会暴露分片异常或速率塌陷。

## 五个维度的选型判据：性能确定性、可路由、无损责任、运维形态与多路径

聊到选型，最没有决策价值的比较就是甩出两张纸面跑分图说「A 比 B 快 0.5 微秒」。

对于一套要稳定服役三到五年的训练集群网络而言，纸面速率数字会随着 HDR/NDR/XDR 和 200G/400G/800G 的代际更替不断拉平，真正决定三年后运维团队是睡安稳觉还是半夜爬起来救火的，其实是下面这五个结构维度。

| 对比维度 | InfiniBand | RoCEv2 | 差异的底层根源 |
| :--- | :--- | :--- | :--- |
| 性能与尾延迟确定性 | 端到端略低且拥塞时以背压平滑降速，线速由硬件原生承诺 | 同代际带宽同量级，但拥塞丢包即触发 RC 回退 N 帧重传，尾延迟易放大 | 链路层信用流控 vs 以太网尽力而为语义，外加 8 B vs 42 B 头部差 |
| 可路由性与域边界 | 单播 LID 约 4.8 万个（`0x0001`–`0xBFFF`），单子网足够大无需三层路由 | 标准 IP 路由，可跨 Leaf/Spine 与多机房，但跨出可控域即丧失无损保证 | 集中编址的扁平二层转发 vs 分布式 IP 三层转发 |
| 无损实现与责任归属 | 硬件按 VL 虚拟通道逐跳公布 64 字节信用，无需额外配置即可不丢包 | 必须在全网每一跳一致配置 PFC 暂停 + ECN 打标，责任完全落在使用者身上 | 供应商交付的产品属性 vs 团队持续维护的配置契约 |
| 运维复杂度与分布 | 复杂度高度集中于 SM 与专用工具，单次动作影响面大，`ibdiagnet` 全局体检 | 复杂度高度分散于每台交换机队列策略与每台主机参数，主机/交换机两头取证 | 单一管理面集中控网 vs 逐跳分布式 QoS 治理 |
| 成本、生态与多路径 | 单端口成本通常更高且偏向单一供应商；支持 LMC 与自适应路由，负载均衡极细 | 以太网交换机多厂商可选且复用团队；传统 ECMP 按五元组哈希，大流易撞车 | 封闭一体化生态 vs 开放通用硬件生态与哈希流碰撞限制 |

把上面这张总表拆开细看，其中有三处常被架构师在评审会上轻飘飘略过的细节，我特别想单独摊开算清楚。

第一处是「性能确定性」里的多路径负载均衡账。

大模型训练的集合通信，流量画像和传统微服务完全不一样：微服务是成千上万条细碎短流，靠 ECMP（Equal-Cost Multi-Path）做五元组哈希大概率能均匀撒在所有 Spine 上行链路上；可训练作业往往只有少数几条吞吐高达数百 Gb/s 的超级大流（Elephant Flow）。

你可以想象一下一个极容易撞车的算例：一台 Leaf 交换机挂着 `4` 条 `400 Gb/s` 上行链路到 Spine，此刻下联有 `4` 条各自满载的集合通信大流往外冲；由于每条大流都是同一个源目的 IP 和 UDP `4791` 端口，传统五元组 ECMP 哈希只要有 `2` 条大流不幸算到了同一个余数上，那条上行端口立刻就会背上 `800 Gb/s` 的需求被打满并疯狂触发 PFC 反压，而旁边另外某条上行链路的利用率却是 `0%`。

整张网纸面有 `1.6 Tb/s` 上行能力，实际因为一次哈希撞车，有效聚合带宽直接被切掉了将近一半。

想要在以太网侧补齐这块短板，交换机就得支持更激进的逐包喷洒（Packet Spraying）或者流片负载均衡，并配合接收端对乱序到达报文的硬件重排容忍度，而这些能力并不是所有商用以太网型号都标配的。

反观 InfiniBand，它天生准备了两件武器：一件叫 LMC（LID Mask Control，LID 掩码控制），可以让单个 HCA 端口一口气拿到 `2^LMC` 个连续的 LID（例如 `LMC=2` 时一个端口就拥有 4 个不同 LID），从而天然把不同流打散到多条等价路径上；另一件则是交换机硬件级的自适应路由（Adaptive Routing），可以实时盯着各个出端口的队列水位动态挑选最闲的路径分流，不用去赌五元组哈希的运气。

第二处是「跨出可控域」的现实边界。

很多人喜欢夸 RoCEv2 能走标准 IP 三层路由，甚至幻想用它直接跨机房、跨云专线去拼算力集群。

**需要明确的是，RoCEv2 的「可路由」只保证 IP 包能到达对端，并不保证沿途每一跳设备都为你开启了 PFC 和 ECN。**

只要中间夹了一段租用专线、第三方托管机房或者不支持无损流控的骨干核心路由器，那个节点就是整条链路的无损黑洞，丢包重传会瞬间吞掉所有 RDMA 优势——真遇上跨城互联，与其假装无损还能成立，不如在边界做明确收敛和流量调度。

第三处是「运维动作形态」的集中与分散之别。

IB 集群的日常操作数量其实很少——装好 SM 等它 sweep、扩容机器插上线自动分配 LID、日常看 `sminfo` 和跑 `ibdiagnet` 巡检——不过每一个控制面动作（比如升级交换机固件与 SM 版本）影响面都极大，必须具备专门的 IB 知识。

RoCEv2 集群恰恰相反：单台交换机策略变更或者单台主机改 MTU、改 GID 看起来影响面都很小，可是全网动作总数庞大得惊人，一旦某次扩容新上架了一台交换机却漏刷了一条 DSCP 映射，整个集群就会在经过这台交换机的特定通信对上表现成神出鬼没的「偶发慢」，你必须把配置一致性做成自动化巡检才能管得住。

把五个维度合起来落到选型决策上，集群规模其实是一块很好的试金石：

- 几十卡以内的小规模试水阶段，通常一台或两台接入交换机就能全覆盖，无损域极小、拓扑简单，复用机房既有以太网设备和团队经验上 RoCEv2 的性价比非常突出；
- 千卡甚至万卡以上的大规模集群，网络会扩展成多级 CLOS，一旦某台汇聚交换机的 PFC 参数漂移引发风暴或停摆，烧掉的就是以天为单位的昂贵 GPU 机时。如果团队没有一支成熟到能把无损一致性做成自动化巡检和变更门禁的专职网络团队，且能够接受单一供应商整套交付，InfiniBand 买来的其实是宝贵的交付速度与确定性；
- 如果多厂商议价和复用既有网络团队是铁定的组织约束，那你就必须先下决心把「无损域治理」作为基础设施工程补齐——包括自动化配置下发、基线漂移告警和交换机/主机联动取证平台——然后再放心大规模铺开 RoCEv2。

> [!warning] 警告：尽量避免在同一集群里长期并存 IB 与 RoCEv2 两张网
> 不少团队在过渡期会同时养着一套 IB 集群和一套 RoCEv2 集群，初衷是「平滑演进、分散风险」。可落到真实运维里，这意味着你必须同时维护两套技能树、两套监控面板、两套自动化脚本和两套故障排查手册，团队人力成本直接翻倍，故障定位效率却大幅稀释。真要做技术路线切换，让一套网络把业务整批搬走再下线另一套，远比长期混养可控得多。

## IB 独有的控制平面：Subnet Manager 如何算路、为什么会「静默宕机」

看完上面的五维度总表，你肯定注意到了一个非常刺眼的不对称：InfiniBand 有一块 RoCEv2 根本没有的核心组件——子网管理器（Subnet Manager，简称 SM）。

很多刚接触 IB 的工程师容易把 SM 误当成类似监控面板那样的「可选运维工具」，觉得就算它挂了一会儿也不打紧。

其实这个认知非常危险：**SM 绝不是锦上添花的管理插件，它是整张 InfiniBand 网络能够成立的前提和大脑。**

在硬件部署上，SM 本质上是一个软件进程，既可以跑在某台交换机内置的管理模块里，也可以跑在集群里几台独立的 Linux 管理服务器上（开源实现最出名的是 `opensm`）。

SM 通过一套名叫 SMI（Subnet Management Interface）的管理通道，与每一台交换机和每一张主机网卡（HCA）上的 SMA（Subnet Management Agent，交换机的 SMA 固定实现在 `0` 号管理端口上）互发 SMP（Subnet Management Packet）管理报文，独立包揽了四件大事：

1. 拓扑发现：像画地图一样遍历全网每一个物理端口，摸清设备类型、端口数量、相邻关系和协商速率，拼出完整的子网拓扑图；
2. 地址分配：为每一个活跃端口分配全局不冲突的 16 位 LID，如果开启了 LMC，还要一次性分配 `2^LMC` 个连续 LID 供多路径使用；
3. 路由计算：运行指定的路由算法算出任意两个端口之间的最优下一跳，然后把算好的单播线性转发表和多播转发表灌进每一台交换机芯片里。常见路由引擎包括默认的最小跳数（`minhop`）、专门面向 Fat-Tree 避免下行拥塞的上下行路由（`updn`/`dnup`）、胖树专用路由（`ftree`）以及环面网络专用的 `torus-2QoS`；
4. 策略与隔离下发：把用于多租户隔离的分区键（P_Key）成员表、以及决定 QoS 的 SL 到 VL 映射表逐一下发给所有端口。

下面这张时序图完整还原了 SM 控制面与业务 QP 数据面之间「平时井水不犯河水、一旦出事极易静默」的真实关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant SM as "主 Subnet Manager (opensm)"
    participant SW as "交换机 SMA (Port 0)"
    participant HCA as "主机网卡 HCA SMA"
    participant QP as "已建立的业务 QP"

    SM->>SW: "1. 发送 SMP 查询 NodeInfo 与端口邻居"
    SW-->>SM: "2. 返回拓扑图、速率与链路状态"
    SM->>SM: "3. 按路由引擎（minhop / updn / ftree）计算路径"
    SM->>HCA: "4. 下发 LID、P_Key 与 SL-to-VL 映射"
    SM->>SW: "5. 下发单播线性转发表与多播转发表"
    Note over SM: "进入稳态：周期性执行拓扑 sweep"
    QP->>QP: "6. 数据面直接按 LID 查交换机硬件表转发，完全不问 SM"
    Note over SM,SW: "主 SM 挂掉：存量 QP 照常狂飙，但新节点拿不到 LID、断链无法重算"
```

图 3 InfiniBand Subnet Manager 控制面拓扑下发与数据面解耦运行序列

从上图中不难看出，IB 的数据面和 SM 控制面是彻底解耦的：转发表一旦写进交换机 ASIC，每秒数百 Gb/s 的梯度流量根本不会经过 SM。

这也正是 IB 运维里最阴险、也最容易让人掉以轻心的「静默宕机」陷阱。

**当唯一一台主 SM 崩溃或重启后，存量业务流量表面一片祥和，真正废掉的是全网所有需要重算与分配的能力。**

不妨顺着真实时间线推演一次无主备单点 SM 挂掉后的完整事故过程：

- 第 0 小时，跑着唯一 `opensm` 的管理机因内核补丁重启失败，此时监控大屏上所有交换机端口依然显示 `LinkUp`，正在跑的千卡训练任务步时稳如泰山，没有任何一条告警弹出来；
- 第 1 天，机柜里某根光模块闪断了一下切换到另一根备用链路，由于没有 SM 执行 sweep 重算转发表，经过原来那条路径的一批流量当场掉进路由黑洞开始报错，运维却以为只是普通物理链路故障；
- 第 3 天，业务紧急扩容上架新节点，接上光纤后 `ibstat` 里端口状态确实变亮了，可是它的 LID 死死停在 `0`，怎么也加不进集群，这时候团队才恍然大悟去敲 `sminfo`，发现 SM 早死了三天；
- 第 3 天下午，有人急忙把 `opensm` 重新拉起来，偏偏当初没有打开 LID 持久化，新一轮 sweep 把全网 LID 重新洗了一遍牌——结果原本正欢快跑着的存量业务 QP 地址向量里存的还是旧 LID，成千上万个连接瞬间集体失效，整座千卡集群彻底瘫痪。

这个事故时间线里最让人后背发凉的地方在于，前三天没有一条错误日志来自 SM 本身，而真正引爆全网大瘫痪的最后一击，恰恰是「无准备地重启了 SM」。

那么顺着工程规模再追问一句：既然 IB 单播 LID 只有 16 位（可用空间 `0x0001` 到 `0xBFFF`，约 4.8 万个地址，另有多播 `0xC000`–`0xFFFE` 和发现期宽松地址 `0xFFFF`），千卡万卡集群会不会先把 LID 耗尽呢？

我们不妨按「每台节点 8 张 GPU、每节点配 2 个活跃 HCA 端口、两层 CLOS 组网、使用 64 口交换机」的假设做一次快速量级推算：

- 128 节点规模：主机侧大约消耗 256 个 LID，交换机物理端口与 0 号管理端口合计几百个，总体还在千级以内，距离上限远得很；
- 1,024 节点规模：主机侧约 2,048 个 LID，交换机侧几千个，总量仍控制在万级以内，依然保有充足余量；
- 4,096 节点规模：主机侧约 8,192 个 LID，加上庞大的多层交换机端口数，总量就会开始逼近数万量级，此时如果再随意把 LMC 调大（每个端口消耗乘以 `2^LMC`），地址空间就会迅速吃紧。

不过，在真实集群里，往往远在 LID 用光之前，SM 自身的单线程计算瓶颈就已经先一步撞墙了。

因为开源 `opensm` 长期采用单线程处理主体扫描循环，随着全网端口数飙升到数万级，每一轮全量拓扑 sweep、路径重算和转发表批量下发的耗时都会急剧拉长，直接拖慢故障后的网络收敛窗口。

这就决定了我们在生产架构里对 SM 的三条硬性要求：

第一，绝对不允许跑单点 SM，至少部署一主一备（通过 `SMInfo` 协议选主，优先级高者胜出、同优先级 GUID 小者胜出），并显式错开主备优先级保证切换顺序可预期；同时把 `sminfo` 存活与主备切换事件单独拉进核心告警里。

第二，必须打开 LID 分配矩阵的磁盘持久化选项（在 `opensm` 中把 GUID-to-LID 映射落盘并在重启时重新加载，具体参数项以当前版本的 `man opensm` 为准），彻底杜绝重启洗牌摧毁存量 QP。

第三，合理分离故障域：低于百节点的小规模子网可以用交换机内置 SM 省事；到了千节点以上，强烈建议把 SM 迁到独立管理服务器上主备部署，而且管理网络必须与业务训练网络物理分离，否则业务网一抖动连带着 SM 心跳也跟着断。

如果你使用的是商业全套方案，厂商托管 SM（典型如 NVIDIA 的统一网络管理平台）会把 `opensm` 缺少的图形化拓扑、遥测告警、多播编排、自适应路由高级调优和交换机固件升级流水线打包补齐，代价则是额外的授权费用和进一步加深的供应商绑定。

把三类常见 SM 部署形态放在一起对照，边界其实非常清楚：

- 交换机内置 SM：随设备启动、无需额外准备管理服务器，适合百节点以下、不想养第二套控制面系统的场景；短板是受制于交换机管理模块有限的 CPU 和内存，且主备与转发硬件共享故障域；
- 独立服务器部署开源 `opensm`：零授权费用、完全可控且便于脚本化和纳入既有监控体系，适合有 Linux 运维能力并需要清晰故障域隔离的中大型集群；短板是缺少开箱即用的图形化拓扑、性能遥测和固件编排，且单线程 sweep 在万级端口下会逐步吃紧；
- 独立服务器部署厂商商业 SM：功能最齐全，原生覆盖遥测、告警、多播界面和升级编排，适合高 SLA 要求的超大规模 IB 集群；代价是持续授权费用与绑定加深。

无论最终选了哪一种形态，有一条底线绝对不能退让：**控制面 SM 的故障域必须与数据面转发设备分离到「单台机柜或单台管理机宕机不会同时带走主备 SM」的程度。**

在日常巡检里，下面这两条查询命令能让你三秒钟摸清当前子网的控制面健康状况：

```bash
# 查看当前主 SM 的 LID、GUID、优先级和活动状态（MASTER / STANDBY）
$ sminfo
sminfo: sm lid 1 sm guid 0x0c42a10300881234, activity count 84912 priority 15 state 3 SMINFO_MASTER

# 列出子网内全部活跃交换机及其 LID、端口数和描述信息
$ ibswitches | head -n 5
Switch  : 0x0c42a10300990001 ports 64 "ib-leaf-01" enhanced port 0 lid 2 lmc 0
Switch  : 0x0c42a10300990002 ports 64 "ib-leaf-02" enhanced port 0 lid 3 lmc 0
```

把目光停在 `sminfo` 输出末尾的 `priority 15 state 3 SMINFO_MASTER` 字段上，你可以在巡检脚本里周期性核对两件事：当前主 SM 的 GUID 是不是预期中那台高优先级节点，以及 `activity count` 计数器是不是在持续递增（如果卡死不动，说明 SM 进程可能已经假死挂起）。

## 地址体系与头号陷阱：LID、GID 派生规则与 GID Index 翻车现场

如果说 Subnet Manager 是 IB 运维最容易被忽略的后台定时炸弹，那么 **GID Index 就是 RoCEv2 部署与日常排障里翻车频率排名第一的头号陷阱。**

要彻底搞懂这个陷阱，我们得先把两套网络的地址体系对齐看一眼。

在 InfiniBand 世界里，一个端口同时拥有三个层次的标识：第一个是烧录在网卡硬件里永不改变的 64 位 GUID（Globally Unique Identifier，前段编码了厂商信息），它代表「你是谁」；第二个是 SM 分配的 16 位临时地址 LID，它代表「你现在坐在哪儿」，专为交换机高速查表设计；第三个是 128 位的 GID（Global Identifier），由子网前缀拼接 GUID 构成，长得很像 IPv6 地址，平时只在跨子网和多播里上场。

到了以太网承载的 RoCEv2 里，硬件里根本不存在 LID 这个东西，交换机只认 MAC 和 IP，所以 RoCEv2 必须强制使用 128 位 GID 来完成所有寻址。

而 RoCEv2 最精妙、也最容易让人犯迷糊的地方在于：它并不是靠一个中央管理软件来分配 GID 的，而是由内核驱动监听每张以太网网卡（`netdev`）上的 IP 地址变化，动态生成一张有序的 GID 数组表。

具体怎么生成呢？如果你在 `ens1f0np0` 上配了一个 IPv4 地址（比如 `192.0.2.10`），驱动就会把它自动映射成一个 IPv4-mapped IPv6 格式的条目 `::ffff:192.0.2.10`；与此同时，网卡还会用 MAC 地址按 EUI-64 规则派生出一个 `fe80::` 开头的链路本地地址。

而且因为 IBTA 允许同一个地址同时服务于两代协议，驱动通常会为同一个 GID 值连着塞进两条记录：一条标记为 RoCEv1（走以太类型 `0x8915`），一条标记为 RoCEv2（走 UDP 端口 `4791`）。

下面这张流程图把 IP 配置、GID 表下标与最终线上报文长什么样彻底串成了一条线。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    IP["netdev 上配置的 IP<br/>（IPv4 或 IPv6 / 链路本地）"] --> TBL["内核动态生成 GID 表<br/>有序数组 index 0, 1, 2, 3 ..."]
    TBL --> TY["sysfs: gid_attrs/types/N<br/>标明 RoCEv1 或 RoCEv2"]
    TBL --> ND["sysfs: gid_attrs/ndevs/N<br/>标明绑定的物理 netdev"]
    TY --> IDX["选定下标 GID Index = N"]
    ND --> IDX
    IDX --> QP["写入 QP 属性<br/>ah_attr.grh.sgid_index"]
    QP --> PKT["决定线上报文封装<br/>v1 走 0x8915（不可路由）<br/>v2 走 UDP 4791（可三层路由）"]

    classDef src fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef crit fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef out fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class IP src
    class TBL,TY,ND mid
    class IDX,QP crit
    class PKT out
```

图 4 RoCEv2 GID 表动态生成、GID Index 下标选定与报文封装的对应关系

如上图所示，你在建链或配 NCCL 环境变量时填进 `sgid_index` 的那个小小整数，实际上一次性同时绑定了三件性命攸关的事：**用哪一个源 IP 发包、从哪一张物理 `netdev` 网卡出去、以及报文最终封装成 RoCEv1 还是 RoCEv2。**

在常见的 `mlx5` 系列网卡上，你经常会看到这样一种经典排列：index `0` 是 `fe80::` 链路本地地址的 RoCEv1，index `1` 是 `fe80::` 链路本地地址的 RoCEv2，index `2` 是 `::ffff:192.0.2.x` 可路由 IPv4 映射地址的 RoCEv1，index `3` 才是 `::ffff:192.0.2.x` 可路由 IPv4 映射地址的 RoCEv2。

可麻烦就麻烦在：这套排列顺序根本不是任何规范强制死磕的铁律。它极度依赖驱动版本、固件配置，甚至跟开机时 `NetworkManager` 或配置脚本往网卡上挂载 IP、VLAN 子接口、IPv6 双栈地址和辅助 IP 的先后顺序息息相关。

只要某台机器上链路本地地址先注册、业务 IP 后添加，或者在网卡上新挂了一个带 VLAN 的子接口，原本稳稳排在 index `3` 的那个「可路由 IPv4 + RoCEv2」条目就会悄悄往后顺延到 index `4` 甚至 `5`。

如果你偷懒在集群 Ansible 模板或 Helm Chart 里硬编码写死了 `NCCL_IB_GID_INDEX=3`（或者网上老教程里常写的 `1`），那么那几台顺序错位的机器一上线就会要么初始化报 `ibv_query_gid` 错，要么静默选错成 RoCEv1 甚至错误网段的 `netdev`，让整个多机训练直接卡在黑洞里。

> [!warning] 注意：绝对不要把某个集群上看到的 GID Index 编号当成全局标准抄进配置模板
> 任何线上部署脚本和容器启动 entrypoint，都必须通过读取 `show_gids` 或 `/sys/class/infiniband/` 下的元数据动态自检出正确的下标，而不是盲信写死的 `1`、`2` 或 `3`。

在真实服务器上，我们有三条彼此可以交叉印证的查验路径，我直接把命令和典型输出贴出来给你看：

```bash
# 方式 1：用 show_gids 一眼看清全部下标、IPv4 对应关系、协议版本和绑定网卡
$ show_gids
DEV     PORT    INDEX   GID                                     IPv4            VER     DEV
---     ----    -----   ---                                     ----            ---     ---
mlx5_0  1       0       fe80:0000:0000:0000:0c42:a1ff:fe88:1234                 v1      ens1f0np0
mlx5_0  1       1       fe80:0000:0000:0000:0c42:a1ff:fe88:1234                 v2      ens1f0np0
mlx5_0  1       2       0000:0000:0000:0000:0000:ffff:c000:020a 192.0.2.10      v1      ens1f0np0
mlx5_0  1       3       0000:0000:0000:0000:0000:ffff:c000:020a 192.0.2.10      v2      ens1f0np0

# 方式 2：直接查 sysfs（三个文件严格按 index 一一对应，最适合写自动化脚本）
$ cat /sys/class/infiniband/mlx5_0/ports/1/gid_attrs/types/3
RoCE v2
$ cat /sys/class/infiniband/mlx5_0/ports/1/gid_attrs/ndevs/3
ens1f0np0
$ cat /sys/class/infiniband/mlx5_0/ports/1/gids/3
0000:0000:0000:0000:0000:ffff:c000:020a

# 方式 3：核对硬件端口支持的最大 GID 表长度（决定 index 合法上限）
$ ibv_devinfo -d mlx5_0 -v | grep -E "gid_tbl_len|GID\["
```

把目光停在 `show_gids` 的最后一行，你可以同时核对清三道关卡：第一，`VER` 必须是 `v2`（保证封成 UDP `4791` 可三层路由）；第二，`GID` 必须是非全零且非 `fe80::` 的可路由单播地址（对应了 `192.0.2.10`）；第三，最后一列 `DEV` 绑定的必须是真正跑训练流量的那块物理网卡 `ens1f0np0`。

在自动化部署或容器启动脚本里，与其赌所有节点下标一致，不如用下面这段十行不到的 Shell 自检逻辑直接从 `sysfs` 动态定位：

```bash
DEV="mlx5_0"
PORT="1"
WANT_NETDEV="ens1f0np0"
for f in /sys/class/infiniband/${DEV}/ports/${PORT}/gid_attrs/types/*; do
    idx=$(basename "$f")
    ty=$(cat "$f" 2>/dev/null)
    nd=$(cat "/sys/class/infiniband/${DEV}/ports/${PORT}/gid_attrs/ndevs/${idx}" 2>/dev/null)
    gid=$(cat "/sys/class/infiniband/${DEV}/ports/${PORT}/gids/${idx}" 2>/dev/null)
    # 同时满足：RoCE v2、目标 netdev、非全零且非 fe80 链路本地（示例筛选 IPv4 映射项）
    if [[ "$ty" == "RoCE v2" && "$nd" == "$WANT_NETDEV" && "$gid" == 0000:0000:0000:0000:0000:ffff:* ]]; then
        echo "Detected valid GID Index: ${idx} -> ${gid}"
        break
    fi
done
```

这段脚本跑完之后，你一眼就能看出它做了什么——遍历 `/sys/class/infiniband/` 下该端口的每一项下标，强制把「类型是 `RoCE v2`」「绑定网卡匹配 `ens1f0np0`」和「地址是 IPv4 映射的可路由单播地址」三条硬条件全部锁死（如果是纯 IPv6 集群，只需把最后一项换成排除 `0000:0000:*` 与 `fe80:*` 的判断即可）。

如果你是自己写基于 `libibverbs` 的通信组件，也千万别以为 `ibv_query_gid()` 返回 `0` 就万事大吉了：返回 `0` 只代表这个数组下标没有越界，里头躺着的很可能是一串全零或者走不出二层交换机的 `fe80::` 链路本地地址。正确姿势是像下面这样加上显式防御判断：

```c
struct ibv_gid gid;
if (ibv_query_gid(ctx, port_num, gid_index, &gid)) {
    /* 下标越界，当前机器的 GID 表布局与预期不符 */
    return -1;
}
if (is_all_zero(&gid) || is_link_local(&gid)) {
    /* 取到的地址虽然合法存在，但无法跨三层路由器 */
    return -1;
}
```

顺带提一句两套网络在多租户地址隔离上的结构性差异：InfiniBand 用 16 位的分区键（P_Key，最高位标明完全或受限成员资格，其余 15 位是分区编号），一个子网里理论上能切出超过 32,000 个隔离分区，全部由 SM 集中下发；而 RoCEv2 没有 P_Key，多租户隔离只能依赖以太网的 12 位 VLAN 标签，去掉保留值之后可用上限大约只有 4,000 个，而且需要主机与沿途每一台交换机分散对齐。

对于超大规模公有云或多租户算力平台来说，如果租户规模逼近或超过 VLAN 数量上限，IB 在原生分区隔离这一点上确实保有难以替代的优势。

## 诊断分野、三层版本对齐与三个典型反例

讲到排查线上故障，两套生态因为共用同一个 `ibverbs` 层，最顶上的几把扳手其实是完全一样的：比如用 `ibv_devices` 看本机识别出几张卡，用 `ibv_devinfo` 核对端口是不是 `ACTIVE` 以及 `active_mtu` 是多少，用 `rdma link show` 看链路绑定了哪个 `netdev`，以及用 `perftest` 里的 `ib_write_bw` 跑点对点基线。

不过，哪怕是在共用工具 `ibstat` 的输出里，你也能一眼看出两套生态最直观的基因差异：

```bash
# RoCEv2 端口执行 ibstat 时的关键特征：没有 SM，因此 Base lid 和 SM lid 恒为 0
$ ibstat mlx5_0 1
CA 'mlx5_0'
        Port 1:
                State: Active
                Physical state: LinkUp
                Rate: 400
                Base lid: 0
                LMC: 0
                SM lid: 0
                Link layer: Ethernet
```

把目光停在上面输出里的 `Base lid: 0`、`SM lid: 0` 和 `Link layer: Ethernet` 这三行上。很多刚从 IB 转战 RoCEv2 的工程师看到 `Base lid: 0` 和 `SM lid: 0` 会吓一大跳，以为是子网管理器挂了；其实对以太网模式来说，这再正常不过——因为压根不存在 SM 和 LID，真正要查的地址在 `show_gids` 里。

可一旦往下跨过 verbs 层进入链路和交换机内部，两套生态的排障工具链就会立刻分道扬镳：

- 在 InfiniBand 这一侧，所有设备、线缆和端口计数器都统一归属同一个 SM 管理面。你敲一条 `sminfo` 就能看清主备 SM 状态，敲 `iblinkinfo` 和 `ibnetdiscover` 就能拉出全网拓扑连线和降速端口，敲 `perfquery` 和 `ibqueryerrors` 能查拥塞和误码，敲 `ibtracert` 可以还原两个 LID 之间真实跳过的每一台交换机，甚至一条 `ibdiagnet` 就能直接生成覆盖整张子网的全量体检报告；
- 在 RoCEv2 这一侧，压根没有 `ibdiagnet` 这种上帝视角的全局体检入口。主机上的暂停帧计数和队列丢弃得用 `ethtool -S` 看，驱动和固件得用 `ethtool -i` 看，PFC 位图与 trust 模式得用 `mlnx_qos` 和 `lldptool`（用于查看 DCBX 协商出来的 PFC 配置）看，允许的 RoCE 版本得用 `cma_roce_mode` 看，固件层开关得靠 `mlxconfig`/`mstconfig` 看，而且交换机侧的缓冲水位和丢包计数又归另一套交换机操作系统统计口径管，排查一次复杂故障往往得主机侧和交换机侧两头取证对齐。

抓包行为也有一个极容易让人踩空的纪律差别：原生 IB 链路根本不走以太网栈，`tcpdump` 在上面抓不到任何可读报文，只能依靠 `perfquery` 等计数器增量间接推理；RoCEv2 虽然能用 `tcpdump` 抓到 UDP `4791` 的外层帧，但里面载荷是紧凑的 BTH/RETH 二进制字段，不按协议头手动解析也看不懂具体是哪条 QP 和操作码。

记住这条现场纪律：**抓不到包绝不等于没有流量，抓到了 UDP `4791` 也不等于你看懂了事务。**

为了避免在线上故障时一上来就钻进错误的层里兜圈子，我把两套栈的分叉排查顺序画成了下面这张决策图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    START["RDMA 不通、报错或带宽不达标"] --> Q1{"ibv_devinfo 能看到设备<br/>且端口为 ACTIVE？"}
    Q1 -->|"否"| FIX_DRV["下沉到驱动与固件层：<br/>dmesg 查 mlx5_core<br/>ethtool -i 核对驱动与 fw_ver"]
    Q1 -->|"是"| Q2{"链路类型是 IB 还是以太网？"}
    Q2 -->|"InfiniBand"| IB1["ibstat 查 LID 与 SM 标志<br/>sminfo 确认主备存活"]
    IB1 --> IB2["iblinkinfo 核对拓扑与降速"]
    IB2 --> IB3["perfquery / ibdiagnet 全局体检"]
    Q2 -->|"RoCEv2"| RO1["第一步：show_gids 核对 v2<br/>可路由地址与绑定 netdev"]
    RO1 --> RO2["第二步：ethtool -S 查 pause<br/>与 rx/tx discard 计数"]
    RO2 --> RO3["第三步：mlnx_qos / lldptool<br/>核对 PFC、DSCP 与交换机一致"]
    RO3 --> RO4["第四步：mlxconfig q 核对<br/>链路模式与拥塞控制开关"]

    classDef start fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef dec fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ib fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef roce fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef drv fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class START start
    class Q1,Q2 dec
    class IB1,IB2,IB3 ib
    class RO1,RO2,RO3,RO4 roce
    class FIX_DRV drv
```

图 5 InfiniBand 与 RoCEv2 从设备层分叉的标准化排障决策路径

从上图中不难看出，在 RoCEv2 侧务必守住「先 `ibv_devinfo` → 再 `show_gids` → 再 `ethtool -S` → 再交换机 PFC/ECN → 最后调 DCQCN 参数」这个五步顺序。

现实里最浪费时间的操作，就是连 GID Index 是不是 `v2` 都还没看一眼，就扎进交换机里反复折腾 ECN 水位，把一个「地址选错」查成了一场「无损网络玄学」。

除了链路与地址，还有一类非常隐蔽的「三方版本错配」常在升级维护或容器化部署后引爆：最底层的网卡固件决定硬件支持哪些 RoCE 版本、链路模式（IB 还是以太网）以及 GID 表长度；中间层的内核驱动 `mlx5_core` 与 `mlx5_ib` 通过硬件命令接口与固件对话；最顶层的用户态 `rdma-core`（含 `libibverbs`、`libmlx5` 和 `librdmacm`）再通过 `/dev/infiniband/uverbs*` 字符设备与内核对话。

下面这组命令可以一次性把三方版本和固件配置基线全部读出来：

```bash
# 1. 查看网卡固件版本与绑定的内核驱动
$ cat /sys/class/infiniband/mlx5_0/fw_ver
$ ethtool -i ens1f0np0 | grep -E "driver|firmware-version"

# 2. 查看内核驱动模块版本（mlx5_core 与 mlx5_ib）
$ modinfo mlx5_core | grep -E "^version|^filename"
$ modinfo mlx5_ib | grep "^version"

# 3. 查看用户态库版本（OFED 发行包口径与系统 dpkg 口径）
$ ofed_info -s
$ dpkg -l | grep -E "rdma-core|ibverbs-providers"

# 4. 读取网卡固件配置（重点核对链路类型 LINK_TYPE_P1 是 IB 还是 ETH，以及 SR-IOV/拥塞开关）
$ mst start && mst status
$ mlxconfig -d /dev/mst/mt4123_pciconf0 q | grep -E "LINK_TYPE|ROCE_CC|SRIOV"
```

这里有一个很容易在批量变更窗口里漏掉的坑：`mlxconfig` 改完 `LINK_TYPE_P1`、SR-IOV 或拥塞控制开关之后**并不会热生效，必须整机冷重启才会真正写进硬件生效**——单靠重启驱动或执行 `ifdown/ifup` 毫无作用，改之前也务必先在同批次机器上执行一次 `q` 留存配置基线。

为了方便你在值班时按现象快速定位根因，我把最常见的三方错配与参数失配症状整理成了下面这张对照表。

| 典型故障现象 | 最可能的底层原因 | 首选取证命令 |
| :--- | :--- | :--- |
| `lspci` 能看到卡，但 `ibv_devinfo` 找不到设备 | 驱动未加载、设备被 `vfio` 直通抢占、固件与驱动命令接口不匹配 | `dmesg`、`lsmod`、`lspci -k` |
| 端口已 `ACTIVE`，但速率远低于标称规格 | 链路模式设反（IB/Eth 错配）、光模块或 DAC 线缆速率降级 | `mlxconfig q`、`ethtool`、`ibstat` |
| QP 建链成功，却始终收不到完成事件 | GID Index 指错、两端路径 MTU 不一致、RDMA 设备与 `netdev` 不对应 | `show_gids`、`ibv_devinfo`、抓包核对 |
| 小消息全通，大块传输骤降或直接失败 | 以太网 MTU（`9000`）与 RDMA `active_mtu`（`1024`/`4096`）口径混淆 | `ibv_devinfo` 查 `active_mtu`、`ip link` |
| 宿主机正常，容器内执行 `ibv_devinfo` 失败 | 容器未挂载 `/dev/infiniband/` 设备或镜像内另装了冲突版 `rdma-core` | 容器内 `ls /dev/infiniband` 与 `ldd` |
| 偶发大面积超时且重传计数持续抬头 | RoCE 无损域某跳配置漂移，或 IB SM 重启未持久化导致 LID 洗牌 | `ethtool -S`、`sminfo`、`ibdiagnet` |

针对版本管理，最稳妥的工程策略只有一条：**三层成套对齐，严禁只升级固件或只升级用户态库的单点操作。**

走厂商发行包（如 MLNX_OFED 或 DOCA OFED）就按配套矩阵整包升级；走 Linux 发行版自带的 `rdma-core`，就把网卡固件死死锁在发行版明确验证过的版本区间里。

到了 Kubernetes 容器化场景里，更要确保宿主机把匹配的设备文件透传给 Pod，千万别在容器镜像里随手 `apt install` 一套和宿主机内核对不上号的 `rdma-core`。（关于 MTU、GID 与队列深度调优细节可延续阅读 [[云原生/RDMA与高性能网络/06 RDMA 性能调优——MTU、GID、QP 与内核参数|RDMA 性能调优]]，而节点内部 GPU 与 PCIe/NVLink 拓扑对照见 [[云原生/AI算力集群工程/02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账|GPU 硬件与互联拓扑]]。）

至于像 LMC 大小、RDMA MTU 分档、RC 重试次数、SM 轮询间隔和交换机 ECN 门限这类「调大一点还是调小一点」的取舍参数，没有任何一张全网通用的魔法数值表：

- 调大 LMC 可以给单端口分配更多连续 LID 以增强等价路径分流，但会让 LID 消耗按 `2^LMC` 成倍膨胀，千级节点前通常不必急着开大，接近地址上限时更要慎用；
- 调大 RDMA MTU 能摊薄每包固定协议头开销，但一旦路径上任何一段设备不支持就会整段受限，而且单包丢失后的回退 N 帧重传成本也更高，稳妥做法是严格与路径最小能力对齐；
- 调大 RC 重试次数可以容忍短暂物理抖动少断连，代价是真断链时作业迟迟不报错白白挂死，因此必须配合训练框架侧的心跳超时统一规划；
- 拉长 SM 轮询间隔可以降低大规模子网的管理面 CPU 与带宽开销，但拓扑变化发现变慢、扩容等待更长，可以在大规模扩容窗口期临时调小并在稳态恢复；
- 调高交换机 ECN 标记阈值能避免轻载误伤，却会让队列积压到接近 PFC 才降速并抬高尾延迟，工程上通常先从偏保守阈值起步，再按实测吞吐与尾延迟双向收紧。

最可靠的工程习惯是给每一次调整记一笔小账：当前值、为什么设为这个值、上次改完后的实测变化。下一次有人问起「为什么这个参数偏偏设成了这个数」，答案就在那条记录里，而不是靠拍脑袋猜。

而在真正执行上线前的最后一次验收时，你可以分别对照两套生态的核心核对项过一遍清单：在 IB 侧，逐项确认 LID 分配已落盘持久化、主备 SM 优先级错开且告警已接入、交换机固件与 SM 版本成套对齐、以及团队熟悉用 `ibdiagnet` 一次性扫出链路降速、误码和拓扑连线错位；在 RoCEv2 侧，则逐项确认每台节点启动脚本都会动态自检 GID Index、路径上所有交换机与主机的 PFC/ECN/DSCP 映射表完全一致、固件/驱动/`rdma-core` 三层版本对齐、并且提前准备好了主机 `ethtool -S` 与交换机队列水位两头取证的联动脚本。

在文章收尾之前，我想用三个在真实算力集群里反复上演过的反例，帮你把今天讲的所有概念钉牢。

第一个反例是「RoCE 不配无损就靠单流测试上线」：部署完 IP 和驱动后跑了一把单流点对点 `ib_write_bw`，轻松跑出漂亮线速，团队就放心地把千卡训练交上去；结果一跑多对一 `all-reduce` 突发，交换机出口队列瞬间溢出丢包，RC 连接触发回退 N 帧重传，重传又反过来灌满链路，步时直接从几百毫秒飙到几十秒。

这时候看 `ethtool -S` 会发现 `pause` 帧几乎纹丝不动而 `discard` 暴涨，说明必须把全网 PFC/ECN/DSCP 补齐并重新用多对一 `incast` 压测验收。

第二个反例是「GID Index 指到了 v1，造成最迷惑人的半通现场」：同一个 Leaf 接入交换机底下的机器跑 RDMA 健步如飞，一旦跨到别的 Leaf 就一直挂住不动，可是用 `ping` 检查 IP 连通性又完全通畅。

其实原因非常简单：`ping` 走的是普通 IP 协议栈，而 RDMA QP 选错了下标 `0` 或 `2`（RoCEv1），发出的 `0x8915` 二层帧在 Leaf 上行三层口就被当场丢弃了；两端各敲一次 `show_gids`，换成可路由的 `v2` 下标并加进启动自检脚本即可根治。

第三个反例是「千节点 IB 只跑了一台无监控的单点 `opensm`」：管理服务器某天做内核补丁重启，监控面板上既没断流也没告警，团队三天后才因为扩容新节点一直卡在 `LID=0` 和局部光纤闪断后路由不收敛察觉到异常；更糟的是有人顺手重启 `opensm` 且没配 LID 持久化，一轮洗牌直接把正在稳健运行的千卡训练任务全部干崩。

应对办法非常朴素却管用：主备双 SM 错开优先级、强制持久化 LID 矩阵、把 `sminfo` 存活状态单独拉进核心告警里。

至于那些只有单机八卡、以推理为主、节点间仅用来拉模型权重和传检查点的集群，根本没必要在这两套高门槛生态之间硬选一个——普通以太网就完全够用；同样地，某些行业合规或公有云环境根本拿不到 IB 硬件，坦然承认这些非技术边界也比空谈选型更务实。

而当你真的要在大规模集群上用 RoCEv2 去承接同步训练流量时，下一道必须翻过去的高墙就是 [[云原生/RDMA与高性能网络/03 RoCEv2 无损网络——PFC、ECN 与 DCQCN|RoCEv2 无损网络]]，以及 [[云原生/RDMA与高性能网络/07 RDMA 故障定位——丢包、PFC storm 与拥塞诊断|RDMA 故障定位]] 中那些没有丢包计数的隐秘故障。

## 总结

在今天这篇文章中，我为你详细讲解了 InfiniBand 与 RoCEv2 这两套主流 RDMA 生态从诞生基因、逐跳报文封装、五维度选型判据一直到控制平面、地址陷阱和排障工具的完整技术分野。

回顾整条推演主线，我们先立住了那个最底层的认知：买 IB 实质是整套买下「一张网」，用硬件信用流控把无损做进设备里；而用 RoCEv2 则是在既有以太网上加了「一条不能丢包的流量」，靠全网一致的 PFC/ECN 把无损做成一套运维制度。随后我们顺着并排栈图拆清了 8 字节 LRH 与 42 字节以太网、IP 和 UDP（`4791`）在极小报文与大块报文上的开销差、RoCEv1 为何因缺少 IP 头而死于二层广播域，以及 `ibverbs` 接口底下地址句柄、QoS 映射和 MTU 三处实打实的不等价。

接着，我们在五个核心维度里算清了 RoCEv2 大流 ECMP 哈希碰撞与跨可控域失效的边界，完整推演了 IB Subnet Manager 解耦转发面所导致的「静默宕机」与重启洗牌事故时间线，比较了内置、开源与商业三类 SM 部署的故障域取舍，并用 `show_gids`、sysfs 自动探测脚本和 `ibv_query_gid()` 防御拆解了 RoCEv2 头号翻车点 GID Index，最后收束在 `ibstat` 判读、三方版本成套对齐、五项核心取舍参数以及三个典型反例上。

归根结底，选择 IB 还是 RoCEv2，本质上是在回答「谁来为不丢包负责」——设备可以花钱买来，制度只能靠团队慢慢养出来。而在下一篇文章中，我就将带你直面 RoCEv2 的深水区，彻底拆透 PFC、ECN 和 DCQCN 这两道防线究竟怎么协同工作、又会在哪些时刻反过来咬伤整座集群。

## 参考资料

1. InfiniBand Trade Association, *IBTA Architecture Specification* & *RoCE Overview*: https://www.infinibandta.org/ibta-specification/
2. NVIDIA Networking Docs, *RDMA over Converged Ethernet (RoCE)* & *MLNX_OFED User Manual*: https://docs.nvidia.com/networking/display/mlnxofedv23102131201lts/
3. `linux-rdma/opensm`, *Subnet Manager Source & Manual*: https://github.com/linux-rdma/opensm
4. `linux-rdma/rdma-core` & `perftest`: https://github.com/linux-rdma/rdma-core
5. Linux Kernel Documentation, *InfiniBand Subsystem*: https://docs.kernel.org/infiniband/index.html
6. IETF RFC 3168, *The Addition of Explicit Congestion Notification (ECN) to IP*: https://www.rfc-editor.org/rfc/rfc3168
7. Ultra Ethernet Consortium, *Specifications & Technical Overview*: https://ultraethernet.org/
