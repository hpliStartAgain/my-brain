---
title: "05 GPUDirect RDMA 与 SR-IOV——数据面零拷贝"
date: 2026-12-16
tags: [RDMA, GPU, Kubernetes, 性能优化, 网络]
keywords: [GPUDirect RDMA, nvidia-peermem, DMA-BUF, SR-IOV, PF, VF, ACS, IOMMU, pcie_acs_override, Multus, SriovNetworkNodePolicy, NCCL_NET_GDR_LEVEL, GPUDirect Storage, GDRCopy, bounce buffer]
aliases: [GPUDirect RDMA, GDR与SR-IOV, 数据面零拷贝]
---

# 05 GPUDirect RDMA 与 SR-IOV——数据面零拷贝

**摘要：**

RDMA 通过内核旁路和内存注册兑现了主机内存语境下的「零拷贝」，可一旦走进大模型训练现场，训练框架手里真正要跨节点发送的张量躺在 GPU 显存里，而非主机内存里。如果不做额外配置，每一次跨节点通信都必须先由 GPU 拷贝引擎把数据搬进主机锁页缓冲区、再由网卡 DMA 读走，接收侧还要镜像再搬一遍。在 400 Gb/s 网卡与 PCIe Gen5 x16 处于同一带宽量级的平台上，多出来的这一趟 PCIe 搬运足以把有效吞吐砍掉一半。本文沿着「最后那一跳为什么被留在了原地 → GPUDirect RDMA 六项成立前提与静默退化排查 → SR-IOV 切分与 Kubernetes Multus 多网卡编排 → 容器里三条 RDMA 数据面路径取舍 → NCCL 自动拓扑发现与日志取证 → 三种零拷贝边界辨析」这条因果链，为你彻底讲透显存直达网卡与容器化交付的全貌。文章重点拆解了最隐蔽的 PCIe ACS 与 IOMMU 陷阱，明确区分了上游主线内核参数 `pci=disable_acs_redir=`、`pci=config_acs=` 与未进入上游主线的发行版补丁 `pcie_acs_override`，解析 `nvidia-peermem` 与 `DMA-BUF` 两条实现路线的互斥与故障特征，对照 Host Network、SR-IOV VF 直通与 Macvlan 加共享设备的隔离与运维取舍，最后给出 `NCCL_DEBUG=INFO` 必查日志行、`show_gids` 取索引方法、三个典型反例和十项上线核对清单。

## 被留在原地的那一跳：为什么 RDMA 的零拷贝到 GPU 这里露了缝

今天我和你分享的主题是：GPUDirect RDMA 与 SR-IOV，也就是在多机 GPU 训练和 Kubernetes 容器环境里，如何把「显存到对端显存」这条数据面真正做到零拷贝。

在上一篇文章 [[云原生/RDMA与高性能网络/04 集群组网拓扑——Fat-Tree、Rail-Optimized 与超节点|集群组网拓扑]] 中，我们已经看清了交换机那一侧的 Fat-Tree、Rail-Optimized 和超节点是怎么决定跨机流量能不能跑满的。

不过，就算你把机房里的交换机全部换成无收敛满配，一旦报文落回服务器网卡这一头，另一个常被架构图悄悄抹平的盲区立刻就会跳出来。

我们一直说 RDMA 是「零拷贝」网络，这句话在传统主机内存的语境里是成立的。应用在用户态申请一段主机内存并通过 `ibv_reg_mr` 注册成内存区域（Memory Region，MR），内核与驱动会钉住这批物理页并在网卡 HCA 硬件里建好地址翻译表项（返回 `lkey` 与 `rkey` 凭证）。

此后收发数据时，网卡直接 DMA 读写这块应用内存，完全绕过内核协议栈里的 `sk_buff` 和 CPU 搬运指令。

可问题在于，在 AI 分布式训练里，梯度、激活值和 KV Cache 都安安静静地躺在 GPU 显存里，而原生 `ibv_reg_mr` 默认面向的是主机地址空间。

说到这里，我必须先把行业里常被混为一谈的三种「零拷贝」拆开讲清楚，否则后面你一定会掉进「我都开了零拷贝为什么还是慢」的争论里：

- 第一种叫作内核旁路，省掉的是数据穿过操作系统内核协议栈（从 socket 发送缓冲区到 `sk_buff` 再到驱动环）的拷贝和上下文切换，这是 RDMA 自身兑现的承诺。
- 第二种叫作内存注册免拷贝，省掉的是发送前把应用数据再复制一份进驱动私有发送缓冲区的开销，做法是让网卡直接持有用户缓冲区的物理页地址，这也是 RDMA 自身兑现的承诺。
- 第三种叫作设备直访（peer-to-peer DMA，简称 P2P DMA），也就是让发起 DMA 的 RDMA 网卡与持有张量的 GPU 显存直接互访，中间不再绕经 CPU 与主机内存。

前两种承诺由原生 RDMA 栈自动兑现，而第三种才是今天这篇的主角 GPUDirect RDMA（下文简称 GDR）要补上的那一块拼图。

为什么原生网卡不能直接去读 GPU 显存呢？

根本原因不在「物理上读不到」，而在于「地址空间与权限凭什么放行」。网卡发起 DMA 时使用的是总线地址，经过 IOMMU 翻译后访问主机物理内存；而 GPU 显存并不在主机的普通物理内存里，它挂在 PCIe 总线上，归属于另一台 PCIe 设备的 BAR（Base Address Register）空间。

要让两块挂在 PCIe 总线上的外设跳过 CPU 直接互访，平台必须在三个层面上同时开绿灯：第一，PCIe 交换结构允许点对点转发而不被 ACS 拦截；第二，IOMMU 不把 P2P 事务强制重定向回主内存翻译；第三，双方驱动在 Linux 内核里建立起一套对端内存登记关系。

在 NVIDIA 的传统驱动栈里，负责建立这套登记关系的是一个名叫 `nvidia-peermem` 的内核模块。它把 GPU 显存注册进 InfiniBand 子系统，让 `ibv_reg_mr` 收到显存地址时也能完成页表和物理地址绑定。

这套机制依赖内核提供 RDMA peer memory 支持或者通过 MLNX_OFED 等厂商栈补齐，网卡侧支持范围是 ConnectX-3 VPI 及更新的 Mellanox 型号，InfiniBand 和 RoCE 两种链路都适用。

当然，前面先立好一道算术除法，你才会明白省掉这一跳到底值多少钱。

在现代平台上，PCIe Gen5 x16 的单向有效带宽大致落在 `50 GB/s` 量级，而一块 400 Gb/s 的 RDMA 网卡单向理论线速同样约为 `50 GB/s`，两者恰好处于同一个数量级。

**网卡与 PCIe 同量级时，每多走一趟总线耗时就会翻倍。**

当然，如果你还在用上一代 100 Gb/s 网卡配 PCIe Gen5 平台，网卡速度远低于 PCIe 上限，多走一趟只是让空闲总线多忙了一会儿，GDR 的收益主要体现在时延上。可一旦迈入 400 Gb/s 乃至更高网卡时代，不开 GDR 就是白白扔掉一半吞吐。

接下来，我们把不使用 GDR 和使用 GDR 这两条完整的数据路径并排画出来，你可以重点盯着每一步到底是谁在干活：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph NOGDR["不使用 GPUDirect RDMA（六步老路）"]
        A1["框架在显存中<br/>准备好待发张量"] --> A2["GPU 拷贝引擎<br/>D2H 搬入主机锁页缓冲"]
        A2 --> A3["发送端网卡<br/>DMA 读主机锁页缓冲"]
        A3 --> A4["封装报文<br/>经网络链路传输"]
        A4 --> A5["接收端网卡<br/>DMA 写对端锁页缓冲"]
        A5 --> A6["对端 GPU 拷贝引擎<br/>H2D 搬入对端显存"]
    end
    subgraph GDR["使用 GPUDirect RDMA（三步直达）"]
        B1["框架在显存中<br/>准备好待发张量"] --> B2["发送端网卡<br/>P2P DMA 直读显存并发送"]
        B2 --> B3["接收端网卡<br/>P2P DMA 直写对端显存"]
    end

    classDef bad fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef wire fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef good fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A1,A2,A3,A5,A6 bad
    class A4 wire
    class B1,B2,B3 good
```

图 1 未使用 GPUDirect RDMA 与启用 GPUDirect RDMA 的跨节点数据面路径对比

如上图所示，很多同学讨论 GDR 收益时只盯着发送端数步骤，其实接收端也对称地省了一模一样的一趟搬运。

在没有 GDR 的六步老路上，发送端要先用 GPU 拷贝引擎把张量从显存搬进一块预分配的锁页主机缓冲区（bounce buffer，简称 D2H），再让网卡 DMA 读走送上链路；到了接收端，网卡先 DMA 写进对端的锁页主机缓冲，再由对端 GPU 拷贝引擎搬回显存（H2D）。一来一回整整多了两次显存与主存之间的拷贝，以及两次额外 DMA。

而在启用 GDR 之后，中间那块主机锁页缓冲区被彻底从路径上摘掉了。发送端网卡直接对本地显存发起 P2P DMA 读并封装上线，对端网卡收包后直接 P2P DMA 写进对端显存。

这里有一个很常见的认知误区需要立刻纠正：GDR 省掉的是「每条消息的搬运」，并没有省掉「内存注册」这件事。

**注册是每条连接付一次的成本，拷贝是每条消息付一次的成本。**

显存依然需要提前被注册成 MR 并钉住（pin）物理页防止被迁移或换出。在工程实现里，训练框架和集合通信库一般会配合显存池在初始化或通信建链阶段复用已注册的显存块，避免在训练循环的每一步里频繁调用注册和注销接口，否则一次次的页表构建延迟也会反过来吞噬通信收益。

为了方便你建立量化体感，下面我们按 PCIe Gen5 x16 单向 `50 GB/s`、网卡线速 `400 Gb/s`（同样按 `50 GB/s`）、忽略协议头与流水重叠的条件做一组示例推算。注意以下数字仅为说明量级关系的示例推算，真实机型性能须以现场 `ib_write_bw`、`ib_send_lat` 与 `nvbandwidth` 实测为准：

- 对于一条 `256 MB` 的大消息，单趟 PCIe 传输耗时约 `5 ms`。不用 GDR 时发送侧 D2H 加网卡读要串行走两趟共约 `10 ms`，启用 GDR 后只走一趟约 `5 ms`；省下的 `5 ms` 还会随消息体积线性增长，到了 `1 GB` 消息时差值拉大到 `20 ms`。
- 对于一条 `8 KB` 的小消息，线上真实传输只需要 `0.16 μs`，而一次拷贝发起、一次同步和一次完成事件处理的固定开销合起来往往达到数十微秒量级。旧路径等于给每条小消息硬生生多挂了两次固定成本，所以在细粒度并行训练或大量小消息推理通信里，GDR 省下的比例有时反而比大消息更显眼。

除了 PCIe 带宽和延迟，GDR 还实打实省掉了主机内存占用（不必再为每条通信通道预留一块锁页 bounce buffer）。

同时它也大幅降低了代理线程的 CPU 负担。在旧路径上，每个网络通道的代理线程要反复执行「发起拷贝、等待 GPU 拷贝事件完成、投递网卡发送请求、回收完成队列事件」这一整套串行同步，一条通道占住一个核的量级并不罕见。

不过我也要把话说实在：GDR 并没有让主机 CPU 占用率归零。因为网络进度推进线程依然存在，显存依然要完成注册与 IOMMU 映射，网卡依然受限于物理链路速率，而跨 NUMA 的拓扑惩罚也依然分毫不减。

认清了「GDR 到底省了什么、没省什么」，接下来我们就去直面它在实际部署中最让人头疼的一面。

## GPUDirect RDMA 的六个前提：尤其是 ACS 与 IOMMU 的静默陷阱

如果 GPUDirect RDMA 配错了会直接启动报错、吐出一行红字告诉你哪里不对，那它其实一点都不可怕。

**GDR 缺前提时不报错，只会静默退回主机缓冲老路。**

程序照跑、Loss 照降、监控指标一片祥和，唯独跨节点带宽悄悄掉了一半，这就是线上最隐蔽的性能刺客。

为了让你在排障时不用像无头苍蝇一样乱撞，我把 GDR 成立的全部六项前提按「排查成本从低到高」排进了下面这张表里：

| 序号 | 前提条件 | 底层原理 | 不满足时的静默症状 | 检查入口 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 网卡与 GPU 处于同一 PCIe 交换结构（最好同 Root Complex，最差同 NUMA） | P2P 事务就近在交换芯片内转发，跨 NUMA 须经 CPU 互联 | 日志无 `GDRDMA`，带宽跌破 PCIe 单跳水平 | `nvidia-smi topo -m` 看 NIC 行与 GPU 列 |
| 2 | `nvidia-peermem` 模块已加载，或内核与开源驱动支持 DMA-BUF 路径 | 将 GPU 显存登记进 IB 子系统，让 MR 可指向显存 | `ibv_reg_mr` 失败或通信库静默回退主机缓冲 | `lsmod` 查模块，`dmesg` 查加载错误 |
| 3 | 必须拿 GPU 设备地址直接注册成 MR，而非用主机缓冲凑数 | 网卡 P2P DMA 的目标物理页必须是显存页 | 业务照常跑通但走 bounce buffer，CPU 占用偏高 | 核查代码与库日志（禁用 `cudaHostRegister`） |
| 4 | GPU 驱动、CUDA、OFED 与 Linux 内核版本组合满足兼容矩阵 | peer memory 内核接口对 ABI 版本高度敏感 | 模块加载报符号缺失，或注册成功但 DMA 报错 | 驱动 README 兼容表与 `modinfo` |
| 5 | `nvidia-smi topo -m` 中 GPU 与网卡交叉格为 `PIX`/`PXB`/`PHB`/`NODE`，而非 `SYS` | `SYS` 代表必须跨越 CPU 间互联总线绕行 | 拓扑虽通但 P2P 性能大幅劣化甚至被阈值禁用 | `nvidia-smi topo -mp` 专项视图 |
| 6 | PCIe ACS 未阻断 P2P 转发，且 IOMMU 未处于 `Translated` 重定向模式 | ACS 与地址翻译都会强迫 P2P 事务绕行 CPU 根复合体 | 无报错，时延与带宽同步劣化，偶发挂起 | `lspci -vvv` 查 `ACSCtl`，`/proc/cmdline` 与 `dmesg` |

这里要特别替第 3 条多补一句：不少工程师看到「注册内存」四个字，会顺手拿 `cudaHostRegister` 去处理显存地址。其实那个接口面向的是主机内存（作用是把已分配的主机页钉住供 GPU 访问），对显存根本起不到 GDR 效果。

正确做法是直接拿 `cudaMalloc` 返回的设备指针去注册 MR。如果你手里握着的是显存池内部切出来的某个偏移子指针，还必须先用 `cuMemGetAddressRange` 取出整块分配的首地址与长度再整段注册，否则注册区间与真实 DMA 区间对不上，轻则失败，重则踩坏相邻张量。

排查顺序之所以一定要按表里从 1 到 6 排列（软件栈 → 拓扑 → 固件参数），是因为前两项敲条命令两秒就能定案，而第 6 项动了 BIOS 或内核参数就得重启整台机器、甚至牵连同宿主机上的其他业务租户。

把顺序画成决策树，你可以对照着一步步往下排除：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["现象：跨节点通信慢<br/>NCCL 日志缺失 GDRDMA"] --> Q1{"nvidia-peermem 已加载<br/>或 DMA-BUF 路径就绪？"}
    Q1 -->|"否"| F1["先修软件栈：modprobe 模块 /<br/>清理冲突旧模块 / 切 DMA-BUF"]
    Q1 -->|"是"| Q2{"nvidia-smi topo -mp<br/>网卡与 GPU 交叉标记"}
    Q2 -->|"SYS"| F2["跨 NUMA 布线硬伤：<br/>调整插槽或重绑 GPU-NIC 对应"]
    Q2 -->|"PIX / PXB / PHB / NODE"| Q3{"PCIe 桥上 ACS<br/>是否呈 SrcValid+ ？"}
    Q3 -->|"是"| F3["固件关 VT-d/ACS，或用上游<br/>pci=disable_acs_redir= / config_acs="]
    Q3 -->|"否"| Q4{"IOMMU 默认域是否<br/>处于 Translated 模式？"}
    Q4 -->|"是"| F4["裸金属切 iommu=pt 直通模式<br/>虚拟机保留 ACS 并依赖 ATS"]
    Q4 -->|"否"| F5["检查显存 MR 注册方式<br/>与 NCCL_NET_GDR_LEVEL 阈值"]

    classDef start fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef dec fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef fix fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class S start
    class Q1,Q2,Q3,Q4 dec
    class F1,F2,F3,F4,F5 fix
```

图 2 GPUDirect RDMA 静默退化的低成本优先排查决策树

从上图中不难看出，我们只要按顺序跑完下面六条只读检查命令，五分钟内就能摸清一台新上架 GPU 节点的 GDR 家底：

```bash
# 1. 同时检查新老两代 peer memory 模块（nvidia-peermem 与社区版 nv_peer_mem 互斥）
$ lsmod | grep -E 'nvidia[-_]peermem|nv_peer_mem'
nvidia_peermem         16384  0

# 2. 查看 GPU 与 NIC 之间的 PCIe 拓扑距离（重点盯住 NIC 行与 GPU 列）
$ nvidia-smi topo -mp

# 3. 检查 GPU 之间经 PCIe（p）的 P2P 互访能力
$ nvidia-smi topo -p2p p

# 4. 检查 PCIe 交换桥上的 ACS 控制位（出现 SrcValid+ 说明可能阻断了 P2P）
$ sudo lspci -vvv | grep -A2 -i ACSCtl
        ACSCap: SrcValid+ TransBlk+ ReqRedir+ CmpltRedir+ UpstreamFwd+ EgressCtrl- DirectTrans-
        ACSCtl: SrcValid+ TransBlk- ReqRedir+ CmpltRedir+ UpstreamFwd+ EgressCtrl- DirectTrans-

# 5. 检查 IOMMU 是否被设为 Translated 重定向模式
$ cat /proc/cmdline
$ dmesg | grep -i -E 'iommu|dmar|default domain'
[    0.412380] iommu: Default domain type: Translated

# 6. 若模块没起来，查看内核日志里的符号错误或冲突原因
$ dmesg | grep -i -E 'peermem|peer_mem'
$ modinfo nvidia-peermem | head -20
```

这组命令的输出里，有三处细节特别值得你反复核对。

第一处是软件栈分叉与模块互斥问题：第 2 条前提在今天的生产环境里其实已经分叉成了 `nvidia-peermem` 和 `DMA-BUF` 两条技术路线。

走 `nvidia-peermem` 时一定要记住两件事：一是驱动或 CUDA 包安装通常只把 `.ko` 文件放进了磁盘，必须在每次开机时手动或通过系统服务执行 `modprobe nvidia-peermem` 才能真正生效；二是它与老一代社区版 `nv_peer_mem` 严格互斥，同一时间只能加载一个，历史镜像里如果残留了旧服务，就必须先停掉并卸载前者，否则新模块就会加载失败。

而走 `DMA-BUF` 路线时则依赖较新 Linux 内核与开源 GPU 驱动（具体最低版本要求以对应发行说明为准），好处是走内核标准的跨设备缓冲区共享，无需再额外维护 `nvidia-peermem` 内核模块，NCCL 会自动探测启用。

把这两条路线并排比一比，你会发现它们的故障模式也完全不一样：`nvidia-peermem` 的典型故障是「装了驱动但没开机 `modprobe`」或者「被历史残留的 `nv_peer_mem` 互斥顶掉」；而 `DMA-BUF` 的典型故障则是「内核或驱动版本差了一档导致 NCCL 探测不到接口，随后悄无声息退回主机缓冲路径」。

第二处是 `nvidia-smi topo -m` 的拓扑标记读法。很多工程师平时只拿它看 GPU 与 GPU 之间的 `NV#` 连接，其实查 GDR 时眼睛应该死死盯住 `NIC0`、`NIC1` 所在的行和列：

```text
# 示例输出：读 GDR 拓扑一定要看 NIC0 / NIC1 与 GPU0..GPU3 的交叉格
        GPU0    GPU1    GPU2    GPU3    NIC0    NIC1    CPU Affinity    NUMA Affinity
GPU0     X      NV12    NV12    NV12    PIX     SYS     0-31            0
GPU1    NV12     X      NV12    NV12    PIX     SYS     0-31            0
GPU2    NV12    NV12     X      NV12    SYS     PIX     32-63           1
GPU3    NV12    NV12    NV12     X      SYS     PIX     32-63           1
```

上面这段示意输出里，各标记的含义直接决定了 P2P 路径有多近：`PIX` 表示最多只过一个 PCIe 交换芯片（路径最短、最理想），`PXB` 表示经多个交换芯片但不经 Host Bridge，`PHB` 表示穿过了 CPU 的 Host Bridge（性能有折损但通常仍可启用 GDR），`NODE` 表示同 NUMA 内跨不同 Host Bridge，而一旦出现 `SYS`，就意味着必须跨越 CPU 间互联总线。

同一款「八卡双网口」的服务器，主板内部布线可能是「每颗 CPU 各挂四卡一网卡」，也可能是「全部卡和网卡挂在同一组 PCIe Switch 下」。这个差别压根不体现在采购规格表里，只有 `topo -mp` 不会骗你。

顺带提一句第 3 条检查命令 `nvidia-smi topo -p2p p`，它打印的是任意两张 GPU 之间走 PCIe（`p`）直接互访的状态矩阵（如果是查 NVLink 就把参数换成 `n`）。如果矩阵里出现 `CNS`（芯片组不支持）或 `NS`（系统不支持）而不是 `OK`，那在怀疑网卡和 NCCL 之前就得先回去查主板 BIOS 里的 PCIe P2P 选项和交换芯片策略。

第三处，也是整个 GPUDirect RDMA 里最隐蔽、最容易让人栽跟头的深坑，就是第 4、5 条查出来的 PCIe ACS 与 IOMMU 陷阱。

PCIe ACS（Access Control Services）是 PCIe 2.0 引入的隔离能力，原本的初衷很正当：防止同一个交换芯片下面的某个设备绕开上游直接向邻居设备发起未受控的 P2P 事务，在虚拟化和多租户场景下用来保障 DMA 隔离。

可是放进 GDR 的语境里，它直接变成了拦路虎。只要输出里的 `ACSCtl` 打开了 `SrcValid+` 和 `ReqRedir+` 等重定向位，GPU 与网卡之间的点对点事务就会被硬件强制拐回上游的 CPU 根复合体。日志里连一条 Warning 都不会打，轻则带宽腰斩，重则在高并发下偶发挂起。

在工程上，关闭或绕开 ACS 有三条处置路径，我按优先级从高到低排给你看：

1. 第一优先级是直接进服务器 BIOS/UEFI 固件关闭 IO 虚拟化（VT-d）或 ACS 开关：只要这台机器是纯裸金属训练节点、完全不跑虚拟机和设备直通，这是最干净、重启后永久生效且零运维负担的方案。
2. 第二优先级是通过上游 Linux 内核启动参数精细控制：如果节点必须保留 IOMMU（比如需要支持 SR-IOV），那么上游 Linux 主线内核提供的是 `pci=disable_acs_redir=`（清除重定向相关标志位）和较晚进入主线文档的 `pci=config_acs=`（按设备指定 ACS 标志位组合）；由于后者进入主线较晚、各发行版回移情况不一，写入生产启动参数前必须对照你当前内核的 `kernel-parameters.html` 文档确认是否支持。
3. 第三优先级是运行时用 `setpci` 临时清控制位：针对 Broadcom PLX 这类交换芯片，官方文档给出的做法是先用 `lspci | grep PLX` 找出交换桥的 BDF，再执行 `setpci -s <BDF> ECAP_ACS+0x6.w=0000` 把对应桥的 ACS 控制寄存器清零。不过这种方式每次重启都会失效，而且绝不能在脚本里图省事遍历全机所有 BDF 一键清零——那会把同一座桥下所有设备的 DMA 隔离全部扒光。

```bash
# 示例命令：仅针对目标 Broadcom PLX 交换桥临时清除 ACS 控制位（重启后失效）
$ lspci | grep -i PLX
0000:17:00.0 PCI bridge: PLX Technology, Inc. PEX 88096 PCIe Gen 4 Switch
$ sudo setpci -s 0000:17:00.0 ECAP_ACS+0x6.w=0000
```

上面 `ECAP_ACS+0x6.w` 对应的正是 PCIe 扩展能力结构里 ACS 控制寄存器的 16 位值，写成 `0000` 会直接把该桥上的 `SrcValid`、`ReqRedir` 和 `CmpltRedir` 等拦截位一并清掉，在共享宿主机上执行前务必先想清楚是否能放弃同桥设备的隔离边界。

无论你最终走的是 BIOS 关闭、内核参数调整还是 `setpci` 临时清位，变更重启之后都一定要重新执行 `sudo lspci -vvv | grep -A2 -i ACSCtl` 逐桥复核。只要输出从 `SrcValid+` 变成 `SrcValid-` 且 `ReqRedir-`、`CmpltRedir-` 同步关闭，才算真正把 P2P 转发路径释放出来了，光改配置文件而不核验寄存器状态是最常见的半拉子交付。

> [!warning] 陷阱提示：不要把 `pcie_acs_override` 当作通用生产方案
> 在社区论坛和各种调优博客里，流传最广的绕过参数往往是 `pcie_acs_override=downstream,multifunction`。需要明确的是，**`pcie_acs_override` 是发行版补丁，并没有合并进上游主线 Linux 内核。** 它常见于 Fedora、Arch 系等发行版的定制内核中，补丁作者当年就明确表达过不预期它会被合入上游主线。如果你把它写进标准化生产镜像模板，只要下次升级或者切换到了不含该补丁的内核，这个参数就会安静地彻底失效，ACS 重新默默打开、GDR 再次静默退化。

与此同时，IOMMU 侧还有一条独立的坑。哪怕 ACS 已经关了，如果内核启动日志里打印着 `Default domain type: Translated`，P2P 事务依然会被拉进页表翻译流程付出额外开销。对于裸金属节点，常见做法是在启动参数里加上 `iommu=pt` 切到直通模式（Passthrough），既保住 IOMMU 对特定平台和 SR-IOV 的兼容，又不拦截正常 DMA 翻译。

反过来，在虚拟机环境里结论恰恰掉了个个儿：NVIDIA 官方排障文档明确指出，虚拟机必须依赖 ACS 才能正常工作，在 VM 里关掉 ACS 不是可选项；如果要在虚拟化环境里压榨 P2P 性能，靠的是网卡侧开启 ATS（Address Translation Services）来缓解地址翻译开销。

## SR-IOV 切分网卡与 Kubernetes 编排：PF、VF、设备插件与 Multus

解决完单机里的显存直通路径，一旦我们要把这套能力搬进多租户的 Kubernetes 集群，新的矛盾立刻就冒出来了：物理服务器通常只有有限的几块高速网卡，却要同时服务多个相互隔离的 Pod，每个 Pod 还都想不走宿主机内核直接跑 RDMA。

这正是 SR-IOV（Single Root I/O Virtualization，单根 I/O 虚拟化）登场的舞台。

SR-IOV 的设计非常干净：它在硬件层面把一张物理网卡的物理功能（Physical Function，PF）虚拟切分成若干个虚拟功能（Virtual Function，VF）。

其中 PF 是一个功能完整的 PCIe 设备，掌管全局配置、邮箱通道和设备管理；而每个 VF 都是一个轻量级的 PCIe 功能，拥有自己独立的配置空间、BAR 空间和收发硬件队列，唯一没有的就是全局管理权（需要经由 PF 提供的邮箱通道间接协商）。

对于 Linux 内核来说，每个切出来的 VF 都是一块独立的 PCI 设备。如果把它绑给 `mlx5_core` 驱动，它就会长成一个能收发报文的独立网卡接口和 RDMA 字符设备；如果把它绑给 `vfio-pci` 驱动，它就可以整块直通塞给虚拟机或者用户态驱动框架。

在底层 sysfs 目录里，切出 VF 的物理容量由网卡固件提前暴露在 `sriov_totalvfs` 里，写入 `sriov_numvfs` 后内核就会按数量枚举出各自带有独立 PCI BDF 地址的 VF。

你可以用下面两条只读检查直接看到物理网卡当前支持和已切出的 VF 数量，它对应的正是后面 Kubernetes 策略对象在底层真正驱动的内核接口：

```bash
# 示例检查：查看物理网口 ens1f0 的固件 VF 上限与当前已启用数量
$ cat /sys/class/net/ens1f0/device/sriov_totalvfs
64
$ cat /sys/class/net/ens1f0/device/sriov_numvfs
8
```

可以看到，上面这台网卡硬件上最多允许切出 `64` 个 VF，当前策略只启用了 `8` 个。每个 VF 都有独立的 PCIe 配置空间，宿主机上还能通过 `lspci` 一一查到它们各自的 BDF 地址，这也正是 SR-IOV 能够把硬件队列按槽位准确分给不同 Pod 的物理依据。

数据面绕开 `veth pair`、`bridge` 和 `iptables` 直接进出 VF 硬件队列的威力，你可以回头对照 [[云原生/容器运行时与镜像原理/05 单机容器网络——Network Namespace、veth pair 与 Linux 网桥数据面|单机容器网络]] 感受一下中间少了多少层软件转发。当然，代价是资源的刚性——VF 总数在策略里提前切死，一个 VF 分给某个 Pod 后在它退出前无法被部分共享。

不过，Kubernetes 本身压根不认识什么叫 PF、VF 或者 RDMA，它只认识 `resources.requests` 里的扩展资源（Extended Resource）。要把硬件 VF 变成调度器能算账的对象，需要 SR-IOV 设备插件与 Multus 元插件两方配合：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph NODE["宿主机网络命名空间"]
        PF["PF 物理功能<br/>mlx5 驱动 + 管理邮箱"]
        PF --> VF0["VF0<br/>独立硬件队列"]
        PF --> VF1["VF1<br/>独立硬件队列"]
        PF --> VF2["VF2<br/>独立硬件队列"]
        DP["SR-IOV Network Device Plugin"] -->|"发现 VF 并上报扩展资源"| APIS["kube-apiserver"]
        DP --- VF0
    end
    subgraph POD["目标训练 Pod 网络命名空间"]
        ETH0["eth0<br/>默认集群 CNI 网络"]
        NET1["net1<br/>直通 VF0 + 对应 uverbs"]
    end
    SCHED["kube-scheduler"] -->|"按扩展资源余量匹配节点"| APIS
    MULTUS["Multus CNI 元插件"] -->|"读取 Pod 注解注入第二网卡"| NET1
    VF0 -->|"随 Pod 创建迁入"| NET1

    classDef hw fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef k8s fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef pod fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class PF,VF0,VF1,VF2 hw
    class DP,APIS,SCHED,MULTUS k8s
    class ETH0,NET1 pod
```

图 3 SR-IOV VF 通过设备插件上报调度并经 Multus 注入 Pod 网络命名空间的协作链路

如上图所示，整套链路拆成控制面和数据面两步完成。先由设备插件在节点上扫描可用的 VF、按配置归入资源池并向 kubelet 上报一个 `<前缀>/<资源名>` 的扩展资源计数，供 `kube-scheduler` 匹配 Pod 的 `limits` 请求；再由 Multus CNI 在容器沙箱创建时读取 Pod 注解，替它把默认集群网络 `eth0` 之外的第二块网卡（直通的 `VF0`）塞进同一个 Network Namespace 里。

这里有一个在跨团队排查时特别容易混淆的细节：资源名的前缀并不是死板的。上游社区版 SR-IOV Network Device Plugin 允许在配置里自定义 `resourcePrefix`（常见的是 `nvidia.com` 或厂商域名，资源名可叫 `sriov` 或 `mlnxNics`），而 OpenShift 生态里的 SR-IOV Network Operator 则通过声明 `SriovNetworkNodePolicy` 对象来管理切分并带上自己的默认前缀。

**Pod 请求的扩展资源名必须与节点上报的名称逐字一致。**

下面是一份典型的 `SriovNetworkNodePolicy` 声明片段（具体 `apiVersion` 与前缀请以你的集群 Operator 版本为准）：

```yaml
apiVersion: sriovnetwork.openshift.io/v1
kind: SriovNetworkNodePolicy
metadata:
  name: rdma-vf-policy
  namespace: openshift-sriov-network-operator
spec:
  nodeSelector:
    feature.node.kubernetes.io/pci-15b3.present: "true"
  resourceName: rdma_vf
  deviceType: netdevice
  isRdma: true
  numVfs: 8
  linkType: eth
  nicSelector:
    vendor: "15b3"
    pfNames: ["ens1f0"]
```

读懂这段 YAML 时，最好把六个关键字段的失效后果一次记齐：

- `resourceName` 定义资源池名字，只要和 Pod YAML 差一个字符，Pod 就会一直卡在 `Pending` 并报资源不足。
- `deviceType` 必须选 `netdevice`；如果误填成 `vfio-pci`，容器里根本不会出现常规网口，基于网口 GID 的 RDMA 通信直接瘫痪。
- `isRdma: true` 必须打开；否则切出来的 VF 只是块普通虚拟以太网卡，容器里看不到对应的 `/dev/infiniband/uverbs*` 字符设备。
- `numVfs` 决定了该 PF 上切分出的 VF 数量；少于并发需求时后来的 Pod 无处可落，大于硬件上限则策略报错或部分生效。
- `linkType` 必须与物理链路的真实协议层严丝合缝（RoCEv2 选 `eth`，原生 InfiniBand 选 `IB`），填反则设备无法参与通信。
- `nicSelector` 按厂商 ID（如 Mellanox 的 `"15b3"`）、设备 ID、PCI 地址或 PF 网口名圈定物理口，选错就会把 Pod 挂到错误的网络平面上。

只要 `deviceType`、`isRdma` 和 `linkType` 里有一个字段填歪，症状往往都是「Pod 顺利启动、网络也能 ping 通，但 RDMA 压根用不了」，极其容易让人误判成 NCCL 或应用代码出了 Bug。

接下来看 Pod 侧的 Multus 注解，这里涉及两个长得很像但作用截然不同的注解键。`k8s.v1.cni.cncf.io/networks` 是你写给 Multus 看的「申请单」（可以用逗号分隔的网络名让插件自动命名接口，也可以用 JSON 数组显式指定 `net1` 接口名和静态 IP 请求）；而 `k8s.v1.cni.cncf.io/network-status` 则是 Multus 执行完之后回写到 Pod Metadata 上的「体检回执」。

如果你在老仓库里见过逗号分隔的简化写法，它和 JSON 写法其实只是表达粒度不同：逗号写法（例如 `k8s.v1.cni.cncf.io/networks: sriov-rdma-net`）省事，接口名由 Multus 按 `net1`、`net2` 顺序自动分配；一旦训练框架或监控脚本需要严格固定网卡名或者静态 IP，就必须换成 JSON 数组写法，免得多挂一张网卡时顺序漂移。

**排查多网卡 Pod 时，应最先查看 `network-status` 注解里的实际状态。**

```text
# 示例片段：kubectl get pod trainer-0 -o jsonpath='{.metadata.annotations.k8s\.v1\.cni\.cncf\.io/network-status}'
[
  {"name": "cbr0", "interface": "eth0", "ips": ["10.244.1.12"], "default": true},
  {"name": "default/sriov-rdma-net", "interface": "net1", "ips": ["192.168.100.12"], "device-info": {"type": "pci", "pci": {"pci-address": "0000:81:00.2"}}}
]
```

每次排查「为什么容器里找不到第二块网卡」或者「怎么确认挂进来的真是 VF 而不是普通虚拟网桥」，我第一个看的地方永远就是 `network-status` 注解里的这几行 JSON。你可以直接核对 `interface` 名字、分配的 IP 以及底层 `pci-address` 有没有精准落到预期的物理 VF 上，这比盲翻 `kubectl describe pod` 管用得多。关于默认集群 CNI 和 Multus 元插件的完整调用时机，你还可以延伸参考 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|Kubernetes 网络模型与 CNI]]。

## 容器里跑 RDMA 的三条路径：隔离、性能与运维复杂度怎么选

弄明白了 SR-IOV 切分之后，我们把视野稍微拉开一点。你会发现在 Kubernetes 生产集群里，把 RDMA 交给 Pod 其实有三条主流路径：Host Network、SR-IOV VF 直通，以及 Macvlan 加共享 RDMA 设备。

这三条路径到底该怎么选？我们先用一张表把它们（顺便加上只走普通业务流量的常规 CNI）放在同一个坐标系里对比清楚：

| 对比维度 | Host Network | SR-IOV VF 直通 | Macvlan + 共享 RDMA 设备 | 普通 CNI（Overlay/Underlay） |
| :--- | :--- | :--- | :--- | :--- |
| 数据面是否绕开内核 | 共享宿主机栈，RDMA 绕内核 | 是，报文直进直出 VF 硬件队列 | RDMA 路径绕内核，普通流量仍走内核 | 否，且往往多一层隧道封装或路由 |
| 容器内 RDMA 可见性 | 看到宿主机全部 RDMA 设备 | 仅看到分配给本 Pod 的 VF 设备 | 看到共享进来的宿主机 RDMA 设备 | 不可见，除非额外注入设备 |
| 多租户隔离强度 | 最弱（共享端口空间与路由表） | 最强（BAR 与收发队列硬件独占） | 中等（接口独立，但设备与上下文共享） | 网络策略级隔离，无硬件设备隔离 |
| 单节点可分配数量 | 无硬件限制（本质共享） | 刚性受限于 PF 上切出的 `numVfs` | 受共享插件 `rdmaHcaMax` 配额上限限制 | 无硬件队列限制 |
| 运维复杂度 | 最低 | 最高（需设备插件、策略对象与 VF 规划） | 中等（须处理命名空间与 GID 对应关系） | 最低 |
| 典型适用场景 | 整机独占型大模型训练、临时排障 | 多租户训练、要求强隔离的高吞吐推理 | 不愿切 VF 的轻量共享 RDMA 场景 | 常规微服务流量，不承载 RDMA |

看完对比表，我们再钻进每一条路径的细节里，把最容易踩到的暗礁逐个挑明。

第一条路径是 Host Network（`hostNetwork: true`）。这是最省事的做法，直接让 Pod 共享宿主机的 Network Namespace，挂载 `/dev/infiniband`，在 `securityContext.capabilities` 里加上 `IPC_LOCK`（允许注册内存锁定物理页），并放开容器内的 `ulimit -l` 锁页内存上限。

这里有一处容易被漏掉的配套动作：`IPC_LOCK` 只负责授予内核权限能力，而 `ulimit -l`（即 `RLIMIT_MEMLOCK` 资源上限）控制的是允许钉住的物理内存字节数。两者缺一不可，只加了 `IPC_LOCK` 却忘了在容器运行时或 Pod 启动环境里放开 memlock 上限，应用在注册大块显存或主机缓冲时照样会报出 `Cannot allocate memory`（`ENOMEM`）错误。

它的短板全在治理上：因为和宿主机共享同一套端口与路由表，一个异常 Pod 误改了路由规则就会牵连整台节点。但在那种「一个 Pod 吃满八张卡、整机本来就只跑这一个训练任务」的独占集群里，没有租户隔离需求，Host Network 反而是故障面最小、最省心的选择。

第二条路径是 SR-IOV VF 直通。它换来了最强的硬件级隔离，却也埋着两个很容易被忽视的坑。

第一个坑是容器内的 RDMA 设备名重编号。宿主机上按 `mlx5_0..7` 排好的设备，某个 VF 迁进 Pod 命名空间后，它对应的 `/dev/infiniband/uverbs*` 编号和 HCA 索引可能完全变了样。如果训练脚本硬编码去指某个宿主机编号的 `NCCL_IB_HCA`，初始化时会直接报错找不到 HCA；更稳妥的做法是在 Pod 启动脚本里先检查容器内的 `/sys/class/infiniband/` 或运行 `ibv_devinfo` 确认实际可见的设备名，再动态拼装环境变量。

第二个坑是 VF 泄漏。在设备插件版本与容器运行时版本不匹配、或者节点异常重启的场景下，可能出现 Pod 已经被删掉但 VF 却没有归还的情况，久而久之耗干整台节点的可用 VF 槽位。

第三条路径是 Macvlan 加 RDMA Shared Device Plugin（共享设备插件）。它巧妙地把「网络接口」和「RDMA 设备」拆开了：网络接口通过 Macvlan 单独塞进 Pod 的 Network Namespace，而底层的 RDMA 物理设备依然留在宿主机命名空间里，依赖 Linux RDMA 子系统的 `shared` 网络命名空间模式对所有命名空间可见。

你可以先看一份典型的共享设备插件配置示例，理解它怎么把物理网卡按 `rdmaHcaMax` 配额切给多个 Pod：

```json
{
  "configList": [
    {
      "resourceName": "rdma_shared_device_a",
      "rdmaHcaMax": 63,
      "selectors": {
        "ifNames": ["ens1f0", "ens1f1"]
      }
    }
  ]
}
```

在这份配置里，`rdmaHcaMax` 控制的是允许共享出去的最大 HCA 分配计数（调大了更多应用会争抢同一设备的硬件队列和上下文内存，调小了 Pod 则拿不到设备），而 `selectors` 通过 `ifNames` 等条件圈定宿主机网卡。

接着你可以登录宿主机敲下面这条命令，查看并理解支撑这条路径的内核开关：

```bash
# 查看当前 RDMA 子系统的网络命名空间模式（shared 允许全命名空间共享可见；exclusive 随网口迁入命名空间）
$ rdma system show
netns shared copy-on-fork on

# 切换模式（注意：存在活跃网络命名空间且内有 RDMA 设备时，从 shared 切到 exclusive 会返回 EBUSY）
$ sudo rdma system set netns exclusive
```

上面注释里那条 `EBUSY` 限制来自 `rdma-system(8)` 手册页。一旦宿主机上已经存在持有 RDMA 设备的活跃网络命名空间，你再想热切换回 `exclusive` 模式会被内核直接拒绝，所以这条模式必须在节点上线初始化、拉起任何业务容器之前就提前拍板定死。

不仅如此，Macvlan 加共享设备插件这条路还有一处最绕人的地方——地址与 GID 的对应关系。

因为 RoCEv2 运行在 IP 层之上，RDMA 设备上的 GID 表项是从它所依附的网卡 IP 地址派生出来的。现在 Macvlan 接口在 Pod 命名空间里，而 RDMA 设备还在宿主机命名空间里，两者看到的 IP 列表天然不一致。自行选择 GID 的库（比如 NCCL）还可以硬靠 `NCCL_IB_GID_INDEX` 和 `NCCL_SOCKET_IFNAME` 强行对齐，可那些依赖 `rdma_cm` 自动做地址解析的应用就会拿不到 Pod 地址、直接建链失败。

这里我顺便帮你澄清一个流传很广的误区：不少人言之凿凿地说「一上容器 RDMA 带宽就会掉三成」。

**三条路径的数据面都直落同一网卡与 PCIe，差别在争抢与绑定。**

容器化抽象本身并不在 RDMA 快路径的数据面上增加转发层。碰到争议别光看架构图，直接拿 `ib_write_bw` 和 `ib_send_lat` 在宿主机和容器里各跑一遍，真相比什么都清楚；三条路径真正的区别在隔离强度与可运维性上。

在多租户 Kubernetes 集群里做最终选型时，你可以按这个顺序拍板：如果是单任务整机独占的预训练底座且能接受节点级隔离，选 Host Network 省下所有插件维护成本；如果是多租户共享集群或要求硬件级队列独占的高吞吐任务，就老老实实上 SR-IOV VF 直通并建好 VF 泄漏巡检；如果只是轻量级实验或不想提前切死硬件 VF 数量、且应用自己能控制好 GID 索引（不强依赖 `rdma_cm`），才考虑 Macvlan 加共享 RDMA 设备方案。

下面我给出一份把 Multus、SR-IOV 扩展资源、`IPC_LOCK` 以及 `/dev/infiniband` 挂载串联起来的完整多网卡训练 Pod YAML 模板（注意模板同时演示了两种资源命名写法，真实集群里请按 `kubectl describe node` 实际暴露的名字保留对应项）：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: trainer-0
  annotations:
    # 使用 JSON 数组可显式固定第二块网卡名为 net1；也可用逗号分隔由 Multus 自动命名
    k8s.v1.cni.cncf.io/networks: '[
      {"name": "sriov-rdma-net", "interface": "net1"}
    ]'
spec:
  containers:
    - name: trainer
      image: myrepo/llm-trainer:v2.1
      securityContext:
        capabilities:
          add: ["IPC_LOCK"]   # 允许向内核锁定物理内存页用于 MR 注册
      resources:
        limits:
          nvidia.com/gpu: "8"
          # 以下扩展资源名必须与节点上 Allocatable 的实际名称逐字一致
          nvidia.com/sriov: "1"
          # 若集群走共享插件路线，则按实际名称申请类似 rdma/rdma_shared_device_a 的资源
      volumeMounts:
        - name: infiniband
          mountPath: /dev/infiniband
  volumes:
    - name: infiniband
      hostPath:
        path: /dev/infiniband
```

检查这份 YAML 时，请务必盯紧设备挂载与容量边界。如果把宿主机整块 `/dev/infiniband` 通过 `hostPath` 直接粗暴挂载进了多个走共享插件的 Pod，那容器里其实能看到全部节点级字符设备，所谓的隔离就退化成了谁先抢到队列；同时，`numVfs` 既要根据集群峰值并发 Pod 数倒推并给滚动更新留出余量，又绝不能超过具体网卡型号与固件的硬件上限（具体上限请以厂商文档为准）。关于设备插件的一般上报原理和 GPU 切分对比，可以结合 [[云原生/AI算力集群工程/04 GPU 调度——Device Plugin、MIG 与共享方案|GPU 调度]] 一起阅读。

## 与 NCCL 衔接：如何从日志里拿出 GDR 真正生效的证据

前面的软件栈、ACS、SR-IOV 和 YAML 全部配完之后，在真实的分布式训练场景里，判定 GPUDirect RDMA 到底有没有跑起来的唯一铁证并不是某份配置文件，而是 NCCL 在建链阶段吐出的运行日志。

**NCCL 不读「开启 GDR」开关，而是扫描 `/sys` 逐通道自行决定。**

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    INIT["NCCL 初始化"] --> READ["扫描 /sys 下 GPU 与网卡<br/>的 PCIe 拓扑树"]
    READ --> DIST["计算每对 GPU-NIC<br/>实际距离标记"]
    DIST --> CMP{"距离是否 ≤<br/>NCCL_NET_GDR_LEVEL ?"}
    CMP -->|"否"| FB["该通道静默退回<br/>主机锁页缓冲路径"]
    CMP -->|"是"| TRY["尝试将显存地址<br/>注册为 RDMA MR"]
    TRY --> LOG1["初始化打印：<br/>GPU Direct RDMA Enabled"]
    LOG1 --> LOG2["建链行打印：<br/>via NET/IB/0/GDRDMA"]
    FB --> LOG3["建链行仅显示<br/>普通 NET/IB 标识"]

    classDef step fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef dec fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class INIT,READ,DIST,TRY step
    class CMP dec
    class LOG1,LOG2 ok
    class FB,LOG3 bad
```

图 4 NCCL 读取 `/sys` 拓扑并逐通道决策启用 GPUDirect RDMA 的流程

从上图中不难看出两件非常关键的事。第一，同一条训练环上的不同通道完全可能一个走了 GDR、另一个悄悄退回了主机内存，所以 GDR 不是「要么全开要么全关」的一刀切；第二，运维手里真正可控的不是命令 NCCL 硬上 GDR，而是把物理距离修近、把阈值配合理。

当你在启动任务时打开 `NCCL_DEBUG=INFO`（并可按需配合 `NCCL_DEBUG_SUBSYS=INIT,NET` 聚焦初始化与网络子系统信息，避免大规模多机任务里被其他模块的调试日志淹没），日志里真正要抓的是下面这两处铁证（示例格式示意）：

```text
# 第一处铁证：初始化阶段核对实际拓扑距离 N 与阈值 M（若不满足会打印 Disabled 及数值原因）
NCCL INFO GPU Direct RDMA Enabled for GPU 0000:1a:00.0 / HCA mlx5_0 (distance 1 <= 2), read 1

# 异常对照：一旦看到 Disabled，括号里的两个数字会直接告诉你差在哪一档
NCCL INFO GPU Direct RDMA Disabled for GPU 0000:8a:00.0 / HCA mlx5_0 (distance 5 > 2)

# 第二处铁证：逐通道建链行里是否出现 GDRDMA 标记
NCCL INFO Ring 00 : 0[0] -> 1[0] [send] via NET/IB/0/GDRDMA
```

这里千万不能偷懒只查第一行。初始化那一行打印了 `Enabled`，只能说明某个 GPU-HCA 对满足距离阈值并成功探测了能力；只有当你逐条扫过所有跨节点通道的建链行，确认它们后面都稳稳挂着 `GDRDMA` 这六个字母时，才能放心宣布这条快路径全部生效——否则如果有某一张卡因为槽位偏差落在了错误的网卡上，只在通道行里才会露馅。

为了让 NCCL 选对网卡、用对阈值、不连错 RoCE 地址，下面四个环境变量必须设得明明白白：

```bash
# 1. 仅在距离 ≤ 指定级别时启用 GDR（旧版本变量名为 NCCL_IB_GDR_LEVEL）
# 可选 LOC / PIX / PXB / PHB / SYS；强设 SYS 只会让跨 NUMA 强走绕行，收益可能为负
export NCCL_NET_GDR_LEVEL=PXB

# 2. 指定允许使用的 HCA 与端口；必须加 "=" 前缀做精确匹配
# 若漏写 "="，写 mlx5_1 会把 mlx5_10 到 mlx5_19 全部误选进来（文档上限 32 个 HCA）
export NCCL_IB_HCA="=mlx5_0:1,=mlx5_1:1"

# 3. RoCEv2 环境先用 show_gids 确认 IPv4 映射的 v2 表项索引，避免猜错编号
export NCCL_IB_GID_INDEX=3

# 4. 引导建链用的控制面 IP 接口同样采用前缀匹配，精确指定或用 ^ 排除干扰接口
export NCCL_SOCKET_IFNAME="=eth0"
```

这四个变量里，最难凭空写对的是 `NCCL_IB_GID_INDEX`。不同网卡型号、固件和地址族混布时，同一块卡的 GID 表布局完全不一样，盲填 `0` 或 `3` 极容易连上 RoCE v1 或者 IPv6 链路本地地址，正确做法是先跑一遍 `show_gids` 看清真实表格：

```text
# 示例输出：先找到对应目标 IPv4（::ffff:x.x.x.x）且 VER 为 v2 的那一行 INDEX
DEV     PORT    INDEX   GID                                     IPv4            VER
---     ----    -----   ---                                     ----            ---
mlx5_0  1       0       fe80:0000:0000:0000:b8ce:f6ff:fe11:2200                 v1
mlx5_0  1       1       fe80:0000:0000:0000:b8ce:f6ff:fe11:2200                 v2
mlx5_0  1       2       0000:0000:0000:0000:0000:ffff:c0a8:640c 192.168.100.12  v1
mlx5_0  1       3       0000:0000:0000:0000:0000:ffff:c0a8:640c 192.168.100.12  v2
```

对照上面的示意输出，`INDEX=3` 才是同时满足 IPv4 映射和 RoCE `v2` 的正确表项；如果集群里不同节点的 GID 布局本身不一致，应该先统一网络初始化配置而不是给每个 Pod 单独打补丁，较新的 NCCL 版本还提供了 `NCCL_IB_ROCE_VERSION_NUM` 来额外锁定 RoCE 版本。关于 GID、MTU、QP 数量等更细粒度的单流参数调优，我会在下一篇文章 [[云原生/RDMA与高性能网络/06 RDMA 性能调优——MTU、GID、QP 与内核参数|RDMA 性能调优]] 中展开细讲。

至于 `NCCL_IB_HCA` 和 `NCCL_SOCKET_IFNAME`，一定要警惕前缀匹配陷阱：写 `mlx5_1` 会把 `mlx5_10` 到 `mlx5_19` 一并吸进去，写 `eth0` 则可能把 `eth0.100` 等子接口顺手带进来。

这两个变量都同时支持 `=` 精确匹配和 `^` 排除匹配（比如 `^mlx5_bond_0` 专门剔除某张管理网卡，或 `^docker` 剔除容器网桥），凡是机器上有两位数网卡或 VLAN 子接口，老老实实加上 `=` 前缀比事后排障省心得多。另外还要留意 `NCCL_NET_GDR_LEVEL` 的取值边界：设成 `LOC` 会彻底关闭 GDR 退回主机缓冲，设成 `PIX` 可能误伤经过两个 PCIe 交换芯片却依然性能不错的 `PXB` 链路，而强行设成 `SYS` 只是让跨 NUMA 的流量名义上走了 GDR、实际上依然在绕行 CPU 间互联，往往收益有限甚至变成负优化。

当你遇到「GDR 似乎没生效」的告警时，顺着下面这四步走，基本十分钟内就能定位到根层：

- 第一步，日志里根本没出现 `GPU Direct RDMA` 那行初始化信息：说明连 RDMA 传输后端都没选上（可能静默退到了 TCP Socket），直接去查 `NCCL_IB_HCA` 与 `/dev/infiniband` 设备可见性。
- 第二步，出现了 `Disabled`：直接读括号里的实际距离与阈值，是 `SYS` 就查插槽与 NUMA，距离够近却被拦下就查 `NCCL_NET_GDR_LEVEL`。
- 第三步，初始化写了 `Enabled` 但部分跨节点通道行没有 `GDRDMA`：检查是不是个别 rank 绑错了网卡或节点漏加载了 `nvidia-peermem`。
- 第四步，通道行明明全带 `GDRDMA` 可带宽依然上不去：说明问题已经离开 GDR 这一层了，转身去查 PCIe 带宽、MTU、拥塞控制与无损流控计数，这部分排查流程会在 [[云原生/RDMA与高性能网络/07 RDMA 故障定位——丢包、PFC storm 与拥塞诊断|RDMA 故障定位]] 中完整展开。

## 三种「零拷贝」辨析、典型反例与上线核对清单

讲到收尾阶段，还有一个在技术评审和厂商材料里高频出现的混淆必须彻底拆开。架构图上动不动就写着「全链路零拷贝」，可把名字扒开一看，里面往往混杂着 GPUDirect RDMA、GPUDirect Storage 和锁页内存加异步拷贝三种完全不同的东西。

为了让你一眼看清谁真正拿掉了主机内存、谁只是把等待变成了异步，我把三者的数据路径直接并排画在了下面这张图里：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph GDR["1. GPUDirect RDMA（跨越节点边界）"]
        G1["本地 GPU 显存"] -->|"网卡 P2P DMA 读"| G2["本地 RDMA 网卡"]
        G2 -->|"跨节点网络"| G3["对端 RDMA 网卡"]
        G3 -->|"P2P DMA 写"| G4["对端 GPU 显存"]
    end
    subgraph GDS["2. GPUDirect Storage（跨越计算与存储边界）"]
        S1["本地 GPU 显存"] <-->|"存储侧 P2P DMA<br/>绕过页缓存"| S2["NVMe / NVMe-oF 存储前端"]
        S2 <--> S3["存储介质"]
    end
    subgraph PIN["3. 锁页内存 + cudaMemcpyAsync（仅主机内部）"]
        P1["本地 GPU 显存"] -->|"GPU 拷贝引擎 D2H"| P2["主机锁页缓冲<br/>（仍然经过主存）"]
        P2 -->|"网卡 DMA 读"| P3["本地网卡"]
    end

    classDef true0 fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef fake0 fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class G1,G2,G3,G4,S1,S2,S3 true0
    class P1,P2,P3 fake0
```

图 5 GPUDirect RDMA、GPUDirect Storage 与锁页内存异步拷贝的数据路径对照

从上图中不难看出，前两种是同一思想落在不同硬件边界上的孪生兄弟，而第三种则常常被误贴上「零拷贝」的标签：

- GPUDirect RDMA 连接的是显存与 RDMA 网卡，跨越的是节点边界，省掉的是「显存 → 主存 → 网卡」以及对端对称的两段搬运，生效判据是 NCCL 日志里的 `GDRDMA` 标记。
- GPUDirect Storage（GDS）连接的是显存与存储设备（本地 NVMe 或 NVMe over Fabric，后者依赖 OFED 栈），跨越的是计算与存储的边界。它依靠 `nvidia-fs` 内核模块和 `cuFile` 接口绕过操作系统页缓存与主存拷贝缓冲，部署时可用随附的 `gdscheck.py -p` 检查平台状态，输出会逐项列出驱动配置、NVMe 与 NVMe-oF 支持情况以及若干 P2P 相关属性。需要注意的是，GDS 和 GDR 共享同一套「静默降级」设计哲学——路径不支持直通时它会自动切回经主存拷贝的兼容模式，功能照旧、吞吐大跌。
- 锁页内存加异步拷贝（`cudaHostAlloc` + `cudaMemcpyAsync`）连接的依然是显存与主机内存。它真正优化的只是「CPU 不用傻等拷贝结束」，拷贝本身仍然由 GPU 拷贝引擎老老实实搬进主机内存，再由网卡老老实实从主机内存读走，两次 DMA 一次都没少。

**锁页内存加异步拷贝只省 CPU 等待，不省任何一次 DMA。**

换句话说，判断一项方案是不是真正的跨节点零拷贝，永远不要看代码里调了哪个异步 API、也不要只看 CPU 占用率高不高，只要数据路径中间还躺着一块主机缓冲区，跨节点那一跳就一次都没有省掉。

顺带再明确一遍排障时的判断顺序，这样能让你避免在错误的层级上消耗一整天：先看这段通信到底跨不跨节点，跨节点才谈得上 GDR；再看节点内 PCIe 拓扑与 ACS/IOMMU 允不允许，不允许就先修物理槽位和平台参数；接着看容器里怎么把设备暴露给 Pod，选定 Host Network、VF 直通或共享设备；最后才轮到调整 NCCL 环境变量与通信参数。

**把排障顺序倒过来，就会变成「参数调一整天，问题却在插槽上」。**

顺带一提，资料里偶尔还会冒出第四个相似名字叫 GDRCopy。它解决的是让主机 CPU 直接通过 PCIe BAR 映射和写合并去读写一小块 GPU 显存（用来做低延迟的小消息同步、元信息交换或门铃通知），通常和 GDR 搭配着压低小消息时延，但它并不是用来替代 GDR 搬运大块张量的。

在真实生产环境里，哪怕把原理全背下来，下面这三个典型反例依然高频重演。

第一个反例是「镜像里装了包，就以为 GDR 已经生效了」。包管理器只是把 `nvidia-peermem.ko` 拷贝到了磁盘上，并不负责开机自动 `modprobe`；更糟的是老镜像里残留着社区版 `nv_peer_mem`，两个模块互斥导致后加载的那个默默失败，`lsmod` 里却还躺着一个名字很像的模块骗过了肉眼巡检。

第二个反例是「集群换了新批次主板，配置一行没改直接上线」。新主板换用了另一款默认开启 ACS 的 PCIe 交换芯片，结果 NCCL 初始化行从 `Enabled` 静默滑成了 `Disabled`，因为程序完全没有报错，直到周报对比上一代机型吞吐不升反降才被人揪出来。

第三个反例是「`numVfs` 拍脑袋乱算，导致 Pod 起不来或 PF 异常」。要么填成 `8` 结果节点上调度了第 9 个需要 VF 的 Pod 永久卡在 `Pending`；要么填得超过网卡固件上限，导致策略只成功创建了部分 VF；还有些驱动开启 VF 时需要宿主机本身转换 PF 模式，可用 VF 数并非简单的减法，务必按集群并发需求倒推并留出滚动升级余量。

同时也要牢记 GDR 和 SR-IOV 各自的适用边界。单机内通信走 NVLink 或 PCIe P2P，跟网卡压根无关；通信占比极小的纯推理服务也感受不到 GDR 的差异；跨 NUMA 的布线机器即使强开阈值，路径还是绕行 CPU 互联，应当先改插槽或重做绑卡；而在不需要强隔离的独占式整机训练里，硬上 SR-IOV 只会凭空引入设备插件策略复杂度与 VF 泄漏风险。

最后，我把每次新节点交付或内核/驱动升级后都应该跑一遍的验收动作，浓缩成十条可直接执行的核对清单：

1. 执行 `lsmod` 确认 `nvidia-peermem` 已加载（或明确走 `DMA-BUF` 路径），且无互斥的旧版 `nv_peer_mem` 残留。
2. 执行 `nvidia-smi topo -mp` 确认目标 GPU 与网卡的交叉标记为 `PIX` 或 `PXB`（最多接受 `PHB`），杜绝出现 `SYS`。
3. 执行 `sudo lspci -vvv | grep -A2 -i ACSCtl` 确认相关交换桥未呈 `SrcValid+`，或已按 BIOS/上游内核参数妥善处理。
4. 检查 `dmesg` 与 `/proc/cmdline`，确认裸金属节点 IOMMU 不处于 `Translated` 模式，且未使用未进上游主线的 `pcie_acs_override` 作为跨内核依赖。
5. 核对训练框架或 RDMA 应用注册的是显存设备地址（`cudaMalloc` / `cuMemGetAddressRange`），确认没有误用 `cudaHostRegister` 或残留 bounce buffer。
6. 打开 `NCCL_DEBUG=INFO`，确认初始化行打印 `Enabled`，且每条跨节点通道行都带有 `GDRDMA` 标记。
7. 检查 `NCCL_IB_HCA` 与 `NCCL_SOCKET_IFNAME` 均使用 `=` 精确匹配写法，排除两位数网卡编号和子接口误伤。
8. 核对 Kubernetes Pod YAML 里的扩展资源名与节点上报名称逐字一致，确认 `IPC_LOCK` 已授权、`/dev/infiniband` 挂载范围合理。
9. 按峰值并发与滚动升级余量核算 `numVfs` 或 `rdmaHcaMax`，并用 `k8s.v1.cni.cncf.io/network-status` 核对真实注入的 VF 地址。
10. 变更后用 `ib_write_bw`、`ib_send_lat` 和 `nccl-tests` 跑一遍带宽与时延基线，与变更前对比，绝不能只看训练任务「能跑通」。

## 总结

在今天这篇文章中，我为你详细讲解了 GPUDirect RDMA 如何补齐「显存到网卡」这最后一段零拷贝拼图，以及 SR-IOV、Multus 和三条容器网络路径如何在 Kubernetes 里把这份硬件能力安全地交付给训练 Pod。

回顾整条脉络，GDR 真正让人头疼的地方并不在于步骤繁琐，而在于它的「静默退化」天性：只要 PCIe 拓扑距离、`nvidia-peermem` 或 `DMA-BUF`、设备地址注册、版本兼容、ACS 和 IOMMU 这六个条件里缺了任何一条，系统都不会报错，只会悄悄退回多搬两趟的主机缓冲区老路。把 ACS 与未进上游主线的 `pcie_acs_override` 补丁边界认清楚，并用 `topo -mp`、`ACSCtl`、NCCL 初始化行和通道 `GDRDMA` 标记搭出完整的验证证据链，比背下十几个参数名管用得多。

到了容器化这一层，Host Network、SR-IOV VF 直通和 Macvlan 加共享 RDMA 设备分别在隔离、刚性容量与可维护性之间做了不同取舍，没有一条能在三个维度上同时最优。至于 GPUDirect Storage 和锁页内存异步拷贝，把它们各自跨越的硬件边界与「省等待还是省 DMA」分清楚，就能避开绝大多数「伪零拷贝」误判；具体到某一代机型该选哪条容器路径、是否需要关闭 ACS，仍然要结合集群的租户隔离要求、故障容忍度、硬件规格与运维能力一起权衡，绝不能把某一次单点调优的经验当成放之四海而皆准的通例。而在把数据面路径理顺之后，下一篇文章 [[云原生/RDMA与高性能网络/06 RDMA 性能调优——MTU、GID、QP 与内核参数|RDMA 性能调优]] 里，我将继续带你钻进单个链路的协议参数世界，解决「链路通了、GDR 也开了，但带宽还是跑不满标称线速」时的 MTU、GID、QP 与内核调优顺序。

## 参考资料

1. NVIDIA GPUDirect RDMA Documentation (`nvidia-peermem` 与内核前提): https://docs.nvidia.com/cuda/archive/13.0.0/gpudirect-rdma/index.html
2. NVIDIA Data Center Driver Installation Guide: https://docs.nvidia.com/datacenter/tesla/driver-installation-guide/
3. NVIDIA Driver README, *GPUDirect RDMA Peer Memory Client* (与 `nv_peer_mem` 的互斥关系): https://http.download.nvidia.com/XFree86/Linux-aarch64/515.57/README/nvidia-peermem.html
4. NVIDIA NCCL User Guide, *Environment Variables* (`NCCL_NET_GDR_LEVEL`、`NCCL_IB_HCA`、`NCCL_IB_GID_INDEX`、`NCCL_SOCKET_IFNAME`): https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html
5. NVIDIA NCCL User Guide, *GPU Troubleshooting* (IOMMU 与 PCIe ACS): https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/gpu_troubleshooting.html
6. NVIDIA NCCL User Guide, *Logging*: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/logging.html
7. NVIDIA Network Operator Deployment Guide for Kubernetes: https://docs.nvidia.com/networking/display/kubernetes25100/deployment-guide-kubernetes.html
8. K8s Network Plumbing WG, *SR-IOV Network Operator*: https://github.com/k8snetworkplumbingwg/sriov-network-operator
9. K8s Network Plumbing WG, *Multus CNI Quickstart*: https://github.com/k8snetworkplumbingwg/multus-cni/blob/master/docs/quickstart.md
10. Linux Kernel Documentation, *The kernel's command-line parameters* (`pci=disable_acs_redir=`、`pci=config_acs=`): https://docs.kernel.org/admin-guide/kernel-parameters.html
11. `rdma-system(8)` Manual Page (`shared` 与 `exclusive` netns 模式及 `EBUSY` 约束): https://manpages.debian.org/bookworm-backports/iproute2/rdma-system.8.en.html
12. NVIDIA GPUDirect Storage Troubleshooting Guide (`nvidia-fs`、`cuFile`、`gdscheck.py -p`): https://docs.nvidia.com/gpudirect-storage/troubleshooting-guide/displaying-gds-nvidia-fs-driver-statistics.html
