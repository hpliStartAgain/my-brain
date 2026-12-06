---
title: "集群交付——裸金属、驱动栈与 GPU Operator"
date: 2026-12-01
tags: [Kubernetes, 云原生, GPU, 运维, 容器]
keywords: [GPU Operator, ClusterPolicy, 容器化驱动, NVIDIA Container Toolkit, nvidia-operator-validator, nvidia.ko, NCCL, DCGM Exporter]
aliases: []
---

# 03 集群交付——裸金属、驱动栈与 GPU Operator

**摘要：**

一台 GPU 服务器从机柜上架到能被 `kubectl` 调度起来跑训练，中间隔着九道工序：BIOS 与固件、操作系统、内核与内核头文件、GPU 驱动、CUDA 工具链、容器运行时、NVIDIA Container Toolkit、Device Plugin，以及把它们组织成一套可维护状态的 GPU Operator。每一道工序都有自己的版本约束，而且这些约束是单向咬合的：新驱动可以跑旧 CUDA 程序，反过来不成立；内核升了级，为旧内核编译的 `nvidia.ko` 立刻失效；toolkit 与底层 libnvidia-container 分包发布，版本一错位，容器里就没有设备节点。本文先把这条链条摊开，给出驱动与 CUDA、内核与内核模块、toolkit 与 libnvidia-container 三组约束的边界；再把 GPU Operator 拆成「一个控制器 + 一组由 ClusterPolicy 驱动的 DaemonSet」，说明它为什么是 Operator 而不是安装脚本，以及容器化驱动在内核升级与滚动升级上的真实代价；随后对照镜像预装、Operator 全自动、手工 Ansible 三条交付路径，与裸金属、直通虚机、vGPU 三种基础设施形态的取舍；最后给出一份十二项、每项都带命令与期望输出的验收清单。全篇的落点不是背下版本号，而是建立一条可复核的判断顺序：从内核态往上逐层确认，再谈容量与调度。

---

## 第 1 章 从机柜到第一个 GPU Pod

### 1.1 一条被误认为一个软件的链条

在 CPU 集群的语境里，交付一件相当轻的事：装好操作系统、装好容器运行时、把 kubelet 拉起来，节点进入 `Ready`，工作负载就能落上去。内核、驱动、运行时之间的耦合很浅，多数发行版组合都能直接工作。

GPU 集群把这件事的复杂度提高了一个数量级。一台八卡服务器通电之后，`kubectl get nodes` 显示 `Ready` 只说明 kubelet 与 API Server 的心跳正常，它既不保证驱动装载成功，也不保证调度器看得见那一块块卡。从「机器在机柜里」到「训练任务拿到 `nvidia.com/gpu: 8`」，中间要做九件事，每一件都有自己的版本约束与失效模式，而且这些约束是串行咬合的——前面一环的版本选错，后面所有环都在错误的前提上搭建。

这九环是：

1. 上架与 BIOS、固件设置
2. 操作系统安装
3. 内核版本与内核头文件
4. NVIDIA GPU 驱动（`nvidia.ko` 与用户态库）
5. CUDA 工具链与 `cuda-compat` 一类兼容包
6. 容器运行时（containerd 或 CRI-O）
7. NVIDIA Container Toolkit 与 libnvidia-container
8. NVIDIA Device Plugin
9. GPU Operator（把 4 到 8 变成被控制器持续管理的状态）

> [!info] 本列的边界
> 本列讲的是 xPU 算力集群从交付到治理的工程问题。GPU 硬件规格与互联拓扑的带宽账在 [[02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账]]；一张卡如何被切成多份、Device Plugin 的资源模型与 MIG 的隔离强度在 [[04 GPU 调度——Device Plugin、MIG 与共享方案]]；卡跑起来之后看什么指标、XID 怎么分类在 [[08 xPU 可观测——DCGM、XID 与慢节点检测]]。控制器与调和循环的一般原理不在这里重讲，见 [[09 控制器模式与协调循环：从 Deployment 到 Operator]] 与 [[12 CRD 与 Operator 模式：自定义控制器与扩展 K8s]]。

### 1.2 九个环节与各自的责任方

把这九环画成一条链，能看清一件容易被忽略的事实：整条链上真正属于「GPU 厂商」的只有第 4、5、7、8 环的软件部分，其余每一环的归属都在别处——BIOS 归服务器厂商，操作系统与内核归发行版与内核维护者，容器运行时归 CNCF 项目，第 9 环才轮到做集成的人。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A[上架与 BIOS/固件] --> B[操作系统]
    B --> C[内核与内核头文件]
    C --> D[GPU 驱动 nvidia.ko]
    D --> E[CUDA 工具链]
    E --> F[容器运行时 containerd]
    F --> G[NVIDIA Container Toolkit]
    G --> H[Device Plugin]
    H --> I[GPU Operator 接管持续状态]
    C -. 内核版本约束模块编译 .-> D
    D -. 驱动版本约束 CUDA 运行时 .-> E
    G -. 与 libnvidia-container 同源分包 .-> F
    I -. reconcile 前四环并校验 .-> D
```

按责任方拆开看，情况更清楚。同一台机器上，五个不同的组织在写同一份软件基线，任何一方独立升级，都会把整条链的平衡打破。这是交付困难的根源，跟技术本身是否复杂关系不大。

| 环节 | 交付物 | 失败时的表征 | 变更归属 |
| :--- | :--- | :--- | :--- |
| BIOS 与固件 | Above 4G Decoding、SR-IOV、IOMMU、GPU 微码 | 卡识别不全、PCIe 降速、虚机直通失败 | 服务器厂商 |
| 操作系统 | 发行版与版本 | 驱动容器找不到对应包源 | 平台团队 |
| 内核与头文件 | `kernel`、`kernel-headers`/`kernel-devel` | 驱动容器报无法解析内核版本 | 发行版 |
| GPU 驱动 | 内核模块与用户态库 | `nvidia-smi` 失败、模块装载报错 | GPU 厂商 |
| CUDA 工具链 | 运行时与编译器 | 应用报错要求更新驱动 | 框架/训练团队 |
| 容器运行时 | containerd、CRI-O | 运行时找不到 nvidia 处理器 | 平台团队 |
| Container Toolkit | 注入 GPU 的 hook 与 CDI 规范 | 容器内无设备、`no runtime for "nvidia"` | 平台团队 |
| Device Plugin | 上报 `nvidia.com/gpu` 资源 | 节点可见但资源为 0 | 平台团队 |
| GPU Operator | 上述组件的版本与状态 | 节点长期 `NotReady`、组件反复重启 | 平台团队 |

### 1.3 失败会记在同一个账上

链条串行的一个直接后果是：错误的现象出现在链尾，根因常常在链头。节点上 GPU Pod 起不来，可能是 Device Plugin 没上报资源，也可能是 toolkit 注入失败，但真正的起因可能是三个月前一次内核升级，让驱动模块再也编不出来。

排障之所以会绕远路，是因为每一环的报错都在自己的抽象层讲自己的语言。内核说 `module verification failed`，驱动容器说 `Could not resolve Linux kernel version`，containerd 说找不到名为 `nvidia` 的运行时，kubelet 说 Pod 沙箱创建失败，调度器只说资源不足。同一件事故，五种叙述，而它们并不指向同一处。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S[节点 Ready 但没有 GPU 资源] --> A{驱动模块在不在}
    A -- 不在 --> A1[内核与头文件不匹配<br/>重建驱动容器]
    A -- 在 --> B{nvidia-smi 能不能出卡}
    B -- 不能 --> B1[驱动与用户态库版本错位<br/>或卡本身故障]
    B -- 能 --> C{容器里有没有设备}
    C -- 没有 --> C1[toolkit 与运行时配置缺失]
    C -- 有 --> D{资源计数正不正常}
    D -- 为 0 --> D1[Device Plugin 未上报<br/>或被判为不健康]
    D -- 正常 --> E[问题在调度侧<br/>不在交付侧]
```

这张图的取用顺序是自下而上的：先确认内核态有没有模块，再确认用户态能不能出卡，然后才看容器与资源计数。倒过来查，会花大量时间在调度器与 Pod 事件上兜圈子，而那里通常只是别人错误的回声。

---

## 第 2 章 版本约束：一条会互相咬死的依赖链

### 2.1 驱动与 CUDA：兼容只朝一个方向开放

把 GPU 软件栈的版本关系说成「驱动版本要大于等于 CUDA 版本」是不准确的，准确的说法是三条不同的兼容规则在同时生效。

第一条是向后兼容（backward compatibility）。用旧版 CUDA 编译的程序，在新版驱动上可以直接运行，这条规则从 CUDA 早期就成立，也是整个生态能滚动升级的基础。

第二条是次版本兼容（Minor Version Compatibility），从 CUDA 11 开始成为默认行为。它允许用同一个大版本族内任意 CUDA 工具链编译的应用，跑在「足够新」的驱动上。按 NVIDIA 官方兼容性文档的口径，CUDA 12.x 要求驱动不低于 525 分支，CUDA 13.x 要求不低于 580 分支；在此之上还有一条容易混淆的边界——同一大版本族内的工具链可以跨小版本运行，但功能集合受限。文档给出的三个限制值得记住：依赖新版本驱动才有的特性会返回 `cudaErrorCallRequiresNewerDriver`；编译到 PTX 的应用在旧驱动上会出运行时问题；编译时必须显式指定目标架构（`nvcc -arch=sm_xx`）。

第三条是向前兼容（Forward Compatibility），从 CUDA 10.0 引入，用于跨大版本族——让用新工具链编译的应用跑在旧驱动上。它不是驱动自身的能力，而是一个额外安装的兼容包，包名形如 `cuda-compat-<主版本>-<次版本>`，例如 `cuda-compat-13-5`，安装后驱动库落在 `/usr/local/cuda-13.5/compat/`，需要通过 `LD_LIBRARY_PATH` 或加载器配置让它被找到。这条路有明确的前提：只适用于 NVIDIA 数据中心 GPU、部分 NGC Server Ready 的 RTX 型号与 Jetson；只覆盖 CUDA，不覆盖 OpenGL/Vulkan 互操作；跨分支组合是否成立要查官方兼容矩阵，不能凭感觉配对。

三条规则合起来，能推出一个在交付现场最常被问错的问题的答案。`nvidia-smi` 右上角那一行 `CUDA Version: xx.x` 不是「本机装的 CUDA 版本」，而是「这个驱动能支持的最高 CUDA 运行时版本」。它反映的是驱动侧的上限，容器里实际装的是哪个 CUDA toolkit，`nvidia-smi` 根本不知道。把这一行当成 CUDA 版本去排障，方向从第一步就偏了。

还有一条容易被跳过的边界：驱动侧的兼容是**单向**的。新驱动跑旧程序可以，旧驱动跑新程序要么被次版本兼容兜住，要么必须上兼容包，兼容包本身还有矩阵限制。想通过「只升级容器里的 CUDA」来绕开驱动升级，多数情况下绕不过去。

### 2.2 内核与驱动模块：nvidia.ko 只在匹配的内核上成立

驱动不是一个纯用户态的库包。它的核心是一个内核模块 `nvidia.ko`，必须针对具体的内核版本、具体的发行版内核 ABI 编译出来，然后由内核装载。内核与模块之间的关系不像动态库与进程那样宽松，它是强绑定的：内核版本变了，原先编译好的模块要么装不上，要么装上了也不安全。

这就解释了容器化驱动为什么必须把内核头文件当成依赖。GPU Operator 的驱动容器不是把一个预编译好的模块塞进内核，它在节点上执行安装，需要与运行内核版本精确对应的 `kernel-headers` 或 `kernel-devel` 包。当节点运行的 kernel 不是仓库里最新的那个版本，容器可能找不到对应版本的包头，官方文档记录的典型报错是 `Could not resolve Linux kernel version`。文档给出的绕行办法是把归档仓库（譬如 CentOS 的 vault）通过 ConfigMap 挂进驱动容器，让它能装到旧内核对应的头文件。

反过来，内核升级的破坏力也是从这条约束来的。内核包一升级，重启后运行内核变了，为旧内核准备的模块不再匹配，`nvidia-smi` 会以「驱动没加载」这一类方式失败，卡在 `lspci` 里还看得见，在容器里却一个都看不见。内核自动升级与 GPU 驱动之间的冲突，几乎都是这一个机制造成的，后文第 9 章会专门复盘。

### 2.3 toolkit、libnvidia-container 与容器运行时

NVIDIA Container Toolkit 这一层常被当成一个包，实际是分工明确的一组组件。按官方安装文档的口径，在 Debian 系上一套完整的安装要装四个包：`nvidia-container-toolkit`、`nvidia-container-toolkit-base`、`libnvidia-container-tools`、`libnvidia-container1`，而且文档示例里这四个包用的是同一个版本变量。这不是排版偷懒，而是因为它们本来就是同源发布、内部协议对齐的一套东西：`nvidia-container-toolkit` 提供 `nvidia-ctk` 与运行时处理器，`libnvidia-container` 负责真正把设备节点与驱动库挂进容器。

上层还要接住容器运行时。对 containerd，`nvidia-ctk runtime configure --runtime=containerd` 会写一个 drop-in 文件并调整 `config.toml` 的 `imports`，让运行时认识名为 `nvidia` 的处理器；CRI-O 走各自的 drop-in 目录。这一段配置的失效模式很典型：kubelet 尝试创建 Pod 沙箱时报 `no runtime for "nvidia" is configured`，说明运行时配置里没有这个处理器，而处理器是 toolkit 加进去的——所以这条报错的根因通常在 toolkit 启动失败，或者在驱动容器还没就绪时 toolkit 就抢先启动。

版本错位的表现不像内核问题那么戏剧化：容器能起来，`nvidia-smi` 可能报 NVML 初始化失败，也可能干脆看不到设备；hook 报错被 kubelet 吞进 Pod 事件里，看上去像运行时故障。这一层的排障靠 `nvidia-ctk` 的版本、libnvidia-container 的版本与驱动版本三者对照，任何一个不知道版本，结论都不成立。

### 2.4 打破约束会发生什么

把三组约束和它们的破坏方式放在一张表里，交付时按图索骥，能省掉大量猜测。

| 约束对 | 约束方向 | 典型破法 | 破掉之后的现象 |
| :--- | :--- | :--- | :--- |
| 驱动 ↔ CUDA 运行时 | 新驱动兼容旧 CUDA；旧驱动对新 CUDA 需要次版本兼容或兼容包 | 只升容器里的 CUDA 镜像，不动驱动 | 启动报错要求更新驱动，或 `cudaErrorCallRequiresNewerDriver` |
| 驱动 ↔ CUDA 大版本族 | 跨大版本族要 `cuda-compat-<主>-<次>` 包 | 装了兼容包但没配 `LD_LIBRARY_PATH` | 兼容包在磁盘上，程序仍用旧驱动库 |
| 内核 ↔ `nvidia.ko` | 模块必须对应运行内核 | 内核自动升级后重启 | 卡可见但驱动未加载，`nvidia-smi` 失败 |
| 内核 ↔ 头文件包 | 驱动容器安装时需要精确匹配的头文件 | 节点运行旧内核，仓库已滚到新内核 | 驱动容器报无法解析内核版本，模块不编译 |
| toolkit ↔ libnvidia-container | 同源发布，版本需一致 | 单独升级其中一个包 | hook 失败，容器内无设备节点 |
| toolkit ↔ 容器运行时 | 运行时需被写入 nvidia 处理器 | 重装运行时覆盖了配置 | `no runtime for "nvidia" is configured` |
| Device Plugin ↔ 驱动 | 插件通过 NVML 读设备 | 驱动在但插件版本过旧 | 资源计数缺卡，或 MIG 资源名不符 |

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph kernel[内核侧]
        K[Linux 内核版本]
        H[kernel-headers / kernel-devel]
        M[nvidia.ko 内核模块]
    end
    subgraph user[用户态]
        D[GPU 驱动用户态库]
        C[CUDA 运行时 / 工具链]
        CC[cuda-compat 兼容包]
    end
    subgraph container[容器侧]
        T[NVIDIA Container Toolkit]
        L[libnvidia-container]
        R[containerd / CRI-O]
        P[Device Plugin]
    end
    H -->|精确匹配| M
    K -->|强绑定| M
    M -->|NVML 接口| D
    D -->|支持上限| C
    CC -.->|跨大版本族时补位| C
    T -->|同源发布 版本一致| L
    T -->|写入运行处理器| R
    D -->|设备与库注入| L
    P -->|读取设备清单| D
```

这张图给出的阅读顺序与交付顺序相反：交付是自上而下搭，排障是自下而上查。两者都成立，但混着用必然绕路。关于卡与卡之间、节点与节点之间的带宽如何构成训练的瓶颈，那个面向在 [[02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账]]，本列不再展开。

### 2.5 一次交付要留下哪些版本

版本约束之所以反复变成事故，一半原因在记录：交付单上写「驱动已装」，排障时要的是六项具体版本。缺了其中任何一个，上面三组约束的判定就只能靠猜。

```bash
uname -r                                          # 运行内核
dpkg -l | grep -E 'linux-headers|linux-image'     # 头文件是否与内核匹配
nvidia-smi --query-gpu=driver_version --format=csv,noheader
nvidia-ctk --version                              # toolkit 版本
dpkg -l | grep -E 'nvidia-container-toolkit|libnvidia-container'
containerd --version
```

这六条命令的输出构成一份节点**版本基线**，应当随交付记录保存，而不是留在某次终端的滚动缓冲里。原因在前面的表格里已经给过：驱动与 CUDA 的边界靠驱动版本判断，模块编译靠内核与头文件判断，设备注入靠 toolkit 与运行时判断。四个判断，六条命令，缺一条就退化成经验判断——而经验恰好在事故当中最不可靠。

---

## 第 3 章 GPU Operator：reconcile 出一组控制器

### 3.1 安装脚本与 Operator 的结构性差别

处理这条链条有两种思路。一种是写一套脚本，把九环依次装一遍，跑通就收工；另一种是装一个控制器，让它把「这台机器应该有驱动、有 toolkit、上报名为 `nvidia.com/gpu` 的资源」当成一个可以反复收敛的目标状态。

两者的差别不在自动化程度，而在处理变化的能力。脚本的输入是人脑里的环境快照——作者当时知道内核是哪个版本、驱动要装哪一版、容器运行时配置文件在哪、节点上有没有预装的驱动。这些假设没有写在任何地方，所以脚本只能成功一次；节点扩容进来、内核升级、发行版换版，脚本就变成一份过期的说明书。

Operator 把这些输入显式化到一份 CR 里，再用调和循环把 CR 与现场对齐。它至少做三件脚本做不了的事。节点新加入集群时，标签出现，DaemonSet 自动补齐组件，不需要人工重新执行一次安装。内核或驱动版本变化时，控制器重新计算期望状态，把需要重建的组件重建。版本升级时按状态机滚动，每个节点的推进、暂停、失败都留下可观察的痕迹。

不过这不意味着 Operator 是「更聪明的安装脚本」。它引入的是另一种成本：排障从一层变成两层。第一层是 operand 为什么不健康，第二层是控制器为什么不去修它。前者是组件本身的问题，后者常常是标签、污点、RBAC 或 CR 配置的问题，两层混在一起看，最容易得出「Operator 有问题」这种没有信息量的结论。

### 3.2 组件分工

一次默认安装会在每个 GPU worker 节点上拉起一组工作负载，它们各管一段，而不是一个巨无霸容器。按官方文档的描述，默认安装会部署 NVIDIA GPU 驱动、NVIDIA Container Toolkit、NVIDIA Device Plugin、DCGM Exporter 与 MIG Manager，Node Feature Discovery 作为依赖默认也由 Operator 一并部署。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    CP[ClusterPolicy/cluster-policy] --> OP[gpu-operator 控制器 Deployment]
    OP -->|生成并维持| DS1[nvidia-driver 驱动]
    OP --> DS2[nvidia-container-toolkit]
    OP --> DS3[nvidia-device-plugin]
    OP --> DS4[nvidia-dcgm-exporter]
    OP --> DS5[nvidia-mig-manager]
    OP --> DS6[gpu-feature-discovery]
    OP --> NFD[node-feature-discovery]
    OP --> VAL[nvidia-operator-validator]
    NFD -->|打 PCI 厂商标签| NODE[GPU 节点]
    DS1 --> NODE
    DS2 --> NODE
    DS3 -->|上报 nvidia.com/gpu| NODE
    VAL -->|校验通过后打 deploy 标签| NODE
    NODE -->|标签 gate 各 operand 是否部署| OP
```

| 组件 | 形态 | 职责 | 失败时的表征 | 依赖 |
| :--- | :--- | :--- | :--- | :--- |
| gpu-operator | Deployment | 调和 ClusterPolicy，生成各 operand | 组件不出现、CR 状态非 ready | 无 |
| nvidia-driver | DaemonSet | 容器内安装驱动、编译装载模块 | 模块缺失，其余组件全部 `Init` | 内核头文件 |
| nvidia-container-toolkit | DaemonSet | 写入运行时配置、生成 CDI 规范 | 容器无设备，报没有 nvidia 运行时 | 驱动 |
| nvidia-device-plugin | DaemonSet | 上报 `nvidia.com/gpu`，健康检查 | 节点资源为 0 或少卡 | 驱动、toolkit |
| nvidia-dcgm-exporter | DaemonSet | 暴露 `/metrics` 的 GPU 遥测 | 指标为空，可观测断链 | 驱动 |
| nvidia-mig-manager | DaemonSet | 按节点标签应用 MIG 几何 | MIG 配置状态长期 pending | 驱动、MIG 机型 |
| gpu-feature-discovery | DaemonSet | 打产品型号、MIG、共享策略标签 | 调度器无法按型号选节点 | device-plugin |
| nvidia-operator-validator | DaemonSet | 跑四段校验决定节点是否就绪 | 节点长期无 GPU 资源 | 驱动、toolkit、插件 |
| node-feature-discovery | DaemonSet + Deployment | 探测硬件并打标准标签 | 节点不被识别为 GPU worker | 无 |

这张表里最值得留意的是最后一列。依赖关系是一条直线：驱动不到位，toolkit 起不来；toolkit 不到位，插件没有设备可报；插件不到位，validator 的 `plugin-validation` 一定失败；validator 失败，节点上的其他组件不会被继续放行。所以看到一个组件 `Init:0/1`，正确的第一反应是去看它依赖的那个上游，而不是给它加资源或者重启它。

### 3.3 节点准入靠标签，不靠直觉

Operator 如何知道哪台机器是 GPU 节点？这里的原则是**标签决定归属**，不靠人工标注。第一层标签来自 Node Feature Discovery 的硬件探测，其中 `feature.node.kubernetes.io/pci-10de.present=true` 是关键，`0x10de` 是 NVIDIA 的 PCI 厂商号。

组件是否落到某台节点，则取决于另一组标签。每个 operand 的 DaemonSet 用 `nvidia.com/gpu.deploy.<组件名>` 作为节点选择器，这些标签由控制器在合适的时候打上——包括 validator 通过之后才给下游组件打。这解释了两个常见困惑。

其一，为什么节点 `Ready`、`nvidia-smi` 也能出卡，但 `nvidia-device-plugin` 的 Pod 根本不存在。因为 `nvidia.com/gpu.deploy.device-plugin` 这个标签还没被打上，而控制器在等 validator 的结论。其二，为什么在 GPU 节点上执行 `kubectl get ds -n gpu-operator`，所有 DaemonSet 的期望数都是 0。因为节点带了 `NoSchedule` 污点而 DaemonSet 没有相应容忍，官方排障文档记录的正是这个场景，处置办法是去掉污点或者给 DaemonSet 加容忍。

调试期间还可以主动干预：给节点打 `nvidia.com/gpu.deploy.operands=false` 可以让所有组件跳过这台机器，打 `nvidia.com/gpu.deploy.driver=false` 可以只跳过驱动。这两个开关在做分批上线和维护窗口时很有用，代价是它们属于非常规状态，排障时如果看到某台节点行为与集群其余节点不同，先检查这类标签。

还有一处与准入相关但常被漏掉的准备：Operator 自身与它的组件都需要较高权限。集群若启用了 Pod Security Admission，需要把 Operator 所在命名空间标为 `privileged`，官方安装步骤里专门列了这一步；RBAC 被收得很紧的集群里，症状通常是组件根本不出现，而不是组件报错，因为控制器连创建 DaemonSet 的权限都没有。这类失败看起来像「Operator 不工作」，实际是入口就被拦下了。

### 3.4 CDI 带来的注入方式转向

容器拿到 GPU 的方式正在换代。过去 toolkit 往容器运行时里写一个名为 `nvidia` 的运行时处理器，RuntimeClass 指向它，由 hook 在容器启动时挂载设备与驱动库。现在的方向是 CDI（Container Device Interface），设备以 JSON 规范的形式声明，由运行时原生解析。

这个变化在版本上是有明确分界的。按当前 GPU Operator 文档的 Helm 参数说明，`cdi.enabled` 自 v25.10.0 起默认为 `true`，此时 Operator 不再把 `nvidia` 运行时配置成默认处理器，而改用 containerd 或 CRI-O 的原生 CDI 支持来注入 GPU；被弃用的 `cdi.default` 字段从 v25.10.0 起会被忽略。相关版本以对应版本文档为准。

对交付的意义在于排障时不能只看一条线索。在较新的默认配置下，`no runtime for "nvidia" is configured` 这类报错本不该再出现；如果它出现了，说明 CDI 通道没建立起来，或者集群里混着旧版本的配置残留。反之，在明确关闭 CDI 的集群里，运行时处理器不存在才是第一个要查的点。

---

## 第 4 章 ClusterPolicy：一份 CR 决定一条链

### 4.1 字段地图

GPU Operator 把「装什么、装哪个版本、怎么装」收敛到一份集群级的 CR：`ClusterPolicy`，实例通常名为 `cluster-policy`，**一份 CR 决定一条链**。查它的状态是一行命令，输出为 `ready` 才说明控制器认为当前配置已经收敛。

```bash
kubectl get clusterpolicy
# NAME             STATUS   AGE
# cluster-policy   ready    2026-06-05T17:28:22Z
```

一份能覆盖大多数场景的 CR 大致长这样。字段名与取值都取自当前版本文档，跨版本迁移时要对照自己集群的 CRD 校验，不要假设字段在所有版本上都存在。

```yaml
apiVersion: nvidia.com/v1
kind: ClusterPolicy
metadata:
  name: cluster-policy
spec:
  driver:
    enabled: true                 # 预装驱动的集群必须设为 false
    version: ""                   # 留空由 Operator 选择默认驱动，具体版本以对应版本文档为准
    kernelModuleType: auto        # auto / proprietary / open
    usePrecompiled: false         # true 时 version 填分支号，如 525
    upgradePolicy:
      autoUpgrade: true
      maxParallelUpgrades: 1
      maxUnavailable: 25%
      gpuPodDeletion:
        force: false
        timeoutSeconds: 300
      drain:
        enable: false             # 默认关闭，开启会驱逐节点上所有 Pod
  toolkit:
    enabled: true
    env:
      - name: CONTAINERD_CONFIG
        value: /etc/containerd/config.toml
      - name: CONTAINERD_SOCKET
        value: /run/containerd/containerd.sock
  devicePlugin:
    enabled: true
  dcgmExporter:
    enabled: true
  migManager:
    enabled: true
  nfd:
    enabled: true
  cdi:
    enabled: true
```

把其中会影响交付节奏的参数单独拎出来，标清往两个方向调各自付出什么，比死记默认值更有用。

| 字段 | 作用 | 调大/调严的代价 | 调小/调松的代价 |
| :--- | :--- | :--- | :--- |
| `driver.version` | 指定驱动版本 | 追新可拿到新卡支持与新特性，但每换一次就是全集群停机换件 | 保守版本稳定，但可能无法支撑新 CUDA 或新卡型 |
| `driver.kernelModuleType` | `auto`/`proprietary`/`open` | 选 `open` 便于配合新内核与部分新特性，但旧卡型不支持 | 选 `proprietary` 覆盖广，但新内核适配更慢 |
| `driver.usePrecompiled` | 用预编译模块容器 | 省掉节点编译时间，但只覆盖文档列出的发行版 | 关掉最通用，代价是每个节点都要现场编译 |
| `upgradePolicy.maxParallelUpgrades` | 并行升级节点数 | 调大缩短窗口，但故障面同时放大 | 调小更稳，集群大时窗口按节点数线性拉长 |
| `upgradePolicy.maxUnavailable` | 允许同时不可用比例 | 放宽能提速，但滚动期间可用算力下降 | 收紧更安全，可能与并行数互相压制而停滞 |
| `upgradePolicy.drain.enable` | 驱逐兜底 | 开启后能清掉不守规矩的 GPU 负载，但会驱逐节点上所有 Pod | 关闭更温和，但残留进程会让模块卸载失败 |
| `upgradePolicy.gpuPodDeletion` | 先删 GPU Pod | 激进删除能推进升级，但会打断长训练任务 | 保守等待更安全，但队列里的任务可能让升级长期停在原地 |
| `cdi.enabled` | 用 CDI 注入设备 | 打开是新路径，排障资料少 | 关闭回退旧处理器，长期看是技术债 |
| `mig.strategy` | `single` 或 `mixed` | `mixed` 支持多 profile，但资源名碎片化 | `single` 清单简单，但要求每卡 MIG 几何一致 |

### 4.2 driver.enabled 的判据

`driver.enabled` 默认为 `true`，含义是「由 Operator 在容器里装驱动」。把它设为 `false` 的场合是节点上已经有驱动——云厂商镜像、DGX Base OS、或者用配置管理工具统一推的驱动。

这里有一个会被误读的行为。如果节点上已装驱动而你没有设 `driver.enabled=false`，驱动的 init container 会检测到预装驱动，给节点打上标记，然后驱动 Pod 终止并不会再被调度到该节点，Operator 继续启动 toolkit 等后续组件。看上去像「驱动装了一半自己退了」，实际是设计好的分支。知道这一点，就不会去追一个不存在的故障。

判据可以简化为三个问题。驱动是否需要由平台团队统一控制版本？内核是否会被频繁升级？节点是否只有一种操作系统？

三个都是「是」，容器化驱动合适，因为版本与配置集中在 CR 里，内核变化时控制器会重建。出现「节点上已经有厂商维护的驱动与固件组合」或者「驱动必须装配在系统镜像里以满足合规」这类约束，就设 `driver.enabled=false`，把驱动交给镜像与配置管理，Operator 只负责后面几环。

### 4.3 预装与容器化的混合形态

真实集群里更常见的是混合：驱动预装，toolkit 容器化；或者两者都预装，只让 Operator 管插件与 exporter。这两种形态都有明确的配置要求。

驱动容器化但 toolkit 预装时，要把 toolkit 配置里的 root 指向驱动容器的安装目录，因为容器化驱动把驱动装在 `/run/nvidia/driver`，而 toolkit 默认在根目录找驱动库。官方文档给的做法是改 `/etc/nvidia-container-runtime/config.toml` 里被注释掉的 `root` 一行，并让 `toolkit.enabled=false`。

驱动与 toolkit 都预装时（DGX Base OS 这类场景），`driver.enabled=false` 与 `toolkit.enabled=false` 要同时设置，并且安装前必须确认容器运行时的默认运行时是 `nvidia`。

还有一条边界值得提前确认：使用 ClusterPolicy 管理驱动时，所有运行 GPU 负载的 worker 必须是同一个操作系统版本。要在同一集群里混多种 OS 与内核，得改用 NVIDIA Driver CRD 那套按节点池划分的模型。异构节点是很多自建集群的现状，这条约束不满足，容器化驱动这条路根本走不通。

---

## 第 5 章 容器化驱动的代价

### 5.1 容器持有的是模块，不是固件

容器化驱动常被理解成「把驱动打包成镜像，像装个应用一样装它」。这个理解漏掉了最关键的一点：驱动容器真正在做的事是编译并装载内核模块，运行期间它必须持续持有这些模块的加载状态。

官方文档对升级特殊性的解释很直白：驱动 DaemonSet 在升级时需要特别考虑，因为内核模块必须在每次驱动容器重启时卸载并重新加载。完整的升级动作是五步——禁用所有对驱动的客户端、卸载当前内核模块、启动新版本驱动 Pod、安装并装载新模块、恢复客户端。这不是一次软件包替换，而是一次有明确停机窗口的**换件作业**。

由此可以推断三件事。第一，驱动 Pod 的重启不是无副作用的操作，任何让驱动容器重建的动作都等于让这台机器上的 GPU 短暂消失。第二，容器持有的是模块，不是固件，因此容器化并不能免掉内核头文件依赖，它只是把编译环境搬进了容器。第三，镜像拉取被算进了交付时间，因为每台机器都要拉一个体积不小的驱动镜像。

### 5.2 内核升级是第一个雷

内核与模块的强绑定，在容器化驱动下表现为一个非常具体的失败：节点重启进入新内核，驱动容器按新内核重新编译模块，如果仓库里没有与新内核对应版本的头文件包，编译直接失败。

这也是 `driver.usePrecompiled` 存在的原因。打开它，Operator 会尝试使用带预编译内核模块的驱动容器，省掉现场编译；代价是覆盖范围受限于文档列出的发行版，而且 `driver.version` 要填驱动分支号而不是完整版本号。反过来，关掉它最通用，代价是每个节点都要现场编译一次，交付时间随节点数增长。

编译这件事的耗时是能感知的。按公开资料与常见服务器的实测经验推算，单节点模块编译在分钟级，驱动镜像拉取在数分钟量级，二者相加就是每台机器从「节点加入」到「驱动就绪」的固定开销。具体数字与网络、镜像缓存、镜像仓库位置强相关，这里给的是量级判断而不是基准。

驱动容器的启动还有一段固定的观察期。按当前版本的 Helm 参数说明，驱动容器的健康检查默认带 60 秒初始延迟，检查动作本身是执行 `nvidia-smi`，并带有超时上限，集群里 `nvidia-smi` 响应慢时该值需要相应放宽；在首次编译模块的节点上，这段等待只会更长。这解释了一种常见现象：驱动 Pod 明明在正常工作，却长时间没有进入 Ready，下游组件于是一直停在 `Init`。看到这个状态不要急着删 Pod，先给日志与 `dmesg` 留出观察时间，再判断它究竟卡住了还是在编译。

### 5.3 升级状态机与驱逐策略

改驱动版本不复杂，一行 patch 就行。

```bash
kubectl patch clusterpolicies.nvidia.com/cluster-policy \
  --type='json' \
  -p='[{"op": "replace", "path": "/spec/driver/version", "value": "<目标版本>"}]'
```

字段结构本身也在演进：较早版本的文档用取值固定的策略字段承载驱逐行为，当前版本把它换成了对象式的 `upgradePolicy`，跨版本迁移时以对应版本文档为准，不要照着旧文章抄字段名。

复杂的是接下来控制器做什么。当前版本的 GPU Operator 默认启用升级控制器，让每台节点逐个经过一串状态，状态以节点标签 `nvidia.com/gpu-driver-upgrade-state` 的形式呈现，这个设计让「升级卡在哪一步」变成一个可查询的事实，而不是猜测。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    state "upgrade-required" as UR
    state "cordon-required" as CR
    state "wait-for-jobs-required" as WJ
    state "pod-deletion-required" as PD
    state "drain-required" as DR
    state "pod-restart-required" as PR
    state "validation-required" as VR
    state "uncordon-required" as UC
    state "upgrade-done" as DN
    state "upgrade-failed" as FL
    [*] --> UR: 检测到驱动 Pod 版本落后
    UR --> CR: 准备升级
    CR --> WJ: 等待指定任务收敛
    WJ --> PD: 删除占用 GPU 的 Pod
    PD --> DR: 仍有 GPU Pod 未被删除且开启 drain
    PD --> PR: GPU Pod 已清理
    DR --> PR: 节点完成驱逐
    PR --> VR: 重建驱动容器
    VR --> UC: 校验通过
    UC --> DN: 恢复可调度
    VR --> FL: 校验失败
    DR --> FL: 驱逐超时
    DN --> [*]
    FL --> [*]
```

看清楚两个默认值，就能理解大部分「升级把训练任务打断了」的事故。一是驱逐默认是关的：`drain.enable` 默认为 `false`，控制器的常规手段是先删除持有 GPU 的 Pod（`gpuPodDeletion`），只有在删除失败且显式开启 `drain` 时才会走到 `drain-required`。二是 `drain` 一旦打开，驱逐范围是节点上的所有 Pod，包括与 GPU 无关的负载，官方文档把它明确标注为会中断节点上所有工作负载的操作，并建议只在 Pod 删除策略不足时启用、且用 `podSelector` 限制范围。

监控手段是配套的。节点标签看单点状态，Operator 暴露的 `gpu_operator_nodes_upgrades_in_progress`、`gpu_operator_nodes_upgrades_done`、`gpu_operator_nodes_upgrades_failed`、`gpu_operator_nodes_upgrades_pending` 这类指标看集群整体进度，事件流里 `GPUDriverUpgrade` 记录了每次状态迁移。三者结合，才能回答「这次升级现在到哪了」。

一张判据表收束这一节。

| 维度 | 容器化驱动 | 预装驱动 |
| :--- | :--- | :--- |
| 版本控制权 | 集中在 ClusterPolicy，改 CR 即生效 | 分散在镜像与配置管理工具 |
| 内核升级后的恢复 | 控制器重建驱动容器，自动重编译 | 需重装驱动或依赖 DKMS，链路由镜像方决定 |
| 交付时间 | 每节点拉镜像加编译，分钟级起步 | 随镜像发布，节点加入即就绪 |
| 停机面 | 驱动容器重启即短暂失卡，滚动升级需驱逐 | 内核与驱动升级同样需要重启，但可与 OS 变更合并 |
| 异构节点 | ClusterPolicy 要求 GPU worker 同 OS | 可混 OS，由镜像方负责 |
| 排障复杂度 | 两层：operand 与控制器 | 一层：系统包与内核 |
| 适用场景 | 自建裸金属、追求统一版本与自动化 | 云上 GPU、DGX、强合规镜像 |

---

## 第 6 章 validator：节点为什么一直 NotReady

### 6.1 四段校验

`nvidia-operator-validator` 是这条链上最容易被忽略、也最值得先看的一个组件。它本身不提供任何 GPU 能力，作用是给节点做体检，把「这条链到底通不通」压缩成一个 Pod 的状态。

它的实现是一个带四个 init container 的 DaemonSet，四个容器按序执行：`driver-validation`、`toolkit-validation`、`cuda-validation`、`plugin-validation`，分别对应驱动、工具包、CUDA 与设备插件四段。这个结构在 `kubectl get pods` 的输出里显示为 `Init:0/4`，看到这个数字就是在等第一段。

先把两件事分开：节点的 `Ready` 由 kubelet 决定，与卡是否可用没有关系；validator 决定的是这台机器上的 GPU 资源能不能被暴露给调度器。校验结论不是形式，它是**准入闸门**。控制器依据校验结果决定是否给节点打上游标签，进而决定后续组件要不要部署到这台机器上。所以「节点没有 `nvidia.com/gpu` 资源」这件事，在资源层面表现为调度器看不到容量，在控制层面表现为 validator 没通过、标签没打、插件没被部署。跳过 validator 直接去看 Pod 为什么 Pending，等于跳过体检报告去猜病灶。

MIG 场景下这个闸门会重跑一次。官方 MIG 文档的 MIG Manager 日志示例里能看到这样的输出：应用完新的 MIG 几何之后，它会主动删除 validator Pod 以重新执行全部校验，同时临时停掉各类 GPU 客户端。这意味着一台刚改过 MIG 配置的节点短暂没有 GPU 资源是正常过程，把它当成新故障去查，会白跑一遍排查路径。

### 6.2 从 Pod 状态到 dmesg 的路径

排查路径本身是固定的，从 validator 的状态往里走，一层层落到内核。下面这张图是从「节点没有 GPU」出发的实际走法。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A[kubectl get pods -n gpu-operator] --> B{validator 状态}
    B -- Init:0/4 长期不动 --> C[逐段看 init 容器日志]
    C --> C1[driver-validation 失败]
    C --> C2[toolkit-validation 失败]
    C --> C3[cuda-validation 失败]
    C --> C4[plugin-validation 失败]
    C1 --> D[看驱动容器日志与 dmesg]
    D --> D1{是否有 NVRM 或 Xid}
    D1 -- 有 Xid 79 类报错 --> D2[卡或链路故障 转硬件排查]
    D1 -- 无 但模块未装载 --> D3[内核头文件或签名问题]
    C2 --> E[检查运行时配置与 CDI]
    C3 --> F[检查驱动版本与 CUDA 版本边界]
    C4 --> G[检查资源上报与健康状态]
    B -- Running 但节点无资源 --> H[检查 deploy 标签与污点容忍]
```

具体命令按这个顺序来。先看组件的整体状态，把结论锁定到某一段校验上。

```bash
kubectl get pods -n gpu-operator -o wide
kubectl describe pod -n gpu-operator -l app=nvidia-operator-validator
kubectl logs -n gpu-operator <validator-pod> -c driver-validation
```

驱动这一段失败时，日志不足以说明问题时往内核看。官方排障文档给的建议是查 `dmesg`，并可以用 `NVRM` 与 `Xid` 两个关键词过滤，前者是驱动内核模块的输出前缀，后者是 NVIDIA 的错误分类码。

```bash
kubectl exec -n gpu-operator <driver-pod> -c nvidia-driver-ctr -- dmesg
sudo dmesg | grep -i NVRM
sudo dmesg | grep -i Xid
```

如果驱动容器的 init 阶段就报错，还要看 `k8s-driver-manager` 容器的日志，它负责在升级或安装前卸掉旧模块、停掉客户端。这两段日志合起来，才能判断是「模块编译不出来」还是「编译出来了但装载被拒」。

### 6.3 五个常见终点

排查走到最后，多数情况会落在下表这几处。这张表的用法是反向的：先看现象，直接跳到最可能的终点，再回验证。

| 现象 | 最可能的终点 | 处置方向 |
| :--- | :--- | :--- |
| 全部组件卡在 `Init`，validator `Init:0/4` | 驱动没起来 | 看驱动容器日志与 `dmesg`，优先怀疑内核头文件 |
| 驱动容器报无法解析内核版本 | 节点内核与仓库头文件不匹配 | 装对应头文件，或挂归档仓库 ConfigMap |
| validator 崩溃且日志提示系统未初始化 | NVSwitch 机型缺 fabric manager | 确认驱动容器是否探测到 NVSwitch，查 fabric manager 日志 |
| 驱动起来了但容器内无设备 | 运行时配置或 CDI 未生效 | 检查 toolkit 日志与运行时配置来源 |
| 资源数为 0 或少于实际卡数 | 插件把设备判为不健康 | 查插件日志中的 Xid 记录与设备的健康状态 |

表里第三行值得多说一句。NVSwitch 机型（DGX、HGX 这类）在驱动装载之后还需要建立内存 fabric，缺了这一步，前面几段校验看起来都能过，validator 却会以「系统尚未初始化」的方式崩溃。这种失败极其像软件 bug，实际是硬件拓扑少了一个服务，处置方向在驱动容器的探测逻辑与 fabric manager 的日志里，而不是在 CR 的字段里。

第四行的排查要点是分清两种注入方式。CDI 生效时，设备通过规范文件注入，`nvidia-ctk` 的运行时配置只起辅助作用；旧路径下则依赖运行时处理器。两条路径的检查点不同，混着查会得出互相矛盾的结论。

---

## 第 7 章 三条交付路径与三种基础设施形态

### 7.1 三条路径

同一批 GPU 服务器，交付方式通常落在三条路径上。三者的差别不是自动化程度的差别，而是**版本控制权**落在谁手里的差别。

第一条是镜像预装，云厂商的 GPU 镜像、厂商的 Base OS、内部统一 IDC 镜像都属于这一类，驱动、CUDA、运行时一次装好，机器起来就带卡。它的优势是快，节点扩容到可调度之间没有编译与配置的等待；代价是不可控，镜像里的版本是别人定的，Operator 要么被关掉驱动安装，要么与之打架。前文提到的那个分支在此处最容易踩到：镜像里已有驱动却忘了设 `driver.enabled=false`。

第二条是 Operator 全自动，驱动到插件全部容器化，版本写进 ClusterPolicy。它把版本控制权收回到平台团队手里，代价是排障面变成两层，并且每台节点都要付镜像拉取与模块编译的时间。这条路对节点的要求也最硬——同一个 ClusterPolicy 管驱动时，GPU worker 必须同一 OS。

第三条是手工或 Ansible 这类配置管理，逐台或逐批推到目标状态。它最可控，每条命令都能审阅，也不依赖 K8s 控制器；代价是不可扩展，节点数上去之后收敛速度与状态一致性都会崩塌，而且没有持续调和的能力，配置漂移只能靠巡检发现。

| 维度 | 镜像预装 | Operator 全自动 | 手工/Ansible |
| :--- | :--- | :--- | :--- |
| 版本控制权 | 镜像方 | 平台团队，集中在 CR | 平台团队，分散在 playbook |
| 节点就绪耗时 | 随镜像发布，最短 | 拉镜像加编译，分钟级 | 批量执行，随并发度线性下降 |
| 配置漂移 | 由镜像保证一致 | 控制器持续收敛 | 需额外巡检发现 |
| 内核升级后的恢复 | 需重新出镜像或补装驱动 | 控制器重建驱动容器 | 手工重装 |
| 异构节点支持 | 取决于镜像矩阵 | 需同 OS，或改 Driver CRD | 天然支持 |
| 排障面 | 一层，但缺少内部视角 | 两层，有完整状态与事件 | 一层，日志散落在各机 |
| 适合规模 | 中小集群、云上弹性节点 | 自建中大规模集群 | 试验环境、特殊机型 |

实践中很少有纯一条路径的集群。更常见的组合是：主力训练节点走 Operator，弹性节点走镜像预装并关闭驱动管理，特殊机型（老卡、异构 OS）留在 Ansible 里单独维护。分层的判据是「版本由谁负责，谁就承担这条链的可观测性」，两头都不管的节点，最后一定是最难排障的那批。把版本基线写进 Git、用控制器或流水线去执行，是让这套责任划分真正落地的做法，交付流水线本身的工程细节见 [[05 应用交付——Helm Kustomize 与 GitOps]]。

### 7.2 裸金属、直通虚机与 vGPU

基础设施形态决定的是另一样东西：从 GPU 到容器，中间是否还夹着别的软件层。这一层的深浅直接决定了「能不能拿到完整拓扑」和「能不能切分」。

裸金属是最短路径，PCIe 直连、NVLink 与 NVSwitch 全部可用，MIG 在硬件支持的前提下完整可用——按官方 MIG 文档的口径，MIG 从 Ampere 架构起支持，也就是计算能力不低于 8.0 的卡，A100、H100、H200、B200 这些型号都在支持列表里，单卡最多七个实例。

GPU 直通虚机（PCIe passthrough）把整张卡交给一台虚机，拓扑大体保留，虚机内跑 MIG 的流程与裸金属一致，官方文档明确说明在受支持的管理程序上、卡处于直通状态时，MIG 的工作流、工具与 profile 都可用。代价在别处：多了 IOMMU 与中断虚拟化的开销，卡无法超分，热迁移基本不可用，宿主机与虚机的 BIOS、固件、NUMA 对齐都变成两道工序。

vGPU 是另一条路，把一张物理卡切成多个虚拟 GPU 分给多台虚机，追求的是密度而不是单实例性能。它的前提条件比前两者都重：vGPU 必须配合 NVIDIA License System 使用，客户需要 License Server 或委托许可服务，许可证、vGPU 驱动版本与卡型三者要对得上；配置到 Kubernetes 时需要把许可配置与客户端令牌做成 Secret 交给 Operator。MIG 与 vGPU 还能叠加，但那要求先在宿主机做 MIG 划分，属于 AI Enterprise 文档覆盖的场景，交付链比前两者都长。

| 维度 | 裸金属 | 直通虚机 | vGPU |
| :--- | :--- | :--- | :--- |
| 拓扑完整性 | 完整，NVLink/NVSwitch 原生 | 基本完整，依赖整卡直通 | 单实例看不到卡间拓扑 |
| MIG 可用性 | 支持机型上完整可用 | 直通状态下与裸金属一致 | 需宿主机侧 MIG 划分配合 |
| 是否可超分 | 不可 | 不可 | 可，多虚机共享一卡 |
| 许可依赖 | 无 | 无 | 必须有许可服务 |
| 迁移与弹性 | 弱 | 弱，受直通限制 | 强，虚机级调度 |
| 训练适用性 | 最适合 | 适合，注意 NUMA 与中断开销 | 不适合大模型训练 |

### 7.3 训练该落在哪种形态

判断标准可以收敛成两条：训练需要的是「整卡加完整互联」，还是「按比例切片的算力」。

需要整卡与完整互联的场景——大模型预训练、需要 NCCL 跨卡跨机高频通信的作业、依赖 NVLink 带宽的并行策略——只有裸金属与直通虚机能满足，vGPU 的单实例网络与卡间路径会直接吃掉扩展效率。通信量小的场景，譬如小模型微调、批量推理、开发调试，切片的价值才显现出来，密度带来的成本摊薄可以覆盖性能损失。

云上 GPU 是第四条隐含路径，它把前三者的选择权部分收走。驱动栈由云厂商镜像控制，Operator 通常设 `driver.enabled=false`，只负责 toolkit、插件与 exporter；节点形态（是否直通、是否有 NVLink、跨节点是否同轨）由实例规格与放置策略决定，不在自己手里。用云上 GPU 做大规模训练，真正要核对的不是驱动版本，而是四件事：实例规格背后的互联能力（PCIe 代数、有无 NVLink）、跨节点的放置与拓扑保证、镜像里的驱动与 CUDA 是否覆盖框架要求、以及是否允许安装 RDMA 与 GPUDirect 这类数据面组件。前两项决定扩展效率的上限，后两项决定能不能跑通，四件事都核对完再谈容量。至于拓扑如何换算成通信量，那个面向属于 [[02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账]] 的范围。

---

## 第 8 章 交付验收清单：十二项

### 8.1 顺序为什么从下往上

验收清单的价值不在条目多，而在每一项都给出一组**命令加期望输出**。「检查一下 GPU 是否正常」这种条目，两个人执行会得出两个结论，等于没检查。

下面这份清单按链条顺序从下往上排：先确认内核态模块，再确认用户态出卡，然后确认容器注入，接着确认 K8s 资源可见，最后确认端到端能跑通信。这个顺序与排障顺序一致，任意一项不通过，后面的项都不用做，直接回到对应章节。

| 序 | 检查项 | 命令 | 期望输出 | 不通过说明什么 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 内核模块已装载 | `lsmod \| grep -E '^nvidia'` | 出现 `nvidia`、`nvidia_uvm` 等模块 | 驱动未装或未装载，回到第 2 章 |
| 2 | 内核日志无报错 | `sudo dmesg \| grep -i nvrm` | 只有初始化信息，无 error 与 Xid | 模块编译或装载有问题 |
| 3 | 卡能被枚举 | `nvidia-smi -L` | 逐行列出全部卡，含 UUID | 上架、BIOS 或卡故障 |
| 4 | 驱动与 CUDA 边界清楚 | `nvidia-smi` | 驱动版本符合预期，`CUDA Version` 不低于目标运行时下限 | 版本配对错误 |
| 5 | 拓扑符合硬件 | `nvidia-smi topo -m` | 卡间为 `NV#`，同交换机为 `PIX`/`PXB`，跨 Socket 为 `SYS` | 插槽错位、PCIe 降速或降宽 |
| 6 | NVLink 链路正常 | `nvidia-smi nvlink -s` | 每条链路状态正常，无不可用项 | 仅 NVLink 机型需要，链路或连接器问题 |
| 7 | Operator 配置已收敛 | `kubectl get clusterpolicy` | 状态为 `ready` | CR 有字段不被接受，或控制器异常 |
| 8 | 组件全部就绪 | `kubectl get pods -n gpu-operator` | 全部 `Running` 或 `Completed` | 有组件不健康，按第 6 章路径查 |
| 9 | 节点资源数量正确 | `kubectl get nodes -o json \| jq '.items[] \| select(.status.allocatable["nvidia.com/gpu"] != null) \| {name: .metadata.name, gpus: .status.allocatable["nvidia.com/gpu"]}'` | 每台 GPU 节点的数量等于物理卡数 | 缺卡通常意味着插件把设备判为不健康 |
| 10 | GPU 遥测有数 | `curl -s <dcgm-exporter>:9400/metrics \| grep DCGM_FI_DEV` | 出现带 GPU UUID 标签的指标行 | exporter 默认监听 `:9400`，无数据则遥测断链 |
| 11 | 容器内能看到卡 | 在申请了 `nvidia.com/gpu: 1` 的 Pod 内执行 `nvidia-smi` | 输出一张卡，与请求一致 | 注入环节失败，回到第 3 章 |
| 12 | 端到端通信达标 | `./build/all_reduce_perf -b 8 -e 8G -f 2 -g 8` | 输出各消息尺寸的带宽列，大尺寸段 `busbw` 处于链路期望区间 | 单机看 NVLink，多机看网络与 GPUDirect 路径 |

第 12 项要特别说明判定口径。`all_reduce_perf` 输出的 `busbw` 是算法带宽，含义在 nccl-tests 的 `doc/PERFORMANCE.md` 里有定义，它与链路的物理速率不是同一个量纲；跨机测试还要按 `mpirun -np <进程数> -N <每机卡数> ./build/all_reduce_perf -b 8 -e 8G -f 2 -g 1` 的方式启动，用 MPI 或 `NCCL_COMM_ID` 一类的引导机制把多个进程拉起来。判定时不看单次数字好不好看，而是看它是否与「拓扑能提供的带宽」处于同一量级，并与同批次其他节点横向对比——慢节点往往不是绝对值低，而是在整齐的一排里掉出来一个。

### 8.2 耗时的量级

交付计划需要时间预算，下面这些数字是按公开资料与常见环境推算的量级，不是基准测试结论，实际值受网络、镜像仓库位置、机型与发行版影响。

| 阶段 | 量级（示例推算） | 主要影响因素 |
| :--- | :--- | :--- |
| 驱动镜像拉取 | 数分钟起，就近仓库可压到分钟以内 | 镜像体积、带宽、是否命中缓存 |
| 内核模块编译 | 分钟级每节点 | 内核头文件是否就绪、CPU 与并发度 |
| toolkit 配置与运行时重载 | 秒级到分钟级 | 是否需要重启 containerd、是否用 CDI |
| validator 四段校验 | 分钟级 | CUDA 校验含一次端到端跑测 |
| 单节点端到端就绪 | 分钟级到十余分钟 | 上述各项叠加，冷启动取上限 |
| 全集群滚动升级 | 按 `maxParallelUpgrades` 与节点数线性叠加 | 并发数、`maxUnavailable`、驱逐是否触发 |

把这些数量级和一个事实放在一起看：一台八卡机器的价格与它的交付时间不是同一个尺度，但交付时间决定了这批机器在财务上什么时候开始产生价值。验收清单不通过就投产，等于把交付时间转成了后续的排障时间，而排障时间的成本通常更高。

### 8.3 清单之后留下什么

清单跑完，交付并没有结束，因为「通过」是一个带日期、带版本基线的结论，不是一个永久状态。需要落盘的内容有四样：验收时间与执行人；节点名与它那一份**版本基线**（第 2.5 节的六条命令输出）；十二项的通过结论与关键输出片段，尤其是 NCCL 的带宽行与资源计数；以及与同批次节点的横向对比结果。

后一项最容易被省略，也最不该省略。慢节点在单点视图里完全正常，只有在整齐的一排数据里才会显出异常——同样是 `busbw`，八台节点里七台在同一水平，剩下一台低一档，那就是交付当天唯一能拿到的预警。等到训练跑起来再回看，样本已经被新的变量污染了。

---

## 第 9 章 反例与边界

### 9.1 内核自动升级把整批节点打出集群

第一个反例来自内核自动升级。这是自建集群最常见的一次性事故。节点开着自动更新，某天内核包升级，滚动重启，驱动模块与运行内核不再匹配，`nvidia-smi` 全部失败，节点仍然 `Ready`，只是 GPU 从调度器视野里消失了。

更麻烦的是这种事故的延迟暴露。已经跑起来的训练进程用的是先前装载的模块，重启才会断；新任务落到这些节点上直接 Pending，运维看到的是「资源不足」，而不是「驱动坏了」。等定位到内核版本，通常已经过去一段时间。

预防的三层要做全。内核包在节点上锁定版本，或从仓库排除；驱动走容器化并开启预编译模块，让重建有稳定的包来源；把内核升级纳入与驱动升级同一个变更窗口，升级后必须重跑第 8 章清单，而不是只等节点 `Ready`。节点基线怎么锁、升级窗口怎么排，属于集群层面的变更管理，通用流程见 [[06 集群升级 备份与容灾]]，GPU 节点只是在其中多了一层驱动校验。

### 9.2 容器化驱动升级把训练任务全清掉

第二个反例来自升级策略。开启 `drain.enable` 却没配 `podSelector`，一次驱动版本 patch 之后，控制器按状态机逐节点推进，`drain-required` 一触发就是 `kubectl drain` 语义——节点上所有 Pod 被驱逐，包括与 GPU 无关的监控组件与训练任务。文档对这个行为的描述用词很克制，但结论清楚：它会中断节点上所有工作负载。

正确的姿势是把驱逐当兜底而不是常规手段。先用 `gpuPodDeletion` 与 `podSelector` 处理 GPU 负载，用 `maxUnavailable` 约束同时不可用的比例，把窗口放在业务低峰，并在开始前对需要延后升级的节点打上 `nvidia.com/gpu-driver-upgrade.skip=true`。升级过程看标签与指标，而不是等于所有 Pod 都换成新版本。

### 9.3 只看 Pod Running 跳过 validator

第三种反例最隐蔽：验收时看到 `kubectl get pods -n gpu-operator` 全部 `Running`，就认为交付完成。实际上 validator 可能还没把标签打全，设备插件可能在把某张卡标记为不健康，节点上报的资源是 7 而不是 8。这类问题不会在部署时暴露，只会在训练任务排队、或者跑到扩展效率异常时才浮现。

这也是为什么第 8 章把「资源数量正确」与「端到端通信达标」单列成项。Pod 的运行状态只说明进程还活着，它离「算力可用」隔着一个校验闸门和一次真实通信。

### 9.4 Operator 不管的部分

把**责任边界**说清楚，比把能力说满更有用。GPU Operator 管理的是驱动、工具包、插件、exporter 这些软件组件的生命周期；不管 BIOS 与固件设置、不管 GPU 微码、不管节点的内核版本选择、不管 NUMA 与 IRQ 亲和、不管存储与高速网络的配置。NVSwitch 机型需要的 fabric manager 通常由驱动容器探测并安装，装了之后的运行状态也不在 Operator 的调和范围内。

也不适合硬套的场景有两类。一是操作系统异构且不想分池的集群，ClusterPolicy 管驱动要求同 OS，要用 Driver CRD 那套按节点池划分的模型。二是非 NVIDIA 加速卡，ClusterPolicy 的语义完全不适用，那属于另一条生态。至于调度层面的卡怎么分、分得多细，那是 [[04 GPU 调度——Device Plugin、MIG 与共享方案]] 的主题。

---

## 结语

交付这条链的本质，是把散落在五六个组织手里的版本约束，显式地写进一个地方，并让控制器负责维持。GPU Operator 的价值不是省掉安装步骤，而是把「这台机器应该有哪个驱动、哪个工具包、几张可用的卡」从人的记忆里搬到了一个可查询、可回滚、可观测的对象上。

它换来的成本同样真实：排障从一层变成两层，容器化驱动带来内核升级后的重建，滚动升级带来驱逐风险，新版注入方式让旧有的排障经验部分失效。没有哪种交付路径是免费的，镜像预装省掉时间但让出版本控制权，手工方式拿回控制权但失去可扩展性。可行做法是先确定哪些节点由谁负责版本，再决定这条链上哪些环节交给控制器，哪些环节锁死在镜像里。

---

## 参考资料

1. GPU Operator 的安装、Helm 参数、验证步骤与预装驱动场景：[Installing the NVIDIA GPU Operator](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/getting-started.html)
2. 组件故障与排障：validator 校验、驱动容器日志、插件健康检查与 Xid：[Troubleshooting the NVIDIA GPU Operator](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/troubleshooting.html)
3. 驱动升级控制器、状态机、驱逐策略与升级指标：[GPU Driver Upgrades](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-driver-upgrades.html)
4. 旧内核导致驱动容器无法解析内核版本的处理：[Considerations when Installing with Outdated Kernels](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/install-gpu-operator-outdated-kernels.html)
5. MIG 策略、MIG Manager 与节点标签：[GPU Operator with MIG](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-operator-mig.html)
6. vGPU 场景下的驱动容器与许可配置：[Using NVIDIA vGPU](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/install-gpu-operator-vgpu.html)
7. 次版本兼容的边界与限制：[Minor Version Compatibility](https://docs.nvidia.com/deploy/cuda-compatibility/latest/minor-version-compatibility.html)
8. 向前兼容包与跨大版本族的兼容矩阵：[Forward Compatibility](https://docs.nvidia.com/deploy/cuda-compatibility/latest/forward-compatibility.html)
9. NVIDIA Container Toolkit 的安装、分包与运行时配置：[Installing the NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
10. DCGM Exporter 端点、默认端口与 MIG 指标：[DCGM Exporter](https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html)
11. MIG 在直通虚机与 vGPU 下的使用方式：[NVIDIA Multi-Instance GPU User Guide: Virtualization](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/virtualization.html)
12. 验收用的集合通信测试与 `busbw` 口径：[NVIDIA/nccl-tests](https://github.com/NVIDIA/nccl-tests)

---

> [!note] 思考题
> 1. 如果节点上的驱动由系统镜像预装、而 Operator 只接管插件与 exporter，那么「驱动坏了」这件事应该由哪一方的监控先发现，责任边界怎么在组织上落定？
> 2. 容器化驱动把内核头文件变成了一项运行时依赖，这条依赖是否该由操作系统基线统一保证，还是由 GPU 平台自己在驱动容器里解决？
> 3. 在集群规模从几十台涨到几百台的过程中，`maxParallelUpgrades` 与训练任务的排队时长之间会形成什么关系，这个关系该由谁设定？
> 4. 同一个集群里存在两种操作系统时，把驱动拆成按节点池管理的 Driver CRD，与直接拆成两个集群，哪一个的长期运维成本更低？
> 5. 验收清单里第 12 项要求端到端通信达标，如果这一项在交付当天通过、一个月后衰减，衰减的责任属于网络、驱动还是调度？