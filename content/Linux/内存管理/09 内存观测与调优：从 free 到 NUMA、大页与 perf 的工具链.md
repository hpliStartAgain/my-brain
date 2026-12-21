---
title: "09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链"
date: 2026-12-21
tags: [Linux, 内存管理, 性能优化, 可观测性]
keywords: [free, MemAvailable, PSS, smaps_rollup, PSI, cgroup v2, numastat, numactl, HugePages, THP, STREAM, perf, bpftrace]
aliases: [内存观测与调优, 内存性能分析工具链, NUMA 与大页调优]
---

# 09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链

**摘要：**

内存排查的困难通常不在于工具太少，而在于同一台机器上同时躺着宿主、cgroup 与进程三本账，它们记的东西不同却常被拿来互相校验。本文以一次反复 OOMKilled 的事故为主线，按「我想知道什么」而不是按工具清单组织：先讲清口径、时点与代价三条公理，再用 `free`、`/proc/meminfo`、`smem`、PSS 与 `smaps_rollup` 回答够不够与谁在吃，接着进入容器三本账、OOM 现场与泄漏排查，把 PSS 趋势、`valgrind`、`heaptrack`、NMT 与 `kmemleak` 的边界讲明白；随后用 `vmstat`、PSI、`sar -B` 与 `cachestat` 判断回收压力、Swap 抖动与缓存回访，再转到 NUMA 拓扑、`numastat`、`numactl`、STREAM 与内存带宽，最后落到 HugePages 与 THP 的调优、`perf` 内存事件、`bpftrace` 分配栈以及观测开销与调优次序。文中给出的每个字段都附有它的读数陷阱与成立前提，数字除内核字段语义外均为示例推算，只用于说明量级。读完之后，你应当能够对着一台内存告急的机器，先判断该看哪本账、再判断属于哪一类压力，最后才决定要不要改参数。

## 从一次反复 OOMKilled 说起：为什么工具清单会失效

在上一篇文章中，我为你详细讲解了 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|CGroups 内存子系统]] 如何用 `memory.current`、`memory.stat` 与 `memory.events` 建立容器账本，也说明了宿主、cgroup 与进程这三本账为什么本来就不该相等；而今天这篇文章，我们就从一次反复 OOMKilled 的事故出发，把这些账本对应的观测工具串成一条按问题选工具的路。

一个 `limits.memory` 为 8 GiB 的 Java 服务每两天被 OOMKilled 一次，值班同学先看宿主机 `free -h`，发现 `available` 还有 120 GiB，又把容器里 12 个进程的 RSS 相加得到 5.4 GiB，于是判断是 limit 设小了，把上限提到 12 GiB 之后，两天后依旧被同样的方式杀掉。

OOM 前的 `memory.current` 已经顶到 8 GiB，其中匿名页 4.9 GiB、被计费的文件页 2.3 GiB、内核 slab 与页表约 0.6 GiB；RSS 相加之所以只有 5.4 GiB，是因为共享的 `libjvm.so` 在 12 个进程里各算了一遍，page cache 与内核内存则根本不进任何进程的 RSS。

**同一个内存数字，只有先确定它记在哪本账上、是存量还是速率、读它要付出多少代价，才能拿去下判断。** 这就是贯穿全篇的三条公理：口径、时点与代价。

口径说的是任何数字都要连同分子分母一起读，`available` 的分子是「现在就能让出来的量」，`used` 的分子是「已经被占用的量」，RSS 的分子是「驻留在这个进程地址空间里的页」，它们最终都会被拿去和同一个 `MemTotal` 相比，但各自的定义完全不同。

时点说的是内存指标分存量与速率两类，`Cached`、`memory.current`、`swpd` 是某一瞬间的快照，`pswpin`、`pgscan_direct`、`allocstall` 则是自启动以来的累计值，前者用 `increase()` 看只会得到噪声，后者不做差分则永远是单调上升的直线。

代价说的是观测本身也要花内存与 CPU，`smaps` 要遍历每个 VMA 并持有 `mmap_lock`，`perf` 在高频采样时会占用自己的 buffer，`bpftrace` 挂在分配路径上的探针会在每次分配时执行，而内存问题往往恰好出现在机器最紧张的时候。

这些工具最容易误用的地方在于名字暗示了用途，而字段的真实语义与名字有一段距离：`free` 的 `free` 列听起来像可用内存，实际只是完全没被使用的页；`top` 的 `%MEM` 听起来像进程占了多少机器，实际是 RSS 与总内存之比；`vmstat` 的 `si` 与 `so` 看起来像 Swap 使用率，实际是每秒换入换出的千字节数。

工具手册按工具排列，便于查询，却不便于决策，因为现场浮现的是问题而不是工具名；本文按问题组织之后，同一个 `/proc/meminfo` 会在不同章节出现多次，在「够不够」的问题下贡献 `MemAvailable`，在「缓存能不能回收」的问题下贡献 `Cached` 与 `Shmem`，在「有没有泄漏」的问题下贡献 `Slab` 与 `SReclaimable`，这种重复是故意的，它逼你记住文件是同一个而语义随问题变化。

内存工具按数据源可以分成四个入口：内核导出的 proc 与 sysfs、基于这些文件的统计工具、采样型的 `perf`，以及可以挂内核函数的 eBPF；越靠前的入口开销越低、粒度越粗，越靠后的入口开销越高、越能回答具体调用栈，选择时先看问题需要多细，再看机器能不能承受。

还有一个常被忽略的事实是监控系统采集的往往是累计值，`node_vmstat_pgscan_direct` 画成曲线永远是单调上升的直线，必须用 `rate()` 或两次采集做差才看得见压力出现在哪一分钟，反过来 `memory.current` 是存量，用 `increase()` 去看只会得到噪声。

下面这张图是全文的路由表，七个问题各自指向首选工具，再汇入三本账的对账与判据链，你可以先把它当成一张查表地图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["现象：变慢、延迟抖动、OOMKilled、容量告急"] --> Q{"先问哪一句"}
    Q -->|"够不够"| A["free -h 的 available<br/>/proc/meminfo 的 MemAvailable"]
    Q -->|"谁在吃"| B["ps、top 的 RSS<br/>smaps_rollup 的 PSS"]
    Q -->|"有没有压力"| C["vmstat 的 pgscan_direct、allocstall<br/>pressure/memory 的 some 与 full"]
    Q -->|"是不是 Swap 抖动"| D["vmstat 的 si、so<br/>sar -W 的 pswpin 与 pswpout"]
    Q -->|"缓存命中如何"| E["cachestat 的 HITS 与 MISSES<br/>workingset_refault"]
    Q -->|"有没有泄漏"| F["PSS 或 USS 的周期趋势<br/>perf 与 bpftrace 分配栈"]
    Q -->|"谁在分配"| G["perf record -e page-faults<br/>bpftrace 挂分配栈"]
    A --> H["三本账：宿主、cgroup、进程"]
    B --> H
    C --> I["判据链：症状到计数到旋钮"]
    D --> I
    E --> I
    F --> I
    G --> I
    classDef q fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef tool fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef out fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class Q q
    class A,B,C,D,E,F,G tool
    class H,I out
```

如上图所示，内存排查的第一步不是打开某个工具，而是先问清楚自己想知道的是余量、归属、压力、抖动、命中、泄漏还是分配点，问题不同，同一个 `/proc/meminfo` 里要看的字段也不同。

## 够不够、谁在吃：把三本账分开读

先回答最上面的问题：这台机器或者这个容器到底还够不够用，以及如果不够，是被谁吃掉的；答案要从 `free`、`/proc/meminfo` 与进程账本三层里分别找，而不是拿一个数字去解释所有现象。

```bash
$ free -h
               total        used        free      shared  buff/cache   available
Mem:           125Gi       8.2Gi       1.1Gi       0.4Gi       116Gi       116Gi
Swap:          4.0Gi          0B       4.0Gi
```

这段输出里最容易被误读的是 `buff/cache` 与 `available` 这两列，前者占掉 116Gi 并不意味着内存被程序吃光，后者同样显示 116Gi 才说明这些页大部分可以随时让出来。

`total` 对应 `MemTotal`，是内核扣掉镜像与保留区后可支配的物理内存，`free` 对应 `MemFree`，是完全没有被任何用途占用的页，`buff/cache` 是 `Buffers`、`Cached` 与 `SReclaimable` 的合并列，主体是 page cache 与可回收的 slab。

`shared` 对应 `Shmem`，是 tmpfs 与 SysV 共享内存的占用，`available` 对应 `MemAvailable`，是内核估算的「不触发交换还能再分配多少内存」，做容量判断只看这一列。

`used` 是 `total` 减去 `free` 与缓存之后的余量，不同 procps 版本对它的算法并不统一，有的发行版直接取 `total - available`，所以这一列不适合当判据，只能粗看，更常见的错误是用 `free / total` 算使用率，那条曲线在缓存多的机器上会长期贴着 100%，任何基于它的告警都会变成噪声。

`free` 还有几个实用参数，`-w` 把 `buffers` 与 `cache` 拆成两列，便于区分块设备缓冲与文件缓存，`-s N` 按秒数滚动输出，比 `watch free` 更干净，因为后者会清屏并丢失历史，`-c N` 限定输出次数，方便写进脚本。

`MemAvailable` 从内核 3.14 起出现在 `/proc/meminfo` 里，它的估算分三步：先从空闲页出发减掉水位线保留，再加上 active 与 inactive 文件页但只折半计入，最后加上 `SReclaimable` 里的 dentry 与 inode 缓存。

折半是保守设计，因为文件页里总有一半左右是热数据，如果全部算作随时可回收，`available` 就变成了理论上限；这也解释了为什么 `available` 总是不小于 `free`，而 `buff/cache` 越大两者的差距越大。

这个估算有两个会高估的边界，一是 `Cached` 里混着没有后备存储的 tmpfs 与共享内存，它们除非有 Swap 或者文件被删除，否则回收不掉；二是 `Dirty` 与 `Writeback` 很高时，文件页要先写回才能回收，`available` 虽然把它们算进去了，实际回收速度却跟不上分配速度。

```bash
$ grep -E '^(Cached|Dirty|Writeback|Shmem|MemAvailable):' /proc/meminfo
Cached:          118903824 kB
Dirty:              812544 kB
Writeback:              64 kB
Shmem:             2048000 kB
MemAvailable:    122342016 kB
```

这里有一个隐蔽的口径问题，`Cached` 里混着 tmpfs 与共享内存，你可以用 `findmnt -t tmpfs` 对照 `Shmem` 的大小，判断缓存里有多少是不能像普通缓存那样随手丢弃的部分，如果一台机器的 `Shmem` 很大而磁盘上找不到对应的大文件，去查文件缓存命中率是没有意义的。

监控上应该用 `(total - available) / total` 计算使用率，而不是 `used / total`，更不是 `free / total`；`available` 低于总内存 10% 给预警、低于 5% 给严重只是经验阈值，趋势比单点更有信息量，从 40% 掉到 12% 用了三个月的斜率比任何瞬时数字都值得追问。

回答「谁在吃」时，进程账本有四个口径：VSZ 是虚拟地址空间大小，RSS 是驻留物理页总量，PSS 是按共享比例分摊后的驻留量，USS 是只属于该进程的私有页。

| 口径 | 含义 | 是否重复 | 适合回答 |
| :--- | :--- | :--- | :--- |
| VSZ | 虚拟地址空间大小 | 不适用 | 地址空间是否异常、`vm.max_map_count` 是否够 |
| RSS | 驻留物理页总量 | 是，共享页各算一次 | 进程是否在涨、OOM 评分基础 |
| PSS | RSS 按共享比例分摊 | 否 | 一组进程真实占用多少 |
| USS | 只属于该进程的私有页 | 否 | 泄漏排查、单进程独占成本 |

VSZ 与物理内存的关系最弱，一个 `mmap` 了 100 GiB 文件的进程可以只有几十兆 RSS，而 RSS 的问题在于动态库、共享内存与只读映射会在多个进程里重复出现，所以拿 RSS 之和去估算一组进程的占用会系统性高估。

**把 RSS 相加来估算一组进程的占用，会把共享页重复计算，PSS 才是唯一不重叠的口径。** 假设 12 个 JVM 进程每个 RSS 都是 450 MiB，其中 150 MiB 是共享的 `libjvm.so` 与 glibc、300 MiB 是各自的堆与元空间。

RSS 相加得到 5400 MiB，而真实物理占用是 `12 × 300 + 150 = 3750 MiB`，误差 1650 MiB 约 44%，这个量级足以把「limit 是不是设小了」的判断完全带偏。

```bash
$ awk '/^Rss:/{rss+=$2} /^Pss:/{pss+=$2} \
       /^Private_Clean:/{uss+=$2} /^Private_Dirty:/{uss+=$2} \
       END{printf "RSS=%d MiB PSS=%d MiB USS=%d MiB\n", rss/1024, pss/1024, uss/1024}' \
       /proc/$(pgrep -f java | head -1)/smaps
```

这是从 `smaps` 里汇总一个进程 RSS、PSS 与 USS 的常见写法，但它要为每个 VMA 输出一段统计，读取期间内核会持有 `mmap_lock`，几万个 VMA 的 JVM 读一次可能耗费数百毫秒到数秒，同期做 `mmap` 或 `brk` 的线程会被阻塞，表现为业务延迟毛刺。

内核 4.14 起提供了 `/proc/<pid>/smaps_rollup`，把全部 VMA 的统计预先汇总成一段，读取只需一次线性遍历，开销比 `smaps` 低一到两个数量级；它的字段里还有 `Pss_Anon`、`Pss_File` 与 `Pss_Shmem` 三个拆分，容器核算时用 `Pss_Anon` 判断 OOM 风险、用 `Pss_Shmem` 识别回收不掉的 tmpfs 占用。

`smem` 是基于 `/proc` 的第三方汇总工具，它直接输出 RSS、PSS 与 USS 并按进程或用户聚合，适合快速排序，但在上千个进程的节点上遍历 `/proc` 会明显变慢。

无论用哪条命令，都要注意 `pgrep -f java` 可能返回多个 PID，直接塞进 `perf -p` 或 `cat /proc/$(pgrep java)/smaps` 会变成语法错误或只采样到第一个进程。

进程账本漏掉的还有一整块完全不进进程账的内存，包括内核 slab、页表、内核栈、socket 缓冲、`vmalloc` 与 `percpu` 区域；其中 dentry 与 inode 缓存记在 `SReclaimable` 里可以回收，`SUnreclaim` 回收不掉，一台跑了很久的文件服务器 `Slab` 达到几十 GiB 很常见，而一个占 200 GiB 的 JVM 进程单是页表就可能达到数 GiB。

用 RSS 之和做容量规划，系统性低估是必然的；`top` 的 `%MEM` 用 `RES / MemTotal` 计算，`RES` 就是 RSS，所以多个进程共享同一个库时每个进程的 `%MEM` 都包含这份库，12 个进程相加会得到超过 100% 的结果，这不是 `top` 的 bug，它只是没有承诺过「加总有意义」。

`ps -o rss,vsz,comm` 更便于脚本处理，`ps_mem` 则按命令行聚合私有内存并把共享部分单列，适合快速排序，但在上千进程的节点上遍历 `/proc` 同样会慢下来。

进程账本之外，容器场景还要看 cgroup 账本，cgroup v2 的 `memory.current` 是当前被计费的总量，等于匿名页、被计费的文件页与内核内存之和，`memory.stat` 则把它拆成 `anon`、`file`、`kernel`、`slab`、`pagetables`、`shmem`、`workingset_refault_anon` 与 `workingset_refault_file` 等字段。

Kubernetes 的 `container_memory_working_set_bytes` 常用 `memory.current - inactive_file` 近似，把可立刻回收的冷文件页从占用里刨掉；这个近似有两个边界，`inactive_file` 里的脏页要先写回才能回收，而 `shmem` 虽然记在 `file` 里却回收不掉，所以对 tmpfs 用量大的容器会偏乐观。

把宿主、cgroup 与进程三本账放在一起看，差异来自四个机制，下面这张图给出了三本账各自回答的问题，以及它们为什么不必相等。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    PS["物理内存页帧"] --> HOST["宿主账本<br/>free、/proc/meminfo"]
    PS --> CG["cgroup 账本<br/>memory.current、memory.stat"]
    PS --> PROC["进程账本<br/>RSS、PSS、USS"]
    HOST --> Q1["回答：这台机器要不要扩容"]
    CG --> Q2["回答：这个租户该不该提 limit"]
    PROC --> Q3["回答：是哪个进程在涨"]
    Q1 --> NOTE["三本数字不必相等<br/>共享页只记一次、内核内存不进进程账"]
    Q2 --> NOTE
    Q3 --> NOTE
    classDef mem fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef q fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef note fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class PS,HOST,CG,PROC mem
    class Q1,Q2,Q3 q
    class NOTE note
```

如上图所示，宿主账本回答要不要扩容，cgroup 账本回答这个租户该不该提 limit，进程账本回答是哪个进程在涨；共享页只记到首次读入它的 cgroup 上，内核内存与 page cache 进 cgroup 账却不进进程账，RSS 又在进程之间重复计算，所以拿其中一本账去校验另一本，注定对不上。

这四个机制再展开一下：一个文件页被首次读入时记到那个 cgroup 上，其他 cgroup 的进程再映射它时不再计费，所以各容器 `memory.current` 之和会小于各自真实占用之和；内核内存进 cgroup 账却不进进程账，page cache 同样进 cgroup 账而不进进程账，RSS 又在进程之间重复计，四个机制叠加起来，任何用其中一个数去验证另一个数的做法都会失败。

`memory.events` 记录 `high`、`max`、`oom`、`oom_kill` 四个事件计数，分别对应触及高水位被限流、触及上限、发生 OOM 与进程被杀，`oom_kill` 增长是容器 OOMKilled 的直接证据，比从 `dmesg` 里翻日志快得多；较新的内核还提供 `memory.peak`，省去了自己采样存最大值的麻烦。

`memory.stat` 里最常用的字段还有 `inactive_file` 与 `active_file`，前者是冷文件页可以优先回收，后者是热文件页，两者的比例决定 working set 估计的乐观程度；`slab` 与 `pagetables` 分别对应内核对象缓存与页表，`shmem` 则是 tmpfs 与共享内存的占用，排查容器内存构成时这几个字段比总数更有信息量。

容器里还有一个口径差异来自 `memory.high` 与 `memory.max`：超过 `high` 之后内核在分配路径上同步回收，效果是限流而不是杀进程，只要不超过 `max` 容器就不会死，代价是这段时间里延迟上升，PSI 会把它体现出来。

进程账本里 `smaps` 还有 `Locked`、`Swap` 与 `SwapPss` 字段，`Locked` 是被 `mlock` 锁定的页，`Swap` 是已换出的量，`SwapPss` 是共享匿名页分摊后的量；容器归因时用 `SwapPss` 而不是 `Swap`，原因和用 PSS 而不是 RSS 一样。

如果你还在 cgroup v1 的系统上，路径是 `/sys/fs/cgroup/memory/`，总量在 `memory.usage_in_bytes`，上限在 `memory.limit_in_bytes`，memcg 与 Swap 分开记账，旧文章里的 `/sys/fs/cgroup/memory/memory.stat` 在 v2 系统上会直接报文件不存在，这不是权限问题而是路径换了。

## OOM 与泄漏：先问是谁报告的，再看增长区域

回到那条事故线，如果你确认 `memory.events` 里的 `oom_kill` 在增长，那么被杀的是容器里的进程，而不是应用自己退出的；接下来不要急着抓堆，先把 `memory.current` 与 `memory.stat` 拆成 `anon`、`file`、`kernel` 三块，看是哪一块顶到了上限。

**OOM 排查的第一步不是抓堆，而是先确认 OOM 是谁报告的。** JVM 自己抛出的 `OutOfMemoryError` 说明 JVM 内存管理发现了问题，cgroup 报告的 Exit 137 说明整个进程的内存足迹超了 limit，内核在 `dmesg` 里留下的 OOM killer 记录则说明整机或目标 memcg 已经无页可分，三者的根因域完全不同。

`dmesg -T | grep -i 'killed process'` 查内核记录，`kubectl describe pod` 看容器退出原因，应用日志看 `OutOfMemoryError` 的子类型，heap space、Metaspace、Direct buffer memory 与 unable to create native thread 对应的方向完全不同。

如果 `file` 占大头，说明缓存把额度吃满，问题不在泄漏而在缓存策略，可以调 `memory.high` 提前回收或降低缓存用量；如果 `anon` 占大头，再进容器用 `smaps_rollup` 的 `Pss_Anon` 分摊到具体进程；只有到这一步，`jmap`、`heaptrack` 之类的进程内工具才有意义。

容器反复 OOMKilled 的排查顺序是：先看 `memory.events` 的 `oom_kill` 是否真的在增长，确认是内核杀进程而不是应用自己退出；再看 `memory.current` 与 `memory.stat` 把占用拆成 `anon`、`file`、`kernel` 三块，看是哪块涨到上限；如果 `kernel` 占大头，则要看 `slab`、`pagetables` 与 `sock`，这时进程内工具全都看不出问题，只有 cgroup 账本能定位。

OOM 评分以 RSS、Swap 中的页数与页表占用为基础，再乘以 `oom_score_adj` 的缩放因子，所以 RSS 在容量规划里因为重复计算而失真，在 OOM 评分里却是合适的口径，因为内核关心的是杀掉这个进程能腾出多少物理页，同一个数字的正确性取决于用途。

整机 OOM 与 memcg OOM 的触发点、`oom_badness()` 的计算方式以及为什么杀掉进程后内存仍然不够，我在 [[Linux/内存管理/06 OOM Killer：内存耗尽时内核如何做出生死抉择|OOM Killer]] 那一篇里已经详细讲过，这里只保留它与观测工具的交界。

把三种报告者画成一张图，排查方向就一目了然，你可以先看是谁在报错，再决定用 JVM 工具还是 Linux 账本。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    OOM["OOM 事件"] --> WHO{"谁报告的"}
    WHO -->|"JVM 异常"| J["OutOfMemoryError<br/>按 heap、Metaspace、Direct buffer 分流"]
    WHO -->|"cgroup"| C["Exit 137 与 memory.events<br/>看 anon、file、kernel"]
    WHO -->|"内核"| K["dmesg 的 OOM killer 记录<br/>看整机与 memcg 账本"]
    J --> T1["jmap、NMT、MAT"]
    C --> T2["memory.current、memory.stat、smaps_rollup"]
    K --> T3["dmesg、oom_score_adj、slabtop"]
    classDef oom fill:#ff5555,stroke:#ff5555,color:#282a36
    classDef tool fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class OOM oom
    class J,C,K tool
```

如上图所示，先确认是 JVM、cgroup 还是内核报告的 OOM，再进入对应的分支，跳过这一步直接查堆，是 OOM 排查里最常见的时间浪费。

泄漏在数字上的特征是三条同时成立：单调上升、斜率稳定、与业务量脱钩；单看第一条会误判，因为缓存预热、连接池扩容与 JIT 编译缓存都会让内存单调上升，但它们的斜率会收敛，最终停在某个平台上。

**泄漏的判据不是内存涨了，而是回收后的基线在持续抬高。** 固定口径、固定间隔、观察足够长的时间，口径用 PSS 或 USS 而不是 RSS，间隔取 1 分钟、观察 24 小时，再叠加 QPS、连接数与数据量的同期曲线，如果内存涨而业务指标没涨，泄漏的嫌疑就很大。

```bash
$ pid=$(pgrep -f java | head -1)
$ while :; do
    echo "$(date +%s),$(awk '/^Pss:/{print $2}' /proc/$pid/smaps_rollup),\
$(awk '/^Private_Clean:/{a=$2} /^Private_Dirty:/{b=$2} END{print a+b}' /proc/$pid/smaps_rollup)"
    sleep 60
  done >> /var/tmp/pss.csv
```

这个循环每次只读一个 `smaps_rollup`，开销可以忽略；如果换成读 `smaps`，就会变成前面说的那种「排查动作本身造成毛刺」。

用户态泄漏可以用 `valgrind --leak-check=full` 做基准定位，它通过二进制翻译记录每一次 `malloc` 与 `free`，程序会慢一个数量级以上，只适合单测、预发或本地复现；`heaptrack` 走 `LD_PRELOAD` 拦截分配函数，开销低一到两个数量级，可以在预发环境长期挂着；长期在生产的服务更适合 jemalloc 或 tcmalloc 的低采样率 profiler，开销通常在个位数百分比。

`valgrind` 的 `massif` 按时间采样堆使用量并给出调用栈，适合定位谁在持续分配而不是谁泄漏了；jemalloc 与 tcmalloc 的 profiler 回答的是「谁在分配」，不能直接判定泄漏，需要配合时间维度的对比，而且生产上应按需开启一段时间而不是永久打开。

内核内存的泄漏要看 `kmemleak` 或对比 `slabtop` 与 `/proc/slabinfo` 的对象数，`kmemleak` 在大内存机器上一次扫描可能耗时数十秒且误报率不低，更适合复现环境；`slabtop` 差分开销极低，常见模式有 dentry 与 inode 缓存因为反复遍历目录而膨胀、`sock_inode_cache` 增长说明 socket 没关、`kmalloc-*` 增长不回落可能是驱动或内核模块的问题。

`kmemleak` 的误报率不低，因为内核里有大量通过偏移量间接引用的结构，扫描器识别不到这些引用就会误判；`bpftrace` 自带的 `memleak.bt` 跟踪 `kmalloc`、`kmem_cache_alloc` 等分配入口，按调用栈聚合并报告在观察窗口内没有对应释放的分配，它比 `kmemleak` 更轻，但更依赖内核符号与配置。

还要区分真泄漏与缓增长：缓存按设计填充、连接池按流量扩容、JIT 编译随代码路径增加都会让内存慢慢抬高，判断标准是增长是否有界；如果没有上限设计，哪怕当前速率很低，它也是容量设计缺陷而不是泄漏 bug，修复方式是给增长加上界。

JVM 场景还有一个额外维度：每次 Full GC 之后堆占用如果逐次抬高，那是堆内泄漏；堆稳定而进程 PSS 持续涨，则是堆外泄漏，常见于元空间、直接缓冲、本地库与线程栈。

排查堆外可以用 `-XX:NativeMemoryTracking=summary` 配合 `jcmd <pid> VM.native_memory summary` 看各区域，再用 `baseline` 与 `diff` 看谁在增长，堆与 GC 的结构细节归 [[Java/JVM/13 JVM 内存问题实战——OOM、内存泄漏与堆外内存|JVM 内存问题实战]]，这里只保留它与 Linux 账本的交界。

容器 limit 也不应只按 `-Xmx` 设置，而要覆盖 `-Xmx`、Direct Memory、Metaspace、线程数乘栈大小、Code Cache 与安全余量，公式算出的是下限，生产上还要给突发分配留出余量。

```bash
$ jcmd 1234 VM.native_memory summary
Total: reserved=56789MB, committed=32145MB
-                 Java Heap (reserved=32768MB, committed=32768MB)
-                     Class (reserved=1084MB, committed=45MB)
-                    Thread (reserved=12345MB, committed=12345MB)
-                      Code (reserved=245MB, committed=45MB)
-                        GC (reserved=512MB, committed=512MB)
```

NMT 里的 `reserved` 是虚拟地址空间预留，`committed` 才是实际提交的物理内存，容器 OOM 排查要看 `committed` 各项之和是否接近 limit；单次 summary 只能给出静态画像，`baseline` 与 `diff` 才能暴露哪个区域在增长，这比单次快照更有诊断价值。

如果是容器 OOM 但堆未满，常见原因是 Direct Memory 泄漏或 Metaspace 泄漏，前者常见于 Netty 的 ByteBuf 未 release，后者常见于动态生成类未卸载；`jcmd <pid> VM.classloader_stats` 看类加载器加载的类数与 Metaspace 块大小，持续增长的非启动类加载器就是方向。

还有一种常见差额是 glibc 的 ptmalloc 保留内存，NMT committed 稳定在 8 GB 而容器 RSS 缓慢爬到 12 GB，差额可能是 arena 里已释放但未归还给内核的内存，可以用 `MALLOC_ARENA_MAX=2` 限制 arena 数量或换用 jemalloc 验证。

泄漏排查还有一个容量设计视角：无界缓存、无界队列与不断累积的本地集合即使增长很慢也会在几个月后把内存吃满，它们不是某个分配点漏了 `free`，而是缺少上限与淘汰策略，发现这类问题时修的是容量边界而不是逐个分配栈。

## 回收压力、Swap 与缓存：看等待，不要只看余量

`available` 回答的是「还剩多少」，它不回答「为了腾出空间，代价有多大」；内存利用率 95% 的机器可能毫无压力，因为可回收缓存撑得住，利用率 60% 的机器也可能天天直接回收，因为那 60% 全是不可回收的匿名页与大页。

**PSI 度量的是等待时间，不是内存余量，它比 `available` 更接近「现在有多难受」。** 内核 4.20 引入的 `/proc/pressure/memory` 给出 `some` 与 `full` 两行，`some` 是至少有一个任务因为内存停住的时间占比，`full` 是所有非空闲任务都因为内存停住的时间占比，前者上升可能只是某个批处理进程在等，后者上升才是全局饱和信号。

```bash
$ cat /proc/pressure/memory
some avg10=12.34 avg60=5.67 avg300=1.89 total=823456789
full avg10=8.90 avg60=2.34 avg300=0.67 total=456789012
```

`avg10`、`avg60` 与 `avg300` 是三个窗口内的占比，`total` 是累计微秒数，做差分可以得到任意窗口的占比；`full avg10` 超过 5% 基本可以判定存在明显回收压力，超过 20% 说明系统已经在抖动边缘，具体阈值要结合业务基线校准。

cgroup v2 下每个 cgroup 也有自己的 `memory.pressure`，语义相同，容器里看这个文件才能区分是这个容器在等内存还是宿主机整体在等内存。

```bash
$ grep -E '^(pgscan|pgsteal|allocstall|pgmajfault|pgfault|compact_stall|thp_fault_fallback)' /proc/vmstat
pgscan_kswapd      120345678
pgscan_direct        2345678
pgsteal_kswapd     118900000
pgsteal_direct       2100000
allocstall            82341
pgmajfault           128934
compact_stall         12043
thp_fault_fallback     5678
```

这些是自启动以来的累计值，必须做差分，`pgscan_kswapd` 与 `pgsteal_kswapd` 增长说明内核在后台提前整理内存，在缓存多的机器上是常态。

`pgscan_direct` 增长意味着分配路径上的进程被迫同步回收，每次都可能带来毫秒到数十毫秒的延迟，`allocstall` 是直接回收发生的次数，比 `pgscan_direct` 更适合做告警，因为它是事件计数而不是工作量计数。

`pgmajfault` 是主缺页次数，它不代表首次分配失败，而代表这个页需要从磁盘取回，匿名页的主缺页来自 Swap 换入，文件页的主缺页来自缓存未命中后重新读盘，所以 `pgmajfault` 持续走高说明工作集装不下内存，而不是分配慢。

`sar -B` 的 `%vmeff` 是 `pgsteal` 除以 `pgscank` 与 `pgscand` 之和，接近 100% 说明扫到的页几乎都能回收，跌到 30% 以下说明内核扫了大量活跃页却收不回来，继续扫描只是在反复触碰热页。

`sar -B 1 5` 把页面活动整理成每秒速率，适合长时间观察，`pgpgin/s` 与 `pgpgout/s` 是每秒换入换出的页数，`fault/s` 与 `majflt/s` 是缺页速率，`pgscank/s` 与 `pgscand/s` 区分后台回收与直接回收的扫描量，`%vmeff` 则把投入和产出放在一起。

```bash
$ sar -B 1 5
10:20:01  pgpgin/s pgpgout/s   fault/s  majflt/s  pgfree/s pgscank/s pgscand/s pgsteal/s    %vmeff
10:20:02   1234.56    567.89  34567.89      0.00  45678.90  12345.00      0.00  12300.00     99.63
10:20:03    234.56   4567.89  23456.78      5.67  34567.89  23456.00    890.00  23000.00     87.45
```

第二行里 `majflt/s` 从 0 升到 5.67，同时 `pgscand/s` 出现 890，说明这段时间里既有直接回收又有从磁盘取回的主缺页，两条线要放在同一条时间轴上读；`sar -r` 提供历史曲线，其中 `kbavail` 列才对应 `MemAvailable`，`%memused` 基于 `used` 计算，同样有前面说的口径问题。

水位线三档、LRU 排队、kswapd 与直接回收的分工，我在 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]] 那一篇里已经详细讲过，这里只借用它的回收计数。

很多机器上 `vmstat` 的 `swpd` 长期是几百兆甚至几个 G，因为一些很久不访问的匿名页被换出去以后就再也没回来，这是一次性沉淀而不是持续抖动；真正有意义的信号是 `si` 与 `so` 的速率，也就是每秒换入换出的千字节数，`sar -W` 的 `pswpin/s` 与 `pswpout/s` 单位是页每秒，两者差一个页大小。

**只有换入与换出同时持续，才叫 Swap 抖动；单看 `swpd` 只会得到假阳性。** 只有换出没有换入，说明系统紧张过一阵，工作集缩小之后已经自愈；换出之后紧跟着换入，说明那些页还在工作集里，内核把它们赶出去又被立刻要回来，此时 `vmstat` 的 `si`、`wa` 与 `b` 会同时上升，基本可以确认不是 CPU 或磁盘瓶颈。

换出与换入的路径、`swappiness` 的真实语义以及 zram 与 zswap 的差别，见 [[Linux/内存管理/05 Swap机制：磁盘充当内存的代价与边界|Swap 机制]]，这里只强调 `swappiness` 不是开关，设成 0 在内存真不够时仍然会换出匿名页，或者更早触发 OOM。

```bash
$ sar -W 1 5
10:30:01     pswpin/s   pswpout/s
10:30:02         0.00        0.00
10:30:03       512.00       48.00
10:30:04      1024.00       64.00
```

`pswpin/s` 与 `pswpout/s` 是每秒换入换出的页数，连续几个采样周期同时非零就是抖动；要定位哪个进程在 Swap，可以按 `/proc/<pid>/status` 的 `VmSwap` 排序，`smaps` 里还有按 VMA 拆分的 `Swap` 与 `SwapPss`，`SwapPss` 与 `Swap` 的关系跟 `Pss` 与 `Rss` 一样，共享匿名页在 `Swap` 里重复计算，`SwapPss` 才是分摊后的量。

`swappiness` 调节的是回收时对匿名页与文件页的相对倾向，它不是一个开关；设成 0 时，如果文件页已经不够回收而内存压力仍然很大，内核还是会换出匿名页，否则就只能触发 OOM，所以在内存确实不够的场景下，设成 0 换来的不是「不 Swap」，而是「更早 OOM」。

对数据库这类有自己缓存管理的进程，把 `swappiness` 调低确实有意义，因为它让内核优先回收文件页而不是换出进程的匿名页，减少一次不必要的 I/O 往返，但前提是这台机器有足够的空闲内存或可回收缓存，否则低 `swappiness` 只是把压力提前转换成 OOM。

zram 是一块压缩后的内存块设备，换出是压缩进内存、换入是解压，全程没有磁盘 I/O，代价从 I/O 延迟变成了 CPU 时间与压缩比，对零页、文本、结构化数据收益明显，对图片、压缩包几乎没有收益；zswap 是折中方案，作为 Swap 的前端缓存，把即将换出的页压缩后留在内存里，只有内存不够时才真正写到后端 Swap 设备，三者的 `pswpin` 与 `pswpout` 都会增长，单看计数无法区分，要结合 `wa` 与 CPU 的 `sy` 占比判断。

`vfs_cache_pressure` 控制内核对 dentry 与 inode 缓存的回收倾向，默认 100 表示按正常比例回收，调大它会让元数据缓存更容易被回收，代价是目录遍历与路径解析重新读盘，调小它则让元数据缓存留得更久，内存紧张时回收压力会集中到其他类型。

Swap 的介质直接决定抖动代价，磁盘 Swap 的换出是顺序写、换入是随机读，机械盘上是毫秒级，SSD 上是几十到几百微秒，网络存储上可能更高；网络存储或云盘上的 Swap 还要考虑后端抖动与限速，容器宿主机通常根本不给 Swap，让内存压力直接暴露给 OOM 与配额管理。

缓存命中率有两个不同的读法，一是 page cache 的读写命中率，`cachestat` 直接给出 `HITS`、`MISSES`、`DIRTIES` 与命中率；二是回收后的回访率，也就是 `workingset_refault`，一个页被回收之后短时间内又被访问、必须重新读回来，refault 高说明被回收的页里包含着热数据。

```bash
$ cachestat 1 3
   HITS    MISSES  DIRTIES HITRATIO   BUFFERS_MB  CACHED_MB
   2048       128       16     94.1%           12      10240
```

`HITRATIO` 是 page cache 的读命中率，持续低于 50% 说明工作集超过可用缓存容量，若 `Cached` 很大而命中率很低，先检查是不是 tmpfs 与共享内存占了 `Shmem`；refault 则来自内核为回收页留下的影子项（shadow entry），页被回收时不是立刻遗忘，而是留下少量元数据，如果这个页在影子项还在的时候又被访问，内核就能识别出它刚被赶走又要回来，记一次 refault。

内核 6.5 新增了 `cachestat(2)` 系统调用，可以按文件的指定区间返回缓存驻留页、脏页、回写中页以及最近被驱逐页的计数，应用不必再挂 kprobe 就能程序化地查询自己那段数据的缓存命中情况，普通运维也可以用 `vmtouch` 看某个文件的缓存驻留比例。

如果 `pgscan_direct` 高而 refault 不高，说明内存确实不够；refault 高而 `pgscan_direct` 不高，说明回收策略在这个负载上过于激进，可以往回调 `vfs_cache_pressure` 或 cgroup 的 `memory.high`；`Shmem` 与 `Cached` 的比值则用来识别缓存里有多少是回收不掉的部分。

`workingset_refault_file` 高而 `pgscan_direct` 不高，说明回收策略过于激进；两者同时高说明内存实在不够，无论怎么回收都会伤到工作集；再配合 `workingset_activate_anon`、`workingset_activate_file` 一起看，refault 之后页被激活进入 active 链表，说明内核承认自己判断错了。

`Cached` 虚高还有两个来源：被 `mlock` 锁定的页不能被回收，却仍然算在进程 RSS 与 `Mapped` 里，数据库、RDMA 应用与某些 JVM 配置会锁定大块内存，表现为占用高、回收不掉但没有压力；只读映射的可执行文件与共享库干净且可丢弃，回收时直接丢掉，需要时再从文件读回，所以它们确实可回收，只是回收后会产生主缺页，表现为延迟毛刺。

## NUMA 与内存带宽：距离矩阵、numastat 与 STREAM

内存并不统一，在多路服务器上访问本地节点的内存和访问远端节点的内存，延迟可以差出两到三倍，带宽也不是每颗 CPU 都能平等拿到；这一节我们把「慢」拆成三件事：跨节点访问、TLB 缺失与内存带宽饱和。

**NUMA 优化的目标不是让内存「更多」，而是让计算和内存处在同一个节点。** Linux 把所有 NUMA 节点统一编号为 0、1、2……，物理上可以是插槽级，也可以是 AMD EPYC 在 NPS4 模式下的芯片内节点，软件只需要按 `numactl --hardware` 显示的节点编号做绑定，但理解物理拓扑有助于解释距离矩阵里 10、21 或 40 这些数字。

```bash
$ numactl --hardware
available: 2 nodes (0-1)
node 0 cpus: 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15
node 0 size: 128675 MB
node 1 cpus: 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31
node 1 size: 131072 MB
node distances:
node   0   1
  0:  10  21
  1:  21  10
```

`node distances` 里的 10 是本地访问的基准，21 表示 Node 0 访问 Node 1 的相对代价，这个矩阵直接反映了互联拓扑；`lstopo --no-io` 可以把 CPU、缓存与内存控制器的关系画成拓扑图，适合在绑核之前先确认物理位置。

把两个节点画成一张图，本地与远端访问的差别就很直观，你可以把它和 `numactl --hardware` 的距离矩阵对照着看。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph N0["NUMA Node 0"]
        CPU0["CPU 0-15"]
        MEM0["本地内存 Bank 0"]
    end
    subgraph N1["NUMA Node 1"]
        CPU1["CPU 16-31"]
        MEM1["本地内存 Bank 1"]
    end
    CPU0 -.->|"本地访问 距离 10"| MEM0
    CPU1 -.->|"本地访问 距离 10"| MEM1
    CPU0 ==>|"远端访问 距离 21<br/>经 UPI 或 Infinity Fabric"| MEM1
    CPU1 ==>|"远端访问 距离 21"| MEM0
    classDef local fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef remote fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class MEM0,MEM1 local
    class CPU0,CPU1 remote
```

如上图所示，距离矩阵里的 10 与 21 对应的是本地内存控制器与跨插槽互联的代价，NUMA 比率通常为 2 到 3 倍，在内存密集型应用里如果大量数据分配在远端节点，吞吐可能损失 30% 到 50%。

```bash
$ numastat
                           node0         node1
numa_hit             12345678901   23456789012
numa_miss                  12345           678
numa_foreign                 678         12345
interleave_hit               123           456
local_node           12345678000   23456789000
other_node               12901            12
```

`numa_miss` 是本地分配失败、溢出到远端的次数，`numa_foreign` 是别的节点溢出到本节点的次数，两者都是累计值，要看增长率而不是绝对值；`numa_hit` 除以 `numa_hit + numa_miss` 是本地分配命中率，健康的机器通常在 95% 以上，同时还要结合每个节点的使用率看负载是否均衡。

```bash
$ numastat -p 1234
Per-node process memory usage (in MBs) for PID 1234 (java)
                 Node 0          Node 1           Total
Huge                 0.00            0.00            0.00
Heap              3456.78          567.89         4024.67
Stack                1.23            0.00            1.23
Private           1234.56            0.00         1234.56
Total             4692.57          567.89         5260.46
```

一个跑在 Node 0 CPU 上的进程如果有 568 MB 堆落在 Node 1，那部分访问就是远端访问；`numastat -p` 定位进程分布，`numastat` 定位系统级健康度，两者配合使用，必要时再看 `numactl --hardware` 的容量与 `/proc/zoneinfo` 的水位。

```bash
$ numactl --cpunodebind=0 --membind=0 ./service
$ numactl --cpunodebind=0 --preferred=0 ./service
$ numactl --interleave=all ./large_memory_service
```

三种策略对应三种取舍：`--membind` 严格绑定，内存不足时报错而不溢出，适合工作集小于单节点容量的延迟敏感服务；`--preferred` 优先本地、不足时溢出，比 `membind` 安全；`--interleave` 以页为单位轮流分配到所有节点，用一部分远端访问换取多节点内存控制器的带宽，适合大幅顺序扫描的内存数据库与批处理。

JVM 的 `-XX:+UseNUMA` 会让 G1 的 Region 按节点分组，GC 线程优先扫描本地 Region，把跨节点流量降下来；多线程进程的线程可能分布在多个节点上，Node 0 的线程希望内存在 Node 0，Node 1 的线程希望内存在 Node 1，这时要么做线程级绑定与内存级绑定，要么用 interleave 换带宽，没有一种策略能同时满足所有线程。

NUMA 与 GC 的交互也值得记住，标记阶段遍历对象图是读密集且随机访问，预取器帮不上忙，跨节点延迟会全额暴露；复制阶段是读写的流式搬运，对带宽敏感，跨节点时还会与业务线程争抢互联带宽，所以大堆 JVM 要么按节点分 Region，要么把堆控制在单节点容量内。

默认策略是 first-touch，谁先碰这块内存就分配在谁所在的节点，所以 JVM 堆如果由主线程初始化、GC 线程与业务线程分布在不同节点，访问天然会跨节点。

内核 `numa_balancing` 会自动扫描页表并在访问模式偏斜时迁移页面，代价是迁移与 TLB shootdown 带来的抖动，已经手动绑定且延迟敏感的服务通常关掉它，或者直接用 `numactl` 在启动时绑定，因为运行中再绑不会迁移已经分配的内存。

AutoNUMA 从 3.8 开始支持，默认 `kernel.numa_balancing=1`，它定期扫描进程页表，把部分页面标记为不可访问，进程访问时触发 page fault，内核记录访问该页的 CPU 所在节点，如果页面与 CPU 不在同一节点就迁移页面。

定期扫描与标记有约 1% 到 3% 的 CPU 开销，页面迁移还会引发短暂的 TLB shootdown，对访问模式交替或均匀分布的应用，迁移后可能很快又被另一个节点访问，所以延迟敏感且已经手动绑定的服务常把它关掉。

网卡所在的 NUMA 节点也值得确认，`cat /sys/class/net/eth0/device/numa_node` 能看到它的位置，网络密集型应用如果跑在另一个节点，数据包要先跨节点再被处理；Kubernetes 里单 NUMA 节点绑定属于平台能力，通常由 CPU Manager 与 Topology Manager 配合完成。

多网卡服务器可能 `eth0` 与 `eth1` 落在不同节点，用 `eth0` 收包、`eth1` 发包的应用要让网卡、线程与内存在同一节点，bonding 轮流使用两块网卡时很难保证 NUMA 亲和性，此时用 interleave 让内存跨节点比强行绑一个节点更稳妥。

容器场景的 NUMA 策略还受调度器约束，Kubernetes 的 Topology Manager 要配合 CPU Manager 的 `static` 策略，才会尝试把 Pod 的 CPU 与内存对齐到同一个 NUMA 节点，普通共享 CPU 的 Pod 仍然可能被调度到多个节点上，业务侧不能假设平台已经替它做了绑定。

内存带宽是另一个独立维度，现代服务器 CPU 支持多通道 DDR4 或 DDR5，以 8 通道 DDR4-3200 为例，每通道 3200 MHz 乘 8 字节得到 25.6 GB/s，总带宽上限约 204.8 GB/s。

DDR5 相比 DDR4 频率更高，每通道还有两个子通道，8 通道 DDR5-4800 的理论带宽约 307 GB/s，比 DDR4-3200 的 204 GB/s 高 50%，但延迟没有显著改善，所以 DDR5 升级对带宽饱和的应用有效，对延迟敏感的应用收益有限。

当应用的访问速率接近这个上限，加核不再有帮助，甚至因为更多线程争抢同一内存控制器而让每核有效带宽下降，所以带宽饱和时的第一反应不该是加 CPU，而是先确认瓶颈是不是内存。

**延迟敏感的场景要的是本地性，带宽敏感的场景要的是分散，这两种优化方向相反。** 判断带宽是否饱和，可以用 STREAM 测实际可达的 Copy、Scale、Add 与 Triad 带宽，Triad 通常最接近峰值，数组大小要远大于 LLC 容量，否则测到的是缓存带宽。

也可以看 `perf stat` 的 `LLC-load-misses` 与 IPC，LLC 缺失高且 IPC 低时高度怀疑带宽饱和，但 LLC 缺失高也可能是延迟问题，要结合带宽利用率与访问延迟区分。

带宽利用率超过 80% 且延迟升高，是带宽饱和；带宽利用率低但延迟高，是延迟问题，可能是 TLB 缺失或 NUMA 远端访问，所以 LLC 缺失高只说明访问穿透到了 DRAM，并不能单独证明带宽饱和。

```bash
$ gcc -O3 -march=native -fopenmp -DSTREAM_ARRAY_SIZE=100000000 stream.c -o stream
$ OMP_NUM_THREADS=32 numactl --interleave=all ./stream
Function    Best Rate MB/s  Avg time     Min time     Max time
Copy:           145678.9     0.010958     0.010953     0.010973
Triad:          158901.2     0.015163     0.015158     0.015173
```

Triad 达到 158.9 GB/s，对照 204.8 GB/s 的理论峰值，利用率约 77%，这是正常的，刷新与协议开销会拿走一部分；同样的测试用 `--membind=0` 只跑单节点，带宽会明显低于 `--interleave=all`，这也是为什么延迟敏感的单线程服务要本地绑定，而带宽敏感的大规模扫描适合交错分配。

STREAM 的四种操作 Copy、Scale、Add 与 Triad 代表不同的读写比，Triad 读两个数组写一个数组，对内存控制器压力最大，通常最接近真实负载；线程数太少打不满带宽，太多会带来调度开销，通常按物理核数配置，并注意线程是否都集中在 Node 0，那样只测了单节点带宽。

内存优化有一条优先级：先做缓存优化，用数据结构、访问模式与分块提高复用率，再做大页优化减少地址翻译，最后才做 NUMA 优化把远端 DRAM 变成本地 DRAM；缓存优化收益最大，因为它避免的是 DRAM 访问本身，NUMA 优化只是把 120 纳秒的远端访问变成 40 纳秒的本地访问，两者不在一个量级上。

内存密集型应用还要注意数据结构与访问模式对带宽的影响，SoA（Structure of Arrays）把同名字段连续存放，访问某一列时不会把无关字段一起加载进缓存行，AoS 则会把整块结构搬进来；列式存储与顺序扫描之所以对带宽友好，正是因为它们只搬需要的字节。

如果瓶颈是单次访问延迟，优化方向是本地绑定、缩小工作集与减少 TLB 缺失；如果瓶颈是总吞吐，优化方向是 interleave、顺序访问与提高并行度；两者的目标函数不同，拿带宽优化的手段去治延迟，往往会让延迟更差。

`perf stat -e uncore_imc/data_reads/,uncore_imc/data_writes/` 可以读 Intel 内存控制器的读写字节数，但 uncore 事件依赖具体微架构，在虚拟机里通常不可用；另一个常见的早期信号是多核带宽稀释，单核能跑出 150 GB/s 的测试，32 核同时跑可能只到 180 GB/s 而不是 32 倍，因为内存总线是共享资源。

NUMA 运行时访问质量可以用 `perf stat -e node-loads,node-load-misses` 观察，具体事件名依架构而异，先用 `perf list` 确认。

## 大页与 perf：TLB、THP 与分配点的采样

TLB 是页表项的硬件缓存，4 KiB 页下 L2 TLB 一两千个条目只能覆盖几 MB 到十几 MB 的地址空间，一个 32 GiB 堆的 JVM 工作集远超这个范围，每次 TLB 缺失都要走 4 级页表，多出几次内存访问。

2 MiB 大页把单个条目覆盖的范围扩大 512 倍，1 GiB 大页再扩大 512 倍，这是大页存在的全部理由；页表层级、TLB 缺失的代价与显式大页的机制，我在 [[Linux/内存管理/07 大页内存 HugePage：TLB Miss的终极解法|大页内存]] 那一篇里已经拆过，这里只讲怎么量、怎么配、什么时候不该用。

大页有两种来源，显式大页（HugePages）是启动时或运行时预分配的 2 MiB 或 1 GiB 连续物理页，应用通过 `mmap` 的 `MAP_HUGETLB`、libhugetlbfs 或 JVM 的 `-XX:+UseLargePages` 使用；透明大页（THP）由内核自动把符合条件的 4 KiB 匿名页合并成 2 MiB，应用不需要改代码。

```bash
$ grep -i huge /proc/meminfo
AnonHugePages:      1234567 kB
HugePages_Total:       1024
HugePages_Free:         512
HugePages_Rsvd:          64
HugePages_Surp:           0
Hugepagesize:          2048 kB
```

`HugePages_Total` 是预分配的显式大页总数，`HugePages_Free` 是其中空闲的，`HugePages_Rsvd` 是已保留但尚未使用的，`AnonHugePages` 则是 THP 已经分配的匿名大页。

显式大页需要在启动早期分配，因为运行久了内存碎片化，连续 2 MiB 块会变少，内核启动参数 `hugepages=4096` 比运行时写 `vm.nr_hugepages` 更可靠；预分配的大页是独占的，应用不用也不会还给普通内存，所以数量要按实际工作集设置，不要凭感觉配大。

NUMA 机器上还可以按节点写 `/sys/devices/system/node/node0/hugepages/hugepages-2048kB/nr_hugepages`，让绑在 Node 0 的应用拿到本地大页，避免省下 TLB 缺失又引入远端访问。

```c
void *buf = mmap(NULL, 2 * 1024 * 1024,
                 PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANONYMOUS | MAP_HUGETLB,
                 -1, 0);
if (buf == MAP_FAILED)
    perror("mmap hugetlb failed");
```

显式大页不够时 `mmap` 会失败，不会悄悄退回 4 KiB 页，这是它与 THP 最大的行为差别；除了改代码，也可以用 libhugetlbfs 的 `LD_PRELOAD` 替换 `malloc`，或者让 JVM 用 `-XX:+UseLargePages` 与 `-XX:+UseHugeTLBFS`，前者更显式、控制力更强，后者对应用透明但更依赖系统配置。

2 MiB 大页的 TLB 条目数仍然有限，工作集到几十 MB 以上就会溢出，1 GiB 大页把覆盖范围再扩大 512 倍，适合 TB 级工作集的内存数据库，但它需要 BIOS 与内核启动参数 `hugepagesz=1G` 支持，必须启动时预分配，而且分配一个 1 GiB 大页就占掉 1 GiB，普通应用用 2 MiB 就够。

THP 的配置在 `/sys/kernel/mm/transparent_hugepage/enabled`，可选 `always`、`madvise` 与 `never`；`always` 对所有匿名页尝试大页，`madvise` 只对显式调用 `madvise(MADV_HUGEPAGE)` 的内存使用大页，`never` 完全关闭。

```bash
$ cat /sys/kernel/mm/transparent_hugepage/enabled
[always] madvise never
$ cat /sys/kernel/mm/transparent_hugepage/defrag
[always] defer defer+madvise madvise never
```

方括号里是当前生效的模式，Redis 官方建议设为 `never` 或 `madvise`，并把 defrag 设为 `defer+madvise`，永久配置可以写进 systemd 单元或启动脚本；数据库通常用 `madvise`，让数据库自己决定哪段内存值得大页。

生产上更常用 `madvise` 配合应用按需声明，因为 `always` 会让 `khugepaged` 在后台扫描与合并，带来不可控的延迟抖动。

**THP 的问题不在「大」，而在「自动」：分配、合并与写时复制的时机不完全受你控制。** THP 需要连续的 2 MiB 物理内存，运行久了分配失败率会上升，`thp_fault_fallback` 记录想要大页却退回 4 KiB 的次数，`thp_split_page` 记录大页被分裂回小页的次数。

`fork()` 之后子进程写大页内任意一个字节都会触发整个 2 MiB 的写时复制，这对 Redis 的 `BGSAVE` 这类靠 `fork()` 快照的进程会造成内存膨胀，所以 Redis 官方建议禁用 THP。

THP 的 defrag 配置在 `/sys/kernel/mm/transparent_hugepage/defrag`，`defer+madvise` 表示只对 `madvise` 标记的内存做延迟整理，避免在分配路径上同步整理带来的毫秒级停顿；`compact_stall` 增长说明分配大页时被迫等待内存整理，往往表现为延迟毛刺而不是吞吐下降。

**大页优化的是地址翻译，不是数据加载，它替代不了缓存优化。** 如果应用的工作集只有几 MB，4 KiB 页的 TLB 已经能覆盖，大页没有收益还可能浪费内存。

先用 `perf stat -e dTLB-loads,dTLB-load-misses,iTLB-loads,iTLB-load-misses` 看 TLB 缺失率，数据 TLB 缺失率超过 3% 再考虑大页，同时也要确认 LLC 缺失与访问模式，随机访问大数组的问题更多在缓存而不是 TLB。

要用好 `perf` 与 `bpftrace`，先要知道内核的内存分配路径上有哪些可以挂的点，下面这张图把缺页入口、物理页分配、慢路径回收与三个工具落点放在一起。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["应用访问内存或 malloc"] --> PF["缺页入口 handle_mm_fault"]
    PF --> ALLOC["物理页分配 __alloc_pages"]
    ALLOC --> OK["分配成功"]
    ALLOC --> SLOW["慢路径：唤醒 kswapd 或直接回收"]
    SLOW --> DR["try_to_free_pages<br/>对应 allocstall 计数"]
    DR --> SWAP["匿名页换出<br/>对应 pswpout 计数"]
    DR --> FAIL["回收失败"]
    FAIL --> OOM["memcg OOM 或全局 OOM Killer"]
    PF -.-> P1["perf -e page-faults：缺页频率与调用栈"]
    ALLOC -.-> P2["bpftrace：统计分配栈与字节数"]
    DR -.-> P3["bpftrace：抓直接回收调用栈"]
    classDef path fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef hook fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class APP,PF,ALLOC,OK,SLOW,DR,SWAP,FAIL,OOM path
    class P1,P2,P3 hook
```

如上图所示，`handle_mm_fault` 对应谁在访问，`__alloc_pages` 对应谁在分配，`try_to_free_pages` 对应谁在被迫回收，搞清楚每个工具挂在哪里，比记住命令语法更有用。

```bash
$ perf stat -e page-faults,minor-faults,major-faults,dTLB-load-misses,dTLB-loads \
            -p $(pgrep -f java | head -1) -- sleep 30
```

`page-faults`、`minor-faults` 与 `major-faults` 是软件事件，由内核在缺页处理里累加，开销通常在 1% 以下，可以长时间挂；dTLB 系列是硬件事件，是否可用取决于 CPU 与 PMU，`perf list` 里查不到就说明这台机器没有对应的计数器，虚拟机里往往尤其受限。

`perf record -e page-faults -g` 把缺页事件与调用栈一起采下来，回答哪个代码路径在大量缺页；缺页率高的进程在默认设置下会生成巨大的样本文件，`perf` 自己的 buffer 也要占内存，用 `-F` 限定采样频率比默认周期更可控；`perf record -g -e cycles` 采的是 CPU 周期，回答 CPU 花在哪里，不是内存在哪里。

缺页从硬件异常到内核处理的完整旅程，可以回看 [[Linux/内存管理/03 缺页异常：一次内存访问的完整旅程|缺页异常]]，这里只把它当成一个可以挂采样点的事件源。

要定位内存层次的访问热点，需要 `perf mem` 依赖 PEBS 或 SPE，配合 `perf mem report --sort=mem`，或者用 `perf c2c` 找伪共享与缓存行竞争；这两者对硬件有要求，在虚拟机里通常不可用。

```bash
$ perf mem record -a -- sleep 10
$ perf mem report --sort=mem
$ perf c2c record -a -- sleep 10
```

`perf mem` 需要 PEBS 或 SPE 支持，`perf c2c` 用来找多线程之间共享缓存行的伪共享，两者在虚拟机上通常不可用；如果 `perf list` 里没有 `dTLB-load-misses` 或 `node-load-misses`，不要硬套命令，应该用大页前后的缺页数、吞吐与延迟对比来间接判断。

`bpftrace` 的价值在于能挂到具体函数上并聚合，例如挂 `kprobe:__alloc_pages_noprof` 统计各进程分配字节数，挂 `kprobe:try_to_free_pages` 抓直接回收的调用栈，挂之前先用 `bpftrace -l 'kprobe:__alloc_pages*'` 确认符号名，因为较新内核把入口拆成了带 profiling 钩子与不带钩子的版本。

```bash
$ bpftrace -e '
kprobe:__alloc_pages_noprof {
  @bytes[comm] = sum(4096 << arg1);
}
interval:s:5 { print(@bytes); clear(@bytes); }
'
```

这个脚本按进程统计 5 秒内的页分配次数与总字节数，`arg1` 是分配阶数，`4096` 左移 `arg1` 位就是字节数；用聚合映射而不是逐条 `printf` 是 `bpftrace` 在生产可用的前提，每条事件都打印会把探针变成写日志的瓶颈。

`fentry` 与 `fexit` 基于 BTF 的类型信息挂载，开销比 `kprobe` 低，在分配路径这种高频函数上差别能被业务感知到。

```bash
$ bpftrace -e '
kprobe:try_to_free_pages { @stack[comm, kstack] = count(); }
interval:s:10 { print(@stack); exit(); }
'
```

这个脚本抓直接回收的调用栈，回答是谁把系统逼到直接回收；用 `count()` 聚合而不是 `printf` 逐条打印，是生产可用的前提，每条事件都走一次 `printf` 会把探针变成写日志的瓶颈，几万次每秒就能把 CPU 吃满。

`bpftrace` 自带的 `memleak` 工具跟踪 `kmalloc`、`kmem_cache_alloc` 等分配入口，按调用栈聚合并报告观察窗口内没有对应释放的分配，用法是 `bpftrace /usr/share/bpftrace/tools/memleak.bt -p <pid> 60`；它比 `kmemleak` 轻，但要求在分配与释放路径上都有探针，依赖内核版本与配置。

**观测本身有成本，在内存最紧张的时候，最重的工具往往最先压垮系统。** 反例有几条：在 `available` 只剩 200 MiB 的机器上启动 `bpftrace`，它自己的映射与栈存储可能就是压垮系统的最后一根稻草；`perf record -a -g` 全系统抓栈会让每个 CPU 都采样并展开调用栈，带来 cache 污染与内存带宽消耗。

把采样频率调到 9999 Hz 没有意义，内存问题的分析几乎不需要这个精度；生产上开 `valgrind` 会把响应时间放大一个数量级，超时重试可能引发雪崩。

阅读 `perf record` 的结果前先看 `lost` 计数，丢了样本说明缓冲区不够或频率过高，此时的火焰图是残缺的；`perf stat -p $(pgrep -f java)` 在 `pgrep` 返回多个 PID 时会报参数错误，返回零个时你会得到一张全零的表并以为一切正常。

**调优的次序是分类、量化、单变量、复核与回退，跳过分类直接调参只会制造更难排查的系统。** 先用回收计数与 PSI 判断是分配失败、回收压力、Swap 抖动、碎片还是泄漏五类里的哪一类，记录当前基线，再一次只改一个参数，用同一组计数与业务 P99 复核，最后写清回退条件与观察窗口。

内存参数的效应往往不是即时的，`watermark_scale_factor` 要几十分钟才稳定，`swappiness` 要等一次回收周期，观察窗口太短会得出错误结论。

具体到参数，`memory.high` 是 `max` 之下的缓冲带，超过 `high` 后在分配路径上同步回收，效果是限流而不是杀进程，通常取 `max` 的 80% 到 90% 作为起点，代价是这段时间里容器延迟上升，PSI 会把它体现出来。

`watermark_scale_factor` 相对 `min_free_kbytes` 更随内存规模自动缩放，在混合机型环境里更安全，调大它会让 kswapd 更早更频繁地被唤醒，后台回收的 CPU 消耗随之上升。

把判据收拢成五类，调优的方向就清楚了：分配失败看 `allocstall` 与 `oom_kill`，旋钮只能改变谁被杀，不能改变内存不够这个事实；回收压力看 `pgscan_direct`、PSI `full` 与 `%vmeff`，解法是降低工作集或提前回收。

Swap 抖动看 `pswpin` 持续与 `wa` 上升，解法是减少匿名页或换 Swap 介质；碎片看 `compact_stall` 与 `thp_fault_fallback`，解法是提前整理或改用显式大页；泄漏看 PSS 单调上升、回收后不回落，旋钮全都无效，必须改代码。

调优的五步纪律可以再收拢一下：先分类，只用回收计数与 PSI 确定属于哪一类压力；再量化，记录 `pgscan_direct` 每秒增量、PSI `full avg10`、`allocstall` 每秒次数与业务 P99；然后单变量，一次只改一个参数；再用同一组基线复核；最后写清回退条件与观察窗口。

参数之间是有耦合的，调低 `swappiness` 会让文件页承担更多回收压力，进而改变 `vfs_cache_pressure` 的效果；调高 `min_free_kbytes` 会减少可用缓存，进而改变缓存命中率；同时改三个参数，出了问题无法归因。

在较新的内核上，MGLRU 与 `memory.reclaim` 改变了回收的粒度与触发方式，`memory.reclaim` 允许用户态主动对某个 cgroup 发起有上限的回收，比等到 `memory.high` 触发更可控；使用这些能力前先确认内核版本与 cgroup v2 环境，老内核上没有对应文件。

常用的观测入口还有 `/proc/zoneinfo` 看每个 zone 的水位，`slabtop` 看内核 slab 的分布，`pidstat -r` 看进程级 RSS 增长，`vmstat 1` 看 `si`、`so`、`wa` 与 `b` 的联动；至于 counter、tracing 与 profiling 的通用方法、`perf` 与 `ftrace` 的关系，可以结合 [[Linux/性能工程/02 性能观测体系——Counters、Tracing、Profiling 与 proc、ftrace、strace|性能观测体系]] 一起看。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 内存从观测到调优的整条工具链：先用口径、时点与代价三条公理拆开 `free`、`/proc/meminfo`、`smaps_rollup`、PSS 与容器三本账，再沿着 OOM 报告者与泄漏增长区域进入进程内外工具，随后用 `vmstat`、PSI、`sar -B` 与 `cachestat` 判断回收压力、Swap 抖动与缓存回访，最后落到 NUMA 拓扑、`numactl`、内存带宽、HugePages、THP、`perf` 内存事件与 `bpftrace` 分配栈。

回顾整条主线，宿主账本回答要不要扩容，cgroup 账本回答这个租户该不该提 limit，进程账本回答是哪个进程在涨，三本账的数字对不上不是缺陷，而是共享页只记一次、内核内存不进进程账、RSS 重复计算的必然结果。

**内存调优没有放之四海而皆准的参数表，先确认口径，再判断分类，最后才动旋钮。** 同一个 `swappiness=10`，在有 Swap 且负载周期性突发的机器上是保护，在没有 Swap 的容器宿主机上是噪音；同一个 `min_free_kbytes`，在 8 GiB 的边缘节点上是必要的水位线，在 1 TiB 的数据库机器上是白占的一块空闲内存。

理解了这些工具的边界，你在下一次看到「内存告急」时就不会先敲 `drop_caches`，而是先问清楚这个数字属于哪一层、它是在说余量还是在说等待；接下来你可以转向文件系统与存储专栏的 Page Cache 与脏页回写，看看同一批内存页在文件读写与持久化路径上如何被记账。

## 参考资料

1. Brendan Gregg, *Systems Performance: Enterprise and the Cloud*, 2nd Edition, Chapter 7 "Memory" 与 Chapter 12 "Case Study", Pearson, 2020.
2. Brendan Gregg, *BPF Performance Tools*, Chapter 7 "Memory", Addison-Wesley, 2019.
3. Linux Kernel Documentation, *Filesystems: proc*（`/proc/meminfo`、`/proc/vmstat`、`smaps` 与 `smaps_rollup` 字段定义）: https://docs.kernel.org/filesystems/proc.html
4. Linux Kernel Documentation, *Administrator's Guide: sysctl/vm*（`min_free_kbytes`、`watermark_scale_factor`、`swappiness`、`vfs_cache_pressure` 的语义）: https://docs.kernel.org/admin-guide/sysctl/vm.html
5. Linux Kernel Documentation, *PSI - Pressure Stall Information*（`some` 与 `full` 的定义）: https://docs.kernel.org/accounting/psi.html
6. Linux Kernel Documentation, *Control Group v2*（`memory.current`、`memory.stat`、`memory.events`、`memory.high` 与 `memory.reclaim`）: https://docs.kernel.org/admin-guide/cgroup-v2.html
7. Linux Kernel Documentation, *NUMA Memory Policy* 与 *Transparent Hugepage Support*: https://docs.kernel.org/admin-guide/mm/numa_memory_policy.html、https://docs.kernel.org/admin-guide/mm/transhuge.html
8. John D. McCalpin, *STREAM: Sustainable Memory Bandwidth in High Performance Computers*: https://www.cs.virginia.edu/stream/
