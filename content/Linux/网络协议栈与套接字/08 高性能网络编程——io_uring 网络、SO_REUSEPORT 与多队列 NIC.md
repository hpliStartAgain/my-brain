---
title: "08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC"
date: 2026-12-21
tags: [Linux, 网络, 性能优化, 内核, 并发编程]
keywords: [io_uring, SQPOLL, IOPOLL, SO_REUSEPORT, SO_REUSEADDR, RSS, RPS, RFS, XPS, busy polling, ring buffer, NAPI, SQE, CQE]
aliases: [高性能网络编程, io_uring 网络编程, SO_REUSEPORT 与多队列 NIC, 网络收包亲和性]
---

# 08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC

**摘要：**

在前面的文章中，我们沿着 `socket()`、`sk_buff`、软中断与 NAPI 走完了 Linux 网络包的完整收发路径，也在 epoll 那一篇里看清了就绪通知如何把等待与读写拆成两段；当协议栈本身不再是瓶颈时，限制一台服务器吞吐的往往就变成了三处结构性的固定成本，它们分别落在系统调用边界、监听 socket 的 accept 争用与单核收包的串行性上。本文从一台打不满 8 核网关的现场出发，依次拆开 io_uring 的共享内存环形队列、SQPOLL 与 IOPOLL 各自省掉的开销、固定缓冲与能力探测、以及容器 seccomp 带来的边界，辨析 SO_REUSEPORT 与 SO_REUSEADDR 的语义差异以及四元组哈希和 BPF 选择器，再把 RSS、中断亲和、RPS、RFS、XPS 与 busy polling 串成一条从网卡到应用的亲和链。读完之后，你应当能回答三个问题：三种手段各自在什么条件下才真正生效，一条连接为什么永远只能用一个队列，以及把它们拼在一起时哪一段会先断，而这些答案都会落到可以直接复现的命令与内核机制上。

## 一台打不满的网关：三种固定成本

在上一篇文章中，我为你详细讲解了 [[Linux/网络协议栈与套接字/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP|Linux 网络包从网卡 DMA 到 socket 接收队列的完整路径]]，也说明了软中断、NAPI 与 XDP 各自站在哪个位置；而在今天这篇文章中，我想把视角从「包怎么走」推进到「怎么让多个核一起走」。

假设你面前有一台 8 核的边缘网关，它对外承接移动客户端的短连接 API 请求，同时维持几十万条推送长连接，流量在 6 Gbps 附近就再也上不去，而 `top` 里的整机 CPU 利用率还不到四成。

你把 `mpstat -P ALL` 和网卡队列数放在一起看，就能看到问题落在哪里。

```bash
$ mpstat -P ALL 1
Linux 6.6.0 (gw-1)  12/21/2026  _x86_64_  (8 CPU)

13:20:01  CPU    %usr   %sys  %iowait  %soft   %idle
13:20:02  all    8.20   2.10    0.00    4.80   84.90
13:20:02    0    9.40   2.60    0.00   87.30    0.70
13:20:02    1    7.80   1.90    0.00    3.20   87.10
13:20:02    2    8.10   2.00    0.00    2.90   87.00

$ ethtool -l eth0
Channel parameters for eth0:
Pre-set maximums:
RX:             0
TX:             0
Other:          1
Combined:       8
Current hardware settings:
Combined:       1
```

上面这段输出里，整机 CPU 并不紧张，只有 CPU 0 的 `%soft` 长期贴着九成，而 `ethtool -l` 显示网卡当前只开了 1 个 combined 队列，这意味着所有收包中断和协议栈处理都被压在了同一个核上。

把队列数调到 8、再把中断分别绑到 8 个核之后，同一个程序在同样的流量下可以跑到 20 Gbps 以上，应用代码一行都不用改，这个现场浓缩了本篇要讲的三种手段的共同前提。

**性能瓶颈往往不是算力不够，而是算力被固定成本挡在了门外。** 以一次网络请求为例，用户态与内核态的往返、文件描述符的查找与引用计数、监听队列上的一次竞争、软中断在某个 CPU 上的串行处理，每一项单看都只值几百纳秒到几微秒，放在每秒百万次的规模上就变成了若干个核的账单。

我们可以做一个只做算术的估算：每秒 100 万次请求、每次请求触发 4 次系统调用、每次调用连同内核入口的固定开销按 200 纳秒计算，这些时间加起来是每秒 0.8 秒，也就是有接近一个核常驻在这段固定成本上。

真实数值会随着 CPU 微架构、KPTI 的页表切换与缓存状态浮动，但量级已经足够说明问题：固定成本只有被摊薄或者被消除，才会从账单上消失。

由此可以写出三种手段各自的收益形状：io_uring 消除的是每次 IO 的系统调用以及「通知之后还要搬运」的两段式，SO_REUSEPORT 消除的是多个 worker 争抢同一个监听 socket 的锁与唤醒，多队列网卡消除的是所有收包工作压在一个核上的串行性。

三者分别作用在接口层、分发层与硬件收包层，彼此不重叠，也不互相替代；这也解释了为什么单独打开其中一个，收益常常没有预期那么大。

判断一台机器卡在哪一层，其实比选择哪一种手段更重要：`/proc/interrupts` 与 `mpstat -P ALL` 告诉你收包工作有没有散到多个核，`ss -lntp` 与应用侧的 accept 计数告诉你监听队列有没有积压，`perf` 里的 syscall 占比与 `io_uring_enter` 的调用次数则告诉你系统调用边界还值不值得动。

这三组证据的获取成本从低到高排列，也就自然构成了一条排查顺序；顺序颠倒，往往会在接口层做大量优化，却发现瓶颈还压在某一个核的中断上。

> [!note]
> 后文会反复回到这台 8 核网关：短连接考验 accept 路径与系统调用密度，长连接考验单核收包与连接分布，容器与双路 NUMA 则把安全策略和内存亲和一起摆上台面。

## io_uring：把系统调用边界摊平成共享内存

2019 年 5 月，Linux 5.1 把 io_uring 送进主线，作者是块层的长期维护者 Jens Axboe；它的野心并不在于再做一个异步 IO 接口，而在于重新划分应用与内核的边界。

在传统模型里，应用每发起一次 IO 都要跨过一次系统调用边界，把「要做什么」作为参数交给内核；io_uring 把这件事改成了双方共享一块内存，应用把要做的事写进内存，内核从内存里取走，只在必要时才进入一次内核。

**io_uring 的第一性设计不是异步，而是共享内存。** 异步只是共享之后自然得到的性质，因为提交与收割都变成了用户态的内存操作，内核什么时候执行、在哪里执行，都不再受调用栈的约束。

共享的载体是四个区域：提交队列环（SQ ring）、完成队列环（CQ ring）、存放提交项的 SQE 数组，以及存放完成项的 CQE 数组。

SQ 环里有两个由不同一方推进的指针，应用推进 tail、内核推进 head；CQ 环反过来，内核推进 tail、应用推进 head；环本身只存下标，真正的请求描述在 SQE 数组里，完成结果在 CQE 数组里。

`io_uring_setup()` 返回一个文件描述符，应用再按固定偏移把这四块内存 `mmap()` 进自己的地址空间，此后填写 SQE、推进 tail 全是用户态的内存写，连一次陷入都不需要。

从裸接口看，`io_uring_setup()` 通过 `struct io_uring_params` 交回环的大小、偏移量以及能力位，应用再按这些偏移把 SQ ring、CQ ring 与 SQE 数组映射进来。

```c
struct io_uring_params p = {0};
int fd = io_uring_setup(1024, &p);
size_t sq_ring_sz = p.sq_off.array + p.sq_entries * sizeof(unsigned);
size_t cq_ring_sz = p.cq_off.cqes + p.cq_entries * sizeof(struct io_uring_cqe);
void *sq_ptr = mmap(NULL, sq_ring_sz, PROT_READ | PROT_WRITE,
                    MAP_SHARED | MAP_POPULATE, fd, IORING_OFF_SQ_RING);
void *cq_ptr = mmap(NULL, cq_ring_sz, PROT_READ | PROT_WRITE,
                    MAP_SHARED | MAP_POPULATE, fd, IORING_OFF_CQ_RING);
struct io_uring_sqe *sqes = mmap(NULL, p.sq_entries * sizeof(*sqes),
                                 PROT_READ | PROT_WRITE,
                                 MAP_SHARED | MAP_POPULATE, fd, IORING_OFF_SQES);
```

上面这段代码省略了错误处理，但把三块内存的来源交代清楚了：SQ ring 与 CQ ring 的偏移都在 `p.sq_off` 与 `p.cq_off` 里，如果内核支持 `IORING_FEAT_SINGLE_MMAP`，SQ 与 CQ 还可以共用一次 `mmap()`；`io_uring_sqe` 数组单独映射，环里存的是它的下标。

内存顺序是这套接口里最容易写错的地方：应用填完 SQE 之后必须先用写屏障或 `io_uring_smp_store_release()` 发布 tail，内核才能放心读取请求内容，而应用在覆盖一个 SQE 之前必须先确认内核已经推进了 SQ head。

换句话说，共享内存把同步责任也一并交给了应用，编译器乱序与 CPU 乱序都会在这里露出獠牙，用 liburing 的封装通常比手写裸指针安全得多。

下图把这块共享内存的读写关系画清楚，你可以看到两个队列的推进方向是相反的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph U["用户态"]
        UT["SQ tail（应用写）"]
        SQ["SQ ring：下标数组"]
        SQES["SQE 数组：请求描述"]
        CQH["CQ head（应用读）"]
        CQES["CQE 数组：完成结果"]
    end
    subgraph K["内核态"]
        KH["SQ head（内核读）"]
        EXEC["请求执行：task work、io-wq 或软中断"]
        KT["CQ tail（内核写）"]
    end
    UT -->|"写入后推进"| SQ
    SQ --> SQES
    KH -->|"按序取走"| SQES
    KH --> EXEC
    EXEC -->|"完成后投递"| KT
    KT --> CQES
    CQES -->|"应用收割"| CQH

    classDef user fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef kernel fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class UT,SQ,SQES,CQH,CQES user
    class KH,EXEC,KT kernel
```

从上图不难看出，这条路径里没有一处「调用」，只有指针的推进与会话上下文的交接，而这正是 io_uring 全部性能的来源，也是它全部复杂性的来源。

应用必须自己保证「先写 SQE、再推进 tail」的顺序，必须自己维护 in-flight 请求与缓冲区的生命周期，内核不再像系统调用那样在返回时替你把一切收尾。

只共享内存还不够，内核总要知道「有新请求了」，这个通知动作由 `io_uring_enter()` 承担，它的参数里藏着 io_uring 最实用的两处设计。

第一个参数 `to_submit` 表示本次最多提交多少个 SQE，第二个参数 `min_complete` 表示至少要等到多少个完成事件才返回；配合 `IORING_ENTER_GETEVENTS` 标志，一次调用就能同时完成「提交一批」与「等待至少完成一个」。

于是应用里的常见形态，从「每个请求一次系统调用」变成了「一批请求一次系统调用，顺带收割一批完成」。

```c
/* 一次 enter 同时提交 32 个接收请求，并等待至少 1 个完成 */
for (int i = 0; i < 32; i++) {
    struct io_uring_sqe *sqe = io_uring_get_sqe(&ring);
    /* 缓冲区在对应 CQE 被收割前归内核使用，不能复用 */
    io_uring_prep_recv(sqe, conns[i], bufs[i], BUF_SZ, 0);
    sqe->user_data = (uint64_t)i;   /* 完成时靠它把 CQE 对回请求 */
}
int ret = io_uring_submit_and_wait(&ring, 1);
/* 内部即 io_uring_enter(fd, 32, 1, IORING_ENTER_GETEVENTS) */

struct io_uring_cqe *cqe;
unsigned head = 0, count = 0;
io_uring_for_each_cqe(&ring, head, cqe) {
    handle_result(cqe->user_data, cqe->res);  /* res 为负即 -errno */
    count++;
}
io_uring_cq_advance(&ring, count);   /* 一次性推进 CQ head */
```

这段代码里的注释比代码本身更值得读：`user_data` 是应用与内核之间唯一的关联凭据，完成顺序与提交顺序无关，靠它才能把结果对回请求；`res` 为负数是 io_uring 的错误约定，`-EAGAIN`、`-ECANCELED`、`-ECONNRESET` 都以这种方式回来，而不会去设置 `errno`。

`io_uring_cq_advance()` 存在的意义是一次性推进 CQ head，避免每处理一个完成就写一次共享内存，批量收割与批量提交是对称的，只做一半，收益就会少一半。

还有一个不显眼但很重要的细节：CQ 环的容量默认是 SQ 的两倍，内核在 CQ 满时会先把完成项放进溢出链表，等应用下一次进入时再冲刷进环里，这个行为由 `IORING_FEAT_NODROP` 标志位确认。

这个机制让「提交多、收割慢」的应用不至于丢掉完成事件，但它也意味着应用的收割节奏会反过来影响内核侧的暂存开销，收割越懒，内核替你保管的完成项就越多。

理解了这个模型，我们再把它和前面讲过的 epoll 摆在一起，两者的差别就不在「快慢」，而在「谁负责搬运」。

epoll 是就绪模型：内核只告诉你某个 fd 现在可读，真正的 `recv` 仍然要应用自己发起，于是每次事件至少包含两次系统调用，数据先留在 socket 缓冲里等着被搬走。

io_uring 是完成模型：应用提交的是「把数据收到这块缓冲区」这个动作本身，内核在数据到达时直接完成拷贝，再把结果投递到 CQ，应用醒来时数据已经在自己的缓冲里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant A as 应用
    participant K as 内核
    participant N as 网卡
    Note over A,K: epoll：就绪通知之后仍要一次读写
    N->>K: 数据到达，软中断放入 socket 缓冲
    K-->>A: epoll_wait 返回可读
    A->>K: recv 拷贝到用户缓冲
    K-->>A: 返回字节数
    Note over A,K: io_uring：提交操作，完成即结果
    A->>K: 写入 SQE（recv 到指定缓冲）并 enter
    N->>K: 数据到达
    K-->>A: CQE 携带结果，数据已在用户缓冲
```

如上图所示，模型转移带来的第一层收益是系统调用次数，第二层收益更隐蔽，那就是代码结构的改变。

epoll 的就绪通知是一个水平触发或边沿触发的状态机，应用必须处理 `EAGAIN`、短读与部分写，把一次业务请求拆成若干次状态迁移；io_uring 把一次请求表达成一个 SQE，内核负责把它做完，应用的代码结构从事件驱动的状态机变成了请求队列的流水线。

第三层则是代价：缓冲区的生命周期从「调用期间」延长到了「in-flight 期间」，应用必须保证内核还在用的缓冲区不被改写或释放，这份责任在 epoll 模型里是不存在的。

还有一个容易被忽略的执行位置问题：提交的请求可能在提交线程的 task work 里执行，也可能在需要阻塞时被交给 io-wq 工作线程，轮询类的完成还可能直接由软中断投递；同一条请求究竟在哪一个上下文里跑完，会随着操作类型与当时的资源状态漂移。

这种漂移本身是异步模型的必然结果，但它带来一个副作用：请求在内核里已经完成，应用却可能直到下一次进入内核或调用 `epoll_wait()` 时才看见 CQE，于是尾延迟会被「收割时机」拉长；6.x 内核陆续加入的 `IORING_SETUP_COOP_TASKRUN` 与 `IORING_SETUP_DEFER_TASKRUN` 一类标志，就是用来减少不必要的通知与跨核 task work 的。

这也解释了为什么完成队列需要配套的等待机制：应用若不想空转轮询，就必须通过带 `IORING_ENTER_GETEVENTS` 的 enter 睡下等待，或者用 `io_uring_register()` 把完成事件接到 eventfd 上；SQPOLL 省掉的是提交侧的进入，收割侧仍然要有地方醒来。

**共享内存把提交与收割变成了指针推进，也把缓冲区的生命周期责任交给了应用。** 这也是为什么 io_uring 的调试成本高于 epoll，后文讲可观测性时还会回到这一点；关于 epoll 的完整实现，你可以回看 [[Linux/网络协议栈与套接字/04 epoll 深度解析——事件驱动 IO 的内核实现|epoll 深度解析]]，关于 socket 缓冲区的组织，可以对照 [[Linux/网络协议栈与套接字/03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区|Socket 内核解析]]。

## 提交之外：SQPOLL、IOPOLL、固定缓冲与能力探测

`io_uring_enter()` 已经把系统调用从「每请求一次」压到「每批一次」，SQPOLL 模式还想再进一步：让内核起一个专门的线程盯着 SQ 环，应用把 SQE 写好、推进 tail 就完事。

启用方式是在 `io_uring_setup()` 时传入 `IORING_SETUP_SQPOLL`，配合 `sq_thread_idle` 指定轮询线程空闲多久后休眠，`IORING_SETUP_SQ_AFF` 与 `sq_thread_cpu` 则把这个线程钉在指定核上。

省下的开销是每次提交的陷入与返回，付出的代价是一个核常驻空转；当轮询线程睡着后，应用需要在 tail 推进后检查 `IORING_SQ_NEED_WAKEUP`，再用带 `IORING_ENTER_SQ_WAKEUP` 的 `io_uring_enter()` 把它叫醒。

```c
struct io_uring_params p = {
    .flags = IORING_SETUP_SQPOLL | IORING_SETUP_SQ_AFF,
    .sq_thread_cpu = 3,      /* 轮询线程固定到 CPU 3，避免与业务抢核 */
    .sq_thread_idle = 2000,  /* 空闲 2 秒后休眠 */
};
io_uring_queue_init_params(1024, &ring, &p);
/* 此后提交只需写 SQE、推进 tail，休眠时再按需唤醒轮询线程 */
```

**SQPOLL 是用一个常驻核换掉每一次陷入，这笔交易只在批量密集时划算。** 流量稀疏的服务开了它，轮询线程大半时间在睡与醒之间切换，收益会被唤醒开销吃掉；核数刚好等于 worker 数时，让出的那个核更要算清楚。

SQPOLL 还有一个常被忽略的配套：完成事件的等待。省掉了提交侧的 enter，收割侧仍需要一个「睡下并被叫醒」的机制，否则应用只能轮询 CQ。

`io_uring_register()` 的 eventfd 注册正是为此而设：把 ring 的完成事件注册到一个 eventfd 上，内核在投递 CQE 时唤醒它，应用可以安稳地睡在 eventfd 上，提交靠 SQPOLL、收割靠事件通知，两侧都不再需要轮询。

IOPOLL 则是另一个方向，也是被误解最多的一个：`IORING_SETUP_IOPOLL` 让 io_uring 直接轮询块设备的完成队列、绕过中断，但它有两个硬性前提，只对块设备生效，且要求文件以 `O_DIRECT` 打开。

网络 socket 在 IOPOLL 下根本用不了，把 IOPOLL 当成「socket 轮询开关」是常见的错误联想；**IOPOLL 属于块设备与 O_DIRECT 的世界，socket 的网络轮询走的是另一条路。**

网络侧真正对应的轮询机制是 NAPI 的忙轮询（`SO_BUSY_POLL`）与 AF_XDP 的用户态收包环，它们作用在驱动与协议栈的交界处，和块层的 IOPOLL 是两套东西。

**网络侧的忙轮询解决的是中断延迟，IOPOLL 解决的是块设备完成回收，两者名字相近却隔着协议栈与设备栈两层。**

忙轮询的用法很简单：给 socket 设置 `SO_BUSY_POLL`、或者在系统层面打开 `net.core.busy_poll`，当应用在 `epoll_wait()` 或读路径上等待时，内核会在驱动支持的前提下主动去轮询网卡的接收队列一段时间，而不是立刻睡下等中断。

```bash
$ sysctl net.core.busy_poll net.core.busy_read
net.core.busy_poll = 0
net.core.busy_read = 0
$ sysctl -w net.core.busy_poll=50

/* 也可以只对单个 socket 生效，单位为微秒 */
int us = 50;
setsockopt(fd, SOL_SOCKET, SO_BUSY_POLL, &us, sizeof(us));
```

忙轮询把「睡下等中断再被叫醒」的延迟换成了「多烧一点 CPU 主动看」，它要求网卡驱动实现 `ndo_busy_poll`，否则设置没有效果，这一点在虚拟网卡与部分云主机上尤其要提前验证。

它和 io_uring 并不冲突，在 io_uring 里也可以让 poll/recv 走忙轮询路径，但两者叠加时同样要守住一条边界：轮询消耗的是核上的 CPU 时间，低负载服务开得越大，空转越明显。

链式提交（`IOSQE_IO_LINK`）同样需要边界意识，它的语义是「前一个 SQE 成功完成后才启动下一个」，任何一个环节失败，后续环节以 `-ECANCELED` 收尾，`IOSQE_IO_HARDLINK` 则是无论成败都继续。

这类链适合依赖关系在提交时就已确定的操作序列，譬如打开文件、读取、关闭，或者对同一个已知 fd 的连续发送；有一类在网络上流传很广的示例把 accept、recv、send 串成一条链，宣称一次提交完成整个会话，这在提交时根本无法成立，因为 accept 返回的新 fd 是 CQE 的结果，不可能作为下一个 SQE 的输入。

可行的替代是用 multishot accept 持续接收新连接，每条连接再挂上 provided buffer 接收，把「每个连接一次提交」变成「一次提交服务多条连接」，这比静态链式提交更接近那个示例想表达的意思。

即便批量提交，只要每次提交都要让内核把用户缓冲区钉住，这笔成本仍然按请求数线性增长；`IORING_REGISTER_BUFFERS` 的思路是把这件事提前做一次，注册时内核把整片缓冲区钉住并记下物理页，之后的 SQE 只携带一个下标。

`IORING_REGISTER_FILES` 解决的是另一半成本，也就是每次操作的文件描述符查找与引用计数，把一批 fd 一次性注册进 ring 之后，SQE 里填的是注册表下标并带上 `IOSQE_FIXED_FILE`，查找退化为一次数组访问。

比固定缓冲更进一步的是 5.19 引入的 provided buffer ring：应用把一批缓冲区挂进环里，内核在数据到达时自行取一个缓冲，应用收割完成后再把缓冲还回环里，「谁提供缓冲、谁归还缓冲」被固定成两条单向流。

提供缓冲的代价是必须把归还这件事写进每一个完成分支，漏还一次就少一个可用缓冲，环形队列最终会在没有报错的情况下枯竭；`IORING_REGISTER_FILES_UPDATE` 则允许运行中替换注册表项，这让「长连接池加注册表」成为可能，但也意味着应用要自己维护注册表与真实 fd 的一致性，fd 泄漏与下标错位是这类代码最常见的 bug。

零拷贝发送 `IORING_OP_SEND_ZC`（6.0）把成本压到最后一层，数据不再从用户缓冲拷进 skb，而是直接引用用户页；它的代价是完成通知分两级，第一级 CQE 表示数据已交给网络栈，第二级带 `IORING_CQE_F_NOTIF` 的通知才表示网卡已经用完这块缓冲，应用必须等到通知才能改写或释放缓冲。

这一条把完成模型的责任边界画得最清楚：通知即所有权，第一级通知交出数据，第二级通知交回缓冲，中间这段时间缓冲不归应用管。

io_uring 的网络能力也不是一次性到位的，它随着内核版本一块一块补齐：5.1 有主体与 SQ/CQ，5.3 补上 `SENDMSG` 与 `RECVMSG`，5.5 与 5.6 陆续补上 accept、connect、send、recv，5.19 加入 socket 操作、provided buffer ring 与 multishot accept，6.0 再加入零拷贝发送与 multishot recv。

这张版本表是选型时最该先查的东西，但版本号本身并不可靠，因为发行版会把补丁回移到旧内核；更稳妥的做法是在运行时探测能力位，用分支代替版本号比较。

```c
struct io_uring_params p = {0};
int fd = io_uring_setup(256, &p);
if (fd < 0) {
    /* ENOSYS：内核不支持；EPERM：被 seccomp 拦截；ENOMEM：资源不足 */
    perror("io_uring_setup");
}
if (p.features & IORING_FEAT_SINGLE_MMAP) {
    /* SQ 与 CQ 可以共用一次 mmap */
}
if (p.features & IORING_FEAT_NODROP) {
    /* CQ 满时完成事件进入溢出链表而不是被丢弃 */
}
/* opcode 级能力可用 io_uring_register(fd, IORING_REGISTER_PROBE, ...) 探测 */
```

`params.features` 里的 `IORING_FEAT_*` 标志能告诉你单次 mmap、CQ 溢出保留、提交稳定、快速 poll 这些行为是否可用，liburing 还提供 `io_uring_probe` 按 opcode 列出目标内核真正实现了哪些操作。

不过，可用不等于好用，在容器里还有一道更硬的门槛：Docker 在 2023 年 11 月的默认 seccomp 配置里屏蔽了 `io_uring_setup`、`io_uring_enter` 与 `io_uring_register`，containerd 与 CRI-O 的默认配置也同步收紧，Kubernetes 沿用 `RuntimeDefault` 的节点同样会拦截。

这意味着在默认配置的容器里，io_uring 代码会直接拿到 `EPERM`；要在容器内使用，必须定制 seccomp 白名单或放开权限，而这又抵消了一部分隔离收益；gVisor 这类用户态内核则根本没有实现 io_uring，调用会以 `ENOSYS` 失败，连定制 seccomp 也救不回来。

安全上的考量同样现实：io_uring 的请求在内核里执行、状态复杂、接口面广，过去几年多次成为本地提权漏洞的入口，对一个面向公网、多租户共用的服务，是否值得为了系统调用的开销引入这块攻击面，需要安全团队一起决策。

可观测性则是另一道软边界：`strace` 只能看到 `io_uring_enter()` 这一层，真正执行的 recv 与 send 发生在内核任务或 io-wq 工作线程里，火焰图上请求的执行栈可能落在 `io_wq_worker` 或软中断上下文中，和提交它的业务线程不在同一处。

可用的观测面是 io_uring 自带的 tracepoint（提交、完成、异步工作入队等）以及 liburing 的调试接口，配合 bpftrace 按 `user_data` 把一次请求的提交与完成串起来；这套工具链能用，但成熟度与 epoll 时代「`ss` 一把梭」不在一个量级上。关于 eBPF 挂点与 tracepoint 的用法，我在 [[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析|eBPF 与动态追踪]] 那一篇里已经详细讲过。

生态是最后一道边界：liburing 把裸接口包得足够好用，Rust 侧有 monoio、tokio-uring 这类独立运行时，Netty 有 incubator 的 io_uring 传输，libuv 在文件操作上引入过 io_uring 而 socket 事件仍以 epoll 为主，Go 的运行时至今没有把 io_uring 纳入默认网络模型。

语言与框架的支持程度参差，意味着选它往往等于同时选了一条「自己维护封装层」的路，框架升级、内核升级、库升级三条线都要跟；比较版本时也要留出余量，5.15 与 6.1 都能跑通基本收发，但 5.15 上做不了 multishot 收包，每接一段数据就要重新提交一次 SQE，批量优势会被吃掉大半。

我的建议是以 6.x 作为生产起点，并把「目标内核是否真的提供某个 op」写成运行时探测与测试用例，而不是写进文档假设。

## SO_REUSEPORT：把一把监听锁拆成 N 个队列

多进程服务器的经典形态是父进程创建一个监听 socket，再 `fork()` 出若干 worker 共享同一个 fd，谁先抢到就由谁 `accept`；这个模型在连接率不高时工作得很好，连接率上去以后会同时暴露三处争用。

其一是唤醒争用：新连接到达时，阻塞在 `accept` 上的 worker 可能被同时唤醒，只有一个能拿到连接，其余白跑一趟再睡回去，这就是惊群；Linux 从 2.6 起用排他唤醒缓解了大部分场景，但它只保证「尽量少唤醒」，不改变「同一时刻只有一个 worker 在 accept」的事实。

其二是队列争用：所有 worker 从同一个 accept 队列取连接，取的过程要拿 socket 锁，连接率越高，这把锁越像收费站；其三是调度错位：worker 拿到连接后未必在收包的那个 CPU 上处理，缓存亲和性从一开始就断了。

Nginx 早年用用户态的 `accept_mutex` 在 worker 之间轮流放行，把惊群压下去，代价是把并发 accept 变成了串行 accept——惊群是减少了，吞吐的天花板也随之固定。

这类「用一把用户态锁换另一把内核锁」的方案，说明问题的根不在唤醒策略，而在「所有 worker 共享一个监听对象」这个结构本身。

**SO_REUSEPORT 拆开的是监听对象本身，而不只是一把 accept 锁。** Linux 3.9（2013 年）加入这个选项之后，每个 worker 可以自己创建 socket、设置该选项、绑定同一个地址与端口、各自 `listen`，内核把这些 socket 收进一个复用组。

新连接在 SYN 到达时由内核按分发算法选定其中一个 socket，连接直接进入该 socket 的 accept 队列；此后每个 worker 只从自己的队列取连接，队列锁不再跨进程争用，唤醒也只在被选中的那个 socket 上发生。

```c
int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
int on = 1;
/* 必须在 bind 之前设置，且组内每个 socket 都要设置 */
setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof(on));
bind(fd, &addr, sizeof(addr));
listen(fd, backlog);
/* 之后每个 worker 只 accept 自己的 fd，互不干扰 */
```

这段代码的约束需要背下来：组内所有 socket 必须属于同一个有效 UID，内核以此阻止同机其他用户劫持端口；选项必须在 `bind()` 之前设置，若已有 socket 绑定了该端口而没设这个选项，新的 `bind()` 会以 `EADDRINUSE` 失败。

复用组以网络命名空间为界，容器各有自己的 netns，跨容器并不构成一组；把这三条记住，能省掉现场大半的「为什么绑不上」。

那么，内核究竟按什么规则在这个组里选 socket 呢？早期实现是在组内逐个查找匹配项，组大了就退化成线性扫描；2016 年前后 Craig Gallek 的补丁系列把 UDP 与 TCP 的选择都改成数组加哈希，用连接的四元组（源地址、源端口、目的地址、目的端口）算出一个下标直接定位 socket，并在同一次改动里加入了 `SO_ATTACH_REUSEPORT_EBPF`，允许应用挂一段 eBPF 程序自己决定返回哪个下标。

选择发生在握手之前，一旦选定，这条 TCP 连接在整个生命周期里都归那个 socket，不会中途搬家。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    SYN["客户端 SYN 到达"] --> LOOKUP["按目的地址与端口找到复用组"]
    LOOKUP --> SEL{"分发方式"}
    SEL -->|"默认"| HASH["四元组哈希对组内 socket 数取模"]
    SEL -->|"已挂 BPF"| BPF["SO_ATTACH_REUSEPORT_EBPF 返回组内下标"]
    HASH --> PICK["选定监听 socket"]
    BPF --> PICK
    PICK --> Q0["socket A 的 accept 队列"]
    PICK --> Q1["socket B 的 accept 队列"]
    PICK --> Q2["socket C 的 accept 队列"]
    Q0 --> W0["worker 0"]
    Q1 --> W1["worker 1"]
    Q2 --> W2["worker 2"]

    classDef pkt fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef pick fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class SYN,LOOKUP,HASH,BPF pkt
    class PICK,Q0,Q1,Q2,W0,W1,W2 pick
```

如上图所示，哈希与 BPF 是二选一的关系，挂了 BPF 程序就以程序的返回值为准；BPF 选择器的价值在于把「选哪个 worker」从哈希的随机性变成可控策略。

程序里可以读当前处理这个包的 CPU（`bpf_get_smp_processor_id()`），返回与该 CPU 对应的 socket 下标，于是「包在哪个核上被协议栈处理，连接就交给哪个核上的 worker」。

```c
/* 程序类型为 BPF_PROG_TYPE_SK_REUSEPORT，经 SO_ATTACH_REUSEPORT_EBPF 挂载 */
SEC("reuseport")
int select_by_cpu(struct sk_reuseport_md *ctx)
{
    __u32 cpu = bpf_get_smp_processor_id();
    return cpu % num_sockets;  /* 返回组内下标，示意用法 */
}
```

配套的 `SO_INCOMING_CPU` 则让应用在接受连接后知道它是由哪个 CPU 收下来的，把 worker 绑到同一个核上，收包、协议栈、应用处理三段就落在同一份缓存里。

相对地，纯哈希分发只保证「同一条连接总去同一个 worker」，不保证「去的是最合适的那个 worker」，当 worker 数与核数的映射关系错位时，缓存局部性依旧是断的。

哈希分发还有一个统计上的软肋：均匀性依赖流数量，连接数上千时四元组哈希能把负载摊平，流只有几十条时，某些 worker 分到三五条、某些分到十几条是常态，组内负载偏差可以到数倍，这类偏斜在压测里最容易被误判成「reuseport 没生效」。

讲到这里，我必须把两个名字相似的选项放在一起辨析，因为现场大量配置错误都源于把它们当成了一件事。

`SO_REUSEADDR` 解决的是「地址还能不能绑」的问题：让处于 `TIME_WAIT` 的地址可以被重新绑定，让通配地址与具体地址的绑定能够共存，它不允许多个 socket 同时在同一端口上监听并分流。

`SO_REUSEPORT` 解决的是「多个 socket 能不能同时监听同一端口并分担连接」的问题：它允许并分流，但要求同 UID、同选项；把两者当成一件事，最典型的后果是只设了 `SO_REUSEADDR` 就以为多进程可以各自监听，结果第二个进程直接 `EADDRINUSE`。

| 维度 | SO_REUSEADDR | SO_REUSEPORT |
| :--- | :--- | :--- |
| 解决的问题 | 地址复用与 TIME_WAIT 下的重新绑定 | 多个 socket 同时监听同端口并分流 |
| 是否允许多个 LISTEN | 同一地址端口仍只有一个监听者 | 允许，组内每个 socket 各有 accept 队列 |
| 身份约束 | 无同 UID 要求 | 组内必须同一有效 UID |
| 生效阶段 | bind 时判定地址能否复用 | bind 时建组，SYN 到达时选 socket |
| 典型用途 | 服务重启快速重绑、避开 TIME_WAIT 阻塞 | 多 worker 分流、零停机升级 |
| 常见误配 | 以为它能实现多进程共享监听 | 以为它能替代 REUSEADDR 处理 TIME_WAIT |

两者可以同时设置，Nginx 的 `listen 80 reuseport` 背后通常也带着 `SO_REUSEADDR`，但它们各自负责一段：一个让重启不被 `TIME_WAIT` 卡住，一个让多个 worker 各拿各的连接。

把两种选项混为一谈的配置，在单 worker 时看不出问题，扩容到多 worker 才暴露，属于典型的「上线后才发现的语义债」。

SO_REUSEPORT 的分发发生在连接建立之前，这个时间点决定了它的两个风险形态：对 TCP 而言，连接一旦建立就不会迁移，已建立的会话是稳定的，不稳定的是新连接——增删 worker 会改变组内成员，新连接按新组的哈希落位，老连接仍留在原 worker 上。

对 UDP 与 QUIC 而言风险更大：分发是按包进行的，组内成员变化会改变同一条四元组的落点，同一条 QUIC 连接的报文可能被送到两个 worker，连接状态一分为二；客户端网络切换导致源端口变化时，即使组成员不变，四元组哈希也会把后续报文送到另一个 worker，这就是会话漂移。

热重载的风险同理：关闭一个监听 socket 时，内核会把它从复用组摘除，并处理它队列里尚未被接受的连接，正在握手的、已经完成握手但还没 accept 的，都可能收到 RST；想做到无损，需要应用自己先让 BPF 选择器停止选中即将退场的 socket，再等它的 accept 队列排空、存量连接自然结束，最后才关闭。

把无损热重载的希望寄托在内核或某个框架版本上，是这类方案最常见的误解——内核只负责选择与排队，排空与摘流的时序必须由应用编排。

那么，怎么确认 reuseport 真的生效了呢？最直接的办法是用 `ss` 查看同一个端口上是否真的挂着多个监听 socket。

```bash
$ ss -lntp 'sport = :8080'
State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      4096   0.0.0.0:8080       0.0.0.0:*         users:(("gateway",pid=101,fd=7))
LISTEN 0      4096   0.0.0.0:8080       0.0.0.0:*         users:(("gateway",pid=102,fd=7))
LISTEN 0      4096   0.0.0.0:8080       0.0.0.0:*         users:(("gateway",pid=103,fd=7))
LISTEN 0      4096   0.0.0.0:8080       0.0.0.0:*         users:(("gateway",pid=104,fd=7))
```

上面输出里同一个 `0.0.0.0:8080` 出现了四行，说明四个进程各自监听在自己的 accept 队列上，而不是共享同一个监听对象；如果只有一行，要么 worker 还没起来，要么选项没有在 `bind()` 之前设置成功。

这里还要把 `ss` 能回答什么、不能回答什么说清楚：`ss` 能看到监听 socket 与队列长度，却看不到「哪些 socket 属于同一个复用组」，也看不到每个 worker 实际接了多少连接；`Recv-Q` 在 `LISTEN` 状态下是已完成握手、等待 `accept()` 取走的连接数，`Send-Q` 是 backlog 上限，它贴近上限只能说明队列在积压，真正的溢出还要看应用 accept 计数与 `nstat` 里 `ListenOverflows` 的增量。

要判断分发是否均匀，得回到应用侧统计每个 worker 的 accept 次数，或者用 `ss -ti` 抽查连接层面的 RTT、重传与 `app_limited`，把「监听队列」和「连接质量」两件事分开看；`ss` 的缺点也很明确，它走 Netlink dump 所有 socket，连接数到十万量级时一次全量查询会进入秒级，采样时要用过滤条件把输出压小。

SO_REUSEPORT 的收益与「新建连接率 × worker 数」同向增长：短连接 API 网关每秒几十万次握手、worker 数等于核数时，accept 争用是实打实的瓶颈，拆开后的提升立竿见影；长连接推送服务每秒只有几百次新建连接、worker 数又少，accept 本来就不构成争用，开了它只会多出一层分发策略要维护。

判断该不该上，先量三个数：每秒新建连接数、每个 worker 的 accept 耗时占比、以及 `ss -lnt` 与 `nstat` 里监听队列的溢出计数；三个数都不高时，reuseport 属于「看起来专业但收益为零」的配置。

## 多队列 NIC：从 RSS 到 RPS、RFS 与中断亲和

分发层拆开之后，收包层的单核瓶颈就露出来了；这一层要回答的问题是，网卡收到的一帧究竟由哪个核、在哪个环形缓冲区里处理。

RSS（Receive Side Scaling）把分拣工作交给网卡硬件：驱动初始化时为每个接收队列分配一段描述符环，网卡对每个到达的帧算一次 Toeplitz 哈希，用哈希值查重定向表（RETA）得到一个队列号，把帧 DMA 进该队列的环里，并触发该队列对应的 MSI-X 中断。

整个过程不消耗 CPU，CPU 只在被中断之后处理自己那一份；哈希的输入通常是四元组，也可以用 `ethtool -n` 调整参与哈希的字段。

```bash
$ ethtool -l eth0
Channel parameters for eth0:
Pre-set maximums:
Combined:       8
Current hardware settings:
Combined:       8

$ ethtool -x eth0
RX flow hash indirection table for eth0 with 8 RX ring(s):
    0: 0 1 2 3 4 5 6 7
$ ethtool -n eth0 rx-flow-hash tcp4
TCP over IPV4 flows use these fields for computing Hash flow key:
SRC_IP DST_IP L4_SRC_PORT L4_DST_PORT
$ ethtool -S eth0 | grep -E 'rx_queue_[0-9]+_(packets|drops)'
     rx_queue_0_packets: 1823412
     rx_queue_1_packets: 1799201
     rx_queue_0_drops: 0
```

上面输出里的 `ethtool -x` 是重定向表，`ethtool -n` 说明哈希用到了四元组，`ethtool -S` 则把每个队列的包数与丢弃数列了出来；这些计数器由驱动自己定义名称，换一块网卡就可能换一套名字，排查时第一步永远是先看这台机器暴露了哪些字段。

RSS 的分配依据是流而不是包，所以同一条 TCP 连接的报文总是落到同一个队列、由同一个 CPU 处理，这是「每连接单核」模型的硬件基础，也同时埋下了它的天花板：一条连接再大，也只能用一个队列、一个核。

队列数怎么定，取决于愿意拿多少核做收包；队列多于收包核数会让多个队列共享一个核，中断变密而并行度不变，队列少于核数则天然浪费了一部分核。

环形缓冲区的大小同样是一笔交易：`ethtool -g` 显示当前与上限，`ethtool -G` 可以调整，环越大越能吸收突发流量，代价是内存占用与最坏情况下的排队延迟一起上升，这和所有缓冲区调优是同一道题。

```bash
$ ethtool -g eth0
Ring parameters for eth0:
Pre-set maximums:
RX:             4096
TX:             4096
Current hardware settings:
RX:             1024
TX:             1024
```

上面输出里的 `RX` 与 `TX` 分别是接收环与发送环的描述符数量，当前 1024、上限 4096，调大之后网卡能暂存更多突发报文，但中断批量处理的延迟与驱动内存占用也会跟着增加。

环的容量只是第一道缓冲，NAPI 轮询还有自己的预算：`net.core.netdev_budget` 与 `net.core.netdev_budget_usecs` 限定一次 `NET_RX` 软中断最多处理多少包、花多少时间，预算用完之后由 `ksoftirqd` 接手，连 `ksoftirqd` 也追不上时，新到的包就会在 backlog 里被丢弃。

```bash
$ head -4 /proc/net/softnet_stat
00004a1c 00000000 00000000 00000001 00000000 00000000 00000000 00000000
000039b2 00000000 00000012 00000000 00000000 00000000 00000000 00000000
$ sysctl net.core.netdev_budget net.core.netdev_budget_usecs net.core.netdev_max_backlog
net.core.netdev_budget = 300
net.core.netdev_budget_usecs = 2000
net.core.netdev_max_backlog = 1000
```

`/proc/net/softnet_stat` 的每一行对应一个 CPU，数值按十六进制打印，第一列是处理过的包数，第二列是 backlog 溢出丢弃数，第三列是 `time_squeeze`（软中断预算耗尽的次数）；手工看数时别忘了换算进制，脚本里也要按十六进制解析，把 `00000012` 当成十进制读会得出完全错误的结论。

队列分好了，中断落在哪个核上仍由中断亲和性决定：每个队列对应一个中断号，`/proc/interrupts` 的每一列是一个 CPU，一眼就能看出某个队列的中断全落在哪一列，而 `/proc/irq/<号>/smp_affinity_list` 可以直接写核号列表。

默认状态下所有中断的亲和性是全部 CPU，实际由中断控制器在允许集合里挑选，结果常常是同一个网卡的所有队列都压在 CPU 0 上，这就是「多队列开了等于没开」的最常见成因。

```bash
$ grep eth0 /proc/interrupts
 128:  4219831  0  0  0  0  0  0  0  PCI-MSI 65536-edge  eth0-TxRx-0
 129:  0  4183920  0  0  0  0  0  0  PCI-MSI 65537-edge  eth0-TxRx-1
# 把 eth0 的 8 个队列中断分别绑到 CPU 0-7
for i in $(seq 0 7); do
    irq=$(grep -w "eth0-TxRx-$i" /proc/interrupts | cut -d: -f1 | tr -d ' ')
    echo "$i" > /proc/irq/"$irq"/smp_affinity_list
done
```

上面这段脚本按队列名字找到中断号，再把允许的 CPU 写进 `smp_affinity_list`，绑完之后用 `grep eth0 /proc/interrupts` 再看一遍，就能确认中断确实分散到了不同的列。

`irqbalance` 是这套手工配置的天敌，它以均衡中断负载为目标周期性地重写亲和性，把刚绑好的中断挪走，却不理解「这个队列属于这张网卡、这张网卡的 NUMA 节点是 0」这类业务语义。

两种做法各有权衡：停掉 `irqbalance` 并全量手工绑定，可控但需要随网卡与核数变化维护脚本；保留 `irqbalance` 并把网卡中断排除在它的管理之外（`IRQBALANCE_BANNED_INTERRUPTS` 或 `--banirq`），省事但依赖版本与配置的正确性。

高性能场景通常选前者，因为绑核关系本身就是性能设计的一部分，不应该交给启发式算法。

不过，虚拟网卡大多只有一对队列，veth、tap、未开多队列的 virtio-net 都是如此，容器与云主机的收包因此天然压在单核上；这时候需要的是软件补丁。

RPS（Receive Packet Steering，2.6.35）就是这一层的软件补丁：协议栈在 `netif_receive_skb()` 之后按包的哈希选一个目标 CPU，把 skb 挂到该 CPU 的 backlog 队列并发送核间中断（IPI）唤醒它，收包工作被「搬运」到目标核。

```bash
# 让 CPU 0-3 参与处理 rx-0 队列的包，掩码按十六进制位图写
echo f > /sys/class/net/eth0/queues/rx-0/rps_cpus
# RFS：记录每条流的消费 CPU，需要同时扩大全局与每队列流表
sysctl -w net.core.rps_sock_flow_entries=32768
echo 4096 > /sys/class/net/eth0/queues/rx-0/rps_flow_cnt
```

上面两行里，`rps_cpus` 写的是一个按 CPU 编号排列的十六进制位掩码，写成十进制 `15` 或 `f` 的效果一样是 CPU 0 到 3，但写错一个字符就会变成另一组核；RFS 的两个流表参数则要一起调大，否则条目不够时不同流会互相碰撞，表现为流在核间抖动。

RFS（Receive Flow Steering）在 RPS 之上补了流亲和：内核记录每条流最近一次被应用消费时所在的 CPU，后续的包优先送到那个 CPU，让软中断处理与应用读取在同一核上发生，它治的是 RPS 的盲点——哈希只保证分散，不保证分散到的核正好是应用所在的核。

这里还有一个容易忽视的细节：RPS 用的哈希是 skb 已经算好的流哈希，输入通常仍然是四元组，所以同一条流在 RPS 下也会固定落到同一个目标 CPU；RFS 的流表条目要按并发流的数量来配，`rps_sock_flow_entries` 与每队列的 `rps_flow_cnt` 比例失衡时，应用 CPU 的记录会被新流挤掉，流亲和就退化成普通 RPS。

更进一步的 aRFS（accelerated RFS）把这份流表信息编程进网卡的过滤规则，让硬件直接按流分队列、省掉 IPI，前提是网卡支持 ntuple 过滤；RPS 与 RFS 的代价也很清楚，每一次跨核搬运都要产生一次 IPI 和一次跨核内存访问，效率低于硬件分队列。

接收侧靠 RSS 把包分给多核，发送侧对应的是 XPS（Transmit Packet Steering，2.6.38）：它决定某个 CPU 上产生的发送流量走哪个 tx 队列。

默认情况下发送队列按流的哈希选择，同一条流固定落在某个 tx 队列，但多个核并发发送时仍会争用同一个队列的锁与描述符缓存；配上 XPS 后，每个核优先使用自己映射的 tx 队列，发送路径的并行度与接收路径对称。

```bash
$ cat /sys/class/net/eth0/queues/tx-0/xps_cpus
00000001
$ cat /sys/class/net/eth0/device/numa_node
0
```

`xps_cpus` 的位图含义和 `rps_cpus` 相同，原则是队列与核一一对应且不要跨 NUMA 节点；`numa_node` 则告诉你这张网卡插在哪个 PCIe 槽位、它的 DMA 内存属于哪个节点，后面讲亲和链时这个数字会反复出现。

把接收侧的几种力量画在同一条路径上，你就能看清硬件分拣、软件搬运与流亲和各自作用在什么位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    NIC["网卡收帧"] --> RSS["RSS 硬件哈希与重定向表"]
    RSS --> Q0["rx 队列 0"]
    RSS --> Q1["rx 队列 1"]
    Q0 --> IRQ0["MSI-X 中断绑 CPU 0"]
    Q1 --> IRQ1["MSI-X 中断绑 CPU 1"]
    IRQ0 --> SI0["CPU 0 软中断与 NAPI 收割"]
    IRQ1 --> SI1["CPU 1 软中断与 NAPI 收割"]
    SI0 -.->|"RPS 可选搬运"| SI1
    SI1 -.->|"RFS 按流亲和"| SI0
    SI0 --> APP["应用线程绑同一 CPU"]
    SI1 --> APP
    APP -.->|"busy polling 主动轮询"| NIC

    classDef hw fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef sw fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef app fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class NIC,RSS,Q0,Q1 hw
    class IRQ0,IRQ1,SI0,SI1 sw
    class APP app
```

如上图所示，虚线是软件补丁的位置：硬件分队列之后仍可以用 RPS 再分散，也可以用 RFS 把包追到应用所在的核；实线是理想路径，队列、中断、软中断、应用线程四段共享同一份缓存，而 busy polling 则让应用在等待时主动把包从环里取走。

多队列的失效往往不是「没配」，而是「配了但没生效」，典型形态有三种。

第一种是中断全落 CPU 0，`/proc/interrupts` 里所有队列的中断都集中在第一列，原因可能是默认亲和性没有改动、`irqbalance` 把中断挪了回来、网卡实际只有一对队列而 `ethtool -l` 的 combined 显示的是驱动上限，或者 `rps_cpus` 掩码写错了进制。

第二种是超线程被当成两个核，同一物理核的两个逻辑线程共享 L1/L2 与执行单元，把两个接收队列绑到这对兄弟线程上，收包吞吐不如绑到两个物理核，观测 `/sys/devices/system/cpu/cpu*/topology/thread_siblings_list` 能避开这个坑。

第三种是跨 NUMA 收包，网卡插在某个 PCIe 槽位，`/sys/class/net/eth0/device/numa_node` 给出了它归属的节点，把中断绑到另一个节点的核上，每一次 skb 访问都是远端内存，延迟与带宽双重受损。

## 亲和链与边界：单连接的天花板和组合的代价

把三种手段装回开头那台网关，理想的形态是一条首尾相接的亲和链：网卡按 RSS 把某条连接的报文放进队列 3，队列 3 的中断绑在 CPU 3，CPU 3 的软中断完成协议栈处理并把数据挂进 socket 接收队列，SO_REUSEPORT 的选择器把这条连接交给 CPU 3 上的 worker，worker 从自己的 io_uring 环里收割完成，全程不离开 CPU 3 的 L1/L2。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    Q["rx 队列 3"] --> IRQ["中断绑 CPU 3"]
    IRQ --> SI["CPU 3 软中断与协议栈"]
    SI --> SK["socket 接收队列"]
    SK --> SEL["SO_REUSEPORT 选择器按 CPU 选 socket"]
    SEL --> W["worker 3 绑 CPU 3"]
    W --> UR["io_uring 收割或 epoll 唤醒"]
    UR --> BIZ["业务处理同 CPU"]
    BIZ --> BUF["缓冲区与内存同 NUMA 节点"]
    BUF -.->|"任一格落到别的核或节点"| BREAK["缓存与内存亲和断裂"]

    classDef path fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef brk fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class Q,IRQ,SI,SK,SEL,W,UR,BIZ,BUF path
    class BREAK brk
```

如上图所示，链上任何一段错位，缓存就要搬一次家，而每一次搬家都是几十纳秒到上百纳秒的额外延迟，在高 QPS 下累积成可观的 CPU 开销。

链上有三个容易断的地方：第一个断点在 accept，默认的四元组哈希不关心包是哪个核处理的，选中的 socket 可能属于另一个核上的 worker，BPF 选择器按 `bpf_get_smp_processor_id()` 返回下标就是为补这一段。

第二个断点在唤醒，`epoll_wait()` 返回后，被唤醒的线程由调度器放到哪个核并不确定，需要把 worker 显式绑核，并用 `SO_INCOMING_CPU` 核对连接确实来自预期的核。

第三个断点在异步执行，io_uring 的请求可能被交给 io-wq 工作线程，完成处理跑在另一个核上，缓存亲和性在这里被异步化抵消——这正是 io_uring 与绑核策略之间需要专门设计的地方，SQPOLL 加固定核，或者让快路径留在提交线程的 task work 上执行，都是为补这一段。

**一条首尾相接的亲和链，比任何单项参数都更能决定高性能网络服务的上限。** 不过，这条链再完整，也绕不开一条硬约束：一条 TCP 连接的四元组固定，RSS 哈希只给它一个队列，协议栈处理只在一个核上进行。

SO_REUSEPORT 只在握手时选一次 socket，对已建立的连接无从干预；io_uring 改变的是一次提交能带多少个操作，改变不了这条连接的数据落在哪个核。

于是单连接的吞吐上限约等于单核的协议栈处理能力，一颗现代服务器核在开启 GRO/TSO 之后通常能跑满一条 10 GbE 到 25 GbE 量级的连接，具体数字随包长、卸载能力与协议特性浮动，但「一条连接一个核」这个结论是稳的。

要突破它，只有把连接拆开：应用层连接池放多条连接、gRPC 多 channel、按分片建连，让多条连接分散到多个队列；这里有一个反直觉的推论，连接复用与多核扩展是一对矛盾。

HTTP/2 与 gRPC 的多路复用把每对下游的连接数压到一两条，好处是握手与拥塞控制的开销摊薄，代价是上游的 RSS 只能用到一两个队列，剩余的核在围观；负载均衡器的上游连接池如果按「越少越省」来配，恰好把多队列的并行度锁死。

合理的做法是按队列数与核数配连接数，而不是按「省连接」配，把多路复用的收益与多队列的收益分开算账。

双路机器把这条链的约束又收紧一层：网卡插在哪个 PCIe 槽位，就决定了它的 DMA 内存属于哪个 NUMA 节点，`/sys/class/net/eth0/device/numa_node` 给出的节点号应当同时约束三件事——队列中断绑到该节点的核、worker 绑到该节点的核、缓冲区的内存在该节点上分配。

三者只要有一项跨到远端节点，延迟就会明显上升，这是量级判断，不是精确倍数，但方向从不出错；`numactl --cpunodebind --membind` 或者按节点建内存池，都是把这条约束固化下来的手段。

超线程的取舍更微妙：收包是典型的缓存与中断密集负载，同一物理核的两个逻辑线程共享 L1/L2 与执行单元，把一个队列的中断与另一个队列的中断绑到这对兄弟线程上，两个队列的收包会互相挤占同一份执行资源，吞吐反而不如只用一个线程、把另一个线程留给不需要缓存的业务。

容器与虚拟机则把三类前提一起改了：同一份 io_uring 代码在虚拟机上跑得好好的，进了默认配置的容器就报 `EPERM`；同一套 reuseport 方案在宿主机上把连接分得很匀，进了 Pod 却只剩一个 worker 在收，因为复用组只在同一个网络命名空间内成立；同一张「多队列网卡」在 veth 上只有一对队列，RSS 无从谈起，只能靠 RPS 兜底。

压测结论在宿主机上成立，不等于在 Pod 里成立，这两套环境的数字要分开采；关于 veth 与网络命名空间的边界，我在 [[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 那一篇里拆过。

具体到观测手段，容器里的 `/proc/interrupts` 仍由宿主机内核维护，中断亲和也是全局配置，但容器看到的网卡往往是只有一对队列的 veth，RSS 与硬件队列数根本无从谈起；云主机的 virtio-net 虽然支持多队列，却要求驱动申请足够的 MSI-X 向量并协商队列数，能不能开、能开几条都要先在目标实例上确认。

至于验证，我一般按同一条顺序走一遍：先用 `ss -lntp` 确认监听 socket 是否真的分成了多个、accept 队列有没有顶到 `Send-Q`，再用 `/proc/interrupts` 与 `mpstat -P ALL` 确认中断与软中断是否散到了预期的核，接着用 `ethtool -S` 看各接收队列的包数与丢弃数是否均衡，最后回到应用的 accept 计数与 `ss -ti` 的连接指标上核对端到端结果。

这条验证链的边界也要说清楚：`ss` 看不到 io_uring 的 SQ/CQ 深度，也看不到某个 socket 属于哪个复用组；`ethtool -S` 的字段名由驱动决定，换一块网卡就要重新认字段；`/proc/interrupts` 反映的是整机中断，不区分容器与物理网卡的归属，所以每一条证据都要回到「它描述的是哪一层」这个问题上。

把这些边界收拢成几条最常见的误判，你在现场会更容易对号入座。

- 把 SQPOLL 当成通用加速开关，忽略了它用一个常驻核换系统调用，低负载下总吞吐反而下降。
- 把 IOPOLL 写进网络服务的初始化参数，忽略了它只对块设备与 O_DIRECT 生效，socket 上设置成功也没有行为变化。
- 只加 SO_REUSEPORT 不做分发策略与排空，扩容与发布时老 worker 仍扛着存量连接，UDP 场景还会出现会话漂移。
- 开了多队列却没有核对中断亲和与 NUMA 节点，队列在工作而处理仍集中在一个核。

判断的次序也比手段的选择更重要：先看哪一层最先变红，再看绕开它的代价由谁承担，最后确认收益能否被观测到；先测量、再动手、动完手再测量，这三步比任何一份调优清单都可靠。

把三种手段同时装上去，也并不意味着每一段都会自动对齐：多队列与中断亲和把收包摊到 8 个核，SO_REUSEPORT 把 accept 分给 8 个 worker，io_uring 把每个 worker 的系统调用压到批量一次，三者缺一，另外两个的收益都会被打折；但换一个连接只有几十条、每秒请求不足千次的内部服务，把这三样配齐，得到的是一套难维护、难排查、收益为零的架构。

**复杂性守恒在这里体现得最直白：路径上的固定成本不会凭空消失，只会变成某个团队需要维护的代码或配置。** 判断值不值得，要算两笔账，省下的 CPU 与延迟，以及新增的维护面与故障模式；只算前一笔，技术选型就会在半年后以「没人敢动」收场。

下一步的验证会自然落到诊断工具上：当你怀疑收包不均、系统调用过多或者某一层在丢包时，`ss`、`perf` 与 eBPF 分别能给你什么证据，我在下一篇文章里会详细展开。

## 总结

在今天这篇文章中，我为你详细讲解了高性能网络编程里的三种手段：io_uring 如何用共享内存把提交与完成从系统调用边界里解放出来，SO_REUSEPORT 如何把共享的监听 socket 拆成每个 worker 各自的 accept 队列，以及多队列网卡如何通过 RSS、中断亲和、RPS、RFS 与 XPS 把收包工作分给多个核。

回顾整条主线，我们从一个打不满的网关现场出发，先算清了系统调用、监听锁与单核收包这三笔固定成本，再拆开 SQ/CQ 环、SQPOLL、IOPOLL、固定缓冲与能力探测，看清了共享内存带来的性能与责任如何同时转移；接着我们辨析了 SO_REUSEPORT 与 SO_REUSEADDR 的语义差异，走过了四元组哈希与 BPF 选择器，最后把 RSS、RFS、XPS 与 busy polling 串成一条从网卡到应用的亲和链，并指出了单连接只能落在一个队列上的硬约束。

**这三种手段的本质，都是把某一段固定成本从通用路径上移走，再把它交给应用或运维自己维护。** 收益与代价同时被放大，所以真正的问题从来不是「要不要上这些开关」，而是「瓶颈是否真的在这一层、绕开它的复杂性由谁承担、收益能否被测量出来」；理解了这一点，你才能在单连接天花板、NUMA 亲和与容器边界之间做出有依据的取舍。

在下一篇文章中，我们会顺着这条路径继续往下走，进入 [[Linux/网络协议栈与套接字/09 网络性能诊断——从 ss 到 perf 与 eBPF 的全套工具链|网络性能诊断]] 的现场，看看如何用 `ss`、`nstat`、`perf` 与 eBPF 按层次把问题一步步收窄。

## 参考资料

1. Jens Axboe, *Efficient IO with io_uring*, https://kernel.dk/io_uring.pdf
2. Linux man-pages, *io_uring(7)*、*io_uring_setup(2)*、*io_uring_enter(2)*, https://man7.org/linux/man-pages/man7/io_uring.7.html
3. Linux Kernel Documentation, *io_uring*, https://docs.kernel.org/io_uring/
4. Jonathan Corbet, *Ringing in a new asynchronous I/O API*, LWN.net, https://lwn.net/Articles/776703/
5. Linux Kernel Documentation, *Scaling in the Linux Networking Stack*, https://docs.kernel.org/networking/scaling.html
6. Linux man-pages, *socket(7)*, https://man7.org/linux/man-pages/man7/socket.7.html
7. LWN.net, *Faster SO_REUSEPORT for TCP*, https://lwn.net/Articles/675043/
8. Linux 内核源码, `net/core/sock_reuseport.c` 与 `io_uring/`, https://github.com/torvalds/linux
