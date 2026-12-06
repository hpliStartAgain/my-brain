---
title: "GPUDirect RDMA 与 SR-IOV——数据面零拷贝"
date: 2026-12-01
tags: [RDMA, GPU, Kubernetes, 性能优化, 网络]
keywords: [GPUDirect RDMA, nvidia-peermem, DMA-BUF, SR-IOV, PF, VF, ACS, IOMMU, Multus, SR-IOV Network Device Plugin, RDMA Shared Device Plugin, Macvlan, Host Network, NCCL_NET_GDR_LEVEL, GPUDirect Storage, cuFile, GDRCopy, bounce buffer, iommu=pt]
aliases: []
---

# 05 GPUDirect RDMA 与 SR-IOV——数据面零拷贝

**摘要：**

RDMA 把内核旁路与 CPU 卸载做到了极致，但它注册的是主机内存，训练框架手里的张量却躺在显存里。于是每一次跨节点集合通信之前，数据都要先从显存被搬进一块锁页（pinned）的主机缓冲区，再由网卡把那块缓冲区读走；接收侧则反过来再搬一次。这一来一回不在任何一张架构图上，却实打实占掉了 PCIe 上的带宽与一条固定的时延。GPUDirect RDMA 做的事只有一件：让网卡绕过主机内存，直接对显存发起 DMA。本文先给出这条「最后一跳」的完整路径对照与量化口径，再把它的六个成立前提逐条摊开，每条配上不满足时的症状与检查命令，其中 PCIe ACS 与 IOMMU 那一条最隐蔽，也最容易让整条快路径静默退化。接着谈容器：SR-IOV 的 PF 与 VF 是怎么切的、VF 在 Kubernetes 里怎么被上报和调度、Multus 怎么把第二块网卡塞进 Pod，以及 Host Network、VF 直通、Macvlan 加共享 RDMA 设备这三条路径各自换来什么、付出什么。随后回到 NCCL，说明它如何从 `/sys` 读出拓扑并逐通道决定用不用 GDR，日志里该找哪几行。最后用一张表拆开三个常被混为一谈的「零拷贝」：GPUDirect RDMA 省的是跨节点的那一跳，GPUDirect Storage 省的是跨存储的那一跳，而锁页内存加异步拷贝只省掉 CPU 的参与，显存与主存之间的搬运一次都没少。

---

## 第 1 章 被留在原地的那一跳

RDMA 从诞生的第一天起就带着一句口号：零拷贝。这句话在主机内存的语境里是准确的——应用把一段虚拟地址注册成内存区域（Memory Region，MR），网卡拿到翻译好的物理地址，收发时直接读写这块内存，数据一次都不经过内核的 socket 缓冲区，也不经过 CPU 的搬运指令。但到了 GPU 训练的场景里，这句话会露出缝隙：训练框架手里真正要发的东西在显存里，而 `ibv_reg_mr` 接受的地址是主机地址。

> [!info] 本篇在专栏里的位置
> 本篇只回答两个问题：显存到网卡这一跳怎么省掉，以及容器里怎么把这套能力交给 Pod。为什么大规模训练必须从 TCP 换到 RDMA、三层收益的量化口径见 [[01 从 TCP 到 RDMA——大规模训练为什么必须换网络]]；IB 与 RoCE 两套栈的层次对照见 [[02 InfiniBand 与 RoCEv2——两套生态的技术分野]]；RoCE 为什么必须无损、PFC 与 ECN 怎么联动见 [[03 RoCEv2 无损网络——PFC、ECN 与 DCQCN]]。本列第 06 篇讲带宽跑不满时按什么顺序调参，见 [[06 RDMA 性能调优——MTU、GID、QP 与内核参数]]，MTU、QP 与门控队列这些内容本篇不展开；PCIe 各级带宽的算术与 NUMA 亲和见 [[02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账]]；一张卡如何被切成多份、设备插件的一般机制见 [[04 GPU 调度——Device Plugin、MIG 与共享方案]]。通用零拷贝手段（`sendfile`、`splice`）的边界见 [[05 零拷贝技术全景——sendfile、splice 与 DMA gather]]，容器内报文路径见 [[09 容器网络原理——veth、bridge、iptables 与 eBPF]] 与 [[02 CNI体系详解——插件规范、调用链与主流实现对比]]。

### 1.1 三种零拷贝省的不是同一件东西

要谈「零拷贝」，先得把三个不同的对象分开。第一种是**内核旁路**，省的是数据穿过内核协议栈的那一段：从应用缓冲区到 socket 发送队列、再到 sk_buff、再到驱动环，这条路每一层都可能有一次拷贝与一次上下文切换，RDMA 把它整段砍掉。第二种是内存注册带来的免拷贝，省的是「发送前还得把数据复制到驱动自己的缓冲区」这一步，做法是让网卡直接持有应用缓冲区的物理地址。第三种是设备直访，也就是让发起 DMA 的那台设备与持有数据的那台设备之间直接通信，中间不经过 CPU 与主存。

前两种属于 RDMA 自身兑现的承诺，第三种才是本篇的主角。之所以要区分，是因为现实中大量关于「已经零拷贝了为什么还慢」的争论，都源于把三者当成了同一个承诺：RDMA 兑现的是前两个，第三个需要额外的硬件与软件条件才成立，条件不成立时它不会报错，只会悄悄退回一条更慢的路。

### 1.2 注册内存覆盖的是主机地址空间

把一块显存交给 RDMA 网卡，难点不在于「能不能读」，而在于「凭什么读」。网卡发起 DMA 时使用的是总线地址，这个地址要经过 IOMMU 翻译成物理地址；而对端设备的显存并不在主机的物理地址空间里，它挂在 PCIe 总线上，属于另一个设备的 BAR 空间。两块设备要通过 PCIe 直接互访，需要三个条件同时成立：PCIe 交换结构允许 peer-to-peer 事务（不被 ACS 挡住）、IOMMU 不做地址重定向、以及双方驱动在内核里建立一套**对端内存**的登记关系。

前两个条件属于平台与固件，第三个属于驱动。NVIDIA 驱动里的做法是提供一个名为 `nvidia-peermem` 的内核模块，把 GPU 注册进 InfiniBand 子系统，让 `ibv_reg_mr` 拿到显存地址时知道该怎么处理。模块的说明写得很直白：它让基于 Mellanox InfiniBand HCA 的网卡直接对 GPU 显存做点对点读写，从而不必把数据拷到主机内存；网卡侧的支持范围是 ConnectX-3 VPI 及更新的型号，IB 与 RoCE 两种链路都适用。这套机制依赖内核提供 RDMA peer memory 的支持，或者通过 MLNX_OFED 这类厂商栈补齐。

### 1.3 一道除法决定这一跳值多少钱

在展开路径之前，先把「省掉这一跳能省多少」的算术框架立起来，否则后面所有收益讨论都会变成感觉。假设 PCIe Gen5 x16 的单向有效带宽落在 50 GB/s 这个量级，而一块 400 Gb/s 的网卡单向线速大约是 50 GB/s，两者恰好同量级。这意味着当消息足够大、网卡跑满线速时，PCIe 侧任何一次多余的整体搬运都会让端到端时间翻倍：数据要在 GPU 与主机内存之间走一趟，再让网卡把主机内存读走，两趟加起来正好是网卡传输本身所需时间的两倍左右。

> [!note] 数字口径
> 本文出现的带宽、时延与比例，除标注为「示例推算」的算例外，均只给出量级关系（同一数量级内成立），不作为验收指标。具体型号的 PCIe 通道数与网卡规格以对应厂商文档为准；实测必须以现场 `ib_write_bw`、`ib_send_lat`、`nvbandwidth` 的结果为准。凡涉及驱动版本、内核版本、组件默认值的表述，凡笔者未能核实的，一律写「以对应版本文档为准」。

这道除法还有一个推论：当网卡带宽远低于 PCIe 带宽时（譬如 100 Gb/s 网卡配 Gen5 平台），多走一趟 PCIe 只是让本来就空闲的链路多忙一点，收益主要体现在时延上而不是吞吐上；当网卡带宽逼近 PCIe 上限时（400 Gb/s 乃至更高配 PCIe Gen5/Gen6），多走一趟就是实打实的吞吐损失。这也是为什么同一套 GPUDirect RDMA 配置，在上一代集群里感觉不明显，换到新一代集群后突然成了必选项。

## 第 2 章 最后一跳：两条完整路径的对照

把两条路径完整地摊开，比任何定义都更能说明 GPUDirect RDMA 到底做了什么。笔者刻意把每一步的「搬运者」标出来，因为收益与代价都藏在搬运者是谁这件事上。

### 2.1 不使用 GPUDirect RDMA 的路径

不使用这项技术时，一次跨节点发送要走六步。第一步，训练框架在某块显存里准备好待发的梯度或激活值，调用集合通信库的发送接口。第二步，库把数据从显存拷进一块预先分配并注册好的主机缓冲区——这块缓冲区必须是锁页内存，否则网卡无法对它发起 DMA；D2H（device to host）这段搬运由 GPU 的拷贝引擎执行，CPU 只负责发起与同步。第三步，网卡对这块主机缓冲区发起 DMA 读，把数据搬进网卡内部的发送队列，随后封装成报文送上链路。第四步，对端网卡收包，对端路径上的第二步与第三步在这里镜像出现：先 DMA 写进对端的锁页缓冲区，再由对端 GPU 的拷贝引擎做一次 H2D（host to device）搬进显存。

接收侧那一次拷贝常被忽略。讨论 GDR 收益时，人们习惯只数发送侧省了几次搬运，实际上一对收发都要各自省一次，端到端的 PCIe 流量是一来一回两个方向各两次。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
  subgraph NOGDR["不使用 GPUDirect RDMA"]
    A1["框架在显存中准备待发数据"] --> A2["GPU 拷贝引擎<br/>D2H 搬进锁页缓冲"]
    A2 --> A3["网卡 DMA 读主机锁页缓冲"]
    A3 --> A4["封装报文送入链路"]
    A4 --> A5["对端网卡 DMA 写主机锁页缓冲"]
    A5 --> A6["对端 GPU 拷贝引擎<br/>H2D 搬进显存"]
  end
  subgraph GDR["使用 GPUDirect RDMA"]
    B1["框架在显存中准备待发数据"] --> B2["网卡直接对显存发起 P2P DMA 读"]
    B2 --> B3["封装报文送入链路"]
    B3 --> B4["对端网卡直接 P2P DMA 写显存"]
  end
```

### 2.2 使用 GPUDirect RDMA 的路径

使用 GDR 之后，同样的发送只剩三步：框架准备好数据，网卡对显存发起点对点 DMA 读，报文送上线；接收侧网卡把数据直接写进对端显存。中间那两次「搬进搬出主机缓冲区」与对应的两次额外 PCIe 穿越一并消失。

需要强调的是，消失的并不是「注册」这件事。显存必须先被注册成 MR，注册会触发一次性的地址与页表建立，并且把显存钉住（pin）不让它被换出；这一步在第一次通信时开销明显，之后复用。很多人把**一次性注册**与「每条消息的拷贝」混作一谈，于是得出「GDR 也要注册所以没省什么」的错误结论——注册是每条连接付一次的成本，拷贝是每条消息付一次的成本，量级完全不同。

| 阶段 | 不用 GPUDirect RDMA | 用 GPUDirect RDMA | 谁在搬 |
| :--- | :--- | :--- | :--- |
| 准备 | 显存内就位 | 显存内就位 | 计算内核 |
| 送出发起 | 显存到锁页缓冲，D2H | 无 | GPU 拷贝引擎（GDR 下不需要） |
| 网卡取数 | 网卡 DMA 读主机缓冲 | 网卡 P2P DMA 读显存 | 网卡 |
| 线上传输 | 报文经链路 | 报文经链路 | 网卡与交换网络 |
| 接收落盘 | 网卡 DMA 写主机缓冲 | 网卡 P2P DMA 写显存 | 网卡 |
| 接收交付 | 主机缓冲到显存，H2D | 无 | GPU 拷贝引擎（GDR 下不需要） |
| 主机侧内存占用 | 每条通道一块锁页缓冲区 | 无需 bounce buffer | 主机 |

### 2.3 到底省掉了哪几条

把这张表压成三条清单，就是本篇要交付的第一件东西。

第一，省掉一次显存到主机内存的拷贝，以及接收侧对称的一次主机内存到显存的拷贝。这两次拷贝在旧路径上由 GPU 拷贝引擎执行，占用显存带宽与 PCIe 带宽，而且与真正的网络传输是串行关系——必须拷完才能发。

第二，省掉一次主机内存到网卡的 DMA，以及接收侧对称的一次网卡到主机内存的 DMA。注意这一次不是「少搬了一遍数据」那么简单，它把整条路径上对主机内存的依赖也去掉了：没有 bounce buffer，就没有锁页内存的容量规划问题，也就没有大量通道各占一块缓冲区导致的内存压力。

第三，省掉与上述搬运绑定的 CPU 参与。旧路径上每个网络通道都有一个代理线程负责「发起拷贝、等待拷贝完成、发起发送、回收完成事件」，这些动作本身不搬数据，但它们把线程钉在 CPU 上，并且引入了一次额外的同步点。需要如实说明的是，GDR 并不会让代理线程彻底消失——网络进度仍然要有人推进——省掉的是拷贝相关的发起与等待，不是全部 CPU 开销。

反过来，有几件事 GDR 一件都没省：显存仍需注册、仍要被 IOMMU 映射、网卡仍受链路带宽约束、跨 NUMA 的拓扑惩罚依然存在。把这几条记住，后面排查「为什么开了 GDR 还是慢」时就不会往错误的方向使劲。

### 2.4 示例推算：时延与 CPU 占用

下面这组数字全部是示例推算，假设 PCIe Gen5 x16 单向有效带宽 50 GB/s、网卡线速 400 Gb/s（单向同样按 50 GB/s 计）、忽略协议开销与流水重叠，目的是把量级关系摆出来，不代表任何具体机型。

对一个 256 MB 的消息，单次 PCIe 搬运耗时约 5 毫秒。旧路径上发送侧要搬两趟（D2H 一趟、网卡读一趟），约 10 毫秒；GDR 路径只搬一趟，约 5 毫秒。差值就是这一跳的价格，而且它随消息大小线性增长：1 GB 的消息上，差值约 20 毫秒。对高频的集合通信来说，这个差值会按通信轮次累加。

对小消息，算术的重心从带宽转到固定开销。一次 8 KB 的消息在 50 GB/s 的链路上只需要 0.16 微秒，而一次拷贝的发起、一次同步、一次完成事件的处理合起来在**数十微秒量级**；旧路径等于给每条消息额外挂上两次这样的固定成本。这就是为什么在大量小消息的推理场景或细粒度并行的训练场景里，GDR 的收益比例反而比大消息更夸张——它省掉的绝对值不大，但被省掉的那部分在总时间里占比很高。

CPU 侧的口径要保守些。旧路径上每个通道的代理线程在拷贝与发送之间空转等待，一条通道占住一个核的量级并不罕见；改用 GDR 后线程依旧存在，但不再需要在两个 GPU 流之间做同步，空转时间显著下降。所以正确的说法是「CPU 占用下降一个可观的比例」，而不是「CPU 占用归零」。任何声称 GDR 能让主机 CPU 完全不参与网络的人，都没有仔细看过代理线程在做什么。

## 第 3 章 六个前提：每条都有它的失效症状

GDR 最让人难受的地方不是配置复杂，而是它失效时**不报错**。前提缺一条，路径就退回第 2 章开头那条六步老路，程序照跑、结果照对，只有带宽悄悄掉一半。所以这一章的组织方式不是「怎么开」，而是「缺了哪一条会看到什么」，并按可检查的顺序排。

### 3.1 六项前提一览

| 编号 | 前提 | 原理 | 不满足时的症状 | 检查入口 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 网卡与 GPU 在同一 PCIe 交换结构下，最好同一 Root Complex，最差同一 NUMA | P2P 事务在交换结构内转发，跨 NUMA 要走 CPU 间互联 | 日志里没有 GDRDMA，带宽掉到 PCIe 单跳水平以下 | `nvidia-smi topo -m` 看 NIC 行与 GPU 列 |
| 2 | `nvidia-peermem` 已加载，或内核与驱动支持 DMA-BUF 路径 | 把 GPU 注册进 IB 子系统，让 MR 能指向显存 | `ibv_reg_mr` 对显存地址失败，或库静默回退到主机缓冲 | `lsmod` 查模块，`dmesg` 查加载失败原因 |
| 3 | 显存以设备地址注册成 MR，而不是拿主机缓冲凑数 | 网卡 DMA 目标是显存物理页 | 数据能跑通但走的是 bounce buffer，CPU 占用高 | 代码路径与库日志，`cudaHostRegister` 无法注册显存 |
| 4 | 驱动、CUDA、OFED 与内核版本组合满足要求 | peer memory 接口在内核与驱动之间是版本敏感的 | 模块加载报符号缺失，或注册成功但 DMA 报错 | 驱动 README 的兼容矩阵，模块 `modinfo` |
| 5 | `nvidia-smi topo -m` 中 GPU 与网卡标记为 PIX、PXB、PHB、NODE 而非 SYS | SYS 表示要跨 NUMA 互联，P2P 事务要绕行 | 同上第 1 条，但根因在插槽与主板布线 | `nvidia-smi topo -mp` 看网卡与 GPU 的矩阵 |
| 6 | PCIe ACS 未阻断 P2P，IOMMU 未做地址重定向 | ACS 强制把点对点事务重定向到上游，IOMMU 翻译模式同理 | 通信能跑，但时延与带宽同时劣化，甚至偶发挂起 | `lspci -vvv` 查 ACSCtl，`/proc/cmdline` 与 `dmesg` 查 IOMMU |

第 3 条值得多说一句。常见误解是「用 `cudaHostRegister` 把显存注册一下就行」，但那个 API 面向的是主机内存，作用是让已有的一块主机内存被钉住并可被设备访问；对显存地址调用它不会得到想要的效果。要让 MR 指向显存，必须用 `cudaMalloc` 一类接口拿到的设备指针直接注册；如果手里只有某个分配内部的指针，需要先用 `cuMemGetAddressRange` 之类的手段取回该分配的首地址与长度，再以整段注册，否则注册的地址范围与实际 DMA 的范围不一致，轻则失败，重则踩到相邻分配。

这六项按上面表的顺序检查的效率最高，因为它们的排查成本是递增的：前两项看软件栈，一条命令就能确认；中间两项看拓扑，要读懂矩阵；最后两项要动固件与内核参数，一旦改了要重启，还牵动整台机器的其他租户。把顺序反过来，就成了「先重启三次再去看模块在不在」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  S["症状：跨节点通信慢，日志里没有 GDRDMA"] --> Q1{"模块或 DMA-BUF 路径是否就绪"}
  Q1 -->|"否"| R1["先修软件栈：加载模块或改用 DMA-BUF"]
  Q1 -->|"是"| Q2{"拓扑矩阵里网卡与 GPU 的标记"}
  Q2 -->|"SYS"| R2["跨 NUMA，改插槽位置或调整网卡与卡的对应"]
  Q2 -->|"PIX 或 PXB 或 PHB 或 NODE"| Q3{"桥上 ACS 是否开启"}
  Q3 -->|"是"| R3["固件里关 IO 虚拟化，或按桥清 ACS 控制位"]
  Q3 -->|"否"| Q4{"IOMMU 是否处于翻译模式"}
  Q4 -->|"是"| R4["切到直通模式，避免 P2P 被重定向"]
  Q4 -->|"否"| R5["查 MR 注册对象与 GDR 距离阈值"]
```

### 3.2 六条检查命令

```bash
# 1. 模块是否加载：新老两代命名都查一遍
lsmod | grep -E 'nvidia[-_]peermem|nv_peer_mem'

# 2. 拓扑：NIC 行与 GPU 列的交叉格子才是 GDR 的距离
nvidia-smi topo -m
nvidia-smi topo -mp

# 3. GPU 之间的 P2P 能力（p 走 PCIe，n 走 NVLink）
nvidia-smi topo -p2p p

# 4. ACS：出现 SrcValid+ 说明桥上可能开着 ACS
sudo lspci -vvv | grep -A2 -i ACSCtl

# 5. IOMMU 模式：Default domain type 为 Translated 时 P2P 会被重定向
cat /proc/cmdline
dmesg | grep -i -E 'iommu|dmar|default domain'

# 6. 模块到底为什么没起来
dmesg | grep -i -E 'peermem|peer_mem'
modinfo nvidia-peermem | head -20
```

这套命令的顺序有讲究：先确认软件栈（模块在不在），再确认拓扑（距离够不够），最后确认平台开关（ACS 与 IOMMU）。倒过来查的人容易在固件上折腾半天，最后发现只是模块没加载。

### 3.3 拓扑标记怎么读

`nvidia-smi topo -m` 输出的矩阵里，每一格描述的是两个设备之间那条 PCIe 路径穿过多少层。理解这几个标记，第 5 条前提才算真正可操作。

| 标记 | 路径含义 | 对 GDR 的意义 |
| :--- | :--- | :--- |
| PIX | 最多经过一个 PCIe 交换芯片 | 最短路径，延迟最低，最理想 |
| PXB | 经过多个 PCIe 交换芯片，但不经过 Host Bridge | 仍然可用，多跳带来少量额外延迟 |
| PHB | 经过 PCIe Host Bridge，即穿过 CPU 的根复合体 | 流量要过 CPU，性能有折损但仍可能启用 GDR |
| NODE | 同一 NUMA 节点内、跨不同 Host Bridge | 与 PHB 相近，视平台而定 |
| SYS | 跨 NUMA 节点，经 CPU 间互联 | 最差路径，通常应避免在生产集群里出现 |
| NV# | 由 NVLink 绑定形成的连接 | 与网卡无关，用于卡间；GDR 场景里只需确认网卡行 |

读这张表的关键动作是**看网卡所在的列**，而不是只看 GPU 与 GPU 之间的格子。很多人把 `nvidia-smi topo -m` 当成「卡间拓扑」工具，只在调张量并行时用；实际上同一张输出里 NIC0、NIC1 这些行的信息，才是判断 GDR 距离是否合格的依据。`-mp` 选项给出的是网卡与 GPU 的专门视图，比在大矩阵里找格子更省事。

还有一个容易踩的坑：一台机器上八张卡与两块网卡都「在同一台机器里」，但这不代表它们在同一交换结构下。8 卡机器常见两种布线，一种是两颗 CPU 各挂四张卡与一块网卡，另一种是全部卡与两块网卡都挂在同一组 PCIe Switch 下；前者的跨组通信会看到 SYS 或 PHB，后者的绝大多数格子是 PIX。这个差别不体现在任何一份「机型规格」里，只体现在 `topo -m` 的输出里，而它直接决定 rail 绑定与网卡选择该怎么写。

### 3.4 ACS 与 IOMMU：最隐蔽的一条

PCIe ACS（Access Control Services）是 PCIe 2.0 引入的一组能力，本意是让上游设备能够控制下游设备之间的点对点转发是否被允许。对虚拟化与多租户来说这是隔离手段，对 GDR 来说它是拦路虎：一旦交换芯片启用了 ACS，GPU 与网卡之间的 P2P 事务会被**强制重定向**到上游，绕行 CPU 根复合体，日志里看不到任何错误，只有性能掉下来。NVIDIA 自己的排障文档把这条写得很清楚：IO 虚拟化（VT-d 或 IOMMU）会干扰 GPU Direct，把所有点对点流量重定向到 CPU 根复合体，导致性能显著下降甚至挂起。

判断与处置有三条路径，优先级从高到低：

| 手段 | 适用场景 | 生效方式 | 是否持久 | 副作用 |
| :--- | :--- | :--- | :--- | :--- |
| 固件里关闭 IO 虚拟化或 ACS | 裸金属、纯训练集群 | 重启生效 | 持久 | 失去 VM 直通与部分隔离能力 |
| 内核参数调整 ACS 与 IOMMU 行为 | 固件不提供开关，或需要细粒度控制 | 启动参数生效 | 持久 | 参数名与语义随内核版本变化 |
| 运行时用 `setpci` 清 ACS 控制位 | 特定交换芯片（如 Broadcom PLX） | 立即生效 | 每次重启都要重做 | 影响同桥下所有设备的隔离 |

判据可以这样定：如果这台机器只跑训练、不开虚拟机，最省事的是在固件里直接关掉 VT-d 或对应的 ACS 开关，一次配置永久生效，运维负担为零。如果需要保留 SR-IOV 或虚机能力（IOMMU 必须开着才能做设备直通），那么只能在 IOMMU 保持开启的前提下让 P2P 走直通路径，这就需要动内核参数。上游内核提供 `pci=disable_acs_redir=` 与较新的 `pci=config_acs=` 两个参数，前者清掉重定向相关的几个标志位，后者允许按设备指定 ACS 标志组合；后者进入上游文档的时间较晚，各发行版回移情况不一，写进生产机之前必须对着自己的内核文档确认。至于在社区里流传很广的 `pcie_acs_override=downstream,multifunction`，它是发行版额外打的补丁（Fedora、Arch 系等常见），上游主线并没有这个参数，补丁作者当年就明确表示不预期它会被合入；把它当成通用手段写进标准镜像，换一个内核就失效。

对 Broadcom PLX 这类交换芯片，官方给的做法是在系统里直接用 `setpci` 清控制位：先 `lspci | grep PLX` 找到桥的 BDF，再对每个桥执行 `setpci -s <BDF> ECAP_ACS+0x6.w=0000`。这条命令的危险之处在于它不区分设备，脚本里顺手写成遍历所有 BDF 的形式，就把整台机器的 ACS 全清了，同桥下不同租户的 DMA 隔离随之消失。在共享集群上这么干之前，先想清楚隔离是不是一项可以放弃的东西。

IOMMU 侧还有一个独立的问题：即使在裸金属上，把 IOMMU 置于翻译（Translated）模式也会让 P2P 事务经过页表翻译，代价与 ACS 重定向类似。检查方式是看 `dmesg` 里有没有 `Default domain type: Translated` 这样的行。常见的处置是把 IOMMU 切到直通模式（`iommu=pt` 一类参数），既保留 IOMMU 的存在（某些平台与 SR-IOV 需要），又不做翻译。而在虚拟机里，结论正好相反：NVIDIA 文档明确写了虚拟机需要 ACS 才能正常工作，关闭 ACS 不是选项，虚拟化场景下提升性能要靠网卡侧开启 ATS（Address Translation Services）。

### 3.5 `nvidia-peermem` 与 DMA-BUF 是两条路

第 2 条前提在实践中已经分叉成两条技术路线，混着用会互相打架。

| 维度 | `nvidia-peermem` | DMA-BUF |
| :--- | :--- | :--- |
| 机制 | 把 GPU 注册进 IB 子系统，MR 可指向显存 | 内核标准的跨设备缓冲区共享，NCCL 自动探测启用 |
| 依赖 | 内核的 RDMA peer memory 支持或 MLNX_OFED，NVIDIA 专有驱动 | 较新的内核加开源 GPU 驱动，版本要求以对应文档为准 |
| 加载 | 每次开机 `modprobe nvidia-peermem`，不自带持久化 | 无需额外模块 |
| 与旧模块的关系 | 与社区版 `nv_peer_mem` 互斥，同一时间只能加载一个 | 不涉及 |
| 典型故障 | 模块没加载、被旧模块顶掉、开机没自动加载 | 内核或驱动版本不满足，探测不到 |

关于互斥这一条，官方文档特意提醒：如果机器上装过社区版的 `nv_peer_mem`，要使用 `nvidia-peermem` 就必须先停掉前者的服务并确认模块已卸载，两者**互斥**，只能二选一，否则后加载的那个会失败。这类残留多半来自历史镜像——老集群的镜像里装了 GPU Direct 相关的包，新集群换了驱动栈却没清理，问题就表现为「按文档装完了但 `lsmod` 里没有」。

至于「装了模块就自动生效」这个想法，NVIDIA 的 NCCL 排障文档给了反例：模块随 CUDA 驱动一起提供，但必须在每个节点启动时手动 `modprobe`，或者由系统把它做成开机加载。这句话点出了一个重要的运维事实：模块的安装与模块的加载是两件事，而 GDR 要的是后者。

## 第 4 章 SR-IOV：一张网卡怎么被切成多份

前面三章讨论的是单机内的路径问题，接下来要解决的是「多租户」带来的新约束：一块物理网卡怎么同时服务多个 Pod，而且每个 Pod 都要能直接做 RDMA。

### 4.1 PF 与 VF 的机制

SR-IOV（Single Root I/O Virtualization）把一个物理功能（Physical Function，PF）虚拟成若干个虚拟功能（Virtual Function，VF）。PF 是完整功能的设备，掌管配置、邮箱与管理；VF 是轻量级的 PCI 功能，有自己的配置空间与 BAR，有自己的收发队列，但没有独立的管理能力，配置要走 PF 提供的邮箱通道。对上层来说，每个 VF 都是一个可以独立绑定驱动的 PCI 设备——绑到 `mlx5_core` 就是一个能收发报文的网口，绑到 `vfio-pci` 就是一块可以整块塞进虚拟机或容器的设备。

这个设计的好处是数据面完全绕开软件交换机：报文从 VF 的队列直接进出硬件，不需要 veth 对、不需要 bridge、不需要 iptables。代价是资源的刚性：VF 数量在创建时就固定，一个 VF 被占用后不能被「部分」共享，容器退出前它也回不来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  subgraph HOSTNODE["宿主机网络命名空间"]
    PFD["PF 物理功能<br/>管理面与邮箱"]
    PFD --> VF0["VF0"]
    PFD --> VF1["VF1"]
    PFD --> VF2["VF2"]
    DP["SR-IOV 设备插件"] -->|"发现 VF 并上报扩展资源"| APIS["kube-apiserver"]
    DP --- VF0
  end
  subgraph PODNS["Pod 网络命名空间"]
    ETH0["eth0 集群网络"]
    ETH1["net1 直通 VF"]
  end
  VF0 -->|"随 Pod 创建迁入"| ETH1
  MUL["Multus"] -->|"按注解注入第二块网卡"| ETH1
  SCD["kube-scheduler"] -->|"按上报数量匹配 Pod 请求"| APIS
```

### 4.2 VF 在 Kubernetes 里怎么被调度

Kubernetes 本身不认识 SR-IOV，它只认识扩展资源（Extended Resource）。把 VF 变成可调度资源的是 SR-IOV Network Device Plugin：它在每个节点上发现 VF，按配置把其中一部分归入某个资源池，然后向 kubelet 上报一个形如 `<前缀>/<资源名>` 的资源名与可用数量。此后 Pod 只要在 `resources.requests` 里写这个名字，调度器就会按数量匹配节点，kubelet 在准入时把对应 VF 分配给该 Pod。

资源名的前缀与名字都不是固定的。上游设备插件的配置里有一个 `resourcePrefix` 字段（常见写法是 `nvidia.com` 或厂商域名），资源名可以任意取，例如 `sriov`、`mlnxNics`；OpenShift 的 SR-IOV Network Operator 走的是另一套写法，通过 `SriovNetworkNodePolicy` 声明 `resourceName`，上报时带上自己的前缀。所以看到一个集群里资源名长得不一样，不必怀疑人生，那是两套封装方式的差异。真正要核对的是：Pod 请求的资源名与节点上实际上报的资源名**逐字一致**。

`SriovNetworkNodePolicy` 里有几个字段对 RDMA 场景是决定性的：

| 字段 | 作用 | 设错会怎样 |
| :--- | :--- | :--- |
| `resourceName` | 资源池名字，与 Pod 请求的资源名对应 | 名字不一致，Pod 一直 Pending 报资源不足 |
| `deviceType` | `netdevice` 或 `vfio-pci` | 选 `vfio-pci` 时 Pod 里没有常规网口，RDMA 不可用 |
| `isRdma` | 是否让 VF 具备 RDMA 能力 | 未开启时 VF 只是普通网口，容器内看不到对应 uverbs 设备 |
| `numVfs` | 该 PF 上创建的 VF 数量 | 少于并发需求时，后来的 Pod 无处可落 |
| `linkType` | `eth` 或 `IB` | 与链路上实际的链路层不一致时，设备无法参与通信 |
| `nicSelector` | 选择哪些 PF（按厂商、设备 ID、PCI 地址、网口名） | 选错物理口，Pod 落在错误的网络上 |

`isRdma` 与 `deviceType` 必须配套：要让容器内既能用 socket 又能用 RDMA，设备必须以 `netdevice` 形态进入容器的网络命名空间，同时 `isRdma` 打开，这样 VF 才会同时暴露网口与 RDMA 字符设备。只要其中一项不合，症状都是「Pod 起来了、网也通了、但 RDMA 用不了」，而这类症状极容易被误判成上层库的问题。

### 4.3 Multus 与多网卡注入

Pod 默认只有一块由集群 CNI 分配的网卡。要再加一块直通 VF，需要 Multus 这样的「元插件」：它读 Pod 注解，按注解里列出的网络依次调用对应的 CNI，把多块网卡塞进同一个网络命名空间。声明方式是注解 `k8s.v1.cni.cncf.io/networks`，值可以是逗号分隔的网络名，也可以是 JSON 形式以指定接口名、命名空间与 IP 请求。

Multus 注入完成后，Pod 的 `k8s.v1.cni.cncf.io/network-status` 注解会记录每块网卡的实际状态：接口名、分配的 IP、所用的 CNI、所在网络。这个注解是排障时**第一个该看的地方**——它比 `kubectl describe pod` 里的任何其他信息都更直接地告诉你「第二块网卡到底在不在」。

### 4.4 四种网络形态的差别

| 维度 | Host Network | SR-IOV VF 直通 | Macvlan 加共享 RDMA | 普通 CNI（Overlay 或 Underlay） |
| :--- | :--- | :--- | :--- | :--- |
| 数据面是否过内核 | 是（与宿主机共享协议栈） | 否，报文直接进出硬件队列 | 否（RDMA 路径），普通流量仍走内核 | 是，且多一层封装或路由 |
| 容器内能否直接用 RDMA | 能，看到宿主机的全部 RDMA 设备 | 能，看到本 VF 的设备 | 能但需参数对齐，设备属于宿主机命名空间 | 不能，除非额外注入设备 |
| 隔离强度 | 最弱，与宿主机同命名空间 | 最强，设备的队列与 BAR 独占 | 中等，RDMA 设备被多 Pod 共享 | 网络策略层面隔离，设备层面无隔离 |
| 单节点可分配数量 | 不受限（本质是共享） | 受 VF 数量限制 | 受共享设备数量上限限制 | 不受限 |
| 运维复杂度 | 最低 | 高，需要设备插件与网络策略 | 中，需要理解命名空间与 GID 的对应 | 最低 |
| 典型适用 | 训练节点整机独占、临时排障 | 多租户训练、需要强隔离的推理 | 共享网卡的轻量场景 | 普通业务流量，不承载 RDMA |

## 第 5 章 容器里的三条路径

把 GDR 真正用起来之前，还有一个前置问题：容器里怎么才能做 RDMA。答案不是唯一的，三条路径各有明确的取舍。

### 5.1 路径一：Host Network

最省事的做法是让 Pod 直接使用宿主机的网络命名空间，即 `hostNetwork: true`。此时容器里看到的就是宿主机的网卡、路由表与 RDMA 设备，只要把 `/dev/infiniband` 挂进容器并赋予足够的权限，RDMA 就能用。NCCL 自己的容器运行说明给出的典型组合是挂载 `/dev/infiniband`、加上 `IPC_LOCK` 能力、放开锁页内存上限；这三项分别解决设备可见性、内存注册与 pin 内存的配额问题。

这条路的问题不在技术而在治理。Pod 与宿主机共享网络栈，意味着端口冲突、网络策略失效、故障影响面扩散；一个 Pod 把宿主机的路由表改了，整台机器上的训练一起受影响。它适合**整机独占**的训练作业——尤其是那种一个 Pod 占满八张卡、本来就打算独占节点的场景，隔离的缺失无关紧要。

### 5.2 路径二：SR-IOV VF 直通

VF 直通把一块独立的虚拟网卡交给 Pod，网络命名空间隔离完整，数据面不过内核，是隔离强度最高的一条路。代价有三点：VF 数量在策略里固定，用完就没了；节点上必须有设备插件与相应的网络策略；以及配置文件比前一条路多出好几个对象。

还有一个常被忽略的细节：容器内看到的 RDMA 设备名与宿主机上的编号不是一回事。VF 进入 Pod 后，它对应的 uverbs 设备会以新的编号出现在容器的 `/dev/infiniband` 下，而 NCCL 之类的库是按设备名做选择的。如果环境里有多块 VF 或多块网卡，靠 `NCCL_IB_HCA` 里的硬编码名字去指定，很容易指到不存在的设备上，症状是初始化阶段直接报「找不到 HCA」。

### 5.3 路径三：Macvlan 加共享 RDMA 设备

第三条路把「网络接口」与「RDMA 设备」拆成两件事：用 macvlan 之类的插件给 Pod 一个独立的接口与 IP，再用 RDMA 共享设备插件（RDMA Shared Device Plugin）把宿主机的 RDMA 设备共享进容器。这条路的机制基础是 RDMA 子系统的网络命名空间模式：

`rdma system show` 显示当前模式，`rdma system set netns shared` 或 `exclusive` 切换。共享模式下，RDMA 设备在所有网络命名空间里都可见——这正是「单个 RDMA 设备配合 macvlan」这种经典组合能成立的原因；独占模式下，设备跟随其网络设备进入特定命名空间，适合把 VF 完整地交给一个命名空间。两者之间不能随便切：手册里写明了，如果已经存在活跃的网络命名空间且其中有 RDMA 设备，从共享切到独占会返回 `EBUSY`，必须在创建任何命名空间之前就定好模式。

共享设备插件在配置里按资源池声明，形如一个资源名加上一个最大 HCA 数（`rdmaHcaMax`），并按网口名等条件筛选设备。它上报的资源供 Pod 申请，申请成功后容器里出现 `/dev/infiniband` 下的设备节点，但网卡本身仍在宿主机的命名空间里。

这条路最绕的地方在**地址与 GID 的对应**。RoCE 走的是 IP 网络，RDMA 设备上的 GID 表项是从它所依附的网络设备的地址派生的；当网络接口在 Pod 的命名空间里（macvlan）、而 RDMA 设备在宿主机的命名空间里时，两者看到的地址并不天然一致。做自选 GID 的应用可以靠 `NCCL_IB_GID_INDEX` 与 `NCCL_SOCKET_IFNAME` 把两边对齐，而依赖 `rdma_cm` 做地址解析的应用可能拿不到 Pod 内的地址，表现为连接建立失败或连到错误的路径上。这条路的可维护性因此低于前两条，它换来的是「不需要切 VF、不为每个 Pod 预留硬件队列」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  subgraph R1["Host Network"]
    A1["Pod 与宿主机共用网络命名空间"] --> A2["直接看到宿主机网卡与全部 RDMA 设备"]
    A2 --> A3["挂载设备节点后即可用"]
  end
  subgraph R2["SR-IOV VF 直通"]
    B1["设备插件分配 VF"] --> B2["VF 与对应 uverbs 设备迁入 Pod 命名空间"]
    B2 --> B3["Pod 内独立网口与独立队列"]
  end
  subgraph R3["Macvlan 加共享 RDMA 设备"]
    C1["macvlan 接口进 Pod 命名空间"] --> C2["RDMA 设备留在宿主机命名空间"]
    C2 --> C3["共享模式下全命名空间可见"]
    C3 --> C4["靠环境变量把 GID 与接口名对齐"]
  end
```

### 5.4 三条路径的三维判据

| 判据 | Host Network | SR-IOV VF | Macvlan 加共享设备 |
| :--- | :--- | :--- | :--- |
| 隔离 | 无，与宿主机同栈 | 强，设备级独占 | 中，设备共享、接口独立 |
| 性能 | 与裸机一致 | 与裸机一致，硬件队列独占 | 与裸机接近，队列被多 Pod 争抢 |
| 运维 | 简单，但要承担端口与路由冲突 | 复杂，需要设备插件、策略对象与节点准备 | 中等，需要对命名空间与 GID 有清晰认识 |

关于性能这一列要说句实话：三条路径的 RDMA 数据面最终都落到同一块网卡与同一条 PCIe 链路上，单流带宽与时延的差别主要来自队列分配与争抢，而不是容器化本身。任何声称「容器化会让 RDMA 慢三成」的说法，都该先问清楚他测的是哪条路径、有没有开 GDR、有没有正确地做队列绑定。真实的差异必须用现场实测来定，`ib_write_bw` 与 `ib_send_lat` 跑一遍，比任何架构图都有说服力。三条路径真正的差别在隔离与可运维性上，而这两项恰好是容器平台存在的理由。

### 5.5 多网卡 Pod 的声明

把上面几节拼成一个可读的例子。下面这个 Pod 申请一块 SR-IOV VF 资源，通过注解让 Multus 注入第二块网卡，同时声明 GPU 与 RDMA 设备。

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: trainer-0
  annotations:
    # 逗号分隔时接口名由 Multus 自动生成；JSON 形式可以指定接口名与 IP 请求
    k8s.v1.cni.cncf.io/networks: '[
      {"name": "sriov-rdma-net", "interface": "net1"}
    ]'
spec:
  containers:
    - name: trainer
      image: <训练镜像>
      securityContext:
        capabilities:
          add: ["IPC_LOCK"]   # 注册内存时需要锁定物理页
      resources:
        limits:
          nvidia.com/gpu: "8"
          # 资源名必须与节点上实际上报的名字逐字一致，前缀由插件配置决定
          nvidia.com/sriov: "1"
          # 部分发行方式下 RDMA 设备以独立资源上报，按集群实际名字写
          rdma/rdma_shared_device: "1"
      volumeMounts:
        - name: infiniband
          mountPath: /dev/infiniband
  volumes:
    - name: infiniband
      hostPath:
        path: /dev/infiniband
```

这段配置里有两处最容易写错的地方。一是资源名：Pod 请求的名字与节点上报的名字只要差一个字符，调度器就认为没有节点满足条件，Pod 会一直处于 Pending，事件里只会写一行资源不足。二是设备挂载：即便资源申请成功，如果没有把 `/dev/infiniband` 挂进容器，应用仍然找不到设备。反过来，如果挂载了宿主机的整个目录而资源申请走的是共享插件，多个 Pod 会共享同一批设备节点，此时隔离只剩下「谁先抢到队列」这一层。

`numVfs` 与 `rdmaHcaMax` 这两个数字是这条路线上唯一需要提前算清楚的容量规划，算错的表现分别是 Pod 起不来与连接数上不去。

| 参数 | 含义 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- | :--- |
| `numVfs` | 单个 PF 上创建的 VF 数量 | 每个 VF 都占 PCI 配置资源与内存，且宿主机可用的 PF 队列被进一步切分；上限由网卡型号与固件决定，以厂商文档为准 | 并发 Pod 数受限，超出部分一直 Pending |
| `rdmaHcaMax` | 共享设备插件允许共享出去的最大设备数或连接规模 | 更多应用共享同一设备，队列与上下文内存压力上升 | 应用拿不到设备，或大量进程争抢少量上下文 |

## 第 6 章 与 NCCL 的衔接

前三章解决「能不能用」，这一章解决「怎么确认真的在用」。在训练场景里，判断 GDR 是否生效的唯一可靠入口是 NCCL 的日志，而不是配置文件。

### 6.1 NCCL 怎么判断这里可以用 GDR

NCCL 不读取任何「是否开启 GDR」的开关，它自己算：启动时从 `/sys` 里读出所有 GPU 与网卡的 PCI 拓扑，算出每对 GPU 与网卡之间的距离，然后与一个阈值比较。距离用第 3 章那套标记表达，阈值由 `NCCL_NET_GDR_LEVEL` 控制，取值含义是「距离在此以内才启用 GPU Direct RDMA」：`PIX` 表示只在同一交换芯片下启用，`PXB` 放宽到经多个交换芯片，`PHB` 放宽到经 Host Bridge，`SYS` 表示即使跨 NUMA 互联也启用，`LOC` 表示永不启用。若不设置，NCCL 会按它的判断自行选一个值。这个变量在较早版本里叫 `NCCL_IB_GDR_LEVEL`，改名之后旧名在不少文档里还留着。

这里有两个容易误解的点。其一，GDR 是**逐通道决定**的，不是全局开关：一条环上的不同通道可能因为落点不同而一个有 GDR、一个没有。其二，决定权在 NCCL 手里而不是在运维手里，运维能做的是把距离修好、把阈值设对，而不是命令它必须用 GDR。把阈值强行设成 `SYS` 可以让跨 NUMA 的链路也用 GDR，但那只是把一条本来会绕行 CPU 的路径换成另一条同样绕行 CPU 的路径，收益有限甚至为负。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
  INIT["NCCL 初始化"] --> SYSREAD["从 /sys 读取 GPU 与网卡的 PCI 拓扑"]
  SYSREAD --> DIST["计算每对 GPU 与网卡的距离"]
  DIST --> CMP{"距离是否落在阈值内"}
  CMP -->|"是"| ENABLE["建立 GDR 通道"]
  CMP -->|"否"| FALLBACK["退回经主机内存的通道"]
  ENABLE --> NEEDREG["前提是显存地址能注册为 MR"]
  NEEDREG --> LOG1["日志出现 GPU Direct RDMA Enabled"]
  NEEDREG --> LOG2["通道行出现 GDRDMA"]
  FALLBACK --> LOG3["通道行只有普通网络标识"]
```

### 6.2 日志里该找哪几行

设置 `NCCL_DEBUG=INFO` 后，与 GDR 有关的信息集中在两处。第一处是初始化阶段的一行，形如「GPU Direct RDMA Enabled for GPU <地址> / HCA <地址>（distance N <= M），read 1」；括号里的 N 是它算出的实际距离，M 是阈值，两者一比较就能看出为什么启用或禁用。如果这一行写的是 Disabled，括号里的数字会直接告诉你差在哪。

第二处是每个通道的建链行，形如「Ring 00 : 0[0] -> 1[0] [send] via NET/IB/0/GDRDMA」。通道行里有没有 `GDRDMA` 这个标记，是「这一条通道走没走显存直读」的直接证据。排障时正确的顺序是先确认初始化那行出现了 Enabled，再确认跨节点的每条通道行都带上了标记；只看到前者就宣布成功，会漏掉部分通道退化的情形。

### 6.3 几个必须设对的环境变量

| 变量 | 作用 | 放宽取值的代价 | 收紧取值的代价 |
| :--- | :--- | :--- | :--- |
| `NCCL_NET_GDR_LEVEL` | 决定 GPU 与网卡距离在此以内才用 GDR | 跨 NUMA 也启用，路径绕行 CPU，收益可能为负 | 本来可用的近距链路也被禁用，退回主机内存路径 |
| `NCCL_IB_HCA` | 指定使用哪些 HCA 与端口，支持前缀、`=` 精确、`^` 排除 | 选多块网卡可能选到与 GPU 距离远的那个 | 选少了带宽上不去，甚至漏掉正确的端口 |
| `NCCL_IB_GID_INDEX` | 指定 RoCE 使用 GID 表中的哪一项，取值与本机 GID 布局相关 | 指到与链路层不匹配的表项，v1/v2 混用或直接连不通 | 指不到任何有效项，初始化阶段就失败 |
| `NCCL_SOCKET_IFNAME` | 指定做引导交换用的 IP 接口，支持前缀与排除 | 选到错误的接口，跨节点建链走错网络或超时 | 范围太窄，某个节点上找不到匹配接口 |

`NCCL_IB_HCA` 与 `NCCL_SOCKET_IFNAME` 都用前缀匹配，而**前缀匹配**有一个经典陷阱：写 `mlx5_1` 会把 `mlx5_10` 到 `mlx5_19` 一起选进来，写 `eth0` 在只写了 `^docker` 排除规则时可能把 `eth0.100` 这类子接口也算上。两个变量都支持 `=` 前缀做精确匹配，凡是机器上有两位数编号的设备，加 `=` 比事后排障便宜得多。另外，NCCL 对 HCA 数量有固定的上限（当前文档写的是 32 个），把一长串设备名塞进去之前最好先确认不会触顶。

`NCCL_IB_GID_INDEX` 是四个变量里最难凭空写对的一个。GID 是 RoCE 的地址标识，网卡每个端口的 GID 表里既有 IPv4 映射项也有 IPv6 项，v1 与 v2 又各占若干项，索引值随网卡型号、固件、IP 配置而变。正确做法是用 `show_gids` 一类工具先把本机 GID 表打出来，看清哪一项对应你要用的地址族与 RoCE 版本，再写索引；如果环境里 GID 布局本身就不统一（容器在不同节点上看到不同编号），更要先去统一，而不是逐个 Pod 打补丁。较新的 NCCL 也提供了 `NCCL_IB_ROCE_VERSION_NUM` 直接指定 RoCE 版本，可以在 GID 索引之外多一层约束。

### 6.4 GDR 没生效时的排查路径

按下面这个顺序走，能把绝大多数情况在十分钟内定位。第一步，看日志里初始化那行是 Enabled 还是根本没有出现；完全没有出现，说明网卡这一步就没走 RDMA（可能退到了 socket 传输），先去查 `NCCL_IB_HCA` 与设备可见性。第二步，若出现了 Disabled，读括号里的距离与阈值，距离是 SYS 就去查插槽与 NUMA，距离合适但被阈值挡住就去查阈值。第三步，若 Enabled 但通道行没有 GDRDMA，检查是否所有通道都跨了节点、是否有个别 rank 落在了错误的网卡上。第四步，若通道行有 GDRDMA 但带宽仍然低，问题已经不在 GDR 这一层，回到 PCIe 带宽、MTU、拥塞控制与门控队列那边去查，这属于 [[06 RDMA 性能调优——MTU、GID、QP 与内核参数]] 与本列故障定位那一篇的范畴。

## 第 7 章 三种零拷贝的辨析

这一章要解决的是一个非常具体的困惑：为什么同样是「零拷贝」，有的方案省的是跨节点的那一跳，有的省的是跨存储的那一跳，还有的其实一跳都没省。

### 7.1 GPUDirect RDMA：跨节点的那一跳

GDR 的连接关系是「显存」与「网卡」，跨越的是节点边界。它的数据起点在本地显存，终点在对端显存，中间经过的是 PCIe 与交换网络。省掉的那一跳是「显存到主机内存再到网卡」这条路上多余的两段。判断它是否生效的标志是有没有 `GDRDMA` 标记。

### 7.2 GPUDirect Storage：跨存储的那一跳

GPUDirect Storage（GDS）的连接关系是「显存」与「存储设备」，跨越的是计算与存储的边界。它让数据从 NVMe 盘或存储前端直接进显存，绕过主机内存里的页缓存与拷贝缓冲区。实现上靠一个名为 `nvidia-fs` 的内核模块与 `cuFile` 接口，本地 NVMe 与 NVMe over Fabric 都在支持范围内，后者依赖 OFED 栈；平台是否就绪可以用随附的 `gdscheck.py -p` 检查，它会打印驱动配置、NVMe 与 NVMe-oF 的支持状态以及若干与 P2P 相关的属性。GDS 有一种兼容模式：路径不满足直通条件时退回经主机内存的拷贝，功能不变、性能不同——这与 GDR 的**静默退化**是同一类设计哲学，也同样是排障时最容易看漏的地方。

### 7.3 锁页内存加异步拷贝：省 CPU 不省 DMA

第三种最容易被误称为零拷贝。`cudaHostAlloc` 分配锁页内存，`cudaMemcpyAsync` 在流上做异步搬运，两者组合起来确实消灭了同步阻塞与部分 CPU 参与：拷贝由拷贝引擎在后台完成，CPU 可以立刻去干别的，页也不会被换出导致隐式同步。但数据仍然从显存搬到主机内存，再从主机内存被网卡搬走，两次 DMA 一次不少。它的实质是**省 CPU 不省 DMA**：优化的是「谁来等」的问题，不是「搬几次」的问题。

> [!warning] 一个常见的误判
> 看到程序里用了 `cudaMemcpyAsync` 加锁页内存、CPU 占用也不高，就断定已经在用零拷贝，是现场最常出现的误判之一。判断标准不是 API 用了哪个，而是数据有没有落在主机内存里：只要中间存在一块主机缓冲区，跨节点这一跳就没省。GDR 的价值恰恰在于把这块缓冲区从路径上拿掉，而不只是把搬运改成异步。

### 7.4 三者各自动了哪一跳

| 机制 | 连接的双方 | 跨越的边界 | 省掉的那一跳 | 仍需的一次搬运 | 判定信号 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GPUDirect RDMA | 显存与 RDMA 网卡 | 节点之间 | 显存到主机内存、主机内存到网卡的两段 | 网卡对显存的 P2P DMA | 日志里的 GDRDMA 标记 |
| GPUDirect Storage | 显存与存储设备 | 计算与存储之间 | 显存到页缓存、页缓存到存储的两段 | 存储侧对显存的 P2P DMA | `gdscheck` 的直通状态与文件路径配置 |
| 锁页内存加异步拷贝 | 显存与主机内存 | 主机内部 | 只有 CPU 的同步等待，没有 DMA 段被省 | 显存与主机内存之间的一次 DMA | 中间是否存在主机缓冲区 |

再把三者的关系用一张图收束。图中把三种机制的「起点、终点、中间是否有主机内存」并排画出，能一眼看出第二种与第一种是同一思想在不同边界上的应用，而第三种只是把等待变成了异步。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  subgraph A["GPUDirect RDMA"]
    A1["本地显存"] -->|"网卡 P2P DMA 读"| A2["网卡"]
    A2 --> A3["跨节点链路"]
    A3 --> A4["对端网卡"]
    A4 -->|"P2P DMA 写"| A5["对端显存"]
  end
  subgraph B["GPUDirect Storage"]
    B1["本地显存"] -->|"存储侧 P2P DMA"| B2["NVMe 或存储前端"]
    B2 --> B3["存储介质"]
  end
  subgraph C["锁页内存加异步拷贝"]
    C1["本地显存"] -->|"GPU 拷贝引擎 D2H"| C2["主机锁页缓冲"]
    C2 -->|"网卡 DMA 读"| C3["网卡"]
  end
```

还有一个名字偶尔会被混进来：GDRCopy。它提供的是「主机 CPU 直接读写一小块显存」的能力，用于低延迟的小消息同步或门铃通知，走的是 BAR 映射与写合并，跟「把大块数据从显存直接送上网卡」不是同一件事。它常与 GDR 搭配使用以降低小消息的时延，但不能替代 GDR。

## 第 8 章 反例、边界与核对清单

### 8.1 反例一：装了模块就以为生效

镜像里装了 GPU Direct 相关的包，`nvidia-peermem` 也在包里，于是配置清单上打了勾。上线后训练能跑，但跨节点带宽只有预期的一半。查下去发现模块从未被加载：包安装只把 `.ko` 放进文件系统，加载要靠开机脚本或手动 `modprobe`。更隐蔽的一种情况是模块加载失败但没人看 `dmesg`——机器上残留着社区版 `nv_peer_mem`，两个模块互斥，后加载的那个静默失败，`lsmod` 里只有一个看起来「相关」的名字，检查的人一眼扫过去就放过了。规避办法很朴素：把「模块在不在」做成节点上线检查的一项，而不是等出问题再查。

### 8.2 反例二：ACS 没关，GDR 静默退化

集群换了新主板，插槽位置也变了，配置一行没改就上线。NCCL 日志里初始化那行从 Enabled 变成了 Disabled，但没人看日志，直到训练吞吐对比上一代机器不升反降才有人怀疑。根因是新的 PCIe 交换芯片默认开了 ACS，GPU 与网卡之间的 P2P 事务被重定向到根复合体，路径退化成「经 CPU 绕行」。这类问题的恶性之处在于它不产生任何错误：程序跑得通、结果对得上、监控上只有「慢」这一个信号，而「慢」在训练集群里是最不缺的现象。规避办法同样朴素：把日志里那行 Enabled 与通道行里的 GDRDMA 做成变更后的必查项。

### 8.3 反例三：VF 数量算错，Pod 起不来

`numVfs` 设成 8，一个节点上排了 9 个需要 VF 的 Pod，第 9 个永远 Pending。另一种算法错误方向相反：`numVfs` 设得很大，超过了网卡型号与固件允许的上限，策略应用失败或只创建了部分 VF，而节点上看起来「策略已生效」，实际可用数量比预期少。第三种错法是把宿主机自己需要的口也算进去——某些驱动在创建 VF 时要把 PF 绑定到特定模式，剩余可用数量并非简单的减法，具体行为以对应版本驱动文档为准。容量规划的正确做法是从「集群级并发需求」倒推每节点 VF 数，再留出滚动升级时的余量，而不是按「机器上有几张卡」拍脑袋。

### 8.4 适用边界

GDR 不是所有场景都值得上。单机内的通信走 NVLink 或 PCIe P2P，与网卡无关；纯推理服务的通信量小、瓶颈在别处，配了 GDR 也看不出差别；跨 NUMA 部署的机器即使开了 GDR，路径仍要经 CPU 互联，收益会被拓扑吃掉，这时候更该做的是修正落点或换插槽，而不是调阈值。

SR-IOV 也有它的边界。VF 数量是刚性的，Pod 生命周期与 VF 生命周期绑死，节点上出现**VF 泄漏**（Pod 已删但设备未归还）时新 Pod 起不来，这类问题在设备插件版本与运行时版本不匹配时更容易出现。共享 RDMA 设备那条路则要接受「设备被多个 Pod 共享」这一事实，任何一方把设备上下文打满，其他 Pod 一起受影响。

真正需要固化成规则的，是判断顺序：先看这段通信跨不跨节点，跨节点才谈 GDR；再看节点内拓扑允不允许，不允许就先修拓扑；再看容器里怎么暴露设备，选路径；最后才是调参数。把顺序倒过来，就会出现「参数调了一整天，问题在插槽上」的局面。

### 8.5 上线核对清单

1. `lsmod` 里能看到 `nvidia-peermem`，或确认内核与驱动组合走的是 DMA-BUF 路径，且没有残留的互斥模块。
2. `nvidia-smi topo -m` 里 GPU 与网卡的交叉格子是 PIX 或 PXB，最多接受 PHB，不出现 SYS。
3. `lspci -vvv` 里相关桥的 ACSCtl 不是 `SrcValid+`，或已按固件与内核参数正确关闭。
4. `dmesg` 里 IOMMU 不处于 Translation 模式，`/proc/cmdline` 与预期一致。
5. 应用注册的地址是显存设备地址，不是主机锁页缓冲；中间没有残留的 bounce buffer。
6. `NCCL_DEBUG=INFO` 下初始化行出现 Enabled，跨节点每条通道行都带 GDRDMA。
7. `NCCL_IB_HCA` 与 `NCCL_SOCKET_IFNAME` 用精确匹配写法，没有被前缀误伤。
8. 容器侧资源名与节点上报的资源名逐字一致，`/dev/infiniband` 已挂载，`IPC_LOCK` 已授予。
9. VF 数量与共享设备上限按集群并发需求核算过，留出滚动升级余量。
10. 变更后跑一次带宽与延迟基线，与上一版对比，不只看训练是否「能跑」。

## 结语

从主机内存到显存这一段路，是 RDMA 的「零拷贝」叙事里最后一个没有被自动兑现的部分。兑现它需要硬件位置、内核模块、注册方式、固件开关四件事同时成立，而任何一件不成立时，系统都不会报错，只会安静地退回那条多搬几趟的老路。所以这项工作真正的难点不在配置，而在于建立一套「怎么证明它生效了」的证据链：拓扑矩阵、模块状态、ACS 与 IOMMU 的模式、以及日志里那两行标记。容器化把问题叠了一层，SR-IOV、Host Network、共享设备三条路径分别在隔离、容量与可维护性上做取舍，没有一条能在三项上同时最优。至于 GPUDirect Storage 与锁页内存异步拷贝，它们常常与 GDR 一起出现在同一份架构图里，但省的不是同一跳——把这三者的边界分清楚，比多记几个参数名更有用。具体到某一代硬件该走哪条路、该不该关 ACS，仍要看集群的租户结构、故障容忍度与预算一起权衡，因地制宜才不至于把某一次调优的经验当成通例。

## 参考资料

1. NVIDIA GPUDirect RDMA 文档，`nvidia-peermem` 的作用、网卡支持范围与内核前提：[https://docs.nvidia.com/cuda/archive/13.0.0/gpudirect-rdma/index.html](https://docs.nvidia.com/cuda/archive/13.0.0/gpudirect-rdma/index.html)
2. NVIDIA 驱动安装指南，`nvidia-peermem` 模块说明：[https://docs.nvidia.com/datacenter/tesla/driver-installation-guide/](https://docs.nvidia.com/datacenter/tesla/driver-installation-guide/)
3. NVIDIA 驱动 README 的 GPUDirect RDMA Peer Memory Client 章节，与社区版 `nv_peer_mem` 的互斥关系：[https://http.download.nvidia.com/XFree86/Linux-aarch64/515.57/README/nvidia-peermem.html](https://http.download.nvidia.com/XFree86/Linux-aarch64/515.57/README/nvidia-peermem.html)
4. NCCL 环境变量文档，`NCCL_NET_GDR_LEVEL`、`NCCL_IB_HCA`、`NCCL_IB_GID_INDEX`、`NCCL_SOCKET_IFNAME` 的取值规则：[https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html)
5. NCCL GPU 排障文档，GPU Direct、IOMMU 与 PCIe 点对点、ACS 的检查与处置：[https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/gpu_troubleshooting.html](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/gpu_troubleshooting.html)
6. NCCL 日志文档，`NCCL_DEBUG`、`NCCL_DEBUG_SUBSYS` 与日志格式：[https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/logging.html](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/logging.html)
7. NVIDIA Network Operator 部署指南，RDMA 共享设备插件与 SR-IOV 设备插件的配置结构：[https://docs.nvidia.com/networking/display/kubernetes25100/deployment-guide-kubernetes.html](https://docs.nvidia.com/networking/display/kubernetes25100/deployment-guide-kubernetes.html)
8. SR-IOV Network Operator 项目仓库，`SriovNetworkNodePolicy` 的字段与资源上报方式：[https://github.com/k8snetworkplumbingwg/sriov-network-operator](https://github.com/k8snetworkplumbingwg/sriov-network-operator)
9. Multus CNI 快速上手文档，`k8s.v1.cni.cncf.io/networks` 注解与多网卡 Pod 声明：[https://github.com/k8snetworkplumbingwg/multus-cni/blob/master/docs/quickstart.md](https://github.com/k8snetworkplumbingwg/multus-cni/blob/master/docs/quickstart.md)
10. Linux 内核参数文档，`pci=disable_acs_redir=` 与 `pci=config_acs=` 的语义：[https://docs.kernel.org/admin-guide/kernel-parameters.html](https://docs.kernel.org/admin-guide/kernel-parameters.html)
11. `rdma-system` 手册页，RDMA 子系统的 `shared` 与 `exclusive` 网络命名空间模式：[https://manpages.debian.org/bookworm-backports/iproute2/rdma-system.8.en.html](https://manpages.debian.org/bookworm-backports/iproute2/rdma-system.8.en.html)
12. NVIDIA GPUDirect Storage 排障文档，`nvidia-fs`、`cuFile` 与 `gdscheck.py -p` 的平台检查：[https://docs.nvidia.com/gpudirect-storage/troubleshooting-guide/displaying-gds-nvidia-fs-driver-statistics.html](https://docs.nvidia.com/gpudirect-storage/troubleshooting-guide/displaying-gds-nvidia-fs-driver-statistics.html)

---

> [!note] 思考题
> 1. 如果一台机器上八张 GPU 与两块网卡的拓扑是「四卡加一块网卡挂在一颗 CPU 下」，你会把跨节点流量放在哪块网卡上，剩下那张卡做什么用？
> 2. 关掉 ACS 换来的是性能，失去的是同桥设备的 DMA 隔离。在什么租户结构下你会拒绝这个交换？
> 3. SR-IOV 的 VF 数量是刚性资源，而共享 RDMA 设备是弹性但争抢的资源。你的集群里哪一类任务该用哪一种？
> 4. `NCCL_NET_GDR_LEVEL` 设成 SYS 能让跨 NUMA 的链路也用 GDR，但路径仍要经过 CPU。这种「名义上开启」有什么实际意义吗？
> 5. 如果你的训练框架自己管理显存池，注册 MR 的时机该放在池初始化还是每次通信前？两种做法的代价分别落在哪里？