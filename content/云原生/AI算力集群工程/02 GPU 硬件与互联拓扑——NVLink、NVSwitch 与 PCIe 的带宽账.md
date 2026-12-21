---
title: "02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账"
date: 2026-12-16
tags: [GPU, 性能优化, 分布式系统, 网络]
keywords: [NVLink, NVSwitch, NVLink Domain, PCIe, NCCL, NUMA, nvidia-smi topo, MIG, Topology Manager, 张量并行]
aliases: [GPU硬件与互联拓扑, NVLink与PCIe带宽账, nvidia-smi topo读法]
---

# 02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账

**摘要：**

同一批加速卡、同一份训练代码、同一个 world size，仅仅换了一种 rank 到物理 GPU 的映射顺序，端到端吞吐就能跌去三成甚至三分之二。这类静默掉速从不报错，根源也不在框架 Bug，而在三道刻在硬件走线里的除法。本文承接上一篇的五层集群坐标，先用 8 卡对照实验引出卡内、卡间与节点间三级带宽的物理鸿沟：从 Hopper 约 295 FLOP/Byte 的机器平衡点、算子融合访存微账与 FP8 翻倍效应，算到 NVLink 与 PCIe Gen5 的 7 至 14 倍差距、NVSwitch 全互联与 PCIe 树形拥塞，以及单机 7.2 TB/s 卡间总带宽与 400 GB/s 节点出口之间的 18 倍收敛落差；随后拆解 Ring All-Reduce 两阶段搬运公式，把数据并行、张量并行、流水并行、专家并行与序列并行放进同一张算账表，用 64 卡 70B 示例推演出「张量并行不出域、数据并行跨节点」的物理必然；接着手把手拆解 `nvidia-smi topo -m` 与 `-mp` 的七种标记、`NCCL_DEBUG` 与 `NCCL_TOPO_DUMP_FILE` 建链取证流程，复盘按序号分卡、NUMA 绑核与 cgroup v2 `cpuset` 冲突以及把 PCIe 误当 NVLink 使用三个典型反例，阐明 GPU 型号降频标志与 MIG 虚拟拓扑限制，最终给出 Kubernetes 下节点标签、Device Plugin、调度器插件与 Topology Manager 四档策略的协同配置、适用边界、速查口诀及八项上线核对清单。

## 一场不改连线的对照实验：三道除法决定集群上限

今天我和你分享的主题是：GPU 硬件与互联拓扑里的带宽账，以及怎么把物理连线的约束真正读懂并落实到分布式训练和 Kubernetes 调度中。

在上一篇文章 [[云原生/AI算力集群工程/01 AI 算力集群全景——从单卡到千卡的工程层次|AI 算力集群全景]] 中，我为你搭起了从 L1 到 L5 的五层坐标，也给出了 `450 : 64 : 50` 这组单向三级带宽比。

不过，很多工程师在实际调优时，还是会把「张量并行不跨机」「流水并行可以跨机」「大批量数据并行更划算」这些规则当成前人传下来的经验口诀去死记硬背。

为了打破这种死记硬背，我们不妨先看一场真实世界里随时都能复现的对照实验。

假设你面前摆着一台 8 卡服务器，跑着同一份 70 亿参数大模型的训练脚本，`world_size` 死死固定为 `8`，物理光纤和主板插槽一根都没动过。

第一轮，你把并行策略设成 `8` 路数据并行（DP=8），每秒吞吐的词元数量轻轻松松跑出一个漂亮的基准值；第二轮，你把策略改成 `8` 路张量并行（TP=8），结果单卡显存不仅没有占得更松快（反而因为激活通信缓冲与重排开销变高），吞吐直接掉了一半以上；第三轮，在一台双域 16 卡机型上，你仅仅把 rank 到物理 GPU 的映射顺序从「按 PCI 序号硬排」改成了「按 NVLink 域边界对齐」，端到端速度瞬间又弹回了将近三倍。

为什么代码逻辑一字没改、硬件一根线没拔，性能却能坐过山车一样大起大落呢？

答案其实就藏在硬件拓扑背后那三道再朴素不过的除法里：**拓扑从来不是部署完成后再顺手优化的细节，它从机箱通电的那一刻起就是决定分布式系统性能上限的物理前提。**

在动笔算第一道除法之前，我们先回顾一段十年的硬件演进剪刀差。

2014 年，NVIDIA 第一代 NVLink 把单条链路每个方向的带宽做到了 `20 GB/s` 量级；到了 2022 年 Hopper 架构的第四代 NVLink，官方规格页标注的每卡 GPU 间互联带宽已经飙升到 `900 GB/s`（双向聚合）；再到 2024 年 Blackwell 架构的第五代 NVLink，同一个数字直接翻倍到了 `1.8 TB/s`，官方博客甚至明确点出它相当于 PCIe Gen5 的 `14 倍`。

可同一段十年时间里，通用总线 PCIe 从 Gen3 演进到 Gen5，`x16` 通道的双向聚合带宽却只从 `32 GB/s` 涨到了 `128 GB/s`。

两条斜率完全不在一个维度上的曲线放在一起，已经把未来十年的系统架构方向画得明明白白：指望靠通用 PCIe 总线把越来越多的高性能加速卡硬拼成一个统一计算池，在每一个新代际上都只会比上一代更不现实。

接下来，我就把决定卡内、卡间与节点间行为的这三级带宽结构先画成一张总图，后面每一节的算账和排障都会精确落回到图中的某一条边上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph L3["第三级：节点间网络（Scale-Out）"]
        NA["节点 A"] ---|"IB NDR / RoCEv2 单端口<br/>约 50~100 GB/s（单向）"| NB["节点 B"]
    end
    subgraph L2["第二级：节点内卡间（Scale-Up）"]
        G0["GPU 0"] ---|"NVLink 450~900 GB/s 单向<br/>（跨域退回 PCIe 32~64 GB/s）"| G1["GPU 1"]
        G1 --- G2["GPU 2"]
        G2 --- G3["GPU 3"]
        G0 --- G2
        G0 --- G3
        G1 --- G3
    end
    subgraph L1["第一级：卡内（Compute ↔ HBM）"]
        HBM["HBM 显存<br/>约 3.35 TB/s 量级"] --- SM["SM / Tensor Core<br/>约 10^15 FLOP/s 量级"]
    end
    G0 -->|"经 PCIe Switch / Host Bridge 出口"| NA
    HBM -.->|"机器平衡点决定算子瓶颈"| G0

    classDef node fill:#44475a,stroke:#8be9fd,stroke-width:1px,color:#f8f8f2
    classDef gpu fill:#44475a,stroke:#50fa7b,stroke-width:1px,color:#f8f8f2
    classDef inner fill:#44475a,stroke:#ffb86c,stroke-width:1px,color:#f8f8f2

    class NA,NB node
    class G0,G1,G2,G3 gpu
    class HBM,SM inner
```

图 1 单卡内部、节点内卡间与节点间网络的三级带宽层次结构

如上图所示，这三层通道各自的带宽落差并非百分之几十，而是一个数量级接一个数量级的悬崖。

> [!note] 备注：本篇数字的口径边界
> 本篇中引用的带宽与算力数值，除非特别标明为「示例推算」，均取自厂商公开规格页或官方技术博客的标称峰值口径（双向聚合带宽，或注明含/不含稀疏加速的峰值算力）。真实业务可达带宽受协议头开销、消息尺寸、NCCL 通道数与软件栈影响，通常会明显低于标称上限；涉及具体采购型号的准确参数，务必以对应版本的官方规格文档为准。

本篇只专注于把单机和节点出口这一层的带宽账与拓扑判据讲透；跨节点 IB 与 RoCEv2 协议分野、无损流控以及 GPUDirect RDMA 零拷贝，请结合 [[云原生/RDMA与高性能网络/02 InfiniBand 与 RoCEv2——两套生态的技术分野|InfiniBand 与 RoCEv2]]、[[云原生/RDMA与高性能网络/04 集群组网拓扑——Fat-Tree、Rail-Optimized 与超节点|集群组网拓扑]] 与 [[云原生/RDMA与高性能网络/05 GPUDirect RDMA 与 SR-IOV——数据面零拷贝|GPUDirect RDMA 与 SR-IOV]] 阅读。

## 卡内、卡间与节点间：三级带宽的物理落差

我们先拿起算盘，按从里到外的顺序把三道除法一道一道算清楚。

第一道除法算在单卡内部，分子是 Tensor Core 峰值算力，分母是 HBM 显存带宽，算出来的商叫作「机器平衡点」（Machine Balance），单位是 `FLOP/Byte`（每搬运 1 字节数据能做多少次浮点运算）。

以 Hopper 架构的数据中心旗舰卡（例如 H100 SXM）为例，官方规格页给出的稠密 FP16 Tensor Core 峰值算力约为 `989 TFLOPS`（不含结构化稀疏加速），HBM3 显存带宽约为 `3.35 TB/s`，两者一除，就得到了约 **`295 FLOP/Byte`** 的机器平衡点；如果把 2:4 稀疏加速算进来，这个平衡点还会直接翻倍到大约 `590 FLOP/Byte`。

把这个数字拿去跟每个内核自身的「算术密度」（Arithmetic Intensity）比一比，优化方向就一目了然了：算术密度远低于平衡点的内核是显存带宽受限（Memory-Bound），拼命加 Tensor Core 也毫无用处，必须靠算子融合、量化或重算来减少访存搬运；高于平衡点的才是算力受限（Compute-Bound），应该聚焦提高张量核流水线的填充率。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    AI["算子算术密度<br/>FLOP / Byte"] --> CMP{"与机器平衡点比较"}
    MB["机器平衡点<br/>峰值算力 ÷ HBM 带宽<br/>约 300 FLOP/Byte 量级"] --> CMP
    CMP -->|"低于平衡点"| MEM["Memory-Bound<br/>减少数据搬运：融合 / 量化 / 重算"]
    CMP -->|"高于平衡点"| COMP["Compute-Bound<br/>压榨 Tensor Core 有效利用率"]
    MEM --> M_EX["典型：Elementwise / LayerNorm / Softmax<br/>Dropout / 优化器更新 / Embedding 查表"]
    COMP --> C_EX["典型：大尺寸 GEMM / 注意力矩阵乘 / 卷积"]

    classDef innode fill:#44475a,stroke:#8be9fd,stroke-width:1px,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#f1fa8c,stroke-width:2px,color:#f8f8f2
    classDef mem fill:#44475a,stroke:#ff79c6,stroke-width:1px,color:#f8f8f2
    classDef comp fill:#44475a,stroke:#50fa7b,stroke-width:1px,color:#f8f8f2

    class AI,MB innode
    class CMP gate
    class MEM,M_EX mem
    class COMP,C_EX comp
```

图 2 利用算术密度与机器平衡点判别单卡内核瓶颈方向

如上图所示，大语言模型训练循环里最耗时的矩阵乘（GEMM）算术密度极高，牢牢落在右侧 Compute-Bound 分支；可夹在每一层矩阵乘之间的 LayerNorm、残差相加、激活函数、Dropout，以及优化器对参数和动量的逐元素更新，算术密度往往只有 1 到几个 `FLOP/Byte`，全部挤在左侧 Memory-Bound 分支里。

更耐人寻味的是精度切换带来的连锁反应：同一张卡上，从 FP64/FP32（数十 TFLOPS，平衡点仅个位数到十几 `FLOP/Byte`）切换到 TF32/FP16（约 `300 FLOP/Byte`），再到 FP8/FP4 Tensor Core，峰值算力再翻倍以上，可 HBM 显存带宽一字节都没涨，于是机器平衡点同步被拉高到 `600 FLOP/Byte` 甚至更高。

这也就彻底解释了为什么从 FP16 迁到 BF16 再切到 FP8 时，真实训练的端到端加速比永远达不到纸面上「算力翻倍」的理论值：因为大量原本勉强踩线甚至处在算力区边缘的内核，在 FP8 下直接掉进了带宽受限区，精度红利被不变的显存带宽硬生生吃掉了一截。

我们不妨拿训练里最常见的「残差相加 + LayerNorm + Dropout」这三个串联薄算子算一笔微账，看看算子融合为什么不是锦上添花。假设一个隐藏状态张量大小为 `B × S × H`、半精度占 `2` 字节，如果不做融合而分三个独立 CUDA 内核顺序执行，每一个内核都要先从 HBM 把整份张量读进片上算一遍再写回 HBM，三个算子光在中间结果上就平白多跑了 `4` 到 `6` 次整张量 HBM 读写，可每个元素只做寥寥几次加减乘除和开方，算术密度跌到不足 `2 FLOP/Byte`。而一旦把它们融合成单个内核，中间张量全程停留在 SM 片上的寄存器与共享内存里，HBM 读写次数骤降到「一进一出」，显存带宽开销直接砍掉三分之二。

反过来看，不同精度挡位的机器平衡点差异也非常清晰：在 FP64 与 FP32 下，Hopper 旗舰卡的标称算力落在数十 `TFLOPS` 量级而 HBM 带宽不变，机器平衡点只有个位数到十几 `FLOP/Byte`，因此传统科学计算与高精度 HPC 内核反而很容易摸到算力上限；切到深度学习主力 TF32/FP16 Tensor Core（数百到近千 `TFLOPS`），平衡点跃升到约 `300 FLOP/Byte`，大尺寸 GEMM 牢牢卡在算力天花板，而薄算子悉数跌进带宽区；再到 FP8/FP4 Tensor Core，算力继续翻倍以上而 HBM 带宽纹丝不动，机器平衡点被一路推过 `600 FLOP/Byte`，算子优化的重心也随之越来越偏向减少搬运与重计算权衡。

当然，机器平衡点只适合用来定性判断「往哪边优化」，真实内核受访问模式影响，可达算力和带宽都明显低于标称上限，定量剖析依然要靠 Profiler 和 DCGM 指标（详见 [[云原生/AI算力集群工程/08 xPU 可观测——DCGM、XID 与慢节点检测|xPU 可观测]] 与 [[云原生/AI算力集群工程/07 算力计量与成本管理|算力计量与成本管理]]）。

算完卡内，我们把目光拉出芯片，算第二道除法：卡间互联（Scale-Up）里 NVLink 与 PCIe 的比值。

先必须把口径对齐，避免犯低级算术错误：如果你拿 NVLink 的双向聚合带宽去比 PCIe 的单向带宽，比值会凭空多出一倍。

在两边都统一到双向聚合口径下，PCIe Gen4 x16 是 `64 GB/s`（单向 `32 GB/s`），PCIe Gen5 x16 是 `128 GB/s`（单向 `64 GB/s`）；而 Hopper 一代 NVLink 为每卡双向 `900 GB/s`（单向 `450 GB/s`），Blackwell 一代更是达到了每卡双向 `1.8 TB/s`（单向 `900 GB/s`）。

两者一除，同代产品的卡间带宽差距稳稳落在 `7 倍` 到 `14 倍` 之间，这就是厂商反复提及「14 倍于 PCIe Gen5」的精确出处。

这里顺便拆一个新人算带宽账时极易踩中的坑：口径错位会让比值凭空翻倍。如果你拿厂商宣传页上 NVLink 的双向聚合带宽 `900 GB/s`，去跟主板规格表里 PCIe Gen5 的单向带宽 `64 GB/s` 直接相除，你就会算出一个吓人的 `14 倍`——而实际上 Hopper 相对于 PCIe Gen5 的真实同口径比值只有 `7 倍`，真正的 `14 倍` 是下一代 Blackwell（`1.8 TB/s` 双向 ÷ `128 GB/s` 双向）才跑出来的数字。另外，理论编码带宽与实际有效载荷（payload）带宽之间还隔着一层协议头与重传开销，所以在给训练任务估算耗时的时候，务必在论文或 `nccl-tests` 实测达成率的基础上留出安全余量，不要把标称峰值直接塞进公式。

不过，比起纸面上的带宽数字，更要命的差异其实藏在物理连通形状上：**PCIe 是一棵共享上行带宽的树，而 NVSwitch 是一张任意两卡对等的无阻塞交换网。**

你可以顺着下面这张对比图看清两条路径在 8 卡机箱里的截然不同。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph NV["NVSwitch 全互联域：任意两卡带宽完全对等"]
        A0["GPU 0"] --- SW["NVSwitch 交换芯片矩阵"]
        A1["GPU 1"] --- SW
        A2["GPU 2"] --- SW
        A3["GPU 3"] --- SW
        SW --- A4["GPU 4"]
        SW --- A5["GPU 5"]
        SW --- A6["GPU 6"]
        SW --- A7["GPU 7"]
    end
    subgraph PC["PCIe 树形结构：路径深度决定带宽与拥塞"]
        B0["GPU 0"] --- PS0["PCIe Switch 0"]
        B1["GPU 1"] --- PS0
        B2["GPU 2"] --- PS1["PCIe Switch 1"]
        B3["GPU 3"] --- PS1
        PS0 --- HB0["Host Bridge 0 / CPU 0"]
        PS1 --- HB1["Host Bridge 1 / CPU 1"]
        HB0 ---|"UPI / QPI 跨核互联<br/>带宽远低于 PCIe 本身"| HB1
    end

    classDef nvnode fill:#44475a,stroke:#50fa7b,stroke-width:1px,color:#f8f8f2
    classDef pcnode fill:#44475a,stroke:#ffb86c,stroke-width:1px,color:#f8f8f2
    classDef sw fill:#44475a,stroke:#bd93f9,stroke-width:2px,color:#f8f8f2

    class A0,A1,A2,A3,A4,A5,A6,A7 nvnode
    class SW sw
    class B0,B1,B2,B3,PS0,PS1,HB0,HB1 pcnode
```

图 3 8 卡服务器内部 NVSwitch 全互联与 PCIe 树形拓扑的物理路径对比

从上图中不难看出，在 NVSwitch 全互联机器里，GPU 0 跟 GPU 1 通信和 GPU 0 跟 GPU 7 通信走的是完全等价的独立高速通路，既没有「近卡快、远卡慢」的歧视，也没有上行收敛拥塞；而在常见的 8 卡 PCIe 标卡机里，同一颗 CPU 底下的几张卡还要争抢 PCIe Switch 上行端口与 Host Bridge，一旦跨越两颗 CPU Socket，报文甚至被迫挤过带宽更低、延迟更高的 UPI/QPI SMP 互联总线。

我们可以用一次示例推算把这道 7 倍鸿沟变成具体的毫秒数。

假设是一个 70 亿参数模型，FP16 权重总体积 `S = 14 GB`，在 `P = 8` 张卡上执行一次 Ring All-Reduce，按经典公式每张卡需要搬运的数据量是 `2 × S × (P - 1) / P = 2 × 14 × 7 / 8 = 24.5 GB`。

你可能突然产生一个疑问：每张卡自己的梯度明明只有 `14 GB`，为什么同步一轮下来每张卡却偏要搬运将近两倍的 `24.5 GB` 呢？

其实，把 Ring All-Reduce 拆开成两个对称阶段，你一眼就能看清这个系数 `2 × (P - 1) / P` 是怎么来的。假设 `P = 4` 张卡围成一条单向环 `0 → 1 → 2 → 3 → 0`，我们把每张卡上的梯度向量切成 `4` 份大小相等的分片（每份 `S / 4` 字节）：

```text
第一阶段 Reduce-Scatter（共 P - 1 = 3 步）：
  每步每张卡发 1 份分片给右邻、收左邻 1 份分片并原地累加
  3 步过后，每张卡各自持有 1 份「全局求完和」的完整分片
  单卡发送字节量 = (P - 1) × (S / P) = 3/4 × S

第二阶段 All-Gather（共 P - 1 = 3 步）：
  每步每张卡把自己算好的那份全局和分片沿着环往右接力转发
  3 步过后，4 张卡的显存里都拿到了全部 4 份全局和分片
  单卡发送字节量 = (P - 1) × (S / P) = 3/4 × S

合计单卡搬运（发送或接收各计一方向） = 2 × (P - 1) / P × S
```

可以看到，正是因为既要把局部梯度绕环归约一遍（`Reduce-Scatter`），又要把全局结果绕环分发一遍（`All-Gather`），才产生了那个标志性的系数 `2 × (P - 1) / P`；而且环上所有链路同时全双工满载运行，只要每张卡都处在带宽对等的 NVSwitch 域里，没有哪一条边会成为拖后腿的短板。

如果这 8 张卡处在 NVLink 全互联域内，按单向 `450 GB/s` 算，理论耗时大约只有 `54 毫秒`；一旦换成只走 PCIe Gen5 x16 的标卡机，按单向 `64 GB/s` 算，理论耗时瞬间拉长到 `383 毫秒`——正好放大了 `7 倍`，而且还没算跨 NUMA Socket 时的额外折损和协议开销。

接下来算第三道除法：节点内总带宽与节点间网络出口（Scale-Out）的落差。

这一步特别容易因为选错分母而得出误导结论：如果只拿「单张网卡端口」去比「单张卡 NVLink」，你会看到 400 Gb/s 的 InfiniBand NDR（单向 `50 GB/s`）或 800 Gb/s 的 XDR（单向 `100 GB/s`）跟单卡 NVLink（单向 `450~900 GB/s`）差着 `9 倍` 到 `18 倍`——也就是说，光靠喂饱一张 H100/B200 的卡间互联，就需要 9 到 18 个 400G 端口。

可一旦把整台机器加总起来看，落差同样惊人：一台 8 卡 NVLink 服务器的卡间聚合带宽是 `8 × 900 GB/s = 7.2 TB/s`（双向）；哪怕这台机器奢侈地插满了 `8` 张 400G IB/RoCEv2 网卡，整机网络出口双向总带宽也只有 `8 × 50 GB/s = 400 GB/s`，两者之间隔着整整 `18 倍` 的天堑。

顺便多说一句，哪怕你把这 `8` 张 400G 网卡全插上了，如果机房上联交换机的 Spine-Leaf 网络收敛比不是 `1:1`（比如 `2:1` 甚至 `4:1` 收敛），节点间链路在全集群同时做 All-Reduce 时还要在 `400 GB/s` 的基础上再除以收敛比。所以算跨节点有效带宽时，千万不能拿「端口标称值 × 端口数」直接往公式里代，必须按收敛比折算后的真实可达带宽去算。

假如机房预算吃紧，一台 8 卡机只配了 `4` 张 400G 网卡，这个内外带宽差就会再翻一倍直奔 `36 倍`——这就是工程上常说的收敛比（Oversubscription）设计。

**节点内带宽远大于节点间带宽，且这个差距正随 NVLink 代际提升而继续拉大。**

这也正是近年来厂商拼命推出机架级「超节点」（如 DGX SuperPOD 或把 72 张 Blackwell GPU 拉进同一张约 `1 PB/s` 总带宽 NVLink 域的 GB200 NVL72）的根本物理动因：既然跨节点网络追不上卡间带宽，那就干脆把机箱边界打通，让高带宽 Scale-Up 域吞下更多加速卡。

当然，除了计算通信网之外，节点侧面通常还有一条物理隔离的存储与管理网络出口；如果数据加载与 Checkpoint 落盘共用或挤爆了这条出口，就算计算网再宽，GPU 也会被饿在原地。

## 把并行策略放进算账表：什么切分会先打穿哪一级

手里握稳了这三道除法的数量级，我们接下来就能干一件特别痛快的事：不再背口诀，直接把五种主流分布式并行策略放进同一个公式里算账，判断「什么规模的切分会先打穿哪一级链路」。

判断通信能不能藏在计算背后，工程上通常有一把很实用的粗略标尺：当单步通信时间占计算时间低于 `10%` 时，基本可以通过异步重叠完全隐藏；一旦超过 `30%`，再怎么调流和缓冲也很难掩盖，通信就会直挺挺地暴露在关键路径上。

此外，还要再看一眼单条消息的尺寸与链路「带宽时延积」（BDP，Bandwidth-Delay Product）：小消息且高频的通信受制于链路延迟（Latency-Bound），把带宽翻十倍也救不了；大消息且低频的通信才受制于链路带宽（Bandwidth-Bound），可以通过拉大批量或压缩梯度来摊薄。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    Q1{"单步通信时间 ÷ 计算时间<br/>是否超过 30% ？"} -->|"否（尤其低于 10%）"| OK["可通过计算通信重叠隐藏<br/>维持当前并行切分"]
    Q1 -->|"是"| Q2{"单条消息尺寸<br/>是否小于带宽时延积？"}
    Q2 -->|"是：小消息高频"| LAT["受时延限制（Latency-Bound）<br/>必须锁在 NVLink 域内<br/>或减小该维度并行度"]
    Q2 -->|"否：大消息低频"| BW["受带宽限制（Bandwidth-Bound）<br/>可跨节点部署<br/>通过增大 batch 摊薄或梯度压缩"]
    LAT --> EX1["典型：张量并行 TP / 序列并行 SP<br/>及 MoE 域内 All-to-All"]
    BW --> EX2["典型：数据并行 DP 梯度规约<br/>及大块 Checkpoint 写入"]

    classDef gate fill:#44475a,stroke:#f1fa8c,stroke-width:2px,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,stroke-width:1px,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ff79c6,stroke-width:1px,color:#f8f8f2
    classDef info fill:#44475a,stroke:#8be9fd,stroke-width:1px,color:#f8f8f2

    class Q1,Q2 gate
    class OK ok
    class LAT,EX1 warn
    class BW,EX2 info
```

图 4 根据通信占比与消息尺寸判定并行策略瓶颈归属的决策树

从上图中不难看出，同样是「通信慢」，处方却完全相反：落进左下角受时延限制的并行策略，靠的是缩小通信域半径；落进右下角受带宽限制的策略，靠的才是扩宽节点出口与拉大全局批量。

为了让你在做方案评审时能直接对照，我把五种常见并行策略的单步通信量、消息特征、首发瓶颈和上限约束整理成了下面这张核心算账表。

| 并行策略 | 每卡单步通信量 | 单条消息尺寸 | 触发频率 | 最先打穿的链路 | 并行规模上限由谁决定 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 数据并行（DP） | `2S(P-1)/P`，与批量大小无关 | 数十 GB 级（可分桶） | 每个优化器步 1 次 | 节点间网络与收敛比 | 模型体积除以出口带宽，靠增大 batch 摊薄 |
| 张量并行（TP） | 每层 `2(N-1)/N × 激活字节` | 百 MB 级 | 每层前向 1 次、反向 2 次 | NVLink 域带宽与时延 | NVLink 域物理卡数（单机 8 卡或机架域） |
| 流水并行（PP） | `B × S × H × 字节` | 十 MB 到百 MB 级 | 每微批、每阶段边界 | 节点间时延（可被流水掩盖） | 模型层数除以阶段数，可安全跨节点 |
| 专家并行（MoE EP） | All-to-All，随词元路由动态变化 | 与活跃词元数成正比 | 每层 2 次 | 节点间网络与路由不均衡 | 专家分片数，极度依赖高带宽域与均衡策略 |
| 序列/上下文并行（SP/CP） | 按序列切分的激活交换 | 中小消息、高频 | 每层持续触发 | NVLink 域带宽与时延 | 单卡显存与域内带宽，跨机代价陡增 |

我们把这张表套进一个具体算例里验证一遍，量级感会立刻立体起来。

设想一个 70 亿参数稠密模型，跑在 `64` 张卡（`8` 节点 × 每节点 `8` 卡 NVLink 域）上，采用 `TP=8、DP=8` 的经典混合切分，单卡 micro-batch 取 `4`、序列长度 `4096`、隐藏维度 `4096`（FP16 精度），每步全局批量约 `100 万` 词元。

先算计算侧：按 `6ND` 近似，每步总浮点运算量大约是 `6 × 7×10^9 × 10^6 = 4.2 × 10^16 FLOP`；如果按照 `40%` 的实际 MFU 折算，64 张卡并行算下来，每步计算耗时约 `1.7 秒`。

再算通信侧的两个维度：张量并行每一层单条激活消息约 `4 × 4096 × 4096 × 2 ≈ 134 MB`，几十层前向反向累计起来每卡交换约 `22 GB`，走节点内 `450 GB/s` 的 NVLink 域，理论总通信时间只有大约 `0.05 秒`；而数据并行这边，每卡需要通过跨节点出口同步 `24.5 GB` 梯度，整机 `400 GB/s` 的 8 端口出口由 8 个 rank 平分（即每卡 `50 GB/s`），通信时间约 `0.49 秒`。

看到这组悬殊的对比了吗？

现在我们立刻做一个反事实假设：如果因为调度器配置失误，把原本完整的 `TP=8` 硬生生拆到了两台不同的节点上，跨节点链路与协议开销会让那原本只需 `0.05 秒` 的高频激活交换暴涨到 `0.35 秒` 以上，再加上每层同步必须穿透交换机的微秒级时延，整步训练立刻就从流畅跑飞变成了卡顿失速。

反过来，为什么数据并行每卡通信 `24.5 GB` 跟张量并行总量差不多（而在更大型号模型上甚至经常比单层张量激活规约高出两个数量级），却依然能从容跨节点运行？因为这 `24.5 GB` 每个优化器步才发生一次，可以通过梯度分桶（Bucketing）与反向传播算子高度重叠，并且只要继续拉大全局批量 `batch size`，计算时间拉长而通信量纹丝不动，占比就自然摊薄下来。

不过，把大批量当万金油也要付收敛代价：当全局 batch 推过模型的「临界批量」（Critical Batch Size）之后，增大 batch 确实继续摊薄了通信占比，但每多消耗一份样本带来的验证集 Loss 下降收益会急速萎缩，最终导致算力总账反而更亏。至于具体在什么位置倾斜，需要算法收敛实验和系统吞吐曲线联手标定。

（需要再次标注：上述 64 卡 70B 的秒数均属便于复算的示例推算，真实数值取决于通信重叠实现、网络收敛比以及帧头损耗。）

## 读懂两套拓扑域：NVLink 域、NUMA 亲和与 NCCL 建链取证

前面的算术替我们划出了清晰的理论边界，可当你真的登录到一台 8 卡或者 16 卡 GPU 服务器上准备部署作业时，物理世界并不会把「高带宽域」用荧光笔涂给你看——你必须亲手学会读懂两套完全不同但经常交织在一起的拓扑结构：**NVLink 域（GPU 之间怎么连）和 NUMA 亲和域（GPU 跟 CPU、内存、网卡怎么挂）**。

更需要时刻保持清醒的是，集群里实际上同时存在三套容易被混为一谈的「域」：

- NVLink 域是带宽域，决定哪些卡之间可以走数百 GB/s 的全互联 P2P 通路；
- NUMA 节点是主机侧亲和域，决定某张卡做 PCIe DMA 读写内存或发往某块网卡时，会不会被迫穿过跨 CPU Socket 的慢速互联；
- 可用区（Zone/机柜）是故障域，决定供电或交换机挂掉时会同时影响哪些节点。

这三套边界很多时候根本不重合：一台 8 卡 NVSwitch 服务器往往横跨 `2` 个 NUMA 节点却共享 `1` 个完整的 NVLink 域；机架级的 NVL72 把多个计算托盘里的 NUMA 节点包进了同一个 NVLink 域；而同处一个 Kubernetes Zone 里的两台机器，卡间通信依然只能走跨机网络。

要看清一台机器真实的物理连线，你只需要敲下最核心的一条诊断命令：`nvidia-smi topo -m`。

下面是一段模拟双 CPU Socket、部分卡走 NVLink 桥接或交换芯片的典型 `nvidia-smi topo -m` 输出形态（仅为说明阅读方法，真实机器以实测输出为准）：

```bash
$ nvidia-smi topo -m
        GPU0    GPU1    GPU2    GPU3    NIC0    CPU Affinity    NUMA Affinity
GPU0     X      NV12    SYS     SYS     PIX     0-31,64-95      0
GPU1    NV12     X      SYS     SYS     PIX     0-31,64-95      0
GPU2    SYS     SYS      X      NV12    SYS     32-63,96-127    1
GPU3    SYS     SYS     NV12     X      SYS     32-63,96-127    1
NIC0    PIX     PIX     SYS     SYS      X

Legend:
  X    = Self
  SYS  = Connection traversing PCIe as well as the SMP interconnect between NUMA nodes (e.g., QPI/UPI)
  NODE = Connection traversing PCIe as well as the interconnect between PCIe Host Bridges within a NUMA node
  PHB  = Connection traversing PCIe as well as a PCIe Host Bridge (typically the CPU)
  PXB  = Connection traversing multiple PCIe bridges (without traversing the PCIe Host Bridge)
  PIX  = Connection traversing at most a single PCIe bridge
  NV#  = Connection traversing a bonded set of # NVLinks
```

读懂上面这份对称矩阵其实非常简单：先看左上角的 `GPU × GPU` 方阵，你会一眼发现 `GPU0-GPU1` 之间标着 `NV12`，说明它们通过 12 条 NVLink 绑定在同一个高带宽域里，而 `GPU0-GPU2` 交叉格子里醒目地写着 `SYS`，说明它们横跨了两颗 CPU Socket 且没有 NVLink 直连；再往右侧看 `CPU Affinity` 和 `NUMA Affinity` 列，`GPU0/1` 和 `NIC0` 都挂在 `NUMA 0`（核 `0-31,64-95`）底下，彼此只隔着一个 PCIe Switch（`PIX`）。

为了方便你在机房验收和排查慢任务时随手查表，我把 `nvidia-smi topo -m` 的全部 7 种官方标记（外加节点间网络参考行）整理成了下面这张对照表。

| 矩阵标记 | 官方物理路径定义 | 通俗读法 | 典型单向带宽量级 | 集合通信建议 |
| :--- | :--- | :--- | :--- | :--- |
| `X` | 设备自身 | 矩阵对角线 | 无意义 | 无 |
| `NV#` | 经 `#` 条绑定的 NVLink 互联（如 `NV18`、`NV12`、`NV6`） | 同一 NVLink 域内直连 | 每卡 `450~900 GB/s`（依代际） | 最适合承载 TP、SP 与域内规约 |
| `PIX` | 最多经过单个 PCIe Switch | 挂在同一颗交换芯片下 | 约 `32~64 GB/s`（Gen4/Gen5 x16） | 适合小规模 P2P 与卡到近端网卡 |
| `PXB` | 经过多级 PCIe Switch，不过 Host Bridge | 同 CPU 下跨交换芯片多一跳 | 同上，但上行可能收敛 | 可跑低频 P2P，留意共享上行瓶颈 |
| `PHB` | 经过 PCIe 与单个 Host Bridge（通常是 CPU） | 数据必须绕进 CPU 根复合体 | 受 Host Bridge 共享带宽限制 | 仅适合跨 Switch 少量数据交互 |
| `NODE` | 同一 NUMA 内经过两个 Host Bridge 之间的互联 | 同 NUMA 里的远端路径 | 低于 `PHB` | 不建议承载高频集合通信 |
| `SYS` | 经过 PCIe 与跨 NUMA 的 SMP 互联（UPI/QPI） | 跨 CPU Socket 走慢速总线 | 再降一档且延迟显著升高 | 极力避免用于 TP 或高频 All-Reduce |
| 节点间（矩阵外） | 经网卡与交换机（可加 `-mp` 看 GPU-NIC 对应） | 跨物理机通信 | 每端口约 `50~100 GB/s` | 承载 DP 梯度、PP 激活与存储同步 |

这里特别提示一个小技巧：`nvidia-smi topo -m` 的具体数字（如 `NV18` 还是 `NV12`）取决于机型与绑定链路数，不要靠背型号去猜；在多网卡 Rail-Optimized 服务器上，记得再补一条 `nvidia-smi topo -mp`，把每张卡和每张高速网卡（`mlx5_*`）的亲和关系一一核对清楚，防止出现 GPU 0 跨 Socket 去借 GPU 7 那边网卡发包的荒唐绕路。

我们可以看一段双 Socket 8 卡 Rail-Optimized 机器上使用 `nvidia-smi topo -mp` 检查 GPU 与 IB/RoCE 网卡对应关系的典型片段（同样仅作阅读示范）：

```bash
$ nvidia-smi topo -mp | grep -E "GPU|NIC"
        GPU0  GPU1  GPU2  GPU3  mlx5_0  mlx5_1  NUMA Affinity
GPU0     X    NV18  NV18  NV18   PIX     SYS      0
GPU1    NV18   X    NV18  NV18   PIX     SYS      0
GPU2    NV18  NV18   X    NV18   SYS     PIX      1
GPU3    NV18  NV18  NV18   X     SYS     PIX      1
```

你可以重点盯住 `GPU` 行和 `mlx5_*` 列的交叉格子：`GPU0` 和 `GPU1` 到达 `mlx5_0` 是最短路径 `PIX`，说明它们同处 `NUMA 0` 的同一个 PCIe Switch 之下，发起 GPUDirect RDMA 时数据根本不用绕进 CPU 内存和 UPI 总线；而 `GPU0` 如果不小心被环境变量指派给了 `mlx5_1`，交叉格子就会变成扎眼的 `SYS`，报文必须先跨过整个主机芯片组和两颗 CPU 之间的慢速互联才能出门。这正是多网卡机器上必须核查 `NCCL_NETDEVS_POLICY` 或明确指定 Rail 绑定规则的原因。

看懂了矩阵，我们立刻走进一个在真实线上集群里屡屡发生、却又极其隐蔽的排障现场：按序号分卡导致的静默跨域建链。

设想一台拥有 16 张加速卡的服务器，底层硬件由两个独立的 8 卡 NVLink 域拼成（`GPU 0–7` 为域 A，`GPU 8–15` 为域 B），两个域之间只能退回 PCIe 通路通信。

算法同事在启动脚本里随手写了 `TP=16、DP=1`，让 `rank 0` 到 `rank 15` 按默认顺序对应 `GPU 0` 到 `GPU 15`。

这套配置在纸面上完全合法，跑起来之后也不报错、不崩溃、loss 曲线照样平滑下降、显存占用也一模一样，唯一诡异的地方在于：它的端到端吞吐只有把并行切分改回「域内 `TP=8` 加两路 `DP=2`」的三分之一左右。

原因是每一层张量并行的 All-Reduce 都把两个域强行拧进了同一个环，环上一半的数据流动都要跌出 `450 GB/s` 的高带宽域去挤 `64 GB/s` 的 PCIe 甚至跨 NUMA 通道。

遇到这种「静默掉速」时，你绝对不能靠猜参数去盲调 NCCL，而是要把集合通信库自己看到的拓扑检测与建链决策全部打印出来取证。

```bash
# 1. 先检查硬件物理拓扑矩阵与 PCI 总线编号
$ nvidia-smi topo -m
$ nvidia-smi --query-gpu=index,pci.bus_id,name --format=csv

# 2. 打开 NCCL 拓扑图搜索日志，并导出拓扑检测 XML 文件
$ export NCCL_DEBUG=INFO
$ export NCCL_DEBUG_SUBSYS=INIT,GRAPH
$ export NCCL_TOPO_DUMP_FILE=/tmp/nccl_topo_$(hostname).xml

# 3. 跑一次极简集合通信初始化，确认可见设备数与通道落点
$ python3 -c "import torch; print('visible gpus:', torch.cuda.device_count())"
```

在执行上述验证时，你可以重点关注这几个官方环境变量的职责分工：`NCCL_DEBUG=INFO` 负责打印初始化和建链摘要；`NCCL_DEBUG_SUBSYS` 默认只输出 `INIT,BOOTSTRAP,ENV`，加上 `GRAPH` 就能看到拓扑图搜索结果，加上 `NET` 就能看到网卡选择轨迹；`NCCL_TOPO_DUMP_FILE` 把 NCCL 探测到的当前 NVLink 域拓扑导出为 XML 供逐台核对；`NCCL_TOPO_FILE` 则是在检测前强制加载一份外部 XML（官方默认会先尝试读取 `/var/run/nvidia-topologyd/virtualTopology.xml`，MIG 场景非常依赖它）；另外还有只在定位时当开关验证、绝不当修复手段的 `NCCL_P2P_DISABLE`，用来排查 P2P 是否被 BIOS/ACS/驱动禁掉并限定允许层级的 `NCCL_P2P_LEVEL`（如 `LOC`、`NVL`、`PIX`、`PXB`、`PHB`、`SYS`），以及控制多网卡 rail 亲和的 `NCCL_NETDEVS_POLICY`。

顺带交代一个在排障现场极好用的交叉验证动作：当你怀疑某个 `NCCL` 节点间建链或同域 P2P 通路退化是因为系统配置（比如 PCIe ACS 未关闭导致所有 P2P 被迫绕回 CPU Root Complex）时，你可以先对比 `NCCL_DEBUG_SUBSYS=INIT,GRAPH` 输出的 `xml` 探测路径与 `nvidia-smi topo -m` 物理矩阵是否吻合——如果物理矩阵明明标着 `PIX` 甚至 `NV18`，可日志里死活只出现 `via SHM` 或 `via PHB`，那就说明不是物理连线缺了，而是内核 IOMMU、PCIe ACS 或容器安全策略把点对点显存直接访问给拦住了。

> [!warning] 注意：切忌把一台机器导出的 XML 直接拷给全集群
> 官方 NCCL 文档明确提示：`NCCL_TOPO_DUMP_FILE` 导出的是当前 NVLink 域的拓扑快照。在多机 NVLink 互联系统上，你绝对不能把某台机器 dump 出来的完整 XML 不加裁剪地直接喂给其他节点的 `NCCL_TOPO_FILE`，否则会用局部甚至错误的拓扑假设覆盖 NCCL 自己的真实检测，让原本就已经很隐蔽的跨域问题变得更难追查。

跑完最小测试后，打开日志你应该直奔下面几类关键字段（以下为日志形态示意，仅用来示范如何定位问题字段）：

```text
NCCL INFO Channel 00/16 : 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15
NCCL INFO via P2P/direct pointer  (域内相邻 rank 走显存直连)
NCCL INFO via SHM                 (跨域退回到主机共享内存)
NCCL INFO NET/IB : Using [0]mlx5_0:1/RoCE
```

读懂这四行日志几乎就是破案的临门一脚：`via P2P/direct pointer` 代表两张卡之间畅通无阻地走了卡间直连；`via SHM` 说明已经退化到借道主机内存共享中转；`via NET/IB` 或 `via NET/Socket` 则说明数据已经飞出了节点边界。

同时，当你打开 `NCCL_TOPO_DUMP_FILE` 生成的 XML 文件时，你会看到一棵描述本机 PCI 总线、CPU Socket、NVLink 链路与网卡节点的层级树，里面给每条链路标出了类型（`NVL` / `PCI` / `SYS`）与带宽估值。只要把这份 XML 跟前面 `nvidia-smi topo -m` 矩阵一一比对，就能在真正投入大规模训练前验证 NCCL 眼里「认出来的拓扑」有没有跟硬件物理事实一致。

一旦你在同一个 TP 通信组里看到部分通道走 `P2P`、部分通道走 `SHM`，或者 Ring 的建链顺序交替跨越两个域边界，根因就已经铁板钉钉了——**这时候你真正要修的从来不是 NCCL 的魔法参数，而是 `rank` 到物理 GPU 的映射关系与并行切分边界。**

无论是通过 `CUDA_VISIBLE_DEVICES` 按物理域重新编组（比如域 A 为 `0,1,2,3`、域 B 为 `4,5,6,7`，就显式让 `TP=4` 组各自落在单域内部），还是在训练框架里用 `DeviceMesh` 声明层级拓扑，只要把意图表述清楚，NCCL 自带的自动拓扑搜索就已经足够聪明。

顺带提一个容易踩的编码坑：容器环境注入 `CUDA_VISIBLE_DEVICES` 后会重新把可见设备从 `0` 开始编号，导致容器里 `torch.cuda.set_device(0)` 看到的逻辑 `GPU 0` 与宿主机 `nvidia-smi` 按 PCI 总线枚举出的物理 `GPU 0` 根本不是同一张卡；排查映射错位时，务必核对 `pci.bus_id` 而不是只信序号整数。

举个实际工程里最容易踩空的例子：在一台物理域划分为 `GPU 0-3`（域 A）和 `GPU 4-7`（域 B）的 8 卡机器上，如果调度器把 `0,1,4,5` 这四张卡分给了容器 A，在容器 A 内部执行 `nvidia-smi` 只会看见重新编号后的 `0,1,2,3`，算法同学在代码里按默认方式拉起 `TP=4`，以为四张卡紧挨着肯定最快，殊不知这四张卡在物理背板上正好一半在域 A、一半在域 B，只有比对每张卡的 `pci.bus_id` 并回查宿主机 `nvidia-smi topo -m`，才能立刻揪出这次跨域错配。

因此，真正稳妥的修复路线只有两条：要么由平台在分配层直接把每个完整 NVLink 域封装成不可拆分的原子分配池（确保 Pod 拿到的永远是一整块域内卡），要么在多域容器内由训练框架显式依据物理拓扑构造 `DeviceMesh`，把高频率的张量并行维度锁死在同域子集里。

在离开单机取证之前，我们再顺手复盘第三个在现场反复翻车的典型反例：把 8 卡 PCIe 标卡机当成 NVSwitch 全互联机去跑 `TP=8`。

某团队刚从云端租了一批性价比很高的 8 卡 PCIe 标卡服务器，因为平时在 HGX 机器上跑惯了 `TP=8`，直接把训练脚本原封不动拷过来启动，结果发现单步耗时慢得离谱且 GPU 利用率总在剧烈抖动。登录机器敲下 `nvidia-smi topo -m` 一看，这 8 张卡明明装在同一个机箱里，却被主板走线劈成了两半：`0-3` 挂在 `CPU 0` 的两颗 PCIe Switch 底下（标着 `PIX` 和 `PXB`），`4-7` 挂在 `CPU 1` 底下，跨组格子赫然标着 `PHB` 与 `SYS`。

在这样的 PCIe 环上强行开 `TP=8`，环上任意两条慢速 `SYS` 边都会变成全组同步的木桶短板，整体速度被最窄的那一跳死死拽住。发现这个事实后，正确的处置并不是再去调 `NCCL_BUFFSIZE` 或者换通信协议，而是果断把并行方案收缩回 `TP=4`（甚至 `TP=2`）配合更高路数的 `DP` 或 `PP`，让高频张量激活规约留在单颗 CPU 甚至单颗 PCIe Switch 的内部，跨组流量则降频为每个微批或每个训练步才触发一次。

把这三个反例并排摆出来看，你会发现它们惊人地共用同一副面孔：**配置在语法上 100% 合法，程序跑起来一句报错都没有，监控面板上只有「莫名其妙的慢」，而真正的病根全都躺在「软件对拓扑的假设」和「硬件真实连线」之间裂开的那道缝里。**

## CPU 侧暗坑、机型差异与 Kubernetes 拓扑落地

很多同学以为把 GPU 之间的 NVLink 和网卡对准就算万事大吉了，其实主机侧（CPU、内存与 cgroup）还藏着三个同样不会报错、却能把训练速度硬生生拉出周期性低谷的暗坑。

第一个暗坑是线程绑核跟 GPU 挂错了 NUMA 节点。数据加载线程（DataLoader）被绑在 `CPU 0` 上，可它喂数据的那张 GPU 物理上插在 `CPU 1` 的 PCIe 根复合体下面，于是每一次 Host-to-Device 的拷贝都要多绕过一次跨 Socket 的 SMP 互联，表现就是 GPU 利用率曲线像锯齿一样按批次周期性掉坑，但单独测 GPU 计算内核的耗时却完全正常。

第二个暗坑是 Linux 内存分配的「首次触碰」（First Touch）原则。哪颗 CPU 核心第一次向某一页虚拟内存写入数据，内核就把这页物理内存分配在那个核心所属的 NUMA 节点上；当你的数据加载线程落在远端 NUMA 时，所有锁页内存（pinned buffer）都静悄悄地分配在了另一颗 CPU 的内存条上，PCIe DMA 读取带宽按平台代际不同会无声无息地跌掉 `30%` 到 `50%`。

第三个暗坑在容器化部署里最难察觉：`numactl` 跟宿主机 cgroup v2 的 `cpuset` 控制器打起了架。`numactl --cpunodebind` 和 `--membind` 底层分别调用 `sched_setaffinity` 与 `set_mempolicy` 生效，而容器运行时下发的 cgroup v2 `cpuset` 会再次收窄范围——进程最终真正拿到的 CPU 和内存节点，是两者权限的交集。

为了更直观地感受这三个坑各自怎么拖慢吞吐，我顺手把它们的症状、校验动作与「绑得太紧 / 太松」的两面代价整理出来：

- 绑核跨 NUMA：症状是 GPU 利用率按 DataLoader 批次周期性凹陷、吞吐抖动，核验靠 `nvidia-smi topo -m` 的 CPU 亲和列对照 `numactl --hardware`。绑得太紧会导致局部核心负载不均和队列积压，绑得太松则任由操作系统调度器把线程漂移到远端 NUMA。
- 内存不在本地：症状是 Host-to-Device 的 pinned 拷贝带宽明显偏低，核验靠 `numastat -p <pid>` 观察远端内存页占比是否飙高。死锁 `--membind` 的代价是一侧节点内存耗尽直接触发 OOM（哪怕另一侧节点还空着大量内存），彻底放开的代价则是首次触碰无声落到远端。
- `numactl` 与 cgroup v2 `cpuset` 打架：症状是脚本里写了绑定参数却根本没生效或启动直接报错退出，核验靠对照 `/proc/<pid>/status` 与 `cpuset.*.effective`。由业务脚本自行绑核容易与平台调度器正面冲突导致反复驱逐，完全不做隔离则会让多租户 Pod 在主机侧互相挤占缓存和内存带宽。

一旦容器被 kubelet 钳死在 `NUMA 1` 上，启动脚本里还固执地写着 `numactl --cpunodebind=0 --membind=0`，进程要么启动即报错，要么静默退回 `cpuset` 允许的一侧，脚本作者看着命令行参数以为绑核成功了，实际早已南辕北辙。

所以排查 CPU 侧亲和性时，千万别信启动脚本里写了什么，直接用下面四条命令去看进程在内核里真正生效的账本：

```bash
# 1. 核对机器 NUMA 节点、CPU 核心与内存拓扑
$ numactl --hardware | sed -n '1,12p'

# 2. 查看容器当前 cgroup v2 实际放行的 CPU 与内存节点
$ cat /sys/fs/cgroup/cpuset.cpus.effective
$ cat /sys/fs/cgroup/cpuset.mems.effective

# 3. 核验训练进程真正生效的亲和性与允许内存节点
$ grep -E 'Cpus_allowed_list|Mems_allowed_list' /proc/$(pgrep -f train.py | head -1)/status

# 4. 查看该进程物理内存页面在各个 NUMA 节点上的真实分布（警惕远端占比飙高）
$ numastat -p $(pgrep -f train.py | head -1)
```

上面这四条命令顺着「物理拓扑 → 容器 cgroup 边界 → 进程掩码 → 实际内存页落点」逐级核对，正好与 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|Cgroups v2 资源约束]] 中的 `cpuset` 机制一一印证：在 Kubernetes 容器里，NUMA 对齐最好交给平台统一决策，千万不要让平台调度器和业务启动脚本同时抢方向盘。

除了主机侧拓扑，真实的集群机房往往还混杂着不同代际、不同形态的加速卡。机型差异绝不是简单的「快 20% 还是慢 20%」，它会从四条结构性维度直接改写一张卡能不能参与某些并行模式。

第一条是有无 NVLink：缺乏 NVLink 的 PCIe 标卡之间不仅退回树形总线，部分消费级型号甚至在驱动层面直接屏蔽了 P2P 支持，迫使卡间通信绕回主机内存中转；把它们混进 NVLink 集群的同一个张量并行组，等于强迫整组卡去等最慢的那一条链路。对于确实只有 PCIe 的 8 卡标卡机，一旦 `nvidia-smi topo -m` 里只看到每 4 卡局限于同一 CPU 或甚至只有 `PIX/PXB/PHB/SYS`，就必须老老实实把 TP 上限压到 `4` 甚至 `2`，改用更大占比的数据并行或流水并行。

第二条是有无 MIG（Multi-Instance GPU）切分能力：开启 MIG 后，一张物理卡被切成若干拥有独立显存、算力与错误隔离的小实例，但它同时也破坏了完整卡上的传统 P2P 拓扑——NCCL 不得不依赖厂商拓扑守护进程生成的虚拟拓扑文件（默认路径为 `/var/run/nvidia-topologyd/virtualTopology.xml`），如果这个文件缺失或陈旧，集合通信库就会按错误的设备关系建链。关于 MIG 切分与共享隔离的更多细节，会在 [[云原生/AI算力集群工程/04 GPU 调度——Device Plugin、MIG 与共享方案|GPU 调度与共享方案]] 中展开。

第三条是有无 ECC 显存纠错：开启 ECC 会吃掉一小部分显存用于校验位，导致实际可用显存略低于规格页标称值，如果容量评估死扣标称数字，Pod 就会频繁卡在「差一点放不下」的边缘；而缺乏 ECC 的消费级卡在长跑大模型训练时，遇到内存位翻转引发静默异常的风险更高。

第四条是供电与散热引发的降频（Throttling），它在监控大屏上特别容易伪装成「算法退化」。你可以随时执行 `nvidia-smi -q -d PERFORMANCE` 读取一组降频原因标志位：`Idle` 代表空闲省电不用管；`Applications Clocks Setting` 说明有人手工锁频了；`SW Power Cap` 代表撞到了 TDP 功耗墙；`SW Thermal Slowdown` 与 `HW Thermal Slowdown` 分别对应软件提前温控和硬件过温保护，需排查风道与风扇；`HW Power Brake Slowdown` 提示机柜外部 PDU 触发了电源制动；`HW Slowdown` 是风险最高的供电或散热硬件保护信号；而 `Sync Boost` 则是多卡同步降频——这意味着只要组里有一张卡出异常拖后腿，其余健康卡也会跟着一起被拉慢（具体取值以对应驱动版本为准）。

走到这里，最后一个核心问题自然浮出水面：既然单机拓扑和机型差异如此要命，我们怎么把这些物理事实翻译进 Kubernetes 的调度世界里，让调度器别再犯「乱配鸳鸯」的低级错呢？

这里存在着一个本质上的模型错配：**GPU 互联拓扑是一张复杂的带宽与亲和图，而原生 Kubernetes 调度器眼里原本只有「节点名」和「资源整数」。**

要打通这段信息断层，单靠某一个插件绝对做不到，必须依靠三方角色各司其职加上节点级 `Topology Manager` 共同咬合，整条协同链路如下图所示。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as "训练作业（Volcano Job）"
    participant S as "调度器插件（Volcano / Kueue）"
    participant K as "kubelet + Topology Manager"
    participant D as "Device Plugin"
    participant C as "NCCL 集合通信库"

    U->>S: "声明 8 卡/节点、机型标签、Gang 语义与故障域打散"
    S->>S: "按 NFD/GFD 标签筛选同型号节点<br/>按 zone 约束拓扑分布"
    S->>K: "将整组 Pod 原子绑定到目标节点"
    K->>D: "请求 Allocate 分配 8 张加速卡"
    D-->>K: "返回设备 ID 与 NUMA topology hint"
    K->>K: "按 policy（如 single-numa-node）对齐 CPU/内存/设备"
    K-->>U: "容器启动并注入可见设备集合"
    U->>C: "训练框架拉起进程组启动初始化"
    C->>C: "实测探测 NVLink 域与网卡并建环/建树"
```

图 5 Kubernetes 拓扑感知调度中标签、插件、kubelet 与 NCCL 的四段协同链路

如上图所示，这三方配合各自都有清晰的边界与盲区：第一方是节点标签（由 NFD 和 GPU Feature Discovery 采集打标，例如 `nvidia.com/gpu.product`、`nvidia.com/mig.capable`，具体键名随 Operator 版本演进），它负责告诉调度器「这台机器是什么型号」，但它表达不了节点内部 NVLink 域到底怎么切——同时你绝对不能把 `topology.kubernetes.io/region` 或 `zone` 故障域标签当成高带宽域来用。

第二方是 Device Plugin，它向 kubelet 上报 `nvidia.com/gpu` 资源计数（MIG 模式下按实例规格上报）以及每个设备的 NUMA `topology hint`，但它同样无法向调度器表达「哪四张卡互为 NVLink 邻居」。

第三方是调度器扩展插件（如 Volcano 或 Kueue）加上 kubelet 的 `Topology Manager`：调度器插件负责机型筛选、故障域打散与 Gang 整组启动，细节见 [[云原生/AI算力集群工程/05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue|拓扑感知与批调度]]；而节点侧的 `Topology Manager`（底层原理见 [[云原生/Kubernetes核心原理与架构/20 kubelet 节点深潜与软多租户边界——SyncLoop、PLEG、拓扑管理器与集群隔离治理|kubelet 节点深潜与拓扑管理器]]）负责把 CPU Manager、内存与设备 plugin 的提示对齐，提供 `none`、`best-effort`、`restricted` 和 `single-numa-node` 四档策略——越往后对齐越严格，碎片化时 Pod 被拒绝准入的概率也越高。

有必要把 `Topology Manager` 的 `scope` 和四档策略到底怎么裁决「准不准许 Pod 在这台节点上启动」拆开说清楚。首先是作用粒度 `scope`，它支持 `container`（默认值，只保证单个容器内部独占 CPU、大页内存与 GPU 落同一 NUMA）和 `pod`（保证同一个 Pod 里所有容器共享同一套 NUMA 对齐约束）。其次是四档 `policy` 面对各个 Hint Provider 返回的 NUMA 位图交集时的行为：`none` 完全不做对齐，直接放行；`best-effort` 尽量把资源对齐到同一个 NUMA，实在凑不齐也照样准入运行；`restricted` 只接受各组件给出的「首选（Preferred）亲和集合」的交集，如果节点剩余空闲确实无法满足最佳对齐就拒绝准入（`Topology Affinity Error`），直接把 Pod 挡回调度器等待重试；而最严格的 `single-numa-node` 甚至要求整颗 Pod 或容器用到的全部独占 CPU 核心、内存与 GPU 必须严丝合缝地塞进**同一个** NUMA 节点里，只要有一张卡或一个核落在隔壁 Socket，当场拒绝启动。

因此，当你在生产集群里开启 `single-numa-node` 时，如果某个训练 Pod 申请了 8 张卡，而这台 8 卡机器物理上把 4 张卡挂在 `NUMA 0`、4 张卡挂在 `NUMA 1` 上，结果就是无论机器多空闲，这个 8 卡 Pod 永远过不了准入校验。这是部署 `Topology Manager` 时最经典的一记回旋镖——你必须同时检查机器到底是双 Socket 4+4 分布还是单域对称分布，切忌抄别人 `kubelet` 配置里的 `single-numa-node` 一把梭。

另外顺带把一个经常被忽视的细节补全：在 Kubernetes 上启用 `Topology Manager` 之前，你往往还需要确认 `kubelet` 是否把 CPU Manager 配置为了 `static` 策略，以及你的训练 Pod 是否满足了 `Guaranteed` QoS 级别（CPU 和内存的 `requests` 严格等于 `limits`，且 CPU 为整数核）。只有满足了这些前置条件，CPU Manager 才会为容器锁定独占的物理核心并向 `Topology Manager` 提交有效的 NUMA `topology hint`，否则 `Topology Manager` 手里根本没有 CPU 侧的对齐提示，最终还是会退化为只看 GPU 单边的残缺对齐。

在实际落地的分工上，可以把平台三层防线理解成一段清晰的接力棒：**节点标签负责选对机型与故障域，Topology Manager 负责对齐单机 NUMA 与独占核，训练框架和 NCCL 负责把进程 rank 严丝合缝地落回同一个 NVLink 域。**

> [!info] 提示：什么时候反而应该克制拓扑感知调度
> 这套三层协同并不是每个团队的必选动作。如果你手里跑的是单卡推理服务、几十亿参数的纯数据并行微调，或者任务本身只占用 1 到 2 张卡，强行开启严苛的 NUMA 对齐和节点独占只会把整集群的装箱率砸出一堆碎片。拓扑感知调度的真实收益随单任务占用卡数和通信频率非线性放大：8 卡以内的任务通常靠机型标签加上简洁的节点亲和就绰绰有余，只有跨机同步的大型预训练任务才真正值得投入 Gang 批调度与全套拓扑约束。

下面是一份将机型筛选、故障域打散和 Gang 原子启动串起来的最小可用 Volcano Job 片段（具体字段取值以你部署的 Volcano 与 GPU Operator 版本为准）：

```yaml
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
                      - key: nvidia.com/gpu.product
                        operator: In
                        values: ["<目标机型标签值>"]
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

这段 YAML 里的三道控制阀其实每一道都有明码标价的副作用：强制同机型 `nodeAffinity` 会缩窄候选节点池，降低混部灵活性；`topologySpreadConstraints` 按 `zone` 打散提升了容灾韧性，却可能拉长跨机网络跳数与通信延迟；`minAvailable: 8` 的 Gang 语义根除了启动死锁，但在集群高负载碎片化时会延长大作业排队时间。

因此，我们还要牢牢记住两条实用边界：第一，单卡任务、纯数据并行小微调与普通在线推理完全不需要上重型拓扑感知调度，强行套用 `single-numa-node` 只会白白压低整集群装箱率；第二，一旦硬件本身进入 MIG 动态切分、共享 GPU 或跨节点模型受限于既有代码无法改并行度时，就必须重新按新实例边界测算带宽比，并在「节点级标签隔离、Pod 级 NUMA 对齐、进程级域内映射」这三层之间务实取舍——先接受边界，再谈最优解。

在收尾核对清单之前，我把本文算过的三道除法与衍生判据压缩成一张随时能在心里心算的速查小抄，方便你面对新机型时三十秒内做出量级估算：

```text
1. 卡内：算力 ÷ HBM 带宽        ≈ 300 FLOP/Byte（Hopper FP16 稠密；FP8 翻倍至 600+）
2. 卡间：NVLink ÷ PCIe Gen5     ≈ 7x（Hopper 900 vs 128 GB/s 双向）~ 14x（Blackwell 1.8 TB/s）
3. 内外：8×NVLink ÷ 8×400G 出口 ≈ 18x（7.2 TB/s vs 400 GB/s 双向；4 口则达 36x）
4. 消息：小消息高频看 BDP 时延（锁域内），大消息低频看带宽（可跨节点靠大 batch 摊薄）
5. 切分：8 卡机器若 topo 只有 4+4 的 NV# 加 SYS，TP 上限压到 4，切忌硬开 TP=8
6. 域变：MIG 切分后虚拟拓扑走 virtualTopology.xml，必须按实例重算并行假设
```

把上面六条心算口诀跟硬件物理连线对上号，以后无论是采购评审还是线上慢任务排查，你都不会再被一张漂亮的规格表带偏方向。

在离开单卡到 Kubernetes 拓扑这一整套判据之前，我想把四条容易被误当成「放之四海皆准」的适用前提再次钉牢。第一，本文全部带宽算术都假设单个任务规模超过单卡显存或算力上限——对于单卡任务，卡间拓扑根本不存在；第二，我们假设物理拓扑在任务运行期内静态不变，一旦启用 MIG 动态切分、时间片共享或虚拟 GPU，原有的域边界就会立即改写；第三，若模型框架硬编码死了并行维度无法调整，拓扑优化空间就只剩下落点选择这一步；第四，故障域与带宽域天然存在张力——为了提升容灾韧性把同作业副本打散在不同可用区或机柜，必然要支付跨交换机甚至跨脊梁网络延迟上升的账单。

在真正把训练作业推上新交付的机器之前，建议按「先物理硬件、再进程映射、最后调度平台」的顺序走完这八项核对动作：

1. 执行 `nvidia-smi topo -m`，确认 `NV#` 覆盖的域边界以及 `SYS` 落在哪些卡对之间。
2. 执行 `nvidia-smi topo -mp`，核对每张卡与对应高速网卡是否按 rail 同侧对齐。
3. 结合 `numactl --hardware` 与拓扑表右侧的 `CPU Affinity` / `NUMA Affinity` 列，确认每张卡归属的 CPU 与内存节点。
4. 在容器内同时检查 `$CUDA_VISIBLE_DEVICES` 与 `nvidia-smi --query-gpu=index,pci.bus_id,name --format=csv`，排查逻辑序号重排引发的错位。
5. 确保并行切分与物理域对齐：把 TP、SP 锁死在同一 NVLink 域内，把跨机流量留给 DP 或 PP。
6. 启用 `NCCL_DEBUG=INFO` 与 `NCCL_DEBUG_SUBSYS=INIT,GRAPH` 实测建链，确认同域通道走 `P2P` 而非 `SHM` 或 `NET`。
7. 导出 `NCCL_TOPO_DUMP_FILE`，逐台核对 NCCL 识别到的域形状是否与调度层假设一致（且绝不盲目跨机复用完整 dump）。
8. 校验节点标签（区分机型标签与 `zone` 故障域）、`Topology Manager` 策略及 Gang 语义是否与当前作业规模相称。

## 总结

在今天这篇文章中，我为你详细讲解了 GPU 硬件与互联拓扑背后的三级带宽账、并行策略划界依据以及单机与 Kubernetes 平台的拓扑落地方法。

回顾整条推演主线，我们先用一场不改连线却吞吐大起大落的对照实验引出了三道核心除法：卡内用 Hopper 约 `295 FLOP/Byte` 的机器平衡点解释了 FP8 下更多算子为何掉进显存带宽受限区；卡间用 NVLink 与 PCIe Gen5 的 `7 倍` 至 `14 倍` 落差以及 NVSwitch 与树形总线的结构差别，推演出 70B/7B 同一次 All-Reduce 的悬殊耗时；节点间用整机 `7.2 TB/s` 与 `400 GB/s` 出口的 `18 倍` 差距解释了超节点演进的物理动因。随后，我们把五种并行策略放进算账表，手把手演示了怎么阅读 `nvidia-smi topo -m` 的七种标记、怎么靠 NCCL 建链日志抓出静默跨域映射、怎么避开 CPU 侧 NUMA 与 cgroup v2 `cpuset` 冲突的三个暗坑，以及怎么让标签、Device Plugin、调度器插件与 `Topology Manager` 各司其职地把拓扑约束接进 Kubernetes。

把物理域认清、把通信放在宽路、把三方协同的边界守住，才能让买回来的每一瓦特电力真正变成有效算力。换个角度看，以后每当你遇到「同一份代码换个节点组就掉速」的怪事，不再需要盲目翻框架源码或乱试 NCCL 环境变量，而是顺着三道除法、`nvidia-smi topo -m/-mp`、`NCCL_DEBUG_SUBSYS=INIT,GRAPH` 以及 `/proc/<pid>/status` 这四把尺子一路量下去，绝大多数隐蔽瓶颈都会自己浮出水面。而在下一篇文章中，我们将走出拓扑纸面，来到机柜上架后的真实交付现场，一起拆解从 BIOS、内核、驱动、`nvidia-ctk` 到 `GPU Operator` 的九道串行工序与三组单向咬合的版本约束。

## 参考资料

1. NVIDIA, *H100 Tensor Core GPU Datasheet*: https://www.nvidia.com/en-us/data-center/h100/
2. NVIDIA Technical Blog, *GB200 NVL72 Delivers Trillion-Parameter LLM Training and Real-Time Inference*: https://developer.nvidia.com/blog/nvidia-gb200-nvl72-delivers-trillion-parameter-llm-training-and-real-time-inference/
3. NVIDIA, *nvidia-smi Documentation (`topo -m` / `topo -mp` / `PERFORMANCE`)*: https://docs.nvidia.com/deploy/nvidia-smi/index.html
4. NVIDIA, *NCCL User Guide: Environment Variables*: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html
5. NVIDIA, *Multi-Instance GPU (MIG) User Guide*: https://docs.nvidia.com/datacenter/tesla/mig-user-guide/
6. Kubernetes Documentation, *Topology Manager & Well-Known Labels*: https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/
7. Linux Kernel Documentation, *Control Group v2 (`cpuset` Controller)*: https://docs.kernel.org/admin-guide/cgroup-v2.html
8. Linux man-pages, *`numactl(8)`*: https://man7.org/linux/man-pages/man8/numactl.8.html
