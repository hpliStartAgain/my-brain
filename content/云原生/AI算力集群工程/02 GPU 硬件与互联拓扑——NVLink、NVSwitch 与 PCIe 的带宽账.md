---
title: "GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账"
date: 2026-12-01
tags: [GPU, 性能优化, 分布式系统, 网络]
keywords: [NVLink, NVSwitch, NVLink Domain, PCIe, NCCL, NUMA, nvidia-smi topo, MIG, Topology Manager, 张量并行]
aliases: []
---

# 02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账

**摘要：**

GPU 集群的调优工作，绝大多数在还没写下一行配置的时候就已经被硬件拓扑决定了大半。同一批卡、同一份代码、同一个 world size，把 rank 到物理设备的映射换一种写法，端到端吞吐差出三成的现象在真实集群里并不罕见，而这类落差既不是框架的 bug，也不是参数没调对，它来自三级带宽之间的比值——卡内显存带宽与算力的比、卡间互联带宽与 PCIe 的比、节点间网络出口与节点内带宽总和的比。本文以这三道除法为主线，先算清每一级的算术关系，再据此给出「什么规模的并行会先打穿哪一级」的判据表，随后把视角从带宽转到连通性：NVLink 域怎么划分、跨域之后流量被迫走哪条路径、`nvidia-smi topo -m` 的六种标记各自意味着多少跳、NUMA 与 GPU 亲和如何影响主机侧的数据通路。文章的后半段处理落地现场，包括按序号分卡导致跨域建链的典型故障、如何用 `NCCL_DEBUG` 与 `NCCL_TOPO_DUMP_FILE` 读出真实的 ring 与 tree、CPU 侧三个绑核与内存本地的坑、GPU 型号差异对使用方式的硬约束，以及拓扑感知在 Kubernetes 上需要哪三方配合才能成立。全篇的核心结论只有一句：拓扑不是部署细节，它是**性能前提**。

---

## 第 1 章 一道除法题

2014 年，NVIDIA 在第一代 NVLink 上给出的单链路每方向带宽是 20 GB/s 量级；到 2022 年 Hopper 架构的第四代 NVLink，官方规格页写的是每卡 900 GB/s 的 GPU 间互联带宽；2024 年 Blackwell 的第五代 NVLink 把同一个数字推到每卡 1.8 TB/s，官方博客的说法是这一代互联带宽达到 PCIe Gen5 的 14 倍。十年时间，卡间带宽涨了一个数量级还多，而同期 PCIe 从 Gen3 走到 Gen5、x16 的双向聚合带宽只从 32 GB/s 涨到 128 GB/s。两条曲线斜率不同，意味着「用 PCIe 把更多卡连起来」这个思路在每个代际上都变得比上一代更不可行。

这一段技术史留下的直接后果是：今天所有关于分布式训练的讨论，都默认存在一个带宽极高的局部域，以及一个带宽低一个数量级的全局网络。训练框架里那些看起来像是「工程约定」的规则——张量并行不跨机、流水并行可以跨机、数据并行尽量用大 batch——看起来是经验法则，实际上每一条背后都是一道除法。要判断一条经验法则在自己手上的机器上是否仍然成立，最省事的办法不是背结论，而是把那道除法重新算一遍。

先给读者一个具体的困惑作引子。不妨设想一次对照实验：同一台 8 卡机器，同一份 70 亿参数模型的训练脚本，world size 固定为 8，唯一的变化是并行切分的形状从「8 路数据并行」改成「8 路张量并行」。前者每秒处理的 token 数约为后者的两倍以上，而后者的单卡显存占用还更高。第二次对照把 8 路张量并行里 rank 与 GPU 的映射从顺序分配改成按 NVLink 域交错分配，速度又回到接近 8 路数据并行的水平。这台机器上 GPU 之间的物理连线一根没动，显存占用和计算量也没变，变的只是「哪些 rank 被放进了同一个高带宽域」。

> [!info] 本文与相邻专栏的边界
> 本篇只回答硬件与互联拓扑这一层的带宽算术和连通性判据：哪一级带宽在什么规模下成为瓶颈、拓扑标记怎么读、现场怎么取证。算力集群的分层全景与百卡到千卡的本质差别见 [[01 AI 算力集群全景——从单卡到千卡的工程层次]]；一张卡如何被切成多份、独占与 MIG 的隔离强度见 [[04 GPU 调度——Device Plugin、MIG 与共享方案]]；整体调度与队列公平见 [[05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue]]；IB 与 RoCE 的协议栈差异、无损网络调优、GPUDirect RDMA 的零拷贝路径分别见 [[02 InfiniBand 与 RoCEv2——两套生态的技术分野]] 与 [[05 GPUDirect RDMA 与 SR-IOV——数据面零拷贝]]，本篇不重讲。Kubernetes 调度器的通用原理见 [[11 Scheduler 调度算法：预选、优选与扩展机制]]。

**三级带宽**的层次关系可以用一张图先框住，后文每一章都对应图中的一条边。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  subgraph S1["第三级 节点间：scale-out"]
    N1["节点 A"] ---|"IB/RoCE 单端口 50~100 GB/s 量级"| N2["节点 B"]
  end
  subgraph S2["第二级 卡间：scale-up"]
    G1["GPU0"] ---|"NVLink 450~900 GB/s 每方向"| G2["GPU1"]
    G2 --- G3["GPU2"]
    G3 --- G4["GPU3"]
    G1 --- G3
    G1 --- G4
    G2 --- G4
  end
  subgraph S3["第一级 卡内"]
    H["HBM 显存 3 TB/s 量级"] --- SM["SM 阵列 算力 10^15 FLOP/s 量级"]
  end
  G1 -->|"卡间通信走 NVLink，跨域退回 PCIe"| N1
  H -.->|"算力与显存带宽的比值决定是否 memory-bound"| G1
```

> [!note] 数字口径
> 文中出现的带宽与算力数字，除特别标注为「示例推算」的算例外，均取自厂商公开规格页或官方技术博客的峰值口径，即双向聚合带宽或含稀疏加速的标称算力。实际可达带宽受协议开销、消息大小、通道数与软件栈影响，通常低于标称值；具体型号的准确规格以对应厂商文档为准。本文不列举完整规格表，只保留能支撑判据的量级关系。

## 第 2 章 卡内：算力与显存带宽的比值

第一级带宽的算术最简单，也最容易被忽略：一张卡自己读自己的显存，速度是多少，和它每秒能做多少次浮点运算相比，谁更吃紧。这个比值有一个专门的叫法，**机器平衡点（machine balance）**，定义为峰值算力除以峰值内存带宽，单位是每字节浮点数运算次数（FLOP/Byte）。与之对应的概念是算子或内核的**算术密度（arithmetic intensity）**，即这段代码每搬运一个字节能完成多少次浮点运算。两者一比，答案就出来了：算术密度低于机器平衡点的内核受内存带宽限制，称为 **memory-bound**；高于平衡点的内核受算力限制，称为 **compute-bound**。

以 Hopper 一代的数据中心旗舰卡为例做一次示例推算。官方规格页给出的 FP16 Tensor Core 算力是 989 TFLOPS 量级（不含稀疏加速），HBM3 显存带宽 3.35 TB/s 量级，两者相除得到约 295 FLOP/Byte 的机器平衡点；如果把稀疏加速算进去，平衡点再翻一倍到 590 左右。这个数字不是精确的分界线，因为峰值算力在实际内核里几乎不可能跑满，但它给出了一个可靠的量级判断：一个内核的算术密度达到几百 FLOP/Byte 才有可能碰到算力上限，而只做到个位数 FLOP/Byte 的内核，无论优化得多好，天花板都是显存带宽。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
  A["算子算术密度<br/>FLOP per Byte"] --> C{"与机器平衡点比较"}
  B["机器平衡点<br/>峰值算力 ÷ HBM 带宽<br/>约 300 FLOP/Byte 量级"] --> C
  C -->|"密度低于平衡点"| D["memory-bound<br/>优化方向是减少搬运：融合、量化、重算"]
  C -->|"密度高于平衡点"| E["compute-bound<br/>优化方向是提高张量核利用率"]
  D --> F["典型：elementwise、LayerNorm、Softmax、<br/>优化器更新、Dropout、Embedding 查表"]
  E --> G["典型：大尺寸 GEMM、<br/>注意力矩阵乘、卷积"]
```

把训练循环拆开看，这个比值解释了一个反直觉的现象。训练里最耗时的部分是矩阵乘，它们算术密度高、受算力限制；但每一层之间夹着的 LayerNorm、残差相加、激活函数、Dropout、以及优化器对参数和动量的一轮更新，算术密度只有一到几个 FLOP/Byte，全部受显存带宽限制。模型越大、精度越低、并行切得越碎，这些「薄」算子在总时间里的占比越高。所以混合精度训练里做算子融合（把 LayerNorm 与残差相加、把 bias 与激活合并）并不是微优化，而是在修一个本来会随规模放大的结构性浪费。

这里还能得到一个对后文有用的推论：卡内带宽与算力的比值不是恒定的，它随数据类型变化。同一张卡上，FP8 的峰值算力大约是 FP16 的两倍，而 HBM 带宽不变，于是 FP8 下的机器平衡点也翻倍，同样的内核在 FP8 下更容易被判为 memory-bound。降低精度并不能等比地缩短所有内核的时间，这是大模型训练从 FP16 转向 BF16 再到 FP8 时，实际加速比总也达不到理论值的部分原因。

| 数据类型 | 标称算力口径 | HBM 带宽 | 机器平衡点（示例推算） | 对算子的含义 |
| :--- | :--- | :--- | :--- | :--- |
| FP64 / FP32 | 数十 TFLOPS 量级 | 不变 | 个位数到十几 FLOP/Byte | 传统 HPC 内核容易触到算力上限 |
| TF32 / FP16 Tensor Core | 数百到一千 TFLOPS 量级 | 不变 | 约 300 FLOP/Byte | 大 GEMM 受算力限制，薄算子受带宽限制 |
| FP8 / FP4 Tensor Core | 再翻倍以上 | 不变 | 约 600 FLOP/Byte 以上 | 精度红利被显存带宽吞掉一部分 |

> [!warning] 别把平衡点当性能模型
> 机器平衡点是标称上限算出来的比值，真实内核的可达算力往往只有标称值的一半左右，真实带宽也受访问模式影响。它适合用来判断「往哪个方向优化」，不适合用来预测具体加速比。要量化具体内核的表现，还是得看 roofline 实测与 profiler，而 GPU 侧的观测手段属于 [[08 xPU 可观测——DCGM、XID 与慢节点检测]] 与 [[07 算力计量与成本管理]] 的讨论范围。

## 第 3 章 卡间：NVLink、NVSwitch 与 PCIe 的数量级差

第二级带宽要回答的问题是：任意两张卡之间交换数据有多快，以及这个速度在什么条件下会突然掉下去。厂商在规格页上标注的 NVLink 带宽通常是**双向聚合**值，Hopper 一代为每卡 900 GB/s，等价于每个方向 450 GB/s；Blackwell 一代为每卡 1.8 TB/s，等价于每个方向 900 GB/s。PCIe 一侧，Gen4 x16 的双向聚合带宽是 64 GB/s，Gen5 x16 是 128 GB/s，单向分别是 32 GB/s 与 64 GB/s。两相对照，同代产品的比值落在 7 倍到 14 倍之间，这也是厂商官方博客反复引用的那个「14 倍于 PCIe Gen5」的出处。

> [!note] 口径差异会让比值翻倍
> 谈带宽时必须先说清是单向还是双向、是聚合还是单链路、是理论编码带宽还是可用载荷带宽。NVLink 的标称值一般是双向聚合，PCIe 的标称值在多数文档里也是双向聚合，两边口径对得上时比值才成立。如果一方按单向、另一方按双向比较，就会凭空多出或少了 2 倍，后面所有推算都跟着错。厂商不同版本的规格页对同一产品也可能给出不同写法，以对应版本文档为准。

比带宽数字更重要的是连通方式。PCIe 是树形结构，从设备往上经过 PCIe Switch、再到 CPU 内的 PCIe Host Bridge、再到内存控制器，每一跳都可能是共享的瓶颈；放进一台机器里的 8 张 PCIe 标卡，两两之间的通路取决于主板布线，通常表现为「同一颗 CPU 下的四张卡之间走一个 PCIe Switch，跨 CPU 的两组卡之间要走 UPI/QPI 这类 SMP 互联」，而这条互联的带宽远低于 PCIe 本身。**NVSwitch** 则是为全互联设计的交换芯片：在一台 8 卡 NVSwitch 机器里，任意两张卡之间都是一条独立的、带宽对等的 NVLink 通路，不存在「近的卡快、远的卡慢」，也不存在 oversubscription。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  subgraph NV["NVSwitch 全互联域：任意两卡带宽对等"]
    A0["GPU0"] --- SW["NVSwitch"]
    A1["GPU1"] --- SW
    A2["GPU2"] --- SW
    A3["GPU3"] --- SW
    SW --- A4["GPU4"]
    SW --- A5["GPU5"]
    SW --- A6["GPU6"]
    SW --- A7["GPU7"]
  end
  subgraph PC["PCIe 树形：路径长度决定带宽"]
    B0["GPU0"] --- PS0["PCIe Switch 0"]
    B1["GPU1"] --- PS0
    B2["GPU2"] --- PS1["PCIe Switch 1"]
    B3["GPU3"] --- PS1
    PS0 --- HB0["Host Bridge 0 / CPU0"]
    PS1 --- HB1["Host Bridge 1 / CPU1"]
    HB0 ---|"UPI/QPI 互联，带宽远低于 PCIe"| HB1
  end
```

这张对照图解释了一个常被误用的经验：在 NVSwitch 机器上测出来的张量并行效率，搬到 PCIe 标卡机上会崩掉，不是因为代码退化，而是因为「任意两卡等带宽」的前提没了。PCIe 标卡机上，同一颗 CPU 下四张卡之间的通信还能勉强接受，跨 CPU 的两组卡之间要走 SMP 互联，带宽掉到 PCIe 的几分之一，延迟还更高。

用一次示例推算把数量级差摊开。假设 70 亿参数模型、FP16 权重共 14 GB，在 8 卡上做 ring all-reduce，按经典公式每张卡要搬运 2S(P-1)/P 字节，S 为参数字节数、P 为卡数，代入得每卡约 24.5 GB。若这 8 张卡都处在 NVLink 全互联域内、单向可用带宽按 450 GB/s 计，理论耗时约 54 毫秒；若这 8 张卡只能走 PCIe Gen5、单向按 64 GB/s 计，理论耗时约 383 毫秒，差距正好是那个 7 倍。这个算例忽略了协议开销与通道重叠，真实数值会偏离，但量级关系是稳的：同一次集合通信，走 NVLink 与走 PCIe 的时间差在 7 倍上下，跨 NUMA 之后还要再打折。

| 卡间路径 | `nvidia-smi topo -m` 标记 | 典型带宽量级（单向） | 主要限制 | 适合承载什么 |
| :--- | :--- | :--- | :--- | :--- |
| NVLink 全互联（NVSwitch） | `NV#` | 每卡 450~900 GB/s，域内对等 | 域大小由机型决定，跨域需绕行 | 张量并行、专家并行的域内通信、梯度规约 |
| 单 PCIe Switch | `PIX` | 64 GB/s 量级（Gen5 x16） | Switch 上行带宽共享 | 少量 P2P、主机与卡之间的数据搬运 |
| 多级 PCIe Switch | `PXB` | 同上，但多一跳 | 上行端口可能 oversubscribe | 同 CPU 下的卡间通信 |
| 过 PCIe Host Bridge | `PHB` | 同上，受 Host Bridge 限制 | Host Bridge 通常共享 | 跨 CPU 的卡间通信 |
| 同一 NUMA 内的多个 Host Bridge | `NODE` | 低于 PHB | 需经 Host Bridge 间互联 | 非必要不承载集合通信 |
| 跨 NUMA 节点 | `SYS` | 再降一档，受 SMP 互联约束 | UPI/QPI 带宽与延迟 | 仅限控制面与少量数据 |
| 节点间网络 | 不显示在 GPU 矩阵中 | 每端口 50~100 GB/s | 收敛比与拥塞 | 数据并行梯度、流水并行激活 |

## 第 4 章 节点间：单端口带宽与节点内总和的对比

第三级带宽的算术最容易算错，因为比较的对象常常搞混：有人拿「一张网卡的端口带宽」去比「一张卡的 NVLink 带宽」，得出「网络只比 NVLink 慢几倍」的结论；也有人拿「节点内 NVLink 总和」去比「节点出口总和」，得出「网络慢一个数量级」的结论。两个结论都不算错，但只有在正确的分母下才有意义。

单端口的量级先摆清楚。InfiniBand 的 NDR 单端口是 400 Gb/s，折算成字节是每方向 50 GB/s；XDR 是 800 Gb/s，每方向 100 GB/s。以太网侧的 RoCEv2 部署在 200G 或 400G 端口上，量级与 NDR 相当，这也是近年 RoCE 能替代一部分 IB 场景的物理基础。这些数字是每端口、每方向的口径，而一张 GPU 的 NVLink 单向带宽是 450~900 GB/s，也就是说一张卡的卡间带宽相当于九到十八个 400G 端口。

再把节点两侧的总和放在一起。一台 8 卡 NVLink 机器，卡间带宽总和按每卡 900 GB/s 双向聚合计是 7.2 TB/s；同机的网络出口若是 8 张 400G IB 网卡，总和是 400 GB/s 双向。两者相差约 18 倍。这个 18 倍不是巧合，而是整机设计上的必然：网络出口的价格、功耗与交换机端口密度决定了不可能按 NVLink 的比例配置网卡，于是节点内外之间天然存在一个数量级的落差。若一台机器只配 4 个 400G 端口而卡数是 8，落差还要再翻一倍到 36 倍，这就是常见的**收敛比（oversubscription）**设计。

> [!info] 结构性事实
> 节点内带宽远大于节点间带宽，且这个差距不随代际缩小，反而随 NVLink 代际提升而扩大。任何「把节点内该做的事推到节点间」的设计，都等于主动接受一个数量级以上的性能损失。这条事实是所有并行策略划界的物理依据，也是超节点（SuperPOD、NVL72 这类把 NVLink 域扩到机架级的产品）出现的根本动机。

节点间的拓扑还有一层收敛关系：即便每个节点都有充足的端口，交换机侧的收敛比、Rail-Optimized 组网方式、以及跨 spine 的跳数都会继续压低有效带宽。组网拓扑如何决定 all-reduce 的通信量，属于 [[04 集群组网拓扑——Fat-Tree、Rail-Optimized 与超节点]] 的内容，本篇只需要记住一个判据：节点间链路的可用带宽要按「收敛比折算后的值」来算，不能用端口标称值直接乘端口数。

| 层级 | 介质与形态 | 典型带宽量级 | 谁在共享 | 决定什么 |
| :--- | :--- | :--- | :--- | :--- |
| 卡内 | HBM 到 SM | 每卡 3 TB/s 量级 | 无共享，卡独占 | 单个 kernel 是算力受限还是带宽受限 |
| 卡间 | NVLink 全互联 | 每卡 450~900 GB/s 单向 | 域内对等，无收敛 | 张量并行能开多大、梯度规约能否被隐藏 |
| 卡间（退化） | PCIe 树形 | 每卡 32~64 GB/s 单向 | Switch 上行与 Host Bridge 共享 | 跨域通信的代价、P2P 是否可用 |
| 节点间 | IB NDR / RoCE 400G | 每端口 50 GB/s 单向 | 交换机与收敛比 | 数据并行规模、流水并行级数、检查点写入 |
| 集群出口 | 存储与外部网络 | 与计算网络隔离 | 全体节点 | 训练数据的供给能力，常被忽略的真实瓶颈 |

## 第 5 章 判据表：什么规模的并行会先打穿哪一级

有了三级带宽的量级，接下来要回答的是工程上真正有用的问题：给定模型规模和并行方案，通信开销会不会压过计算。这个问题可以写成一道比值，通信时间与计算时间相比，超过三成就很难靠重叠掩盖，低于一成基本可以忽略。把每种并行策略的单步通信量代进去，**判据表**就出来了。

数据并行的通信量是参数字节数的函数：ring all-reduce 每卡搬运 2S(P-1)/P 字节，P 很大时趋于 2S，也就是说每步通信量与卡数几乎无关、与模型大小成正比，而与 batch 大小无关。这带来一个直接的优化方向：增大全局 batch 让计算时间变长，通信占比就被摊薄。反过来说，小 batch 的数据并行在节点间网络上必然亏，这是「大批量训练」在工程上被反复强调的算术原因，而不是审美偏好。

张量并行相反，它的通信量按层计、消息小、频率高。每一层前向要做一次 all-reduce 或 all-gather，反向要做两次，单条消息的大小约等于 batch × 序列长度 × 隐藏维度 × 字节数。以 batch 4、序列 4096、隐藏 4096、FP16 为例，单条消息约 134 MB，这个尺寸已经不算小，但相比数据并行每步几十 GB 的量级仍低两个数量级；它的麻烦在于频率——几十层乘以前向反向，累计到几十 GB，而且这些消息的时延直接落在关键路径上，几乎没有重叠空间。张量并行的规模上限因此不是带宽算出来的，而是「域内有几张卡」决定的。

流水并行的通信量最小，只有相邻 stage 之间传递激活，单条消息量与张量并行的单条消息相当甚至更小，且时延可以被 micro-batch 的流水掩盖。这也是「流水并行可以跨节点、张量并行不行」这条规则的来源：跨节点的带宽损失对前者可接受，对后者是致命的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  Q1{"单步通信量 ÷ 该级可用带宽<br/>是否超过计算时间的三成"} -->|"是"| Q2{"消息尺寸是否小于<br/>带宽时延积"}
  Q1 -->|"否"| OK["可以重叠隐藏，按当前并行方案继续"]
  Q2 -->|"是，小消息高频"| L["受时延限制<br/>必须留在 NVLink 域内，扩大域或减小并行度"]
  Q2 -->|"否，大消息低频"| B["受带宽限制<br/>可跨节点，但需增大 batch 摊薄或压缩梯度"]
  L --> TP["典型：张量并行、专家并行的域内 all-to-all"]
  B --> DP["典型：数据并行的梯度 all-reduce、检查点写入"]
```

把上面的算术代入一个具体的示例场景，量级关系会更清楚。70 亿参数模型、64 张卡组成 8 节点、节点内 8 卡为 NVLink 域，采用 TP=8、DP=8 的切分，单卡 micro-batch 4、序列长度 4096，全局每步约 100 万 token。计算侧按 6ND 估算前向加反向约 4.2×10^16 FLOP，按 40% 的算力利用率折算，计算时间在 1.7 秒量级。数据并行侧每卡 all-reduce 24.5 GB，节点出口 400 GB/s 由 8 个 rank 共享，通信时间约 0.49 秒；张量并行侧每卡累计约 22 GB，走 NVLink 450 GB/s 约 0.05 秒。两个数字放在一起，数据并行的通信量是张量并行的二十倍以上，而且它跑在慢一个数量级的链路上。如果反过来把 TP=8 拆到两个节点上，那 0.05 秒会变成 0.35 秒以上，同时引入跨节点时延，训练直接失去意义。以上均为示例推算，用于说明量级关系，真实数值取决于框架实现、重叠策略与网络收敛比。

| 并行策略 | 单步通信量（每卡） | 单条消息尺寸 | 发生频率 | 先打穿哪一级 | 规模上限由什么决定 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 数据并行 | 2S(P-1)/P，与 batch 无关 | 数十 GB | 每 optimizer step | 节点间网络，其次集群收敛比 | 模型大小 ÷ 出口带宽，靠增大 batch 摊薄 |
| 张量并行 | 每层 2(N-1)/N × 激活字节 | 百 MB 量级 | 每层前向一次、反向两次 | NVLink 域带宽与时延 | NVLink 域大小，通常是单机 8 卡或机架级域 |
| 流水并行 | B×S×H×字节，微批级 | 十 MB 到百 MB | 每 micro-batch、每 stage 边界 | 节点间时延（可被流水掩盖） | 层数 ÷ 流水级数，跨节点可行 |
| 专家并行（MoE） | all-to-all，按 token 路由 | 与 token 数成正比 | 每层两次 | 节点间网络，最怕不均衡 | 专家分片数，需要高带宽域与负载均衡 |
| 序列并行 / 上下文并行 | 按序列切分的激活交换 | 中小消息，高频 | 每层 | NVLink 域，跨节点代价陡增 | 单卡显存与域内带宽 |

## 第 6 章 拓扑的两层结构：NVLink 域与 NUMA 亲和

带宽算术给的是判据，连通性给的是约束，后者比前者更容易被忽视，因为它不出现在任何规格表里。这里要区分两个层次：卡与卡之间是否处在同一个 NVLink 域，卡与 CPU、内存、网卡之间是否处在同一个 NUMA 节点。前者决定跨卡通信走哪条数据通路，后者决定主机侧的数据搬运是否要多绕一跳。

**NVLink 域（NVLink Domain）**指的是这样一组设备：其中任意两者之间都存在直连的 NVLink 通路，通信不需要经过 PCIe 或网络。单机 8 卡的 NVSwitch 机器是一个域；机架级的 NVL72 把 72 张 Blackwell GPU 放进同一个 NVLink 域，官方博客给出的总带宽是 1 PB/s 量级，这已经不是「比 PCIe 快几倍」的差别，而是把域的概念从单机扩展到了机架。域内通信由 NVSwitch 完成，任意两卡带宽对等；一旦通信跨出域边界，流量就必须经过 PCIe 下行到主机侧或网卡，再回到另一个域，带宽掉到 PCIe 的量级，时延还多出几跳。这就是「同一次 all-reduce，域内与跨域差 7 倍」的物理来源。

判断一台机器有几个域，最直接的工具是 `nvidia-smi topo -m`。它输出一个对称矩阵，行与列都是 GPU，每个格子记录两卡之间的连接方式，矩阵右侧还附带每个 GPU 的 CPU 亲和与 NUMA 亲和信息。官方文档给出的标记含义如下，这一组含义容易记混，值得逐条对上。

| 标记 | 官方定义 | 通俗读法 | 对集合通信的含义 |
| :--- | :--- | :--- | :--- |
| `X` | 自身 | 对角线 | 无意义 |
| `NV#` | 经一组 # 条 NVLink 连接的设备 | 同一 NVLink 域，`#` 是链路条数 | 走 P2P，带宽可达每卡数百 GB/s |
| `PIX` | 只经过一个 PCIe Switch | 同在一个 PCIe 交换芯片下 | 走 PCIe P2P，单向几十 GB/s |
| `PXB` | 经过多个 PCIe Switch，但不经 Host Bridge | 同 CPU 下跨交换芯片 | 走 PCIe P2P，多一跳 |
| `PHB` | 经过 PCIe 与一个 PCIe Host Bridge（通常是 CPU） | 数据要过 CPU 内的桥 | 带宽与延迟都劣于 PXB |
| `NODE` | 经过 PCIe 与同一 NUMA 节点内两个 Host Bridge 之间的互联 | 同一 NUMA 内的远路径 | 不适合承载高频集合通信 |
| `SYS` | 经过 PCIe 与 NUMA 节点间的 SMP 互联（例如 UPI/QPI） | 跨 CPU socket | 最慢的一类路径，需尽量避免 |

`NV18` 这样的标记在 8 卡 NVSwitch 机器上很常见，含义是两卡之间有 18 条 NVLink 绑定；`NV12`、`NV6` 之类则对应不同的链路绑定数，具体以机器实际的 `nvidia-smi topo -m` 输出为准，不要按型号猜。矩阵里一旦出现 `SYS`，说明这两张卡分属两个 CPU socket 且没有 NVLink 直连，把它们放进同一个张量并行组就是在跟硬件作对。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
  subgraph N0["NUMA 0"]
    C0["CPU0 + 本地内存"]
    P0["PCIe Switch 0"]
    G0["GPU0"] --- P0
    G1["GPU1"] --- P0
    N0NIC["NIC0"] --- P0
  end
  subgraph N1["NUMA 1"]
    C1["CPU1 + 本地内存"]
    P1["PCIe Switch 1"]
    G2["GPU2"] --- P1
    G3["GPU3"] --- P1
    N1NIC["NIC1"] --- P1
  end
  P0 ---|"PHB：过 Host Bridge"| C0
  P1 ---|"PHB：过 Host Bridge"| C1
  C0 ---|"SYS：跨 UPI/QPI，带宽降一档"| C1
  G0 -.->|"同一 Switch 下为 PIX"| G1
  G0 -.->|"跨 socket 为 SYS"| G2
```

> [!warning] 三个「域」不要混为一谈
> NVLink 域是带宽域，NUMA 节点是内存与 IO 的亲和域，故障域（例如 Kubernetes 里的 zone）是可用性域。三者可能重合，也可能完全错位：一台 8 卡 NVSwitch 机器可以有两个 NUMA 节点但只有一个 NVLink 域；一个机架级 NVLink 域可以跨多个 NUMA 节点；两个 zone 内部的机器之间可能共享同一个交换机。后文的拓扑感知调度之所以复杂，根源就是这三套边界不是同一套。

## 第 7 章 现场：按序号分卡与 NCCL 的实际建链

理论讲完，落到最常见的一类现场问题。假设一台 16 卡机型由两个 8 卡 NVLink 域组成，域内任意两卡带宽对等，跨域只能走 PCIe。训练脚本以 16 进程启动，rank 0 到 rank 15 按顺序分配给 GPU 0 到 GPU 15，并行方案是 TP=16、DP=1。这个配置在纸面上成立，在硬件上灾难：张量并行的每层 all-reduce 需要全部 16 个 rank 参与，其中一半的通信跨越两个域，带宽从每方向 450 GB/s 掉到 64 GB/s 甚至更低，同时多出跨 NUMA 的时延。按这个带宽差推算，端到端吞吐通常只有「域内 8 rank 张量并行加两路数据并行」的三分之一左右。

这类问题的隐蔽之处在于它**不报错**。程序正常运行、loss 正常下降、显存占用正常，只有吞吐低。要确认根因，得让集合通信库把自己的拓扑判断和建链决策打出来。NCCL 的调试接口是几个环境变量，官方文档对每个变量都有明确定义。

| 环境变量 | 官方作用 | 现场怎么用 |
| :--- | :--- | :--- |
| `NCCL_DEBUG` | 设置日志级别，`INFO` 打印初始化与建链信息 | 判断是否走了 P2P、走了哪条 NET 路径 |
| `NCCL_DEBUG_SUBSYS` | 按子系统过滤，默认 `INIT,BOOTSTRAP,ENV` | 加 `GRAPH` 看拓扑检测与图搜索，加 `NET` 看网络路径 |
| `NCCL_TOPO_DUMP_FILE` | 把拓扑检测结果导出为 XML，内容是当前 NVLink 域 | 多机训练时每台机器导一份，用来核对域划分 |
| `NCCL_TOPO_FILE` | 在检测前加载一个 XML 拓扑文件 | 官方默认会尝试加载 `/var/run/nvidia-topologyd/virtualTopology.xml`，MIG 场景下这个文件很关键 |
| `NCCL_P2P_DISABLE` | 禁用 P2P，退回共享内存或网络 | 只作为验证手段，不要当作修复手段 |
| `NCCL_P2P_LEVEL` | 设置 P2P 允许的路径层级 | 排查「P2P 被系统配置禁掉」时的定位项 |
| `NCCL_NETDEVS_POLICY` | 网络设备选择策略 | 多网卡机器上确认是否按 rail 选对了网卡 |

一个典型的取证流程如下，顺序建议按「先看硬件拓扑，再看库的判断，最后看实际建链」推进。

```bash
# 1. 先确认每台机器的物理拓扑与 NUMA 亲和，区分 NVLink 域与 CPU socket
nvidia-smi topo -m

# 2. 让 NCCL 打印初始化与图搜索，并把拓扑导出来对照
export NCCL_DEBUG=INFO
export NCCL_DEBUG_SUBSYS=INIT,GRAPH
export NCCL_TOPO_DUMP_FILE=/tmp/nccl_topo_$(hostname).xml

# 3. 跑一个最小规模的集合通信，只验证建链不验证性能
#    单进程多卡时，NCCL 会自行按可见设备构建设备间拓扑
python -c "import torch, torch.distributed as d; print(torch.cuda.device_count())"
```

导出的 XML 里能看到设备列表、链路类型与带宽估计，多机训练时它描述的是单机拓扑，这一点官方文档说得很明确：`NCCL_TOPO_DUMP_FILE` 产出的文件描述的是 NVLink 域的拓扑，在多机 NVLink 系统上不能直接拿去喂给 `NCCL_TOPO_FILE`，必须先裁剪成单机部分。这条说明反过来说明了一个常被误用的做法：把某台机器的 dump 文件复制到所有机器再统一加载，看起来让拓扑「一致」了，实际上是在用一个可能错误的拓扑假设覆盖库的真实检测结果，跨域问题只会更隐蔽。

日志里要抓的关键信息有几类。`via P2P` 说明该通道走的是卡间直连，`via SHM` 说明走了主机内存共享，`via NET/IB` 或 `via NET/Socket` 说明走了网络；同一组 rank 之间如果部分通道走 P2P、部分走 SHM 或 NET，说明域边界正好切在这组 rank 中间。通道的 ring 与 tree 构建顺序同样值得看，因为 NCCL 建 ring 时会尽量把相邻通道放在同一域内，一旦 ring 被切成交替跨域的形状，环上最慢的那一跳就决定了整体速度。以上述 16 卡场景为例，若日志显示 TP 组内的通道一半是 P2P、一半是 SHM，就已经能定位到域划分与 rank 映射错配，无需再逐层 profile。

```text
# 日志形态示意（非真实输出，仅说明该看哪些字段）
NCCL INFO Channel 00/16 : 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15
NCCL INFO via P2P/direct pointer  (域内相邻 rank)
NCCL INFO via SHM               (跨域退回主机内存)
NCCL INFO NET/IB : Using [0]mlx5_0:1/RoCE
```

> [!note] 修的是映射，不是库
> 看到跨域建链之后，处置方向不是调 NCCL 参数，而是改 rank 到设备的映射与并行切分：让张量并行组落在同一个 NVLink 域内，让数据并行组去承担跨节点通信，必要时用 `CUDA_VISIBLE_DEVICES` 或框架的 device mesh 显式指定每个 rank 的落点。NCCL 的自动拓扑检测已经足够好，它缺的是使用者的意图声明。

## 第 8 章 CPU 侧的三个坑

GPU 的账算清之后，主机侧还有一层同样容易算错。GPU 与 CPU、内存之间的通路遵循 NUMA 规则：每张卡在物理上挂在某颗 CPU 的 PCIe 根复合体下，访问本地内存与远端内存的代价不同。训练任务的瓶颈常常不在 GPU 之间，而在数据加载与主机到设备的搬运上，这一层出问题的形态有三类。

第一类是绑定的 CPU 核与 GPU 不在同一个 NUMA 节点。数据加载线程被绑定到 GPU 另一侧的 CPU 上，线程访问的内存、写入的 pinned buffer 都在远端 NUMA，PCIe 的 DMA 路径要多绕一次 SMP 互联。表现是 GPU 利用率周期性地掉坑、数据加载时间抖动变大，但 GPU 计算内核本身的耗时没有变化。用 `nvidia-smi topo -m` 输出右侧的 CPU 亲和列与 `numactl --hardware` 对照，能立刻看出绑核是否绑反。

第二类是内存分配不在本地 NUMA。Linux 的内存分配遵循**首次触碰（first touch）**原则，线程在哪颗 CPU 上首次写某一页内存，这一页就落在哪个 NUMA 节点。若数据加载线程绑在 CPU0 而 GPU 挂在 CPU1 下，所有 pinned buffer 都落在远端内存，DMA 读取要走跨 socket 互联，带宽按代际不同会掉三到五成。这类问题在容器里更隐蔽，因为容器的 cpuset 可能已经把进程限制在了与 GPU 不同侧的核上。

第三类是 `numactl` 与 cgroup cpuset 打架。`numactl --cpunodebind` 与 `--membind` 通过 `sched_setaffinity` 与 `set_mempolicy` 生效，而 cgroup 的 **cpuset 控制器**会进一步限制任务可用的 CPU 与内存节点：任务最终能跑的 CPU 是两者交集，可用的内存节点是 cpuset.mems 与进程 mempolicy 的交集。当容器被 cpuset 限定在 NUMA1、而启动脚本里写着 `numactl --cpunodebind=0 --membind=0` 时，命令行要么直接报错，要么亲和性被钳回 cpuset 允许的范围，脚本作者以为绑定生效了，实际运行在另一侧。验证方式是看进程的实际状态，而不是看命令行参数。

```bash
# 看机器拓扑与每个节点的 CPU、内存
numactl --hardware

# 看容器或进程实际可用的 CPU 与内存节点（cgroup v2 路径）
cat /sys/fs/cgroup/cpuset.cpus.effective
cat /sys/fs/cgroup/cpuset.mems.effective

# 看某个进程真正的亲和性与内存节点，而不是看启动命令
grep -E 'Cpus_allowed_list|Mems_allowed_list' /proc/<pid>/status

# 看进程级内存分布，确认有没有远端分配
numastat -p <pid>
```

| 坑 | 现象 | 校验手段 | 处置方向 | 绑得过紧的代价 | 绑得过松的代价 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 绑核跨 NUMA | GPU 利用率周期性掉坑，数据加载抖动 | `nvidia-smi topo -m` 的 CPU 亲和列对照 `numactl --hardware` | 按 GPU 所在 NUMA 绑定核 | 负载不均衡，某些核排队 | 线程漂移到远端 NUMA，带宽掉档 |
| 内存不在本地 | DMA 带宽低于预期，pinned 拷贝慢 | `numastat -p` 看远端分配比例 | `--membind` 或调整首次触碰线程 | 内存容量受限，可能 OOM | 远端分配无声发生，难以察觉 |
| numactl 与 cpuset 冲突 | 绑定不生效或启动即报错 | `/proc/<pid>/status` 与 `cpuset.*.effective` | 由调度器统一分配，脚本不再自行绑定 | 与平台调度策略冲突，容器被反复驱逐 | 无隔离，多租户互相干扰 |

> [!warning] 容器里的 NUMA 是平台给的，不是脚本要的
> 在 Kubernetes 里，NUMA 对齐主要靠 kubelet 的 Topology Manager 与 CPU Manager 配合设备的 topology hint 完成，容器内再叠一层 `numactl` 往往是在跟平台的分配结果作对。要么由平台统一负责，要么在 Pod 启动前用 initContainer 校验，不要让两套绑核逻辑同时生效。

## 第 9 章 GPU 型号差异对使用方式的约束

前文的算术默认了「卡是同一种卡」，但集群里真正要处理的机型往往混杂。型号差异不只是快慢，它会改变一张卡能不能参与某种并行、能不能被切分、能不能长跑。这里只讲结构性差异，不列规格表，因为具体的显存容量、算力与带宽数字随型号、随版本、随散热形态变化，以对应厂商文档为准。

第一类差异是有无 NVLink。带 NVLink 的数据中心训练卡单机自成一个高带宽域，能承载张量并行；没有 NVLink 的 PCIe 卡之间只能走 PCIe，甚至部分消费级型号在驱动层面限制 P2P 支持，卡间通信要退回主机内存中转。这类卡放进集群后适合跑单卡推理、数据并行里的小模型微调，或者作为 CPU 侧的补充算力，不适合作为张量并行的成员。把两类卡混在同一台机器上做同一个并行组，等于让整个组按最慢的那条链路跑。

第二类差异是有无 **MIG（Multi-Instance GPU）** 能力。MIG 把一张卡切成若干隔离实例，各自拥有独立显存与算力切片、独立错误隔离。它改变的不只是调度粒度，还改变了拓扑：切分之后的实例之间不再具备完整卡那样的 P2P 能力，NCCL 需要的拓扑信息由厂商的拓扑守护进程生成一个虚拟拓扑文件，官方文档给出的默认路径是 `/var/run/nvidia-topologyd/virtualTopology.xml`，`NCCL_TOPO_FILE` 在检测前会尝试加载它。这意味着 MIG 场景下若拓扑文件缺失或过期，集合通信库看到的设备关系可能是错的。MIG 的切分方式与隔离强度属于 [[04 GPU 调度——Device Plugin、MIG 与共享方案]] 的内容，本篇只强调一点：MIG 会改变 NVLink 域的形态，拓扑假设要跟着改。

第三类差异是有无 ECC。ECC 开启时会占用一部分显存做校验，可用容量略低于标称值，纠错本身对训练吞吐的影响通常可以忽略，但在需要精确定容的调度场景里，按标称显存规划 Pod 会持续出现「差一点点放不下」的失败。部分消费级型号不提供 ECC 或默认关闭，长跑训练遇到可纠正错误的概率随之上升，这类卡更适合短期实验而不是长时间训练。

第四类差异是功耗与降频行为，它最容易在长跑中被误判成「机器变慢」。同一张卡在不同散热条件与供电条件下能维持的频率不同，降频原因可以在 `nvidia-smi` 的性能查询里看到，`-q -d PERFORMANCE` 会打印出一组降频原因标志位。常见的几类原因及其含义如下表，具体字段与取值以对应驱动版本的输出为准。

| 降频原因标志 | 含义 | 现场判断 | 处置方向 |
| :--- | :--- | :--- | :--- |
| `Idle` | 空闲降频 | GPU 利用率低，不是问题 | 忽略，或排查数据供给 |
| `Applications Clocks Setting` | 应用时钟锁定生效 | 有人显式设置了频率上限 | 确认是否符合预期 |
| `SW Power Cap` | 软件功耗墙触发 | 触到 TDP 上限，算力被压 | 检查机房供电与整机功耗策略 |
| `HW Slowdown` | 硬件保护性降频 | 供电或温度异常，风险最高 | 立刻查温度、供电与散热 |
| `HW Thermal Slowdown` | 硬件过温降频 | 进风温度或风道问题 | 查机柜风道与风扇策略 |
| `HW Power Brake Slowdown` | 外部电源制动信号 | 整机功率被外部压制 | 查机柜 PDU 与整机功率封顶 |
| `SW Thermal Slowdown` | 软件温控降频 | 温度接近阈值，提前降频 | 调整风扇曲线或环境温度 |
| `Sync Boost` | 多卡同步降频 | 组内某卡拖慢全体 | 定位慢卡，检查是否单卡异常 |

> [!note] 型号差异要写进调度判据
> 把「有无 NVLink」当成机型标签写进节点选择条件，把「有无 MIG」当成资源类型写进配额，这些都不是配置洁癖。调度器如果不区分机型，最终一定会出现张量并行组被拆到不同机型上的事故，而这类事故在指标上表现为「某些任务莫名慢」，很难归因。

## 第 10 章 拓扑感知在 Kubernetes 上落地

前面的判据都成立在单机视角下，集群视角下还要把它们翻译成 Kubernetes 能理解的语言。这里有一个**根本性的错配**：GPU 的拓扑是硬件事实，而 Kubernetes 的调度单位是节点与资源数量。要让调度器做出拓扑正确的决策，至少需要三方配合，缺任何一方，拓扑信息都传不到决策点。

第一方是**节点标签**，负责把硬件的静态属性写进节点对象。社区的事实标准做法是用 Node Feature Discovery（NFD）采集硬件特征并打标，GPU 场景下通常由 GPU Operator 一并部署 GPU Feature Discovery，产出形如 `nvidia.com/gpu.product`、`nvidia.com/mig.capable` 之类的标签，用于区分机型与能力。这类标签的键名与取值随 Operator 版本演进，编写节点亲和规则时应以对应版本文档为准。Kubernetes 自身定义了一批 well-known 标签，例如 `topology.kubernetes.io/region` 与 `topology.kubernetes.io/zone`，它们描述的是云上的地域与可用区，属于故障域与网络域的范畴，与 NVLink 域不是一回事。把它们当成拓扑依据会犯一个典型错误：同一个 zone 内的两台机器之间，卡与卡是走网络通信的，zone 标签并不能保证任何带宽关系。

第二方是 **device plugin**，负责把节点上的加速器资源回报给 kubelet 并参与分配。它会按资源名上报可用数量，例如 `nvidia.com/gpu`，MIG 场景下按实例规格上报不同的资源名；更关键的是它注册的 topology hint，会告诉 kubelet 每个可分配设备在 NUMA 上的位置。device plugin 的局限在于粒度：它能表达「这个节点有几张卡、每张卡挂在哪」，但不能表达「哪几张卡在同一个 NVLink 域」。这个信息在节点内部由集合通信库自行检测，在调度侧只能通过节点级标签间接近似。

第三方是**调度器插件**，负责把标签与资源数量变成落点决策。原生调度器能做的典型动作是用 `nodeAffinity` 与 `nodeSelector` 按机型标签筛节点，用 `topologySpreadConstraints` 把同一任务的副本打散到不同故障域。训练任务的特殊需求——整组同时启动、GPU 落点与 NVLink 域匹配、NUMA 对齐——通常需要扩展插件，这正是 Volcano、Kueue 这类调度器存在的理由，其队列与 Gang 语义属于 [[05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue]] 的内容。节点内部的对齐还有一个不常被提起的参与者：kubelet 的 Topology Manager，它按 scope 与 policy 收集各设备的 topology hint 并在 Pod 准入时做对齐决策，常见策略有 `none`、`best-effort`、`restricted`、`single-numa-node` 四档，越往后对齐越严格、Pod 被拒绝的概率越高。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
  participant U as 训练任务
  participant S as 调度器插件
  participant K as kubelet
  participant D as device plugin
  participant C as NCCL
  U->>S: 声明 GPU 数量、机型偏好、Gang 语义
  S->>S: 按 NFD/GFD 标签筛节点，按 zone 打散
  S->>K: 绑定 Pod 到节点
  K->>D: 请求分配设备
  D-->>K: 返回设备 ID 与 topology hint
  K->>K: Topology Manager 按 policy 做 NUMA 对齐
  K-->>U: 容器启动，可见设备确定
  U->>C: 启动集合通信
  C->>C: 自行检测 NVLink 域并建链
```

从这条链路可以看出拓扑感知的边界：调度器能保证「这个 Pod 落在有 8 张同型号卡的节点上」，kubelet 能保证「这些设备的 NUMA 与 CPU 对齐」，但「rank 到卡的映射是否落在同一 NVLink 域」最终由训练框架与集合通信库决定，平台能做的是提供稳定的设备可见性，让框架的默认映射不至于错位。因此一个务实的做法是：节点级用标签做机型隔离与故障域打散，Pod 级用 Topology Manager 做 NUMA 对齐，进程级用框架的 device mesh 或环境变量做域内映射，三层各管一段，不指望任何单层解决全部问题。

把这些机制串起来的最小可用配置长什么样，可以看下面这个片段。它做三件事：按机型标签筛选节点、按 zone 把同一作业的多个 Pod 打散、用 Gang 语义要求整组同时启动。字段名与取值范围以对应版本的 Volcano 与 Kubernetes 文档为准，这里只示意组合方式。

```yaml
# 训练作业的关键片段：机型筛选 + 故障域打散 + 整组同时启动
apiVersion: batch.volcano.sh/v1alpha1
kind: Job
metadata:
  name: train-7b-tp8
spec:
  minAvailable: 8
  schedulerName: volcano
  tasks:
    - name: worker
      replicas: 8
      template:
        spec:
          affinity:
            nodeAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
                nodeSelectorTerms:
                  - matchExpressions:
                      # 机型标签由 GPU Feature Discovery 产出，键名以对应版本为准
                      - key: nvidia.com/gpu.product
                        operator: In
                        values: ["<机型标签值>"]
          topologySpreadConstraints:
            - maxSkew: 1
              topologyKey: topology.kubernetes.io/zone
              whenUnsatisfiable: ScheduleAnyway
              labelSelector:
                matchLabels:
                  job-name: train-7b-tp8
          containers:
            - name: worker
              image: <训练镜像>
              resources:
                limits:
                  nvidia.com/gpu: "8"
```

配置层面的三个动作各有各的代价，值得在评审时逐项确认。机型筛选保证同型号，代价是可调度节点变少；zone 打散降低同时故障的概率，代价是可能牺牲局部带宽（网络距离变长）；Gang 语义保证整组启动，代价是碎片化时任务排队时间变长。三者都不是免费的，按任务规模选择适用的组合即可。

| 参与方 | 提供什么 | 能表达什么 | 不能表达什么 | 典型失败模式 |
| :--- | :--- | :--- | :--- | :--- |
| 节点标签（NFD/GFD） | 硬件静态属性、故障域标签 | 机型、MIG 能力、zone/region | NVLink 域边界、卡间链路数 | 把 zone 当带宽域用 |
| device plugin | 资源数量、设备 ID、topology hint | 节点内有几张卡、每卡挂哪个 NUMA | 哪些卡在同一 NVLink 域 | 只按数量分配，跨域 |
| 调度器插件 | 落点决策、Gang、打散与装箱 | 整组启动、机型筛选、故障域打散 | 进程内的 rank 映射 | 组内落点跨机型 |
| kubelet Topology Manager | NUMA 对齐决策 | CPU、内存、设备同节点 | 卡与卡之间的链路关系 | 策略过严导致 Pod 无法准入 |

> [!info] 什么时候不需要拓扑感知调度
> 单卡任务、纯数据并行的小模型微调、以及推理服务，大多不需要拓扑感知调度，把它们也套上严格的 NUMA 策略只会降低集群装箱率。拓扑感知的价值随单任务占用的卡数增长而增长，8 卡以内的任务用节点标签加简单亲和就够，跨节点的大规模训练才值得引入 Gang 与拓扑插件。这个取舍本身就是一次成本核算，而不是技术先进性排序。

## 第 11 章 反例、边界与算例复盘

把三个在现场反复出现的错误摆出来对照，比再讲一遍原理有用。这三个反例的共同点是：配置都合法、程序都不报错、指标上都只是「慢」，而根因都在**拓扑假设**与实际硬件不一致。

### 11.1 反例一：按序号分卡

第一个反例在第 7 章已经出现过一次，这里补它的成因。训练框架默认用 `LOCAL_RANK` 顺序映射本机可见的 GPU，而 `nvidia-smi` 看到的序号顺序是按 PCI 总线枚举的，两者在单域机器上没有区别，在双域或多域机器上却可能恰好把同一个张量并行组切成两半。更麻烦的是容器的 `CUDA_VISIBLE_DEVICES` 会重排编号，让「看到的 GPU0」与「物理上的 GPU0」不是同一张卡，日志里打印的 rank 落点在两个层面上都失去意义。

```bash
# 先看物理拓扑：哪些卡的格子是 NV 开头，哪些是 SYS
nvidia-smi topo -m

# 再看容器给进程的真实设备顺序
echo "$CUDA_VISIBLE_DEVICES"
nvidia-smi --query-gpu=index,pci.bus_id,name --format=csv

# 修正方式：按域分组重排可见设备，让同一 TP 组的 rank 落在同一域
export CUDA_VISIBLE_DEVICES=0,1,2,3,4,5,6,7
# 若物理域是 0-3 与 4-7，则 TP=4、DP=4 的映射应写成
# rank 0-3 -> GPU 0-3（域 A），rank 4-7 -> GPU 4-7（域 B）
```

修复的关键不是把 rank 顺序改对，而是让并行组的划分与域边界对齐。做法有两种：一种是由平台把每个域内的卡固定成一个资源池，Pod 申请时一次拿满一个域；另一种是在框架层显式构造 device mesh，把张量并行的维度限制在域内。两种做法都需要「先知道域在哪」这个前提，而域边界只能从 `nvidia-smi topo -m` 或 NCCL 的拓扑 dump 里读出来。

### 11.2 反例二：NUMA 绑核绑反

第二个反例是绑核绑反。脚本里写着 `numactl --cpunodebind=0 --membind=0`，而 GPU 挂在 CPU1 下面，于是数据加载线程在 CPU0 上跑、pinned buffer 分配在 NUMA0、DMA 从 NUMA1 的 PCIe 根复合体去读远端内存。这个错误不会让训练失败，只会让 GPU 利用率曲线出现规律性的凹陷，且凹陷周期与数据加载批次一致。

排查顺序建议从结果往原因倒推：先用 `nvidia-smi topo -m` 确认每张卡的 CPU 亲和，再用 `numactl --hardware` 确认 CPU 与内存节点的对应，接着用 `/proc/<pid>/status` 里进程实际生效的 `Cpus_allowed_list` 与 `Mems_allowed_list` 判断绑核是否被 cpuset 钳制，最后用 `numastat -p` 看内存是否真的落在本地节点。四步里任何一步只看命令行而**不看进程实际状态**，都会得出错误结论。

```bash
# 卡挂在哪颗 CPU 下
nvidia-smi topo -m | awk 'NR<=2 || /GPU[0-9]/'

# 那颗 CPU 对应哪个 NUMA 节点
numactl --hardware | sed -n '1,12p'

# 进程实际生效的绑定，而不是命令行声明的绑定
grep -E 'Cpus_allowed_list|Mems_allowed_list' /proc/$(pgrep -f train.py | head -1)/status

# 内存分布，远端比例高说明首次触碰落在了错的一侧
numastat -p $(pgrep -f train.py | head -1)
```

### 11.3 反例三：把 PCIe 拓扑当 NVLink 用

第三个反例是把「卡都装在一台机器里」当成「卡都在一个高带宽域里」。PCIe 标卡机上，8 张卡确实同机，但它们分属两颗 CPU、四组 PCIe Switch，两卡之间的路径可能是 `PIX`、`PXB`、`PHB` 或 `SYS`，容量与延迟各不相同。在这种机器上开 TP=8，集合通信的环上会出现多条不同等级的路径，整体速度被最慢的一条拖住；更糟的是这一现象与「NVLink 机器上 TP=8 跑得很好」的经验直接冲突，导致排障方向被带偏。

识别方法同样是看 topo 矩阵：如果矩阵里互相标记为 `NV#` 的只有 4 张卡，其余格子是 `SYS` 或 `PHB`，那这台机器就不是 8 卡全互联，TP 的上限应该压到 4 甚至 2。此时合理的方案是改用数据并行加更小的张量并行，或者把模型切分方案换成流水并行，而不是继续在 PCIe 上硬撑张量并行。

### 11.4 三道除法的算例汇总

把全文的关键比值收在一张表里，便于对着自己的机器做快速估算。表中所有数值均为量级或示例推算，不作为验收指标。

| 比值 | 量级 | 怎么算出来的 | 工程含义 |
| :--- | :--- | :--- | :--- |
| 卡内：算力 ÷ HBM 带宽 | 约 300 FLOP/Byte | 千 TFLOPS 级算力 ÷ 3 TB/s 级显存带宽 | 算术密度低于此值的内核受带宽限制 |
| 卡间：NVLink ÷ PCIe | 7 倍到 14 倍 | 每卡 900 GB/s 双向 ÷ PCIe Gen5 128 GB/s 双向 | 跨域一次，通信时间至少放大 7 倍 |
| 节点内总和 ÷ 节点出口 | 约 18 倍 | 8×900 GB/s ÷ 8×50 GB/s | 数据并行是唯一适合跨节点的高频通信 |
| 张量并行 ÷ 数据并行通信量（示例） | 约 1:20 | 2S(P-1)/P 对比逐层激活规约累计 | 张量并行留在域内，数据并行承担跨节点 |
| 小消息时延约束 | 百 MB 以下消息以时延为主 | 带宽时延积折算 | 高频小消息不能靠扩带宽解决 |
| MIG 切分后的域 | 由完整卡降为实例级 | 厂商虚拟拓扑文件描述 | 拓扑假设必须按实例重算 |

### 11.5 适用边界

带宽算术与拓扑判据有明确的适用前提，超出前提就不该硬套。第一，它假设任务占用的卡数超过单卡能力，单卡或双卡任务根本不存在卡间带宽问题，套用拓扑优化只增加复杂度。第二，它假设硬件拓扑是静态的，MIG、GPU 共享、动态切分都会改变域的形态，此时旧结论失效，需要按新的实例边界重新算。第三，它假设并行方案可调，若模型结构或框架限制死了切分方式，拓扑优化的空间只剩落点选择，能做的事非常有限。第四，它假设故障域与带宽域可以同时优化，而实际上两者常常冲突：为了打散故障域把同一任务拆到多台机器，就要接受跨节点通信的代价。既然有利有弊才需要决策，那么每引入一层拓扑感知，都该先回答它换来了多少吞吐、付出了多少调度复杂度与装箱损失。

### 11.6 一份可执行的核对清单

把全文压缩成一份上线前可以逐条打勾的清单，顺序按「先硬件、再映射、最后平台」排列。清单本身不解决问题，它的作用是让每个判断都有据可查，而不是靠对机器型号的记忆。

1. 用 `nvidia-smi topo -m` 输出确认域边界：`NV#` 覆盖哪些卡，`SYS` 出现在哪些格子之间。
2. 用 `nvidia-smi topo -mp` 确认每张卡与网卡的对应关系，特别是 rail 是否与卡的序号对齐。
3. 用 `numactl --hardware` 与 topo 的 CPU 亲和列，确认每张卡对应的 CPU 与内存节点。
4. 在容器里核对 `CUDA_VISIBLE_DEVICES` 与物理序号是否一致，避免重排导致的映射错位。
5. 让并行组的划分与域边界对齐，张量并行不跨域、数据并行承担跨域通信。
6. 用 `NCCL_DEBUG=INFO` 加 `NCCL_DEBUG_SUBSYS=INIT,GRAPH` 验证建链，确认关键通道走 P2P 而不是 SHM 或 NET。
7. 用 `NCCL_TOPO_DUMP_FILE` 导出拓扑，与调度侧假设的域形状逐台核对。
8. 核对节点标签是否覆盖机型与能力，Gang 语义与故障域打散策略是否与任务规模匹配。

## 结语

三级带宽的比值不是一堆规格数字的罗列，而是一套可以随身携带的估算工具：卡内的比值回答哪个算子该往哪个方向优化，卡间的比值回答张量并行能开多大、跨域值不值，节点间的比值回答哪些通信必须留在机内。拓扑之所以是性能前提而不是部署细节，是因为它决定了这些比值在当前机器上的实际取值，而规格表只给出理想值。同代硬件里 NVLink 与 PCIe 的差距、节点内外带宽的差距都不会自行消失，工程上能做的是承认边界、把通信放在带宽足够的那一级，并把这种判断固化成调度与映射规则；至于具体到某一代硬件该开多大的并行、该不该上超节点，还要结合集群规模、故障率与预算一起权衡，因地制宜才不至于把某一代的经验当成通例。

## 参考资料

1. NVIDIA H100 Tensor Core GPU 产品规格页，NVLink 与显存带宽标称值：[https://www.nvidia.com/en-us/data-center/h100/](https://www.nvidia.com/en-us/data-center/h100/)
2. NVIDIA 技术博客，GB200 NVL72 与第五代 NVLink、单域 72 GPU 的带宽口径：[https://developer.nvidia.com/blog/nvidia-gb200-nvl72-delivers-trillion-parameter-llm-training-and-real-time-inference/](https://developer.nvidia.com/blog/nvidia-gb200-nvl72-delivers-trillion-parameter-llm-training-and-real-time-inference/)
3. NVIDIA nvidia-smi 官方文档，`topo -m` 与 `topo -mp` 的标记定义：[https://docs.nvidia.com/deploy/nvidia-smi/index.html](https://docs.nvidia.com/deploy/nvidia-smi/index.html)
4. NCCL 环境变量官方文档，`NCCL_DEBUG`、`NCCL_DEBUG_SUBSYS`、`NCCL_TOPO_FILE`、`NCCL_TOPO_DUMP_FILE` 的定义与默认值：[https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html)
5. NVIDIA GPU Operator 文档，NFD 与 GPU Feature Discovery 的节点标签机制：[https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/index.html](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/index.html)
6. NVIDIA MIG 用户指南，实例切分与虚拟拓扑：[https://docs.nvidia.com/datacenter/tesla/mig-user-guide/](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/)
7. Kubernetes 文档，拓扑感知的调度与拓扑分布约束：[https://kubernetes.io/docs/concepts/scheduling-eviction/topology-aware-scheduling/](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-aware-scheduling/)
8. Kubernetes 文档，Topology Manager 的策略与 scope：[https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/](https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/)
9. Kubernetes 文档，well-known 标签与注解（含 region、zone 标签）：[https://kubernetes.io/docs/reference/labels-annotations-taints/](https://kubernetes.io/docs/reference/labels-annotations-taints/)
10. Linux man-pages，`numactl` 的绑定选项与 mempolicy 行为：[https://man7.org/linux/man-pages/man8/numactl.8.html](https://man7.org/linux/man-pages/man8/numactl.8.html)
11. Linux 内核文档，cgroup v2 的 cpuset 控制器与 `cpuset.cpus.effective`、`cpuset.mems.effective`：[https://docs.kernel.org/admin-guide/cgroup-v2.html](https://docs.kernel.org/admin-guide/cgroup-v2.html)
12. Node Feature Discovery 项目，硬件特征标签的采集机制：[https://github.com/kubernetes-sigs/node-feature-discovery](https://github.com/kubernetes-sigs/node-feature-discovery)

---

> [!note] 思考题
> 1. 如果你的集群里同时存在 NVLink 全互联机器和 PCIe 标卡机，你会用哪几个标签把它们分开，并让调度器在不知情的情况下也能正确落点？
> 2. 数据并行的通信量与 batch 大小无关，增大 batch 能摊薄通信占比，但大 batch 会带来收敛问题。这个矛盾在你的场景里应该往哪一侧倾斜？
> 3. 超节点把 NVLink 域扩到机架级，代价是故障域也随之扩大。你愿意为更大的域接受多大的故障影响面？
> 4. MIG 把一张卡切成多个实例后，张量并行的域假设就变了。什么规模的任务在 MIG 上做并行仍然划算？
> 5. 拓扑感知调度能提升吞吐，但会降低装箱率。你会用哪个指标来判断这笔交易是否值得？
