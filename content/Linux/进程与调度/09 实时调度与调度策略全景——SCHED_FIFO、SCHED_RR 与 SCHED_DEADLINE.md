---
title: "09 实时调度与调度策略全景——SCHED_FIFO、SCHED_RR 与 SCHED_DEADLINE"
date: 2026-12-21
tags: [Linux, 调度, 内核, 性能优化]
keywords: [实时调度, SCHED_FIFO, SCHED_RR, SCHED_DEADLINE, EDF, CBS, RT 节流, 优先级反转, 优先级继承, futex PI, PREEMPT_RT, 准入控制, SCHED_BATCH, SCHED_IDLE]
aliases: [Linux 实时调度, 调度策略全景, SCHED_FIFO 与 SCHED_RR, SCHED_DEADLINE, EDF 与 CBS, 优先级继承]
---

# 09 实时调度与调度策略全景——SCHED_FIFO、SCHED_RR 与 SCHED_DEADLINE

**摘要：**

在上一篇文章里，我们把普通任务调度器从 O(n)、O(1) 讲到了 CFS 与 EEVDF，它们解决的是「按权重公平分 CPU」的问题，却给不出单次响应的时间承诺。本文沿着实时性这条主线展开：先把端到端延迟拆成中断响应、中断处理与唤醒、调度延迟、执行四段，讲清实时不等于快、抖动比平均值更重要，以及 `PREEMPT_RT` 的能力边界；然后按严格优先级梳理 stop、deadline、rt、fair、idle 五种调度类，说明 `SCHED_FIFO` 与 `SCHED_RR` 的排队规则、时间片与 `sched_yield` 语义；接着拆解两道安全阀——RT 节流如何给失控的实时任务留出 5% 的普通任务窗口，优先级反转如何发生、优先级继承如何通过 `rt_mutex` 与 futex PI 把等待时间压回有界；最后进入 `SCHED_DEADLINE`，讲清三个参数、EDF 与 CBS 的分工、准入控制与 `sched_rt_runtime_us` 的关系，再落到 `SCHED_BATCH`、`SCHED_IDLE`、容器 RT 权限与 `cyclictest` 等观测手段上，并说明这些策略在真实系统里如何影响延迟、吞吐与恢复能力。读完之后，你应当能判断一个实时任务是否真的满足截止时间，以及它在哪些条件下会把整台机器拖入不可控状态。

## 实时不等于快：把延迟拆成四段

在上一篇文章 [[Linux/进程与调度/08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF|调度器演进]] 中，我为你详细讲解了 CFS 与 EEVDF 如何用虚拟运行时间、lag 与虚拟截止时间在普通任务之间分配 CPU，也说明了这条路线追求的是长期份额与延迟偏好之间的平衡；而在今天这篇文章中，我们就来看当目标从「份额公平」变成「必须在某个时间之前完成」时，Linux 的调度器提供了哪些策略，以及它们各自成立的条件。

很多人第一次接触实时调度时会把「实时」理解成「快」，于是把任务调到 `SCHED_FIFO` 优先级 99，期待它跑得更快。**实时指的是在截止时间之前完成，而不是平均跑得更快。** 一个总能在 10 微秒内处理完中断的任务是实时的，一个平均耗时 1 毫秒、偶尔却要 100 毫秒的任务则不是，哪怕后者的平均速度更快。

工程上通常把实时系统分成硬实时与软实时两类，区分标准是错过截止时间的后果。硬实时系统里，错过截止时间就意味着系统失败，典型场景包括飞行控制、安全气囊触发与工业机器人运动控制；软实时系统里，错过截止时间只会导致服务质量下降，典型场景包括音视频播放、交互式界面与部分高频交易系统。

通用操作系统包括主线 Linux 的设计目标一直是软实时。它提供的是「在合理配置与良好隔离下，最坏延迟有界」的能力，而这个界受到内核路径、中断处理、设备驱动以及硬件行为的多重制约；要把它压到更小的量级，就需要 `PREEMPT_RT` 实时抢占补丁，这项能力在 Linux 6.12 被正式合并进主线，但它仍然不是经过形式化验证的硬实时系统。

衡量实时性时，平均值几乎没有意义，真正重要的是最坏情况与抖动。假设系统 A 的平均延迟是 100 微秒、抖动是 20 微秒，它的最坏延迟大约在 120 微秒；系统 B 的平均延迟只有 50 微秒、抖动却有 500 微秒，它的最坏延迟会超过 550 微秒，对需要确定性的任务来说，B 远比 A 糟糕。

CFS 的公平性是一个长期统计性质，它在一段足够长的时间里让任务的份额符合权重，却不承诺某一次唤醒后多久能获得 CPU；实时调度类则必须对每一次调度决策负责，它们不关心长期比例，只关心在当前时刻能否让截止时间更近的任务先运行。

要把实时性讲清楚，最好先把「从事件发生到处理完成」这条端到端延迟拆开。第一段是事件发生到 CPU 开始执行中断处理函数，这段时间受中断控制器延迟与内核关中断的临界区影响；第二段是中断处理函数运行到目标任务被唤醒并放入运行队列，受硬中断下半部、软中断与唤醒路径影响。

第三段是目标任务进入运行队列到真正获得 CPU，也就是调度延迟，这正是本篇文章讨论的主体；第四段是任务获得 CPU 之后到处理完成，受算法复杂度、缓存命中、缺页异常与内存访问延迟影响。把这四段分开之后，你会发现「提高实时优先级」只作用于第三段。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    E["外部事件发生"] --> A["第一段：中断响应<br/>事件到进入中断处理"]
    A --> B["第二段：中断处理与唤醒<br/>中断到目标任务入队"]
    B --> C["第三段：调度延迟<br/>入队到获得 CPU"]
    C --> D["第四段：执行<br/>获得 CPU 到处理完成"]
    D --> F["任务完成"]

    classDef event fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef irq fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef sched fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef exec fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class E,F event
    class A,B irq
    class C sched
    class D exec
```

如上图所示，一次端到端延迟要依次穿过四段，`cyclictest` 这类工具测量的其实只是第三段：它让测试线程周期性地睡眠并记录被唤醒后到实际运行的时间差，因此它能证明调度器有没有及时把线程放上 CPU，却不能证明整个链路都满足截止时间。

```bash
$ cyclictest -p 90 -i 200 -m -n -D 60
# T: 0 ( 1234) P:90 I:200 C: 300000 Min: 3 Act: 5 Avg: 4 Max: 42
```

上面这段输出里 `Max` 是测试期间的最坏延迟，单位是微秒；`Avg` 只有 4 微秒看起来很漂亮，但真正决定实时性的是 `Max` 的 42 微秒以及它在更长时间、更高负载下的尾部表现。测试实时系统时必须在模拟真实负载的机器上跑够时间，空闲机器上的漂亮数字通常说明不了问题。

除 `cyclictest` 之外，实时性评估还常用 `hackbench`、`rt-tests` 里的 `signaltest`、以及模拟中断与内存压力的 `stress-ng` 组合出负载。测试时要关闭 CPU 频率的动态调整，把测试线程绑定到目标 CPU，并记录内核版本、`PREEMPT` 配置与 BIOS 里的 C-state 设置，因为这些条件任何一个变化，`Max` 都可能出现数量级差异。

如果端到端延迟不达标而 `cyclictest` 的结果很好，问题就不在第三段，应该往中断被屏蔽太久、处理逻辑本身太慢或者内存访问抖动上找。把一个处理逻辑需要 10 毫秒的任务提到 RT 99，只会让它更早开始、仍然花 10 毫秒完成，**调度延迟只是端到端延迟的一段，提升 RT 优先级无法改变另外三段。**

主线 Linux 里存在几类无法被普通抢占打断的内核路径，例如持有自旋锁的临界区、部分中断处理、内存回收与文件系统日志提交中的长循环；这些路径会造成微秒到毫秒级的延迟抖动，`PREEMPT_RT` 通过把自旋锁改成可睡眠的 rtmutex、把中断处理搬到内核线程、把大部分不可抢占区改造成可抢占，把这条尾巴压短。

主线内核的抢占模型本身也决定了延迟的下限。`PREEMPT_NONE` 只在返回用户态与显式调度点抢占，适合吞吐优先的服务器；`PREEMPT_VOLUNTARY` 增加少量显式抢占点；`PREEMPT` 允许内核态被抢占，代价是部分锁与数据结构要承担更多并发复杂度；`PREEMPT_RT` 则把中断线程化并进一步缩短不可抢占区，换来更小的最坏延迟。

现代发行版常通过 `PREEMPT_DYNAMIC` 在启动时选择抢占模式，你可以用 `uname -v` 或者 `/sys/kernel/debug/sched/preempt` 查看当前生效的配置。对实时任务来说，先确认自己运行的是哪种抢占模型，比事后调 `sched_rt_runtime_us` 更有意义；很多所谓的调度抖动，根因其实是内核态一段没有抢占点的长路径。

硬件与固件层的抖动同样不能忽略，BIOS 的 SMI 系统管理中断、CPU 的 C-state 唤醒延迟、内存 ECC 纠错以及虚拟机监控器的调度都会在软件视角之外插进一段延迟。`cyclictest` 的 `Min` 通常只有几微秒而 `Max` 突然跳到几百微秒时，先用 `tuna`、`hwlatdetect` 这类工具排查硬件延迟源，再回到调度器参数上找原因。

即使上了 `PREEMPT_RT`，你也需要关注缓存与内存带来的抖动：缺页异常会触发磁盘 I/O 或内存回收，TLB miss 会让一次访存变成多次页表遍历，NUMA 迁移会破坏缓存局部性。实时系统常见的做法是提前预热内存、锁定页面、把工作线程与中断绑定到隔离的 CPU，并用 `isolcpus`、`nohz_full` 与 cpuset 分区把噪声源挡在外面，这些内容我在 [[Linux/性能工程/06 CPU 调度延迟与隔离——实时性、亲和性与 cgroup CPU|CPU 调度延迟与隔离]] 中有更系统的展开。

需要明确的是，`PREEMPT_RT` 把「不可抢占的内核代码」大幅减少，并没有把 Linux 变成经过形式化验证的硬实时系统。驱动质量、固件行为、硬件中断与虚拟化层仍然可能引入不可控延迟；在安全关键场景里，Linux 通常承担软实时或「尽力而为的硬实时」角色，硬实时保证要交给专门的操作系统或者在系统层面做形式化验证与最坏执行时间分析。

## 五种调度类：严格优先级而不是加权混合

Linux 把调度策略组织成五个调度类，它们之间不是按权重混合，而是严格的优先级顺序，从高到低依次是 `stop_sched_class`、`dl_sched_class`、`rt_sched_class`、`fair_sched_class` 与 `idle_sched_class`。

这五个类分别对应不同的使用场景：`stop_sched_class` 只给内核自己用，负责 CPU 热插拔、任务迁移与停机；`dl_sched_class` 承载 `SCHED_DEADLINE`；`rt_sched_class` 承载 `SCHED_FIFO` 与 `SCHED_RR`；`fair_sched_class` 承载 `SCHED_NORMAL`、`SCHED_BATCH` 与 `SCHED_IDLE`；`idle_sched_class` 则只在没有其他任务可运行时运行每个 CPU 的 idle 任务。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    STOP["stop_sched_class<br/>迁移线程与 CPU 热插拔"] --> DL["dl_sched_class<br/>SCHED_DEADLINE"]
    DL --> RT["rt_sched_class<br/>SCHED_FIFO 与 SCHED_RR"]
    RT --> FAIR["fair_sched_class<br/>SCHED_NORMAL、SCHED_BATCH、SCHED_IDLE"]
    FAIR --> IDLE["idle_sched_class<br/>每个 CPU 的 idle 任务"]

    classDef top fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    classDef dl fill:#bd93f9,stroke:#bd93f9,color:#282a36
    classDef rt fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef fair fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef idle fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class STOP top
    class DL dl
    class RT rt
    class FAIR fair
    class IDLE idle
```

如上图所示，调度类的层次是固定且严格的，**调度类之间是严格优先级，而不是按权重混合。** 调度器每次需要挑选下一个任务时，会从最高类开始依次调用每个类的 `pick_next_task()`，谁先返回非空任务，谁就获得 CPU，低优先级的类根本没有参与比较的机会。

**只要高调度类里有可运行任务，低调度类就完全没有机会。** 一个 `SCHED_DEADLINE` 任务连续运行，会压住所有 RT 与普通任务；一个 `SCHED_FIFO` 任务持续可运行，会压住所有普通任务，无论普通任务的 nice 值有多低、cgroup 权重有多高。

`stop_sched_class` 没有对应的用户可见策略，它服务的对象是内核自身。CPU 热插拔时，内核需要一个绝对优先的执行流把该 CPU 上的任务迁走，迁移过程不能被任何用户任务打断；`migration/N` 这类内核线程就运行在这个类上，在 `ps` 里以方括号形式出现，平时睡眠，只在需要迁移或热插拔时被唤醒。

这个类的存在揭示了一个事实：即使你把用户任务设到 RT 优先级 99，系统里仍然有比它更高的执行流。内核始终为自己保留了一条凌驾于所有用户任务之上的通道，这与 RT 节流、救援 shell 属于同一种设计思路，都是为了让系统在用户配置失控时仍然能恢复。

每个调度类通过 `DEFINE_SCHED_CLASS()` 宏定义一组函数指针，包括 `enqueue_task`、`dequeue_task`、`pick_next_task`、`put_prev_task`、`task_tick`、`check_preempt_curr`、`set_curr_task` 以及 `task_fork`、`task_dead` 等生命周期钩子。调度器主体只通过这张函数表工作，新增调度类不需要修改核心循环，`SCHED_DEADLINE` 在 Linux 3.14 的引入就是靠这套接口插进层次结构的。

在挑选任务的快路径上，内核还会检查运行队列里是否只有 fair 类任务，如果是就可以直接调用 `fair_sched_class.pick_next_task()`，跳过从 `stop` 到 `rt` 的逐类询问。这类优化的收益来自绝大多数普通服务器上只有 fair 任务的现实，但它并不改变语义，只是把常见路径的几次函数调用省掉。

用户态设置调度属性主要有三个系统调用：`sched_setscheduler()` 设置策略与 RT 优先级，`sched_setparam()` 只修改参数，`sched_setattr()` 在 Linux 3.14 引入，用带 `size` 字段的结构体承载策略、nice、RT 优先级以及 `SCHED_DEADLINE` 的三个时间参数。

```c
/* include/uapi/linux/sched/types.h：sched_setattr() 传入的属性结构 */
struct sched_attr {
    __u32 size;             /* 调用者认识的 sched_attr 大小，用于版本兼容 */
    __u32 sched_policy;     /* SCHED_NORMAL、SCHED_FIFO、SCHED_DEADLINE 等 */
    __u64 sched_flags;      /* SCHED_FLAG_RESET_ON_FORK、DL_OVERRUN、RECLAIM 等 */
    __s32 sched_nice;       /* 普通任务的 nice 值 */
    __u32 sched_priority;   /* FIFO 与 RR 的 RT 优先级 */
    __u64 sched_runtime;    /* DL 的运行时，6.12 起也用作普通任务的 slice 建议 */
    __u64 sched_deadline;   /* DL 的截止时间 */
    __u64 sched_period;     /* DL 的周期 */
};
```

上面这段结构解释了为什么 `SCHED_DEADLINE` 不能用 `sched_setscheduler()` 来设置：旧的 `struct sched_param` 里只有一个 `sched_priority` 字段，装不下运行时、截止时间与周期三个参数。`sched_setattr()` 用 `size` 字段判断调用者认识哪些成员，从而在结构体尾部追加新字段时保持向后兼容，这也是内核里少有的能同时支持 RT 与 DL 的统一入口。

`/proc/<pid>/sched` 以键值对形式列出任务的调度属性，`policy` 字段给出策略编号：0 是 `SCHED_NORMAL`，1 是 `SCHED_FIFO`，2 是 `SCHED_RR`，3 是 `SCHED_BATCH`，5 是 `SCHED_IDLE`，6 是 `SCHED_DEADLINE`；`prio` 是内核生效优先级，普通任务的 `prio` 等于 nice 加 120，RT 任务的 `prio` 落在 0 到 99 之间。

```bash
$ ps -eo pid,cls,rtprio,pri,ni,comm | head
  PID CLS RTPRIO PRI  NI COMMAND
    1 TS       -  19   0 systemd
  812 FF      40  59   - irq_thread
 1024 RR      20  79   - audio_worker
 2048 DL       -  -5   - control_loop
```

上面输出里的 `CLS` 列把调度策略缩写成几个字母，`TS` 是普通分时任务，`FF` 是 FIFO，`RR` 是轮转，`B` 是 batch，`IDL` 是 idle，`DLN` 是 deadline；`RTPRIO` 只对 RT 任务有意义，普通任务的 `NI` 与 `PRI` 则遵循 nice 加 120 的关系。把这些字段和 `/proc/<pid>/sched` 对照，可以快速确认一个任务是否真的运行在预期的策略上。

权限检查是这套策略体系里容易被忽略的一环。调低 nice 值需要 `CAP_SYS_NICE` 或者足够的 `RLIMIT_NICE` 额度；把任务改成 `SCHED_FIFO` 或 `SCHED_RR` 需要 `CAP_SYS_NICE`，或者任务拥有非零的 `RLIMIT_RTPRIO` 且目标优先级不超过这个限制；把任务改成 `SCHED_DEADLINE` 目前只允许持有 `CAP_SYS_NICE` 的进程操作，普通用户即使有 `RLIMIT_RTPRIO` 也无法使用 DL。

`sched_attr` 的 `sched_flags` 里有几个与实时任务密切相关的标志：`SCHED_FLAG_RESET_ON_FORK` 让任务 fork 出的子进程自动回到 `SCHED_NORMAL` 与 nice 0，避免一个 RT 服务调用 `fork()` 之后无意间制造出一批继承 RT 优先级的子进程；`SCHED_FLAG_DL_OVERRUN` 让 DL 任务在运行时超支时收到 `SIGXCPU`；`SCHED_FLAG_RECLAIM` 则允许 DL 任务使用带宽回收。

如果没有设置 `SCHED_FLAG_RESET_ON_FORK`，`SCHED_FIFO` 任务 fork 出的子进程会继承相同的 RT 策略与优先级。很多「线上突然出现几十个高优先级进程」的事故都源于此：一个 RT 服务 fork 出工作进程，工作进程又 fork，最终整台机器被同优先级的 RT 任务填满，排查时才发现问题不在调度器，而在 fork 语义。

## SCHED_FIFO、SCHED_RR 与 sched_yield

RT 调度类使用 1 到 99 的优先级，数值越大优先级越高，这套体系与普通任务的 nice 值是彼此独立的。一个 RT 优先级为 1 的任务，仍然会压过 nice 为 -20 的普通任务；把任务从 `SCHED_NORMAL` 切换到 `SCHED_FIFO` 时，必须同时给出 1 到 99 的 RT 优先级，否则内核会以参数不合法拒绝这次调用。

`SCHED_FIFO` 的规则可以用三句话概括：同优先级的任务按先进先出排队，一个任务一旦开始运行就会一直运行到它主动阻塞、让出、退出或者被更高优先级的 RT 任务抢占；更高优先级的 RT 任务可以随时抢占它；它没有时间片的概念，不会因为「跑得久了」而被换下 CPU。

第三条规则正是 `SCHED_FIFO` 最危险的地方。一个进入死循环的 `SCHED_FIFO` 任务会让同优先级与更低优先级的任务永远得不到 CPU，包括所有普通任务；如果这个任务跑在单核机器上，系统会彻底失去响应，连一个用来登录并杀掉它的 shell 都抢不到 CPU。

任务主动让出 CPU 的方式有三种：调用会阻塞的系统调用进入睡眠，显式调用 `sched_yield()`，或者退出。一个从不睡眠、不调 `sched_yield()` 的 `SCHED_FIFO` 任务，在它结束之前就是这台机器上的最高统治者。

`SCHED_RR` 与 `SCHED_FIFO` 的唯一差别是引入了时间片。同优先级的 RR 任务按时间片轮转，时间片耗尽后被放到该优先级队列的队尾；时间片长度由 `/proc/sys/kernel/sched_rr_timeslice_ms` 控制，默认是 100 毫秒，可以在运行时调整。

```bash
$ cat /proc/sys/kernel/sched_rr_timeslice_ms
100
$ echo 20 > /proc/sys/kernel/sched_rr_timeslice_ms
```

上面这段操作把 RR 时间片从 100 毫秒改成了 20 毫秒，改小之后同优先级任务之间的轮转更快，但上下文切换也更频繁。需要注意的是时间片只在同优先级的 RR 任务之间起作用，一个 RR 任务遇到更高优先级的 FIFO 或 RR 任务时，照样会被立刻抢占。

100 毫秒的默认时间片对实时任务来说相当长。如果你期望一个需要每隔几毫秒响应的任务靠 RR 轮转来保证及时性，它很可能在一个时间片内就错过了截止时间；RR 解决的是「同优先级任务之间不要互相饿死」，不是「提供低延迟保证」。

同一个优先级上可以同时存在 FIFO 与 RR 任务，它们共用该优先级的队列结构。由于 FIFO 任务没有时间片，一旦一个 FIFO 任务先运行，它会一直占住 CPU，同优先级的 RR 任务永远等不到轮转机会；混用这两种策略时，最稳妥的做法是把它们放在不同优先级上，或者确保 FIFO 任务会主动阻塞。

`chrt` 是设置与查看调度策略最常用的命令行工具，注意 `chrt -p PID` 是查看指定进程，启动新程序时把策略与优先级放在命令前面即可。

```bash
# 把正在运行的 12345 设为 SCHED_FIFO 优先级 50
$ chrt -f 50 -p 12345
# 查看当前策略与优先级
$ chrt -p 12345
pid 12345's current scheduling policy: SCHED_FIFO
pid 12345's current scheduling priority: 50
# 启动新进程时直接指定策略，避免运行中途切换的窗口
$ chrt -r 40 ./data_processor
```

上面这段命令里，`-f` 表示 `SCHED_FIFO`，`-r` 表示 `SCHED_RR`，`-p` 表示操作已存在的 PID；在服务化环境里，这些设置通常写进 systemd 单元，让进程从启动那一刻就带着正确的策略与优先级运行。

```ini
# systemd 服务单元中的实时调度配置
[Service]
CPUSchedulingPolicy=fifo
CPUSchedulingPriority=40
LimitRTPRIO=40
CPUAffinity=2 3
```

上面这段配置里，前两行设置策略与 RT 优先级，`LimitRTPRIO=40` 给服务进程留下最高 40 的 `RLIMIT_RTPRIO` 额度，`CPUAffinity=2 3` 把任务限制在 2 号与 3 号 CPU 上。把 RT 任务绑定到固定 CPU 可以避免它被负载均衡迁到缓存未预热的核上，也缩小了它与普通任务的竞争范围。

`RLIMIT_RTPRIO` 默认是 0，可以用 `ulimit -r` 查看；普通用户在没有 `CAP_SYS_NICE` 的情况下，只要该额度非零，就可以在额度以内切换 RT 策略与优先级。容器运行时通常把这个额度设为 0，这解释了为什么你在容器里直接调 `chrt` 经常会拿到操作不允许的错误。

RT 优先级与 nice 值之间没有任何换算关系，一个 `SCHED_FIFO` 优先级 1 的任务会压过所有 fair 任务，无论对方的 nice 是不是 -20。把任务设成 RT 之前，先确认它确实需要绕过公平调度；如果你只是希望某个普通任务多拿一点 CPU，调小 nice 或者提高 cgroup 权重就够了，不需要动用 RT 优先级。

`SCHED_RR` 的时间片在时钟中断里递减，时间片耗尽的任务被放到同优先级队列的尾部，随后内核重新挑选该优先级上排在最前面的任务。这个过程只发生在同优先级的 RR 任务之间，而且任务在时间片中途被更高优先级 RT 任务抢占时，它剩余的时间片通常会被保留，等它再次被调度时继续使用。

`sched_yield()` 的语义在不同调度类里并不相同，值得单独说明。在 RT 类里，它把当前任务移到同优先级队列的队尾，如果同优先级没有其他任务，当前任务会被立刻再次选中，效果接近于空操作；在 `SCHED_DEADLINE` 里，它直接放弃剩余运行时并被节流到下一个周期。

在 CFS 与 EEVDF 的 fair 类里，`sched_yield()` 的效果要弱得多：Linux 6.6 的 `yield_task_fair()` 在运行队列里只有当前任务时直接返回，其他情况下把当前实体的虚拟截止时间往后推一个 slice，让其他实体有机会被选中。**sched_yield 不是同步原语，它只改变排队顺序，不保证别人拿到 CPU。**

用 `sched_yield()` 实现「等一等」是常见的反模式。在单线程或者低竞争的 fair 环境里，它几乎不会产生任何等待效果，循环仍然以接近满速的节奏空转；在 RT 环境里，同优先级没有其他任务时效果同样微弱。正确的等待方式永远是条件变量、futex 或者事件通知这类显式同步原语。

`man 2 sched_yield` 对这个调用有一句很克制的说明，大意是它适用于调用者不再需要 CPU、但希望其他任务获得机会的场景，不应该被用作同步手段。在多核系统上把 `sched_yield()` 当同步原语使用，会产生难以复现的时序问题，因为另一个 CPU 上的线程可能根本没有在等这次让出。

## 实时任务的两道安全阀：RT 节流与优先级继承

一个失控的 `SCHED_FIFO` 任务足以让整台机器失去响应，内核在 Linux 2.6 后期引入了 RT 节流（Real-Time Throttling）作为第一道安全阀。它的思路很直接：给每个 CPU 上的 RT 运行队列设定一个周期内的运行预算，预算用完就强制节流，直到下一个周期重新补充。

预算由两个内核参数控制，`sched_rt_period_us` 默认是 1000000 微秒，也就是 1 秒；`sched_rt_runtime_us` 默认是 950000 微秒，也就是 950 毫秒。在默认配置下，一个 CPU 上的 RT 任务在每个 1 秒周期内最多累计运行 950 毫秒，超出之后该 CPU 的 RT 队列会被标记为节流，剩下的 50 毫秒留给普通任务。

```bash
$ sysctl kernel.sched_rt_period_us kernel.sched_rt_runtime_us
kernel.sched_rt_period_us = 1000000
kernel.sched_rt_runtime_us = 950000
```

上面输出里的 950000 与 1000000 就是默认的 95% 预算。留出的 5% 窗口看起来很小，但它保证了即使在 RT 任务失控的场景下，普通任务仍然能获得一点 CPU，运维人员才有机会登录系统、定位并杀掉那个失控的任务。

这个预算按每个 CPU 的 RT 运行队列分别记账，由周期定时器在每个周期开始时把 `rt_time` 减去一个周期的预算并更新节流状态。Linux 6.6 默认关闭 `RT_RUNTIME_SHARE` 特性，一个 CPU 上闲置的 RT 预算不会自动借给另一个繁忙的 CPU，因此一台 8 核机器上最多可以同时有 8 个 CPU 各自跑满 950 毫秒的 RT 时间，而不是全局共享 950 毫秒。

内核文档对这两个参数的取值范围给了很保守的限制，`sched_rt_runtime_us` 可以设为 -1 到 `sched_rt_period_us` 之间的值，但把周期设得太小或者把运行时设得太小都可能导致系统无法向前推进，因为迁移线程与内核工作线程本身也依赖实时调度。调整这两个参数之前，先确认你有带外管理手段，并理解它同时影响 RT 节流与 DL 准入。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["周期开始 t=0"] --> B["RT 任务累计运行 950ms"]
    B --> C["rt_time 达到 rt_runtime<br/>rt_throttled 置位"]
    C --> D["RT 队列被节流<br/>剩余 50ms 交给普通任务"]
    D --> E["下一周期开始<br/>预算重置，RT 重新入队"]

    classDef start fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef run fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef throttle fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    classDef fair fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class A start
    class B run
    class C,D throttle
    class E fair
```

如上图所示，节流不是把 RT 任务杀掉，而是把它们暂时移出可运行集合，等下一个周期再把预算与运行机会还回来。被节流的 RT 任务会经历一段最长约 50 毫秒的停顿，对真正需要确定性的实时任务来说，这个停顿已经足以让它错过截止时间；所以**RT 节流是系统留给自己的最后一条生路，它用确定性的损失换取可恢复性。**

把 `sched_rt_runtime_us` 写成 -1 会彻底关闭 RT 节流，让 RT 任务不再受预算约束；内核文档明确警告这是危险操作，只有在所有 RT 任务的行为都经过严格验证、并且你能够接受系统失去响应风险的场景下才值得考虑。把一个关键参数改成 -1 之前，先想清楚机器失去响应时你有没有带外管理通道。

RT 节流的预算作用于每个 CPU 的 RT 运行队列，在开启 `CONFIG_RT_GROUP_SCHED` 之后，每个 cgroup 的 RT 任务组会有自己的 `cpu.rt_period_us` 与 `cpu.rt_runtime_us`。默认情况下所有预算都分给根组，新建子组的 RT 运行时预算为 0，你必须先从根组划出一部分预算给子组，该组才能运行 RT 任务。

这也是把 cgroup v1 的 RT 组调度用对的关键步骤：子组的预算从父组的额度里切分，兄弟组的 `runtime/period` 之和不能超过父组，任何一个组的预算也不能超过全局的 `sched_rt_runtime_us / sched_rt_period_us`。按内核文档的建议，把带宽分给子组时应当同步调低根组预算，再把差额分配给子组，否则根组自身的 RT 任务与子组仍然共享同一份全局上限，隔离效果会打折扣。

cgroup v1 的 CPU 控制器提供了 `cpu.rt_runtime_us` 与 `cpu.rt_period_us`，让不同租户的 RT 预算彼此隔离；cgroup v2 到今天仍然没有把 RT 带宽控制纳入统一层级，相关补丁还停留在 RFC 阶段。从 v1 迁移到 v2 时，如果一个系统依赖 RT 组带宽隔离，就需要重新评估方案，或者保留 v1 控制器与 v2 混合挂载。

RT 节流带来的可观测入口在 `/proc/sched_debug` 的每个 CPU 的 RT 运行队列里，可以看到 `rt_nr_running`、`rt_throttled`、`rt_time` 与 `rt_runtime` 几个字段。当 `rt_throttled` 为 1 且 `rt_time` 接近 `rt_runtime` 时，说明这个 CPU 上的 RT 任务已经撞到预算；这时要么是负载确实超出了配置，要么是有 RT 任务在不必要地消耗 CPU。

```bash
$ grep -A 8 'rt_rq' /proc/sched_debug
#  .rt_nr_running                 : 2
#  .rt_throttled                  : 1
#  .rt_time                       : 950012.345
#  .rt_runtime                    : 950000.000
```

上面这段输出里，`rt_time` 已经略高于 `rt_runtime`，`rt_throttled` 为 1，说明当前 CPU 的 RT 队列正处在节流状态。要定位是哪个任务耗尽了预算，可以结合 `ps -eo pid,cls,rtprio,comm` 与 `sched_switch`、`sched_stat_runtime` 这类 tracepoint 查看 RT 任务的运行时间分布。

除了依赖节流窗口，生产系统还会准备几条带外恢复通道：IPMI 或串口控制台、硬件看门狗、以及一个预先启动的救援 shell。救援 shell 的优先级可以设得比业务 RT 任务更高，或者绑定到独立的 CPU 上，这样即使业务 RT 任务失控，运维仍然有一条能进系统的路；这与内核保留 `stop_sched_class` 是同一个思路。

第二道安全阀是优先级继承（Priority Inheritance，PI），它要解决的是优先级反转问题。优先级反转指的是高优先级任务被低优先级任务间接阻塞：低优先级任务 L 先获取一把互斥锁，高优先级任务 H 抢占 L 之后尝试获取同一把锁而被阻塞，此时中优先级任务 M 就绪并抢占了 L，于是 H 等待的锁被 L 持有，而 L 又因为 M 的抢占无法运行，H 就被 M 间接阻塞了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant L as 低优先级任务 L
    participant M as 中优先级任务 M
    participant H as 高优先级任务 H
    participant K as 内核 PI 机制
    L->>L: 获取互斥锁
    H->>K: 抢占 L 并尝试加锁
    K-->>H: H 阻塞在锁上
    K->>L: 临时继承 H 的优先级
    M->>M: 就绪，但无法抢占 L
    L->>L: 继续运行并释放锁
    K->>L: 恢复 L 原有的优先级
    K-->>H: H 获得锁并继续运行
```

如上图所示，优先级继承的做法是：当高优先级任务 H 阻塞在低优先级任务 L 持有的锁上时，内核临时把 L 的优先级提升到 H 的水平，使 M 无法抢占 L；L 得以继续运行、释放锁，随后内核恢复 L 原有的优先级，H 获得锁并继续执行。**优先级继承把无界的等待压缩成持锁者临界区的长度。**

这个机制最著名的案例是 1997 年 NASA 火星探路者号（Mars Pathfinder）的反复重启。系统中的低优先级气象数据任务 `ASI/MET` 持有一把信息总线互斥锁，高优先级的总线管理任务 `bc_dist` 需要同一把锁，而中优先级的通信任务在中间抢占了气象任务，导致高优先级总线任务长时间无法获得锁，看门狗超时触发系统重启；地面团队最终通过为相关互斥锁启用优先级继承解决了这个问题。

这段事故还留下一个工程教训：优先级反转不是理论上的极端情况，只要高优先级任务与低优先级任务共享一把锁，中间优先级任务的负载就可能把等待时间拉长到无法预测。事后复盘时，团队确认问题不在于某个任务运行太慢，而在于共享锁没有携带优先级继承属性，导致高优先级任务被一个与本该无关的中优先级任务间接拖住。

Linux 的 PI 实现主要围绕 `rt_mutex` 展开，内核里的可睡眠实时互斥锁在阻塞链上传播优先级；用户态通过 futex 的 PI 接口使用这项能力，glibc 里对应的属性是 `PTHREAD_PRIO_INHERIT`。`task_struct` 里的 `prio` 是生效优先级，`normal_prio` 保留名义优先级，PI 提升时改的是 `prio`，释放锁后再恢复，这样临时提升不会污染任务原本的优先级配置。

内核在提升与恢复优先级时会发出 `sched_pi_setprio` tracepoint，你可以用 `perf trace -e sched:sched_pi_setprio` 或者 ftrace 观察哪个任务因为等待锁被临时提升了优先级、提升到了多少。当线上出现「某个低优先级线程突然跑得很凶」的现象时，这条 tracepoint 往往能直接把它和优先级继承联系起来。

优先级继承的实现比表面看起来复杂，`rt_mutex` 需要维护每个等待者的 `rt_mutex_waiter` 节点，在加锁、解锁、任务退出与超时路径上更新等待链，并通过 `rt_mutex_setprio()` 调整持有者的生效优先级。等待链越长，加锁与解锁时需要遍历的节点越多，这也是带 PI 的互斥锁在有竞争时比普通互斥锁慢得多的原因。

```c
/* 创建一个支持优先级继承的互斥锁 */
pthread_mutexattr_t attr;
pthread_mutexattr_init(&attr);
pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);
pthread_mutex_init(&mutex, &attr);
```

上面这段代码只改了一个属性，却会显著改变互斥锁的内部实现与竞争路径。默认的 `pthread_mutex` 不支持优先级继承，需要显式设置 `PTHREAD_PRIO_INHERIT`；PI 版本的 futex 需要维护等待者链、在加锁与解锁时传播和恢复优先级，有竞争时的开销明显高于普通互斥锁，所以它默认不启用。

在不需要严格实时保证的场景里付出 PI 的代价没有意义，一个普通的 Web 服务不需要 `PTHREAD_PRIO_INHERIT`；只有实时任务与普通任务共享锁、且实时任务的截止时间会影响系统正确性时，这笔代价才值得付。即便如此，**优先级继承只对支持 PI 的锁有效，混用普通锁会让继承链断开。**

PI 的优先级提升还会沿着锁的持有链传播。如果 H 等待 L1 持有的锁，而 L1 又在等待 L2 持有的锁，那么 L2 的优先级也会被提升，即使它从未直接与 H 交互；这种传播在链很长时会让多个任务的生效优先级都发生变化，释放锁时必须沿着链条准确恢复每一级，恢复过程本身也可能触发新的调度决策。

等待链如果成环，就会从优先级继承问题变成死锁问题。Linux 的 `rt_mutex` 实现了死锁检测，当等待链上检测到环时，当前的加锁操作会返回 `EDEADLK`，用户态 futex PI 的 `FUTEX_LOCK_PI` 同样可以返回这个错误码；但这个检测只覆盖由 `rt_mutex` 构成的等待环，如果环上有一段是普通信号量、自旋锁或者非 PI 互斥锁，检测就无法覆盖。

优先级的传播还会带来一个反直觉的现象：一个从未与高优先级任务直接交互的低优先级线程，可能因为处在锁链下游而被提升到很高的优先级，进而长时间占用 CPU。设计实时系统时，锁的持有链要尽量短，最好做到「一把锁只保护一段很短的临界区」，不要在多把锁之间形成复杂的嵌套关系。

PI 机制建立在固定的 RT 优先级 0 到 99 上，对 `SCHED_DEADLINE` 的截止时间继承支持并不完整，内核文档把 deadline inheritance 列为仍待完善的方向。这意味着在 DL 任务与普通任务共享锁的设计里，优先级继承并不能完整表达「谁的截止时间更近」，更稳妥的做法是避免让 DL 任务等待一把可能被低优先级任务长期持有的锁。

最后还有一类实践问题与 PI 无关：锁被持有太久。即使启用了优先级继承，高优先级任务也要等持锁者把临界区跑完，如果持锁者执行了一次磁盘 I/O 或者一段长循环，继承来的优先级只能保证它尽快跑，却不能缩短它要做的事；实时系统里的锁设计要让临界区尽可能短，并且避免在持锁期间做阻塞操作。

## SCHED_DEADLINE：三参数、EDF、CBS 与准入控制

`SCHED_FIFO` 与 `SCHED_RR` 用相对优先级表达「谁比谁重要」，优先级数值本身没有时间含义；当系统里有多组周期性任务、每组都有自己的截止时间要求时，只靠排一个全局优先级序列很难判断配置是否可调度。Linux 3.14 引入的 `SCHED_DEADLINE` 换了一种表达方式，用三个时间参数直接描述任务的时序需求。

三个参数分别是 `sched_runtime`、`sched_deadline` 与 `sched_period`，单位都是纳秒，语义是：任务每经过一个 `period` 的周期，最多需要 `runtime` 的 CPU 时间，并且这些 CPU 时间必须在周期开始后的 `deadline` 时间内获得。内核要求 `runtime <= deadline <= period`，如果 `period` 传 0，内核会把它当作等于 `deadline`。

时间参数的取值范围也有边界，`/proc/sys/kernel/sched_deadline_period_min_us` 默认是 100 微秒，`/proc/sys/kernel/sched_deadline_period_max_us` 默认是 2 的 22 次方微秒，约 4.19 秒。这两个参数限制的是周期的上下界，而不是 DL 的总带宽上限，很多资料把它们误当成带宽开关，实际控制准入带宽的是下一段要讲的 `sched_rt_runtime_us`。

```c
/* 声明一个 DL 任务：每 100ms 一个周期，需要 20ms CPU，必须在 80ms 内完成 */
struct sched_attr attr = {
    .size = sizeof(attr),
    .sched_policy = SCHED_DEADLINE,
    .sched_runtime  = 20 * 1000 * 1000,  /* 20ms */
    .sched_deadline = 80 * 1000 * 1000,  /* 80ms */
    .sched_period   = 100 * 1000 * 1000, /* 100ms */
};

syscall(SYS_sched_setattr, 0, &attr, 0);
```

上面这段代码把当前线程设成了 DL 任务，它的利用率是 `20/100` 等于 0.2。`chrt` 也支持直接启动 DL 任务，用 `-d` 指定 deadline 策略、`-T` 指定 runtime、`-D` 指定 deadline、`-P` 指定 period，例如 `chrt -d -T 20000000 -D 80000000 -P 100000000 0 ./control_loop`。

```bash
$ chrt -d -T 20000000 -D 80000000 -P 100000000 0 ./control_loop
$ chrt -p $(pgrep control_loop)
pid 1234's current scheduling policy: SCHED_DEADLINE
```

上面命令把 `control_loop` 放进了一个每 100 毫秒获得 20 毫秒 CPU、截止时间为 80 毫秒的预留里。需要注意所有时间参数都以纳秒为单位，且要求 `runtime <= deadline <= period`，写成 `runtime > deadline` 会直接被内核以参数不合法拒绝。

`SCHED_DEADLINE` 的核心调度算法是 EDF（Earliest Deadline First），在所有可运行的 DL 任务中选择调度截止时间最早的那个运行。EDF 的理论性质是：在单处理器、任务相互独立、可抢占且相对截止时间等于周期（`D = P`）的前提下，只要所有任务的利用率之和不超过 1，EDF 就能保证所有截止时间被满足；如果某些任务 `D < P`，可以用密度 `WCET / min(D, P)` 之和不超过 1 作为充分条件。

**EDF 在单核上的最优性有前提，Linux 的准入控制也只是利用率检查。** 在多处理器上，全局 EDF 并不是最优算法，存在总利用率略高于 1 却仍然错过截止时间的任务集，这就是 Dhall 效应；Linux 使用基于利用率的准入测试，它是一个保守的充分条件，能通过测试说明大概率可调度，不通过则直接拒绝。

把利用率算一遍就能理解准入检查的尺度。假设有两组 DL 任务，A 每 100 毫秒需要 30 毫秒 CPU，利用率是 0.3，B 每 100 毫秒需要 50 毫秒 CPU，利用率是 0.5，两者之和 0.8 小于单核默认上限 0.95，在单核 root domain 上可以通过准入；如果 B 的运行时涨到 65 毫秒，总利用率变成 0.95，刚好卡在边界上；如果 B 再涨到 70 毫秒，总利用率 1.0 超过上限，`sched_setattr()` 会返回 `EBUSY`。

在 8 核机器上，默认的 DL 准入上限是 `8 × 0.95 = 7.6` 个 CPU 的利用率，而不是每核各自 0.95。全局 EDF 会把任务迁移到任意可用的 CPU 上，所以准入按 root domain 的总容量计算；如果你用 cpuset 把 root domain 切成多个分区，每个分区会各自计算自己的准入上限，这也是把 DL 任务绑定到专用 CPU 集合的常用办法。

EDF 负责在可运行任务里挑选截止时间最早的那个，CBS（Constant Bandwidth Server）则负责约束每个任务实际消耗的运行时。系统给每个 DL 任务维护两个状态量：剩余运行时 `remaining runtime` 与调度截止时间 `scheduling deadline`，任务每次被唤醒时，CBS 会根据当前剩余运行时与剩余截止时间的比例决定是否重置预算。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["DL 任务被唤醒"] --> B{"remaining/(deadline-now) &gt; runtime/period<br/>或截止时间已过"}
    B -->|"是"| C["重置 scheduling deadline = now + deadline<br/>remaining runtime = runtime"]
    B -->|"否"| D["沿用当前预算与截止时间"]
    C --> E["EDF：选择 scheduling deadline 最早的任务"]
    D --> E
    E --> F["运行并扣减 remaining runtime"]
    F --> G{"remaining runtime <= 0"}
    G -->|"否"| E
    G -->|"是"| H["任务被节流到 scheduling deadline"]
    H --> I["补充：deadline += period，runtime += runtime"]
    I --> E

    classDef wake fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef calc fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef pick fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef throttle fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class A wake
    class B,C,D,I calc
    class E,F,G pick
    class H throttle
```

如上图所示，CBS 把每个任务限制在它声明的带宽之内：任务实际运行多少，剩余运行时就被扣掉多少；当剩余运行时归零，任务进入节流状态，直到调度截止时间到来才补充新的周期预算，补充时 `scheduling deadline` 增加一个 `period`，`remaining runtime` 增加一个 `runtime`。

**DL 任务的超额不会破坏别人，CBS 会把它自己节流到下一个周期。** 如果任务实际消耗超过了声明的 `runtime`，它会被 CBS 延后并在剩余周期里失去运行资格，从而不会挤占其他 DL 任务的预留；内核还提供 `SCHED_FLAG_DL_OVERRUN` 标志，任务超支时可以收到 `SIGXCPU` 信号，方便应用自己记录这次超支。

CBS 的预算重置条件可以写成 `remaining runtime / (scheduling deadline - now) > runtime / period`，或者调度截止时间已经落在当前时间之前。前一个条件判断的是「按当前剩余预算与剩余截止时间，这个任务是否还有足够的带宽；如果不满足，就认为它之前的预算已经过时，重新给它一个完整的周期预算与新的截止时间」。这个规则保证了任务即使在周期中多次被唤醒，也不会把同一份 `runtime` 反复使用。

除了 CBS 的独立记账，Linux 还支持带宽回收：当一个 DL 任务阻塞时，它未用完的带宽不会立刻被别人拿走，而是要等它的 0-lag 时间过去之后才进入可回收状态；设置 `SCHED_FLAG_RECLAIM` 后，内核用 GRUB（Greedy Reclamation of Unused Bandwidth）算法把空闲带宽回收给其他 DL 任务使用，让预留不会因为任务暂时阻塞而白白浪费。

GRUB 的 0-lag 时间是 `scheduling deadline - (remaining runtime × period) / runtime`，它表示这个任务如果继续按声明带宽运行，最早在什么时候会把自己的剩余预算用完。在这个时间点之前，任务虽然阻塞了，但它仍然可能醒来并消耗剩余的 `runtime`，所以带宽不能立刻被回收；过了 0-lag 时间，内核才认为这部分带宽在剩余周期里确实用不到了，可以借给其他 DL 任务。

准入控制是 `SCHED_DEADLINE` 与 `SCHED_FIFO` 最本质的差别。调用 `sched_setattr()` 把任务切到 DL 时，内核会检查整个 root domain 上所有 DL 任务的带宽之和是否超过上限，超过就返回 `EBUSY` 并拒绝这次设置；这个上限的计算方式是 `CPU 数量 × (sched_rt_runtime_us / sched_rt_period_us)`，默认是 CPU 数量的 95%。

```bash
# 查看 8 核机器上的 DL 准入上限来源：0.95 × 8 = 7.6 个 CPU 的带宽
$ sysctl kernel.sched_rt_period_us kernel.sched_rt_runtime_us
kernel.sched_rt_period_us = 1000000
kernel.sched_rt_runtime_us = 950000
```

上面这段配置说明 DL 的准入上限与 RT 节流共用同一对内核参数，默认把 5% 的 CPU 留给普通任务与内核自身。这个设计带来的一个直接后果是：把 `sched_rt_runtime_us` 设为 -1 不仅会关闭 RT 节流，也会关闭 DL 的准入带宽限制，让 DL 任务可以超额订阅系统。

准入控制让「声明即保证」成为可能，但这份保证有几个前提条件：应用声明的 `runtime` 必须覆盖真实的最坏执行时间，任务不能通过 fork 产生新的 DL 子任务（内核直接禁止 DL 任务 fork），CPU 上不能有超出预算的高优先级干扰，也不能长期依赖全局 EDF 在多核上的理想性质。任何一个前提被打破，声明出来的截止时间都不再是有意义的承诺。

DL 任务的 `sched_yield()` 语义也与 RT 不同，它会直接放弃当前剩余的运行时并被节流到下一个周期。这个行为适合那些完成一轮工作后希望等到下一个周期再被唤醒的任务，但它同样不应该被当作同步原语使用；如果任务在周期中间提前完成，显式阻塞到下一个周期通常比 `sched_yield()` 更容易理解。

DL 任务的 CPU 亲和性还有一个特殊限制：它不能把亲和性掩码缩小到小于创建时所在的 root domain，直接调用 `sched_setaffinity()` 通常不会得到你想要的结果。正确的做法是用 cpuset 控制器创建受限的 root domain，把 CPU 集合划分出去，再将 DL 任务放进这个 cpuset 分区里。

关于 DL 的运行状态，`/proc/<pid>/sched` 会列出 `dl.runtime` 与 `dl.deadline` 两个条目，前者是剩余运行时，后者是调度截止时间；不过这个接口不更新剩余运行时，想拿到动态值要调用 `sched_getattr()` 并传入 `SCHED_GETATTR_FLAG_DL_DYNAMIC`，返回的 `sched_deadline` 会换算成 `CLOCK_MONOTONIC` 时间基准。

验证一个 DL 任务集是否真的可调度，除了在应用里埋点记录每次作业的完成时间之外，还可以用 `rt-app` 这类工具构造周期性的合成负载。`rt-app` 读取一份 JSON 配置，按里面声明的 `dl-runtime`、`dl-period` 与 `dl-deadline` 创建 DL 线程，并统计每次作业的执行时间与截止时间错过情况。

```json
{
  "tasks": {
    "control": {
      "policy": "SCHED_DEADLINE",
      "dl-runtime": 20000,
      "dl-period": 100000,
      "dl-deadline": 80000
    },
    "logger": {
      "policy": "SCHED_FIFO",
      "priority": 10,
      "runtime": 2000,
      "sleep": 98000
    }
  },
  "global": { "duration": 10 }
}
```

上面这份配置让 `control` 每 100 毫秒获得 20 毫秒 CPU、截止时间 80 毫秒，同时让一个 FIFO 优先级 10 的 `logger` 每 100 毫秒运行 2 毫秒，两者一起跑 10 秒。用 `rt-app` 的好处是参数以声明方式给出，容易复现实验；当 `control` 出现截止时间错过时，你可以逐步增加 `logger` 的负载，观察它与 DL 任务在调度类层次上的相互影响。

`SCHED_DEADLINE` 适合那些 CPU 需求周期性强、可预测、有明确截止时间的任务，例如每帧编解码必须在帧间隔内完成的音视频处理、固定采样周期的工业控制循环以及周期性的金融风控计算。它不适合事件驱动、CPU 需求不可预测的任务，也不适合长跑型计算任务，因为这两类任务都无法给出可信的 `runtime` 声明。

还有一条容易被忽略的约束是：DL 任务与 RT 任务之间同样遵守调度类的严格层次，任何可运行的 DL 任务都会压过 RT 任务，无论 RT 任务的优先级是不是 99。把一批系统里的高优先级线程设成 RT 99，并不能阻止一个 DL 任务插到它们前面；如果两类任务需要共存，你必须接受 DL 类优先于 RT 类这个事实，并在容量规划时把 DL 的准入利用率考虑进去。

## 其它策略、容器权限与观测

`SCHED_BATCH` 在实现上仍属于 fair 调度类，它的设计意图是告诉内核「这个任务不追求响应性，可以多运行一会儿来减少切换开销」。在 6.6 的 `check_preempt_wakeup()` 里，策略不是 `SCHED_NORMAL` 的任务不会触发唤醒抢占，所以 batch 任务不会因为自己刚被唤醒就去抢占正在运行的普通任务，这也是它与普通任务最明显的差别。

在 EEVDF 或 CFS 的份额计算里，`SCHED_BATCH` 仍然按 nice 与 cgroup 权重参与竞争，它并没有拿到额外的 CPU 份额，只是改变了唤醒抢占与部分放置细节。实践中它的收益有限，如果你只是想让某个批处理任务少抢 CPU，用 nice 降低权重或者用 cgroup 权重限制它通常更直接，也更容易观测。

`SCHED_IDLE` 的语义是「只有在系统没有其他可运行任务时才运行」，实现上它仍然挂在 `fair_sched_class` 上，权重是 `WEIGHT_IDLEPRIO`，只有 3，而 nice 19 的权重是 15。由于权重极低，`SCHED_IDLE` 任务在与其他普通任务竞争时几乎拿不到 CPU，但只要系统有哪怕一点空闲时间，它仍然可以跑起来。

`SCHED_IDLE` 适合日志压缩、索引重建、数据备份这类没有时间要求、又不想浪费空闲 CPU 的后台任务。但如果你给一个「后台任务」设了完成时间期望，比如每天必须跑完的备份，把它设为 `SCHED_IDLE` 就可能在高负载机器上一直做不完；这种场景应该用 nice 调低优先级，而不是把任务放进几乎拿不到 CPU 的 idle 策略。

把用户能接触到的策略按表达方式排开，大致是一条从相对份额到绝对承诺的谱系：普通任务在 fair 类里按权重分享 CPU，RT 任务在 rt 类里按优先级抢占，DL 任务在 dl 类里按虚拟截止时间排队，而 `SCHED_IDLE` 虽然名字里带 idle，本质上仍是 fair 类里权重最低的一档，并非独立的 idle 调度类。

| 策略 | 所属调度类 | 表达方式 | 抢占与时间片 | 权限要求 | 典型用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `SCHED_NORMAL` | fair | nice 与组权重 | 按权重与唤醒规则抢占 | 普通用户可调低优先级 | 绝大多数普通任务 |
| `SCHED_BATCH` | fair | nice 与组权重 | 不触发唤醒抢占 | 普通用户 | 批处理、后台计算 |
| `SCHED_IDLE` | fair | 极低权重 | 其他任务可抢占 | 普通用户 | 空闲时运行的维护任务 |
| `SCHED_FIFO` | rt | RT 优先级 1-99 | 无时间片，运行到阻塞或让出 | `CAP_SYS_NICE` 或 `RLIMIT_RTPRIO` | 短小、可控的实时处理 |
| `SCHED_RR` | rt | RT 优先级加时间片 | 同优先级时间片轮转 | `CAP_SYS_NICE` 或 `RLIMIT_RTPRIO` | 同优先级实时任务分时 |
| `SCHED_DEADLINE` | dl | runtime、deadline、period | EDF 加 CBS 预算 | 仅 `CAP_SYS_NICE` | 周期性、可预测的实时任务 |

这张表里最值得对照的是「表达方式」一列：普通任务、RT 任务表达的都是相对关系，它们的结果取决于系统里还有谁在竞争；只有 `SCHED_DEADLINE` 表达的是绝对的时间承诺，它的效果可以通过利用率与准入控制在设计阶段验证，代价是需要准确声明运行时并接受内核的准入拒绝。

容器里的实时调度默认是被收紧的。容器运行时通常把 `RLIMIT_RTPRIO` 设为 0，并且不授予 `SYS_NICE` 能力，普通用户即使在容器里拥有 root，也无法直接切换到 RT 策略；要放开这个限制，需要在容器配置里显式增加能力与额度，例如 Docker 的 `--ulimit rtprio=40 --cap-add SYS_NICE`。

```bash
# Docker：放开 RT 优先级额度并授予 SYS_NICE 能力
$ docker run --ulimit rtprio=40 --cap-add SYS_NICE --rm -it my-rt-image

# Kubernetes：通过 securityContext 授予 SYS_NICE 能力
# securityContext:
#   capabilities:
#     add: ["SYS_NICE"]
```

上面这些配置只是让容器里的进程有能力调用 `sched_setscheduler()` 或 `sched_setattr()`，并不等于容器就获得了确定性的实时性。容器运行时默认限制 RT 权限，除了权限模型之外还有一个更根本的原因：RT 任务不受 CFS 带宽控制管辖，它会绕过 `cpu.max` 的限制去抢占宿主机上的 CPU。

cgroup v2 的 `cpu.max` 通过 CFS 带宽控制限制普通任务的 CPU 使用量，而 `SCHED_FIFO`、`SCHED_RR` 与 `SCHED_DEADLINE` 都属于更高调度类，它们的执行不会计入 fair 类的配额；一个容器里的 RT 任务完全可能超出容器声明的 CPU 限制，去抢走同一台机器上其他容器的 CPU 时间，形成跨容器干扰。

真正约束容器 RT 任务的机制主要是宿主机全局的 RT 节流与 DL 准入控制，以及 cgroup v1 时代的 RT 组带宽。对于多租户集群，这意味着开放 RT 权限前必须评估宿主机整体的 RT 负载，最好把 RT 工作负载隔离到专用节点、绑定到独立 CPU 集合，必要时在 v1 环境里为不同租户分配独立的 `cpu.rt_runtime_us` 预算。

Docker 在 v1 环境下还提供 `--cpu-rt-runtime` 与 `--cpu-rt-period` 两个参数来给容器设置 RT 带宽，但它们依赖 `CONFIG_RT_GROUP_SCHED` 与 cgroup v1 的 CPU 控制器，并且要求先设置周期再设置运行时。在 cgroup v2 环境里这两个参数不可用，容器里的 RT 任务只能受宿主机全局节流约束，这也是很多运行时升级到 cgroup v2 后需要重新审视实时负载隔离方案的原因。

systemd 的 `CPUQuota=` 与 `CPUWeight=` 只作用于 fair 调度类，它们不会限制容器或服务里的 RT 与 DL 任务；`AllowedCPUs=` 与 `CPUAffinity=` 则通过 cpuset 与亲和性缩小任务可运行的 CPU 集合，对实时任务同样有效。排查「容器 CPU 配额明明没满、宿主机却突然卡住」的问题时，先确认容器里有没有进程处在 RT 或 DL 类，再看全局 RT 节流预算是否被耗尽。

关于 cgroup v2 的层级、CPU 控制器与 PSI 的完整机制，我在 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|Cgroups 资源约束与压力感知]] 中展开过；容器能力与安全边界可以结合 [[云原生/容器运行时与镜像原理/06 容器安全边界与沙箱容器——Capabilities、Seccomp 与 Kata、gVisor 架构对比|容器安全边界与沙箱容器]] 一起看，这里只强调调度侧的结论：**实时性是系统属性，不是容器里一个可以单独配置出来的开关。**

观测实时任务的第一步是确认它到底在哪个调度类、以什么优先级运行，`chrt -p PID` 与 `ps -eo pid,cls,rtprio,pri,comm` 可以快速盘点；第二步是看调度属性与统计，`/proc/<pid>/sched` 里的 `policy`、`prio`、`dl.runtime` 与 `dl.deadline` 能告诉你任务当前的 DL 预算状态。

如果任务运行在 fair 类里，还可以用 `/proc/<pid>/schedstat` 看它在 CPU 上运行的时间与会话在运行队列里等待的时间，前提是 `/proc/sys/kernel/sched_schedstats` 已经打开；如果任务在 RT 类里，`schedstat` 依然可以给出运行与等待的累计值，但真正需要盯住的往往是 `/proc/sched_debug` 里的 `rt_throttled` 与 `rt_time`，因为对 RT 任务来说，被节流造成的停顿比排队等待更隐蔽。

```bash
$ chrt -p 2048
pid 2048's current scheduling policy: SCHED_DEADLINE
pid 2048's current scheduling priority: 0
$ grep -E 'policy|prio|dl\.(runtime|deadline)' /proc/2048/sched
policy                                   :               6
prio                                     :              -1
dl.runtime                               :       12000000
dl.deadline                              :    98000000000
```

上面输出里的 `policy` 为 6 表示 `SCHED_DEADLINE`，`dl.runtime` 是剩余运行时，`dl.deadline` 是调度截止时间；注意这个文件里的 deadline 使用内核内部时钟基准，用户态要调用 `sched_getattr()` 才能拿到换算成 `CLOCK_MONOTONIC` 的值，直接用 `echo` 或脚本比较这两个时间基准容易得出错误结论。

测量延迟抖动最常用的是 `cyclictest`，它让线程周期性地睡眠并统计每次被唤醒后到实际运行的时间差，`Max` 才是实时性评估的关键数字。测试时应该指定足够的运行时间、在模拟真实负载的环境里运行，并把测试线程绑定到目标 CPU 上，否则测出来的只是空闲机器的理想值。

```bash
$ cyclictest -p 90 -i 200 -m -n -D 60 -a 1
# T: 1 ( 5678) P:90 I:200 C: 300000 Min: 2 Act: 4 Avg: 3 Max: 37
```

上面输出里的 `Max: 37` 表示最坏情况下唤醒后等了 37 微秒才获得 CPU。如果你的业务截止时间是 100 微秒，这个数字看起来还有余量，但要注意 `cyclictest` 只测调度延迟这一段，不能代表端到端延迟；要评估端到端延迟，需要把中断响应时间、处理逻辑耗时与 I/O 延迟一起纳入测量。

还有一个常见的测量陷阱是在开着节能与频率调节的机器上测实时性。CPU 进入深 C-state 后重新唤醒需要额外时间，频率下降会让原本几十微秒的处理逻辑变成几百微秒；测试前应当用 `cpupower frequency-set -g performance` 固定频率、关闭不必要的 C-state，并在测试结束后恢复原设置，否则你调出来的调度参数可能只是在补偿电源管理带来的抖动。

`perf sched` 与 ftrace 的调度 tracepoint 可以还原任务在时间线上的切换过程，`sched_switch`、`sched_wakeup` 与 `sched_stat_wait` 能告诉你任务何时入队、何时真正运行、等待了多久；`runqlat` 这类 BPF 工具则用直方图展示运行队列等待时间的分布，把长尾延迟直接摊开。

```bash
$ perf sched record -- sleep 5
$ perf sched latency
# Task                  | Runtime | Switches | Average delay | Maximum delay
# control_loop          |  198 ms |      300 |      0.041 ms |        0.620 ms
# audio_worker          |  120 ms |      600 |      0.090 ms |        4.300 ms
```

上面输出里 `control_loop` 的最大调度延迟是 0.62 毫秒，`audio_worker` 却有 4.3 毫秒，如果两者都宣称是实时任务，后者就需要检查是不是被更高优先级任务、RT 节流或者中断处理挡住了。把 `perf sched` 的时间线与 `/proc/interrupts` 的 `RES` 计数、`/proc/sched_debug` 的 RT 队列状态放在一起，可以逐步缩小问题范围。

排查一个偶发的截止时间错过，可以按「先确认延迟在哪一段，再排除预算与竞争，最后怀疑内核与硬件」的顺序推进。先在没有业务干扰的环境跑 `cyclictest` 建立基线，再在真实负载下重跑，观察 `Max` 是否显著上升；如果调度延迟本身正常，就往中断响应与执行耗时上找。

如果调度延迟在负载下升高，先看 RT 队列是否被节流：`/proc/sched_debug` 里的 `rt_throttled` 与 `rt_time` 能直接回答这个问题。接着用 `ps -eo pid,cls,rtprio,comm` 盘点所有 RT 与 DL 任务，确认没有遗留的测试任务或优先级配置错误；再检查 DL 任务是否收到过 `SIGXCPU`、是否出现运行时超支。

最后要排除中断、内核线程与虚拟化层的影响：`/proc/interrupts` 可以看到中断在各 CPU 上的分布，`/proc/softirqs` 可以看到软中断负载，`ftrace` 的函数耗时分析可以定位内核长路径；在虚拟机上还要看 `%steal` 时间，宿主机超卖会让 guest 内的调度再准也无法兑现截止时间。

```bash
$ vmstat 1 3
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in    cs us sy id wa st
 2  0      0 1153436  12000 121634560    0    0   512   128 1024  2048 12  3 84  1  2
```

上面输出里最后的 `st` 列是 CPU 被虚拟化层偷走的时间比例，对虚拟机里的实时任务来说，`st` 只要出现明显波动，前面所有调度配置的确定性都要打折扣。把 `vmstat` 的 `r` 列、`st` 列与 `cyclictest` 的 `Max` 放在同一时间线上，才能判断问题出在 guest 调度、宿主机超卖还是硬件中断。

关于实时性与调度观测的方法论，我在 [[Linux/性能工程/02 性能观测体系——Counters、Tracing、Profiling 与 proc、ftrace、strace|性能观测体系]] 中系统讲过；在实时任务排查里，最忌讳的是把所有延迟问题都归结为「优先级不够」，于是不断把任务调高、把更多模块设成 RT，最终得到一个充满 RT 任务、没人敢动优先级配置的系统。

这种逐级提高优先级的做法会扩大优先级反转的暴露面：原先只有一两个 RT 任务与普通任务共享锁，后来有十几个 RT 任务彼此共享锁，每一次共享都是一次潜在的反转，而 PI 只对支持它的锁有效；同时当所有重要任务都是 RT 时，谁抢谁的 CPU 取决于一组精心调过的优先级数值，调试时很难还原设计意图。

更稳妥的做法是在第一次准备提高优先级时先问一句：这个任务的 CPU 需求是否周期性、可预测、有明确截止时间。如果答案是肯定的，`SCHED_DEADLINE` 用声明与准入替代了在全局优先级序列里抢位置，比继续调高 RT 优先级更可控；如果答案是否定的，就应该回到应用模型、锁设计、I/O 路径与资源隔离上找根因，而不是靠实时优先级掩盖问题。

常见的几个认知误区需要在这里澄清：实时不等于快，它衡量的是能否在截止时间前完成；RT 优先级不是越高越好，越高意味着对系统其他部分的破坏力越大；优先级继承不能解决所有反转，它只对支持 PI 的锁有效，也不解决锁被长期持有的问题；`SCHED_DEADLINE` 不能保证任何任务按时完成，它的保证建立在声明准确、准入通过且没有外部干扰的前提上。

最后一个误区是「把容器里的 RT 任务当作获得了实时性」。容器里的 RT 任务，其实际调度延迟取决于宿主机的整体状态，包括其他容器的负载、宿主机的 RT 节流预算、内核版本以及虚拟化层的干扰；你可以配置权限、配置预算、配置隔离，但最终能否满足截止时间，要用真实环境下的测量来证明。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 实时调度与调度策略的全景，从端到端延迟的四段拆解、五种调度类的严格层次，到 `SCHED_FIFO`、`SCHED_RR`、`SCHED_DEADLINE` 的规则、RT 节流、优先级继承以及容器里的权限边界。

回顾整条主线，实时性的核心不是把任务调得更快，而是把「必须在多久内完成」变成可表达、可验证、可观测的约束：`SCHED_FIFO` 与 `SCHED_RR` 用相对优先级表达紧急程度，代价是一个失控任务可以占住 CPU，于是有了 RT 节流保留的 5% 窗口；优先级反转揭示了共享锁会打乱优先级顺序，优先级继承把这种无界等待压缩回临界区长度，但它只对支持 PI 的锁有效。

`SCHED_DEADLINE` 把问题再往前推了一步，用 runtime、deadline、period 三个参数和 EDF、CBS、准入控制，把「优先级竞争」转化为「带宽声明与准入检查」。**从相对优先级到绝对承诺，调度策略表达能力的提升伴随着权限、准入与隔离成本的上升。**

**实时性是系统属性，不是容器里一个可以单独配置出来的开关。** 理解这一点之后，你在面对延迟问题时就不会急着把优先级调到 99，而是会先判断延迟发生在延迟链的哪一段、任务是否真的需要实时策略、以及为了满足截止时间需要付出什么样的隔离与测量成本。在下一篇文章 [[Linux/进程与调度/10 进程间通信全景——管道、信号、共享内存与 Socket 的内核实现|进程间通信全景]] 中，我们会从调度转向任务之间的数据与事件传递，看看管道、信号、共享内存与 Socket 在内核里各自走了怎样一条路径。

## 参考资料

1. Linux Kernel Documentation, *Deadline Task Scheduling*: https://docs.kernel.org/scheduler/sched-deadline.html
2. Linux Kernel Documentation, *Real-Time group scheduling*: https://docs.kernel.org/scheduler/sched-rt-group.html
3. Linux Kernel Source, `kernel/sched/rt.c`、`kernel/sched/deadline.c`、`kernel/sched/core.c`（RT 节流、CBS、EDF 与权限检查）: https://github.com/torvalds/linux
4. Linux Kernel Source, `kernel/locking/rtmutex.c` 与 `kernel/futex/pi.c`（优先级继承、等待链传播与死锁检测）: https://github.com/torvalds/linux
5. C. L. Liu, J. W. Layland, *Scheduling Algorithms for Multiprogramming in a Hard-Real-Time Environment*, JACM, 1973.
6. L. Abeni, G. Buttazzo, *Integrating Multimedia Applications in Hard Real-Time Systems*, RTSS, 1998（CBS 算法）.
7. M. Jones, *What Really Happened on Mars?*, 1997: https://www.cs.cornell.edu/courses/cs614/2003sp/papers/Mars_Pathfinder.pdf
8. L. Sha, R. Rajkumar, J. P. Lehoczky, *Priority Inheritance Protocols: An Approach to Real-Time Synchronization*, IEEE Transactions on Computers, 1990.
