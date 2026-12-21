---
title: "08 xPU 可观测——DCGM、XID 与慢节点检测"
date: 2026-12-16
tags: [GPU, 可观测性, 故障排查, SRE]
keywords: [DCGM, dcgm-exporter, XID, Xid 154, ECC, Remapped Rows, 慢节点, NCCL, NVLink, PCIe]
aliases: [xPU 可观测, GPU 可观测性, DCGM 与 XID 排查, 慢节点检测]
---

# 08 xPU 可观测——DCGM、XID 与慢节点检测

**摘要：**

把 GPU 当成一块更贵的 CPU 来监控，是几乎每个运维团队接手算力集群后最先踩中的大坑。头两周这套映射勉强够用，可到了第三周它就开始骗人：监控面板上 `util` 跑满的任务比六成的还慢，进程杀掉后显存迟迟不释放，坏卡依然能正常枚举、设备插件也照常汇报健康，应用日志干干净净，真正的硬件报错却悄悄躺在宿主内核的另一处角落里。本文沿着「四个结构性差别 → DCGM 工具栈与 4.9 改名陷阱 → XID 四型分型与 ECC 双域判据 → 慢节点三条证据链 → 三层部署与告警设计」这条主线展开，为你讲透为什么 GPU 监控无法照搬主机思路，拆开 `nv-hostengine`、`dcgmi` 与 `dcgm-exporter` 的职责边界和诊断命令，梳理 `GPU_UTIL`、`SM_UTIL_RATIO` 和 `TENSOR_UTIL_RATIO` 的组合判据、灰度迁移与 `absent()` 自检机制，建立结合 `journald` 持久化留档、`Xid 154` 恢复动作的四型分型、ECC `Remapped Rows` 寿限观测及六段标准处置流程，最后用同步训练 64 rank 木桶算例、集合通信时间分布、同拓扑横向对比以及 `lspci` 链路降级核验把慢节点、慢卡与慢网络彻底剥离，并给出可落地的三层采集部署预算、五条核心告警、自动化恢复边界、四个典型反例和能力边界。

## 为什么不能照搬主机监控：GPU 可观测的四个结构性差别

今天我和你分享的主题是：xPU 可观测，也就是在一个大规模 GPU 集群里，我们到底该怎样借助 DCGM、内核 `XID` 日志和任务级时间线，把「卡坏了」「卡在偷懒」和「某个节点在拖后腿」这三件事清清楚楚地区分开来。

在上一篇文章 [[云原生/AI算力集群工程/07 算力计量与成本管理|算力计量与成本管理]] 中，我们已经确立了一个关键前提：所有关于算力利用率和浪费治理的账本，都必须建在设备侧计数器与真实作业记录之上。

不过，要把这份账本做可信，并且让半夜的值班排障不再靠经验瞎猜，我们还必须先下沉一层，把 GPU 监控本身的地基彻底拆开看清楚。

在传统的 CPU 主机时代，一套基于 `node_exporter`、内核指标和标准容器日志的监控体系已经非常成熟，通用的指标模型和告警工程化方法你可以参考 [[SRE/指标/00 专栏导览|指标工程]]。

可是，当机柜里每颗 CPU 旁边都插上了 8 张几百瓦功耗的加速卡、节点网卡也跃升到百 G 甚至两百 G 之后，很多工程师会下意识地把主机侧这套观察方式原封不动搬过来，结果头两周还能勉强应付，第三周就开始处处撞墙。

这并不是监控工具不够努力，而是 **GPU 对宿主机内核暴露的接口边界，与 CPU 存在四个根本性的结构差别。**

第一道差别是采样粒度：CPU 监控天然面向线程与核，GPU 监控却只能看到设备或 MIG 实例级的时间占比。

CPU 是操作系统内核自己直接调度的对象，`/proc/<pid>/stat` 能精确给出单个线程的用户态耗时和上下文切换次数，`perf` 甚至能把热点采样钉到某一条指令地址。

因此，在主机侧，内核调度器天然就能回答「此刻是哪个线程在等什么资源」。

而 GPU 本质上是一块挂在 PCIe 总线上的独立计算机，宿主机只负责把 kernel launch、内存拷贝和同步事件塞进它的任务队列里。

任务一旦进入 GPU，之后在板卡内部发生的一切调度都由卡自己掌控，NVML 与 DCGM 暴露出来的，仅仅是驱动愿意翻译给宿主机的设备级（或者 MIG 切分后的 GI/CI 实例级）时间占比。

这个差别直接带来了三个连锁后果：第一，`DCGM_FI_DEV_GPU_UTIL_RATIO` 这类字段本质上是采样窗口内的时间占比，短时抖动会被窗口平均抹平，拿它描述「此刻」并不严谨。

第二，多进程混跑在同一张整卡上时，设备级指标是所有租户混杂在一起的结果，根本没法直接归因给单个租户，这也解释了为什么上一篇强调计量必须依托独占分配或 MIG 切分。

第三，任何「某个线程在 GPU 上卡住了」的深层排查，都无法直接从时序指标曲线里看出来，只能借助 CUDA 同步点与任务层堆栈反向推导。

第二道差别是显存分配模型：主机内存会慢慢泄漏，GPU 显存的异常形态却是「进程已死而占用未释放」。

在 Linux 主机上，进程的内存泄漏通常有一条非常显眼的斜率曲线——RSS 随着运行时间单调攀升，重启进程就能回落，这是因为虚拟内存分配惰性发生在缺页异常上。

GPU 显存走的是完全另一套管理方式：无论是底层的 `cudaMalloc`，还是 PyTorch 的 caching allocator，都是显式一次性向驱动申请一大块显存池，并在池子内部自行切分复用。

直到进程正常退出、GPU 上下文被销毁时，驱动才会把整块显存一次性回收。

所以，线上真正的显存异常只有两种形态：第一种是分配器预留池大于当前活跃张量，监控上看着水位很高，但新申请依然能够成功，这属于正常的池化行为而不是泄漏。

第二种才是真正的事故：进程本身已经崩溃或进入僵尸态、陷入 D 状态（不可中断睡眠），或者被挂起的远端存储死死卡住，导致驱动没来得及销毁 GPU 上下文，几十 GB 显存就这么僵死在卡上回不来。

因此，排查 GPU 显存异常不能盯着斜率看，而必须同时核对「占用非零」和「计算进程是否还活着」，在宿主机上最直接的排查命令如下：

```bash
$ nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv
pid, process_name, used_gpu_memory [MiB]
28419, python3, 74210 MiB

$ ps -o pid,ppid,stat,etime,cmd -p 28419
  PID  PPID STAT     ELAPSED CMD
28419 28390 Ds       03:18:42 python3 train.py

$ cat /proc/28419/cgroup
0::/kubepods.slice/kubepods-guaranteed.slice/kubepods-guaranteed-pod9a12f3.slice/cri-containerd-4c881b.scope
```

把上面三段输出串联起来看，现场因果在一秒之内就水落石出了：`nvidia-smi` 显示宿主机 PID `28419` 依然霸占着 `74,210 MiB` 显存，而 `ps` 的 `STAT` 列清楚标出了 `Ds`（不可中断睡眠），说明进程早已被存储 I/O 或内核态调用卡死，驱动根本没机会回收上下文。

同时还要留意容器环境的 PID Namespace 隔离：`nvidia-smi` 默认输出的是宿主机视角的 PID，并不是容器内的 `PID=1`，所以必须顺着 `/proc/28419/cgroup` 定位到对应的 Pod 切片路径，或者在宿主机上执行 `fuser -v /dev/nvidia*` 枚举打开设备节点的全部进程句柄，再与容器运行时 `crictl inspect` 的 PID 字段做交叉比对，才能准确反查出这块僵死显存到底归属于哪一个 Kubernetes Pod，而不至于在多卡节点上误杀邻居作业。

另外需要明确的是，显存打爆时触发的是进程自己抛出的 `CUDA out of memory` 异常或崩溃退出，而不是 Linux 内核的 OOM Killer。因为内核 OOM Killer 只管主机内存，永远不会因为显存耗尽就把 Pod 标记成 `OOMKilled`。

第三道差别是错误证据的落点：应用日志里只有残影，真正的硬件报错写在宿主内核日志里。

主机侧遇到硬件异常时，MCE 与 EDAC 会把记录写入 `journalctl -k`；GPU 的硬件报错走的是相似路径——NVIDIA 内核驱动在检测到异常时，会把一条带编号的诊断消息直接写进宿主机的内核环形缓冲区（`dmesg` 与 `journalctl -k`），这个编号就是 `XID`。

容器化恰好把这层信息差放大了一倍：训练脚本在容器 stdout 里打印的，往往只有 `CUDA error: an illegal memory access was encountered`、`device-side assert triggered` 或 `unspecified launch failure`。

单凭这几句被驱动翻译过的残影，你根本分不清是业务代码写越界了，还是板卡本身坏了；更麻烦的是，Pod 一旦被回收、节点一旦被重启，或者高频日志把内核环形缓冲区冲刷滚动掉，最珍贵的现场证据就会彻底归零。

第四道差别是状态空间：CPU 故障多半非死即活，GPU 却充斥着大量「活着但变弱」的降级态。

当一块 GPU 撞上功耗墙或温度墙时，它的 SM 时钟频率会静默掉到基频以下；当显存出现不可纠正错误并触发行重映射（Row Remapping）后，可用容量和寿命余量在暗中缩水；当 PCIe 链路协商降速到 x8 甚至 x4，或者某条 NVLink 通道反复重传时，单卡看起来一切正常，多卡同步训练却被拖慢一大截。

最棘手的地方在于，面对上述所有降级态，Kubernetes 设备插件依赖的 NVML 健康检查探针几乎全部都会返回「健康」。因为设备插件向 kubelet 上报资源健康状态时，本质上问的只是「驱动还能不能和这块卡建立通信、有没有致命硬件错误阻断使用」，它并不会替你评估这张卡的算力是不是跌到了同批设备的七成，也不会检查 PCIe 位宽是不是从 `x16` 缩水到了 `x8`。

换句话说，**降级态在常规存活探针里是完全隐形的。** 这些变弱的卡会稳稳留在调度器的可分配清单里，源源不断地接下新的分布式训练作业；而且更隐蔽的是，新作业分到这张卡后并不会立刻崩溃退出，只会安静地拉低整组同步训练的吞吐，等运维人员察觉成本异常时，往往已经白白烧掉了好几天机时。这正是后面我们必须构建横向对比与慢节点检测机制的根本原因。

为了让你把这四个结构性差别一次刻进脑子里，我把主机侧与加速卡侧的核心对照整理成了下面这张表。

| 维度 | 主机侧（CPU / 内存） | 加速卡侧（GPU / xPU） | 对可观测设计的工程含义 |
| :--- | :--- | :--- | :--- |
| 采样粒度 | 线程 / 核，可下钻至指令级 | 设备级或 MIG 实例级时间占比 | 混跑无法租户归因；卡顿排查需靠任务层反推 |
| 分配形态 | 惰性缺页分配，泄漏表现为 RSS 单调涨 | 显式池化分配，异常为进程死后未释放 | 判据从「看斜率」改为「核对进程存活状态」 |
| 错误载体 | 应用日志、MCE、EDAC | 驱动写入宿主内核日志的 `XID` | 采集必须常驻节点侧并与任务生命周期解耦 |
| 状态空间 | 存活 / 死亡界线相对清晰 | 存在大量探针隐形的「活着但变弱」降级态 | 存活探针远远不够，必须建立基线与横向对比 |

从这张表不难看出，GPU 可观测绝不是给原有主机监控模板换几个指标前缀，而是必须从工具栈分工、内核日志持久化到相对偏离判据做一整套重塑。

## 拆开 DCGM 工具栈：组件分工、指标语义与 4.9 改名陷阱

很多团队刚开始接触 DCGM（Data Center GPU Manager）时，容易误以为它只是一个普通的 Prometheus exporter，装上 DaemonSet 就能吐指标。

其实，DCGM 是一套由三个核心组件配合一组 C 库构成的管理栈，如果不先理清「到底是谁在真正读取硬件」，线上指标突然断流时就会到处查错地方。

这套工具栈的骨架非常简洁：`nv-hostengine` 是唯一真正与驱动和 NVML 对话的实体进程，它维护设备组、缓存字段值并执行硬件诊断，默认监听本机 `localhost:5555`。

`dcgmi` 是面向运维人员的命令行客户端，它本身不直接碰硬件，所有 `discovery`、`health`、`diag`、`dmon` 子命令都会转发给 `nv-hostengine` 去执行。

`dcgm-exporter` 则是指标翻译器，它定期从 `nv-hostengine` 读出字段值并渲染成 Prometheus 文本格式，默认在 `:9400/metrics` 端口上暴露。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph HOST["GPU 计算节点"]
        DRV["nvidia 内核驱动<br/>检测异常并写入内核日志"]
        NVML["NVML 用户态库"]
        HE["nv-hostengine<br/>localhost:5555<br/>设备组 / 字段缓存 / 诊断"]
        EXP["dcgm-exporter<br/>:9400/metrics"]
        CLI["dcgmi CLI<br/>discovery / health / diag / dmon"]
        KMSG["journald / dmesg<br/>（需开启持久化）"]
    end
    PROM["Prometheus / vmagent"]
    LOGS["日志存储系统"]

    DRV --> NVML
    DRV --> KMSG
    NVML --> HE
    HE --> EXP
    HE --> CLI
    CLI -.->|"现场诊断与核验"| HE
    EXP --> PROM
    KMSG --> LOGS

    classDef drv fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef dcgm fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ext fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class DRV,NVML,KMSG drv
    class HE,EXP,CLI dcgm
    class PROM,LOGS ext
```

图 1 DCGM 三组件分工与内核 `XID` 双路证据架构

如上图所示，整张图里藏着一条最容易被忽略的边：`XID` 原始消息是内核驱动直接写进 `journald / dmesg` 的产物，它并不走 DCGM 的常规采集通道。

DCGM 之所以也能暴露 `DCGM_EXP_XID_ERRORS_TOTAL` 这个累计计数，是因为它额外读取了驱动维护的错误计数——而且一定要分清，`DCGM_FI_DEV_XID_ERROR` 只保留最近一次的编号，并不是累计次数。

这两条路径恰好可以互为校验：如果 `DCGM_EXP_XID_ERRORS_TOTAL` 涨了，而日志系统里却查不到对应的 `journalctl -k` 记录，十有八九说明节点日志采集权限或持久化配置出了问题。

在日常排查时，当发现 `dcgm-exporter` 指标异常，我们一定要先从下往上用 `dcgmi` 核验 `nv-hostengine` 和驱动这一层是不是正常的：

```bash
$ dcgmi discovery -l
8 GPUs found.
+--------+----------------------------------------------------------------------+
| GPU ID | Device Information                                                   |
+--------+----------------------------------------------------------------------+
| 0      | Name: NVIDIA A100-SXM4-80GB                                          |
|        | PCI Bus ID: 00000000:10:00.0                                         |
...

$ dcgmi health -c
Health Monitor Report
Overall Health: Healthy
+---------------------------+---------------------------------------------------+
| Group                     | Result                                            |
+---------------------------+---------------------------------------------------+
| PCIe                      | Healthy                                           |
| NVLink                    | Healthy                                           |
| Memory                    | Healthy                                           |
+---------------------------+---------------------------------------------------+
```

上面这两条命令分别验证了设备枚举与子系统健康监视状态。如果你连 `dcgmi discovery -l` 都发现少了一张卡，或者直接报连接 `localhost:5555` 失败，那就根本不用去翻 `dcgm-exporter` 的 YAML 配置了，问题一定出在 `nv-hostengine`、驱动或硬件本身。

这里再补一个线上排障容易绕弯的细节：如果节点采用 `dcgm-exporter` 默认的内嵌 host engine 模式，同时运维人员又手动拉起了独立的 `nv-hostengine` 来跑 `dcgmi health` 或 `dcgmi diag`，两个 host engine 实例就可能同时抢占 GPU 的监控与诊断句柄，导致指标采集抖动或者诊断指令直接报忙。把 `nv-hostengine` 作为节点唯一守护进程运行，再让 `dcgmi` 和 `dcgm-exporter` 统一连向这个本地端点，才能保证采集与排障彼此不打架。

理清组件分工后，接下来我们把 `dcgm-exporter` 暴露的字段按语义归成六组，方便你在搭仪表盘时各司其职，而不是把几十条曲线胡乱塞进同一张面板里：

- 利用率组：包括 `DCGM_FI_DEV_GPU_UTIL_RATIO`、`DCGM_FI_PROF_SM_UTIL_RATIO` 和 `DCGM_FI_PROF_SM_OCCUPANCY_RATIO`。这组指标回答「卡到底在不在干活、SM 上铺没铺满 warp」，但回答不了「算力用掉多少、卡在等谁」。
- 显存组：包括 `DCGM_FI_DEV_FB_USED_BYTES`、`DCGM_FI_DEV_FB_FREE_BYTES` 和 `DCGM_FI_DEV_FB_CAPACITY_BYTES`。它们反映显存池水位和外溢风险，不能直接拿来判慢泄漏或跨租户归因。
- 吞吐与带宽组：包括 `DCGM_FI_PROF_DRAM_UTIL_RATIO`、`DCGM_FI_PROF_TENSOR_UTIL_RATIO`、`DCGM_FI_PROF_PCIE_TX_BYTES_PER_SECOND`（及 `RX`）和 `DCGM_FI_DEV_NVLINK_THROUGHPUT_BYTES_PER_SECOND`。这组数据用来区分瓶颈在算力、显存带宽还是数据搬运。
- 温度与功耗组：包括 `DCGM_FI_DEV_GPU_TEMP_CELSIUS`、`DCGM_FI_DEV_MEMORY_TEMP_CELSIUS`、`DCGM_FI_DEV_BOARD_POWER_WATTS` 和 `*_THROTTLE_SECONDS_TOTAL`。重点看有没有撞温控墙或功耗墙，以及累计降频了多久。
- 互联组：包括 `DCGM_FI_DEV_PCIE_REPLAY_TOTAL`、`DCGM_FI_DEV_NVLINK_CRC_ERROR_TOTAL`、`DCGM_FI_DEV_NVLINK_REPLAY_TOTAL` 和 `DCGM_FI_DEV_NVLINK_RECOVERY_FAILED_TOTAL`。它们反映物理层链路有没有反复重传，但看不到对端交换机和光模块内部状态。
- 健康组：包括 `DCGM_FI_DEV_XID_ERROR`、`DCGM_FI_DEV_ECC_SBE_VOL_TOTAL`（及 `DBE_*`）、`DCGM_FI_DEV_ROW_REMAP_*` 和 `DCGM_EXP_GPU_HEALTH_STATUS`。这组指标用来判定卡还能不能接任务以及介质寿命还剩多少。

这里有一处实务限制必须提前交代清楚：`DCGM_FI_PROF_*` 系列字段读取的是 GPU 侧硬件 profiling 计数器，默认采集配置 CSV 里往往有一部分是注释掉的，需要结合驱动版本和架构显式打开。下面是一份精简后的自定义采集文件示例：

```text
# dcp-metrics-custom.csv（字段集合需按所用 dcgm-exporter 版本核验）
DCGM_FI_DEV_GPU_UTIL_RATIO,      gauge, GPU utilization ratio (0-1)
DCGM_FI_PROF_SM_UTIL_RATIO,      gauge, Ratio of cycles an SM has >=1 warp active
DCGM_FI_PROF_SM_OCCUPANCY_RATIO, gauge, Ratio of resident warps to theoretical max
DCGM_FI_PROF_TENSOR_UTIL_RATIO,  gauge, Ratio of cycles any tensor pipe is active
DCGM_FI_PROF_DRAM_UTIL_RATIO,    gauge, Ratio of cycles device memory interface active
DCGM_FI_DEV_PCIE_REPLAY_TOTAL,   counter, Total number of PCIe retries
```

在配置这份 CSV 时要格外小心，profiling 硬件计数器属于独占资源，如果在同一台节点上同时运行开启了 `PROF` 字段的 `dcgm-exporter` 和 Nsight Compute 这类剖析工具，两边可能产生互斥干扰，因此务必按需开启，上线前核对对应 DCGM 版本的 profiling 文档。

在这六组指标里，最容易让人误判、也最直接决定「训练变慢」排查走向的，就是 `GPU_UTIL`、`SM_UTIL_RATIO` 和 `TENSOR_UTIL_RATIO` 这三兄弟。

我们不妨把它们放进一个真实的同步训练 step 时间轴里走一遍，所有的反直觉现象立刻就会变得清清楚楚。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant DL as "宿主数据管线"
    participant H2D as "H2D 拷贝通道"
    participant SM as "SM 上的 kernel"
    participant NCCL as "all-reduce 集合通信"

    DL->>H2D: "1. batch 解码就绪，发起异步拷贝"
    H2D->>SM: "2. 发射一串极小的 elementwise / norm kernel"
    SM->>SM: "3. 小 kernel 交替执行，间隙里 SM 大量空转"
    SM->>NCCL: "4. 反向传播结束，进入跨卡梯度同步"
    NCCL-->>DL: "5. 等待最慢 rank 完成，宿主同步阻塞"
    DL->>H2D: "6. 准备下一个 batch（瓶颈常藏在此处）"
    Note over SM: "采样窗口只判『有没有 kernel 跑』，<br/>因此 GPU_UTIL 虚高而 SM_UTIL 很低"
```

图 2 同步训练单个 step 时间轴下 `GPU_UTIL` 与 `SM_UTIL_RATIO` 的语义背离

从上图中不难看出，`DCGM_FI_DEV_GPU_UTIL_RATIO` 问的其实是一个非常粗糙的问题：「上一小段采样窗口里，是不是至少有一个 kernel 在执行？」

哪怕宿主侧数据管线跟不上节奏，只零零碎碎塞进来几个几十微秒的小 kernel，中间夹着大片空隙，`GPU_UTIL` 依然会被顶到九成以上。

而 `DCGM_FI_PROF_SM_UTIL_RATIO` 看得更深一层，它衡量的是全部 SM 平均有多少周期驻留了至少一个活跃 warp；至于 `DCGM_FI_PROF_TENSOR_UTIL_RATIO`，则直击大模型训练的核心算力——Tensor Core 流水线究竟有多大比例真正忙于矩阵乘。

把这三个指标连同显存带宽 `DRAM_UTIL_RATIO` 和互联吞吐组合起来，就能把模糊的「利用率不对劲」精准拆成五种可行动的状态：

- `GPU_UTIL` 高、`SM_UTIL` 低、`TENSOR_UTIL` 低、`DRAM_UTIL` 低且 H2D 吞吐偏高：典型的数据供给不足，GPU 正在空等宿主喂下一批 batch。
- `GPU_UTIL` 高、`SM_UTIL` 中高、`TENSOR_UTIL` 低且 `DRAM_UTIL` 高：访存密集型算子（例如归一化、激活函数、掩码拷贝）占主导，或者大模型推理处于 decode 阶段（带宽受限本是物理常态），算力并未被矩阵乘吃满。
- 四项计算与显存带宽指标同时偏高，且 PCIe / NVLink 吞吐平稳：计算与带宽齐头并进，属于最健康的高负载运行状态（常见于训练前向计算和推理 prefill 阶段）。
- 计算指标偏低，但 PCIe 或 NVLink 单侧吞吐接近线速：任务正卡在跨卡集合通信或同步点等待上。
- 四项计算指标与互联吞吐全部偏低：任务处于排队、micro-batch 太小，或者进程根本没启动有效计算。

看懂语义之后，还必须避开一个非常隐蔽的版本陷阱，那就是 DCGM 4.7 字段规范化及 `dcgm-exporter` 4.9.0 的默认改名切换。

这次变更不只是把指标名字拉长了，其中还有 11 个字段同时修改了计量单位。

例如，`DCGM_FI_DEV_GPU_UTIL` 改为 `DCGM_FI_DEV_GPU_UTIL_RATIO`（从百分数变为 `0` 至 `1` 的比例），`DCGM_FI_DEV_FB_USED` 改为 `DCGM_FI_DEV_FB_USED_BYTES`（MiB 改为字节），`DCGM_FI_DEV_POWER_USAGE` 改为 `DCGM_FI_DEV_BOARD_POWER_WATTS`，`DCGM_FI_DEV_TOTAL_ENERGY_CONSUMPTION` 改为累计计数器 `DCGM_FI_DEV_GPU_ENERGY_JOULES_TOTAL`（毫焦改为焦耳），`DCGM_FI_DEV_SM_CLOCK` 改为 `DCGM_FI_DEV_SM_CLOCK_HERTZ`（MHz 改为 Hz），甚至连用于关联查询的标签 `DCGM_FI_DRIVER_VERSION` 也改名成了 `DCGM_FI_SYSTEM_DRIVER_VERSION`。

你千万不能小看这次改名对告警系统的破坏力：升级 `dcgm-exporter` 当天，旧时间序列不是跌成 `0`，而是**直接从时序库里凭空消失，所有基于旧名字的阈值告警都会静默返回空集，既不触发也不报错。**

正确的升级顺序永远是「先盘点、再改查询、最后切版本」。升级动手之前，必须先把监控平台里的告警规则、Grafana 仪表盘 JSON、预聚合 recording rule 以及上一篇提到的算力计费 SQL 全部扫描一遍，把所有引用了那 11 个变更单位字段及旧标签名的表达式列成清单；随后在灰度切换窗口内使用兼容表达式让新旧名字平滑过渡，并给每一条核心 GPU 告警配一条 `absent()` 自检规则（通用告警设计见 [[SRE/指标/07 Grafana 仪表盘与告警工程化|仪表盘与告警工程化]]）：

```yaml
groups:
- name: gpu-exporter-sanity
  rules:
  - alert: DCGMMetricMissing
    expr: |
      absent(DCGM_FI_PROF_SM_UTIL_RATIO{job="dcgm-exporter"})
      or absent(DCGM_FI_DEV_FB_USED_BYTES{job="dcgm-exporter"})
    for: 5m
    labels:
      severity: critical
    annotations:
      summary: "DCGM 核心指标序列消失，检查 dcgm-exporter 版本与字段改名"

  - alert: GPUHighMemoryReadinessCompat
    expr: |
      (DCGM_FI_PROF_SM_UTIL_RATIO or DCGM_FI_PROF_SM_ACTIVE) < 0.05
    for: 30m
    labels:
      severity: warning
    annotations:
      summary: "兼容切换窗口内检测持续空卡（切换完成后移除旧名分支）"
```

这段配置里的第一条规则专门防范「指标改名或采集器掉线导致查询返回空」这种静默失效；第二条规则展示了灰度迁移期间利用 PromQL `or` 算子兼容新旧指标名的过渡写法，等全部节点升完版本后再把旧名分支干净地清理掉。上线前还可以人为停掉一台测试节点上的 `dcgm-exporter` 或者临时改错查询里的指标名，亲眼验证 `DCGMMetricMissing` 真的能在 `5` 分钟后触发通知，而不是只写在 YAML 里求个心理安慰。

## 把 XID 当成 GPU 的内核日志：四型分型、ECC 双域与六段处置流

在传统 Linux 运维里，服务器出现硬件疑难杂症时，运维人员的第一反应一定是敲 `dmesg`。

到了 GPU 集群上，这套肌肉记忆依然管用，只不过我们要盯紧的关键字换成了 `NVRM: Xid`。

`XID` 是 NVIDIA 内核驱动在捕捉到加速卡异常时吐出的分类诊断记录，我们在集群里其实有三路证据源：权威原始源是宿主机内核日志（`journalctl -k` 或 `dmesg -T`），它携带最完整的上下文，缺点是受环形缓冲区限制容易被刷屏顶掉。

第二路是 DCGM 侧的错误计数（`DCGM_EXP_XID_ERRORS_TOTAL` 适合做告警触发，而 `DCGM_FI_DEV_XID_ERROR` 只保存最近一次编号）。

第三路是 `node-problem-detector` 之类节点常驻组件，负责从内核日志里匹配 `XID` 模式并转化为 Kubernetes Node Event，方便从集群视角统一检索。

为了避免每次故障后才拍大腿后悔「日志被冲掉了」，在集群交付阶段就应该把节点上的 `systemd-journald` 持久化打开，并学会用精确命令提取带时间戳的证据：

```bash
# 确认 /etc/systemd/journald.conf 开启持久化（防止节点重启丢掉内核日志）
$ grep -E '^(Storage|SystemMaxUse|MaxRetentionSec)=' /etc/systemd/journald.conf
Storage=persistent
SystemMaxUse=4G
MaxRetentionSec=30day

# 检索近 2 小时内全部 XID 记录（优先看完整上下文与 Xid 154 恢复建议）
$ journalctl -k --since "2 hours ago" | grep -E "NVRM: (Xid|GPU at)"
Dec 16 09:42:11 gpu-node-12 kernel: NVRM: Xid (PCI:0000:3b:00): 79, pid=24817, GPU has fallen off the bus
Dec 16 09:42:11 gpu-node-12 kernel: NVRM: GPU at 0000:3b:00.0 has fallen off the bus
Dec 16 09:42:12 gpu-node-12 kernel: NVRM: Xid (PCI:0000:3b:00): 154, GPU recovery action changed from 0x0 (none) to 0x4 (node Reboot Required)
```

读懂这三行 `NVRM: Xid` 输出，就掌握了 GPU 硬件排障的三条核心纪律。

第一条纪律是把 PCI 地址当成唯一稳定主键：日志里的 `PCI:0000:3b:00` 才是这张卡在物理主板上永不漂移的身份坐标；相比之下，容器内的 GPU 序号、`CUDA_VISIBLE_DEVICES` 映射和 MIG 实例编号全都会随重启与编排改变，用序号做聚合很容易认错卡。

第二条纪律是按卡聚合、按时间窗统计增量：同一张坏卡在一次掉线里往往会连刷几十甚至上百行报错，绝对不能把日志行数当成严重程度，也不能让三个月前巡检留下的历史 `XID` 触发今天的告警。

第三条纪律是一定要连带阅读伴随消息和 `Xid 154` 元信息：`Xid 45`（抢占式清理）与 `Xid 154`（恢复动作变更）几乎从不单独发生，它们是主错误的影子或总结；尤其是较新驱动吐出的 `Xid 154`，直接用明确的英文字符串给出 `node Reboot Required` 之类判决，把原本靠个人经验猜测的隔离级别变成了驱动给出的权威结论。

如果你需要追查上面日志里的 `pid=24817` 到底对应哪一个线上训练任务，同样要在容器被清理前通过宿主机的 `/proc/24817/cgroup` 反查出对应的 Pod 切片，再结合 `crictl inspect` 取出任务标识。

面对 NVIDIA 官方目录里不断随新架构扩充的几十个 `XID` 编号，你完全没必要死记硬背。

在工程实践里，更有效的做法是**按「集群最终要执行的处置终点」以及「换节点能否复现」，把所有 `XID` 收敛成四型分型。**

下面这张核心分型表汇总了四类判据以及一批最常见且可核实的典型编号（完整适用架构与最新处置动作请以对应驱动版本的官方 Xid Catalog 为准）。

| 分型 | 核心判据与处置终点 | 可核实的典型 `XID` 编号与含义 | 现场处置要点 |
| :--- | :--- | :--- | :--- |
| 可恢复类 | 错误隔离在单应用上下文，或重置卡后可恢复；卡保留在集群 | `8`（停止处理/空闲超时）、`63`（行重映射事件待重置）、`94`（受控内存错误，单应用）、`95`（非受控内存错误，多应用）、`109`（上下文切换超时）、`119`/`120`（GSP 通信超时或错误） | `8`/`94` 重启应用，`95`/`63`/`119`/`120` 排空后重置 GPU，观察是否复发 |
| 需换卡类 | 指向板卡显存介质、SRAM/DRAM 不可纠正损伤或重映射耗尽；下线该卡 | `48`（双 bit 不可纠正 ECC）、`64`（行重映射失败）、`92`（单 bit ECC 速率过高，观察）、`140`（ECC 未恢复逃逸）、`171`/`172`（不可纠正 DRAM/SRAM 细分） | 摘除问题卡令节点降级运行，结合重映射余量走返修更换流程 |
| 需换节点类 | 指向 PCIe 链路、主板、插槽、供电或外部连接器；整机 cordon 下线 | `32`（PBDMA 错误，主因 PCIe 链路质量）、`79`（GPU 从总线掉线）、`144–150`（较新架构起提供的 NVLink 系列错误） | 单纯换卡往往无法根治，须整机隔离排查主板、转接卡、供电与对端链路 |
| 软件类 | 应用或框架 Bug 触发，同一份代码换到健康节点照样复现；不动硬件 | `13`（图形引擎异常/越界）、`31`（GPU 内存页错误/MMU 非法地址）、`137`（NVLink 特权错误/跨卡越界）；另注 `183`（GSP 固件内存不足，属诊断信号非应用爆显存） | 交研发用 `compute-sanitizer`、`cuda-gdb` 或 `CUDA_DEVICE_WAITS_ON_EXCEPTION=1` 定位 |

表里有一组极具辨识价值的对照非常值得单独点破：`Xid 31`（GPU 内存页错误）和 `Xid 137`（NVLink 特权错误）大多源自业务代码越界踩了非法地址，换到健康节点跑同一份代码通常照样报错，应当转交研发排查算子代码；反观 `Xid 32`（PBDMA 错误），尽管表面上有时同样表现为任务崩溃甚至类似非法指令，官方说明却明确指出主因多为 PCIe 链路质量问题，一般不由用户代码造成。

同一个「作业突然崩了」的外观，处置方向却完全相反，这正是为什么不能只看 `kubectl logs` 下结论。

对于疑似软件类的 `Xid 31` 或 `Xid 137`，研发在复现排查时可以直接加上环境变量 `CUDA_DEVICE_WAITS_ON_EXCEPTION=1` 让进程停在出错现场，再挂上 `cuda-gdb` 或用 `compute-sanitizer` 抓出具体越界的那一行 kernel 代码。其实在实践里，区分「代码问题」还是「硬件暗病」有一条非常可靠的交叉判据：如果同一个作业镜像在不同节点上都能稳定复现同一编号的 `XID`，而且换一个版本的代码后立刻消失，责任基本落在软件侧；反过来，如果多个毫不相干的业务任务只要调度到同一个 PCI 地址上就陆续报出 `Xid 32` 或 `Xid 48`，无论应用日志长得再像「非法指令」，你都应该立刻按硬件问题处理。

同时还要留意架构与驱动演进带来的语义变化：`144–150` 这一段 NVLink 错误只在较新架构上才会出现，老卡上没见过不代表一定没问题；而 `Xid 45` 与 `Xid 154` 始终要结合同一时间窗里的主错误一起看。如果你管理的集群里同时混着老一代和新一代 GPU，千万不要拿同一张静态编号对照表硬套全部机型，每逢大版本升级驱动或引入新卡型，都要对照 NVIDIA 官方 Xid Catalog 的适用架构列重新核验一次分型映射。

除了 `XID`，判断一张卡「还能撑多久」的另一份核心证据是 ECC 错误计数。在宿主机执行 `nvidia-smi -q -d ECC`，可以看到两组正交的数据结构（数值仅作结构示意，不同架构输出字段略有差异）：

```text
ECC Mode
    Current                         : Enabled
    Pending                         : Enabled
ECC Errors
    Volatile
        SRAM Correctable            : 0
        SRAM Uncorrectable          : 0
        DRAM Correctable            : 0
        DRAM Uncorrectable          : 0
    Aggregate
        SRAM Correctable            : 3
        SRAM Uncorrectable          : 0
        DRAM Correctable            : 41
        DRAM Uncorrectable          : 1
Remapped Rows
    Correctable Error               : 2
    Uncorrectable Error             : 1
    Pending                         : No
    Remapping Failure Occurred      : No
    Bank Remap Availability Histogram
        Max                         : 632 bank(s) available
```

读懂这份输出的关键，是把两对正交概念拆干净：第一对是计数域，`Volatile` 只统计自上次驱动加载以来的错误，驱动重载就清零，回答「这一次运行发生了什么」；`Aggregate` 持久化保存在板卡 InfoROM 里，跨重启永久累计，回答「这块卡自出厂以来一共受了多少内伤」。

第二对是纠错能力：单 bit 可纠正错误（SBE）不会污染计算结果，但速率突然抬头是介质老化的前兆；双 bit 及多 bit 不可纠正错误（DBE）会直接破坏数值甚至弄崩任务。

一句话总结 ECC 的判定铁律就是：**单 bit 看速率趋势，多 bit 看是否为零。**

另外一处 Ampere 及更新架构特有的细节极容易被忽视，那就是末尾的 `Remapped Rows`（行重映射机制，注意不要与更早架构上的动态页退役 Dynamic Page Retirement 混用）。早年动态页退役是在发现坏块后把整页显存地址从可用池里摘除，可用容量会直观变小且需要重启驱动生效；而行重映射利用板卡预留的冗余行直接顶替损坏行，只要冗余银行还没耗尽，甚至可以不缩减对外标称的显存容量。

当某次多 bit ECC 错误恰好被行重映射机制静默隔离吞掉了，业务作业可能没崩、应用日志也干干净净，只有 `Aggregate` 和 `Remapped Rows` 多了计数——这恰恰是最该提前介入的时候。因为冗余银行就像备用轮胎，补一次少一条，没人盯着直方图的话，这张卡会在完全没有提前预警的某一天突然失去隔离能力，直接从「看似满血健康」跳崖成「任务接连崩溃」。

只要看到 `Pending` 变成 `Yes`，就说明坏行已经被标记但必须择机重置卡才能真正生效；而一旦 `Bank Remap Availability Histogram` 里的可用银行数量持续向低位滑落，甚至 `Remapping Failure Occurred` 变成 `Yes`，这块卡就彻底丧失了继续隔离坏行的能力，必须果断进入换卡流程。

把前面的分型和 ECC 判据串联成一条可执行的现场规程，一张卡报出 `XID` 后的标准处置严格分为六段，如下所示。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["内核日志检出 NVRM: Xid"] --> B["1. 归集：按 PCI 地址聚合至 节点 + 卡"]
    B --> C["2. 取证（先于任何重启重置）<br/>保存 journalctl -k / ECC / nvidia-smi -q"]
    C --> D{"3. 分型：结合 Xid 154<br/>与官方目录四型判据"}
    D -->|"可恢复"| E["重启应用或排空后重置 GPU<br/>卡留在集群"]
    D -->|"需换卡"| F["4. 隔离：设备黑名单摘除问题卡<br/>节点降级少卡运行"]
    D -->|"需换节点"| G["4. 隔离：cordon 整机并打污点<br/>禁止新任务落入"]
    D -->|"软件类"| H["保留证据后放行节点<br/>转研发侧代码定位"]
    F --> I["5. 按 checkpoint 周期排空与修复<br/>换卡或整机返修"]
    G --> I
    I --> J["6. 回归验证：dcgmi diag（二级+须排空）<br/>叠加观察窗口"]
    J --> K{"观察窗口内无新 XID<br/>且 ECC 增量正常？"}
    K -->|"是"| L["解除隔离放回调度池"]
    K -->|"否"| I

    classDef step fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class A,B,C,D,I,J,K step
    class F,G warn
    class E,H,L ok
```

图 3 集群内 GPU 出现 `XID` 后的六段标准处置流程

顺着这张图，有三处极容易在应急忙乱中踩错的反直觉纪律要反复强调：第一，**取证永远排在重启和重置之前**，因为重置会直接销毁现场状态；只要你在交付节点时落下了 `journald` 持久化配置，事后就只能对着空白终端干瞪眼。

第二，**GPU 故障处置的首要目标是保住节点上其余七张健康卡**，除非明确判定为「需换节点类」，否则绝不要动不动就把一台 8 卡服务器因为一次软件越界或单卡坏块整机下线——让一台 7 卡节点继续健康跑任务，代价远远低于让 7 张好卡陪着 1 张坏卡一起闲置。

第三，排空作业必须配合任务自身的 checkpoint 周期，而不是听凭运维人员着急；回归验证时使用 `dcgmi diag -r 2` 及以上深度诊断（会占用显存、PCIe 和网络带宽，具体级别说明以 `dcgmi diag -h` 为准）必须在完全排空后执行，并且叠加一段观察窗口确认 `XID` 未再复发、ECC 增量稳定后，才允许重新解除隔离放回调度池。

## 慢节点检测：用三条证据链把慢节点、慢卡与慢网络分开

讲完了有明确报错现场的 `XID` 和 ECC，接下来我们要啃一块更隐蔽、在千卡规模上也往往更烧钱的硬骨头——慢节点。

所谓慢节点，就是它从来不吐 `XID`，不掉卡，ECC 计数干干净净，温度和功耗看起来也都在正常区间，作业照常能跑完，可每天的迭代 step 吞吐却悄悄掉了一大截。

你可以简单算一笔木桶账：假设一个同步数据并行训练作业占用了 `64` 个 rank，正常单步耗时是 `400 ms`。只要有区区 `1` 个 rank 因为降频或存储卡顿每步多花了 `120 ms`，由于每步末尾都必须通过 `all-reduce` 等待所有 rank 对齐，这 `120 ms` 就会实打实地摊到全部 `64` 个 rank 头上。

也就是说，单个 rank 多出来的 `120 ms` 把单步总时间拉长到了 `520 ms`，其中有 `120 / 520` 即约 `23.1%` 的时间全队都在原地空等，折算下来整套 `64` 卡作业里相当于凭空浪费了接近 `14.8` 张昂贵 GPU 的算力。

而且，无论是 Ring 算法还是 Tree 算法的集合通信，最慢的那一条边都会成为整轮同步的完成门槛。Ring 算法下，数据要按环顺序一站站接力转发，任何一只慢节点都会让整条流水线跟着降速；Tree 算法虽然缩短了跳数，但只要那个慢节点恰巧落在聚合树的关键中间节点上，整棵子树和上层汇总都要被它拖慢。因为慢节点根本不会主动报错，单看任何一份单一指标都极容易误判，**我们必须把任务侧、指标侧和硬件侧三条证据链拼接在一起，才能把「慢节点」「慢卡」和「慢网络」彻底剥离。**

第一条证据链是任务内的集合通信时间分布。训练框架和通信库本身就在最贴近关键路径的位置，开启 `NCCL_DEBUG=INFO` 可以记录建链与算法选择，而 PyTorch 用户还可以直接打开内置的 flight recorder，在环形缓冲里低开销地留存集合通信事件：

```bash
export NCCL_DEBUG=INFO
export NCCL_DEBUG_SUBSYS=INIT,NET
export TORCH_NCCL_TRACE_BUFFER_SIZE=2000
export TORCH_NCCL_DUMP_ON_TIMEOUT=1
export TORCH_NCCL_DEBUG_INFO_TEMP_FILE=/var/log/nccl-trace/rank_
```

这段配置让每个训练 rank 平时只在内存环形缓冲里记录每次集合通信的起止时刻，一旦发生超时或按需触发，就把全量事件导出到指定目录（具体环境变量含义以所用 PyTorch 与 NCCL 版本文档为准）。

读这些时间线时只需要抓住一个核心分野：如果所有 rank 的通信耗时都很长而且数值彼此接近，嫌疑立刻指向共享网络或拓扑拥塞；如果只有个别 rank 的计算阶段慢了一拍、其余 63 个 rank 的记录里全都是「等待该 rank 到达同步点」，嫌疑就精准落到了那一个慢 rank 所在的节点或单卡上。

不过在分析之前要记住一个工程难点：不同节点的本地时钟可能存在轻微漂移，因此务必先确认集群 NTP/Chrony 同步状态，把各 rank 时间轴对齐后再画图比对。

第二条证据链是卡间的同拓扑横向对比。我们把同一训练任务、同一时间窗口、而且处于相同拓扑位置（例如同一个 rail 内或同一个 NVLink 域内）的所有卡的 `SM_UTIL_RATIO`、`DRAM_UTIL_RATIO` 和 `TENSOR_UTIL_RATIO` 拉到一起，计算它们相对于同组中位数的偏离度：

```promql
# 对比同一任务、同一 rail 拓扑组内各卡相对中位数的偏离度（示例表达式）
(
  avg_over_time(DCGM_FI_PROF_SM_UTIL_RATIO{job_id="train-881"}[10m])
  /
  ignoring(gpu, instance) group_left()
  quantile by (job_id, rail) (0.5, avg_over_time(DCGM_FI_PROF_SM_UTIL_RATIO{job_id="train-881"}[10m]))
) < 0.75
```

这条表达式的关键在于放弃僵硬的绝对阈值、改用「同拓扑组中位数」作参照：不同流水线阶段（pipeline stage）承担的计算量本身就不一样，跨拓扑位置乱比很容易把正常分工差异误当故障；而拿同一 `rail` 内的兄弟卡做横向比较，某张卡持续 `10` 分钟掉到中位数的 `75%` 以下，它就已经非常可疑了。

第三条证据链是硬件侧的链路重传与降频计数。这一步专门去揪出「探针汇报健康、物理层却在悄悄限速」的隐性退化，在宿主机上可以配合 `lspci` 和宿主 CPU/I/O 统计一起交叉核验：

```bash
# 核查 PCIe 链路协商速率与位宽是否发生降级（对比 LnkCap 能力与 LnkSta 实际状态）
$ lspci -vv -s 0000:3b:00.0 | grep -E "LnkCap:|LnkSta:"
                LnkCap: Port #0, Speed 16GT/s, Width x16, ASPM not supported
                LnkSta: Speed 16GT/s (ok), Width x8 (downgraded)

# 核查宿主侧是否存在 CPU steal / iowait 瓶颈（排除「慢存储 / 慢 CPU」伪装成慢节点）
$ iostat -xz 1 3
```

看到上面 `LnkSta` 输出里的 `Width x8 (downgraded)` 了没？物理插槽明明支持 `x16` 位宽，运行时却协商降级成了 `x8`——在这种情况下，GPU 的存活状态完全是 `Healthy`，但它和宿主内存之间搬运数据的带宽已经被腰斩了。

再加上 PromQL 侧持续追踪 `rate(DCGM_FI_DEV_PCIE_REPLAY_TOTAL[5m])`、NVLink CRC 错误与重传恢复失败计数，以及温度/功耗 throttle 累计秒数的窗口增量占比，我们就能把「降频限速」与「物理层重传」一眼抓现行。

把三条证据链合在一起，就可以清晰区分三种处置终点截然不同的慢故障：

- 慢节点（宿主侧问题）：该节点上全部 8 张卡同步偏低，把任务迁走问题立即消失。核查重点落在宿主 CPU steal、`iowait`、软中断、本地盘与共享存储带宽以及 DataLoader 数据管线——很多所谓「慢 GPU 节点」，追到根上其实是「慢存储」或「慢 CPU」。
- 慢卡（单卡硬件或散热问题）：同节点其余 7 张卡表现完全正常，只有绑定某张特定卡的 rank 掉队，伴随该卡降频累计时间攀升或 PCIe 重传增长。要最终坐实硬件嫌疑，可以在排空该卡后单独跑一段不依赖业务 DataLoader 的纯计算微基准（例如固定矩阵规模的 GEMM 吞吐测试和 `cudaMemcpy` H2D/D2H 带宽测试），如果脱离业务代码和数据存储后数值依然明显低于同批次健康卡，就能干净利落地把软件和存储因素排除掉。
- 慢网络（跨机互联问题）：单机内部计算与单卡基准全部达标，一到跨节点集合通信占比高的阶段就集体塌陷，`DRAM_UTIL` 与 `TENSOR_UTIL` 在等待期大幅下跌，切换 rail 或交换机端口后 P2P 带宽出现明显差异。此时还可以用 `nccl-tests` 里的 `all_reduce_perf` 在不同节点对之间做一次小范围二分测试，把问题迅速缩小到某一个交换机端口、光模块或拥塞队列，随后转入 [[云原生/RDMA与高性能网络/07 RDMA 故障定位——丢包、PFC storm 与拥塞诊断|RDMA 故障定位]] 排查错包与 PFC 拥塞控制。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["任务吞吐无故下降且无报错"] --> B["证据链一：对齐各 rank<br/>step 耗时与 NCCL 集合通信时间"]
    B --> C{"所有 rank 同向变慢？"}
    C -->|"是"| D["查共享资源：跨机网络 / 存储 / 争抢"]
    C -->|"否"| E["锁定最慢 rank 及其宿主机"]
    E --> F{"证据链二：该节点全部卡<br/>SM_UTIL 同向偏低？"}
    F -->|"是"| G["嫌疑在宿主侧：CPU steal / iowait / 数据管线"]
    F -->|"否"| H{"只有单卡偏离中位数？"}
    H -->|"是"| I["证据链三：查降频累计 / PCIe 重传 / 单卡基准"]
    H -->|"否"| J["排查通信路径：同 rail 切换 / P2P 带宽 / 端口计数"]
    D --> K["一次只改一个变量验证并定因"]
    G --> K
    I --> L["修散热供电、插槽或换卡"]
    J --> M["换端口、光模块或查 RDMA 拥塞"]

    classDef check fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef act fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef endn fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class A,B,C,E,F,H check
    class D,G,I,J act
    class K,L,M endn
```

图 4 慢节点问题从任务侧向硬件侧逐层收窄的定位流程

如上图所示，排查慢节点千万不要一上来就凭直觉换卡，因为硬件替换成本最高，而实际根因往往藏在宿主数据管线或网络端口里。

顺着「共享资源 → 宿主侧 → 单卡 → 通信链路」的顺序逐层排除，并且在做验证实验时**坚持一次只改一个变量**（换节点、换卡、换端口分开测），才是既省钱又不会把故障混成一团浆糊的排查纪律。

## 三层采集部署、五条核心告警与四个典型反例

前面我们拆完了指标语义、`XID` 处置和慢节点证据链，最后一步就是把采集组件安安稳稳铺到成百上千台 GPU 节点上，既要把原始故障证据完整留住，又不能让高基数指标撑爆时序库，或者让低价值误报毁掉值班告警通道。

在规模化 GPU 集群上，一套职责清晰的可观测部署架构天然分成三层：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph L1["第一层：节点级（每节点 DaemonSet / 常驻服务）"]
        E1["dcgm-exporter :9400<br/>远程连独立 nv-hostengine"]
        E2["宿主指标采集<br/>CPU / 内存 / IO / 网卡"]
        E3["journald 持久化 + 日志采集器<br/>提取 NVRM: Xid 与内核事件"]
    end
    subgraph L2["第二层：集群级（拉取、聚合与告警）"]
        P["Prometheus / vmagent"]
        TS["长期时序存储（保留 1 年以上）<br/>容量趋势与寿命预测"]
        AL["告警引擎（事件类告警）"]
    end
    subgraph L3["第三层：任务级（随训练作业生灭）"]
        T1["框架指标：step 耗时 / loss / 通信占比"]
        T2["NCCL_DEBUG 日志与 flight recorder 转储"]
    end

    E1 --> P
    E2 --> P
    E3 --> LOGS["日志存储（留数月供复盘）"]
    E3 --> AL
    P --> TS
    P --> AL
    T1 --> OBJ["任务级对象存储 / 日志系统<br/>与核心时序库隔离"]
    T2 --> OBJ

    classDef l1 fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef l2 fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef l3 fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class E1,E2,E3 l1
    class P,TS,AL,LOGS l2
    class T1,T2,OBJ l3
```

图 5 GPU 集群节点级、集群级与任务级三层可观测部署架构

从这张图里我们可以一眼看出为什么要把第三层任务指标与核心时序库彻底隔离：节点级指标的基数只跟「卡数 × 字段数」成正比，长期稳定可控；集群级保留的是分钟或小时级聚合结果，用来看容量规划与硬件寿命趋势（建议保留 1 年以上）；而任务级 step 耗时、loss 和 NCCL trace 随训练任务生灭且频率极高，直接塞进核心 Prometheus 里很快就会把内存拖垮，必须单独写入对象存储或日志系统。

在落地第一层节点级 `dcgm-exporter` 时，有两处配置细节很容易踩坑，我直接用一段 DaemonSet 容器参数为你标出（镜像版本仅作示例，实际交付请核对 GPU Operator 兼容矩阵，安装细节见 [[云原生/AI算力集群工程/03 集群交付——裸金属、驱动栈与 GPU Operator|集群交付]]）：

```yaml
containers:
- name: dcgm-exporter
  image: nvcr.io/nvidia/k8s/dcgm-exporter:4.9.0-4.x-ubuntu22.04
  args:
  # 指向独立部署的 nv-hostengine，避免与节点上 dcgmi 诊断进程争用设备
  - "--remote-hostengine-info=127.0.0.1:5555"
  # 内部采集间隔 30000 ms；Prometheus scrape 间隔小于该值只会重复读缓存
  - "--collect-interval=30000"
  - "-f"
  - "/etc/dcgm-exporter/dcp-metrics-included.csv"
  ports:
  - containerPort: 9400
    name: metrics
```

这段参数里的两个开关值得重点记住：第一，`dcgm-exporter` 默认会在进程内部嵌入一个 host engine，如果运维人员还要在节点上独立跑 `nv-hostengine` 来执行 `dcgmi diag`，两边就有争用设备的风险，改为 `--remote-hostengine-info` 指向同一实例要稳妥得多。

第二，`dcgm-exporter` 暴露给 Prometheus 的永远是上一次采集缓存在内存里的旧值；如果忘了调整 `--collect-interval`（默认 `30000` 毫秒），只在抓取端把 scrape 间隔改成 `5s`，并不能提高时间分辨率，只会白白写入 6 份重复样本。

顺便提醒一个跨层采样错配的常识：节点级指标默认 `30` 秒才采一个点，而现代大模型训练的一个 step 往往只有几百毫秒，这意味着一次持续 `2` 秒的 DataLoader 卡顿在 DCGM 曲线上几乎掀不起波澜，观测短时抖动的职责天然属于第三层的框架日志与 flight recorder。

关于采集存储预算，我们可以做一笔透明的量级估算（以下按常见参数推算，不代表实测压缩率）：一台 8 卡节点若采集 `60` 个字段，活跃 series 数约为 `8 × 60 = 480` 条；按 `30` 秒一个采集点计，每条序列每天产生 `86,400 / 30 = 2,880` 个点，单节点每天约 `480 × 2,880 = 1,382,400`（约 `138 万`）个样本。

按时序库常见的压缩率估算，每台节点每天写入磁盘的体积大约只有几兆字节，真正会失控的是往每条 GPU 指标上胡乱挂载高基数的 Pod 名或任务 ID 标签。

当集群扩充到 `1,000` 台节点时，活跃 series 数会来到约 `48 万` 条，这就逼近了单个 Prometheus 实例吃力、需要按业务域分片或接入 [[SRE/指标/02 指标数据模型与采集——vmagent 与 Prometheus 协议|vmagent 与长期存储]] 的规模边界。

至于值班告警设计，GPU 集群的黄金法则是**严格区分「事件」与「状态」：只让真正需要半夜起来采取行动的异常叫醒值班人员。**

下面这五条核心告警构成了一座 GPU 集群的最低防线，其中涉及增量的阈值请按本集群机型基线核定后启用：

```promql
# 1. 新出现的非白名单 XID 错误（需排除纯影子编号或已知无害项）
sum by (node, gpu, pci_bus_id) (increase(DCGM_EXP_XID_ERRORS_TOTAL{xid!~"^(45|154)$"}[5m])) > 0

# 2. ECC 不可纠正错误（DBE）增量大于 0，零容忍
sum by (node, gpu, pci_bus_id) (increase(DCGM_FI_DEV_ECC_DBE_VOL_TOTAL[5m])) > 0

# 3. 节点可枚举卡数低于预期规格（配合 absent() 检测整机指标断流）
count by (node) (DCGM_FI_DEV_GPU_UTIL_RATIO) < 8

# 4. 温度或功耗降频累计时长占比异常（示例：过去 10m 超过 10% 时间被限频）
rate(DCGM_FI_DEV_THERMAL_VIOLATION_SECONDS_TOTAL[10m]) > 0.1
  or rate(DCGM_FI_DEV_POWER_VIOLATION_SECONDS_TOTAL[10m]) > 0.1

# 5. 同任务、同 rail 内单卡连续偏离中位数（仅在任务运行态下评估）
(
  avg_over_time(DCGM_FI_PROF_SM_UTIL_RATIO{workload="train"}[10m])
  /
  ignoring(gpu, instance) group_left()
  quantile by (job_id, rail) (0.5, avg_over_time(DCGM_FI_PROF_SM_UTIL_RATIO{workload="train"}[10m]))
) < 0.75
```

请留意这五条表达式的共同基因：没有一条依赖僵硬的瞬时绝对值门槛，全部建立在「增量」「消失」「累计占比」或「相对偏离」之上，而且每一条触发之后都能立刻映射到明确动作（取证分型、摘卡换件、cordon 节点、查散热供电或启动慢节点三条证据链；以上具体字段后缀如 `*_VIOLATION_SECONDS_TOTAL`、`DBE_VOL_TOTAL` 随 `dcgm-exporter` 版本略有差异，上线前请对照实际 `/metrics` 输出校验）。

相反，下面三条看似「贴心」的告警，我建议你从第一天起就果断删掉：

- 单点 `GPU_UTIL` 低于某阈值：任务间隙、排队等待和单卡小任务都属正常态，而且数据供给不足时它反而虚高，方向本身就是错的。
- 单次显存占用接近 100%：PyTorch 的 caching allocator 主动预留大块显存池是正常行为，真正需要告警的是分配失败，而不是水位贴近上限。
- 单次温度瞬时尖峰：采样窗口内的短暂毛刺往往会自行回落，按尖峰告警等于按噪音叫醒值班人员，真正该盯的是降频累计时长。

在自动化处置的边界上，我们必须守住一条和普通无状态服务截然相反的克制原则：像自动 `cordon` 节点、给节点打上不可调度污点、通过设备黑名单把单张问题卡从可分配清单里摘掉，以及向值班群发送带 PCI 地址与证据快照链接的告警通知，这些动作既可逆又不会伤及在跑任务，非常适合交给自动化控制器完成。

相反，自动重启整台节点、自动执行 GPU reset，以及更激进的批量驱逐，会瞬间打断这台节点上正在运行的全部分布式训练任务，其连带损失取决于各作业距离上一次 checkpoint 已经跑了多久；至于硬件换卡或主板返修，本身就处于软件自动化范围之外。因此破坏性恢复动作必须止步于「隔离并通知」，交给人工确认或具备检查点感知的编排系统（这部分自愈架构会在 [[云原生/AI算力集群工程/09 稳定性治理——掉卡、坏节点与自愈|稳定性治理]] 中详细展开）。同时别忘了把 `journald` 里的内核日志实时投递到节点之外的集中日志存储里，否则一旦节点本地系统盘彻底损坏或者被运维误重装，之前辛苦保留下来的持久化 `XID` 记录同样会跟着一块儿蒸发。

最后，我为你复盘四个线上反复重演的经典反例，以及这套体系必须坦诚面对的四条能力边界。

第一个反例是拿 `nvidia-smi` 上的 `util` 百分比判断忙闲：它与 `DCGM_FI_DEV_GPU_UTIL_RATIO` 同源，只回答「有没有 kernel」，拿它看忙闲既会在数据饥饿时被骗，又会在多租户混跑时把账算混。

第二个反例是在容器日志里拼命找 `XID`：最有价值的黄金 10 分钟全花在翻 `kubectl logs` 上，等想起来切到宿主机查 `dmesg` 时，环形缓冲区早已被刷屏顶掉或者节点已经被重启了——唯一解法是在集群交付阶段就把 `journald` 持久化和节点级日志采集配到位。

第三个反例是给单次 `util` 低挂报警：上线第一周产出几百条噪音，第二周值班群把它静音，第三周团队顺手把同一通道里的真 `DBE` 告警也忽略了——判断一条告警该不该存在的唯一标尺是「收到它的人立刻能做什么动作」。

第四个反例是盲目升级 `dcgm-exporter` 导致告警静默失效：字段改名后查询返回空集而不是 `0`，看板一片安静极易让人产生「最近集群很稳」的错觉，必须靠 `absent()` 自检规则防住。

而关于这套可观测体系的能力边界，在落地之前也要向团队说透：第一，DCGM 采不到具体哪个 kernel 写得慢、哪一行算子没用上 Tensor Core，算子级剖析必须交给 Nsight；第二，NVLink 与 PCIe 计数器只看得到端侧有没有重传，看不到交换机内部拥塞和 PFC 风暴，跨机网络因果必须交给 RDMA 观测栈；第三，在多进程混跑整卡上它无法给出精确的租户归因；第四，不同硬件代际支持的 PROF 字段与行重映射特性各不相同，跨代际复用看板时必须把「字段缺失」当成一种显式状态，而不是偷偷填成 `0`。

**说到底，GPU 可观测体系真正的分水岭，从来不是你往仪表盘里塞了多少冷门计数器，而是两件看似朴素却极难坚持的事：内核日志里的原始证据有没有完好留下来，以及告警通道有没有被低价值噪音毁掉。**

## 总结

在今天这篇文章中，我为你详细讲解了 GPU / xPU 集群可观测体系从底层硬件差异到工程部署落地的完整方法，把「卡坏了」「卡在偷懒」与「某台节点在拖后腿」这三类容易混为一谈的问题彻底拆解开来。

我们先从采样粒度、显存池化残留、宿主内核 `XID` 日志和探针隐形的降级态四个结构性差别出发，解释了为什么把 CPU 监控思路原样搬到 GPU 上一定会失真。接着我们拆开了 `nv-hostengine`、`dcgmi` 与 `dcgm-exporter` 三组件分工，梳理了六组核心指标、`GPU_UTIL` 与 `SM_UTIL_RATIO`、`TENSOR_UTIL_RATIO` 在训练时间轴上的语义背离，以及 `dcgm-exporter` 4.9.0 字段改名陷阱和 `absent()` 防静默自检机制。

随后我们围绕宿主机 `journald` 持久化与离机留档、`NVRM: Xid` 与 `Xid 154` 恢复动作，建立了按处置终点划分的四型分型、ECC `Volatile / Aggregate` 双域与 `Dynamic Page Retirement`、`Remapped Rows` 的演化判据，以及「先取证再隔离、保住其余七张健康卡」的六段处置流程。最后我们通过同步训练 64 rank 木桶算例引出了借助 NCCL / flight recorder 时间分布、同拓扑横向对比、`lspci` 链路降级核验与链路重传计数的三条慢节点证据链，并落实了三层采集架构、容量估算、五条核心告警、自动化恢复边界与四个典型反例。

有了可信的指标、完整留档的内核日志和清晰的分型判据，我们就等于给集群装上了一双看得透降级态的眼睛，也把故障处置从「凭经验猜哪张卡坏了」推进到了「用证据链收敛到具体物理地址与恢复边界」。而在下一篇文章中，我们将顺着这双眼睛看到的异常信号继续往前走一步，深入拆解掉卡、坏节点与集群自愈的自动化边界与工程实践。

## 参考资料

1. NVIDIA. *Xid Errors & Analyzing Xid Errors with the Xid Catalog*: https://docs.nvidia.com/deploy/xid-errors/latest/analyzing-xid-catalog.html
2. NVIDIA. *NVIDIA GPU Memory Error Management*（行重映射与 ECC 错误隔离）: https://docs.nvidia.com/deploy/a100-gpu-mem-error-mgmt/index.html
3. NVIDIA. *Dynamic Page Retirement*（更早架构页退役机制）: https://docs.nvidia.com/deploy/dynamic-page-retirement/index.html
4. NVIDIA. *DCGM Documentation & Field Identifiers*: https://docs.nvidia.com/datacenter/dcgm/latest/reference/field-identifiers.html
5. NVIDIA. *DCGM Exporter Metrics & CLI Reference*（字段改名与 `--collect-interval`）: https://docs.nvidia.com/datacenter/dcgm/latest/reference/dcgm-exporter-metrics.html
6. NVIDIA. *GPU Operator Release Notes*（exporter 版本与命名变化）: https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/release-notes.html
7. NVIDIA. *NCCL User Guide*（集合通信调试变量与拓扑说明）: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/index.html
8. PyTorch. *ProcessGroupNCCL Environment Variables*（flight recorder 相关配置）: https://pytorch.org/docs/stable/torch_nccl_environment_variables.html
