---
title: "08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF"
date: 2026-12-21
tags: [Linux, 调度, 内核, 性能优化]
keywords: [调度器演进, O(n) 调度器, O(1) 调度器, CFS, EEVDF, vruntime, 权重映射, 红黑树, 组调度, 唤醒抢占, sched_latency, sched_min_granularity, lag, 虚拟截止时间, sched_setattr, base_slice]
aliases: [Linux 调度器演进, 从 O(n) 到 EEVDF, CFS 与 EEVDF, 完全公平调度器]
---

# 08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF

**摘要：**

在上一篇文章里，我们把进程和线程统一到了 `task_struct` 与调度实体这套抽象上，但一个已经就绪的任务究竟什么时候能拿到 CPU，还没有正面回答。本文沿着 Linux 普通任务调度器的演进主线展开：先看 O(n) 调度器如何遍历运行队列打分，再看 O(1) 调度器如何用活动与过期双数组、位图和动态优先级把挑选成本压到常数，以及那套交互式启发式为什么最终变成调参黑洞；随后拆开 CFS 的设计，用 `vruntime` 把按权重分配 CPU 的比例问题转化为挑最小值的问题，推演 nice 到权重的非线性映射、`sched_latency` 与 `sched_min_granularity` 的时间片算例、红黑树与 `min_vruntime`、组调度和唤醒抢占的代价；最后进入 Linux 6.6 引入的 EEVDF，讲清 lag、资格判定、虚拟截止时间与 6.12 的 slice 建议如何把延迟偏好变成可计算的量，再落到观测命令、cgroup 配额与常见误判上，并把这些机制放回调度器演进的取舍逻辑里。读完之后，你应当能判断一个任务为什么拿到或拿不到 CPU，也能分清哪些调优手段真的改变了调度结果。

## 从遍历打分到双数组：调度器的前两代

在上一篇 [[Linux/进程与调度/07 线程的真相——Linux 为什么没有真正的线程|线程的真相]] 中，我为你详细讲解了进程与线程如何在 `task_struct` 里共享地址空间、文件表与信号处理，也说明了它们最终都要作为调度实体进入某个 CPU 的运行队列。而在今天这篇文章中，我们就从「下一个该谁运行」这个问题出发，把 Linux 普通任务调度器的几代实现完整走一遍。

调度器要回答的问题看起来只有三个：谁下一个运行、一次运行多久、什么时候换人；可这三个问题背后同时压着公平、吞吐、响应延迟与缓存局部性几股力量，任何一代调度器的结构，都是对这几种力量的一次重新取舍。

最早的一代常被叫作 O(n) 调度器，它一直用到 Linux 2.4 时代；它的运行队列是一条链表，每次 `schedule()` 需要挑选下一个任务时，内核就把链表从头到尾走一遍，对每个任务调用 `goodness()` 打分，最后选出分数最高的那个。

```c
/* Linux 2.4 调度器的核心：遍历运行队列，为每个任务计算优度 */
for (p = runqueue->head; p; p = p->next) {
    int weight = goodness(p, this_cpu, prev ? prev->active_mm : NULL);
    if (weight > best_weight) {
        best = p;
        best_weight = weight;
    }
}
```

上面这段伪代码只保留了主干，但已经暴露了两个问题：第一，挑选成本与可运行任务数成正比，任务从几十个涨到几百个之后，每次切换都要把整条队列重新扫一遍，这笔开销直接落在调度路径上。

第二，`goodness()` 的打分因素没有统一的理论依据：它综合任务的静态优先级、剩余时间片、是否与上一个任务共享地址空间、上次在哪个 CPU 上运行等信息，每一项的权重都靠经验调出来。这样的分数在某个负载上调好，换到另一个负载上往往就会把响应性或吞吐中的一项弄坏。

你可以看到，O(n) 调度器的缺陷并不只是「算法慢」，而是它没有给出一个清晰的公平定义；它只能通过一堆经验系数去逼近「让交互式任务更舒服」这个目标，至于「舒服」到什么程度、以什么代价换来，没有人能事先算出来。

到了 2003 年，Ingo Molnar 在 Linux 2.6.0 中引入了 O(1) 调度器，它的命名直接点明了目标：无论运行队列里有多少任务，挑选下一个任务的代价都是常数。实现方式是把优先级空间切成 140 个等级，实时任务占 0 到 99，普通任务占 100 到 139，每个等级挂一条任务链表，再用两个数组分别装「时间片还有剩余」与「时间片已经用完」的队列。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["可运行任务入队"] --> B["按优先级挂入 active 数组的 140 条链表"]
    B --> C{"bitmap 记录哪些优先级非空"}
    C -->|"pick_next_task"| D["位图查找最高置位，常数时间"]
    D --> E["取出对应链表头部的任务运行"]
    E --> F{"时间片是否耗尽"}
    F -->|"否"| E
    F -->|"是"| G["任务移入 expired 数组"]
    G --> H{"active 数组是否为空"}
    H -->|"否"| C
    H -->|"是"| I["交换 active 与 expired 指针"]
    I --> C

    classDef arr fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef pick fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef task fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class B,C,G,H,I arr
    class D pick
    class A,E,F task
```

如上图所示，O(1) 调度器的两个关键设计分别是位图与双数组：位图让「找到最高优先级的非空队列」退化成一条位运算指令，双数组让「时间片耗尽」与「还有时间片」的任务自然分开，数组交换时不需要搬动任何任务节点。

这套结构在 Linux 2.6 的运行队列里长成下面这样，每个优先级一条链表，`bitmap` 标记哪些链表非空，`active` 与 `expired` 两个数组轮流承担当前周期与下一周期。

```c
/* Linux 2.6 的 O(1) 调度器运行队列，节选简化 */
struct prio_array {
    unsigned int nr_active;
    DECLARE_BITMAP(bitmap, MAX_PRIO + 1); /* 140 个优先级加一个哨兵位 */
    struct list_head queue[MAX_PRIO];
};

struct rq {
    /* ... */
    struct prio_array *active;  /* 时间片尚未用完的任务 */
    struct prio_array *expired; /* 时间片已经用完、等待下一轮的任务 */
    struct prio_array arrays[2];
};
```

上面这段结构里，`bitmap` 的长度只覆盖 141 个位，所以 `sched_find_first_bit()` 可以用几条指令找出最高优先级的非空队列；当一个任务的时间片耗尽，它会被挂到 `expired` 数组对应的优先级链表尾部，直到 `active` 全部清空，两个数组指针交换，所有任务重新获得新时间片。

每个优先级对应的时间片并不相同，实时优先级 0 到 99 的时间片最长，普通优先级 100 到 139 则按 nice 从高到低逐级缩短。这样一来，nice 值更小、优先级更高的任务不仅排得更靠前，一次还能运行更久，低优先级任务只能在每个周期里分到较短的一段。

除了静态优先级，O(1) 调度器还维护了任务的历史睡眠时间 `sleep_avg`，并把它限制在一个饱和上限之内。任务睡眠时 `sleep_avg` 增长，运行时它下降，内核再根据这个值和 `interactive_credit` 调整任务的动态优先级，于是「经常睡觉的任务」会得到临时加成，CPU 密集型任务则被压回普通优先级。

问题在于，这套机制把静态优先级、动态优先级、剩余时间片和 CPU 亲和性全部揉进了一个 `effective_prio` 数值里，所有因素最后都要折算成 0 到 139 之间的一个整数。整数空间有限，经验参数又多，任何一个负载想调出理想行为，都要同时动好几个互相牵制的旋钮。

**O(1) 调度器解决的是复杂度，却没有回答公平应该按什么比例分配。** 它把交互性、优先级与时间片都压进一个整数，换来了常数时间的挑选，也把语义的模糊性一并压进了内核。

从复杂度上看，O(1) 调度器确实把挑选任务做到了常数时间，可它为此放弃了灵活的份额表达，也把「谁是交互式任务」这个判断硬编码进了内核。CFS 选择 O(log n) 的红黑树，并不是因为它不知道 O(1) 更快，而是因为它要换一个更清晰的问题定义：用可控的树操作，换来可解释、可验证的权重比例。

不过，O(1) 调度器还背着一个更重的目标，就是让交互式任务在桌面场景下获得更好的响应性。它为此引入了动态优先级调整机制：内核根据任务累计的睡眠时间 `sleep_avg`、运行时间以及一个 `interactive_credit` 计数，判断它是不是「交互式」，是就临时提高优先级，不是就降低优先级。

这套启发式的直觉并不离谱，一个等待键盘输入的程序确实大部分时间都在睡觉，可它把「猜测用户意图」写进了调度器；睡眠多久算交互式、奖励多少、惩罚多少、信用如何衰减，这些参数互相牵制，调大一个往往会让另一个场景退化，最终变成维护者口中的调参黑洞。

更重要的是，任务可以通过短时间的睡眠与唤醒影响自己的 `sleep_avg`，从而在长期上拿到超出其设计份额的 CPU 时间；调度器越想猜出谁是交互式任务，就越难保证「按比例分配」这件事本身的可验证性。也正是在这个背景下，社区开始寻找一种不再猜测任务意图的公平调度方案。

2007 年，Linux 2.6.23 合并了 Ingo Molnar 的 CFS，也就是完全公平调度器；同一时期 Con Kolivas 的 RSDL 与 SD 补丁也提出了非常接近的思路，后来他独自维护的 BFS 调度器同样面向桌面响应性，但始终没有进入主线。这段插曲本身说明，O(1) 调度器的启发式困境不是某个实现的问题，而是「用打分去猜意图」这条路线走到了上限。

三代调度器的分界线可以用一句话概括：前两代问的是「谁最应该运行」，CFS 改问的是「谁的虚拟进度走得最慢」。这一问之变，把调度问题从经验打分变成了可以计算、可以验证的比例分配。

在这条时间线上，O(n) 到 O(1) 是一次复杂度优化，O(1) 到 CFS 则是一次语义重写。前一次优化让调度器跟上了多任务时代的规模，后一次重写让内核第一次能够用「权重比例」这个可观测、可证明的量来回答公平问题。

## CFS 的公平观：vruntime 与权重映射

要理解 CFS，我们可以先做一个思想实验：假设有一台理想的多任务处理器，能够同时让 n 个可运行任务各自以 1/n 的速度并行推进，那么每个任务的执行进度在任何时刻都保持相同，没有人超前，也没有人落后。

真实 CPU 一次只能执行一条指令流，所谓「同时以 1/n 速度运行」只能靠高速切换去近似；CFS 的目标，就是让每个任务在这台不完美的处理器上，尽可能接近那种「进度同步推进」的理想状态。

要把「进度」变成可计算的量，CFS 引入的是虚拟运行时间 `vruntime`；每个调度实体 `sched_entity` 都维护自己的 `vruntime`，任务每实际运行 `delta_exec` 纳秒，内核就按它的权重把这段物理时间折算成虚拟时间累加到 `vruntime` 上。

```c
/* kernel/sched/fair.c：把物理运行时间折算成虚拟运行时间 */
static inline u64 calc_delta_fair(u64 delta, struct sched_entity *se)
{
    if (unlikely(se->load.weight != NICE_0_LOAD))
        delta = __calc_delta(delta, NICE_0_LOAD, &se->load);
    return delta;
}

/* update_curr() 中会执行：curr->vruntime += calc_delta_fair(delta_exec, curr); */
```

上面这段代码里，`NICE_0_LOAD` 是 nice 值为 0 时对应的权重 1024；对于 nice 0 的任务，物理时间与虚拟时间按 1 比 1 推进；对于权重更高的任务，同样的物理运行时间被除以更大的权重，折算出的 `vruntime` 增量更小，于是它走完一段虚拟进度需要占用更长的物理时间。

反过来，权重低的任务每运行一毫秒就会累加更多的 `vruntime`，很快就会在虚拟时间轴上落后；内核每次挑任务时只做一件事，就是选出 `vruntime` 最小的那个实体，这等价于「挑虚拟进度最慢的那个实体来补进度」。

**CFS 的公平不是把 CPU 平均分给所有任务，而是让每个任务的虚拟进度按权重成比例地同步推进。** 一旦把目标定义成这句话，原本需要全局计算的「每个任务该分多少秒」就转化成了「每次挑最小值」这个局部查询，而最小值查询可以用一棵有序树高效完成。

这里还有一个容易被忽略的细节：`sched_entity` 并不只代表一个任务，它也可以代表一个任务组；一个实体在运行队列里累加 `vruntime` 时用的是自己的 `load.weight`，所以只要改变权重，就能改变它与其他实体之间的份额比例。

在 [[Linux/进程与调度/02 进程描述符 task_struct 深度拆解|task_struct 深度拆解]] 中我们已经看到，`task_struct` 里内嵌了一个 `sched_entity se`，线程组里的每个线程各自拥有一个调度实体。调度器并不直接操作 `task_struct`，它看到的是这些按树状组织的实体，这也为后来把任务组抽象成实体的做法埋下了伏笔。

虚拟时间的折算最终要落到一个除法上，也就是「物理时间乘以 1024 再除以权重」；除法在调度热路径上代价不低，内核因此在 `load_weight` 里预先存了一份逆权重 `inv_weight = 2^32 / weight`，运行时用乘法和右移代替除法。

```c
/* include/linux/sched.h：权重结构里同时存放权重与它的定点倒数 */
struct load_weight {
    unsigned long weight;    /* sched_prio_to_weight[nice + 20] */
    u32 inv_weight;          /* 2^32 / weight，供 __calc_delta() 做乘法折算 */
};
```

上面这段结构解释了为什么 `calc_delta_fair()` 在 nice 0 时直接返回原值，其他情况下才进入 `__calc_delta()`：`NICE_0_LOAD` 对应的权重正好是 1024，折算系数为 1，只有权重发生变化时才需要动用逆权重做定点运算。

还有一个与权重相关的细节发生在 `renice` 的瞬间。任务已经在运行队列里积累了相当多的 `vruntime`，如果只改权重而不做任何修正，同样的虚拟进度会因为权重变化而凭空变得更有价值或者更廉价；内核在 `reweight_task()` 中会按新旧权重比例调整实体已累积的虚拟进度与 `vlag`，尽量让改 nice 这个动作只影响未来的份额，而不追溯性地改写历史。

说到权重，就绕不开 nice 值。Linux 沿用 Unix 的语义，把 nice 范围定为 -20 到 19，数值越小优先级越高，0 是默认值；普通用户只能把 nice 调大，也就是降低优先级，只有持有 `CAP_SYS_NICE` 或者足够 `RLIMIT_NICE` 额度的进程才能把 nice 调小。

`top` 里显示的两列经常让人困惑：`NI` 才是 nice 值，`PR` 是内核优先级，两者相差 20，所以 nice 0 对应 `PR` 20。看到 `PR` 为 20 时不要以为哪里配错了，这只是同一件事的两种表示，`/proc/<pid>/sched` 里的 `prio` 字段同样遵循这个偏移。

CFS 内部并不直接拿 nice 值做算术，而是用一张 `sched_prio_to_weight` 表把 nice 映射成权重；这张表最核心的规律是相邻两级的权重比约为 1.25，因此 nice 每降低 1，竞争份额增加约 25%，nice 相差 10 时份额相差约 9.3 倍，相差 20 时相差约 86.7 倍。

| nice | `sched_prio_to_weight` 权重 | 相对 nice 0 的份额 |
| :-: | --: | --: |
| -20 | 88761 | 86.7 倍 |
| -5 | 3121 | 3.05 倍 |
| 0 | 1024 | 1.00 倍 |
| 5 | 335 | 0.327 倍 |
| 10 | 110 | 0.107 倍 |
| 19 | 15 | 0.0146 倍 |

这张表体现的是乘性语义，而不是线性语义；如果权重按 nice 线性映射，nice 0 相对 nice 19 最多只差二十倍，低优先级任务仍然能抢到可观份额；按 1.25 的倍率指数映射之后，高优先级任务的份额可以压倒性地大，低优先级任务又不会完全饿死，这与用户对 nice 的直觉更接近。

**nice 是乘性的相对优先级，不是线性的绝对优先级。** 调整 nice 时改变的是权重之间的比值，所以 nice 相差 1 带来的收益在权重低端与权重高端都是相同的倍率，而不是相同的绝对 CPU 时间。

需要明确的是，这张映射表是内核实现细节，POSIX 只规定了 nice 的取值范围与「越小越优先」的语义，并没有规定 1.25 这个倍率。把「nice 差 1 等于 25% CPU 差异」当作可移植常数写进容量模型，换一个内核版本或换一个调度器就可能不成立。

权重决定了任务之间的相对份额，但最终能拿到多少 CPU 还受竞争范围影响。任务只与同一个 CPU 运行队列上的任务按权重竞争，cgroup 的 `cpu.weight` 又在组这一层引入一次按权重分配，所以一个服务实际得到的份额，等于它所在每一层组之间的权重比与组内任务权重比共同作用的结果。

举个具体的例子，两个任务同在一个 cgroup 里，nice 都为 0，它们的 CPU 份额就是 1 比 1；如果把其中一个放进权重为 200 的子组、另一个留在权重为 100 的父级子组里，两个任务各自所在的组先按 2 比 1 分 CPU，组内各自只有一个任务，于是最终份额就变成 2 比 1。权重是逐层相乘的，只看某一层的数值无法判断最终结果。

这也是容器编排系统喜欢用 `cpu.weight` 而不是 nice 的原因：编排层面对的是服务与组，权重可以表达「这个服务整体拿多少份额」，而不必去猜组里会有多少个线程。nice 仍然有用，但它作用在组内部，适合微调某个线程相对于同组兄弟的优先级，不适合拿来当跨服务的资源分配接口。

这里还要区分权重与配额。权重是软性的，只在有竞争时决定比例，系统空闲时任何权重的任务都能跑满 CPU；配额是硬性的，cgroup v2 的 `cpu.max` 给每个周期设定了不可超出的上限，即使系统空闲，超出配额的组也会被节流。把两者混为一谈，调优时就容易在「份额不够」与「配额卡死」之间找错方向。

## 时间片怎么算：sched_latency、min_granularity 与算例

CFS 不使用固定时间片，而是每次调度时根据可运行任务数与权重比例动态计算；这个计算由两个参数控制：`sched_latency` 是目标调度周期，也就是让队列里每个任务至少运行一次的时间窗口；`sched_min_granularity` 是单个实体一次运行的最短时间，用来避免任务数很多时切换过于频繁。

内核把这两个默认值写成 6ms 与 0.75ms，但它们并不是在所有机器上都按这个数字生效；CFS 的 `sched_tunable_scaling` 默认采用对数缩放，缩放因子是 `1 + ilog2(min(num_online_cpus(), 8))`，也就是说 1 核机器上因子是 1，8 核及以上因子是 4，此时实际的 `sched_latency` 是 24ms，`sched_min_granularity` 是 3ms。

内核之所以要对时间片做缩放，是因为 CPU 越多，并行执行的可运行任务就越多，同样长的周期在每个 CPU 上感受到的「一轮等待」会被摊薄；用 CPU 数的对数去放大周期，取自 Con Kolivas 的 SD 调度器思路，目的是让多核机器上的切换开销占比不至于因为任务变多而失控。

在 Linux 6.5 的 8 核机器上，你可以直接从 `/proc/sys/kernel` 读到这几个缩放后的值，它们与内核源码里的归一化默认值正好差四倍，第一次对照源码时很容易以为默认值写错了。

```bash
$ sysctl kernel.sched_latency_ns kernel.sched_min_granularity_ns kernel.sched_wakeup_granularity_ns
kernel.sched_latency_ns = 24000000
kernel.sched_min_granularity_ns = 3000000
kernel.sched_wakeup_granularity_ns = 4000000
```

上面输出中的三个值分别对应 24ms、3ms 与 4ms，它们是在 6ms、0.75ms 与 1ms 的归一化值上乘以对数因子 4 得到的；`sched_tunable_scaling` 可以改成 `NONE` 或 `LINEAR`，但绝大多数机器保持默认的 `LOG`，所以讨论时间片时最好先说明自己用的是归一化值还是缩放后的值。

```c
/* kernel/sched/fair.c，Linux 6.5 之前的 CFS：先定周期，再按权重切分 */
static u64 __sched_period(unsigned long nr_running)
{
    if (unlikely(nr_running > sched_nr_latency))
        return nr_running * sysctl_sched_min_granularity;
    return sysctl_sched_latency;
}

/* 简化后的 sched_slice()：沿组层级逐级按权重占比相乘，最后用最小粒度兜底 */
static u64 sched_slice(struct cfs_rq *cfs_rq, struct sched_entity *se)
{
    u64 slice = __sched_period(cfs_rq->nr_running + !se->on_rq);

    for_each_sched_entity(se) {
        struct cfs_rq *qcfs_rq = cfs_rq_of(se);
        slice = __calc_delta(slice, se->load.weight, &qcfs_rq->load);
    }
    return max_t(u64, slice, sysctl_sched_min_granularity);
}
```

上面这段代码表达了三段规则：第一段决定周期长度，`sched_nr_latency` 由 `sched_latency` 除以 `sched_min_granularity` 得到，默认是 8，所以可运行实体不超过 8 个时周期取 `sched_latency`，超过 8 个时周期改为「实体数乘以最小粒度」，保证每个实体至少能拿到最小粒度的时间。

第二段是按权重切分，某个实体分到的时间等于周期乘以它自己的权重占队列总权重的比例；循环里的 `for_each_sched_entity` 会沿着组层级一路向上，把每一层的权重占比连乘起来，所以无论嵌套多少层 cgroup，份额都能按层级传递下去；第三段是用最小粒度给单次时间片兜底，避免某个权重很低的实体在周期里只分到几十微秒。

这里还要区分物理时间片与虚拟时间片。`sched_slice()` 算出来的是实体在真实时间轴上应该连续运行多久，而 `sched_vslice()` 会再把这个值折算成虚拟时间，计算公式是 `slice × NICE_0_LOAD / weight`；新任务入队时内核加上这笔虚拟时间片作为起步欠账，所以新进程不会因为 `vruntime` 从零开始就抢走老任务的 CPU。

为了看清这套算术，我们用未缩放的基线值走三个算例。第一个算例是两个 nice 都为 0 的任务，可运行实体数为 2，小于 8，周期取 6ms，两者权重都是 1024，于是各分到 3ms。

A 运行 3ms 后，它的 `vruntime` 增加 `3ms × 1024 / 1024` 等于 3ms；切换到 B 运行 3ms，B 的 `vruntime` 也增加 3ms。一个周期结束时两者的虚拟进度恰好相同，这就是「同步推进」在数字上的样子。

第二个算例是 A 的 nice 为 0、B 的 nice 为 5，权重分别是 1024 与 335，权重和为 1359，周期仍然是 6ms。A 分到 `6ms × 1024 / 1359` 约为 4.52ms，B 分到 `6ms × 335 / 1359` 约为 1.48ms。

接着看 `vruntime` 的增量：A 的增量是 `4.52ms × 1024 / 1024` 约为 4.52ms，B 的增量是 `1.48ms × 1024 / 335` 约为 4.52ms。物理时间一个是另一个的三倍，虚拟进度却几乎完全同步，这正是权重映射在起作用。

第三个算例是 20 个 nice 都为 0 的任务，可运行实体数超过 8，周期不能再取 6ms，否则每个任务只能分到 0.3ms，低于最小粒度。于是周期被拉长成 `20 × 0.75ms` 等于 15ms，每个任务一次运行 0.75ms。

这个算例把 CFS 的延迟特性暴露得很清楚：可运行任务数增加时，单个任务两次被调度之间的等待时间会随任务数线性增长，20 个任务时是 15ms，200 个任务时就是 150ms；如果机器是 8 核以上，缩放因子把这两个数字再乘以 4，等待时间会变成 60ms 与 600ms。

**CFS 的调度周期会随可运行任务数线性拉长，延迟上界由队列长度决定。** 这也意味着，只要可运行任务数继续增长，任何全局参数调优都只是在延迟与吞吐之间来回搬动问题，而不是消除线性增长本身。

对延迟敏感的服务来说，这个线性增长是必须正视的边界；降低 `sched_latency` 可以让周期变短、响应更快，代价是切换更频繁、吞吐下降；调大 `sched_min_granularity` 能减少切换，却会让延迟变差；更麻烦的是这些参数都是全局的，为某一个服务修改它们，会同时改变整台机器上所有普通任务的调度节奏。

还有一个常见的误解是把 `sched_latency` 当成「所有任务一轮的硬性时长」。它只是内核计算时间片时的目标窗口，只要可运行实体数超过 `sched_nr_latency`，周期就会按最小粒度线性拉长；在多核机器上，每个 CPU 还有各自的运行队列，周期是在单个队列的范围内计算的，不是整台机器同步执行的。

所以针对单个服务的延迟问题，正确的方向通常不是去改全局调度周期，而是减少可运行任务数、用 cgroup 权重表达份额、用 `cpu.max` 给硬配额、用 CPU 亲和性缩小竞争范围，或者把任务交给实时调度策略。关于最后一条路，我在 [[Linux/进程与调度/09 实时调度与调度策略全景——SCHED_FIFO、SCHED_RR 与 SCHED_DEADLINE|实时调度与调度策略全景]] 中会完整展开。

需要注意的是，上面这套 `sched_latency`、`sched_min_granularity` 与 `sched_wakeup_granularity` 都是 CFS 时代的调优入口。从 Linux 6.6 开始，普通任务调度器换成 EEVDF，这三个 `/proc/sys/kernel` 下的参数也随之从代码中移除，升级内核之后继续照搬旧调优脚本，往往只会得到「文件不存在」的报错。

## 红黑树、组调度与唤醒抢占

把 `vruntime` 的计算放到一边，CFS 的单 CPU 调度还依赖运行队列 `cfs_rq` 里的几个关键字段，它们共同决定了实体如何入队、如何被挑中以及如何保持公平基准。

```c
/* kernel/sched/sched.h，Linux 6.6 的 cfs_rq，节选 */
struct cfs_rq {
    struct load_weight load;              /* 队列总权重 */
    unsigned int nr_running;              /* 可运行实体数 */
    s64 avg_vruntime;                     /* 加权平均虚拟时间，EEVDF 使用 */
    u64 avg_load;
    u64 min_vruntime;                     /* 单调推进的基准 */
    struct rb_root_cached tasks_timeline; /* 按 vruntime 排序的红黑树 */
    struct sched_entity *curr;
    struct sched_entity *next;
};
```

上面这段结构里，最核心的是 `tasks_timeline` 这棵红黑树；树按 `vruntime` 排序，最左节点就是 `vruntime` 最小的实体；内核用 `rb_root_cached` 缓存这个最左节点，让挑选下一个任务退化成读一个指针，只有在入队或出队时才需要更新缓存。

入队 `enqueue_entity()`、出队 `dequeue_entity()`、取最小 `pick_next_entity()` 是 CFS 的三类基本操作；红黑树被选中而不是普通二叉搜索树，是因为它给出了最坏情况下的对数复杂度保证，而调度器面对的 `vruntime` 序列又有很强的单调性，普通二叉搜索树在有序插入时很容易退化成链表。

你可以看到，这里存在一次典型的冷热路径交换：取最小值发生在每一次任务切换时，是绝对的热路径；插入与删除只在任务阻塞、唤醒或创建时发生，频率低得多；用一次分支判断维护最左节点缓存，把热路径从树遍历变成指针读取，这笔交易在调度器里非常划算。

另一个关键字段是 `min_vruntime`，它是队列单调向前推进的基准。`update_min_vruntime()` 会用当前运行实体与树上最左实体的 `vruntime` 求一个候选值，再与旧的 `min_vruntime` 取最大值，保证这个基准永远不会后退。

把这段推进逻辑简化出来，核心就是候选值与旧值取最大这一步，任何一次入队、出队或者时钟更新都会触发它。

```c
/* update_min_vruntime() 的简化示意：基准只增不减 */
static void update_min_vruntime(struct cfs_rq *cfs_rq)
{
    u64 vruntime = cfs_rq->min_vruntime;
    struct sched_entity *se = __pick_first_entity(cfs_rq);

    if (cfs_rq->curr)
        vruntime = min_vruntime(vruntime, cfs_rq->curr->vruntime);
    if (se)
        vruntime = min_vruntime(vruntime, se->vruntime);

    cfs_rq->min_vruntime = max_vruntime(cfs_rq->min_vruntime, vruntime);
}
```

上面这段代码里，候选值取的是当前实体与最左实体中的较小者，最终结果再与旧基准取最大，因此无论运行队列发生什么变化，`min_vruntime` 都只会向前走；这个单调性也让「新任务从基准加一笔欠账开始」与「唤醒任务按半个周期补偿」有了稳定的参照，否则补偿量会随着基准回退而失真。

单调性带来三个直接后果。新任务的起始位置有了参照，睡眠任务唤醒时的补偿有了时钟，`vruntime` 的差值也不会因为基准回退而失去意义。这也是为什么你在 `/proc/sched_debug` 里看到的 `vruntime` 绝对值大得毫无规律，真正有信息量的是不同实体之间、以及实体与基准之间的差值。

那么，一个睡眠很久的任务醒来时，CFS 会怎么处理它落后了一大截的 `vruntime` 呢？如果直接按落后的值入队，它会排在最前面，然后连续占用 CPU 把欠账补回来，这会破坏其他任务的份额，也会让「唤醒即抢占」变得过于粗暴。

CFS 的处理写在 `place_entity()` 里；对于新任务，内核从 `min_vruntime` 出发，再加上一个虚拟时间片（`sched_vslice`），也就是给新任务记上一笔起步欠账，避免新进程一创建就抢占正在运行的任务；`sched_child_runs_first` 可以在需要时让子进程优先于父进程运行，但它默认是关闭的。

对于睡眠后唤醒的实体，内核会从 `min_vruntime` 减去半个 `sched_latency` 作为补偿，这也是 `GENTLE_FAIR_SLEEPERS` 特性名的由来。不过这个补偿不是无条件的，内核最终会把实体放回 `max_vruntime(se->vruntime, 补偿后的值)`，既给唤醒者一个有限的领先位置，又不让它无限度地透支未来的 CPU。

**CFS 的响应性来自一个有限的睡眠补偿，而不是对任务意图的准确识别。** 补偿量有明确上限，所以它不会让唤醒者永远压过其他任务；补偿量又确实存在，所以长期睡眠的任务在唤醒瞬间能获得更好的响应。

这套机制就是 CFS 表达响应性的主要手段：它不再判断谁是交互式任务，而是把「睡眠越久、唤醒后越应该优先」写成一个有上限的补偿量。代价是频繁短睡眠的任务会长期享受这份补偿，如果程序用短睡眠做轮询，它得到的 CPU 份额就会超过自身权重应得的部分，这种现象常被称为睡眠者偏袒，或者从另一个角度叫作睡眠惩罚。

接下来我们把视角从单个任务抬到任务组。当 cgroup 出现之后，调度器必须回答一个新问题：如果一个组里有 100 个任务、另一个组里只有 1 个任务，怎样保证两组按组权重分 CPU，而不是让任务数多的一组凭数量取胜。

组调度的答案是分层；每个任务组在父层的运行队列里有一个自己的调度实体，组内任务在组自己的 `cfs_rq` 上竞争；父层先按组权重把 CPU 分给各个组，组内再按任务权重细分，于是 A 组的 100 个任务与 B 组的 1 个任务在权重相同时各拿一半 CPU，A 组内每个任务拿到总 CPU 的 1/200，B 组那个任务拿到 1/2。

**组调度的本质是把公平性做成可嵌套的层级，每一层各自按权重分配。** 父层看到的只有组实体，子层才看到具体任务，所以少量任务组成的组不会被大量任务组成的组按数量淹没。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    ROOT["根 cfs_rq"] --> GA["A 组调度实体<br/>weight 1024"]
    ROOT --> GB["B 组调度实体<br/>weight 1024"]
    GA --> AQ["A 组自己的 cfs_rq"]
    GB --> BQ["B 组自己的 cfs_rq"]
    AQ --> A1["A-1"]
    AQ --> A2["A-2 到 A-100"]
    BQ --> B1["B-1"]

    classDef root fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef group fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef task fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class ROOT root
    class GA,GB,AQ,BQ group
    class A1,A2,B1 task
```

如上图所示，组调度的公平性是一层一层定义的：父层看到的是两个组实体，子层才看到 100 个具体任务。这套结构解决了数量不平衡的问题，代价是每次调度决策都可能在多层红黑树上逐级选择，组越深，计算与调试的复杂度越高。

组权重在 cgroup v1 与 v2 里用了两套不同的取值空间。v1 的 `cpu.shares` 默认 1024、范围 2 到 262144，与进程权重共用一套数值；v2 的 `cpu.weight` 默认 100、范围 1 到 10000，是另一套体系。从 v1 迁移到 v2 时，把 `shares` 的数值原样抄进 `cpu.weight` 是最常见的错误之一。

组这一层还有硬配额机制，也就是 CFS 带宽控制；cgroup v2 的 `cpu.max` 由 `quota period` 两个值组成，例如 `200000 100000` 表示每 100ms 最多运行 200ms 的 CPU 时间；配额用完的组会被节流，直到下一个周期重新补充，节流次数与时长可以在 `cpu.stat` 的 `nr_throttled` 与 `throttled_usec` 里看到。

**配额不是权重，它不会因为系统空闲就自动放开。** 一个设置了 `cpu.max` 的容器即使宿主机有大量空闲 CPU，超出配额的线程也会在周期末被强制停住，这种周期性停顿在应用层表现为 p99 延迟毛刺，排查时如果只盯着 CPU 使用率，很容易漏掉 cgroup 侧的节流。

关于 cgroup v1 到 v2 的层级、控制器与 PSI 的完整机制，我在 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|Cgroups 资源约束与压力感知]] 那一篇里展开过，这里只需要记住调度器侧的分工：权重决定竞争时的比例，配额决定不可超出的上限，两者作用于不同的约束。

CFS 带宽控制的记账单位是每个 CPU 上的 `cfs_rq`，当某个组的配额用完，内核会把这个组在当前 CPU 上的 `cfs_rq` 标成 throttled，组内所有任务一起停到下一个周期；`cpu.max` 的 period 默认是 100ms，配额可以在组内多个 CPU 之间共享，运行时每个 CPU 按 `sched_cfs_bandwidth_slice_us`（默认 5ms）的粒度从组配额里取用。也正因为节流是按组发生的，一个线程数远超 CPU 数的容器，即使总 CPU 使用率看起来不高，也可能在周期末被集体卡住。

这套带宽控制与 EEVDF 是正交的。EEVDF 换掉的是 fair 类里「在合格实体中选谁」的逻辑，并不改变 cgroup 对组配额的记账与节流；在 6.6 之后，容器里看到的周期性停顿仍然可能来自 `cpu.max`，排查时要把配额节流和调度延迟分开看。

最后来看抢占；CFS 里的抢占主要有两类触发，一类是当前任务把时间片跑完了，由时钟中断里的 `check_preempt_tick()` 判定；另一类是更高待遇的任务被唤醒，由 `check_preempt_wakeup()` 判定，比较的是唤醒实体的 `vruntime` 与当前实体的差值有没有超过 `sched_wakeup_granularity` 折算后的虚拟时间。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["当前任务运行"] --> B{"触发条件"}
    B -->|"时间片耗尽"| C["check_preempt_tick"]
    B -->|"高优先级实体唤醒"| D["check_preempt_wakeup"]
    C --> E["置 TIF_NEED_RESCHED"]
    D --> E
    E --> F{"目标任务是否在本 CPU"}
    F -->|"是"| G["下一个抢占点调用 schedule()"]
    F -->|"否"| H["smp_send_reschedule 发送 IPI"]
    H --> G

    classDef trig fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef act fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef ipi fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class A,B trig
    class C,D,E,G act
    class F,H ipi
```

如上图所示，无论哪一种触发，最终都要落到 `TIF_NEED_RESCHED` 这个标志上。如果目标任务就在当前 CPU，置位即可，内核会在返回用户态或者下一个可抢占点调用 `schedule()`；如果目标任务在另一个 CPU 上，就必须通过处理器间中断把它叫醒，这也是 `/proc/interrupts` 里 `RES` 计数在唤醒抢占频繁时会明显升高的原因。

唤醒抢占的余量 `sched_wakeup_granularity` 是一个典型的工程折中。余量太小，频繁睡眠唤醒的任务会不断抢占当前任务，上下文切换暴涨；余量太大，wakeup 的交互式任务要等到当前任务跑完时间片才有机会运行，响应性变差。CFS 用一个经验值在这两端之间取平衡，也把这份取舍留给了每一个负载不同的机器。

把这个判据放到一个具体数字上会更容易理解。假设当前实体的 `vruntime` 是 100ms，被唤醒实体的 `vruntime` 是 98.5ms，两者相差 1.5ms；在 8 核机器上 `sched_wakeup_granularity` 是 4ms，按唤醒实体权重折算成虚拟时间后仍然大于 1.5ms，于是这次唤醒不会立即抢占，当前任务可以继续运行到时间片结束。如果你把余量调到 1ms，同样的差值就会触发抢占，唤醒任务的响应更快，代价是切换次数增加。

这也解释了为什么调 `sched_wakeup_granularity` 经常「按下葫芦浮起瓢」。它直接改变两件事：唤醒抢占的频率，以及频繁睡眠任务从补偿里得到的好处；这两个效果在不同负载下方向相反，没有一个全局取值能让交互式服务与吞吐型服务同时满意，所以 CFS 之后的 EEVDF 干脆把这套余量比较换成了虚拟截止时间比较。

## EEVDF：把请求长度与虚拟截止时间引入公平调度

讲到这里，CFS 的公平模型已经完整了，但它有两个长期存在的软肋。第一，响应性依赖睡眠补偿与唤醒抢占的经验参数，内核并不知道某个任务「想要多长的连续运行时间」，只能用睡眠行为去猜；第二，所有任务共享一个全局调度周期，当可运行任务数增长时，单个任务两次被调度之间的间隔线性拉长，延迟不再有任何明确的上界。

2023 年，Peter Zijlstra 提交的 EEVDF 补丁在 Linux 6.6 中被合并，替换了普通任务调度类里的 CFS 挑选策略；EEVDF 全称 Earliest Eligible Virtual Deadline First，最早由 Stoica 与 Abdel-Wahab 在 1995 年提出，它的目标是在按权重分配份额的同时，让任务能够通过「请求长度」表达自己的延迟偏好。

把 CFS 与 EEVDF 放在同一张表里对照，两者的继承关系与差异会更直观。

| 维度 | CFS | EEVDF |
| :--- | :--- | :--- |
| 挑选依据 | 红黑树最左实体，`vruntime` 最小 | 合格实体中虚拟截止时间最早 |
| 响应性来源 | 睡眠补偿加唤醒抢占余量 | 请求长度与虚拟截止时间 |
| 全局周期 | `sched_latency` 目标周期 | 无全局周期，按实体 slice 推进 |
| 新任务放置 | `min_vruntime` 加起步欠账 | 围绕 `avg_vruntime` 保留 lag |
| 时间片参数 | `sched_min_granularity` 等可调 | `sched_base_slice`，6.12 起可请求 slice |
| 抢占触发 | tick 检查加唤醒差值比较 | 请求耗尽或虚拟截止时间更早 |

这张表里最值得留意的是「全局周期」一行。CFS 的时间片计算依赖一个全局的目标周期，任务数上涨时只能把周期拉长；EEVDF 用每个实体自己的请求长度与虚拟截止时间替代了全局周期，任务数增长时仍然是逐个实体计算截止时间，延迟不再被同一个周期公式统一放大。

EEVDF 保留 `vruntime` 与权重映射，但把「谁欠了多少服务」显式定义成一个叫 lag 的量；设队列中所有实体的加权平均虚拟时间为 `V = Σ(w_i × v_i) / Σw_i`，某个实体的虚拟运行为 `v_i`，那么它欠下的服务可以写成 `lag_i = w_i × (V - v_i)`；lag 为正表示它得到的服务少于应得份额，lag 为负表示它已经超出应得份额。

内核在 `struct sched_entity` 里存的是不带权重因子的虚拟 lag `vlag = V - v_i`，并在 `update_entity_lag()` 里把算出来的差值夹在正负 `max(2 × slice, TICK_NSEC)` 对应的虚拟时间之间。这个限幅非常重要，因为加权平均 `V` 会随着实体入队、出队与改权重而漂移，如果任由 lag 累积，某个任务就可能因为平均值的变化而凭空获得或失去大量额度。

有了 lag，资格判定就变得直接。`entity_eligible()` 检查的是 `V >= v_i`，也就是 lag 不小于 0；只有已经「欠账」或者恰好拿够份额的实体，才有资格参与这一轮的竞争。一个已经超前的实体，即使它的 `vruntime` 在某个瞬间看起来很小，也会因为 lag 为负而被排除，从而不会继续挤占其他任务的份额。

在合格的实体里，EEVDF 挑选虚拟截止时间最早的那个；每个实体的虚拟截止时间定义为 `vd_i = ve_i + r_i / w_i`，其中 `ve_i` 是实体当前的虚拟运行时间，`r_i` 是它请求的时间片长度，`w_i` 是权重；用内核里的函数表示，就是 `deadline = vruntime + calc_delta_fair(slice, se)`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["任务入队或唤醒"] --> B["update_entity_lag：计算 lag 并限幅"]
    B --> C["计算虚拟截止时间 deadline = vruntime + slice × 1024 / weight"]
    C --> D{"lag 是否不小于 0"}
    D -->|"否"| E["不合格：本轮不参与挑选"]
    D -->|"是"| F["合格：进入候选集合"]
    F --> G["pick_eevdf：在合格实体中选 deadline 最早者"]
    G --> H["运行到请求耗尽或出现更早的截止时间"]
    H --> I["deadline 推进一个 slice，重新计算资格"]
    I --> D

    classDef start fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef calc fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef pass fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef fail fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    classDef pick fill:#bd93f9,stroke:#bd93f9,color:#282a36
    class A start
    class B,C,I calc
    class D,F,G,H pass
    class E fail
```

如上图所示，EEVDF 的决策链可以拆成资格与截止时间两步：先看实体是否欠账，再看它请求的这段服务最晚应该在什么虚拟时间点前完成。资格保证长期份额不被破坏，截止时间让不同请求长度的任务在同一轮竞争里排出一个确定的先后顺序。

这个公式里最值得玩味的是 `r_i / w_i`。在权重相同的情况下，请求 1ms 的任务，虚拟截止时间会比请求 3ms 的任务早 2ms 对应的虚拟时间，于是它先运行；请求越短，越早被选中，这就是 EEVDF 表达延迟优先级的方式。**EEVDF 把「延迟敏感」从内核的猜测变成了应用可以声明的请求长度。**

**资格判定守住长期份额，虚拟截止时间决定短期先后。** 前者保证任何任务都无法靠短请求长期超支，后者让真正需要低延迟的任务在同一轮竞争里先拿到 CPU。

当然，短请求不会让任务突破自己的权重份额；一个任务每次请求很短，确实会更频繁地拿到运行机会，但每运行一次它的 `vruntime` 都会前进，lag 会下降，等到它拿够了应得的那一份，资格判定会把它拦下来，把 CPU 让给其他欠账的实体。

用一个最简单的双任务例子可以看清资格与截止时间如何配合。假设 A 与 B 权重都是 1024，两者的 `vruntime` 都停在 100ms，A 的请求长度是 3ms，B 的请求长度是 1ms，那么 A 的虚拟截止时间是 103ms，B 是 101ms，EEVDF 先挑 B 运行。

B 运行 1ms 后 `vruntime` 变成 101ms，此时队列的加权平均 `V` 变成 100.5ms，B 的 lag 是负的 0.5ms，已经不满足资格；A 的 lag 是正的 0.5ms，仍然合格，于是内核把 CPU 交给 A。这个例子说明，短请求让 B 先跑，但 B 不能靠短请求连续霸占 CPU，一旦它超前于平均进度，资格判定就会把它拦下，直到 A 也拿到应得份额。

实现上，内核仍然用红黑树按 `vruntime` 排序，只是给每个节点增加了一个 `min_deadline` 字段，记录子树里最小的虚拟截止时间；`pick_eevdf()` 沿着树下降，跳过整棵不合格的子树，再在合格子树里用 `min_deadline` 剪枝，从而在对数复杂度内找到截止时间最早的合格实体。

维护 `min_deadline` 的代价落在入队与出队路径上，每次树结构变化都要沿祖先节点回填子树最小值，复杂度仍然是 O(log n)；相比 CFS 只缓存最左节点，EEVDF 多了一点维护成本，但它换来的是在合格实体里按截止时间挑选的能力，这也是「延迟优先级」在数据结构上的落点。

6.6 里的 `RUN_TO_PARITY` 特性还改变了时间片届满的方式；CFS 在每个时钟 tick 上检查当前任务是否用完时间片，EEVDF 则让当前任务一直运行到请求耗尽或者失去资格；`update_deadline()` 在 `vruntime` 追上 `deadline` 时重新计算一个新的 `deadline`，并在队列里还有别的实体时触发重新调度。

唤醒抢占在 6.6 里也被简化了。`check_preempt_wakeup()` 不再做 `vruntime` 差值比较，而是直接调用 `pick_eevdf()`，如果被唤醒的实体正好是 EEVDF 会挑中的那个，就触发抢占；也就是说，唤醒抢占的判据从「领先幅度够不够大」变成了「虚拟截止时间是不是足够早」。

新任务与睡眠任务的处理也随之改变。`place_entity()` 不再围绕旧的 `min_vruntime` 做固定补偿，而是以加权平均 `avg_vruntime()` 为基准放置实体，并尽量保留它原有的虚拟 lag；对于首次入队的实体，`PLACE_DEADLINE_INITIAL` 会让它的初始截止时间只增加半个虚拟时间片，使它以一个温和的位置进入竞争。

这里有一个容易漏掉的数学细节：把一个新实体插入队列会改变加权平均 `V`，如果直接按原来的 lag 放置，它入队后的有效 lag 会被平均值的变化稀释掉。`place_entity()` 在 `PLACE_LAG` 特性下会先把 lag 按新旧总权重比例放大，再用放大后的值计算入队 `vruntime`，这样实体在插入前后拥有的服务额度才不会凭空中蒸发。

睡眠任务的 lag 处理是 EEVDF 落地过程中争议最多的地方；6.6 先把 `vlag` 限幅在有限范围内，后续版本又引入了延迟出队与按虚拟时间衰减 lag 的机制，防止任务通过短暂睡眠重置负 lag 来套利；这些细节在不同小版本之间存在差异，做精确的行为分析时要以目标机器的内核代码为准。

还有一个非常重要的版本边界：6.6 的 EEVDF 使用固定的基础时间片 `sysctl_sched_base_slice`，默认 0.75ms，同样按 `1 + ilog2(min(cpus, 8))` 缩放，调试入口在 `debugfs` 的 `base_slice_ns`，而 CFS 时代的 `sched_latency_ns`、`sched_min_granularity_ns` 与 `sched_wakeup_granularity_ns` 已经消失。应用想自定义请求长度，要等到 Linux 6.12：主线提交 `857b158dc5e8` 开始用 `sched_attr::sched_runtime` 传递 slice 建议，并把值夹在 0.1ms 到 100ms 之间。

```c
/* Linux 6.12+：通过 sched_setattr 给普通任务建议一个 1ms 的请求时间片 */
struct sched_attr attr = {
    .size = sizeof(attr),
    .sched_policy = SCHED_NORMAL,
    .sched_nice = 0,
    .sched_runtime = 1 * 1000 * 1000, /* 单位纳秒，内核夹在 0.1ms 到 100ms */
};

syscall(SYS_sched_setattr, 0, &attr, 0);
```

上面这段代码把 `sched_runtime` 当作普通任务的请求长度，而不是 `SCHED_DEADLINE` 的运行时预算。请求 1ms 的任务会在虚拟截止时间上获得优势，但它的长期 CPU 份额仍然由 nice 与 cgroup 权重决定；内核建议应用用自己周期性工作的较高分位运行时间作为请求长度，而不是把请求压到极短去换取调度次数。

社区在 EEVDF 之前还讨论过给任务增加一个独立的 `latency-nice` 数值，用来表达「我愿意用多少吞吐换响应」，但主线最终落地的是 `sched_attr::sched_runtime` 这个 slice 建议入口，而不是一个新的 nice 维度。你在 6.6 与 6.12 上能依赖的延迟表达手段，就是调整请求长度，其余仍然要回到权重、配额、亲和性与实时调度类。

需要明确的是，EEVDF 仍然是 fair 调度类里的份额调度器，不是实时调度器。它没有为单个任务给出硬性的响应时间上界，任务的等待时间依然受可运行任务数、CPU 配额、中断与内核路径影响；它改变的是「在相同份额下谁先获得 CPU」，而不是「所有任务都能在多少毫秒内完成」。

从调度器演进的角度看，EEVDF 是一次「在稳定抽象上更换策略」的典型工程：`sched_entity`、`vruntime`、红黑树、组调度与带宽控制全部保留，换掉的是挑选条件与时间片届满的判定。这样做的代价是内核里同时留下了两代语义的痕迹，观测工具与调优脚本必须按内核版本区分；收益是使用者的接口基本不变，而普通任务终于有了一个显式的延迟表达入口。

## 观测、排查与边界

讲完机制，我们把视角切回现场；要判断一台机器上的调度是否正常，最朴素也最有效的入口是每个任务的 `/proc/<pid>/schedstat`，它按顺序给出三个数：任务在 CPU 上累计运行的时间、在运行队列里等待的时间，以及被调度运行的次数。

```bash
$ cat /proc/12345/schedstat
# 运行时间(ns)     等待运行队列时间(ns)     被调度次数
124567890         4567890                 1234
```

上面输出里第一个数是运行时间，第二个数才是等待时间，很多人在初读时会把顺序记反；等待时间与运行时间的比值越高，说明这个任务花在排队上的时间相对越多；需要注意的是，如果这三个数字都是 0，通常说明 `CONFIG_SCHED_INFO` 没有开启，或者 `/proc/sys/kernel/sched_schedstats` 处于关闭状态。

在 6.6 这类默认关闭 schedstats 的内核上，`schedstat` 的统计由静态键控制，默认读到的是三个 0，排查前要先把 `/proc/sys/kernel/sched_schedstats` 打开，代价是调度热路径上多一组统计更新。

```bash
$ sysctl kernel.sched_schedstats
kernel.sched_schedstats = 0
$ sudo sysctl -w kernel.sched_schedstats=1
kernel.sched_schedstats = 1
```

上面两条命令说明了为什么很多机器上直接 `cat /proc/<pid>/schedstat` 只能看到零值。打开统计之后，等待时间才会开始累积；如果你只想临时排查，排查结束记得把它关回去，避免长期承担统计开销。

`/proc/<pid>/sched` 提供了更细的调度属性，它以键值对形式列出当前实体的 `vruntime`、`exec_start`、`sum_exec_runtime` 与迁移次数，以及 `prio`、`policy` 和主动、被动切换次数；在 6.6 里 `deadline` 与 `slice` 更多出现在 `/proc/sched_debug` 的任务行里，两个文件的字段需要按版本区分。对于 fair 任务，`prio` 等于 nice 加 120；`policy` 为 0 表示 `SCHED_NORMAL`，2 表示 `SCHED_RR`，6 表示 `SCHED_DEADLINE`，把它和 `chrt -p` 的输出放在一起看，可以快速确认任务是否真的落在了预期的策略上。

```bash
$ grep -E 'se\.(vruntime|sum_exec_runtime)|^policy|^prio|nr_(in)?voluntary' /proc/12345/sched
se.vruntime                              :   123456.789000
se.sum_exec_runtime                      :    45678.901234
policy                                   :               0
prio                                     :             120
nr_voluntary_switches                    :           12000
nr_involuntary_switches                  :             345
```

从上面输出可以看到，`se.vruntime` 是当前实体的虚拟运行时间，`se.sum_exec_runtime` 是累计在 CPU 上运行的真实时间，`policy` 与 `prio` 能确认任务所处的调度类。主动切换次数高通常意味着任务频繁阻塞在 I/O、锁或者睡眠上，被动切换次数高则说明它经常被抢占，两者的组合比单独的 CPU 使用率更能说明一个线程在等什么。

`/proc/sched_debug` 则把每个 CPU 的运行队列摊开给你看，包括队列长度、总权重、`min_vruntime`、`avg_vruntime` 以及树上实体的 `vruntime` 与 `deadline`。这个文件依赖 `CONFIG_SCHED_DEBUG`，在 6.6 之后它的字段已经按 EEVDF 的语义更新，不能再拿 CFS 时代的字段名去对照。

```bash
$ head -n 24 /proc/sched_debug
cpu#0, 2600.000 MHz
  .nr_running                    : 3
  .nr_switches                   : 1234567
  .curr->pid                     : 12345
  .clock                         : 123456.789000
cfs_rq[0]:
  .exec_clock                    : 12345.678900
  .left_vruntime                 : 123455.000000
  .min_vruntime                  : 123455.000000
  .avg_vruntime                  : 123450.123456
  .nr_running                    : 3
  .load                          : 3072
```

上面这段输出里，CPU 段落的 `nr_running` 与 `nr_switches` 描述整体压力，`cfs_rq[0]` 段落的 `min_vruntime`、`avg_vruntime` 与 `left_vruntime` 描述虚拟时间的基准位置，`load` 则是队列总权重。观察某个实体的 `vruntime` 与 `avg_vruntime` 的差值，就能判断它当前是欠账还是超前；如果队列里大量实体都长期落在负 lag 一侧，往往说明有更高层的约束把它们限制在配额或亲和性范围内。

排查延迟毛刺时，`perf sched` 能把调度事件还原成时间线，`perf sched latency` 会给出每个任务的平均延迟、最大延迟与切换次数；平均延迟正常而最大延迟很高，通常不是持续的 CPU 竞争，而是某个瞬间的锁持有、内存回收、中断风暴或者跨 NUMA 迁移造成的停顿，这时要顺着时间点去看 `sched_switch` 前后的现场。

```bash
$ perf sched record -- sleep 5
$ perf sched latency
# -------------------------------------------------------------------------
# Task                  | Runtime | Switches | Average delay | Maximum delay
# -------------------------------------------------------------------------
# app:worker-3          | 1234 ms |     5678 |      0.123 ms |       12.34 ms
# app:worker-1          | 1100 ms |     5432 |      0.098 ms |        8.76 ms
```

上面输出里的 `Maximum delay` 是定位毛刺的关键，它记录的是任务从被唤醒到真正获得 CPU 之间的最长等待；把 `perf sched` 的时间线与 `vmstat 1` 的 `r` 列、`/proc/interrupts` 的 `RES` 计数放在一起，可以区分是运行队列本身就长、唤醒抢占太频繁，还是跨 CPU 的调度中断太多。

`vmstat 1` 给出的 `r` 列是运行队列长度，`cs` 列是每秒上下文切换次数，两个数字配合起来能快速判断机器是不是处于调度压力之下。

```bash
$ vmstat 1 2
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in    cs us sy id wa st
 6  0      0 1153436  12000 121634560    0    0   512   128 1024  2048 12  3 84  1  0
 4  0      0 1148920  12000 121634560    0    0     0   256  980  1960  9  2 88  1  0
```

上面输出里 `r` 长期大于 CPU 核数说明可运行任务已经排队，`cs` 升高则要结合 `/proc/interrupts` 的 `RES` 计数判断是正常任务切换还是唤醒抢占过于频繁。需要留意的是，容器内看到的 `vmstat` 如果读取的是宿主机 `/proc`，这些数字反映的是整台机器而不是单个容器，容器自己的 CPU 压力要看 cgroup 的 `cpu.stat` 与 `cpu.pressure`。

更细的等待时间分布可以用 `runqlat` 一类的 BPF 工具观察，它以直方图形式统计任务在运行队列里等待的微秒数；内核侧的 `sched_stat_wait` tracepoint 与 `sched_switch` 也能提供逐次切换的证据；工具的选择取决于你要回答的问题，问「谁在等」看 `schedstat` 与 `perf sched`，问「等了多久」看 `runqlat`，问「为什么等」要回到队列长度、配额节流与 CPU 亲和性。

至于容器自己的 CPU 配额与节流，cgroup v2 的 `cpu.stat` 给出了最直接的账本，`nr_periods` 是经过的周期数，`nr_throttled` 是发生节流的周期数，`throttled_usec` 是被强制停住的累计时长。

```bash
$ cat /sys/fs/cgroup/kubepods.slice/.../cpu.stat
usage_usec 123456789
user_usec 100000000
system_usec 23456789
nr_periods 10000
nr_throttled 321
throttled_usec 8765432
```

上面输出里只要 `nr_throttled` 不为零，就说明这个容器在部分周期里撞到了 `cpu.max` 的上限。节流造成的延迟毛刺与调度器队列过长在应用层看起来很像，但前者在 `cpu.stat` 里有明确计数，后者则表现为 `schedstat` 等待时间升高，顺着这两个入口就能把两类问题分开。

**容器里的延迟毛刺，先分清是 CPU 配额节流还是运行队列等待。** 前者看 `cpu.stat` 的节流计数，后者看 `schedstat` 的等待时间，两个入口指向完全不同的排查方向。

说到边界，第一件要分清的是 nice、cgroup 权重与配额的作用范围。nice 只在同一个 fair 调度类、同一个运行队列的竞争里生效，遇到实时任务或者被 `cpu.max` 卡住的配额时毫无办法；`cpu.weight` 只影响组之间的比例，不保证绝对时间；`cpu.max` 才是硬上限，但它也带来了周期性节流。

第二件要分清的是任务在哪个 CPU 上竞争。每个 CPU 有独立的 `cfs_rq`，负载均衡通过 `sched_domain` 层级在 SMT、多核、NUMA 之间迁移任务，层级越高迁移代价越大；用 `taskset` 或 `sched_setaffinity` 把任务绑死，等于主动放弃了均衡能力，绑得不好就会出现「机器整体很闲、某个 CPU 上排长队」的局面。

负载均衡并不是在每次调度时都发生，它由时钟中断触发，经软中断进入 `rebalance_domains()`，在 `sched_domain` 层级上从下往上寻找可以迁移的任务；同一个调度域里还要检查缓存热度与迁移成本，避免为了抹平一点负载而破坏刚预热好的缓存。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart BT
    SMT["SMT 调度域<br/>同一物理核的超线程<br/>迁移代价最低"]
    MC["MC 调度域<br/>同一物理 CPU 的多个核<br/>共享 L3 缓存"]
    NUMA["NUMA 调度域<br/>跨 NUMA 节点<br/>迁移代价高"]
    SMT --> MC --> NUMA
    LB["周期性与 idle 负载均衡"] -.->|"自下而上寻找不均衡"| SMT
    LB -.-> MC
    LB -.-> NUMA

    classDef low fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef mid fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef high fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    classDef lb fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class SMT low
    class MC mid
    class NUMA high
    class LB lb
```

如上图所示，调度域是一棵自下而上的树，负载均衡先在开销最低的近邻层级找均衡，找不到再往上层走。层级越高，迁移破坏的缓存局部性越大，所以内核宁可容忍轻微的负载不均，也不愿频繁做跨 NUMA 的迁移；这也是为什么 `taskset` 绑核用错了会制造「空闲 CPU 与拥挤 CPU 同时存在」的怪现象。

第三件是容器场景的视角差。容器里的进程看到的是宿主机的调度器，`/proc/sched_debug` 与 `schedstat` 反映的也是宿主机运行队列的状态；容器自己的份额由 `cpu.weight` 决定，上限由 `cpu.max` 决定，CPU 压力可以看 `cpu.pressure`。把这些值和宿主机的全局指标混在一起看，很容易把邻居的负载误判成容器自己的问题。

第四件是内核版本带来的观测差异。6.6 之后 `/proc/sched_debug` 里的 `min_vruntime`、`avg_vruntime` 与 `se.deadline`、`se.slice` 字段都不是 CFS 时代的旧物，`/proc/<pid>/sched` 的字段也随版本增减，拿旧文章里的字段解释新机器上的输出，很容易把 EEVDF 的 lag 误读成 CFS 的睡眠补偿；做跨版本对比时，先确认 `uname -r` 与内核源码里的调度器实现，再谈具体数字。

关于 CPU 隔离、实时性与亲和性的系统化方法，我在 [[Linux/性能工程/06 CPU 调度延迟与隔离——实时性、亲和性与 cgroup CPU|CPU 调度延迟与隔离]] 中有完整展开；调用链上的热点与火焰图分析可以结合 [[Linux/性能工程/04 CPU 性能分析——perf、火焰图与热点定位|CPU 性能分析]] 一起看，这里只强调调度器能解释的那一部分：任务什么时候被选中、等了多久、为什么没有轮到它。

最后回到性能优化的判断上，调度器不是用来「让程序变快」的。调整 nice、权重与时间片，改变的是任务获得 CPU 的时机与份额，不会缩短一次计算本身的耗时；如果吞吐瓶颈在算法、锁竞争、缺页或者 I/O，把任务设为实时只会让它更早拿到 CPU，然后更快地把瓶颈暴露出来。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 普通任务调度器从 O(n)、O(1) 到 CFS 与 EEVDF 的演进，以及每一代实现背后的数据结构、时间片计算与公平定义。

回顾整条主线，O(n) 调度器用遍历打分解决了「挑一个任务」的问题，却把公平留给了经验系数；O(1) 调度器用双数组、位图与动态优先级把挑选成本压到常数，却在交互式启发式里陷入了参数互相冲突的困境；CFS 把问题重新定义为「让每个实体的虚拟进度按权重同步推进」，用 `vruntime`、红黑树、单调的 `min_vruntime`、组调度与唤醒补偿搭起了一套可计算、可观测的公平模型。

到了 EEVDF，公平模型里又加入了两个量：lag 描述任务欠了多少服务，虚拟截止时间描述它请求的这段服务应该在多早之前完成。**从「谁的 vruntime 最小」到「谁欠着服务且虚拟截止时间最早」，Linux 的普通任务调度器完成了从比例公平到「比例公平加延迟偏好」的一次扩展。**

这条演进线索也提醒我们，调度器的边界始终存在：它只能在就绪任务之间做分配，无法消除 CPU 配额、运行队列长度、中断与内核路径带来的延迟；想要真正的响应性保证，需要把任务交给实时调度类，而那条路上有另一套完全不同的规则与代价。在下一篇文章 [[Linux/进程与调度/09 实时调度与调度策略全景——SCHED_FIFO、SCHED_RR 与 SCHED_DEADLINE|实时调度与调度策略全景]] 中，我会为你讲解五种调度类的严格层次、RT 节流、优先级继承以及 `SCHED_DEADLINE` 的三参数与准入控制。

## 参考资料

1. Linux Kernel Documentation, *CFS Scheduler*: https://docs.kernel.org/scheduler/sched-design-CFS.html
2. Linux Kernel Documentation, *EEVDF Scheduler*: https://docs.kernel.org/scheduler/sched-eevdf.html
3. Linux Kernel Source, `kernel/sched/fair.c` 与 `kernel/sched/core.c`（Linux 6.5/6.6 中的 CFS、EEVDF 与权重表）: https://github.com/torvalds/linux
4. Linux Kernel Documentation, *Control Group v2*（`cpu.weight`、`cpu.max` 与 `cpu.stat`）: https://docs.kernel.org/admin-guide/cgroup-v2.html
5. I. Stoica, H. Abdel-Wahab, *Earliest Eligible Virtual Deadline First: A Flexible and Accurate Mechanism for Proportional Share Resource Allocation*, 1995.
6. Peter Zijlstra, *EEVDF 补丁系列与设计讨论*, LWN.net: https://lwn.net/Articles/925371/ 与 https://lwn.net/Articles/969062/
7. Linux Kernel Source, `kernel/sched/debug.c` 与 `kernel/sched/stats.c`（`/proc/sched_debug`、`/proc/<pid>/schedstat` 字段实现）: https://github.com/torvalds/linux
8. Brendan Gregg, *Systems Performance*, 2nd Edition, Chapter 6 "CPUs", Addison-Wesley, 2020.
