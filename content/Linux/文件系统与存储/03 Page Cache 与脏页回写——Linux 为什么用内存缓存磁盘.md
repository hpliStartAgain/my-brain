---
title: "03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘"
date: 2026-12-21
tags: [Linux, 内存管理, 文件系统, 性能优化]
keywords: [Page Cache, address_space, XArray, folio, dirty page, writeback, flusher, fsync, fdatasync, O_DIRECT, cachestat, dirty_ratio, BDI]
aliases: [Page Cache 与脏页回写, 页缓存, 文件缓存]
---

# 03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘

**摘要：**

在前面的文章里，我们沿着 `open()` 到磁盘扇区走完了文件系统的分层，也拆开了 VFS 的超级块、inode、dentry 与 file 这四个内存对象，唯独文件内容在内存里的那一层还没有被正面打开。你在服务器上敲下 `free -h` 时看到的 `buff/cache` 常常占掉绝大部分内存，你在代码里写下一句 `write()` 并拿到返回值时以为数据已经落盘，这两件事背后其实是同一个机制：Page Cache 与脏页回写。本文沿着读、写、持久化三条线索展开，先算清存储层级之间五个数量级的延迟差距，再拆开 `address_space`、XArray 与 folio 如何把文件内容接管进内存，接着走完读路径、预读、写路径、脏页阈值、flusher 线程与 `writeback_control` 的完整链条，然后把 `fsync` 的承诺拆成五个签收点并逐一点出失守的位置，最后落到 `O_DIRECT`、`mmap`、零拷贝的边界以及 `free`、`cachestat`、`vmtouch` 这些观测与治理工具上。文章同时解释了缓存清理、脏页水位与设备写缓存这些工程边界，以及为什么同一批内存账在容器与宿主机上会有不同口径。读完之后，你应当能够回答两个问题：Linux 为什么敢把写操作做成异步的，以及当你需要清理缓存或者确保数据落盘时，应该看哪一层、信哪一句承诺。

## 从一次 read() 说起：为什么必须有 Page Cache

在前一篇文章中，我为你详细讲解了 VFS 的超级块、inode、dentry 与 file 四个内存对象，也说明了路径解析、权限检查与真正的磁盘 I/O 之间还隔着好几层，而今天这篇文章，我们就从最普通的一次文件读取开始，看一看内核究竟把文件内容放在了哪里。

假设你在一台运行了很久的服务器上敲下 `free -h`，大概率会看到类似下面这样的输出。

```bash
$ free -h
               total        used        free      shared  buff/cache   available
Mem:           125Gi       8.2Gi       1.1Gi       0.4Gi       116Gi       116Gi
Swap:          4.0Gi          0B       4.0Gi
```

很多人第一次看到 `buff/cache` 这一列占掉 116Gi 都会紧张一下，以为内存被什么程序吃光了，但你把目光挪到最后一列 `available`，看到的同样是 116Gi，这就说明这些内存并不是被谁占着不放，而是内核拿空闲内存缓存了磁盘上的文件内容。

**Page Cache 的全部理由，就藏在存储层级的延迟差距里。** 内存访问通常在 100 纳秒这个量级，一块 NVMe SSD 的一次 I/O 在 100 微秒左右，SATA SSD 大概在 500 微秒，而机械硬盘的随机读写动辄要几毫秒到十毫秒，比内存慢了五个数量级。

这意味着只要同一块磁盘数据会被读取第二次，把它留在内存里就是一笔稳赚不赔的生意，而代码段被反复加载、配置文件被反复读取、数据库的热点页被反复查询、日志文件被顺序扫描，这些全都是「第二次访问」的典型场景。

Page Cache 做的就是这门生意：它把文件内容按页缓存在内存里，第一次读从磁盘取，此后的命中直接从内存返回，而只要应用还需要内存，其中的干净页随时可以被回收让路。

这里有个细节需要先厘清：`Cached` 里装的不只是某个文件的正文数据，一个完整的缓存版图至少还包含块层元数据、dentry 与 inode 等 slab 缓存，以及 tmpfs 与共享内存页，前两类记在 `Cached` 里，第三类记在 `SReclaimable` 里，第四类混在 `Cached` 的 `Shmem` 分项中；诊断时如果把它们混为一谈，你就很难解释为什么缓存很高却在磁盘上找不到对应文件。

那么，一次普通的 `read()` 究竟是怎么走到缓存页上的呢？它的主干道可以分成三段：先拿文件偏移算出页号并去地址空间里查这一页在不在缓存中，命中就直接把页内容拷贝到用户缓冲区，未命中就向伙伴系统申请物理页、交给具体文件系统从磁盘读入，挂回缓存树之后再拷贝返回。

把这条主干道写成简化后的伪代码，三段旅程就很清楚了。

```c
/* mm/filemap.c，大幅简化示意，仅保留主干 */
ssize_t generic_file_read_iter(struct kiocb *iocb, struct iov_iter *to)
{
    struct address_space *mapping = iocb->ki_filp->f_mapping;
    pgoff_t index = iocb->ki_pos >> PAGE_SHIFT;     /* 第一段：偏移换算页号 */

    folio = filemap_get_folio(mapping, index);      /* 查页缓存索引 */
    if (IS_ERR(folio)) {
        /* 未命中：分配 folio，调用 a_ops->read_folio 从磁盘读入 */
        folio = filemap_alloc_folio(mapping_gfp_mask(mapping), 0);
        folio->mapping = mapping;
        folio->index = index;
        mapping->a_ops->read_folio(iocb->ki_filp, folio);
        page_cache_sync_ra(&iocb->ki_filp->f_ra, index); /* 顺手预读后续页 */
    }
    copied = copy_folio_to_iter(folio, offset, to); /* 命中：拷给用户缓冲区 */
    folio_put(folio);                               /* 释放本次引用 */
    return copied;
}
```

上面这段代码省略了锁、错误处理与多页循环，但保留了用文件偏移除以页大小得到页号再查 `address_space` 的第一段、未命中时调用文件系统注册回调把页读进来的第二段，以及把页内容拷贝到用户空间或者像 `mmap` 那样映射进进程页表的第三段。

**这也就意味着，Page Cache 并不是挂在文件系统外面的一层外挂缓存，而是文件内容在内存中的正式居所。** 无论你走的是 `read()`、`write()`、`mmap()` 还是 `sendfile()`，只要目标是一个普通文件，数据最终都要经过这批页。

讲到「地址空间」，就不得不把 Page Cache 的组织结构翻出来看一看了：每一个被缓存的文件都有一个对应的 `address_space`，它挂在 inode 的 `i_mapping` 指针上，相当于这个文件在页缓存里的账本。

```c
/* include/linux/fs.h，节选简化 */
struct address_space {
    struct inode        *host;          /* 这本账属于哪个文件 */
    struct xarray       i_pages;        /* 页号到 folio 的索引 */
    gfp_t               gfp_mask;       /* 分配缓存页时用的标志 */
    unsigned long       nrpages;        /* 当前缓存了多少页 */
    pgoff_t             writeback_index;/* 上次回写停在哪里 */
    const struct address_space_operations *a_ops; /* 文件系统回调表 */
};
```

账本最核心的字段是 `i_pages`，它是一棵以文件内页号为键、以物理页（现在统一抽象为 folio）为值的索引树，早期内核用的是基数树（Radix Tree），从 4.20 开始换成了接口更现代的 XArray；你读写文件时，内核第一件事就是拿页号到这棵树里查一下，命中就省掉一次磁盘 I/O。

`a_ops` 这张回调表则是 Page Cache 与具体文件系统之间的合同：缓存层并不认识 ext4 或者 XFS，它只会按照约定调用 `read_folio`、`readahead`、`writepages`、`dirty_folio` 这些方法，至于这一页该从磁盘的哪个块读、写到哪个 extent 去，那是文件系统自己的事情，而所有文件系统实现同一张表，缓存层就能用一套代码服务所有文件系统。

这种接口化设计，是 VFS 能统一几十种文件系统的根本原因。

说到 folio，这里还需要额外解释一句：早期的内核以 `struct page` 为基本单位，一页固定是 4KB，随着大页缓存与批量处理的需求出现，内核从 5.16 开始逐步用 folio 来表示「一个或多个物理连续的页」，把大量按页循环的接口改成了按 folio 操作。

你在阅读 6.x 的源码时看到 `read_folio`、`dirty_folio` 这些名字，不要把它们当成新概念，它们只是把原来的单页接口升级成了可以一次处理一片的形态，而不同文件系统对大 folio 的支持程度随内核版本变化，做源码分析或者调优时要以目标机器的内核版本为准。

理解了账本，我们再回头看一段历史，就能明白今天的结构为什么长成这样：在 Linux 2.4 之前，内核里其实同时存在两套缓存，一套是缓存文件映射内容的 page cache，另一套是以 buffer head 为单位缓存裸块数据的 buffer cache，两套缓存各存一份可能互相矛盾的数据副本，同步逻辑成了内核里长期的 bug 温床。

到了 2.4 内核（2001 年前后），社区把这两套缓存合并了：块设备的块数据也统一放进页缓存，buffer head 降级成页内的块映射辅助结构，一次合并之后，文件内容与裸块数据只有一份事实来源，一致性的成本才从「两套账对账」降回了「一套账记账」。

合并之后的缓存页，会随着读写活动的推进在三种身份之间流转，它们分别是与磁盘内容一致的干净页、被写入修改过但还没落盘的脏页，以及正在被回写线程写往磁盘的回写中页。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    N["不在缓存（数据只在磁盘）"] -->|"读入缺页"| C["干净页（与磁盘一致）"]
    N -->|"写入新页"| D["脏页（PG_dirty）"]
    C -->|"write 改写"| D
    D -->|"flusher / fsync / 回收触发"| W["回写中（PG_writeback）"]
    W -->|"写盘完成"| C
    C -->|"回收时直接丢弃"| N
    D -->|"回写完成后才能丢弃"| N

    classDef disk fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef clean fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef dirty fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef wb fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class N disk
    class C clean
    class D dirty
    class W wb
```

如上图所示，这三种身份对应的回收代价完全不在一个数量级上：丢弃一个干净页时，内核只需要把它从索引树里摘掉、把页帧还给伙伴系统，全程是纳秒级的内存操作，而丢弃一个脏页要先把它写回磁盘再等设备确认，起步就是毫秒级。

**同一块内存，是否含污带脏，回收成本相差六个数量级，这就是回写机制所有复杂度的根源。** 后面你会看到，无论是脏页水位、后台 flusher 线程还是内存回收时的同步写回，本质上都是在为「让回收尽量碰到干净页」服务。

这些状态在页的标志位上也有对应的名字：`PG_uptodate` 表示内容已经读完整可以用了，`PG_dirty` 表示内容新于磁盘，`PG_writeback` 表示正在回写中，`PG_locked` 表示这一页正被某个操作独占，用户态看不到这些位，但你在 `/proc/meminfo` 里读到的 `Dirty` 和 `Writeback` 就是它们在外面的投影。

读路径上还有一个绕不开的优化，那就是预读：一次只读一页，顺序访问就会反复踩磁盘，一次读太多，随机访问又会浪费带宽，所以 Linux 给每个文件维护了一个自适应窗口，本次访问紧贴上次结束位置时把窗口指数放大，请求跳到别处时把窗口缩回来。

预读窗口有三个行为细节值得记住：扩张是指数级的，连续命中的顺序流让窗口从几页起步快速翻倍，几轮访问就能摸清你的模式；窗口有记忆，同一个文件连续两次按窗口读，第二次会按当前窗口放大后再发预读；异步优先，只有当前请求的页未命中时才同步等待，窗口内的后续页尽量挂在后台陆续读入。

这个窗口的上限通常由块设备的 `read_ahead_kb` 控制，默认是 128KB，也就是一次预读 32 个页；假设你以 4KB 步长顺序读取一个 1GB 的文件，关闭预读意味着大约 26 万次独立的 I/O 提交，打开 128KB 窗口之后提交次数会被压缩到八千次左右，而且大部分读请求可以挂在后台异步完成。

预读的效果可以直接从几个观测入口看出来。

```bash
$ cat /sys/block/sda/queue/read_ahead_kb
128

$ sar -B 2 5 | head -8
Linux 6.6.0 (node-1)   12/21/2026  _x86_64_      (16 CPU)

14:02:11  pgpgin/s pgpgout/s   fault/s  majflt/s  pgfree/s pgscank/s pgscand/s pgsteal/s    %vmeff
14:02:13   512.00    128.00   1024.00     0.00   512.00     0.00     0.00     0.00      0.00
```

上面输出里 `majflt/s` 是每秒发生的主缺页次数，也就是需要真正访问磁盘才能补齐的缺页，顺序读一个已经预热的文件时这个数字应该接近于零，而如果它一直居高不下、同时磁盘读吞吐又上不去，往往说明预读窗口与访问模式错配，或者数据集本身就是随机访问。

在这里你可能会问：既然 `mmap` 也能读文件，它和 `read()` 谁更快呢？其实两者在缓存层走的是同一条路，最终都落在同一批物理页上，区别只在最后一站——`read()` 会把页内容拷贝一份到用户缓冲区，`mmap` 则是把页映射进进程页表，让用户代码直接访问。

对于顺序批量读取（拷贝文件、扫描日志），`read()` 更合适，因为拷贝成本被大块读写摊薄之后可以忽略，还省掉了缺页异常和页表管理的固定开销；对于随机访问大文件的稀疏位置（数据库页、索引探测），`mmap` 免掉的那次拷贝收益更大，而且天然与文件共享同一批缓存页。

不过这里有一个容易忽略的边界：`mmap` 读过或写过的页同样属于 Page Cache，`MAP_SHARED` 写入产生的脏页还必须在合适的时机通过 `msync()` 或者 `fsync()` 刷下去，关于映射页与缺页异常的完整机制，你可以回看 [[Linux/内存管理/03 缺页异常：一次内存访问的完整旅程|缺页异常]] 那一篇。

## 写缓存即返回：Linux 最激进的一次交易

读路径其实还算好理解，写路径才真正体现胆识：Linux 的文件写入采用的是 write-back（写回）模式，也就是 `write()` 系统调用把数据拷贝进缓存页、把页标记为脏之后，立刻向应用返回成功。

此时数据只在内存里，磁盘上还是旧内容，真正的落盘由内核的回写机制异步完成，可能发生在几百毫秒之后，也可能拖到几十秒之后，**对应用来说，`write()` 返回只代表「内核收到了」，不代表「数据已经落盘」。**

先算这笔交易的收益：写磁盘的同步等待从写路径上整体消失了，应用的写入延迟被压到内存拷贝的水平，多个写操作可以在缓存页里合并成批量 I/O，同一页被反复改写很多时候只需要落盘最后一次。

合并的收益值得用一个场景算清楚：假设有一个计数器被每秒改写十万次，每次只改 8 个字节，如果没有写回机制，这意味着每秒十万次磁盘写请求，任何磁盘都扛不住。

有了 write-back 之后，这十万次改写落在同一块缓存页上，最终只需要把这一页的最终状态写一次磁盘，**写回机制真正厉害的地方不只是「推迟」，而是把大量写操作在内存里合并与抵消掉了**，磁盘看到的写压力和应用程序发出的写压力之间，隔着一个巨大的衰减器。

再算风险，这笔交易的另一半就摆在眼前：`write()` 返回之后到数据真正落盘之前，存在一个不可控的时间窗口，如果在这个窗口内断电或者宕机，你刚才写进去的数据就会丢失，重启之后文件内容会回到旧版本。

这并不是内核的缺陷，而是它主动做出的取舍，工程上正确的姿势不是抱怨这个窗口的存在，而是掌握两件事：知道窗口有多大，以及知道哪些数据必须跳过这个窗口，前者对应下面的脏页参数，后者对应下一章的 `fsync` 家族。

那么，内核手里的脏页究竟是怎么被收集、被写到磁盘上去的呢？我们先从写路径的第一步说起：当 `write()` 把数据拷贝进缓存页之后，会调用 `a_ops` 上的 `dirty_folio` 回调把页标脏，同时把这个 inode 挂进对应 BDI 的脏 inode 链表里。

```c
/* 简化示意：把 inode 挂进回写线程的视野 */
static void mark_dirty(struct inode *inode)
{
    inode->dirtied_when = jiffies;   /* 记录变脏时间，供年龄判断使用 */
    inode_io_list_move_locked(inode, inode->i_wb, &inode->i_wb->b_dirty);
}
```

上面这段代码里有两点值得注意：第一，脏页不是散落在全局链表里，而是按 inode 挂着，回写线程一次取一批 inode、对每个 inode 调用一次 `writepages`，从而能按文件批量合并；第二，inode 会记录 `dirtied_when`，这个时间戳就是后面 `dirty_expire_centisecs` 判断「这页是不是太老了」的依据。

具体到 ext4 与 XFS 这样的块级文件系统，`dirty_folio` 可以只把被改动的块标脏，整页写入则直接以 folio 为单位标记，这样做的目的只有一个：让回写时能尽量按连续范围合并，减少零碎的小 I/O。

脏页当然不能无限堆积，内核用四个参数组成了一套「到期即办」的机制，这四个参数都在 `/proc/sys/vm/` 下，默认值如下。

```bash
$ sysctl vm.dirty_background_ratio vm.dirty_ratio \
         vm.dirty_expire_centisecs vm.dirty_writeback_centisecs
vm.dirty_background_ratio = 10
vm.dirty_ratio = 20
vm.dirty_expire_centisecs = 3000
vm.dirty_writeback_centisecs = 500
```

前两个参数管库存量：脏页占总内存的比例超过 10% 时，后台 flusher 开始异步回写，写进程不受影响；超过 20% 时，正在写数据的进程会在 `balance_dirty_pages()` 里被节流甚至阻塞。

后两个参数管新鲜度：flusher 每 5 秒巡逻一次，把年龄超过 30 秒的脏页写出去；把默认值连成时间线，一个页从变脏到落盘大致是第 0 秒 `write()` 返回，最多 5 秒后被巡逻发现，满 30 秒后进入回写队列，加上写回本身的耗时，断电窗口的上界由此确定。

**四个参数里最容易被误读的是两个比例参数，因为它们的作用对象并不是「内存够不够用」，而是「落盘速度跟不跟得上」。** 在 512GB 内存的机器上，20% 意味着上百 GB 的脏页额度，一块普通 NVMe 把这么多脏页全部写完可能需要几十秒，在这几十秒里脏页会源源不断地堆积，最终所有写操作都会在硬性水位前排队。

这也是为什么大内存机器的常规做法是把比例参数换成绝对值参数：`vm.dirty_background_bytes` 与 `vm.dirty_bytes` 一旦设为非零就会覆盖对应的 ratio 参数，把脏页额度钉在「一块盘几十秒内能落完」的量级，比让它跟着内存容量线性膨胀要安全得多。

你还需要记住的一点是，两个阈值对写进程的作用并不对称：后台水位只负责唤醒 flusher 线程，它不阻塞任何写操作，真正让写进程卡住的只有硬性水位。

从 3.2 内核之后，这种阻塞不是撞线才突然发生的一刀切，而是根据超出阈值的比例计算睡眠时长，越接近硬线睡得越久，生产上那种「磁盘一抖，所有写入服务的延迟一起抬升」的现象，多半就是这套节流机制在工作。

设备级还有一层额度分配：`/sys/class/bdi/<dev>/max_ratio` 限制某块设备最多占多少全局脏页比例，`min_ratio` 给它保底份额，`strict_limit` 让该设备严格按自己的限额执行，多盘混布时一块慢机械盘如果没有任何约束，就可能把全局脏页额度吃到接近硬线，连带快盘上的写入一起被节流。

回写还有一笔隐性成本，那就是写放大：一个 4KB 的脏页可能只改了其中几十个字节，但因为回写以页或者 extent 为单位，整页都要重新落盘，如果文件系统还带日志，元数据还要再写一遍，这就是为什么大量小随机写在没有合并的情况下会把磁盘 IOPS 打满。

脏页除了被定时器扫到，还有一条出路：内存回收路径也会被脏页逼着做同步回写，当系统内存吃紧时，回收器碰到脏页不能像丢弃干净页那样直接放手，只能调用带同步标志的 `writepages` 把这一批页写出去再释放，具体的内存回收过程，我在 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]] 那一篇里已经详细讲过。

那么，谁在执行这些回写动作呢？这个角色在 Linux 历史上换过三代，而每一次更替都对应着一个具体的规模瓶颈。

最早是 `bdflush` 和 `kupdate` 两个内核线程分工，一个负责按周期扫描脏页，另一个负责批量提交给块层，这套设计在单盘、小内存的年代够用；到了 2.4 时代，社区把它们合并成一组全局的 `pdflush` 线程，按需增减。

`pdflush` 解决了单线程的吞吐上限，却留下了一个更麻烦的问题：线程池是全局共享的，一块慢盘上积压的脏页会让整个池子陪着排队，快盘的回写节奏被最慢的设备定义；2.6.32（2009 年底）的 writeback 重构终于动了手术，让每个块设备（Backing Device，BDI）拥有自己的一组 flusher 线程，慢盘只拖累自己。

到了 4.2 内核（2015 年），这套分片又往下走了一层，加入了按 memcg 计账的 writeback，让容器的脏页按容器自己的配额触发回写。

现在你就能在进程列表和 sysfs 里直接看到这些执行者了。

```bash
$ ps -eo pid,comm | grep -E 'flush-|kworker.*flush'
    312 flush-8:0
   1421 kworker/u8:1-flush-259:0

$ cat /sys/class/bdi/8:0/max_ratio
100

$ cat /sys/block/sda/queue/write_cache
write back
```

上面输出里的 `flush-8:0` 是 8:0 这块设备的回写线程，`kworker/u8:1-flush-259:0` 则是 259:0 设备在较新内核里的形态，`/sys/class/bdi/8:0/max_ratio` 限制这块设备最多能占全局脏页额度的比例（100 表示不额外限制），而 `/sys/block/sda/queue/write_cache` 则告诉我们这块设备报告自己有易失写缓存，这一点在下一章讲 `fsync` 时会再一次出现。

回写线程真正干活时，走的是 `address_space_operations` 里的 `writepages` 回调，第二个参数 `writeback_control` 决定了这一次回写的意图。

```c
struct writeback_control {
    enum writeback_sync_modes sync_mode; /* WB_SYNC_NONE 或 WB_SYNC_ALL */
    long nr_to_write;                   /* 本次最多写多少页 */
    loff_t range_start;                 /* 只回写文件的某段 */
    loff_t range_end;
    unsigned for_kupdate:1;             /* 只处理超过年龄上限的脏页 */
    unsigned for_background:1;          /* 由后台水位触发 */
    unsigned for_reclaim:1;             /* 由内存回收触发 */
    unsigned range_cyclic:1;            /* 从上次停下的位置继续扫 */
};
```

这些字段里最需要分清的是 `sync_mode`：后台 flusher 用的是 `WB_SYNC_NONE`，它允许跳过正在回写的页、也允许写一部分就收工，而 `fsync` 和内存回收用的是 `WB_SYNC_ALL`，要求调用返回时范围内所有在此刻之前变脏的页都完成了回写。

也就是说，看到回写线程「跑完了一轮」并不等于数据已经全部落盘，它只承诺尽力往前推，**只有走 `WB_SYNC_ALL` 的同步路径，才会给你「这一批已经写完」的确定答复。**

在具体文件系统这一侧，回写的价值不止在于「把页写出去」，更在于「把能合并的页合并之后再写出去」：ext4 依赖 extent 状态树把逻辑相邻的脏页合并成大块请求，XFS 则通过 iomap 直接在 extent 粒度上生成 bio，两者的目标都是让一次提交尽量覆盖连续的大段数据，减少写放大与寻道次数。

这也解释了一个常见的调优误区：把 `dirty_expire_centisecs` 调得很小，看起来数据更新鲜，实际上会让回写更碎、合并机会更少，写入吞吐反而下降，参数之间始终是在「数据新鲜度」与「合并效率」之间做交换。

传统接口里还有一个 `writepage` 回调，它最初供内存回收逐页调用，但问题是这个调用发生在回收栈上，栈空间紧张，又不能随意分配内存或者长时间休眠，早期文件系统在这里踩过不少递归回收与栈溢出的坑。

后来回收路径改成调用带 `WB_SYNC_ALL` 的 `writepages` 一次处理一批页，`writepage` 就只剩下老文件系统的兼容位了；这段历史留下一条对应用有意义的结论：脏页的落盘时机并不只是由定时器决定，内存压力大时回收路径会提前把它们刷出去，应用不能把「大约 30 秒后落盘」当成可靠的前提。

把回写的整条链路和它对外承诺的边界放在一张图上，你会更容易记住每个环节的位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["应用 write() 返回"] --> B["页缓存：数据已拷贝、页标脏"]
    B --> C["回写线程：writepages 生成 bio"]
    C --> D["块层队列与调度"]
    D --> E["设备易失写缓存"]
    E -->|"FLUSH / FUA"| F["持久介质：盘片或闪存"]
    B -.->|"fsync 覆盖数据页 + inode 元数据"| F
    A -.->|"此窗口内掉电仍会丢"| B

    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef cache fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef disk fill:#ff79c6,stroke:#ff79c6,color:#282a36
    class A app
    class B,C,D cache
    class E,F disk
```

从上图不难看出，数据从应用写进内存到真正落到介质上，中间隔着页缓存、块层队列和设备写缓存好几道关，每一道关都有自己的承诺强度，而我们平时说的「数据落盘」，其实只是其中某一段的终点。

在容器场景里，这套机制还多了一层归属问题：同一个文件的缓存页被多个容器读写，它究竟算谁的内存呢？cgroup v2 的答案是页按首次创建记在对应 cgroup 的账上，脏页的回写也由该容器的配额驱动，当容器的 `memory.max` 触顶时，内核优先回收这个容器自己的缓存页，而不是让它借着缓存的名义突破限额。

记账细节我在 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|Cgroups 内存子系统]] 那一篇里展开过，这里先记住结论：多租户的写隔离靠的是账本分户，而不是把全局参数调小。

## fsync 的承诺边界：write() 成功不等于数据落盘

讲到这里，问题就自然过渡到了持久性：既然 `write()` 返回时数据还可能只在内存里，那应用程序要怎样才能确保关键数据已经落盘呢？答案看起来很简单，调用 `fsync()` 就可以了。

不过，真实世界的答案往往没有这么干脆：我们先看一个生产上每天都在发生的小场景，一个消息队列的分区日志目录里按段存放日志文件，写满一段之后归档，为了保证「重启后要么看到完整的旧段，要么看到完整的新段」，标准的写入顺序是这样的。

```c
int fd = open(tmp_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
write(fd, record, len);           /* 数据进入页缓存 */
fsync(fd);                        /* 数据页 + 临时文件元数据落盘 */
close(fd);

rename(tmp_path, final_path);     /* 原子替换，目录项发生变化 */

int dfd = open(dir_path, O_RDONLY | O_DIRECTORY);
fsync(dfd);                       /* 让目录项变更也落盘 */
close(dfd);
```

这段代码里有两个 `fsync`，缺一不可：第一个 `fsync` 保证的是文件内容本身以及文件大小这些元数据，第二个 `fsync` 针对的是父目录，因为 `rename` 改变的是目录项，而文件自己的 `fsync` 管不到目录的元数据。

**很多事故的根因并不是没调用 `fsync`，而是只调用了一个 `fsync`，却以为它能覆盖整条持久化路径。** 数据落盘与目录项落盘是两笔独立的账，文件系统不存在「顺手一起刷了」的承诺。

要真正理解 `fsync` 保证到哪里，我们先得把 `write()` 之后的承诺链拆成五个签收点：第一个签收点是 `write()` 返回，表示数据已经被拷贝进页缓存并且页被标脏，此时掉电数据必定丢失；第二个签收点是回写线程把页交给块层，数据从页缓存变成 bio 进入队列，但队列同样在内存里；第三个签收点是设备控制器接收写请求，数据抵达设备的易失写缓存，此时掉电依然会丢。

第四个签收点是设备把缓存刷入介质，这才是真正意义上的落盘；第五个签收点是文件系统的日志与元数据也完成了相应落盘，否则重启后文件系统面对的是自相矛盾的状态。

`fsync` 要做的，就是尽量把这五个签收点里的后几段都推到位：它既要等该文件的脏数据页写完，也要等相关元数据提交，还要向设备发送缓存刷写命令。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant App as 应用进程
    participant VFS as VFS
    participant FS as ext4 与 JBD2
    participant BLK as 块层
    participant Dev as 设备缓存与介质
    App->>VFS: fsync(fd)
    VFS->>FS: ext4_sync_file()
    FS->>FS: filemap_write_and_wait_range()
    FS->>BLK: 提交数据 bio
    BLK->>Dev: 写请求
    FS->>FS: 提交日志并等待落盘
    FS->>BLK: blkdev_issue_flush()
    BLK->>Dev: FLUSH 或 FUA
    Dev-->>FS: 确认缓存已刷入介质
    FS-->>App: 返回 0 或错误码
```

如上图所示，一次 `fsync` 在内核里要串行经过数据回写、日志提交和设备缓存刷写三个阶段，它之所以慢，正是因为它在等每一个阶段都给出确认。

理解了这条路径，我们再比较几个容易混淆的同步接口，就不会再凭印象选型了，下面这张表把常见接口的承诺范围放在一起对照。

| 接口 | 刷数据页 | 刷元数据 | 等待设备缓存 | 返回错误 | 典型用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `fsync(fd)` | 该文件全部 | 该 inode 全部 | 是 | 是 | 单文件强持久 |
| `fdatasync(fd)` | 该文件全部 | 仅取回数据所必需的部分 | 是 | 是 | 高频原地更新 |
| `sync()` | 全系统 | 全部 | 取决于实现 | 否 | 停机前粗扫 |
| `syncfs(fd)` | 该文件系统 | 该文件系统 | 较新内核会等待 | 较新内核可报告 | 单个文件系统收尾 |
| `O_SYNC` / `O_DSYNC` | 每次 write | 每次 write | 是 | 由 write 返回 | 每条都关键的少量写 |
| `sync_file_range()` | 指定区间 | 不刷 | 否 | 是 | 把长 fsync 拆成两段 |
| `msync(MS_SYNC)` | 映射区间脏页 | 视文件系统而定 | 与 fsync 同边界 | 是 | mmap 共享写收口 |

这张表里有三行值得单独解释：`fdatasync` 与 `fsync` 的差别在于元数据，如果文件大小、块映射这些「取回数据所必需」的元数据没有变化，`fdatasync` 可以跳过时间戳这类不影响读取的元数据，原地覆盖写场景下因此能省一次日志提交；`sync()` 的问题在于它的返回类型是 `void`，就算某块设备回写失败，应用程序也无从得知，所以它只适合停机维护前的大扫除，不适合当业务路径上的持久化屏障；最危险的则是 `sync_file_range`，它只处理指定区间的数据页，既不负责元数据，也不负责设备缓存，man 手册甚至直接用「extremely dangerous」来形容它，在带易失写缓存的设备上不提供任何数据完整性保证。

它唯一的用处是把一次很长的 `fsync` 拆成「先把数据推给设备」和「最后只做元数据与屏障」两段，让前一段的耗时被计算掩盖，但用它之前必须先确认存储栈没有易失缓存，或者你根本不关心数据完整性。

这里可以把几个接口的适用场景再收敛一下：事务日志这种「每条记录都要持久」的场景通常用分组提交加一次 `fsync`，原地更新的高频记录用 `fdatasync` 可以省掉时间戳带来的元数据提交，而如果整个文件从打开到关闭的每一次写都必须同步，才考虑 `O_SYNC` 或者 `O_DSYNC`，因为它们把同步决策挪到了每一次 `write()` 上，代价最高。

还有一个常见的异步陷阱是 `mmap` 写入：你通过 `MAP_SHARED` 映射改写了文件内容，页缓存里的页变脏了，但应用不调用 `msync()` 或者 `fsync()` 的话，这些脏页和普通 `write()` 产生的脏页没有任何区别，掉电照样丢。

此外，`MAP_SHARED` 映射里的写入不会自动触发目录项持久化，新建文件后依然要对父目录做 `fsync`；至于私有映射 `MAP_PRIVATE`，写时复制产生的脏页属于匿名页，根本不走文件回写路径，更不可能通过 `msync()` 落盘。

讲到这里，你可能觉得流程已经很严密了：数据写了、`fsync` 调了、目录也刷了，应该就万无一失了吧？其实还没有，`fsync` 的承诺链条上还有五个容易被削弱的环节，我们一个一个拆开。

第一个环节是存储栈：`fsync` 会向块设备发送缓存刷写请求，但如果设备缓存被更下面的一层吞掉了，这个请求就形同虚设，常见的情况包括虚拟磁盘的宿主机缓存、RAID 卡没有电池保护却开启了写缓存、某些云盘报告了错误的 `write_cache` 属性。

你可以先读一下 `/sys/block/<dev>/queue/write_cache` 确认设备的自我报告，但最终能不能信，需要做一次掉电测试或者核对存储厂商的持久性承诺。

第二个环节是文件系统的日志模式：以 ext4 为例，`data=ordered` 是默认模式，它保证数据块先于元数据提交，但应用不调用 `fsync` 仍然可能丢数据；`data=writeback` 只保证元数据一致性，数据与元数据的顺序不再受约束；`data=journal` 把数据和元数据都写进日志，代价是性能。

早期 ext4 还因为「临时文件写完 `rename` 覆盖」的场景出过数据丢失问题，后来加了 `auto_da_alloc` 启发式补丁，在识别到这种模式时先把数据刷下去，**文件系统的默认模式是给通用场景设计的，关键路径不能指望启发式补丁兜底。**

第三个环节是回写错误报告：一条写请求从 `write()` 返回之后，可能在几秒后的回写过程中才失败，此时应用早就继续往下跑了，较新的内核用 `errseq_t` 把回写错误记录到文件系统与地址空间上，再由后续的 `fsync()` 或者写调用来报告。

但要注意，错误是「自上次 `fsync` 以来」的，而且 `sync()` 根本无处返回错误；很多数据库会在 `fsync` 失败后直接停止服务或者触发重建，因为此时内存中的状态与磁盘上的状态已经无法信任。

关于错误处理，工程上的底线是 `fsync()` 返回非零时不要重试后假装没事，也不要把这个文件描述符继续当成可信的持久化通道：较新的实践会记录第一次失败，并触发从上一个已知落盘点恢复，而单纯依赖 `write()` 的返回值或者依赖 `sync()` 的沉默返回，都不足以发现回写阶段的失败。

第四个环节是 `mmap` 与 `msync`：`msync(MS_SYNC)` 会等待映射区间内的脏页写回，但它的语义细节依赖文件系统实现，如果映射的是私有映射，写时复制产生的脏页属于匿名页，根本不在文件缓存里，`msync` 也管不到它落盘。

第五个环节是文件系统元数据与目录项：新建文件、重命名、删除目录项这些操作改变的是目录的数据与 inode，文件自身的 `fsync` 覆盖不到它们，一个经典事故就是程序写入新文件、`fsync` 文件、重启机器，结果文件名不见了，只剩下一个孤儿 inode 或者一片空白目录项，原因就是没有对父目录调用 `fsync`。

另外，在网络文件系统上，`fsync` 的语义还取决于服务端实现，客户端返回成功不代表服务端已经落盘，跨设备卷组或者快照卷的持久性边界同样需要单独确认，不能把本地文件系统的假设套到所有挂载点上。

知道了这些边界，`fsync` 正确的用法其实并不神秘：在业务真正需要持久化的那个点上调用它，并且把目录项、错误返回、存储栈的缓存行为都纳入验证；对日志型应用来说，更常见的做法是分组提交，把一批事务攒起来共用一次 `fsync`，既拿到持久性又避免每条记录都等一次设备。

```bash
# 用 fio 测 fsync 延迟，观察 sync_lat 这一项
$ fio --name=fsync-test --filename=/data/fio.dat --size=1G \
      --bs=4k --rw=randwrite --ioengine=libaio --iodepth=1 \
      --fsync=1 --runtime=30 --time_based
...
  fsync/fdatasync/sync_file_range:
    sync_ios=1024, sync_lat (usec): min=420, max=3200, avg=812
```

这段输出里的 `sync_lat` 就是每次 `fsync` 从发起到返回的延迟分布，你在数据库或者消息队列上做容量规划时，应该拿这个数字去反推单分区能承载的持久化事务数，而不是只看磁盘的吞吐带宽。

还有一点需要明确：`fsync` 的性能成本必须提前算进预算，机械盘上一次 `fsync` 往往是毫秒级，SATA SSD 也常在一毫秒上下，如果热点路径上每笔事务都同步一次，吞吐很快就会被设备 IOPS 封顶。

工程上的出路无非三条：分组提交把多次同步合并成一次，顺序追加化把随机写整理成顺序写，升级到 NVMe 或者带保护缓存的阵列卡，选哪一条取决于业务能容忍多大的批量延迟。

## 绕过与少搬：O_DIRECT、mmap 与零拷贝的边界

既然 Page Cache 会把文件内容留在内存里，那如果应用程序自己已经维护了一套缓存，比如数据库的 Buffer Pool，内核再缓一份岂不是浪费内存、还会出现两套缓存互相不知情的局面？这就引出了 `O_DIRECT`。

`O_DIRECT` 打开标志会让读写请求完全绕过 Page Cache，直接走到块层，它通常出于两个动机被使用：一是应用自带成熟的缓存与淘汰策略，不想让内核再缓一份；二是应用希望自己控制 I/O 的时机、大小与队列深度，比如存储引擎和基准测试工具。

不过代价同样明确：每一次读写都要真实落到设备，失去了内核替你抵挡重复访问的能力；地址、偏移与长度通常需要按逻辑块大小对齐，否则会直接返回 `EINVAL`；小 I/O 因为失去缓存的合并而显著变慢。

对齐要求具体是多少，不同文件系统并不一样：你可以用 `statx` 的 `stx_dio_mem_align` 与 `stx_dio_offset_align` 字段查询，6.1 之后的内核提供了这个能力；很多老实现要求缓冲区地址、文件偏移与长度同时按 512 字节或者 4KB 对齐，遇到不对齐的写还需要先做读改写。

**把 `O_DIRECT` 当成「更快的 IO 模式」，是最常见的误解之一。** 它省掉的是内核缓存管理的开销，付出的代价是失去缓存带来的复用与合并收益，在没有自有缓存、访问又偏随机或小块的场景里，`O_DIRECT` 几乎总是比带缓存的读写更慢。

所以正确的选择逻辑不是「数据库都用所以我也用」，而是先问自己三个问题：同一块数据会被重复读吗，应用是否真的有成熟的缓存与淘汰策略，写入的粒度与对齐能否由应用完全把控；只有三个答案都指向「是」，`O_DIRECT` 才值得进入你的工具箱。

与 `O_DIRECT` 相对的另一条路，是继续使用 Page Cache，但换一种访问方式：`mmap` 把文件内容映射进进程地址空间，省掉了 `read()` 的那一次拷贝，写入时如果用的是 `MAP_SHARED`，改的就是缓存页本身，脏页会在后续由回写机制处理。

这里有一个必须提前交底的边界：`mmap` 的映射并不会因为文件被 `truncate()` 缩短而自动失效，当你的程序继续访问被截掉的那部分映射地址时，内核会向进程发送 `SIGBUS`，而不是返回一个可处理的错误码，使用 `mmap` 读写可能被外部修改的文件时，这一点必须写进错误处理逻辑里。

另一条「少搬一次」的思路是零拷贝：当应用只是把文件内容转发到网络，比如静态文件服务或者消息队列的日志拉取，传统的 `read()` 加 `write()` 会让数据在页缓存、用户缓冲区和 socket 缓冲区之间来回拷贝，而 `sendfile()` 与 `splice()` 让数据留在内核里直接接上网络发送路径，省掉其中的 CPU 拷贝。

关于 `sendfile()`、`splice()` 与 DMA gather 的完整数据流，我在 [[Linux/网络协议栈与套接字/05 零拷贝技术全景——sendfile、splice 与 DMA gather|零拷贝技术全景]] 那一篇里已经拆过；这里只强调它与 Page Cache 的关系：零拷贝之所以能成立，正是因为文件内容本来就在页缓存里，内核只需要把页的地址交给网卡，而不是把数据再搬进用户态。

除了 `sendfile` 与 `splice`，内核还提供了 `copy_file_range()` 用于在文件之间复制数据，它在支持的文件系统上可以完全在内核里完成，不需要把数据搬到用户态，而这几类接口的共同前提都是一样的：数据不需要在用户态被加工，一旦你需要在发送前解压、加密、改写，数据就必须进入用户缓冲区，零拷贝的收益也就不复存在。

DAX（Direct Access）是另一条绕过页缓存的路径，它把持久内存直接映射进进程地址空间，省掉页缓存的拷贝，但它依赖具体文件系统与硬件的支持，日常服务器上并不常见，把它和 `O_DIRECT` 混为一谈，往往会得出错误的性能结论。

把几种 I/O 接口放在一起对比，选择边界会更直观，下面的表不追求穷举，只保留日常做技术选型时最常用的几个维度。

| 维度 | 带缓存读写 | 带缓存 + fsync | O_DIRECT |
| :--- | :--- | :--- | :--- |
| 重复读性能 | 最优 | 最优 | 每次走设备 |
| 写入吞吐 | 最高 | 受同步频率限制 | 取决于设备与队列深度 |
| 掉电持久性 | 窗口内可能丢 | fsync 点之后有保证 | 对齐前提下每次写完即交设备 |
| 内存占用 | 占用页缓存 | 占用页缓存 | 基本不占页缓存 |
| 适用负载 | 通用缓存型 | 事务日志、账本 | 自带缓存的存储引擎 |

中间一列最容易被忽略：很多场景下「带缓存加定期 `fsync`」比 `O_DIRECT` 更划算，因为它既保留了缓存的合并与读加速，又在关键点上拿到了持久性保证，`O_DIRECT` 是工具箱里的一件重器，不是默认答案。

至于 `mmap`、`O_DIRECT` 与 `io_uring` 在高性能场景下的组合选型，你还可以结合 [[Linux/文件系统与存储/09 应用级 IO 接口选型——Buffered、Direct、mmap 与 io_uring|应用级 IO 接口选型]] 一起看；本文的重点始终是 Page Cache 本身，以及它如何决定持久性与内存水位。

## 观测与治理：读懂 free，管好脏页与缓存

讲完机制和接口，我们终于可以把视角切回运维现场了：你面对一台 Page Cache 相关的机器，首先要学会的不是背参数，而是从几个观测入口里读出正确的信息。

最常用的当然是 `free -h`，但它输出里的几列各有各的口径：`free` 是完全没有被内核借用的空闲内存，`shared` 主要是 tmpfs 与共享内存的占用，`buff/cache` 是页缓存、块层缓存与可回收 slab 的合计，`available` 则是内核估算的「不触发 Swap 的前提下还能分配给新应用的内存」。

```bash
$ free -h
               total        used        free      shared  buff/cache   available
Mem:           125Gi       8.2Gi       1.1Gi       0.4Gi       116Gi       116Gi
Swap:          4.0Gi          0B       4.0Gi
```

读这张表的优先级应该是：做容量判断看 `available`，做事故诊断看 `Dirty`、`Writeback` 与 `Shmem`，`free` 和 `buff/cache` 只用来观察内核借用内存的程度；`MemAvailable` 这个字段是内核 3.14（2014 年）才引入的，在此之前运维人员只能靠「free 加上 buffers 加上 cache」的经验公式估算，准确度差得远。

继续往细处看，`/proc/meminfo` 能给出缓存与脏页的实时水位。

```bash
$ grep -E '^(Cached|Dirty|Writeback|Shmem|MemAvailable):' /proc/meminfo
Cached:          118903824 kB
Dirty:              812544 kB
Writeback:              64 kB
Shmem:             2048000 kB
MemAvailable:    122342016 kB
```

这里有一个非常隐蔽的口径问题：`Cached` 里混着 tmpfs 与共享内存的页，它们虽然也走页缓存记账，却没有磁盘后端可以回退，回收时只能换出到 Swap 或者一直留在内存里；你可以用 `findmnt -t tmpfs` 确认机器上挂了哪些内存文件系统，再对比 `Shmem` 的大小，就能判断缓存里有多少是「不能像普通缓存那样随手丢弃」的部分。

```bash
$ findmnt -t tmpfs
TARGET      SOURCE  FSTYPE  OPTIONS
/dev/shm    tmpfs   tmpfs   rw,nosuid,nodev
/run        tmpfs   tmpfs   rw,nosuid,nodev,mode=755
/tmp        tmpfs   tmpfs   rw,nosuid,nodev,size=2G
```

如果一台机器上 `Shmem` 很大，而磁盘上又找不到对应的大文件，十有八九就是 tmpfs、`/dev/shm` 或者应用创建的匿名共享映射在装东西，遇到这种情况去查文件缓存命中率是没有意义的，应该直接看是谁在往 tmpfs 里写。

除了看总量，我们还需要知道缓存命中与脏页压力：内核 6.5 新增了 `cachestat` 系统调用，可以按文件的指定区间返回缓存驻留页、脏页、回写中页以及最近被驱逐页的计数，这是内核第一次让应用能够程序化地查询自己那段数据的缓存命中情况。

```c
struct cachestat_range { __u64 off; __u64 len; };
struct cachestat {
    __u64 nr_cache;      /* 区间内驻留在页缓存中的页数 */
    __u64 nr_dirty;      /* 其中脏页数 */
    __u64 nr_writeback;  /* 其中正在回写的页数 */
    __u64 nr_evicted;    /* 自上次查询后被驱逐的页数 */
    __u64 nr_recently_evicted;
};
/* 实际调用通过 syscall(SYS_cachestat, fd, &range, &stat, flags) */
```

对存储引擎来说，这组计数能直接回答「刚才扫描的那段索引还在不在内存里」这种过去只能靠经验猜的问题，普通运维也可以用 `vmtouch` 来查看某个文件的缓存驻留比例。

```bash
$ vmtouch /data/hot.db
           Files: 1
     Directories: 0
  Resident Pages: 128000/131072  97.7%  500M/512M
         Elapsed: 0.004 seconds
```

再看脏页压力和整体趋势，`vmstat 1` 与 `sar -B` 能给出每秒的页面换入换出、脏页回写速率与直接回收情况，`iostat -x 1` 能看设备层面的队列深度与写延迟。

```bash
$ vmstat 1 2
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in    cs us sy id wa st
 2  0      0 1153436  12000 121634560    0    0   512   128  1024  2048 12  3 84  1  0
 1  0      0 1148920  12000 121634560    0    0     0   256   980  1960  9  2 88  1  0

$ iostat -x 1 2 | grep -E 'Device|sda|nvme0n1'
Device            r/s     w/s   ...  aqu-sz  %util
sda              12.00  240.00   ...     1.20   18.00
nvme0n1          80.00  512.00   ...     0.35    9.00
```

把 `vmstat` 的 `bo`、`wa` 与 `iostat` 的 `aqu-sz`、`w_await`、`%util` 放在同一条时间线上，你才能判断写入卡顿到底是脏页堆积、设备饱和还是回写线程被饿死，只看某一个指标，很容易把「设备很忙」误判成「内核回写有问题」。

还有一个经常被忽略的观测入口是设备自己的缓存属性。

```bash
$ cat /sys/block/sda/queue/write_cache
write back

$ cat /sys/block/nvme0n1/queue/write_cache
write back
```

`write back` 表示设备有易失写缓存，掉电时缓存里的数据会丢，内核依赖 `fsync` 发出的 FLUSH 命令把它刷进介质，而 `write through` 则表示写请求直接穿过缓存到介质；虚拟化环境里这个值还可能被宿主机或者阵列卡改写，所以它只能作为排查起点，不能作为持久性的最终证明。

把每条观测指标对应到数据路径上，就得到下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["应用 read / write / mmap"] --> B["Page Cache"]
    B --> C["address_space 与 XArray"]
    C --> D["回写路径：BDI 与 flusher"]
    D --> E["块层 blk-mq 与设备队列"]
    E --> F["设备写缓存与持久介质"]
    B -.-> O1["free / /proc/meminfo：总量、Available 与 Shmem"]
    C -.-> O2["cachestat / vmtouch：命中与驻留"]
    D -.-> O3["Dirty / Writeback / sys/class/bdi：脏页水位"]
    E -.-> O4["iostat / blktrace：队列与延迟"]
    F -.-> O5["queue/write_cache 与掉电测试：承诺强度"]

    classDef path fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef obs fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A,B,C,D,E,F path
    class O1,O2,O3,O4,O5 obs
```

如上图所示，内存水位的问题去 `free` 和 `/proc/meminfo` 里找，缓存命中率的问题去 `cachestat` 与 `vmtouch` 里找，脏页压力的问题去 `Dirty`、`Writeback` 与 BDI 参数里找，设备瓶颈的问题去 `iostat` 与 blktrace 里找；先确定自己问的是哪一层的问题，再决定用哪个工具，比一上来就敲 `drop_caches` 要可靠得多。

说到治理，最容易被误用的动作就是清理缓存：`/proc/sys/vm/drop_caches` 确实可以让内核释放干净页缓存与可回收的 slab，但它有几条非常明确的边界。

```bash
$ sync                        # 如有需要，先把脏页落盘
$ echo 3 > /proc/sys/vm/drop_caches   # 1 页缓存，2 可回收 slab，3 两者都清
```

第一，`drop_caches` 只释放干净页，脏页不会被清掉，如果不先 `sync`，你看到的释放量会远小于预期；第二，它是全局操作，清理之后整台机器的缓存都回到冷启动状态，接下来一段时间内所有服务的 I/O 延迟都会抬升；第三，它需要 root 权限，且在生产环境里应当只用于压测前归零或者受控的维护窗口，不能当作解决内存不足的常规手段，真正的内存压力应该交给回收、配额与容量规划去解决。

比全局清理更精细的工具是 `posix_fadvise()`：应用程序比内核更清楚自己接下来会不会再读某个文件，所以可以用它把自己的访问意图告诉内核，扫描一遍之后不会再读的大文件，可以在读的过程中标记为不重用，读完再请出缓存。

```c
/* 顺序扫描大文件，避免把热数据挤出缓存 */
int fd = open(bigfile, O_RDONLY);
posix_fadvise(fd, 0, 0, POSIX_FADV_NOREUSE);   /* 读完即不再需要 */
while (read(fd, buf, sizeof(buf)) > 0)
    process(buf);
posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED);  /* 把干净页请出缓存 */
close(fd);
```

这里要提醒一句，`POSIX_FADV_DONTNEED` 只对干净页有效，如果文件刚刚被写过、页还是脏的，内核仍需先完成回写才能释放，所以不要把它当成绕过 `fsync` 的捷径。

预读本身也可以通过 `posix_fadvise()` 调整：给一个顺序访问的文件传入 `POSIX_FADV_SEQUENTIAL`，内核会放大它的预读窗口；给随机访问的文件传入 `POSIX_FADV_RANDOM`，内核会关掉或者缩小预读，这些调用不改变已有缓存的内容，它们改变的是内核对后续访问模式的判断。

再从缓存回收的角度看，`read_ahead_kb` 也是常被乱调的参数：调大预读窗口对顺序扫描型负载确实有收益，但对随机点查型负载只会放大无效读与内存占用，判断依据仍然是访问模式，而不是「别人说调大更快」。

最后，还有两个和容器相关的边界：第一，容器里的 `free` 看到的是宿主机的全局内存，要查容器自己的内存占用与缓存分布，得看 cgroup v2 的 `memory.current` 与 `memory.stat` 里的 `file`、`dirty`、`writeback` 字段。

```bash
$ cat /sys/fs/cgroup/kubepods.slice/.../memory.stat | \
    grep -E '^(anon|file|dirty|writeback|shmem) '
anon 268435456
file 1073741824
dirty 1048576
writeback 0
shmem 33554432
```

第二，容器被 OOM Kill 时不一定是匿名内存用超了，Page Cache 与 tmpfs 的占用同样计入 `memory.max`，这部分我在 [[Linux/内存管理/09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链|内存性能分析]] 那一篇里和排查工具一起讲过。

把前面这些容易误判的地方收拢一下，你在生产上最常撞见的无非是下面几条。

- 把 `buff/cache` 占满当成内存泄漏，忽略了 `available` 才是容量判断口径。
- 把 `write()` 返回成功当成数据已经落盘，忽略了 write-back 窗口与目录项 `fsync`。
- 把 `O_DIRECT` 当成通用加速开关，忽略了它放弃的是缓存复用与合并收益。
- 把 `drop_caches` 当成内存不足的解药，忽略了它会制造全机冷缓存抖动。
- 把 `Cached` 全部当成可随意丢弃的缓存，忽略了 tmpfs 与共享内存的 `Shmem` 部分。

这些误判有一个共同点：把某一层的行为当成了整条路径的结论。只要你在每次下判断前多问一句「这个数字属于哪一层、这句承诺终止于哪一层」，大部分缓存与持久性的困惑都会自动消解。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux Page Cache 的数据结构、读写路径、脏页回写机制以及持久性承诺边界。

回顾整条主线，我们先从一次普通的 `read()` 出发，看到存储层级之间五个数量级的延迟差距如何决定了缓存存在的必然性，也看清了 `address_space`、XArray、folio 与 `a_ops` 是怎样把文件内容接管进内存的；接着我们走进写路径，理解了 write-back 用「断电窗口」换取写入吞吐的交易结构，以及四个 `dirty_*` 参数、per-BDI flusher 线程与 `writeback_control` 如何把脏页一批批推上磁盘；然后我们把 `fsync` 的承诺链拆成五个签收点，逐个指出了存储栈、文件系统日志模式、错误报告、`mmap` 与目录项这五个可能失守的环节；最后回到 `O_DIRECT`、`mmap`、零拷贝的选型边界，以及 `free`、`cachestat`、`vmtouch` 这些观测工具各自回答的问题。

**Page Cache 的本质，是内核与应用之间就「谁知道访问模式、谁承担落盘风险」达成的一份分工协议。** 内核用缓存替你吸收重复访问、合并零碎写入，代价是你必须显式地告诉它哪些数据需要持久化，而当你选择绕过它时，也就意味着你要自己接管缓存策略与失败恢复，读懂这份协议的条款，你才能在各种性能与持久性的两难里做出有依据的取舍。

在下一篇文章中，我们会顺着这条回写路径继续往下走，走进 [[Linux/文件系统与存储/04 ext4 深度解析——日志、Extent 树与 Flex BG|ext4]] 的内部，看看文件系统究竟是如何把页缓存里的脏页落成磁盘上的块，以及日志在崩溃恢复里到底保住了什么。

## 参考资料

1. Linux Kernel Documentation, *Administrator's Guide: sysctl/vm*（`vm.dirty_*` 参数说明）: https://docs.kernel.org/admin-guide/sysctl/vm.html
2. Linux Kernel Documentation, *Filesystems: VFS*（`address_space` 与 `address_space_operations`）: https://docs.kernel.org/filesystems/vfs.html
3. Robert Love, *Linux Kernel Development*, 3rd Edition, Chapter 16 "The Page Cache and Page Writeback", Addison-Wesley, 2010.
4. Mel Gorman, *Understanding the Linux Virtual Memory Manager*, Chapter 15 "Page Cache", Prentice Hall, 2004.
5. Jonathan Corbet, *The XArray data structure*, LWN.net, 2017-2018: https://lwn.net/Articles/747040/
6. Jens Axboe 等, *Per-BDI writeback* 与 *writeback error reporting* 相关内核补丁与 LWN 报道, 2009-2017: https://lwn.net/Kernel/Index/#Writeback
7. Linux man-pages, *fsync(2)*、*fdatasync(2)*、*sync(2)*、*sync_file_range(2)*、*open(2)*、*posix_fadvise(3)*、*msync(2)*: https://www.kernel.org/doc/man-pages/
8. Linux Kernel 源码, `mm/filemap.c`、`mm/page-writeback.c`、`fs/iomap/`、`include/linux/fs.h`: https://github.com/torvalds/linux
