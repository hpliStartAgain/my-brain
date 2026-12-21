---
title: "04 内存回收：kswapd、LRU与直接回收的博弈"
date: 2026-12-21
tags: [Linux, 内存管理, 内核, 性能优化]
keywords: [内存回收, kswapd, LRU, 水位线, 直接回收, swappiness, MGLRU, PSI, workingset, refault]
aliases: [内存回收, kswapd, LRU链表, 页回收, Page Reclaim]
---

# 04 内存回收：kswapd、LRU与直接回收的博弈

**摘要：**

在前面的文章里，我们沿着虚拟内存、物理内存管理、缺页异常一路走到 Page Cache 与脏页回写，已经知道干净的文件页可以随手丢弃、脏页要先落盘才能释放、匿名页在内存里则是唯一副本。今天我们把视角转到这些页的去留本身：当物理页帧即将用尽时，内核究竟依据什么决定回收、回收谁、由谁执行。文章先拆开水位线 min、low、high 的算术与行为分区，说明预警与兜底如何被分成两套路径；再走进 Active 与 Inactive 双链 LRU，看硬件访问位、影子条目与 refault 计数怎样支撑冷热判断；随后把匿名页与文件页的分离记账拆开，给出 swappiness 作为 200 份扫描预算分配系数的精确语义与 0、100、200 三个边界。接下来对照 kswapd 与直接回收两套执行者的成本结构，沿着 `__alloc_pages_slowpath()` 的重试链走到 OOM 的门口，并把 MGLRU、PSI 与 cgroup v2 主动回收放回这条主线里。读完之后，你应当能回答两个问题：内核凭什么判断哪些页可以让路，以及生产环境的内存压力该按什么顺序去观测与调优。

## 回收为什么发生：水位线上的三道刻度

在上一篇文章中，我为你详细讲解了 [[Linux/内存管理/03 缺页异常：一次内存访问的完整旅程|缺页异常]] 的完整旅程，也在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 里看过同一块内存是否含污带脏，回收成本可以相差六个数量级。而在更早的 [[Linux/内存管理/02 物理内存管理：Buddy System 与 Slab 分配器的设计哲学|Buddy System 与 Slab 分配器]] 那一篇里，我们已经看过页帧如何被登记、切分与归还，却还没有回答一个更直接的问题：当空闲页帧不够用时，内核从哪里把页要回来。

内存里的消耗者大致有三类，匿名页随进程的堆、栈与写时复制不断增长，文件页随一切读写缓存填满内存，Slab 里的 dentry、inode 等内核对象则随连接与文件的打开而累积。没有回收机制的操作系统只有两条路可走，要么在内存耗尽前拒绝新的分配，要么放任增长直到系统崩溃；内存回收提供了第三条路，它把「不再需要」的页收回来，让同一批物理页帧在时间维度上被反复使用。

这三类消耗者有一个共同点，它们都倾向于只增不减，而它们脚下那个由伙伴系统管理的页池却是有限的。分配器经营的是页帧的空间维度，负责把碎片防住、把锁竞争降下来，回收器经营的则是同一批页帧的时间维度，让此刻装在 A 进程里的页帧在下一刻可以交给 B 进程使用。

理解回收还要先纠正两个流行误解。第一个误解是认为回收的目标是腾出大量空闲内存，实际上空闲页帧是零产出的资产，内核真正维护的是一条安全水位，保证突发分配到来时有货可提；第二个误解是把回收的发生等同于内存不够，日常运行中水位从 high 漂到 low 再被 kswapd 拉回，是每台机器每分钟都在发生的正常循环。

所谓「不再需要」至少有三种含义。干净的文件页内容可以从磁盘重新读回，丢弃它的代价只是一次纯内存操作；脏文件页要先写回再释放，代价是一次毫秒级的 I/O；匿名页背后没有磁盘文件，必须写到 [[Linux/内存管理/05 Swap机制：磁盘充当内存的代价与边界|Swap 机制]] 的槽位里才能释放，代价是写 I/O 加上未来可能发生的读回。

**内存回收要解决的从来不是「内存够不够」，而是让有限的页帧在文件缓存、进程堆与内核对象之间持续流转。** 它维护的目标也不是大量空闲内存，而是一条安全水位，保证进程 fork、大块 mmap 触碰或者内核临时分配到来时有页可提。

这条安全水位由每个 Zone 的三条刻度组成，分别是 min、low 与 high。三条线把内存状态划成三个区间：free 高于 high 时一切照常；free 落到 low 以下时唤醒后台线程 kswapd 异步回收，直到水位重新回到 high；free 跌破 min 时，申请内存的进程只能自己在分配路径上同步回收，也就是后面要展开的直接回收。

水位线不是全局一份，而是每个 Zone 各自维护一组，这样做是为了让不同物理地址范围的分配各自守住本地库存。在典型的 x86_64 机器上，内存会被划成 DMA、DMA32 与 Normal 等 Zone，设备驱动申请的 DMA 页与普通匿名页落在不同 Zone，`/proc/zoneinfo` 里也会按 Node 与 Zone 逐项列出各自的 min、low、high 与空闲页数。

三条刻度不是拍脑袋定的，内核在启动时按物理内存大小算出 `min_free_kbytes`，再以它为锚逐级展开出 low 与 high。读取 `/proc/zoneinfo` 可以直接看到某个 Zone 的当前水位，下面的输出是一台 64GB 机器的示例。

```bash
$ grep -A 8 "zone      Normal" /proc/zoneinfo | grep -E "min|low|high|managed|nr_free_pages"
        min      8192
        low      24969
        high     41746
        managed  16777216
        nr_free_pages 3218442
```

这段输出里，`managed` 是 Zone 管理的页帧总数，`nr_free_pages` 是当前空闲页帧数；按 32MB 的 `min_free_kbytes` 换算，min 约为 8192 页，而 low 与 high 各自比前一条高出一个 gap，这里 gap 约 16777 页，三条线的位置关系就这样被算出来了。

这个 gap 的计算写在 `__setup_per_zone_wmarks()` 里，公式只包含两项。内核先取 `min / 4`，再取 `zone_managed_pages × watermark_scale_factor / 10000`，两者取较大值作为间距，随后有 `low = min + gap` 与 `high = low + gap`。

```c
/* mm/page_alloc.c：水位间距的示意计算，非逐行源码 */
gap = max(min_free_pages / 4,
          zone_managed_pages * watermark_scale_factor / 10000);
low  = min + gap;
high = low + gap;
```

在小内存机器上 `min / 4` 往往占主导，此时 low 大约是 min 的 1.25 倍、high 大约是 1.5 倍；在大内存机器上，万分之一的比例项会反超，默认 `watermark_scale_factor=10` 恰好把间距撑到 Zone 页数的千分之一，三条刻度因此被拉得很开。

这个 `max()` 是整条公式的关键，也是同一份默认配置在 4GB 笔记本与 512GB 服务器上表现完全不同的原因。`watermark_scale_factor` 的取值范围是 1 到 3000，默认 10 只是让 low 与 high 各自退开千分之一，把它调到 50 或 100 是把跑道加宽到百分之零点五或百分之一，调到上限 3000 则意味着两条间距各占总内存的十分之三，等于把整机内存都当成缓冲库存来守着。

`min_free_kbytes` 的初始值来自一条更老的公式，大约是 `4 × √(lowmem_kbytes)`，64GB 内存代入后约为 32MB，512GB 也不过 90MB 上下，增长速度远慢于容量本身。这也解释了一个常见的误配：在小内存机器上照抄别人的 `min_free_kbytes` 没有意义，因为同样的锚点在更大机器上撑不出足够的跑道，真正决定 low 与 high 间距的是 `watermark_scale_factor`。

min 水位还有一层身份，它是内核给自己留的保留库存，只有满足特定条件的分配才能动用这部分页帧。保留区太小，原子分配与中断上下文里的申请在突发流量下可能失败；保留区太大，kswapd 与内存紧缩会长期忙于维持一个虚高的水位，可用的文件缓存反而被压缩。

内核文档对 `min_free_kbytes` 的警告写得很重，把它调得过大，kswapd 与紧缩可能整日忙于维持一个虚高的水位，极端情形下反而会把机器更快地推向 OOM；调得过小，低于 1MB 量级时保留库存又不足以应付突发原子分配，系统会在高负载下出现微妙的中断延迟与分配失败。这也解释了 `MemFree` 与 `MemAvailable` 之间为什么永远有一道距离，前者连保留库存都刨掉了，后者才是内核估算出的还能安全借出的总量。

水位体系还有一个与内存碎片联动的机制，也就是 4.18 引入的 watermark_boost。高阶分配需要连续页帧，内存紧缩在搬家时也会临时压低水位，如果此时水位刚好在 low 附近，一次紧缩就可能把系统推进同步回收区；boost 的对策是在检测到碎片压力时临时抬高各条水位，让 kswapd 提前介入，把紧缩与回收的连锁反应拆开。

控制 boost 幅度的是 `/proc/sys/vm/watermark_boost_factor`，默认 15000，也就是先按水位线临时加成 150%，让下一次高阶分配不必先做一场紧缩。把它调大意味着碎片一多就触发大批预防性回收，把当前缓存冲刷一遍；把它调小则等于把成本推给未来的 `compact_stall`，同一个延迟要么现在付、要么以后付。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    H["充足区：free 高于 high<br/>kswapd 休眠"] -->|"分配持续消耗"| L["预警区：free 位于 low 与 high 之间<br/>kswapd 后台回收"]
    L -->|"回收追平水位"| H
    L -->|"消耗快于回收，跌破 low"| M["危急区：free 跌破 min<br/>申请者同步直接回收"]
    M -->|"回收凑出页帧，分配重试成功"| L
    M -->|"回收与紧缩都无进展"| O["进入 OOM 流程"]
    B["watermark_boost<br/>碎片事件临时抬高水位"] -.->|"提前唤醒 kswapd"| L

    classDef sleep fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef warn fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef danger fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    classDef knob fill:#ff79c6,stroke:#ff79c6,color:#282a36
    class H sleep
    class L,B warn
    class M danger
    class O knob
```

如上图所示，三条水位线把分配与回收关系切成两种节奏：low 以上由后台线程慢慢整理，min 以下则由分配者自己下场。**水位线把回收拆成预警与兜底两档，正常系统应当长期停留在 low 与 high 之间的后台档。** 这也就意味着，判断一台机器内存是否健康，不该问「回收有没有发生」，而该问「回收发生在哪一档、以多高的效率发生」。

low 与 min 之间的区间本质上是给 kswapd 的缓冲跑道，后台回收的速度若能追上分配的速度，同步回收就永远不会触发。跑道要宽到什么程度才够，取决于分配速率的突发峰值，这正是 `watermark_scale_factor` 调优的实质：内存越大、负载的突发越猛，跑道就应该越宽，水位线机制把「内存够不够」这个问题从容量判断变成了速率竞赛。

如果后台回收的跑道上不够宽，分配突发会直接击穿 low 甚至 min，内核用两个计数器记录这种失守。`/proc/vmstat` 里的 `allocstall` 统计分配路径进入直接回收的次数，`kswapd_low_wmark_hit_quickly` 统计 kswapd 刚被唤醒就发现水位又跌到 low 以下、只能提前结束的轮数，两者同时上涨，基本可以确诊水位间距太窄。

```bash
$ sysctl vm.min_free_kbytes vm.watermark_scale_factor vm.watermark_boost_factor
vm.min_free_kbytes = 32768
vm.watermark_scale_factor = 10
vm.watermark_boost_factor = 15000

# 典型处置：保持 min 不动，先把 scale 从 10 调到 50，观察 allocstall 是否回落
$ sysctl -w vm.watermark_scale_factor=50
```

上面这组参数是回收体系的骨架，调参次序也有讲究：先把 `min_free_kbytes` 留在内核按容量算出的量级附近，再用 `watermark_scale_factor` 加宽跑道，最后才考虑 `watermark_boost_factor` 这类与碎片联动的加成。把三个旋钮一起拧，等于在同一条水位线上叠加三种位移，出了问题很难分清是哪一项造成的。

## LRU 链表：候选页如何排队

水位线回答「何时回收」，LRU 回答「先回收谁」。最朴素的答案是最少使用页淘汰，把所有页串成一条链，访问就挪到链头，回收从链尾取页；这个答案在顺序扫描面前会失效，一个进程读一遍 10GB 的文件，扫过的每个页都被挪到链头，真正的热数据反而被挤到链尾，下一次回收挑走的恰恰是它们。

Linux 的解法是给每个页第二次机会，把候选页拆成 Active 与 Inactive 两条链。新读入的页先进入 Inactive 尾部，只有在这条链上再次被访问，才有资格晋升到 Active；Active 里久未访问的页则被降回 Inactive，回收只从 Inactive 尾部取页，从而保证被回收的页至少经历过一轮「进来以后没人再看」的筛选。

你可以把这个过程想象成图书馆的分架制度，新书先放进待观察架，观察期内被反复借阅才升到推荐架，清理时先清待观察架。类比只用来建立直觉，回到内核术语，Active 与 Inactive 的切换由 `mark_page_accessed()` 与 `page_referenced()` 这类函数驱动，新页的初始归属则取决于它是缺页读入的文件页还是刚刚分配的匿名页。

这套筛选依赖一个极便宜的硬件信号，也就是页表项里的 Accessed 位。处理器在访问内存页时会自动把 A 位置一，内核扫描候选页时检查该位，置位说明近期有人碰过，就把页清位并留在 Active 或晋升到 Active，未置位才认为它足够冷，可以进入回收流程。

除了页表项的 A 位，页结构自身还有 `PG_referenced` 与 `PG_active` 两个标志，分别记录页在引用窗口内是否被碰过、当前是否挂在 Active 链上。对于已经取消映射的页，内核没有页表项可查，就只能依赖这两个标志做近似判断，同一个「近期被访问」的信号在映射页与未映射页上的语义并不完全相同。

硬件的单比特信号只回答「自上次检查后碰过没有」，碰一次与碰一万次在它眼里没有区别。内核用两层手段补足精度：扫描时先清除 A 位，下一次扫描再看它有没有重新置位，以此得到时间窗口内的访问频率近似；对于文件页，内核还借助影子条目记住页被回收后的状态，让「刚回收又被读回」的抖动模式被识别出来。

影子条目是 XArray 里的一类特殊项，它取代被回收的页留在索引树上，携带页被回收时的顺序号。当同一页再次缺页时，内核比较这次访问与上次回收的时间距离，如果换入得太快，就认为工作集正在抖动，于是把 `workingset_refault_anon` 或 `workingset_refault_file` 计数加一，并调整后续的晋升策略。

举个具体的场景，一个 8GB 的工作集在 4GB 内存的机器上跑，第一轮冷读把缓存填满之后，回收器开始从 Inactive 尾部驱逐刚刚读进来的页，几秒钟后业务再次访问同一批页，它们又触发缺页重新读入。影子条目记录下「回收后仅几秒就被读回」这个事实，`workingset_refault_file` 随之上涨，这个计数比 `pgmajfault` 更能说明回收正在误伤热页。

**LRU 的二次机会机制用硬件访问位加时间窗口，换来了对一次性扫描的抵抗力。** 不过链上的晋升与降级并不是逐次访问立即切换，内核用 pagevec 批量攒页并集中处理，所以你看到的链上分布反映的是近期趋势，而不是某一瞬间的精确冷热。

批量处理带来了一个副作用，也就是 `lru_lock` 的竞争。较新的内核把早期一把全局锁拆成了按 `lruvec` 的细粒度锁，让不同内存组的回收可以并行推进，但同一个 lruvec 上的扫描与晋升仍然要争锁，这也是大内存机器上 kswapd 占用 CPU 的来源之一。

从 2.6.28 的 split LRU 开始，内核把文件页与匿名页分别挂到各自的 Active 与 Inactive 链上，每个 cgroup 的 `lruvec` 里各有一组链。这样分开的原因很直白，干净文件页的丢弃几乎是免费的，匿名页的回收却要先写 Swap，两条成本曲线不同的队列适合分开排队，也才能在容器场景下按租户分别记账。

分开记账之后，全局回收会按 lruvec 逐组执行，容器的内存限额因此能把「这个容器换出了多少匿名页」与「它挤占了多少文件缓存」分开约束。你在 cgroup v2 的 `memory.stat` 里看到的 `anon`、`file`、`active_anon`、`inactive_anon` 等字段，就是这四组计数在用户态的投影。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    NEW["新缺页的页"] --> IF["Inactive file 尾部"]
    NEW2["新分配的匿名页"] --> IA["Inactive anon 尾部"]
    IF -->|"再次访问：A 位置位"| AF["Active file"]
    IA -->|"再次访问：A 位置位"| AA["Active anon"]
    AF -->|"长期未访问，降级"| IF
    AA -->|"长期未访问，降级"| IA
    IF -->|"回收：干净页直接丢弃<br/>脏页先回写"| DISK["磁盘或释放页帧"]
    IA -->|"回收：先写 Swap<br/>再释放页帧"| SWAP["Swap 槽位"]
    UN["Unevictable 链<br/>mlock 与不可回收页"] -.->|"不参与竞争"| AF

    classDef act fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef inact fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef out fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef lock fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class AF,AA act
    class IF,IA inact
    class DISK,SWAP out
    class UN lock
```

如上图所示，四条主链之外还有一条 Unevictable 链，被 `mlock` 或 `MAP_LOCKED` 钉住的页、部分内核特殊页住在那里。它们不参与回收竞争，代价是彻底占用页帧，用 `grep Unevictable /proc/meminfo` 可以看住这条链的大小，容量规划时应当把这块从可回收预算里扣掉。

```c
/* 把一块共享内存钉在物理内存里，回收体系从此绕道 */
void *shm = mmap(NULL, len, PROT_READ | PROT_WRITE,
                 MAP_SHARED | MAP_LOCKED, shm_fd, 0);
/* MAP_LOCKED 等价于 mmap 之后立即 mlock，受 RLIMIT_MEMLOCK 限额约束 */
```

上面这段代码用 `MAP_LOCKED` 把映射页钉在内存里，适合实时系统与延迟敏感数据库的共享缓冲区；但钉住的页会计入 Unevictable，其他页要承担全部回收压力，所以在容器里还要同时检查 `ulimit -l` 与 cgroup 的额度，避免一部分进程永久豁免、另一部分进程替它挨刀。

进程自己也可以通过 `mlockall(MCL_CURRENT | MCL_FUTURE)` 把当前与未来的全部映射锁进内存，这常被实时应用当作「防换出保险」。需要明确的是，`mlock` 只是与回收机制签的一份豁免协议，它并不会替你预留物理内存，锁住的页越多，其余页承担的回收压力越大，容量规划时必须把这部分从名义内存里提前扣除。

页帧之外还有一类不挂在 LRU 上的资产，也就是 Slab 里的可回收对象，例如 dentry 与 inode 缓存。内核为它们准备了 shrinker 机制，每个愿意配合的子系统注册一个收缩回调，回收时由框架按压力大小请它自己丢掉一些最不值钱的对象，`vm.vfs_cache_pressure` 就是调节 VFS 收缩积极性的旋钮，默认 100，调高会更快削掉 dcache 与 inode cache，调低则力保路径解析速度。

生产上可以用 `/proc/slabinfo` 或 `slabtop` 看 dentry 与 inode 缓存随内存压力的变化，它们在压力下明显下降并不是泄漏自愈，而是 shrinker 在执行回收。`vfs_cache_pressure` 的取值逻辑与 swappiness 类似，取决于文件元数据在你的负载里值多少钱：路径解析密集的 Web 服务希望它别太快放走目录项，而内存紧张的计算节点可能宁可用更猛的回收换回可用页帧。

## 匿名页与文件页的平衡：swappiness 到底控制什么

到这里，两条页队列已经排好，接下来要回答的是预算如何在它们之间分配。文件页与匿名页的回收成本并不对称，干净文件页可以立即丢弃，脏页要回写，匿名页要先写 Swap；内核把这笔成本差异抽象成一个可以调整的权重，也就是 `vm.swappiness`。

这个旋钮被误读得最多，常见说法包括「swappiness=60 表示内存用到 60% 就开始 swap」「它是 swap 使用百分比」「设成 0 就等于关闭 swap」。这三种说法都错了：swappiness 定义的是换出与文件系统换页之间的粗略相对 I/O 成本，取值 0 到 200，取 100 时内核假定两类 I/O 成本相等，因而对 page cache 与可换出的匿名页施加同样的压力，低于 100 表示 swap 的随机 I/O 更贵，高于 100 则表示它更便宜。

这个成本模型也有明确的换算例子，内核文档给出的说法是：如果 swap 设备上的随机 I/O 平均比文件系统快一倍，那么取值应当是 133，因为 200 份扫描预算按成本反比分配，匿名页一侧拿到约 133 份、文件页一侧拿到约 67 份。默认值 60 带着机械盘时代的经验，含义是 swap 的随机 I/O 比文件顺序读更贵，所以少动匿名页。

把它读成 I/O 成本比之后，许多现场现象就立刻自洽了。zram 与 zswap 上的换出只是压缩与内存拷贝，没有磁盘寻道，所以这些设备承载 Swap 的机器往往需要把取值推到 100 以上；而数据库把数据文件放在高速盘上，换掉一页缓存等于把一次顺序读换成一次随机读，于是那些机器的 swappiness 普遍配得很低。

真正分配预算的代码在 `mm/vmscan.c` 的 `get_scan_count()` 里，它计算每一轮扫描多少匿名页、多少文件页，用两个因子相乘：一类页的权重，以及这一类在 LRU 上的规模。文件页一侧的权重取 `200 - swappiness`，匿名页一侧直接取 `swappiness`，这样两类预算之和恒为 200 份。

```c
/* get_scan_count() 的分配思路示意，非逐行源码 */
anon_prio = swappiness;          /* 匿名页权重 */
file_prio = 200 - swappiness;    /* 文件页权重，两者之和恒为 200 */

anon = inactive_anon + active_anon;
file = inactive_file + active_file;

/* 扫描预算按「权重 × 该类 LRU 规模」分配 */
scan_anon = nr_to_scan * anon_prio * anon / (anon_prio * anon + file_prio * file);
scan_file = nr_to_scan * file_prio * file / (anon_prio * anon + file_prio * file);
```

上面这段伪代码里，乘上 LRU 规模这一项极其关键，它解释了大量「调了没反应」的困惑。假设匿名页只有 2GB 而文件页有 40GB，即使把 swappiness 调到 200，能换出去的匿名页也就那么多；反过来匿名页占绝大多数而文件页很少时，即使 swappiness 只有 10，文件页也会先被扫光。

100 是这条曲线的分水岭，此时内核把 Swap 的随机 I/O 与文件系统换页视为等价，回收预算平均分给两类页。低于 100 的每一格都在声明「Swap 比文件页贵」，高于 100 的每一格都在声明「Swap 比文件页便宜」，60 与 133 这两个常被引用的数字，本质上只是同一把尺子上的两个刻度。

**匿名页与文件页的回收成本不同，swappiness 分配的是扫描预算，不是开关也不是阈值。** 默认 60 对应 60 比 140 约等于三比七，匿名页拿三成预算、文件页拿七成；调到 100 变成一比一；调到 10 时匿名页只剩约百分之五，相当于尽量不碰 Swap。

比公式更重要的是公式之外的四条短路分支。第一，当一类页为空时内核只扫另一类，此时 swappiness 完全不起作用。第二，如果回收上下文没有可用的 swap 空间，或者所属 memcg 的 swap 额度已经用尽，匿名页根本不在候选里，扫描全部落在文件页上，这也是「明明调高 swappiness 却还在掉缓存」最常见的原因。第三，文件页接近枯竭时，内核会放弃比例计算，转而优先扫描匿名页。第四，临近 OOM 时扫描优先级降到最低，内核会对两类页等额施压，除非 swappiness 已经取 0。

举两个现场例子。一台没有配置 swap 的缓存服务器，把 swappiness 从 60 改成 10 再改成 0，`pgscan_anon` 与 `pgscan_file` 的比例几乎不动，因为匿名半边根本不在候选集里，真正能调的是 `vfs_cache_pressure` 与容量本身；另一台容器宿主机把全局 swappiness 调到了 120，但某个组的 `memory.swap.max` 是 0，那个组在压力下仍然只掉文件缓存，问题不在旋钮而在组的 swap 配额。

到了 6.1 的内核，可选启用的 MGLRU 给极值加了一条更硬的分支：swappiness 取 0 或 1 时直接选中文件页那一类，取 200 时直接选中匿名页，中间值才按比例折算。语义并没有改变，但 0 与 200 在高版本上从「接近不扫」变成了「明确不选」，如果你在跨版本的机器上复用同一份调优脚本，需要把这条差异考虑进去。

swappiness 取 0 的真实行为比传闻精确得多。内核文档写得很清楚：取 0 时内核直到「空闲页与文件页之和低于 Zone 的 high 水位」才发起换出。这句话有两层含义：它不是禁止 swap，等文件缓存被削光之后匿名页照样会被换出；它把触发点推迟到了最后一刻，对缓存命中率是保护，对延迟则是悬崖。

所以真正想禁用换出只有两条路，一是 `swapoff`，二是在 cgroup v2 里把该组的 `memory.swap.max` 设成 0。至于完全没有配置 swap 的机器，swappiness 基本失效，因为 vmscan 会把不可回收的匿名半边预算剔除，压力全部落到文件页上，那类机器上的死亡路径相当固定：先丢 page cache，再丢 dentry 与 inode，最后某个大分配触发直接回收却发现可回收余额已经见底。

容器平台在这件事上踩过的坑很典型，早期很多部署文档把「节点关闭 swap」简化成了把 `vm.swappiness` 设成 0，swap 分区却原封不动留着。平时 `Swap Used` 常年为零，一旦内存压力突增、文件缓存被抽干，内核触发「文件页枯竭」那条分支，匿名页照样被换出去，业务尾延迟在几分钟内抬升，而监控面板上的 swap 使用率仍是个位数。

容器时代还给这个旋钮补上了作用域，cgroup v2 的 `memory.reclaim` 接口接受一个可选的 `swappiness` 参数，取值 0 到 200，另有 `max` 表示只回收匿名页。这样一来，「这个容器以缓存为资产、那个容器以堆为资产」可以在同一台宿主机上并存，不必让全局 swappiness 去迁就其中一个。

```bash
# 让 app.slice 主动归还 1GB 内存，并要求优先动匿名页
$ echo "1G swappiness=max" > /sys/fs/cgroup/app.slice/memory.reclaim

# 注意：主动回收可能少收，返回 -EAGAIN 时调用方应把未达标当作正常结果
```

上面这条命令把全局旋钮变成了按组、按次使用的策略参数，滚动发布前做定向排水时很实用；但它改变不了工作集与内存的匹配关系，如果这个组的热数据本来就占满限额，回收只会把抖动搬到组内部。

改完 `vm.swappiness` 之后不要只看配置有没有生效，而要用计数验证行为有没有变化。下面的命令给出一个最小验证流程，先看当前换出速率，再改权重，隔一段时间比较同一组计数器的增量。

```bash
$ sysctl vm.swappiness
vm.swappiness = 60

$ grep -E '^(pswpout|pgscan_anon|pgscan_file) ' /proc/vmstat
pswpout 187334
pgscan_anon 90321
pgscan_file 421908

# 调整权重并等待压力场景重现后，重新采样求差，比较匿名与文件扫描增量的比例
$ sysctl -w vm.swappiness=10
```

上面这个流程里，`pswpout` 是所有换出路径的总量，`pgscan_anon` 与 `pgscan_file` 则能看出扫描预算到底落到了哪一类页上。如果改了 swappiness 但两类扫描的增量比例几乎不变，就要回头检查是不是匿名页本来就很少、或者所属 cgroup 根本不允许换出，而不是继续在旋钮上反复试探。

## 两套执行者：kswapd 的从容与直接回收的代价

水位与 LRU 确定了时机与对象，真正动手的执行者只有两套。kswapd 是每个 NUMA 节点一个的内核线程，平时休眠，free 跌破 low 时被唤醒，一路回收直到水位回到 high 再重新睡下；它的扫描强度从低档起步，回收不力就逐级加码，大内存机器上一次激进的回收周期可以扫过数 GB 的页。

在代码里，kswapd 的生命周期由两个函数串起来，`wakeup_kswapd()` 在分配路径发现水位跌破 low 时把它叫醒，`balance_pgdat()` 则是它醒来后的主循环，负责在节点内逐 Zone 判断水位、决定回收多少、何时收工。每个 NUMA 节点有自己独立的 kswapd 实例，一个节点内存吃紧时，其他节点的 kswapd 不会替它回收，这也是 NUMA 机器上「整机内存充足、单个节点却持续同步回收」的根源。

kswapd 的工作方式有两个容易被忽略的细节。它按固定批次推进，每批大约 `SWAP_CLUSTER_MAX` 即 32 页，批与批之间会让出 CPU，这种「礼貌」的后台节奏正是它能把慢速回写与 Swap 写入包容进来的原因；另一个细节是它从不拦截任何分配请求，分配者能否成功只取决于当时的水位，kswapd 的全部意义是尽快把水位拉回分配者可以直接成功的区间。

扫描的推进节奏由 `scan_control` 里的优先级控制，`DEF_PRIORITY` 的初值是 12，回收不力时优先级逐级下降，每一级对应的扫描量大致按 2 的幂增长，直到扫完目标或者收回足够页帧。优先级越低，单次扫描越激进，占用的 CPU 也越多，所以持久的高 CPU 往往说明水位长期回不到 high，后台线程不得不反复用高强度扫描来追赶分配。

也正因为如此，看到 kswapd 长时间占用 CPU 并不等于业务正在卡顿。它和业务共享受影响的内存状态，但业务卡顿的直接原因只能是分配变慢，也就是进入了同步回收，或者是回收误伤了热页导致后续重读；把中间变量当成病因，是内存回收排查里最常见的逻辑错误。

如果 kswapd 长期占满单核，排查可以按一条固定链走：先看 PSI 的 `full` 是否为零，为零说明用户暂时无感；再看 `sar -B` 的 `pgscand/s` 是否非零，非零说明已经滑入同步回收；接着看 `pgscan` 与 `pgsteal` 的比值，比值大说明候选池里脏页或不可回收页太多；最后查 `Unevictable` 与 Slab 的不可回收部分是否在膨胀。这条链能解释大部分「内存看起来够用、机器却越跑越卡」的案子。

当 free 跌破 min 时，触发回收的就是正在申请内存的那个进程，它在自己的分配路径上同步执行扫描 LRU、回写脏页、等待 I/O 的完整流程，完成后重试分配。这就是直接回收，它最阴险的地方在于受害者是随机的：触发它的可能是任何一个恰好在此刻申请内存的进程，通常与真正的内存消耗者毫无关系。

直接回收与 kswapd 共用同一套 vmscan 主循环，入口是 `shrink_node()`，最终在 `shrink_lruvec()` 里逐条扫描 LRU 链，区别主要在于调用者的上下文与允许的动作。分配路径上的直接回收不能无限期等待，能否回写、能否解除映射、能否换出匿名页，分别受 `may_writepage`、`may_unmap`、`may_swap` 这些标志约束，受限上下文里它甚至只能做最轻量的扫描。

直接回收的内部是一个四步循环，首先是隔离，从 LRU 链上摘下一批候选页；然后是解除映射，找到所有映射这页的页表项并拆除，防止还有人在用；接着是善后，干净页直接释放，脏页提交回写，匿名页写入 Swap；最后是归还，把腾出的页帧交回伙伴系统。

四步里只有第一步是纯内存操作，后三步都可能涉及 TLB 刷新、磁盘 I/O 与锁竞争，同一次回收的耗时可以因为候选页构成不同而相差三个数量级。这也带来一个调优常识：回收慢的机器，第一嫌疑通常不是回收器本身，而是候选池里挤满了脏页与匿名页，让缓存多留干净页、让 Swap 落在快盘上，回收自然就快。

直接回收最阴险的地方还在于它的随机受害者效应。某个夜间批处理默默堆积匿名页，白天高峰期第一个大分配的在线服务被卡在回收路径上，监控里看到的是在线服务延迟抖动，真正的内存消耗者却毫发无损；排查这类延迟尖峰时，除了看受害者的现场，必须回看 `allocstall` 的历史曲线与同时段其他进程的内存行为，受害者和凶手往往是两个进程。

两套执行者的差别可以直接摆成一张对照表，这张表也是排查时区分「后台正常干活」与「业务正在受伤」的标尺。

| 维度 | kswapd（后台） | 直接回收（同步） |
| :--- | :--- | :--- |
| 触发水位 | low | min |
| 执行者 | 每个 NUMA 节点的内核线程 | 申请内存的进程自己 |
| 是否阻塞业务 | 不阻塞任何分配 | 阻塞当前申请，且拖在关键路径上 |
| 时间预算 | 宽裕，可分批慢慢扫 | 越快越好，越慢业务抖动越明显 |
| 主要观测 | `pgscan_kswapd_*`、`pgsteal_kswapd_*` | `allocstall_*`、`pgscan_direct_*` |
| 健康形态 | 间歇活动，水位能回到 high | 应当接近零，持续上涨即容量失衡 |

集群巡检里常用的 `sar -B` 把这两套执行者压缩成了两列，`pgscank/s` 是 kswapd 每秒扫描的页数，`pgscand/s` 是直接回收每秒扫描的页数，`%vmeff` 则近似等于 `pgsteal` 比 `pgscan` 的回收效率。三个数字里，`pgscand/s` 的健康值是零，一旦持续非零，就说明分配路径已经越过 min 这一档，后面的排查都应当围绕它展开。

要把这张表落到现场，你需要从 `/proc/vmstat` 里成对地读计数器，因为它们是开机以来单调累加的累计值，单次读数没有意义，必须两次采样求差。

```bash
# 每 10 秒采样一次，输出各执行者的扫描与回收页数增量
$ KEYS='pgscan_kswapd_normal|pgscan_direct_normal|pgsteal_kswapd_normal|pgsteal_direct_normal|allocstall_normal'
$ dump() { grep -E "^($KEYS) " /proc/vmstat | sort; }
$ prev=$(dump); sleep 10; cur=$(dump)
$ join <(echo "$prev") <(echo "$cur") | awk '{printf "%-26s %8d /10s\n", $1, $3-$2}'
pgscan_kswapd_normal       18420 /10s
pgsteal_kswapd_normal      17310 /10s
pgscan_direct_normal           0 /10s
pgsteal_direct_normal          0 /10s
allocstall_normal              0 /10s
```

上面这段输出说明回收全部发生在后台，扫描一万八千页收回一万七千页，效率接近九成五，直接回收与 `allocstall` 都是零，这是健康系统的典型形态；判读时要把 `pgscan` 与 `pgsteal` 配对看比值，扫描多、收回少意味着候选页里挤满了需要回写或根本不可回收的对象。

计数器还要按「次数」与「工作量」配对读。`allocstall` 是进入直接回收的次数，`pgscan_direct` 是这些回收累计扫过的页数，两者相除就是平均每次直接回收的工作量：次数低而单次页数巨大，说明少数几次回收卡了很久，业务至少被按住过一次很长的停顿，这正是尾延迟尖峰的直接来源；次数高而每次页数很小，说明每次都能很快凑够页，代价相对有限。

更完整的分配路径可以画成一张决策图，它把水位判断、kswapd 唤醒、直接回收与 OOM 连成一条单行道。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["进程申请页帧<br/>伙伴系统快路径"] --> B{"free 高于 high？"}
    B -->|"是"| OK["直接分配成功"]
    B -->|"否"| C{"free 高于 low？"}
    C -->|"是"| WAIT["分配仍可成功<br/>kswapd 后台回收中"]
    WAIT --> E["水位回到 high 以上"]
    C -->|"否"| D{"free 高于 min？"}
    D -->|"是"| K["kswapd 全力回收<br/>分配者等待或重试"]
    D -->|"否"| H["直接回收<br/>allocstall 加一"]
    H --> I{"回收出足够页帧？"}
    I -->|"是"| OK
    I -->|"否"| J["进入慢路径重试与紧缩"]
    J -->|"仍然失败"| O["OOM 流程或返回分配失败"]

    classDef ok fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef warn fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef danger fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    classDef bg fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class OK ok
    class WAIT,E,K warn
    class H,J bg
    class O danger
    class A,B,C,D,I bg
```

从上图不难看出，分配路径在 high 以上是零成本的，在 low 与 high 之间靠后台消化，在 low 与 min 之间开始让分配者等待，跌破 min 才轮到直接回收。**kswapd 的忙碌只是后台在工作，真正把延迟压到业务头上的，是跌破 min 之后的直接回收。** 因此告警应当精确地按这条线切分，把「回收发生」当告警会把每台正常机器都打成故障，把「直接回收发生」当告警才能在容量失衡的早期抓住它。

把这条链放进一个真实感的案例里会更容易记住。某服务每 30 分钟出现数秒的请求延迟尖峰，CPU 与网络都没有异常，事后按仪表盘回看，PSI 的 memory some 在尖峰时刻有规律地抬升，`sar -B` 显示同一时刻 `pgscand/s` 从零跳升，`workingset_refault_file` 同步上涨。结论是周期性报表扫描把热文件缓存洗掉了，业务随后反复重读这批页，而回收又在重读过程中不断把新页降级。

这类问题的解法通常不在回收参数里，而在负载本身：把报表任务读到临时目录、在扫描完成后用 `posix_fadvise()` 主动驱逐自己读过的页、或者把热数据与冷扫描分到不同的机器与 cgroup。回收调优只能让伤害来得慢一点，真正把根因拿掉，才能让 `allocstall` 与 refault 一起回落。

在容器环境里，这条链还多了一层归属问题，全局的 `pgscan_direct_*` 不分 cgroup，它显示的是一笔无主的债务。要定位债务人，需要去看各组的 `/sys/fs/cgroup/<group>/memory.events`、`memory.stat` 与组级 `memory.pressure`，这部分机制我在 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|CGroups 内存子系统]] 那一篇里展开过，这里先记住结论：容量失衡的证据常常是全局的，责任却必须按组去分。

## 慢路径重试与 OOM 的边界：回收失败之后发生了什么

直接回收不是分配路径的终点，只是最贵的一站。用户态缺页或者内核大块申请进入 `__alloc_pages_slowpath()` 之后，会接受一串带判据的重试：先唤醒 kswapd 并等它一拍，再做一次直接回收并重试分配，失败之后还要问自己「还值得再试吗」，这个问题的答案由 `should_reclaim_retry()` 给出。

慢路径能做什么、不能做什么，首先由分配标志决定。`GFP_KERNEL` 允许睡眠，因此可以等待写回与 Swap 写入完成；`GFP_ATOMIC` 用于中断上下文与自旋锁保护的路径，不能睡眠也不能等待 I/O，回收无果就只能返回 NULL；`GFP_NOFS` 避免递归进入文件系统，回收动作会被裁剪掉一部分。这些标志的差异解释了为什么同一时刻有的分配能撑过去、有的分配直接失败。

`should_reclaim_retry()` 会把目标 Zone 的可回收页与空闲页加在一起，再按已经浪费的轮数打折，去和目标水位比较。如果连「把所有可回收页都算进来」都凑不出本次请求，重试就没有意义；另一条放弃路径来自 `no_progress_loops`，连续若干轮毫无进展、超过 `MAX_RECLAIM_RETRIES` 定下的 16 轮容忍度，内核就判定回收已经空转。

这条判据算的是一笔局部账，它只看分配请求对应的 Zone 与内存组，而不是整机的 `MemAvailable`。所以你会看到一种反差：`free` 显示还有几十 GB 可回收缓存，某个 cpuset 绑定的小节点或者某个 cgroup 的限额却已经让 `should_reclaim_retry()` 判定无望，分配路径依然走向失败甚至 OOM。

高阶分配还会走另一条分支，order 大于 0 的请求除了页数还要求连续，于是慢路径里插入内存紧缩，失败判据换成 `should_compact_retry()`，看的是紧缩有没有实质进展、碎片指数是否还在可救范围、失败次数是否超出耐心。两条分支的失败语义完全不同，页数不够会走向 OOM，连续性不够通常只会返回分配失败，cgroup v2 的 `memory.events` 里 `oom` 事件明确排除了高阶分配失败，正是这个区别的官方注脚。

碎片一侧的痕迹主要在 `/proc/vmstat` 的 `compact_stall`、`compact_fail` 与 `compact_success` 三个计数上，它们分别记录同步紧缩等待的次数、失败次数与成功次数。如果 `compact_stall` 与 `allocstall` 双高，说明机器同时承受着页帧不足与连续块不足两种病，此时只加内存未必有效，还要看 `extfrag_threshold` 与透明大页的配置是否放大了高阶分配的需求。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["__alloc_pages_slowpath()"] --> K["唤醒 kswapd 并等待一拍"]
    K --> D["直接回收：扫描 LRU、回写、换出"]
    D --> R{"should_reclaim_retry()<br/>可回收余额与轮数仍可试？"}
    R -->|"是"| D
    R -->|"否"| C{"order 大于 0？"}
    C -->|"是"| CP["内存紧缩<br/>should_compact_retry()"]
    C -->|"否"| F["放弃本次分配"]
    CP -->|"紧缩有进展"| S
    CP -->|"无进展"| F
    F --> G{"分配上下文能否失败？"}
    G -->|"GFP_ATOMIC 等不可等待"| N["返回 NULL，调用者降级"]
    G -->|"用户态缺页"| OOM["pagefault_out_of_memory()<br/>转交 OOM 流程"]
    G -->|"内核关键分配"| P{"panic_on_oom？"}
    P -->|"是"| PANIC["整机 panic"]
    P -->|"否"| OOM

    classDef ok fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef warn fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef danger fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    classDef bg fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class S,K,D,R,C,CP,G,P bg
    class N ok
    class F warn
    class OOM,PANIC danger
```

如上图所示，所有重试耗尽之后，处置分成三档。可以失败的分配，比如 `GFP_ATOMIC`、`GFP_NOFS` 这类受限上下文，会直接返回 NULL 让调用者自己降级，网卡驱动丢包、预读放弃、`malloc` 返回 `ENOMEM` 都属于这一档，它们不会在 dmesg 里留下 OOM 记录，却可能是业务侧「偶发失败」的真凶。

`__GFP_NOFAIL` 是这块语义里最危险的标志，它要求分配必须成功，内核会在这个分配上不断重试而不是返回失败。旧代码里偶尔能看到它被当作偷懒的保险，但在内存真正见底时，它会变成回收路径上的死循环或者整机卡死，新代码应当尽量避免依赖它。

第二档是用户态缺页失败，它会进入 `pagefault_out_of_memory()` 并转交 OOM 流程，因为一个进程的缺页失败通常意味着整机或整组已经无页可给。第三档是内核态的关键分配，最终要么杀掉一个进程，要么按 `panic_on_oom` 的配置让整机 panic，具体的选择逻辑留给下一篇 [[Linux/内存管理/06 OOM Killer：内存耗尽时内核如何做出生死抉择|OOM Killer]] 去展开。

**慢路径的每一次重试都在赌「还能再回收出一点」，16 轮之后仍无进展，OOM 就是明确的投降。** 理解了这条重试链，两个常见困惑就迎刃而解：为什么 OOM 之前系统往往已经卡了几十秒，那几十秒就是多轮回收与紧缩的时间；以及为什么有的机器看起来内存充足却 OOM，因为重试判据比较的是目标 Zone 或 cgroup 的局部余额，而不是整机的总量。

失败语义还有一个必须记住的细节，OOM 不是回收机制出了故障，而是回收机制宣告无计可施的正式声明。容器的 OOM 与全机的 OOM 更是两个事件，cgroup 限额触顶时，OOM 流程只在该 cgroup 内部选择牺牲者，宿主机水位可能还很充裕；把这两种情况混为一谈，就会在错误的方向上扩容或调参。

容器侧的事件计数可以直接印证这一点，`memory.events` 里的 `max` 统计触达硬限的次数，`oom` 统计进入 OOM 流程的次数，`oom_kill` 统计真正杀掉进程的次数，它们与 `memory.events.local` 的区别在于是否包含子组。下面的输出是一台节点上某个业务组的现场，从事件计数就能看出它正在被限额反复拦下。

```bash
$ cat /sys/fs/cgroup/app.slice/memory.events
low 0
high 1482
max 37
oom 0
oom_kill 0
oom_group_kill 0
```

上面这段输出里 `high` 已经累计到一千多次，说明这个组大部分时间都在 soft limit 附近被节流，`max` 触达 37 次而 `oom` 仍是零，说明内核每次都在组内回收成功、还没有走到杀进程那一步。把 `memory.events` 与 `memory.pressure` 放在同一条时间线上看，就能判断该加配额、该降负载，还是该让应用修掉内存泄漏。

## 现代演进与观测调优：MGLRU、PSI 与主动回收

前面描述的架构——水位线、双链 LRU、kswapd——服役了近二十年，它的天花板在两条曲线上逐渐显形。其一，扫描成本随内存规模线性上升，大内存机器上一次彻底的冷热判断要触碰海量页表项；其二，单比特访问位加时间窗近似的精度不足，在 GC 与容器密集调度这类冷热快速切换的负载面前，误伤与漏收会同时发生。

2022 年的 6.1 内核合入了 MGLRU，也就是多代 LRU，它没有推翻旧体系，而是替换了「页如何排序与扫描」这一层。MGLRU 把页按年龄代组织，新访问的页进入年轻的代，随时间与扫描逐级变老，回收优先从最老的代里挑，代数带来的多位信息替代了单比特的冷热判断，扫描成本也因此与内存规模部分解耦。

MGLRU 的内部细节里，代是按访问行为动态归档的，一次扫描中访问位仍置位的年轻代页会被挽留晋级，未置位的页则顺时针老去，最多四代左右形成一条传送带。文件页与匿名页的老化节奏仍由 swappiness 权衡，水位线、kswapd 与 swappiness 的骨架原样保留；对运维的实际影响是，启用 MGLRU 的机器，kswapd 的 CPU 占用与 PSI 的 some 值通常会同时下降，但 `allocstall` 的改善还要看水位配置是否同步跟上。

是否启用 MGLRU 可以看 sysfs，`enabled` 是一个按位组合的开关，不同位控制分代扫描、 workingset 保护等特性，`min_ttl_ms` 控制一个页至少要在一代里停留多久才允许被回收。默认值会随内核版本与发行版配置变化，动手之前先读本机的值，不要直接照搬别处的 sysctl 配置。

```bash
$ cat /sys/kernel/mm/lru_gen/enabled
0x0007

$ cat /sys/kernel/mm/lru_gen/min_ttl_ms
1000

# 写入 0 可以关闭全部 MGLRU 特性，写回位掩码可逐项恢复，重启后以启动参数为准
```

上面这段输出表明这台机器的 MGLRU 已经启用全部特性，`min_ttl_ms` 为 1000 毫秒。需要记住的是，MGLRU 只替换排序与扫描这一层，`min_free_kbytes` 与 `watermark_scale_factor` 组成的跑道没有变，新引擎配旧跑道，照样跑不出设计时的延迟表现。

观测方式也在这十年里换了一代。传统指标都在描述内核在做什么，比如 free、回收计数与水位；PSI（Pressure Stall Information，4.20 合入）直接统计有多少时间因为任务在等内存而整体卡住，把「用户正在承受什么」变成了第一手指标。

```bash
$ cat /proc/pressure/memory
some avg10=1.23 avg60=0.87 avg300=0.41 total=123456789
full avg10=0.00 avg60=0.02 avg300=0.01 total=1234567
# some：部分任务在等内存的时间占比；full：所有任务同时被卡的时间占比
# avg10/60/300 分别是最近 10 秒、1 分钟、5 分钟的窗口均值
```

这段输出里，`some` 高而 `full` 低说明个别任务在挨饿，`full` 持续非零则说明整机已经卡到影响所有人，后者的告警价值远高于任何水位阈值。PSI 还有 cgroup 级版本，`/sys/fs/cgroup/<group>/memory.pressure` 能给出每个容器自己的压力曲线，从 5.2 内核起还支持对 `some` 或 `full` 注册 poll 触发事件，压力越线时由内核主动唤醒监控程序。

`total` 是自上电以来累计的停顿微秒数，`avg10/60/300` 则是按指数衰减计算的三个时间窗均值，前者适合做精确的长期统计，后者适合做瞬时判读。监控上最常见的误读是只盯 `avg300`，一个每次持续两秒、每分钟发生一次的内存停顿在五分钟均值里会被摊得很淡，但业务侧那两秒已经足以触发一串超时，所以告警最好同时看短窗口与 `full` 是否非零。

容器时代的另一项变化是回收从被动变为主动。cgroup v2 把水位思想平移到了层级树上，`memory.min` 与 `memory.low` 只在回收已经发生时决定先动谁，`memory.high` 是越过即节流并触发组内回收的软限，`memory.max` 才是触顶后组内 OOM 的硬限；5.19 提供的 `memory.reclaim` 允许向指定 cgroup 发起定额回收，让编排系统可以做节点排水前的预回收。

四档水位的触发顺序是固定的，一次记账进来先看是否越过 `memory.high`，越线就节流并触发组内回收，回收不动的部分继续上探，触到 `memory.max` 才进入组级 OOM；`memory.min` 与 `memory.low` 不参与「何时回收」，它们只在回收已经发生时决定先动谁，以及保护到哪一层。把这两类语义记反，就会出现给关键服务配了 `memory.low` 却还抱怨它被 OOM 的误判，因为 OOM 由 `max` 触顶引发，保护档位管不了它。

主动回收也不是免费的，`memory.reclaim` 写入的额度是一个目标，内核可能多收也可能少收，少收时会返回 `-EAGAIN`，调用方必须把「没达标」当作正常结果而不是错误。更微妙的边界是，这类主动回收并不代表该组真的承压，网络层根据内存压力做的 socket 平衡不会被它触发，所以它适合做排空前的整理，不适合拿来当作容量不足的检测手段。

```c
/* PSI 触发器示意：内存压力在 10 秒窗口内 some 超过 10% 时唤醒本进程 */
struct pollfd pfd = { .fd = open("/proc/pressure/memory", O_RDWR), .events = POLLPRI };
write(pfd.fd, "some 100000 1000000", 20);  /* 阈值 100ms，窗口 1s，按接口格式填写 */
poll(&pfd, 1, -1);                          /* 被唤醒后立刻采集现场 */
```

上面这段代码展示了 PSI 的阈值通知能力，它的价值在于抓现行，内存抖动往往几十毫秒就消失，事后登录采样十有八九扑空，让内核在你不在场时替你按秒表，内存取证才能从碰运气变成工程。

把 PSI 触发器接入告警时要注意作用域，宿主机级的 `/proc/pressure/memory` 会被大内存组的平均值稀释，单租户的抖动在全局曲线上可能只留下一个很小的尖角。容器平台上应当同时采集节点级与组级压力，用组级 `memory.pressure` 定位是谁在挨饿，再用节点级曲线判断这种挨饿是否已经威胁到整机的调度与 I/O。

把机制、指标与旋钮收拢到一张表里，排查时就可以按顺序对号入座。

| 观测或旋钮 | 回答的问题 | 异常信号 | 处理方向 |
| :--- | :--- | :--- | :--- |
| PSI some 与 full | 用户是否在挨饿 | full 持续非零 | 先谈减载与扩容 |
| `allocstall` 与 `pgscan_direct` | 是否滑入同步回收 | 持续上涨或单次极大 | 调宽水位跑道或查分配突发 |
| `pgscan` 与 `pgsteal` 比值 | 回收效率如何 | 扫描多、收回少 | 查脏页、Swap 与 Unevictable |
| `workingset_refault_*` | 热页是否被误伤 | 持续上涨 | 查扫描冲洗、fadvise 或 MGLRU |
| `min_free_kbytes` | 保留库存多大 | 过大致 kswapd 空转 | 回落或改调 scale |
| `watermark_scale_factor` | 跑道多宽 | `kswapd_low_wmark_hit_quickly` 涨 | 从默认 10 逐步调高 |

**MGLRU、PSI 与主动回收没有推翻旧体系，它们分别替换了排序、观测与触发这三处关节。** 这张表里最容易被跳过的其实是最后两行，线上事故里更常见的不是 `watermark_scale_factor` 设错，而是从来没人检查过它；而对以缓存为资产的服务，把 scale 调高意味着长期守着一笔不许动用的空闲页，等于用命中率换延迟稳定性。

`min_free_kbytes` 与 `watermark_scale_factor` 这两个跑道的取舍方向并不相同。前者抬高的是 min 这条锚线，调大让保留库存更厚、原子分配更安全，代价是 kswapd 与紧缩更忙、缓存预算被压缩；后者只拉宽 low 与 high 的间距，让 kswapd 更早起步、少触发同步回收，代价是平均水位更高、页缓存相应缩水，两者都会体现在 `MemFree` 抬升与 `Cached` 压缩上。

`swappiness` 与 `vfs_cache_pressure` 则是「牺牲谁」的旋钮，调大 swappiness 会更积极地换出匿名页、保住文件缓存，代价是应用缺页延迟上升；调大 `vfs_cache_pressure` 会更狠地削掉 dcache 与 inode cache，救出内存的同时让路径解析变慢。这两个旋钮没有普适的最优值，它们只在你知道自己的资产结构时才谈得上调对。

调优的次序同样有讲究。**调优的次序应当是先修负载、再调水位、最后才动权重。** 先看是不是周期性扫描在冲洗缓存，能不能让报表任务与热数据分离或者用 `posix_fadvise()` 把人驱逐走；再考虑 `min_free_kbytes` 与 `watermark_scale_factor` 是否给了 kswapd 足够的跑道；最后才轮到 swappiness 与 `vfs_cache_pressure` 这类「牺牲谁」的旋钮，因为多数问题出在根本不该牺牲任何人，负载修好了权重往往不用动。

这也是为什么网上流传的「标准调优值」几乎不能直接抄。同一组参数放在编译机、数据库与容器宿主机上，产生的是三种完全不同的回收曲线，唯一可靠的校准方式是在自己的负载上采集 `allocstall`、`pgscan/pgsteal` 与 refault 的基线，然后小步调整、逐步观察。

还有一个经常被忽略的边界是 NUMA 局部失衡。整机 `MemAvailable` 看起来充足，但某个 Node 的 Zone 独自承压，`allocstall` 照样会上涨，此时代码路径可能只是恰好把进程绑到了那个节点；`numactl --hardware` 与 `/proc/zoneinfo` 按 Node 逐项对比，配合 `zone_reclaim_mode` 的取舍，才能判断是让本地回收还是允许跨节点取页。

`zone_reclaim_mode` 的取值决定了本地水位不足时要不要先做本地回收，默认 0 表示优先从其他节点取页，适合跨节点带宽充足的机器；把它置位则会让节点优先回收本地缓存，好处是保住数据局部性，坏处是本地缓存被反复冲刷、远端节点却闲着。这个旋钮和 swappiness 一样属于「用延迟换局部性」的取舍，只有在明确了访问局部性收益之后才值得调。

容器视角下，回收的读数还要再加一层 cgroup，宿主机的全局指标只能告诉你「有人在受伤」，组级指标才能告诉你是谁。下面的命令把某个组的匿名页、文件页与回收事件放在一起看，比单看 `memory.current` 更能解释它为什么被削。

```bash
$ grep -E '^(anon|file|active_anon|inactive_anon|pgscan|pgsteal|workingset_refault_anon) ' \
      /sys/fs/cgroup/app.slice/memory.stat
anon 1073741824
file 536870912
active_anon 734003200
inactive_anon 339738624
pgscan 183920
pgsteal 171204
workingset_refault_anon 2048
```

上面这组数字里，匿名页明显多于文件页，`pgscan` 与 `pgsteal` 的差值不大，说明组内回收效率尚可，`workingset_refault_anon` 只有两千多页，暂时没有出现严重抖动。把这些字段与 `memory.events` 的 `high`、`max` 增量拼在一起，才能判断这个组是正在被正常回收，还是已经贴着限额反复挣扎。

容器里还有一层层级语义，`memory.events` 统计的是该组及其子组的总和，`memory.events.local` 只统计该组自己。当父组看起来没有越线、子组却频繁触发 `high` 时，排查应当沿着 cgroup 树逐层往下找，而不是停在顶层读数上；同样，`memory.stat` 里的 `pgscan` 与 `pgsteal` 也是组内累积值，观察增量时要以两次采样的差值为准。

排查可以按下面这个顺序走一遍，避免一上来就改参数。

- 先看 `/proc/pressure/memory` 的 `full` 与 `some`，确认用户是否真的在承受压力。
- 再看 `allocstall` 与 `pgscand`，确认压力是否已经落到同步回收。
- 接着看 `pgscan` 与 `pgsteal` 的比值以及 `workingset_refault_*`，判断回收效率与误伤程度。
- 然后检查水位配置 `min_free_kbytes` 与 `watermark_scale_factor`，确认 kswapd 有没有足够的跑道。
- 最后看 `Unevictable`、Slab 不可回收部分、NUMA 节点分布与 cgroup 的 `memory.events`，定位结构性失衡。

把这份顺序变成例行巡检，比事后登录机器凭感觉敲命令要可靠得多。回收问题最麻烦的地方在于它的症状几乎总是借别人的指标出现，请求延迟、GC 停顿与 RPC 超时都可能是受害者，而真正的指纹安静地躺在 `/proc/vmstat`、`/proc/pressure/memory` 与 cgroup 文件里，等待被发现。

这些观测手段也有各自的版本前提，MGLRU 从 6.1 才进入主线，PSI 从 4.20 才可用，`memory.reclaim` 从 5.19 才提供，较老的发行版上可能看不到对应文件。写监控脚本或做跨机房对比时，先把版本前提核对清楚，否则很容易把「内核不支持」误判成「系统没有问题」。

最后把观测顺序固定下来：先看压力，也就是 PSI；再看方式，也就是 `pgscand` 与 `allocstall`；最后看效率，也就是 `pgscan` 与 `pgsteal` 的比值。顺序不能反，压力为零的系统，前面所有指标怎么难看都只是后台在正常干活；需要把这条链放进完整工具链时，可以接着读 [[Linux/内存管理/09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链|内存观测与调优]]。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 内存回收的完整机制。我们从三条水位线出发，看清了 min、low、high 如何把回收拆成后台预警与同步兜底两档，以及 `min_free_kbytes` 与 `watermark_scale_factor` 怎样决定跑道的宽窄；接着走进 Active 与 Inactive 双链 LRU，理解了硬件访问位、影子条目与 refault 计数如何用极便宜的代价近似判断冷热，文件页与匿名页的分离记账又怎样为按租户回收打好地基。

随后我们把 swappiness 放回成本模型里，确认它分配的是 200 份扫描预算而不是开关或阈值，取 0 只是把换出推迟到文件页枯竭之后。再往后，我们对照了 kswapd 与直接回收的成本结构，沿着 `__alloc_pages_slowpath()` 的重试链看到 16 轮无进展之后 OOM 如何登场，也看到了 MGLRU、PSI 与 cgroup v2 主动回收如何分别替换排序、观测与触发。

**内存回收的本质，是内核在信息不完全的条件下对页的价值做持续重新定价，并用后台线程与同步兜底两档机制让这种重新定价尽量不打扰正在运行的业务。** 你在生产上能做的最有价值的事，不是把每个旋钮都调到一个「标准值」，而是建立一套从压力到方式再到效率的观测顺序，让容量失衡在滑入直接回收之前就被看见。

在下一篇文章中，我们会沿着匿名页换出的那条路径继续往下走，进入 [[Linux/内存管理/05 Swap机制：磁盘充当内存的代价与边界|Swap 机制]] 的世界，看看磁盘充当内存究竟付出了哪些代价，swappiness=0 与真正关闭换出之间的区别又在哪里。

## 参考资料

1. Linux Kernel Documentation, *Administrator's Guide: sysctl/vm*（`min_free_kbytes`、`watermark_scale_factor`、`swappiness`、`vfs_cache_pressure`）: https://docs.kernel.org/admin-guide/sysctl/vm.html
2. Linux Kernel Documentation, *Multi-Gen LRU*（MGLRU 设计说明与 sysfs 接口）: https://docs.kernel.org/admin-guide/mm/multigen_lru.html
3. Linux Kernel Documentation, *Pressure Stall Information*（some/full 语义与触发器格式）: https://docs.kernel.org/accounting/psi.html
4. Linux Kernel Documentation, *Control Group v2: Memory*（`memory.min/low/high/max`、`memory.reclaim`、`memory.events`）: https://docs.kernel.org/admin-guide/cgroup-v2.html
5. Mel Gorman, *Understanding the Linux Virtual Memory Manager*, Chapter 6 与 Chapter 10, Prentice Hall, 2004.
6. Johannes Weiner, *PSI: Pressure Stall Information*, LWN.net, 2018: https://lwn.net/Articles/759781/
7. Yu Zhao, *Multi-Gen LRU* 系列补丁与 LWN 报道, 2021-2022: https://lwn.net/Articles/856931/
8. Linux Kernel 源码, `mm/vmscan.c`（回收主循环与 `get_scan_count()`）、`mm/page_alloc.c`（`__setup_per_zone_wmarks()`、`should_reclaim_retry()`）、`include/linux/mmzone.h`（水位定义）: https://github.com/torvalds/linux
