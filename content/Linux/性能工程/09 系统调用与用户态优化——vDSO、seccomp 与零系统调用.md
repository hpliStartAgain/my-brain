---
title: "09 系统调用与用户态优化——vDSO、seccomp 与零系统调用"
date: 2026-12-21
tags: [Linux, 性能优化, 内核, 安全]
keywords: [系统调用开销, KPTI, vDSO, VVAR, seqlock, rseq, seccomp-BPF, SECCOMP_RET, user notification, ptrace, io_uring, SQPOLL, 批处理, 上下文切换, DPDK, SPDK, AF_XDP, 用户态协议栈]
aliases: [系统调用与用户态优化, 系统调用开销, vDSO 原理, seccomp 性能, 零系统调用, 用户态协议栈]
---

# 09 系统调用与用户态优化——vDSO、seccomp 与零系统调用

**摘要：**

在上一篇文章里，我们沿着网络调优与压测这条线，反复看到 RPC 的每一跳都要穿过用户态与内核态的边界；今天我们就停下来，单独把这层边界的成本算清楚。本文先区分系统调用、特权级切换与上下文切换这三个常被混用的概念，拆解 x86-64 上一次系统调用从指令进入内核再返回的硬件路径，以及 KPTI 与 Spectre 缓解措施带来的真实差异；接着剖析 vDSO 与 VVAR 如何用只读共享页和顺序锁把时间查询留在用户态，再解释 seccomp-BPF 的过滤路径、返回动作的优先级、libseccomp 的组织方式以及它在容器里的安全与性能取舍；随后讨论 writev、timerfd、rseq 与 io_uring 如何把进入内核的次数摊薄，最后落到 DPDK、SPDK 与 XDP/AF_XDP 这类内核旁路方案的适用面，并给出测量方法、优先级与反例。读完之后，你应当能判断一个场景究竟该优化调用次数、减少拷贝，还是根本不该动这一层。

## 一次系统调用到底花了多少时间

在上一篇文章中，我为你详细讲解了 [[Linux/性能工程/08 网络性能调优与基准测试——sysctl、iperf3 与协议栈观测|网络性能调优与基准测试]] 的参数、压测与观测，而一次 RPC 在协议栈里跑得再快，也绕不开用户态与内核态之间那道边界；今天我们就沿着这道边界，看看每次系统调用的固定成本由什么构成，以及哪些手段能把它降下来。

先澄清一个常见的混淆，系统调用是特权级切换，不是上下文切换；前者是同一个任务从用户态陷入内核态再返回，后者是调度器换了一个任务上 CPU，两者代价不同，优化手段也不同。

很多文章把「系统调用慢」直接归因于上下文切换，于是给出绑核、减少线程之类的建议，结果对高频小调用没有帮助；你需要先分清时间花在进入内核的固定开销、内核里实际做的工作、还是阻塞后被唤醒的调度延迟。

以 x86-64 为例，用户态把系统调用号放进 `rax`，前六个参数放进 `rdi`、`rsi`、`rdx`、`r10`、`r8`、`r9`，然后执行 `syscall` 指令；硬件会从 `IA32_LSTAR` 读入口地址、把返回地址放进 `rcx`、把标志位放进 `r11`，并切到内核代码段。

内核入口 `entry_SYSCALL_64` 先用 `swapgs` 取得 per-CPU 数据并切到内核栈，保存用户寄存器，再根据系统调用号从 `sys_call_table` 取出处理函数执行；返回时走 `sysretq` 恢复寄存器与特权级，整条路径的汇编实现在 `arch/x86/entry/entry_64.S`。

这条路径上真正昂贵的部分不是查表，而是特权级切换带来的流水线影响、寄存器保存恢复、安全缓解措施与页表切换；在受 Meltdown 影响的平台上，KPTI 会让用户态与内核态使用不同页表，进入内核时切换 CR3，虽然 PCID 能减轻 TLB 冲刷，固定成本仍然明显高于没有 KPTI 的机器。

需要明确的是，KPTI 并不是所有 CPU 都会启用，AMD 等不受 Meltdown 影响的平台默认不做页表隔离，具体状态可以看 `/sys/devices/system/cpu/vulnerabilities/meltdown` 与内核启动参数；所以网上那组「系统调用一定多出几百纳秒」的数字，换一台机器就不成立。

此外，Spectre 缓解中的 retpoline、IBRS、STIBP 与 RSB 填充也会增加进入和退出内核的成本，不同代际 CPU、不同微码与内核配置下的差异很大；做容量评估时必须在目标机型上用微基准测量，而不是照搬常数。

在 32 位时代，系统调用通过 `int 0x80` 软中断进入内核，需要查中断描述符表并经过更长的兼容路径；x86-64 上的 `syscall` 指令把特权级切换做成了专用硬件路径，但为了兼容老程序，内核仍然保留 `int 0x80` 的入口，只是它会走 32 位 ABI 且开销更高。

系统调用号、参数寄存器与返回值的 ABI 由架构与内核版本共同决定，超过六个参数时还要通过指针把结构体传到内核，因此每次调用可能多一次用户态内存访问；glibc 的 `syscall(2)` 包装只是把参数整理进寄存器并执行指令，评估成本时不要把库函数的参数整理都算进内核路径。

```bash
$ grep -E 'model name|flags' /proc/cpuinfo | head -2
model name	: Intel(R) Xeon(R) Gold 6330 CPU @ 2.00GHz
flags		: ... pti ... pcid ... md_clear ...
$ cat /sys/devices/system/cpu/vulnerabilities/meltdown
Mitigation: PTI
```

这段输出里的 `pti` 与 `pcid` 说明了 KPTI 是否启用以及是否支持 PCID 来减少页表切换后的 TLB 冲刷，`meltdown` 文件则直接给出了当前内核对该漏洞的缓解状态；不同 CPU 与内核参数会得到不同的结果，这也是系统调用成本必须现场测量的原因。

```c
/* bench_syscall.c，简化的固定开销对比示意 */
#include <time.h>
#include <unistd.h>
#include <sys/syscall.h>

static inline long long nsec(struct timespec t) {
    return t.tv_sec * 1000000000LL + t.tv_nsec;
}

int main(void) {
    struct timespec a, b;
    const int n = 1000000;
    clock_gettime(CLOCK_MONOTONIC, &a);
    for (int i = 0; i < n; i++)
        syscall(SYS_getpid);
    clock_gettime(CLOCK_MONOTONIC, &b);
    /* getpid 几乎不含内核逻辑，测到的接近纯入口与退出成本 */
    return (int)((nsec(b) - nsec(a)) / n);
}
```

这段代码里的 `getpid()` 几乎不执行额外逻辑，只读当前任务的 PID，因此用它的每次耗时可以近似代表「进入内核再返回」的基础成本；把 `syscall(SYS_getpid)` 换成 glibc 的 `clock_gettime` 与 `syscall(SYS_clock_gettime)`，还能直接对比 vDSO 与内核路径的差距。

不过 glibc 在 2.25 之后已经去掉了 `getpid` 的缓存，因为缓存与 PID 命名空间的语义冲突，所以今天你看到的 `getpid` 确实会进入内核；如果你的微基准把循环变量共享给多个线程，或者编译器把调用优化掉，测出来的数字就会漂移，需要在循环后使用返回值并防止内联。

微基准最好绑核并固定频率，避免迁移与降频让每次调用时间出现系统性偏差；在空闲核上测量并记录内核版本、CPU 型号与缓解措施开关，比在繁忙的共享机器上跑一次然后得出「平均多少纳秒」的结论可靠得多。

测量工具有分工，`strace -c` 会通过 ptrace 拦截每一次系统调用，得到的次数可用于找热点，耗时却被放大得不能直接当真实开销；`perf stat -e raw_syscalls:sys_enter,cycles,instructions` 利用 tracepoint 计数，开销小得多，适合在真实负载上比较调用频次与每调用周期。

```bash
$ perf stat -e raw_syscalls:sys_enter,context-switches,cycles \
      -p 12345 sleep 10
    raw_syscalls:sys_enter   1,234,567
    context-switches            8,432
    cycles              89,234,567,890

$ strace -c -f -p 12345
% time     seconds  usecs/call     calls    syscall
 42.10    0.512345          12    42100    futex
 21.30    0.259001           3    86300    epoll_wait
 10.20    0.124000           2    62000    read
```

从这组输出里能看到两个不同口径，`perf` 告诉你单位时间内发生了多少次系统调用与上下文切换，`strace` 则能告诉你哪几类调用在耗时；把两者与 `perf stat` 的 `instructions` 对比，可以粗略判断系统调用是否已经占据可观比例的 CPU，而不是凭直觉去优化。

如果想知道调用栈来自哪里，可以用 `bpftrace` 对系统调用入口做聚合，它挂在 tracepoint 上，开销比 ptrace 小得多，还能把用户态栈一起带出来；对 `futex`、`epoll_wait`、`read` 这些高频调用，调用栈往往比调用次数本身更能暴露设计问题，具体用法可以对照 [[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析|eBPF 与动态追踪]] 中的 tracepoint 实践。

```bash
$ sudo bpftrace -e '
tracepoint:syscalls:sys_enter_* {
    @[probe, comm] = count();
}
interval:s:10 { print(@); clear(@); }
'
```

这类脚本输出的 `@` 表会把每个系统调用与进程名配成计数，如果某个调用在十秒内出现几百万次，基本可以确认它是热点；不过采集用户态栈会带来额外开销，线上使用时最好限制采样范围或只在短时间窗口内开启。

那么系统调用什么时候会成为瓶颈呢？假设一次空调用在目标机器上是 200 纳秒，每秒 100 万次调用就要消耗 0.2 秒 CPU，单核的 20% 已经不见了；每秒 1000 万次则要两个核专门用来进出内核，这时批量化才真正开始有价值。

但要注意，绝大多数服务的时间并不花在空调用上，而是花在读写、等待锁与阻塞唤醒里；一个每秒 100 万次 `futex` 的程序，瓶颈可能是锁竞争而不是系统调用本身，把它当成「系统调用开销」去优化，方向会完全错掉。

阻塞型系统调用还会叠加调度成本，当 `read()` 没有数据可读时，任务会进入睡眠，等数据到达后被唤醒并重新排队上 CPU；这段等待时间表现为 off-CPU 延迟，用 `perf` 火焰图看不到，需要用 `runqlat`、`offcputime` 或调度统计去观察。

```bash
$ perf stat -e context-switches,cpu-migrations,cycles -p 12345 sleep 5
$ sudo runqlat -m 5  # BCC 工具：按毫秒给出运行队列等待分布
```

上面两条命令分别给出切换次数与等待上 CPU 的时间分布，如果 `runqlat` 显示应用线程的排队时间经常在毫秒级，而系统调用次数并不高，那么要优化的是调度竞争、CPU 配额或线程模型，而不是研究怎么少调几个 `read`。

所以在测量时要把「用户态时间 + 内核态时间」与「off-CPU 时间」分开，前者用 `perf stat`、`perf top` 与 `strace` 的调用计数定位，后者用调度延迟与阻塞栈定位；只有先把两者分清，才知道该优化调用次数、拷贝次数，还是线程模型。

上下文切换本身的代价也可以用 `perf bench sched pipe` 或 `perf stat -e context-switches` 量化，典型量级在几微秒，比一次空系统调用高出一个数量级；但频繁的阻塞唤醒往往来自 IO 模型或锁设计，而不是简单地「少调用几个系统调用」就能解决。

此外，用户态到内核态的切换会打断 CPU 的流水线与分支预测，缓存与 TLB 也可能受到影响，这就是为什么「把多次小调用合并成一次大调用」通常比「把单次调用的 C 代码优化几行」更有效；减少跨越边界的次数，是这类优化的第一条原则。

要理解有哪些手段可以减少跨越，我们先看最有意思的一类，也就是有些系统调用根本不需要进入内核，内核把只读数据映射到用户态，让程序自己算出结果，这就是 vDSO。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    U["用户态代码"] -->|"syscall 指令"| E["内核入口 entry_SYSCALL_64"]
    E --> D["sys_call_table 分发"]
    D --> K["内核处理函数"]
    K --> R["sysretq 返回用户态"]
    R --> U
    U -->|"vDSO 直接读取"| V["VVAR 共享页<br/>seqlock 与 rdtsc"]
    V --> U
    U -.->|"阻塞或时间片到期"| S["调度器切换任务<br/>context switch"]
    S -.-> U

    classDef user fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    classDef kernel fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef other fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    class U,V user
    class E,D,K,R kernel
    class S other
```

如上图所示，普通系统调用要经过 `syscall` 指令、入口汇编、内核分发与返回，vDSO 路径则停留在用户态直接读取共享数据；除了这两条路径，阻塞后的调度切换是第三条完全不同的成本来源，三者要分开讨论。

**系统调用优化要分开看「进入内核的次数」「每次进入的成本」与「阻塞后被调度的成本」。**

## vDSO 与 VVAR：把只读查询留在用户态

vDSO 全称 Virtual Dynamic Shared Object，内核在进程启动时把一个特殊的 ELF 共享对象映射到用户地址空间，里面的 `__vdso_clock_gettime`、`__vdso_gettimeofday`、`__vdso_time` 与 `__vdso_getcpu` 都是纯用户态函数，调用它们不会触发特权级切换。

它之所以能成立，是因为这些调用的结果本质上来自内核维护的只读状态，不需要在调用瞬间修改任何内核数据结构；内核把这部分状态放进一块只读映射 VVAR，由内核更新、用户态读取，于是「获取时间」从系统调用退化成了内存读取。

你可以直接在进程的地址映射里看到这两个特殊区域，`[vdso]` 是可执行代码段，`[vvar]` 是数据页，二者通常紧挨着位于用户栈附近；在支持 32 位兼容映射的老系统上还可能出现 `[vdso32]` 与 `[vvar32]`，而更老的 `vsyscall` 页则是一个固定地址的遗留机制。

```bash
$ grep -E 'vdso|vvar|vsyscall' /proc/self/maps
7ffd5d3a2000-7ffd5d3a4000 r-xp 00000000 00:00 0  [vdso]
7ffd5d3a4000-7ffd5d3a6000 r--p 00000000 00:00 0  [vvar]
ffffffffff600000-ffffffffff601000 --xp 00000000 00:00 0  [vsyscall]

$ LD_SHOW_AUXV=1 /bin/true | grep -E 'SYSINFO_EHDR|VDSO'
AT_SYSINFO_EHDR: 0x7ffd5d3a2000
```

这段输出里 `[vdso]` 的起始地址与 `AT_SYSINFO_EHDR` 一致，动态链接器就是通过这个辅助向量找到 vDSO，再把 libc 里的 `clock_gettime` 等符号指向其中的实现；如果映射不存在，glibc 会退回到普通系统调用。

`vsyscall` 页是更早的固定地址虚拟系统调用机制，它为了兼容极老的二进制而保留，现代内核通常把它设为模拟执行，实际仍会进入内核，并没有 vDSO 的性能优势；新程序不需要关心它，排查时看到它也不代表 vDSO 失效。

现在来看时间是怎么算出来的，VVAR 里保存的是一次基准快照，包括时钟源类型 `clock_mode`、上一次更新时的 TSC 值 `cycle_last`、换算用的 `mult` 与 `shift`、以及当时的秒与纳秒；用户态读取这些字段后，再执行 `rdtsc` 取当前 TSC，算出与基准之间的差值并换算成纳秒。

```c
/* VVAR 的简化字段示意，真实结构随内核版本演进 */
struct vvar_time_data {
    u32 seq;          /* 顺序锁序号，写者更新时为奇数 */
    u32 clock_mode;   /* TSC、PVCLOCK、HVCLOCK 或 NONE */
    u64 cycle_last;   /* 上次快照时的 TSC */
    u32 mult, shift;  /* 周期到纳秒的换算参数 */
    u64 sec;          /* 上次快照的秒 */
    u64 nsec;         /* 上次快照的纳秒 */
};
```

这个计算过程要在用户态安全地读取内核可能正在更新的数据，靠的是 seqlock，而不是锁；写者更新前把序号变成奇数，写完再变回偶数，读者先读序号，读取数据并执行 `rdtsc`，最后再读一次序号确认没有变化，如果发现序号为奇数或前后不一致就重试。

```c
/* 极简示意：真实的 __vdso_clock_gettime 还要处理多种时钟与边界 */
do {
    seq = READ_ONCE(vvar->seq);
    if (seq & 1) { cpu_relax(); continue; }
    base_sec = vvar->sec;
    base_nsec = vvar->nsec;
    tsc = rdtsc();
    delta = (tsc - vvar->cycle_last) * vvar->mult >> vvar->shift;
} while (READ_ONCE(vvar->seq) != seq);
ts.tv_sec = base_sec + (base_nsec + delta) / NSEC_PER_SEC;
```

这段伪代码保留了 vDSO 的核心形状，也就是用顺序锁保证读取一致性，用 `rdtsc` 补齐从上次快照到现在的增量，用乘法和移位把 CPU 周期换算成纳秒；正是这条无锁路径把一次时间查询从几百纳秒压到了几十纳秒的量级。

这里还有一个容易忽略的前提，`rdtsc` 只有在 TSC 稳定且跨核同步时才能用来计时，也就是常说的 invariant TSC；如果硬件或虚拟化环境不满足条件，内核会把 `clock_mode` 设为不支持 TSC 的模式，vDSO 就直接退回到系统调用，而不是给出错误时间。

时钟源类型不止 TSC，还有在虚拟化环境下常见的 PVCLOCK 与 HVCLOCK，它们由 hypervisor 提供，vDSO 会根据 `clock_mode` 选择相应的读取方式；这也是为什么在虚拟机里用 `clock_gettime` 的性能特征可能与物理机不同，不能只按 TSC 模型推断。

```bash
$ dmesg | grep -iE 'tsc|clocksource' | head -5
tsc: Detected 2000.000 MHz processor
clocksource: Switched to clocksource tsc
$ cat /sys/devices/system/clocksource/clocksource0/current_clocksource
tsc
```

这段输出能确认系统当前使用的时钟源；如果显示的是 `hpet`、`acpi_pm` 或其它来源，vDSO 的时间查询路径就会与 TSC 不同，延迟特征也会变化，虚拟机上还要关注 `kvm-clock` 之类半虚拟化时钟源。

粗粒度时钟是另一个细节，`CLOCK_MONOTONIC_COARSE` 与 `CLOCK_REALTIME_COARSE` 直接读取按 tick 更新的粗粒度字段，不再执行 `rdtsc`，代价是精度只有 tick 量级；对超时判断、日志时间戳这类不需要纳秒精度的场景，粗粒度时钟比普通时钟更省事。

vDSO 覆盖的函数是有限制的，它只适合那些「读取共享状态、没有副作用」的调用；`read`、`write`、`open`、`socket` 都要修改内核对象，必须走系统调用；`clock_gettime` 的进程 CPU 时间与线程 CPU 时间也需要内核读取任务统计，因此并不走 vDSO。

这一点在排查时很有用，当你发现 `clock_gettime(CLOCK_THREAD_CPUTIME_ID)` 在 `strace` 里高频出现时，不要误以为 vDSO 失效，因为这个时钟本来就不在 vDSO 的实现范围里，想降低开销只能用批量统计或减少调用频率。

Linux 6.11 又把 `getrandom` 加进了 vDSO，它需要在每个线程上维护一段秘密状态，并用 `mmap` 配合 `MAP_DROPPABLE` 分配可被内核在内存压力下回收的页面；对频繁取随机数做哈希盐、trace ID 或连接初始化的程序，这条路径可以省掉可观的系统调用。

不过 `getrandom` 的 vDSO 需要内核、glibc 或应用侧的配合，旧内核上依然会走系统调用；如果程序没有正确初始化或使用每线程状态，性能收益不会自动出现，这一点和 `clock_gettime` 开箱即用的体验不太一样。

`getcpu` 也有类似的演进，它返回当前 CPU 与 NUMA 节点，vDSO 版本通过共享数据完成；而在较新的 glibc 中，`sched_getcpu()` 会优先使用 rseq，也就是可重启序列，让用户态读取 per-CPU 数据时不必陷入内核，具体走哪条路径要看你链接的 libc 版本。

验证 vDSO 是否生效有一个很直接的办法，用 `strace -e trace=clock_gettime,gettimeofday` 跑一段循环调用时间的程序，如果 vDSO 生效，这些调用根本不会出现在输出里，因为 ptrace 只能拦截系统调用，看不到用户态函数调用。

```c
/* vdso_check.c：一段走 vDSO，一段强制进入内核 */
#include <time.h>
#include <sys/syscall.h>
#include <unistd.h>
int main(void) {
    struct timespec ts;
    for (long i = 0; i < 10000000; i++)
        clock_gettime(CLOCK_MONOTONIC, &ts);   /* 走 vDSO */
    for (long i = 0; i < 10000000; i++)
        syscall(SYS_clock_gettime, CLOCK_MONOTONIC, &ts); /* 强制陷入 */
    return 0;
}
```

把这两段循环分别计时，通常能看到 vDSO 路径比强制系统调用快几十倍，具体倍数取决于 CPU、内核与安全缓解配置；而 `strace` 只会记录第二个循环里的调用，因为第一个循环的 `clock_gettime` 完全发生在用户态。

```bash
$ gcc -O2 vdso_check.c -o vdso_check
$ strace -e trace=clock_gettime ./vdso_check 2>&1 | wc -l
10000001

$ perf stat -e syscalls:sys_enter_clock_gettime ./vdso_check
```

上面的计数接近一千万次，正好对应第二个循环里强制走系统调用的调用，而第一个循环的 `clock_gettime` 完全没被记录；`perf stat` 的计数也会给出同样的结论，只是它统计的是 tracepoint 事件而不是 ptrace 拦截。

也可以用 `perf stat -e syscalls:sys_enter_clock_gettime` 给整个程序计数，vDSO 生效时这个计数应当远小于程序里的调用次数；在静态链接、直接使用 `syscall()` 包装或老版本 libc 的场景里，vDSO 可能没有被使用，需要用同样的方法核对而不是想当然。

内核启动参数 `vdso=0` 可以关闭 vDSO 映射用于兼容排查，正常系统不应该关闭，否则所有时间查询都会退回系统调用；如果某个程序在 `strace` 里出现大量 `clock_gettime`，先检查它是不是静态链接、是否直接调用了 `syscall()`，再考虑内核或启动参数的影响。

VVAR 的读取是只读的，不需要原子指令，但 seqlock 读侧仍然需要内存屏障与序号校验；写侧更新频率远低于读侧，因此实际重试很少，只有在时钟源切换或时间大幅跳变时才会看到重试，这也是 vDSO 在高并发下扩展性很好的原因。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["调用 clock_gettime"] --> B{"glibc 是否解析到 vDSO?"}
    B -- "否" --> S["syscall 进入内核"]
    B -- "是" --> C["读取 VVAR 的 seq"]
    C --> D{"seq 为奇数?"}
    D -- "是" --> C
    D -- "否" --> E["读取基准时间与 rdtsc"]
    E --> F{"seq 是否变化?"}
    F -- "是" --> C
    F -- "否" --> G["换算并返回 timespec"]
    S --> G

    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ask fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    classDef endn fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class A,C,E,S step
    class B,D,F ask
    class G endn
```

如上图所示，vDSO 并不是绕过内核的特权，而是内核把只读状态以 seqlock 的方式发布给用户态；它省掉的是进入内核的固定成本，而不是绕过权限、校验或安全边界，这也决定了它只能覆盖少量只读查询。

**vDSO 之所以快，是因为内核把只读状态用顺序锁发布到共享页，让用户态自己完成计算。**

## seccomp：过滤路径、动作语义与成本

看完 vDSO 这类「不进内核」的优化，我们反过来看一个「每次进内核都要多做一步检查」的机制，这就是容器安全里几乎无处不在的 seccomp。

seccomp 是内核提供的系统调用过滤机制，它把一个 BPF 程序挂到线程上，之后每次系统调用进入内核时，先由过滤器根据 `seccomp_data` 决定返回哪个动作，再决定是继续执行、返回错误、杀掉进程还是交给外部处理。

`seccomp_data` 里包含系统调用号 `nr`、架构 `arch`、指令指针 `instruction_pointer` 与六个参数 `args[6]`；过滤器只能读取这些整数值，不能解引用用户态指针，因此它能看到 `openat` 的 flags，却看不到路径字符串的内容。

seccomp 的严格模式只允许 `read`、`write`、`_exit` 与 `sigreturn` 四个调用，早年的容器几乎无法使用；真正让它在容器里普及的是 seccomp-BPF 模式，配合 `prctl(PR_SET_NO_NEW_PRIVS, 1)` 或相应权限，把一段 BPF 程序通过 `seccomp(SECCOMP_SET_MODE_FILTER, ...)` 安装到线程上。

过滤器有明确的规模上限，单个 BPF 程序最多 4096 条指令，同一条过滤链上所有程序的指令总数最多 32768 条，并且每挂一个已有过滤器还要计入 4 条额外开销；多个过滤器会全部执行，顺序与挂载顺序相反，最终返回值按动作优先级选出。

动作优先级从高到低大致是 `KILL_PROCESS`、`KILL_THREAD`、`TRAP`、`ERRNO`、`USER_NOTIF`、`TRACE`、`LOG`、`ALLOW`；这意味着一个过滤器返回放行，并不能抵消另一个过滤器返回的错误或终止，理解这一点才能解释容器里为什么会出现看似矛盾的拒绝。

```bash
$ seccomp-tools dump ./my_service 2>/dev/null | head -8
 line  CODE  JT   JF      K
=================================
 0000: 0x20 0x00 0x00 0x00000004  A = arch
 0001: 0x15 0x00 0x09 0xc000003e  if (A != ARCH_X86_64) goto 0011
 0002: 0x20 0x00 0x00 0x00000000  A = sys_number
 0003: 0x35 0x00 0x01 0x40000000  if (A >= __X32_SYSCALL_BIT) goto 0005
```

这段反汇编里能看到过滤器先检查架构，再读取系统调用号，并对 x32 的高位边界做判断；实际的 profile 往往比这长得多，但结构相似，都是围绕 `seccomp_data` 的固定偏移做有条件跳转。

下面这张表把常见的返回动作及其行为与成本放在一起，方便你在写 profile 时判断该用哪一种。

| 返回动作 | 行为 | 主要成本与边界 |
| :--- | :--- | :--- |
| `KILL_PROCESS` / `KILL_THREAD` | 终止整个进程或单个线程（4.14 起拆分） | 没有返回路径，适合不可放行的危险调用 |
| `TRAP` | 投递 `SIGSYS`，进程可捕获 | 信号投递成本；处理器无法改变系统调用返回值 |
| `ERRNO` | 不执行调用，直接返回指定错误码 | 最便宜的拦截方式，错误码由低 16 位数据给出 |
| `USER_NOTIF` | 通知用户态监听者，由其决定结果（5.0 起） | 每次拦截要往返监督进程，适合低频调用 |
| `TRACE` | 交给 ptrace tracer 决定，可改写调用与参数 | 两轮上下文切换；没有 tracer 时调用返回 `ENOSYS` |
| `LOG` | 记录审计日志后放行 | 走 audit 子系统，开销随审计配置与日志量变化 |
| `ALLOW` | 直接放行 | 只剩过滤器本身的执行开销 |

这张表里最容易被误用的是 `TRACE`，它并不是「记录一下继续执行」，而是把系统调用停下来交给 ptrace 调试器决策，只有 tracer 用 `PTRACE_O_TRACESECCOMP` 附着时才会收到通知，没有 tracer 时调用直接失败并返回 `ENOSYS`。

Chrome 一类沙箱利用 `TRACE` 把 `open`、`socket` 等调用代理给特权进程，每次都要唤醒 tracer、等待决策再恢复执行，适合低频但必须逐次判断的调用；如果把它放到 `read`、`write` 这种每秒百万次的路径上，开销会比它想拦截的调用本身还大。

`USER_NOTIF` 把决策搬到另一个用户态进程，通过监听文件描述符收取通知、校验 ID 再回写结果，比 `TRACE` 更灵活，也能实现路径级的检查；但每一次被拦截的调用都包含一次跨进程往返与上下文切换，延迟在微秒级，只适合挂载、打开文件这类低频操作。

无论是 `TRACE` 还是没有监听者的 `USER_NOTIF`，都会在无处理方时让调用返回 `ENOSYS`，这正是容器里偶发「某个系统调用莫名不存在」的常见原因之一；看到这种错误时，除了查内核版本，也要查容器 profile 里是否配置了需要 tracer 或监听者的动作。

还有一个安全边界要写清楚，过滤器里的 `arch` 字段只能区分不同 ABI 架构，无法单独区分 x32 与 x86-64，因为二者共享同一个 `AUDIT_ARCH_X86_64`；如果采用默认放行的黑名单写法，又没有处理 `__X32_SYSCALL_BIT`，就可能被带高位标志的调用号绕过。

更稳妥的写法是默认拒绝、只显式放行需要的调用号，并在过滤器里校验架构与调用号范围；这样即便某种 ABI 的调用号不在白名单里，也会落到默认的拒绝动作上，而不是被当成未知调用放行。

现在回到性能问题，seccomp 过滤器在每次系统调用入口执行，经典 BPF 程序会被内核转换成 eBPF 并在开启 JIT 时编译成本地代码，单次执行开销取决于指令条数与参数比较的复杂度，通常在小几十到几百纳秒这个量级。

这个开销有一个反直觉之处，它相对固定，而系统调用本身有轻有重：`getpid` 这种只读一个字段的调用可能只需一百多纳秒，多出几十纳秒就是显著比例；`read` 要拷贝数据、`futex` 要排队，多出同样的时间就显得无足轻重。

因此「seccomp 让系统调用变慢 50%」这种说法只在特定组合下成立，把裸机与容器直接对比得到的差异还混入了命名空间、挂载、网络与控制组等运行时开销，不能全部记在 seccomp 头上。

测量 seccomp 成本要在同一个进程里做 A/B，或者在同一容器运行时下分别使用 `Unconfined` 与默认 profile，比较 `perf stat -e raw_syscalls:sys_enter,cycles` 的每调用周期与应用的 P99；换一个运行时、换一台机器，比例可能完全不同。

```bash
$ perf stat -e raw_syscalls:sys_enter,cycles ./syscall_bench
$ docker run --rm --security-opt seccomp=unconfined ./syscall_bench
$ docker run --rm ./syscall_bench
```

对比这三组结果时要注意，容器与裸机之间还存在命名空间、文件系统与网络栈差异，所以真正干净的做法是同一个容器、同一个镜像，只切换 seccomp 选项；即便如此，还要重复多次并固定 CPU 与频率策略，才能把噪声压下去。

另一个常见说法是「把高频系统调用放到 BPF 规则最前面可以加快匹配」，这对线性比较的手写 BPF 成立，但 libseccomp 这类库会把系统调用号组织成二分或树形结构再生成过滤器，顺序并不等于线性扫描；真正影响成本的是比较次数与参数条件的数量。

安装过滤器时还可以用 `SECCOMP_FILTER_FLAG_TSYNC` 把同一策略同步到线程组中的所有线程，用 `SECCOMP_FILTER_FLAG_LOG` 调整过滤动作的日志记录行为，用 `SECCOMP_FILTER_FLAG_NEW_LISTENER` 为 `USER_NOTIF` 创建监听描述符；多线程程序如果只在主线程安装而没有同步，其它线程仍会按旧策略运行，这是不少沙箱绕过案例的来源。

```c
/* 用 libseccomp 构造最小白名单的示意 */
scmp_filter_ctx ctx = seccomp_init(SCMP_ACT_ERRNO(EPERM));
seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(read), 0);
seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(write), 0);
seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(epoll_wait), 0);
seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(exit_group), 0);
seccomp_load(ctx);
seccomp_release(ctx);
```

这段代码把默认动作设为 `EPERM`，只放行几个调用，参数条件数量为零；如果确实需要检查某个调用的 flags 或参数范围，就把条件加到对应规则上，但要意识到每增加一层参数判断，过滤器就多执行一批比较指令。

编写自定义 profile 时，应先用 `strace` 或 `bpftrace` 统计应用真实用到的系统调用，再以「默认拒绝 + 白名单」生成最小集合；参数级过滤会显著增加规则复杂度，非必要不要对每个调用都加参数条件，尤其不要在热路径上依赖 `USER_NOTIF` 或 `TRACE`。

```json
{
  "defaultAction": "SCMP_ACT_ERRNO",
  "syscalls": [
    {
      "names": ["read", "write", "openat", "close", "fstat",
                "mmap", "mprotect", "munmap", "brk", "rt_sigaction",
                "socket", "connect", "accept4", "epoll_ctl",
                "epoll_wait", "clock_gettime", "exit_group"],
      "action": "SCMP_ACT_ALLOW"
    }
  ]
}
```

上面这个例子只保留了服务最常见的调用，`defaultAction` 设为 `EPERM` 而不是放行，参数级规则一条都没写；上线前要用相同二进制重新跑一遍功能测试，因为 `clone3`、`rseq`、`getrandom` 这类较新的调用很容易在升级 libc 或内核后成为漏网之鱼。

在容器平台上，Docker 与 containerd 的默认 profile 是「默认放行 + 屏蔽一批危险调用」的黑名单模式，Kubernetes 从 1.19 起支持 `securityContext.seccompProfile` 的 `RuntimeDefault` 与 `Localhost`，kubelet 的 `seccompDefault` 特性在 1.27 转为稳定后可以默认启用 `RuntimeDefault`，以具体集群配置为准。

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: demo
spec:
  securityContext:
    seccompProfile:
      type: RuntimeDefault
  containers:
  - name: app
    image: example/app:1.0
```

这个 Pod 片段只设置了 `RuntimeDefault`，具体的允许列表由容器运行时提供，不同运行时与版本可能有差异；如果业务需要极小的白名单，就用 `Localhost` 指向节点上的自定义 profile，并在节点发布、升级与回滚流程里统一管理。

这里需要明确的是，seccomp 保护的是内核攻击面，它不替代命名空间、控制组与 LSM，也不能限制内存、CPU 或网络访问；关闭 seccomp 不会让容器变得「性能接近裸机」，只是去掉了系统调用过滤这一层安全边界。

过滤器本身也不需要在每次调用时重新生成，`seccomp_load` 之后程序无法再修改或撤销过滤器，所以 profile 的变更意味着重启或重新创建进程；这对滚动发布是好事也是约束，好处是运行期不会被意外放宽，约束是策略错误只能通过发布回滚来修正。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["系统调用进入内核"] --> B["按逆序执行过滤器链"]
    B --> C["收集所有返回值"]
    C --> D{"按优先级取最高动作"}
    D -->|"KILL / TRAP"| E["终止或投递 SIGSYS"]
    D -->|"ERRNO"| F["不执行调用，返回错误码"]
    D -->|"USER_NOTIF / TRACE"| G["交给监督进程或 tracer"]
    D -->|"LOG / ALLOW"| H["记录或执行系统调用"]

    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ask fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    classDef endn fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class A,B,C step
    class D ask
    class E,F,G,H endn
```

如上图所示，一次系统调用会先经过所有过滤器的求值，再按优先级决定最终动作，`ALLOW` 只是优先级最低的一个结果；理解这条路径，才能明白为什么默认拒绝的白名单比默认放行的黑名单更难绕过。

**seccomp 的成本来自每次调用多执行一段过滤器，而它的安全价值来自默认拒绝。**

## 批量、缓存与事件合并：减少进入内核的次数

如果系统调用次数是主要矛盾，最直接的办法不是让每次调用更快，而是让调用次数变少；批量提交、合并事件、缓存只读数据与用户态共享状态，都是在做同一件事。

写日志是最典型的场景，每条日志一次 `write` 会让调用次数随日志行数线性增长，把一批日志拼进 `writev` 的 `iovec` 数组，或者直接写到用户态缓冲区后按大小或时间批量刷出，就能把百万次调用压到几千次。

```c
/* 把 1000 条日志用一次 writev 提交，而不是 1000 次 write */
struct iovec iov[1000];
int n = 0;
for (int i = 0; i < 1000; i++) {
    iov[i].iov_base = lines[i];
    iov[i].iov_len  = strlen(lines[i]);
    n++;
}
ssize_t written = writev(log_fd, iov, n);
```

这段代码的关键不是 `writev` 这个名字，而是把固定的系统调用开销摊薄到大批数据上；同样的思路也适用于网络发送的 `sendmmsg`、接收的 `recvmmsg`、日志的批量 `fsync`，以及把多次小请求合并成一次事务的分组提交。

不过批量不是无代价的，合并意味着数据要在用户态多停留一段时间，等待凑批会增加单条请求的延迟；对延迟敏感的日志或交易，需要设置一个很短的时间上限或大小上限，在「少调用几次」与「别让请求等太久」之间找平衡。

把多条写入合并之后，还要注意部分写与错误返回，`writev` 可能只写出一部分字节，批量 `fsync` 失败时也可能对应多条记录；批量层必须记录哪些数据已经落盘、哪些需要重试，不能因为一次调用少了就把错误处理也省掉。

事件循环里的高频 `epoll_wait` 也值得检查，如果循环用 1 毫秒超时不断醒来检查定时器，每秒就会平白多出上千次系统调用与无效唤醒；用 `timerfd` 把定时器接入 epoll，把超时设为 -1，就能让线程真正睡到下一个事件到来。

```c
int tfd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK);
struct itimerspec its = {
    .it_interval = {0, 1000000},   /* 1ms 周期 */
    .it_value    = {0, 1000000},
};
timerfd_settime(tfd, 0, &its, NULL);
epoll_ctl(epfd, EPOLL_CTL_ADD, tfd, &ev);
while (running)
    epoll_wait(epfd, events, 64, -1);  /* 不再用超时轮询 */
```

把定时器变成文件描述符之后，事件循环只在真有事件时返回，`epoll_wait` 的调用次数大幅下降；代价是每个定时器占用一个描述符，超时处理要自己读 `timerfd` 取到期次数，低延迟场景还要考虑定时器的精度与批量到期行为。

类似的合并手段还有把信号接入 `signalfd`、把线程间通知接入 `eventfd`，用统一的事件循环等待多个来源；这样可以避免用 `sleep`、`poll` 或信号处理函数频繁打断主循环，也能减少每毫秒一次的定时器超时。

缓存与内存映射是另一条路线，配置文件、证书、词典这类读多写少的数据可以一次性读入内存或 `mmap` 映射后反复使用，从而省掉每次请求的 `open`、`read`、`close`；不过 `mmap` 本身会带来缺页异常，页错误也会触发陷入内核，第一次访问并不免费。

```c
static void *cfg_map;
static size_t cfg_len;

int load_config(const char *path) {
    int fd = open(path, O_RDONLY);
    struct stat st;
    fstat(fd, &st);
    cfg_len = st.st_size;
    cfg_map = mmap(NULL, cfg_len, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    return cfg_map == MAP_FAILED ? -1 : 0;
}
```

这段代码把整个配置文件映射进地址空间，后续解析直接读内存，不再为每个请求重复 `open` 与 `read`；但第一次触碰每一页时会产生缺页异常，页数多时要把这部分成本算进启动过程，而不是认为 `mmap` 就是零成本。

另外，`mmap` 映射的文件如果被外部修改或截断，进程可能收到 `SIGBUS` 或看到不一致的数据；把只读配置映射进内存适合生命周期稳定的文件，不适合热更新频繁的配置，热更新更适合用「读入新缓冲区后原子替换指针」的方式。

rseq 是内核提供的另一种用户态优化，它允许程序员在用户态执行一段可重启的代码，例如更新每 CPU 的计数器，如果线程在执行过程中被抢占或迁移，内核会把程序计数器拉回重启点，程序检测到重启后再重试。

glibc 从 2.35 起默认注册 rseq，并用它实现 `sched_getcpu()` 等 per-CPU 查询，省掉了 vDSO 或系统调用；rseq 适合无锁的每 CPU 统计、内存分配器缓存与序列号生成，不适合会阻塞或需要内核介入的操作。

```c
/* rseq 的典型用法：更新本 CPU 的计数器，被抢占后从 restart_ip 重试 */
struct rseq_area {
    uint32_t cpu_id_start;
    uint32_t cpu_id;
    uint64_t rseq_cs;
    uint32_t flags;
} __attribute__((aligned(32)));

/* 伪代码：真正的 librseq 会封装提交与重启逻辑 */
```

rseq 的价值在于它让用户态拿到了「当前在哪个 CPU 上、有没有被迁移」的信号，同时保证一段无锁操作在迁移后会重新执行；它不能替代锁，也不能保护跨 CPU 共享的数据结构，只在设计成每 CPU 独立或可重试的路径上有效。

另外，缓存也有失效边界，配置文件、证书与 DNS 结果缓存需要过期策略，否则省下系统调用的代价可能是读到陈旧数据；对需要强一致的场景，缓存只能放在不可变对象上，用原子替换发布新版本，而不是原地修改共享内存。

再往前一步就是 io_uring，它在 Linux 5.1 引入，核心思想是把提交队列 SQ 与完成队列 CQ 做成用户态与内核共享的环形缓冲区，用户把请求描述符 SQE 写进 SQ，内核处理后把结果 CQE 写回 CQ，用户通过 mmap 的环直接读写，不必为每个请求做一次系统调用。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["用户态写 SQE<br/>更新 SQ tail"] --> B["io_uring_enter<br/>批量提交"]
    B --> C["内核处理请求"]
    C --> D["写 CQE<br/>更新 CQ tail"]
    D --> E["用户态读 CQ<br/>收割完成"]
    E --> A
    F["SQPOLL 内核线程"] -.->|"轮询 SQ，无需 enter 提交"| C

    classDef user fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    classDef kernel fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    class A,E user
    class B,C,D,F kernel
```

如上图所示，普通 io_uring 在提交时调用一次 `io_uring_enter` 把一批 SQE 交给内核，完成后再由用户态读取 CQ；打开 SQPOLL 后，内核线程替应用轮询 SQ，提交不再需要系统调用，但等待完成与收割 CQ 仍然需要同步。

io_uring 的基本接口只有三个，`io_uring_setup` 创建 ring 并返回文件描述符，`io_uring_enter` 提交待处理的 SQE 并等待完成，`io_uring_register` 注册文件、缓冲区或限制等资源；一次 `io_uring_enter` 可以携带多个 SQE，也可以同时等待至少若干个完成事件。

```c
/* 伪代码：一次 enter 提交 N 个读请求 */
struct io_uring_sqe *sqe;
for (int i = 0; i < n; i++) {
    sqe = io_uring_get_sqe(&ring);
    io_uring_prep_read(sqe, fd, bufs[i], len, off[i]);
    io_uring_sqe_set_data(sqe, ctx[i]);
}
io_uring_submit(&ring);          /* 内部调用 io_uring_enter */
io_uring_wait_cqe(&ring, &cqe);  /* 有完成事件才进入内核 */
```

这段代码里，N 个读请求只对应一次提交系统调用，完成事件则按需等待；如果应用使用固定文件与固定缓冲区，还可以通过 `io_uring_register` 预注册，配合 `IOSQE_FIXED_FILE` 等标志省掉每次操作的文件查找与页锁定开销。

提交与收割不必成对调用，`io_uring_enter` 可以只提交不等待，也可以在调用时要求等待至少若干个完成事件；用户态还可以直接在共享的 CQ 环上轮询完成而不进入内核，用 CPU 换延迟，这就是应用侧实现忙轮询的方式。

io_uring 还支持链式操作与多镜操作，可以把「打开文件、读取、关闭」用 `IOSQE_IO_LINK` 或 `IOSQE_IO_HARDLINK` 串成一条链，也可以对 socket 使用 multishot recv 一次提交持续接收；这些能力减少了用户态与内核之间的往返，但也让请求生命周期与错误处理更复杂，网络侧的实践可以结合 [[Linux/网络协议栈与套接字/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC|高性能网络编程]] 一起看。

再进一步是 `IORING_SETUP_SQPOLL`，内核为 ring 创建一个轮询线程，用户把 SQE 写进 SQ 后不需要调用 `io_uring_enter` 来提交，内核线程自己会看到新请求；这时提交路径看起来像「零系统调用」，但用户线程仍然要读取 CQ 或等待完成通知。

SQPOLL 的代价是一个持续轮询的内核线程，即使没有请求也会消耗 CPU，直到空闲超时后休眠；它适合提交频率极高、对延迟敏感且有富余 CPU 的服务，不适合请求稀疏或者 CPU 已经饱和的场景，否则省下的系统调用会被轮询成本吃掉。

```bash
$ cat /proc/sys/kernel/io_uring_disabled
0
$ grep -i uring /proc/<pid>/fdinfo/* 2>/dev/null | head -4
```

较新的内核提供了 `kernel.io_uring_disabled` 开关，值为 1 时禁止非特权进程创建 ring，值为 2 时所有进程都不能创建，值为 0 表示不额外限制；容器里准备使用 io_uring 前，先确认节点内核版本、sysctl 与运行时 seccomp profile 是否允许。

io_uring 也不是免费的，建 ring 需要 mmap 与内核资源，完成事件要用户态收割，提交与完成之间要维护内存屏障与所有权，错误处理比同步调用复杂；对低频、同步、单次大 IO 的负载，引入 io_uring 可能比直接 `read` 更慢。

更实际的一点是，异步模型会改变返回错误的时机，提交成功不代表操作成功，完成事件还可能带取消、部分完成或超时结果；代码如果只把原来的同步调用机械地换成 `io_uring_prep_*`，很容易在错误路径上出现资源泄漏或状态不一致。

**批量化真正摊薄的是每次进入内核的固定成本，而拷贝、锁、设备 IO 这些随工作量增长的成本不会因为 io_uring 自动消失。**

## 零系统调用的适用面：DPDK、SPDK 与 XDP

沿着「减少进入内核次数」继续往下走，极端的一端是内核旁路，也就是把网卡或 NVMe 的控制权从内核驱动手里拿走，交给用户态进程直接操作设备队列，这就是 DPDK 与 SPDK 所代表的路线。

DPDK 的做法是通过 VFIO 或 UIO 把网卡的 PCI 配置空间与 DMA 内存映射进用户进程，应用程序使用轮询模式驱动直接从 RX/TX 描述符环收发包，不再依赖中断、NAPI 与 skb，数据包从网卡 DMA 到用户态缓冲区之间没有内核协议栈参与。

```bash
# 大页与设备绑定是 DPDK/SPDK 的常见前置步骤
$ echo 1024 > /sys/kernel/mm/hugepages/hugepages-2048kB/nr_hugepages
$ python3 dpdk-devbind.py --status
$ python3 dpdk-devbind.py --bind=vfio-pci 0000:3b:00.0
```

这几条命令做的是给用户态驱动准备内存与设备，把网卡从内核驱动解绑并交给 `vfio-pci`；在生产上通常还要配置 IOMMU、分配足够的 hugepage、为 DPDK 线程绑定独占核，并用单独的管理网卡保留 SSH 与监控通道。

这种路径的收益在于极致的包处理能力与可预测的延迟，转发、防火墙、负载均衡、NFV 与高频交易数据面都能从中受益；代价是应用必须自己处理协议栈或引入用户态协议栈，且轮询线程会持续占用 CPU，即使没有流量也不会主动休眠。

可观测性也会发生变化，旁路后的流量不再经过内核协议栈，`tcpdump`、`ss`、`netstat` 与 conntrack 都看不到这些连接，排障要依赖 DPDK 自己的统计、pdump 或专用工具；安全隔离、流量治理与多租户能力也需要重新实现。

SPDK 走的是同一条思路，只是对象换成 NVMe SSD，它把 NVMe 控制器的提交队列与完成队列映射到用户态，应用通过轮询完成队列提交读写请求，并用每核一个线程、无锁队列的方式扩展并发；前提是内核驱动不再占用这块盘。

```c
/* SPDK 轮询读写的核心形状：提交后主动轮询 CQ */
spdk_nvme_ns_cmd_read(ns, qpair, buf, lba, 1,
                      spdk_nvme_cpl_cb, ctx);
while (!completed) {
    spdk_nvme_qpair_process_completions(qpair, 0);
}
```

这段代码没有 `read` 或 `io_uring_enter`，提交只是往用户态映射的队列里写一个命令，完成靠轮询 CQ 得知；它适合 KV 存储、NVMe-oF 目标与数据库存储引擎这类追求微秒级延迟且能独占设备的场景，不适合还要挂文件系统的通用服务，存储侧的上下文可以回看 [[Linux/文件系统与存储/08 现代存储技术——NVMe、io_uring 与用户态存储|现代存储技术]]。

SPDK 的设备独占还有一个运维后果，内核看不到被接管的 NVMe，常规的挂载、快照、监控与告警都不再适用；如果业务没有能力维护用户态存储服务与故障恢复流程，使用 SPDK 只会把原本由内核承担的复杂度转移到应用团队。

在 DPDK 与普通应用之间还有一类折中方案，XDP 允许把 eBPF 程序挂到驱动收包路径的早期，在分配 skb 之前完成丢包、转发或重定向；它没有绕过内核，但把处理点提前了，适合 DDoS 清洗、负载均衡与四层转发。

XDP 有三种运行模式，原生模式运行在支持它的驱动里，通用模式在内核网络栈更靠上的位置执行，硬件卸载模式则把程序交给网卡；原生模式性能最好，但依赖驱动支持，通用模式兼容性更广、性能更低，部署前要确认目标网卡与内核的匹配关系。

AF_XDP 则是在 XDP 的基础上把包重定向到用户态的特殊 socket，让应用通过 UMEM 与环形队列收发包，介于内核协议栈与完整 DPDK 之间；它保留了接口与内核控制平面，适合需要部分用户态处理但仍希望共管网卡的服务。

从普通系统调用到 DPDK/SPDK，可以把它看成一条成本与收益递增的光谱，批量调用与 io_uring 改造成本低、能覆盖大多数服务；AF_XDP 适合特定包处理；完整旁路则需要独占硬件、核心与协议栈，只有性能收益能覆盖长期运维成本时才值得。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["普通系统调用<br/>简单但每次陷入"] --> B["批量 writev/sendmmsg<br/>摊薄调用次数"]
    B --> C["vDSO 与 rseq<br/>只读状态用户态完成"]
    C --> D["io_uring<br/>共享队列批量提交"]
    D --> E["AF_XDP 与 XDP<br/>驱动早期处理与 UMEM"]
    E --> F["DPDK 与 SPDK<br/>用户态轮询完整旁路"]

    classDef cost fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef edge fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    class A,B,C,D cost
    class E,F edge
```

如上图所示，越往右走，路径越短、延迟越低，但失去的内核能力也越多；选择位置的关键不是「谁更快」，而是你的业务是否已经触到那条路径的上限，以及是否愿意承担可观测性、安全与运维复杂度。

还有一个现实约束是平台支持，云主机、托管容器与部分虚拟化环境不允许绑定网卡到 VFIO，或者只提供 SR-IOV 虚拟功能与受限队列；在这些环境里 DPDK 未必跑得起来，即使跑起来也可能与平台的监控、迁移与安全策略冲突。

XDP 的收益也要在正确的驱动与模式下才能兑现，通用模式要等包进入协议栈后才执行程序，省下的只是协议栈后续处理；把 XDP 当成 DPDK 的替代品，往往会发现通用模式性能不够、原生模式又受网卡限制，最终还是要按目标机型逐项验证。

在安全容器运行时里，系统调用还可能被用户态内核截获处理，例如 gVisor 自己实现了一套系统调用接口，把应用的系统调用转发到它的 Sentry 中执行；这时「系统调用开销」的模型完全变了，优化方式要按具体运行时重新测量，不能直接套用内核的 vDSO 或 io_uring 结论，相关边界可以结合 [[Linux/KVM虚拟化与沙箱/07 Kata、嵌套虚拟化与迁移能力约束|Kata 与嵌套虚拟化]] 理解。

**零系统调用的收益曲线在跨过批量化与 io_uring 之后迅速变平，继续走向完整旁路，付出的是内核全部控制能力的租金。**

## 优先级、边界与反例

讲完这些手段，最后要回到工程上最现实的问题，也就是什么时候值得动系统调用优化、什么时候应该先处理别的瓶颈，以及哪些边界不能为了性能越过。

我的判断顺序通常是先确认系统调用在总 CPU 中的占比，再看这些调用是不是来自可合并的 IO 或可以缓存的数据，最后才考虑 vDSO、seccomp 与 io_uring 这些机制层面的改动；如果 `perf` 显示绝大部分时间花在锁等待、GC、下游 RPC 或磁盘 IO 上，系统调用优化大概率排不上优先级。

高频 `futex` 是最容易误判的例子，它往往说明锁竞争激烈或临界区太长，而不是内核系统调用本身慢；真正该做的是减少共享状态、缩短临界区或换无锁结构，而不是想办法少调 `futex`。

高频 `epoll_wait` 也要看原因，如果它每次只返回几个事件却每秒返回几万次，可能是超时过短、定时器轮询或事件合并不足；用 `timerfd`、边缘触发与批量事件把唤醒次数降下来，比单纯优化 `epoll_wait` 的内核路径更有效。

高频 `read`、`write` 是小包或逐行写入的典型信号，`writev`、`sendmmsg`、用户态缓冲与批量刷盘能立刻减少调用次数；而高频 `clock_gettime` 则要先确认 vDSO 是否生效、是否用了不支持的时钟类型，再考虑降低调用频率。

```bash
$ perf report --stdio -i perf.data --sort comm,dso | head -12
$ perf trace -s -p 12345 sleep 5 | head -20
$ grep -E '^TcpExt|^IpExt' /proc/net/netstat | head -2
```

上面这类汇总把调用类型、耗时与进程放在一起，能帮助判断优化方向是减少次数、减少拷贝还是换模型；不要仅凭某一个工具的单次输出下结论，多个口径互相印证才可靠。

反过来，如果 `perf` 显示系统调用本身只占很小比例，却为了追求「零系统调用」上了 DPDK，那么你很可能把团队带进一个难以维护的深坑；性能优化要先证明瓶颈存在，再选择足够简单的手段。

安全边界也要单独说清楚，多租户宿主机上关闭 seccomp 换来的那点吞吐，可能远低于一次内核提权漏洞的损失；更好的做法是使用 `RuntimeDefault` 或最小白名单，把 `USER_NOTIF`、`TRACE` 留在低频调用上，并在测试环境测量开销。

但 seccomp 也不是万能盾牌，它看不到指针内容、不理解文件路径的语义，不能替代 LSM 的细粒度策略；当需要路径级的访问控制时，应该用更合适的机制，而不是把大量系统调用交给 `USER_NOTIF` 做代理，否则延迟与复杂性都会上升。

容器性能对比里最常见的坑，是拿裸机数字与容器内数字直接相减，然后把差异归给 seccomp；实际上命名空间切换、overlay 文件系统、veth 网络、cgroup 配额与运行时 shim 都在贡献开销，只有控制运行时并只切换 profile，才能把 seccomp 的贡献分离出来。

io_uring 的边界同样值得重复，它依赖内核版本与平台策略，部分发行版默认限制普通用户使用，容器 seccomp profile 也可能拦截相关系统调用；旧内核或受限环境下，成熟的批量系统调用方案往往更稳，升级内核与运行时策略应该与代码改造一起规划。

另外，io_uring 的异步完成模型会改变错误处理与资源生命周期，文件描述符、缓冲区与用户态对象的回收时机都要重新设计；如果只是把同步代码机械地改成 SQPOLL，很容易引入内存泄漏、竞态或难以复现的超时问题。

vDSO 也有边界，它只能提供只读查询，无法替代文件系统或网络 IO；`getrandom` 的 vDSO 需要 6.11 以上内核与相应 libc 支持，`clock_gettime` 的某些时钟类型始终走系统调用；更重要的是，vDSO 调用不经过 seccomp 过滤，因为它根本没有进入内核，安全策略不能假设所有时间查询都会被审计。

性能测量本身也要防止伪影，微基准里的循环调用会被编译器优化、分支预测与缓存热态显著影响，跑出来的每调用纳秒数往往比真实业务里的低；要得到可信结论，用例里应混入真实的内存访问、数据结构与并发，或者直接用生产流量做 A/B。

优化收益是递减的，先把每条日志一次 `write` 改成批量，可能把调用次数降一到两个数量级；再上 io_uring 可能只再降几个百分点；再往 DPDK 走，改造与运维成本会成倍增加而收益更小；先做低成本高收益的一层，比一步到位更可靠。

如果非要给出一条落地顺序，我会建议先用 `perf` 与火焰图确认瓶颈在系统调用边界，再用 `strace` 或 `bpftrace` 找出高频调用类型与调用栈；优先用缓存、批量与事件合并降低次数；确认 vDSO 生效；检查 seccomp profile 是否把 `TRACE`、`USER_NOTIF` 放到了热路径；最后才评估 io_uring 与用户态协议栈。

```bash
# 一条从计数到调用栈的排查路径示意
$ perf stat -e raw_syscalls:sys_enter,cycles -p <pid> sleep 10
$ sudo bpftrace -e 'tracepoint:syscalls:sys_enter_* { @[probe] = count(); }'
$ strace -c -f -p <pid>
$ perf trace -s -p <pid> sleep 5
```

这四条命令覆盖了从总量、分类到调用栈的不同层次，先用开销小的 `perf stat` 判断系统调用是否值得优化，再用 `bpftrace` 或 `strace` 找高频类型，最后针对具体调用检查代码路径与数据流，效率通常比一上来就全量追踪高得多。

每一步都要有回滚与对照，尤其是修改 seccomp profile、启用 io_uring 或调整内核参数时，测试环境要通过与生产相同的运行时与内核版本验证；不要在没有对照实验的情况下，把微基准的改善当成线上延迟的改善。

还有一个经常被忽略的边界是容器编排平台的安全策略，Kubernetes 的 Pod Security 与运行时策略可能限制 `Unconfined`、宿主网络、特权容器与 seccomp 配置，应用团队即使测得某条优化路径有效，也要确认它符合集群的准入策略与租户隔离要求。

容量规划时还要把运行时的安全策略与升级节奏算进去，内核升级可能改变 seccomp 对新系统调用的处理、vDSO 的支持范围与 io_uring 的限制；把策略版本与应用版本一起管理，比在单台机器上手工放行更可靠。

此外，关闭 KPTI 之类的做法虽然在受影响的机器上能恢复一部分系统调用性能，但那是在重新暴露 Meltdown 风险；只有在完全可信、无多租户、无不可信代码执行的专用机器上才可以讨论，并且应当作为显式风险决策记录下来，而不是当成通用调优项。

**系统调用优化的核心不是追求「零」，而是用可测量的成本换取确定的收益。**

## 总结

在今天这篇文章中，我为你详细讲解了系统调用的固定成本、vDSO 与 VVAR 的实现、seccomp-BPF 的过滤路径与动作语义、批量与 io_uring 的优化方式，以及 DPDK、SPDK 与 XDP 所代表的零系统调用边界。我们先区分了特权级切换、系统调用与上下文切换，沿着 x86-64 的 `syscall` 入口、KPTI、安全缓解与微基准测量，确认了系统调用成本必须按机型实测；接着拆开 vDSO 的 `[vdso]` 与 `[vvar]` 映射、顺序锁读取与 `rdtsc` 换算，理解了它为什么只适合无副作用的只读查询；然后走入 seccomp 的过滤器链、动作优先级与 libseccomp 的组织方式，纠正了「容器慢 50% 都是 seccomp」这类归因错误；最后把批处理、缓存、rseq、io_uring 与内核旁路方案放在同一条成本光谱上，说明了各自能省什么、不能省什么，而这些改变最终都要用目标机型上的测量来确认是否真的落在业务延迟或吞吐上。

**系统调用是用户态与内核态之间必须支付的过路费，优化要做的是减少、合并与测量，而不是寻找完全免费的捷径。**

在下一篇文章中，我们会把视角放到更宏观的测量方法上，进入 [[Linux/性能工程/10 基准测试方法论——JMH 与系统级 benchmark 的陷阱|基准测试方法论]]，看看微基准、JMH、系统级压测与生产观测之间的偏差，以及为什么很多「提升几倍」的结论在真实负载下会消失。

## 参考资料

1. Linux Kernel Documentation, *The Linux x86-64 vDSO*（`[vdso]`、VVAR 与时钟源）: https://docs.kernel.org/arch/x86/vdso.html
2. Linux Kernel Documentation, *Seccomp BPF*（过滤器、`seccomp_data` 与返回动作）: https://docs.kernel.org/userspace-api/seccomp_filter.html
3. Linux man-pages, *seccomp(2)*、*syscall(2)*、*clock_gettime(2)*、*io_uring_setup(2)*、*io_uring_enter(2)*: https://man7.org/linux/man-pages/
4. Jens Axboe, *Efficient IO with io_uring*: https://kernel.dk/io_uring.pdf
5. DPDK Documentation, *Data Plane Development Kit*: https://doc.dpdk.org/
6. SPDK Documentation, *Storage Performance Development Kit*: https://spdk.io/doc/
7. Jann Horn, *seccomp(2) 手册关于架构校验与 x32 ABI 的说明*, man-pages 邮件列表: https://lkml.iu.edu/hypermail/linux/kernel/1503.2/00866.html
8. Brendan Gregg, *Systems Performance*, 2nd Edition, Chapter 5 "Applications", Addison-Wesley, 2020.
