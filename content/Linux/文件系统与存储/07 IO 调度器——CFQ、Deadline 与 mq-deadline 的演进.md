---
title: "07 IO 调度器——CFQ、Deadline 与 mq-deadline 的演进"
date: 2026-12-21
tags: [Linux, 文件系统, 性能优化, 内核]
keywords: [IO 调度器, elevator, CFQ, deadline, mq-deadline, bfq, kyber, none, read_expire, write_expire, fifo_batch, writes_starved, front_merges, blk-mq, ioprio, slice_idle, low_latency, NVMe, SSD]
aliases: [Linux IO 调度器, CFQ 退场, mq-deadline 与 bfq, IO scheduler 演进]
---

# 07 IO 调度器——CFQ、Deadline 与 mq-deadline 的演进

**摘要：**

在上一篇文章里，我沿着块设备栈走完了 `bio` 到 `request` 再到 blk-mq 的路径，并说明调度器只是挂在派发点上的一个插件，今天我们就专门把这个插件拆开。IO 调度器真正做的事情可以拆成合并、排序与排队三件事，它们的收益随设备从机械盘走向 SSD 与 NVMe 逐条失效，而成本却大体固定，所以调度器的历史就是一部不断删减自身职责的历史。本文先算清机械寻道与闪存并行之间的物理账，再回到 elevator 单队列时代拆解 `noop`、`deadline` 与 `cfq` 的设计和取舍；随后解释 CFQ 为什么从未进入 blk-mq，而是随 legacy 单队列块层在 4.21/5.0 周期一起被删除；接着对照今天仍然存在的 `none`、`mq-deadline`、`kyber` 与 `bfq`，给出它们的调度单位、参数与失效条件；最后落到「这块盘该不该设调度器」的判据、反例与同一份负载的验证方法，并纠正 `elevator=`、`read_expire` 与 `rotational` 这几个最常见的误读。读完之后，你应当能判断一块盘是否需要调度器、该看哪些参数，以及哪些经验只属于旧内核。

## 调度器在调度什么：合并、排序与排队的三条前提

在上一篇文章中，我为你详细讲解了 [[Linux/文件系统与存储/06 块设备栈——从 bio 到 blk-mq 的 IO 路径|块设备栈]]，知道文件系统交出的 `bio` 会在块层被合并成 `request`、分配 tag、进入软件队列与硬件队列，最后经驱动落到设备上，而调度器只在请求离开软件队列、即将进入硬件队列的派发点上起作用。正因为它的位置如此靠后，讨论「该用哪个调度器」之前，必须先弄清楚它到底能改变什么。

关于 IO 调度器的争论经常一开口就陷入名词之争：有人说它负责给请求排序，有人说它负责公平分配带宽，有人说它在 NVMe 上什么都不做，这三种说法各自描述的都是同一个名字下的不同动作。把动作拆开、再看每个动作在什么硬件上才有收益，比记住名字有用得多。

第一个动作是合并，也就是把相邻扇区的两个请求拼成一次更大的传输，让设备少付一次协议开销、少走一趟寻道。合并主要发生在块层核心与 plug 列表里，`bio` 进入块层时先尝试并进 plug 中的请求或软件队列中的请求，调度器的 `bio_merge` 回调只参与其中一部分判断，所以即便把调度器切成 `none`，相邻 `bio` 仍然会被合并。

第二个动作是排序，也就是跨越整个队列重排请求顺序，让磁头沿着一个方向扫过去，把随机的柱面访问变成近似顺序的访问。排序的前提是「设备顺序访问确实更快」，这条前提在机械盘上几乎不容置疑，在闪存盘上却要打很大的折扣，因为闪存没有磁头，随机读与顺序读的差别更多来自命令开销与传输长度，而不是物理位置的远近。

第三个动作是排队与限流，它不改变请求之间的先后，只控制同一时刻允许有多少请求压在设备上，用并发度换延迟确定性。`kyber` 的令牌桶、`mq-deadline` 给异步请求设置的浅深度、`bfq` 的预算与 `cfq` 的空转都属于这一类，它们与 cgroup 的 `io.max`、`io.latency` 处在不同层次，但目标都是避免某类流量把队列填满之后让所有请求一起变慢。

这三种动作的收益曲线随硬件代际剧烈变化，而它们的成本却大体固定：合并要花 CPU 做区间比对，排序要花 CPU 维护红黑树，限流要花 CPU 做令牌计算与等待队列管理。**调度器不是在优化设备本身，而是在为设备无法自己解决的顺序与公平问题付费。** 当收益跌到成本之下时，删掉调度器反而更快，这句话听上去像反讽，却是 NVMe 时代的常态。

要理解排序为什么在机械盘上值钱，可以算一笔很具体的物理账。一块 7200 转的机械盘每转一圈约 8.3 毫秒，平均旋转等待约 4 毫秒，寻道时间在毫秒量级，而传输 4 KB 数据的时间只有几十微秒；一次随机读的延迟由寻道与旋转主导，所以单盘每秒只能完成一百多次随机 IO，而顺序读时磁头几乎不动，带宽可以轻松达到一百多兆字节每秒，两个数字之间相差好几个数量级。

我们不妨做一个反事实推演：假如内核完全不管请求顺序，任凭进程按什么次序提交就按什么次序下发，那么一台被数据库随机读打满的机器，其吞吐会退化到随机访问的物理极限，再多的内存与 PCIe 通道都救不回来；反过来，只要把一段时间窗内到达的请求按地址重排，把「读 A 柱面、读 Z 柱面、再读回 A 柱面」变成「从 A 扫到 Z」，同样的硬件就能多服务几倍的请求，这就是排序类调度器唯一站得住的理由。

这条理由的反面同样重要：一旦设备不再需要移动磁头，「顺序比随机快」这个前提就瓦解了。固态盘内部由多个闪存通道、多个 die 与复杂的地址映射组成，随机读与顺序读在设备内部都要经历同样的闪存页访问与通道调度，差异主要体现在传输长度与命令开销上；NVMe 又把队列数量与并发深度推高了一个量级，设备固件对「哪些请求可以并行、哪些该先做、哪些块即将被垃圾回收」掌握的信息远多于内核。

**排序的收益来自机械寻道，一旦设备不需要移动磁头，排序就从优化变成了开销。** 这也解释了为什么调度器的形态会跟着块层框架与硬件代际一起变，下面这张图把三个阶段与它们留下的实现放在一条时间线上。

还要区分调度器与 IO 优先级，`ioprio` 是请求携带的提示，`none` 完全忽略它，`mq-deadline` 按优先级分档排队，`bfq` 则把权重折算成预算。

调度器也不是唯一处理公平性的地方，cgroup v2 的 `io.max` 做绝对限速，`io.latency` 做延迟保护，`io.weight` 做权重分配，这些控制发生在请求进入调度器之前。

合并虽然不算调度器的主要职责，却直接决定调度器看到的请求形状，合并得越充分，交给调度器的请求越厚、数量越少。

固态盘没有磁头，随机读与顺序读的差距更多来自命令开销与传输长度，把机械盘的重排经验直接搬过去，往往只是为一个不存在的问题付费。

NVMe 把队列深度提高到几十上百，设备固件同时面对多个提交队列与内部闪存通道，它比内核更清楚请求落在哪个 die、哪些块即将被回收。

排序与公平也不是永远失效，当设备只有一条提交通道、多个租户争用同一块盘、或者业务需要可预测的延迟上限时，软件层仍然是设备固件给不了的承诺。

反过来，当设备队列足够深、请求本来就顺序、或者应用已经用 `O_DIRECT` 与多线程管好并发时，调度器能改变的只是请求进入设备的先后，吞吐与延迟的大头已经落在别处。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S1["elevator 单队列<br/>noop / deadline / cfq / anticipatory"] -->|"3.13 blk-mq 合入<br/>4.21/5.0 删除 legacy"| S2["blk-mq 多队列<br/>none / mq-deadline / kyber / bfq"]
    S2 -->|"NVMe 与深队列普及<br/>默认调度器收缩"| S3["多数设备使用 none<br/>公平与限速交给 cgroup"]

    classDef old fill:#44475a,stroke:#6272a4,color:#f8f8f2
    classDef mid fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef now fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class S1 old
    class S2 mid
    class S3 now
```

如上图所示，调度器的三个阶段不是简单的版本升级，而是框架替换与硬件变化共同作用的结果：elevator 时代的算法依赖全局队列与一把锁，blk-mq 时代只剩派发点上的插件，NVMe 时代多数设备连这个插件都不再需要。图 1 里 `cfq` 只出现在第一阶段，它从来没有进入 blk-mq，这一点在第三章会展开。

## elevator 时代：单队列、deadline 与 CFQ 的取舍

要理解 legacy 调度器的设计，先要回到它们的运行环境。旧框架下每个块设备只有一条 `request_queue`，所有 CPU 的 IO 都要在同一把 `queue_lock` 下入队，调度器在同一把锁下完成合并、排序与派发，驱动通过 `request_fn` 回调在队列锁的保护下把请求取走，这种由驱动主动来取的拉模型在机械盘时代完全够用。

elevator 框架本身负责锁、合并与派发的主干，具体的调度算法实现一组回调：如何判断两个请求能否合并、如何把新请求插入队列、如何从队列里取下一条请求、请求合并后如何更新结构。`noop`、`deadline`、`cfq`、`anticipatory` 都是挂在这个框架上的算法，它们共享同一个全局队列空间，也共享同一条顺序线。

`noop` 的名字容易让人以为它什么都不做，其实它保留合并，只是不做排序：新请求到达时先尝试与队列尾部合并，合不上就按 FIFO 顺序排队，驱动按顺序取走。它的实现只有几百行，没有红黑树、没有时间戳、没有优先级，适合那些自己就有良好顺序的硬件，例如带大容量缓存与电梯算法的 RAID 控制器，或者根本没有寻道成本的早期闪存盘与 RAM 盘。

`noop` 从未成为通用默认值，原因也很直接：它没有防饥饿机制，FIFO 意味着一个持续发请求的进程可以稳定地把队列填满，后来的读请求只能排在后面，没有排序也没有期限，排队时间可以直接变成无限长的延迟。在机械盘上这个问题尤其致命，所以 `noop` 长期只是「明知设备会自己排」时的选项，而不是通用桌面或服务器默认。

`anticipatory` 是更早的另一条路线，它试图在派发完一个同步读请求后空等一小段时间，赌同一个进程马上会发来相邻的下一条读，从而减少磁头来回移动。这个赌注在交互式负载与顺序读上偶尔有效，却以牺牲吞吐与复杂度为代价，随着 `cfq` 在 2.6.18 成为默认调度器，`anticipatory` 逐渐边缘化，并在 2.6.33 中被删除。

`deadline` 在 2.6.15 进入主线，它要解决的是排序与饥饿之间的矛盾：既要按扇区顺序扫描以减少寻道，又不能为了让磁头沿一个方向走而让某个请求无限期等待。它的数据结构由四样东西组成：读与写各一棵按扇区地址排序的红黑树，读与写各一条按到期时间排序的 FIFO 链表，每个请求插入时除了挂进排序树，还会算出自己的到期时刻并挂到对应的 FIFO 尾部。

```c
/* legacy deadline 的派发骨架，省略锁与统计 */
static struct request *deadline_dispatch(void)
{
    rq = fifo_head_expired(READ);
    if (rq)
        return rq;
    rq = fifo_head_expired(WRITE);
    if (rq)
        return rq;

    rq = next_in_direction();
    if (rq && ++dd->batching < dd->fifo_batch)
        return rq;

    dd->batching = 0;   /* 一批取满，回头复查过期链 */
    return NULL;
}
```

上面这段伪代码保留了 deadline 的全部行为骨架：读 FIFO 与写 FIFO 的头部一旦过期就立刻插队派发，否则沿上一次的扫描方向从排序树里取请求，连续取满 `fifo_batch` 条之后强制回头复查一次过期链。正是这段「回头查」的逻辑，保证了排序不会把某个请求无限期压住，也让 `deadline` 成为机械盘时代最常用的服务器调度器之一。

deadline 的参数不多，但每一个都在两种代价之间挪动。`read_expire` 默认 500 毫秒，表示读请求在调度队列里允许等待的上限；`write_expire` 默认 5 秒，因为写请求背后通常有 Page Cache 兜底（机制见 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]]），应用早已拿到写成功的返回值；`fifo_batch` 默认 16，决定一批连续派发的条数；`writes_starved` 默认 2，限制写能越过读的次数；`front_merges` 控制是否尝试向前合并。

**deadline 类调度器的期限只约束请求在调度队列里的等待，不约束设备的完成时间。** 请求一旦离开调度器被派发给驱动，排队时间就转由硬件队列与设备内部承担，调度器再也看不到它；所以把 `read_expire` 理解成「读延迟不超过 500 毫秒」是一种常见的误读，很多调优记录把它调到 100 毫秒后宣称尾延迟有保证，实测 p99 却仍在几百毫秒，原因正是期限只覆盖了软件队列这一小段。

读期限比写期限短一个数量级，理由在应用调用方式上：同步读的进程正阻塞在 `read()` 上等待结果，读延迟直接变成进程停顿；而写请求大多先进入 Page Cache，应用拿到的是内核收到数据的返回值，晚几百毫秒落盘通常不可见。不过这条前提在同步写场景下会反转，如果应用使用 `O_DSYNC` 或者绕过缓存直接发同步写，写请求的排队时间同样会变成进程停顿，这时读优先反而可能让写线程全部卡在块层，吞吐塌陷得比不设调度器更快。

`cfq` 是 elevator 时代最复杂也最贴近「公平」二字的实现，它在 2.6.18 成为多数发行版的默认调度器。它的出发点与 CPU 调度里的 CFS 相似：磁盘是共享资源，凭什么一个跑备份的进程可以把磁头占满，让前台的编辑器卡上几秒？它的做法是给每个进程或每个 IO 上下文维护一条独立的请求队列，再在这些队列之间轮转，轮转的计量单位是时间片与扇区量子的组合。

为了避免破坏顺序性，CFQ 引入了空转等待：一个同步队列的请求派发完之后，如果调度器判断它很可能马上再来一条相邻请求，就会空等一小段时间，让磁头停在原地，而不是切去服务别人再切回来。在机械盘上这套设计确实兑现了承诺，前台交互的响应会变好，后台批量任务也依然能跑满，`ionice` 的三档优先级与 cgroup 的 blkio 控制器也让公平性从进程级扩展到了进程组级。

CFQ 的代价在固态盘上暴露得最彻底。固态盘处理一条请求只要几十到几百微秒，调度器却可能为了等一条未必到来的相邻请求空等几毫秒，这段时间里设备本可以服务几十条别人的请求；同时 CFQ 按进程轮转，等于把设备能同时处理的并发请求切成许多小份，单进程的队列深度被算法性地限死，深队列设备的并行能力根本无法释放。

elevator 框架下的合并与排序都在 `queue_lock` 保护区内完成，锁的持有时间由调度器的插入、查找与合并操作决定，这是单队列时代高 IOPS 设备首先撞上锁瓶颈的原因。

deadline 把读树与写树分开维护，是为了让两个方向各自保持顺序性，同时用读优先策略保证同步读不会被大量异步写拖住。

`fifo_batch` 控制一批连续派发的请求数，取满之后强制回头查过期链，取小则过期检查更频繁、延迟更稳，但排序窗口更碎。

`writes_starved` 限制连续服务多少次读之后必须让一次写插队，它防止写请求在顺序扫描中被无限期压住。

`front_merges` 默认开启，让新请求可以尝试并入已有请求的头部，这在顺序写上有帮助，在随机负载下却往往找不到可合并对象。

CFQ 的进程队列按 IO 上下文与进程组组织，同一进程的多个线程如果共享 IO 上下文会落在同一队列，不同 cgroup 则按组权重参与轮转。

CFQ 的时间片与扇区量子面向顺序与随机混合负载，同步队列可以连续派发若干请求，异步队列则被限制在更小的份额里，避免写回挤走前台交互。

空转等待是 CFQ 最受争议的设计，它假设同一进程的下一条相邻请求会很快到达，这个假设在桌面顺序读写里成立，在随机与多进程并发里却会让设备空等。

anticipatory 的退场说明了一个规律，依靠预测未来请求来换取顺序性的调度器，在设备与负载变化时最容易失效。

legacy deadline 的 500 毫秒读期限与 5 秒写期限不是从硬件能力推导出来的，而是为「同步读阻塞进程、写有 Page Cache 缓冲」的应用模型服务的默认值。

把 elevator 时代的请求流向画出来，就能看清调度器、锁与驱动之间的关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    BIO["bio 提交"] --> LOCK["request_queue 与 queue_lock"]
    LOCK --> MERGE["合并尝试"]
    MERGE -->|"合并成功"| REQ["已有 request"]
    MERGE -->|"合并失败"| INSERT["插入调度器"]
    INSERT --> SORT["deadline 红黑树<br/>或 cfq 进程队列"]
    SORT --> DISPATCH["elevator_dispatch_fn"]
    DISPATCH --> PULL["驱动 request_fn<br/>主动取请求"]
    PULL --> DEV["块设备"]

    classDef lock fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef core fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef dev fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class LOCK,MERGE,INSERT,SORT,DISPATCH core
    class PULL,DEV dev
```

如上图所示，elevator 时代所有 CPU 的请求都要经过同一个队列与同一把锁，排序与合并都在这个全局空间里完成，驱动再从队列尾部把请求取走。图 2 里的这条单线结构既是 CFQ 能实现全局公平的基础，也是它在多核与深队列设备上无法扩展的根源。

## CFQ 为什么没有进入 blk-mq：一次框架更替的退场

关于 CFQ 的退场，流传最广的说法是「Linux 5.0 删除了 CFQ，换成了 mq-deadline」，这句话的结论没错，过程却常常被讲错。准确的时间线是：blk-mq 在 2013 年的 3.13 内核中合入，它从一开始就没有 CFQ 这个实现；此后数年内核同时存在两套块层，新设备走 blk-mq，老驱动与部分企业发行版的稳定分支仍走 legacy 单队列路径，CFQ 只活在后者里。

到 2018 年底至 2019 年初的 4.21 开发周期，维护者把 legacy 单队列块层连同其上的调度器整体删除，`cfq-iosched.c`、`deadline-iosched.c` 与 `noop-iosched.c` 一起从源码树中消失；而 4.21 正是后来被改名为 5.0 的那个版本，所以按发布版本号说「5.0 删除 CFQ」与按提交记录说「4.21 删除」指向的是同一件事。

**CFQ 不是被某个调度器取代，而是随它依赖的单队列块层一起被删除。** 取代 CFQ 的不是 mq-deadline，而是整个 blk-mq 框架；mq-deadline 只是 legacy deadline 在新框架下的移植，它的调度哲学与 CFQ 并不相同，真正继承 CFQ 公平理念的是后来重新设计的 `bfq`。

那么，CFQ 为什么没有被移植到 blk-mq 呢？原因不是工程量太大，而是它的核心假设在新框架里同时失效。第一是全局锁与全局视角的消失：CFQ 的公平性依赖一个全局视图，它要知道当前有哪些进程队列在等待、各自的份额用到了哪里，才能决定下一个该服务谁；在多队列框架里，每个硬件队列独立派发，进程 A 的请求可能散落在多个硬件队列上，不加全局锁就无法维持公平，加了全局锁又会把 blk-mq 的收益全部还回去。

第二是进程队列维度的消失。CFQ 的调度单位是每个进程的请求队列，而 blk-mq 的队列按 CPU 与硬件通道组织，进程维度只以 `io_context`、IO 优先级与 cgroup 归属的形式留下一点痕迹；要在多队列上恢复进程级公平，就得在派发时反查请求属于谁，再维护跨队列的权重账本，这与 blk-mq「派发路径要足够短」的设计目标直接矛盾。

第三是空转等待失去了意义。CFQ 的空转是为了让磁头停在原地等待同一个进程的下一条相邻请求，从而保住顺序性；在 blk-mq 里，请求来自多个 CPU、多个硬件队列，调度器空转时并不能确定下一条请求会落到哪个队列上，而且设备内部本来就有并行能力，空转一条硬件队列并不会让整块盘停下来，只会让其他队列的机会被浪费。

这三条合起来说明，CFQ 不是「没来得及移植」，而是它赖以成立的前提在新框架里全部失效。这也是为什么最终进入 blk-mq 的四个实现里，没有一个试图完整复刻 CFQ 的进程队列模型；`bfq` 虽然同样关心公平，却换了一套基于扇区预算与队列权重的新数据结构。

准确地说，CFQ 的源码是 `block/cfq-iosched.c`，legacy deadline 是 `block/deadline-iosched.c`，legacy noop 是 `block/noop-iosched.c`，它们在 5.0 的源码树里都已经不存在。

企业发行版里还能见到 CFQ，是因为 RHEL 6 停留在 2.6.32、RHEL 7 停留在 3.10，这些内核仍使用 legacy 单队列块层；更新的发行版主线已经转向 blk-mq，拿 RHEL 7 的压测结果去指导 5.x 之后的机器等于跨了两次框架更替。

如果 `scheduler` 文件里还能看到 `cfq`，说明这台机器运行的内核老到仍在用 legacy 块层，讨论 mq-deadline 的 `read_expire` 与 `prio_aging_expire` 也就没有意义。

CFQ 的公平性依赖全局请求计数与队列权重，到了多队列框架里，同一进程的请求可能同时出现在多个硬件队列上，调度器要反查进程并维护跨队列账本。

bfq 能在 blk-mq 上实现公平，是因为它在队列内用扇区预算与权重做分层调度，而不是试图恢复一张全局的进程时间片表。

从工程角度看，CFQ 的删除减少了内核里一大块状态机与锁，也让每个设备只面对一套 blk-mq 路径，代价是依赖进程级公平的旧场景必须迁移到 bfq 或 cgroup。

需要明确的是，CFQ 退场不等于公平问题消失，只是公平性从块层调度器转移到了 cgroup 与更上层的资源管理，多租户隔离的正确入口是 cgroup v2 的 IO 控制器。

把 legacy 单队列与 blk-mq 的路径画在一起，CFQ 消失的位置就很清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph L["legacy 单队列"]
        A1["bio 提交"] --> A2["全局 request_queue<br/>queue_lock"]
        A2 --> A3["elevator 排序<br/>cfq / deadline / noop"]
        A3 --> A4["单一派发队列"]
        A4 --> A5["驱动 request_fn"]
    end
    subgraph M["blk-mq 多队列"]
        B1["bio 提交"] --> B2["per-CPU 软件队列<br/>本地合并"]
        B2 --> B3["调度器插件<br/>none / mq-deadline / kyber / bfq"]
        B3 --> B4["硬件队列 hctx<br/>tag 池"]
        B4 --> B5["驱动 queue_rq"]
    end
    A3 -.->|"CFQ 不存在移植版<br/>随 legacy 一起删除"| B3

    classDef old fill:#44475a,stroke:#6272a4,color:#f8f8f2
    classDef new fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class A1,A2,A3,A4,A5 old
    class B1,B2,B3,B4,B5 new
```

如上图所示，legacy 路径上所有请求穿过同一个全局队列与同一把锁，调度器拥有全局顺序；blk-mq 路径上每个 CPU 先在自己的软件队列排队，调度器只在硬件队列派发时被调用，CFQ 所依赖的全局进程视图与全局顺序已经不存在。图 3 里 `CFQ` 没有出现在 blk-mq 那一侧，并不是因为它没有被编译进内核，而是因为内核里已经没有它能挂接的框架。

这条时间线带来两个直接推论。其一，任何 blk-mq 设备上都不可能把调度器切成 `cfq`，因为内核里没有这个实现；网上那些 `cfq` 与 `deadline` 的压测对比图，绝大多数来自 4.x 之前的单队列内或者 RHEL 6/7 这类长期维护旧代码的发行版，把它们套到今天的机器上是刻舟求剑。

其二，「CFQ 在 5.0 被 mq-deadline 取代」这个说法也不准确。`mq-deadline` 早在 4.11 就已进入主线，比 5.0 早了两年多，它的设计来源是 legacy deadline 而不是 CFQ；`bfq` 与 `kyber` 也在 4.12 合入，它们与 CFQ 之间隔着一次完整的框架更替。真正继承 CFQ 公平理念的是 `bfq`，但 `bfq` 与 CFQ 之间隔着一整套重新设计的数据结构。

## 现存四个调度器：none、mq-deadline、kyber 与 bfq

今天在 `/sys/block/<dev>/queue/scheduler` 里能看到的调度器只有 `none`、`mq-deadline`、`kyber` 与 `bfq` 四个，它们在 blk-mq 里的位置都是派发点上的插件，具体实现通过 `elevator_mq_ops` 注册一组回调：`request_merge` 与 `bio_merge` 参与合并尝试，`limit_depth` 限制浅深度，`prepare_request` 与 `finish_request` 管理私有数据，`dispatch_request` 与 `has_work` 决定派发什么、还有没有活。

```c
/* block/elevator.h，6.x 中的 mq 调度器接口，节选 */
struct elevator_mq_ops {
    bool (*bio_merge)(struct request_queue *, struct bio *, unsigned int);
    int (*request_merge)(struct request_queue *q, struct request **, struct bio *);
    void (*limit_depth)(blk_opf_t, struct blk_mq_alloc_data *);
    void (*prepare_request)(struct request *);
    void (*finish_request)(struct request *);
    void (*insert_requests)(struct blk_mq_hw_ctx *hctx,
                            struct list_head *list, blk_insert_t flags);
    struct request *(*dispatch_request)(struct blk_mq_hw_ctx *);
    bool (*has_work)(struct blk_mq_hw_ctx *);
    void (*completed_request)(struct request *, u64);
    void (*requeue_request)(struct request *);
};
```

上面这段结构体是 6.x 的 `block/elevator.h` 里 `elevator_mq_ops` 的节选，`insert_requests` 负责把一批请求放进调度器，`dispatch_request` 在派发时返回下一条要下发的请求，`limit_depth` 与 `prepare_request` 则允许调度器介入 tag 深度与请求初始化。接口本身很薄，这正说明调度器在 blk-mq 里只是派发路径上的插件，而不是请求入队的必经之路。

带调度器的请求会先通过 `blk_mq_sched_insert_request()` 取得调度器 tag 并挂进调度器维护的结构，随后由 `blk_mq_sched_dispatch_requests()` 驱动 `blk_mq_do_dispatch_sched()` 循环向调度器要下一条请求；没有调度器时，框架直接跳过这一整套，把请求从软件队列拿到硬件派发队列。**`none` 不是什么都不做的调度器，而是根本没有调度器这一层。**

`none` 在 `elevator_get_default()` 里对应的是 `q->elevator == NULL` 的状态，设备初始化时如果没有找到合适的调度器，或者设备被标记为 `BLK_MQ_F_NO_SCHED_BY_DEFAULT`，队列就直接走无调度器路径。

`none` 下 `q->nr_requests` 会等于 `tag_set->queue_depth`，`iosched/` 目录也不存在，所以在 `none` 设备上调整 `read_expire`、`fifo_batch` 或 `low_latency` 根本没有落点。

`none` 也不是没有延迟问题，只是它把排队与并行全部交给设备固件，应用侧并发越高，设备内部排队与尾延迟越不可控，这也是多租户场景必须依赖 cgroup 限制的原因。

`none` 的行为可以用两句话说完：请求进入本 CPU 的软件队列时就地合并，凑不成合并的请求按到达顺序排队，硬件队列有空位就直接搬过去，没有排序，没有期限，没有权重。它在 blk-mq 上对应的是「不注册任何调度器」这条短路，而不是 legacy `noop` 的改名，legacy `noop` 有自己独立的合并策略，`none` 的合并完全由块层核心完成。

`none` 并不等于放任自流，它保留了两件事：合并与背压。合并仍然在块层核心与 plug 列表里完成，相邻 `bio` 会被拼成更大的请求；背压来自 tag 数量，硬件队列的 tag 用尽时新请求只能在软件队列里等待，这构成了一种粗糙但有效的限流。所以在把队列深度开得很大的机器上，`none` 依然能把设备打满，它缺的只是「公平」与「最坏延迟」这两个承诺。

代价同样清楚。多租户环境下，一个进程可以用深队列把 tag 占满，其他进程的请求只能排队，谁先谁后完全由到达顺序决定，没有任何机制阻止这种挤压；对延迟敏感的服务与后台批处理共用一块盘时，`none` 会让前者的尾延迟随后者的负载漂移，而这种漂移在监控上表现为「高峰期偶发卡顿」，很难归因。

`mq-deadline` 是 legacy deadline 在 blk-mq 上的移植，4.11 进入主线。它继承了读与写各一棵按扇区排序的红黑树、读与写各一条按到期时间排序的 FIFO 链表，以及 `read_expire`、`write_expire`、`writes_starved`、`fifo_batch`、`front_merges` 这些参数；在 6.x 里它还按 IO 优先级分成实时、尽力、空闲三档，每档各自维护排序树与过期链，并用 `prio_aging_expire` 防止低优先级请求被高优先级请求长期压住。

**`mq-deadline` 是 legacy deadline 在 blk-mq 上的移植，不是 CFQ 的替代品。** 它的调度状态挂在 `request_queue` 的 `elevator_data` 上，由一把 `dd->lock` 保护，而不是每个硬件队列各有一套独立状态；6.x 的实现还设置了 `QUEUE_FLAG_SQ_SCHED`，把派发收拢到队列级进行，这既让多个硬件队列共享同一套期限表，也意味着每个请求仍然要等队列级的锁与派发时机。

```c
/* block/mq-deadline.c，6.x 的队列级调度状态，节选 */
struct deadline_data {
    struct dd_per_prio per_prio[DD_PRIO_COUNT]; /* 三档优先级各一组树与链 */
    enum dd_data_dir last_dir;
    unsigned int batching;
    unsigned int starved;
    int fifo_expire[DD_DIR_COUNT]; /* read_expire 与 write_expire */
    int fifo_batch;
    int writes_starved;
    int front_merges;
    u32 async_depth;
    int prio_aging_expire;
    spinlock_t lock;       /* 保护整个队列的调度状态 */
    spinlock_t zone_lock;
};
```

上面这份 `deadline_data` 在 `dd_init_sched()` 里按 `request_queue` 分配一份，挂到 `q->elevator->elevator_data`，而不是每个硬件队列各分配一份；`per_prio` 数组按实时、尽力、空闲三档分别保存排序树与过期链，`dd->lock` 保护整个队列的调度状态，后面的 `async_depth` 则来自 `dd_limit_depth()` 的浅深度计算。理解这一点很重要，因为「每个硬件队列各有一套 read_expire」是一个常见误解，实际实现里期限参数是队列级共享的，硬件队列只影响派发时由哪个提交通道把请求交给设备。

`mq-deadline` 的参数全部位于 `/sys/block/<dev>/queue/iosched/` 之下，只在设备当前使用它时才有意义。`read_expire` 默认 500 毫秒，`write_expire` 默认 5000 毫秒，`writes_starved` 默认 2，`fifo_batch` 默认 16，`front_merges` 默认 1，`prio_aging_expire` 默认 10 秒；此外还有一个 `async_depth`，`dd_limit_depth()` 会把异步请求与写的浅深度限制在约四分之三的 tag 数量上，避免异步请求把同步读的 tag 全部占掉。

这些参数的作用对象只有一个：请求在调度器队列里的最坏等待时间。把 `read_expire` 从 500 毫秒调到 200 毫秒，读请求能攒在排序树里的时间窗缩短到原来的四成，窗口内可排序的请求数随之减少，磁头改变方向的次数上升，读吞吐可能下降几个百分点，换来的是调度队列里的最坏等待从 500 毫秒压到 200 毫秒；反过来调到 1000 毫秒，排序窗口翻倍，吞吐略升，但一旦出现写洪峰，读的排队上限也会跟着抬高。

`mq-deadline` 在 6.x 里支持实时、尽力、空闲三档 `ioprio`，并把 `prio_aging_expire` 默认设为 10 秒，避免低优先级请求被高优先级请求无限期压住。

`async_depth` 把异步请求与写的浅深度限制在约四分之三的 tag 数量上，同步读不受这个浅深度约束，在混合读写里能明显降低同步读的排队时间。

`QUEUE_FLAG_SQ_SCHED` 让派发在同一时刻只从一条硬件队列推进，避免多条硬件队列争抢同一套队列级排序结构，代价是调度器本身可能成为队列级的串行点。

`mq-deadline` 是内核在 6.x 里对单硬件队列设备的默认选择，`block/elevator.c` 的 `elevator_get_default()` 会先看设备是否有 `BLK_MQ_F_NO_SCHED_BY_DEFAULT` 标志，再看 `nr_hw_queues` 是否为 1，只有单硬件队列或者共享 tag 的队列才会默认选 `mq-deadline`，多硬件队列默认返回 `none`。注意这是内核默认值，发行版 udev 规则可能把 SATA 盘设成 `mq-deadline`、把 NVMe 盘设成 `none`，最终以 `scheduler` 文件里方括号标出的值为准。

`kyber` 在 4.12 合入，设计出发点与前两个都不同：它不排序、不做进程公平，只做一件事，把并发度控制在刚好能让延迟停在目标值附近。它的世界观是，设备的总处理能力终究有限，请求积压越多、排队越久，与其预测哪种顺序更好，不如直接观测现在延迟是多少，然后加减允许同时在飞的请求数。

实现上，`kyber` 把请求分成读、写、丢弃、其他四个调度域，每个域有自己的令牌桶、目标延迟与最大深度；默认目标延迟是读 2 毫秒、写 10 毫秒、丢弃 5 秒，默认最大深度是读 256、写 128、丢弃 64、其他 16。派发时某类请求要先拿到令牌才能下发，令牌不足就等待；系统周期性地用每 CPU 的延迟直方图采样实际完成延迟，与目标值比较，高于目标就收令牌，低于目标就放令牌。

一个容易忽略的细节是，`kyber` 把约四分之三的并发额度留给异步请求，剩下四分之一预留给同步请求，避免异步 IO 洪峰把同步读的令牌抢光。这个设计与 `mq-deadline` 的 `async_depth` 目标相似，都是让同步读不必排在写或异步请求后面，但 `kyber` 靠的是令牌与延迟反馈，而不是扇区排序与过期链。

`kyber` 的目标延迟可以通过 `read_lat_nsec` 与 `write_lat_nsec` 调整，但它不按扇区排序，也不给进程分配预算，只根据延迟反馈控制每类请求的在途令牌数量。

`kyber` 的有效性依赖一个隐含假设：设备的延迟与并发之间存在单调、相对稳定的关系，增加并发会让延迟上升，减少并发会让延迟下降。这个假设在中等并发区间对多数固态盘成立，但到了接近设备饱和的区间，延迟会因为内部垃圾回收、通道争用而突然跳变，反馈的滞后就会导致振荡，令牌收得太晚延迟已经爆了，放得太早又立刻打满。

下面这张反馈图把 `kyber` 的闭环画了出来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["请求按域入队<br/>READ / WRITE / DISCARD / OTHER"] --> B["令牌桶<br/>令牌数即并发上限"]
    B --> C["拿到令牌才允许派发"]
    C --> D["设备完成请求"]
    D --> E["每 CPU 延迟直方图<br/>采样实际延迟"]
    E -->|"高于目标"| F["回收令牌<br/>降低并发"]
    E -->|"低于目标"| G["发放令牌<br/>提高并发"]
    F --> B
    G --> B

    classDef dom fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef ctl fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef ok fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class A,C,D dom
    class B,E,F,G ctl
```

如上图所示，`kyber` 的令牌数不是静态配置，而是被实测延迟持续修正的量，它没有队列历史，也没有对设备内部状态的认知，只凭一个滞后的误差信号做比例式调整。图 4 的这个闭环决定了它适合设备本身足够快、延迟目标明确、负载相对平稳的场景，而在机械盘上缺少排序、在深队列 NVMe 上又多数不如 `none` 直接。

`bfq` 是四个实现里唯一还认真做进程级公平的，它在 4.12 合入，问题意识继承自 CFQ，计量方式却完全换了一套：不按时间片切，而按扇区预算切。每个进程或每个 cgroup 对应一条 bfq 队列，队列获得一个以扇区计的预算，该队列的请求被连续派发直到预算耗尽或出现更该被服务的队列，之后让位给其他队列。

预算不是固定的，会根据队列的历史行为自适应：持续做大块顺序写的队列会被判定为吞吐型，预算放大，让它尽量连续地占用设备；请求短而零散的队列会被判定为交互型，预算缩小，让它尽快把手里那点活干完并让位。权重来自 IO 优先级与 cgroup 配置，实时、尽力、空闲三档映射到不同份额，`low_latency` 默认开启，`slice_idle` 默认约 8 毫秒，`max_budget` 默认 16384 个扇区。

**`bfq` 继承了 CFQ 的公平问题意识，但把时间片轮转改成了扇区预算，并把空转窗口做成了可调参数。** 它在桌面与浅队列机械盘上能把文件打开、保存、程序启动这类交互延迟压得很低，代价是吞吐与 CPU：为了保住交互队列的响应，设备不能总被大块顺序 IO 占满，批量任务的完成时间会被拉长，而且每个队列的记账、预算调整与调度本身都要消耗 CPU。

`bfq` 的预算按扇区而不是时间计算，是因为扇区量更容易与请求大小、吞吐目标对应，也更容易在进程之间做加权分配。

`bfq` 的自适应预算让交互型队列快速让位、吞吐型队列连续占用设备，这与 CFQ 按时间片轮转的直觉正好相反，也是它在桌面场景下能把交互延迟压低的来源。

`bfq` 还有 `max_budget`、`strict_guarantees`、`timeout_sync`、`fifo_expire_sync` 等参数，默认值是为桌面与机械盘设计的，搬到服务器 SSD 上之前至少要先关掉 `low_latency` 并把 `slice_idle` 调成 0 做对照。

在固态盘上，`bfq` 的 `slice_idle` 与 `low_latency` 很容易变成负担，空等 8 毫秒在微秒级设备上是纯粹的浪费，深队列 NVMe 上把并发切碎也会让吞吐明显下降。纯吞吐场景应当关掉 `low_latency`，非旋转设备通常把 `slice_idle` 设为 0，但在 NVMe 上更常见的结论是根本不要用 `bfq`。

把四个现存调度器的定位放在一张表里，差异会更直观。

| 名称 | 出身与合入版本 | 调度单位 | 主要目标 | 典型场景与代价 |
| :--- | :--- | :--- | :--- | :--- |
| `none` | blk-mq 自带，无调度器 | 无 | 零干预，把顺序交给设备 | NVMe、高性能 SSD；无公平与延迟上限 |
| `mq-deadline` | legacy deadline 移植，4.11 | 请求与截止期 | 给读写各设一道最坏等待上限 | 机械盘、单队列设备；排序收益随设备变快而衰减 |
| `kyber` | Facebook 提交，4.12 | 请求类别与令牌 | 用延迟反馈控制并发 | 快速设备、延迟敏感服务；反馈滞后可能振荡 |
| `bfq` | Paolo Valente 等，4.12 | 进程或 cgroup 的扇区预算 | 进程间公平与交互延迟 | 桌面、浅队列多租户；CPU 开销高，深队列吞吐受损 |

这四个名字与 legacy 时代并不一一对应：`none` 不是 `noop` 的改名，`mq-deadline` 不是 `deadline` 的简单编译版本，`bfq` 也不是 `cfq` 的后继代码。把新旧名字当成同一事物的不同称呼，是选型时最常见的概念错误；而把 `mq-deadline` 当成 CFQ 的替代品，更是把两个问题意识完全不同的调度器混在了一起。

这些调度器与参数在 sysfs 里的读法本身也有不少细节。

```bash
$ cat /sys/block/nvme0n1/queue/scheduler
[none] mq-deadline kyber bfq

$ cat /sys/block/sda/queue/scheduler
[mq-deadline] kyber bfq none

$ echo mq-deadline > /sys/block/sda/queue/scheduler
$ ls /sys/block/sda/queue/iosched/
async_depth  fifo_batch  front_merges  prio_aging_expire  read_expire  write_expire  writes_starved
```

上面这段输出里，方括号标出的值才是当前生效的调度器，方括号外的是这台设备在这套内核上支持的备选；写入名字会立即生效，不需要重启，也不会影响已经在飞的请求，但 `iosched/` 目录下的参数集合会随当前调度器变化，切到 `none` 之后目录可能为空或不存在。还要注意，可选值列表里出现某个名字只说明内核编译了它且驱动没有拒绝，并不代表这台设备的硬件适合它。

并不是所有块设备都有可切换的调度器。`zram`、部分 `dm` 目标与虚拟盘在 `scheduler` 文件里可能只列 `none`，写入其他名字会返回错误；`loop`、`md`、多路径这些组合设备的真实排队发生在底层物理盘上，调度器与队列参数应当设在承载 IO 的物理设备上，在组合设备上设置往往只影响最上面那层几乎不存在的队列。

## 该不该设调度器：判据、反例与同负载对照

走到这里，问题就从「选哪个调度器」变成了「这块盘到底要不要设调度器」。内核在 6.x 里的默认策略已经给出了一个初步答案：单硬件队列设备默认 `mq-deadline`，多硬件队列设备默认 `none`，驱动可以通过 `BLK_MQ_F_NO_SCHED_BY_DEFAULT` 明确表示不需要默认调度器；发行版则常用 udev 规则按 `rotational` 属性或设备类型再覆盖一次。

判断一块盘该不该设调度器，可以沿着三个问题往下走：设备自己能不能把顺序排好，这块盘上有没有别人跟你抢，以及你是否有一条明确的延迟底线。机械盘与单队列 SATA 盘的寻道成本高、设备内部并行度低，排序与期限仍有收益；NVMe 盘内部队列深、固件自己会调度，软件排序大多是重复劳动；多租户共用一块盘时，公平与限速最好交给 cgroup 的 `io.max`、`io.latency` 与 `io.weight`，而不是指望一个只看到部分队列的调度器。

把常见的设备与负载压缩成一张判据表，就是选型时真正需要查的东西。

| 设备与负载 | 首选 | 备选 | 判据 |
| :--- | :--- | :--- | :--- |
| 机械盘，随机读写混合 | `mq-deadline` | `bfq`（需要进程公平时） | 寻道成本主导，排序与期限仍有收益 |
| 机械盘，桌面交互优先 | `bfq` | `mq-deadline` | 交互延迟优先于批量吞吐，能接受 CPU 开销 |
| SATA SSD，混合读写且有同步读 | `mq-deadline` | `none`（纯顺序或纯并发） | 单队列设备缺少设备端并行，软件排序仍有价值 |
| NVMe，单应用深队列随机为主 | `none` | `mq-deadline`（需要延迟底线时） | 设备内部排队能力强，软件排序是重复劳动 |
| NVMe，多租户且尾延迟敏感 | `none` 加 cgroup 限制 | `kyber` | 公平性交给 blk-cgroup，而不是依赖单队列调度 |
| 虚拟盘、`loop`、`md` | 不设或跟随底层 | 在物理盘上设置 | 组合设备的排队发生在底层，上层设置通常无意义 |

这张表的主轴不是设备型号，而是「设备能否自己排好序」与「有没有人跟你抢」这两个问题。据此还可以画出一棵更直观的决策树。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START{"介质有寻道成本吗"} -->|"是"| Q1{"是否多租户或桌面交互"}
    Q1 -->|"是"| BFQ["bfq<br/>纯吞吐场景关闭 low_latency"]
    Q1 -->|"否"| DD["mq-deadline<br/>按延迟要求调 read_expire"]
    START -->|"否"| Q2{"是否有明确的延迟目标"}
    Q2 -->|"是"| KYB["kyber<br/>给读写设不同目标延迟"]
    Q2 -->|"否"| Q3{"是否多租户共用"}
    Q3 -->|"是"| CG["none 加 cgroup<br/>io.max / io.latency / io.weight"]
    Q3 -->|"否"| NONE["none<br/>把排队交给设备"]
    NONE --> CHECK{"实测软件排队占比高吗"}
    CG --> CHECK
    DD --> CHECK
    BFQ --> CHECK
    KYB --> CHECK
    CHECK -->|"否"| KEEP["保持现状<br/>转向应用并发与块大小"]
    CHECK -->|"是"| TUNE["才有必要继续调调度器参数"]

    classDef q fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef act fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef done fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class START,Q1,Q2,Q3,CHECK q
    class BFQ,DD,KYB,CG,NONE,KEEP,TUNE act
```

如上图所示，决策树的每个分支都对应前面某一章的前提判断，最终都会走到「实测软件排队占比」这一步。图 5 想表达的是，选型给出的是起点而不是结论，真正决定是否保留设置的，是 `blktrace` 里请求在调度队列里待了多久，而不是调度器名字听起来是否更高级。

换调度器之前，至少要先排除三种「换了也没用」的情形。第一种是设备队列已经足够深，调度器的排序收益建立在设备一次只能做一件事的假设上，当设备能同时处理几十上百条请求时，重排的边际收益被并行度淹没，而调度器自身的 CPU 与排队开销却是实打实的，这时常见的观测结果是吞吐在噪声范围内波动、尾延迟没有系统性改善、CPU 反而多花了一点。

第二种是负载本身就是顺序 IO，排序算法的价值来自把随机变顺序，如果请求本来就是顺序的，排序无事可做，唯一的差别是合并窗口大小与派发时机。日志追加、大文件拷贝、顺序扫描这类负载在四个调度器上的表现差异通常小到不值得折腾，此时影响吞吐的是块大小、预读、队列深度这些参数，而不是调度器。

第三种是上层已经是大量并发的直接 IO，应用用 `O_DIRECT` 加几十上百的队列深度自己管住了 IO 的形状与并发，请求到达块层时已经是一批批成型的、地址连续的请求，调度器既没有重排空间，也没有限流必要性。数据库、分布式存储这类应用通常自带 IO 调度逻辑，它们真正需要的是内核别挡路，而不是内核替它排队。

在排查现场，这三种情形有一个共同点：瓶颈不在这一层。判断方法也不复杂，用 `blktrace` 或 `bpftrace` 看请求在软件队列里待了多久，把 `Q` 或 `I` 到 `D` 的间隔与 `D` 到 `C` 的设备服务时间比较，如果前者在端到端延迟里占比很小，无论把调度器换成什么都不会有变化。

**换调度器之前，先用 blktrace 确认软件排队在端到端延迟里占了多大比例。** 如果 `Q` 到 `D` 很短而 `D` 到 `C` 很长，问题在设备、固件或链路；如果两段都不长但应用仍然慢，问题可能在文件系统的元数据提交、日志提交（实现见 [[Linux/文件系统与存储/04 ext4 深度解析——日志、Extent 树与 Flex BG|ext4 深度解析]]）或上层锁等待，而不是块层调度。

要更精细地把调度器等待与设备服务分开，可以用 `bpftrace` 对 `block_rq_insert`、`block_rq_issue` 与 `block_rq_complete` 三个事件做配对。

```bash
$ bpftrace -e '
tracepoint:block:block_rq_insert {
    @insert[args->dev, args->sector] = nsecs;
}
tracepoint:block:block_rq_issue {
    @insert[args->dev, args->sector]
        ? (@qwait[args->dev] =
               hist((nsecs - @insert[args->dev, args->sector]) / 1000),
           delete(@insert[args->dev, args->sector]))
        : 0;
    @issue[args->dev, args->sector] = nsecs;
}
tracepoint:block:block_rq_complete {
    @svc[args->dev] =
        hist((nsecs - @issue[args->dev, args->sector]) / 1000);
    delete(@issue[args->dev, args->sector]);
}'
```

上面这段脚本把 `insert` 到 `issue` 的间隔聚合为 `@qwait`，把 `issue` 到 `complete` 的间隔聚合为 `@svc`，前者覆盖请求在调度器与软件队列里的等待，后者覆盖驱动与设备服务时间。完成事件发生在中断或软中断上下文，设备号与扇区必须与插入事件一致，分析分区负载时还要确认抓到的是分区设备号还是整盘设备号。

如果生产环境不允许加载 BPF 或者事件量太大，也可以用 `blktrace` 与 `blkparse` 抓一小段时间，再用脚本按设备与请求号配对；关键不是工具多高级，而是能把 `Q`、`I`、`D`、`C` 几个时间戳对齐到同一个请求上。

除了这三个前提，还有几个必须记住的反例。第一个是把 `elevator=deadline` 或 `elevator=cfq` 写进内核命令行，这些参数在 legacy 时代有效，但 5.0 之后内核已经不再把它们应用到设备上，5.10 起还会在启动时直接打印「Kernel parameter elevator= does not have any effect anymore」的警告；排查者以为已经生效，实际设备仍在按发行版默认值运行，于是后续所有对比都建立在错误前提上。

**`elevator=` 在现代内核里已经失效，按设备写 sysfs 才是入口。** 如果你要设默认值，应该写进 udev 规则或者启动脚本，用 `echo` 写入 `/sys/block/<dev>/queue/scheduler`，并注意 sysfs 的值不会持久化，设备重新扫描或系统重启之后会回到内核默认值或 udev 规则设定的值。

```bash
$ dmesg | grep -i elevator
[    0.000000] Kernel parameter elevator= does not have any effect anymore.
[    0.000000] Please use sysfs to set IO scheduler for individual devices.
```

上面这段日志来自 6.x 启动时的 `elevator_setup()`，它直接用 `pr_warn()` 告诉内核参数已经不再生效；在 5.10 之后的内核里，启动参数 `elevator=` 只会打印这条警告并返回，不会再改变任何设备的默认调度器，所以排查调度器配置时应当先看 `scheduler` 文件与 udev 规则，而不是看 `/proc/cmdline`。

第二个反例是在 NVMe 上设 `bfq`。`bfq` 的公平性与低延迟机制是为「一次只能服务一个请求」的设备设计的，它在深队列设备上会把并发切碎、把空转窗口变成纯粹的浪费，同时付出可观的 CPU；有人因为「bfq 对桌面最流畅」的经验把它套到服务器 NVMe 上，得到的通常是吞吐下降与尾延迟抖动同时出现。

第三个反例是把换调度器当成解决 IO 瓶颈的通用手段。IO 慢有三种常见根因：设备带宽或 IOPS 到顶、请求形状与设备特性不匹配、上层排队策略有问题；调度器只对第二种有直接影响，对第一种无能为力，对第三种最多只能缓解。动手之前先把端到端延迟拆成「软件排队加设备服务」两段，是省时间的做法。

第四个反例是把调度器的期限参数当成延迟保证。`read_expire` 与 `write_expire` 管的是请求在调度器队列里的等待，派发之后的路程它们一概不管；把这两个值调小到很小的数字，除了让排序失效、吞吐下降之外，不会让设备变快，`write_expire` 到期的效果也只是请求被提前派发，而不是请求在 5 秒内被写进盘。

第五个反例是迷信 `rotational` 属性来自动选调度器。`/sys/block/<dev>/queue/rotational` 里 1 表示旋转介质、0 表示非旋转，它看起来正好可以用来做「机械盘用 mq-deadline、固态盘用 none」的自动判据，实际上虚拟盘、某些 RAID 控制器、部分 USB 桥接设备上报的值与物理事实不符，云主机的系统盘尤其容易报 0 却共享着宿主机上一块机械盘；把它当作提示而不是事实，是使用 udev 规则自动设置调度器时的必要谨慎。

还有一个反例是只测一种负载就下结论。同一个调度器在顺序读上测出的结论，与在随机写上可能完全相反，用一次 `dd` 或者一次默认参数的 fio 就定调，等于拿一把尺子去量温度；验证调度器必须用同一份负载、同一块设备、同一份缓存与写回状态，交替多轮以抵消温度与后台任务的影响，指标至少看吞吐、尾延迟与 CPU 占用三列。

把验证方法落成一份 fio 作业文件，就是下面这样。

```ini
[global]
ioengine=libaio
direct=1
rw=randrw
rwmixread=70
bs=4k
iodepth=16
numjobs=2
time_based=1
runtime=60
ramp_time=10
filename=/dev/sdb
group_reporting=1
```

上面这份作业文件把读写比例、块大小与队列深度固定住，`direct=1` 绕过页缓存，`ramp_time=10` 跳过启动阶段，`group_reporting=1` 把多个 job 汇总成一份结果；切换调度器时只改 `scheduler` 文件，不要同时改变 `iodepth`、`numjobs` 或文件名，否则比较的就不是调度器而是负载。

```bash
for s in none mq-deadline kyber bfq; do
    echo "$s" > /sys/block/sdb/queue/scheduler || continue
    fio /tmp/rr4k.fio --output-format=json > "/tmp/fio-$s.json"
done
```

上面这段循环把四个调度器依次写入同一块裸设备，每次把结果保存成独立的 JSON，方便比较 IOPS、p99 延迟与 CPU 占用；`|| continue` 是为了跳过当前内核或设备不支持的调度器，实际执行前还要确认 `/dev/sdb` 没有被挂载、没有其他 IO 干扰，并且 JSON 结果里要同时看读与写两个方向，随机混合负载的尾延迟往往比平均吞吐更能体现调度器差异。

最后还要理解调度器与 cgroup 的分工。调度器工作在请求派发点，看到的是本设备队列里的请求；cgroup v2 的 `io.max` 做绝对限速，`io.latency` 对超过延迟目标的后端做保护，`io.weight` 做权重分配，这些机制在请求进入调度器之前就已经把流量塑过形，二者可以叠加，但不能互相替代。

`io.max` 适合给某个 cgroup 设绝对带宽上限，`io.weight` 适合按比例分配，`io.latency` 适合给某个 cgroup 设目标延迟，这些控制器与调度器叠加时，调度器看到的请求已经被限速或分组，最终行为取决于两者的组合而不是单个参数。

调度器的版本结论具有强时效性，内核 5.0 删除了 legacy 调度器，5.10 之后 `elevator=` 参数失效，6.x 的默认策略与参数集合又继续变化，任何结论都应当以目标机器上的 `uname -r`、`scheduler` 文件与 `block/` 源码为准。

如果调度器的判据与观测已经清楚了，下一步就是看设备本身正在发生什么变化。NVMe 的多队列与轮询、io_uring 的提交与完成模型、以及 SPDK 这类用户态存储如何绕过内核块层，会在 [[Linux/文件系统与存储/08 现代存储技术——NVMe、io_uring 与用户态存储|现代存储技术]] 里展开；而用 fio 做存储性能实验、拆解设备延迟与队列饱和度的完整方法，在 [[Linux/性能工程/07 存储 IO 性能与 fio 方法论——从队列到设备延迟|存储 IO 性能与 fio 方法论]] 里继续。

回头看调度器这一层的处境，它并没有消失，只是位置变了。过去它是块层的核心，负责把设备的物理缺陷翻译成软件收益；现在设备自己越来越会排队，公平性诉求又被 cgroup 接走，调度器从「必经之路」退成了「特种工具」，只处理那些设备自己解决不了、cgroup 也管不到的问题。

**设备能自己排好序、也没有人跟你抢时，不设调度器往往就是最合理的设置。** 这句话并不是说调度器过时了，而是说选型的心智模型应当从「选一个更好的排序算法」切换到「判断这一层是否还有值得付费的问题」，只有在机械寻道、单队列设备、多租户公平或明确延迟目标仍然成立时，调度器才值得留在配置里。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux IO 调度器从 elevator 单队列到 blk-mq 多队列的演进。我们先拆开了合并、排序与排队这三个常被混为一谈的动作，算清了机械盘寻道与闪存并行之间的物理账，理解了调度器的收益曲线会随硬件代际下移，而 CPU 与复杂度成本却大体固定。

随后我们回到 elevator 时代，看清了 `noop` 只做合并不做防饥饿、`deadline` 用读写红黑树与过期链在排序和期限之间取平衡、`cfq` 用进程队列、时间片与空转等待换取公平与交互延迟，也看到了 CFQ 在固态盘上因为空转浪费与并发切碎而两头受损。接着我们解释了 CFQ 没有进入 blk-mq 的三条结构性冲突，以及它随 legacy 单队列块层在 4.21/5.0 周期一起被删除的时间线，纠正了「5.0 用 mq-deadline 取代 CFQ」的常见说法。

最后我们逐个拆解了今天仍然存在的四个调度器：`none` 是根本没有调度器这一层，`mq-deadline` 是 legacy deadline 的 blk-mq 移植并带有优先级与异步深度控制，`kyber` 用延迟反馈与令牌控制并发，`bfq` 用扇区预算与权重做进程级公平。我们还给出了设备与负载的判据表、决策树与反例清单，说明了 `elevator=` 已经失效、`read_expire` 只管调度队列等待、`rotational` 不可尽信，以及如何用同一份 fio 负载验证切换是否真的有效。

**调度器的价值不在名字，而在于它是否还在替你解决设备解决不了的问题。** 在机械盘与单队列设备上，排序和期限仍然是实打实的收益；在深队列 NVMe 上，多数时候最正确的动作是保持 `none`，把公平与延迟交给 cgroup，把排序交给设备固件，把注意力放回应用并发、块大小与请求形状这些真正决定吞吐的变量上。下一篇文章我们会继续沿着块层往下，进入 [[Linux/文件系统与存储/08 现代存储技术——NVMe、io_uring 与用户态存储|现代存储技术]]，看看 NVMe 的多队列、轮询与用户态存储如何把这条路径改写得更短。

## 参考资料

1. Linux Kernel Documentation, *Block layer: deadline-iosched*: https://docs.kernel.org/block/deadline-iosched.html
2. Linux Kernel Documentation, *Block layer: kyber-iosched*: https://docs.kernel.org/block/kyber-iosched.html
3. Linux Kernel Documentation, *Block layer: bfq-iosched*: https://docs.kernel.org/block/bfq-iosched.html
4. Linux Kernel 源码, `block/elevator.c`、`block/mq-deadline.c`、`block/kyber-iosched.c`、`block/bfq-iosched.c`、`block/blk-mq-sched.c`: https://github.com/torvalds/linux
5. Jonathan Corbet, *The multiqueue block layer*, LWN.net, 2013: https://lwn.net/Articles/552904/
6. Matias Bjørling 等, *Linux Block IO: Introducing Multi-queue SSD Access on Multi-core Systems*, SYSTOR 2013.
7. Fabio Checconi, Luigi Rizzo, Paolo Valente, *BFQ: Budget Fair Queuing*, 技术报告, 2008.
8. fio 文档, *Flexible I/O Tester*: https://fio.readthedocs.io/
