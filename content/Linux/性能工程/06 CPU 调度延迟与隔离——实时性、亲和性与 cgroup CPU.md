---
title: "06 CPU 调度延迟与隔离——实时性、亲和性与 cgroup CPU"
date: 2026-12-21
tags: [Linux, 性能优化, 调度, cgroups]
keywords: [调度延迟, 唤醒延迟, schedstat, perf sched, bpftrace, runqlat, CPU 亲和性, taskset, cpuset, isolcpus, nohz_full, SCHED_FIFO, SCHED_RR, SCHED_DEADLINE, RT throttling, cpu.max, CPU throttling, EEVDF]
aliases: [CPU 调度延迟与隔离, 调度延迟分析, CPU 亲和性与隔离, cgroup CPU 限流, 实时调度策略]
---

# 06 CPU 调度延迟与隔离——实时性、亲和性与 cgroup CPU

**摘要：**

在上一篇文章里，我们把目光放在了 CPU 内部的微架构上，分析了一条指令为什么会因为缓存未命中、分支预测失败或者 TLB 缺失而多花几十个周期，但有一类延迟从火焰图上几乎看不出来：进程已经就绪，数据已经在内存里，CPU 也并没有被更高优先级的任务长期占满，它却迟迟没有真正跑起来。本文沿着「唤醒—入队—等待—上核」这条时间线，把调度延迟拆成唤醒延迟、运行队列等待、跨核迁移与 cgroup 带宽节流四段，先教你用 `schedstat`、`perf sched` 与 `bpftrace` 把等待时间测出来，再讨论 `taskset`、cpuset、`isolcpus`、`nohz_full` 与中断绑定的隔离边界，接着分析 `SCHED_FIFO`、`SCHED_RR`、`SCHED_DEADLINE` 的确定性与代价，最后落到 cgroup `cpu.max` 制造的周期性节流，以及一条从定位到验证的调优闭环。文章同时会交代容器权限、实时带宽与 NUMA 绑定这些边界，让你在把参数写进生产配置前知道它的代价与回滚方式。读完之后，你应当能判断一次 P99 毛刺到底是进程在等 CPU、被限流，还是根本不在调度层。

## 从唤醒到上核：调度延迟由哪几段组成

在前面的 [[Linux/性能工程/05 CPU 微架构优化——Cache Miss、分支预测与 SIMD|CPU 微架构优化]] 里，我们讨论的是进程已经在 CPU 上执行时，一条指令为什么跑得慢，而今天要讨论的恰好是它的另一面：进程明明已经具备运行条件，却还没有被放到 CPU 上。这两类问题在火焰图上的表现截然不同，前者是某个函数自己占用了一大段采样，后者是进程根本没有出现在采样里，因为它处在 off-CPU 状态。

一个网络请求的端到端延迟，可以粗略拆成网卡中断与协议栈处理、目标进程被唤醒、在运行队列里等待、真正上 CPU 执行，以及执行期间的缓存与分支代价这几段，其中后面两段属于 on-CPU，而中间等待的几段属于 off-CPU。很多低延迟服务的毛刺就藏在这条分界线上，你在 `perf top` 里看不到任何异常热点，应用日志却告诉你 P99 从 200 微秒跳到了 12 毫秒。

这里需要先厘清一个常见混淆：`top` 或 `vmstat` 里的 `r` 列表示可运行任务数，它统计的是正在 CPU 上执行与在运行队列里等待的任务之和，而不是排队人数本身；一个线程在状态文件里显示为 `R`，它可能正被调度器挂在红黑树上等待，真正运行的时间片还没有轮到它。把「可运行」当成「正在运行」，会让你误以为 CPU 已经满载，从而放弃继续排查调度等待。

**调度延迟要回答的问题只有一个：一个任务从「可以运行」到「真正运行」之间，被谁按住了多久。** 这句话里的「可以运行」在 Linux 里对应 `TASK_RUNNING` 状态，它既包含正在 CPU 上执行的任务，也包含已经进入运行队列、只等调度器点名的任务，因此你在 `ps` 里看到状态为 `R` 的线程，并不意味着它此刻正在消耗 CPU。

运行队列等待并不是 Linux 调度器凭空制造出来的，它来自一个非常朴素的设计前提：可运行的 CPU 数量始终小于可运行的任务数量时，调度器必须排队，而排队就一定有等待。这里不需要重复 [[Linux/进程与调度/08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF|调度器演进]] 里已经讲过的红黑树与虚拟运行时间，你只需要记住两件事：CFS 时代的调度周期由 `sched_latency_ns` 与 `sched_min_granularity_ns` 共同决定，默认在 8 个可运行任务左右形成一个 6 毫秒的周期；6.6 之后的 EEVDF 把权重与相对截止时间一起纳入选择，让具备更短请求片的任务更早获得 CPU，但只要运行队列里还有别的任务，等待就不会消失。

这段等待可以用一个简单的算术感受一下：假设机器上有 8 个可运行任务，`sched_latency_ns` 为 6 毫秒，`sched_min_granularity_ns` 为 0.75 毫秒，那么在最坏情况下，一个刚到队的任务要等前面 7 个任务各自跑完一个最小时间片才能轮到自己，也就是 5.25 毫秒左右。这个数字对吞吐型服务无关紧要，对一个要求 P99 低于 1 毫秒的交易或实时流处理服务，却已经足以把尾延迟打穿。

这个算式并不是一个精确的延迟预测，它忽略了优先级权重、唤醒抢占与任务是否主动休眠，但它的价值在于给出量级判断。当你在应用侧看到 5 毫秒左右的毛刺，而机器上恰有七八个可运行任务，就应该把运行队列等待列为候选根因，而不是先去怀疑某段业务代码；反过来，如果机器上只有一两个可运行任务，你却在应用侧看到 10 毫秒的等待，那多半不是公平调度队列的锅，而是中断、实时任务、cgroup 节流或者其他阻塞源。

那么，一次唤醒到底经历了哪些步骤呢？你可以先看一段简化的时间线示意，它把中断处理、唤醒、入队、等待、上核、执行串成了一条链。

```text
外部事件（网卡收包、定时器到期、锁释放）
  -> 硬中断与软中断处理：把数据准备好
  -> try_to_wake_up()：把目标任务置为 TASK_RUNNING 并入队
  -> 运行队列等待：等调度器选中，或等更高优先级任务让出
  -> context_switch()：切换页表、寄存器与栈
  -> 目标任务在 CPU 上开始执行
```

上面这段伪代码没有涉及具体的调度类实现，它想强调的是：从事件发生到任务执行，中间至少有中断处理、唤醒入队、队列等待和上下文切换四个可能拉长延迟的环节。后续我们讨论的观测工具与隔离手段，本质上都是在回答「时间花在了这四个环节中的哪一个」。

把唤醒这一步再往下拆，内核里的 `try_to_wake_up()` 会先检查目标任务的状态与唤醒标记，再调用 `select_task_rq` 为它挑选一个目标 CPU：如果当前 CPU 就是任务上次所在的 CPU，并且队列允许，它可以把任务直接放回本地队列；如果任务被选中了另一个 CPU，本地 CPU 就需要通过 IPI 通知远端 CPU 来接管这次唤醒。跨核唤醒多出来的这一次核间通信本身只有几微秒量级，但它可能恰好让目标任务错过了远端 CPU 的一次调度点，于是排队时间从微秒被放大到毫秒，这就是为什么唤醒路径上的 CPU 选择值得单独讨论。

任务被放进运行队列之后，调度器还需要等到下一次 `schedule()` 才能切换，而 `schedule()` 的触发点有三种：当前任务主动阻塞、时间片或请求片耗尽、以及高优先级任务唤醒后触发抢占。也就是说，即使运行队列里只有你和另一个任务，如果对方正在执行一个不能抢占的内核路径，你的等待时间也会超过理论上的最小时间片，这一点在开启了大量软中断、驱动锁竞争或者虚拟化环境的机器上尤其常见。

上下文切换本身也不是免费的，`context_switch()` 要切换页表、寄存器现场与内核栈，随后 CPU 还要为新的地址空间重新预热 TLB 与各级缓存。一次干净的上下文切换通常在几微秒量级，但如果任务的工作集很大，切换之后的前几百微秒可能会被缓存未命中拖慢，所以「频繁抢占以减少等待」并不总是让延迟变好，抢占粒度太细反而会把时间花在切换与缓存重建上。

调度器还会在后台做周期性的负载均衡。当一个 CPU 上的任务较多而另一个 CPU 空闲时，负载均衡器会把任务迁移到空闲核上，这个动作在吞吐视角下是好事，在延迟视角下却可能在你刚把任务热起来的时候把它搬走。`sched_migration_cost_ns` 这类参数影响调度器对任务迁移成本的估计，但它只能微调迁移倾向，真正要消除迁移带来的抖动，还是要把关键任务放进独占的核或 cpuset 分区里。

唤醒延迟本身是其中第一段，它包含从 `try_to_wake_up()` 把任务放进运行队列，到调度器真正选中它的时间，但真正让工程现场头疼的往往是唤醒之后的「唤醒抢占」逻辑。当新唤醒的任务比当前正在运行的任务更值得跑时，内核会考虑立即抢占当前任务，而是否抢占、抢占的粒度有多大，取决于优先级差值、虚拟运行时间差以及 `sched_wakeup_granularity_ns` 这类参数，抢占过于积极会增加上下文切换与缓存刷新，抢占过于保守又会让延迟敏感任务多等一个时间片。

跨核迁移是第二段容易被忽略的延迟来源：一个任务被唤醒时，调度器会优先考虑它上一次运行的 CPU，因为那个 CPU 的 L1、L2 缓存里可能还留着它的热数据，可如果那个 CPU 正忙，调度器就可能把它放到另一个空闲核上。这样做降低了排队时间，却也带来了缓存冷启动、TLB 失效以及 NUMA 远端内存访问，[[Linux/性能工程/05 CPU 微架构优化——Cache Miss、分支预测与 SIMD|CPU 微架构优化]] 里讲过的工作集越大，这种迁移后的冷启动成本就越明显。

**调度器在「尽快上核」与「留在热缓存」之间做的每一次选择，都是一次延迟与局部性的交换。** 这也是为什么仅仅看 CPU 利用率无法解释延迟毛刺：一台 16 核机器整体利用率只有 30%，不代表某个任务没有被迁移和排队，更不代表它没有被 cgroup 的配额按住。

还有一段延迟来自调度器之外，那就是 cgroup CPU 带宽控制器。当一个任务所在的 cgroup 在 100 毫秒周期内用完了配额，它会被移出运行队列，直到下一个周期开始才有资格重新竞争 CPU，这段时间既不在 on-CPU 采样里，也不在普通运行队列等待统计里，却常常以固定周期的形式出现在应用的 P99 曲线上。

带宽控制器的实现方式也解释了它为什么容易被普通工具漏掉：CFS 带宽层维护每个 cgroup 的运行时配额，任务执行时先从配额里扣减，配额见底时整个 cfs_rq 被标记为 throttled 并从可运行队列中摘除，然后内核启动一个高精度定时器，在下一个周期开始时再把它放回去。这个过程中任务既没有进入普通睡眠，也没有参与运行队列竞争，所以 `schedstat` 的等待时间不会把它算进去，只有 `cpu.stat` 的节流计数器与时间戳能直接指认它。

在虚拟化与容器混布的机器上，这四段延迟还会互相叠加。宿主机上的 vCPU 线程本身要参与公平调度，客户机里的任务又在自己的运行队列里等待，如果宿主机还存在带宽限制或者 NUMA 远端访问，同一次请求的等待会被两层甚至三层放大；分析这类问题时，必须先明确自己看的是宿主机视角还是客户机视角，再把对应层的统计对齐到同一条时间线上。

把这四段放在同一张图上，你就能看清调度延迟的构成，以及后面各个工具分别照亮的区间。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    E["外部事件<br/>中断与唤醒"] --> W["唤醒入队<br/>try_to_wake_up()"]
    W --> Q["运行队列等待<br/>CFS 或 EEVDF 排队"]
    Q --> C["上下文切换<br/>可能跨核迁移"]
    C --> R["在 CPU 上执行"]
    W -.-> M["迁移到空闲核<br/>缓存冷启动与 NUMA 远端访问"]
    Q -.-> T["cgroup 配额耗尽<br/>被暂停到下一周期"]
    T -.-> R

    classDef stage fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef cost fill:#282a36,stroke:#ff79c6,color:#f8f8f2
    class E,W,Q,C,R stage
    class M,T cost
```

如上图所示，调度延迟并不只发生在运行队列里，唤醒阶段的迁移决策与 cgroup 的周期节流都会把任务推离 CPU。接下来的问题是，这些区间到底有多长，我们不必靠猜，内核已经准备好了几组计数器与追踪点。

## 把等待时间变成数字：schedstat、perf sched 与 bpftrace

在讨论工具之前，需要先明确一个观测原则：**调度延迟是累计量，单次快照只能告诉你「从进程启动到现在一共等了多久」，不能告诉你「刚才那一百毫秒发生了什么」。** 因此所有调度工具都要么按时间窗口求差，要么按事件逐条记录，你在生产上看到的「调度延迟很高」必须结合时间窗口与负载节奏来解释。

最轻量的入口是 `/proc/<pid>/schedstat`，它为每个线程给出三个数字，分别是累计运行时间、累计在运行队列中等待的时间，以及被调度上 CPU 的次数，单位都是纳秒。下面这段命令把某个进程的等待时间与运行时间打成比例，你可以用它快速判断「等待是否已经超过执行」。

```bash
$ cat /proc/$(pidof nginx | awk '{print $1}')/schedstat
142857000000 8571400000 12480

$ awk '{printf "run=%.2fs wait=%.2fs wait_ratio=%.1f%% switches=%d\n", \
       $1/1e9, $2/1e9, $2/($1+$2)*100, $3}' \
       /proc/$(pidof nginx | awk '{print $1}')/schedstat
run=142.86s wait=8.57s wait_ratio=5.7% switches=12480
```

上面这段输出里，第一个数字是线程在 CPU 上真正执行的时间，第二个数字是它在运行队列里等 CPU 的时间，第三个数字是它运行过的 CPU 时间片次数；等待占比只有 5.7% 时，说明这个线程的大多数延迟不在调度器，若某个延迟敏感线程的等待占比长期超过 30%，就值得把调度层纳入排查范围。

`schedstat` 的优点是几乎没有额外开销，缺点是粒度太粗，它分不清等待是来自运行队列竞争、CPU 被中断打断，还是进程在等锁与 I/O，因为后两者属于睡眠等待，不计入运行队列等待。此外它统计的是线程整个生命周期，进程重启或线程池扩容都会让历史数字失真，所以正确的用法是针对一个时间窗口做两次采样求差。

按时间窗口求差的写法很朴素，却比直接读一个累计值可靠得多：先记录一次时间和三个计数，等十秒后再记录一次，用等待时间增量除以运行时间增量与等待时间增量之和，就得到了这十秒里的等待占比。下面这段命令用 `sleep` 制造一个固定窗口，你可以把它封装成小脚本，在毛刺复现期间前后各采一次。

```bash
$ read r1 w1 s1 < /proc/$(pidof java | awk '{print $1}')/schedstat
$ sleep 10
$ read r2 w2 s2 < /proc/$(pidof java | awk '{print $1}')/schedstat
$ awk -v r1=$r1 -v w1=$w1 -v r2=$r2 -v w2=$w2 \
      'BEGIN { dr=r2-r1; dw=w2-w1; printf "delta_run=%.3fs delta_wait=%.3fs wait_ratio=%.2f%%\n", dr/1e9, dw/1e9, dw/(dr+dw)*100 }'
delta_run=3.214s delta_wait=0.682s wait_ratio=17.51%
```

这个窗口内的等待占比是 17.51%，说明该线程有接近五分之一的就绪时间在排队，若应用的 P99 毛刺也集中在这十秒，就值得继续用事件工具看队列里是谁在占用 CPU。反过来，如果等待占比只有 1%，而毛刺照样出现，那就说明问题更可能发生在别处，比如进程在等 I/O、等锁或者被 cgroup 暂停，这些都不会体现在这组数字里。

如果还需要知道被抢占的情况，可以继续读 `/proc/<pid>/sched`。这个文件里的 `se.sum_exec_runtime` 是累计运行时间，`se.statistics.wait_sum` 是累计等待时间，`se.statistics.wait_count` 是等待次数，`se.statistics.wait_max` 是历史最大单次等待，而 `nr_voluntary_switches` 与 `nr_involuntary_switches` 则分别记录主动让出与被抢占的次数。

```bash
$ grep -E 'se\.(sum_exec_runtime|statistics\.wait_(sum|count|max))|nr_(voluntary|involuntary)_switches' \
       /proc/$(pidof java | awk '{print $1}')/sched
se.sum_exec_runtime                          :     582134.123456
se.statistics.wait_sum                       :       9124.567890
se.statistics.wait_max                       :          6.842100
se.statistics.wait_count                     :          48213
nr_voluntary_switches                        :            48213
nr_involuntary_switches                      :             2210
```

这段输出里最值得看的是 `se.statistics.wait_max` 与 `nr_involuntary_switches`：`wait_max` 记录了历史上最长的一次上核等待，6.84 毫秒已经接近一个完整的调度周期，而被动切换次数持续增长则说明线程经常因为 CPU 被别的任务占住而被硬生生换下；主动切换多通常对应等 I/O、等锁或者调用 sleep，被动切换多才更像 CPU 竞争。

主动切换与被动切换的比值，可以用来区分「CPU 不够用」与「进程自己不想跑」。一个频繁调用阻塞式网络读的线程，主动切换次数会远高于被动切换，这时你给它加 CPU 或者设实时优先级都不会让请求变快，因为它在等的是对端响应而不是调度器；相反，一个计算密集且被频繁抢占的线程，被动切换会明显偏高，此时降低同核竞争者数量往往立竿见影。

`/proc/<pid>/sched` 里还有 `se.avg` 一类的历史平滑字段与 `se.statistics` 下的细分统计，它们能告诉你任务在不同拥塞窗口下的表现，但内核版本之间的字段名与含义存在差异，建议只把 `sum_exec_runtime`、`wait_sum`、`wait_count`、`wait_max` 与两个切换计数当作稳定入口，其他字段在脚本里使用前先在目标内核上核对。

需要注意的是，这些字段依赖内核编译时开启的调度统计，主流发行版通常默认打开，但在某些精简内核或极端性能优化场景里可能被关闭，读不到字段时先检查 `/proc/sys/kernel/sched_schedstats` 所对应的配置再下结论。统计本身也有可观的写入成本，长期高频读取这些文件会给 procfs 带来额外开销，因此它们适合短时诊断，不适合每秒轮询上百个进程。

当你需要知道「每一次等待具体发生在什么时候、等待期间谁在跑」时，静态计数就不够用了，这时要把 `perf sched` 或 bpftrace 拿出来。`perf sched` 的核心思路是采集内核调度追踪点，把 wakeup、switch、migrate 等事件按时间顺序记录下来，再离线计算每个任务的等待延迟。

```bash
$ sudo perf sched record -g -- sleep 10
$ sudo perf sched latency --sort max | head -12

  Task                  |   Runtime ms  | Switches | Average delay ms | Maximum delay ms |
  ----------------------------------------------------------------------------------------
  java:4821             |    4210.123 ms |    38210 |        0.084 ms |       18.420 ms |
  redis-server:912      |     820.441 ms |    12841 |        0.021 ms |        2.104 ms |
  nginx:2210            |     612.300 ms |    18422 |        0.038 ms |        1.882 ms |
```

`perf sched latency` 的输出把平均等待与最大等待放在同一行，最大等待那一列最适合拿来对齐应用侧的毛刺时刻，平均等待则用来判断这是系统性竞争还是偶发事件。上面示例里 `java` 的最大等待达到 18.42 毫秒，已经远远超过一次普通时间片的量级，这时就值得继续用 `perf sched timehist` 或 `perf sched script` 回放那一小段事件，看看到底是哪个任务在它等待期间一直占着 CPU。

```bash
$ sudo perf sched script | grep -A4 -B4 '4821.*sched_switch' | head -30
$ sudo perf sched timehist --state | head -30
$ sudo perf sched map | head -20
```

上面三条命令分别用事件脚本、时间线和 CPU 占用图回放调度过程，`script` 适合对照具体时间戳看切换顺序，`timehist` 会把任务状态、等待原因与运行时长排成表，`map` 则能一眼看出某几个 CPU 上任务迁移与空转的节奏。这里需要注意，`perf sched` 需要 root 或 `perf_event_paranoid` 权限，采集窗口越长环形缓冲区越容易覆盖早期事件，所以采样窗口应该覆盖毛刺发生的那几秒，而不是开一整天再回头找。

`perf sched timehist` 的输出里有三组容易混淆的列：`wait time` 是任务从被唤醒到真正获得 CPU 的时间，`sch delay` 是从被调度器选中到完成上下文切换之间的延迟，`run time` 是本次在 CPU 上执行的时间。很多人只看 `wait time`，却忽略了 `sch delay`，后者在 CPU 忙于处理中断、页表切换或者高优先级任务频繁抢占时也会明显增大，它同样属于调度延迟的一部分。

如果毛刺发生在夜间或者你已经无法复现现场，`perf sched` 的事后回放就显得很有价值：把采集文件和应用的请求日志按时间戳对齐，先找到请求耗时异常的几毫秒，再用 `perf sched script` 过滤那段时间的 `sched_switch`，就能还原当时哪个任务被换下、哪个任务被换上、期间有没有迁移事件。这个流程比盯着实时 `top` 猜测要可靠得多，因为它把「谁在什么时候占着 CPU」变成了可核对的事件序列。

`perf sched` 的局限也很明确：它记录的是调度器真正发出的事件，如果一个任务在 cgroup 里被限流而没有发生 `sched_wakeup` 或 `sched_switch`，它可能完全不出现在统计里；另外它统计的是等待时间，不会告诉你等待期间 CPU 正在执行的是哪个业务路径，只能看到 `prev_comm` 这样的内核事件字段。

这就需要 bpftrace 上场了。bpftrace 可以挂在 `sched:sched_wakeup` 与 `sched:sched_switch` 这两个 tracepoint 上，在任务被唤醒时记录时间戳，在它下一次被切换上 CPU 时计算差值，直接得到单次唤醒到上核的延迟分布。下面这段脚本按线程 ID 记录时间戳，只在差值超过 1 毫秒时打印，并把所有样本汇总成直方图。

```bash
$ sudo bpftrace -e '
tracepoint:sched:sched_wakeup,
tracepoint:sched:sched_wakeup_new {
    @start[tid] = nsecs;
}

tracepoint:sched:sched_switch {
    $tid = args->next_pid;
    if (@start[$tid]) {
        $lat = (nsecs - @start[$tid]) / 1000;
        @wakeup_lat_us = hist($lat);
        if ($lat > 1000) {
            printf("slow wakeup: pid=%d comm=%s lat=%d us\n",
                   $tid, args->next_comm, $lat);
        }
        delete(@start[$tid]);
    }
}

interval:s:10 {
    print(@wakeup_lat_us);
    clear(@wakeup_lat_us);
}'
```

这段脚本的关键是 `@start[tid]` 这个按线程 ID 索引的映射，唤醒时写入时间戳，下一次该线程被切换上 CPU 时取出并删除，`hist()` 会把延迟按微秒级分桶，`interval:s:10` 则每十秒输出一次分布。你可以把阈值改成 500 微秒或者只过滤某个 `comm`，用来盯住最敏感的那一类线程，生产上更常用 BCC 的 `runqlat`，它已经把这段逻辑封装成了按微秒分布的直方图。

```bash
$ sudo runqlat -m 10 5
$ sudo runqlen -C 1 5
```

`runqlat` 给的是任务在运行队列里的等待时间分布，`runqlen` 给的是每个 CPU 运行队列长度的采样，两者结合就能判断队列到底有多长、等待是否已经形成长尾。这两个工具用的是同一批调度事件，它们与 `perf sched` 的差异主要在于输出形态与开销：前者实时、轻量、适合长时间盯守，后者事件完整、适合事后精细回放。

bpftrace 脚本可以进一步按业务筛选，比如把 `comm` 限定为 `nginx` 或者限定到某个 cgroup，避免被系统中其他噪音任务淹没。下面这段示意只统计名字里带 `latency` 的进程，并把超过 500 微秒的唤醒延迟连同抢占者一起打印出来，`args->prev_comm` 能告诉你在目标线程上核之前，最后占用 CPU 的是谁。

```bash
$ sudo bpftrace -e '
tracepoint:sched:sched_wakeup {
    if (str(args->comm) == "latency_probe") {
        @ts[tid] = nsecs;
    }
}
tracepoint:sched:sched_switch {
    $tid = args->next_pid;
    if (@ts[$tid]) {
        $us = (nsecs - @ts[$tid]) / 1000;
        if ($us > 500) {
            printf("%s waited %d us, prev=%s\n", args->next_comm, $us, args->prev_comm);
        }
        delete(@ts[$tid]);
    }
}'
```

这段脚本和前面的通用版本相比，多了按 `comm` 过滤与打印 `prev_comm` 两步，好处是输出量小、信息更聚焦，坏处是硬编码进程名在生产上不方便复用。实际使用时可以把它和 `perf sched` 搭配：先用 `runqlat` 发现长尾确实存在，再用 `perf sched latency` 找到最大等待的任务，最后用这类定制脚本还原具体过程。

还有一种常见的观测误区是用 `offcputime` 或火焰图的 off-CPU 视图替代运行队列统计。`offcputime` 统计的是任务离开 CPU 的总时间，里面混杂了等 I/O、等锁、主动睡眠与运行队列等待，它擅长回答「任务到底在哪里被阻塞」，却不擅长单独给出调度等待；要把调度等待从总的 off-CPU 时间里剥离出来，仍然需要 `runqlat` 或者 `schedstat` 这样的专门统计。

如果你已经在使用 BCC 或 bpftrace 采集调度事件，还需要留意可观测性本身带来的开销。调度事件频率很高，一台每秒产生数万次上下文切换的机器上，挂太多 tracepoint 会让探针处理时间进入采样窗口，反而制造出新的延迟；压测与生产环境里建议把采样窗口控制在几十秒内，并把脚本本身的 CPU 占用计入观测成本。

观测到这里，你应当能把一次毛刺归到下面这张图的某一条分支上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["应用 P99 或 P999 毛刺"] --> O1["读 /proc/pid/schedstat<br/>等待占比与 wait_max"]
    O1 --> Q1{"等待是否显著"}
    Q1 -- "否" --> N["不是调度等待<br/>查锁、IO、GC 与业务"]
    Q1 -- "是" --> O2["perf sched latency<br/>确认最大等待与发生时刻"]
    O2 --> Q2{"是否伴随固定周期"}
    Q2 -- "是" --> T["查 cpu.stat<br/>nr_throttled 与 throttled_usec"]
    Q2 -- "否" --> O3["runqlat 与 perf sched script<br/>看是竞争、迁移还是抢占"]
    O3 --> Q3{"队列长且持续性高"}
    Q3 -- "是" --> A["隔离或降低并发"]
    Q3 -- "否" --> B["检查实时任务、中断与迁移"]

    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ask fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    classDef done fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class S,O1,O2,O3,T,A,B step
    class Q1,Q2,Q3 ask
    class N done
```

从上图不难看出，调度延迟的诊断要先确认「等得久不久」，再确认「为什么等」，最后才决定是隔离、提优先级还是放开 cgroup 配额。如果跳过前两步直接去调 `isolcpus` 或设 `SCHED_FIFO`，你很可能只是把一个应用层的锁竞争问题换了一个更难排查的形态。

## 亲和性与核隔离：taskset、cpuset 与 isolcpus

理解了延迟构成之后，第一类最直观的处置手段是减少任务在核之间来回漂移，也就是 CPU 亲和性。调度器在核间迁移任务是为了整体负载均衡，但迁移对单个任务而言有两笔账：一笔是缓存与 TLB 的冷启动成本，另一笔是 NUMA 架构下的远端内存访问成本，后者在多路服务器上可能让一次普通内存访问的延迟翻倍。

**CPU 亲和性的本质，是把「调度器替你做负载均衡」换成「你自己为关键任务保留一块固定的落脚点」。** 它解决的是迁移与争抢带来的不确定性，而不是让 CPU 本身变快，所以它只对那些对尾延迟敏感、且自己能说清楚工作集与并发度的服务有意义。**taskset 只限定任务能在哪些核上运行，cpuset 分区才决定哪些核只运行哪些任务。**

最常用的进程级工具是 `taskset`，它通过 CPU 位掩码限制进程可以在哪些核上运行，`-p` 修改已有进程，`-c` 按核号列表启动新进程。下面这段命令把一个演示进程绑定到 4 号到 7 号核，并回读它的亲和性掩码与状态文件中的 `Cpus_allowed_list`。

```bash
$ taskset -c 4-7 ./latency_probe &
$ taskset -pc $(pidof latency_probe)
pid 4821's current affinity list: 4-7
$ grep Cpus_allowed_list /proc/$(pidof latency_probe)/status
Cpus_allowed_list:      4-7
```

这里的 `Cpus_allowed_list` 是你真正应该核对的东西，位掩码在不同机器上的位数与含义容易看错，直接读十进制列表最可靠。需要提醒的是，`taskset -p` 修改的是传入线程的亲和性，对一个已经启动的多线程进程来说，它不会自动把进程里所有已有线程都改过去，新创建的线程会继承创建者的掩码，因此对一个正在运行的多线程服务做绑定，要用 cpuset 或者逐个线程 ID 设置。

从系统调用层面看，`taskset` 不过是 `sched_setaffinity()` 的命令行封装，进程在 `fork()` 时继承父进程的掩码，`execve()` 之后掩码仍然保留，除非程序自己再次修改。这一点对容器与守护进程尤其重要：一个设置过亲和性的主进程拉起的工作进程会默认继承同一组 CPU，如果你希望它只在某一个核上运行，要么在启动前就设置好，要么在进程启动后通过 cpuset 的 `cgroup.procs` 迁移整个控制组。

亲和性的另一个边界是它并不影响中断与内核线程。即使你把业务线程全部绑到 0 号核，只要网卡中断仍然路由到 0 号核，硬件中断照样会打断它；即使你用 `taskset` 绑定了某个进程，内核的迁移线程、`kworker`、`ksoftirqd` 仍可能出现在这组 CPU 上。把 `taskset` 当成「独占」是很多调优失败的起点，它真正提供的是「限定范围」，独占要靠 cpuset 分区与中断、后台活动的共同配合。

`taskset` 只是「允许在哪跑」，并不保证那个核上没有别的任务，如果 4 号核上还挤着数据库的后台线程、日志刷盘线程或者中断，你的延迟敏感任务照样要排队。要实现核级别的独占，就要用 cpuset cgroup，它把一组 CPU 精确分配给一个进程组，并通过父子 cgroup 的配额关系把其他任务排除在外。

在 cgroup v2 上，你需要在根 cgroup 打开 cpuset 控制器，创建子 cgroup，把 CPU 与 NUMA 节点写进去，再把进程加入该组。下面的示例把 4 号到 7 号核和 0 号 NUMA 节点分配给 `lowlat` 组，并通过 `cpuset.cpus.partition` 声明它是一个隔离分区。

```bash
# 挂载点以 systemd 统一层级为例，根 cgroup 需先开启 cpuset 控制器
echo "+cpuset" > /sys/fs/cgroup/cgroup.subtree_control
mkdir /sys/fs/cgroup/lowlat
echo "4-7" > /sys/fs/cgroup/lowlat/cpuset.cpus
echo "0"   > /sys/fs/cgroup/lowlat/cpuset.mems
echo "isolated" > /sys/fs/cgroup/lowlat/cpuset.cpus.partition
echo $$ > /sys/fs/cgroup/lowlat/cgroup.procs

$ cat /sys/fs/cgroup/lowlat/cpuset.cpus.partition
isolated
$ taskset -pc $$
pid 5120's current affinity list: 4-7
```

这段配置的关键在 `cpuset.cpus.partition`，把它设为 `isolated` 之后，这个 cgroup 里的任务与根分区上的普通任务在调度上被隔开，4 号到 7 号核不会接收来自其他 cgroup 的负载均衡任务；`cpuset.mems` 同时把内存节点锁在 0 号，避免了「CPU 在本地、内存在远端」的 NUMA 错配。较新的内核还提供 `cpuset.cpus.exclusive`，用来声明某个 cgroup 对一批 CPU 的独占权，分区与独占机制是 cpuset 从 v1 演进到 v2 后最重要的能力变化。

cpuset 分区并不是写完 `isolated` 就万事大吉，内核要求父 cgroup 自己不能与子分区争抢同一批 CPU，否则分区请求会被拒绝或者退化为普通成员。实际配置时通常要先把根分区的可用 CPU 从隔离核中排除，或者通过 `cpuset.cpus.exclusive` 显式声明独占，再用 `cpuset.cpus.partition` 把子组切到 `isolated`，最后检查 `cpuset.cpus.effective` 确认实际生效的 CPU 列表与预期一致。

```bash
# 父分区与子分区的 CPU 集合不应重叠，否则 isolated 无法成立
$ cat /sys/fs/cgroup/lowlat/cpuset.cpus.effective
4-7
$ cat /sys/fs/cgroup/cpuset.cpus.effective
0-3
$ cat /sys/fs/cgroup/lowlat/cpuset.cpus.partition
isolated
```

上面这段回读输出的意义在于确认「声明」与「生效」一致，cpuset 的不少配置错误不会报错，只会让分区退化成普通组，最终表现成「参数设了但延迟没有改善」。如果你的内核版本较旧，`cpuset.cpus.partition` 可能不存在，这时只能回到 v1 的 `cpuset.cpus` 与 `cpuset.tasks` 组合，或者使用 `isolcpus` 启动参数，具体支持情况要以目标机器的内核文档为准。

如果你更习惯从内核启动参数下手，`isolcpus` 是另一条常见路径：它让指定的 CPU 不参与通用调度器的负载均衡，再配合 `nohz_full` 让这些核在只有一个可运行任务时尽量关闭周期性时钟中断，配合 `rcu_nocbs` 把 RCU 回调从这些核上迁走。下面这段配置展示了这三个参数一起使用的典型写法。

```bash
# /etc/default/grub 中的示例，实际参数需按机器核数与固件调整
GRUB_CMDLINE_LINUX="isolcpus=4-7 nohz_full=4-7 rcu_nocbs=4-7"

# 修改后更新引导配置并重启
$ sudo update-grub
$ cat /sys/devices/system/cpu/isolated
4-7
$ cat /sys/devices/system/cpu/nohz_full
4-7
```

这段配置只做对了一半，原因在于 `isolcpus` 只是把核从调度器的通用负载均衡里摘出去，它既不阻止中断，也不阻止内核线程、定时器与工作队列落在这些核上。如果你的网卡队列、NVMe 完成中断或者 `irqbalance` 仍然把中断路由到 4 号到 7 号核，那么这些核上的任务照样会被硬中断打断，延迟抖动不会像你期待的那样消失。

`nohz_full` 也不是把时钟中断完全关掉那么简单，它只在目标 CPU 上恰好只有一个可运行任务、并且没有其他需要周期 tick 的工作时才允许关闭 tick，一旦有第二个任务进来或者有定时器到期，tick 就会重新启用。因此把 `nohz_full` 与 `isolcpus` 一起使用时，业务必须确保隔离核上的可运行任务数量始终为一，否则你只是减少了大部分空闲时的中断，而不是获得了一个完全无 tick 的执行环境。

`rcu_nocbs` 的作用是把 RCU 回调从隔离核迁移到 housekeeping 核，避免 RCU 软中断在关键任务运行时插入执行；与之配套的还有 `rcu_nocb_poll` 等参数，它们通常只在超低延迟场景里使用，代价是额外的功耗与调度复杂度。对于普通延迟敏感服务，先把 `isolcpus`、`nohz_full`、`rcu_nocbs` 与中断绑定这四件事做一致，已经能解决大部分由内核活动引起的抖动，不必一开始就引入最激进的配置。

因此完整的隔离还要补上中断亲和性与内核后台活动这两项，把设备中断与定时器尽量赶到 housekeeping 核上：

```bash
# 查看网卡与 NVMe 的中断号
$ grep -E 'eth0|nvme0' /proc/interrupts | head
# 把对应中断的亲和性限定到 0-3 号核
$ echo 0-3 > /proc/irq/48/smp_affinity_list
$ echo 0-3 > /proc/irq/52/smp_affinity_list
# 确认 irqbalance 是否会把它们重新拉开
$ systemctl status irqbalance
```

这里需要说明一个版本差异：较新的内核文档已经更推荐用 cpuset v2 的 `isolated` 分区来做 CPU 隔离，`isolcpus` 更多出现在沿用多年的部署模板里，而且 `nohz_full` 的行为又与 `rcu_nocbs`、`nohz` 参数相互影响，照抄旧文章里的启动参数很容易在升级内核后得到不同结果。你可以用 `/sys/devices/system/cpu/isolated`、`/sys/devices/system/cpu/nohz_full` 以及 `/proc/interrupts` 三个入口核对实际生效的范围，而不是只看 grub 配置文件写了什么。

中断亲和性也要按设备类型分别处理：网卡通常有多个队列，每个队列对应一个中断号，多队列网卡还支持把队列分散到多个 housekeeping 核上；NVMe 的完成中断同样可以分散，LSI 或 RAID 控制器的中断则往往只有一个入口。你可以用 `/proc/interrupts` 找到设备对应的中断号，再通过 `/proc/irq/<irq>/smp_affinity_list` 指定可用核，最后看 `/proc/interrupts` 的每秒计数是否还在隔离核上增长。

如果系统启用了 `irqbalance`，它可能在后台根据负载重新调整中断路由，把你刚设好的亲和性打回原形。处理方式要么是停掉 `irqbalance` 并自己用脚本固定关键中断，要么是在它的排除列表里把关键中断号屏蔽掉；同时还要注意 RPS、XPS 与多队列 RSS 的配置，它们决定网络包在哪一个 CPU 上被处理，如果包处理仍然落在隔离核，中断亲和性做得再好也无法完全避免干扰。

除了 CPU 侧的绑定，NUMA 侧还有一层内存亲和性。多路服务器上，跨 socket 访问内存的延迟通常比本地访问高出不少，把任务的 CPU 绑在 0 号节点却让它从 1 号节点分配内存，等于把一部分好处又还了回去；`numactl --cpunodebind=0 --membind=0` 或者 cpuset 的 `cpuset.mems` 可以同时约束两侧，具体拓扑可以用 `numactl --hardware` 与 `lscpu` 核对。

```bash
$ numactl --hardware
available: 2 nodes (0-1)
node 0 cpus: 0 1 2 3 4 5 6 7
node 1 cpus: 8 9 10 11 12 13 14 15
node 0 size: 128000 MB
node 1 size: 128000 MB

$ numactl --cpunodebind=0 --membind=0 ./latency_probe
```

这样启动的进程只能在 0 号节点的 CPU 上运行，也只能从 0 号节点分配内存，代价是它失去了跨节点借用空闲资源的能力；如果 0 号节点整体饱和，这个进程既不会迁移到 1 号节点，也不能使用 1 号节点的空闲内存，所以 NUMA 绑定适合那些已经算清楚单节点容量的关键服务，不适合随手给所有进程都加上。

内存侧的绑定除了 `numactl`，还可以用 cpuset 的 `cpuset.mems` 精确控制，或者在程序里调用 `mbind()`、`set_mempolicy()` 为不同区域指定策略。需要注意透明大页、内存规整与 NUMA 平衡迁移都会在运行期改变页的物理位置，`kernel.numa_balancing` 开启时内核会尝试把任务与内存迁移到同一节点，这对一般业务有益，却会在关键任务上引入不可控的 TLB 刷新与页迁移，是否关闭要结合工作集与延迟要求评估。

把内核启动参数、cpuset、任务亲和性与中断路由放回一张图，隔离的层次就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["固件与内核启动<br/>isolcpus、nohz_full、rcu_nocbs"] --> B["中断与后台活动<br/>IRQ 亲和性、关闭 irqbalance 干扰"]
    B --> C["cpuset v2 分区<br/>cpuset.cpus 与 cpuset.cpus.partition"]
    C --> D["任务亲和性<br/>taskset 或 sched_setaffinity"]
    D --> E["NUMA 内存绑定<br/>cpuset.mems 或 numactl --membind"]
    E --> F["结果：固定核、固定内存、少中断打扰"]

    classDef layer fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef endn fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class A,B,C,D,E layer
    class F endn
```

从上图不难看出，真正稳定的隔离是一个从固件到进程的五层组合，任何一层漏掉，效果都会被那一层的干扰抵消。不过隔离只是减少了竞争者，并没有让任务在调度器眼里变得更重要，当系统里存在多个都想抢占同一批 CPU 的任务时，你还需要讨论优先级。

隔离策略还有一个资源账必须提前算：一台 16 核机器隔离出 4 个核，意味着通用调度器能使用的 CPU 从 16 核变成 12 核，如果这些核在大部分时间里只跑一个低负载的关键任务，整机吞吐能力就少了四分之一。更常见的情况是关键任务并没有吃满隔离核，但其他业务也进不去，于是机器整体利用率下降而延迟改善有限；把隔离核数量、业务峰值与冗余成本放在同一张预算表里，比单纯追求「越独享越好」更符合生产现实。

## 实时调度策略：优先级、带宽与代价

Linux 的调度类有明确的优先级顺序，从高到低依次是 stop、deadline、real-time 与 fair，实时调度策略 `SCHED_FIFO` 与 `SCHED_RR` 的优先级范围是 1 到 99，数值越大越高，它们总是压过所有 `SCHED_OTHER` 与 `SCHED_BATCH` 的普通任务；`SCHED_DEADLINE` 又排在实时策略之上，而 `SCHED_IDLE` 则排在公平调度类的最低端。理解这个排序，比记住某个具体数字更重要。

`SCHED_FIFO` 的语义是「先到先得，不主动让出就一直跑」，同优先级的任务按就绪顺序排队，只有更高优先级任务到来或者自己主动阻塞才会让出 CPU；`SCHED_RR` 在同样优先级的基础上增加了轮转时间片，同优先级的任务会轮流获得 CPU。两者都保证实时任务被唤醒后能立即抢占普通任务，但 `SCHED_FIFO` 的风险也正来自这里：一个写错的死循环实时任务会把某个 CPU 彻底占住，普通任务甚至内核线程都可能得不到执行机会。

实时任务还会带来优先级反转问题：低优先级的实时任务持有一把锁，高优先级任务在等这把锁，而一个普通任务又在等低优先级任务释放 CPU，最终高优先级任务被间接阻塞。内核用优先级继承的互斥锁与 rtmutex 缓解这个问题，但用户态没有使用带优先级继承的锁、或者锁被跨进程共享时，反转仍然可能发生，实时系统里要尽量避免实时任务与普通任务共享阻塞式资源。

`SCHED_RR` 的时间片长度由 `sched_rr_timeslice_ms` 控制，默认在几十到一百毫秒这个量级，它比 FIFO 更公平，但在低延迟场景里这个时间片依然远大于微秒级的延迟预算。也就是说，**实时策略解决的是「能否抢占普通任务」，而不是「能在多短的时间内被调度」**，同优先级实时任务之间的排队仍然遵循数量级更大的时间片，真正需要短周期保证时要诉诸截止时间调度或者把任务数降到最低。

要把一个进程切成实时策略，可以用 `chrt`，下面这段命令把进程切到 FIFO 50 并回读策略，随后再启动一个带实时优先级的探针。

```bash
$ chrt -p $(pidof latency_probe)
pid 4821's current scheduling policy: SCHED_OTHER
pid 4821's current scheduling priority: 0
$ sudo chrt -f -p 50 $(pidof latency_probe)
$ chrt -p $(pidof latency_probe)
pid 4821's current scheduling policy: SCHED_FIFO
pid 4821's current scheduling priority: 50

# 启动时直接指定实时策略与优先级
$ sudo taskset -c 4 chrt -f 80 ./ultra_lowlatency_server
```

这里把 `taskset` 与 `chrt` 放在同一条命令里，是因为实时优先级只有落在已经隔离的核上才有意义：如果目标核上还跑着中断、内核线程或者其他实时任务，你只是把它们之间的排队方式从公平调度换成了优先级抢占。`taskset` 负责限定范围，`chrt` 负责在这个范围内赋予更高的话语权，两者配合才构成可预期的执行环境。

实时任务带来的最大风险是饿死系统，因此内核有一层安全阀，叫实时带宽限制。`kernel.sched_rt_runtime_us` 默认是 950000 微秒，`kernel.sched_rt_period_us` 默认是 1000000 微秒，含义是在每个 1 秒的周期里，实时任务最多能占用 950 毫秒的 CPU，剩下的 50 毫秒留给普通任务与内核维护。

```bash
$ sysctl kernel.sched_rt_runtime_us kernel.sched_rt_period_us
kernel.sched_rt_period_us = 1000000
kernel.sched_rt_runtime_us = 950000

# 查看实时任务是否已经被限流
$ grep -E 'rt_' /proc/sys/kernel/sched_rt_runtime_us
$ cat /proc/sys/kernel/sched_rt_runtime_us
```

这 5% 的安全边际是生产环境应该保留的，把 `sched_rt_runtime_us` 设成 -1 虽然能让实时任务跑满，但也等于拆掉了对整机可用性的最后一道保险。相对稳妥的做法是给实时优先级留出余量，不要把业务进程直接设到 99，因为内核自身的迁移线程、看门狗或者中断线程也可能需要实时优先级，业务优先级建议落在中等区间，并结合看门狗与超时退出机制。

实时带宽被用尽后的表现也值得知道：当实时任务在一个周期内耗尽了 950 毫秒，剩余时间里这些实时任务会被推迟到下一个周期，期间普通任务获得执行机会，实时任务自己则会观察到类似节流的延迟尖峰。如果你的实时任务平时负载不高，却在固定周期末尾出现规律性延迟，就要回头检查是不是实时总带宽被多个实时任务一起吃满了，而不是继续提高优先级。

在开启 PREEMPT_RT 的机器上，大部分硬中断会被转换成内核线程，并带有实时优先级，于是业务实时任务与中断线程之间也会产生优先级竞争。部署时通常会把关键设备中断线程调到比业务任务更高的优先级，把不重要的中断线程降到较低优先级，同时保留看门狗与 ksoftirqd 的运行空间；这套优先级分配比单纯执行一条 `chrt -f 99` 复杂得多，也更能决定系统在极端情况下的可用性。

如果你的任务有明确的周期与截止时间，`SCHED_DEADLINE` 比 FIFO 与 RR 更合适，它允许你为任务声明每周期需要多少运行时间、必须在多长时间内完成、以及多长周期激活一次，内核用 EDF 算法与准入控制来保证总需求不超限时每个任务都能按期完成。下面这段代码用 `sched_setattr` 系统调用把当前线程设置为每 100 毫秒运行 10 毫秒、截止时间 20 毫秒的截止时间任务。

```c
#include <linux/sched.h>
#include <sys/syscall.h>
#include <unistd.h>

struct sched_attr attr = {
    .size           = sizeof(attr),
    .sched_policy   = SCHED_DEADLINE,
    .sched_runtime  = 10 * 1000000UL,
    .sched_deadline = 20 * 1000000UL,
    .sched_period   = 100 * 1000000UL,
};

syscall(__NR_sched_setattr, 0, &attr, 0);
```

这段配置的含义是：这个线程每 100 毫秒获得一次调度机会，单次最多使用 10 毫秒 CPU，并且要在激活后的 20 毫秒内完成。内核在 `sched_setattr` 时会做准入检查，如果新任务的利用率会让整个系统的截止时间带宽超过上限，调用会返回 `EBUSY`，因此它适合任务集合固定、参数能提前算清楚的场景，不适合每个请求临时创建线程的动态负载。

截止时间任务的参数之间还有几条硬约束：`sched_runtime` 不能超过 `sched_deadline`，`sched_deadline` 不能超过 `sched_period`，三者都必须是正数，违反约束的调用会被拒绝。任务运行期间如果实际执行时间超过声明的 `runtime`，内核会在下一个周期把它暂时抑制，直到新的周期开始才重新放行，所以 `runtime` 的估计必须留出余量，而这个余量又与缓存冷启动、迁移和中断打断有关。

`SCHED_DEADLINE` 还有两个容易踩的边界：它的带宽计算是全局的，但任务迁移到不同核仍会带来缓存冷启动，执行时间可能因此超过预估的 `runtime`，所以通常会把截止时间任务与 CPU 亲和性绑定一起使用；另外它和实时带宽限制是两套账，不要以为设了 `sched_rt_runtime_us` 就能约束截止时间任务。关于三种实时策略的内核实现与更多细节，我在 [[Linux/进程与调度/09 实时调度与调度策略全景——SCHED_FIFO、SCHED_RR 与 SCHED_DEADLINE|实时调度与调度策略全景]] 里已经完整拆过，这里只从延迟与代价的角度做取舍。

还有一个常被忽略的层次是内核本身的可抢占性。即使你把业务进程设成 `SCHED_FIFO`，如果内核在中断处理或临界区里关闭抢占，或者因为自旋锁持有而让高优先级任务无法立即运行，延迟仍然会出现；PREEMPT_RT 实时抢占补丁在 2024 年随 Linux 6.12 合入主线，它把大部分临界区与中断处理改成可抢占，代价是吞吐与上下文切换开销上升，是否启用要看业务对确定性还是吞吐更敏感。

如果你把 FIFO、RR、DEADLINE 与普通策略放在一起比较，可以用下面这张简短的对照表抓住它们的分界。

| 策略 | 抢占关系 | 延迟特征 | 主要代价 |
| :--- | :--- | :--- | :--- |
| `SCHED_OTHER` | 受实时任务抢占 | 依赖队列长度与权重 | 无延迟上限保证 |
| `SCHED_FIFO` | 立即抢占普通任务 | 同优先级按到达顺序 | 死循环可饿死系统 |
| `SCHED_RR` | 同优先级轮转 | 时间片内延迟有界 | 轮转开销与优先级反转 |
| `SCHED_DEADLINE` | EDF 与准入控制 | 有截止时间保证 | 参数固定、总带宽受限 |
| `SCHED_IDLE` | 让位于所有任务 | 无保证，仅利用空闲 | 仅适合后台任务 |

这张表没有列出 `nice` 与 `SCHED_BATCH`，因为它们都在公平调度类内部，改变的是权重与唤醒路径，而不是抢占层级；如果你的问题只是「竞争时多拿一点 CPU」，调整 nice 或 cgroup 权重可能比切换到实时策略更温和，而一旦你开始修改实时策略，就必须同时准备回滚与监控，因为这类改动的失败模式往往是整机失去响应。

还有一个现实限制是权限与容器边界。修改调度策略需要 `CAP_SYS_NICE`，在默认的容器安全配置下普通容器并不具备这个能力，`chrt` 往往会直接返回权限错误；即使平台开放了该能力，实时任务在宿主机上的总带宽也是所有容器共享的，一个容器把实时带宽吃满会让同节点的其他实时任务一起被推迟。这类能力更适合由平台统一管理，在节点级别为少数经过评估的工作负载预留实时容量。

## cgroup CPU 带宽：周期性节流从何而来

如果说 CPU 竞争与实时优先级是调度层的老问题，那么容器时代的调度延迟又多了一个新的来源：cgroup CPU 带宽限制。Kubernetes 里 `resources.limits.cpu` 最终会落到 cgroup 的配额上，cgroup v2 用 `cpu.max` 表示，格式是「配额 周期」，单位都是微秒，默认周期为 100000 微秒，也就是 100 毫秒。

```bash
# 限制为每 100ms 最多使用 200ms CPU，等价于 2 个核
$ cat /sys/fs/cgroup/lowlat/cpu.max
max 100000
$ echo "200000 100000" > /sys/fs/cgroup/lowlat/cpu.max

# 查看该 cgroup 的带宽统计
$ cat /sys/fs/cgroup/lowlat/cpu.stat
usage_usec 1823400
user_usec 1521100
system_usec 302300
nr_periods 96
nr_throttled 18
throttled_usec 420000
```

这段统计里 `nr_periods` 是已经经过的周期数，`nr_throttled` 是其中至少发生过一次节流的周期数，`throttled_usec` 是任务被暂停的总时长。上面示例中 96 个周期里有 18 个周期被节流，占比接近 19%，这在延迟敏感服务上足以制造肉眼可见的周期性抖动；更隐蔽的是 `cpu.stat` 只告诉你被节流了，不告诉你当时整机 CPU 是否空闲，很多容器被节流时宿主机实际上还有大量余量。

在 cgroup v1 上对应的文件是 `cpu.cfs_quota_us` 与 `cpu.cfs_period_us`，统计字段则是 `throttled_time` 而不是 `throttled_usec`，两者的换算关系是秒与微秒的区别；v1 与 v2 的挂载路径与控制器组织方式也不同，v2 把 CPU 控制器统一挂在 `/sys/fs/cgroup/<group>/` 下，通过 `cpu.max` 一个文件同时表达配额与周期。很多旧文档给出的是 v1 路径，在 systemd 统一层级的机器上照抄会找不到文件，排查前先确认 `stat -fc %T /sys/fs/cgroup` 返回的是 `cgroup2fs` 还是 `tmpfs`。

```bash
$ stat -fc %T /sys/fs/cgroup
cgroup2fs
$ cat /proc/self/cgroup
0::/user.slice/user-1000.slice/session-2.scope
```

这两条命令先确认 cgroup 版本，再告诉你当前进程所在的 cgroup 路径，后续查看容器配额时把路径换成对应的 `kubepods.slice` 或者 `system.slice` 即可。若输出是 `tmpfs`，说明系统仍在使用 v1 混合挂载，需要到 `/sys/fs/cgroup/cpu,cpuacct/` 下找对应文件，统计口径也会随之变化。

为什么会出现「整机空闲但容器被暂停」的现象呢？因为配额按固定周期结算，配额在一个周期内用完之后，这个 cgroup 里的所有任务都要等到下一个周期开始才能重新消耗配额，即使下一毫秒就有 CPU 空出来也无法使用。下面这张时间线图展示了一个 limit 为 0.5 核的容器如何在周期前段花光 50 毫秒配额，然后在剩余时间里被迫停顿。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S["周期开始<br/>quota 50ms"] --> B["0-10ms<br/>突发处理请求<br/>用尽配额"]
    B --> T["10-100ms<br/>cgroup 被节流<br/>即使 CPU 空闲也不能运行"]
    T --> N["下一周期开始<br/>quota 恢复"]
    N --> B

    classDef ok fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ne fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    class B ok
    class T bad
    class S,N ne
```

从上图不难看出，节流的根源不是容器长期平均用量超了限额，而是突发性负载在周期前段用光了配额。这个特征对诊断非常有用：由带宽限制造成的毛刺往往带有明显的周期性，间隔接近 `cpu.max` 里的周期值，而由普通 CPU 竞争造成的等待更接近随机分布，由锁竞争造成的等待则跟随请求模式波动。

还有一个容易误判的地方在于，**cgroup 节流是一种独立的 off-CPU 状态，任务既不在运行队列里，也不在 CPU 上**，所以 `perf sched` 的等待统计可能看起来很正常，只有 `cpu.stat` 能直接给出证据。要把它和普通调度延迟区分开，最直接的办法是对照时间戳：把应用侧毛刺发生的时间与 `nr_throttled` 的增长对一下，如果每次毛刺都落在被节流的周期里，基本就可以确认方向。

这种节流还有一个「周期边界」现象：如果负载持续超过配额，进程往往在每个周期前段获得一段集中执行时间，随后被暂停到周期结束，于是应用看到的延迟分布会呈现双峰，一峰是执行正常的低延迟，另一峰是被暂停后恢复时的高延迟。它和 CPU 竞争造成的等待不同，后者通常随着负载上升而整体变宽，前者则在平均配额并未超标的偶发突发里也会出现，因此只看平均值很容易漏掉。

Kubernetes 侧的指标也是同一来源，`container_cpu_cfs_throttled_periods_total` 与 `container_cpu_cfs_periods_total` 的比值就是节流周期占比，`container_cpu_cfs_throttled_seconds_total` 则对应被暂停的总时长。下面这段 PromQL 用来观察某个工作负载的节流比例，告警阈值要结合服务自身的延迟预算来定，不能看到一个固定数字就下结论。

```promql
sum(rate(container_cpu_cfs_throttled_periods_total[5m])) by (pod, container)
  /
sum(rate(container_cpu_cfs_periods_total[5m])) by (pod, container)
```

如果确认是节流导致了毛刺，处置方式取决于你对隔离与确定性的需求。最直接的是提高 `limits.cpu`，让配额覆盖突发峰值；对单租户或可信环境内的非资源敏感服务，可以只保留 `requests.cpu` 而不设 `limits.cpu`，让它能使用节点的空闲 CPU，代价是失去硬上限，在多租户节点上可能挤占邻居；cgroup v2 在 5.14 之后提供了 `cpu.max.burst`，允许把之前未用完的配额攒起来在突发时借用，能缓解短时尖峰，但改变不了长期利用率超限的事实。

调整周期也是一个常被拿出来的旋钮，Kubernetes 通过 kubelet 的 CFS 配额周期配置可以修改默认的 100 毫秒窗口。把周期改小会让配额结算更细，突发被暂停的绝对时间变短，但定时器与调度开销随之上升；把周期改大则给突发留出更大的窗口，却会让单次超限后的停顿更久。这个取舍没有通用答案，必须结合服务的突发特征、延迟预算与节点开销实测决定，不能因为听说「周期短更平滑」就全集群统一调整。

```bash
# 允许在配额之外借用最多 30ms 的历史结余，具体上限受内核对 burst 的约束
$ echo 30000 > /sys/fs/cgroup/lowlat/cpu.max.burst
$ cat /sys/fs/cgroup/lowlat/cpu.max
200000 100000
$ cat /sys/fs/cgroup/lowlat/cpu.max.burst
30000
```

这里还要区分 `cpu.weight` 与 `cpu.max`：前者是竞争时的相对权重，Kubernetes 的 `requests.cpu` 会按比例映射到它，CPU 空闲时低权重组同样可以用满 CPU；后者才是硬性上限，只有 `limits.cpu` 会触发周期性的节流。理解这两者的分工，你就能明白为什么「设了 requests 为什么还会被 throttle」这类问题通常来自 limits 而不是 requests。

`cpu.weight` 的取值范围是 1 到 10000，默认 100，权重只在同一层级、同一父组下的兄弟 cgroup 竞争 CPU 时生效；如果父组本身有 `cpu.max` 限制，那么子组再高的权重也无法突破父组配额。这个层级关系在多租户平台里经常被忽略：租户根组被平台限了总配额，下面的业务组即使把权重调到最高，也只能在父组配额内部竞争，表现出来的仍然是周期性的节流。

除 CPU 带宽之外，`/proc/pressure/cpu` 提供的 PSI 指标可以补充说明「因为等 CPU 而损失了多少时间」，它按 some 与 full 两个口径统计 10 秒、60 秒、300 秒窗口内的阻塞比例。PSI 的单位是时间占比而不是次数，适合用来做全局压力趋势与告警，但它同样不能单独区分竞争、节流与中断，和 `cpu.stat`、`schedstat` 搭配才能把原因落到具体机制上。

容器平台还有一些额外的边界。默认情况下容器内往往没有 `CAP_SYS_NICE` 权限，普通业务容器改不了调度策略与优先级，需要平台通过 `cpuManager` 的 static 策略把独占核分配给 Guaranteed Pod，或者通过特定 RuntimeClass 开放能力；在多租户集群里，延迟敏感服务还可能要避开超卖严重的节点，选择独占节点或更高优先级的调度类。这些都属于平台能力，不是应用侧调一个参数就能解决的，和 [[Linux/KVM虚拟化与沙箱/02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争|vCPU 调度与超分]] 里讨论的宿主机竞争是同一类问题在不同抽象层上的投影。

## 从诊断到隔离：一张可执行的顺序与反例

把前面的工具与手段串起来，调度延迟的优化可以落成一条非常朴素的顺序：先用应用指标确认毛刺存在，再用等待统计确认时间花在调度层，接着用事件追踪区分竞争、迁移、实时任务干扰与 cgroup 节流，最后只对已确认的根因动一个旋钮，并用同一组负载复测。这个顺序听起来慢，实际比盲目上 `isolcpus` 快得多，因为大部分所谓调度问题在第二步就会被排除。

下面这张决策图把这条顺序与每一步的验证点画在一起，你可以把它当作现场排查的检查清单。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["应用侧确认 P99 毛刺与发生时刻"] --> B["schedstat 与 perf sched<br/>确认等待时间是否异常"]
    B --> C{"等待是否占主导"}
    C -- "否" --> X["回查锁、IO、GC 与业务逻辑"]
    C -- "是" --> D{"是否存在周期性节流"}
    D -- "是" --> E["调 cpu.max 或 burst<br/>核对 requests 与 limits"]
    D -- "否" --> F{"是否跨核迁移或 NUMA 远端"}
    F -- "是" --> G["taskset 或 cpuset 固定核与内存"]
    F -- "否" --> H{"是否存在更高优先级任务"}
    H -- "是" --> I["chrt 提优先级或隔离核<br/>保留 RT 带宽与看门狗"]
    H -- "否" --> J["检查中断亲和性与内核线程"]
    E --> V["同一负载复测 P99 与调度指标"]
    G --> V
    I --> V
    J --> V
    V --> K{"改善是否稳定可复现"}
    K -- "否" --> B
    K -- "是" --> L["记录配置、负载前提与回滚方案"]

    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ask fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    classDef endn fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class A,B,E,G,I,J,V,L step
    class C,D,F,H,K ask
    class X endn
```

从上图不难看出，每一步都有明确的否定出口与验证回路，而不是一条从问题直通 `isolcpus` 的直线。接下来我把现场最常见的几个反例摆出来，它们大多不是参数算错了，而是把某个手段当成了通用解药。

第一个反例是只设 `isolcpus` 却不处理中断与 `irqbalance`，结果隔离核依然被网卡中断、NVMe 完成中断和定时器打断，测出来的延迟与不隔离时没有本质区别。第二个反例是只给业务加 `SCHED_FIFO` 却不留实时带宽、不设看门狗，某次异常路径进入死循环就会把目标核彻底占满，最终变成一台 SSH 都进不去的机器。

第三个反例是照着 CFS 时代的教程去调 `sched_min_granularity_ns` 与 `sched_wakeup_granularity_ns`，却在 6.6 之后的内核上运行。EEVDF 引入之后，原来的部分参数被 `sched_base_slice_ns` 等新名字替代，选择逻辑也从「总挑虚拟运行时间最小的任务」变成「在具备资格的任务里挑虚拟截止时间最早的」，旧参数在新内核上可能根本不存在或者语义已经变化，调优前必须对照目标内核版本确认。

第四个反例是看到 `cpu.max` 导致的节流就一律删掉 limits。删掉 limits 确实能立刻消除节流，但在多租户节点上，一个失控的 Pod 会抢走邻居的 CPU，把局部延迟问题变成整机问题；更稳妥的做法是先核对 requests 是否贴近常态用量、把延迟敏感服务与批处理服务分池，再决定是否放开 limits。

第五个反例是把 CPU 利用率低当成「没有 CPU 问题」。容器的配额节流、跨核迁移、NUMA 远端访问与中断抖动，都可以发生在整体利用率不高的机器上，因为调度延迟关心的是任务在等待队列里的那段时间，而不是 CPU 平均有多忙。真正该看的指标是等待时间占比、最大等待、节流周期占比与 P99，而不是一个笼统的 `%idle`。

在容器与多租户环境中，你还要接受一个现实：很多调度优化属于平台层的职责，业务方只能在 requests、limits、亲和性与调度策略上做有限选择。如果你已经确认根因是宿主机的 CPU 超分、邻居抢占或者硬件中断风暴，正确的动作是把证据交给平台侧调整节点策略，而不是在容器里反复 `chrt` 或修改无关的 sysctl。

记录证据时要同时保存改动前后的应用分位数、调度等待分布与 cgroup 节流计数，单看 `perf sched latency` 的最大值下降，并不足以证明业务延迟真的改善。

任何一次隔离或提优先级都要预先写好回滚方式，尤其是修改了 grub 启动参数或实时带宽之后，回滚路径本身也要在变更窗口内验证过一次。

压测时还要固定 CPU 频率与功耗策略、关闭无关的后台任务，否则一次从节能模式切到性能模式的频率变化，就足以掩盖或伪造调度优化的效果。

如果你维护的是容器平台，优先把隔离与配额做成节点级策略和明确的 QoS 分级，而不是让每个业务方在自己的镜像里偷偷调用 `chrt` 和 `taskset`。

当所有证据都指向调度层之后，改动一个旋钮再复测一遍，比一次性叠加五个优化更容易知道哪一项真正有效，也更容易在负载变化后回退。

调优记录里还要写明当时的内核版本、CPU 型号与是否启用超线程，否则同一份参数换一台机器复现时，结论往往会完全不同。

最后需要明确的是，调度优化的收益边界在「等 CPU」这一段，它无法缩短进程在 CPU 上执行的时间，也无法解决锁竞争、I/O 等待与垃圾回收停顿。如果你的等待统计显示任务大量时间花在睡眠而不是运行队列，或者毛刺与磁盘队列、日志提交高度相关，就该转向下一篇文章讨论的存储 IO 路径；调度器不是所有 P99 毛刺的答案，它只是其中一类可被观测、可被隔离的等待。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 调度延迟的构成、观测工具、隔离手段与 cgroup 带宽节流的成因。我们从一次唤醒出发，把延迟拆成中断与唤醒、运行队列等待、跨核迁移与 cgroup 节流四段，看清了火焰图为什么会漏掉 off-CPU 等待；随后用 `schedstat`、`/proc/<pid>/sched`、`perf sched` 与 bpftrace 把等待时间量化，并给出了从毛刺到根因的诊断顺序；接着讨论了 `taskset`、cpuset v2 分区、`isolcpus`、`nohz_full`、中断亲和性与 NUMA 绑定的层次关系；然后剖析了 `SCHED_FIFO`、`SCHED_RR`、`SCHED_DEADLINE` 各自能提供什么保证、又需要付出什么代价，以及 `cpu.max` 如何用固定周期的配额制造周期性毛刺。这些工具与手段的共同点，是先承认等待时间可以被观测，再承认每一种优化都要占用资源、权限与容量预算。

**调度延迟优化不是把所有任务都调成最高优先级，而是先让等待可见，再用最小的隔离成本把关键任务的等待压进延迟预算。** 你真正要追求的是确定性：知道任务会在哪个核上跑、会不会被中断打断、配额够不够、最坏情况下要等多久，而不是让某一次测量看起来更漂亮。

在下一篇文章中，我们会把视角从 CPU 转向存储，进入 [[Linux/性能工程/07 存储 IO 性能与 fio 方法论——从队列到设备延迟|存储 IO 性能与 fio 方法论]]，看看一次读写在页缓存、块层队列与设备之间如何被延迟，以及怎样用 fio 把负载描述成可复现的实验。

## 参考资料

1. Linux Kernel Documentation, *Scheduler*（CFS 与 EEVDF 设计文档）: https://docs.kernel.org/scheduler/sched-design-CFS.html
2. Linux Kernel Documentation, *CFS Bandwidth Control*（`cpu.max` 与实时带宽）: https://docs.kernel.org/scheduler/sched-bwc.html
3. Linux Kernel Documentation, *SCHED_DEADLINE*: https://docs.kernel.org/scheduler/sched-deadline.html
4. Linux Kernel Documentation, *cgroup v2: CPU Controller*: https://docs.kernel.org/admin-guide/cgroup-v2.html
5. Linux Kernel Documentation, *Administrator's Guide: kernel parameters*（`isolcpus`、`nohz_full`、`rcu_nocbs`）: https://docs.kernel.org/admin-guide/kernel-parameters.html
6. Jonathan Corbet, *An EEVDF CPU scheduler for Linux*, LWN.net, 2023: https://lwn.net/Articles/925371/
7. Brendan Gregg, *Linux Performance: schedstat, runqlat, perf sched*: https://www.brendangregg.com/linuxperf.html
8. Linux man-pages, *sched(7)*、*chrt(1)*、*taskset(1)*、*numactl(8)*: https://www.kernel.org/doc/man-pages/
