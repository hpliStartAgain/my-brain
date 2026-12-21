---
title: "03 集群交付——裸金属、驱动栈与 GPU Operator"
date: 2026-12-16
tags: [Kubernetes, 云原生, GPU, 运维, 容器]
keywords: [GPU Operator, ClusterPolicy, 容器化驱动, NVIDIA Container Toolkit, nvidia-operator-validator, nvidia.ko, NCCL, DCGM Exporter, CDI]
aliases: [GPU集群交付, GPU Operator原理, 驱动与CUDA版本约束]
---

# 03 集群交付——裸金属、驱动栈与 GPU Operator

**摘要：**

一台全新的八卡 GPU 服务器插电上架后，`kubectl get nodes` 很快就会显示 `Ready`，但你提交的训练 Pod 依然可能卡在 `Pending` 里提示找不到 `nvidia.com/gpu`，或者直接报错 `no runtime for "nvidia" is configured`。原因在于从机柜通电到第一个 GPU Pod 跑通，中间串联着九道强耦合工序，分别掌握在服务器厂商、发行版维护者、CNCF 运行时社区、算法框架团队与平台运维团队五个不同组织手里：BIOS 与固件、操作系统、内核与头文件、GPU 驱动 `nvidia.ko`、CUDA 工具链、容器运行时、NVIDIA Container Toolkit、Device Plugin 以及把它们收敛为声明式终态的 GPU Operator。本文沿着「交付链条拆解 → 三组单向版本约束 → GPU Operator 与 ClusterPolicy → 容器化驱动升级代价与 validator 四段闸门 → 交付路径、底座形态与十二项验收清单」这条主线，带你理清向后兼容、次版本兼容与 `cuda-compat` 向前兼容三条规则，揭开 `nvidia-smi` 右上角 `CUDA Version` 的常见误读，拆解 `v25.10.0` 起默认开启的 CDI 规范注入与六项版本基线，讲透容器化驱动重启换件的五步停机窗口、`nvidia.com/gpu-driver-upgrade-state` 状态机与 `drain.enable` 误驱逐风险，并对比镜像预装、Operator 全自动与手工运维三条路径及裸金属、直通虚机、vGPU 三种底座形态的适用边界，最终给出一套从 `lsmod` 到 `all_reduce_perf` 且带归档要求与横向基线比对标准的十二项可复核验收闭环。

## 节点显示 Ready 却跑不了卡：一条由五个团队共同咬死的链条

今天我和你分享的主题是：GPU 算力集群的交付工程，以及怎么把从裸金属上架到 Kubernetes 可调度算力之间那条容易互相咬死的软件链条真正管起来。

在上一篇文章 [[云原生/AI算力集群工程/02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账|GPU 硬件与互联拓扑]] 中，我们已经把一台机器内部三级带宽的物理账和 `nvidia-smi topo -m` 的拓扑约束彻底算清了。

不过，再漂亮的物理连线，如果不能稳稳当当地变成 `kubectl get nodes` 下面可调度的 `nvidia.com/gpu: 8`，它就只是一排耗电发热的铁盒子。

在普通 CPU 集群里，交付其实是一件相当轻快的事：装好 Linux 操作系统、拉起 `containerd` 和 `kubelet`，节点一进 `Ready`，业务 Pod 就能无缝落上去运行。内核、驱动与容器运行时之间的耦合非常浅，绝大多数发行版组合随便拼一拼都能跑通。

可到了 GPU 集群现场，事情的画风一下子就变了。

我见过太多次这样的尴尬场景：新批次 32 台八卡机器刚刚完成上架验收，运维同学兴奋地在群里贴出截图说「节点全部 `Ready` 了」，结果算法团队一提交训练作业，一半 Pod 死死卡在 `Pending` 提示 `Insufficient nvidia.com/gpu`，另一半 Pod 好不容易调度上去，又秒退报出 `no runtime for "nvidia" is configured`。

之所以会这样，是因为 **`kubectl get nodes` 显示 `Ready` 只证明 `kubelet` 和 API Server 的心跳正常，它既不证明内核态的驱动模块装好了，也不保证容器里真能摸到那八张卡。**

把「机柜通电」到「容器拿到 `nvidia.com/gpu: 8`」这段黑盒拆开看，你会发现中间硬生生串联着九道环环相扣的工序：

1. 上架与 BIOS、固件设置（`Above 4G Decoding`、`SR-IOV`、`IOMMU` 与 GPU 微码）；
2. 操作系统安装（发行版与小版本号基线）；
3. 内核版本与精准匹配的内核头文件（`kernel-headers` 或 `kernel-devel`）；
4. NVIDIA GPU 驱动（内核态模块 `nvidia.ko` 与用户态动态库）；
5. CUDA 工具链以及跨大版本补位用的 `cuda-compat` 兼容包；
6. 容器运行时（`containerd` 或 `CRI-O`，参见 [[云原生/容器运行时与镜像原理/04 现代容器运行时链路——CRI、containerd、shim v2 与 runc 进程模型|现代容器运行时链路]]）；
7. NVIDIA Container Toolkit 与底层 `libnvidia-container` 组件；
8. NVIDIA Device Plugin（向 kubelet 上报 `nvidia.com/gpu` 资源并做健康检查）；
9. GPU Operator（把第 4 到第 8 环收敛成由控制器持续维护的声明式状态）。

顺手画一张责任归属图，你就会立刻看懂为什么 GPU 交付总是比 CPU 集群难上十倍。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    B1["1. BIOS / 固件<br/>（服务器厂商）"] --> B2["2. 操作系统<br/>（平台团队）"]
    B2 --> B3["3. 内核与头文件<br/>（发行版维护者）"]
    B3 --> B4["4. GPU 驱动 nvidia.ko<br/>（GPU 厂商）"]
    B4 --> B5["5. CUDA 工具链<br/>（框架 / 算法团队）"]
    B5 --> B6["6. containerd / CRI-O<br/>（CNCF / 平台团队）"]
    B6 --> B7["7. Container Toolkit<br/>（GPU 厂商 / 平台）"]
    B7 --> B8["8. Device Plugin<br/>（平台团队）"]
    B8 --> B9["9. GPU Operator<br/>（集成与控制面）"]

    B3 -.->|"内核 ABI 强绑定模块编译"| B4
    B4 -.->|"驱动上限单向约束运行时"| B5
    B7 -.->|"与 libnvidia-container 同源分包"| B6
    B9 -.->|"持续 reconcile 与校验"| B4

    classDef hw fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef os fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef gpu fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef op fill:#44475a,stroke:#ff79c6,stroke-width:2px,color:#f8f8f2

    class B1 hw
    class B2,B3,B6 os
    class B4,B5,B7,B8 gpu
    class B9 op
```

图 1 从服务器上架到 GPU Operator 接管的九道串行工序与责任归属

如上图所示，整条链条上真正只归 GPU 厂商管辖的，其实只有第 4、5、7、8 环里的软件部分；其余环节分别攥在服务器厂商、Linux 发行版维护者、CNCF 运行时社区、算法框架团队和平台运维团队手里。

拿最容易被人遗忘的第 1 环 BIOS 设置举一个真实反例。在一批新上架的八卡 80 GB 显存机型上，如果服务器厂商出厂 BIOS 默认关闭了 `Above 4G Decoding`（允许在 4 GB 以上物理地址空间映射大型 PCIe BAR），哪怕你后面操作系统、内核、驱动全装对了，开机时内核也无法为八块超大显存 BAR 分配地址窗口，结果就是 `lspci` 里要么少认两张卡、要么直接报错资源分配失败。同样地，如果打算做 PCIe 直通虚机或开启 GPUDirect RDMA，BIOS 里的 `SR-IOV`、`IOMMU`（Intel VT-d / AMD-Vi）以及 PCIe ACS 开关一旦配反，后半段软件栈怎么折腾都救不回来。

同一台服务器的软件基线同时由五个不同组织各写一段，任何一方悄无声息地独立升了一个小版本，都会把整条串联的平衡瞬间敲碎——交付之所以困难，根源往往不在某一项技术有多高深，而在多方变更耦合带来的失配爆炸。

更折磨人的是，链条串行还会制造出极具迷惑性的「错误回声」。

比如三个月前有人放开了 `unattended-upgrades` 自动升了一次内核，重启后 `nvidia.ko` 根本编译不出来；可是等到三个月后故障爆发时，内核日志说的是 `module verification failed`，驱动容器说的是 `Could not resolve Linux kernel version`，`containerd` 报错找不到 `nvidia` 运行时，`kubelet` 事件写的是 Pod 沙箱创建失败，而调度器只冷冰冰地扔出一句 `0/32 nodes are available: Insufficient nvidia.com/gpu`。

同一件事故在五个抽象层讲出五种完全不同的方言，而它们全都在替链头那个失效环节背黑锅。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["节点 Ready 但 GPU Pod 跑不起来"] --> A{"内核态 nvidia.ko<br/>是否已装载？"}
    A -->|"否"| A1["排查内核与头文件匹配度<br/>重编或重建驱动容器"]
    A -->|"是"| B{"宿主机 nvidia-smi<br/>能否正常枚举全部卡？"}
    B -->|"否"| B1["驱动与用户态库版本错位<br/>或物理卡/NVRM 故障"]
    B -->|"是"| C{"容器内部能否<br/>看到设备节点？"}
    C -->|"否"| C1["检查 Toolkit、CDI 规范<br/>或运行时处理器配置"]
    C -->|"是"| D{"allocatable GPU 计数<br/>是否等于物理卡数？"}
    D -->|"否（为 0 或缺卡）"| D1["检查 Device Plugin 状态<br/>与 XID 健康剔除日志"]
    D -->|"是"| E["交付链本身已通畅<br/>问题转向调度器/配额侧"]

    classDef q fill:#44475a,stroke:#f1fa8c,stroke-width:2px,color:#f8f8f2
    classDef fix fill:#44475a,stroke:#ff79c6,stroke-width:1px,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,stroke-width:2px,color:#f8f8f2

    class S,A,B,C,D q
    class A1,B1,C1,D1 fix
    class E ok
```

图 2 自下而上排查 GPU 节点就绪异常的判定顺序

从上图中不难看出，交付顺序和排障顺序正好相反：搭集群是自下而上逐层叠加，排障时也必须死守自下而上的核验顺序，先确认内核模块在不在、再确认用户态出不出卡、然后才轮到容器注入和调度器计数。

如果你倒过来一头扎进 `kubectl describe pod` 的调度事件里兜圈子，往往花掉整个下午也只能反复阅读最上层传递出来的回声。

## 三组单向咬合的版本约束：驱动、内核与容器运行时

理顺了排障顺序，接下来我们必须把藏在第 3 到第 7 环里面的三组硬约束彻底扒开——它们之所以被称为「版本地狱」，是因为绝大多数兼容关系并不是对称的，而是严丝合缝地朝一个方向单向咬合。

第一组约束是 GPU 驱动与 CUDA 工具链之间并非一句「驱动版本 ≥ CUDA 版本」就能概括，而是由三条不同规则叠加生效的。

第一条规则叫向后兼容（Backward Compatibility）：用旧版 CUDA 工具链编译出来的二进制程序，直接扔到新版驱动上跑几乎永远没问题，这也是整个 GPU 生态能够做滚动升级的底气。

第二条规则叫次版本兼容（Minor Version Compatibility），从 CUDA 11 开始默认生效。它允许同一个大版本族里的任意 CUDA 工具链应用，运行在「足够新」的驱动分支上——按 NVIDIA 官方兼容性文档口径，CUDA `12.x` 要求驱动分支不低于 `525`，CUDA `13.x` 要求驱动分支不低于 `580`。

不过这条便利背后带着三个容易踩雷的硬限制：第一，如果业务代码调用了只有新版驱动才提供的新特性 API，在旧驱动上会直接抛出 `cudaErrorCallRequiresNewerDriver`；第二，编译输出为 PTX 中间码的应用在旧驱动上可能出现运行时编译兼容故障；第三，编译时必须显式传入目标计算能力架构参数（如 `nvcc -arch=sm_xx`）。

第三条规则叫向前兼容（Forward Compatibility），从 CUDA 10.0 起引入，专门用来解决「跨大版本族让新 CUDA 应用跑在旧驱动上」的僵局。需要注意的是，这并不是驱动自带的魔法，而是靠额外安装一个名叫 `cuda-compat-<主版本>-<次版本>` 的独立兼容包来实现——例如 `cuda-compat-13-5` 安装后，新驱动用户态库会落在 `/usr/local/cuda-13.5/compat/` 目录下，你必须正确配置 `LD_LIBRARY_PATH` 或动态加载器路径让进程优先找到它，否则磁盘上白装了兼容包，程序启动时依然会傻乎乎地去加载旧驱动库。

而且向前兼容包的适用边界卡得很死：它只覆盖 NVIDIA 数据中心 GPU、部分 NGC Server Ready 的 RTX 型号以及 Jetson，只覆盖 CUDA 而不支持 OpenGL 或 Vulkan 互操作，跨分支到底能不能配对必须死查官方兼容矩阵，绝对不能凭感觉瞎凑。

为了把这三条兼容规则在实际容器镜像里落到可执行的验证动作，我们来看一个非常典型的现场场景：宿主机还停留在稳定的 `535` 驱动分支（对应 CUDA 12.x），但算法团队急着验证一个刚基于 CUDA `13.x` 编译的新版推理容器镜像。如果在镜像启动前既没升级宿主机驱动、又没挂载对应的 `cuda-compat` 库路径，容器内程序一调用新运行时就会立刻报错。正确的核验步骤应当是进入容器确认兼容包动态库是否真的存在并且被 `LD_LIBRARY_PATH` 优先拾取：

```bash
# 确认镜像或挂载卷内存在向前兼容动态库
$ ls -l /usr/local/cuda-13.5/compat/libcuda.so*

# 检查动态链接环境变量是否将 compat 目录置于系统库路径之前
$ echo "$LD_LIBRARY_PATH"

# 检查进程启动时实际加载的 libcuda.so 来自 compat 目录而非宿主机旧库
$ ldd /app/my_cuda_bin | grep libcuda
```

你可以重点盯住最后一行 `ldd` 的输出：只要 `libcuda.so.1` 依然解析到 `/usr/lib/x86_64-linux-gnu/libcuda.so.1`，就说明 `cuda-compat` 只是安静地躺在磁盘上睡大觉，根本没有拦截住动态链接器的加载顺序；只有它指向 `/usr/local/cuda-13.5/compat/` 下面且硬件型号在支持矩阵之内，向前兼容才算真正生效。

说到这里，我一定要顺手拆穿交付现场被问错频率最高的一个误读：你在终端里敲下 `nvidia-smi`，右上角那行醒目的 `CUDA Version: 12.x`（或者 `13.x`），它根本不是这台机器上安装的 CUDA Toolkit 版本，而是当前这份驱动最高能支持的 CUDA 运行时上限。

换句话说，`nvidia-smi` 只管报告驱动这头的上限，至于你容器镜像里打包的到底是 CUDA 11.8、12.4 还是 12.8，`nvidia-smi` 一无所知。把右上角这个数字当成「机器已装 CUDA 版本」去查依赖报错，第一步就已经南辕北辙了。

第二组约束是 Linux 内核与 `nvidia.ko` 内核模块之间的强绑定。

很多刚从纯软件开发转做 AI 基础设施的同学，会下意识地把 GPU 驱动当成一个普通的 `.so` 动态库包。其实驱动真正的命脉在内核态的 `nvidia.ko` 模块上——它必须严格针对节点当前运行的内核版本号和发行版内核 ABI 编译出来，再由内核校验并装载进内核空间。

一旦内核版本变了，原先编译出来的 `nvidia.ko` 就立刻失效：轻则装载失败，重则触发签名或符号校验错误。

这也正好解释了为什么后面的容器化驱动依然绕不开宿主机内核头文件这个依赖。GPU Operator 拉起的驱动容器，并不是把一个万能预编译模块直接往内核里一塞就完事，而是在目标节点上现场编译或校验安装，必须拿到与 `uname -r` 一模一样版本的 `kernel-headers` 或 `kernel-devel` 包。

倘若节点为了稳妥而停留在某个较老的内核小版本上，而系统的软件源仓库早已经滚到了新版内核，驱动容器就会在启动时直接报错 `Could not resolve Linux kernel version`；此时官方文档给出的标准解法，是把发行版的归档仓库（例如 CentOS 的 vault 源）做成 ConfigMap 挂进驱动容器，让它能够精准抓取与旧内核对应的头文件。

具体落到 Kubernetes 配置上，通常就是先在 `gpu-operator` 命名空间里创建一份包含归档源定义的 ConfigMap（键名为 `.repo` 文件），再在 `ClusterPolicy` 或 Helm 参数的 `driver.repoConfig.configMapName` 字段中引用它，示意片段如下：

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: custom-vault-repo
  namespace: gpu-operator
data:
  CentOS-Vault.repo: |
    [vault-base]
    name=CentOS Vault Base - Old Kernel
    baseurl=http://<内部归档镜像源>/centos/$releasever/os/$basearch/
    enabled=1
    gpgcheck=0
```

在生产内网或离线机房环境里，这套 `repoConfig` 机制几乎是救命稻草：只要把与目标节点精确匹配的 `kernel-headers` 和 `kernel-devel` 镜像到内部 HTTP 归档源并挂进驱动容器，就能在不冒险重启升级全机房内核的前提下，稳稳当当地把 `nvidia.ko` 编译出来。当然，千万记得在验证完成后锁定内核版本，避免下次 `yum update` 又把整个问题原样重演一遍。

第三组约束发生在容器侧：`nvidia-container-toolkit`、`libnvidia-container` 与容器运行时之间必须同源对齐。

很多人以为 Toolkit 只是一个孤零零的命令行工具包，其实按 NVIDIA 官方安装文档口径，在 Debian 系发行版上一套完整的安装需要同时齐装四个版本严格一致的组件包：`nvidia-container-toolkit`、`nvidia-container-toolkit-base`、`libnvidia-container-tools` 和 `libnvidia-container1`（在官方示例命令里，这四个包共用同一个版本环境变量）。

这是因为它们本来就是同源发布、内部调用协议紧耦合的一套组件：`nvidia-container-toolkit` 负责提供 `nvidia-ctk` 配置工具与运行时处理器入口，而真正干活、在容器启动刹那把 `/dev/nvidia*` 设备节点与宿主驱动动态库精准挂载进容器根文件系统的，是底层的 `libnvidia-container`。

往上一层，Toolkit 还要接住宿主机上的容器运行时：对于 `containerd`，执行 `nvidia-ctk runtime configure --runtime=containerd` 会在配置目录里生成 drop-in 文件并修改 `/etc/containerd/config.toml` 中的 `imports`，把名为 `nvidia` 的处理器注册进去（`CRI-O` 则走对应的 drop-in 目录）。

一旦这一步配置漏掉或者在重装 `containerd` 时被覆盖，kubelet 拉起 GPU Pod 就会当场报出 `no runtime for "nvidia" is configured`；而如果单独升级了 `toolkit` 却漏掉了 `libnvidia-container`，症状会变得非常诡异——容器表面上能启动，里面的 `nvidia-smi` 却报 NVML 初始化失败，或者压根看不到任何卡，真实 hook 报错往往被 kubelet 悄无声息地吞进 Pod 事件的角落里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph KRN["内核态强绑定层"]
        K["Linux 运行内核 uname -r"]
        H["kernel-headers / kernel-devel"]
        M["nvidia.ko 内核模块"]
    end
    subgraph USR["用户态驱动与运行时层"]
        D["GPU 驱动用户态库 / NVML"]
        C["CUDA 工具链 / 应用镜像"]
        CC["cuda-compat 兼容包"]
    end
    subgraph CTR["容器注入与编排层"]
        T["nvidia-container-toolkit"]
        L["libnvidia-container"]
        R["containerd / CRI-O"]
        P["NVIDIA Device Plugin"]
    end

    H -->|"版本精确匹配"| M
    K -->|"ABI 强绑定"| M
    M -->|"暴露 NVML 接口"| D
    D -->|"单向决定最高运行时上限"| C
    CC -.->|"跨大版本族补位<br/>需配 LD_LIBRARY_PATH"| C
    T -->|"同源发布 版本严格一致"| L
    T -->|"写入 nvidia handler 或 CDI 规范"| R
    D -->|"注入驱动库与设备节点"| L
    P -->|"通过 NVML 枚举与健康检测"| D

    classDef k fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef u fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef c fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class K,H,M k
    class D,C,CC u
    class T,L,R,P c
```

图 3 内核、驱动模块、CUDA 兼容包、Toolkit 与容器运行时的单向依赖图

如上图所示，这三组约束像齿轮一样从左到右、从内核到容器层层咬死。为了不在未来每次故障复盘时翻遍聊天记录猜「这台机器当初装的是哪版软件」，我强烈建议你在每台 GPU 节点交付完成时，把下面六条命令的输出原封不动存成节点的「版本基线」归档起来。

```bash
# 1. 运行内核版本与对应头文件包是否齐备
$ uname -r
$ dpkg -l | grep -E 'linux-headers|linux-image'

# 2. GPU 驱动精确版本号
$ nvidia-smi --query-gpu=driver_version --format=csv,noheader

# 3. Container Toolkit 与同源 libnvidia-container 分包版本
$ nvidia-ctk --version
$ dpkg -l | grep -E 'nvidia-container-toolkit|libnvidia-container'

# 4. 宿主机容器运行时版本
$ containerd --version
```

这六行输出恰好覆盖了前面三组约束的全部关键判据：第 1、2 行核验内核与头文件能不能编出模块，第 3 行判定驱动与 CUDA 之间的单向边界，第 4、5、6 行则彻底锁定容器设备注入路径是否自洽。交付单上光写一句「驱动已安装」毫无信息量，真正能在凌晨三点救命的，永远是这六行可比对的具体版本号。

## 为什么必须上 GPU Operator：从 ClusterPolicy 到组件依赖链

面对上面那九环工序与三组严酷的版本约束，工程团队自然会走到一个岔路口：我是自己写一套大而全的 Shell/Ansible 安装脚本逐台刷机省事，还是引入 NVIDIA GPU Operator 把它们全塞进 Kubernetes 控制面呢？

其实，理解 GPU Operator 存在的意义，你只需要回想我们在 [[云原生/Kubernetes核心原理与架构/09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制|控制器模型]] 与 [[云原生/Operator与控制面扩展/01 从使用者到扩展者——CRD 扩展机制与 controller-runtime 的 Manager、Cache、Client|CRD 与 Operator 扩展机制]] 里反复强调过的那条铁律：脚本只处理「一次性安装时的环境快照」，而 Operator 处理的是「持续变化下的期望终态」。

安装脚本的致命盲区在于，它的全部前提——当时内核是哪个版本、目标驱动用哪一版、运行时配置文件放在哪个路径、机器上有没有预装旧驱动——都藏在写脚本的人的脑子里，并没有声明成系统对象。

因此脚本往往只能圆满成功一次：新机器扩容进集群、节点内核升级或者发行版换版之后，老脚本就立刻退化成一份过期的说明书。

而 GPU Operator 把这些隐含假设全部显式写进了一份名叫 `ClusterPolicy` 的集群级自定义资源（CR）里，再用调和循环（Reconcile Loop）持续把现场状态往期望状态对齐：新节点加进集群并带上 GPU PCI 标签，DaemonSet 自动补齐整条组件栈；驱动或组件版本发生变更，控制器按状态机逐节点滚动推进、停顿与上报进度。

不过，你绝对不能把 GPU Operator 浪漫地理解成「更聪明的安装脚本」——**它用自动化换来了另一重真实成本，那就是排障面从「组件本身」一层变成了「Operand 与控制器」两层。**

在传统手工装机时代，驱动报错你只要查组件本身；上了 Operator 之后，第一层要查的是 Operand（如驱动容器、插件容器）本身为什么不健康，第二层要查的是 `gpu-operator` 控制器为什么压根没去创建或修复它——后者往往卡在节点标签、污点、RBAC 权限、Pod Security Admission（`privileged` 标签）或 `ClusterPolicy` 字段校验上。

如果不先分清这两层，排障结论就会退化成毫无营养的一句「Operator 好像抽风了」。

那么一次默认安装下去，`gpu-operator` 到底会在你的集群里拉起哪些协同工作负载呢？你可以直接看下面的结构图和组件分工表。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    CP["ClusterPolicy / cluster-policy<br/>（唯一集群级期望状态）"] --> OP["gpu-operator 控制器<br/>（Deployment）"]
    OP -->|"部署并持续调和"| NFD["node-feature-discovery<br/>（探测 PCI 0x10de 厂商标签）"]
    OP --> DS1["nvidia-driver<br/>（编译并装载 nvidia.ko）"]
    OP --> DS2["nvidia-container-toolkit<br/>（配置运行时 / 生成 CDI）"]
    OP --> DS3["nvidia-device-plugin<br/>（上报 nvidia.com/gpu）"]
    OP --> DS4["nvidia-dcgm-exporter<br/>（:9400/metrics 遥测）"]
    OP --> DS5["nvidia-mig-manager<br/>（按标签应用 MIG 几何）"]
    OP --> DS6["gpu-feature-discovery<br/>（型号 / MIG 特征标签）"]
    OP --> VAL["nvidia-operator-validator<br/>（四段 Init 体检闸门）"]

    NFD --> NODE["GPU Worker 节点"]
    VAL -->|"校验通过后打 deploy 标签"| OP
    DS3 -->|"allocatable 资源计数"| NODE

    classDef cr fill:#44475a,stroke:#f1fa8c,stroke-width:2px,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#ff79c6,stroke-width:2px,color:#f8f8f2
    classDef ds fill:#44475a,stroke:#8be9fd,stroke-width:1px,color:#f8f8f2
    classDef node fill:#44475a,stroke:#50fa7b,stroke-width:1px,color:#f8f8f2

    class CP cr
    class OP ctrl
    class NFD,DS1,DS2,DS3,DS4,DS5,DS6,VAL ds
    class NODE node
```

图 4 GPU Operator 通过 ClusterPolicy 调和各节点 DaemonSet 的控制面架构

如上图所示，`gpu-operator` 并不是把所有功能打包进一个臃肿的巨无霸容器，而是拆成了一个控制面 Deployment 加上一组各司其职的节点级工作负载。

| 组件名 | 部署形态 | 核心职责 | 典型失败表征 | 强依赖上游 |
| :--- | :--- | :--- | :--- | :--- |
| `gpu-operator` | Deployment | 调和 `ClusterPolicy`，维护全部 Operand 生命周期 | 组件压根不创建、CR 非 `ready` | 无 |
| `node-feature-discovery` | Deployment + DaemonSet | 探测硬件特征并打 `pci-10de.present` 等标准标签 | 新节点不被识别为 GPU worker | 无 |
| `nvidia-driver` | DaemonSet | 在容器内安装驱动、编译并装载 `nvidia.ko` | 模块缺失，其余组件全部停在 `Init` | 内核头文件 |
| `nvidia-container-toolkit` | DaemonSet | 写入运行时处理器配置、生成 CDI 设备规范 | 容器无卡、报缺 `nvidia` 运行时 | 驱动 |
| `nvidia-device-plugin` | DaemonSet | 向上报 `nvidia.com/gpu` 资源并做设备健康检查 | 节点可用卡数为 `0` 或少卡 | 驱动、Toolkit |
| `nvidia-dcgm-exporter` | DaemonSet | 在 `:9400/metrics` 暴露 GPU 遥测指标 | 监控指标为空、可观测断链 | 驱动 |
| `nvidia-mig-manager` | DaemonSet | 根据节点标签自动下发 MIG 实例几何切分 | MIG 配置状态长期卡在 `pending` | 驱动、MIG 机型 |
| `gpu-feature-discovery` | DaemonSet | 给节点打产品型号、MIG 能力与共享策略标签 | 调度器无法按机型筛选节点 | Device Plugin |
| `nvidia-operator-validator` | DaemonSet | 运行四段顺序 Init 校验充当节点准入闸门 | 节点长期没有 `nvidia.com/gpu` 资源 | 驱动、Toolkit、插件 |

读懂这张表的钥匙就在最右边一列：整条组件栈是一条单向直线依赖。驱动没起来，Toolkit 一定在等；Toolkit 没到位，Device Plugin 拿不到设备；插件没就绪，validator 里的 `plugin-validation` 必定卡住。所以在线上看到一堆 DaemonSet 全停在 `Init:0/1` 时，第一反应绝不是给它们调大内存限制或者疯狂重启，而是沿着最右列一路向上游溯源。

顺便解开两个在 GPU Operator 群里天天被提问的困惑。

第一个困惑是「为什么我的节点已经 `Ready`、宿主机 `nvidia-smi` 也正常出卡了，可集群里压根看不到 `nvidia-device-plugin` 的 Pod？」。

原因在于 GPU Operator 的节点准入完全靠标签驱动，不靠猜：先由 Node Feature Discovery 探测到 NVIDIA 的 PCI 厂商号 `0x10de` 并打上 `feature.node.kubernetes.io/pci-10de.present=true`；再由控制器为每个 Operand 打上 `nvidia.com/gpu.deploy.<组件名>` 选择器标签——包括等到 validator 通过校验后才进一步放行下游组件。在灰度上线和维护窗口里，你也可以主动给节点打上 `nvidia.com/gpu.deploy.operands=false`（跳过该机全部组件）或 `nvidia.com/gpu.deploy.driver=false`（仅跳过驱动），代价是一旦忘记摘掉标签，排障时很容易以为这台机器「坏得莫名其妙」。

第二个困惑是「为什么执行 `kubectl get ds -n gpu-operator` 发现所有 DaemonSet 的期望数（DESIRED）全都是 `0`？」。

官方排障文档明确记录了最常见的原因：目标 GPU 节点身上带着 `NoSchedule` 污点，而对应的 DaemonSet 没有配置匹配的容忍（Toleration）。此外，如果集群启用了 Pod Security Admission（PSA），却忘了给 `gpu-operator` 命名空间打上 `privileged` 特权级别标签，或者 RBAC 收得太紧导致控制器连创建 DaemonSet 的权限都没有，表面症状同样是「什么也没拉起来，连报错都看不见」。

在展开 `ClusterPolicy` YAML 之前，还有一个近两年影响极深的技术转向必须交代清楚，那就是 CDI（Container Device Interface）的全面接棒。

过去，容器拿到 GPU 靠的是让 Toolkit 往 `containerd` 或 `CRI-O` 里注册一个叫作 `nvidia` 的运行时处理器（再配合 `RuntimeClass` 挂载设备与动态库）；而现在，社区正全面转向标准化的 CDI——直接把每张 GPU 及其依赖库声明成一份标准的 JSON 或 YAML 规范文件，由容器运行时原生读取注入。

按当前 GPU Operator 文档的 Helm 参数口径，自 `v25.10.0` 起 `cdi.enabled` 已默认设为 `true`，Operator 不再把 `nvidia` 运行时设为默认处理器，而是改用运行时的原生 CDI 支持（曾经的 `cdi.default` 字段也自 `v25.10.0` 起被忽略弃用；具体版本行为请以你部署版本的官方文档为准）。

你可以亲自在启用了 CDI 的节点上跑下面两条命令，亲眼看看现代 GPU 注入路径与过去到底有什么本质区别：

```bash
# 查看节点上由 nvidia-ctk 生成的 CDI 设备规范文件摘要
$ ls -l /etc/cdi/ /var/run/cdi/
$ nvidia-ctk cdi list
nvidia.com/gpu=0
nvidia.com/gpu=1
nvidia.com/gpu=all

# 若仍使用旧版 runtime handler 路径，则检查 containerd 配置中是否存在 nvidia 段
$ grep -n -A 5 'runtimes.nvidia' /etc/containerd/config.toml /etc/containerd/conf.d/*.toml 2>/dev/null
```

你可以重点比对这两套注入机制在 `containerd` 上的行为差异：旧路径高度依赖 `config.toml` 里手动拼进去的 `runtimes.nvidia` 二进制处理器钩子，一旦别的运维脚本重装 `containerd` 或者覆盖了 `config.toml`，整台机器立刻报 `no runtime for "nvidia" is configured`；而在 CDI 路径下，所有设备节点路径（`/dev/nvidia0`、`/dev/nvidiactl`、`/dev/nvidia-uvm`）、宿主机挂载的 `.so` 库列表与环境变量，全都白纸黑字地写进一份遵循统一 Schema 的 `/var/run/cdi/nvidia.yaml`（或 `/etc/cdi/nvidia.yaml`）规范里，由 `containerd` 开启 `enable_cdi = true` 后原生解析注入，彻底消除了非标运行时钩子的耦合隐患。

当然，这也给老运维提了个醒：如果集群正处在从旧版 GPU Operator 向 `v25.10.0+` 跨版本升级的过渡期，排查容器内看不到卡时，第一件事就是先确定当前节点走的是 CDI 规范还是旧版 `nvidia` 运行时处理器，否则拿老经验去翻 `config.toml` 里的 `default_runtime_name` 只会越查越糊涂。

接下来，我们直接打开一份能覆盖大多数自建集群场景的 `ClusterPolicy` 实例 YAML，逐个看懂核心开关往两个方向拨各自要付出什么代价。

```yaml
apiVersion: nvidia.com/v1
kind: ClusterPolicy
metadata:
  name: cluster-policy
spec:
  driver:
    enabled: true                 # 节点已有预装驱动时必须改为 false
    version: ""                   # 留空则使用 Operator 默认驱动版本
    kernelModuleType: auto        # auto / proprietary / open
    usePrecompiled: false         # true 时 version 需填写分支号（如 525）
    upgradePolicy:
      autoUpgrade: true
      maxParallelUpgrades: 1
      maxUnavailable: 25%
      gpuPodDeletion:
        force: false
        timeoutSeconds: 300
      drain:
        enable: false             # 默认关闭；开启后会驱逐节点上全部 Pod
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

核验这份配置有没有成功收敛，只需要敲一行 `kubectl get clusterpolicy`，看到状态变成 `ready` 才算控制器认为整条链对齐了。上面这份 YAML 里有几个直接决定交付节奏与安全半径的关键旋钮，值得逐个把权衡摆在桌面上：

- `driver.kernelModuleType` 可以在 `auto`、`proprietary` 和 `open` 之间切换：选 `open` 更容易跟进新内核与新一代架构特性，但老卡型不支持；选 `proprietary` 覆盖面更广，但适配新内核往往慢半拍。
- `driver.usePrecompiled` 打开后能直接拉取预编译模块容器，省掉每台机器现场编译的时间，代价是仅覆盖官方文档列出的发行版矩阵，且 `driver.version` 必须改填驱动分支号（如 `525`）而不是完整小版本号；关掉它最通用，代价是每台机器冷启动都要自己编一次模块。
- `upgradePolicy.maxParallelUpgrades` 和 `maxUnavailable` 共同约束滚动升级的速度与爆炸半径：调大能压短升级窗口，但同时停机的算力池面跟着扩大；调小更稳当，但千卡集群的升级总时长会线性拉长，甚至当两个参数互相卡死时直接导致升级队列长期停滞。
- `upgradePolicy.gpuPodDeletion`（含 `force` 与 `timeoutSeconds`）和 `drain.enable` 决定怎么处理「正在占用 GPU 的业务负载」：放宽超时等待并关闭强杀对长跑训练任务最友好，代价是一旦有僵尸测试容器赖着不退就会把整个升级窗口拖死；打开 `force: true` 或 `drain.enable: true` 能强力清场推进升级，代价是随时可能无差别打断正在跑关键实验甚至非 GPU 服务的节点负载。
- `mig.strategy`（在开启 MIG 的集群里）提供 `single` 和 `mixed` 两档：`single` 要求每张卡切成完全一致的几何形状，清单极简；`mixed` 允许混配多种规格，代价是节点上报的资源名迅速碎片化。

再单独讲一下极其容易被误读的 `driver.enabled` 分支。当节点镜像里已经预装了驱动（如云厂商 GPU 镜像或 DGX Base OS），正确的做法是把 `driver.enabled` 明确设为 `false`；不过就算你忘了关，GPU Operator 也没有傻到直接覆写覆盖——它的 init container 会先探测宿主机预装驱动，给节点打上跳过标记后自行退出，不再调度驱动 Pod，并继续放行 Toolkit 与后续组件。在线上看到驱动 Pod「启动一半自己退出了」，先别当 Bug 追，看清楚是不是走到了预装检测分支。

在真实的混合部署场景里，你还会碰到两种常见组合：第一种是「驱动容器化、但 Toolkit 预装」，因为容器化驱动把安装目录放在 `/run/nvidia/driver` 而非系统根目录，此时你必须把 `/etc/nvidia-container-runtime/config.toml` 里被注释掉的 `root` 项指向 `/run/nvidia/driver`，同时设置 `toolkit.enabled=false`；第二种是「驱动和 Toolkit 全预装」（典型的 DGX Base OS），此时同时把 `driver.enabled=false` 和 `toolkit.enabled=false`，并提前确认运行时默认入口已经是 `nvidia`（或相应 CDI 配置就绪）。

> [!note] 备注：驱动升级时千万别忽视 `k8s-driver-manager` 这个隐藏角色
> 很多人去翻驱动 Pod 的日志时，只知道看主容器 `nvidia-driver-ctr`，其实真正负责在安装或升级前干脏活的，是排在前面的 init container `k8s-driver-manager`。正是它在升级窗口里按顺序停掉 GPU 客户端进程、卸载宿主内核里旧的 `nvidia.ko` / `nvidia_uvm` 模块（哪怕只剩一个挂着 `/dev/nvidia*` 文件句柄的孤儿进程都会让卸载直接卡住），然后才把舞台交给主容器去编译和装载新版本模块。因此，只要看到驱动 Pod 长期停在 `Init` 状态不动，先查 `k8s-driver-manager` 往往一秒就能抓到那个不肯放开设备句柄的钉子户进程。

需要牢牢划清一条边界：用 `ClusterPolicy` 统一管理容器化驱动时，所有 GPU Worker 节点必须是同一种操作系统版本。如果你的机房历史包袱重、同一座集群里混跑着多个 OS 版本或差异巨大的内核，硬套单份 `ClusterPolicy` 是走不通的，必须切到按节点池划分的 `NVIDIA Driver` CRD 模型。

这里顺便帮你在脑海里算清一个常见架构选择题：既然同一座集群里混跑了 Ubuntu 22.04 和 Rocky Linux 9 两种 OS 的 GPU 节点，我是该用按节点池拆分的 `NVIDIA Driver` CRD 把它们养在同一座 Kubernetes 集群里，还是干脆直接拆成两套物理独立的集群呢？其实判据很简单：如果两批机器共用同一套训练调度队列、共享存储和统一的租户配额，拆成两座集群会制造新的资源孤岛和调度碎片，用 `NVIDIA Driver` CRD 在控制面按 `nodeSelector` 隔离驱动镜像更加划算；相反，如果这两批节点本来就分属完全不同的业务域（比如一套跑保密推理、一套跑千卡预训练），且网络隔离与变更窗口要求迥异，直接拆集群反而能大幅压缩控制面爆炸半径。

## 容器化驱动的真实代价：升级状态机与 validator 四段闸门

聊到这里，很多团队都会觉得容器化驱动简直完美无缺，但我们必须冷静下来算清它背后的真实代价——容器化驱动绝对不是「把应用塞进 Docker 镜像，随手重启就能热更新」。

官方文档对驱动升级的描述非常克制却直击要害：驱动容器真正持有的不是普通进程状态，而是已经装载进 Linux 内核空间的内核模块；**任何驱动 Pod 的重启，本质上都是一次带停机窗口的「内核模块换件作业」。**

一次完整的驱动容器滚动升级，底层必须老老实实地走完五个串行动作：先禁用所有正在访问驱动的客户端进程，再把旧版本 `nvidia.ko` 从内核卸载掉，随后拉起新版本驱动 Pod，在节点上安装并装载新模块，最后恢复客户端放行。这意味着哪怕只是重启一次驱动 Pod，这台机器上的加速卡也会短暂从操作系统视野里蒸发掉，并且容器化丝毫没有消灭内核头文件依赖，它只是把编译环境从宿主机搬进了驱动容器里，还顺带把体积极大的驱动镜像拉取时间也记进了每台节点的冷启动成本里。

在实际环境里，不同交付阶段的时间预算大致遵循下面这组量级（按公开资料与常见机房环境估算，实际数值受镜像仓库距离、带宽和机型影响，不作为基准测试承诺）：冷启动拉取体积极大的驱动镜像通常需要数分钟（内部就近搭建缓存仓库可压进一分钟以内）；节点本地现场编译内核模块大约在分钟级；Toolkit 配置与运行时重载在秒级到分钟级（使用 CDI 时通常无需反复重启 `containerd`）；`validator` 四段校验含一次真实 CUDA 跑测，大约也需要分钟级。把它们串起来算，**一台全新节点从开机加入集群到真正上报 `nvidia.com/gpu`，端到端冷启动往往需要数分钟到十余分钟**，而整座千卡集群的滚动升级窗口则会随 `maxParallelUpgrades` 与节点总数近似线性叠加。

更细节的一处坑是：按当前版本 Helm 参数默认值，驱动容器的健康检查带有 `60 秒` 初始延迟（通过定期执行 `nvidia-smi` 并设超时上限来判定），在首次拉镜像并编译模块的节点上等待时间只会更长——看到驱动 Pod 半天没进 `Ready`、下游全挂在 `Init`，千万别急着 `kubectl delete pod` 强杀重启，先去翻日志和 `dmesg` 确认它是不是正在安安静静地编模块。

当你真的需要全集群升级驱动版本时，修改动作本身只有一行命令：

```bash
$ kubectl patch clusterpolicies.nvidia.com/cluster-policy \
  --type='json' \
  -p='[{"op": "replace", "path": "/spec/driver/version", "value": "<目标版本>"}]'
```

需要注意的是，较早版本的文档曾用取值固定的旧策略字段承载驱逐逻辑，而当前版本已经切换为对象式的 `upgradePolicy`，跨版本抄配置前务必用 `kubectl explain clusterpolicy.spec.driver.upgradePolicy` 核对现场 CRD 结构。

这行 patch 一旦落盘，真正精密的戏码才刚刚开场：GPU Operator 内置的升级控制器会接管整批节点，逐台通过节点标签 `nvidia.com/gpu-driver-upgrade-state` 推进下面这条完整状态机。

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

    [*] --> UR: "检测到驱动 Pod 版本落后"
    UR --> CR: "准备隔离调度"
    CR --> WJ: "等待指定任务收敛"
    WJ --> PD: "清理占用 GPU 的 Pod"
    PD --> DR: "仍有残留且已开 drain"
    PD --> PR: "GPU Pod 清理完成"
    DR --> PR: "完成节点全量驱逐"
    PR --> VR: "重建驱动容器并重载模块"
    VR --> UC: "validator 校验通过"
    UC --> DN: "恢复节点可调度"
    VR --> FL: "校验失败"
    DR --> FL: "驱逐超时"
    DN --> [*]
    FL --> [*]
```

图 5 GPU Operator 节点级驱动升级标签 `gpu-driver-upgrade-state` 的完整状态机

从上图中不难看出，每次排查「升级卡住了」或「训练任务突然全军覆没」，你只需要盯死 `upgradePolicy` 的两个默认行为边界。

第一，`drain.enable` 默认是 `false`：控制器的常规手段是先按 `gpuPodDeletion` 清理真正占着 GPU 的 Pod，只有在删除失败且你显式开启 `drain.enable: true` 后才会进入 `drain-required`。第二，`drain` 一旦打开，执行的可是 `kubectl drain` 的全量驱逐语义——节点上连跟 GPU 毫无关系的监控采集器、日志 Agent 甚至业务 CPU 服务都会被无差别清场，所以官方文档明确建议仅将其作为兜底，并务必搭配 `podSelector` 缩小影响面；需要临时延后升级的 VIP 训练节点，则提前打上 `nvidia.com/gpu-driver-upgrade.skip=true` 跳过标记。

我们可以把日常滚动升级驱动时用来实时盯盘的三条观察命令攒在一起，方便你在真实变更窗口里随时掌握全局进度：

```bash
# 1. 按节点维度查看每台机器卡在升级状态机的哪一个标签阶段
$ kubectl get nodes -L nvidia.com/gpu-driver-upgrade-state

# 2. 筛选出与 GPU 驱动升级控制器相关的状态迁移事件
$ kubectl get events -n gpu-operator --field-selector reason=GPUDriverUpgrade --sort-by='.lastTimestamp'

# 3. 查询 gpu-operator 暴露的集群级升级进度 Prometheus 指标
$ curl -s http://<gpu-operator-metrics-svc>:8080/metrics | grep gpu_operator_nodes_upgrades_
```

上面这三条命令正好构成「单点标签、事件轨迹、全局计数」三维监控面。一旦某台节点在 `pod-deletion-required` 或 `validation-required` 停留超过预期窗口，你一眼就能从 `gpu_operator_nodes_upgrades_in_progress` 和 `gpu_operator_nodes_upgrades_failed` 看出是不是触发了熔断停滞，而不必靠猜去盲目扩大并发度。

此外，为了让你在「容器化驱动 vs 预装驱动」的长期架构拍板上少走弯路，把两条路的核心取舍并排念一遍也很有帮助：容器化驱动赢在版本控制权集中在 `ClusterPolicy`、内核升级后控制器会自动重编译恢复，输在每台节点多付拉镜像和编译耗时、排障变成两层且受制于单 `ClusterPolicy` 同 OS 要求；预装驱动赢在镜像发布即就绪、天然兼容异构 OS 且排障面只有系统包这一层，输在版本分散在各套镜像与 Ansible 里、升级驱动同样需要结合节点重启并自行解决 DKMS 一致性。简单讲，自建同构裸金属主力池倾向容器化驱动，云上弹性节点、DGX Base OS 与强合规镜像场景更适合预装驱动。

讲完升级，我们再来看看整条交付链上最容易被新手忽略、却偏偏握着生杀大权的一个组件：`nvidia-operator-validator`。

它本身不提供任何算力服务，而是一个带了四个顺序 `initContainers` 的体检 DaemonSet：`driver-validation`、`toolkit-validation`、`cuda-validation` 与 `plugin-validation`。平时你在 `kubectl get pods -n gpu-operator` 里看到的 `Init:0/4`，就是在等第一段驱动体检通过。

关键在于，这份体检报告绝不是走过场的形式主义，它是控制器决定要不要把这台机器上的 GPU 资源正式放行给调度器的准入闸门。

只有当四段验证全部绿灯，上游标签才会被打齐，节点上才能稳稳冒出 `nvidia.com/gpu`。顺带提醒一句，在开启 MIG 的机器上，MIG Manager 每次下发新的切分几何之后，都会主动删掉旧的 validator Pod 让四段体检重新跑一遍，期间该节点短暂失去 GPU 资源属于正常收敛流程，别误当成新故障去慌张排查。

一旦 validator 长期卡在 `Init:0/4` 或崩溃退出，直接按下面这组自上而下、再钻进内核的命令顺序取证：

```bash
# 1. 先定位卡在哪一个组件与哪一段 Init 校验
$ kubectl get pods -n gpu-operator -o wide
$ kubectl describe pod -n gpu-operator -l app=nvidia-operator-validator
$ kubectl logs -n gpu-operator <validator-pod> -c driver-validation

# 2. 若驱动启动或升级前卸载异常，同时看 k8s-driver-manager 与主容器 dmesg
$ kubectl logs -n gpu-operator <driver-pod> -c k8s-driver-manager
$ kubectl exec -n gpu-operator <driver-pod> -c nvidia-driver-ctr -- dmesg

# 3. 宿主机内核日志精准过滤驱动前缀 NVRM 与错误分类码 Xid
$ sudo dmesg | grep -i NVRM
$ sudo dmesg | grep -i Xid
```

走完这三步，线上九成以上的交付疑难杂症都会落进下面五个高频终点之一：

- 全部组件卡在 `Init` 且 validator 停在 `Init:0/4`：驱动压根没起来，直奔驱动日志与 `dmesg`，优先排查内核头文件匹配和模块签名。
- 驱动容器报错 `Could not resolve Linux kernel version`：节点停在旧内核而仓库已滚动，安装精准匹配的头文件或通过 ConfigMap 挂载归档仓库源。
- validator 崩溃并提示系统尚未初始化：在 DGX/HGX 这类 NVSwitch 机型上，前面几段校验看似全过却漏了建立内存 Fabric 的 `fabric manager` 服务，去查驱动容器的探测逻辑与 `fabric manager` 日志，而不是死磕 `ClusterPolicy` 字段。
- 驱动正常出卡但容器里没有设备节点：注入通道断裂——若开启了 CDI 则核对 JSON 规范与运行时原生支持，若回退旧路径则检查 Toolkit 日志和 `nvidia` 处理器配置，两条路排查点截然不同，切忌混查。
- `allocatable` 计数为 `0` 或少于物理卡数：检查 Device Plugin 日志里的 XID 健康剔除记录（例如 `Xid 79` 类掉卡报错直接转入硬件排查，详见 [[云原生/AI算力集群工程/08 xPU 可观测——DCGM、XID 与慢节点检测|xPU 可观测]]）。

> [!warning] 注意：交付验收绝不能忽略「节点与节点之间」的横向基线漂移
> 哪怕单台八卡服务器顺顺利利通过了从 `lsmod` 到 `all_reduce_perf` 的全部十二项检查，如果你把整个机柜的 32 台新机器当成 32 份孤立的报告各自打勾归档，依然有可能放过最难排查的「出厂亚健康机」。比如某一台节点因为光模块衰减或 PCIe 插槽轻微接触不良，`busbw` 只有同批次其他 31 台机器的 85%——在单点阈值里它也许勉强合格，只有把整批数据排成分布直方图才能一眼挑出这颗定时炸弹。

另外顺便把「一次交付的真实时间成本」摊在桌面上给项目排期留出缓冲：在没有做本地镜像缓存的千卡自建机房里，如果所有节点同时拉取数 GB 体积的驱动镜像、同时各自在本地跑一遍内核模块编译，再叠加 `validator` 的四段体检，不仅网络带宽会被瞬间打满，整批机器冷启动拉平往往需要拉长到数十分钟乃至数小时。因此，**提前在机房内网搭好镜像缓存与归档源、并在验收后分批放行节点标签，是中大规模集群压低交付耗时的唯一硬招。**

最后把三种常见基础设施形态的「交付与调度适配边界」再浓缩一下，方便你在立项评审会上快速对齐预期：如果是自建百卡到千卡以上稳态训练集群，优先上裸金属加容器化驱动（配合本地缓存与锁定内核），换取完整 NVLink/NVSwitch 拓扑与零虚拟化损耗；如果是需要借用现有 OpenStack 或虚拟化资源池做弹性隔离的中小团队，走整卡直通虚机并严控宿主机与虚机双侧 NUMA/BIOS 对齐（虚机内跑 MIG 与裸金属流程一致）；如果是面向教学、开发调试或轻量推理的高密度切分场景，才考虑 vGPU 并提前把 NVIDIA License System 高可用与许可 Secret 挂载纳入验收项。

## 三条交付路径、基础设施形态与十二项验收清单

把视角从单个控制器拉远到整个数据中心，同一批服务器上线交付，本质上无非落进三条路径：镜像预装、Operator 全自动与手工/Ansible。三者真正的差别不在脚本写得漂不漂亮，而在版本控制权到底攥在谁的手里。

镜像预装（云厂商 GPU 镜像、DGX Base OS 或内部黄金 IDC 镜像）把驱动、CUDA、运行时提前焊进镜像，节点扩容启动即带卡，交付时间最短，漂移也由镜像保证一致；代价是版本控制权让渡给了镜像提供方，Operator 必须设 `driver.enabled=false` 避免打架，一旦内核升级通常需要重新打镜像或补装驱动。

Operator 全自动把驱动到插件收归 `ClusterPolicy` 声明管理（搭配 GitOps 流程维护基线尤为顺手，详见 [[云原生/平台工程与IaC/04 GitOps 与应用交付——Helm、Kustomize、ArgoCD 与漂移检测|GitOps 与应用交付]]），版本控制权完全落在平台团队手里且持续消除漂移；代价是每节点多出几分钟拉镜像与编译耗时、排障面变成两层，且单份 `ClusterPolicy` 强要求 GPU Worker 操作系统一致。

手工或 Ansible 批量推包胜在每条命令完全透明、天然兼容异构操作系统与老旧特殊机型；代价是没有持续调和能力，节点数跨过几百台之后，收敛耗时和隐性配置漂移很快就会让运维崩溃。真实大型集群里最务实的做法通常是按池分层：主力同构训练池走 Operator 全自动，弹性扩缩节点走镜像预装并关闭驱动托管，极少数异构试验机型留给 Ansible 单独维护——只要守住「版本归谁管，谁就背这条链的观测和故障责任」，就不会出现两不管的孤儿机器。

除了软件交付路径，底座基础设施形态（裸金属、PCIe 直通虚机、vGPU 与云上 GPU）同样深刻决定着「从物理卡到容器之间还夹着几层软件、还能不能拿到完整拓扑与 MIG 切分」。

裸金属走的是最短直连路径，PCIe、NVLink 和 NVSwitch 完整可用，在 Ampere 及以上架构（计算能力 `≥ 8.0`，如 A100、H100、H200、B200）上还能原生开启 MIG，单张卡最多切成 `7` 个强隔离实例；代价是弹性弱、不可超分。

PCIe 直通虚机把整张卡穿透给单个虚机，拓扑与 MIG 能力在受支持的管理程序下基本完整保留（官方 MIG 文档明确确认直通状态下工作流与裸金属一致），代价是多出 IOMMU 与中断虚拟化开销、无法超分、热迁移基本受限，且宿主机与虚机两侧的 BIOS/NUMA 对齐变成了双倍工序。

vGPU 则面向高密度推理与桌面等场景，把一张卡切给多台虚机并允许超分与强弹性调度，代价是单实例看不到卡间物理拓扑、不适合大规模同步训练，而且**必须依赖 NVIDIA License System 许可服务**——许可证、vGPU 驱动版本与卡型三者必须严格对齐，接入 Kubernetes 时还得把许可配置与客户端令牌打包成 Secret 交给 Operator。如果某些场景既想跑虚机又需要硬件强隔离，还可以进一步叠加宿主机侧 MIG 划分后再透出 vGPU（这属于 AI Enterprise 覆盖的高级形态，交付链也随之拉长到宿主、管理程序、许可服务器与客户机四层）。

更进一步，当你面对「裸金属 vs 直通虚机 vs vGPU」这三选一命题时，只需要抓紧一条核心判据：**问清楚业务究竟需要「整卡加完整卡间互联」，还是「按比例切开的独立算力片」。**

大模型预训练、高频跨卡跨机 NCCL 集合通信、重度依赖 NVLink 带宽的张量并行作业，几乎只有裸金属和整卡直通虚机能承接，一旦掉进 vGPU，单实例隔离掉的拓扑和虚拟化链路开销会直接吞掉扩展效率；反之，小模型微调、批量离线推理与交互式开发调试对卡间通信不敏感，采用 vGPU 甚至容器侧共享方案换取更高的卡密度和弹性调度能力，整体账面成本才会最划算。

（关于裸金属之外在多租户安全域里的容器隔离选择，比如要不要进一步切进 Kata MicroVM 沙箱，你可以延伸查阅 [[云原生/容器运行时与镜像原理/06 容器安全边界与沙箱容器——Capabilities、Seccomp 与 Kata、gVisor 架构对比|容器安全边界]]。）

至于云上 GPU，它相当于把上述底层选择权部分收归云厂商手里：通常需设 `driver.enabled=false` 只让 Operator 接管后续层，而真正决定大规模训练能不能跑出预期扩展效率的，其实只有四件事——实例背后的真实互联能力（PCIe 代数与有无 NVLink）、跨节点放置组与拓扑连续保证、镜像预装的驱动与 CUDA 上限，以及是否放行 RDMA 与 GPUDirect 数据面组件。

当一台新 GPU 节点走完所有工序并宣称「交付完成」时，你绝不能只看一眼 `kubectl get pods -n gpu-operator` 全是 `Running` 就签字放行。

历史上吃过太多闷亏：有因为节点开启自动更新导致内核重启后整批卡静默消失的；有开启 `drain.enable` 没配 `podSelector` 一次 patch 顺手把整机非 GPU 服务和监控全清场的；也有所有 Pod 都 `Running`，但 validator 没打完标签或者某张卡被插件剔除后节点实际只报了 `7` 张卡的。

**只有带着精确命令、期望输出与失败归因，按内核态到集合通信从下往上逐项验完，交付才算真正落袋为安。**

下面这份十二项交付验收清单可以直接抄进你的上线 SOP 里使用；任意一项不通过，立刻停下来回溯对应环节，无需继续往后空跑。

| 序 | 检查项 | 验收命令 | 期望输出 | 不通过说明什么 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 内核模块已装载 | `lsmod \| grep -E '^nvidia'` | 出现 `nvidia`、`nvidia_uvm` 等模块 | 驱动未装或未装载，回到版本约束排查 |
| 2 | 内核日志无报错 | `sudo dmesg \| grep -i nvrm` | 仅有正常初始化信息，无 error 与 Xid | 模块编译、签名或装载存在异常 |
| 3 | 物理卡完整枚举 | `nvidia-smi -L` | 逐行列出全部卡及 UUID | 上架、PCIe 插槽、BIOS 或卡硬件故障 |
| 4 | 驱动与 CUDA 边界 | `nvidia-smi` | 驱动版本符合基线，`CUDA Version` 不低于目标上限 | 驱动与框架镜像版本错配 |
| 5 | 节点内拓扑完整 | `nvidia-smi topo -m` | 同域为 `NV#`，同交换机为 `PIX`/`PXB`，跨 Socket 为 `SYS` | 插槽错位、PCIe 降速或降宽 |
| 6 | NVLink 链路健康 | `nvidia-smi nvlink -s` | 每条链路状态正常无异常项（仅 NVLink 机型） | 链路、桥接器或 NVSwitch 异常 |
| 7 | ClusterPolicy 收敛 | `kubectl get clusterpolicy` | 状态显示 `ready` | CR 字段被拒或控制器自身异常 |
| 8 | Operator 组件就绪 | `kubectl get pods -n gpu-operator` | 全部 `Running` 或 `Completed` | 某组件未收敛，顺 validator 链查 |
| 9 | K8s 资源计数准确 | `kubectl get nodes -o json \| jq '.items[] \| select(.status.allocatable["nvidia.com/gpu"] != null) \| {name: .metadata.name, gpus: .status.allocatable["nvidia.com/gpu"]}'` | 每台节点上报数量严格等于物理卡数 | 缺卡多因 Device Plugin 将卡标为不健康 |
| 10 | DCGM 遥测端点有数 | `curl -s <dcgm-exporter>:9400/metrics \| grep DCGM_FI_DEV` | 返回带 GPU UUID 标签的指标行（默认端口 `:9400`） | 遥测采集断链，无法支撑后续可观测 |
| 11 | 容器内可见设备 | 在申请 `nvidia.com/gpu: 1` 的 Pod 内运行 `nvidia-smi` | 正常打印 1 张卡信息，与申请一致 | Toolkit、CDI 或运行时注入断裂 |
| 12 | 集合通信带宽达标 | `./build/all_reduce_perf -b 8 -e 8G -f 2 -g 8` | 大尺寸段 `busbw` 落在链路期望量级内 | 单机看 NVLink，多机查网络与 GPUDirect |

对第 12 项必须多叮嘱两句口径细节：`all_reduce_perf` 打出来的 `busbw` 是折算后的算法带宽（定义参见 `nccl-tests` 的 `doc/PERFORMANCE.md`），不要直接跟物理线速混为一谈；多机联调测试则应通过 MPI 等引导工具拉起多进程，例如 `mpirun -np <总进程数> -N <每机卡数> ./build/all_reduce_perf -b 8 -e 8G -f 2 -g 1`。真正抓出隐性残次机的杀手锏不是盯着单台数字好看不好看，而是把同批次上架的 32 台机器拉成一排做横向比对——但凡整齐队伍里有一台的 `busbw` 悄悄掉了一档，那就是交付当天白捡的预警，错过了这一刻，等训练作业混进去以后变量早就污染得认不出来了。

下面截取一段典型的单机 `all_reduce_perf` 关键输出形态（数值仅作列字段阅读示范，真实阈值随 NVLink 代际和机型差异较大），帮你一眼认准该盯哪几列：

```text
#                                                              out-of-place                       in-place
#       size         count      type   redop    root     time   algbw   busbw #wrong     time   algbw   busbw #wrong
#        (B)    (elements)                               (us)  (GB/s)  (GB/s)            (us)  (GB/s)  (GB/s)
    16777216       4194304     float     sum      -1    195.2   85.94   150.4      0    194.8   86.12   150.7      0
  1073741824     268435456     float     sum      -1   5820.1  184.49   322.9      0   5815.4  184.64   323.1      0
  8589934592    2147483648     float     sum      -1  45210.0  190.00   332.5      0  45198.2  190.05   332.6      0
```

读这份输出只需要抓住三个核心列：第一是 `#wrong` 列，只要任何一行出现非零数字，哪怕带宽飙上天也意味着显存或链路存在静默计算损坏，当场一票否决；第二是小消息段（如几 KB 到几 MB）的 `time (us)`，它反映的是通信延迟下限；第三是大消息段（如 `1 GB` 到 `8 GB` 平台期）的 `busbw (GB/s)`，由于它乘上了环形归约系数 `2(N-1)/N`，最适合用来直接和同代 NVLink 或网卡的单向有效载荷带宽做横向对比。

验收跑完之后，别忘了落盘四份永久档案：验收时间与执行人、节点名与六项命令组成的版本基线、十二项结论及关键输出片段（尤其是资源计数与 NCCL 带宽行），以及同批次节点的横向分布比对表。

最后，我把交付现场最容易踩空的三个反例和 GPU Operator 的责任边界一并交代清楚：第一，绝不能放任宿主机内核自动更新，务必锁定内核包版本、把内核与驱动变更绑进同一窗口，变更后重跑十二项清单；第二，开启 `drain.enable` 却不配 `podSelector` 会误杀整机非 GPU 负载，驱动升级始终把驱逐当兜底而非默认路径；第三，千万别把「Operator Pod 全 `Running`」当验收终点，跳过 validator 闸门和端到端通信测试一定会埋下缺卡与慢节点隐患。

至于边界之外的东西，GPU Operator 明确不管：它不管 BIOS 与固件参数、不管 GPU 微码、不管节点操作系统内核选型、不管 NUMA 与 IRQ 亲和绑定、不管并行存储与 RDMA 高速网络配置，也不调和 NVSwitch 机型上 `fabric manager` 安装后的运行健康状态——此外，它面向的是 NVIDIA 生态，异构多 OS 且不想拆节点池或非 NVIDIA 加速卡都不该硬套单份 `ClusterPolicy`。至于交付完之后单卡怎么按独占、时间片或 MIG 分发给多租户，就是下一篇文章 [[云原生/AI算力集群工程/04 GPU 调度——Device Plugin、MIG 与共享方案|GPU 调度与共享方案]] 的主场了。

## 总结

在今天这篇文章中，我为你详细讲解了 GPU 算力集群从裸金属通电到 Kubernetes 可调度算力的完整交付工程，拆透了版本约束、GPU Operator 控制器机制与端到端验收闭环。

回顾整条推演主线，我们先从「节点显示 `Ready` 却跑不了卡」的典型反常现场切入，扒开分属五个组织维护的九道串行工序，确立了「自下而上从内核态往容器层排障」的核心铁律；随后详细拆解了向后兼容、次版本兼容（CUDA `12.x` ≥ `525`、`13.x` ≥ `580`）与 `cuda-compat` 向前兼容三组规则，破除了对 `nvidia-smi` 右上角 `CUDA Version` 的经典误读，并讲清了内核 ABI 与 `nvidia.ko` 强绑定、Toolkit 四件套同源分包以及 `v25.10.0` 起默认开启的 CDI 注入演进；接着我们剖析了 `ClusterPolicy` 与九个组件的直线依赖、容器化驱动「重启即内核模块换件」的五步停机代价、`gpu-driver-upgrade-state` 状态机与 `drain.enable` 风险，以及 `nvidia-operator-validator` 四段准入闸门的取证路径；最后横向对比了三条交付路径与裸金属、直通虚机、vGPU 三种底座形态，交付了一套涵盖 `lsmod` 到 `all_reduce_perf` 的十二项验收清单。

归根结底，GPU Operator 的真正价值不是帮你省掉几行安装命令，而是把散落在五个团队记忆里的版本契约显式收束到一份可观测、可审计、可滚动的声明式对象里；当然，这份自动化也要求你在日常运维里正视两层排障成本、锁定内核变更窗口，并坚持用带归档的十二项基线验收来收尾。而在下一篇文章中，当机器已经带着健康的 `nvidia.com/gpu` 资源池上线之后，我们将一起进入调度层的第一道关口，深入剖析 Device Plugin、MIG 硬件切分、时间片与 HAMi 等共享方案各自的隔离边界与选型取舍。

## 参考资料

1. NVIDIA, *Installing the NVIDIA GPU Operator & Pre-installed Driver Scenarios*: https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/getting-started.html
2. NVIDIA, *Troubleshooting the NVIDIA GPU Operator & Outdated Kernels*: https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/troubleshooting.html
3. NVIDIA, *GPU Driver Upgrades (State Machine, Eviction Policies & Metrics)*: https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-driver-upgrades.html
4. NVIDIA, *CUDA Compatibility: Minor Version Compatibility & Forward Compatibility*: https://docs.nvidia.com/deploy/cuda-compatibility/latest/minor-version-compatibility.html
5. NVIDIA, *Installing the NVIDIA Container Toolkit*: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html
6. NVIDIA, *DCGM Exporter Documentation*: https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html
7. NVIDIA, *Multi-Instance GPU User Guide: Virtualization*: https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/virtualization.html
8. NVIDIA, *nccl-tests (`all_reduce_perf` & `busbw` Definitions)*: https://github.com/NVIDIA/nccl-tests
