---
title: "02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争"
date: 2026-12-21
tags: [Linux, KVM, 虚拟化, 调度, 性能优化]
keywords: [vCPU, KVM_RUN, 超分, Steal Time, 运行队列, EEVDF, CFS, schedstat, PSI, vcpupin, emulatorpin, NUMA, cgroup, cpu.max, isolcpus, nohz_full]
aliases: [vCPU 调度与超分, vCPU 超分, Steal Time 与绑核, 虚机 CPU 性能]
---

# 02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争

**摘要：**

在上一篇文章里，我们沿着 libvirt、QEMU 与 KVM 三个角色，把一台虚拟机在宿主机上的形态和 `KVM_RUN` 循环拆开看过，知道了虚机的每个 vCPU 在宿主机上都是一个普通线程；今天这篇文章，我们就顺着这条线程线索把 CPU 时间到底由谁分配讲清楚。你在虚机里看到 8 个 vCPU，却经常遇到响应变慢、长尾抖动，问题往往不在虚机内部，而在宿主机调度器如何排队、如何限流、如何把这些线程放上物理核；本文会先还原 Guest 调度器与宿主机调度器的两层关系，再沿着运行队列、PSI、调度延迟走到 Steal Time 的统计口径，然后讨论超分的承诺结构、cgroup 配额与权重、绑核与 NUMA 亲和，最后用一条现场定位主线把 Guest 与宿主机两侧的证据对齐。读完之后，你应当能够回答两个问题：虚机的 CPU 慢在哪一层，以及超分、隔离和绑核之间怎样取舍。

## 从 KVM_RUN 回到宿主机调度器：vCPU 到底是谁在运行

在上一篇文章中，我为你详细讲解了 [[Linux/KVM虚拟化与沙箱/01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系|一台虚拟机如何运行]]，那里的结论是 libvirt 负责描述、QEMU 负责搭建设备与内存、KVM 负责把 Guest 的 CPU 执行和内存访问交给硬件虚拟化能力；而今天这个问题要从那个结论再往下走一步：既然 vCPU 只是 QEMU 进程里的一个线程，那虚机拿到的 CPU 时间究竟由谁说了算。

把一台正在运行的 KVM 虚机拉到宿主机进程视图里，你会看到 QEMU 进程下面挂着一组线程，名字里带 `CPU 0/KVM`、`CPU 1/KVM` 的正是 vCPU 线程，此外还有主循环、I/O 线程以及若干 worker 线程。

```bash
$ ps -T -p 18432 -o pid,tid,psr,stat,comm
    PID     TID PSR STAT COMMAND
  18432   18432  12 Ssl  qemu-system-x86
  18432   18440   3 Sl   CPU 0/KVM
  18432   18441  17 Sl   CPU 1/KVM
  18432   18442   5 Sl   CPU 2/KVM
  18432   18443  21 Sl   CPU 3/KVM
  18432   18447  14 Sl   IO iothread1
  18432   18452   8 Sl   worker
```

上面这段输出里，`TID` 是宿主机线程号，`PSR` 是最近一次运行所在的逻辑 CPU，`STAT` 为 `Sl` 表示这些线程处于可中断睡眠状态；vCPU 线程之所以经常显示为睡眠，是因为 Guest 暂时没有可运行任务或者正在等待设备事件，而不是虚机不存在了。

每个 vCPU 线程执行的主干，是一个围绕 `ioctl(vcpu_fd, KVM_RUN, 0)` 反复进入内核的循环，进入之后 CPU 从用户态切进 KVM，再通过 VM Entry 执行 Guest 指令，遇到特权操作、设备访问、中断或者 HLT 时触发 VM Exit 回到内核与用户态。

```c
/* QEMU 的 vCPU 线程主干，大幅简化示意 */
for (;;) {
    ioctl(vcpu_fd, KVM_RUN, 0);      /* VM Entry，执行 Guest 直到发生 VM Exit */
    switch (run->exit_reason) {
    case KVM_EXIT_IO:                /* 端口 I/O，交给 QEMU 设备模型 */
    case KVM_EXIT_MMIO:              /* MMIO 访问，交给 QEMU 设备模型 */
    case KVM_EXIT_HLT:               /* Guest 执行 HLT，线程进入等待 */
    default:                         /* 中断注入、信号、嵌套退出等 */
    }
}
```

上面这段伪代码省略了信号处理和设备模拟细节，但主线很清楚：vCPU 线程并不是一直在裸跑 Guest 代码，它在 `KVM_RUN` 的进出之间来回切换，Guest 的每一次 I/O、每一次中断注入、每一次空闲停机，都会把控制权短暂交回宿主机；这些退出对 Guest 来说只是一段看不见的时间，对宿主机来说则是这个线程的运行与睡眠状态变化。

当 Guest 执行 HLT 进入空闲时，KVM 会让 vCPU 线程阻塞睡眠，宿主机调度器就可以把物理核让给别的任务，这正是虚机空闲时几乎不占宿主机 CPU 的原因；为了避免刚从空闲醒来就立刻发生一次 VM Exit 的延迟，KVM 还提供了 halt polling 机制，让线程在真正睡眠前短暂忙等一小段时间。

halt polling 的时长由 `halt_poll_ns` 一类的模块参数控制，`/sys/module/kvm/parameters/halt_poll_ns` 可以看到当前值，调大它能减少轻负载虚机的唤醒延迟，代价是虚机看起来空闲时宿主机仍然会消耗一部分 CPU，所以这个参数要结合业务负载与宿主机利用率一起看，不能只按「越大越快」去调。

理解了线程模型之后，我们就能把虚机的 CPU 调度拆成上下两层：Guest 内核里的调度器在一组 vCPU 上挑选要运行的任务，宿主机内核里的调度器在一组物理 CPU 上挑选要运行的 vCPU 线程，两层调度器各自以为自己面对的是普通 CPU 或普通线程，彼此并不知道对方的存在。

这种两层调度是虚拟化 CPU 性能问题的根源：Guest 里一个任务被安排到 vCPU 0 上运行，只代表 Guest 调度器选中了它，至于 vCPU 0 线程什么时候能拿到物理核、能连续跑多久，完全取决于宿主机调度器；所以你在 Guest 里看到的 CPU 使用率、负载和运行队列，都只是第一层视角。

**Guest 里的 vCPU 数量只是声明，真正执行它的是宿主机上若干个普通线程。**

从宿主机看一个 vCPU 线程的状态，最直接的材料是 `/proc/<tid>/sched`，其中 `se.sum_exec_runtime` 记录它累计真正占用 CPU 的时间，`nr_switches` 与 `nr_involuntary_switches` 记录上下文切换次数，`policy` 和 `prio` 则说明它被什么调度策略、以什么优先级参与竞争。

```bash
$ cat /proc/18440/sched | grep -E 'se\.(sum_exec_runtime|vruntime)|nr_switches|nr_involuntary_switches|policy|prio'
se.sum_exec_runtime                          :        982344.215672
se.vruntime                                 :      812344.120913
nr_switches                                 :         48211
nr_involuntary_switches                     :          3120
policy                                      :            0
prio                                        :          120
```

上面这些字段里，`sum_exec_runtime` 是宿主机付给这个 vCPU 线程的真实时间，`nr_involuntary_switches` 是被抢占或者被更高优先级任务挤下来的次数，`policy` 为 0 表示普通的分时调度策略，`prio` 为 120 对应 nice 0；如果同一个虚机在 Guest 里显示 CPU 很忙，而这里的时间增长很慢，那就说明问题已经在宿主机侧了。

接下来要区分一个常见混淆：Guest 的 CPU 使用率是 Guest 内核按自己的时钟和运行时间统计出来的，宿主机侧看的是 vCPU 线程的运行时间，两者在虚机没有竞争时大致一致，一旦发生排队、抢占或者限流，Guest 的视角就会出现时间流逝而计算量不增长的空洞，这个空洞在后面会以 steal time 的形式暴露出来。

线程状态也要一起看，`ps -T` 里的 `R` 表示正在运行或可运行，`S` 表示可中断睡眠，`D` 表示不可中断睡眠，`Z` 是僵尸；vCPU 线程大部分时间在 `S` 与 `R` 之间切换，若长期停留在 `D` 状态，就要怀疑宿主 I/O 阻塞或者内存回收，而不是 Guest 自身的计算问题。

还有一个比 steal 更隐蔽的开销是 VM Exit：Guest 每访问一次未映射的设备、每次触发中断注入、每次因为 MMIO 退出到 QEMU，都要经历一次 Guest 与宿主机之间的切换，退出频率高时，Guest 看到的 CPU 使用率可能很高，但真正执行有效指令的比例很低，这类问题要用 KVM tracepoint 或 `perf kvm stat` 看退出原因，而不是靠加 vCPU 解决。

你可以从 `/sys/kernel/debug/tracing/events/kvm/` 下的 tracepoint 或者 `perf kvm stat live` 观察 `kvm_exit` 的分布，如果 `KVM_EXIT_IO`、`KVM_EXIT_MMIO` 的计数在业务高峰异常上升，说明设备模型成了瓶颈，优化方向是 virtio、vhost 或者减少设备访问次数，而不是继续调整调度参数。

理解到这里就能得出一个很实用的推论：同一个「虚机 CPU 高」的现场，Guest 里可能是真实指令在跑，也可能是大量时间花在退出处理、空闲轮询或者等待队列上；先把运行时间、等待时间、退出次数与空闲时间拆开，再谈优化，比直接盯住一个使用率数字可靠得多。

在物理拓扑这一层，宿主机把每个可调度单元暴露成逻辑 CPU，超线程让一个物理核呈现为两个逻辑 CPU，两个兄弟线程共享执行单元、缓存和前端资源，但操作系统在调度时仍然把它们当成两个独立的槽位；你可以用 `lscpu -e` 看到逻辑 CPU、NUMA 节点、物理核与在线状态之间的对应关系。

```bash
$ lscpu -e=CPU,NODE,SOCKET,CORE,ONLINE | head -8
CPU NODE SOCKET CORE ONLINE
  0    0      0    0    yes
  1    0      0    1    yes
  2    0      0    2    yes
 24    0      0    0    yes
 25    0      0    1    yes
```

这段输出里，逻辑 CPU 0 与 24 落在同一个物理核上，1 与 25 落在另一个物理核上，具体编号取决于主板与内核枚举方式，所以做容量规划时一定要以 `lscpu -e` 和 `/sys/devices/system/cpu/cpu0/topology/thread_siblings_list` 的实际结果为准；把逻辑 CPU 数当物理核数，会让超分比例看起来只有实际的一半。

把这些关系画成一张图，你就能看清 Guest 视角与宿主机视角之间是怎么接上的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph G["Guest 视角"]
        T1["Guest 任务 A"]
        T2["Guest 任务 B"]
        V0["vCPU 0"]
        V1["vCPU 1"]
        T1 --> V0
        T2 --> V1
    end
    subgraph H["宿主机视角"]
        Q0["QEMU 线程 CPU 0/KVM"]
        Q1["QEMU 线程 CPU 1/KVM"]
        RQ["每 CPU 运行队列"]
        P0["物理核 0"]
        P1["物理核 1"]
        Q0 --> RQ
        Q1 --> RQ
        RQ --> P0
        RQ --> P1
    end
    V0 --> Q0
    V1 --> Q1

    classDef guest fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef host fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class T1,T2,V0,V1 guest
    class Q0,Q1,RQ,P0,P1 host
```

图 1 把 Guest 调度器、QEMU vCPU 线程和宿主机运行队列串在一条链上，如上图所示，Guest 选中的任务最终要经过 vCPU 线程这个中间层才能到达物理核，中间隔着宿主机调度器的排队与选择。

**vCPU 的算力不是配置出来的，而是宿主机调度器按时间片发出来的。**

这里还有版本与策略上的边界需要交代：Linux 6.6 之前宿主机默认使用 CFS，6.6 开始默认切换到 EEVDF，调度器选择任务的依据从虚拟运行时间演变为虚拟截止时间与时间片，具体的演进我在 [[Linux/进程与调度/08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF|调度器演进]] 那一篇里讲过；而 Guest 内核用哪套调度策略与宿主机无关，两层各自升级、各自调参，排障时不要把 Guest 里的调度现象直接套到宿主机上。

另一个边界是策略选择，把 vCPU 线程设成 `SCHED_FIFO` 一类实时策略确实能减少被普通任务抢占的概率，但如果配置不当会让 vCPU 线程长期霸占物理核，连宿主机的管理、监控与中断处理都被饿死，因此这类配置只适合有明确隔离规划与逃生手段的延迟敏感场景。

## 运行队列、调度延迟与 PSI：虚机想跑却排不上队时发生了什么

虚机「想跑却没跑上」这件事，在宿主机上有一个明确的位置，那就是每个 CPU 各自的运行队列；处于可运行状态的线程被唤醒后进入队列，被调度器选中后离开队列执行，队列里排着的线程数量反映的就是「有多少任务在等 CPU」。

在 CFS 与 EEVDF 这类分时调度器里，运行队列不只是一个链表，它还要维护每个任务的权重、虚拟运行时间、截止时间与时间片，调度器每次都从可运行任务里挑出最该运行的那个，并在多个 CPU 之间做负载均衡，把过载核上的任务迁移到相对空闲的核上。

对 vCPU 线程来说，排队有两种完全不同的来源：一种是 Guest 自己空闲，线程进入睡眠、主动让出 CPU，此时它不在运行队列里，不占用任何人的时间；另一种是 Guest 有可运行任务，vCPU 线程也处于可运行状态，却因为宿主机上有别的线程而排不上队，这才是真正会转化为虚机卡顿的等待。

排队延迟的形状并不温和：假设一个 CPU 上只有两个同等权重的可运行线程，它们大致各拿一半时间，但如果同时有八个同等权重的线程，每个线程单次能连续运行的时间片就会缩短，两次被调度之间的间隔也会拉长，线程数越接近处理能力的临界点，延迟的涨幅就越不成比例。

调度粒度在 CFS 里由 `sched_latency` 与 `sched_min_granularity_ns` 一类参数控制，在 EEVDF 里由 base slice 与虚拟截止时间决定；这些参数影响的是线程一次能连续跑多久、被唤醒后能不能抢占当前任务，所以调参前要确认宿主内核版本与调度器类型，不要拿旧版 CFS 的经验值直接套到 EEVDF 上。

因此我在看虚机 CPU 问题时，很少只看平均使用率，而是更关心延迟的长尾：一个虚机的平均 CPU 使用率可能只有 40%，但只要它的 vCPU 线程在运行队列里反复等待，业务线程在 Guest 里就会表现出 P99 延迟的抬升，而这种卡顿在平均值上几乎看不出来。

Linux 用 PSI（Pressure Stall Information，压力停顿信息）把「因为等资源而停滞」的时间占比直接暴露出来，CPU 维度的入口是 `/proc/pressure/cpu`，其中 `some` 表示至少有一个任务因为等 CPU 而停顿，`full` 表示所有可运行任务都被卡住，`avg10`、`avg60`、`avg300` 分别是不同时间窗口的占比。

```bash
$ cat /proc/pressure/cpu
some avg10=12.35 avg60=4.12 avg300=1.05 total=18344210
full avg10=0.42 avg60=0.11 avg300=0.02 total=312440

$ vmstat 1 3
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in    cs us sy id wa st
 9  0      0 812340  12000 4120000    0    0     0     0 1200  2400 78  5 12  0  5
```

上面第一段输出里，`some avg10=12.35` 说明过去十秒里平均有 12.35% 的时间存在任务等 CPU，第二段输出里 `vmstat` 的 `r` 列 9 表示当前有 9 个线程处于可运行状态或正在运行，`st` 列 5 则是 Guest 视角看到的 steal 占比；把这两个入口放在一起看，你才能确认宿主机确实在排队，而不是 Guest 自己在忙。

按核观察是运行队列分析的下一步，`mpstat -P ALL 1` 会把每个逻辑 CPU 的使用率、等待与 steal 分列出来，全机平均很容易掩盖某一个核上的拥塞，尤其是绑核场景下，拥塞往往集中在少数几个核上。

```bash
$ mpstat -P ALL 1 2 | tail -12
Linux 6.6.0 (node-1)   12/21/2026  _x86_64_   (24 CPU)
14:02:11 CPU   %usr  %sys  %iowait  %steal  %idle
14:02:12 all   62.10  6.20    0.30    8.40  22.90
14:02:12   0   98.00  1.00    0.00    1.00   0.00
14:02:12   1   99.00  0.50    0.00    0.50   0.00
14:02:12   2   31.00  4.00    1.00   58.00   6.00
14:02:12   3   22.00  3.00    0.00   70.00   5.00
```

这段输出里，CPU 0 和 1 几乎被占满，CPU 2 和 3 的 `%steal` 却高达 58% 与 70%，说明这两个逻辑 CPU 上有虚机想跑却被宿主机拿走了时间；如果只看 `all` 那一行，你会看到使用率 62% 和 steal 8.4%，很容易低估局部核上的冲突。

要判断某个 vCPU 线程究竟排了多久，除了 Guest 里的 steal，还可以在宿主机直接读线程级的调度统计：`/proc/<tid>/schedstat` 的三个数字依次是线程累计占用 CPU 的时间、累计在运行队列上等待的时间、以及被调度上核的次数，单位都是纳秒。

```bash
$ cat /proc/18440/schedstat
982344215672 3184209912 48211

$ runqlat 1 5
     usecs               : count     distribution
       0 -> 1            : 1024     |******************* |
       2 -> 3            : 512      |**********          |
       4 -> 7            : 2048     |**************************************** |
      16 -> 31           : 256      |*****               |
     128 -> 255          : 18       |                    |
```

上面 `schedstat` 的第二个数字说明这个 vCPU 线程累计在运行队列里等待了约 3.18 秒，而它真正占用 CPU 的时间约 982 秒，等待占比看起来不高，但如果这些等待集中在业务高峰的几秒内，就足以造成明显卡顿；`runqlat` 的直方图进一步告诉你等待时间分布在 0 到 255 微秒的哪些区间，长尾比均值更有诊断价值。

`/proc/schedstat` 会按 CPU 与调度域给出运行时间、等待时间与迁移次数，`perf sched latency` 则能按任务给出最大调度延迟；这些材料适合确认「等待确实发生在 CPU 上」，但它们的采样开销比 `schedstat` 高，不适合在高峰期长期常开。

关于负载与队列，有三个容易混在一起的观测陷阱：`/proc/loadavg` 与 `uptime` 的负载值把可运行任务和不可中断睡眠任务加在一起，不等于运行队列长度；队列是瞬时量，低频采样会错过尖峰；多核机器的平均队列长度会掩盖单核拥塞，所以要用 `vmstat`、`mpstat` 与线程级统计互相印证。

另一个必须分清的是 CPU 排队与 I/O 等待：运行队列里的线程是可运行但没被调度，瓶颈在 CPU；Guest 里 `%iowait` 升高或者任务进入 `D` 状态，往往是 I/O 阻塞而不是 CPU 不够，此时 vCPU 线程可能正在睡眠，宿主机运行队列并不拥挤，贸然加 vCPU 不会有任何帮助。

运行队列与内存回收也会互相影响：宿主机内存紧张时，`kswapd` 与直接回收会让 QEMU 线程在分配内存时停顿，这类停顿在 Guest 里不一定表现为 steal，却会拉长 VM Exit 的处理时间并传导成业务延迟；看到 CPU 队列正常而延迟抖动时，别忘了看一眼 `/proc/pressure/memory`。

在 NUMA 机器上，负载均衡把 vCPU 线程迁移到另一个节点，还会带来本地内存变远端内存的代价，这种迁移损耗往往不出现在运行队列长度里，而是体现在缓存命中率与内存延迟上；绑核的一个重要作用就是禁止这类迁移，代价是放弃了跨核均衡的弹性。

在容器与云平台里，还有一种延迟来源不在运行队列里，而在 cgroup 的 CPU 配额上：cgroup v2 用 `cpu.max` 限制一段时间内最多能消耗多少 CPU 时间，超过配额的线程会被节流，即使宿主机有空闲核也不能继续运行，配额的统计入口在 cgroup 的 `cpu.stat` 里。

```bash
$ cat /sys/fs/cgroup/system.slice/qemu.slice/vm01.scope/cpu.stat
nr_periods 1204
nr_throttled 87
throttled_usec 14230000
```

上面这段输出表示在 1204 个配额周期里有 87 个周期被节流，累计被节流 14.23 秒；如果业务的卡顿时刻与 `nr_throttled` 的增长对得上，那么根因是配额不足，而不是宿主机竞争，两者的处置方向完全不同。

配额与权重回答的是两个问题：`cpu.max` 限制的是一个 cgroup 在一段时间内最多能用多少 CPU 时间，`cpu.weight` 只在发生竞争时决定相对份额，空闲时并不能阻止别人使用 CPU；所以「配额给够了但仍然慢」的原因往往在运行队列竞争，而「宿主机很空但虚机跑不满」的原因往往在配额或者 Guest 自身的并行度。

需要说明的是，配额限流在 Guest 内部的投影并不总是与宿主竞争一模一样，Guest 可能看到时间变慢、steal 上升或者单纯的吞吐下降，具体取决于被节流时 vCPU 线程的状态与内核版本的统计方式；所以判断限流一定要回到宿主机的 `cpu.stat`，不要只凭 Guest 的 `%steal` 下结论。

**运行队列决定等待，调度粒度决定一次能跑多久，两者共同塑造长尾。**

**虚机变慢的起点往往是运行队列里的等待，而不是平均使用率。**

## Steal Time：Guest 视角的损失与它的统计口径

Steal Time 是 Guest 内核里最直接反映「CPU 被宿主拿走」的指标，它的定义是：Guest 有可运行的任务、vCPU 也处于可运行状态，但宿主机没有把物理 CPU 分配给它，这段被别的任务占用的时间就记作 steal。

KVM 通过半虚拟化的 steal time 接口把这份信息暴露给 Guest，Guest 内核向 KVM 注册一段包含 GPA 的 `struct kvm_steal_time`，KVM 在进入 Guest 前更新其中的 `steal` 字段，Guest 再通过 `MSR_KVM_STEAL_TIME`（`0x4b564d03`）对应的机制读取它并计入 per-CPU 的 `CPUTIME_STEAL`，最终体现在 `/proc/stat` 的 `steal` 字段和 `top` 的 `st` 列里。

```bash
$ grep '^cpu ' /proc/stat
cpu  482013 120 184420 6120345 812 0 9120 482310 0 0

$ grep '^cpu0 ' /proc/stat
cpu0 120004 30  48120 1510020 210 0 2310 120340 0 0
```

`/proc/stat` 的第一行是全机汇总，下面每个 `cpuN` 是一个 vCPU；在 Guest 的统计口径里，`steal` 是第 8 个数字，计算某个时间窗口的 steal 占比时，要拿 `steal` 的增量除以 user、nice、system、idle、iowait、irq、softirq、steal 这些字段的总增量，而不是除以 busy 时间，所以 steal 占比的分母包含了 Guest 的空闲时间。

```bash
$ mpstat -P ALL 1 2 | tail -10
14:10:02 CPU   %usr  %sys  %iowait  %steal  %idle
14:10:03 all   44.20  5.10    0.20   18.60  31.90
14:10:03   0   71.00  4.00    0.00   24.00   1.00
14:10:03   1   22.00  6.00    0.40   11.00  60.60
```

上面这段输出里，vCPU 0 的 steal 达到 24%，说明这个 vCPU 上的可运行任务明显在等宿主；vCPU 1 的 steal 为 11% 但使用率只有 22%，说明它虽然有空闲时间，仍然有一部分本可以运行的时间被拿走了；按 vCPU 看 steal 比只看全机平均更能定位是哪个 vCPU 受影响。

接下来划清 steal 的边界：当 Guest 空闲、vCPU 线程因为 HLT 而睡眠时，它不在宿主机运行队列里，是不会产生 steal 的；所以一个空转的虚机即使宿主机已经超分到很紧张，只要它没有可运行任务，steal 也可能一直是零。

反过来，一个虚机看到高 steal，也不一定代表宿主机上全是别的虚机，竞争可能来自同一台宿主机上的其他 QEMU 线程、宿主机的监控与备份任务、内核线程或者中断处理；要区分来源，必须把 Guest 的 steal 时间线与宿主机侧的 `mpstat`、`/proc/pressure/cpu`、线程级 `schedstat` 以及同机虚机负载对齐看。

还有两种「不是 steal」的情况容易误判：第一种是 Guest 自己把 vCPU 的可用时间用配额限死了，表现可能是时间变慢或吞吐下降，需要查宿主机 cgroup 的 `nr_throttled`；第二种是 Guest 任务在等 I/O 或等锁，vCPU 线程在睡眠或空转，`%steal` 不一定高，但业务延迟同样会变长。

宿主侧的 `schedstat` 与 Guest 侧的 steal 是两个不同视角的数字，Guest 的 steal 是 KVM 按自己的记账规则汇总后交给 Guest 的损失，宿主侧 `schedstat` 的第二个字段是线程在运行队列上累计的真实等待时间，两者不能简单画等号，也不能跨平台、跨 hypervisor 直接比较绝对值。

```bash
# 宿主机侧：找出 vCPU 线程的累计运行与等待时间
$ for t in $(ps -T -p 18432 -o tid=,comm= | awk '$2 ~ /^CPU/ {print $1}'); do
    printf "%s " "$t"; cat /proc/$t/schedstat
  done
18440 982344215672 3184209912 48211
18441 612039112034 4820012345 39120
18442 584210019283 9120045512 42801
```

上面这段循环把四个 vCPU 线程的 `schedstat` 并排打印出来，你可以看到 18442 号线程的等待时间明显高于其他线程，这与 Guest 里某个 vCPU 的 steal 偏高可以互相印证；不过 `schedstat` 是累计值，做现场分析时要在业务高峰前后各采一次，看增量而不是看总量。

要把 steal 落到故障判断上，我的经验是坚持两个对照：一是与自身历史对照，看同一台虚机在正常时段的 steal 基线与高峰期增量；二是与业务延迟分位数对照，看 steal 抬升是否和 P95、P99 的抬升同步，如果 steal 升高但业务没有任何变化，那它可能只是一个无害的统计噪声。

这里需要把 Guest 的时钟源也带进来：无论是 kvmclock 还是裸 TSC，Guest 读到的墙钟时间都会在 vCPU 被抢占时继续前进，所以一次函数调用看起来花了 50 微秒，可能只有 15 微秒在真正执行，另外 35 微秒在等待宿主；Guest 的调度统计只有结合 KVM 暴露的 steal time，才能把这段时间从任务运行时间里扣出来，排障时要确认监控看的是墙钟延迟还是 CPU 时间。

Guest 内核把 steal 计入 `cpustat[CPUTIME_STEAL]` 之后，`top`、`sar -u`、`mpstat` 都会有对应展示，但它们的刷新周期与口径不完全一样；`sar -u ALL` 能把 idle、iowait、steal 分开，做趋势图时最好固定一个工具与采样周期，避免同一台机器在不同报表里出现互相矛盾的 steal 曲线。

还有一个常见的误读是把 steal 当作宿主机整体负载：宿主机负载可以用 `uptime` 或 `vmstat` 看，但真正与 Guest steal 相关的是 vCPU 线程所在 CPU 的运行队列与调度延迟；宿主机整体 CPU 使用率 70% 并不必然导致 Guest 高 steal，而某一个核上持续排队才是更直接的信号。

**steal 为零只说明这一刻没有任务被耽误，不能证明峰值来临时还有余量。**

**Steal Time 衡量本可以跑却没被调度的时间，Guest 空闲不计入。**

把 vCPU 线程的状态转换与 steal 的关系画成图，能帮助你在现场快速判断一个延迟尖峰究竟是在排队还是在睡眠。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    G["Guest 有可运行任务<br/>vCPU 线程可运行"] --> RQ["宿主机运行队列"]
    RQ -->|"被调度上核"| RUN["KVM_RUN 进入 Guest"]
    RUN -->|"Guest 正常执行"| G
    RUN -->|"VM Exit：I/O、中断、HLT"| EXIT["KVM 与 QEMU 处理退出"]
    EXIT -->|"Guest 空闲，执行 HLT"| SLEEP["vCPU 线程睡眠<br/>不计入 steal"]
    SLEEP -->|"中断唤醒"| RQ
    RQ -.->|"等待时间累计"| STEAL["Guest 看到 steal 增长"]
    EXIT -->|"设备模拟耗时"| SLOW["Guest 看到设备延迟"]

    classDef guest fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef host fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef wait fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class G,RUN guest
    class RQ,EXIT,SLEEP,SLOW host
    class STEAL wait
```

图 2 把 vCPU 线程的几条路径分开了，如上图所示，只有在运行队列里等待的时间才会转化为 steal，HLT 睡眠和退出处理分别对应 Guest 空闲与设备延迟，据此可以判断一个卡顿应该往哪条路径上查。

这里再补一个版本与实现边界：`/proc/stat` 里的 steal 字段从 Linux 2.6.11 起进入统计口径，KVM 的半虚拟化 steal time 需要 Guest 内核识别并启用对应特性，老内核、未开启 paravirt 的 Guest 或者嵌套虚拟化场景下，Guest 看到的 steal 可能缺失或口径不同；跨实现比较 steal 数值没有意义，比较同一台虚机自身的时间序列与业务延迟才有意义。

## 超分：承诺、并发与配额限流

超分是云平台提高 CPU 利用率的常规手段，但它超的并不是物理资源本身，而是对物理资源的分配承诺：平台把一份物理 CPU 时间承诺给多个虚机，依据是这些虚机的 vCPU 不会在同一时刻全部跑满。

在 CPU 这个维度上，复用本来就是常态，宿主机调度器以毫秒级时间片把物理核分给不同线程，所以多个 vCPU 共享一个逻辑 CPU 在技术上完全可行；真正的问题不是能不能共享，而是当多个虚机同时把承诺兑现成满载运行时，物理算力能不能跟上，以及跟不上时谁承担延迟。

超分比例通常用「所有虚机的 vCPU 总数 ÷ 宿主机逻辑 CPU 数」表示，也有平台按物理核数计算，这两个口径不能混用；假设一台宿主机有 48 个逻辑 CPU，上面放若干台 8 vCPU 的虚机，1:1 不超分最多放 6 台，2:1 可以放 12 台，3:1 可以放 18 台。

| 超分比例 | 8 vCPU 虚机数量 | 承诺 vCPU 总量 | 适用特征 |
| :--- | :--- | :--- | :--- |
| 1:1 | 6 台 | 48 | 延迟敏感、长期高负载 |
| 2:1 | 12 台 | 96 | 一般业务、有明显波峰波谷 |
| 3:1 | 18 台 | 144 | 批处理、可容忍突发长尾 |
| 4:1 以上 | 24 台以上 | 192 | 只适合大量空闲或可中断负载 |

这张表最容易被误读的地方在于把比例当成安全边界：同样 2:1 的两台宿主机，如果一台上的虚机使用率都在 20% 以下，另一台上的虚机长期在 70% 以上，体验会完全不同，所以比例只是容量的一个摘要，真正决定风险的是使用率分布与峰值的同步程度。

超分的失败通常有两种形态：第一种是持续饥饿，宿主上的虚机长期把承诺的 vCPU 用满，调度器只能不断排队、每个 vCPU 都只能拿到一部分时间，表现为整体吞吐下降与延迟普遍抬升；第二种是突发冲突，平时各虚机都很闲，但备份、定时任务、登录风暴或者业务峰值在同一时刻到来，短时间内的长尾会骤然恶化。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    O["vCPU 总数超过逻辑 CPU 数"] --> A["多台虚机长期高负载"]
    O --> B["多台虚机峰值高度同步"]
    A --> A1["持续饥饿：每个 vCPU 长期只拿到部分时间"]
    B --> B1["突发冲突：平时正常，高峰时 steal 与长尾骤升"]
    A1 --> A2["降低超分、迁移或补充物理资源"]
    B1 --> B2["隔离、错峰、预留故障余量"]

    classDef cause fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef fail fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef fix fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class O,A,B cause
    class A1,B1 fail
    class A2,B2 fix
```

图 3 把超分的两类失败路径并排画了出来，如上图所示，持续饥饿要靠容量与比例治理，突发冲突要靠隔离与错峰治理，把两者混为一谈会导致「降了比例仍然偶发卡顿」的困惑。

那么超分比例应该怎么定？我的做法是先采集每台虚机在一段时间内的 CPU 使用分布，至少看 P50、P95、P99 以及持续满载的时长，再结合同一宿主上虚机的业务类型判断峰值是否会同步，最后用压测或影子流量验证目标比例下的长尾是否可接受。

容量规划还要把故障预留算进去：超分比例高意味着故障时被疏散到其他宿主的虚机更容易与新宿主上的负载撞车，所以同一个比例在日常场景成立，不代表在单机故障后的降级场景也成立；这一点与 [[Linux/性能工程/06 CPU 调度延迟与隔离——实时性、亲和性与 cgroup CPU|CPU 调度延迟与隔离]] 里讲的隔离思路是一致的。

定容量时我会把每台虚机的「忙碌 vCPU 数量」而不是「配置 vCPU 数量」当作输入：一台 8 vCPU 的虚机如果长期只有 1 个 vCPU 忙，它对宿主队列的贡献更接近 1 个线程，而一台 4 vCPU 但 4 个都忙的虚机反而会吃掉 4 个逻辑 CPU 的时间；只看 vCPU 总数去算超分比，会把这两种完全不同的负载混在一起。

故障预留也应该用同样的口径计算：如果每台宿主机在故障时需要接收若干台被疏散的虚机，就要把接收方的空闲逻辑 CPU 与这些虚机高峰期的忙碌 vCPU 数比较，而不是拿 vCPU 总数相减；这也是为什么一些平台在容量规划里会区分「分配量」与「实际使用量」两套水位。

配额与权重是平台在超分之上再加的一层约束，cgroup v2 的 `cpu.max` 由 quota 与 period 两个值组成，例如 `20000 100000` 表示每 100 毫秒周期内最多使用 20 毫秒 CPU 时间，也就是最多约 0.2 个 CPU；libvirt 通过 `vcpu_quota`、`vcpu_period` 等参数把这层限制下发到 QEMU。

```bash
$ virsh schedinfo vm01
Scheduler      : posix
cpu_shares     : 1024
vcpu_period    : 100000
vcpu_quota     : -1
emulator_period: 100000
emulator_quota : -1
```

上面输出里 `vcpu_quota` 为 `-1` 表示不限制 vCPU 总时间，`vcpu_period` 为 100000 微秒是配额的计算周期，`cpu_shares` 为 1024 是默认权重；你要注意 libvirt 的 `vcpu_quota` 是整个虚机所有 vCPU 的总配额，不是每个 vCPU 单独一份，设置时很容易按单核误算。

也可以直接把约束写进 domain XML 的 `<cputune>` 段，`quota` 与 `period` 的单位同样是微秒，`shares` 是相对权重，权重不会在空闲时限制你，但会在同一父 cgroup 下发生竞争时按比例分配 CPU 时间。

```xml
<domain type='kvm'>
  <vcpu placement='static'>8</vcpu>
  <cputune>
    <shares>2048</shares>
    <period>100000</period>
    <quota>400000</quota>
    <vcpupin vcpu='0' cpuset='0'/>
    <emulatorpin cpuset='8-11'/>
  </cputune>
</domain>
```

这段配置把虚机 8 个 vCPU 的总配额限制在每 100 毫秒 400 毫秒 CPU 时间，也就是最多 4 个 CPU 当量，同时把 vCPU 0 绑到物理核 0、把仿真线程绑到 8 到 11 号核；配额与绑核解决的是不同问题，前者管总量上限，后者管运行位置。

**配额限制上限，权重分配竞争份额，绑核固定位置，三者回答不同问题。**

配额有一个很隐蔽的后果：Guest 仍然看到 8 个 vCPU，它并不知道宿主把总时间卡在了 4 个 CPU 当量上，所以 Guest 调度器可能把 8 个忙碌线程铺满全部 vCPU，结果每个 vCPU 都被节流，业务会表现为所有线程一起变慢；如果业务只跑 4 个线程，影响就小得多，因此配额要结合 Guest 内实际并发度设置。

还要记住配额与竞争的区别：宿主机很空但虚机配额不足时，`nr_throttled` 会增长而 `%steal` 未必高；宿主机很忙但虚机没有配额限制时，`nr_throttled` 不增长而 steal 与 run_delay 会升高；两种情况的修复手段分别是调配额、调权重或迁移，排查时先看 cgroup 统计再决定方向。

最后说一个反直觉的现象：给虚机增加 vCPU 有时会让业务更慢，原因通常有三个，一是新增 vCPU 就是新增宿主机线程，宿主本来就超分时会加剧运行队列竞争，二是 Guest 内应用的锁竞争、内存带宽竞争会随核数增加而恶化，三是如果虚机总配额没有同步调整，更多 vCPU 只是在同一份配额里互相分流。

超分与绑核方向相反，但可以在同一平台上共存：常见做法是按资源池划分，一部分宿主专门承载高密度超分业务，另一部分宿主承载低超分、绑核的延迟敏感业务；如果一定要在同一台宿主上混合，就把绑核范围限制在明确的一组核上，剩余核用于超分，避免两者在同一份核上互相争抢。

配额参数还有几个操作边界：`virsh schedinfo` 写的是运行中实例还是持久化配置取决于 `--live` 与 `--config`，只改一边重启后会丢失；配额过小会让 Guest 内部出现大量节流与重调度，配额过大则失去保护意义；调整配额前先用 `cpu.stat` 与业务延迟确认瓶颈在限流，而不是在运行队列。

**超分卖出去的是上限，赌的是这些上限不会在同一时刻同时兑现。**

所以「该不该加 vCPU」的答案不能只看 Guest 里 CPU 使用率是否高，还要确认宿主机是否还有余量、业务是否能从更多并行度中受益、以及配额和绑核是否需要一起调整；如果瓶颈其实在运行队列或宿主机总量，加 vCPU 只会把更多线程塞进同一个队列。

在 cgroup 版本这个边界上，cgroup v1 使用 `cpu.cfs_quota_us` 与 `cpu.cfs_period_us`，cgroup v2 统一为 `cpu.max`，libvirt 的 `schedinfo` 字段在不同版本里略有差异；现场看到参数名对不上时，先确认宿主用的是哪一代 cgroup，再决定去哪个文件读统计，不要拿 v1 的路径去套 v2 的目录。

## 绑核、隔离与 NUMA 亲和：用确定性换灵活度

绑核（CPU pinning）是把 vCPU 线程固定到指定物理核上的做法，它要解决两个问题：避免 vCPU 在核间来回迁移导致缓存失效，以及避免与其他负载随机争抢；对延迟敏感的业务来说，绑核买到的是可预测性，而不是让 CPU 本身变快。

在内核层面，绑核最终落到线程的 CPU 亲和性掩码上，`sched_setaffinity()` 设置掩码，`taskset` 是它的命令行工具，libvirt 则通过 `<vcpupin>`、`<emulatorpin>`、`<iothreadpin>` 等 domain XML 字段把亲和性下发给 QEMU。

```xml
<domain type='kvm'>
  <vcpu placement='static'>8</vcpu>
  <cputune>
    <vcpupin vcpu='0' cpuset='0'/>
    <vcpupin vcpu='1' cpuset='1'/>
    <vcpupin vcpu='2' cpuset='2'/>
    <vcpupin vcpu='3' cpuset='3'/>
    <vcpupin vcpu='4' cpuset='4'/>
    <vcpupin vcpu='5' cpuset='5'/>
    <vcpupin vcpu='6' cpuset='6'/>
    <vcpupin vcpu='7' cpuset='7'/>
    <emulatorpin cpuset='8-11'/>
  </cputune>
</domain>
```

这段 XML 把 8 个 vCPU 分散到 0 到 7 号物理核，把 QEMU 的仿真线程限制在 8 到 11 号核上，这样设备 I/O 的退出处理就不会与 vCPU 抢同一批核；`placement='static'` 表示 vCPU 只允许在这组核上运行，不能漂移到其他位置。

配置写入之后必须验证实际生效情况，`virsh vcpuinfo` 会列出每个 vCPU 当前所在的 CPU、状态、亲和性与累计时间，`virsh emulatorpin` 则用来查看和设置仿真线程的亲和性。

```bash
$ virsh vcpuinfo vm01
VCPU:           0
CPU:            0
State:          running
CPU time:       128.44s
CPU Affinity:   yyyyyyyyyyyyyyyyyyyyyyyy

VCPU:           1
CPU:            1
State:          running
CPU time:       121.02s
CPU Affinity:   yyyyyyyyyyyyyyyyyyyyyyyy
```

上面输出里的 `CPU Affinity` 是一串掩码，每个 `y` 代表该 vCPU 被允许跑在对应的逻辑 CPU 上；如果掩码仍然覆盖全部核，说明绑核没有生效或者只写到了未启动的配置里，验证绑核要看实际运行时的亲和性，不能只看 XML 文件。

验证亲和性除了 `virsh vcpuinfo`，还可以直接读 `/proc/<tid>/status` 里的 `Cpus_allowed_list`，或者用 `taskset -pc <tid>` 查看掩码；对 QEMU 的 vCPU 线程，`Cpus_allowed_list` 应该与 XML 中的 `cpuset` 一致，如果有偏差，优先检查 libvirt 版本、cgroup cpuset 限制以及是否有其他管理组件二次修改了亲和性。

绑核时最常被忽略的是超线程拓扑：如果两个 vCPU 被分别绑到同一个物理核的两个兄弟线程上，它们会共享执行单元与缓存，虽然看起来各自独占了一个逻辑 CPU，实际性能却可能不如把它们放到两个不同的物理核上；所以绑核前应该用 `lscpu -e` 与 `thread_siblings_list` 确认兄弟关系，尽量让一个 vCPU 对应一个物理核。

```bash
$ lscpu -e=CPU,NODE,SOCKET,CORE,ONLINE | sed -n '1,10p'
CPU NODE SOCKET CORE ONLINE
  0    0      0    0    yes
  1    0      0    1    yes
  2    0      0    2    yes
  3    0      0    3    yes
 24    0      0    0    yes
 25    0      0    1    yes
 26    0      0    2    yes
 27    0      0    3    yes
```

在这份拓扑里，0 与 24 是兄弟线程，1 与 25 是兄弟线程，如果你的 XML 把两个 vCPU 绑到 0 和 24，它们实际上是在同一个物理核上竞争；把 vCPU 绑到 0 到 7、把仿真线程绑到 8 到 11，前提是 8 到 11 不是 0 到 7 的兄弟线程。

除了 vCPU 与仿真线程，vhost-net、vhost-scsi 这类内核线程以及设备中断也会消耗 CPU：vhost 线程通常在 vCPU 提交 I/O 或网络包时被唤醒，如果它与 vCPU 挤在同一个核上，就会把设备处理延迟传导给 Guest；中断的亲和性可以用 `/proc/interrupts` 与 `/proc/irq/<irq>/smp_affinity_list` 查看与规划，必要时把它们也纳入绑核范围。

中断亲和性也是绑核的一部分：`/proc/interrupts` 可以看到每个中断在各 CPU 上的计数，`/proc/irq/<irq>/smp_affinity_list` 可以查看与设置允许的 CPU；如果网卡或存储中断集中在与 vCPU 相同的核上，高吞吐场景下中断处理会挤占 vCPU，通常的做法是把中断分配到与业务虚机不同的核，或者把中断处理与 vCPU 放在同一 NUMA 节点但不同核。

绑核解决的是 CPU 位置与竞争，NUMA 亲和解决的是内存位置与访问距离：在多路服务器上，每个 CPU 插槽连接本地内存，访问本地节点的内存延迟低、带宽高，访问远端节点的内存要跨互连，延迟和带宽都可能变差；所以绑核必须与内存绑定一起考虑。

libvirt 用 `<numatune>` 描述虚机内存的 NUMA 策略，`mode` 可以是 `strict`、`preferred` 或 `interleave`，`nodeset` 指定允许使用的节点；对延迟敏感的业务通常选 `strict` 并把 vCPU、内存与设备中断都放到同一个节点，而不是只绑 CPU 不绑内存。

```xml
<domain type='kvm'>
  <vcpu placement='static'>8</vcpu>
  <numatune>
    <memory mode='strict' nodeset='0'/>
  </numatune>
  <cpu mode='host-passthrough'>
    <topology sockets='1' dies='1' cores='8' threads='1'/>
  </cpu>
</domain>
```

这段配置把虚机内存严格限制在节点 0，配合前面的 `vcpupin` 把 vCPU 也放到节点 0 的核上，Guest 的访问就尽量落在本地内存；`strict` 模式下如果节点 0 没有足够内存，虚机会启动失败而不会悄悄回退到节点 1，这正是确定性配置应有的行为。

验证 NUMA 落位要看宿主机上的实际分布，`numastat -p <qemu-pid>` 会按节点列出 QEMU 进程私有、共享、脏页等内存量，`numactl --hardware` 则给出节点的 CPU 与内存拓扑；配置了 `nodeset='0'` 不代表所有页都真的落在节点 0，内存热插拔、后续分配或者大页预留都可能改变分布。

```bash
$ numactl --hardware
available: 2 nodes (0-1)
node 0 cpus: 0-23
node 0 size: 128000 MB
node 0 free: 46000 MB
node 1 cpus: 24-47
node 1 size: 128000 MB
node 1 free: 88000 MB

$ numastat -p 18432 | head -8
Per-node process memory usage (in MBs) for PID 18432 (qemu-system-x86)
                           Node 0          Node 1           Total
                 --------------- --------------- ---------------
Huge                     0.00            0.00            0.00
Private              16320.00            0.00        16320.00
```

上面 `numastat -p` 的输出说明这个 QEMU 进程的 16320 MB 私有内存全部落在节点 0，与配置一致；如果 Private 一列在节点 1 上出现明显数值，就说明有页面跑到了远端节点，需要检查内存策略、预分配时机以及是否有热插拔的新内存。

`virsh numatune` 可以直接查看虚机的 NUMA 模式与节点集合，修改时同样要注意 `--live` 与 `--config`；修改 NUMA 绑定通常需要重启虚机或者热迁移，因为已经分配的页不会凭空搬迁，只有重启后的新分配才会按新策略落位。

NUMA 策略里的 `interleave` 适合带宽型负载，它把内存分配交错到多个节点以利用聚合带宽，代价是部分访问会跨节点；`preferred` 优先使用指定节点，不足时允许回退；延迟敏感业务用 `strict`，带宽敏感业务可以评估 `interleave`，但无论选哪种模式，都要用 `numastat -p` 看实际分布，而不是只看 XML。

对于规格较大的虚机，还要让 Guest 知道自己内部的 NUMA 拓扑，libvirt 通过 `<cpu><numa>` 定义 vNUMA 的 cell、vCPU 范围与内存大小，Guest 调度器才会把任务与本地内存对应起来；不配置 vNUMA 时 Guest 往往只看到一个节点，它的调度决策与宿主上的真实落位脱节，跨节点访问就会增多。

```xml
<cpu mode='host-passthrough'>
  <numa>
    <cell id='0' cpus='0-3' memory='32768' unit='MiB'/>
    <cell id='1' cpus='4-7' memory='32768' unit='MiB'/>
  </numa>
</cpu>
```

这段配置让 Guest 看到两个 NUMA 节点，每个节点有 4 个 vCPU 与 32 GiB 内存；它必须与宿主侧的 `numatune`、`vcpupin` 保持一致，否则 Guest 以为自己在本地分配，宿主上却可能落在另一个节点。

再往上一层是 CPU 隔离，常见手段包括内核启动参数 `isolcpus`、`nohz_full`、`rcu_nocbs`，它们把指定的一批核从通用调度、时钟中断与 RCU 回调中摘出来，专门留给实时任务或者绑核虚机；`cpuset` cgroup 也可以在运行时把任务限制在一组核上，tuned 的 `cpu-partitioning` 一类 profile 则把这些配置打包成一套。

```bash
# 查看当前内核启动参数里的隔离配置
$ cat /proc/cmdline
BOOT_IMAGE=/vmlinuz-6.6.0 root=/dev/sda2 ro isolcpus=8-23 nohz_full=8-23 rcu_nocbs=8-23

# 查看某个 cpuset 允许使用的核
$ cat /sys/fs/cgroup/cpuset.cpus.effective
0-7,24-31
```

这两条命令分别告诉你内核把哪些核从通用调度里隔离了出来，以及当前 cgroup 允许使用的核范围；隔离不是免费的，被隔离的核如果没有虚机绑定就会闲置，宿主机可用的调度资源也会减少，所以它只适合有明确延迟目标并且能接受利用率下降的场景。

另外，CPU 隔离与 NUMA 绑定都会影响虚机的可调度性：隔离核上的空闲 CPU 不会被普通任务使用，`strict` 模式下节点内存不足会直接导致启动失败或迁移失败；平台在做资源调度时要把这些「名义空闲、实际不可用」的核与内存扣掉，否则会出现调度器认为宿主还有空间、虚机却起不来的情况。

把常见的隔离与约束手段放在一起对照，会更容易看清各自的适用边界。

| 手段 | 约束的是什么 | 主要代价 | 典型场景 |
| :--- | :--- | :--- | :--- |
| cgroup 配额 `cpu.max` | 总 CPU 时间上限 | 突发能力受限，Guest 看到的时间变少 | 防止单虚机吃满宿主机 |
| cgroup 权重 `cpu.weight` | 竞争时的相对份额 | 空闲时不生效 | 同级混合部署 |
| vCPU 绑核 `vcpupin` | 运行位置 | 灵活性下降、核可能闲置 | 延迟敏感业务 |
| CPU 隔离 `isolcpus` 与 cpuset | 从通用调度中摘出 | 利用率明显下降、配置复杂 | 实时与核心虚机 |
| 实时策略 `SCHED_FIFO` | 抢占优先级 | 可能饿死宿主机任务 | 有严格隔离规划的极端场景 |

这张表里的手段可以组合，但组合顺序应该是先按业务等级分池、再在池内用权重和配额、最后对核心业务做绑核与隔离；先绑核再谈配额，往往会把可调度的空间压得太小，后续很难做容量调整。

**绑核买到的不是更快的核，而是更可预测的等待时间。**

**只绑 vCPU 不绑内存与中断，跨 NUMA 访问会把绑核收益吃掉一部分。**

把绑核、仿真线程与 NUMA 落位画在一张拓扑图上，你会更容易发现配置里的漏洞。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph N0["NUMA 节点 0"]
        C0["物理核 0-7<br/>vCPU 0-7"]
        E0["物理核 8-11<br/>emulator 与 iothread"]
        M0["节点 0 本地内存"]
    end
    subgraph N1["NUMA 节点 1"]
        C1["物理核 24-31<br/>其他虚机"]
        M1["节点 1 本地内存"]
    end
    C0 -->|"本地访问"| M0
    E0 -->|"本地访问"| M0
    C0 -.->|"跨节点访问，延迟更高"| M1
    C1 -->|"本地访问"| M1

    classDef local fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef remote fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class C0,E0,M0,C1,M1 local
```

图 4 把虚机的 vCPU、仿真线程与内存都放到节点 0，如上图所示，只有当 CPU、内存和设备处理线程落在同一个节点时，绑核与 NUMA 亲和才算完整；虚线那条跨节点路径就是只绑 CPU 不绑内存时常见的性能漏点。

绑核还有一个隐性成本是迁移：开启了严格绑核与 NUMA 限制的虚机，热迁移时目标宿主机必须有相同拓扑的空闲核与节点内存，否则迁移会失败或者迁移后绑定失效；对需要频繁迁移或弹性调度的大规模平台来说，绑核范围要留出可迁移的余量，不能把每台机器都绑死到没有任何腾挪空间。

## 资源竞争与现场定位：把四个信号放回同一条时间线

资源竞争的来源不止同宿主机上的其他虚机，宿主机自身的监控采集、备份、日志压缩、内核 worker，虚机内部的仿真线程与 vCPU 争抢，以及中断与软中断集中在少数核上，都会让一个看似「CPU 不高」的虚机变慢。

虚机内部的竞争最容易被忽略：vCPU 线程与 `emulatorpin` 上的 QEMU 主循环、`iothread`、`vhost` 线程共享同一批核时，设备 I/O 的退出处理会挤占 vCPU 的运行时间，表现为 Guest 里 CPU 使用率不高但网络或磁盘延迟抖动明显；这种问题在 Guest 内部看不到，必须回到宿主侧按线程看。

还有一些「看起来像 CPU」的问题其实来自别的资源：内存带宽被同宿主上的大内存业务占满、LLC 被邻居反复冲刷、存储延迟升高导致 Guest 的 vCPU 进入等待、网络软中断打满某个核，这些都会让业务延迟变差，但 steal 与运行队列未必给出同样明显的信号。

所以在现场我通常按「Guest 侧定性、宿主侧定量、源头侧定位、动作后回读」的顺序走，而不是一上来就加 vCPU 或者改调度参数；下面这段命令组合可以先在 Guest 内部把 CPU 与 I/O 两条线索分开。

```bash
# Guest 内部：看可运行队列、阻塞任务、steal 与 I/O 等待
$ vmstat 1 3
$ cat /proc/pressure/cpu
$ mpstat -P ALL 1 2

# 同步在业务侧记录 P95、P99 延迟与吞吐
```

这段命令的作用是同时拿到 Guest 的运行队列 `r`、阻塞任务 `b`、CPU 使用与 `%steal`，如果 `r` 不高、`b` 很高且 `%iowait` 明显，那么瓶颈更可能在 I/O 而不是 CPU；如果 `%steal` 与业务延迟同步抬升，就转到宿主机侧继续查。

宿主机侧的关键材料是 CPU 压力、运行队列、每个 vCPU 线程的 `schedstat` 以及 cgroup 的节流统计，再配合 `mpstat -P ALL` 看是否集中在少数核上，`runqlat` 或 `perf sched latency` 看调度等待的分布。

```bash
# 宿主机侧：压力、队列、线程等待与节流
$ cat /proc/pressure/cpu
$ vmstat 1 3
$ mpstat -P ALL 1 2
$ for t in $(ps -T -p 18432 -o tid=,comm= | awk '$2 ~ /^CPU/ {print $1}'); do
    printf "%s " "$t"; awk '{print $2}' /proc/$t/schedstat
  done
$ cat /sys/fs/cgroup/system.slice/qemu.slice/vm01.scope/cpu.stat
```

这段命令里的 `awk '{print $2}'` 只取每个 vCPU 线程在运行队列上的累计等待时间，比较前后两次采样就能看出高峰期间哪个 vCPU 等待增长最快；同时看 cgroup 的 `nr_throttled`，可以排除配额限流，避免把限流误判为宿主竞争。

宿主机侧的线程视图可以用 `pidstat -t -p <qemu-pid> 1` 观察每个线程的 `%CPU`、上下文切换与状态，也可以配合 `perf sched latency` 查看等待延迟；这些工具能回答「哪个线程在等」，但要回答「谁占着 CPU」，还要看 `ps -eLo` 或 `top -H` 按宿主全局排序，确认竞争者是邻居虚机、备份进程还是内核线程。

`runqlat` 是把等待时间画成直方图的工具，`perf sched latency` 则能按任务给出调度延迟的最大值与平均值，两者都比单个瞬时值更适合捕捉超分场景下的长尾；不过这些工具会带来额外开销，生产高峰采样要控制时长与频率，并优先在测试环境复现。

举一个具体的现场例子：某台 8 vCPU 虚机在每天 10 点备份窗口出现响应变慢，Guest 内 CPU 使用率约 55%，`%steal` 从平时的 1% 升到 14%，`vmstat` 的 `r` 在 6 到 9 之间波动；切换到宿主机看，同一时段 `/proc/pressure/cpu` 的 `some avg10` 升到 32%，该虚机几个 vCPU 线程的 `schedstat` 等待时间同步增长，而同宿主上另一台批处理虚机的 CPU 使用率在 10 点前冲高。

这条证据链指向的是典型的突发冲突：备份窗口让邻居虚机同时忙起来，宿主运行队列变长，目标虚机的 vCPU 线程排队时间上升，Guest 侧就表现为 steal 抬升与 P99 变差；处置办法不是给目标虚机加 vCPU，而是把备份任务错峰、限制批处理虚机的配额，或者把延迟敏感虚机迁移到独立资源池。

反过来看一个容易误判的例子：另一台虚机同样反馈延迟升高，但 Guest 内 CPU 使用率只有 30%，`%steal` 接近 0，`%iowait` 达到 40%，`vmstat` 的 `b` 列持续大于 0；这时问题在存储 I/O 或者宿主内存压力导致的换出，继续在 CPU 调度上加码没有意义，应该去查 `iostat`、宿主 `iostat -x`、存储延迟与 `/proc/pressure/io`。

第三个例子是「加核反而更慢」：一台 16 vCPU 虚机升级到 32 vCPU 后吞吐反而下降，Guest 内 CPU 使用率升高但每核效率下降，锁竞争与上下文切换明显；同时宿主机已经处于 3:1 超分，新增 16 个 vCPU 线程让运行队列进一步变长，最终表现为加核后所有 vCPU 都更慢；这个案例里，正确动作是先确认宿主余量与 Guest 并行度，再决定是否扩容或调整配额。

把观测做成长期指标比事后抓现场更有效：至少保留宿主机按核的 CPU 使用率、PSI、运行队列、每台虚机的 steal、`schedstat` 等待增量、cgroup 节流计数以及业务 P95、P99 延迟，并保证它们的时间戳来自同一套时钟；只有同一条时间线上的相关性，才能在事后区分「虚机自己变忙」与「宿主邻居变忙」。

现场定位时还要注意因果顺序：先确认业务延迟确实与 CPU 相关，再确认竞争发生在宿主机而不是 Guest 内部，最后才判断是超分冲突、配额限流还是绑核失效；如果顺序反了，很容易把一次存储抖动当成 CPU 超分，把一次 Guest 锁竞争当成宿主邻居干扰，最后在错误的方向上反复调参。

把上面的判断顺序收成一张决策图，你在现场就不容易在错误的方向上越查越深。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    P["Guest 业务延迟升高"] --> Q{"Guest 内 CPU 是否可运行并等待？"}
    Q -->|"使用率低、steal 低、iowait 高"| IO["查存储与内存压力<br/>iostat、PSI io"]
    Q -->|"使用率高、steal 低"| G["Guest 自身热点<br/>锁竞争、GC、VM Exit"]
    Q -->|"steal 高或运行队列长"| H["转到宿主机侧"]
    H --> R{"宿主 PSI 与运行队列是否高？"}
    R -->|"否"| C["查 cgroup 配额限流<br/>cpu.stat 与 nr_throttled"]
    R -->|"是"| S["定位竞争源<br/>邻居虚机、宿主任务、中断"]
    S --> A["配额与权重、绑核隔离、迁移、降超分"]

    classDef start fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef diag fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef action fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class P,Q,R start
    class IO,G,C,S diag
    class A action
```

图 5 把 Guest 侧到宿主机侧的判断路径串了起来，如上图所示，先用 Guest 的 steal、运行队列与 I/O 等待排除非 CPU 因素，再到宿主机侧区分竞争与限流，最后才落到具体的隔离或调度动作，这个顺序可以避免一开始就盲目加核。

**隔离手段解决被谁抢的问题，不解决物理算力总量不足。**

动作执行之后一定要回读证据：绑核要看 `virsh vcpuinfo` 与线程实际 `PSR`、亲和性掩码，配额要看 `cpu.stat` 的节流是否下降，迁移要看新宿主的 `numastat` 与 `mpstat` 是否均衡，最终还要回到业务延迟的 P95、P99 与吞吐，确认改善不是把问题挪到了别处。

**加核之前先确认宿主机还有余量、Guest 真能并行。**

在版本与实现边界上，宿主内核从 CFS 切换到 EEVDF 会改变调度粒度和长尾表现，cgroup v1 与 v2 的接口不同，`isolcpus` 与 cpuset 的隔离效果也取决于内核配置与中断路由；观测工具方面，`mpstat`、`schedstat`、PSI、`runqlat` 各有自己的统计口径，没有任何单一指标能同时回答「谁抢了 CPU」与「为什么业务变慢」，必须回到同一条时间线上做相关。

到这里，vCPU 的调度、超分、绑核与竞争就串成了一条完整的链路：Guest 的任务被 Guest 调度器放到 vCPU 上，vCPU 线程进入宿主机运行队列，受配额、权重、亲和性与 NUMA 落位的共同约束，最后在业务延迟上表现为平均变化或长尾抖动；理解了这一层，你在看虚机 CPU 问题时就会先问「时间去哪了」，而不是先问「核够不够」。

## 总结

在今天这篇文章中，我为你详细讲解了 KVM 虚机里 vCPU 的调度机制、Steal Time 的统计口径、CPU 超分的承诺结构，以及绑核、隔离与 NUMA 亲和之间的取舍关系。

回顾整条主线，我们先从 `ps -T` 看到的 `CPU 0/KVM` 线程出发，走了一遍 `KVM_RUN` 的进出循环，确认了 Guest 调度器与宿主机调度器是上下两层互不知情的调度；接着我们拆开每个 CPU 的运行队列、PSI 与调度延迟，解释了为什么平均使用率正常时业务仍可能卡顿，以及如何用 `schedstat`、`runqlat` 和 `mpstat` 按核、按线程定位等待；然后我们把 Steal Time 的定义、KVM 的 `MSR_KVM_STEAL_TIME` 接口和 `/proc/stat` 的计算口径对齐，划清了 steal、Guest 空闲与宿主限流之间的边界；最后我们讨论了超分的容量与两类失败、cgroup 配额与权重的作用、绑核与 NUMA 落位的代价，以及一条从 Guest 到宿主机再到竞争源的现场定位顺序。

**vCPU 性能问题的本质，是两层调度器的时间账本没有对齐。** Guest 只管把任务放上 vCPU，宿主只管把线程放上物理核，中间那段排队、抢占与限流的时间，最终都会落在业务延迟的长尾上；超分、配额、绑核与隔离从来不是互相替代的开关，而是分别回答「允许多少」「竞争时怎么分」「固定在哪里」这几个不同的问题，只有把观测落到同一条时间线上，你才能在利用率与确定性之间做出有依据的取舍。

在下一篇文章中，我们会把视角从 CPU 转到虚机的另一项核心资源，沿着 [[Linux/KVM虚拟化与沙箱/03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力|虚拟机内存]] 这条线，看看 GPA 到 HPA 的二级页表、大页、气球、free page reporting 与宿主机内存压力如何共同决定虚机的内存性能与稳定性。

## 参考资料

1. Linux Kernel Documentation, *CFS Scheduler*: https://docs.kernel.org/scheduler/sched-design-CFS.html
2. Linux Kernel Documentation, *Scheduler Statistics*: https://docs.kernel.org/scheduler/sched-stats.html
3. Linux Kernel Documentation, *PSI - Pressure Stall Information*: https://docs.kernel.org/accounting/psi.html
4. Linux Kernel Documentation, *Control Group v2*: https://docs.kernel.org/admin-guide/cgroup-v2.html
5. Linux Kernel Documentation, *Kernel Parameters*（`isolcpus`、`nohz_full`、`rcu_nocbs`）: https://docs.kernel.org/admin-guide/kernel-parameters.html
6. libvirt, *Domain XML format*（`vcpupin`、`emulatorpin`、`numatune`、`schedinfo`）: https://libvirt.org/formatdomain.html
7. Linux Kernel Documentation, *KVM API*: https://docs.kernel.org/virt/kvm/api.html
8. QEMU Documentation, *System Emulation*: https://www.qemu.org/docs/master/system/index.html
