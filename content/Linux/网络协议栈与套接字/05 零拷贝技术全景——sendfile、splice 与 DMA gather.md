---
title: "05 零拷贝技术全景——sendfile、splice 与 DMA gather"
date: 2026-12-21
tags: [Linux, 网络, 性能优化]
keywords: [零拷贝, sendfile, splice, vmsplice, tee, copy_file_range, mmap, MSG_ZEROCOPY, DMA gather, scatter-gather, kTLS, io_uring, reflink, Page Cache]
aliases: [零拷贝原理, sendfile 与 splice, DMA gather, Linux 零拷贝技术, 零拷贝谱系]
---

# 05 零拷贝技术全景——sendfile、splice 与 DMA gather

**摘要：**

在 [[Linux/网络协议栈与套接字/04 epoll 深度解析——事件驱动 IO 的内核实现|上一篇文章]] 里，我们沿着 `epoll` 的红黑树、就绪链表与回调链看完了「等」的效率，而数据在被等到之后还要经过一次从磁盘到网卡的搬运，今天这篇文章就处理「搬」的效率。我们会先把最朴素的 `read()` 加 `write()` 摊开，算清一次文件到网络的传输为什么会有四次拷贝与四次上下文切换，指出其中只有两次 CPU 拷贝是可省的，两次 DMA 拷贝由硬件完成、无法取消；接着沿着「每次能省掉哪一拷」这条线索走完 `mmap` 加 `write`、`sendfile` 与 SG-DMA、`splice`、`vmsplice`、`tee` 与 `copy_file_range` 的机制，再进入 `kTLS`、`MSG_ZEROCOPY` 与 `io_uring` 这些新一代接口，最后落到零拷贝的选型框架与失效边界，包括小文件、冷数据、用户态加密压缩、页缓存压力与虚拟化设备的限制。读完之后，你应当能回答两个问题：一次文件到网络的传输最少需要几次拷贝、哪几次不可省；面对一段具体的业务代码，应该把数据放在零拷贝谱系的哪一档，以及怎样用数据温度、块大小与设备特性去验证这次选型。

## 四次拷贝与四次切换：一次 read 加 write 的账本

在上一篇文章中，我为你详细讲解了 `epoll` 如何用红黑树记住监听关系、用就绪链表收集事件、用回调链把协议栈的唤醒送到用户态，也说明了 `epoll` 省掉的是「找出谁就绪」这一步里的全量提交与全量扫描，而每一次就绪之后的读写仍然要老老实实调用系统调用。

今天这篇文章接着往下走，看一次普通的文件转发在数据面上究竟发生了多少次搬运，以及内核提供了哪些接口把其中不必要的搬运去掉。

最朴素的文件转发写法只有两个系统调用，先 `read()` 把文件内容读进用户缓冲区，再 `write()` 把用户缓冲区写到 socket，下面这段代码几乎出现在每一本网络编程教材的第一章。

```c
char buf[65536];
ssize_t n;
while ((n = read(file_fd, buf, sizeof(buf))) > 0) {
    ssize_t off = 0;
    while (off < n) {
        ssize_t w = write(sock_fd, buf + off, n - off);
        if (w <= 0) break;
        off += w;
    }
}
```

这两行系统调用看起来只是把数据从文件搬到了网络，但内核里的路径要长得多：`read()` 先经过 VFS 找到 `struct file`，调用文件系统对应的 `read_iter`，在 Page Cache 里按页号查找，未命中时就向块层发起读请求，由设备 DMA 把数据搬进页缓存，命中或读入之后再调用 `copy_folio_to_iter()` 把页缓存里的内容拷进用户缓冲区。

`write()` 的路径则是另一条：它经 `sock_sendmsg()` 进入协议族，TCP 的 `tcp_sendmsg_locked()` 为数据分配 `sk_buff`，把用户缓冲区的内容拷进 skb 的线性区或者页片段，把 skb 挂进 `sk_write_queue`，随后 `tcp_transmit_skb()` 加上 TCP 头、IP 头，经过 qdisc 与网卡驱动，最后由网卡的 TX 描述符环通过 DMA 把数据搬上物理链路。

把这两条路径画成一张流程图，四次拷贝与用户态、内核态的切换就很直观了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    DISK["磁盘或 SSD"] -->|"① DMA 拷贝<br/>设备到内存"| PC["Page Cache<br/>页缓存"]
    PC -->|"② CPU 拷贝<br/>copy_folio_to_iter"| UB["用户缓冲区<br/>buf"]
    UB -->|"③ CPU 拷贝<br/>copy_from_iter"| SB["socket 发送队列<br/>sk_buff 与页片段"]
    SB -->|"④ DMA 拷贝<br/>TX 描述符环"| NIC["网卡"]
    APP["用户态应用"] -.->|"read 返回"| UB
    APP -.->|"write 陷入"| SB

    classDef disk fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef mem fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef cpu fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class DISK,NIC disk
    class PC,UB,SB mem
    class A,C,APP cpu
```

如上图所示，数据从磁盘出来先经 DMA 进入页缓存，再由 CPU 拷进用户缓冲区，再由 CPU 从用户缓冲区拷进 socket 的发送队列，最后经 DMA 送到网卡；其中两次 DMA 拷贝由设备与总线完成，CPU 只负责下指令，真正消耗 CPU 周期与内存带宽的是中间那两次 CPU 拷贝。

这四次拷贝对应四次上下文切换，`read()` 从用户态陷入内核是一次切换，处理完返回用户态是第二次，`write()` 再陷入是第三次，返回是第四次；每次切换都要保存与恢复寄存器、切换内核栈、重新装载页表相关状态，在开启了内核页表隔离的机器上还要付出额外的地址空间切换代价。

先算那两次 CPU 拷贝的成本，拷贝一次数据意味着先用读操作把源数据读进缓存再写进目标地址，一条 10 Gbps 的链路换算成字节是每秒 1.25 GB，两次 CPU 拷贝叠加起来，内存总线每秒要承受约 5 GB 的读写流量，这还没有算上缓存污染与指令开销。

现代服务器的内存带宽远高于这个数字，但单核 `memcpy` 的吞吐、数据流经 L1 与 L3 时把应用热数据挤出去的成本、以及拷贝期间核上无法执行其他工作的机会成本，叠加起来就是万兆网卡时代 CPU 最先被打满的原因之一。

拷贝成本在整条路径里常常被 I/O 等待掩盖，只有当 `perf top` 里出现大量 `copy_user_generic`、`memcpy`、`skb_copy_bits` 一类符号，或者 CPU 利用率跟着吞吐线性抬升时，才说明瓶颈真的落在内存搬运上。

测零拷贝收益时如果把磁盘预热、TCP 窗口与网卡卸载混在一起，你很容易把别的优化的功劳记到拷贝头上，比较稳妥的做法是先用 `perf` 与 `strace -c` 确认基线是 CPU 拷贝受限，再切换接口。

接下来要问的是，这四次拷贝里哪几次是必需的，哪几次是纯粹的历史包袱。

第一次 DMA 拷贝把数据从磁盘搬进内存，是设备与内存之间的物理传输，没有它数据进不了内存；第四次 DMA 拷贝把数据从 socket 发送队列搬到网卡，是数据离开主机的唯一路径，这两次拷贝由硬件完成，零拷贝技术无法取消，也不应该取消。

**四次拷贝里只有两次 CPU 拷贝是理论可省的，两次 DMA 拷贝是硬件搬运的底线。**

真正可以被质疑的是第二次与第三次 CPU 拷贝，第二次拷贝的存在理由是用户态与内核态的内存隔离，应用不能直接访问内核的页缓存，所以内核必须把页缓存里的数据复制一份到应用能读的缓冲区。

这个隔离对「应用需要处理数据」的场景是必要的，但对「应用只是把文件原样转发到网络」的场景，数据进用户态转了一圈，一个字节都没有被修改，又被原样送回内核，这次拷贝就是纯粹的开销。

第三次拷贝的存在理由是所有权与生命周期的分离，`write()` 返回之后用户缓冲区就可以被应用复用或释放，内核必须把数据拷进自己的 socket 缓冲区，才能让数据在应用不再持有缓冲区之后继续被发送。

如果数据始终留在页缓存里不动，而让 socket 直接引用页缓存中的页面，生命周期问题就可以用引用计数解决，`sk_buff` 的页片段机制正是为这种共享而生的。

这两个理由也解释了为什么零拷贝不是单纯的代码技巧，它必须同时改动数据的所有权与生命周期，一旦引用关系改变，接口的返回语义、错误处理与内存记账都要重新定义。

`sk_buff` 除了在连续线性内存里保存协议头之外，还能通过 `skb_shared_info` 里的 `frags[]` 数组引用最多 17 个页片段，每个 `skb_frag_t` 记录一个页面的指针、页内偏移与长度。

这个结构让「协议头在 skb 线性区、数据体在页缓存或用户页里」成为可能，TCP 发送路径与网卡驱动只要把页片段映射成 DMA 描述符，数据体就可以原地不动地被发出去。

页片段的数量上限 `MAX_SKB_FRAGS` 在 4 KB 页的 x86_64 上通常是 17，这个上限决定了单个 skb 能引用多少页，超大块数据会被切成多个 skb，由协议栈按 MSS 与发送窗口依次交给网卡。

协议的头部仍然要逐层构造，TCP 校验和可以交给网卡或软件 offload，但选项字段、分段头与路由决策都还在 CPU 上完成，零拷贝省的是数据体，不是协议栈的全部工作。

**零拷贝的真实含义是零次 CPU 拷贝，而不是零次搬运。** 数据从磁盘进内存、从内存上链路这两次 DMA 搬运在任何实现里都不会消失，`sendfile`、`splice` 与 `MSG_ZEROCOPY` 省掉的是 CPU 亲手搬字节的那两次拷贝，以及随之而来的用户态往返；行业语境里的 zero-copy，准确的说法是 zero CPU copy。

这条边界也决定了**零拷贝的适用前提：数据必须能够在用户态完全不参与的情况下被转发**，一旦应用需要查看、修改、加密、压缩或者重新分帧，数据就必须进入用户缓冲区，零拷贝链条随之中断。

后面讲 `kTLS` 与加密边界时你会看到，同一个文件服务在明文 HTTP 下可以走 `sendfile`，换成用户态 TLS 之后就不得不回到 `read()` 加 `write()` 的四次拷贝路径。

把零拷贝技术的演进按时间铺开，可以看到每一个新接口都在回答上一代留下的缺口。

1999 年随 Linux 2.2 引入的 `sendfile` 把文件到 socket 的搬运收进一次系统调用，2006 年随 2.6.17 落地的 `splice`、`vmsplice` 与 `tee` 用管道把页引用搬运推广到任意 fd 组合，这两个阶段解决的是「CPU 不要把数据搬两遍」与「零拷贝要能覆盖任意 fd 组合」。

2016 年随 4.5 引入的 `copy_file_range` 把内核态复制从网络拉回文件系统，2017 年随 4.13 与 4.14 合入的 `kTLS` TX 与 `MSG_ZEROCOPY` 分别补上加密与用户内存两个缺口，2019 年随 5.1 引入的 `io_uring` 与 6.0 的 `IORING_OP_SEND_ZC` 把异步提交与完成通知纳入同一套契约。

**零拷贝的演进方向始终是把字节搬运换成页引用，再把页引用交给硬件或完成队列去管理。**

把常见接口放在同一张账本里对照，可以先把每个方案省掉的那一拷看清楚。

| 方案 | DMA 拷贝 | CPU 拷贝 | 上下文切换 | 数据对应用可见 |
| :--- | :--- | :--- | :--- | :--- |
| `read` 加 `write` | 2 | 2 | 4 | 是，拥有副本 |
| `mmap` 加 `write` | 2 | 1 | 约 4，含映射调用 | 是，共享映射 |
| `sendfile` 无 SG-DMA | 2 | 1 | 2 | 否 |
| `sendfile` 加 SG-DMA | 2 | 0 | 2 | 否 |
| `splice` 管道接力 | 2 | 0 | 至少 4，按次数累加 | 否，页引用 |
| `MSG_ZEROCOPY` | 2 | 0 | 与 `send` 相同 | 是，受完成通知约束 |

这张表里 DMA 一栏恒为 2，正对应前面说的硬件搬运无法取消；切换次数一栏里 `sendfile` 只有 2 次，因为整个数据路径收敛进了一次系统调用，`splice` 需要两次系统调用把数据从文件接力到管道再接力到 socket，切换次数不会比 `read` 加 `write` 更少，它的收益全部在 CPU 拷贝上。

最右边的「数据对应用可见」是选型时的第一分岔，应用需要看数据、改数据就落在表的上半区，纯转发则落在下半区。

还有一个容易被忽略的维度是数据在 Page Cache 里的温度，前面的账本默认数据已经在页缓存里，命中页缓存时 `sendfile` 的传输是纯内存速度，未命中时仍要等待磁盘或 SSD 把数据读进页缓存。

我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 那一篇里讲过预读、脏页回写与 `posix_fadvise` 的机制，这里只需要记住，零拷贝只改变数据在内存里怎么被搬运，不改变数据从磁盘读进来的速度。

在进入各个接口之前，还要先扣掉两个常见误解，第一个误解是把零拷贝当成「不拷贝」，实际上 DMA 搬运、协议头构造、校验和计算都还在，只是数据体的字节不再被 CPU 复制；第二个误解是把零拷贝当成通用加速开关，它对大块、连续、无需用户态加工的数据流最有效，对小消息、随机小 IO 与必须改写的场景往往没有收益，甚至可能因为额外的页固定与通知开销而变慢。

了解了账本与边界，接下来我们按「每次能省掉哪一拷」的顺序，先看最接近传统写法的 `mmap` 加 `write`，再看把路径收进内核的 `sendfile` 与 SG-DMA，然后看用管道推广到任意 fd 组合的 `splice` 家族，最后看新一代接口与失效边界。

## mmap 与 write：用映射消掉页缓存到用户区的一次拷贝

`mmap` 加 `write` 的思路直接来自对第二次 CPU 拷贝的质疑，既然拷贝只是因为用户态不能直接访问内核页缓存，那就用 `mmap()` 把文件的页缓存映射进进程的地址空间，让用户代码通过虚拟地址直接看到页缓存里的页，数据本身仍然只有一份。

下面这段代码建立映射后直接把映射区的地址交给 `write()`，省掉了 `read()` 把页缓存拷进用户缓冲区的那一步。

```c
int fd = open(path, O_RDONLY);
struct stat st;
fstat(fd, &st);
char *addr = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
if (addr == MAP_FAILED) { perror("mmap"); return -1; }

size_t off = 0;
while (off < (size_t)st.st_size) {
    ssize_t n = write(sock_fd, addr + off, st.st_size - off);
    if (n <= 0) break;
    off += n;
}
munmap(addr, st.st_size);
```

这里的 `mmap()` 并不立即把整个文件读进内存，它只是在进程的页表里建立一段虚拟内存区域，把这段区域与文件的 `address_space` 关联起来；当 `write()` 第一次从映射区读取某个页时，CPU 触发缺页异常，内核的 `filemap_fault()` 在页缓存里找到或读入对应的 folio，再把这个物理页的页表项填进进程的页表，后续访问就命中页表了。

把这条路径画出来，你可以看到映射关系替代了数据拷贝的位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    DISK["磁盘"] -->|"① DMA 拷贝"| PC["Page Cache<br/>物理页"]
    PC -.->|"建立页表映射<br/>无数据拷贝"| MAP["进程虚拟地址空间<br/>mmap 映射区"]
    MAP -->|"② CPU 拷贝<br/>write 时拷入 skb"| SB["socket 发送队列"]
    SB -->|"③ DMA 拷贝"| NIC["网卡"]
    APP["应用代码"] -->|"通过指针访问"| MAP

    classDef disk fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef mem fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef cpu fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class DISK,NIC disk
    class PC,MAP,SB mem
    class APP cpu
```

如上图所示，用户态看到的映射区与内核的 Page Cache 指向同一批物理页，虚线表示的是页表映射而不是拷贝，`write()` 仍然要把映射区里的内容拷进 socket 的发送队列，所以 `mmap` 加 `write` 的账本是 2 次 DMA 加 1 次 CPU 拷贝，数据路径上的拷贝次数比 `read` 加 `write` 少了一次。

`splice` 之前，`mmap` 加 `write` 是最容易在应用代码里落地的优化，它保留了用户态读写数据的灵活性，又消掉了页缓存到用户缓冲区的一次拷贝；不过这份灵活性是带着代价来的，下一节就把映射本身的开销摊开看。

第一笔代价是缺页异常，映射区建立时页表项是空的，第一次访问每一页都要触发一次缺页，内核要在页缓存里查页、建立页表项、更新页表，单次缺页的成本在微秒量级。

对一个几百 MB 的文件，几万次缺页叠加起来就是几十毫秒，若访问是随机的小块，缺页风暴会把省下来的那次拷贝时间全部吃掉。

`MAP_POPULATE` 可以在建立映射时一次性把页表项填好，省掉后续逐页缺页的开销，代价是建立映射的调用变慢并且一次性把整个文件的工作集拉进内存；`MADV_SEQUENTIAL` 与 `MADV_WILLNEED` 则分别提示内核放大预读窗口与提前读入，适合顺序扫描与预知访问范围的负载。

第二笔代价是 TLB 与页表压力，映射区会占用进程的虚拟地址空间与页表项，大文件映射让 TLB 覆盖的工作集变大，TLB miss 随之上升；进程的映射数量还会受到 `/proc/sys/vm/max_map_count` 的约束，默认值通常是 65530，映射很多小文件的服务需要留意这个限额。

第三笔代价是映射管理的系统调用与生命周期成本，`mmap()` 与 `munmap()` 都要修改进程的页表并在必要时做 TLB shootdown，映射建立后若文件被 `truncate()` 截断，继续访问被截掉的那部分映射地址会让内核向进程发送 `SIGBUS`，而不是返回一个可处理的错误码。

日志轮转、临时文件清理与并发截断是这类崩溃的常见来源，使用映射读写可能被外部修改的文件时，必须在文件生命周期上做约定或者注册信号处理。

映射区的生命周期也影响排障，Java 的 `MappedByteBuffer` 依赖 Cleaner 与 GC 释放映射，`munmap` 的时机并不由应用直接控制；同一进程映射过多文件会撞上 `max_map_count`，映射区被文件截断时又会收到 `SIGBUS`，这些症状在日志轮转与索引重建的进程里都很常见。

`mmap` 的两种模式也决定了写入之后的持久化语义，`MAP_SHARED` 写入的是页缓存里的页，脏页会在后续由回写机制刷盘，应用需要用 `msync(MS_SYNC)` 或 `fsync()` 等它完成；`MAP_PRIVATE` 的写入走写时复制，产生的是匿名页，不会再回到文件里，`msync()` 也管不到它。

关于脏页回写、`fsync` 的承诺链与容器内存记账，我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 那一篇里已经拆过，这里只强调映射页同样属于页缓存，一样要面对回写与回收。

**mmap 用页表映射替代了一次数据拷贝，代价落在缺页与 TLB 上。** 映射不是无成本的捷径，它把一次连续的拷贝拆成每页一次缺页，再把页表管理的成本摊到整个映射生命周期里，理解这一点才能判断什么时候该用它、什么时候该退回 `read()` 加 `write()`。

这些代价并不妨碍 `mmap` 在特定场景里成为好选择，它适合「应用需要看见数据、需要随机访问、希望复用页缓存」的负载，例如数据库访问索引文件、消息队列读取索引段、或者服务需要在发送前对部分数据做校验与改写。

Java 的 `MappedByteBuffer` 就是 `mmap` 的封装，Kafka 的索引文件与 RocketMQ 的存储层都用它把索引或消费位置映射进内存，省掉了读写系统调用与一次拷贝。

反过来，如果应用只是把文件原样发到网络、完全不看内容，那么 `mmap` 的灵活性就是白付的成本：你仍然要付缺页、TLB、映射管理与 `SIGBUS` 的麻烦，还要在一次 `write()` 里把映射区拷进 socket。

纯转发场景的下一步是 `sendfile`，它把用户态这一层整个拿掉，让数据从页缓存直接接到 socket。

还有一个边界值得单独说一句，`mmap` 只能用于支持映射的文件或共享内存对象，socket 不能被映射；映射区的大小与偏移也要按页对齐，`mmap()` 的 `offset` 必须是页大小的整数倍。

映射并不让数据「进入用户态」，它只是让用户态拿到了访问页缓存的窗口，所以从数据所有权上看，`mmap` 加 `write` 仍然是「用户态参与、内核拷贝」的模式，只是少了一次复制。

## sendfile 与 DMA gather：让页缓存直接接到网卡

`sendfile()` 把「文件到 socket」的搬运收敛进一次系统调用，它的原型是 `ssize_t sendfile(int out_fd, int in_fd, off_t *offset, size_t count)`，从 Linux 2.2 开始提供，`offset` 既是入参也是出参，调用前指向起始偏移，调用后被内核更新到读到的位置。

下面这段循环把一个大文件分块发出去，注意每次调用都会推进 `offset`，调用方因此可以实现断点续传。

```c
off_t offset = 0;
while (offset < file_size) {
    ssize_t n = sendfile(sock_fd, file_fd, &offset, 1 << 20);
    if (n < 0) {
        if (errno == EINTR || errno == EAGAIN) continue;
        break;
    }
    if (n == 0) break;
}
```

`sendfile()` 对参数有明确的限制，`in_fd` 必须是支持 `mmap` 语义、能提供页引用的文件，普通文件与块设备可以，socket 不行；`out_fd` 在 Linux 2.6.33 之前必须是 socket，之后放宽为任意可写文件，5.12 起还可以是管道并转交给 `splice()` 处理。

这个原语的设计目标非常具体，就是把「文件内容原样进入网络」这件事做成一条最短路径，不提供读写数据、拼接协议头或者修改内容的回调。

**sendfile 把用户态从数据路径上整个拿掉，让页缓存直接接到协议栈。** 应用只提交文件描述符、偏移与长度，数据体不再经过用户缓冲区，协议栈与网卡驱动拿到的是页引用，用户态的参与只剩一次系统调用。

内核里 `sendfile()` 的实现经过多次重构，在 6.x 的内核里 `do_sendfile()` 会把 `out_fd` 交给 `do_splice_direct()`，由它用一根进程私有的管道把文件页引用直接交给 socket 的 `splice_write`，socket 这一端的 `splice_to_socket()` 再把管道里的页组织成 `bio_vec` 数组，以 `MSG_SPLICE_PAGES` 标志调用 `sock_sendmsg()`。

也就是说，现代的 `sendfile` 其实是复用 `splice` 机制完成页引用搬运的，应用看到的是一个系统调用，内核里走的是一条页引用接力。

这条路径也解释了版本差异，Linux 6.5 之后 TCP 的 `sendpage` 操作被移除，socket 发送页引用的统一入口变成了 `MSG_SPLICE_PAGES`，读旧代码时看到的 `sock_sendpage` 与 `tcp_sendpage` 在新内核里已经不再是主路径。

TCP 收到这些页引用之后，会把数据页挂进 `sk_buff` 的页片段数组，协议头仍然放在 skb 的线性区里，数据体本身不进入 skb 的线性缓冲。

到了网卡驱动这一层，驱动把 skb 的线性区与页片段分别映射成 TX 描述符环里的描述符，交给网卡的 DMA 引擎；如果网卡支持 scatter-gather DMA，引擎会按描述符列表把协议头与多个数据页从不同地址收集起来，在网卡内部组装成完整的帧发送出去。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    DISK["磁盘"] -->|"DMA 拷贝"| PC["Page Cache<br/>数据页"]
    PC -->|"页引用<br/>splice 私有管道"| SKB["sk_buff<br/>线性区存协议头"]
    SKB -->|"页片段映射为描述符"| NIC["网卡 DMA 引擎"]
    PC -.->|"SG-DMA gather<br/>直接读页缓存页"| NIC
    NIC -->|"组装成帧发出"| ETH["物理链路"]
    CPU["CPU"] -.->|"只构造头部、页引用与描述符"| SKB

    classDef data fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef hw fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef cpu fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class DISK,PC,NIC,ETH hw
    class SKB,CPU data
```

如上图所示，协议头与数据体在网络卡的 DMA 引擎里合流，CPU 从头到尾只负责构造头部、把页挂成 skb 的页片段、填写 DMA 描述符，从不触碰数据体；这张图成立的前提是网卡支持 scatter-gather DMA，如果网卡只能 DMA 一段连续内存，内核就不得不把页片段复制或线性化到连续缓冲里，零 CPU 拷贝的账本就退化成一次 CPU 拷贝。

SG-DMA 的能力依赖网卡与驱动，检查方法很直接，`ethtool -k` 输出里的 `scatter-gather` 字段就是这张车票。

```bash
$ ethtool -k eth0 | grep -E 'scatter-gather|tcp-segmentation-offload|generic-segmentation-offload'
scatter-gather: on
tcp-segmentation-offload: on
generic-segmentation-offload: on
```

上面输出里的 `scatter-gather: on` 表示网卡与驱动支持从多个地址收集数据，`tcp-segmentation-offload` 与 `generic-segmentation-offload` 则决定大块数据能否由网卡或软件协议栈按 MSS 切分，三者共同决定 `sendfile` 能不能抵达「2 次 DMA 加 0 次 CPU 拷贝」的终点。

云环境里的虚拟网卡、老旧的半虚拟化设备或者被关闭了卸载特性的网卡，可能让 scatter-gather 处于关闭状态，同一份代码的收益会因此打折。

**sendfile 能否达成零 CPU 拷贝，取决于网卡是否支持 scatter-gather。** 没有这项能力时，内核必须把页片段复制或线性化到连续缓冲里，`sendfile` 会退化成省掉用户态往返、但仍保留一次内核拷贝的版本。

skb 的页片段模式还有一层内存记账上的差异，协议头所在的线性区与页片段都会计入 skb 的 `truesize`，进而计入 socket 的 `sk_wmem_alloc` 与发送缓冲区额度。

所以 `sendfile` 虽然不拷贝数据，仍然要受 `SO_SNDBUF`、`tcp_wmem` 与对端接收窗口的约束，发送缓冲区满时 `sendfile` 一样会返回 `EAGAIN` 或者阻塞，应用仍然要处理背压；`sendfile` 省的是 CPU 拷贝，不是把网络流控也一起省掉。

在 TCP 这一侧，`sendfile` 生成的数据段同样受 MSS、拥塞窗口与 Nagle 算法的约束。

Nginx 之类静态文件服务器通常会把 `sendfile`、`tcp_nopush` 与 `tcp_nodelay` 一起配置，用 `tcp_nopush` 让协议栈把文件数据与响应头攒成接近 MSS 的段再发，避免每个批次都带一个不满的尾巴段，再按场景决定是否关闭 Nagle 以降低小响应的延迟。

```nginx
sendfile on;
tcp_nopush on;
tcp_nodelay on;
```

上面三行配置各管一段，`sendfile` 决定文件内容走内核零拷贝路径，`tcp_nopush` 对应内核的 `TCP_CORK`，让协议栈在发送前尽量攒满段，`tcp_nodelay` 对应 `TCP_NODELAY`，避免 Nagle 把小块响应压住。

把它们放在一起看，`sendfile` 只解决数据在主机内怎么搬，数据什么时候进入网络、每段装多少字节仍然由 TCP 的参数与连接状态决定。

`sendfile` 与 Page Cache 的关系是双向的，命中页缓存时它从内存直接发包，热文件的吞吐可以压到内存带宽；未命中时它仍然要触发文件系统读盘与预读，冷文件的吞吐由磁盘决定。

大文件流式发送还会把页缓存里的热数据挤出去，应用可以用 `posix_fadvise()` 的 `POSIX_FADV_SEQUENTIAL`、`POSIX_FADV_WILLNEED` 与 `POSIX_FADV_DONTNEED` 提示内核，关于这些接口与预读窗口的细节，我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 里已经展开。

页引用模式下还有一个容易被忽视的资源账，页缓存里的页在被挂进 skb 之后会持有引用，直到网卡 DMA 完成、skb 被释放才归还，这段时间里内核的内存回收不能把这一页丢掉。

高并发的大文件发送会同时钉住大量页缓存页，表现为机器内存紧张但 `buff/cache` 居高不下，容量规划时要把热文件工作集与正在发送的在途数据一起算进内存预算，而不是只看进程的 RSS。

`sendfile` 的限制同样明确，它不能修改数据，不能在发送前加密、压缩或重新分帧，一旦链路要求 TLS、gzip 或者应用层协议封装，数据就必须进入用户态，零拷贝路径随之断开；它要求输入是普通文件，不能直接把用户态缓冲区发出去；发送途中文件被截断时，读取可能得到短页或者提前结束，日志类「边写边发」的服务要为此设计一致性策略，Kafka 让日志段文件保持不可变，就是为了绕开这类并发问题。

`sendfile()` 的错误码同样需要处理，输入输出类型不合法会返回 `EINVAL`，内核或文件系统没有提供对应操作可能返回 `ENOSYS`，偏移超过文件最大长度会返回 `EOVERFLOW`，非阻塞 socket 发送缓冲区满时返回 `EAGAIN`；把这些错误一股脑当成连接断开处理，往往会把正常的背压变成不必要的重连。

这些限制并不影响 `sendfile` 在它擅长的场景里的地位，静态资源服务、CDN 回源、日志段分发、备份文件传输这些负载的共同点是「文件内容原样出网」，它们只需要把页缓存的页交给网络，不需要在用户态再次加工。

下面这段 `strace` 输出展示了 `sendfile` 在一次请求里的形态，系统调用参数里的数字分别是输出 fd、输入 fd、偏移指针与字节数。

```bash
$ strace -e trace=sendfile -p 1234
sendfile(9, 5, [0], 1048576) = 1048576
sendfile(9, 5, [1048576], 1048576) = 1048576
sendfile(9, 5, [2097152], 445644) = 445644
```

这三行输出对应一个 2.5 MB 文件被分三次发完，`= 1048576` 表示每次实际发送的字节数，方括号里的 `[0]`、`[1048576]` 是内核回写的文件偏移；整个过程中用户态没有读入任何文件内容，只提交了三次 `sendfile` 调用，这也解释了为什么它的上下文切换会从四次降到两次。

工业界对 `sendfile` 的使用几乎覆盖了所有「文件到网络」的高吞吐场景，Kafka 的 Broker 把日志段发给消费者时，Java 的 `FileChannel.transferTo()` 在 Linux 上落到 `sendfile`，消息字节流不进入 JVM 堆，Broker 的 CPU 只负责页引用与协议头；Nginx 的静态文件服务打开 `sendfile on` 后走同一条路径；Netty 的 `FileRegion` 也是对 `FileChannel.transferTo()` 的封装。

[[中间件/Kafka/02 日志存储引擎——Segment、索引与零拷贝|Kafka 的日志存储引擎]] 与 [[中间件/Nginx/01 事件驱动模型：epoll 与 Master-Worker 进程架构|Nginx 的事件驱动模型]] 里分别从存储格式与服务架构的角度讲过这条链路，这里只保留数据面的判断。

观测 `sendfile` 服务的代价，可以用 `ss -tinm` 看发送队列与 `skmem`，用 `perf top` 看 `skb_copy_bits`、`tcp_sendmsg`、`copy_user_generic` 的占比，用 `/proc/meminfo` 看 `Cached` 与 `Dirty` 随流量的变化；如果 `skmem` 的 `w` 一列持续增长而吞吐上不去，瓶颈往往在 socket 发送缓冲区或者对端窗口，而不在拷贝本身。

不过 `sendfile` 并不是「打开就零拷贝」的魔法，它的收益取决于网卡是否支持 scatter-gather、数据是否命中页缓存、发送前是否需要用户态加工以及协议栈是否开启了分段卸载；把这些变量固定之后再比较基准，才能知道一次优化到底省下了几次 CPU 拷贝，而不是把磁盘预热、TCP 窗口调整或者 GSO 的收益错记到零拷贝头上。

## splice、vmsplice 与 tee：把管道当作页引用的转运站

`sendfile` 的通用性有一个先天限制，它把「文件到 socket」这条路径写死在接口语义里，输入必须是普通文件、输出必须是可写文件或 socket，想把 socket 的数据转发到另一个 socket、想把文件的数据先送进管道再分发给多个消费者，`sendfile` 就无能为力了。

Linux 2.6.17 引入的 `splice()` 给出了更通用的答案，它用一根管道作为所有支持拼接的 fd 之间的中转站，任何一端都可以是文件、socket、设备或者管道，数据以页引用的形式在管道槽位间移动。

`splice()` 的调用形态是 `splice(fd_in, off_in, fd_out, off_out, len, flags)`，要求输入与输出里至少有一个是管道，两个文件之间不能直接拼接，必须先接到管道再拼出去；下面这段代码演示了文件到 socket 的两次接力。

```c
int p[2];
pipe(p);
loff_t file_off = 0;

while (remaining > 0) {
    ssize_t n = splice(file_fd, &file_off, p[1], NULL, 65536, SPLICE_F_MOVE);
    if (n <= 0) break;
    ssize_t m = splice(p[0], NULL, sock_fd, NULL, n, SPLICE_F_MOVE);
    if (m <= 0) break;
    remaining -= m;
}
```

这两次调用把数据的搬运拆成了「文件到管道」与「管道到 socket」两段，第一段把文件页缓存里的页引用挂进管道的 `pipe_buffer` 槽位，第二段把槽位里的页引用交给 socket 的发送路径；管道里流动的不是数据字节，而是页面指针、偏移与长度。

`SPLICE_F_MOVE` 是提示内核尽量移动页引用而不是复制，实际行为依文件系统与内核版本而定，`SPLICE_F_NONBLOCK` 让调用在管道满时返回 `EAGAIN`，`SPLICE_F_MORE` 提示后续还有数据，`SPLICE_F_GIFT` 则用于 `vmsplice()` 的页所有权转移。

管道在内核里是一条由 `pipe_inode_info` 描述的环形缓冲区，槽位是 `pipe_buffer` 结构，每个槽位记录页指针、页内偏移、长度、页操作表与标志位，默认的环形大小是 16 个槽位、按 4 KB 页计算约 64 KB。

这个容量可以通过 `fcntl(fd, F_SETPIPE_SZ, size)` 调整，上限受 `/proc/sys/fs/pipe-max-size` 约束，默认通常是 1 MB，普通用户不能超过这个值。

```c
struct pipe_buffer {
    struct page *page;       /* 指向数据所在的物理页 */
    unsigned int offset;     /* 页内起始偏移 */
    unsigned int len;        /* 这一段数据的长度 */
    const struct pipe_buf_operations *ops; /* 页的确认与释放操作 */
    unsigned int flags;      /* GIFT、LRU、CAN_MERGE 等标志 */
    unsigned long private;
};
```

`pipe_buffer` 里没有存放数据本身，只存放「哪一页、从哪开始、多长」以及一组操作函数；管道满时写入方睡眠，管道空时读取方睡眠，这套等待队列与原语的复用让 `splice` 可以像普通 `read` 与 `write` 一样阻塞，但移动的是页引用。

管道满时 `splice` 会睡眠等待读取方腾出槽位，管道空时读取方会等待写入方填入页引用，`SPLICE_F_NONBLOCK` 让调用在无法推进时立刻返回 `EAGAIN`；用 `F_SETPIPE_SZ` 调整容量时还要受 `/proc/sys/fs/pipe-max-size` 限制，普通用户超过限额会得到 `EPERM`。

`splice` 家族还有两个成员分别补齐方向，`vmsplice()` 把用户态内存页钉住后送入管道，`tee()` 则把一根管道里的页引用复制到另一根管道而不消费原数据。

把三者画在一起，就能看出管道作为「内核数据总线」的完整形态。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    F["文件页缓存"] -->|"splice ①<br/>页引用移入"| P1["管道缓冲<br/>16 个 page 槽位"]
    U["用户态内存<br/>iov"] -->|"vmsplice<br/>钉住用户页"| P1
    P1 -->|"splice ②<br/>页引用移出"| S["socket 发送队列"]
    P1 -->|"tee<br/>复制页引用不消费"| P2["第二根管道"]
    P2 -->|"splice"| F2["目标文件或另一 socket"]
    S -->|"DMA"| NIC["网卡"]

    classDef buf fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef data fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class P1,P2 buf
    class F,U,S,F2,NIC data
```

如上图所示，文件页、用户页都可以成为管道的来源，`tee()` 让同一份页引用同时流向两个消费者，`splice()` 负责把页引用从一个 fd 搬到另一个 fd；这张图里没有任何一条箭头表示「复制数据」，所有箭头搬运的都是页面引用与长度。

**splice 让管道成为内核里的页引用总线。** 管道不拥有数据，它只持有页面指针、偏移与长度，`splice()` 与 `tee()` 在槽位之间移动或复制这些引用，数据体在整条链路上保持原地不动。

`vmsplice()` 补上的是「用户内存到内核」这一方向，它把用户态 `iovec` 指向的页通过 `get_user_pages()` 钉住，再包装成 `pipe_buffer` 挂进管道，`SPLICE_F_GIFT` 告诉内核这批页交给它、用户不再修改。

这里有一个必须遵守的契约，无论是否设置 `GIFT`，只要页还在管道里等待消费，用户就不能改写那块内存，否则在内核消费之前数据内容会悄悄变化；这个契约与 `write()` 的语义完全不同，后者在返回时已经把数据拷进内核，用户缓冲区可以立刻复用。

`vmsplice()` 的代价是页被钉住期间不能换出、不能参与回收，长时间不消费的管道会把用户页一直留在内存里；它对用户内存的页对齐、段数量与 `iovec` 布局也有要求，页未对齐时内核可能需要复制一部分数据到临时页，收益随之下降。

`tee()` 则把管道的读端引用复制到另一个管道，两个参数都必须是管道，它不消费源管道里的数据，只是把 `pipe_buffer` 复制一份并增加页的引用计数。

这个原语适合日志多路分发、录流旁听与同一份数据的多消费者场景，多个消费者各自读取自己的管道，最后一份数据被消费完时页引用才会释放。

`splice()` 在 socket 这一端的两个方向也有对应的内核实现，socket 到管道的方向由 `sock_splice_read()` 走到 TCP 的 `tcp_splice_read()`，它通过 `tcp_read_sock()` 与 `skb_splice_bits()` 把 skb 的页片段尽量以引用方式挂进管道，必要时才复制线性区数据；管道到 socket 的方向由 `splice_to_socket()` 把管道里的页组装成 `bio_vec` 数组，再以 `MSG_SPLICE_PAGES` 交给 `sock_sendmsg()`。

这两个方向合起来，代理服务器可以用 `splice(socketA, NULL, pipe_w)` 加 `splice(pipe_r, NULL, socketB)` 完成一次内核态转发，数据不需要进入用户态。

管道的中介地位也带来吞吐上限，默认 16 个槽位约 64 KB 的管道容量意味着一次 `splice` 搬运的批量有限，大文件传输需要在循环里反复接力，每次接力的系统调用与锁开销都要计入成本；调大管道容量能减少循环次数，但每个管道实例会占用更多内核内存，高并发短连接场景里频繁创建管道与调整容量并不划算。

这也是 `splice` 在工程里不如 `sendfile` 常见的原因之一，它更适合长生命周期的转发通道与需要多路分发的数据管道，而不是每条短连接都临时建一根管道。

`copy_file_range()` 解决的是另一个方向，文件到文件的内核态复制，它在 Linux 4.5 引入，4.5 到 5.2 只允许同一文件系统内的复制，5.3 做了大改，5.19 之后允许同一文件系统类型之间跨文件系统复制。

如果源文件系统支持 reflink，例如 XFS 与 Btrfs，`copy_file_range()` 可以把复制实现成范围引用的克隆，目标文件与源文件共享同一批数据块，直到某一方写入时才触发写时复制，物理拷贝被推迟到真正需要的时候。

```c
loff_t off_in = 0, off_out = 0;
while (remaining > 0) {
    ssize_t n = copy_file_range(fd_in, &off_in, fd_out, &off_out, remaining, 0);
    if (n < 0) {
        if (errno == EINTR) continue;
        break;                   /* 可能回退到用户态 read/write */
    }
    if (n == 0) break;
    remaining -= n;
}
```

这段循环与 `sendfile` 的循环形态相似，区别在于输出也是文件、偏移由两个变量分别维护；`copy_file_range` 返回 `EXDEV` 表示两端不在允许复制的文件系统范围内，返回 `EINVAL` 可能表示文件系统不支持范围克隆，应用通常要捕获这些错误并回退到普通的读写循环。

`ioctl()` 的 `FICLONE` 与 `FICLONERANGE` 也能做范围克隆，它们更直接地表达 reflink 语义，但不具备 `copy_file_range` 的通用回退路径。

`copy_file_range()` 的 reflink 语义还依赖文件系统，XFS 与 Btrfs 支持范围克隆，ext4 传统上只能走内核内拷贝，NFS 与 CIFS 在服务端支持时可以把复制交给远端执行；应用遇到 `EOPNOTSUPP` 或 `EXDEV` 时应当回退到读写循环，而不是把失败当成致命错误。

reflink 的价值在于把「复制」从数据面搬到了元数据面，虚拟机镜像克隆、容器镜像层共享、数据库快照与备份系统的增量副本都可以在毫秒级完成逻辑复制，物理数据块的复制被延迟到首次写入；这套思路与 `splice` 的页引用、`sendfile` 的页引用一脉相承，都是把「复制数据」换成「复制引用」，只是粒度从页、管道槽位扩大到了文件系统的 extent。

**reflink 把复制从数据面推迟到了元数据面。** 逻辑上的复制只需共享 extent，真正的数据块复制被推迟到某一方写入时，克隆与快照因此可以在毫秒级完成。

把 `sendfile`、`splice`、`copy_file_range` 与 `MSG_ZEROCOPY` 放在一起对照，可以更清楚地看出各自的边界。

| 维度 | `sendfile` | `splice` | `copy_file_range` | `MSG_ZEROCOPY` |
| :--- | :--- | :--- | :--- | :--- |
| 数据源与去向 | 文件到 socket 或文件 | 任意可拼接 fd，需经管道 | 文件到文件 | 用户内存到 socket |
| 调用次数 | 一次系统调用 | 至少两次接力 | 一次或多次循环 | 与普通 `send` 相同 |
| 中介结构 | 进程私有管道与 skb 页片段 | 管道环形槽位 | 内核复制或 reflink | 页固定与完成通知 |
| 数据对应用可见 | 否 | 否 | 否，但可继续操作文件 | 是，需等通知 |
| 典型场景 | 静态文件、日志段分发 | 代理转发、日志管道 | 镜像克隆、快照 | 大块用户数据发送 |

这张表里 `sendfile` 与 `splice` 的差异主要在通用性与调用次数，前者为最常见的「文件到网络」写死了一条一次调用的快路径，后者用管道换来了任意 fd 组合的能力；`copy_file_range` 把零拷贝从网络拉回存储，`MSG_ZEROCOPY` 则把页引用从文件扩展到用户内存。

四条路径的共性只有一个，数据体在抵达目的地之前没有被 CPU 逐字节复制。

除了这四类接口，内核里还有一条把「socket 到 socket」做到极致的路径，eBPF 的 sockmap 与 sk_msg 程序可以在 4.14 之后把接收路径上的数据直接重定向到目标 socket 的发送队列，连管道这个中介都省掉，常用于 sidecar 代理与云原生网关的流量加速。

它依赖 eBPF 与 socket 层钩子，适用面比 `splice` 更窄，但把「页引用与队列搬运」的思想推到了网络转发的最短路径上。

sockmap 的适用面比 `splice` 更窄，它只处理 socket 到 socket 的转发，还要依赖 eBPF 程序与较新的内核；它把引用搬运推进到不用管道的中介形态，但内核里仍然要复制 skb 元数据、维护队列与引用计数，省掉的只是数据体的字节复制。

## 新一代零拷贝：kTLS、MSG_ZEROCOPY、io_uring 与失效边界

前面几节的接口都围绕「文件到网络」或者「文件到文件」展开，而在真实服务里还有两类数据不在文件里，一类是用户态内存里的大块数据，一类是必须加密之后才能出网的明文数据。

Linux 在 4.13 到 6.x 之间补齐了这两块拼图，`kTLS` 把 TLS 的对称加密下沉到内核，`MSG_ZEROCOPY` 让用户态内存可以被 socket 引用，`io_uring` 则把异步提交与完成通知带进零拷贝的契约里。

`MSG_ZEROCOPY` 从 Linux 4.14 开始支持 TCP 与 UDP，它改变的是 `send()` 的语义，传统 `send()` 会把用户缓冲区拷进内核，返回之后用户缓冲区即可复用；带上 `MSG_ZEROCOPY` 之后，内核不再复制数据，而是把用户页钉住并挂进 skb 的页片段，等网卡 DMA 完成后再通知应用可以复用内存。

应用需要先通过 `SO_ZEROCOPY` 表明使用意图，再在发送时带上标志。

**MSG_ZEROCOPY 用页固定与完成通知换掉了逐字节拷贝。** 它把「写完就可以改缓冲区」的同步语义换成了「等通知才能改缓冲区」的异步契约，收益来自大块数据的页引用，代价来自页固定、引用管理与通知解析。

```c
int one = 1;
setsockopt(sock_fd, SOL_SOCKET, SO_ZEROCOPY, &one, sizeof(one));

ssize_t n = send(sock_fd, buf, len, MSG_ZEROCOPY);
if (n < 0 && errno == ENOBUFS) {
    /* optmem 上限或锁定页限额触顶，回退到普通 send */
}
```

这段代码里 `setsockopt()` 是一次显式意图声明，内核不会因为历史程序碰巧传了未定义标志就开启零拷贝；`send()` 返回时数据只是被内核引用，并没有完成发送，应用既不能改写 `buf`，也不能释放它，必须等待完成通知。

若 socket 的 `optmem` 限额或者用户的锁定页 `ulimit` 触顶，`send()` 会返回 `ENOBUFS`，这类错误应当回退到普通发送路径而不是无限重试。

完成通知走的是 socket 的错误队列，这与普通错误共用一条通道，所以通知的解析要用 `recvmsg(MSG_ERRQUEUE)` 读取 `sock_extended_err`，检查 `ee_origin` 是否为 `SO_EE_ORIGIN_ZEROCOPY`、`ee_errno` 是否为零，再从 `ee_info` 与 `ee_data` 取出完成的范围。

通知里的编号是每次 `send()` 调用递增的计数，不是字节偏移，连续的通知会被合并成一个区间，应用用 `recvmmsg()` 批量读取即可，不必每发一次就等一次。

```c
struct sock_extended_err *serr;
struct cmsghdr *cm = CMSG_FIRSTHDR(&msg);
if (cm && cm->cmsg_level == SOL_IP && cm->cmsg_type == IP_RECVERR) {
    serr = (struct sock_extended_err *)CMSG_DATA(cm);
    if (serr->ee_origin == SO_EE_ORIGIN_ZEROCOPY && serr->ee_errno == 0)
        release_buffers(serr->ee_info, serr->ee_data); /* 区间闭区间 */
}
```

这段解析逻辑里最容易被忽略的是 `ee_code` 里的 `SO_EE_CODE_ZEROCOPY_COPIED` 标志，它表示内核在某些条件下没有真正零拷贝，而是退化为一次拷贝；常见原因包括网卡不支持 scatter-gather、协议栈需要计算校验和、数据发往 loopback 或者设备要求线性 skb。

收到这个标志时，通知可能早于数据真正发送完成，应用应当把这一路连接上的后续发送改回普通路径，避免为没有收益的零拷贝继续支付固定页与通知开销。

读取通知时可以用 `poll()` 监听 `POLLERR` 再调用 `recvmsg(MSG_ERRQUEUE)`，连续的通知会按区间合并，应用用 `recvmmsg()` 一次取多条更省系统调用；通知的 `ee_errno` 被设为零，就是为了不阻塞后续的 send 与 recv，所以收到通知之后不要把错误队列当成异常通道处理。

`MSG_ZEROCOPY` 的经济账很明确，它把逐字节拷贝的成本换成了页固定、页引用管理与完成通知的成本，内核文档给出的经验阈值是单次写入大约 10 KB 以上再考虑启用，小块数据走这条路会因为通知开销反超拷贝成本。

除此之外，发往本机 loopback 的包一定会退化为延迟拷贝，因为接收方不读数据时内核不能无限期钉住发送方的页；要测出真实收益，测试必须跨主机或者至少跨网络命名空间经过真实设备，而不是在同一个进程里对着 loopback 发。

TLS 是零拷贝面对的最大变数，数年来 HTTPS 的普及让「文件内容原样发送」变成了「文件内容先加密再发送」，用户态的 OpenSSL 必须在发送前看到明文、执行 AEAD 加密并产出密文，于是数据路径从页缓存直接到 socket 变成了页缓存到用户缓冲区、用户缓冲区到密文缓冲区、密文缓冲区到 socket 的多次拷贝。

`kTLS` 把 TLS 的对称加密阶段下沉到内核，握手、证书校验与会话协商仍然留在用户态，握手完成之后应用通过 `TCP_ULP` 把连接交给 `tls` 上层协议，再用 `TLS_TX` 与 `TLS_RX` 设置密钥与序列号。

**kTLS 让 sendfile 在 HTTPS 场景重新可用。** 数据仍然留在页缓存与内核发送缓冲区之间，对称加密由内核完成，用户态不必为了加密把明文完整地读一遍再写回去。

```c
int sock = socket(AF_INET, SOCK_STREAM, 0);
setsockopt(sock, SOL_TCP, TCP_ULP, "tls", sizeof("tls"));

struct tls12_crypto_info_aes_gcm_128 info = { ... };
setsockopt(sock, SOL_TLS, TLS_TX, &info, sizeof(info));
/* 之后 send() 与 sendfile() 的数据由内核完成对称加密 */
```

这段设置的关键顺序是先加载 `tls` ULP 再设置 `TLS_TX`，内核只接管连接建立之后的对称加密，TLS 握手与证书管理不在内核里；`kTLS` 的发送方向在 Linux 4.13 合入，接收方向在 4.17 补齐，支持的密码套件与 TLS 版本随内核配置变化，部署前要核对内核版本、发行版配置与网卡卸载能力。

`TLS_TX` 之后内核按 TLS 记录的最大长度 16 KB 切分数据，`MSG_MORE` 可以让多个 `send()` 合并进同一条记录，`TLS_RX` 则要收齐一整条 record 才能解密；握手、证书校验、密钥更新与会话恢复仍然留在用户态，`kTLS` 只接管连接建立之后的对称加密段。

`kTLS` 与 `sendfile` 的组合是加密时代保住零拷贝的关键，内核文档明确说明设置 `TLS_TX` 之后 `sendfile()` 可以继续使用，内核会按 TLS 记录的最大长度 16 KB 切分文件数据并加密发送。

需要注意的是，`kTLS` 仍然要在内核里分配加密缓冲区并把明文加密成密文，它省掉的是明文进出用户态与用户态协议栈的拷贝，而不是把加密的 CPU 成本也消掉；若网卡支持 TLS 卸载，对称加密还可以进一步交给硬件，但支持范围与配置复杂度都比普通 scatter-gather 更高。

`kTLS` 的边界也很清楚，它只接管 TLS 的对称加密阶段，TLS 1.2 与 1.3 的 record 层、密码套件支持列表、密钥更新与握手状态都在用户态；应用若要压缩、签名、做应用层分帧或者改写内容，数据仍然要进用户态，`kTLS` 帮不上忙。

把 TLS 换成 QUIC 也是同样的逻辑，QUIC 把加密与传输放进了用户态协议栈，内核的 `sendfile` 无法直接处理 QUIC 的用户态帧，高性能 QUIC 实现往往要在用户态维护缓冲区并自己做批量发送。

`io_uring` 代表的是另一条演进方向，它从 Linux 5.1 开始提供异步提交与完成队列，把系统调用的提交与收割批量化，6.0 合入的 `IORING_OP_SEND_ZC` 把 `MSG_ZEROCOPY` 的语义纳入了统一的完成队列。

应用先通过 `IORING_REGISTER_BUFFERS` 注册缓冲区，提交 `IORING_OP_SEND_ZC` 请求，发送完成会先产生一个表示请求完成的 CQE，缓冲区真正可以复用时再产生一个带 `IORING_CQE_F_NOTIF` 标志的通告 CQE，两个事件分开，应用不能看到第一个 CQE 就释放缓冲区。

```c
struct io_uring_sqe *sqe = io_uring_get_sqe(&ring);
io_uring_prep_send_zc(sqe, sock_fd, buf, len, 0, 0);
io_uring_submit(&ring);
/* 发送完成 CQE 之后还有 NOTIF CQE，收到它才能复用 buf */
```

这段伪代码把 `SEND_ZC` 的契约压缩成三步，取提交队列项、提交、等两个完成事件；`io_uring` 的注册缓冲区还省掉了每次发送时的页固定与查找开销，适合把大块发送做成流水线的场景。

`io_uring` 同时提供 `IORING_OP_SPLICE` 一类的操作，把文件到文件、文件到 socket 的页引用搬运输进同一个异步框架，但这套接口的收益主要在系统调用次数与异步流水线，数据路径上省掉的拷贝与前面讲的一致。

`SEND_ZC` 的完成通知里，第一个 CQE 只代表请求已经交给协议栈，带 `IORING_CQE_F_NOTIF` 的那个 CQE 才代表缓冲区可以复用；如果只等第一个 CQE 就释放缓冲区，就会踩到数据在途被改写的问题，这与 `MSG_ZEROCOPY` 必须等错误队列通知是同一个契约。

新一代接口并没有改变零拷贝的失效边界，反而把这些边界暴露得更清楚，**零拷贝优化的是「数据不必被 CPU 复制」的路径，它不会让磁盘读得更快、不会降低网络 RTT、也不会让加密与压缩变得免费。**

下面几类场景就是它最常失效的地方。

第一类是小文件与高频小消息，单次传输只有几 KB 时，`sendfile` 与 `read` 加 `write` 的差距会被系统调用、页缓存查找与协议处理的固定成本稀释，某些负载下甚至测不出差别；`MSG_ZEROCOPY` 在小块数据上会因为页固定与通知开销反超拷贝成本，内核文档给出的 10 KB 阈值就是这类权衡的量化表达。

第二类是冷数据与首次访问，页缓存里没有文件内容时，传输的第一段瓶颈是磁盘或 SSD 的读带宽与预读效率，零拷贝只改变数据进入内存之后的搬运方式，无法缩短第一次从设备读入的时间；测零拷贝收益时必须把数据温度固定下来，热缓存、冷缓存与混合负载的基准不能直接比较。

第三类是必须经过用户态加工的场景，加密、压缩、协议改写、内容校验只要有一项发生在发送前，数据就必须进入用户缓冲区，`sendfile` 与 `splice` 的页引用链条随之中断；`kTLS` 只把 TLS 的对称加密下沉了一层，应用层自定义的加密、签名、压缩仍然需要用户态参与，遇到 HTTPS 与 gzip 同时开启的静态资源服务，零拷贝的收益通常会被这两段加工抵消。

第四类是页缓存与内存压力的耦合，`sendfile` 与 `splice` 持有的页引用会钉住页缓存页，高并发大文件服务的工作集可能超过机器的缓存容量，回收器回收不了正在发送的页，内存压力会表现为 `buff/cache` 很高、可用内存却下降；如果发送在途数据与热数据竞争同一批页，吞吐会出现断崖式波动。

容量规划时要把热文件工作集、在途发送数据与 socket 缓冲区一起算进内存预算，并用 `posix_fadvise()` 控制不再需要的缓存页。

**页缓存与在途数据一起构成零拷贝服务的内存工作集。** 只看进程 RSS 会低估这类服务的内存占用，排查与容量规划要把 `buff/cache`、`skmem` 与 cgroup 的 `file` 记账放在同一张图上。

第五类是虚拟化与容器环境下的设备差异，云主机的虚拟网卡、容器网络里的 veth 与隧道设备，对 scatter-gather、GSO、TSO 与校验和卸载的支持各不相同，`MSG_ZEROCOPY` 在 loopback 上还会强制退化为延迟拷贝；同一个服务在物理机上的零拷贝收益，到了关闭了卸载特性的虚拟机里可能只剩一半。

部署前用 `ethtool -k`、`ethtool -S` 与基准测试确认设备能力，比照搬调优文章里的参数更可靠。

第六类是 CPU 亲和性与 NUMA 的影响，零拷贝把 CPU 从搬字节里解放出来，但网卡中断、软中断与业务线程所在的核决定了 DMA 访问内存的局部性，页缓存页在 NUMA 节点 A、网卡队列与软中断在节点 B 时，跨节点的内存访问会吃掉一部分收益；容器里把业务 cpuset 与网卡中断绑到不同核，也会让释放出的 CPU 落在错误的核上。

这类问题与 [[Linux/网络协议栈与套接字/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC|高性能网络编程]] 里的多队列与中断调优是同一套方法。

验证零拷贝之前，先把变量固定成一张清单，数据温度、块大小、网卡卸载、CPU 亲和性与对比基线都要记录，否则一次切换接口带来的差异很容易被别的因素放大或者抵消。

```bash
$ ethtool -k eth0 | grep -E 'scatter-gather|tcp-segmentation-offload|generic-segmentation-offload'
scatter-gather: on
tcp-segmentation-offload: on
generic-segmentation-offload: on
$ ss -tinm 'sport = :443' | head -4
ESTAB 0 0 10.0.0.2:443 10.0.0.9:51234
	 skmem:(r0,rb2626560,t0,tb2626560,f4096,w0,o0,bl0,d0) cwnd:10
```

上面第一组输出确认网卡 scatter-gather 与分段卸载的状态，第二组输出里的 `w0` 与 `cwnd:10` 分别是发送队列占用与拥塞窗口，把这两组数字和 `perf top` 里的拷贝符号一起看，才能判断当前是不是 CPU 拷贝受限。

**选型的第一问不是哪个接口更快，而是数据要不要经过用户态加工。** 把这个问题放在最前面，后面的数据源、调用次数与 TLS 判断才有意义。

讲完边界，选型就可以收成一个三问框架，第一问是数据要不要经过用户态加工，要加工就回到普通的读写或者 `mmap` 加 `write`，加密场景额外检查 `kTLS`；第二问是数据源在哪里，普通文件到网络选 `sendfile`，用户内存大块发送选 `MSG_ZEROCOPY` 或 `io_uring` 的发送操作，文件到文件选 `copy_file_range` 与 reflink，任意 fd 之间转发选 `splice` 家族；第三问是链路里有没有 TLS，有 TLS 且只做对称加密，优先把 `kTLS` 与 `sendfile` 组合起来，否则接受用户态加密带来的额外拷贝。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    Q1{"数据要不要经过<br/>用户态加工？"}
    Q1 -->|"要"| Q2{"是否只是<br/>TLS 对称加密？"}
    Q2 -->|"是"| KT["kTLS 加 sendfile<br/>握手仍留在用户态"]
    Q2 -->|"否"| TRAD["read 加 write<br/>或 mmap 加 write"]
    Q1 -->|"不要"| Q3{"数据源是什么？"}
    Q3 -->|"普通文件到网络"| SF["sendfile<br/>配合 SG-DMA 与 tcp_nopush"]
    Q3 -->|"用户内存大块发送"| ZC["MSG_ZEROCOPY<br/>或 io_uring SEND_ZC"]
    Q3 -->|"文件到文件"| CFR["copy_file_range<br/>支持时走 reflink"]
    Q3 -->|"任意 fd 之间转发"| SP["splice 管道接力<br/>或 tee 多路分发"]

    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef a fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class Q1,Q2,Q3 q
    class KT,TRAD,SF,ZC,CFR,SP a
```

如上图所示，决策树的第一问就把「需要加工」与「纯转发」分成两半，第二问按数据源落位，第三问用 TLS 做最后校验；这张图只能帮你快速定位方案，真正的收益还要在真实负载上验证，尤其是数据温度、块大小、网卡卸载与 CPU 亲和性这几项变量，任何一项没固定，基准结果都可能是别的因素在起作用。

工业界的落位与这张决策树基本吻合，Kafka 的消费路径用 `FileChannel.transferTo()` 把日志段从页缓存交给 socket，Nginx 的静态资源用 `sendfile on` 与 `tcp_nopush on` 组合，Netty 的 `FileRegion` 对接的也是 `sendfile`，Go 标准库在 `net.TCPConn` 的 `ReadFrom` 里对 `*os.File` 走 `sendfile`，所以 `io.Copy(conn, file)` 在 Linux 上可以自动落到零拷贝路径；Redis 则始终不使用文件零拷贝，因为它的数据在用户态内存里、还要经过 RESP 协议拼装，零拷贝谱系帮不上忙，它的性能来自单线程事件循环与内存数据结构。

Redis 的路径是另一个极端的对照，它的数据全在用户态内存里、还要按 RESP 协议拼装，发送路径必须把内容拷进 socket，零拷贝对它的意义有限，它的性能来自事件循环与数据结构；Netty 的 `FileRegion` 与 Go 的 `TCPConn.ReadFrom` 则在各自运行时里把 `sendfile` 封装起来，应用写起来像普通拷贝，内核里走的是页引用。

把这些实现放在一起看，零拷贝从来不是某一个系统调用的开关，而是一次数据所有权的重新谈判：`sendfile` 把数据交给内核，`splice` 用页引用代替字节搬运，`MSG_ZEROCOPY` 让用户页被内核临时引用，`copy_file_range` 与 reflink 把物理复制推迟到写入时，`kTLS` 把加密下沉到发送路径。

每一次谈判都改变了接口契约与应用必须遵守的纪律，理解了所有权这条主线，再看后续出现的新接口，就只是同一套页引用与完成通知机制的重新组合。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 零拷贝的技术谱系与内核数据路径，包括 `read` 加 `write` 的四次拷贝与四次上下文切换、`mmap` 加 `write` 的映射替代拷贝、`sendfile` 与 SG-DMA 的页引用直达、`splice` 家族用管道搬运页引用、`copy_file_range` 与 reflink 的文件级克隆，以及 `kTLS`、`MSG_ZEROCOPY` 与 `io_uring` 这些新一代接口的契约与边界。

回顾整条主线，我们先从一次普通的文件转发出发，算清了 2 次 DMA 拷贝与 2 次 CPU 拷贝的账本，理解了用户态内存隔离与 socket 生命周期的分离是那两次 CPU 拷贝存在的原因，也理解了 `sk_buff` 的页片段为什么能让协议头与数据体分开存放；接着我们沿着「省掉哪一拷」的顺序看到了 `mmap` 用页表映射消掉第一次 CPU 拷贝的代价与边界，看到了 `sendfile` 把路径收进内核并用 SG-DMA 取消第二次 CPU 拷贝的前提，也看到了 `splice` 用管道把页引用搬运推广到任意 fd 组合、`copy_file_range` 把引用共享推进到文件系统的 extent 粒度。

随后我们进入加密与异步时代，看到 `kTLS` 如何把对称加密下沉到内核让 `sendfile` 在 HTTPS 场景重新成立，看到 `MSG_ZEROCOPY` 如何用页固定与错误队列完成通知把用户内存交给 socket，看到 `io_uring` 如何把提交与完成批量化并把发送完成与缓冲区复用通知拆成两个事件；最后我们把失效边界一一摊开，小文件、冷数据、用户态加工、页缓存压力、虚拟化设备差异与 NUMA 局部性，每一个都能让零拷贝的收益缩水甚至归零。

**零拷贝的本质，是把「复制数据」换成「共享引用与延迟复制」，让 CPU 从搬运工变成调度者。** 它优化的是一段特定路径：数据不必被用户态看见、不必被改写、只需从页缓存或用户页抵达网络或另一个文件；一旦业务要求数据被加密、压缩、校验或者重新分帧，数据就必须走进用户态，零拷贝的链条也就自然断开，理解这一点比记住任何一个接口的参数都重要。

在下一篇文章中，我会从数据面回到协议行为本身，走进 [[Linux/网络协议栈与套接字/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化|TCP 性能调优]]，看一看拥塞窗口、慢启动、Nagle 算法与收发缓冲区参数如何共同决定一条连接的真实速度，以及拷贝次数之外的协议参数为什么会成为吞吐与延迟的新瓶颈。

## 参考资料

1. Linux man-pages, `sendfile(2)`, `splice(2)`, `vmsplice(2)`, `tee(2)`, `copy_file_range(2)`, `mmap(2)`: https://man7.org/linux/man-pages/man2/sendfile.2.html
2. Linux Kernel Documentation, *MSG_ZEROCOPY*（`Documentation/networking/msg_zerocopy.rst`）: https://docs.kernel.org/networking/msg_zerocopy.html
3. Linux Kernel Documentation, *Kernel TLS*（`Documentation/networking/tls.rst`）: https://docs.kernel.org/networking/tls.html
4. Linux Kernel 源码, `fs/read_write.c`、`fs/splice.c`、`net/socket.c`、`net/ipv4/tcp.c`、`include/linux/skbuff.h`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git
5. Jonathan Corbet, *Zero-copy networking*, LWN.net, 2017: https://lwn.net/Articles/726917/
6. IBM developerWorks, *Zero Copy I: User-Mode Perspective*, 2003.
7. Jens Axboe 等, *splice、vmsplice 与 tee 相关内核补丁与 LWN 报道*, 2006: https://lwn.net/Kernel/Index/#Splice
8. Nginx 官方文档, `ngx_http_core_module` 中 `sendfile`、`tcp_nopush`、`tcp_nodelay` 指令说明: https://nginx.org/en/docs/http/ngx_http_core_module.html
