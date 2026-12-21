---
title: "02 性能观测体系——Counters、Tracing、Profiling 与 proc、ftrace、strace"
date: 2026-12-21
tags: [Linux, 性能优化, 可观测性, 内核]
keywords: [Counters, Tracing, Profiling, /proc, sysctl, perf, PMC, perf_event_open, ftrace, tracepoint, function_graph, trigger, strace, ptrace, 环形缓冲区, 采样]
aliases: [性能观测体系, Linux 性能观测, Counters Tracing Profiling, proc 与 ftrace]
---

# 02 性能观测体系——Counters、Tracing、Profiling 与 proc、ftrace、strace

**摘要：**

在上一篇文章里，我们沿着延迟、吞吐与资源饱和这条主线，建立了性能工程的问题框架，也知道了「先确定系统是否饱和，再追问时间花在哪里」这条基本路径。不过框架只告诉你要问什么问题，真正把答案从内核里取出来，还需要一整套观测工具。今天这篇文章，我为你梳理 Linux 性能观测的三层模型：Counters、Tracing 与 Profiling，并沿着这三个层次依次拆开 /proc 与 sysctl 的账本接口、perf 基于 PMC 的采样机制、ftrace 与 tracepoint 的事件追踪，以及 strace 背后的 ptrace 开销。我们会看到，/proc 为什么几乎免费却只有总量、perf 为什么用采样换取可接受的固定开销、ftrace 为什么在内核里过滤事件，以及 strace 为什么会把系统调用密集的服务拖慢一个数量级。最后，我会给出一套从计数器到追踪器、再到生产安全边界的选型框架，说明这些工具之间的选择依据，让你在面对一台出问题的机器时，知道先敲哪个命令、后查哪一层、什么时候必须换工具。

## 观测的三层模型：Counters、Tracing 与 Profiling

在上一篇文章中，我为你详细讲解了 [[Linux/性能工程/01 性能工程的本质——延迟、吞吐与资源饱和的三角|性能工程的本质]]，我们用延迟、吞吐与资源饱和度这三个坐标，把「系统变慢了」这类模糊描述拆成了可以被度量的问题，也留下了几个必须回答的追问：问题是否存在、瓶颈落在哪一层、时间到底花在了谁身上。

而在今天这篇文章中，我们就来看 Linux 内核究竟提供了哪些观测手段，以及这些手段各自能回答什么、又必须为此付出多少代价，因为只有在理解了工具的机制之后，你才能判断手里的输出是结论还是错觉。

当你面对一台 P99 延迟突然抬升的服务器时，最先要做的判断并不是「用哪个命令」，而是「我需要的是哪一种信息」：系统总体上有没有异常、异常集中在哪段代码、还是某一次事件到底经历了什么。

这三种问题对应的，正是 Brendan Gregg 在《Systems Performance》里归纳的三种观测范式：Counters（计数器）、Tracing（追踪）与 Profiling（采样剖析），它们并不是三套互相替代的工具，而是三种不同的信息压缩方式。

Counters 的做法最省力：内核在运行过程中本来就要维护上下文切换次数、页面分配次数、块设备完成数这类统计量，用户态只需要在某个时刻把数字读出来，再与上一次读数做差，就得到了这段时间内的速率。

因为计数发生在内核原本就要执行的自增语句上，观测者几乎不进入测量路径，所以它几乎没有额外开销，这也是 vmstat、sar、iostat 这类工具能够在生产环境里长期运行的根本原因。

不过 Counters 的局限也同样明显：它只记录「累计发生了多少次」，不记录「每一次发生在什么时刻、由谁触发、耗时多少」，因此它能告诉你系统发烧了，却告诉不了你是哪里发炎。

Tracing 走的是另一条路，它把每一个感兴趣的事件都变成一条带有时间戳、PID、CPU 与参数的事件记录，写进内核的环形缓冲区，再由用户态工具读取和解析，perf trace、ftrace 与 strace 都属于这个思路。

逐事件记录的好处是精确，坏处是开销与事件率成正比：一个每秒十万次 I/O 的系统，如果你把每次 I/O 的完整信息都搬到用户态，光数据拷贝和上下文切换就足以改变被测系统本身的行为。

Profiling 夹在两者之间，它不记录每个事件，而是以固定频率采样当前 CPU 上正在执行的指令地址与调用栈，再用统计方法推断整体分布，perf record 与 perf top 就是最典型的采样剖析工具。

用采样代替全量记录，让开销从「随事件率线性增长」变成「由采样频率决定」，99Hz 的采样在系统负载翻倍时仍然只产生 99 次每秒的中断，这就是它能在生产环境长期使用的原因。

但采样也意味着误差：一个执行时间只有几微秒的热函数，可能在 10 毫秒一次的采样间隔里一次都没有被抽中，所以采样结果适合看大数分布，不适合给单个短函数下绝对定论。

把这三层画在一起，你就能看到它们各自占据的位置：从计数到追踪，粒度越来越细、开销越来越高；从追踪到采样，记录方式从精确转为统计，但覆盖范围可以持续更久。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    Q["系统变慢：先问哪一种信息"] --> C["Counters：有没有问题"]
    Q --> P["Profiling：问题在哪段代码"]
    Q --> T["Tracing：这一次为什么慢"]
    C --> C1["/proc、sysctl、vmstat、sar、iostat<br/>累计计数、速率、总量"]
    P --> P1["perf record、perf top<br/>PMC 溢出采样、统计推断"]
    T --> T1["ftrace、perf trace、strace<br/>逐事件记录、精确参数"]
    C1 -->|"粒度粗、开销近零"| C2["回答是否异常与哪个资源维度"]
    P1 -->|"开销固定、带采样误差"| P2["回答热点函数与调用栈分布"]
    T1 -->|"开销随事件率增长"| T2["回答单次事件序列与精确延迟"]

    classDef layer fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef tool fill:#6272a4,stroke:#8be9fd,color:#f8f8f2
    classDef ans fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class Q,C,P,T layer
    class C1,P1,T1 tool
    class C2,P2,T2 ans
```

如上图所示，三层工具并不是一条必须逐级走完的流水线，而是一个由粗到细的漏斗：先用计数器确定「有没有问题、问题在哪个资源维度」，再用采样把范围缩到「哪段代码」，最后才用追踪回答「这一次调用为什么慢」。

需要明确的是，这条漏斗背后的真正约束是一个不可能三角：精度、开销与覆盖范围无法同时最大化，任何观测工具都必须在这三者之间做取舍。

这里说的覆盖范围，既包括「能观测多少种资源与事件」，也包括「能连续观测多长时间」：计数器可以一整年不停地采，追踪器通常只能在故障窗口里开几分钟，采样器则介于两者之间，能连续运行但精度有限。

观测这件事本身也会改变系统：每一次采样中断都会打乱缓存与流水线，每一次事件记录都会占用环形缓冲区并消耗 CPU，所以严格来说不存在「完全无侵入」的线上观测，工程师能做的是把侵入控制在可解释的范围内。

**观测工具的精度、开销与覆盖范围，三者不可兼得。** 你在选择工具时付出的每一分开销，都是在用系统的真实运行时间换取信息，而一个合格的性能工程师首先要学会的，就是知道自己正在做这笔交易。

**Counters 能回答「有没有问题」，却回答不了「问题出在哪里」。** 正因为如此，计数器发现问题之后，我们才需要进入下一层，看看 perf 是如何用采样来定位代码热点的；但在那之前，先把最便宜的计数器这一层彻底看透，仍然是最划算的功课。

## /proc 与 sysctl：内核账本为什么几乎免费

讲完三层模型，我们从最便宜的一层开始，也就是 Counters，而 Linux 把这本账本主要挂在 /proc 这个虚拟文件系统里。

/proc 是一个伪文件系统（pseudo-filesystem），它不对应磁盘上的任何文件，目录项由内核在内存里临时构造，文件内容则是在你调用 read() 的那一刻，由 proc 模块从各个子系统的数据结构里现场格式化出来的文本。

这种设计的美妙之处在于，它把「读取内核状态」降级成了「读一个普通文件」：cat、grep、awk 与 Python 的 open() 都能直接消费 /proc，不需要链接任何内核库，也不需要掌握新的系统调用。

**/proc 不是一块磁盘上的目录，而是内核在每次 read() 时现场生成的一份视图。** 理解了这一点，你就能明白为什么它的读取成本取决于生成内容的复杂度，也就能理解为什么不该在高频循环里反复读取一个需要遍历大量对象的 /proc 文件。

/proc 下的文件大致分成两类：一类是系统级视图，例如 /proc/stat、/proc/meminfo、/proc/vmstat、/proc/diskstats 与 /proc/net/dev；另一类是进程级视图，每个运行中的进程对应一个以 PID 命名的目录。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    U["用户态：cat /proc/stat 或 vmstat"] -->|"read() 系统调用"| VFS["VFS 与 procfs 文件操作"]
    VFS -->|"调用注册的读回调"| GEN["proc 读回调：遍历内核数据结构"]
    GEN --> S1["/proc/stat：调度与 CPU 时间"]
    GEN --> S2["/proc/meminfo：内存与页缓存"]
    GEN --> S3["/proc/diskstats：块设备计数"]
    GEN --> S4["/proc/PID：task_struct 与 mm"]
    S1 --> BUF["临时格式化到用户缓冲区"]
    S2 --> BUF
    S3 --> BUF
    S4 --> BUF
    BUF --> OUT["文本输出：无磁盘 I/O、无专用 API"]

    classDef user fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef kernel fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef data fill:#6272a4,stroke:#8be9fd,color:#f8f8f2
    classDef out fill:#ff79c6,stroke:#ff79c6,color:#282a36
    class U,OUT user
    class VFS,GEN kernel
    class S1,S2,S3,S4 data
    class BUF out
```

如上图所示，当你在用户态执行 cat /proc/stat 时，这次 read() 会进入 proc 文件系统注册的读回调，回调再遍历内核里的统计数据并写入你提供的缓冲区，整个过程没有磁盘 I/O，也没有专门的内核 API。

我们先用 /proc/stat 建立起读计数器的习惯：它第一行 cpu 后面的十个数字，依次是 user、nice、system、idle、iowait、irq、softirq、steal、guest 与 guest_nice 的累计时间，单位是 USER_HZ，绝大多数系统上等于 1/100 秒。

```bash
$ head -2 /proc/stat
cpu  33589978 1032 19238457 89823456 2348923 0 456782 0 0 0
cpu0 8397494 258 4809614 22455864 587230 0 114195 0 0 0

# 把两次读数做差，估算 1 秒内各状态的占比
$ awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat > /tmp/stat1
$ sleep 1
$ awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat > /tmp/stat2
$ paste /tmp/stat1 /tmp/stat2 | awk '{t=0; for(i=1;i<=8;i++){d[i]=$(i+8)-$i; t+=d[i]} printf "user=%.1f%% sys=%.1f%% idle=%.1f%% iowait=%.1f%%\n", 100*d[1]/t, 100*d[3]/t, 100*d[4]/t, 100*d[5]/t}'
```

上面这段脚本只做两件事：在相隔一秒的两个时刻读取 /proc/stat 的 cpu 行，然后把两行对应字段做差并除以总时间，得到各状态的占比，其中 user 与 sys 的比值能帮你判断时间更多花在应用逻辑还是内核路径上。

除了 /proc/stat，系统级计数器还有几个常被忽略的入口：/proc/vmstat 记录页面分配、回收、swap 与缺页等事件的累计次数，/proc/net/dev 给出每个网络接口的收发包与丢包计数，/proc/interrupts 则列出每个 CPU 上各条中断线的触发次数。

```bash
$ grep -E '^(pgfault|pgmajfault|pgsteal_kswapd|pgscan_kswapd|pswpin|pswpout) ' /proc/vmstat
pgfault 918273645
pgmajfault 1234567
pgsteal_kswapd 892341
pgscan_kswapd 1023411
pswpin 0
pswpout 0

$ cat /proc/net/dev | awk 'NR>2 {print $1, "rx_bytes="$2, "rx_drop="$5, "tx_bytes="$10, "tx_drop="$13}'
eth0: rx_bytes=8823412345 rx_drop=0 tx_bytes=1298347123 tx_drop=12
```

上面这组输出里，pgfault 是页面错误的总次数，pgmajfault 是需要访问磁盘才能补齐的主缺页次数，pgsteal_kswapd 与 pgscan_kswapd 反映后台回收线程扫描与回收的页面量，pswpin 与 pswpout 则是换入换出的页数，而 `/proc/net/dev` 里的 drop 计数能帮你判断丢包发生在收包侧还是发包侧。

读这些计数器时，最重要的是区分「累计值」与「速率」以及「瞬时值」与「平均值」：内核导出的绝大多数 procfs 数字是自启动以来的累计值，需要你自己做差得到速率，而 /proc/meminfo 里的很多字段是采样时刻的瞬时值，直接拿两次读数的差去做判断会得到毫无意义的结论。

这里最容易被误读的是 iowait，它的定义是「CPU 处于 idle 状态且系统中有未完成的 I/O 请求」的时间，它衡量的是「CPU 因为等 I/O 而闲着」，而不是「I/O 请求等了多久」，因此它既不是 I/O 延迟，也不是 I/O 负载。

一个反例足以说明问题：如果系统里的计算任务已经吃满所有 CPU，即使磁盘慢得离谱，iowait 也会接近零，因为根本没有空闲 CPU 可以计入 iowait；反过来，如果 CPU 大量空闲而 I/O 请求密集，iowait 就会很高，但磁盘可能一点也不慢。

所以判断 I/O 瓶颈应该回到 /proc/diskstats 与它的封装工具 iostat，去读每个设备的完成次数、累计耗时与队列深度，而不是盯着 /proc/stat 里的 iowait 猜故事。

```bash
$ cat /proc/diskstats | awk '$3 ~ /^(sda|nvme0n1)$/ {print $3, "reads="$4, "read_ms="$7, "writes="$8, "write_ms="$11, "inflight="$12, "io_ms="$13, "weighted_ms="$14}'
sda reads=187234 read_ms=932114 writes=1298321 write_ms=8543402 inflight=2 io_ms=7410233 weighted_ms=9023114
nvme0n1 reads=9218334 read_ms=1832201 writes=42918233 write_ms=14231102 inflight=0 io_ms=12831100 weighted_ms=15478903

$ iostat -x 1 2 | sed -n '1,8p'
Device            r/s     rkB/s   rrqm/s   w/s     wkB/s  aqu-sz  areq-sz  await  %util
sda             12.00   480.00     0.00  240.00  9600.00    1.20   40.00   6.42   18.00
nvme0n1         80.00  5120.00     0.00  512.00 20480.00    0.35    8.00   1.02    9.00
```

/proc/diskstats 的每一行对应一个块设备，关键字段包括读完成次数、读扇区数、读累计耗时（毫秒）、写完成次数、写扇区数、写累计耗时、当前在途 I/O 数与加权耗时，其中加权耗时等于队列深度在时间上的积分。

iostat 就是用这些原始计数做折算：读写累计耗时除以对应完成次数得到平均读写延迟方面的 await，加权耗时的增量除以采样间隔得到平均队列长度 aqu-sz，而扇区数乘以 512 再除以完成次数则给出平均请求大小，理解了这些字段，你在容器或最小化系统里没有 iostat 时也能直接看原始文件。

/proc/meminfo 则是另一个例子，它的字段看起来直白，口径却藏着不少陷阱：MemFree 只表示完全没被使用的内存，而 Linux 会主动拿空闲内存做文件缓存，所以健康机器的 MemFree 本来就很低，真正用于容量判断的是 Linux 3.14 引入的 MemAvailable。

```bash
$ grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|Shmem|Dirty|Writeback|Slab|SReclaimable):' /proc/meminfo
MemTotal:       131072000 kB
MemFree:         1153436 kB
MemAvailable:   122342016 kB
Buffers:           12000 kB
Cached:         118903824 kB
Shmem:           2048000 kB
Dirty:            812544 kB
Writeback:            64 kB
Slab:            4021888 kB
SReclaimable:    1892416 kB
```

这段输出里最值得对照的是 MemFree 与 MemAvailable 的巨大差距，后者把可回收的 Page Cache 与可回收 slab 也估算进去，因此才是「还能给新进程多少内存」的近似答案，而 Cached 里混着 tmpfs 与共享内存占用的 Shmem，它们没有磁盘副本，不能像普通文件缓存那样随时丢弃。

关于 Page Cache、脏页水位与内存回收的完整机制，我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 与 [[Linux/内存管理/09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链|内存观测与调优]] 两篇里已经详细拆过，这里你只需要记住：读计数器之前先问清楚这个数字属于哪一层，比背住字段名重要得多。

进程级的计数器藏在 /proc/<pid> 目录里，最常用的是 /proc/<pid>/stat 与 /proc/<pid>/status，前者里的第 14、15 字段分别是用户态与内核态 CPU 时间，第 20 字段是线程数，后者则给出自愿与非自愿上下文切换次数。

```bash
$ awk '{print "utime="$14, "stime="$15, "threads="$20}' /proc/1234/stat
utime=8432 stime=1291 threads=48
$ grep -E 'voluntary_ctxt_switches|nonvoluntary_ctxt_switches' /proc/1234/status
voluntary_ctxt_switches:        91234
nonvoluntary_ctxt_switches:     1876
```

需要注意的是，上下文切换次数并不在 /proc/<pid>/stat 里，而是在 /proc/<pid>/status 或 /proc/<pid>/sched 中，很多人照着旧资料去取 stat 的第 20 字段当切换次数，结果读到的是线程数，这类字段错位是直接解析 procfs 时最常见的坑。

进程级计数器不止这两个文件：/proc/<pid>/smaps 与 /proc/<pid>/smaps_rollup 会逐个映射区展示 RSS、PSS 以及匿名页与文件页的分布，适合定位「内存到底长在哪一段映射上」；/proc/<pid>/sched 则给出调度器视角下的统计，包括运行时间、等待时间与迁移次数。

/proc/<pid>/io 里的 rchar 与 wchar 统计的是系统调用读写的总字节数，包含命中页缓存的部分，而 read_bytes 与 write_bytes 只统计真正提交到块设备的量，两者对不上时往往说明缓存吸收了大部分流量；/proc/<pid>/stack 则给出进程当前的内核栈快照，需要 root 或相应权限，常被用来做「穷人的采样器」。

所谓「穷人的采样器」，就是在一个循环里每隔几十毫秒读取一次 /proc/<pid>/stack，把多次内核栈快照聚合起来看进程阻塞在哪些路径上，这种办法不需要 perf 或 eBPF 工具，代价是采样精度低、读一次栈的成本不低，而且内核栈可能包含地址而非符号，需要额外做符号化。

最后来看 /proc/sys 与 sysctl，这是 /proc 里可写的那一部分，用户通过向文件写入文本或执行 sysctl -w 来动态修改内核参数，而要让参数在重启后继续生效，则需要写入 /etc/sysctl.conf 或 /etc/sysctl.d/ 下的配置文件。

```bash
$ sysctl vm.swappiness vm.dirty_background_ratio net.core.somaxconn
vm.swappiness = 60
vm.dirty_background_ratio = 10
net.core.somaxconn = 4096

$ sysctl -w net.core.somaxconn=8192
net.core.somaxconn = 8192
$ echo 'net.core.somaxconn = 8192' > /etc/sysctl.d/90-observability.conf
```

这些参数里有一部分是按命名空间隔离的，例如 net.ipv4.* 在容器自己的 network namespace 里可以独立设置，而 vm.swappiness、vm.dirty_ratio 这类内存参数是全局的，容器里通常只能读到宿主的值却改不了，所以在容器里调参前先确认参数的作用域，否则很容易出现以为改了其实没生效的情况。

还要注意 /proc/sys 的挂载方式：容器运行时通常把 /proc/sys 以只读方式挂载，即便某个参数在逻辑上属于该容器所在的命名空间，运行中也只能通过 privileged 容器或创建时的 sysctl 配置来设定，这正是「运行中动态修改」与「声明式配置」之间的边界。

持久化参数时也要留意加载顺序：/etc/sysctl.d/ 下的文件按文件名排序加载，后加载的配置会覆盖先加载的，排查「明明改了却没生效」时，先看当前值，再检查各个配置文件中是否有同名键，最后才去怀疑内核不支持这个参数。

**调参的前提是观测，而不是抄一份 sysctl 配置文件。** 以 somaxconn 为例，实际的 listen 队列长度是应用传入的 backlog 与内核 somaxconn 两者中的较小值，只改内核或只改应用都没有用，而旧内核默认值是 128、Linux 5.4 之后默认提到了 4096，不了解版本差异就照搬别人的配置，往往会改出一个看似合理却完全无效的值。

再比如 tcp_tw_reuse 只对开启了时间戳的主动发起连接起作用，它缓解的是客户端端口耗尽问题，而不是让服务端 accept 更快；vm.swappiness 设为 0 也不等于禁用 swap，内存极端紧张时内核仍然会换出，关于这些边界，后面讲网络与内存的文章还会展开。

Counters 这一层的边界在于「只有总量与速率」，它能告诉你系统整体上出了什么问题，却无法告诉你哪一次调用慢、慢在哪个函数，而且直接解析 procfs 文本还面临字段顺序与版本差异的问题，所以它适合作为第一站，不适合作为终点。

## perf 与 PMC：用采样换覆盖面积

计数器回答了「有没有问题」，但当问题落到 CPU 上，你还需要知道「CPU 时间花在了哪段代码」，这就是 Profiling 的战场，而 perf 是 Linux 上最重要的采样剖析工具。

perf 的源码位于内核源码树的 tools/perf/ 目录，用户态的 perf 命令通过 perf_event_open() 系统调用与内核的 perf 子系统交互，它既能做采样剖析，也能基于 tracepoint 做事件追踪，但最能体现其价值的仍然是基于硬件计数器的采样剖析。

perf 能观测的事件大致分为三类：硬件事件来自 CPU 内置的 PMC，软件事件由内核维护（例如 task-clock、context-switches、page-faults），tracepoint 则是内核预先埋好的静态事件点，三类事件都经由 perf_event_open() 配置并写入同一个环形缓冲区。

PMC（Performance Monitoring Counter，性能监控计数器）是现代 CPU 内置的硬件寄存器，一颗典型的 x86 CPU 通常只有几个可编程的通用计数器，能分别统计执行的指令数、发生的缓存未命中、分支预测失败等微架构事件，计数器溢出时还可以触发中断。

为什么纯软件工具看不到这些信息？因为软件能告诉你「哪条指令在执行」，却看不到这条指令因为缓存未命中而在流水线里停顿了多久，只有硬件计数器能把这层微架构行为暴露出来，让性能分析从代码级下探到微架构级。

perf stat 是最直接的入口：它把一组 PMC 事件绑定到目标命令上，命令结束后打印累计计数与派生比例，适合回答「这段代码到底是计算密集还是内存密集」这类问题。

```bash
$ perf stat -e cycles,instructions,cache-references,cache-misses,branch-misses -- ./my_app
 Performance counter stats for './my_app':

     1,234,567,890      cycles
       890,123,456      instructions          #    0.72  insn per cycle
        12,345,678      cache-references
         1,234,567      cache-misses          #   10.00% of all cache refs
           567,890      branch-misses         #    1.20% of all branches

       0.412345678 seconds time elapsed
```

上面输出里最常用的是 IPC 与两个失效率：IPC 等于 instructions 除以 cycles，代表每个周期真正退休了多少指令，现代超标量 CPU 理论值可以到 4 以上，实际值低往往意味着缓存未命中、分支预测失败或指令依赖停顿。

需要明确的是，IPC 与失效率没有放之四海而皆准的健康阈值：内存密集型数据库的 IPC 天然偏低，因为它的大部分时间花在等待内存访问上，而充分向量化、缓存友好的计算内核 IPC 会高得多，判断好坏必须结合工作负载类型，而不是背一个「IPC 小于 0.5 就不健康」的口诀。

另一个容易踩的坑是多路复用（multiplexing）：CPU 的 PMC 寄存器数量有限，当你同时要求统计的事件多于可用计数器时，内核会让多个事件分时占用计数器，再按运行时间比例折算计数，perf stat 会在事件后面给出类似 `[30.00%]` 的标注，标注的百分比越低，折算误差越大。

```bash
$ perf stat -e cycles,instructions,cache-misses,branch-misses,L1-dcache-load-misses -- ./my_app
     1,234,567,890      cycles                    [ 75.00% ]
       890,123,456      instructions              [ 75.00% ]
         ...
```

这段输出提醒你，当你一口气指定了四五个以上硬件事件时，先看方括号里的百分比是否接近 100%，如果每个事件都只被统计了三四成的时间，那么算出来的 IPC 或失效率只是被缩放后的估算值，必要时减少事件数量、分多次测量会更可靠。

perf stat 并不只支持硬件事件，它也支持软件事件与针对已有进程的统计：`-p` 绑定某个 PID，`-a` 统计全系统，`-r` 重复多次取离散程度，而 task-clock、context-switches、cpu-migrations 与 page-faults 这些软件事件不依赖 PMU，在虚拟机里通常也能正常工作。

```bash
# 统计指定进程 5 秒内的软件事件
$ perf stat -p 1234 -e task-clock,context-switches,cpu-migrations,page-faults -- sleep 5

# 只统计用户态指令与分支，减少内核态噪声
$ perf stat -e cycles:u,instructions:u,branch-misses:u -- ./my_app
```

上面命令里 `:u` 与 `:k` 分别是用户态与内核态过滤器，前者能把内核路径的噪声排除掉，让热点更贴近应用代码；task-clock 给出任务消耗的 CPU 时间（毫秒），context-switches 与 cpu-migrations 则能提示调度与迁移是否频繁，这些指标在 PMC 不可用的云主机上尤其有用。

PMC 的另一个用法是让计数器溢出时触发中断，这就是采样：perf record 把 cycles 或 task-clock 配置成每经过若干周期或微秒溢出一次，溢出时触发 PMI（Performance Monitoring Interrupt），内核在中断上下文抓取当前指令指针与调用栈，写入 per-CPU 环形缓冲区。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as perf record 用户态
    participant K as 内核 perf 子系统
    participant P as CPU 与 PMC 硬件
    participant T as 目标进程
    U->>K: perf_event_open()：配置事件、采样周期与 pid/cpu
    K->>P: 编程 PMC，设置溢出阈值
    P-->>T: 目标进程继续执行，计数器持续递增
    P->>P: 计数器溢出，触发 PMI 中断
    P->>K: 进入中断处理，保存现场
    K->>K: 抓取 IP 与调用栈，写入 per-CPU ring buffer
    K-->>U: 用户态 mmap 读取环形缓冲区
    U->>U: 聚合后保存为 perf.data，供 perf report 分析
```

如上图所示，perf record 并不是在用户态轮询目标进程，而是先在 perf_event_open() 里把采样事件与溢出阈值交给内核，之后每一次采样都由硬件中断驱动，用户态只在采集开始前建立 mmap 映射、结束时读取环形缓冲区里的样本。

有了这个机制，perf record 的用法就很直观了：指定采样频率、是否采集调用栈、采样范围是全系统还是某个进程，然后让目标跑一段时间，再把结果保存下来用 perf report 离线分析。

```bash
# 全系统采样 10 秒，99Hz，采集调用栈
$ sudo perf record -F 99 -ag -- sleep 10
[ perf record: Woken up 25 times to write data ]
[ perf record: Captured and wrote 6.312 MB perf.data (15423 samples) ]

$ sudo perf report --stdio --no-children | head -20
# 折叠调用栈并生成火焰图
$ sudo perf script | ./stackcollapse-perf.pl > out.folded
$ ./flamegraph.pl out.folded > flame.svg
```

这段命令里 `-F 99` 指定采样频率，`-a` 表示采集所有 CPU，`-g` 表示采集调用栈，`--no-children` 让报告只按函数自身开销排序，避免把调度者函数的包含开销误当成热点；把 perf script 的输出交给 FlameGraph 工具折叠后，就能得到一张以宽度表示 CPU 占比、以便于横向对比的火焰图。

与采集离线数据相对的，是 perf top 提供的实时热点视图：它以默认频率采样全系统或某个进程，滚动显示每个符号占用的采样比例，适合你在终端里快速确认「此刻 CPU 在忙什么」，但它不保留历史，问题过去之后就看不到了。

```bash
$ sudo perf top -p 1234 -e cycles:u
   PerfTop:    1234 irqs/sec  kernel: 0.0%  exact: 100.0% [cycles:u]
    12.34%  my_app  libc.so.6  [.] __memcpy_avx_unaligned
     8.21%  my_app  my_app     [.] process_record
     5.67%  my_app  libc.so.6  [.] malloc
```

输出里的 `[.]` 表示用户态符号、`[k]` 表示内核符号，配合 `-p` 与 `-e cycles:u` 可以把视图收窄到目标进程的用户态代码；如果你需要事后复盘，还是要回到 perf record 把样本保存成文件。

在读 perf report 时，你还会遇到 Self 与 Inclusive 的区别：Self 只统计函数自身指令命中的样本，Inclusive 则把被它调用的子函数样本也算进来；一个函数如果 Self 很低而 Inclusive 很高，说明它只是调用链上的「调度者」，优化应该继续往它的子函数里找，而不是盯着这个壳子本身。

为什么默认频率常取 99Hz 而不是 100Hz 或 1000Hz？一个流传很广的解释是为了避开与系统定时器节拍同频：如果采样频率与 100Hz 或 1000Hz 的节拍完全同步，采样点可能系统性地落在定时器中断处理函数上，导致热点分布出现偏差，99 这个质数降低了与常见周期发生锁步的概率。

需要诚实地说，这个解释属于经验性的工程习惯，而不是数学保证：现代内核的定时器与调度行为早已不像早期那样整齐，采样偏差更可能来自采样偏移（skid）与中断掩盖，但 99Hz 仍然是一个被广泛验证过的默认值，它足够采样到主要热点，又不至于把系统打断得太频繁。

采样的误差还有一个硬件层面的来源，就是溢出中断的延迟：PMC 计数器溢出之后，CPU 还要过若干条指令才会真正响应中断，因此样本里记录的指令指针可能略微落在真实热点之后，这种现象叫作 skid；如果确实需要指令级精确归因，就要依赖 Intel 的 PEBS 或 AMD 的 IBS 这类精确事件，而普通 perf 采样应当按统计分布来解读。

采样频率决定了开销的上限：每一次采样都对应一次硬件中断、一次现场保存、一次调用栈回溯和一次缓冲区写入，如果一台机器有 64 个核，99Hz 全系统采样每秒就是六千多次中断，因此生产上不要随手把 `-F` 提到 999 或更高。

**每一次采样都对应一次硬件中断，采样频率就是中断频率。** 当你需要更高精度时，优先考虑缩短采集时长、缩小到目标进程或目标 CPU，而不是无脑提高频率，因为后者会把观测者本身变成系统里最大的延迟来源。

调用栈的采集方式也需要你对编译选项有基本认知：perf 支持 frame pointer（fp）、DWARF 调试信息（dwarf）与 Last Branch Record（lbr）三种模式，它们决定了一个样本能回溯多少层调用关系。

frame pointer 模式沿着栈帧里的 rbp 寄存器逐层向上回溯，速度最快、开销最低，但它要求二进制在编译时保留了帧指针，而很多发行版为了性能会用 `-fomit-frame-pointer` 编译系统库与应用程序；一旦某个库省略了帧指针，回溯就会在该层断掉，你看到的可能只有最顶上的一两帧。

在实践中，最稳妥的是给自己掌控的应用加上 `-fno-omit-frame-pointer` 重新编译，这样它的调用栈能够回溯到系统库边界；如果连第三方闭源库也要展开，就只能退回 `--call-graph dwarf`，依靠 DWARF 调试信息做栈展开，代价是需要安装 debuginfo、采集开销更高且 perf.data 体积更大。

lbr 模式借助 CPU 的 Last Branch Record 硬件寄存器记录最近的分支跳转，开销极小，但记录深度有限，通常只有几十层，适合短调用链的精确分析；具体支持哪一种模式取决于 CPU 型号，你可以用 `perf list` 或查看内核文档来确认。

perf 的另一面是边界：普通用户能不能用，取决于 `kernel.perf_event_paranoid` 的取值，很多发行版把它设为 2 或 3，意味着非特权用户无法做内核采样甚至无法使用性能事件，需要 root 或 CAP_PERFMON 才能采集；此外内核符号需要可读，容器里的 perf 版本还需要与宿主内核匹配。

**perf 的哲学是用可接受的采样误差，换取生产环境也能承受的固定开销。** 它擅长告诉你「CPU 热点在哪些函数、调用栈大致长什么样」，却不擅长回答「某一次请求到底等了哪个锁多久」；关于火焰图的阅读方法与更完整的 CPU 分析流程，我在 [[Linux/性能工程/04 CPU 性能分析——perf、火焰图与热点定位|CPU 性能分析]] 那一篇里展开，接下来我们先进入事件驱动的追踪世界。

## ftrace 与 tracepoint：事件驱动的精确追踪

如果 perf 的采样告诉你某个函数占了 30% CPU，但你接下来要问的是「这一次 read() 到底在哪一层慢了下来」，采样给不了答案，因为采样只看统计，不看完整的事件序列；这时就轮到 Tracing。

ftrace（Function Tracer）是 Linux 内核 2.6.27 引入的内置追踪框架，名字里虽然只有 function，但它早已扩展成一个通用追踪基础设施，支持函数追踪、函数图追踪、tracepoint 事件、动态 kprobe 与事件触发器。

ftrace 的接口挂在 tracefs 上，也就是 /sys/kernel/tracing，旧系统可能只挂了 debugfs 下的 /sys/kernel/debug/tracing，用户通过向其中的文件写配置来启用追踪器、过滤器与事件，内核负责在内核态完成记录，用户再读取 trace 或 trace_pipe。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    CFG["用户态写 tracefs 配置<br/>current_tracer、set_ftrace_filter、events/enable"] --> ENGINE["ftrace 引擎"]
    ENGINE --> INST["插桩点<br/>函数入口、tracepoint、kprobe、事件触发器"]
    INST -->|"事件发生"| HANDLER["内核态处理：过滤条件与格式化"]
    HANDLER --> RB["per-CPU ring buffer"]
    RB --> PIPE["trace_pipe：阻塞式实时读取"]
    RB --> SNAP["trace：读取当前快照"]
    RB --> STAT["per_cpu/cpuN/stats：溢出统计"]
    RB -->|"traceoff 触发器"| STOP["停止写入，保留现场窗口"]

    classDef user fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef kernel fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef buf fill:#6272a4,stroke:#8be9fd,color:#f8f8f2
    class CFG,PIPE,SNAP,STAT user
    class ENGINE,INST,HANDLER,STOP kernel
    class RB buf
```

如上图所示，ftrace 的所有过滤与格式化都发生在内核态，用户态只负责下配置和读结果，不需要为每个事件参与一次往返，这正是它比 strace 高效的结构性原因。

ftrace 的 tracer 有多种：function 记录每个被追踪的内核函数入口，function_graph 同时记录函数进入与返回并给出耗时，nop 表示不做函数追踪而只保留事件机制，hwlat 用来检测硬件造成的延迟抖动，irqsoff 与 preemptoff 分别追踪关闭中断和关闭抢占的最长时段，wakeup 与 wakeup_rt 则聚焦进程唤醒延迟。

在这些 tracer 里，irqsoff、preemptoff 与 wakeup 属于「延迟追踪器」：它们并不关心某个函数被调用了多少次，而是记录最长的一段关闭中断、关闭抢占或唤醒延迟，并把这段时间内的函数调用栈一并保存下来，用来回答「系统为什么会出现抖动」这类问题；wakeup 负责普通任务、wakeup_rt 负责实时任务，读完之后可以通过 `tracing_max_latency` 查看峰值并清零重测。

动态 ftrace 的关键在于编译期插桩：内核编译时会在每个可追踪函数入口插入对 `__fentry__`（x86）或 mcount 的调用，启动后如果没有启用 ftrace，这些调用会被内核动态改写为 NOP 指令，执行时几乎没有成本。

**ftrace 的零开销只存在于它关闭的时候。** 一旦启用 function 追踪器，每个内核函数入口都会跳到 ftrace 的 trampoline 并执行过滤判断，一个繁忙系统每秒有数百万次函数调用，累积开销可以达到数个百分点甚至两位数百分比。

function_graph 是分析函数延迟的利器，它把调用树与每层耗时一起打印出来，前提是你要用过滤把范围收窄，否则一次 read() 展开的几十层调用会把缓冲区瞬间填满。

```bash
# 只追踪 vfs_read 这一棵调用子树
$ cd /sys/kernel/tracing
$ echo function_graph > current_tracer
$ echo vfs_read > set_graph_function
$ echo 1 > tracing_on
$ cat trace_pipe
# 输出节选
   my_app-1234  |  1.234 ms |  vfs_read() {
   my_app-1234  |  0.012 ms |    rw_verify_area();
   my_app-1234  |  1.198 ms |    ext4_file_read_iter() {
   my_app-1234  |  0.045 ms |      generic_file_read_iter();
   my_app-1234  |  1.123 ms |      mpage_readpage();
   my_app-1234  |  1.198 ms |    }
   my_app-1234  |  1.234 ms |  }
$ echo 0 > tracing_on
$ echo nop > current_tracer
```

从这个输出可以直接看到，vfs_read 总共花了 1.234 毫秒，其中绝大部分时间落在 ext4_file_read_iter 里，再往下又集中在 mpage_readpage 上，延迟就在调用树上一层层分解到具体函数；`set_graph_function` 把追踪范围限制在一棵子树上，读完之后记得把 `tracing_on` 关掉并把 tracer 切回 nop。

如果你想知道哪些函数可以被追踪，可以读取 `available_filter_functions`，它列出了内核中所有插了 ftrace 桩的函数；`set_ftrace_filter` 还支持通配符与模块语法，例如 `ext4_*` 匹配所有 ext4 开头的函数，`:mod:ext4` 匹配某个模块里的函数。

当你要追踪的函数没有 tracepoint 覆盖时，ftrace 还提供了 kprobe_events 接口，允许你动态地在任意内核函数的入口或返回处注册一个事件，并声明要抓取的参数与返回值，这等于把 ftrace 的过滤与缓冲区能力临时借给了任意内核函数。

```bash
# 在 do_sys_openat2 入口注册事件，抓取 filename 参数
$ cd /sys/kernel/tracing
$ echo 'p:my_open do_sys_openat2 dfd=%di filename=+0(%si):ustring' >> kprobe_events
$ echo 1 > events/kprobes/my_open/enable
$ cat trace_pipe
$ echo '-:my_open' >> kprobe_events
```

上面命令里的 `%di` 与 `%si` 是 x86_64 的函数参数寄存器，`+0(%si):ustring` 表示把第二个参数当作用户态字符串读取；在 arm64 上寄存器名与参数传递规则不同，需要按架构改写，而事件注册完成之后别忘了用 `-:my_open` 把它删掉，避免留下多余的探针。

tracepoint 则是内核开发者预先埋好的静态插桩点，相比直接追踪函数，它的语义更清晰、接口也相对稳定，每个事件在 `/sys/kernel/tracing/events/<子系统>/<事件>/` 下都有 `enable`、`filter` 与描述字段格式的 `format` 文件。

```bash
# 只看 PID 1234 发出的 sched_switch 事件
$ cd /sys/kernel/tracing
$ echo 0 > tracing_on
$ echo 1 > events/sched/sched_switch/enable
$ echo 'prev_pid == 1234' > events/sched/sched_switch/filter
$ echo 1 > tracing_on
$ timeout 3 cat trace_pipe
   java-1234   [003] d..2 1234567.890123: sched_switch: prev_comm=java prev_pid=1234 prev_prio=120 prev_state=R+ ==> next_comm=swapper/3 next_pid=0 next_prio=120
$ echo 0 > tracing_on
```

这段输出里每行依次包含进程名与 PID、所在 CPU、中断与抢占标志、时间戳以及事件字段，`sched_switch` 的字段是 prev_comm、prev_pid、prev_prio、prev_state、next_comm、next_pid 与 next_prio，所以过滤器里必须写事件真正拥有的字段名，写 `pid == 1234` 会直接报错。

时间戳的默认时钟由 `trace_clock` 控制，你可以把它切到 global、local 或 boot 等不同时钟源，方便与其他工具的输出对齐；另外需要知道环形缓冲区是按 CPU 独立分配的，缓冲区满了之后会覆盖旧事件还是停止记录取决于配置，`per_cpu/cpuN/stats` 里的 overrun 计数则告诉你有没有丢事件。

有了 sched_wakeup 与 sched_switch 这两个事件，你就可以手工计算唤醒延迟：在 sched_wakeup 里记下任务被唤醒的时间，在 sched_switch 的 next_pid 匹配到它时做差，就得到它从就绪到真正上 CPU 的等待时间，这个思路也是后面 eBPF 工具 runqlat 的雏形。

事件触发器里的 hist 动作还能在内核里直接维护直方图或计数表，例如按 prev_pid 统计 sched_switch 的次数并排序，用户态只需要读一次输出，这就把一部分聚合工作从用户态搬进了内核，但历史直方图语法能表达的维度有限，复杂的关联分析仍然要交给 eBPF。

事件触发器（trigger）则把「什么时候开始记录」这件事也交给了内核：你可以给某个事件挂上 traceoff、traceon、snapshot、stacktrace 或 hist 等动作，并带上条件表达式，于是平时不必把每一个事件都输出到用户态，只在条件命中的瞬间抓下现场。

```bash
# 当 java 进程被唤醒时，最多抓 3 次调用栈
$ cd /sys/kernel/tracing
$ echo 'stacktrace:3 if comm == "java"' > events/sched/sched_wakeup/trigger
$ echo 1 > events/sched/sched_wakeup/enable
$ echo 1 > tracing_on
$ cat trace
# 查看当前挂载的触发器
$ cat events/sched/sched_wakeup/trigger
```

这段配置演示的是「守株待兔」式的条件追踪：sched_wakeup 只在 java 进程被唤醒时触发，最多抓 3 次内核栈就停止，既保留了问题发生时的调用路径，又不会因为事件持续发生而把缓冲区刷爆；但要注意触发器仍然运行在事件路径上，栈回溯本身有成本，条件越宽、次数越多，对系统的扰动越大。

调试环形缓冲区时，`buffer_size_kb` 可以调整每个 CPU 的缓冲区大小，向 trace 写入空内容可以清空当前记录，而 `cat trace_pipe` 是消费式读取，读走的事件不会再保留；如果你发现 trace 文件不再更新，先检查 tracing_on 是否被某个 traceoff 触发器关掉了，再检查缓冲区是否已经溢出。

ftrace 的边界同样清楚：它需要访问 tracefs，通常需要 root 或 CAP_SYS_ADMIN，容器里往往没有挂载 tracefs；它的缓冲区是固定大小的环形窗口，只能保留最近一段时间的事件，问题发生在几分钟前就找不到了；function 类 tracer 的开销随函数调用频率增长，不适合在生产环境长期开启。

至于 tracepoint 与 kprobe 的关系，我们可以先记住一句判断：**tracepoint 是内核开发者预先埋好的观测契约，kprobe 则是你在函数入口临时搭起的脚手架。** 前者稳定但覆盖有限，后者灵活但依赖函数名与内核版本，而当你需要在内核里做自定义的有状态聚合时，ftrace 的触发器还不足以表达复杂逻辑，这正是下一篇文章 eBPF 要接手的地方。

## strace 与 ptrace：为什么开发利器不能直接上生产

讲到事件追踪，就不能绕开 strace，它是几乎每个 Linux 工程师第一个学会的排障工具：给定一个 PID，它能把进程发出的每一个系统调用、参数、返回值与耗时按时间顺序打印出来。

strace 的能力看起来和 ftrace 的 syscall tracepoint 类似，但两者的实现方式完全不同：ftrace 在内核里记录事件，strace 则是用一个用户态进程通过 ptrace 系统调用「看住」目标进程，让目标进程在每次系统调用边界停下来。

ptrace 的工作流程是：strace 调用 PTRACE_ATTACH 给目标进程发送 SIGSTOP 并接管它的执行，然后设置跟踪选项，再用 PTRACE_SYSCALL 让目标进程恢复运行并在下一次系统调用入口停下，读取寄存器与内存后再让它继续，到系统调用出口再停一次读取返回值。

也就是说，一次系统调用在 strace 下要经历两次「目标进程停住、内核通知 tracer、tracer 读寄存器、恢复目标进程」的往返，每次往返都伴随调度切换与缓存污染，成本与系统调用频率成正比。

```bash
$ strace -tt -T -s 64 -e trace=openat,read,close ./demo_app
14:23:01.123456 openat(AT_FDCWD, "/etc/hosts", O_RDONLY|O_CLOEXEC) = 3 <0.000021>
14:23:01.123612 read(3, "127.0.0.1 localhost\n", 4096) = 24 <0.000011>
14:23:01.123655 close(3) = 0 <0.000008>

$ strace -c -p 1234
% time     seconds  usecs/call     calls    errors syscall
 62.31    1.204512         120      9821           epoll_wait
 18.44    0.356210          36      9870           read
 10.02    0.193641          19     10123           write
```

上面第一条命令用 `-tt` 打印微秒时间戳、`-T` 打印每次调用耗时、`-s 64` 控制字符串截断长度、`-e trace=` 过滤关注的系统调用；第二条命令用 `-c` 做统计汇总，便于快速看出哪个系统调用次数最多、耗时占比最高，但请注意它仍然基于 ptrace，只是把输出换成了汇总表。

strace 在停靠点不只是读寄存器，还要按需读取目标进程地址空间里的字符串与缓冲区，这一步通过进程内存读取完成，可能触发目标页的缺页异常，也可能因为目标进程已经释放缓冲区而读到不完整的内容，所以 strace 呈现的是「观察时刻」的快照，而不是一份严格的事务日志。

strace 还有很多实用参数：`-f` 跟随子进程，`-y` 在文件描述符后面打印对应路径，`-o file` 把输出写入文件而不是干扰终端，`-e trace=%file` 按类别过滤文件类系统调用；把这些参数用对能显著减少噪声，但它们都无法改变 ptrace 的基本开销，也不能让高频服务变得适合被追踪。

较新的 strace 还支持利用 seccomp-bpf 在目标进程里过滤掉不关心的系统调用，从而减少停靠次数，但它只能减少「不追踪的调用」带来的开销，被 `-e trace=` 选中的调用仍然要在入口与出口各停一次，所以这并不能改变 strace 不适合高频生产服务的结论。

strace 的超额开销正是来自 ptrace：对于系统调用密集的 Web 服务或数据库，`strace -p` 会让目标进程在每一次 read、write、epoll_wait 上停两次，吞吐量下降数倍甚至一个数量级并不罕见；而对于每秒只做几次系统调用的守护进程，或者 CPU 密集、系统调用很少的程序，这点开销几乎可以忽略。

因此生产环境的第一条纪律是：不要对高负载、系统调用密集的服务直接 attach strace；如果你的目标是看「哪个进程在打开哪些文件」或「谁在创建短命子进程」，应该换用基于 tracepoint 或 eBPF 的工具，它们不会暂停目标进程，过滤也发生在内核态。

在 Ubuntu 等发行版上，Yama 默认把 `kernel.yama.ptrace_scope` 设为 1，只允许父进程追踪子进程，或者由拥有 CAP_SYS_PTRACE 的进程执行 attach；如果 `strace -p` 报出 `Operation not permitted`，先检查 `/proc/sys/kernel/yama/ptrace_scope` 与目标进程的所属用户，而不是怀疑目标进程本身出了问题。

```bash
$ cat /proc/sys/kernel/yama/ptrace_scope
1
$ sudo strace -p 1234
strace: attach: ptrace(PTRACE_ATTACH, 1234): Operation not permitted
```

这段输出说明当前权限不允许你 attach 这个进程，解决方式是使用 root 或具备 CAP_SYS_PTRACE 的账号执行，而不是把 ptrace_scope 永久改成 0；后者会放开整台机器的进程调试边界，属于用安全换方便的做法。

```bash
# 用 perf trace 通过 syscall tracepoint 观察，不暂停目标进程
$ sudo timeout 10 perf trace -e openat,read,write -p 1234
# 或者用 ftrace 的 syscalls 事件做统计
$ cd /sys/kernel/tracing
$ echo 1 > events/syscalls/sys_enter_openat/enable
$ echo 'common_pid == 1234' > events/syscalls/sys_enter_openat/filter
```

perf trace 走的是 syscall tracepoint 与 perf 环形缓冲区，目标进程照常运行，你牺牲的是事件数量大时的缓冲区压力与部分参数解码能力，换来的是不会把每一次系统调用都变成两次调度往返；ftrace 的 syscall tracepoint 同样可以在内核里过滤 PID，但事件率仍然是它唯一的天花板。

perf trace 的 syscall 事件来自 `raw_syscalls:sys_enter` 与 `raw_syscalls:sys_exit` 这一对 tracepoint，输出格式与 strace 类似，参数解码则是通过读取 tracepoint 里保存的寄存器副本完成的，因此能看到文件路径、fd 与返回值；它同样受 perf_event_paranoid 与 tracefs 权限限制，事件多时也会产生可观的缓冲区压力。

把几种系统调用追踪手段放在一起对照，选型的边界会更直观。

| 工具 | 底层机制 | 是否暂停目标进程 | 开销特征 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| strace | ptrace 逐次停靠 | 是，每次调用停两次 | 与系统调用次数成正比，开销最高 | 开发测试、低频进程、需要完整参数 |
| perf trace | syscall tracepoint + ring buffer | 否 | 与事件率相关，低于 strace | 生产短时观察、按事件过滤与汇总 |
| ftrace syscalls 事件 | tracepoint + 内核过滤 | 否 | 与事件率相关，内核态过滤 | 已有 tracefs、临时条件抓栈 |
| eBPF 工具 | tracepoint/kprobe + 内核聚合 | 否 | 探针触发开销低，可做聚合 | 生产高频事件、自定义统计维度 |

这张表里最能拉开差距的是「是否暂停目标进程」这一列：strace 的每一次停靠都要把目标线程从运行队列里摘下来再放回去，而其余三种工具都让目标进程继续跑，只是在内核路径上多做一点记录工作。

当然，strace 并没有过时，它在几个场景里仍然是首选：开发与测试环境里需要看到完整的参数与字符串内容，低频守护进程的排查，或者进程已经卡死、你想在几秒钟内确认它停在哪个系统调用上，这时 strace 的直观与普适是其他工具替代不了的。

需要记住的权限边界是，attach 别的进程需要受 Yama 的 ptrace_scope 与进程凭证约束，通常要求同一用户或 CAP_SYS_PTRACE，容器里常常默认没有这个能力；另外 `strace -f` 会跟随子进程，把一个 fork 频繁的服务整个展开，停靠次数会成倍增加。

**strace 的代价不来自它打印了多少行，而来自它让目标进程为每一次系统调用停下两次。** 理解这一点之后，你就不会再把 strace 当成「随便挂一下」的工具，而是会先问一句：这一次追踪，值不值得让服务付出这样的停顿时长。

## 工具选型与生产安全：从漏斗到最小开销

到这里，我们已经把三层观测工具过了一遍，接下来的问题就变成了方法论：面对一个具体的线上问题，应该按什么顺序敲命令，又应该在什么时候克制住「直接上重型工具」的冲动。

一个实用的起点是漏斗模型：先用 Counters 判断系统是否饱和、是哪个资源维度在报警，再用 Profiling 把 CPU 或延迟热点缩到函数与调用栈，最后才用 Tracing 对某条路径做精确测量。

举个具体的例子：监控告警显示某服务 P99 从 50 毫秒涨到 200 毫秒，你登录机器后先看 /proc/stat 与 /proc/diskstats，确认 CPU 是否饱和、磁盘队列是否堆积、iowait 是否随负载变化，而不是一上来就挂上 function_graph。

如果发现 CPU 利用率并不高而磁盘 await 与队列深度上升，下一步就用 perf record 看 CPU 上有没有因为 I/O 路径产生的热点，再用 ftrace 的 function_graph 或事件触发追踪 vfs_read 到 ext4 的调用链，最后回到 iostat 验证队列是否已经回落。

如果 Counters 显示 CPU 已经接近饱和，那就应该先用 perf 定位用户态与内核态的热点函数，再结合 04 篇的火焰图方法判断是算法问题、锁竞争还是系统调用开销，而不是在系统已经被压满的时候再叠加一层函数追踪。

为了把「先量化」变成肌肉记忆，你可以把第一轮巡视固定成一小段只读 Counters 的命令序列，它的开销低到可以随时在故障现场执行，却能迅速把方向收敛到某一个资源维度。

```bash
$ uptime                      # 负载趋势，不能单独作为结论
$ vmstat 1 5                  # CPU、上下文切换、换页与等待
$ free -h                     # 看 available 而不是 free
$ iostat -x 1 3               # 每个设备的 await 与队列深度
$ ss -s                       # 套接字总量与各状态计数
```

这组命令覆盖了 CPU、内存、磁盘与网络四个方向的基础计数，读完之后你应该能回答「哪一个资源维度最先出现异常」；如果四个维度都很平静，再考虑把范围扩大到应用层日志、GC 日志或分布式追踪，而不是盲目打开内核追踪器。

把选型判断画成一张图，会比背工具清单更可靠。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["线上问题：先量化，再下钻"] --> Q1{"Counters 显示哪里饱和？"}
    Q1 -->|"CPU 高"| P1["perf record 采样<br/>定位热点函数与调用栈"]
    Q1 -->|"CPU 低但延迟高"| Q2{"是否系统调用密集？"}
    Q1 -->|"磁盘队列高"| I1["diskstats 与 iostat<br/>确认 await 与队列深度"]
    Q2 -->|"是"| T1["perf trace 或 ftrace syscalls<br/>不要直接 strace"]
    Q2 -->|"否"| T2["ftrace 事件或 function_graph<br/>缩到目标函数与调用链"]
    P1 --> V["回到 Counters 验证<br/>并对比观测前后的指标"]
    I1 --> V
    T1 --> V
    T2 --> V
    V --> SAFE["生产约束：时间盒、权限最小化、事件率评估"]

    classDef q fill:#bd93f9,stroke:#bd93f9,color:#282a36
    classDef tool fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef warn fill:#ffb86c,stroke:#ffb86c,color:#282a36
    class START,V tool
    class Q1,Q2 q
    class P1,T1,T2,I1 tool
    class SAFE warn
```

如上图所示，选型的第一问从来不是「哪个工具更强」，而是「我现在要回答的问题属于哪一层」，以及「这个问题的观测开销是否会超过问题本身的性能损耗」。

生产环境的第一条安全准则，是优先使用无侵入或低侵入的观测手段：/proc 与 sysctl 读数、perf stat 这类硬件计数几乎不改变运行时行为，适合作为长期监控与第一轮判断的基础。

第二条准则，是评估事件率再决定是否开启追踪：一个每秒只发生几次的事件，用 ftrace 逐事件记录几乎没有代价；一个每秒发生几十万次的事件，任何逐事件记录都会带来可观开销，应该改用采样或内核态聚合。

```bash
# 用 /proc 与 vmstat 先估算事件速率
$ vmstat 1 5 | tail -1
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in    cs us sy id wa st
 2  0      0 1153436  12000 121634560  0    0   512   128 1024 20480 12  3 84  1  0

# 查看某进程的自愿与非自愿上下文切换增量
$ grep ctxt_switches /proc/1234/status
voluntary_ctxt_switches:        91234
nonvoluntary_ctxt_switches:     1876

# 任何追踪都要加时间盒，结束后立即关闭
$ timeout 5 cat /sys/kernel/tracing/trace_pipe > /tmp/trace.log
$ echo 0 > /sys/kernel/tracing/tracing_on
```

这段输出里的 cs 列是每秒上下文切换次数，结合目标进程 status 中的切换计数增量，你能粗略判断系统或进程的事件密集程度；最后两行是时间盒的纪律，任何追踪都应该在开启前想好什么时候关掉，`timeout` 只保证读取进程退出，别忘了把 tracing_on 写回 0。

第三条准则是权限与爆炸半径的最小化：perf 的可用性受 perf_event_paranoid 约束，tracefs 需要 root 或 CAP_SYS_ADMIN，strace 需要同用户或 CAP_SYS_PTRACE，容器里通常要走宿主机的调试通道；不要为了排一次障就给所有容器永久打开这些能力，更不要在内核里挂通配符探针。

第四条准则是把工具与基线提前准备好：事故发生时再装 perf 或 ftrace 工具往往已经来不及，生产镜像里应当预装必要的诊断包，平时也应当保留一份健康时段的基线采样，否则你手里只有一张「现在很慢」的图，没有对照物。

观测的另一个纪律是保留对照：同一套 perf 与 ftrace 命令在健康时段跑一遍，比对热点排名与函数延迟分布，比单独看故障时刻的输出更有说服力，因为很多「热点」本来就是系统的常态，只有相对变化才能说明问题出在哪里。

容器场景里观测还要多跨一道边界：容器内的 /proc 通常只显示自身 PID namespace 里的进程，但 /proc/stat 与 /proc/diskstats 反映的可能是宿主机的全局数据，tracefs 与 perf 往往需要在宿主机或特权调试容器里执行；排查前先确认这个数字到底属于容器还是宿主机，否则很容易把邻近容器的负载算到目标头上。

每一次观测都应该对应一个可以证伪的假设：例如「延迟来自磁盘排队」应该在 iostat 的队列深度、off-CPU 的 io_schedule 栈以及降低并发后的延迟变化上同时得到验证，如果只有一处证据支持，就要小心把它当成结论。

第五条准则是注意观测者效应与时间对齐：所有追踪工具都会改变被测系统的时序，采样到的热点可能包含观测自身引入的开销；而 perf、ftrace、应用日志各自使用不同的时钟源，必须统一到同一时间基准，才能把「这是一个时间点发生的事」说清楚。

**工具选型的第一原则，是让观测开销低于你正在测量的那部分性能损耗。** 如果一次追踪带来的开销比你要找的问题还大，那么你测到的就只是观测工具本身；同理，**把观测工具留在生产，前提是事件率、权限与时间窗口都被你控制住。**

最后需要交代边界：Counters 的 iowait、CPU 利用率、load average 都是粗粒度指标，它们能提示方向，却不能替代底层证据；工具只是让你看到系统在做什么，真正让系统变好的仍然是定位之后的代码、配置与容量调整，完整的方法论闭环我在 [[Linux/性能工程/12 全栈性能排查实战——从告警到根因的方法论闭环|全栈性能排查实战]] 里会继续展开。

生产环境做观测时还要留下可复盘的记录：你在什么时候、对哪个 PID、开了什么事件、持续了多久、缓冲区有没有 overrun，这些信息决定了事后能不能解释数据本身的可信度，也决定了下一次遇到同类问题时能不能复用这次的命令组合。

不过 ftrace 的过滤与触发器再强，它仍然只能在内核预先埋好的事件点上做相对固定的事情；如果你想要「统计每个进程的延迟分布」「按连接维度聚合」这类自定义逻辑，就需要一种能把程序安全地放进内核执行的机制，这就是下一篇 eBPF 要讲的故事。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 性能观测的三层体系：Counters、Tracing 与 Profiling，以及它们背后对应的 /proc、sysctl、perf、ftrace、strace 这些工具。

回顾整条主线，我们从三层模型出发，理解了「精度、开销与覆盖范围不可兼得」这个不可能三角，也看清了 Counters 为什么几乎免费、却只能回答系统有没有问题；接着我们拆开了 /proc 这个在 read() 时现场生成文本的伪文件系统，读了 /proc/stat、/proc/diskstats、/proc/meminfo 与进程级计数，并解释了 iowait 与字段错位这些常见误读。

随后我们进入 perf，看到 PMU 的硬件计数器如何把微架构行为变成可读的 IPC 与失效率，也看到了 perf record 如何借 PMC 溢出中断做采样；再往后是 ftrace 与 tracepoint，理解了关闭时的 NOP 插桩、function_graph 的调用链分解、事件过滤器与条件触发器如何把现场留在内核里；最后我们拆开了 strace 的 ptrace 机制，明白了它为什么会让系统调用密集的服务付出成倍的停顿代价，以及 perf trace、ftrace 与 eBPF 这些替代方案的取舍。

**性能观测的本质，是在不同的抽象层次上，用可承受的开销换取对系统行为的可见性。** 计数器给你总量，采样给你分布，追踪给你个体事件，三者叠加起来才构成对一台机器完整的认识；而工具选型的第一原则，是让观测开销低于你正在测量的那部分性能损耗。

在下一篇文章中，我会为你讲解 eBPF 与动态追踪，看看当内核允许我们安全地执行一小段自定义程序时，观测能力、事件过滤与聚合方式会发生怎样的变化，以及它如何补上 ftrace 与 strace 留下的空白。

## 参考资料

1. Brendan Gregg, *Systems Performance: Enterprise and the Cloud*, 2nd Edition, Addison-Wesley, 2020（观测工具、perf、ftrace 相关章节）
2. Linux Kernel Documentation, *Ftrace*: https://docs.kernel.org/trace/ftrace.html
3. Linux Kernel Documentation, *Event Tracing*（tracepoint 与事件触发器）: https://docs.kernel.org/trace/events.html
4. Linux Kernel Documentation, *sysctl*: https://docs.kernel.org/admin-guide/sysctl/index.html
5. Linux man-pages, *proc(5)*: https://man7.org/linux/man-pages/man5/proc.5.html
6. Linux man-pages, *ptrace(2)* 与 *strace(1)*: https://man7.org/linux/man-pages/man2/ptrace.2.html
7. perf Wiki, *perf-record*、*perf-stat* 与 *perf-trace* 文档: https://perfwiki.github.io/main/
8. Linux Kernel 源码, `fs/proc/`、`kernel/events/core.c`、`kernel/trace/ftrace.c`: https://github.com/torvalds/linux
