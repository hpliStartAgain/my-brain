---
title: "15 JVM 性能观测——JFR、JMX 与 async-profiler"
date: 2026-12-21
tags: [Java, JVM, 性能优化, 可观测性]
keywords: [JFR, JMX, async-profiler, NMT, 火焰图, 全栈时间线, 原生内存追踪]
aliases: [JVM 性能观测, JFR 实战, async-profiler, JVM 观测工具]
---

# 15 JVM 性能观测——JFR、JMX 与 async-profiler

**摘要：**

操作系统层面的工具能告诉你 JVM 进程占了多少 CPU、读了多少磁盘、RSS 涨到了多少，却很难回答这些数字在 Java 运行时里意味着什么：满载的线程可能是业务线程、GC 线程或 JIT 编译线程，RSS 增长可能来自堆、元空间、线程栈、直接内存或本地库。本文沿着**语义鸿沟**这条主线，梳理 JVM 原生观测工具的拼图：JFR 的事件模型、低开销原理、录制与转储、自定义事件与时间线对齐；JMX 的 MBean 体系、jcmd 命令、JMX Exporter 接入与指标误读；async-profiler 基于 perf 事件与 AsyncGetCallTrace 的采样机制，以及 CPU、分配、锁、wall 与原生内存模式的解读；NMT 对堆外内存的分类追踪与容器内存画像。最后把 JVM 工具放回 OS 工具链，讨论 perf、eBPF 与 cgroup 指标如何与 JVM 证据按同一时间轴拼接，并给出生产观测基线与边界反例。

---

## 第 1 章 语义鸿沟：OS 观测为什么看不进 JVM

### 1.1 进程外壳与运行时内脏

在操作系统眼中，JVM 进程与一个 C 写的缓存服务没有本质差别：它拥有 PID，有一组轻量级进程即线程，有一块虚拟地址空间，打开了一组文件描述符，并通过系统调用完成磁盘与网络 I/O。`proc`、`perf`、eBPF 与 cgroup 这些工具擅长回答进程外壳层面的事实：某个线程在 CPU 上消耗了多少时间、某个系统调用阻塞了多久、进程的 RSS 与 Page Cache 占用了多少内存、cgroup 配额触发了多少次限流。这些事实真实且必要，但它们只说明进程「做了什么」，无法自动回答 JVM 内部「为什么这样做」。

操作系统看到的地址空间是一段段匿名映射与文件映射，看不到堆、元空间、线程栈、Code Cache 与直接内存之间的边界；操作系统看到的线程是一个个调度实体，看不到哪个线程正在执行 GC、哪个线程在等锁、哪个线程在 JIT 编译队列里等待；操作系统看到的 CPU 采样地址是一串指令指针，如果不经过 JVM 符号化，就只是一串十六进制数。这些差异可以概括为一个词：**语义鸿沟**。它并非工具的缺陷，而是 JVM 这层抽象必然付出的代价。

> [!info] 核心概念：语义鸿沟
> OS 观测的是进程、线程、内存页等 OS 概念，JVM 内部运行的是对象、堆区域、JIT 代码、锁记录等运行时概念，两层不存在一一对应；一个线程在不同时刻执行不同的 Java 方法，一次「线程暂停」在 OS 看来只是调度等待，在 JVM 内部却可能对应 safepoint 握手或 GC 阶段。跨越鸿沟必须依赖 JVM 暴露的事件、指标与采样接口。

### 1.2 三类翻译错误

语义鸿沟在日常排查中最常见的表现是**三类翻译错误**，每一类都会直接把排查方向带偏。

第一类错误是把「线程忙」翻译成「业务忙」。OS 层看到一个线程占满 CPU 核，只能说明它正在执行指令，无法判断它属于业务线程池、GC 线程、JIT 编译线程还是框架后台线程。并发标记期间的 GC 线程、流量洪峰后的 JIT 编译线程都会持续消耗 CPU，在 OS 指标里与业务计算没有区别。用 `jcmd <pid> Thread.print` 查看线程名与栈顶，或打开 JFR 的线程、GC、编译事件，才能给 OS 线程打上 JVM 语义标签，判断 CPU 是被谁消耗的。

第二类错误是把「内存涨」翻译成「堆泄漏」。RSS 增长可能来自 Java 堆、元空间、线程栈、直接内存、Code Cache、JIT 编译器结构、GC 元数据，也可能来自 JNI 本地库或 glibc 分配器碎片；只盯堆使用率与 GC 后存活对象，会漏掉堆外部分造成的容器 OOM，`-Xmx` 远未用满而容器被 `Exit Code 137` 杀掉正是典型后果。[[Java/JVM/13 JVM 内存问题实战——OOM、内存泄漏与堆外内存]] 已经系统整理过堆内泄漏的判定，本文第 5 章会把视角转向堆外，用 NMT 把「内存去哪了」变成分类账。

第三类错误是把「暂停」翻译成「GC 停顿」。偏向锁撤销、去优化、线程栈转储、某些诊断命令都会发起 safepoint 请求，要求所有应用线程到达安全点后才能继续执行；GC 日志只记录 GC 自身的停顿，发生在 GC 之前、等待线程到达安全点的时间（Time To Safepoint，TTSP）不在 GC 日志里，需要 `-Xlog:safepoint` 才能看到。把长尾延迟全部归因于 GC，常见的后果是反复调参甚至更换收集器，而真正的暂停来源仍然存在。safepoint 机制的细节可参见 [[04 垃圾回收基础——可达性分析、安全点与安全区域]]，去优化如何触发安全点可参见 [[Java/JVM/12 JIT 编译与逃逸分析——从解释执行到本地代码]]。

三类错误的共同根源是 OS 观测与 JVM 观测回答着不同层次的问题。可落地的归因顺序是先看时间窗口与资源曲线，再问运行时语义，最后回到应用代码与配置；这需要一套能在生产环境常开、开销可控的观测装备，而不是每次出事都临时装上重型剖析器。

### 1.3 JVM 观测工具全景

JVM 生态的观测工具可以按「数据形态」与「使用方式」分为事件录制、指标快照、采样剖析、内存追踪、对象与线程快照、文本日志，下表给出便于选型的横向对比。表中的开销为工程经验与官方目标的量级参考，实际数值取决于事件配置、采样频率、线程数与负载形态。

| 类别 | 代表工具 | 观测维度 | 典型开销 | 适合的使用方式 |
| :--- | :--- | :--- | :--- | :--- |
| 事件录制 | JFR | GC、线程、锁、分配、编译、类加载、I/O | default 配置通常低于 1%，profile 配置更高 | 常驻黑匣子，问题窗口内切换高强度配置 |
| 指标快照 | JMX、jcmd | 堆、GC 计数、线程数、类加载、直接内存 | 低，但个别属性读取会触发停顿 | 接入时序数据库，15-30 秒抓取一次 |
| 采样剖析 | async-profiler | CPU、分配、锁、wall、原生内存、硬件事件 | 通常 1%-3%，随频率与模式变化 | 短期现场剖析，生成火焰图与 JFR |
| 采样剖析 | perf 与 JVM 符号辅助 | CPU 热点、内核栈、硬件事件 | 1%-3% | OS 视角的 CPU 与微架构分析 |
| 内存追踪 | NMT | 堆外内存按 JVM 组件分类 | 可观，summary 低于 detail | 怀疑堆外泄漏时临时开启，配合 baseline 与 diff |
| 文本事件流 | 统一日志 `-Xlog` | GC、safepoint、类加载、编译、JIT 日志 | 极低 | 常驻基线，配合日志采集与解析 |

本文聚焦 JFR、JMX、async-profiler 与 NMT。统一日志与 GC 日志在 [[Java/JVM/14 GC 调优实战——日志分析、参数调优与选型指南]] 中已经展开，堆转储与对象直方图在 [[Java/JVM/13 JVM 内存问题实战——OOM、内存泄漏与堆外内存]] 中有完整流程。

把这张表放回本章主题：JMX 是 JVM 层的计数器快照，JFR 是事件流意义上的追踪与采样，async-profiler 提供更高分辨率的现场采样，NMT 提供内存分配的分类账。下图概括两层之间的对应与断裂，右侧的工具是跨越鸿沟的入口。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph OS["OS 层观测概念"]
        O1["进程 PID 与线程 TID"]
        O2["虚拟内存页与 RSS"]
        O3["文件描述符与 socket"]
        O4["CPU 采样指令地址"]
    end
    subgraph JVM["JVM 运行时概念"]
        J1["业务线程、GC 线程、编译线程"]
        J2["堆、元空间、线程栈、直接内存"]
        J3["类加载器、字节码与 JIT 代码"]
        J4["锁对象、safepoint 与去优化"]
    end
    O1 -.->|"线程状态需要 JVM 语义标签"| J1
    O2 -.->|"地址空间需要按组件分类"| J2
    O3 -.->|"系统调用需要映射到 Java 调用栈"| J3
    O4 -.->|"指令地址需要 JIT 符号化"| J4
    J1 --> T["JFR / JMX / async-profiler / NMT"]
    J2 --> T
    J3 --> T
    J4 --> T
    T --> Q["把症状与运行时语义配对归因"]
```

---

## 第 2 章 JFR：常驻运行的黑匣子

### 2.1 从商业特性到 JDK 基础设施

JFR（Java Flight Recorder，Java 飞行记录器）的技术血统可以追溯到 JRockit Flight Recorder。Oracle 收购 BEA 后把它带入 HotSpot，在 JDK 7 时代以商业特性提供，JDK 8 仍需商业授权；2018 年 9 月 JDK 11 发布，JEP 328 把 JFR 开源并整合进 OpenJDK，JEP 331 引入低开销的堆分配采样，JFR 由此成为每个开发者都能开启的运行时基础设施。2020 年 JDK 14 的 JEP 349 增加事件流 API；JDK 21 在 `jfr` 命令行工具中加入 `view` 子命令，把常用聚合分析搬到了终端。

JFR 的设计目标是以足够低的开销持续记录 JVM 与 JDK 库产生的结构化事件，使它在生产环境可以长期开启，出问题后能回放故障窗口。它是内建在 JVM 里的「黑匣子」：事件按类别、阈值、采样策略写入缓冲区，达到时间或大小限制后滚动覆盖。与飞机黑匣子记录固定通道参数不同，JFR 记录的是可配置的事件集合，开启哪些事件、以多高频率记录，决定它的价值与开销。

### 2.2 事件模型与录制语义

JFR 的最小数据单位是事件（Event）。每个事件类型由名称、类别、标签、字段、阈值与栈深等元数据描述，实例携带时间戳、持续时间、线程信息与字段值。事件分为**瞬时事件**与**持续时间事件**：前者记录某一刻发生的事实，譬如类加载、异常抛出、GC 开始；后者记录区间，譬如 GC 停顿、锁等待、socket 读写、业务埋点。持续时间事件可以附带调用栈，这是 JFR 用于 CPU 与锁分析的基础。

按观测维度，JFR 的标准事件可以归为几组。下表列出排查中最常用的事件及其用途，事件名称以 `jdk.` 域为准，具体可用事件与字段会随 JDK 版本增加，可以用 `jfr metadata` 查看当前 JDK 的事件清单。

| 事件类别 | 典型事件 | 观测内容 | 典型排查用途 |
| :--- | :--- | :--- | :--- |
| GC 与堆 | `jdk.GarbageCollection`、`jdk.GCPhasePause`、`jdk.GCHeapSummary` | 每次回收的类型、停顿阶段、堆前后占用 | GC 频率、停顿分布、回收效率 |
| 锁与阻塞 | `jdk.JavaMonitorEnter`、`jdk.JavaMonitorWait`、`jdk.ThreadPark` | 进入 monitor 的等待、对象等待、线程 park | 锁竞争、线程池队列阻塞、AQS 等待 |
| 执行采样 | `jdk.ExecutionSample`、`jdk.NativeMethodSample` | 周期性线程栈采样 | CPU 热点、Java 与原生方法分布 |
| 分配采样 | `jdk.ObjectAllocationSample` | 按采样策略记录分配类型与调用栈 | 分配热点、GC 压力来源 |
| I/O | `jdk.FileRead`、`jdk.FileWrite`、`jdk.SocketRead`、`jdk.SocketWrite` | 文件与 socket 读写事件及耗时 | 哪个文件、哪个连接、哪段调用栈在慢 |

事件是否记录由设置文件中的启用状态、阈值与采样策略共同控制。高频事件通常采样记录：`jdk.ExecutionSample` 按固定周期采样线程栈，`jdk.ObjectAllocationSample` 按采样与节流策略记录分配，具体周期与上限以当前 JDK 的 `.jfc` 为准；I/O 事件接近全量，默认配置通常不开启，排查时应使用自定义设置短期打开。阈值是另一个开关：持续时间事件可以设置「短于某时长就不记录」，短事件虽然执行了埋点代码，但不写入缓冲区，也不产生磁盘与解析开销。

### 2.3 低开销从何而来

JFR 能把开销压到「可以常开」的量级，靠的是三项设计。第一项是**线程本地缓冲区**：每个线程拥有自己的事件缓冲，事件写入先落到线程本地，不与其他线程争抢锁；本地缓冲写满后批量提交到全局块仓库，JVM 还会按周期刷入磁盘仓库。第二项是**事件点预埋**：事件记录代码由 JVM 与 JDK 库开发者在关键路径上预先写好，启用时走一段优化分支，禁用时只多一次状态判断，不需要动态插桩。第三项是**采样、节流与阈值**：高频事件不追求全量，执行采样按周期抽栈，分配采样按字节或速率节流，持续时间事件按阈值过滤。

三项设计对应三个工程直觉：无锁写入避免竞争，预埋避免插桩成本，采样避免数据爆炸。JFR 的开销不取决于「JVM 里发生了多少事」，而取决于「事件配置允许多少事被记录」。这也说明不能简单说「JFR 开销是 1%」：官方在 SPECjbb2015 等基准中给出的目标是默认配置不超过 1%，但 profile 配置会打开执行采样、分配采样与更多锁事件，开销随线程活跃度与分配速率上涨；若自定义配置开启全量文件读写事件，高 I/O 应用中开销还会继续上升。

下图概括 JFR 从事件产生到分析消费的路径：线程本地缓冲、块仓库与 `.jfr` 文件构成环形记录流水线，右侧三种消费方式分别对应命令行、图形界面与程序化事件流。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph SRC["事件源"]
        E1["GC 与堆事件"]
        E2["JIT 编译与类加载事件"]
        E3["锁、park 与线程事件"]
        E4["执行采样与分配采样"]
        E5["业务自定义事件"]
    end
    subgraph BUF["JFR 内部缓冲"]
        TLB["线程本地缓冲"]
        REPO["全局块仓库（chunk）"]
    end
    E1 --> TLB
    E2 --> TLB
    E3 --> TLB
    E4 --> TLB
    E5 --> TLB
    TLB -->|"本地缓冲写满后批量提交"| REPO
    REPO -->|"按时间与大小滚动"| CHUNK[".jfr 录制文件"]
    CHUNK --> CLI["jfr print / summary / view"]
    CHUNK --> JMC["JDK Mission Control"]
    CHUNK --> API["FlightRecorder 与事件流 API"]
```

### 2.4 开启、转储与配置

JFR 的开启方式分三类，对应启动时录制、运行中开启与运行中转储；生产常用「启动时低开销持续录制 + 运行中按需高强度录制」。

```bash
# 启动时开启持续录制：default 配置，限制磁盘占用，退出时落盘
java -XX:StartFlightRecording=name=base,settings=default,maxsize=512m,filename=/var/log/app/flight.jfr,dumponexit=true -jar app.jar

# 运行中开启一段高强度录制，不打断已有的 base 录制
jcmd <pid> JFR.start name=profile duration=60s settings=profile filename=/tmp/profile.jfr

# 从已有录制中转储最近一段时间的数据
jcmd <pid> JFR.dump name=base filename=/tmp/dump.jfr

# 查看当前 JVM 中有哪些录制在运行
jcmd <pid> JFR.check

# 停止某个录制
jcmd <pid> JFR.stop name=profile
```

`settings` 参数选择事件配置模板，JDK 自带 `default.jfc` 与 `profile.jfc`，也可以用 `jfr configure` 生成自定义 `.jfc` 文件并通过绝对路径引用；开销是量级参考，必须结合自身负载评估。

| 配置 | 事件范围 | 相对开销 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `default` | 核心 GC、类加载、线程、运行时事件，采样较保守 | 较低，官方目标为 1% 以内 | 生产常驻，作为黑匣子兜底 |
| `profile` | 在 default 基础上启用执行采样、分配采样、锁事件等 | 明显高于 default，随负载变化 | 问题窗口内短期采集，排查完关闭 |
| 自定义 `.jfc` | 按事件逐项开关、设置阈值与周期 | 取决于启用了哪些事件 | I/O、异常、特定业务事件等定向观测 |

生产配置有三个容易漏掉的细节：`maxsize` 与 `maxage` 不设上限时长时间录制可能写满磁盘，设了上限则要接受历史窗口被覆盖；`dumponexit=true` 让进程退出时把录制落盘；崩溃恢复依赖仓库目录里的块文件，需要确认位置并了解 `jfr assemble` 的用法。配置上线前应演练「杀掉进程后能否拿到可用录制」。

### 2.5 假设驱动的分析工作流

拿到 `.jfr` 文件后，效率最高的做法是带着**假设驱动**的思路过滤事件。下表给出几类常见问题与事件的对应关系。

| 假设 | 优先查看的事件 | 重点看什么 |
| :--- | :--- | :--- |
| GC 压力 | `jdk.GarbageCollection`、`jdk.GCPhasePause` | 停顿分布、回收前后堆占用、GC 频率与回收量 |
| 锁竞争 | `jdk.JavaMonitorEnter`、`jdk.ThreadPark` | 等待时长 Top、竞争对象、持锁线程与调用栈 |
| CPU 热点 | `jdk.ExecutionSample` | 方法级采样占比、Java 与原生帧分布 |
| 分配热点 | `jdk.ObjectAllocationSample` | 分配类型、分配字节总量、调用栈 |
| I/O 慢 | `jdk.FileRead`、`jdk.FileWrite`、`jdk.SocketRead`、`jdk.SocketWrite` | 慢操作的目标文件或连接、耗时分布 |

命令行工具 `jfr` 适合在只能 SSH 的生产机上做初步分析。`jfr summary` 给出事件数量、时间范围与文件大小，能快速判断录制是否覆盖故障窗口；`jfr print` 支持按事件名、类别、线程过滤与多种输出格式，配合 `jq` 可以做聚合；JDK 21 之后的 `jfr view` 提供内置聚合视图，可直接查看热点方法、GC 概要、safepoint 等视图，具体列表以 `jfr view all-views` 或 `jfr --help view` 为准。

```bash
# 先看录制概要与事件统计，确认时间窗口
jfr summary /tmp/dump.jfr

# 只提取 GC 事件，控制栈深度，避免输出过长
jfr print --events jdk.GarbageCollection --stack-depth 8 /tmp/dump.jfr

# 输出 JSON 供后续脚本过滤
jfr print --events jdk.JavaMonitorEnter --json /tmp/dump.jfr > monitor.json

# JDK 21+：用内置视图做快速聚合
jfr view hot-methods /tmp/dump.jfr
jfr view gc /tmp/dump.jfr
```

当问题需要多事件交叉定位时，JDK Mission Control 更顺手：它把 GC 停顿、执行采样、锁等待与自定义事件放到同一条时间线上，支持事件过滤、直方图与火焰图视图，价值在于处理「多个事件在同一时间窗口里如何相互影响」这类归因问题。把录制文件带出生产环境前还应脱敏：JFR 事件可能包含线程名、类名、文件路径、socket 地址与业务字段，JDK 21 的 `jfr scrub` 可以按事件、类别、线程过滤录制内容。

### 2.6 自定义事件与业务语义

JFR 的标准事件覆盖 JVM 内部，但性能问题的最后一公里往往落在业务语义上：这次请求处理了多久、这个批次扫描了多少条数据、这个订单走了哪个分支。自定义事件（Custom Event）允许应用把这些语义写进同一条事件流，用与 GC、锁事件相同的时间轴回放。定义事件类型只需继承 `jdk.jfr.Event` 并标注元数据，下面的示例记录订单处理耗时与金额档位。

```java
@Name("com.example.OrderProcessing")
@Label("订单处理")
@Category("Business")
@Threshold("10 ms")
public class OrderProcessingEvent extends jdk.jfr.Event {
    @Label("订单 ID")
    String orderId;

    @Label("金额档位")
    String amountTier;
}

// 在业务边界埋点：每个请求一个事件，事件结束按阈值决定是否提交
OrderProcessingEvent event = new OrderProcessingEvent();
event.orderId = order.getId();
event.amountTier = order.getAmount() > 10000 ? "LARGE" : "NORMAL";
event.begin();
try {
    processOrder(order);
} finally {
    event.end();
    if (event.shouldCommit()) {
        event.commit();
    }
}
```

使用自定义事件有三条纪律：埋点放在业务边界而不是循环内部，每个请求一个事件开销可以忽略，循环里每个元素一个事件会让事件量随数据规模爆炸；善用阈值与 `shouldCommit()`，只关心慢请求时设置阈值；明确事件字段的语义与敏感级别，事件名、字段名与标签会成为团队共享的观测契约。自定义事件的价值是把「业务请求」与「JVM 内部事件」放进同一条时间线，从慢请求出发即可下钻到 GC 停顿、锁等待、分配高峰与 I/O 事件。

### 2.7 全栈时间线的对齐基础

跨层分析的前提是**时间线对齐**。JFR 事件同时携带绝对时间与持续时间，底层基于 JVM 的单调时钟推进；在 Linux 上，HotSpot 的单调时钟通常来自 `CLOCK_MONOTONIC`，与 `perf`、eBPF、`-Xlog` 的 uptime 时间戳同源，同一台机器上做窗口对齐通常可达毫秒级。对齐之前需要核对时钟源是否一致、系统是否发生过 NTP 跳变、日志与录制文件的时区与格式是否统一。

跨机器对齐更复杂。JFR 导出到挂钟时间后依赖主机时钟，各主机 NTP 偏移不同会让同一时刻的事件错位数百毫秒甚至更多；稳妥的做法是以同一台主机上的单调时钟为主锚点，把跨机器挂钟时间当作粗粒度参考，并结合 Trace ID 关联不同层的证据。

至此，JFR 解决了「持续记录运行时事件」的问题，但它记录的是事件流而非当前值。值班时想知道「现在堆用了多少、线程有多少、GC 计数涨得快不快」，需要另一类工具：以 JMX 与 jcmd 为代表的指标快照层。

---

## 第 3 章 JMX 与 jcmd：指标快照层

### 3.1 MBean 模型与核心指标

JMX（Java Management Extensions）从 Java 5 起进入 JDK 标准库，早期主要用于应用服务器管理，后来成为 JVM 与中间件暴露运行时指标的标准方式。它的核心概念是 MBean（Managed Bean）：注册到平台 MBeanServer 的 Java 对象，通过 `ObjectName` 标识，对外暴露属性（Attribute）、操作（Operation）与通知（Notification）。MXBean 是 MBean 的简化形式，把 Java 类型映射为开放类型，适合跨进程暴露监控数据；JVM 平台的 MXBean 覆盖内存、GC、线程、类加载、编译器与操作系统等维度。

下表列出性能排查中最常用的平台 MBean。通过 `jcmd <pid> PerfCounter.print`、`jconsole`、JMX 客户端或 JMX Exporter 都能读取这些属性；个别新增属性与字段需要以目标 JDK 的 MBean 列表为准。

| MBean | 观测内容 | 关键属性 |
| :--- | :--- | :--- |
| `java.lang:type=Memory` | 堆与非堆内存使用 | `HeapMemoryUsage`、`NonHeapMemoryUsage` |
| `java.lang:type=GarbageCollector` | GC 次数与累计耗时 | `CollectionCount`、`CollectionTime`、`LastGcInfo` |
| `java.lang:type=Threading` | 线程数量与状态 | `ThreadCount`、`DaemonThreadCount`、`PeakThreadCount`、`TotalStartedThreadCount` |
| `java.lang:type=OperatingSystem` | 进程与系统 CPU、内存 | `ProcessCpuLoad`、`SystemCpuLoad`、`ProcessCpuTime`、`AvailableProcessors` |
| `java.nio:type=BufferPool` | 直接内存池 | `Count`、`MemoryUsed`、`TotalCapacity` |

这些属性大多读取成本很低，但有几个例外。`HeapMemoryUsage` 是包含 `used`、`committed`、`max`、`init` 的复合值，读取它本身不触发停顿；`LastGcInfo` 记录最近一次 GC 的阶段与内存变化，适合故障后取快照，但部分实现需要持有内部锁。与线程相关的属性则要警惕：`ThreadCount` 只是计数器，读取几乎免费；线程栈相关操作需要遍历线程栈，成本与线程数、栈深度成正比。

### 3.2 jcmd：统一诊断入口

`jcmd` 是 JDK 7 引入的统一诊断命令入口，把过去分散在 `jmap`、`jstack`、`jinfo` 中的能力收拢到一个命令之下，也是 JDK 新增诊断能力的扩展点。它不依赖远程端口、不需要额外安装 agent，只要能 attach 到目标 JVM，就能在本地读取状态、触发录制或导出快照。下表列出常用子命令及其观测用途。

| 子命令 | 观测内容 | 使用注意 |
| :--- | :--- | :--- |
| `jcmd <pid> VM.flags` | 当前生效的 JVM 参数 | 核对参数是否真的生效，开销很低 |
| `jcmd <pid> VM.uptime` | JVM 运行时长 | 判断是否处于启动预热期，开销很低 |
| `jcmd <pid> GC.class_histogram` | 对象直方图 | 需要停顿，堆越大越明显，避免高频调用 |
| `jcmd <pid> GC.heap_dump` | 全堆转储 | 长时间停顿与磁盘占用，只在低峰或保留现场时使用 |
| `jcmd <pid> Thread.print` | 全线程栈与锁信息 | 产生短暂停顿，用于现场锁与线程分析 |
| `jcmd <pid> PerfCounter.print` | HotSpot 性能计数器 | 读取快速，适合看 JVM 内部计数 |
| `jcmd <pid> VM.native_memory summary` | NMT 摘要 | 需要启动时开启 NMT，详见第 5 章 |
| `jcmd <pid> JFR.start` / `JFR.dump` / `JFR.check` | 运行时录制控制 | 按需开启或转储录制，见第 2 章 |

使用 `jcmd` 的第一条纪律是区分**低开销只读命令**与**会触发停顿的命令**。`VM.flags`、`VM.uptime`、`PerfCounter.print` 只读取内存状态，可以在生产随时执行；`GC.class_histogram`、`GC.heap_dump`、`Thread.print` 需要让线程停在安全位置或遍历堆，线程数多、堆容量大的应用会产生可感知停顿。把带停顿的命令放进高频监控脚本，等于给生产系统加了一个周期性抖动源；正确做法是监控走 JMX Exporter，诊断时才手动执行。

第二条纪律是理解 attach 的边界。`jcmd` 依赖 attach 机制，需要与目标进程同用户或具备足够权限，在容器中必须与目标 JVM 处于同一个 PID 命名空间；从宿主机直接对容器内 PID 执行 `jcmd` 通常会失败，需要进入容器执行，或通过 JMX 远程接口与导出端点采集。在镜像中保留与运行时同版本的 JDK 工具，或在部署体系中预置可用的诊断入口，是故障现场能动手的前提。

### 3.3 JMX Exporter 与 Prometheus

生产环境的持续监控通常把 JMX 属性转成 Prometheus 指标。常见做法是把 Prometheus JMX Exporter 的 javaagent 挂到目标 JVM 上，由它在进程内读取 MBean 并暴露 HTTP 端点，Prometheus 定时抓取。相比打开远程 JMX 端口，javaagent 方式不引入额外网络监听与认证配置；只有需要交互式连接 `jconsole` 或 JMC 时，才开启远程 JMX 并在用完后关闭。

最小化的 JMX Exporter 配置应只抓取真正需要的指标：全量规则会暴露大量低价值指标，既增加抓取与存储成本，也让仪表盘难以聚焦。下面的示例只保留堆使用、GC 计数、线程数与进程 CPU 四个核心维度；属性名大小写与 ObjectName 结构必须与目标 JDK 对齐，上线前先用 `/metrics` 核对实际指标名与标签。

```yaml
lowercaseOutputName: true
rules:
  - pattern: 'java.lang<type=Memory><HeapMemoryUsage>Used'
    name: jvm_memory_heap_used_bytes
  - pattern: 'java.lang<type=Memory><HeapMemoryUsage>Committed'
    name: jvm_memory_heap_committed_bytes
  - pattern: 'java.lang<type=GarbageCollector, name=(.+)><>CollectionCount'
    name: jvm_gc_collection_count_total
    labels:
      collector: "$1"
  - pattern: 'java.lang<type=GarbageCollector, name=(.+)><>CollectionTime'
    name: jvm_gc_collection_time_ms_total
    labels:
      collector: "$1"
  - pattern: 'java.lang<type=Threading><>ThreadCount'
    name: jvm_threads_current
  - pattern: 'java.lang<type=OperatingSystem><>ProcessCpuLoad'
    name: jvm_process_cpu_load
```

采集频率与内容共同决定 JMX 采样的开销。堆、GC 计数、线程数这类属性读取便宜，15-30 秒抓取一次对应用几乎无影响；线程栈、死锁检测、部分 GC 详情属性读取昂贵，不应放进高频抓取。配置里可以用 `includeObjectNames` 或精确规则限制暴露范围；若需要更细粒度的指标，也可以在应用侧使用 Micrometer 等库直接暴露。指标应覆盖故障模式，而不是覆盖所有可读属性。

下图把 JMX 指标链路与 JFR 事件链路放在一起：JMX 负责持续的趋势与告警，JFR 负责事件级证据，两者通过告警触发与故障窗口形成闭环。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    MBEAN["Platform MBeanServer<br/>Memory / GC / Threading / BufferPool"]
    CLIENT["jcmd / jconsole / JMC<br/>本地或远程客户端"]
    EXP["JMX Exporter<br/>javaagent 进程内读取"]
    PROM["Prometheus<br/>15-30 秒抓取"]
    TSDB["时序数据库与告警"]
    JFR["JFR 录制<br/>事件级证据"]
    OPS["值班分析与根因定位"]
    MBEAN --> CLIENT
    MBEAN --> EXP
    EXP --> PROM
    PROM --> TSDB
    CLIENT --> OPS
    TSDB -->|"趋势异常或阈值触发"| JFR
    JFR --> OPS
```

### 3.4 指标误读与读取开销

拿到指标只是起点，正确解读才决定判断质量。下面四个误读出现频率极高。

堆使用率要看 **GC 后的基线**，而不是当前瞬时值。`HeapMemoryUsage.used` 在两次 GC 之间随分配上升、在 GC 时回落，单看某一时刻的高水位可能只是还没到 GC 时机。更有意义的指标是每次 GC 完成后的存活数据量（譬如 GC 日志中的回收后堆占用，或 `MemoryPool` 的 `CollectionUsage`）；如果基线持续抬升，才说明存在对象晋升后无法回收的趋势。

GC 时间占比要看吞吐影响，而不是只看频率。累计 `CollectionTime` 相对 uptime 的比值持续偏高说明业务线程被 GC 抢占；但频率与占比要合起来看，频繁而极短的 Young GC 与低频但数百毫秒的 Full GC 对 P99 的影响完全不同。更直接的做法是把 GC 日志中的单次停顿分布与业务 P99 对齐，看长尾是否落在 GC 窗口内，[[Java/JVM/14 GC 调优实战——日志分析、参数调优与选型指南]] 中的停顿分布分析方法比只看 GC 次数更接近真实影响。

线程数要看趋势，而不是绝对值。线程数为 300 可能只是线程池的固定配置，从 180 涨到 1100 且不回落才说明线程泄漏；判断时要拉出 `ThreadCount` 与 `TotalStartedThreadCount` 的时间序列，观察斜率与退出速率。类似地，`LoadedClassCount` 持续增长要结合类加载器数量与元空间使用判断，单看类数量容易把正常的动态代理误判为元空间泄漏。

`ProcessCpuLoad` 要与 OS 层指标对照。JMX 的 `ProcessCpuLoad` 表示 JVM 进程自身占用的 CPU 比例，OS 层的 CPU 利用率面向整机或容器配额，两者在容器环境中可能严重背离：宿主机 CPU 被邻居挤占、cgroup 触发限流、CPU steal time 上升时，JVM 进程看起来并不忙，请求延迟却明显恶化。JVM 指标回答「运行时内部怎么样」，OS 与 cgroup 指标回答「运行环境给了多少资源」，两者背离本身就是需要追查的信号。

除了指标语义，**读取行为**本身也带来开销。`Threading` MBean 上，`getThreadInfo`、`dumpAllThreads` 需要获取线程栈，线程数量多时成本显著，且可能让线程停在安全位置；`findDeadlockedThreads` 需要遍历锁等待图，开销随线程与锁数量增长；`GC.class_histogram`、`GC.heap_dump` 与 `Thread.print` 更需要停顿。即便是低开销属性，抓取频率过高、规则过于宽泛时，采集也会占用应用线程与网络带宽。生产环境应把采集配置当作性能配置来管理：默认 15-30 秒抓取核心指标，高开销属性排除在常驻采集之外。

JMX 远程暴露还有一层安全边界。开启远程 JMX 端口相当于在进程里开放一套管理接口，任何能连上端口的客户端都可能读取属性甚至调用 MBean 操作；`authenticate=false` 与 `ssl=false` 的组合在公网或大网段内暴露属于高风险配置。若必须远程连接，应启用认证与 TLS、限制来源网段，并注意 RMI 的双端口问题：远程连接通常使用注册端口与随机的 connector 端口，防火墙只放行注册端口会导致连接失败，需要用 `-Dcom.sun.management.jmxremote.rmi.port` 固定端口，并在 NAT 或容器环境下设置 `-Djava.rmi.server.hostname`。更安全的默认选择是本地 javaagent 暴露 HTTP 端点。

---

## 第 4 章 async-profiler：采样剖析与火焰图

### 4.1 从 safepoint 偏差说起

async-profiler 由 Andrei Pangin 开发并开源，是 JVM 生态中使用最广的采样剖析器之一。它要解决的是传统 JVMTI 剖析器的精度缺陷：许多工具通过 JVMTI 的 `GetStackTrace` 获取线程栈，而该接口要求目标线程处于 safepoint（安全点）。JIT 编译后的紧凑循环可能长时间不经过 safepoint 检查，导致剖析器在这些循环执行期间采不到样，火焰图上表现为占满 CPU 的循环只得到很少采样。这种系统性失真被称为 **safepoint 偏差**（Safepoint Bias）。

async-profiler 的解法是把栈采样拆成两条路径再合并：一条通过 Linux 的 `perf_event_open` 系统调用或在 JVM 内使用定时信号触发采样，另一条调用 HotSpot 内部接口 `AsyncGetCallTrace`（AGCT）在任意位置抓取 Java 调用栈，不要求线程处于 safepoint。原生栈（C/C++ 与 JVM 内部函数）由 perf 事件或栈回溯机制恢复，最终把 Java 帧、JVM 帧、原生帧与内核帧合并成完整调用栈。这样做绕开了 safepoint 偏差，也不需要预先开启 `-XX:+PreserveFramePointer`（该参数本身有额外开销），还不需要解析大型 `perf.data` 中间文件。

传统 JVMTI 剖析器依赖 safepoint 采样与字节码插桩，async-profiler 通过 `AsyncGetCallTrace` 与原生栈回溯绕开了这两者，也能恢复原生与内核帧。

需要说明的是，`AsyncGetCallTrace` 是 JVM 内部接口而非公开稳定 API，async-profiler 需要针对 HotSpot 的实现细节做适配，在非 HotSpot JVM 或裁剪过的 JDK 上能力可能受限。另外，Java 栈的完整性受 `-XX:+DebugNonSafepoints` 影响：未开启时解释执行或非安全点位置的栈帧可能缺失，火焰图会出现断裂或「锯齿」。生产环境准备使用时，建议加上 `-XX:+DebugNonSafepoints`，并确保 `libjvm` 有必要的符号信息。

下图展示 async-profiler 从事件触发到火焰图产出的采样链路：与 JFR 的事件记录不同，这条链路的核心是「定时采样 + 栈合并 + 权重累加」，输出统计意义上的分布，而不是每次事件的完整记录。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    PERF["perf_event_open / 定时信号"] --> SAMPLE["触发采样"]
    SAMPLE --> AGCT["AsyncGetCallTrace<br/>抓取 Java 栈"]
    SAMPLE --> NATIVE["原生栈回溯<br/>C/C++、JVM、内核帧"]
    AGCT --> MERGE["合并 Java 栈与原生栈"]
    NATIVE --> MERGE
    MERGE --> FOLD["栈折叠与权重累加<br/>CPU 时间、分配字节、锁等待"]
    FOLD --> OUT["火焰图 HTML / collapsed / JFR"]
```

### 4.2 采样事件与命令

async-profiler 提供多种采样事件：CPU 模式按 CPU 时间或硬件事件采样，适合定位热点方法；分配模式按 TLAB 与慢路径分配采样，适合找 GC 压力来源；锁模式记录竞争等待的纳秒数；wall 模式按固定周期采样所有线程，无论线程处于运行、睡眠还是阻塞状态；原生内存模式记录 `malloc`、`realloc`、`calloc`、`free`，适合排查 JVM 之外的本地库泄漏。具体参数以 `asprof -e list` 与当前版本文档为准。

| 事件 | 命令参数 | 观测内容 | 权重单位 | 典型用途 |
| :--- | :--- | :--- | :--- | :--- |
| CPU | `-e cpu` | on-CPU 执行采样 | CPU 时间或周期 | CPU 热点、热点方法 |
| 分配 | `-e alloc` 或 `--alloc 2m` | TLAB 与慢路径对象分配 | 分配字节数 | 分配热点、GC 压力 |
| 锁 | `-e lock` 或 `--lock 5ms` | Java monitor 与 ReentrantLock 等待 | 等待纳秒数 | 锁竞争、临界区优化 |
| 挂钟 | `-e wall` | 所有线程的墙钟采样，含等待与睡眠 | 墙钟时间 | 延迟组成、启动耗时 |
| 原生内存 | `-e nativemem` | `malloc`/`free` 等原生分配 | 分配字节数或调用次数 | 本地库泄漏、堆外分配 |

常见命令如下。`asprof` 是较新版本的主命令，早期版本使用 `profiler.sh`；PID 为目标 JVM 进程号，`-d` 指定持续时长，`-f` 指定输出文件，`-t` 按线程视图输出，`-i` 指定采样间隔。多事件同时采样时，只有 JFR 输出格式能保留所有事件类型，组合 `cpu,alloc,lock` 时应输出 `.jfr`。

```bash
# CPU 剖析 30 秒，生成交互式火焰图
asprof -d 30 -e cpu -f /tmp/cpu.html <pid>

# 分配剖析：平均每分配 2MB 采样一次，观察分配热点
asprof -d 30 -e alloc --alloc 2m -f /tmp/alloc.html <pid>

# 锁竞争剖析：只关注等待超过 5ms 的锁
asprof -d 30 -e lock --lock 5ms -f /tmp/lock.html <pid>

# wall 模式配合按线程视图，定位延迟时间花在哪里
asprof -d 60 -e wall -t -i 50ms -f /tmp/wall.html <pid>

# 多事件写入 JFR，后续用 jfr 工具统一分析
asprof -d 60 -e cpu,alloc,lock -f /tmp/profile.jfr <pid>

# 原生内存分配，输出 JFR 后用 jfrconv 做泄漏归因
asprof -d 120 -e nativemem -f /tmp/nativemem.jfr <pid>
```

### 4.3 火焰图的 JVM 读法

**火焰图**把调用栈展开成横向矩形，宽度表示采样权重，纵向表示调用深度。读图规则与 [[Linux/性能工程/04 CPU 性能分析——perf、火焰图与热点定位]] 中一致：宽而平的部分说明函数自身占用高（Self 高），窄而深的部分说明调用链长、每层分摊的权重小（Inclusive 高）；要看热点，先找最宽的块，再向上看调用者、向下看子调用。async-profiler 的火焰图多了几类 JVM 特有的帧：Java 方法与类名、JIT 编译后的方法标记、JVM 内部 C++ 函数、原生库函数与内核函数。

解读 JVM 火焰图时有三个细节。第一，JIT 编译状态会影响栈的形状：解释执行的帧与编译后的帧在栈展开上可能不同，若栈中出现大量解释器帧或缺失帧，先检查 `-XX:+DebugNonSafepoints` 与调试符号。第二，内联（Inlining）会改变火焰图的宽度归属：被内联的方法可能不单独出现在栈上，它的开销被合并到调用者里。第三，采样是统计估计而不是精确计数：低频采样会低估短而频的方法，提高采样频率可以让分布更细，但会增加开销。

**差分火焰图**（Diff Flame Graph）对验证优化效果尤其有用。把优化前后的采样折叠结果对齐，红色表示变热的路径，蓝色表示变冷的路径，可以直观看到优化是否真的移走了瓶颈；若只输出折叠文本（collapsed），可以直接在命令行做聚合与对比。读图时还要带着采样偏差的自觉：CPU 火焰图只覆盖 on-CPU 时间，线程等待锁、I/O、调度的时间完全不可见；一张 CPU 火焰图很「干净」不代表系统没有性能问题，延迟问题往往藏在 off-CPU 的等待里，需要 wall 模式或 OS 层分析补足。

### 4.4 分配与锁剖析

分配剖析（alloc）的权重是分配字节数，不是时间。火焰图上某个调用栈很宽，说明它贡献了大量分配，而不一定说明它慢；它不一定是 CPU 热点，但一定是 GC 压力的来源。async-profiler 的分配采样基于 HotSpot 的 TLAB 回调：对象在新 TLAB 或慢路径分配时采样，权重按 TLAB 大小或对象大小累加，栈顶帧是分配对象的类名。该机制不依赖字节码插桩，也不会破坏逃逸分析与标量替换等 JIT 优化。

解读分配火焰图时，先看总分配速率是否异常，再定位 Top 分配栈，最后逐个追问「这个分配是否必要」。常见的可优化模式包括：循环内重复创建可复用对象、字符串拼接未使用 `StringBuilder`、自动装箱、日志级别未开启时仍然构造消息对象、集合扩容导致的数组复制。分配剖析与 GC 调优的关系在 [[Java/JVM/14 GC 调优实战——日志分析、参数调优与选型指南]] 中有更完整的讨论。

锁剖析（lock）的权重是等待获取锁的纳秒数，栈顶帧是锁对象或 monitor 的类名。解读时重点看两类模式：单一调用栈占据绝大部分等待，属于热点锁，优化方向是缩小临界区、拆分锁或改用无锁结构；等待分散在大量不同调用栈上，通常说明瓶颈在共享资源容量，譬如数据库连接池耗尽导致所有请求都在等连接，此时应扩容资源或调整并发模型。Java 锁剖析与 JFR 的 `jdk.JavaMonitorEnter`、`jdk.ThreadPark` 事件互为印证：火焰图给出栈视角的聚合，JFR 给出时间线视角的单次事件；系统分析可参考 [[Java/并发编程/00 专栏导览|Java 并发编程]] 专栏。

### 4.5 off-CPU 与等待时间

CPU 火焰图看不到等待，延迟问题却常常由等待构成。async-profiler 没有名为 off-CPU 的独立事件，它用 **wall 模式**（`-e wall`）按固定墙钟周期采样所有线程，无论线程正在运行、睡眠还是阻塞，因此 wall 火焰图的权重是墙钟时间，包含 on-CPU 与 off-CPU 两部分。wall 模式最适合配合 `-t` 按线程视图使用：每个线程一条独立的时间分布，能直观看到线程大部分时间卡在哪个调用栈上。

wall 模式的解读陷阱是把「等待」当成「热点」。一个线程在 `Object.wait()` 或 `LockSupport.park()` 上停留很久，会在 wall 火焰图上占据很宽的一块，但这不说明 `wait` 本身有性能问题，只说明线程在等别人唤醒；真正需要追查的是谁持有锁、谁没有及时 notify、上游为什么慢。判断 CPU 热点始终用 `-e cpu`，判断延迟组成用 `-e wall`，两者不要混用结论。

如果 wall 火焰图显示大量时间停在 native 或内核路径，却看不出具体阻塞点，可以联合 OS 层的 off-CPU 分析：eBPF 的 `offcputime` 按内核栈统计线程离开 CPU 后的阻塞时长，`runqlat` 统计等调度的时间，两者与 wall 火焰图的时间窗口对齐后，可以把「等待」拆成锁等待、I/O 等待、调度延迟与网络等待。[[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析]] 给出了用法；`-e wall` 能直接看到 Java 调用栈，eBPF 能穿透内核与原生阻塞点，二者互补。

### 4.6 容器权限与使用边界

async-profiler 依赖 `perf_event_open` 系统调用、进程 attach 能力与信号机制，在容器环境中会遇到两类限制。第一类是权限与 seccomp：默认的 Docker seccomp 配置可能拦截 `perf_event_open`，需要给容器增加 `SYS_ADMIN` 能力或放宽 seccomp 配置，Kubernetes 中对应安全上下文与 seccomp profile 的调整。第二类是内核参数：`kernel.perf_event_paranoid` 影响非特权进程能否采集硬件事件与内核栈，值过高时 async-profiler 可能需要降级到信号模式，内核帧的符号解析也会受限。

从使用边界看，async-profiler 是短期现场剖析工具，不适合作为常驻监控。采样窗口要与问题频率匹配：持续性 CPU 热点采集 30-60 秒足够；每分钟出现一次的尖刺需要把窗口拉长到数分钟；每小时才出现一次的问题应交给 JFR 持续录制。持续剖析可以用 `--loop` 按固定周期输出，但要评估 CPU、磁盘与日志量；`--all` 这类多事件组合更适合开发环境与受控压测。

工具选型上，JFR 与 async-profiler 不是替代关系。JFR 的优势是常驻、事件完整、与 GC、锁、类加载等运行时事件同源，适合事后回放；async-profiler 的优势是采样精度高、火焰图直观、事件模式灵活，适合现场深挖。实用的组合是 JFR default 常驻兜底，问题发生时先看 JFR 录制，信息不够再用 async-profiler 做短窗口剖析；两者的事件都基于单调时钟，可以在同一时间轴上对齐，也都能输出 JFR 格式。

---

## 第 5 章 NMT：堆外内存的分类账

### 5.1 进程内存版图与容器 OOM

JMX 能看到 Java 堆、非堆内存与直接内存池，但 JVM 进程的内存足迹远不止这些：运行中的进程至少包含 Java 堆、元空间、线程栈、Code Cache、GC 与 JIT 编译器结构、类加载器与符号表、直接内存、JNI 本地库分配与可执行文件映射。其中堆与元空间有标准 MXBean 指标，直接内存有 `BufferPool` 指标，线程栈大致与线程数成比例，而 JVM 自身结构与本地库分配往往没有标准 API 可读。

容器环境把这个问题放大。容器内存 limit 通常远小于宿主机内存，堆按 `-Xmx` 或 `MaxRAMPercentage` 配置，堆外部分若没有纳入规划，就容易出现「堆监控一切正常、容器却因内存超限被杀」的现象。Linux 因内存不足杀死进程时，容器内进程通常表现为 `Exit Code 137`（128 + SIGKILL），内核日志或 cgroup 事件中可以看到 OOM 记录。遇到这类现象，第一步不是加内存，而是确认峰值 RSS 的组成：堆、堆外 JVM 结构、线程栈、直接内存、本地库与 Page Cache。

> [!note] 设计哲学：堆监控的幸存者偏差
> 很多团队的 JVM 监控只覆盖堆使用率、GC 次数与 GC 停顿，因为这些指标最容易从 JMX 拿到。但容器 OOM 往往由堆外部分触发：线程池泄漏导致线程栈线性增长，元空间随动态类生成不断膨胀，直接内存或本地库泄漏不会被堆监控看到。监控体系的完整性应该按故障模式倒推，而不是按「容易采集」倒推。

### 5.2 NMT 的开启与 diff 工作流

NMT（Native Memory Tracking，原生内存追踪）是 HotSpot 提供的堆外内存分类追踪机制。它在 JVM 启动时通过 `-XX:NativeMemoryTracking=summary` 或 `detail` 开启，把 JVM 内部通过其分配器申请的内存按类别与调用点记账；未开启时 `jcmd VM.native_memory` 会提示未启用。NMT 不能在运行中事后开启，因此可能出现堆外问题的服务要么启动时开启 summary，要么在重启或灰度实例上开启后再观察。

NMT 的标准工作流是**基线 + 差分**：先建立基线，运行一段时间后对比差值。直接看 summary 的绝对值容易把正常的大块保留内存误判为泄漏，差值才能把增长区域暴露出来。

```bash
# 启动时开启 NMT：summary 开销低于 detail
java -XX:NativeMemoryTracking=summary -Xmx2g -jar app.jar

# 查看摘要
jcmd <pid> VM.native_memory summary scale=MB

# 查看详情
jcmd <pid> VM.native_memory detail scale=MB

# 建立基线
jcmd <pid> VM.native_memory baseline

# 运行一段时间后对比基线
jcmd <pid> VM.native_memory summary.diff scale=MB

# 查看详细差分
jcmd <pid> VM.native_memory detail.diff scale=MB

# 关闭 NMT 追踪（部分 JDK 版本支持）
jcmd <pid> VM.native_memory shutdown
```

NMT 的 summary 按区域分行，每行包含 `reserved`（虚拟地址空间保留量）与 `committed`（已提交的物理内存量）。`reserved` 不等于实际占用物理内存；`committed` 更接近实际内存成本，但仍不等于 RSS。差值分析应优先看 `committed` 的增长与区域；如果 `reserved` 很大但 `committed` 稳定，通常只是地址空间预留。

NMT 的开销来自记账本身。summary 模式为每次分配记录类别，detail 模式还要记录调用栈等额外信息，分配频率高的应用会感受到 CPU 与内存开销上升；工程上通常把 NMT 视为「排查窗口工具」而不是常驻开关。以约 5%-10% 的量级评估开销是常见经验起点，但具体比例取决于 JDK 版本、分配速率与级别，上线前需用压测确认影响。

### 5.3 分类解读与三角验证

下表概括了 NMT 常见区域的含义与排查关注点。不同 JDK 版本的区域名称可能略有差异，但核心类别稳定。

| NMT 区域 | 对应内容 | 关注点 |
| :--- | :--- | :--- |
| `Java Heap` | Java 堆 | 应与 `-Xmx` 及实际提交量一致，用于核对堆配置 |
| `Class` | 元空间、类与类加载器元数据 | 动态代理、脚本引擎、类加载器泄漏会导致持续增长 |
| `Thread` | 线程栈 | 与线程数相关，线程泄漏时线性增长 |
| `Code` | JIT 生成的代码与 Code Cache | Code Cache 满会导致 JIT 编译停止，影响稳态性能 |
| `Arena Chunk` | 线程 arena 与内存块 | glibc 分配器相关，碎片或 arena 过多时增长 |
| `Other` | 其他未归类原生分配 | 需结合 `pmap`、`smaps` 与本地库排查 |

NMT 的 committed 总和与进程 RSS 之间通常存在差异，这个差异本身就是线索。其一，glibc 的 `ptmalloc` 从操作系统申请大块内存后不一定归还，arena 数量多、线程多时碎片与保留量会增加；其二，JNI 加载的第三方本地库直接调用 `malloc`、`mmap`，绕过 JVM 的分配器，NMT 看不到；其三，NMT 记录的是 JVM 视角的分配量，与按页记账的 RSS 之间存在页粒度、延迟回收与共享页的差异；其四，线程栈在线程退出后可能延迟归还，导致 `reserved` 与 `committed` 变化不同步。

因此，堆外排查的正确姿势是「NMT + OS 工具」**三角验证**：NMT 告诉你 JVM 内部哪个区域在增长，`pmap -x`、`/proc/<pid>/smaps_rollup` 或 cgroup 的 `memory.current` 告诉你进程与容器的实际内存占用，eBPF 或 async-profiler 的 `nativemem` 模式帮助定位本地库分配。如果 NMT 的 committed 与 RSS 接近，内存画像基本闭合；如果 NMT 明显小于 RSS，差额优先怀疑本地库分配与分配器碎片。对于 glibc 碎片，可以评估设置 `MALLOC_ARENA_MAX` 限制 arena 数量，或改用 jemalloc、tcmalloc；对于本地库泄漏，可以用 `nativemem` 记录原生分配并在 JFR 中归因。

### 5.4 边界：NMT 看不到什么

NMT 的**盲区**需要在解读时明确。第一，第三方本地库的直接分配：NMT 追踪的是 JVM 内部通过 `os::malloc` 等分配器申请的内存，JNI 库直接调用 libc 的 `malloc`、`mmap` 时不进入分类账，遇到「NMT 没涨、RSS 一直涨」应转向本地库与 `pmap`、`smaps`、`nativemem`。第二，分配器碎片与归还策略：NMT 报告的是 JVM 申请了多少，不是操作系统实际保留了多少物理页，glibc arena 可能保留大量已释放的块，而内核按 RSS 与 Page Cache 判断是否 OOM。第三，统计粒度与延迟：summary 看不到具体调用点，detail 才能看到更细来源且开销更高，NMT 数值与 RSS 之间存在页粒度与回收延迟的差异，合理做法是看趋势与差值。第四，NMT 自身约束：必须启动时开启，无法追溯历史；对于运行很久、怀疑堆外泄漏但没开 NMT 的进程，只能通过重启窗口、灰度实例对比，或转向 `pmap`、`smaps`、`gdb`、eBPF 先定位大致区域。

### 5.5 案例：容器 OOM 但堆远未满

下面用一个典型故障串联 NMT 的排查链路。某个 Java 服务运行在 4 GiB 内存限制的容器中，`-Xmx2g`，运行数天后容器被 OOM Kill，退出码 137；JMX 监控显示堆峰值只有 1.2 GiB，GC 日志也没有异常长停顿。团队最初把容器 limit 调到 8 GiB，问题暂时缓解，两周后 8 GiB 也被 OOM Kill，说明存在持续增长的内存项。

排查第一步是在重启窗口加上 `-XX:NativeMemoryTracking=summary`，运行 48 小时后建立基线，再运行 24 小时查看 `summary.diff`。差分显示 Java Heap 基本不变，`Class` 区域每小时增长约 1.7 MB，`Thread` 区域每小时增长约 40 MB，线程区域增长最快。第二步用 `jcmd <pid> Thread.print` 查看线程列表，线程数从约 180 涨到 1100，大量线程名符合线程池命名模式，说明某个线程池在持续创建线程且不回收。第三步用 JFR 的 `jdk.ThreadStart` 与 `jdk.ThreadEnd` 事件统计创建与结束速率，确认创建速率约为每分钟 3 个、几乎没有结束事件；再用 async-profiler 的 wall 模式按线程视图采样数分钟，火焰图显示大量线程停在 `ScheduledThreadPoolExecutor` 的队列等待上。代码审查发现，业务代码在每次处理特定请求时创建一个新的调度线程池，用完没有关闭，线程与队列对象一起泄漏。

这个案例的解释链是：每个线程默认保留约 1 MB 栈空间并伴随调度队列等对象，1100 个线程带来超过 1 GiB 的额外内存，叠加元空间增长与 glibc 碎片，最终超过容器内存限制被内核杀死；堆监控看不到这些泄漏。修复线程池复用逻辑后，NMT 的 `Thread` 区域稳定在约 180 MB，容器 RSS 稳定在 2.5 GiB 左右。排查工具链是：JMX 确认堆正常，NMT diff 定位增长区域，`jcmd Thread.print` 与 JFR 线程事件确认线程泄漏，async-profiler wall 模式定位创建线程的调用路径。最初的扩容方向建立在「堆是内存问题全部」这个错误前提上；NMT diff 把「内存去哪了」从猜测变成分类账，若启动时就采集 NMT 基线并把 `Thread`、`Class` 纳入趋势告警，问题在泄漏初期就可能暴露。

---

## 第 6 章 与 OS 工具协作：全栈时间线

### 6.1 三层观测模型在 JVM 的映射

[[Linux/性能工程/02 性能观测体系——Counters、Tracing、Profiling 与 proc、ftrace、strace]] 把观测手段分为 Counters、Tracing、Profiling 三类，这个分类在 JVM 内部有精确对应。Counters 是低成本的累计计数或瞬时值，JMX 的堆使用、GC 计数、线程数就是 JVM 层的 Counters；Tracing 是带时间与上下文的事件记录，JFR 事件流、统一日志与自定义业务事件是 JVM 层的 Tracing；Profiling 是周期性采样，JFR 的 `jdk.ExecutionSample` 与 async-profiler 的采样是 JVM 层的 Profiling。理解这层映射后，任何运行时的观测工具都可以放进同一张坐标系：Go 的 pprof 与 metrics、Node.js 的 inspector、Python 的 py-spy，本质都在提供运行时语义的计数器、事件与采样。

下表把 JVM 工具与 OS 工具按问题类型对应起来。需要注意**配对**而非替代：OS 工具解释资源与时间窗口，JVM 工具解释运行时语义，二者在同一时间轴上对齐才有归因价值。

| 问题 | OS 层工具 | JVM 层工具 | 协同方式 |
| :--- | :--- | :--- | :--- |
| CPU 高 | `perf record`、火焰图 | async-profiler CPU、JFR 执行采样 | OS 看内核态与原生占比，JVM 看 Java 调用栈 |
| CPU 不高但延迟高 | `runqlat`、`offcputime` | async-profiler wall、JFR 锁与 park 事件 | OS 看调度与阻塞，JVM 看等待在哪个方法 |
| GC 停顿长 | `iostat`、`biosnoop` | JFR GC 事件、`-Xlog:gc*` | OS 看 GC 期间 I/O 与 CPU，JVM 看 GC 阶段 |
| 容器 OOM | cgroup `memory.current`、`dmesg` | NMT、JMX `BufferPool`、`jcmd` 线程与堆 | OS 看进程 RSS 与容器记账，NMT 看堆外分类 |
| 锁竞争 | `offcputime` + 内核栈 | JFR `JavaMonitorEnter`、async-profiler lock | OS 看阻塞时间，JVM 看锁对象与持锁栈 |
| I/O 慢 | `iostat`、`biosnoop`、`%util` | JFR `FileRead/Write`、`SocketRead/Write` | OS 看设备延迟，JVM 看文件、连接与调用栈 |

### 6.2 时钟、时区与时间线对齐

全栈排查的核心技术是时间线对齐。不同工具的时间戳来源不同：`perf`、eBPF、`-Xlog` 的 `uptime` 基于单调时钟，JFR 事件底层也基于单调时钟并映射到挂钟时间，JMX 指标是抓取时刻的采样值，应用日志通常记录挂钟时间。排到同一条时间轴上需要先统一口径：同一台机器内优先用单调时钟对齐，跨机器则使用同步过的挂钟时间并标注 NTP 偏移；容器环境要确认容器时钟与宿主机一致，应用日志与采集链路的时区一致。

具体做法分三步：第一步确定故障窗口，用 OS 计数器或 JMX 趋势确定异常起止时间，精确到秒级即可；第二步把各工具的记录裁剪到该窗口，并把时间戳换算到同一基准，譬如都以宿主机单调时钟的秒数或统一时区的 ISO 时间表示；第三步按时间顺序列出事件，寻找「相邻且可解释」的因果链。事件密度高时可以先聚合再下钻：按秒统计 GC 停顿、I/O 延迟、锁等待次数，找到突变点后再查看单条事件与调用栈。

下图展示 OS 层证据与 JVM 层证据汇入统一时间轴的过程。图中的每一类证据都保留自己的时间精度与语义，对齐后用于判断因果顺序，而不是把不同精度的数字混在一起做精确计算。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph OS["OS 层证据"]
        P["perf record<br/>CPU 采样"]
        E["eBPF biosnoop / offcputime<br/>I/O 与阻塞"]
        R["runqlat / cgroup 指标<br/>调度与配额"]
    end
    subgraph JVM["JVM 层证据"]
        JFR["JFR 录制<br/>GC、锁、I/O、业务事件"]
        LOG["GC 与 safepoint 日志"]
        AP["async-profiler<br/>CPU、wall、alloc、lock"]
        JMX["JMX 指标<br/>堆、线程、GC 趋势"]
    end
    subgraph ALIGN["统一时间轴"]
        T["单调时钟与挂钟时间对齐<br/>核对 NTP 偏移、时区与采集延迟"]
    end
    P --> T
    E --> T
    R --> T
    JFR --> T
    LOG --> T
    AP --> T
    JMX --> T
    T --> ROOT["跨层因果链与根因"]
```

### 6.3 案例：延迟尖刺的跨层排查

考虑一起典型的支付服务延迟尖刺复盘。服务运行在容器中，接口 P99 在凌晨三点出现持续数分钟的尖刺，业务日志里没有明显错误，CPU 使用率没有打满，但磁盘写入延迟明显上升。排查按 OS 到 JVM 再到应用层的顺序推进。

第一步用 OS Counters 确定瓶颈：`iostat -xz 1` 显示设备 `await` 从平时几毫秒升到数十毫秒，`%util` 接近饱和；`vmstat 1` 显示等待 I/O 的进程数持续大于零；cgroup 指标没有出现 CPU 限流。第二步用 OS Tracing 确认 I/O 模式：`biosnoop` 显示大量小块写入，部分写入延迟达到数十毫秒，时间分布与 `fsync` 刷盘特征吻合，说明瓶颈在同步小写入而非大块顺序写。第三步转到 JVM 层：若故障窗口的录制已开启 I/O 事件，直接过滤 `jdk.FileWrite` 事件；否则用包含 `jdk.FileWrite` 的自定义 `.jfc` 录制一段窗口。事件量与耗时都远高于正常时段，且写入目标集中在同一个日志文件，事件栈指向日志框架的格式化与输出路径。没有常驻 JFR 录制时，也可以用 async-profiler 的 wall 模式做短窗口采样，火焰图会显示大量线程停在 `FileOutputStream.writeBytes` 与 `write` 系统调用附近，栈上可见 `Logger.debug`、`PatternLayout.format` 与日志 appender。

第四步回到应用层确认原因：检查日志配置与定时任务，发现凌晨三点的定时任务把某个 logger 调到了 DEBUG 级别，产生了大量同步日志写入。根因链由此闭合：DEBUG 日志开启，产生大量同步小块写入，`fsync` 延迟上升，磁盘 I/O 饱和，请求线程在日志写入上阻塞，P99 延迟出现尖刺。修复方式是调整日志级别、改为异步 appender 或限制日志量。

这个案例中，JFR 的 `FileWrite` 事件扮演了**翻译官**的角色：`iostat` 只能说明磁盘忙，JFR 直接给出是哪个文件、写入耗时多少、由哪个调用栈发起；JFR 的毫秒级事件时间戳与 `biosnoop` 的 I/O 事件时间对齐后，可以看到「DEBUG 配置生效、写入量上升、I/O 延迟上升、请求延迟尖刺」的先后顺序。没有时间对齐，这些信号只是各自孤立的异常；对齐之后，它们构成一条可验证的因果链。

---

## 第 7 章 边界与反例

### 7.1 观测工具自身的开销边界

观测体系的第一约束是它自己不能成为性能问题。很多工具默认配置看起来「很低开销」，一旦长期开启高强度模式或放进高频脚本，开销就会累积。下表总结了常见工具的开销来源与使用边界。

| 工具或配置 | 主要开销来源 | 常见误用 | 建议 |
| :--- | :--- | :--- | :--- |
| JFR `profile` | 执行采样、分配采样、锁事件的事件量 | 24 小时长期开启 | 只在问题窗口开启，平时用 `default` 兜底 |
| `jdk.FileRead/Write`、`SocketRead/Write` | 高频全量 I/O 事件 | 长期打开观察 I/O | 自定义 `.jfc` 短期开启，限定窗口 |
| NMT | 每次分配的记账与调用点记录 | 生产长期开启 detail | 排查窗口开启 summary，定位原因后关闭 |
| JMX 高频抓取 | 规则枚举、属性读取、线程栈操作 | 1 秒抓取数百指标或线程栈 | 核心指标 15-30 秒，高开销属性排除 |
| `jcmd GC.heap_dump`、`Thread.print` | 停顿与遍历 | 放进定时监控脚本 | 手动执行，避开高峰并预留磁盘 |
| async-profiler 高频采样 / `--all` | CPU、信号、磁盘与栈展开 | 生产长期挂载多事件组合 | 短窗口、按需选择事件，持续场景用 JFR 或低频 loop |

### 7.2 常见误诊反例

反例一：用 CPU 火焰图解释高延迟。CPU 火焰图只覆盖 on-CPU 时间，线程在锁、I/O、连接池、调度队列上的等待完全不可见。如果业务方法占比很低、大量时间显示为「空闲」，接口延迟却仍然很高，应转向 wall 模式、JFR 锁与 park 事件以及 OS 层 off-CPU 分析。

反例二：把 wall 火焰图上的等待当作热点。wall 图上 `Object.wait`、`LockSupport.park`、`Thread.sleep` 或 socket 读操作很宽，说明线程在这些地方等待，不说明这些方法本身有问题；解读时要顺着等待栈向上找谁应该唤醒它、谁占着资源。

反例三：只看堆 used 判定内存泄漏。堆的瞬时使用量会在 GC 周期内波动，高水位不等于泄漏；应看 GC 后的存活数据基线、GC 日志中的回收前后占用，以及堆外各区域趋势。容器 OOM 且堆未满时，应优先检查 NMT、直接内存、线程栈与本地库。

反例四：把 JMX `ProcessCpuLoad` 当作容器 CPU 利用率。前者是 JVM 进程自身的 CPU 占比，后者受宿主机负载、cgroup 配额、CPU steal time 影响；两者背离时，应查看 cgroup 的 `cpu.stat` 限流计数、宿主机 `mpstat`/`pidstat` 与调度延迟。

反例五：录制的保留窗口没有覆盖故障。JFR 是环形缓冲，`maxsize` 与 `maxage` 决定保留多长历史，故障后隔太久才 dump，关键窗口可能已经被覆盖；生产配置应根据问题发现延迟与磁盘预算设定保留窗口，并演练 dump 与恢复流程。

反例六：把 safepoint 停顿全部归因于 GC。只开 `-Xlog:gc*` 时，偏向锁撤销、去优化、线程 dump 等非 GC 引起的 safepoint 停顿不会出现；应同时开启 `-Xlog:safepoint`，比较 TTSP 与 GC 停顿的分布。safepoint 日志中的 `Reaching safepoint` 对应到达安全点前的等待，`At safepoint` 对应停顿本身，两者要分开看。

### 7.3 容器、权限与数据安全边界

容器是 JVM 观测最常见的部署环境，也是边界问题最集中的地方。`jcmd` 与 async-profiler 依赖进程 attach、性能事件与信号，需要与目标进程处于同一 PID 命名空间、具备足够权限，镜像中还要有与运行时匹配的工具版本；生产容器通常精简了调试工具，建议在基础镜像中预留 JDK 工具，或提供受控的临时调试容器。`perf_event_open`、内核符号、seccomp 与 `perf_event_paranoid` 的组合会影响 async-profiler 与 eBPF 的能力，安全团队需要提前明确哪些能力可以在排障窗口临时授予。

JMX 远程端口是管理接口，暴露前应启用认证与 TLS、限制来源网段、固定 RMI 端口并正确设置 `java.rmi.server.hostname`，更稳妥的默认方案是进程内 javaagent 暴露只读 HTTP 端点。JFR 录制文件可能包含类名、方法名、线程名、文件路径、连接地址与自定义业务字段，跨团队传递前应使用 `jfr scrub` 过滤敏感内容；NMT detail 输出包含内存调用点，堆转储文件包含完整对象图与业务数据，同样应按敏感数据管理。

### 7.4 生产基线配置与告警

把前面的工具收敛成一份可直接落地的生产基线配置，原则是**常驻低开销哨兵 + 按需开启重型工具**。下面的启动参数示意了一份基线：JFR default 常驻兜底，GC 与 safepoint 日志补齐非 GC 暂停，JMX Exporter 暴露核心指标；NMT 与高强度 JFR 录制仅在排查窗口开启。

```bash
java \
  -XX:StartFlightRecording=name=base,settings=default,maxsize=512m,filename=/var/log/app/flight.jfr,dumponexit=true \
  -Xlog:gc*:file=/var/log/app/gc.log:time,uptime,level,tags:filecount=5,filesize=50M \
  -Xlog:safepoint:file=/var/log/app/safepoint.log:time,uptime,level,tags:filecount=3,filesize=20M \
  -javaagent:jmx_prometheus_javaagent.jar=9010:/etc/app/jmx-config.yml \
  -XX:+DebugNonSafepoints \
  -jar app.jar
```

配套告警应覆盖故障模式而不是堆砌指标。下表给出示意阈值，实际取值需要结合服务 SLO、历史分位数与容器配额校准；原则是让常驻低开销指标负责发现异常，再由告警触发 JFR profile 录制、async-profiler 剖析或 NMT 排查。

| 监控项 | 告警思路 | 备注 |
| :--- | :--- | :--- |
| GC 停顿 P99 | 超过服务可接受阈值并持续数分钟 | 结合 GC 日志停顿分布与业务 P99 校准 |
| GC 时间占比 | 累计 GC 时间相对 uptime 持续上升 | 区分 Young GC 频率与 Full GC 长停顿 |
| 容器 RSS / limit | 接近上限并呈上升趋势 | 与 NMT、堆外指标联合判断 |
| 线程数 | 持续增长不回落 | 结合 `TotalStartedThreadCount` 的斜率 |
| safepoint TTSP | `Reaching safepoint` 的 P99 异常升高 | 排查非 GC 全局暂停 |
| 直接内存 `BufferPool` | `MemoryUsed` 持续增长不释放 | 定位 DirectByteBuffer 泄漏 |
| JFR 录制状态 | 录制未运行或文件未更新 | 确保黑匣子在真正需要时可用 |

观测配置与业务配置一样需要版本管理与变更评审。新增事件、提高采样频率、打开远程端口、常驻 NMT 都会改变应用的开销与攻击面，应在预发环境压测验证，上线后也要有回滚方案。

---

## 第 8 章 收束：把观测变成默认能力

JVM 性能观测的主线可以收束为一句话：跨越语义鸿沟，把运行时当作一个有内部结构的系统来观测，并让 OS 事实与 JVM 事件在同一条时间轴上相互印证。OS 层工具回答「资源与环境发生了什么」，JVM 工具回答「运行时为什么这样表现」，两者缺一不可；把任何一层当作全部，都会在故障现场得到片面的结论。本专栏其他篇目可参见 [[Java/JVM/00 专栏导览]]。

四类工具的分工可以再归纳一次：JFR 是常驻黑匣子，用事件流保存过去一段时间的运行时事实，排查时在窗口内提高采样强度；JMX 与 jcmd 是指标快照与现场入口，但高开销属性与带停顿的命令必须排除在常驻采集之外；async-profiler 是短窗口深度剖析器，用火焰图回答热点在哪里、分配从哪里来、锁等待集中在哪，但 CPU、分配、锁、wall 四种视图不能混用结论；NMT 是堆外内存的分类账，用基线与差分定位增长区域，但必须与 RSS、本地库分配和分配器碎片交叉验证。

这些工具的边界与反例同样重要。观测工具自身有开销，数据有保留窗口，采样有偏差，日志与录制文件可能包含敏感信息，容器与权限会限制可用能力。成熟的观测体系不是把所有工具都打开，而是按照故障模式配置**分层哨兵**：低开销的持续记录负责保留现场，中等开销的指标负责发现趋势，高开销的剖析与追踪只在窗口内开启。工具会变化，但「先定位时间窗口与资源，再解释运行时语义，最后用证据验证因果」的方法不会变。

---

## 参考资料

1. Oracle, Java Flight Recorder API Programmer's Guide, https://docs.oracle.com/en/java/javase/21/jfapi/
2. OpenJDK, JEP 328: Flight Recorder, https://openjdk.org/jeps/328
3. OpenJDK, JEP 331: Low-Overhead Heap Profiling, https://openjdk.org/jeps/331
4. OpenJDK, JEP 349: JFR Event Streaming, https://openjdk.org/jeps/349
5. OpenJDK, JEP 158: Unified JVM Logging, https://openjdk.org/jeps/158
6. Oracle, The jfr Command (JDK 21), https://docs.oracle.com/en/java/javase/21/docs/specs/man/jfr.html
7. async-profiler 项目文档与 Profiling Modes, https://github.com/async-profiler/async-profiler
8. Prometheus JMX Exporter 配置文档, https://prometheus.github.io/jmx_exporter/
9. Monica Beckwith, JVM Performance Engineering, O'Reilly, 2024.
10. Brendan Gregg, Systems Performance, 2nd Edition, O'Reilly, 2020.
