---
title: "02 物理内存管理：Buddy System 与 Slab 分配器的设计哲学"
date: 2026-12-21
tags: [Linux, 内存管理, 内核, 性能优化]
keywords: [Buddy System, 伙伴系统, Slab, SLUB, SLOB, kmalloc, vmalloc, kvmalloc, GFP, struct page, zone, watermark, migration type, pageblock, compaction, per-CPU pageset, per-CPU cache, CMA, folio]
aliases: [物理内存管理, 伙伴系统, Slab 分配器, SLUB 分配器, 内存碎片]
---

# 02 物理内存管理：Buddy System 与 Slab 分配器的设计哲学

**摘要：**

在上一篇文章中，我们沿着虚拟内存的承诺链路走了一遍，看到了 VMA 如何记录承诺、页表如何记录兑现，也知道了每一个虚拟页最终都要落到某个物理页帧上。不过虚拟地址可以靠页表虚构，物理页帧却是真金白银的硬件资源，它们被 NUMA 拓扑和寻址限制切成不同区域，按 4KB 页帧登记，再按块或按对象发放给内核与进程使用。本文从 `struct page` 这本户口本讲起，经过 Node、Zone 与水位线的三级地图，拆开伙伴系统的 2 的幂规则、异或定位伙伴与 order 0 到 10 的空闲链表，解释迁移类型、pageblock 与内存紧缩如何让碎片保持可逆，再落到 Slab 与 SLUB 的对象缓存、per-CPU 快路径、freelist 加固以及 `kmalloc` 的尺寸分档。最后，我们把 `alloc_pages`、`kmalloc`、`vmalloc` 三套接口与 GFP 标志串成一张选择地图，走一遍分配失败时从回收、紧缩到 OOM 的阶梯，并用 `buddyinfo`、`pagetypeinfo`、`zoneinfo`、`slabtop` 这些入口建立碎片与水位问题的诊断路径。读完之后，你应当能回答两个问题：物理内存分配为什么必须分成页与对象两层，以及当大块连续内存申请失败时该看什么、能做什么。

## 从虚拟地址到物理页帧：内核到底在管理什么

在上一篇文章中，我为你详细讲解了 [[Linux/内存管理/01 虚拟内存：为什么每个进程都以为自己独占内存|虚拟内存]] 如何经过 MMU 与多级页表翻译成物理页帧，也说明了 VMA 只是承诺、页表才是兑现；而在今天这篇文章里，我们就把镜头从页表的输出端转过来，看看这些物理页帧本身由谁登记、由谁分配、又凭什么在碎片化之后还能重新凑出大块连续内存。

进程第一次触碰某个虚拟页时，页表项里还没有物理帧号，这次访问会触发一次缺页异常，内核才真正去物理内存里要一个页帧，至于缺页异常本身如何分诊与补票，我在 [[Linux/内存管理/03 缺页异常：一次内存访问的完整旅程|缺页异常]] 那一篇里会完整展开。

先看最底层的事实：物理内存被切成等大的页帧（Page Frame），在 x86-64 的常规配置下每帧 4KB，内核为系统里的每一个页帧登记一个 `struct page`，它就是这个页帧的户口本。

```c
/* include/linux/mm_types.h，大幅简化 */
struct page {
    unsigned long flags;        /* PG_dirty、PG_lru、PG_uptodate 等状态位 */
    union {
        struct {                /* 空闲页或伙伴系统管理的页 */
            struct list_head lru;
            unsigned long private;   /* 所在空闲块的 order 等信息 */
        };
        struct {                /* 充当 Slab 容器时 */
            struct kmem_cache *slab_cache;
            void *freelist;          /* 页内空闲对象链 */
            unsigned int inuse;      /* 已分配对象数 */
            unsigned int objects;    /* 对象总数 */
        };
        struct {                /* 文件页或匿名页 */
            struct address_space *mapping;  /* 匿名页指向 anon_vma */
            pgoff_t index;                  /* 文件内的页号 */
        };
    };
    atomic_t _refcount;         /* 引用计数，归零才有资格释放 */
    atomic_t _mapcount;         /* 被多少个页表项映射 */
};
```

这段结构体里最值得琢磨的是那个 union，同一个物理页帧一生中可能先后充当伙伴系统里的空闲块、Slab 容器里的一段对象槽、Page Cache 里的文件页或者进程的匿名页，这些身份互斥却会轮替，union 让它们共用同一份存储，把每个页帧的元数据开销压到最小。

我们可以顺手算一笔账：常见 64 位配置下一个 `struct page` 占 64 字节左右，一台 128GB 内存的服务器拥有约 3355 万个页帧，光这张户口本就要吃掉约 2GB，占总内存的 1.5% 到 1.6%，这就是登记制度必须缴纳的固定税。

也正因为每一字节都要乘以千万个页帧，社区对往 `struct page` 里塞字段一直非常克制；从 5.16 开始，内核逐步用 `folio` 表示「一组物理连续的页」，把文件缓存、匿名页和回收路径的管理粒度从单页升级为页组，减少按页循环的开销，也让大页缓存的锁与元数据更合理。

这也是为什么你在 6.x 源码里会看到 `struct page` 与 `folio` 两套指针同时存在，页帧数组本身并没有消失，只是文件缓存、匿名页与回收路径逐步改成了按 folio 操作，读取旧资料时把两者当作同一物会误判接口的版本差异。

`flags` 是页状态的位图总汇，`PG_locked` 表示页正被某个操作独占，`PG_dirty` 表示内容新于磁盘，`PG_uptodate` 表示数据已经读完整，`PG_lru` 与 `PG_active` 说明它在回收体系的哪条链表上，`PG_slab` 则声明它正被 Slab 当作容器使用，你在 `/proc/meminfo` 里看到的 `Dirty` 与 `Writeback` 就是其中几个状态位的宏观投影。

页帧的归属还会被复合页（compound page）与 `PG_head`、`PG_tail` 标志进一步细分，一个大页的首页记录整组页的大小与析构回调，尾页只保存指向首页的指针，这样回收器与页表代码处理大页时只需要认首页，不必逐页维护状态；普通 4KB 页走的是单页路径，`PageCompound()` 为假。

户口本数组放在哪里同样有讲究，Linux 让数组下标与物理页帧号（PFN）保持固定换算关系，内核拿到物理地址一步就能算出对应的 `struct page`，反过来也一样，这个数组在 64 位机器上通常由 `vmemmap` 区域映射成一段虚拟地址连续的视图，具体布局会随稀疏内存模型（SPARSEMEM）的配置而变化。

理解了页帧，再看页帧背后的空间划分，Linux 用 Node 与 Zone 两级结构把硬件的不平等翻译成管理结构。

Node 对应 NUMA（Non-Uniform Memory Access）架构下的一个内存节点，每颗物理 CPU 通常有本地内存，访问本地快、跨插槽访问慢，于是每个 Node 配一套独立的分配器，尽量让进程从自己正在运行的节点上取内存。

```bash
$ numactl --hardware
available: 2 nodes (0-1)
node 0 cpus: 0 1 2 3 4 5 6 7
node 0 size: 257952 MB
node 1 cpus: 8 9 10 11 12 13 14 15
node 1 size: 257952 MB
node distances:
node   0   1
  0:  10  21
  1:  21  10
```

上面输出里的节点距离以 10 为基准，跨节点访问是 21，意味着一次跨插槽访存的代价大约是本地访问的两倍，这个数字来自主板布线，是调度器做负载均衡和内核做就近分配的共同依据。

这里还有一个实践细节，Node 的划分由固件与硬件决定，内核通过 ACPI SRAT 表读取每个节点覆盖的物理地址范围，再把页帧划入对应 Node 的 Zone；虚拟机里如果拓扑信息给得不准，可能出现 Node 0 很大、Node 1 很小或者只有单个 Node 的情况，`numactl --hardware` 是核对 guest 拓扑与 vCPU 绑核是否一致的第一个入口。

同一个 Node 内部还要按硬件可寻址范围继续切分成 Zone，在 x86-64 上最常见的四类区域是 `ZONE_DMA`、`ZONE_DMA32`、`ZONE_NORMAL` 与可选的 `ZONE_MOVABLE`。

`ZONE_DMA` 通常只有最前面的 16MB，用来满足 1980 年代 ISA 设备只能寻址 16MB 的历史包袱，`ZONE_DMA32` 覆盖前 4GB，给只能寻址 32 位地址空间的 PCI 设备使用，`ZONE_NORMAL` 是其余常规内存，而 `ZONE_MOVABLE` 只接收可迁移页，为内存热插拔、大页预留和规整腾出可搬动的空间。

在 32 位内核时代还有 `ZONE_HIGHMEM`，给内核无法直接映射的高端内存留出窗口，64 位内核基本不再需要它，所以你今天在 x86-64 的 `zoneinfo` 里通常只看到 DMA、DMA32、Normal 与 Movable 几类区域。

Zone 划分服务于兼容性，Node 划分服务于性能，两者叠加之后，每个 Zone 还要维护一套水位线，决定什么时候开始回收、什么时候允许普通分配继续前进。

```bash
$ grep -E 'Node|zone|min|low|high|managed|nr_free_pages' /proc/zoneinfo | head -14
Node 0, zone   Normal
  pages free     122880
        min      8192
        low     10240
        high    12288
  managed  16777216
  nr_free_pages 122880
```

上面输出里的 `min`、`low`、`high` 是三条经典水位线，空闲页低于 `high` 时分配可以正常进行，低于 `low` 时内核开始唤醒 `kswapd` 后台回收，继续下跌到 `min` 时普通分配就要亲自下场做直接回收，如果连 `min` 也守不住，分配器才考虑动用紧急预留、触发 OOM 或者直接失败，具体的回收博弈我在 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]] 那一篇里展开。

三条水位之间的间距由 `watermark_scale_factor` 按 Zone 大小缩放，`min` 的基准又受 `vm.min_free_kbytes` 影响，调大 `min_free_kbytes` 会让内核更早开始回收、给原子分配留出更多余量，代价是可用内存变少、回收更频繁；每个 Zone 还维护一份 `lowmem_reserve`，防止低地址区的内存被高地址区的请求全部借走。

到这一步，物理内存管理的三个约束已经全部登场：外部碎片是空闲页总量够却凑不出连续大块，内部碎片是为了满足小请求整块发放导致块内剩余被锁死，而多核争用则是所有 CPU 同时找同一个分配器要内存，把瓶颈从算法复杂度推到了锁的临界区。

**物理内存分配器之所以要分成伙伴系统与 Slab 两层，就是为了让这三个约束各自落在一层里解决，而不是把所有压力堆在一个巨大的全局结构上。**

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    VA["进程虚拟地址"] --> MMU["MMU 与多级页表"]
    MMU --> PFN["物理页帧 PFN"]
    PFN --> SP["struct page 户口本"]
    SP --> NZ["Node 与 Zone 划分"]
    NZ --> BUDDY["伙伴系统<br/>order 0-10 空闲链表<br/>迁移类型与 per-CPU 页池"]
    BUDDY --> SLUB["Slab 与 SLUB<br/>kmem_cache 对象缓存<br/>cpu_slab 快路径"]
    BUDDY --> VM["vmalloc 虚拟连续区"]
    BUDDY -.-> OBS["/proc/buddyinfo 与 pagetypeinfo<br/>/proc/zoneinfo 与 vmstat<br/>slabtop 与 /proc/slabinfo"]
    SLUB -.-> OBS

    classDef path fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef obs fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class VA,MMU,PFN,SP,NZ,BUDDY,SLUB,VM path
    class OBS obs
```

图 1 物理内存管理的分层结构与观测入口。如上图所示，页帧是统一货币，Node 与 Zone 决定从哪里取，伙伴系统负责把页帧凑成连续块，Slab 再把块切成对象，而每一层都有自己的观测文件。

## 伙伴系统：用 2 的幂让碎片可逆

虚拟地址的连续是页表虚构出来的，相邻虚拟页完全可以散落在天南海北的物理帧上，可物理连续没有造假空间。

传统 DMA 设备不做地址翻译，大页要求一整块地址对齐的连续页帧，一些驱动和硬件也直接认连续内存，而进程经年累月地申请释放之后，物理内存迟早被切得七零八落，空闲总量还有 40GB，最大连续块却可能只剩 8MB，一笔 256KB 的 DMA 缓冲申请都会失败。

外部碎片在物理层之所以致命，是因为这里的连续是稀缺品；把空闲空间按 2 的幂分组、以「伙伴」为合并单位的伙伴系统（Buddy System）思想可以追溯到 1960 年代，Knuth 在《计算机程序设计艺术》第一卷里对它做了系统化，Linux 从诞生起就用它管理物理页帧。

在它之前，更朴素的方案是「空闲链表加首次适配」，分配时找第一块够大的区间切下来，释放时遍历链表找相邻区块合并，切分让碎片越切越细，合并又贵到不敢经常做，于是碎片一旦产生就容易永久化。

伙伴系统用「二的幂」这个约束同时收住了两头：切分只产生标准尺寸的块，合并只发生在标准尺寸的伙伴之间，两者都是常数级操作，约束让最坏情况可控，这比只让平均情况好看的启发式更耐用。

在常见 x86-64 配置下，`MAX_ORDER` 等于 11，每个 Zone 维护 order 0 到 10 的空闲块，分别管理 1、2、4 直到 1024 个连续页帧，也就是 4KB 到 4MB，每一个 order 的空闲链表再按迁移类型分桶，分配和释放都围绕「拆大块」与「找伙伴」展开。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    REQ["申请 order=N 的块"] --> HAS{"order=N 有空闲块?"}
    HAS -->|"有"| TAKE["从链表摘除并返回"]
    HAS -->|"没有"| UP["向 order=N+1 查找，直到 order=10"]
    UP --> FOUND{"找到更大的块?"}
    FOUND -->|"没有"| FAIL["分配失败，进入慢路径或返回 NULL"]
    FOUND -->|"有"| SPLIT["取出大块，反复对半拆分"]
    SPLIT --> KEEP["一半挂回低一阶空闲链表"]
    SPLIT --> TAKE
    FREE["释放 order=N 的块"] --> BUDDY["buddy = pfn XOR (1 << N)"]
    BUDDY --> SAME{"伙伴空闲且同阶?"}
    SAME -->|"是"| MERGE["合并成 order=N+1"]
    MERGE --> BUDDY
    SAME -->|"否或已达最高阶"| PUT["挂入对应 order 与迁移类型的链表"]

    classDef op fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef judge fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef done fill:#ffb86c,stroke:#ffb86c,color:#282a36
    class REQ,TAKE,UP,SPLIT,KEEP,MERGE,PUT,FREE op
    class HAS,FOUND,SAME,FAIL judge
```

图 2 伙伴系统的分配与释放流程。从上图可以看到，分配是把大块往小拆，释放是把小块往大并，两者共享同一条 order 阶梯，差别只在方向。

这个机制的点睛之笔是「找伙伴」不需要任何查找，给定一个 order=N 块的起始页帧号 `pfn`，它唯一的伙伴就是 `pfn ^ (1 << N)`，也就是把页帧号二进制的第 N 位翻转一次。

比如一个 order=3 的块从页帧 24 开始，`24 ^ 8` 等于 16，那 16 就是它的伙伴；反过来，16 的伙伴也是 `16 ^ 8 = 24`，这种对称性还要求块起始页帧号按自己的大小对齐，一个 order=N 的块起始 PFN 一定是 `1 << N` 的整数倍。

这里藏着一条容易被忽略的事实：异或能一步定位伙伴，前提是块大小恒为 2 的幂，算法需要的取整与对齐正好由数据形状本身提供，如果换成按其他尺寸切分，同样优雅的位运算立刻失效。

我们用一个只有 16 个页帧的小内存走一遍完整流程，先假设一开始 `free_area[4]` 里只有一个块 `[0, 15]`。

```text
初始：free_area[4] = {0~15}，其余 order 为空

申请 order=2（4 个页帧）：
  free_area[2]、free_area[3] 都空，上溯到 free_area[4] 取 {0~15}
  对半拆成 {0~7} 与 {8~15}
  {8~15} 放进 free_area[3]，{0~7} 继续对半拆成 {0~3} 与 {4~7}
  {0~3} 留在 free_area[2]，{4~7} 交给申请者

分配后：free_area[3]={8~15}，free_area[2]={0~3}，已分配={4~7}

释放 {4~7}（order=2）：
  伙伴 = 4 XOR 4 = 0，`{0~3}` 空闲且同阶，合并为 {0~7}，升入 order=3
  伙伴 = 0 XOR 8 = 8，`{8~15}` 空闲且同阶，合并为 {0~15}，升入 order=4
  已经到达最高阶，停止

释放后：free_area[4] = {0~15}，与初始状态完全一致
```

最后一行的复原不是巧合，而是伙伴系统构造出来的性质：只要匹配的伙伴恰好空闲，合并就会一路向上滚，直到撞上正在使用的邻居或者到达最高阶，碎片因此始终保持在可逆的状态。

**碎片只是暂时的排布，而不是永久的伤疤。**

把同样的逻辑写成伪码，分配与释放各不超过十行，正好体现了「约束让算法变短」这件事。

```c
/* 高度简化：省略加锁、水位与迁移类型处理 */
struct page *buddy_alloc(int order)
{
    int o;

    for (o = order; o <= MAX_ORDER - 1; o++)
        if (!list_empty(&free_area[o]))
            break;
    if (o > MAX_ORDER - 1)
        return NULL;

    block = take_from(free_area[o]);
    while (o-- > order)
        split_and_enqueue(block, o);   /* 对半拆，一半挂在低一阶链表 */
    return block;
}

void buddy_free(struct page *block, int order)
{
    while (order < MAX_ORDER - 1) {
        struct page *buddy = pfn_to_page(page_to_pfn(block) ^ (1UL << order));

        if (!is_free_buddy(buddy, order))
            break;
        remove_from(free_area[order], buddy);
        block = merge_blocks(block, buddy);
        order++;
    }
    put_into(free_area[order], block);
}
```

真实的伙伴系统比这段伪码多出很多东西，每个 Zone 的空闲区有自己的锁，分配要检查 Zone 水位和迁移类型，释放要考虑页是否被隔离或者属于 CMA，但这些附加逻辑都没有改变拆与并这两个基本动作。

纯粹的伙伴系统有一个理论软肋：空闲块能否合并，取决于伙伴是否恰好空闲；一旦有一块不可移动的内核结构卡在内存中段，它两侧的空闲块就永远无法跨过它合并，长期运行后这类「钉子户」会把物理内存切成一格一格无法愈合成大块的区域。

Linux 在 2.6.23 前后合入了 Mel Gorman 的反碎片补丁集，把每个 order 的空闲链表按迁移类型（Migrate Type）继续分组，让分配请求先找同类型，实在没有才去别的类型里借。

迁移类型大致分成几类：`MIGRATE_UNMOVABLE` 收容内核结构、DMA 缓冲这类不能搬家的页，`MIGRATE_MOVABLE` 收容用户匿名页这类改页表就能搬家的页，`MIGRATE_RECLAIMABLE` 收容 Page Cache 这类不能搬但可以丢弃重建的页，另有 `MIGRATE_HIGHATOMIC` 给紧急原子分配留出库存，以及为连续内存保留区准备的 `MIGRATE_CMA`。

当同类型空闲块不够时，分配器会按 `fallbacks` 表逐级向其他类型借，例如 Unmovable 请求先看 Reclaimable 与 Movable，必要时把整个页块偷过来并改写它的主导类型；这种借用会让页块类型在运行中漂移，也是 `pagetypeinfo` 里各类页块数量不断变化的直接原因。

除了常规迁移类型，内核还有 `MIGRATE_ISOLATE` 作为临时标记，页隔离（page isolation）把一段页从伙伴系统里摘出来供 CMA、内存热插拔或者大页拆分使用，隔离期间这些页不会参与普通分配，隔离结束后再按原类型还给空闲链表。

这样一来，内核可以把「钉子户」圈在固定街区，让可搬家的住户尽量住成整片，需要大块连续内存时再把可移动页集中搬到一端，扫出另一端的连续空间，这个动作就是内存紧缩（Memory Compaction）。

紧缩在 2.6.35 合入主线，早期由分配路径同步触发，4.1 内核引入了专门的 `kcompactd` 线程负责异步规整，5.9 又加入了主动规整（Proactive Compaction），你可以通过 `/proc/sys/vm/compaction_proactiveness` 调整它的积极程度，默认值让它在后台温和地做预防性清理。

除了主动规整，还有一个判据是 `/proc/vmstat` 里的 `compact_stall` 与 `compact_fail`，前者表示分配路径为紧缩停顿的次数，后者表示规整之后仍然没凑出目标 order；当 `compact_fail` 占比持续偏高，继续调高规整积极性通常只是增加 CPU 消耗，而不是变出连续块。

**伙伴系统保证碎片可逆，迁移类型与紧缩保证这种可逆在实践中真的发生。**

迁移类型的落地粒度是页块（pageblock），常见配置下 `pageblock_order` 等于 9，一个页块正好是 512 个 4KB 页帧，也就是 2MB，恰好是一个大页的大小，每个页块登记一个主导迁移类型。

这个尺寸的选择直接决定了大页的「矿藏」分布：一个页块里只要混入一个不可移动页，这个 2MB 页块就产不出完整的大页，所以迁移类型不只是紧缩的辅助设施，也是透明大页能否稳定分配的底层前提，我在 [[Linux/内存管理/07 大页内存 HugePage：TLB Miss的终极解法|大页内存]] 那一篇里还会回到这条关系。

页块的类型并不是一成不变的，当一块原本属于 Unmovable 的页块全部释放变空时，内核可以把它重新标记为 Movable，你也可以从 `/proc/pagetypeinfo` 里看到各类页块与各阶空闲页的数量随时间漂移。

```bash
$ head -16 /proc/pagetypeinfo
Page block order: 9
Pages per block:  512

Free pages count per migrate type at order       0    1    2    3    4    5    6
Node    0, zone      DMA, type    Unmovable      0    0    0    1    0    0    0
Node    0, zone      DMA, type      Movable      0    0    0    0    0    0    0
Node    0, zone      DMA, type  Reclaimable      0    0    0    0    0    0    0
Node    0, zone    DMA32, type    Unmovable     48   11    3    0    0    0    0
Node    0, zone    DMA32, type      Movable    642  301  152   77   33   13    4
Node    0, zone   Normal, type    Unmovable    512   89   12    4    1    0    0
Node    0, zone   Normal, type      Movable  19385 12460 5973 2821 1275 591 276
```

上面这张输出回答的是 `buddyinfo` 回答不了的问题：空闲页到底是哪种类型占着，如果 Unmovable 在低阶堆得很高、可搬区也碎成一片，那么紧缩能腾挪的空间就很有限；反过来，高 order 的 Movable 块充足，说明大页的矿藏还在。

同一个 pageblock 内的迁移类型可以发生借用与回填，当某个类型没有空闲块时，分配器会按 `fallbacks` 表去其他类型里找，必要时把整个页块「偷」过来改成自己需要的类型，这套 fallback 逻辑决定了长期运行后页块类型的分布会向哪边漂移。

讲到这里，分配器的快路径还缺一块拼图：伙伴系统的空闲链表是每个 Zone 共享的，每次 order=0 分配都要去抢同一把锁，而内核里最高频的请求恰恰就是「给我一页」。

为此每个 Zone 给每个 CPU 维护一个 per-CPU 页池（per-CPU pageset，简称 PCP），每次从伙伴系统批量取一批单页囤在本地，分配时优先从本地无锁取用，释放时先回本地池，攒到高水位再批量归还给伙伴系统。

你可以把 PCP 理解成伙伴系统前面的缓存层，它和后面要讲的 Slab per-CPU 缓存是同一个思想：把全局结构上的临界区，换成每个 CPU 的私有货架，用空间换时间，用批量换锁竞争。

每个 CPU 的 `high` 与 `batch` 在 `zoneinfo` 里直接可读，水位高于 `high` 时释放路径会把多余页面 drain 回伙伴系统，而高阶分配失败或者内存紧张时内核也会主动清空这些本地库存，避免空闲页被锁在单个 CPU 的私有池里看不见。

PCP 的代价也真实存在，一批页被某个 CPU 囤在本地，别的 CPU 想做高阶分配时就看不到它们，所以内核在内存紧张或者高阶分配失败时会主动 drain PCP，把本地库存清回伙伴系统，这个动作会带来短暂的锁竞争和延迟抖动。

```bash
$ grep -A6 'pagesets' /proc/zoneinfo | head -12
  pagesets
    cpu: 0
              count: 182
              high:  378
              batch: 63
    cpu: 1
              count: 210
              high:  378
              batch: 63
```

上面输出里每个 CPU 的 `count`、`high` 与 `batch` 就是 PCP 的库存、清仓线与补货批次，调大 `high` 能减少锁竞争，却会让更多空闲页停在本地、加剧高阶分配看到库存不足的错觉。

水位线与分配标志决定了慢路径怎么走，`__alloc_pages` 首先尝试快路径，如果当前 Zone 空闲页还在 `high` 之上就直接从 PCP 或空闲链表取页；跌破 `low` 会唤醒 `kswapd`，跌破 `min` 则进入直接回收，等到普通回收也凑不出货时再尝试紧缩与重试。

分配器还会按 `zonelist` 决定备选顺序，本地节点与请求指定的 Zone 优先，不够时再按 Zone 的 fallback 列表去别的区域借，例如 DMA32 请求可以退到 Normal 的某些页、Movable 请求可以借用可搬移页块；每一步 fallback 都要重新检查水位，所以一次高阶分配在慢路径里可能扫描多个 Zone。

带 `__GFP_ATOMIC` 的请求不能睡眠等待，它可以动用更低的紧急水位和一部分预留，因此内存紧张时它拿到 NULL 的概率并不低，调用方必须检查返回值，这一点我们在后面的 GFP 一节里还会细说。

伙伴系统自己也有账单，分配粒度是 2 的幂，申请 5 个页帧会拿到 8 个，多出的 3 个锁死在块内；更高阶的请求受碎片影响，长时间运行的机器上 order=3 以上越来越难成功，这些都指向同一个结论：伙伴系统能解决外部碎片，却解决不了页内的内部碎片。

更关键的是，内核里到处是小对象，`dentry` 约 192 字节、`inode` 约 600 字节、`task_struct` 动辄数千字节，如果一个 192 字节的 dentry 也要占掉整整 4KB 页帧，接近 95% 的空间就被浪费掉了，这个空白必须由下一层来填。

## 从 Slab 到 SLUB：为小对象造一层对象缓存

1994 年，Sun Microsystems 的 Jeff Bonwick 发表了论文《The Slab Allocator: An Object-Caching Kernel Memory Allocator》，Slab 分配器随后用于 Solaris 2.4；Linux 在 1996 年前后把它移植进内核，此后长期作为内核小对象分配的底座。

Slab 的设计同时锁定了两个问题，而且两个问题共用同一个解法：小对象的内部碎片，以及内核对象反复初始化带来的 CPU 开销。

`task_struct`、`inode` 这类对象创建时要清零、初始化锁、挂链表头，销毁时这些工作全部作废；Slab 的做法是释放对象时并不真的销毁它的容器，而是把已经初始化好的槽位缓存起来，等下一个同类对象直接取用，分配器因此从「内存管理」升格为「对象缓存」，这正是 `kmem_cache` 这个名字的来历。

你可以把伙伴系统想象成建筑公司按整车砖供货，最小单位是一整车，而 Slab 是标准间工厂，盖好一栋楼（slab）之后隔成等大的房间（object），客人退房不拆墙，打扫后迎接下一位同类型的客人。

从结构上看，每种内核对象对应一个 `kmem_cache` 描述符，它记录对象大小、对齐、构造回调、着色偏移以及几条 slab 链表。

```c
/* include/linux/slub_def.h 与 mm/slab.h，大幅简化 */
struct kmem_cache {
    struct kmem_cache_cpu __percpu *cpu_slab;  /* 每 CPU 的活跃 slab */
    unsigned int object_size;                  /* 对象原始大小 */
    unsigned int size;                         /* 含对齐与调试信息的实际槽位 */
    unsigned int offset;                       /* 空闲链指针在对象内的偏移 */
    slab_flags_t flags;                        /* SLAB_HWCACHE_ALIGN 等 */
    void (*ctor)(void *object);                /* 构造回调，可选 */
    struct kmem_cache_node *node[MAX_NUMNODES];
};
```

早期 Slab 为每种缓存维护三条链表，`slabs_full` 是满员的 slab，`slabs_partial` 是还有空槽的 slab，`slabs_free` 是整块空闲的 slab，分配优先在 `partial` 里完成，不够时才从 `free` 里开一栋新楼，释放让某栋楼彻底空了就把它挂回 `free` 观望。

对象在 slab 里按槽位切分，空闲槽位用一条页内空闲链串起来，内核为了利用 CPU 缓存把每个对象按缓存行对齐，早期 Slab 还做过缓存着色（cache coloring），用不同偏移把同类型对象均匀摊到缓存的各个组上，后来随着硬件多路组相联度提高，SLUB 把这套机制删除了。

SLUB 虽然没有着色，但保留了按硬件缓存行对齐的能力，`SLAB_HWCACHE_ALIGN` 会让对象大小向上对齐到缓存行，避免两个对象共享同一条缓存行时互相挤占；对齐会带来额外浪费，对象越小浪费比例越明显，这也是小对象缓存需要按 slab 统一计算而不是按对象逐个对齐的原因。

举个具体数字，一个 192 字节的 `dentry` 按 4KB 一页来切，一页大约能放 21 个对象，slab 取两页 8KB 时正好切出 42 个槽位；至于到底取一页还是几页，由内核的 `calculate_order()` 按浪费率与碎片率权衡，`slabtop` 里 `OBJ/SLAB` 与 `SLAB` 两列就是这套切分方案的结果。

```bash
$ slabtop -o | head -8
 OBJS  ACTIVE  USE OBJ SIZE  SLABS OBJ/SLAB CACHE SIZE  NAME
32760   32000  97%    0.19K    780     42      6240K  dentry
 8190    8000  97%    0.59K    315     26      5040K  inode_cache
  360     348  96%    7.25K     45      8      2880K  task_struct
  576     576 100%    2.00K     36     16      1152K  kmalloc-2k
```

上面输出里 `OBJ SIZE` 是单个槽位的实际大小，`SLABS` 是 slab 数量，`CACHE SIZE` 是这些 slab 占用的物理内存，`dentry` 与 `inode_cache` 长期占据榜首通常是文件元数据缓存的正常行为，压力下它们可以被回收，不能一看到数值大就判成泄漏。

老 Slab 跑了十多年之后，三条链表、每 CPU 数组缓存、NUMA 节点缓存层层叠加，锁的粒度与路径分叉越来越复杂，复杂性本身开始成为缺陷来源。

2007 年，Christoph Lameter 提出的 SLUB 在 2.6.23 成为默认分配器，它对老 Slab 下了四刀：只保留 `partial` 一条链表，因为满的 slab 不参与分配、空的 slab 在第一个对象释放前也不必登记；把 slab 的元数据搬进 `struct page` 与 `struct slab` 共用的存储空间，不额外分配元数据；用「每 CPU 的活跃 slab」取代数组缓存，让缓存与工作对象合一；把 NUMA 感知并入节点 partial 链表，分配时优先取本节点的 slab。

在实现上，SLUB 为 slab 引入了独立的 `struct slab` 视图，它复用 `struct page` 的存储空间，字段包括所属缓存、空闲链头、在用对象数、对象总数以及 `frozen` 等标志，只有一个 CPU 正在切分的 slab 会被标成 frozen，从而避免其他 CPU 从 partial 链表上抢走它。

```c
/* mm/slub.c，高度简化：SLUB 快路径 */
struct kmem_cache_cpu *c = raw_cpu_ptr(s->cpu_slab);
void *object = c->freelist;

if (likely(object && node_match(c, node))) {
    void *next = get_freepointer(s, object);   /* 取出空闲链下一个对象 */

    if (likely(this_cpu_cmpxchg_double(&c->freelist, &c->tid,
                                       object, next) == 0))
        return object;
}
return __slab_alloc(s, gfpflags, node, addr, c);  /* 慢路径：换 slab 或补货 */
```

这段快路径的精髓在于并发控制：每个 CPU 只操作自己的 `cpu_slab`，用 `cmpxchg` 原子地更新空闲链指针，如果中途被中断或者嵌套分配抢先修改，交换失败就重读重试，竞争几乎不发生，同步成本因此被压到最低。

**SLUB 用 per-CPU 活跃 slab 与 cmpxchg，把对象分配的热路径压成了接近无锁的操作。**

慢路径 `__slab_alloc` 要做的事情包括：把当前 CPU 的空闲对象耗尽后从本节点的 `partial` 链表取一个新的 slab，若 `partial` 也为空，则调用伙伴系统申请若干连续页并把它切成新的 slab，接着更新 `cpu_slab` 的指针，整个过程需要持有缓存或节点的锁。

慢路径还负责把归还的对象整理成整块，一个 slab 里的对象全部释放后，SLUB 会把它从 partial 链表摘掉并还给伙伴系统，而 `cpu_partial` 限制当前 CPU 最多保留多少个部分空闲 slab，既避免频繁申请释放，又防止每个 CPU 囤积过量对象挤占物理内存。

SLUB 还把对象的实时状态导出到 `/sys/kernel/slab/<cache>/`，`objects`、`slabs`、`order`、`object_size`、`objs_per_slab` 与 `aliases` 都能直接读，其中 `aliases` 说明这个缓存合并了哪些同尺寸缓存；做容量评估时，读这些文件比反复执行 `slabtop` 更适合写进采集脚本。

这条路径也解释了 `slabtop` 里为什么会有 `ACTIVE` 与 `OBJS` 两种计数，`OBJS` 是对象槽总数，`ACTIVE` 是正在使用的对象数，两者长期背离说明某类对象只增不减，值得配合 `/proc/slabinfo` 的时间序列排查是否泄漏。

分配器还有一张普通工程师不太看见的面孔，那就是内核安全攻防的前线，SLUB 为此提供了一组加固配置：`CONFIG_SLAB_FREELIST_HARDENED` 给空闲链指针做混淆，防止攻击者伪造链表跳转；`CONFIG_SLAB_FREELIST_RANDOM` 打乱新 slab 内对象的初始排列，破坏「喷射对象必然相邻」的利用模型。

`CONFIG_INIT_ON_ALLOC_DEFAULT_ON` 与 `CONFIG_INIT_ON_FREE_DEFAULT_ON` 则让内核在分配或释放时强制清零内存，前者让未初始化读取暴露得更早，后者让释放后的残留数据不容易被复用；这些机制在 `CONFIG_SLUB_DEBUG` 的 red zone、poison 与 store_user 之外又加了一层运行时防线。

安全加固的取舍同样清楚：freelist 加固与随机化几乎免费，而全量清零在高频分配路径上会带来个位数百分比的系统开销，所以它们被做成可配置项而不是无条件强制，部署者需要根据暴露面与性能预算自行选择。

打开 `CONFIG_SLUB_DEBUG` 之后，内核还支持按缓存名精确调试，比如启动参数里的 `slub_debug=FZPU,kmalloc-64` 只对指定缓存打开 red zone、poison 与校验，避免全局调试拖慢整机；`/proc/slabinfo` 里的 `active_objs` 与 `num_objs` 则提供调试之外的长期趋势数据。

在 Slab 与 SLUB 之外还有一位更极端的玩家 SLOB（Simple List Of Blocks），它在 2.6.14 引入，只用一条全局空闲链表管一切，代码很少，适合内存以 MB 计的嵌入式设备，代价是全局锁让多核性能不堪使用。

这三种实现的结局也很有代表性：SLOB 在 6.4 内核被移除，老 Slab 在 6.8 内核被删除，SLUB 成为唯一的通用对象分配器，分配器的演进方向不是功能越来越多，而是把不必要的层次拆掉、让快路径越来越短。

`kmem_cache_create()` 让内核模块可以为自己的对象开一个专柜，把对象大小、对齐、构造回调交给它管理，`kmem_cache_alloc()` 与 `kmem_cache_free()` 负责取用和归还。

```c
static struct kmem_cache *my_cachep;

my_cachep = kmem_cache_create("my_obj",            /* 缓存名，出现在 slabinfo */
                              sizeof(struct my_obj), /* 对象大小 */
                              0,                     /* 对齐，0 表示自然对齐 */
                              SLAB_HWCACHE_ALIGN,    /* 按缓存行对齐 */
                              my_obj_ctor);          /* 构造回调，可为 NULL */
if (!my_cachep)
    return -ENOMEM;

struct my_obj *obj = kmem_cache_alloc(my_cachep, GFP_KERNEL);
if (!obj)
    return -ENOMEM;
kmem_cache_free(my_cachep, obj);
```

构造回调 `ctor` 的语义需要精确理解：它针对的是对象第一次进入池子，而不是每一次分配，释放后的对象保留着初始化骨架回到池中，下次取用时调用者只需要重置业务字段；对于锁很多、链表很长、初始化成本高的对象，这把 N 次初始化压成了 1 次。

不过大多数时候，内核开发者并不需要自建缓存，通用需求直接走 `kmalloc()`，内核预建了一组 `kmalloc-8` 到 `kmalloc-8k` 的通用缓存，按 8、16、32、64、96、128、192、256、512、1K、2K、4K、8K 的档位排列。

`kmalloc(37, GFP_KERNEL)` 会被向上取整到 `kmalloc-64`，`kmalloc(600, ...)` 会进入 `kmalloc-1024`，最坏的内部碎片率因此被钉在 50% 附近，比如申请 513 字节会拿到 1024 字节的槽位，相比直接用伙伴系统按 4KB 发放已经好了两个数量级。

内核还提供一个容易忽略的边界：`kmalloc(0, ...)` 返回的是 `ZERO_SIZE_PTR`，也就是一个特殊的小整数地址，你只能把它原样传给 `kfree()`，不能解引用；分配成功后可用 `ksize()` 查询实际槽位大小，调试时也能从 `/proc/slabinfo` 的命中计数判断某个尺寸档位是否被频繁使用。

**kmalloc 的尺寸分档把内部碎片压在 50% 以内，这是对象缓存最直接的收益。**

```c
void *kmalloc(size_t size, gfp_t flags);       /* 物理连续，尺寸取整到档位 */
void *kzalloc(size_t size, gfp_t flags);       /* 等价于 kmalloc + __GFP_ZERO */
void *kmalloc_array(size_t n, size_t size, gfp_t flags);
void kfree(const void *objp);
size_t ksize(const void *objp);                /* 查询实际可用的槽位大小 */
```

超过 8KB 的 `kmalloc` 不会再走通用缓存，而是通过 `kmalloc_large()` 直接向伙伴系统申请 `get_order(size)` 个连续页，受 `MAX_ORDER` 约束，常见配置下单次上限在 4MB 量级，尺寸越大越依赖当时的碎片状况。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    CALL["kmalloc(size, GFP_KERNEL)"] --> IDX["kmalloc_index：向上取整到尺寸档位"]
    IDX --> SMALL{"size <= 8KB?"}
    SMALL -->|"是"| FAST["取当前 CPU 的 cpu_slab<br/>摘 freelist 头，cmpxchg 无锁返回"]
    FAST -->|"freelist 为空"| SLOW["__slab_alloc：从节点 partial 取 slab<br/>或向伙伴系统申请新页"]
    SMALL -->|"否"| LARGE["kmalloc_large：get_order 后直接走伙伴系统"]
    SLOW --> BUDDY["伙伴系统：优先 per-CPU 页池<br/>再查 order 空闲链，必要时拆分"]
    LARGE --> BUDDY
    BUDDY --> RET["返回内存地址"]

    classDef path fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef key fill:#6272a4,stroke:#50fa7b,color:#f8f8f2
    class CALL,IDX,FAST,SLOW,LARGE,BUDDY,RET path
    class SMALL key
```

图 3 一次 `kmalloc` 从对象缓存到伙伴系统的路径。不难看出，热路径全程不碰伙伴系统，只有当 CPU 自己的活跃 slab 耗尽时才会下沉一层，两层分配器各自用 per-CPU 缓存截住了绝大多数竞争。

最后还有两个容易被忽略的细节，内核默认会把大小、对齐、标志相同的 `kmem_cache` 合并成同一个底层缓存以节省内存，启动参数 `slab_nomerge` 可以关闭合并，增强隔离与调试能力；每个缓存的实时状态可以在 `/sys/kernel/slab/<name>/` 下看到，`objects`、`slabs`、`order`、`aliases` 等文件比 `slabtop` 的瞬时快照更适合做自动化采集。

Slab 分配的内存同样要算进容器账本，cgroup v2 的 `memory.current` 与 `memory.stat` 会把可回收与不可回收的内核内存分别记账，容器内存打满时这部分也会参与回收与 OOM 判定，具体的记账与隔离机制我在 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|CGroups 内存子系统]] 那一篇里已经展开。

## 三套接口与 GFP：调用者到底在向谁要内存

把前面的机制翻译成内核开发者每天调用的接口，Linux 给出了三条路线：要页、要对象、要一段虚拟连续地址。

| 接口 | 物理连续 | 底层机制 | 典型场景 | 主要代价 |
| :--- | :--- | :--- | :--- | :--- |
| `alloc_pages` / `__get_free_pages` | 是，2 的幂页数 | 伙伴系统 | DMA 缓冲、需要操作 `struct page` 的子系统 | 受碎片与 order 限制 |
| `kmalloc` / `kzalloc` | 是 | SLUB 对象缓存 | 常规小对象，通常 8KB 以内 | 尺寸向上取整，存在内部碎片 |
| `vmalloc` / `vfree` | 否，虚拟连续 | 逐页申请再拼页表 | MB 级大缓冲、模块加载 | 页表遍历与 TLB 压力 |
| `kvmalloc` / `kvfree` | 优先连续，失败降级 | 先 `kmalloc` 再 `vmalloc` | 大小不确定的大块缓冲 | 可能悄悄变成非连续内存 |

`alloc_pages(gfp, order)` 返回的是 `struct page *` 而不是地址，适合内核子系统直接操作页帧，而 `__get_free_pages()` 返回的是直接映射区里的虚拟地址，两者底层都走伙伴系统。

`kmalloc()` 返回的是可以直接解引用的地址，这些内存来自直接映射区，访问时不需要额外的页表翻译，因此适合绝大多数中小型对象；它要求物理连续，超过 8KB 之后就开始依赖伙伴系统的高阶空闲块。

`vmalloc()` 走的是另一条路，它在 `vmalloc` 虚拟区间里预留一段地址，再逐页向伙伴系统要 order=0 的页，最后在页表里把它们拼成虚拟连续，所以它对物理连续没有要求，代价是每次访问都要多走几级页表，TLB 压力更高。

`vmalloc` 的分配路径可能睡眠，不能在中断上下文或者原子上下文里调用；它也不能用来做 DMA 缓冲，因为设备看到的是物理地址而不是虚拟地址；此外逐页分配加页表搭建的启动成本更高，`vfree()` 还要通过延迟机制回收虚拟区间，因此它只适合访问频率不高、尺寸较大的缓冲区。

还有一个常见误区是把 `vmalloc` 当成可以随用随弃的普通缓冲，实际上每块 vmalloc 区域都要维护 `vmap_area` 与页表，地址空间也有限，频繁在大块虚拟映射上做分配释放会带来明显的 TLB 抖动和页表内存开销。

物理连续与虚拟连续是两种不同的资源，`vmalloc` 解决的只是后者。

4.12 内核加入的 `kvmalloc()` 把「先试连续、不行再退虚拟连续」的决策自动化了，它先用带 `__GFP_NORETRY | __GFP_NOWARN` 的 `kmalloc` 尝试，失败后再走 `vmalloc`，接口设计在这里明显在向「让调用者少做权衡」的方向演进。

另外两个容易和 `kvmalloc` 混淆的标志是 `GFP_DMA` 与 `GFP_DMA32`，它们限制分配只能落在特定 Zone，`GFP_HIGHMEM` 只对 32 位高端内存有意义，`GFP_KERNEL_ACCOUNT` 则要求把这笔内存记到当前 cgroup 的账上，容器环境里才会被正确隔离与计费。

分配接口的第二个参数 `gfp_t` 决定分配器在内存不足时能做什么，这个标志组合起来其实是在回答一个问题：调用者此刻身处什么上下文，允许内核替我付出多大代价。

| 标志 | 语义 | 典型使用场景 |
| :--- | :--- | :--- |
| `GFP_KERNEL` | 可以睡眠、可以做 IO、可以进文件系统回收 | 进程上下文的常规分配 |
| `GFP_ATOMIC` | 不等待回收，可动用紧急水位，失败立即返回 NULL | 中断处理、自旋锁临界区、持锁路径 |
| `GFP_NOIO` | 回收时不得触发块设备 IO | 块层与存储驱动内部 |
| `GFP_NOFS` | 回收时不得进入文件系统 | 文件系统自身的内存请求 |
| `__GFP_ZERO` | 分配成功后清零 | 需要确定初值的缓冲区 |
| `__GFP_NORETRY` | 回收与紧缩无果时不反复重试 | 有后备路径的可选分配 |
| `__GFP_NOWARN` | 失败时不打印告警 | 试探性分配 |

`GFP_KERNEL` 对应进程上下文，它的含义是「内存不够时你可以做任何事」：回收 Page Cache、换出匿名页、触发紧缩甚至走向 OOM；`GFP_NOFS` 与 `GFP_NOIO` 则是在告诉回收器「我自己就在文件系统或块设备路径里，别让我重入自己」，这是内核的上下文自觉。

`GFP_ATOMIC` 的语义最容易在驱动代码里被低估，它不能睡眠等待回收，只能在紧急水位与预留里碰运气，因此中断上下文里的分配随时可能返回 NULL，遗漏判空的代码会在内存压力最大的那轮压测里崩溃，而且崩溃点往往离真正的病根很远。

从内核内部看，`gfp_t` 的位还被拆成 `__GFP_RECLAIM`、`__GFP_IO`、`__GFP_FS`、`__GFP_HIGH`、`__GFP_KSWAPD_RECLAIM` 等更细的组合，慢路径根据这些位决定能不能睡眠、能不能写回、能不能进入文件系统，以及是否可以动用紧急水位；你在日志里看到的 `mode:0xcc0(GFP_KERNEL)` 就是这组位按调用点拼出来的十六进制值。

**GFP 标志的本质，是在告诉分配器此刻允许它付出多大的回收代价。**

少数紧急分配还会带 `__GFP_MEMALLOC` 或 `__GFP_NOMEMALLOC`，前者允许动用为内存压力预留的紧急池，主要给网络与块层的恐慌路径使用，后者禁止动用这套预留；这类标志在日志里出现时通常意味着系统已经处在非常紧张的状态，排查时应优先看同一时间窗的回收与 OOM 记录。

```bash
$ dmesg | grep -i 'page allocation failure' | tail -2
[ 8123.441920] kworker/u16:3: page allocation failure: order:3, mode:0xcc0(GFP_KERNEL), nodemask=(null),cpuset=/,mems_allowed=0
[ 8123.441925] CPU: 5 PID: 1421 Comm: kworker/u16:3 Not tainted 6.6.0-rc4 #1
[ 8123.441929] Call Trace:
[ 8123.441930]  <TASK>
[ 8123.441931]  __alloc_pages+0x...
```

这条日志里的 `order:3` 是理解分配失败的关键，它表示这次请求需要 8 个连续页帧也就是 32KB 的物理连续空间，系统可能还有大量空闲页，只是凑不出这个 order 的整块，所以看到 failure 时要先看 order 再判断是内存不足还是碎片。

**高阶分配失败往往不是内存不足，而是连续块不足；日志里的 order 比剩余内存量更值得先看。**

真正走完分配失败路径的是 `__alloc_pages_slowpath()`，它先唤醒各 Zone 的 `kswapd`，在较低水位上重试快路径，仍然失败就调用直接回收，让当前进程亲自扫描 LRU 并回收页面，紧接着再尝试内存紧缩，把可搬移页挪走腾出连续块。

如果一圈下来还是没有可用页，带 `__GFP_NOFAIL` 的请求会被要求继续等待重试，普通请求则可能触发 OOM Killer 选择牺牲者，或者带上 `__GFP_NOWARN` 静默返回 NULL，而 `warn_alloc()` 会把分配失败上下文打印到内核日志，供事后定位碎片与水位的病因。

这条阶梯里有两个容易误读的点：`__GFP_NOFAIL` 并不是让分配永远成功，而是让调用者愿意无限等待回收与重试，内核文档明确不建议新代码使用它；而 OOM Killer 的触发点通常藏在 `__alloc_pages_may_oom()` 里，是否真的杀进程还要看当前进程的 `oom_score_adj` 与内存策略，我在 [[Linux/内存管理/06 OOM Killer：内存耗尽时内核如何做出生死抉择|OOM Killer]] 那一篇里会专门讲这套选择逻辑。

对「失败不可接受」又「不能睡眠」的关键路径，内核还提供了内存池（mempool）作为保险，`mempool_create()` 在初始化时预分配若干对象囤起来，常规分配失败时从池里支取，用完归还，块层的 bio 与部分 SCSI 请求结构就依赖这套机制在内存压力下保住底线。

内存池也有边界，它只保证池内预分配的对象数量，不能保证每次分配都能拿到新内存，池里的对象被耗尽之后 `mempool_alloc()` 仍然会退回常规分配路径并承受同样的失败风险；因此它适合的是请求结构这类数量可控、单个尺寸固定的关键对象，而不是用池去兜住任意大小的业务缓冲。

除了这三条主路线，内核还有一条容易忽略的路线是 `alloc_percpu()`，它给「每个 CPU 一份副本」的变量分配存储，计数与统计这类高频写操作各写各的副本、读取时求和，完全避开了全局锁，网络包统计、虚拟内存事件计数与调度器统计都建立在这条路径上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    REQ["__alloc_pages 请求"] --> FAST["快路径：按水位检查 Zone<br/>从 PCP 或空闲链表取页"]
    FAST -->|"成功"| OK["返回页帧"]
    FAST -->|"低于 low 水位"| WAKE["唤醒 kswapd 并继续检查"]
    WAKE -->|"仍低于 min 水位"| DR["直接回收：当前进程扫描 LRU"]
    DR --> COMPACT["内存紧缩：迁移可移动页"]
    COMPACT --> RETRY["降低水位重试分配"]
    RETRY -->|"成功"| OK
    RETRY -->|"失败"| POLICY{"带 __GFP_NOFAIL<br/>或可等待?"}
    POLICY -->|"是"| OOM["进入 OOM 选择或继续等待"]
    POLICY -->|"否"| NULL["返回 NULL 并打印告警"]

    classDef path fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef judge fill:#6272a4,stroke:#50fa7b,color:#f8f8f2
    classDef err fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class REQ,FAST,WAKE,DR,COMPACT,RETRY,OK,OOM path
    class POLICY judge
    class NULL err
```

图 4 一次高阶分配从快路径到 OOM 的失败阶梯。从上图不难看出，`page allocation failure` 只是病程的终点，前面每一行回收、紧缩与水位日志才是病因，排障时应当顺着这条阶梯倒着看。

## 碎片、水位与观测：怎么判断物理内存出了什么问题

讲完机制，我们终于可以把视角切回运维现场：面对一台出现「明明还有空闲内存，却申请不到连续内存」的机器，你要做的不是立刻重启，而是从几个固定的观测入口里读出碎片、水位与对象库存的真实状态。

第一个入口是 `/proc/buddyinfo`，它按 Node 与 Zone 分行输出每个 order 的空闲块数量，每行有 11 列，对应 order 0 到 10。

```bash
$ cat /proc/buddyinfo
Node 0, zone      DMA      0      0      0      1      2      1      1      0      1      1      3
Node 0, zone    DMA32   2442   1312    872    513    285    162     89     43     22     13    204
Node 0, zone   Normal  19385  12460   5973   2821   1275    591    276    137     67     38   1234
```

读法的关键在于右端，order 8、9、10 对应的就是 1MB、2MB、4MB 的连续内存存量，上面这台机器的 Normal 区还有 38 个 order=9 块与 1234 个 order=10 块，状态算健康；如果左端堆积如山而右端趋近于零，说明空闲页总量也许不少，但连续块已经枯竭，大页与 DMA 缓冲会最先受到影响。

第二个入口是 `/proc/pagetypeinfo`，它把每个 order 再按迁移类型拆开，还给出各类型页块的数量，用来区分「可移动页也能凑出大块」与「不可移动页把连续区钉死了」这两种截然不同的局面。

```bash
$ awk '/Number of blocks type/{flag=1} flag' /proc/pagetypeinfo | head -6
Number of blocks type     Unmovable   Reclaimable     Movable      Reserve         CMA    Isolate
Node    0, zone      DMA           3             1           0            0           0          0
Node    0, zone    DMA32         144            89        1024           20           0          0
Node    0, zone   Normal        1120           310        2100           40         128          0
```

如果 Unmovable 页块数量很大而 Movable 的 order 高位接近零，紧缩能动员的页就不多；如果各类型都碎在低阶，那就需要从分配模式或者开机预留上找原因，单靠一次 `echo 3 > /proc/sys/vm/drop_caches` 解决不了物理连续性问题。

第三个入口是 `/proc/zoneinfo` 与 `/proc/vmstat`，前者给你每个 Zone 的 `min`、`low`、`high` 水位和剩余页数，后者给你分配、回收与紧缩的累计计数，两者放在一起才能判断失败到底卡在水位还是卡在碎片。

调整水位常用的两个旋钮是 `vm.min_free_kbytes` 与 `vm.watermark_scale_factor`，前者抬高所有 Zone 的 `min` 基准，后者缩放 `low` 与 `high` 相对 `min` 的距离；把它们调得过大等于人为减少可用内存，调得过小又会让后台回收来不及启动，最终表现为直接回收比例上升和分配抖动。

```bash
$ grep -E '^(pgalloc|pgfree|pgscan|pgsteal|compact_)' /proc/vmstat | head -14
pgalloc_dma 0
pgalloc_dma32 184321
pgalloc_normal 9923412
pgalloc_movable 0
pgfree 8142291
pgsteal_kswapd 182341
pgsteal_direct 9241
compact_stall 4182
compact_fail 231
compact_success 3951
```

`compact_stall` 表示分配路径因为等待紧缩而同步停顿的次数，这个数字持续增长说明业务正在为碎片买单；`compact_fail` 的比例高，则说明迁移可移动页也无法腾出目标 order 的连续块，此时要么降低分配 order，要么提前预留大页或启用 CMA。

内存紧缩（Compaction）做的事情是把可移动页迁到 Zone 的一端，把另一端的空闲页拼成大块，它需要扫描、迁移与更新页表，代价是 CPU 和内存带宽；`kcompactd` 负责异步规整，分配路径只在必要时同步等待，`/proc/sys/vm/compaction_proactiveness` 让内核在后台提前整理，避免碎片积累到无法收拾。

CMA（Contiguous Memory Allocator）走的是另一条路，它在启动时预留一段专门区域，平时允许可移动页借用，需要连续内存时再把借用的页迁走，`/proc/meminfo` 里的 `CmaTotal` 与 `CmaFree` 显示这块预留区的总量与可用量，设备驱动申请大块 DMA 缓冲时往往依赖它。

```bash
$ grep -E '^(CmaTotal|CmaFree|HugePages_Total|HugePages_Free|HugePages_Rsvd):' /proc/meminfo
CmaTotal:         262144 kB
CmaFree:          131072 kB
HugePages_Total:       0
HugePages_Free:        0
HugePages_Rsvd:        0
```

如果系统需要稳定的大页，正确的做法是在开机时通过 `vm.nr_hugepages` 或 `default_hugepagesz` 预留，等到内存已经碎了之后再临时申请，成功率取决于当时的碎片状态，具体的大页取舍我在 [[Linux/内存管理/07 大页内存 HugePage：TLB Miss的终极解法|大页内存]] 那一篇里详细讲过。

第四个入口是对象层的 `slabtop` 与 `/proc/slabinfo`，它们回答的不是连续内存够不够，而是内核对象库存有没有异常膨胀，从而反过来挤占伙伴系统的可用页。

判断 Slab 是否异常，不能只看 `dentry` 或 `inode_cache` 的绝对值，而要看两个时间点的增量与 `ACTIVE` 和 `OBJS` 的比例：文件元数据缓存随访问量增长是正常现象，某个自定义缓存持续增长、活跃对象数长期接近总数，才更像缓存没有释放或者对象泄漏。

```bash
$ head -6 /proc/slabinfo
slabinfo - version: 2.1
# name            <active_objs> <num_objs> <objsize> <objperslab> <pagesperslab>
dentry             32000  32760    192   42    2
inode_cache         8000   8190    600   26    4
kmalloc-2k           576    576   2048   16    8
```

`/proc/slabinfo` 比 `slabtop` 更适合做时间序列采集，`active_objs` 接近 `num_objs` 说明对象槽几乎没有余量，而 `num_objs` 持续增长则说明这一类对象的总库存正在扩张；把 `objperslab` 与 `pagesperslab` 相乘就能核对每个 slab 占用的页数是否与 `slabtop` 的 `CACHE SIZE` 对得上。

内核态的内存泄漏可以用 `kmemleak` 追分配栈，`/sys/kernel/debug/kmemleak` 配合 `CONFIG_DEBUG_KMEMLEAK` 能在标记扫描之后列出可疑对象；生产环境里更常见的做法是接受 Slab 的可回收部分，把精力放在不可回收的 `kmalloc-*`、连接相关缓存与驱动私有缓存上。

还有一个经常被误用的动作是清理缓存，`echo 2 > /proc/sys/vm/drop_caches` 可以释放可回收 Slab，`echo 3` 会连干净页缓存一起清掉，但它需要 root 权限、只对干净页有效，清理之后整台机器要重新冷启动缓存，延迟会在接下来一段时间里明显抬升。

NUMA 机器上还要多看一层，`numastat -m` 可以按节点看内存分配与命中情况，`/sys/devices/system/node/node*/meminfo` 则给出每个节点的水位，当本地节点连续块不足时，内核会先去别的节点借，或者按 `vm.zone_reclaim_mode` 的配置先回收本地节点自己的页。

`zone_reclaim_mode` 没有普适答案：取 0 表示本地不足就直接跨节点借内存，适合缓存敏感、跨节点带宽充裕的机器；取 1 表示优先回收本节点的页再考虑跨节点，适合数据库这类对本地性要求高的负载，代价是回收更频繁、延迟更高。

NUMA 侧的进程绑定可以用 `numactl --membind=0` 强制只从某个节点分配，也可以用 `--preferred=0` 表示尽量本地、必要时跨节点，前者适合内存充足且对延迟敏感的服务，后者适合允许借用远端内存的通用负载；绑定错了节点，跨节点访问延迟会直接写进应用的 P99。

把这些观测入口串成一条可执行的排查链，遇到高阶分配失败或者大页申请失败时可以按下面的顺序往下走。

```bash
# 1. 看总量与连续块分布：高 order 是否枯竭，集中在哪个 Node 与 Zone
cat /proc/buddyinfo

# 2. 看迁移类型：是不可移动页钉住了连续区，还是各类型都碎了
head -16 /proc/pagetypeinfo

# 3. 看水位与紧缩：是否已经在同步等待紧缩
grep -E '^(min|low|high|pages free)' /proc/zoneinfo
grep -E 'compact_stall|compact_fail|compact_success' /proc/vmstat

# 4. 看对象层：Slab 是否异常膨胀
slabtop -o | head -10

# 5. 看 NUMA 与预留：节点分布、CMA 与大页库存
numastat -m
grep -E 'Cma|HugePages' /proc/meminfo
```

最后把这一章最常见的误判收拢成一份清单，它们有一个共同点，就是把某一层的现象当成了整条路径的结论。

- 把空闲内存总量当成连续内存充足，忽略了 `buddyinfo` 右端的 order 分布。
- 把 `slabtop` 里 `dentry` 或 `inode_cache` 很大当成泄漏，忽略了可回收对象缓存的设计意图。
- 把 `vmalloc` 当成 `kmalloc` 的通用替代，忽略了页表翻译与 TLB 压力。
- 把 `GFP_ATOMIC` 返回 NULL 当成小概率事件，忽略了内存紧张瞬间的必然性。
- 把「内存大就不会碎」当经验，忽略了碎片与运行时长、分配模式相关。
- 把重启当作碎片问题的修复手段，忽略了预留、CMA 与规整才是可持续的方案。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    Q["高阶分配失败或大页申请失败"] --> B1["/proc/buddyinfo：看高 order 与 Zone"]
    B1 -->|"高 order 充足"| WATER["/proc/zoneinfo：看 min、low、high 水位"]
    B1 -->|"高 order 枯竭"| TYPE["/proc/pagetypeinfo：看迁移类型与页块"]
    TYPE -->|"可移动页充足"| COMP["/proc/vmstat：compact_stall 与 compact_fail"]
    TYPE -->|"不可移动页钉死"| PLAN["考虑降低 order、开机预留或 CMA"]
    COMP -->|"失败率高"| PLAN
    COMP -->|"成功但慢"| TUNE["调整 compaction_proactiveness 与分配策略"]
    WATER -->|"水位持续低于 min"| RECLAIM["查回收与内存压力，必要时扩容"]
    WATER -->|"水位正常"| SLAB["slabtop：检查对象缓存膨胀"]
    SLAB -->|"存在异常缓存"| LEAK["按缓存名追踪分配栈"]
    SLAB -->|"对象层正常"| NUMA["numastat：检查跨节点分布"]

    classDef q fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef obs fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef act fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class Q q
    class B1,WATER,TYPE,COMP,SLAB,NUMA obs
    class PLAN,TUNE,RECLAIM,LEAK act
```

图 5 物理内存问题的观测与处置路径。如上图所示，先看连续块分布与水位，再看迁移类型和紧缩，最后才检查对象缓存与 NUMA 分布，顺序反过来就会把「碎片」误判成「内存不够」或者「泄漏」。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 物理内存管理的两层结构，以及它们背后的设计取舍。我们先从 `struct page` 这本户口本出发，算清了登记制度的固定税，也看到了 Node 与 Zone 如何把 NUMA 和硬件寻址限制翻译成管理结构；接着走进伙伴系统，理解了 2 的幂与异或伙伴如何让碎片保持可逆，迁移类型、pageblock 与紧缩如何把可逆性变成现实，per-CPU 页池与水位线又如何截住高频分配和回收节奏；然后来到 Slab 与 SLUB，看到对象缓存如何同时解决内部碎片与初始化成本，以及 per-CPU 活跃 slab、无锁快路径、freelist 加固与尺寸分档如何把分配延迟压到纳秒级；最后我们用三套接口、GFP 标志、失败阶梯和一组观测入口，把物理内存问题落回到可以排查、可以度量的工程现场。

**物理内存分配的分层，本质上是把外部碎片、内部碎片和多核争用三个独立问题隔离到各自能解决的那一层里。** 伙伴系统只承诺「给几页连续内存」，Slab 只承诺「给一个对象」，per-CPU 缓存只承诺「把高频请求留在本地」，接口越简单，层与层之间的复杂度就越可控。

这套结构也有它的边界与代价：伙伴系统的 4KB 粒度与 2 的幂取整制造了内部碎片，长时间运行后的高阶分配失败靠紧缩也只能缓解，Slab 的可回收库存会在大文件或高进程数场景下推高常驻内存，安全加固与性能之间也始终需要部署者做取舍。

**虚拟页的承诺与物理页的库存，最终都要在缺页异常这个入口上完成交接。**

接下来，虚拟页的承诺与物理页的库存都已经摆在了桌面上，让两者真正相遇的就是缺页异常：一次访存如何变成硬件异常，内核如何完成合法性审查与分诊，匿名页、文件页、写时复制与 Swap 四条路径又各自付出什么代价，我将在 [[Linux/内存管理/03 缺页异常：一次内存访问的完整旅程|缺页异常：一次内存访问的完整旅程]] 那一篇里带你走完整个现场。

## 参考资料

1. Jeff Bonwick. The Slab Allocator: An Object-Caching Kernel Memory Allocator. USENIX Summer 1994 Technical Conference, 1994.
2. Jeff Bonwick, Jonathan Adams. Magazines and Vmem: Extending the Slab Allocator to Many CPUs and Arbitrary Resources. USENIX Annual Technical Conference, 2001.
3. Donald E. Knuth. The Art of Computer Programming, Volume 1: Fundamental Algorithms. Addison-Wesley, 1968.
4. Mel Gorman. Understanding the Linux Virtual Memory Manager. Prentice Hall, 2004: https://www.kernel.org/doc/gorman/
5. Christoph Lameter. SLUB: The Unqueued Allocator. Linux Symposium, 2007.
6. Robert Love. Linux Kernel Development, 3rd Edition, Chapter 12: Memory Management. Addison-Wesley, 2010.
7. Linux Kernel Documentation. Memory Management Concepts 与 sysctl/vm: https://docs.kernel.org/admin-guide/mm/concepts.html 与 https://docs.kernel.org/admin-guide/sysctl/vm.html
8. Linux Kernel Source. `mm/page_alloc.c`、`mm/slub.c`、`mm/compaction.c`、`mm/vmalloc.c`、`include/linux/mmzone.h`、`include/linux/slab.h`: https://github.com/torvalds/linux
