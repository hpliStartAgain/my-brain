---
title: "06 块设备栈——从 bio 到 blk-mq 的 IO 路径"
date: 2026-12-21
tags: [Linux, 文件系统, 性能优化, 内核]
keywords: [bio, request, blk-mq, blk-sq, elevator, blk_mq_ctx, blk_mq_hw_ctx, tag, sbitmap, plug, request_queue, queue_depth, nr_requests, iopoll, "%util", io_ticks, diskstats, blktrace, NVMe]
aliases: [Linux 块设备栈, bio 与 request, blk-mq 多队列, 通用块层 IO 路径, 块层队列与 tag]
---

# 06 块设备栈——从 bio 到 blk-mq 的 IO 路径

**摘要：**

在上一篇文章里，我沿着 Page Cache 的脏页回写走完了读写路径的内存一侧，然而脏页真正离开内存、或者应用用 `O_DIRECT` 绕过缓存时，文件系统最终都要把一段文件偏移交给通用块层，再由块层把它变成设备能够执行的命令。本文沿着一次 `submit_bio()` 往下追踪，先拆开 `bio` 如何用设备、扇区区间、页向量与操作标志描述一次搬运，再看 `request` 如何接管这些 `bio`、在 plug 与调度器里完成合并和排队，以及 tag 如何决定一块设备同时能挂多少请求；随后进入 blk-mq 的两级队列结构，解释多队列如何把单队列时代的全局锁拆成 per-CPU 软件队列与多个硬件队列，代价又落在哪里；接着说明调度器在派发点上的位置、驱动推送模型和轮询完成路径 `iopoll`，最后落到 `/proc/diskstats`、`iostat`、`blktrace` 与 `bpftrace` 的读法，并把 `%util` 在 NVMe 上失效的机理拆清楚。读完之后，你应当能判断一次 IO 的形态在哪一层定型、延迟停在提交路径还是设备内部，以及哪些队列参数值得调、哪些只是看上去像队列深度。

## 从文件系统到 bio：一次搬运的交接单

在上一篇文章中，我为你详细讲解了 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]]，知道了写操作先落在内存页上、由回写线程批量推向磁盘，也知道了未命中读与 `O_DIRECT` 会直接向设备要数据。到了文件系统这一层，无论是 ext4 通过 extent 树找到物理块，还是 XFS 通过 B+ 树与延迟分配组织区间，最后都要调用 `submit_bio()` 把结果交给块层。

为什么文件系统不直接调用驱动把数据送进设备呢？因为内核里同时存在十几种块设备接口与几十种文件系统，每种驱动的提交命令、完成通知、队列深度与错误语义都不同，如果文件系统自己处理这些差异，每加一款设备都要修改每一种文件系统，根本无法维护。通用块层因此承担了一份统一的契约：文件系统只描述「把哪些页搬到哪个设备的哪段扇区」，块层负责合并、排队、分配 tag、调用驱动与回收完成事件，两边通过一个叫 `bio` 的结构交接。

这张交接单上真正重要的信息只有四组：目标块设备、设备上的扇区区间、参与传输的内存页，以及操作类型与语义标志，至于这些页属于哪个文件、偏移是多少、inode 是谁，块层一概不需要知道。

**文件系统负责位置与语义，块层负责搬运与排队。**

`bio` 的定义在 6.x 内核里位于 `include/linux/blk_types.h`，字段可以按这三组加一组完成回调来理解。

```c
struct bio {
    struct block_device *bi_bdev;   /* 目标块设备，分区级而非文件 */
    blk_opf_t            bi_opf;    /* 操作类型 REQ_OP_* 与标志位 */
    struct bvec_iter     bi_iter;   /* 起始扇区、剩余字节数，随拆分推进 */
    struct bio_vec      *bi_io_vec; /* 页向量数组，描述分散的内存页 */
    unsigned short       bi_vcnt;   /* 当前有效页向量个数 */
    unsigned short       bi_max_vecs;
    bio_end_io_t        *bi_end_io; /* 完成回调，页解锁与唤醒在这里发生 */
    void                *bi_private;
    blk_status_t         bi_status; /* 完成时由回调读取的成功或错误码 */
    atomic_t             __bi_remaining; /* 拆分后父 bio 的完成计数 */
};

struct bio_vec {
    struct page         *bv_page;
    unsigned int         bv_len;
    unsigned int         bv_offset;
};
```

上面这段结构体保留了阅读源码时最常打交道的字段：`bi_bdev` 决定了请求去往哪块盘，`bi_iter` 把「目标区间」与「已经搬运到哪里」分开，`bi_io_vec` 把内存侧可能物理不连续的页描述成一张清单，`bi_end_io` 则是这次搬运完成后块层回叫文件系统的入口。你还会注意到 `bi_max_vecs` 与 `__bi_remaining` 这两个名字，它们分别服务于 bio 的容量上限与拆分后的父子关系，下面很快就会遇到。

`bio_vec` 存在的理由是内存与设备对「连续」的定义并不一致：一个 64 KB 的写请求在页缓存里可能是十六个物理上东一块西一块的页，而在设备看来它只是从某个 LBA 开始的连续一百二十八个扇区。

如果没有页向量，内核要么按页拆成十六次独立的 4 KB 请求，让设备侧无谓多出十六份协议开销，要么先把十六页拷进一块连续的 64 KB 缓冲区，多付一次全量拷贝与一次分配；有了 `bio_vec`，块层可以把这些不连续的页描述成一个 `bio`，交给设备的散聚 DMA 按描述符逐段搬运，中间不再需要拼出连续内存。

这条路径成立的前提是设备支持散聚，现代 NVMe 与 SATA 控制器都支持，但一次 DMA 能接受的描述符数量有上限，这个上限就是 `/sys/block/<dev>/queue/max_segments` 的来历，超过它的 `bio` 会在提交路径上被拆开。与此对应，单个 `bio` 能携带的页向量数由 `include/linux/bio.h` 里的 `BIO_MAX_VECS` 限定为 256，按 4 KB 页计算大约是 1 MB，更大的 IO 只能拆成多个 `bio` 再交给块层合并。

这里有一条必须钉死的约束：`bio` 允许内存页不连续，却不允许磁盘扇区不连续。一个 `bio` 只能描述一段首尾相接的扇区区间，文件的逻辑区间一旦跨过 extent 边界，或者页内的块落在两个不相邻的物理块上，文件系统就只能把它拆成多个 `bio`，所以你在应用侧写下的「一次 8 KB 写入」，在碎片化的文件上完全可能变成三四个 `bio`。

拆分的闸门不止文件系统这一道。块层在 `blk_mq_submit_bio()` 的开头会调用 `block/blk-merge.c` 中的 `__bio_split_to_limits()`，检查扇区数是否超过 `max_sectors_kb`、段数是否超过 `max_segments`、起点是否满足设备对齐要求，任何一项越界都会调用 `bio_split()` 切分，所以「应用只发了一次写」与「磁盘收到几个请求」之间，本来就隔着文件系统的映射结构和设备限制两道裁剪。

`bi_opf` 则与 `bi_iter` 一起承载这次搬运的语义，低位的 `REQ_OP_READ`、`REQ_OP_WRITE`、`REQ_OP_FLUSH`、`REQ_OP_DISCARD` 定义做什么，高位的标志定义怎么做。其中 `REQ_PREFLUSH` 要求块层先生成一个独立的 flush 请求把设备易失缓存刷掉，再执行本次写；`REQ_FUA` 要求设备把本次写直接写到介质之后才回报完成；`REQ_META` 标记元数据 IO，`REQ_SYNC` 表示同步请求，`REQ_RAHEAD` 表示预读，`REQ_NOWAIT` 要求拿不到资源时立刻返回而不是等待。

这些标志看似只是多了一位或者两位，实际会改变请求拓扑与延迟形态：带 `REQ_PREFLUSH` 的写会被拆成一个 flush 请求加一个写请求，两者之间不能合并，带 `REQ_FUA` 的写要在设备侧等待介质确认，所以一次 `fsync()` 在 NVMe 上偶尔出现几百微秒到几毫秒的抖动，往往不是文件系统慢了，而是 PREFLUSH 与 FUA 这两条路径碰上了某些设备固件实现上的差异。

`bio` 并不是一个同步的结构体，而是一笔异步事务：文件系统通常先用 `bio_alloc()` 从 mempool 分配一个 `bio`，再用 `bio_add_page()` 把页缓存里的页逐段挂到 `bio_vec` 上，设置好 `bi_end_io` 与 `bi_private` 后调用 `submit_bio()` 交出去，真正完成时由完成回调在中断或软中断上下文里执行。

```c
struct bio *bio = bio_alloc(bdev, nr_pages, op | flags, GFP_NOIO);
bio_add_page(bio, page, len, offset);
bio->bi_end_io = read_end_io;
bio->bi_private = ctx;
submit_bio(bio);
```

上面这段代码是文件系统与 iomap 层提交读 IO 时最常见的写法，`bio_alloc()` 从 mempool 分配结构体与页向量数组，`bio_add_page()` 把不连续的页依次挂进去，`submit_bio()` 之后调用者就可以返回，页会在 `bi_end_io` 被调用的那一刻解锁并唤醒等待的进程。回写路径也遵循同样的模式，只是页来自脏页回写，完成回调要处理的是页的写回标记、错误状态与 `fsync()` 等待者。

`bio` 在进入块层前还可能被复制或拆分，拆分后的每个子 `bio` 共享同一组页向量，但各自拥有独立的 `bi_iter` 与扇区起点，父 `bio` 通过 `__bi_remaining` 计数等待所有子 `bio` 完成才触发最终的 `bi_end_io`；这块机制在 6.x 里还与 folio 化改造交织，文件系统传给块层的单位从单个 page 逐步变成了 folio 与 iomap，具体接口随内核版本演进，但「异步提交、完成回调收尾」的语义没有变。

文件系统把文件偏移翻译成物理块号的过程，在 ext4 里依赖 extent 状态树，在 XFS 里依赖 B+ 树与延迟分配，具体实现我在 [[Linux/文件系统与存储/04 ext4 深度解析——日志、Extent 树与 Flex BG|ext4 深度解析]] 与后续的 XFS 篇里已经展开过；这里只需要记住，交付给 `bio` 的扇区区间是否连续，首先取决于文件系统的映射结构，块层只能在给定的区间上做合并，无法把两个不相邻的物理块凭空变成连续写到设备上。

设备侧的约束也不只有扇区数量。`/sys/block/<dev>/queue/logical_block_size` 表示设备报告的逻辑块大小，`physical_block_size` 表示介质实际的物理块大小，传统 512e 盘逻辑块是 512 字节、物理块是 4 KB，4Kn 盘两者都是 4 KB；如果文件系统按 512 字节发出一个没有按 4 KB 对齐的小写，设备内部或驱动往往要做读改写，性能和寿命都会受影响。

此外，`dma_alignment`、`virt_boundary_mask` 与 `max_segments` 这些队列限制会被 `__bio_split_to_limits()` 逐项检查，任何一项不满足都会触发拆分，所以你在应用侧看到的「一次大块写」到了块层可能已经变成若干个大小不一、起始扇区对齐方式不同的 `bio`。理解这一点，后面读到 `iostat` 的 `rare-sz`、`wareq-sz` 与合并计数时，才知道该把账算在文件系统、块层还是设备头上。

把文件系统、`bio`、块层与设备之间的位置关系画出来，就是下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["应用 write / read / fsync"] --> VFS["VFS 与具体文件系统"]
    VFS -->|"映射到物理块<br/>组装 bio"| BIO["bio<br/>设备 + 扇区 + 页向量 + 标志"]
    BIO -->|"submit_bio()"| BLK["通用块层<br/>拆分、合并、排队"]
    BLK --> REQ["request<br/>调度与派发单元"]
    REQ --> DRV["块设备驱动<br/>nvme / scsi / virtio"]
    DRV --> DEV["设备队列与介质"]

    classDef fs fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef blk fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef dev fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class APP,VFS,BIO fs
    class BLK,REQ blk
    class DRV,DEV dev
```

如上图所示，文件系统交出去的是「一批页与一段扇区」，`bio` 是这次交接的最小单元，而 `request` 才是块层内部用于调度、分配 tag 与统计的单元。图 1 标出的这条纵向路径，也解释了后面所有观测指标的分母为什么常常对不上。

接下来，我们就进入 `submit_bio()` 之后的那段路，看看一个 `bio` 怎样被装进 `request`，又在哪里与相邻的请求合并。

## 从 bio 到 request：合并、plug 与 tag

`bio` 到达块层之后，下一步是变成 `request`。两者的关系可以借用货运单与车次来理解：`bio` 是货运单，只说明要运什么、运到哪里；`request` 是车次，它有发车时间、有路线安排、有在设备队列里的座位编号，还能把多张顺路的货运单并进来一起出发。

`request` 的定义在 `include/linux/blk-mq.h`，字段比 `bio` 更贴近调度与执行。

```c
struct request {
    struct request_queue    *q;
    struct blk_mq_ctx       *mq_ctx;   /* 来自哪个软件队列 */
    struct blk_mq_hw_ctx    *mq_hctx;  /* 将要进入哪个硬件队列 */
    blk_opf_t                cmd_flags;
    req_flags_t              rq_flags;
    int                      tag;      /* 驱动 tag 或调度器 tag 的编号 */
    int                      internal_tag;
    sector_t                 __sector; /* 整段扇区区间起点 */
    unsigned int             __data_len;
    struct bio              *bio;      /* bio 链表的头与尾 */
    struct bio              *biotail;
    u64                      start_time_ns;
    u64                      io_start_time_ns;
};
```

上面这些字段里，`tag`、`__sector` 与 `bio`/`biotail` 是块层的三件核心资产：tag 决定这块设备同时能挂多少条在途请求，`__sector` 与 `__data_len` 决定请求在设备上的位置和厚度，`bio` 链表则说明这个请求由哪些货运单拼成。`start_time_ns` 与 `io_start_time_ns` 记录了请求从分配到下发的两个时刻，块层统计与追踪工具正是靠它们把排队时间和设备服务时间分开。

把一次提交的主干写成经过删减的源码流程，就能看清这些结构在什么时机出现。

```c
/* block/blk-mq.c，6.x 主干，省略锁、错误与部分分支 */
void blk_mq_submit_bio(struct bio *bio)
{
    struct request_queue *q = bdev_get_queue(bio->bi_bdev);

    bio = blk_queue_bounce(bio, q);
    if (bio_may_exceed_limits(bio, &q->limits))
        bio = __bio_split_to_limits(bio, &q->limits, &nr_segs);

    rq = blk_mq_get_cached_request(q, plug, &bio, nr_segs);
    if (!rq)
        rq = blk_mq_get_new_requests(q, plug, bio, nr_segs);
    if (!rq)
        return;

    blk_mq_bio_to_request(rq, bio, nr_segs);
    if (op_is_flush(bio->bi_opf) && blk_insert_flush(rq))
        return;
    if (plug) {
        blk_add_rq_to_plug(plug, rq);
        return;
    }
    /* 之后分流：有调度器或硬件队列忙则排队，否则尝试直接下发 */
}
```

这段主干里有三个关键动作：先是按设备限制拆分 `bio`，再尝试复用 plug 里缓存的空闲请求，最后把 `bio` 挂进 `request` 并决定它是进入 plug、调度队列还是直接交给驱动。`blk_mq_get_new_requests()` 内部会先调用 `blk_mq_attempt_bio_merge()` 尝试合并，再通过 `__blk_mq_alloc_requests()` 走 tag 分配，所以一个 `bio` 在真正占用新请求之前，会先被检查能否并进已有请求。

合并是块层最便宜的优化，因为一旦成功，你省掉的是一整条请求的生命周期：不用分配新的 `request`，不用再拿一个 tag，不用把请求插入队列，也不用让驱动多发一条设备命令。块层在 `blk_mq_submit_bio()` 路径上先尝试两条合并路径，`blk_mq_attempt_bio_merge()` 先看 `blk_attempt_plug_merge()` 能否并进 plug 里尚未下发的请求，再看 `blk_mq_sched_bio_merge()` 能否并进调度器或软件队列中的请求；没有调度器时，`blk_mq_sched_bio_merge()` 会退化为在 per-CPU 软件队列的 `rq_lists` 里做一次有限度的扫描，源码注释里甚至把它称为一个 hand-wavy stop count，避免为了找邻居无限遍历。

**合并的本质，是让多个 bio 共享一条 request 的生命周期。**

合并的成功条件比失败条件苛刻得多：设备要相同，操作类型要相同，新 `bio` 的起始扇区必须正好接在已有请求的尾部或者新请求必须正好接在已有请求的头部，标志位要兼容，合并后的长度还得落在 `max_sectors_kb` 以内；只要有一项不满足，两个请求就只能各自排队。

`REQ_PREFLUSH`、`REQ_FUA`、`REQ_NOMERGE` 这些标志会让请求天然失去合并资格，写日志、条带对齐与加密数据单元也因此经常出现「每个请求都很小」的现象；与此同时，`/sys/block/<dev>/queue/nomerges` 可以从设备级关闭合并，值 1 只允许简单合并，值 2 完全禁止，排查合并率异常时先确认这个开关比怀疑文件系统碎片省事得多。

合并还有一层容易被忽略的语义限制：`blk_insert_flush()` 的源码里用 `WARN_ON_ONCE(rq->bio != rq->biotail)` 断言一条带 PREFLUSH 或 FUA 的请求只能有一个 `bio`，这说明带屏障语义的请求不仅不能与普通请求合并，连自身的 `bio` 也必须保持独立，日志提交与 `fsync()` 路径的请求形状因此天然更碎，`f/s` 与 `f_await` 才会在 `iostat` 里单独列出。

调度器的 `bio_merge` 回调也参与合并判断，但它能做的只是检查新 `bio` 能否接进调度器已有的某条请求，真正决定「有没有邻居可接」的是请求是否还在队列里、以及扫描范围有多大；这就是为什么合并率低往往不是块层算法写错了，而是负载本身随机、请求被过早下发、或者 `nomerges` 把合并关掉了。

真正决定合并机会多少的，是提交路径上的时间窗口，而 plug 正是内核给这个窗口加上的缓冲。`struct blk_plug` 挂在 `current->plug` 上，回写线程或文件系统批量操作在开始前调用 `blk_start_plug()`，此后 `submit_bio()` 产生的 `request` 不再立刻下发，而是挂在 `plug->mq_list` 上，直到攒够数量、攒够厚度，或者当前任务即将睡眠时才统一放行。

```c
struct blk_plug plug;

blk_start_plug(&plug);          /* 之后的请求先攒在本任务的 plug 里 */
for (每个待回写的页组) {
    submit_bio(bio);            /* 相邻扇区的请求可以在此时相遇 */
}
blk_finish_plug(&plug);         /* 统一合并、分配 tag、批量下发 */
```

上面这段示意代码展示的是回写路径上典型的攒批方式，plug 本身只保存请求指针，并不复制数据，所以它的收益来自把相邻扇区的 `bio` 凑到一起，而不是来自什么额外的缓存。`block/blk.h` 里给两个阈值起了名字，`BLK_MAX_REQUEST_COUNT` 是 32，`BLK_PLUG_FLUSH_SIZE` 是 128 KB，多队列场景下请求数上限会放宽到两倍；任务在 plug 尚未放水时如果进入睡眠，调度点上的 `blk_flush_plug()` 会替它把请求交出去，否则挂着的请求会一直占着 tag，严重时拖死同步路径。

plug 里除了请求链表，还有一个 `cached_rq` 缓存与 `nr_ios` 计数，后者用于告诉分配器「接下来可能还要连续提交多少条请求」，`__blk_mq_alloc_requests()` 会据此一次性批量分配 `request` 结构，`blk_mq_get_cached_request()` 则在复用缓存请求前检查目标 `hctx` 的类型与 flush 标志是否匹配。这个批量分配优化对回写这种一次提交几十条请求的路径很有效，但缓存本身也占内存，所以在内存紧张时内核会谨慎控制它的规模。

plug 的边界也很清楚：它攒的是请求而不是数据，不会把两个不同设备的请求混在一个列表里，也不会跨越 flush 屏障合并，而且同步单发 IO 往往还没攒起来就调用了 `blk_finish_plug()`，所以它的收益在顺序回写、大文件批量提交这类场景里最大，在随机同步读面前并不显著。

请求要在硬件队列里真正占位，还需要一张票，这张票就是 tag。现代存储协议都允许设备同时接收多个未完成命令，NVMe 用提交队列与完成队列对，SCSI 用 NCQ，virtio-blk 用 virtqueue，内核侧给每个在途请求分配一个整数编号，编号的集合由 `struct blk_mq_tags` 管理，底层是 `block/blk-mq-tag.c` 里的 `sbitmap` 位图，位图按 CPU 分片以减少原子操作冲突。

tag 的容量分两层：驱动 tag 存放在 `hctx->tags`，数量来自 `tag_set->queue_depth`，对应设备能同时挂多少条命令；调度器 tag 存放在 `hctx->sched_tags`，数量由 `nr_requests` 控制，只在启用 IO 调度器时存在，默认是 128。请求先拿调度器 tag 进入调度队列，被调度器选中后再拿驱动 tag 下发；当 `scheduler` 为 `none` 时没有调度器 tag，请求直接拿驱动 tag，`elevator_disable()` 还会把 `nr_requests` 改回 `tag_set->queue_depth`，这解释了为什么在 `none` 下调 `nr_requests` 经常没有任何反应。

**`nr_requests` 只在启用调度器时才是请求数量上限。**

另外还有一小部分 tag 被预留出来，对应 `tag_set->reserved_tags` 与 `blk_mq_get_tag()` 的 `BLK_MQ_REQ_RESERVED` 请求，它们专供内存回收等不能无限等待的路径使用，普通请求不能随便动用。当 tag 用尽时，提交路径要么等待、要么返回 `BLK_STS_RESOURCE` 让上层重试，所以「队列深度」并不是一个抽象概念，而是可以落到 `/sys/block/<dev>/mq/<n>/nr_tags` 里读出来的整数。

tag 位图本身也在随着规模演化：早期的位图是一把锁保护的数组，高并发下所有 CPU 抢同一个位图字，后来换成 `sbitmap` 并按 CPU 做批量缓存，减少跨核原子操作；`sbitmap_queue` 还负责在 tag 耗尽时管理等待队列，避免每个等待者都去轮询同一个位图。你在低延迟场景里看到 tag 不足导致的 `BLK_STS_RESOURCE` 与重试，根因往往就在这里，而不是设备本身没有并行能力。

预留 tag 的存在也说明了块层的一条设计原则：某些路径不能被普通流量饿死。内存回收、部分同步提交与错误恢复路径可能需要立刻发出一笔 IO 才能腾出空间或推进状态，如果它们和普通请求抢同一个 tag 池，系统可能在内存与队列同时紧张时卡死，具体的内存回收过程可以回看 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]]。

请求统计也在这一层记账：块层在请求开始与完成时更新 `part_stat` 里的读写请求数、扇区数、合并数与耗时，flush 请求单独记在 `STAT_FLUSH` 对应的列里，`iostat` 的 `r/s`、`w/s`、`f/s` 与 `await` 都来自这些请求级计数，而不是 `bio` 或系统调用的次数。你如果拿应用侧的 `read()` 次数去和 `iostat` 的 `r/s` 对账，就必须先经过文件系统拆分、块层合并与预读这几道换算，否则永远对不上。

把 `bio` 进入块层后的合并、攒批与 tag 分配放在同一张图里，路径就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    BIO["bio 提交"] --> SPLIT{"超设备限制?"}
    SPLIT -->|"是"| SPL["__bio_split_to_limits<br/>拆成多个 bio"]
    SPLIT -->|"否"| MERGE{"能合并?"}
    SPL -> MERGE
    MERGE -->|"并入 plug 请求"| PLUG["plug 列表<br/>blk_plug"]
    MERGE -->|"并入调度队列请求"| SCHEDQ["调度器队列<br/>sched_tags"]
    MERGE -->|"无法合并"| ALLOC["分配 request<br/>取 tag"]
    ALLOC --> PLUG
    ALLOC --> SCHEDQ
    PLUG -->|"blk_finish_plug<br/>或阈值触发"| DISPATCH["派发到硬件队列"]
    SCHEDQ --> DISPATCH

    classDef core fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef path fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class BIO,SPLIT,MERGE,SPL,PLUG,SCHEDQ,ALLOC,DISPATCH path
```

如上图所示，合并发生在请求真正离开软件侧之前，plug 与调度器队列都是它的候选池，而 `bio` 一旦变成已下发的 `request`，后续就只剩设备执行与完成回报，不再有重新合并的机会。图 2 也说明了一个容易被忽略的事实：请求统计的分母是 `request`，不是系统调用，也不是 `bio`，所以应用发一百次 4 KB 读、块层把它们合成三个 128 KB 请求时，`iostat` 的 `r/s` 只会涨三个。

讲到这里，请求还只是停在软件侧，真正决定它能并行跑多少、由哪个 CPU 交给设备的，是下面要拆的 blk-mq 两级队列。

## blk-mq 的两级队列：把一把锁拆成多个出口

要理解 blk-mq 改变了什么，先要回到它替换掉的单队列块层。旧框架下每个块设备只有一条 `request_queue`，所有 CPU 提交请求都要先拿同一把 `queue_lock`，调度器在同一把锁下排序，驱动再通过 `request_fn` 回调从队列里取走请求，这种由驱动主动来取的模型被称为拉模型。

这套结构在机械盘时代够用，因为一块 7200 转的磁盘每秒只能完成百来次随机 IO，锁的临界区相对于 IO 本身微不足道；但当 NVMe 把单盘并发推到几十条命令、把 4 KB 随机读推到几十万 IOPS 时，多个核心在同一个队列头与同一把锁上排队，锁所在缓存行在核心之间反复弹跳，提交路径自身就成了瓶颈，单条队列的串行化也无法靠 CPU 数量摊薄。

blk-mq 在 2013 年的 3.13 内核中进入主线，思路是把「一条队列」拆成两层：上层是每个 CPU 一份的软件暂存队列，由 `struct blk_mq_ctx` 描述，负责承接提交、在本地尝试合并并把请求挂在 `rq_lists` 上；下层是若干条硬件派发队列，由 `struct blk_mq_hw_ctx` 描述，每条对应设备侧一条真实的提交通道，例如 NVMe 的一个提交队列与完成队列对。

两层之间是多对一的映射，`blk_mq_map_queue()` 根据 CPU 与请求类型找到目标 `hctx`，默认按 CPU 编号映射，设备驱动也可以通过 `blk_mq_tag_set` 里的 `map` 数组与 `map_queues` 回调自定义。每个硬件队列还按类型区分，`HCTX_TYPE_DEFAULT` 跑普通读写，`HCTX_TYPE_READ` 可以单独承接读，`HCTX_TYPE_POLL` 则留给轮询完成的请求，这种分类让读与写在设备队列里不必挤在同一个通道上。

队列的配置集中在一个叫 `struct blk_mq_tag_set` 的结构里，驱动注册它时就把硬件队列数、每队列 tag 数、队列映射与操作回调一并交给块层。

```c
struct blk_mq_tag_set {
    const struct blk_mq_ops *ops;          /* queue_rq、queue_rqs、map_queues 等 */
    struct blk_mq_queue_map  map[HCTX_MAX_TYPES]; /* CPU 到 hctx 的映射 */
    unsigned int             nr_maps;
    unsigned int             nr_hw_queues; /* 硬件队列数量 */
    unsigned int             queue_depth;  /* 每个硬件队列的 tag 数 */
    unsigned int             reserved_tags;
    unsigned int             cmd_size;     /* 每个 request 的驱动私有空间 */
    unsigned int             numa_node;
    unsigned int             flags;
};
```

上面这个结构体把 blk-mq 的并行度来源讲得很直观：`nr_hw_queues` 给出并行出口的个数，`queue_depth` 给出每个出口能同时挂多少条命令，`map` 决定某个 CPU 的提交落到哪个出口。NVMe 驱动在 `drivers/nvme/host/pci.c` 里调用 `nvme_pci_map_queues()` 根据控制器队列数量与在线 CPU 建立映射，模块参数 `io_queue_depth` 默认是 1024，`poll_queues` 与 `write_queues` 则分别划出轮询队列和写队列的数量。

驱动接口从拉模型变成了推模型：块层在派发时调用 `blk_mq_ops.queue_rq(hctx, rq)` 把请求推给驱动，驱动只负责把这一条命令写进设备提交队列并返回 `BLK_STS_OK`、`BLK_STS_RESOURCE` 或 `BLK_STS_DEV_RESOURCE`，返回资源不足时块层会把请求重新排队。较新的内核还增加了批量提交回调 `queue_rqs()`，允许块层把一批请求一次性交给驱动，省掉逐条调用的函数开销，这个接口在 6.x 的 plug 放水路径上会被优先使用。

锁的范围因此发生了变化：提交请求主要在本 CPU 的 `blk_mq_ctx` 与本地软件队列上完成，派发时每个 `hctx` 用自己的锁保护自己的 tag 池与派发队列，不再有一把跨全设备的 `queue_lock`。多核扩展的来源与其说是「队列变多了」，不如说是提交路径从「所有核心抢一个点」变成了「每个核心先在自己的队列排队、再由多个出口进入设备」，跨核同步只发生在少数必要的位置。

**blk-mq 把全局提交点拆成 per-CPU 入口与多条硬件出口。**

从单队列到多队列的迁移并不是一次性的开关，而是一串驱动与子系统的移植：3.13 先把框架合入主线，随后 SCSI、virtio-blk、NVMe、device-mapper 等逐步接入，4.x 后期 device-mapper 移除旧的 `request_fn` 路径，到 5.0 开发周期 legacy 单队列块层连同其上的调度器被整体删除。也正因为旧框架与调度器一起退场，今天在 blk-mq 设备上根本找不到 `cfq` 这个选项，后一篇讲调度器时会专门拆这段历史。

硬件队列数量不是越多越好，它受设备控制器能力与 CPU 拓扑双重约束。NVMe 控制器有一个最大队列数，驱动通过 `nvme_set_queue_count()` 与控制器协商可用的 IO 队列数，再按在线 CPU 建立映射，所以你在 `/sys/block/nvme0n1/mq/` 下看到的子目录数往往接近在线 CPU 数，却不会超过控制器返回的队列上限；虚拟机里的 virtio-blk 则受 virtqueue 数量限制，队列数通常远少于物理机。

每条硬件队列还可以有自己的类型与用途。块层用 `HCTX_TYPE_DEFAULT` 承接普通读写，用 `HCTX_TYPE_READ` 为读单独开一条映射，用 `HCTX_TYPE_POLL` 承接带 `REQ_POLLED` 标志的轮询请求，驱动在注册 `blk_mq_tag_set` 时通过 `nr_maps` 与 `map[]` 声明自己支持哪些类型。你如果只按「硬件队列数」来理解并行度，就会漏掉读队列与轮询队列这两类特殊出口，也解释不了为什么轮询请求有时候看起来绕开了普通队列的排队。

`blk_mq_ops` 里的另一个重要字段是 `queue_rqs`。当 plug 放水且整批请求属于同一个队列、同一个硬件上下文时，块层可以把整条链表交给 `queue_rqs`，驱动一次遍历、一次敲门铃，把本来逐条调用 `queue_rq` 的函数开销与 doorbell 次数压下来；NVMe 驱动在支持批量提交时优先走这条路径，而带调度器或跨设备的 plug 列表仍然会退回逐条派发。

合并损失在跨 CPU 场景下还有一层更隐蔽的来源：每个 CPU 的软件队列只在本地做合并，plug 又挂在任务自己身上，两个线程在不同 CPU 上各自写同一个文件的相邻区域时，它们的请求可能分别进入两条硬件队列，而硬件队列之间没有全局合并视图。单线程顺序写不受这个问题影响，因为所有请求来自同一个 CPU、同一个 plug，这也是「多线程写不一定比单线程快」在块层的一个结构性解释。

共享 tag 的配置会让「队列数乘深度」的估算进一步失效。若驱动设置了共享 tag 标志，块层会把多个硬件队列的 tag 池合并计数，这时 `mq/*/nr_tags` 看到的是共享池的规模，不同硬件队列并不是各自拥有一份独立的上限；有些驱动为了降低 tag 内存占用会使用这种模式，代价是队列之间的隔离变弱，某个 CPU 的突发流量可能把整块设备的 tag 都占掉。

内存与 CPU 的固定开销同样会随队列数量放大。每个 `blk_mq_ctx` 都要维护请求链表与统计，每个 `hctx` 都要维护调度器数据、tag 位图与派发工作项，设备越多、CPU 越多，这些对象就越多；在只跑低并发同步 IO 的数据库实例上，把大量队列与 tag 开满并不会带来吞吐收益，反而会让缓存占用与完成处理的中断负载上升。

叠层设备又是另一类边界。设备映射、软 RAID、多路径这些组合设备在上层还有自己的请求队列，真正的设备排队发生在它们下面的物理盘上，所以调度器与队列参数应当设在承载 IO 的物理盘上，在组合设备上盲目写 `scheduler` 往往只影响最上面那层几乎不存在的队列，或者被内核直接拒绝。

不过这一切都有代价，而且代价恰好落在现场最容易误判的地方。第一处代价是合并视野被切碎：两个 CPU 各自提交相邻扇区的 `bio` 时，它们分别在自己的软件队列或 plug 里合并，进了硬件队列不会再有全局合并的机会，所以多线程顺序写在 blk-mq 上反而可能比单线程更碎。

第二处代价是深度摊薄：设备的并行能力是有限的，硬件队列越多，每条队列分到的深度越少，当并发 IO 数少于队列数时，请求被摊到多条浅队列上，每条队列都填不满，调度器也失去了排序素材；有些驱动因此提供队列数量参数，低并发场景下减少队列数、让多个 CPU 映射到同一条硬件队列，反而能换回合并率与吞吐。

第三处代价是公平性：单队列时代全局排序天然知道谁先谁后，多队列没有全局视图，进程 A 的请求可能在队列 0 排队，进程 B 的请求在队列 1 排队，谁快谁慢取决于映射与设备内部调度，所以现代内核把限速与权重交给 `blk-throttle`、`iocost` 与 `blk-cgroup` 这些独立机制，而不是让某个调度器一台设备一台设备地手工公平。

第四处代价是固定开销：每个 CPU 的 `ctx`、每个 `hctx` 的 tag 位图、plug 列表与批量分配缓存都要占内存与 CPU，4 KB 随机 IO 这种小请求高频场景里，这些记账成本相对于实际搬运的数据并不算小，这也是 SPDK 之类的用户态存储驱动能够通过绕过内核块层获得收益的原因之一。

**队列越多不等于吞吐越高，超过设备并行度只会摊薄深度。**

`nr_requests`、`nr_hw_queues` 与 `queue_depth` 这三个经常被混着说的「队列深度」，其实是三件不同的事。

| 参数 | 作用对象 | 默认与来源 | 调大的收益 | 调大的代价 |
| :--- | :--- | :--- | :--- | :--- |
| `nr_requests` | 每个硬件队列的调度器 tag 数 | 默认 128；`none` 下等于 `queue_depth` | 调度器能攒更多请求，排序素材变多 | 排队更久，内存与排序开销上升 |
| `nr_hw_queues` | 硬件队列数量 | 由驱动与设备能力决定 | 提升提交并行度，减少跨核争用 | 每队列深度被摊薄，合并机会减少 |
| `queue_depth` | 每个硬件队列的驱动 tag 数 | NVMe `io_queue_depth` 默认 1024 | 提升设备侧并发，压满内部通道 | 超过设备并行度后只增延迟与开销 |

这张表最想纠正的是一个算术误解：把 `nr_hw_queues` 乘以 `queue_depth` 得到的只是缓冲区容量上限，不是设备能吞吐的并发数，也不是应用能实际发出来的并发数；真正常见的瓶颈反而是应用侧 `iodepth` 太低，或者某个硬件队列的 tag 已经抢满而其他队列还空着。

把软件队列与硬件队列的映射关系画出来，就能看到请求从 CPU 到设备提交队列的完整座位。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    C0["CPU 0"] --> X0["blk_mq_ctx 0<br/>本 CPU 软件队列"]
    C1["CPU 1"] --> X1["blk_mq_ctx 1<br/>本 CPU 软件队列"]
    C2["CPU 2"] --> X2["blk_mq_ctx 2<br/>本 CPU 软件队列"]
    C3["CPU 3"] --> X3["blk_mq_ctx 3<br/>本 CPU 软件队列"]

    X0 -->|"map_queues"| H0["hctx 0<br/>tags = queue_depth"]
    X1 --> H0
    X2 --> H1["hctx 1<br/>tags = queue_depth"]
    X3 --> H1

    H0 --> Q0["NVMe SQ/CQ 0"]
    H1 --> Q1["NVMe SQ/CQ 1"]
    Q0 --> DEV["nvme0n1 设备内部"]
    Q1 --> DEV

    classDef cpu fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef ctx fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef hw fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class C0,C1,C2,C3 cpu
    class X0,X1,X2,X3,H0,H1 ctx
    class Q0,Q1,DEV hw
```

如上图所示，每个 CPU 先在本地软件队列里承接提交，再按映射进入某条硬件队列，硬件队列里的 tag 才是真正限制在途请求的票据；图 3 里两个 CPU 共用一条 `hctx` 的映射，与「每个 CPU 独享一条队列」是两种不同的并发形态，实际读取时要以 `/sys/block/<dev>/mq/` 下的目录和 `cpu_list` 为准。

这些运行时结构在 sysfs 里都能直接读出来。

```bash
$ ls /sys/block/nvme0n1/mq/
0  1  2  3  4  5  6  7

$ cat /sys/block/nvme0n1/mq/0/nr_tags /sys/block/nvme0n1/mq/0/cpu_list
1024
0-1

$ cat /sys/block/nvme0n1/queue/nr_requests /sys/block/nvme0n1/queue/scheduler
128
[none] mq-deadline kyber bfq
```

上面这段输出展示了三件事：`mq/` 下的每个子目录对应一条硬件队列，`nr_tags` 是该队列的驱动 tag 数，`cpu_list` 是映射到它的 CPU 范围；而 `queue/nr_requests` 与 `scheduler` 一起说明了当前设备没有启用调度器，因此 `nr_requests` 并不是限制在途请求的那个数。读这些文件的顺序应该是先看 `scheduler` 再谈 `nr_requests`，否则很容易把一个不参与限流的参数当成瓶颈来调。

## 调度器、驱动与完成：请求离开软件队列之后

调度器在 blk-mq 里的位置与单队列时代完全不同，它不是请求入队的必经之路，而是派发环节上的一个插件。`request_queue` 上的 `elevator` 指向一个 `struct elevator_queue`，具体的 mq 调度器实现 `elevator_mq_ops` 里的一组回调：`request_merge` 与 `bio_merge` 参与合并尝试，`limit_depth` 可以限制浅深度，`prepare_request` 与 `finish_request` 管理私有数据，真正决定顺序的是 `dispatch_request` 与 `has_work`。

**调度器只能改变派发顺序与深度，不能改变请求大小或设备服务时间。**

提交路径上，带调度器的请求会先通过 `blk_mq_sched_insert_request()` 取得调度器 tag 并挂进调度器维护的结构，随后由 `blk_mq_sched_dispatch_requests()` 驱动 `blk_mq_do_dispatch_sched()` 循环向调度器要下一条请求；没有调度器时，框架直接跳过这一整套，把请求从软件队列拿到硬件派发队列，这就是 `none` 的代价几乎为零的原因，它不是某个很轻的调度器，而是根本没有调度器这一层。

`blk_mq_do_dispatch_sched()` 每一轮会先检查调度器的 `has_work()`，再从 cgroup 的 QoS 框架拿一个 dispatch budget token，然后调用 `dispatch_request()` 取请求；如果硬件队列处于 `dispatch_busy` 状态，它一次最多只派发一条请求，否则可以一直取到 `nr_requests` 条。这个细节解释了调度器在不同负载下为什么表现差异很大：队列越忙、可用预算越少、能排序的窗口越窄，调度器的收益就越接近零。

因此调度器能做的事情其实被限制在派发点附近：它能决定同一个硬件队列里下一批请求的先后、能给异步请求设置深度上限、能在 `bio_merge` 里接受或拒绝向前的合并，却看不到跨 CPU 的完整请求集合，也不能改变请求已经定型的大小；你在后一篇 [[Linux/文件系统与存储/07 IO 调度器——CFQ、Deadline 与 mq-deadline 的演进|IO 调度器]] 里会看到，mq-deadline 与 bfq 的很多设计限制都来自这个位置。

当请求绕过调度器时，块层会尝试把它直接交给驱动。`blk_mq_submit_bio()` 在请求没有调度器标记、且硬件队列不忙时调用 `blk_mq_try_issue_directly()`，它先通过 `blk_mq_get_budget_and_tag()` 拿预算与驱动 tag，成功就调用 `blk_mq_dispatch_rq_list()` 进入驱动；如果拿不到 tag 或队列被停止，请求会被插入 `hctx->dispatch` 链表，等队列再次运行时重试。

直接下发与经调度器下发这两条路，在请求排队时间上差别很大：`none` 下的请求如果在提交时硬件队列空闲且 tag 可用，可以几乎不经过软件队列就抵达驱动，而在启用调度器时请求至少要在调度器里等到下一次 `dispatch_request()` 被触发，期间还可能因为 `has_work()` 返回假而等待工作项重新调度。对于随机同步读这种「一次只等一条」的负载，多出来的那一轮调度延迟就是实打实的尾延迟。

驱动的推模型在这里落到了具体函数上：NVMe 的 `nvme_queue_rq()` 把命令写入提交队列条目，推进尾指针并敲响 doorbell；请求完成后，设备写完成队列并触发中断，驱动在中断处理里调用 `blk_mq_complete_request()`，块层根据配置在当前 CPU 或提交 CPU 的软中断里执行完成回调，最终由 `blk_mq_end_request()` 调用 `blk_update_request()` 与 `bio_endio()`，由 `bi_end_io` 解锁页缓存页、唤醒等待的进程。

请求的完成并不总是成功，错误路径同样要经过这条链。驱动在 `queue_rq()` 里返回 `BLK_STS_IOERR`、`BLK_STS_NOTSUPP` 这类错误时，块层会直接调用 `blk_mq_end_request()` 把错误记到请求与 `bio` 的 `bi_status` 上，再通过 `bio_endio()` 通知上层；如果设备迟迟不完成，请求超时工作项会调用驱动的 `timeout` 回调，NVMe 驱动通常会发起 abort 甚至重置控制器，你在 `dmesg` 里看到的 `I/O timeout`、`resetting controller` 就是这个阶段的证据。

带 PREFLUSH 或 FUA 的请求还要经过一条独立的 flush 状态机。`block/blk-flush.c` 里的 `blk_flush_policy()` 根据请求标志与队列是否声明写回缓存、是否支持 FUA，把请求拆成 DATA、PREFLUSH、POSTFLUSH 几个阶段；设备支持 FUA 时 `REQ_FUA` 直接随数据下发，设备不支持时块层会把它转成数据完成后的 POSTFLUSH，并且同一时刻只允许一个 flush 请求在途。这条路径解释了为什么 `fsync()` 的延迟与普通写不在一个量级，也解释了 `iostat` 的 `f/s`、`f_await` 为什么能单独反映持久化屏障的成本。

`blk_mq_complete_request()` 的完成位置也值得多看一眼。块层希望请求尽量在提交它的 CPU 上完成，以保持页缓存与统计的局部性，因此会在必要时通过 IPI 把完成回调发回原 CPU，具体是否跨核取决于队列标志与驱动配置；当所有完成都挤在少数 CPU 的软中断里时，你会看到 `si` 或 `ksoftirqd` 占用升高，而设备明明已经完成，这时瓶颈已经从设备转移到了完成处理这一侧。

这条完成路径也解释了为什么 `iostat` 的 `await` 不能简单理解为「设备服务时间」：一个请求从进入块层到完成，包含了调度器或硬件队列里的等待、驱动排队、设备内部排队与设备执行，而 `/proc/diskstats` 把整段耗时都算进了请求完成时间里，真正能把两段拆开的，只有 `blk_mq` 记录的时间戳与 `blktrace` 事件，或者更底层的 `bpftrace` 聚合。

如果应用对延迟极其敏感，还可以让完成路径跳过中断，改用轮询，这就是 `iopoll`。带 `REQ_POLLED` 的请求会被映射到 `HCTX_TYPE_POLL` 的硬件队列，提交后由调用者在 `bio_poll()`/`blk_mq_poll()` 里主动检查完成队列，驱动侧对应 `nvme_poll()` 这类回调；`io_uring` 的 `IORING_SETUP_IOPOLL` 要求 `O_DIRECT`，fio 的 `hipri=1` 也会把请求标记为高优先级轮询，目的都是把中断与软中断的延迟从关键路径上拿掉。

轮询的代价同样明确：轮询要把 CPU 耗在反复检查完成队列上，队列越深、轮询越久，CPU 占用越高；所以 `/sys/block/<dev>/queue/io_poll` 默认是 0，`io_poll_delay` 用来控制混合轮询的等待策略，NVMe 驱动还需要通过 `poll_queues` 参数预留轮询队列。它适合延迟目标在微秒级、IOPS 规模可控且愿意用 CPU 换延迟的场景，不适合把整块盘的吞吐当成主要目标的普通服务器负载。

**`iopoll` 用 CPU 轮询换掉中断延迟，只适合延迟目标苛刻且并发可控的场景。**

轮询队列与普通队列在映射上也是分开的。驱动通过 `blk_mq_queue_map` 把 `HCTX_TYPE_POLL` 映射到预留的轮询硬件队列，这些队列通常没有中断向量，提交后只能由调用者主动检查完成队列；`/sys/block/<dev>/queue/io_poll` 打开的是队列级的轮询能力，而 `io_poll_delay` 控制的是混合轮询在进入主动检查前先等待多久，把它设得过大就退化成了普通等待，设得过小则会烧掉大量 CPU。

轮询路径对文件系统与接口也有要求。`io_uring` 的 `IORING_SETUP_IOPOLL` 目前只支持 `O_DIRECT` 这类直接落到块层的 IO，缓冲写仍然要经过页缓存与回写线程，没法用轮询完成；fio 的 `hipri=1` 会把请求标成高优先级并尝试走轮询路径，但如果设备或驱动没有配置轮询队列，这些请求仍然会回到中断完成。把轮询当成一个可以随手打开的开关，通常会得到「延迟没降、CPU 先满」的结果。

把调度器派发、直接下发与轮询完成三条分支放在一张图里，就能看清请求离开软件队列后的不同去向。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    RQ["request 就绪"] --> HASELV{"启用调度器?"}
    HASELV -->|"是"| INS["blk_mq_sched_insert_request<br/>拿 sched tag 入调度器"]
    INS --> SD["blk_mq_sched_dispatch_requests<br/>dispatch_request"]
    HASELV -->|"否"| DIRECT{"硬件队列空闲<br/>且拿得到 tag?"}
    DIRECT -->|"是"| ISSUE["blk_mq_dispatch_rq_list<br/>ops->queue_rq"]
    DIRECT -->|"否"| HDLIST["hctx->dispatch 链表<br/>等待重试"]
    HDLIST --> SD
    SD --> ISSUE
    ISSUE --> POLL{"REQ_POLLED?"}
    POLL -->|"是"| BIOPOLL["bio_poll / blk_mq_poll<br/>调用者主动轮询"]
    POLL -->|"否"| IRQ["设备中断与软中断<br/>blk_mq_complete_request"]
    BIOPOLL --> ENDIO["bio_endio<br/>解锁页、唤醒进程"]
    IRQ --> ENDIO

    classDef q fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef src fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef fast fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class HASELV,DIRECT,POLL q
    class RQ,INS,SD,ISSUE,HDLIST,BIOPOLL,IRQ,ENDIO src
```

如上图所示，调度器只是请求离开软件队列前的一道排序与限流关口，真正把请求交给设备的是 `queue_rq`，而完成路径则分为中断与轮询两条；图 4 里的 `REQ_POLLED` 分支不会自动开启，它需要应用、文件系统、块层与驱动一起配合，任何一段没有准备好都只会退回到普通中断完成。

机制走到这里已经完整，接下来要解决的是如何在现场看到这些结构在工作，以及为什么最常用的 `%util` 会在 NVMe 上给出误导性的读数。

## 观测与判据：%util 为什么在 NVMe 上失效

所有块层观测工具的数据源头大多可以追到 `/proc/diskstats`，它按设备列出二十列累计值，`iostat`、`sar`、node_exporter 等工具只是把这些累计值按采样间隔换算成速率与平均时间。

```bash
$ cat /proc/diskstats | grep -E 'nvme0n1 |sda '
 259       0 nvme0n1 128450 512 10276000 2048 640200 2048 5121600 4096 32 5120 6144 0 0 0 0 0 0
   8       0 sda      1024   64   819200   512  20480  128  1638400  2048  4 1280 2560 0 0 0 0 0 0
```

上面两行输出里，第 4 列到第 7 列是读请求数、读合并次数、读扇区数与读耗时，第 8 列到第 11 列是写方向对应的四项，第 12 列是当前在途请求数，第 13 列是设备忙累计毫秒数，第 14 列是加权耗时毫秒数，最后几列对应丢弃与 flush。`iostat -x` 的 `r/s`、`w/s` 由请求数除以采样秒数得到，`rkB/s` 由扇区数乘 512 再除以秒数得到，`await` 用耗时除以请求数，`%util` 则用第 13 列的增量除以采样窗口的毫秒数。

问题就出在 `io_ticks` 的定义上。内核在 `block/blk-core.c` 的 `update_io_ticks()` 里维护一个基于 jiffies 的时间戳，只要设备上有任意一个请求在途，起止时刻之间的时间差就会被计入 `io_ticks`；也就是说，「设备忙」的判定条件不是「设备此刻正在传输某个扇区」，而是「设备此刻至少有一条请求没有完成」。

这套算法隐含了一个机械盘时代的假设：设备只有一条处理通道，同一时刻只能处理一个请求，所以「有请求在途」与「设备被占满」大致等价。SATA 盘、早期的单队列设备确实符合这个假设，`%util` 接近 100% 通常意味着设备已经接近饱和；但 NVMe 盘内部有几十条甚至上百条队列并发执行命令，只要有一条慢命令拖着没有完成，`io_ticks` 在采样窗口里就几乎是满的，`%util` 会稳定显示 100%，而设备实际吞吐可能只用了三成。

**`%util` 的语义是窗口内是否有请求在途，不是饱和度。**

再加上 `io_ticks` 的累加依赖 jiffies 粒度，当 HZ 较低、请求又很短时，忙时间的统计还会被量化误差抹平一截，所以同一块 NVMe 盘同时跑 `fio` 与 `iostat`，你完全可能看到 `%util` 已经顶到 100%，而 `aqu-sz`、`await` 与 `r/s` 都还没到饱和区。

判断深队列设备是否饱和，应该看 `aqu-sz` 与 `await` 随并发变化的趋势，看 `r/s` 是否还在随 `iodepth` 或 `numjobs` 增长，看 `inflight` 与 `/sys/block/<dev>/mq/*/nr_tags` 的填充率，而 `%util` 只保留「这块盘有没有在干活」这一个用途。`aqu-sz` 也不是瞬时队列长度，它由第 14 列加权耗时除以采样窗口得到，含义是平均有多少请求处于排队加服务之中，与第 12 列的瞬时在途数需要区分。

**判断饱和要看吞吐是否随并发增长，以及 `aqu-sz` 与 `await` 的趋势。**

在这个判断体系里，`await`、`aqu-sz` 与 `%util` 各回答一个不同的问题：`await` 回答「请求从进入块层到完成平均花了多久」，`aqu-sz` 回答「平均有多少请求压在系统里」，`%util` 回答「采样窗口内设备是否至少有一个请求在途」。把三者放在同一条时间线上看，才能区分「设备本身慢」与「请求在软件队列里排队」，前者是 `D` 到 `C` 的间隔长，后者是 `Q` 或 `I` 到 `D` 的间隔长。

用 Little's Law 做一次量级推演，可以让你对「队列深度有没有意义」有更具体的感受：假设一块 NVMe 盘在低队列下每次 4 KB 随机读的服务时间大约是 100 微秒，那么深度为 1 时吞吐上限约为一万 IOPS，要跑到三十万 IOPS，系统里至少要同时有三十条左右在途请求；如果实测三十万 IOPS 时平均延迟膨胀到三百微秒，反推在途请求约为九十条，多出来的部分就是排队，而不一定是设备变慢了。这个推算只用来判断量级与形状，具体数字必须用同一块设备上的 fio 结果校准。

还有一个经常被忽略的观测入口是 `/proc/diskstats` 的读写耗时字段。很多工具默认把 `await` 当作设备响应时间，但它包含了请求在块层与驱动队列里的等待，队列越深、并发越高，`await` 越大，而 `D` 到 `C` 的设备服务时间可能根本没有变化；要测设备本身的响应，要么在低队列深度下测，要么用 `blktrace` 或 `bpftrace` 把下发到完成的区间单独取出来。

同样容易误读的是请求大小与合并率。`wareq-sz` 只是 `wkB/s` 除以 `w/s` 得到的平均请求大小，`%wrqm` 是合并次数与请求数之比，这两个值都不直接代表合并效率；如果一次回写把八个相邻的 4 KB `bio` 合成一个 32 KB 请求，请求数是 1、合并次数是 7，`%wrqm` 会超过 100%，这属于正常现象，反过来如果 `w/s` 很高、`wareq-sz` 只有 4 KB 上下而 `%wrqm` 很低，才说明合并基本没有发生。

另一个常见的认知偏差是把 `iostat` 的 `r/s`、`w/s` 当成文件系统调用的次数。应用层一万次小写入经过页缓存合并、回写批量与块层合并之后，到设备侧可能只剩几十个请求，此时 `w/s` 低而 `wkB/s` 高，恰恰说明合并与缓冲在正常工作；如果你只盯着 `w/s` 小就判断磁盘闲着，很容易把一个顺序写负载误判成没有压力。

```bash
$ iostat -x 1 2 | grep -E 'Device|nvme0n1|sda'
Device            r/s     w/s    rkB/s    wkB/s  aqu-sz  await  %util
nvme0n1        1200.0   800.0  48000.0  32000.0    1.45   0.62   9.80
sda              12.0   240.0   1024.0   7680.0    1.20   8.40  18.00
```

上面这段输出为了便于阅读只保留了 `Device`、`r/s`、`w/s`、`rkB/s`、`wkB/s`、`aqu-sz`、`await` 与 `%util` 八列，实际 `iostat -x` 还会输出合并率、请求平均大小、`r_await`、`w_await`、`f/s` 等列。`nvme0n1` 的 `%util` 只有 9.8%，但 `aqu-sz` 已经到 1.45、`await` 是 0.62 毫秒，说明请求确实在系统中排队；而 `sda` 的 `%util` 只有 18% 却出现 8.4 毫秒的 `await`，就要去看是不是单条请求在设备侧等得太久。只看 `%util` 会漏掉这两种完全不同的形态，尤其是 NVMe 在某个采样窗口里只有一条长尾命令时，`%util` 可能瞬间跳到很高，但它的 `aqu-sz` 与吞吐却没有任何饱和迹象。

要把排队时间与设备服务时间拆开，`blktrace` 是最直接的工具，它把请求在块层的每个关键位置都记录成事件，再由 `blkparse` 按时间线合并。

```bash
$ blktrace -d /dev/nvme0n1 -o - | blkparse -i -
# 看两类间隔：
# Q -> D 覆盖 bio 排队、合并、调度与驱动等待
# D -> C 是请求交给设备之后到完成之间的时间
```

上面这条命令把块层的 `block_bio_queue`、`block_rq_insert`、`block_rq_issue`、`block_rq_complete` 等事件按 CPU 抓出来，再由 `blkparse` 合并成一条时间线，重点不是记住每个字母，而是比较 `Q` 到 `D` 与 `D` 到 `C` 两段的长度。如果 `Q` 到 `D` 很长而 `D` 到 `C` 很短，问题在软件队列或调度器；如果两段都短但应用延迟高，就要往文件系统、页缓存或上层排队去找。

```bash
$ bpftrace -e '
tracepoint:block:block_rq_issue {
    @start[args->dev, args->sector] = nsecs;
}
tracepoint:block:block_rq_complete {
    @start[args->dev, args->sector]
        ? (@lat_us = hist((nsecs - @start[args->dev, args->sector]) / 1000),
           delete(@start[args->dev, args->sector]))
        : 0;
}'
```

上面这段 `bpftrace` 按设备号与起始扇区记录下发到完成的间隔，最后输出一张微秒级延迟直方图，适合快速判断设备服务时间是否集中在预期区间。这里有两个口径需要注意：完成事件发生在中断或软中断上下文，`comm` 与 `pid` 往往属于内核线程而不是发起 IO 的应用，若要把延迟归因到进程，需要在提交事件里把进程信息一起存进映射；另外块层事件按设备号聚合，分区的设备号与整盘不同，分析分区负载时要先确认抓到的设备号。

`blktrace` 与 `blkparse` 能给出更完整的事件序列，常见动作包括 `Q`（bio 进入块层排队）、`G`（拿到 request 或 tag）、`I`（插入调度队列）、`M`（合并）、`D`（下发给驱动）、`C`（完成）、`P` 与 `U`（plug 与 unplug），把 `Q` 到 `D` 的间隔与 `D` 到 `C` 的间隔一比，就能知道延迟到底停在软件侧还是设备侧。

队列深度与延迟之间的关系可以用 Little's Law 写成一个很朴素的等式：在途请求数等于吞吐乘以平均延迟，移项之后得到 `IOPS = 队列深度 / 平均延迟`。这个等式提醒你，应用侧并发度、内核侧 tag 数与设备内部并行度是三层漏斗，`fio` 测出来的吞吐低，不一定是设备能力不足，可能是应用只发了深度为 1 的同步 IO，或者 `numjobs` 与 `iodepth` 的乘积根本没有把队列填满。

用 fio 在设备上做队列深度对照时，最关键的是把「除了队列深度之外的一切」固定住：同一块裸设备、同一份作业文件、同样的 `direct=1` 与访问模式、同样的预热时间，只改变 `iodepth` 或 `numjobs`，并且交替多轮以抵消温度与后台任务的影响。

```ini
[global]
ioengine=io_uring
direct=1
rw=randread
bs=4k
iodepth=32
numjobs=4
time_based=1
runtime=60
ramp_time=10
filename=/dev/nvme0n1
group_reporting=1
```

上面这份 fio 作业文件只用于说明变量的控制方式，`iodepth=32` 与 `numjobs=4` 的乘积才是应用侧同时压在设备上的请求数，`direct=1` 用来绕过页缓存，`ramp_time=10` 用来跳过启动阶段。看结果时至少同时看 IOPS、p99 延迟与 CPU 占用三列：只盯吞吐，会漏掉深队列带来的尾延迟膨胀；只盯延迟，又可能错过吞吐早已饱和的事实；CPU 占用则用来判断这些收益是不是拿软中断与提交路径开销换来的。

因此在排查「IO 慢」时，我通常按下面的顺序收敛：先看 `dmesg` 与驱动错误计数排除超时和重置，再看 `f/s`、`f_await` 判断是不是 `fsync` 与日志提交慢，接着看 `Dirty` 与 `Writeback` 判断回写是否跟不上，然后看 `aqu-sz`、`wareq-sz`、`%wrqm` 判断请求是否排队或合并失效，最后才用 `blktrace` 把 `D` 到 `C` 的设备服务时间单独拎出来。这条顺序的核心是先确认瓶颈在哪一层，而不是一上来就改 `nr_requests` 或调大 `read_ahead_kb`。

说到入口，`/sys/block/<dev>/queue/` 下真正与这篇主题相关的是 `scheduler`、`nr_requests`、`max_sectors_kb`、`max_hw_sectors_kb`、`max_segments`、`nomerges`、`io_poll`、`io_poll_delay` 与 `wbt_lat_usec`，而 `read_ahead_kb` 与预读策略的关系在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 里已经拆过；`wbt_lat_usec` 是写回节流的目标延迟，回写快慢有时是策略选择而不是设备能力，这一点在排查写入抖动时值得单独确认。

块层的调优参数几乎都带有一个前提：它们只在你怀疑的那一层确实是瓶颈时才有意义。`nr_requests` 只在启用调度器且应用真的并发提交时影响排队，`max_sectors_kb` 超过 `max_hw_sectors_kb` 只会让驱动内部再拆一次，`io_poll` 在没有轮询队列与轮询完成支持时不会生效，把这些前提弄错，调参就只剩下「看起来改过」的心理作用。

另一个常见误区是把 `read_ahead_kb` 调大当成通用优化。预读窗口的收益依赖顺序访问假设，顺序扫描日志或大文件时确实能减少请求数，但数据库索引点查与键值存储的随机读会让预读把大量不会被用到的页读进来，既浪费设备带宽又挤占页缓存；判断该不该调它，要先看负载的访问模式，而不是看别人机器上的截图。

最后还要分清「队列满」与「设备慢」。`aqu-sz` 高、`inflight` 接近 `nr_tags`、`r/s` 随队列深度不再增长，说明瓶颈在设备并行度或内部调度，继续加深应用队列只会把延迟推高；`aqu-sz` 很低而延迟很高，说明请求根本没有在块层排起来，慢点可能在设备本身、也可能在文件系统的元数据提交或上层应用锁等待。把这两类情况分开，才是调 `nr_requests`、`queue_depth` 或 `max_sectors_kb` 之前应该先做的判断。

如果需要把块层延迟进一步放回整条存储路径里，`[[Linux/性能工程/07 存储 IO 性能与 fio 方法论——从队列到设备延迟|存储 IO 性能与 fio 方法论]]` 会把 fio 的队列模型、设备延迟分解与实验方法补全；而 NVMe 队列本身的协议细节、io_uring 与用户态存储的数据面，则在 [[Linux/文件系统与存储/08 现代存储技术——NVMe、io_uring 与用户态存储|现代存储技术]] 里继续展开。

回头看一次普通写请求的旅程，文件系统决定它的位置与形状，`bio` 决定它带着哪些页与哪些语义，`request` 决定它如何参与合并、排队与 tag 竞争，blk-mq 决定它从哪个 CPU 的软件队列走向哪条硬件队列，驱动与设备负责最后一段 DMA 与完成回报，而观测工具只能看到这条链上某个切面的投影。

**块层不创造数据，它只负责把文件系统交出的页按设备能接受的方式搬运，并在搬运之前决定谁先走、谁与谁同行。** 理解这句话，你就不会把 `iostat` 的某个字段直接当成设备能力，也不会把 `nr_requests`、`nr_hw_queues` 与 `queue_depth` 混成一个可以随意调大的旋钮。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 块设备栈从 `bio` 到 blk-mq 的完整 IO 路径。我们先回到 `submit_bio()` 这个交接点，看清文件系统交给块层的只有设备、扇区区间、页向量与操作标志四组信息，`bio` 用 `bi_iter` 描述进度、用 `bio_vec` 描述分散的内存页、用 `bi_end_io` 接收完成回调，并且在跨 extent 或越过设备限制时被拆成多个请求。

随后我们进入 `request` 的世界，理解了请求才是块层合并、排队、分配 tag 与统计的单元，plug 通过把请求暂存在任务本地换来合并窗口，`sbitmap` 管理的 tag 决定硬件队列能同时挂多少命令，而 `nr_requests`、`nr_hw_queues` 与 `queue_depth` 分别对应调度器 tag、硬件出口数量与驱动 tag 三件不同的事。接着我们拆开 blk-mq 的两级队列，看到它如何把单队列时代的全局锁拆成 per-CPU 软件队列与多个硬件队列，也看到合并视野被切碎、队列深度被摊薄、公平性需要另建机制、低并发场景开销反而明显这些代价。

在派发与完成一节里，调度器被还原为挂在派发点上的插件，驱动从主动拉取变成由块层推送，完成路径分为中断与 `iopoll` 轮询两条，而 `/proc/diskstats`、`iostat`、`blktrace` 与 `bpftrace` 各自只能看到请求生命周期的一段。最后我们把 `%util` 的 `io_ticks` 定义拆开，解释了它为什么在 NVMe 这类深队列设备上会长期顶到 100%，以及为什么判断饱和要看 `aqu-sz`、`await` 与吞吐随并发的趋势。

**blk-mq 不是一个更快的块层，而是为深队列设备准备的多入口、多出口结构；它把并行度换来了，也把合并视野与全局公平交了出去。** 下一篇我们就顺着派发点继续往前走，进入 [[Linux/文件系统与存储/07 IO 调度器——CFQ、Deadline 与 mq-deadline 的演进|IO 调度器]]，看看 mq-deadline、kyber、bfq 与 none 在这套结构里各自还能改变什么，以及 CFQ 为什么没有进入 blk-mq。

## 参考资料

1. Linux Kernel Documentation, *Block layer: queue sysfs attributes*: https://docs.kernel.org/block/queue-sysfs.html
2. Linux Kernel Documentation, *Block layer: iostats*: https://docs.kernel.org/block/iostats.html
3. Linux Kernel 源码, `include/linux/blk_types.h`、`include/linux/blk-mq.h`、`block/blk-mq.c`、`block/blk-mq-tag.c`、`block/blk-mq-sched.c`、`block/blk-merge.c`、`block/blk-core.c`: https://github.com/torvalds/linux
4. Jonathan Corbet, *The multiqueue block layer*, LWN.net, 2013: https://lwn.net/Articles/552904/
5. Jens Axboe, *blk-mq driver conversions and legacy path removal*, LWN.net, 2018: https://lwn.net/Articles/769835/
6. Brendan Gregg, *Systems Performance: Enterprise and the Cloud*, 2nd Edition, Pearson, 2020.
7. `blktrace(8)`、`blkparse(1)` 与 `iostat(1)` man-pages: https://www.kernel.org/doc/man-pages/
8. NVMe 驱动源码, `drivers/nvme/host/pci.c` 与 `drivers/nvme/host/core.c`: https://github.com/torvalds/linux
