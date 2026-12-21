---
title: "09 应用级 IO 接口选型——Buffered、Direct、mmap 与 io_uring"
date: 2026-12-21
tags: [Linux, 性能优化, 文件系统]
keywords: [Buffered IO, Direct IO, O_DIRECT, mmap, page fault, SIGBUS, msync, io_uring, libaio, O_SYNC, fdatasync, 双缓冲, 零拷贝, sendfile, splice, 对齐, statx, posix_memalign, madvise, MAP_SHARED, Page Cache]
aliases: [应用级 IO 接口选型, Linux IO 模式选型, Buffered Direct mmap io_uring]
---

# 09 应用级 IO 接口选型——Buffered、Direct、mmap 与 io_uring

**摘要：**

在上一篇文章里，我为你详细讲解了 NVMe 的队列对、blk-mq 的轮询路径以及 io_uring 的共享内存机制，也看到了用户态存储把内核块层删掉之后要付出的代价，而更早的 Page Cache 与脏页回写那一篇则说明了文件内容在内存里的正式居所。本文把视角收回到应用进程，从一次 `read()` 到设备 DMA 的数据路径出发，先算清 Buffered、Direct、mmap 与 io_uring 各自经过谁、搬了几次、什么时候才算完成，再依次拆开 O_DIRECT 的对齐前提与持久化边界、mmap 的缺页异常与 SIGBUS、io_uring 的收益与复杂度，最后给出一套按数据路径而不是按名词的选型清单，把每种接口的代价放回数据库、消息队列、分析引擎与静态文件服务的常见反例里，并补上这些取舍对延迟与吞吐的不同影响，读完之后，你应当能判断自己的应用该不该绕过 Page Cache，以及绕过的代价由谁承担。

## 四种接口，四条数据路径

在上一篇文章中，我为你详细讲解了 [[Linux/文件系统与存储/08 现代存储技术——NVMe、io_uring 与用户态存储|现代存储技术]]，看到了 NVMe 的队列对、blk-mq 的轮询路径以及 io_uring 与用户态存储怎样把提交与完成搬到更靠近硬件的位置；而更早的 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 则说明了普通文件的内容在内存里的正式居所是 Page Cache。把这两条线索接在一起，就得到了应用进程每天都要回答的问题：这次 IO 要不要经过 Page Cache、由谁发起搬运、什么时候才算完成。

很多人把 Buffered、Direct、mmap 与 io_uring 当成四个互斥的选项，其实它们不在同一个维度上。

**Buffered、Direct 与 mmap 决定数据经过哪条内存路径，io_uring 决定提交与完成是同步系统调用还是共享内存环加批量收割，两者是正交的维度。** io_uring 既可以配 Buffered，也可以配 `O_DIRECT`，把两者并列只是为了在选型时一起算账。

把这几条路径的 CPU 拷贝次数与经过的缓冲区摊开，可以写成下面这样一张账单。

```text
Buffered 读命中 : Page Cache -> 用户缓冲区（1 次 CPU 拷贝）
Buffered 读未命中: 设备 DMA -> Page Cache -> 用户缓冲区（1 次 DMA + 1 次 CPU 拷贝）
Buffered 写     : 用户缓冲区 -> Page Cache（1 次 CPU 拷贝）-> 后台 DMA -> 设备
O_DIRECT 读     : 设备 DMA -> 用户缓冲区（0 次 CPU 拷贝，需对齐与锁页）
mmap 读         : 缺页后页表指向 Page Cache 页（0 次 CPU 拷贝）
sendfile        : Page Cache -> 网卡 DMA（0 次 CPU 拷贝，数据不进入用户态）
```

把这几种路径并排放在一起，差别可以用两个问题概括：CPU 有没有把数据从一个缓冲区搬到另一个缓冲区，以及搬运的终点是不是页缓存。O_DIRECT 省掉的是 Page Cache 与用户缓冲之间的那次 CPU 拷贝，设备 DMA 仍然存在；mmap 省掉的是读路径上的那次拷贝，缺页与页表建立仍然存在；sendfile 省掉的是用户态那两段拷贝，前提是数据不需要在用户态被加工。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    APP["用户缓冲区"] -->|"Buffered 读写<br/>CPU 拷贝一次"| PC["Page Cache"]
    PC -->|"未命中时 DMA 搬运"| DEV["存储设备"]
    APP -->|"O_DIRECT<br/>DMA 直达，无 CPU 拷贝"| DEV
    PC -->|"mmap 缺页后<br/>页表映射，无 CPU 拷贝"| VM["进程地址空间"]
    PC -->|"sendfile<br/>数据留在内核"| NIC["网卡"]
    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef cache fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef dev fill:#50fa7b,stroke:#69ff47,color:#282a36
    class APP,VM app
    class PC cache
    class DEV,NIC dev
```

图 1 把四条路径的拷贝位置画在了一起，从上图不难看出，Buffered 的每一次读写都会在用户缓冲区与 Page Cache 之间搬一次数据，O_DIRECT 让设备直接 DMA 进用户缓冲区，mmap 在缺页之后让页表指向同一批页缓存页，sendfile 则让数据留在内核里直接交给网卡。

把四条路径放回选型维度上，可以先看一张粗略的对照表。

| 接口 | 数据经过 Page Cache | 主要 CPU 拷贝 | 完成点 | 典型前提 |
| :--- | :--- | :--- | :--- | :--- |
| Buffered | 是 | 用户缓冲区与页缓存之间一次 | 读命中即返回，写进入脏页 | 无，通用默认 |
| O_DIRECT | 否 | 通常无，设备与用户缓冲区 DMA | 数据交给设备，持久化仍需 fsync | 对齐与文件系统支持 |
| mmap | 是 | 缺页后无拷贝，页表映射 | 缺页完成，共享写需 msync 或 fsync | 文件映射与地址空间 |
| io_uring | 取决于打开方式 | 取决于底层路径 | CQE 写回完成环 | 内核版本与安全策略放行 |
| sendfile | 是 | 无，页缓存到网卡 DMA | 发送完成 | 数据无需用户态加工 |

读这张表时不要只盯着拷贝次数那一列，完成点那一列决定了应用什么时候能认为数据可用、什么时候能认为数据持久。Buffered 与 mmap 的完成点都在内存这一侧，O_DIRECT 的完成点到了设备这一侧，但设备写缓存仍然可能让数据在掉电时丢失，io_uring 的完成点则取决于它底下配的是哪条路径。

选型的第一步不是问哪个接口最快，而是把一次 IO 的成本拆成四段：系统调用与进入内核的固定开销、CPU 拷贝、缓存查找与缺页、设备传输与排队。同步 `read()` 在小块、缓存命中的场景下四段里几乎只剩系统调用与拷贝，换 io_uring 省下的绝对值很小；大块、设备延迟占主导的场景里，接口省掉的软件开销占比更小，但高并发下系统调用与拷贝会累积成 CPU 瓶颈。

系统调用的固定开销在几百纳秒到一两微秒之间，CPU 拷贝一条 4KB 数据也在几百纳秒量级，缓存命中与页表操作的差异则取决于访问模式、内核配置与 CPU 微架构，这些数字会随 KPTI、CPU 频率与内存代际变化，真正有意义的是量级而不是某个基准里的小数点。

把固定成本摊薄的是在飞请求数，Little 定律在接口选型里同样成立，同样的设备延迟下，同时在飞的请求越多，越能把每次提交的软件开销摊到每个请求上；队列深度为 1 时，不管用 `read()` 还是 io_uring，在飞数都只有 1。

这也解释了为什么高并发服务往往同时做三件事，批量提交把系统调用摊薄，固定缓冲把 pin 页与映射建立摊薄，绑核与队列映射让提交和完成落在同一个核上，三件事分别对应数据路径上的三类固定成本。

把一次 IO 从应用到设备的路由画出来，还能看到队列深度对延迟的分摊方式，同步路径每个线程同时只有一个请求在飞，设备队列再深也只能用到 1；异步路径把多个请求同时压进设备，才能让设备控制器与闪存通道的并行真正发挥出来。

拷贝次数、系统调用次数与完成点，是拆解任何 IO 接口的三把尺子。

```bash
# 统计同步路径上每次操作要发多少系统调用，先看 read 与 write 的次数
$ strace -c -e trace=read,write,pread64,pwrite64 ./io-app
% time     seconds  usecs/call     calls    errors syscall
------ ----------- ----------- --------- --------- ----------------
 38.62    1.284000          42     30571           read
 31.17    1.036000          38     27263           write
```

`strace -c` 适合在压测前给同步路径做一次粗略体检，如果 read 与 write 的调用次数与 IO 次数一一对应、且系统调用占比很高，接口层的批量提交才有意义；但 SQPOLL 模式下提交不再表现为系统调用，`strace` 看不到热路径，这时要改用 `bpftrace` 或 `perf trace` 观察环上的事件。

## Buffered：把缓存、合并与回写交给内核

Buffered IO 是 Linux 的默认路径，`read()` 与 `write()` 在文件系统这一层先落到 `address_space` 的页缓存索引上。读请求命中时，内核把页内容拷进用户缓冲区就返回；未命中时，内核分配页、调用文件系统注册的 `read_folio` 从磁盘读入，再拷进用户缓冲区，同时按访问模式触发预读。

写请求则把数据从用户缓冲区拷进页缓存页、把页标脏后立刻返回，真正的落盘由回写线程在稍后完成。

**Buffered 的优势不是少一次拷贝，而是让内核替你吸收重复访问与零碎写入，并用 write-back 换掉同步等待。** 同一块数据被第二次读取时直接从内存返回，多次小写落在同一页上可以在回写时合并成一次大 IO，这两件事对配置读取、日志追加、热点页查询这类负载都是实打实的收益。

写路径最容易让人误判的地方是完成语义，`write()` 返回时数据只在 Page Cache 里，页被标脏，磁盘上还是旧内容。

**write() 返回只代表数据进了内存，fsync() 返回才代表这份文件的数据与必要元数据等到了存储栈的确认。** 这中间隔着一个由 `vm.dirty_background_ratio`、`vm.dirty_ratio`、`dirty_expire_centisecs` 与回写线程共同决定的窗口，窗口内掉电，数据就丢了。

```bash
$ sysctl vm.dirty_background_ratio vm.dirty_ratio
vm.dirty_background_ratio = 10
vm.dirty_ratio = 20
```

上面两个比例按系统内存的百分比计算，脏页超过后台水位时回写线程开始异步刷盘，超过硬性水位时写进程会在 `balance_dirty_pages()` 里被节流。大内存机器上 20% 可能意味着上百 GB 的脏页额度，一块盘几十秒都写不完，所以常见的做法是改用 `vm.dirty_background_bytes` 与 `vm.dirty_bytes` 把额度钉在设备能消化的量级，细节我在 Page Cache 那一篇里已经拆过。

对于需要持久化的写入，Buffered 并不排斥同步，它可以和 `fdatasync` 组成分组提交。

```c
/* 一批事务共用一次 fdatasync，把每条记录都等设备变成每批等一次 */
write(fd, record_buf, record_len);
fdatasync(fd);   /* 文件大小与块映射未变时，省掉 mtime 等元数据提交 */
```

这段代码里的 `fdatasync` 与 `fsync` 差别在元数据，如果文件大小、块映射这些取回数据所必需的元数据没有变化，`fdatasync` 可以跳过时间戳这类不影响读取的元数据；把多条记录攒起来共用一次同步，既拿到了持久性，又避免每条记录都排队等一次设备。`O_SYNC` 与 `O_DSYNC` 把同步决策挪到了每一次 `write()` 上，代价最高，只适合每条都关键的少量写。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    R["应用 read()"] --> H{"Page Cache 命中?"}
    H -->|"是"| C1["拷贝到用户缓冲区"]
    H -->|"否"| D1["分配页并读设备<br/>填充页缓存后拷贝"]
    W["应用 write()"] --> P["拷贝进 Page Cache<br/>标脏并返回"]
    P --> WB["flusher 或 fsync 触发回写"]
    WB --> DEV["设备写缓存与介质"]
    W -.->|"write 返回只到这里"| P
    P -.->|"fsync 返回才等到这里"| DEV
    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef cache fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef dev fill:#50fa7b,stroke:#69ff47,color:#282a36
    class R,W app
    class H,C1,D1,P,WB cache
    class DEV dev
```

图 2 画出了 Buffered 读写的完成点，如上图所示，`write()` 的返回停在页缓存这一格，只有回写线程或 `fsync` 才把数据推到设备；读路径的命中与未命中都结束后，应用拿到的都是用户缓冲区里的副本。

Buffered 的边界同样清楚，它并不是所有负载的默认答案。一次性扫描 GB 级大文件时，数据进入 Page Cache 会把其他业务的热页挤出去，这种缓存污染在多应用共享的机器上尤其明显，解决办法是换用 `O_DIRECT`、或者扫描后配合 `posix_fadvise(POSIX_FADV_DONTNEED)` 把干净页请出缓存。

应用自己已经维护了成熟的缓存，比如数据库的 Buffer Pool 或存储引擎的 Block Cache，再用 Buffered 就会形成两套缓存，同一份数据占两份内存，内核与应用还各自按自己的策略淘汰。

Buffered 的延迟也不是恒定的，脏页累积到硬性水位附近时，写进程会被节流，应用看到的尾延迟会突然抬升；内存紧张时回收路径还会逼着脏页同步回写，进一步拉长写延迟。这类抖动不是缓存失效，而是缓存机制在为“让回收尽量碰到干净页”付费，延迟敏感的服务要观察 `Dirty`、`Writeback` 与写放大，再决定是否换路径或调整回写水位。

**Page Cache 的收益来自复用与合并，代价是应用要把持久化时机显式交给 fsync。**

预读是 Buffered 读的另一半，内核为每个文件维护一个自适应窗口，本次访问紧贴上次结束位置时放大窗口，跳到别处时把窗口缩回来，窗口上限通常由块设备的 `read_ahead_kb` 控制。

随机访问大文件时预读会把用不到的数据也读进内存，用 `posix_fadvise(POSIX_FADV_RANDOM)` 告诉内核访问模式，往往比反复调整 `read_ahead_kb` 更有针对性；顺序扫描一遍之后不再需要的文件则可以用 `POSIX_FADV_DONTNEED` 请出缓存。

脏页的回写由每个块设备自己的 flusher 线程推进，内存回收路径碰到脏页时也会带上同步标志把它们刷出去，应用不能把“大约三十秒后落盘”当成可靠前提。

把一次持久化拆成五个签收点来看，`write()` 返回只到第一个签收点，数据进入页缓存并标脏；回写线程把页交给块层是第二个点；设备控制器接收请求是第三个点；设备把写缓存刷入介质是第四个点；文件系统的日志与元数据完成落盘是第五个点。

`sync_file_range()` 只处理指定区间的数据页，既不负责元数据也不负责设备缓存，man 手册直接用 extremely dangerous 来形容它，它唯一的用途是把一次很长的 `fsync` 拆成两段，不能拿来当持久化屏障。

容器里的 Page Cache 同样计入 cgroup 的 `memory.max`，一个容器把文件读进缓存也会挤压同组其他容器的内存，排查容器内存时要同时看 `memory.stat` 里的 `file`、`dirty`、`writeback` 与 `shmem` 字段，而不是只看 `anon`。

在延迟敏感的服务里，判断 Buffered 是否合适不能只看平均延迟，要看 P99 与脏页水位的关系，`/proc/meminfo` 里的 `Dirty` 与 `Writeback` 在写入高峰是否持续抬升，往往比单次压测的平均值更能解释尾延迟毛刺。

```c
/* 顺序扫描一遍的大文件，读完不再需要留在缓存 */
int fd = open(bigfile, O_RDONLY);
posix_fadvise(fd, 0, 0, POSIX_FADV_SEQUENTIAL);
while (read(fd, buf, sizeof(buf)) > 0)
    process(buf);
posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED);   /* 只释放干净页 */
```

这段代码先告诉内核这是顺序访问，读完后再请求丢弃页缓存，`POSIX_FADV_DONTNEED` 只对干净页有效，文件刚被写过、页还是脏的时候，内核仍要先完成回写才能释放，所以它不能当成绕过 `fsync` 的捷径。

```bash
$ grep -E '^(file|dirty|writeback|shmem) ' \
      /sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/.../memory.stat
file 1073741824
dirty 1048576
writeback 0
shmem 33554432
```

上面输出里的 `file` 是容器计入的页缓存，`dirty` 与 `writeback` 是其中的脏页与回写中页，`shmem` 是 tmpfs 与共享内存页；`file` 很大不一定是泄漏，但 `dirty` 长期居高不下会同时拖慢本容器与整机设备的回写节奏。

## O_DIRECT：绕过 Page Cache 之前要满足的前提

应用自己已经有缓存时，内核再缓一份就成了重复劳动，`O_DIRECT` 正是为这类场景准备的打开标志。它让读写请求绕过 Page Cache，直接在用户缓冲区与设备之间搬运数据，通常出于两个动机被使用：应用自带成熟的缓存与淘汰策略，不想让内核再缓一份；或者应用希望自己控制 IO 的时机、大小与队列深度，比如存储引擎、数据库与基准测试工具。

**O_DIRECT 不是更快的缓存模式，它把缓存的决定权与缺页、合并、预读的收益一起交还给应用。** 绕过 Page Cache 意味着重复读不再命中内存，小写不再在页缓存里合并，顺序读也不再享受内核预读，每一次读写都要真实落到设备，除非应用自己把这些事重新做一遍。

要让一次 `O_DIRECT` 读写成立，偏移、长度与缓冲区地址必须按文件系统允许的粒度对齐，否则系统调用直接返回 `EINVAL`。对齐不是为了迎合某块 DMA 控制器，而是因为 `O_DIRECT` 把一次读写直接映射成若干块层 bio，偏移与长度必须按逻辑块切开，缓冲区也要按文件系统允许的粒度对齐，否则内核无法保证一次整块搬运；不同文件系统的要求不完全一样，从 Linux 6.1 开始可以用 `statx` 查询内存与偏移的对齐要求。

```c
struct statx stx;
if (statx(fd, "", AT_EMPTY_PATH, STATX_DIOALIGN, &stx) == 0) {
    printf("mem_align=%u offset_align=%u\n",
           stx.stx_dio_mem_align, stx.stx_dio_offset_align);
}
void *buf = NULL;
posix_memalign(&buf, stx.stx_dio_mem_align ? stx.stx_dio_mem_align : 4096, 4096);
ssize_t n = pread(fd, buf, 4096, 0);   /* 偏移、长度与地址都要对齐 */
```

这段代码先用 `STATX_DIOALIGN` 查询文件系统报告的 DIO 对齐字段，再用 `posix_memalign` 分配对齐缓冲区；字段为 0 时说明文件系统没有报告，或者内核版本不支持，退回到页大小与逻辑块大小的常见值并做一次实测更稳妥。老实现通常要求缓冲区地址、文件偏移与长度同时按 512 字节或 4KB 对齐，对齐不满足时内核不会替你补一次读改写，应用要么自己把请求补齐到块边界，要么处理 `EINVAL`。

对齐之外还有几道前提。文件系统要支持 `O_DIRECT`，`tmpfs` 这类内存文件系统会直接拒绝，NFS 与某些网络文件系统的语义和对齐要求又各不相同，`overlayfs` 的支持程度取决于底层文件系统；`O_DIRECT` 只是打开标志，不是每次读写的开关；读可能返回短读，写可能只完成一部分，应用要自己循环处理剩余区间。

缓冲区在异步请求完成前必须保持有效并且不能被换出，使用 io_uring 的固定缓冲时这一点尤其重要，因为内核会把用户页 pin 住并建立 DMA 映射。

`O_DIRECT` 也不等于持久化，这一点最容易被误解。请求绕过 Page Cache 只说明数据没有在页缓存里停留，写请求完成后数据可能还在设备的易失写缓存里，要保证掉电不丢，仍然要调用 `fsync` 或 `fdatasync`，并且确认 `/sys/block/<dev>/queue/write_cache` 与存储栈的持久性承诺，这些边界我在 Page Cache 那一篇里逐条拆过。

```c
/* 数据库页写入：O_DIRECT 绕开页缓存，fdatasync 负责持久化 */
int fd = open("/data/table.ibd", O_RDWR | O_DIRECT);
void *page;
posix_memalign(&page, 4096, 16 * 1024);
ssize_t n = pwrite(fd, page, 16 * 1024, 0);
if (n == 16 * 1024)
    fdatasync(fd);   /* 写入设备缓存不代表已经落到介质 */
```

上面这段代码把数据库最常见的 IO 形态串了起来，16KB 页对齐分配、按页大小写入、写完再同步；如果只写了前半段或者文件大小发生了变化，`fdatasync` 与 `fsync` 的选择就要重新考虑，因为文件大小与块映射属于取回数据所必需的元数据，不能随意跳过。

哪些应用适合走这条路，答案取决于缓存归属而不是行业标签。MySQL 的 `innodb_flush_method` 可以在 `fsync`、`O_DIRECT`、`O_DIRECT_NO_FSYNC` 等取值之间选择，`O_DIRECT` 让 InnoDB 的 Buffer Pool 成为唯一的一级缓存，`O_DIRECT_NO_FSYNC` 省掉的是元数据同步，适合文件大小不变的固定表空间；RocksDB 提供了对读与 compaction 使用直接 IO 的选项；PostgreSQL 长期以来主要依赖 Page Cache，较新的版本才在部分路径上引入直接 IO 的实验性支持。

这些差异说明数据库选型也不是一刀切，而是按文件类型与访问模式分别决定。

把 `O_DIRECT` 用在文件上时，文件系统还要把逻辑偏移翻译成物理块、处理 extent 与元数据，请求仍然穿过 VFS 与块层；只有把设备文件本身以 `O_DIRECT` 打开，才会跳过文件系统这一层，这也是数据库引擎常常直接管理裸设备或自建文件布局的原因。

ext4 与 XFS 现在都通过 iomap 框架处理直接 IO，文件系统把逻辑区间映射成若干 extent，块层再合成为 bio；直接 IO 绕过了页缓存，但没有绕过 extent 查找、bio 构造与设备队列，所以 `O_DIRECT` 与 io_uring 是组合关系，不是替代关系。

设备可能报告 512 字节逻辑块与 4KB 物理块，文件系统又可能用更大的块大小，应用要按最严格的那个粒度对齐；只按 512 字节对齐的缓冲区在一个要求 4KB 对齐的文件系统上仍然会拿到 `EINVAL`。

```bash
# 查看文件系统与设备的块大小，最终的 DIO 对齐仍以 statx 为准
$ stat -f -c 'block size: %s' /data
block size: 4096
$ sudo blockdev --getbsz /dev/nvme0n1p1
4096
```

上面两个输出只是起点，`stat -f` 显示的是文件系统给应用的块大小，`blockdev` 显示的是设备的块大小，最终能否接受某个偏移、长度与缓冲区地址，仍要以 `statx` 的 `stx_dio_offset_align` 与 `stx_dio_mem_align` 为准，并在目标内核上做一次实测。

`O_DIRECT` 的写延迟直接暴露设备行为，没有页缓存吸收突发写，也没有回写线程替你合并，队列深度不足时每次写都要等设备确认；这也是为什么直接用 `O_DIRECT` 配同步写通常会比 Buffered 慢，而在高并发下配合 io_uring 才能把设备并行度喂起来。

判断是否值得改成 `O_DIRECT`，可以先看两个指标，应用自己的缓存命中率是否足够高，以及每次 IO 的粒度是否已经对齐到文件系统块大小；两个答案都是“是”，内核缓存带来的复用收益才真正小于双缓冲的成本。

双缓冲不只是浪费内存，它还会让两套 LRU 互相污染，应用刚把热页放进 Buffer Pool，内核又把同一批页放进 Page Cache，两边都以为自己掌握着缓存，结果两份都不够用。

在 io_uring 里做 `O_DIRECT` 读时，缓冲区要提前用固定缓冲注册并 pin 住，否则每次提交都要让内核重新定位并锁页；pin 住的页不能被换出，缓冲区数量要按队列深度与单次 IO 大小算清楚。

小块写进入 `O_DIRECT` 后，每个 4KB 都必须真正落到设备，失去页缓存的合并之后，写放大与 IOPS 压力会迅速上升；数据库按 16KB 页写、日志按批量写，才能让单次请求的粒度与设备的擦写单位匹配。

**O_DIRECT 的对齐要求不是形式主义，它决定一次请求能否被切成完整的块而不需要应用补读改写。**

网络文件系统上的 `O_DIRECT` 往往由客户端与服务器各自解释，语义与本地文件系统不同，延迟也不由本地设备决定；在 NFS 上做数据库或高 IOPS 负载前，先确认服务器是否支持、性能是否真的更高，否则退回本地盘加缓存更可控。

```ini
# MySQL 数据文件走 O_DIRECT，redo 日志保留顺序写与提交时落盘
[mysqld]
innodb_flush_method = O_DIRECT
innodb_flush_log_at_trx_commit = 1
```

这段配置只做示意，`innodb_flush_method` 设为 `O_DIRECT` 让数据文件绕过页缓存，`innodb_flush_log_at_trx_commit` 设为 1 让每次提交等 redo 日志落盘，两者解决的是不同问题；`O_DIRECT_NO_FSYNC` 省掉的是元数据同步，只在文件大小不变的固定表空间上才值得评估，不能当成通用加速项。

用 `O_DIRECT` 的反面场景同样明确，频繁随机读小文件、写入后立刻读取、没有自有缓存的流式应用，走 `O_DIRECT` 会把本来可以由 Page Cache 吸收的访问全部打到设备上，延迟与 IOPS 都会变差。把 `O_DIRECT` 当成“性能开关”而不检查应用是否真有缓存与对齐能力，是这条路最常见的翻车方式。

## mmap：把文件页放进地址空间之后

`mmap` 把文件的一段映射进进程的虚拟地址空间，应用通过指针直接访问文件内容，不再为每次读写发起系统调用。映射建立本身不读取数据，只是创建 VMA 与页表项；第一次访问某个未映射的页时触发缺页异常，内核把对应的文件页放进 Page Cache，再把页表指向这批物理页，此后对该地址的访问就留在用户态完成。

按缺页时页是否已经在 Page Cache 里，缺页可以分成次缺页与主缺页。页已经缓存时只需要建立页表映射，开销是一次陷入与页表操作；页不在内存时还要向设备发起读请求，主缺页的延迟直接受磁盘或 SSD 的响应时间影响。

映射建立之后，读路径没有 CPU 拷贝，因为用户代码访问的就是页缓存那一批物理页，这也是 mmap 在随机读大文件时省掉拷贝与系统调用的原因。

```c
void *p = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
if (p == MAP_FAILED) {
    perror("mmap");
    return -1;
}
/* 修改共享映射之后，让范围内的脏页进入回写 */
msync(p, len, MS_SYNC);
```

这段代码里最关键的是 `MAP_SHARED` 与 `msync`，共享映射的写入改的是 Page Cache 里的页，其他进程通过同一文件映射也能看到变化；`msync(MS_SYNC)` 会等待范围内的脏页写回，`MS_ASYNC` 只是把写回排入队列而不等待完成。`MAP_PRIVATE` 则是另一回事，写时复制产生的脏页属于匿名页，不会回写到文件，`msync` 也管不到它们，想让文件内容发生变化就必须用共享映射。

共享映射的写入还需要和普通 `write()` 一样看待持久化，`msync(MS_SYNC)` 等的是映射范围的页，新建、重命名、删除文件这些目录项变化仍然要靠父目录的 `fsync` 收口；如果文件系统还涉及日志与元数据，`msync` 与 `fsync` 的承诺范围也有差异。把这些当成 `mmap` 自动帮你完成的事情，往往会得到“调用了 msync 但重启后文件名不见了”这类事故。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["访问映射地址"] --> B{"页表有有效映射?"}
    B -->|"是"| C["直接访问 Page Cache 页"]
    B -->|"否"| D{"页在 Page Cache 中?"}
    D -->|"是"| E["次缺页<br/>建立页表映射"]
    D -->|"否"| F["主缺页<br/>读设备填充页缓存"]
    F --> E
    E --> C
    G["文件被 truncate 到更小"] --> H["对应页被移除<br/>再访问触发 SIGBUS"]
    C -.-> H
    classDef app fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef cache fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef err fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class A,C app
    class B,D,E,F cache
    class G,H err
```

图 3 画出了 mmap 的缺页路径与截断风险，如上图所示，第一次访问可能走次缺页或主缺页，此后访问直接命中页表；而文件被 `truncate` 缩短之后，映射范围内对应的页被移除，继续访问就会触发 `SIGBUS`。

`SIGBUS` 是 mmap 最需要提前交底的边界，映射不会因为文件被另一个进程截短而自动失效，当程序访问被截掉的那部分地址时，内核向进程发送 `SIGBUS`，而不是返回一个可处理的错误码。跨进程共享同一文件时，一个进程执行 `ftruncate`，另一个进程下一次访问就可能崩溃，解决办法要么用文件锁与协议禁止并发截断，要么在信号处理里做最小化的标记与退出，绝不能在收到 `SIGBUS` 后假装无事继续写。

```c
void *p = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
ftruncate(fd, 0);              /* 文件被截短，映射没有跟着失效 */
*((volatile char *)p) = 1;     /* 访问已不存在的页，进程收到 SIGBUS */
```

上面几行把危险场景压到最小，`ftruncate` 之后访问映射地址不会得到 `EINVAL` 或 `EFAULT`，而是直接终止进程，这个失败不能被 `errno` 捕获。对于可能被外部修改的文件，应用必须把截断协议写进设计，或者改用 `pread` 这类每次检查文件大小的接口。

mmap 还有一些边界与陷阱。映射的页数很多时会消耗 VMA，内核默认的 `vm.max_map_count` 通常是 65530，大量小文件各自映射会先撞上这个上限；64 位系统的用户地址空间足够大，32 位系统映射大文件会直接失败；被映射的文件大于物理内存时，访问会频繁触发缺页与回收，随机读的延迟可能比 `pread` 更差。

`MAP_POPULATE` 可以在映射时预先把页读进来，`madvise` 的 `MADV_RANDOM`、`MADV_SEQUENTIAL`、`MADV_WILLNEED`、`MADV_DONTNEED` 可以提示内核访问模式，但这些都改变不了缺页延迟不可控的事实。

`msync` 的同步范围是传入的区间，内核会把区间内已修改的页写回，区间太小会让一次文件落盘拆成多次设备请求，区间太大又会让一次同步等待很久；批量写共享映射时，把 `msync` 留到一批修改完成之后，比每改一页就同步一次更合适。

```c
/* 随机访问的只读索引不需要预读，顺序扫描的大文件可以放大预读 */
madvise(p, len, MADV_RANDOM);
madvise(scan, scan_len, MADV_SEQUENTIAL);
/* 访问前告诉内核这些页即将用到，减少后续缺页的等待 */
madvise(p, len, MADV_WILLNEED);
```

这些 `madvise` 提示只是建议，内核可以忽略，也不会替应用保证持久化；`MADV_DONTNEED` 会丢弃映射范围内的干净页，下一次访问重新触发缺页，如果页是脏的，内核仍要先回写才能释放。

`MAP_POPULATE` 把映射范围内的页提前读进来，适合启动后就要顺序访问的只读索引，但映射很大时它会让 `mmap` 调用本身变慢，还可能把用不到的数据读进内存；更细的做法是映射后按需 `MADV_WILLNEED`，把预读粒度交给访问模式。

延迟敏感的服务可以用 `mlock` 或 `mlockall` 把关键映射锁在内存里，但锁住的页不参与回收、会消耗 `RLIMIT_MEMLOCK` 配额，锁得太多等于把系统可用内存提前切走，这和用户态存储锁大页是同一笔账。

共享映射比 `read` 多了一件事，写入对同一文件的其他映射立即可见，因为大家映射的是同一批页缓存页；这也意味着多个进程同时写同一段区间会互相覆盖，应用要么划分互斥的区间，要么用锁保护，不能指望 mmap 提供原子写。

共享映射的写第一次触页时，内核可能为了保存未修改部分先把整页读进来，再应用你的写；对于覆盖整个页的写，这一步读常常是多余的，`O_DIRECT` 或应用自己攒满一页再写可以避开它。

映射长度超过文件大小时，访问文件最后一个页之后的地址也会触发 `SIGBUS`，因为那部分页根本不在文件里；把映射长度截到文件实际大小，或者在映射前用 `fstat` 确认大小，是避免这类边界崩溃的基本做法。

```bash
$ cat /proc/sys/vm/max_map_count
65530
$ grep -E '^(pgfault|pgmajfault) ' /proc/vmstat
pgfault 123456789
pgmajfault 2345
```

上面输出里 `max_map_count` 限制单个进程的 VMA 数量，映射大量小文件时会先撞到它；`pgfault` 与 `pgmajfault` 分别统计全部缺页与需要访问设备的主缺页，压测前后对比这两个数字，可以判断 mmap 的延迟到底花在页表建立还是磁盘回源上。

**mmap 的缺页不是一次性的入场费，内存压力与文件截断都会让它随时回来。**

mmap 把系统调用从每次读写里拿掉，但没有把缺页异常与文件大小变化的风险拿掉。它更适合读多写少、随机访问大文件、且数据以多个进程共享的场景，比如搜索索引里的只读段、词典与映射表；对于追加写日志、按记录持久化、需要频繁截断或修改大小的文件，Buffered 写加同步或 `O_DIRECT` 通常更可控。

## io_uring：异步化能省什么，复杂度又加在哪里

io_uring 的 SQ 与 CQ 环、提交与完成的共享内存布局、SQPOLL 与 IOPOLL 的内部结构，我在 [[Linux/文件系统与存储/08 现代存储技术——NVMe、io_uring 与用户态存储|现代存储技术]] 里已经拆过，这里只从应用接口的角度看三件事：它把哪些同步等待变成了可批量收割的完成事件、哪些路径并没有真正异步、以及应用要为此额外管理什么。

先看收益，io_uring 最直接的变化是把多次提交压进一次进入内核。应用在用户态把多个 SQE 写好、推进 tail，一次 `io_uring_enter` 提交整批请求，完成项由内核写回 CQ 环，应用读共享内存就能收割，不必为每个完成事件再发起一次系统调用。

对于每秒要做大量小块 IO 的服务，这部分系统调用与上下文切换的固定成本被批量摊薄，队列深度越大，摊薄效果越明显。

第二个收益是操作覆盖面的扩展。传统 AIO 以 pread 与 pwrite 为主，io_uring 把 `IORING_OP_OPENAT`、`CLOSE`、`STATX`、`FSYNC`、`FADVISE` 等操作也放进了环，应用可以把打开、写入、刷盘、关闭串成一条链，用 `IOSQE_IO_LINK` 表达先后依赖。

对于写一条预写日志的流程，一次提交就能覆盖写入与 `fdatasync`，前一个失败时后续环节以 `-ECANCELED` 收尾，这比在应用里手写状态机更紧凑。

第三个收益是 buffered IO 与元数据操作也有了异步语义。未命中 Page Cache 的读请求会被交给 `io-wq` 工作线程，由工作线程发起块层读并等待完成，提交线程不必阻塞；命中 Page Cache 时请求在内核里只是一次内存拷贝，CQE 很快就能收割。

应用侧拿到的是一组完成事件，而不是一串阻塞的调用栈。

```c
struct io_uring ring;
io_uring_queue_init(64, &ring, 0);
for (int i = 0; i < 8; i++) {
    struct io_uring_sqe *sqe = io_uring_get_sqe(&ring);
    io_uring_prep_read(sqe, fd, bufs[i], 4096, offs[i]);
    io_uring_sqe_set_data64(sqe, i);
}
io_uring_submit_and_wait(&ring, 4);
struct io_uring_cqe *cqe;
unsigned head;
int done = 0;
io_uring_for_each_cqe(&ring, head, cqe) {
    if (cqe->res < 0)
        handle_error(-cqe->res);   /* 负数就是错误码，没有 errno */
    done++;
}
io_uring_cq_advance(&ring, done);
```

这段 liburing 代码把 8 个读请求写进 SQ，一次提交并等待至少 4 个完成，再遍历 CQ 收割；真正收完 8 个还需要继续等待，因为 `io_uring_submit_and_wait(&ring, 4)` 只保证至少 4 个完成项可用，提交与完成不是一一对应的同步调用。`cqe->res` 为负数时是错误码，正数则可能是短读的字节数，这与 `read()` 的 `errno` 模型不同，应用要在每个完成点上检查完整字节数并决定重试。

```bash
$ uname -r
6.8.0-45-generic
$ cat /proc/sys/kernel/io_uring_disabled 2>/dev/null || echo "sysctl not present"
0
# 容器里若初始化返回 EPERM，先查 seccomp 是否放行三个系统调用
```

上面这组检查在部署前就该跑一遍，较新的内核提供 `/proc/sys/kernel/io_uring_disabled`，值为 0 表示允许，1 表示只允许特权进程使用，2 表示对所有进程禁用；较旧的发行版可能没有这个 sysctl，但容器运行时的默认 seccomp 配置仍可能屏蔽 `io_uring_setup`、`io_uring_enter` 与 `io_uring_register`，应用会拿到 `EPERM` 而不是性能。内核版本也决定可用操作，5.1 只有基础读写，5.6 补齐了单段读写与一批元数据操作，5.19 才有 `IORING_OP_URING_CMD`，把高版本才有的 opcode 写进代码再部署到旧内核，编译能过、运行时直接返回 `-EINVAL`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant App as 应用线程
    participant K as 内核
    participant D as 设备
    Note over App,D: 同步 read 处理 8 个请求
    loop 每个请求
        App->>K: read() 陷入
        K->>D: 提交并等待
        D-->>K: 完成
        K-->>App: 拷贝并返回
    end
    Note over App,D: io_uring 处理 8 个请求
    App->>K: 写 8 个 SQE，io_uring_enter 一次
    K->>D: 批量下发，队列深度 8
    D-->>K: 完成项写回 CQ 环
    App->>App: 读共享内存收割 CQE
```

图 4 对比了同步 read 与 io_uring 的提交完成节奏，如上图所示，同步路径每个请求都要一次陷入与一次返回，io_uring 把 8 个提交合并成一次进入内核，完成项通过共享内存交回，应用的固定成本被批量摊薄。

**io_uring 的收益与队列深度成正比，队列深度为 1 时它只是给同步调用多绕了一层环。** 低并发服务每次循环里 `get_sqe`、`prep_read`、`submit_and_wait(1)`、收割，同时在飞的请求只有一个，省下的那一两微秒系统调用对比设备几十上百微秒的延迟只是零头，收益乘数为 1，复杂度却真实存在。

短生命周期进程还要把初始化共享内存环、注册缓冲的成本摊到少量请求上，往往不如直接用 `pread` 与 `pwrite`。

io_uring 改变的是提交与完成的组织方式，它不会替你决定该不该绕过 Page Cache，也不会让 write() 的完成变成持久化。buffered 写在 io_uring 上仍然只把数据送进页缓存，持久化要靠额外的 `IORING_OP_FSYNC`，而 `fsync` 的承诺范围与文件系统、设备写缓存有关；`IORING_SETUP_IOPOLL` 要求 `O_DIRECT` 与设备轮询队列，`IORING_SETUP_SQPOLL` 需要权限与一个长期占用的内核线程，这两条在存储篇里已经拆过，选型时只需要把它们当成前提而不是默认值。

复杂度还体现在请求生命周期与可观测性上。每个 SQE 对应的用户缓冲区在 CQE 回来前不能被复用，请求超时、取消、链式失败、部分完成都要应用自己设计状态机；SQPOLL 模式下没有系统调用可供 `strace` 追踪，定位延迟要从 CQ 环、中断计数、CPI 与业务埋点入手，必要时用 `bpftrace` 或 `perf trace` 观察 `io_uring` 相关的 tracepoint。

注册固定缓冲与固定文件表能减少每次请求的 pin 页与 fd 查找，但注册的内存会被钉住，数量越大常驻内存越高，这些都要计入成本。

固定缓冲注册之后，SQE 里用缓冲区下标而不是地址，内核不需要每次请求都重新 pin 页；固定文件表让 fd 查找也变成下标访问，注册表的更新要配合提交顺序，下标与注册顺序错位是最常见的 bug。

`IOSQE_IO_LINK` 在某一环失败时会取消后续环节，`IOSQE_IO_HARDLINK` 则在前一环失败后仍然继续执行，前者对应写失败就不要刷盘，后者对应即使写失败也要关闭文件之类的收尾动作；把两种语义混用，会让错误路径的恢复逻辑变得难以推理。

`IORING_OP_TIMEOUT` 与 `IORING_OP_LINK_TIMEOUT` 可以把超时放进环里，但超时到达并不保证设备端请求已经被取消，取消与重试要考虑请求可能已经产生了副作用；支持取消的操作与内核版本有关，应用不能假设所有 opcode 都能被安全中止。

SQPOLL 的 `sq_thread_idle` 空闲超时决定内核线程何时休眠，线程休眠后下一次提交会唤醒它，流量稀疏时省下的陷入被唤醒成本抵掉；SQPOLL 还需要把线程与核绑定，否则它和业务线程抢同一个核，收益会被调度延迟吃掉。

io_uring 的异步完成让调用栈不再能说明问题，定位一次慢 IO 要同时看提交时间、完成时间与设备延迟，应用要在 SQE 的用户数据里带上请求标识与时间戳；SQPOLL 下没有系统调用可追，`bpftrace` 观察 `io_uring_submit_sqe`、`io_uring_complete` 等 tracepoint 更直接。

```bash
# SQPOLL 模式下 strace 看不到提交，用 tracepoint 观察环上的提交与完成
$ sudo bpftrace -e \
  'tracepoint:io_uring:io_uring_submit_sqe { @submit[comm] = count(); }'
```

上面这条命令只统计每个进程的提交次数，真正定位延迟时还要把提交事件与完成事件按请求标识关联起来，记录从写 SQE 到收割 CQE 的时间差；如果时间差主要花在排队而不是设备，说明队列深度或设备已经饱和，而不是应用代码慢。

把复杂度摊回收益公式，异步化省下的是每批请求的固定成本，新增的是请求生命周期管理、缓冲区所有权、错误恢复与可观测性成本；只有当固定成本乘以吞吐足够大，才值得为一套异步状态机付费。

**io_uring 不会把一个慢设备变快，它只是让应用用更少的陷入把更多请求同时压给设备。**

## 选型清单与反例：先看数据路径，再看接口名字

把前面的机制收拢成一套判断顺序，选型的第一问永远是 IO 是不是当前瓶颈。如果 CPU 花在业务逻辑、锁竞争或序列化上，换任何 IO 接口都不会让压测数字动；如果一次查询比必要多读了十倍的页，先把索引、批量与缓存做好，收益往往比在接口层挪几微秒大得多。

先减少 IO 的次数，再优化每次 IO 的路径，这个次序颠倒过来，得到的通常是一套更难维护的异步代码。

确认瓶颈在 IO 之后，第二问是缓存归谁管。应用已经有自己的缓存与淘汰策略，比如数据库的 Buffer Pool、RocksDB 的 Block Cache，继续用 Buffered 会让同一份数据在应用与内核各存一份，这时 `O_DIRECT` 把内存控制权收归应用；应用没有自有缓存、又依赖热数据重复访问，Buffered 或 mmap 让 Page Cache 承担缓存职责，往往比应用自己重写一套 LRU 更划算。

第三问是访问模式与生命周期。顺序追加的日志与消息队列适合 Buffered 写加回写合并，消费者紧跟生产者的追尾消费还能直接命中页缓存；一次性大扫描适合 `O_DIRECT` 或扫描后用 `posix_fadvise` 放弃缓存，避免把别人的热数据挤出内存；读多写少、随机访问的大索引适合 mmap，省掉系统调用与拷贝；写多、频繁截断、按记录要求持久化的文件不适合 mmap，缺页、`msync` 粒度与 `SIGBUS` 会让控制力变差。

第四问是持久化边界。需要扛住掉电的数据必须在明确的点上调用 `fsync` 或 `fdatasync`，`O_DIRECT` 与 `mmap` 都不自动提供这个保证；有目录项变化的操作还要对父目录 `fsync`，新建文件、重命名覆盖都是典型场景；分组提交能把同步成本摊到多条记录上，事务日志与消息队列通常走这条路，单条记录都等一次设备会在热点路径上直接撞到 IOPS 上限。

第五问是平台与运维条件。文件系统是否支持 `O_DIRECT`、对齐要求是多少，可以用 `statx` 查；内核版本是否支持需要的 io_uring opcode，容器 seccomp 是否放行三个系统调用，宿主机是否有 `io_uring_disabled` 限制，这些都要在写代码前确认。

走用户态存储还要额外确认 IOMMU、HugePage、设备独占与自建监控的能力，否则把一块盘从内核视图里拿走，换来的可能是更难排查的故障。

把这些判断落到典型负载上，可以得到一张不过分绝对的参考表。

| 典型负载 | 常见选择 | 前提与代价 |
| :--- | :--- | :--- |
| 自带 Buffer Pool 的数据库 | O_DIRECT 加 fsync | 页对齐、应用自管缓存与淘汰 |
| 日志与消息队列的追尾消费 | Buffered 加顺序写 | 依赖页缓存，注意内存配额 |
| 一次性大文件扫描 | O_DIRECT 或 fadvise | 避免缓存污染，失去页缓存复用 |
| 读多写少的搜索索引 | mmap 或 Buffered | 注意截断与 SIGBUS，控制 VMA 数量 |
| 静态文件下载 | Buffered 加 sendfile | 数据无需用户态加工，TLS 会破坏零拷贝 |
| 高并发自管缓存存储引擎 | O_DIRECT 加 io_uring | 队列深度足够，平台放行，应用管理生命周期 |
| 小文件与低并发随机读 | Buffered 加同步调用 | 优先减少 IO 次数，不要盲目上异步 |

表里的选择都带着前提，换一套负载或换一个内存配置，结论可能就要重算，把它当成起点而不是教条。下面这些反例更能说明选型错位会付出什么代价。

这些判断之间不是串行独立的，缓存归属决定数据路径，访问模式决定粒度，持久化要求决定同步点，并发形态决定要不要批量提交，平台约束决定这些选择能不能落地，选型时要把它们放在同一张图上核对。

把 Kafka 改成 `O_DIRECT` 是一个常见反例，Kafka 的 Broker 本身不维护内存缓存，它依赖 Page Cache 缓存追加写入的日志，消费者紧跟生产者时可以直接从页缓存读取，还通过 `sendfile` 把页缓存里的数据零拷贝发给网络。改成 `O_DIRECT` 之后，追尾消费失去内存命中，顺序读失去预读，`sendfile` 也接不上这条路径，吞吐与尾延迟都会变差；Kafka 的持久性主要靠副本而非每条消息 `fsync`，这是它敢把缓存交给内核的前提。

把 MySQL 强行改成 Buffered 是另一个方向的反例，InnoDB 自己维护 Buffer Pool，若同时让文件走 Page Cache，同一份页在内存里存两份，Buffer Pool 觉得该留的热页可能被 Page Cache 淘汰，操作系统的 LRU 与数据库的 LRU 互相打架，内存利用率与尾延迟都受损。数据库的合理做法是按文件类型区分，数据文件走 `O_DIRECT`，redo 日志走顺序写与分组同步，双写缓冲这类顺序写场景又可能保留 Buffered，关键是每一类文件都有明确的责任人。

分析引擎用 Buffered 扫描大表也会踩坑，一次查询扫几十 GB 数据，把这些页全部塞进 Page Cache，旁边的在线事务负载立刻开始频繁缺页与回源；用 `O_DIRECT` 或在扫描后 `posix_fadvise(POSIX_FADV_DONTNEED)` 释放干净页，能让扫描与在线负载共享同一台机器。反过来，如果同一份分析数据会被反复查询且内存足够，缓存下来又是划算的，选型要按访问频率而不是按“分析型负载”这个标签决定。

用 mmap 写追加日志同样值得警惕，日志按记录追加、需要按批持久化、还可能归档后截断，mmap 的缺页延迟不可控，`msync` 以页或区间为单位，截断还会把读者送进 `SIGBUS`；改成 `write` 加 `fdatasync` 分组提交，或者 `O_DIRECT` 加应用缓冲区，控制点更清晰。mmap 的长处是只读大文件的随机访问，比如搜索索引里一整段不可变的倒排表，把它用在追加写上，等于拿它最弱的地方去碰最需要确定性的地方。

io_uring 的反例在上一节已经出现过，这里只补一个现场判断方法。压测时同时看 `--iodepth` 乘以 `--numjobs` 得到的总在飞请求数、`/proc/interrupts` 的完成中断计数与 `iostat` 的设备队列深度，如果总在飞数只有 1，或者设备一直很闲而应用 CPU 很高，先检查是不是请求根本没有并发起来；如果中断计数在所谓轮询模式下照常增长，先检查 `--direct=1`、设备 `io_poll` 与 `poll_queues`，这些前提不成立时 io_uring 不会报错，只会让改造在复盘时无法解释。

零拷贝也有它的反例，静态文件服务用 `sendfile` 把页缓存直接交给网卡，省掉了用户态那两段拷贝；一旦启用 TLS，数据必须在用户态或网卡的 TLS 引擎里加密，普通的 `sendfile` 路径就接不上了，应用只能退回读、加密、写，或者使用 kTLS 与支持卸载的网卡。关于 `sendfile`、`splice` 与 DMA gather 的完整数据流，我在 [[Linux/网络协议栈与套接字/05 零拷贝技术全景——sendfile、splice 与 DMA gather|零拷贝技术全景]] 那一篇里已经拆过，这里只提醒一句，零拷贝的前提是数据不需要被用户态加工。

Redis 是内存型负载的代表，工作数据几乎全在内存，IO 只发生在 RDB 快照与 AOF 日志上，AOF 的 `appendfsync` 三个取值分别对应每条同步、每秒同步与交给内核回写；把 Redis 的持久化文件改成 `O_DIRECT` 并不会让主线程更快，反而可能因为对齐与缓冲区管理引入新的复杂度，这类负载的重点在持久化策略与主从架构。

列式分析引擎的 IO 形态又不同，一次查询要读多个列文件，用 Buffered 会把大量一次性数据塞进页缓存，用 `O_DIRECT` 加批量异步提交才能让扫描既快又不污染邻居；ClickHouse 这类引擎引入 io_uring 的动机正是把多列文件的读取并行提交，而不是单次 IO 的拷贝次数。

NFS 上的 `O_DIRECT` 与本地盘也不是一回事，客户端可能把请求转换成网络 RPC，服务器端的缓存与对齐要求又各不相同；在 NFS 上做数据库或高 IOPS 压测前，先确认服务器是否支持直接 IO、网络延迟占比多少，否则本地 NVMe 加 Buffered 或 `O_DIRECT` 的组合通常更可控。

大量小文件随机读是 Buffered 的主场，页缓存把元数据与数据页留住，重复访问几乎不碰设备；如果业务确实要绕过缓存，先确认这些小文件是否真的只读一次，以及应用是否有能力承担每次 4KB 的直接 IO 对齐与设备延迟。

`tmpfs` 与共享内存没有块设备后端，`O_DIRECT` 在这些文件上可能直接拒绝或在读写时返回 `EINVAL`，把它们当成普通文件做直接 IO 会在测试环境通过、上线后因为挂载点不同而失败；部署前确认数据目录的文件系统类型，比在代码里写死对齐更必要。

容器里用 io_uring 前先跑一次最小初始化，确认 seccomp 放行三个系统调用且宿主机没有 `io_uring_disabled` 限制；如果平台不允许，退回 `O_DIRECT` 加 libaio 或同步批量提交，比强行改运行时安全策略更稳。

最后一步是验证，改造前后用同一块设备、同一访问模式与同一并发度跑对照，观察 IOPS、P99 延迟、CPU 的 `%sys` 与 `%usr`、设备队列深度与缓存命中；如果指标没动，先回头确认瓶颈是否在 IO，而不是继续叠接口。

```bash
# 同一块盘的 Buffered 与 O_DIRECT 对照，除了 direct 开关其余保持一致
fio --name=buf --filename=/data/test --rw=randread --bs=4k \
    --iodepth=32 --numjobs=4 --runtime=30 --time_based
fio --name=direct --filename=/data/test --rw=randread --bs=4k \
    --direct=1 --iodepth=32 --numjobs=4 --runtime=30 --time_based
```

这两组 fio 参数只差一个 `--direct=1`，对照出来的差异才是缓存路径带来的，不要拿缓存命中的 Buffered 读数去和刚清过页缓存的 O_DIRECT 读数比较；压测前先确认测试文件大小超过了可用内存，否则 Buffered 的数字会漂亮得不真实。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    S{"瓶颈真的是 IO 吗"} -->|"否"| S0["先减少 IO 次数与优化算法"]
    S -->|"是"| Q1{"应用已有自己的缓存?"}
    Q1 -->|"是"| Q1A["O_DIRECT<br/>按页与对齐读写"]
    Q1 -->|"否"| Q2{"数据需要反复访问吗?"}
    Q2 -->|"是，随机读大文件"| Q2A["Buffered 或 mmap<br/>按访问模式选"]
    Q2 -->|"否，一次性大扫描"| Q2B["O_DIRECT 或 fadvise<br/>避免污染页缓存"]
    Q1A --> Q3{"并发深度够高且平台放行?"}
    Q2A --> Q3
    Q2B --> Q3
    Q3 -->|"否"| Q3A["同步 pread 与 pwrite<br/>或 Buffered"]
    Q3 -->|"是"| Q3B["io_uring 批量提交<br/>按数据路径决定是否 O_DIRECT"]
    classDef q fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef plain fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    class S,Q1,Q2,Q3 q
    class S0,Q1A,Q2A,Q2B,Q3A,Q3B plain
```

图 5 把选型的判断顺序画成了一棵树，从上图不难看出，入口不是我想上哪个接口，而是先确认瓶颈、再确认缓存归属、访问模式、并发深度与平台约束，最后才落到具体接口；大多数应用停在 Buffered 或 O_DIRECT 加同步调用就能满足需求，io_uring 只在队列深度与平台条件同时成立时才值得引入。

## 总结

在今天这篇文章中，我为你详细讲解了 Buffered、Direct、mmap 与 io_uring 四条应用级 IO 路径的拷贝次数、完成语义、对齐前提与选型边界。我们先从一次 IO 的数据路径出发，看清了 Buffered 在用户缓冲区与页缓存之间搬一次数据、`O_DIRECT` 让设备直接 DMA 进用户缓冲区、mmap 在缺页后让页表指向页缓存、sendfile 让数据留在内核里交给网卡；接着我们走进 Buffered 的读写与回写，理解了 `write()` 返回、回写线程推进与 `fsync` 确认是三个不同的完成点；然后我们把 `O_DIRECT` 的对齐、文件系统支持与持久化边界拆开，看到了它省掉的是缓存管理而不是设备搬运；再往后是 mmap 的缺页、`MAP_SHARED` 与 `MAP_PRIVATE` 的区别、`msync` 与 `SIGBUS` 的边界；最后我们把 io_uring 放回接口选型里，算清了批量提交的收益乘数与请求生命周期、平台策略、可观测性带来的复杂度，并用数据库、消息队列、分析引擎、日志与静态文件服务里的反例检验了这套判断。

**接口选型没有全局最优解，只有数据路径、缓存归属、持久化边界与并发形态之间的一次匹配。** Buffered 把缓存与回写交给内核，适合重复访问与顺序写；`O_DIRECT` 把缓存与合并交给应用，适合自带缓存或一次性扫描；mmap 把文件变成地址空间，适合读多写少的随机访问；io_uring 把提交与完成批量搬进共享内存，适合队列深度足够且平台放行的并发负载。

任何一次“换接口就变快”的承诺，都应当先拆成拷贝、系统调用、缓存命中与设备传输这几笔账来核对。

在下一篇文章中，我们会继续沿着文件系统向外走，进入 [[Linux/文件系统与存储/10 文件系统的安全边界——权限、ACL 与 Capabilities|文件系统的安全边界]]，看看一次 `open()` 的权限检查如何与 ACL、Capabilities 以及容器里的用户命名空间相互作用。

## 参考资料

1. Linux man-pages，open(2) 中 `O_DIRECT` 的对齐约定: https://man7.org/linux/man-pages/man2/open.2.html
2. Linux man-pages，mmap(2)、msync(2)、madvise(2)、fdatasync(2)、fsync(2): https://www.kernel.org/doc/man-pages/
3. Linux Kernel Documentation，Page Cache 与 writeback 参数说明: https://docs.kernel.org/admin-guide/sysctl/vm.html
4. Linux Kernel Documentation，io_uring 与 liburing 概览: https://docs.kernel.org/io_uring/
5. Jens Axboe，《Efficient IO with io_uring》: https://kernel.dk/io_uring.pdf
6. Linux man-pages，statx(2) 中 `STATX_DIOALIGN` 字段: https://man7.org/linux/man-pages/man2/statx.2.html
7. Michael Kerrisk，《The Linux Programming Interface》第 13 章与第 49 章，文件 IO 与内存映射: https://man7.org/tlpi/
8. Apache Kafka 官方文档，《Design: Page Cache and sendfile》: https://kafka.apache.org/documentation/#design
