---
title: "08 现代存储技术——NVMe、io_uring 与用户态存储"
date: 2026-12-21
tags: [Linux, 文件系统, 性能优化, 内核]
keywords: [NVMe, AHCI, Queue Pair, SQ, CQ, Doorbell, MSI-X, PRP, SGL, blk-mq, io_uring, IOPOLL, SQPOLL, libaio, SPDK, DPDK, VFIO, NVMe-oF, DAX, 持久内存]
aliases: [现代存储技术, NVMe 与 io_uring, 用户态存储, SPDK 与 io_uring]
---

# 08 现代存储技术——NVMe、io_uring 与用户态存储

**摘要：**

在前面的文章里，我沿着 bio、request 与 blk-mq 把一次 IO 从文件系统送到了设备队列，也在 IO 调度器那一篇里看到请求如何在队列里排序与合并，但那条路径的入口形状其实由存储硬件决定。本文就从 SATA 与 AHCI 的单队列 32 个槽位讲起，解释 NAND 的并行能力为什么需要 NVMe 的队列对、门铃寄存器与 MSI-X 中断来释放，再用 Little 定律算清队列深度、链路带宽与 IOPS 之间的关系；随后沿着提交队列与完成队列走完一次 4K 随机读，拆开 blk-mq 如何把 per-CPU 软件队列绑定到硬件队列，以及轮询完成与中断完成各自的硬件前提；接下来进入 io_uring 的存储侧，说明共享内存环、批量提交、注册缓冲以及 IOPOLL、SQPOLL 两个开关如何接住 NVMe 交出来的并发度，再下潜到 SPDK 这类用户态存储，算清绕过内核路径省下的每微秒与付出的设备独占、内存锁定、可靠性与运维代价；最后看持久内存与 DAX 这条相邻路径，并给出一组判断该停在同步读写、io_uring 还是用户态驱动的依据，读完之后，你应当能回答一个问题：硬件把队列交出来之后，软件凭什么接住，又凭什么不必接。

## 从 SATA 的 32 个槽位说起：为什么必须有 NVMe

在上一篇文章中，我为你详细讲解了 [[Linux/文件系统与存储/06 块设备栈——从 bio 到 blk-mq 的 IO 路径|块设备栈]]，看到了 bio 怎样变成 request、request 又怎样进入 blk-mq 的软件队列与硬件队列；至于 [[Linux/文件系统与存储/07 IO 调度器——CFQ、Deadline 与 mq-deadline 的演进|IO 调度器]] 那一篇，则说明了这些队列里的请求按什么顺序离开。不过，这两篇讲的都是内核这一侧的排队结构，队列本身有多少条、每条有多深、命令怎样被设备看见，先由存储协议与控制器决定。

我在一台 32 核的数据库主机上见过一个很典型的现象，后端是四块 SATA SSD 组成的 RAID，`iostat -x` 里四块盘的 `%util` 都贴着 100%，`aqu-sz` 在 20 上下，`await` 从两毫秒涨到八毫秒，而 CPU 与内存都还有余量。把同一套数据搬到一块 NVMe 盘上重跑，`%util` 依旧经常显示 100%，`await` 却回落到几百微秒，应用的尾延迟随之收敛。

两个 100% 的含义完全不同，因为 `%util` 来自 `io_ticks`，统计的是这一秒里设备有多少个 tick 有 IO 在飞，只要有一个请求没完成，这一秒就算忙。SATA 上单队列只有 32 个槽位，忙往往等于排满；NVMe 上同一时刻可以有上千个请求在控制器内部的不同阶段流转，设备从未空闲与已经饱和是两件事。

这个指标的失效条件与多队列设备上的正确读法，我在 [[Linux/文件系统与存储/06 块设备栈——从 bio 到 blk-mq 的 IO 路径|块设备栈]] 里已经拆过，这里只留一个结论：判断饱和要看队列里压了多少活、每件活要花多久，而不是看利用率。

把这件事写成算术，只需要变形后的 Little 定律，也就是 `IOPS = 在飞请求数 ÷ 单次请求端到端延迟`。

```text
IOPS = 在飞请求数 ÷ 单次请求的端到端延迟
```

代入 SATA 的现场，单队列最多 32 个请求在飞，4K 随机读的端到端延迟按 100 微秒计，32 除以 100 微秒得到 32 万 IOPS 的理论上限。但 4K 乘 32 万等于 1.28 GB/s，远超 SATA III 的 6 Gb/s 链路，于是真正的天花板先被接口撞上，600 MB/s 左右的链路上跑 4K 随机读，绝对上界约 14.6 万 IOPS，扣掉协议开销与实际控制器效率，企业级 SATA SSD 通常落在 3 万到 10 万之间。

同样的算术搬到 NVMe 上，PCIe Gen3 x4 约 3.9 GB/s、Gen4 x4 约 7.9 GB/s、Gen5 x4 约 15.7 GB/s，4K 随机读的纯链路上限分别是 97 万、197 万与 393 万 IOPS。百万 IOPS 的来源因此被解释清楚了：不是队列多这件事本身有多神奇，而是队列多让在飞请求数足以把 PCIe 链路吃满，剩下的才是控制器与 NAND 通道能不能跟上。

SATA 的困局在于链路与队列同时封顶，两个天花板叠在一起，任何软件优化都只能贴着第一个天花板走。

要理解 NVMe 为什么长成这样，得先看它取代的东西，SATA 于 2003 年定稿，挂在它上面的 AHCI 规范描述的是一个为机械盘设计的主机控制器。每个端口一套寄存器、一条命令队列、32 个槽位，命令通过内存里的 command list 与 command table 下发，必要时用 FIS 把寄存器内容搬过链路；机械盘的时代，32 个槽位足够把寻道与旋转的等待时间叠起来，队列再深也没有意义，因为磁头只有一个。

NAND 的物理结构和机械盘相反，一颗 SSD 内部有 8 到 16 个闪存通道，每个通道挂多片 die，片内还有多个 plane，天然可以并行。限制并行的不是磁头只有一个，而是控制器能不能同时把足够多的读写请求送到足够多的 die 上，AHCI 的单队列模型把这件事卡死了，所有并行诉求必须挤进 32 个槽位，再经过一条 6 Gb/s 的链路。

这就像给一家有二十个收银台的超市只留一个入口，收银台再多也只能一个一个进人。

NVMe 1.0 规范在 2011 年发布，主持制定的是当时 Intel、三星、美光、戴尔、Marvell 等厂商组成的工作组，出发点不是给 SSD 做一个更快的 SATA，而是把队列这件事从端口的寄存器模型里解放出来。规范后来的演进也沿着这个方向，2019 年的 1.4 版补齐了持久化事件日志等管理能力，2021 年的 NVMe 2.0 把一本规范拆成基础规范加若干命令集，NVM、ZNS、KV 各成一本，协议内核保持稳定，扩展通过命令集进行。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph SATA["SATA 与 AHCI"]
        A1["应用线程"] --> A2["单命令队列<br/>32 个 NCQ 槽位"]
        A2 --> A3["SATA III 链路<br/>约 600 MB/s"]
        A3 --> A4["4K 随机读理论值受链路封顶"]
    end
    subgraph NVME["NVMe"]
        B1["线程 A"] --> B2["队列对 0<br/>SQ 与 CQ"]
        B3["线程 B"] --> B4["队列对 1<br/>SQ 与 CQ"]
        B5["线程 N"] --> B6["队列对 N<br/>SQ 与 CQ"]
        B2 --> B7["PCIe Gen4 x4<br/>约 7.9 GB/s"]
        B4 --> B7
        B6 --> B7
        B7 --> B8["4K 随机读可达百万 IOPS<br/>由介质与控制器决定"]
    end
    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef mem fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef plain fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    class A1,B1,B3,B5 app
    class A2,B2,B4,B6 mem
    class A3,A4,B7,B8 plain
```

图 1 对比了 SATA 单队列与 NVMe 多队列对的并发模型，如上图所示，SATA 一侧是一条通道上排 32 个槽位，槽位满了后来的请求就得等；NVMe 一侧是 N 条通道各自排队，每条通道有自己的门铃与中断，链路带宽由 PCIe 提供。两条路线的上限因此不在一个维度上，接下来我们就顺着 NVMe 的队列对往里看。

把两条路线的关键差异放在一张表里，再往下看机制会更容易对照。

| 维度 | SATA 与 AHCI | NVMe |
| :--- | :--- | :--- |
| 队列模型 | 每个端口一条命令队列 | 多队列对，每个队列对含 SQ 与 CQ |
| 队列数量与深度 | 32 个 NCQ 槽位 | 规范最多 65535 个 IO 队列，每队列最多 64K 条目 |
| 命令单元 | command list 与 command table | 64 字节 SQE 与 16 字节 CQE |
| 通知方式 | 传统中断与寄存器状态 | 每队列门铃与 MSI-X 中断向量 |
| 链路带宽 | SATA III 约 600 MB/s | PCIe Gen3 x4 到 Gen5 x4 约 3.9 到 15.7 GB/s |
| 并行来源 | 接口限定的有限并发 | 设备队列、Flash 通道与 die 并行 |

表中最后一行才是 NVMe 真正的价值所在，队列对只是把并行入口交给了软件，至于这些请求能不能在 NAND 内部并行执行，还要看控制器与闪存通道的调度能力。

NVMe 规范的队列数量与深度都被 16 位字段限制，控制器用 `CAP` 与 `Identify` 报告它实际实现的队列数，Linux 的 `nvme` 驱动在初始化时按在线 CPU 数与中断向量数取小，再决定申请多少条 IO 队列。**NVMe 给的是并行入口，能把入口喂饱的只有队列深度足够且彼此独立的软件提交路径。**

链路宽度同样是变量，同一块 Gen4 x4 的盘插在只给 x2 的插槽上，带宽立刻腰斩；用 `lspci -vv` 看 `LnkCap` 与 `LnkSta` 里的 `Speed`、`Width` 两行，能确认设备协商到的真实链路，而不是只看标称型号。

```bash
$ sudo lspci -s 01:00.0 -vv | grep -E 'LnkCap|LnkSta'
        LnkCap: Port #0, Speed 16GT/s, Width x4
        LnkSta: Speed 16GT/s (ok), Width x4 (ok)
```

上面输出里 `LnkCap` 是设备与插槽共同支持的能力，`LnkSta` 是实际协商到的状态；`16GT/s` 对应 PCIe Gen4，若 `LnkSta` 的 `Width` 掉到 `x2`，4K 随机读的链路上限也会跟着减半，这类问题在机箱插槽混用与转接卡上并不少见。

## 队列对、门铃与完成中断：一次 NVMe IO 的完整路径

NVMe 的核心结构是队列对（Queue Pair），一个提交队列（Submission Queue，SQ）配一个完成队列（Completion Queue，CQ）。规范允许最多 65535 个 IO 队列，每个队列的深度由 16 位字段描述，最多 64K 个条目，队列号 0 固定留给管理队列，其余都是 IO 队列；这个天花板在真实设备上远未用满，常见的企业级盘支持 32 到 128 个 IO 队列，每个队列深度 1024 左右，消费级盘可能只给 8 到 32 个队列，规范给的是上限，实现按成本裁剪。

判断一块盘到底能给多少队列，不能看规范文本，要看 `Identify Controller` 返回的能力，命令行的入口是 `nvme-cli`。

```bash
$ sudo nvme id-ctrl /dev/nvme0 | grep -E '^(nn|sqes|cqes|mdts|oncs)'
nn        : 1
sqes      : 0x66
cqes      : 0x44
mdts      : 6
oncs      : 0x1f
```

上面输出里 `sqes` 与 `cqes` 描述提交项与完成项的大小，`0x66` 与 `0x44` 分别对应最小与最大都是 64 字节、16 字节；`mdts` 是单条命令能传的最大数据量指数，`6` 配合 4KB 页大小意味着单条命令最多搬 256KB，超过就要拆成多条命令；`nn` 只是命名空间数量，与队列能力无关。

关键不在于数量本身，而在于每个队列有自己的门铃寄存器，队列对之间没有共享的锁，队列号与 CPU 核之间可以建立一一映射。CPU 0 上的线程只往队列 0 提交，CPU 1 只往队列 1 提交，内核与设备都不需要在提交路径上做跨核同步；传统的多队列设计里，共享队列意味着一把自旋锁加缓存行来回弹，核数一多，锁的代价会把并行度吃回去，队列对把锁直接拆掉，代价转移到了队列数量有限、核数更多时仍要共享这个现实约束上。

**队列对的意义，不是把数量变多，而是把提交路径上的共享锁拆掉，让每个核可以自己推进自己的 tail。**

这种结构和网络侧的收包队列是同一个思路的两个投影，网卡的 RSS 把流按哈希分到多个接收队列，每个队列一个中断、一个核；NVMe 把 IO 按提交线程分到多个队列对，每个队列一对门铃、一个中断向量。两者的共同前提都是硬件先提供多条互不干扰的通道，软件才谈得上把工作摊开。

管理队列走的是同一套 SQ 与 CQ 机制，只是命令集不同，`Identify`、`Get Features`、创建 IO CQ 与 SQ 都在管理队列上完成，IO 队列建立好之后才轮到数据面使用；队列号 0 永远留给它，所以 `Identify` 报告的是除管理队列之外的 IO 队列数量。SQ 的 tail 与 CQ 的 head 都是环形指针，队列满时提交方要等完成释放空间，队列空时设备不会产生中断；`cmd_id` 只在单条队列内有效，驱动用它把完成项对回自己保存的 request，队列深度再大也不会出现全局 ID 争用。

NVMe 的命令短得出奇，一个提交项 64 字节，一个完成项 16 字节，一次 4K 随机读的提交路径是这样的。应用或内核驱动先在主机内存的 SQ 里填一个 64 字节的命令，写清 LBA、传输长度、数据要 DMA 到哪块内存，以及一个由软件分配的 command id；然后往控制器 BAR 空间里该队列对应的门铃寄存器写一个新的 tail 值，这一次 MMIO 写会变成 PCIe 上的 posted write，控制器收到后主动 DMA 读走 SQ 里的新条目；控制器把命令排进 Flash 通道，数据准备好后 DMA 写进主机内存，再往 CQ 里写一个 16 字节的完成项，其中带着状态码与被抄回来的 command id；最后控制器发一个 MSI-X 中断，通知某个核这个完成队列有新东西。

下图把这套关系画开，注意门铃是两个方向各一半，主机写 SQ tail 门铃告诉控制器有新命令，主机写 CQ head 门铃告诉控制器这些完成项我收走了、空间可以复用。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph HOST["主机内存"]
        SQ0["SQ 0<br/>提交队列"]
        CQ0["CQ 0<br/>完成队列"]
        BUF["数据缓冲区<br/>DMA 目标"]
    end
    subgraph DEV["NVMe 控制器"]
        DB["门铃寄存器组<br/>每队列一对"]
        SCHED["命令调度<br/>与 Flash 通道并行"]
    end
    CPU0["CPU 0"]
    CPU0 -->|"1 写 SQE 与 SQ tail 门铃"| SQ0
    SQ0 --> DB
    DB --> SCHED
    SCHED -->|"2 DMA 读命令"| SQ0
    SCHED -->|"3 DMA 写数据"| BUF
    SCHED -->|"4 DMA 写 CQE"| CQ0
    CQ0 -->|"5 MSI-X 中断"| CPU0
    CPU0 -->|"6 处理完成并写 CQ head 门铃"| CQ0
    classDef cpu fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef mem fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef ctrl fill:#50fa7b,stroke:#69ff47,color:#282a36
    class CPU0 cpu
    class SQ0,CQ0,BUF mem
    class DB,SCHED ctrl
```

图 2 展示了一次 NVMe 4K 随机读的提交、DMA 与完成通知路径，这张图里最值得盯住的是第 1 步与第 5 步。第 1 步里，门铃是一次 MMIO 写，单次成本在几百纳秒量级，如果每个命令都单独敲一次门铃，这笔钱会按 IO 数线性增长，所以硬件层面天然鼓励批量，一次门铃覆盖多个新条目，控制器按 tail 的推进量把它们一起取走；第 5 步里，MSI-X 向量通常与完成队列配对，中断落在提交该 IO 的那个核上，避免跨核唤醒，设备固件还普遍支持中断聚合，攒几个完成项再打断一次，用延迟换中断开销。

MSI-X 向量数受设备能力与 PCIe 配置空间限制，不是每条队列都能配到一个独立向量，向量不够时多个完成队列共享中断，完成处理的并行度随之下降，`/proc/interrupts` 里 `nvme0q1`、`nvme0q2` 这样的名字就是这套映射的投影。

除了队列，协议还规定了数据怎么描述，命令里带的不是一整串页地址，而是 PRP（Physical Region Page）指针或 SGL（Scatter Gather List）描述符。小传输直接给一个或两个 PRP，大传输给一个 PRP 列表，列表本身也要 DMA；单条命令能传多少字节由控制器的 `MDTS` 决定，超过就得分命令，这也是大块 IO 在 NVMe 上反而要考虑拆分的由来。

硬件把队列交出来了，内核怎么用是另一半，块层的多队列化把每个 CPU 映射到一条硬件队列上，映射关系可以在 `/sys/block/nvme0n1/mq/` 下面看到。每个子目录对应一个硬件队列，里面的 `cpu_list` 写着这个队列服务于哪些核，NVMe 驱动在初始化时按在线 CPU 数申请 IO 队列，上限是设备报告的能力，多于设备能力时多个核共享一个硬件队列，共享就会重新引入锁与 cache line 争用。

```bash
$ ls /sys/block/nvme0n1/mq | head
0  1  2  3  4  5  6  7

$ cat /sys/block/nvme0n1/mq/0/cpu_list
0

$ cat /sys/block/nvme0n1/queue/io_poll
1

$ cat /sys/module/nvme/parameters/poll_queues
0
```

上面输出说明这块设备当前至少暴露了多个硬件队列，`mq/0` 由 CPU 0 使用，`io_poll` 为 1 表示队列允许轮询完成，而 `poll_queues` 为 0 表示还没有为轮询预留专用队列；`mq` 子目录的数量受在线 CPU 数、设备能力与模块参数共同影响，不同内核对轮询队列的命名和开关位置也略有差异，真正动手前要以目标机器的输出为准。

绑定关系的收益有两层。第一层是提交侧，应用线程在哪个核上跑，就走那个核的软件队列与硬件队列，提交路径上没有跨核同步，队列的 tail 指针是核内私有的；第二层是完成侧，完成中断用一个与队列对应的 MSI-X 向量，落在同一个核上，唤醒这个核上等待的线程，缓存里还留着刚写过的缓冲区与文件描述符，不需要跨核搬状态。

两层叠起来，才叫每个核一条独立流水线。

blk-mq 的软件队列按 CPU 建，硬件队列按设备能力建，两者之间是一个多对一的映射，调度器工作在这一层；`scheduler` 为 `none` 表示不排序、直接把请求交给驱动，`mq-deadline` 则给硬件队列上的请求按截止时间排序，并给读请求更短的期限，这就是调度器那一篇讲的取舍。

绑定也有代价，且在核数多的机器上会显形。队列数受设备能力限制，128 核的机器上若一块盘只给 64 个队列，硬绑之后就会出现两个核共享一条队列，这两个核之间的提交会互相干扰；退一步让块层做动态映射，又会多出映射表的维护成本。

还有一类更隐蔽的错位，应用线程被调度器迁到别的核，提交与完成落在两个核上，绑定的收益当场作废，这也是为什么高性能场景里线程绑核往往与中断绑核要一起做。

读这张图还要防止一个误解：队列多不等于设备真的能同时处理这么多请求。设备内部的并行度由 Flash 通道数、die 数、FTL 的调度能力共同决定，队列只是入口的宽度，入口开得比内部通道宽，超出的请求会在控制器里排队，表现为高队列深度下延迟线性上涨而 IOPS 不再增长。

判断饱和度时看到 `await` 从 100 微秒涨到 500 微秒而 IOPS 不动，就是入口宽于内部通道的典型信号。

## blk-mq 与轮询：内核怎样接住多队列

硬件把队列对交出来，并不等于内核自动就能把每个核的 IO 送到对应的队列对里，中间这块拼图由 blk-mq 完成。blk-mq 为每个 CPU 建一个软件队列，再把它们映射到设备的硬件队列上，软件队列负责接住提交、合并与调度，硬件队列直接对应驱动与设备看到的队列，tag 则由 sbitmap 分配，决定同一时刻一条硬件队列上最多有多少个在飞请求。

这条路径上的每个参数都有明确的边界，`nr_requests` 限制一条硬件队列能挂起多少请求，它太小会让应用提交的并发在块层排队，`io_uring` 的深度优势被吃掉；它太大则每个请求都要占 tag 与内存，超过设备内部并行度后只增加排队延迟。下面这组旋钮在多队列设备上比单队列时代更敏感。

```bash
$ cat /sys/block/nvme0n1/queue/nr_requests
1024

$ cat /sys/block/nvme0n1/queue/scheduler
none

$ cat /sys/block/nvme0n1/queue/io_poll_delay
-1
```

上面输出里 `nr_requests` 是块层允许每条硬件队列挂起的请求数，`scheduler` 为 `none` 表示硬件队列上没有额外的调度器，`io_poll_delay` 为 `-1` 表示沿用默认轮询策略；这几个值随内核版本与驱动变化，重点不是记住某个数字，而是知道它们分别限制哪一段。

从完成侧看，设备把完成项写进 CQ 之后，通知内核的方式有两种。默认路径走 MSI-X 中断，中断控制器把消息投给某个 CPU，CPU 在中断上下文里执行驱动注册的处理函数，通常只做最小工作就标记软中断，软中断随后把完成项收进块层，唤醒在 `io_uring_enter` 里睡眠的进程，进程被调度上 CPU，从内核返回用户态读到 CQE；这条链路的固定开销在几微秒量级，具体取决于 CPU 频率、内核配置与中断是否被正确绑核。

另一条路径是轮询，提交请求之后内核不再等设备发中断，而是在提交线程的上下文里直接轮询设备的完成队列，直到拿到完成项才返回。硬件那条 MSI-X 中断、中断上半部、软中断、唤醒进程的整条链路被一段 `while` 循环代替了，省下的是每次 IO 的中断与唤醒成本，付出的是这段时间里那个核什么也干不了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    APP["应用线程"] --> SQ["软件队列<br/>per-CPU blk_mq_ctx"]
    SQ --> TAG["分配 tag<br/>sbitmap"]
    TAG --> HW["硬件队列<br/>blk_mq_hw_ctx"]
    HW --> QP["NVMe 队列对<br/>SQ 与 CQ"]
    QP --> DEV["设备 DMA 写数据<br/>写 CQE 到主机内存"]
    DEV -->|"默认路径"| IRQ["MSI-X 中断<br/>硬中断与软中断"]
    IRQ --> WAKE["唤醒等待线程<br/>返回用户态"]
    DEV -->|"轮询路径"| POLL["提交线程轮询<br/>blk_poll 与 nvme_poll"]
    POLL --> DONE["原地拿到 CQE"]
    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef kern fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef hw fill:#50fa7b,stroke:#69ff47,color:#282a36
    class APP,WAKE,DONE app
    class SQ,TAG,HW,IRQ,POLL kern
    class QP,DEV hw
```

图 3 画出了 blk-mq 软件队列、硬件队列与 NVMe 队列对的映射关系，以及中断与轮询两条完成路径，如上图所示，请求从应用线程进入 per-CPU 的软件队列，分配 tag 后落到硬件队列，再由 NVMe 驱动写进门铃；设备完成之后，默认路径通过 MSI-X 唤醒等待的线程，轮询路径则由提交线程自己在 `blk_poll` 里发现完成项。两条路径的差别只在完成事件由谁发现，但代价分布完全不同。

轮询要真正成立，硬件前提缺一不可。设备与块队列必须支持轮询，NVMe 驱动会把一部分硬件队列做成轮询专用队列，不注册中断向量，数量由 `nvme` 模块的 `poll_queues` 参数决定，`poll_queues` 为 0 时，所谓轮询通常只是设置成功而行为退回中断；文件还必须以绕过 Page Cache 的方式打开，因为 buffered 请求的完成点在 Page Cache，命中时数据在内存里就已经返回，根本不到设备队列，未命中时请求被交给 `io-wq` 工作线程，轮询即便发生也与提交线程无关；队列深度还要撑得起这笔账，省下的每 IO 中断时间乘以在飞请求数，要能抵掉轮询线程的空转。

**轮询把完成事件从设备中断换成了软件循环，它成立的前提是请求真的落在轮询队列上、并且有足够的在飞请求去摊薄空转。**

轮询路径在块层的入口是 `blk_poll`，NVMe 驱动注册了 `nvme_poll` 回调，它检查 CQ 里的完成项并顺带处理中断；前提是队列的 `QUEUE_FLAG_POLL` 被置位，且请求确实落在轮询硬件队列上，否则 `blk_poll` 只会返回 0，调用方要么继续轮询、要么退回睡眠等中断。

虚拟化环境里这条前提还有一层变化，virtio-blk 这类虚拟设备的完成由宿主内核处理，guest 看不到物理控制器的完成队列，`io_poll` 与 `poll_queues` 的语义未必成立；容器里则多一道 seccomp 与设备权限的门槛，安全策略拒绝 `io_uring_setup` 时，应用连环都建不起来。

第三个前提值得单独算一笔账，以 4K 随机读、端到端延迟 100 微秒、队列深度为 1 为例，假设轮询每次省下 3 微秒，也只占 3%，同时一个核的利用率被拉满，净亏损；换成队列深度 64、每核每秒提交 60 万次 IO，省下的 3 微秒乘以 60 万等于 1.8 秒 CPU 时间，刚好抵掉轮询线程本身的占用，开始有净收益。队列深度不上来，轮询就只是把中断的开销换成了空转的开销。

同样重要的是轮询线程数与轮询队列数的匹配，块层的轮询请求会落到轮询硬件队列上，一条轮询队列同时只适合一个线程使用；`poll_queues` 设为 4 而轮询线程有 8 个，多出来的线程会与别人争抢同一条队列，延迟抖动比中断模式更糟。经验做法是让 `poll_queues` 与轮询线程数对齐，并把线程、核与队列一起绑死，这与前面讲的中断绑核是同一个思路。

还要注意轮询队列是硬件资源，不是软件开关。把 `poll_queues` 设成 4，意味着这块盘从此少掉四个可为中断服务的硬件队列；设成 0 而应用强开轮询，往往只是设置成功而行为未变。

规范、驱动与设备三者对轮询的支持程度，以及容器里能不能拿到轮询路径，都要以目标内核版本的 `nvme` 模块文档、设备手册与压测现场为准。

说起压测，我在 [[Linux/性能工程/07 存储 IO 性能与 fio 方法论——从队列到设备延迟|存储 IO 性能与 fio 方法论]] 那一篇里拆过 fio 的队列深度、块大小、作业数与延迟统计口径；对轮询路径来说，至少要做默认模式与轮询模式两组对照，且两组都锁定 `--direct=1`、块大小、队列深度与作业数，否则压出来的数字没有解释力。判断轮询是否真的接管了完成路径，可以看 `/proc/interrupts` 里该设备的 MSI-X 中断计数是否还在增长，也可以看压测期间 `mpstat` 的 `%sys` 与 `%usr` 分布，中断照常增长就说明轮询只是一行没生效的配置。

轮询与中断不是谁替代谁，而是同一台机器上两条不同成本的完成方式，IO 密集且队列深度足够时，用轮询换掉中断与线程唤醒；流量稀疏或队列深度很低时，中断把 CPU 让给业务更划算。这条判断后面还会以 `IOPOLL` 与 `SQPOLL` 两个开关的形式再出现一次，现在我们先退到接口这一层，看看应用怎样把一批请求交给内核。

## io_uring 与 AIO：把提交和完成搬进共享内存

在 io_uring 之前，Linux 上真正面向批量磁盘 IO 的接口是原生 AIO，也就是 libaio 这一套，它用 `io_setup` 建立上下文、用 `io_submit` 提交一批 `iocb`、用 `io_getevents` 收割完成事件。一个流传很广的说法是 AIO 每个 IO 要两次系统调用所以慢，这个说法经不起推敲，因为 `io_submit` 一次本来就可以带多个 `iocb`，AIO 真正撞上的墙是另外几堵。

第一堵墙是 `O_DIRECT` 绑定，只有以 `O_DIRECT` 打开的请求才会被真正异步提交，buffered 请求在提交线程里同步走一遍，甚至直接阻塞，这让 AIO 对绝大多数通用应用等于不可用。第二堵墙是操作集合窄，核心只有 pread 与 pwrite，`fsync` 较晚的版本才补进来，`openat`、`statx`、`close` 从来没有，一个完整的打开、写、刷、关闭流程无法只用 AIO 表达。

第三堵墙是缺少把固定成本钉成常量的手段，没有注册缓冲，每次提交都要让内核 pin 页，没有注册文件表，每次操作都要查 fd，每个 `iocb` 还要应用自己构造与回收。

io_uring 从 Linux 5.1 开始进入主线，它把提交与完成做成两个共享内存环形队列。应用把 SQE 写进提交环并推进 tail，内核执行后把 CQE 写进完成环，应用通过 `mmap` 把 SQ 与 CQ 环映射进自己的地址空间，热路径上唯一的通知点要么是 `io_uring_enter`，要么是轮询 SQ 的内核线程。

SQ 与 CQ 环的通用机制、注册缓冲与注册文件表把什么成本钉成常量、容器默认 seccomp 又怎样把三个系统调用拒掉，我在 [[Linux/网络协议栈与套接字/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC|高性能网络编程]] 那一篇里按 socket 侧完整拆过，这里只保留存储侧需要的部分。

存储负载真正用到的 SQE 操作并不多，把语义与版本门槛列清楚，比背一张长长的 opcode 表有用。`IORING_OP_READV` 与 `WRITEV` 从 5.1 开始支持多段缓冲，buffered 与 `O_DIRECT` 都走；`IORING_OP_READ` 与 `WRITE` 从 5.6 开始提供单段缓冲，日常最常用，`O_DIRECT` 也落在这一条上；`IORING_OP_FSYNC` 从 5.1 开始支持，带 `IORING_FSYNC_DATASYNC` 标志就是 `fdatasync` 语义；`IORING_OP_OPENAT`、`CLOSE`、`STATX`、`FADVISE`、`FALLOCATE` 从 5.6 开始补齐，元数据操作也异步；`IORING_OP_URING_CMD` 从 5.19 开始提供，直达驱动，NVMe pass-through 走这里，绕过块层但不绕过内核驱动。

`IORING_OP_URING_CMD` 让 NVMe 管理命令与厂商命令可以直接从环里下发，但设备与驱动支持程度不同，它仍然经过内核驱动的权限检查与命令校验，不是把设备交给用户态的 SPDK；把它当成用户态存储的入口，是一种常见混淆。

数据库写一条预写日志的完整动作是打开文件、追加写入、`fsync`、必要时关闭，传统写法里这四步是四次系统调用，其中 `fsync` 还是同步阻塞的。在 io_uring 里它们可以是四个 SQE，用一个 `IOSQE_IO_LINK` 串起来，一次提交、四个 CQE 按序回来，下面只保留写与刷两环，因为这两环恰好划出持久化的边界。

```c
/* WAL 追加写：write + fdatasync 串成一条链，一次提交 */
struct io_uring_sqe *sqe = io_uring_get_sqe(&ring);
io_uring_prep_write(sqe, wal_fd, buf, len, offset);
sqe->flags |= IOSQE_IO_LINK;          /* 写成功才轮到刷盘 */
io_uring_sqe_set_data64(sqe, 1);

sqe = io_uring_get_sqe(&ring);
/* IORING_FSYNC_DATASYNC：只等数据与定位所需的元数据 */
io_uring_prep_fsync(sqe, wal_fd, IORING_FSYNC_DATASYNC);
io_uring_sqe_set_data64(sqe, 2);

io_uring_submit_and_wait(&ring, 2);   /* 一次进入，两个完成 */
```

这段代码里没有魔法，所有收益都来自两个动作只进一次内核与刷盘期间 CPU 可以去干别的。`IOSQE_IO_LINK` 的串行只是完成顺序上的依赖，内核仍可能把写请求拆成多个 bio 并发下发，链只保证刷盘 SQE 在写 CQE 之后才开始；任何一环失败，后续环节以 `-ECANCELED` 收尾，这个语义正好对应写失败就不要刷盘的业务判断。

另外，`fsync` 的完成只代表该文件的数据与元数据落到了持久介质，文件系统日志、设备写缓存的行为还要看挂载参数与设备是否带掉电保护，这部分语义我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 里逐条辨析过。

io_uring 真正接住 NVMe 的地方，在于它把突发并发变成了共享内存里的数据。一批请求写进 SQ 环，内核可以按核把它们送进对应的硬件队列，应用不必为每个请求陷入一次内核。

打开 `IORING_SETUP_SQPOLL` 之后，内核起一个线程专门盯着 SQ 环，应用把 SQE 写好、推进 tail 就算提交完成，连那一次陷入也省了；打开 `IORING_SETUP_IOPOLL` 之后，完成侧不再等 MSI-X 中断，而是由提交线程原地轮询设备完成队列。两个开关作用在提交侧与完成侧，彼此正交。

**io_uring 的价值不在于让单次 IO 更快，而在于把每批提交的固定成本摊薄，并让异步覆盖到读写之外的元数据操作。**

```c
/* 同时打开提交侧与完成侧轮询：前提是 O_DIRECT 与设备轮询队列 */
struct io_uring_params p = {0};
p.flags = IORING_SETUP_IOPOLL | IORING_SETUP_SQPOLL;
p.sq_thread_cpu = 2;          /* 把 SQPOLL 线程钉在 CPU 2 */
p.sq_thread_idle = 2000;      /* 空闲两秒后休眠 */
int ret = io_uring_queue_init_params(1024, &ring, &p);
if (ret < 0) {
    /* EPERM 多半是权限或 seccomp，EINVAL 要看内核与设备前提 */
    perror("io_uring_queue_init_params");
}
```

这段初始化代码里的两个 flag 都不是按下就生效的开关，`IORING_SETUP_IOPOLL` 要求文件以 `O_DIRECT` 打开、设备暴露轮询队列，`IORING_SETUP_SQPOLL` 要求进程有相应权限且愿意付出一个内核线程的 CPU；初始化失败时要按错误码决定是降级到默认模式还是停下，而不是忽略返回值继续跑。`sq_thread_idle` 决定内核线程空闲多久后休眠，设得太短会让提交线程在睡与醒之间反复，设得太长则空闲时白占一个核。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP["应用线程<br/>写 SQE 并推进 tail"] --> SQ["SQ 环<br/>共享内存"]
    SQ -->|"默认模式"| ENTER["io_uring_enter<br/>一次陷入"]
    SQ -->|"SQPOLL"| KTH["内核 SQPOLL 线程<br/>绑定指定 CPU"]
    ENTER --> BLK["块层与 NVMe 队列"]
    KTH --> BLK
    BLK --> DEV["设备完成队列"]
    DEV -->|"默认完成"| IRQ["MSI-X 中断<br/>写 CQE 到 CQ 环"]
    DEV -->|"IOPOLL"| POLL["提交线程轮询<br/>blk_poll"]
    IRQ --> CQ["CQ 环<br/>共享内存"]
    POLL --> CQ
    CQ --> APP
    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef mem fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef kern fill:#50fa7b,stroke:#69ff47,color:#282a36
    classDef hw fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class APP app
    class SQ,CQ mem
    class ENTER,KTH,BLK,IRQ,POLL kern
    class DEV hw
```

图 4 画出了 io_uring 的提交与完成路径，以及 SQPOLL 与 IOPOLL 分别省掉哪一段，从上图不难看出，默认模式下应用提交要陷入内核、完成要等中断，SQPOLL 把提交侧换成内核线程轮询，IOPOLL 把完成侧换成提交线程轮询。两个开关都打开时，热路径上既没有系统调用也没有中断，只剩下内存写与轮询，这与后面要讲的用户态存储形态已经很接近，区别在于块层、文件系统与 Page Cache 仍然留在路径上，安全边界与资源管理仍然由内核负责。

不过这个组合有一处容易忽略的细节，IOPOLL 的轮询发生在发起请求的上下文里。开了 SQPOLL，发起请求的是内核线程，于是提交与完成两件事同时压在这一个线程上，它成了整条流水线的唯一引擎，应用侧只需要轮询 CQ 环取结果。

一个核跑满、零陷入、零中断，这就是这条路的极限形态，也解释了它为什么只适合 IO 密度稳定且能吃满一个核的服务，流量稀疏的服务开 SQPOLL，内核线程大部分时间在睡与醒之间切换，省下的陷入被唤醒开销抵掉，还不如不开。

注册缓冲与注册文件表是把固定成本钉成常量的两个手段，`io_uring_register_buffers` 把用户缓冲区 pin 在物理页上并建立 DMA 映射，`io_uring_register_files` 把 fd 表固定下来，后续 SQE 用下标而不是 fd；pin 住的内存不能随意释放，也不能被换出，注册得越多，常驻内存越高，这跟用户态存储提前锁定大页是同一笔账。

buffered 请求在 io_uring 里也不是没有异步，命中 Page Cache 时它在内核里只是一次内存拷贝，CQE 几乎立刻可用；未命中时请求被交给 `io-wq` 工作线程，由它在自己的上下文里发起块层读并等待完成，线程池打满之后新请求会排队，表现为提交很快但完成很慢。

权限与安全策略是一道绕不过去的门槛。较早版本的内核要求使用 SQPOLL 的进程具备 `CAP_SYS_ADMIN`，后续版本有所调整，发行版之间也不一致；较新的容器运行时默认 seccomp 配置会直接屏蔽 `io_uring_setup`、`io_uring_enter`、`io_uring_register` 三个系统调用，Kubernetes 沿用运行时默认配置时同样如此，应用会拿到 `EPERM` 而不是性能。

较新的内核还提供了 `/proc/sys/kernel/io_uring_disabled` 这个开关，把它设成 2 会整体禁用 io_uring，设成 1 则只允许具备特权的进程使用，容器里究竟能不能用，要以宿主机内核与运行时策略为准。

`IOPOLL` 的语义还带来一条硬约束，它要求请求真的落到设备队列，所以文件必须以 `O_DIRECT` 打开。buffered 请求的完成点在 Page Cache，命中时数据在内存里就已经返回，根本没进入块层；未命中时请求被交给 `io-wq` 工作线程去发起，轮询即便发生也发生在工作线程里，与提交线程无关。

**IOPOLL 与 buffered IO 不是效果差，而是语义上不成立。** 压测里它表现为参数设置成功、中断计数照常增长、数字纹丝不动，有时还会因为轮询线程空转把 CPU 抬高。

同样容易被误解的是 buffered 写在 io_uring 上的完成语义。写请求把数据拷进 Page Cache 就完成了，真正的落盘由内核的回写线程在稍后发起，应用拿到的 CQE 只代表数据进了内存；对于不要求持久化的场景这是最划算的语义，对于要求持久化的场景它什么也没保证，必须再补一个 `IORING_OP_FSYNC`，而那个 `fsync` 的完成语义、脏页水位与掉电窗口是另一条完整的问题线。

这些细节我们会在下一篇接口选型里从应用侧继续讨论，这里先记住一条：**异步完成不等于持久化完成。**

把 io_uring 的边界收拢一下，它的收益等于省下的每次固定成本乘以能同时在飞的请求数，再减去新增的请求生命周期管理成本。低队列深度让乘数接近 1，单线程同步语义根本没有并发可摊，buffered 高命中让介质延迟不在路径上、剩下的只有系统调用，容器默认策略甚至会让整体收益直接为负。

只有高并发、批量提交、设备支持轮询这几个条件同时成立，`IOPOLL` 与 `SQPOLL` 才谈得上收益，而这几个条件恰好也是用户态存储的入场券。

测试这些开关时，fio 是一个够用的入口，下面四组参数覆盖默认模式、轮询完成、提交侧零陷入与固定缓冲，对照组除了要验证的开关之外必须保持一致。

```bash
# 默认模式：批量提交，完成走中断
fio --name=uring-rr --filename=/dev/nvme0n1 --ioengine=io_uring \
    --direct=1 --rw=randread --bs=4k --iodepth=64 --numjobs=8 \
    --runtime=30 --time_based --group_reporting

# 轮询模式：完成走轮询，必须同时满足 direct 与设备轮询前提
fio --name=uring-rr-poll --filename=/dev/nvme0n1 --ioengine=io_uring \
    --direct=1 --hipri=1 --rw=randread --bs=4k --iodepth=64 --numjobs=8 \
    --runtime=30 --time_based --group_reporting

# 提交侧零陷入：sqthread_poll 对应 IORING_SETUP_SQPOLL
fio --name=uring-rr-sqpoll --filename=/dev/nvme0n1 --ioengine=io_uring \
    --direct=1 --sqthread_poll=1 --sqthread_poll_cpu=2 \
    --rw=randread --bs=4k --iodepth=64 --numjobs=8 \
    --runtime=30 --time_based --group_reporting

# 固定缓冲与注册文件：把 pin 页与 fd 查找从热路径拿走
fio --name=uring-fixed --filename=/dev/nvme0n1 --ioengine=io_uring \
    --direct=1 --fixedbufs=1 --registerfiles=1 \
    --rw=randread --bs=4k --iodepth=64 --runtime=30 --time_based
```

这四组命令的差别只在 io_uring 特有的开关上，`--hipri=1` 请求轮询完成，必须在 `--direct=1` 且设备 `io_poll` 与 `poll_queues` 都满足时才有意义；`--sqthread_poll=1` 请求 SQPOLL，`--sqthread_poll_cpu=2` 把内核线程钉在 CPU 2；`--fixedbufs=1` 与 `--registerfiles=1` 分别把缓冲区 pin 页与文件查找从热路径拿走。参数表看起来很多，真正需要盯住的是总在飞数等于 `--iodepth` 乘以 `--numjobs`，以及压测期间中断计数、CPU 分布与尾延迟是否与预期一致。

## 用户态存储与 DAX：再往下走一层的边界

即便把 io_uring 的批量提交、注册缓冲、固定文件表、`IOPOLL` 全部打开，一次 `O_DIRECT` 读仍然要走完这样一条链：进入内核、解析 SQE、在文件系统里把逻辑偏移翻译成物理块、构造 bio、在块层分配 tag 并映射到某个硬件队列、由 NVMe 驱动拼出 64 字节命令、敲一次门铃、等设备 DMA 与完成、把 CQE 回填到完成环、应用收割。到了 SQPOLL 与 IOPOLL 那一档，进入内核与中断这两段被省掉，中间的映射、构造、tag 分配、门铃仍然一层不少。

这些层每一层都在为一个通用目标付钱，VFS 要同时支持几十种文件系统，块层要同时支持机械盘、SSD、NVMe、网络块设备与各种调度策略，驱动要处理错误恢复、超时、热插拔与电源管理。对一个只读自己那块盘的存储引擎来说，这些通用能力一分钱也用不上，却要按 IO 数付账；量级判断是内核路径上每 IO 的软件开销在两到四微秒之间，压在 100 微秒的介质延迟上只占几个百分点，可一旦 IOPS 上到百万级，这几微秒就变成两三个常驻的核。

用户态存储的思路就是把这笔通用性开销整个退掉，设备直接归进程管，命令自己拼，门铃自己敲，完成自己轮询，中间没有 VFS、没有块层、没有调度器。它并不是更快的驱动，而是把内核那一层从路径上删掉，代价也随之而来，删掉的那些层原本还在替你做事。

一个贴切的比方是，内核路径像所有车辆都必须经过的市政道路，红绿灯、限速、路政检查都是为所有人共用付的钱；用户态存储像企业自建的专用跑道，跑起来没有干扰，但跑道只跑自己的车，也没有交警、没有救援、出了事自己拖车。这个比方要立刻补上一句限定，专用跑道并不比市政道路先进，它只是在特定车流下更划算，而一旦需要共享、需要隔离、需要别人也能上路，它立刻变成一个负担。

内核与用户态之间要交接一块 PCIe 设备，靠的是两块拼图。一块是 UIO（Userspace I/O）或 VFIO（Virtual Function I/O）框架，前者把设备的 BAR 空间映射到进程地址空间，简单但没有 DMA 隔离；后者借 IOMMU 把设备的 DMA 访问限制在进程注册的地址范围内，安全得多，也是 SPDK 现在默认推荐的路径。

另一块是设备驱动的解绑，把 NVMe 设备从内核 `nvme` 驱动上解绑、绑定到 `vfio-pci`，此后 `/dev/nvme0n1` 消失，内核块层完全看不到这块盘。

```bash
# 把 01:00.0 这块 NVMe 控制器从内核驱动解绑，再交给 vfio-pci
echo 0000:01:00.0 > /sys/bus/pci/devices/0000:01:00.0/driver/unbind
echo vfio-pci > /sys/bus/pci/devices/0000:01:00.0/driver_override
echo 0000:01:00.0 > /sys/bus/pci/drivers/vfio-pci/bind

# 确认内核视图里设备已经消失
$ ls /dev/nvme1n1
ls: cannot access '/dev/nvme1n1': No such file or directory
```

这段操作是不可逆的现场变更，绑走之后内核看不到这块盘，既不能挂载文件系统，也不能被别的进程共享，恢复时要先解绑 `vfio-pci` 再把设备交回 `nvme` 驱动。`driver_override` 这一行也不能省，它保证设备不会在解绑后被其他驱动抢走，命令里的 BDF 地址要换成你机器上 `lspci -nn | grep -i nvme` 看到的真实值。

交接完成之后，用户态程序要自己做内核驱动原本做的所有事：映射 BAR、按控制器寄存器布局初始化、建管理队列、发 `Identify` 命令拿到设备能力、创建若干 IO 队列对、分配并初始化 SQ 与 CQ 的环形缓冲、把缓冲的物理地址告诉设备，然后在提交路径上填 64 字节命令并敲门铃。数据传输用的缓冲区必须是大页并且提前锁定，不能让操作系统把它换出，DMA 用的是物理页地址，页一换，数据就写到别处去了；这部分内存在进程的生命周期里一直占着，不参与常规的内存回收，也不受普通 cgroup 内存策略的调节。

多核扩展的做法与内核里的 blk-mq 思路相通，但更彻底，每个核一个线程、一套队列、一个轮询循环，对象与内存都归属线程，线程之间只通过无锁环传消息，全程不拿锁、不做跨核唤醒。线程绑核因此从优化变成必需，一旦线程被调度器搬走，正在轮询的那条队列就没人管了。

```bash
# 在 x86_64 默认 2MB 大页的机器上预留 4GB 大页并挂载 hugetlbfs
echo 2048 > /proc/sys/vm/nr_hugepages
mount -t hugetlbfs nodev /dev/hugepages
```

上面两行把 2048 个 2MB 大页从普通内存里划走，这 4GB 不再参与常规回收与换页，普通应用能用的内存立刻少掉 4GB；大页数算错时，SPDK 进程要么启动失败，要么把整机的内存预算吃穿。容器里还要同时配置宿主机的 hugepage 数量与 cgroup 的 hugepage 限额，内存锁定的代价不会因为放进容器就消失。

VFIO 依赖 IOMMU 做 DMA 隔离，设备所在的 IOMMU group 决定哪些设备必须一起交接，如果同组里还有别的在用设备，整组交出去会影响其他业务；关闭 IOMMU 虽然省事，却把设备 DMA 能访问的地址空间还给了进程，生产环境不应把它当成性能优化开关。

SPDK（Storage Performance Development Kit）是这套思路最完整的开源实现，最早由 Intel 发起，现在由社区维护。它把自己切成几层：最底下是用户态驱动，NVMe、virtio 等；中间是块设备抽象层 bdev；再往上是 blobstore，一个自带分配器与元数据管理的日志结构存储，以及建立在它之上的 blobfs；最上面是各类应用形态，NVMe-oF target、vhost、iSCSI target 都长在这一层。

SPDK 的网络侧建立在 DPDK 之上，用户态收发包与环境抽象用同一套做法，理解 DPDK 为什么要把网卡从内核手里拿走，也就理解了 SPDK 为什么要把盘从内核手里拿走。

它的编程模型是回调式，提交一个读请求时同时注册一个完成回调，函数立刻返回，轮询循环在设备完成队列里拿到完成项后，按上下文找到回调并执行。这个模型与 io_uring 的 CQE 收割在思想上同源，区别在于 SQE 的构造、队列的管理、完成的匹配全在同一个进程里，没有任何系统调用边界。

```c
/* SPDK 风格：提交读并注册回调，函数立即返回 */
spdk_nvme_ns_cmd_read(ns, qpair, buf, offset_blocks, nblocks,
                      read_done, ctx);
/* 轮询循环里发生的事：检查该 qpair 的完成队列，匹配后调用 read_done */

static void read_done(void *ctx, const struct spdk_nvme_cpl *cpl)
{
    /* cpl->status 非零表示失败，语义与 NVMe 规范一致，没有 errno */
    if (spdk_nvme_cpl_is_error(cpl))
        handle_error(ctx);
}
```

这段代码最值得留意的是错误模型，完成状态直接来自 NVMe 规范的状态字段，而不是 `errno`。用户态存储把语义一直保留到硬件原语这一层，好处是没有翻译损耗、行为可预期，坏处是应用要懂协议，这既是它性能的来源，也是它难以被通用业务接受的原因。

队列模型在 NVMe-oF 上被完整保留下来，远端块设备的访问仍然是一组队列对，只是队列对的两端从 PCIe 变成了 RDMA 或 TCP 连接，门铃被替换成网络消息。SPDK 的 target 实现把本地 NVMe 的队列语义原样转发给远端，这才让远端存储的延迟接近本地有了结构上的依据，而不是靠缓存糊出来的假象；不过这里的瓶颈也从 PCIe 换成了网络往返、CPU 轮询与目标端转发开销，需要单独测量。

持久内存与 DAX 是另一条绕过 Page Cache 的路径，但它的机制与块设备完全不同。DAX（Direct Access）允许把持久内存直接映射进进程地址空间，CPU 的 load 与 store 指令访问的就是持久介质上的字节，没有按块组织的 IO 命令，也没有每次读写都要触发的文件系统与块层路径；它依赖硬件与文件系统支持，常见形态是 NVDIMM 或支持 DAX 的命名空间，文件系统侧以 `fsdax` 模式挂载，设备侧也可以用 `devdax` 字符设备直接映射。

**DAX 不是更快的 O_DIRECT，它改变的是访问语义，而不只是一次 IO 的路径长度。**

DAX 与 `O_DIRECT` 都能绕过 Page Cache，但两者不能混为一谈。`O_DIRECT` 仍然是一次块 IO，应用提交读写、内核构造 bio、设备 DMA 搬运，只是不经过缓存页；DAX 把持久介质变成可寻址内存，访问一次数据就是一条内存指令，省掉的是整条 IO 栈，代价是映射要按底层设备的对齐要求建立，不对齐或文件系统不支持时可能退回普通页缓存路径，应用还要自己处理 CPU 缓存的刷写。

DAX 的性能承诺同样有条件，`mmap` 建立映射后第一次访问仍可能触发缺页与页表建立，只是这次缺页不经过块 IO；映射范围不对齐或越过设备边界时可能退回页缓存路径，应用看到的延迟分布会突然从内存语义回到磁盘语义。CXL 内存扩展与持久内存共享部分术语，但 CXL 内存块默认是易失的，只有带持久化能力与平台支持的设备才谈得上 DAX，把 CXL 内存一律当成持久内存是另一个常见误解。

对 DAX 映射的写入要先用 `clwb` 或 `flushopt` 把缓存行写回，再用 `sfence` 保证顺序，或者调用持久内存库里的 `pmem_persist`，文件系统元数据仍然要通过 `fsync` 或挂载语义处理，`fsync` 在这里的承诺范围与普通文件并不相同。

DAX 的门槛也决定了它的适用面，硬件要支持持久内存或 CXL 内存，内核要打开相应配置，文件系统要以 DAX 模式创建或挂载，应用要懂缓存刷写与故障恢复，普通服务器上并不常见。把它和 `O_DIRECT`、NVMe 放在同一张性能表里比较，往往会得出错误结论，因为三者分别对应内存语义、块 IO 语义与用户态驱动语义，先分清语义，再谈性能数字。

用户态存储的代价可以归成四项无法回避的账。第一项是设备独占，一块盘绑到用户态之后内核看不见它，既不能挂载文件系统，也不能被别的进程共享，要跑多个应用就得给每个应用分盘，或者在同一进程里用 blobstore 切分。

**用户态存储省掉的是内核的通用性开销，换来的是设备独占、内存锁定与自建可靠性的责任。**

第二项是内存，用户态存储要求提前预留大页并锁定，这部分内存不参与换页、不受常规内存回收策略调节，容器里还要额外开权限与 hugepage 配额。第三项是可靠性，用户态代码崩溃就是进程崩溃，没有内核的保护与错误恢复，热插拔、链路错误、超时重试这些内核驱动里写了很多年的逻辑要自己补；第四项是持久化语义，`FLUSH`、`FUA` 什么时候发、写缓存什么时候算安全、掉电后元数据如何恢复，全要应用自己设计与验证。

第四项之外还有一项最容易被忽略的运维代价，设备在内核视图里消失之后，`iostat`、`nvme-cli`、`/proc/diskstats` 都看不到它，监控、告警、容量采集要自建；升级要停进程；出了问题没有 `dmesg` 可看，只有自家日志。这一项在 PoC 阶段最容易被忽略，在生产阶段最先咬人。

用户态存储还改变了故障域，内核驱动里的超时重试、路径错误、介质错误与设备复位逻辑都要在用户态重写，进程崩溃时设备队列里的请求与尚未落盘的数据由谁恢复，必须在设计阶段回答；如果没有能力做掉电测试与错误注入，就难以证明自己拿到了与内核路径相同的持久性承诺。

衡量用户态存储的收益，要在同一块设备、同一块大小、同一队列深度下比较每核 IOPS 与尾延迟，而不是拿 SPDK 与 buffered 同步读做对照，后者把内核缓存的命中与合并收益都扔掉了，结论会失真；即使对照做对了，也要把轮询线程占用的核计入成本，看的是每瓦或每核的有效吞吐。

把两条路线放在一起对照，边界会更清楚。

| 维度 | 内核块层加 io_uring | 用户态存储 |
| :--- | :--- | :--- |
| 提交与完成 | 共享内存环，可选 SQPOLL 与 IOPOLL | 函数调用与用户态轮询 |
| 每 IO 软件开销 | 一到两微秒，路径越长越高 | 亚微秒量级，随设备数扩展 |
| 设备归属 | 内核管理，可与文件系统共享 | 进程独占，内核不可见 |
| 内存 | 按需分配页缓存与缓冲 | 预留大页并锁定 |
| 可靠性与运维 | 内核兜底，标准工具链可观测 | 应用自建，设备视图消失 |
| 典型系统 | 通用业务、数据库、消息队列 | 分布式存储 OSD、NVMe-oF target |

这张表不是让你按性能数字站队，而是提醒你两条路线的代价落在不同的地方，内核路径把复杂度收进了内核，用户态路径把复杂度还给了应用。多数业务停在 io_uring 这一档已经能拿到内核路径能给的绝大部分收益，剩下那一小段是给每 IOPS 成本敏感的规模化系统准备的。

分布式存储的 OSD 是最典型的一类用户态存储用户，OSD 的职责是把一块本地盘变成可复制的存储单元，它自己管理副本、校验、恢复，本来就不需要内核文件系统；把内核块层换成用户态驱动，省下的每核 IOPS 直接换算成每 TB 的成本，Ceph 社区也围绕 BlueStore 做过接入 SPDK 的尝试。NVMe-oF target 是第二类，它的工作是把本地 NVMe 通过 RDMA 或 TCP 暴露给远端主机，本质是一台存储协议转换器，每一微秒的转发延迟都会叠加到远端应用的读延迟上，用户态实现几乎是这类产品的标配。

自研存储引擎与数据库是第三类，判据也最苛刻，只有当应用已经用 `O_DIRECT` 把内核路径跑到单核饱和、且确实能独占设备、且有团队能承担可靠性验证时，往下走这一层才划算。多数团队在这一步之前就该停下，把 io_uring 的批量提交与固定缓冲用对，通常已经能拿到内核路径能给的绝大部分收益。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph KERNEL["内核路径：文件系统与块层仍在"]
        APP1["应用进程"] --> VFS["VFS 与文件系统<br/>逻辑块到物理块"]
        VFS --> BIO["bio 与 blk-mq<br/>tag 与硬件队列"]
        BIO --> DRV["内核 NVMe 驱动"]
        DRV --> DB1["门铃寄存器"]
        IOP["io_uring 环<br/>可选 SQPOLL 与 IOPOLL"] -.-> VFS
    end
    subgraph USER["用户态路径：SPDK 与 VFIO"]
        APP2["应用进程<br/>存储引擎轮询线程"] --> SPDK["SPDK NVMe 驱动<br/>命令构造与队列管理"]
        SPDK --> BAR["BAR 映射<br/>门铃 MMIO"]
        SPDK --> HUGE["大页缓冲<br/>提前锁定"]
    end
    DB1 --> DEV["NVMe 控制器与 NAND"]
    BAR --> DEV
    DEV --> CPL["完成队列"]
    CPL --> DRV
    CPL --> SPDK
    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef kern fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef hw fill:#50fa7b,stroke:#69ff47,color:#282a36
    class APP1,APP2 app
    class VFS,BIO,DRV,IOP,SPDK,BAR,HUGE kern
    class DB1,DEV,CPL hw
```

图 5 对比了内核块层路径与用户态存储路径的分层结构，如上图所示，内核路径把文件系统、块层与驱动都留在进程之外，进程通过 io_uring 或系统调用把请求交给内核；用户态路径把 VFIO 映射、队列管理与轮询都收进进程，设备完成队列直接由进程轮询。两条路径在设备控制器处汇合，差别在于中间那几层由谁负责、由谁付钱。

## 总结

在今天这篇文章中，我为你详细讲解了 NVMe 的队列对模型、blk-mq 的轮询与中断路径、io_uring 的存储侧机制以及用户态存储与 DAX 的边界。我们先从 SATA 单队列 32 个槽位的结构性上限讲起，算清了链路带宽、队列深度与 IOPS 之间的关系，也看到了 NVMe 如何用共享内存里的 SQ 与 CQ、门铃寄存器与 MSI-X 中断把并行入口交到每个核手里；接着我们沿着一次 4K 随机读走完提交与完成，理解了 blk-mq 怎样把 per-CPU 软件队列映射到硬件队列，以及轮询为什么只在支持轮询的设备、足够的队列深度与正确的绑核下才划算；然后我们把 io_uring 放回这条硬件脉络里，看到它如何用共享内存环、批量提交、注册缓冲与 SQPOLL、IOPOLL 两个开关接住 NVMe 的并发度，又在哪里被 buffered 完成点、容器 seccomp 与持久化语义拉住；最后我们下潜到 SPDK 这类用户态存储，算清了绕过内核省下的每微秒与付出的设备独占、内存锁定、可靠性与运维代价，也把持久内存与 DAX 从块 IO 里区分了出来。

**现代存储技术的每一次提速，都是把某一层从数据路径上拿掉，再把这一层原本承担的责任重新分配给别处。** NVMe 拿掉了 AHCI 的单队列瓶颈，把并发调度的责任交给了应用与内核的多队列软件；io_uring 拿掉了提交与完成路径上的系统调用与中断，把请求生命周期与缓冲管理的责任交给了应用；用户态存储拿掉了整条内核块层，把设备独占、可靠性、持久化与可观测性的责任全部交给了应用自己。

硬件把门票递出来之后，软件要回答的始终是同一个问题：愿意为这条更短的路径承担多少复杂度。

在下一篇文章中，我会把视角从内核数据面收回到应用进程，继续讲 [[Linux/文件系统与存储/09 应用级 IO 接口选型——Buffered、Direct、mmap 与 io_uring|应用级 IO 接口选型]]，把 Buffered、Direct、mmap 与 io_uring 四条路径放在一起，算清拷贝次数、页缓存交互、对齐前提、SIGBUS 边界与选型代价。

## 参考资料

1. NVM Express 组织，《NVM Express Base Specification》与 NVMe 2.0 命令集规范: https://nvmexpress.org/specifications/
2. Jens Axboe，《Efficient IO with io_uring》: https://kernel.dk/io_uring.pdf
3. Linux Kernel Documentation，《io_uring》: https://docs.kernel.org/io_uring/
4. Linux man-pages，io_uring(7)、io_uring_setup(2)、io_uring_enter(2)、io_uring_register(2): https://man7.org/linux/man-pages/man7/io_uring.7.html
5. liburing 项目与示例: https://github.com/axboe/liburing
6. Linux Kernel Documentation，《Block layer》与 blk-mq 文档: https://docs.kernel.org/block/
7. SPDK 官方文档，含用户态 NVMe 驱动与 NVMe-oF target: https://spdk.io/doc/
8. Linux Kernel Documentation，《Persistent Memory and DAX》: https://docs.kernel.org/nvdimm/dax.html
